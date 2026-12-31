import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  GL_SOURCE_UPLOAD_METHODS,
  glSourceArgIndex,
  installGlSourceUnwrap,
  resolveGlUploadSource,
} from '../../src/air-web-boot/gl-sources.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  buildScenePassGraph,
  collectRootNodeIds,
  sliceDrawPlanView,
} from '../../src/air-web-boot/scene-pass-graph.mjs';
import {
  buildTestTtf,
  createFakeEnv,
  createFetchTable,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory as createBaseStubAssemblyFactory,
  createStubPresenterFactory,
  readCoreWasm,
  readFontShaperWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_WASM = readCoreWasm();
const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
)));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

test.before(() => {
  setInlineCoreAdapterProvider(() => INLINE_CORE_ADAPTER);
});

test.after(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
});

function extractStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(String(html || ''))) !== null) out.push(match[1]);
  return out;
}

function realAssemblyBootOptions(html, extra = {}) {
  const baked = bakeCssTextsToPrecompiledTable(extractStyleTexts(html));
  return {
    precompiledRules: baked.bytes,
    keyframes: baked.keyframes,
    coreWasm: CORE_WASM,
    ...extra,
  };
}

// Single-tree stub: the assembly owns the live document the boot created
// (`assemblyOptions.doc`), and layout nodes are keyed by that document's nodes.
function createStubAssemblyFactory(options = {}) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const liveDoc = assemblyOptions && assemblyOptions.doc ? assemblyOptions.doc : null;
    const customBuilder = options && typeof options.buildLayoutNodes === 'function' ? options.buildLayoutNodes : null;
    const patched = {
      ...(options || {}),
      buildLayoutNodes(assemblyDoc, root, ctx) {
        const doc = liveDoc || assemblyDoc;
        if (customBuilder) return customBuilder(doc, root, ctx);
        const nodes = new Map();
        if (doc && doc.body) {
          nodes.set(doc.documentElement, { x: 0, y: 0, w: 800, h: 600 });
          nodes.set(doc.body, { x: 0, y: 0, w: 800, h: 600 });
        }
        return nodes;
      },
    };
    const base = createBaseStubAssemblyFactory(patched);
    const handle = await base(assemblyOptions);
    if (liveDoc) {
      handle.doc = liveDoc;
      handle.root = liveDoc.documentElement;
    }
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function makeVirtualCanvas(id = 'game') {
  return {
    __virtual: true,
    tagName: 'CANVAS',
    id,
    width: 64,
    height: 32,
    _attrs: new Map(),
    getContext() { return null; },
  };
}

function makeHostCanvasStub(label = 'host') {
  return { __hostCanvas: label, getContext() { return null; }, width: 64, height: 32 };
}

