import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/errors.mjs';
import { readHitStyleExclusion } from '../../src/air-input/hit1-pack.mjs';
import { STYLE_V2_KIND, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { POINTER_EVENTS, VISIBILITY } from '../../src/air-contracts/style-contract.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

import {
  createFakeEnv,
  createFakeHost,
  createMockGL2,
  readCoreWasm,
  createRecordingEvaluator,
  createFetchTable,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

function readRecordF32(row, word) {
  const b = new ArrayBuffer(4);
  new Uint32Array(b)[0] = row[word] >>> 0;
  return new Float32Array(b)[0];
}

const CORE_WASM = readCoreWasm();

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueProvider);
});

function extractStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) out.push(m[1]);
  return out;
}

function wrapBootForKernel(input) {
  if (!input || typeof input !== 'object') return input;
  const opts = input.options && typeof input.options === 'object' ? input.options : {};
  const deps = opts.deps && typeof opts.deps === 'object' ? opts.deps : null;
  if (deps && typeof deps.createAssembly === 'function') return input;
  const explicitPrebakeRules = opts.prebake && typeof opts.prebake === 'object' ? opts.prebake.rules : null;
  const html = typeof opts.html === 'string' ? opts.html : (typeof input.html === 'string' ? input.html : '');
  const baked = explicitPrebakeRules
    ? { bytes: explicitPrebakeRules, keyframes: Array.isArray(opts.prebake.keyframes) ? opts.prebake.keyframes : [] }
    : bakeCssTextsToPrecompiledTable(extractStyleTexts(html));
  const hasInlineKeyframes = opts.keyframes != null || opts.keyframesOf != null || opts.getKeyframes != null || opts.keyframesUrl != null;
  const prebakeDesc = { rules: baked.bytes };
  if (!hasInlineKeyframes) prebakeDesc.keyframes = baked.keyframes;
  return {
    ...input,
    options: {
      ...opts,
      coreWasm: opts.coreWasm || CORE_WASM,
      prebake: prebakeDesc,
    },
  };
}

const BASE = 'https://games.test/fix/index.html';

function createRealBoot(options = {}) {
  const gl = options.gl || createMockGL2({});
  const envBundle = options.envBundle || createFakeEnv({ gl });
  const evaluator = options.evaluator || createRecordingEvaluator();
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    host: options.host,
    baseUrl: options.baseUrl,
    fetchText: options.fetchText,
    fetchBytes: options.fetchBytes,
    shaperWasmBytes: undefined,
    viewport: options.viewport,
    options: {
      html: options.html,
      mode: options.mode,
      evaluator: evaluator.evaluate,
      ...(options.bootOptions || {}),
    },
  }));
  return { boot, envBundle, gl, evaluator };
}

