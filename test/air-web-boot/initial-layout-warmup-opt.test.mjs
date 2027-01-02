import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createAirGameBoot as createCurrentAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  readCoreWasm,
} from './helpers.mjs';

const BASELINE_SHA = 'd502aa1cfbf4f3cce89b33993b61824aa411d7f9';
const SOURCE_REL = 'src/air-web-boot/boot.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const bootDir = join(repoRoot, 'src', 'air-web-boot');
const CURRENT_BOOT_SOURCE = readFileSync(join(repoRoot, SOURCE_REL), 'utf8');
const CORE_WASM = readCoreWasm();
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});

const CSS_TEXT = [
  'html,body{margin:0}',
  '#game{display:block;width:100%;height:100%}',
  '.card{font-size:20px;line-height:28px;letter-spacing:1px}',
  '.wide{font-size:32px;line-height:40px}',
].join('');
const HTML = `<html><head><style>${CSS_TEXT}</style></head><body><canvas id="game" style="width:100%;height:100%"></canvas><div id="a" class="card">alpha</div><div id="b" class="card">beta</div><div id="c" class="wide">gamma</div><script>watch</script></body></html>`;

const BAKED = bakeCssTextsToPrecompiledTable([CSS_TEXT]);
const TEST_FONT_ASSET = (() => {
  const codePoints = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) codePoints.push(cp);
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x05ec1735,
    codePoints,
    advancesUnits: codePoints.map(() => 500),
  });
})();

