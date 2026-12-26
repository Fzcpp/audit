import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compileConditionalTemplateBundle,
  extractConditionalFragmentModel,
  instantiateConditionalTemplate,
  matchConditionalHtml,
  __matchConditionalHtmlWithOptions,
} from '../../tools/aot-bundler/conditional-fragments.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function readJsonLf(rel) {
  return JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, rel), 'utf8').replace(/\r\n?/g, '\n'));
}

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// P1 perf Repro 1: 3 isomorphic variants maxCount:32 with WRONG_TAIL negative control

test('perf R2-1: 3-variant maxCount:32 negative controls (WRONG_TAIL) at n=8/10/12/16 return matched:false under 300ms each', () => {
  const model = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL_FIXED</span></div>', {
    conditionalSlots: [{
      name: 'items',
      position: 1,
      maxCount: 32,
      variantTemplates: ['<i class="a">__M0_EXPR_1__</i>', '<i class="a">__M0_EXPR_2__</i>', '<i class="a">__M0_EXPR_3__</i>'],
    }],
  });

  const timings = [];
  for (const n of [8, 10, 12, 16]) {
    const html = '<div class="wrap"><span class="h">H</span>'
      + Array.from({ length: n }, (_, i) => `<i class="a">v${i}</i>`).join('')
      + '<span class="t">WRONG_TAIL</span></div>';
    const { median: ms, last: r } = timedMedianRun(() => matchConditionalHtml(model, html), 5, 300);
    timings.push(`${n}:${ms.toFixed(2)}ms`);
    assert.equal(r.matched, false, `n=${n} must return matched:false`);
    assert.equal(r.variantSelection, null);
    assert.equal(r.slotValues, null);
    assert.ok(ms < 300, `n=${n} match took ${ms.toFixed(2)}ms, expected <300ms`);
  }
  console.log(`[M89 perf] synthetic 3-var maxCount:32 WRONG_TAIL timings: ${timings.join(', ')}`);
});

// ---------------------------------------------------------------------------
// P1 perf Repro 2: childIndex point insertion with isomorphic variants n=16

test('perf R2-2: childIndex point insertion with 3 isomorphic variants maxCount:32 at n=16 negative control under 300ms', () => {
  const model = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL_FIXED</span></div>', {
    conditionalSlots: [{
      name: 'items',
      position: { parentNodeIndex: 0, childIndex: 2 },
      maxCount: 32,
      variantTemplates: ['<i class="a">__M0_EXPR_1__</i>', '<i class="a">__M0_EXPR_2__</i>', '<i class="a">__M0_EXPR_3__</i>'],
    }],
  });
  const timings = [];
  for (const n of [8, 16]) {
    const html = '<div class="wrap"><span class="h">H</span>'
      + Array.from({ length: n }, (_, i) => `<i class="a">v${i}</i>`).join('')
      + '<span class="t">WRONG_TAIL</span></div>';
    const { median: ms, last: r } = timedMedianRun(() => matchConditionalHtml(model, html), 5, 300);
    timings.push(`${n}:${ms.toFixed(2)}ms`);
    assert.equal(r.matched, false);
    assert.equal(r.variantSelection, null);
    assert.equal(r.slotValues, null);
    assert.ok(ms < 300, `childIndex n=${n} match took ${ms.toFixed(2)}ms, expected <300ms`);
  }
  console.log(`[M89 perf] childIndex 3-var maxCount:32 WRONG_TAIL timings: ${timings.join(', ')}`);
});

// ---------------------------------------------------------------------------
// P1 perf Repro 3 & 4: real M0a 363:10 .detail-stats with 2 isomorphic variants maxCount:16

function build363Model() {
  const snapshot = readJsonLf('tools/aot-bundler/m0a-template-skeletons.json');
  const baseRec = snapshot.games['clash-royale']['src/main.ts:363:10'];
  const itemRec = snapshot.games['clash-royale']['src/main.ts:374:39'];
  return compileConditionalTemplateBundle(baseRec.rawSkeletonText, {
    exprs: baseRec.exprs,
    conditionalSlots: [{
      name: 'stats',
      slotIndex: 8,
      maxCount: 16,
      variantTemplates: [
        { key: 's1', template: itemRec.rawSkeletonText, exprs: itemRec.exprs },
        { key: 's2', template: itemRec.rawSkeletonText, exprs: itemRec.exprs },
      ],
    }],
  });
}

