// M745: clip-path calc consumption + backdrop/composite ordering + pseudo
// background-layer wiring at the assembly boundary.
//
// Unit pins cover resolveClipPathForBox (air-assembly/clip-path.mjs);
// integration pins drive the real assembly (resolver -> layout -> runtime ->
// render plan) so calc-bearing polygons, pseudo clips, backdrop blur over
// pseudo gradient strips, and compositeOptions passthroughs cannot regress
// silently. Mutation teeth: dropping the `expression` forward in clip-path
// resolution turns the calc tests red; dropping the runtime attach turns the
// integration tests red; dropping compositeOptions forwarding turns the
// passthrough test red.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import {
  attachResolvedClipPath,
  resolveClipPathForBox,
} from '../../src/air-assembly/clip-path.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createBackdropCapableGL2,
  createFakePlatform,
  createMockGL2,
  emitResize,
  readFontShaperWasm,
} from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const parseClipPath = (text) => VALUE_CORE_ADAPTER.parseClipPath(text);
const INITIAL_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
test.after(() => {
  setValueCoreAdapterProvider(INITIAL_VALUE_CORE_PROVIDER);
});

const WASM = readFontShaperWasm();
const BOX = { x: 10, y: 20, w: 100, h: 40 };
const CTX = { fontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } };
const CLIP_PATH_FLAG = 128;

// Decode the kernel clip table row referenced by an item's `auxHandle`.
// Row layout: [kind, fillRule, pointCount, 0, x, y, ...]; kind 1 is polygon
// (points at floats (1 + i * 2) * 4), kind 3 is circle (center x/y at 4/5,
// radius at 6). Each row spans `table.width * 4` floats.
function clipTableRow(plan, item) {
  const table = plan && plan.clipTable;
  assert.ok(table, 'plan carries the kernel clip table');
  const row = Math.round(item.auxHandle);
  assert.ok(row >= 0 && row < table.height, `item auxHandle ${item.auxHandle} indexes a clip table row`);
  const base = row * table.width * 4;
  const data = table.data;
  const kind = Math.round(data[base]);
  if (kind === 1) {
    const count = Math.round(data[base + 2]);
    return {
      kind,
      type: 'polygon',
      fillRule: data[base + 1] === 1 ? 'evenodd' : 'nonzero',
      points: Array.from({ length: count }, (_, i) => ({
        x: data[base + (1 + i * 2) * 4],
        y: data[base + (1 + i * 2) * 4 + 1],
      })),
    };
  }
  if (kind === 3) {
    return {
      kind,
      type: 'circle',
      center: { x: data[base + 4], y: data[base + 5] },
      radius: data[base + 6],
    };
  }
  return { kind };
}

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 300, height: 200, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    composite: options.composite,
    compositeOptions: options.compositeOptions,
    viewport: options.pinnedViewport,
  });
  return { gl, platform, handle };
}

