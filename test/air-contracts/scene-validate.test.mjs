import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  RenderContractError,
  collectSceneContractErrors,
  validateSceneStrict,
} from '../../src/air-contracts/scene-validate.mjs';

function validItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 42,
    rect: [10, 20, 100, 50],
    bounds: [10, 20, 100, 50],
    matrix: [1, 0, 0, 1, 5, -3],
    color: [1, 0.5, 0.25, 1],
    borderColor: [0, 0, 0, 1],
    opacity: 0.75,
    uvRect: [0, 0, 1, 1],
    clipRect: [0, 0, 1280, 720],
    ...overrides,
  };
}

function polygonPoints(count) {
  const points = [];
  for (let i = 0; i < count; i += 1) {
    points.push({ x: i * 10, y: (i % 7) * 10 });
  }
  return points;
}

function catchError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected the call to throw');
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

test('valid bare array passes with exact itemCount and checkedKinds', () => {
  const target = [
    validItem({ nodeId: 1, kind: RENDER_KIND.BOX }),
    validItem({ nodeId: 2, kind: RENDER_KIND.GLYPH, matrix: [1, 0, 0, 1, 0, 0] }),
    validItem({ nodeId: 3, kind: RENDER_KIND.TEXTURE_QUAD, color: [0, 0, 0] }),
  ];
  const result = validateSceneStrict(target);
  assert.equal(result.ok, true);
  assert.equal(result.itemCount, 3);
  assert.deepEqual(result.checkedKinds, [RENDER_KIND.BOX, RENDER_KIND.TEXTURE_QUAD, RENDER_KIND.GLYPH]);
  assert.deepEqual(collectSceneContractErrors(target), { ok: true, errors: [], itemCount: 3 });
});

test('valid { items } render plan passes; empty scene passes', () => {
  const plan = { items: [validItem()], viewport: { width: 800, height: 600 } };
  assert.deepEqual(validateSceneStrict(plan), {
    ok: true,
    itemCount: 1,
    checkedKinds: [RENDER_KIND.BOX],
  });
  assert.deepEqual(validateSceneStrict([]), { ok: true, itemCount: 0, checkedKinds: [] });
  assert.deepEqual(validateSceneStrict({ items: [] }), { ok: true, itemCount: 0, checkedKinds: [] });
});

test('valid producer shapes pass: object rect, object color, matrix object, typed views', () => {
  const item = validItem({
    rect: { x: 0, y: 0, width: 10, height: 20 },
    bounds: { left: 1, top: 2, w: 3, h: 4 },
    matrix: { a: 1, b: 0, c: 0, d: 2, e: 3, f: 4 },
    color: { r: 0.1, g: 0.2, b: 0.3 },
    borderColor: new Float32Array([0, 0, 0, 1]),
    uvRect: { u0: 0, v0: 0, u1: 1, v1: 1 },
    clipRect: [0, 0, -1, 0],
  });
  assert.equal(validateSceneStrict([item]).ok, true);

  const worldItem = validItem({ matrix: undefined, world: new Float32Array([1, 0, 0, 1, 9, 9]) });
  assert.equal(validateSceneStrict([worldItem]).ok, true);

  const transformItem = validItem({ matrix: undefined, transform: { matrix: [0, 1, -1, 0, 5, 5], origin: [0, 0] } });
  assert.equal(validateSceneStrict([transformItem]).ok, true);
});

test('valid 16-element column-major matrix passes using the affine reduction', () => {
  const columnMajor = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 8, 0, 1];
  assert.equal(validateSceneStrict([validItem({ matrix: columnMajor })]).ok, true);
  // Singular affine block in column-major clothing (m0=m1=m4=m5=0): legal
  // scale(0) geometry by default, rejected only under requireInvertible.
  const singular = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 7, 8, 0, 1];
  assert.equal(validateSceneStrict([validItem({ matrix: singular })]).ok, true);
  const err = catchError(() => validateSceneStrict([validItem({ matrix: singular })], { requireInvertible: true }));
  assert.ok(err instanceof RenderContractError);
  assert.equal(err.errors[0].field, 'matrix');
});

