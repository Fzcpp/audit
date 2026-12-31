// M833: token-form transform-origin + resolved-clip strict closure.
// (1) BoxExtras.transformOrigin token axes were only checked as non-empty
// strings, so {x:'bogus',y:'junk',z:'nope'}, degree tokens, garbage calc,
// keyword z and wrong-axis keywords all passed strict validation. The
// contract now mirrors the two real producer channels: resolver
// parseTransformOrigin (keywords folded to 0%/50%/100%, length tokens kept
// verbatim, calc +/- must be space-separated) and air-runtime
// normalizeTransformOriginRecord (keyword strings kept verbatim, missing
// axis filled with '50%', numeric pixels kept). Axis rules follow the
// normalize channel grammar (x: left|right|center, y: top|bottom|center),
// which is a superset of the resolver folded output. Two parity limits are
// pinned explicitly (review round 1): math tokens mirror the resolver only
// for length-result expressions — unitless calc results (calc(100),
// clamp(1,2,3), calc(1 + 2)) are rejected here although the resolver keeps
// them, because CSS length-percentage cannot be a bare number and the
// consumer (resolveOriginAxisPx) falls back to the default origin for
// them; and the normalize channel's pixel-axes + z hybrid
// ({x:10,y:20,z:'5px'} / z:null) is accepted (pixel axes + valid z token).
// (2) Resolved polygon points / circle+ellipse centers accepted undeclared
// fields in strict mode while the resolved inset rect rejected them.
// (3) Over-inset resolved rects (negative w/h) stay legal: the assembly
// producer emits them verbatim for oversized insets, so the contract must
// not invent a w/h>0 rule there (clipBox keeps its >0 rule).
// Mutation teeth: loosening the axis check turns the rejection matrix red;
// dropping the point/center closure turns the strict-closure test red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  validateBoxExtrasRecord,
  validateClipGeometryRecord,
  validateResolvedClipPathRecord,
  validateTransformOriginRecord,
} from '../../src/air-contracts/side-records.mjs';
import { attachResolvedClipPath, resolveClipPathForBox } from '../../src/air-assembly/clip-path.mjs';
import { parseTransformOrigin } from '../../src/air-style/transform-origin.mjs';
import { multiplyMatrices as leafMultiplyMatrices } from '../../src/air-contracts/transform-parse.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { normalizeBoxExtras, normalizeTransformOriginRecord } from '../../src/air-runtime/render-plan-style.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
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

function kernelOrigin(css) {
  const node = el('div', { className: 'x' });
  const h = createKernelTestHarness([{ selector: '.x', declarations: { 'transform-origin': css } }]);
  try {
    const res = h.resolveTree(doc([node]), { viewport: VP });
    if (res.nodeErrors.length > 0) return undefined;
    const box = h.getComputedBox(node);
    return box ? box.transformOrigin : undefined;
  } finally {
    h.dispose();
  }
}

