// M364 TXMEMO: bounded cross-pass memoization of the text-layout kernel
// OUTPUTS (`measure` / `breakOpportunities`). A cache hit returns a fresh copy
// of the exact kernel result; a miss calls the same wasm export, so cached and
// uncached results must be deep-equal for every parameter combination.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTextLayoutKernel,
  clearTextLayoutMemoCaches,
  getTextLayoutMemoCacheStats,
  TEXT_LAYOUT_KERNEL_ABI,
} from '../../src/air-font/text-layout.mjs';

const FONT_A = new TextEncoder().encode('FAF1-FONT-A');
const FONT_B = new TextEncoder().encode('FAF1-FONT-B');
const FONT_TAGS = new Map([
  ['FAF1-FONT-A', 0.25],
  ['FAF1-FONT-B', 0.75],
]);
const MEMO_LIMIT = 4096;
const MEMO_MAX_TEXT_LENGTH = 4096;
const MEMO_CHAR_BUDGET = 262144;

function makeFakeKernelExports() {
  const memory = { buffer: new ArrayBuffer(1 << 20) };
  const calls = { measure: 0, breakOpportunities: 0 };
  const assetTags = new Map();
  let nextHandle = 0;
  const view = () => new DataView(memory.buffer);
  const bytesAt = (ptr, len) => new Uint8Array(memory.buffer, ptr, len);
  const decode = (ptr, len) => (len === 0 ? '' : new TextDecoder().decode(bytesAt(ptr, len)));

  const exportsTable = {
    memory,
    air_layout_text_abi_version: () => TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION,
    air_layout_text_cluster_boundaries: () => 0,
    air_layout_text_break_opportunities(
      handle,
      assetId,
      textPtr,
      textLen,
      preserveSpaces,
      outPtr,
      outCap,
      countPtr,
    ) {
      calls.breakOpportunities += 1;
      const scalars = Array.from(decode(textPtr, textLen));
      const opportunities = [];
      for (let i = 1; i < scalars.length; i += 1) {
        if (preserveSpaces === 1 || scalars[i] !== ' ') opportunities.push(i);
      }
      const dv = view();
      dv.setUint32(countPtr, opportunities.length, true);
      for (let i = 0; i < opportunities.length && i < outCap; i += 1) {
        dv.setUint32(outPtr + i * 4, opportunities[i], true);
      }
      return TEXT_LAYOUT_KERNEL_ABI.STATUS.OK;
    },
    air_layout_text_kinsoku_intervals: () => 0,
    air_layout_text_measure(
      handle,
      assetId,
      textPtr,
      textLen,
      optionsPtr,
      advancesPtr,
      advancesCap,
      countPtr,
      metricsPtr,
    ) {
      calls.measure += 1;
      const dv = view();
      const scalars = Array.from(decode(textPtr, textLen));
      const fontSizePx = dv.getFloat32(optionsPtr + 0, true);
      const letterSpacing = dv.getFloat32(optionsPtr + 4, true);
      const wordSpacing = dv.getFloat32(optionsPtr + 8, true);
      const lineHeightPx = dv.getFloat32(optionsPtr + 12, true);
      const whiteSpaceCode = dv.getUint32(optionsPtr + 16, true);
      const tabSize = dv.getUint32(optionsPtr + 24, true);
      const flags = dv.getUint32(optionsPtr + 28, true);
      const tag = assetTags.get(assetId) ?? 0;
      const advances = scalars.map((ch, i) => Math.fround(
        fontSizePx * (0.5 + tag)
        + letterSpacing * i
        + (ch === ' ' ? wordSpacing : 0)
        + (flags & 1 ? 0.25 : 0)
        + (flags & 2 ? 0.125 : 0)
        + (flags & 4 ? 0.0625 : 0)
        + whiteSpaceCode * 0.01
        + tabSize * 0.001,
      ));
      dv.setUint32(countPtr, advances.length, true);
      for (let i = 0; i < advances.length && i < advancesCap; i += 1) {
        dv.setFloat32(advancesPtr + i * 4, advances[i], true);
      }
      dv.setFloat32(metricsPtr + 0, fontSizePx * 0.8, true);
      dv.setFloat32(metricsPtr + 4, fontSizePx * 0.2, true);
      dv.setFloat32(metricsPtr + 8, fontSizePx * 1.2, true);
      dv.setFloat32(metricsPtr + 12, Number.isNaN(lineHeightPx) ? NaN : lineHeightPx * 0.8, true);
      dv.setFloat32(metricsPtr + 16, Number.isNaN(lineHeightPx) ? NaN : lineHeightPx, true);
      dv.setFloat32(metricsPtr + 20, fontSizePx * 0.5, true);
      return TEXT_LAYOUT_KERNEL_ABI.STATUS.OK;
    },
    air_layout_session_new: () => {
      nextHandle += 1;
      return nextHandle;
    },
    air_layout_session_free: () => {},
    air_layout_register_font_asset(handle, assetId, ptr, len) {
      const tag = new TextDecoder().decode(bytesAt(ptr, len));
      assetTags.set(assetId, FONT_TAGS.get(tag) ?? 0);
      return 0;
    },
    air_layout_input_ensure_capacity: () => 1024,
    air_layout_input_capacity: () => 1 << 16,
  };
  return { exportsTable, calls };
}

