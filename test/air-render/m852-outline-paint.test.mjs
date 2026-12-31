import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  RenderBatcher,
  createInstanceFields,
  expandOutlineSpecs,
  expandShadowSpecs,
  groupInstances,
  normalizeOutlineSpec,
  writeInstanceWithOutline,
  writeInstanceWithTextShadow,
  MAX_OUTLINE_WIDTH_PX,
  MAX_OUTLINE_OFFSET_PX,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  EXTRA_SLOTS,
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
} from '../../src/air-render/shaders.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueCoreProvider = getValueCoreAdapterProvider();
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
).exports;
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_POS = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;
const OFF_COLOR = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const OFF_RADIUS = INSTANCE_ATTRIBS.find((a) => a.name === 'aRadius').offsetFloats;
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    ...extra,
  };
}

function closeArray(actual, expected, eps = 1e-9, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'array'}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

test('M852 normalizeOutlineSpec: object/tuple/string shapes, drops, clamps', () => {
  assert.deepEqual(normalizeOutlineSpec(null), { valid: false, present: false });
  assert.deepEqual(normalizeOutlineSpec(undefined), { valid: false, present: false });
  assert.deepEqual(normalizeOutlineSpec(''), { valid: false, present: false });

  assert.deepEqual(
    normalizeOutlineSpec({ width: 2, offset: 3, color: [0, 1, 0, 1], style: 'solid' }),
    { valid: true, present: true, width: 2, offset: 3, color: [0, 1, 0, 1], style: 'solid' },
  );
  // outline-prefixed keys + negative offset kept.
  const neg = normalizeOutlineSpec({ outlineWidth: 3, outlineOffset: -2, outlineColor: 'rgb(0 0 255)' });
  assert.equal(neg.valid, true);
  closeArray([neg.width, neg.offset], [3, -2], 0);
  closeArray(neg.color, [0, 0, 1, 1], 0);

  // Tuple [width, offset, color].
  assert.deepEqual(
    normalizeOutlineSpec([2, 3, [1, 0, 0, 1]]),
    { valid: true, present: true, width: 2, offset: 3, color: [1, 0, 0, 1], style: 'solid' },
  );

  // Shorthand strings.
  const str = normalizeOutlineSpec('2px solid red');
  assert.equal(str.valid, true);
  closeArray([str.width, str.offset], [2, 0], 0);
  closeArray(str.color, [1, 0, 0, 1], 0);
  const fnStr = normalizeOutlineSpec('3px solid rgb(255 0 0 / 0.5)');
  assert.equal(fnStr.valid, true);
  closeArray(fnStr.color, [1, 0, 0, 0.5], 1e-9);

  // Missing color defaults through resolveShadowLayerColor (opaque black);
  // a fallback color (item color) wins when given.
  assert.deepEqual(normalizeOutlineSpec({ width: 2 }).color, [0, 0, 0, 1]);
  assert.deepEqual(normalizeOutlineSpec({ width: 2 }, [0, 0, 1, 1]).color, [0, 0, 1, 1]);

  // Declared-but-not-painting: none/hidden/auto/zero-width/transparent.
  assert.deepEqual(
    normalizeOutlineSpec({ width: 2, color: [1, 0, 0, 1], style: 'none' }),
    { valid: false, present: true },
  );
  // M1435: dashed/dotted/double now paint (their style keyword rides the
  // packed band instance); replace the old declared-not-painted assertions
  // with strict painted assertions.
  assert.deepEqual(
    normalizeOutlineSpec({ width: 2, color: [1, 0, 0, 1], style: 'dashed' }),
    { valid: true, present: true, width: 2, offset: 0, color: [1, 0, 0, 1], style: 'dashed' },
  );
  assert.deepEqual(
    normalizeOutlineSpec({ width: 2, color: [1, 0, 0, 1], style: 'dotted' }),
    { valid: true, present: true, width: 2, offset: 0, color: [1, 0, 0, 1], style: 'dotted' },
  );
  assert.deepEqual(
    normalizeOutlineSpec({ width: 3, color: [1, 0, 0, 1], style: 'double' }),
    { valid: true, present: true, width: 3, offset: 0, color: [1, 0, 0, 1], style: 'double' },
  );
  assert.equal(normalizeOutlineSpec({ width: 2, color: [1, 0, 0, 1], style: 'auto' }).valid, false);
  assert.equal(normalizeOutlineSpec('none').valid, false);
  assert.equal(normalizeOutlineSpec({ width: 0, color: [1, 0, 0, 1] }).valid, false);
  assert.equal(normalizeOutlineSpec({ width: -1, color: [1, 0, 0, 1] }).valid, false);
  assert.equal(normalizeOutlineSpec({ width: NaN, color: [1, 0, 0, 1] }).valid, false);
  assert.equal(normalizeOutlineSpec({ width: Infinity, color: [1, 0, 0, 1] }).valid, false);
  assert.equal(normalizeOutlineSpec({ width: 2, color: [1, 0, 0, 0] }).valid, false);

  // Width/offset clamps keep Float32 slots finite.
  const clamped = normalizeOutlineSpec({ width: 1e9, offset: -1e9, color: [1, 0, 0, 1] });
  assert.equal(clamped.valid, true);
  assert.equal(clamped.width, MAX_OUTLINE_WIDTH_PX);
  assert.equal(clamped.offset, -MAX_OUTLINE_OFFSET_PX);

  // currentColor degrades to opaque black (bare spec has no computed color).
  assert.deepEqual(normalizeOutlineSpec({ width: 2, color: 'currentColor' }).color, [0, 0, 0, 1]);
});

