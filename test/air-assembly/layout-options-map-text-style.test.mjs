// M1057: computed text-layout options mapping in the assembly adapter
// (`air-assembly/layout-options.mjs` -> `getTextStyle`), verified against
// the consumer units read-only:
//
//   - air-layout `readStyleSnapshot` (js-layout.mjs) reads the
//     LINE_HEIGHT / LETTER_SPACING f32 slots as px and passes them
//     through measureTextRun styles; its `TEXT_ALIGN` / `WHITE_SPACE`
//     u32 enums accept numbers, and its string paths accept
//     left|center|right|end|justify and pre|pre-wrap|break-spaces.
//   - air-font `parsePxNumber` (text-layout.mjs) treats numbers as px,
//     unitless lineHeight numbers in (0, 4) as fontSize multipliers,
//     and 'em' / '%' strings as fontSize-relative; its align/white-space
//     normalizers accept the same keyword sets above.
//   - Because air-font treats numeric lineHeight <= 4 as a multiplier
//     (`lineHeightPxFromStyle`), the adapter emits `lineHeight` and
//     `lineHeightPx` as resolved px numbers. Own declarations are
//     converted against the element's own font-size; inherited values
//     keep their computed CSS meaning (inherited letter-spacing px slots
//     pass through without re-multiplication, inherited unitless
//     line-height keeps its factor against the child's font-size).
//
// Classic option-mapping bugs pinned against regressions: `||`
// defaulting that turns a declared `0` letter-spacing / line-height
// into a fallback, `0.14em` forwarded as 0.14px instead of
// 0.14 * fontSize, unitless line-height multiplied twice (or a px
// length treated as a ratio), and negative letter-spacing clamped
// to 0. Missing/invalid fields must be omitted, never NaN.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createStyleRecord, writeStyleF32, writeStyleU32, STYLE_U32, TEXT_ALIGN, WHITE_SPACE } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';

const VP = { width: 400, height: 300 };

