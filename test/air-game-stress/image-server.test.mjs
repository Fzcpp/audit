import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { computeNonBlankRatio, computeMotionRatio } from '../../tools/air-game-stress/image-metrics.mjs';
import { startStressServer } from '../../tools/air-game-stress/server.mjs';
import { detectEnteredGameplay, hudSampleFrom } from '../../tools/air-game-stress/arm-runner.mjs';
import { GAME_PLANS } from '../../tools/air-game-stress/game-plans.mjs';

function solid(width, height, rgba) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0]; data[i + 1] = rgba[1]; data[i + 2] = rgba[2]; data[i + 3] = rgba[3];
  }
  return data;
}

test('image metrics: identical frames -> motionRatio 0; solid same color -> nonBlank 0', () => {
  const w = 64; const h = 64;
  const bg = solid(w, h, [10, 20, 30, 255]);
  const pngA = encodePng(w, h, bg);
  const nonBlank = computeNonBlankRatio(pngA, { step: 2 });
  assert.equal(nonBlank.nonBlankRatio, 0);
  const motion = computeMotionRatio(pngA, pngA, { step: 2 });
  assert.equal(motion.motionRatio, 0);
});

test('image metrics: moving coloured patch yields nonBlank > 0 and motion > 0', () => {
  const w = 64; const h = 64;
  const a = solid(w, h, [10, 20, 30, 255]);
  const b = solid(w, h, [10, 20, 30, 255]);
  // patch in top-left quadrant of a, top-right quadrant of b
  for (let y = 4; y < 24; y += 1) {
    for (let x = 4; x < 24; x += 1) {
      const ia = (y * w + x) * 4;
      a[ia] = 240; a[ia + 1] = 200; a[ia + 2] = 40;
    }
    for (let x = 36; x < 56; x += 1) {
      const ib = (y * w + x) * 4;
      b[ib] = 240; b[ib + 1] = 200; b[ib + 2] = 40;
    }
  }
  const pngA = encodePng(w, h, a);
  const pngB = encodePng(w, h, b);
  const nbA = computeNonBlankRatio(pngA, { step: 2 });
  assert.ok(nbA.nonBlankRatio > 0.05);
  const m = computeMotionRatio(pngA, pngB, { step: 2 });
  assert.ok(m.motionRatio > 0.05);
  assert.ok(m.changedPixels > 0);
});

test('image metrics: size mismatch throws; motion tolerance distinguishes small jitter from real motion', () => {
  const a = encodePng(8, 8, solid(8, 8, [10, 20, 30, 255]));
  const b = encodePng(16, 8, solid(16, 8, [10, 20, 30, 255]));
  assert.throws(() => computeMotionRatio(a, b, { step: 2 }), RangeError);

  const base = solid(8, 8, [10, 20, 30, 255]);
  const jitter = new Uint8ClampedArray(base);
  jitter[0] = 15; // diff 5 <= 20 tolerance
  const m = computeMotionRatio(encodePng(8, 8, base), encodePng(8, 8, jitter), { step: 1 });
  assert.equal(m.motionRatio, 0);
});

test('detectEnteredGameplay: menu/entry text present -> not entered; absent -> entered', () => {
  const plan = GAME_PLANS['metro-dash'];
  const menu = detectEnteredGameplay('地铁疾跑 3D\n开始奔跑 Enter\n历史最高 0', plan);
  assert.equal(menu.entered, false);
  assert.equal(menu.entryTextPresent, true);
  assert.equal(menu.menuTitlePresent, true);
  const battle = detectEnteredGameplay('得分\n120\n距离\n330 m\n金币 5', plan);
  assert.equal(battle.entered, true);
  assert.equal(battle.entryTextPresent, false);
  assert.equal(battle.menuTitlePresent, false);
  const clashPlan = GAME_PLANS['clash-royale'];
  assert.equal(detectEnteredGameplay('皇室战争 3D\n开始对战\n三分钟', clashPlan).entered, false);
  assert.equal(detectEnteredGameplay('圣水 5\n3:00\n常规时间', clashPlan).entered, true);
});

test('hudSampleFrom keeps up to 20 digit-bearing lines', () => {
  const lines = [];
  for (let i = 0; i < 30; i += 1) lines.push(`HUD line ${i}`);
  lines.push('no digits here');
  const sample = hudSampleFrom(lines.join('\n'));
  assert.equal(sample.length, 20);
  assert.equal(sample[0], 'HUD line 0');
  assert.ok(!sample.includes('no digits here'));
  assert.deepEqual(hudSampleFrom(''), []);
  assert.deepEqual(hudSampleFrom(null), []);
});

test('stress server routes /orig, /audit, /audit/__engine and /__engine with MIME and containment', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'air-game-stress-test-'));
  try {
    const gamesRoot = path.join(tmp, 'games');
    const buildDir = path.join(tmp, 'build');
    fs.mkdirSync(path.join(gamesRoot, 'metro-dash', 'site', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(gamesRoot, 'metro-dash', 'site', 'game.html'), '<html>orig</html>');
    fs.writeFileSync(path.join(gamesRoot, 'metro-dash', 'site', 'assets', 'm.glb'), 'GLBDATA');
    fs.mkdirSync(path.join(buildDir, 'metro-dash'), { recursive: true });
    fs.mkdirSync(path.join(buildDir, '__engine', 'crates'), { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'metro-dash', 'index.html'), '<html>audit</html>');
    fs.writeFileSync(path.join(buildDir, '__engine', 'crates', 'x.wasm'), 'WASM');

    const srv = await startStressServer({ gamesRoot, buildDir, games: ['metro-dash'] });
    try {
      const get = async (p) => fetch(srv.baseUrl + p);
      const r1 = await get('/orig/metro-dash/');
      assert.equal(r1.status, 200);
      assert.match(r1.headers.get('content-type'), /text\/html/);
      assert.equal(await r1.text(), '<html>orig</html>');

      const r2 = await get('/orig/metro-dash/assets/m.glb');
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('content-type'), 'model/gltf-binary');

      const r3 = await get('/audit/metro-dash/');
      assert.equal(r3.status, 200);
      assert.equal(await r3.text(), '<html>audit</html>');

      const r4 = await get('/audit/__engine/crates/x.wasm');
      assert.equal(r4.status, 200);
      assert.equal(r4.headers.get('content-type'), 'application/wasm');

      const r5 = await get('/__engine/crates/x.wasm');
      assert.equal(r5.status, 200);

      const r6 = await get('/orig/unknown-game/');
      assert.equal(r6.status, 404);

      const r7 = await get('/orig/metro-dash/..%2f..%2fetc/passwd');
      assert.ok(r7.status === 403 || r7.status === 404);

      const r8 = await fetch(srv.baseUrl + '/orig/metro-dash/', { method: 'POST' });
      assert.equal(r8.status, 405);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
