import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, fakeDecoder, svgCore } from './helpers.mjs';
import { collectInlineDecls, sanitizeStyleDecls, formatDecls } from '../../src/air-svg/svg-query.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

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
//    pre-existing cssText/plain-object verdicts; shapes the cssText
//    channel would serialize differently (background shorthand
//    synthesis, cssFloat/lowercase-vendor names, comment/quote/escape
//    values, trailing !important, non-`important` priorities) defer back
//    to that channel;
//  - sanitizeStyleDecls' token-free fast path keeps good declarations
//    byte-identical and runs the full fail-closed scan for hostile ones;
//    paint props always take the clean-then-validate path (xmlSafeText
//    drops noncharacters, unpaired surrogates throw) and non-paint values
//    with XML-invalid code units stay out of the verbatim fast path;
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

function declsTextOf(node) {
  return formatDecls(sanitizeStyleDecls(collectInlineDecls(node)));
}

function corroboratedStyle(entries, cssText) {
  return {
    _entries: entries,
    get length() { return entries.length; },
    item(i) { const e = entries[i]; return e ? e[0] : ''; },
    getPropertyValue(name) {
      const hit = entries.find((e) => e[0] === name);
      return hit ? hit[1] : '';
    },
    get cssText() { return cssText; },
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
  const bareDecls = declsTextOf(bare.childNodes[0]);
  assert.equal(bareDecls.includes('fill:'), false, bareDecls);
  assert.equal(bareDecls.includes('stroke-width'), false, bareDecls);
  // A malformed triple (non-string priority) likewise keeps the old walk.
  const bad = duckSvg({
    _entries: [['fill', ' red ', ''], ['strokeWidth', '3', 7]],
  });
  const badDecls = declsTextOf(bad.childNodes[0]);
  assert.equal(badDecls.includes('stroke-width'), false, badDecls);
  // Plain-object styles (no _entries at all) behave exactly as before.
  const plain = duckSvg({
    fill: 'red', strokeWidth: '2', opacity: '0.5',
    bogus: { value: 'x', important: true }, skip: null, fn: () => 1,
  });
  const plainDecls = declsTextOf(plain.childNodes[0]);
  assert.match(plainDecls, /fill: red/);
  assert.match(plainDecls, /stroke-width: 2/);
  assert.match(plainDecls, /opacity: 0\.5/);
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

test('M86 r1 paint declarations keep clean-then-validate verdicts', () => {
  const realStyle = (prop, value) => {
    const doc = makeDoc();
    const host = doc.createElement('div');
    host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>';
    doc.body.appendChild(host);
    host.firstChild.childNodes[0].style.setProperty(prop, value);
    return host.firstChild;
  };
  // Noncharacter: xmlSafeText drops it before paint validation, leaving a
  // valid value that is emitted (`redX`). A verbatim fast path would let
  // the raw value hit the paint validator, which rejects hasXmlInvalidChar.
  assert.match(serializeSvgNode(realStyle('fill', 'red\ufffeX'), { width: 24, height: 24 }), /fill: redX/);
  // Comment-bearing entry: the cssText channel strips comments in
  // parseStyleDecls, so the declaration still emits `fill: red`.
  assert.match(serializeSvgNode(realStyle('fill', 'red /*c*/'), { width: 24, height: 24 }), /style="fill: red"/);
  // Unpaired surrogate: the bound inline kernel fails closed on invalid
  // UTF-8 at the style API boundary (typed INVALID_UTF8); the serializer's
  // own xmlSafeText still throws TypeError for plain-object carriers.
  assert.throws(
    () => serializeSvgNode(realStyle('fill', 'red\ud800X'), { width: 24, height: 24 }),
    (err) => (err instanceof TypeError)
      || (err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8),
  );
  // Plain-object paint values take the same clean-then-validate path.
  assert.match(declsTextOf(duckSvg({ fill: 'red\ufffeX' }).childNodes[0]), /fill: redX/);
  assert.throws(
    () => declsTextOf(duckSvg({ fill: 'red\ud800X' }).childNodes[0]),
    TypeError,
  );
  const plainComment = declsTextOf(duckSvg({ fill: 'red /*c*/' }).childNodes[0]);
  assert.equal(plainComment.includes('fill'), false, plainComment);
});

test('M86 r1 entries fast path defers cssText-only shapes', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>';
  doc.body.appendChild(host);
  host.firstChild.childNodes[0].style.background = 'red';
  const bgOut = serializeSvgNode(host.firstChild, { width: 24, height: 24 });
  assert.match(bgOut, /style="background: red"/);
  assert.equal(bgOut.includes('background-image'), false, bgOut);

  const bgFake = duckSvg(corroboratedStyle([
    ['backgroundImage', 'none', ''], ['backgroundPositionX', '0%', ''], ['backgroundPositionY', '0%', ''],
    ['backgroundSize', 'auto', ''], ['backgroundRepeat', 'repeat', ''], ['backgroundAttachment', 'scroll', ''],
    ['backgroundOrigin', 'border-box', ''], ['backgroundClip', 'border-box', ''], ['backgroundColor', 'red', ''],
  ], 'background: red'));
  const bgFakeDecls = declsTextOf(bgFake.childNodes[0]);
  assert.match(bgFakeDecls, /^background: red$/);
  assert.equal(bgFakeDecls.includes('background-image'), false, bgFakeDecls);

  const floatFake = duckSvg(corroboratedStyle([['cssFloat', 'left', '']], 'float: left'));
  const floatDecls = declsTextOf(floatFake.childNodes[0]);
  assert.match(floatDecls, /^float: left$/);
  assert.equal(floatDecls.includes('css-float'), false, floatDecls);

  const commentFake = duckSvg(corroboratedStyle([['fill', 'red /*c*/', '']], 'fill: red /*c*/'));
  assert.match(declsTextOf(commentFake.childNodes[0]), /^fill: red$/);

  const vendorFake = duckSvg(corroboratedStyle([['webkitTransform', 'scale(2)', '']], '-webkit-transform: scale(3)'));
  assert.match(declsTextOf(vendorFake.childNodes[0]), /^-webkit-transform: scale\(3\)$/);

  const priorityFake = duckSvg(corroboratedStyle([['fill', 'red', 'foo']], 'fill: red !important'));
  assert.match(declsTextOf(priorityFake.childNodes[0]), /^fill: red !important$/);

  const quoteFake = duckSvg(corroboratedStyle(
    [['fill', 'red "oops', ''], ['stroke', 'blue', '']],
    'fill: red "oops; stroke: blue',
  ));
  const quoteDecls = declsTextOf(quoteFake.childNodes[0]);
  assert.equal(quoteDecls.includes('fill'), false, quoteDecls);
  assert.equal(quoteDecls.includes('stroke'), false, quoteDecls);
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

test('M86 kernel cascade output is unchanged after the round-3 reads', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path class="paint-me" d="M0 0 L4 4"/></svg>';
  doc.body.appendChild(host);
  const h = createKernelTestHarness([
    { selector: '.paint-me', declarations: { fill: '#00ff00', opacity: '0.5', color: 'red' } },
  ]);
  try {
    h.resolveTree(host.firstChild, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(host.firstChild, { width: 24, height: 24, resolveStyle: h.kernel });
    assert.match(out, /opacity="0\.5"/);
    assert.match(out, /color="rgb\(255, 0, 0\)"/);
  } finally {
    h.dispose();
  }
});

// StyleRecord v2 has no SVG fill word: a stylesheet `fill` declaration is not
// representable on the kernel-only path (same documented carrier gap as
// m566), so the authored attribute stays. Kept as an honest todo until a
// kernel SVG paint carrier exists.
test('M86 kernel cascade bakes a stylesheet fill declaration', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG fill 槽位（同 m566）' }, () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path class="paint-me" d="M0 0 L4 4"/></svg>';
  doc.body.appendChild(host);
  const h = createKernelTestHarness([
    { selector: '.paint-me', declarations: { fill: '#00ff00', opacity: '0.5', color: 'red' } },
  ]);
  try {
    h.resolveTree(host.firstChild, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(host.firstChild, { width: 24, height: 24, resolveStyle: h.kernel });
    assert.match(out, /fill="#00ff00"/);
    assert.match(out, /opacity="0\.5"/);
  } finally {
    h.dispose();
  }
});

test('M86 source invariants hold (fused scan, shared clean, entries guard)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = join(here, '../../src/air-svg');
  const serialize = readFileSync(join(srcDir, 'svg-serialize.mjs'), 'utf8');
  const query = readFileSync(join(srcDir, 'svg-query.mjs'), 'utf8');
  const registry = readFileSync(join(srcDir, 'registry.mjs'), 'utf8');
  assert.equal(/from\s*['"]node:/.test(serialize), false);
  assert.equal(/from\s*['"]node:/.test(query), false);
  assert.equal(/from\s*['"]node:/.test(registry), false);
  // The fused scan throws inside xmlSafeText itself now; the pre-pass must
  // not return as a second walk ahead of the rebuild.
  assert.equal(/if \(hasUnpairedSurrogate\(raw\)\)/.test(query), false);
  assert.equal((query.match(/function xmlSafeText\(/g) || []).length, 1);
  // buildAttrMap must not clean twice: it calls the Clean variant, and the
  // old wrapper remains only as the single cleaning entry point.
  assert.equal((query.match(/isSafeAttrValueClean\(lower, value\)/g) || []).length, 1);
  assert.equal((query.match(/function isSafeAttrValueClean\(/g) || []).length, 1);
  // The entries fast path is corroborated: length + item + getPropertyValue
  // + cssText presence must all be checked before trusting `_entries`.
  assert.match(query, /style\.getPropertyValue !== 'function'/);
  assert.match(query, /typeof style\.item !== 'function'/);
  // r1: the fast path defers background shorthand synthesis, cssFloat and
  // lowercase-vendor prop names back to the cssText channel, and the
  // sanitizeStyleDecls verbatim path excludes paint props + XML-invalid
  // code units so paint values keep clean-then-validate semantics.
  assert.match(query, /backgroundShorthandWouldSynth\(entries\)/);
  assert.match(query, /e\[0\] === 'cssFloat'/);
  assert.match(query, /LOWER_VENDOR_STYLE_RE\.test\(e\[0\]\)/);
  assert.match(query, /!isPaintServerProp\(prop\)\s*\n\s*&& typeof raw === 'string'/);
  assert.match(query, /!hasXmlInvalidChar\(raw\)/);
  // Registry Map channels return the live iterator, never a spread copy.
  assert.equal(/\[\.\.\.node\._attrs\.entries\(\)\]/.test(registry), false);
  assert.equal(/node\._attrs\.entries\(\)/.test(registry), true);
});
