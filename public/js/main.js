/**
 * DualTable v2 - Main Application Controller
 * Coordinates lobby, QR pairing, live-synced match settings, calibration,
 * modifier roulette HUD, and modular game mounting.
 */

import { createSocketClient } from './socketClient.js';
import { audio } from './audio.js';
import { CalibrationGuide } from './calibration.js';
import { loadGameModule } from './games/registry.js';

const MODE_LABELS = {
  normal: 'Normal',
  double: 'Doble',
  crazy: 'Loco',
};

const TIMER_BY_BASE = {
  3: 60,
  5: 90,
  7: 120,
};

// Crisp minimal geometric SVG icons for each Crazy Mode modifier
const MODIFIER_ICONS = {
  shrinkPuck: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9" opacity="0.35"/><circle cx="12" cy="12" r="4" fill="currentColor"/></svg>`,
  balloons: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="10" r="6"/><path d="M12 16v5M9 21h6"/></svg>`,
  turboIce: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4 14h7l-1 8 10-12h-7l0-8z"/></svg>`,
  miniPaddles: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="8" stroke-dasharray="3 3"/><circle cx="12" cy="12" r="3"/></svg>`,
  sideWind: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M3 8h13a2 2 0 100-4"/><path d="M3 13h16"/><path d="M3 18h10a2 2 0 110 4"/></svg>`,
  expressDouble: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="8.5" cy="12" r="4.5"/><circle cx="15.5" cy="12" r="4.5"/></svg>`,
};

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
  roomSettingsHost: document.getElementById('room-settings-host'),
  roomGameList: document.getElementById('room-game-list'),
  btnRoomLeave: document.getElementById('btn-room-leave'),
  calCanvas: document.getElementById('calibration-canvas'),
  calPlayerChip: document.getElementById('cal-player-chip'),
  calRoomCode: document.getElementById('cal-room-code'),
  calSettingsMount: document.getElementById('cal-settings-mount'),
  calPillSelf: document.getElementById('cal-pill-self'),
  calPillOpp: document.getElementById('cal-pill-opp'),
  btnCalReady: document.getElementById('btn-cal-ready'),
  btnCalGame: document.getElementById('btn-cal-game'),
  btnCalExit: document.getElementById('btn-cal-exit'),
  gameCanvas: document.getElementById('game-canvas'),
  hudScoreP1: document.getElementById('hud-score-p1'),
  hudScoreP2: document.getElementById('hud-score-p2'),
  hudTimer: document.getElementById('hud-timer'),
  hudModeLabel: document.getElementById('hud-mode-label'),
  hudRoleLabel: document.getElementById('hud-role-label'),
  modifierBar: document.getElementById('modifier-bar'),
  modifierIcon: document.getElementById('modifier-icon'),
  modifierKicker: document.getElementById('modifier-kicker'),
  modifierName: document.getElementById('modifier-name'),
  modifierProgressFill: document.getElementById('modifier-progress-fill'),
  btnMute: document.getElementById('btn-mute'),
  btnGameExit: document.getElementById('btn-game-exit'),
  centerBanner: document.getElementById('center-banner'),
  bannerText: document.getElementById('banner-text'),
  modalGameOver: document.getElementById('modal-gameover'),
  gameOverKicker: document.getElementById('gameover-kicker'),
  gameOverTitle: document.getElementById('gameover-title'),
  finalScoreP1: document.getElementById('final-score-p1'),
  finalScoreP2: document.getElementById('final-score-p2'),
  rematchStatus: document.getElementById('rematch-status'),
  btnRematch: document.getElementById('btn-rematch'),
  btnGameOverSettings: document.getElementById('btn-gameover-settings'),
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
  settings: {
    mode: 'normal',
    baseTarget: 5,
    targetScore: 5,
    timerEnabled: false,
    timerSeconds: 0,
  },
  myReady: false,
  rematchVoted: false,
  activeGame: null,
  calibration: new CalibrationGuide(els.calCanvas),
  bannerTimer: null,
  rouletteTimer: null,
  wakeLock: null,
};

function notifyParentDevBench(payload) {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ source: 'DualTable', ...payload }, window.location.origin);
    }
  } catch {
    // Ignore cross-origin restrictions
  }
}

function haptic(pattern = 18) {
  try {
    if (navigator && typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
  } catch {
    // Optional API
  }
}

function formatClock(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function showScreen(name) {
  Object.entries(screens).forEach(([key, el]) => {
    el.classList.toggle('active', key === name);
  });

  if (name !== 'calibration') state.calibration.stop();
  if (name !== 'game') unmountActiveGame();

  els.modalGameOver.classList.remove('visible');
  els.modalOpponentLeft.classList.remove('visible');
  els.modalGameSelector.classList.remove('visible');
}

function unmountActiveGame() {
  if (state.activeGame) {
    state.activeGame.unmount();
    state.activeGame = null;
  }
  stopRouletteUI();
  hideModifierBar();
  clearBanner();
}

function showBanner(text, { compact = false, duration = 760, color = null } = {}) {
  clearTimeout(state.bannerTimer);
  els.bannerText.textContent = text;
  els.bannerText.className = `banner-text${compact ? ' compact' : ''}`;
  els.bannerText.style.color = color || 'var(--text)';
  els.bannerText.style.animation = 'none';
  void els.bannerText.offsetWidth;
  els.bannerText.style.animation = '';
  els.centerBanner.classList.add('visible');

  if (duration > 0) {
    state.bannerTimer = setTimeout(() => clearBanner(), duration);
  }
}

function clearBanner() {
  clearTimeout(state.bannerTimer);
  els.centerBanner.classList.remove('visible');
}

function stopRouletteUI() {
  if (state.rouletteTimer) {
    clearTimeout(state.rouletteTimer);
    state.rouletteTimer = null;
  }
}

function hideModifierBar() {
  els.modifierBar.classList.remove('visible', 'spinning', 'locked');
}

function runModifierRouletteUI({ candidates, spinMs }) {
  stopRouletteUI();
  els.modifierBar.className = 'modifier-bar visible spinning';
  els.modifierKicker.textContent = 'RULETA';
  els.modifierProgressFill.style.transform = 'scaleX(1)';

  const start = performance.now();
  let step = 0;

  const tick = () => {
    const elapsed = performance.now() - start;
    if (elapsed >= spinMs || !candidates || candidates.length === 0) {
      stopRouletteUI();
      return;
    }
    const item = candidates[step % candidates.length];
    els.modifierIcon.innerHTML = MODIFIER_ICONS[item.id] || '';
    els.modifierName.textContent = item.label;
    audio.playRouletteTick(step);
    step += 1;

    // Ease out spin cadence like a real wheel
    const progress = elapsed / spinMs;
    const delay = 65 + Math.pow(progress, 1.8) * 165;
    state.rouletteTimer = setTimeout(tick, delay);
  };

  tick();
}

function showActiveModifierUI({ id, label, remaining, duration }) {
  stopRouletteUI();
  els.modifierBar.className = 'modifier-bar visible locked';
  els.modifierKicker.textContent = 'ACTIVO';
  els.modifierIcon.innerHTML = MODIFIER_ICONS[id] || '';
  els.modifierName.textContent = label || id;
  const pct = duration > 0 ? Math.max(0, Math.min(1, remaining / duration)) : 1;
  els.modifierProgressFill.style.transform = `scaleX(${pct.toFixed(3)})`;
}

function updateModifierProgress(mod) {
  if (!mod) {
    if (!state.rouletteTimer) hideModifierBar();
    return;
  }
  if (mod.state === 'active') {
    const pct = mod.duration > 0 ? Math.max(0, Math.min(1, mod.remaining / mod.duration)) : 0;
    els.modifierProgressFill.style.transform = `scaleX(${pct.toFixed(3)})`;
  }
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
  } catch {
    els.imgRoomQr.removeAttribute('src');
    els.imgRoomQr.alt = joinUrl;
  }
}

function buildSettingsPanel(container) {
  const isHost = state.playerNum === 1;
  const s = state.settings;
  const isDouble = s.mode === 'double';
  const scoreChoices = [3, 5, 7];
  const timerPreview = TIMER_BY_BASE[s.baseTarget] || 90;

  container.innerHTML = '';
  const group = document.createElement('div');
  group.className = 'settings-group';

  const makeRow = (title, metaText, buttons, extraClass = '') => {
    const row = document.createElement('div');
    row.className = 'setting-row';
    const head = document.createElement('div');
    head.className = 'setting-head';
    const lbl = document.createElement('span');
    lbl.className = 'label-mono';
    lbl.textContent = title;
    head.appendChild(lbl);
    if (metaText) {
      const meta = document.createElement('span');
      meta.className = 'setting-meta';
      meta.textContent = metaText;
      head.appendChild(meta);
    }
    row.appendChild(head);

    const seg = document.createElement('div');
    seg.className = `segmented${isHost ? '' : ' readonly'}${extraClass ? ` ${extraClass}` : ''}`;
    for (const def of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `seg-btn${def.mono ? ' mono' : ''}${def.active ? ` active${def.activeClass ? ` ${def.activeClass}` : ''}` : ''}`;
      btn.textContent = def.label;
      btn.disabled = !isHost;
      if (isHost) {
        btn.addEventListener('click', () => {
          audio.unlock();
          audio.playClick();
          haptic(12);
          state.socket.updateSettings(def.patch);
        });
      }
      seg.appendChild(btn);
    }
    row.appendChild(seg);
    return row;
  };

  group.appendChild(
    makeRow(
      'Modo',
      isHost ? '' : 'Anfitrión',
      [
        { label: 'Normal', active: s.mode === 'normal', patch: { mode: 'normal' } },
        { label: 'Doble', active: s.mode === 'double', activeClass: 'mode-double', patch: { mode: 'double' } },
        { label: 'Loco', active: s.mode === 'crazy', activeClass: 'mode-crazy', patch: { mode: 'crazy' } },
      ]
    )
  );

  group.appendChild(
    makeRow(
      isDouble ? 'Puntos (×2)' : 'Puntos',
      `${s.targetScore} pts`,
      scoreChoices.map((base) => ({
        label: String(isDouble ? base * 2 : base),
        mono: true,
        active: s.baseTarget === base,
        patch: { baseTarget: base },
      }))
    )
  );

  group.appendChild(
    makeRow(
      'Tiempo',
      s.timerEnabled ? `${timerPreview} s` : 'Libre',
      [
        { label: 'Sin tiempo', active: !s.timerEnabled, patch: { timerEnabled: false } },
        { label: `Con tiempo`, active: s.timerEnabled, patch: { timerEnabled: true } },
      ]
    )
  );

  container.appendChild(group);
}

function refreshSettingsUI() {
  buildSettingsPanel(els.roomSettingsHost);
  buildSettingsPanel(els.calSettingsMount);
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
    badge.className = `game-tag${game.available ? '' : ' soon'}`;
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
  els.btnCalGame.textContent = current ? current.name : 'Air Hockey';
  els.btnCalGame.disabled = !isHost;
}

function updateCalibrationUI(readyPlayers = []) {
  const readySet = new Set(readyPlayers);
  const oppNum = state.playerNum === 1 ? 2 : 1;
  const selfReady = readySet.has(state.playerNum);
  const oppReady = readySet.has(oppNum);
  state.myReady = selfReady;

  els.calPlayerChip.textContent = state.playerNum === 1 ? 'J1 · Anfitrión' : 'J2 · Invitado';
  els.calPlayerChip.className = `role-chip${state.playerNum === 2 ? ' p2' : ''}`;
  els.calRoomCode.textContent = state.roomCode || '----';

  els.calPillSelf.className = `ready-badge${selfReady ? ' ok' : ''}`;
  els.calPillSelf.innerHTML = `<span class="dot"></span><span>${selfReady ? 'Tú: Listo' : 'Tú: Pendiente'}</span>`;

  els.calPillOpp.className = `ready-badge${oppReady ? ' ok' : ''}`;
  els.calPillOpp.innerHTML = `<span class="dot"></span><span>${oppReady ? 'Rival: Listo' : 'Rival: Pendiente'}</span>`;

  els.btnCalReady.textContent = selfReady ? 'Listo · Esperando rival' : 'Listo';
  els.btnCalReady.className = `btn btn-confirm${selfReady ? ' is-waiting' : ''}`;
  state.calibration.setReadyPlayers(readyPlayers);
}

function enterCalibration(readyPlayers = []) {
  showScreen('calibration');
  refreshSettingsUI();
  updateCalibrationUI(readyPlayers);
  refreshGameLists();
  state.calibration.start(state.playerNum);
  notifyParentDevBench({
    event: 'calibration',
    roomCode: state.roomCode,
    playerNum: state.playerNum,
    settings: { ...state.settings },
  });
}

async function enterGame() {
  showScreen('game');
  state.rematchVoted = false;
  stopRouletteUI();
  hideModifierBar();

  els.hudScoreP1.textContent = '0';
  els.hudScoreP2.textContent = '0';
  els.hudRoleLabel.textContent = `J${state.playerNum}`;
  els.hudRoleLabel.className = state.playerNum === 1 ? 'score-p1' : 'score-p2';
  els.hudModeLabel.textContent = (MODE_LABELS[state.settings.mode] || 'Normal').toUpperCase();
  updateTimerHUD(state.settings.timerEnabled ? state.settings.timerSeconds : null, false);
  updateMuteButton();

  const GameClass = await loadGameModule(state.gameId);
  const instance = new GameClass();
  state.activeGame = instance;

  instance.mount({
    canvas: els.gameCanvas,
    socket: state.socket,
    playerNum: state.playerNum,
    callbacks: {
      onGameInit: (data) => {
        if (data && data.settings) state.settings = { ...data.settings };
        state.rematchVoted = false;
        stopRouletteUI();
        hideModifierBar();
        els.modalGameOver.classList.remove('visible');
        els.hudModeLabel.textContent = (MODE_LABELS[state.settings.mode] || 'Normal').toUpperCase();
        updateTimerHUD(state.settings.timerEnabled ? state.settings.timerSeconds : null, false);
        clearBanner();
      },
      onScore: (score) => {
        els.hudScoreP1.textContent = String(score[1] ?? 0);
        els.hudScoreP2.textContent = String(score[2] ?? 0);
      },
      onTimer: ({ timeRemaining, suddenDeath }) => {
        updateTimerHUD(timeRemaining, suddenDeath);
      },
      onSuddenDeath: () => {
        showBanner('Muerte Súbita', { compact: true, duration: 1800, color: 'var(--p2)' });
        updateTimerHUD(0, true);
      },
      onCountdown: (value) => {
        if (value > 0) showBanner(String(value), { duration: 720 });
        else showBanner('YA', { compact: true, duration: 540, color: 'var(--mint)' });
      },
      onGoal: ({ scorer, didScore, continuous }) => {
        if (continuous) return; // Don't obstruct the second active puck in Double mode
        const color = scorer === 1 ? 'var(--p1)' : 'var(--p2)';
        showBanner(didScore ? 'GOL' : 'GOL RIVAL', { compact: true, duration: 1100, color });
      },
      onModifierRoulette: (data) => {
        runModifierRouletteUI(data);
      },
      onModifierStart: (data) => {
        audio.playModifierLock();
        haptic([18, 22, 26]);
        showActiveModifierUI({
          id: data.id,
          label: data.label,
          remaining: data.durationMs / 1000,
          duration: data.durationMs / 1000,
        });
      },
      onModifierTick: (mod) => {
        updateModifierProgress(mod);
      },
      onModifierEnd: () => {
        stopRouletteUI();
        hideModifierBar();
      },
      onGameOver: ({ score, didWin, reason }) => {
        clearBanner();
        stopRouletteUI();
        hideModifierBar();
        els.gameOverKicker.textContent =
          reason === 'time' ? 'Tiempo agotado' : reason === 'suddenDeath' ? 'Muerte súbita' : `Meta: ${state.settings.targetScore} pts`;
        els.gameOverTitle.textContent = didWin ? 'Victoria' : 'Derrota';
        els.gameOverTitle.className = `result-title ${didWin ? 'win' : 'lose'}`;
        els.finalScoreP1.textContent = String(score[1] ?? 0);
        els.finalScoreP2.textContent = String(score[2] ?? 0);
        els.rematchStatus.textContent = 'Listos para la siguiente ronda';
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
          els.btnRematch.textContent = 'Confirmado';
        } else if (set.has(oppNum) && !set.has(state.playerNum)) {
          els.rematchStatus.textContent = 'El rival quiere la revancha';
        }
      },
    },
  });

  notifyParentDevBench({
    event: 'playing',
    roomCode: state.roomCode,
    playerNum: state.playerNum,
    settings: { ...state.settings },
  });
}

function updateTimerHUD(timeRemaining, suddenDeath) {
  if (!state.settings.timerEnabled) {
    els.hudTimer.classList.add('hidden');
    return;
  }
  els.hudTimer.classList.remove('hidden');
  if (suddenDeath) {
    els.hudTimer.textContent = 'MUERTE SÚBITA';
    els.hudTimer.className = 'hud-pill timer sudden';
    return;
  }
  const t = typeof timeRemaining === 'number' ? timeRemaining : state.settings.timerSeconds;
  els.hudTimer.textContent = formatClock(t);
  els.hudTimer.className = `hud-pill timer${t <= 15 ? ' warn' : ''}`;
}

function enterWaitingRoom(roomCode) {
  state.roomCode = roomCode;
  els.displayRoomCode.textContent = roomCode;
  els.roomStatusText.textContent = 'Esperando al Jugador 2';
  loadQrForRoom(roomCode);
  refreshSettingsUI();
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
  els.btnMute.textContent = audio.isMuted() ? 'AUDIO OFF' : 'AUDIO ON';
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
    // Optional API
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
  if (res.settings) state.settings = { ...res.settings };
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
  if (res.settings) state.settings = { ...res.settings };
  refreshGameLists();

  if (res.status === 'calibration') {
    enterCalibration([]);
  } else {
    enterWaitingRoom(res.code);
  }
}

// Unlock audio on first gesture anywhere
window.addEventListener('pointerdown', () => audio.unlock(), { once: true, passive: true });

// Socket listeners
state.socket.on('games:list', ({ games }) => {
  if (Array.isArray(games)) {
    state.games = games;
    refreshGameLists();
  }
});

state.socket.on('room:state', (room) => {
  if (room.code) state.roomCode = room.code;
  if (room.gameId) state.gameId = room.gameId;
  if (room.settings) state.settings = { ...room.settings };
  refreshSettingsUI();
  refreshGameLists();

  if (room.status === 'calibration') {
    enterCalibration(room.readyPlayers || []);
  } else if (room.status === 'playing') {
    if (!state.activeGame) enterGame();
  } else if (room.status === 'waiting') {
    els.roomStatusText.textContent = 'Esperando al Jugador 2';
  }
});

state.socket.on('room:settingsUpdated', ({ settings, readyPlayers }) => {
  if (settings) state.settings = { ...settings };
  refreshSettingsUI();
  if (screens.calibration.classList.contains('active')) {
    updateCalibrationUI(readyPlayers || []);
  }
  notifyParentDevBench({
    event: 'settingsUpdated',
    roomCode: state.roomCode,
    playerNum: state.playerNum,
    settings: { ...state.settings },
  });
});

state.socket.on('calibration:update', ({ readyPlayers }) => {
  updateCalibrationUI(readyPlayers || []);
});

state.socket.on('room:opponentLeft', () => {
  unmountActiveGame();
  state.calibration.stop();
  els.modalGameOver.classList.remove('visible');
  els.opponentLeftText.textContent = state.roomCode
    ? `Sala activa: ${state.roomCode}. Puedes esperar o volver al menú.`
    : 'Puedes volver al menú principal.';
  els.modalOpponentLeft.classList.add('visible');
});

state.socket.on('disconnect', () => {
  if (screens.game.classList.contains('active')) {
    showBanner('Reconectando', { compact: true, duration: 0, color: 'var(--p2)' });
  }
});

// UI bindings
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
    els.btnCopyLink.textContent = 'Copiado';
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
  haptic(25);
  tryAcquireWakeLock();
  state.socket.setCalibrationReady(!state.myReady);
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
  haptic(20);
  if (state.rematchVoted) return;
  state.rematchVoted = true;
  state.socket.requestRematch();
});

els.btnGameOverSettings.addEventListener('click', () => {
  audio.playClick();
  state.socket.backToCalibration();
});

els.btnGameOverMenu.addEventListener('click', () => {
  audio.playClick();
  state.socket.leaveRoom();
  resetToLobby();
});

els.btnOppWait.addEventListener('click', () => {
  audio.playClick();
  els.modalOpponentLeft.classList.remove('visible');
  if (state.roomCode) enterWaitingRoom(state.roomCode);
  else resetToLobby();
});

els.btnOppMenu.addEventListener('click', () => {
  audio.playClick();
  state.socket.leaveRoom();
  resetToLobby();
});

// Listen for /dev-dual helper commands
window.addEventListener('message', (event) => {
  if (event.origin !== window.location.origin) return;
  const data = event.data;
  if (!data || data.source !== 'DualTableDev') return;
  if (data.action === 'autoCreate') handleCreateRoom();
  else if (data.action === 'autoReady') {
    audio.unlock();
    state.socket.setCalibrationReady(true);
  }
});

// Auto-join from QR ?room=XXXX or auto-create from /dev-dual ?autocreate=1
const params = new URLSearchParams(window.location.search);
const roomParam = params.get('room');
const autoCreateParam = params.get('autocreate');

if (roomParam) {
  els.inputRoomCode.value = roomParam.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  const tryAutoJoin = () => handleJoinRoom(els.inputRoomCode.value);
  if (state.socket.raw.connected) tryAutoJoin();
  else state.socket.raw.once('connect', tryAutoJoin);
} else if (autoCreateParam === '1') {
  const tryAutoCreate = () => handleCreateRoom();
  if (state.socket.raw.connected) tryAutoCreate();
  else state.socket.raw.once('connect', tryAutoCreate);
}
