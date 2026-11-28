# robotclaude

Un robot LEGO MINDSTORMS EV3 que **todo un equipo maneja desde el navegador**, cada uno desde su computador o su celular: le escriben en lenguaje natural y Claude decide los movimientos, lo llevan con un control remoto en tiempo real, le dan comandos desde una terminal, y un iPhone montado al frente le pone **cara y voz**.

Lo construimos en un día para un evento de robótica con Claude.

<p align="center">
  <img src="media/robot-con-cara.jpg" width="62%" alt="El robot EV3 con el sensor ultrasónico arriba y un iPhone al frente mostrando sus ojos">
  <img src="media/robot-andando.gif" width="30%" alt="El robot andando con la cara en el celular">
</p>

## Qué hace

| | |
|---|---|
| 💬 **Chat con Claude** | Cualquiera del equipo escribe «avanza 20 cm y gira a la derecha» o «¿qué tienes al frente?». Claude usa las herramientas del robot (motores, sensores, pantalla, sonido) y responde qué hizo y qué midió. Todos ven la misma conversación en vivo. |
| 🎮 **Control remoto** | Flechas para el celular: mantener apretado = el robot se mueve; soltar = frena. Si se pierde la señal, frena solo en menos de un segundo. |
| ⌨️ **Terminal del robot** | Comandos directos sin pasar por Claude: `avanzar 20`, `derecha 90`, `sensor 4`, `repetir 4: avanzar 20; derecha 90`, `diagnostico`… |
| 🗣️ **Cara y voz en el celular** | Un iPhone montado en el robot muestra un rostro animado (parpadea, mira, guiña, celebra) y dice en voz alta las respuestas. Manteniendo el dedo sobre los ojos se le habla. |
| 🦇 **Modo evitar** | Con el sensor ultrasónico, si algo se acerca retrocede, y se apaga solo si detecta que el «obstáculo» se mueve con él. |
| 🎵 **Rutinas** | Canciones y celebraciones guardadas (`rutinas/*.txt`) que se lanzan con un botón, desde la terminal o pidiéndoselas a Claude. |
| 👀 **Pantalla del EV3** | Ojos con pestañas que parpadean, los mensajes del equipo (se borran a los 5 s), carita de celebración con festones. |

## Cómo se hizo

1. **Primer contacto.** El EV3 con su firmware original se controla con *comandos directos*: paquetes de bytes que el ladrillo ejecuta al llegar. Primero por Bluetooth, después por USB (HID). El «hola mundo» fue escribir en su pantalla y tocar cuatro notas.

   <img src="media/ev3-hola-mundo.jpg" width="45%" alt="El ladrillo EV3 conectado">

2. **Encontrar los motores.** La lectura de tipo de los puertos de motor del EV3 no es fiable (dice «error» aunque haya un motor), así que el comando `diagnostico` gira cada motor un instante y mide sus encoders: así se supo que las ruedas estaban en A y D.
3. **Darle cerebro.** El servidor expone las capacidades del robot como herramientas para Claude (API de Mensajes con uso de herramientas). Claude actúa primero y cuenta después, y dice la verdad cuando algo falla.
4. **Abrirlo al equipo.** El robot está por USB en un Mac; el equipo entra por una Raspberry Pi que hace de puerta (Tailscale y un subdominio), unida al Mac con un túnel SSH inverso.
5. **Darle personalidad.** Ojos en la pantalla del EV3, y un celular como cara y altavoz. En iPhone, Safari no reproduce la voz del navegador de forma fiable, así que el Mac genera el audio y el celular lo reproduce como un audio normal (por eso el servidor responde por rangos, como exige Safari).

   <p><img src="media/robot-cara-celular.jpg" width="30%" alt="El celular montado como cara del robot"> <img src="media/cara-ilustrada.png" width="30%" alt="Rostro ilustrado a color"> <img src="media/cara-celebracion.png" width="30%" alt="Rostro celebrando"></p>

🎬 Video: [`media/robot-andando.mp4`](media/robot-andando.mp4)

## Robot virtual: el simulador en que nos basamos

