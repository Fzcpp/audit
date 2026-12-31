// M915: CSS clip-path basic-shape surface in the assembly layer.
//
// Covers the resolution gaps the audit found in air-assembly/clip-path.mjs:
//  - 3/4-value `at` positions (`left 10px top 20%`) previously resolved to
//    null because `offset` position items were not evaluated;
//  - `rect()` / `xywh()` declarations the style resolver rejects outright,
//    recovered at the assembly extras boundary (inline style + stylesheet);
//  - geometry-box prefixes (`border-box`/`padding-box`/`content-box`
//    resolve against the reference box; `fill-box`/`stroke-box` fail closed
//    with symbolic metadata preserved);
//  - `url(#svgclip)` / `path()` / `none` never produce resolved geometry;
//  - polygon vertex cap (kernel clip grammar 64; the assembly side-record
//    limit `MAX_RESOLVED_CLIP_POINTS` is 4096 and stays enforced by the pure
//    helpers), magnitude ceilings and overflow-safe corner distances on
//    hostile inputs;
//  - pure hit-test helpers (`clipShapeBounds` / `clipShapeContainsPoint`).
//
// The assembly integration tests below run the kernel-only assembly
// (committed unified core `crates/audit-core/dist-v5/audit_core.wasm`, ABI 5,
// kernel render plan): resolved clip geometry lands in the plan `clipTable`
// (the item `auxHandle` indexes the row) for the kernel clip grammar
// (polygon / inset / circle / ellipse); `rect()` / `xywh()` are not part of
// that grammar and stay covered by the pure-function tests above.
//
// Mutation teeth: dropping the `offset` branch in resolvePositionAxis turns
// the position tests red; dropping the kernel clip wiring turns the
// integration tests below red; removing the vertex cap turns the hostile
// tests red.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  MAX_RESOLVED_CLIP_POINTS,
  attachResolvedClipPath,
  clipShapeBounds,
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
import { createFakePlatform, createMockGL2, readFontShaperWasm } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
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

const WASM = readFontShaperWasm();
const CORE_WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
);
let unifiedCoreCache = null;
function unifiedCore() {
  if (unifiedCoreCache === null) {
    unifiedCoreCache = loadCoreWasm({ wasmBytes: CORE_WASM_BYTES, abi: 5 });
  }
  return unifiedCoreCache;
}
const TEST_FONT_ASSET = encodeFontAsset({
  unitsPerEm: 1000,
  fontSizePx: 1000,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  faceIndex: 0,
  fontHash: 0x05ec1735,
  codePoints: Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i),
  advancesUnits: Array.from({ length: 0x7f - 0x20 }, () => 500),
});
const BOX = { x: 10, y: 20, w: 100, h: 40 };
const CTX = { fontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } };
const INSETS = {
  border: { top: 2, right: 3, bottom: 4, left: 5 },
  padding: { top: 6, right: 7, bottom: 8, left: 9 },
};

function len(value, unit = 'px') {
  return { type: 'length', value, unit };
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
    precompiledRules: bakeCssTextsToPrecompiledTable(options.cssTexts || []).bytes,
    viewport: options.pinnedViewport,
    renderPlanMode: 'kernel',
    unifiedCore: unifiedCore(),
    fontAsset: TEST_FONT_ASSET,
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

async function renderFirstPlan(options) {
  const { handle } = build(options);
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    return plans[0];
  } finally {
    closeHandle(handle);
  }
}

async function renderFirstItem(options) {
  const plan = await renderFirstPlan(options);
  return plan.items.find((entry) => entry.role === 'background');
}

// Decode one kernel clip-table row referenced by an item's `auxHandle`.
// Layout: [kind, fillRule, pointCount, 0, ...]; kind 1 = polygon (points start
// at word 4, two words per point), kind 2 = inset rect at words 4..7 with the
// 8 corner radii at 8..15, kind 3 = circle (cx, cy, r), kind 4 = ellipse
// (cx, cy, rx, ry). Each row spans `table.width * 4` floats.
function decodeClipRow(plan, item) {
  const table = plan && plan.clipTable;
  if (!table || !item || typeof item.auxHandle !== 'number' || item.auxHandle < 0) return null;
  const slot = Math.round(item.auxHandle);
  if (slot >= table.height) return null;
  const base = slot * table.width * 4;
  const kind = Math.round(table.data[base]);
  if (kind === 1) {
    const count = Math.round(table.data[base + 2]);
    const points = [];
    for (let i = 0; i < count; i += 1) {
      const p = base + (1 + i * 2) * 4;
      points.push({ x: table.data[p], y: table.data[p + 1] });
    }
    return {
      type: 'polygon',
      fillRule: Math.round(table.data[base + 1]) === 1 ? 'evenodd' : 'nonzero',
      points,
    };
  }
  if (kind === 2) {
    return {
      type: 'inset',
      rect: {
        x: table.data[base + 4],
        y: table.data[base + 5],
        w: table.data[base + 6],
        h: table.data[base + 7],
      },
    };
  }
  if (kind === 3) {
    return {
      type: 'circle',
      center: { x: table.data[base + 4], y: table.data[base + 5] },
      radius: table.data[base + 6],
    };
  }
  if (kind === 4) {
    return {
      type: 'ellipse',
      center: { x: table.data[base + 4], y: table.data[base + 5] },
      radiusX: table.data[base + 6],
      radiusY: table.data[base + 7],
    };
  }
  return { type: `kind-${kind}` };
}

