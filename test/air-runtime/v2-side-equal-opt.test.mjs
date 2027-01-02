// V2SIDEQOPT: differential parity for v2SideValueSnapshotEqual against the
// baseline module pinned at fixed 40-char commit BASELINE_SHA. Covers 1000+
// random similar / one-field-mutated pairs plus mutation negatives and edge
// boundaries (NaN, -0/+0, undefined vs missing key, sparse holes, key order,
// non-enumerable keys, prototypes, typed arrays, depth limit 32, cycles).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const BASELINE_SHA = '2eecb37d3a164a112b383f95e05034d8eca64b72';
const MODULE_REL = 'src/air-runtime/style-record-v2-normalize.mjs';
const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..');
const moduleDir = path.join(repoRoot, 'src', 'air-runtime');

async function buildHarness(source, label) {
  const importSpecs = new Set();
  const transformed = source
    .replace(
      /^import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?\s*$/gm,
      (_match, names, spec) => {
        importSpecs.add(spec);
        const bindings = names.split(',').map((raw) => {
          const trimmed = raw.trim();
          if (!trimmed) return null;
          const parts = trimmed.split(/\s+as\s+/);
          return parts.length === 2 ? `${parts[0]}: ${parts[1]}` : trimmed;
        }).filter(Boolean).join(', ');
        return `const { ${bindings} } = __deps;`;
      },
    )
    .replace(/^export\s+(function|const|let|class)\s/gm, '$1 ')
    .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');

  const deps = {};
  for (const spec of importSpecs) {
    Object.assign(deps, await import(pathToFileURL(path.resolve(moduleDir, spec)).href));
  }
  const factorySource = `(function (__deps) {\n${transformed}\nreturn {\n`
    + 'v2SideValueSnapshot, v2SideValueSnapshotEqual, v2SideValueSnapshotObjectEqualSlow,\n'
    + 'V2_SIDE_SNAPSHOT_UNSUPPORTED,\n};\n})';
  const factory = vm.runInThisContext(factorySource, { filename: label });
  return factory(deps);
}

const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
const baselinePromise = buildHarness(baselineSource, `baseline-${BASELINE_SHA}.mjs`);
const currentPromise = buildHarness(
  readFileSync(path.join(repoRoot, MODULE_REL), 'utf8'),
  'current-style-record-v2-normalize.mjs',
);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rnd, list) {
  return list[Math.floor(rnd() * list.length) % list.length];
}

const PRIMITIVES = [
  0, -0, 1, -1, 2, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER,
  true, false, '', '0', '1', 'Arial', 'px', null, undefined,
];

function randomValue(rnd, depth, pool) {
  const roll = rnd();
  if (depth >= 4 || roll < 0.5) return pick(rnd, PRIMITIVES);
  if (roll < 0.7) {
    const len = Math.floor(rnd() * 6);
    const arr = new Array(len);
    for (let i = 0; i < len; i += 1) {
      if (rnd() >= 0.15) arr[i] = randomValue(rnd, depth + 1, pool);
    }
    return arr;
  }
  if (roll < 0.8) {
    const Ctor = pick(rnd, [Float32Array, Float64Array, Int8Array, Uint16Array, Int32Array]);
    const arr = new Ctor(Math.floor(rnd() * 5));
    for (let i = 0; i < arr.length; i += 1) arr[i] = pick(rnd, [0, -0, 1, -2.5, NaN, 7]);
    return arr;
  }
  const count = Math.floor(rnd() * 6);
  const obj = rnd() < 0.15 ? Object.create(null) : {};
  for (let i = 0; i < count; i += 1) {
    const key = pool.length > 0 && rnd() < 0.45
      ? pick(rnd, pool)
      : pick(rnd, ['a', 'b', 'c', 'fontFamilyId', 'extra', '0', '1', `k${Math.floor(rnd() * 20)}`]);
    pool.push(key);
    obj[key] = randomValue(rnd, depth + 1, pool);
  }
  return obj;
}

function cloneValue(value, depth = 0, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 40) return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      if (i in value) out[i] = cloneValue(value[i], depth + 1, seen);
    }
    return out;
  }
  if (ArrayBuffer.isView(value)) return new value.constructor(value);
  const proto = Object.getPrototypeOf(value);
  const out = proto === null ? Object.create(null) : (proto === Object.prototype ? {} : Object.create(proto));
  seen.set(value, out);
  for (const key of Object.keys(value)) out[key] = cloneValue(value[key], depth + 1, seen);
  return out;
}

