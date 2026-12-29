/**
 * DualTable v2 - Air Hockey Client Renderer & Input Module (60 FPS Canvas)
 *
 * Swiss / Modern Hardware aesthetic (matte dark #090B10, Ice Cyan #22D3EE,
 * Signal Coral #FF4F5E, Signal Amber #F5A524) with multi-puck support,
 * smooth progressive scaling, balloons, wind streams, and turbo ice trails.
 *
 * Projection contract:
 *   Player 1 (Host):  localX = globalX,     localY = globalY - 1
 *   Player 2 (Guest): localX = 1 - globalX, localY = 1 - globalY
 */

import {
  globalToLocal,
  localToGlobal,
  globalVecToLocal,
  clampLocalHalf,
  computeBoardLayout,
  localToCanvas,
  canvasToLocal,
} from '/js/coordinates.js';
import { audio } from '/js/audio.js';

const COLORS = {
  bg: '#090B10',
  tableTop: '#0F141F',
  tableMid: '#0C1019',
  tableBot: '#090D15',
  p1: '#22D3EE',       // Ice Cyan
  p2: '#FF4F5E',       // Signal Coral
  amber: '#F5A524',
  amberLight: '#FDE68A',
  mint: '#2DD4A0',
  white: '#F8FAFC',
};

const DEFAULT_CONFIG = {
  aspect: 1.6,
  puckRadius: 0.052,
  paddleRadius: 0.078,
  goalWidth: 0.46,
  goalMinX: 0.27,
  goalMaxX: 0.73,
  postRadius: 0.015,
  cornerRadius: 0.112,
  balloonRadius: 0.056,
};

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function vibrate(pattern) {
  try {
    if (navigator && typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
  } catch {
    // Optional API
  }
}

class AirHockeyClient {
  constructor() {
    this.canvas = null;
    this.ctx = null;
    this.socket = null;
    this.playerNum = 1;
    this.config = { ...DEFAULT_CONFIG };
    this.layout = null;
    this.active = false;
    this.rafId = null;
    this.lastFrameTime = 0;
    this.unsubs = [];

    this.phase = 'countdown';
    this.score = { 1: 0, 2: 0 };
    this.serverState = null;
    this.serverStateTime = 0;
    this.lastSeq = -1;

    this.renderPuckScale = 1.0;
    this.renderPaddleScale = 1.0;
    this.activeModifier = null;

    this.puckVisuals = new Map();
    this.renderPaddles = {
      1: { x: 0.5, y: 1.76 },
      2: { x: 0.5, y: 0.24 },
    };

    this.isDragging = false;
    this.activePointerId = null;
    this.localPointer = null;
    this.inputDirty = false;
    this.lastInputSentAt = 0;

    this.particles = [];
    this.rings = [];
    this.floatingTexts = [];
    this.seamFlashes = [];
    this.lastSeamFlashAt = 0;
    this.wallGlow = { left: 0, right: 0, back: 0, postL: 0, postR: 0 };
    this.goalFlashAlpha = 0;
    this.goalFlashColor = COLORS.p1;
    this.shakeMag = 0;
    this.elapsed = 0;

    this.windStreams = Array.from({ length: 14 }, (_, i) => ({
      x: Math.random(),
      y: 0.06 + (i / 14) * 0.88 + (Math.random() - 0.5) * 0.04,
      len: 0.1 + Math.random() * 0.14,
      speed: 0.65 + Math.random() * 0.55,
      alpha: 0.12 + Math.random() * 0.16,
    }));

    this.callbacks = {};

    this._onResize = () => this.resize();
    this._onPointerDown = (e) => this._handlePointerDown(e);
    this._onPointerMove = (e) => this._handlePointerMove(e);
    this._onPointerUp = (e) => this._handlePointerUp(e);
  }

  mount({ canvas, socket, playerNum, callbacks = {} }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.socket = socket;
    this.playerNum = playerNum;
    this.callbacks = callbacks;
    this.active = true;
    this._clearFx();

    this._bindEvents();
    this.resize();
    this.lastFrameTime = performance.now();
    this._loop(this.lastFrameTime);
  }

  unmount() {
    this.active = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._unbindEvents();
    this.unsubs.forEach((fn) => fn());
    this.unsubs = [];
    this.serverState = null;
    this.puckVisuals.clear();
  }

  _clearFx() {
    this.particles = [];
    this.rings = [];
    this.floatingTexts = [];
    this.seamFlashes = [];
    this.wallGlow = { left: 0, right: 0, back: 0, postL: 0, postR: 0 };
    this.goalFlashAlpha = 0;
    this.shakeMag = 0;
    this.isDragging = false;
    this.activePointerId = null;
    this.localPointer = null;
    this.activeModifier = null;
    this.renderPuckScale = 1.0;
    this.renderPaddleScale = 1.0;
  }

  _bindEvents() {
    window.addEventListener('resize', this._onResize);
    this.canvas.addEventListener('pointerdown', this._onPointerDown, { passive: false });
    window.addEventListener('pointermove', this._onPointerMove, { passive: false });
    window.addEventListener('pointerup', this._onPointerUp, { passive: false });
    window.addEventListener('pointercancel', this._onPointerUp, { passive: false });

    this.unsubs.push(
      this.socket.on('game:init', (data) => {
        if (data.config) {
          this.config = { ...DEFAULT_CONFIG, ...data.config };
          this.resize();
        }
        if (data.score) this.score = { ...data.score };
        this._clearFx();
        this.puckVisuals.clear();
        if (data.state) this._applyInitialState(data.state);
        this.callbacks.onScore?.(this.score);
        this.callbacks.onGameInit?.(data);
      }),

      this.socket.on('game:countdown', (data) => {
        audio.playCountdown(data.value);
        this.callbacks.onCountdown?.(data.value);
      }),

      this.socket.on('game:phase', (data) => {
        this.phase = data.phase;
        if (data.score) {
          this.score = { ...data.score };
          this.callbacks.onScore?.(this.score);
        }
        this.callbacks.onPhase?.(data.phase);
      }),

      this.socket.on('game:suddenDeath', () => {
        audio.playSuddenDeath();
        vibrate([80, 40, 80]);
        this.callbacks.onSuddenDeath?.();
      }),

      this.socket.on('game:modifierRoulette', (data) => {
        this.callbacks.onModifierRoulette?.(data);
      }),

      this.socket.on('game:modifierStart', (data) => {
        this.callbacks.onModifierStart?.(data);
      }),

      this.socket.on('game:modifierEnd', (data) => {
        this.callbacks.onModifierEnd?.(data);
      }),

      this.socket.on('game:balloonPop', (data) => {
        const didScore = data.scorer === this.playerNum;
        if (data.score) {
          this.score = { ...data.score };
          this.callbacks.onScore?.(this.score);
        }
        audio.playBalloonPop(didScore);
        if (didScore) vibrate([20, 20, 45]);

        const local = globalToLocal(this.playerNum, data.x, data.y);
        if (local.y >= -0.08 && local.y <= 1.08) {
          const col = data.scorer === 1 ? COLORS.p1 : COLORS.p2;
          this._spawnSparks(local.x, local.y, col, 16, 1.05);
          this.rings.push({ lx: local.x, ly: local.y, color: col, age: 0, maxAge: 0.36, maxR: 0.14 });
          this.floatingTexts.push({
            lx: local.x,
            ly: local.y,
            text: didScore ? '+1' : '+1 RIVAL',
            color: col,
            age: 0,
            maxAge: 0.85,
          });
        }
      }),

      this.socket.on('game:state', (state) => {
        this._onServerState(state);
      }),

      this.socket.on('game:goal', (data) => {
        if (!data.continuous) this.phase = 'goal';
        this.score = { ...data.score };
        const didScore = data.scorer === this.playerNum;
        const color = data.scorer === 1 ? COLORS.p1 : COLORS.p2;
        this.goalFlashAlpha = data.continuous ? 0.28 : 0.48;
        this.goalFlashColor = color;
        this.shakeMag = data.continuous ? 6 : 10;

        audio.playGoal(didScore);
        vibrate(didScore ? [35, 25, 80] : [110, 40, 110]);

        const burstLx = didScore ? globalToLocal(this.playerNum, data.x, 1).x : 0.5;
        const burstLy = didScore ? 0.02 : 0.98;
        const dirY = didScore ? 1 : -1;
        this._spawnGoalBurst(burstLx, burstLy, color, dirY, data.continuous ? 22 : 36);

        this.callbacks.onScore?.(this.score);
        this.callbacks.onGoal?.({ ...data, didScore });
      }),

      this.socket.on('game:over', (data) => {
        this.phase = 'gameover';
        if (data.score) {
          this.score = { ...data.score };
          this.callbacks.onScore?.(this.score);
        }
        const didWin = data.winner === this.playerNum;
        audio.playVictory(didWin);
        vibrate(didWin ? [45, 35, 45, 35, 130] : [180]);
        this.callbacks.onGameOver?.({ ...data, didWin });
      }),

      this.socket.on('game:rematchState', (data) => {
        this.callbacks.onRematchState?.(data);
      })
    );
  }

  _unbindEvents() {
    window.removeEventListener('resize', this._onResize);
    if (this.canvas) this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    window.removeEventListener('pointermove', this._onPointerMove);
    window.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('pointercancel', this._onPointerUp);
  }

  _applyInitialState(state) {
    this.serverState = state;
    this.serverStateTime = performance.now();
    this.lastSeq = state.seq;
    this.phase = state.phase;
    this.renderPuckScale = state.puckScale ?? 1.0;
    this.renderPaddleScale = state.paddleScale ?? 1.0;
    this.renderPaddles[1] = { x: state.paddles[1].x, y: state.paddles[1].y };
    this.renderPaddles[2] = { x: state.paddles[2].x, y: state.paddles[2].y };
    this.puckVisuals.clear();
    const list = state.pucks || (state.puck ? [{ id: 1, variant: 1, fade: 1, ...state.puck }] : []);
    for (const p of list) {
      const lp = globalToLocal(this.playerNum, p.x, p.y);
      this.puckVisuals.set(p.id, {
        x: p.x,
        y: p.y,
        vx: p.vx,
        vy: p.vy,
        variant: p.variant || 1,
        fade: p.fade ?? 1,
        trail: [],
        prevLocalY: lp.y,
      });
    }
  }

  _onServerState(state) {
    if (!state || state.seq < this.lastSeq) return;
    this.lastSeq = state.seq;
    this.serverState = state;
    this.serverStateTime = performance.now();
    this.phase = state.phase;
    this.activeModifier = state.modifier || null;

    if (state.score) {
      this.score = { ...state.score };
      this.callbacks.onScore?.(this.score);
    }

    if (typeof state.timeRemaining === 'number' || state.suddenDeath) {
      this.callbacks.onTimer?.({
        timeRemaining: state.timeRemaining,
        suddenDeath: Boolean(state.suddenDeath),
      });
    }

    this.callbacks.onModifierTick?.(state.modifier || null);

    if (Array.isArray(state.events)) {
      for (const ev of state.events) {
        this._handleServerEvent(ev);
      }
    }
  }

  _handleServerEvent(ev) {
    if (ev.type === 'hit') {
      const local = globalToLocal(this.playerNum, ev.x, ev.y);
      const isMine = ev.player === this.playerNum;
      const color = ev.player === 1 ? COLORS.p1 : COLORS.p2;
      const onMySide = local.y >= -0.08 && local.y <= 1.08;

      if (onMySide) {
        this._spawnSparks(local.x, local.y, color, Math.round(6 + ev.intensity * 10), 0.65 + ev.intensity * 0.8);
        this.rings.push({
          lx: local.x,
          ly: local.y,
          color,
          age: 0,
          maxAge: 0.25,
          maxR: this.config.paddleRadius * this.renderPaddleScale * (1.35 + ev.intensity * 0.5),
        });
      }

      audio.playPaddleHit(isMine ? ev.intensity : ev.intensity * 0.42);
      if (isMine) {
        vibrate(Math.round(8 + ev.intensity * 14));
        this.shakeMag = Math.max(this.shakeMag, ev.intensity * 2.8);
      }
    } else if (ev.type === 'puckHit') {
      const local = globalToLocal(this.playerNum, ev.x, ev.y);
      const onMySide = local.y >= -0.06 && local.y <= 1.06;
      if (onMySide) {
        this._spawnSparks(local.x, local.y, COLORS.amberLight, 8, 0.75);
        this.rings.push({ lx: local.x, ly: local.y, color: COLORS.amber, age: 0, maxAge: 0.22, maxR: 0.085 });
      }
      audio.playPuckClack(onMySide ? ev.intensity : ev.intensity * 0.4);
    } else if (ev.type === 'wall') {
      const local = globalToLocal(this.playerNum, ev.x, ev.y);
      const onMySide = local.y >= -0.06 && local.y <= 1.06;

      if (onMySide) {
        if (ev.side === 'left' || ev.side === 'right') {
          const localSide = local.x < 0.5 ? 'left' : 'right';
          this.wallGlow[localSide] = Math.min(1, this.wallGlow[localSide] + 0.55 + ev.intensity * 0.45);
        } else if (ev.side === 'back' || ev.side === 'corner') {
          this.wallGlow.back = Math.min(1, this.wallGlow.back + 0.5 + ev.intensity * 0.45);
        } else if (ev.side === 'post') {
          const key = local.x < 0.5 ? 'postL' : 'postR';
          this.wallGlow[key] = 1.0;
        }
        this._spawnSparks(local.x, local.y, COLORS.white, Math.round(3 + ev.intensity * 5), 0.5 + ev.intensity * 0.55);
      }

      audio.playWallBounce(onMySide ? ev.intensity : ev.intensity * 0.35);
    } else if (ev.type === 'seam') {
      this._triggerSeamFlash(ev.x, ev.intensity, ev.direction);
      audio.playSeamCross(ev.intensity);
    }
  }

  _triggerSeamFlash(globalX, intensity = 0.7, direction = 'toP1') {
    const now = performance.now();
    if (now - this.lastSeamFlashAt < 80) return;
    this.lastSeamFlashAt = now;

    const local = globalToLocal(this.playerNum, globalX, 1);
    const color = direction === 'toP1' ? COLORS.p2 : COLORS.p1;
    this.seamFlashes.push({
      lx: Math.max(0.05, Math.min(0.95, local.x)),
      color,
      intensity: Math.max(0.35, Math.min(1, intensity)),
      age: 0,
      maxAge: 0.38,
    });
  }

  _spawnSparks(lx, ly, color, count, power) {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const spd = (0.24 + Math.random() * 0.72) * power;
      this.particles.push({
        lx,
        ly,
        vx: Math.cos(angle) * spd,
        vy: (Math.sin(angle) * spd) / this.config.aspect,
        color: i % 3 === 0 ? COLORS.white : color,
        size: 1.6 + Math.random() * 2.2,
        age: 0,
        maxAge: 0.18 + Math.random() * 0.22,
      });
    }
  }

  _spawnGoalBurst(lx, ly, color, dirY, count = 34) {
    for (let i = 0; i < count; i++) {
      const spread = (Math.random() - 0.5) * Math.PI * 0.85;
      const spd = 0.32 + Math.random() * 1.1;
      this.particles.push({
        lx: lx + (Math.random() - 0.5) * 0.16,
        ly,
        vx: Math.sin(spread) * spd,
        vy: (dirY * Math.cos(spread) * spd) / this.config.aspect,
        color: i % 3 === 0 ? COLORS.white : color,
        size: 2.2 + Math.random() * 3.2,
        age: 0,
        maxAge: 0.38 + Math.random() * 0.42,
      });
    }
    this.rings.push({ lx, ly, color, age: 0, maxAge: 0.55, maxR: 0.46 });
  }

  resize() {
    if (!this.canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.layout = computeBoardLayout(w, h, this.config.aspect);
  }

  _updatePointerLocal(e) {
    if (!this.layout) return null;
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const raw = canvasToLocal(px, py, this.layout);
    const effPaddleR = this.config.paddleRadius * this.renderPaddleScale;
    return clampLocalHalf(raw.lx, raw.ly, effPaddleR, this.config.aspect);
  }

  _handlePointerDown(e) {
    if (!this.active) return;
    audio.unlock();
    if (e.cancelable) e.preventDefault();
    if (this.isDragging && this.activePointerId !== e.pointerId) return;

    this.isDragging = true;
    this.activePointerId = e.pointerId;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events
    }
    this.localPointer = this._updatePointerLocal(e);
    this.inputDirty = true;
    this._sendInputIfNeeded(true);
  }

  _handlePointerMove(e) {
    if (!this.active || !this.isDragging || e.pointerId !== this.activePointerId) return;
    if (e.cancelable) e.preventDefault();
    this.localPointer = this._updatePointerLocal(e);
    this.inputDirty = true;
  }

  _handlePointerUp(e) {
    if (e.pointerId !== this.activePointerId) return;
    this.isDragging = false;
    this.activePointerId = null;
    try {
      if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
  }

  _sendInputIfNeeded(force = false) {
    if (!this.localPointer || !this.socket) return;
    const now = performance.now();
    if (!force && (!this.inputDirty || now - this.lastInputSentAt < 12)) return;

    const g = localToGlobal(this.playerNum, this.localPointer.x, this.localPointer.y);
    this.socket.sendGameInput({ x: g.x, y: g.y });
    this.inputDirty = false;
    this.lastInputSentAt = now;
  }

  _loop(now) {
    if (!this.active) return;
    const dt = Math.min((now - this.lastFrameTime) * 0.001, 0.05);
    this.lastFrameTime = now;
    this.elapsed += dt;

    this._sendInputIfNeeded(false);
    this._updateVisuals(dt, now);
    this._render();

    this.rafId = requestAnimationFrame((t) => this._loop(t));
  }

  _updateVisuals(dt, now) {
    if (this.serverState) {
      const s = this.serverState;
      const lead = this.phase === 'playing' ? Math.min(0.032, (now - this.serverStateTime) * 0.001) : 0;

      const scaleAlpha = 1 - Math.exp(-18 * dt);
      this.renderPuckScale = lerp(this.renderPuckScale, s.puckScale ?? 1.0, scaleAlpha);
      this.renderPaddleScale = lerp(this.renderPaddleScale, s.paddleScale ?? 1.0, scaleAlpha);

      const serverPucks = s.pucks || (s.puck ? [{ id: 1, variant: 1, fade: 1, ...s.puck }] : []);
      const activeIds = new Set();

      const isTurbo = this.activeModifier && this.activeModifier.state === 'active' && this.activeModifier.id === 'turboIce';
      const maxTrail = isTurbo ? 24 : 14;

      for (const sp of serverPucks) {
        activeIds.add(sp.id);
        const targetX = sp.x + sp.vx * lead;
        const targetY = sp.y + sp.vy * lead;
        let pv = this.puckVisuals.get(sp.id);

        if (!pv) {
          const lp = globalToLocal(this.playerNum, sp.x, sp.y);
          pv = {
            x: sp.x,
            y: sp.y,
            vx: sp.vx,
            vy: sp.vy,
            variant: sp.variant || 1,
            fade: sp.fade ?? 1,
            trail: [],
            prevLocalY: lp.y,
          };
          this.puckVisuals.set(sp.id, pv);
        } else {
          const jump = Math.hypot(targetX - pv.x, targetY - pv.y);
          if (jump > 0.36 || this.phase === 'goal' || this.phase === 'countdown') {
            pv.x = sp.x;
            pv.y = sp.y;
            if (jump > 0.22) pv.trail = [];
          } else {
            const a = 1 - Math.exp(-32 * dt);
            pv.x = lerp(pv.x, targetX, a);
            pv.y = lerp(pv.y, targetY, a);
          }
          pv.vx = sp.vx;
          pv.vy = sp.vy;
          pv.variant = sp.variant || pv.variant;
          pv.fade = lerp(pv.fade, sp.fade ?? 1, 1 - Math.exp(-20 * dt));
        }

        const local = globalToLocal(this.playerNum, pv.x, pv.y);
        const speed = Math.hypot(pv.vx, pv.vy * this.config.aspect);

        if (
          this.phase === 'playing' &&
          ((pv.prevLocalY < 0 && local.y >= 0) || (pv.prevLocalY > 0 && local.y <= 0))
        ) {
          this._triggerSeamFlash(
            pv.x,
            Math.min(1, speed / 3.5),
            local.y >= 0 ? (this.playerNum === 1 ? 'toP1' : 'toP2') : this.playerNum === 1 ? 'toP2' : 'toP1'
          );
        }
        pv.prevLocalY = local.y;

        if (this.phase === 'playing' && speed > 0.14 && local.y > -0.15 && local.y < 1.15) {
          pv.trail.unshift({ lx: local.x, ly: local.y, speed });
          if (pv.trail.length > maxTrail) pv.trail.length = maxTrail;
        } else if (pv.trail.length > 0) {
          pv.trail.pop();
        }
      }

      for (const id of this.puckVisuals.keys()) {
        if (!activeIds.has(id)) this.puckVisuals.delete(id);
      }

      for (const pNum of [1, 2]) {
        const sp = s.paddles[pNum];
        const alpha = pNum === this.playerNum ? 1 - Math.exp(-42 * dt) : 1 - Math.exp(-26 * dt);
        this.renderPaddles[pNum].x = lerp(this.renderPaddles[pNum].x, sp.x, alpha);
        this.renderPaddles[pNum].y = lerp(this.renderPaddles[pNum].y, sp.y, alpha);
      }
    }

    if (this.activeModifier && this.activeModifier.state === 'active' && this.activeModifier.id === 'sideWind') {
      const localWindDir = globalVecToLocal(this.playerNum, this.activeModifier.windDirection || 1, 0).vx;
      for (const w of this.windStreams) {
        w.x += localWindDir * w.speed * dt;
        if (w.x > 1.2) w.x = -0.2;
        if (w.x < -0.2) w.x = 1.2;
      }
    }

    const decay = Math.exp(-6.5 * dt);
    this.wallGlow.left *= decay;
    this.wallGlow.right *= decay;
    this.wallGlow.back *= decay;
    this.wallGlow.postL *= decay;
    this.wallGlow.postR *= decay;
    this.goalFlashAlpha *= Math.exp(-3.8 * dt);
    this.shakeMag *= Math.exp(-13 * dt);
    if (this.shakeMag < 0.1) this.shakeMag = 0;

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        this.particles.splice(i, 1);
        continue;
      }
      p.lx += p.vx * dt;
      p.ly += p.vy * dt;
      p.vx *= Math.exp(-2.8 * dt);
      p.vy *= Math.exp(-2.8 * dt);
    }

    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.age += dt;
      if (r.age >= r.maxAge) this.rings.splice(i, 1);
    }

    for (let i = this.floatingTexts.length - 1; i >= 0; i--) {
      const ft = this.floatingTexts[i];
      ft.age += dt;
      ft.ly -= 0.06 * dt;
      if (ft.age >= ft.maxAge) this.floatingTexts.splice(i, 1);
    }

    for (let i = this.seamFlashes.length - 1; i >= 0; i--) {
      const f = this.seamFlashes[i];
      f.age += dt;
      if (f.age >= f.maxAge) this.seamFlashes.splice(i, 1);
    }
  }

  _render() {
    const ctx = this.ctx;
    const l = this.layout;
    if (!ctx || !l) return;

    const myColor = this.playerNum === 1 ? COLORS.p1 : COLORS.p2;
    const isTurbo = this.activeModifier && this.activeModifier.state === 'active' && this.activeModifier.id === 'turboIce';
    const isWind = this.activeModifier && this.activeModifier.state === 'active' && this.activeModifier.id === 'sideWind';

    ctx.save();
    ctx.clearRect(0, 0, l.viewportW, l.viewportH);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, l.viewportW, l.viewportH);

    if (this.shakeMag > 0.2) {
      ctx.translate((Math.random() - 0.5) * this.shakeMag * 2, (Math.random() - 0.5) * this.shakeMag * 2);
    }

    this._drawTableSurface(ctx, l, myColor, isTurbo);
    if (isWind) this._drawWindStreams(ctx, l);
    this._drawGoalArea(ctx, l, myColor);
    this._drawRails(ctx, l, myColor, isTurbo);
    this._drawIceScore(ctx, l, myColor);
    this._drawSeamLine(ctx, l);

    if (this.serverState && Array.isArray(this.serverState.balloons)) {
      this._drawBalloons(ctx, l, this.serverState.balloons);
    }

    this._drawRings(ctx, l);

    ctx.save();
    ctx.beginPath();
    ctx.rect(l.offsetX - 6, 0, l.boardW + 12, l.boardH + this.config.puckRadius * l.boardW * 2);
    ctx.clip();
    for (const pv of this.puckVisuals.values()) {
      this._drawPuckTrail(ctx, l, pv, isTurbo);
      this._drawPuck(ctx, l, pv, isTurbo);
    }
    ctx.restore();

    this._drawPaddles(ctx, l);

    if (this.isDragging && this.localPointer && this.phase === 'playing') {
      const fp = localToCanvas(this.localPointer.x, this.localPointer.y, l);
      ctx.save();
      ctx.beginPath();
      ctx.arc(fp.px, fp.py, this.config.paddleRadius * this.renderPaddleScale * l.boardW * 1.15, 0, Math.PI * 2);
      ctx.strokeStyle = myColor;
      ctx.globalAlpha = 0.2;
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.restore();
    }

    this._drawSeamFlashes(ctx, l);
    this._drawParticles(ctx, l);
    this._drawFloatingTexts(ctx, l);

    if (this.goalFlashAlpha > 0.01) {
      ctx.save();
      ctx.fillStyle = this.goalFlashColor;
      ctx.globalAlpha = this.goalFlashAlpha * 0.34;
      ctx.fillRect(0, 0, l.viewportW, l.viewportH);
      ctx.restore();
    }

    ctx.restore();
  }

  _buildTablePath(ctx, l) {
    const x0 = l.offsetX;
    const x1 = l.offsetX + l.boardW;
    const y1 = l.boardH;
    const cr = this.config.cornerRadius * l.boardW;

    ctx.beginPath();
    ctx.moveTo(x0, 0);
    ctx.lineTo(x1, 0);
    ctx.lineTo(x1, y1 - cr);
    ctx.arcTo(x1, y1, x1 - cr, y1, cr);
    ctx.lineTo(x0 + cr, y1);
    ctx.arcTo(x0, y1, x0, y1 - cr, cr);
    ctx.closePath();
  }

  _drawTableSurface(ctx, l, myColor, isTurbo) {
    ctx.save();
    this._buildTablePath(ctx, l);

    const grad = ctx.createLinearGradient(0, 0, 0, l.boardH);
    if (isTurbo) {
      grad.addColorStop(0, '#0E1C28');
      grad.addColorStop(1, '#09111B');
    } else {
      grad.addColorStop(0, COLORS.tableTop);
      grad.addColorStop(0.5, COLORS.tableMid);
      grad.addColorStop(1, COLORS.tableBot);
    }
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.clip();

    const step = l.boardW / 14;
    ctx.fillStyle = isTurbo ? 'rgba(34, 211, 238, 0.11)' : 'rgba(255, 255, 255, 0.05)';
    for (let x = step * 0.5; x < l.boardW; x += step) {
      for (let y = step * 0.5; y < l.boardH; y += step) {
        ctx.fillRect(l.offsetX + x - 0.75, y - 0.75, 1.5, 1.5);
      }
    }

    const cx = l.offsetX + l.boardW * 0.5;
    const faceR = l.boardW * 0.2;
    ctx.beginPath();
    ctx.arc(cx, 0, faceR, 0, Math.PI);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1.75;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, faceR);
    ctx.lineTo(cx, l.boardH - l.boardW * 0.26);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, l.boardH * 0.3, l.boardW * 0.075, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1.25;
    ctx.stroke();

    const botTint = ctx.createLinearGradient(0, l.boardH - 90, 0, l.boardH);
    botTint.addColorStop(0, 'rgba(9, 11, 16, 0)');
    botTint.addColorStop(1, this.playerNum === 1 ? 'rgba(34, 211, 238, 0.08)' : 'rgba(255, 79, 94, 0.08)');
    ctx.fillStyle = botTint;
    ctx.fillRect(l.offsetX, l.boardH - 90, l.boardW, 90);

    ctx.restore();
  }

  _drawWindStreams(ctx, l) {
    const localWindDir = globalVecToLocal(this.playerNum, this.activeModifier.windDirection || 1, 0).vx;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = 1.5;

    for (const w of this.windStreams) {
      const x0 = l.offsetX + w.x * l.boardW;
      const x1 = x0 + localWindDir * w.len * l.boardW;
      const y = w.y * l.boardH;
      ctx.globalAlpha = w.alpha;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();

      const head = 4 * localWindDir;
      ctx.beginPath();
      ctx.moveTo(x1 - head, y - 3);
      ctx.lineTo(x1, y);
      ctx.lineTo(x1 - head, y + 3);
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawGoalArea(ctx, l, myColor) {
    const gx0 = l.offsetX + this.config.goalMinX * l.boardW;
    const gx1 = l.offsetX + this.config.goalMaxX * l.boardW;
    const gw = gx1 - gx0;
    const cx = l.offsetX + l.boardW * 0.5;
    const pocketH = Math.max(12, Math.min(34, l.bottomApron > 10 ? l.bottomApron * 0.55 : 14));

    ctx.save();
    const slotGrad = ctx.createLinearGradient(0, l.boardH - 2, 0, l.boardH + pocketH);
    slotGrad.addColorStop(0, this.playerNum === 1 ? 'rgba(34, 211, 238, 0.25)' : 'rgba(255, 79, 94, 0.25)');
    slotGrad.addColorStop(1, 'rgba(9, 11, 16, 0.05)');
    ctx.fillStyle = slotGrad;
    ctx.fillRect(gx0, l.boardH - 1, gw, pocketH + 1);

    ctx.strokeStyle = myColor;
    ctx.globalAlpha = 0.72;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 5]);
    ctx.beginPath();
    ctx.moveTo(gx0, l.boardH);
    ctx.lineTo(gx1, l.boardH);
    ctx.stroke();
    ctx.setLineDash([]);

    const creaseR = gw * 0.54;
    ctx.globalAlpha = 0.34;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.arc(cx, l.boardH, creaseR, Math.PI, Math.PI * 2);
    ctx.stroke();

    ctx.globalAlpha = 0.2;
    ctx.lineWidth = 1;
    for (const deg of [-145, -90, -35]) {
      const rad = (deg * Math.PI) / 180;
      const r0 = creaseR - 5;
      const r1 = creaseR + 5;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(rad) * r0, l.boardH + Math.sin(rad) * r0);
      ctx.lineTo(cx + Math.cos(rad) * r1, l.boardH + Math.sin(rad) * r1);
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawRails(ctx, l, myColor, isTurbo) {
    const x0 = l.offsetX;
    const x1 = l.offsetX + l.boardW;
    const y1 = l.boardH;
    const cr = this.config.cornerRadius * l.boardW;
    const gx0 = x0 + this.config.goalMinX * l.boardW;
    const gx1 = x0 + this.config.goalMaxX * l.boardW;

    const leftIsGlobalLeft = globalToLocal(this.playerNum, 0, 1).x < 0.5;
    const leftCol = isTurbo ? COLORS.p1 : leftIsGlobalLeft ? COLORS.p1 : COLORS.p2;
    const rightCol = isTurbo ? COLORS.p1 : leftIsGlobalLeft ? COLORS.p2 : COLORS.p1;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineWidth = 2.75 + this.wallGlow.left * 2.5;
    ctx.strokeStyle = leftCol;
    ctx.globalAlpha = 0.72 + this.wallGlow.left * 0.28;
    ctx.beginPath();
    ctx.moveTo(x0 + 1.5, 0);
    ctx.lineTo(x0 + 1.5, y1 - cr);
    ctx.arcTo(x0 + 1.5, y1 - 1.5, x0 + cr, y1 - 1.5, cr);
    ctx.lineTo(gx0, y1 - 1.5);
    ctx.stroke();

    ctx.lineWidth = 2.75 + this.wallGlow.right * 2.5;
    ctx.strokeStyle = rightCol;
    ctx.globalAlpha = 0.72 + this.wallGlow.right * 0.28;
    ctx.beginPath();
    ctx.moveTo(x1 - 1.5, 0);
    ctx.lineTo(x1 - 1.5, y1 - cr);
    ctx.arcTo(x1 - 1.5, y1 - 1.5, x1 - cr, y1 - 1.5, cr);
    ctx.lineTo(gx1, y1 - 1.5);
    ctx.stroke();

    const postR = Math.max(4.5, this.config.postRadius * l.boardW);
    for (const [px, glow] of [
      [gx0, this.wallGlow.postL],
      [gx1, this.wallGlow.postR],
    ]) {
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(px, y1 - 1, postR + glow * 2, 0, Math.PI * 2);
      ctx.fillStyle = glow > 0.2 ? COLORS.white : myColor;
      ctx.fill();
    }

    if (this.wallGlow.back > 0.05) {
      ctx.strokeStyle = COLORS.white;
      ctx.globalAlpha = this.wallGlow.back * 0.55;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x0 + cr, y1 - 1.5);
      ctx.lineTo(gx0, y1 - 1.5);
      ctx.moveTo(gx1, y1 - 1.5);
      ctx.lineTo(x1 - cr, y1 - 1.5);
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawIceScore(ctx, l, myColor) {
    const myScore = this.score[this.playerNum] ?? 0;
    ctx.save();
    ctx.font = `700 ${Math.round(l.boardW * 0.34)}px "JetBrains Mono", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = myColor;
    ctx.globalAlpha = 0.075;
    ctx.fillText(String(myScore), l.offsetX + l.boardW * 0.5, l.boardH * 0.56);
    ctx.restore();
  }

  _drawSeamLine(ctx, l) {
    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.fillRect(l.offsetX, 0, l.boardW, 2);
    ctx.restore();
  }

  _drawBalloons(ctx, l, balloons) {
    for (const b of balloons) {
      const local = globalToLocal(this.playerNum, b.x, b.y);
      if (local.y < -0.1 || local.y > 1.1) continue;

      const isTarget = b.ownerHalf !== this.playerNum;
      const expiring = b.ttl < 1.6;
      const blinkAlpha = expiring ? (Math.floor(b.ttl * 9) % 2 === 0 ? 0.3 : 0.95) : 0.92;
      const { px, py } = localToCanvas(local.x, local.y, l);
      const r = (b.r || this.config.balloonRadius) * l.boardW;
      const color = isTarget ? COLORS.amber : this.playerNum === 1 ? COLORS.p1 : COLORS.p2;

      ctx.save();
      ctx.globalAlpha = blinkAlpha * 0.35;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(px, py + r);
      ctx.lineTo(px, py + r + 10);
      ctx.stroke();

      ctx.globalAlpha = blinkAlpha;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = isTarget ? 'rgba(245, 165, 36, 0.22)' : 'rgba(255, 255, 255, 0.08)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.stroke();

      if (isTarget) {
        ctx.font = `700 ${Math.max(10, Math.round(r * 0.72))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = COLORS.amberLight;
        ctx.fillText('+1', px, py + 0.5);
      } else {
        ctx.beginPath();
        ctx.arc(px, py, r * 0.3, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.globalAlpha = blinkAlpha * 0.5;
        ctx.fill();
      }

      const pct = Math.max(0, Math.min(1, b.ttl / (b.maxTtl || 5.0)));
      ctx.globalAlpha = blinkAlpha * 0.65;
      ctx.beginPath();
      ctx.arc(px, py, r + 3, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * pct);
      ctx.strokeStyle = COLORS.white;
      ctx.lineWidth = 1.25;
      ctx.stroke();

      ctx.restore();
    }
  }

  _drawPuckTrail(ctx, l, pv, isTurbo) {
    if (pv.trail.length < 2) return;
    const puckR = this.config.puckRadius * this.renderPuckScale * Math.max(0.2, pv.fade) * l.boardW;
    const tint = pv.variant === 2 ? COLORS.amber : isTurbo ? COLORS.p1 : COLORS.white;

    for (let i = pv.trail.length - 1; i >= 1; i--) {
      const p0 = localToCanvas(pv.trail[i].lx, pv.trail[i].ly, l);
      const p1 = localToCanvas(pv.trail[i - 1].lx, pv.trail[i - 1].ly, l);
      const t = 1 - i / pv.trail.length;
      const speedNorm = Math.min(1, pv.trail[i].speed / 4.2);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(p0.px, p0.py);
      ctx.lineTo(p1.px, p1.py);
      ctx.strokeStyle = i < 4 ? COLORS.white : tint;
      ctx.globalAlpha = t * t * (isTurbo ? 0.55 : 0.28 + speedNorm * 0.35) * pv.fade;
      ctx.lineWidth = Math.max(1.5, puckR * (isTurbo ? 1.7 : 1.45) * t);
      ctx.lineCap = 'round';
      ctx.stroke();
      ctx.restore();
    }
  }

  _drawPuck(ctx, l, pv, isTurbo) {
    const local = globalToLocal(this.playerNum, pv.x, pv.y);
    const r = this.config.puckRadius * this.renderPuckScale * Math.max(0.2, pv.fade) * l.boardW;
    if (local.y * l.boardH < -r * 1.5 || local.y * l.boardH > l.boardH + r * 2) return;

    const { px, py } = localToCanvas(local.x, local.y, l);
    const isVariant2 = pv.variant === 2;

    ctx.save();
    ctx.globalAlpha = Math.max(0.15, pv.fade);

    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = isVariant2 ? COLORS.amberLight : COLORS.white;
    ctx.fill();

    ctx.lineWidth = Math.max(1.5, r * 0.14);
    ctx.strokeStyle = isVariant2 ? COLORS.amber : isTurbo ? COLORS.p1 : '#CBD5E1';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(px, py, r * 0.44, 0, Math.PI * 2);
    ctx.strokeStyle = isVariant2 ? 'rgba(180, 83, 9, 0.45)' : 'rgba(15, 23, 42, 0.24)';
    ctx.lineWidth = Math.max(1.2, r * 0.1);
    ctx.stroke();

    ctx.restore();
  }

  _drawPaddles(ctx, l) {
    const r = this.config.paddleRadius * this.renderPaddleScale * l.boardW;
    for (const pNum of [1, 2]) {
      const p = this.renderPaddles[pNum];
      const local = globalToLocal(this.playerNum, p.x, p.y);
      if (local.y * l.boardH < -r * 1.4 || local.y * l.boardH > l.boardH + r * 1.4) continue;

      const { px, py } = localToCanvas(local.x, local.y, l);
      const color = pNum === 1 ? COLORS.p1 : COLORS.p2;

      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = '#0D121D';
      ctx.fill();
      ctx.lineWidth = Math.max(3, r * 0.16);
      ctx.strokeStyle = color;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px, py, r * 0.56, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px, py, r * 0.25, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.restore();
    }
  }

  _drawRings(ctx, l) {
    for (const r of this.rings) {
      const p = r.age / r.maxAge;
      const { px, py } = localToCanvas(r.lx, r.ly, l);
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, r.maxR * l.boardW * (0.25 + p * 0.75), 0, Math.PI * 2);
      ctx.strokeStyle = r.color;
      ctx.globalAlpha = (1 - p) * 0.6;
      ctx.lineWidth = Math.max(1.2, (1 - p) * 3.5);
      ctx.stroke();
      ctx.restore();
    }
  }

  _drawSeamFlashes(ctx, l) {
    for (const f of this.seamFlashes) {
      const p = f.age / f.maxAge;
      const cx = l.offsetX + f.lx * l.boardW;
      const spread = (0.08 + p * 0.34) * l.boardW;
      const alpha = (1 - p) * (0.55 + f.intensity * 0.35);

      ctx.save();
      const grad = ctx.createRadialGradient(cx, 0, 1, cx, 0, spread);
      grad.addColorStop(0, `rgba(255, 255, 255, ${alpha})`);
      grad.addColorStop(0.35, f.color);
      grad.addColorStop(1, 'rgba(9, 11, 16, 0)');
      ctx.globalAlpha = alpha * 0.75;
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, 0, spread, 0, Math.PI);
      ctx.fill();

      ctx.fillStyle = '#FFFFFF';
      ctx.globalAlpha = alpha;
      ctx.fillRect(Math.max(l.offsetX, cx - spread * 0.7), 0, Math.min(l.boardW, spread * 1.4), Math.max(2, (1 - p) * 5));
      ctx.restore();
    }
  }

  _drawParticles(ctx, l) {
    for (const pt of this.particles) {
      const p = pt.age / pt.maxAge;
      const { px, py } = localToCanvas(pt.lx, pt.ly, l);
      ctx.save();
      ctx.globalAlpha = 1 - p;
      ctx.fillStyle = pt.color;
      ctx.beginPath();
      ctx.arc(px, py, pt.size * (1 - p * 0.45), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  _drawFloatingTexts(ctx, l) {
    for (const ft of this.floatingTexts) {
      const p = ft.age / ft.maxAge;
      const { px, py } = localToCanvas(ft.lx, ft.ly, l);
      ctx.save();
      ctx.globalAlpha = 1 - p * p;
      ctx.font = `700 ${Math.max(13, Math.round(l.boardW * 0.052))}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = ft.color;
      ctx.fillText(ft.text, px, py);
      ctx.restore();
    }
  }
}

export default AirHockeyClient;
