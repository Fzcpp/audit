// M1112: FILTERALLOCREDUCE pure allocation reduction in filter-exec.mjs.
// Hard invariant: zero changes to GL call sequence, argument values, draw
// uniforms, hook parameter values (including fresh per-item array copies), or
// returned result/stats. Baseline oracle is filter-exec.mjs from fixed
// BASE_SHA, pinned by sha256. Allocation reduction is proven both by AST
// allocation-site counts and by deterministic runtime allocation counting on
// instrumented in-memory module copies (production module never modified).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import * as branchModule from '../../src/air-composite/filter-exec.mjs';
import { parse as acornParse } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = 'abeac166098a07fe1622e69d5580ac0bafd7fadc';
const BASELINE_SOURCE_SHA256 = 'a658d843ecc26feea9b433f59d5e51171690e0d4b1bef3a9baac12267b6fa627';
const SOURCE_REL = 'src/air-composite/filter-exec.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FILTER_DIR = path.join(REPO_ROOT, 'src', 'air-composite');
const VIEWPORT = Object.freeze({ width: 320, height: 240, dpr: 1 });

const wasmExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: wasmExports, memory: wasmExports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});

test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const rawBaseline = execFileSync('git', ['show', `${BASE_SHA}:${SOURCE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
const baselineDir = path.join(REPO_ROOT, 'out', `m1112-baseline-${process.pid}-${Date.now()}`);
mkdirSync(baselineDir, { recursive: true });

function rewriteImports(source) {
  return source.replace(
    /(from\s+['"])(\.[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(FILTER_DIR, spec)).href}${post}`,
  );
}

const baselinePath = path.join(baselineDir, 'filter-exec-baseline.mjs');
writeFileSync(baselinePath, rewriteImports(rawBaseline), 'utf8');
const baselineModule = await import(pathToFileURL(baselinePath).href);

test.after(() => {
  rmSync(baselineDir, { recursive: true, force: true });
});

function normalize(value, seen = new WeakMap(), ids = []) {
  if (typeof value === 'function') return '[Function]';
  if (value === null || value === undefined || typeof value !== 'object') {
    if (typeof value === 'number' && Number.isNaN(value)) return '__NaN__';
    if (typeof value === 'number' && Object.is(value, -0)) return 0;
    return value;
  }
  if (seen.has(value)) return { ref: seen.get(value) };
  if (value.__mockKind === 'uniformLocation') {
    return {
      uniformLocation: String(value.name),
      programId: value.program ? value.program.id : null,
    };
  }
  if (value.__mockKind && typeof value.id === 'number') {
    return { mockKind: value.__mockKind, id: value.id };
  }
  const id = ids.length;
  ids.push(value);
  seen.set(value, id);
  if (Array.isArray(value)) return value.map((v) => normalize(v, seen, ids));
  if (ArrayBuffer.isView(value)) {
    return { view: value.constructor.name, data: Array.from(value, (v) => normalize(v, seen, ids)) };
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === 'gl' || key === 'error' || key === 'cause' || key === 'pass' || key === 'item' || key === 'program' || key === 'framebuffer') continue;
    out[key] = normalize(value[key], seen, ids);
  }
  if (value.__mockKind) {
    out.mockKind = value.__mockKind;
    out.id = value.id ?? null;
  }
  if (value.code !== undefined) out.code = value.code;
  if (value.message !== undefined) out.message = value.message;
  if (value.name !== undefined && value.name !== 'Error') out.name = value.name;
  return out;
}

function makeCallLogSpy(gl) {
  const log = [];
  for (const key of Object.keys(gl)) {
    const value = gl[key];
    if (typeof value !== 'function') continue;
    gl[key] = function (...args) {
      log.push([key, normalize(args)]);
      return Reflect.apply(value, this, args);
    };
  }
  return log;
}

function makeItem(filter, overrides = {}) {
  const item = {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    filter,
    opacity: 0.85,
    bounds: [60, 40, 80, 50],
    rect: [60, 40, 80, 50],
    radius: [6, 6, 6, 6],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [0.9, 0.7, 0.5, 0.85],
    ...overrides,
  };
  return item;
}

function makeIdentityItem(css, nodeId, bounds = [60, 40, 80, 50]) {
  const st = buildFilterState(css);
  return makeItem(css, {
    nodeId,
    itemIndex: nodeId,
    bounds: bounds.slice(),
    rect: bounds.slice(),
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 0.65,
    color: [1, 1, 1, 0.65],
    blur: st.blurPx || 0,
    extra: [st.blurPx || 0, 0, 0, 0],
    filterState: st,
    filter: {
      blur: st.blurPx || 0,
      blurPx: st.blurPx || 0,
      steps: st.steps,
      alpha: st.alpha,
      filterAlpha: st.alpha,
      supported: st.supported,
      state: st,
    },
  });
}