test('M852 expandOutlineSpecs: band copy first, stripped fill last, no mutation', () => {
  const spec = boxSpec({
    outline: { width: 2, offset: 3, color: [0, 1, 0, 1] },
  });
  const out = expandOutlineSpecs(spec);
  assert.equal(out.length, 2);
  assert.notEqual(out[1], spec, 'fill is the outline-stripped clone (bare spec would re-encode the band)');
  assert.equal(out[1].outline, undefined, 'fill clone carries no outline declaration');
  assert.deepEqual(out[1].rect, spec.rect, 'fill clone keeps the element rect');
  assert.deepEqual(out[1].color, spec.color, 'fill clone keeps the fill color');

  const band = createInstanceFields(out[0]);
  assert.equal(band.aParams[0], RENDER_KIND.BOX, 'copy stays BOX kind');
  assert.equal(band.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'copy carries OUTLINE');
  closeArray(band.aExtra, [2, 3, 0, 0], 0, 'copy aExtra [width, offset, 0, 0]');
  closeArray(band.aColor, [0, 1, 0, 1], 0, 'copy takes outline color');
  closeArray(band.aPosSize, spec.rect, 0, 'copy keeps element rect (shader offsets)');

  const fill = createInstanceFields(out[1]);
  assert.equal(fill.aParams[3] & INSTANCE_FLAGS.OUTLINE, 0, 'fill carries no OUTLINE bit');
  closeArray(fill.aColor, [1, 0, 0, 1], 0, 'fill color unchanged');

  // Original spec is not mutated by expansion.
  assert.deepEqual(spec.outline, { width: 2, offset: 3, color: [0, 1, 0, 1] });
  assert.equal(spec.role, undefined);
});

test('M852 expandOutlineSpecs: flat aliases and fields-nested declaration expand', () => {
  const flat = boxSpec({ outlineWidth: 2, outlineColor: [0, 0, 1, 1], outlineOffset: 1 });
  const flatOut = expandOutlineSpecs(flat);
  assert.equal(flatOut.length, 2, 'flat outlineWidths expand');
  closeArray(createInstanceFields(flatOut[0]).aExtra, [2, 1, 0, 0], 0);

  // Flat width precedence mirrors M629: a finite positive flat width wins;
  // 0/NaN falls back to the declared box width.
  const boxWins = boxSpec({
    outline: { width: 4, color: [0, 1, 0, 1] },
    outlineWidth: 0,
  });
  const boxOut = expandOutlineSpecs(boxWins);
  assert.equal(boxOut.length, 2);
  closeArray(createInstanceFields(boxOut[0]).aExtra, [4, 0, 0, 0], 0, 'box width paints when flat width is 0');

  const nested = boxSpec({
    fields: {
      color: [1, 0, 0, 1],
      outline: { width: 3, offset: -1, color: [0, 1, 1, 1] },
    },
  });
  const nestedOut = expandOutlineSpecs(nested);
  assert.equal(nestedOut.length, 2, 'fields.outline expands');
  const nf = createInstanceFields(nestedOut[0]);
  closeArray(nf.aExtra, [3, -1, 0, 0], 0);
  closeArray(nf.aColor, [0, 1, 1, 1], 0);
});

