// M1057: units, inheritance and consumer-contract checks for text layout options
// mapped by `air-assembly/layout-options.mjs` (`getTextStyle`).
//
// Consumer units verified read-only against js-layout.mjs, render-plan.mjs,
// font-engine.mjs and text-layout.mjs:
//   - js-layout `readStyleSnapshot` puts `LINE_HEIGHT` (px) into `style.lineHeight`
//     and `LETTER_SPACING` (px) into `style.letterSpacing` for `measureTextRun`.
//   - air-runtime `layoutOptionsFor` maps `style.lineHeight` -> `lineHeightPx`
//     (strict px in M514 `layoutText`), `style.letterSpacing` -> `letterSpacing` px.
//   - air-font `font-engine.mjs` `lineHeightPxFromStyle` multiplies a numeric
//     `lineHeight <= 4` by fontSize, so `lineHeight` must NEVER be an unscaled
//     multiplier when a px line-height is intended — it must be px.
//   - air-font `parsePxNumber` treats `letterSpacing` / `wordSpacing` numbers as
//     px (with negatives allowed).
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createStyleRecord, writeStyleF32, STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';

const VP = { width: 1000, height: 800 };

function decls(selector, pairs, order = 0) {
  return {
    selector,
    declarations: pairs.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function setup(html, rules, hookOptions = {}) {
  const doc = buildDocumentFromHtml(html);
  const resolver = new StyleResolver({});
  resolver.setRules(rules);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP, ...hookOptions });
  return { doc, resolver, hooks };
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  } catch (_classError) {
    // Continue into children.
  }
  for (const child of Array.from(node.childNodes || [])) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

function findFirstText(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.nodeType === 3) return node;
  for (const child of Array.from(node.childNodes || [])) {
    const found = findFirstText(child);
    if (found) return found;
  }
  return null;
}

function createStubFontEngine() {
  const shaper = {
    openFace() {
      return { faceId: 1 };
    },
    getAdvance(face, codePoint) {
      const size = Number(face && face.sizePx) > 0 ? Number(face.sizePx) : 20;
      return (codePoint === 32 ? 0.25 : 0.6) * size;
    },
    getKern() {
      return 0;
    },
    getMetrics(face) {
      const size = Number(face && face.sizePx) > 0 ? Number(face.sizePx) : 20;
      return { unitsPerEm: 1000, ascent: size * 0.8, descent: size * 0.2, lineGap: 0 };
    },
  };
  return createAssemblyFontEngine({
    shaper,
    fontFamily: 'TestSans',
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    defaultFontSizePx: 20,
  });
}

test('M1057 % letter-spacing resolves against own font-size (CSS Text 3), never viewport width or slot fallback', () => {
  // VP width is 1000px: if % were resolved against viewport (the resolver slot's
  // resolvePxValue behavior for %), 50% would become 500px instead of 0.5 * fontSize.
  const { doc, hooks } = setup(
    '<div class="a">x</div><div class="b">y</div>',
    [
      decls('.a', [['font-size', '16px'], ['letter-spacing', '50%']], 0),
      decls('.b', [['font-size', '32px'], ['letter-spacing', '50%']], 1),
    ],
  );
  const a = hooks.getTextStyle(findByClass(doc.documentElement, 'a'), VP);
  const b = hooks.getTextStyle(findByClass(doc.documentElement, 'b'), VP);
  assert.equal(a.letterSpacing, 8, '50% of own 16px font-size = 8px (never 500px from viewport or 0)');
  assert.equal(b.letterSpacing, 16, '50% of own 32px font-size = 16px');
  assert.notEqual(a.letterSpacing, b.letterSpacing);
});

