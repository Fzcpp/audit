import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  serializeSvgNode,
  createSvgResourceRegistry,
} from '../../src/air-svg/index.mjs';
import { StyleResolver } from '../../src/air-style/index.mjs';
import { parseSvg, makeDoc, fakeDecoder } from './helpers.mjs';

// M86 (svg-hotpath-opt-round3): behavior-preservation pins for the
// round-3 hot-path work, each paired with a reduced-work signal where one
// is countable:
//  - xmlSafeText fused scan: unpaired surrogates still throw TypeError,
//    XML-invalid chars and noncharacters are dropped, safe text passes
//    through (including a paired astral char and a droppable char before
//    an unpaired surrogate, which must still throw);
//  - buildAttrMap shares its one xmlSafeText-cleaned value with the
//    attribute safety check (hostile attributes still dropped, good
//    attributes still emitted, byte-identical output);
//  - collectInlineDecls reads a corroborated VStyleDeclaration
//    `_entries` list directly (live mutation via the style API is seen
//    on the next serialize, cssText assignment round-trips, an empty
//    declaration list is final and never falls through to a stale style
//    attribute), while uncorroborated `_entries`-shaped fakes keep the
//    pre-existing cssText/plain-object verdicts;
//  - sanitizeStyleDecls' token-free fast path keeps good declarations
//    byte-identical and runs the full fail-closed scan for hostile ones;
//  - registry signature walks iterate the live Map entries instead of a
//    materialized pair array (quiet refresh stays unchanged, a silent
//    mutation invalidates exactly once).

function duckSvg(pathStyle, pathAttrs) {
  return {
    nodeType: 1,
    _tagLower: 'svg',
    tagName: 'svg',
    childNodes: [{
      nodeType: 1,
      _tagLower: 'path',
      tagName: 'path',
      childNodes: [],
      _attrs: new Map(pathAttrs || [['d', 'M0 0']]),
      style: pathStyle,
    }],
    _attrs: new Map([['viewBox', '0 0 24 24']]),
    style: {},
  };
}

test('M86 xmlSafeText fused scan keeps throw/drop/pass verdicts', () => {
  const doc = makeDoc();
  // Safe text (incl. a paired astral char) survives the escape unchanged.
  const ok = parseSvg(doc, '<svg viewBox="0 0 24 24"><text>a &amp; b \ud83d\ude00</text></svg>');
  const okOut = serializeSvgNode(ok, { width: 24, height: 24 });
  assert.match(okOut, /a &amp; b \ud83d\ude00/);
  // XML-invalid control char dropped, surrounding text kept. (The
  // literal `` sequence in the source is the parser's text; the
  // stored control char itself is written with a real escape below.)
  const ctrl = duckSvg({}, [['d', 'M0 0']]);
  ctrl.childNodes[0] = {
    nodeType: 1, _tagLower: 'text', tagName: 'text',
    childNodes: [{ nodeType: 3, data: 'x\u0007y' }], _attrs: new Map(), style: {},
  };
  const ctrlOut = serializeSvgNode(ctrl, { width: 24, height: 24 });
  assert.equal(ctrlOut.includes('\u0007'), false);
  assert.match(ctrlOut, /<text>xy<\/text>/);
  // Noncharacters dropped (BMP FFFE/FDD0 and an astral FFFE low half).
  const non = duckSvg({}, [['d', 'M0 0']]);
  non.childNodes[0] = {
    nodeType: 1, _tagLower: 'text', tagName: 'text',
    childNodes: [{ nodeType: 3, data: 'a\ufffe b\ufdd0 \ud83f\udffe' }], _attrs: new Map(), style: {},
  };
  const nonOut = serializeSvgNode(non, { width: 24, height: 24 });
  assert.equal(nonOut.includes('\ufffe'), false);
  assert.equal(nonOut.includes('\ufdd0'), false);
  assert.match(nonOut, /<text>a b <\/text>/);
  // Unpaired surrogates still throw — including one hiding after a
  // droppable char, which the fused scan must reach before returning.
  const badText = duckSvg({}, [['d', 'M0 0']]);
  badText.childNodes[0] = {
    nodeType: 1, _tagLower: 'text', tagName: 'text',
    childNodes: [{ nodeType: 3, data: 'bad\ud800x' }], _attrs: new Map(), style: {},
  };
  assert.throws(() => serializeSvgNode(badText, { width: 24, height: 24 }), TypeError);
  assert.throws(
    () => serializeSvgNode(duckSvg({}, [['d', 'M0 0'], ['data-x', 'ok\udc00']]), { width: 24, height: 24 }),
    TypeError,
  );
  const afterDrop = duckSvg({}, [['d', 'M0 0']]);
  afterDrop.childNodes[0] = {
    nodeType: 1, _tagLower: 'text', tagName: 'text',
    childNodes: [{ nodeType: 3, data: '\u0007\udfff' }], _attrs: new Map(), style: {},
  };
  assert.throws(() => serializeSvgNode(afterDrop, { width: 24, height: 24 }), TypeError);
});