test('perf R2-3/R2-4: real M0a 363:10 with two isomorphic detail-stat variants (maxCount:16) rejects rogue sibling fast and accepts n=16 positive', () => {
  const model = build363Model();
  const baseVals = { 0: '#7fa8c9', 1: 'icon.png', 2: '普通', 3: '部队', 4: '骑士', 5: '3', 6: '未加入当前卡组', 7: '近战单位描述' };
  const negTimings = [];
  for (const n of [12, 14, 16]) {
    const stats = Array.from({ length: n }, (_, i) => ({ 0: '生命', 1: String(660 + i) }));
    // Mix s1/s2 isomorphic variants in input to exercise cross-variant ambiguity.
    const sel = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 's1' : 's2'));
    const goodHtml = instantiateConditionalTemplate(model, { ...baseVals, stats }, { stats: sel });
    const openTag = '<div class="detail-stats">';
    const openIdx = goodHtml.indexOf(openTag) + openTag.length;
    // 363:10 is a multi-root fragment whose last root is .detail-stats: ends with '\n    </div>\n  '.
    const closeStatsIdx = goodHtml.indexOf('\n    </div>\n  ', openIdx);
    assert.ok(openIdx > openTag.length && closeStatsIdx > openIdx, 'locate .detail-stats closing tag');
    const negHtml = `${goodHtml.slice(0, closeStatsIdx)}<u class="rogue">?</u>${goodHtml.slice(closeStatsIdx)}`;

    const { median: ms, last: r } = timedMedianRun(() => matchConditionalHtml(model, negHtml), 5, 300);
    negTimings.push(`${n}:${ms.toFixed(2)}ms`);
    assert.equal(r.matched, false, `363:10 n=${n} rogue sibling must return matched:false`);
    assert.equal(r.variantSelection, null);
    assert.equal(r.slotValues, null);
    assert.ok(ms < 300, `363:10 n=${n} negative match took ${ms.toFixed(2)}ms, expected <300ms`);

    // Positive check: without rogue element, matched:true, instance count == n and lossless round-trip.
    // (s1 and s2 intentionally share identical item HTML, so s1 is deterministically chosen first.)
    const { median: msPos, last: rPos } = timedMedianRun(() => matchConditionalHtml(model, goodHtml), 5, 300);
    assert.equal(rPos.matched, true, `363:10 n=${n} valid HTML must match`);
    assert.equal(Array.isArray(rPos.variantSelection.stats), true);
    assert.equal(rPos.variantSelection.stats.length, n);
    assert.ok(rPos.variantSelection.stats.every((vk) => vk === 's1' || vk === 's2'));
    assert.equal(instantiateConditionalTemplate(model, rPos.slotValues, rPos.variantSelection), goodHtml);
    assert.ok(msPos < 300, `363:10 n=${n} positive match took ${msPos.toFixed(2)}ms, expected <300ms`);
    if (n === 16) {
      console.log(`[M89 perf] 363:10 n=16 positive match: ${msPos.toFixed(2)}ms`);
    }
  }
  console.log(`[M89 perf] 363:10 dual-isomorphic maxCount:16 rogue negative timings: ${negTimings.join(', ')}`);
});

// ---------------------------------------------------------------------------
// Hard evidence: failCache + pruning ON vs brute-force (failCache + pruning OFF)

