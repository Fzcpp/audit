// M1456 (bggeomcanon): background-geometry size/position/conic-center
// convergence onto the canonical Rust value kernel parsers
// (value-core-adapter over crates/audit-core/dist/audit_core.wasm).
//
// - CSS Backgrounds 3 spec golden fixtures with explicit expected x/y/size
//   numbers: `right 10px bottom 20px`, calc() positions, cover/contain on
//   non-square image & box aspect ratios, repeat spacing (repeat / space /
//   round / offset origin), multi-layer comma splitting and list cycling.
// - >= 150-case parity corpus: background-geometry entry parsers
//   (`parseBackgroundPositionEntry`, `parseBackgroundSizeEntry`,
//   `parsePositionToken`) and the resolved positions/sizes
//   (`resolveBackgroundPositionPx`, `resolveBackgroundSizePx`) agree with
//   the kernel adapter `parseBackgroundPosition` / `parseBackgroundSize` /
//   `resolveLength` within 1e-4 px; conic center tokens and stops agree with
//   the kernel `parseBackgroundImageLayers`.
// - Null/undefined/non-string CSS text inputs follow the grammar/type
//   contract; host callback/getter exceptions fail closed (ADR-037).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  applyBackgroundGeometryToPlan,
  conicParamsForLayers,
  conicParamsFromBackgroundImage,
  conicProceduralParams,
  parseBackgroundPositionEntry,
  parseBackgroundRepeatEntry,
  parseBackgroundSizeEntry,
  parsePositionToken,
  resolveBackgroundGeometry,
  resolveBackgroundPositionPx,
  resolveBackgroundSizePx,
  resolveLayerImageGeometry,
  resolveLayerTileRects,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  splitTopLevel,
  splitValueTokens,
} from '../../src/air-style/value-tokenize.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const parseBackgroundImageLayers = (text, options) => adapter.parseBackgroundImageLayers(text, options);
const parseBackgroundPosition = (text, options) => adapter.parseBackgroundPosition(text, options);
const parseBackgroundSize = (text, options) => adapter.parseBackgroundSize(text, options);
const parseLength = (text, options) => adapter.parseLength(text, options);
const resolveLength = (len, options) => (len === null || len === undefined ? null : adapter.resolveLength(len, options));
const resolveVars = (text, vars, options) => adapter.resolveVars(text, vars, options);

let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const EPS = 1e-4;
const VIEWPORT = { width: 800, height: 600 };
const CTX = { fontSize: 20, rootFontSize: 16, viewport: VIEWPORT };
const CTX_CONIC = { fontSize: 16, rootFontSize: 16, viewport: { width: 0, height: 0 } };
const AREA = { w: 400, h: 200 };
const IMAGE = { w: 100, h: 40 };
const FALLBACK_POSITION = {
  x: { type: 'length', length: { value: 0, unit: '%' } },
  y: { type: 'length', length: { value: 0, unit: '%' } },
};
const FALLBACK_SIZE = { kind: 'length', width: null, height: null };