test('M1057 percentage letter-spacing base follows CSS inheritance: own font-size for own declaration, parent font-size base for inherited', () => {
  const { doc, hooks } = setup(
    '<div class="parent"><span class="childPlain">a</span><span class="childOwnPct">b</span><span class="childZero">c</span></div>',
    [
      decls('.parent', [['font-size', '20px'], ['letter-spacing', '10%']], 0),
      decls('.childPlain', [['font-size', '40px']], 1),
      decls('.childOwnPct', [['font-size', '40px'], ['letter-spacing', '25%']], 2),
      decls('.childZero', [['font-size', '40px'], ['letter-spacing', '0']], 3),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'parent'), VP).letterSpacing, 2, 'parent 10% of own 20px = 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'childPlain'), VP).letterSpacing, 2, 'inherited letter-spacing length inherits the parent computed px (2px), not re-evaluated as 10% of 40px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'childOwnPct'), VP).letterSpacing, 10, 'own 25% at 40px = 10px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'childZero'), VP).letterSpacing, 0, 'own 0 overrides inherited spacing');
});

test('M1057 inherited letter-spacing em is not re-scaled by child font-size, while own em uses child font-size', () => {
  const { doc, hooks } = setup(
    '<div class="p"><span class="inh">a</span><span class="own">b</span><span class="neg">c</span></div>',
    [
      decls('.p', [['font-size', '20px'], ['letter-spacing', '0.1em']], 0),
      decls('.inh', [['font-size', '40px']], 1),
      decls('.own', [['font-size', '40px'], ['letter-spacing', '0.1em']], 2),
      decls('.neg', [['font-size', '24px'], ['letter-spacing', '-0.05em']], 3),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'p'), VP).letterSpacing, 2, '0.1em of 20px = 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'inh'), VP).letterSpacing, 2, 'inherited computed px stays 2px (CSS computed-value inheritance)');
  assert.equal(hooks.getTextStyle(findByClass(root, 'own'), VP).letterSpacing, 4, 'own 0.1em at 40px = 4px');
  const negLs = hooks.getTextStyle(findByClass(root, 'neg'), VP).letterSpacing;
  assert.ok(negLs < 0 && Math.abs(negLs + 1.2) < 1e-9, `negative -0.05em * 24px = -1.2px preserved, never clamped to 0, got ${negLs}`);
});

test('M1057 inline style letter-spacing / line-height / word-spacing overrides rules and converts against own font-size', () => {
  const { doc, hooks } = setup(
    '<div class="t" style="font-size: 25px; letter-spacing: 0.2em; word-spacing: 0.4em; line-height: 1.2 !important;">x</div>',
    [decls('.t', [['font-size', '10px'], ['letter-spacing', '9px'], ['line-height', '99px']], 0)],
  );
  const style = hooks.getTextStyle(findByClass(doc.documentElement, 't'), VP);
  assert.equal(style.fontSize, 25);
  assert.equal(style.letterSpacing, 5, 'inline 0.2em * 25px = 5px (beats rule 9px)');
  assert.equal(style.wordSpacing, 10, 'inline 0.4em * 25px = 10px');
  assert.equal(style.lineHeight, 30, 'inline 1.2 * 25px = 30px (beats rule 99px)');
  assert.equal(style.lineHeightPx, 30);
});

