import test from 'node:test';
import assert from 'node:assert/strict';

import {
  adaptPseudoContentForLayout,
  adaptPseudoContentForPaint,
  createPseudoElementsFromLayout,
} from '../../src/air-assembly/pseudo-elements.mjs';
import {
  DISPLAY,
  STYLE_U32,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';

const VIEWPORT = { width: 320, height: 240 };
const OPTIONS = { viewport: VIEWPORT };

function approx(actual, expected, eps = 1e-4, message = '') {
  assert.ok(Math.abs(actual - expected) <= eps, `${message} expected ${expected}, got ${actual}`);
}

function element(tagName, className = '') {
  return { nodeType: 1, tagName, className, childNodes: [] };
}

function layoutMap(entries) {
  const map = new Map();
  for (const [origin, pseudos] of entries) {
    const byPseudo = new Map();
    for (const pseudo of pseudos) byPseudo.set(pseudo, { x: 0, y: 0, w: 24, h: 16 });
    map.set(origin, byPseudo);
  }
  return map;
}

function descriptorFor(descriptors, pseudo) {
  const found = (descriptors || []).find((descriptor) => descriptor.pseudo === pseudo);
  assert.ok(found, `descriptor for ${pseudo} must exist`);
  return found;
}

test('quoted content strings resolve to exact inner text while adapters preserve the CSS literal', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.badge::before', declarations: { content: '"★"' } },
    { selector: '.badge::after', declarations: { content: '"hot"' } },
  ]);
  const badge = element('DIV', 'badge');
  resolver.resolveTree(badge, OPTIONS);

  const star = resolver.getPseudoContent(badge, '::before', OPTIONS);
  assert.deepEqual(star, { kind: 'string', raw: '"★"', text: '★', unsupported: [] });
  const hot = resolver.getPseudoContent(badge, '::after', OPTIONS);
  assert.deepEqual(hot, { kind: 'string', raw: '"hot"', text: 'hot', unsupported: [] });

  // Layout/paint adapters pass the raw literal through verbatim so the downstream decoder strips the
  // quotes exactly once (a quoted "none" stays literal text).
  assert.equal(adaptPseudoContentForLayout(star), '"★"');
  assert.equal(adaptPseudoContentForPaint(star), '"★"');
  assert.equal(adaptPseudoContentForLayout(hot), '"hot"');
  assert.equal(adaptPseudoContentForPaint(hot), '"hot"');

  // A custom resolver without `raw` supplies decoded text: layout re-quotes it, paint emits the
  // exact inner text without literal quote characters.
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', text: '★' }), '"★"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', text: '★' }), '★');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', text: 'hot' }), 'hot');

  const descriptors = createPseudoElementsFromLayout({
    root: badge,
    layoutPseudos: layoutMap([[badge, ['::before', '::after']]]),
    styleResolver: resolver,
    viewport: VIEWPORT,
  });
  assert.equal(descriptorFor(descriptors, '::before').content, '"★"');
  assert.equal(descriptorFor(descriptors, '::after').content, '"hot"');
});

