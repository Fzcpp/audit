// M775: clip-path / resolvedClipPath / clipBox contract coverage in
// BoxExtras. Before this fix validateBoxExtrasRecord left clipPath
// value-unchecked (bad unit / degenerate polygon passed strict) and
// rejected the M745 resolvedClipPath/clipBox pair as undeclared fields in
// strict mode, so real resolver + normalizeBoxExtras + attached outputs
// could not validate. Mutation teeth: dropping the clip field validation
// turns the rejection tests red; dropping the BOX_EXTRAS_FIELDS entries
// turns the strict acceptance and self-check tests red.
import test from 'node:test';
import assert from 'node:assert/strict';

import * as air from '../../src/air-contracts/index.mjs';
import {
  BOX_EXTRAS_FIELDS,
  validateBoxExtrasRecord,
  validateClipBoxRecord,
  validateClipPathRecord,
  validateResolvedClipPathRecord,
} from '../../src/air-contracts/side-records.mjs';
import { validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { attachResolvedClipPath } from '../../src/air-assembly/clip-path.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseClipPath } from '../../src/air-style/values.mjs';
import { normalizeBoxExtras } from '../../src/air-runtime/render-plan.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VP = { width: 1000, height: 800 };
const LEN = (value, unit) => ({ type: 'length', value, unit });
const CALC = (expression) => ({ type: 'length', value: 0, unit: 'calc', expression });
const KW = (value) => ({ type: 'keyword', value });
const CENTER = { x: KW('center'), y: KW('center') };

test('M775 BOX_EXTRAS_FIELDS declares resolvedClipPath and clipBox', () => {
  assert.ok(BOX_EXTRAS_FIELDS.includes('clipPath'));
  assert.ok(BOX_EXTRAS_FIELDS.includes('resolvedClipPath'));
  assert.ok(BOX_EXTRAS_FIELDS.includes('clipBox'));
  // normalizeBoxExtras always emits the pair (null when unresolved)
  const normalized = normalizeBoxExtras({ objectFit: 'fill' });
  assert.equal(normalized.resolvedClipPath, null);
  assert.equal(normalized.clipBox, null);
  assert.deepEqual(validateBoxExtrasRecord(normalized, { strict: true }), { ok: true, errors: [] });
  assert.equal(validateBoxExtrasRecord({ resolvedClipPath: null, clipBox: null }, { strict: true }).ok, true);
});

test('M775 real parseClipPath outputs validate in strict mode (all four shapes)', () => {
  const shapes = [
    'polygon(0 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%)',
    'polygon(evenodd, 0 0, 10px 0, 0 10px)',
    'inset(10px 20% round 5px)',
    'inset(-5px)',
    'inset(10px round 5px / 6px)',
    'circle(50% at 50% 50%)',
    'circle(closest-side at top)',
    'circle(calc(50% - 2000px))',
    'ellipse(closest-corner farthest-side at 25% 50%)',
    'ellipse(10px 20%)',
  ];
  for (const css of shapes) {
    const parsed = parseClipPath(css);
    assert.ok(parsed, `producer must parse ${css}`);
    assert.deepEqual(validateClipPathRecord(parsed, { strict: true }), { ok: true, errors: [] }, css);
    assert.equal(validateBoxExtrasRecord({ clipPath: parsed }, { strict: true }).ok, true, css);
  }
  assert.equal(validateClipPathRecord(null).ok, true);
  assert.equal(validateClipPathRecord(undefined).ok, true);
  assert.equal(validateBoxExtrasRecord({ clipPath: null }, { strict: true }).ok, true);
});

test('M775 clipPath rejection matrix mirrors the producer grammar', () => {
  const badUnit = {
    type: 'polygon',
    points: [
      { x: LEN(1, 'zz'), y: LEN(0, 'px') },
      { x: LEN(0, 'px'), y: LEN(0, 'px') },
      { x: LEN(0, 'px'), y: LEN(1, 'px') },
    ],
  };
  const badUnitResult = validateBoxExtrasRecord({ clipPath: badUnit }, { strict: true });
  assert.equal(badUnitResult.ok, false, 'unknown length unit must fail');
  assert.match(badUnitResult.errors.join(' '), /clipPath\.points\[0\]\.x\.unit/);

  const degenerate = { type: 'polygon', fillRule: 'bogus', points: [{ x: LEN(0, 'px'), y: LEN(0, 'px') }] };
  const degenerateResult = validateBoxExtrasRecord({ clipPath: degenerate });
  assert.equal(degenerateResult.ok, false);
  assert.match(degenerateResult.errors.join(' '), /fillRule/);
  assert.match(degenerateResult.errors.join(' '), /at least 3 points/);

  // negative radii (plain and provably-negative calc) fail; negative offsets/points pass
  assert.equal(validateClipPathRecord({ type: 'circle', radius: LEN(-5, 'px'), position: CENTER }).ok, false);
  assert.equal(validateClipPathRecord({ type: 'circle', radius: CALC('calc(-10px)'), position: CENTER }).ok, false);
  assert.equal(validateClipPathRecord({ type: 'ellipse', radiusX: LEN(10, 'px'), radiusY: LEN(-1, 'px'), position: CENTER }).ok, false);
  assert.equal(validateClipPathRecord({ type: 'inset', top: LEN(-5, 'px'), right: LEN(0, 'px'), bottom: LEN(0, 'px'), left: LEN(0, 'px'), round: null }).ok, true, 'negative inset offsets enlarge legally');
  // calc carrier shape: value must be 0 with a valid expression
  assert.equal(validateClipPathRecord({ type: 'circle', radius: { type: 'length', value: 5, unit: 'calc', expression: 'calc(10px)' }, position: CENTER }).ok, false);
  assert.equal(validateClipPathRecord({ type: 'circle', radius: CALC('garbage(('), position: CENTER }).ok, false);
  assert.equal(validateClipPathRecord({ type: 'circle', radius: { type: 'length', value: 0, unit: 'calc' }, position: CENTER }).ok, false);
  // unknown shape type / non-object / bare string fail (producer never emits them)
  assert.equal(validateClipPathRecord({ type: 'path', d: 'M0 0' }).ok, false);
  assert.equal(validateClipPathRecord('circle(10px)').ok, false);
  assert.equal(validateClipPathRecord([{ type: 'circle' }]).ok, false);
  // strict-only unknown fields; non-strict tolerates
  const withExtra = { type: 'circle', radius: LEN(10, 'px'), position: CENTER, bogus: 1 };
  assert.equal(validateClipPathRecord(withExtra).ok, true);
  assert.equal(validateClipPathRecord(withExtra, { strict: true }).ok, false);
  const pxWithExpr = LEN(10, 'px'); pxWithExpr.expression = 'calc(10px)';
  assert.equal(validateClipPathRecord({ type: 'circle', radius: pxWithExpr, position: CENTER }).ok, true, 'non-strict tolerates stray expression');
  assert.equal(validateClipPathRecord({ type: 'circle', radius: pxWithExpr, position: CENTER }, { strict: true }).ok, false, 'strict rejects expression on non-calc length');
  // hostile inputs never throw and fail closed
  const bomb = { type: 'polygon' };
  Object.defineProperty(bomb, 'points', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateClipPathRecord(bomb).ok, false);
  assert.equal(validateClipPathRecord(new Map()).ok, false);
});

test('M775 resolvedClipPath/clipBox validators accept assembly output and reject bad geometry', () => {
  const box = { x: 10, y: 20, w: 100, h: 40 };
  const ctx = { fontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } };
  for (const css of ['polygon(0 0, 100% 0, 0 100%)', 'inset(10px round 80px)', 'circle(calc(50% - 2000px))', 'ellipse(closest-corner closest-corner at 25% 50%)']) {
    const extras = attachResolvedClipPath({ clipPath: parseClipPath(css) }, box, ctx);
    assert.ok(extras.resolvedClipPath, `${css} must resolve`);
    assert.deepEqual(validateResolvedClipPathRecord(extras.resolvedClipPath, { strict: true }), { ok: true, errors: [] }, css);
    assert.deepEqual(validateClipBoxRecord(extras.clipBox, { strict: true }), { ok: true, errors: [] }, css);
    assert.equal(validateBoxExtrasRecord(extras, { strict: true }).ok, true, `${css} attached extras must strict-validate`);
    // normalized form (render-plan clone) also validates
    assert.equal(validateBoxExtrasRecord(normalizeBoxExtras(extras), { strict: true }).ok, true, `${css} normalized extras must strict-validate`);
  }
  assert.equal(validateResolvedClipPathRecord({ type: 'circle', center: { x: 0, y: 0 }, radius: -1 }).ok, false);
  assert.equal(validateResolvedClipPathRecord({ type: 'circle', center: { x: NaN, y: 0 }, radius: 1 }).ok, false);
  assert.equal(validateResolvedClipPathRecord({ type: 'polygon', fillRule: 'nonzero', points: [{ x: 0, y: 0 }] }).ok, false);
  assert.equal(validateResolvedClipPathRecord({ type: 'inset', rect: { x: 0, y: 0, w: 10 }, round: null }).ok, false);
  assert.equal(validateResolvedClipPathRecord({ type: 'path' }).ok, false);
  assert.equal(validateResolvedClipPathRecord(null).ok, true);
  assert.equal(validateClipBoxRecord({ x: 0, y: 0, w: 0, h: 10 }).ok, false, 'zero-width clipBox cannot be a resolve target box');
  assert.equal(validateClipBoxRecord({ x: 0, y: 0, w: 10 }).ok, false);
  assert.equal(validateClipBoxRecord(null).ok, true);
  // hostile resolved input fails closed, never throws
  const bomb = { type: 'circle', radius: 1 };
  Object.defineProperty(bomb, 'center', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateResolvedClipPathRecord(bomb).ok, false);
  assert.equal(validateBoxExtrasRecord({ resolvedClipPath: { type: 'circle', center: { x: 0, y: 0 }, radius: -2 } }).ok, false);
  assert.equal(validateBoxExtrasRecord({ clipBox: { x: 0, y: 0, w: -1, h: 5 } }).ok, false);
});

