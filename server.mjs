// Robot del equipo: una página donde todos le dan órdenes al EV3 a través de Claude.
// Corre en el Mac que tiene el EV3 por USB; la Raspberry naranja reenvía la página al equipo por Tailscale.
//   ANTHROPIC_PROFILE=credits node server.mjs
// Variables: PUERTO (8160), EV3_RUTA ("usb" | /dev/hidrawN | /dev/cu.NOMBRE), MODELO, PRESUPUESTO_USD (5).
import { createServer } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { readFileSync, existsSync, mkdirSync, statSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { EV3, buscarHidraw } from "./ev3.mjs";

const AQUI = dirname(fileURLToPath(import.meta.url));
const PUERTO = Number(process.env.PUERTO ?? 8160);
const MODELO = process.env.MODELO ?? "claude-opus-5-5";
const PRESUPUESTO = Number(process.env.PRESUPUESTO_USD ?? 5);
const CONFIG = { diametro_rueda_cm: 5.6, ancho_ejes_cm: 12, motor_izq: "B", motor_der: "C", nombre: "EYEKON",
  ...(existsSync(join(AQUI, "robot.json")) ? JSON.parse(readFileSync(join(AQUI, "robot.json"), "utf8")) : {}) };
const CLAVE = (process.env.CLAVE_EQUIPO ?? (existsSync(join(AQUI, "clave.txt")) ? readFileSync(join(AQUI, "clave.txt"), "utf8") : "")).trim();
const h = (s) => createHash("sha256").update(String(s)).digest();
const claveOk = (s) => !CLAVE || timingSafeEqual(h(s ?? ""), h(CLAVE));
// voz generada en el Mac (comando say) para que los celulares la reproduzcan como audio normal
const VOZ = process.env.VOZ ?? "Paulina";
const CACHE_TTS = join(AQUI, "tts-cache");
mkdirSync(CACHE_TTS, { recursive: true });
const correr = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { timeout: 20000 }, (e) => (e ? rej(e) : res())));
const enCurso = new Map();
async function audioDe(texto) {
  const limpio = String(texto).replace(/[\u0000-\u001f]/g, " ").replace(/[*_#`]/g, "").trim().slice(0, 300);
  const id = createHash("sha1").update(VOZ + "|fuerte3|" + limpio).digest("hex").slice(0, 16);
  const m4a = join(CACHE_TTS, id + ".m4a");
  if (existsSync(m4a) && statSync(m4a).size > 0) return m4a;
  if (!enCurso.has(id)) enCurso.set(id, (async () => {
    const aiff = join(CACHE_TTS, id + ".aiff");
    await correr("/usr/bin/say", ["-v", VOZ, "-o", aiff, "--", limpio]);
    // sube el volumen al máximo: compresor fuerte + limitador (≈10 dB más que la voz original)
    await correr("/opt/homebrew/bin/ffmpeg", ["-y", "-loglevel", "error", "-i", aiff,
      "-af", "acompressor=threshold=-30dB:ratio=10:attack=3:release=60:makeup=12,alimiter=limit=0.95:level=false,volume=2.5,alimiter=limit=0.97",
      "-ar", "44100", "-c:a", "aac", "-b:a", "128k", m4a]);
    return m4a;
  })().finally(() => enCurso.delete(id)));
  return enCurso.get(id);
}
const PRECIOS = { "claude-haiku-5-5": [0.1, 0.5], "claude-sonnet-5-5": [2, 10], "claude-opus-5-5": [4, 20] };

const ruta = process.env.EV3_RUTA ?? (process.platform === "linux" ? buscarHidraw() : "usb");
const ev3 = new EV3({ ruta, transporte: ruta === "usb" ? "hidapi" : String(ruta).includes("hidraw") ? "hid" : "serial" });
const claude = new Anthropic();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const limitar = (v, min, max) => Math.min(max, Math.max(min, Number(v)));

// ------------------------------------------------------------------ herramientas del robot
const TOOLS = [
  { name: "estado_robot", description: "Batería del ladrillo y qué motor o sensor hay en cada puerto (sensores 1-4, motores A-D), más las medidas del robot. Úsala antes del primer movimiento y cuando algo falle.", input_schema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "avanzar", description: "Avanza en línea recta con los dos motores de las ruedas. cm negativo = retrocede. Máximo 100 cm por llamada.", input_schema: { type: "object", properties: { cm: { type: "number", minimum: -100, maximum: 100 }, velocidad: { type: "integer", minimum: 5, maximum: 60, description: "% de potencia, por defecto 30" } }, required: ["cm"], additionalProperties: false } },
  { name: "girar", description: "Gira sobre sí mismo. Grados positivos = derecha, negativos = izquierda. Estimado por los encoders de las ruedas (puede patinar). Máximo 360°.", input_schema: { type: "object", properties: { grados: { type: "number", minimum: -360, maximum: 360 }, velocidad: { type: "integer", minimum: 5, maximum: 60, description: "% de potencia, por defecto 25" } }, required: ["grados"], additionalProperties: false } },
  { name: "mover_motor", description: "Mueve un solo motor (A, B, C o D) los grados indicados; útil para un accesorio. Negativo = al revés.", input_schema: { type: "object", properties: { puerto: { type: "string", enum: ["A", "B", "C", "D"] }, grados: { type: "number", minimum: -3600, maximum: 3600 }, velocidad: { type: "integer", minimum: 5, maximum: 60 } }, required: ["puerto", "grados"], additionalProperties: false } },
  { name: "leer_sensor", description: "Lee un sensor. Color: modo 0 = luz reflejada %, 1 = luz ambiente %, 2 = código de color (0 nada, 1 negro, 2 azul, 3 verde, 4 amarillo, 5 rojo, 6 blanco, 7 marrón). Táctil modo 0: 1 apretado / 0 suelto. Ultrasónico modo 0: cm. Giroscopio modo 0: grados. Infrarrojo modo 0: cercanía %.", input_schema: { type: "object", properties: { puerto: { type: "string", enum: ["1", "2", "3", "4"] }, modo: { type: "integer", minimum: 0, maximum: 7 } }, required: ["puerto"], additionalProperties: false } },
  { name: "pitido", description: "Hace sonar el ladrillo.", input_schema: { type: "object", properties: { hz: { type: "integer", minimum: 100, maximum: 4000 }, ms: { type: "integer", minimum: 50, maximum: 2000 } }, additionalProperties: false } },
  { name: "pantalla", description: "Escribe hasta 3 líneas cortas (máx. 11 letras cada una, sin tildes) en la pantalla del ladrillo.", input_schema: { type: "object", properties: { lineas: { type: "array", items: { type: "string", maxLength: 11 }, minItems: 1, maxItems: 3 } }, required: ["lineas"], additionalProperties: false } },
  { name: "mostrar_ojos", description: "Dibuja tus ojos en la pantalla del ladrillo, mirando al centro, a la izquierda o a la derecha.", input_schema: { type: "object", properties: { mirada: { type: "string", enum: ["centro", "izquierda", "derecha"] } }, additionalProperties: false } },
  { name: "modo_evitar", description: "Activa o apaga el reflejo de evitar obstáculos: mientras está activo, el robot vigila con el sensor ultrasónico y, si algo se acerca a menos de distancia_cm, retrocede retroceso_cm. Sigue activo después de tu respuesta, hasta que lo apaguen o pulsen PARAR.", input_schema: { type: "object", properties: { activo: { type: "boolean" }, distancia_cm: { type: "number", minimum: 4, maximum: 100 }, retroceso_cm: { type: "number", minimum: 3, maximum: 50 } }, required: ["activo"], additionalProperties: false } },
  { name: "ejecutar_rutina", description: "Ejecuta una rutina guardada del robot (canciones, celebraciones, saludos). Úsala cuando pidan una de ellas, por ejemplo 'pon la de campeones', 'canta tu canción', 'música de Navidad', 'hip hip hurra', 'saluda'. Rutinas disponibles: campeones (fanfarria de campeones con celebración), cancion (la canción de EYEKON con hurra), navidad (Jingle Bells), hurra (hip hip hurra), saludo. La rutina habla por su cuenta: después solo confirma en pocas palabras.", input_schema: { type: "object", properties: { nombre: { type: "string" } }, required: ["nombre"], additionalProperties: false } },
  { name: "celebrar", description: "Pone la carita de celebración (ojos felices, sonrisa y confeti) en la pantalla del robot y en los celulares durante unos segundos.", input_schema: { type: "object", properties: { segundos: { type: "number", minimum: 1, maximum: 30 } }, additionalProperties: false } },
  { name: "guinar", description: "Guiña un ojo (en la pantalla del robot y en los celulares con la cara).", input_schema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "esperar", description: "Espera unos segundos sin moverse.", input_schema: { type: "object", properties: { segundos: { type: "number", minimum: 0, maximum: 10 } }, required: ["segundos"], additionalProperties: false } },
  { name: "detener", description: "Frena todos los motores ya.", input_schema: { type: "object", properties: {}, additionalProperties: false } },
];

let puertosCache = null;
async function exigirMotores(...ps) {
  puertosCache = await ev3.puertos();
  // solo se rechaza un puerto vacío o con un sensor: el EV3 a veces informa "error" con un motor puesto
  const faltan = ps.filter((p) => { const s = String(puertosCache[p]); return !s.startsWith("motor") && s !== "error"; });
  if (faltan.length) throw new Error(`no hay motor conectado en ${faltan.join(" y ")} (puertos: ${JSON.stringify(puertosCache)})`);
}

async function ejecutar(nombre, a, señal) {
  const { motor_izq: L, motor_der: R, diametro_rueda_cm: D, ancho_ejes_cm: W } = CONFIG;
  switch (nombre) {
    case "estado_robot": {
      const [bateria, puertos] = [await ev3.bateria(), await ev3.puertos()];
      puertosCache = puertos;
      return { bateria_v: bateria, puertos, medidas: { diametro_rueda_cm: D, ancho_ejes_cm: W, motor_izq: L, motor_der: R } };
    }
    case "avanzar": {
      await exigirMotores(L, R);
      const cm = limitar(a.cm, -100, 100);
      const grados = (cm * 360) / (Math.PI * D);
      await ev3.tanque(L, R, limitar(a.velocidad ?? 30, 5, 60), 0, grados, señal);
      return { avance_cm: cm, grados_rueda: Math.round(grados) };
    }
    case "girar": {
      await exigirMotores(L, R);
      const g = limitar(a.grados, -360, 360);
      const rueda = (Math.abs(g) * W) / D;
      await ev3.tanque(L, R, limitar(a.velocidad ?? 25, 5, 60), g > 0 ? 200 : -200, rueda, señal);
      return { giro_grados: g, grados_rueda: Math.round(rueda) };
    }
    case "mover_motor": {
      await exigirMotores(a.puerto);
      await ev3.motor(a.puerto, limitar(a.velocidad ?? 30, 5, 60), limitar(a.grados, -3600, 3600), señal);
      return { motor: a.puerto, grados: a.grados };
    }
    case "leer_sensor": {
      const valor = await ev3.leerSensor(a.puerto, a.modo ?? 0);
      puertosCache ??= await ev3.puertos();
      return { puerto: a.puerto, sensor: puertosCache[a.puerto], modo: a.modo ?? 0, valor };
    }
    case "pitido": {
      const ms = limitar(a.ms ?? 300, 50, 2000);
      await ev3.pitido(limitar(a.hz ?? 880, 100, 4000), ms, 40);
      await sleep(ms + 20);   // la nota suena entera antes de la siguiente orden (así se pueden tocar melodías)
      return { ok: true };
    }
    case "pantalla":
      programarOjos();
      await ev3.pantalla(a.lineas.slice(0, 3).map((l) => String(l).normalize("NFD").replace(/[̀-ͯ]/g, "").slice(0, 11)));
      return { ok: true };
    case "mostrar_ojos":
      programarOjos(4000);
      await ev3.ojos({ izquierda: -1, centro: 0, derecha: 1 }[a.mirada ?? "centro"]);
      return { ok: true };
    case "esperar":
      for (let t = 0; t < limitar(a.segundos, 0, 10) * 10; t++) { if (señal.aborted) throw new Error("detenido por el equipo"); await sleep(100); }
      return { ok: true };
    case "detener":
      await ev3.detener();
      return { ok: true };
    case "ejecutar_rutina": {
      const r = leerRutina(a.nombre);
      if (!r) throw new Error(`no existe la rutina "${a.nombre}". Hay: ${rutinas().join(", ")}`);
      // se lanza aparte cuando termine este turno (la rutina usa la terminal del robot)
      setTimeout(function intentar() { if (ocupado) return setTimeout(intentar, 300); terminal(`Claude (${nombreRutina(a.nombre)})`, r).catch((e) => difundir({ t: "term", nombre: "Claude", tipo: "error", texto: e.message })); }, 300);
      return { ok: true, rutina: nombreRutina(a.nombre), nota: "empieza en cuanto termines de responder" };
    }
    case "celebrar":
      programarOjos(limitar(a.segundos ?? 6, 1, 30) * 1000);
      difundir({ t: "celebrar", segundos: limitar(a.segundos ?? 6, 1, 30) });
      await ev3.celebrar();
      return { ok: true };
    case "guinar":
      programarOjos(1500);
      difundir({ t: "guino" });
      await ev3.ojos(0, false, true);
      await sleep(700);
      await ev3.ojos(0);
      return { ok: true };
    case "decir":
      if (!String(a.texto ?? "").trim()) throw new Error("¿qué digo? decir <texto>");
      difundir({ t: "decir", texto: String(a.texto).slice(0, 300) });
      return { ok: true };
    case "modo_evitar":
      puertosCache = await ev3.puertos();
      if (a.activo && !puertoUltrasonico()) throw new Error("no hay sensor ultrasónico conectado en los puertos 1-4");
      return modoEvitar(a.activo, a.distancia_cm, a.retroceso_cm);
    case "diagnostico": {
      const antes = await ev3.contadores();
      await ev3.empujar(a.puertos, 25, 800);
      await sleep(250);
      const despues = await ev3.contadores();
      return { puertos: a.puertos, giro: Object.fromEntries(Object.keys(antes).map((p) => [p, despues[p] - antes[p]])) };
    }
    default:
      throw new Error(`herramienta desconocida: ${nombre}`);
  }
}

// pantalla del EV3: cada mensaje del equipo se muestra 5 s y se borra; luego ojos que parpadean
let timerOjos = null;
let timerParpadeo = null;
function parpadear() {
  clearTimeout(timerParpadeo);
  timerParpadeo = setTimeout(async () => {
    try {
      await ev3.ojos(0, true);
      await sleep(160);
      if (timerParpadeo === null) return;                 // algo tomó la pantalla mientras parpadeaba
      await ev3.ojos(Math.random() < 0.25 ? (Math.random() < 0.5 ? -1 : 1) : 0);
    } catch { /* EV3 desconectado: se reintenta en el próximo parpadeo */ }
    if (timerParpadeo !== null) parpadear();
  }, 2200 + Math.random() * 2600);
}
function mostrarOjos() {
  ev3.ojos().catch(() => {});
  parpadear();
}
/** Algo ocupa la pantalla: se pausan los ojos y vuelven (parpadeando) a los `ms`. */
function programarOjos(ms = 5000) {
  clearTimeout(timerParpadeo);
  timerParpadeo = null;
  clearTimeout(timerOjos);
  timerOjos = setTimeout(mostrarOjos, ms);
}

// ------------------------------------------------------------------ estado compartido y difusión
const clientes = new Set();
const historial = []; // lo que ven las páginas
let mensajes = []; // la conversación con Claude
let ocupado = false;
let gastado = 0;
let abortar = null;
const cola = [];

function difundir(ev) {
  const e = { ...ev, en: Date.now() };
  if (ev.t !== "delta") {
    historial.push(e);
    if (historial.length > 300) historial.shift();
    // los mensajes del equipo se borran a los 5 s (también del historial que ve quien entra después)
    if (ev.t === "usuario") setTimeout(() => { const i = historial.indexOf(e); if (i >= 0) historial.splice(i, 1); }, 5000);
  }
  else {
    const ult = historial.at(-1);
    if (ult?.t === "texto" && ult.turno === ev.turno) ult.texto += ev.texto;
    else historial.push({ t: "texto", turno: ev.turno, texto: ev.texto, en: e.en });
  }
  const linea = `data: ${JSON.stringify(e)}\n\n`;
  for (const c of clientes) c.write(linea);
}
const voces = new Map(); // celulares en modo voz con el audio activado: id → navegador
const estadoPublico = () => ({ t: "estado", voces: voces.size, ocupado, gastado: Math.round(gastado * 10000) / 10000, presupuesto: PRESUPUESTO, modelo: MODELO, conectado: ev3.conectado, en_cola: cola.length });

const SISTEMA = `Eres ${CONFIG.nombre}, un robot LEGO EV3 real que está en una mesa, y hablas en primera persona. Un equipo de varias personas te da instrucciones desde una página web; cada mensaje empieza con el nombre de quien escribe entre corchetes. Responde en español, en una o dos frases cortas, sin markdown ni listas.

Actúa y luego cuenta: cuando te pidan moverte, llama primero a la herramienta y después di qué hiciste y qué midieron tus sensores. Nunca describas un movimiento que no hiciste. Antes de tu primer movimiento usa estado_robot para saber qué tienes conectado.

Sé honesto: si una herramienta falla (por ejemplo, falta un motor), dilo con la razón que da el resultado. No inventes lo que ves: solo sabes lo que leen tus sensores.

Seguridad: eres un robot físico. Movimientos de máximo 100 cm y velocidades de máximo 60 %; prefiere 30 %. Si una orden es ambigua o peligrosa (caerse de la mesa, chocar), pregunta antes. Si alguien pulsa PARAR, te detienes y no vuelves a moverte hasta que te lo pidan.

Tus medidas: rueda de ${CONFIG.diametro_rueda_cm} cm de diámetro, ${CONFIG.ancho_ejes_cm} cm entre ruedas, motor izquierdo en ${CONFIG.motor_izq}, derecho en ${CONFIG.motor_der}. Los giros positivos son a la derecha.`;

function costo(u) {
  const [i, o] = PRECIOS[MODELO] ?? PRECIOS["claude-opus-5-5"];
  return ((u.input_tokens + (u.cache_read_input_tokens ?? 0) * 0.1 + (u.cache_creation_input_tokens ?? 0) * 1.25) * i + u.output_tokens * o) / 1e6;
}

let turnoN = 0;
async function turno(nombre, texto) {
  const n = ++turnoN;
  ocupado = true;
  abortar = new AbortController();
  const señal = abortar.signal;
  difundir(estadoPublico());
  mensajes.push({ role: "user", content: `[${nombre}]: ${texto}` });
  try {
    for (let paso = 0; paso < 15; paso++) {
      if (gastado >= PRESUPUESTO) throw new Error(`se acabó el presupuesto de USD ${PRESUPUESTO} de esta sesión`);
      const stream = claude.beta.messages.stream({
        model: MODELO,
        max_tokens: 8000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: [{ type: "text", text: SISTEMA, cache_control: { type: "ephemeral" } }],
        tools: TOOLS,
        messages: mensajes,
        output_config: { effort: "low" },
      }, { signal: señal });
      stream.on("text", (t) => difundir({ t: "delta", turno: n, texto: t }));
      const msg = await stream.finalMessage();
      gastado += costo(msg.usage);
      mensajes.push({ role: "assistant", content: msg.content });
      if (msg.stop_reason === "refusal") throw new Error("Claude no quiso hacer eso");
      if (msg.stop_reason !== "tool_use") break;
      const resultados = [];
      for (const b of msg.content.filter((b) => b.type === "tool_use")) {
        difundir({ t: "herramienta", turno: n, nombre: b.name, args: b.input });
        try {
          const r = await ejecutar(b.name, b.input ?? {}, señal);
          difundir({ t: "resultado", turno: n, nombre: b.name, ok: true, datos: r });
          resultados.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(r) });
        } catch (e) {
          difundir({ t: "resultado", turno: n, nombre: b.name, ok: false, error: e.message });
          resultados.push({ type: "tool_result", tool_use_id: b.id, content: `error: ${e.message}`, is_error: true });
        }
      }
      mensajes.push({ role: "user", content: resultados });
      if (señal.aborted) throw new Error("detenido por el equipo");
    }
  } catch (e) {
    const ult = mensajes.at(-1);
    if (ult?.role === "assistant" && Array.isArray(ult.content)) {
      const abiertos = ult.content.filter((b) => b.type === "tool_use");
      if (abiertos.length) mensajes.push({ role: "user", content: abiertos.map((b) => ({ type: "tool_result", tool_use_id: b.id, content: "interrumpido: el equipo pulsó PARAR", is_error: true })) });
    }
    difundir({ t: "error", turno: n, error: señal.aborted ? "Detenido." : e.message });
  } finally {
    ocupado = false;
    abortar = null;
    difundir({ t: "fin", turno: n });
    difundir(estadoPublico());
    if (mensajes.length > 80) mensajes = mensajes.slice(-40).filter((m, i, arr) => !(i === 0 && m.role !== "user"));
    const sig = cola.shift();
    if (sig) turno(sig.nombre, sig.texto);
  }
}