test('M1057 line-height unitless multipliers (including >4 and <0.25), px lengths and percentages map to exact px', () => {
  const { doc, hooks } = setup(
    '<div class="u15">a</div><div class="u5">b</div><div class="u02">c</div><div class="px">d</div><div class="pct">e</div><div class="rem">f</div>',
    [
      decls('.u15', [['font-size', '16px'], ['line-height', '1.5']], 0),
      decls('.u5', [['font-size', '16px'], ['line-height', '5']], 1),
      decls('.u02', [['font-size', '16px'], ['line-height', '0.2']], 2),
      decls('.px', [['font-size', '16px'], ['line-height', '18px']], 3),
      decls('.pct', [['font-size', '16px'], ['line-height', '150%']], 4),
      decls('.rem', [['font-size', '16px'], ['line-height', '2rem']], 5),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'u15'), VP).lineHeight, 24, '1.5 * 16 = 24px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'u5'), VP).lineHeight, 80, 'unitless 5 is 5 * 16 = 80px (CSS has no 4x multiplier cap)');
  assert.equal(hooks.getTextStyle(findByClass(root, 'u02'), VP).lineHeight, 3.2, 'unitless 0.2 is 3.2px, never 0.2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'px'), VP).lineHeight, 18, '"18px" stays 18px, never 18 * 16');
  assert.equal(hooks.getTextStyle(findByClass(root, 'pct'), VP).lineHeight, 24, '150% of own 16px = 24px');
  const rootFs = hooks.getRootFontSize(root, VP);
  const remExpected = 2 * (Number.isFinite(rootFs) && rootFs > 0 ? rootFs : 16);
  assert.equal(hooks.getTextStyle(findByClass(root, 'rem'), VP).lineHeight, remExpected, 'rem resolves against root font-size');
});

test('M1057 inherited unitless line-height multiplier applies to child font-size; inherited px line-height stays fixed px', () => {
  const { doc, hooks } = setup(
    '<div class="u"><span class="uc">a</span></div><div class="p"><span class="pc">b</span></div>',
    [
      decls('.u', [['font-size', '20px'], ['line-height', '1.5']], 0),
      decls('.uc', [['font-size', '40px']], 1),
      decls('.p', [['font-size', '20px'], ['line-height', '30px']], 2),
      decls('.pc', [['font-size', '40px']], 3),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'uc'), VP).lineHeight, 60, 'inherited unitless 1.5 * child 40px = 60px (matches resolver slot)');
  assert.equal(hooks.getTextStyle(findByClass(root, 'pc'), VP).lineHeight, 30, 'inherited 30px line-height stays 30px, never 30 * 40');
});

test('M1057 font shorthand expands line-height / font-weight / font-style correctly per own font-size', () => {
  const { doc, hooks } = setup(
    '<div class="sh">x</div>',
    [decls('.sh', [['font', 'italic 700 20px/1.5 "Segoe UI", sans-serif']], 0)],
  );
  const style = hooks.getTextStyle(findByClass(doc.documentElement, 'sh'), VP);
  assert.equal(style.fontSize, 20);
  assert.equal(style.lineHeight, 30, '20px/1.5 in font shorthand -> 30px line-height');
  assert.equal(style.fontWeight, 700);
  assert.equal(style.fontStyle, 'italic');
});

test('M1057 textAlign start/end, white-space break-spaces and word-break/overflow-wrap map with non-NaN defaults', () => {
  const { doc, hooks } = setup(
    '<div class="l">a</div><div class="e">b</div><div class="bs">c</div><div class="wb">d</div>',
    [
      decls('.l', [['text-align', 'left']], 0),
      decls('.e', [['text-align', 'end']], 1),
      decls('.bs', [['white-space', 'break-spaces']], 2),
      decls('.wb', [['word-break', 'keep-all'], ['overflow-wrap', 'break-word']], 3),
    ],
  );
  const root = doc.documentElement;
  const l = hooks.getTextStyle(findByClass(root, 'l'), VP);
  const e = hooks.getTextStyle(findByClass(root, 'e'), VP);
  const bs = hooks.getTextStyle(findByClass(root, 'bs'), VP);
  const wb = hooks.getTextStyle(findByClass(root, 'wb'), VP);
  assert.equal(l.textAlign, 'left');
  assert.equal(e.textAlign, 'end');
  assert.equal(bs.whiteSpace, 'break-spaces', 'break-spaces survives via entry/extras even though u32 slot cannot encode it');
  assert.equal(wb.wordBreak, 'keep-all');
  assert.equal(wb.overflowWrap, 'break-word');
  for (const s of [l, e, bs, wb]) {
    for (const [k, v] of Object.entries(s)) {
      assert.notEqual(v, undefined, `${k} defined`);
      if (typeof v === 'number') assert.ok(Number.isFinite(v), `${k} finite`);
    }
  }
});

test('M1057 inherited fontStyle reaches text nodes through ancestor box-extras', () => {
  const { doc, hooks } = setup(
    '<div class="it">hello</div>',
    [decls('.it', [['font-style', 'italic']], 0)],
  );
  const div = findByClass(doc.documentElement, 'it');
  const textNode = findFirstText(div);
  assert.ok(textNode, 'text node exists');
  assert.equal(hooks.getTextStyle(div, VP).fontStyle, 'italic');
  assert.equal(hooks.getTextStyle(textNode, VP).fontStyle, 'italic', 'text node inherits italic from parent element');
});

