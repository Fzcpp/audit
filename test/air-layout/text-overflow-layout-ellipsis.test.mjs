// M963: text-overflow ellipsis nowrap consumer wiring in air-layout.
// Covers M945 text-overflow value forms (keyword strings via parseTextOverflow
// and numeric enums TEXT_OVERFLOW_CLIP=0 / TEXT_OVERFLOW_ELLIPSIS=1), style
// snapshot `textOverflow` / side fields / style fields / getTextOverflow hook,
// nowrap single-line truncation to longest fitting grapheme-cluster prefix +
// U+2026 inside clipping content width (never overflow: visible), fit check
// without ellipsis, clip behavior without U+2026, fruit-ninja `.mode-copy small`
// narrow-track layout, and hostile/zero/NaN/Infinity fail-safe behavior.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { el, text, layout, makeStyle } from './helpers.mjs';
import { LAYOUT_SPEC, layoutTree } from '../../src/air-layout/js-layout.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import {
  TEXT_OVERFLOW_CLIP,
  TEXT_OVERFLOW_ELLIPSIS,
  parseTextOverflow,
  textOverflowToEnum,
} from '../../src/air-style/values.mjs';
import { STYLE_U32, writeStyleF32, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { buildLayoutCallContext, createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WS_NAMES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
const ELLIPSIS = '…';

// Real air-font text layout measurer (pure JS, real line breaking / whitespace
// normalization / grapheme clustering) with deterministic glyph advances:
// CJK/full-width and U+2026 advance = fontSize, space = 0.28em, lowercase
// 0.5em, uppercase 0.62em, digits 0.55em (M1437 — the pre-existing 0.3em
// space / flat 0.5em ASCII was unified to the shared realistic advances).
function makeRealMeasurer() {
  const calls = [];
  const fn = (input) => {
    calls.push({ text: input.text, maxWidth: input.maxWidth });
    const style = input.style || {};
    const sizePx = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 10;
    const lineHeightPx = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : 14;
    const r = layoutText({
      text: input.text,
      font: { sizePx },
      letterSpacing: style.letterSpacing || 0,
      lineHeightPx,
      whiteSpace: typeof style.whiteSpace === 'string' ? style.whiteSpace : (WS_NAMES[style.whiteSpace] || 'normal'),
      ...(Number.isFinite(input.maxWidth) ? { maxWidth: input.maxWidth } : {}),
      metricsProvider: {
        getAdvance: (face, cp) => {
          if (cp === 0x2026 || cp >= 0x2e80) return face.sizePx;
          if (cp === 0x20) return face.sizePx * 0.28;
          if (cp >= 0x41 && cp <= 0x5a) return face.sizePx * 0.62;
          if (cp >= 0x30 && cp <= 0x39) return face.sizePx * 0.55;
          return face.sizePx * 0.5;
        },
        getMetrics: () => ({ ascentPx: sizePx * 0.9, descentPx: sizePx * 0.2, lineGapPx: 0 }),
        getKern: () => 0,
      },
    });
    return {
      width: r.rect.width,
      height: r.rect.height,
      lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
      visualText: r.visualText,
    };
  };
  fn.calls = calls;
  fn.measureOnly = (str, styleSpec = {}) => fn({
    text: str,
    style: {
      fontSize: styleSpec.fontSize || 10,
      lineHeight: styleSpec.lineHeight || 14,
      letterSpacing: styleSpec.letterSpacing || 0,
      whiteSpace: styleSpec.whiteSpace !== undefined ? styleSpec.whiteSpace : 'nowrap',
    },
  }).width;
  return fn;
}

// M1437: deterministic real layoutText measurer (space 0.28em, lowercase
// 0.5em, uppercase 0.62em, digits 0.55em, CJK/full-width 1em, … 1em).
// Replaces the uniform fixed-width fake; the fractional-advance case keeps
// its own 7.3/11.1 mock below for exact-prefix arithmetic. Pure arithmetic
// advances — identical numbers on Windows and CI.
function fixedMeasurer(charWidth = 7.3, lineHeight = 18, ellipsisWidth = 11.1) {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    const t = input.text || '';
    let w = 0;
    for (const ch of t) w += ch === ELLIPSIS ? ellipsisWidth : charWidth;
    return { width: w, height: lineHeight, lines: [{ x: 0, y: 0, w, h: lineHeight }] };
  };
  fn.calls = calls;
  fn.widthOf = (t) => {
    let w = 0;
    for (const ch of t) w += ch === ELLIPSIS ? ellipsisWidth : charWidth;
    return w;
  };
  return fn;
}
function runLen(s, sizePx = 16) {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp === 0x2026 || cp >= 0x2e80) w += sizePx;
    else if (cp === 0x20) w += sizePx * 0.28;
    else if (cp >= 0x41 && cp <= 0x5a) w += sizePx * 0.62;
    else if (cp >= 0x30 && cp <= 0x39) w += sizePx * 0.55;
    else w += sizePx * 0.5;
  }
  return w;
}

function attachText(parent, str, styleSpec = { whiteSpace: 'nowrap' }) {
  const t = text(str, styleSpec);
  parent.children.push(t);
  t.parentNode = parent;
  return t;
}

function loneSurrogateRe() {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
}

// ---------------------------------------------------------------------------
// (a) nowrap + overflow hidden + text-overflow ellipsis: one line <= width, ends with …
// ---------------------------------------------------------------------------