function snapshotDraws(env) {
  return env.state.drawHistory.map((d) => ({
    mode: d.mode,
    first: d.first,
    count: d.count,
    programId: d.programId,
    viewport: d.viewport.slice(),
    uniforms: normalize(d.uniforms),
    blendEnabled: d.blendEnabled,
    blendFunc: d.blendFunc.slice(),
    blendEquation: d.blendEquation.slice(),
    scissorTest: d.scissorTest,
    stencilTest: d.stencilTest,
    depthTest: d.depthTest,
    cullFaceEnabled: d.cullFaceEnabled,
  }));
}

function runScenario(createPass, scenario) {
  const env = createMockGL({
    defaultViewportWidth: VIEWPORT.width,
    defaultViewportHeight: VIEWPORT.height,
  });
  const gl = env.gl;
  if (scenario.blitOnly) delete gl.copyTexSubImage2D;
  const log = makeCallLogSpy(gl);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 });
  const isBaselinePass = createPass === baselineModule.createElementFilterPass || createPass.__isBaseline === true;
  const computeRegionFn = isBaselinePass ? baselineModule.computeElementFilterRegion : branchModule.computeElementFilterRegion;
  const pass = createPass({ gl, fboPool: pool, ...(scenario.factory || {}) });
  const results = [];
  const hookCalls = [];
  const hookRefs = [];
  let firstRetainedBounds = null;
  const mutateAfterCall = scenario.mutateHookArgs === true;
  let hookOrdinal = 0;

  const drawHook = (payload) => {
    hookOrdinal += 1;
    hookCalls.push(normalize(payload));
    hookRefs.push({
      bounds: payload.bounds,
      rect: payload.rect,
      region: payload.region,
      viewport: payload.viewport,
    });
    if (mutateAfterCall) {
      payload.bounds[0] = 9999;
      payload.bounds[2] = -1;
      payload.rect[0] = -8888;
      payload.rect[1] = 7777;
      payload.region[0] = -7777;
      payload.region[2] = -2;
      payload.viewport[0] = -5555;
      payload.viewport[2] = -5;
    }
    if (hookOrdinal === 1) firstRetainedBounds = payload.bounds;
    return { drawCalls: 1 };
  };

  const runStep = (fn) => {
    try {
      const res = fn();
      results.push({ ok: true, value: normalize(res), stats: normalize(pass.getStats()) });
    } catch (err) {
      results.push({
        ok: false,
        name: err && err.name,
        code: err && err.code,
        message: err && err.message,
        stats: normalize(pass.getStats()),
      });
    }
  };

  for (const step of scenario.steps) {
    const callOpts = {
      viewport: VIEWPORT,
      ...(step.opts || {}),
      ...(scenario.useDrawHook ? { drawItem: drawHook } : {}),
    };
    if (step.kind === 'composite') {
      runStep(() => pass.composite({ viewport: VIEWPORT, plan: { items: step.items } }, callOpts));
    } else if (step.kind === 'apply') {
      runStep(() => pass.apply(step.items, callOpts));
    } else if (step.kind === 'computeRegion') {
      runStep(() => step.items.map((item) => computeRegionFn(item, step.opts || {})));
    } else if (step.kind === 'snapshot') {
      runStep(() => {
        const snap = pass.snapshot({ viewport: VIEWPORT, filterItems: step.items }, step.opts || {});
        if (!snap || typeof snap.present !== 'function') {
          return snap ? { ok: snap.ok, identityFastPath: snap.identityFastPath, sourceTexture: snap.sourceTexture, viewport: snap.viewport, snapshotFlushed: snap.snapshotFlushed } : snap;
        }
        const presented = snap.present({ viewport: VIEWPORT, filterItems: step.items }, step.presentOpts || {});
        snap.release();
        return {
          summary: {
            ok: snap.ok, identityFastPath: Boolean(snap.identityFastPath),
            sourceWidth: snap.sourceWidth || 0, sourceHeight: snap.sourceHeight || 0,
            viewport: snap.viewport, snapshotFlushed: snap.snapshotFlushed,
          },
          presented,
        };
      });
    }
  }

  let firstRetainedSnapshot = null;
  if (firstRetainedBounds) {
    firstRetainedBounds[0] = 424242;
    firstRetainedSnapshot = firstRetainedBounds.slice();
  }

  let uniqueHookArrays = true;
  const seenArrays = new Set();
  for (const ref of hookRefs) {
    for (const arr of [ref.bounds, ref.rect, ref.region, ref.viewport]) {
      if (seenArrays.has(arr)) uniqueHookArrays = false;
      seenArrays.add(arr);
    }
    if (ref.bounds.length !== 4 || ref.rect.length !== 4 || ref.region.length !== 4 || ref.viewport.length !== 4) {
      uniqueHookArrays = false;
    }
  }

  let disposeError = null;
  try { pass.dispose(); } catch (err) { disposeError = String(err && err.message ? err.message : err); }

  return {
    log,
    results,
    draws: snapshotDraws(env),
    hookCalls,
    uniqueHookArrays,
    firstRetainedSnapshot,
    errors: env.errors.slice(),
    poolInUse: pool.getStats().inUse,
    disposeError,
  };
}