test('P1-1 post-init DOM, text, class, inline style and child mutations mirror into the rendered AIR1 document', async () => {
  const html = [
    '<html><head><style>',
    '.box{width:100px;height:40px;background:#ff0000}',
    '.box.active{height:90px}',
    '</style></head><body><div id="b" class="box">hello</div><script>noop</script></body></html>',
  ].join('');
  const { boot } = createRealBoot({ html });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    const runsText = () => (boot.runtimeHandle.diagnostics().renderedRuns || [])
      .filter((run) => typeof run.text === 'string')
      .map((run) => run.text);
    assert.ok(runsText().some((text) => text.includes('hello')), `expected hello in runs, got ${JSON.stringify(runsText())}`);

    const b = boot.doc.getElementById('b');
    b.textContent = 'WORLD-CHANGED';
    b.className = 'box active';
    b.style.width = '300px';
    const added = boot.doc.createElement('div');
    added.id = 'added';
    added.textContent = 'ADDED';
    added.style.cssText = 'width:50px;height:20px;background:#00ff00';
    boot.doc.body.appendChild(added);

    const second = boot.render(32);
    assert.equal(second.rendered, true, 'live document mutations force a non-clean assembly frame');
    const asmB = boot.runtimeHandle.doc.getElementById('b');
    assert.ok(asmB);
    assert.equal(asmB.textContent, 'WORLD-CHANGED');
    assert.equal(asmB.className, 'box active');
    assert.equal(asmB.style.width, '300px');
    assert.equal(b.clientWidth, 300);
    assert.equal(b.clientHeight, 90, 'class change mirrored to the assembly layout');
    const asmAdded = boot.runtimeHandle.doc.getElementById('added');
    assert.ok(asmAdded, 'post-init element mirrored into the assembly document');
    assert.equal(asmAdded.textContent, 'ADDED');
    assert.equal(boot.doc.getElementById('added').clientWidth, 50);
    assert.ok(runsText().some((text) => text.includes('WORLD-CHANGED')));
    assert.ok(runsText().some((text) => text.includes('ADDED')));

    boot.window.requestAnimationFrame(() => {
      b.textContent = 'RAF-MUTATED';
      boot.doc.body.removeChild(added);
    });
    const third = boot.render(48);
    assert.equal(third.drainedCallbacks, 1);
    assert.equal(third.rendered, true);
    assert.equal(boot.runtimeHandle.doc.getElementById('b').textContent, 'RAF-MUTATED');
    assert.equal(boot.runtimeHandle.doc.getElementById('added'), null);
    assert.equal(boot.doc.getElementById('added'), null);
    assert.ok(runsText().some((text) => text.includes('RAF-MUTATED')));
    assert.equal(runsText().some((text) => text.includes('ADDED')), false);

    const textNode = boot.doc.getElementById('b').firstChild;
    assert.equal(textNode.nodeType, 3);
    textNode.data = 'TEXT-DATA';
    const fourth = boot.render(64);
    assert.equal(fourth.rendered, true);
    assert.equal(boot.runtimeHandle.doc.getElementById('b').firstChild.data, 'TEXT-DATA');
    assert.ok(runsText().some((text) => text.includes('TEXT-DATA')));

    assert.equal(boot.runtimeHandle.doc, boot.doc, 'single tree: runtime document is the live game document');
    assert.equal(boot.getDiagnostics().documentSync, null, 'no document mirror exists on the single tree');
    assert.ok(boot.layout.getStats().runtimeHits >= 1, 'layout feedback answered reads from the single-tree runtime');
    const styleResolver = boot.runtimeHandle.styleResolver;
    const liveRec = styleResolver.resolveNode(b, { viewport: boot.viewport });
    assert.ok(liveRec);
    assert.equal(styleResolver.getStyleRecordV2(b), liveRec, 'resolver serves the v2 row for the live node itself');
    assert.ok(boot.runtimeHandle.runtime.getLayoutBox(b), 'runtime layout box is keyed by the live node itself');
  } finally {
    boot.dispose();
  }
});

test('P1-1/P1-3 live :hover and :focus pseudo states reach AIR1 style resolution and layout', async () => {
  const html = [
    '<html><head><style>',
    '.btn{width:100px;height:40px;background:#ff0000}',
    '.btn:hover{width:180px;background:#00ff00}',
    '.btn:focus{height:70px}',
    '</style></head><body><button id="btn" class="btn">Go</button></body></html>',
  ].join('');
  const { boot, envBundle } = createRealBoot({ html });
  try {
    await boot.init();
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    const btn = boot.doc.getElementById('btn');
    assert.equal(btn.clientWidth, 100);
    assert.equal(btn.clientHeight, 40);

    envBundle.screenCanvas.dispatch('pointermove', {
      clientX: 20, clientY: 20, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 10,
    });
    assert.equal(btn._pseudo.has('hover'), true, 'real pointermove sets :hover on the live button');
    assert.equal(btn._pseudo.has('focus'), false);

    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(boot.runtimeHandle.doc.getElementById('btn')._pseudo.has('hover'), true, 'hover pseudo state mirrored to the assembly');
    assert.equal(btn.clientWidth, 180, 'stylesheet :hover width rule applied');
    assert.equal(btn.clientHeight, 40);

    envBundle.screenCanvas.dispatch('pointermove', {
      clientX: 600, clientY: 460, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 20,
    });
    assert.equal(btn._pseudo.has('hover'), false);
    const third = boot.render(48);
    assert.equal(third.rendered, true);
    assert.equal(btn.clientWidth, 100);

    boot.doc.setPseudoState(btn, 'focus', true);
    const fourth = boot.render(64);
    assert.equal(fourth.rendered, true);
    assert.equal(boot.runtimeHandle.doc.getElementById('btn')._pseudo.has('focus'), true);
    assert.equal(btn.clientHeight, 70, 'stylesheet :focus height rule applied');

    boot.doc.setPseudoState(btn, 'focus', false);
    const fifth = boot.render(80);
    assert.equal(fifth.rendered, true);
    assert.equal(btn.clientHeight, 40);
  } finally {
    boot.dispose();
  }
});

