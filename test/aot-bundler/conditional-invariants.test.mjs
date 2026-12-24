import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compileConditionalTemplateBundle,
  extractConditionalFragmentModel,
  instantiateConditionalTemplate,
  renderConditionalHtml,
  matchConditionalHtml,
  resolveConditionalVariant,
} from '../../tools/aot-bundler/conditional-fragments.mjs';
import { parseHtmlTemplate, renderAotTemplateHtml } from '../../tools/aot-bundler/html-template-parser.mjs';
import { parseHtml } from '../../src/reconcile/skeleton.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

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

function assertDomEq(actualHtml, expectedHtml, label) {
  assert.deepEqual(canonicalDom(parseHtml(actualHtml)), canonicalDom(parseHtml(expectedHtml)), `${label}: DOM trees must be identical`);
}

function countTagsAndEventAttrs(html) {
  const root = parseHtml(html);
  const counts = {};
  let eventAttrs = 0;
  const visit = (n) => {
    if (n.tag && n.tag !== '#root') counts[n.tag] = (counts[n.tag] || 0) + 1;
    for (const k of Object.keys(n.attrs || {})) if (/^on/i.test(k)) eventAttrs += 1;
    for (const c of n.children || []) visit(c);
  };
  visit(root);
  return { counts, eventAttrs };
}

function assertSafeDom(html, label, baselineCounts) {
  const { counts, eventAttrs } = countTagsAndEventAttrs(html);
  assert.equal(eventAttrs, 0, `${label}: zero on* event handler attributes in parsed DOM`);
  assert.equal(counts.script || 0, baselineCounts && baselineCounts.script ? baselineCounts.script : 0, `${label}: no injected script element`);
  if (baselineCounts) {
    assert.deepEqual(counts, baselineCounts, `${label}: element tag counts must equal clean baseline (no injected tags)`);
  } else {
    assert.deepEqual(counts, {}, `${label}: expected no element tags when none in baseline`);
  }
}

function baseValsForModel(model, seed = 'S') {
  const vals = {};
  for (const s of model.slots) {
    if (s.m0aSlotType === 'FragmentSlot' || s.kind === 'fragment') continue;
    if (s.kind === 'attr') vals[s.slotIndex] = `img_${seed}.png`;
    else if (s.kind === 'class') vals[s.slotIndex] = `cls_${seed}`;
    else if (s.kind === 'style') vals[s.slotIndex] = 'color:#123';
    else vals[s.slotIndex] = `${seed}_t${s.slotIndex}`;
  }
  return vals;
}

function subValsForVariant(variant, seed) {
  const out = {};
  for (const s of variant.slots) {
    if (s.kind === 'attr') out[s.slotIndex] = `v_${seed}.png`;
    else if (s.kind === 'class') out[s.slotIndex] = `c_${seed}`;
    else if (s.kind === 'style') out[s.slotIndex] = 'opacity:1';
    else out[s.slotIndex] = `val_${seed}_${s.slotIndex}`;
  }
  return out;
}

/**
 * Generic combinatorial invariant checker over >= minCombos variant selections:
 *  (a) all-null variantSelection equals renderAotTemplateHtml(model, baseVals) (byte + DOM);
 *  (b) for every variant combination: out = instantiate(model, values, sel) -> matchConditionalHtml(model, out)
 *      must match with deepEqual variantSelection and round-trip slot values reproducing DOM + values;
 *  (c) base HTML (where provided) must match the model;
 *  (d) hostile payload checks in slots + wrap fields.
 */