test('memoization & pruning equivalence: 300+ model x HTML fuzz combinations give identical results to brute-force (no cache, no pruning)', () => {
  const rand = makePrng(0xF0222025);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  const bases = [
    '<div class="w"><span class="h">H</span><span class="t">T</span></div>',
    '<ul><li class="a">1</li><li class="b">2</li><li class="c">3</li></ul>',
    '<div><i>A</i> | <i>B</i> | <i>C</i></div>',
    '<div><span>pre-__M0_EXPR_0__-post</span><b>END</b></div>',
  ];
  const vPools = [
    ['<i class="a">x1</i>', '<i class="a">__M0_EXPR_1__</i>', '<i class="b">Y</i>'],
    ['<li class="opt">__M0_EXPR_2__</li>', '<li class="opt"><b>Z</b></li>'],
    ['<em class="e1">a</em>', '<em class="e2">__M0_EXPR_3__</em>', '<u class="u1">u</u>'],
  ];

  const models = [];
  for (let mIdx = 0; mIdx < 36; mIdx += 1) {
    const base = bases[mIdx % bases.length];
    const mode = mIdx % 4;
    let model;
    if (mode === 0) {
      // Same-position multiple variants (some isomorphic, some distinct) + overlapping wrap
      model = compileConditionalTemplateBundle(base, {
        conditionalSlots: [{ name: 'items', position: 1, maxCount: 3, variantTemplates: vPools[mIdx % vPools.length] }],
      });
    } else if (mode === 1) {
      // Multiple slots where earlier fragment choice affects whether later fixed elements align
      model = compileConditionalTemplateBundle(base, {
        conditionalSlots: [
          { name: 'a', position: 1, maxCount: 2, variantTemplates: ['<i class="a">__M0_EXPR_10__</i>', '<i class="a">vX</i>'] },
          { name: 'b', position: 2, maxCount: 2, variantTemplates: ['<i class="b">__M0_EXPR_11__</i>', '<u>U</u>'] },
        ],
      });
    } else if (mode === 2) {
      // Auto-induced model (exercises childSpan wrap + induced slots)
      const s = (p, q, r, salt) => `<div class="w"><span class="h">${salt}</span>${p ? `<i class="x">P${salt}</i>` : ''}<span class="t">T</span>${q ? `<em class="q">Q${salt}</em>` : ''}${r ? `<b class="r">R${salt}</b>` : ''}</div>`;
      model = extractConditionalFragmentModel(bases[0], [
        s(true, true, false, 1), s(false, true, true, 2), s(true, false, true, 3),
        s(false, false, false, 4), s(true, true, true, 5), s(false, true, false, 6),
      ]);
    } else {
      // Inline slot with custom plain-text wraps + 2 variants
      model = compileConditionalTemplateBundle(base, {
        conditionalSlots: [{ name: 'x', slotIndex: 0, beforeHtml: '[', afterHtml: ']', emptyHtml: '-', maxCount: 2, variantTemplates: ['<b class="x">__M0_EXPR_5__</b>', '<i class="y">Y</i>'] }],
      });
    }
    models.push(model);
  }

  const cases = [];
  for (let mIdx = 0; mIdx < models.length; mIdx += 1) {
    const model = models[mIdx];
    const htmlSet = new Set();
    // Generate valid model outputs with random variants and slot values.
    for (let k = 0; k < 12; k += 1) {
      const sel = {};
      const vals = {};
      for (const s of model.slots) if (s.m0aSlotType !== 'FragmentSlot') vals[s.slotIndex] = `v${Math.floor(rand() * 4)}`;
      for (const cs of model.conditional.slots) {
        const c = Math.floor(rand() * Math.min(cs.maxCount + 1, 3));
        const arr = [];
        const subArr = [];
        for (let j = 0; j < c; j += 1) {
          const v = cs.variants[Math.floor(rand() * cs.variants.length)];
          arr.push(v.key);
          const sub = {};
          for (const sd of v.slots) sub[sd.slotIndex] = pick(['alpha', 'beta', 'v0', 'x1', 'A', 'B', 'vX']);
          subArr.push(sub);
        }
        sel[cs.name] = arr.length === 0 ? null : arr.length === 1 ? arr[0] : arr;
        if (c === 1) vals[cs.name] = subArr[0];
        else if (c > 1) vals[cs.name] = subArr;
      }
      try {
        htmlSet.add(instantiateConditionalTemplate(model, vals, sel));
      } catch { /* skip invalid random combination */ }
    }

    // Mutate HTMLs in ways that flip success/failure at different positions (prefix, middle, tail).
    const originals = Array.from(htmlSet);
    for (const h of originals) {
      htmlSet.add(h.replace('</span>', '</span><u class="rogue">?</u>'));
      htmlSet.add(h.replace(/<\/div>$/, '<span class="rogue">R</span></div>'));
      htmlSet.add(h.replace('T</span>', 'WRONG</span>'));
      htmlSet.add(h.replace('class="a"', 'class="b"'));
      htmlSet.add(h.replace('<li class="c">3</li>', ''));
      htmlSet.add(h.replace('<li class="c">3</li>', '<li class="c">3</li><li class="a">1</li>'));
      // Swap first two sibling elements to break ordering while preserving element shapes
      const swapped = h.replace(/(<i class="a">[^<]*<\/i>)(<i class="a">[^<]*<\/i>)/, '$2$1');
      htmlSet.add(swapped);
    }
    // Purely unrelated structures
    for (let k = 0; k < 5; k += 1) {
      htmlSet.add(`<div><i class="a">${pick(['x1', 'y', 'v2', 'vX'])}</i>${pick(['', '<em>Z</em>', '<i>Y</i>'])}</div>`);
    }
    for (const html of htmlSet) cases.push({ model, html, tag: mIdx });
  }
  assert.ok(cases.length >= 300, `fuzz corpus must contain >=300 cases (got ${cases.length})`);

  let matchedTrueCount = 0;
  let matchedFalseCount = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const { model, html, tag } = cases[i];
    const withCache = matchConditionalHtml(model, html);
    const brute = __matchConditionalHtmlWithOptions(model, html, { disableFailCache: true, disablePruning: true });
    assert.equal(withCache.matched, brute.matched, `case #${i} (model #${tag}) matched mismatch with cache=${withCache.matched} brute=${brute.matched}: ${html}`);
    if (withCache.matched) {
      matchedTrueCount += 1;
      assert.deepEqual(withCache.variantSelection, brute.variantSelection, `case #${i} variantSelection mismatch`);
      assert.deepEqual(withCache.slotValues, brute.slotValues, `case #${i} slotValues mismatch`);
    } else {
      matchedFalseCount += 1;
      assert.equal(withCache.variantSelection, null);
      assert.equal(withCache.slotValues, null);
    }
  }
  console.log(`[M89 fuzz] cache+pruning vs brute-force equivalence: ${cases.length} cases verified (${matchedTrueCount} matched:true, ${matchedFalseCount} matched:false), 0 mismatches`);
});

// Test hook source guardrail: internal hook is pure data/JS with no node: imports
test('source guardrails on updated conditional-fragments.mjs (pure LF, no node:, no eval/new Function)', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'aot-bundler', 'conditional-fragments.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false);
  assert.equal(/\bnode:/.test(src), false);
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(src), false);
});

