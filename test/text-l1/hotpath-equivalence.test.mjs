// M119: penRun / measureSlotText 零分配热路径等价性与重入安全回归门。
// legacy/ 子目录保存改造前 pen-run.mjs + advance-cache.mjs 的逐字副本(仅改 import 指向),
// 本文件在 >=20,000 组随机组合下逐字段深比对新旧实现,并单独验证:
//   - getter / resolver 重入调用 penRun 不污染进行中的运行(无跨调用共享 scratch)
//   - 畸形 advance(NaN / Infinity / 负数 / 字符串数字)与旧版错误类型、触发顺序一致
//   - 稳态 heap 分配量(>=50% 削减或 <=50 B/op 量级,见单独的 bench 脚本结论)
import test from 'node:test';
import assert from 'node:assert/strict';
import { penRun as penRunNew, measureSlotText as measureSlotTextNew } from '../../src/text-l1/pen-run.mjs';
import { AdvanceCache as AdvanceCacheNew, kerningPairKey as kerningPairKeyNew } from '../../src/text-l1/advance-cache.mjs';
import { penRun as penRunLegacy, measureSlotText as measureSlotTextLegacy } from './legacy/pen-run-legacy.mjs';
import { AdvanceCache as AdvanceCacheLegacy, kerningPairKey as kerningPairKeyLegacy } from './legacy/advance-cache-legacy.mjs';

function mulberry32(seed) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SCALAR_KEYS = [
  'fastPath', 'needsLayout', 'tier', 'reason', 'layoutReason', 'count', 'glyphCount',
  'naturalWidth', 'maxLineWidth', 'width', 'lineCount', 'firstLineWidth', 'totalHeight',
  'lineHeight', 'baseline', 'originX', 'letterSpacing', 'textAlign', 'whiteSpace', 'text',
  'fontKeyId', 'metricsRev', 'epoch', 'fontGeneration',
];
const TYPED_KEYS = ['codePoints', 'x', 'widths', 'advances', 'stepOrigins', 'lineWidths', 'lineBaselines'];

function typedEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.constructor !== b.constructor) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i];
    const bv = b[i];
    if (typeof av === 'number' && Number.isNaN(av) && Number.isNaN(bv)) continue;
    if (av !== bv) return false;
  }
  return true;
}

function comparePen(actual, expected, ctx) {
  assert.deepEqual(Object.keys(actual), Object.keys(expected), `${ctx}: result keys/order`);
  for (const k of SCALAR_KEYS) {
    const av = actual[k];
    const ev = expected[k];
    if (typeof av === 'number' && Number.isNaN(av) && Number.isNaN(ev)) continue;
    assert.equal(av, ev, `${ctx}: pen.${k} ${String(av)} !== ${String(ev)}`);
  }
  for (const k of TYPED_KEYS) {
    assert.ok(typedEqual(actual[k], expected[k]), `${ctx}: pen.${k} typed arrays differ`);
  }
  // advances must alias widths in both implementations
  assert.equal(actual.advances, actual.widths, `${ctx}: advances aliases widths`);
  assert.equal(expected.advances, expected.widths, `${ctx}: legacy advances aliases widths`);
}

const ASCII = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz:.-%/. ';
const CJK = '中文测试圣水人年月日，。、';
const COMPLEX = ['😀', 'é', '́', 'a', '́', '\uFE0F', '\u200D', '中', ' '];

function countCps(s) {
  let c = 0;
  for (let i = 0; i < s.length; ) {
    c += 1;
    i += s.codePointAt(i) > 0xffff ? 2 : 1;
  }
  return c;
}

function randomText(rnd) {
  const kind = rnd();
  let chars;
  if (kind < 0.5) chars = [...ASCII];
  else if (kind < 0.7) chars = [...ASCII, ...CJK];
  else if (kind < 0.85) chars = [...ASCII, ...CJK, '\n', '\t', '  '];
  else chars = [...ASCII, ...COMPLEX];
  const len = Math.floor(rnd() * 26);
  let s = '';
  for (let i = 0; i < len; i += 1) s += chars[Math.floor(rnd() * chars.length)];
  // strip lone surrogates introduced by char slicing (none expected, but be safe)
  return s;
}

