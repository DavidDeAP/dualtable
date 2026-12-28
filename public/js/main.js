/**
 * DualTable - Main Application Controller
 * Coordinates lobby, QR pairing, game selector, calibration, and active game module.
 */

import { createSocketClient } from './socketClient.js';
import { audio } from './audio.js';
import { CalibrationGuide } from './calibration.js';
import { loadGameModule } from './games/registry.js';

const screens = {
  lobby: document.getElementById('screen-lobby'),
  join: document.getElementById('screen-join'),
  room: document.getElementById('screen-room'),
  calibration: document.getElementById('screen-calibration'),
  game: document.getElementById('screen-game'),
};

const els = {
  btnCreateRoom: document.getElementById('btn-create-room'),
  btnOpenJoin: document.getElementById('btn-open-join'),
  lobbyError: document.getElementById('lobby-error'),
  inputRoomCode: document.getElementById('input-room-code'),
  btnJoinSubmit: document.getElementById('btn-join-submit'),
  btnJoinBack: document.getElementById('btn-join-back'),
  joinError: document.getElementById('join-error'),
  displayRoomCode: document.getElementById('display-room-code'),
  imgRoomQr: document.getElementById('img-room-qr'),
  btnCopyLink: document.getElementById('btn-copy-link'),
  roomStatusText: document.getElementById('room-status-text'),
  roomGameList: document.getElementById('room-game-list'),
  btnRoomLeave: document.getElementById('btn-room-leave'),
  calCanvas: document.getElementById('calibration-canvas'),
  calPlayerChip: document.getElementById('cal-player-chip'),
  calPillSelf: document.getElementById('cal-pill-self'),
  calPillOpp: document.getElementById('cal-pill-opp'),
  btnCalReady: document.getElementById('btn-cal-ready'),
  btnCalGame: document.getElementById('btn-cal-game'),
  btnCalExit: document.getElementById('btn-cal-exit'),
  gameCanvas: document.getElementById('game-canvas'),
  hudScoreP1: document.getElementById('hud-score-p1'),
  hudScoreP2: document.getElementById('hud-score-p2'),
  hudRoleLabel: document.getElementById('hud-role-label'),
  btnMute: document.getElementById('btn-mute'),
  btnGameExit: document.getElementById('btn-game-exit'),
  centerBanner: document.getElementById('center-banner'),
  bannerText: document.getElementById('banner-text'),
  modalGameOver: document.getElementById('modal-gameover'),
  gameOverTitle: document.getElementById('gameover-title'),
  finalScoreP1: document.getElementById('final-score-p1'),
  finalScoreP2: document.getElementById('final-score-p2'),
  rematchStatus: document.getElementById('rematch-status'),
  btnRematch: document.getElementById('btn-rematch'),
  btnGameOverMenu: document.getElementById('btn-gameover-menu'),
  modalOpponentLeft: document.getElementById('modal-opponent-left'),
  opponentLeftText: document.getElementById('opponent-left-text'),
  btnOppWait: document.getElementById('btn-opp-wait'),
  btnOppMenu: document.getElementById('btn-opp-menu'),
  modalGameSelector: document.getElementById('modal-game-selector'),
  modalGameList: document.getElementById('modal-game-list'),
  btnCloseGameModal: document.getElementById('btn-close-game-modal'),
};

const state = {
  socket: createSocketClient(),
  roomCode: null,
  playerNum: 1,
  gameId: 'airHockey',
  games: [],
  myReady: false,
  rematchVoted: false,
  activeGame: null,
  calibration: new CalibrationGuide(els.calCanvas),
  bannerTimer: null,
  wakeLock: null,
};

function notifyParentDevBench(payload) {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ source: 'DualTable', ...payload }, window.location.origin);
    }
  } catch {
    // Ignore cross-origin frame restrictions
  }
}

