import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';


import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakeEnv,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  createRecordingEvaluator,
  createFetchTable,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';
import { createAirGameBoot as createRealAirGameBoot } from '../../src/air-web-boot/index.mjs';

const WASM = readFontShaperWasm();
const BASE = 'https://games.test/real/index.html';
const BAKED_RULES = bakeCssTextsToPrecompiledTable([]);
const CORE_WASM_BYTES = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

test('real AIR1 runtime assembly renders the original DOM page in dom-ui mode and disposes cleanly', async () => {
  const html = [
    '<html><head><style>.box{width:120px;height:40px;background:#ff0000}</style></head>',
    '<body><div class="box"></div></body></html>',
  ].join('');
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const fetchTable = createFetchTable({ [BASE]: html });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    shaperWasmBytes: WASM,
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.presenter, null);
    assert.ok(boot.runtimeHandle, 'real assembly handle exposed');
    assert.equal(boot.runtimeHandle.version, 'air-assembly/1');
    assert.equal(boot.runtimeHandle.doc.nodeType, 9);
    assert.equal(boot.runtimeHandle.fontState, 'none');
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.ok(first.assembly.instanceCount > 0, 'rendered instances > 0');
    assert.ok(gl.state.draws.length >= 1, 'WebGL2 draw calls submitted');
    const drawsAfterFirst = gl.state.draws.length;
    assert.deepEqual(validateDiagnosticsSnapshot(boot.runtimeHandle.diagnostics()), { ok: true, errors: [] });
    const snapshot = boot.runtimeHandle.diagnostics();
    assert.equal(snapshot.engine, 'air-native');
    assert.equal(snapshot.ready, true);
    assert.equal(snapshot.frameCount, 1);
    const diag = boot.getDiagnostics();
    assert.equal(diag.assembly.version, 'air-assembly/1');
    assert.equal(diag.assembly.diagnostics.engine, 'air-native');
    assert.equal(diag.assembly.stats.renderedFrames, 1);
    assert.equal(diag.frames.renderedFrames, 1);
    assert.equal(diag.frames.uploadCalls, 0);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));

    const second = boot.render(32);
    assert.equal(second.rendered, false, 'clean runtime frame is a no-op');
    assert.equal(second.assembly.reason, 'clean');
    assert.equal(gl.state.draws.length, drawsAfterFirst, 'no extra GL draw on a clean frame');
  } finally {
    boot.dispose();
  }
  assert.equal(boot.doc._layoutProvider, null);
  assert.equal(boot.canvasBackend.getStats().disposed, true);
  assert.equal(boot.webhost.disposed, true);
});

test('real AIR1 layout boxes feed air-input hit testing so pointer clicks reach the original DOM element', async () => {
  const html = '<html><body><div id="btn" style="width:100px;height:40px;background:#0088ff"></div><script>bind</script></body></html>';
  const clicks = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const btn = record.win.document.getElementById('btn');
      btn.addEventListener('click', () => clicks.push('click'));
      btn.addEventListener('pointerdown', () => clicks.push('pointerdown'));
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: { html, evaluator: evaluator.evaluate, precompiledRules: BAKED_RULES.bytes, keyframes: BAKED_RULES.keyframes, coreWasm: CORE_WASM_BYTES },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const btn = boot.doc.getElementById('btn');
    assert.equal(btn.clientWidth, 0, 'no layout boxes before the first frame');
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    const rect = btn.getBoundingClientRect();
    assert.ok(rect.width > 0 && rect.height > 0, `button laid out with a visible box, got ${rect.width}x${rect.height}`);
    assert.equal(rect.width, 100);
    assert.equal(rect.height, 40);
    assert.equal(btn.clientWidth, 100);
    assert.equal(btn.clientHeight, 40);
    assert.equal(boot.runtimeHandle.doc, boot.doc, 'single tree: runtime document is the live game document');
    const layoutStats = boot.layout.getStats();
    assert.ok(layoutStats.captures >= 1);
    assert.ok(layoutStats.hits >= 1);
    assert.ok(layoutStats.runtimeHits >= 1, 'single-tree runtime box query hits for the live node');

    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    envBundle.screenCanvas.dispatch('pointerdown', { clientX: cx, clientY: cy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 5 });
    envBundle.screenCanvas.dispatch('pointerup', { clientX: cx, clientY: cy, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 9 });
    assert.deepEqual(clicks, ['pointerdown', 'click']);
    const state = boot.inputBridge.getState();
    assert.equal(state.lastClick.target, btn);
    assert.equal(state.stats.clicks, 1);
    assert.equal(state.stats.hits >= 2, true);
  } finally {
    boot.dispose();
    assert.equal(boot.doc._layoutProvider, null);
  }
});

