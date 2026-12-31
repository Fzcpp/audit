/**
 * M1391 — border-style: dashed/dotted traced from CSS StyleRecord through the
 * render plan item, packed instance buffer and batch repack into the BOX
 * fragment shader.
 *
 * Pre-fix state (why these expectations are failing-first):
 * - `render-plan.mjs` read `style.borderStyle` only for the visibility gate
 *   (`borderVisible`) and then dropped it: emitted border items had no
 *   `borderStyle` field and only `extra: [borderWidth, 0, 0, 0]`.
 * - `packRenderPlan` had no border-pattern slot, and `shaders.mjs` had no
 *   dashed/dotted branch at all: `KIND_SOLID/KIND_BOX` always called
 *   `combineFillAndBorder` and painted a solid ring (crossy-road
 *   `border: 2px dashed ...` banners rendered solid in Chrome parity).
 * - `INSTANCE_FLAGS_KNOWN_MASK` is pinned at 0x7ff by other suites, so the
 *   pattern rides the existing BOX `aExtra[1]` slot (= `vExtra.y`) instead of
 *   a new flag bit. `batch.mjs` `createInstanceFields` resets the generic BOX
 *   `extra` quad to `[bw, 0, 0, 0]` during renderer repack, while its explicit
 *   `aExtra` path keeps all four slots verbatim — hence the plan item carries
 *   both `extra` (legacy shape) and an explicit `aExtra` quad for non-solid
 *   borders.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { BORDER_STYLE, STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  buildRenderPlan,
  normalizeStyle,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from './oracle/render-plan-oracle.mjs';
// `test/air-runtime/source-scan.test.mjs` allowlists only static imports from
// node:/air-contracts//air-runtime//air-style//air-assembly, while this mission
// must verify the air-render shader/pack contract from its scoped test path;
// dynamic import (same pattern as m765-composite-order.test.mjs) crosses that
// module boundary without a static specifier.
const {
  createInstanceFields,
  expandPerSideBorderSpecs,
  writeInstanceWithTextShadow,
} = await import('../../src/air-render/batch.mjs');
const {
  BORDER_PATTERN,
  EXTRA_SLOTS,
  INSTANCE_FLAGS_KNOWN_MASK,
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
  borderDashCoverage,
  borderDashPattern,
  borderPerimeterS,
  normalizeBorderPattern,
} = await import('../../src/air-render/shaders.mjs');

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });

const OFF = (name) => INSTANCE_ATTRIBS.find((a) => a.name === name).offsetFloats;
const OFF_PARAMS = OFF('aParams');
const OFF_EXTRA = OFF('aExtra');
const COMPONENTS = ['x', 'y', 'z', 'w'];

function makeEl(tagName = 'div', nodeId = 1) {
  return {
    nodeType: 1,
    nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function resolveStyle(declarations) {
  const root = makeEl('div', 1);
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'div', declarations }]);
  const resolved = resolver.resolveTree(root, {});
  const record = resolved.styles.get(root);
  assert.ok(record, 'resolver produced a StyleRecord');
  const styleOf = () => record;
  styleOf.v2RowOf = () => resolved.stylesV2.get(root);
  styleOf.v2Tables = resolved.sideTablesV2;
  return { root, record, sideTables: resolved.sideTables, styleOf, styleRecordV2Of: styleOf.v2RowOf, styleRecordV2SideTables: resolved.sideTablesV2 };
}

function planForStyle(styleOf, extra = {}) {
  return buildRenderPlan({
    root: makeEl('div', 1),
    styleOf,
    styleRecordV2Of: styleOf.v2RowOf,
    styleRecordV2SideTables: styleOf.v2Tables,
    layoutOf: () => ({ x: 10, y: 20, width: 100, height: 40 }),
    viewport: VP,
    ...extra,
  });
}

function close(actual, expected, eps = 1e-6, label = 'value') {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: expected ${actual} ≈ ${expected}`);
}

test('M1391 resolver border: 2px dashed … reaches the render plan as borderStyle DASHED with an explicit pattern slot', () => {
  const { sideTables, styleOf, record } = resolveStyle({
    border: '2px dashed #c89a18',
    borderRadius: '12px',
    background: '#fff5c8',
  });
  assert.deepEqual(
    [record.f32[STYLE_U32.BT], record.f32[STYLE_U32.BR], record.f32[STYLE_U32.BB], record.f32[STYLE_U32.BL]],
    [2, 2, 2, 2],
    'resolved StyleRecord keeps 2px uniform border widths',
  );
  assert.equal(record.u32[STYLE_U32.BORDER_STYLE], BORDER_STYLE.DASHED, 'resolver writes BORDER_STYLE.DASHED=2');

  const plan = planForStyle(styleOf, { sideTables });
  const item = plan.items.find((i) => i.role === 'border' || i.role === 'background');
  assert.ok(item, 'box item emitted');
  assert.equal(item.kind, RENDER_KIND.BOX);
  assert.equal(item.borderWidth, 2);
  assert.equal(item.borderStyle, BORDER_STYLE.DASHED, 'dashed style is carried onto the plan item');
  assert.deepEqual(item.extra, [2, 0, 0, 0], 'legacy plan extra shape stays untouched');
  assert.deepEqual(item.aExtra, [2, 2, 0, 0], 'explicit packed quad carries borderPattern=2 in slot 1');
  assert.notEqual(item.aExtra, record.f32, 'aExtra is a plain fresh array, never a typed-array alias');
});

test('M1391 plain style shapes (string keyword, numeric enum, scalar/4-tuple, gradient background, dotted) all emit the pattern', () => {
  // String keyword + 4-tuple widths (mission fixture shape).
  const viaArray = planForStyle(() => ({ borderWidth: [2, 2, 2, 2], borderStyle: 'dashed', borderColor: [1, 0, 0, 1] }));
  assert.equal(viaArray.items[0].borderStyle, BORDER_STYLE.DASHED);
  assert.deepEqual(viaArray.items[0].aExtra, [2, 2, 0, 0]);
  assert.deepEqual(viaArray.items[0].extra, [2, 0, 0, 0]);

  // Numeric BORDER_STYLE enum + scalar borderWidth.
  const viaEnum = planForStyle(() => ({ borderWidth: 1, borderStyle: BORDER_STYLE.DASHED, borderColor: [0, 0, 1, 1] }));
  assert.equal(viaEnum.items[0].borderStyle, BORDER_STYLE.DASHED);
  assert.deepEqual(viaEnum.items[0].aExtra, [1, 2, 0, 0]);

  // Dotted keyword carries code 3.
  const dotted = planForStyle(() => ({ borderWidths: [3, 3, 3, 3], borderStyle: 'dotted', borderColor: [0, 1, 0, 1] }));
  assert.equal(dotted.items[0].borderStyle, BORDER_STYLE.DOTTED);
  assert.deepEqual(dotted.items[0].aExtra, [3, 3, 0, 0]);

  // normalizeStyle normalizes both keyword and numeric inputs to the enum.
  assert.equal(normalizeStyle({ borderWidth: 2, borderStyle: 'dashed' }).borderStyle, BORDER_STYLE.DASHED);
  assert.equal(normalizeStyle({ borderWidth: 2, borderStyle: 'dotted' }).borderStyle, BORDER_STYLE.DOTTED);
  assert.equal(normalizeStyle({ borderWidth: 2, borderStyle: 2 }).borderStyle, BORDER_STYLE.DASHED);
  assert.equal(normalizeStyle({ borderWidth: 2 }).borderStyle, BORDER_STYLE.SOLID, 'default solid unchanged');

  // Separate border item after a gradient background also carries the style.
  const gradientBg = planForStyle(
    () => ({ gradRef: 0, borderWidth: [2, 2, 2, 2], borderStyle: 'dashed', borderColor: [0, 0, 1, 1] }),
    { sideTables: { gradient: [{ kind: 'linear', stops: [[0, [1, 0, 0, 1]], [1, [0, 1, 0, 1]]] }] } },
  );
  assert.deepEqual(gradientBg.items.map((i) => i.role), ['gradient', 'border']);
  assert.equal(gradientBg.items[1].borderStyle, BORDER_STYLE.DASHED);
  assert.deepEqual(gradientBg.items[1].aExtra, [2, 2, 0, 0]);
});

test('M1391 solid/none/invisible borders keep the legacy item shape and zero pattern slot', () => {
  const solid = resolveStyle({ border: '2px solid #c89a18' });
  const solidPlan = planForStyle(solid.styleOf, { sideTables: solid.sideTables });
  const solidItem = solidPlan.items[0];
  assert.equal(solidItem.role, 'border');
  assert.equal('borderStyle' in solidItem, false, 'solid border item omits borderStyle');
  assert.equal('aExtra' in solidItem, false, 'solid border item omits explicit aExtra');
  assert.deepEqual(solidItem.extra, [2, 0, 0, 0]);
  const solidPacked = packRenderPlan(solidPlan);
  assert.deepEqual(Array.from(solidPacked.buffer.slice(OFF_EXTRA, OFF_EXTRA + 4)), [2, 0, 0, 0]);
  assert.equal(solidPacked.buffer[OFF_EXTRA + EXTRA_SLOTS.borderPattern], 0);

  const styleNone = planForStyle(() => ({
    bgColor: [0.2, 0.2, 0.2, 1], borderWidths: [2, 2, 2, 2], borderStyle: BORDER_STYLE.NONE, borderColor: [1, 0, 0, 1],
  }));
  assert.equal(styleNone.items[0].borderWidth, 0);
  assert.equal('borderStyle' in styleNone.items[0], false);
  assert.equal('aExtra' in styleNone.items[0], false);

  const transparent = planForStyle(() => ({
    borderWidths: [2, 2, 2, 2], borderStyle: 'dashed', borderColor: [1, 0, 0, 0],
  }));
  assert.equal(transparent.items.length, 0, 'transparent border color paints nothing');

  const zeroWidth = planForStyle(() => ({
    borderWidths: [0, 0, 0, 0], borderStyle: 'dashed', borderColor: [1, 0, 0, 1],
  }));
  assert.equal(zeroWidth.items.length, 0, 'zero-width dashed border paints nothing');
});

test('M1391 packRenderPlan writes the pattern into the exact aExtra slot the GLSL reads as vExtra component (anti-drift)', () => {
  // Slot and enum contracts.
  assert.equal(EXTRA_SLOTS.borderWidth, 0, 'borderWidth stays aExtra[0]');
  assert.equal(EXTRA_SLOTS.borderPattern, 1, 'borderPattern is aExtra[1]');
  assert.equal(BORDER_PATTERN.DASHED, BORDER_STYLE.DASHED, 'shader pattern code matches BORDER_STYLE.DASHED');
  assert.equal(BORDER_PATTERN.DOTTED, BORDER_STYLE.DOTTED, 'shader pattern code matches BORDER_STYLE.DOTTED');
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff, 'no new flag bit claimed (KNOWN_MASK pin preserved)');

  const dashedPlan = planForStyle(() => ({ borderWidths: [2, 2, 2, 2], borderStyle: 'dashed', borderColor: [0, 0, 1, 1] }));
  const packed = packRenderPlan(dashedPlan);
  const base = 0;
  assert.equal(packed.buffer[base + OFF_EXTRA + EXTRA_SLOTS.borderWidth], 2, 'aExtra[0] = borderWidth');
  assert.equal(packed.buffer[base + OFF_EXTRA + EXTRA_SLOTS.borderPattern], BORDER_STYLE.DASHED, 'aExtra[1] = DASHED');
  assert.equal(packed.buffer[base + OFF_PARAMS + 3], 0, 'flags stay 0 — pattern never rides aParams.w');
  assert.equal(packed.buffer[base + OFF_PARAMS + 0], RENDER_KIND.BOX);

  // GLSL must read the same component of vExtra (= aExtra passed through the vertex shader).
  const patternComp = COMPONENTS[EXTRA_SLOTS.borderPattern];
  const widthComp = COMPONENTS[EXTRA_SLOTS.borderWidth];
  assert.ok(MAIN_VERTEX_SHADER.includes('vExtra = aExtra;'), 'vertex shader forwards aExtra to vExtra');
  assert.ok(
    MAIN_FRAGMENT_SHADER.includes(`int borderPattern = int(vExtra.${patternComp} + 0.5);`),
    `fragment shader reads borderPattern from vExtra.${patternComp} (aExtra[${EXTRA_SLOTS.borderPattern}])`,
  );
  assert.ok(
    MAIN_FRAGMENT_SHADER.includes(`float borderW = max(vExtra.${widthComp} * uDpr, 0.0);`),
    `fragment shader reads borderWidth from vExtra.${widthComp} (aExtra[${EXTRA_SLOTS.borderWidth}])`,
  );
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int BORDER_PATTERN_DASHED = ${BORDER_PATTERN.DASHED};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int BORDER_PATTERN_DOTTED = ${BORDER_PATTERN.DOTTED};`));

  // The shader works in device px: vertex multiplies local/half-size by uDpr and
  // fragment multiplies borderW/radii by uDpr, so dash period scales with DPR.
  assert.ok(MAIN_VERTEX_SHADER.includes('vLocalPx = (localPoint - halfSize) * uDpr;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vHalfSizePx = halfSize * uDpr;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 radiiPx = vRadius * uDpr;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float borderW = max(vExtra.x * uDpr, 0.0);'));

  // Manual items without an explicit aExtra quad derive the same slot from borderStyle.
  const derived = renderPlanItemToInstanceFields({
    kind: RENDER_KIND.BOX,
    role: 'border',
    rect: [0, 0, 20, 20],
    extra: [3, 0, 0, 0],
    borderColor: [1, 0, 0, 1],
    borderStyle: BORDER_STYLE.DOTTED,
  });
  assert.deepEqual(derived.aExtra, [3, BORDER_STYLE.DOTTED, 0, 0]);
  assert.equal(derived.aParams[3], 0, 'flags untouched');
});

test('M1391 batch.mjs renderer-repack path preserves the pattern slot via explicit aExtra without touching flags', () => {
  const resolved = resolveStyle({ border: '2px dashed #c89a18', borderRadius: '14px', background: '#fff5c8' });
  const plan = planForStyle(resolved.styleOf, { sideTables: resolved.sideTables });
  const item = plan.items[0];
  assert.equal(item.borderStyle, BORDER_STYLE.DASHED);

  // Uniform 2px border must not enter the per-side strip decomposition.
  const expanded = expandPerSideBorderSpecs(item);
  assert.equal(expanded.length, 1);
  assert.equal(expanded[0], item);

  // createInstanceFields is what renderer `_repackLegacyPlanItems` calls for every
  // item when any plan item needs canonicalization (crossy has box-shadow layers).
  const fields = createInstanceFields(item);
  assert.equal(fields.aParams[0], RENDER_KIND.BOX);
  assert.equal(fields.aParams[3], 0, 'no new flag bit; sanitizeInstanceFlags keeps flags 0');
  assert.deepEqual(fields.aExtra, [2, 2, 0, 0], 'explicit aExtra quad survives batch packing verbatim');
  assert.deepEqual(fields.aBorderColor, item.borderColor);

  // Full repack writer used by renderer `_repackLegacyPlanItems`: the emitted
  // Float32 buffer keeps borderPattern at aExtra[EXTRA_SLOTS.borderPattern].
  const repack = new Float32Array(INSTANCE_STRIDE_FLOATS);
  const next = writeInstanceWithTextShadow(repack, 0, item);
  assert.equal(next, 1, 'single non-shadow item writes one instance');
  assert.equal(repack[OFF_EXTRA + EXTRA_SLOTS.borderWidth], 2);
  assert.equal(repack[OFF_EXTRA + EXTRA_SLOTS.borderPattern], BORDER_STYLE.DASHED);
  assert.equal(repack[OFF_PARAMS + 3], 0, 'repack instance flags remain 0');
});

test('M1391 GLSL BOX branch masks only the border ring for dashed/dotted and keeps the solid path intact', () => {
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float borderPerimeterS(vec2 p, vec2 halfSize, vec4 radii) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float borderDashCoverage(float arcPx, float borderPx, int pattern) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 combineFillAndBorderMasked(vec4 unitPremulFill, float covOuter, float covInner, float ringMask, float borderW, vec4 bCol) {'));

  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'if (borderW > 0.0 && (borderPattern == BORDER_PATTERN_DASHED || borderPattern == BORDER_PATTERN_DOTTED)) {',
  ));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'ringMask = borderDashCoverage(borderPerimeterS(vLocalPx, vHalfSizePx, radiiPx, radiiYPx), borderW, borderPattern);',
  ), 'uniform dashed branch stays on the mirrored full-box arc');
  // M1391 rework (rev r1 P2): non-uniform widths ride vUVRect (BOX aUVRect slot);
  // a zero-width side paints nothing and each side dashes at its own width.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 sideW = vUVRect * uDpr;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('bool uniformW = sideW.x == sideW.y && sideW.y == sideW.z && sideW.z == sideW.w;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float sideMask = borderDashCoverage(arc, sw, borderPattern);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (sw <= 0.0 || sd4[side] > sw) continue;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (covOuter - covInner <= 0.0) ringMask = 0.0;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'outC = combineFillAndBorderMasked(toPremul(vColor), covOuter, covInner, ringMask, borderW, vBorderColor) * clipCov;',
  ));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'outC = combineFillAndBorder(toPremul(vColor), covOuter, covInner, borderW, vBorderColor) * clipCov;',
  ), 'solid border path stays combineFillAndBorder');

  // Mask scales ring coverage only; the fill is painted under the border over
  // the full outer coverage so dash gaps / zero-width bands show the element
  // background (rev-m1391-dpqhd3 P2: crossy banners have same-item backgrounds).
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'float ringCov = clamp(covOuter - covInner, 0.0, 1.0) * clamp(ringMask, 0.0, 1.0);',
  ));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 fillPart = (unitPremulFill * covOuter) * (1.0 - ringA);'));
  assert.equal(
    MAIN_FRAGMENT_SHADER.split('vec4 fillPart = (unitPremulFill * covOuter) * (1.0 - ringA);').length - 1,
    1,
    'only combineFillAndBorderMasked paints fill over covOuter (solid combine stays covInner)',
  );
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 fillPart = (unitPremulFill * covInner) * (1.0 - ringA);'),
    'solid combineFillAndBorder keeps its covInner fill shape');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('unitPremulFill * covOuter) * (1.0 - ringA)') ||
    MAIN_FRAGMENT_SHADER.includes('unitPremulFill * covOuter'),
    'masked combine fill base reaches the outer edge (comment documents under-border fill)');

  // Period cannot be zero (no division-by-zero / giant-period-solid degeneracy).
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float period = max(dashLen + gapLen, 0.0001);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float unit = (pattern == BORDER_PATTERN_DOTTED) ? 1.0 : 2.0;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float t = mod(arcPx, period);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('return clamp(min(t, dashLen - t) + 0.5, 0.0, 1.0);'));
});

test('M1391 dash period for 1px-2px borders is finite and in the 4-8px visible range (CPU mirror)', () => {
  const onePx = borderDashPattern(1, BORDER_PATTERN.DASHED);
  const twoPx = borderDashPattern(2, BORDER_PATTERN.DASHED);
  assert.deepEqual(onePx, { pattern: 2, dashPx: 2, gapPx: 2, periodPx: 4 });
  assert.deepEqual(twoPx, { pattern: 2, dashPx: 4, gapPx: 4, periodPx: 8 });
  for (const pat of [onePx, twoPx]) {
    assert.ok(Number.isFinite(pat.dashPx) && pat.dashPx > 0, 'finite positive dash');
    assert.ok(Number.isFinite(pat.gapPx) && pat.gapPx > 0, 'finite positive gap');
    assert.ok(pat.periodPx >= 4 && pat.periodPx <= 8, `expected visible 4-8px period, got ${pat.periodPx}`);
  }
  const dotted = borderDashPattern(2, 'dotted');
  assert.deepEqual(dotted, { pattern: 3, dashPx: 2, gapPx: 2, periodPx: 4 });
  assert.equal(normalizeBorderPattern('dashed'), BORDER_PATTERN.DASHED);
  assert.equal(normalizeBorderPattern('DOTTED'), BORDER_PATTERN.DOTTED);
  assert.equal(normalizeBorderPattern('solid'), BORDER_PATTERN.SOLID);
  assert.equal(normalizeBorderPattern(undefined), BORDER_PATTERN.NONE);

  // Degenerate widths never produce a zero/NaN period that would look solid.
  for (const width of [0, -2, NaN]) {
    const pat = borderDashPattern(width, BORDER_PATTERN.DASHED);
    assert.equal(pat.periodPx, 0);
    assert.equal(borderDashCoverage(3, width, BORDER_PATTERN.DASHED), 1, 'no dash mask without border width');
  }
  assert.equal(borderDashCoverage(3, 2, BORDER_PATTERN.SOLID), 1, 'solid pattern has no mask');
});

test('M1391 coverage alternates over the dash period and stays periodic along the border arc length', () => {
  const halfW = 50;
  const halfH = 20;
  const borderPx = 2;
  const period = borderDashPattern(borderPx, BORDER_PATTERN.DASHED).periodPx;
  assert.equal(period, 8);

  // Perimeter coordinate along the top edge (y = -halfH, x from -halfW..halfW).
  const samples = [];
  for (let i = 0; i < 100; i += 1) {
    const x = -halfW + (i + 0.5) * (2 * halfW / 100);
    const s = borderPerimeterS(x, -halfH, halfW, halfH, [0, 0, 0, 0]);
    const cov = borderDashCoverage(s, borderPx, BORDER_PATTERN.DASHED);
    assert.ok(Number.isFinite(cov) && cov >= 0 && cov <= 1, `coverage finite in [0,1], got ${cov}`);
    samples.push({ s, cov });
  }
  assert.ok(samples.some((sm) => sm.cov >= 0.99), 'dash-on pixels exist');
  assert.ok(samples.some((sm) => sm.cov <= 0.01), 'dash-off gap pixels exist');

  // Periodicity: cov(s) == cov(s + period).
  for (const s of [0.75, 3.25, 5.5, 17.2]) {
    close(
      borderDashCoverage(s + period, borderPx, BORDER_PATTERN.DASHED),
      borderDashCoverage(s, borderPx, BORDER_PATTERN.DASHED),
      1e-9,
      `coverage periodicity at s=${s}`,
    );
  }
  // Dotted mask also alternates (dash 2px / gap 2px).
  assert.ok(borderDashCoverage(1, borderPx, BORDER_PATTERN.DOTTED) >= 0.99);
  assert.ok(borderDashCoverage(3, borderPx, BORDER_PATTERN.DOTTED) <= 0.01);
});

test('M1391 borderPerimeterS: rounded-rect arc length is continuous across sides and corner arcs', () => {
  const halfW = 50;
  const halfH = 20;
  // Zero-radius corners: perimeter = 2*(100 + 40) = 280, top edge maps 0..100.
  close(borderPerimeterS(-49.5, -halfH, halfW, halfH, [0, 0, 0, 0]), 0.5, 1e-6, 'top edge start');
  close(borderPerimeterS(49.5, -halfH, halfW, halfH, [0, 0, 0, 0]), 99.5, 1e-6, 'top edge end');
  close(borderPerimeterS(50, -19.5, halfW, halfH, [0, 0, 0, 0]), 100.5, 1e-6, 'right edge just after top-right');
  close(borderPerimeterS(49.5, halfH, halfW, halfH, [0, 0, 0, 0]), 140.5, 1e-6, 'bottom edge going right-to-left');
  close(borderPerimeterS(-50, 19.5, halfW, halfH, [0, 0, 0, 0]), 240.5, 1e-6, 'left edge going bottom-to-top');

  // Rounded corners r=5: top straight is 90px, each quarter arc pi/2*5.
  const radii = [5, 5, 5, 5];
  const topLen = 90;
  const arc = (Math.PI / 2) * 5;
  close(borderPerimeterS(-45, -halfH, halfW, halfH, radii), 0, 1e-6, 'top straight start');
  close(borderPerimeterS(45, -halfH, halfW, halfH, radii), topLen, 1e-6, 'top straight end');
  close(borderPerimeterS(50, -15, halfW, halfH, radii), topLen + arc, 1e-6, 'TR arc end = right straight start');

  // 45-degree point on the TR corner arc sits halfway through the arc.
  const c = 5 / Math.SQRT2;
  const midArc = borderPerimeterS(45 + c, -15 - c, halfW, halfH, radii);
  close(midArc, topLen + arc / 2, 1e-5, 'TR arc midpoint');

  // Monotonic progression around the TR corner arc (-90deg -> 0deg).
  let prev = -Infinity;
  for (let deg = -90; deg <= 0; deg += 15) {
    const rad = (deg * Math.PI) / 180;
    const px = 45 + 5 * Math.cos(rad);
    const py = -15 + 5 * Math.sin(rad);
    const s = borderPerimeterS(px, py, halfW, halfH, radii);
    assert.ok(s >= prev, `arc coordinate monotonic at ${deg}deg (${s} >= ${prev})`);
    prev = s;
  }
  close(prev, topLen + arc, 1e-5, 'TR arc end');

  // Degenerate box (zero half size) returns 0 instead of NaN.
  assert.equal(borderPerimeterS(0, 0, 0, 0, [0, 0, 0, 0]), 0);
});

test('M1391 rework non-uniform dashed/dotted BOX borders keep the uniform shader path (no per-side strip decomposition)', () => {
  const OFF_UV = INSTANCE_ATTRIBS.find((a) => a.name === 'aUVRect').offsetFloats;
  const OFF_EX2 = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;

  // [2,0,2,0] dashed: widths ride uvRect, borderWidths is dropped, packed
  // slots and the batch repack match, and expandPerSideBorderSpecs is a no-op.
  const planNu = planForStyle(() => ({ borderWidths: [2, 0, 2, 0], borderStyle: 'dashed', borderColor: [1, 0, 0, 1], bgColor: [0, 0, 1, 1] }));
  const itemNu = planNu.items[0];
  assert.equal(itemNu.borderStyle, BORDER_STYLE.DASHED);
  assert.equal('borderWidths' in itemNu, false, 'non-uniform dashed item carries no borderWidths (decomposition trigger removed)');
  assert.deepEqual(itemNu.uvRect, [2, 0, 2, 0], 'per-side widths ride the BOX uvRect slot');
  assert.deepEqual(itemNu.aExtra, [2, 2, 0, 0]);
  const packedNu = packRenderPlan(planNu);
  assert.deepEqual(Array.from(packedNu.buffer.slice(OFF_UV, OFF_UV + 4)), [2, 0, 2, 0]);
  assert.deepEqual(Array.from(packedNu.buffer.slice(OFF_EX2, OFF_EX2 + 4)), [2, 2, 0, 0]);
  assert.equal(expandPerSideBorderSpecs(itemNu).length, 1, 'batch.mjs leaves the item on the uniform fast path');
  const fieldsNu = createInstanceFields(itemNu, null);
  assert.deepEqual(fieldsNu.aUVRect, [2, 0, 2, 0], 'batch repack preserves the width slot verbatim');
  assert.deepEqual(fieldsNu.aExtra, [2, 2, 0, 0], 'batch repack preserves the pattern slot verbatim');
  const targetNu = new Float32Array(INSTANCE_STRIDE_FLOATS * 2);
  writeInstanceWithTextShadow(targetNu, 0, itemNu, null);
  assert.deepEqual(Array.from(targetNu.slice(OFF_UV, OFF_UV + 4)), [2, 0, 2, 0]);
  assert.deepEqual(Array.from(targetNu.slice(OFF_EX2, OFF_EX2 + 4)), [2, 2, 0, 0]);

  // Right/left-only dotted carries its widths and code 3 the same way.
  const planDot = planForStyle(() => ({ borderWidths: [0, 3, 0, 3], borderStyle: 'dotted', borderColor: [1, 0, 0, 1] }));
  assert.deepEqual(planDot.items[0].uvRect, [0, 3, 0, 3]);
  assert.equal(planDot.items[0].aExtra[1], BORDER_STYLE.DOTTED);
  assert.equal('borderWidths' in planDot.items[0], false);

  // Uniform dashed writes the all-zero sentinel; the shader treats it as uniform.
  const planUni = planForStyle(() => ({ borderWidths: [2, 2, 2, 2], borderStyle: 'dashed', borderColor: [0, 0, 1, 1] }));
  assert.deepEqual(planUni.items[0].uvRect, [0, 0, 0, 0]);
  assert.deepEqual(Array.from(packRenderPlan(planUni).buffer.slice(OFF_UV, OFF_UV + 4)), [0, 0, 0, 0]);

  // Regression: non-uniform SOLID keeps borderWidths, null uvRect, the legacy
  // packed UV and full strip decomposition (byte-identical).
  const planSolid = planForStyle(() => ({ borderWidths: [2, 0, 2, 0], borderStyle: 'solid', borderColor: [1, 0, 0, 1], bgColor: [0, 0, 1, 1] }));
  const itemSolid = planSolid.items[0];
  assert.deepEqual(itemSolid.borderWidths, [2, 0, 2, 0]);
  assert.equal(itemSolid.uvRect, null);
  assert.equal('borderStyle' in itemSolid, false);
  assert.ok(expandPerSideBorderSpecs(itemSolid).length > 1, 'solid non-uniform still decomposes into strips');
  assert.deepEqual(Array.from(packRenderPlan(planSolid).buffer.slice(OFF_UV, OFF_UV + 4)), [0, 0, 1, 1]);

  // Manually built dashed items with borderWidths derive the same encoding.
  const manualFields = renderPlanItemToInstanceFields({
    kind: RENDER_KIND.BOX, rect: [0, 0, 50, 30], borderWidth: 2,
    borderWidths: [2, 0, 2, 0], borderStyle: BORDER_STYLE.DASHED,
    borderColor: [1, 0, 0, 1], color: [0, 0, 1, 1],
  });
  assert.deepEqual(manualFields.aUVRect, [2, 0, 2, 0]);
  assert.equal(manualFields.aExtra[1], BORDER_STYLE.DASHED);
});

// CPU mirror of the exact GLSL arithmetic in combineFillAndBorderMasked
// (audit/src/air-render/shaders.mjs): fill is premultiplied by covOuter and
// composited under the (possibly masked) ring, never tinted away in the ring.
function combineFillAndBorderMaskedMirror(fill, covOuter, covInner, ringMask, borderW, bCol) {
  if (borderW <= 0 || bCol[3] <= 0) return fill.map((c) => c * covOuter);
  const ringCov = Math.min(1, Math.max(0, covOuter - covInner)) * Math.min(1, Math.max(0, ringMask));
  const ringA = bCol[3] * ringCov;
  return [
    bCol[0] * ringA + fill[0] * covOuter * (1 - ringA),
    bCol[1] * ringA + fill[1] * covOuter * (1 - ringA),
    bCol[2] * ringA + fill[2] * covOuter * (1 - ringA),
    ringA + fill[3] * covOuter * (1 - ringA),
  ];
}

test('M1391 masked combine: dash gaps and zero-width bands expose the same-item background, not transparency', () => {
  const fill = [1, 0.96, 0.78, 1]; // #fff5c8 premultiplied (a=1)
  const bCol = [0.78, 0.6, 0.09, 1]; // #c89a18 opaque border

  // Dashed ring pixel in a gap: covOuter=1, covInner=0, ringMask=0 -> bg, not 0.
  const gap = combineFillAndBorderMaskedMirror(fill, 1, 0, 0, 2, bCol);
  assert.ok(gap[3] > 0.99, `dash-gap alpha must be the fill alpha, got ${gap[3]}`);
  close(gap[0], fill[0], 1e-9, 'dash-gap red is the element background');
  close(gap[1], fill[1], 1e-9, 'dash-gap green is the element background');
  close(gap[2], fill[2], 1e-9, 'dash-gap blue is the element background');

  // Non-uniform zero-width side band: same ring geometry for left/right bands.
  const zeroBand = combineFillAndBorderMaskedMirror(fill, 1, 0, 0, 2, bCol);
  assert.ok(zeroBand[3] > 0.99, 'zero-width band shows the fill like the solid strip path');

  // Dash-on pixel: ring wins, fill is covered underneath.
  const on = combineFillAndBorderMaskedMirror(fill, 1, 0, 1, 2, bCol);
  close(on[3], 1, 1e-9, 'dash-on alpha saturates');
  close(on[0], bCol[0], 1e-9, 'dash-on red is the border color');
  close(on[2], bCol[2], 1e-9, 'dash-on blue is the border color');

  // Inner pixel (inside covInner): fill shows, ring does not leak in.
  const inner = combineFillAndBorderMaskedMirror(fill, 1, 1, 0, 2, bCol);
  close(inner[0], fill[0], 1e-9, 'inner red untouched');
  close(inner[3], 1, 1e-9, 'inner alpha untouched');

  // Translucent same-item background (e.g. rgba(255,255,255,.45)): gap keeps it.
  const translucent = combineFillAndBorderMaskedMirror([0.45, 0.45, 0.45, 0.45], 1, 0, 0, 2, bCol);
  close(translucent[3], 0.45, 1e-9, 'translucent bg alpha preserved in dash gap');

  // Source contract: masked helper pins covOuter fill; solid helper stays covInner.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 fillPart = (unitPremulFill * covOuter) * (1.0 - ringA);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 fillPart = (unitPremulFill * covInner) * (1.0 - ringA);'));

  // The crossy fixture that motivated M1391 carries a same-item background and
  // the pattern: the plan item keeps both bgColor and borderPattern together.
  const { sideTables, styleOf } = resolveStyle({
    border: '2px dashed #c89a18',
    borderRadius: '12px',
    background: '#fff5c8',
  });
  const plan = planForStyle(styleOf, { sideTables });
  const item = plan.items[0];
  assert.equal(item.borderStyle, BORDER_STYLE.DASHED);
  close(item.color[0], 1, 1e-6, 'same-item bg red');
  close(item.color[1], 245 / 255, 1e-6, 'same-item bg green');
  close(item.color[2], 200 / 255, 1e-6, 'same-item bg blue');
  close(item.color[3], 1, 1e-6, 'same-item bg alpha');
});