test('gl-sources: glSourceArgIndex resolves the WebIDL source position for every upload overload', () => {
  assert.deepEqual([...GL_SOURCE_UPLOAD_METHODS], ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D']);
  assert.equal(glSourceArgIndex('texImage2D', 6), 5);
  assert.equal(glSourceArgIndex('texImage2D', 9), 8);
  assert.equal(glSourceArgIndex('texImage2D', 10), 8);
  assert.equal(glSourceArgIndex('texImage2D', 5), -1);
  assert.equal(glSourceArgIndex('texSubImage2D', 7), 6);
  assert.equal(glSourceArgIndex('texSubImage2D', 9), 8);
  assert.equal(glSourceArgIndex('texSubImage2D', 8), -1);
  assert.equal(glSourceArgIndex('texImage3D', 10), 9);
  assert.equal(glSourceArgIndex('texImage3D', 11), 9);
  assert.equal(glSourceArgIndex('texImage3D', 15), -1);
  assert.equal(glSourceArgIndex('texSubImage3D', 11), 10);
  assert.equal(glSourceArgIndex('texSubImage3D', 12), 10);
  assert.equal(glSourceArgIndex('texSubImage3D', 15), -1);
  assert.equal(glSourceArgIndex('readPixels', 7), -1);
  assert.equal(glSourceArgIndex('texImage2D', -1), -1);
  assert.equal(glSourceArgIndex(null, 6), -1);
});

test('gl-sources: resolveGlUploadSource unwraps mapped virtual canvases and leaves other sources untouched', () => {
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  const backend = {
    getHostCanvas(source) {
      return source === virtualCanvas ? hostCanvas : null;
    },
  };
  assert.equal(resolveGlUploadSource(virtualCanvas, backend), hostCanvas);
  const typed = new Uint8Array(8);
  assert.equal(resolveGlUploadSource(typed, backend), typed);
  assert.equal(resolveGlUploadSource(hostCanvas, backend), hostCanvas);
  assert.equal(resolveGlUploadSource(null, backend), null);
  assert.equal(resolveGlUploadSource(virtualCanvas, null), virtualCanvas);
  const throwingBackend = { getHostCanvas() { throw new Error('disposed'); } };
  assert.equal(resolveGlUploadSource(virtualCanvas, throwingBackend), virtualCanvas);
});

test('gl-sources: installGlSourceUnwrap wraps upload methods, unwraps inline, counts, and is idempotent', () => {
  const calls = [];
  const makeGl = () => ({
    texImage2D(...args) { calls.push(['texImage2D', args]); return 'img2d'; },
    texSubImage2D(...args) { calls.push(['texSubImage2D', args]); return 'sub2d'; },
    texImage3D(...args) { calls.push(['texImage3D', args]); return 'img3d'; },
    texSubImage3D(...args) { calls.push(['texSubImage3D', args]); return 'sub3d'; },
    bindTexture() {},
  });
  const gl = makeGl();
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  const backend = { getHostCanvas: (source) => (source === virtualCanvas ? hostCanvas : null) };
  const first = installGlSourceUnwrap(gl, backend);
  assert.equal(first.installed, true);
  assert.deepEqual(first.methods.slice().sort(), ['texImage2D', 'texImage3D', 'texSubImage2D', 'texSubImage3D']);
  const second = installGlSourceUnwrap(gl, backend);
  assert.equal(second, first, 'repeat install returns the same live result record');
  assert.equal(gl.bindTexture.name, 'bindTexture', 'unrelated GL methods stay untouched');

  const target = 0x0de1;
  assert.equal(gl.texImage2D(target, 0, 0x1908, 0x1908, 0x1401, virtualCanvas), 'img2d');
  const sixArgs = calls[calls.length - 1][1];
  assert.equal(sixArgs[5], hostCanvas);
  assert.equal(sixArgs.length, 6);

  const pixels = new Uint8Array(16);
  gl.texImage2D(target, 0, 0x1908, 2, 2, 0, 0x1908, 0x1401, pixels);
  assert.equal(calls[calls.length - 1][1][8], pixels, 'pixel-array overload passes through');

  gl.texSubImage2D(target, 0, 0, 0, 0x1908, 0x1401, virtualCanvas);
  assert.equal(calls[calls.length - 1][1][6], hostCanvas);
  gl.texSubImage2D(target, 0, 0, 0, 64, 32, 0x1908, 0x1401, virtualCanvas);
  assert.equal(calls[calls.length - 1][1][8], hostCanvas);
  gl.texSubImage2D(target, 0, 0, 0, 64, 32, 0x1908, 0x1401, hostCanvas);
  assert.equal(calls[calls.length - 1][1][8], hostCanvas);

  gl.texImage3D(target, 0, 0x1908, 4, 4, 4, 0, 0x1908, 0x1401, virtualCanvas);
  assert.equal(calls[calls.length - 1][1][9], hostCanvas);
  gl.texSubImage3D(target, 0, 0, 0, 0, 4, 4, 4, 0x1908, 0x1401, virtualCanvas);
  assert.equal(calls[calls.length - 1][1][10], hostCanvas);

  assert.equal(first.stats.wrappedCalls, 7);
  assert.equal(first.stats.unwrappedSources, 5);
  assert.equal(first.stats.backendErrors, 0);
});

test('gl-sources: installGlSourceUnwrap returns not-installed for invalid context/backend and skips missing methods', () => {
  assert.deepEqual(installGlSourceUnwrap(null, {}).installed, false);
  assert.equal(installGlSourceUnwrap({}, null).installed, false);
  const gl = { texSubImage2D(...args) { return args.length; } };
  const backend = { getHostCanvas: () => null };
  const result = installGlSourceUnwrap(gl, backend);
  assert.equal(result.installed, true);
  assert.deepEqual(result.methods, ['texSubImage2D']);
  const frozen = Object.freeze({ texImage2D() {} });
  const frozenResult = installGlSourceUnwrap(frozen, backend);
  assert.equal(frozenResult.installed, false);
  assert.equal(frozenResult.stats.backendErrors >= 1, true);
});

test('scene-pass-graph: insertion index counts the leading root html/body items before the canvas', () => {
  const htmlNode = { nodeId: 10, tagName: 'HTML', childNodes: [], parentNode: null };
  const bodyNode = { nodeId: 11, tagName: 'BODY', childNodes: [], parentNode: htmlNode };
  const canvasNode = { nodeId: 12, tagName: 'CANVAS', childNodes: [], parentNode: bodyNode };
  htmlNode.childNodes.push(bodyNode);
  bodyNode.childNodes.push(canvasNode);
  const doc = { documentElement: htmlNode, body: bodyNode };
  const rootIds = collectRootNodeIds(doc);
  assert.deepEqual([...rootIds].sort((a, b) => a - b), [10, 11]);
  const items = [
    { nodeId: 10, role: 'background' },
    { nodeId: 11, role: 'background' },
    { nodeId: 12, role: 'box' },
    { nodeId: 11, role: 'border', pseudo: '::after' },
  ];
  const graph = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvasNode, gameKind: '2d' });
  assert.equal(graph.insertionIndex, 2);
  assert.deepEqual(graph.passes.map((p) => p.kind), ['dom', 'game2d', 'dom']);
  const noCanvas = buildScenePassGraph({ doc, plan: { items }, mainCanvas: null, gameKind: 'none' });
  assert.equal(noCanvas.insertionIndex, 0);
  assert.equal(collectRootNodeIds(null).size, 0);
  assert.equal(collectRootNodeIds({ documentElement: {}, body: null }).size, 0);
  assert.deepEqual([...collectRootNodeIds({ documentElement: { id: 4 }, body: { nodeId: 5 } })].sort(), [4, 5]);
});