test('M1057 text nodes mirror their parent element computed text options', () => {
  const { doc, hooks } = setup(
    '<div class="t">abc</div>',
    [decls('.t', [['font-size', '24px'], ['letter-spacing', '50%'], ['line-height', '1.5'], ['text-align', 'right']], 0)],
  );
  const div = findByClass(doc.documentElement, 't');
  const textNode = findFirstText(div);
  const divStyle = hooks.getTextStyle(div, VP);
  const textStyle = hooks.getTextStyle(textNode, VP);
  assert.equal(divStyle.letterSpacing, 12, '50% of 24px own font-size = 12px (not viewport 1000 * 50%)');
  assert.equal(textStyle.letterSpacing, divStyle.letterSpacing, 'text node letterSpacing matches parent element');
  assert.equal(textStyle.lineHeight, divStyle.lineHeight);
  assert.equal(textStyle.textAlign, divStyle.textAlign);
});

test('M1057 consumer contract: mapped options fed to real air-font layoutText / measureText produce exact px geometry', () => {
  const engine = createStubFontEngine();
  try {
    const { doc, hooks } = setup(
      '<div class="s1">a b</div><div class="s2">a b</div><div class="z">a b</div><div class="tight">ab</div>',
      [
        decls('.s1', [['font-size', '20px'], ['letter-spacing', '0.14em'], ['word-spacing', '2px'], ['line-height', '1.5'], ['white-space', 'nowrap']], 0),
        decls('.s2', [['font-size', '24px'], ['letter-spacing', '0.14em'], ['word-spacing', '2px'], ['line-height', '1.5'], ['white-space', 'nowrap']], 1),
        decls('.z', [['font-size', '20px'], ['letter-spacing', '0'], ['word-spacing', '0'], ['line-height', '0'], ['white-space', 'nowrap']], 2),
        decls('.tight', [['font-size', '20px'], ['letter-spacing', '-1px'], ['line-height', '20px'], ['white-space', 'nowrap']], 3),
      ],
    );
    const root = doc.documentElement;
    const st1 = hooks.getTextStyle(findByClass(root, 's1'), VP);
    const st2 = hooks.getTextStyle(findByClass(root, 's2'), VP);
    const stZero = hooks.getTextStyle(findByClass(root, 'z'), VP);
    const stTight = hooks.getTextStyle(findByClass(root, 'tight'), VP);

    const optsFor = (st) => ({
      text: 'a b',
      font: { family: 'TestSans', sizePx: st.fontSize },
      letterSpacing: st.letterSpacing,
      wordSpacing: st.wordSpacing,
      lineHeight: st.lineHeight,
      whiteSpace: st.whiteSpace,
    });
    const r1 = engine.layoutText(optsFor(st1));
    const r2 = engine.layoutText(optsFor(st2));
    assert.ok(Math.abs(st1.letterSpacing - 2.8) < 1e-9, `0.14em * 20px = 2.8px, got ${st1.letterSpacing}`);
    assert.ok(Math.abs(st2.letterSpacing - 3.36) < 1e-9, `0.14em * 24px = 3.36px, got ${st2.letterSpacing}`);
    assert.equal(r1.rect.height, 30, 'line-height 1.5 * 20px = 30px line box');
    assert.equal(r2.rect.height, 36, 'line-height 1.5 * 24px = 36px line box');
    // air-font buildItems sets `spacingAfter` on every visible item (including
    // the last glyph of a line), so each of the 3 glyphs in 'a b' adds
    // letterSpacing once and the single space adds wordSpacing once.
    const expectedW1 = 0.6 * 20 + (0.25 * 20 + 2) + 0.6 * 20 + 3 * st1.letterSpacing;
    assert.ok(Math.abs(r1.width - expectedW1) < 1e-6, `expected width ${expectedW1}, got ${r1.width}`);

    assert.equal(stZero.lineHeight, 0, 'adapter emits literal 0, never || fallback to 24px');
    assert.equal(stZero.letterSpacing, 0);
    assert.equal(stZero.wordSpacing, 0);
    const laidZero = engine.layoutText({
      text: 'a b',
      font: { family: 'TestSans', sizePx: stZero.fontSize },
      lineHeightPx: stZero.lineHeightPx,
      letterSpacing: stZero.letterSpacing,
      wordSpacing: stZero.wordSpacing,
      whiteSpace: stZero.whiteSpace,
    });
    assert.equal(laidZero.rect.height, 0, 'layoutText with lineHeightPx=0 produces 0px line box (0 never treated as missing)');
    const mZeroBase = engine.measureText('a b', { fontSize: 20, lineHeight: 20, letterSpacing: 0, wordSpacing: 0, whiteSpace: 'nowrap' }).width;
    const mZeroExplicit = engine.measureText('a b', { fontSize: 20, lineHeight: 20, letterSpacing: stZero.letterSpacing, wordSpacing: stZero.wordSpacing, whiteSpace: stZero.whiteSpace }).width;
    assert.equal(mZeroExplicit, mZeroBase, 'explicit letterSpacing 0 / wordSpacing 0 add zero extra spacing in measureText');
    assert.equal(mZeroExplicit, 29, 'explicit 0 letter/word spacing adds 0px to natural advance (12 + 5 + 12 = 29)');

    const mTight = engine.measureText('ab', {
      fontSize: stTight.fontSize,
      lineHeight: stTight.lineHeight,
      letterSpacing: stTight.letterSpacing,
      whiteSpace: stTight.whiteSpace,
    });
    assert.equal(stTight.letterSpacing, -1);
    assert.ok(Math.abs(mTight.width - 22) < 1e-6, `negative letter-spacing tightens 'ab' by 2x1px to 22px, got ${mTight.width}`);
  } finally {
    engine.dispose?.();
  }
});

