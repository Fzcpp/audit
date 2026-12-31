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
import { el, text, layout, layoutTree, makeStyle } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import {
  TEXT_OVERFLOW_CLIP,
  TEXT_OVERFLOW_ELLIPSIS,
  parseTextOverflow,
  textOverflowToEnum,
} from '../../src/air-style/values.mjs';
import { STYLE_U32, writeStyleF32, writeStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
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

// ---------------------------------------------------------------------------
// Value channels: numeric enums, parser keywords, style snapshot fields, hooks
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// (b) Fitting text renders full string without U+2026
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// (c) text-overflow: clip / non-nowrap / overflow visible: no ellipsis
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Letter-spacing: measured via measureRunRaw without double-counting spacing
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Flex / grid / inline sibling integration + non-mutation of full text cache
// ---------------------------------------------------------------------------