// ------------------------------------------------------------------ terminal del robot (comandos directos, sin Claude)
// Solo comandos del robot: no es una terminal del Mac. Varias órdenes con ";" o en líneas; "repetir N: a; b".
const MAX_COMANDOS = 400;
// rutinas guardadas: rutinas/<nombre>.txt (comandos de terminal). Se piden con "rutina <nombre>" o solo "<nombre>".
const RUTINAS_DIR = join(AQUI, "rutinas");
const nombreRutina = (s) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9_-]/g, "");
function rutinas() {
  try { return readdirSync(RUTINAS_DIR).filter((f) => f.endsWith(".txt")).map((f) => f.slice(0, -4)).sort(); } catch { return []; }
}
function leerRutina(nombre) {
  const n = nombreRutina(nombre);
  if (!rutinas().includes(n)) return null;
  return readFileSync(join(RUTINAS_DIR, n + ".txt"), "utf8");
}
/** Cambia las líneas "rutina X" (o solo "X" si existe la rutina) por sus comandos. Un nivel. */
function expandirRutinas(texto) {
  return texto.split("\n").map((l) => {
    const m = l.trim().match(/^(?:rutina|ejecuta|pon)\s+(\S+)$/i) ?? l.trim().match(/^(\S+)$/);
    const r = m && leerRutina(m[1]);
    return r ?? l;
  }).join("\n");
}
const MUEVEN = new Set(["avanzar", "girar", "mover_motor", "diagnostico", "modo_evitar"]);
let trabajoSinMotores = false; // la terminal está tocando música / hablando: el control remoto no lo corta
function comandoATool(tokens) {
  const [c0, ...r] = tokens;
  const c = c0.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const num = (i, nombre) => { const v = Number(r[i]); if (!Number.isFinite(v)) throw new Error(`falta el número de ${nombre}: ${c0} <${nombre}>`); return v; };
  const opc = (i, def) => (r[i] === undefined ? def : Number(r[i]));
  switch (c) {
    case "estado": return ["estado_robot", {}];
    case "diagnostico": case "motores": return ["diagnostico", { puertos: (r[0] ?? "BC").toUpperCase().split("").filter((x) => "ABCD".includes(x)) }];
    case "avanzar": case "adelante": case "av": return ["avanzar", { cm: num(0, "cm"), velocidad: opc(1, 30) }];
    case "retroceder": case "atras": case "re": return ["avanzar", { cm: -Math.abs(num(0, "cm")), velocidad: opc(1, 30) }];
    case "girar": case "gi": return ["girar", { grados: num(0, "grados"), velocidad: opc(1, 25) }];
    case "derecha": case "de": return ["girar", { grados: Math.abs(opc(0, 90)), velocidad: opc(1, 25) }];
    case "izquierda": case "iz": return ["girar", { grados: -Math.abs(opc(0, 90)), velocidad: opc(1, 25) }];
    case "motor": return ["mover_motor", { puerto: String(r[0] ?? "").toUpperCase(), grados: num(1, "grados"), velocidad: opc(2, 30) }];
    case "sensor": case "leer": return ["leer_sensor", { puerto: String(r[0] ?? ""), modo: opc(1, 0) }];
    case "pitar": case "pitido": case "beep": return ["pitido", { hz: opc(0, 880), ms: opc(1, 300) }];
    case "pantalla": case "escribir": {
      const palabras = r.join(" ").split(/\s+/).filter(Boolean); const lineas = []; let l = "";
      for (const w of palabras) { if ((l + " " + w).trim().length <= 11) l = (l + " " + w).trim(); else { if (l) lineas.push(l); l = w.slice(0, 11); } }
      if (l) lineas.push(l);
      return ["pantalla", { lineas: lineas.slice(0, 3).length ? lineas.slice(0, 3) : [" "] }];
    }
    case "ojos": return ["mostrar_ojos", { mirada: ["izquierda", "derecha"].includes(r[0]) ? r[0] : "centro" }];
    case "esperar": case "espera": return ["esperar", { segundos: num(0, "segundos") }];
    case "parar": case "stop": return ["detener", {}];
    case "guinar": case "guino": case "guinio": case "picar": return ["guinar", {}];
    case "celebrar": case "fiesta": case "celebracion": return ["celebrar", { segundos: opc(0, 6) }];
    case "decir": case "habla": case "di": return ["decir", { texto: r.join(" ").slice(0, 300) }];
    case "evitar": return /^(off|no|apagar|0)$/i.test(r[0] ?? "") ? ["modo_evitar", { activo: false }] : ["modo_evitar", { activo: true, distancia_cm: opc(0, undefined), retroceso_cm: opc(1, undefined) }];
    default: throw new Error(`no conozco "${c0}". Escribe ayuda para ver los comandos`);
  }
}
function textoResultado(nombre, r) {
  switch (nombre) {
    case "estado_robot": return `batería ${r.bateria_v} V · ` + Object.entries(r.puertos).map(([p, s]) => `${p}:${s}`).join("  ");
    case "avanzar": return `avancé ${r.avance_cm} cm (${r.grados_rueda}° de rueda)`;
    case "girar": return `giré ${r.giro_grados}° (${r.grados_rueda}° de rueda)`;
    case "mover_motor": return `motor ${r.motor}: ${r.grados}°`;
    case "leer_sensor": return `sensor ${r.puerto} (${r.sensor}, modo ${r.modo}) = ${r.valor}`;
    case "decir": return "dicho en los celulares en modo voz";
    case "modo_evitar": return r.activo ? `activo: retrocedo ${r.retroceso_cm} cm si algo está a menos de ${r.umbral_cm} cm (evitar off para apagar)` : "apagado";
    case "diagnostico": return Object.entries(r.giro).map(([p, g]) => `${p}: ${g}°${r.puertos.includes(p) ? (Math.abs(g) > 20 ? " ✓ gira" : " ✗ no giró") : ""}`).join("   ");
    default: return "ok";
  }
}
async function terminal(nombre, texto) {
  if (ocupado) throw new Error("el robot está ocupado (Claude u otra terminal); espera o escribe parar");
  // arma la lista de órdenes antes de mover nada: un error de escritura no deja el robot a medias
  const plan = [];
  if (/^\s*rutinas\s*$/i.test(texto)) { difundir({ t: "term", nombre, tipo: "fin", texto: "rutinas: " + rutinas().join(", ") }); return; }
  texto = expandirRutinas(texto);
  for (const linea of texto.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))) {
    const m = linea.match(/^repetir\s+(\d+)\s*:?\s*(.+)$/i);
    const veces = m ? Math.min(Number(m[1]), 50) : 1;
    const ordenes = (m ? m[2] : linea).split(";").map((s) => s.trim()).filter(Boolean);
    for (let i = 0; i < veces; i++) for (const o of ordenes) plan.push({ o, tool: comandoATool(o.split(/\s+/)) });
    if (plan.length > MAX_COMANDOS) throw new Error(`demasiadas órdenes (máximo ${MAX_COMANDOS})`);
  }
  ocupado = true;
  trabajoSinMotores = plan.every(({ tool: [n] }) => !MUEVEN.has(n));
  abortar = new AbortController();
  const señal = abortar.signal;
  difundir(estadoPublico());
  try {
    for (const { o, tool: [nombreTool, args] } of plan) {
      if (señal.aborted) throw new Error("detenido");
      const r = await ejecutar(nombreTool, args, señal);
      difundir({ t: "term", nombre, tipo: "salida", texto: `${o} → ${textoResultado(nombreTool, r)}` });
    }
    difundir({ t: "term", nombre, tipo: "fin", texto: `listo (${plan.length} ${plan.length === 1 ? "orden" : "órdenes"})` });
  } catch (e) {
    difundir({ t: "term", nombre, tipo: "error", texto: señal.aborted ? "detenido" : e.message });
  } finally {
    ocupado = false;
    trabajoSinMotores = false;
    abortar = null;
    difundir(estadoPublico());
    const sig = cola.shift();
    if (sig) turno(sig.nombre, sig.texto);
  }
}