test('malformed targets throw RenderContractError with field target / target.items', () => {
  for (const [target, field] of [
    [null, 'target'],
    [undefined, 'target'],
    [42, 'target'],
    ['items', 'target'],
    [true, 'target'],
    [{}, 'target'],
    [{ items: 'nope' }, 'target.items'],
    [{ items: 7 }, 'target.items'],
    [{ items: null }, 'target.items'],
  ]) {
    const err = catchError(() => validateSceneStrict(target));
    assert.ok(err instanceof RenderContractError, `target=${String(target)}`);
    assert.equal(err.code, 'RENDER_CONTRACT_INVALID');
    assert.equal(err.name, 'RenderContractError');
    assert.ok(err.errors.length >= 1);
    assert.equal(err.errors[0].field, field);
    assert.equal(err.errors[0].index, null);
    assert.equal(err.itemCount, 0);
  }
});

test('non-object items are reported per index', () => {
  const err = catchError(() => validateSceneStrict([validItem(), null, 7, 'x']));
  assert.equal(err.itemCount, 4);
  assert.deepEqual(err.errors.map((e) => e.index), [1, 2, 3]);
  assert.ok(err.errors.every((e) => e.field === 'item' && e.nodeId === null));
});

test('NaN in rect.x fails with exact field, index and nodeId', () => {
  const bad = validItem({ nodeId: 'node-9', rect: [NaN, 20, 100, 50] });
  const err = catchError(() => validateSceneStrict([validItem(), bad]));
  assert.ok(err instanceof RenderContractError);
  assert.equal(err.errors.length, 1);
  assert.equal(err.errors[0].index, 1);
  assert.equal(err.errors[0].nodeId, 'node-9');
  assert.equal(err.errors[0].field, 'rect.x');
  assert.match(err.errors[0].reason, /finite/);
  assert.equal(err.errors[0].valueSummary, 'NaN');
});

test('Infinity in matrix component fails fast', () => {
  const bad = validItem({ matrix: [1, 0, Infinity, 1, 0, 0] });
  const err = catchError(() => validateSceneStrict([bad]));
  assert.equal(err.errors.length, 1);
  assert.equal(err.errors[0].field, 'matrix[2]');
  assert.equal(err.errors[0].valueSummary, 'Infinity');
});

test('negative rect width/height fail unless allowNegativeSizes is set', () => {
  const negW = catchError(() => validateSceneStrict([validItem({ rect: [0, 0, -5, 10] })]));
  assert.equal(negW.errors[0].field, 'rect.w');
  const negH = catchError(() => validateSceneStrict([validItem({ bounds: [0, 0, 10, -1] })]));
  assert.equal(negH.errors[0].field, 'bounds.h');
  // Finite negative sizes are still finite: explicit opt-in accepts them.
  assert.equal(
    validateSceneStrict([validItem({ rect: [0, 0, -5, -5] })], { allowNegativeSizes: true }).ok,
    true,
  );
  // ...but NaN stays fatal under the opt-in.
  const nanErr = catchError(() => validateSceneStrict(
    [validItem({ rect: [0, 0, NaN, 5] })],
    { allowNegativeSizes: true },
  ));
  assert.equal(nanErr.errors[0].field, 'rect.w');
});

