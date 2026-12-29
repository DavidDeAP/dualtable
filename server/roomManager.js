'use strict';

const { getDefaultGameId, getGameDefinition } = require('./gameRegistry');

// Unambiguous uppercase letters for easy phone typing & reading
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LENGTH = 4;

const VALID_MODES = new Set(['normal', 'double', 'crazy']);
const VALID_BASE_TARGETS = new Set([3, 5, 7]);

const TIMER_BY_BASE_TARGET = {
  3: 60,
  5: 90,
  7: 120,
};

function computeEffectiveSettings(raw) {
  const mode = VALID_MODES.has(raw.mode) ? raw.mode : 'normal';
  const baseTarget = VALID_BASE_TARGETS.has(Number(raw.baseTarget)) ? Number(raw.baseTarget) : 5;
  const timerEnabled = Boolean(raw.timerEnabled);
  const targetScore = mode === 'double' ? baseTarget * 2 : baseTarget;
  const timerSeconds = timerEnabled ? TIMER_BY_BASE_TARGET[baseTarget] : 0;

  return {
    mode,
    baseTarget,
    targetScore,
    timerEnabled,
    timerSeconds,
  };
}

class RoomManager {
  constructor(io) {
    this.io = io;
    this.rooms = new Map(); // code -> room
    this.socketToRoom = new Map(); // socket.id -> { code, playerNum }
  }