function showScreen(name) {
  Object.entries(screens).forEach(([key, el]) => {
    el.classList.toggle('active', key === name);
  });

  if (name !== 'calibration') {
    state.calibration.stop();
  }
  if (name !== 'game') {
    unmountActiveGame();
  }
  els.modalGameOver.classList.remove('visible');
  els.modalOpponentLeft.classList.remove('visible');
  els.modalGameSelector.classList.remove('visible');
}

function unmountActiveGame() {
  if (state.activeGame) {
    state.activeGame.unmount();
    state.activeGame = null;
  }
  clearBanner();
}

function showBanner(text, { isGoal = false, duration = 780, color = null } = {}) {
  clearTimeout(state.bannerTimer);
  els.bannerText.textContent = text;
  els.bannerText.className = `banner-text${isGoal ? ' goal' : ''}`;
  els.bannerText.style.color = color || '#FFFFFF';
  // Restart pop animation cleanly
  els.bannerText.style.animation = 'none';
  void els.bannerText.offsetWidth;
  els.bannerText.style.animation = '';
  els.centerBanner.classList.add('visible');

  if (duration > 0) {
    state.bannerTimer = setTimeout(() => {
      clearBanner();
    }, duration);
  }
}

function clearBanner() {
  clearTimeout(state.bannerTimer);
  els.centerBanner.classList.remove('visible');
}

function getJoinUrl(roomCode) {
  return `${window.location.origin}/?room=${encodeURIComponent(roomCode)}`;
}

async function loadQrForRoom(roomCode) {
  const joinUrl = getJoinUrl(roomCode);
  try {
    const res = await fetch(`/api/qr?url=${encodeURIComponent(joinUrl)}`);
    if (!res.ok) throw new Error('QR fetch failed');
    const data = await res.json();
    els.imgRoomQr.src = data.dataUrl;
  } catch (err) {
    console.warn('Could not load QR image:', err);
    els.imgRoomQr.removeAttribute('src');
    els.imgRoomQr.alt = joinUrl;
  }
}

function renderGameList(container, allowSwitch) {
  container.innerHTML = '';
  for (const game of state.games) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isSelected = game.id === state.gameId;
    btn.className = `game-item${isSelected ? ' selected' : ''}${game.available ? '' : ' locked'}`;
    btn.disabled = !game.available || !allowSwitch;

    const info = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'game-item-title';
    title.textContent = game.name;
    const sub = document.createElement('div');
    sub.className = 'game-item-sub';
    sub.textContent = game.tagline || game.description;
    info.appendChild(title);
    info.appendChild(sub);

    const badge = document.createElement('span');
    badge.className = `game-badge${game.available ? '' : ' soon'}`;
    badge.textContent = game.available ? (isSelected ? 'Activo' : 'Elegir') : 'Pronto';

    btn.appendChild(info);
    btn.appendChild(badge);

    if (game.available && allowSwitch) {
      btn.addEventListener('click', async () => {
        audio.unlock();
        audio.playClick();
        const res = await state.socket.selectGame(game.id);
        if (res && res.ok) {
          state.gameId = res.gameId;
          els.modalGameSelector.classList.remove('visible');
          refreshGameLists();
        }
      });
    }

    container.appendChild(btn);
  }
}

function refreshGameLists() {
  const isHost = state.playerNum === 1;
  renderGameList(els.roomGameList, isHost);
  renderGameList(els.modalGameList, isHost);
  const current = state.games.find((g) => g.id === state.gameId);
  els.btnCalGame.textContent = `Juego: ${current ? current.name : 'Air Hockey'}`;
  els.btnCalGame.disabled = !isHost;
}