test('singular / scale(0) matrices pass by default (legal CSS); requireInvertible:true rejects them', () => {
  const singularMatrices = [
    [0, 0, 0, 0, 5, 5], // matrix(0,0,0,0,5,5) / scale(0)
    [0, 0, 0, 1, 0, 0], // scaleX(0)
    [1, 0, 1, 0, 0, 0], // shear collapse (det = 0)
    [1, 2, 2, 4, 0, 0], // rank-deficient rows (det = 1*4 - 2*2 = 0)
    [1e-7, 0, 0, 1e-7, 0, 0], // uniform tiny scale, det ~1e-14
  ];
  for (const matrix of singularMatrices) {
    assert.equal(
      validateSceneStrict([validItem({ matrix })]).ok,
      true,
      `default options must accept ${JSON.stringify(matrix)}`,
    );
    assert.equal(
      validateSceneStrict([validItem({ matrix })], { requireInvertible: false }).ok,
      true,
    );
    const err = catchError(() => validateSceneStrict([validItem({ matrix })], { requireInvertible: true }));
    assert.ok(err instanceof RenderContractError, `requireInvertible must reject ${JSON.stringify(matrix)}`);
    assert.equal(err.errors[0].field, 'matrix');
    assert.match(err.errors[0].reason, /singular/);
    // An explicit numeric minDeterminant also enables the check.
    const err2 = catchError(() => validateSceneStrict([validItem({ matrix })], { minDeterminant: 1e-12 }));
    assert.equal(err2.errors[0].field, 'matrix');
  }
  assert.equal(validateSceneStrict([validItem({ matrix: [1, 0, 0, 1, 0, 0] })]).ok, true);
  assert.equal(
    validateSceneStrict([validItem({ matrix: [1, 0, 0, 1, 0, 0] })], { requireInvertible: true }).ok,
    true,
  );
});

test('non-finite matrix components stay fatal under default options', () => {
  for (const matrix of [[NaN, 0, 0, 1, 0, 0], [1, 0, 0, Infinity, 0, 0], [1, 0, 0, 1, -Infinity, 0]]) {
    const err = catchError(() => validateSceneStrict([validItem({ matrix })]));
    assert.ok(err instanceof RenderContractError);
    assert.match(err.errors[0].field, /^matrix\[\d\]$/);
    // Even with the invertibility check opted out, non-finite stays fatal.
    const err2 = catchError(() => validateSceneStrict([validItem({ matrix })], { requireInvertible: false }));
    assert.ok(err2 instanceof RenderContractError);
  }
});

test('opacity NaN / Infinity / out-of-range fail', () => {
  for (const [opacity, field] of [[NaN, 'opacity'], [Infinity, 'opacity'], [2, 'opacity'], [-0.5, 'opacity']]) {
    const err = catchError(() => validateSceneStrict([validItem({ opacity })]));
    assert.equal(err.errors[0].field, field);
    assert.equal(err.errors[0].index, 0);
  }
  assert.equal(validateSceneStrict([validItem({ opacity: 1 + 5e-7 })]).ok, true);
});

test('color channel NaN and alpha > 1 fail (no silent clamp)', () => {
  const nanErr = catchError(() => validateSceneStrict([validItem({ color: [NaN, 0, 0, 1] })]));
  assert.equal(nanErr.errors[0].field, 'color.r');
  const alphaErr = catchError(() => validateSceneStrict([validItem({ color: [0, 0, 0, 2] })]));
  assert.equal(alphaErr.errors[0].field, 'color.a');
  const borderErr = catchError(() => validateSceneStrict([validItem({ borderColor: { r: 0, g: 0, b: 0, a: NaN } })]));
  assert.equal(borderErr.errors[0].field, 'borderColor.a');
  const rangeErr = catchError(() => validateSceneStrict([validItem({ color: [1.5, 0, 0, 1] })]));
  assert.equal(rangeErr.errors[0].field, 'color.r');
});