test('M852 expandOutlineSpecs: non-painting / non-BOX / pure-band specs stay identity', () => {
  const plain = boxSpec();
  assert.equal(expandOutlineSpecs(plain)[0], plain, 'no outline: untouched');
  const none = boxSpec({ outline: { width: 2, color: [1, 0, 0, 1], style: 'none' } });
  assert.equal(expandOutlineSpecs(none)[0], none, 'style none: untouched');
  // M1435: dashed outline now paints: band copy (style code 2 in aExtra[2]) +
  // stripped fill, replacing the old declared-not-painted identity check.
  const dashed = boxSpec({ outline: { width: 2, color: [1, 0, 0, 1], style: 'dashed' } });
  const dashedOut = expandOutlineSpecs(dashed);
  assert.equal(dashedOut.length, 2, 'dashed outline expands to band + fill');
  const dashedBand = createInstanceFields(dashedOut[0]);
  assert.equal(dashedBand.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'dashed band carries OUTLINE');
  closeArray(dashedBand.aExtra, [2, 0, 2, 0], 0, 'dashed band packs style code 2 in aExtra[2]');
  const zeroW = boxSpec({ outline: { width: 0, color: [1, 0, 0, 1] } });
  assert.equal(expandOutlineSpecs(zeroW)[0], zeroW, 'zero width: untouched');
  const transparent = boxSpec({ outline: { width: 2, color: [1, 0, 0, 0] } });
  assert.equal(expandOutlineSpecs(transparent)[0], transparent, 'transparent: untouched');
  const glyph = { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], outline: { width: 2, color: [1, 0, 0, 1] } };
  assert.equal(expandOutlineSpecs(glyph)[0], glyph, 'GLYPH kind untouched');
  const pureBand = boxSpec({ role: 'outline', extra: [2, 3, 0, 0] });
  assert.equal(expandOutlineSpecs(pureBand)[0], pureBand, 'role=outline pure band never re-expands');
  const flagged = boxSpec({ flags: INSTANCE_FLAGS.OUTLINE, outline: { width: 2, color: [1, 0, 0, 1] } });
  assert.equal(expandOutlineSpecs(flagged)[0], flagged, 'already-flagged spec untouched');
  assert.deepEqual(expandOutlineSpecs(null), [null]);
  assert.deepEqual(expandOutlineSpecs(42), [42]);
});

test('M852 expandShadowSpecs composes outline with box-shadow (shadow copies first)', () => {
  const spec = boxSpec({
    outline: { width: 2, offset: 3, color: [0, 1, 0, 1] },
    boxShadow: [{ x: 0, y: 6, blur: 12, spread: 4, color: [0, 0, 0, 0.5] }],
  });
  const out = expandShadowSpecs(spec);
  assert.equal(out.length, 3, 'shadow copy + outline band + fill');
  assert.notEqual(out[0], spec);
  assert.equal(out[2].outline, undefined, 'fill is the outline-stripped clone');
  closeArray(createInstanceFields(out[2]).aColor, [1, 0, 0, 1], 0, 'fill color unchanged');
  const shadow = createInstanceFields(out[0]);
  assert.equal(shadow.aParams[3] & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW, 'first is shadow');
  closeArray(shadow.aExtra, [12, 4, 0, 6], 0);
  const band = createInstanceFields(out[1]);
  assert.equal(band.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'second is outline band');
  closeArray(band.aExtra, [2, 3, 0, 0], 0);
  closeArray(band.aColor, [0, 1, 0, 1], 0);
});