test('P1-2 webgl2-3d redraws the AIR1 UI overlay on every presented game frame', async () => {
  const html = '<html><body><canvas id="gl"></canvas><div id="hud" style="width:60px;height:20px;background:#00ff00"></div><script>start</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const gl = win.document.getElementById('gl').getContext('webgl2');
      win.__gl = gl;
      win.__frames = [];
      win.__loop = (ts) => {
        win.__frames.push(ts);
        gl.clear(gl.COLOR_BUFFER_BIT);
        win.requestAnimationFrame(win.__loop);
      };
      win.requestAnimationFrame(win.__loop);
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: undefined,
    options: { html, evaluator: evaluator.evaluate },
  }));
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const draws0 = gl.callsOf('drawArraysInstanced').length;
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    const draws1 = gl.callsOf('drawArraysInstanced').length;
    assert.ok(draws1 > draws0, 'AIR1 UI drew on frame 1');
    const second = boot.render(32);
    assert.equal(second.rendered, true, 'frame 2 is not skipped as clean');
    const draws2 = gl.callsOf('drawArraysInstanced').length;
    assert.ok(draws2 > draws1, 'AIR1 UI drew on frame 2');
    const third = boot.render(48);
    assert.equal(third.rendered, true, 'frame 3 is not skipped as clean');
    const draws3 = gl.callsOf('drawArraysInstanced').length;
    assert.ok(draws3 > draws2, 'AIR1 UI drew on frame 3');
    assert.deepEqual(boot.window.__frames, [16, 32, 48]);
    assert.equal(gl.state.clearCalls.length, 3, 'only the game clears; AIR1 overlay never clears');
    assert.equal(boot.noClearMode, true);
  } finally {
    boot.dispose();
  }
});

test('P1-2 canvas2d re-presents the ready texture on game rAF ticks even when the canvas upload is unchanged', async () => {
  const html = '<html><body><canvas id="game" width="64" height="32"></canvas><script>start</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('game');
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, 64, 32);
      win.__frames = [];
      win.__loop = (ts) => {
        win.__frames.push(ts);
        win.requestAnimationFrame(win.__loop);
      };
      win.requestAnimationFrame(win.__loop);
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const presented = [];
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      drawGameTexture(handle, info, opts) {
        presented.push({ handle, info: { ...info }, timestamp: opts.timestamp });
        return { drew: true };
      },
    },
  }));
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.uploaded, true);
    assert.equal(presented.length, 1);

    const second = boot.render(32);
    assert.equal(second.drainedCallbacks, 1);
    assert.equal(second.uploaded, false, 'game rAF callback did not paint the canvas');
    assert.equal(second.upload.skipped, true);
    assert.equal(second.rendered, true, 'a game rAF tick still presents the ready game texture');
    assert.equal(presented.length, 2, 'drawGameTexture invoked on the clean-upload tick');
    assert.equal(presented[1].info.ready, true);
    assert.equal(presented[1].timestamp, 32);
    assert.equal(boot.getDiagnostics().frames.presentCalls, 2);
    assert.equal(boot.getDiagnostics().frames.presentSkipped, 0);
  } finally {
    boot.dispose();
  }
});