test('missing, NaN, string or unknown kind fail; legacy 0 is rejected under every option', () => {
  const cases = [
    [{ kind: undefined }, 'undefined'],
    [{ kind: NaN }, 'NaN'],
    [{ kind: Infinity }, 'Infinity'],
    [{ kind: 'BOX' }, '"BOX"'],
    [{ kind: 999 }, '999'],
    [{ kind: 1.5 }, '1.5'],
    [{ kind: 0 }, '0'],
  ];
  for (const [patch] of cases) {
    const err = catchError(() => validateSceneStrict([validItem(patch)]));
    assert.ok(err instanceof RenderContractError);
    assert.equal(err.errors[0].field, 'kind');
    assert.equal(err.errors[0].index, 0);
  }
  // Removed allowLegacyKindZero switch: the option is ignored and kind 0 never passes.
  for (const opts of [
    { allowLegacyKindZero: true },
    { allowLegacyKindZero: false },
    { allowLegacyKindZero: 'yes' },
    { allowedKinds: [0, RENDER_KIND.BOX] },
    { allowedKinds: new Set([0]) },
    { allowedKinds: [0], allowLegacyKindZero: true },
    { requireKind: false, allowLegacyKindZero: true },
  ]) {
    const err = catchError(() => validateSceneStrict([validItem({ kind: 0 })], opts));
    assert.ok(err instanceof RenderContractError, `kind 0 must be rejected under ${JSON.stringify(opts)}`);
    assert.equal(err.errors.length, 1);
    assert.equal(err.errors[0].field, 'kind');
    assert.equal(err.errors[0].index, 0);
    assert.equal(err.errors[0].nodeId, 42);
    assert.equal(err.errors[0].valueSummary, '0');
    assert.match(err.errors[0].reason, /kind 0 is not an accepted RENDER_KIND code/);
  }
  const collected = collectSceneContractErrors([validItem({ kind: 0 })], { allowLegacyKindZero: true });
  assert.equal(collected.ok, false);
  assert.equal(collected.errors[0].field, 'kind');
  assert.equal(validateSceneStrict([validItem({ kind: undefined })], { requireKind: false }).ok, true);
  // Custom allowedKinds replaces the default RENDER_KIND set.
  assert.equal(validateSceneStrict([validItem({ kind: 77 })], { allowedKinds: [77] }).ok, true);
  const customErr = catchError(() => validateSceneStrict([validItem({ kind: RENDER_KIND.BOX })], { allowedKinds: [77] }));
  assert.equal(customErr.errors[0].field, 'kind');
});

test('uvRect / uvs NaN components fail; glyphUvs unsupported shape fails', () => {
  const uvErr = catchError(() => validateSceneStrict([validItem({ uvRect: [0, NaN, 1, 1] })]));
  assert.equal(uvErr.errors[0].field, 'uvRect[1]');
  const uvsErr = catchError(() => validateSceneStrict([validItem({ uvs: { u0: 0, v0: 0, u1: Infinity, v1: 1 } })]));
  assert.equal(uvsErr.errors[0].field, 'uvs.u1');
  const glyphErr = catchError(() => validateSceneStrict([validItem({ glyphUvs: 'bad' })]));
  assert.equal(glyphErr.errors[0].field, 'glyphUvs');
});

test('clipRect must be a finite non-negative rect; the -1 sentinel passes', () => {
  const nanErr = catchError(() => validateSceneStrict([validItem({ clipRect: [0, 0, NaN, 10] })]));
  assert.equal(nanErr.errors[0].field, 'clipRect.w');
  const negErr = catchError(() => validateSceneStrict([validItem({ clipRect: [5, 5, -2, 10] })]));
  assert.equal(negErr.errors[0].field, 'clipRect.w');
  assert.equal(validateSceneStrict([validItem({ clipRect: [0, 0, -1, 0] })]).ok, true);
  assert.equal(validateSceneStrict([validItem({ clipRect: null })]).ok, true);
});

test('malformed resolved polygon (< 3 points, bad point) fails', () => {
  const few = catchError(() => validateSceneStrict([
    validItem({ resolvedClipPath: { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] } }),
  ]));
  assert.equal(few.errors[0].field, 'resolvedClipPath.points');
  assert.match(few.errors[0].reason, /at least 3/);

  const badPoint = catchError(() => validateSceneStrict([
    validItem({
      resolvedClipPath: {
        type: 'polygon',
        points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: NaN, y: 5 }],
      },
    }),
  ]));
  assert.equal(badPoint.errors[0].field, 'resolvedClipPath.points[2].x');
});

