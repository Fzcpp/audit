// M800 STCLIP: parity regression for the indexed-loop rewrite of
// src/air-render/stencil-clip.mjs. Pure Node, deterministic (no wall-clock
// assertions): exact normalized geometry, winding/ordering, nested clips,
// rounded rects, empty/degenerate clips and multi-rect withClip inputs.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStencilClipStack,
  normalizeClipShape,
  polygonSignedArea,
  triangulateSimplePolygon,
  STENCIL_CLIP_ERROR_CODES,
} from '../../src/air-render/stencil-clip.mjs';

const GL = Object.freeze({
  STENCIL_TEST: 0x0b90, DEPTH_TEST: 0x0b71, BLEND: 0x0be2, CULL_FACE: 0x0b44, SCISSOR_TEST: 0x0c11,
  COLOR_WRITEMASK: 0x0c23, SCISSOR_BOX: 0x0c10, STENCIL_WRITEMASK: 0x0b98,
  STENCIL_FUNC: 0x0b92, STENCIL_REF: 0x0b97, STENCIL_VALUE_MASK: 0x0b93,
  STENCIL_FAIL: 0x0b94, STENCIL_PASS_DEPTH_FAIL: 0x0b95, STENCIL_PASS_DEPTH_PASS: 0x0b96,
  FRONT: 0x0404, BACK: 0x0405, ALWAYS: 0x0207, EQUAL: 0x0202, NEVER: 0x0200,
  KEEP: 0x1e00, ZERO: 0, INVERT: 0x150a, TRIANGLES: 0x0004,
});

function createGl() {
  const calls = [];
  return {
    ...GL,
    calls,
    enable(c) { calls.push(['enable', c]); },
    disable(c) { calls.push(['disable', c]); },
    colorMask(...a) { calls.push(['colorMask', ...a]); },
    scissor(...a) { calls.push(['scissor', ...a]); },
    stencilMask(m) { calls.push(['stencilMask', m]); },
    stencilFunc(f, r, m) { calls.push(['stencilFunc', f, r, m]); },
    stencilOp(a, b, c) { calls.push(['stencilOp', a, b, c]); },
    getParameter() { return undefined; },
    isEnabled() { return false; },
  };
}

function createStack(extra = {}) {
  const gl = createGl();
  const draws = [];
  const clears = [];
  const scissors = [];
  const stack = createStencilClipStack(gl, {
    drawGeometry: (vertices, mode) => draws.push([mode, vertices]),
    clearStencilBit: (info) => clears.push({ level: info.level, bit: info.bit, bounds: info.bounds.slice(), phase: info.phase }),
    setClipScissor: (b) => scissors.push(b.slice()),
    ...extra,
  });
  return { gl, stack, draws, clears, scissors };
}

const RECT_A = { kind: 'rect', rect: [10, 10, 20, 20] };
const RECT_B = { kind: 'rect', rect: [0, 0, 40, 40] };
const CIRCLE = { kind: 'circle', cx: 32, cy: 32, rx: 12 };
const L_SHAPE = [[10, 10], [50, 10], [50, 25], [25, 25], [25, 50], [10, 50]];
const BOWTIE = [[8, 8], [40, 40], [40, 8], [8, 40]];

test('M800 rect normalization keeps exact center-fan vertices, winding and bounds', () => {
  const n = normalizeClipShape(RECT_A);
  assert.deepEqual(n.bounds, [10, 10, 20, 20]);
  assert.deepEqual(n.triangles, [
    [[20, 20], [10, 10], [30, 10]],
    [[20, 20], [30, 10], [30, 30]],
    [[20, 20], [30, 30], [10, 30]],
    [[20, 20], [10, 30], [10, 10]],
  ]);
  for (const tri of n.triangles) assert.ok(polygonSignedArea(tri) > 0, 'rect fan is CCW (y-up)');
});