test('M833 parseTransformOrigin leaf outputs strict-validate (folded keywords + verbatim lengths)', () => {
  const inputs = [
    'left top', '50% 50%', '10px 20px', 'center', '10px', 'top', 'bottom',
    '0 0', '-10px -5px', '.5em 1.5rem', '10vh 10vw', '10PX 20px',
    'calc(100% - 10px) 50%', 'calc(100% - 10px) calc(50% - 5px)',
    'clamp(10px,50%,100px) 50%', 'min(10px,50%) 50%', 'CALC(100% - 10px) 50%',
    'center top', 'top center', 'left center', 'center left', 'right center',
    'bottom center', 'center 10px', '10px center',
    '10px 20px 30px', 'left top 5px', '10px 20px calc(1px + 2px)',
    'calc(100% - 10px) 50% 5px',
  ];
  for (const css of inputs) {
    const parsed = parseTransformOrigin(css);
    assert.ok(parsed, `producer must parse ${css}`);
    const record = { transformOrigin: parsed };
    assert.deepEqual(validateBoxExtrasRecord(record, { strict: true }), { ok: true, errors: [] }, `${css} -> ${JSON.stringify(parsed)}`);
    // normalized channel keeps these shapes too (normalizeBoxExtras routes
    // the token form through normalizeTransformOriginRecord)
    assert.equal(validateBoxExtrasRecord(normalizeBoxExtras({ transformOrigin: parsed }), { strict: true }).ok, true, `normalized ${css}`);
  }
  // Kernel computed transform-origin: CSS-spec folded keywords and resolved
  // lengths (keywords fold to 0%/50%/100%, plain lengths stay as written and
  // f32-fold like calc(1px + 2px) -> 3px). CSS literals here, never a JS
  // resolver oracle. The six linear-unit axes from the base input list
  // (calc/clamp/min) are pinned in the TODO test below: the kernel side row
  // carries them as SIDE_V2_UNIT.linear (8) and the computed-box decoder has
  // no mapping for that unit.
  const kernelCases = [
    ['left top', { x: '0%', y: '0%', z: null }],
    ['50% 50%', { x: '50%', y: '50%', z: null }],
    ['10px 20px', { x: '10px', y: '20px', z: null }],
    ['center', { x: '50%', y: '50%', z: null }],
    ['10px', { x: '10px', y: '50%', z: null }],
    ['top', { x: '50%', y: '0%', z: null }],
    ['bottom', { x: '50%', y: '100%', z: null }],
    ['0 0', { x: '0px', y: '0px', z: null }],
    ['-10px -5px', { x: '-10px', y: '-5px', z: null }],
    ['.5em 1.5rem', { x: '0.5em', y: '1.5rem', z: null }],
    ['10vh 10vw', { x: '10vh', y: '10vw', z: null }],
    ['10PX 20px', { x: '10px', y: '20px', z: null }],
    ['center top', { x: '50%', y: '0%', z: null }],
    ['top center', { x: '50%', y: '0%', z: null }],
    ['left center', { x: '0%', y: '50%', z: null }],
    ['center left', { x: '0%', y: '50%', z: null }],
    ['right center', { x: '100%', y: '50%', z: null }],
    ['bottom center', { x: '50%', y: '100%', z: null }],
    ['center 10px', { x: '50%', y: '10px', z: null }],
    ['10px center', { x: '10px', y: '50%', z: null }],
    ['10px 20px 30px', { x: '10px', y: '20px', z: '30px' }],
    ['left top 5px', { x: '0%', y: '0%', z: '5px' }],
    ['10px 20px calc(1px + 2px)', { x: '10px', y: '20px', z: '3px' }],
  ];
  for (const [css, expected] of kernelCases) {
    const viaKernel = kernelOrigin(css);
    assert.deepEqual(viaKernel, expected, `${css} kernel computed origin`);
    assert.equal(validateBoxExtrasRecord({ transformOrigin: viaKernel }, { strict: true }).ok, true, css);
  }
  // Parity limit (F2): the leaf parser also keeps unitless calc results as
  // length tokens, but they are invalid CSS length-percentages and the
  // consumer falls back to the default origin for them, so the contract
  // rejects them on purpose.
  for (const css of ['calc(100) 50%', 'clamp(1,2,3) 50%', 'calc(1 + 2) 50%', '10px 20px calc(100)']) {
    const parsed = parseTransformOrigin(css);
    assert.ok(parsed, `leaf keeps unitless calc token: ${css}`);
    assert.equal(validateBoxExtrasRecord({ transformOrigin: parsed }, { strict: true }).ok, false, `${css} -> ${JSON.stringify(parsed)} must fail`);
    assert.equal(validateBoxExtrasRecord({ transformOrigin: parsed }).ok, false, `${css} must fail in non-strict mode too`);
  }
});

test('M833 kernel computed transform-origin for linear-unit axes strict-validates as BoxExtras', {
  todo: 'kernel-resolver sideLengthCss has no SIDE_V2_UNIT.linear (8) mapping: calc(...) transform-origin axes decode to null on getComputedBox, clamp()/min() axes throw STYLE_KERNEL_RESOLVER_NODE_NON_REPRESENTABLE at resolveTree, and normalizeStyleRecordV2Only rejects the transforms row as INVALID_TRANSFORM_ROW — tracked by SR-LIN',
}, () => {
  // Every linear-unit input from the base resolver list: the kernel must
  // produce a strict-valid transform-origin record with non-null x/y tokens
  // (the base resolver channel did, via parseTransformOrigin's verbatim calc
  // tokens). The leaf parser still covers these strings in the first test.
  const linearCases = [
    'calc(100% - 10px) 50%',
    'calc(100% - 10px) calc(50% - 5px)',
    'clamp(10px,50%,100px) 50%',
    'min(10px,50%) 50%',
    'CALC(100% - 10px) 50%',
    'calc(100% - 10px) 50% 5px',
  ];
  for (const css of linearCases) {
    const viaKernel = kernelOrigin(css);
    assert.ok(viaKernel, `${css} must yield a kernel computed transform-origin`);
    assert.equal(validateBoxExtrasRecord({ transformOrigin: viaKernel }, { strict: true }).ok, true, `${css} -> ${JSON.stringify(viaKernel)}`);
  }
});