test('65-point polygon: accepted by default, rejected with clipCapacityPoints=64', () => {
  const item = validItem({ resolvedClipPath: { type: 'polygon', points: polygonPoints(65) } });
  assert.equal(validateSceneStrict([item]).ok, true);
  const err = catchError(() => validateSceneStrict([item], { clipCapacityPoints: 64 }));
  assert.ok(err instanceof RenderContractError);
  assert.equal(err.errors.length, 1);
  assert.equal(err.errors[0].field, 'resolvedClipPath.points');
  assert.match(err.errors[0].reason, /exceeding the declared capacity 64/);
  assert.match(err.errors[0].reason, /fail fast/);
  // maxPolygonPoints is the same knob under its other name.
  const err2 = catchError(() => validateSceneStrict([item], { maxPolygonPoints: 64 }));
  assert.equal(err2.errors[0].field, 'resolvedClipPath.points');
  // Exactly at capacity passes.
  const atCap = validItem({ resolvedClipPath: { type: 'polygon', points: polygonPoints(64) } });
  assert.equal(validateSceneStrict([atCap], { clipCapacityPoints: 64 }).ok, true);
  // Symbolic clipPath polygons honour the same capacity.
  const symbolic = validItem({
    clipPath: {
      type: 'polygon',
      points: polygonPoints(65).map((p) => ({
        x: { type: 'length', value: p.x, unit: 'px' },
        y: { type: 'length', value: p.y, unit: 'px' },
      })),
    },
  });
  const symErr = catchError(() => validateSceneStrict([symbolic], { clipCapacityPoints: 64 }));
  assert.equal(symErr.errors[0].field, 'clipPath.points');
});

test('other resolved clip shapes validate: circle/ellipse/inset radii and negatives', () => {
  assert.equal(validateSceneStrict([
    validItem({ resolvedClipPath: { type: 'circle', center: { x: 5, y: 5 }, radius: 10 } }),
  ]).ok, true);
  assert.equal(validateSceneStrict([
    validItem({ resolvedClipPath: { type: 'ellipse', center: [5, 5], radiusX: 3, radiusY: 4 } }),
  ]).ok, true);
  // Negative-size inset is the valid CSS empty shape and must pass.
  assert.equal(validateSceneStrict([
    validItem({ resolvedClipPath: { type: 'inset', rect: { x: 90, y: 0, w: -80, h: 10 } } }),
  ]).ok, true);
  const negRadius = catchError(() => validateSceneStrict([
    validItem({ resolvedClipPath: { type: 'circle', center: { x: 5, y: 5 }, radius: -1 } }),
  ]));
  assert.equal(negRadius.errors[0].field, 'resolvedClipPath.radius');
  const badRound = catchError(() => validateSceneStrict([
    validItem({
      resolvedClipPath: {
        type: 'inset',
        rect: { x: 0, y: 0, w: 10, h: 10 },
        round: { horizontal: [1, 2, NaN, 0], vertical: [0, 0, 0, 0] },
      },
    }),
  ]));
  assert.equal(badRound.errors[0].field, 'resolvedClipPath.round.horizontal[2]');
  const unknownType = catchError(() => validateSceneStrict([
    validItem({ resolvedClipPath: { type: 'path' } }),
  ]));
  assert.equal(unknownType.errors[0].field, 'resolvedClipPath.type');
});

test('symbolic clipPath: valid token shapes pass, NaN token payload fails', () => {
  const good = validItem({
    clipPath: {
      type: 'polygon',
      fillRule: 'evenodd',
      points: [
        { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } },
        { x: { type: 'length', value: 100, unit: '%' }, y: 0 },
        { x: 0, y: 50 },
      ],
    },
  });
  assert.equal(validateSceneStrict([good]).ok, true);
  const bad = validItem({
    clipPath: {
      type: 'polygon',
      points: [
        { x: { type: 'length', value: NaN, unit: 'px' }, y: 0 },
        { x: 10, y: 0 },
        { x: 0, y: 10 },
      ],
    },
  });
  const err = catchError(() => validateSceneStrict([bad]));
  assert.equal(err.errors[0].field, 'clipPath.points[0].x.value');
});

test('nodeId must be number/string when present; object nodeId fails', () => {
  const err = catchError(() => validateSceneStrict([validItem({ nodeId: { id: 1 } })]));
  assert.equal(err.errors[0].field, 'nodeId');
  assert.equal(err.errors[0].nodeId, null);
  assert.equal(validateSceneStrict([validItem({ nodeId: 'abc' })]).ok, true);
  const nanId = catchError(() => validateSceneStrict([validItem({ nodeId: NaN })]));
  assert.equal(nanId.errors[0].field, 'nodeId');
});

