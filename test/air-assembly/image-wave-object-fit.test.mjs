import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  normalizeObjectFitKeyword,
  normalizeImageRendering,
  resolveObjectPositionOffsets,
  resolveObjectFitConcrete,
  intersectImageRects,
  resolveSvgIntrinsicSize,
  normalizeImageDescriptors,
} from '../../src/air-assembly/image-resources.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const PRIOR_PROVIDER = getValueCoreAdapterProvider();
let boundAdapter = null;

test.before(() => {
  const wasmBytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  boundAdapter = createValueCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  setValueCoreAdapterProvider(boundAdapter);
});

test.after(() => {
  setValueCoreAdapterProvider(PRIOR_PROVIDER);
  assert.equal(getValueCoreAdapterProvider(), PRIOR_PROVIDER);
});

test('normalizeObjectFitKeyword maps all five modes and degrades unknown to fill', () => {
  assert.equal(normalizeObjectFitKeyword('fill'), 'fill');
  assert.equal(normalizeObjectFitKeyword('CONTAIN'), 'contain');
  assert.equal(normalizeObjectFitKeyword(' cover '), 'cover');
  assert.equal(normalizeObjectFitKeyword('none'), 'none');
  assert.equal(normalizeObjectFitKeyword('scale-down'), 'scale-down');
  assert.equal(normalizeObjectFitKeyword('scaledown'), 'scale-down');
  assert.equal(normalizeObjectFitKeyword('bogus'), 'fill');
  assert.equal(normalizeObjectFitKeyword('bogus', null), null);
  assert.equal(normalizeObjectFitKeyword(42), 'fill');
  assert.equal(normalizeObjectFitKeyword(null), 'fill');
  assert.equal(normalizeObjectFitKeyword(undefined, 'contain'), 'contain');
});

test('normalizeImageRendering maps pixelated/crisp-edges to nearest, rest to linear', () => {
  assert.deepEqual(normalizeImageRendering('pixelated'), { keyword: 'pixelated', sampling: 'nearest', filter: 'nearest' });
  assert.deepEqual(normalizeImageRendering('crisp-edges'), { keyword: 'crisp-edges', sampling: 'nearest', filter: 'nearest' });
  assert.deepEqual(normalizeImageRendering('CRISP_EDGES'), { keyword: 'crisp-edges', sampling: 'nearest', filter: 'nearest' });
  assert.deepEqual(normalizeImageRendering('smooth'), { keyword: 'smooth', sampling: 'linear', filter: 'linear' });
  assert.deepEqual(normalizeImageRendering('auto'), { keyword: 'auto', sampling: 'linear', filter: 'linear' });
  assert.deepEqual(normalizeImageRendering('bogus'), { keyword: 'auto', sampling: 'linear', filter: 'linear' });
  assert.deepEqual(normalizeImageRendering(null), { keyword: 'auto', sampling: 'linear', filter: 'linear' });
  assert.deepEqual(normalizeImageRendering(7), { keyword: 'auto', sampling: 'linear', filter: 'linear' });
});