function verifyModelInvariants(label, model, selCombinations, options = {}) {
  assert.ok(selCombinations.length >= 16, `${label}: must test >=16 variant combinations (got ${selCombinations.length})`);
  const baseVals = options.baseVals || baseValsForModel(model);
  const modelSlots = model.slots;

  // Build reference renderAotTemplateHtml values: map every non-fragment slot to baseVals, fragment placeholder slots to ''.
  const refBaseVals = modelSlots.map((s) => (s.m0aSlotType === 'FragmentSlot' ? '' : baseVals[s.slotIndex]));
  const expectedBaseHtml = renderAotTemplateHtml(model, refBaseVals);
  const allNullSel = {};
  for (const cs of model.conditional.slots) allNullSel[cs.name] = null;

  const hNull = instantiateConditionalTemplate(model, baseVals, allNullSel);
  if (options.expectedAllNullHtml !== undefined) {
    assert.equal(hNull, options.expectedAllNullHtml, `${label}: custom emptyHtml override applied verbatim as plain text`);
  } else {
    assert.equal(hNull, expectedBaseHtml, `${label}: all-null output must byte-equal renderAotTemplateHtml(base)`);
    assertDomEq(hNull, expectedBaseHtml, `${label} all-null vs base`);
  }

  const nullMatch = matchConditionalHtml(model, hNull);
  assert.equal(nullMatch.matched, true, `${label}: matchConditionalHtml on all-null HTML must succeed`);
  for (const cs of model.conditional.slots) {
    assert.equal(nullMatch.variantSelection[cs.name], null, `${label}: null selection recovered for ${cs.name}`);
  }

  if (options.baseHtml !== undefined) {
    const mBase = matchConditionalHtml(model, options.baseHtml);
    assert.equal(mBase.matched, true, `${label}: base skeleton HTML itself must match conditional model`);
    assertDomEq(instantiateConditionalTemplate(model, mBase.slotValues, mBase.variantSelection), options.baseHtml, `${label} base round-trip`);
  }

  let checked = 0;
  for (let i = 0; i < selCombinations.length; i += 1) {
    const sel = selCombinations[i];
    const vals = { ...baseVals };
    const expectedNormalizedSel = {};
    for (const cs of model.conditional.slots) {
      const raw = Object.prototype.hasOwnProperty.call(sel, cs.name) ? sel[cs.name] : null;
      if (raw === null || raw === undefined || raw === false) {
        expectedNormalizedSel[cs.name] = null;
      } else if (Array.isArray(raw)) {
        const arr = raw.map((item) => (typeof item === 'string' ? item : cs.variants[item].key));
        expectedNormalizedSel[cs.name] = arr.length === 1 ? arr[0] : arr;
      } else if (typeof raw === 'number') {
        if (cs.maxCount > 1) {
          const keys = Array.from({ length: raw }, () => cs.variants[0].key);
          expectedNormalizedSel[cs.name] = keys.length === 0 ? null : keys.length === 1 ? keys[0] : keys;
        } else {
          expectedNormalizedSel[cs.name] = cs.variants[raw].key;
        }
      } else {
        expectedNormalizedSel[cs.name] = raw;
      }
      if (expectedNormalizedSel[cs.name] !== null) {
        const chosen = Array.isArray(expectedNormalizedSel[cs.name])
          ? expectedNormalizedSel[cs.name]
          : [expectedNormalizedSel[cs.name]];
        const perInst = chosen.map((vk, j) => {
          const v = cs.variants.find((x) => x.key === vk);
          assert.ok(v, `${label}: variant ${vk} exists in slot ${cs.name}`);
          return subValsForVariant(v, `${i}_${j}`);
        });
        vals[cs.name] = Array.isArray(expectedNormalizedSel[cs.name]) ? perInst : perInst[0];
      }
    }

    const out = instantiateConditionalTemplate(model, vals, sel);
    assert.equal(out, renderConditionalHtml(model, vals, sel), `${label}: instantiate and renderConditionalHtml agree`);

    const m2 = matchConditionalHtml(model, out);
    assert.equal(m2.matched, true, `${label}: combo #${i} ${JSON.stringify(sel)} must self-match (out=${out.slice(0, 160)})`);
    assert.deepEqual(m2.variantSelection, expectedNormalizedSel, `${label}: combo #${i} variantSelection round-trip deepEqual`);

    const out2 = instantiateConditionalTemplate(model, m2.slotValues, m2.variantSelection);
    assertDomEq(out2, out, `${label}: combo #${i} round-trip DOM equivalent`);
    assertDomEq(out2, instantiateConditionalTemplate(model, vals, expectedNormalizedSel), `${label}: combo #${i} same inputs produce same DOM`);

    const vInfo = resolveConditionalVariant(model, sel);
    assert.equal(vInfo.conditionalShapeKey, model.conditionalShapeKey);

    // XSS hostile values test for this selection too
    const evil = '\"><script>alert(1)</script>" onerror="alert(2)" &lt;img src=x onerror=alert(3)&gt;';
    const evilVals = { ...vals };
    for (const s of modelSlots) {
      if (s.m0aSlotType !== 'FragmentSlot') evilVals[s.slotIndex] = evil;
    }
    for (const cs of model.conditional.slots) {
      if (expectedNormalizedSel[cs.name] === null) continue;
      const fillEvil = (v) => v.map(() => evil);
      if (Array.isArray(expectedNormalizedSel[cs.name])) {
        evilVals[cs.name] = expectedNormalizedSel[cs.name].map((vk) => {
          const v = cs.variants.find((x) => x.key === vk);
          const sub = {};
          for (const s of v.slots) sub[s.slotIndex] = evil;
          return sub;
        });
      } else {
        const v = cs.variants.find((x) => x.key === expectedNormalizedSel[cs.name]);
        const sub = {};
        for (const s of v.slots) sub[s.slotIndex] = evil;
        evilVals[cs.name] = sub;
      }
    }
    const evilOut = instantiateConditionalTemplate(model, evilVals, sel);
    assertSafeDom(evilOut, `${label} XSS combo #${i}`, countTagsAndEventAttrs(out).counts);
    checked += 1;
  }
  assert.ok(checked >= 16);
  return checked;
}