function updateCalibrationUI(readyPlayers = []) {
  const readySet = new Set(readyPlayers);
  const oppNum = state.playerNum === 1 ? 2 : 1;
  const selfReady = readySet.has(state.playerNum);
  const oppReady = readySet.has(oppNum);
  state.myReady = selfReady;

  els.calPlayerChip.textContent = `Jugador ${state.playerNum}${state.playerNum === 1 ? ' · Anfitrión' : ' · Invitado'}`;
  els.calPlayerChip.className = `player-chip${state.playerNum === 2 ? ' p2' : ''}`;

  els.calPillSelf.textContent = selfReady ? 'Tú: ¡Listo!' : 'Tú: Pendiente';
  els.calPillSelf.className = `cal-pill${selfReady ? ' is-ready' : ''}`;

  els.calPillOpp.textContent = oppReady ? 'Rival: ¡Listo!' : 'Rival: Pendiente';
  els.calPillOpp.className = `cal-pill${oppReady ? ' is-ready' : ''}`;

  els.btnCalReady.textContent = selfReady ? 'Esperando rival...' : 'Listo';
  state.calibration.setReadyPlayers(readyPlayers);
}

function enterCalibration(readyPlayers = []) {
  showScreen('calibration');
  updateCalibrationUI(readyPlayers);
  refreshGameLists();
  state.calibration.start(state.playerNum);
  notifyParentDevBench({ event: 'calibration', roomCode: state.roomCode, playerNum: state.playerNum });
}

async function enterGame() {
  showScreen('game');
  state.rematchVoted = false;
  els.hudScoreP1.textContent = '0';
  els.hudScoreP2.textContent = '0';
  els.hudRoleLabel.textContent = `J${state.playerNum}`;
  els.hudRoleLabel.className = `score-num ${state.playerNum === 1 ? 'p1' : 'p2'}`;
  updateMuteButton();

  const GameClass = await loadGameModule(state.gameId);
  const instance = new GameClass();
  state.activeGame = instance;

  instance.mount({
    canvas: els.gameCanvas,
    socket: state.socket,
    playerNum: state.playerNum,
    callbacks: {
      onGameInit: () => {
        state.rematchVoted = false;
        els.modalGameOver.classList.remove('visible');
        clearBanner();
      },
      onScore: (score) => {
        els.hudScoreP1.textContent = String(score[1] ?? 0);
        els.hudScoreP2.textContent = String(score[2] ?? 0);
      },
      onCountdown: (value) => {
        if (value > 0) {
          showBanner(String(value), { duration: 750 });
        } else {
          showBanner('¡YA!', { duration: 600, color: '#34F5A4' });
        }
      },
      onGoal: ({ scorer, didScore }) => {
        const color = scorer === 1 ? '#00F0FF' : '#FF2BD6';
        showBanner(didScore ? '¡GOL!' : 'GOL', { isGoal: true, duration: 1200, color });
      },
      onGameOver: ({ score, didWin }) => {
        clearBanner();
        els.gameOverTitle.textContent = didWin ? '¡VICTORIA!' : 'DERROTA';
        els.gameOverTitle.className = `result-title ${didWin ? 'win' : 'lose'}`;
        els.finalScoreP1.textContent = String(score[1] ?? 0);
        els.finalScoreP2.textContent = String(score[2] ?? 0);
        els.rematchStatus.textContent = '¿Listos para otra partida?';
        els.btnRematch.disabled = false;
        els.btnRematch.textContent = 'Revancha';
        els.modalGameOver.classList.add('visible');
      },
      onRematchState: ({ readyPlayers }) => {
        const oppNum = state.playerNum === 1 ? 2 : 1;
        const set = new Set(readyPlayers || []);
        if (set.has(state.playerNum) && !set.has(oppNum)) {
          els.rematchStatus.textContent = 'Esperando confirmación del rival...';
          els.btnRematch.disabled = true;
          els.btnRematch.textContent = 'Listo ✓';
        } else if (set.has(oppNum) && !set.has(state.playerNum)) {
          els.rematchStatus.textContent = '¡Tu rival pide la revancha!';
        }
      },
    },
  });

  notifyParentDevBench({ event: 'playing', roomCode: state.roomCode, playerNum: state.playerNum });
}

function enterWaitingRoom(roomCode) {
  state.roomCode = roomCode;
  els.displayRoomCode.textContent = roomCode;
  els.roomStatusText.textContent = 'Esperando al Jugador 2...';
  loadQrForRoom(roomCode);
  refreshGameLists();
  showScreen('room');
  notifyParentDevBench({ event: 'roomCreated', roomCode, playerNum: state.playerNum });
}

