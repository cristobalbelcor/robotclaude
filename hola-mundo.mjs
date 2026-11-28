import { EV3 } from "./ev3.mjs";
const ruta = process.argv[2] ?? "usb";
const ev3 = new EV3({ ruta, transporte: ruta === "usb" ? "hidapi" : ruta.includes("hidraw") ? "hid" : "serial" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  console.log("Conectado. Batería:", await ev3.bateria(), "V");
  await ev3.pantalla(["Hola", "mundo!"]);
  for (const [hz, ms] of [[523, 180], [659, 180], [784, 180], [1047, 400]]) { await ev3.pitido(hz, ms, 40); await sleep(ms + 30); }
  console.log("Hola mundo mostrado en la pantalla del EV3");
} catch (e) { console.log("ERROR:", e.message); process.exitCode = 1; }
ev3.cerrar(); setTimeout(() => process.exit(), 300);