test('M800 rounded rect normalization: CSS radius clamp, arc counts, center and area', () => {
  const clamped = normalizeClipShape({ kind: 'rect', rect: [0, 0, 40, 40], radii: [[30, 30], [30, 30], [30, 30], [30, 30]] });
  assert.deepEqual(clamped.radii, [[20, 20], [20, 20], [20, 20], [20, 20]]);
  assert.equal(clamped.triangles.length, 80, '20 segments/quarter x 4 corners, consecutive arc joints deduped');
  let area = 0;
  for (const tri of clamped.triangles) {
    assert.deepEqual(tri[0], [20, 20], 'fan center stays [x+w/2, y+h/2]');
    assert.ok(polygonSignedArea(tri) > 0, 'rounded fan stays CCW');
    area += polygonSignedArea(tri);
  }
  assert.ok(Math.abs(area - 400 * Math.PI) < 2, `rounded area ~400*pi, got ${area}`);
  const oneCorner = normalizeClipShape({ kind: 'rect', rect: [0, 0, 40, 40], radii: [[2, 2], [0, 0], [0, 0], [0, 0]] });
  assert.equal(oneCorner.triangles.length, 12, '3 sharp corners + 9-point 8-segment arc (>=8 per quarter)');
  assert.ok(oneCorner.triangles.some((t) => t[1][0] === 0 && t[1][1] === 0), 'sharp corner [0,0] is a boundary vertex');
  const inset = normalizeClipShape({ kind: 'inset', rect: [8, 8, 48, 48], radii: [[14, 14], [0, 0], [10, 6], [14, 14]] });
  assert.deepEqual(inset.bounds, [8, 8, 48, 48]);
  assert.equal(inset.kind, 'inset');
  assert.equal(inset.fillRule, null);
});

test('M800 polygon triangulation parity: ordering, winding, dedupe and even-odd fan', () => {
  const ccw = normalizeClipShape({ kind: 'polygon', points: L_SHAPE, fillRule: 'nonzero' });
  assert.equal(ccw.points.length, 6);
  assert.deepEqual(ccw.bounds, [10, 10, 40, 40]);
  assert.equal(ccw.triangles.length, 4, 'n - 2 ears');
  let area = 0;
  for (const tri of ccw.triangles) {
    assert.ok(polygonSignedArea(tri) > 0, 'input CCW -> triangles CCW');
    area += polygonSignedArea(tri);
  }
  assert.ok(Math.abs(area - polygonSignedArea(L_SHAPE)) < 1e-9, 'ear-clip area equals shoelace area');
  const cw = normalizeClipShape({ kind: 'polygon', points: L_SHAPE.slice().reverse(), fillRule: 'nonzero' });
  assert.equal(cw.triangles.length, 4);
  for (const tri of cw.triangles) assert.ok(polygonSignedArea(tri) > 0, 'normalizeClipShape ear-clips on the CCW copy so triangles stay CCW');
  const cwDirect = triangulateSimplePolygon(L_SHAPE.slice().reverse());
  assert.equal(cwDirect.length, 4);
  for (const tri of cwDirect) assert.ok(polygonSignedArea(tri) < 0, 'triangulateSimplePolygon preserves clockwise input winding');
  const direct = triangulateSimplePolygon(L_SHAPE);
  assert.deepEqual(direct, ccw.triangles, 'triangulateSimplePolygon matches normalizeClipShape ordering');
  const dup = normalizeClipShape({ kind: 'polygon', points: [[0, 0], [40, 0], [40, 0], [40, 40], [0, 40], [0, 0]], fillRule: 'nonzero' });
  assert.equal(dup.points.length, 4, 'consecutive and closing duplicates removed');
  assert.equal(dup.triangles.length, 2);
  const evenodd = normalizeClipShape({ kind: 'polygon', points: BOWTIE, fillRule: 'evenodd' });
  assert.deepEqual(evenodd.bounds, [8, 8, 32, 32]);
  assert.equal(evenodd.triangles.length, 3, 'exterior-origin fan skips the zero-orientation diagonal edge');
  for (const tri of evenodd.triangles) {
    assert.deepEqual(tri[0], [6.4, 6.4], 'fan origin = [minX - pad, minY - pad] = [8 - 1.6, 8 - 1.6]');
    assert.ok(tri[0][0] < 8, 'fan origin is strictly outside bounds');
  }
});