test('M852 createInstanceFields: pure role=outline item packs a band instance', () => {
  const item = boxSpec({
    role: 'outline',
    color: [0, 0, 1, 1],
    radius: 6,
    extra: [2, 3, 0, 0],
  });
  const fields = createInstanceFields(item);
  assert.equal(fields.aParams[0], RENDER_KIND.BOX);
  assert.equal(fields.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
  closeArray(fields.aExtra, [2, 3, 0, 0], 0, 'plan extra [width, offset] becomes outline slots');
  closeArray(fields.aColor, [0, 0, 1, 1], 0, 'item color is the band color');
  closeArray(fields.aRadius, [6, 6, 6, 6], 0, 'element radius kept for the band SDF');

  // A fill spec carrying an outline declaration but packed without
  // expansion still paints a band (createInstanceFields encodes it);
  // the fill color is replaced only on the expanded copy path.
  const fillCarrier = boxSpec({ outline: { width: 2, offset: 3, color: [0, 1, 0, 1] } });
  const carrierFields = createInstanceFields(fillCarrier);
  assert.equal(carrierFields.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
  closeArray(carrierFields.aExtra, [2, 3, 0, 0], 0);
});

test('M852 pack-time reconciliation: bare OUTLINE bit without payload is cleared, slots untouched', () => {
  // No outline declaration, zero aExtra, transparent color: bit cleared.
  const bare = boxSpec({ flags: INSTANCE_FLAGS.OUTLINE, color: [1, 0, 0, 1] });
  const bareFields = createInstanceFields(bare);
  assert.equal(bareFields.aParams[3] & INSTANCE_FLAGS.OUTLINE, 0, 'bare bit cleared');
  closeArray(bareFields.aExtra, [0, 0, 0, 0], 0, 'slots byte-identical');

  // Non-BOX kind carrying the bit is cleared too.
  const glyph = { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], flags: INSTANCE_FLAGS.OUTLINE };
  const glyphFields = createInstanceFields(glyph);
  assert.equal(glyphFields.aParams[3] & INSTANCE_FLAGS.OUTLINE, 0, 'GLYPH bit cleared');

  // Shadow bit wins: an outline spec already carrying a shadow encoding
  // keeps the shadow slots and drops the outline bit.
  const shadowed = boxSpec({
    flags: INSTANCE_FLAGS.OUTER_SHADOW,
    outline: { width: 2, offset: 3, color: [0, 1, 0, 1] },
  });
  const shadowFields = createInstanceFields(shadowed);
  assert.equal(shadowFields.aParams[3] & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.equal(shadowFields.aParams[3] & INSTANCE_FLAGS.OUTLINE, 0, 'shadow wins over outline bit');
});

test('M852 expandOutlineSpecs: hostile enumerable getter degrades to identity, never throws', () => {
  const boom = () => { throw new Error('hostile getter'); };
  const spec = boxSpec({ outline: { width: 2, offset: 3, color: [0, 1, 0, 1] } });
  Object.defineProperty(spec, 'customUnrelatedKey', { enumerable: true, configurable: true, get: boom });
  let out;
  assert.doesNotThrow(() => { out = expandOutlineSpecs(spec); });
  assert.equal(out.length, 1, 'hostile spec degrades to the single fill instance');
  assert.equal(out[0], spec, 'identity pass-through');
  const batcher = new RenderBatcher();
  assert.doesNotThrow(() => batcher.push(spec));
  assert.equal(batcher.instanceCount, 1, 'hostile spec pushes one fill instance only');
});

test('M852 writeInstanceWithOutline / RenderBatcher.push / groupInstances emit band before fill', () => {
  const spec = boxSpec({ outline: { width: 2, offset: 3, color: [0, 1, 0, 1] } });

  const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 2);
  const next = writeInstanceWithOutline(target, 0, spec);
  assert.equal(next, 2);
  assert.equal(Math.round(target[OFF_PARAMS + 3]) & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'instance 0 is the outline band');
  closeArray(Array.from(target.subarray(OFF_EXTRA, OFF_EXTRA + 4)), [2, 3, 0, 0], 0, 'band aExtra');
  closeArray(Array.from(target.subarray(OFF_COLOR, OFF_COLOR + 4)), [0, 1, 0, 1], 0, 'band color');
  assert.equal(Math.round(target[INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]) & INSTANCE_FLAGS.OUTLINE, 0, 'instance 1 is the plain fill');

  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(spec);
  assert.equal(batcher.instanceCount, 2);
  assert.equal(fillIndex, 1, 'returned index is the fill (band precedes it)');
  assert.equal(batcher.build().count, 2);

  const grouped = groupInstances([spec]);
  assert.equal(grouped.instanceCount, 2, 'fill + outline band');
  closeArray(Array.from(grouped.instances.subarray(OFF_POS, OFF_POS + 4)), spec.rect, 0, 'band keeps element rect');
  closeArray(Array.from(grouped.instances.subarray(OFF_EXTRA, OFF_EXTRA + 4)), [2, 3, 0, 0], 0, 'band grouped aExtra');

  // The expanding writer used by the renderer is the same combined path.
  const target2 = new Float32Array(INSTANCE_STRIDE_FLOATS * 2);
  assert.equal(writeInstanceWithTextShadow(target2, 0, spec), 2);
});

test('M852 shader: OUTLINE flag/bit9 wiring, vertex expansion, band branch before BOX fill', () => {
  assert.equal(INSTANCE_FLAGS.OUTLINE, 512);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
  assert.equal(EXTRA_SLOTS.outlineWidth, 0);
  assert.equal(EXTRA_SLOTS.outlineOffset, 1);
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int FLAG_OUTLINE = ${INSTANCE_FLAGS.OUTLINE};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('FLAG_OUTLINE'), 'fragment outline branch present');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if ((flags & FLAG_OUTLINE) != 0)'), 'band branch keyed on the flag');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('sdRoundedBox'), 'band uses rounded-box SDF');
  assert.ok(MAIN_VERTEX_SHADER.includes('aExtra.x + aExtra.y'), 'vertex expands quad by width+offset');
  // The band branch must precede the BOX fill branch (pure band instances
  // are BOX kind, so kind dispatch alone would fill them).
  const bandIdx = MAIN_FRAGMENT_SHADER.indexOf('if ((flags & FLAG_OUTLINE) != 0)');
  const boxIdx = MAIN_FRAGMENT_SHADER.indexOf('if (kind == KIND_SOLID || kind == KIND_BOX)');
  assert.ok(bandIdx >= 0 && boxIdx >= 0 && bandIdx < boxIdx, 'OUTLINE branch precedes BOX fill branch');
  // Shadow branches still precede the band (shadow wins at pack time too).
  const shadowIdx = MAIN_FRAGMENT_SHADER.indexOf('if ((flags & FLAG_OUTER_SHADOW) != 0)');
  assert.ok(shadowIdx >= 0 && shadowIdx < bandIdx, 'shadow branch precedes OUTLINE branch');
});