test('M833 normalizeTransformOriginRecord keyword/pixel outputs strict-validate; garbage strings do not', () => {
  // string channel: positional split keeps keywords verbatim (left/top/...),
  // a lone token fills the other axis with '50%'
  for (const css of ['left top', 'top left', 'center', '10px 20%', '10px', 'top', 'left center', 'center left', 'right center', 'bottom center']) {
    const normalized = normalizeTransformOriginRecord(css);
    assert.ok(normalized, `normalize must keep ${css}`);
    assert.equal(validateBoxExtrasRecord({ transformOrigin: normalized }, { strict: true }).ok, true, css);
  }
  // object channel: keyword/length strings and numeric pixels pass through;
  // a missing axis is filled with '50%'; a string/null z is kept verbatim, so
  // pixel axes + valid z is a producer-emitted hybrid (F1) the contract accepts
  for (const raw of [{ x: 10, y: 20 }, { x: 'left', y: 'top' }, { x: 'left' }, { y: 'top' }, { x: -10, y: 120 }, { x: 10, y: 20, z: '5px' }, { x: 10, y: 20, z: null }]) {
    const normalized = normalizeTransformOriginRecord(raw);
    assert.ok(normalized, JSON.stringify(raw));
    assert.equal(validateBoxExtrasRecord({ transformOrigin: normalized }, { strict: true }).ok, true, JSON.stringify(raw));
  }
  // the normalize string splitter itself does not validate tokens, so
  // garbage split tokens reach the record; the contract must reject them
  // (the consumer falls back to a default origin for those)
  for (const css of ['bogus junk', '10deg 20px']) {
    const normalized = normalizeTransformOriginRecord(css);
    assert.ok(normalized, css);
    const r = validateBoxExtrasRecord({ transformOrigin: normalized }, { strict: true });
    assert.equal(r.ok, false, `${css} -> ${JSON.stringify(normalized)} must fail`);
    assert.match(r.errors.join(' '), /transformOrigin/);
  }
});

