// Controlador del LEGO EV3 con firmware original por comandos directos.
// Transporte "hid": cable USB en Linux (/dev/hidrawN, reportes de 1024 bytes).
// Transporte "serial": Bluetooth en macOS (/dev/cu.NOMBRE) — solo para pruebas desde el Mac.
import { open } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

export const TIPOS = { 7: "motor grande", 8: "motor mediano", 16: "táctil", 29: "color", 30: "ultrasónico",
  32: "giroscopio", 33: "infrarrojo", 125: "vacío", 126: "vacío", 127: "error" };
const SENSOR = { 1: 0, 2: 1, 3: 2, 4: 3 };
const MOTOR = { A: 16, B: 17, C: 18, D: 19 };
const BIT = { A: 1, B: 2, C: 4, D: 8 };

const lc0 = (v) => Buffer.from([v & 0x3f]);
const lc1 = (v) => { const b = Buffer.alloc(2); b[0] = 0x81; b.writeInt8(v, 1); return b; };
const lc2 = (v) => { const b = Buffer.alloc(3); b[0] = 0x82; b.writeInt16LE(v, 1); return b; };
const lc4 = (v) => { const b = Buffer.alloc(5); b[0] = 0x83; b.writeInt32LE(v, 1); return b; };
const gv = (i) => Buffer.from([0x60 | i]);
const cat = (...p) => Buffer.concat(p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Busca el EV3 (vendor 0694, producto 0005) entre los /dev/hidraw de Linux. */
export function buscarHidraw() {
  let nombres = [];
  try { nombres = readdirSync("/sys/class/hidraw"); } catch { return null; }
  for (const n of nombres) {
    try {
      const uevent = readFileSync(`/sys/class/hidraw/${n}/device/uevent`, "utf8");
      if (/HID_ID=\w+:0*694:0*5\b/i.test(uevent)) return `/dev/${n}`;
    } catch { /* sigue */ }
  }
  return null;
}

export class EV3 {
  constructor({ ruta, transporte }) {
    this.ruta = ruta;
    this.transporte = transporte;
    this.contador = 0;
    this.pendientes = new Map();
    this.buf = Buffer.alloc(0);
    this.fh = null;
  }

  get conectado() { return this.fh !== null; }

  async conectar() {
    if (this.fh) return;
    if (this.transporte === "hidapi") {
      // USB en macOS: librería node-hid (en Linux se usa /dev/hidraw directamente)
      const HID = (await import("node-hid")).default;
      const info = HID.devices().find((d) => d.vendorId === 0x0694 && d.productId === 0x0005);
      if (!info) throw new Error("no encuentro el EV3 por USB: ¿cable conectado y ladrillo encendido?");
      const dev = new HID.HID(info.path);
      dev.on("data", (d) => this.#paquete(Buffer.from(d.subarray(2, 2 + d.readUInt16LE(0)))));
      dev.on("error", (e) => this.#perdido(e));
      this.nombre = info.product;
      this.fh = { write: async (b) => dev.write([...b]), close: async () => dev.close() };
      return;
    }
    if (this.transporte === "serial") spawnSync("stty", ["-f", this.ruta, "raw", "-echo"]);
    this.fh = await open(this.ruta, "r+");
    this.#leer();
  }

  async #leer() {
    const fh = this.fh;
    const tam = this.transporte === "hid" ? 1024 : 512;
    const chunk = Buffer.alloc(tam);
    try {
      while (this.fh === fh) {
        const { bytesRead } = await fh.read(chunk, 0, tam, null);
        if (bytesRead === 0) { await sleep(20); continue; }
        if (this.transporte === "hid") {
          const largo = chunk.readUInt16LE(0);
          this.#paquete(Buffer.from(chunk.subarray(2, 2 + largo)));
        } else {
          this.buf = Buffer.concat([this.buf, chunk.subarray(0, bytesRead)]);
          while (this.buf.length >= 2 && this.buf.length >= 2 + this.buf.readUInt16LE(0)) {
            const largo = this.buf.readUInt16LE(0);
            this.#paquete(this.buf.subarray(2, 2 + largo));
            this.buf = this.buf.subarray(2 + largo);
          }
        }
      }
    } catch (e) {
      this.#perdido(e);
    }
  }

  #paquete(p) {
    const n = p.readUInt16LE(0);
    const espera = this.pendientes.get(n);
    if (!espera) return;
    this.pendientes.delete(n);
    clearTimeout(espera.timer);
    if (p[2] === 0x02) espera.resolve(p.subarray(3));
    else espera.reject(new Error("el ladrillo rechazó el comando"));
  }

  #perdido(e) {
    const fh = this.fh;
    this.fh = null;
    fh?.close().catch(() => {});
    for (const [, p] of this.pendientes) { clearTimeout(p.timer); p.reject(new Error(`se perdió la conexión con el EV3 (${e?.message ?? e})`)); }
    this.pendientes.clear();
  }

  cerrar() { this.#perdido(new Error("cerrado")); }

  async comando(cuerpo, { globales = 0, respuesta = true, espera = 4000 } = {}) {
    await this.conectar();
    this.contador = (this.contador + 1) & 0xffff;
    const n = this.contador;
    const cab = Buffer.alloc(5);
    cab.writeUInt16LE(n, 0);
    cab[2] = respuesta ? 0x00 : 0x80;
    cab.writeUInt16LE(globales, 3);
    const msg = cat(cab, cuerpo);
    const paquete = cat(Buffer.from([msg.length & 0xff, msg.length >> 8]), msg);
    const p = respuesta
      ? new Promise((resolve, reject) => {
          const timer = setTimeout(() => { this.pendientes.delete(n); reject(new Error("el EV3 no respondió a tiempo")); }, espera);
          this.pendientes.set(n, { resolve, reject, timer });
        })
      : null;
    const salida = this.transporte !== "serial" ? cat(Buffer.from([0]), paquete, Buffer.alloc(1024 - paquete.length)) : paquete;
    try {
      await this.fh.write(salida);
    } catch (e) {
      this.#perdido(e);
      throw new Error(`no se pudo escribir al EV3: ${e.message}`);
    }
    return p ? await p : Buffer.alloc(0);
  }

  // ---------- lecturas ----------
  async bateria() {
    const r = await this.comando(cat(Buffer.from([0x81, 0x01]), gv(0)), { globales: 4 });
    return Math.round(r.readFloatLE(0) * 100) / 100;
  }

  async puertos() {
    const lista = [...Object.entries(SENSOR), ...Object.entries(MOTOR)];
    const cuerpo = cat(...lista.map(([, p], i) => cat(Buffer.from([0x99, 0x05]), lc0(0), lc0(p), gv(i * 2), gv(i * 2 + 1))));
    const r = await this.comando(cuerpo, { globales: lista.length * 2 });
    return Object.fromEntries(lista.map(([n], i) => [n, TIPOS[r[i * 2]] ?? `tipo ${r[i * 2]}`]));
  }

  async leerSensor(puerto, modo = 0) {
    const p = SENSOR[puerto] ?? MOTOR[String(puerto).toUpperCase()];
    if (p === undefined) throw new Error(`puerto ${puerto} no existe (1-4 o A-D)`);
    const r = await this.comando(cat(Buffer.from([0x99, 0x1d]), lc0(0), lc0(p), lc0(0), lc0(modo), lc0(1), gv(0)), { globales: 4 });
    return Math.round(r.readFloatLE(0) * 100) / 100;
  }

  /** Contadores de giro (grados) de los motores A, B, C, D. */
  async contadores() {
    const r = await this.comando(cat(...[0, 1, 2, 3].map((n, i) => cat(Buffer.from([0xb3]), lc0(0), lc0(n), Buffer.from([0xe1, i * 4])))), { globales: 16 });
    return Object.fromEntries(["A", "B", "C", "D"].map((p, i) => [p, r.readInt32LE(i * 4)]));
  }

  /** Mueve motores a una potencia fija durante ms milisegundos, sin esperar al ladrillo (diagnóstico). */
  async empujar(puertos, potencia, ms) {
    const bits = puertos.reduce((b, p) => b | BIT[p], 0);
    await this.comando(cat(Buffer.from([0xa4]), lc0(0), lc0(bits), lc1(potencia), Buffer.from([0xa6]), lc0(0), lc0(bits)), { respuesta: false });
    await sleep(ms);
    await this.detener();
  }

  async ocupados(bits) {
    const r = await this.comando(cat(Buffer.from([0xa9]), lc0(0), lc0(bits), gv(0)), { globales: 1 });
    return r[0] !== 0;
  }

  // ---------- salidas ----------

  /** Dibuja dos ojos en la pantalla del ladrillo (178×128). mirada: -1 izquierda, 0 centro, 1 derecha. */
  async ojos(mirada = 0, cerrados = false, guino = false) {
    const fc = (color, x, y, r) => cat(Buffer.from([0x84, 0x18]), lc0(color), lc2(x), lc2(y), lc2(r)); // FILLCIRCLE
    const fr = (color, x, y, w, h) => cat(Buffer.from([0x84, 0x09]), lc0(color), lc2(x), lc2(y), lc2(w), lc2(h)); // FILLRECT
    const ln = (x0, y0, x1, y1) => cat(Buffer.from([0x84, 0x03]), lc0(1), lc2(x0), lc2(y0), lc2(x1), lc2(y1)); // LINE
    const dx = Math.round(mirada * 9);
    // pestañas: rayas dobles (2 px) que salen del borde del ojo; abiertas hacia arriba, cerradas hacia abajo
    const pestanas = (cx, cy, r0, r1, angulos) => cat(...angulos.flatMap((g) => {
      const a = (g * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
      const x0 = Math.round(cx + c * r0), y0 = Math.round(cy + s * r0), x1 = Math.round(cx + c * r1), y1 = Math.round(cy + s * r1);
      return [ln(x0, y0, x1, y1), ln(x0 + 1, y0, x1 + 1, y1), ln(x0, y0 + 1, x1, y1 + 1)];
    }));
    const ojoPartes = (cx) => (cerrados || (guino && cx > 100))
      ? [fr(1, cx - 34, 62, 68, 5), pestanas(cx, 40, 24, 35, [45, 57, 68, 79, 90, 101, 112, 123, 135])]
      : [cat(fc(1, cx, 64, 34), fc(0, cx, 64, 29), fc(1, cx + dx, 68, 14), fc(0, cx - 4 + dx, 63, 4)),
         pestanas(cx, 64, 34, 47, [-160, -145, -131, -117, -103, -90, -77, -63, -49, -35, -20])];
    const ojo = (cx) => (cerrados || (guino && cx > 100))
      ? cat(fr(1, cx - 34, 62, 68, 5), pestanas(cx, 40, 24, 35, [45, 57, 68, 79, 90, 101, 112, 123, 135])) // párpado cerrado con pestañas hacia abajo
      : cat(fc(1, cx, 64, 34), fc(0, cx, 64, 29), fc(1, cx + dx, 68, 14), fc(0, cx - 4 + dx, 63, 4),
            pestanas(cx, 64, 34, 47, [-160, -145, -131, -117, -103, -90, -77, -63, -49, -35, -20]));                        // pestañas arriba
    return this.dibujar([
      cat(Buffer.from([0x84, 0x12]), lc0(0)),                    // sin barra de arriba
      cat(Buffer.from([0x84, 0x13]), lc0(0), lc0(0), lc0(0)),    // limpiar
      ...ojoPartes(50), ...ojoPartes(128),
    ]);
  }

  /** Carita de celebración: ojos felices "^ ^", sonrisa grande y confeti. */
  async celebrar() {
    const ln = (x0, y0, x1, y1) => cat(Buffer.from([0x84, 0x03]), lc0(1), lc2(x0), lc2(y0), lc2(x1), lc2(y1));
    const fc = (color, x, y, r) => cat(Buffer.from([0x84, 0x18]), lc0(color), lc2(x), lc2(y), lc2(r));
    const fr = (color, x, y, w, h) => cat(Buffer.from([0x84, 0x09]), lc0(color), lc2(x), lc2(y), lc2(w), lc2(h));
    const ojoFeliz = (cx) => cat(...[0, 1, 2, 3].flatMap((k) => [ln(cx - 20, 46 - k, cx, 26 - k), ln(cx, 26 - k, cx + 20, 46 - k)]));
    const confeti = [[10, 40], [168, 40], [8, 66], [170, 74], [20, 104], [158, 108], [44, 120], [130, 122], [6, 90], [172, 96]];
    // festones: una cuerda que cuelga en curva y banderitas triangulares (rellenas una sí, una no)
    const cuerda = (x) => Math.round(3 + 9 * Math.sin((Math.PI * x) / 178));
    const festones = [];
    for (let x = 0; x < 178; x += 6) festones.push(ln(x, cuerda(x), Math.min(177, x + 6), cuerda(Math.min(177, x + 6))));
    for (let x = 4, i = 0; x + 12 < 178; x += 15, i++) {
      const y0 = cuerda(x), y1 = cuerda(x + 12), tip = Math.max(y0, y1) + 11;
      festones.push(ln(x, y0, x + 6, tip), ln(x + 6, tip, x + 12, y1));
      if (i % 2 === 0) for (let k = 1; k < 10; k++) festones.push(ln(x + Math.round(k * 0.6), y0 + k, x + 12 - Math.round(k * 0.6), y1 + k));
    }
    return this.dibujar([
      cat(Buffer.from([0x84, 0x12]), lc0(0)),
      cat(Buffer.from([0x84, 0x13]), lc0(0), lc0(0), lc0(0)),
      ...festones,
      ojoFeliz(46), ojoFeliz(132),
      cat(fc(1, 89, 70, 36), fr(0, 50, 30, 80, 40), fc(0, 89, 86, 12)),   // sonrisa abierta con lengua clara
      cat(...confeti.map(([x, y], i) => (i % 2 ? fc(1, x, y, 3) : cat(ln(x - 4, y, x + 4, y), ln(x, y - 4, x, y + 4))))),
    ]);
  }

  /** Envía un dibujo en trozos de menos de 1 KB (límite de un mensaje USB) y lo muestra al final. */
  async dibujar(partes) {
    const trozos = [];
    let actual = [];
    let largo = 0;
    for (const p of partes) {
      if (largo + p.length > 850 && actual.length) { trozos.push(cat(...actual)); actual = []; largo = 0; }
      actual.push(p); largo += p.length;
    }
    actual.push(Buffer.from([0x84, 0x00]));                      // UPDATE: se muestra todo de una vez
    trozos.push(cat(...actual));
    for (const tr of trozos) await this.comando(tr, { respuesta: false });
  }

  /** Muestra un mensaje del equipo en la pantalla: el nombre arriba y el texto partido en líneas. */
  async mensaje(nombre, texto) {
    const limpio = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "");
    const lineas = [];
    let actual = "";
    for (const palabra of limpio(texto).split(/\s+/).filter(Boolean)) {
      for (let w = palabra; w.length; w = w.slice(21)) {
        const trozo = w.slice(0, 21);
        if (!actual) actual = trozo;
        else if ((actual + " " + trozo).length <= 21) actual += " " + trozo;
        else { lineas.push(actual); actual = trozo; }
      }
    }
    if (actual) lineas.push(actual);
    const str = (s) => Buffer.concat([Buffer.from([0x84]), Buffer.from(s, "latin1"), Buffer.from([0])]);
    const txt = (x, y, s) => cat(Buffer.from([0x84, 0x05]), lc0(1), lc2(x), lc2(y), str(s));
    const partes = [
      cat(Buffer.from([0x84, 0x12]), lc0(0)),
      cat(Buffer.from([0x84, 0x13]), lc0(0), lc0(0), lc0(0)),
      cat(Buffer.from([0x84, 0x11]), lc0(1)), txt(2, 2, limpio(nombre).slice(0, 20) + ":"),  // nombre en fuente pequeña
      cat(Buffer.from([0x84, 0x09]), lc0(1), lc2(0), lc2(13), lc2(178), lc2(1)),           // raya
      cat(Buffer.from([0x84, 0x11]), lc0(0)),                                              // texto en fuente normal
    ];
    lineas.slice(0, 9).forEach((l, i) => partes.push(txt(2, 18 + i * 12, l)));
    partes.push(Buffer.from([0x84, 0x00]));
    return this.comando(cat(...partes), { respuesta: false });
  }

  /** Escribe texto en la pantalla del ladrillo (fuente grande), centrado más o menos. */
  async pantalla(lineas) {
    const str = (s) => Buffer.concat([Buffer.from([0x84]), Buffer.from(s, "latin1"), Buffer.from([0])]);
    const partes = [
      cat(Buffer.from([0x84, 0x12]), lc0(0)),                       // ocultar barra de arriba
      cat(Buffer.from([0x84, 0x13]), lc0(0), lc0(0), lc0(0)),       // limpiar pantalla
      cat(Buffer.from([0x84, 0x11]), lc0(2)),                       // fuente grande
    ];
    lineas.forEach((l, i) => partes.push(cat(Buffer.from([0x84, 0x05]), lc0(1), lc2(Math.max(0, 89 - l.length * 8)), lc2(30 + i * 30), str(l))));
    partes.push(Buffer.from([0x84, 0x00]));                         // mostrar
    return this.comando(cat(...partes), { respuesta: false });
  }
  pitido(hz = 880, ms = 300, volumen = 30) {
    return this.comando(cat(Buffer.from([0x94, 0x01]), lc1(volumen), lc2(hz), lc2(ms)), { respuesta: false });
  }

  detener() {
    return this.comando(cat(Buffer.from([0xa3]), lc0(0), lc0(15), lc0(1)), { respuesta: false });
  }

  /** Control remoto: deja los dos motores girando a las velocidades dadas (-100..100) hasta otra orden. */
  correr(izq, der, vIzq, vDer) {
    const v = (x) => Math.max(-100, Math.min(100, Math.round(x)));
    return this.comando(cat(
      Buffer.from([0xa5]), lc0(0), lc0(BIT[izq]), lc1(v(vIzq)),   // opOUTPUT_SPEED
      Buffer.from([0xa5]), lc0(0), lc0(BIT[der]), lc1(v(vDer)),
      Buffer.from([0xa6]), lc0(0), lc0(BIT[izq] | BIT[der]),      // opOUTPUT_START
    ), { respuesta: false });
  }

  /** Espera a que los motores terminen, revisando cada 100 ms, sin bloquear al ladrillo (así PARAR entra al instante). */
  async esperarMotores(bits, maxMs, señal) {
    const fin = Date.now() + maxMs;
    await sleep(120);
    while (Date.now() < fin) {
      if (señal?.aborted) { await this.detener(); throw new Error("detenido por el equipo"); }
      if (!(await this.ocupados(bits))) return;
      await sleep(100);
    }
    await this.detener();
    throw new Error("el movimiento no terminó a tiempo (¿algo lo bloquea?); motores detenidos");
  }

  async motor(puerto, velocidad, grados, señal) {
    const bits = BIT[String(puerto).toUpperCase()];
    if (!bits) throw new Error(`motor ${puerto} no existe (A-D)`);
    const g = Math.abs(Math.round(grados));
    const v = Math.round(velocidad) * (grados >= 0 ? 1 : -1);
    await this.comando(cat(Buffer.from([0xae]), lc0(0), lc0(bits), lc1(v), lc4(0), lc4(g), lc4(0), lc0(1)), { respuesta: false });
    await this.esperarMotores(bits, 3000 + (g / (Math.abs(v) * 9 + 1)) * 1000 * 2, señal);
  }

  /** Los dos motores de tracción sincronizados. giro 0 = recto; 200 = sobre sí mismo a la derecha; -200 a la izquierda. */
  async tanque(izq, der, velocidad, giro, grados, señal) {
    const bits = BIT[izq] | BIT[der];
    const g = Math.abs(Math.round(grados));
    const v = Math.round(velocidad) * (grados >= 0 ? 1 : -1);
    await this.comando(cat(Buffer.from([0xb0]), lc0(0), lc0(bits), lc1(v), lc2(Math.round(giro)), lc4(g), lc0(1)), { respuesta: false });
    // un motor grande gira ~1000°/s al 100 %: el tiempo esperado más un margen amplio
    await this.esperarMotores(bits, 3000 + (g / (Math.abs(v) * 10 + 1)) * 1000 * 2, señal);
  }
}