test('multiple bad items aggregate ALL errors; message is circular-safe', () => {
  const badA = validItem({ nodeId: 1, rect: [NaN, 0, 10, 10], opacity: NaN });
  const badB = validItem({ nodeId: 2, kind: NaN, matrix: [0, 0, 0, 0, 0, 0] });
  badA.self = badA;
  badB.self = badB;
  badB.color = [0, 0, 0, 2];
  const err = catchError(() => validateSceneStrict([badA, validItem({ nodeId: 3 }), badB], { requireInvertible: true }));
  assert.ok(err instanceof RenderContractError);
  assert.equal(err.itemCount, 3);
  // badA: rect.x + opacity; badB: kind + matrix(singular) + color.a => 5 total.
  // (badB's zero matrix still errors here: requireInvertible is on for this call.)
  assert.equal(err.errors.length, 5);
  assert.deepEqual(err.errors.map((e) => e.index), [0, 0, 2, 2, 2]);
  assert.deepEqual(
    err.errors.map((e) => e.field),
    ['rect.x', 'opacity', 'kind', 'matrix', 'color.a'],
  );
  // String(err) and JSON of errors must never choke on the circular items.
  const text = String(err);
  assert.match(text, /5 contract violation\(s\) in 3 item\(s\)/);
  const json = JSON.stringify(err.errors);
  assert.ok(json.length > 0);
  assert.ok(!json.includes('self'));
});

test('collectSceneContractErrors never throws and reports ok:false', () => {
  const collected = collectSceneContractErrors([validItem({ opacity: NaN })]);
  assert.equal(collected.ok, false);
  assert.equal(collected.itemCount, 1);
  assert.equal(collected.errors.length, 1);
  assert.equal(collected.errors[0].field, 'opacity');
  const badTarget = collectSceneContractErrors(null);
  assert.equal(badTarget.ok, false);
  assert.equal(badTarget.itemCount, 0);
  assert.equal(badTarget.errors[0].field, 'target');
});

test('validateSceneStrict with throwOnError:false returns instead of throwing', () => {
  const result = validateSceneStrict([validItem({ opacity: Infinity })], { throwOnError: false });
  assert.equal(result.ok, false);
  assert.equal(result.itemCount, 1);
  assert.deepEqual(result.checkedKinds, []);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].field, 'opacity');
});

test('input objects are never mutated (deep-frozen scenes validate)', () => {
  const scene = deepFreeze({
    items: [
      validItem({
        resolvedClipPath: { type: 'polygon', points: polygonPoints(3) },
      }),
    ],
  });
  const snapshot = JSON.stringify(scene);
  assert.equal(validateSceneStrict(scene, { clipCapacityPoints: 64 }).ok, true);
  assert.equal(JSON.stringify(scene), snapshot);

  const frozenBad = deepFreeze([validItem({ rect: [NaN, 0, 1, 1] })]);
  const err = catchError(() => validateSceneStrict(frozenBad));
  assert.equal(err.errors[0].field, 'rect.x');
});

test('checkDuplicates reports repeated nodeIds only when enabled', () => {
  const dup = [validItem({ nodeId: 7 }), validItem({ nodeId: 8 }), validItem({ nodeId: 7 })];
  assert.equal(validateSceneStrict(dup).ok, true);
  const err = catchError(() => validateSceneStrict(dup, { checkDuplicates: true }));
  assert.equal(err.errors.length, 1);
  assert.equal(err.errors[0].index, 2);
  assert.equal(err.errors[0].nodeId, 7);
  assert.equal(err.errors[0].field, 'nodeId');
});