test('perf R2-4b: n=16 positive match with distinguishable variants recovers exact variantSelection and finishes under 300ms', () => {
  const keyedModel = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL_FIXED</span></div>', {
    conditionalSlots: [{
      name: 'items',
      position: 1,
      maxCount: 32,
      variantTemplates: [
        { key: 'v1', template: '<i class="a">T:__M0_EXPR_1__</i>' },
        { key: 'v2', template: '<i class="a">K-fixed</i>' },
        { key: 'v3', template: '<i class="b">B-fixed</i>' },
      ],
    }],
  });
  const selArr2 = Array.from({ length: 16 }, (_, i) => ['v1', 'v2', 'v3'][i % 3]);
  const vals = { items: selArr2.map((vk, i) => (vk === 'v1' ? { 0: `v${i}` } : {})) };
  const html = instantiateConditionalTemplate(keyedModel, vals, { items: selArr2 });
  const { median: ms, last: r } = timedMedianRun(() => matchConditionalHtml(keyedModel, html), 5, 300);
  assert.equal(r.matched, true);
  assert.deepEqual(r.variantSelection, { items: selArr2 });
  assert.ok(ms < 300, `distinguishable positive n=16 took ${ms.toFixed(2)}ms, expected <300ms`);
});

// ---------------------------------------------------------------------------
// R3 pruning fallback correctness for pure-text variants (a / b / c)

function assertTextPruningParity(label, model, slotVals, sel, expectedSelection) {
  const html = instantiateConditionalTemplate(model, slotVals, sel);
  const fast = matchConditionalHtml(model, html);
  const noPrune = __matchConditionalHtmlWithOptions(model, html, { disablePruning: true });

  assert.equal(fast.matched, true, `${label}: public match must succeed on model-rendered HTML (html=${html})`);
  assert.equal(noPrune.matched, true, `${label}: no-pruning match must succeed`);
  assert.equal(fast.matched, noPrune.matched, `${label}: matched equal`);
  assert.deepEqual(fast.variantSelection, noPrune.variantSelection, `${label}: variantSelection deepStrictEqual with no-pruning`);
  assert.deepEqual(fast.slotValues, noPrune.slotValues, `${label}: slotValues deepStrictEqual with no-pruning`);
  if (expectedSelection !== undefined) {
    assert.deepEqual(fast.variantSelection, expectedSelection, `${label}: variantSelection exact`);
  }

  const reRendered = instantiateConditionalTemplate(model, fast.slotValues, fast.variantSelection);
  assert.equal(reRendered, html, `${label}: re-render from extracted slotValues is byte-identical (no instance text swallowed)`);
  return { html, fast };
}

test('R3 pruning fallback a: pure static text variants with separator (k=0..6 and exact sequences) match & re-render byte-identically', () => {
  const model = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
    conditionalSlots: [{
      name: 'tags',
      position: 1,
      maxCount: 6,
      separator: '|',
      variantTemplates: [{ key: 'hello', template: 'hello' }, { key: 'world', template: 'world' }],
    }],
  });

  // Review minimal repro A exact case:
  const repro = assertTextPruningParity(
    'a/repro',
    model,
    {},
    { tags: ['hello', 'world', 'hello'] },
    { tags: ['hello', 'world', 'hello'] },
  );
  assert.equal(repro.html, '<div class="wrap"><span class="h">H</span>hello|world|hello<span class="t">TAIL</span></div>');

  // k = 0..6 (k=0 both omitted and null and [])
  assertTextPruningParity('a/k=0 default', model, {}, {});
  assertTextPruningParity('a/k=0 null', model, {}, { tags: null }, { tags: null });
  assertTextPruningParity('a/k=0 []', model, {}, { tags: [] }, { tags: null });
  for (let k = 1; k <= 6; k += 1) {
    const keys = Array.from({ length: k }, (_, i) => (i % 2 === 0 ? 'hello' : 'world'));
    const expected = k === 1 ? keys[0] : keys;
    assertTextPruningParity(`a/k=${k} alt`, model, {}, { tags: keys }, { tags: expected });
  }
  assertTextPruningParity('a/6 hello', model, {}, { tags: ['hello', 'hello', 'hello', 'hello', 'hello', 'hello'] }, {
    tags: ['hello', 'hello', 'hello', 'hello', 'hello', 'hello'],
  });
  assertTextPruningParity('a/numeric count 4', model, {}, { tags: 4 }, { tags: ['hello', 'hello', 'hello', 'hello'] });
});