test('scene-pass-graph: sliceDrawPlanView slices instances and mirrors', () => {
  const stride = INSTANCE_STRIDE_FLOATS;
  assert.equal(stride, 44, 'instance stride is 44 floats (aRadiusY appended by M1492)');
  const instances = new Float32Array(4 * stride);
  for (let i = 0; i < instances.length; i += 1) instances[i] = i;
  const items = [{ nodeId: 1 }, { nodeId: 2 }, { nodeId: 3 }, { nodeId: 4 }];
  const plan = { items, instances, count: 4, instanceCount: 4, textures: { t: 1 }, gradTable: { g: 1 } };
  const packed = { buffer: instances, instanceCount: 4, strideFloats: stride, floatLength: 4 * stride, byteLength: 4 * stride * 4, gradTable: { g: 1 } };
  const view = sliceDrawPlanView({ ...plan, packed }, packed, 2, 4);
  assert.equal(view.plan.items.length, 2);
  assert.deepEqual(view.plan.items.map((i) => i.nodeId), [3, 4]);
  assert.equal(view.plan.count, 2);
  assert.equal(view.plan.instanceCount, 2);
  assert.equal(view.plan.instances.length, 2 * stride);
  assert.equal(view.plan.instances[0], 2 * stride);
  assert.equal(view.plan.textures, plan.textures);
  assert.equal(view.plan.gradTable, plan.gradTable);
  assert.equal(view.packed.instanceCount, 2);
  assert.equal(view.packed.buffer.length, 2 * stride);
  assert.equal(view.packed.floatLength, 2 * stride);
  assert.equal(view.packed.byteLength, 2 * stride * 4);
  assert.equal(view.packed.gradTable, packed.gradTable);
  assert.equal(packed.instanceCount, 4, 'source pack is not mutated');
});