function mutateOneField(value, rnd) {
  if (value === null || typeof value !== 'object') return pick(rnd, PRIMITIVES);
  if (ArrayBuffer.isView(value)) {
    if (value.length === 0) return new Float64Array(1);
    value[Math.floor(rnd() * value.length)] = pick(rnd, [0, -0, NaN, 99, -1.25]);
    return value;
  }
  if (Array.isArray(value)) {
    const choice = rnd();
    if (choice < 0.15) return value.concat([pick(rnd, PRIMITIVES)]);
    if (choice < 0.3) return value.slice(1);
    if (value.length === 0) {
      value.push(pick(rnd, [0, -0, undefined, NaN]));
      return value;
    }
    const idx = Math.floor(rnd() * value.length);
    if (choice < 0.45) {
      delete value[idx];
    } else {
      value[idx] = mutateOneField(value[idx], rnd);
    }
    return value;
  }
  const keys = Object.keys(value);
  const choice = rnd();
  if (choice < 0.2 || keys.length === 0) {
    value[`added_${Math.floor(rnd() * 8)}`] = pick(rnd, PRIMITIVES);
  } else if (choice < 0.4) {
    delete value[pick(rnd, keys)];
  } else if (choice < 0.5 && keys.length > 1) {
    // Same key/value pairs but rotated key order (slow-path territory).
    const rotated = {};
    const shift = 1 + Math.floor(rnd() * (keys.length - 1));
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[(i + shift) % keys.length];
      rotated[k] = value[k];
    }
    for (const k of keys) delete value[k];
    for (const k of Object.keys(rotated)) value[k] = rotated[k];
  } else {
    const key = pick(rnd, keys);
    value[key] = mutateOneField(value[key], rnd);
  }
  return value;
}

function nest(depth, leaf) {
  let cur = leaf;
  for (let i = 0; i < depth; i += 1) cur = { child: cur, idx: i };
  return cur;
}