const OVERFLOW_BLUR_STATE = Object.freeze({
  blurPx: 2,
  alpha: 1,
  steps: Object.freeze([]),
  functions: Object.freeze([Object.freeze({ name: 'blur', value: 2 })]),
  supported: true,
  unsupported: Object.freeze([]),
});

const SCENARIOS = [
  {
    name: 'identity fast path with drawItem hook across multiple items',
    useDrawHook: true,
    steps: [
      {
        kind: 'composite',
        items: [
          makeIdentityItem('brightness(1)', 101),
          makeIdentityItem('none', 102, [10, 20, 30, 25]),
          makeIdentityItem('opacity(1)', 103),
        ],
      },
    ],
  },
  {
    name: 'single small-radius drop-shadow with kawase chain',
    steps: [
      { kind: 'composite', items: [makeItem('drop-shadow(2px 3px 3px rgba(0, 0, 0, 0.4))')] },
      { kind: 'apply', items: [makeItem('drop-shadow(-4px 5px 8px rgba(20, 40, 80, 0.5))', { nodeId: 202 })] },
    ],
  },
  {
    name: 'double drop-shadow plus blur and colour steps mixed order',
    steps: [
      {
        kind: 'apply',
        items: [
          makeItem('drop-shadow(4px 2px 3px rgba(0, 0, 0, 0.4)) brightness(1.2) drop-shadow(-3px 4px 4px rgba(255, 100, 0, 0.35)) blur(6px)', {
            nodeId: 301,
            radius: [12, 14, 10, 8],
          }),
          makeItem('blur(5px) contrast(1.3) saturate(0.8)', { nodeId: 302, levels: 3 }),
        ],
        opts: { earlyRelease: true },
      },
    ],
  },
  {
    name: 'gaussian blur plus drop-shadow and elliptical radii',
    factory: { algorithm: 'gaussian' },
    steps: [
      {
        kind: 'composite',
        items: [
          makeItem('blur(6px) drop-shadow(3px -2px 4px rgba(10, 20, 30, 0.5)) sepia(0.4)', {
            nodeId: 401,
            radius: { topLeft: 18, topRight: 10, bottomRight: 14, bottomLeft: 20 },
            radiusY: [9, 16, 8, 12],
          }),
        ],
      },
    ],
  },
  {
    name: 'structured filterState seat with matrix radius and clipRect',
    steps: [
      {
        kind: 'apply',
        items: [
          makeItem(undefined, {
            nodeId: 501,
            filter: undefined,
            filterState: {
              functions: [
                { name: 'drop-shadow', value: { offsetX: 5, offsetY: -3, blur: 5, color: 'rgba(10,20,30,0.6)' } },
                { name: 'hue-rotate', value: 25 },
              ],
              blurPx: 0,
              alpha: 0.8,
              filterAlpha: 0.8,
              steps: [],
              supported: false,
              unsupported: ['drop-shadow'],
              needsOffscreenPass: true,
            },
            matrix: [0.8, 0.2, -0.15, 0.95, 6, -4],
            radius: { tl: 10, tr: 20, br: 12, bl: 8 },
            clipRect: [50, 30, 120, 90],
          }),
        ],
        opts: { clipRect: [55, 35, 100, 80] },
      },
    ],
  },
  {
    name: 'blit fallback with mixed identity, offscreen and unsupported items',
    blitOnly: true,
    useDrawHook: true,
    steps: [
      {
        kind: 'apply',
        items: [
          makeItem('blur(4px) invert(0.2)', { nodeId: 601 }),
          makeIdentityItem('brightness(1)', 602),
          makeItem('url(#unsupported)', { nodeId: 603 }),
          makeItem('brightness(1) brightness(1) brightness(1) brightness(1) brightness(1) brightness(1) brightness(1) brightness(1) brightness(1)', { nodeId: 604 }),
          makeItem('blur(2px)', { nodeId: 605, bounds: [0, 0, 0, 20], rect: [0, 0, 0, 20] }),
        ],
      },
    ],
  },
  {
    name: 'pre-draw snapshot present/release flow with blur and colour',
    steps: [
      {
        kind: 'snapshot',
        items: [
          makeItem('blur(4px) sepia(0.4)', { nodeId: 701 }),
          makeItem('drop-shadow(2px 2px 3px rgba(0,0,0,0.5))', { nodeId: 702 }),
        ],
      },
      {
        kind: 'snapshot',
        items: [makeIdentityItem('brightness(1)', 703)],
      },
    ],
  },
  {
    name: 'computeElementFilterRegion parity across matrix, elliptical radii, clip and skip paths',
    steps: [
      {
        kind: 'computeRegion',
        items: [
          makeItem('blur(4px) drop-shadow(2px 3px 3px rgba(0,0,0,0.4))', {
            nodeId: 711, matrix: [0.9, 0.3, -0.2, 1.1, 8, -5], radiusY: [6, 8, 6, 8], clipRect: [40, 20, 150, 100],
          }),
          makeItem('url(#nope)', { nodeId: 712 }),
          makeItem('brightness(1)', { nodeId: 713, bounds: [0, 0, 0, 10], rect: [0, 0, 0, 10] }),
          makeItem('blur(2px)', { nodeId: 714, bounds: [400, 400, 50, 50], rect: [400, 400, 50, 50] }),
        ],
        opts: { viewport: VIEWPORT, dpr: 1, scale: 1.5 },
      },
    ],
  },
  {
    name: 'custom blur executor throw paths and sourceTexture width bounds errors',
    steps: [
      {
        kind: 'apply',
        items: [makeItem('blur(4px) brightness(1.2)', { nodeId: 801 })],
        opts: { blur: () => false },
      },
      {
        kind: 'apply',
        items: [makeItem('blur(4px)', { nodeId: 802 })],
        opts: { blur: () => Promise.resolve({}) },
      },
      {
        kind: 'apply',
        items: [makeItem('blur(3px)', { nodeId: 803 })],
        opts: { sourceBounds: [0, Number.NaN, 100, 100] },
      },
      {
        kind: 'apply',
        items: [
          makeItem('blur(3px)', { bounds: 'bad-bounds', nodeId: 804 }),
          makeItem('blur(3px)', { nodeId: 805 }),
        ],
        opts: { throwOnError: false },
      },
      {
        kind: 'apply',
        items: [
          makeItem('blur(3px)', { radius: [4, 'not-a-number'], nodeId: 806 }),
        ],
        opts: { throwOnError: false },
      },
    ],
  },
  {
    name: 'radii reference overflow with finite radius fails closed before GL',
    expectZeroGl: true,
    steps: [
      {
        kind: 'apply',
        items: [
          {
            kind: 9,
            role: 'filter',
            bounds: [0, 0, 1e308, 100],
            filterState: OVERFLOW_BLUR_STATE,
            radius: 5,
          },
        ],
        opts: { viewport: { width: 320, height: 240 }, scale: 10 },
      },
      {
        kind: 'apply',
        items: [
          {
            kind: 9,
            role: 'filter',
            bounds: [0, 0, 1e308, 100],
            filterState: OVERFLOW_BLUR_STATE,
            radius: 0,
          },
        ],
        opts: { viewport: { width: 320, height: 240 }, scale: 10 },
      },
      {
        kind: 'apply',
        items: [
          {
            kind: 9,
            role: 'filter',
            bounds: [0, 0, 1e308, 100],
            filterState: OVERFLOW_BLUR_STATE,
            radius: '5',
          },
        ],
        opts: { viewport: { width: 320, height: 240 }, scale: 10 },
      },
      {
        kind: 'apply',
        items: [
          {
            kind: 9,
            role: 'filter',
            bounds: [0, 0, 1e308, 100],
            filterState: OVERFLOW_BLUR_STATE,
            radius: [3, 4, 5, 6],
          },
        ],
        opts: { viewport: { width: 320, height: 240 }, scale: 10 },
      },
    ],
  },
  {
    name: 'radii raw entry error precedence beats non-finite width guard',
    expectZeroGl: true,
    steps: [
      {
        kind: 'apply',
        items: [
          {
            kind: 9,
            role: 'filter',
            bounds: [0, 0, 1e308, 100],
            filterState: OVERFLOW_BLUR_STATE,
            radius: 'bad',
          },
        ],
        opts: { viewport: { width: 320, height: 240 }, scale: 10 },
      },
      {
        kind: 'apply',
        items: [
          {
            kind: 9,
            role: 'filter',
            bounds: [0, 0, 1e308, 100],
            filterState: OVERFLOW_BLUR_STATE,
            radius: [3, 'bad'],
          },
        ],
        opts: { viewport: { width: 320, height: 240 }, scale: 10 },
      },
      {
        kind: 'apply',
        items: [
          {
            kind: 9,
            role: 'filter',
            bounds: [0, 0, 1e308, 100],
            filterState: OVERFLOW_BLUR_STATE,
            radius: { topLeft: 1, topRight: 'bad', bottomRight: 2, bottomLeft: 3 },
          },
        ],
        opts: { viewport: { width: 320, height: 240 }, scale: 10 },
      },
    ],
  },
];