function rewriteBootSource(source) {
  return source
    .replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(bootDir, spec)).href}'`)
    .replace(/(import\s*\(\s*)(['"])(\.[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(bootDir, spec)).href}'`);
}

const tempDirs = [];
function loadBootModuleFromSource(source, tag) {
  const dir = mkdtempSync(join(tmpdir(), `m1091-boot-${tag}-`));
  tempDirs.push(dir);
  const file = join(dir, `boot-${tag}.mjs`);
  writeFileSync(file, rewriteBootSource(source), 'utf8');
  return import(pathToFileURL(file).href);
}

const baselineBootSource = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const baselineModulePromise = loadBootModuleFromSource(baselineBootSource, 'baseline');

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function replaceOnce(source, needle, replacement, label) {
  const idx = source.indexOf(needle);
  assert.notEqual(idx, -1, `mutation anchor must exist: ${label}`);
  assert.equal(source.indexOf(needle, idx + needle.length), -1, `mutation anchor must be unique: ${label}`);
  return source.slice(0, idx) + replacement + source.slice(idx + needle.length);
}

function defaultMeasure(text, style) {
  const fontSize = style && Number.isFinite(style.fontSize) ? style.fontSize : 16;
  const letterSpacing = style && Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0;
  const lineHeight = style && Number.isFinite(style.lineHeight) ? style.lineHeight : fontSize * 1.5;
  const width = text.length * (fontSize * 0.6 + letterSpacing);
  return {
    width,
    height: lineHeight,
    lines: [{ x: 0, y: 0, w: width, h: lineHeight }],
  };
}

function makeStyleResolverMock(doc, options = {}) {
  const calls = { resolveTree: [], resolveNode: [], eventLog: [] };
  const elementRows = new Map();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.nodeType === 1) elementRows.set(node, new Uint32Array(128).fill(0).map((_v, i) => (node.tagName.length * 31 + i) >>> 0));
    for (const child of node.childNodes || []) walk(child);
  };
  walk(doc.documentElement);

  const styleResolver = {
    resolveNode(node, opts) {
      calls.resolveNode.push({ node, opts });
      calls.eventLog.push(`resolveNode:${node && node.id ? node.id : (node && node.tagName) || '?'}`);
      if (options.throwOnResolveNode) throw new Error('mock resolveNode boom');
      return elementRows.get(node) || null;
    },
  };
  if (options.withResolveTree !== false) {
    styleResolver.resolveTree = (rootNode, opts) => {
      calls.resolveTree.push({ rootNode, opts });
      calls.eventLog.push('resolveTree');
      if (options.throwInResolveTree) {
        const err = new Error('warmup resolveTree boom');
        err.code = 'WARMUP_TREE_BOOM';
        throw err;
      }
      return { stylesV2: elementRows, nodeErrors: [] };
    };
  }
  return { styleResolver, calls };
}

function makeDocDirtySpy(doc, initialPending = false, mode = 'normal') {
  const state = { pending: initialPending, hasCalls: 0, flushCalls: 0 };
  let origFlush = null;
  if (typeof doc.flushDirtyBatch === 'function') origFlush = doc.flushDirtyBatch.bind(doc);
  if (mode !== 'no-has-method') {
    doc.hasPendingDirty = () => {
      state.hasCalls += 1;
      if (mode === 'throw-has') throw new Error('hasPendingDirty boom');
      return state.pending;
    };
  } else {
    doc.hasPendingDirty = undefined;
  }
  doc.flushDirtyBatch = (flushOpts) => {
    state.flushCalls += 1;
    state.pending = false;
    if (origFlush) origFlush(flushOpts);
    return [];
  };
  return state;
}

async function runInitialScenario(createAirGameBoot, scenario = {}) {
  const viewport = scenario.viewport || { width: 800, height: 600, dpr: 1 };
  const measureCalls = [];
  const measureQueue = Array.isArray(scenario.measureResults) ? scenario.measureResults.slice() : null;
  const measureScript = Array.isArray(scenario.measureScript) ? scenario.measureScript.slice() : null;

  const fontEngine = scenario.omitFontEngine ? undefined : {
    measureText(text, style, extra) {
      measureCalls.push({ text, style, extra, thisArg: this });
      if (scenario.measureImpl) return scenario.measureImpl(text, style, extra, measureCalls.length);
      if (measureScript && measureScript.length > 0) {
        const item = measureScript.shift();
        if (item instanceof Error) throw item;
        return item;
      }
      if (measureQueue && measureQueue.length > 0) {
        const item = measureQueue.shift();
        if (item instanceof Error) throw item;
        return item;
      }
      return defaultMeasure(text, style);
    },
  };

  const observed = {
    layoutContexts: [],
    layoutTreeCalls: 0,
    layoutRoots: [],
    resolveLogOrder: [],
    resizeRects: [],
    resizeEvents: 0,
    docDirty: null,
  };

  async function createAssembly(assemblyOptions) {
    const liveDoc = assemblyOptions.doc;
    if (scenario.dirtyInitial !== undefined || scenario.dirtyMode) {
      observed.docDirty = makeDocDirtySpy(liveDoc, scenario.dirtyInitial === true, scenario.dirtyMode || 'normal');
    }
    const mockResolver = makeStyleResolverMock(liveDoc, {
      withResolveTree: scenario.withResolveTree !== false,
      throwInResolveTree: scenario.throwInResolveTree === true,
      throwOnResolveNode: scenario.throwOnResolveNode === true,
    });
    if (scenario.realResolver) {
      mockResolver.styleResolver = scenario.realResolver;
    }

    const layoutEngine = {
      layoutTree(rootNode, ctx) {
        observed.layoutTreeCalls += 1;
        observed.layoutRoots.push(rootNode);
        observed.layoutContexts.push(ctx);
        observed.resolveLogOrder = mockResolver.calls.eventLog.slice();

        if (scenario.layoutThrow) {
          throw scenario.layoutThrow instanceof Error ? scenario.layoutThrow : new Error('layoutTree boom');
        }

        const m = ctx.measureTextRun;
        const styleA = { fontSize: 20, lineHeight: 28, letterSpacing: 1 };
        const styleB = { fontSize: 32, lineHeight: 40 };
        if (scenario.mode === 'warmup-check') {
          observed.warmupSnapshot = {
            firstLayoutResolveTreeCount: mockResolver.calls.resolveTree.length,
            eventLog: observed.resolveLogOrder.slice(),
            firstRecord: ctx.getStyleRecord(liveDoc.getElementById('a')),
            secondRecord: ctx.getStyleRecord(liveDoc.getElementById('b')),
          };
        } else if (scenario.mode === 'dedupe') {
          observed.dedupeResults = [
            m({ text: 'alpha', style: styleA }),
            m({ text: 'alpha', style: styleA }),
            m({ text: 'beta', style: styleA }),
            m({ text: 'alpha', style: styleB }),
            m({ text: 'alpha', style: styleA, maxWidth: 120 }),
            m({ text: 'alpha', style: styleA, maxWidth: 120 }),
          ];
          observed.styleRefs = { styleA, styleB };
        } else if (scenario.mode === 'negative-normalize') {
          observed.negativeResults = [
            m({ text: 'neg', style: styleA }),
            m({ text: 'neg', style: styleA }),
          ];
        } else if (scenario.mode === 'invalid') {
          observed.invalidErrors = [];
          for (let i = 0; i < 2; i += 1) {
            try {
              m({ text: 'bad-run', style: styleA });
              observed.invalidErrors.push(null);
            } catch (err) {
              observed.invalidErrors.push({ code: err && err.code, message: err && err.message });
            }
          }
        } else if (scenario.mode === 'missing-font') {
          m({ text: 'alpha', style: styleA });
        } else if (scenario.mode === 'throwing-font') {
          m({ text: 'alpha', style: styleA });
        } else if (scenario.mode === 'post-pass-reuse') {
          m({ text: 'alpha', style: styleA });
        }

        const nodes = new Map();
        const canvas = liveDoc.getElementById('game');
        const box = { x: 0, y: 0, w: viewport.width, h: viewport.height };
        nodes.set(liveDoc.documentElement, box);
        if (liveDoc.body) nodes.set(liveDoc.body, { ...box });
        if (canvas) nodes.set(canvas, { ...box });
        return { nodes, pseudos: new Map(), sticky: new Map(), source: 'mock', stats: {} };
      },
    };

    return {
      version: 'm1091-mock/1',
      doc: liveDoc,
      root: liveDoc.documentElement,
      layoutEngine,
      fontEngine,
      styleResolver: mockResolver.styleResolver,
      imageState: 'ready',
      fontState: 'ready',
      renderFrame() { return { rendered: true, instanceCount: 0, drawCalls: 0 }; },
      getStats() { return { renders: 0, timing: {} }; },
      diagnostics() { return { lastFrame: null, timing: {} }; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
  }

  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('game');
      observed.atScriptRect = { clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight };
      win.addEventListener('resize', () => {
        observed.resizeEvents += 1;
        observed.resizeRects.push({ clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight });
        canvas.width = Math.max(1, Math.floor(canvas.clientWidth));
        canvas.height = Math.max(1, Math.floor(canvas.clientHeight));
      });
    },
  });

  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: undefined,
    viewport,
    options: {
      html: HTML,
      precompiledRules: BAKED.bytes,
      keyframes: BAKED.keyframes,
      coreWasm: CORE_WASM,
      fontAsset: TEST_FONT_ASSET,
      evaluator: evaluator.evaluate,
      deps: { createAssembly },
    },
  });

  await boot.init();
  const canvas = boot.doc.getElementById('game');
  const summary = {
    state: boot.state,
    initialLayout: { ...boot.initialLayout },
    diagInitialLayout: { ...boot.getDiagnostics().initialLayout },
    layoutTreeCalls: observed.layoutTreeCalls,
    renderFrameCallsBeforeManual: null,
    resizeEvents: observed.resizeEvents,
    resizeRects: observed.resizeRects,
    atScriptRect: observed.atScriptRect,
    canvasBacking: { width: canvas.width, height: canvas.height },
    initialLayoutErrors: boot.getErrors().filter((e) => e.phase === 'initial-layout').map((e) => ({ code: e.code || null, message: e.message })),
    measureCallCount: measureCalls.length,
    measureCalls: measureCalls.map((c) => ({ text: c.text, width: c.extra && c.extra.maxWidth })),
    docDirty: observed.docDirty ? { ...observed.docDirty } : null,
  };
  return {
    boot,
    observed,
    summary,
    measureCalls,
    async dispose() { boot.dispose(); },
  };
}

test('a) pass-local measureTextRun cache reuses identical (style,text,maxWidth) measurements, separates distinct keys, and drops cache after pass', async () => {
  const lines = [{ x: 0, y: 0, w: 50, h: 28 }];
  const run = await runInitialScenario(createCurrentAirGameBoot, {
    mode: 'dedupe',
    measureImpl(text, style, extra) {
      return { width: 50 + (extra.maxWidth ? 7 : 0) + text.length, height: 28, lines };
    },
  });
  try {
    assert.equal(run.boot.state, 'ready');
    assert.deepEqual(run.boot.initialLayout, { mode: 'webgl2', layoutRan: true, resizeNotified: true });
    // Six measureTextRun calls inside layoutTree:
    // ('alpha', styleA, undefined) x2 -> 1 underlying call
    // ('beta', styleA) -> 1, ('alpha', styleB) -> 1
    // ('alpha', styleA, maxWidth:120) x2 -> 1
    assert.equal(run.measureCalls.length, 4, 'same style+text+width measured once, distinct text/style/maxWidth measured separately');
    const [r0, r1, r2, r3, r4, r5] = run.observed.dedupeResults;
    assert.deepEqual(r0, { width: 55, height: 28, lines });
    assert.deepEqual(r1, r0, 'cache hit returns identical numeric metrics');
    assert.deepEqual(r4, { width: 62, height: 28, lines }, 'different maxWidth is not conflated');
    assert.deepEqual(r5, r4);
    assert.equal(r2.width, 54, 'distinct text measured with its own length');
    assert.equal(r3.width, 55, 'distinct style measured separately');

    // Cache must not survive the pass: calling the captured hook after layoutTree re-measures.
    const before = run.measureCalls.length;
    const styleRef = run.measureCalls[0].style;
    const after = run.observed.layoutContexts[0].measureTextRun({ text: 'alpha', style: styleRef });
    assert.equal(run.measureCalls.length, before + 1, 'pass-local cache discarded once runInitialLayout finished');
    assert.deepEqual(after, r0);
  } finally {
    await run.dispose();
  }
});

test('a2) negative width is normalized to 0 and cache stores the normalized finite result only once per pass', async () => {
  const run = await runInitialScenario(createCurrentAirGameBoot, {
    mode: 'negative-normalize',
    measureImpl() { return { width: -12, height: 0, lines: [] }; },
  });
  try {
    assert.equal(run.measureCalls.length, 1);
    assert.deepEqual(run.observed.negativeResults, [{ width: 0, height: 0, lines: [] }, { width: 0, height: 0, lines: [] }]);
  } finally {
    await run.dispose();
  }
});

test('b1) non-finite measureText results are never cached and throw INITIAL_LAYOUT_MEASURE_INVALID on every call', async () => {
  for (const bad of [{ width: NaN, height: 20 }, { width: 30, height: Infinity }, null, 'not-metrics']) {
    const run = await runInitialScenario(createCurrentAirGameBoot, {
      mode: 'invalid',
      measureImpl() { return bad; },
    });
    try {
      assert.equal(run.measureCalls.length, 2, 'each invalid measureTextRun re-invokes fontEngine.measureText (no caching of failures)');
      assert.deepEqual(run.observed.invalidErrors, [
        { code: 'INITIAL_LAYOUT_MEASURE_INVALID', message: 'initial-layout fontEngine.measureText returned non-finite metrics' },
        { code: 'INITIAL_LAYOUT_MEASURE_INVALID', message: 'initial-layout fontEngine.measureText returned non-finite metrics' },
      ]);
      assert.deepEqual(run.boot.initialLayout, { mode: 'webgl2', layoutRan: true, resizeNotified: true }, 'engine catches measure errors like baseline when layoutTree continues');
    } finally {
      await run.dispose();
    }
  }
});

test('b2) measureText throw / missing fontEngine propagate exact baseline error codes and initialLayout booleans', async () => {
  const shaperErr = new Error('SHAPER_THROW_M1091');
  shaperErr.code = 'SHAPER_CODE_M1091';
  const throwingRun = await runInitialScenario(createCurrentAirGameBoot, {
    mode: 'throwing-font',
    measureImpl() { throw shaperErr; },
  });
  try {
    assert.equal(throwingRun.summary.layoutTreeCalls, 1);
    assert.equal(throwingRun.measureCalls.length, 1);
    assert.equal(throwingRun.summary.state, 'ready');
    assert.deepEqual(throwingRun.summary.initialLayout, { mode: 'webgl2', layoutRan: false, resizeNotified: true });
    assert.deepEqual(throwingRun.summary.initialLayoutErrors, [{ code: 'SHAPER_CODE_M1091', message: 'SHAPER_THROW_M1091' }]);
  } finally {
    await throwingRun.dispose();
  }

  const missingRun = await runInitialScenario(createCurrentAirGameBoot, {
    mode: 'missing-font',
    omitFontEngine: true,
  });
  try {
    assert.deepEqual(missingRun.summary.initialLayout, { mode: 'webgl2', layoutRan: false, resizeNotified: true });
    assert.deepEqual(missingRun.summary.initialLayoutErrors, [{
      code: 'INITIAL_LAYOUT_FONT_ENGINE_MISSING',
      message: 'initial-layout measureTextRun requires fontEngine.measureText',
    }]);
  } finally {
    await missingRun.dispose();
  }
});

test('c) resolveTree warmup runs once before layoutTree with the exact resolveOptions passed to resolveNode; throwing warmup falls back cleanly', async () => {
  const run = await runInitialScenario(createCurrentAirGameBoot, { mode: 'warmup-check' });
  try {
    const snap = run.observed.warmupSnapshot;
    assert.ok(snap, 'layout context observed');
    assert.equal(snap.firstLayoutResolveTreeCount, 1, 'exactly one resolveTree batch warmup before layoutTree');
    assert.equal(snap.eventLog[0], 'resolveTree', 'resolveTree warmup runs before per-node getStyleRecord/resolveNode');
    assert.ok(snap.eventLog.slice(1).every((entry) => entry.startsWith('resolveNode:')), 'subsequent style lookups are per-node resolveNode');

    const layoutCtx = run.observed.layoutContexts[0];
    assert.ok(layoutCtx);
    assert.equal(typeof layoutCtx.getStyleRecord, 'function');
  } finally {
    await run.dispose();
  }

  // Verify exact same resolveOptions object reference and option values via resolver spy capturing arguments.
  const optsPairs = [];
  let resolveTreeArgs = null;
  let layoutOptionsArg = null;
  const customRun = await runCustomResolverPair(createCurrentAirGameBoot, (rootNode, opts) => {
    resolveTreeArgs = { rootNode, opts };
  }, (node, opts) => {
    optsPairs.push({ node, opts });
  }, (layoutOpts) => {
    layoutOptionsArg = layoutOpts;
  });
  try {
    assert.ok(resolveTreeArgs, 'resolver.resolveTree invoked during init');
    assert.equal(optsPairs.length > 0, true, 'resolver.resolveNode invoked during initial layout');
    assert.equal(resolveTreeArgs.opts, optsPairs[0].opts, 'warmup and getStyleRecord share the identical resolveOptions object');
    assert.equal(resolveTreeArgs.rootNode, customRun.rootNode, 'resolveTree warmed on the same rootNode passed to layoutTree');
    assert.equal(layoutOptionsArg.viewport.width, 800);
    assert.equal(layoutOptionsArg.viewport.height, 600);
    assert.deepEqual(customRun.initialLayout, { mode: 'webgl2', layoutRan: true, resizeNotified: true });
  } finally {
    await customRun.dispose();
  }

  // Throwing warmup must be swallowed and must NOT record an initial-layout error or block layout.
  const throwingWarmup = await runInitialScenario(createCurrentAirGameBoot, {
    mode: 'warmup-check',
    throwInResolveTree: true,
  });
  try {
    assert.deepEqual(throwingWarmup.boot.initialLayout, { mode: 'webgl2', layoutRan: true, resizeNotified: true });
    assert.deepEqual(throwingWarmup.summary.initialLayoutErrors, [], 'warmup failure does not push initial-layout errors');
    assert.equal(throwingWarmup.summary.layoutTreeCalls, 1, 'layoutTree still runs after warmup failure');
    assert.ok(throwingWarmup.observed.warmupSnapshot, 'layout body still ran after resolveTree threw');
  } finally {
    await throwingWarmup.dispose();
  }
});

async function runCustomResolverPair(createAirGameBoot, onResolveTree, onResolveNode, onLayoutTree) {
  let rootNodeSeen = null;
  const createAssembly = async (assemblyOptions) => {
    const doc = assemblyOptions.doc;
    const styleResolver = {
      resolveTree(rootNode, opts) { onResolveTree(rootNode, opts); return { stylesV2: new Map() }; },
      resolveNode(node, opts) { onResolveNode(node, opts); return node.styleRecord || null; },
    };
    const layoutEngine = {
      layoutTree(rootNode, ctx) {
        rootNodeSeen = rootNode;
        onLayoutTree({ viewport: ctx.viewport, timestamp: ctx.timestamp });
        const els = [rootNode, doc.body, doc.getElementById('a')];
        for (const el of els) if (el) ctx.getStyleRecord(el);
        const nodes = new Map();
        nodes.set(rootNode, { x: 0, y: 0, w: 800, h: 600 });
        return { nodes };
      },
    };
    return {
      doc, root: doc.documentElement, layoutEngine, styleResolver,
      renderFrame() { return { rendered: true }; },
      getStats() { return {}; }, diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }), dispose() {},
    };
  };
  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: undefined,
    viewport: { width: 800, height: 600, dpr: 1 },
    options: {
      html: HTML,
      precompiledRules: BAKED.bytes,
      keyframes: BAKED.keyframes,
      coreWasm: CORE_WASM,
      fontAsset: TEST_FONT_ASSET,
      evaluator: createRecordingEvaluator({ run() {} }).evaluate,
      deps: { createAssembly },
    },
  });
  await boot.init();
  const initialLayoutInfo = { ...boot.initialLayout };
  return { rootNode: rootNodeSeen, initialLayout: initialLayoutInfo, dispose: () => boot.dispose() };
}

test('c2) real kernel style resolver snapshot is warmed once and reused by per-node getStyleRecord without extra tree uploads', async () => {
  const facade = createStyleKernelResolver({
    precompiledRules: BAKED.bytes,
    core: { exports: CORE_INSTANCE.exports, memory: CORE_INSTANCE.exports.memory },
  });
  try {
    let statsBeforeLayout = null;
    let statsAfterLayout = null;
    let layoutResolveNodeCount = 0;
    const createAssembly = async (assemblyOptions) => {
      const doc = assemblyOptions.doc;
      const styleResolver = {
        resolveTree(rootNode, opts) {
          statsBeforeLayout = null;
          const r = facade.resolveTree(rootNode, opts);
          statsBeforeLayout = { ...facade.stats };
          return r;
        },
        resolveNode(node, opts) {
          layoutResolveNodeCount += 1;
          return facade.resolveNode(node, opts);
        },
      };
      const layoutEngine = {
        layoutTree(rootNode, ctx) {
          const nodes = new Map();
          const box = { x: 0, y: 0, w: 800, h: 600 };
          nodes.set(rootNode, box);
          if (doc.body) nodes.set(doc.body, box);
          for (const id of ['game', 'a', 'b', 'c']) {
            const el = doc.getElementById(id);
            if (!el) continue;
            const row = ctx.getStyleRecord(el);
            assert.ok(row instanceof Uint32Array, 'kernel row returned for element');
            assert.equal(row, facade.getStyleRecordV2(el), 'row comes straight from warmed kernel snapshot');
            nodes.set(el, { ...box });
          }
          statsAfterLayout = { ...facade.stats };
          return { nodes };
        },
      };
      return {
        doc, root: doc.documentElement, layoutEngine, styleResolver,
        renderFrame() { return { rendered: true }; },
        getStats() { return {}; }, diagnostics() { return {}; },
        ready: Promise.resolve({ ok: true }), dispose() {},
      };
    };
    const boot = createCurrentAirGameBoot({
      env: createFakeEnv({ gl: createMockGL2({}) }).env,
      baseUrl: undefined,
      viewport: { width: 800, height: 600, dpr: 1 },
      options: {
        html: HTML,
        precompiledRules: BAKED.bytes,
        keyframes: BAKED.keyframes,
        coreWasm: CORE_WASM,
        fontAsset: TEST_FONT_ASSET,
        evaluator: createRecordingEvaluator({ run() {} }).evaluate,
        deps: { createAssembly },
      },
    });
    try {
      await boot.init();
      assert.deepEqual(boot.initialLayout, { mode: 'webgl2', layoutRan: true, resizeNotified: true });
      assert.ok(layoutResolveNodeCount >= 4);
      assert.equal(statsAfterLayout.resolveNodeCalls - statsBeforeLayout.resolveNodeCalls, layoutResolveNodeCount);
      assert.equal(statsAfterLayout.resolveMemoMissCount - statsBeforeLayout.resolveMemoMissCount, 0, 'no extra tree resolve during layout after batch warmup');
      assert.equal(statsAfterLayout.setTreeUploadCount - statsBeforeLayout.setTreeUploadCount, 0, 'no extra set_tree upload during layout after batch warmup');
    } finally {
      boot.dispose();
    }
  } finally {
    facade.dispose();
  }
});

test('d) external observable contract matches fixed-sha baseline oracle and conditional dirty flush preserves pending flushes', async () => {
  const baselineMod = await baselineModulePromise;
  const scenarios = [
    { name: 'default', opts: {} },
    { name: 'missing-font-engine', opts: { mode: 'missing-font', omitFontEngine: true } },
    { name: 'throwing-measure', opts: { mode: 'throwing-font', measureImpl() { const e = new Error('PARITY_BOOM'); e.code = 'PARITY_CODE'; throw e; } } },
    { name: 'warmup-throws', opts: { mode: 'warmup-check', throwInResolveTree: true } },
    { name: 'resolver-without-resolveTree', opts: { withResolveTree: false } },
  ];
  for (const sc of scenarios) {
    const cur = await runInitialScenario(createCurrentAirGameBoot, sc.opts);
    const base = await runInitialScenario(baselineMod.createAirGameBoot, sc.opts);
    try {
      assert.deepEqual(cur.summary, base.summary, `scenario ${sc.name}: external observable summary matches baseline oracle`);
      assert.deepEqual(cur.boot.initialLayout, { mode: 'webgl2', layoutRan: cur.summary.initialLayout.layoutRan, resizeNotified: true });
      assert.deepEqual(Object.keys(cur.boot.initialLayout).sort(), ['layoutRan', 'mode', 'resizeNotified']);
      assert.deepEqual(Object.keys(cur.boot.getDiagnostics().initialLayout).sort(), ['layoutRan', 'mode', 'resizeNotified']);
      assert.deepEqual(cur.observed.atScriptRect, { clientWidth: 0, clientHeight: 0 });
    } finally {
      await cur.dispose();
      await base.dispose();
    }
  }

  // Pending dirty flushes once before layout; clean document skips redundant flush while baseline still flushes.
  const pendingDirty = await runInitialScenario(createCurrentAirGameBoot, { dirtyInitial: true });
  const pendingBase = await runInitialScenario(baselineMod.createAirGameBoot, { dirtyInitial: true });
  try {
    assert.equal(pendingDirty.summary.docDirty.pending, false, 'pending dirty flushed');
    assert.equal(pendingDirty.summary.docDirty.flushCalls, 1, 'pending dirty flushed exactly once');
    assert.equal(pendingBase.summary.docDirty.flushCalls, 1);
  } finally {
    await pendingDirty.dispose();
    await pendingBase.dispose();
  }
  const cleanDirty = await runInitialScenario(createCurrentAirGameBoot, { dirtyInitial: false });
  const cleanBase = await runInitialScenario(baselineMod.createAirGameBoot, { dirtyInitial: false });
  try {
    assert.equal(cleanDirty.summary.docDirty.flushCalls, 0, 'clean document skips redundant flushDirtyBatch');
    assert.equal(cleanBase.summary.docDirty.flushCalls, 1, 'baseline flushed unconditionally');
    assert.equal(cleanDirty.summary.layoutTreeCalls, cleanBase.summary.layoutTreeCalls, 'layoutTree call count unchanged');
  } finally {
    await cleanDirty.dispose();
    await cleanBase.dispose();
  }
});

async function assertWarmupOptInvariants(mod) {
  const invalid = await runInitialScenario(mod.createAirGameBoot, {
    mode: 'invalid',
    measureImpl() { return { width: NaN, height: 20 }; },
  });
  try {
    assert.equal(invalid.measureCalls.length, 2, 'non-finite metrics must never be cached');
    assert.ok(invalid.observed.invalidErrors.every((e) => e && e.code === 'INITIAL_LAYOUT_MEASURE_INVALID'), 'non-finite metrics must throw INITIAL_LAYOUT_MEASURE_INVALID');
  } finally {
    await invalid.dispose();
  }

  const warm = await runInitialScenario(mod.createAirGameBoot, { mode: 'warmup-check' });
  try {
    assert.ok(warm.observed.warmupSnapshot, 'initial layout must run');
    assert.equal(warm.observed.warmupSnapshot.firstLayoutResolveTreeCount, 1, 'resolveTree batch warmup must run once before layout');
    assert.equal(warm.observed.warmupSnapshot.eventLog[0], 'resolveTree');
  } finally {
    await warm.dispose();
  }

  const throwingWarm = await runInitialScenario(mod.createAirGameBoot, { mode: 'warmup-check', throwInResolveTree: true });
  try {
    assert.equal(throwingWarm.boot.state, 'ready', 'warmup throw must not fail boot init');
    assert.deepEqual(throwingWarm.boot.initialLayout, { mode: 'webgl2', layoutRan: true, resizeNotified: true }, 'warmup throw must fall back to layoutTree');
    assert.deepEqual(throwingWarm.summary.initialLayoutErrors, [], 'warmup throw must not be recorded as initial-layout error');
  } finally {
    await throwingWarm.dispose();
  }

  const dedupe = await runInitialScenario(mod.createAirGameBoot, { mode: 'dedupe' });
  try {
    assert.equal(dedupe.measureCalls.length, 4, 'identical (style,text,maxWidth) measured once within pass');
    const before = dedupe.measureCalls.length;
    const styleRef = dedupe.measureCalls[0].style;
    dedupe.observed.layoutContexts[0].measureTextRun({ text: 'alpha', style: styleRef });
    assert.equal(dedupe.measureCalls.length, before + 1, 'pass-local cache must be discarded after layoutTree returns');
  } finally {
    await dedupe.dispose();
  }
}

test('e) negative mutation controls: unmutated invariants pass, and 4 mutated boot sources each fail them', async () => {
  await assertWarmupOptInvariants({ createAirGameBoot: createCurrentAirGameBoot });

  const mutations = [
    {
      name: 'drops finite validation so NaN metrics are cached and returned',
      mutate(src) {
        return replaceOnce(
          src,
          "      if (!measured || typeof measured !== 'object' || !Number.isFinite(measured.width) || !Number.isFinite(measured.height)) {",
          "      if (!measured || typeof measured !== 'object') {",
          'drop-finite-check',
        );
      },
    },
    {
      name: 'removes resolveTree warmup call so warmup never runs',
      mutate(src) {
        return replaceOnce(
          src,
          '        resolver.resolveTree(rootNode, resolveOptions);',
          '        void rootNode;',
          'remove-resolveTree-warmup',
        );
      },
    },
    {
      name: 'lets resolveTree warmup throw escape runInitialLayout instead of try/catch fallback',
      mutate(src) {
        return replaceOnce(
          src,
          '      } catch {\n        // Best-effort batch warmup: per-node getStyleRecord try/catch fallback below stays authoritative.\n      }',
          '      } catch (err) {\n        throw err;\n      }',
          'rethrow-warmup',
        );
      },
    },
    {
      name: 'caches without pass-end disposal so stale measurements leak after pass',
      mutate(src) {
        return replaceOnce(
          src,
          '    } finally {\n      measureCache = new WeakMap();\n    }\n  }\n\n  // Notify the virtual window',
          '    } finally {\n    }\n  }\n\n  // Notify the virtual window',
          'leak-cache-after-pass',
        );
      },
    },
  ];

  for (const m of mutations) {
    const mutatedSource = m.mutate(CURRENT_BOOT_SOURCE);
    assert.notEqual(mutatedSource, CURRENT_BOOT_SOURCE, `mutation applied: ${m.name}`);
    const mod = await loadBootModuleFromSource(mutatedSource, `mutant-${tempDirs.length}`);
    await assert.rejects(
      () => assertWarmupOptInvariants(mod),
      (err) => {
        assert.ok(err instanceof Error, `${m.name}: rejection is an assertion error`);
        return true;
      },
      `mutation must be caught by invariants: ${m.name}`,
    );
  }
});

test('f) source hygiene: boot.mjs keeps pure LF line endings, zero node: imports, and no eval/new Function additions', () => {
  const src = CURRENT_BOOT_SOURCE;
  assert.equal(src.includes('\r'), false, 'boot.mjs LF only');
  assert.equal(/from\s+['"]node:/.test(src), false, 'no node: imports');
  assert.equal(/\beval\s*\(/.test(src), false, 'no eval');
  assert.equal(/new\s+Function\s*\(/.test(src), false, 'no new Function');
});