function makeKernel(fontBytes = FONT_A, fontAssetId = 1) {
  const { exportsTable, calls } = makeFakeKernelExports();
  const kernel = createTextLayoutKernel(exportsTable, { fontAssetBytes: fontBytes, fontAssetId });
  return { kernel, calls };
}

test('repeated measure and breakOpportunities calls hit the memo and return deep-equal results', () => {
  const { kernel, calls } = makeKernel();
  const measureOpts = {
    fontSizePx: 16,
    letterSpacing: 1,
    wordSpacing: 2,
    lineHeightPx: 20,
    whiteSpace: 'pre-wrap',
    tabSize: 4,
    applyKerning: true,
    tabularNumeric: true,
  };
  const firstMeasure = kernel.measure('ab cd', measureOpts);
  const secondMeasure = kernel.measure('ab cd', { ...measureOpts });
  assert.deepEqual(secondMeasure, firstMeasure);
  assert.equal(calls.measure, 1, 'second identical measure must be served from the memo');
  assert.equal(firstMeasure.advances.length, 5);

  const firstBreak = kernel.breakOpportunities('ab cd ef', { preserveSpaces: false });
  const secondBreak = kernel.breakOpportunities('ab cd ef', { preserveSpaces: false });
  assert.deepEqual(secondBreak, firstBreak);
  assert.equal(calls.breakOpportunities, 1, 'second identical break must be served from the memo');
  assert.deepEqual(firstBreak, [1, 3, 4, 6, 7]);
});

test('memo keys cover every kernel parameter: no collisions across sizes, spacing, flags, text and font', () => {
  const { kernel, calls } = makeKernel(FONT_A, 1);
  const reference = makeKernel(FONT_A, 1).kernel;
  const variants = [
    { fontSizePx: 16 },
    { fontSizePx: 17 },
    { fontSizePx: 16, letterSpacing: 0.5 },
    { fontSizePx: 16, wordSpacing: 3 },
    { fontSizePx: 16, lineHeightPx: 24 },
    { fontSizePx: 16, whiteSpace: 'pre-wrap' },
    { fontSizePx: 16, whiteSpace: 'pre' },
    { fontSizePx: 16, tabSize: 2 },
    { fontSizePx: 16, applyKerning: false },
    { fontSizePx: 16, clusterLetterSpacing: false },
    { fontSizePx: 16, tabularNumeric: true },
  ];
  const results = variants.map((opts) => kernel.measure('ab cd', opts));
  for (let i = 0; i < variants.length; i += 1) {
    assert.deepEqual(
      results[i],
      reference.measure('ab cd', variants[i]),
      `memo result must match uncached kernel result for variant ${i}`,
    );
    for (let j = i + 1; j < variants.length; j += 1) {
      assert.notDeepEqual(results[i], results[j], `variants ${i} and ${j} must not collide`);
    }
  }
  assert.equal(calls.measure, variants.length, 'every distinct parameter set crosses the kernel exactly once');

  // Distinct texts never share a slot.
  assert.deepEqual(kernel.measure('ab cd', { fontSizePx: 16 }), results[0]);
  assert.equal(calls.measure, variants.length, 'repeated first variant stays cached');
  const otherText = kernel.measure('abcd', { fontSizePx: 16 });
  assert.equal(calls.measure, variants.length + 1);
  assert.notDeepEqual(otherText, results[0]);

  // Distinct fonts (different asset bytes + asset id) never share a slot.
  const fontB = makeKernel(FONT_B, 2);
  const fontBReference = makeKernel(FONT_B, 2).kernel;
  const resultB = fontB.kernel.measure('ab cd', { fontSizePx: 16 });
  assert.deepEqual(resultB, fontBReference.measure('ab cd', { fontSizePx: 16 }));
  assert.notDeepEqual(resultB, results[0]);
  assert.equal(fontB.calls.measure, 1);
});