test('P1-3 hit testing honors stylesheet pointer-events, z-index and visibility through resolved style records', async () => {
  const html = [
    '<html><head><style>',
    '#btn{position:absolute;left:0;top:0;width:100px;height:40px;z-index:10;background:#0088ff}',
    '#fx{position:fixed;left:0;top:0;width:640px;height:480px;pointer-events:none;z-index:50;background:#111}',
    '#vis{position:absolute;left:0;top:0;width:100px;height:40px;visibility:hidden;z-index:60;background:#222}',
    '#zlow{position:absolute;left:0;top:0;width:100px;height:40px;z-index:5;background:#333}',
    '#zhigh{position:absolute;left:200px;top:0;width:100px;height:40px;z-index:30;background:#444}',
    '#btn2{position:absolute;left:200px;top:0;width:100px;height:40px;z-index:10;background:#555}',
    '</style></head><body>',
    '<button id="btn">Start</button><div id="fx"></div><div id="vis"></div>',
    '<div id="zlow"></div><div id="zhigh"></div><button id="btn2">Two</button>',
    '<script>bind</script></body></html>',
  ].join('');
  const clicks = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      doc.getElementById('btn').addEventListener('click', () => clicks.push('btn'));
      doc.getElementById('btn2').addEventListener('click', () => clicks.push('btn2'));
    },
  });
  const { boot, envBundle } = createRealBoot({ html, evaluator });
  try {
    await boot.init();
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    const btn = boot.doc.getElementById('btn');
    const fx = boot.doc.getElementById('fx');
    const vis = boot.doc.getElementById('vis');
    const zhigh = boot.doc.getElementById('zhigh');
    const btn2 = boot.doc.getElementById('btn2');
    const resolver = boot.runtimeHandle.styleResolver;
    const rowOf = (node) => resolver.getStyleRecordV2(node) || resolver.resolveNode(node, { viewport: boot.viewport });
    const zIndexOf = (row) => {
      assert.ok(row instanceof Uint32Array && row.length === 128, 'resolved StyleRecord v2 row available for live node');
      const kind = row[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0;
      return kind === STYLE_V2_KIND.zIndex.integer ? (row[STYLE_V2_WORD.Z_INDEX_VALUE] | 0) : 0;
    };
    const pointerNoneOf = (row) => {
      assert.ok(row instanceof Uint32Array && row.length === 128, 'resolved StyleRecord v2 row available for live node');
      return (row[STYLE_V2_PAINT_WORD.POINTER_EVENTS] >>> 0) === POINTER_EVENTS.NONE;
    };
    const visibilityHiddenOf = (row) => {
      assert.ok(row instanceof Uint32Array && row.length === 128, 'resolved StyleRecord v2 row available for live node');
      const code = row[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0;
      return code === VISIBILITY.HIDDEN || code === VISIBILITY.COLLAPSE;
    };
    assert.ok(rowOf(btn), 'resolved StyleRecord v2 available for live node');
    assert.equal(zIndexOf(rowOf(btn)), 10);
    assert.equal(pointerNoneOf(rowOf(fx)), true, 'stylesheet pointer-events:none resolved');
    assert.equal(visibilityHiddenOf(rowOf(vis)), true, 'stylesheet visibility:hidden resolved');
    assert.equal(readHitStyleExclusion(rowOf(vis)).visibilityHidden, true, 'production style exclusion reader agrees on visibility:hidden');
    assert.equal(zIndexOf(rowOf(zhigh)), 30);

    const rect = btn.getBoundingClientRect();
    assert.equal(rect.width, 100);
    assert.equal(rect.height, 40);
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    envBundle.screenCanvas.dispatch('pointerdown', { clientX: cx, clientY: cy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 5 });
    envBundle.screenCanvas.dispatch('pointerup', { clientX: cx, clientY: cy, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 9 });
    assert.deepEqual(clicks, ['btn'], 'pointer-events:none overlay, hidden high-z node and lower-z sibling do not swallow the click');
    assert.equal(boot.inputBridge.getState().lastClick.target, btn);

    const rect2 = btn2.getBoundingClientRect();
    assert.equal(rect2.width, 100);
    const cx2 = rect2.x + rect2.width / 2;
    const cy2 = rect2.y + rect2.height / 2;
    envBundle.screenCanvas.dispatch('pointerdown', { clientX: cx2, clientY: cy2, button: 0, buttons: 1, pointerId: 2, pointerType: 'mouse', timeStamp: 15 });
    envBundle.screenCanvas.dispatch('pointerup', { clientX: cx2, clientY: cy2, button: 0, buttons: 0, pointerId: 2, pointerType: 'mouse', timeStamp: 19 });
    assert.equal(boot.inputBridge.getState().lastHit.target, zhigh, 'z-index 30 beats the later DOM z-index 10 button');
    assert.deepEqual(clicks, ['btn']);
  } finally {
    boot.dispose();
  }
});