test('M963 (a): 200px box nowrap/hidden/ellipsis produces one line <= content width ending in U+2026 (mock measure)', () => {
  const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' });
  const t = attachText(root, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  root.record.textOverflow = 'ellipsis';
  t.record.textOverflow = undefined;
  const m = fixedMeasurer(10, 20, 10);
  const res = layout(root, { measureTextRun: m });
  const box = res.nodes.get(t);
  assert.ok(box, 'text layout box exists');
  assert.equal(box.lines.length, 1, 'exactly one line');
  assert.equal(box.h, 20, 'one line height');
  assert.ok(box.w <= 200 + 1e-9, `box width ${box.w} <= content width 200`);
  assert.ok(box.contentW <= 200 + 1e-9, `contentW ${box.contentW} <= 200`);
  assert.ok(box.lines[0].w <= 200 + 1e-9, `line frame width ${box.lines[0].w} <= 200`);
  assert.equal(box.ellipsis, true);
  assert.equal(typeof box.ellipsisText, 'string');
  assert.ok(box.ellipsisText.endsWith(ELLIPSIS), `ellipsisText ${box.ellipsisText} ends with U+2026`);
  assert.equal(box.lines[0].text, box.ellipsisText, 'layout line record exposes rendered line text');
  assert.ok(box.lines[0].text.endsWith(ELLIPSIS));
  assert.ok(box.ellipsisText.length < t.text.length, 'text was shortened');
  // Exact longest fitting prefix: 19 chars + U+2026 = 20*10 = 200 <= 200; 20 chars + U+2026 = 210 > 200.
  assert.equal(box.ellipsisText, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345678'.slice(0, 19) + ELLIPSIS);
  // The exact rendered string was measured through measureTextRun (not synthesized blind).
  assert.ok(m.calls.some((c) => c.text === box.ellipsisText), 'measureTextRun measured the truncated string');
  assert.ok(m.widthOf(box.ellipsisText) <= 200 + 1e-3);
  // Original DOM text node is never mutated.
  assert.equal(t.text, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
});

test('M963 (a): 200px box with real air-font layoutText measurer shortens long text to one ellipsized line', () => {
  const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14 }, [], { style: { textOverflow: 'ellipsis' } });
  const t = attachText(root, '水果忍者 · 经典模式不限时挑战，三条生命切水果得高分，长副标题需要省略号收尾', { whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14 });
  const m = makeRealMeasurer();
  const res = layout(root, { measureTextRun: m });
  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 1);
  assert.equal(box.h, 14);
  assert.ok(box.w <= 200 + 1e-9);
  assert.ok(box.lines[0].w <= 200 + 1e-9);
  assert.equal(box.ellipsis, true);
  assert.ok(box.ellipsisText.endsWith(ELLIPSIS));
  assert.ok(box.lines[0].text.endsWith(ELLIPSIS));
  const measuredTruncated = m.measureOnly(box.ellipsisText, { fontSize: 10, lineHeight: 14 });
  assert.ok(measuredTruncated <= 200 + 1e-3, `measured truncated width ${measuredTruncated} fits 200`);
  const fullW = m.measureOnly(t.text, { fontSize: 10, lineHeight: 14 });
  assert.ok(fullW > 200, `full text width ${fullW} genuinely overflows 200`);
  assert.ok(measuredTruncated > 0);
});

test('M963 (a): text node without own StyleRecord uses item.S nowrap snapshot for truncation', () => {
  const t = { type: 'text', text: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123' };
  const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap' }, [t]);
  t.parentNode = root;
  // Declaration only on parent node.style textOverflow numeric enum (M945 constant).
  root.style = { textOverflow: TEXT_OVERFLOW_ELLIPSIS };
  const m = fixedMeasurer(10, 20, 10);
  const res = layout(root, {
    measureTextRun: m,
    getStyleRecord: (n) => (n === t ? null : n.record),
  });
  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 1, 'nowrap inherited snapshot never soft-wraps');
  assert.equal(box.ellipsis, true, 'nowrap decided from item.S instead of DEFAULT_RECORD normal');
  assert.ok(box.ellipsisText.endsWith(ELLIPSIS));
  assert.ok(box.w <= 200 + 1e-9);
});

test('M963 (a): fractional advances pick longest fitting prefix with measured width <= content width', () => {
  const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ELLIPSIS !important' } });
  const full = 'M'.repeat(40);
  const t = attachText(root, full, { whiteSpace: 'nowrap' });
  const m = fixedMeasurer(7.3, 18, 11.1);
  const res = layout(root, { measureTextRun: m });
  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 1);
  assert.ok(box.w <= 200 + 1e-9);
  assert.ok(box.ellipsisText.endsWith(ELLIPSIS));
  const w = m.widthOf(box.ellipsisText);
  assert.ok(w <= 200 + 1e-3, `truncated width ${w} <= 200`);
  // Longest: adding one more character from full must overflow.
  const prefix = box.ellipsisText.slice(0, -1);
  const nextCandidate = full.slice(0, prefix.length + 1) + ELLIPSIS;
  assert.ok(m.widthOf(nextCandidate) > 200 + 1e-3, `next longer candidate (${m.widthOf(nextCandidate)}) exceeds budget`);
});

// ---------------------------------------------------------------------------
// Value channels: numeric enums, parser keywords, style snapshot fields, hooks
// ---------------------------------------------------------------------------

