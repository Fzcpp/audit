/**
 * M1012: byte-exact memo key derivation and hit-path contracts for
 * parseFamilyListInput (familyArrayMemoTag) and descriptorMemoEntry / computeDescriptorMemoEntry
 * (descriptorFingerprint).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const BASELINE_SHA = '65d40bef66d6d83342a0b7802ee880ed1faf9028';
const here = dirname(fileURLToPath(import.meta.url));
const engineDir = join(here, '..', '..', 'src', 'air-assembly');

function loadBaseline() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-assembly/font-engine.mjs`], {
    cwd: engineDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const rewritten = source.replace(
    /(from\s+)(['"])(\.\.?\/[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(engineDir, spec)).href}'`,
  );
  const dir = mkdtempSync(join(tmpdir(), 'font-memo-key-opt-'));
  const file = join(dir, 'font-engine-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { file, dir };
}

const baselineBundle = loadBaseline();
let baselinePromise = null;
function getBaseline() {
  if (!baselinePromise) baselinePromise = import(pathToFileURL(baselineBundle.file).href);
  return baselinePromise;
}

test.after(() => {
  rmSync(baselineBundle.dir, { recursive: true, force: true });
});

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function assetFor({ fontHash = 0x0badf00d, advance = 620 } = {}) {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    codePoints: [0x09, 0x20, 0x41, 0x42, 0x56, 0x61, 0x62, 0x4e00, 0x4e2d],
    advancesUnits: [500, 250, advance, advance, advance, advance, advance, advance, advance],
    kernPairsUnits: [[0x41, 0x56, -80], [0x41, 0x42, -40]],
    coverageIntervals: [{ start: 0x09, end: 0x7e }, { start: 0x4e00, end: 0x4e2d }],
  };
}

function makeEngine(mod, extra = {}) {
  return mod.createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: {
      AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })),
      BoldSans: encodeFontAsset(assetFor({ fontHash: 0x33334444, advance: 700 })),
    },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
    ...extra,
  });
}

function outcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, name: err && err.name, message: err && err.message };
  }
}

function extractFunctionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} found in baseline`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

// Original depth-aware tag encoder from the baseline module, executed verbatim so every key
// string is compared byte-for-byte against the reference memoTag output.
function createReferenceMemoTag() {
  const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-assembly/font-engine.mjs`], {
    cwd: engineDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const memoTagSrc = extractFunctionSource(baselineSource, 'memoTag');
  const arrayMemoTagSrc = extractFunctionSource(baselineSource, 'arrayMemoTag');
  return new Function('isArrayValue', `${memoTagSrc}\n${arrayMemoTagSrc}\nreturn memoTag;`)(
    (v) => Array.isArray(v),
  );
}

test('M1012 familyArrayMemoTag produces byte-identical keys to reference memoTag on pure-string arrays', () => {
  const referenceMemoTag = createReferenceMemoTag();
  const engineSource = readFileSync(join(engineDir, 'font-engine.mjs'), 'utf8');
  const fastSrc = extractFunctionSource(engineSource, 'familyArrayMemoTag');
  const tagLenSrc = extractFunctionSource(engineSource, 'tagLengthOf');
  const fastTag = new Function(`${tagLenSrc}\n${fastSrc}\nreturn familyArrayMemoTag;`)();

  const strings = [
    '', 'a', 'serif', 'sans-serif', 'TestSans', 'Foo, Bar', '"Foo, Bar"', "'Quoted'", '  padded  ',
    '中文字体', '🙂emoji', '\\back\\slash', '"', '#', ':', ';', '|', '1#l', 's3:abc', '1#u2#b1',
    'A'.repeat(9), 'B'.repeat(10), 'C'.repeat(99), 'D'.repeat(100), 'E'.repeat(999), 'F'.repeat(1000),
  ];
  const exactCases = [
    [],
    ['a'],
    ['a', 'b'],
    ['TestSans'],
    ['TestSans', 'AltSans'],
    ['', '', ''],
    ['Foo, Bar', 'serif'],
    ['"Quoted"', "'Other'"],
    ['1#u', '2#b1', 's1:x'],
    ['中文字体', '🙂emoji'],
  ];
  for (const arr of exactCases) {
    const got = fastTag(arr);
    const want = referenceMemoTag(arr);
    assert.equal(got, want, `byte-equal key for ${JSON.stringify(arr)}`);
    assert.equal(Buffer.from(got, 'utf8').equals(Buffer.from(want, 'utf8')), true, 'utf8 bytes equal');
  }

  const seen = new Set();
  for (const c of strings) {
    const arr = [c];
    assert.equal(fastTag(arr), referenceMemoTag(arr));
  }
  const rng = makeRng(0x10120001);
  for (let iter = 0; iter < 4000; iter += 1) {
    const len = Math.floor(rng() * 6);
    const arr = [];
    for (let i = 0; i < len; i += 1) arr.push(strings[Math.floor(rng() * strings.length)]);
    const want = referenceMemoTag(arr);
    const got = fastTag(arr);
    assert.equal(got, want, `random byte-equal key #${iter}: ${JSON.stringify(arr)}`);
    seen.add(got);
    if (arr.length > 0) {
      const swapped = arr.slice().reverse();
      if (arr[0] !== arr[arr.length - 1]) {
        assert.notEqual(fastTag(swapped), got, `order-sensitive key for ${JSON.stringify(arr)}`);
      }
    }
  }
  assert.ok(seen.size > 1000, `many distinct keys generated (${seen.size})`);
});

test('M1012 parseFamilyListInput matches pinned baseline for all-string and mixed arrays, nulls, and hostile arrays', async () => {
  const base = await getBaseline();
  assert.deepEqual(Object.keys(current).sort(), Object.keys(base).sort(), 'export surface unchanged');

  const allStringInputs = [
    ['TestSans'], ['TestSans', 'AltSans'], ['AltSans', 'TestSans'], ['TestSans', 'TestSans'],
    ['Foo, Bar', 'serif'], ['"Quoted"', "'Other'"], ['  padded  ', '\tTab\t'], [], ['', '  '],
    ['a'], ['a', 'b'], ['b', 'a'], ['1#l', '2#b1'], ['l', 'b1'], ['', 's1:a'], ['中文字体', '🙂'],
    new Array(4), ['A'.repeat(500), 'B'.repeat(500)], ['A'.repeat(1100), 'TestSans'],
  ];
  const mixedInputs = [
    [null], [undefined], [42, 'TestSans'], [true, false, 'serif'], [10n, 'TestSans'],
    ['TestSans', null, 'AltSans'], [['nested'], 'TestSans'], [{}, 'TestSans'], [Symbol('s'), 'TestSans'],
    () => 'TestSans',
  ];

  current.resetFontEngineMemoStats();
  base.resetFontEngineMemoStats();
  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < allStringInputs.length; i += 1) {
      const input = allStringInputs[i];
      const got = outcome(() => current.parseFamilyListInput(input));
      const want = outcome(() => base.parseFamilyListInput(input));
      assert.deepEqual(got, want, `all-string input ${i} round ${round}`);
      if (got.ok && got.value !== null) {
        const again = current.parseFamilyListInput(input);
        const wantAgain = base.parseFamilyListInput(input);
        assert.notEqual(again, got.value, 'fresh outer object on hit');
        assert.notEqual(again.names, got.value.names, 'fresh names array on hit');
        assert.equal(Object.isFrozen(again), false);
        assert.equal(Object.isFrozen(again.names), false);
        again.names.push('POISON');
        wantAgain.names.push('POISON');
        assert.deepEqual(current.parseFamilyListInput(input), base.parseFamilyListInput(input), 'mutating result never poisons memo');
      }
    }
    for (let i = 0; i < mixedInputs.length; i += 1) {
      const got = outcome(() => current.parseFamilyListInput(mixedInputs[i]));
      const want = outcome(() => base.parseFamilyListInput(mixedInputs[i]));
      assert.deepEqual(got, want, `mixed input ${i} round ${round}`);
    }
  }

  const lengthTrap = new Proxy(['TestSans'], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('length boom');
      return Reflect.get(target, prop, receiver);
    },
  });
  const elemTrap = new Proxy(['TestSans', 'AltSans'], {
    get(target, prop, receiver) {
      if (prop === '1') throw new Error('item boom');
      return Reflect.get(target, prop, receiver);
    },
  });
  const revocable = Proxy.revocable(['TestSans'], {});
  revocable.revoke();

  // ADR-037: hostile array length/index traps and revoked proxies fail closed instead of
  // baseline's swallowed null / partial-name results; memo counters are not touched.
  assert.throws(
    () => current.parseFamilyListInput(lengthTrap),
    (err) => err && err.name === 'AirAssemblyError' && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS'
      && err.message === 'font-engine family list memo: failed to read array value: length boom'
      && err.cause instanceof Error && err.cause.message === 'length boom',
  );
  assert.throws(
    () => current.parseFamilyListInput(elemTrap),
    (err) => err && err.name === 'AirAssemblyError' && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS'
      && err.message === 'font-engine family list memo: failed to read array value: item boom'
      && err.cause instanceof Error && err.cause.message === 'item boom',
  );
  assert.throws(
    () => current.parseFamilyListInput(revocable.proxy),
    (err) => err instanceof TypeError && /IsArray/.test(err.message),
  );

  assert.deepEqual(
    current.getFontEngineMemoStats().familyList,
    base.getFontEngineMemoStats().familyList,
    'familyList hit/miss/size counters match baseline across rounds',
  );

  current.resetFontEngineMemoStats();
  const fresh = current.parseFamilyListInput(['M1012UncachedFamilyXYZ', 'serif']);
  assert.equal(current.getFontEngineMemoStats().familyList.misses, 1);
  assert.equal(current.getFontEngineMemoStats().familyList.hits, 0);
  const hit = current.parseFamilyListInput(['M1012UncachedFamilyXYZ', 'serif']);
  assert.equal(current.getFontEngineMemoStats().familyList.hits, 1);
  assert.equal(current.getFontEngineMemoStats().familyList.misses, 1);
  assert.deepEqual(fresh, hit);
});

test('M1012 descriptorFingerprint bytes and injectivity match baseline reference', async () => {
  const base = await getBaseline();
  const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-assembly/font-engine.mjs`], {
    cwd: engineDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const currentSource = readFileSync(join(engineDir, 'font-engine.mjs'), 'utf8');
  const refMemoTagSrc = extractFunctionSource(baselineSource, 'memoTag');
  const refArrayTagSrc = extractFunctionSource(baselineSource, 'arrayMemoTag');
  const refFieldsSrc = extractFunctionSource(baselineSource, 'readStyleFieldsForMemo');
  const refFpSrc = extractFunctionSource(baselineSource, 'descriptorFingerprint');
  const refFn = new Function(
    'DESCRIPTOR_STYLE_KEYS',
    'isArrayValue',
    `${refMemoTagSrc}\n${refArrayTagSrc}\n${refFieldsSrc}\n${refFpSrc}\nreturn descriptorFingerprint;`,
  );

  const keysMatch = currentSource.match(/const DESCRIPTOR_STYLE_KEYS = Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(keysMatch, 'DESCRIPTOR_STYLE_KEYS present');
  const keys = new Function(`return Object.freeze([${keysMatch[1]}]);`)();
  const refDescriptorFingerprint = refFn(keys, (v) => Array.isArray(v));
  const refMemoTag = new Function('isArrayValue', `${refMemoTagSrc}\n${refArrayTagSrc}\nreturn memoTag;`)(
    (v) => Array.isArray(v),
  );

  const curFpSrc = extractFunctionSource(currentSource, 'descriptorFingerprint');
  const curTagLenSrc = extractFunctionSource(currentSource, 'tagLengthOf');
  const curDescriptorFingerprint = new Function(
    'DESCRIPTOR_STYLE_KEYS',
    'memoTag',
    `${curTagLenSrc}\n${curFpSrc}\nreturn descriptorFingerprint;`,
  )(keys, refMemoTag);

  const styleVariants = [
    {},
    { family: 'TestSans' },
    { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' },
    { fontFamily: 'AltSans', fontSize: 24, fontWeight: 'bold', fontStyle: 'italic' },
    { fontFamilyList: ['TestSans', 'AltSans'], sizePx: 16 },
    { familyList: ['Foo, Bar', 'serif'], lineHeight: 1.4 },
    { familyList: [null, 1, true, undefined], font: '700 20px serif' },
    { font: '16px serif', fontFamilyCss: 'AltSans, TestSans', familyCss: 'BoldSans' },
    { weight: NaN, sizePx: Infinity, fontSize: -0 },
    { family: undefined, fontFamily: null, sizePx: 0 },
    { lineHeight: '20px', lineHeightPx: 22, fontFamilyName: 'AltSans', fontSizePx: 18 },
    { family: '中文字体🙂', fontFamily: 's1:a#b|c=d;e' },
  ];
  const defaults = [
    ['font', 16],
    ['TestSans', 20],
    ['', 0],
    ['s1:a|', 1.5],
    ['x'.repeat(100), 12.25],
    ['font', NaN],
    ['font', -0],
    [undefined, undefined],
    [null, null],
  ];

  for (const style of styleVariants) {
    for (const [fam, size] of defaults) {
      const got = curDescriptorFingerprint(style, fam, size);
      const want = refDescriptorFingerprint(style, fam, size);
      assert.equal(got, want, `fingerprint bytes equal for ${JSON.stringify(style)} fam=${String(fam)} size=${String(size)}`);
      if (got !== null) {
        assert.equal(Buffer.from(got, 'utf8').equals(Buffer.from(want, 'utf8')), true, 'utf8 bytes equal');
      }
    }
  }

  // Inherited properties and accessors are read by both encoders.
  const proto = { fontWeight: 700, style: 'italic' };
  const inheritedStyle = Object.create(proto);
  inheritedStyle.family = 'TestSans';
  assert.equal(curDescriptorFingerprint(inheritedStyle, 'font', 16), refDescriptorFingerprint(inheritedStyle, 'font', 16));

  // Delimiter-collision probes: distinct structures must never share a fingerprint.
  const collisionPairs = [
    [{ family: 'a' }, { family: 'a|' }],
    [{ family: 'a=1#s1:b;' }, { family: 'a', fontFamily: 'b' }],
    [{ familyList: ['a,b'] }, { familyList: ['a', 'b'] }],
    [{ familyList: ['s1:x', '1#l'] }, { familyList: ['x'] }],
  ];
  for (const [a, b] of collisionPairs) {
    const fa = curDescriptorFingerprint(a, 'font', 16);
    const fb = curDescriptorFingerprint(b, 'font', 16);
    assert.equal(fa, refDescriptorFingerprint(a, 'font', 16));
    assert.equal(fb, refDescriptorFingerprint(b, 'font', 16));
    assert.notEqual(fa, fb, `no collision between ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
  }

  // Exercising fontDescriptorFromStyle differentially on unfingerprintable objects (fingerprint === null)
  // and long fingerprints (> 2048) checks computeDescriptorMemoEntry non-cacheable branches.
  for (const style of [
    { family: () => 'fn', sizePx: 20 },
    { family: Symbol('sym') },
    { family: 'A'.repeat(2100) },
    { familyList: ['A'.repeat(1100), 'B'.repeat(1100)] },
  ]) {
    for (let r = 0; r < 3; r += 1) {
      assert.deepEqual(
        outcome(() => current.fontDescriptorFromStyle(style, 'TestSans', 20)),
        outcome(() => base.fontDescriptorFromStyle(style, 'TestSans', 20)),
      );
    }
  }
});

test('M1012 descriptorMemoEntry / fontDescriptorFromStyle differential, reference freshness, and memo stats', async () => {
  const base = await getBaseline();
  const curEngine = makeEngine(current);
  const baseEngine = makeEngine(base);

  try {
    const styles = [
      { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' },
      { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' },
      { fontFamilyList: ['AltSans', 'TestSans'], fontSize: 18, fontWeight: 'bold' },
      { family: 'AltSans', sizePx: 24, weight: 700, style: 'italic' },
      Object.freeze({ family: 'TestSans', sizePx: 20, weight: 400, familyList: Object.freeze(['TestSans', 'AltSans']) }),
      { family: 'TestSans', weight: NaN },
      { family: 'TestSans', custom: () => 1 },
      Object.assign(Object.create({ weight: 500 }), { family: 'AltSans' }),
    ];
    const defaults = [['TestSans', 20], ['AltSans', 16], ['', 0]];

    for (const style of styles) {
      for (const [fam, size] of defaults) {
        const first = current.fontDescriptorFromStyle(style, fam, size);
        const want = base.fontDescriptorFromStyle(style, fam, size);
        assert.deepEqual(first, want);
        assert.equal(Object.isFrozen(first), false);
        if (first.familyList) assert.equal(Object.isFrozen(first.familyList), false);

        const second = current.fontDescriptorFromStyle(style, fam, size);
        assert.notEqual(second, first, 'fresh descriptor object on every call');
        if (first.familyList) assert.notEqual(second.familyList, first.familyList, 'fresh familyList on every call');

        first.weight = 9999;
        if (first.familyList) first.familyList.push('POISON');
        assert.deepEqual(current.fontDescriptorFromStyle(style, fam, size), want, 'mutation never poisons descriptor cache');

        // Non-plain / non-cached identity targets hit computeDescriptorMemoEntry repeatedly.
        const viaAdvance = curEngine.metricsProvider.getAdvanceForCodePoint(style, 0x41);
        const wantAdvance = baseEngine.metricsProvider.getAdvanceForCodePoint(style, 0x41);
        assert.deepEqual({ ...viaAdvance }, { ...wantAdvance });
      }
    }

    // Custom prototype / Proxy descriptors skip identity cache and hit computeDescriptorMemoEntry.
    class FaceLike {
      constructor(family, sizePx) {
        this.family = family;
        this.sizePx = sizePx;
      }
    }
    for (let r = 0; r < 3; r += 1) {
      const face = new FaceLike('TestSans', 20);
      assert.deepEqual(current.fontDescriptorFromStyle(face, 'TestSans', 20), base.fontDescriptorFromStyle(face, 'TestSans', 20));
      const proxyFace = new Proxy({ family: 'AltSans', sizePx: 22 }, {});
      assert.deepEqual(current.fontDescriptorFromStyle(proxyFace, 'TestSans', 20), base.fontDescriptorFromStyle(proxyFace, 'TestSans', 20));
    }

    // Force descriptor content mutations on the same object identity to verify fingerprint and slot invalidation.
    const live = { family: 'TestSans', sizePx: 20, weight: 400 };
    for (const next of [
      { family: 'AltSans', sizePx: 20, weight: 400 },
      { family: 'AltSans', sizePx: 24, weight: 700 },
      { family: 'TestSans', sizePx: 16, weight: 400, style: 'italic' },
      { family: 'TestSans', sizePx: 16, weight: 400, style: 'normal' },
    ]) {
      Object.assign(live, next);
      assert.deepEqual(current.fontDescriptorFromStyle(live, 'TestSans', 20), base.fontDescriptorFromStyle({ ...live }, 'TestSans', 20));
    }
  } finally {
    curEngine.dispose();
    baseEngine.dispose();
  }
});