test('P1-3 layout snapshot refresh clears stale geometry when a node is hidden and restores it when shown', async () => {
  const html = '<html><body><div id="box" style="width:100px;height:40px;background:#ff0000"></div></body></html>';
  const { boot } = createRealBoot({ html });
  try {
    await boot.init();
    boot.render(16);
    const box = boot.doc.getElementById('box');
    const hasBoxRun = () => (boot.runtimeHandle.diagnostics().renderedRuns || [])
      .some((run) => run.kind === 'box' && run.rect[2] === 100 && run.rect[3] === 40);
    assert.equal(box.clientWidth, 100);
    assert.equal(box.clientHeight, 40);
    assert.equal(boot.layout.getRect(box).width, 100);
    assert.equal(hasBoxRun(), true);

    box.style.display = 'none';
    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(box.clientWidth, 0, 'hidden node must not keep its stale 100px layout box');
    assert.equal(box.clientHeight, 0);
    assert.equal(boot.layout.getRect(box), null);
    assert.equal(hasBoxRun(), false);

    box.style.display = 'block';
    const third = boot.render(48);
    assert.equal(third.rendered, true);
    assert.equal(box.clientWidth, 100);
    assert.equal(box.clientHeight, 40);
    assert.ok(boot.layout.getRect(box));
    assert.equal(hasBoxRun(), true);
  } finally {
    boot.dispose();
  }
});

test('P1-4 present hook GL mutations do not corrupt the AIR1 UI draw state', async () => {
  const html = '<html><body><canvas id="game" width="48" height="24"></canvas><div id="ui" style="width:80px;height:30px;background:#00ff00"></div><script>paint</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const ctx = win.document.getElementById('game').getContext('2d');
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, 48, 24);
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const hookVao = gl.createVertexArray();
  const hookProgram = gl.createProgram();
  const drawStates = [];
  const originalDraw = gl.drawArraysInstanced;
  gl.drawArraysInstanced = (...args) => {
    drawStates.push({
      vao: gl.state.boundVao,
      program: gl.state.currentProgram,
      blendFunc: gl.state.blendFunc ? gl.state.blendFunc.slice() : null,
      viewport: gl.state.viewport.slice(),
    });
    return originalDraw.apply(gl, args);
  };
  let hookCalls = 0;
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      present(ctx) {
        hookCalls += 1;
        assert.ok(ctx.gl, 'present hook receives the shared GL context');
        ctx.gl.bindVertexArray(hookVao);
        ctx.gl.useProgram(hookProgram);
        ctx.gl.blendFunc(ctx.gl.SRC_ALPHA, ctx.gl.ONE_MINUS_SRC_ALPHA);
        ctx.gl.viewport(0, 0, 11, 22);
        if (ctx.renderer && ctx.renderer._uniforms && ctx.renderer._uniforms.viewport) {
          ctx.gl.uniform2f(ctx.renderer._uniforms.viewport, 7, 9);
        }
      },
    },
  }));
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(hookCalls, 1);
    const renderer = boot.runtimeHandle.renderer;
    assert.ok(drawStates.length >= 1, 'AIR1 UI draw calls were submitted after the hook');
    for (const state of drawStates) {
      assert.equal(state.vao, renderer.vao, 'UI draw binds the renderer VAO, not the hook VAO');
      assert.equal(state.program, renderer.program, 'UI draw uses the renderer program');
      assert.deepEqual(state.blendFunc.slice(0, 2), [gl.ONE, gl.ONE_MINUS_SRC_ALPHA], 'UI draw uses premultiplied-alpha blend');
      assert.deepEqual(state.viewport, [0, 0, 640, 480], 'UI draw restores the renderer viewport');
    }
    assert.deepEqual(gl.state.uniform_uViewport, [640, 480], 'uViewport uniform is re-applied after the hook');
    assert.deepEqual(gl.state.uniform_uDpr, 1);
    assert.notEqual(gl.state.boundVao, hookVao);
    assert.notEqual(gl.state.currentProgram, hookProgram);
  } finally {
    boot.dispose();
  }
});

