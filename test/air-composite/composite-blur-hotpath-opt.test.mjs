// M905: hot-path optimizations for the air-composite enum lookup, backdrop item
// collection and blur/filter GL command loops. Differential + Proxy-trap traces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createBackdropBlurPass,
  isBackdropBlurItem,
  collectBackdropBlurItems,
  extractBackdropSegmentItems,
  resolveSnapshotSegmentItems,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createElementFilterPass } from '../../src/air-composite/filter-exec.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { runBackdropPass } from '../../src/air-composite/blur.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const VIEWPORT = { width: 320, height: 240 };

function makeBackdropItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [40, 50, 80, 60],
    rect: [40, 50, 80, 60],
    radius: [8, 8, 8, 8],
    blur: 4,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeFilterItem(overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    filter: 'blur(4px)',
    opacity: 1,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 1, 1, 1],
    ...overrides,
  };
}

// Reference re-implementation of the pre-M905 item predicates (no shared code
// with the module under test) so the optimized version is differentially
// checked for identical classification.
function refIsBackdropBlurItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || ArrayBuffer.isView(item)) return false;
  if (item.role === 'backdrop-blur') return true;
  if (item.kind !== undefined && item.kind !== null) {
    return item.kind === 8 || item.kind === 'BACKDROP_BLUR' || item.kind === 'backdrop-blur';
  }
  if (item.type !== undefined && item.type !== null) {
    return item.type === 'backdrop-blur' || item.type === 'BACKDROP_BLUR';
  }
  return item.blur !== undefined
    || item.backdropBlur !== undefined
    || (item.blurPx !== undefined && (item.bounds !== undefined || item.rect !== undefined));
}

function normArg(a) {
  if (a === null || a === undefined) return a;
  const t = typeof a;
  if (t === 'number' || t === 'string' || t === 'boolean') return a;
  if (Array.isArray(a)) return a.map(normArg);
  if (ArrayBuffer.isView(a)) return Array.from(a);
  if (t === 'object') return { __obj: a.__mockKind || a.constructor?.name || 'obj' };
  return { __fn: t };
}

function logOf(env) {
  return env.calls.map((c) => ({ method: c.method, args: c.args.map(normArg) }));
}

function runBackdrop(gl, algorithm = 'kawase') {
  gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool, algorithm });
  const res = pass.apply({
    items: [
      makeBackdropItem({ nodeId: 2 }),
      makeBackdropItem({ nodeId: 3, bounds: [100, 90, 50, 40], rect: [100, 90, 50, 40], blur: 0, radius: 4 }),
    ],
  });
  return res;
}

async function runFilter(gl) {
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl, fboPool: pool });
  return pass.composite({ viewport: { ...VIEWPORT, dpr: 1 }, plan: { items: [makeFilterItem()] } });
}

async function runPipeline(gl) {
  gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pipe = createCompositePipeline({ gl, viewport: { ...VIEWPORT } });
  return pipe.composite({ viewport: { ...VIEWPORT, dpr: 1 }, plan: { items: [makeBackdropItem({ nodeId: 9 })] } });
}

for (const algorithm of ['kawase', 'gaussian']) {
  test(`M905 parity: backdrop pass GL call sequence is identical through a counting Proxy (${algorithm})`, () => {
    const envPlain = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
    const resPlain = runBackdrop(envPlain.gl, algorithm);
    assert.equal(resPlain.ok, true);
    const plainLog = logOf(envPlain);

    const envProxy = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
    // Freeze the GL constants into non-writable/non-configurable own data
    // properties so the enum cache may take its immutable-constant path.
    for (const key of Object.keys(GL)) {
      const value = envProxy.gl[key];
      if (typeof value === 'number') {
        Object.defineProperty(envProxy.gl, key, { value, writable: false, configurable: false, enumerable: true });
      }
    }
    const proxy = new Proxy(envProxy.gl, { get(target, key, receiver) { return Reflect.get(target, key, receiver); } });
    const resProxy = runBackdrop(proxy, algorithm);
    assert.equal(resProxy.ok, true);
    assert.deepEqual(logOf(envProxy), plainLog, 'Proxy-wrapped frozen-constant GL logs the exact same calls');
  });
}