test('M775 real resolver getBoxExtras with clip-path validates in strict mode', () => {
  const node = el('div', { className: 'clippy' });
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.clippy',
    declarations: { 'clip-path': 'polygon(0 0, 100% calc(100% - 14px), 0 100%)' },
  }]);
  resolver.resolveTree(doc([node]), { viewport: VP });
  const raw = resolver.getBoxExtras(node);
  assert.ok(raw && raw.clipPath && raw.clipPath.type === 'polygon');
  assert.deepEqual(validateBoxExtrasRecord(raw, { strict: true }), { ok: true, errors: [] });
  assert.equal(validateBoxExtrasRecord(normalizeBoxExtras(raw), { strict: true }).ok, true);
});

test('M775 self-check pins resolvedClipPath/clipBox declarations and canonical clip shapes', () => {
  for (const dropped of ['resolvedClipPath', 'clipBox']) {
    const mutated = validateSideRecordContracts({
      boxExtrasFields: BOX_EXTRAS_FIELDS.filter((f) => f !== dropped),
    });
    assert.equal(mutated.ok, false, `dropping ${dropped} must fail the self-check`);
    assert.match(mutated.errors.join(' '), new RegExp(`BOX_EXTRAS_FIELDS must declare ${dropped}`));
  }
  const noClipValidator = validateSideRecordContracts({
    validators: { validateClipPathRecord: () => ({ ok: false, errors: ['injected'] }) },
  });
  assert.equal(noClipValidator.ok, false);
  assert.match(noClipValidator.errors.join(' '), /validateClipPathRecord/);
  const noResolvedValidator = validateSideRecordContracts({
    validators: { validateResolvedClipPathRecord: () => ({ ok: false, errors: ['injected'] }) },
  });
  assert.equal(noResolvedValidator.ok, false);
  assert.match(noResolvedValidator.errors.join(' '), /validateResolvedClipPathRecord/);
  assert.equal(validateSideRecordContracts().ok, true);
  assert.equal(air.validateAllContracts().ok, true);
  assert.equal(typeof air.validateClipPathRecord, 'function');
  assert.equal(typeof air.validateResolvedClipPathRecord, 'function');
  assert.equal(typeof air.validateClipBoxRecord, 'function');
});
