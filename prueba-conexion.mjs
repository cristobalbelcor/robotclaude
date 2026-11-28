import { EV3 } from "./ev3.mjs";
const ruta = process.argv[2] ?? "usb";
const ev3 = new EV3({ ruta, transporte: ruta === "usb" ? "hidapi" : ruta.includes("hidraw") ? "hid" : "serial" });
try {
  console.log("Batería:", await ev3.bateria(), "V");
  for (const [p, t] of Object.entries(await ev3.puertos())) console.log(`  Puerto ${p}: ${t}`);
  await ev3.pitido(660, 200); await new Promise(r => setTimeout(r, 250)); await ev3.pitido(990, 300);
  console.log("Pitido enviado: conexión OK");
} catch (e) { console.log("ERROR:", e.message); process.exitCode = 1; }
ev3.cerrar(); setTimeout(() => process.exit(), 300);