for (const scenario of SCENARIOS) {
  test(`M1112 GL transcript, draws, hook args and result parity: ${scenario.name}`, () => {
    const base = runScenario(baselineModule.createElementFilterPass, scenario);
    const next = runScenario(branchModule.createElementFilterPass, scenario);
    assert.ok(base.log.length > 0 || scenario.expectZeroGl || scenario.steps.some((s) => s.kind === 'computeRegion'), 'scenario exercises GL work or region compute or expected zero-GL fail-closed');
    assert.deepEqual(next.log, base.log, 'GL method name + exact argument sequence must match baseline');
    assert.deepEqual(next.draws, base.draws, 'draw history (uniforms/viewport/caps) must match baseline');
    assert.deepEqual(next.results, base.results, 'returned results and running pass stats must match baseline');
    assert.deepEqual(next.hookCalls, base.hookCalls, 'drawItemHook argument values must match baseline');
    assert.deepEqual(next.errors, [], 'mock GL reported no errors');
    assert.equal(next.poolInUse, 0, 'all pooled FBO handles released');
    assert.equal(next.disposeError, base.disposeError);
    assert.equal(next.uniqueHookArrays, true, 'every hook invocation receives fresh independent arrays');
    assert.equal(base.uniqueHookArrays, true);
    const errCodeOf = (r) => (r.ok ? r.value && r.value.code : r.code);
    const errMsgOf = (r) => (r.ok ? r.value && r.value.message : r.message);
    if (scenario.name.startsWith('radii reference overflow')) {
      assert.deepEqual(base.log, [], 'baseline emits zero GL calls on overflow');
      assert.deepEqual(next.log, [], 'branch emits zero GL calls on overflow');
      assert.deepEqual(base.results.map(errCodeOf), Array(4).fill('ERR_AIR_ELEMENT_FILTER_PASS_FAILED'));
      assert.match(String(errMsgOf(base.results[0])), /normalizeRadii: width\/height must be finite, got Infinityx1000/);
      assert.deepEqual(next.results.map(errMsgOf), base.results.map(errMsgOf));
    }
    if (scenario.name.startsWith('radii raw entry error precedence')) {
      assert.deepEqual(next.log, [], 'error-precedence path emits zero GL calls');
      assert.deepEqual(base.log, [], 'baseline error-precedence path emits zero GL calls');
      for (let i = 0; i < next.results.length; i += 1) {
        assert.equal(errCodeOf(next.results[i]), 'ERR_AIR_ELEMENT_FILTER_INVALID_ITEM');
        assert.equal(errCodeOf(next.results[i]), errCodeOf(base.results[i]));
        assert.match(String(errMsgOf(next.results[i])), /radius[^\n]*must be finite/);
        assert.equal(/normalizeRadii: width\/height/.test(String(errMsgOf(next.results[i]))), false, 'radius finiteness error wins over width guard');
        assert.equal(errMsgOf(next.results[i]), errMsgOf(base.results[i]));
      }
    }
    if (scenario.useDrawHook) {
      assert.ok(next.hookCalls.length > 0, 'drawItemHook was actually invoked');
    }
    if (scenario.mutateHookArgs) {
      assert.ok(next.firstRetainedSnapshot !== null, 'a hook call retained its bounds array');
      assert.equal(next.firstRetainedSnapshot[0], 424242, 'retained hook array stays independent after external mutation');
    }
  });
}