test('M1057 0..4px computed line-height is not multiplied a second time by consumers', () => {
  const engine = createStubFontEngine();
  try {
    const { doc, hooks } = setup(
      '<div class="tiny">x</div>',
      [decls('.tiny', [['font-size', '20px'], ['line-height', '0.15']], 0)],
    );
    const st = hooks.getTextStyle(findByClass(doc.documentElement, 'tiny'), VP);
    assert.equal(st.lineHeight, 3, '0.15 * 20px = 3px');
    assert.equal(st.lineHeightPx, 3);
    // js-layout / air-runtime read `lineHeight` as px; font-engine's
    // lineHeightPxFromStyle would multiply a numeric lineHeight <= 4 by fontSize
    // when lineHeightPx is absent — feeding `lineHeightPx` (strict px in M514)
    // avoids double multiplication.
    const laid = engine.layoutText({
      text: 'x',
      font: { family: 'TestSans', sizePx: st.fontSize },
      lineHeightPx: st.lineHeightPx,
      lineHeight: st.lineHeight,
      whiteSpace: 'nowrap',
    });
    assert.equal(laid.rect.height, 3, 'strict px lineHeightPx yields 3px line box (never 3 * 20 = 60px)');
  } finally {
    engine.dispose?.();
  }
});

test('M1057 small/critical line-height fields on slot-only records never become NaN and respect explicit 0', () => {
  const record = createStyleRecord();
  writeStyleF32(record, STYLE_U32.FONT_SIZE, 24);
  writeStyleF32(record, STYLE_U32.LINE_HEIGHT, 0);
  writeStyleF32(record, STYLE_U32.LETTER_SPACING, 0);
  const hooks = createResolverLayoutHooks({ resolveNode: () => record }, { viewport: VP });
  const style = hooks.getTextStyle({ nodeType: 1, tagName: 'DIV' }, VP);
  assert.equal(style.letterSpacing, 0);
  assert.equal(style.lineHeight, 0);
  assert.equal(style.lineHeightPx, 0);
});