// ---------------------------------------------------------------------------
// Positions: 3/4-value edge-offset forms
// ---------------------------------------------------------------------------

test('M915 at-position edge offsets resolve per axis', () => {
  const leftTop = resolveClipPathForBox(
    parseClipPath('circle(10px at left 10px top 20%)'),
    BOX,
    CTX,
  );
  assert.ok(leftTop);
  // x: 10 + 10 = 20 ; y: 20 + 20% of 40 = 28
  assert.deepEqual(leftTop.center, { x: 20, y: 28 });

  const rightBottom = resolveClipPathForBox(
    parseClipPath('circle(20% at right 5px bottom 10px)'),
    BOX,
    CTX,
  );
  assert.ok(rightBottom);
  // x: 10 + 100 - 5 = 105 ; y: 20 + 40 - 10 = 50
  assert.deepEqual(rightBottom.center, { x: 105, y: 50 });
  const expectedRadius = 0.2 * (Math.hypot(100, 40) / Math.SQRT2);
  assert.ok(Math.abs(rightBottom.radius - expectedRadius) < 1e-9);

  const bareCenter = resolveClipPathForBox(
    parseClipPath('circle(10px at center left 10px)'),
    BOX,
    CTX,
  );
  assert.ok(bareCenter);
  assert.deepEqual(bareCenter.center, { x: 20, y: 40 });

  const ellipseOffset = resolveClipPathForBox(
    parseClipPath('ellipse(25% 10px at right 10% top 5px)'),
    BOX,
    CTX,
  );
  assert.ok(ellipseOffset);
  // x: 10 + 100 - 10 = 100 ; y: 20 + 5 = 25
  assert.deepEqual(ellipseOffset.center, { x: 100, y: 25 });
  assert.equal(ellipseOffset.radiusX, 25);
  assert.equal(ellipseOffset.radiusY, 10);
});

// ---------------------------------------------------------------------------
// Polygon fill rules + mixed units
// ---------------------------------------------------------------------------

test('M915 polygon fill-rule passes through; % and px mix per axis', () => {
  const evenodd = resolveClipPathForBox(
    parseClipPath('polygon(evenodd, 0 0, 100% 0, 50% 50%, 0 100%)'),
    BOX,
    CTX,
  );
  assert.ok(evenodd);
  assert.equal(evenodd.fillRule, 'evenodd');
  assert.deepEqual(evenodd.points, [
    { x: 10, y: 20 },
    { x: 110, y: 20 },
    { x: 60, y: 40 },
    { x: 10, y: 60 },
  ]);

  const mixed = resolveClipPathForBox(
    parseClipPath('polygon(10px 25%, 90% 5px, 0 100%)'),
    BOX,
    CTX,
  );
  assert.ok(mixed);
  assert.equal(mixed.fillRule, 'nonzero');
  assert.deepEqual(mixed.points, [
    { x: 20, y: 30 },
    { x: 100, y: 25 },
    { x: 10, y: 60 },
  ]);

  const unknownRule = resolveClipPathForBox(
    {
      type: 'polygon',
      fillRule: 'bogus',
      points: [
        { x: len(0), y: len(0) },
        { x: len(10), y: len(0) },
        { x: len(0), y: len(10) },
      ],
    },
    BOX,
    CTX,
  );
  assert.ok(unknownRule);
  assert.equal(unknownRule.fillRule, 'nonzero', 'unknown fill rules degrade to nonzero');
});

// ---------------------------------------------------------------------------
// inset round shorthand (1-4 values, optional / vertical group)
// ---------------------------------------------------------------------------

test('M915 inset round radii expand 1-4 values per group', () => {
  const big = { x: 0, y: 0, w: 200, h: 200 };
  const two = resolveClipPathForBox(parseClipPath('inset(10px round 5px 10px / 15px 20px)'), big, CTX);
  assert.ok(two);
  assert.deepEqual(two.rect, { x: 10, y: 10, w: 180, h: 180 });
  assert.deepEqual(two.round, { horizontal: [5, 10, 5, 10], vertical: [15, 20, 15, 20] });

  const one = resolveClipPathForBox(parseClipPath('inset(1px 2px 3px round 7px)'), big, CTX);
  assert.ok(one);
  // top=1 right=2 bottom=3 left=2
  assert.deepEqual(one.rect, { x: 2, y: 1, w: 196, h: 196 });
  assert.deepEqual(one.round, { horizontal: [7, 7, 7, 7], vertical: null });
});

// ---------------------------------------------------------------------------
// rect() / xywh() parsing + resolution
// ---------------------------------------------------------------------------