test('P1-5 host screen canvas backing store and CSS box match viewport x DPR at init and on resize', async () => {
  const envBundle = createFakeEnv({ width: 1000, height: 900, dpr: 2 });
  const fetchTable = createFetchTable({ [BASE]: '<html><body><div id="x">x</div></body></html>' });
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
  }));
  try {
    await boot.init();
    const canvas = envBundle.screenCanvas;
    assert.equal(boot.screenCanvas, canvas);
    assert.equal(canvas.width, 2000, 'backing width = round(1000 * 2)');
    assert.equal(canvas.height, 1800, 'backing height = round(900 * 2)');
    assert.equal(canvas.style.width, '1000px');
    assert.equal(canvas.style.height, '900px');
    assert.equal(canvas.style.position, 'fixed');
    assert.equal(canvas.style.left, '0px');
    assert.equal(canvas.style.top, '0px');
    const diag = boot.getDiagnostics();
    assert.deepEqual(diag.screenCanvas, {
      width: 2000, height: 1800, cssWidth: '1000px', cssHeight: '900px', dpr: 2, cssApplied: true,
    });
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));

    envBundle.setViewport({ width: 800, height: 600 });
    const listeners = envBundle.windowListeners.get('resize') || [];
    assert.ok(listeners.length >= 1, 'BrowserHost subscribed a window resize listener');
    for (const fn of listeners.slice()) fn({ type: 'resize' });
    assert.deepEqual(boot.viewport, { width: 800, height: 600, dpr: 2 });
    assert.equal(canvas.width, 1600);
    assert.equal(canvas.height, 1200);
    assert.equal(canvas.style.width, '800px');
    assert.equal(canvas.style.height, '600px');
    assert.equal(boot.getDiagnostics().screenCanvas.width, 1600);
    assert.equal(boot.window.innerWidth, 800);
    assert.equal(boot.window.innerHeight, 600);
  } finally {
    boot.dispose();
  }
});

test('P1-5 injected hosts also get screen canvas sizing at init and on host resize', async () => {
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl, width: 320, height: 200, dpr: 2 });
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    viewport: { width: 320, height: 200, dpr: 2 },
    options: { html: '<html><body><p>x</p></body></html>', deps: { createAssembly: stubAssembly } },
  }));
  try {
    await boot.init();
    const screen = hostBundle.host.getScreenCanvas();
    assert.equal(screen.width, 640);
    assert.equal(screen.height, 400);
    assert.equal(screen.style.width, '320px');
    assert.equal(screen.style.height, '200px');
    hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
    assert.equal(screen.width, 500);
    assert.equal(screen.height, 300);
    assert.equal(screen.style.width, '500px');
    assert.equal(screen.style.height, '300px');
    assert.equal(boot.getDiagnostics().screenCanvas.width, 500);
    assert.equal(boot.getDiagnostics().screenCanvas.cssHeight, '300px');
  } finally {
    boot.dispose();
  }
});

test('P1-5 contextAttributes/canvas/gl host options are forwarded to createBrowserHost', async () => {
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  const calls = [];
  const fakeCanvas = { id: 'injected-canvas' };
  const fakeGl = { id: 'injected-gl' };
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: '<html><body><p>hostopts</p></body></html>' }).fetchText,
    options: {
      contextAttributes: { antialias: true, depth: true },
      canvas: fakeCanvas,
      hostOptions: { gl: fakeGl },
      deps: {
        createBrowserHost(env, hostOptions) {
          calls.push({ env, hostOptions, argc: arguments.length });
          return hostBundle.host;
        },
        createAssembly: createStubAssemblyFactory(),
      },
    },
  }));
  try {
    await boot.init();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].argc, 2);
    assert.equal(calls[0].env, envBundle.env);
    assert.deepEqual(calls[0].hostOptions, {
      gl: fakeGl,
      contextAttributes: { antialias: true, depth: true },
      canvas: fakeCanvas,
    });
    assert.equal(boot.screenCanvas, hostBundle.host.getScreenCanvas());
  } finally {
    boot.dispose();
  }
});

test('P1-6 dispose racing an in-flight createAssembly disposes the created assembly once and aborts init as DISPOSED', async () => {
  const envBundle = createFakeEnv();
  let releaseAssembly = null;
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  let disposeCalls = 0;
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><div id="x">x</div></body></html>',
      deps: {
        createAssembly: async () => {
          enteredResolve();
          await new Promise((resolve) => { releaseAssembly = resolve; });
          return {
            version: 'stub/1',
            renderFrame() { return { rendered: true }; },
            dispose() { disposeCalls += 1; },
          };
        },
      },
    },
  }));
  const p = boot.init();
  await entered;
  const disposeResult = boot.dispose();
  assert.equal(disposeResult.disposed, true);
  assert.equal(disposeResult.alreadyDisposed, false);
  assert.equal(boot.disposed, true);
  assert.equal(boot.webhost.disposed, true);
  assert.equal(boot.canvasBackend.getStats().disposed, true);
  assert.equal(boot.doc._layoutProvider, null);
  releaseAssembly();
  await assert.rejects(p, (err) => {
    assert.equal(err.name, 'AirWebBootError');
    assert.equal(err.code, CODES.DISPOSED);
    return true;
  });
  assert.equal(disposeCalls, 1, 'assembly created after dispose is disposed exactly once');
  assert.equal(boot.state, 'disposed');
  assert.equal(boot.getDiagnostics().state, 'disposed');
  const second = boot.dispose();
  assert.equal(second.alreadyDisposed, true);
  assert.equal(disposeCalls, 1);
});

