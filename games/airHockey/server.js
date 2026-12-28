'use strict';

/**
 * DualTable - Air Hockey (Server-Authoritative 60 Hz Simulation)
 *
 * Coordinate contract (normalized):
 *   X in [0, 1]  -> board width
 *   Y in [0, 2]  -> full combined board length (Y = 1 is the physical top-edge seam)
 *     Player 1 (Host, bottom phone): Y in [1, 2], goal at Y = 2
 *     Player 2 (Guest, top phone rotated 180°): Y in [0, 1], goal at Y = 0
 *
 * Internal physics uses isotropic units (ix = x, iy = y * ASPECT) so circles,
 * corner arcs, velocities, and bounce angles stay physically exact without stretching.
 */

const CONSTANTS = Object.freeze({
  TICK_RATE: 60,
  ASPECT: 1.6, // Each phone half is width 1.0 x height 1.6 (full board 1.0 x 3.2)
  WIDTH: 1.0,
  FULL_Y: 2.0,
  HALF_Y: 1.0,
  PUCK_RADIUS: 0.055,
  PADDLE_RADIUS: 0.088,
  GOAL_WIDTH: 0.35,
  POST_RADIUS: 0.015,
  CORNER_RADIUS: 0.115,
  WIN_SCORE: 7,
  COUNTDOWN_SECONDS: 3,
  GOAL_RESET_DELAY_MS: 1500,
  FRICTION_PER_SEC: 0.72,
  WALL_RESTITUTION: 0.88,
  PADDLE_RESTITUTION: 0.82,
  MAX_PUCK_SPEED: 4.6,
  MAX_PADDLE_SPEED: 5.8,
  BASE_SUBSTEPS: 8,
  MAX_SUBSTEPS: 24,
  STUCK_SPEED_THRESHOLD: 0.05,
  STUCK_TIME_LIMIT_SEC: 1.35,
});

const FULL_IY = CONSTANTS.FULL_Y * CONSTANTS.ASPECT;
const HALF_IY = CONSTANTS.HALF_Y * CONSTANTS.ASPECT;
const GOAL_MIN_X = (CONSTANTS.WIDTH - CONSTANTS.GOAL_WIDTH) / 2; // 0.325
const GOAL_MAX_X = GOAL_MIN_X + CONSTANTS.GOAL_WIDTH; // 0.675

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

class AirHockeyGame {
  constructor(room, io) {
    this.room = room;
    this.io = io;
    this.roomId = room.code;
    this.phase = 'idle'; // 'idle' | 'countdown' | 'playing' | 'goal' | 'gameover'
    this.tickCount = 0;
    this.loopTimer = null;
    this.phaseTimer = null;
    this.countdownRemaining = 0;
    this.lastScorer = null;
    this.lastHitter = 0;
    this.stuckTimer = 0;
    this.tickEvents = [];
    this.lastFxTime = {
      wall: 0,
      seam: 0,
      paddle1: 0,
      paddle2: 0,
    };

    this.score = { 1: 0, 2: 0 };
    this.rematchReady = new Set();

    // Positions stored in isotropic space (ix in [0,1], iy in [0, FULL_IY])
    this.puck = {
      ix: 0.5,
      iy: HALF_IY,
      vx: 0,
      vy: 0,
    };

    this.paddles = {
      1: this._createPaddle(1),
      2: this._createPaddle(2),
    };
  }