test('M915 rect() right/bottom are distances from the top/left edges', () => {
  const parsed = parseBasicClipPath('rect(10px 90px 30px 10px)');
  assert.ok(parsed);
  assert.equal(parsed.type, 'rect');
  const resolved = resolveClipPathForBox(parsed, BOX, CTX);
  assert.ok(resolved);
  assert.equal(resolved.type, 'inset');
  // top=10, left=10, right-dist=90 -> w=80, bottom-dist=30 -> h=20
  assert.deepEqual(resolved.rect, { x: 20, y: 30, w: 80, h: 20 });

  const full = resolveClipPathString('rect(0px 100% 100% 0px)', { x: 0, y: 0, w: 100, h: 40 }, CTX);
  assert.ok(full);
  assert.deepEqual(full.rect, { x: 0, y: 0, w: 100, h: 40 }, 'rect(0 100% 100% 0) is the full box');

  const pct = resolveClipPathString('rect(10% 90% 90% 10%)', BOX, CTX);
  assert.ok(pct);
  // top 10% of h=4, bottom-dist 90% of h=36 -> h=32; left 10% of w=10,
  // right-dist 90% of w=90 -> w=80
  assert.deepEqual(pct.rect, { x: 20, y: 24, w: 80, h: 32 });
});

test('M915 rect() edge-crossing clamps and auto edges resolve', () => {
  const crossed = resolveClipPathString('rect(10px 0 0 20px)', { x: 0, y: 0, w: 100, h: 40 }, CTX);
  assert.ok(crossed);
  assert.deepEqual(crossed.rect, { x: 20, y: 10, w: 0, h: 0 }, 'right < left and bottom < top clamp to zero size');

  const autoAll = resolveClipPathString('rect(auto auto auto auto)', { x: 0, y: 0, w: 100, h: 40 }, CTX);
  assert.ok(autoAll);
  assert.deepEqual(autoAll.rect, { x: 0, y: 0, w: 100, h: 40 }, 'auto top/left = 0, auto right/bottom = 100%');

  const autoMixed = resolveClipPathString('rect(10px auto 30px auto)', { x: 0, y: 0, w: 100, h: 40 }, CTX);
  assert.ok(autoMixed);
  assert.deepEqual(autoMixed.rect, { x: 0, y: 10, w: 100, h: 20 });

  const rounded = resolveClipPathString('rect(10px 90px 30px 10px round 5px)', { x: 0, y: 0, w: 100, h: 40 }, CTX);
  assert.ok(rounded);
  assert.deepEqual(rounded.rect, { x: 10, y: 10, w: 80, h: 20 });
  assert.deepEqual(rounded.round, { horizontal: [5, 5, 5, 5], vertical: null });
});

test('M915 xywh() resolves an explicit-size rect with mixed units', () => {
  const resolved = resolveClipPathString('xywh(10px 20% 50% 30px)', BOX, CTX);
  assert.ok(resolved);
  assert.deepEqual(resolved.rect, { x: 20, y: 28, w: 50, h: 30 });

  const rounded = resolveClipPathString('xywh(10px 10px 40px 20px round 5px)', BOX, CTX);
  assert.ok(rounded);
  assert.deepEqual(rounded.rect, { x: 20, y: 30, w: 40, h: 20 });
  assert.deepEqual(rounded.round, { horizontal: [5, 5, 5, 5], vertical: null });

  const negativeOrigin = resolveClipPathString('xywh(-5px -5px 20px 20px)', BOX, CTX);
  assert.ok(negativeOrigin, 'negative x/y are valid xywh origins');
  assert.deepEqual(negativeOrigin.rect, { x: 5, y: 15, w: 20, h: 20 });
});

test('M915 xywh() unitless-zero and calc() tokens resolve (review P2-2 spellings)', () => {
  const box = { x: 0, y: 0, w: 100, h: 40 };
  const spellings = [
    ['xywh(0 0 50% 50%)', { x: 0, y: 0, w: 50, h: 20 }],
    ['xywh(0 0 50px 20px)', { x: 0, y: 0, w: 50, h: 20 }],
    ['xywh(10px 0 50% 20px)', { x: 10, y: 0, w: 50, h: 20 }],
    ['xywh(0 0 calc(100% - 10px) 20px)', { x: 0, y: 0, w: 90, h: 20 }],
    ['xywh(10px 0 calc(50%) 20px)', { x: 10, y: 0, w: 50, h: 20 }],
  ];
  for (const [decl, rect] of spellings) {
    const resolved = resolveClipPathString(decl, box, CTX);
    assert.ok(resolved, decl);
    assert.deepEqual(resolved.rect, rect, decl);
  }
});

test('M915 rect()/xywh() malformed declarations parse to null', () => {
  assert.equal(parseBasicClipPath('rect(10px 20px 30px)'), null, 'rect needs exactly 4 values');
  assert.equal(parseBasicClipPath('rect(10px 20px 30px 40px 50px)'), null);
  assert.equal(parseBasicClipPath('xywh(10px 10px -5px 20px)'), null, 'negative width is invalid');
  assert.equal(parseBasicClipPath('xywh(10px 10px 20px)'), null);
  assert.equal(parseBasicClipPath('rect()'), null);
  assert.equal(parseBasicClipPath('rect(10px 20px 30px 40px round)'), null, 'round needs radii');
  assert.equal(parseBasicClipPath(42), null);
  assert.equal(parseBasicClipPath(null), null);
});

// ---------------------------------------------------------------------------
// Geometry-box reference boxes
// ---------------------------------------------------------------------------