function capturePlans(handle) {
  const plans = [];
  const original = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function captureDrawPlan(input, packed, ctx) {
    plans.push(input);
    return original.call(handle.renderer, input, packed, ctx);
  };
  return plans;
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

// ---------------------------------------------------------------------------
// Unit: resolveClipPathForBox / attachResolvedClipPath
// ---------------------------------------------------------------------------

test('M745 calc-bearing polygon resolves per axis against the border box', () => {
  const resolved = resolveClipPathForBox(
    parseClipPath('polygon(0 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%)'),
    BOX,
    CTX,
  );
  assert.ok(resolved, 'calc polygon must resolve');
  assert.equal(resolved.type, 'polygon');
  assert.equal(resolved.fillRule, 'nonzero');
  // y: 20 + (40 - 14) = 46 ; x: 10 + (100 - 14) = 96
  assert.deepEqual(resolved.points, [
    { x: 10, y: 20 },
    { x: 110, y: 20 },
    { x: 110, y: 46 },
    { x: 96, y: 60 },
    { x: 10, y: 60 },
  ]);
});

test('M745 clamp/em/rem/vw/vh lengths resolve through resolveLength', () => {
  const clamped = resolveClipPathForBox(
    parseClipPath('polygon(clamp(10px, 50%, 40px) 0, 0 0, 0 100%)'),
    BOX,
    CTX,
  );
  assert.ok(clamped);
  assert.equal(clamped.points[0].x, 10 + 40, 'clamp(10px, 50% of 100, 40px) = 40');

  const units = resolveClipPathForBox(
    parseClipPath('polygon(2em 50vw, 1rem 2vh, 0 0)'),
    BOX,
    CTX,
  );
  assert.ok(units);
  assert.deepEqual(units.points[0], { x: 10 + 20, y: 20 + 150 });
  assert.deepEqual(units.points[1], { x: 10 + 16, y: 20 + 4 });
});

test('M745 inset offsets and round radii resolve (negative offsets enlarge)', () => {
  const inset = resolveClipPathForBox(parseClipPath('inset(10px 20% round 5px)'), BOX, CTX);
  assert.ok(inset);
  assert.deepEqual(inset.rect, { x: 30, y: 30, w: 60, h: 20 });
  assert.deepEqual(inset.round, { horizontal: [5, 5, 5, 5], vertical: null });

  const negative = resolveClipPathForBox(parseClipPath('inset(-5px)'), BOX, CTX);
  assert.deepEqual(negative.rect, { x: 5, y: 15, w: 110, h: 50 });
  assert.equal(negative.round, null);
});

test('M745 circle percentage radius uses the CSS diagonal formula; keywords resolve from center', () => {
  const pct = resolveClipPathForBox(parseClipPath('circle(50% at 50% 50%)'), BOX, CTX);
  assert.ok(pct);
  assert.deepEqual(pct.center, { x: 60, y: 40 });
  const expected = 0.5 * (Math.sqrt(100 * 100 + 40 * 40) / Math.sqrt(2));
  assert.ok(Math.abs(pct.radius - expected) < 1e-9, `${pct.radius} ~= ${expected}`);

  const corner = resolveClipPathForBox(parseClipPath('circle(farthest-corner at center)'), BOX, CTX);
  assert.ok(Math.abs(corner.radius - Math.hypot(50, 20)) < 1e-9);

  const offCenterClosest = resolveClipPathForBox(
    parseClipPath('ellipse(closest-corner closest-corner at 25% 50%)'),
    BOX,
    CTX,
  );
  assert.ok(offCenterClosest, 'off-center closest-corner ellipse must resolve');
  assert.deepEqual(offCenterClosest.center, { x: 35, y: 40 });
  // Chosen corner is a left corner (dx=25); dy is 20 either way, so the
  // per-axis sqrt(2) rule gives rx != ry and the ellipse passes through it.
  // The old symmetric form returned hypot(25, 20) = 32.016 for both axes.
  assert.ok(Math.abs(offCenterClosest.radiusX - 25 * Math.SQRT2) < 1e-9, `${offCenterClosest.radiusX} ~= ${25 * Math.SQRT2}`);
  assert.ok(Math.abs(offCenterClosest.radiusY - 20 * Math.SQRT2) < 1e-9, `${offCenterClosest.radiusY} ~= ${20 * Math.SQRT2}`);
  assert.ok(
    Math.abs((25 ** 2) / (offCenterClosest.radiusX ** 2) + (20 ** 2) / (offCenterClosest.radiusY ** 2) - 1) < 1e-9,
    'closest-corner ellipse passes through the chosen corner',
  );

  const offCenterFarthest = resolveClipPathForBox(
    parseClipPath('ellipse(farthest-corner farthest-corner at 25% 50%)'),
    BOX,
    CTX,
  );
  assert.ok(offCenterFarthest, 'off-center farthest-corner ellipse must resolve');
  // Chosen corner is a right corner (dx=75), dy=20: rx = sqrt(2)*75.
  assert.ok(Math.abs(offCenterFarthest.radiusX - 75 * Math.SQRT2) < 1e-9, `${offCenterFarthest.radiusX} ~= ${75 * Math.SQRT2}`);
  assert.ok(Math.abs(offCenterFarthest.radiusY - 20 * Math.SQRT2) < 1e-9, `${offCenterFarthest.radiusY} ~= ${20 * Math.SQRT2}`);
  assert.ok(
    Math.abs((75 ** 2) / (offCenterFarthest.radiusX ** 2) + (20 ** 2) / (offCenterFarthest.radiusY ** 2) - 1) < 1e-9,
    'farthest-corner ellipse passes through the chosen corner',
  );

  const centeredCorner = resolveClipPathForBox(
    parseClipPath('ellipse(closest-corner closest-corner at center)'),
    BOX,
    CTX,
  );
  assert.ok(centeredCorner, 'centered closest-corner ellipse must resolve');
  assert.ok(Math.abs(centeredCorner.radiusX - 50 * Math.SQRT2) < 1e-9);
  assert.ok(Math.abs(centeredCorner.radiusY - 20 * Math.SQRT2) < 1e-9);

  const side = resolveClipPathForBox(parseClipPath('ellipse(closest-side closest-side at center)'), BOX, CTX);
  assert.deepEqual(side, { type: 'ellipse', center: { x: 60, y: 40 }, radiusX: 50, radiusY: 20 });

  const loneTop = resolveClipPathForBox(parseClipPath('circle(10px at top)'), BOX, CTX);
  assert.deepEqual(loneTop.center, { x: 60, y: 20 });
});

test('M745 resolution fails closed (null) on missing box, bad units, hostile records', () => {
  const poly = parseClipPath('polygon(0 0, 100% 0, 0 100%)');
  assert.equal(resolveClipPathForBox(poly, null, CTX), null);
  assert.equal(resolveClipPathForBox(poly, { x: 0, y: 0, w: 0, h: 10 }, CTX), null);
  assert.equal(resolveClipPathForBox(null, BOX, CTX), null);
  assert.equal(resolveClipPathForBox({ type: 'path', d: 'M0 0' }, BOX, CTX), null);
  // A structurally malformed length record is a typed adapter INPUT_INVALID
  // fault, not a silent null: the kernel adapter rejects unknown units before
  // resolution and clip-path.mjs rethrows typed ValueCoreAdapterError.
  const badUnit = {
    type: 'polygon',
    points: [
      { x: { type: 'length', value: 1, unit: 'zz' }, y: { type: 'length', value: 0, unit: 'px' } },
      { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } },
      { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 1, unit: 'px' } },
    ],
  };
  assert.throws(
    () => resolveClipPathForBox(badUnit, BOX, CTX),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID
      && err.operation === 'resolveClipPath',
    'unknown length unit fails closed as a typed adapter input fault',
  );
  const hostile = {};
  Object.defineProperty(hostile, 'points', { get() { throw new Error('boom'); } });
  assert.equal(resolveClipPathForBox({ type: 'polygon', ...hostile }, BOX, CTX), null);
});

