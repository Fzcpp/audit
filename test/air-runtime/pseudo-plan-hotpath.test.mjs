// M581 PSEUDOPLANOPT: hot-path allocation pins for render-plan-pseudo staging.
//
// Guards the field-identical output contract of the pseudo-element staging
// rewrite (module-level static tables + single-loop staging, no per-pseudo
// temporary key arrays, closures or map/filter chains):
//   1. `preparePseudoElements` emits descriptors with the exact fields, order,
//      normalized boxes/clips, runs precedence and content/text resolution.
//   2. `normalizePseudoDescriptor` keeps its normalization contract (origin,
//      pseudo, content keywords/escapes/unresolvable functions, deep-cloned
//      backgroundLayers, defaults).
//   3. Repeated calls are deterministic and return independent descriptor
//      objects/arrays; invalid inputs fail closed the same way.
//   4. Source-level pins: static run-key/name tables live at module scope and
//      the staging path contains no map/filter chains or inline key arrays.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  PSEUDO_BEFORE,
  PSEUDO_DESCRIPTOR_KEYS,
  normalizePseudoDescriptor,
  normalizePseudoElementName,
  preparePseudoElements,
} from '../../src/air-runtime/render-plan-pseudo.mjs';

const SRC = readFileSync(new URL('../../src/air-runtime/render-plan-pseudo.mjs', import.meta.url), 'utf8');

function styleRecordV2Words() {
  const words = new Uint32Array(128);
  words[0] = 7;
  return words;
}

function buildPrepareFixture() {
  const beforeStyle = { color: 'red' };
  const afterStyle = { color: 'blue' };
  const hookedStyle = { color: 'green' };
  const beforeExtras = { radius: 4 };
  const afterExtras = { radius: 2 };
  const beforeRuns = [{ text: 'hello', x: 0, y: 0 }];
  const afterRuns = [{ text: 'after', x: 1, y: 1 }];
  const otherRuns = [{ text: 'other', x: 2, y: 2 }];
  const glyphRuns = [{ text: 'glyph', x: 3, y: 3 }];
  const words = styleRecordV2Words();

  const textNode = { nodeType: 3, textContent: 'ignored' };
  const card = { nodeType: 1, tagName: 'DIV', childNodes: [textNode] };
  const hooked = { nodeType: 1, tagName: 'P', childNodes: [] };
  const leaf = { nodeType: 1, tagName: 'SPAN', childNodes: [] };
  const root = { nodeType: 1, tagName: 'DIV', childNodes: [card, hooked, leaf] };

  const beforeHolder = {
    style: beforeStyle,
    text: 'hello',
    content: '"ignored"',
    layoutBox: { x: 1, y: 2, width: 30, height: 10 },
    clipRect: [0, 0, 30, 10],
    boxExtras: beforeExtras,
    runs: beforeRuns,
    styleRecordV2: words,
  };
  const afterHolder = {
    style: afterStyle,
    content: 'after',
    boxExtras: afterExtras,
    runs: null,
    textRuns: afterRuns,
    contentRuns: otherRuns,
    glyphs: glyphRuns,
  };

  const options = {
    getPseudoStyle: (node, pseudo) => {
      if (node === card && pseudo === '::before') return beforeHolder;
      if (node === card && pseudo === '::after') return afterHolder;
      if (node === hooked && pseudo === '::before') return { style: hookedStyle };
      return null;
    },
    contentOf: (node, pseudo) => (node === hooked && pseudo === '::before' ? { text: 'hooked-text' } : null),
    layoutPseudoBox: (node, pseudo) => (
      node === card && pseudo === '::after' ? { left: 5, top: 6, width: 7, height: 8 } : null
    ),
    boxExtrasOf: (node, pseudo) => (
      node === card && pseudo === '::after' ? afterExtras : null
    ),
  };

  return {
    root,
    card,
    hooked,
    options,
    expected: [
      {
        originNode: card,
        pseudo: PSEUDO_BEFORE,
        style: beforeStyle,
        layoutBox: { x: 1, y: 2, w: 30, h: 10 },
        content: 'hello',
        order: 0,
        boxExtras: beforeExtras,
        styleRecordV2: words,
        runs: beforeRuns,
        clipRect: { x: 0, y: 0, w: 30, h: 10 },
      },
      {
        originNode: card,
        pseudo: '::after',
        style: afterStyle,
        layoutBox: { x: 5, y: 6, w: 7, h: 8 },
        content: 'after',
        order: 1,
        boxExtras: afterExtras,
        runs: afterRuns,
      },
      {
        originNode: hooked,
        pseudo: PSEUDO_BEFORE,
        style: hookedStyle,
        layoutBox: null,
        content: 'hooked-text',
        order: 2,
      },
    ],
  };
}