test('breakOpportunities memo keys cover text and preserveSpaces without collisions', () => {
  const { kernel, calls } = makeKernel();
  const reference = makeKernel().kernel;
  const cases = [
    ['ab cd', { preserveSpaces: false }],
    ['ab cd', { preserveSpaces: true }],
    ['ab  cd', { whiteSpace: 'pre-wrap' }],
    ['ab  cd', { whiteSpace: 'normal' }],
    ['a b c', { preserveSpaces: false }],
    ['中。文', { preserveSpaces: false }],
    ['中文日本', { preserveSpaces: true }],
  ];
  const results = cases.map(([text, opts]) => kernel.breakOpportunities(text, opts));
  const referenceResults = cases.map(([text, opts]) => reference.breakOpportunities(text, opts));
  for (let i = 0; i < cases.length; i += 1) {
    assert.deepEqual(results[i], referenceResults[i], `memo break result must match uncached kernel result for case ${i}`);
    for (let j = i + 1; j < cases.length; j += 1) {
      if (JSON.stringify(referenceResults[i]) === JSON.stringify(referenceResults[j])) continue;
      assert.notDeepEqual(results[i], results[j], `break cases ${i} and ${j} must not collide`);
    }
  }
  assert.equal(calls.breakOpportunities, cases.length);
});

test('mutating a returned result never poisons the memo', () => {
  const { kernel, calls } = makeKernel();
  const first = kernel.measure('abc', { fontSizePx: 16 });
  const expected = kernel.measure('abc', { fontSizePx: 16 });
  first.advances.push(999);
  first.advances[0] = -1;
  first.ascent = -1;
  const second = kernel.measure('abc', { fontSizePx: 16 });
  assert.deepEqual(second, expected);
  assert.equal(calls.measure, 1);

  const oppFirst = kernel.breakOpportunities('abc def', { preserveSpaces: false });
  oppFirst.push(999);
  const oppSecond = kernel.breakOpportunities('abc def', { preserveSpaces: false });
  assert.deepEqual(oppSecond, [1, 2, 4, 5, 6]);
  assert.equal(calls.breakOpportunities, 1);
});

test('memo caches stay bounded: oldest entries evict, recent entries stay hot', () => {
  const { kernel, calls } = makeKernel();
  for (let i = 0; i <= MEMO_LIMIT; i += 1) {
    kernel.breakOpportunities(`a${i.toString(36)} b`, { preserveSpaces: false });
  }
  assert.equal(calls.breakOpportunities, MEMO_LIMIT + 1);

  // Most recent entry is still cached.
  kernel.breakOpportunities(`a${MEMO_LIMIT.toString(36)} b`, { preserveSpaces: false });
  assert.equal(calls.breakOpportunities, MEMO_LIMIT + 1, 'recent entry must stay hot');

  // Oldest entry was evicted and re-crosses the kernel.
  kernel.breakOpportunities('a0 b', { preserveSpaces: false });
  assert.equal(calls.breakOpportunities, MEMO_LIMIT + 2, 'evicted entry must re-cross the kernel');
  // ...and is now cached again.
  kernel.breakOpportunities('a0 b', { preserveSpaces: false });
  assert.equal(calls.breakOpportunities, MEMO_LIMIT + 2);
});

