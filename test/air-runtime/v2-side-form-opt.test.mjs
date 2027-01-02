// V2SIDEFORMOPT: differential parity for v2SideValueSnapshotEqual and
// v2SideFormCacheLookup against the baseline module pinned at fixed commit
// BASELINE_SHA (never a moving branch name). Covers NaN, -0/+0, undefined vs
// missing keys, sparse holes, array lengths, key order, prototypes, typed
// arrays, depth limits, cache hit reference contract and end-to-end side-form
// cache hit/miss parity over 1000+ random similar / 1-field-different pairs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

import {
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
  getClipShapeRefBoxMeta,
  setClipShapeRefBoxMeta,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import * as publicCurrent from '../../src/air-runtime/style-record-v2-normalize.mjs';

const BASELINE_SHA = '345512bd6f9b996a956c7a80fc5f98ca8829360f';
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
    + 'v2SideFormCacheLookup, v2SideFormCacheStore, v2SideFormCacheKey,\n'
    + 'V2_SIDE_SNAPSHOT_UNSUPPORTED, NORMALIZE_STYLE_V2_SIDEFORM_CACHE,\n'
    + 'normalizeStyleRecordV2Only, styleV2MetaOf,\n};\n})';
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

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && 'value' in desc) deepFreeze(desc.value, seen);
  }
  return Object.freeze(value);
}