// ------------------------------------------------------------------ control remoto (tiempo real, sin Claude)
// La página manda la acción al apretar y la repite cada ~250 ms mientras se mantiene; si deja de llegar
// (soltó, se cortó la red, se cerró la página) el robot frena a los 800 ms.
const control = { accion: "parar", nombre: null, perro: null };
const VEL_CONTROL = { adelante: [1, 1], atras: [-1, -1], izquierda: [-1, 1], derecha: [1, -1] };
async function controlar(accion, velocidad, nombre) {
  clearTimeout(control.perro);
  const { motor_izq: L, motor_der: R } = CONFIG;
  if (accion === "parar" || !VEL_CONTROL[accion]) {
    if (control.accion !== "parar") difundir({ t: "control", nombre, accion: "parar" });
    control.accion = "parar";
    await ev3.detener();
    return;
  }
  if (ocupado && !trabajoSinMotores) await parar(`${nombre} (control remoto)`);
  const giro = accion === "izquierda" || accion === "derecha";
  const v = limitar(velocidad ?? 50, 10, 100) * (giro ? 0.6 : 1);
  if (accion !== control.accion) {
    const [a, b] = VEL_CONTROL[accion];
    await ev3.correr(L, R, a * v, b * v);
    if (control.accion === "parar") difundir({ t: "control", nombre, accion });
    control.accion = accion;
    control.nombre = nombre;
  }
  control.perro = setTimeout(() => controlar("parar", 0, "seguridad"), 800);
}