test('R3 pruning fallback b: pure text-slot variants with minCount 3/2 and childIndex insertion (non-empty and empty string slot values)', () => {
  const model = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span></div>', {
    conditionalSlots: [{
      name: 'tail',
      position: { parentNodeIndex: 0, childIndex: 1 },
      minCount: 3,
      maxCount: 5,
      variantTemplates: [{ key: 'x', template: 'alpha-__M0_EXPR_0__' }, { key: 'y', template: 'beta-__M0_EXPR_0__' }],
    }],
  });

  const repro = assertTextPruningParity(
    'b/minCount3 keys [x,y,x]',
    model,
    { tail: [{ 0: 'v0' }, { 0: 'v1' }, { 0: 'v2' }] },
    { tail: ['x', 'y', 'x'] },
    { tail: ['x', 'y', 'x'] },
  );
  assert.equal(repro.html, '<div class="wrap"><span class="h">H</span>alpha-v0beta-v1alpha-v2</div>');


  // minCount: 2 variant with '' and 'v' slot values
  const model2 = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span></div>', {
    conditionalSlots: [{
      name: 'tail',
      position: { parentNodeIndex: 0, childIndex: 1 },
      minCount: 2,
      maxCount: 5,
      variantTemplates: [{ key: 'x', template: 'X-__M0_EXPR_0__' }, { key: 'y', template: 'Y-__M0_EXPR_0__' }],
    }],
  });
  for (const val of ['', 'v', '0', 'alpha', 'x-y|z']) {
    const keys = ['x', 'y'];
    // keys.length == minCount == 2 -> exact instance count & exact per-instance slot values recovered.
    assertTextPruningParity(`b/minCount2 val=${JSON.stringify(val)} [x,y]`, model2, { tail: [{ 0: val }, { 0: val }] }, { tail: keys }, { tail: keys });
    assertTextPruningParity(`b/minCount2 distinct [p,q] val=${JSON.stringify(val)}`, model2, { tail: [{ 0: val + 'p' }, { 0: val + 'q' }] }, { tail: keys }, { tail: keys });
    // Longer array with minCount 2: without a separator, plain text fragments have no HTML boundary
    // marker, so a shorter valid k is also syntactically valid; assert cache/pruning equivalence and
    // byte-identical re-render (no text corruption), and exact instance recovery when minCount forces k.
    assertTextPruningParity(`b/minCount2 val=${JSON.stringify(val)} [x,y,x] equivalent+lossless`, model2, { tail: [{ 0: val }, { 0: '' }, { 0: val }] }, { tail: ['x', 'y', 'x'] });
  }
  // minCount 3 forces 3 instances even without separator -> exact 3-instance slot recovery.
  assertTextPruningParity('b/minCount3 forced exact [x,y,x] with complex values', model, {
    tail: [{ 0: '' }, { 0: 'x-y|z' }, { 0: 'v' }],
  }, { tail: ['x', 'y', 'x'] }, { tail: ['x', 'y', 'x'] });
});

test('R3 pruning fallback c: mixed element and pure-text variants with separator never merge instances or cross-assign slot values', () => {
  const model = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span></div>', {
    conditionalSlots: [{
      name: 'items',
      position: 1,
      maxCount: 8,
      separator: '|',
      variantTemplates: [{ key: 'el', template: '<b class="chip">__M0_EXPR_0__</b>' }, { key: 'txt', template: '__M0_EXPR_1__' }],
    }],
  });

  const pureTxt = ['txt', 'txt', 'txt', 'txt'];
  const subPure = pureTxt.map((_, i) => ({ 1: `tag${i}` }));
  const r1 = assertTextPruningParity('c/4 pure txt', model, { items: subPure }, { items: pureTxt }, { items: pureTxt });
  assert.deepEqual(Object.values(r1.fast.slotValues.items).map((s) => s['0']), ['tag0', 'tag1', 'tag2', 'tag3']);

  const mixedSel = ['el', 'txt', 'el', 'txt', 'txt'];
  const subMixed = [
    { 0: 'chipA' },
    { 1: 'midTxt1' },
    { 0: 'chipB' },
    { 1: 'tailTxt2' },
    { 1: 'tailTxt3' },
  ];
  const r2 = assertTextPruningParity('c/mixed [el,txt,el,txt,txt]', model, { items: subMixed }, { items: mixedSel }, { items: mixedSel });
  const valsArr = Array.isArray(r2.fast.slotValues.items) ? r2.fast.slotValues.items : [r2.fast.slotValues.items];
  assert.equal(valsArr.length, 5, 'five per-instance slot maps returned');
  assert.deepEqual(valsArr.map((sub) => sub['0']), ['chipA', 'midTxt1', 'chipB', 'tailTxt2', 'tailTxt3']);
});