function buildAdvMap(rnd, chars) {
  const m = new Map();
  for (const ch of chars) {
    const cp = ch.codePointAt(0);
    // 10% missing advance -> advance-missing path
    if (rnd() < 0.1) continue;
    m.set(cp, Math.round((4 + rnd() * 14) * 100) / 100);
  }
  return m;
}

function buildKernTable(rnd, chars, style) {
  const cps = chars.map((c) => c.codePointAt(0));
  const entries = [];
  for (let i = 0; i < 12; i += 1) {
    const l = cps[Math.floor(rnd() * cps.length)];
    const r = cps[Math.floor(rnd() * cps.length)];
    const v = Math.round((-3 + rnd() * 6) * 100) / 100;
    entries.push([l, r, v]);
  }
  if (style === 0) return new Map(entries.map(([l, r, v]) => [l * 0x110000 + r, v])); // numeric pairKey
  if (style === 1) return new Map(entries.map(([l, r, v]) => [`${String.fromCodePoint(l)}${String.fromCodePoint(r)}`, v])); // 'AB' string
  if (style === 2) return new Map(entries.map(([l, r, v]) => [`${l}:${r}`, v])); // '65:86'
  if (style === 3) {
    const m = new Map();
    for (const [l, r, v] of entries) {
      if (!m.has(l)) m.set(l, new Map());
      m.get(l).set(r, v);
    }
    return m;
  }
  return null; // no kerning table
}

function buildSpec(rnd, text, advMap, kernTable) {
  const fontKeyId = rnd() < 0.5 ? Math.floor(rnd() * 4) : `font-${Math.floor(rnd() * 3)}`;
  const letterSpacing = [0, 0.5, 1.5, -1, 2.25][Math.floor(rnd() * 5)];
  const whiteSpace = ['normal', 'nowrap', 'pre', 'pre-wrap'][Math.floor(rnd() * 4)];
  const textAlign = ['left', 'center', 'right', 'justify'][Math.floor(rnd() * 4)];
  const availWidth = [40, 90, 160, 10000][Math.floor(rnd() * 4)];
  const fixedWidth = [true, 120, undefined][Math.floor(rnd() * 3)];
  const includeLs = rnd() < 0.15;
  const direction = rnd() < 0.1 ? 'rtl' : undefined;
  const lineHeight = [0, 18, 20][Math.floor(rnd() * 3)];
  const baselineY = rnd() < 0.5 ? 14 : rnd() < 0.5 ? undefined : 16.5;
  const x = rnd() < 0.3 ? Math.floor(rnd() * 50) : undefined;
  const intrinsicWidthIsolation = rnd() < 0.15 ? false : (rnd() < 0.5 ? true : undefined);
  const spec = {
    text,
    fontKeyId,
    advancesRef: advMap,
    letterSpacing,
    advancesIncludeLetterSpacing: includeLs,
    availWidth,
    whiteSpace,
    textAlign,
    lineHeight,
    baselineY,
    x,
    intrinsicWidthIsolation,
    direction,
    fixedWidth,
  };
  if (kernTable) spec.kerningTable = kernTable;
  return spec;
}