test('M800 degenerate and empty clips keep exact typed error codes and NEVER content state', () => {
  const bad = [
    [{ kind: 'rect', rect: [0, 0, 0, 10] }, 'INVALID_SHAPE'],
    [{ kind: 'polygon', points: [[0, 0], [10, 0], [20, 0]], fillRule: 'evenodd' }, 'DEGENERATE_POLYGON'],
    [{ kind: 'polygon', points: BOWTIE, fillRule: 'nonzero' }, 'SELF_INTERSECTING_NONZERO'],
    [{ kind: 'rect', rect: [0, 0, 10, 10], radii: [[1, 2, 3], [0, 0], [0, 0], [0, 0]] }, 'INVALID_SHAPE'],
    [{ kind: 'circle', cx: 0, cy: 0, rx: 0 }, 'INVALID_SHAPE'],
  ];
  for (const [shape, code] of bad) {
    assert.throws(() => normalizeClipShape(shape), (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES[code]);
  }
  const { stack } = createStack();
  const empty = stack.pushEmpty([1, 2, 0, 0]);
  assert.equal(empty.mode, 'empty');
  assert.equal(empty.reason, 'empty-clip');
  assert.equal(empty.bit, 0);
  assert.equal(empty.activeMask, 0);
  assert.equal(empty.emptyDepth, 1);
  const desc = stack.prepareForContentDraw();
  assert.equal(desc.mode, 'empty');
  assert.equal(desc.empty, true);
  assert.equal(desc.stencilFunc, GL.NEVER);
  assert.deepEqual(desc.bits, []);
  assert.deepEqual(desc.stencilOp, [GL.KEEP, GL.KEEP, GL.KEEP]);
  const popped = stack.pop();
  assert.equal(popped.mode, 'empty');
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getState().emptyDepth, 0);
  assert.throws(() => stack.pushEmpty([0, 0, -1, 0]), (err) => err.code === STENCIL_CLIP_ERROR_CODES.INVALID_BOUNDS);
  assert.throws(() => stack.pop(), (err) => err.code === STENCIL_CLIP_ERROR_CODES.STACK_UNDERFLOW);
});

test('M800 nested clips: bit planes, descriptors, getState frames and empty overlay', () => {
  const { stack, draws, clears, scissors } = createStack();
  const p0 = stack.push(RECT_A);
  assert.deepEqual([p0.mode, p0.depth, p0.level, p0.bit, p0.activeMask, p0.triangleCount], ['stencil', 1, 0, 1, 1, 4]);
  const p1 = stack.push(CIRCLE);
  assert.deepEqual([p1.depth, p1.level, p1.bit, p1.activeMask], [2, 1, 2, 3]);
  assert.equal(p1.triangleCount, 48, 'radius 12 -> 12 segments x 4 quarters');
  stack.pushEmpty([0, 0, 5, 5]);
  const desc = stack.prepareForContentDraw();
  assert.equal(desc.mode, 'empty');
  assert.equal(desc.stencilFunc, GL.NEVER);
  assert.deepEqual(desc.bits, [1, 2]);
  assert.deepEqual([desc.depth, desc.activeStencilDepth, desc.emptyDepth, desc.overflowDepth], [3, 2, 1, 0]);
  assert.equal(desc.activeMask, 3);
  const state = stack.getState();
  assert.deepEqual(state.bits, [1, 2]);
  assert.deepEqual(state.frames.map((f) => [f.mode, f.level, f.bit, f.depth, f.activeMask]), [
    ['stencil', 0, 1, 1, 1],
    ['stencil', 1, 2, 2, 3],
    ['empty', null, 0, 3, 3],
  ]);
  assert.equal(state.frames[0].bounds === p0.bounds, false, 'getState frames never alias returned descriptor bounds');
  stack.pop();
  const parentDesc = stack.prepareForContentDraw();
  assert.equal(parentDesc.mode, 'stencil');
  assert.equal(parentDesc.stencilFunc, GL.EQUAL);
  assert.equal(parentDesc.ref, 3);
  stack.pop();
  stack.pop();
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
  assert.equal(clears.length, 4, 'push/pop clear hook fires for both stencil levels');
  assert.deepEqual(clears.map((c) => [c.bit, c.phase]), [[1, 'push'], [2, 'push'], [2, 'pop'], [1, 'pop']]);
  assert.deepEqual(scissors, [[10, 10, 20, 20], [20, 20, 24, 24]]);
  assert.ok(draws.length > 0);
  assert.ok(draws[0][1] instanceof Float32Array);
});