test('M833 token-form rejection matrix mirrors the producer grammars', () => {
  // acceptance: resolver folded form, normalize keyword form, pixel form
  for (const good of [
    { x: '0%', y: '0%', z: null },
    { x: '100%', y: '50%', z: '10px' },
    { x: 'left', y: 'top' },
    { x: 'right', y: 'bottom' },
    { x: 'center', y: 'center' },
    { x: 'center', y: 'top' },
    { x: 'left', y: 'center' },
    { x: '10px', y: '20%' },
    { x: '10PX', y: '0' },
    { x: 'calc(100% - 10px)', y: '50%' },
    { x: 'clamp(10px,50%,100px)', y: '50%', z: 'calc(1px + 2px)' },
    { x: 10, y: 20 },
    { x: 10, y: 20, z: '5px' }, // pixel-axes + z hybrid (F1): normalize keeps z verbatim
    { x: 10, y: 20, z: null },
    { x: 10, y: 20, z: 'calc(1px + 2px)' },
  ]) {
    assert.equal(validateBoxExtrasRecord({ transformOrigin: good }, { strict: true }).ok, true, JSON.stringify(good));
  }
  assert.equal(validateBoxExtrasRecord({ transformOrigin: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  // the pixel+z hybrid (F1) also survives the full normalizeBoxExtras channel
  assert.deepEqual(normalizeBoxExtras({ transformOrigin: { x: 10, y: 20, z: '5px' } }).transformOrigin, { x: 10, y: 20, z: '5px' });
  assert.equal(validateBoxExtrasRecord(normalizeBoxExtras({ transformOrigin: { x: 10, y: 20, z: '5px' } }), { strict: true }).ok, true);
  assert.equal(normalizeTransformOriginRecord({ x: 10, y: 20, z: 5 }), null, 'numeric z normalizes away to null');
  assert.equal(validateBoxExtrasRecord({ transformOrigin: null }, { strict: true }).ok, true);

  const rejections = [
    { x: 'bogus', y: 'junk', z: 'nope' },
    { x: 'bogus', y: 'junk' },
    { x: '10deg', y: '20px' },
    { x: '10px', y: '20deg' },
    { x: '1e2px', y: '0%' },
    { x: '10', y: '20' }, // bare non-zero numbers: parseLength rejects them too
    { x: 'calc(garbage)', y: '50%' },
    { x: 'calc(100)', y: '50%' }, // unitless calc result (F2): resolver keeps it, contract rejects
    { x: 'clamp(1,2,3)', y: '50%' },
    { x: 'calc(1 + 2)', y: '50%' },
    { x: '10px', y: '20px', z: 'calc(100)' },
    { x: 'calc(100%-10px)', y: '50%' }, // resolver hasSpacedCalcOps rejects unspaced calc +/-
    { x: 'calc(100% +10px)', y: '50%' },
    { x: 'calc(100%+ 10px)', y: '50%' },
    { x: 'top', y: 'left' }, // wrong axes (normalize swaps these before storing)
    { x: 'left', y: 'right' },
    { x: 'top', y: 'bottom' },
    { x: 'bottom', y: 'right' },
    { x: '50%', y: '50%', z: 'center' }, // z must be a length token (or null)
    { x: '50%', y: '50%', z: '10deg' },
    { x: '50%', y: '50%', z: 'left' },
    { x: ' left', y: 'top' }, // padded tokens are pre-normalization input
    { x: 'left ', y: 'top' },
    { x: ' ', y: ' ' },
    { x: '', y: '0%' },
    { x: 'left', y: 42 }, // mixed token/pixel axes
    { x: '0%', y: 0, z: null },
    { x: 42, y: 'top' },
    { x: 'left' }, // missing axis (normalize would fill '50%'; raw record has none)
    { y: 'top' },
  ];
  for (const bad of rejections) {
    const r = validateBoxExtrasRecord({ transformOrigin: bad }, { strict: true });
    assert.equal(r.ok, false, `${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /transformOrigin/);
  }
  // hybrid rejections: bad z points at z (not at the pixel axes as tokens),
  // validateTransformOriginRecord stays pixel-only and rejects z strictly
  for (const bad of [
    { x: 10, y: 20, z: 'bogus' },
    { x: 10, y: 20, z: 'center' },
    { x: 10, y: 20, z: 5 },
    { x: 10, y: 20, z: 'calc(100)' },
  ]) {
    const r = validateBoxExtrasRecord({ transformOrigin: bad }, { strict: true });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(r.errors.join(' '), /transformOrigin\.z/, `${JSON.stringify(bad)} -> ${r.errors.join(' ')}`);
    assert.doesNotMatch(r.errors.join(' '), /position token/, `${JSON.stringify(bad)} must not call pixel axes bad tokens`);
  }
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: 10, y: 20, z: '5px' }, bogus: 1 }, { strict: true }).ok, false, 'strict still closes the hybrid shape');
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: 'left', y: 20, z: '5px' } }, { strict: true }).ok, false, 'token/pixel axis mix still rejects');
  // the pixel-only validator keeps rejecting every token form
  assert.equal(validateTransformOriginRecord({ x: '0%', y: '0%', z: null }).ok, false);
  assert.equal(validateTransformOriginRecord({ x: 10, y: 20, z: '5px' }, { strict: true }).ok, false, 'pixel-only validator stays {x,y}-only');
  assert.equal(validateTransformOriginRecord({ x: 'left', y: 'top' }).ok, false);
  // hostile token reads fail closed, never throw
  const bomb = { x: 'left', y: 'top' };
  Object.defineProperty(bomb, 'y', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateBoxExtrasRecord({ transformOrigin: bomb }).ok, false);
});

test('M833 resolved polygon points and circle/ellipse centers close in strict mode', () => {
  const polygonWithPointExtra = {
    type: 'polygon',
    points: [{ x: 0, y: 0, bogus: 1 }, { x: 10, y: 0 }, { x: 0, y: 10 }],
  };
  assert.equal(validateResolvedClipPathRecord(polygonWithPointExtra, { strict: true }).ok, false, 'strict rejects undeclared point fields');
  assert.equal(validateResolvedClipPathRecord(polygonWithPointExtra).ok, true, 'non-strict tolerates undeclared point fields');
  assert.equal(
    validateBoxExtrasRecord({ resolvedClipPath: polygonWithPointExtra }, { strict: true }).ok,
    false,
  );
  const circleWithCenterExtra = { type: 'circle', center: { x: 5, y: 5, bogus: 1 }, radius: 10 };
  assert.equal(validateResolvedClipPathRecord(circleWithCenterExtra, { strict: true }).ok, false, 'strict rejects undeclared center fields');
  assert.equal(validateResolvedClipPathRecord(circleWithCenterExtra).ok, true, 'non-strict tolerates undeclared center fields');
  const ellipseWithCenterExtra = { type: 'ellipse', center: { x: 5, y: 5, bogus: 1 }, radiusX: 10, radiusY: 5 };
  assert.equal(validateResolvedClipPathRecord(ellipseWithCenterExtra, { strict: true }).ok, false);
  assert.equal(validateResolvedClipPathRecord(ellipseWithCenterExtra).ok, true);
  // canonical shapes without extras stay green in both modes
  for (const good of [
    { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }] },
    { type: 'circle', center: { x: 5, y: 5 }, radius: 10 },
    { type: 'ellipse', center: { x: 5, y: 5 }, radiusX: 10, radiusY: 5 },
  ]) {
    assert.equal(validateResolvedClipPathRecord(good, { strict: true }).ok, true, JSON.stringify(good));
    assert.equal(validateResolvedClipPathRecord(good).ok, true);
  }
});

test('M833 over-inset resolved rects (negative w/h) stay legal; finite-number rule untouched', () => {
  const box = { x: 0, y: 0, width: 100, height: 40 };
  // the assembly producer emits oversized-inset rects verbatim (offsets are
  // not clamped); the contract mirrors that instead of inventing w/h > 0
  const overInset = resolveClipPathForBox(parseClipPath('inset(60px)'), box);
  assert.deepEqual(overInset, { type: 'inset', rect: { x: 60, y: 60, w: -20, h: -80 }, round: null });
  assert.equal(validateResolvedClipPathRecord(overInset, { strict: true }).ok, true);
  assert.equal(validateClipGeometryRecord({ resolvedClipPath: overInset }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ resolvedClipPath: overInset }, { strict: true }).ok, false, 'resolvedClipPath left the BoxExtras contract (M240)');
  const attached = attachResolvedClipPath({ clipPath: parseClipPath('inset(60px)') }, box);
  assert.equal(validateClipGeometryRecord({ resolvedClipPath: attached.resolvedClipPath, clipBox: attached.clipBox }, { strict: true }).ok, true, 'attached over-inset geometry strict-validates on the computed channel');
  assert.equal(validateBoxExtrasRecord(normalizeBoxExtras(attached), { strict: true }).ok, true, 'normalized over-inset extras strict-validate');
  // zero-size rects are likewise producer-reachable (inset exactly half the box)
  assert.equal(validateResolvedClipPathRecord({ type: 'inset', rect: { x: 50, y: 20, w: 0, h: 0 }, round: null }, { strict: true }).ok, true);
  // non-finite / missing rect components still reject
  assert.equal(validateResolvedClipPathRecord({ type: 'inset', rect: { x: 0, y: 0, w: NaN, h: 10 }, round: null }).ok, false);
  assert.equal(validateResolvedClipPathRecord({ type: 'inset', rect: { x: 0, y: 0, h: 10 }, round: null }).ok, false);
});

test('M133 leaves are single canonical exports; multiplyMatrices math is exact', () => {
  assert.equal(typeof parseTransformOrigin, 'function');
  assert.equal(typeof leafMultiplyMatrices, 'function');

  // Affine composition: m1 applied after m2. rotate(90deg) * translate(10, 20):
  // a=0,b=1,c=-1,d=0; tx = 0*10 + -1*20 + 0 = -20; ty = 1*10 + 0*20 + 0 = 10.
  assert.deepEqual(leafMultiplyMatrices([0, 1, -1, 0, 0, 0], [1, 0, 0, 1, 10, 20]), [0, 1, -1, 0, -20, 10]);
  // Identity is the unit: both orders return the other matrix's components.
  assert.deepEqual(leafMultiplyMatrices([1, 0, 0, 1, 0, 0], [2, 3, 4, 5, 6, 7]), [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(leafMultiplyMatrices([2, 3, 4, 5, 6, 7], [1, 0, 0, 1, 0, 0]), [2, 3, 4, 5, 6, 7]);
  // Full expansion: a = a1*a2 + c1*b2, b = b1*a2 + d1*b2, c = a1*c2 + c1*d2,
  // d = b1*c2 + d1*d2, tx = a1*tx2 + c1*ty2 + tx1, ty = b1*tx2 + d1*ty2 + ty1.
  assert.deepEqual(leafMultiplyMatrices([2, 0.5, -0.5, 2, 10, -20], [1, 0, 0, 1, 30, 40]), [2, 0.5, -0.5, 2, 50, 75]);
  assert.deepEqual(leafMultiplyMatrices([1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12]), [31, 46, 39, 58, 52, 76]);
});