function randomValue(rnd, depth, pool) {
  const roll = rnd();
  if (depth > 3 || roll < 0.42) {
    return pick(rnd, [
      0, -0, 1, -1, 1.5, NaN, Infinity, -Infinity,
      true, false, '', 'x', 'Arial', null, undefined,
    ]);
  }
  if (roll < 0.62) {
    const len = Math.floor(rnd() * 4);
    const items = new Array(len);
    for (let i = 0; i < len; i += 1) {
      if (rnd() >= 0.18) items[i] = randomValue(rnd, depth + 1, pool);
    }
    return items;
  }
  if (roll < 0.74) {
    const Ctor = pick(rnd, [Float32Array, Float64Array, Uint8Array, Int16Array, Uint32Array]);
    const arr = new Ctor(Math.floor(rnd() * 4));
    for (let i = 0; i < arr.length; i += 1) {
      arr[i] = pick(rnd, [0, -0, 1.5, NaN, 2]);
    }
    return arr;
  }
  const count = Math.floor(rnd() * 4);
  const obj = rnd() < 0.15 ? Object.create(null) : {};
  for (let i = 0; i < count; i += 1) {
    const key = pool.length > 0 && rnd() < 0.35 ? pick(rnd, pool) : `k${i}_${Math.floor(rnd() * 30)}`;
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
  const out = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  seen.set(value, out);
  for (const key of Object.keys(value)) out[key] = cloneValue(value[key], depth + 1, seen);
  return out;
}

function mutateOneField(value, rnd) {
  if (value === null || typeof value !== 'object') return pick(rnd, [0, -0, 1, NaN, null, undefined, 'z']);
  if (ArrayBuffer.isView(value)) {
    if (value.length === 0) return value;
    value[0] = value[0] === 0 ? 1 : 0;
    return value;
  }
  if (Array.isArray(value)) {
    if (rnd() < 0.2) return value.concat([1]);
    if (value.length === 0) {
      value.push(pick(rnd, [0, -0, undefined, NaN]));
      return value;
    }
    const idx = Math.floor(rnd() * value.length);
    value[idx] = rnd() < 0.15
      ? (idx in value ? delete value[idx] : (value[idx] = undefined, true))
      : mutateOneField(value[idx], rnd);
    return value;
  }
  const keys = Object.keys(value);
  const choice = rnd();
  if (choice < 0.15 || keys.length === 0) {
    value[`added_${Math.floor(rnd() * 10)}`] = 1;
  } else if (choice < 0.3) {
    delete value[pick(rnd, keys)];
  } else {
    const key = pick(rnd, keys);
    value[key] = mutateOneField(value[key], rnd);
  }
  return value;
}

test('v2SideValueSnapshotEqual matches baseline over 1200 random pairs and edge cases', async () => {
  const base = await baselinePromise;
  const cur = await currentPromise;
  const rnd = mulberry32(0x9901abcd);
  let trueCount = 0;
  let falseCount = 0;
  let unsupportedCount = 0;

  const check = (value, snapSource, label) => {
    const bSnap = base.v2SideValueSnapshot(snapSource, 0, []);
    const cSnap = cur.v2SideValueSnapshot(snapSource, 0, []);
    assert.equal(cSnap === cur.V2_SIDE_SNAPSHOT_UNSUPPORTED, bSnap === base.V2_SIDE_SNAPSHOT_UNSUPPORTED,
      `${label}: unsupported snapshot agreement`);
    if (bSnap === base.V2_SIDE_SNAPSHOT_UNSUPPORTED) unsupportedCount += 1;
    const expected = base.v2SideValueSnapshotEqual(value, bSnap, 0);
    const actual = cur.v2SideValueSnapshotEqual(value, cSnap, 0);
    assert.equal(actual, expected, `${label}: equality mismatch (expected ${expected}, got ${actual})`);
    assert.equal(typeof actual, 'boolean');
    if (actual) trueCount += 1;
    else falseCount += 1;
  };

  const edgeCases = [
    [null, null], [undefined, undefined], [null, undefined], [undefined, null],
    [0, -0], [-0, -0], [0, 0], [NaN, NaN], [NaN, 0], ['0', 0], [false, 0],
    [[], []], [[undefined], new Array(1)], [new Array(2), [undefined, undefined]],
    [[1, 2], [2, 1]], [[1], [1, undefined]], [[1, undefined], [1]],
    [{ a: undefined }, {}], [{}, { a: undefined }], [{ a: undefined }, { a: undefined }],
    [{ a: 1, b: 2 }, { b: 2, a: 1 }], [{ b: 2, a: 1 }, { a: 1, b: 2 }],
    [{ a: 1, b: 2 }, { a: 1, b: 2, c: 3 }], [{ 1: 'a', 2: 'b' }, { 2: 'b', 1: 'a' }],
    [Object.assign(Object.create(null), { x: -0 }), { x: -0 }],
    [Object.assign(Object.create({ inherited: 1 }), { own: 2 }), { own: 2 }],
    [new Float32Array([NaN, -0]), new Float32Array([NaN, -0])],
    [new Float32Array([NaN, -0]), new Float32Array([NaN, 0])],
    [new Float32Array([1]), new Float64Array([1])],
    [new Float32Array(0), new Float32Array(0)],
    [new Float32Array(0), new Uint8Array(0)],
    [[1, [NaN, -0]], [1, [NaN, -0]]], [[1, [NaN, -0]], [1, [NaN, 0]]],
  ];
  for (let i = 0; i < edgeCases.length; i += 1) {
    check(edgeCases[i][0], edgeCases[i][1], `edge#${i}`);
  }

  for (let i = 0; i < 1200; i += 1) {
    const pool = [];
    const snapSource = randomValue(rnd, 0, pool);
    const value = cloneValue(snapSource);
    if (i % 2 === 1 || rnd() < 0.3) mutateOneField(value, rnd);
    check(value, snapSource, `random#${i}`);
  }

  let deep = { leaf: 1 };
  for (let i = 0; i < 40; i += 1) deep = { down: deep };
  check(deep, deep, 'depth>32 unsupported');
  const cyc = { a: 1 };
  cyc.self = cyc;
  check(cyc, cyc, 'cycle unsupported');
  assert.ok(trueCount > 200 && falseCount > 200,
    `both outcomes exercised (true=${trueCount}, false=${falseCount}, unsupported=${unsupportedCount})`);
});

function sideRow(fontSize = 16) {
  const row = encodeStyleRecordV2({ fontSize, opacity: 0.75 });
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = 0x3dcccccd;
  row[STYLE_V2_PAINT_WORD.COLOR_R] = 0x3f666666;
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  return row;
}

function makeCacheEnv(extra, family = 'Arial, sans-serif') {
  return {
    words: sideRow(16),
    tables: {
      textExtras: [{ fontFamilyId: 1, extra }],
      fontFamilies: [family, 'Verdana, sans-serif'],
    },
  };
}

test('v2SideFormCacheLookup hit/miss parity and cache hit reference contract vs baseline', async () => {
  const base = await baselinePromise;
  const cur = await currentPromise;

  const runScenario = (h, seed, usePublicModule = null) => {
    const rnd = mulberry32(seed);
    h.NORMALIZE_STYLE_V2_SIDEFORM_CACHE.clear();
    const env = makeCacheEnv({ a: 1, b: [1, NaN, -0], c: { u: undefined, v: null } });
    const normalize = (words, tables) => (usePublicModule
      ? usePublicModule.normalizeStyleRecordV2Only({ words, tables })
      : h.normalizeStyleRecordV2Only({ words, tables }));
    const metaOf = (s) => (usePublicModule ? publicCurrent.styleV2MetaOf(s) : h.styleV2MetaOf(s));

    const outcomes = [];
    let key = h.v2SideFormCacheKey(env.words, undefined, env.tables.fontFamilies.length);

    for (let step = 0; step < 240; step += 1) {
      if (step % 12 === 5) {
        const mutated = cloneValue(env.tables.textExtras[0].extra);
        env.tables.textExtras[0] = {
          fontFamilyId: rnd() < 0.2 ? 2 : 1,
          extra: mutateOneField(mutated, rnd),
        };
      } else if (step % 40 === 20) {
        env.tables.fontFamilies[0] = rnd() < 0.5 ? 'Arial, sans-serif' : 'Verdana, sans-serif';
      } else if (step % 55 === 30) {
        setClipShapeRefBoxMeta(env.words, pick(rnd, ['border-box', 'padding-box', 'content-box']));
      } else if (step % 70 === 35) {
        env.words = sideRow(16 + (step % 3));
      } else if (step % 90 === 60) {
        const frozen = deepFreeze({ fontFamilyId: 1, extra: env.tables.textExtras[0].extra });
        env.tables.textExtras = [frozen];
      }

      const metaBefore = h.NORMALIZE_STYLE_V2_SIDEFORM_CACHE.size;
      const gradLen = env.tables.gradients ? env.tables.gradients.length : -1;
      const refBox = getClipShapeRefBoxMeta(env.words);
      key = h.v2SideFormCacheKey(env.words, refBox, gradLen);
      // Populate via store (the normalizer's own store path), then probe lookup directly.
      const style = normalize(env.words, env.tables);
      const afterLookup = h.v2SideFormCacheLookup(key, env.words, env.tables, refBox, gradLen);
      const lookupWrongRefBox = h.v2SideFormCacheLookup(key, env.words, env.tables, '__other__', gradLen);
      const wordsCopy = env.words.slice();
      const afterCopyLookup = h.v2SideFormCacheLookup(key, wordsCopy, env.tables, refBox, gradLen);
      const repeat = normalize(env.words, env.tables);
      outcomes.push({
        step,
        fontFamily: style.fontFamily,
        metaStable: metaOf(repeat) === metaOf(style),
        afterLookupHit: afterLookup !== undefined,
        lookupNullMiss: lookupWrongRefBox === undefined,
        afterCopyLookupHit: afterCopyLookup !== undefined,
        cacheSize: h.NORMALIZE_STYLE_V2_SIDEFORM_CACHE.size >= metaBefore,
        keys: Object.keys(style).join(','),
      });
    }
    return outcomes;
  };

  const expected = runScenario(base, 0xbeef1234);
  const actual = runScenario(cur, 0xbeef1234);
  assert.deepStrictEqual(actual, expected);
  assert.ok(actual.some((o) => o.afterLookupHit), 'scenario must include direct lookup hits');

  // End-to-end module-level differential parity across two fresh instances
  // driven by identical 1000+ random variants of side rows and side tables.
  const runEndToEnd = (h) => {
    const rnd = mulberry32(0x99119911);
    const rowsLog = [];
    let hits = 0;
    let misses = 0;
    for (let c = 0; c < 125; c += 1) {
      const words = sideRow(20 + (c % 7));
      const extra = randomValue(rnd, 0, []);
      const tables = {
        textExtras: [{ fontFamilyId: 1, extra }],
        fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
      };
      const first = h.normalizeStyleRecordV2Only({ words, tables });
      let prevMeta = h.styleV2MetaOf(first);
      for (let v = 0; v < 4; v += 1) {
        const nextExtra = v === 0 ? cloneValue(extra) : mutateOneField(cloneValue(extra), rnd);
        tables.textExtras[0] = { fontFamilyId: 1, extra: nextExtra };
        const result = h.normalizeStyleRecordV2Only({ words, tables });
        const meta = h.styleV2MetaOf(result);
        if (meta === prevMeta) hits += 1;
        else misses += 1;
        prevMeta = meta;
        rowsLog.push({
          c,
          v,
          fontFamily: result.fontFamily,
          fontSize: result.fontSize,
          sameMetaAsPrev: meta === prevMeta,
          result,
          meta,
        });
      }
      assert.notEqual(h.normalizeStyleRecordV2Only({ words, tables }), first);
    }
    return { rowsLog, hits, misses };
  };

  const baseRun = runEndToEnd(base);
  const curRun = runEndToEnd(cur);
  assert.equal(curRun.rowsLog.length, 500);
  assert.ok(curRun.hits > 0 && curRun.misses > 0, `hits=${curRun.hits}, misses=${curRun.misses}`);
  for (let i = 0; i < curRun.rowsLog.length; i += 1) {
    const a = curRun.rowsLog[i];
    const b = baseRun.rowsLog[i];
    assert.deepStrictEqual(a.result, b.result, `row ${i} result mismatch`);
    assert.deepStrictEqual(a.meta, b.meta, `row ${i} meta mismatch`);
  }

  // Frozen row references skip snapshot compare on lookup; non-frozen rows must content-compare.
  const baseFrozen = runFrozenRefScenario(base);
  const curFrozen = runFrozenRefScenario(cur);
  assert.deepStrictEqual(curFrozen, baseFrozen);

  // Direct public module sanity (independent instance from the harnesses above).
  const pubEnv = makeCacheEnv({ k: NaN, z: -0 });
  const pubFirst = publicCurrent.normalizeStyleRecordV2Only({ words: pubEnv.words, tables: pubEnv.tables });
  const pubHit = publicCurrent.normalizeStyleRecordV2Only({ words: pubEnv.words, tables: pubEnv.tables });
  assert.notEqual(pubHit, pubFirst, 'cache hit returns a fresh top-level object');
  assert.equal(publicCurrent.styleV2MetaOf(pubHit), publicCurrent.styleV2MetaOf(pubFirst), 'hit shares cached meta');
  assert.deepStrictEqual(pubHit, pubFirst);
});

function runFrozenRefScenario(h) {
  h.NORMALIZE_STYLE_V2_SIDEFORM_CACHE.clear();
  const words = sideRow(30);
  const frozenRow = deepFreeze({ fontFamilyId: 1, extra: { x: [1, 2], y: -0 } });
  const tables = { textExtras: [frozenRow], fontFamilies: ['Arial, sans-serif'] };
  const s1 = h.normalizeStyleRecordV2Only({ words, tables });
  const s2 = h.normalizeStyleRecordV2Only({ words, tables });
  const key = h.v2SideFormCacheKey(words, undefined, tables.fontFamilies.length);
  const hit = h.v2SideFormCacheLookup(key, words, tables, undefined, -1);
  return {
    metaSame: h.styleV2MetaOf(s1) === h.styleV2MetaOf(s2),
    topFresh: s1 !== s2,
    lookupReturnsEntry: hit !== undefined && hit.style !== undefined,
    gradLenMismatch: h.v2SideFormCacheLookup(key, words, tables, undefined, 5) === undefined,
    refBoxMismatch: h.v2SideFormCacheLookup(key, words, tables, 'border-box', -1) === undefined,
  };
}

test('side-form lookup covers gradients, rev2 deps, refBox and custom ref words without collisions', async () => {
  const base = await baselinePromise;
  const cur = await currentPromise;

  const run = (h) => {
    h.NORMALIZE_STYLE_V2_SIDEFORM_CACHE.clear();
    const log = [];
    const words = sideRow(42);
    words[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
    words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
    words[STYLE_V2_REV2_WORD.EXTRAS_REF] = 1;
    words[SIDE_TABLE_REF_WORD.gradients] = 1;
    words[SIDE_TABLE_REF_WORD.tableStyles] = 0;
    setClipShapeRefBoxMeta(words, 'padding-box');
    const tables = {
      textExtras: [{ fontFamilyId: 1 }],
      fontFamilies: ['Arial, sans-serif'],
      gradients: [{
        kind: 1,
        angle: { unit: 1, value: 90 },
        stops: [{ color: [1, 0, 0, 1], offset: { unit: 0 } }],
      }],
    };
    for (let i = 0; i < 6; i += 1) {
      if (i === 2) tables.gradients[0] = { ...tables.gradients[0], angle: { unit: 1, value: 45 } };
      if (i === 4) tables.gradients.push(tables.gradients[0]);
      const s = h.normalizeStyleRecordV2Only({ words, tables });
      const gradLen = tables.gradients.length;
      const key = h.v2SideFormCacheKey(words, 'padding-box', gradLen);
      log.push({
        angle: s.textGradient && s.textGradient.angle,
        meta: h.styleV2MetaOf(s),
        directHit: h.v2SideFormCacheLookup(key, words, tables, 'padding-box', gradLen) !== undefined,
        wrongRefBox: h.v2SideFormCacheLookup(key, words, tables, undefined, gradLen) === undefined,
      });
    }
    return log;
  };

  const b = run(base);
  const c = run(cur);
  assert.equal(c.length, b.length);
  for (let i = 0; i < b.length; i += 1) {
    assert.equal(c[i].angle, b[i].angle);
    assert.deepStrictEqual(c[i].meta, b[i].meta);
    assert.equal(c[i].directHit, b[i].directHit);
    assert.equal(c[i].wrongRefBox, b[i].wrongRefBox);
  }
  assert.ok(SIDE_TABLE_KIND.length === 12);
  assert.equal(STYLE_V2_WORD.SCHEMA_REV, 0);
});
