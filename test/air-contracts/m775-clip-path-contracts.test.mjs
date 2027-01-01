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
import { readFileSync } from 'node:fs';

import * as air from '../../src/air-contracts/index.mjs';
import {
  BOX_EXTRAS_FIELDS,
  CLIP_GEOMETRY_FIELDS,
  validateBoxExtrasRecord,
  validateClipBoxRecord,
  validateClipGeometryRecord,
  validateClipPathRecord,
  validateResolvedClipPathRecord,
} from '../../src/air-contracts/side-records.mjs';
import { validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { attachResolvedClipPath } from '../../src/air-assembly/clip-path.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { normalizeStyleRecordV2Only } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { normalizeBoxExtras } from '../../src/air-runtime/render-plan-style.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseClipPath = (text, options) => adapter.parseClipPath(text, options);

const VP = { width: 1000, height: 800 };
const LEN = (value, unit) => ({ type: 'length', value, unit });
const CALC = (expression) => ({ type: 'length', value: 0, unit: 'calc', expression });
const KW = (value) => ({ type: 'keyword', value });
const CENTER = { x: KW('center'), y: KW('center') };

test('M775 BOX_EXTRAS_FIELDS declares clipPath; M240 moves resolvedClipPath/clipBox to the computed channel', () => {
  assert.ok(BOX_EXTRAS_FIELDS.includes('clipPath'));
  assert.equal(BOX_EXTRAS_FIELDS.includes('resolvedClipPath'), false, 'resolvedClipPath is not a BoxExtras field (M240)');
  assert.equal(BOX_EXTRAS_FIELDS.includes('clipBox'), false, 'clipBox is not a BoxExtras field (M240)');
  assert.deepEqual([...CLIP_GEOMETRY_FIELDS], ['resolvedClipPath', 'clipBox']);
  // normalizeBoxExtras no longer emits the computed geometry pair
  const normalized = normalizeBoxExtras({ objectFit: 'fill' });
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'resolvedClipPath'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'clipBox'), false);
  assert.deepEqual(validateBoxExtrasRecord(normalized, { strict: true }), { ok: true, errors: [] });
  // retired names fail strict BoxExtras validation; the composed record carries them as the computed channel
  assert.equal(validateBoxExtrasRecord({ resolvedClipPath: null, clipBox: null }, { strict: true }).ok, false);
  assert.deepEqual(validateBoxExtrasRecord({ clipPath: null }, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateClipGeometryRecord({ resolvedClipPath: null, clipBox: null }, { strict: true }), { ok: true, errors: [] });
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
    assert.deepEqual(validateClipGeometryRecord({ resolvedClipPath: extras.resolvedClipPath, clipBox: extras.clipBox }, { strict: true }), { ok: true, errors: [] }, css);
    // attached record: the pair is the explicit computed channel, not BoxExtras fields
    const { resolvedClipPath: _resolved, clipBox: _box, ...boxFields } = extras;
    assert.equal(validateBoxExtrasRecord(boxFields, { strict: true }).ok, true, `${css} box fields must strict-validate`);
    assert.equal(validateBoxExtrasRecord(extras, { strict: true }).ok, false, `${css} attached geometry is not a BoxExtras field`);
    // normalized form (render-plan clone) drops the pair and validates
    const normalizedExtras = normalizeBoxExtras(extras);
    assert.equal(Object.prototype.hasOwnProperty.call(normalizedExtras, 'resolvedClipPath'), false);
    assert.equal(validateBoxExtrasRecord(normalizedExtras, { strict: true }).ok, true, `${css} normalized extras must strict-validate`);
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
  assert.equal(validateClipGeometryRecord({ resolvedClipPath: { type: 'circle', center: { x: 0, y: 0 }, radius: -2 } }).ok, false);
  assert.equal(validateClipGeometryRecord({ clipBox: { x: 0, y: 0, w: -1, h: 5 } }).ok, false);
  assert.equal(validateClipGeometryRecord({ resolvedClipPath: { type: 'circle', center: { x: 0, y: 0 }, radius: 1 }, bogus: 1 }, { strict: true }).ok, false, 'strict closes the computed channel shape');
  assert.equal(validateClipGeometryRecord({ resolvedClipPath: { type: 'circle', center: { x: 0, y: 0 }, radius: 1 }, bogus: 1 }).ok, true, 'non-strict tolerates unknown keys');
  assert.equal(validateClipGeometryRecord('bogus').ok, false);
  assert.equal(validateBoxExtrasRecord({ resolvedClipPath: { type: 'circle', center: { x: 0, y: 0 }, radius: -2 } }, { strict: true }).ok, false);
  assert.equal(validateBoxExtrasRecord({ clipBox: { x: 0, y: 0, w: -1, h: 5 } }, { strict: true }).ok, false);
});

