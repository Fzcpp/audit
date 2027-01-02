// M1259: cut-corner clip-path polygons (boxhead / clash-royale) must resolve
// their calc()/percentage/px vertices against each element's own border box,
// and `clip-path: inherit` must resolve through the parent clip metadata
// instead of collapsing to `none`.
//
// Real declarations under test (verbatim from the games):
//   boxhead  .btn   clip-path: polygon(0 0, calc(100% - var(--cut)) 0,
//                    100% var(--cut), 100% 100%, var(--cut) 100%,
//                    0 calc(100% - var(--cut)))   with --cut: 12px in ctx
//   clash    .btn   clip-path: polygon(8px 0, 100% 0, 100% calc(100% - 8px),
//                    calc(100% - 8px) 100%, 0 100%, 0 8px)
//            .btn::before clip-path: inherit
//
// Failing-first findings this file pins (verified before the fix):
//   - parseBasicClipPath / resolveClipPathString return null for the boxhead
//     var(--cut) declaration (bare var() and calc(var()) tokens are not
//     lengths), so the cut corners paint as full rectangles.
//   - A symbolic { type: 'inherit' } record (and the string form
//     `clipPath: 'inherit'`) never resolves even when ctx supplies
//     parentClipPath — attachResolvedClipPath returns the record unchanged
//     with no resolvedClipPath, i.e. inherit is indistinguishable from none.
//
// Mutation teeth: dropping the ctx.vars substitution in parseBasicClipPath
// turns the var tests red (parse null); dropping the inherit-parent fallback
// in resolveClipPathForBox turns the inherit tests red (null resolution);
// resolving x% against height (or vice versa) turns every vertex assert red.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  attachResolvedClipPath,
  clipShapeContainsPoint,
  parseBasicClipPath,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  ))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_INSTANCE.exports,
  memory: VALUE_CORE_INSTANCE.exports.memory,
});
let priorValueCoreProvider = null;

before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

const BOX = { x: 0, y: 0, w: 200, h: 120 };
const CTX = { fontSize: 16, rootFontSize: 16, viewport: { width: 1000, height: 1000 } };
const VAR_CTX = { ...CTX, vars: { '--cut': '12px' } };

function len(value, unit = 'px', extra = {}) {
  return { type: 'length', value, unit, ...extra };
}

// Kernel clip-path length records travel through f32: 0.7rem at 16px is 11.2
// in f64 but 11.199999809265137 as an f32. Compare resolved polygon vertices
// with an f32-rounding tolerance while keeping the spec literals exact.
function assertPointsMatchF32(actual, expected, label, eps = 1e-5) {
  assert.ok(Array.isArray(actual), `${label}: points must be an array`);
  assert.equal(actual.length, expected.length, `${label}: point count`);
  for (let i = 0; i < expected.length; i += 1) {
    for (const axis of ['x', 'y']) {
      assert.ok(
        Math.abs(actual[i][axis] - expected[i][axis]) <= eps,
        `${label}.points[${i}].${axis}: ${actual[i][axis]} != ${expected[i][axis]} (eps ${eps})`,
      );
    }
  }
}

// The clash .btn shape resolved against a 200x120 box at the origin.
const CLASH_POINTS = [
  { x: 8, y: 0 },
  { x: 200, y: 0 },
  { x: 200, y: 112 },
  { x: 192, y: 120 },
  { x: 0, y: 120 },
  { x: 0, y: 8 },
];

// The boxhead .btn shape with --cut: 12px on the same box:
// calc(100% - 12px) on x = 188, on y = 108; var(--cut) = 12 both axes.
const BOXHEAD_POINTS = [
  { x: 0, y: 0 },
  { x: 188, y: 0 },
  { x: 200, y: 12 },
  { x: 200, y: 120 },
  { x: 12, y: 120 },
  { x: 0, y: 108 },
];

const BOXHEAD_VAR = 'polygon(0 0, calc(100% - var(--cut)) 0, 100% var(--cut), 100% 100%, var(--cut) 100%, 0 calc(100% - var(--cut)))';
const CLASH_LITERAL = 'polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)';

// ---------------------------------------------------------------------------
// clash literal: mixed px / % / calc(% - px) vertices (already conforms —
// pinned so a regression in calc handling cannot silently break cut corners)
// ---------------------------------------------------------------------------

