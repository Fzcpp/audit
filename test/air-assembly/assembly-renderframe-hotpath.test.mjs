// M490: renderFrame hot-path — per-frame background cache reuse and status
// return contracts. The assembly reuses one Map instance for the per-frame
// background extras cache (`clear()` per frame) instead of allocating a new
// Map; frames must stay identical in result structure and still pick up a
// mutated background on the next frame. Pending status returns stay fresh
// per-call objects so a caller mutating one result cannot poison later
// frames.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createAir1RuntimeAssembly,
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  decodeNewInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const TTF = buildTestTtf();

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function assertClose(actual, expected, label) {
  assert.ok(
    Math.abs(actual - expected) < 1e-4,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

test('M490 renderFrame reuses the background cache Map and never allocates a new Map per frame', () => {
  const source = readFileSync(new URL('../../src/air-assembly/assembly.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function renderFrame(timestamp) {');
  assert.ok(start >= 0, 'renderFrame definition present');
  const end = source.indexOf('\n    function flushDirty()', start);
  assert.ok(end > start, 'renderFrame body bounded');
  const body = source.slice(start, end);
  assert.ok(body.includes('backgroundInfoByKey.clear()'), 'renderFrame clears the reused background Map');
  const tryStart = body.indexOf('try {');
  const catchStart = body.indexOf('} catch', tryStart);
  assert.ok(tryStart >= 0 && catchStart > tryStart, 'renderFrame keeps the guarded clear block');
  const tryBlock = body.slice(tryStart, catchStart);
  assert.equal(
    /backgroundInfoByKey\s*=\s*new Map\(/.test(tryBlock),
    false,
    'no per-frame Map allocation on the normal path in renderFrame',
  );
});

test('M490 consecutive renderFrame calls keep the baseline result structure', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div style="width:120px;height:40px;background:#ff0000"></div>',
  });
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    assert.equal(first.renderOnly, false);
    assert.equal(first.instanceCount, 1);
    assert.equal(first.drawCalls, 1);
    for (const key of ['frameMs', 'layoutMs', 'buildMs', 'uploadMs', 'drawMs', 'drawnBoxes', 'drawnTextRuns', 'drawnGlyphs']) {
      assert.equal(typeof first[key], 'number', `renderFrame result.${key} stays numeric`);
    }
    assert.equal(gl.state.draws.length, 1);

    for (const ts of [20, 30, 40]) {
      const clean = handle.renderFrame(ts);
      assert.deepEqual(clean, { rendered: false, reason: 'clean' });
    }
    assert.equal(handle.diagnostics().frameCount, 1);
    assert.equal(gl.state.draws.length, 1, 'clean frames emit no draws');
  } finally {
    closeHandle(handle);
  }
});

test('M490 background cache reuse keeps per-frame extras fresh after background mutation', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="box" style="width:120px;height:40px;background:linear-gradient(#ff0000,#0000ff);background-size:50% 100%;background-repeat:no-repeat"></div>',
  });
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    const firstInstances = decodeNewInstances(gl, 0);
    assert.equal(firstInstances.length, 1);
    assert.equal(firstInstances[0].params[0], RENDER_KIND.LINEAR_GRAD);
    assertClose(firstInstances[0].posSize[2], 60, 'first tile width');
    assertClose(firstInstances[0].posSize[3], 40, 'first tile height');
    assert.deepEqual(Array.from(firstInstances[0].color), [1, 0, 0, 1]);

    const cleanCursor = gl.state.draws.length;
    assert.deepEqual(handle.renderFrame(20), { rendered: false, reason: 'clean' });
    assert.equal(gl.state.draws.length, cleanCursor, 'unchanged frame emits no draws');

    // Mutate the background; the reused cache must reflect the new geometry
    // and paint instead of serving stale entries from frame one.
    const box = handle.doc.getElementById('box');
    box.style.background = 'linear-gradient(#00ff00,#ffff00)';
    box.style.backgroundSize = '25% 100%';
    const second = handle.renderFrame(30);
    assert.equal(second.rendered, true);
    const secondInstances = decodeNewInstances(gl, cleanCursor);
    assert.equal(secondInstances.length, 4, 'retiled to four 30px tiles');
    assert.deepEqual(secondInstances.map((entry) => entry.posSize[0]), [0, 30, 60, 90]);
    for (const entry of secondInstances) {
      assert.equal(entry.params[0], RENDER_KIND.LINEAR_GRAD);
      assertClose(entry.posSize[2], 30, 'mutated tile width');
      assertClose(entry.posSize[3], 40, 'mutated tile height');
      assert.deepEqual(Array.from(entry.color), [0, 1, 0, 1]);
    }

    // A later mutation after a clean frame is likewise picked up.
    const cleanCursor2 = gl.state.draws.length;
    assert.deepEqual(handle.renderFrame(40), { rendered: false, reason: 'clean' });
    box.style.background = '#0000ff';
    const third = handle.renderFrame(50);
    assert.equal(third.rendered, true);
    const thirdInstances = decodeNewInstances(gl, cleanCursor2);
    assert.ok(thirdInstances.length >= 1, 'mutated solid background draws again');
    assert.deepEqual(Array.from(thirdInstances[0].color), [0, 0, 1, 1]);
  } finally {
    closeHandle(handle);
  }
});

test('M490 font-pending and images-pending returns keep their contract and stay fresh objects', () => {
  const fontGl = createMockGL2({});
  const fontPlatform = createFakePlatform({
    gl: fontGl,
    viewport: { width: 800, height: 600, dpr: 1 },
    loadFont: () => new Promise(() => {}),
  });
  const fontHandle = createAir1RuntimeAssembly({
    platform: fontPlatform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    html: '<div style="font-family: TestSans; font-size: 20px; width: 200px; height: 40px">A</div>',
  });
  try {
    assert.equal(fontHandle.fontState, 'pending');
    const first = fontHandle.renderFrame(10);
    assert.deepEqual(first, { rendered: false, reason: 'font-pending', pending: true });
    first.rendered = 'tampered';
    first.reason = 'tampered';
    const second = fontHandle.renderFrame(20);
    assert.deepEqual(second, { rendered: false, reason: 'font-pending', pending: true });
    assert.notEqual(first, second, 'pending status returns are fresh objects');
    assert.equal(fontGl.state.draws.length, 0, 'no draws while font pending');
  } finally {
    closeHandle(fontHandle);
  }

  const imageGl = createMockGL2({});
  const imagePlatform = createFakePlatform({
    gl: imageGl,
    viewport: { width: 800, height: 600, dpr: 1 },
    decodeImage: () => new Promise(() => {}),
  });
  const imageHandle = createAir1RuntimeAssembly({
    platform: imagePlatform,
    shaperWasmBytes: WASM,
    images: [{ src: 'hero.png' }],
    html: '<img src="hero.png" style="display: block; width: 40px; height: 20px">',
  });
  try {
    assert.equal(imageHandle.imageState, 'pending');
    const first = imageHandle.renderFrame(10);
    assert.deepEqual(first, { rendered: false, reason: 'images-pending', pending: true });
    first.pending = false;
    const second = imageHandle.renderFrame(20);
    assert.deepEqual(second, { rendered: false, reason: 'images-pending', pending: true });
    assert.notEqual(first, second, 'pending status returns are fresh objects');
    assert.equal(imageGl.state.draws.length, 0, 'no draws while images pending');
  } finally {
    closeHandle(imageHandle);
  }
});