test('scene-pass-graph: slice views drop full-plan batches and keep only below-canvas items before the game node', () => {
  const stride = INSTANCE_STRIDE_FLOATS;
  const items = [{ nodeId: 10 }, { nodeId: 11 }, { nodeId: 12 }, { nodeId: 13 }];
  const instances = new Float32Array(items.length * stride);
  const batches = [{ firstInstance: 0, count: items.length }];
  const batchesInfo = { batches };
  const plan = { items, instances, count: items.length, instanceCount: items.length, packed: null, batches, batchesInfo };
  const packed = { buffer: instances, instanceCount: items.length, strideFloats: stride, floatLength: items.length * stride, byteLength: items.length * stride * 4, batches, batchesInfo };
  const suffix = sliceDrawPlanView(plan, packed, 2, 4);
  assert.equal('batches' in suffix.plan, false, 'full-plan batches are omitted from the sliced plan');
  assert.equal('batchesInfo' in suffix.plan, false, 'full-plan batchesInfo is omitted from the sliced plan');
  assert.equal('batches' in suffix.packed, false, 'full-plan batches are omitted from the sliced pack');
  assert.equal('batchesInfo' in suffix.packed, false, 'full-plan batchesInfo is omitted from the sliced pack');
  assert.equal(suffix.plan.packed.batches, undefined, 'plan.packed points at the sliced pack view without batches');
  assert.equal(suffix.packed.instanceCount, 2);
  assert.equal(suffix.packed.buffer.length, 2 * stride);
  assert.equal(plan.batches, batches, 'source plan batches survive');
  assert.equal(packed.batches, batches, 'source pack batches survive');
});

test('W3.2: initial and script-added external stylesheets are never fetched or compiled', async () => {
  const log = [];
  const base = 'https://games.test/prefetch/';
  const html = [
    '<html><head><link rel="stylesheet" href="css/a.css"></head>',
    '<body><canvas id="c"></canvas><script src="game.js"></script></body></html>',
  ].join('');
  const files = {
    [base]: html,
    [`${base}css/a.css`]: '.a{color:red}',
    [`${base}css/late.css`]: '.late{outline:0}',
    [`${base}game.js`]: 'boot()',
  };
  const fetchText = (url) => {
    log.push(`text:${url}`);
    if (!(url in files)) return Promise.reject(new Error(`404 ${url}`));
    return Promise.resolve(files[url]);
  };
  const fetchBytes = (url) => {
    log.push(`bytes:${url}`);
    if (!(url in files)) return Promise.reject(new Error(`404 ${url}`));
    return Promise.resolve(Uint8Array.from(Buffer.from(files[url], 'utf8')));
  };
  const evaluator = createRecordingEvaluator({
    run(record) {
      log.push('eval:game.js');
      const link = record.win.document.createElement('link');
      link.setAttribute('rel', 'stylesheet');
      link.setAttribute('href', 'css/late.css');
      record.win.document.head.appendChild(link);
    },
  });
  const stub = createStubAssemblyFactory();
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: base,
    fetchText,
    fetchBytes,
    options: { evaluator: evaluator.evaluate, deps: { createAssembly: stub } },
  });
  try {
    await boot.init();
    assert.equal(log.some((entry) => entry.includes('css/a.css')), false, 'initial stylesheet never fetched');
    assert.equal(log.some((entry) => entry.includes('css/late.css')), false, 'script-added stylesheet never fetched');
    assert.ok(log.includes('eval:game.js'), 'scripts still execute');
    assert.deepEqual(boot.cssTexts, [], 'no runtime CSS text collection');
    assert.deepEqual(boot.cssSources, []);
    assert.equal(boot.getDiagnostics().css.textCount, 0);
    assert.equal(boot.getDiagnostics().css.prebaked, true);
    const assemblyOptions = stub.instances[0].record.options;
    assert.deepEqual(assemblyOptions.cssTexts, []);
    assert.ok(assemblyOptions.precompiledRules, 'precompiled rules reach the assembly');
  } finally {
    boot.dispose();
  }
});