test('M86 shared cleaned attribute value keeps verdicts byte-identical', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" id="icon-a"><path d="M0 0" fill="#ff0000" stroke="currentColor" data-note="plain &amp; simple"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /id="icon-a"/);
  assert.match(out, /fill="#ff0000"/);
  assert.match(out, /data-note="plain &amp; simple"/);
  // Hostile attribute values still fail closed through the shared path.
  const evil = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" data-evil="x url(http://evil.example/a.svg)" onclick="alert(1)"/></svg>',
  );
  const evilOut = serializeSvgNode(evil, { width: 24, height: 24 });
  assert.equal(evilOut.includes('evil.example'), false);
  assert.equal(evilOut.includes('alert(1)'), false);
  assert.equal(evilOut.includes('onclick'), false);
});

test('M86 _entries fast path sees live style mutations and cssText reset', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path id="a" d="M0 0"/><path id="b" d="M1 1" style="fill: red !important"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const [a, b] = svg.childNodes;
  assert.match(serializeSvgNode(svg, { width: 24, height: 24 }), /fill: red !important/);
  b.style.fill = 'green';
  assert.match(serializeSvgNode(svg, { width: 24, height: 24 }), /fill: green/);
  b.style.cssText = 'stroke:purple; opacity:0.25';
  const afterReset = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(afterReset, /stroke: purple/);
  assert.match(afterReset, /opacity: 0\.25/);
  a.style.setProperty('--x', 'red');
  a.style.color = 'var(--x)';
  assert.match(serializeSvgNode(svg, { width: 24, height: 24 }), /color: red/);
});

test('M86 uncorroborated _entries fakes keep the plain-object verdicts', () => {
  // A bare `{ _entries: [...] }` object carries no VStyleDeclaration
  // corroboration (length/item/getPropertyValue/cssText): the pre-round-3
  // walk read `_entries` as one ordinary key whose array value has no
  // string `.value`, so it emitted no declarations. That verdict must not
  // change just because the key is named `_entries`.
  const bare = duckSvg({
    _entries: [['fill', ' red ', ''], ['strokeWidth', '3', 'important']],
  });
  const bareOut = serializeSvgNode(bare, { width: 24, height: 24 });
  assert.equal(bareOut.includes('fill:'), false, bareOut);
  assert.equal(bareOut.includes('stroke-width'), false, bareOut);
  // A malformed triple (non-string priority) likewise keeps the old walk.
  const bad = duckSvg({
    _entries: [['fill', ' red ', ''], ['strokeWidth', '3', 7]],
  });
  const badOut = serializeSvgNode(bad, { width: 24, height: 24 });
  assert.equal(badOut.includes('stroke-width'), false, badOut);
  // Plain-object styles (no _entries at all) behave exactly as before.
  const plain = duckSvg({
    fill: 'red', strokeWidth: '2', opacity: '0.5',
    bogus: { value: 'x', important: true }, skip: null, fn: () => 1,
  });
  const plainOut = serializeSvgNode(plain, { width: 24, height: 24 });
  assert.match(plainOut, /fill: red/);
  assert.match(plainOut, /stroke-width: 2/);
  assert.match(plainOut, /opacity: 0\.5/);
});

