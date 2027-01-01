import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

import * as fastAdapter from '../../src/air-assembly/background-layers-adapter.mjs';
import * as fastGeometry from '../../src/air-assembly/background-geometry.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function loadBaselineModule(relPath, tmpDir) {
  const source = execFileSync('git', ['show', `HEAD:${relPath}`], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const rewritten = source.replace(/from\s+(['"])(\.[^'"]+)\1/g, (_m, quote, spec) => {
    const abs = path.resolve(ROOT, path.dirname(relPath), spec);
    return `from ${quote}${pathToFileURL(abs).href}${quote}`;
  });
  const outFile = path.join(tmpDir, path.basename(relPath));
  fs.writeFileSync(outFile, rewritten, 'utf8');
  return import(`${pathToFileURL(outFile).href}?baseline=1`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-layers-fastpath-'));
const baseAdapter = await loadBaselineModule('src/air-assembly/background-layers-adapter.mjs', tmpDir);
const baseGeometry = await loadBaselineModule('src/air-assembly/background-geometry.mjs', tmpDir);

const CORE_WASM = fs.readFileSync(path.join(ROOT, 'crates/audit-core/dist/audit_core.wasm'));
const CORE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {}).exports;
const REAL_ADAPTER = createValueCoreAdapter({ exports: CORE_EXPORTS, memory: CORE_EXPORTS.memory });

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function linearLayer() {
  return {
    type: 'gradient',
    gradient: {
      type: 'linear',
      angle: 90,
      stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 }],
    },
  };
}

function urlLayer(url = 'card.png') {
  return { type: 'url', url };
}

function conicLayer(overrides = {}, layerOverrides = {}) {
  return {
    type: 'gradient',
    gradient: {
      type: 'conic',
      angle: 45,
      descriptor: 'at center',
      repeating: false,
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 1 }, position: '0%' },
        { color: { r: 0, g: 0, b: 1, a: 1 }, position: '180deg' },
      ],
      ...overrides,
    },
    ...layerOverrides,
  };
}

function hostiles() {
  const throwingType = {};
  Object.defineProperty(throwingType, 'type', { get() { throw new Error('type-boom'); }, enumerable: true });
  const throwingGradient = { type: 'gradient' };
  Object.defineProperty(throwingGradient, 'gradient', { get() { throw new Error('grad-boom'); }, enumerable: true });
  const throwingRepeat = { type: 'url', url: 'x.png' };
  Object.defineProperty(throwingRepeat, 'repeat', { get() { throw new Error('rep-boom'); }, enumerable: true });
  const revoked = Proxy.revocable({ type: 'gradient' }, {});
  revoked.revoke();
  return [throwingType, throwingGradient, throwingRepeat, revoked.proxy];
}

function layerCorpus() {
  const [h1, h2, h3, h4] = hostiles();
  const sparse = [];
  sparse.length = 4;
  sparse[1] = linearLayer();
  sparse[3] = conicLayer();
  const lengthThrower = new Proxy([linearLayer()], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('len-boom');
      return Reflect.get(target, prop, receiver);
    },
  });
  return [
    null,
    undefined,
    'conic-gradient(red, blue)',
    42,
    { length: 1, 0: linearLayer() },
    [],
    [linearLayer(), urlLayer()],
    [urlLayer('a.png'), linearLayer()],
    [linearLayer(), conicLayer(), urlLayer()],
    [conicLayer(), conicLayer({ angle: -450, from: '0.25turn', descriptor: 'at right 10px bottom 20%', repeating: true })],
    [conicLayer({ stops: [] })],
    [conicLayer({ kind: 'conic', stops: [{ color: 'red', position: 'var(--charge, 10%)' }, { color: [0, 0, 1, 1], position: { value: 0.5, unit: 'turn' } }] })],
    [conicLayer({ fromAngleDeg: null, angle: null, from: '90deg', stops: [{ position: 'var(--charge)', color: { r: 0.2, g: 0.4, b: 0.6, a: 0.8 } }, { position: '20px' }] })],
    [{ type: 'gradient', gradient: { type: 'linear', kind: 'conic', stops: [{ position: 0 }, { position: 1 }] } }],
    [{ type: 'gradient', gradient: { type: 'linear' }, repeat: 'repeat-x' }, urlLayer()],
    [{ type: 'url', url: 'a.png', backgroundRepeat: { x: 'round', y: 'space' } }, { type: 'url', url: 'b.png', repeat: false }],
    [{ type: 'url', url: 'a.png', backgroundRepeat: 'no-repeat repeat' }, { type: 'url', url: 'b.png', repeat: 'space no-repeat' }],
    [{ type: 'url', url: 'a.png', repeat: true }, { type: 'url', url: 'b.png', backgroundGeometry: { repeat: { x: 'repeat-x', y: 'bogus' } } }],
    [{ type: 'url', url: 'a.png', backgroundRepeat: '   ' }, { type: 'url', url: 'b.png', backgroundRepeat: '  no-repeat   repeat  ' }],
    [conicLayer({}, { backgroundRepeat: 'repeat-x' }), { type: 'url', url: 'u', backgroundRepeat: { x: 'round' } }],
    [conicLayer(), { type: CONIC_PAINT_UNSUPPORTED_TYPE_FOR_TEST, gradient: null }, linearLayer()],
    [h1, linearLayer(), h2],
    [linearLayer(), h3, conicLayer()],
    [h4],
    [conicLayer(), h4],
    sparse,
    Object.freeze([conicLayer(), linearLayer()]),
    lengthThrower,
  ];
}