test('v2SideValueSnapshotEqual matches fixed-sha baseline across 1500 random pairs and edge boundaries', async () => {
  const base = await baselinePromise;
  const cur = await currentPromise;
  const rnd = mulberry32(0x1010c0de);
  let trueCount = 0;
  let falseCount = 0;
  let unsupportedCount = 0;

  const check = (value, snapSource, label) => {
    const bSnap = base.v2SideValueSnapshot(snapSource, 0, []);
    const cSnap = cur.v2SideValueSnapshot(snapSource, 0, []);
    assert.equal(cSnap === cur.V2_SIDE_SNAPSHOT_UNSUPPORTED, bSnap === base.V2_SIDE_SNAPSHOT_UNSUPPORTED,
      `${label}: snapshot unsupported agreement`);
    if (bSnap === base.V2_SIDE_SNAPSHOT_UNSUPPORTED) unsupportedCount += 1;
    const expected = base.v2SideValueSnapshotEqual(value, bSnap);
    const actual = cur.v2SideValueSnapshotEqual(value, cSnap);
    assert.equal(typeof actual, 'boolean', `${label}: boolean return`);
    assert.equal(actual, expected, `${label}: equality mismatch (expected ${expected}, got ${actual})`);
    if (actual) trueCount += 1;
    else falseCount += 1;
    return actual;
  };

  // Explicit mutation negatives: baseline says false AND our code says false.
  const negatives = [
    [NaN, 0],
    [0, NaN],
    [0, -0],
    [-0, 0],
    [null, undefined],
    [undefined, null],
    ['0', 0],
    [false, 0],
    [[1], [1, undefined]],
    [[1, undefined], [1]],
    [{ a: undefined }, {}],
    [{}, { a: undefined }],
    [{ a: 1 }, { a: 1, b: undefined }],
    [{ a: 1, b: 2 }, { a: 2, b: 1 }],
    [{ 0: 'a' }, ['a']],
    [[1], { 0: 1, length: 1 }],
    [new Float32Array([0]), new Float64Array([0])],
    [new Float32Array([-0]), new Float32Array([0])],
    [new Float32Array([NaN]), new Float32Array([0])],
    [new Uint8Array([1, 2]), new Uint8Array([1, 2, 0])],
    [new DataView(new ArrayBuffer(8)), new DataView(new ArrayBuffer(8))],
    [new Date(0), new Date(0)],
    [{ nested: { v: -0 } }, { nested: { v: 0 } }],
    [{ nested: [1, { x: NaN }] }, { nested: [1, { x: 0 }] }],
    [nest(32, { leaf: 1 }), nest(32, { leaf: 1 })],
  ];
  for (let i = 0; i < negatives.length; i += 1) {
    const got = check(negatives[i][0], negatives[i][1], `negative#${i}`);
    assert.equal(got, false, `negative#${i} must be unequal`);
  }

  // Explicit positives / documented baseline semantics.
  assert.equal(check(NaN, NaN, 'NaN equals NaN'), true);
  assert.equal(check(-0, -0, '-0 equals -0'), true);
  assert.equal(check([NaN, -0], [NaN, -0], 'array NaN and -0'), true);
  assert.equal(check(new Float32Array([NaN, -0]), new Float32Array([NaN, -0]), 'typed NaN and -0'), true);
  assert.equal(check(new Array(3), [undefined, undefined, undefined], 'sparse holes equal undefined'), true);
  assert.equal(check([undefined, , undefined], new Array(3), 'mixed holes equal'), true);
  assert.equal(check({ a: undefined }, { a: undefined }, 'undefined own key present in both'), true);
  assert.equal(check({ b: 2, a: 1 }, { a: 1, b: 2 }, 'reordered keys equal via slow path'), true);
  assert.equal(check({ b: 2, a: 1, c: 3 }, { a: 1, b: 2, c: 3 }, 'rotated keys equal via slow path'), true);
  assert.equal(
    check(Object.assign(Object.create(null), { x: 1, y: -0 }), { y: -0, x: 1 }, 'null proto with reordered keys'),
    true,
  );
  const nonEnumExtra = { a: 1 };
  Object.defineProperty(nonEnumExtra, 'hidden', { value: 99, enumerable: false });
  assert.equal(check(nonEnumExtra, { a: 1 }, 'non-enumerable extra key ignored by for-in'), true);
  const nonEnumMismatch = {};
  Object.defineProperty(nonEnumMismatch, 'a', { value: 1, enumerable: false });
  assert.equal(check(nonEnumMismatch, { a: 1 }, 'non-enumerable snapshot key missing from for-in'), false);
  assert.equal(check(nest(31, { leaf: 1 }), nest(31, { leaf: 1 }), 'primitive at depth 32 supported'), true);
  assert.equal(check(nest(32, { leaf: 1 }), nest(32, { leaf: 1 }), 'primitive at depth 33 unsupported'), false);
  const transparentProxy = new Proxy({ a: 1 }, {});
  assert.equal(check(transparentProxy, { a: 1 }, 'transparent proxy over plain data compares equal'), true);

  const cyc = { a: 1 };
  cyc.self = cyc;
  assert.equal(check(cyc, cyc, 'cycle snapshot unsupported'), false);

  // Non-object snapshot inputs passed straight to Equal (parity for all shapes).
  for (const rawSnap of [null, undefined, 0, -0, NaN, 1, '', 's', true, false, base.V2_SIDE_SNAPSHOT_UNSUPPORTED]) {
    for (const rawVal of [null, undefined, 0, -0, NaN, 1, '', 's', true, false, {}, []]) {
      const expected = base.v2SideValueSnapshotEqual(rawVal, rawSnap);
      const actual = cur.v2SideValueSnapshotEqual(rawVal, rawSnap);
      assert.equal(actual, expected, `raw snapshot parity rawVal=${String(rawVal)} rawSnap=${String(rawSnap)}`);
    }
  }

  // 1500 random similar / one-field-different pairs (half cloned-identical, half mutated).
  for (let i = 0; i < 1500; i += 1) {
    const pool = [];
    const snapSource = randomValue(rnd, 0, pool);
    const value = cloneValue(snapSource);
    const doMutate = i % 2 === 1 || rnd() < 0.25;
    if (doMutate) mutateOneField(value, rnd);
    check(value, snapSource, `random#${i}`);
    if (doMutate && rnd() < 0.5) {
      // Extra perturbation on an already-mutated value increases near-miss density.
      mutateOneField(value, rnd);
      check(value, snapSource, `random-double-mutated#${i}`);
    }
  }

  assert.ok(trueCount > 400 && falseCount > 400,
    `both outcomes well exercised (true=${trueCount}, false=${falseCount}, unsupported=${unsupportedCount})`);
});