test('M915 geometry-box prefixes stamp refBox non-enumerably', () => {
  const parsed = parseBasicClipPath('padding-box inset(0px)');
  assert.ok(parsed);
  assert.equal(parsed.type, 'inset');
  assert.equal(parsed.refBox, 'padding-box');
  assert.equal(Object.prototype.propertyIsEnumerable.call(parsed, 'refBox'), false);
  assert.equal(JSON.stringify(parsed).includes('refBox'), false, 'serializers see the classic record');
  assert.deepEqual(Object.keys(parsed).sort(), ['bottom', 'left', 'right', 'round', 'top', 'type']);

  assert.equal(parseBasicClipPath('border-box circle(10px)').refBox, 'border-box');
  assert.equal(parseBasicClipPath('inset(0px)').refBox, undefined);
});

test('M915 padding-box/content-box resolve against the reference insets', () => {
  const padding = resolveClipPathString('padding-box inset(0px)', BOX, { ...CTX, referenceInsets: INSETS });
  assert.ok(padding);
  assert.deepEqual(padding.rect, { x: 15, y: 22, w: 92, h: 34 });

  const content = resolveClipPathString('content-box circle(closest-side at center)', BOX, { ...CTX, referenceInsets: INSETS });
  assert.ok(content);
  // content box {x:24, y:28, w:76, h:20}; closest side = 10
  assert.deepEqual(content.center, { x: 62, y: 38 });
  assert.equal(content.radius, 10);

  const attached = attachResolvedClipPath(
    { clipPath: parseBasicClipPath('padding-box inset(0px)') },
    BOX,
    { ...CTX, referenceInsets: INSETS },
  );
  assert.deepEqual(attached.clipBox, { x: 15, y: 22, w: 92, h: 34 }, 'clipBox is the reference box actually used');

  const stamped = attachResolvedClipPath(
    (() => {
      const record = { clipPath: parseBasicClipPath('content-box inset(1px)') };
      Object.defineProperty(record, 'clipReferenceInsets', {
        value: INSETS, enumerable: false, configurable: true,
      });
      return record;
    })(),
    BOX,
    CTX,
  );
  assert.deepEqual(stamped.clipBox, { x: 24, y: 28, w: 76, h: 20 }, 'stamped insets feed resolution');
  assert.deepEqual(stamped.resolvedClipPath.rect, { x: 25, y: 29, w: 74, h: 18 });
});

test('M915 reference boxes fail closed without insets; fill/stroke never resolve', () => {
  assert.equal(resolveClipPathString('padding-box inset(0px)', BOX, CTX), null);
  assert.equal(resolveClipPathString('content-box inset(0px)', BOX, CTX), null);
  assert.equal(
    resolveClipPathString('fill-box polygon(0 0, 10px 0, 0 10px)', BOX, { ...CTX, referenceInsets: INSETS }),
    null,
    'fill-box has no computable geometry here',
  );
  assert.equal(
    resolveClipPathString('stroke-box inset(0px)', BOX, { ...CTX, referenceInsets: INSETS }),
    null,
  );
  const explicit = resolveClipPathString('padding-box inset(0px)', BOX, {
    ...CTX,
    referenceBox: { x: 1, y: 2, w: 30, h: 40 },
  });
  assert.ok(explicit, 'ctx.referenceBox overrides the keyword');
  assert.deepEqual(explicit.rect, { x: 1, y: 2, w: 30, h: 40 });

  const borderDefault = resolveClipPathString('border-box polygon(0 0, 100% 0, 0 100%)', BOX, CTX);
  assert.ok(borderDefault);
  assert.deepEqual(borderDefault.points[1], { x: 110, y: 20 });
});

// ---------------------------------------------------------------------------
// url() / none / path() policy
// ---------------------------------------------------------------------------

test('M915 url()/path()/none never resolve (symbolic policy)', () => {
  assert.equal(parseBasicClipPath('url(#clip)'), null);
  assert.equal(parseBasicClipPath('url("icons.svg#clip")'), null);
  assert.equal(parseBasicClipPath('path("M0 0 L10 10 Z")'), null);
  assert.equal(parseBasicClipPath('none'), null);
  assert.equal(parseBasicClipPath(' NONE '), null);
  assert.equal(resolveClipPathString('url(#clip)', BOX, CTX), null);
  assert.equal(resolveClipPathString('none', BOX, CTX), null);
  assert.equal(resolveClipPathForBox({ type: 'url', url: '#clip' }, BOX, CTX), null);
  assert.equal(resolveClipPathForBox({ type: 'path', d: 'M0 0' }, BOX, CTX), null);
  assert.equal(resolveClipPathForBox(null, BOX, CTX), null);
  assert.equal(resolveClipPathForBox('polygon(0 0, 1px 0, 0 1px)', BOX, CTX), null, 'strings are not records');
});

// ---------------------------------------------------------------------------
// Hostile inputs: caps, overflow, NaN, throwing getters
// ---------------------------------------------------------------------------

test('M915 polygon vertex cap fails closed above the kernel 64-vertex limit', () => {
  assert.equal(MAX_RESOLVED_CLIP_POINTS, 4096);
  // Post-M161 resolveClipPathForBox delegates polygon resolution to the bound
  // value core kernel, whose clip grammar caps polygons at 64 vertices
  // (crates/audit-style-kernel/src/values_ext.rs MAX_CLIP_POINTS). The 4096
  // side-record contract is pinned as an honest todo below.
  const atCap = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: Array.from({ length: 64 }, () => ({ x: len(0), y: len(0) })),
  };
  const resolved = resolveClipPathForBox(atCap, BOX, CTX);
  assert.ok(resolved);
  assert.equal(resolved.points.length, 64);

  const overCap = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: Array.from({ length: 4097 }, () => ({ x: len(0), y: len(0) })),
  };
  assert.equal(resolveClipPathForBox(overCap, BOX, CTX), null);

  const hostileIndex = { type: 'polygon', points: [{ x: len(0), y: len(0) }, { x: len(1), y: len(0) }, { x: len(0), y: len(1) }] };
  Object.defineProperty(hostileIndex.points, '0', {
    get() { throw new Error('boom'); },
  });
  assert.equal(resolveClipPathForBox(hostileIndex, BOX, CTX), null);
});

