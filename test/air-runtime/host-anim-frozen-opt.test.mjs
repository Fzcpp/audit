// M962: positive-only proven-frozen memo in host-animation-sampler
// (`provenFrozenValueRoots` + lazy `seen` allocation in `isDeeplyFrozenValue`).
//
// Exercised through the public sampler API (`createHostAnimationSampler`):
//   - shallow-frozen root + unfrozen deep child: first check returns false
//     (deep unfrozen child is probed via Object.isFrozen); after freezing the
//     deep child, the second check returns true (false was NEVER memoized) and
//     a third check hits the proven-frozen WeakSet with zero isFrozen calls;
//   - pure deeply frozen root: passes twice, second check performs zero
//     recursive traversal (no Object.isFrozen calls and no getter invocations);
//   - Map / Set / TypedArray / ArrayBuffer under a frozen root never enter the
//     proven-frozen WeakSet (Map/Set internal slots stay mutable even when
//     Object.freeze'd), so the root is re-probed on every call;
//   - sampled output rows stay identical across repeated frames and freezing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_RECORD_V2_SCHEMA_REV_V3 } from '../../src/air-contracts/style-record-v2.mjs';
import { createHostAnimationSampler } from '../../src/air-runtime/host-animation-sampler.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const RAW_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const CORE = { exports: RAW_INSTANCE.exports, memory: RAW_INSTANCE.exports.memory };

const VALUE_CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const VALUE_CORE_BOUND = createValueCoreAdapter({
  exports: VALUE_CORE_INSTANCE.exports,
  memory: VALUE_CORE_INSTANCE.exports.memory,
});
let priorValueCoreProvider = null;

test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_BOUND);
});

