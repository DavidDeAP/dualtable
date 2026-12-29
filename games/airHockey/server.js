'use strict';

/**
 * DualTable v2 - Air Hockey (Server-Authoritative 60 Hz Simulation)
 *
 * Modes:
 *   - normal : 1 puck, classic rules, target 3 / 5 / 7
 *   - double : 2 simultaneous pucks with elastic puck-puck collisions, target 6 / 10 / 14
 *   - crazy  : Synchronized Mario-Kart-style modifiers every MODIFIER_INTERVAL_SEC seconds
 *
 * Coordinate contract (normalized):
 *   X in [0, 1] -> table width
 *   Y in [0, 2] -> full combined length (Y = 1 is the physical top-edge seam)
 *     Player 1 (Host, bottom phone): Y in [1, 2], goal at Y = 2
 *     Player 2 (Guest, top phone rotated 180°): Y in [0, 1], goal at Y = 0
 *
 * Internal physics uses isotropic units (ix = x, iy = y * ASPECT) so circles,
 * corners, elastic puck-puck impacts, and bounce angles remain exact.
 */

const CONSTANTS = Object.freeze({
  TICK_RATE: 60,
  ASPECT: 1.6,
  WIDTH: 1.0,
  FULL_Y: 2.0,
  HALF_Y: 1.0,

  // Balanced goal mouth (46% width) & paddle (15.6% width) to prevent camping
  PUCK_RADIUS: 0.052,
  PADDLE_RADIUS: 0.078,
  GOAL_WIDTH: 0.46,
  POST_RADIUS: 0.015,
  CORNER_RADIUS: 0.112,

  DEFAULT_WIN_SCORE: 5,
  COUNTDOWN_SECONDS: 3,
  GOAL_RESET_DELAY_MS: 1500,
  DOUBLE_RESPAWN_DELAY_SEC: 1.0,

  FRICTION_PER_SEC: 0.72,
  TURBO_FRICTION_PER_SEC: 0.96,
  WALL_RESTITUTION: 0.88,
  PADDLE_RESTITUTION: 0.84,
  PUCK_RESTITUTION: 0.94,
  MAX_PUCK_SPEED: 4.6,
  TURBO_SPEED_MULTIPLIER: 1.35,
  MAX_PADDLE_SPEED: 6.0,

  BASE_SUBSTEPS: 8,
  MAX_SUBSTEPS: 28,
  STUCK_SPEED_THRESHOLD: 0.05,
  STUCK_TIME_LIMIT_SEC: 1.35,

  // Crazy Mode synchronized modifier tuning
  MODIFIER_INTERVAL_SEC: 12.0,
  ROULETTE_DURATION_SEC: 2.0,
  MODIFIER_DURATION_SEC: 9.0,
  SHRINK_PUCK_MIN_SCALE: 0.45,
  MINI_PADDLE_MIN_SCALE: 0.7,
  SIDE_WIND_ACCEL: 1.32,
  BALLOON_RADIUS: 0.056,
  BALLOON_TTL_SEC: 5.0,
});

const MODIFIER_LIST = Object.freeze([
  { id: 'shrinkPuck', label: 'Disco Menguante', durationSec: 9.5 },
  { id: 'balloons', label: 'Globos Objetivo', durationSec: 9.0 },
  { id: 'turboIce', label: 'Hielo Turbo', durationSec: 9.0 },
  { id: 'miniPaddles', label: 'Mini-Mazos', durationSec: 9.0 },
  { id: 'sideWind', label: 'Viento Lateral', durationSec: 9.0 },
  { id: 'expressDouble', label: 'Disco Doble Exprés', durationSec: 9.0 },
]);