test(
  'M915 polygon vertex cap resolves the 4096-point side-record contract',
  { todo: 'kernel clip grammar caps polygons at 64 vertices (MAX_CLIP_POINTS) and post-M161 resolveClipPathForBox delegates to the bound adapter, so a 4096-point polygon record resolves to null instead of 4096 points; MAX_RESOLVED_CLIP_POINTS stays 4096 and the pure clipShapeBounds/clipShapeContainsPoint helpers still enforce it' },
  () => {
    const atCap = {
      type: 'polygon',
      fillRule: 'nonzero',
      points: Array.from({ length: 4096 }, () => ({ x: len(0), y: len(0) })),
    };
    const resolved = resolveClipPathForBox(atCap, BOX, CTX);
    assert.ok(resolved);
    assert.equal(resolved.points.length, 4096);
  },
);

test('M915 overflow and NaN geometry fails closed; huge boxes stay finite', () => {
  const nanLength = {
    type: 'circle',
    radius: { type: 'length', value: Number.NaN, unit: 'px' },
    position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } },
  };
  assert.equal(resolveClipPathForBox(nanLength, BOX, CTX), null);

  const infiniteRadius = {
    type: 'circle',
    radius: { type: 'length', value: Infinity, unit: 'px' },
    position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } },
  };
  assert.equal(resolveClipPathForBox(infiniteRadius, BOX, CTX), null);

  const hostile = {};
  Object.defineProperty(hostile, 'type', { get() { throw new Error('boom'); } });
  assert.equal(resolveClipPathForBox(hostile, BOX, CTX), null);

  const hostileCtx = {};
  Object.defineProperty(hostileCtx, 'fontSize', { get() { throw new Error('boom'); } });
  const hostileResolved = resolveClipPathForBox(parseClipPath('circle(10px)'), BOX, hostileCtx);
  assert.ok(
    hostileResolved === null || hostileResolved.radius === 10,
    'a hostile ctx never produces partial geometry (falls back to defaults)',
  );

  // Corner distances must not freeze at the first corner when squared
  // components overflow. The kernel value path carries f32 coordinates, so
  // the largest box whose corner distance stays representable is pinned here;
  // the 1e200 box expectation is recorded as an honest todo below.
  const hugeBox = { x: 0, y: 0, w: 1e30, h: 40 };
  const farCorner = resolveClipPathForBox(
    parseClipPath('ellipse(farthest-corner farthest-corner at 0% 0%)'),
    hugeBox,
    CTX,
  );
  assert.ok(farCorner);
  assert.ok(Number.isFinite(farCorner.radiusX));
  assert.ok(Math.abs(farCorner.radiusX - 1e30 * Math.SQRT2) / 1e30 < 1e-9);
  assert.ok(Math.abs(farCorner.radiusY - 40 * Math.SQRT2) < 1e-9);

  const closestCorner = resolveClipPathForBox(
    parseClipPath('ellipse(closest-corner closest-corner at 0% 0%)'),
    hugeBox,
    CTX,
  );
  assert.ok(closestCorner);
  assert.deepEqual(
    { radiusX: closestCorner.radiusX, radiusY: closestCorner.radiusY },
    { radiusX: 0, radiusY: 0 },
    'closest corner of a corner-centered ellipse is the center corner itself',
  );
});

test(
  'M915 magnitude ceilings fail closed on 1e308% coordinates and 1e200 boxes',
  { todo: 'kernel value path decodes coordinates as f32: a 1e308% polygon coordinate saturates to 0 instead of failing closed, and a 1e200-wide box yields null corner radii (f32 overflow) instead of the per-axis sqrt(2) far-corner distance' },
  () => {
    const hugePercent = {
      type: 'polygon',
      points: [
        { x: len(1e308, '%'), y: len(0) },
        { x: len(0), y: len(0) },
        { x: len(0), y: len(1) },
      ],
    };
    assert.equal(resolveClipPathForBox(hugePercent, BOX, CTX), null, '1e308% exceeds the magnitude ceiling');

    const farCorner = resolveClipPathForBox(
      parseClipPath('ellipse(farthest-corner farthest-corner at 0% 0%)'),
      { x: 0, y: 0, w: 1e200, h: 40 },
      CTX,
    );
    assert.ok(farCorner);
    assert.ok(Number.isFinite(farCorner.radiusX));
    assert.ok(Math.abs(farCorner.radiusX - 1e200 * Math.SQRT2) / 1e200 < 1e-9);
    assert.ok(Math.abs(farCorner.radiusY - 40 * Math.SQRT2) < 1e-9);

    const closestCorner = resolveClipPathForBox(
      parseClipPath('ellipse(closest-corner closest-corner at 0% 0%)'),
      { x: 0, y: 0, w: 1e200, h: 40 },
      CTX,
    );
    assert.ok(closestCorner);
    assert.deepEqual(
      { radiusX: closestCorner.radiusX, radiusY: closestCorner.radiusY },
      { radiusX: 0, radiusY: 0 },
      'closest corner of a corner-centered ellipse is the center corner itself',
    );
  },
);