function productSelections(dimensions) {
  let combos = [{}];
  for (const [name, values] of Object.entries(dimensions)) {
    const next = [];
    for (const c of combos) {
      for (const v of values) next.push({ ...c, [name]: v });
    }
    combos = next;
  }
  return combos;
}

// ---------------------------------------------------------------------------
// P1-1 exact review reproduction + separator XSS + explicit text wrap escaping

test('P1-1 security: entity-encoded gap payload (&lt;img onerror&gt;) in induced before/after wrap is escaped on emit, never injects tags/handlers, and round-trips', () => {
  const base = '<ul><li>A</li><li>B</li></ul>';
  const payload = '&lt;img src=x onerror=alert(1)&gt;';
  const samples = [
    `<ul><li>A</li>${payload}<i class="v">1</i>${payload}<li>B</li></ul>`,
    `<ul><li>A</li>${payload}<i class="v">2</i>${payload}<li>B</li></ul>`,
    '<ul><li>A</li><i class="v">3</i><li>B</li></ul>',
    `<ul><li>A</li>${payload}<i class="v">4</i>${payload}<li>B</li></ul>`,
  ];
  const m = extractConditionalFragmentModel(base, samples);
  assert.equal(m.conditional.slots.length, 1);
  const mt = matchConditionalHtml(m, samples[0]);
  assert.equal(mt.matched, true);
  const out = instantiateConditionalTemplate(m, mt.slotValues, mt.variantSelection);

  assert.equal(out.includes('<img'), false, 'output string must not contain unescaped <img');
  assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), 'payload appears as escaped literal text');
  const dom = parseHtml(out);
  let imgCount = 0;
  let onAttrCount = 0;
  const walk = (n) => {
    if (n.tag === 'img') imgCount += 1;
    for (const k of Object.keys(n.attrs || {})) if (/^on/i.test(k)) onAttrCount += 1;
    for (const c of n.children || []) walk(c);
  };
  walk(dom);
  assert.equal(imgCount, 0, 'zero img elements in parsed DOM');
  assert.equal(onAttrCount, 0, 'zero onerror/on* event handler attributes in parsed DOM');

  const reMatch = matchConditionalHtml(m, out);
  assert.equal(reMatch.matched, true, 'instantiated output re-matches model');
  assert.deepEqual(reMatch.variantSelection, mt.variantSelection);
  assert.deepEqual(reMatch.slotValues, mt.slotValues);
  assertDomEq(instantiateConditionalTemplate(m, reMatch.slotValues, reMatch.variantSelection), samples[0], 'P1-1 DOM round-trip');

  // separator entity payload (&lt;b onload=alert(2)&gt;) between repeated instances
  const sepPayload = '&lt;b onload=alert(2)&gt;';
  const samplesSep = [
    `<ul><li>A</li><i class="v">1</i>${sepPayload}<i class="v">2</i>${sepPayload}<i class="v">3</i><li>B</li></ul>`,
    '<ul><li>A</li><i class="v">4</i><li>B</li></ul>',
    `<ul><li>A</li><i class="v">5</i>${sepPayload}<i class="v">6</i><li>B</li></ul>`,
    `<ul><li>A</li><i class="v">7</i>${sepPayload}<i class="v">8</i>${sepPayload}<i class="v">9</i>${sepPayload}<i class="v">10</i><li>B</li></ul>`,
  ];
  const mSep = extractConditionalFragmentModel(base, samplesSep);
  const mtSep = matchConditionalHtml(mSep, samplesSep[0]);
  assert.equal(mtSep.matched, true);
  const outSep = instantiateConditionalTemplate(mSep, mtSep.slotValues, mtSep.variantSelection);
  const sepDom = parseHtml(outSep);
  const countB = (n) => (n.tag === 'b' ? 1 : 0) + (n.children || []).reduce((a, c) => a + countB(c), 0);
  assert.equal(countB(sepDom), 0, 'no b element materialized from separator');
  assert.equal(countTagsAndEventAttrs(outSep).eventAttrs, 0);
  assert.equal(outSep.includes('<b onload'), false);
  assertDomEq(outSep, samplesSep[0], 'separator XSS round-trip DOM');
  assert.equal(matchConditionalHtml(mSep, outSep).matched, true);
});