test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  if (ArrayBuffer.isView(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

function makeVisits(tables) {
  const node = { nodeId: 1, nodeType: 1 };
  const row = new Uint32Array(128);
  row[0] = STYLE_RECORD_V2_SCHEMA_REV_V3;
  return {
    tables,
    visits: [{ node, styleRecordV2: row, style: {} }],
    transitionTimeMs: 16,
    transitionStartMs: 0,
    transitions: true,
  };
}

function sampleDigest(sampler, tables) {
  const input = makeVisits(tables);
  const out = sampler.sample(input);
  const hit = out.rowOf(input.visits[0].node, null);
  return { stats: { ...out.stats }, row: hit === null ? null : Array.from(hit.row) };
}

function withIsFrozenSpy(fn) {
  const original = Object.isFrozen;
  const checked = [];
  Object.isFrozen = function isFrozenSpy(value) {
    checked.push(value);
    return original.call(this, value);
  };
  try {
    return fn(checked);
  } finally {
    Object.isFrozen = original;
  }
}

test('M962 shallow-frozen deep-unfrozen: first false is not memoized; after freezing deep child second is true and third skips recursion', () => {
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const deepLeaf = { k: 1 };
    const f0 = Object.freeze({
      offset: 0,
      declarations: Object.freeze({ opacity: '0' }),
      extra: deepLeaf,
    });
    const frames = Object.freeze([f0]); // shallow-frozen root, deepLeaf unfrozen
    const keyframes = { fade: frames };
    const lookup = (name) => keyframes[name] || null;
    const row = new Uint32Array(128);
    row[0] = STYLE_RECORD_V2_SCHEMA_REV_V3;
    const node = { nodeId: 3, nodeType: 1 };
    const sampleFrames = () => {
      const visits = [{ node, styleRecordV2: row, style: { animation: 'fade 1000ms linear infinite' } }];
      const out = sampler.sample({ visits, timeMs: 100, keyframesOf: lookup, transitions: false });
      const hit = out.rowOf(node, null);
      return hit === null ? null : Array.from(hit.row);
    };
    const before = sampleFrames();

    const first = withIsFrozenSpy((checked) => {
      sampleFrames();
      return checked;
    });
    assert.ok(first.includes(frames), 'first check probes frames root Object.isFrozen');
    assert.ok(first.includes(f0), 'first check recurses to frozen frame element');
    assert.ok(first.includes(deepLeaf), 'first check recurses to unfrozen deep leaf');
    assert.equal(Object.isFrozen(deepLeaf), false);

    Object.freeze(deepLeaf);

    const second = withIsFrozenSpy((checked) => {
      sampleFrames();
      return checked;
    });
    assert.ok(second.includes(frames), 'false result was not cached: second check still probes frames root');
    assert.ok(second.includes(deepLeaf), 'second check re-traverses and observes newly frozen leaf');

    const targetNodes = new Set([frames, f0, deepLeaf]);
    const third = withIsFrozenSpy((checked) => {
      sampleFrames();
      return checked.filter((v) => targetNodes.has(v));
    });
    assert.equal(third.length, 0, 'third check hits proven-frozen WeakSet without probing target graph via Object.isFrozen');
    assert.deepEqual(sampleFrames(), before, 'freezing extra prop must not change sampled output');

    // Side-tables root case too: frozen tables root, unfrozen nested pool array.
    const poolArr = ['Inter'];
    const baseEmpty = emptyTables();
    for (const kind of SIDE_TABLE_KIND) {
      if (kind !== 'fontFamilies') baseEmpty[kind] = Object.freeze(baseEmpty[kind]);
    }
    const tRoot = Object.freeze({ ...baseEmpty, fontFamilies: poolArr });
    const tTargets = new Set([tRoot, poolArr, ...SIDE_TABLE_KIND.map((k) => tRoot[k])]);
    withIsFrozenSpy(() => sampleDigest(sampler, tRoot));
    Object.freeze(poolArr);
    const tSecond = withIsFrozenSpy((checked) => {
      sampleDigest(sampler, tRoot);
      return checked;
    });
    assert.ok(tSecond.includes(tRoot), 'shallow-frozen tables root with unfrozen pool array not cached as false');
    const tThird = withIsFrozenSpy((checked) => {
      sampleDigest(sampler, tRoot);
      return checked.filter((v) => tTargets.has(v));
    });
    assert.equal(tThird.length, 0, 'tables root becomes proven-frozen once pool array is frozen');
  } finally {
    sampler.dispose();
  }
});

test('M962 pure deeply frozen root returns true twice and second check does not recurse', () => {
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const tables = deepFreeze({
      ...emptyTables(),
      fontFamilies: ['"Inter", sans-serif', 'serif'],
      resources: ['a.png'],
    });
    const first = withIsFrozenSpy((checked) => {
      sampleDigest(sampler, tables);
      return checked.slice();
    });
    assert.ok(first.includes(tables), 'first check traverses and proves deep freeze');
    assert.ok(first.length > 1, 'first check calls Object.isFrozen on nested objects');

    const second = withIsFrozenSpy((checked) => {
      sampleDigest(sampler, tables);
      return checked.slice();
    });
    assert.equal(second.length, 0, 'second check performs zero Object.isFrozen calls (pure WeakSet hit)');

    // Getter-count proof on a second fresh deep-frozen graph: the getter is
    // evaluated during the first recursive proof and never again on cache hits.
    let getterCalls = 0;
    const frozenChild = deepFreeze({ value: 42, list: [1, 2, 3] });
    const accessorRoot = {};
    Object.defineProperty(accessorRoot, 'branch', {
      get() {
        getterCalls += 1;
        return frozenChild;
      },
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(accessorRoot, 'fontFamilies', { value: Object.freeze(['Inter']), enumerable: true });
    for (const kind of SIDE_TABLE_KIND) {
      if (kind !== 'fontFamilies') Object.defineProperty(accessorRoot, kind, { value: Object.freeze([]), enumerable: true });
    }
    Object.freeze(accessorRoot);

    withIsFrozenSpy(() => sampleDigest(sampler, accessorRoot));
    const callsAfterFirst = getterCalls;
    assert.ok(callsAfterFirst >= 1, 'first proof invoked getter');
    withIsFrozenSpy(() => sampleDigest(sampler, accessorRoot));
    assert.equal(getterCalls, callsAfterFirst, 'second check did not recurse into getter');
  } finally {
    sampler.dispose();
  }
});

test('M962 frozen root containing Map/Set/TypedArray/ArrayBuffer is never cached as immutable', () => {
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const row = new Uint32Array(128);
    row[0] = STYLE_RECORD_V2_SCHEMA_REV_V3;
    const node = { nodeId: 4, nodeType: 1 };
    const sampleWith = (frames) => {
      const lookup = () => frames;
      const visits = [{ node, styleRecordV2: row, style: { animation: 'fade 1000ms linear infinite' } }];
      sampler.sample({ visits, timeMs: 100, keyframesOf: lookup, transitions: false });
    };
    for (const container of [new Map([['a', 1]]), new Set([1]), new Uint32Array([1, 2]), new ArrayBuffer(8)]) {
      if (container instanceof Map || container instanceof Set) Object.freeze(container);
      const f = Object.freeze({
        offset: 0,
        declarations: Object.freeze({ opacity: '0' }),
        extra: container,
      });
      const frames = Object.freeze([f]);
      sampleWith(frames);
      const checkedAfter = withIsFrozenSpy((checked) => {
        sampleWith(frames);
        return checked;
      });
      assert.ok(checkedAfter.includes(frames), 'frames root reaching Map/Set/TypedArray/ArrayBuffer is never proven-frozen cached');
    }
  } finally {
    sampler.dispose();
  }
});

test('M962 keyframes path: shallow-frozen frames with unfrozen declarations re-check until deep-frozen, output identical', () => {
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const decl0 = { opacity: '0' };
    const decl1 = { opacity: '0.25' };
    const frame0 = { offset: 0, declarations: decl0 };
    const frame1 = { offset: 1, declarations: decl1 };
    const frames = Object.freeze([frame0, frame1]); // shallow-frozen: elements not frozen
    const keyframes = { fade: frames };
    const lookup = (name) => keyframes[name] || null;

    const row = new Uint32Array(128);
    row[0] = STYLE_RECORD_V2_SCHEMA_REV_V3;
    const node = { nodeId: 5, nodeType: 1 };
    const visits = [{ node, styleRecordV2: row, style: { animation: 'fade 1000ms linear infinite' } }];
    const sampleAt = (t) => {
      const out = sampler.sample({ visits, timeMs: t, keyframesOf: lookup, transitions: false });
      const hit = out.rowOf(node, null);
      return hit === null ? null : Array.from(hit.row);
    };

    const s0 = sampleAt(250);
    decl1.opacity = '0.75';
    const s1 = sampleAt(250);
    assert.notDeepEqual(s1, s0, 'unfrozen declarations edit changes sampled opacity before deep freeze');

    Object.freeze(decl0);
    Object.freeze(decl1);
    Object.freeze(frame0);
    Object.freeze(frame1);
    const frozenA = sampleAt(250);
    const frozenB = sampleAt(250);
    const frozenC = sampleAt(250);
    assert.deepEqual(frozenA, frozenB);
    assert.deepEqual(frozenB, frozenC);
    assert.deepEqual(frozenA, s1, 'freezing declarations must not change sampled values');
  } finally {
    sampler.dispose();
  }
});