const FULL_IY = CONSTANTS.FULL_Y * CONSTANTS.ASPECT;
const HALF_IY = CONSTANTS.HALF_Y * CONSTANTS.ASPECT;
const GOAL_MIN_X = (CONSTANTS.WIDTH - CONSTANTS.GOAL_WIDTH) / 2; // 0.27
const GOAL_MAX_X = GOAL_MIN_X + CONSTANTS.GOAL_WIDTH; // 0.73

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(t) {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

class AirHockeyGame {
  constructor(room, io) {
    this.room = room;
    this.io = io;
    this.roomId = room.code;

    this.settings = {
      mode: 'normal',
      baseTarget: 5,
      targetScore: CONSTANTS.DEFAULT_WIN_SCORE,
      timerEnabled: false,
      timerSeconds: 0,
    };

    this.phase = 'idle'; // 'idle' | 'countdown' | 'playing' | 'goal' | 'gameover'
    this.tickCount = 0;
    this.loopTimer = null;
    this.phaseTimer = null;
    this.score = { 1: 0, 2: 0 };
    this.rematchReady = new Set();

    // Timer & Sudden Death
    this.timeRemaining = 0;
    this.suddenDeath = false;

    // Pucks array (supports 1 or 2 simultaneous pucks cleanly)
    this.nextPuckId = 1;
    this.pucks = [];

    // Paddles
    this.paddles = {
      1: this._createPaddle(1),
      2: this._createPaddle(2),
    };

    // Crazy Mode modifier state
    this.modifierCooldown = CONSTANTS.MODIFIER_INTERVAL_SEC;
    this.modifierState = 'idle'; // 'idle' | 'roulette' | 'active'
    this.modifierTimer = 0;
    this.modifierDuration = 0;
    this.activeModifier = null; // modifier id
    this.lastModifierId = null;
    this.windDirection = 1; // +1 or -1 in global X
    this.puckScale = 1.0;
    this.paddleScale = 1.0;
    this.balloons = [];
    this.nextBalloonId = 1;
    this.balloonWaveSpawned = false;

    this.tickEvents = [];
    this.lastFxTime = {
      wall: 0,
      seam: 0,
      paddle1: 0,
      paddle2: 0,
      puckPuck: 0,
    };
  }

  _createPaddle(playerNum) {
    const iy = playerNum === 1 ? HALF_IY + CONSTANTS.ASPECT * 0.76 : HALF_IY - CONSTANTS.ASPECT * 0.76;
    return {
      ix: 0.5,
      iy,
      tx: 0.5,
      ty: iy,
      vx: 0,
      vy: 0,
      hasTarget: false,
    };
  }

  _createPuck({ ix, iy, vx = 0, vy = 0, variant = 1, temp = false }) {
    return {
      id: this.nextPuckId++,
      ix,
      iy,
      vx,
      vy,
      variant, // 1 = titanium white, 2 = amber accent
      temp, // true for Express Double temporary puck
      active: true,
      respawnTimer: 0,
      fade: temp ? 0.05 : 1.0,
      fadingOut: false,
      lastHitter: 0,
      stuckTimer: 0,
    };
  }

  get puck() {
    // Convenience getter for legacy tests / callers inspecting primary puck
    return this.pucks[0];
  }

  static getPublicConfig() {
    return {
      aspect: CONSTANTS.ASPECT,
      puckRadius: CONSTANTS.PUCK_RADIUS,
      paddleRadius: CONSTANTS.PADDLE_RADIUS,
      goalWidth: CONSTANTS.GOAL_WIDTH,
      goalMinX: GOAL_MIN_X,
      goalMaxX: GOAL_MAX_X,
      postRadius: CONSTANTS.POST_RADIUS,
      cornerRadius: CONSTANTS.CORNER_RADIUS,
      balloonRadius: CONSTANTS.BALLOON_RADIUS,
      modifierIntervalSec: CONSTANTS.MODIFIER_INTERVAL_SEC,
      modifiers: MODIFIER_LIST,
    };
  }

  startMatch(rawSettings) {
    this._clearTimers();

    if (rawSettings) {
      const mode = ['normal', 'double', 'crazy'].includes(rawSettings.mode) ? rawSettings.mode : 'normal';
      const baseTarget = [3, 5, 7].includes(Number(rawSettings.baseTarget)) ? Number(rawSettings.baseTarget) : 5;
      const timerEnabled = Boolean(rawSettings.timerEnabled);
      const timerMap = { 3: 60, 5: 90, 7: 120 };
      this.settings = {
        mode,
        baseTarget,
        targetScore: mode === 'double' ? baseTarget * 2 : baseTarget,
        timerEnabled,
        timerSeconds: timerEnabled ? timerMap[baseTarget] : 0,
      };
    }

    this.score = { 1: 0, 2: 0 };
    this.rematchReady.clear();
    this.timeRemaining = this.settings.timerEnabled ? this.settings.timerSeconds : 0;
    this.suddenDeath = false;

    this.paddles[1] = this._createPaddle(1);
    this.paddles[2] = this._createPaddle(2);

    this._resetModifierState();
    this._setupInitialPucks();

    this.phase = 'countdown';
    this._emitGameInit();
    this._startCountdown();
    this._startLoop();
  }

  _resetModifierState() {
    this.modifierCooldown = Math.max(6.0, CONSTANTS.MODIFIER_INTERVAL_SEC - 2.0); // First event hits promptly in Crazy mode
    this.modifierState = 'idle';
    this.modifierTimer = 0;
    this.modifierDuration = 0;
    this.activeModifier = null;
    this.windDirection = Math.random() < 0.5 ? 1 : -1;
    this.puckScale = 1.0;
    this.paddleScale = 1.0;
    this.balloons = [];
    this.balloonWaveSpawned = false;
  }

  _setupInitialPucks() {
    this.pucks = [];
    this.nextPuckId = 1;
    if (this.settings.mode === 'double') {
      // Spawn two balanced pucks symmetrically, one in each half, slight offset
      this.pucks.push(
        this._createPuck({ ix: 0.34, iy: HALF_IY + CONSTANTS.ASPECT * 0.24, vx: 0, vy: 0, variant: 1 }),
        this._createPuck({ ix: 0.66, iy: HALF_IY - CONSTANTS.ASPECT * 0.24, vx: 0, vy: 0, variant: 2 })
      );
    } else {
      const firstHalf = Math.random() < 0.5 ? 1 : -1;
      this.pucks.push(
        this._createPuck({
          ix: 0.5,
          iy: HALF_IY + firstHalf * CONSTANTS.ASPECT * 0.22,
          vx: 0,
          vy: 0,
          variant: 1,
        })
      );
    }
  }

  _emitGameInit() {
    this.io.to(this.roomId).emit('game:init', {
      gameId: 'airHockey',
      config: AirHockeyGame.getPublicConfig(),
      settings: { ...this.settings },
      score: { ...this.score },
      state: this.getSnapshot(),
    });
  }

  _startCountdown() {
    this._clearPhaseTimer();
    this.phase = 'countdown';
    let remaining = CONSTANTS.COUNTDOWN_SECONDS;

    const emitTick = () => {
      this.io.to(this.roomId).emit('game:countdown', { value: remaining });
      if (remaining > 0) {
        remaining -= 1;
        this.phaseTimer = setTimeout(emitTick, 850);
      } else {
        this.phase = 'playing';
        this.io.to(this.roomId).emit('game:phase', {
          phase: 'playing',
          score: { ...this.score },
          suddenDeath: this.suddenDeath,
        });
        this.phaseTimer = null;
      }
    };

    emitTick();
  }

  _getCurrentPuckRadius(puck) {
    const fadeFactor = puck && puck.fadingOut ? Math.max(0.2, puck.fade) : 1.0;
    return CONSTANTS.PUCK_RADIUS * this.puckScale * fadeFactor;
  }

  _getCurrentPaddleRadius() {
    return CONSTANTS.PADDLE_RADIUS * this.paddleScale;
  }

  handlePaddleInput(playerNum, payload) {
    if (playerNum !== 1 && playerNum !== 2) return;
    if (!payload || typeof payload.x !== 'number' || typeof payload.y !== 'number') return;
    if (!Number.isFinite(payload.x) || !Number.isFinite(payload.y)) return;

    const clamped = this._clampPaddleGlobal(playerNum, payload.x, payload.y);
    const paddle = this.paddles[playerNum];
    paddle.tx = clamped.x;
    paddle.ty = clamped.y * CONSTANTS.ASPECT;
    paddle.hasTarget = true;
  }

  handleRematchVote(playerNum) {
    if (this.phase !== 'gameover') return { allReady: false, readyPlayers: [] };
    this.rematchReady.add(playerNum);
    const readyPlayers = Array.from(this.rematchReady);
    const allReady = this.rematchReady.has(1) && this.rematchReady.has(2);
    this.io.to(this.roomId).emit('game:rematchState', { readyPlayers });
    if (allReady) {
      this.startMatch(this.settings);
    }
    return { allReady, readyPlayers };
  }

  _clampPaddleGlobal(playerNum, gx, gy) {
    const r = this._getCurrentPaddleRadius();
    const ry = r / CONSTANTS.ASPECT;
    const x = clamp(gx, r, CONSTANTS.WIDTH - r);
    const minY = playerNum === 1 ? CONSTANTS.HALF_Y + ry : ry;
    const maxY = playerNum === 1 ? CONSTANTS.FULL_Y - ry : CONSTANTS.HALF_Y - ry;
    const y = clamp(gy, minY, maxY);
    return { x, y };
  }

  _clampPaddleIsotropic(playerNum, paddle) {
    const r = this._getCurrentPaddleRadius();
    paddle.ix = clamp(paddle.ix, r, CONSTANTS.WIDTH - r);
    const minIy = playerNum === 1 ? HALF_IY + r : r;
    const maxIy = playerNum === 1 ? FULL_IY - r : HALF_IY - r;
    paddle.iy = clamp(paddle.iy, minIy, maxIy);
  }

  _startLoop() {
    this._clearLoop();
    const fixedDt = 1 / CONSTANTS.TICK_RATE;
    let lastTime = process.hrtime.bigint();
    let accumulator = 0;

    this.loopTimer = setInterval(() => {
      const now = process.hrtime.bigint();
      let frameDt = Number(now - lastTime) / 1e9;
      lastTime = now;
      if (frameDt > 0.1) frameDt = 0.1;
      accumulator += frameDt;

      let stepped = false;
      while (accumulator >= fixedDt) {
        this.step(fixedDt);
        accumulator -= fixedDt;
        stepped = true;
      }

      if (stepped) {
        this.io.to(this.roomId).volatile.emit('game:state', this.getSnapshot());
        this.tickEvents.length = 0;
      }
    }, 8);
  }

  step(dt = 1 / CONSTANTS.TICK_RATE) {
    this.tickCount += 1;
    this._preparePaddleVelocities(dt);

    if (this.phase !== 'playing') {
      for (const pNum of [1, 2]) {
        const p = this.paddles[pNum];
        p.ix += p.vx * dt;
        p.iy += p.vy * dt;
        this._clampPaddleIsotropic(pNum, p);
      }
      return;
    }

    // 1. Optional Match Timer & Sudden Death
    if (this.settings.timerEnabled && !this.suddenDeath) {
      this.timeRemaining = Math.max(0, this.timeRemaining - dt);
      if (this.timeRemaining <= 0) {
        if (this.score[1] !== this.score[2]) {
          const winner = this.score[1] > this.score[2] ? 1 : 2;
          this._finishMatch(winner, 'time');
          return;
        }
        this.suddenDeath = true;
        this.io.to(this.roomId).emit('game:suddenDeath', { score: { ...this.score } });
      }
    }

    // 2. Crazy Mode synchronized modifier scheduler
    if (this.settings.mode === 'crazy') {
      this._stepModifiers(dt);
    }

    // 3. Handle respawning / fading pucks
    this._stepPuckLifecycle(dt);

    // 4. Compute effective speed/friction parameters (Turbo Ice)
    const isTurbo = this.modifierState === 'active' && this.activeModifier === 'turboIce';
    const maxPuckSpeed = isTurbo
      ? CONSTANTS.MAX_PUCK_SPEED * CONSTANTS.TURBO_SPEED_MULTIPLIER
      : CONSTANTS.MAX_PUCK_SPEED;
    const friction = isTurbo ? CONSTANTS.TURBO_FRICTION_PER_SEC : CONSTANTS.FRICTION_PER_SEC;
    const isWind = this.modifierState === 'active' && this.activeModifier === 'sideWind';

    // 5. Dynamic sub-stepping to prevent tunneling at high speeds
    let maxSpeed = Math.max(
      Math.hypot(this.paddles[1].vx, this.paddles[1].vy),
      Math.hypot(this.paddles[2].vx, this.paddles[2].vy)
    );
    for (const puck of this.pucks) {
      if (!puck.active) continue;
      const spd = Math.hypot(puck.vx, puck.vy);
      if (spd > maxSpeed) maxSpeed = spd;
    }
    const minRadius = Math.max(0.02, CONSTANTS.PUCK_RADIUS * this.puckScale);
    const substeps = clamp(
      Math.ceil((maxSpeed * dt) / (minRadius * 0.28)),
      CONSTANTS.BASE_SUBSTEPS,
      CONSTANTS.MAX_SUBSTEPS
    );
    const subDt = dt / substeps;

    let endedMatch = false;

    for (let s = 0; s < substeps; s++) {
      // Move paddles
      for (const pNum of [1, 2]) {
        const p = this.paddles[pNum];
        p.ix += p.vx * subDt;
        p.iy += p.vy * subDt;
        this._clampPaddleIsotropic(pNum, p);
      }

      // Move active pucks
      for (const puck of this.pucks) {
        if (!puck.active) continue;
        puck._prevIy = puck.iy;
        if (isWind) {
          puck.vx += this.windDirection * CONSTANTS.SIDE_WIND_ACCEL * subDt;
        }
        puck.ix += puck.vx * subDt;
        puck.iy += puck.vy * subDt;
      }

      // Elastic puck-to-puck collisions (prevents sticking/overlap in Double & Express Double)
      for (let i = 0; i < this.pucks.length; i++) {
        if (!this.pucks[i].active) continue;
        for (let j = i + 1; j < this.pucks.length; j++) {
          if (!this.pucks[j].active) continue;
          this._resolvePuckPuckCollision(this.pucks[i], this.pucks[j]);
        }
      }

      // Paddle collisions, bounds, seam crosses, balloons, and goals
      for (const puck of this.pucks) {
        if (!puck.active) continue;

        this._resolvePaddleCollision(1, puck, maxPuckSpeed);
        this._resolvePaddleCollision(2, puck, maxPuckSpeed);
        this._resolveTableBounds(puck);

        // Seam cross event at global Y = 1.0 (HALF_IY)
        if ((puck._prevIy < HALF_IY && puck.iy >= HALF_IY) || (puck._prevIy > HALF_IY && puck.iy <= HALF_IY)) {
          this._queueSeamEvent(
            puck.ix,
            Math.hypot(puck.vx, puck.vy),
            puck.iy >= HALF_IY ? 'toP1' : 'toP2'
          );
        }

        // Balloon hits in Crazy Mode
        if (this.balloons.length > 0 && !puck.fadingOut) {
          const hitEnded = this._checkBalloonCollisions(puck);
          if (hitEnded) {
            endedMatch = true;
            break;
          }
        }

        // Goal check
        if (!puck.fadingOut && puck.ix > GOAL_MIN_X && puck.ix < GOAL_MAX_X) {
          const pr = this._getCurrentPuckRadius(puck);
          if (puck.iy < -pr * 0.25) {
            endedMatch = this._handleGoal(1, puck);
            if (endedMatch) break;
          } else if (puck.iy > FULL_IY + pr * 0.25) {
            endedMatch = this._handleGoal(2, puck);
            if (endedMatch) break;
          }
        }
      }

      if (endedMatch || this.phase !== 'playing') break;
    }

    if (this.phase !== 'playing') return;

    // 6. Friction, speed clamp & anti-stuck safeguard
    const damping = Math.pow(friction, dt);
    for (const puck of this.pucks) {
      if (!puck.active) continue;
      puck.vx *= damping;
      puck.vy *= damping;

      const curSpeed = Math.hypot(puck.vx, puck.vy);
      if (curSpeed > maxPuckSpeed) {
        const sc = maxPuckSpeed / curSpeed;
        puck.vx *= sc;
        puck.vy *= sc;
      } else if (curSpeed < 0.008 && !isWind) {
        puck.vx = 0;
        puck.vy = 0;
      }

      if (curSpeed < CONSTANTS.STUCK_SPEED_THRESHOLD) {
        const nearSeam = Math.abs(puck.iy - HALF_IY) < CONSTANTS.PADDLE_RADIUS * 0.72;
        const nearCorner =
          (puck.ix < CONSTANTS.CORNER_RADIUS * 1.15 || puck.ix > 1 - CONSTANTS.CORNER_RADIUS * 1.15) &&
          (puck.iy < CONSTANTS.CORNER_RADIUS * 1.2 || puck.iy > FULL_IY - CONSTANTS.CORNER_RADIUS * 1.2);
        if (nearSeam || nearCorner) {
          puck.stuckTimer += dt;
          if (puck.stuckTimer >= CONSTANTS.STUCK_TIME_LIMIT_SEC) {
            puck.stuckTimer = 0;
            const pushX = puck.ix < 0.5 ? 1 : -1;
            const pushY = nearSeam
              ? puck.lastHitter === 1
                ? -1
                : puck.lastHitter === 2
                ? 1
                : Math.random() < 0.5
                ? 1
                : -1
              : puck.iy < HALF_IY
              ? 1
              : -1;
            puck.vx += pushX * (nearCorner ? 0.45 : (Math.random() - 0.5) * 0.35);
            puck.vy += pushY * 0.58;
          }
        } else {
          puck.stuckTimer = 0;
        }
      } else {
        puck.stuckTimer = 0;
      }
    }
  }

  _stepPuckLifecycle(dt) {
    for (let i = this.pucks.length - 1; i >= 0; i--) {
      const p = this.pucks[i];

      if (!p.active) {
        p.respawnTimer -= dt;
        if (p.respawnTimer <= 0) {
          if (p.temp) {
            // Only respawn express temp puck if expressDouble still has time
            if (this.modifierState === 'active' && this.activeModifier === 'expressDouble' && this.modifierTimer > 1.8) {
              this._respawnPuck(p, p.lastConcededBy || 0);
            } else {
              this.pucks.splice(i, 1);
            }
          } else {
            this._respawnPuck(p, p.lastConcededBy || 0);
          }
        }
        continue;
      }

      if (p.fadingOut) {
        p.fade -= dt * 1.25;
        if (p.fade <= 0) {
          this.pucks.splice(i, 1);
        }
      } else if (p.fade < 1.0) {
        p.fade = Math.min(1.0, p.fade + dt * 2.5);
      }
    }
  }

  _respawnPuck(puck, concededBy) {
    // Pick a clean spot near center/conceded side avoiding existing pucks
    const baseIy =
      concededBy === 1
        ? HALF_IY + CONSTANTS.ASPECT * 0.24
        : concededBy === 2
        ? HALF_IY - CONSTANTS.ASPECT * 0.24
        : HALF_IY;
    let spawnX = 0.5;
    let spawnY = baseIy;

    const other = this.pucks.find((o) => o.id !== puck.id && o.active);
    if (other && Math.hypot(other.ix - spawnX, other.iy - spawnY) < CONSTANTS.PUCK_RADIUS * 3.2) {
      spawnX = other.ix > 0.5 ? 0.28 : 0.72;
    }

    puck.ix = spawnX;
    puck.iy = spawnY;
    puck.vx = 0;
    puck.vy = 0;
    puck.active = true;
    puck.fade = 0.2;
    puck.fadingOut = false;
    puck.stuckTimer = 0;
  }

  _stepModifiers(dt) {
    // Update active balloons lifetime
    for (let i = this.balloons.length - 1; i >= 0; i--) {
      const b = this.balloons[i];
      b.ttl -= dt;
      b.phase += dt * 2.6;
      if (b.ttl <= 0) {
        this.balloons.splice(i, 1);
      }
    }

    if (this.modifierState === 'idle') {
      // Smoothly return any residual scales to 1.0
      this.puckScale = lerp(this.puckScale, 1.0, Math.min(1, dt * 4));
      this.paddleScale = lerp(this.paddleScale, 1.0, Math.min(1, dt * 4));

      this.modifierCooldown -= dt;
      if (this.modifierCooldown <= 0) {
        this._startModifierRoulette();
      }
      return;
    }

    if (this.modifierState === 'roulette') {
      this.modifierTimer -= dt;
      if (this.modifierTimer <= 0) {
        this._activateChosenModifier();
      }
      return;
    }

    if (this.modifierState === 'active') {
      this.modifierTimer -= dt;
      const elapsed = this.modifierDuration - this.modifierTimer;
      const remaining = Math.max(0, this.modifierTimer);

      // Continuous progressive effects
      if (this.activeModifier === 'shrinkPuck') {
        const shrinkInSec = 5.0;
        const growOutSec = 1.6;
        if (remaining < growOutSec) {
          const t = smoothstep(1 - remaining / growOutSec);
          this.puckScale = lerp(CONSTANTS.SHRINK_PUCK_MIN_SCALE, 1.0, t);
        } else {
          const t = smoothstep(elapsed / shrinkInSec);
          this.puckScale = lerp(1.0, CONSTANTS.SHRINK_PUCK_MIN_SCALE, t);
        }
      } else {
        this.puckScale = lerp(this.puckScale, 1.0, Math.min(1, dt * 5));
      }

      if (this.activeModifier === 'miniPaddles') {
        const shrinkInSec = 1.1;
        const growOutSec = 1.3;
        if (remaining < growOutSec) {
          const t = smoothstep(1 - remaining / growOutSec);
          this.paddleScale = lerp(CONSTANTS.MINI_PADDLE_MIN_SCALE, 1.0, t);
        } else {
          const t = smoothstep(elapsed / shrinkInSec);
          this.paddleScale = lerp(1.0, CONSTANTS.MINI_PADDLE_MIN_SCALE, t);
        }
      } else {
        this.paddleScale = lerp(this.paddleScale, 1.0, Math.min(1, dt * 5));
      }

      // Optional quick second mini-wave of balloons halfway through
      if (this.activeModifier === 'balloons' && !this.balloonWaveSpawned && elapsed > 4.2 && remaining > 3.0) {
        this.balloonWaveSpawned = true;
        this._spawnBalloonWave(2);
      }

      if (this.modifierTimer <= 0) {
        this._endActiveModifier();
      }
    }
  }

  _startModifierRoulette() {
    const pool = MODIFIER_LIST.filter((m) => m.id !== this.lastModifierId);
    const chosen = pool[Math.floor(Math.random() * pool.length)] || MODIFIER_LIST[0];
    this.activeModifier = chosen.id;
    this.lastModifierId = chosen.id;
    this.modifierState = 'roulette';
    this.modifierTimer = CONSTANTS.ROULETTE_DURATION_SEC;
    this.modifierDuration = chosen.durationSec;

    this.io.to(this.roomId).emit('game:modifierRoulette', {
      candidates: MODIFIER_LIST.map((m) => ({ id: m.id, label: m.label })),
      chosenId: chosen.id,
      chosenLabel: chosen.label,
      spinMs: CONSTANTS.ROULETTE_DURATION_SEC * 1000,
      durationMs: chosen.durationSec * 1000,
    });
  }

  _activateChosenModifier() {
    this.modifierState = 'active';
    this.modifierTimer = this.modifierDuration;
    this.balloonWaveSpawned = false;

    if (this.activeModifier === 'sideWind') {
      this.windDirection = Math.random() < 0.5 ? 1 : -1;
    } else if (this.activeModifier === 'balloons') {
      this.balloons = [];
      this._spawnBalloonWave(3);
    } else if (this.activeModifier === 'expressDouble') {
      const hasTemp = this.pucks.some((p) => p.temp && !p.fadingOut);
      if (!hasTemp) {
        const dir = Math.random() < 0.5 ? 1 : -1;
        this.pucks.push(
          this._createPuck({
            ix: 0.3 + Math.random() * 0.4,
            iy: HALF_IY + dir * CONSTANTS.ASPECT * 0.16,
            vx: (Math.random() - 0.5) * 1.4,
            vy: dir * 0.85,
            variant: 2,
            temp: true,
          })
        );
      }
    }

    const meta = MODIFIER_LIST.find((m) => m.id === this.activeModifier);
    this.io.to(this.roomId).emit('game:modifierStart', {
      id: this.activeModifier,
      label: meta ? meta.label : this.activeModifier,
      durationMs: this.modifierDuration * 1000,
      windDirection: this.windDirection,
    });
  }

  _endActiveModifier() {
    const endedId = this.activeModifier;

    if (endedId === 'expressDouble') {
      for (const p of this.pucks) {
        if (p.temp) {
          p.fadingOut = true;
          p.active = true;
        }
      }
    } else if (endedId === 'balloons') {
      this.balloons = [];
    }

    this.modifierState = 'idle';
    this.activeModifier = null;
    this.modifierTimer = 0;
    this.modifierDuration = 0;
    this.modifierCooldown = CONSTANTS.MODIFIER_INTERVAL_SEC;

    this.io.to(this.roomId).emit('game:modifierEnd', { id: endedId });
  }

  _spawnBalloonWave(perSide) {
    for (const ownerHalf of [1, 2]) {
      for (let i = 0; i < perSide; i++) {
        // Place well away from goals and outside paddle rest zones
        let bx = 0.2;
        let by = HALF_IY;
        for (let attempt = 0; attempt < 20; attempt++) {
          bx = 0.15 + Math.random() * 0.7;
          const localY = 0.18 + Math.random() * 0.46; // Upper/mid portion of that half, away from goal
          by = (ownerHalf === 1 ? 1 + localY : 1 - localY) * CONSTANTS.ASPECT;
          const tooCloseBalloon = this.balloons.some((b) => Math.hypot(b.ix - bx, b.iy - by) < 0.22);
          const tooClosePuck = this.pucks.some((p) => p.active && Math.hypot(p.ix - bx, p.iy - by) < 0.2);
          if (!tooCloseBalloon && !tooClosePuck) break;
        }
        this.balloons.push({
          id: this.nextBalloonId++,
          ownerHalf,
          ix: bx,
          iy: by,
          r: CONSTANTS.BALLOON_RADIUS,
          ttl: CONSTANTS.BALLOON_TTL_SEC,
          maxTtl: CONSTANTS.BALLOON_TTL_SEC,
          phase: Math.random() * Math.PI * 2,
        });
      }
    }
  }

  _checkBalloonCollisions(puck) {
    const pr = this._getCurrentPuckRadius(puck);
    for (let i = this.balloons.length - 1; i >= 0; i--) {
      const b = this.balloons[i];
      const dist = Math.hypot(puck.ix - b.ix, puck.iy - b.iy);
      if (dist <= pr + b.r) {
        this.balloons.splice(i, 1);
        // Scoring: hitting a balloon in the rival's half awards +1 point!
        const scorer = b.ownerHalf === 2 ? 1 : 2;
        this.score[scorer] += 1;

        this.io.to(this.roomId).emit('game:balloonPop', {
          id: b.id,
          scorer,
          ownerHalf: b.ownerHalf,
          x: b.ix,
          y: b.iy / CONSTANTS.ASPECT,
          score: { ...this.score },
        });

        if (this.suddenDeath || this.score[scorer] >= this.settings.targetScore) {
          this._finishMatch(scorer, this.suddenDeath ? 'suddenDeath' : 'score');
          return true;
        }
      }
    }
    return false;
  }

  _preparePaddleVelocities(dt) {
    for (const pNum of [1, 2]) {
      const p = this.paddles[pNum];
      if (!p.hasTarget) {
        p.vx *= 0.5;
        p.vy *= 0.5;
        continue;
      }
      let dx = p.tx - p.ix;
      let dy = p.ty - p.iy;
      const dist = Math.hypot(dx, dy);
      const maxStep = CONSTANTS.MAX_PADDLE_SPEED * dt;
      if (dist > maxStep && dist > 0) {
        const s = maxStep / dist;
        dx *= s;
        dy *= s;
      }
      const instVx = dx / dt;
      const instVy = dy / dt;
      p.vx = instVx * 0.72 + p.vx * 0.28;
      p.vy = instVy * 0.72 + p.vy * 0.28;

      const vMag = Math.hypot(p.vx, p.vy);
      if (vMag > CONSTANTS.MAX_PADDLE_SPEED) {
        const s = CONSTANTS.MAX_PADDLE_SPEED / vMag;
        p.vx *= s;
        p.vy *= s;
      }
    }
  }

  _resolvePuckPuckCollision(a, b) {
    const ra = this._getCurrentPuckRadius(a);
    const rb = this._getCurrentPuckRadius(b);
    let dx = b.ix - a.ix;
    let dy = b.iy - a.iy;
    let dist = Math.hypot(dx, dy);
    const minDist = ra + rb;

    if (dist >= minDist) return;

    let nx;
    let ny;
    if (dist < 1e-6) {
      nx = 1;
      ny = 0;
      dist = 0;
    } else {
      nx = dx / dist;
      ny = dy / dist;
    }

    // Separate overlap equally so pucks never stick
    const overlap = (minDist - dist) * 0.5 + 0.0008;
    a.ix -= nx * overlap;
    a.iy -= ny * overlap;
    b.ix += nx * overlap;
    b.iy += ny * overlap;

    const rvx = b.vx - a.vx;
    const rvy = b.vy - a.vy;
    const velAlongNormal = rvx * nx + rvy * ny;

    if (velAlongNormal < 0) {
      const impulse = (-(1 + CONSTANTS.PUCK_RESTITUTION) * velAlongNormal) / 2;
      a.vx -= impulse * nx;
      a.vy -= impulse * ny;
      b.vx += impulse * nx;
      b.vy += impulse * ny;

      const now = Date.now();
      if (now - this.lastFxTime.puckPuck > 55) {
        this.lastFxTime.puckPuck = now;
        this.tickEvents.push({
          type: 'puckHit',
          x: (a.ix + b.ix) * 0.5,
          y: ((a.iy + b.iy) * 0.5) / CONSTANTS.ASPECT,
          intensity: clamp(Math.abs(velAlongNormal) / 3.2, 0.2, 1.0),
        });
      }
    }
  }

  _resolvePaddleCollision(playerNum, puck, maxPuckSpeed) {
    const paddle = this.paddles[playerNum];
    const puckR = this._getCurrentPuckRadius(puck);
    const paddleR = this._getCurrentPaddleRadius();
    let dx = puck.ix - paddle.ix;
    let dy = puck.iy - paddle.iy;
    let dist = Math.hypot(dx, dy);
    const minDist = puckR + paddleR;

    if (dist >= minDist) return;

    let nx;
    let ny;
    if (dist < 1e-6) {
      nx = 0;
      ny = playerNum === 1 ? -1 : 1;
      dist = 0;
    } else {
      nx = dx / dist;
      ny = dy / dist;
    }

    const pushOut = minDist - dist + 0.0008;
    puck.ix += nx * pushOut;
    puck.iy += ny * pushOut;

    const rvx = puck.vx - paddle.vx;
    const rvy = puck.vy - paddle.vy;
    const relNormal = rvx * nx + rvy * ny;

    if (relNormal < 0) {
      const impulse = -(1 + CONSTANTS.PADDLE_RESTITUTION) * relNormal;
      puck.vx += impulse * nx;
      puck.vy += impulse * ny;

      const tx = -ny;
      const ty = nx;
      const relTangent = rvx * tx + rvy * ty;
      puck.vx -= relTangent * 0.14 * tx;
      puck.vy -= relTangent * 0.14 * ty;

      const paddleSpeed = Math.hypot(paddle.vx, paddle.vy);
      if (paddleSpeed > 0.75) {
        const boost = Math.min(0.45, (paddleSpeed - 0.75) * 0.1);
        puck.vx += nx * boost;
        puck.vy += ny * boost;
      }

      const speed = Math.hypot(puck.vx, puck.vy);
      if (speed > maxPuckSpeed) {
        const s = maxPuckSpeed / speed;
        puck.vx *= s;
        puck.vy *= s;
      }

      puck.lastHitter = playerNum;
      const intensity = clamp(Math.abs(relNormal) / 3.2, 0.15, 1.0);
      this._queueHitEvent(playerNum, puck.ix, puck.iy / CONSTANTS.ASPECT, intensity);
    }
  }

  _resolveTableBounds(puck) {
    const r = this._getCurrentPuckRadius(puck);
    const e = CONSTANTS.WALL_RESTITUTION;
    const C = CONSTANTS.CORNER_RADIUS;

    if (puck.ix < r) {
      puck.ix = r;
      if (puck.vx < 0) {
        const intensity = clamp(Math.abs(puck.vx) / 3.0, 0.1, 1.0);
        puck.vx = -puck.vx * e;
        this._queueWallEvent(0, puck.iy / CONSTANTS.ASPECT, intensity, 'left');
      }
    } else if (puck.ix > CONSTANTS.WIDTH - r) {
      puck.ix = CONSTANTS.WIDTH - r;
      if (puck.vx > 0) {
        const intensity = clamp(Math.abs(puck.vx) / 3.0, 0.1, 1.0);
        puck.vx = -puck.vx * e;
        this._queueWallEvent(1, puck.iy / CONSTANTS.ASPECT, intensity, 'right');
      }
    }

    const inLeft = puck.ix < C;
    const inRight = puck.ix > CONSTANTS.WIDTH - C;
    const inTop = puck.iy < C;
    const inBottom = puck.iy > FULL_IY - C;
    if ((inLeft || inRight) && (inTop || inBottom)) {
      const cx = inLeft ? C : CONSTANTS.WIDTH - C;
      const cy = inTop ? C : FULL_IY - C;
      const dx = puck.ix - cx;
      const dy = puck.iy - cy;
      const dist = Math.hypot(dx, dy);
      const maxDist = Math.max(0.01, C - r);
      if (dist > maxDist && dist > 1e-6) {
        const nx = -dx / dist;
        const ny = -dy / dist;
        puck.ix = cx + (dx / dist) * maxDist;
        puck.iy = cy + (dy / dist) * maxDist;
        const vn = puck.vx * nx + puck.vy * ny;
        if (vn < 0) {
          const intensity = clamp(Math.abs(vn) / 3.0, 0.12, 1.0);
          puck.vx -= (1 + e) * vn * nx;
          puck.vy -= (1 + e) * vn * ny;
          this._queueWallEvent(puck.ix, puck.iy / CONSTANTS.ASPECT, intensity, 'corner');
        }
      }
    }

    const posts = [
      { x: GOAL_MIN_X, y: 0 },
      { x: GOAL_MAX_X, y: 0 },
      { x: GOAL_MIN_X, y: FULL_IY },
      { x: GOAL_MAX_X, y: FULL_IY },
    ];
    const postMinDist = r + CONSTANTS.POST_RADIUS;
    for (const post of posts) {
      const dx = puck.ix - post.x;
      const dy = puck.iy - post.y;
      const dist = Math.hypot(dx, dy);
      if (dist < postMinDist && dist > 1e-6) {
        const nx = dx / dist;
        const ny = dy / dist;
        puck.ix = post.x + nx * (postMinDist + 0.0005);
        puck.iy = post.y + ny * (postMinDist + 0.0005);
        const vn = puck.vx * nx + puck.vy * ny;
        if (vn < 0) {
          const intensity = clamp(Math.abs(vn) / 2.8, 0.2, 1.0);
          puck.vx -= (1 + e) * vn * nx;
          puck.vy -= (1 + e) * vn * ny;
          this._queueWallEvent(post.x, post.y / CONSTANTS.ASPECT, intensity, 'post');
        }
      }
    }

    const inGoalX = puck.ix > GOAL_MIN_X && puck.ix < GOAL_MAX_X;
    if (!inGoalX) {
      if (puck.iy < r) {
        puck.iy = r;
        if (puck.vy < 0) {
          const intensity = clamp(Math.abs(puck.vy) / 3.0, 0.1, 1.0);
          puck.vy = -puck.vy * e;
          this._queueWallEvent(puck.ix, 0, intensity, 'back');
        }
      } else if (puck.iy > FULL_IY - r) {
        puck.iy = FULL_IY - r;
        if (puck.vy > 0) {
          const intensity = clamp(Math.abs(puck.vy) / 3.0, 0.1, 1.0);
          puck.vy = -puck.vy * e;
          this._queueWallEvent(puck.ix, CONSTANTS.FULL_Y, intensity, 'back');
        }
      }
    } else if (puck.iy < 0 || puck.iy > FULL_IY) {
      if (puck.ix < GOAL_MIN_X + r) {
        puck.ix = GOAL_MIN_X + r;
        if (puck.vx < 0) puck.vx = -puck.vx * 0.5;
      } else if (puck.ix > GOAL_MAX_X - r) {
        puck.ix = GOAL_MAX_X - r;
        if (puck.vx > 0) puck.vx = -puck.vx * 0.5;
      }
    }
  }

  _queueHitEvent(playerNum, x, y, intensity) {
    const key = playerNum === 1 ? 'paddle1' : 'paddle2';
    const now = Date.now();
    if (now - this.lastFxTime[key] < 40) return;
    this.lastFxTime[key] = now;
    this.tickEvents.push({ type: 'hit', player: playerNum, x, y, intensity });
  }

  _queueWallEvent(x, y, intensity, side) {
    const now = Date.now();
    if (now - this.lastFxTime.wall < 40) return;
    this.lastFxTime.wall = now;
    this.tickEvents.push({ type: 'wall', x, y, intensity, side });
  }

  _queueSeamEvent(x, speed, direction) {
    const now = Date.now();
    if (now - this.lastFxTime.seam < 80) return;
    this.lastFxTime.seam = now;
    this.tickEvents.push({
      type: 'seam',
      x: clamp(x, 0, 1),
      intensity: clamp(speed / 3.5, 0.25, 1.0),
      direction,
    });
  }

  /**
   * Returns true if the match ended as a result of this goal.
   */
  _handleGoal(scorer, puck) {
    const concededBy = scorer === 1 ? 2 : 1;
    this.score[scorer] += 1;

    const goalX = clamp(puck.ix, GOAL_MIN_X, GOAL_MAX_X);
    const goalY = scorer === 1 ? 0 : CONSTANTS.FULL_Y;

    const activeCount = this.pucks.filter((p) => p.active && !p.fadingOut).length;
    const isMultiPuck = activeCount > 1;

    this.io.to(this.roomId).emit('game:goal', {
      scorer,
      concededBy,
      puckId: puck.id,
      continuous: isMultiPuck && !this.suddenDeath && this.score[scorer] < this.settings.targetScore,
      score: { ...this.score },
      x: goalX,
      y: goalY,
    });

    // Check match victory or sudden death
    if (this.suddenDeath || this.score[scorer] >= this.settings.targetScore) {
      puck.vx = 0;
      puck.vy = 0;
      this._finishMatch(scorer, this.suddenDeath ? 'suddenDeath' : 'score');
      return true;
    }

    // Continuous multi-puck respawn (Double mode & Express Double modifier)
    if (isMultiPuck) {
      puck.active = false;
      puck.vx = 0;
      puck.vy = 0;
      puck.respawnTimer = CONSTANTS.DOUBLE_RESPAWN_DELAY_SEC;
      puck.lastConcededBy = concededBy;
      return false;
    }

    // Standard single-puck goal pause (1.5s)
    this.phase = 'goal';
    puck.vx = 0;
    puck.vy = 0;
    puck.iy = scorer === 1 ? -this._getCurrentPuckRadius(puck) * 0.1 : FULL_IY + this._getCurrentPuckRadius(puck) * 0.1;

    this.io.to(this.roomId).emit('game:state', this.getSnapshot());

    this._clearPhaseTimer();
    this.phaseTimer = setTimeout(() => {
      if (this.phase !== 'goal') return;
      this._respawnPuck(puck, concededBy);
      puck.iy = concededBy === 1 ? HALF_IY + CONSTANTS.ASPECT * 0.3 : HALF_IY - CONSTANTS.ASPECT * 0.3;
      this.paddles[1] = this._createPaddle(1);
      this.paddles[2] = this._createPaddle(2);
      this.phase = 'playing';
      this.io.to(this.roomId).emit('game:phase', {
        phase: 'playing',
        score: { ...this.score },
        suddenDeath: this.suddenDeath,
      });
      this.io.to(this.roomId).emit('game:state', this.getSnapshot());
      this.phaseTimer = null;
    }, CONSTANTS.GOAL_RESET_DELAY_MS);

    return true;
  }

  _finishMatch(winner, reason = 'score') {
    this._clearPhaseTimer();
    this.phase = 'goal';
    this.io.to(this.roomId).emit('game:state', this.getSnapshot());
    this.phaseTimer = setTimeout(() => {
      this.phase = 'gameover';
      this.io.to(this.roomId).emit('game:over', {
        winner,
        reason,
        score: { ...this.score },
      });
      this.io.to(this.roomId).emit('game:phase', {
        phase: 'gameover',
        score: { ...this.score },
      });
      this.phaseTimer = null;
    }, 950);
  }

  getSnapshot() {
    const primary = this.pucks[0] || { ix: 0.5, iy: HALF_IY, vx: 0, vy: 0 };
    return {
      t: Date.now(),
      seq: this.tickCount,
      phase: this.phase,
      timeRemaining: this.settings.timerEnabled ? Number(this.timeRemaining.toFixed(2)) : null,
      suddenDeath: this.suddenDeath,
      puckScale: Number(this.puckScale.toFixed(3)),
      paddleScale: Number(this.paddleScale.toFixed(3)),
      modifier:
        this.settings.mode === 'crazy' && this.modifierState !== 'idle'
          ? {
              state: this.modifierState,
              id: this.activeModifier,
              remaining: Number(Math.max(0, this.modifierTimer).toFixed(2)),
              duration: this.modifierDuration,
              windDirection: this.windDirection,
            }
          : null,
      // Single puck mirror for convenience + full pucks array for multi-puck modes
      puck: {
        x: primary.ix,
        y: primary.iy / CONSTANTS.ASPECT,
        vx: primary.vx,
        vy: primary.vy / CONSTANTS.ASPECT,
      },
      pucks: this.pucks
        .filter((p) => p.active)
        .map((p) => ({
          id: p.id,
          x: p.ix,
          y: p.iy / CONSTANTS.ASPECT,
          vx: p.vx,
          vy: p.vy / CONSTANTS.ASPECT,
          variant: p.variant,
          fade: Number(p.fade.toFixed(2)),
          temp: p.temp,
        })),
      balloons:
        this.balloons.length > 0
          ? this.balloons.map((b) => ({
              id: b.id,
              ownerHalf: b.ownerHalf,
              x: b.ix,
              y: (b.iy / CONSTANTS.ASPECT) + Math.sin(b.phase) * 0.009,
              r: b.r,
              ttl: Number(b.ttl.toFixed(2)),
              maxTtl: b.maxTtl,
            }))
          : undefined,
      paddles: {
        1: {
          x: this.paddles[1].ix,
          y: this.paddles[1].iy / CONSTANTS.ASPECT,
          vx: this.paddles[1].vx,
          vy: this.paddles[1].vy / CONSTANTS.ASPECT,
        },
        2: {
          x: this.paddles[2].ix,
          y: this.paddles[2].iy / CONSTANTS.ASPECT,
          vx: this.paddles[2].vx,
          vy: this.paddles[2].vy / CONSTANTS.ASPECT,
        },
      },
      score: { ...this.score },
      events: this.tickEvents.length > 0 ? this.tickEvents.slice() : undefined,
    };
  }

  _clearPhaseTimer() {
    if (this.phaseTimer) {
      clearTimeout(this.phaseTimer);
      this.phaseTimer = null;
    }
  }

  _clearLoop() {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
  }

  _clearTimers() {
    this._clearPhaseTimer();
    this._clearLoop();
  }

  destroy() {
    this._clearTimers();
    this.phase = 'idle';
  }
}

AirHockeyGame.CONSTANTS = CONSTANTS;
AirHockeyGame.MODIFIER_LIST = MODIFIER_LIST;
module.exports = AirHockeyGame;