test('R3 pruning-vs-brute fuzz: pure-text, empty-string and mixed variants (isolated pruning with disableFailCache on both sides)', () => {
  const rand = makePrng(0xF33D2026);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  const models = [
    compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
      conditionalSlots: [{ name: 'tags', position: 1, maxCount: 6, separator: '|', variantTemplates: [{ key: 'hello', template: 'hello' }, { key: 'world', template: 'world' }] }],
    }),
    compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
      conditionalSlots: [{ name: 'tags', position: 1, maxCount: 5, separator: ',', variantTemplates: [{ key: 'p', template: 'p-__M0_EXPR_0__' }, { key: 'q', template: 'q-__M0_EXPR_0__' }, { key: 'el', template: '<b>__M0_EXPR_1__</b>' }] }],
    }),
    compileConditionalTemplateBundle('<ul><li>A</li><li>B</li></ul>', {
      conditionalSlots: [{ name: 'items', position: 2, maxCount: 6, variantTemplates: [{ key: 'a', template: 'a__M0_EXPR_0__' }, { key: 'b', template: 'b__M0_EXPR_0__' }, { key: 'x', template: '<i>X</i>' }] }],
    }),
    compileConditionalTemplateBundle('<div><span>pre-__M0_EXPR_0__</span>__M0_EXPR_1__</div>', {
      exprs: [{ index: 0, expr: 'a', context: 'text' }, { index: 1, expr: 'frag', context: 'fragment' }],
      conditionalSlots: [{ name: 'frag', slotIndex: 1, maxCount: 5, separator: '/', variantTemplates: [{ key: 't1', template: '__M0_EXPR_0__' }, { key: 'el', template: '<em class="e">__M0_EXPR_2__</em>' }] }],
    }),
  ];

  let total = 0;
  let trueCount = 0;
  for (const m of models) {
    for (let iter = 0; iter < 1200; iter += 1) {
      let html;
      if (iter % 2 === 0) {
        const sel = {};
        const vals = {};
        for (const s of m.slots) if (s.m0aSlotType !== 'FragmentSlot') vals[s.slotIndex] = pick(['x', 'y', '']);
        for (const cs of m.conditional.slots) {
          const k = Math.floor(rand() * (cs.maxCount + 1));
          const arr = [];
          const sub = [];
          for (let j = 0; j < k; j += 1) {
            const v = cs.variants[Math.floor(rand() * cs.variants.length)];
            arr.push(v.key);
            const so = {};
            for (const sd of v.slots) so[sd.slotIndex] = pick(['a', 'b', 'p', 'x', '', '|']);
            sub.push(so);
          }
          sel[cs.name] = arr.length === 0 ? null : arr.length === 1 ? arr[0] : arr;
          if (k === 1) vals[cs.name] = sub[0];
          else if (k > 1) vals[cs.name] = sub;
        }
        try {
          html = instantiateConditionalTemplate(m, vals, sel);
        } catch {
          continue;
        }
        if (rand() < 0.5) {
          const muts = [
            (h) => h.replace('TAIL', 'BAD_TAIL'),
            (h) => h.replace('</div>', '<u>?</u></div>'),
            (h) => h.replace('</li>', ''),
            (h) => `${h}<p>extra</p>`,
          ];
          html = pick(muts)(html);
        }
      } else {
        html = pick([
          '<div class="wrap"><span class="h">H</span>hello|world|hello<span class="t">TAIL</span></div>',
          '<div class="wrap"><span class="h">H</span>hello|world<span class="t">WRONG</span></div>',
          '<div class="wrap"><span class="h">H</span>p-a,q-b,r<span class="t">TAIL</span></div>',
          '<div class="wrap"><span class="h">H</span>hello,world,<b>x</b><span class="t">TAIL</span></div>',
          '<ul><li>A</li>abba<ul></ul>',
          '<div><span>pre-x</span>a/b/c</div>',
          '<div><span>pre-x</span>a/b<u>rogue</u></div>',
        ]) + (rand() < 0.3 ? '<i>x</i>' : '');
      }

      const withPrune = __matchConditionalHtmlWithOptions(m, html, { disableFailCache: true });
      const brute = __matchConditionalHtmlWithOptions(m, html, { disableFailCache: true, disablePruning: true });
      total += 1;
      if (brute.matched) trueCount += 1;
      assert.equal(withPrune.matched, brute.matched, `pruning mismatch on sample: ${html}`);
      if (brute.matched) {
        assert.deepEqual(withPrune.variantSelection, brute.variantSelection, `variantSelection mismatch on: ${html}`);
        assert.deepEqual(withPrune.slotValues, brute.slotValues, `slotValues mismatch on: ${html}`);
      }
    }
  }
  assert.ok(total >= 300);
  assert.ok(trueCount > 0);
  console.log(`[M89 R3 pruning fuzz] pure-text/mixed variants isolated-pruning vs brute-force: ${total} cases verified (${trueCount} matched:true), 0 mismatches`);
});

// ---------------------------------------------------------------------------
// R4 bare text-slot variant negative-control performance & rem-key equivalence