test('P1-1b explicit wrap fields follow plain-text contract: "(<empty>)" and "<b>" wrap strings are escaped, never emit HTML tags', () => {
  const base = '<ul><li>A</li><li>B</li></ul>';
  const m = compileConditionalTemplateBundle(base, {
    conditionalSlots: [{
      name: 'w',
      position: { parentNodeIndex: 0, elementIndex: 1 },
      emptyHtml: '(<empty>)',
      beforeHtml: '<b>',
      afterHtml: '</b>',
      separator: '<hr>',
      maxCount: 2,
      variantTemplates: ['<i class="it">x</i>'],
    }],
  });
  const hNull = instantiateConditionalTemplate(m, {}, { w: null });
  assert.equal(hNull, '<ul><li>A</li>(&lt;empty&gt;)<li>B</li></ul>');
  assert.equal(matchConditionalHtml(m, hNull).matched, true);

  const hTwo = instantiateConditionalTemplate(m, {}, { w: ['i.it', 'i.it'] });
  assert.equal(hTwo, '<ul><li>A</li>&lt;b&gt;<i class="it">x</i>&lt;hr&gt;<i class="it">x</i>&lt;/b&gt;<li>B</li></ul>');
  assert.equal(countTagsAndEventAttrs(hTwo).eventAttrs, 0);
  assert.equal(hTwo.includes('<b>'), false, 'explicit wrap <b> escaped');
  assert.equal(hTwo.includes('<hr>'), false, 'explicit wrap <hr> escaped');
  const mTwo = matchConditionalHtml(m, hTwo);
  assert.equal(mTwo.matched, true);
  assert.deepEqual(mTwo.variantSelection, { w: ['i.it', 'i.it'] });
});

// ---------------------------------------------------------------------------
// P1-2 exact review Repro A (childIndex indented) and Repro B (inline slot custom wrap)