// Mirrors packRenderPlan output for a raw plan item: one packed instance per
// item, verbatim slots, and NO outline expansion (the render-plan hook gap
// shape: render-plan does not yet emit outline items — M850 owns it).
function packItemsLike(items) {
  const buffer = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  items.forEach((item, i) => {
    writeInstance(buffer, i, {
      aPosSize: item.rect,
      aMatLoc1: [1, 0, 0, 1],
      aMatLoc2: [0, 0, 0, 0],
      aRadius: item.radius || [0, 0, 0, 0],
      aColor: item.color || [1, 1, 1, 1],
      aParams: [item.kind, item.texOrAtlasPage || 0, -1, item.flags || 0],
      aExtra: item.extra || [0, 0, 0, 0],
      aBorderColor: [0, 0, 0, 0],
      aClipRect: [0, 0, -1, 0],
      aUVRect: item.uvRect || [0, 0, 1, 1],
    });
  });
  return {
    buffer,
    instanceCount: items.length,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: buffer.byteLength,
    floatLength: buffer.length,
  };
}

test('M852 drawPlan repack: BOX plan item carrying outline emits a band instance before the fill', () => {
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 852,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
    outline: { width: 2, offset: 3, color: [0, 1, 0, 1] },
  };
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.instanceCount, 2, 'one BOX item with an outline yields band + fill');
  assert.equal(stats.drawCalls, 1, 'band and fill merge into one draw');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].instances, 2, 'draw issues 2 instances');
  const bandParams = fetchInstancedAttribute(draws[0], LOC.aParams, 0);
  assert.equal(Math.round(bandParams[3]) & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'first instance is the outline band');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aExtra, 0), [2, 3, 0, 0], 'band aExtra [width, offset, 0, 0]');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aColor, 0), [0, 1, 0, 1], 'band color');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aPosSize, 0), [10, 10, 100, 50], 'band keeps element rect');
  const fillParams = fetchInstancedAttribute(draws[0], LOC.aParams, 1);
  assert.equal(Math.round(fillParams[3]) & INSTANCE_FLAGS.OUTLINE, 0, 'fill carries no OUTLINE bit');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aColor, 1), [1, 0, 0, 1], 'fill color unchanged');
});