function resetToLobby() {
  state.roomCode = null;
  state.myReady = false;
  state.rematchVoted = false;
  els.lobbyError.textContent = '';
  els.joinError.textContent = '';
  showScreen('lobby');
}

function updateMuteButton() {
  els.btnMute.textContent = audio.isMuted() ? 'Sonido OFF' : 'Sonido ON';
}

async function tryAcquireWakeLock() {
  try {
    if ('wakeLock' in navigator && !state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
      });
    }
  } catch {
    // Wake lock optional on mobile browsers
  }
}

async function handleCreateRoom() {
  audio.unlock();
  audio.playClick();
  els.lobbyError.textContent = '';
  els.btnCreateRoom.disabled = true;

  const res = await state.socket.createRoom(state.gameId);
  els.btnCreateRoom.disabled = false;

  if (!res || !res.ok) {
    els.lobbyError.textContent = (res && res.error) || 'No se pudo crear la sala.';
    return;
  }

  state.playerNum = res.playerNum;
  state.gameId = res.gameId;
  enterWaitingRoom(res.code);
}

async function handleJoinRoom(code) {
  audio.unlock();
  audio.playClick();
  els.joinError.textContent = '';
  els.lobbyError.textContent = '';

  const normalized = String(code || '').trim().toUpperCase();
  if (normalized.length !== 4) {
    els.joinError.textContent = 'Introduce las 4 letras del código.';
    return;
  }

  els.btnJoinSubmit.disabled = true;
  const res = await state.socket.joinRoom(normalized);
  els.btnJoinSubmit.disabled = false;

  if (!res || !res.ok) {
    const msg = (res && res.error) || 'No se pudo entrar en la sala.';
    els.joinError.textContent = msg;
    els.lobbyError.textContent = msg;
    showScreen('join');
    return;
  }

  state.roomCode = res.code;
  state.playerNum = res.playerNum;
  state.gameId = res.gameId;
  refreshGameLists();

  if (res.status === 'calibration') {
    enterCalibration([]);
  } else {
    enterWaitingRoom(res.code);
  }
}

// Unlock Web Audio on first user interaction anywhere on page
window.addEventListener('pointerdown', () => audio.unlock(), { once: true, passive: true });

// Socket lifecycle listeners
state.socket.on('games:list', ({ games }) => {
  if (Array.isArray(games)) {
    state.games = games;
    refreshGameLists();
  }
});

state.socket.on('room:state', (room) => {
  if (room.code) state.roomCode = room.code;
  if (room.gameId) state.gameId = room.gameId;
  refreshGameLists();

  if (room.status === 'calibration') {
    enterCalibration(room.readyPlayers || []);
  } else if (room.status === 'playing') {
    if (!state.activeGame) enterGame();
  } else if (room.status === 'waiting') {
    els.roomStatusText.textContent = 'Esperando al Jugador 2...';
  }
});

state.socket.on('calibration:update', ({ readyPlayers }) => {
  updateCalibrationUI(readyPlayers || []);
});

state.socket.on('room:opponentLeft', () => {
  unmountActiveGame();
  state.calibration.stop();
  els.modalGameOver.classList.remove('visible');
  els.opponentLeftText.textContent = state.roomCode
    ? `Código de sala activo: ${state.roomCode}. Puedes esperar o volver al menú.`
    : 'Puedes volver al menú principal.';
  els.modalOpponentLeft.classList.add('visible');
});

state.socket.on('disconnect', () => {
  if (screens.game.classList.contains('active')) {
    showBanner('Reconectando...', { duration: 0, color: '#FF5577' });
  }
});

// UI Button Bindings
els.btnCreateRoom.addEventListener('click', handleCreateRoom);

els.btnOpenJoin.addEventListener('click', () => {
  audio.unlock();
  audio.playClick();
  els.joinError.textContent = '';
  els.inputRoomCode.value = '';
  showScreen('join');
  setTimeout(() => els.inputRoomCode.focus(), 60);
});