test('throwing getters fail closed with typed cause error (never swallowed into fake field errors)', () => {
  const hostile = { kind: RENDER_KIND.BOX, nodeId: 5 };
  Object.defineProperty(hostile, 'rect', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  for (const opts of [undefined, { throwOnError: false }]) {
    const err = catchError(() => validateSceneStrict([hostile], opts));
    assert.equal(err.name, 'SceneValidationInternalError');
    assert.equal(err.code, 'SCENE_VALIDATION_INTERNAL_ERROR');
    assert.equal(err.cause?.message, 'boom');
    assert.ok(!(err instanceof RenderContractError));
  }
  const collectedErr = catchError(() => collectSceneContractErrors([hostile]));
  assert.equal(collectedErr.code, 'SCENE_VALIDATION_INTERNAL_ERROR');
  assert.equal(collectedErr.cause?.message, 'boom');

  const bomb = validItem({ nodeId: 6, color: { toString() { throw new Error('nope'); }, r: 0, g: 0, b: 0 } });
  assert.equal(validateSceneStrict([bomb]).ok, true);
});

test('RenderContractError shape: instanceof Error, code, name, errors, itemCount', () => {
  const err = catchError(() => validateSceneStrict([validItem({ kind: 999 })]));
  assert.ok(err instanceof Error);
  assert.ok(err instanceof RenderContractError);
  assert.equal(err.name, 'RenderContractError');
  assert.equal(err.code, 'RENDER_CONTRACT_INVALID');
  assert.equal(err.itemCount, 1);
  assert.ok(Array.isArray(err.errors));
  assert.deepEqual(Object.keys(err.errors[0]).sort(), ['field', 'index', 'nodeId', 'reason', 'valueSummary']);
});

test('options validation: bad allowedKinds / capacity / maxErrors are reported, not thrown raw', () => {
  const collected = collectSceneContractErrors([validItem()], { allowedKinds: 'nope', clipCapacityPoints: 2 });
  assert.equal(collected.ok, false);
  const fields = collected.errors.map((e) => e.field);
  assert.ok(fields.includes('options.allowedKinds'));
  assert.ok(fields.includes('clipCapacityPoints'));
  assert.ok(collected.errors.every((e) => e.index === null));

  // throwOnError still governs: bad options throw RenderContractError.
  const err = catchError(() => validateSceneStrict([validItem()], { maxErrors: 0 }));
  assert.ok(err instanceof RenderContractError);
  assert.equal(err.errors[0].field, 'maxErrors');

  const capped = collectSceneContractErrors(
    [validItem({ rect: [NaN, NaN, NaN, NaN], opacity: NaN, kind: NaN })],
    { maxErrors: 2 },
  );
  assert.equal(capped.errors.length, 2);
});

function assertFailClosedInternal(fn, causeCheck) {
  const err = catchError(fn);
  assert.equal(err.name, 'SceneValidationInternalError');
  assert.equal(err.code, 'SCENE_VALIDATION_INTERNAL_ERROR');
  assert.ok(!(err instanceof RenderContractError));
  assert.ok(err.cause !== undefined && err.cause !== null, 'typed error must carry original cause');
  if (causeCheck) causeCheck(err.cause);
}

test('hostile allowedKinds (revoked proxy) fail closed with typed cause error', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assertFailClosedInternal(() => collectSceneContractErrors([validItem()], { allowedKinds: proxy }));
  assertFailClosedInternal(() => validateSceneStrict([validItem()], { allowedKinds: proxy }));
  assertFailClosedInternal(
    () => validateSceneStrict([validItem()], { allowedKinds: proxy, throwOnError: false }),
  );
});

test('hostile allowedKinds (throwing Set iterator) fail closed without default-whitelist fallback', () => {
  let fallbackCalls = 0;
  const fallbackSpy = () => { fallbackCalls += 1; };
  class ThrowingIteratorSet extends Set {
    [Symbol.iterator]() { fallbackSpy(); throw new Error('iterator boom'); }
  }
  for (const run of [
    (opts) => collectSceneContractErrors([validItem({ kind: 77 })], opts),
    (opts) => validateSceneStrict([validItem({ kind: 77 })], opts),
    (opts) => validateSceneStrict([validItem({ kind: 77 })], { ...opts, throwOnError: false }),
  ]) {
    fallbackCalls = 0;
    assertFailClosedInternal(
      () => run({ allowedKinds: new ThrowingIteratorSet([77]) }),
      (cause) => assert.equal(cause.message, 'iterator boom'),
    );
    assert.equal(fallbackCalls, 1, 'iterator attempted once, never retried on a fallback whitelist');
  }
});

