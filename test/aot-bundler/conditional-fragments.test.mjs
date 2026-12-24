import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONDITIONAL_BUNDLE_SCHEMA_VERSION,
  compileConditionalTemplateBundle,
  extractConditionalFragmentModel,
  instantiateConditionalTemplate,
  renderConditionalHtml,
  matchConditionalHtml,
  matchConditionalTemplate,
  resolveConditionalVariant,
  conditionalVariantKey,
  withConditionalTemplates,
  analyzeOptionalChildTemplateCoverage,
} from '../../tools/aot-bundler/conditional-fragments.mjs';
import { parseHtmlTemplate, renderAotTemplateHtml } from '../../tools/aot-bundler/html-template-parser.mjs';
import { buildAotBundle, DEFAULT_REPORT_PATH, DEFAULT_SNAPSHOT_PATH } from '../../tools/aot-bundler/build-aot-bundle.mjs';
import { parseHtml } from '../../src/reconcile/skeleton.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function readJsonLf(relPathFromAudit) {
  const raw = fs.readFileSync(path.join(AUDIT_DIR, relPathFromAudit), 'utf8').replace(/\r\n?/g, '\n');
  return JSON.parse(raw);
}

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeTextRef(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttrRef(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// Canonical DOM tree comparison via src/reconcile/skeleton.mjs parseHtml (structure + attrs + classes + style + text).
function canonicalDom(node) {
  if (node.type === 'text') return { type: 'text', text: node.text };
  const attrs = {};
  for (const k of Object.keys(node.attrs || {}).sort()) attrs[k] = node.attrs[k];
  const style = {};
  for (const k of Object.keys(node.style || {}).sort()) style[k] = node.style[k];
  return {
    type: node.type,
    tag: node.tag,
    attrs,
    classes: (node.classes || []).slice(),
    style,
    children: (node.children || []).map(canonicalDom),
  };
}

function assertDomEquivalent(actualHtml, expectedHtml, label = '') {
  const actualTree = canonicalDom(parseHtml(actualHtml));
  const expectedTree = canonicalDom(parseHtml(expectedHtml));
  assert.deepEqual(actualTree, expectedTree, `${label}: parseHtml DOM trees must be 100% identical`);
}

function collectTagsAndAttrNames(html) {
  const root = parseHtml(html);
  const tags = [];
  const attrNames = [];
  const texts = [];
  const walk = (n) => {
    if (n.type === 'text') {
      texts.push(n.text);
      return;
    }
    if (n.tag !== '#root') tags.push(n.tag);
    for (const k of Object.keys(n.attrs || {})) attrNames.push(k);
    for (const c of n.children || []) walk(c);
  };
  walk(root);
  tags.sort();
  attrNames.sort();
  return { tags, attrNames, texts };
}

// ---------------------------------------------------------------------------
// Shared fixtures for clash-style explicit declaration

const CARD_LIST_BASE = [
  '<section class="card-detail" data-card="__M0_EXPR_0__">',
  '<h3 class="title">__M0_EXPR_1__</h3>',
  '<div class="stats-host">',
  '__M0_EXPR_10__',
  '</div>',
  '<div class="promo-row">',
  '__M0_EXPR_20__',
  '</div>',
  '<p class="desc">__M0_EXPR_2__</p>',
  '</section>',
].join('');

const DETAIL_VARIANT_A = {
  key: 'stat',
  template: '<div class="detail-stat ${tone}" data-k="__M0_EXPR_30__"><span class="stat-label">__M0_EXPR_31__</span><b class="stat-value">__M0_EXPR_32__</b></div>',
};

const DETAIL_VARIANT_B = {
  key: 'compact',
  template: '<div class="detail-stat compact ${tone}"><b class="stat-value">__M0_EXPR_40__</b><span class="stat-label">${label}</span></div>',
};

const BADGE_VARIANT_A = {
  key: 'sale',
  template: '<span class="badge promo ${color}" title="__M0_EXPR_50__">__M0_EXPR_51__</span>',
};

const BADGE_VARIANT_B = {
  key: 'fresh',
  template: '<span class="badge fresh ${color}" data-tag="__M0_EXPR_60__"><i>__M0_EXPR_61__</i></span>',
};

function buildExplicitCardModel() {
  return compileConditionalTemplateBundle(CARD_LIST_BASE, {
    conditionalSlots: [
      { name: 'detail', m0Index: 10, variantTemplates: [DETAIL_VARIANT_A, DETAIL_VARIANT_B] },
      { name: 'promo', m0Index: 20, variantTemplates: [BADGE_VARIANT_A, BADGE_VARIANT_B] },
    ],
  });
}

function buildSubValuesByMarker(variantTemplateSource, markerValues) {
  const parsed = parseHtmlTemplate(variantTemplateSource);
  const out = {};
  for (const d of parsed.slotDescriptors) {
    if (d.expr === 'label') out[d.slotIndex] = '紧凑标签&';
    else if (d.expr === 'color') out[d.slotIndex] = 'gold';
    else if (d.expr === 'tone') out[d.slotIndex] = 'common';
    else out[d.slotIndex] = markerValues[d.m0Index];
  }
  return out;
}

// ---------------------------------------------------------------------------
// ① Explicit declaration: all variant combinations match full-template parseHtml DOM 100%

test('① explicit declaration: card parent + 2 conditional fragment slots (detail-stat & promo badge) cover all variant combos with 100% DOM equivalence', () => {
  const model = buildExplicitCardModel();
  assert.equal(model.conditional.schemaVersion, CONDITIONAL_BUNDLE_SCHEMA_VERSION);
  assert.match(model.conditionalShapeKey, /^cond_[0-9a-f]{16}$/);
  assert.equal(model.conditional.slots.length, 2);

  const detailOptions = [null, 'stat', 'compact'];
  const promoOptions = [null, 'sale', 'fresh'];
  const combos = [];
  for (const d of detailOptions) for (const p of promoOptions) combos.push({ detail: d, promo: p });
  assert.equal(combos.length, 9, '3x3 = 9 combinations: empty, A-only, B-only, A+B, plus multi-variant choices');

  const rand = makePrng(0xC0FFEE01);
  const payloads = [
    '普通', '稀有', '史诗', '660', '75', '1.1 秒', '0', 0, false,
    'a & b', '<em>italic?</em>', '骑士·圣水',
  ];
  const pick = () => payloads[Math.floor(rand() * payloads.length)];

  let checks = 0;
  const variantKeysSeen = new Set();
  for (const combo of combos) {
    const rounds = combo.detail === null && combo.promo === null ? 6 : 3; // all-null repeated multiple times
    for (let r = 0; r < rounds; r += 1) {
      const markerValues = {
        0: `card-${Math.floor(rand() * 100)}`,
        1: pick(),
        2: pick(),
        30: `k${r}`,
        31: pick(),
        32: pick(),
        40: pick(),
        // label for compact variant is ${label} (no m0Index) -> give expr-based fallback below
        50: `tip-${r}`,
        51: pick(),
        60: `tag-${r}`,
        61: pick(),
      };

      // For DETAIL_VARIANT_B, ${label} is an expr slot; pass it by sub-slot lookup and in full values by expr lookup.
      const values = {
        0: markerValues[0],
        1: markerValues[1],
        2: markerValues[2],
      };
      if (combo.detail === 'stat') {
        const p = parseHtmlTemplate(DETAIL_VARIANT_A.template);
        values.detail = buildSubValuesByMarker(DETAIL_VARIANT_A.template, markerValues);
      } else if (combo.detail === 'compact') {
        const p = parseHtmlTemplate(DETAIL_VARIANT_B.template);
        values.detail = buildSubValuesByMarker(DETAIL_VARIANT_B.template, markerValues);
      }
      if (combo.promo === 'sale') {
        const p = parseHtmlTemplate(BADGE_VARIANT_A.template);
        values.promo = buildSubValuesByMarker(BADGE_VARIANT_A.template, markerValues);
      } else if (combo.promo === 'fresh') {
        const p = parseHtmlTemplate(BADGE_VARIANT_B.template);
        values.promo = p.slotDescriptors.map((d) => (d.expr === 'color' ? 'gold' : markerValues[d.m0Index]));
      }

      const htmlA = instantiateConditionalTemplate(model, values, combo);
      const htmlB = renderConditionalHtml(model, values, combo);
      assert.equal(htmlA, htmlB, 'instantiateConditionalTemplate and renderConditionalHtml produce identical strings');

      const fullHtmlSource = CARD_LIST_BASE
        .replace('__M0_EXPR_10__', combo.detail === null ? '' : combo.detail === 'stat' ? DETAIL_VARIANT_A.template : DETAIL_VARIANT_B.template)
        .replace('__M0_EXPR_20__', combo.promo === null ? '' : combo.promo === 'sale' ? BADGE_VARIANT_A.template : BADGE_VARIANT_B.template);
      const fullParsed = parseHtmlTemplate(fullHtmlSource);
      const fullVals = fullParsed.slotDescriptors.map((d) => {
        if (d.m0Index !== undefined && d.m0Index !== null) return markerValues[d.m0Index];
        if (d.expr === 'label') return '紧凑标签&';
        if (d.expr === 'color') return 'gold';
        if (d.expr === 'tone') return 'common';
        throw new Error(`unhandled slot in reference expansion: ${JSON.stringify(d)}`);
      });
      const expectedHtml = renderAotTemplateHtml(fullParsed, fullVals);

      assert.equal(htmlA, expectedHtml, `rendered HTML must byte-equal renderAotTemplateHtml of expanded template (detail=${combo.detail}, promo=${combo.promo})`);
      assertDomEquivalent(htmlA, expectedHtml, `combo detail=${combo.detail} promo=${combo.promo}`);

      // Match round-trip: given HTML produced by renderAotTemplateHtml, recover variantSelection + slotValues and re-render.
      const matched = matchConditionalHtml(model, htmlA);
      assert.equal(matched.matched, true, `matchConditionalHtml must match combo ${JSON.stringify(combo)}`);
      assert.equal(matched.variantSelection.detail, combo.detail);
      assert.equal(matched.variantSelection.promo, combo.promo);
      const reRendered = instantiateConditionalTemplate(model, matched.slotValues, matched.variantSelection);
      assertDomEquivalent(reRendered, htmlA, `round-trip re-render (detail=${combo.detail}, promo=${combo.promo})`);

      // Alias export works identically.
      const viaAlias = matchConditionalTemplate(model, htmlA);
      assert.equal(viaAlias.matched, true);
      assert.deepEqual(viaAlias.variantSelection, matched.variantSelection);

      const info = resolveConditionalVariant(model, combo);
      assert.equal(info.conditionalShapeKey, model.conditionalShapeKey);
      assert.equal(info.componentShapeKey, fullParsed.componentShapeKey);
      assert.equal(info.tagShapeKey, fullParsed.tagShapeKey);
      assert.equal(conditionalVariantKey(model, combo), info.variantKey);
      variantKeysSeen.add(info.variantKey);
      checks += 1;
    }
  }

  assert.equal(variantKeysSeen.size, 9, 'each distinct variantSelection gets a distinct combination variantKey');
  assert.ok(checks >= 30);
});

test('①b explicit position anchors: beforeNodeIndex / beforeAnchor, position childIndex and repeatable maxCount > 1 fragments', () => {
  const baseHtml = '<ul class="hand"><li class="c">A</li><li class="c">B</li><li class="c">C</li></ul>';
  const parsed = parseHtmlTemplate(baseHtml);
  const liElements = parsed.nodes.filter((n) => n.tag === 'li');
  assert.equal(liElements.length, 3);

  const model = compileConditionalTemplateBundle(baseHtml, {
    conditionalSlots: [
      {
        name: 'headBadge',
        beforeAnchor: liElements[0].tag === 'li' ? parsed.nodes.indexOf(liElements[0]) : 1,
        maxCount: 1,
        variantTemplates: [{ key: 'pill', template: '<li class="pill ${cls}">${txt}</li>' }],
      },
      {
        name: 'midRow',
        position: { parentNodeIndex: 0, beforeNodeIndex: parsed.nodes.indexOf(liElements[1]) },
        maxCount: 1,
        variantTemplates: [{ key: 'note', template: '<li class="note">${msg}</li>' }],
      },
      {
        name: 'tailRows',
        position: { parentNodeIndex: 0, childIndex: parsed.nodes[0].childIndices.length },
        maxCount: 4,
        variantTemplates: [{ key: 'extra', template: '<li class="extra ${kind}"><span>${v}</span></li>' }],
      },
    ],
  });

  const selections = [
    { headBadge: null, midRow: null, tailRows: null },
    { headBadge: 'pill', midRow: null, tailRows: null },
    { headBadge: null, midRow: 'note', tailRows: 'extra' },
    { headBadge: 'pill', midRow: 'note', tailRows: ['extra', 'extra', 'extra'] },
  ];
  for (const sel of selections) {
    const vals = {
      headBadge: { 0: 'hb' },
      midRow: { 0: 'mr' },
      tailRows: Array.isArray(sel.tailRows)
        ? sel.tailRows.map((_, i) => ({ 0: `k${i}`, 1: `v${i}` }))
        : { 0: 'k0', 1: 'v0' },
    };
    const out = instantiateConditionalTemplate(model, vals, sel);
    const m = matchConditionalHtml(model, out);
    assert.equal(m.matched, true);
    assert.deepEqual(m.variantSelection, sel);
    assertDomEquivalent(instantiateConditionalTemplate(model, m.slotValues, m.variantSelection), out);
  }
});

// ---------------------------------------------------------------------------
// ② XSS payloads in text / attr / class slots never break structure or inject handlers

test('② XSS strings (<script>, quote-breakout, onerror=, entities) in base and variant slots are escaped and never alter DOM structure', () => {
  const model = buildExplicitCardModel();
  const xssPayloads = [
    '<script>window.__xss=1</script>',
    '"><script>alert(1)</script>',
    '" onerror="alert(1)',
    "' onload='alert(2)",
    '"><img src=x onerror=alert(3)>',
    '&lt;script&gt;window.__xss=2&lt;/script&gt;',
    '&quot; autofocus onfocus=&quot;alert(4)',
    '</div><div class="injected">escape</div>',
    '<b title="x">bold?</b>',
    '"\'<>&amp;',
  ];

  const baselineSel = { detail: 'stat', promo: 'sale' };
  const baseValues = {
    0: 'card-safe',
    1: 'title-safe',
    2: 'desc-safe',
    detail: { 0: 'tone-safe', 1: 'id-safe', 2: 'label-safe', 3: 'val-safe' },
    promo: { 0: 'color-safe', 1: 'tip-safe', 2: 'text-safe' },
  };
  // Compute expected tags from clean render.
  const cleanHtml = renderConditionalHtml(model, baseValues, baselineSel);
  const cleanInfo = collectTagsAndAttrNames(cleanHtml);
  const expectedTags = cleanInfo.tags.slice().sort();
  const expectedAttrNames = cleanInfo.attrNames.slice().sort();

  // Helper to resolve sub-slot values by descriptor kind for each variant.
  const subValsByKind = (slotIdx, vals) => vals;

  for (const payload of xssPayloads) {
    // 1) inject into all base text/attr slots
    const baseInjected = {
      ...baseValues,
      0: payload,
      1: payload,
      2: payload,
      detail: { ...baseValues.detail },
      promo: { ...baseValues.promo },
    };
    // 2) also inject into variant text/attr/class slots
    const dParsed = parseHtmlTemplate(DETAIL_VARIANT_A.template);
    const dVals = dParsed.slotDescriptors.map(() => payload);
    const pParsed = parseHtmlTemplate(BADGE_VARIANT_A.template);
    const pVals = pParsed.slotDescriptors.map(() => payload);
    baseInjected.detail = dVals;
    baseInjected.promo = pVals;
    void subValsByKind;

    const html = renderConditionalHtml(model, baseInjected, baselineSel);
  
    const info = collectTagsAndAttrNames(html);
    assert.deepEqual(info.tags, expectedTags, `tag list must not change for payload ${payload}`);
    assert.deepEqual(info.attrNames, expectedAttrNames, `attribute name list must not change for payload ${payload}`);
    assert.equal(info.attrNames.some((a) => a.startsWith('on')), false, 'no inline event handler attribute injected');

    // Text slot payloads survive verbatim as text content after DOM parse.
    const textJoined = info.texts.join('|');
    assert.ok(textJoined.includes(payload), 'slot payload preserved verbatim in text or attr nodes after DOM parse');

    // Round-trip through matchConditionalHtml stays structurally identical.
    const m = matchConditionalHtml(model, html);
    assert.equal(m.matched, true, 'XSS payload values still match model slots (matched as slot text/attr values)');
    const reHtml = instantiateConditionalTemplate(model, m.slotValues, m.variantSelection);
    assertDomEquivalent(reHtml, html, `XSS round-trip for ${payload}`);
  }
});

// ---------------------------------------------------------------------------
// ③ Auto-induction from >= 12 samples at start / middle / end positions with text slots

const INDUCE_BASE = '<div class="deck-list">'
  + '<button class="card"><span class="n">__M0_EXPR_0__</span></button>'
  + '<button class="card"><span class="n">__M0_EXPR_1__</span></button>'
  + '<button class="card"><span class="n">__M0_EXPR_2__</span></button>'
  + '<footer class="foot">固定底栏</footer>'
  + '</div>';

// Hidden ground-truth template with 3 optional sibling positions:
// - early (gap 0, before first fixed card): optional promo-banner
// - mid (gap 2, between card 2 and card 3): 1 of 5 options (null, discount, hot, rare, legend)
// - late (after last fixed card): 1 of 3 options (null, note, tag)
// Total combination space: 2 * 5 * 3 = 30 combinations.
const MID_OPTIONS = [null, 'discount', 'hot', 'rare', 'legend'];
const LATE_OPTIONS = [null, 'note', 'tag'];

function groundTruthDeckHtml(sel, salt) {
  const cards = [
    `<button class="card"><span class="n">C${salt}-1</span></button>`,
    `<button class="card"><span class="n">C${salt}-2</span></button>`,
    `<button class="card"><span class="n">C${salt}-3</span></button>`,
  ];
  let midHtml = '';
  if (sel.mid === 'discount') midHtml = `<span class="badge discount" title="优惠${salt}">省 ${salt + 5}</span>`;
  else if (sel.mid === 'hot') midHtml = `<span class="badge hot"><b>热</b>${salt + 9}</span>`;
  else if (sel.mid === 'rare') midHtml = `<span class="badge rare" data-r="${salt % 3}">稀有 ${salt}</span>`;
  else if (sel.mid === 'legend') midHtml = `<span class="badge legend" title="传说 ${salt}">传说 ${salt}</span>`;

  let lateHtml = '';
  if (sel.late === 'note') lateHtml = `<div class="end-note" data-note="n${salt}">底部提示 ${salt} 号</div>`;
  else if (sel.late === 'tag') lateHtml = `<i class="end-tag">标签 ${salt}</i>`;

  return '<div class="deck-list">'
    + (sel.early ? `<div class="promo-banner" data-pid="p${salt}"><span>促销角标</span><strong>${salt + 100}</strong></div>` : '')
    + cards[0]
    + cards[1]
    + midHtml
    + cards[2]
    + lateHtml
    + '<footer class="foot">固定底栏</footer>'
    + '</div>';
}

test('③ auto-induction: >=12 sample HTMLs with start/middle/end optional siblings -> 10 unseen random variant combos match+instantiate round-trip 100%', () => {
  const allCombos = [];
  for (const early of [false, true]) {
    for (const mid of MID_OPTIONS) {
      for (const late of LATE_OPTIONS) {
        allCombos.push({ early, mid, late });
      }
    }
  }
  assert.equal(allCombos.length, 30);
  const keyOf = (c) => `${c.early ? 1 : 0}:${c.mid || '-'}:${c.late || '-'}`;

  const trainSelList = [
    { early: false, mid: null, late: null },
    { early: true, mid: null, late: 'note' },
    { early: false, mid: 'discount', late: 'tag' },
    { early: true, mid: 'discount', late: null },
    { early: false, mid: 'hot', late: 'note' },
    { early: true, mid: 'hot', late: 'tag' },
    { early: false, mid: 'rare', late: null },
    { early: true, mid: 'rare', late: 'note' },
    { early: false, mid: 'legend', late: 'tag' },
    { early: true, mid: 'legend', late: null },
    { early: true, mid: 'discount', late: 'tag' },
    { early: false, mid: 'hot', late: 'tag' },
    { early: true, mid: 'rare', late: 'tag' },
    { early: false, mid: 'legend', late: 'note' },
  ];
  const trainKeys = new Set(trainSelList.map(keyOf));
  assert.equal(trainKeys.size, 14, '14 distinct training variant combinations');

  const samples = trainSelList.map((sel, idx) => groundTruthDeckHtml(sel, idx * 7 + 3));
  assert.ok(samples.length >= 12);

  const unseenPool = allCombos.filter((c) => !trainKeys.has(keyOf(c)));
  assert.equal(unseenPool.length, 16, '16 combinations never appeared in training');

  const model = extractConditionalFragmentModel(INDUCE_BASE, samples);
  assert.equal(model.conditional.slots.length, 3, 'auto-induction discovers exactly the 3 optional sibling positions');
  assert.equal(model.meta.conditionalInduction.sampleCount, samples.length);
  assert.equal(model.meta.conditionalInduction.matchedSampleCount, samples.length, 'induced model matches all training samples');

  const baseParsed = parseHtmlTemplate(INDUCE_BASE);
  const spanStarts = model.conditional.slots.map((s) => s.placement.startChildIdx).sort((a, b) => a - b);
  const childList = baseParsed.nodes[0].childIndices;
  const firstButtonChildIdx = childList.findIndex((ci) => baseParsed.nodes[ci].tag === 'button');
  const lastButtonChildIdx = (() => {
    let idx = -1;
    childList.forEach((ci, i) => { if (baseParsed.nodes[ci].tag === 'button') idx = i; });
    return idx;
  })();
  assert.equal(spanStarts[0], 0, 'one conditional fragment position is at the start of the container (before first fixed child)');
  assert.ok(spanStarts[1] > firstButtonChildIdx && spanStarts[1] <= lastButtonChildIdx, 'one conditional fragment position is in the middle between fixed card children');
  assert.ok(spanStarts[2] > childList.indexOf(childList.filter((ci) => baseParsed.nodes[ci].tag === 'button').pop()), 'one conditional fragment position is after the last fixed card');

  let variantsWithTextSlots = 0;
  let variantsWithAttrSlots = 0;
  for (const slot of model.conditional.slots) {
    assert.ok(slot.variants.length >= 1);
    for (const v of slot.variants) {
      assert.ok(Array.isArray(v.slots) && v.slots.length >= 1, `extracted sub-template ${v.key} must carry precompiled slots`);
      if (v.slots.some((s) => s.kind === 'text')) variantsWithTextSlots += 1;
      if (v.slots.some((s) => s.kind === 'attr')) variantsWithAttrSlots += 1;
      assert.ok(typeof v.sourceHtml === 'string' && v.sourceHtml.length > 0);
    }
  }
  assert.ok(variantsWithTextSlots >= 5, 'extracted child templates include induced text slots');
  assert.ok(variantsWithAttrSlots >= 3, 'extracted child templates include induced attribute slots');

  const rand = makePrng(0xBEEFF00D);
  const poolCopy = unseenPool.slice();
  for (let i = poolCopy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [poolCopy[i], poolCopy[j]] = [poolCopy[j], poolCopy[i]];
  }
  const testCombos = poolCopy.slice(0, 10);
  for (const c of testCombos) assert.equal(trainKeys.has(keyOf(c)), false);

  for (const sel of testCombos) {
    const salt = Math.floor(rand() * 9000000) + 100000;
    const expectedHtml = groundTruthDeckHtml(sel, salt);
    const m = matchConditionalHtml(model, expectedHtml);
    assert.equal(m.matched, true, `unseen variant combo ${JSON.stringify(sel)} must match`);
    const outHtml = instantiateConditionalTemplate(model, m.slotValues, m.variantSelection);
    assertDomEquivalent(outHtml, expectedHtml, `unseen combo ${JSON.stringify(sel)} round-trip`);
    assert.equal(outHtml, expectedHtml, `byte-identical round-trip for ${JSON.stringify(sel)}`);

    const nonNullCount = Object.values(m.variantSelection).filter((v) => v !== null).length;
    assert.equal(nonNullCount, (sel.early ? 1 : 0) + (sel.mid !== null ? 1 : 0) + (sel.late !== null ? 1 : 0));
  }
});

test('③b auto-induction on pure fixed skeleton without placeholders and with whitespace indentation', () => {
  const base = '<ul class="board">\n  <li class="slot">甲</li>\n  <li class="slot">乙</li>\n</ul>';
  const makeSample = (hasA, hasB, a, b) => '<ul class="board">\n  '
    + (hasA ? `<li class="extra-a">${escapeTextRef(a)}</li>\n  ` : '')
    + `<li class="slot">甲</li>\n  `
    + (hasB ? `<li class="extra-b">${escapeTextRef(b)}</li>\n  ` : '')
    + `<li class="slot">乙</li>\n</ul>`;
  const samples = [
    makeSample(false, false, '', ''),
    makeSample(true, false, 'A1', ''),
    makeSample(false, true, '', 'B1'),
    makeSample(true, true, 'A2', 'B2'),
    makeSample(true, false, 'A3', ''),
    makeSample(false, true, '', 'B3'),
    makeSample(false, false, '', ''),
    makeSample(true, true, 'A4', 'B4'),
    makeSample(true, true, 'A5', 'B5'),
    makeSample(false, true, '', 'B6'),
    makeSample(true, false, 'A7', ''),
    makeSample(false, false, '', ''),
  ];
  const model = extractConditionalFragmentModel(base, samples);
  assert.equal(model.conditional.slots.length, 2);
  let ok = 0;
  for (let i = 0; i < 20; i += 1) {
    const hasA = i % 3 !== 0;
    const hasB = i % 2 === 1;
    const html = makeSample(hasA, hasB, `未見甲${i}&`, `未見乙${i}<`);
    const m = matchConditionalHtml(model, html);
    assert.equal(m.matched, true, `auto-induced indented sample ${i} matches`);
    assertDomEquivalent(instantiateConditionalTemplate(model, m.slotValues, m.variantSelection), html);
    ok += 1;
  }
  assert.equal(ok, 20);
});

// ---------------------------------------------------------------------------
// ④ Negative controls: unknown structures must return matched: false (no hard-swallowing)

test('④ negative controls: unknown elements, reordered/missing fixed nodes, static text/attr changes, nested elements in text slots all return matched:false', () => {
  const explicitModel = buildExplicitCardModel();
  const baseVals = {
    0: 'c1',
    1: '骑士',
    2: '近战单位',
    detail: { 0: 'common', 1: 'hp', 2: '生命', 3: '660' },
    promo: { 0: 'gold', 1: '限时', 2: '特惠' },
  };
  const validHtml = renderConditionalHtml(explicitModel, baseVals, { detail: 'stat', promo: 'sale' });
  assert.equal(matchConditionalHtml(explicitModel, validHtml).matched, true);

  const negatives = [
    '<article class="totally-different"><h1>无关页面</h1><button>按钮</button></article>',
    // Unknown extra sibling at root
    `${validHtml}<div class="rogue-sibling">未知</div>`,
    // Unknown extra child inside stats-host not matching detail variants
    validHtml.replace('<div class="stats-host">', '<div class="stats-host"><nav class="rogue-nav">坏</nav>'),
    // Unknown tag at detail position
    validHtml.replace(/<div class="detail-stat[\s\S]*?<\/div>/, '<em class="rogue-em">不是子模板</em>'),
    // Missing required fixed child (.desc paragraph removed)
    validHtml.replace('<p class="desc">近战单位</p>', ''),
    // Reordered fixed children (h3 after stats-host)
    (() => {
      const p = parseHtmlTemplate(validHtml);
      void p;
      return validHtml.replace(/<h3 class="title">[\s\S]*?<\/h3>/, '').replace('<div class="stats-host">', '<div class="stats-host"><h3 class="title">骑士</h3>');
    })(),
    // Static attribute changed (section class changed from static "card-detail")
    validHtml.replace('class="card-detail"', 'class="card-detail altered"'),
    // Extra unexpected attribute injected
    validHtml.replace('class="card-detail"', 'class="card-detail" data-injected="1"'),
    // Static text changed inside fixed .desc? .desc is a text slot so allow; use static wrapper tag altered:
    validHtml.replace('<b class="stat-value">', '<b class="stat-value extra-static">'),
    // Nested element inside a TextSlot position inside fragment variant (text slot must NOT swallow child elements)
    validHtml.replace('<span class="stat-label">生命</span>', '<span class="stat-label">生命<b>嵌套</b></span>'),
    // Truncated / malformed structure missing closing tags -> parse tree different
    '<section class="card-detail"><h3 class="title">骑士</h3>',
  ];

  for (const badHtml of negatives) {
    const res = matchConditionalHtml(explicitModel, badHtml);
    assert.equal(res.matched, false, `negative control must not be swallowed: ${badHtml.slice(0, 100)}`);
    assert.equal(res.variantSelection, null);
    assert.equal(res.slotValues, null);
    assert.equal(typeof res.reason, 'string');
  }

  // Also negative controls on auto-induced model
  const autoModel = extractConditionalFragmentModel(INDUCE_BASE, [
    groundTruthDeckHtml({ early: true, mid: 'hot', late: 'tag' }, 1),
    groundTruthDeckHtml({ early: false, mid: 'discount', late: null }, 2),
    groundTruthDeckHtml({ early: false, mid: null, late: 'note' }, 3),
    groundTruthDeckHtml({ early: true, mid: 'rare', late: null }, 4),
  ]);
  const validAuto = groundTruthDeckHtml({ early: true, mid: 'hot', late: 'tag' }, 77);
  assert.equal(matchConditionalHtml(autoModel, validAuto).matched, true);
  const autoNegatives = [
    '<div class="deck-list"><p class="nope">完全无关</p></div>',
    validAuto.replace('<footer class="foot">固定底栏</footer>', '<footer class="foot">固定底栏</footer><aside class="unseen-box">额外</aside>'),
    validAuto.replace('固定底栏', '被改掉的静态底栏文本'),
    validAuto.replace('class="deck-list"', 'class="deck-list other"'),
  ];
  for (const bad of autoNegatives) {
    assert.equal(matchConditionalHtml(autoModel, bad).matched, false, `auto-induced negative must reject: ${bad.slice(0, 80)}`);
  }
});

// ---------------------------------------------------------------------------
// ⑤ Real M0a + M0b data validation, JSON serializability, optional child coverage stats

test('⑤ real data: clash-royale loop child templates & templates from M0a + M0b runtime HTML round-trip after JSON serialization', () => {
  const report = readJsonLf('reports/m0a/m0a-results.json');
  const snapshot = readJsonLf('tools/aot-bundler/m0a-template-skeletons.json');
  const m0b = readJsonLf('reports/m0b/runtime-clash-royale.json');

  const clashGame = report.games.find((g) => g.id === 'clash-royale');
  assert.ok(clashGame, 'M0a report contains clash-royale');
  assert.equal(clashGame.topTemplates.length, 11);
  assert.equal(clashGame.childTemplates.length, 6);
  const topIds = new Set(clashGame.topTemplates.map((t) => t.templateSourceId));
  for (const ct of clashGame.childTemplates) assert.ok(topIds.has(ct.templateSourceId));

  const built = buildAotBundle();
  const clashEntries = built.aotTemplates['clash-royale'];
  assert.ok(clashEntries['src/main.ts:441:19'] && clashEntries['src/main.ts:363:10']);
  assert.ok(clashEntries['src/main.ts:443:24'] && clashEntries['src/main.ts:447:19'] && clashEntries['src/main.ts:374:39']);

  // Explicitly compile conditional fields onto real bundleEntry objects (nodes/slots/m0Index/expr metadata preserved).
  const extEntries = withConditionalTemplates(built, {
    'clash-royale': {
      'src/main.ts:441:19': {
        conditionalSlots: [
          { name: 'rarity', slotIndex: 1, variantTemplates: [clashEntries['src/main.ts:443:24'], clashEntries['src/main.ts:447:19']] },
          { name: 'key', slotIndex: 4, variantTemplates: [clashEntries['src/main.ts:447:19']] },
        ],
      },
      'src/main.ts:363:10': {
        conditionalSlots: [
          {
            name: 'stats',
            slotIndex: 8,
            maxCount: 16,
            variantTemplates: [clashEntries['src/main.ts:374:39']],
          },
        ],
      },
    },
  });
  assert.equal(built.aotTemplates['clash-royale']['src/main.ts:441:19'].conditional, undefined, 'withConditionalTemplates never mutates buildAotBundle output');

  // Serialize to JSON and parse back; model contains zero functions and no circular references.
  const jsonText = JSON.stringify(extEntries);
  const revived = JSON.parse(jsonText);
  assert.equal(typeof revived['clash-royale']['src/main.ts:441:19'].conditionalShapeKey, 'string');
  assert.deepEqual(revived['clash-royale']['src/main.ts:441:19'], extEntries['clash-royale']['src/main.ts:441:19']);

  // Also single-child variant model for 441 using exact branch sub-templates via compileConditionalTemplateBundle on bundleEntry.
  const entry441 = compileConditionalTemplateBundle(clashEntries['src/main.ts:441:19'], {
    conditionalSlots: [
      { name: 'rarity', slotIndex: 1, variantTemplates: [{ key: 'rarity', template: clashEntries['src/main.ts:443:24'] }] },
      { name: 'key', slotIndex: 4, variantTemplates: [{ key: 'key', template: clashEntries['src/main.ts:447:19'] }] },
    ],
  });
  const revived441 = JSON.parse(JSON.stringify(entry441));
  assert.deepEqual(revived441, entry441);

  // Locate the 213 componentExtension attribution records in M0b and join to captured markupSamples.text by seq.
  const samplesBySeq = new Map();
  for (const s of m0b.runtimeCapture.markupSamples || []) samplesBySeq.set(s.seq, s);
  const ceRecords = m0b.attribution.recordAttribution.filter((r) => r.tier === 'componentExtension');
  assert.equal(ceRecords.length, 213);
  assert.equal(ceRecords.reduce((acc, r) => acc + r.elementCount, 0), 1649);

  let matchedCount = 0;
  let byteIdenticalCount = 0;
  let shapeKeyMatchCount = 0;
  for (const rec of ceRecords) {
    const sample = samplesBySeq.get(rec.seq);
    assert.ok(sample && typeof sample.text === 'string', `M0b markupSamples has text for seq ${rec.seq}`);
    assert.equal(sample.truncated, false);

    const model = rec.templateSourceIds.includes('src/main.ts:441:19') ? revived441 : revived['clash-royale']['src/main.ts:363:10'];
    const m = matchConditionalHtml(model, sample.text);
    if (m.matched) {
      matchedCount += 1;
      const reHtml = instantiateConditionalTemplate(model, m.slotValues, m.variantSelection);
      if (reHtml === sample.text) byteIdenticalCount += 1;
      assertDomEquivalent(reHtml, sample.text, `M0b seq ${rec.seq}`);
      const info = resolveConditionalVariant(model, m.variantSelection);
      if (info.componentShapeKey === rec.componentShapeKey) shapeKeyMatchCount += 1;
      assert.equal(info.tagShapeKey, rec.tagShapeKey);
    }
  }
  assert.equal(matchedCount, 213, 'all 213 real M0b componentExtension HTML writes match conditional AOT models');
  assert.equal(byteIdenticalCount, 213, 'all 213 real M0b HTML strings re-instantiate byte-for-byte after JSON serialization');
  assert.equal(shapeKeyMatchCount, 213, 'resolved conditional variant componentShapeKey matches M0b attributed componentShapeKey for all 213 writes');

  // Auto-induction on real 441 skeleton + 200 real HTML samples also recovers the 2 conditional slots.
  const real441Texts = [];
  for (const rec of ceRecords) {
    if (!rec.templateSourceIds.includes('src/main.ts:441:19')) continue;
    real441Texts.push(samplesBySeq.get(rec.seq).text);
  }
  assert.equal(real441Texts.length, 200);
  const induced441 = extractConditionalFragmentModel(
    clashGame.topTemplates.find((t) => t.templateSourceId === 'src/main.ts:441:19').templateSourceId
      ? snapshot.games['clash-royale']['src/main.ts:441:19'].rawSkeletonText
      : '',
    real441Texts,
    { exprs: snapshot.games['clash-royale']['src/main.ts:441:19'].exprs },
  );
  assert.equal(induced441.conditional.slots.length, 2);
  assert.equal(induced441.meta.conditionalInduction.matchedSampleCount, 200);

  // Real optional-child template coverage statistics ("插入 1 个可选子项模板").
  const coverage = analyzeOptionalChildTemplateCoverage(clashGame, snapshot.games['clash-royale']);
  assert.equal(coverage.totalTopTemplates, 11);
  assert.equal(coverage.childTemplatesInReport, 6);
  assert.equal(coverage.templatesWithFragmentSlotPlaceholder, 4);
  assert.equal(coverage.expressibleSingleOptionalChildCount, 4);
  assert.equal(coverage.childTemplatesExpressibleCount, 2);
  assert.deepEqual(
    coverage.details.filter((d) => d.expressible && clashGame.childTemplates.some((ct) => ct.templateSourceId === d.templateSourceId)).map((d) => d.templateSourceId).sort(),
    ['src/main.ts:624:39', 'src/main.ts:641:49'],
  );
  assert.ok(coverage.expressibleTemplateSourceIds.includes('src/main.ts:441:19'));
  assert.ok(coverage.expressibleTemplateSourceIds.includes('src/main.ts:363:10'));

  assert.throws(() => instantiateConditionalTemplate(revived['clash-royale']['src/main.ts:363:10'], {}, { stats: 99 }), /exceeding maxCount/);

  // Verify a maxCount:1 'insert 1 optional detail-stat item' model on 363 renders & matches 0-item and 1-item states.
  const oneStatModel = compileConditionalTemplateBundle(clashEntries['src/main.ts:363:10'], {
    conditionalSlots: [{
      name: 'oneStat',
      slotIndex: 8,
      maxCount: 1,
      variantTemplates: [{ key: 'detail-stat', template: clashEntries['src/main.ts:374:39'] }],
    }],
  });
  const revivedOneStat = JSON.parse(JSON.stringify(oneStatModel));
  const baseSlotVals = {};
  for (const s of oneStatModel.slots) {
    if (s.m0aSlotType !== 'FragmentSlot') baseSlotVals[s.slotIndex] = s.kind === 'style' ? '#7fa8c9' : s.kind === 'attr' ? 'icon.png' : '文本';
  }
  const hZero = instantiateConditionalTemplate(revivedOneStat, baseSlotVals, { oneStat: null });
  const hOne = instantiateConditionalTemplate(revivedOneStat, { ...baseSlotVals, oneStat: { 0: '生命', 1: '660' } }, { oneStat: 'detail-stat' });
  assert.equal(matchConditionalHtml(revivedOneStat, hZero).matched, true);
  assert.equal(matchConditionalHtml(revivedOneStat, hOne).matched, true);

  console.log(`[M89 real-data] clash-royale topTemplates=${coverage.totalTopTemplates}, loop childTemplates=${coverage.childTemplatesInReport}, FragmentSlot templates=${coverage.templatesWithFragmentSlotPlaceholder}, expressible 1-optional-child models=${coverage.expressibleSingleOptionalChildCount}; M0b componentExtension matched & byte-identical=${byteIdenticalCount}/213`);
});

// ---------------------------------------------------------------------------
// Extra invariants: pure JSON, base null default, cache key sharing, source guardrails

test('model is pure JSON data (deepEqual after JSON round-trip), default variantSelection is base skeleton, conditionalShapeKey shared across variants', () => {
  const model = buildExplicitCardModel();
  const revived = JSON.parse(JSON.stringify(model));
  assert.deepEqual(revived, model, 'model serializes losslessly to JSON (no functions, Maps or circular refs)');

  const values = { 0: 'a', 1: 'b', 2: 'c', detail: { 0: 't', 1: 'i', 2: 'l', 3: 'v' }, promo: { 0: 'c', 1: 't', 2: 'x' } };
  const htmlDefault = instantiateConditionalTemplate(model, values);
  const htmlExplicitNull = instantiateConditionalTemplate(model, values, { detail: null, promo: null });
  assert.equal(htmlDefault, htmlExplicitNull, 'omitted variantSelection equals all-null selection');

  const baseRendered = renderAotTemplateHtml(model, [values[0], values[1], values[2]]);
  assert.equal(htmlDefault, baseRendered, 'all-null conditional render equals base renderAotTemplateHtml');

  const k1 = resolveConditionalVariant(model, { detail: null, promo: null });
  const k2 = resolveConditionalVariant(model, { detail: 'stat', promo: null });
  const k3 = resolveConditionalVariant(revived, { detail: 'stat', promo: null });
  assert.equal(k1.conditionalShapeKey, k2.conditionalShapeKey);
  assert.equal(k1.conditionalShapeKey, model.conditionalShapeKey);
  assert.notEqual(k1.variantKey, k2.variantKey);
  assert.equal(k2.variantKey, k3.variantKey, 'variantKey stable after JSON round-trip');
  assert.notEqual(k1.bitmap, k2.bitmap);
  assert.equal(k1.bitmap, '0x0');
  assert.equal(k2.bitmap, '0x1');
});

test('source guardrails: conditional-fragments.mjs is pure LF, has no node: imports, no eval / new Function, launches no browser', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'aot-bundler', 'conditional-fragments.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false, 'file must use pure LF line endings');
  assert.equal(/\bnode:/.test(src), false, 'conditional-fragments.mjs must not import node:* builtins');
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(src), false, 'no eval or new Function');
  assert.ok(!src.includes('puppeteer') && !src.includes('playwright'), 'no browser automation imports');
  assert.ok(DEFAULT_REPORT_PATH.endsWith('m0a-results.json') && DEFAULT_SNAPSHOT_PATH.endsWith('m0a-template-skeletons.json'));
});