test('M1112 oracle integrity: fixed 40-hex BASE_SHA, source sha256 pin, LF pure ESM, unchanged exports and fn.length', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.notEqual(BASE_SHA, 'HEAD');
  assert.notEqual(BASE_SHA, 'audit-tower-base');
  assert.equal(createHash('sha256').update(rawBaseline, 'utf8').digest('hex'), BASELINE_SOURCE_SHA256);

  const currentSource = readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8');
  assert.equal(currentSource.includes('\r'), false, 'filter-exec.mjs is pure LF');
  assert.equal(/(?:^|\n)\s*import\s[^;]*['"]node:/.test(currentSource), false, 'no node: imports');
  assert.equal(/\brequire\s*\(/.test(currentSource), false, 'no CommonJS require');
  assert.equal(/\beval\s*\(/.test(currentSource), false, 'no eval');
  assert.equal(/\bnew\s+Function\s*\(/.test(currentSource), false, 'no new Function');

  assert.deepEqual(Object.keys(branchModule).sort(), Object.keys(baselineModule).sort(), 'export names/count unchanged');
  for (const key of Object.keys(baselineModule)) {
    if (typeof baselineModule[key] === 'function') {
      assert.equal(branchModule[key].length, baselineModule[key].length, `fn.length unchanged for ${key}`);
    } else {
      assert.deepEqual(branchModule[key], baselineModule[key], `export value unchanged for ${key}`);
    }
  }
});

test('M1112 hook array isolation under external mutation between items matches baseline', () => {
  const scenario = {
    name: 'hook mutation stress',
    useDrawHook: true,
    mutateHookArgs: true,
    steps: [
      {
        kind: 'apply',
        items: [
          makeIdentityItem('brightness(1)', 901, [10, 12, 40, 20]),
          makeIdentityItem('opacity(1)', 902, [80, 20, 50, 30]),
          makeIdentityItem('brightness(1)', 903, [150, 30, 60, 40]),
          makeItem('blur(2px)', { nodeId: 904, bounds: [20, 120, 40, 30], rect: [20, 120, 40, 30] }),
        ],
      },
    ],
  };
  const base = runScenario(baselineModule.createElementFilterPass, scenario);
  const next = runScenario(branchModule.createElementFilterPass, scenario);
  assert.deepEqual(next.hookCalls, base.hookCalls, 'later hook payloads unaffected by earlier hook array mutation');
  assert.deepEqual(next.log, base.log);
  assert.deepEqual(next.results, base.results);
  assert.equal(next.uniqueHookArrays, true);
});

function makeCountingGetterItem(filterCss, label) {
  const trace = [];
  const raw = makeItem(filterCss, {
    nodeId: 1101,
    itemIndex: 4,
    filterState: buildFilterState(filterCss),
  });
  const tracked = {};
  const keys = [
    'nodeId', 'bounds', 'rect', 'opacity', 'color', 'filterState', 'filter', 'steps', 'functions',
    'blur', 'blurPx', 'extra', 'filterAlpha', 'alpha', 'unsupported', 'supported', 'matrix', 'clipRect',
    'clip', 'radius', 'radiusY', 'verticalRadii', 'algorithm', 'levels', 'role', 'kind', 'itemIndex',
    'truncated', 'shadow', 'shadows', 'backdropBlur', 'backdropFilter', 'backdrop', 'needsBackdrop',
    'needsOffscreenPass', 'textureRef', 'texture', 'uvRect', 'uv',
  ];
  for (const key of keys) {
    Object.defineProperty(tracked, key, {
      enumerable: true,
      configurable: true,
      get() {
        trace.push(`${label}:${key}`);
        return raw[key];
      },
    });
  }
  return { item: tracked, trace };
}

test('M1112 getter read order and counts identical to baseline across items', () => {
  const runTrace = (mod) => {
    const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const pass = mod.createElementFilterPass({ gl: env.gl, fboPool: pool, throwOnError: false });
    const a = makeCountingGetterItem('blur(3px)', 'a');
    const b = makeCountingGetterItem('brightness(1)', 'b');
    const res = pass.apply([a.item, b.item], { viewport: VIEWPORT });
    pass.dispose();
    return { trace: a.trace.concat(b.trace), ok: res.ok, count: res.count, calls: env.calls.length };
  };
  const base = runTrace(baselineModule);
  const next = runTrace(branchModule);
  assert.ok(base.trace.length > 50);
  assert.deepEqual(next.trace, base.trace, 'getter read sequence and counts must be identical');
  assert.deepEqual(next, base);
});

function walkAst(node, visit, parent = null, key = null) {
  if (!node || typeof node !== 'object') return;
  visit(node, parent, key);
  for (const k of Object.keys(node)) {
    if (k === 'start' || k === 'end' || k === 'loc') continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const child of v) walkAst(child, visit, node, k);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') {
      walkAst(v, visit, node, k);
    }
  }
}

function findFunctionNode(ast, name) {
  let found = null;
  walkAst(ast, (n) => {
    if (n.type === 'FunctionDeclaration' && n.id && n.id.name === name) found = n;
  });
  return found;
}

function countAllocSites(node) {
  const out = { array: 0, object: 0, newExpr: 0, arrowFn: 0, spread: 0, total: 0 };
  walkAst(node, (n, parent, key) => {
    if (n.type === 'ArrayExpression') { out.array += 1; out.total += 1; }
    else if (n.type === 'ObjectExpression') { out.object += 1; out.total += 1; }
    else if (n.type === 'NewExpression') { out.newExpr += 1; out.total += 1; }
    else if (n.type === 'ArrowFunctionExpression') { out.arrowFn += 1; out.total += 1; }
    else if (n.type === 'SpreadElement') { out.spread += 1; out.total += 1; }
    void parent;
    void key;
  });
  return out;
}

function instrumentAllocationCounters(source) {
  const ast = acornParse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const points = [];
  walkAst(ast, (n, parent, key) => {
    const isAlloc = n.type === 'ArrayExpression'
      || n.type === 'ObjectExpression'
      || n.type === 'NewExpression'
      || n.type === 'ArrowFunctionExpression';
    if (!isAlloc) return;
    if (parent && parent.type === 'Property' && key === 'key' && !parent.computed) return;
    if (parent && parent.type === 'MemberExpression' && key === 'property' && !parent.computed) return;
    const helper = n.type === 'ArrayExpression' ? '__mA'
      : n.type === 'ObjectExpression' ? '__mO'
        : n.type === 'NewExpression' ? '__mN' : '__mF';
    points.push({ pos: n.end, text: ')', order: 0 });
    points.push({ pos: n.start, text: `${helper}(`, order: 1 });
  });
  points.sort((a, b) => b.pos - a.pos || a.order - b.order);
  let out = source;
  for (const p of points) out = out.slice(0, p.pos) + p.text + out.slice(p.pos);
  const prelude = `
const __mC = () => globalThis.__m1112AllocCounts;
const __mA = (v) => { const c = __mC(); if (c && c.on) c.array += 1; return v; };
const __mO = (v) => { const c = __mC(); if (c && c.on) c.object += 1; return v; };
const __mN = (v) => { const c = __mC(); if (c && c.on) c.newObj += 1; return v; };
const __mF = (v) => { const c = __mC(); if (c && c.on) c.fn += 1; return v; };
`;
  return rewriteImports(prelude + out);
}

let instrumentedModulesPromise = null;

function loadInstrumentedModules() {
  if (instrumentedModulesPromise) return instrumentedModulesPromise;
  instrumentedModulesPromise = (async () => {
    const dir = path.join(baselineDir, 'inst');
    mkdirSync(dir, { recursive: true });
    const currentSource = readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8');
    const baseFile = path.join(dir, 'filter-exec-base-inst.mjs');
    const nextFile = path.join(dir, 'filter-exec-next-inst.mjs');
    writeFileSync(baseFile, instrumentAllocationCounters(rawBaseline), 'utf8');
    writeFileSync(nextFile, instrumentAllocationCounters(currentSource), 'utf8');
    const baseMod = await import(pathToFileURL(baseFile).href);
    const nextMod = await import(pathToFileURL(nextFile).href);
    return {
      baseMod,
      nextMod,
      cleanup() {
        delete globalThis.__m1112AllocCounts;
      },
    };
  })();
  return instrumentedModulesPromise;
}

function measureModuleAllocations(mod, scenarioItems, factoryOpts = {}, callOpts = {}, iterations = 20) {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 });
  const pass = mod.createElementFilterPass({
    gl: env.gl,
    fboPool: pool,
    drawItem: () => ({ drawCalls: 1 }),
    ...factoryOpts,
  });
  globalThis.__m1112AllocCounts = { on: false, array: 0, object: 0, newObj: 0, fn: 0 };
  const C = globalThis.__m1112AllocCounts;
  const warm = pass.apply(scenarioItems, { viewport: VIEWPORT, ...callOpts });
  C.array = 0;
  C.object = 0;
  C.newObj = 0;
  C.fn = 0;
  C.on = true;
  let last = warm;
  for (let i = 0; i < iterations; i += 1) {
    last = pass.apply(scenarioItems, { viewport: VIEWPORT, ...callOpts });
  }
  C.on = false;
  const summary = {
    ok: last.ok,
    appliedCount: last.appliedCount,
    identityCount: last.identityCount,
    skippedCount: last.skippedCount,
    passCount: last.passCount,
    drawCalls: last.drawCalls,
    glCalls: env.calls.length,
    draws: env.state.drawHistory.length,
  };
  const counts = {
    array: C.array / iterations,
    object: C.object / iterations,
    newObj: C.newObj / iterations,
    fn: C.fn / iterations,
  };
  counts.total = counts.array + counts.object + counts.newObj + counts.fn;
  pass.dispose();
  assert.equal(pool.getStats().inUse, 0);
  return { counts, summary };
}