test('clearTextLayoutMemoCaches and facade dispose drop memo entries', () => {
  const { kernel, calls } = makeKernel();
  const opts = { fontSizePx: 16 };
  kernel.measure('abc', opts);
  kernel.measure('abc', opts);
  assert.equal(calls.measure, 1);
  clearTextLayoutMemoCaches();
  kernel.measure('abc', opts);
  assert.equal(calls.measure, 2, 'cleared memo must re-cross the kernel');

  const disposed = makeKernel();
  disposed.kernel.measure('abc', opts);
  disposed.kernel.dispose();
  assert.throws(
    () => disposed.kernel.measure('abc', opts),
    (error) => error && error.code === 'TEXT_LAYOUT_KERNEL_DISPOSED',
  );
});

test('facade dispose unregisters its memo reset hooks (no registry leak)', () => {
  const baseline = getTextLayoutMemoCacheStats();
  const facades = [];
  for (let i = 0; i < 5; i += 1) {
    const { kernel } = makeKernel();
    kernel.measure('abc', { fontSizePx: 16 });
    kernel.breakOpportunities('abc def', { preserveSpaces: false });
    facades.push(kernel);
  }
  const live = getTextLayoutMemoCacheStats();
  assert.equal(live.kernelResets, baseline.kernelResets + 10, 'two reset hooks per live facade');
  assert.equal(live.kernelCaches, baseline.kernelCaches + 10);
  for (const kernel of facades) kernel.dispose();
  assert.deepEqual(
    getTextLayoutMemoCacheStats(),
    baseline,
    'disposed facades must drop their reset hooks and cache handles',
  );
  clearTextLayoutMemoCaches();
  assert.deepEqual(getTextLayoutMemoCacheStats(), baseline, 'clearing after dispose stays clean');
});

test('memo respects the retained-char budget and the max cached text length', () => {
  const { kernel, calls } = makeKernel();
  const opts = { fontSizePx: 16 };
  const length = 4000;
  const longTexts = [];
  for (let i = 0; i < 70; i += 1) {
    const prefix = `t${i.toString(36)}:`;
    longTexts.push(prefix + 'a'.repeat(length - prefix.length));
  }
  const firstResult = kernel.measure(longTexts[0], opts);
  const firstBreak = kernel.breakOpportunities(longTexts[0], { preserveSpaces: false });
  for (let i = 1; i < longTexts.length; i += 1) {
    kernel.measure(longTexts[i], opts);
    kernel.breakOpportunities(longTexts[i], { preserveSpaces: false });
  }
  // 70 * 4000 chars exceeds the 262144-char budget, so the oldest entry evicts
  // long before the entry-count limit is reached.
  assert.equal(calls.measure, longTexts.length);
  assert.equal(calls.breakOpportunities, longTexts.length);

  // Most recent entry stays hot.
  kernel.measure(longTexts[longTexts.length - 1], opts);
  assert.equal(calls.measure, longTexts.length, 'recent long text must stay cached');

  // Evicted oldest entry re-crosses the kernel and still returns the exact result.
  assert.deepEqual(kernel.measure(longTexts[0], opts), firstResult);
  assert.equal(calls.measure, longTexts.length + 1, 'oldest long text must re-cross the kernel');
  assert.deepEqual(
    kernel.breakOpportunities(longTexts[0], { preserveSpaces: false }),
    firstBreak,
  );
  assert.equal(calls.breakOpportunities, longTexts.length + 1);

  // Texts over the max cached length bypass the memo and stay semantically exact.
  const huge = 'x'.repeat(MEMO_MAX_TEXT_LENGTH + 1);
  const hugeFirst = kernel.measure(huge, opts);
  const hugeSecond = kernel.measure(huge, opts);
  assert.deepEqual(hugeSecond, hugeFirst);
  assert.equal(calls.measure, longTexts.length + 3, 'oversize text must not be memoized');
  const hugeBreakFirst = kernel.breakOpportunities(huge, { preserveSpaces: false });
  const hugeBreakSecond = kernel.breakOpportunities(huge, { preserveSpaces: false });
  assert.deepEqual(hugeBreakSecond, hugeBreakFirst);
  assert.equal(calls.breakOpportunities, longTexts.length + 3);

  assert.ok(getTextLayoutMemoCacheStats().itemPlanChars >= 0);
  assert.ok(MEMO_CHAR_BUDGET >= MEMO_MAX_TEXT_LENGTH);
});
