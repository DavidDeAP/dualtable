'use strict';

const assert = require('assert');
const AirHockeyGame = require('../games/airHockey/server');
const RoomManager = require('../server/roomManager');

function createMockIO() {
  const events = [];
  const emitter = {
    emit(name, payload) {
      events.push({ name, payload });
    },
    volatile: {
      emit(name, payload) {
        events.push({ name, payload, volatile: true });
      },
    },
  };
  return {
    events,
    to() {
      return emitter;
    },
  };
}

function createGame(settings = { mode: 'normal', baseTarget: 5, timerEnabled: false }) {
  const io = createMockIO();
  const game = new AirHockeyGame({ code: 'TEST' }, io);
  game.startMatch(settings);
  game._clearTimers();
  game.phase = 'playing';
  return { game, io };
}

function runTests() {
  // 1. Settings calculation (Normal / Double / Timer auto-scaling)
  {
    const s1 = RoomManager.computeEffectiveSettings({ mode: 'normal', baseTarget: 3, timerEnabled: true });
    assert.strictEqual(s1.targetScore, 3);
    assert.strictEqual(s1.timerSeconds, 60);

    const s2 = RoomManager.computeEffectiveSettings({ mode: 'double', baseTarget: 5, timerEnabled: true });
    assert.strictEqual(s2.targetScore, 10);
    assert.strictEqual(s2.timerSeconds, 90);

    const s3 = RoomManager.computeEffectiveSettings({ mode: 'double', baseTarget: 7, timerEnabled: true });
    assert.strictEqual(s3.targetScore, 14);
    assert.strictEqual(s3.timerSeconds, 120);

    const s4 = RoomManager.computeEffectiveSettings({ mode: 'crazy', baseTarget: 7, timerEnabled: false });
    assert.strictEqual(s4.targetScore, 7);
    assert.strictEqual(s4.timerSeconds, 0);
  }
  console.log('✓ Settings & auto-timer calculations verified');

  // 2. Goal balance (46% goal mouth vs 15.6% paddle diameter)
  {
    const C = AirHockeyGame.CONSTANTS;
    assert.strictEqual(C.GOAL_WIDTH, 0.46);
    assert.ok(C.GOAL_WIDTH > C.PADDLE_RADIUS * 2 * 2.5, 'Goal should be well wider than a single paddle');
  }
  console.log('✓ Balanced 46% goal width verified');

  // 3. Coordinate mirror projection across seam Y = 1
  {
    const g2l = (p, gx, gy) => (p === 2 ? { x: 1 - gx, y: 1 - gy } : { x: gx, y: gy - 1 });
    assert.deepStrictEqual(g2l(1, 0.25, 1.0), { x: 0.25, y: 0 });
    assert.deepStrictEqual(g2l(2, 0.25, 1.0), { x: 0.75, y: 0 });
  }
  console.log('✓ Mirror coordinate projection verified');

  // 4. Side wall bounce & anti-tunneling
  {
    const { game } = createGame();
    const C = AirHockeyGame.CONSTANTS;
    game.puck.ix = 0.5;
    game.puck.iy = C.ASPECT;
    game.puck.vx = C.MAX_PUCK_SPEED;
    game.puck.vy = 0;
    let bouncedLeft = false;
    let bouncedRight = false;
    for (let i = 0; i < 30; i++) {
      game.step(1 / 60);
      assert.ok(game.puck.ix >= C.PUCK_RADIUS - 1e-4 && game.puck.ix <= 1 - C.PUCK_RADIUS + 1e-4);
      if (!bouncedLeft && game.puck.vx < 0) bouncedLeft = true;
      else if (bouncedLeft && game.puck.vx > 0) bouncedRight = true;
    }
    assert.ok(bouncedLeft && bouncedRight);
    game.destroy();
  }
  console.log('✓ Side wall bounce & anti-tunneling verified');

  // 5. Double Mode: 2 simultaneous pucks + elastic puck-puck collision + continuous goal respawn
  {
    const { game, io } = createGame({ mode: 'double', baseTarget: 3, timerEnabled: false });
    assert.strictEqual(game.pucks.length, 2);
    assert.strictEqual(game.settings.targetScore, 6);

    // Collide pucks head-on at center
    game.pucks[0].ix = 0.42;
    game.pucks[0].iy = AirHockeyGame.CONSTANTS.ASPECT;
    game.pucks[0].vx = 2.0;
    game.pucks[0].vy = 0;

    game.pucks[1].ix = 0.58;
    game.pucks[1].iy = AirHockeyGame.CONSTANTS.ASPECT;
    game.pucks[1].vx = -2.0;
    game.pucks[1].vy = 0;

    for (let i = 0; i < 8; i++) game.step(1 / 60);
    assert.ok(game.pucks[0].vx < 0 && game.pucks[1].vx > 0, 'Pucks should bounce elastically apart');
    assert.ok(
      Math.hypot(game.pucks[1].ix - game.pucks[0].ix, game.pucks[1].iy - game.pucks[0].iy) >=
        AirHockeyGame.CONSTANTS.PUCK_RADIUS * 2 - 1e-3,
      'Pucks must not stick or overlap'
    );

    // Score with puck 0 while puck 1 stays active continuously!
    game.pucks[0].ix = 0.5;
    game.pucks[0].iy = 0.08;
    game.pucks[0].vx = 0;
    game.pucks[0].vy = -3.0;
    game.pucks[1].ix = 0.3;
    game.pucks[1].iy = AirHockeyGame.CONSTANTS.ASPECT * 1.2;
    for (let i = 0; i < 8; i++) game.step(1 / 60);

    const goalEv = io.events.find((e) => e.name === 'game:goal');
    assert.ok(goalEv && goalEv.payload.continuous === true, 'Double mode goal must be continuous');
    assert.strictEqual(game.phase, 'playing', 'Match must keep running while second puck is in play');
    assert.strictEqual(game.pucks[0].active, false);
    assert.strictEqual(game.pucks[1].active, true);

    // Advance 1.1s so scored puck respawns cleanly
    for (let i = 0; i < 70; i++) game.step(1 / 60);
    assert.strictEqual(game.pucks[0].active, true, 'Scored puck should respawn after ~1s');
    game.destroy();
  }
  console.log('✓ Double Mode elastic puck-puck collision & continuous respawn verified');

  // 6. Optional Timer & Sudden Death
  {
    const { game, io } = createGame({ mode: 'normal', baseTarget: 3, timerEnabled: true });
    assert.strictEqual(game.timeRemaining, 60);
    game.score = { 1: 2, 2: 2 };
    game.timeRemaining = 0.05;
    for (let i = 0; i < 8; i++) game.step(1 / 60);
    assert.strictEqual(game.suddenDeath, true, 'Tied match at 0:00 must enter Sudden Death');
    assert.ok(io.events.find((e) => e.name === 'game:suddenDeath'));

    // Next goal ends Sudden Death immediately
    game.puck.ix = 0.5;
    game.puck.iy = 0.06;
    game.puck.vx = 0;
    game.puck.vy = -3.0;
    for (let i = 0; i < 8; i++) game.step(1 / 60);
    assert.strictEqual(game.score[1], 3);
    assert.strictEqual(game.phase, 'goal');
    game.destroy();
  }
  console.log('✓ Timer expiration & Sudden Death verified');

  // 7. Crazy Mode: Progressive Shrink Puck, Balloons scoring, Express Double lifecycle, Wind
  {
    const { game, io } = createGame({ mode: 'crazy', baseTarget: 5, timerEnabled: false });

    // Force Shrink Puck activation
    game.activeModifier = 'shrinkPuck';
    game.modifierState = 'active';
    game.modifierDuration = 9.5;
    game.modifierTimer = 9.5;
    const startScale = game.puckScale;
    for (let i = 0; i < 90; i++) game.step(1 / 60); // 1.5s elapsed
    assert.ok(game.puckScale < startScale && game.puckScale > 0.5, `Shrink should be smooth/progressive, got ${game.puckScale}`);
    for (let i = 0; i < 240; i++) game.step(1 / 60); // Reach min scale
    assert.ok(game.puckScale <= 0.48, `Expected near min scale 0.45, got ${game.puckScale}`);

    // Force Balloons activation & pop rival balloon (+1)
    game.activeModifier = 'balloons';
    game.modifierDuration = 9.0;
    game._activateChosenModifier();
    assert.strictEqual(game.balloons.length, 6);
    const rivalBalloon = game.balloons.find((b) => b.ownerHalf === 2);
    game.puck.ix = rivalBalloon.ix;
    game.puck.iy = rivalBalloon.iy;
    game.step(1 / 60);
    assert.strictEqual(game.score[1], 1, 'Hitting balloon in P2 half must award +1 to P1');
    assert.ok(io.events.find((e) => e.name === 'game:balloonPop'));

    // Express Double adds temp second puck and fades it out at end
    game.activeModifier = 'expressDouble';
    game._activateChosenModifier();
    assert.strictEqual(game.pucks.length, 2);
    assert.strictEqual(game.pucks[1].temp, true);
    game._endActiveModifier();
    assert.strictEqual(game.pucks[1].fadingOut, true);
    game.destroy();
  }
  console.log('✓ Crazy Mode progressive shrink, balloons & express double verified');

  console.log('\nAll DualTable v2 tests passed!\n');
}

runTests();