test('M963 wiring: M945 numeric enums accepted from hook, options.textOverflow, style field, cssText and record field', () => {
  const channels = [
    { name: 'hook numeric 1', setup: () => ({ opts: { getTextOverflow: () => TEXT_OVERFLOW_ELLIPSIS } }) },
    { name: 'options.textOverflow numeric 1', setup: () => ({ opts: { textOverflow: TEXT_OVERFLOW_ELLIPSIS } }) },
    { name: 'style.textOverflow numeric 1', setup: (t, root) => { root.style = { textOverflow: TEXT_OVERFLOW_ELLIPSIS }; return { opts: {} }; } },
    { name: 'record.textOverflow numeric 1', setup: (t) => { t.record.textOverflow = TEXT_OVERFLOW_ELLIPSIS; return { opts: {} }; } },
    { name: 'record["text-overflow"] numeric 1', setup: (t) => { t.record['text-overflow'] = TEXT_OVERFLOW_ELLIPSIS; return { opts: {} }; } },
    { name: 'cssText declaration', setup: (t) => { t.style = { cssText: 'color: red; text-overflow: ellipsis; white-space: nowrap' }; return { opts: {} }; } },
    { name: 'getPropertyValue numeric 1', setup: (t) => { t.style = { getPropertyValue: (p) => (p === 'text-overflow' ? TEXT_OVERFLOW_ELLIPSIS : '') }; return { opts: {} }; } },
    { name: 'parseTextOverflow keyword from hook', setup: () => ({ opts: { getTextOverflow: () => parseTextOverflow(' Ellipsis ') } }) },
    { name: 'textOverflowToEnum round trip', setup: () => ({ opts: { getTextOverflow: () => textOverflowToEnum(parseTextOverflow('ELLIPSIS')) } }) },
    { name: 'node direct textOverflow field numeric 1', setup: (t) => { t.textOverflow = TEXT_OVERFLOW_ELLIPSIS; return { opts: {} }; } },
  ];
  for (const ch of channels) {
    const root = el({ width: 120, overflow: 'hidden', whiteSpace: 'nowrap' });
    const t = attachText(root, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
    const m = fixedMeasurer(10, 20, 10);
    const { opts } = ch.setup(t, root);
    const res = layout(root, { measureTextRun: m, ...opts });
    const box = res.nodes.get(t);
    assert.equal(box.ellipsis, true, ch.name);
    assert.ok(box.ellipsisText.endsWith(ELLIPSIS), ch.name);
    assert.equal(box.lines.length, 1, ch.name);
    assert.ok(box.w <= 120 + 1e-9, ch.name);
  }
});

test('M963 wiring: style snapshot s.textOverflow (camelCase and kebab-case) is honored and overrides chain', () => {
  // Plain snapshot object passed through custom getStyleRecord? StyleRecord snapshot is
  // produced by readStyleSnapshot; s.textOverflow comes from rec.textOverflow there.
  // Also test explicit snapshot via text node record carrying textOverflow while
  // getTextOverflow hook says clip for the text node (snapshot field wins on that node).
  const root = el({ width: 120, overflow: 'hidden', whiteSpace: 'nowrap' });
  const t = attachText(root, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
  t.record.textOverflow = TEXT_OVERFLOW_ELLIPSIS;
  const m = fixedMeasurer(10, 20, 10);
  const res = layout(root, {
    measureTextRun: m,
    getTextOverflow: () => TEXT_OVERFLOW_CLIP,
  });
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true);
  assert.ok(box.ellipsisText.endsWith(ELLIPSIS));
});

// ---------------------------------------------------------------------------
// (b) Fitting text renders full string without U+2026
// ---------------------------------------------------------------------------

test('M963 (b): short text that fits renders FULL string with NO ellipsis and no U+2026 measure calls', () => {
  for (const m of [fixedMeasurer(10, 20, 10), makeRealMeasurer()]) {
    const str = m.measureOnly ? '3 条命' : 'ABCDEF';
    const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14 });
    root.style = { textOverflow: 'ellipsis' };
    const t = attachText(root, str, { whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14 });
    const res = layout(root, { measureTextRun: m });
    const box = res.nodes.get(t);
    assert.equal(box.ellipsis, undefined);
    assert.equal(box.ellipsisText, undefined);
    assert.equal(box.lines[0].text, undefined);
    assert.equal(box.lines.length, 1);
    assert.ok(box.w < 200);
    assert.ok(!m.calls.some((c) => c.text.includes(ELLIPSIS)), 'measurer never asked for U+2026 when text fits');
    assert.ok(m.calls.some((c) => c.text === str), 'measurer measured the full untruncated string');
  }
});

test('M963 (b): untrimmed width <= availableWidth + 1e-3 epsilon never truncates; just above epsilon does', () => {
  for (const delta of [0, 0.0005, 0.001]) {
    const calls = [];
    const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
    const t = attachText(root, 'ABCDEFGHIJ', { whiteSpace: 'nowrap' });
    const measure = (input) => {
      calls.push(input.text);
      const w = input.text === t.text ? 200 + delta : input.text.length * 10;
      return { width: w, height: 20, lines: [{ x: 0, y: 0, w, h: 20 }] };
    };
    const res = layout(root, { measureTextRun: measure });
    const box = res.nodes.get(t);
    assert.equal(box.ellipsis, undefined, `delta ${delta} within 1e-3 stays untruncated`);
    assert.equal(box.w, 200 + delta);
    assert.ok(!calls.some((c) => c.includes(ELLIPSIS)));
  }
  const root2 = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
  const t2 = attachText(root2, 'ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const r2 = layout(root2, {
    measureTextRun: (input) => {
      if (input.text === 'ABCDEFGHIJ') return { width: 200.5, height: 20 };
      return { width: input.text.length * 10, height: 20 };
    },
  });
  assert.equal(r2.nodes.get(t2).ellipsis, true, 'overflow beyond 1e-3 truncates');
  assert.ok(r2.nodes.get(t2).ellipsisText.endsWith(ELLIPSIS));
});

// ---------------------------------------------------------------------------
// (c) text-overflow: clip / non-nowrap / overflow visible: no ellipsis
// ---------------------------------------------------------------------------