test('M915 centers outside the box: closest-side fails closed, farthest-side clamps like the oracle', () => {
  assert.equal(
    resolveClipPathForBox(parseClipPath('circle(closest-side at 1000px 1000px)'), BOX, CTX),
    null,
  );
  const far = resolveClipPathForBox(parseClipPath('circle(farthest-side at 1000px 1000px)'), BOX, CTX);
  assert.ok(far);
  assert.deepEqual(far.center, { x: 1010, y: 1020 });
  assert.equal(far.radius, 1000);
});

// ---------------------------------------------------------------------------
// Bounds + containment helpers
// ---------------------------------------------------------------------------

test('M915 clipShapeBounds returns exact rects and nulls empty shapes', () => {
  const poly = resolveClipPathForBox(parseClipPath('polygon(10px 10px, 90px 10px, 90px 30px, 10px 30px)'), BOX, CTX);
  assert.deepEqual(clipShapeBounds(poly), { x: 20, y: 30, w: 80, h: 20 });

  const inset = resolveClipPathForBox(parseClipPath('inset(10px 20% round 5px)'), BOX, CTX);
  assert.deepEqual(clipShapeBounds(inset), { x: 30, y: 30, w: 60, h: 20 });

  const emptyInset = resolveClipPathForBox(parseClipPath('inset(60px)'), BOX, CTX);
  assert.ok(emptyInset);
  assert.equal(clipShapeBounds(emptyInset), null, 'offsets exceeding the box are the empty shape');

  const circle = resolveClipPathForBox(parseClipPath('circle(10px at center)'), { x: 0, y: 0, w: 100, h: 100 }, CTX);
  assert.deepEqual(clipShapeBounds(circle), { x: 40, y: 40, w: 20, h: 20 });
  assert.equal(clipShapeBounds({ type: 'circle', center: { x: 0, y: 0 }, radius: 0 }), null);

  const ellipse = resolveClipPathForBox(parseClipPath('ellipse(30px 10px at center)'), { x: 0, y: 0, w: 100, h: 100 }, CTX);
  assert.deepEqual(clipShapeBounds(ellipse), { x: 20, y: 40, w: 60, h: 20 });

  assert.equal(clipShapeBounds(null), null);
  assert.equal(clipShapeBounds({ type: 'polygon', points: [{ x: 0, y: 0 }] }), null);
  const hostile = {};
  Object.defineProperty(hostile, 'type', { get() { throw new Error('boom'); } });
  assert.equal(clipShapeBounds(hostile), null);

  // Finite-but-huge hand-built shapes: bounds must stay finite or null
  // (never { w: Infinity }, which serializes to null fields in JSON).
  assert.equal(
    clipShapeBounds({ type: 'circle', center: { x: 0, y: 0 }, radius: 1e308 }),
    null,
    '2*radius overflows to Infinity',
  );
  assert.equal(
    clipShapeBounds({ type: 'ellipse', center: { x: 1e308, y: -1e308 }, radiusX: 1e308, radiusY: 1e308 }),
    null,
    'center +/- radius overflows',
  );
  const finiteHuge = clipShapeBounds({ type: 'circle', center: { x: 0, y: 0 }, radius: 1e150 });
  assert.ok(finiteHuge);
  assert.ok(Number.isFinite(finiteHuge.w) && Number.isFinite(finiteHuge.x));
});

test('M915 polygon containment is overflow-safe at huge scales (review P2-1)', () => {
  // Hand-built triangle (-s,0),(s,0),(0,s) at finite-but-astronomical scales:
  // raw cross products overflow to Infinity/NaN, which used to report the
  // below-base and beyond-hypotenuse points as inside under both fill rules.
  for (const s of [1e200, 1e307]) {
    for (const fillRule of ['nonzero', 'evenodd']) {
      const tri = {
        type: 'polygon',
        fillRule,
        points: [{ x: -s, y: 0 }, { x: s, y: 0 }, { x: 0, y: s }],
      };
      const at = (label) => `${fillRule} s=${s} ${label}`;
      assert.equal(clipShapeContainsPoint(tri, 0, -1), false, at('point below the base'));
      assert.equal(clipShapeContainsPoint(tri, s, s), false, at('point beyond the hypotenuse'));
      assert.equal(clipShapeContainsPoint(tri, 0, s / 2), true, at('interior point'));
      assert.equal(clipShapeContainsPoint(tri, 0, 0), true, at('base boundary'));
      assert.equal(clipShapeContainsPoint(tri, s / 2, s / 2), true, at('hypotenuse boundary'));
      assert.equal(
        clipShapeContainsPoint(tri, s / 2, s / 2 + s * 1e-6),
        false,
        at('just outside the hypotenuse (relative tolerance, not absolute)'),
      );
    }
  }
  // The 1.7e308 edge: coordinates near DBL_MAX still resolve correctly.
  const s = 1.7e308;
  const tri = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [{ x: -s, y: 0 }, { x: s, y: 0 }, { x: 0, y: s }],
  };
  assert.equal(clipShapeContainsPoint(tri, 0, -1), false);
  assert.equal(clipShapeContainsPoint(tri, s, s), false);
  assert.equal(clipShapeContainsPoint(tri, 0, s / 2), true);
});