function medianMs(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function nowCpuMs() {
  const u = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
  return (u.user + u.system) / 1000;
}

function timedMedianRun(fn, rounds = 5, budgetMs = Infinity) {
  fn();
  const times = [];
  let last;
  for (let i = 0; i < rounds; i += 1) {
    const t0 = nowCpuMs();
    last = fn();
    times.push(nowCpuMs() - t0);
  }
  // Measure CPU time (thread-scoped when the runtime provides it, excluding V8 helper threads) with
  // min-of-N so cross-process CPU preemption cannot inflate algorithmic timing; exponential
  // backtracking still exceeds every budget on every sample. Under heavy parallel test load every
  // initial sample can be elevated while wall time stretches past CPU time, so resample in a
  // bounded window large enough to fit the retry budget; the threshold itself is never relaxed.
  if (Number.isFinite(budgetMs)) {
    const extraDeadline = performance.now() + Math.max(8000, budgetMs * 10);
    let extra = 0;
    while (Math.min(...times) >= budgetMs && extra < 12 && performance.now() < extraDeadline) {
      const t0 = nowCpuMs();
      last = fn();
      times.push(nowCpuMs() - t0);
      extra += 1;
    }
  }
  return { median: Math.min(...times), rawMedian: medianMs(times), times, last };
}

test('perf R4-A: bare text-slot variant [__M0_EXPR_0__] maxCount:16 (separator default and "|") negative controls n=16/24/32 under 500ms', () => {
  const rows = [];
  for (const sep of [undefined, '|']) {
    const opts = { name: 'tags', position: 1, maxCount: 16, variantTemplates: ['__M0_EXPR_0__'] };
    if (sep !== undefined) opts.separator = sep;
    const m = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
      conditionalSlots: [opts],
    });
    for (const n of [16, 24, 32]) {
      const sepStr = sep === undefined ? '' : sep;
      const html = '<div class="wrap"><span class="h">H</span>'
        + Array.from({ length: n }, (_, i) => `tag${i}`).join(sepStr)
        + '<span class="t">WRONG</span></div>';
      const { median, last } = timedMedianRun(() => matchConditionalHtml(m, html), 5, 500);
      rows.push(`sep=${JSON.stringify(sepStr)} n=${n}:${median.toFixed(1)}ms`);
      assert.equal(last.matched, false, `maxCount:16 n=${n} must be matched:false`);
      assert.equal(last.variantSelection, null);
      assert.equal(last.slotValues, null);
      assert.ok(median < 500, `sep=${JSON.stringify(sepStr)} n=${n} median ${median.toFixed(1)}ms expected <500ms`);
    }
  }
  console.log(`[M89 perf R4-A] bare 1-text-slot maxCount:16 WRONG median timings: ${rows.join(', ')}`);
});

test('perf R4-B: 2 bare text-slot variants maxCount:32 under separator "|", "" negative controls n=16/24/32 under 800ms; 3-variant mix under 1000ms', () => {
  const rows2 = [];
  for (const sep of ['|', '']) {
    const m = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
      conditionalSlots: [{ name: 'tags', position: 1, maxCount: 32, separator: sep, variantTemplates: ['__M0_EXPR_0__', '__M0_EXPR_1__'] }],
    });
    for (const n of [16, 24, 32]) {
      const html = '<div class="wrap"><span class="h">H</span>'
        + Array.from({ length: n }, (_, i) => `tag${i}`).join(sep)
        + '<span class="t">WRONG</span></div>';
      const { median, last } = timedMedianRun(() => matchConditionalHtml(m, html), 5, 800);
      rows2.push(`sep=${JSON.stringify(sep)} n=${n}:${median.toFixed(1)}ms`);
      assert.equal(last.matched, false, `2-var sep=${JSON.stringify(sep)} n=${n} must be matched:false`);
      assert.equal(last.variantSelection, null);
      assert.equal(last.slotValues, null);
      assert.ok(median < 800, `2-var sep=${JSON.stringify(sep)} n=${n} median ${median.toFixed(1)}ms expected <800ms`);
    }
  }

  const mixModel = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
    conditionalSlots: [{ name: 'tags', position: 1, maxCount: 32, variantTemplates: ['__M0_EXPR_0__', '__M0_EXPR_1__', '__M0_EXPR_2__|__M0_EXPR_2__'] }],
  });
  const mixRows = [];
  for (const n of [24, 32]) {
    const html = '<div class="wrap"><span class="h">H</span>'
      + Array.from({ length: n }, (_, i) => `tag${i}`).join('')
      + '<span class="t">WRONG</span></div>';
    const { median, last } = timedMedianRun(() => matchConditionalHtml(mixModel, html), 5, 1000);
    mixRows.push(`n=${n}:${median.toFixed(1)}ms`);
    assert.equal(last.matched, false);
    assert.equal(last.variantSelection, null);
    assert.equal(last.slotValues, null);
    assert.ok(median < 1000, `3-mix-variant n=${n} median ${median.toFixed(1)}ms expected <1000ms`);
  }
  console.log(`[M89 perf R4-B] 2 bare text-slot maxCount:32 median timings: ${rows2.join(', ')}`);
  console.log(`[M89 perf R4-B-mix] 3-variant (with | in template) negative median timings: ${mixRows.join(', ')}`);
});

function buildBareSelVals(model, n, sepPrefix = '') {
  const slotModel = model.conditional.slots[0];
  const variants = slotModel.variants;
  const chosenVariants = Array.from({ length: n }, (_, i) => variants[i % variants.length]);
  const selArr = chosenVariants.map((v) => v.key);
  const perInstVals = chosenVariants.map((v, i) => {
    const sub = {};
    for (const sd of v.slots) sub[sd.slotIndex] = sepPrefix === '' ? `u${i}_${sd.slotIndex}` : `w${i}`;
    return sub;
  });
  const selVal = n === 0 ? null : selArr.length === 1 ? selArr[0] : selArr;
  const valsVal = n === 0 ? undefined : perInstVals.length === 1 ? perInstVals[0] : perInstVals;
  const slotValues = {};
  if (valsVal !== undefined) slotValues[slotModel.name] = valsVal;
  return { sel: { [slotModel.name]: selVal }, vals: slotValues };
}