test('M1057 own letter-spacing calc()/rem/var() fall back safely to folded px slot or root base without NaN', () => {
  const { doc, hooks } = setup(
    '<div class="calc">a</div><div class="rem">b</div>',
    [
      decls('.calc', [['font-size', '20px'], ['letter-spacing', 'calc(0.1em + 2px)']], 0),
      decls('.rem', [['font-size', '30px'], ['letter-spacing', '0.5rem']], 1),
    ],
  );
  const root = doc.documentElement;
  const calc = hooks.getTextStyle(findByClass(root, 'calc'), VP);
  assert.ok(Number.isFinite(calc.letterSpacing), 'calc() letter-spacing never yields NaN');
  const rem = hooks.getTextStyle(findByClass(root, 'rem'), VP);
  const rootFs = hooks.getRootFontSize(root, VP);
  const base = Number.isFinite(rootFs) && rootFs > 0 ? rootFs : 16;
  assert.ok(Math.abs(rem.letterSpacing - 0.5 * base) < 1e-6, `0.5rem = ${0.5 * base}px, got ${rem.letterSpacing}`);
});

test('M1057 accessor returning partial fields or lineHeightPx-only is respected without double conversion', () => {
  const record = createStyleRecord();
  writeStyleF32(record, STYLE_U32.FONT_SIZE, 20);
  writeStyleF32(record, STYLE_U32.LETTER_SPACING, 7);
  writeStyleF32(record, STYLE_U32.LINE_HEIGHT, 28);
  const hooks = createResolverLayoutHooks({
    resolveNode: () => record,
    getTextStyle: () => ({ letterSpacing: 0, lineHeightPx: 32 }),
  }, { viewport: VP });
  const style = hooks.getTextStyle({ nodeType: 1 }, VP);
  assert.equal(style.letterSpacing, 0, 'accessor explicit 0 wins over slot 7');
  assert.equal(style.lineHeightPx, 32, 'accessor lineHeightPx preserved');
});

test('M1057 explicit value defaults in layoutOptions/call context take precedence for text fields and hooks', () => {
  const hooks = { getTextStyle: () => ({ letterSpacing: 5 }) };
  const explicit = () => ({ letterSpacing: 99 });
  const ctx = buildLayoutCallContext({ getTextStyle: explicit }, hooks, { getTextStyle: () => ({ letterSpacing: 1 }) }, VP);
  assert.equal(ctx.getTextStyle, explicit);
  const ctx2 = buildLayoutCallContext({}, hooks, { getTextStyle: () => ({ letterSpacing: 2 }) }, VP);
  assert.equal(ctx2.getTextStyle, undefined, 'user layoutOptions hook not overwritten');
});

test('M1057 getTextStyle reflects style/class/rule mutations without stale cached units', () => {
  const { doc, resolver, hooks } = setup(
    '<div class="p"><span class="c">a</span></div>',
    [
      decls('.p', [['font-size', '20px'], ['letter-spacing', '0.1em']], 0),
      decls('.c', [['font-size', '40px']], 1),
    ],
  );
  const c = findByClass(doc.documentElement, 'c');
  assert.equal(hooks.getTextStyle(c, VP).letterSpacing, 2, 'initially inherits 0.1em * 20px = 2px');
  c.style.setProperty('letter-spacing', '0.25em');
  assert.equal(hooks.getTextStyle(c, VP).letterSpacing, 10, 'after inline 0.25em -> 0.25 * 40 = 10px');
  c.style.removeProperty('letter-spacing');
  assert.equal(hooks.getTextStyle(c, VP).letterSpacing, 2, 'after removing inline reverts to inherited 2px');
  resolver.setRules([
    decls('.p', [['font-size', '20px'], ['letter-spacing', '3px']], 0),
    decls('.c', [['font-size', '40px'], ['letter-spacing', '0.5em']], 1),
  ]);
  assert.equal(hooks.getTextStyle(c, VP).letterSpacing, 20, 'after setRules own 0.5em * 40px = 20px (rules cache invalidated)');
  c.setAttribute('class', 'unmatched');
  assert.equal(hooks.getTextStyle(c, VP).letterSpacing, 3, 'after class change loses .c rule and inherits parent 3px');
});