function assertClose(actual, expected, label, eps = EPS) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite actual, got ${actual}`);
  assert.ok(Number.isFinite(expected), `${label}: expected finite reference, got ${expected}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: |${actual} - ${expected}| > ${eps}`);
}

function assertPointClose(actual, expected, label, eps = EPS) {
  assertClose(actual.x, expected.x, `${label}.x`, eps);
  assertClose(actual.y, expected.y, `${label}.y`, eps);
}

function assertSizeClose(actual, expected, label, eps = EPS) {
  assertClose(actual.w, expected.w, `${label}.w`, eps);
  assertClose(actual.h, expected.h, `${label}.h`, eps);
}

// ---------------------------------------------------------------------------
// Independent canonical reference oracles (derive expected px from the
// kernel canonical parser text + kernel resolveLength only)
// ---------------------------------------------------------------------------

const POSITION_KEYWORDS = new Set(['left', 'right', 'top', 'bottom', 'center']);

function parsePositionLengthToken(token) {
  const len = parseLength(token);
  return len && len.unit !== 'auto' && len.unit !== 'none' ? len : null;
}

function referenceAxisPx(itemTokens, axisSize, imageSize, ctx) {
  const span = axisSize - imageSize;
  const resolveLen = (len) => resolveLength(len, {
    parentFontSize: ctx.fontSize,
    rootFontSize: ctx.rootFontSize,
    viewport: ctx.viewport,
    percentBase: span,
  });
  const first = itemTokens[0].toLowerCase();
  if (POSITION_KEYWORDS.has(first)) {
    if (itemTokens.length === 2) {
      const off = resolveLen(parseLength(itemTokens[1]));
      return first === 'left' || first === 'top' ? off : span - off;
    }
    if (first === 'left' || first === 'top') return 0;
    if (first === 'right' || first === 'bottom') return span;
    return span / 2;
  }
  return resolveLen(parseLength(itemTokens[0]));
}

function referencePositionPx(canonical, area, image, ctx = CTX) {
  const tokens = splitValueTokens(canonical);
  let xTokens;
  let yTokens;
  if (tokens.length === 2) {
    xTokens = [tokens[0]];
    yTokens = [tokens[1]];
  } else {
    const items = [];
    let i = 0;
    while (i < tokens.length) {
      const low = tokens[i].toLowerCase();
      if (i + 1 < tokens.length && POSITION_KEYWORDS.has(low)
        && low !== 'center' && parsePositionLengthToken(tokens[i + 1])) {
        items.push([tokens[i], tokens[i + 1]]);
        i += 2;
      } else {
        items.push([tokens[i]]);
        i += 1;
      }
    }
    xTokens = items[0];
    yTokens = items[1];
  }
  return {
    x: referenceAxisPx(xTokens, area.w, image.w, ctx),
    y: referenceAxisPx(yTokens, area.h, image.h, ctx),
  };
}

function referenceSizePx(canonical, area, natural, ctx = CTX) {
  const natW = natural && Number.isFinite(natural.width) && natural.width > 0 ? natural.width : null;
  const natH = natural && Number.isFinite(natural.height) && natural.height > 0 ? natural.height : null;
  const hasRatio = natW !== null && natH !== null;
  const tokens = splitValueTokens(canonical);
  const single = tokens.length === 1 ? tokens[0].toLowerCase() : null;
  if (single === 'cover' || single === 'contain') {
    if (!hasRatio || !(area.w > 0) || !(area.h > 0)) return { w: area.w, h: area.h };
    const scale = single === 'cover'
      ? Math.max(area.w / natW, area.h / natH)
      : Math.min(area.w / natW, area.h / natH);
    return { w: natW * scale, h: natH * scale };
  }
  const axisPx = (token, axisSize) => {
    if (token.toLowerCase() === 'auto') return null;
    const len = parseLength(token);
    const px = resolveLength(len, {
      parentFontSize: ctx.fontSize,
      rootFontSize: ctx.rootFontSize,
      viewport: ctx.viewport,
      percentBase: axisSize,
    });
    return typeof px === 'number' && Number.isFinite(px) ? px : null;
  };
  let w = axisPx(tokens[0], area.w);
  let h = tokens.length === 2 ? axisPx(tokens[1], area.h) : null;
  if (w !== null && w < 0) w = null;
  if (h !== null && h < 0) h = null;
  if (w === null && h === null) {
    return { w: natW !== null ? natW : area.w, h: natH !== null ? natH : area.h };
  }
  if (w === null) w = hasRatio && h > 0 ? (h * natW) / natH : (natW !== null ? natW : area.w);
  if (h === null) h = hasRatio && w > 0 ? (w * natH) / natW : (natH !== null ? natH : area.h);
  return { w, h };
}

function sizeEntryMatchesCanonical(entry, canonical) {
  if (canonical === 'cover' || canonical === 'contain') {
    assert.deepEqual(entry, { kind: canonical });
    return;
  }
  assert.equal(entry.kind, 'length');
  const tokens = splitValueTokens(canonical);
  const axisLen = (token) => (token.toLowerCase() === 'auto' ? null : parseLength(token));
  assert.deepEqual(entry.width, axisLen(tokens[0]));
  assert.deepEqual(entry.height, tokens.length === 2 ? axisLen(tokens[1]) : null);
}

function referenceFixupOffsets(positions) {
  const out = positions.slice();
  const n = out.length;
  if (n === 0) return out;
  if (n >= 2) {
    if (out[0] === null) out[0] = 0;
    if (out[n - 1] === null) out[n - 1] = 1;
  } else if (out[0] === null) {
    out[0] = 0;
  }
  let i = 0;
  while (i < n) {
    if (out[i] !== null) { i += 1; continue; }
    let end = i;
    while (end < n && out[end] === null) end += 1;
    const before = i > 0 && typeof out[i - 1] === 'number' ? out[i - 1] : null;
    const after = end < n && typeof out[end] === 'number' ? out[end] : null;
    for (let k = i; k < end; k += 1) {
      if (before !== null && after !== null) {
        out[k] = before + ((after - before) * (k - i + 1)) / (end - i + 1);
      } else if (before !== null) {
        out[k] = before;
      } else if (after !== null) {
        out[k] = after;
      } else {
        out[k] = 0;
      }
    }
    i = end;
  }
  let prev = null;
  for (let k = 0; k < n; k += 1) {
    if (typeof out[k] === 'number') {
      if (prev !== null && out[k] < prev) out[k] = prev;
      prev = out[k];
    }
  }
  return out;
}

// The kernel `resolveVars` takes a Map / plain object / [k, v] entries (no
// callback lookups). Materialize a lookup function's referenced `--name`
// custom properties from the text so a function carrier still works here.
function testLookup(vars, text) {
  if (vars instanceof Map || (vars && typeof vars === 'object' && typeof vars !== 'function')) {
    return vars;
  }
  const out = new Map();
  if (typeof vars === 'function' && typeof text === 'string') {
    const names = new Set(text.match(/--[\w-]+/g) || []);
    for (const name of names) {
      const value = vars(name);
      if (value !== undefined) out.set(name, value);
    }
  }
  return out;
}

// Turn a procedural conic record into the packed M900 item extra via the
// real draw-boundary conversion path; returns [fromAngleDeg, cx, cy, bw].
function conicItemExtra(procedural, boxW = 100, boxH = 50) {
  const plan = {
    items: [{
      kind: RENDER_KIND.LINEAR_GRAD,
      role: 'gradient',
      nodeId: 1,
      rect: [0, 0, boxW, boxH],
      texOrAtlasPage: 0,
      gradient: {
        kind: 'linear',
        stops: [
          { offset: 0, color: [1, 0, 0, 1] },
          { offset: 1, color: [0, 0, 1, 1] },
        ],
      },
    }],
    boxes: [],
    images: [],
    textRuns: [],
    backgroundLayers: [{
      nodeId: 1,
      layerCount: 1,
      layers: [{ index: 0, type: 'gradient', paint: 'single', itemIndex: 0, itemCount: 1 }],
    }],
    itemCount: 1,
    texturePages: [0],
  };
  const info = new Map([['1|', { geometry: null, conic: new Map([[0, procedural]]), viewport: VIEWPORT }]]);
  const applied = applyBackgroundGeometryToPlan(plan, info);
  assert.equal(applied.changed, true);
  const item = applied.plan.items[0];
  assert.equal(item.kind, 10, 'conic item packs as CONIC_GRAD kind 10');
  return item.extra;
}

// ---------------------------------------------------------------------------
// Parity corpus (>= 150 cases across position/size/layer/image/center)
// ---------------------------------------------------------------------------

const POSITION_CASES = [
  // 1-2 keyword forms
  'center', 'left', 'right', 'top', 'bottom',
  'left top', 'top left', 'right bottom', 'bottom right', 'left bottom', 'bottom left', 'right top', 'top right',
  'center center', 'center left', 'left center', 'center right', 'right center', 'center top', 'top center', 'center bottom', 'bottom center',
  // length/percentage 1-2 value forms, including CSS two-value keyword+length
  '0%', '50%', '100%', '10px', '0', '50% 50%', '0% 0%', '100% 100%', '25% 75%', '10px 20px', '10px 0', '0 10px',
  '-10% 0%', '120% 50%', '-10px -20px', '10px center', '50% top', '10% center', '0 bottom', '10px top', '10px bottom',
  '10% top', 'center 10px', 'center 0', 'right 10px', 'left 10px', 'left 0', 'left 10%', 'right 10%', 'top 10px', 'bottom 20px',
  '50% left', '10px left', '50% right', '10px bottom', 'left center', 'center bottom',
  // 3/4 value edge+offset forms
  'right 10px bottom 5px', 'left 10px top 5px', 'right 10% bottom 0%', 'right -10px bottom -5px',
  'right 10px bottom', 'right bottom 5px', 'left 10px top', 'left top 15px', 'top 10px left', 'bottom 5px right',
  'center right 10px', 'right 10px center', 'left 10px center 20px', 'center top 10px', 'center bottom 10px', 'top 10px center',
  'right 10px top 20px', 'bottom 20px left 10px', 'left 10px bottom 20px', 'bottom 30px right 40px',
  'left 50% top 25%', 'right calc(10% + 5px) bottom calc(20% - 2px)', 'left calc(10px + 5%) top 2px',
  'top calc(10% + 5px) left 4px', 'right 2em bottom 1rem', 'left 1ch top 2vw',
  // calc / min / clamp / max math forms
  'calc(50% - 10px)', 'calc(50% - 10px) center', 'calc(50% - 10px) calc(25% + 5px)', 'center calc(50% + 5px)',
  'left calc(10px + 5%)', 'min(50%, 100px) center', 'clamp(10px, 50%, 100px)', 'min(10px, 20px) top', 'max(10px, 5%) 25%',
  // units + case/whitespace normalization
  '2em 3em', '1rem 2vw', '5vh 10%', '1ch 2ch', '10px 20%', 'LEFT TOP', '  right   10px   bottom   20px  ', 'Center', '10PX 20PX',
  // invalid forms degrade to 0% 0%
  'left right', 'top bottom', 'left 1px right 2px', 'top 1px bottom 2px', 'left right 10px', 'center center left',
  'nowhere fast', 'sideways', 'left bogus', 'bogus 10px', '', '10px 20px 30px', 'left 1px top 2px bottom',
  'auto', 'none', 'left auto', '10px auto', 'var(--x)', 'calc(bogus)', 'left calc(50% - )', 'calc(50% - 10px',
  '50% / 50%', 'left 10px right 10px', 'top 10px bottom 20px', 'left top center bottom',
];

const SIZE_CASES = [
  // keywords
  'auto', 'cover', 'contain', 'AUTO', 'COVER', 'Contain', 'auto auto',
  // single values
  '10px', '50%', '0', '0px', '10em', '2rem', '3vw', '4vh', '1ch', 'calc(50% - 10px)',
  'min(50%, 100px)', 'clamp(10px, 50%, 100px)', 'max(10px, 5%)', '.5px', '10PX',
  // 1-2 value forms with auto
  '10px auto', 'auto 10px', '10px 20px', '50% 25%', '50% auto', 'auto 40px', '120px 30%', '0px 40px', '10px 0',
  'auto 50%', 'auto 25%', 'calc(100% - 10px) auto', 'auto calc(100% - 10px)', '50% 50%',
  '2em 3em', '1rem 2vw', '5vh 10%', '1ch 2ch', 'calc(50% - 10px) 25%', 'clamp(10px, 50%, 100px) auto',
  ' 10px   20px ', '0% 100%', '100% 0%', '-0px 10px', 'calc(10px + 5%) 30%', 'min(50%, 100px) auto',
  // invalid forms degrade to auto/auto
  '10px 20px 30px', 'cover 10px', '10px cover', 'bogus', 'bogus nonsense extra', 'none', '10px none',
  'auto cover', 'auto auto auto', '', ' ', 'var(--s)', 'calc(50% - )', '10 px',
];

const LAYER_CASES = [
  'left top, right bottom',
  'center, 50% 50%, bottom right',
  '10px 20px, calc(50% - 10px) center',
  'right 10px bottom 20px, left 10px top 5px',
  'min(10px, 20px) top, left bottom',
  'clamp(10px, 50%, 100px), right 10%',
  'left 10px, top 10px, right 10px',
  'left, 50%',
  '0% 0%, 100% 100%, 50% 50%, center',
];

const IMAGE_CASES = [
  { text: 'none' },
  { text: '' },
  { text: 'linear-gradient(90deg, red, blue)' },
  { text: 'linear-gradient(90deg, red, blue), radial-gradient(circle, red, blue)' },
  { text: 'url(a.png)' },
  { text: 'url("a,b.png"), url(c.png)' },
  { text: 'conic-gradient(red, blue)' },
  { text: 'conic-gradient(from 45deg, red, blue)' },
  { text: 'conic-gradient(from -90deg at 30% 70%, red, blue)' },
  { text: 'conic-gradient(at right 10px bottom 20px, red, blue)' },
  { text: 'conic-gradient(from 0.5turn at left 10px top 20px, red 0%, blue 100%)' },
  { text: 'repeating-conic-gradient(from 90deg, red, blue)' },
  { text: 'conic-gradient(at bottom right, red, blue)' },
  { text: 'conic-gradient(at top, red, blue)' },
  { text: 'conic-gradient(at center, red, blue)' },
  { text: 'conic-gradient(at top bottom, red, blue)' },
  { text: 'conic-gradient(at bogus, red, blue)' },
  { text: 'linear-gradient(red, blue), conic-gradient(from 10deg at 50% 50%, red, blue), url(z.png)' },
  { text: 'conic-gradient(red, blue), conic-gradient(from 30deg, red, blue)' },
  { text: 'conic-gradient(from 45deg, red 0 25%, blue 50% 100%)' },
  { text: 'conic-gradient(from -90deg, #4fb32d var(--charge, 0%), rgba(49, 64, 42, .14) 0)', vars: new Map([['--charge', '62%']]) },
  { text: 'background-image: conic-gradient(from 45deg at 25% 75%, red, blue);', wrapper: true },
  { text: 'conic-gradient(from 45deg, red)' },
  { text: 'conic-gradient(from 45deg, red, var(--missing))' },
  { text: 'conic-gradient(from calc(45deg + 45deg), red, blue)' },
];

const CONIC_CENTER_CASES = [
  'at 30% 70%', 'at left 10px top 20px', 'at right 10px bottom 20px', 'at center', 'at top',
  'at bottom right', 'at top left', 'at left', 'at right', 'at 25% 75%', 'at 10px 20px',
  'at calc(50% - 10px) 25%', 'at right 10% bottom 20%', 'at center top', 'at left center',
  'at center right 10px', 'at top bottom', 'at bogus', 'at 10px', 'at left 10px',
  'at right 2em bottom 1rem', 'at min(50%, 100px) top',
];

test('M1456 parity corpus covers at least 150 canonical cases', () => {
  assert.ok(POSITION_CASES.length >= 110, `position corpus ${POSITION_CASES.length}`);
  assert.ok(SIZE_CASES.length >= 45, `size corpus ${SIZE_CASES.length}`);
  assert.ok(LAYER_CASES.length >= 8, `layer corpus ${LAYER_CASES.length}`);
  assert.ok(IMAGE_CASES.length >= 20, `image corpus ${IMAGE_CASES.length}`);
  assert.ok(CONIC_CENTER_CASES.length >= 20, `conic center corpus ${CONIC_CENTER_CASES.length}`);
  const total = POSITION_CASES.length + SIZE_CASES.length + LAYER_CASES.length
    + IMAGE_CASES.length + CONIC_CENTER_CASES.length;
  assert.ok(total >= 150, `total parity corpus ${total} must be >= 150`);
});

// ---------------------------------------------------------------------------
// Spec golden fixtures (explicit expected numbers)
// ---------------------------------------------------------------------------

test('M1456 golden: right 10px bottom 20px resolves inward from the named edges', () => {
  // area 400x200, image 100x40: x = 400 - 100 - 10 = 290, y = 200 - 40 - 20 = 140.
  const entry = parseBackgroundPositionEntry('right 10px bottom 20px');
  assert.deepEqual(entry, {
    x: { type: 'keyword', keyword: 'right', offset: { value: 10, unit: 'px' } },
    y: { type: 'keyword', keyword: 'bottom', offset: { value: 20, unit: 'px' } },
  });
  assert.deepEqual(resolveBackgroundPositionPx('right 10px bottom 20px', AREA, IMAGE), { x: 290, y: 140 });
  assert.deepEqual(resolveBackgroundPositionPx(entry, AREA, IMAGE), { x: 290, y: 140 });
  assert.equal(parseBackgroundPosition('right 10px bottom 20px'), 'right 10px bottom 20px');

  // 100x50 box, 30x10 tile no-repeat: 100 - 30 - 10 = 60, 50 - 10 - 20 = 20.
  const geometry = resolveBackgroundGeometry(new Map(Object.entries({
    'background-size': '30px 10px',
    'background-position': 'right 10px bottom 20px',
    'background-repeat': 'no-repeat',
  })), { layerCount: 1, viewport: VIEWPORT });
  assert.deepEqual(
    resolveLayerTileRects({ x: 0, y: 0, w: 100, h: 50 }, geometry.layers[0], geometry, null, { viewport: VIEWPORT }),
    [{ x: 60, y: 20, w: 30, h: 10 }],
  );

  // 400x200 box, 100x40 image no-repeat: imageRect = the positioned area rect.
  const full = resolveBackgroundGeometry(new Map(Object.entries({
    'background-size': '100px 40px',
    'background-position': 'right 10px bottom 20px',
    'background-repeat': 'no-repeat',
  })), { layerCount: 1, viewport: VIEWPORT });
  const resolved = resolveLayerImageGeometry({ x: 0, y: 0, w: 400, h: 200 }, full.layers[0], full, null, { viewport: VIEWPORT });
  assert.deepEqual(resolved.imageRect, { x: 290, y: 140, w: 100, h: 40 });
});

test('M1456 golden: calc() positions resolve against the (area - image) span', () => {
  // calc(50% - 10px) center on 400x200 with 100x40 image:
  // x = 0.5 * (400 - 100) - 10 = 140, y = 0.5 * (200 - 40) = 80.
  assert.deepEqual(resolveBackgroundPositionPx('calc(50% - 10px) center', AREA, IMAGE), { x: 140, y: 80 });
  assert.deepEqual(parseBackgroundPositionEntry('calc(50% - 10px) center'), {
    x: { type: 'length', length: { value: 0, unit: 'calc', expression: 'calc(50% - 10px)' } },
    y: { type: 'keyword', keyword: 'center', offset: null },
  });
  // right calc(10% + 5px) bottom calc(20% - 2px):
  // x = 300 - (0.10 * 300 + 5) = 265; y = 160 - (0.20 * 160 - 2) = 130.
  assert.deepEqual(resolveBackgroundPositionPx('right calc(10% + 5px) bottom calc(20% - 2px)', AREA, IMAGE), { x: 265, y: 130 });
  // left 10% top 5px: x = 0.10 * 300 = 30, y = 5.
  assert.deepEqual(resolveBackgroundPositionPx('left 10% top 5px', AREA, IMAGE), { x: 30, y: 5 });
  // center right 10px = 3-value form: x = 300 - 10 = 290, y = center 80.
  assert.deepEqual(resolveBackgroundPositionPx('center right 10px', AREA, IMAGE), { x: 290, y: 80 });
  // CSS §2.6 two-value examples: `left 15px` = 0px, 15px; `10px top` = 10px, 0px.
  assert.deepEqual(resolveBackgroundPositionPx('left 15px', AREA, IMAGE), { x: 0, y: 15 });
  assert.deepEqual(resolveBackgroundPositionPx('10px top', AREA, IMAGE), { x: 10, y: 0 });
});

test('M1456 golden: cover/contain on non-square image and box aspect ratios', () => {
  const fixtures = [
    { natural: { width: 200, height: 50 }, area: { w: 400, h: 200 }, cover: { w: 800, h: 200 }, contain: { w: 400, h: 100 } },
    { natural: { width: 300, height: 100 }, area: { w: 150, h: 300 }, cover: { w: 900, h: 300 }, contain: { w: 150, h: 50 } },
    { natural: { width: 50, height: 200 }, area: { w: 400, h: 200 }, cover: { w: 400, h: 1600 }, contain: { w: 50, h: 200 } },
    { natural: { width: 100, height: 100 }, area: { w: 100, h: 400 }, cover: { w: 400, h: 400 }, contain: { w: 100, h: 100 } },
  ];
  for (const fixture of fixtures) {
    assert.deepEqual(resolveBackgroundSizePx('cover', fixture.area, fixture.natural), fixture.cover);
    assert.deepEqual(resolveBackgroundSizePx('contain', fixture.area, fixture.natural), fixture.contain);
    assert.deepEqual(resolveBackgroundSizePx(parseBackgroundSizeEntry('cover'), fixture.area, fixture.natural), fixture.cover);
    assert.deepEqual(resolveBackgroundSizePx(parseBackgroundSizeEntry('contain'), fixture.area, fixture.natural), fixture.contain);
    // Uniform scale keeps the natural aspect ratio on both axes.
    assert.ok(Math.abs((fixture.cover.w / fixture.natural.width) - (fixture.cover.h / fixture.natural.height)) < 1e-9);
    assert.ok(Math.abs((fixture.contain.w / fixture.natural.width) - (fixture.contain.h / fixture.natural.height)) < 1e-9);
  }
  // 400x200 area, 200x50 natural (4:1), contain -> 400x100 centered at y=50.
  const containGeo = resolveBackgroundGeometry(new Map(Object.entries({
    'background-size': 'contain',
    'background-position': 'center',
    'background-repeat': 'no-repeat',
  })), { layerCount: 1, viewport: VIEWPORT });
  assert.deepEqual(
    resolveLayerTileRects({ x: 0, y: 0, w: 400, h: 200 }, containGeo.layers[0], containGeo, { width: 200, height: 50 }, { viewport: VIEWPORT }),
    [{ x: 0, y: 50, w: 400, h: 100 }],
  );
  // cover -> 800x200 centered at x = (400 - 800) / 2 = -200 (overflow).
  const coverGeo = resolveBackgroundGeometry(new Map(Object.entries({
    'background-size': 'cover',
    'background-position': '50% 50%',
    'background-repeat': 'no-repeat',
  })), { layerCount: 1, viewport: VIEWPORT });
  const coverResolved = resolveLayerImageGeometry(
    { x: 0, y: 0, w: 400, h: 200 }, coverGeo.layers[0], coverGeo, { width: 200, height: 50 }, { viewport: VIEWPORT },
  );
  assert.deepEqual(coverResolved.imageSize, { w: 800, h: 200 });
  assert.deepEqual(coverResolved.imageRect, { x: -200, y: 0, w: 800, h: 200 });
});

test('M1456 golden: size values (%, auto, intrinsic ratio, calc)', () => {
  const wide = { width: 100, height: 50 };
  const area = { w: 300, h: 200 };
  assert.deepEqual(resolveBackgroundSizePx('50% auto', area, wide), { w: 150, h: 75 });
  assert.deepEqual(resolveBackgroundSizePx('50%', area, wide), { w: 150, h: 75 });
  // auto 50%: height = 50% of 200 = 100, width follows the 2:1 ratio -> 200.
  assert.deepEqual(resolveBackgroundSizePx('auto 50%', area, wide), { w: 200, h: 100 });
  assert.deepEqual(resolveBackgroundSizePx('auto 40px', { w: 400, h: 200 }, { width: 200, height: 50 }), { w: 160, h: 40 });
  assert.deepEqual(resolveBackgroundSizePx('120px 30%', { w: 400, h: 200 }, wide), { w: 120, h: 60 });
  assert.deepEqual(resolveBackgroundSizePx('auto', { w: 300, h: 200 }, wide), { w: 100, h: 50 });
  assert.deepEqual(resolveBackgroundSizePx('auto', { w: 300, h: 200 }, null), { w: 300, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('calc(50% - 10px) 25%', { w: 400, h: 200 }, null), { w: 190, h: 50 });
  // Gradient (no intrinsic size): cover/contain resolve to the area.
  assert.deepEqual(resolveBackgroundSizePx('cover', { w: 300, h: 200 }, null), { w: 300, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('contain', { w: 300, h: 200 }, null), { w: 300, h: 200 });
});

test('M1456 golden: repeat spacing (repeat / space / round / offset origin)', () => {
  const box = { x: 0, y: 0, w: 100, h: 50 };
  // space no-repeat: 3 tiles of width 30 with gap (100 - 90) / 2 = 5.
  const spaced = resolveBackgroundGeometry(new Map(Object.entries({
    'background-size': '30px 10px',
    'background-repeat': 'space no-repeat',
  })), { layerCount: 1, viewport: VIEWPORT });
  assert.deepEqual(
    resolveLayerTileRects(box, spaced.layers[0], spaced, null, { viewport: VIEWPORT }),
    [{ x: 0, y: 0, w: 30, h: 10 }, { x: 35, y: 0, w: 30, h: 10 }, { x: 70, y: 0, w: 30, h: 10 }],
  );
  // round no-repeat: round(100 / 30) = 3 tiles rescaled to 100/3.
  const rounded = resolveBackgroundGeometry(new Map(Object.entries({
    'background-size': '30px 10px',
    'background-repeat': 'round no-repeat',
  })), { layerCount: 1, viewport: VIEWPORT });
  const roundTiles = resolveLayerTileRects(box, rounded.layers[0], rounded, null, { viewport: VIEWPORT });
  assert.equal(roundTiles.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assertClose(roundTiles[i].x, (100 / 3) * i, `roundTiles[${i}].x`, 1e-9);
    assertClose(roundTiles[i].w, 100 / 3, `roundTiles[${i}].w`, 1e-9);
    assert.equal(roundTiles[i].y, 0);
    assert.equal(roundTiles[i].h, 10);
  }
  // repeat: 20x10 tiles over a 100x50 box -> 5 x 5 = 25 tiles.
  const repeated = resolveBackgroundGeometry(new Map(Object.entries({
    'background-size': '20px 10px',
  })), { layerCount: 1, viewport: VIEWPORT });
  const repeatTiles = resolveLayerTileRects(box, repeated.layers[0], repeated, null, { viewport: VIEWPORT });
  assert.equal(repeatTiles.length, 25);
  assert.deepEqual(repeatTiles[0], { x: 0, y: 0, w: 20, h: 10 });
  assert.deepEqual(repeatTiles[24], { x: 80, y: 40, w: 20, h: 10 });
  // Positioned repeat origin 15px 0px: first placement starts at -5 and
  // clips to [0, 15]; last clips at the right edge [95, 5].
  const offset = resolveBackgroundGeometry(new Map(Object.entries({
    'background-size': '20px 10px',
    'background-position': '15px 0px',
  })), { layerCount: 1, viewport: VIEWPORT });
  const offsetTiles = resolveLayerTileRects(box, offset.layers[0], offset, null, { viewport: VIEWPORT });
  assert.equal(offsetTiles.length, 30);
  assert.deepEqual(offsetTiles[0], { x: 0, y: 0, w: 15, h: 10 });
  assert.deepEqual(offsetTiles[offsetTiles.length - 1], { x: 95, y: 40, w: 5, h: 10 });
  // Repeat keyword entries stay canonical-aligned.
  assert.deepEqual(parseBackgroundRepeatEntry('repeat-x'), { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('repeat-y'), { x: 'no-repeat', y: 'repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('space round'), { x: 'space', y: 'round' });
  assert.deepEqual(parseBackgroundRepeatEntry('no-repeat'), { x: 'no-repeat', y: 'no-repeat' });
});

test('M1456 golden: conic at <position> centers and stops agree with the kernel parsers', () => {
  const stops = [
    { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
    { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
  ];
  // 3/4-value center: right 10px bottom 20px in a 100x50 gradient box.
  const rightBottom = conicProceduralParams({ type: 'conic', angle: 0, descriptor: 'at right 10px bottom 20px', stops });
  assert.deepEqual(rightBottom.center, {
    x: { type: 'keyword', keyword: 'right', offset: { value: 10, unit: 'px' } },
    y: { type: 'keyword', keyword: 'bottom', offset: { value: 20, unit: 'px' } },
  });
  assert.deepEqual(conicItemExtra(rightBottom, 100, 50).slice(1, 3), [90, 30]);
  // left 10px top 5px -> x=10, y=5.
  const leftTop = conicProceduralParams({ type: 'conic', angle: 0, descriptor: 'at left 10px top 5px', stops });
  assert.deepEqual(leftTop.center, {
    x: { type: 'keyword', keyword: 'left', offset: { value: 10, unit: 'px' } },
    y: { type: 'keyword', keyword: 'top', offset: { value: 5, unit: 'px' } },
  });
  assert.deepEqual(conicItemExtra(leftTop, 100, 50).slice(1, 3), [10, 5]);
  // 30% 70% in a 44x44 box -> 13.2, 30.8.
  const pct = conicProceduralParams({ type: 'conic', angle: 0, descriptor: 'at 30% 70%', stops });
  assert.deepEqual(pct.center.x, { type: 'length', length: { value: 30, unit: '%' } });
  assert.deepEqual(pct.center.y, { type: 'length', length: { value: 70, unit: '%' } });
  const pctExtra = conicItemExtra(pct, 44, 44);
  assertClose(pctExtra[1], 13.2, 'pct center x', 1e-9);
  assertClose(pctExtra[2], 30.8, 'pct center y', 1e-9);
  // Invalid center degrades to center/center (top bottom is same-axis invalid).
  const invalid = conicProceduralParams({ type: 'conic', angle: 0, descriptor: 'at top bottom', stops });
  assert.deepEqual(invalid.center, {
    x: { type: 'keyword', keyword: 'center' },
    y: { type: 'keyword', keyword: 'center' },
  });
  assert.deepEqual(conicItemExtra(invalid, 100, 50).slice(1, 3), [50, 25]);

  // var(--charge) re-parse through kernel resolveVars + parseBackgroundImageLayers.
  const text = 'conic-gradient(from -90deg, #4fb32d var(--charge, 0%), rgba(49, 64, 42, .14) 0)';
  const driven = conicParamsFromBackgroundImage(text, new Map([['--charge', '62%']]));
  assert.equal(driven.size, 1);
  assert.equal(driven.get(0).fromAngleDeg, -90);
  const drivenOffsets = driven.get(0).stops.map((s) => s.offset);
  assert.equal(drivenOffsets.length, 2);
  assertClose(drivenOffsets[0], 0.62, 'driven stop 0 offset', 1e-6);
  assertClose(drivenOffsets[1], 0.62, 'driven stop 1 offset', 1e-6);
  const idle = conicParamsFromBackgroundImage(text, new Map());
  assert.deepEqual(idle.get(0).stops.map((s) => s.offset), [0, 0]);
  assert.equal(conicParamsFromBackgroundImage(text, { '--charge': '25%' }).get(0).stops[0].offset, 0.25);
});

test('M1456 golden: multi-layer comma lists split at top level and cycle per layer', () => {
  const geometry = resolveBackgroundGeometry(new Map([
    ['background-size', '100px 50px, 50% 50%'],
    ['background-position', 'left top, right bottom, center'],
    ['background-repeat', 'no-repeat, repeat-x'],
  ]), { layerCount: 3, viewport: VIEWPORT });
  assert.ok(geometry);
  assert.equal(geometry.layers.length, 3);
  // Layer 0: 100x50 at left top; layer 1: 50%x50% at right bottom;
  // layer 2 cycles size/position/repeat back to entry 0/0/0 except center.
  assert.deepEqual(resolveLayerImageGeometry({ x: 0, y: 0, w: 300, h: 200 }, geometry.layers[0], geometry, null, { viewport: VIEWPORT }).imageRect,
    { x: 0, y: 0, w: 100, h: 50 });
  assert.deepEqual(resolveLayerImageGeometry({ x: 0, y: 0, w: 300, h: 200 }, geometry.layers[1], geometry, null, { viewport: VIEWPORT }).imageRect,
    { x: 150, y: 100, w: 150, h: 100 });
  assert.deepEqual(geometry.layers[2].repeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.deepEqual(resolveLayerImageGeometry({ x: 0, y: 0, w: 300, h: 200 }, geometry.layers[2], geometry, null, { viewport: VIEWPORT }).imageRect,
    { x: 100, y: 75, w: 100, h: 50 });
  // `min()` with an inner top-level comma must not split layers.
  const canonical = parseBackgroundPosition('min(10px, 20px) top, left bottom');
  assert.equal(canonical, 'min(10px, 20px) top, left bottom');
  assert.equal(splitTopLevel(canonical, ',').length, 2);
  const nested = resolveBackgroundGeometry(new Map([
    ['background-position', 'min(10px, 20px) top, left bottom'],
  ]), { layerCount: 2, viewport: VIEWPORT });
  assert.deepEqual(
    resolveBackgroundPositionPx(nested.layers[0].position, AREA, IMAGE, CTX),
    referencePositionPx('min(10px, 20px) top', AREA, IMAGE, CTX),
  );
  assert.deepEqual(
    resolveBackgroundPositionPx(nested.layers[1].position, AREA, IMAGE, CTX),
    referencePositionPx('left bottom', AREA, IMAGE, CTX),
  );
});

// ---------------------------------------------------------------------------
// Parity corpus: positions
// ---------------------------------------------------------------------------

test('M1456 parity: position entries and resolved offsets agree with canonical parseBackgroundPosition/resolveLength', () => {
  const geometries = [
    { area: AREA, image: IMAGE },
    { area: AREA, image: { w: 0, h: 0 } },
  ];
  for (const input of POSITION_CASES) {
    const canonical = parseBackgroundPosition(input);
    const entry = parseBackgroundPositionEntry(input);
    for (const { area, image } of geometries) {
      const rawPx = resolveBackgroundPositionPx(input, area, image, CTX);
      const entryPx = resolveBackgroundPositionPx(entry, area, image, CTX);
      if (canonical === null) {
        assert.deepEqual(entry, FALLBACK_POSITION, `fallback entry for ${JSON.stringify(input)}`);
        assertPointClose(rawPx, { x: 0, y: 0 }, `invalid ${JSON.stringify(input)}`);
      } else {
        const expected = referencePositionPx(canonical, area, image, CTX);
        assertPointClose(rawPx, expected, `raw ${JSON.stringify(input)}`);
      }
      assertPointClose(entryPx, rawPx, `entry/raw ${JSON.stringify(input)}`);
    }
  }
});

test('M1456 parity: parsePositionToken classification agrees with canonical single-token grammar', () => {
  const singleTokens = [
    'left', 'right', 'top', 'bottom', 'center', 'LEFT', 'Center',
    '0', '10px', '50%', '2em', 'calc(50% - 10px)', 'min(10px, 20px)',
    'auto', 'none', 'bogus', '', 'calc(bogus)',
  ];
  for (const token of singleTokens) {
    const canonical = parseBackgroundPosition(token);
    const parsed = parsePositionToken(token);
    if (canonical === null) {
      assert.equal(parsed, null, `invalid token ${JSON.stringify(token)}`);
      continue;
    }
    assert.ok(parsed, `valid token ${JSON.stringify(token)} must parse`);
    const len = parseLength(token);
    if (len && len.unit !== 'auto' && len.unit !== 'none') {
      assert.equal(parsed.type, 'length', `length token ${JSON.stringify(token)}`);
      assert.deepEqual(parsed.length, len);
    } else {
      assert.equal(parsed.type, 'keyword', `keyword token ${JSON.stringify(token)}`);
      assert.equal(parsed.keyword, token.trim().toLowerCase());
      assert.equal(parsed.offset, null);
    }
  }
  // parsePositionToken classifies ONE position token: multi-token position
  // entries are valid for parseBackgroundPosition but outside its contract.
  for (const multi of ['left top', '10px 20px', 'left 10px', '10px top', 'center center']) {
    assert.notEqual(parseBackgroundPosition(multi), null, `canonical premise ${multi}`);
    assert.equal(parsePositionToken(multi), null, `multi-token rejected: ${multi}`);
  }
});

// ---------------------------------------------------------------------------
// Parity corpus: sizes
// ---------------------------------------------------------------------------

test('M1456 parity: size entries and resolved images agree with canonical parseBackgroundSize/resolveLength/parseLength', () => {
  const geometries = [
    { area: { w: 400, h: 200 }, natural: { width: 200, height: 50 } },
    { area: { w: 150, h: 300 }, natural: { width: 300, height: 100 } },
    { area: { w: 300, h: 200 }, natural: null },
    { area: { w: 300, h: 200 }, natural: { width: 100, height: 50 } },
    { area: { w: 100, h: 400 }, natural: { width: 100, height: 100 } },
  ];
  for (const input of SIZE_CASES) {
    const canonical = parseBackgroundSize(input);
    const entry = parseBackgroundSizeEntry(input);
    if (canonical === null) {
      assert.deepEqual(entry, FALLBACK_SIZE, `fallback entry for ${JSON.stringify(input)}`);
    } else {
      sizeEntryMatchesCanonical(entry, canonical);
    }
    for (const { area, natural } of geometries) {
      const raw = resolveBackgroundSizePx(input, area, natural, CTX);
      const parsed = resolveBackgroundSizePx(entry, area, natural, CTX);
      const expected = referenceSizePx(canonical === null ? 'auto' : canonical, area, natural, CTX);
      const label = `size ${JSON.stringify(input)} @${area.w}x${area.h}`;
      assertSizeClose(raw, expected, label);
      assertSizeClose(parsed, raw, `${label} entry`);
    }
  }
});

test('M1456 parity: negative literal sizes are rejected by the bridge (CSS §2.9 [0,∞) bound)', () => {
  // CSS Backgrounds 3 §2.9: `<length-percentage [0,∞]> | auto`; negative
  // values are invalid. Canonical parseBackgroundSize is currently lax here
  // (reported via tower.finding), so the bridge enforces the bound and
  // preserves this module's degrade-to-auto contract.
  for (const text of ['-5px 10px', '-10%', '10px -5px', '-5px -10px']) {
    assert.deepEqual(parseBackgroundSizeEntry(text), FALLBACK_SIZE, text);
    const resolved = resolveBackgroundSizePx(text, { w: 300, h: 200 }, null);
    assert.deepEqual(resolved, { w: 300, h: 200 }, `${text} degrades to auto/auto`);
    assert.deepEqual(
      resolveBackgroundSizePx(text, { w: 300, h: 200 }, { width: 100, height: 50 }),
      { w: 100, h: 50 },
      `${text} auto/auto uses the natural size`,
    );
  }
  // Provably negative calc() keeps the pre-M1456 resolution-time degradation.
  assert.deepEqual(parseBackgroundSizeEntry('calc(-10px)'), {
    kind: 'length',
    width: { value: 0, unit: 'calc', expression: 'calc(-10px)' },
    height: null,
  });
  assert.deepEqual(resolveBackgroundSizePx('calc(-10px)', { w: 300, h: 200 }, { width: 100, height: 50 }), { w: 100, h: 50 });
});

// ---------------------------------------------------------------------------
// Parity corpus: multi-layer lists + geometry cycling
// ---------------------------------------------------------------------------

test('M1456 parity: multi-layer position lists split and resolve per layer like canonical parsers', () => {
  for (const list of LAYER_CASES) {
    const rawParts = splitTopLevel(list, ',').map((part) => part.trim());
    const layerCount = rawParts.length;
    const geometry = resolveBackgroundGeometry(new Map([['background-position', list]]), {
      layerCount,
      viewport: VIEWPORT,
      fontSize: CTX.fontSize,
      rootFontSize: CTX.rootFontSize,
    });
    assert.ok(geometry, `geometry for ${list}`);
    assert.equal(geometry.layers.length, layerCount);
    const wholeCanonical = parseBackgroundPosition(list);
    const canonicalParts = wholeCanonical === null
      ? null
      : splitTopLevel(wholeCanonical, ',').map((part) => part.trim());
    if (canonicalParts !== null) assert.equal(canonicalParts.length, layerCount);
    for (let i = 0; i < layerCount; i += 1) {
      const partCanonical = parseBackgroundPosition(rawParts[i]);
      const actual = resolveBackgroundPositionPx(geometry.layers[i].position, AREA, IMAGE, CTX);
      if (partCanonical === null) {
        assert.deepEqual(geometry.layers[i].position, FALLBACK_POSITION, `${list} layer ${i} fallback`);
        assertPointClose(actual, { x: 0, y: 0 }, `${list} layer ${i} invalid`);
      } else {
        assertPointClose(actual, referencePositionPx(partCanonical, AREA, IMAGE, CTX), `${list} layer ${i}`);
        if (canonicalParts !== null) {
          assertPointClose(actual, referencePositionPx(canonicalParts[i], AREA, IMAGE, CTX), `${list} layer ${i} whole`);
        }
      }
    }
    // Cycling: more layers than list entries repeats modulo list length.
    const cycled = resolveBackgroundGeometry(new Map([['background-position', list]]), {
      layerCount: layerCount * 2 + 1,
      viewport: VIEWPORT,
      fontSize: CTX.fontSize,
      rootFontSize: CTX.rootFontSize,
    });
    for (let i = 0; i < layerCount * 2 + 1; i += 1) {
      const partCanonical = parseBackgroundPosition(rawParts[i % layerCount]);
      const expected = partCanonical === null ? { x: 0, y: 0 } : referencePositionPx(partCanonical, AREA, IMAGE, CTX);
      assertPointClose(resolveBackgroundPositionPx(cycled.layers[i].position, AREA, IMAGE, CTX), expected, `${list} cycled ${i}`);
    }
  }
});

test('M1456 parity: size/position/repeat lists resolve per layer and compose through resolveLayerImageGeometry', () => {
  const scenarios = [
    {
      layerCount: 4,
      size: '10px 20px, cover, 50% auto',
      position: 'left top, right bottom',
      repeat: 'no-repeat, repeat-x, space round',
    },
    {
      layerCount: 5,
      size: 'contain, auto',
      position: 'center, 50% 50%, calc(50% - 10px) top',
      repeat: 'repeat-y',
    },
  ];
  const box = { x: 0, y: 0, w: 400, h: 200 };
  for (const scenario of scenarios) {
    const geometry = resolveBackgroundGeometry(new Map([
      ['background-size', scenario.size],
      ['background-position', scenario.position],
      ['background-repeat', scenario.repeat],
    ]), {
      layerCount: scenario.layerCount,
      viewport: VIEWPORT,
      fontSize: CTX.fontSize,
      rootFontSize: CTX.rootFontSize,
    });
    assert.ok(geometry);
    const sizeParts = splitTopLevel(scenario.size, ',').map((part) => part.trim());
    const posParts = splitTopLevel(scenario.position, ',').map((part) => part.trim());
    const repeatParts = splitTopLevel(scenario.repeat, ',').map((part) => part.trim());
    for (let i = 0; i < scenario.layerCount; i += 1) {
      const sizeText = sizeParts[i % sizeParts.length];
      const posText = posParts[i % posParts.length];
      const repeatText = repeatParts[i % repeatParts.length];
      const canonicalSize = parseBackgroundSize(sizeText);
      const canonicalPos = parseBackgroundPosition(posText);
      if (canonicalSize === null) assert.deepEqual(geometry.layers[i].size, FALLBACK_SIZE);
      else sizeEntryMatchesCanonical(geometry.layers[i].size, canonicalSize);
      assert.deepEqual(geometry.layers[i].repeat, parseBackgroundRepeatEntry(repeatText));
      const resolved = resolveLayerImageGeometry(box, geometry.layers[i], geometry, null, CTX);
      assert.ok(resolved, `layer ${i} image geometry`);
      const expectedSize = referenceSizePx(canonicalSize === null ? 'auto' : canonicalSize, resolved.area, null, CTX);
      assertSizeClose(resolved.imageSize, expectedSize, `layer ${i} imageSize`);
      const expectedOffset = canonicalPos === null
        ? { x: 0, y: 0 }
        : referencePositionPx(canonicalPos, resolved.area, resolved.imageSize, CTX);
      assertPointClose(
        { x: resolved.imageRect.x - resolved.area.x, y: resolved.imageRect.y - resolved.area.y },
        expectedOffset,
        `layer ${i} imageRect offset`,
      );
      assertSizeClose({ w: resolved.imageRect.w, h: resolved.imageRect.h }, resolved.imageSize, `layer ${i} imageRect size`);
    }
  }
});

// ---------------------------------------------------------------------------
// Parity corpus: background-image layers, conic centers, conic stops
// ---------------------------------------------------------------------------

test('M1456 parity: conic params from background-image agree with kernel parseBackgroundImageLayers', () => {
  for (const entry of IMAGE_CASES) {
    const vars = entry.vars;
    let referenceText = entry.text;
    const declMatch = /background-image\s*:\s*([\s\S]+)$/i.exec(referenceText.trim());
    if (declMatch) referenceText = declMatch[1].trim().replace(/;\s*$/, '');
    if (vars !== undefined) {
      const resolved = resolveVars(referenceText, testLookup(vars, referenceText));
      assert.equal(typeof resolved, 'string', `reference vars resolve for ${entry.text}`);
      referenceText = resolved;
    }
    const canonicalLayers = parseBackgroundImageLayers(referenceText);
    const map = conicParamsFromBackgroundImage(entry.text, vars);
    if (canonicalLayers === null) {
      assert.equal(map.size, 0, `no conic params when canonical rejects ${JSON.stringify(entry.text)}`);
      continue;
    }
    const conicIndexes = [];
    for (let i = 0; i < canonicalLayers.length; i += 1) {
      const layer = canonicalLayers[i];
      if (layer.type === 'gradient' && layer.gradient.type === 'conic') conicIndexes.push(i);
    }
    assert.deepEqual([...map.keys()].sort((a, b) => a - b), conicIndexes, `conic layer indexes for ${entry.text}`);
    for (const index of conicIndexes) {
      const gradient = canonicalLayers[index].gradient;
      const params = map.get(index);
      assert.equal(params.kind, 'conic');
      assert.equal(params.fromAngleDeg, gradient.angle, `from angle parity for ${entry.text}`);
      assert.equal(params.repeating, gradient.repeating === true, `repeating parity for ${entry.text}`);
      // Center parity: canonical descriptor -> parseBackgroundPosition ->
      // reference px vs. packed M900 extra center (100x50 gradient box).
      const atMatch = typeof gradient.descriptor === 'string'
        ? /^at\s+([\s\S]+)$/i.exec(gradient.descriptor.trim())
        : null;
      const centerCanonical = atMatch ? parseBackgroundPosition(atMatch[1].trim()) : null;
      const expectedCenter = centerCanonical === null
        ? { x: 50, y: 25 }
        : referencePositionPx(centerCanonical, { w: 100, h: 50 }, { w: 0, h: 0 }, CTX_CONIC);
      const extra = conicItemExtra(params, 100, 50);
      assertClose(extra[1], expectedCenter.x, `center x for ${entry.text} ${gradient.descriptor || ''}`);
      assertClose(extra[2], expectedCenter.y, `center y for ${entry.text} ${gradient.descriptor || ''}`);
      // Stop offset/color parity against kernel parseBackgroundImageLayers
      // stops + CSS fixup. Kernel colors are decoded f32 values, so channels
      // compare within f32 rounding tolerance.
      const expectedOffsets = referenceFixupOffsets(gradient.stops.map((stop) => stop.position));
      assert.equal(params.stops.length, gradient.stops.length, `stop count for ${entry.text}`);
      for (let s = 0; s < gradient.stops.length; s += 1) {
        assertClose(params.stops[s].offset, expectedOffsets[s], `stop ${s} offset for ${entry.text}`, 1e-6);
        const color = gradient.stops[s].color;
        const expectedColor = [color.r, color.g, color.b, color.a];
        for (let c = 0; c < 4; c += 1) {
          assertClose(params.stops[s].color[c], expectedColor[c], `stop ${s} color[${c}] for ${entry.text}`, 1e-6);
        }
      }
    }
    // Feeding canonical layers straight to conicParamsForLayers matches the text path.
    // (Kernel layers carry decoded f32 stop colors, so channels compare with
    // f32 tolerance; offsets/angles/centers are exact.)
    const direct = conicParamsForLayers(canonicalLayers, vars);
    assert.deepEqual([...direct.keys()].sort((a, b) => a - b), [...map.keys()].sort((a, b) => a - b));
    for (const index of direct.keys()) {
      const directParams = direct.get(index);
      const textParams = map.get(index);
      assert.equal(directParams.kind, textParams.kind, `layer-path kind for ${entry.text}`);
      assert.equal(directParams.fromAngleDeg, textParams.fromAngleDeg, `layer-path angle for ${entry.text}`);
      assert.equal(directParams.repeating, textParams.repeating, `layer-path repeating for ${entry.text}`);
      assert.deepEqual(directParams.center, textParams.center, `layer-path center for ${entry.text}`);
      assert.equal(directParams.stops.length, textParams.stops.length, `layer-path stop count for ${entry.text}`);
      for (let s = 0; s < directParams.stops.length; s += 1) {
        const directStop = directParams.stops[s];
        const textStop = textParams.stops[s];
        assertClose(directStop.offset, textStop.offset, `layer-path stop ${s} offset for ${entry.text}`, 1e-6);
        for (let c = 0; c < 4; c += 1) {
          assertClose(directStop.color[c], textStop.color[c], `layer-path stop ${s} color[${c}] for ${entry.text}`, 1e-6);
        }
      }
    }
  }
});

test('M1456 parity: conic at <position> center tokens and px extras agree with the kernel position grammar', () => {
  const stops = [
    { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
    { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
  ];
  for (const descriptor of CONIC_CENTER_CASES) {
    const procedural = conicProceduralParams({ type: 'conic', angle: 0, descriptor, stops });
    assert.ok(procedural, `procedural for ${descriptor}`);
    const match = /^at\s+([\s\S]+)$/i.exec(descriptor.trim());
    const canonical = match ? parseBackgroundPosition(match[1].trim()) : null;
    const expected = canonical === null
      ? { x: 50, y: 25 }
      : referencePositionPx(canonical, { w: 100, h: 50 }, { w: 0, h: 0 }, CTX_CONIC);
    const extra = conicItemExtra(procedural, 100, 50);
    assertClose(extra[1], expected.x, `center x for ${descriptor}`);
    assertClose(extra[2], expected.y, `center y for ${descriptor}`);
    if (canonical === null) {
      assert.deepEqual(procedural.center, {
        x: { type: 'keyword', keyword: 'center' },
        y: { type: 'keyword', keyword: 'center' },
      }, `fallback center for ${descriptor}`);
    } else {
      // Center tokens keep the M854 shape: keyword tokens omit a null offset,
      // length tokens carry { value, unit[, expression] }.
      for (const axis of ['x', 'y']) {
        const token = procedural.center[axis];
        assert.ok(token && (token.type === 'keyword' || token.type === 'length'), `${descriptor} ${axis} token`);
        if (token.type === 'keyword') {
          assert.ok(POSITION_KEYWORDS.has(token.keyword), `${descriptor} ${axis} keyword`);
          if (token.offset !== undefined) {
            assert.equal(typeof token.offset, 'object', `${descriptor} ${axis} offset`);
            assert.ok(token.offset && 'value' in token.offset && 'unit' in token.offset);
          }
        } else {
          assert.ok(token.length && typeof token.length === 'object' && 'unit' in token.length);
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Hostile inputs + entry-level guard behavior
// ---------------------------------------------------------------------------

test('M1456 hostile inputs follow the CSS grammar contract and ADR-037 host faults throw typed errors', () => {
  const hostileInputs = [null, undefined, 0, 42, true, false, {}, [], ['left'], Symbol('x'), () => 'left'];
  for (const input of hostileInputs) {
    let posEntry;
    let sizeEntry;
    let token;
    assert.doesNotThrow(() => { posEntry = parseBackgroundPositionEntry(input); }, 'parseBackgroundPositionEntry');
    assert.doesNotThrow(() => { sizeEntry = parseBackgroundSizeEntry(input); }, 'parseBackgroundSizeEntry');
    assert.doesNotThrow(() => { token = parsePositionToken(input); }, 'parsePositionToken');
    assert.deepEqual(posEntry, FALLBACK_POSITION);
    assert.deepEqual(sizeEntry, FALLBACK_SIZE);
    assert.equal(token, null);
    assert.doesNotThrow(() => resolveBackgroundPositionPx(input, AREA, IMAGE));
    assert.doesNotThrow(() => resolveBackgroundSizePx(input, AREA, null));
    assert.doesNotThrow(() => conicParamsFromBackgroundImage(input));
    assert.doesNotThrow(() => conicParamsForLayers(input));
    assert.doesNotThrow(() => conicProceduralParams(input));
    const primitive = input === null || (typeof input !== 'object' && typeof input !== 'function');
    if (primitive) {
      assert.equal(conicProceduralParams(input), null, `conicProceduralParams(${String(input)})`);
    } else if (typeof input !== 'function') {
      const params = conicProceduralParams(input);
      assert.ok(params === null || params.kind === 'conic', 'object input fails closed or yields conic params');
    }
    assert.equal(conicParamsFromBackgroundImage(input).size, 0);
  }

  // Entry-level exports accept a single layer only; a top-level comma list
  // degrades to the documented fallbacks rather than parsing layer 0/whole.
  assert.deepEqual(parseBackgroundPositionEntry('left top, right bottom'), FALLBACK_POSITION);
  assert.deepEqual(parseBackgroundSizeEntry('10px, 20px'), FALLBACK_SIZE);
  assert.equal(parsePositionToken('left top'), null);

  // Hostile effective maps / throwing getters: ADR-037 fail-closed — the
  // original error propagates as `cause` of a typed BackgroundGeometryError,
  // never a null/default geometry fallback.
  const boomError = new Error('boom');
  const throwingEffective = { get() { throw boomError; } };
  assert.throws(
    () => resolveBackgroundGeometry(throwingEffective, { layerCount: 1 }),
    (err) => err.code === 'AIR_ASSEMBLY_BG_GEOMETRY_FAILED' && err.cause === boomError,
  );
  assert.equal(resolveBackgroundGeometry(new Map([['background-position', 42]]), { layerCount: 1 }), null);
  assert.equal(resolveBackgroundGeometry(new Map([['background-position', 'left']]), { layerCount: NaN }), null);

  // Hostile vars carriers: throwing property/map access fails closed and
  // never degrades to the inline `var()` fallback value.
  const hostileVar = 'conic-gradient(from -90deg, red var(--charge, 0%), blue 0)';
  const throwingVars = {};
  const boomVarError = new Error('boom-var');
  Object.defineProperty(throwingVars, '--charge', {
    enumerable: true,
    get() { throw boomVarError; },
  });
  assert.throws(
    () => conicParamsFromBackgroundImage(hostileVar, throwingVars),
    (err) => err.code === 'AIR_ASSEMBLY_BG_CONIC_FAILED' && err.cause === boomVarError,
  );
  const throwingMap = new Map();
  const hasBoomError = new Error('has-boom');
  throwingMap.has = () => { throw hasBoomError; };
  throwingMap.get = () => { throw new Error('get-boom'); };
  assert.throws(
    () => conicParamsFromBackgroundImage(hostileVar, throwingMap),
    (err) => err.code === 'AIR_ASSEMBLY_BG_CONIC_FAILED' && err.cause === hasBoomError,
  );
});