test('hostile allowedKinds (throwing Symbol.iterator getter) fail closed with cause', () => {
  class ThrowingGetterSet extends Set {
    get [Symbol.iterator]() { throw new Error('getter boom'); }
  }
  assertFailClosedInternal(
    () => collectSceneContractErrors([validItem()], { allowedKinds: new ThrowingGetterSet([1]) }),
    (cause) => assert.equal(cause.message, 'getter boom'),
  );
  assertFailClosedInternal(
    () => validateSceneStrict([validItem()], { allowedKinds: new ThrowingGetterSet([1]) }),
    (cause) => assert.equal(cause.message, 'getter boom'),
  );
});

test('non-integer allowedKinds entries (including revoked proxy entries) report structured options error', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const collected = collectSceneContractErrors([validItem()], { allowedKinds: [RENDER_KIND.BOX, proxy] });
  assert.equal(collected.ok, false);
  assert.ok(collected.errors.some((e) => e.field === 'options.allowedKinds' && e.index === null));
  const collectedSet = collectSceneContractErrors([validItem()], { allowedKinds: new Set([RENDER_KIND.BOX, proxy]) });
  assert.equal(collectedSet.ok, false);
  assert.ok(collectedSet.errors.some((e) => e.field === 'options.allowedKinds'));
  const err = catchError(() => validateSceneStrict([validItem()], { allowedKinds: [RENDER_KIND.BOX, proxy] }));
  assert.ok(err instanceof RenderContractError);
});

test('hostile options object (revoked proxy) fails closed with typed cause error', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assertFailClosedInternal(() => collectSceneContractErrors([validItem()], proxy), (cause) => assert.ok(cause instanceof TypeError));
  assertFailClosedInternal(() => validateSceneStrict([validItem()], proxy), (cause) => assert.ok(cause instanceof TypeError));
});

test('legitimate custom allowedKinds (Set, Array, Set subclass) still whitelist correctly', () => {
  assert.equal(validateSceneStrict([validItem({ kind: 77 })], { allowedKinds: new Set([77]) }).ok, true);
  assert.equal(validateSceneStrict([validItem({ kind: 78 })], { allowedKinds: [77, 78] }).ok, true);

  class QuietSet extends Set {}
  assert.equal(validateSceneStrict([validItem({ kind: 79 })], { allowedKinds: new QuietSet([79]) }).ok, true);

  // Custom whitelist replaces defaults: default BOX kind is rejected under it.
  const err = catchError(() => validateSceneStrict([validItem()], { allowedKinds: new Set([77]) }));
  assert.ok(err instanceof RenderContractError);
  assert.equal(err.errors[0].field, 'kind');
});

test('real render-plan style item with full producer field set passes', () => {
  // Mirrors the kernel render-plan item shape decoded by decodeItemRows in
  // src/air-runtime/render-plan-core.mjs (resolvedClipPath reattached from the clip table).
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 12,
    rect: [0, 0, 200, 100],
    radius: [4, 4, 4, 4],
    color: [1, 1, 1, 0.9],
    borderColor: [0, 0, 0, 1],
    borderWidth: 1,
    matrix: [1, 0, 0, 1, 10, 10],
    clipRect: [0, 0, 800, 600],
    textureRef: null,
    texOrAtlasPage: 0,
    glyphUvs: null,
    uvRect: [0, 0, 1, 1],
    auxHandle: -1,
    flags: 0,
    opacity: 0.9,
    extra: [0, 0, 0, 0],
    resolvedClipPath: { type: 'inset', rect: { x: 0, y: 0, w: 200, h: 100 } },
  };
  assert.equal(validateSceneStrict({ items: [item] }, { clipCapacityPoints: 64 }).ok, true);
});
