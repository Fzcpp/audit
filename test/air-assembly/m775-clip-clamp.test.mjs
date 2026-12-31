// M775: assembly clip-path clamp contract vs the value-core kernel
// resolveClipPath. A calc() radius evaluating negative must clamp to 0 (empty shape)
// instead of failing the whole clip closed to null, and oversized inset()
// round radii must scale down by the CSS Backgrounds corner-overlap rule.
// Mutation teeth: restoring `px < 0 -> null` in resolveRadius /
// resolveFixedFour turns the negative-calc tests red; dropping the
// corner-overlap scaling turns the inset(80px/60px) tests red.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from './helpers.mjs';
import {
  attachResolvedClipPath,
  resolveClipPathForBox,
} from '../../src/air-assembly/clip-path.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createFakePlatform, createMockGL2, readFontShaperWasm } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const parseClipPath = (text) => VALUE_CORE_ADAPTER.parseClipPath(text);
const styleResolveClipPath = (shape, box) => VALUE_CORE_ADAPTER.resolveClipPath(shape, box);
const INITIAL_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
test.after(() => {
  setValueCoreAdapterProvider(INITIAL_VALUE_CORE_PROVIDER);
});

const WASM = readFontShaperWasm();
const BOX = { x: 10, y: 20, w: 100, h: 40 };
const CTX = { fontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } };
const STYLE_BOX = { width: 100, height: 40, parentFontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } };

test('M775 negative calc circle/ellipse radii clamp to 0 (kernel agreement)', () => {
  const circle = resolveClipPathForBox(parseClipPath('circle(calc(50% - 2000px))'), BOX, CTX);
  assert.ok(circle, 'negative calc radius must clamp, not fail closed');
  assert.equal(circle.radius, 0);
  assert.deepEqual(circle.center, { x: 60, y: 40 });
  const kernelCircle = styleResolveClipPath(parseClipPath('circle(calc(50% - 2000px))'), STYLE_BOX);
  assert.equal(kernelCircle.radius, 0);
  assert.equal(kernelCircle.centerX + BOX.x, circle.center.x);
  assert.equal(kernelCircle.centerY + BOX.y, circle.center.y);

  const ellipse = resolveClipPathForBox(parseClipPath('ellipse(calc(50% - 2000px) 10px)'), BOX, CTX);
  assert.ok(ellipse);
  assert.equal(ellipse.radiusX, 0);
  assert.equal(ellipse.radiusY, 10);
  const kernelEllipse = styleResolveClipPath(parseClipPath('ellipse(calc(50% - 2000px) 10px)'), STYLE_BOX);
  assert.equal(kernelEllipse.radiusX, 0);
  assert.equal(kernelEllipse.radiusY, 10);
});

test('M775 negative calc inset round radii clamp to 0 (kernel agreement)', () => {
  const inset = resolveClipPathForBox(parseClipPath('inset(10px round calc(50% - 2000px))'), BOX, CTX);
  assert.ok(inset, 'negative calc round radius must clamp, not fail closed');
  assert.deepEqual(inset.rect, { x: 20, y: 30, w: 80, h: 20 });
  assert.deepEqual(inset.round, { horizontal: [0, 0, 0, 0], vertical: null });
});

test('M775 inset round radii scale down by the corner-overlap rule (kernel agreement)', () => {
  // 80px radii on an 80x20 inset rect: horizontal sums 160 > 80 (x0.5),
  // vertical sums 160 > 20 (x0.125) -> uniform scale 0.125 -> 10px.
  const inset = resolveClipPathForBox(parseClipPath('inset(10px round 80px)'), BOX, CTX);
  assert.ok(inset);
  assert.deepEqual(inset.round.horizontal, [10, 10, 10, 10]);
  const kernelInset = styleResolveClipPath(parseClipPath('inset(10px round 80px)'), STYLE_BOX);
  assert.deepEqual(kernelInset.round.horizontal, [10, 10, 10, 10]);

  const both = resolveClipPathForBox(parseClipPath('inset(10px round 80px / 80px)'), BOX, CTX);
  assert.deepEqual(both.round, { horizontal: [10, 10, 10, 10], vertical: [10, 10, 10, 10] });

  // 60px radii on the full 100x40 box: vertical sums 120 > 40 -> scale 1/3 -> 20px.
  const full = resolveClipPathForBox(parseClipPath('inset(0px round 60px)'), BOX, CTX);
  assert.deepEqual(full.round.horizontal, [20, 20, 20, 20]);
  const kernelFull = styleResolveClipPath(parseClipPath('inset(0px round 60px)'), STYLE_BOX);
  assert.deepEqual(kernelFull.round.horizontal, [20, 20, 20, 20]);

  // Radii that already fit are untouched.
  const fits = resolveClipPathForBox(parseClipPath('inset(10px round 5px)'), BOX, CTX);
  assert.deepEqual(fits.round.horizontal, [5, 5, 5, 5]);
});

test('M775 attachResolvedClipPath attaches clamped geometry instead of returning the record unchanged', () => {
  const extras = { clipPath: parseClipPath('circle(calc(50% - 2000px))') };
  const attached = attachResolvedClipPath(extras, BOX, CTX);
  assert.notEqual(attached, extras, 'clamped radius must still attach (pre-fix returned extras by reference)');
  assert.equal(attached.resolvedClipPath.radius, 0);
  assert.deepEqual(attached.clipBox, BOX);
  assert.equal('resolvedClipPath' in extras, false, 'input never mutated');
});

test('M775 assembled plan carries radius-0 resolved geometry for a negative calc radius', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 300, height: 200, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div style="width:100px;height:40px;background:#ff0000;clip-path:circle(calc(50% - 2000px))"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = [];
    const original = handle.renderer.drawPlan;
    handle.renderer.drawPlan = function captureDrawPlan(input, packed, ctx) {
      plans.push(input);
      return original.call(handle.renderer, input, packed, ctx);
    };
    assert.equal(handle.renderFrame(10).rendered, true);
    const item = plans[0].items.find((entry) => entry.role === 'background');
    assert.ok(item);
    // M240: resolved geometry rides the kernel clip table (row indexed by the
    // item auxHandle), not a per-item resolvedClipPath field. The kernel emits
    // its empty-clip sentinel (circle radius 0) for a clamped-to-0 radius; the
    // symbolic calc clip stays on the computed box channel.
    const computed = handle.styleResolver.getComputedBox(handle.doc.querySelector('div'));
    assert.equal(computed.clipPath.type, 'circle', 'symbolic clip preserved on the computed box channel');
    assert.equal(computed.clipPath.radius.unit, 'calc');
    assert.equal(item.flags & 128, 128, 'background carries the kernel clip-path flag');
    assert.ok(item.auxHandle >= 0, 'background carries a kernel clip slot');
    const table = plans[0].clipTable;
    assert.ok(table, 'plan carries the kernel clip table');
    const base = Math.round(item.auxHandle) * table.width * 4;
    assert.equal(Math.round(table.data[base]), 3, 'clip row is the circle shape');
    assert.equal(table.data[base + 6], 0, 'clamped negative calc radius is 0');
  } finally {
    try { handle.dispose(); } catch { /* cleanup only */ }
  }
});