test('M905 parity: element-filter and composite-pipeline GL call sequences match plain vs Proxy GL', async () => {
  const envPlain = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const filterPlain = await runFilter(envPlain.gl);
  assert.equal(filterPlain.ok, true);
  const pipePlain = await runPipeline(envPlain.gl);
  assert.equal(pipePlain.ok, true);
  const plainLog = logOf(envPlain);

  const envProxy = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  for (const key of Object.keys(GL)) {
    const value = envProxy.gl[key];
    if (typeof value === 'number') {
      Object.defineProperty(envProxy.gl, key, { value, writable: false, configurable: false, enumerable: true });
    }
  }
  const proxy = new Proxy(envProxy.gl, { get(target, key, receiver) { return Reflect.get(target, key, receiver); } });
  const filterProxy = await runFilter(proxy);
  assert.equal(filterProxy.ok, true);
  const pipeProxy = await runPipeline(proxy);
  assert.equal(pipeProxy.ok, true);
  assert.deepEqual(logOf(envProxy), plainLog);
});

test('M905 enumOf: Proxy get-trap count drops on steady frames and mutable mock values are never stale', () => {
  // Measure non-tracker GL enum keys (TRIANGLE_STRIP, COLOR_BUFFER_BIT, etc.):
  // gl-state-tracker.mjs is outside scope and reads its own constants via its
  // own enumOf, so we count the enum keys owned by our optimized modules.
  const hotEnumKeys = ['TRIANGLE_STRIP', 'COLOR_BUFFER_BIT', 'NEAREST', 'ONE', 'ONE_MINUS_SRC_ALPHA', 'FUNC_ADD', 'CLAMP_TO_EDGE', 'TEXTURE_WRAP_S', 'TEXTURE_WRAP_T', 'SRC_ALPHA'];
  const runWith = (freezeConstants) => {
    const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
    for (const key of Object.keys(GL)) {
      const value = env.gl[key];
      if (typeof value === 'number' && freezeConstants) {
        Object.defineProperty(env.gl, key, { value, writable: false, configurable: false, enumerable: true });
      }
    }
    let hotEnumGets = 0;
    const proxy = new Proxy(env.gl, {
      get(target, key, receiver) {
        if (hotEnumKeys.includes(key)) hotEnumGets += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    const pool = createFboPool({ gl: proxy, maxWidth: 1024, maxHeight: 1024 });
    const callBlur = () => runBackdropPass({
      gl: proxy,
      fboPool: pool,
      region: [40, 50, 80, 60],
      blurPx: 4,
      radius: [8, 8, 8, 8],
      opacity: 1,
      algorithm: 'kawase',
      levels: 2,
      viewportWidth: VIEWPORT.width,
      viewportHeight: VIEWPORT.height,
    });
    callBlur();
    hotEnumGets = 0;
    callBlur();
    return { frame2HotEnumGets: hotEnumGets, env };
  };

  const frozenArm = runWith(true);
  const mutableArm = runWith(false);
  assert.ok(mutableArm.frame2HotEnumGets > 0, `mutable Proxy must still read hot enum keys (got ${mutableArm.frame2HotEnumGets})`);
  assert.equal(frozenArm.frame2HotEnumGets, 0, `frozen-constant Proxy must drop to 0 hot enum get traps (got ${frozenArm.frame2HotEnumGets})`);
  assert.deepEqual(frozenArm.env.errors, []);
  assert.deepEqual(mutableArm.env.errors, []);

  // Mutable plain-object mock (no Proxy): change gl.TEXTURE_2D between frames.
  // Run with a custom spy blur executor-free default filter path? Use direct
  // FBO pool + blur path which touches TEXTURE_2D via our enumOf:
  const envMutable = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: envMutable.gl, maxWidth: 1024, maxHeight: 1024 });
  runBackdropPass({
    gl: envMutable.gl, fboPool: pool, region: [40, 50, 80, 60], blurPx: 4, radius: [8, 8, 8, 8], opacity: 1, algorithm: 'kawase', levels: 2, viewportWidth: VIEWPORT.width, viewportHeight: VIEWPORT.height,
  });
  assert.ok(envMutable.callsTo('bindTexture').some((c) => c.args[0] === GL.TEXTURE_2D), 'frame 1 binds texture on TEXTURE_2D');
  envMutable.gl.TEXTURE_2D = 0x0de2;
  envMutable.clearCalls();
  // Freeze only OTHER keys? No: TEXTURE_2D is a writable plain property so it is never cached.
  runBackdropPass({
    gl: envMutable.gl, fboPool: pool, region: [40, 50, 80, 60], blurPx: 4, radius: [8, 8, 8, 8], opacity: 1, algorithm: 'kawase', levels: 2, viewportWidth: VIEWPORT.width, viewportHeight: VIEWPORT.height,
  });
  const texTargets = envMutable.callsTo('bindTexture').map((c) => c.args[0]);
  assert.ok(texTargets.length > 0, 'frame 2 issued bindTexture');
  assert.ok(texTargets.every((t) => t === 0x0de2 || t === envMutable.gl.DRAW_FRAMEBUFFER), 'mutable TEXTURE_2D override is used on frame 2');
  assert.ok(texTargets.includes(0x0de2), 'changed TEXTURE_2D value was passed to bindTexture');
});

test('M905 parity: isBackdropBlurItem / collectBackdropBlurItems match the reference predicate', () => {
  const cases = [
    null, undefined, 0, '', [], [0, 0, 10, 10], new Uint8Array(4),
    { kind: 8, bounds: [0, 0, 10, 10] },
    { kind: 'BACKDROP_BLUR' },
    { kind: 'backdrop-blur' },
    { role: 'backdrop-blur', bounds: [0, 0, 10, 10] },
    { kind: RENDER_KIND.BOX, role: 'background', rect: [0, 0, 10, 10] },
    { kind: RENDER_KIND.GLYPH, bounds: [0, 0, 10, 10], blur: 3 },
    { bounds: [0, 0, 10, 10], blur: 4, radius: [0, 0, 0, 0], opacity: 1 },
    { type: 'backdrop-blur' }, { type: 'BACKDROP_BLUR' }, { type: 'other' },
    { blurPx: 3, rect: [0, 0, 1, 1] }, { blurPx: 3 }, { backdropBlur: 2 }, { blur: 0 },
  ];
  for (const item of cases) {
    assert.equal(isBackdropBlurItem(item), refIsBackdropBlurItem(item), `predicate parity for ${JSON.stringify(item)}`);
  }

  const mixed = [null, undefined, { kind: 1, rect: [0, 0, 10, 10] }, makeBackdropItem({ nodeId: 2 }), 0, false, '', makeBackdropItem({ nodeId: 3 }), { kind: 'x' }];
  const expected = mixed
    .map((item, i) => (item !== null && item !== undefined && refIsBackdropBlurItem(item) ? { item, itemIndex: i } : null))
    .filter(Boolean);
  assert.deepEqual(collectBackdropBlurItems(mixed), expected);
  assert.deepEqual(collectBackdropBlurItems({ items: mixed }), expected);
  assert.deepEqual(collectBackdropBlurItems({ backdropBlurs: mixed }), expected);
  const single = makeBackdropItem({ nodeId: 5 });
  assert.deepEqual(collectBackdropBlurItems(single), [{ item: single, itemIndex: 0 }]);
  assert.deepEqual(collectBackdropBlurItems([]), []);
  assert.deepEqual(collectBackdropBlurItems(null), []);

  // Segment extraction parity (indexed loops, same truthy/unwrap semantics).
  const a = makeBackdropItem({ nodeId: 6 });
  const b = makeBackdropItem({ nodeId: 7 });
  assert.deepEqual(extractBackdropSegmentItems({}, { backdropItems: [{ item: a, itemIndex: 4 }, null, b, undefined, 0, false, ''] }), [a, b]);
  assert.deepEqual(extractBackdropSegmentItems({ backdropItems: [{ item: a }, 0] }, {}), [a]);
  assert.deepEqual(extractBackdropSegmentItems({ backdropBlurs: [null, a, 0, b] }, {}), [a, b]);
  assert.equal(extractBackdropSegmentItems({ items: [a] }, {}), null);
  assert.deepEqual(resolveSnapshotSegmentItems({ plan: { items: mixed } }, {}).map((e) => e.nodeId), [2, 3]);
});

test('M905 parity: requestAnimationFrame-free mask clone keeps exact JSON shape', () => {
  // backdrop pass result.mask must equal JSON round-trip of the normalized mask.
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, blur: (opts) => ({ passCount: 1, drawCalls: 1, region: opts.region }) });
  const res = pass.apply({
    items: [
      makeBackdropItem({ nodeId: 11, mask: { type: 'polygon', fillRule: 'evenodd', points: [[10, 10], [90, 10], [50, 60]] } }),
      makeBackdropItem({ nodeId: 12, bounds: [120, 20, 60, 60], rect: [120, 20, 60, 60], mask: { type: 'inset', rect: [120, 20, 60, 60], round: { horizontal: [6, 6, 6, 6], vertical: [3, 3, 3, 3] } } }),
    ],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items[0].mask, { type: 'polygon', fillRule: 'evenodd', points: [[10, 10], [90, 10], [50, 60]] });
  assert.deepEqual(res.items[1].mask, { type: 'inset', rect: [120, 20, 60, 60], round: { radii: [6, 6, 6, 6], verticalRadii: [3, 3, 3, 3] } });
  assert.notEqual(res.items[0].mask.points[0], res.items[1].mask.rect, 'cloned masks are distinct objects');
});