test('M1259 clash 8px chamfer literal resolves to the cut-corner vertices', () => {
  const resolved = resolveClipPathString(CLASH_LITERAL, BOX, CTX);
  assert.ok(resolved, 'clash chamfer polygon must resolve');
  assert.deepEqual(resolved.points, CLASH_POINTS);
  // Cut-off corners are outside, the retained body is inside (the panels
  // must not paint over their neighbours).
  assert.equal(clipShapeContainsPoint(resolved, 2, 2), false, 'top-left chamfer cut-off');
  assert.equal(clipShapeContainsPoint(resolved, 198, 118), false, 'bottom-right chamfer cut-off');
  assert.equal(clipShapeContainsPoint(resolved, 100, 60), true, 'panel body');
  assert.equal(clipShapeContainsPoint(resolved, 4, 20), true, 'below the top-left chamfer edge');
});

// ---------------------------------------------------------------------------
// boxhead var(--cut): bare var() and calc(var()) vertices
// ---------------------------------------------------------------------------

test('M1259 boxhead var(--cut) polygon resolves through ctx.vars', () => {
  const resolved = resolveClipPathString(BOXHEAD_VAR, BOX, VAR_CTX);
  assert.ok(resolved, 'var(--cut) chamfer polygon must resolve when ctx.vars supplies --cut');
  assert.deepEqual(resolved.points, BOXHEAD_POINTS);
  assert.equal(clipShapeContainsPoint(resolved, 196, 4), false, 'top-right chamfer cut-off');
  assert.equal(clipShapeContainsPoint(resolved, 4, 116), false, 'bottom-left chamfer cut-off');
  assert.equal(clipShapeContainsPoint(resolved, 100, 60), true, 'panel body');
});

test('M1259 boxhead var(--cut) with a rem value resolves against rootFontSize', () => {
  const resolved = resolveClipPathString(BOXHEAD_VAR, BOX, { ...CTX, vars: { '--cut': '0.7rem' } });
  assert.ok(resolved);
  // 0.7rem at 16px root = 11.2px: x = 200 - 11.2 = 188.8, y = 120 - 11.2 = 108.8.
  assertPointsMatchF32(resolved.points, [
    { x: 0, y: 0 },
    { x: 188.8, y: 0 },
    { x: 200, y: 11.2 },
    { x: 200, y: 120 },
    { x: 11.2, y: 120 },
    { x: 0, y: 108.8 },
  ], 'rem cut polygon');
});

test('M1259 var() fallback resolves when the custom property is absent', () => {
  const withFallback = 'polygon(0 0, calc(100% - var(--cut, 12px)) 0, 100% var(--cut, 12px), 100% 100%, var(--cut, 12px) 100%, 0 calc(100% - var(--cut, 12px)))';
  const resolved = resolveClipPathString(withFallback, BOX, CTX);
  assert.ok(resolved, 'var(--cut, 12px) must use the fallback without ctx.vars');
  assert.deepEqual(resolved.points, BOXHEAD_POINTS);
});

test('M1259 unresolved var() without fallback fails closed (null parse + null resolve)', () => {
  // No ctx.vars at all: the declaration cannot resolve — it must fail closed
  // to null, never produce full-rectangle geometry from a guessed cut.
  assert.equal(parseBasicClipPath(BOXHEAD_VAR), null, 'bare declaration without vars context stays unparseable');
  assert.equal(resolveClipPathString(BOXHEAD_VAR, BOX, CTX), null, 'no vars supplied -> null');
  assert.equal(resolveClipPathString(BOXHEAD_VAR, BOX, { ...CTX, vars: {} }), null, 'empty vars -> null');
  assert.equal(
    resolveClipPathString(BOXHEAD_VAR, BOX, { ...CTX, vars: { '--other': '9px' } }),
    null,
    'unrelated custom property does not satisfy --cut',
  );
  // A var() in a hand-built calc record with no substitution also fails closed.
  const badRecord = {
    type: 'polygon',
    points: [
      { x: len(0), y: len(0) },
      { x: len(0, 'calc', { expression: 'calc(100% - var(--cut))' }), y: len(0) },
      { x: len(0), y: len(100, '%') },
    ],
  };
  assert.equal(resolveClipPathForBox(badRecord, BOX, CTX), null, 'calc(var()) without ctx.vars fails closed');
  // With ctx.vars the same hand-built record resolves (substitution at resolve).
  const ok = resolveClipPathForBox(badRecord, BOX, VAR_CTX);
  assert.ok(ok);
  assert.deepEqual(ok.points[1], { x: 188, y: 0 });
});