test('M1057 word-spacing length handling: px, em, %, negative, explicit 0, normal(=initial 0) and inherit', () => {
  const { doc, hooks } = setup(
    '<div class="p" style="word-spacing: 4px"><span class="a">a</span><span class="b">b</span><span class="c">c</span><span class="d">d</span><span class="e">e</span><span class="f">f</span></div>',
    [
      decls('.a', [['font-size', '20px'], ['word-spacing', '0.5em']], 0),
      decls('.b', [['font-size', '20px'], ['word-spacing', '25%']], 1),
      decls('.c', [['font-size', '20px'], ['word-spacing', '-2px']], 2),
      decls('.d', [['font-size', '20px'], ['word-spacing', '0']], 3),
      decls('.e', [['font-size', '20px'], ['word-spacing', 'normal']], 4),
      decls('.f', [['font-size', '20px'], ['word-spacing', 'inherit']], 5),
    ],
  );
  const root = doc.documentElement;
  const ws = (cls) => hooks.getTextStyle(findByClass(root, cls), VP).wordSpacing;
  assert.equal(ws('a'), 10, '0.5em * 20px = 10px');
  assert.equal(ws('b'), 5, '25% * 20px = 5px (font-size base, not viewport)');
  assert.equal(ws('c'), -2, 'negative word-spacing preserved');
  assert.equal(ws('d'), 0, 'explicit 0 word-spacing stays 0');
  assert.equal(ws('e'), 0, 'word-spacing: normal is the initial value → computed 0 (CSS Text 3, inherited-prop reset; never the parent 4px via the || bug)');
  assert.equal(ws('f'), 4, 'explicit word-spacing: inherit reads parent computed word-spacing');
});

test('M1057 hostile getters, Symbol values, Proxy traps and throwing records never throw or emit NaN', () => {
  const throwingProxy = new Proxy({}, {
    get() {
      throw new Error('hostile get');
    },
  });
  const symbolValues = {
    letterSpacing: Symbol('bad'),
    lineHeight: Symbol('bad'),
    wordSpacing: Symbol('bad'),
    textAlign: { toString() { throw new Error('no'); } },
    fontWeight: NaN,
  };
  const hostileResolvers = [
    { getTextStyle: () => throwingProxy },
    { getTextStyle: () => symbolValues },
    { getTextStyle: () => symbolValues, resolveNode: () => recordWithValues(24, 30, 3) },
    {
      _lookupSideEntry: () => ({
        effective: new Proxy(new Map(), {
          get() {
            throw new Error('map trap');
          },
        }),
      }),
    },
    {
      _lookupSideEntry: () => {
        throw new Error('lookup boom');
      },
      getBoxExtras: () => {
        throw new Error('extras boom');
      },
      resolveNode: () => {
        throw new Error('resolve boom');
      },
      getTextStyle: () => {
        throw new Error('accessor boom');
      },
    },
  ];
  for (const r of hostileResolvers) {
    const hooks = createResolverLayoutHooks(r, { viewport: VP });
    if (typeof hooks.getTextStyle !== 'function') continue;
    const out = hooks.getTextStyle({ nodeType: 1, tagName: 'DIV' }, VP);
    if (out !== undefined) {
      for (const [k, v] of Object.entries(out)) {
        assert.notEqual(v, undefined, `${k} must never be undefined in output`);
        if (typeof v === 'number') assert.ok(Number.isFinite(v), `${k} must never be NaN/Infinity`);
        assert.equal(typeof v === 'symbol', false, `${k} must never be a Symbol`);
      }
    }
  }
  const slotBacked = createResolverLayoutHooks(hostileResolvers[2], { viewport: VP }).getTextStyle({ nodeType: 1 }, VP);
  assert.equal(slotBacked.fontSize, 24, 'valid slot values still surface even when accessor values are Symbols');
  assert.equal(slotBacked.letterSpacing, 3);
  assert.equal(slotBacked.lineHeight, 30);
});

function recordWithValues(fontSize, lineHeight, letterSpacing) {
  const record = createStyleRecord();
  writeStyleF32(record, STYLE_U32.FONT_SIZE, fontSize);
  writeStyleF32(record, STYLE_U32.LINE_HEIGHT, lineHeight);
  writeStyleF32(record, STYLE_U32.LETTER_SPACING, letterSpacing);
  return record;
}