test('M963 (c): text-overflow clip (string, !important, numeric 0) clips without U+2026', () => {
  const variants = [
    (t, root) => { root.style = { textOverflow: 'clip' }; },
    (t, root) => { root.style = { textOverflow: 'CLIP !important' }; },
    (t, root) => { root.style = { textOverflow: TEXT_OVERFLOW_CLIP }; },
    (t, root) => { t.record.textOverflow = TEXT_OVERFLOW_CLIP; },
    (t, root) => { t.record['text-overflow'] = 0; },
  ];
  for (const apply of variants) {
    const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap' });
    const t = attachText(root, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
    apply(t, root);
    const m = fixedMeasurer(10, 20, 10);
    const res = layout(root, { measureTextRun: m });
    const box = res.nodes.get(t);
    assert.equal(box.ellipsis, undefined);
    assert.equal(box.ellipsisText, undefined);
    assert.equal(box.lines[0].text, undefined);
    assert.equal(box.lines.length, 1, 'nowrap stays single line');
    assert.ok(box.w > 200, 'existing clip behavior keeps untruncated line width for host paint');
    assert.ok(Array.isArray(box.clipRect) && box.clipRect[2] === 200, 'clipRect clips content to 200px box');
    assert.ok(m.calls.every((c) => !c.text.includes(ELLIPSIS)), 'clip path never measures/appends U+2026');
  }
});

test('M963 (c): text-overflow clip on child overrides ancestor ellipsis; numeric 0 on parent blocks global default', () => {
  const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
  const small = el({ display: 'block' }, [], { style: { textOverflow: TEXT_OVERFLOW_CLIP } });
  root.children.push(small);
  small.parentNode = root;
  const t = attachText(small, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
  const res = layout(root, { measureTextRun: fixedMeasurer(10, 20, 10) });
  assert.equal(res.nodes.get(t).ellipsis, undefined);

  // Numeric clip=0 via hook must not be mistaken for falsy "no declaration" and fall through to default ellipsis.
  const root2 = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap' });
  const t2 = attachText(root2, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
  const r2 = layout(root2, {
    measureTextRun: fixedMeasurer(10, 20, 10),
    getTextOverflow: () => TEXT_OVERFLOW_CLIP,
    textOverflow: 'ellipsis',
  });
  assert.equal(r2.nodes.get(t2).ellipsis, undefined, 'numeric 0 clip overrides textOverflow default');
});

test('M963 (c): overflow visible never ellipsizes; overflow hidden/clip/scroll/auto do', () => {
  const visibleRoot = el({ width: 200, overflow: 'visible', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
  const tv = attachText(visibleRoot, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
  const rv = layout(visibleRoot, { measureTextRun: fixedMeasurer(10, 20, 10) });
  assert.equal(rv.nodes.get(tv).ellipsis, undefined);
  assert.equal(rv.nodes.get(tv).w, 260);
  assert.ok(!rv.nodes.get(tv).ellipsisText);

  for (const ov of ['hidden', 'clip', 'scroll', 'auto']) {
    const root = el({ width: 200, overflow: ov, whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
    const t = attachText(root, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
    const res = layout(root, { measureTextRun: fixedMeasurer(10, 20, 10) });
    const box = res.nodes.get(t);
    assert.equal(box.ellipsis, true, `overflow: ${ov} clips and ellipsizes`);
    assert.ok(box.ellipsisText.endsWith(ELLIPSIS), ov);
    assert.ok(box.w <= 200 + 1e-9, ov);
    assert.equal(box.lines.length, 1, ov);
  }
});

test('M963 (c): non-nowrap soft-wrap text with text-overflow ellipsis wraps to multiple lines without U+2026', () => {
  const root = el({ width: 60, overflow: 'hidden', whiteSpace: 'normal' }, [], { style: { textOverflow: 'ellipsis' } });
  const t = attachText(root, 'AAAA BBBB CCCC DDDD', { whiteSpace: 'normal' });
  const m = fixedMeasurer(10, 20, 10);
  const res = layout(root, { measureTextRun: m });
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, undefined);
  assert.ok(box.lines.length > 1, 'soft-wrap still wraps to multiple lines');
  assert.ok(m.calls.every((c) => !c.text.includes(ELLIPSIS)));
});

// ---------------------------------------------------------------------------
// (d) fruit-ninja `.mode-copy small` in narrow track never soft-wraps to 2 lines
// ---------------------------------------------------------------------------

test('M963 (d): fruit-ninja-like grid card .mode-copy small 3 条命 · 不限时 stays one ellipsized line in narrow track (harness grid)', () => {
  // CSS from games/fruit-ninja/styles.css:405,462-472:
  // .mode-card { display:grid; grid-template-columns:46px minmax(0,1fr); column-gap:12px; padding:14px 15px; overflow:hidden }
  // .mode-copy { display:flex; flex-direction:column; min-width:0 }
  // .mode-copy small { margin-top:2px; overflow:hidden; font-size:10px; line-height:1.4; white-space:nowrap; text-overflow:ellipsis }
  const smallText = text('3 条命 · 不限时', { whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14 });
  const small = el({
    display: 'block', marginTop: 2, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14,
  }, [smallText]);
  small.style = { textOverflow: 'ellipsis' };
  smallText.parentNode = small;
  const glyph = el({ display: 'block', width: 46, height: 20 });
  const copy = el({ display: 'flex', flexDirection: 'column', minWidth: 0 }, [small]);
  small.parentNode = copy;
  const card = el({ display: 'grid', width: 120, boxSizing: 'border-box', padding: 14, overflow: 'hidden' }, [glyph, copy]);
  copy.parentNode = card;
  glyph.parentNode = card;

  const m = makeRealMeasurer();
  const res = layout(card, {
    measureTextRun: m,
    getGridStyle: (n) => (n === card ? { gridTemplateColumns: '46px minmax(0, 1fr)', columnGap: '12px' } : null),
  });
  const copyBox = res.nodes.get(copy);
  const smallBox = res.nodes.get(small);
  const textBox = res.nodes.get(smallText);
  assert.ok(copyBox && smallBox && textBox);
  // card content width = 120 - 28 = 92; second track = 92 - 46 - 12 = 34px.
  assert.equal(smallBox.contentW, 34, 'narrow minmax(0, 1fr) track width');
  assert.equal(textBox.lines.length, 1, 'subtext never soft-wraps to 2 lines');
  assert.equal(textBox.lines.length === 1 && textBox.h, 14, 'height is exactly one 14px line');
  assert.ok(textBox.w <= smallBox.contentW + 1e-9, `text box width ${textBox.w} <= track content width ${smallBox.contentW}`);
  assert.ok(textBox.lines[0].w <= smallBox.contentW + 1e-9);
  assert.equal(textBox.ellipsis, true);
  assert.ok(textBox.ellipsisText.endsWith(ELLIPSIS), `expected U+2026 in ${textBox.ellipsisText}`);
  assert.equal(textBox.lines[0].text, textBox.ellipsisText);
  assert.ok(m.measureOnly(textBox.ellipsisText) <= 34 + 1e-3, 'rendered text measured width fits narrow track');
  assert.ok(smallBox.h <= 14 + 1e-9, 'small element height does not grow into two lines');
});

test('M963 (d): fruit-ninja-like CSS via real StyleResolver + layout hooks in narrow card stays single-line with U+2026', () => {
  const html = '<div class="mode-card"><div class="mode-glyph"></div><div class="mode-copy"><b>经典</b><small>3 条命 · 不限时</small></div></div>';
  const doc = buildDocumentFromHtml(html);
  const resolver = new StyleResolver({});
  resolver.setRules([
    { selector: '.mode-card', declarations: [{ prop: 'display', value: 'grid' }, { prop: 'width', value: '122px' }, { prop: 'box-sizing', value: 'border-box' }, { prop: 'padding', value: '14px' }, { prop: 'overflow', value: 'hidden' }], media: null, order: 0 },
    { selector: '.mode-glyph', declarations: [{ prop: 'width', value: '46px' }, { prop: 'height', value: '20px' }], media: null, order: 1 },
    { selector: '.mode-copy', declarations: [{ prop: 'display', value: 'flex' }, { prop: 'flex-direction', value: 'column' }, { prop: 'min-width', value: '0' }], media: null, order: 2 },
    { selector: '.mode-copy small', declarations: [{ prop: 'margin-top', value: '2px' }, { prop: 'overflow', value: 'hidden' }, { prop: 'font-size', value: '10px' }, { prop: 'line-height', value: '14px' }, { prop: 'white-space', value: 'nowrap' }, { prop: 'text-overflow', value: 'ellipsis' }], media: null, order: 3 },
  ]);
  const VP = { width: 800, height: 600 };
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const m = makeRealMeasurer();
  const engine = createLayoutEngine({ measureTextRun: m });
  let cardNode = null;
  let smallNode = null;
  let textNode = null;
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (n.tagName === 'DIV' && !cardNode) cardNode = n;
    if (n.tagName === 'SMALL') smallNode = n;
    if (smallNode && n.nodeType === 3 && n.parentNode === smallNode) textNode = n;
    for (const c of n.childNodes || []) walk(c);
  }(doc.documentElement));
  assert.ok(cardNode && smallNode && textNode, 'card, small and its text node exist');
  const ctx = buildLayoutCallContext({
    viewport: VP,
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
    getGridStyle: (node) => (node === cardNode ? { gridTemplateColumns: '46px minmax(0, 1fr)', columnGap: '12px' } : null),
  }, hooks, {}, VP);
  const lay = engine.layoutTree(doc.documentElement, ctx);
  const smallBox = lay.nodes.get(smallNode);
  const textBox = lay.nodes.get(textNode);
  assert.ok(smallBox && textBox);
  // card content = 122 - 28 = 94; second track = 94 - 46 - 12 = 36px.
  assert.ok(smallBox.contentW <= 36 + 1e-6, `narrow track width ${smallBox.contentW} <= 36`);
  assert.equal(textBox.lines.length, 1, 'resolver-driven subtext stays on one line');
  assert.equal(textBox.h, 14, 'single line height');
  assert.equal(textBox.ellipsis, true, 'resolver-driven subtext ellipsizes');
  assert.ok(textBox.ellipsisText.endsWith(ELLIPSIS));
  assert.equal(textBox.lines[0].text, textBox.ellipsisText);
  assert.ok(textBox.w <= smallBox.contentW + 1e-9, `text width ${textBox.w} <= small content width ${smallBox.contentW}`);
  assert.ok(smallBox.contentW < m.measureOnly('3 条命 · 不限时'), 'small track is genuinely narrower than full text');
});

test('M963 (d): narrow block small (3 条命 · 不限时) never soft-wraps and never grows line count', () => {
  const small = el({ display: 'block', width: 40, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14 }, [], { style: { textOverflow: 'ellipsis' } });
  const t = attachText(small, '3 条命 · 不限时', { whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14 });
  const res = layout(small, { measureTextRun: makeRealMeasurer() });
  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 1);
  assert.equal(box.h, 14);
  assert.ok(box.w <= 40 + 1e-9);
  assert.ok(box.ellipsisText.endsWith(ELLIPSIS));
});

// ---------------------------------------------------------------------------
// (e) Hostile / NaN / Infinity / zero maxWidth and hostile getters never throw
// ---------------------------------------------------------------------------

test('M963 (e): zero and negative container widths and NaN/Infinity style widths never throw', () => {
  for (const w of [0, -5, NaN, Infinity, -Infinity]) {
    const rec = makeStyle({ width: 100, overflow: 'hidden', whiteSpace: 'nowrap' });
    writeStyleF32(rec, STYLE_U32.WIDTH_U + 1, w);
    rec.textOverflow = 'ellipsis';
    const t = { type: 'text', text: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', record: makeStyle({ whiteSpace: 'nowrap' }) };
    const root = { tag: 'DIV', children: [t], record: rec };
    t.parentNode = root;
    let res;
    assert.doesNotThrow(() => {
      res = layoutTree(root, {
        getStyleRecord: (n) => n.record || null,
        viewport: { width: 400, height: 300 },
        measureTextRun: (input) => ({ width: String(input.text).length * 10, height: 20 }),
        textOverflow: 1,
      });
    }, `container width ${String(w)} must not throw`);
    const box = res.nodes.get(t);
    assert.ok(box, `box exists for width ${String(w)}`);
    assert.ok(Number.isFinite(box.w) && box.w >= 0, `box width finite for ${String(w)}`);
    assert.ok(Number.isFinite(box.h) && box.h >= 0);
    for (const l of box.lines) {
      assert.ok(Number.isFinite(l.x) && Number.isFinite(l.y) && Number.isFinite(l.w) && Number.isFinite(l.h));
    }
  }
});

test('M963 (e): zero content budget yields single-line fail-safe without throwing', () => {
  const root = el({ width: 0, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
  const t = attachText(root, 'ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const res = layout(root, { measureTextRun: fixedMeasurer(10, 20, 10) });
  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 1);
  assert.ok(Number.isFinite(box.w));
  assert.ok(box.clipRect && box.clipRect[2] === 0, 'zero-width clipRect clips to 0');
});

test('M963 (e): hostile textOverflow inputs (Symbol, NaN, Infinity, throwing getters/proxies, cycles) never throw', () => {
  const cyclic = { value: {} };
  cyclic.value.self = cyclic;
  cyclic.self = cyclic;
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'textOverflow', { get() { throw new Error('boom textOverflow'); } });
  Object.defineProperty(throwingGetter, 'value', { get() { throw new Error('boom value'); } });
  Object.defineProperty(throwingGetter, 'cssText', { get() { throw new Error('boom cssText'); } });
  Object.defineProperty(throwingGetter, 'getPropertyValue', { get() { throw new Error('boom getProp'); } });
  const hostileProxy = new Proxy({}, {
    get() { throw new Error('proxy trap'); },
    has() { throw new Error('proxy has'); },
  });
  const inputs = [
    Symbol('ellipsis'), NaN, Infinity, -Infinity, -1, 2, 0.5, true, false, 1n,
    'banana', 'ellipsis clip', '', '   ', 'x'.repeat(70000), hostileProxy, throwingGetter, cyclic,
    { textOverflow: Symbol('bad'), value: NaN },
  ];
  for (const raw of inputs) {
    const root = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' });
    const t = attachText(root, 'ABCDEFGHIJKLMNOPQRST', { whiteSpace: 'nowrap' });
    let res;
    assert.doesNotThrow(() => {
      res = layout(root, {
        measureTextRun: fixedMeasurer(10, 20, 10),
        getTextOverflow: () => raw,
        textOverflow: raw,
      });
    }, `input ${String(typeof raw)} must not throw`);
    const box = res.nodes.get(t);
    assert.ok(box);
    assert.equal(box.ellipsis, undefined, `invalid textOverflow (${typeof raw}) must not ellipsize`);
  }

  // Hostile node.style proxy on an intermediate element must not prevent a valid hook numeric 1.
  const root = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' });
  const parentStyleHolder = el({ display: 'block', overflow: 'hidden', whiteSpace: 'nowrap' });
  parentStyleHolder.style = hostileProxy;
  root.children.push(parentStyleHolder);
  parentStyleHolder.parentNode = root;
  const t = attachText(parentStyleHolder, 'ABCDEFGHIJKLMNOPQRST', { whiteSpace: 'nowrap' });
  assert.doesNotThrow(() => {
    const res = layout(root, {
      measureTextRun: fixedMeasurer(10, 20, 10),
      getTextOverflow: (n) => (n === t ? 1 : undefined),
    });
    assert.equal(res.nodes.get(t).ellipsis, true);
  });
});

test('M963 (e): hostile parentNode cycles and throwing getTextOverflow hooks never hang or throw', () => {
  const a = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' });
  const b = el({ display: 'block' });
  const t = attachText(a, 'ABCDEFGHIJKLMNOPQRST', { whiteSpace: 'nowrap' });
  a.parentNode = b;
  b.parentNode = a;
  t.parentNode = a;
  assert.doesNotThrow(() => {
    const res = layout(a, {
      measureTextRun: fixedMeasurer(10, 20, 10),
      getTextOverflow: () => { throw new Error('hook exploded'); },
    });
    assert.equal(res.nodes.get(t).ellipsis, undefined);
  });
});

test('M963 (e): measurer returning NaN/Infinity widths or throwing on U+2026 never breaks layout', () => {
  for (const mode of ['nan-width', 'inf-width', 'throw-on-ellipsis', 'null-return']) {
    const root = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
    const t = attachText(root, 'ABCDEFGHIJKLMNOPQRST', { whiteSpace: 'nowrap' });
    const m = (input) => {
      if (mode === 'throw-on-ellipsis' && input.text.includes(ELLIPSIS)) throw new Error('no ellipsis glyph in font');
      if (mode === 'null-return') return null;
      if (mode === 'nan-width') return { width: NaN, height: 20 };
      return { width: Infinity, height: 20 };
    };
    if (mode === 'throw-on-ellipsis') {
      // Initial full text measurement succeeds (does not contain …); only U+2026 probes throw.
      const selective = (input) => (input.text.includes(ELLIPSIS) ? m(input) : { width: input.text.length * 10, height: 20 });
      let res;
      assert.doesNotThrow(() => { res = layout(root, { measureTextRun: selective }); });
      const box = res.nodes.get(t);
      assert.equal(box.ellipsis, undefined, 'fails safe to untruncated when host cannot measure U+2026');
      assert.ok(box.w > 60);
    } else {
      let res;
      assert.doesNotThrow(() => { res = layout(root, { measureTextRun: m }); });
      assert.ok(res.nodes.get(t));
    }
  }
});

test('M963 (e): layoutTree direct root text with hostile textOverflow default never throws', () => {
  const hostileDefault = { get text() { throw new Error('boom'); } };
  assert.doesNotThrow(() => {
    const t = text('hello', { whiteSpace: 'nowrap' });
    layoutTree(t, {
      getStyleRecord: (n) => n.record || null,
      viewport: { width: 100, height: 100 },
      textOverflow: hostileDefault,
    });
  });
});

// ---------------------------------------------------------------------------
// Grapheme cluster & surrogate pair safety
// ---------------------------------------------------------------------------

test('M963 grapheme safety: never cuts inside surrogate pairs, combining clusters, ZWJ emoji or flags', () => {
  const seg = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  const cases = [
    { unit: '🍎', repeat: 30, validPrefix: (p) => /^(?:🍎)*$/u.test(p) && !loneSurrogateRe().test(p) },
    { unit: 'e\u0301', repeat: 40, validPrefix: (p) => /^(?:e\u0301)*$/u.test(p) },
    { unit: '👨‍👩‍👧‍👦', repeat: 20, validPrefix: (p) => p.length > 0 && /^(?:👨‍👩‍👧‍👦)+$/u.test(p) },
    { unit: '🇨🇳', repeat: 20, validPrefix: (p) => p.length > 0 && Array.from(p).length % 2 === 0 && !loneSurrogateRe().test(p) },
    { unit: 'a\u0301🍎e\u0301🇺🇸👨‍👩‍👧‍👦', repeat: 12, validPrefix: (p) => p.length > 0 && !loneSurrogateRe().test(p) },
  ];
  for (const c of cases) {
    const full = c.unit.repeat(c.repeat);
    const origClusters = Array.from(seg.segment(full), (s) => s.segment);
    const root = el({ width: 95, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
    const t = attachText(root, full, { whiteSpace: 'nowrap' });
    const m = (input) => {
      const clusters = Array.from(seg.segment(input.text), (s) => s.segment);
      let w = 0;
      for (const cl of clusters) w += cl === ELLIPSIS ? 15 : 12;
      return { width: w, height: 20, lines: [{ x: 0, y: 0, w, h: 20 }] };
    };
    const res = layout(root, { measureTextRun: m });
    const box = res.nodes.get(t);
    assert.equal(box.lines.length, 1);
    assert.equal(box.ellipsis, true, `ellipsizes for unit ${c.unit}`);
    assert.ok(box.ellipsisText.endsWith(ELLIPSIS));
    assert.equal(loneSurrogateRe().test(box.ellipsisText), false, 'no lone surrogates in ' + box.ellipsisText);
    const prefix = box.ellipsisText.slice(0, -1);
    assert.ok(c.validPrefix(prefix), `prefix is whole grapheme clusters: ${JSON.stringify(prefix)} (unit ${c.unit})`);
    const prefixClusters = Array.from(seg.segment(prefix), (s) => s.segment);
    assert.deepEqual(prefixClusters, origClusters.slice(0, prefixClusters.length), 'prefix equals first K UAX#29 clusters of source');
    assert.ok(prefixClusters.length >= 1, 'at least one whole grapheme cluster survives');
  }
});

// ---------------------------------------------------------------------------
// Letter-spacing: measured via measureRunRaw without double-counting spacing
// ---------------------------------------------------------------------------

test('M963 letter-spacing: folding host measurer is not double-charged or double-subtracted letterSpacing', () => {
  const advance = 10;
  const ls = 3;
  const lineH = 20;
  const measure = (input) => {
    const n = Array.from(input.text).length;
    const lsVal = input.style && Number.isFinite(input.style.letterSpacing) ? input.style.letterSpacing : 0;
    const w = n > 0 ? n * (advance + lsVal) : 0;
    return { width: w, height: lineH, lines: [{ x: 0, y: 0, w, h: lineH }] };
  };
  // 13-unit budget step: each char + ls = 13px; ellipsis also 13px; budget 200 fits 15 units (195px).
  const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap', letterSpacing: ls, fontSize: 10 }, [], { style: { textOverflow: 'ellipsis' } });
  const t = attachText(root, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap', letterSpacing: ls, fontSize: 10, lineHeight: lineH });
  const res = layout(root, { measureTextRun: measure });
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true);
  assert.equal(box.lines.length, 1);
  // 14 chars + 1 ellipsis = 15 units * 13 = 195 <= 200; 15 chars + ellipsis = 16 * 13 = 208 > 200.
  assert.equal(box.ellipsisText, 'ABCDEFGHIJKLMN' + ELLIPSIS);
  assert.equal(measure({ text: box.ellipsisText, style: { letterSpacing: ls } }).width, 195);
  assert.ok(box.w <= 200 + 1e-9);
});

test('M963 letter-spacing: real layoutText measurer truncates without exceeding content width', () => {
  const m = makeRealMeasurer();
  const root = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14, letterSpacing: 1.5 }, [], { style: { textOverflow: 'ellipsis' } });
  const full = '开始斩击经典模式无限连击挑战高分排行榜';
  const t = attachText(root, full, { whiteSpace: 'nowrap', fontSize: 10, lineHeight: 14, letterSpacing: 1.5 });
  const res = layout(root, { measureTextRun: m });
  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 1);
  assert.equal(box.ellipsis, true);
  assert.ok(box.ellipsisText.endsWith(ELLIPSIS));
  const w = m.measureOnly(box.ellipsisText, { fontSize: 10, lineHeight: 14, letterSpacing: 1.5 });
  assert.ok(w <= 200 + 1e-3, `letter-spaced truncated width ${w} <= 200`);
  assert.ok(box.w <= 200 + 1e-9);
});

// ---------------------------------------------------------------------------
// Flex / grid / inline sibling integration + non-mutation of full text cache
// ---------------------------------------------------------------------------

test('M963 flex/grid direct text items ellipsize with numeric enum and clip container', () => {
  const flexRoot = el({ display: 'flex', width: 120, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
  const ft = attachText(flexRoot, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
  const rf = layout(flexRoot, { measureTextRun: fixedMeasurer(10, 20, 10) });
  assert.equal(rf.nodes.get(ft).ellipsis, true);
  assert.equal(rf.nodes.get(ft).lines.length, 1);
  assert.ok(rf.nodes.get(ft).w <= 120 + 1e-9);

  const gridRoot = el({ display: 'grid', width: 120, overflow: 'hidden', whiteSpace: 'nowrap' }, []);
  gridRoot.style = { textOverflow: TEXT_OVERFLOW_ELLIPSIS };
  gridRoot.record.textOverflow = TEXT_OVERFLOW_ELLIPSIS;
  const gt = attachText(gridRoot, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
  const rg = layout(gridRoot, {
    measureTextRun: fixedMeasurer(10, 20, 10),
    getGridStyle: (n) => (n === gridRoot ? { gridTemplateColumns: '120px' } : null),
  });
  assert.equal(rg.nodes.get(gt).ellipsis, true);
  assert.equal(rg.nodes.get(gt).lines.length, 1);
  assert.ok(rg.nodes.get(gt).w <= 120 + 1e-9);
});

test('M963 inline sibling after ellipsized text advances by ellipsized line width without corrupting line count', () => {
  const root = el({ width: 100, overflow: 'hidden', whiteSpace: 'nowrap' }, [], { style: { textOverflow: 'ellipsis' } });
  const t = attachText(root, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', { whiteSpace: 'nowrap' });
  const tail = el({ display: 'inline', width: 10, height: 20 });
  root.children.push(tail);
  tail.parentNode = root;
  const res = layout(root, { measureTextRun: fixedMeasurer(10, 20, 10) });
  const tb = res.nodes.get(t);
  const tailBox = res.nodes.get(tail);
  assert.equal(tb.ellipsis, true);
  assert.equal(tb.lines.length, 1);
  assert.ok(tb.w <= 100 + 1e-9);
  assert.ok(tailBox.x >= tb.x, 'sibling not placed before text box');
});

test('M963 non-ellipsis line records remain plain {x,y,w,h} and LAYOUT_SPEC documents wired text-overflow', () => {
  const root = el({ width: 200 });
  const t = attachText(root, 'plain text', { whiteSpace: 'normal', fontSize: 16, lineHeight: 20 });
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  const box = res.nodes.get(t);
  assert.deepEqual(box.lines, [{ x: 0, y: 0, w: runLen('plain text'), h: 20 }]);
  assert.match(LAYOUT_SPEC.textOverflowVia, /getTextOverflow/);
  assert.match(LAYOUT_SPEC.textOverflowVia, /ellipsis/);
  assert.match(LAYOUT_SPEC.textOverflowVia, /parseTextOverflow|TEXT_OVERFLOW/);
});

test('M963 runtime hygiene: js-layout and its text-overflow/grapheme imports introduce zero node: specifiers', () => {
  const auditRoot = path.resolve(HERE, '../..');
  const queue = [
    path.join(auditRoot, 'src/air-layout/js-layout.mjs'),
    path.join(auditRoot, 'src/air-style/values.mjs'),
    path.join(auditRoot, 'src/air-font/grapheme-break.mjs'),
  ];
  const seen = new Set();
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
    assert.equal(/from\s+['"]node:/.test(src), false, `${path.relative(auditRoot, file)} must not import node:`);
    assert.equal(/['"]node:[a-z]+['"]/.test(src), false, `${path.relative(auditRoot, file)} must not reference node: specifiers`);
    const re = /from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      queue.push(path.resolve(path.dirname(file), m[1]));
    }
  }
  assert.ok(seen.size >= 6, `checked transitive closure (${seen.size} files)`);
});

test('M1437 real metrics: ellipsis prefix uses real CJK/Latin advances, not uniform 10px', () => {
  // Mixed run at 16px in 60px: real advances truncate after far fewer
  // glyphs than the 10px fake would (which fit 5 chars + … in 60px).
  const root = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 16, lineHeight: 20 }, [], { style: { textOverflow: 'ellipsis' } });
  const full = '中文ab中文ab中文ab';
  const t = attachText(root, full, { whiteSpace: 'nowrap', fontSize: 16, lineHeight: 20 });
  const m = makeRealMeasurer();
  const res = layout(root, { measureTextRun: m });
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true);
  assert.ok(box.ellipsisText.endsWith(ELLIPSIS));
  const prefix = box.ellipsisText.slice(0, -1);
  assert.ok(full.startsWith(prefix), 'prefix is a true prefix of the source');
  assert.ok(runLen(box.ellipsisText) <= 60 + 1e-3, `truncated ${runLen(box.ellipsisText)} fits 60`);
  // Longest-prefix: one more source glyph must overflow the budget.
  const next = full[prefix.length];
  assert.ok(next, 'there is a next glyph');
  assert.ok(runLen(prefix + next + ELLIPSIS) > 60 + 1e-3, 'next longer candidate overflows');
  // Genuinely different from the uniform fake: fake fits 5 glyphs + …
  assert.notEqual(Array.from(prefix).length, 5);
  assert.ok(box.w <= 60 + 1e-9);
});