const CONIC_PAINT_UNSUPPORTED_TYPE_FOR_TEST = 'conic-gradient';

test('M914 exports and src hygiene unchanged (no node: imports, identical export surface)', () => {
  assert.deepEqual(Object.keys(fastAdapter).sort(), Object.keys(baseAdapter).sort());
  assert.deepEqual(Object.keys(fastGeometry).sort(), Object.keys(baseGeometry).sort());
  for (const rel of ['src/air-assembly/background-layers-adapter.mjs', 'src/air-assembly/background-geometry.mjs']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /from\s+['"]node:/);
    assert.doesNotMatch(text, /import\s*\(\s*['"]node:/);
  }
});

test('M914 adaptBackgroundLayersForPaint matches baseline across corpus with vars null/undefined', () => {
  withProvider(REAL_ADAPTER, () => {
    const corpus = layerCorpus();
    for (const [i, input] of corpus.entries()) {
      for (const vars of [undefined, null]) {
        const expected = baseAdapter.adaptBackgroundLayersForPaint(input, vars);
        const actual = fastAdapter.adaptBackgroundLayersForPaint(input, vars);
        assert.deepEqual(actual, expected, `case ${i} deepEqual (vars=${String(vars)})`);
        assert.equal(actual === input, expected === input, `case ${i} by-reference identity (vars=${String(vars)})`);
        const again = fastAdapter.adaptBackgroundLayersForPaint(input, vars);
        assert.deepEqual(again, expected, `case ${i} repeat call deepEqual`);
        assert.equal(again === input, expected === input, `case ${i} repeat by-reference identity`);
      }
    }
  });
});

test('M914 adaptBackgroundLayersForPaint matches baseline with vars Map/object/function', () => {
  withProvider(REAL_ADAPTER, () => {
    const inputs = [
      [conicLayer({ from: 'var(--angle)', stops: [{ position: 'var(--charge)', color: { r: 1, g: 0, b: 0 } }, { position: '90deg', color: 'blue' }] })],
      [conicLayer({ stops: [{ position: 'var(--charge, 25%)' }] }), linearLayer()],
      [conicLayer({ angle: 'var(--missing)' })],
    ];
    const varsList = [
      new Map([['--charge', '40%'], ['--angle', '120deg']]),
      { '--charge': '0.75turn', '--angle': '1.5rad' },
      (name) => (name === '--charge' ? '72deg' : undefined),
      new Map(),
      null,
    ];
    for (const [i, input] of inputs.entries()) {
      for (const [j, vars] of varsList.entries()) {
        const expected = baseAdapter.adaptBackgroundLayersForPaint(input, vars);
        const actual = fastAdapter.adaptBackgroundLayersForPaint(input, vars);
        assert.deepEqual(actual, expected, `vars case ${i}/${j}`);
        assert.equal(actual === input, expected === input, `vars identity ${i}/${j}`);
      }
    }
  });
});

test('M914 adaptBackgroundLayersForPaint isolates caller mutations on cached outputs and inputs', () => {
  withProvider(REAL_ADAPTER, () => {
    const layers = [
      conicLayer({ stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: '10%' }, { color: { r: 0, g: 1, b: 0, a: 1 }, position: '50%' }] }, { backgroundRepeat: 'repeat-x' }),
      linearLayer(),
      urlLayer('bottom.png'),
    ];
    const expectedFirst = baseAdapter.adaptBackgroundLayersForPaint(layers);
    const first = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(first, expectedFirst);

    const conicEntry = first[0];
    first.reverse();
    conicEntry.conicStops[0].color[0] = 0.123;
    conicEntry.conicStops[0].offset = 999;
    conicEntry.gradient.stops[0].offset = -5;
    conicEntry.backgroundRepeat.x = 'mutated';
    conicEntry.extraField = true;
    first.push({ bogus: true });

    const second = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(second, expectedFirst, 'mutating prior output cannot poison next call');
    assert.notEqual(second, first);
    assert.notEqual(second[0], expectedFirst[0]);

    layers[2] = linearLayer();
    const afterArraySwap = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(afterArraySwap, baseAdapter.adaptBackgroundLayersForPaint(layers), 'in-place array element swap recomputes');

    layers[0].gradient.stops[0].position = '77%';
    const afterPropEdit = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(afterPropEdit, baseAdapter.adaptBackgroundLayersForPaint(layers), 'in-place gradient stop edit recomputes');

    layers[1].repeat = 'no-repeat';
    const afterRepeatEdit = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(afterRepeatEdit, baseAdapter.adaptBackgroundLayersForPaint(layers), 'in-place repeat edit recomputes');

    const clean = [linearLayer(), urlLayer()];
    assert.equal(fastAdapter.adaptBackgroundLayersForPaint(clean), clean);
    assert.equal(fastAdapter.adaptBackgroundLayersForPaint(clean), clean);

    const malformed = { type: 'gradient', gradient: { type: 'conic', stops: [] } };
    const repeatPlain = { type: 'url', url: 'p.png', repeat: 'repeat-x' };
    const sharedGradLinear = linearLayer();
    const mixed = [sharedGradLinear, conicLayer(), malformed, repeatPlain, urlLayer()];
    const expectedMixed = baseAdapter.adaptBackgroundLayersForPaint(mixed);
    const warmMixed = fastAdapter.adaptBackgroundLayersForPaint(mixed);
    assert.deepEqual(warmMixed, expectedMixed);
    assert.equal(warmMixed[0], sharedGradLinear, 'pass-through layer identity preserved on warm hit');
    assert.equal(warmMixed[0].gradient, sharedGradLinear.gradient);
    assert.equal(warmMixed[4], mixed[4], 'trailing pass-through url identity preserved on warm hit');
    assert.equal(warmMixed[2].gradient, malformed.gradient, 'unsupported marker keeps input gradient handle');
    assert.equal(warmMixed[3].gradient, repeatPlain.gradient, 'repeat copy keeps input gradient handle');
    assert.notEqual(warmMixed[3], repeatPlain);
    assert.notEqual(warmMixed[1], mixed[1]);
    assert.notEqual(warmMixed[1].gradient, mixed[1].gradient);
    assert.notEqual(warmMixed[1].conicStops, fastAdapter.adaptBackgroundLayersForPaint(mixed)[1].conicStops);
  });
});

test('M914 adaptBackgroundLayersForPaint deterministic randomized differential parity (warm + fresh inputs)', () => {
  withProvider(REAL_ADAPTER, () => {
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = (list) => list[Math.floor(rand() * list.length) % list.length];
    const pool = layerCorpus().filter((v) => {
      try { return Array.isArray(v) && typeof v.length === 'number' && v.length < 16; } catch { return false; }
    }).flat();
    pool.push(conicLayer(), linearLayer(), urlLayer(), conicLayer({ stops: [] }));
    for (let round = 0; round < 160; round += 1) {
      const count = Math.floor(rand() * 5);
      const arr = [];
      for (let j = 0; j < count; j += 1) {
        const item = pick(pool);
        let copy = item;
        if (item && typeof item === 'object' && rand() < 0.5) {
          try { copy = { ...item }; } catch { copy = item; }
        }
        arr.push(copy);
      }
      const expected = baseAdapter.adaptBackgroundLayersForPaint(arr, undefined);
      const first = fastAdapter.adaptBackgroundLayersForPaint(arr);
      assert.deepEqual(first, expected, `random round ${round} cold`);
      assert.equal(first === arr, expected === arr, `random round ${round} cold identity`);
      const second = fastAdapter.adaptBackgroundLayersForPaint(arr);
      assert.deepEqual(second, expected, `random round ${round} warm`);
      assert.equal(second === arr, expected === arr, `random round ${round} warm identity`);
      const twin = arr.slice();
      const fromTwin = fastAdapter.adaptBackgroundLayersForPaint(twin);
      assert.deepEqual(fromTwin, expected, `random round ${round} fresh array twin`);
    }
  });
});

test('M914 adaptBackgroundLayersForPaint bounded cache survives >256 distinct arrays', () => {
  withProvider(REAL_ADAPTER, () => {
    const seen = [];
    for (let i = 0; i < 300; i += 1) {
      const arr = [conicLayer({ angle: i }), linearLayer()];
      seen.push([arr, baseAdapter.adaptBackgroundLayersForPaint(arr)]);
      assert.deepEqual(fastAdapter.adaptBackgroundLayersForPaint(arr), seen[i][1]);
    }
    for (let i = 0; i < seen.length; i += 7) {
      assert.deepEqual(fastAdapter.adaptBackgroundLayersForPaint(seen[i][0]), seen[i][1]);
    }
  });
});

test('M914 conicProceduralParams matches baseline for gradient inputs and non-objects', () => {
  withProvider(REAL_ADAPTER, () => {
    const inputs = [
      null, undefined, 'conic', 7, true, [],
      conicLayer().gradient,
      conicLayer({ angle: 0, fromAngleDeg: -90.5, from: '0.25turn', descriptor: 'at right 10px bottom 20%', repeating: true }).gradient,
      conicLayer({ angle: null, fromAngleDeg: null, from: '2rad' }).gradient,
      conicLayer({ angle: null, fromAngleDeg: null, from: '  -45deg  ' }).gradient,
      conicLayer({ angle: 0, from: '1turn', descriptor: 'from 1turn at 30% 70%' }).gradient,
      conicLayer({ angle: undefined, fromAngleDeg: undefined, from: 120, descriptor: undefined }).gradient,
      conicLayer({ angle: NaN, fromAngleDeg: '45', from: 'garbage', descriptor: 'at bogus-bogus' }).gradient,
      conicLayer({ descriptor: 42, stops: [{ position: '33%', length: { value: 33, unit: '%' }, color: { r: 2, g: -1, b: 0.5 } }, { position: '10px', length: { value: 10, unit: 'px' }, color: [0.1, 0.2, 0.3, 0.4] }, { color: null }] }).gradient,
      conicLayer({ stops: [null, 5, 'x', {}, { offset: '90deg', color: { r: 0, g: 0, b: 1, a: 2 } }, { position: 0.25 }, { position: 0.75 }] }).gradient,
      conicLayer({ stops: [{ position: 'var(--charge, 20%)', color: { r: 1, g: 1, b: 0, a: 1 } }, { position: 'var(--other)', color: { r: 0, g: 1, b: 1 } }] }).gradient,
      Object.freeze(conicLayer({ stops: Object.freeze([Object.freeze({ position: '25%', color: Object.freeze({ r: 0.5, g: 0.25, b: 0.75, a: 1 }) }), Object.freeze({ position: '80%', color: { r: 1, g: 1, b: 1, a: 1 } })]) }).gradient),
    ];
    for (const [i, input] of inputs.entries()) {
      for (const vars of [undefined, null]) {
        const expected = baseGeometry.conicProceduralParams(input, vars);
        const actual = fastGeometry.conicProceduralParams(input, vars);
        assert.deepEqual(actual, expected, `conic case ${i} (vars=${String(vars)})`);
        const repeat = fastGeometry.conicProceduralParams(input, vars);
        assert.deepEqual(repeat, expected, `conic repeat case ${i}`);
        if (expected !== null && input) assert.notEqual(repeat, actual, 'cached conic params returns fresh outer object');
      }
    }
  });
});

test('M914 conicProceduralParams isolates deep caller mutations and tracks input edits', () => {
  withProvider(REAL_ADAPTER, () => {
    const grad = conicLayer({
      angle: 10,
      descriptor: 'at right 10px bottom 20%',
      stops: [{ position: '0%', color: { r: 1, g: 0, b: 0, a: 1 } }, { position: '50%' }, { position: '100%', color: { r: 0, g: 0, b: 1, a: 1 } }],
    }).gradient;
    const expected = baseGeometry.conicProceduralParams(grad);
    const first = fastGeometry.conicProceduralParams(grad);
    assert.deepEqual(first, expected);

    first.angleDeg = 12345;
    first.fromAngleDeg = -1;
    first.repeating = !first.repeating;
    first.kind = 'broken';
    first.center.x.offset.value = 888;
    first.center.x.offset.unit = 'em';
    first.center.x.keyword = 'left';
    first.center.y = { type: 'bogus' };
    first.stops[0].color[0] = 0.5;
    first.stops[0].offset = 0.99;
    first.stops[1].color[2] = 0.25;
    first.stops.length = 1;
    first.injected = 'yes';

    const second = fastGeometry.conicProceduralParams(grad);
    assert.deepEqual(second, expected, 'mutating cached conic result cannot poison later calls');
    assert.notEqual(second.center.x, first.center.x);
    assert.notEqual(second.stops[0].color, first.stops[0].color);

    grad.angle = 90;
    grad.stops[0].position = '30%';
    grad.stops[0].color.r = 0.25;
    assert.deepEqual(fastGeometry.conicProceduralParams(grad), baseGeometry.conicProceduralParams(grad), 'in-place gradient edit recomputes');

    grad.descriptor = 'at 40% 60%';
    assert.deepEqual(fastGeometry.conicProceduralParams(grad), baseGeometry.conicProceduralParams(grad), 'descriptor edit recomputes');

    grad.stops[1].length = { value: 12, unit: 'px' };
    grad.stops[1].position = null;
    assert.deepEqual(fastGeometry.conicProceduralParams(grad), baseGeometry.conicProceduralParams(grad), 'length stop edit recomputes');
  });
});

test('M914 conicProceduralParams never bypasses fail-closed kernel provider errors via cache', () => {
  const grad = conicLayer({ angle: -90, descriptor: 'at 30% 70%' }).gradient;
  withProvider(REAL_ADAPTER, () => {
    assert.deepEqual(fastGeometry.conicProceduralParams(grad), baseGeometry.conicProceduralParams(grad));
  });
  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.throws(() => fastGeometry.conicProceduralParams(grad), (err) => {
      assert.ok(err instanceof ValueCoreAdapterError);
      return true;
    });
    assert.throws(() => baseGeometry.conicProceduralParams(grad), ValueCoreAdapterError);

    const target = {};
    for (const name of Object.keys(CORE_EXPORTS)) {
      const value = CORE_EXPORTS[name];
      target[name] = name === 'air_style_value_parse_background_position'
        ? () => { throw new Error('injected trap after warm cache'); }
        : value;
    }
    setValueCoreAdapterProvider(createValueCoreAdapter({ exports: target, memory: CORE_EXPORTS.memory }));
    assert.throws(() => fastGeometry.conicProceduralParams(grad), ValueCoreAdapterError);
    assert.throws(() => baseGeometry.conicProceduralParams(grad), ValueCoreAdapterError);

    setValueCoreAdapterProvider(REAL_ADAPTER);
    assert.deepEqual(fastGeometry.conicProceduralParams(grad), baseGeometry.conicProceduralParams(grad));
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M914 conicProceduralParams bounded cache (256 entries) and conicParamsForLayers parity', () => {
  withProvider(REAL_ADAPTER, () => {
    const grads = [];
    for (let i = 0; i < 300; i += 1) {
      grads.push(conicLayer({ angle: i * 3, descriptor: `at ${(i % 90) + 1}% 50%` }).gradient);
    }
    for (const g of grads) {
      assert.deepEqual(fastGeometry.conicProceduralParams(g), baseGeometry.conicProceduralParams(g));
    }
    for (let i = 0; i < grads.length; i += 5) {
      assert.deepEqual(fastGeometry.conicProceduralParams(grads[i]), baseGeometry.conicProceduralParams(grads[i]));
    }
    const layers = [conicLayer(), linearLayer(), conicLayer({ angle: -30 }), { type: 'gradient', gradient: { kind: 'conic', stops: [{ position: '10%' }] } }];
    const expectedMap = baseGeometry.conicParamsForLayers(layers);
    const actualMap = fastGeometry.conicParamsForLayers(layers);
    assert.deepEqual([...actualMap.entries()], [...expectedMap.entries()]);
  });
});