test('W3.2: a missing external stylesheet never fails the boot; scripts still run', async () => {
  const base = 'https://games.test/prefetch-fail/';
  const html = '<html><head><link rel="stylesheet" href="css/missing.css"></head><body><canvas id="c"></canvas><script src="g.js"></script></body></html>';
  let evals = 0;
  const fetchText = (url) => {
    if (url === base) return Promise.resolve(html);
    if (url.endsWith('g.js')) return Promise.resolve('run()');
    return Promise.reject(new Error(`404 ${url}`));
  };
  const fetchBytes = (url) => fetchText(url).then((text) => Uint8Array.from(Buffer.from(text, 'utf8')));
  const stub = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: base,
    fetchText,
    fetchBytes,
    options: {
      evaluator: () => { evals += 1; },
      deps: { createAssembly: stub },
    },
  });
  try {
    await boot.init();
    assert.equal(evals, 1, 'scripts still run');
    assert.equal(stub.instances.length, 1, 'assembly created despite missing stylesheet');
    assert.deepEqual(boot.cssTexts, []);
  } finally {
    boot.dispose();
  }
});

test('real assembly canvas2d: initial layout + resize notification resizes the game canvas to the viewport', async () => {
  const html = [
    '<html><head><style>',
    'html,body{margin:0;height:100%;overflow:hidden}body{background:#05080f}',
    '#app{position:fixed;inset:0}#game{display:block;width:100%;height:100%}',
    '.hud{position:absolute;left:10px;top:10px;width:120px;height:30px;background:#ff0000}',
    '</style></head>',
    '<body><div id="app"><canvas id="game"></canvas><div class="hud">hi</div></div><script>boot</script></body></html>',
  ].join('');
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const resizeSeen = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('game');
      win.__ctx = canvas.getContext('2d');
      const resize = () => {
        resizeSeen.push({ clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight, innerWidth: win.innerWidth });
        canvas.width = Math.max(1, Math.floor(canvas.clientWidth));
        canvas.height = Math.max(1, Math.floor(canvas.clientHeight));
      };
      win.__atScript = { clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight };
      resize();
      win.addEventListener('resize', resize);
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      html,
      ...realAssemblyBootOptions(html),
      viewport: { width: 1000, height: 900, dpr: 1 },
      evaluator: evaluator.evaluate,
    },
  });
  try {
    await boot.init();
    assert.deepEqual(boot.window.__atScript, { clientWidth: 0, clientHeight: 0 }, 'scripts still run before the assembly lays out');
    assert.equal(resizeSeen.length, 2, 'top-level resize plus init notify');
    assert.deepEqual(resizeSeen[1], { clientWidth: 1000, clientHeight: 900, innerWidth: 1000 });
    assert.equal(boot.doc.getElementById('game').width, 1000, 'canvas backing sized from the initial layout resize notify');
    assert.equal(boot.doc.getElementById('game').height, 900);
    assert.deepEqual(boot.initialLayout, { mode: 'webgl2', layoutRan: true, resizeNotified: true });
    assert.deepEqual(boot.getDiagnostics().initialLayout, { mode: 'webgl2', layoutRan: true, resizeNotified: true });
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.uploaded, true);
    assert.equal(first.upload.width, 1000);
    assert.equal(first.upload.height, 900);
  } finally {
    boot.dispose();
  }
});

test('real assembly canvas2d: root-only render plan draws root backgrounds before present and skips the suffix', async () => {
  const html = [
    '<html><head><style>',
    'html,body{margin:0;height:100%;overflow:hidden}body{background:#102030}',
    '#game{display:block;width:100%;height:100%}',
    '#menu,.hud{display:none}',
    '</style></head>',
    '<body><canvas id="game"></canvas><div id="menu">menu</div><div class="hud">hud</div><script>paint</script></body></html>',
  ].join('');
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const snapshots = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__ctx = win.document.getElementById('game').getContext('2d');
      win.__ctx.fillStyle = '#22aa44';
      win.__ctx.fillRect(0, 0, 10, 10);
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      html,
      ...realAssemblyBootOptions(html),
      viewport: { width: 1000, height: 900, dpr: 1 },
      evaluator: evaluator.evaluate,
      present() {
        snapshots.push(gl.state.draws.map((d) => ({ ...d })));
      },
    },
  });
  try {
    await boot.init();
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, true);
    assert.equal(snapshots.length, 1);
    const drawsAtPresent = snapshots[0];
    assert.ok(drawsAtPresent.length > 0, 'root html/body background draws before present');
    const rootInstances = drawsAtPresent.reduce((sum, d) => sum + (d.type === 'drawArraysInstanced' ? d.instances : 0), 0);
    assert.ok(rootInstances >= 1, `expected root background instances before present, got ${rootInstances}`);
    assert.equal(
      gl.state.draws.length,
      drawsAtPresent.length,
      'root-only plan has no suffix draws after present (body background cannot paint over the texture)',
    );
  } finally {
    boot.dispose();
  }
});