// ------------------------------------------------------------------ reflejo "evitar": si algo se acerca, retrocede
const reflejo = { activo: false, umbral: 15, retroceso: 15, veces: 0 };
function puertoUltrasonico() {
  return Object.entries(puertosCache ?? {}).find(([p, s]) => /ultras/.test(s) && "1234".includes(p))?.[0] ?? null;
}
async function cicloReflejo() {
  while (reflejo.activo) {
    try {
      const p = puertoUltrasonico();
      if (!p) { difundir({ t: "reflejo", tipo: "error", texto: "no encuentro el sensor ultrasónico; modo evitar apagado" }); reflejo.activo = false; break; }
      if (!ocupado) {
        const d = await ev3.leerSensor(p, 0);
        if (d > 0 && d < reflejo.umbral) {
          ocupado = true;
          abortar = new AbortController();
          difundir(estadoPublico());
          reflejo.veces++;
          difundir({ t: "reflejo", tipo: "obstaculo", texto: `obstáculo a ${d} cm → retrocedo ${reflejo.retroceso} cm` });
          ev3.pitido(1500, 120, 40).catch(() => {});
          try {
            await ejecutar("avanzar", { cm: -reflejo.retroceso, velocidad: 35 }, abortar.signal);
            const despues = await ev3.leerSensor(p, 0);
            if (despues > 0 && despues < reflejo.umbral && Math.abs(despues - d) < 3) {
              // la distancia no cambió al retroceder: el sensor ve algo que se mueve con el robot
              modoEvitar(false);
              difundir({ t: "reflejo", tipo: "error", texto: `sigo viendo algo a ${despues} cm después de retroceder: ¿el sensor apunta a una pieza del robot o al cable? Modo evitar apagado por seguridad` });
            }
          }
          catch (e) { difundir({ t: "reflejo", tipo: "error", texto: e.message }); }
          finally { ocupado = false; abortar = null; difundir(estadoPublico()); }
        }
      }
    } catch (e) { difundir({ t: "reflejo", tipo: "error", texto: e.message }); await sleep(1000); }
    await sleep(120);
  }
}
function modoEvitar(activo, umbral, retroceso) {
  if (umbral) reflejo.umbral = limitar(umbral, 4, 100);
  if (retroceso) reflejo.retroceso = limitar(retroceso, 3, 50);
  const ya = reflejo.activo;
  reflejo.activo = activo;
  if (activo && !ya) { reflejo.veces = 0; cicloReflejo(); }
  difundir({ t: "reflejo", tipo: activo ? "on" : "off", texto: activo ? `modo evitar ACTIVO: si algo se acerca a menos de ${reflejo.umbral} cm, retrocedo ${reflejo.retroceso} cm` : `modo evitar apagado (retrocedió ${reflejo.veces} ${reflejo.veces === 1 ? "vez" : "veces"})` });
  return { activo, umbral_cm: reflejo.umbral, retroceso_cm: reflejo.retroceso };
}