Antes de tocar el robot real se puede practicar con su **gemelo en 3D en el navegador**. Para eso este repositorio incluye, como submódulo, **[spinecord](https://github.com/JairoTorregrosa/spinecord)** de **Jairo Torregrosa** (licencia MIT): la herramienta del workshop *Claude for Robotics* con la que Claude maneja un LEGO EV3 por MCP, y su simulador.

```sh
git clone --recurse-submodules https://github.com/cristobalbelcor/robotclaude
# o, si ya lo clonaste:  git submodule update --init
```

Para dejarlo funcionando, abre un agente de código (Claude Code u otro) y pídele que siga su guía de instalación:

```text
Read simulador/spinecord/.claude/skills/setup-spinecord/SKILL.md and follow it.
```

Instala lo necesario (git, bun, el CLI `ant` y Claude Code), inicia sesión con los créditos de la organización y abre la vista 3D: le dices «avanza 30 cm y gira 90 grados a la izquierda» y el robot virtual se mueve. Trae mapas para practicar (sala, pista, slalom, laberinto, reparto, bodega) en `simulador/spinecord/deployments/orugas/worlds/`. Todos los detalles, en su [README](https://github.com/JairoTorregrosa/spinecord#readme).

**Simulador y robot real:** spinecord conecta el EV3 por USB desde Chrome (WebHID) en la misma máquina. Este repositorio agrega lo que necesitábamos para el evento: que **todo un equipo** maneje el robot real **a distancia** (página compartida, control remoto, terminal, voz y cara). Puedes practicar en el gemelo de spinecord y llevar las mismas órdenes al robot real.

## Arquitectura

```
Equipo (navegador / celular)
   │  https (subdominio)  o  Tailscale
   ▼
Raspberry Pi  ── solo hace de puerta: socat / cloudflared
   │  túnel SSH inverso
   ▼
Mac: server.mjs  ── página + Claude (API) + voz (say + ffmpeg)
   │  USB HID (comandos directos)
   ▼
LEGO EV3 (firmware original): motores A/D, ultrasónico en 4
```

## Tecnología

- **Node.js** sin framework: `node:http`, eventos en vivo por **Server-Sent Events**.
- **`@anthropic-ai/sdk`**: Claude con herramientas propias (avanzar, girar, leer sensores, pantalla, sonido, rutinas…), respuesta en streaming.
- **`node-hid`** para el USB del EV3 en macOS; en Linux se usa `/dev/hidraw` directamente.
- Protocolo de **comandos directos del EV3** escrito a mano (`ev3.mjs`): motores sincronizados, contadores de giro, sensores en unidades reales, dibujo en la pantalla en trozos de menos de 1 KB.
- Página única en **HTML/CSS/JS**: chat, control remoto con *pointer events*, terminal, y un rostro **SVG** animado instalable como app en el iPhone (pantalla completa).
- Voz: `say` de macOS + **ffmpeg** (compresor y limitador para que suene fuerte).
- Infraestructura: **launchd** en el Mac, **systemd + socat** en la Raspberry Pi, **Tailscale** y **Cloudflare Tunnel** (ejemplos en `infra/`).

## Correrlo

```sh
npm install
echo "una-clave-del-equipo" > clave.txt          # la página la pide una vez
ANTHROPIC_PROFILE=<tu-perfil> node server.mjs      # o ANTHROPIC_API_KEY=…
# abre http://127.0.0.1:8160/
```

- Medidas y puertos del robot en `robot.json` (diámetro de rueda, distancia entre ruedas, motores izquierdo y derecho).
- Variables: `PUERTO` (8160), `MODELO`, `PRESUPUESTO_USD` (tope de gasto por arranque), `EV3_RUTA` (`usb`, `/dev/hidrawN` o `/dev/cu.NOMBRE` por Bluetooth), `VOZ` (voz de `say`).
- Prueba sin Claude: `node hola-mundo.mjs`.

## Créditos

- **[spinecord](https://github.com/JairoTorregrosa/spinecord)**, de Jairo Torregrosa: el simulador y la herramienta MCP del workshop *Claude for Robotics* (Claude Community), en `simulador/spinecord` (MIT).
- Workshop *Claude for Robotics*, 28 de noviembre de 2026, Escuela Tecnológica Instituto Técnico Central.

Seguridad: la página pide una clave de equipo, el robot tiene límites de velocidad y distancia por orden, PARAR (o Esc) frena todo para todos, y el control remoto frena solo si deja de recibir señal.
