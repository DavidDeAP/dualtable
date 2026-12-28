'use strict';

const assert = require('assert');
const AirHockeyGame = require('../games/airHockey/server');

// Lightweight mock Socket.io emitter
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

function createGame() {
  const io = createMockIO();
  const game = new AirHockeyGame({ code: 'TEST' }, io);
  game.phase = 'playing';
  return { game, io };
}

function runTests() {
  // 1. Coordinate projection contract (exact mirror across seam Y = 1)
  const g2l = (p, gx, gy) => (p === 2 ? { x: 1 - gx, y: 1 - gy } : { x: gx, y: gy - 1 });
  const seamP1 = g2l(1, 0.25, 1.0);
  const seamP2 = g2l(2, 0.25, 1.0);
  assert.strictEqual(seamP1.x, 0.25);
  assert.strictEqual(seamP1.y, 0);
  assert.strictEqual(seamP2.x, 0.75); // 1 - 0.25 mirrored for rotated phone
  assert.strictEqual(seamP2.y, 0);

  const goalP1 = g2l(1, 0.5, 2.0);
  const goalP2 = g2l(2, 0.5, 0.0);
  assert.strictEqual(goalP1.y, 1.0);
  assert.strictEqual(goalP2.y, 1.0);
  console.log('✓ Mirror coordinate projection verified');

  // 2. Seam crossing triggers seam event
  {
    const { game } = createGame();
    const C = AirHockeyGame.CONSTANTS;
    game.puck.ix = 0.42;
    game.puck.iy = C.ASPECT + 0.04;
    game.puck.vx = 0;
    game.puck.vy = -2.2;
    for (let i = 0; i < 6; i++) game.step(1 / 60);
    const seamEvents = game.tickEvents.filter((e) => e.type === 'seam');
    assert.ok(seamEvents.length >= 1, 'Expected at least one seam crossing event');
    assert.strictEqual(seamEvents[0].direction, 'toP2');
    assert.ok(game.puck.iy < C.ASPECT, 'Puck should have crossed into Player 2 half');
    game.destroy();
  }
  console.log('✓ Seam crossing event & direction verified');

  // 3. Anti-tunneling at extreme speed against side walls (multiple bounces)
  {
    const { game } = createGame();
    const C = AirHockeyGame.CONSTANTS;
    game.puck.ix = 0.5;
    game.puck.iy = C.ASPECT;
    game.puck.vx = C.MAX_PUCK_SPEED;
    game.puck.vy = 0;
    let bouncedLeftOnce = false;
    let bouncedRightAgain = false;
    for (let i = 0; i < 30; i++) {
      game.step(1 / 60);
      assert.ok(
        game.puck.ix >= C.PUCK_RADIUS - 1e-4 && game.puck.ix <= 1 - C.PUCK_RADIUS + 1e-4,
        `Puck escaped side wall at x=${game.puck.ix}`
      );
      if (!bouncedLeftOnce && game.puck.vx < 0) bouncedLeftOnce = true;
      else if (bouncedLeftOnce && game.puck.vx > 0) bouncedRightAgain = true;
    }
    assert.ok(bouncedLeftOnce, 'Puck should have bounced back left off the right wall');
    assert.ok(bouncedRightAgain, 'Puck should have bounced back right off the left wall');
    game.destroy();
  }
  console.log('✓ Side wall bounce & anti-tunneling verified');

  // 4. Rounded corner deflection keeps puck inside board
  {
    const { game } = createGame();
    const C = AirHockeyGame.CONSTANTS;
    game.puck.ix = 0.14;
    game.puck.iy = 0.14;
    game.puck.vx = -2.4;
    game.puck.vy = -2.4;
    let deflected = false;
    for (let i = 0; i < 6; i++) {
      game.step(1 / 60);
      assert.ok(game.puck.ix >= C.PUCK_RADIUS - 1e-3 && game.puck.iy >= C.PUCK_RADIUS - 1e-3);
      if (game.puck.vx > 0 && game.puck.vy > 0) deflected = true;
    }
    assert.ok(deflected, 'Puck should deflect cleanly out of rounded corner');
    game.destroy();
  }
  console.log('✓ Rounded corner deflection verified');

  // 5. Anti-tunneling paddle smash transfers velocity & prevents overlap
  {
    const { game } = createGame();
    const C = AirHockeyGame.CONSTANTS;
    game.puck.ix = 0.5;
    game.puck.iy = C.ASPECT * 1.4;
    game.puck.vx = 0;
    game.puck.vy = 0;
    game.paddles[1].ix = 0.5;
    game.paddles[1].iy = C.ASPECT * 1.62;
    game.handlePaddleInput(1, { x: 0.5, y: 1.2 });

    let maxUpSpeed = 0;
    for (let i = 0; i < 15; i++) {
      game.step(1 / 60);
      if (-game.puck.vy > maxUpSpeed) maxUpSpeed = -game.puck.vy;
    }
    assert.ok(maxUpSpeed > 1.5, `Expected strong upward impulse from paddle smash, got ${maxUpSpeed}`);
    game.destroy();
  }
  console.log('✓ Paddle velocity transfer & smash verified');

  // 6. Paddle half-court clamping
  {
    const { game } = createGame();
    game.handlePaddleInput(1, { x: 0.5, y: 0.1 }); // Attempts to cross into P2 half
    game.handlePaddleInput(2, { x: 0.5, y: 1.9 }); // Attempts to cross into P1 half
    for (let i = 0; i < 40; i++) game.step(1 / 60);
    const snap = game.getSnapshot();
    assert.ok(snap.paddles[1].y > 1.0, `P1 paddle crossed seam: ${snap.paddles[1].y}`);
    assert.ok(snap.paddles[2].y < 1.0, `P2 paddle crossed seam: ${snap.paddles[2].y}`);
    game.destroy();
  }
  console.log('✓ Half-court paddle clamping verified');

  // 7. Goal detection (P1 scores into P2 goal at Y=0; P2 scores into P1 goal at Y=2)
  {
    const { game, io } = createGame();
    game.puck.ix = 0.5;
    game.puck.iy = 0.08;
    game.puck.vx = 0;
    game.puck.vy = -3.0;
    for (let i = 0; i < 10; i++) game.step(1 / 60);
    const goalEv = io.events.find((e) => e.name === 'game:goal');
    assert.ok(goalEv, 'Expected game:goal event for P1');
    assert.strictEqual(goalEv.payload.scorer, 1);
    assert.strictEqual(game.score[1], 1);
    game.destroy();
  }
  {
    const { game, io } = createGame();
    const C = AirHockeyGame.CONSTANTS;
    game.puck.ix = 0.5;
    game.puck.iy = C.FULL_Y * C.ASPECT - 0.08;
    game.puck.vx = 0;
    game.puck.vy = 3.0;
    for (let i = 0; i < 10; i++) game.step(1 / 60);
    const goalEv = io.events.find((e) => e.name === 'game:goal');
    assert.ok(goalEv, 'Expected game:goal event for P2');
    assert.strictEqual(goalEv.payload.scorer, 2);
    assert.strictEqual(game.score[2], 1);
    game.destroy();
  }
  console.log('✓ Goal scoring (both ends) verified');

  // 8. Solid corner back wall bounces instead of scoring outside goal mouth
  {
    const { game, io } = createGame();
    game.puck.ix = 0.2;
    game.puck.iy = 0.1;
    game.puck.vx = 0;
    game.puck.vy = -2.5;
    for (let i = 0; i < 8; i++) game.step(1 / 60);
    assert.ok(!io.events.find((e) => e.name === 'game:goal'), 'Should not score outside goal mouth');
    assert.ok(game.puck.vy > 0, 'Puck should rebound off solid back wall');
    game.destroy();
  }
  console.log('✓ Back wall deflection outside goal verified');

  // 9. Match win condition at 7 points
  {
    const { game, io } = createGame();
    game.score[1] = 6;
    game.puck.ix = 0.5;
    game.puck.iy = 0.06;
    game.puck.vx = 0;
    game.puck.vy = -3.0;
    for (let i = 0; i < 6; i++) game.step(1 / 60);
    assert.strictEqual(game.score[1], 7);
    assert.strictEqual(game.phase, 'goal');
    assert.ok(io.events.find((e) => e.name === 'game:goal'));
    game.destroy();
  }
  console.log('✓ Win score (7) threshold verified');

  console.log('\nAll Air Hockey physics & coordinate tests passed!\n');
}

runTests();