// The base fixture is a calc() polygon. The kernel v2 row + clip side table
// keep the calc token verbatim, so the canonical v2 record and its BoxExtras
// projection strict-validate. getComputedBox() decodes the same row through
// clipLengthToken, which maps SIDE_V2_UNIT.linear (8) back to exact '%' /
// 'calc(...)' length tokens; the subtest below asserts the decoded point[1].y
// value directly.
test('M775 real kernel StyleRecord v2 calc clip-path validates in strict mode', () => {
  const css = 'polygon(0 0, 100% calc(100% - 14px), 0 100%)';
  const node = el('div', { className: 'clippy' });
  const h = createKernelTestHarness([{
    selector: '.clippy',
    declarations: { 'clip-path': css },
  }]);
  try {
    const res = h.resolveTree(doc([node]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolves calc polygon clip-path');
    const normalized = normalizeStyleRecordV2Only({
      words: h.getStyleRecordV2(node),
      tables: h.getStyleRecordV2SideTables(),
    });
    assert.equal(normalized.clipPath.type, 'polygon');
    assert.deepEqual(
      normalized.clipPath.points[1].y,
      { type: 'length', value: 0, unit: 'calc', expression: 'calc(100% - 14px)' },
      'kernel v2 clip side row keeps the calc point token',
    );
    assert.deepEqual(validateClipPathRecord(normalized.clipPath, { strict: true }), { ok: true, errors: [] });
    const boxExtras = {};
    for (const field of BOX_EXTRAS_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(normalized, field)) boxExtras[field] = normalized[field];
    }
    assert.deepEqual(validateBoxExtrasRecord(boxExtras, { strict: true }), { ok: true, errors: [] }, 'kernel v2 record BoxExtras projection');
    assert.equal(validateBoxExtrasRecord(normalizeBoxExtras({ clipPath: normalized.clipPath }), { strict: true }).ok, true);
  } finally {
    h.dispose();
  }
});

test('M775 kernel getComputedBox calc clip-path points decode to length tokens', () => {
  const node = el('div', { className: 'clippy' });
  const h = createKernelTestHarness([{
    selector: '.clippy',
    declarations: { 'clip-path': 'polygon(0 0, 100% calc(100% - 14px), 0 100%)' },
  }]);
  try {
    const res = h.resolveTree(doc([node]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolves calc polygon clip-path');
    const raw = h.getComputedBox(node);
    assert.ok(raw && raw.clipPath && raw.clipPath.type === 'polygon');
    assert.equal(raw.clipPath.points.length, 3, 'calc polygon keeps all three points');
    assert.deepEqual(
      raw.clipPath.points[1],
      {
        x: { type: 'length', value: 100, unit: '%' },
        y: { type: 'length', value: 0, unit: 'calc', expression: 'calc(100% - 14px)' },
      },
      'point[1] decodes to the exact percentage/calc length tokens from the clip row',
    );
    for (const [index, point] of raw.clipPath.points.entries()) {
      assert.ok(point.x, `points[${index}].x must decode`);
      assert.ok(point.y, `points[${index}].y must decode`);
    }
    assert.deepEqual(
      validateBoxExtrasRecord({ clipPath: raw.clipPath }, { strict: true }),
      { ok: true, errors: [] },
      `computedBox clipPath ${JSON.stringify(raw.clipPath)} must strict-validate`,
    );
    assert.equal(validateBoxExtrasRecord(normalizeBoxExtras({ clipPath: raw.clipPath }), { strict: true }).ok, true);
  } finally {
    h.dispose();
  }
});

test('M775 self-check pins clipPath declaration, retired clip geometry and canonical clip shapes', () => {
  const missingClip = validateSideRecordContracts({
    boxExtrasFields: BOX_EXTRAS_FIELDS.filter((f) => f !== 'clipPath'),
  });
  assert.equal(missingClip.ok, false, 'dropping clipPath must fail the self-check');
  assert.match(missingClip.errors.join(' '), /BOX_EXTRAS_FIELDS must declare clipPath/);
  for (const retired of ['resolvedClipPath', 'clipBox']) {
    const mutated = validateSideRecordContracts({
      boxExtrasFields: [...BOX_EXTRAS_FIELDS, retired],
    });
    assert.equal(mutated.ok, false, `re-declaring ${retired} must fail the self-check`);
    assert.match(mutated.errors.join(' '), new RegExp(`BOX_EXTRAS_FIELDS must not declare retired ${retired}`));
  }
  for (const [fnName, pattern] of [
    ['validateClipPathRecord', /validateClipPathRecord/],
    ['validateResolvedClipPathRecord', /validateResolvedClipPathRecord/],
    ['validateClipGeometryRecord', /validateClipGeometryRecord/],
  ]) {
    const broken = validateSideRecordContracts({
      validators: { [fnName]: () => ({ ok: false, errors: ['injected'] }) },
    });
    assert.equal(broken.ok, false, `${fnName} injection must fail self-check`);
    assert.match(broken.errors.join(' '), pattern);
  }
  assert.equal(validateSideRecordContracts().ok, true);
  assert.equal(air.validateAllContracts().ok, true);
  assert.equal(typeof air.validateClipPathRecord, 'function');
  assert.equal(typeof air.validateResolvedClipPathRecord, 'function');
  assert.equal(typeof air.validateClipBoxRecord, 'function');
  assert.equal(typeof air.validateClipGeometryRecord, 'function');
});