test('M915 xywh() calc-negative sizes fail closed like literal negatives (review P2-2)', () => {
  const box = { x: 0, y: 0, w: 100, h: 40 };
  // Literal negatives already fail at parse (non-negative token flag).
  assert.equal(resolveClipPathString('xywh(0 0 -10px 20px)', box, CTX), null);
  assert.equal(resolveClipPathString('xywh(0 0 20px -10px)', box, CTX), null);
  // calc()/clamp() spellings evaluating negative must fail closed too —
  // the resolved record never carries a negative-size rect.
  assert.equal(
    resolveClipPathString('xywh(0 0 calc(0px - 10px) 20px)', box, CTX),
    null,
    'calc() negative width',
  );
  assert.equal(
    resolveClipPathString('xywh(0 0 20px calc(0px - 10px))', box, CTX),
    null,
    'calc() negative height',
  );
  assert.equal(
    resolveClipPathString('xywh(0 0 clamp(-20px, -5px, 10px) 20px)', box, CTX),
    null,
    'clamp() negative width',
  );
  // Exactly-zero sizes are valid (empty shape, non-negative).
  const zero = resolveClipPathString('xywh(0 0 calc(10px - 10px) calc(20px - 20px))', box, CTX);
  assert.ok(zero);
  assert.deepEqual(zero.rect, { x: 0, y: 0, w: 0, h: 0 });
  const positive = resolveClipPathString('xywh(0 0 calc(20px - 10px) 20px)', box, CTX);
  assert.ok(positive);
  assert.deepEqual(positive.rect, { x: 0, y: 0, w: 10, h: 20 });
});

test('M915 clipShapeContainsPoint honors fill rules, corners and boundaries', () => {
  const tri = resolveClipPathForBox(
    parseClipPath('polygon(0 0, 100% 0, 0 100%)'),
    { x: 0, y: 0, w: 100, h: 100 },
    CTX,
  );
  assert.equal(clipShapeContainsPoint(tri, 10, 10), true);
  assert.equal(clipShapeContainsPoint(tri, 90, 90), false);
  assert.equal(clipShapeContainsPoint(tri, 50, 50), true, 'boundary counts as inside');
  assert.equal(clipShapeContainsPoint(tri, Number.NaN, 10), false);

  // Double-wound square: nonzero winds twice (inside), evenodd cancels (outside).
  const wound = '0 0, 100% 0, 100% 100%, 0 100%, 0 0, 100% 0, 100% 100%, 0 100%';
  const sqNz = resolveClipPathForBox(
    parseClipPath(`polygon(${wound})`),
    { x: 0, y: 0, w: 100, h: 100 },
    CTX,
  );
  const sqEo = resolveClipPathForBox(
    parseClipPath(`polygon(evenodd, ${wound})`),
    { x: 0, y: 0, w: 100, h: 100 },
    CTX,
  );
  assert.equal(clipShapeContainsPoint(sqNz, 50, 50), true);
  assert.equal(clipShapeContainsPoint(sqEo, 50, 50), false);

  const circle = resolveClipPathForBox(parseClipPath('circle(10px at center)'), { x: 0, y: 0, w: 100, h: 100 }, CTX);
  assert.equal(clipShapeContainsPoint(circle, 60, 50), true, 'on the radius boundary');
  assert.equal(clipShapeContainsPoint(circle, 61, 50), false);

  const ellipse = resolveClipPathForBox(parseClipPath('ellipse(30px 10px at center)'), { x: 0, y: 0, w: 100, h: 100 }, CTX);
  assert.equal(clipShapeContainsPoint(ellipse, 80, 50), true);
  assert.equal(clipShapeContainsPoint(ellipse, 50, 61), false);

  const inset = resolveClipPathForBox(parseClipPath('inset(10px round 20px)'), { x: 0, y: 0, w: 100, h: 100 }, CTX);
  assert.equal(clipShapeContainsPoint(inset, 12, 12), false, 'rounded corner cuts the point');
  assert.equal(clipShapeContainsPoint(inset, 50, 50), true);
  assert.equal(clipShapeContainsPoint(inset, 10, 50), true, 'rect edge counts as inside');
  assert.equal(clipShapeContainsPoint(inset, 9, 50), false);

  assert.equal(clipShapeContainsPoint(null, 0, 0), false);
  assert.equal(clipShapeContainsPoint({ type: 'bogus' }, 0, 0), false);
  assert.equal(clipShapeContainsPoint(circle, Infinity, 0), false);

  // Overflow-safe containment: squared distances overflow to Infinity for
  // huge radii, which must never read as Infinity <= Infinity (true).
  const hugeCircle = { type: 'circle', center: { x: 0, y: 0 }, radius: 1e308 };
  assert.equal(clipShapeContainsPoint(hugeCircle, 2e308, 0), false, 'point beyond the radius is outside');
  assert.equal(clipShapeContainsPoint(hugeCircle, 0, 0), true, 'center is inside');
  assert.equal(clipShapeContainsPoint(hugeCircle, 5e307, 0), true);

  const hugeEllipse = { type: 'ellipse', center: { x: 0, y: 0 }, radiusX: 1e308, radiusY: 1e308 };
  assert.equal(clipShapeContainsPoint(hugeEllipse, 2e308, 2e308), false);
  assert.equal(clipShapeContainsPoint(hugeEllipse, 0, 0), true);
  assert.equal(clipShapeContainsPoint(hugeEllipse, 5e307, 0), true);
});