test('none/normal suppress pseudo text while quoted "none" and escaped strings stay content', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.a::before', declarations: { content: 'none' } },
    { selector: '.b::before', declarations: { content: 'normal' } },
    { selector: '.c::before', declarations: { content: '"none"' } },
    { selector: '.d::before', declarations: { content: '"\\201C"' } },
  ]);
  const a = element('DIV', 'a');
  const b = element('DIV', 'b');
  const c = element('DIV', 'c');
  const d = element('DIV', 'd');
  resolver.resolveTree({ nodeType: 9, childNodes: [a, b, c, d] }, OPTIONS);

  for (const [node, kind] of [[a, 'none'], [b, 'normal']]) {
    const info = resolver.getPseudoContent(node, '::before', OPTIONS);
    assert.equal(info.kind, kind);
    assert.equal(info.text, '');
    assert.equal(adaptPseudoContentForLayout(info), 'none');
    assert.equal(adaptPseudoContentForPaint(info), '');
  }

  const quoted = resolver.getPseudoContent(c, '::before', OPTIONS);
  assert.equal(quoted.kind, 'string');
  assert.equal(quoted.text, 'none');
  assert.equal(adaptPseudoContentForLayout(quoted), '"none"');
  assert.equal(adaptPseudoContentForPaint(quoted), '"none"');

  const escaped = resolver.getPseudoContent(d, '::before', OPTIONS);
  assert.equal(escaped.kind, 'string');
  assert.equal(escaped.raw, '"\\201C"');
  assert.equal(escaped.text, '\u201C');
  assert.equal(adaptPseudoContentForLayout(escaped), '"\\201C"');
  assert.equal(adaptPseudoContentForPaint(escaped), '"\\201C"');
});

test('unquoted identifiers are invalid content and never leak as pseudo text', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.badge::before', declarations: { content: 'hot' } },
  ]);
  const badge = element('DIV', 'badge');
  resolver.resolveTree(badge, OPTIONS);
  const info = resolver.getPseudoContent(badge, '::before', OPTIONS);
  assert.equal(info, null);
  assert.equal(adaptPseudoContentForLayout(info), 'none');
  assert.equal(adaptPseudoContentForPaint(info), '');

  // Forged custom-resolver info with an unquoted raw identifier is rejected by the same grammar
  // rule instead of becoming literal text.
  const forged = { kind: 'string', raw: 'hot', text: 'hot' };
  assert.equal(adaptPseudoContentForLayout(forged), 'none');
  assert.equal(adaptPseudoContentForPaint(forged), '');

  const rawKeyword = { kind: 'string', raw: ' none ', text: '' };
  assert.equal(adaptPseudoContentForLayout(rawKeyword), 'none');
  assert.equal(adaptPseudoContentForPaint(rawKeyword), '');

  // Whitespace-only raw has no literal; layout and paint both fall back to decoded text.
  const whitespace = { kind: 'string', raw: '   ', text: 'fallback' };
  assert.equal(adaptPseudoContentForLayout(whitespace), '"fallback"');
  assert.equal(adaptPseudoContentForPaint(whitespace), 'fallback');
});