test('M800 multi-rect withClip and overflow: fresh bounds copies, balanced stack, fbo-overflow depth 8', () => {
  const { stack, draws, clears } = createStack();
  const shapes = [RECT_A, RECT_A, { kind: 'rect', rect: [0, 0, 8, 8] }, { kind: 'rect', rect: [4, 4, 8, 8] }];
  let seen = null;
  const result = stack.withClip(shapes, (desc) => {
    seen = { mode: desc.mode, depth: desc.depth, mask: desc.activeMask, bits: desc.bits.slice(), ref: desc.ref, fn: desc.stencilFunc, op: desc.stencilOp, stencilMask: desc.stencilMask };
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.deepEqual(seen, { mode: 'stencil', depth: 4, mask: 15, bits: [1, 2, 4, 8], ref: 15, fn: GL.EQUAL, op: [GL.KEEP, GL.KEEP, GL.KEEP], stencilMask: 0 });
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
  const pushResult = stack.push(RECT_A);
  pushResult.bounds[0] = 9999;
  assert.deepEqual(stack.getState().frames[0].bounds, [10, 10, 20, 20], 'mutating returned push bounds never corrupts stored frames');
  stack.pop();
  const clearBefore = clears.length;
  assert.equal(clearBefore, 4 * 2 + 2, 'withClip clears 4 levels on push+pop; the push/pop probe above added 2');
  const beforeDraws = draws.length;
  stack.withClip(shapes, () => {});
  assert.equal(draws.length - beforeDraws, 4, 'hook-based clear emits one coverage draw per pushed level');
  assert.equal(clears.length - clearBefore, 8, 'second withClip clears again on push and pop');
  assert.throws(() => stack.withClip([], () => {}), (err) => err.code === STENCIL_CLIP_ERROR_CODES.INVALID_SHAPE);
  assert.equal(stack.getState().depth, 0);
  const res = [];
  for (let i = 0; i < 8; i += 1) res.push(stack.push({ kind: 'rect', rect: [i, i, 10, 10] }));
  assert.deepEqual(res.map((r) => r.mode), ['stencil', 'stencil', 'stencil', 'stencil', 'stencil', 'stencil', 'stencil', 'fbo-overflow']);
  assert.deepEqual([res[7].depth, res[7].level, res[7].bit, res[7].activeMask, res[7].reason, res[7].maxDepth], [8, null, 0, 0x7f, 'clip-depth-exceeded', 7]);
  assert.deepEqual(res[7].bounds, [7, 7, 10, 10]);
  assert.equal(stack.getState().overflowDepth, 1);
  assert.deepEqual(stack.getState().bits, [1, 2, 4, 8, 16, 32, 64]);
  for (let i = 0; i < 8; i += 1) stack.pop();
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
});

test('M800 drawClipped single-shape path: descriptor, geometry buffers and bounds isolation', () => {
  const { stack, draws, clears } = createStack({ clearStencilBit: undefined, setClipScissor: undefined });
  const first = stack.drawClipped(RECT_A, () => {});
  assert.deepEqual([first.mode, first.depth, first.level, first.bit, first.activeMask, first.triangleCount], ['stencil', 1, 0, 1, 1, 4]);
  assert.deepEqual(first.bounds, [10, 10, 20, 20]);
  first.bounds[0] = 12345;
  const second = stack.drawClipped(RECT_A, () => {});
  assert.deepEqual(second.bounds, [10, 10, 20, 20], 'drawClipped returns a fresh bounds slice');
  assert.deepEqual([second.mode, second.depth, second.level, second.bit, second.activeMask, second.fillRule, second.triangleCount], ['stencil', 1, 0, 1, 1, null, 4]);
  let contentDesc = null;
  stack.drawClipped(CIRCLE, (desc) => {
    contentDesc = { mode: desc.mode, stencilFunc: desc.stencilFunc, ref: desc.ref, mask: desc.mask, stencilMask: desc.stencilMask, activeMask: desc.activeMask, bits: desc.bits.slice() };
  });
  assert.deepEqual(contentDesc, { mode: 'stencil', stencilFunc: GL.EQUAL, ref: 1, mask: 1, stencilMask: 0, activeMask: 1, bits: [1] });
  assert.equal(stack.getState().depth, 0);
  assert.equal(clears.length, 0);
  assert.equal(draws.length, 9, 'each drawClipped = bbox clear quad + coverage draw + pop clear quad');
  assert.deepEqual(Array.from(draws[0][1]), [10, 10, 30, 10, 30, 30, 10, 10, 30, 30, 10, 30]);
  assert.ok(draws[0][1] instanceof Float32Array);
  assert.deepEqual(Array.from(draws[1][1]), [
    20, 20, 10, 10, 30, 10,
    20, 20, 30, 10, 30, 30,
    20, 20, 30, 30, 10, 30,
    20, 20, 10, 30, 10, 10,
  ], 'coverage triangles keep exact rect fan vertex order');
});
