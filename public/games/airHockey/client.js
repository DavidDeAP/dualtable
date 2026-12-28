/**
 * DualTable - Air Hockey Client Renderer & Input Module (60 FPS HTML5 Canvas)
 *
 * Strictly applies the dual-phone projection:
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
  bg: '#0B0F1A',
  iceTop: '#0F172A',
  iceBottom: '#0A0E18',
  p1: '#00F0FF',
  p1Glow: 'rgba(0, 240, 255, 0.55)',
  p1Soft: 'rgba(0, 240, 255, 0.14)',
  p2: '#FF2BD6',
  p2Glow: 'rgba(255, 43, 214, 0.55)',
  p2Soft: 'rgba(255, 43, 214, 0.14)',
  white: '#FFFFFF',
};

const DEFAULT_CONFIG = {
  aspect: 1.6,
  puckRadius: 0.055,
  paddleRadius: 0.088,
  goalWidth: 0.35,
  goalMinX: 0.325,
  goalMaxX: 0.675,
  postRadius: 0.015,
  cornerRadius: 0.115,
  winScore: 7,
};

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function vibrate(pattern) {
  try {
    if (navigator && typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {
    // Ignore unsupported vibration APIs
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

    // Simulation snapshots & smooth interpolation state (stored in global normalized coords)
    this.phase = 'countdown';
    this.score = { 1: 0, 2: 0 };
    this.serverState = null;
    this.serverStateTime = 0;
    this.lastSeq = -1;

    this.renderPuck = { x: 0.5, y: 1.0 };
    this.prevLocalPuckY = 0;
    this.renderPaddles = {
      1: { x: 0.5, y: 1.72 },
      2: { x: 0.5, y: 0.28 },
    };

    // Input state
    this.isDragging = false;
    this.activePointerId = null;
    this.localPointer = null; // { lx, ly }
    this.inputDirty = false;
    this.lastInputSentAt = 0;

    // Visual effects
    this.trail = []; // [{ lx, ly, speed }]
    this.particles = [];
    this.rings = [];
    this.seamFlashes = [];
    this.lastSeamFlashAt = 0;
    this.wallGlow = { left: 0, right: 0, back: 0, postL: 0, postR: 0 };
    this.goalFlashAlpha = 0;
    this.goalFlashColor = COLORS.p1;
    this.shakeMag = 0;
    this.elapsed = 0;

    // Callbacks into app shell for HUD overlays
    this.callbacks = {};

    // Bound listeners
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
    this.trail = [];
    this.particles = [];
    this.rings = [];
    this.seamFlashes = [];
    this.wallGlow = { left: 0, right: 0, back: 0, postL: 0, postR: 0 };
    this.goalFlashAlpha = 0;
    this.shakeMag = 0;
    this.isDragging = false;
    this.activePointerId = null;
    this.localPointer = null;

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
        if (data.state) this._applyInitialState(data.state);
        this.trail = [];
        this.particles = [];
        this.rings = [];
        this.seamFlashes = [];
        this.goalFlashAlpha = 0;
        this.shakeMag = 0;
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

      this.socket.on('game:state', (state) => {
        this._onServerState(state);
      }),

      this.socket.on('game:goal', (data) => {
        this.phase = 'goal';
        this.score = { ...data.score };
        const didScore = data.scorer === this.playerNum;
        const color = data.scorer === 1 ? COLORS.p1 : COLORS.p2;
        this.goalFlashAlpha = 0.55;
        this.goalFlashColor = color;
        this.shakeMag = 12;
        this.trail = [];

        audio.playGoal(didScore);
        vibrate(didScore ? [40, 25, 95] : [130, 45, 130]);

        // Goal burst: if opponent scored on us, erupt from our bottom goal mouth;
        // if we scored, erupt inward from the top seam celebrating the shot.
        const burstLx = didScore ? globalToLocal(this.playerNum, data.x, 1).x : 0.5;
        const burstLy = didScore ? 0.02 : 0.98;
        const dirY = didScore ? 1 : -1;
        this._spawnGoalBurst(burstLx, burstLy, color, dirY);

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
        vibrate(didWin ? [50, 40, 50, 40, 140] : [200]);
        this.callbacks.onGameOver?.({ ...data, didWin });
      }),

      this.socket.on('game:rematchState', (data) => {
        this.callbacks.onRematchState?.(data);
      })
    );
  }

  _unbindEvents() {
    window.removeEventListener('resize', this._onResize);
    if (this.canvas) {
      this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    }
    window.removeEventListener('pointermove', this._onPointerMove);
    window.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('pointercancel', this._onPointerUp);
  }

  _applyInitialState(state) {
    this.serverState = state;
    this.serverStateTime = performance.now();
    this.lastSeq = state.seq;
    this.phase = state.phase;
    this.renderPuck = { x: state.puck.x, y: state.puck.y };
    this.prevLocalPuckY = globalToLocal(this.playerNum, state.puck.x, state.puck.y).y;
    this.renderPaddles[1] = { x: state.paddles[1].x, y: state.paddles[1].y };
    this.renderPaddles[2] = { x: state.paddles[2].x, y: state.paddles[2].y };
    this.trail = [];
  }

  _onServerState(state) {
    if (!state || state.seq < this.lastSeq) return;
    this.lastSeq = state.seq;
    this.serverState = state;
    this.serverStateTime = performance.now();
    this.phase = state.phase;

    if (state.score) {
      this.score = { ...state.score };
      this.callbacks.onScore?.(this.score);
    }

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
        this._spawnSparks(local.x, local.y, color, Math.round(7 + ev.intensity * 11), 0.7 + ev.intensity * 0.9);
        this.rings.push({
          lx: local.x,
          ly: local.y,
          color,
          age: 0,
          maxAge: 0.28,
          maxR: this.config.paddleRadius * (1.3 + ev.intensity * 0.6),
        });
      }

      audio.playPaddleHit(isMine ? ev.intensity : ev.intensity * 0.45);
      if (isMine) {
        vibrate(Math.round(10 + ev.intensity * 18));
        this.shakeMag = Math.max(this.shakeMag, ev.intensity * 3.5);
      }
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
        this._spawnSparks(local.x, local.y, COLORS.white, Math.round(4 + ev.intensity * 6), 0.55 + ev.intensity * 0.65);
      }

      audio.playWallBounce(onMySide ? ev.intensity : ev.intensity * 0.35);
    } else if (ev.type === 'seam') {
      this._triggerSeamFlash(ev.x, ev.intensity, ev.direction);
      audio.playSeamCross(ev.intensity);
    }
  }

  _triggerSeamFlash(globalX, intensity = 0.7, direction = 'toP1') {
    const now = performance.now();
    if (now - this.lastSeamFlashAt < 90) return;
    this.lastSeamFlashAt = now;

    const local = globalToLocal(this.playerNum, globalX, 1);
    const color =
      direction === 'toP1' ? COLORS.p2 : COLORS.p1;

    this.seamFlashes.push({
      lx: Math.max(0.05, Math.min(0.95, local.x)),
      color,
      intensity: Math.max(0.35, Math.min(1, intensity)),
      age: 0,
      maxAge: 0.44,
    });

    // Subtle sparks streaming downward along the seam entry
    for (let i = 0; i < 8; i++) {
      const spread = (Math.random() - 0.5) * 1.1;
      const spd = 0.28 + Math.random() * 0.48 * intensity;
      this.particles.push({
        lx: local.x + (Math.random() - 0.5) * 0.04,
        ly: 0.005,
        vx: spread * spd,
        vy: Math.abs(0.35 + Math.random() * 0.65) * spd,
        color: i % 2 === 0 ? COLORS.white : color,
        size: 2 + Math.random() * 2.5,
        age: 0,
        maxAge: 0.24 + Math.random() * 0.2,
      });
    }
  }

  _spawnSparks(lx, ly, color, count, power) {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const spd = (0.25 + Math.random() * 0.75) * power;
      this.particles.push({
        lx,
        ly,
        vx: Math.cos(angle) * spd,
        vy: Math.sin(angle) * spd / this.config.aspect,
        color: i % 3 === 0 ? COLORS.white : color,
        size: 1.8 + Math.random() * 2.6,
        age: 0,
        maxAge: 0.2 + Math.random() * 0.24,
      });
    }
  }

  _spawnGoalBurst(lx, ly, color, dirY) {
    for (let i = 0; i < 42; i++) {
      const spread = (Math.random() - 0.5) * Math.PI * 0.85;
      const spd = 0.35 + Math.random() * 1.15;
      this.particles.push({
        lx: lx + (Math.random() - 0.5) * 0.14,
        ly,
        vx: Math.sin(spread) * spd,
        vy: (dirY * Math.cos(spread) * spd) / this.config.aspect,
        color: i % 3 === 0 ? COLORS.white : color,
        size: 2.5 + Math.random() * 3.8,
        age: 0,
        maxAge: 0.45 + Math.random() * 0.45,
      });
    }
    this.rings.push({
      lx,
      ly,
      color,
      age: 0,
      maxAge: 0.65,
      maxR: 0.52,
    });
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
    return clampLocalHalf(raw.lx, raw.ly, this.config.paddleRadius, this.config.aspect);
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
      // Ignore synthetic events without capture support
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
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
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
    const rawDt = (now - this.lastFrameTime) * 0.001;
    this.lastFrameTime = now;
    const dt = Math.min(rawDt, 0.05);
    this.elapsed += dt;

    this._sendInputIfNeeded(false);
    this._updateSimulation(dt, now);
    this._render();

    this.rafId = requestAnimationFrame((t) => this._loop(t));
  }

  _updateSimulation(dt, now) {
    if (this.serverState) {
      const s = this.serverState;
      const lead = this.phase === 'playing' ? Math.min(0.032, (now - this.serverStateTime) * 0.001) : 0;

      // Subtle dead-reckoning prediction on puck between 60 Hz snapshots
      const targetPuckX = s.puck.x + s.puck.vx * lead;
      const targetPuckY = s.puck.y + s.puck.vy * lead;
      const jumpDist = Math.hypot(targetPuckX - this.renderPuck.x, targetPuckY - this.renderPuck.y);

      if (jumpDist > 0.35 || this.phase === 'goal' || this.phase === 'countdown') {
        // Instant snap on reset / kickoff so trail never streaks across the whole board
        this.renderPuck.x = s.puck.x;
        this.renderPuck.y = s.puck.y;
        if (jumpDist > 0.2) this.trail = [];
      } else {
        const puckAlpha = 1 - Math.exp(-32 * dt);
        this.renderPuck.x = lerp(this.renderPuck.x, targetPuckX, puckAlpha);
        this.renderPuck.y = lerp(this.renderPuck.y, targetPuckY, puckAlpha);
      }

      // Smooth paddle interpolation (tighter for own mallet)
      for (const pNum of [1, 2]) {
        const sp = s.paddles[pNum];
        const alpha = pNum === this.playerNum ? 1 - Math.exp(-42 * dt) : 1 - Math.exp(-26 * dt);
        this.renderPaddles[pNum].x = lerp(this.renderPaddles[pNum].x, sp.x, alpha);
        this.renderPaddles[pNum].y = lerp(this.renderPaddles[pNum].y, sp.y, alpha);
      }

      // Update puck trail in local coords
      const localPuck = globalToLocal(this.playerNum, this.renderPuck.x, this.renderPuck.y);
      const speed = Math.hypot(s.puck.vx, s.puck.vy * this.config.aspect);

      // Client fallback seam pulse in case packet lost discrete event
      if (
        this.phase === 'playing' &&
        ((this.prevLocalPuckY < 0 && localPuck.y >= 0) || (this.prevLocalPuckY > 0 && localPuck.y <= 0))
      ) {
        this._triggerSeamFlash(
          this.renderPuck.x,
          Math.min(1, speed / 3.5),
          localPuck.y >= 0 ? (this.playerNum === 1 ? 'toP1' : 'toP2') : this.playerNum === 1 ? 'toP2' : 'toP1'
        );
      }
      this.prevLocalPuckY = localPuck.y;

      if (this.phase === 'playing' && speed > 0.14 && localPuck.y > -0.15 && localPuck.y < 1.15) {
        this.trail.unshift({ lx: localPuck.x, ly: localPuck.y, speed });
        if (this.trail.length > 18) this.trail.length = 18;
      } else if (this.trail.length > 0) {
        this.trail.pop();
      }
    }

    // Decay glows, flash, and shake
    const decay = Math.exp(-6.5 * dt);
    this.wallGlow.left *= decay;
    this.wallGlow.right *= decay;
    this.wallGlow.back *= decay;
    this.wallGlow.postL *= decay;
    this.wallGlow.postR *= decay;
    this.goalFlashAlpha *= Math.exp(-3.4 * dt);
    this.shakeMag *= Math.exp(-12 * dt);
    if (this.shakeMag < 0.1) this.shakeMag = 0;

    // Update particles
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

    // Update shockwave rings
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.age += dt;
      if (r.age >= r.maxAge) this.rings.splice(i, 1);
    }

    // Update seam flashes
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
    const oppColor = this.playerNum === 1 ? COLORS.p2 : COLORS.p1;
    const mySoft = this.playerNum === 1 ? COLORS.p1Soft : COLORS.p2Soft;
    const oppSoft = this.playerNum === 1 ? COLORS.p2Soft : COLORS.p1Soft;

    ctx.save();
    ctx.clearRect(0, 0, l.viewportW, l.viewportH);

    // Outer viewport backdrop
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, l.viewportW, l.viewportH);

    // Screen shake transform
    if (this.shakeMag > 0.2) {
      const sx = (Math.random() - 0.5) * this.shakeMag * 2;
      const sy = (Math.random() - 0.5) * this.shakeMag * 2;
      ctx.translate(sx, sy);
    }

    // 1. Table Ice Surface
    this._drawTableSurface(ctx, l, myColor, oppColor, mySoft, oppSoft);

    // 2. Goal Pocket & Crease (bottom edge)
    this._drawGoalArea(ctx, l, myColor);

    // 3. Outer Rounded Neon Rails & Goal Posts
    this._drawRails(ctx, l, myColor, oppColor);

    // 4. Watermark Score etched subtly on the ice
    this._drawIceScore(ctx, l, myColor);

    // 5. Seam Laser Line (Y = 1 top edge)
    this._drawSeamLine(ctx, l);

    // 6. Shockwave Rings
    this._drawRings(ctx, l);

    // 7. Puck Trail + Puck (clipped cleanly inside the top seam & screen)
    ctx.save();
    ctx.beginPath();
    ctx.rect(l.offsetX - 8, 0, l.boardW + 16, l.boardH + this.config.puckRadius * l.boardW * 2);
    ctx.clip();
    this._drawPuckTrail(ctx, l);
    this._drawPuck(ctx, l);
    ctx.restore();

    // 8. Paddles (Player's own paddle + opponent paddle if on seam edge)
    this._drawPaddles(ctx, l);

    // 9. Touch guide ring subtly under finger when dragging
    if (this.isDragging && this.localPointer && this.phase === 'playing') {
      const fp = localToCanvas(this.localPointer.x, this.localPointer.y, l);
      ctx.save();
      ctx.beginPath();
      ctx.arc(fp.px, fp.py, this.config.paddleRadius * l.boardW * 1.18, 0, Math.PI * 2);
      ctx.strokeStyle = myColor;
      ctx.globalAlpha = 0.25;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }

    // 10. Seam Cross Plasma Flashes
    this._drawSeamFlashes(ctx, l);

    // 11. Particles
    this._drawParticles(ctx, l);

    // 12. Fullscreen Goal Flash
    if (this.goalFlashAlpha > 0.01) {
      ctx.save();
      ctx.fillStyle = this.goalFlashColor;
      ctx.globalAlpha = this.goalFlashAlpha * 0.42;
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

  _drawTableSurface(ctx, l, myColor, oppColor, mySoft, oppSoft) {
    ctx.save();
    this._buildTablePath(ctx, l);

    const iceGrad = ctx.createLinearGradient(0, 0, 0, l.boardH);
    iceGrad.addColorStop(0, '#10192C');
    iceGrad.addColorStop(0.5, '#0C1222');
    iceGrad.addColorStop(1, '#090E1B');
    ctx.fillStyle = iceGrad;
    ctx.fill();
    ctx.clip();

    // Subtle neon ambient pools near seam and own goal
    const topAmb = ctx.createRadialGradient(l.offsetX + l.boardW * 0.5, 0, 10, l.offsetX + l.boardW * 0.5, 0, l.boardW * 0.72);
    topAmb.addColorStop(0, oppSoft);
    topAmb.addColorStop(1, 'rgba(11,15,26,0)');
    ctx.fillStyle = topAmb;
    ctx.fillRect(l.offsetX, 0, l.boardW, l.boardH * 0.55);

    const botAmb = ctx.createRadialGradient(
      l.offsetX + l.boardW * 0.5,
      l.boardH,
      10,
      l.offsetX + l.boardW * 0.5,
      l.boardH,
      l.boardW * 0.78
    );
    botAmb.addColorStop(0, mySoft);
    botAmb.addColorStop(1, 'rgba(11,15,26,0)');
    ctx.fillStyle = botAmb;
    ctx.fillRect(l.offsetX, l.boardH * 0.45, l.boardW, l.boardH * 0.55);

    // Subtle air-hockey table micro-dot grid
    const step = l.boardW / 14;
    ctx.fillStyle = 'rgba(148, 163, 184, 0.09)';
    for (let x = step * 0.5; x < l.boardW; x += step) {
      for (let y = step * 0.5; y < l.boardH; y += step) {
        ctx.fillRect(l.offsetX + x - 1, y - 1, 2, 2);
      }
    }

    // Center seam face-off half-circle (merges with opponent phone's half-circle into full ring!)
    const centerX = l.offsetX + l.boardW * 0.5;
    const faceOffR = l.boardW * 0.21;
    ctx.beginPath();
    ctx.arc(centerX, 0, faceOffR, 0, Math.PI);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(centerX, 0, faceOffR * 0.55, 0, Math.PI);
    ctx.strokeStyle = myColor;
    ctx.globalAlpha = 0.2;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Subtle guide lane markings
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(centerX, faceOffR);
    ctx.lineTo(centerX, l.boardH - l.boardW * 0.26);
    ctx.stroke();

    // Serve face-off circle in player's half
    const serveY = l.boardH * 0.3;
    ctx.beginPath();
    ctx.arc(centerX, serveY, l.boardW * 0.085, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.restore();
  }

  _drawGoalArea(ctx, l, myColor) {
    const gx0 = l.offsetX + this.config.goalMinX * l.boardW;
    const gx1 = l.offsetX + this.config.goalMaxX * l.boardW;
    const gw = gx1 - gx0;
    const centerX = l.offsetX + l.boardW * 0.5;

    // Recessed pocket extending slightly below the goal line
    const pocketH = Math.max(14, Math.min(44, l.bottomApron > 12 ? l.bottomApron * 0.58 : 16));
    ctx.save();
    const pocketGrad = ctx.createLinearGradient(0, l.boardH - 4, 0, l.boardH + pocketH);
    pocketGrad.addColorStop(0, this.playerNum === 1 ? 'rgba(0, 240, 255, 0.34)' : 'rgba(255, 43, 214, 0.34)');
    pocketGrad.addColorStop(1, 'rgba(11, 15, 26, 0.05)');
    ctx.fillStyle = pocketGrad;
    ctx.fillRect(gx0, l.boardH - 2, gw, pocketH + 2);

    // Goal mouth glow line
    ctx.strokeStyle = myColor;
    ctx.shadowColor = myColor;
    ctx.shadowBlur = 16;
    ctx.lineWidth = 3;
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(gx0, l.boardH);
    ctx.lineTo(gx1, l.boardH);
    ctx.stroke();
    ctx.setLineDash([]);

    // Goal crease semicircle inside player's half
    ctx.shadowBlur = 10;
    ctx.lineWidth = 2.5;
    ctx.globalAlpha = 0.55;
    ctx.beginPath();
    ctx.arc(centerX, l.boardH, gw * 0.62, Math.PI, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  _drawRails(ctx, l, myColor, oppColor) {
    const x0 = l.offsetX;
    const x1 = l.offsetX + l.boardW;
    const y1 = l.boardH;
    const cr = this.config.cornerRadius * l.boardW;
    const gx0 = x0 + this.config.goalMinX * l.boardW;
    const gx1 = x0 + this.config.goalMaxX * l.boardW;
    const railW = 4;

    // Color alignment for global rails matches calibration strip!
    const leftLocalIsGlobalLeft = globalToLocal(this.playerNum, 0, 1).x < 0.5;
    const leftRailColor = leftLocalIsGlobalLeft ? COLORS.p1 : COLORS.p2;
    const rightRailColor = leftLocalIsGlobalLeft ? COLORS.p2 : COLORS.p1;

    // Left rail + bottom-left corner + left back wall up to goal post
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineWidth = railW + this.wallGlow.left * 3.5;
    ctx.strokeStyle = leftRailColor;
    ctx.shadowColor = leftRailColor;
    ctx.shadowBlur = 10 + this.wallGlow.left * 22;
    ctx.beginPath();
    ctx.moveTo(x0 + 2, 0);
    ctx.lineTo(x0 + 2, y1 - cr);
    ctx.arcTo(x0 + 2, y1 - 2, x0 + cr, y1 - 2, cr);
    ctx.lineTo(gx0, y1 - 2);
    ctx.stroke();
    ctx.restore();

    // Right rail + bottom-right corner + right back wall up to goal post
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineWidth = railW + this.wallGlow.right * 3.5;
    ctx.strokeStyle = rightRailColor;
    ctx.shadowColor = rightRailColor;
    ctx.shadowBlur = 10 + this.wallGlow.right * 22;
    ctx.beginPath();
    ctx.moveTo(x1 - 2, 0);
    ctx.lineTo(x1 - 2, y1 - cr);
    ctx.arcTo(x1 - 2, y1 - 2, x1 - cr, y1 - 2, cr);
    ctx.lineTo(gx1, y1 - 2);
    ctx.stroke();
    ctx.restore();

    // Goal corner posts
    const postR = Math.max(5, this.config.postRadius * l.boardW);
    for (const [px, glow] of [
      [gx0, this.wallGlow.postL],
      [gx1, this.wallGlow.postR],
    ]) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, y1 - 1, postR + glow * 2.5, 0, Math.PI * 2);
      ctx.fillStyle = glow > 0.2 ? COLORS.white : myColor;
      ctx.shadowColor = glow > 0.2 ? COLORS.white : myColor;
      ctx.shadowBlur = 12 + glow * 16;
      ctx.fill();
      ctx.restore();
    }

    // Back wall flash tint when puck bounces off bottom wall corners
    if (this.wallGlow.back > 0.05) {
      ctx.save();
      ctx.strokeStyle = COLORS.white;
      ctx.globalAlpha = this.wallGlow.back * 0.7;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(x0 + cr, y1 - 2);
      ctx.lineTo(gx0, y1 - 2);
      ctx.moveTo(gx1, y1 - 2);
      ctx.lineTo(x1 - cr, y1 - 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  _drawIceScore(ctx, l, myColor) {
    const myScore = this.score[this.playerNum] ?? 0;
    ctx.save();
    ctx.font = `800 ${Math.round(l.boardW * 0.34)}px "Orbitron", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = myColor;
    ctx.globalAlpha = 0.085;
    ctx.fillText(String(myScore), l.offsetX + l.boardW * 0.5, l.boardH * 0.56);
    ctx.restore();
  }

  _drawSeamLine(ctx, l) {
    const pulse = 0.5 + 0.5 * Math.sin(this.elapsed * 3.4);
    const startIsLeft = globalToLocal(this.playerNum, 0, 1).x < 0.5;
    const grad = ctx.createLinearGradient(l.offsetX, 0, l.offsetX + l.boardW, 0);
    grad.addColorStop(0, startIsLeft ? COLORS.p1 : COLORS.p2);
    grad.addColorStop(0.5, '#FFFFFF');
    grad.addColorStop(1, startIsLeft ? COLORS.p2 : COLORS.p1);

    ctx.save();
    ctx.fillStyle = grad;
    ctx.globalAlpha = 0.45 + pulse * 0.25;
    ctx.shadowColor = '#FFFFFF';
    ctx.shadowBlur = 10 + pulse * 8;
    ctx.fillRect(l.offsetX, 0, l.boardW, 3);
    ctx.restore();
  }

  _drawPuckTrail(ctx, l) {
    if (this.trail.length < 2) return;
    const puckR = this.config.puckRadius * l.boardW;

    for (let i = this.trail.length - 1; i >= 1; i--) {
      const p0 = localToCanvas(this.trail[i].lx, this.trail[i].ly, l);
      const p1 = localToCanvas(this.trail[i - 1].lx, this.trail[i - 1].ly, l);
      const t = 1 - i / this.trail.length;
      const speedNorm = Math.min(1, this.trail[i].speed / 3.8);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(p0.px, p0.py);
      ctx.lineTo(p1.px, p1.py);
      ctx.strokeStyle = i < 5 ? 'rgba(255, 255, 255, 0.9)' : this.playerNum === 1 ? 'rgba(130, 244, 255, 0.7)' : 'rgba(255, 145, 232, 0.7)';
      ctx.globalAlpha = t * t * (0.3 + speedNorm * 0.52);
      ctx.lineWidth = Math.max(2, puckR * 1.65 * t);
      ctx.lineCap = 'round';
      ctx.stroke();
      ctx.restore();
    }
  }

  _drawPuck(ctx, l) {
    const local = globalToLocal(this.playerNum, this.renderPuck.x, this.renderPuck.y);
    const r = this.config.puckRadius * l.boardW;
    // Skip drawing only if completely outside this phone's vertical span
    if (local.y * l.boardH < -r * 1.5 || local.y * l.boardH > l.boardH + r * 2) return;

    const { px, py } = localToCanvas(local.x, local.y, l);
    const speed = this.serverState
      ? Math.hypot(this.serverState.puck.vx, this.serverState.puck.vy * this.config.aspect)
      : 0;
    const hot = Math.min(1, speed / 3.4);

    ctx.save();
    // Outer neon halo
    ctx.shadowColor = hot > 0.55 ? '#FFFFFF' : '#BAE6FD';
    ctx.shadowBlur = 18 + hot * 18;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();

    // Inner arcade bevel ring
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.arc(px, py, r * 0.72, 0, Math.PI * 2);
    ctx.strokeStyle = hot > 0.65 ? '#38BDF8' : '#CBD5E1';
    ctx.lineWidth = Math.max(2, r * 0.14);
    ctx.stroke();

    // Bright center core dot
    ctx.beginPath();
    ctx.arc(px, py, r * 0.28, 0, Math.PI * 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.restore();
  }

  _drawPaddles(ctx, l) {
    const r = this.config.paddleRadius * l.boardW;
    for (const pNum of [1, 2]) {
      const p = this.renderPaddles[pNum];
      const local = globalToLocal(this.playerNum, p.x, p.y);
      if (local.y * l.boardH < -r * 1.4 || local.y * l.boardH > l.boardH + r * 1.4) continue;

      const { px, py } = localToCanvas(local.x, local.y, l);
      const color = pNum === 1 ? COLORS.p1 : COLORS.p2;
      const glow = pNum === 1 ? COLORS.p1Glow : COLORS.p2Glow;
      const speedVec = this.serverState ? globalVecToLocal(this.playerNum, this.serverState.paddles[pNum].vx, this.serverState.paddles[pNum].vy * this.config.aspect) : { vx: 0, vy: 0 };
      const spd = Math.min(1, Math.hypot(speedVec.vx, speedVec.vy) / 4.2);

      ctx.save();
      // Glowing outer rim
      ctx.shadowColor = color;
      ctx.shadowBlur = 16 + spd * 18;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = '#0F172A';
      ctx.fill();
      ctx.lineWidth = Math.max(4, r * 0.18);
      ctx.strokeStyle = color;
      ctx.stroke();

      // Secondary inner glow ring
      ctx.shadowBlur = 0;
      ctx.beginPath();
      ctx.arc(px, py, r * 0.62, 0, Math.PI * 2);
      ctx.fillStyle = glow;
      ctx.globalAlpha = 0.25 + spd * 0.25;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.stroke();

      // Bright center grip knob
      ctx.shadowColor = '#FFFFFF';
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(px, py, r * 0.28, 0, Math.PI * 2);
      ctx.fillStyle = '#FFFFFF';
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
      ctx.arc(px, py, r.maxR * l.boardW * (0.2 + p * 0.8), 0, Math.PI * 2);
      ctx.strokeStyle = r.color;
      ctx.globalAlpha = (1 - p) * 0.72;
      ctx.lineWidth = Math.max(1.5, (1 - p) * 5);
      ctx.stroke();
      ctx.restore();
    }
  }

  _drawSeamFlashes(ctx, l) {
    for (const f of this.seamFlashes) {
      const p = f.age / f.maxAge;
      const cx = l.offsetX + f.lx * l.boardW;
      const spread = (0.1 + p * 0.42) * l.boardW * (0.85 + f.intensity * 0.35);
      const alpha = (1 - p) * (0.65 + f.intensity * 0.35);

      ctx.save();
      const grad = ctx.createRadialGradient(cx, 0, 2, cx, 0, spread);
      grad.addColorStop(0, `rgba(255, 255, 255, ${alpha})`);
      grad.addColorStop(0.28, f.color);
      grad.addColorStop(1, 'rgba(11, 15, 26, 0)');
      ctx.globalAlpha = alpha;
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, 0, spread, 0, Math.PI);
      ctx.fill();

      // Bright horizontal laser burst right across the top seam
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(Math.max(l.offsetX, cx - spread * 0.9), 0, Math.min(l.boardW, spread * 1.8), Math.max(2, (1 - p) * 8));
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
      ctx.shadowColor = pt.color;
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.arc(px, py, pt.size * (1 - p * 0.5), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }
}

export default AirHockeyClient;