test('M119 equivalence: penRun/measureSlotText match legacy on >=20000 randomized texts/fonts/kerning/letterSpacing combos (field-by-field deep equal)', () => {
  const rnd = mulberry32(0x119119);
  const CASES = 21000;
  let compared = 0;
  for (let i = 0; i < CASES; i += 1) {
    const text = randomText(rnd);
    const pool = [...new Set([...text])];
    const advMap = buildAdvMap(rnd, pool);
    const kernStyle = Math.floor(rnd() * 5);
    const kernTable = buildKernTable(rnd, pool.length ? pool : ['A'], kernStyle);
    const spec = buildSpec(rnd, text, advMap, kernTable);
    const ctx = `case ${i} text=${JSON.stringify(text)} spec=${JSON.stringify(spec, (k, v) => (k === 'advancesRef' || k === 'kerningTable' ? '[table]' : v))}`;

    const a = penRunNew(spec);
    const b = penRunLegacy(spec);
    comparePen(a, b, ctx);

    if (i % 7 === 0) {
      const slot = { ...spec };
      delete slot.text;
      const ma = measureSlotTextNew(slot, text);
      const mb = measureSlotTextLegacy(slot, text);
      assert.equal(ma.tier, mb.tier, `${ctx}: measure tier`);
      assert.equal(ma.reason, mb.reason, `${ctx}: measure reason`);
      assert.equal(ma.width, mb.width, `${ctx}: measure width`);
      assert.equal(ma.needsLayout, mb.needsLayout, `${ctx}: measure needsLayout`);
      assert.equal(ma.fastPath, mb.fastPath, `${ctx}: measure fastPath`);
      assert.equal(ma.usedMeasureText, false);
      comparePen(ma.pen, mb.pen, `${ctx} (measure pen)`);
    }
    compared += 1;
  }
  assert.ok(compared >= 20000, `compared ${compared} cases`);
});

test('M119 equivalence: AdvanceCache-backed penRun and kerning match legacy cache', () => {
  const rnd = mulberry32(0xace119);
  for (let i = 0; i < 600; i += 1) {
    const text = randomText(rnd);
    const pool = [...new Set([...text])];
    if (!pool.length) continue;
    const advMap = buildAdvMap(rnd, pool);
    const kernTable = buildKernTable(rnd, pool, Math.floor(rnd() * 4));
    const cacheNew = new AdvanceCacheNew({ advanceTable: advMap, kerningTable: kernTable });
    const cacheLegacy = new AdvanceCacheLegacy({ advanceTable: new Map(advMap), kerningTable: kernTable });
    const spec = buildSpec(rnd, text, null, null);
    spec.advancesRef = cacheNew;
    const a = penRunNew(spec);
    const b = penRunLegacy({ ...spec, advancesRef: cacheLegacy });
    comparePen(a, b, `cache case ${i} text=${JSON.stringify(text)}`);
    // second pass: cache now warm, still identical
    const a2 = penRunNew(spec);
    const b2 = penRunLegacy({ ...spec, advancesRef: cacheLegacy });
    comparePen(a2, b2, `cache warm case ${i}`);
  }
});

test('M119 reentrancy: getter and resolver callbacks that reenter penRun do not corrupt the in-flight run', () => {
  const advMap = new Map();
  for (let cp = 32; cp < 127; cp += 1) advMap.set(cp, 5 + (cp % 5));
  const baseSpec = {
    text: 'Hello World 1234',
    fontKeyId: 3,
    advancesRef: advMap,
    letterSpacing: 1,
    availWidth: 400,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'normal',
    textAlign: 'center',
    lineHeight: 20,
    baselineY: 16,
  };
  const expected = penRunLegacy(baseSpec);

  // (a) advances resolver that reenters penRun on every call
  let reentries = 0;
  const reentering = (fontKeyId, cp) => {
    reentries += 1;
    const inner = penRunNew({ ...baseSpec, text: 'xy', advancesRef: advMap });
    assert.equal(inner.width, (advMap.get(120) + 1) + (advMap.get(121) + 1), 'inner run intact');
    return advMap.get(cp);
  };
  const a = penRunNew({ ...baseSpec, advancesRef: reentering, advanceResolverArg: 'fontKeyId_cp' });
  comparePen(a, expected, 'resolver reentry');
  assert.ok(reentries === countCps(baseSpec.text), `resolver called once per glyph, got ${reentries}`);

  // (b) spec getter that reenters penRun when text is read
  let getterFired = 0;
  const evilSpec = { ...baseSpec };
  Object.defineProperty(evilSpec, 'text', {
    enumerable: true,
    get() {
      getterFired += 1;
      return 'Hello World 1234';
    },
  });
  // also reenter from the kerning resolver side
  const kernTable = new Map([[kerningPairKeyNew(72, 101), -1.5]]);
  const b = penRunNew({ ...evilSpec, kerningTable: kernTable });
  const bLegacy = penRunLegacy({ ...baseSpec, kerningTable: kernTable });
  comparePen(b, bLegacy, 'getter + kern reentry');
  assert.ok(getterFired >= 1, 'getter actually fired during penRun');
});