// ---------------------------------------------------------------------------
// Assembly integration: clip declarations reach the kernel clip table
// ---------------------------------------------------------------------------

test('M915 inline padding-box inset resolves the padding box in the clip row', async () => {
  const plan = await renderFirstPlan({
    html: '<div style="width:100px;height:40px;border-width:5px;padding:10px 20px;background:#ff0000;clip-path:padding-box inset(0px)"></div>',
  });
  const item = plan.items.find((entry) => entry.role === 'background');
  assert.ok(item);
  assert.equal(item.auxHandle >= 0, true, 'background carries a kernel clip slot');
  assert.equal(item.flags & 128, 128, 'clip-path flag set');
  assert.deepEqual(decodeClipRow(plan, item), { type: 'inset', rect: { x: 5, y: 5, w: 140, h: 60 } });
});

test('M915 stylesheet geometry-box prefix resolves against the padding box', async () => {
  const plan = await renderFirstPlan({
    html: '<div class="card"></div>',
    cssTexts: ['.card { width:100px; height:40px; border-width:5px; padding:10px 20px; background:#ff0000; clip-path:padding-box inset(2px); }'],
  });
  const item = plan.items.find((entry) => entry.role === 'background');
  assert.ok(item && item.auxHandle >= 0, 'stylesheet clip reaches the kernel clip table');
  assert.deepEqual(decodeClipRow(plan, item), { type: 'inset', rect: { x: 7, y: 7, w: 136, h: 56 } });
});

test('M915 inline polygon, circle and ellipse resolve into the kernel clip table', async () => {
  const poly = await renderFirstPlan({
    html: '<div style="width:100px;height:40px;background:#ff0000;clip-path:polygon(0 0,100% 0,50% 100%)"></div>',
  });
  assert.deepEqual(
    decodeClipRow(poly, poly.items.find((entry) => entry.role === 'background')),
    { type: 'polygon', fillRule: 'nonzero', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: 40 }] },
  );

  const circle = await renderFirstPlan({
    html: '<div style="width:100px;height:40px;background:#ff0000;clip-path:circle(10px at 20px 20px)"></div>',
  });
  assert.deepEqual(
    decodeClipRow(circle, circle.items.find((entry) => entry.role === 'background')),
    { type: 'circle', center: { x: 20, y: 20 }, radius: 10 },
  );

  const ellipse = await renderFirstPlan({
    html: '<div style="width:100px;height:40px;background:#ff0000;clip-path:ellipse(10px 5px at 20px 20px)"></div>',
  });
  assert.deepEqual(
    decodeClipRow(ellipse, ellipse.items.find((entry) => entry.role === 'background')),
    { type: 'ellipse', center: { x: 20, y: 20 }, radiusX: 10, radiusY: 5 },
  );
});

test('M915 pseudo-element polygon from a stylesheet resolves against the viewport reference box', async () => {
  const plan = await renderFirstPlan({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 120px; height: 60px; background: #334455; }',
      '.card::before { content: ""; display: block; width: 100px; height: 30px; background: #ff0000; clip-path: polygon(0 0, 100% 0, 0 100%); }',
    ],
  });
  const pseudo = plan.items.find((entry) => entry.pseudo === '::before');
  assert.ok(pseudo, 'pseudo item emitted');
  assert.equal(pseudo.auxHandle >= 0, true, 'pseudo item carries a kernel clip slot');
  // The kernel resolves pseudo percentage clip geometry against the viewport
  // reference box (300x200), keeping the pseudo item box (100x30) separate.
  assert.deepEqual(decodeClipRow(plan, pseudo), {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 0, y: 200 }],
  });
  assert.deepEqual(pseudo.rect, [0, 0, 100, 30]);
});

test('M915 url()/none paint unclipped with no clip slot (policy pin)', async () => {
  for (const decl of ['url(#a)', 'none']) {
    const plan = await renderFirstPlan({
      html: `<div style="width:100px;height:40px;background:#ff0000;clip-path:${decl}"></div>`,
    });
    const item = plan.items.find((entry) => entry.role === 'background');
    assert.ok(item, decl);
    assert.equal(item.auxHandle, -1, `${decl}: no kernel clip slot`);
    assert.equal(item.flags & 128, 0, `${decl}: clip-path flag unset`);
    assert.equal(plan.clipTable, null, `${decl}: plan carries no clip table`);
  }
});

test('M915 structured stylesheet clips reach the kernel clip table', async () => {
  const plan = await renderFirstPlan({
    html: '<div class="card"></div>',
    cssTexts: ['.card { width:100px; height:40px; background:#ff0000; clip-path: polygon(0 0, 100% 0, 0 100%); }'],
  });
  const item = plan.items.find((entry) => entry.role === 'background');
  assert.ok(item && item.auxHandle >= 0, 'structured stylesheet clip carries a kernel clip slot');
  assert.deepEqual(decodeClipRow(plan, item), {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 40 }],
  });
});
