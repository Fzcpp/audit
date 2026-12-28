import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeHtmlEntities,
  parseTemplate,
  parseHtml,
  shapeKeysOfPlan,
  partsAllStatic,
  renderPartsToString,
  renderAttrMap,
  renderTextPlan,
  styleObjectFromDeclarations,
  resolveSlotData,
  serializeHtml,
  textContentOf,
} from '../../src/reconcile/skeleton.mjs';

test('decodeHtmlEntities maps overflow numeric refs to U+FFFD instead of echoing the raw reference', () => {
  // digit strings so long that parseInt yields a non-finite / out-of-range value must
  // follow the same U+FFFD rule as &#0; / surrogates / >U+10FFFF, not leak the raw text.
  assert.equal(decodeHtmlEntities('&#' + '9'.repeat(400) + ';'), '\ufffd');
  assert.equal(decodeHtmlEntities('&#x' + 'f'.repeat(400) + ';'), '\ufffd');
  assert.equal(decodeHtmlEntities('&#x110000;'), '\ufffd');
  assert.equal(decodeHtmlEntities('&#0;'), '\ufffd');
  // in-range values still decode normally (guard against over-clamping)
  assert.equal(decodeHtmlEntities('&#65;'), 'A');
  assert.equal(decodeHtmlEntities('&#x41;'), 'A');
  assert.equal(decodeHtmlEntities('&unknown; & bare'), '&unknown; & bare');
});

test('resolveSlotData and default serialization do not leak Object.prototype members', () => {
  // slot expressions are dotted paths; resolving them must stay own-property local so a
  // template slot named like a prototype member cannot surface inherited functions.
  for (const expr of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
    assert.throws(() => resolveSlotData({}, expr, 0), /missing slot data/i, expr);
  }
  assert.throws(() => resolveSlotData({ a: {} }, 'a.toString', 0), /missing slot data/i);
  // own properties (including prototype-named ones) still resolve
  assert.equal(resolveSlotData({ toString: 'own' }, 'toString', 0), 'own');
  assert.equal(resolveSlotData({ a: { b: 2 } }, 'a.b', 0), 2);
  assert.equal(resolveSlotData({ 'x.y': 9 }, 'x.y', 1), 9);

  // default slotData resolver in serializeHtml/nodeToHtml must render '' for missing keys,
  // never "[object Object]"-adjacent prototype function source.
  const tpl = parseTemplate('<div>${toString}</div>');
  assert.equal(serializeHtml(tpl.root, { slotData: {} }), '<div></div>');
  assert.equal(serializeHtml(tpl.root, { slotData: { toString: 'mine' } }), '<div>mine</div>');
  const tpl2 = parseTemplate('<div>${constructor}</div>');
  assert.equal(serializeHtml(tpl2.root, { slotData: {} }), '<div></div>');
});

test('null/undefined guards keep exported helpers total without changing valid-input results', () => {
  assert.deepEqual(styleObjectFromDeclarations(null), {});
  assert.deepEqual(styleObjectFromDeclarations(undefined), {});
  assert.deepEqual(styleObjectFromDeclarations([null, undefined, {}, { property: null }, { property: 'Color', value: 'red' }]), { color: 'red' });
  assert.equal(partsAllStatic(null), false);
  assert.equal(partsAllStatic(undefined), false);
  assert.equal(partsAllStatic([]), true);
  assert.equal(partsAllStatic([{ type: 'static', value: 'a' }]), true);
  assert.equal(partsAllStatic([{ type: 'slot', expr: 'x' }]), false);
  assert.equal(renderPartsToString(null, () => 'x'), '');
  assert.equal(renderPartsToString(undefined), '');
  assert.equal(renderPartsToString([{ type: 'static', value: null }, { type: 'static', value: 'b' }]), 'b');
  assert.equal(renderPartsToString([{ type: 'slot', expr: 'x' }]), '');
  assert.deepEqual(renderAttrMap(null, () => 'x'), {});
  assert.deepEqual(renderAttrMap({}, () => 'x'), {});
  assert.equal(renderTextPlan(null, () => 'x'), '');
  assert.equal(renderTextPlan({ parts: [{ type: 'static', value: 'ok' }] }), 'ok');
  assert.deepEqual(shapeKeysOfPlan(null), shapeKeysOfPlan({ type: 'root', children: [] }));
  assert.deepEqual(shapeKeysOfPlan(undefined), shapeKeysOfPlan(null));
});

test('EOF inside a start tag is tokenized closed=false and makes parseTemplate ineligible', () => {
  // EOF inside a start tag must not fabricate a fast-eligible plan element: the token is
  // emitted with closed=false (raw preserved) and parseTemplate must flag the template
  // ineligible so callers fall back to the host parser, mirroring slot-fragment-bridge.
  const tpl = parseTemplate('<div class="x"');
  assert.equal(tpl.fastEligible, false);
  assert.equal(tpl.ineligibleReason, 'malformed-interpolation');
  assert.equal(tpl.flags.closedTag, false);
  assert.equal(parseTemplate('<div').fastEligible, false);
  assert.equal(parseTemplate('<div class=x').fastEligible, false);
  assert.equal(parseTemplate('<input disabled').flags.closedTag, false);
  // quoted '>' and unquoted values and self-closing slashes still close normally
  assert.equal(parseTemplate('<div title="a>b">ok</div>').fastEligible, true);
  assert.equal(parseTemplate('<br/>').fastEligible, true);
  assert.equal(parseTemplate('<div/>').flags.closedTag, true);
  assert.equal(parseTemplate('<div title="a>b">ok</div>').flags.closedTag, true);
  // concrete parseHtml keeps its historical tolerant shape for the same inputs
  assert.equal(parseHtml('<div').children[0].tag, 'div');
  assert.equal(textContentOf(parseHtml('<div class="x')), '');
});

test('shape signature duplicates are normalized so class order/duplicates never split shapes', () => {
  const a = parseTemplate('<div class="b a b a"></div>');
  const b = parseTemplate('<div class="a b"></div>');
  assert.equal(a.componentShapeSignature, 'root(div.a.b())');
  assert.equal(a.componentShapeKey, b.componentShapeKey);
  // nested duplicates behave the same
  const c = parseTemplate('<div class="z z"><span class="y y"></span></div>');
  assert.equal(c.componentShapeSignature, 'root(div.z(span.y()))');
});
