# DualTable

Aplicación web multijugador en tiempo real diseñada para jugar juntando **dos móviles en posición vertical borde superior contra borde superior** sobre una mesa. Primer minijuego incluido: **Air Hockey neón** con física autoritativa en servidor a 60 Hz.

## Arquitectura modular

```
server.js                     # Express + Socket.io + /health + /api/qr + /dev-dual
server/
  roomManager.js              # Gestión de salas en memoria (códigos de 4 letras)
  gameRegistry.js             # Registro de minijuegos (extensible)
games/
  airHockey/server.js         # Simulación física a 60 Hz con sub-steps y detección continua
public/
  index.html                  # UI responsive sin scroll ni zoom (Lobby, QR, Calibración, Juego)
  dev-dual.html               # Banco de pruebas con 2 iframes móviles enfrentados
  css/styles.css              # Estética arcade neón (#0B0F1A, cian & magenta)
  js/coordinates.js           # Proyección normalizada J1/J2 (Y = 1 como unión física)
  js/calibration.js           # Guías luminosas de alineación de bordes superiores
  js/audio.js                 # Síntesis ligera con Web Audio API (desbloqueo iOS Safari)
  js/socketClient.js          # Conexión relativa io() sin host/puerto fijo
  js/games/registry.js        # Cargador dinámico de clientes por minijuego
  games/airHockey/client.js   # Render Canvas 60 FPS, interpolación, estela y controles táctiles
```

### Cómo añadir un nuevo minijuego
1. Crea `games/<tuJuego>/server.js` con la lógica autoritativa y métodos `startMatch()`, `handlePaddleInput()` (o tus eventos) y `destroy()`.
2. Regístralo en `server/gameRegistry.js` con `available: true` y su `createInstance`.
3. Crea `public/games/<tuJuego>/client.js` usando `globalToLocal` y `localToGlobal` desde `/js/coordinates.js`.
4. Añade su cargador en `public/js/games/registry.js`.

## Ejecutar en red local (Wi-Fi)

```bash
npm install
npm start
```

El servidor escucha en `0.0.0.0:3000` (o `process.env.PORT`) y muestra en consola la IP local de tu Wi-Fi (por ejemplo `http://192.168.1.XX:3000`).

- **Pruebas en PC:** abre `http://localhost:3000/dev-dual`.
- **Healthcheck:** `GET /health` devuelve `200 OK`.

## Exponer con HTTPS para dos móviles reales

Algunas APIs móviles (como portapapeles, Wake Lock y cámara/QR cómodos) funcionan mejor bajo HTTPS. Con el servidor corriendo en el puerto `3000`, puedes usar **Cloudflare Tunnel** (sin cuenta) o **ngrok**:

```bash
# Opción A: Cloudflare Quick Tunnel
npx cloudflared tunnel --url http://localhost:3000

# Opción B: ngrok
ngrok http 3000
```

Abre la URL `https://...` generada en el primer móvil, pulsa **Crear sala** y escanea el QR con el segundo móvil.

## Despliegue en Render o Railway desde GitHub

### Render (Web Service)
1. Sube este repositorio a GitHub.
2. En [Render](https://render.com), crea un **New Web Service** conectado al repositorio.
3. Configura:
   - **Environment:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
4. Pulsa **Deploy Web Service**. Render inyectará automáticamente la variable `PORT`.

### Railway
1. Sube este repositorio a GitHub.
2. En [Railway](https://railway.app), crea un **New Project → Deploy from GitHub repo**.
3. Railway detecta automáticamente Node.js (`>=18`) y ejecuta `npm start` leyendo `process.env.PORT`.
4. (Opcional) Configura `/health` como Healthcheck Path en **Settings → Deploy**.
5. Genera un dominio público en **Settings → Networking → Generate Domain**.

## Verificación automática

```bash
npm test
```