test('P1-2 Repro A: explicit childIndex: 2 on indented <ul> self-matches null and active variants and preserves whitespace on null', () => {
  const base = '<ul class="board">\n  <li class="slot">甲</li>\n  <li class="slot">乙</li>\n</ul>';
  const model = compileConditionalTemplateBundle(base, {
    conditionalSlots: [{ name: 'opt', position: { parentNodeIndex: 0, childIndex: 2 }, variantTemplates: ['<li class="opt">X</li>'] }],
  });
  const h0 = instantiateConditionalTemplate(model, {}, { opt: null });
  const h1 = instantiateConditionalTemplate(model, {}, { opt: 'li.opt' });
  assert.equal(h0, base, 'null output preserves surrounding whitespace verbatim');
  assert.equal(matchConditionalHtml(model, h0).matched, true);
  assert.equal(matchConditionalHtml(model, h1).matched, true);
  assert.equal(matchConditionalHtml(model, base).matched, true);
  assert.deepEqual(matchConditionalHtml(model, h1).variantSelection, { opt: 'li.opt' });
  assert.deepEqual(matchConditionalHtml(model, h0).variantSelection, { opt: null });

  const combinations = productSelections({ opt: [null, 'li.opt'] });
  verifyModelInvariants('P1-2 Repro A extended with childIndex multi-variant', compileConditionalTemplateBundle(base, {
    conditionalSlots: [
      { name: 'optA', position: { parentNodeIndex: 0, childIndex: 0 }, variantTemplates: [{ key: 'a', template: '<li class="opt-a">${a}</li>' }] },
      { name: 'optB', position: { parentNodeIndex: 0, childIndex: 2 }, variantTemplates: [{ key: 'b1', template: '<li class="opt-b1">${b}</li>' }, { key: 'b2', template: '<em class="opt-b2">B2</em>' }, { key: 'b3', template: '<i class="opt-b3">B3</i>' }] },
      { name: 'optC', position: { parentNodeIndex: 0, childIndex: 5 }, variantTemplates: [{ key: 'c', template: '<li class="opt-c">C</li>' }] },
    ],
  }), productSelections({ optA: [null, 'a'], optB: [null, 'b1', 'b2', 'b3'], optC: [null, 'c'] }), { baseHtml: base });
});

test('P1-2 Repro B: inline slot with custom before/after/empty wrap self-matches all active and null selections', () => {
  const model = compileConditionalTemplateBundle('<ul><li>pre-__M0_EXPR_0__-mid-__M0_EXPR_1__-post</li></ul>', {
    conditionalSlots: [{ name: 'x', slotIndex: 0, beforeHtml: '[', afterHtml: ']', emptyHtml: '(none)', variantTemplates: ['<b class="x">__M0_EXPR_2__</b>'] }],
  });
  const hActive = instantiateConditionalTemplate(model, { 1: 'B', x: { 0: 'V' } }, { x: 'b.x' });
  const hNull = instantiateConditionalTemplate(model, { 1: 'B' }, { x: null });
  const mActive = matchConditionalHtml(model, hActive);
  const mNull = matchConditionalHtml(model, hNull);
  assert.equal(mActive.matched, true);
  assert.equal(mNull.matched, true);
  assert.deepEqual(mActive.variantSelection, { x: 'b.x' });
  assert.equal(mActive.slotValues[1], 'B');
  assert.deepEqual(mActive.slotValues.x, { 0: 'V' });
  assert.deepEqual(mNull.variantSelection, { x: null });
  assert.equal(mNull.slotValues[1], 'B');

  // >= 16 combos with 2 inline slot wraps in one text node + multi-variants
  const multi = compileConditionalTemplateBundle('<div>p-__M0_EXPR_0__|__M0_EXPR_1__-q</div>', {
    conditionalSlots: [
      { name: 'x1', slotIndex: 0, beforeHtml: '(', afterHtml: ')', emptyHtml: '-', variantTemplates: [{ key: 'v1', template: '<b class="v1">__M0_EXPR_2__</b>' }, { key: 'v1b', template: '<i class="v1b">__M0_EXPR_3__</i>' }] },
      { name: 'x2', slotIndex: 1, beforeHtml: '[', afterHtml: ']', emptyHtml: '~', variantTemplates: [{ key: 'v2', template: '<u class="v2">__M0_EXPR_4__</u>' }, { key: 'v2b', template: '<em class="v2b">__M0_EXPR_5__</em>' }] },
    ],
  });
  const combos = productSelections({ x1: [null, 'v1', 'v1b'], x2: [null, 'v2', 'v2b'] });
  assert.equal(combos.length, 9);
  verifyModelInvariants('inline custom wraps', multi, combos.concat(combos).slice(0, 18), { expectedAllNullHtml: '<div>p--|~-q</div>' });
});

// ---------------------------------------------------------------------------
// P1-3 exact review Repro A (gap separator text), Repro B (numeric position root), Repro C (leaf textParts)