test('M852 drawPlan repack: pure role=outline plan item packs as a band (render-plan hook)', () => {
  // This is the documented hook for M850/render-plan: emit either a fill
  // item carrying `outline`, or a pure `role: 'outline'` item whose
  // extra [widthPx, offsetPx] + color + radius are the band paint.
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'outline',
    nodeId: 853,
    rect: [10, 10, 100, 50],
    color: [0, 0, 1, 1],
    radius: [6, 6, 6, 6],
    extra: [2, 3, 0, 0],
    flags: 0,
  };
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.instanceCount, 1, 'pure band item is one instance (no fill to expand)');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  const bandParams = fetchInstancedAttribute(draws[0], LOC.aParams, 0);
  assert.equal(Math.round(bandParams[3]) & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'repacked band carries OUTLINE');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aExtra, 0), [2, 3, 0, 0]);
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aColor, 0), [0, 0, 1, 1]);
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aRadius, 0), [6, 6, 6, 6], 'band radius preserved');
});

test('M852 drawPlan without outline keeps one-to-one packing (no needless repack)', () => {
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 854,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
  };
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();
  assert.equal(stats.instanceCount, 1, 'no outline: packed buffer drawn as-is');
  assert.equal(stats.drawCalls, 1);

  // M1435: a dashed outline now paints and must repack into band + fill
  // (replaces the old declared-but-unpainted one-to-one assertion).
  const dashedItem = { ...item, nodeId: 855, outline: { width: 2, offset: 3, color: [0, 1, 0, 1], style: 'dashed' } };
  const dashedItems = [dashedItem];
  const dashedPacked = packItemsLike(dashedItems);
  const dashedPlan = {
    items: dashedItems,
    count: 1,
    instances: dashedPacked.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl2 = createMockGL2();
  const tex2 = gl2.createTexture();
  const r2 = createWebGL2Renderer({ gl: gl2, width: 800, height: 600, textures: [tex2] });
  r2.beginFrame({ plan: dashedPlan, packed: dashedPacked, viewport: dashedPlan.viewport });
  const stats2 = r2.drawPlan(dashedPlan, dashedPacked, { viewport: dashedPlan.viewport });
  r2.endFrame();
  assert.equal(stats2.instanceCount, 2, 'dashed outline repacks into band + fill');
  const dashedDraws = gl2.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(dashedDraws.length, 1, 'dashed band and fill merge into one draw');
  assert.equal(dashedDraws[0].instances, 2);
  const dashedBandParams = fetchInstancedAttribute(dashedDraws[0], LOC.aParams, 0);
  assert.equal(Math.round(dashedBandParams[3]) & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'first instance is the dashed band');
  assert.deepEqual(fetchInstancedAttribute(dashedDraws[0], LOC.aExtra, 0), [2, 3, 2, 0], 'dashed band aExtra [width, offset, styleCode, 0]');
  assert.deepEqual(fetchInstancedAttribute(dashedDraws[0], LOC.aColor, 0), [0, 1, 0, 1], 'dashed band color');
  const dashedFillParams = fetchInstancedAttribute(dashedDraws[0], LOC.aParams, 1);
  assert.equal(Math.round(dashedFillParams[3]) & INSTANCE_FLAGS.OUTLINE, 0, 'second instance is the plain fill');
});
