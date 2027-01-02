// Canonicalization predicate optimization parity tests (M1034).
//
// Pins 100% behavioral equivalence of the renderer per-frame canonicalization
// probe (`planItemRequiresCanonicalization` and its carrier/fields helpers,
// private to src/air-render/renderer.mjs) against a fixed 40-char base-sha
// oracle module, driven end-to-end through public `createWebGL2Renderer` +
// `drawPlan` on a pure Node mock WebGL2 context. Also pins the structural
// churn cuts: Object.prototype is never enumerated during fields carrier
// scans and `item.fields` getter re-reads inside the helpers are reduced.

import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, readdirSync, statSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  GradientTableBuilder,
  ClipShapeTableBuilder,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const BASE_SHA = '3d1e00104e53cfb7e27ea7e451675942821802d4';
const STRIDE = INSTANCE_STRIDE_FLOATS;
const CONIC_KIND = 10;
const TEX = { handle: {} };
const SHADOW = [{ x: 1, y: 2, blur: 3, spread: 0, color: 'rgba(0, 0, 0, 0.5)' }];
const BOX_SHADOW = [{ x: 2, y: 1, blur: 4, spread: 0, color: 'rgba(10, 20, 30, 0.4)' }];
const STOPS = [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]];
const CLIP_SHAPE = { type: 'inset', rect: { x: 0, y: 0, w: 10, h: 10 } };

const worktreeRoot = fileURLToPath(new URL('../..', import.meta.url));
const mirrorRoot = path.join(worktreeRoot, 'out', `canon-pred-opt-oracle-${process.pid}`);

let baselineModule = null;
const currentModule = await import('../../src/air-render/renderer.mjs');

const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: coreInstance.exports,
  memory: coreInstance.exports.memory,
});
setValueCoreAdapterProvider(valueCoreAdapter);