test('real assembly canvas2d: game texture presents after root body background and before remaining UI', async () => {
  const html = [
    '<html><head><style>',
    'html,body{margin:0;height:100%;overflow:hidden}body{background:#05080f}',
    '#app{position:fixed;inset:0}#game{display:block;width:100%;height:100%}',
    '.hud{position:absolute;left:10px;top:10px;width:120px;height:30px;background:#ff0000}',
    '</style></head>',
    '<body><div id="app"><canvas id="game"></canvas><div class="hud">hi</div></div><script>paint</script></body></html>',
  ].join('');
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const snapshots = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__ctx = record.win.document.getElementById('game').getContext('2d');
      record.win.__ctx.fillRect(0, 0, 10, 10);
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      html,
      ...realAssemblyBootOptions(html),
      viewport: { width: 1000, height: 900, dpr: 1 },
      evaluator: evaluator.evaluate,
      present() {
        snapshots.push(gl.state.draws.map((d) => ({ ...d })));
      },
    },
  });
  try {
    await boot.init();
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, true);
    assert.equal(snapshots.length, 1);
    const drawsAtPresent = snapshots[0];
    assert.equal(drawsAtPresent.length, 1, 'only the root body background painted before present');
    assert.equal(drawsAtPresent[0].type, 'drawArraysInstanced');
    assert.equal(drawsAtPresent[0].instances, 1);
    assert.ok(gl.state.draws.length > 1, 'remaining UI items painted after present');
    const instancesAfterPresent = gl.state.draws
      .slice(drawsAtPresent.length)
      .reduce((sum, d) => sum + (d.type === 'drawArraysInstanced' ? d.instances : 0), 0);
    assert.ok(instancesAfterPresent >= 2, `expected hud background + text/glyph instances after present, got ${instancesAfterPresent}`);
    assert.equal(gl.state.draws[0].instances, 1);
  } finally {
    boot.dispose();
  }
});

test('real assembly canvas2d: page without root backgrounds presents before any UI draw', async () => {
  const html = [
    '<html><head><style>html,body{margin:0;height:100%}#game{display:block;width:100%;height:100%}',
    '.hud{position:absolute;left:10px;top:10px;width:120px;height:30px;background:#ff0000}</style></head>',
    '<body><canvas id="game"></canvas><div class="hud">hi</div><script>paint</script></body></html>',
  ].join('');
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const snapshots = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__ctx = record.win.document.getElementById('game').getContext('2d');
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      html,
      ...realAssemblyBootOptions(html),
      viewport: { width: 640, height: 480, dpr: 1 },
      evaluator: evaluator.evaluate,
      present() {
        snapshots.push(gl.state.draws.length);
      },
    },
  });
  try {
    await boot.init();
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.deepEqual(snapshots, [0], 'no root background items: texture presents right after clear');
    const instances = gl.state.draws.reduce((sum, d) => sum + (d.type === 'drawArraysInstanced' ? d.instances : 0), 0);
    assert.ok(instances >= 2, `UI draws happen after present (got ${instances} instances)`);
  } finally {
    boot.dispose();
  }
});