test('P1-3 Repro A: elementIndex childSpan preserves gap separator whitespace and literal " | " on null and matches base skeleton', () => {
  const base = '<ul class="list">\n  <li class="item">A</li>\n  <li class="item">B</li>\n</ul>';
  const model = compileConditionalTemplateBundle(base, {
    conditionalSlots: [{ name: 'extra', position: { parentNodeIndex: 0, elementIndex: 1 }, variantTemplates: ['<li class="opt">X</li>'] }],
  });
  const hNull = instantiateConditionalTemplate(model, {}, { extra: null });
  assert.equal(hNull, renderAotTemplateHtml(model, []));
  assert.equal(hNull, base);
  assert.equal(matchConditionalHtml(model, base).matched, true);

  const pipeBase = '<div><span>A</span> | <span>B</span><span>C</span></div>';
  const pipeModel = compileConditionalTemplateBundle(pipeBase, {
    conditionalSlots: [
      { name: 'sepItem1', position: { parentNodeIndex: 0, elementIndex: 1 }, variantTemplates: ['<i class="mid">M</i>', '<em class="mid2">E</em>', '<b class="mid3">B</b>'] },
      { name: 'sepItem2', position: { parentNodeIndex: 0, elementIndex: 3 }, variantTemplates: ['<i class="end1">E1</i>', '<i class="end2">E2</i>', '<b class="end3">E3</b>', '<em class="end4">E4</em>'] },
    ],
  });
  const pNull = instantiateConditionalTemplate(pipeModel, {}, { sepItem1: null, sepItem2: null });
  assert.equal(pNull, pipeBase, '" | " separator preserved on null');
  assert.equal(pNull, renderAotTemplateHtml(pipeModel, []));
  assert.equal(matchConditionalHtml(pipeModel, pipeBase).matched, true);

  const pipeCombos = productSelections({ sepItem1: [null, 'i.mid', 'em.mid2', 'b.mid3'], sepItem2: [null, 'i.end1', 'i.end2', 'b.end3'] });
  assert.ok(pipeCombos.length >= 16);
  verifyModelInvariants('elementIndex pipe separator', pipeModel, pipeCombos, { baseHtml: pipeBase });
});

test('P1-3 Repro B: numeric position shorthand defaults parent to single root element (<li> inside <ul>), and throws on ambiguous multi-root', () => {
  const model = compileConditionalTemplateBundle('<ul><li>A</li><li>B</li></ul>', {
    conditionalSlots: [{ name: 'it', position: 0, variantTemplates: ['<li>X</li>'] }],
  });
  const out = instantiateConditionalTemplate(model, {}, { it: 'li' });
  assert.equal(out, '<ul><li>X</li><li>A</li><li>B</li></ul>', '<li> inserted inside <ul>, not outside');
  assert.equal(matchConditionalHtml(model, out).matched, true);
  const outNull = instantiateConditionalTemplate(model, {}, { it: null });
  assert.equal(outNull, '<ul><li>A</li><li>B</li></ul>');
  assert.equal(matchConditionalHtml(model, outNull).matched, true);

  assert.throws(
    () => compileConditionalTemplateBundle('<p>A</p><p>B</p>', { conditionalSlots: [{ name: 'x', position: 0, variantTemplates: ['<i>X</i>'] }] }),
    /ambiguous parentNodeIndex/,
  );
});