test('resolveObjectPositionOffsets: 50% centers, keywords and px offsets', () => {
  // content 200x100, concrete 100x50 -> free space 100x50
  assert.deepEqual(resolveObjectPositionOffsets('50% 50%', 200, 100, 100, 50), { x: 50, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets('left top', 200, 100, 100, 50), { x: 0, y: 0 });
  assert.deepEqual(resolveObjectPositionOffsets('right bottom', 200, 100, 100, 50), { x: 100, y: 50 });
  assert.deepEqual(resolveObjectPositionOffsets('center', 200, 100, 100, 50), { x: 50, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets('top', 200, 100, 100, 50), { x: 50, y: 0 });
  assert.deepEqual(resolveObjectPositionOffsets('10px 20px', 200, 100, 100, 50), { x: 10, y: 20 });
  assert.deepEqual(resolveObjectPositionOffsets('0% 100%', 200, 100, 100, 50), { x: 0, y: 50 });
  assert.deepEqual(resolveObjectPositionOffsets(undefined, 200, 100, 100, 50), { x: 50, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets('bogus tokens here', 200, 100, 100, 50), { x: 50, y: 25 });
});

test('resolveObjectPositionOffsets: 4-value keyword-offset syntax', () => {
  // free space 100x50: right 10px -> x = 100 - 10 = 90; bottom 5% -> y = 50 - 0.05*50 = 47.5
  assert.deepEqual(resolveObjectPositionOffsets('right 10px bottom 5%', 200, 100, 100, 50), { x: 90, y: 47.5 });
  assert.deepEqual(resolveObjectPositionOffsets('left 10px top 20px', 200, 100, 100, 50), { x: 10, y: 20 });
  assert.deepEqual(resolveObjectPositionOffsets('bottom 10% right 10%', 200, 100, 100, 50), { x: 90, y: 45 });
  assert.deepEqual(resolveObjectPositionOffsets({ x: 'left', y: 'bottom' }, 200, 100, 100, 50), { x: 0, y: 50 });
  assert.deepEqual(resolveObjectPositionOffsets({ x: '25%', y: '10px' }, 200, 100, 100, 50), { x: 25, y: 10 });
});

test('resolveObjectPositionOffsets: non-finite sizes clamp to finite values and throwing getters propagate', () => {
  const hostile = [
    resolveObjectPositionOffsets('50% 50%', NaN, Infinity, NaN, -5),
    resolveObjectPositionOffsets('10px 10px', 'x', null, undefined, {}),
    resolveObjectPositionOffsets(42, 200, 100, 100, 50),
    resolveObjectPositionOffsets('left top right', 200, 100, 100, 50),
  ];
  for (const out of hostile) {
    assert.ok(Number.isFinite(out.x), `x finite: ${out.x}`);
    assert.ok(Number.isFinite(out.y), `y finite: ${out.y}`);
  }
  const boom = new Error('hostile');
  const throwing = {};
  Object.defineProperty(throwing, 'x', { get() { throw boom; } });
  assert.throws(() => resolveObjectPositionOffsets(throwing, 200, 100, 100, 50), (err) => err === boom);
});

test('intersectImageRects clips and degrades to zero rect on hostile input', () => {
  assert.deepEqual(
    intersectImageRects({ x: 0, y: 0, w: 100, h: 100 }, { x: 50, y: 50, w: 100, h: 100 }),
    { x: 50, y: 50, w: 50, h: 50 },
  );
  assert.deepEqual(intersectImageRects({ x: 0, y: 0, w: 10, h: 10 }, { x: 100, y: 100, w: 10, h: 10 }), { x: 100, y: 100, w: 0, h: 0 });
  assert.deepEqual(intersectImageRects(null, { x: 0, y: 0, w: 5, h: 5 }), { x: 0, y: 0, w: 0, h: 0 });
  assert.deepEqual(intersectImageRects({ x: NaN, y: Infinity, w: -3, h: 5 }, { x: 0, y: 0, w: 5, h: 5 }), { x: 0, y: 0, w: 0, h: 0 });
});

test('resolveObjectFitConcrete: fill/contain/cover/none/scale-down rects', () => {
  const contentRect = { x: 10, y: 20, w: 200, h: 100 };
  const natural = { width: 400, height: 100 };

  const fill = resolveObjectFitConcrete({ fit: 'fill', contentRect, natural, position: '50% 50%' });
  assert.equal(fill.broken, false);
  assert.deepEqual(fill.concreteRect, { x: 10, y: 20, w: 200, h: 100 });
  assert.deepEqual(fill.visibleRect, { x: 10, y: 20, w: 200, h: 100 });
  assert.deepEqual(fill.uvFractions, [0, 0, 1, 1]);

  const contain = resolveObjectFitConcrete({ fit: 'contain', contentRect, natural, position: '50% 50%' });
  // scale = min(200/400, 100/100) = 0.5 -> 200x50, centered y offset 25
  assert.deepEqual(contain.concreteRect, { x: 10, y: 45, w: 200, h: 50 });
  assert.deepEqual(contain.visibleRect, { x: 10, y: 45, w: 200, h: 50 });

  const cover = resolveObjectFitConcrete({ fit: 'cover', contentRect, natural, position: '50% 50%' });
  // scale = max(0.5, 1) = 1 -> 400x100, x offset -100, clipped to content box
  assert.deepEqual(cover.concreteRect, { x: -90, y: 20, w: 400, h: 100 });
  assert.deepEqual(cover.visibleRect, { x: 10, y: 20, w: 200, h: 100 });
  assert.deepEqual(cover.uvFractions, [0.25, 0, 0.75, 1]);

  const none = resolveObjectFitConcrete({ fit: 'none', contentRect, natural, position: 'left top' });
  assert.deepEqual(none.concreteRect, { x: 10, y: 20, w: 400, h: 100 });
  assert.deepEqual(none.visibleRect, { x: 10, y: 20, w: 200, h: 100 });

  const scaleDownSmall = resolveObjectFitConcrete({ fit: 'scale-down', contentRect, natural: { width: 50, height: 50 }, position: '50% 50%' });
  assert.deepEqual(scaleDownSmall.concreteRect, { x: 85, y: 45, w: 50, h: 50 });

  const scaleDownLarge = resolveObjectFitConcrete({ fit: 'scale-down', contentRect, natural, position: '50% 50%' });
  assert.deepEqual(scaleDownLarge.concreteRect, contain.concreteRect);
});

test('resolveObjectFitConcrete: clip to padding-box hook and image-rendering hint', () => {
  const out = resolveObjectFitConcrete({
    fit: 'cover',
    contentRect: { x: 0, y: 0, w: 200, h: 100 },
    natural: { width: 400, height: 100 },
    position: '50% 50%',
    paddingBox: { x: 20, y: 10, w: 100, h: 50 },
    borderRadius: '8px',
    imageRendering: 'pixelated',
  });
  assert.deepEqual(out.clipRect, { x: 20, y: 10, w: 100, h: 50 });
  assert.deepEqual(out.paddingBox, { x: 20, y: 10, w: 100, h: 50 });
  assert.equal(out.borderRadius, '8px');
  assert.equal(out.imageRendering, 'pixelated');
  assert.equal(out.sampling, 'nearest');
  assert.equal(out.filter, 'nearest');
  assert.ok(out.visibleRect.w <= 100 && out.visibleRect.h <= 50, 'visible rect clipped to padding box');
  for (const value of [out.concreteRect.x, out.visibleRect.w, out.uvFractions[0]]) {
    assert.ok(Number.isFinite(value));
  }
});

test('resolveObjectFitConcrete: broken inputs return finite zero rects and hostile getters propagate', () => {
  const cases = [
    resolveObjectFitConcrete({ fit: 'cover', contentRect: { x: 0, y: 0, w: 100, h: 100 }, natural: { width: 0, height: 0 } }),
    resolveObjectFitConcrete({ fit: 'cover', contentRect: { x: 0, y: 0, w: 100, h: 100 }, natural: null }),
    resolveObjectFitConcrete({ fit: 'cover', contentRect: { x: NaN, y: Infinity, w: -50, h: NaN }, natural: { width: 10, height: 10 } }),
    resolveObjectFitConcrete({}),
    resolveObjectFitConcrete(null),
    resolveObjectFitConcrete({ fit: 42, contentRect: 'nope', natural: 'nope', position: {} }),
  ];
  for (const out of cases) {
    assert.equal(out.broken, true);
    for (const rect of [out.rect, out.visibleRect, out.concreteRect, out.clipRect]) {
      for (const k of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(rect[k]), `${k} finite`);
    }
    for (const uv of out.uvFractions) assert.ok(Number.isFinite(uv));
  }
  const boom = new Error('hostile');
  const throwingRect = {};
  Object.defineProperty(throwingRect, 'x', { get() { throw boom; } });
  assert.throws(
    () => resolveObjectFitConcrete({ fit: 'fill', contentRect: throwingRect, natural: { width: 10, height: 10 } }),
    (err) => err === boom,
  );
});

test('resolveSvgIntrinsicSize: attributes, viewBox ratio and 300x150 default', () => {
  assert.deepEqual(resolveSvgIntrinsicSize({ width: '32', height: '32px' }), { width: 32, height: 32, source: 'attributes' });
  assert.deepEqual(resolveSvgIntrinsicSize({ viewBox: '0 0 100 50' }), { width: 100, height: 50, source: 'viewBox' });
  assert.deepEqual(resolveSvgIntrinsicSize({ width: '32', viewBox: '0 0 100 50' }), { width: 32, height: 16, source: 'viewBox-ratio' });
  assert.deepEqual(resolveSvgIntrinsicSize({ height: 25, viewBox: '0 0 100 50' }), { width: 50, height: 25, source: 'viewBox-ratio' });
  assert.deepEqual(resolveSvgIntrinsicSize({}), { width: 300, height: 150, source: 'default' });
  assert.deepEqual(resolveSvgIntrinsicSize({ width: '100%', height: 'auto' }), { width: 300, height: 150, source: 'default' });
  assert.deepEqual(resolveSvgIntrinsicSize({ width: 'NaN', height: 0, viewBox: 'bogus' }), { width: 300, height: 150, source: 'default' });
  assert.deepEqual(resolveSvgIntrinsicSize({ width: 64 }), { width: 64, height: 150, source: 'partial-default' });
  const boom = new Error('hostile');
  const throwing = {};
  Object.defineProperty(throwing, 'width', { get() { throw boom; } });
  assert.throws(() => resolveSvgIntrinsicSize(throwing), (err) => err === boom);
});

test('normalizeImageDescriptors carries imageRendering sampling hints', () => {
  const [pixel] = normalizeImageDescriptors([{ src: 'a.png', imageRendering: 'pixelated' }]);
  assert.equal(pixel.imageRendering, 'pixelated');
  assert.equal(pixel.sampling, 'nearest');
  const [crisp] = normalizeImageDescriptors([{ src: 'b.png', imageRendering: 'crisp-edges' }]);
  assert.equal(crisp.sampling, 'nearest');
  const [plain] = normalizeImageDescriptors([{ src: 'c.png' }]);
  assert.equal(plain.imageRendering, 'auto');
  assert.equal(plain.sampling, 'linear');
  const [explicit] = normalizeImageDescriptors([{ src: 'd.png', filter: 'nearest' }]);
  assert.equal(explicit.filter, 'nearest');
  assert.equal(explicit.sampling, 'linear', 'explicit filter does not fake imageRendering');
  assert.throws(
    () => normalizeImageDescriptors([{ src: 'e.png', imageRendering: 'bogus' }]),
    /imageRendering/,
  );
});