test('P1-6 dispose while awaiting assembly readiness disposes the assembly once and aborts init as DISPOSED', async () => {
  const envBundle = createFakeEnv();
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  let disposeCalls = 0;
  let created = false;
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><div id="y">y</div></body></html>',
      deps: {
        createAssembly: () => {
          created = true;
          return {
            version: 'stub/1',
            ready,
            renderFrame() { return { rendered: true }; },
            dispose() { disposeCalls += 1; },
          };
        },
      },
    },
  }));
  const p = boot.init();
  for (let i = 0; i < 50 && !created; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(created, true);
  await new Promise((resolve) => setImmediate(resolve));
  const disposed = boot.dispose();
  assert.equal(disposed.disposed, true);
  resolveReady({ ok: true, loaded: false, family: 'font', error: null });
  await assert.rejects(p, (err) => err.code === CODES.DISPOSED);
  assert.equal(disposeCalls, 1);
  boot.dispose();
  assert.equal(disposeCalls, 1);
});

test('P1-6 dispose during an in-flight prebake rules fetch aborts init as DISPOSED without creating the assembly', async () => {
  const envBundle = createFakeEnv();
  let resolveRules;
  let rulesRequested = false;
  let factoryCalls = 0;
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: (url) => (url === BASE
      ? Promise.resolve('<html><body><p>css</p></body></html>')
      : Promise.reject(new Error(`404 ${url}`))),
    fetchBytes(url) {
      rulesRequested = true;
      void url;
      return new Promise((resolve) => { resolveRules = resolve; });
    },
    options: {
      deps: {
        createAssembly: () => {
          factoryCalls += 1;
          throw new Error('assembly must not be created after dispose');
        },
      },
    },
  }));
  const p = boot.init();
  for (let i = 0; i < 50 && !rulesRequested; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rulesRequested, true);
  assert.ok(resolveRules);
  boot.dispose();
  resolveRules(new Uint8Array(0));
  await assert.rejects(p, (err) => err.code === CODES.DISPOSED);
  assert.equal(factoryCalls, 0);
  assert.equal(boot.webhost, null, 'webhost was never created before the rules fetch settled');
  assert.equal(boot.canvasBackend.getStats().disposed, true);
  assert.equal(boot.inputBridge, null, 'input bridge was not created after dispose interrupted prebake rules loading');
  assert.equal(boot.doc._layoutProvider, null);
  assert.equal(boot.state, 'disposed');
});

test('unified path picks up a canvas/context created after init on the same shared WebGL2 pipeline', async () => {
  const html = '<html><body><div id="app">x</div><script>late</script></body></html>';
  const evaluator2d = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__made = false;
      win.__loop = () => {
        if (win.__made) return;
        win.__made = true;
        const canvas = win.document.createElement('canvas');
        canvas.id = 'late';
        canvas.width = 40;
        canvas.height = 20;
        win.document.body.appendChild(canvas);
        win.__ctx = canvas.getContext('2d');
        win.__ctx.fillRect(0, 0, 4, 4);
      };
      win.requestAnimationFrame(win.__loop);
    },
  });
  const presenterStub = createStubPresenterFactory();
  const stubAssembly = createStubAssemblyFactory();
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot(wrapBootForKernel({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator2d.evaluate,
      deps: { createAssembly: stubAssembly, createPresenter: presenterStub },
    },
  }));
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.detectedMode, 'webgl2');
    assert.equal(presenterStub.instances.length, 0);
    const result = boot.render(16);
    assert.equal(result.mode, 'webgl2');
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, true);
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.detectedMode, 'webgl2');
    assert.equal(presenterStub.instances.length, 1);
    assert.equal(boot.presenter, presenterStub.instances[0]);
    assert.equal(boot.getDiagnostics().modeSwitches, 0, 'no mode machine: the unified scene pass picks up the canvas node');
  } finally {
    boot.dispose();
  }

  const evaluatorGl = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__made = false;
      win.__loop = () => {
        if (win.__made) return;
        win.__made = true;
        const canvas = win.document.createElement('canvas');
        canvas.id = 'late-gl';
        win.document.body.appendChild(canvas);
        win.__gl = canvas.getContext('webgl2');
      };
      win.requestAnimationFrame(win.__loop);
    },
  });
  const stub2 = createStubAssemblyFactory();
  const envBundle2 = createFakeEnv();
  const boot2 = createAirGameBoot(wrapBootForKernel({
    env: envBundle2.env,
    baseUrl: undefined,
    options: { html, evaluator: evaluatorGl.evaluate, deps: { createAssembly: stub2 } },
  }));
  try {
    await boot2.init();
    assert.equal(boot2.mode, 'webgl2');
    const result = boot2.render(16);
    assert.equal(result.mode, 'webgl2');
    assert.equal(result.rendered, true);
    assert.equal(boot2.mode, 'webgl2');
    assert.equal(boot2.noClearMode, true, 'late WebGL2 binding adopts the no-clear shared overlay path');
    assert.equal(boot2.presenter, null);
    assert.equal(stub2.instances[0].record.beginFrameOptions[0].clear, false, 'late WebGL2 canvas is seen before beginFrame clears (deferred in-frame drain)');
    assert.equal(boot2.getDiagnostics().modeSwitches, 0);
    assert.equal(boot2.window.__gl, envBundle2.gl);
    boot2.render(32);
    assert.equal(stub2.instances[0].record.beginFrameOptions[1].clear, false, 'subsequent frames keep the no-clear shared pass');
  } finally {
    boot2.dispose();
  }
});