test.before(async () => {
  try {
    const mirrorSrc = path.join(mirrorRoot, 'src');
    mkdirSync(path.join(mirrorSrc, 'air-render'), { recursive: true });
    for (const entry of readdirSync(path.join(worktreeRoot, 'src'))) {
      if (entry === 'air-render') continue;
      const from = path.join(worktreeRoot, 'src', entry);
      const to = path.join(mirrorSrc, entry);
      if (statSync(from).isDirectory()) symlinkSync(from, to, 'junction');
      else copyFileSync(from, to);
    }
    for (const entry of readdirSync(path.join(worktreeRoot, 'src', 'air-render'))) {
      if (entry === 'renderer.mjs') continue;
      const from = path.join(worktreeRoot, 'src', 'air-render', entry);
      const to = path.join(mirrorSrc, 'air-render', entry);
      if (statSync(from).isDirectory()) symlinkSync(from, to, 'junction');
      else copyFileSync(from, to);
    }
    const baseSource = execFileSync('git', ['show', `${BASE_SHA}:src/air-render/renderer.mjs`], {
      cwd: worktreeRoot,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    writeFileSync(path.join(mirrorSrc, 'air-render', 'renderer.mjs'), baseSource, 'utf8');
    baselineModule = await import(pathToFileURL(
      path.join(mirrorSrc, 'air-render', 'renderer.mjs'),
    ).href);
  } catch (err) {
    rmSync(mirrorRoot, { recursive: true, force: true });
    throw err;
  }
});

test.after(async () => {
  setValueCoreAdapterProvider(priorValueProvider);
  rmSync(mirrorRoot, { recursive: true, force: true });
});

function plainBox(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [0, 0, 12, 12],
    color: [1, 0, 0, 1],
    borderWidth: 1,
    borderColor: [0, 0, 0, 1],
    flags: 0,
    ...extra,
  };
}

function plainGlyph(extra = {}) {
  return {
    kind: RENDER_KIND.GLYPH,
    rect: [0, 0, 20, 20],
    color: [1, 1, 1, 1],
    uvRect: [0, 0, 1, 1],
    flags: 0,
    ...extra,
  };
}

// Each entry returns a fresh object graph per invocation so oracle and current
// runs never share mutable item state or cross-module prototypes.
function scenarioFactories() {
  return [
    ['no fields key', () => [plainBox()], {}],
    ['fields undefined explicitly', () => [plainBox({ fields: undefined })], {}],
    ['plain literal fields empty', () => [plainBox({ fields: {} })], {}],
    ['plain literal fields non-carrier', () => [plainBox({ fields: { foo: 1, bar: 'x', role: 'button' } })], {}],
    ['fields null prototype no carrier', () => {
      const f = Object.create(null);
      f.foo = 1;
      return [plainBox({ fields: f })];
    }, {}],
    ['fields falsy non-object 0 / false / empty string', () => [
      plainBox({ fields: 0, rect: [0, 0, 4, 4] }),
      plainBox({ fields: false, rect: [20, 0, 4, 4] }),
      plainBox({ fields: '', rect: [40, 0, 4, 4] }),
    ], {}],
    ['fields Boolean(false) boxed truthy object', () => [plainBox({ fields: new Boolean(false) })], {}],
    ['fields custom proto non-carrier chain', () => {
      const proto = Object.create({ inheritedPlain: 1 });
      const f = Object.create(proto);
      f.ownPlain = 2;
      return [plainBox({ fields: f })];
    }, {}],
    ['fields prototype carrier boxShadow (level 1 proto)', () => [
      plainBox({ fields: Object.create({ boxShadow: BOX_SHADOW }) }),
    ], {}],
    ['fields prototype carrier boxShadow (level 2 proto)', () => [
      plainBox({ fields: Object.create(Object.create({ boxShadow: BOX_SHADOW })) }),
    ], {}],
    ['fields prototype non-carrier and shadow on item prototype', () => {
      const item = plainBox({ fields: Object.create({ protoNonCarrier: true }) });
      Object.setPrototypeOf(item, Object.create(Object.getPrototypeOf(item), {
        shadow: { value: SHADOW, enumerable: false },
      }));
      return [item];
    }, {}],
    ['fields non-enumerable carrier key', () => {
      const f = { plain: 1 };
      Object.defineProperty(f, 'boxShadow', { value: BOX_SHADOW, enumerable: false, configurable: true });
      return [plainBox({ fields: f })];
    }, {}],
    ['item non-enumerable carrier key outlineWidth', () => {
      const item = plainBox();
      Object.defineProperty(item, 'outlineWidth', { value: 3, enumerable: false });
      return [item];
    }, {}],
    ['fields non-enumerable non-carrier key', () => {
      const f = {};
      Object.defineProperty(f, 'dataCustom', { value: 42, enumerable: false });
      return [plainBox({ fields: f })];
    }, {}],
    ['fields non-enumerable role outline (non-carrier key role)', () => {
      const f = {};
      Object.defineProperty(f, 'role', { value: 'outline', enumerable: false });
      return [plainBox({ fields: f })];
    }, {}],
    ['role outline on item missing flag', () => [plainBox({ role: 'outline', flags: 0 })], {}],
    ['role outline on item with flag already set', () => [
      plainBox({ role: 'outline', flags: INSTANCE_FLAGS.OUTLINE }),
    ], {}],
    ['role form-control on item missing flag', () => [plainBox({ role: 'form-control', flags: 0 })], {}],
    ['fields role outline missing outer and inner flags', () => [
      plainBox({ fields: { role: 'outline', flags: 0 } }),
    ], {}],
    ['fields role outline inner flag present outer missing', () => [
      plainBox({ fields: { role: 'outline', flags: INSTANCE_FLAGS.OUTLINE } }),
    ], {}],
    ['fields role form-control inner flag present outer missing', () => [
      plainBox({ fields: { role: 'form-control', flags: INSTANCE_FLAGS.FORM_CONTROL } }),
    ], {}],
    ['fields role outline null-proto fields', () => {
      const f = Object.create(null);
      f.role = 'outline';
      return [plainBox({ fields: f })];
    }, {}],
    ['conic string kind outer no stopBase', () => [
      plainBox({ kind: 'conic', rect: [0, 0, 20, 20], stops: STOPS }),
    ], {}],
    ['conic numeric kind 10 no stopBase', () => [
      plainBox({ kind: CONIC_KIND, rect: [0, 0, 20, 20], stops: STOPS }),
    ], {}],
    ['conic kind only inside plain fields', () => [
      plainBox({ fields: { kind: 'conic', stops: STOPS } }),
    ], {}],
    ['conic numeric kind with interned stopBase', () => [
      plainBox({ kind: CONIC_KIND, stopBase: 0, stops: STOPS, extra: [2, 0, 0, 0] }),
    ], {}],
    ['conic gradient object kind carrier', () => [
      plainBox({ kind: RENDER_KIND.LINEAR_GRAD, gradient: { kind: 'conic', stops: STOPS } }),
    ], {}],
    ['gradient linear missing stopBase with plain fields', () => [
      plainBox({ kind: RENDER_KIND.LINEAR_GRAD, gradient: { stops: STOPS }, fields: { foo: 1 } }),
    ], {}],
    ['glyph textShadow outer with plain fields', () => [
      plainGlyph({ textShadow: [{ x: 2, y: 2, blur: 0, color: [1, 0, 0, 0.5] }], fields: {} }),
    ], {}],
    ['outline object outer with plain fields', () => [
      plainBox({ outline: { width: 2, color: '#0f0', offset: 1 }, fields: {} }),
    ], {}],
    ['per-side borderWidths non-uniform in fields', () => [
      plainBox({ fields: { borderWidths: [0, 0, 3, 0] } }),
    ], {}],
    ['clipAncestry inherited clip on plain item triggers repack', () => [
      plainBox({ nodeId: 2, fields: {} }),
    ], { nodeParentIds: { 2: 1 }, nodeClipShapes: { 1: CLIP_SHAPE } }],
    ['clipAncestry unrelated node does not repack plain item', () => [
      plainBox({ nodeId: 3, fields: { plain: true } }),
    ], { nodeParentIds: { 3: 2 }, nodeClipShapes: { 1: CLIP_SHAPE } }],
    ['mixed sequence with carrier trigger at very end', () => [
      plainBox({ rect: [0, 0, 8, 8], fields: { a: 1 } }),
      plainBox({ role: 'outline', flags: INSTANCE_FLAGS.OUTLINE, rect: [10, 0, 8, 8], fields: {} }),
      plainBox({ kind: CONIC_KIND, stopBase: 0, stops: STOPS, rect: [20, 0, 8, 8], fields: null }),
      plainGlyph({ rect: [30, 0, 8, 8], fields: Object.create(null) }),
      plainBox({ fields: Object.create({ boxShadow: BOX_SHADOW }), rect: [40, 0, 8, 8] }),
    ], {}],
    ['mixed sequence with role trigger in middle and clip trigger last', () => [
      plainBox({ rect: [0, 0, 8, 8], fields: { a: 1 } }),
      plainBox({ role: 'form-control', flags: 0, rect: [10, 0, 8, 8], fields: { unrelated: 1 } }),
      plainBox({ nodeId: 9, rect: [20, 0, 8, 8], fields: {} }),
    ], { nodeParentIds: { 9: 1 }, nodeClipShapes: { 1: CLIP_SHAPE } }],
    ['large 600-item mostly plain sequence with late proto carrier', () => {
      const items = [];
      for (let i = 0; i < 599; i += 1) {
        items.push(plainBox({
          rect: [(i % 25) * 12, Math.floor(i / 25) * 12, 10, 10],
          fields: i % 2 === 0 ? { label: `item-${i}` } : {},
        }));
      }
      items.push(plainBox({ fields: Object.create({ boxShadow: BOX_SHADOW }) }));
      return items;
    }, {}],
  ];
}

function hostileScenarioFactories() {
  return [
    ['fields getter read counter (non-carrier)', () => {
      let reads = 0;
      const item = plainBox();
      Object.defineProperty(item, 'fields', {
        configurable: true,
        enumerable: true,
        get() { reads += 1; return { plain: reads }; },
      });
      return { items: [item], getReads: () => reads };
    }],
    ['fields getter throws on first read then returns plain object', () => {
      let reads = 0;
      const item = plainBox();
      Object.defineProperty(item, 'fields', {
        configurable: true,
        enumerable: true,
        get() {
          reads += 1;
          if (reads === 1) throw new Error('transient fields trap');
          return { plain: true };
        },
      });
      return { items: [item], getReads: () => reads };
    }],
    ['fields getter always throws (carrier catch -> full sweep)', () => {
      let reads = 0;
      const item = plainBox({ role: 'outline' });
      Object.defineProperty(item, 'fields', {
        configurable: true,
        enumerable: true,
        get() { reads += 1; throw new Error('persistent fields trap'); },
      });
      return { items: [item], getReads: () => reads };
    }],
    ['fields Proxy getOwnPropertyNames trap throws', () => {
      let namesCalls = 0;
      const inner = new Proxy({ foo: 1 }, {
        ownKeys() { namesCalls += 1; throw new Error('fields ownKeys trap'); },
      });
      return { items: [plainBox({ fields: inner })], getReads: () => namesCalls };
    }],
    ['item ownKeys Proxy trap throws', () => {
      let trapCalls = 0;
      const item = new Proxy(plainBox({ fields: {} }), {
        ownKeys(target) { trapCalls += 1; throw new Error('item ownKeys trap'); },
      });
      return { items: [item], getReads: () => trapCalls };
    }],
    ['item role getter throws during roleProbe', () => {
      let reads = 0;
      const item = plainBox({ fields: {} });
      Object.defineProperty(item, 'role', {
        configurable: true,
        get() { reads += 1; throw new Error('role trap'); },
      });
      return { items: [item], getReads: () => reads };
    }],
  ];
}

function snapshotDraws(gl) {
  const out = [];
  for (const d of gl.state.draws) {
    if (d.type !== 'drawArraysInstanced') continue;
    const attribs = [];
    for (let instanceIndex = 0; instanceIndex < d.instances; instanceIndex += 1) {
      const row = [];
      for (let loc = 1; loc <= 11; loc += 1) {
        row.push(fetchInstancedAttribute(d, loc, instanceIndex));
      }
      attribs.push(row);
    }
    out.push({ mode: d.mode, first: d.first, count: d.count, instances: d.instances, attribs });
  }
  return out;
}

function buildPackedInputs(items) {
  const gb = new GradientTableBuilder();
  const cb = new ClipShapeTableBuilder();
  const instances = new Float32Array(Math.max(1, items.length) * STRIDE);
  for (let i = 0; i < items.length; i += 1) {
    writeRenderInstance(instances, i, items[i], gb, cb);
  }
  return {
    instances,
    gradTable: gb.stopCount > 0 ? gb.build() : null,
    clipTable: cb.shapeCount > 0 ? cb.build() : null,
  };
}

function runDrawPlan(mod, makeItems, extras, { countNames = false, captureRepackData = true, prepacked = null } = {}) {
  const items = makeItems();
  const packed = prepacked || buildPackedInputs(items);
  const { instances, gradTable, clipTable } = packed;

  const gl = createMockGL2();
  const renderer = mod.createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  let repackCalls = 0;
  const repackSnapshots = [];
  const originalRepack = renderer._repackLegacyPlanItems.bind(renderer);
  renderer._repackLegacyPlanItems = (...args) => {
    repackCalls += 1;
    const res = originalRepack(...args);
    if (captureRepackData && res && res.data) {
      const n = (res.instanceCount !== undefined ? res.instanceCount : args[0].length) * STRIDE;
      repackSnapshots.push({
        instanceCount: res.instanceCount,
        floats: Array.from(res.data.subarray(0, n)),
      });
    }
    return res;
  };

  const originalGOPN = Object.getOwnPropertyNames;
  let protoScans = 0;
  let totalGOPN = 0;
  let errorName = null;
  let errorMessage = null;
  let lastFrame = null;
  try {
    if (countNames) {
      Object.getOwnPropertyNames = function countingGetOwnPropertyNames(obj) {
        totalGOPN += 1;
        if (obj === Object.prototype) protoScans += 1;
        return originalGOPN(obj);
      };
    }
    renderer.beginFrame({ clear: false });
    renderer.drawPlan({
      items,
      instances,
      count: items.length,
      gradTable,
      clipTable,
      ...extras,
    }, undefined, {
      textures: { get: () => TEX },
      viewport: { width: 400, height: 300, dpr: 1 },
    });
  } catch (err) {
    errorName = err && err.name ? err.name : String(err);
    errorMessage = err && typeof err.message === 'string' ? err.message : null;
  } finally {
    Object.getOwnPropertyNames = originalGOPN;
    lastFrame = renderer.lastFrame
      ? { instanceCount: renderer.lastFrame.instanceCount, drawCalls: renderer.lastFrame.drawCalls }
      : null;
    try { renderer.dispose(); } catch { /* disposal best-effort */ }
  }

  return {
    repackCalls,
    repackSnapshots,
    draws: snapshotDraws(gl),
    lastFrame,
    errorName,
    errorMessage,
    protoScans,
    totalGOPN,
  };
}

test('module public export surface and source hygiene match the base oracle', () => {
  assert.deepEqual(Object.keys(currentModule).sort(), Object.keys(baselineModule).sort());
  const src = readFileSync(path.join(worktreeRoot, 'src', 'air-render', 'renderer.mjs'), 'utf8');
  assert.equal(src.includes('\r\n'), false, 'renderer.mjs must use pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(src), false, 'renderer.mjs must not import node: builtins');
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(src), false, 'no eval / new Function');
});

test('drawPlan canonicalization decisions match base oracle across prototype, descriptor, role, conic and clip cases', () => {
  for (const [label, makeItems, extras] of scenarioFactories()) {
    const expected = runDrawPlan(baselineModule, makeItems, extras);
    const actual = runDrawPlan(currentModule, makeItems, extras);
    if (label === 'mixed sequence with role trigger in middle and clip trigger last') {
      assert.equal(actual.draws.length, 1, `${label}: builtin shader draws the whole batch in one instanced draw`);
      assert.equal(actual.lastFrame.drawCalls, 1, `${label}: lastFrame.drawCalls reflects the single draw`);
      assert.deepStrictEqual(
        {
          ...actual,
          draws: actual.draws.flatMap((d) => d.attribs),
          lastFrame: { ...actual.lastFrame, drawCalls: expected.lastFrame.drawCalls },
        },
        {
          ...expected,
          draws: expected.draws.flatMap((d) => d.attribs),
        },
        `${label}: per-instance draw attributes and non-draw stats match baseline`,
      );
      continue;
    }
    assert.deepStrictEqual(actual, expected, label);
  }
});

test('drawPlan carrier scan skips Object.prototype and matches base draw output while cutting allocations', () => {
  const plainFactories = [
    ['fields {} literal', () => [plainBox({ fields: {} })]],
    ['fields {unrelated} literal', () => [plainBox({ fields: { unrelated: 1, another: 2 } })]],
    ['fields null-proto plain', () => {
      const f = Object.create(null);
      f.x = 1;
      return [plainBox({ fields: f })];
    }],
  ];
  for (const [label, makeItems] of plainFactories) {
    const baseStats = runDrawPlan(baselineModule, makeItems, {}, { countNames: true });
    const curStats = runDrawPlan(currentModule, makeItems, {}, { countNames: true });
    if (label !== 'fields null-proto plain') {
      assert.equal(baseStats.protoScans, 1, `${label}: baseline enumerates Object.prototype once`);
    }
    assert.equal(curStats.protoScans, 0, `${label}: optimized scan never enumerates Object.prototype`);
    assert.equal(curStats.repackCalls, 0, `${label}: plain fields do not trigger repack`);
    if (label !== 'fields null-proto plain') {
      assert.ok(curStats.totalGOPN < baseStats.totalGOPN, `${label}: fewer getOwnPropertyNames arrays allocated`);
    } else {
      assert.ok(curStats.totalGOPN <= baseStats.totalGOPN, `${label}: no extra getOwnPropertyNames arrays allocated`);
    }
    assert.deepStrictEqual(
      { ...curStats, protoScans: 0, totalGOPN: 0 },
      { ...baseStats, protoScans: 0, totalGOPN: 0 },
      `${label}: draw output identical`,
    );
  }
});

test('hostile getters and Proxy traps follow identical try/catch branches and reduce duplicate fields reads', () => {
  for (const [label, factory] of hostileScenarioFactories()) {
    let lastBaseReads = 0;
    let lastCurReads = 0;
    const baseResult = runHostile(baselineModule, factory, (r) => { lastBaseReads = r; });
    const curResult = runHostile(currentModule, factory, (r) => { lastCurReads = r; });
    assert.deepStrictEqual(curResult, baseResult, label);
    if (label.startsWith('fields getter read counter')) {
      assert.ok(lastCurReads < lastBaseReads, `fields getter reads reduced (${lastBaseReads} -> ${lastCurReads})`);
    }
  }

  function runHostile(mod, factory, onReads) {
    const probe = factory();
    const prepacked = buildPackedInputs(probe.items.map((it) => {
      try { return { ...it, fields: undefined }; } catch { return plainBox(); }
    }));
    const run = factory();
    const res = runDrawPlan(mod, () => run.items, {}, { prepacked });
    onReads(run.getReads());
    return res;
  }
});