test('real assembly + real canvas texture presenter upload game canvas frames and present under UI via drawGameTexture', async () => {
  const html = [
    '<html><body>',
    '<canvas id="game" width="64" height="32"></canvas>',
    '<div style="width:50px;height:20px;background:#00ff00"></div>',
    '<script>paint</script>',
    '</body></html>',
  ].join('');
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('game');
      win.__ctx = canvas.getContext('2d');
      win.__ctx.fillStyle = '#ff0000';
      win.__ctx.fillRect(0, 0, 64, 32);
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const presented = [];
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      html,
      evaluator: evaluator.evaluate,
      precompiledRules: BAKED_RULES.bytes,
      keyframes: BAKED_RULES.keyframes,
      coreWasm: CORE_WASM_BYTES,
      drawGameTexture(handle, info, opts) {
        presented.push({ handle, info: { ...info }, timestamp: opts.timestamp, rect: opts.rect });
        return { drew: true };
      },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.detectedMode, 'webgl2');
    assert.ok(boot.presenter, 'real air-canvas-host presenter created');
    assert.equal(typeof boot.presenter.upload, 'function');
    assert.equal(boot.presenter.getTextureInfo().ready, false);
    const rgba8Allocs = () => gl.callsOf('texStorage2D').filter((args) => args[2] === gl.RGBA8).length;
    const canvasUploadCalls = () => gl.callsOf('texSubImage2D').filter((args) => (
      args.length === 7 && args[4] === gl.RGBA && args[5] === gl.UNSIGNED_BYTE
      && args[6] && args[6].width === 64 && args[6].height === 32
    ));
    assert.equal(rgba8Allocs(), 0, 'no presenter texture allocated before the first upload');

    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.uploaded, true);
    assert.equal(first.upload.width, 64);
    assert.equal(first.upload.height, 32);
    assert.equal(rgba8Allocs(), 1);
    assert.equal(canvasUploadCalls().length, 1);
    const info = boot.presenter.getTextureInfo();
    assert.equal(info.ready, true);
    assert.equal(info.width, 64);
    assert.equal(info.height, 32);
    assert.equal(info.texId, boot.presenter.getTextureId());
    assert.equal(presented.length, 1, 'drawGameTexture hook invoked inside the assembly frame');
    assert.equal(presented[0].handle, boot.presenter.getTextureHandle());
    assert.equal(presented[0].info.ready, true);
    assert.equal(presented[0].timestamp, 16);
    assert.ok(gl.state.draws.length >= 1, 'AIR1 UI overlay still drawn after presenting');
    assert.equal(boot.getDiagnostics().frames.presentCalls, 1);

    // No canvas repaint and no DOM change: upload is skipped, runtime is clean, no present.
    const second = boot.render(32);
    assert.equal(second.uploaded, false);
    assert.equal(second.upload.skipped, true);
    assert.equal(second.rendered, false);
    assert.equal(boot.presenter.getStats().skippedUnchanged, 1);
    assert.equal(presented.length, 1);
    assert.equal(rgba8Allocs(), 1);

    // Repaint only the canvas: upload succeeds, boot marks the assembly dirty so the new
    // texture is presented under the static UI without a texStorage2D reallocation.
    boot.window.__ctx.fillRect(1, 1, 2, 2);
    const third = boot.render(48);
    assert.equal(third.uploaded, true);
    assert.equal(third.rendered, true, 'assembly renders when a new canvas frame must be presented');
    assert.equal(presented.length, 2);
    assert.equal(presented[1].timestamp, 48);
    assert.equal(rgba8Allocs(), 1, 'no texture reallocation on content-only update');
    assert.equal(canvasUploadCalls().length, 2);
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.uploadCalls, 3);
    assert.equal(diag.frames.uploadedFrames, 2);
    assert.equal(diag.presenter.uploadedFrames, 2);
    assert.equal(diag.frames.presentCalls, 2);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));
  } finally {
    boot.dispose();
  }
  assert.equal(gl.state.deletedTextures.filter((t) => t && t.deleted).length >= 1, true, 'presenter dispose releases its GL texture');
});

