import test from 'node:test';
import assert from 'node:assert/strict';

import {
  adaptPseudoContentForLayout,
  adaptPseudoContentForPaint,
  createPseudoElementsFromLayout,
} from '../../src/air-assembly/pseudo-elements.mjs';
import { DISPLAY } from '../../src/air-contracts/style-contract.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan-style.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';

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
  const resolver = createKernelTestHarness([
    { selector: '.badge::before', declarations: { content: '"★"' } },
    { selector: '.badge::after', declarations: { content: '"hot"' } },
  ]);
  try {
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
  } finally {
    resolver.dispose();
  }
});

test('none/normal suppress pseudo text while quoted "none" and escaped strings stay content', () => {
  const resolver = createKernelTestHarness([
    { selector: '.a::before', declarations: { content: 'none' } },
    { selector: '.b::before', declarations: { content: 'normal' } },
    { selector: '.c::before', declarations: { content: '"none"' } },
    { selector: '.d::before', declarations: { content: '"\\201C"' } },
  ]);
  try {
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
  } finally {
    resolver.dispose();
  }
});

test('unquoted identifiers are invalid content and never leak as pseudo text', () => {
  const resolver = createKernelTestHarness([
    { selector: '.badge::before', declarations: { content: 'hot' } },
  ]);
  try {
  const badge = element('DIV', 'badge');
  resolver.resolveTree(badge, OPTIONS);
  const info = resolver.getPseudoContent(badge, '::before', OPTIONS);
  assert.equal(info, null);
  assert.equal(adaptPseudoContentForLayout(info), 'none');
  assert.equal(adaptPseudoContentForPaint(info), '');
  } finally {
    resolver.dispose();
  }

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

test('resolver pseudo styles inherit color/font from the origin', () => {
  const resolver = createKernelTestHarness([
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
  try {
  const badge = element('DIV', 'badge');
  resolver.resolveTree(badge, OPTIONS);
  const tables = resolver.getStyleRecordV2SideTables();
  const readRow = (row) => normalizeStyle(null, null, null, { words: row, tables });
  const originNs = readRow(resolver.getStyleRecordV2(badge));

  const descriptors = createPseudoElementsFromLayout({
    root: badge,
    layoutPseudos: layoutMap([[badge, ['::before', '::after']]]),
    styleResolver: resolver,
    viewport: VIEWPORT,
  });
  const before = descriptorFor(descriptors, '::before');
  const beforeNs = readRow(before.styleRecordV2);
  assert.equal(beforeNs.fontSize, 20);
  assert.equal(beforeNs.fontWeight, 700);
  approx(beforeNs.color[0], 200 / 255, 1e-3, 'inherited color R');
  approx(beforeNs.color[1], 100 / 255, 1e-3, 'inherited color G');
  approx(beforeNs.color[2], 50 / 255, 1e-3, 'inherited color B');
  assert.equal(
    beforeNs.fontFamily,
    originNs.fontFamily,
    'font-family inherited from origin',
  );

  const after = descriptorFor(descriptors, '::after');
  const afterNs = readRow(after.styleRecordV2);
  assert.equal(afterNs.display, DISPLAY.INLINE_BLOCK);
  approx(afterNs.color[0], 9 / 255, 1e-3, 'explicit pseudo color R overrides');
  approx(afterNs.color[1], 8 / 255, 1e-3, 'explicit pseudo color G overrides');
  approx(afterNs.color[2], 7 / 255, 1e-3, 'explicit pseudo color B overrides');
  assert.equal(afterNs.fontSize, 20, 'unspecified font-size still inherited');
  assert.equal(afterNs.fontWeight, 700, 'unspecified font-weight still inherited');

  // Explicit block display from an author rule is respected.
  const blocky = element('DIV', 'badge card');
  resolver.resolveTree(blocky, OPTIONS);
  const blockDescriptors = createPseudoElementsFromLayout({
    root: blocky,
    layoutPseudos: layoutMap([[blocky, ['::before']]]),
    styleResolver: resolver,
    viewport: VIEWPORT,
  });
  const blockBefore = descriptorFor(blockDescriptors, '::before');
  assert.equal(readRow(blockBefore.styleRecordV2).display, DISPLAY.BLOCK);
  } finally {
    resolver.dispose();
  }
});

test('kernel pseudo-element default display (CSS pseudo initial inline)', { todo: 'style kernel cascade defaults pseudo rows to the inherited block display; CSS pseudo initial is inline (filed as finding)' }, () => {
  const resolver = createKernelTestHarness([
    { selector: '.badge::before', declarations: { content: '"★"' } },
  ]);
  try {
    const badge = element('DIV', 'badge');
    resolver.resolveTree(badge, OPTIONS);
    const tables = resolver.getStyleRecordV2SideTables();
    const readRow = (row) => normalizeStyle(null, null, null, { words: row, tables });
    const descriptors = createPseudoElementsFromLayout({
      root: badge,
      layoutPseudos: layoutMap([[badge, ['::before']]]),
      styleResolver: resolver,
      viewport: VIEWPORT,
    });
    const before = descriptorFor(descriptors, '::before');
    assert.equal(readRow(before.styleRecordV2).display, DISPLAY.INLINE);
  } finally {
    resolver.dispose();
  }
});

test('plain hook pseudo styles inherit origin typography and default to inline display', () => {
  const resolver = createKernelTestHarness([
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
  try {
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
  } finally {
    resolver.dispose();
  }
});

test('plain hook pseudo styles inherit origin font-family', { todo: 'kernel pseudo carrier gap: originInheritedStyle (src/air-assembly/pseudo-elements.mjs) reads entry.effective/_lookupSideEntry which the kernel resolver view omits, so the kernel side-table fontFamilies ["monospace"] never reaches the plain-hook pseudo style; filed as finding' }, () => {
  const resolver = createKernelTestHarness([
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
  try {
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
    assert.equal(before.style.fontFamily, 'monospace');

    const after = descriptorFor(descriptors, '::after');
    assert.equal(after.style.fontFamily, 'monospace', 'plain style still inherits font-family');
  } finally {
    resolver.dispose();
  }
});
