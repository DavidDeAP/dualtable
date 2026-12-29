'use strict';

const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const RoomManager = require('./server/roomManager');
const { getPublicGameList } = require('./server/gameRegistry');

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: true,
    methods: ['GET', 'POST'],
  },
  pingInterval: 10000,
  pingTimeout: 8000,
});

const roomManager = new RoomManager(io);

app.disable('x-powered-by');
app.use(express.json());

// Static files (frontend app + modular games)
app.use(express.static(path.join(__dirname, 'public')));

// PaaS healthcheck endpoint (Render / Railway)
app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'DualTable',
    version: '2.0.0',
    uptime: Math.floor(process.uptime()),
    rooms: roomManager.getRoomCount(),
  });
});

// Public game registry metadata for modular selector
app.get('/api/games', (_req, res) => {
  res.json({ games: getPublicGameList() });
});

// Dynamic QR code generator using the client-supplied window.location.origin
app.get('/api/qr', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '');
    if (!rawUrl) {
      return res.status(400).json({ error: 'Missing url parameter' });
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return res.status(400).json({ error: 'Invalid URL' });
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return res.status(400).json({ error: 'Unsupported URL protocol' });
    }

    const roomCode = parsed.searchParams.get('room') || '';
    if (!/^[A-Z]{4}$/.test(roomCode)) {
      return res.status(400).json({ error: 'Invalid room code in QR URL' });
    }

    const dataUrl = await QRCode.toDataURL(parsed.toString(), {
      width: 320,
      margin: 2,
      color: {
        dark: '#090B10',
        light: '#FFFFFF',
      },
      errorCorrectionLevel: 'M',
    });

    res.json({ dataUrl, url: parsed.toString() });
  } catch (err) {
    console.error('QR generation failed:', err);
    res.status(500).json({ error: 'Could not generate QR code' });
  }
});

// Dual-phone vertical test bench for desktop browsers
app.get('/dev-dual', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dev-dual.html'));
});

// Socket.io real-time signaling & gameplay
io.on('connection', (socket) => {
  socket.emit('games:list', { games: getPublicGameList() });

  socket.on('room:create', (payload, ack) => {
    const gameId = payload && typeof payload.gameId === 'string' ? payload.gameId : undefined;
    const result = roomManager.createRoom(socket, gameId);
    if (typeof ack === 'function') ack(result);
    else socket.emit('room:joined', result);
  });

  socket.on('room:join', (payload, ack) => {
    const code = payload && typeof payload === 'object' ? payload.code : payload;
    const result = roomManager.joinRoom(socket, code);
    if (typeof ack === 'function') ack(result);
    else socket.emit('room:joined', result);
  });

  socket.on('room:leave', () => {
    roomManager.leaveRoom(socket);
  });

  socket.on('room:selectGame', (payload, ack) => {
    const gameId = payload && payload.gameId;
    const result = roomManager.selectGame(socket, gameId);
    if (typeof ack === 'function') ack(result);
  });

  socket.on('room:updateSettings', (payload, ack) => {
    const result = roomManager.updateSettings(socket, payload);
    if (typeof ack === 'function') ack(result);
  });

  socket.on('calibration:ready', (payload) => {
    const isReady = Boolean(payload && payload.ready);
    roomManager.setCalibrationReady(socket, isReady);
  });

  socket.on('room:backToCalibration', () => {
    roomManager.returnToCalibration(socket);
  });

  socket.on('game:input', (payload) => {
    roomManager.forwardInput(socket, payload);
  });

  socket.on('game:rematch', () => {
    roomManager.requestRematch(socket);
  });

  socket.on('disconnect', () => {
    roomManager.leaveRoom(socket);
  });
});

function getLocalNetworkAddresses() {
  const nets = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push(net.address);
      }
    }
  }
  return addresses;
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

server.listen(PORT, HOST, () => {
  console.log(`\n  DualTable v2 server listening on http://localhost:${PORT}`);
  console.log(`  Dual test bench: http://localhost:${PORT}/dev-dual`);
  console.log(`  Healthcheck:     http://localhost:${PORT}/health`);
  const lan = getLocalNetworkAddresses();
  if (lan.length > 0) {
    console.log('  Local Wi-Fi URLs:');
    for (const ip of lan) {
      console.log(`    -> http://${ip}:${PORT}`);
    }
  }
  console.log('');
});

module.exports = { app, server, io };