test('M1259 parseBasicClipPath accepts ctx.vars and keeps calc tokens symbolic', () => {
  // parseBasicClipPath(text, ctx) — second argument carries the var map.
  const parsed = parseBasicClipPath(BOXHEAD_VAR, VAR_CTX);
  assert.ok(parsed, 'parse with ctx.vars must succeed');
  assert.deepEqual(parsed.points[1].x, len(0, 'calc', { expression: 'calc(100% - 12px)' }));
  assert.deepEqual(parsed.points[2].y, len(12, 'px'));
  assert.deepEqual(parsed.points[4].x, len(12, 'px'));
  // Without the vars context the same text stays unparseable.
  assert.equal(parseBasicClipPath(BOXHEAD_VAR), null);
  assert.equal(parseBasicClipPath(BOXHEAD_VAR, CTX), null);
});

// ---------------------------------------------------------------------------
// pre-resolved calc(100% - 12px) expressions (module coordinate convention:
// absolute px, box origin included — BOX origin is (0,0) here)
// ---------------------------------------------------------------------------

test('M1259 pre-resolved calc(100% - 12px) boxhead polygon resolves per axis', () => {
  const resolved = resolveClipPathString(
    'polygon(0 0, calc(100% - 12px) 0, 100% 12px, 100% 100%, 12px 100%, 0 calc(100% - 12px))',
    BOX,
    CTX,
  );
  assert.ok(resolved);
  assert.deepEqual(resolved.points, BOXHEAD_POINTS);
  // Same vertices through the structured-record path.
  const viaRecord = resolveClipPathForBox(
    {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [
        { x: len(0), y: len(0) },
        { x: len(0, 'calc', { expression: 'calc(100% - 12px)' }), y: len(0) },
        { x: len(100, '%'), y: len(12) },
        { x: len(100, '%'), y: len(100, '%') },
        { x: len(12), y: len(100, '%') },
        { x: len(0), y: len(0, 'calc', { expression: 'calc(100% - 12px)' }) },
      ],
    },
    BOX,
    VAR_CTX,
  );
  assert.deepEqual(viaRecord.points, BOXHEAD_POINTS);
});

test('M1259 calc percentages resolve against width for x and height for y (offset box)', () => {
  const offsetBox = { x: 10, y: 20, w: 200, h: 120 };
  const resolved = resolveClipPathString(
    'polygon(0 0, calc(100% - 12px) 0, 100% 12px, 100% 100%, 12px 100%, 0 calc(100% - 12px))',
    offsetBox,
    CTX,
  );
  assert.ok(resolved);
  // Origin (10, 20) included; x calc against 200, y calc against 120.
  assert.deepEqual(resolved.points, [
    { x: 10, y: 20 },
    { x: 198, y: 20 },
    { x: 210, y: 32 },
    { x: 210, y: 140 },
    { x: 22, y: 140 },
    { x: 10, y: 128 },
  ]);
});

// ---------------------------------------------------------------------------
// clip-path: inherit — resolves through parent clip metadata, not `none`
// ---------------------------------------------------------------------------

// Parent symbolic clip: the clash chamfer (structured record form).
const PARENT_CLASH = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [
    { x: len(8), y: len(0) },
    { x: len(100, '%'), y: len(0) },
    { x: len(100, '%'), y: len(0, 'calc', { expression: 'calc(100% - 8px)' }) },
    { x: len(0, 'calc', { expression: 'calc(100% - 8px)' }), y: len(100, '%') },
    { x: len(0), y: len(100, '%') },
    { x: len(0), y: len(8) },
  ],
};

test('M1259 {type:inherit} resolves through ctx.parentClipPath against the child box', () => {
  const ctx = { ...CTX, parentClipPath: PARENT_CLASH };
  const resolved = resolveClipPathForBox({ type: 'inherit' }, BOX, ctx);
  assert.ok(resolved, 'inherit must resolve via parentClipPath, not collapse to null/none');
  // Percentages/calc re-resolve against the CHILD box (the ::before paints
  // inside its own border box, inset 1px in the games).
  assert.deepEqual(resolved.points, CLASH_POINTS);

  const attached = attachResolvedClipPath({ clipPath: { type: 'inherit' } }, BOX, ctx);
  assert.deepEqual(attached.resolvedClipPath.points, CLASH_POINTS);
  assert.deepEqual(attached.clipBox, BOX);
  assert.deepEqual(attached.clipPath, { type: 'inherit' }, 'symbolic inherit record preserved verbatim');
});