function decls(list, order = 0) {
  return {
    selector: list.selector,
    declarations: list.declarations.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function setup(html, rules) {
  const doc = buildDocumentFromHtml(html);
  const resolver = new StyleResolver({});
  resolver.setRules(rules);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  return { doc, resolver, hooks };
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  } catch (_classError) {
    // Fall through to children.
  }
  for (const child of node.childNodes || []) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

const NODE = { nodeType: 1, tagName: 'DIV' };

function hooksWithEffective(map, extra = {}) {
  return createResolverLayoutHooks({
    _lookupSideEntry: () => ({ effective: map }),
    ...extra,
  }, { viewport: VP });
}

function recordWith({ fontSize, lineHeight, letterSpacing, fontWeight, textAlign, whiteSpace } = {}) {
  const record = createStyleRecord();
  if (fontSize !== undefined) writeStyleF32(record, STYLE_U32.FONT_SIZE, fontSize);
  if (lineHeight !== undefined) writeStyleF32(record, STYLE_U32.LINE_HEIGHT, lineHeight);
  if (letterSpacing !== undefined) writeStyleF32(record, STYLE_U32.LETTER_SPACING, letterSpacing);
  if (fontWeight !== undefined) writeStyleF32(record, STYLE_U32.FONT_WEIGHT, fontWeight);
  if (textAlign !== undefined) writeStyleU32(record, STYLE_U32.TEXT_ALIGN, textAlign);
  if (whiteSpace !== undefined) writeStyleU32(record, STYLE_U32.WHITE_SPACE, whiteSpace);
  return record;
}

function hooksWithRecord(record, extra = {}) {
  return createResolverLayoutHooks({
    resolveNode: () => record,
    ...extra,
  }, { viewport: VP });
}

// ---------------------------------------------------------------------------
// End to end through the real StyleResolver: slot folding is px already
// ---------------------------------------------------------------------------

test('M1057 letter-spacing 0.14em resolves against own font-size: 24px -> 3.36, 12px -> 1.68', () => {
  const { doc, hooks } = setup(
    '<div class="big">x</div><div class="small">y</div>',
    [
      decls({ selector: '.big', declarations: [['font-size', '24px'], ['letter-spacing', '0.14em']] }),
      decls({ selector: '.small', declarations: [['font-size', '12px'], ['letter-spacing', '0.14em']] }, 1),
    ],
  );
  const big = hooks.getTextStyle(findByClass(doc.documentElement, 'big'), VP);
  const small = hooks.getTextStyle(findByClass(doc.documentElement, 'small'), VP);
  assert.equal(typeof hooks.getTextStyle, 'function');
  assert.ok(Math.abs(big.letterSpacing - 3.36) < 1e-4, `24px * 0.14 = 3.36, got ${big.letterSpacing}`);
  assert.ok(Math.abs(small.letterSpacing - 1.68) < 1e-4, `12px * 0.14 = 1.68, got ${small.letterSpacing}`);
  assert.notEqual(big.letterSpacing, small.letterSpacing, 'em results differ per font-size (never a frozen 0.14px)');
  assert.equal(big.fontSize, 24);
  assert.equal(small.fontSize, 12);
});

test('M1057 line-height: unitless 1.5 at 16px -> 24px px (not twice-multiplied, not a raw ratio)', () => {
  const { doc, hooks } = setup(
    '<div class="u">x</div><div class="p">y</div><div class="e">z</div>',
    [
      decls({ selector: '.u', declarations: [['font-size', '16px'], ['line-height', '1.5']] }),
      decls({ selector: '.p', declarations: [['font-size', '12px'], ['line-height', '18px']] }, 1),
      decls({ selector: '.e', declarations: [['font-size', '20px'], ['line-height', '1.5em']] }, 2),
    ],
  );
  const unitless = hooks.getTextStyle(findByClass(doc.documentElement, 'u'), VP);
  const pxLength = hooks.getTextStyle(findByClass(doc.documentElement, 'p'), VP);
  const emLength = hooks.getTextStyle(findByClass(doc.documentElement, 'e'), VP);
  assert.equal(unitless.lineHeightPx, 24, '1.5 * 16 folded once by the resolver slot');
  assert.equal(unitless.lineHeight, 24, 'lineHeight is px (matches lineHeightPx) for measureTextRun / layoutOptionsFor consumers');
  assert.equal(pxLength.lineHeightPx, 18, '"18px" stays 18px, never re-read as a ratio');
  assert.equal(emLength.lineHeightPx, 30, 'own `line-height: 1.5em` at font-size 20px is 1.5 * 20 = 30px against own font-size (not parent 16px slot 24)');
});

test('M1057 explicit 0 letter-spacing and 0 line-height survive (no || fallback to a default)', () => {
  const { doc, hooks } = setup(
    '<div class="z">x</div>',
    [decls({ selector: '.z', declarations: [['font-size', '16px'], ['letter-spacing', '0'], ['line-height', '0']] })],
  );
  const style = hooks.getTextStyle(findByClass(doc.documentElement, 'z'), VP);
  assert.equal(style.letterSpacing, 0, 'declared 0 letter-spacing stays 0');
  assert.equal(style.lineHeightPx, 0, 'declared 0 line-height stays 0px');
  assert.equal(style.lineHeight, 0);
});

test('M1057 negative letter-spacing is preserved (valid CSS tightening, never clamped to 0)', () => {
  const { doc, hooks } = setup(
    '<div class="n">x</div>',
    [decls({ selector: '.n', declarations: [['font-size', '16px'], ['letter-spacing', '-2px']] })],
  );
  assert.equal(hooks.getTextStyle(findByClass(doc.documentElement, 'n'), VP).letterSpacing, -2);
});

test('M1057 word-spacing (no slot) forwards from the effective record as px', () => {
  const { doc, hooks } = setup(
    '<div class="w">x</div><div class="we">y</div>',
    [
      decls({ selector: '.w', declarations: [['font-size', '16px'], ['word-spacing', '3px']] }),
      decls({ selector: '.we', declarations: [['font-size', '20px'], ['word-spacing', '0.5em']] }, 1),
    ],
  );
  assert.equal(hooks.getTextStyle(findByClass(doc.documentElement, 'w'), VP).wordSpacing, 3);
  assert.equal(hooks.getTextStyle(findByClass(doc.documentElement, 'we'), VP).wordSpacing, 10, '0.5em * 20px = 10px');
});

test('M1057 textAlign / whiteSpace / wordBreak / overflowWrap / fontWeight / fontStyle passthrough', () => {
  const { doc, hooks } = setup(
    '<div class="t">x</div><div class="j">y</div><div class="s">z</div>',
    [
      decls({
        selector: '.t',
        declarations: [
          ['text-align', 'right'], ['white-space', 'pre-wrap'], ['font-weight', '700'],
          ['font-style', 'italic'], ['word-break', 'break-all'], ['overflow-wrap', 'anywhere'],
        ],
      }),
      decls({ selector: '.j', declarations: [['text-align', 'justify']] }, 1),
      decls({ selector: '.s', declarations: [['text-align', 'start'], ['white-space', 'nowrap']] }, 2),
    ],
  );
  const t = hooks.getTextStyle(findByClass(doc.documentElement, 't'), VP);
  assert.equal(t.textAlign, 'right');
  assert.equal(t.whiteSpace, 'pre-wrap');
  assert.equal(t.fontWeight, 700);
  assert.equal(t.fontStyle, 'italic');
  assert.equal(t.wordBreak, 'break-all');
  assert.equal(t.overflowWrap, 'anywhere');
  assert.equal(hooks.getTextStyle(findByClass(doc.documentElement, 'j'), VP).textAlign, 'justify');
  const s = hooks.getTextStyle(findByClass(doc.documentElement, 's'), VP);
  assert.equal(s.textAlign, 'start', 'start keyword preserved for consumers that map it');
  assert.equal(s.whiteSpace, 'nowrap');
});

test('M1057 undeclared node yields computed initials, never NaN/undefined fields', () => {
  const { doc, hooks } = setup('<div class="plain">x</div>', []);
  const style = hooks.getTextStyle(findByClass(doc.documentElement, 'plain'), VP);
  assert.equal(style.textAlign, 'left');
  assert.equal(style.whiteSpace, 'normal');
  assert.equal(style.fontWeight, 400);
  assert.equal(style.fontStyle, undefined, 'fontStyle has no slot/extras channel on an unstyled node: omitted, never fabricated');
  for (const [key, value] of Object.entries(style)) {
    assert.notEqual(value, undefined, `${key} must not be undefined`);
    if (typeof value === 'number') assert.ok(Number.isFinite(value), `${key} must be finite, got ${value}`);
  }
});

// ---------------------------------------------------------------------------
// Raw effective strings: converted exactly once against own font-size
// ---------------------------------------------------------------------------

test('M1057 raw effective letter-spacing em/% convert once against the element font-size', () => {
  const at = (raw, fontSize) => hooksWithEffective(
    new Map([['letter-spacing', raw]]),
    { resolveNode: () => recordWith({ fontSize }) },
  ).getTextStyle(NODE, VP).letterSpacing;

  assert.ok(Math.abs(at('0.14em', 24) - 3.36) < 1e-9, '0.14em * 24px');
  assert.ok(Math.abs(at('10%', 24) - 2.4) < 1e-9, '10% * 24px');
  assert.ok(Math.abs(at('-0.05em', 24) + 1.2) < 1e-9, 'negative em preserved');
  assert.ok(Math.abs(at('0.14em', 12) - 1.68) < 1e-9, '12px base differs from 24px base');
});

test('M1057 raw effective line-height: unitless multiplies at any magnitude, px stays px, 0 stays 0', () => {
  const at = (raw, fontSize = 16) => hooksWithEffective(
    new Map([['line-height', raw]]),
    { resolveNode: () => recordWith({ fontSize }) },
  ).getTextStyle(NODE, VP).lineHeightPx;

  assert.equal(at('1.5'), 24, 'unitless 1.5 * 16px');
  assert.equal(at('2'), 32, 'unitless 2 * 16px');
  assert.equal(at(1.5), 24, 'numeric multiplier folds the same way');
  assert.equal(at('18px'), 18, 'px length is never treated as a ratio');
  assert.equal(at('1.5em'), 24, 'em length * own fontSize');
  assert.equal(at('0'), 0, 'declared 0 stays 0, never a fallback');
  assert.equal(at(0), 0, 'numeric 0 stays 0');
  assert.equal(at('24'), 384, 'unitless 24 is a CSS line-height multiplier: 24 * 16 = 384px, never read as 24px');
  assert.equal(at('0.2'), 3.2, 'unitless 0.2 is 0.2 * fontSize px (never read as 0.2px)');
  assert.equal(at('150%'), 24, '150% resolves against own font-size: 1.5 * 16 = 24px');
  const negative = hooksWithEffective(new Map([['line-height', '-1.5']])).getTextStyle(NODE, VP);
  assert.equal(negative?.lineHeightPx, undefined, 'negative line-height is invalid, field omitted (no slot to fall back to)');
});

test('M1057 raw effective word-spacing converts em against own font-size; normal/0 handling', () => {
  const at = (raw) => hooksWithEffective(
    new Map([['word-spacing', raw]]),
    { resolveNode: () => recordWith({ fontSize: 20 }) },
  ).getTextStyle(NODE, VP).wordSpacing;

  assert.equal(at('0.5em'), 10);
  assert.equal(at('3px'), 3);
  assert.equal(at('0'), 0, 'declared 0 word-spacing preserved');
  assert.equal(at('normal'), undefined, 'normal means no extra spacing: field omitted for the consumer default');
});

// ---------------------------------------------------------------------------
// StyleRecord slots: px passthrough, enum keywords, explicit zeros
// ---------------------------------------------------------------------------

test('M1057 slot values pass through as px without re-multiplication (lineHeight 36 at 24px stays 36)', () => {
  const hooks = hooksWithRecord(recordWith({
    fontSize: 24, lineHeight: 36, letterSpacing: 3.359999895095825, fontWeight: 700,
    textAlign: TEXT_ALIGN.CENTER, whiteSpace: WHITE_SPACE.PRE_WRAP,
  }));
  const style = hooks.getTextStyle(NODE, VP);
  assert.equal(style.lineHeightPx, 36, 'slot 36px must not become 36 * 24 or 36 / 24');
  assert.equal(style.lineHeight, 36);
  assert.ok(Math.abs(style.letterSpacing - 3.36) < 1e-6, 'f32 slot value passes through verbatim');
  assert.equal(style.fontWeight, 700);
  assert.equal(style.textAlign, 'center');
  assert.equal(style.whiteSpace, 'pre-wrap');
});

test('M1057 slot enums map every TEXT_ALIGN / WHITE_SPACE value to its keyword', () => {
  const alignCases = [
    [TEXT_ALIGN.LEFT, 'left'], [TEXT_ALIGN.CENTER, 'center'], [TEXT_ALIGN.RIGHT, 'right'],
    [TEXT_ALIGN.JUSTIFY, 'justify'], [TEXT_ALIGN.START, 'start'], [TEXT_ALIGN.END, 'end'],
  ];
  for (const [enumValue, keyword] of alignCases) {
    const style = hooksWithRecord(recordWith({ textAlign: enumValue })).getTextStyle(NODE, VP);
    assert.equal(style.textAlign, keyword, `TEXT_ALIGN ${enumValue}`);
  }
  const whiteSpaceCases = [
    [WHITE_SPACE.NORMAL, 'normal'], [WHITE_SPACE.NOWRAP, 'nowrap'], [WHITE_SPACE.PRE, 'pre'],
    [WHITE_SPACE.PRE_WRAP, 'pre-wrap'], [WHITE_SPACE.PRE_LINE, 'pre-line'],
  ];
  for (const [enumValue, keyword] of whiteSpaceCases) {
    const style = hooksWithRecord(recordWith({ whiteSpace: enumValue })).getTextStyle(NODE, VP);
    assert.equal(style.whiteSpace, keyword, `WHITE_SPACE ${enumValue}`);
  }
  const unknown = hooksWithRecord(recordWith({ textAlign: 99, whiteSpace: 99 })).getTextStyle(NODE, VP);
  assert.equal('textAlign' in unknown, false, 'unknown align enum omits the field instead of emitting garbage');
  assert.equal('whiteSpace' in unknown, false, 'unknown white-space enum omits the field');
});

test('M1057 slot zeros are declarations: 0 letter-spacing / 0 line-height survive, invalid weights drop', () => {
  const style = hooksWithRecord(recordWith({
    fontSize: 16, lineHeight: 0, letterSpacing: 0, fontWeight: 0,
  })).getTextStyle(NODE, VP);
  assert.equal(style.letterSpacing, 0);
  assert.equal(style.lineHeightPx, 0);
  assert.equal('fontWeight' in style, false, 'fontWeight 0 is not a valid weight: omitted, never 0/NaN');
});

// ---------------------------------------------------------------------------
// Purpose-built resolver accessor: wins per field, converted once
// ---------------------------------------------------------------------------

test('M1057 getTextStyle accessor wins per field and its raw units convert once', () => {
  const record = recordWith({ fontSize: 24, lineHeight: 36, letterSpacing: 9, textAlign: TEXT_ALIGN.RIGHT });
  const hooks = createResolverLayoutHooks({
    resolveNode: () => record,
    getTextStyle: () => ({ letterSpacing: '0.14em', lineHeight: 1.5, wordSpacing: '2px', fontStyle: 'italic' }),
  }, { viewport: VP });
  const style = hooks.getTextStyle(NODE, VP);
  assert.ok(Math.abs(style.letterSpacing - 3.36) < 1e-9, 'accessor 0.14em converted, slot 9 ignored for this field');
  assert.equal(style.lineHeightPx, 36, 'accessor unitless 1.5 * 24px = 36px; slot agrees but is not re-multiplied');
  assert.equal(style.wordSpacing, 2);
  assert.equal(style.fontStyle, 'italic');
  assert.equal(style.textAlign, 'right', 'slot fills fields the accessor did not declare');
});

test('M1057 accessor-only resolver (no resolveNode) converts em against its own fontSize field', () => {
  const hooks = createResolverLayoutHooks({
    getTextStyle: () => ({ fontSize: 12, letterSpacing: '0.14em', lineHeight: '1.5' }),
  }, { viewport: VP });
  const style = hooks.getTextStyle(NODE, VP);
  assert.ok(Math.abs(style.letterSpacing - 1.68) < 1e-9, '0.14em * accessor fontSize 12');
  assert.equal(style.lineHeightPx, 18, '1.5 * 12');
});

// ---------------------------------------------------------------------------
// Side channels, keyword passthrough and hostile input
// ---------------------------------------------------------------------------

test('M1057 break-spaces white-space forwards (keyword the u32 slot cannot express)', () => {
  const hooks = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ computedBox: { relevant: true, whiteSpace: 'break-spaces', wordBreak: 'keep-all', overflowWrap: 'break-word', fontStyle: 'oblique 10deg' } }),
  }, { viewport: VP });
  const style = hooks.getTextStyle(NODE, VP);
  assert.equal(style.whiteSpace, 'break-spaces');
  assert.equal(style.wordBreak, 'keep-all');
  assert.equal(style.overflowWrap, 'break-word');
  assert.equal(style.fontStyle, 'oblique 10deg');
});