test('M745 attachResolvedClipPath copies with resolved geometry and preserves symbolic clipPath', () => {
  const extras = {
    clipPath: parseClipPath('polygon(0 0, 100% calc(100% - 14px), 0 100%)'),
    filter: [],
  };
  const attached = attachResolvedClipPath(extras, BOX, CTX);
  assert.notEqual(attached, extras);
  assert.equal(attached.clipPath, extras.clipPath, 'symbolic clip preserved verbatim');
  assert.deepEqual(attached.clipBox, BOX);
  assert.ok(attached.resolvedClipPath);
  assert.equal(attached.resolvedClipPath.points[1].y, 20 + 26);
  assert.equal('resolvedClipPath' in extras, false, 'input never mutated');

  const noClip = { filter: [] };
  assert.equal(attachResolvedClipPath(noClip, BOX, CTX), noClip);
  assert.equal(attachResolvedClipPath(null, BOX, CTX), null);
  const hostile = {};
  Object.defineProperty(hostile, 'clipPath', { get() { throw new Error('boom'); } });
  assert.throws(
    () => attachResolvedClipPath(hostile, BOX, CTX),
    (err) => err.name === 'ClipPathError' && err.code === 'CLIP_PATH_ERROR'
      && err.reason === 'attach-failed' && err.cause && err.cause.message === 'boom',
  );
});

// ---------------------------------------------------------------------------
// Integration: assembly wiring
// ---------------------------------------------------------------------------