test('M86 empty _entries result is final (no stale style-attribute fallthrough)', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0" style="fill: red"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const path = svg.childNodes[0];
  assert.match(serializeSvgNode(svg, { width: 24, height: 24 }), /fill: red/);
  // Clearing the declaration object empties cssText; the serializer must
  // emit no style instead of resurrecting the authored style attribute.
  path.style.cssText = '';
  const cleared = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.equal(cleared.includes('style='), false, cleared);
});

test('M86 sanitizeStyleDecls fast path keeps good decls, fails hostile closed', () => {
  const doc = makeDoc();
  const good = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="fill: red; stroke-width: 2px; opacity: 0.5"/></svg>');
  const goodOut = serializeSvgNode(good, { width: 24, height: 24 });
  assert.match(goodOut, /fill: red/);
  assert.match(goodOut, /stroke-width: 2px/);
  assert.match(goodOut, /opacity: 0\.5/);
  const hostile = [
    'fill: url(https://evil.example/x)',
    'fill: expression(alert(1))',
    'stroke: javascript:alert(1)',
    'fill: red /* comment */',
  ];
  for (const decl of hostile) {
    const svg = parseSvg(doc, `<svg viewBox="0 0 24 24"><path d="M0 0" style="${decl.replace(/"/g, '&quot;')}"/></svg>`);
    const out = serializeSvgNode(svg, { width: 24, height: 24 });
    assert.equal(out.includes('evil.example'), false, decl);
    assert.equal(out.includes('javascript:'), false, decl);
    assert.equal(out.includes('expression('), false, decl);
  }
});

test('M86 registry signature walk over live entries keeps invalidation verdicts', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="#ff0000"/></svg><svg viewBox="0 0 10 10"><circle r="3"/></svg>';
  doc.body.appendChild(host);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
  doc.flushDirtyBatch({ notify: false });
  const quiet = registry.refresh();
  assert.equal(quiet.changed, 0);
  assert.equal(registry.size(), 2);
  const first = host.childNodes[0];
  first.setAttribute('data-m86', 'x');
  const after = registry.refresh();
  assert.equal(after.changed, 1);
  assert.equal(registry.get(first).version, 2);
  registry.dispose();
});

test('M86 resolver cascade output is unchanged after the round-3 reads', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path class="paint-me" d="M0 0 L4 4"/></svg>';
  doc.body.appendChild(host);
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.paint-me', declarations: { fill: '#00ff00', opacity: '0.5', color: 'red' } }]);
  const out = serializeSvgNode(host.firstChild, { width: 24, height: 24, resolveStyle: resolver });
  assert.match(out, /fill="#00ff00"/);
  assert.match(out, /opacity="0\.5"/);
});

test('M86 source invariants hold (fused scan, shared clean, entries guard)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = join(here, '../../src/air-svg');
  const serialize = readFileSync(join(srcDir, 'serialize.mjs'), 'utf8');
  const registry = readFileSync(join(srcDir, 'registry.mjs'), 'utf8');
  assert.equal(/from\s*['"]node:/.test(serialize), false);
  assert.equal(/from\s*['"]node:/.test(registry), false);
  // The fused scan throws inside xmlSafeText itself now; the pre-pass must
  // not return as a second walk ahead of the rebuild.
  assert.equal(/if \(hasUnpairedSurrogate\(raw\)\)/.test(serialize), false);
  assert.equal((serialize.match(/function xmlSafeText\(/g) || []).length, 1);
  // buildAttrMap must not clean twice: it calls the Clean variant, and the
  // old wrapper remains only as the single cleaning entry point.
  assert.equal((serialize.match(/isSafeAttrValueClean\(lower, value\)/g) || []).length, 1);
  assert.equal((serialize.match(/function isSafeAttrValueClean\(/g) || []).length, 1);
  // The entries fast path is corroborated: length + item + getPropertyValue
  // + cssText presence must all be checked before trusting `_entries`.
  assert.match(serialize, /style\.getPropertyValue !== 'function'/);
  assert.match(serialize, /typeof style\.item !== 'function'/);
  // Registry Map channels return the live iterator, never a spread copy.
  assert.equal(/\[\.\.\.node\._attrs\.entries\(\)\]/.test(registry), false);
  assert.equal(/node\._attrs\.entries\(\)/.test(registry), true);
});