test('M581 preparePseudoElements emits the exact descriptor fields in traversal order', () => {
  const fixture = buildPrepareFixture();
  const descriptors = preparePseudoElements(fixture.root, fixture.options);
  assert.deepStrictEqual(descriptors, fixture.expected);
  assert.deepEqual(
    Object.keys(descriptors[2]).sort(),
    ['content', 'layoutBox', 'order', 'originNode', 'pseudo', 'style'],
  );
});

test('M581 preparePseudoElements is deterministic and returns independent descriptor objects', () => {
  const fixture = buildPrepareFixture();
  const first = preparePseudoElements(fixture.root, fixture.options);
  const second = preparePseudoElements(fixture.root, fixture.options);
  assert.deepStrictEqual(first, second);
  assert.notStrictEqual(first, second);
  assert.notStrictEqual(first[0], second[0]);

  first[0].content = 'mutated';
  first.push({ originNode: null, pseudo: PSEUDO_BEFORE, style: null, layoutBox: null, content: '', order: 99 });
  const third = preparePseudoElements(fixture.root, fixture.options);
  assert.deepStrictEqual(third, fixture.expected);
  assert.equal(second[0].content, 'hello');
});

test('M581 preparePseudoElements fails closed on invalid root and missing hook', () => {
  assert.throws(() => preparePseudoElements(null), TypeError);
  assert.throws(() => preparePseudoElements({}, {}), /getPseudoStyle/);
  assert.throws(() => preparePseudoElements({}, { getPseudoStyle: 'nope' }), /getPseudoStyle/);
});

test('M581 normalizePseudoDescriptor keeps every normalized field and clones backgroundLayers', () => {
  const card = { nodeType: 1, tagName: 'DIV' };
  const style = { color: 'red' };
  const extras = { radius: 4 };
  const glyphRuns = [{ text: 'glyph' }];
  const words = styleRecordV2Words();
  const raw = {
    originNode: card,
    pseudo: '::AFTER',
    style,
    layoutBox: { x: 1, y: 2, width: 3, height: 4 },
    clipRect: { x: 5, y: 6, width: 7, height: 8 },
    content: '"A" "B"',
    text: '',
    order: 9,
    glyphs: glyphRuns,
    boxExtras: extras,
    backgroundLayers: [{ color: [1, 0, 0, 1] }],
    styleRecordV2: words,
  };

  const entry = normalizePseudoDescriptor(raw, null, '::before', 3);
  assert.deepStrictEqual(entry, {
    originNode: card,
    pseudo: '::after',
    rawStyle: style,
    layoutBox: { x: 1, y: 2, w: 3, h: 4 },
    clipRect: { x: 5, y: 6, w: 7, h: 8 },
    content: 'AB',
    runsRaw: glyphRuns,
    order: 9,
    sequence: 3,
    boxExtras: extras,
    backgroundLayers: [{ color: [1, 0, 0, 1] }],
    descriptor: raw,
    styleReady: false,
    normalizedStyle: null,
  });
  assert.notStrictEqual(entry.backgroundLayers, raw.backgroundLayers);
  assert.notStrictEqual(entry.backgroundLayers[0], raw.backgroundLayers[0]);
  raw.backgroundLayers[0].color[0] = 9;
  assert.equal(entry.backgroundLayers[0].color[0], 1);

  const minimal = normalizePseudoDescriptor(
    { origin: 7, pseudoElement: 'before', content: 'none' },
    null,
    null,
    5,
  );
  assert.deepStrictEqual(minimal, {
    originNode: 7,
    pseudo: '::before',
    rawStyle: null,
    layoutBox: null,
    clipRect: null,
    content: '',
    runsRaw: null,
    order: 5,
    sequence: 5,
    boxExtras: null,
    backgroundLayers: null,
    descriptor: minimal.descriptor,
    styleReady: false,
    normalizedStyle: null,
  });

  assert.equal(normalizePseudoDescriptor({ origin: 0 }, null, '::after', 2).pseudo, '::after');
  assert.equal(normalizePseudoDescriptor(null, null, null, 0), null);
  assert.equal(normalizePseudoDescriptor({ origin: -1, pseudo: '::before' }, null, null, 0), null);
  assert.equal(normalizePseudoDescriptor({ origin: 0, pseudo: '::marker' }, null, null, 0), null);
});