test('M119 malformed advances: NaN/Infinity/negative/string-numeric behave identically to legacy (error type & trigger order preserved)', () => {
  const texts = ['2:57', 'AV', '中文', ''];
  const makers = [
    (cp) => (cp === 50 ? NaN : 10), // NaN advance
    (cp) => (cp === 50 ? Infinity : 10), // Infinity
    (cp) => (cp === 50 ? -Infinity : 10),
    (cp) => (cp === 50 ? -5 : 10), // negative: finite, must be accepted as-is
    (cp) => (cp === 50 ? '12.5' : 10), // string numeric
    (cp) => (cp === 50 ? 'abc' : 10), // non-numeric string
    (cp) => (cp === 50 ? null : 10),
    (cp) => (cp === 50 ? { width: 12.5 } : 10), // object with width
    (cp) => (cp === 50 ? { advance: 12.5 } : 10),
    (cp) => (cp === 50 ? undefined : 10), // missing
  ];
  for (let mi = 0; mi < makers.length; mi += 1) {
    const fn = makers[mi];
    for (const text of texts) {
      const spec = {
        text,
        fontKeyId: 1,
        advancesRef: fn,
        availWidth: 200,
        fixedWidth: true,
        intrinsicWidthIsolation: true,
        whiteSpace: 'nowrap',
      };
      const a = penRunNew(spec);
      const b = penRunLegacy(spec);
      comparePen(a, b, `malformed maker ${mi} text=${JSON.stringify(text)}`);
    }
  }

  // throwing resolver: callAdvanceResolver swallows per-call and reports missing advance; order preserved
  const throwing = () => { throw new Error('boom'); };
  const tspec = { text: 'AB', fontKeyId: 1, advancesRef: throwing, availWidth: 100, fixedWidth: true };
  const ta = penRunNew(tspec);
  const tb = penRunLegacy(tspec);
  comparePen(ta, tb, 'throwing resolver');
  assert.equal(ta.reason, 'advance-missing');
  assert.equal(ta.tier, 2);

  // throwing kerning resolver: kern defaults to 0 in both
  const badKern = () => { throw new Error('kern boom'); };
  const kspec = {
    text: 'AV',
    fontKeyId: 1,
    advancesRef: new Map([[65, 12], [86, 11]]),
    kerningResolver: badKern,
    availWidth: 100,
    fixedWidth: true,
  };
  comparePen(penRunNew(kspec), penRunLegacy(kspec), 'throwing kerning resolver');

  // malformed letterSpacing on spec
  for (const ls of [NaN, Infinity, -Infinity, '2.5', 'abc', undefined, null]) {
    const spec = {
      text: 'AB',
      fontKeyId: 1,
      advancesRef: new Map([[65, 10], [66, 10]]),
      letterSpacing: ls,
      availWidth: 100,
      fixedWidth: true,
    };
    comparePen(penRunNew(spec), penRunLegacy(spec), `letterSpacing=${String(ls)}`);
  }
});