test('M1259 string clipPath "inherit" resolves through ctx.parentClipPath', () => {
  const ctx = { ...CTX, parentClipPath: PARENT_CLASH };
  const attached = attachResolvedClipPath({ clipPath: 'inherit' }, BOX, ctx);
  assert.ok(attached.resolvedClipPath, 'string-form inherit must attach resolved geometry');
  assert.deepEqual(attached.resolvedClipPath.points, CLASH_POINTS);
  assert.equal(attached.clipPath, 'inherit', 'symbolic string preserved verbatim');
});

test('M1259 resolveClipPathString("inherit", box, ctx) resolves via parentClipPath', () => {
  const ctx = { ...CTX, parentClipPath: PARENT_CLASH };
  assert.deepEqual(resolveClipPathString('inherit', BOX, ctx).points, CLASH_POINTS);
  assert.deepEqual(resolveClipPathString('INHERIT', BOX, ctx).points, CLASH_POINTS);
  assert.deepEqual(resolveClipPathString('  inherit  ', BOX, ctx).points, CLASH_POINTS);
});

test('M1259 inherit chains through a parent that itself inherits', () => {
  const ctx = {
    ...CTX,
    parentClipPath: { type: 'inherit', parentClipPath: PARENT_CLASH },
  };
  const resolved = resolveClipPathForBox({ type: 'inherit' }, BOX, ctx);
  assert.ok(resolved, 'two-level inherit chain must resolve');
  assert.deepEqual(resolved.points, CLASH_POINTS);
});

test('M1259 inherit without parent metadata fails closed (null, record unchanged)', () => {
  assert.equal(resolveClipPathForBox({ type: 'inherit' }, BOX, CTX), null);
  assert.equal(resolveClipPathString('inherit', BOX, CTX), null);
  const extras = { clipPath: { type: 'inherit' } };
  assert.equal(attachResolvedClipPath(extras, BOX, CTX), extras, 'unresolvable inherit returned by reference');
  // A parent clip that cannot itself resolve also fails closed.
  const badCtx = { ...CTX, parentClipPath: { type: 'polygon', points: [] } };
  assert.equal(resolveClipPathForBox({ type: 'inherit' }, BOX, badCtx), null);
  // Cyclic inherit (self-referential parent) fails closed instead of looping.
  const cyclic = { type: 'inherit' };
  cyclic.parentClipPath = cyclic;
  assert.equal(resolveClipPathForBox({ type: 'inherit' }, BOX, { ...CTX, parentClipPath: cyclic }), null);
});

test('M1259 inherit re-resolves percentages against the child box, not the parent box', () => {
  // Parent clip authored for a 400x200 box; the ::before child is 200x120.
  // CSS `inherit` copies the computed shape; percentages in clip-path
  // resolve against the element's own reference box, so the child geometry
  // must use 200/120 — never the parent's 400/200.
  const ctx = { ...CTX, parentClipPath: PARENT_CLASH };
  const childBox = { x: 1, y: 1, w: 200, h: 120 };
  const resolved = resolveClipPathForBox({ type: 'inherit' }, childBox, ctx);
  assert.ok(resolved);
  assert.deepEqual(resolved.points, CLASH_POINTS.map((p) => ({ x: p.x + 1, y: p.y + 1 })));
});

test('M1259 parent resolved geometry passes through inherit when supplied', () => {
  // ctx.parentResolvedClipPath carries already-concrete px geometry (e.g.
  // a parent whose symbolic record did not survive). Inherit returns it
  // verbatim — it is already absolute layout px.
  const parentResolved = { type: 'polygon', fillRule: 'nonzero', points: CLASH_POINTS.map((p) => ({ ...p })) };
  const ctx = { ...CTX, parentResolvedClipPath: parentResolved };
  const resolved = resolveClipPathForBox({ type: 'inherit' }, BOX, ctx);
  assert.ok(resolved);
  assert.deepEqual(resolved.points, CLASH_POINTS);
});

test('M1259 extras-carried parent clip metadata resolves inherit', () => {
  // Assembly wiring may stamp the parent clip on the extras record itself
  // (non-enumerable `parentClipPath`, mirroring `clipReferenceInsets`).
  const extras = { clipPath: { type: 'inherit' } };
  Object.defineProperty(extras, 'parentClipPath', { value: PARENT_CLASH, enumerable: false });
  const attached = attachResolvedClipPath(extras, BOX, CTX);
  assert.deepEqual(attached.resolvedClipPath.points, CLASH_POINTS);
  assert.equal(Object.keys(attached).includes('parentClipPath'), false, 'stamp stays non-enumerable metadata');
});