  generateCode() {
    let code = '';
    for (let attempt = 0; attempt < 50; attempt++) {
      code = '';
      for (let i = 0; i < CODE_LENGTH; i++) {
        code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    return Math.random().toString(36).slice(2, 6).toUpperCase();
  }

  createRoom(socket, requestedGameId) {
    this.leaveRoom(socket);

    const code = this.generateCode();
    const def = getGameDefinition(requestedGameId);
    const gameId = def && def.available ? def.id : getDefaultGameId();

    const room = {
      code,
      gameId,
      status: 'waiting', // 'waiting' | 'calibration' | 'playing'
      players: {
        1: socket.id,
        2: null,
      },
      settings: computeEffectiveSettings({
        mode: 'normal',
        baseTarget: 5,
        timerEnabled: false,
      }),
      readyPlayers: new Set(),
      gameInstance: null,
      createdAt: Date.now(),
    };

    this.rooms.set(code, room);
    this.socketToRoom.set(socket.id, { code, playerNum: 1 });
    socket.join(code);

    return {
      ok: true,
      code,
      playerNum: 1,
      gameId,
      status: room.status,
      settings: { ...room.settings },
    };
  }

  joinRoom(socket, rawCode) {
    const code = String(rawCode || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z]/g, '');

    if (code.length !== CODE_LENGTH) {
      return { ok: false, error: 'El código debe tener 4 letras.' };
    }

    const room = this.rooms.get(code);
    if (!room) {
      return { ok: false, error: `La sala ${code} no existe o ha expirado.` };
    }

    const existing = this.socketToRoom.get(socket.id);
    if (existing && existing.code === code) {
      return {
        ok: true,
        code,
        playerNum: existing.playerNum,
        gameId: room.gameId,
        status: room.status,
        settings: { ...room.settings },
      };
    }

    this.leaveRoom(socket);

    let assignedSlot = null;
    if (!room.players[1]) assignedSlot = 1;
    else if (!room.players[2]) assignedSlot = 2;

    if (!assignedSlot) {
      return { ok: false, error: `La sala ${code} ya está llena (2/2 jugadores).` };
    }

    room.players[assignedSlot] = socket.id;
    this.socketToRoom.set(socket.id, { code, playerNum: assignedSlot });
    socket.join(code);

    if (room.players[1] && room.players[2]) {
      room.status = 'calibration';
      room.readyPlayers.clear();
      this._emitRoomState(room);
    }

    return {
      ok: true,
      code,
      playerNum: assignedSlot,
      gameId: room.gameId,
      status: room.status,
      settings: { ...room.settings },
    };
  }

  updateSettings(socket, partial) {
    const entry = this.socketToRoom.get(socket.id);
    if (!entry) return { ok: false, error: 'No estás en ninguna sala.' };
    const room = this.rooms.get(entry.code);
    if (!room) return { ok: false, error: 'Sala no encontrada.' };
    if (entry.playerNum !== 1) return { ok: false, error: 'Solo el anfitrión puede cambiar los ajustes.' };
    if (room.status === 'playing') return { ok: false, error: 'No se puede cambiar durante la partida.' };

    const merged = {
      mode: partial && partial.mode !== undefined ? partial.mode : room.settings.mode,
      baseTarget:
        partial && partial.baseTarget !== undefined ? Number(partial.baseTarget) : room.settings.baseTarget,
      timerEnabled:
        partial && partial.timerEnabled !== undefined ? Boolean(partial.timerEnabled) : room.settings.timerEnabled,
    };

    room.settings = computeEffectiveSettings(merged);
    // Clear ready confirmations so both players acknowledge updated rules
    room.readyPlayers.clear();

    this.io.to(room.code).emit('room:settingsUpdated', {
      settings: { ...room.settings },
      readyPlayers: [],
    });

    if (room.status === 'calibration') {
      this.io.to(room.code).emit('calibration:update', { readyPlayers: [] });
    }

    return { ok: true, settings: { ...room.settings } };
  }

  selectGame(socket, gameId) {
    const entry = this.socketToRoom.get(socket.id);
    if (!entry) return { ok: false, error: 'No estás en ninguna sala.' };
    const room = this.rooms.get(entry.code);
    if (!room) return { ok: false, error: 'Sala no encontrada.' };
    if (entry.playerNum !== 1) return { ok: false, error: 'Solo el anfitrión puede cambiar de minijuego.' };

    const def = getGameDefinition(gameId);
    if (!def || !def.available) {
      return { ok: false, error: 'Este minijuego estará disponible próximamente.' };
    }

    room.gameId = def.id;
    this._stopGameInstance(room);
    room.readyPlayers.clear();
    room.status = room.players[1] && room.players[2] ? 'calibration' : 'waiting';
    this._emitRoomState(room);
    return { ok: true, gameId: def.id };
  }

  setCalibrationReady(socket, isReady) {
    const entry = this.socketToRoom.get(socket.id);
    if (!entry) return { ok: false };
    const room = this.rooms.get(entry.code);
    if (!room || !room.players[1] || !room.players[2]) return { ok: false };
    if (room.status !== 'calibration') return { ok: false };

    if (isReady) room.readyPlayers.add(entry.playerNum);
    else room.readyPlayers.delete(entry.playerNum);

    this.io.to(room.code).emit('calibration:update', {
      readyPlayers: Array.from(room.readyPlayers),
    });

    if (room.readyPlayers.has(1) && room.readyPlayers.has(2)) {
      this._startGame(room);
    }
    return { ok: true };
  }

  returnToCalibration(socket) {
    const entry = this.socketToRoom.get(socket.id);
    if (!entry) return;
    const room = this.rooms.get(entry.code);
    if (!room) return;
    this._stopGameInstance(room);
    room.readyPlayers.clear();
    room.status = room.players[1] && room.players[2] ? 'calibration' : 'waiting';
    this._emitRoomState(room);
  }

  forwardInput(socket, payload) {
    const entry = this.socketToRoom.get(socket.id);
    if (!entry) return;
    const room = this.rooms.get(entry.code);
    if (!room || !room.gameInstance || room.status !== 'playing') return;
    room.gameInstance.handlePaddleInput(entry.playerNum, payload);
  }

  requestRematch(socket) {
    const entry = this.socketToRoom.get(socket.id);
    if (!entry) return;
    const room = this.rooms.get(entry.code);
    if (!room || !room.gameInstance || room.status !== 'playing') return;
    room.gameInstance.handleRematchVote(entry.playerNum);
  }

  leaveRoom(socket) {
    const entry = this.socketToRoom.get(socket.id);
    if (!entry) return;
    const { code, playerNum } = entry;
    this.socketToRoom.delete(socket.id);
    socket.leave(code);

    const room = this.rooms.get(code);
    if (!room) return;

    if (room.players[playerNum] === socket.id) {
      room.players[playerNum] = null;
    }

    this._stopGameInstance(room);
    room.readyPlayers.clear();

    const remainingCount = (room.players[1] ? 1 : 0) + (room.players[2] ? 1 : 0);
    if (remainingCount === 0) {
      this.rooms.delete(code);
      return;
    }

    room.status = 'waiting';
    this.io.to(code).emit('room:opponentLeft', {
      leftPlayer: playerNum,
      remainingPlayer: room.players[1] ? 1 : 2,
    });
    this._emitRoomState(room);
  }

  _startGame(room) {
    this._stopGameInstance(room);
    const def = getGameDefinition(room.gameId);
    if (!def || !def.createInstance) return;
    room.status = 'playing';
    this._emitRoomState(room);
    room.gameInstance = def.createInstance(room, this.io);
    room.gameInstance.startMatch(room.settings);
  }

  _stopGameInstance(room) {
    if (room.gameInstance) {
      room.gameInstance.destroy();
      room.gameInstance = null;
    }
  }

  _emitRoomState(room) {
    this.io.to(room.code).emit('room:state', {
      code: room.code,
      gameId: room.gameId,
      status: room.status,
      settings: { ...room.settings },
      playersConnected: [
        ...(room.players[1] ? [1] : []),
        ...(room.players[2] ? [2] : []),
      ],
      readyPlayers: Array.from(room.readyPlayers),
    });
  }

  getRoomCount() {
    return this.rooms.size;
  }
}

RoomManager.computeEffectiveSettings = computeEffectiveSettings;
module.exports = RoomManager;