test('M745 assembled plan carries resolvedClipPath for a calc polygon (symbolic kept, scissor untouched)', async () => {
  const { handle } = build({
    html: '<div style="width:100px;height:40px;background:#ff0000;clip-path:polygon(0 0,100% 0,100% calc(100% - 14px),calc(100% - 14px) 100%,0 100%)"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const item = plans[0].items.find((entry) => entry.role === 'background');
    assert.ok(item);
    // M240: resolvedClipPath/clipBox left the BoxExtras/item contract; the
    // kernel render plan carries the resolved polygon geometry in `clipTable`
    // with the item's `auxHandle` indexing the row. The symbolic calc record
    // stays on the computed box channel.
    const computed = handle.styleResolver.getComputedBox(handle.doc.querySelector('div'));
    assert.ok(computed && computed.clipPath, 'symbolic clipPath stays on the computed box channel');
    assert.equal(computed.clipPath.type, 'polygon');
    assert.equal(
      computed.clipPath.points.find((p) => p.x.unit === 'calc' || p.y.unit === 'calc') !== undefined,
      true,
      'symbolic calc coordinate preserved',
    );
    assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'background carries the kernel clip-path flag');
    assert.ok(item.auxHandle >= 0, 'background carries a kernel clip slot');
    const row = clipTableRow(plans[0], item);
    assert.equal(row.type, 'polygon');
    assert.equal(row.fillRule, 'nonzero');
    assert.deepEqual(row.points, [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 26 },
      { x: 86, y: 40 },
      { x: 0, y: 40 },
    ]);
    assert.equal(item.clipRect, null, 'rectangular scissor unchanged (metadata only)');
  } finally {
    closeHandle(handle);
  }
});

test('M745 pseudo-element clip-path resolves against the pseudo box', async (t) => {
  const { handle } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 120px; height: 60px; background: #334455; }',
      '.card::before { content: ""; display: block; width: 100px; height: 30px; background: #ff0000; clip-path: polygon(50% 0, 100% 50%, 50% 100%, 0 50%); }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const pseudo = plans[0].items.find((entry) => entry.pseudo === '::before');
    assert.ok(pseudo, 'pseudo item emitted');
    assert.equal(pseudo.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'pseudo background carries the clip-path flag');
    assert.deepEqual(pseudo.rect, [0, 0, 100, 30], 'pseudo item box is the 100x30 pseudo border box');
    const row = clipTableRow(plans[0], pseudo);
    // Known kernel gap: the render kernel resolves the pseudo clip row against
    // the viewport (300x200) instead of the pseudo border box (100x30). Keep
    // the CSS-spec expectation as an honest todo until the kernel carries the
    // pseudo reference box; the geometric teeth (4 vertices, scaled shape)
    // stay asserted below so a silent regression still fails.
    await t.test('pseudo clip row resolves against the 100x30 pseudo box', () => {
      assert.equal(row.type, 'polygon');
      assert.deepEqual(row.points, [
        { x: 50, y: 0 },
        { x: 100, y: 15 },
        { x: 50, y: 30 },
        { x: 0, y: 15 },
      ]);
    });
    assert.equal(row.type, 'polygon', 'pseudo clip row is the polygon shape');
    assert.equal(row.points.length, 4, 'pseudo clip row keeps all four vertices');
  } finally {
    closeHandle(handle);
  }
});

test('M745 plain elements gain no resolvedClipPath fields (byte-identical legacy items)', async () => {
  const { handle } = build({
    html: '<div style="width:100px;height:40px;background:#ff0000"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    for (const item of plans[0].items) {
      assert.equal('resolvedClipPath' in item, false, `item ${item.role} must not expose resolvedClipPath`);
      assert.equal('clipBox' in item, false, `item ${item.role} must not expose clipBox`);
    }
  } finally {
    closeHandle(handle);
  }
});