test('M1259 none stays none: inherit of a none parent is null, explicit none never resolves', () => {
  const noneCtx = { ...CTX, parentClipPath: null };
  assert.equal(resolveClipPathForBox({ type: 'inherit' }, BOX, noneCtx), null);
  assert.equal(resolveClipPathString('none', BOX, { ...CTX, parentClipPath: PARENT_CLASH }), null);
  assert.equal(parseBasicClipPath('inherit'), null, 'bare inherit has no shape without parent metadata');
  assert.equal(parseBasicClipPath('none'), null);
});

// ---------------------------------------------------------------------------
// var() in other shapes + hostile/error edges for the new paths
// ---------------------------------------------------------------------------

test('M1259 var() inside inset()/circle() calc resolves through ctx.vars', () => {
  const inset = resolveClipPathString('inset(calc(10% - var(--cut)) round calc(var(--cut) + 2px))', BOX, VAR_CTX);
  assert.ok(inset);
  // top/bottom: 10% of 120 - 12 = 0; left/right: 10% of 200 - 12 = 8.
  assert.deepEqual(inset.rect, { x: 8, y: 0, w: 184, h: 120 });
  // round: 12 + 2 = 14 on both axes (px arm, axis-independent). The
  // single-list radius keeps the legacy `vertical: null` shape because the
  // height-axis re-resolution (`calc(12px + 2px)`, no % term) coincides with
  // the horizontal values — downstream treats null as "reuse horizontal".
  assert.deepEqual(inset.round.horizontal, [14, 14, 14, 14]);
  assert.equal(inset.round.vertical, null);

  const circle = resolveClipPathString('circle(calc(50% - var(--cut)) at center)', BOX, VAR_CTX);
  assert.ok(circle);
  assert.deepEqual(circle.center, { x: 100, y: 60 });
  // 50% of hypot(200,120)/sqrt(2) - 12.
  const expected = 0.5 * (Math.hypot(200, 120) / Math.SQRT2) - 12;
  assert.ok(Math.abs(circle.radius - expected) < 1e-9, `radius ${circle.radius} ~= ${expected}`);
});

test('M1259/ADR-037 var/inherit CSS grammar misses return null while throwing host getters fail closed', () => {
  // Self-referential var (infinite substitution) -> null, no hang/throw.
  const cyclicVars = { ...CTX, vars: { '--cut': 'var(--cut)' } };
  assert.equal(resolveClipPathString(BOXHEAD_VAR, BOX, cyclicVars), null);
  // var() resolving to a non-length -> null (CSS var() grammar contract).
  assert.equal(resolveClipPathString(BOXHEAD_VAR, BOX, { ...CTX, vars: { '--cut': 'red' } }), null);
  // vars map with a throwing getter -> typed fail-closed error with cause.
  const hostileVars = {};
  Object.defineProperty(hostileVars, '--cut', { get() { throw new Error('boom'); } });
  assert.throws(
    () => resolveClipPathString(BOXHEAD_VAR, BOX, { ...CTX, vars: hostileVars }),
    (error) => error.code === 'CLIP_PATH_ERROR' && error.cause?.message === 'boom',
  );
  // Non-object vars / non-string values -> null where the var is needed.
  assert.equal(resolveClipPathString(BOXHEAD_VAR, BOX, { ...CTX, vars: 'nope' }), null);
  assert.equal(resolveClipPathString(BOXHEAD_VAR, BOX, { ...CTX, vars: { '--cut': 12 } }), null);
  // Hostile parentClipPath getter -> typed error, never swallowed to null.
  const hostileCtx = {};
  Object.defineProperty(hostileCtx, 'parentClipPath', { get() { throw new Error('boom'); } });
  assert.throws(
    () => resolveClipPathForBox({ type: 'inherit' }, BOX, hostileCtx),
    (error) => error.code === 'CLIP_PATH_ERROR' && error.cause?.message === 'boom',
  );
  // var() payload that breaks out of the calc (unbalanced parens) -> null.
  assert.equal(
    resolveClipPathString('polygon(0 0, calc(100% - var(--cut)) 0, 0 100%)', BOX, { ...CTX, vars: { '--cut': '12px)' } }),
    null,
  );
});

test('M1259 no-space calc(100%-8px) stays invalid (CSS requires spaces around -)', () => {
  // Pin the existing invalid-calc contract: whitespace-less binary minus is
  // two adjacent dimensions, not a subtraction — the whole shape is null.
  assert.equal(
    resolveClipPathString('polygon(8px 0, 100% 0, 100% calc(100%-8px), calc(100%-8px) 100%, 0 100%)', BOX, CTX),
    null,
  );
});