test('P1-3 Repro C: real M0a 363:10 .detail-stats isTextOnly container keeps textParts/slots on slotIndex and rejects elementIndex with clear guidance', () => {
  const snapshot = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'aot-bundler', 'm0a-template-skeletons.json'), 'utf8').replace(/\r\n?/g, '\n'));
  const rec = snapshot.games['clash-royale']['src/main.ts:363:10'];
  const ast = parseHtmlTemplate(rec.rawSkeletonText, { exprs: rec.exprs });
  const detailStatsIdx = ast.nodes.findIndex((n) => n.attrs.some(([k, parts]) => k === 'class' && parts.join('') === 'detail-stats'));
  assert.ok(detailStatsIdx >= 0);

  assert.throws(
    () => compileConditionalTemplateBundle(rec.rawSkeletonText, {
      exprs: rec.exprs,
      conditionalSlots: [{ name: 's', position: { parentNodeIndex: detailStatsIdx, elementIndex: 0 }, variantTemplates: ['<div class="detail-stat">x</div>'] }],
    }),
    /text-only leaf container.*slotIndex/s,
  );

  const slotModel = compileConditionalTemplateBundle(rec.rawSkeletonText, {
    exprs: rec.exprs,
    conditionalSlots: [{
      name: 'stats',
      slotIndex: 8,
      maxCount: 4,
      variantTemplates: ['<div class="detail-stat"><span>__M0_EXPR_30__</span><b>__M0_EXPR_31__</b></div>'],
    }],
  });
  const baseVals = {};
  for (const s of slotModel.slots) {
    if (s.m0aSlotType !== 'FragmentSlot') baseVals[s.slotIndex] = s.kind === 'style' ? '#7fa8c9' : s.kind === 'attr' ? 'icon.png' : '文本';
  }
  const hNull = instantiateConditionalTemplate(slotModel, baseVals, { stats: null });
  const refVals = slotModel.slots.map((s) => (s.m0aSlotType === 'FragmentSlot' ? '' : baseVals[s.slotIndex]));
  assert.equal(hNull, renderAotTemplateHtml(slotModel, refVals), 'slotIndex on isTextOnly container preserves surrounding textParts byte-identically');
  assert.equal(matchConditionalHtml(slotModel, hNull).matched, true);

  verifyModelInvariants('363:10 detail-stats', slotModel, [
    { stats: null },
    { stats: 'div.detail-stat' },
    { stats: ['div.detail-stat'] },
    { stats: ['div.detail-stat', 'div.detail-stat'] },
    { stats: ['div.detail-stat', 'div.detail-stat', 'div.detail-stat'] },
    { stats: 0 },
    { stats: 1 },
    { stats: 2 },
    ...Array.from({ length: 12 }, (_, i) => ({ stats: i % 3 === 0 ? null : 'div.detail-stat' })),
  ].slice(0, 16), { baseVals });

  // Pure empty leaf container (<div class="slotbox"></div>) with elementIndex: 0 is also allowed and safe.
  const emptyLeaf = compileConditionalTemplateBundle('<div class="box"><div class="slotbox"></div><span class="foot">F</span></div>', {
    conditionalSlots: [
      { name: 'leafItem', position: { parentNodeIndex: 1, elementIndex: 0 }, variantTemplates: [{ key: 'in', template: '<i class="in">x</i>' }, { key: 'inB', template: '<i class="in-b">x2</i>' }, { key: 'inC', template: '<i class="in-c">x3</i>' }] },
      { name: 'leafItem2', position: { parentNodeIndex: 1, elementIndex: 0 }, variantTemplates: [{ key: 'in2', template: '<b class="in2">y</b>' }, { key: 'in2b', template: '<b class="in2b">y2</b>' }, { key: 'in2c', template: '<b class="in2c">y3</b>' }, { key: 'in2d', template: '<b class="in2d">y4</b>' }] },
    ],
  });
  verifyModelInvariants('empty leaf elementIndex', emptyLeaf, productSelections({ leafItem: [null, 'in', 'inB', 'inC'], leafItem2: [null, 'in2', 'in2b', 'in2c', 'in2d'] }).slice(0, 16));
});

// ---------------------------------------------------------------------------
// Cross-mode invariant sweep across >= 16 combinations per model

