import test from 'node:test';
import assert from 'node:assert/strict';
import { BOX_EXTRAS_FIELDS, validateBoxExtrasRecord } from '../../src/air-contracts/side-records.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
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
  // resolver output shape validates in strict mode
  const node = el('h1', { className: 'logo' });
  const r = new StyleResolver();
  r.setRules([{ selector: '.logo', declarations: { 'background-clip': 'text', '-webkit-text-fill-color': 'transparent' } }]);
  r.resolveTree(doc([node]), { viewport: VP });
  assert.equal(validateBoxExtrasRecord(r.getBoxExtras(node), { strict: true }).ok, true);
});