test('resolver pseudo styles inherit color/font from the origin and default to display:inline', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.badge',
      declarations: {
        color: 'rgb(200, 100, 50)',
        'font-size': '20px',
        'font-weight': '700',
        'font-family': 'Georgia, serif',
      },
    },
    { selector: '.badge::before', declarations: { content: '"★"' } },
    { selector: '.badge::after', declarations: { content: '"hot"', display: 'inline-block', color: 'rgb(9, 8, 7)' } },
    { selector: '.badge.card::before', declarations: { content: '""', display: 'block' } },
  ]);
  const badge = element('DIV', 'badge');
  resolver.resolveTree(badge, OPTIONS);
  const origin = resolver.resolveNode(badge, OPTIONS);

  const descriptors = createPseudoElementsFromLayout({
    root: badge,
    layoutPseudos: layoutMap([[badge, ['::before', '::after']]]),
    styleResolver: resolver,
    viewport: VIEWPORT,
  });
  const before = descriptorFor(descriptors, '::before');
  assert.equal(readStyleU32(before.style, STYLE_U32.DISPLAY), DISPLAY.INLINE);
  assert.equal(readStyleF32(before.style, STYLE_U32.FONT_SIZE), 20);
  assert.equal(readStyleF32(before.style, STYLE_U32.FONT_WEIGHT), 700);
  approx(readStyleF32(before.style, STYLE_U32.COLOR_R), 200 / 255, 1e-3, 'inherited color R');
  approx(readStyleF32(before.style, STYLE_U32.COLOR_G), 100 / 255, 1e-3, 'inherited color G');
  approx(readStyleF32(before.style, STYLE_U32.COLOR_B), 50 / 255, 1e-3, 'inherited color B');
  assert.equal(
    readStyleU32(before.style, STYLE_U32.FONT_FAMILY_STR_ID),
    readStyleU32(origin, STYLE_U32.FONT_FAMILY_STR_ID),
    'font-family id inherited from origin',
  );

  const after = descriptorFor(descriptors, '::after');
  assert.equal(readStyleU32(after.style, STYLE_U32.DISPLAY), DISPLAY.INLINE_BLOCK);
  approx(readStyleF32(after.style, STYLE_U32.COLOR_R), 9 / 255, 1e-3, 'explicit pseudo color R overrides');
  approx(readStyleF32(after.style, STYLE_U32.COLOR_G), 8 / 255, 1e-3, 'explicit pseudo color G overrides');
  approx(readStyleF32(after.style, STYLE_U32.COLOR_B), 7 / 255, 1e-3, 'explicit pseudo color B overrides');
  assert.equal(readStyleF32(after.style, STYLE_U32.FONT_SIZE), 20, 'unspecified font-size still inherited');
  assert.equal(readStyleF32(after.style, STYLE_U32.FONT_WEIGHT), 700, 'unspecified font-weight still inherited');

  // Explicit block display from an author rule is respected.
  const blocky = element('DIV', 'badge card');
  resolver.resolveTree(blocky, OPTIONS);
  const blockDescriptors = createPseudoElementsFromLayout({
    root: blocky,
    layoutPseudos: layoutMap([[blocky, ['::before']]]),
    styleResolver: resolver,
    viewport: VIEWPORT,
  });
  assert.equal(
    readStyleU32(descriptorFor(blockDescriptors, '::before').style, STYLE_U32.DISPLAY),
    DISPLAY.BLOCK,
  );
});

test('plain hook pseudo styles inherit origin typography and default to inline display', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.badge',
      declarations: {
        color: 'rgb(12, 34, 56)',
        'font-size': '22px',
        'font-weight': '600',
        'font-family': 'monospace',
      },
    },
  ]);
  const badge = element('DIV', 'badge');
  resolver.resolveTree(badge, OPTIONS);

  const descriptors = createPseudoElementsFromLayout({
    root: badge,
    layoutPseudos: layoutMap([[badge, ['::before', '::after']]]),
    styleResolver: resolver,
    viewport: VIEWPORT,
    pseudoHooks: {
      getPseudoStyle: (node, pseudo) => (pseudo === '::before'
        ? { color: undefined }
        : { display: 'inline-block', color: [0.5, 0.25, 0.125, 1] }),
      getPseudoContent: (node, pseudo) => (pseudo === '::before' ? '"★"' : '"hot"'),
    },
  });

  const before = descriptorFor(descriptors, '::before');
  assert.equal(before.content, '"★"');
  assert.equal(before.style.display, 'inline');
  assert.equal(before.style.fontSize, 22);
  assert.equal(before.style.fontWeight, 600);
  assert.equal(before.style.fontFamily, 'monospace');
  assert.ok(Array.isArray(before.style.color));
  approx(before.style.color[0], 12 / 255, 1e-3, 'plain style inherited color R');
  approx(before.style.color[1], 34 / 255, 1e-3, 'plain style inherited color G');
  approx(before.style.color[2], 56 / 255, 1e-3, 'plain style inherited color B');

  const after = descriptorFor(descriptors, '::after');
  assert.equal(after.content, '"hot"');
  assert.equal(after.style.display, 'inline-block');
  assert.deepEqual(after.style.color, [0.5, 0.25, 0.125, 1], 'explicit plain color overrides inherited');
  assert.equal(after.style.fontSize, 22, 'plain style still inherits font-size');
  assert.equal(after.style.fontWeight, 600, 'plain style still inherits font-weight');
  assert.equal(after.style.fontFamily, 'monospace', 'plain style still inherits font-family');
});