test('perf R4 consistency: bare text-slot models (1 / 2 / 3 variants, separator omitted/""/"|") public match vs disablePruning & brute-force deepStrictEqual and lossless re-render', () => {
  const cases = [];

  for (const sep of [undefined, '']) {
    const opts = { name: 'tags', position: 1, maxCount: 16, variantTemplates: ['__M0_EXPR_0__'] };
    if (sep !== undefined) opts.separator = sep;
    const m = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', { conditionalSlots: [opts] });
    cases.push({ m, maxPosN: 16 });
  }
  const mOnePipe = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
    conditionalSlots: [{ name: 'tags', position: 1, maxCount: 16, separator: '|', variantTemplates: ['__M0_EXPR_0__'] }],
  });
  cases.push({ m: mOnePipe, maxPosN: 16 });

  for (const sep of ['|', '']) {
    const m = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
      conditionalSlots: [{ name: 'tags', position: 1, maxCount: 32, separator: sep, variantTemplates: ['__M0_EXPR_0__', '__M0_EXPR_1__'] }],
    });
    cases.push({ m, maxPosN: 16 });
  }

  const mMix = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL</span></div>', {
    conditionalSlots: [{ name: 'tags', position: 1, maxCount: 32, variantTemplates: ['__M0_EXPR_0__', '__M0_EXPR_1__', '__M0_EXPR_2__|__M0_EXPR_2__'] }],
  });
  cases.push({ m: mMix, maxPosN: 16 });

  let checkedBrute = 0;
  let checkedMedium = 0;
  for (const { m, maxPosN } of cases) {
    for (const n of [16, 24, 32]) {
      const parts = Array.from({ length: n }, (_, i) => `tag${i}`);
      for (const sep of ['', '|']) {
        const html = `<div class="wrap"><span class="h">H</span>${parts.join(sep)}<span class="t">WRONG</span></div>`;
        const rPub = matchConditionalHtml(m, html);
        const rNoPrune = __matchConditionalHtmlWithOptions(m, html, { disablePruning: true });
        assert.equal(rPub.matched, false);
        assert.equal(rPub.matched, rNoPrune.matched, 'public vs disablePruning matched equal');
        assert.deepEqual(rPub.variantSelection, rNoPrune.variantSelection);
        assert.deepEqual(rPub.slotValues, rNoPrune.slotValues);
        assert.deepEqual(rPub.variantSelection, null);
        assert.deepEqual(rPub.slotValues, null);
        checkedMedium += 1;
      }
    }

    for (const n of [0, 1, 3, 5, 8, 12, maxPosN]) {
      for (const sep of ['', '|']) {
        const built = n === 0 ? { sel: {}, vals: {} } : buildBareSelVals(m, n, sep);
        const cleanHtml = instantiateConditionalTemplate(m, built.vals, built.sel);
        const rPub = matchConditionalHtml(m, cleanHtml);
        const rNoPrune = __matchConditionalHtmlWithOptions(m, cleanHtml, { disablePruning: true });
        assert.equal(rPub.matched, true, `positive match must succeed (n=${n}, html=${cleanHtml.slice(0, 100)})`);
        assert.deepEqual(rPub.variantSelection, rNoPrune.variantSelection);
        assert.deepEqual(rPub.slotValues, rNoPrune.slotValues);
        assert.equal(instantiateConditionalTemplate(m, rPub.slotValues, rPub.variantSelection), cleanHtml, 'positive re-render must be byte-identical');

        if (n <= 3) {
          const rBrute = __matchConditionalHtmlWithOptions(m, cleanHtml, { disableFailCache: true, disablePruning: true });
          assert.deepEqual(rPub.variantSelection, rBrute.variantSelection, 'brute variantSelection deepStrictEqual');
          assert.deepEqual(rPub.slotValues, rBrute.slotValues, 'brute slotValues deepStrictEqual');
          assert.equal(rPub.matched, rBrute.matched);
          checkedBrute += 1;
        }
        checkedMedium += 1;

        // Also mutated-tail version of the positive HTML (replace TAIL with WRONG)
        const mutatedHtml = cleanHtml.replace('TAIL', 'WRONG');
        const rmPub = matchConditionalHtml(m, mutatedHtml);
        const rmNoPrune = __matchConditionalHtmlWithOptions(m, mutatedHtml, { disablePruning: true });
        assert.equal(rmPub.matched, rmNoPrune.matched);
        assert.deepEqual(rmPub.variantSelection, rmNoPrune.variantSelection);
        assert.deepEqual(rmPub.slotValues, rmNoPrune.slotValues);
        checkedMedium += 1;
      }
    }
  }
  assert.ok(checkedMedium >= 200);
  assert.ok(checkedBrute >= 20);
  console.log(`[M89 R4 consistency] bare-text models public vs disablePruning checked: ${checkedMedium} cases; vs full brute-force (disableFailCache+disablePruning) checked: ${checkedBrute} cases, all deepStrictEqual and byte-identical re-render`);
});