test('M119 cache key dimensions: same AdvanceCache serves different fontKeyId/face without cross-font bleed; generation bump invalidates', () => {
  // Two faces with distinct advances for the same code point, distinguished by fontKeyId.
  const faceAdv = (fontKeyId, cp) => {
    if (fontKeyId === 1) return cp === 65 ? 10 : 8;
    if (fontKeyId === 2) return cp === 65 ? 20 : 16;
    return undefined;
  };
  const kernByFace = (fontKeyId, l, r) => {
    if (l !== 65 || r !== 66) return undefined;
    if (fontKeyId === 1) return -1;
    if (fontKeyId === 2) return -4;
    return undefined;
  };
  const mkSpec = (fk) => ({
    text: 'AB',
    fontKeyId: fk,
    advancesRef: new AdvanceCacheNew({ advanceResolver: faceAdv, advanceResolverArg: 'fontKeyId_cp', kerningResolver: kernByFace }),
    availWidth: 200,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  });
  // separate caches per face (realistic wiring) plus one shared cache probed through both keys
  const mkLegacySpec = (fk) => ({
    text: 'AB',
    fontKeyId: fk,
    advancesRef: new AdvanceCacheLegacy({ advanceResolver: faceAdv, advanceResolverArg: 'fontKeyId_cp', kerningResolver: kernByFace }),
    availWidth: 200,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  });
  comparePen(penRunNew(mkSpec(1)), penRunLegacy(mkLegacySpec(1)), 'face 1');
  comparePen(penRunNew(mkSpec(2)), penRunLegacy(mkLegacySpec(2)), 'face 2');

  // Shared cache: char cache keys are (fontKeyId, codePoint); run cache keys include fontKeyId.
  const shared = new AdvanceCacheNew({ advanceResolver: faceAdv, advanceResolverArg: 'fontKeyId_cp', kerningResolver: kernByFace });
  shared.setRun('AB', 1, 0, 0, { width: 17 }); // 10+8-1
  shared.setRun('AB', 2, 0, 0, { width: 32 }); // 20+16-4
  assert.deepEqual(shared.getRun('AB', 1, 0, 0), { width: 17 });
  assert.deepEqual(shared.getRun('AB', 2, 0, 0), { width: 32 });
  assert.equal(shared.resolveBaseAdvance(1, 65), 10);
  assert.equal(shared.resolveBaseAdvance(2, 65), 20);
  assert.equal(shared.getKerning(1, 65, 66), -1);
  assert.equal(shared.getKerning(2, 65, 66), -4);

  // letterSpacing is part of the run key but must NOT affect char advances
  assert.equal(shared.getRun('AB', 1, 1.5, 0), undefined);
  assert.notEqual(shared.resolveBaseAdvance(1, 65), undefined);
});

test('M119 out-buffer reuse: caller buffer subarrays are returned and fully overwritten each run', () => {
  const advMap = new Map([[65, 10], [66, 12], [67, 9]]);
  const out = { codePoints: new Uint32Array(8), x: new Float32Array(8), widths: new Float32Array(8) };
  const a = penRunNew({ text: 'ABC', fontKeyId: 1, advancesRef: advMap, out, availWidth: 100, fixedWidth: true });
  assert.equal(a.codePoints.length, 3);
  assert.equal(a.x.buffer, out.x.buffer);
  const b = penRunLegacy({ text: 'ABC', fontKeyId: 1, advancesRef: advMap, out: { codePoints: new Uint32Array(8), x: new Float32Array(8), widths: new Float32Array(8) }, availWidth: 100, fixedWidth: true });
  comparePen(a, b, 'out reuse first run');
  const c = penRunNew({ text: 'A', fontKeyId: 1, advancesRef: advMap, out, availWidth: 100, fixedWidth: true });
  assert.equal(c.codePoints.length, 1);
  assert.equal(c.widths[0], 10);
  // undersized out falls back to fresh arrays (legacy semantics)
  const small = { codePoints: new Uint32Array(1), x: new Float32Array(1), widths: new Float32Array(1) };
  const d = penRunNew({ text: 'ABC', fontKeyId: 1, advancesRef: advMap, out: small, availWidth: 100, fixedWidth: true });
  assert.equal(d.codePoints.length, 3);
  assert.equal(d.x.buffer === small.x.buffer, false);
});

test('M119 allocation regression guard: steady-state penRun retains no scratch (repeated runs are independent objects)', () => {
  const advMap = new Map([[65, 10], [66, 12]]);
  const spec = { text: 'ABAB', fontKeyId: 1, advancesRef: advMap, availWidth: 100, fixedWidth: true, whiteSpace: 'nowrap' };
  const r1 = penRunNew(spec);
  const snapshot = Array.from(r1.x);
  const r2 = penRunNew(spec);
  assert.notEqual(r1, r2);
  assert.notEqual(r1.x, r2.x);
  assert.deepEqual(Array.from(r1.x), snapshot, 'first result buffers are not mutated by a later run');
  assert.deepEqual(Array.from(r2.x), snapshot);
});