test('M1057 raw keyword fields normalize case and drop CSS-wide / var() / unknown values', () => {
  const keywords = hooksWithEffective(new Map([
    ['text-align', 'CENTER'], ['white-space', 'Pre-Wrap'], ['font-weight', 'bold'], ['font-style', 'ITALIC'],
  ])).getTextStyle(NODE, VP);
  assert.equal(keywords.textAlign, 'center');
  assert.equal(keywords.whiteSpace, 'pre-wrap');
  assert.equal(keywords.fontWeight, 700);
  assert.equal(keywords.fontStyle, 'italic');

  for (const raw of ['inherit', 'initial', 'unset', 'var(--x)', 'calc(1em)', 'banana', '']) {
    const style = hooksWithEffective(new Map([
      ['text-align', raw], ['white-space', raw], ['word-break', raw], ['overflow-wrap', raw], ['font-style', raw],
    ])).getTextStyle(NODE, VP);
    assert.equal(style, undefined, `${JSON.stringify(raw)} must yield no declaration at all, never NaN`);
  }
});

test('M1057 never-throws and omits fields on hostile resolvers / records', () => {
  const hostile = [
    null,
    undefined,
    {},
    { resolveNode: () => { throw new Error('boom'); } },
    { resolveNode: () => null },
    { _lookupSideEntry: () => null },
    { _lookupSideEntry: () => ({ effective: { get() { throw new Error('boom'); } } }) },
    { _lookupSideEntry: () => { throw new Error('boom'); } },
    { getTextStyle: () => { throw new Error('boom'); } },
  ];
  for (const resolver of hostile) {
    const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
    assert.doesNotThrow(() => hooks.getTextStyle?.(NODE, VP), 'must fail safe');
    if (typeof hooks.getTextStyle === 'function') {
      assert.equal(hooks.getTextStyle(NODE, VP), undefined);
    }
  }
  assert.equal(createResolverLayoutHooks(null, {}).getTextStyle, undefined, 'null resolver keeps the legacy hook shape');
  assert.equal(createResolverLayoutHooks({}, {}).getTextStyle, undefined, 'channel-less resolver keeps the legacy hook shape');
  assert.equal(hooksWithEffective(new Map()).getTextStyle(null, VP), undefined);
  assert.equal(hooksWithEffective(new Map()).getTextStyle(undefined, VP), undefined);

  const nanRecord = createStyleRecord();
  writeStyleF32(nanRecord, STYLE_U32.FONT_SIZE, NaN);
  writeStyleF32(nanRecord, STYLE_U32.LINE_HEIGHT, NaN);
  writeStyleF32(nanRecord, STYLE_U32.LETTER_SPACING, Infinity);
  const nanStyle = hooksWithRecord(nanRecord).getTextStyle(NODE, VP);
  assert.equal('fontSize' in nanStyle, false, 'NaN font-size slot is omitted, never propagated');
  assert.equal('lineHeightPx' in nanStyle, false, 'NaN line-height slot is omitted');
  assert.equal('letterSpacing' in nanStyle, false, 'Infinity letter-spacing slot is omitted');
});

// ---------------------------------------------------------------------------
// buildLayoutCallContext: caller hooks always win
// ---------------------------------------------------------------------------

test('M1057 buildLayoutCallContext injects getTextStyle only without an explicit caller hook', () => {
  const hooks = { getTextStyle: () => ({ letterSpacing: 3.36 }) };
  const injected = buildLayoutCallContext({ viewport: VP }, hooks, {}, VP);
  assert.equal(typeof injected.getTextStyle, 'function');
  assert.deepEqual(injected.getTextStyle(NODE), { letterSpacing: 3.36 });

  const withUser = buildLayoutCallContext({ viewport: VP }, hooks, { getTextStyle: () => ({ letterSpacing: 9 }) }, VP);
  assert.equal(withUser.getTextStyle, undefined, 'user layoutOptions.getTextStyle wins');

  const callHook = () => ({ letterSpacing: 9 });
  const withCall = buildLayoutCallContext({ viewport: VP, getTextStyle: callHook }, hooks, {}, VP);
  assert.equal(withCall.getTextStyle, callHook, 'per-call getTextStyle wins');
});
