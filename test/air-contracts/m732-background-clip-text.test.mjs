import test from 'node:test';
import assert from 'node:assert/strict';
import { BOX_EXTRAS_FIELDS, validateBoxExtrasRecord } from '../../src/air-contracts/side-records.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { doc, el } from '../air-style/helpers.mjs';
const VP = { width: 1000, height: 800 };

test('M732 BoxExtras contract declares and validates backgroundClip/textFillColor', () => {
  const good = validateBoxExtrasRecord({ backgroundClip: 'text', textFillColor: [0, 0, 0, 0] }, { strict: true });
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  assert.equal(validateBoxExtrasRecord({ backgroundClip: 'text', textFillColor: { r: 0, g: 0, b: 0, a: 0 } }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ backgroundClip: 'bogus' }).ok, false);
  assert.equal(validateBoxExtrasRecord({ backgroundClip: 3 }).ok, false);
  assert.equal(validateBoxExtrasRecord({ textFillColor: [0, 0, 0] }).ok, true);
  assert.equal(validateBoxExtrasRecord({ textFillColor: [0, 0, 0, 2] }).ok, false);
  assert.equal(validateBoxExtrasRecord({ textFillColor: 'red' }).ok, false);
  assert.equal(validateBoxExtrasRecord({ textFillColor: null }).ok, true);
  assert.ok(BOX_EXTRAS_FIELDS.includes('backgroundClip'));
  assert.ok(BOX_EXTRAS_FIELDS.includes('textFillColor'));
  // kernel computed box carries backgroundClip:'text' and the transparent textFillColor
  const node = el('h1', { className: 'logo' });
  const h = createKernelTestHarness([
    { selector: '.logo', declarations: { 'background-clip': 'text', '-webkit-text-fill-color': 'transparent' } },
  ]);
  try {
    const res = h.resolveTree(doc([node]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolves background-clip:text via rev3 extras');
    const box = h.getComputedBox(node);
    assert.equal(box.backgroundClip, 'text');
    assert.deepEqual(box.textFillColor, [0, 0, 0, 0]);
    assert.equal(
      validateBoxExtrasRecord({ backgroundClip: box.backgroundClip, textFillColor: box.textFillColor }, { strict: true }).ok,
      true,
    );
  } finally {
    h.dispose();
  }
});
