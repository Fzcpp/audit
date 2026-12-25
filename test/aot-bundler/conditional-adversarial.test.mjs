import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileConditionalTemplateBundle,
  instantiateConditionalTemplate,
  matchConditionalHtml,
  resolveConditionalVariant,
} from '../../tools/aot-bundler/conditional-fragments.mjs';

const BASE = '<ul><li>A</li><li>B</li></ul>';

function baseModel(overrides = {}) {
  return compileConditionalTemplateBundle(BASE, {
    conditionalSlots: [{
      name: 'x',
      position: 1,
      variantTemplates: ['<li class="x">__M0_EXPR_0__</li>'],
      ...overrides,
    }],
  });
}

test('adversarial: explicit placement must be validated (bogus type, out-of-range, wrong partIndex throw instead of silently dropping the fragment)', () => {
  assert.throws(
    () => compileConditionalTemplateBundle(BASE, {
      conditionalSlots: [{ name: 'x', placement: { type: 'bogus' }, variantTemplates: ['<li class="x">X</li>'] }],
    }),
    /unknown placement type/,
  );
  assert.throws(
    () => compileConditionalTemplateBundle(BASE, {
      conditionalSlots: [{ name: 'x', placement: { type: 'childIndex', parentIndex: 0, childIndex: 99 }, variantTemplates: ['<li class="x">X</li>'] }],
    }),
    /childIndex .* out of range/,
  );
  assert.throws(
    () => compileConditionalTemplateBundle('<div>pre-__M0_EXPR_0__-post</div>', {
      conditionalSlots: [{ name: 'x', placement: { type: 'slot', slotIndex: 0, nodeIndex: 0, partIndex: 99 }, variantTemplates: ['<b>X</b>'] }],
    }),
    /invalid partIndex/,
  );
  // A valid explicit placement still compiles and renders.
  const m = compileConditionalTemplateBundle(BASE, {
    conditionalSlots: [{ name: 'x', placement: { type: 'childSpan', parentIndex: 0, startChildIdx: 1, endChildIdx: 1 }, variantTemplates: ['<li class="x">X</li>'] }],
  });
  assert.equal(instantiateConditionalTemplate(m, {}, { x: 'li.x' }), '<ul><li>A</li><li class="x">X</li><li>B</li></ul>');
});

test('adversarial: explicit placement is copied by value and canonicalized (caller mutation cannot change the compiled model; key order/junk fields cannot diverge conditionalShapeKey)', () => {
  const derived = baseModel();
  const shuffled = { endChildIdx: 1, startChildIdx: 1, parentIndex: 0, type: 'childSpan', junk: 'zzz' };
  const explicit = compileConditionalTemplateBundle(BASE, {
    conditionalSlots: [{ name: 'x', placement: shuffled, variantTemplates: ['<li class="x">__M0_EXPR_0__</li>'] }],
  });
  assert.equal(explicit.conditionalShapeKey, derived.conditionalShapeKey);
  assert.deepEqual(explicit.conditional.slots[0].placement, derived.conditional.slots[0].placement);

  const outBefore = instantiateConditionalTemplate(explicit, { x: { 0: 'V' } }, { x: 'li.x' });
  shuffled.startChildIdx = 2;
  shuffled.endChildIdx = 2;
  assert.deepEqual(explicit.conditional.slots[0].placement, { type: 'childSpan', parentIndex: 0, startChildIdx: 1, endChildIdx: 1 });
  assert.equal(instantiateConditionalTemplate(explicit, { x: { 0: 'V' } }, { x: 'li.x' }), outBefore);
});

test('adversarial: minCount must be an integer in [0, maxCount] at compile time (no silent clamp, NaN, fraction or >maxCount)', () => {
  for (const bad of [-5, 2.5, NaN, Infinity, 5, true]) {
    assert.throws(
      () => baseModel({ maxCount: 2, minCount: bad }),
      /minCount must be an integer between 0 and maxCount/,
      `minCount=${String(bad)} must be rejected`,
    );
  }
  const m = baseModel({ maxCount: 4, minCount: 2 });
  assert.equal(m.conditional.slots[0].minCount, 2);
  assert.equal(instantiateConditionalTemplate(m, { x: [{ 0: 'a' }, { 0: 'b' }] }, { x: ['li.x', 'li.x'] }), '<ul><li>A</li><li class="x">a</li><li class="x">b</li><li>B</li></ul>');
});

