// M240 BoxExtras Wave C contract retirement:
// - BOX_EXTRAS_FIELDS declares the 18 live fields (incl. clipPath);
// - the 9 retired names (resolvedClipPath/clipBox -> explicit clip geometry
//   channel; tableLayout/borderCollapse/borderSpacing/captionSide/emptyCells ->
//   tableStyle record; backgroundSize/backgroundPosition -> backgroundLayers
//   row) fail strict BoxExtras validation as unknown fields;
// - validateClipGeometryRecord validates the composed channel and closes its
//   shape in strict mode;
// - validate.mjs required list pins clipPath (mutation check in m775 also
//   covers it) and self-check rejects re-declaring any retired name.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BOX_EXTRAS_FIELDS,
  CLIP_GEOMETRY_FIELDS,
  RETIRED_BOX_EXTRAS_FIELDS,
  validateBoxExtrasRecord,
  validateClipGeometryRecord,
} from '../../src/air-contracts/side-records.mjs';
import { validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { normalizeBoxExtras } from '../../src/air-runtime/render-plan-style.mjs';

const LIVE_FIELDS = [
  'objectFit', 'objectPosition', 'clipPath', 'filter', 'backdropFilter', 'fontVariantNumeric',
  'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap', 'boxShadow', 'textShadow',
  'animation', 'transition', 'backgroundClip', 'textFillColor', 'textStroke', 'backgroundLayers',
];
const RETIRED = [
  'resolvedClipPath', 'clipBox', 'tableLayout', 'borderCollapse', 'borderSpacing',
  'captionSide', 'emptyCells', 'backgroundSize', 'backgroundPosition',
];

test('M240 BOX_EXTRAS_FIELDS holds exactly the 18 live fields and lists the 9 retired names', () => {
  assert.deepEqual([...BOX_EXTRAS_FIELDS], LIVE_FIELDS);
  assert.deepEqual([...RETIRED_BOX_EXTRAS_FIELDS], RETIRED);
  assert.ok(BOX_EXTRAS_FIELDS.includes('clipPath'), 'clipPath stays a declared BoxExtras field');
  for (const retired of RETIRED) {
    assert.equal(BOX_EXTRAS_FIELDS.includes(retired), false, `${retired} is retired`);
    assert.equal(RETIRED_BOX_EXTRAS_FIELDS.includes(retired), true, `${retired} listed as retired`);
  }
  assert.deepEqual([...CLIP_GEOMETRY_FIELDS], ['resolvedClipPath', 'clipBox']);
});

test('M240 retired BoxExtras fields fail strict validation and never appear on normalized extras', () => {
  for (const field of RETIRED) {
    const strict = validateBoxExtrasRecord({ [field]: null }, { strict: true });
    assert.equal(strict.ok, false, `${field} fails strict validation`);
    assert.match(strict.errors.join(' '), new RegExp(`boxExtras\\.${field} is not a declared field`));
    // Non-strict tolerates unknown fields by contract design (documented), but
    // normalizeBoxExtras still drops the retired name from its output shape.
    assert.equal(validateBoxExtrasRecord({ [field]: null }).ok, true, `${field} non-strict unknown tolerance pinned`);
  }
  const legacy = {
    objectFit: 'cover',
    resolvedClipPath: { type: 'circle', center: { x: 0, y: 0 }, radius: 1 },
    clipBox: { x: 0, y: 0, w: 10, h: 10 },
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '2px 4px',
    captionSide: 'bottom',
    emptyCells: 'hide',
    backgroundSize: 'cover',
    backgroundPosition: 'center top',
  };
  const normalized = normalizeBoxExtras(legacy);
  for (const field of RETIRED) {
    assert.equal(Object.prototype.hasOwnProperty.call(normalized, field), false, `normalizeBoxExtras drops ${field}`);
  }
  assert.equal(normalized.objectFit, 'cover');
  assert.deepEqual(validateBoxExtrasRecord(normalized, { strict: true }), { ok: true, errors: [] });
});

test('M240 clip geometry computed channel validates, closes in strict mode and fails closed on hostile input', () => {
  const resolved = { type: 'polygon', fillRule: 'nonzero', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }] };
  const clipBox = { x: 0, y: 0, w: 100, h: 40 };
  assert.deepEqual(validateClipGeometryRecord(null, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateClipGeometryRecord(undefined, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateClipGeometryRecord({}, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateClipGeometryRecord({ resolvedClipPath: null, clipBox: null }, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateClipGeometryRecord({ resolvedClipPath: resolved, clipBox }, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateClipGeometryRecord({ resolvedClipPath: resolved }, { strict: true }), { ok: true, errors: [] });
  // unknown keys (including BoxExtras names) close in strict mode
  const withExtra = validateClipGeometryRecord({ resolvedClipPath: resolved, clipBox, clipPath: null }, { strict: true });
  assert.equal(withExtra.ok, false);
  assert.match(withExtra.errors.join(' '), /clipGeometry\.clipPath is not a declared field/);
  assert.equal(validateClipGeometryRecord({ resolvedClipPath: resolved, clipBox, clipPath: null }).ok, true);
  // bad shapes
  assert.equal(validateClipGeometryRecord('circle').ok, false);
  assert.equal(validateClipGeometryRecord({ resolvedClipPath: { type: 'path' } }).ok, false);
  assert.equal(validateClipGeometryRecord({ clipBox: { x: 0, y: 0, w: 0, h: 10 } }).ok, false);
  assert.equal(validateClipGeometryRecord({ clipBox: { x: 0, y: 0, w: 10, h: NaN } }).ok, false);
  // hostile getters propagate exceptions fail-closed (ADR-037)
  const bomb = { type: 'circle', radius: 1 };
  Object.defineProperty(bomb, 'center', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => validateClipGeometryRecord({ resolvedClipPath: bomb }), /boom/);
  const hostile = {};
  Object.defineProperty(hostile, 'clipBox', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => validateClipGeometryRecord(hostile), /boom/);
});

test('M240 contract self-check accepts the retired table and rejects any re-declaration', () => {
  assert.equal(validateSideRecordContracts().ok, true);
  for (const retired of RETIRED) {
    const mutated = validateSideRecordContracts({ boxExtrasFields: [...BOX_EXTRAS_FIELDS, retired] });
    assert.equal(mutated.ok, false, `${retired} must not be re-declared`);
    assert.match(mutated.errors.join(' '), new RegExp(`BOX_EXTRAS_FIELDS must not declare retired ${retired}`));
  }
  const missingClip = validateSideRecordContracts({
    boxExtrasFields: BOX_EXTRAS_FIELDS.filter((field) => field !== 'clipPath'),
  });
  assert.equal(missingClip.ok, false, 'clipPath must be in the validate.mjs required list');
  assert.match(missingClip.errors.join(' '), /BOX_EXTRAS_FIELDS must declare clipPath/);
});