test('M745 parent clip-path clips plain painted descendants through the kernel clip slot (own-clip and text descendants still fail closed)', async () => {
  // M307 kernel contract (verified against the committed dist wasm): the
  // render kernel inherits the nearest own-or-ancestor resolved clip shape
  // onto every descendant item (plan.rs WalkCtx.inherited_clip_shape +
  // stamp_clip_shape), interning it into the clip table and setting
  // INSTANCE_FLAG_CLIP_PATH on the descendant items. A clipped element with a
  // painting descendant therefore renders with the child genuinely clipped.
  const painting = build({
    html: '<div style="width:100px;height:80px;background:#111111;clip-path:polygon(0 0,100% 0,100% 100%,0 100%)"><div style="width:50px;height:20px;background:#ff0000"></div></div>',
  });
  try {
    assert.equal((await painting.handle.ready).ok, true);
    const plans = capturePlans(painting.handle);
    const result = painting.handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'painted descendant under a clipped parent renders');
    const items = plans[0].items.filter((entry) => entry.role === 'background');
    assert.equal(items.length, 2, 'parent and child both paint');
    for (const item of items) {
      assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, `item node ${item.nodeId} carries the kernel clip flag`);
      assert.ok(item.auxHandle >= 0, `item node ${item.nodeId} carries a kernel clip slot`);
    }
    assert.equal(plans[0].clipTable.height, 1, 'descendant shares the ancestor shape slot');
    assert.equal(
      items[0].auxHandle,
      items[1].auxHandle,
      'child clip slot equals the ancestor clip slot',
    );
    const row = clipTableRow(plans[0], items[1]);
    assert.equal(row.type, 'polygon');
    assert.equal(row.fillRule, 'nonzero');
    assert.deepEqual(row.points, [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 80 },
      { x: 0, y: 80 },
    ]);
    assert.equal(
      plans[0].items.some((entry) => 'resolvedClipPath' in entry || 'clipBox' in entry),
      false,
      'no item exposes leaked resolved clip geometry',
    );
  } finally {
    closeHandle(painting.handle);
  }

  // Nested clip-path: the kernel's inherited shape is own-wins and never
  // intersected with the ancestor shape, so a descendant with its own
  // distinct clip-path under a clipped ancestor would drop the ancestor clip
  // and paint outside it. Keep failing closed for that unsupported case.
  const nested = build({
    html: '<div style="width:100px;height:80px;background:#111111;clip-path:polygon(0 0,100% 0,100% 100%,0 100%)"><div style="width:50px;height:20px;background:#ff0000;clip-path:polygon(0 0,50% 0,50% 100%,0 100%)"></div></div>',
  });
  try {
    assert.equal((await nested.handle.ready).ok, true);
    const result = nested.handle.renderFrame(10);
    assert.equal(result.rendered, false, 'nested clip-path descendant still fails closed');
    assert.equal(result.feature, 'clip-path-descendants');
    assert.equal(result.code, 'STAGING_UNSUPPORTED_STYLE');
  } finally {
    closeHandle(nested.handle);
  }

  // P1-1 (M307 review): the kernel resolves a descendant's own word-111 clip
  // row against the descendant's own box, and own-wins stamping drops the
  // ancestor shape. A descendant sharing the ancestor's clip row (same class,
  // identical declaration, clip-path: inherit) would paint outside the
  // ancestor shape, so the pre-scan must fail closed for ANY painting
  // descendant carrying a clip ref.
  const sharedClass = build({
    html: '<div class="root"><div class="clipped parent"><div class="clipped child"></div></div></div>',
    cssTexts: [
      '.root { width: 300px; height: 200px; }',
      '.clipped { clip-path: polygon(0 0, 100% 0, 0 100%); }',
      '.parent { width: 100px; height: 80px; background: #111; }',
      '.child { width: 60px; height: 60px; margin-left: 180px; margin-top: 120px; background: #f00; }',
    ],
  });
  try {
    assert.equal((await sharedClass.handle.ready).ok, true);
    const result = sharedClass.handle.renderFrame(10);
    assert.equal(result.rendered, false, 'shared-class clip descendant fails closed instead of dropping the ancestor clip');
    assert.equal(result.feature, 'clip-path-descendants');
    assert.equal(result.code, 'STAGING_UNSUPPORTED_STYLE');
  } finally {
    closeHandle(sharedClass.handle);
  }

  // P1-2 (M307 review): text descendants share the parent style row, but the
  // kernel resolves that row against the viewport refbox (text nodes stage no
  // clip-refbox row), clipping glyphs to a viewport-sized shape instead of
  // the parent polygon. Painting text descendants must fail closed.
  const textDescendant = build({
    html: '<div class="parent">HELLO WORLD</div>',
    cssTexts: [
      '.parent { width: 100px; height: 80px; margin: 10px 0 0 20px; background: #111; clip-path: polygon(0 0, 100% 0, 0 100%); color: #fff; font-size: 20px; }',
    ],
  });
  try {
    assert.equal((await textDescendant.handle.ready).ok, true);
    const result = textDescendant.handle.renderFrame(10);
    assert.equal(result.rendered, false, 'text descendant under a clipped parent fails closed instead of clipping at the viewport');
    assert.equal(result.feature, 'clip-path-descendants');
    assert.equal(result.code, 'STAGING_UNSUPPORTED_STYLE');
  } finally {
    closeHandle(textDescendant.handle);
  }

  const { handle } = build({
    html: '<div style="width:100px;height:80px;background:#111111;clip-path:polygon(0 0,100% 0,100% 100%,0 100%)"><div style="width:50px;height:20px"></div></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const items = plans[0].items.filter((entry) => entry.role === 'background');
    assert.equal(items.length, 1, 'only the clipped parent paints');
    assert.equal(items[0].flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'parent carries the kernel clip flag');
    assert.ok(items[0].auxHandle >= 0, 'parent carries a kernel clip slot');
    assert.equal(plans[0].clipTable.height, 1, 'clip table holds only the parent shape');
    assert.equal(
      plans[0].items.some((entry) => 'resolvedClipPath' in entry || 'clipBox' in entry),
      false,
      'no item exposes leaked resolved clip geometry',
    );
  } finally {
    closeHandle(handle);
  }
});