// ------------------------------------------------------------------ vigilancia de sensores
// Cada 3 s mira los puertos de sensores (1-4) y avisa cuando se conecta o desconecta algo.
const vistos = {};
async function vigilarSensores() {
  try {
    const ps = await ev3.puertos();
    puertosCache = ps;
    for (const p of ["1", "2", "3", "4"]) {
      if (p in vistos && vistos[p] !== ps[p]) {
        const conectado = ps[p] !== "vacío" && ps[p] !== "error";
        difundir({ t: "puerto", puerto: p, antes: vistos[p], ahora: ps[p] });
        ev3.pitido(conectado ? 1200 : 400, 150, 30).catch(() => {});
        if (conectado) { programarOjos(4000); ev3.pantalla(["Puerto " + p, ps[p].normalize("NFD").replace(/[\u0300-\u036f]/g, "").slice(0, 11)]).catch(() => {}); }
      }
      vistos[p] = ps[p];
    }
  } catch { /* EV3 desconectado: se reintenta */ }
}
setInterval(vigilarSensores, 3000);

async function parar(nombre) {
  cola.length = 0;
  if (reflejo.activo) modoEvitar(false);
  abortar?.abort();
  try { await ev3.detener(); } catch { /* si no hay conexión no hay motores en marcha */ }
  difundir({ t: "parar", nombre });
  difundir(estadoPublico());
}