test('boot initial resize: stub assembly resize listener reads captured layout boxes; disabled option and dom-ui skip notify', async () => {
  const html = '<html><body><canvas id="game" style="width:100%;height:100%"></canvas><script>watch</script></body></html>';
  const make = (options = {}) => {
    const seen = [];
    const evaluator = createRecordingEvaluator({
      run(record) {
        const win = record.win;
        const canvas = win.document.getElementById('game');
        win.addEventListener('resize', () => {
          seen.push({ clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight });
        });
      },
    });
    const stub = createStubAssemblyFactory({
      buildLayoutNodes(assemblyDoc) {
        const nodes = new Map();
        const canvas = assemblyDoc.getElementById('game');
        nodes.set(assemblyDoc.documentElement, { x: 0, y: 0, w: 1000, h: 700 });
        nodes.set(assemblyDoc.body, { x: 0, y: 0, w: 1000, h: 700 });
        if (canvas) nodes.set(canvas, { x: 0, y: 0, w: 1000, h: 700 });
        return nodes;
      },
    });
    const envBundle = createFakeEnv();
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: undefined,
      viewport: { width: 1000, height: 700, dpr: 1 },
      options: { html, evaluator: evaluator.evaluate, deps: { createAssembly: stub }, ...options },
    });
    return { boot, seen, stub };
  };

  const first = make();
  try {
    await first.boot.init();
    assert.deepEqual(first.seen, [{ clientWidth: 1000, clientHeight: 700 }]);
    assert.equal(first.stub.instances[0].record.layoutTreeCalls, 1);
    assert.equal(first.boot.initialLayout.resizeNotified, true);
  } finally {
    first.boot.dispose();
  }

  const disabled = make({ notifyResizeOnInit: false });
  try {
    await disabled.boot.init();
    assert.deepEqual(disabled.seen, [], 'notifyResizeOnInit:false skips the init resize event');
    assert.deepEqual(disabled.boot.initialLayout, { mode: 'webgl2', layoutRan: false, resizeNotified: false });
    assert.equal(disabled.stub.instances[0].record.layoutTreeCalls, 0, 'initial layout is skipped too');
  } finally {
    disabled.boot.dispose();
  }

  const domUiSeen = [];
  const domUi = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html: '<html><body><div id="menu">m</div><script>watch</script></body></html>',
      evaluator: createRecordingEvaluator({
        run(record) {
          record.win.addEventListener('resize', () => domUiSeen.push('resize'));
        },
      }).evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await domUi.init();
    assert.equal(domUi.mode, 'webgl2');
    assert.deepEqual(domUiSeen, [], 'dom-ui mode does not dispatch an init resize event');
    assert.deepEqual(domUi.initialLayout, { mode: 'webgl2', layoutRan: false, resizeNotified: false });
  } finally {
    domUi.dispose();
  }
});

test('boot initial resize: window.onresize runs and throwing handler is recorded without failing init', async () => {
  const html = '<html><body><canvas id="game"></canvas><script>watch</script></body></html>';
  let onResizeCalls = 0;
  let listenerCalls = 0;
  let eventTypes = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.addEventListener('resize', (event) => {
        listenerCalls += 1;
        eventTypes.push(event && event.type);
      });
      win.onresize = (event) => {
        onResizeCalls += 1;
        eventTypes.push(event && event.type);
      };
    },
  });
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await boot.init();
    assert.equal(listenerCalls, 1);
    assert.equal(onResizeCalls, 1);
    assert.deepEqual(eventTypes, ['resize', 'resize']);
  } finally {
    boot.dispose();
  }

  const throwingEvaluator = createRecordingEvaluator({
    run(record) {
      record.win.onresize = () => { throw new Error('RESIZE_HANDLER_BOOM'); };
    },
  });
  const throwing = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: throwingEvaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await throwing.init();
    assert.equal(throwing.state, 'ready');
    assert.ok(throwing.getErrors().some((e) => /RESIZE_HANDLER_BOOM/.test(e.message) && e.phase === 'initial-resize'));
  } finally {
    throwing.dispose();
  }
});