  _createPaddle(playerNum) {
    const iy = playerNum === 1 ? HALF_IY + CONSTANTS.ASPECT * 0.72 : HALF_IY - CONSTANTS.ASPECT * 0.72;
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
      winScore: CONSTANTS.WIN_SCORE,
    };
  }

  startMatch() {
    this._clearTimers();
    this.score = { 1: 0, 2: 0 };
    this.lastScorer = null;
    this.lastHitter = 0;
    this.stuckTimer = 0;
    this.rematchReady.clear();
    this.paddles[1] = this._createPaddle(1);
    this.paddles[2] = this._createPaddle(2);
    this._placePuckForServe(0); // Center start on initial kickoff

    this.phase = 'countdown';
    this.countdownRemaining = CONSTANTS.COUNTDOWN_SECONDS;
    this._emitGameInit();
    this._startCountdown();
    this._startLoop();
  }

  _emitGameInit() {
    this.io.to(this.roomId).emit('game:init', {
      gameId: 'airHockey',
      config: AirHockeyGame.getPublicConfig(),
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
        this.phaseTimer = setTimeout(emitTick, 900);
      } else {
        this.phase = 'playing';
        this.stuckTimer = 0;
        // Give a gentle initial drift toward the side that conceded or random on kickoff
        this.io.to(this.roomId).emit('game:phase', { phase: 'playing', score: { ...this.score } });
        this.phaseTimer = null;
      }
    };

    emitTick();
  }

  _placePuckForServe(concededBy) {
    this.puck.ix = 0.5;
    this.puck.vx = 0;
    this.puck.vy = 0;
    this.stuckTimer = 0;
    if (concededBy === 1) {
      // Serve clearly inside Player 1's half (away from physical bezel gap)
      this.puck.iy = HALF_IY + CONSTANTS.ASPECT * 0.3;
    } else if (concededBy === 2) {
      // Serve clearly inside Player 2's half
      this.puck.iy = HALF_IY - CONSTANTS.ASPECT * 0.3;
    } else {
      // Initial kickoff: dead center on the seam, gentle random nudge when play begins?
      // Place slightly inside a random half so both players immediately see the glowing puck clearly
      const firstHalf = Math.random() < 0.5 ? 1 : -1;
      this.puck.iy = HALF_IY + firstHalf * CONSTANTS.ASPECT * 0.22;
    }
  }

  handlePaddleInput(playerNum, payload) {
    if (playerNum !== 1 && playerNum !== 2) return;
    if (!payload || typeof payload.x !== 'number' || typeof payload.y !== 'number') return;
    if (!Number.isFinite(payload.x) || !Number.isFinite(payload.y)) return;

    // Input comes in normalized global coordinates (X in [0,1], Y in [0,2])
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
      this.startMatch();
    }
    return { allReady, readyPlayers };
  }

  _clampPaddleGlobal(playerNum, gx, gy) {
    const r = CONSTANTS.PADDLE_RADIUS;
    const ry = r / CONSTANTS.ASPECT;
    const x = clamp(gx, r, CONSTANTS.WIDTH - r);
    const minY = playerNum === 1 ? CONSTANTS.HALF_Y + ry : ry;
    const maxY = playerNum === 1 ? CONSTANTS.FULL_Y - ry : CONSTANTS.HALF_Y - ry;
    const y = clamp(gy, minY, maxY);
    return { x, y };
  }

  _clampPaddleIsotropic(playerNum, paddle) {
    const r = CONSTANTS.PADDLE_RADIUS;
    paddle.ix = clamp(paddle.ix, r, CONSTANTS.WIDTH - r);
    const minIy = playerNum === 1 ? HALF_IY + r : r;
    const maxIy = playerNum === 1 ? FULL_IY - r : HALF_IY - r;
    paddle.iy = clamp(paddle.iy, minIy, maxIy);
  }

  _startLoop() {
    this._clearLoop();
    const intervalMs = 1000 / CONSTANTS.TICK_RATE;
    let lastTime = process.hrtime.bigint();
    let accumulator = 0;
    const fixedDt = 1 / CONSTANTS.TICK_RATE;

    this.loopTimer = setInterval(() => {
      const now = process.hrtime.bigint();
      let frameDt = Number(now - lastTime) / 1e9;
      lastTime = now;
      if (frameDt > 0.1) frameDt = 0.1; // Avoid spiral of death on server stall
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
    }, Math.max(4, Math.floor(intervalMs / 2)));
  }

  /**
   * Advances simulation by fixed dt (exposed for deterministic unit testing).
   */
  step(dt = 1 / CONSTANTS.TICK_RATE) {
    this.tickCount += 1;

    // Update paddle velocities & positions even during countdown/goal so players feel responsive
    this._preparePaddleVelocities(dt);

    if (this.phase !== 'playing') {
      // Allow players to move paddles freely in their half during countdown/goal/gameover
      for (const pNum of [1, 2]) {
        const p = this.paddles[pNum];
        p.ix += p.vx * dt;
        p.iy += p.vy * dt;
        this._clampPaddleIsotropic(pNum, p);
      }
      return;
    }

    // Dynamic sub-stepping to prevent tunneling at high puck or paddle speeds
    const puckSpeed = Math.hypot(this.puck.vx, this.puck.vy);
    const p1Speed = Math.hypot(this.paddles[1].vx, this.paddles[1].vy);
    const p2Speed = Math.hypot(this.paddles[2].vx, this.paddles[2].vy);
    const maxSpeed = Math.max(puckSpeed, p1Speed, p2Speed);
    const maxDisp = maxSpeed * dt;
    const substeps = clamp(
      Math.ceil(maxDisp / (CONSTANTS.PUCK_RADIUS * 0.25)),
      CONSTANTS.BASE_SUBSTEPS,
      CONSTANTS.MAX_SUBSTEPS
    );
    const subDt = dt / substeps;

    let scoredBy = 0;
    const prevTickIy = this.puck.iy;

    for (let s = 0; s < substeps; s++) {
      // 1. Move paddles incrementally
      for (const pNum of [1, 2]) {
        const p = this.paddles[pNum];
        p.ix += p.vx * subDt;
        p.iy += p.vy * subDt;
        this._clampPaddleIsotropic(pNum, p);
      }

      // 2. Move puck
      const prevIy = this.puck.iy;
      this.puck.ix += this.puck.vx * subDt;
      this.puck.iy += this.puck.vy * subDt;

      // 3. Paddle collisions
      this._resolvePaddleCollision(1);
      this._resolvePaddleCollision(2);

      // 4. Walls, rounded corners, and goal posts
      this._resolveTableBounds();

      // 5. Seam crossing detection (global Y = 1.0 => isotropic HALF_IY)
      if ((prevIy < HALF_IY && this.puck.iy >= HALF_IY) || (prevIy > HALF_IY && this.puck.iy <= HALF_IY)) {
        const direction = this.puck.iy >= HALF_IY ? 'toP1' : 'toP2';
        this._queueSeamEvent(this.puck.ix, Math.hypot(this.puck.vx, this.puck.vy), direction);
      }

      // 6. Goal detection
      if (this.puck.ix > GOAL_MIN_X && this.puck.ix < GOAL_MAX_X) {
        if (this.puck.iy < -CONSTANTS.PUCK_RADIUS * 0.25) {
          scoredBy = 1; // Entered Player 2's goal (Y = 0)
          break;
        }
        if (this.puck.iy > FULL_IY + CONSTANTS.PUCK_RADIUS * 0.25) {
          scoredBy = 2; // Entered Player 1's goal (Y = 2)
          break;
        }
      }
    }

    // Also guard against exact seam landing edge case when crossing across the whole tick
    if (
      scoredBy === 0 &&
      ((prevTickIy < HALF_IY && this.puck.iy > HALF_IY) || (prevTickIy > HALF_IY && this.puck.iy < HALF_IY))
    ) {
      this._queueSeamEvent(
        this.puck.ix,
        Math.hypot(this.puck.vx, this.puck.vy),
        this.puck.iy > HALF_IY ? 'toP1' : 'toP2'
      );
    }

    // Apply smooth table friction
    const damping = Math.pow(CONSTANTS.FRICTION_PER_SEC, dt);
    this.puck.vx *= damping;
    this.puck.vy *= damping;

    // Clamp max puck velocity
    const curSpeed = Math.hypot(this.puck.vx, this.puck.vy);
    if (curSpeed > CONSTANTS.MAX_PUCK_SPEED) {
      const scale = CONSTANTS.MAX_PUCK_SPEED / curSpeed;
      this.puck.vx *= scale;
      this.puck.vy *= scale;
    } else if (curSpeed < 0.008) {
      this.puck.vx = 0;
      this.puck.vy = 0;
    }

    // Anti-stuck safeguard (if puck stalls near seam or corner where players struggle to reach)
    if (curSpeed < CONSTANTS.STUCK_SPEED_THRESHOLD && scoredBy === 0) {
      const nearSeam = Math.abs(this.puck.iy - HALF_IY) < CONSTANTS.PADDLE_RADIUS * 0.7;
      const nearCorner =
        (this.puck.ix < CONSTANTS.CORNER_RADIUS * 1.15 || this.puck.ix > 1 - CONSTANTS.CORNER_RADIUS * 1.15) &&
        (this.puck.iy < CONSTANTS.CORNER_RADIUS * 1.2 || this.puck.iy > FULL_IY - CONSTANTS.CORNER_RADIUS * 1.2);
      if (nearSeam || nearCorner) {
        this.stuckTimer += dt;
        if (this.stuckTimer >= CONSTANTS.STUCK_TIME_LIMIT_SEC) {
          this.stuckTimer = 0;
          const pushDirX = this.puck.ix < 0.5 ? 1 : -1;
          const pushDirY = nearSeam
            ? this.lastHitter === 1
              ? -1
              : this.lastHitter === 2
              ? 1
              : Math.random() < 0.5
              ? 1
              : -1
            : this.puck.iy < HALF_IY
            ? 1
            : -1;
          this.puck.vx += pushDirX * (nearCorner ? 0.45 : (Math.random() - 0.5) * 0.3);
          this.puck.vy += pushDirY * 0.55;
        }
      } else {
        this.stuckTimer = 0;
      }
    } else {
      this.stuckTimer = 0;
    }

    if (scoredBy !== 0) {
      this._handleGoal(scoredBy);
    }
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
      // Blend briefly to smooth network jitter while preserving snappy flick momentum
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

  _resolvePaddleCollision(playerNum) {
    const paddle = this.paddles[playerNum];
    const puck = this.puck;
    let dx = puck.ix - paddle.ix;
    let dy = puck.iy - paddle.iy;
    let dist = Math.hypot(dx, dy);
    const minDist = CONSTANTS.PUCK_RADIUS + CONSTANTS.PADDLE_RADIUS;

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

    // Separate overlap cleanly so puck never gets stuck inside paddle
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

      // Transfer slight tangential slice from moving paddle
      const tx = -ny;
      const ty = nx;
      const relTangent = rvx * tx + rvy * ty;
      puck.vx -= relTangent * 0.14 * tx;
      puck.vy -= relTangent * 0.14 * ty;

      // Extra arcade punch on hard active swings
      const paddleSpeed = Math.hypot(paddle.vx, paddle.vy);
      if (paddleSpeed > 0.75) {
        const boost = Math.min(0.45, (paddleSpeed - 0.75) * 0.1);
        puck.vx += nx * boost;
        puck.vy += ny * boost;
      }

      const speed = Math.hypot(puck.vx, puck.vy);
      if (speed > CONSTANTS.MAX_PUCK_SPEED) {
        const s = CONSTANTS.MAX_PUCK_SPEED / speed;
        puck.vx *= s;
        puck.vy *= s;
      }

      this.lastHitter = playerNum;
      const intensity = clamp(Math.abs(relNormal) / 3.2, 0.15, 1.0);
      this._queueHitEvent(playerNum, puck.ix, puck.iy / CONSTANTS.ASPECT, intensity);
    }
  }

  _resolveTableBounds() {
    const puck = this.puck;
    const r = CONSTANTS.PUCK_RADIUS;
    const e = CONSTANTS.WALL_RESTITUTION;
    const C = CONSTANTS.CORNER_RADIUS;

    // 1. Left & right side walls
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

    // 2. Rounded table corners so puck never gets stuck at 90 degrees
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
      const maxDist = C - r;
      if (dist > maxDist && dist > 1e-6) {
        const nx = -dx / dist; // Inward normal pointing toward corner arc center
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

    // 3. Goal posts (4 rounded bumpers at the edges of both goal mouths)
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

    // 4. Flat back walls outside the goal openings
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
    } else {
      // Keep puck laterally inside the goal pocket once past the goal line
      if (puck.iy < 0 || puck.iy > FULL_IY) {
        if (puck.ix < GOAL_MIN_X + r) {
          puck.ix = GOAL_MIN_X + r;
          if (puck.vx < 0) puck.vx = -puck.vx * 0.5;
        } else if (puck.ix > GOAL_MAX_X - r) {
          puck.ix = GOAL_MAX_X - r;
          if (puck.vx > 0) puck.vx = -puck.vx * 0.5;
        }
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

  _handleGoal(scorer) {
    const concededBy = scorer === 1 ? 2 : 1;
    this.score[scorer] += 1;
    this.lastScorer = scorer;
    this.phase = 'goal';

    const goalX = clamp(this.puck.ix, GOAL_MIN_X, GOAL_MAX_X);
    const goalY = scorer === 1 ? 0 : CONSTANTS.FULL_Y;

    // Freeze puck nicely inside goal pocket during celebration
    this.puck.vx = 0;
    this.puck.vy = 0;
    this.puck.iy = scorer === 1 ? -CONSTANTS.PUCK_RADIUS * 0.1 : FULL_IY + CONSTANTS.PUCK_RADIUS * 0.1;

    this.io.to(this.roomId).emit('game:goal', {
      scorer,
      concededBy,
      score: { ...this.score },
      x: goalX,
      y: goalY,
    });

    this.io.to(this.roomId).emit('game:state', this.getSnapshot());

    if (this.score[scorer] >= CONSTANTS.WIN_SCORE) {
      this.phaseTimer = setTimeout(() => {
        this.phase = 'gameover';
        this.io.to(this.roomId).emit('game:over', {
          winner: scorer,
          score: { ...this.score },
        });
        this.io.to(this.roomId).emit('game:phase', { phase: 'gameover', score: { ...this.score } });
        this.phaseTimer = null;
      }, 1100);
      return;
    }

    // Reset puck after 1.5s and resume play immediately
    this.phaseTimer = setTimeout(() => {
      if (this.phase !== 'goal') return;
      this._placePuckForServe(concededBy);
      this.paddles[1] = this._createPaddle(1);
      this.paddles[2] = this._createPaddle(2);
      this.phase = 'playing';
      this.io.to(this.roomId).emit('game:phase', { phase: 'playing', score: { ...this.score } });
      this.io.to(this.roomId).emit('game:state', this.getSnapshot());
      this.phaseTimer = null;
    }, CONSTANTS.GOAL_RESET_DELAY_MS);
  }

  getSnapshot() {
    return {
      t: Date.now(),
      seq: this.tickCount,
      phase: this.phase,
      puck: {
        x: this.puck.ix,
        y: this.puck.iy / CONSTANTS.ASPECT,
        vx: this.puck.vx,
        vy: this.puck.vy / CONSTANTS.ASPECT,
      },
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
module.exports = AirHockeyGame;