// ------------------------------------------------------------------ servidor web
const leerCuerpo = (req) => new Promise((res) => { let s = ""; req.on("data", (c) => { s += c; if (s.length > 4000) req.destroy(); }); req.on("end", () => { try { res(JSON.parse(s || "{}")); } catch { res({}); } }); });
const limpiar = (s, max) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
const PAGINA = join(AQUI, "public", "index.html");

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.method === "GET" && url.pathname === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store, max-age=0" }); return res.end(readFileSync(PAGINA)); }
  if (req.method === "GET" && (url.pathname === "/icono.png" || url.pathname === "/manifest.json")) {
    res.writeHead(200, { "content-type": url.pathname.endsWith(".png") ? "image/png" : "application/manifest+json", "cache-control": "max-age=3600" });
    return res.end(readFileSync(join(AQUI, "public", url.pathname.slice(1))));
  }
  if (url.pathname !== "/" && !claveOk(req.headers["x-clave"] ?? url.searchParams.get("clave"))) return json(401, { error: "clave de equipo incorrecta" });
  if (req.method === "GET" && url.pathname === "/eventos") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ t: "hola", historial, estado: estadoPublico() })}\n\n`);
    clientes.add(res);
    const latido = setInterval(() => res.write(": latido\n\n"), 20000);
    req.on("close", () => { clearInterval(latido); clientes.delete(res); });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/mensaje") {
    const b = await leerCuerpo(req);
    const nombre = limpiar(b.nombre, 30) || "Alguien";
    const texto = limpiar(b.texto, 500);
    if (!texto) return json(400, { error: "mensaje vacío" });
    difundir({ t: "usuario", nombre, texto });
    programarOjos();
    ev3.mensaje(nombre, texto).catch(() => {});
    if (ocupado) { cola.push({ nombre, texto }); difundir(estadoPublico()); }
    else turno(nombre, texto);
    return json(202, { ok: true });
  }
  if (req.method === "GET" && url.pathname === "/api/tts") {
    try {
      const f = await audioDe(url.searchParams.get("t") ?? "");
      const datos = readFileSync(f);
      const base = { "content-type": "audio/mp4", "cache-control": "private, max-age=86400", "accept-ranges": "bytes" };
      // Safari en iPhone pide los audios por rangos (bytes=0-1 primero) y no reproduce si no se los dan
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
      if (m) {
        const ini = m[1] === "" ? Math.max(0, datos.length - Number(m[2])) : Number(m[1]);
        const fin = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), datos.length - 1) : datos.length - 1;
        if (ini > fin || ini >= datos.length) { res.writeHead(416, { "content-range": `bytes */${datos.length}` }); return res.end(); }
        res.writeHead(206, { ...base, "content-range": `bytes ${ini}-${fin}/${datos.length}`, "content-length": fin - ini + 1 });
        return res.end(datos.subarray(ini, fin + 1));
      }
      res.writeHead(200, { ...base, "content-length": datos.length });
      return res.end(datos);
    } catch (e) { return json(500, { error: `no pude generar la voz: ${e.message}` }); }
  }
  if (req.method === "GET" && url.pathname === "/api/voces") return json(200, [...voces].map(([id, v]) => ({ id: id.slice(0, 4), estado: v.estado, nav: v.nav })));
  if (req.method === "GET" && url.pathname === "/api/estado") return json(200, estadoPublico());
  if (req.method === "POST" && url.pathname === "/api/voz") {
    // el celular en modo voz avisa que tiene el audio activo (latido cada 10 s; se olvida a los 25 s)
    const b = await leerCuerpo(req);
    const id = limpiar(b.id, 40);
    if (id) {
      const nuevo = !voces.has(id);
      clearTimeout(voces.get(id)?.timer);
      if (b.estado && voces.get(id)?.estado !== b.estado) console.log(`[voz ${id.slice(0, 4)}] ${limpiar(b.estado, 200)}`);
      voces.set(id, { nav: limpiar(req.headers["user-agent"], 120), estado: limpiar(b.estado, 200), timer: setTimeout(() => { voces.delete(id); difundir(estadoPublico()); }, 25000) });
      if (nuevo) { difundir(estadoPublico()); difundir({ t: "aviso", texto: `🗣️ un celular activó la voz (${voces.size} en total)` }); }
    }
    return json(200, { ok: true, voces: voces.size });
  }
  if (req.method === "POST" && url.pathname === "/api/terminal") {
    const b = await leerCuerpo(req);
    const nombre = limpiar(b.nombre, 30) || "Alguien";
    const texto = String(b.texto ?? "").slice(0, 2000);
    if (!texto.trim()) return json(400, { error: "comando vacío" });
    difundir({ t: "term", nombre, tipo: "cmd", texto });
    try {
      if (/^\s*(parar|stop)\s*$/i.test(texto)) { await parar(nombre); difundir({ t: "term", nombre, tipo: "fin", texto: "detenido" }); return json(200, { ok: true }); }
      terminal(nombre, texto).catch((e) => difundir({ t: "term", nombre, tipo: "error", texto: e.message }));
      return json(202, { ok: true });
    } catch (e) { return json(400, { error: e.message }); }
  }
  if (req.method === "POST" && url.pathname === "/api/control") {
    const b = await leerCuerpo(req);
    try { await controlar(String(b.accion), Number(b.velocidad), limpiar(b.nombre, 30) || "Alguien"); return json(200, { ok: true, accion: control.accion }); }
    catch (e) { return json(503, { error: e.message }); }
  }
  if (req.method === "POST" && url.pathname === "/api/parar") { const b = await leerCuerpo(req); await parar(limpiar(b.nombre, 30) || "Alguien"); return json(200, { ok: true }); }
  if (req.method === "POST" && url.pathname === "/api/reiniciar") {
    if (ocupado) return json(409, { error: "espera a que termine el turno o pulsa PARAR" });
    const b = await leerCuerpo(req);
    mensajes = [];
    difundir({ t: "reinicio", nombre: limpiar(b.nombre, 30) || "Alguien" });
    return json(200, { ok: true });
  }
  json(404, { error: "no existe" });
}).listen(PUERTO, "127.0.0.1", async () => {
  console.log(`Robot del equipo en http://127.0.0.1:${PUERTO}/  (modelo ${MODELO}, presupuesto USD ${PRESUPUESTO}, EV3 ${ruta})`);
  try { console.log("EV3 conectado, batería", await ev3.bateria(), "V"); mostrarOjos(); } catch (e) { console.log("EV3 todavía no responde:", e.message); }
});

for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {
  setTimeout(() => process.exit(0), 1000).unref();
  ev3.detener().catch(() => {}).finally(() => setTimeout(() => process.exit(0), 150));
});
