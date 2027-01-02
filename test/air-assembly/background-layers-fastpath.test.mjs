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

function loadBaselineModule(relPath, ref, tmpDir) {
  const source = execFileSync('git', ['show', `${ref}:${relPath}`], {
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
  return import(`${pathToFileURL(outFile).href}?baseline=${ref.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
}

let baseRef = 'audit-tower-base';
try {
  execFileSync('git', ['rev-parse', '--verify', 'audit-tower-base'], { cwd: ROOT, stdio: 'ignore' });
  const checkSrc = execFileSync('git', ['show', `audit-tower-base:src/air-assembly/background-geometry.mjs`], { cwd: ROOT, encoding: 'utf8' });
  if (checkSrc.includes('conicParamsCache')) baseRef = '759a084a';
} catch {
  baseRef = '759a084a';
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-layers-fastpath-'));
const baseAdapter = await loadBaselineModule('src/air-assembly/background-layers-adapter.mjs', baseRef, tmpDir);
const baseGeometry = await loadBaselineModule('src/air-assembly/background-geometry.mjs', baseRef, tmpDir);

const CORE_WASM = fs.readFileSync(path.join(ROOT, 'crates/audit-core/dist/audit_core.wasm'));
const CORE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {}).exports;
const REAL_ADAPTER = createValueCoreAdapter({ exports: CORE_EXPORTS, memory: CORE_EXPORTS.memory });
const CONIC_PAINT_UNSUPPORTED_TYPE_FOR_TEST = 'conic-gradient';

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
    [conicLayer(), { type: CONIC_PAINT_UNSUPPORTED_TYPE_FOR_TEST, gradient: null, conicStops: [{ offset: 0.5, color: [0.1, 0.2, 0.3, 0.4] }] }, linearLayer()],
    [h1, linearLayer(), h2],
    [linearLayer(), h3, conicLayer()],
    [h4],
    [conicLayer(), h4],
    sparse,
    Object.freeze([conicLayer(), linearLayer()]),
    lengthThrower,
  ];
}

test('M914 exports unchanged, zero cross-call cache state, no node: imports', () => {
  assert.deepEqual(Object.keys(fastAdapter).sort(), Object.keys(baseAdapter).sort());
  assert.deepEqual(Object.keys(fastGeometry).sort(), Object.keys(baseGeometry).sort());
  for (const rel of ['src/air-assembly/background-layers-adapter.mjs', 'src/air-assembly/background-geometry.mjs']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /from\s+['"]node:/);
    assert.doesNotMatch(text, /import\s*\(\s*['"]node:/);
    assert.doesNotMatch(text, /adaptLayersCache|readAdaptLayerSignature|conicParamsCache|readConicCacheSig|computeAdaptBackgroundLayersForPaint|computeConicProceduralParams/);
    assert.equal(text.includes('\r'), false, `${rel} must use LF line endings`);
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

test('M914 reviewer counterexample 1: marker conicStops/color edits are never shared across calls', () => {
  withProvider(REAL_ADAPTER, () => {
    const marker = {
      type: CONIC_PAINT_UNSUPPORTED_TYPE_FOR_TEST,
      gradient: { type: 'conic', stops: [{ position: '0%', color: { r: 1, g: 0, b: 0, a: 1 } }, { position: '100%' }] },
      conicStops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
      conicResolved: true,
      backgroundRepeat: { x: 'repeat', y: 'repeat' },
    };
    const layers = [marker, linearLayer()];
    const expectedFirst = baseAdapter.adaptBackgroundLayersForPaint(layers);
    const rCold = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(rCold, expectedFirst);

    const untouchedExpected = baseAdapter.adaptBackgroundLayersForPaint(layers);
    rCold[0].conicStops[0].color[0] = 0.123;
    rCold[0].conicStops[0].color[3] = 0.456;
    rCold[0].conicStops[0].offset = 999;
    rCold[0].conicStops.push({ offset: 5, color: [9, 9, 9, 9] });

    const next = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(next, untouchedExpected, 'caller mutation of returned marker conicStops/color does not leak into next call');
    assert.equal(next[0].conicStops[0].color[0], 1);
    assert.equal(next[0].conicStops[0].color[3], 1);
    assert.notEqual(next[0].conicStops, rCold[0].conicStops);

    marker.conicStops[1].color[2] = 0.77;
    marker.conicStops[1].offset = 0.9;
    const afterInputEdit = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(afterInputEdit, baseAdapter.adaptBackgroundLayersForPaint(layers), 'in-place input marker edit reflected');
  });
});

test('M914 reviewer counterexample 2: in-place layer.src change reflects immediately', () => {
  withProvider(REAL_ADAPTER, () => {
    const l0 = { type: 'url', url: 'a.png', src: 'a.png' };
    const layers = [l0, conicLayer(), { type: 'url', url: 'c.png', src: 'c.png', repeat: 'repeat-x' }];
    const first = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(first, baseAdapter.adaptBackgroundLayersForPaint(layers));
    l0.src = 'b.png';
    layers[2].src = 'd.png';
    const second = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.equal(second[0].src, 'b.png');
    assert.equal(second[2].src, 'd.png');
    assert.deepEqual(second, baseAdapter.adaptBackgroundLayersForPaint(layers));
    // Unchanged pass-through layers are returned by reference (baseline contract),
    // while the rewritten repeat layer is always a fresh copy.
    assert.equal(second[0], l0);
    assert.notEqual(second[2], layers[2]);
  });
});

test('M914 reviewer counterexample 3: in-place gradient stop rawPosition / raw / color.a changes reflect immediately', () => {
  withProvider(REAL_ADAPTER, () => {
    const grad = {
      type: 'conic',
      angle: 20,
      descriptor: 'at center',
      stops: [
        { rawPosition: '10%', color: { r: 0.5, g: 0.25, b: 0.75, a: 0.4 } },
        { raw: '50%', position: undefined, offset: undefined, color: { r: 1, g: 1, b: 1, a: 1 } },
        { position: '90%', color: { r: 0, g: 0, b: 1, a: 0.8 } },
      ],
    };
    const layers = [{ type: 'gradient', gradient: grad }];
    const first = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(first, baseAdapter.adaptBackgroundLayersForPaint(layers));

    grad.stops[0].rawPosition = '40%';
    grad.stops[0].color.a = 0.9;
    grad.stops[1].raw = '66%';
    grad.stops[2].color.a = 0.2;

    const second = fastAdapter.adaptBackgroundLayersForPaint(layers);
    assert.deepEqual(second, baseAdapter.adaptBackgroundLayersForPaint(layers));
    assert.equal(second[0].conicStops[0].offset, 0.4);
    assert.equal(second[0].conicStops[0].color[3], 0.9);
    assert.equal(second[0].conicStops[1].offset, 0.66);
    assert.equal(second[0].conicStops[2].color[3], 0.2);

    grad.stops[0].color.a = 0.3;
    const p1 = fastGeometry.conicProceduralParams(grad);
    const expectedP1 = baseGeometry.conicProceduralParams(grad);
    assert.deepEqual(p1, expectedP1);
    grad.stops[0].color.a = 0.95;
    const p2 = fastGeometry.conicProceduralParams(grad);
    assert.deepEqual(p2, baseGeometry.conicProceduralParams(grad));
    assert.notDeepEqual(p2.stops[0].color, p1.stops[0].color);
    p1.stops[0].color[3] = -7;
    assert.equal(fastGeometry.conicProceduralParams(grad).stops[0].color[3], 0.95);
  });
});

test('M914 randomized 1000-layer-list differential parity (conic markers, conicStops, vars branches, random mutations)', () => {
  withProvider(REAL_ADAPTER, () => {
    let seed = 0x9e3779b9;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const int = (n) => Math.floor(rand() * n) % n;
    const pick = (list) => list[int(list.length)];
    const colorStr = (arr) => (arr ? [rand(), rand(), rand(), rand()] : { r: rand(), g: rand(), b: rand(), a: rand() });
    const makeStop = () => {
      const posField = pick(['position', 'offset', 'rawPosition', 'raw', 'none']);
      const val = pick([0, 0.5, 1, `${int(100)}%`, `${int(360)}deg`, '0.5turn', { value: int(30), unit: pick(['px', 'em', '%', 'turn']) }, 'var(--p, 25%)']);
      const s = { color: colorStr(rand() < 0.5) };
      if (posField !== 'none') s[posField] = val;
      if (rand() < 0.2) s.length = { value: int(30), unit: 'px' };
      return rand() < 0.05 ? null : s;
    };
    const makeLayer = () => {
      const kind = int(7);
      if (kind === 0) {
        return { type: 'url', url: `img${int(4)}.png`, src: `src${int(4)}.png`, repeat: pick([undefined, 'repeat-x', 'no-repeat', 'space no-repeat', true, false]), backgroundRepeat: pick([undefined, 'repeat-y', { x: 'round', y: 'repeat' }]) };
      }
      if (kind === 1) {
        const stops = Array.from({ length: int(4) }, makeStop);
        return {
          type: 'gradient',
          gradient: {
            type: 'conic',
            angle: pick([undefined, 0, 45, -90, 720]),
            from: pick([undefined, '30deg', 'var(--a)', 'bad']),
            fromAngleDeg: pick([undefined, null, 15]),
            descriptor: pick([undefined, 'at center', 'at 30% 70%', 'at right 10px bottom 20%']),
            repeating: pick([false, true]),
            stops,
          },
          size: pick([undefined, 'cover', '50%']),
          repeat: pick([undefined, true, false, 'repeat-x']),
        };
      }
      if (kind === 2) {
        return { type: 'gradient', gradient: { type: pick(['linear', 'radial']), angle: int(360), stops: Array.from({ length: int(3) }, makeStop) } };
      }
      if (kind === 3) {
        const m = {
          type: CONIC_PAINT_UNSUPPORTED_TYPE_FOR_TEST,
          gradient: rand() < 0.5 ? { type: 'conic', stops: Array.from({ length: int(3) }, makeStop) } : null,
          conicStops: [{ offset: rand(), color: [rand(), rand(), rand(), rand()] }],
          conicResolved: true,
        };
        if (rand() < 0.3) m.backgroundRepeat = { x: 'no-repeat', y: 'repeat' };
        return m;
      }
      if (kind === 4) {
        return { type: 'gradient', gradient: { type: 'conic', kind: 'conic', stops: [] } };
      }
      if (kind === 5) {
        return { type: 'gradient', gradient: { type: 'linear', kind: pick(['linear', 'conic']), stops: [makeStop()] } };
      }
      return { type: 'url', url: `u${int(4)}.png`, repeat: 'repeat-y', position: pick([undefined, '50% 50%']) };
    };
    const varsPool = [
      undefined,
      null,
      new Map([['--p', '33%'], ['--a', '90deg']]),
      { '--p': '0.25turn', '--a': '45deg' },
      (name) => (name === '--p' ? '15deg' : undefined),
    ];
    for (let iter = 0; iter < 1000; iter += 1) {
      const count = int(5);
      const layers = Array.from({ length: count }, makeLayer);
      const vars = pick(varsPool);
      const expected1 = baseAdapter.adaptBackgroundLayersForPaint(layers, vars);
      const r1 = fastAdapter.adaptBackgroundLayersForPaint(layers, vars);
      assert.deepEqual(r1, expected1, `iter ${iter} call 1`);
      assert.equal(r1 === layers, expected1 === layers, `iter ${iter} identity 1`);

      // Mutate an arbitrary input field in place between the two calls.
      if (layers.length > 0 && rand() < 0.7) {
        const target = layers[int(layers.length)];
        if (target && typeof target === 'object') {
          target.src = `edited-${iter}`;
          target.url = `edited-${iter}.png`;
          if (target.gradient && typeof target.gradient === 'object' && Array.isArray(target.gradient.stops) && target.gradient.stops.length > 0) {
            const s = target.gradient.stops[int(target.gradient.stops.length)];
            if (s && typeof s === 'object') {
              s.rawPosition = `${int(100)}%`;
              s.position = `${int(100)}%`;
              if (s.color && typeof s.color === 'object' && !Array.isArray(s.color)) s.color.a = rand();
            }
            target.gradient.angle = int(360);
            target.gradient.descriptor = pick([undefined, 'at 20% 80%', 'at center']);
          }
          if (Array.isArray(target.conicStops) && target.conicStops.length > 0) {
            target.conicStops[0].offset = rand();
            if (Array.isArray(target.conicStops[0].color)) target.conicStops[0].color[0] = rand();
          }
          if (rand() < 0.2) layers[int(layers.length)] = makeLayer();
        }
      }
      const expected2 = baseAdapter.adaptBackgroundLayersForPaint(layers, vars);
      const r2 = fastAdapter.adaptBackgroundLayersForPaint(layers, vars);
      assert.deepEqual(r2, expected2, `iter ${iter} call 2 (post-mutation)`);

      // Caller mutates r2's nested arrays/objects -> must never affect subsequent call.
      if (Array.isArray(r2) && r2.length > 0 && r2 !== layers) {
        for (const entry of r2) {
          if (entry && Array.isArray(entry.conicStops)) {
            entry.conicStops[0] = { offset: -99, color: [-1, -1, -1, -1] };
            entry.conicStops.reverse();
          }
        }
      }
      const expected3 = baseAdapter.adaptBackgroundLayersForPaint(layers, vars);
      const r3 = fastAdapter.adaptBackgroundLayersForPaint(layers, vars);
      assert.deepEqual(r3, expected3, `iter ${iter} call 3 (after caller output mutation)`);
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
      }
    }
    for (const vars of [new Map([['--charge', '35%']]), { '--charge': '40%' }, null]) {
      const g = conicLayer({ from: 'var(--a, 10deg)', stops: [{ position: 'var(--charge, 5%)', color: { r: 1, g: 0, b: 0, a: 1 } }] }).gradient;
      assert.deepEqual(fastGeometry.conicProceduralParams(g, vars), baseGeometry.conicProceduralParams(g, vars));
    }
  });
});

test('M914 conicProceduralParams returns fresh non-shared objects on every call and reflects in-place edits', () => {
  withProvider(REAL_ADAPTER, () => {
    const grad = conicLayer({
      angle: 10,
      descriptor: 'at right 10px bottom 20%',
      stops: [
        { rawPosition: '0%', color: { r: 1, g: 0, b: 0, a: 1 } },
        { position: '50%' },
        { position: '100%', color: { r: 0, g: 0, b: 1, a: 1 } },
      ],
    }).gradient;
    const expected = baseGeometry.conicProceduralParams(grad);
    const first = fastGeometry.conicProceduralParams(grad);
    assert.deepEqual(first, expected);
    grad.stops[0].rawPosition = '25%';
    grad.stops[0].color.a = 0.25;
    const second = fastGeometry.conicProceduralParams(grad);
    assert.deepEqual(second, baseGeometry.conicProceduralParams(grad));
    assert.notDeepEqual(second, first, 'in-place edit reflected');

    assert.notEqual(second, expected);
    assert.notEqual(second.center, expected.center);
    assert.notEqual(second.center.x, expected.center.x);
    assert.notEqual(second.center.x.offset, expected.center.x.offset);
    assert.notEqual(second.stops, expected.stops);
    assert.notEqual(second.stops[0], expected.stops[0]);
    assert.notEqual(second.stops[0].color, expected.stops[0].color);

    first.angleDeg = 12345;
    first.center.x.offset.value = 888;
    first.stops[0].color[0] = 0.5;
    const third = fastGeometry.conicProceduralParams(grad);
    assert.deepEqual(third, second, 'mutating prior result cannot affect later calls');
  });
});

test('M914 conicProceduralParams preserves fail-closed kernel provider errors', () => {
  const grad = conicLayer({ angle: -90, descriptor: 'at 30% 70%' }).gradient;
  withProvider(REAL_ADAPTER, () => {
    assert.deepEqual(fastGeometry.conicProceduralParams(grad), baseGeometry.conicProceduralParams(grad));
  });
  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.throws(() => fastGeometry.conicProceduralParams(grad), ValueCoreAdapterError);
    assert.throws(() => baseGeometry.conicProceduralParams(grad), ValueCoreAdapterError);

    const target = {};
    for (const name of Object.keys(CORE_EXPORTS)) {
      const value = CORE_EXPORTS[name];
      target[name] = name === 'air_style_value_parse_background_position'
        ? () => { throw new Error('injected trap'); }
        : value;
    }
    setValueCoreAdapterProvider(createValueCoreAdapter({ exports: target, memory: CORE_EXPORTS.memory }));
    assert.throws(() => fastGeometry.conicProceduralParams(grad), ValueCoreAdapterError);

    setValueCoreAdapterProvider(REAL_ADAPTER);
    assert.deepEqual(fastGeometry.conicProceduralParams(grad), baseGeometry.conicProceduralParams(grad));
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M914 conicParamsForLayers parity on mixed layers', () => {
  withProvider(REAL_ADAPTER, () => {
    const layers = [conicLayer(), linearLayer(), conicLayer({ angle: -30 }), { type: 'gradient', gradient: { kind: 'conic', stops: [{ position: '10%' }] } }];
    const expectedMap = baseGeometry.conicParamsForLayers(layers);
    const actualMap = fastGeometry.conicParamsForLayers(layers);
    assert.deepEqual([...actualMap.entries()], [...expectedMap.entries()]);
  });
});