els.inputRoomCode.addEventListener('input', () => {
  els.inputRoomCode.value = els.inputRoomCode.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
});

els.inputRoomCode.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') handleJoinRoom(els.inputRoomCode.value);
});

els.btnJoinSubmit.addEventListener('click', () => handleJoinRoom(els.inputRoomCode.value));
els.btnJoinBack.addEventListener('click', () => {
  audio.playClick();
  showScreen('lobby');
});

els.btnCopyLink.addEventListener('click', async () => {
  audio.playClick();
  if (!state.roomCode) return;
  const url = getJoinUrl(state.roomCode);
  try {
    await navigator.clipboard.writeText(url);
    els.btnCopyLink.textContent = '¡Copiado!';
    setTimeout(() => {
      els.btnCopyLink.textContent = 'Copiar enlace';
    }, 1500);
  } catch {
    els.btnCopyLink.textContent = state.roomCode;
  }
});

els.btnRoomLeave.addEventListener('click', () => {
  audio.playClick();
  state.socket.leaveRoom();
  resetToLobby();
});

els.btnCalReady.addEventListener('click', () => {
  audio.unlock();
  audio.playClick();
  tryAcquireWakeLock();
  const next = !state.myReady;
  state.socket.setCalibrationReady(next);
});

els.btnCalGame.addEventListener('click', () => {
  if (state.playerNum !== 1) return;
  audio.playClick();
  refreshGameLists();
  els.modalGameSelector.classList.add('visible');
});

els.btnCloseGameModal.addEventListener('click', () => {
  audio.playClick();
  els.modalGameSelector.classList.remove('visible');
});

els.btnCalExit.addEventListener('click', () => {
  audio.playClick();
  state.socket.leaveRoom();
  resetToLobby();
});

els.btnMute.addEventListener('click', () => {
  audio.unlock();
  audio.toggleMute();
  updateMuteButton();
});

els.btnGameExit.addEventListener('click', () => {
  audio.playClick();
  state.socket.leaveRoom();
  resetToLobby();
});

els.btnRematch.addEventListener('click', () => {
  audio.unlock();
  audio.playClick();
  if (state.rematchVoted) return;
  state.rematchVoted = true;
  state.socket.requestRematch();
});

els.btnGameOverMenu.addEventListener('click', () => {
  audio.playClick();
  state.socket.leaveRoom();
  resetToLobby();
});

els.btnOppWait.addEventListener('click', () => {
  audio.playClick();
  els.modalOpponentLeft.classList.remove('visible');
  if (state.roomCode) {
    enterWaitingRoom(state.roomCode);
  } else {
    resetToLobby();
  }
});

els.btnOppMenu.addEventListener('click', () => {
  audio.playClick();
  state.socket.leaveRoom();
  resetToLobby();
});

// Listen for /dev-dual auto-create helper command (only inside same-origin iframe)
window.addEventListener('message', (event) => {
  if (event.origin !== window.location.origin) return;
  const data = event.data;
  if (!data || data.source !== 'DualTableDev') return;
  if (data.action === 'autoCreate') {
    handleCreateRoom();
  } else if (data.action === 'autoReady') {
    audio.unlock();
    state.socket.setCalibrationReady(true);
  }
});

// Auto-join from QR URL ?room=XXXX or auto-create from /dev-dual ?autocreate=1
const params = new URLSearchParams(window.location.search);
const roomParam = params.get('room');
const autoCreateParam = params.get('autocreate');

if (roomParam) {
  els.inputRoomCode.value = roomParam.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  const tryAutoJoin = () => handleJoinRoom(els.inputRoomCode.value);
  if (state.socket.raw.connected) {
    tryAutoJoin();
  } else {
    state.socket.raw.once('connect', tryAutoJoin);
  }
} else if (autoCreateParam === '1') {
  const tryAutoCreate = () => handleCreateRoom();
  if (state.socket.raw.connected) {
    tryAutoCreate();
  } else {
    state.socket.raw.once('connect', tryAutoCreate);
  }
}