test('M1112 runtime allocation reduction proven on instrumented module copies (and parity of instrumented outputs)', async (t) => {
  const { baseMod, nextMod, cleanup } = await loadInstrumentedModules();
  try {
    const mixedItems = [
      makeIdentityItem('brightness(1)', 1201),
      makeItem('drop-shadow(2px 3px 2px rgba(0, 0, 0, 0.4))', { nodeId: 1202 }),
      makeItem('drop-shadow(2px 3px 3px rgba(0, 0, 0, 0.4)) drop-shadow(-2px 1px 4px rgba(0, 0, 0, 0.2)) blur(4px) brightness(1.2)', { nodeId: 1203 }),
      makeItem('url(#bad)', { nodeId: 1204 }),
    ];
    const baseRun = measureModuleAllocations(baseMod, mixedItems);
    const nextRun = measureModuleAllocations(nextMod, mixedItems);
    assert.deepEqual(nextRun.summary, baseRun.summary, 'instrumented modules produce identical results and GL/draw counts');
    const baseCounts = baseRun.counts;
    const nextCounts = nextRun.counts;
    t.diagnostic(`per 4-item apply() allocations base=${JSON.stringify(baseCounts)} next=${JSON.stringify(nextCounts)}`);
    assert.ok(nextCounts.array < baseCounts.array, `internal array allocations drop (${nextCounts.array} < ${baseCounts.array})`);
    assert.ok(nextCounts.object < baseCounts.object * 0.6, `internal object allocations drop by >40% (${nextCounts.object} vs ${baseCounts.object})`);
    assert.ok(nextCounts.fn < baseCounts.fn * 0.5, `per-call arrow/closure allocations drop by >50% (${nextCounts.fn} vs ${baseCounts.fn})`);
    assert.ok(nextCounts.total < baseCounts.total * 0.6, `total allocations drop by >40% (${nextCounts.total} vs ${baseCounts.total})`);

    const singleShadow = measureModuleAllocations(nextMod, [makeItem('drop-shadow(3px 4px 5px rgba(0,0,0,0.5))', { nodeId: 1210 })]).counts;
    const baseSingle = measureModuleAllocations(baseMod, [makeItem('drop-shadow(3px 4px 5px rgba(0,0,0,0.5))', { nodeId: 1210 })]).counts;
    assert.ok(singleShadow.total < baseSingle.total * 0.6, `single drop-shadow allocations drop (${singleShadow.total} vs ${baseSingle.total})`);

    const astBase = acornParse(rawBaseline, { ecmaVersion: 'latest', sourceType: 'module' });
    const astNext = acornParse(readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
    for (const fnName of ['computeFilterRegion', 'resolveItemFilter', 'runBlurChain', 'createElementFilterPass']) {
      const b = countAllocSites(findFunctionNode(astBase, fnName)).total;
      const n = countAllocSites(findFunctionNode(astNext, fnName)).total;
      assert.ok(n < b, `static allocation sites in ${fnName} reduced (${n} < ${b})`);
    }
  } finally {
    cleanup();
  }
});

test('M1112 negative mutation controls: altered GL sequence, shared hook arrays, and unreduced allocation stub fail checks', async () => {
  const scenario = SCENARIOS[1];
  const base = runScenario(baselineModule.createElementFilterPass, scenario);

  // 1) Baseline module mutated to drop blur-chain drawArrays must diverge on GL log + draws + results.
  const dropDrawSource = rawBaseline.replace(
    "    callIf(gl, 'drawArrays', triStripEnum, 0, 4);\n    state.drawCalls += 1;\n    draws += 1;",
    "    state.drawCalls += 1;\n    draws += 1;",
  );
  assert.notEqual(dropDrawSource, rawBaseline, 'mutation 1 anchor matched');
  const mut1Path = path.join(baselineDir, 'mut-skip-draw.mjs');
  writeFileSync(mut1Path, rewriteImports(dropDrawSource), 'utf8');
  const mut1Mod = await import(pathToFileURL(mut1Path).href);
  const mut1Run = runScenario(mut1Mod.createElementFilterPass, scenario);
  assert.throws(() => assert.deepEqual(mut1Run.log, base.log), 'dropping a GL draw must fail transcript parity');

  // 2) Mutate baseline to share hook arrays across items -> hook independence invariant must fail.
  const shareHookSource = rawBaseline
    .replace('bounds: geo.bounds.slice(),\n                rect: content.slice(),\n                region: content.slice(),', 'bounds: globalThis.__m1112SharedHookArr, rect: globalThis.__m1112SharedHookArr, region: globalThis.__m1112SharedHookArr,');
  assert.notEqual(shareHookSource, rawBaseline, 'mutation 2 anchor matched');
  globalThis.__m1112SharedHookArr = [0, 0, 10, 10];
  try {
    const mut2Path = path.join(baselineDir, 'mut-shared-hook.mjs');
    writeFileSync(mut2Path, rewriteImports(shareHookSource), 'utf8');
    const mut2Mod = await import(pathToFileURL(mut2Path).href);
    const hookScenario = {
      ...SCENARIOS[0],
      steps: [{
        kind: 'composite',
        items: [
          makeIdentityItem('brightness(1)', 1301),
          makeIdentityItem('brightness(1)', 1302),
        ],
      }],
    };
    const mut2Run = runScenario(mut2Mod.createElementFilterPass, hookScenario);
    assert.equal(mut2Run.uniqueHookArrays, false, 'shared hook array detected by independence check');
    assert.throws(() => assert.deepEqual(mut2Run.hookCalls, runScenario(baselineModule.createElementFilterPass, hookScenario).hookCalls));
  } finally {
    delete globalThis.__m1112SharedHookArr;
  }

  // 3) Unchanged baseline measured by the allocation counter must NOT satisfy the reduction assertions.
  const { baseMod, nextMod, cleanup } = await loadInstrumentedModules();
  try {
    const items = [makeItem('drop-shadow(2px 3px 3px rgba(0,0,0,0.4))', { nodeId: 1401 })];
    const selfBase = measureModuleAllocations(baseMod, items).counts;
    const unoptimized = measureModuleAllocations(baseMod, items).counts;
    assert.throws(() => {
      assert.ok(unoptimized.object < selfBase.object * 0.6, 'unreduced baseline fails the allocation-reduction assertion');
    }, 'alloc-reduction gate rejects unreduced baseline');
    assert.ok(measureModuleAllocations(nextMod, items).counts.total < selfBase.total, 'real optimized module passes');
  } finally {
    cleanup();
  }
});