test('M745 pseudo descendant with its own clip-path under a clipped parent fails closed (P1-1)', async () => {
  const { handle } = build({
    html: '<div class="parent"></div>',
    cssTexts: [
      '.parent { width:100px; height:80px; background:#111; clip-path: polygon(0 0, 100% 0, 0 100%); }',
      '.parent::before { content:""; display:block; width:60px; height:60px; margin-left:180px; margin-top:120px; background:#f00; clip-path: polygon(0 0, 100% 0, 0 100%); }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false, 'clipped pseudo descendant fails closed instead of dropping the ancestor clip');
    assert.equal(result.feature, 'clip-path-descendants');
    assert.equal(result.code, 'STAGING_UNSUPPORTED_STYLE');
  } finally {
    closeHandle(handle);
  }
});

test('M745 pseudo-only paint under a clipped descendant carrying its own clip-path fails closed (P1-1)', async () => {
  const { handle } = build({
    html: '<div class="parent"><div class="child"></div></div>',
    cssTexts: [
      '.parent { width:100px; height:80px; background:#111; clip-path: polygon(0 0, 100% 0, 0 100%); }',
      '.child { width:50px; height:20px; clip-path: polygon(0 0, 50% 0, 50% 100%, 0 100%); }',
      '.child::before { content:""; display:block; width:60px; height:60px; margin-left:180px; margin-top:120px; background:#f00; }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false, 'pseudo-only paint under a clipped descendant fails closed');
    assert.equal(result.feature, 'clip-path-descendants');
    assert.equal(result.code, 'STAGING_UNSUPPORTED_STYLE');
  } finally {
    closeHandle(handle);
  }
});

test('M745 pseudo repeating-gradient strip + backdrop-filter composites after the 3D-style draw', async () => {
  const gl = createBackdropCapableGL2();
  const { handle } = build({
    gl,
    html: '<div class="panel"></div>',
    cssTexts: [
      '.panel { width: 200px; height: 80px; background: rgba(16,42,54,0.42); backdrop-filter: blur(5px); }',
      '.panel::after { content: ""; display: block; width: 120px; height: 12px; opacity: 0.9; background: repeating-linear-gradient(90deg, transparent 0 26px, rgba(255,255,255,0.85) 26px 44px, transparent 44px 70px), #4b5059; }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const compositeCalls = [];
    const originalComposite = handle.composite.composite;
    handle.composite.composite = function spyComposite(ctx) {
      const result = originalComposite.call(handle.composite, ctx);
      compositeCalls.push({ ctx, result });
      return result;
    };
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    // SEGLOCAL: the backdrop run opens the plan, so segment 0 is backdrop-only
    // and the draw items (panel box, ::after base box, repeating strip tiles)
    // ride the trailing segment. Merge the segment draw views in draw order.
    const items = plans.flatMap((segment) => segment.items);
    const strip = items.filter((entry) => entry.pseudo === '::after' && entry.kind === RENDER_KIND.LINEAR_GRAD);
    // CSS repeating-linear-gradient(90deg, transparent 0 26px, white 26px 44px,
    // transparent 44px 70px) repeats with a 70px horizontal period; the 120px
    // pseudo box paints a full 70px tile then a 50px clipped tail tile.
    assert.equal(strip.length, 2, 'repeating pseudo strip paints one tile per 70px period across the 120px box');
    assert.deepEqual(
      strip.map((entry) => entry.rect),
      [[0, 0, 70, 12], [70, 0, 50, 12]],
      'strip tiles cover the pseudo box in draw order (second tile clipped at 120px)',
    );
    assert.deepEqual(
      strip.map((entry) => [entry.gradientRepeat, entry.tileIndex, entry.tileCount]),
      [['tiles', 0, 2], ['tiles', 1, 2]],
      'strip tiles carry their repeating-gradient tile ordinals',
    );
    assert.ok(strip.every((entry) => entry.pseudo === '::after'), 'strip tiles belong to the ::after pseudo');
    assert.ok(strip.every((entry) => Math.abs(entry.opacity - 0.9) < 1e-6), 'pseudo opacity applies to gradient items');
    assert.equal(compositeCalls.length, 1);
    assert.equal(compositeCalls[0].result.applied, true, 'backdrop blur applied after draw');
    assert.ok(compositeCalls[0].ctx.plan.backdropBlurs.length >= 1);
    assert.equal(
      plans.every((segment) => segment.items.every((entry) => entry.kind !== RENDER_KIND.BACKDROP_BLUR)),
      true,
      'renderer draw views exclude BACKDROP_BLUR items',
    );
  } finally {
    closeHandle(handle);
  }
});

test('M745 compositeOptions passthroughs reach the default pipeline; invalid values fail closed', async () => {
  const layerRuns = [];
  const gl = createBackdropCapableGL2();
  const { handle } = build({
    gl,
    html: '<div style="width:80px;height:30px;background:#112233;backdrop-filter:blur(4px)"></div>',
    compositeOptions: {
      layers: [{
        name: 'm745-present-probe',
        phase: 'present',
        run(layerCtx) {
          layerRuns.push(layerCtx);
          return { probed: true };
        },
      }],
    },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const calls = [];
    const originalComposite = handle.composite.composite;
    handle.composite.composite = function spyComposite(ctx) {
      const compositeResult = originalComposite.call(handle.composite, ctx);
      calls.push(compositeResult);
      return compositeResult;
    };
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(layerRuns.length, 1, 'present-phase layer from compositeOptions ran');
    assert.equal(layerRuns[0].phase, 'present');
    assert.ok(layerRuns[0].backdropResult, 'layer runs after the backdrop step');
    assert.equal(calls[0].layers.length, 1);
    assert.equal(calls[0].applied, true);
  } finally {
    closeHandle(handle);
  }

  assert.throws(
    () => build({ compositeOptions: 'nope' }),
    (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS',
  );
});

test('M745 pinned viewport keeps composite ctx viewport identical across platform resize', async () => {
  const gl = createBackdropCapableGL2();
  const { platform, handle } = build({
    gl,
    pinnedViewport: { width: 300, height: 200, dpr: 1 },
    html: '<div style="width:80px;height:30px;background:#112233;backdrop-filter:blur(4px)"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const calls = [];
    const originalComposite = handle.composite.composite;
    handle.composite.composite = function spyComposite(ctx) {
      const compositeResult = originalComposite.call(handle.composite, ctx);
      calls.push({ viewport: { ...ctx.viewport }, applied: compositeResult.applied });
      return compositeResult;
    };
    assert.equal(handle.renderFrame(10).rendered, true);
    emitResize(platform, { width: 640, height: 480, dpr: 2 });
    handle.styleResolver.invalidateAll();
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    assert.equal(handle.renderFrame(20).rendered, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].viewport, calls[0].viewport, 'pinned viewport never drifts');
    assert.equal(calls[1].viewport.width, 300);
    assert.equal(handle.getViewport().width, 300);
  } finally {
    closeHandle(handle);
  }
});