test('adversarial: slot named like an Object.prototype member uses own-property semantics (default selection is null, subvalues never leak inherited values)', () => {
  const m = compileConditionalTemplateBundle(BASE, {
    conditionalSlots: [{ name: 'toString', position: 1, variantTemplates: ['<li class="x">__M0_EXPR_0__</li>'] }],
  });
  assert.equal(instantiateConditionalTemplate(m, {}), BASE);
  assert.equal(instantiateConditionalTemplate(m, {}, {}), BASE);
  assert.equal(instantiateConditionalTemplate(m, {}, { toString: 'li.x' }), '<ul><li>A</li><li class="x"></li><li>B</li></ul>');
  const matched = matchConditionalHtml(m, '<ul><li>A</li><li class="x">W</li><li>B</li></ul>');
  assert.equal(matched.matched, true);
  assert.equal(matched.variantSelection.toString, 'li.x');
  assert.deepEqual(matched.slotValues.toString, { 0: 'W' });

  const mCtor = compileConditionalTemplateBundle(BASE, {
    conditionalSlots: [{ name: 'constructor', position: 1, variantTemplates: ['<li class="x">X</li>'] }],
  });
  assert.equal(instantiateConditionalTemplate(mCtor, {}, {}), BASE);
});

test('adversarial: unknown slot names in variantSelection are rejected (object, Map, array-overflow, resolveConditionalVariant)', () => {
  const m = baseModel();
  assert.throws(() => instantiateConditionalTemplate(m, {}, { typoName: 'li.x' }), /unknown conditional slot "typoName"/);
  assert.throws(() => instantiateConditionalTemplate(m, {}, new Map([['typo', 'li.x']])), /unknown conditional slot "typo"/);
  assert.throws(() => resolveConditionalVariant(m, { typoName: 'li.x' }), /unknown conditional slot "typoName"/);

  const twoSlots = compileConditionalTemplateBundle(BASE, {
    conditionalSlots: [
      { name: 'a', position: 0, variantTemplates: ['<li class="a">A</li>'] },
      { name: 'b', position: 2, variantTemplates: ['<li class="b">B</li>'] },
    ],
  });
  assert.throws(() => instantiateConditionalTemplate(twoSlots, {}, ['li.a', 'li.b', 'li.a']), /variantSelection array/);
  assert.equal(
    instantiateConditionalTemplate(twoSlots, {}, ['li.a', 'li.b']),
    '<ul><li class="a">A</li><li>A</li><li>B</li><li class="b">B</li></ul>',
  );
});

test('adversarial: "__proto__" slot round-trips through match with own enumerable slotValues/variantSelection', () => {
  const m = compileConditionalTemplateBundle(BASE, {
    conditionalSlots: [{ name: '__proto__', position: 1, variantTemplates: ['<li class="x">__M0_EXPR_0__</li>'] }],
  });
  const sel = {};
  Object.defineProperty(sel, '__proto__', { value: 'li.x', enumerable: true });
  const vals = {};
  Object.defineProperty(vals, '__proto__', { value: { 0: 'V9' }, enumerable: true });
  const out = instantiateConditionalTemplate(m, vals, sel);
  assert.equal(out, '<ul><li>A</li><li class="x">V9</li><li>B</li></ul>');

  const matched = matchConditionalHtml(m, out);
  assert.equal(matched.matched, true);
  assert.equal(Object.prototype.hasOwnProperty.call(matched.variantSelection, '__proto__'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(matched.slotValues, '__proto__'), true);
  assert.equal(matched.variantSelection['__proto__'], 'li.x');
  assert.equal(instantiateConditionalTemplate(m, matched.slotValues, matched.variantSelection), out);
  assert.equal(resolveConditionalVariant(m, matched.variantSelection).variantKey, resolveConditionalVariant(m, sel).variantKey);
});

test('adversarial: compiling the same spec twice is deterministic and JSON round-trip preserves matching', () => {
  const spec = {
    conditionalSlots: [{
      name: 'x', position: 1, maxCount: 3, separator: '|',
      variantTemplates: ['<li class="x">__M0_EXPR_0__</li>', { key: 'b', template: '<li class="y">B</li>' }],
    }],
  };
  const m1 = compileConditionalTemplateBundle(BASE, JSON.parse(JSON.stringify(spec)));
  const m2 = compileConditionalTemplateBundle(BASE, JSON.parse(JSON.stringify(spec)));
  assert.equal(JSON.stringify(m1), JSON.stringify(m2));

  const revived = JSON.parse(JSON.stringify(m1));
  const html = instantiateConditionalTemplate(m1, { x: [{ 0: 'one' }, { 0: 'two' }] }, { x: ['li.x', 'b'] });
  assert.deepEqual(matchConditionalHtml(revived, html), matchConditionalHtml(m1, html));
});