test('real assembly in webgl2-3d mode shares the host context and skips renderer clear', async () => {
  const html = '<html><body><canvas id="gl" width="300" height="150"></canvas><div style="width:40px;height:20px;background:#00ff00"></div><script>setupgl</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__gameGl = record.win.document.getElementById('gl').getContext('webgl2');
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: { html, evaluator: evaluator.evaluate, precompiledRules: BAKED_RULES.bytes, keyframes: BAKED_RULES.keyframes, coreWasm: CORE_WASM_BYTES },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.presenter, null);
    assert.equal(boot.noClearMode, true);
    assert.equal(boot.window.__gameGl, gl);
    assert.equal(boot.getSharedWebGLContext(), gl);
    assert.equal(boot.canvasBackend.getStats().webgl2Passthroughs, 1);
    assert.equal(gl.state.clearCalls.length, 0, 'no GL clear before the first frame');
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(gl.state.clearCalls.length, 0, 'shared-context frames do not clear the game WebGL2 canvas');
    assert.ok(gl.state.draws.length >= 1, 'AIR1 DOM UI overlay still draws on the shared context');
  } finally {
    boot.dispose();
  }
});

test('real assembly with canvas2d and no present hook draws the built-in presenter quad by default', async () => {
  const html = '<html><body><canvas id="game" width="32" height="16"></canvas><script>paint</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('game');
      const ctx = canvas.getContext('2d');
      ctx.fillRect(0, 0, 32, 16);
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: { html, evaluator: evaluator.evaluate, precompiledRules: BAKED_RULES.bytes, keyframes: BAKED_RULES.keyframes, coreWasm: CORE_WASM_BYTES },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, true);
    assert.equal(boot.presenter.getTextureInfo().ready, true);
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.presentCalls, 1, 'default built-in presenter draw path ran');
    assert.equal(diag.frames.presentSkipped, 0);
    assert.equal(boot.presenter.getStats().builtInDrawCalls, 1, 'M546 built-in GL textured quad draw executed');
    assert.ok(
      gl.state.draws.some((draw) => draw.type === 'drawArrays' && draw.mode === gl.TRIANGLE_STRIP && draw.count === 4),
      'built-in presenter submitted its TRIANGLE_STRIP(4) textured quad draw',
    );
    // Manual present hook remains available to the host.
    const draws = [];
    const manual = boot.presentGameCanvas({ drawFn: (handle, info) => { draws.push({ handle, info }); } });
    assert.equal(manual.presented, true);
    assert.equal(draws.length, 1);
    assert.equal(draws[0].handle, boot.presenter.getTextureHandle());
    assert.equal(draws[0].info.ready, true);
    assert.equal(boot.presentGameCanvas({ drawFn: undefined }).presented, false);
  } finally {
    boot.dispose();
  }
});

test('legacy shaper/fontBytes boot options: ignored wasm keys still boot, removed font options fail closed', async () => {
  const env = createFakeEnv().env;
  // Terminal contract: the removed standalone wasm option key is an ignored
  // extra property — the factory constructs and the unified core stays the
  // only wasm source.
  const boot = createRealAirGameBoot({ env, baseUrl: undefined, shaperWasmBytes: WASM, options: { html: '<div>A</div>' } });
  try {
    assert.equal(boot.state, 'created', 'legacy shaperWasmBytes key is ignored at the factory');
  } finally {
    boot.dispose();
  }
  assert.throws(
    () => createRealAirGameBoot({ env, baseUrl: undefined, options: { html: '<div>A</div>', fontBytes: buildTestTtf(), fontFamily: 'TestSans' } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS' && /fontBytes/.test(err.message),
  );
  // Negative fail-closed teeth: an invalid unifiedCore is still rejected at
  // the factory with typed INVALID_OPTIONS.
  assert.throws(
    () => createRealAirGameBoot({ env, baseUrl: undefined, options: { html: '<div>A</div>', unifiedCore: 'not-a-core' } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS' && /unifiedCore/.test(err.message),
  );
});