test('single-tree edges: style elements stay in the document, moved/removed nodes update in place and kernel resolves live nodes', () => {
  const live = buildDocumentFromHtml('<html><head><style>.a{color:red}</style></head><body><div id="a"><span id="s">s</span></div><div id="b"></div></body></html>');
  const VP = { width: 800, height: 600 };
  const resolver = createKernelTestHarness(
    compileCssTextsToRules(['.a{color:red}', '.btn{color:rgb(10, 20, 30)}', '.btn:hover{color:rgb(200, 10, 10)}']).rules,
  );

  assert.equal(live.querySelectorAll('style').length, 1, 'style elements remain in the single document');
  const extraStyle = live.createElement('style');
  extraStyle.textContent = '.x{color:blue}';
  live.head.appendChild(extraStyle);
  assert.equal(live.querySelectorAll('style').length, 2, 'script-added style elements stay in the live document');

  const btn = live.createElement('button');
  btn.setAttribute('id', 'btn');
  btn.className = 'btn';
  btn.textContent = 'Go';
  live.body.appendChild(btn);
  const span = live.getElementById('s');
  const a = live.getElementById('a');
  const b = live.getElementById('b');
  b.appendChild(span);
  a.setAttribute('data-state', 'open');
  const gone = live.createElement('em');
  gone.setAttribute('id', 'gone');
  a.appendChild(gone);
  a.removeChild(gone);

  assert.equal(live.getElementById('btn'), btn);
  assert.equal(b.contains(span), true, 'moved node lives under its new parent on the same document');
  assert.equal(a.contains(span), false);
  assert.equal(a.contains(gone), false);
  assert.equal(a.getAttribute('data-state'), 'open');
  assert.equal(live.getElementById('gone'), null);

  resolver.resolveTree(live.documentElement, { viewport: VP });
  const aRow = resolver.getStyleRecordV2(a);
  assert.ok(aRow instanceof Uint32Array && aRow.length === 128, 'resolveTree resolves the live nodes to 128-word v2 rows');
  const base = resolver.resolveNode(btn, { viewport: VP });
  assert.ok(base instanceof Uint32Array && base.length === 128, 'resolveNode resolves the element on the same document');
  assert.ok(Math.abs(readRecordF32(base, STYLE_V2_PAINT_WORD.COLOR_R) - 10 / 255) < 1e-4);
  btn.setPseudoState('hover', true);
  // The kernel caches one snapshot per context key; invalidateAll() clears it
  // so the next resolve reads the mutated node._pseudo state.
  resolver.invalidateAll();
  const hovered = resolver.resolveNode(btn, { viewport: VP });
  assert.notEqual(hovered, base);
  assert.ok(Math.abs(readRecordF32(hovered, STYLE_V2_PAINT_WORD.COLOR_R) - 200 / 255) < 1e-4, 'hover rule applies from node._pseudo');
  assert.equal(resolver.getStyleRecordV2(btn), hovered);
  resolver.dispose();
});