test('M581 normalizePseudoDescriptor content normalization matches CSS content rules', () => {
  function contentOfRaw(content, text) {
    return normalizePseudoDescriptor({ origin: 0, pseudo: '::before', content, text }, null, null, 0).content;
  }
  assert.equal(contentOfRaw('"ignored"', '  keep  '), '  keep  ');
  assert.equal(contentOfRaw('none'), '');
  assert.equal(contentOfRaw('NORMAL'), '');
  assert.equal(contentOfRaw('  open-quote  '), '');
  assert.equal(contentOfRaw('attr(data-x)'), '');
  assert.equal(contentOfRaw('counter(item)'), '');
  assert.equal(contentOfRaw('counters(item, ".")'), '');
  assert.equal(contentOfRaw('url(icon.svg)'), '');
  assert.equal(contentOfRaw('"counter(x)"'), 'counter(x)');
  assert.equal(contentOfRaw('pre attr(data-x)'), '');
  assert.equal(contentOfRaw('"\\41"'), 'A');
  assert.equal(contentOfRaw('"a" "b"'), 'ab');
  assert.equal(contentOfRaw('"\\n\\t"'), '\n\t');
  assert.equal(contentOfRaw('plain text'), 'plain text');
  assert.equal(contentOfRaw('normal-extra'), 'normal-extra');
  assert.equal(contentOfRaw(undefined, undefined), '');
});

test('M581 normalizePseudoElementName only accepts the paintable pseudo set', () => {
  assert.equal(normalizePseudoElementName('::before'), '::before');
  assert.equal(normalizePseudoElementName('::AFTER'), '::after');
  assert.equal(normalizePseudoElementName(':before'), '::before');
  assert.equal(normalizePseudoElementName(' before '), '::before');
  assert.equal(normalizePseudoElementName('after'), '::after');
  assert.equal(normalizePseudoElementName('::marker'), null);
  assert.equal(normalizePseudoElementName(''), null);
  assert.equal(normalizePseudoElementName(null), null);
  assert.equal(normalizePseudoElementName(42), null);
  assert.equal(normalizePseudoElementName('constructor'), null);
  assert.equal(normalizePseudoElementName('__proto__'), null);
  assert.equal(PSEUDO_DESCRIPTOR_KEYS.has('backgroundLayers'), true);
  assert.equal(PSEUDO_DESCRIPTOR_KEYS.has('styleRecordV2'), true);
});

test('M581 source pins: static tables hoisted, no per-call map/filter chains or inline key arrays', () => {
  assert.match(SRC, /const PSEUDO_RUN_KEYS = Object\.freeze\(\['runs', 'textRuns', 'contentRuns', 'glyphs'\]\);/);
  assert.match(SRC, /const PSEUDO_NAME_BY_KEY = Object\.freeze\(/);
  assert.match(SRC, /const PSEUDO_EMPTY_OPTIONS = Object\.freeze\(\{\}\);/);
  assert.equal(SRC.includes('\r'), false, 'render-plan-pseudo.mjs must use LF line endings');
  assert.equal(/\.(?:map|filter)\(/.test(SRC), false, 'staging must not allocate map/filter intermediates');
  assert.equal(SRC.includes("for (const key of ['runs'"), false, 'run-key array must not be rebuilt per pseudo');
  assert.doesNotMatch(SRC, /\bfrom\s*['"]node:/);
});
