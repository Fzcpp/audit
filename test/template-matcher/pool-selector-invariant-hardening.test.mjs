import test from 'node:test';
import assert from 'node:assert/strict';

import { createTemplateSelector } from '../../src/template-matcher/selector.mjs';
import { computeShapeKeys } from '../../src/template-matcher/shape-key.mjs';

const spanShape = computeShapeKeys('<span class="num">1</span>');
const el = { tagName: 'span', html: '<span class="num">1</span>' };

function baseEntry(extra = {}) {
  return {
    templateId: 'entry',
    templateSourceId: 'src/e.ts:1:1',
    componentShapeKey: spanShape.componentShapeKey,
    tagShapeKey: spanShape.tagShapeKey,
    variantKeys: ['default'],
    ...extra,
  };
}

test('M1105: L1 downgrade result carries the same shape fields as a normal match', () => {
  const sel = createTemplateSelector({
    registryEntries: [baseEntry({
      intrinsicWidthIsolation: true,
      supportedSlotTypes: ['text'],
      textSlotCount: 2,
    })],
  });
  const downgraded = sel.matchElement(
    { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['only'] },
    { context: { target: 'text' } },
  );
  assert.equal(downgraded.matched, true);
  assert.equal(downgraded.tier, 2);
  assert.equal(downgraded.downgradeReason, 'l1-not-admitted');
  assert.equal(downgraded.componentShapeKey, spanShape.componentShapeKey);
  assert.equal(downgraded.tagShapeKey, spanShape.tagShapeKey);

  const admitted = sel.matchElement(
    { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['a', 'b'] },
    { context: { target: 'text' } },
  );
  assert.equal(admitted.tier, 1);
  assert.equal(admitted.componentShapeKey, downgraded.componentShapeKey);
  assert.equal(admitted.tagShapeKey, downgraded.tagShapeKey);
});

test('M1105: non-finite / non-integer slot counts never admit L1', () => {
  const textEl = { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['a', 'b'] };
  for (const badCount of [Number.NaN, Infinity, -Infinity, -1, 1.5]) {
    const sel = createTemplateSelector({
      registryEntries: [baseEntry({
        intrinsicWidthIsolation: true,
        supportedSlotTypes: ['text'],
        textSlotCount: badCount,
      })],
    });
    const res = sel.matchElement(textEl, { context: { target: 'text' } });
    assert.equal(res.matched, true, `count=${badCount} still matches structurally`);
    assert.equal(res.tier, 2, `count=${badCount} must not be admitted to L1`);
    assert.equal(res.downgradeReason, 'l1-not-admitted');
  }

  const sel = createTemplateSelector({
    registryEntries: [baseEntry({
      intrinsicWidthIsolation: true,
      supportedSlotTypes: ['text'],
      textSlotCount: 2,
    })],
  });
  // An invalid scalar expected count is ignored rather than compared:
  // a valid textSlots array still supplies the expected count...
  for (const badExpected of [Number.NaN, Infinity, 1.5]) {
    const res = sel.matchElement(
      { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['a', 'b'], textSlotCount: badExpected },
      { context: { target: 'text', textSlotCount: badExpected } },
    );
    assert.equal(res.tier, 1, `invalid expected=${badExpected} must fall through to the valid textSlots array`);
  }
  // ...and with no other count source it behaves as "no expected info",
  // which admits a positively declared candidate (pre-fix NaN compared
  // unequal to everything and always downgraded).
  const noInfo = sel.matchElement(
    { tagName: 'span', html: '<span class="num">1</span>', textSlotCount: Number.NaN },
    { context: { target: 'text' } },
  );
  assert.equal(noInfo.tier, 1, 'invalid expected with no other source behaves as no expected info');
  const ok = sel.matchElement(textEl, { context: { target: 'text' } });
  assert.equal(ok.tier, 1, 'valid matching counts still admit L1');
});

test('M1105: batch element counts ignore non-finite / negative / fractional values', () => {
  const sel = createTemplateSelector({ registryEntries: [baseEntry()] });
  const batch = sel.batchMatchSnapshot([
    { componentShapeKey: spanShape.componentShapeKey, elementCount: Infinity },
    { componentShapeKey: spanShape.componentShapeKey, elementCount: -3 },
    { componentShapeKey: spanShape.componentShapeKey, elementCount: Number.NaN },
    { componentShapeKey: spanShape.componentShapeKey, elementCount: 2.5 },
    { componentShapeKey: spanShape.componentShapeKey, elementCount: 4 },
  ]);
  assert.equal(batch.totalWrites, 5);
  assert.equal(batch.matchedWrites, 5);
  assert.equal(batch.parsedElementNodes, 4);
  assert.equal(batch.componentMatchedNodes, 4);
  assert.equal(batch.componentMatchedNodeShare, 1);
  assert.ok(Number.isFinite(batch.componentMatchedNodeShare));
});

test('M1105: function payloads with the same name but different bodies tie-break deterministically', () => {
  const fa = function handler() { return 1; };
  const fb = function handler() { return 2; };
  const mk = (fn) => ({
    templateId: '',
    componentShapeKey: spanShape.componentShapeKey,
    tagShapeKey: spanShape.tagShapeKey,
    variantKeys: ['default'],
    extra: fn,
  });
  const fwd = createTemplateSelector({ registryEntries: [mk(fa), mk(fb)] }).matchElement(el);
  const rev = createTemplateSelector({ registryEntries: [mk(fb), mk(fa)] }).matchElement(el);
  assert.equal(fwd.matched, true);
  assert.equal(rev.matched, true);
  assert.equal(
    fwd.template.extra(),
    rev.template.extra(),
    'same-name function payloads must not flip with registration order',
  );
});

test('M1105: exactTemplate still routes by source id even when shapes differ (documented contract)', () => {
  // The exactTemplate tier is an explicit source-id lookup: the caller named
  // the template, so a key mismatch against the element shape does not gate it
  // (existing tests pin this). Explicit element keys remain gated.
  const divShape = computeShapeKeys('<div class="item"><b>x</b></div>');
  const sel = createTemplateSelector({
    registryEntries: [{
      templateId: 'template-entry',
      templateSourceId: 'src/main.ts:303:21',
      componentShapeKey: 'cs_ffffffffffffffff',
      tagShapeKey: spanShape.tagShapeKey,
      variantKeys: ['v1'],
    }],
  });
  const bySource = sel.matchElement(el, {
    context: { templateSourceId: 'src/main.ts:303:21', variantKey: 'v1' },
  });
  assert.equal(bySource.matched, true);
  assert.equal(bySource.matchTier, 'exactTemplate');

  const byExplicitKey = sel.matchElement(
    { ...el, componentShapeKey: spanShape.componentShapeKey },
    { context: { templateSourceId: 'src/main.ts:303:21', variantKey: 'v1' } },
  );
  assert.equal(byExplicitKey.matched, false, 'explicit element key differing from the entry key must not route via exactTemplate');
  assert.equal(divShape.componentShapeKey.length > 0, true);
});