test('real assembly webgl2-3d: shared native context uploads unwrap virtual canvases to host backing canvases', async () => {
  const html = '<html><body><canvas id="gl"></canvas><script>upload</script></body></html>';
  const gl = createMockGL2({});
  const imageCalls = [];
  const subCalls = [];
  gl.texImage2D = (...args) => { imageCalls.push(args); return true; };
  const originalSub = gl.texSubImage2D;
  gl.texSubImage2D = (...args) => { subCalls.push(args); return originalSub(...args); };
  const envBundle = createFakeEnv({ gl });
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const doc = win.document;
      const gameGl = doc.getElementById('gl').getContext('webgl2');
      win.__gl = gameGl;
      const offscreen = doc.createElement('canvas');
      offscreen.width = 64;
      offscreen.height = 32;
      const ctx = offscreen.getContext('2d');
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, 64, 32);
      win.__offscreen = offscreen;
      gameGl.texImage2D(gameGl.TEXTURE_2D, 0, gameGl.RGBA, gameGl.RGBA, gameGl.UNSIGNED_BYTE, offscreen);
      gameGl.texSubImage2D(gameGl.TEXTURE_2D, 0, 0, 0, gameGl.RGBA, gameGl.UNSIGNED_BYTE, offscreen);
      gameGl.texSubImage2D(gameGl.TEXTURE_2D, 0, 0, 0, 64, 32, gameGl.RGBA, gameGl.UNSIGNED_BYTE, offscreen);
      const pixels = new Uint8Array(64 * 32 * 4);
      gameGl.texSubImage2D(gameGl.TEXTURE_2D, 0, 0, 0, 64, 32, gameGl.RGBA, gameGl.UNSIGNED_BYTE, pixels);
      win.__pixels = pixels;
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: { html, ...realAssemblyBootOptions(html), evaluator: evaluator.evaluate },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.window.__gl, gl, 'shared context identity is preserved');
    assert.equal(boot.getSharedWebGLContext(), gl);
    const offscreen = boot.window.__offscreen;
    const hostCanvas = boot.canvasBackend.getHostCanvas(offscreen);
    assert.ok(hostCanvas, 'virtual canvas has a host backing canvas');
    assert.notEqual(hostCanvas, offscreen);
    assert.equal(imageCalls.length, 1);
    assert.equal(imageCalls[0][5], hostCanvas, '6-arg texImage2D source unwrapped to the host canvas');
    assert.ok(subCalls.length >= 3, 'three script uploads plus the renderer default gradient seed');
    assert.equal(subCalls[0][6], hostCanvas, '7-arg texSubImage2D source unwrapped');
    assert.equal(subCalls[1][8], hostCanvas, '9-arg texSubImage2D source unwrapped');
    assert.equal(subCalls[2][8], boot.window.__pixels, 'typed-array pixel source passes through untouched');
    for (const extra of subCalls.slice(3)) {
      assert.equal(ArrayBuffer.isView(extra[extra.length - 1]), true, 'non-source typed-array uploads pass through');
    }
    assert.equal(boot.glSourceUnwrap.installed, true);
    assert.ok(boot.glSourceUnwrap.stats.unwrappedSources >= 3);
    const diag = boot.getDiagnostics();
    assert.equal(diag.glSourceUnwrap.installed, true);
    assert.equal(diag.glSourceUnwrap.stats.unwrappedSources >= 3, true);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));
  } finally {
    boot.dispose();
  }
});

test('real assembly canvas2d: initial resize uploads the resized backing', async () => {
  const ttf = buildTestTtf();
  const html = [
    '<html><head><style>html,body{margin:0;height:100%}body{background:#05080f}#game{display:block;width:100%;height:100%}</style></head>',
    '<body><canvas id="game"></canvas><script>watch</script></body></html>',
  ].join('');
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('game');
      win.__ctx = canvas.getContext('2d');
      const resize = () => {
        canvas.width = Math.max(1, Math.floor(canvas.clientWidth));
        canvas.height = Math.max(1, Math.floor(canvas.clientHeight));
      };
      resize();
      win.addEventListener('resize', resize);
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      html,
      ...realAssemblyBootOptions(html),
      viewport: { width: 800, height: 600, dpr: 1 },
      evaluator: evaluator.evaluate,
    },
  });
  try {
    await boot.init();
    assert.equal(boot.doc.getElementById('game').width, 800);
    assert.equal(boot.doc.getElementById('game').height, 600);
    const result = boot.render(20);
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, true);
    assert.equal(result.upload.width, 800);
    assert.equal(result.upload.height, 600);
  } finally {
    boot.dispose();
  }
});
