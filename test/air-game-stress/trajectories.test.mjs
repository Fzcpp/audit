import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTrajectory,
  sliceTimeline,
  mulberry32,
  STRESS_GAME_IDS,
  VIEWPORT,
} from '../../tools/air-game-stress/trajectories.mjs';

test('buildTrajectory is deterministic per seed and differs across seeds', () => {
  for (const gameId of STRESS_GAME_IDS) {
    const a = JSON.stringify(buildTrajectory(gameId, { seed: 42, durationMs: 4000 }));
    const b = JSON.stringify(buildTrajectory(gameId, { seed: 42, durationMs: 4000 }));
    assert.equal(a, b, `${gameId}: same seed must be byte-identical`);
    const c = JSON.stringify(buildTrajectory(gameId, { seed: 43, durationMs: 4000 }));
    assert.notEqual(a, c, `${gameId}: different seed must differ`);
  }
});

test('buildTrajectory events are atMs-ascending, inside window, frozen, well-formed', () => {
  for (const gameId of STRESS_GAME_IDS) {
    const events = buildTrajectory(gameId, { seed: 7, durationMs: 5000 });
    assert.ok(events.length > 0, `${gameId}: must produce events`);
    assert.ok(Object.isFrozen(events), `${gameId}: array must be frozen`);
    let prev = -Infinity;
    for (const ev of events) {
      assert.ok(Object.isFrozen(ev), `${gameId}: event must be frozen`);
      assert.equal(typeof ev.atMs, 'number');
      assert.ok(ev.atMs >= 0 && ev.atMs < 5000, `${gameId}: atMs within [0, durationMs)`);
      assert.ok(ev.atMs >= prev, `${gameId}: atMs must be non-decreasing`);
      prev = ev.atMs;
      if (ev.kind === 'key') {
        assert.equal(typeof ev.key, 'string');
        assert.equal(typeof ev.code, 'string');
        assert.equal(typeof ev.keyCode, 'number');
      } else if (ev.kind === 'mouseClick') {
        assert.equal(typeof ev.x, 'number');
        assert.equal(typeof ev.y, 'number');
        assert.equal(ev.button, 'left');
      } else if (ev.kind === 'mouseMove') {
        assert.equal(typeof ev.x, 'number');
        assert.equal(typeof ev.y, 'number');
      } else {
        assert.fail(`${gameId}: unexpected event kind ${ev.kind}`);
      }
    }
  }
});

test('game-specific cadence and shapes match the mission spec', () => {
  // metro-dash: one key action every 220ms
  const metro = buildTrajectory('metro-dash', { seed: 1, durationMs: 2200 });
  assert.equal(metro.length, 10);
  assert.deepEqual(metro.map((e) => e.atMs), [0, 220, 440, 660, 880, 1100, 1320, 1540, 1760, 1980]);
  assert.ok(metro.every((e) => e.kind === 'key'));
  const pool = new Set(metro.map((e) => e.code));
  for (const code of pool) {
    assert.ok(['KeyA', 'ArrowLeft', 'KeyD', 'ArrowRight', 'Space', 'KeyW', 'KeyS', 'ArrowDown'].includes(code));
  }

  // clash-royale: every 1.6s a digit key then a click inside own half
  const clash = buildTrajectory('clash-royale', { seed: 5, durationMs: 5200 });
  const keys = clash.filter((e) => e.kind === 'key');
  const clicks = clash.filter((e) => e.kind === 'mouseClick');
  assert.equal(keys.length, 4);
  assert.equal(clicks.length, 4);
  for (const k of keys) assert.ok(['Digit1', 'Digit2', 'Digit3', 'Digit4'].includes(k.code));
  for (const c of clicks) {
    assert.ok(c.x >= Math.round(VIEWPORT.width * 0.22) - 1 && c.x <= Math.round(VIEWPORT.width * 0.78) + 1);
    assert.ok(c.y >= Math.round(VIEWPORT.height * 0.62) - 1 && c.y <= Math.round(VIEWPORT.height * 0.78) + 1);
  }
  // each click trails its digit by 120ms
  for (let i = 0; i < 4; i += 1) assert.equal(clicks[i].atMs - keys[i].atMs, 120);

  // brick-breaker: mouseMoved every 100ms, click every 2000ms, y fixed at 0.88H
  const brick = buildTrajectory('brick-breaker', { seed: 3, durationMs: 4000 });
  const moves = brick.filter((e) => e.kind === 'mouseMove');
  assert.equal(moves.length, 40);
  for (const m of moves) {
    assert.equal(m.y, Math.round(VIEWPORT.height * 0.88));
    assert.ok(m.x >= Math.round(VIEWPORT.width * 0.2) && m.x <= Math.round(VIEWPORT.width * 0.8));
  }
  const bclicks = brick.filter((e) => e.kind === 'mouseClick');
  assert.deepEqual(bclicks.map((c) => c.atMs), [0, 2000]);

  // boxhead: key + mouseMove every 200ms, click every 600ms offset 40ms
  const box = buildTrajectory('boxhead', { seed: 9, durationMs: 1400 });
  const boxKeys = box.filter((e) => e.kind === 'key');
  assert.equal(boxKeys.length, 7);
  for (const k of boxKeys) assert.ok(['KeyW', 'KeyA', 'KeyS', 'KeyD'].includes(k.code));
  const boxClicks = box.filter((e) => e.kind === 'mouseClick');
  assert.deepEqual(boxClicks.map((c) => c.atMs), [40, 640, 1240]);
});

test('sliceTimeline uses half-open [fromMs, toMs) boundaries and preserves order', () => {
  const events = buildTrajectory('metro-dash', { seed: 2, durationMs: 1100 });
  // atMs: 0,220,440,660,880
  const mid = sliceTimeline(events, 220, 880);
  assert.deepEqual(mid.map((e) => e.atMs), [220, 440, 660]);
  const all = sliceTimeline(events, 0, 1100);
  assert.equal(all.length, events.length);
  const none = sliceTimeline(events, 880, 880);
  assert.equal(none.length, 0);
  const incl = sliceTimeline(events, 880, 881);
  assert.deepEqual(incl.map((e) => e.atMs), [880]);
  assert.throws(() => sliceTimeline(events, 500, 400), RangeError);
});

test('invalid inputs are rejected (unknown game, bad seed/duration)', () => {
  assert.throws(() => buildTrajectory('not-a-game', { seed: 1, durationMs: 100 }), RangeError);
  assert.throws(() => buildTrajectory('metro-dash', { seed: NaN, durationMs: 100 }), TypeError);
  assert.throws(() => buildTrajectory('metro-dash', { seed: 1, durationMs: 0 }), RangeError);
});

test('mulberry32 is a pure deterministic [0,1) PRNG', () => {
  const a = mulberry32(123);
  const b = mulberry32(123);
  for (let i = 0; i < 50; i += 1) {
    const v = a();
    assert.equal(v, b());
    assert.ok(v >= 0 && v < 1);
  }
});