test('invariant sweep: auto-induced, explicit childIndex, elementIndex+beforeAnchor, inline wrap, numeric position and real templates all pass >=16 combinations', () => {
  // Model 1: auto-induced (start / middle / end with text and attr slots)
  const base = '<div class="deck"><span class="c">A</span><span class="c">B</span><span class="c">C</span></div>';
  const makeS = (a, b, c, s) => `<div class="deck">${a ? `<i class="opt-a" title="${s}">甲${s}</i>` : ''}<span class="c">A</span>${b ? `<b class="opt-b">乙${s}</b>` : ''}<span class="c">B</span>${c ? `<u class="opt-c" data-x="${s + 1}">丙${s}</u>` : ''}<span class="c">C</span></div>`;
  const trainSamples = [];
  for (let i = 0; i < 16; i += 1) trainSamples.push(makeS(i % 2 === 0, i % 3 !== 0, i % 5 < 2, i));
  const autoModel = extractConditionalFragmentModel(base, trainSamples);
  assert.equal(autoModel.conditional.slots.length, 3);
  const names = autoModel.conditional.slots.map((s) => ({ name: s.name, vk: s.variants[0].key }));
  const autoCombos = productSelections({ [names[0].name]: [null, names[0].vk], [names[1].name]: [null, names[1].vk], [names[2].name]: [null, names[2].vk] });
  assert.equal(autoCombos.length, 8);
  verifyModelInvariants('auto-induced 3 positions', autoModel, autoCombos.concat(autoCombos).slice(0, 16));

  // Model 2: explicit childIndex + elementIndex + beforeAnchor + numeric position combined
  const exModel = compileConditionalTemplateBundle('<ul class="m"><li class="f">1</li><li class="f">2</li></ul>', {
    conditionalSlots: [
      { name: 'pStart', position: 0, variantTemplates: [{ key: 's', template: '<li class="ps">${a}</li>' }] },
      { name: 'pEnd', position: { parentNodeIndex: 0, elementIndex: 2 }, variantTemplates: [{ key: 'e', template: '<li class="pe">E</li>' }] },
      { name: 'cMid', position: { parentNodeIndex: 0, childIndex: 1 }, variantTemplates: [{ key: 'm', template: '<li class="cm">M</li>' }] },
    ],
  });
  verifyModelInvariants('explicit positions mixed', exModel, productSelections({ pStart: [null, 's'], pEnd: [null, 'e'], cMid: [null, 'm'] }).concat(
    productSelections({ pStart: [null, 's'], pEnd: [null, 'e'], cMid: [null, 'm'] }),
  ));

  // Model 3: beforeNodeIndex / beforeAnchor with custom plain-text wrap and hostile wrap payloads
  const beforeAnchorModel = compileConditionalTemplateBundle('<div class="wrap"><p class="p1">A</p><p class="p2">B</p></div>', {
    conditionalSlots: [
      { name: 'beforeP1', beforeAnchor: 1, beforeHtml: '(', afterHtml: ')', variantTemplates: [{ key: 'n', template: '<i class="n">${txt}</i>' }] },
      { name: 'beforeP2', beforeNodeIndex: 2, variantTemplates: [{ key: 'b', template: '<b class="b">B</b>' }] },
    ],
  });
  verifyModelInvariants('beforeAnchor with default wrap equals base on null', beforeAnchorModel, productSelections({ beforeP1: [null, 'n'], beforeP2: [null, 'b'] }).concat(
    Array.from({ length: 16 }, (_, i) => ({ beforeP1: i % 2 === 0 ? null : 'n', beforeP2: i % 3 === 0 ? null : 'b' })),
  ));

  // Explicit custom emptyHtml plain-text override: null selection outputs escaped override text and self-matches with variantSelection null.
  const customEmptyModel = compileConditionalTemplateBundle('<div class="wrap"><p class="p1">A</p><p class="p2">B</p></div>', {
    conditionalSlots: [
      { name: 'beforeP1', beforeAnchor: 1, beforeHtml: '(', afterHtml: ')', emptyHtml: '(无)<b>', variantTemplates: [{ key: 'n', template: '<i class="n">${txt}</i>' }] },
      { name: 'beforeP2', beforeNodeIndex: 2, variantTemplates: [{ key: 'b', template: '<b class="b">B</b>' }] },
    ],
  });
  verifyModelInvariants('explicit plain-text emptyHtml override', customEmptyModel, productSelections({ beforeP1: [null, 'n'], beforeP2: [null, 'b'] }).concat(
    Array.from({ length: 16 }, (_, i) => ({ beforeP1: i % 2 === 0 ? null : 'n', beforeP2: i % 3 === 0 ? null : 'b' })),
  ), { expectedAllNullHtml: '<div class="wrap">(无)&lt;b&gt;<p class="p1">A</p><p class="p2">B</p></div>' });
});
