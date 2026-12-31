// M548: route background/image position, size and length parsing in
// `src/air-assembly/background-geometry.mjs` and `src/air-assembly/image-resources.mjs`
// through the value core adapter when a provider is bound.
//
// The committed unified core `crates/audit-core/dist-v5/audit_core.wasm`
// carries both the base value exports (`air_style_value_parse_length`) and the
// ext value exports (`air_style_value_parse_background_position`,
// `air_style_value_parse_background_size`, `air_style_value_parse_object_position`,
// `air_style_value_parse_gradient`).
//
// Coverage:
//  1. Public surface parity (f32 tolerance 1e-5) between expected oracle values
//     and adapter-bound runs over >25 position / size / object-position / length
//     inputs (px, %, em, rem, vw, vh, ch, calc/min/clamp, keywords, edge offsets,
//     cover / contain / auto, multi-layer lists, and invalid CSS strings), plus
//     fail-closed unbound checks for image-resources position/length parsing.
//  2. Kernel spy counters prove the parse exports are called when bound and never
//     called when unbound (provider null or a provider function returning null).
//     Also proves the canonical-string memo never serves cached oracle strings
//     while a provider is bound and is not poisoned for unbound runs.
//  3. Fail-closed: unbound adapter and status 11 (`OOB`) / throwing stubs on each
//     routed kernel parse export propagate typed `ValueCoreAdapterError` out of
//     the exported entry points instead of degrading to fallback size/position
//     specs, centered object-position offsets, or null geometry records.
//  4. Source hygiene: module export lists unchanged, 0 `node:` imports, LF only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { splitValueTokens } from '../../src/air-style/value-tokenize.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../../src/air-style/value-core-adapter.mjs';
import * as backgroundGeometry from '../../src/air-assembly/background-geometry.mjs';
import * as imageResources from '../../src/air-assembly/image-resources.mjs';

const {
  parseBackgroundPositionEntry,
  parseBackgroundSizeEntry,
  parsePositionToken,
  resolveBackgroundGeometry,
  resolveBackgroundPositionPx,
  resolveBackgroundSizePx,
  resolveLayerImageGeometry,
  backgroundGeometryForNode,
} = backgroundGeometry;
const {
  resolveObjectPositionOffsets,
  resolveObjectFitConcrete,
} = imageResources;

const WASM_URL = new URL(
  '../../crates/audit-core/dist-v5/audit_core.wasm',
  import.meta.url,
);
const wasmBytes = readFileSync(WASM_URL);
const realExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
// Independent kernel adapter used only as the expected-value source inside
// tests (never as a src fallback): real dist-v5 exports, not the bound provider.
const oracleAdapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });

const EPS = 1e-5;

const SPY_EXPORT_NAMES = Object.freeze([
  'air_style_value_parse_background_position',
  'air_style_value_parse_background_size',
  'air_style_value_parse_object_position',
  'air_style_value_parse_length',
  'air_style_value_parse_gradient',
]);

function zeroCounts() {
  const counts = {};
  for (const name of SPY_EXPORT_NAMES) counts[name] = 0;
  return counts;
}

function totalSpyCount(counts) {
  return SPY_EXPORT_NAMES.reduce((sum, name) => sum + counts[name], 0);
}

function makeSpyExports(counts, overrides = {}) {
  const cache = new Map();
  return new Proxy(Object.create(null), {
    get(target, prop, receiver) {
      if (typeof prop !== 'string') return Reflect.get(target, prop, receiver);
      if (prop in overrides || Object.prototype.hasOwnProperty.call(overrides, prop)) {
        if (!cache.has(prop)) {
          cache.set(prop, (...args) => {
            if (prop in counts) counts[prop] += 1;
            const impl = overrides[prop] || realExports[prop];
            return impl.apply(realExports, args);
          });
        }
        return cache.get(prop);
      }
      if (!cache.has(prop)) {
        const value = realExports[prop];
        cache.set(prop, typeof value === 'function'
          ? (...args) => {
            if (prop in counts) counts[prop] += 1;
            return value.apply(realExports, args);
          }
          : value);
      }
      return cache.get(prop);
    },
  });
}

// Kernel-faithful fault binding: tracks the last parse status so the real
// adapter `verifyErrorSlot` agrees with `air_style_value_error_code()`.
function makeFaultExports(faultName, faultImpl, counts = zeroCounts()) {
  let lastStatus = 0;
  const target = Object.create(null);
  for (const name of Object.keys(realExports)) {
    const value = realExports[name];
    if (name === 'air_style_value_error_code') {
      target[name] = () => lastStatus;
    } else if (typeof value === 'function' && name.startsWith('air_style_value_parse_')) {
      target[name] = (...args) => {
        if (counts && name in counts) counts[name] += 1;
        const status = name === faultName
          ? faultImpl(...args)
          : value.apply(realExports, args);
        lastStatus = typeof status === 'number' ? status >>> 0 : 0;
        return status;
      };
    } else {
      target[name] = value;
    }
  }
  return target;
}

const INITIAL_PROVIDER = getValueCoreAdapterProvider();
let boundCoreAdapter = null;

test.before(() => {
  const coreBytes = readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
  const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {});
  boundCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
  setValueCoreAdapterProvider(boundCoreAdapter);
});

test.after(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

test.afterEach(() => {
  setValueCoreAdapterProvider(boundCoreAdapter);
});

function isUnboundValueCoreError(err) {
  return err instanceof ValueCoreAdapterError
    && err.reason === 'value-core-adapter-unbound';
}

function assertParity(actual, expected, label, path = '') {
  const where = path ? `${label}.${path}` : label;
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${where}: expected number, got ${typeof actual}`);
    assert.ok(
      Math.abs(actual - expected) <= EPS * Math.max(1, Math.abs(expected)),
      `${where}: expected ${expected} ± ${EPS}, got ${actual}`,
    );
    return;
  }
  if (expected === null || typeof expected !== 'object') {
    assert.equal(actual, expected, `${where}: primitive mismatch`);
    return;
  }
  assert.equal(typeof actual, 'object', `${where}: expected object, got ${typeof actual}`);
  assert.equal(Array.isArray(actual), Array.isArray(expected), `${where}: array flag mismatch`);
  if (Array.isArray(expected)) {
    assert.equal(actual.length, expected.length, `${where}: array length mismatch`);
    for (let i = 0; i < expected.length; i += 1) {
      assertParity(actual[i], expected[i], label, `${path}[${i}]`);
    }
    return;
  }
  assert.ok(actual !== null, `${where}: expected non-null object, got null`);
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  assert.deepEqual(actualKeys, expectedKeys, `${where}: key set mismatch`);
  for (const key of expectedKeys) {
    assertParity(actual[key], expected[key], label, path ? `${path}.${key}` : key);
  }
}

const AREA = { w: 400, h: 200 };
const IMAGE = { w: 120, h: 60 };
const NATURAL = { width: 200, height: 100 };
const CTX = {
  fontSize: 18,
  rootFontSize: 16,
  viewport: { width: 800, height: 600 },
};
const BOX = { x: 10, y: 20, w: 400, h: 200 };

function effectiveOf(entries) {
  return new Map(entries);
}

const PARITY_CASES = [
  // background-size entry + resolved px (cover / contain / auto / lengths / lists / invalid)
  { kind: 'size', text: 'cover' },
  { kind: 'size', text: 'contain' },
  { kind: 'size', text: 'auto' },
  { kind: 'size', text: '10px 20%' },
  { kind: 'size', text: '10px 20%, auto' },
  { kind: 'size', text: '10px 20%, cover' },
  { kind: 'size', text: 'calc(100% - 10px) auto' },
  { kind: 'size', text: 'min(10px, 2em) 25%' },
  { kind: 'size', text: '2em 1.5rem' },
  { kind: 'size', text: '5vw 3vh' },
  { kind: 'size', text: '-5px 10px' },
  { kind: 'size', text: '10pt 20px' },
  { kind: 'size', text: 'not-a-size' },
  // background-position entry + resolved px (keywords / offsets / calc / multi-value / invalid)
  { kind: 'position', text: 'left 10px top 20%' },
  { kind: 'position', text: 'right 5% bottom' },
  { kind: 'position', text: 'right 5% bottom 12px' },
  { kind: 'position', text: 'center' },
  { kind: 'position', text: '50%' },
  { kind: 'position', text: 'top 10px' },
  { kind: 'position', text: 'left top' },
  { kind: 'position', text: 'top right' },
  { kind: 'position', text: 'calc(10px + 5%) center' },
  { kind: 'position', text: '3em 1.5rem' },
  { kind: 'position', text: '10vw 4vh' },
  { kind: 'position', text: 'left, right' },
  { kind: 'position', text: 'auto' },
  { kind: 'position', text: 'bogus position' },
  // position-token single-token classification (length / keyword / invalid)
  { kind: 'token', text: '10px' },
  { kind: 'token', text: '25%' },
  { kind: 'token', text: '2em' },
  { kind: 'token', text: '1rem' },
  { kind: 'token', text: 'calc(100% - 10px)' },
  { kind: 'token', text: 'center' },
  { kind: 'token', text: 'right' },
  { kind: 'token', text: 'auto' },
  // object-position strings (image-resources uses canonical background-position + parseLength)
  { kind: 'objectPosition', text: 'left top' },
  { kind: 'objectPosition', text: 'center' },
  { kind: 'objectPosition', text: 'right 10px bottom 20%' },
  { kind: 'objectPosition', text: 'left 10px top 20%' },
  { kind: 'objectPosition', text: 'right 5% bottom' },
  { kind: 'objectPosition', text: '20% 30%' },
  { kind: 'objectPosition', text: '10px 20px' },
  { kind: 'objectPosition', text: '2em 1rem' },
  { kind: 'objectPosition', text: '5vw 10vh' },
  { kind: 'objectPosition', text: 'calc(100% - 20px) 10px' },
  { kind: 'objectPosition', text: 'clamp(5px, 2vw, 20px) min(10%, 1em)' },
  { kind: 'objectPosition', text: 'left 10px right 20px' },
  { kind: 'objectPosition', text: 'invalid-object-position' },
];

function runCase(entry) {
  switch (entry.kind) {
    case 'size':
      return {
        entry: parseBackgroundSizeEntry(entry.text),
        px: resolveBackgroundSizePx(entry.text, AREA, NATURAL, CTX),
        pxNoNatural: resolveBackgroundSizePx(entry.text, AREA, null, CTX),
      };
    case 'position':
      return {
        entry: parseBackgroundPositionEntry(entry.text),
        px: resolveBackgroundPositionPx(entry.text, AREA, IMAGE, CTX),
      };
    case 'token':
      return { token: parsePositionToken(entry.text) };
    case 'objectPosition':
      return {
        offsets: resolveObjectPositionOffsets(entry.text, 300, 200, 120, 80),
        offsetsArray: resolveObjectPositionOffsets([entry.text, 'center'], 300, 200, 120, 80),
        offsetsObject: resolveObjectPositionOffsets({ x: entry.text, y: '25%' }, 300, 200, 120, 80),
        fit: resolveObjectFitConcrete({
          fit: 'contain',
          position: entry.text,
          contentRect: { x: 0, y: 0, w: 300, h: 200 },
          natural: { width: 120, height: 80 },
        }),
      };
    default:
      throw new Error(`unknown case kind ${entry.kind}`);
  }
}

// Test-side kernel oracle for image-resources object-position geometry
// (production image-resources.mjs is kernel-only since M565; this oracle is
// used ONLY as an expected-value source inside tests, never as a src fallback).
const POSITION_KEYWORDS = new Set(['left', 'right', 'top', 'bottom', 'center', 'start', 'end']);

function oracleKeywordPercent(keyword, axis) {
  const t = String(keyword).trim().toLowerCase();
  if (t === 'center') return 0.5;
  if (axis === 'x') {
    if (t === 'left' || t === 'start') return 0;
    if (t === 'right' || t === 'end') return 1;
    return null;
  }
  if (t === 'top' || t === 'start') return 0;
  if (t === 'bottom' || t === 'end') return 1;
  return null;
}

function oracleLengthSpec(len, freeSpace) {
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === '%') return { percent: len.value / 100 };
  const resolved = oracleAdapter.resolveLength(len, { percentBase: freeSpace, viewport: { width: 0, height: 0 } });
  return resolved === null || !Number.isFinite(resolved) ? null : { px: resolved };
}

function oracleAxisSpec(token, axis, freeSpace) {
  const text = String(token).trim();
  const lower = text.toLowerCase();
  if (POSITION_KEYWORDS.has(lower)) {
    const pct = oracleKeywordPercent(lower, axis);
    return pct === null ? null : { percent: pct };
  }
  return oracleLengthSpec(oracleAdapter.parseLength(text), freeSpace);
}

function oracleEdgeSpec(keyword, axis, offsetLen, freeSpace) {
  const basePct = oracleKeywordPercent(keyword, axis);
  if (basePct === null) return null;
  const offset = oracleLengthSpec(offsetLen, freeSpace);
  if (!offset) return null;
  const fromEnd = basePct === 1;
  if (offset.percent !== undefined) return { percent: fromEnd ? 1 - offset.percent : offset.percent };
  return fromEnd ? { percent: 1, px: -offset.px } : { px: offset.px };
}

function oracleSpecsFromCanonical(canonical, freeX, freeY) {
  if (typeof canonical !== 'string' || !canonical.trim()) return null;
  const tokens = splitValueTokens(canonical.trim());
  if (tokens.some((token) => token.endsWith(','))) return null;
  if (tokens.length === 2) {
    const xSpec = oracleAxisSpec(tokens[0], 'x', freeX);
    const ySpec = oracleAxisSpec(tokens[1], 'y', freeY);
    return xSpec && ySpec ? { xSpec, ySpec } : null;
  }
  if (tokens.length !== 3 && tokens.length !== 4) return null;
  let xSpec = null;
  let ySpec = null;
  let i = 0;
  while (i < tokens.length) {
    const keyword = tokens[i].trim().toLowerCase();
    if (keyword === 'center') return null;
    const isX = keyword === 'left' || keyword === 'right';
    const isY = keyword === 'top' || keyword === 'bottom';
    if (!isX && !isY) return null;
    const axis = isX ? 'x' : 'y';
    const free = isX ? freeX : freeY;
    let spec = oracleAxisSpec(keyword, axis, free);
    let consumed = 1;
    if (spec && i + 1 < tokens.length) {
      const offsetLen = oracleAdapter.parseLength(tokens[i + 1]);
      if (offsetLen && offsetLen.unit !== 'auto' && offsetLen.unit !== 'none') {
        spec = oracleEdgeSpec(keyword, axis, offsetLen, free);
        consumed = 2;
      }
    }
    if (!spec) return null;
    if (axis === 'x') {
      if (xSpec) return null;
      xSpec = spec;
    } else {
      if (ySpec) return null;
      ySpec = spec;
    }
    i += consumed;
  }
  return xSpec && ySpec ? { xSpec, ySpec } : null;
}

function oracleSpecForComponent(raw, axis, freeSpace) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (text === '') return null;
  const lower = text.replace(/\s+/g, ' ').toLowerCase();
  if (POSITION_KEYWORDS.has(lower)) {
    const pct = oracleKeywordPercent(lower, axis);
    return pct === null ? 'invalid' : { percent: pct };
  }
  const parts = splitValueTokens(text);
  if (parts.length !== 1) {
    const edge = parts[0] ? parts[0].trim().toLowerCase() : '';
    if (parts.length === 2 && oracleKeywordPercent(edge, axis) !== null) {
      const offsetLen = oracleAdapter.parseLength(parts[1]);
      if (!offsetLen || offsetLen.unit === 'auto' || offsetLen.unit === 'none') return 'invalid';
      return oracleEdgeSpec(edge, axis, offsetLen, freeSpace) || 'invalid';
    }
    return 'invalid';
  }
  const len = oracleAdapter.parseLength(parts[0]);
  if (!len || len.unit === 'auto' || len.unit === 'none') return 'invalid';
  return oracleLengthSpec(len, freeSpace) || 'invalid';
}

function oracleSpecToOffset(spec, freeSpace) {
  const percent = spec && spec.percent !== undefined && spec.percent !== null ? Number(spec.percent) : 0;
  const px = spec && spec.px !== undefined && spec.px !== null ? Number(spec.px) : 0;
  const result = (Number.isFinite(percent) ? percent : 0) * freeSpace + (Number.isFinite(px) ? px : 0);
  return Number.isFinite(result) ? result : 0;
}

function oracleObjectPositionOffsets(position, cw, ch, iw, ih) {
  const freeX = cw - iw;
  const freeY = ch - ih;
  const fallback = { x: freeX / 2, y: freeY / 2 };
  if (position === undefined || position === null) return fallback;
  let specs = null;
  if (Array.isArray(position)) {
    const tokens = position
      .map((t) => (t === undefined || t === null ? '' : String(t)))
      .filter((t) => t.trim() !== '');
    if (tokens.length === 0) return fallback;
    const canonical = oracleAdapter.parseBackgroundPosition(tokens.join(' '));
    specs = canonical === null ? null : oracleSpecsFromCanonical(canonical, freeX, freeY);
  } else if (typeof position === 'object') {
    const xRaw = position.x !== undefined ? position.x : position[0];
    const yRaw = position.y !== undefined ? position.y : position[1];
    const xSpec = oracleSpecForComponent(xRaw, 'x', freeX);
    const ySpec = oracleSpecForComponent(yRaw, 'y', freeY);
    if (xSpec === 'invalid' || ySpec === 'invalid') return fallback;
    return {
      x: xSpec ? oracleSpecToOffset(xSpec, freeX) : freeX / 2,
      y: ySpec ? oracleSpecToOffset(ySpec, freeY) : freeY / 2,
    };
  } else if (typeof position === 'string') {
    const trimmed = position.trim();
    if (!trimmed) return fallback;
    const canonical = oracleAdapter.parseBackgroundPosition(trimmed);
    specs = canonical === null ? null : oracleSpecsFromCanonical(canonical, freeX, freeY);
  } else {
    return fallback;
  }
  if (!specs) return fallback;
  return {
    x: specs.xSpec ? oracleSpecToOffset(specs.xSpec, freeX) : freeX / 2,
    y: specs.ySpec ? oracleSpecToOffset(specs.ySpec, freeY) : freeY / 2,
  };
}

function oracleFitContain(text) {
  const content = { x: 0, y: 0, w: 300, h: 200 };
  const natural = { width: 120, height: 80 };
  const scale = Math.min(content.w / natural.width, content.h / natural.height);
  const w = natural.width * scale;
  const h = natural.height * scale;
  const offsets = oracleObjectPositionOffsets(text, content.w, content.h, w, h);
  const x = content.x + offsets.x;
  const y = content.y + offsets.y;
  const clipW = Math.max(0, Math.min(x + w, content.x + content.w) - Math.max(x, content.x));
  const clipH = Math.max(0, Math.min(y + h, content.y + content.h) - Math.max(y, content.y));
  const visibleRect = {
    x: Math.max(0, Math.min(x, content.x + content.w)),
    y: Math.max(0, Math.min(y, content.y + content.h)),
    w: clipW,
    h: clipH,
  };
  const cropLeft = Math.max(0, content.x - x);
  const cropTop = Math.max(0, content.y - y);
  const cropRight = Math.max(0, x + w - (content.x + content.w));
  const cropBottom = Math.max(0, y + h - (content.y + content.h));
  return {
    fit: 'contain',
    broken: false,
    concreteRect: { x, y, w, h },
    rect: visibleRect,
    visibleRect,
    clipRect: { ...content },
    contentRect: { ...content },
    naturalSize: { ...natural },
    uvFractions: [
      Math.min(1, Math.max(0, cropLeft / w)),
      Math.min(1, Math.max(0, cropTop / h)),
      Math.min(1, Math.max(0, 1 - cropRight / w)),
      Math.min(1, Math.max(0, 1 - cropBottom / h)),
    ],
    crop: { left: cropLeft, top: cropTop, right: cropRight, bottom: cropBottom },
    imageRendering: 'auto',
    sampling: 'linear',
    filter: 'linear',
    paddingBox: null,
    borderRadius: null,
  };
}

function runExpectedCase(entry) {
  if (entry.kind !== 'objectPosition') {
    return withProvider(null, () => runCase(entry));
  }
  const offsets = oracleObjectPositionOffsets(entry.text, 300, 200, 120, 80);
  const offsetsArray = oracleObjectPositionOffsets([entry.text, 'center'], 300, 200, 120, 80);
  const offsetsObject = oracleObjectPositionOffsets({ x: entry.text, y: '25%' }, 300, 200, 120, 80);
  return {
    offsets,
    offsetsArray,
    offsetsObject,
    fit: oracleFitContain(entry.text),
  };
}

test('M548 source surface: exact export lists, no node: imports, LF endings, wasm exports present', () => {
  assert.deepEqual(Object.keys(backgroundGeometry).sort(), [
    'KERNEL_BG_GEOMETRY_SOURCE',
    'MAX_BACKGROUND_TILES',
    'applyBackgroundGeometryToPlan',
    'applyKernelBackgroundGeometryToPlan',
    'backgroundGeometryForNode',
    'conicParamsForLayers',
    'conicParamsFromBackgroundImage',
    'conicProceduralParams',
    'parseBackgroundPositionEntry',
    'parseBackgroundRepeatEntry',
    'parseBackgroundSizeEntry',
    'parsePositionToken',
    'resolveBackgroundGeometry',
    'resolveBackgroundPositionPx',
    'resolveBackgroundSizePx',
    'resolveLayerImageGeometry',
    'resolveLayerTileRects',
  ]);
  assert.deepEqual(Object.keys(imageResources).sort(), [
    'IMAGE_PAGE_BASE',
    'createImageElementLike',
    'createImageEncodingError',
    'createImageResourceLoader',
    'default',
    'extractCssUrlTarget',
    'fetchableImageSourceOf',
    'firstCssUrlTargetOf',
    'intersectImageRects',
    'isEmptyImageSource',
    'isNonFetchableImageValue',
    'normalizeImageDescriptors',
    'normalizeImageRendering',
    'normalizeObjectFitKeyword',
    'resolveImageSource',
    'resolveObjectFitConcrete',
    'resolveObjectPositionOffsets',
    'resolveSvgIntrinsicSize',
  ]);
  for (const rel of [
    '../../src/air-assembly/background-geometry.mjs',
    '../../src/air-assembly/image-resources.mjs',
  ]) {
    const text = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(!text.includes('node:'), `${rel} must not reference node:`);
    assert.ok(!text.includes('\r'), `${rel} must use LF line endings`);
  }
  for (const name of SPY_EXPORT_NAMES) {
    assert.equal(typeof realExports[name], 'function', `wasm missing ${name}`);
  }
});

test('M548 parity: >25 position/size/objectPosition/length inputs bound vs unbound (1e-5 f32 tolerance)', () => {
  assert.ok(PARITY_CASES.length >= 25, `expected >=25 cases, got ${PARITY_CASES.length}`);
  const counts = zeroCounts();
  const spyExports = makeSpyExports(counts);
  const adapter = createValueCoreAdapter({ exports: spyExports, memory: realExports.memory });
  const binding = { exports: spyExports, memory: realExports.memory };
  const expectedResults = PARITY_CASES.map((entry) => runExpectedCase(entry));

  // Unbound with explicit null provider: image-resources object-position fails
  // closed with ValueCoreAdapterError (no JS parser fallback); background-geometry
  // entry/px paths keep their JS oracle with zero kernel calls.
  withProvider(null, () => {
    const start = totalSpyCount(counts);
    for (let i = 0; i < PARITY_CASES.length; i += 1) {
      if (PARITY_CASES[i].kind === 'objectPosition') {
        assert.throws(() => runCase(PARITY_CASES[i]), isUnboundValueCoreError);
        assert.throws(
          () => resolveObjectPositionOffsets(PARITY_CASES[i].text, 300, 200, 120, 80),
          (err) => isUnboundValueCoreError(err) && err.operation === 'parseBackgroundPosition',
        );
      } else {
        assertParity(runCase(PARITY_CASES[i]), expectedResults[i], `unbound-null[${i}]`);
      }
    }
    assert.equal(totalSpyCount(counts) - start, 0, 'unbound run must not call kernel parse exports');
  });

  // Unbound with a provider function returning null: same fail-closed behavior, zero kernel calls.
  withProvider(() => null, () => {
    const start = totalSpyCount(counts);
    for (let i = 0; i < PARITY_CASES.length; i += 1) {
      if (PARITY_CASES[i].kind === 'objectPosition') {
        assert.throws(() => runCase(PARITY_CASES[i]), isUnboundValueCoreError);
      } else {
        assertParity(runCase(PARITY_CASES[i]), expectedResults[i], `provider-null[${i}]`);
      }
    }
    assert.equal(totalSpyCount(counts) - start, 0, 'null-returning provider must not call kernel');
  });

  // Bound via adapter instance created from spy-wrapped exports.
  withProvider(adapter, () => {
    const start = totalSpyCount(counts);
    for (let i = 0; i < PARITY_CASES.length; i += 1) {
      const label = `${PARITY_CASES[i].kind}(${PARITY_CASES[i].text})`;
      assertParity(runCase(PARITY_CASES[i]), expectedResults[i], label);
    }
    assert.ok(
      totalSpyCount(counts) - start > 0,
      'bound run through adapter provider must call kernel parse exports',
    );
  });

  // Bound via { exports, memory } binding object (exercises lazy resolveValueCoreAdapter caching).
  counts.air_style_value_parse_background_position = 0;
  counts.air_style_value_parse_background_size = 0;
  counts.air_style_value_parse_length = 0;
  withProvider(binding, () => {
    for (let i = 0; i < PARITY_CASES.length; i += 1) {
      const label = `binding:${PARITY_CASES[i].kind}(${PARITY_CASES[i].text})`;
      assertParity(runCase(PARITY_CASES[i]), expectedResults[i], label);
    }
  });
  assert.ok(counts.air_style_value_parse_background_position > 0, 'background-position kernel called');
  assert.ok(counts.air_style_value_parse_background_size > 0, 'background-size kernel called');
  assert.ok(counts.air_style_value_parse_length > 0, 'length kernel called');
});

// Hand-derived CSS spec literals for the object-position cases in
// PARITY_CASES: free space 180 x 120 on a 300x200 area with a 120x80 concrete
// object; percentages scale by free space, em/rem/ch resolve at 16px defaults
// and vw/vh resolve to 0 at the zero viewport. Invalid CSS falls back to
// centered (50% 50%).
test('M548 object-position spec literals: CSS percentage formula on a 300x200 area', () => {
  const literals = [
    ['left top', { x: 0, y: 0 }],
    ['center', { x: 90, y: 60 }],
    ['right 10px bottom 20%', { x: 170, y: 96 }],
    ['left 10px top 20%', { x: 10, y: 24 }],
    ['right 5% bottom', { x: 171, y: 120 }],
    ['20% 30%', { x: 36, y: 36 }],
    ['10px 20px', { x: 10, y: 20 }],
    ['2em 1rem', { x: 32, y: 16 }],
    ['5vw 10vh', { x: 0, y: 0 }],
    ['calc(100% - 20px) 10px', { x: 160, y: 10 }],
    ['clamp(5px, 2vw, 20px) min(10%, 1em)', { x: 5, y: 12 }],
    ['left 10px right 20px', { x: 90, y: 60 }],
    ['invalid-object-position', { x: 90, y: 60 }],
  ];
  withProvider(boundCoreAdapter, () => {
    for (const [text, expected] of literals) {
      assertParity(
        resolveObjectPositionOffsets(text, 300, 200, 120, 80),
        expected,
        `objectPosition literal ${JSON.stringify(text)}`,
      );
    }
  });
});

test('M548 routing: inner parseLength calls and canonical memo bypass route through adapter when bound', () => {
  const counts = zeroCounts();
  const spyExports = makeSpyExports(counts);
  const binding = { exports: spyExports, memory: realExports.memory };

  const geometryEntries = [
    [
      ['background-size', '10px 20%, auto'],
      ['background-position', 'left 10px top 20%, right 5% bottom'],
      ['background-repeat', 'no-repeat, repeat'],
      ['padding', '1em 2rem'],
      ['border-width', '5% 10px'],
    ],
    [
      ['background-size', 'cover'],
      ['background-position', 'center'],
      ['padding', '2vw 3vh'],
      ['border-top-width', '0.5rem'],
    ],
  ];

  for (const entries of geometryEntries) {
    const effective = effectiveOf(entries);
    const unbound = withProvider(null, () => resolveBackgroundGeometry(effective, { layerCount: 2, ...CTX }));
    const bound = withProvider(binding, () => resolveBackgroundGeometry(effective, { layerCount: 2, ...CTX }));
    assertParity(bound, unbound, `resolveBackgroundGeometry(${JSON.stringify(entries)})`);
    const resolver = {
      _lookupSideEntry: () => ({ effective, fontSize: CTX.fontSize, rootFontSizeForChildren: CTX.rootFontSize }),
    };
    const nodeUnbound = withProvider(null, () => backgroundGeometryForNode(resolver, {}, null, { layerCount: 2, viewport: CTX.viewport }));
    const nodeBound = withProvider(binding, () => backgroundGeometryForNode(resolver, {}, null, { layerCount: 2, viewport: CTX.viewport }));
    assertParity(nodeBound, nodeUnbound, 'backgroundGeometryForNode');
    // Routing background-position/length inside resolveObjectFitConcrete fails closed unbound.
    assert.throws(
      () => withProvider(null, () => resolveObjectFitConcrete({
        fit: 'contain',
        position: entries[0][1],
        contentRect: { x: 0, y: 0, w: 300, h: 200 },
        natural: { width: 120, height: 80 },
      })),
      isUnboundValueCoreError,
    );
  }

  // Insets exercise parseLength on em/rem/%/px/vw/vh tokens via lengthFromToken.
  assert.ok(counts.air_style_value_parse_length > 0, 'inset length tokens must call kernel parseLength');
  assert.ok(counts.air_style_value_parse_background_size > 0);
  assert.ok(counts.air_style_value_parse_background_position > 0);

  // Pre-populate the unbound oracle canonical caches, then confirm bound calls still
  // reach the kernel on every call and unbound calls afterwards stay oracle-correct.
  const text = 'right 7px bottom 13px';
  const oracleEntry = withProvider(null, () => parseBackgroundPositionEntry(text));
  counts.air_style_value_parse_background_position = 0;
  withProvider(binding, () => {
    const first = parseBackgroundPositionEntry(text);
    const second = parseBackgroundPositionEntry(text);
    assertParity(first, oracleEntry, 'memo-bypass-first');
    assertParity(second, oracleEntry, 'memo-bypass-second');
  });
  assert.ok(
    counts.air_style_value_parse_background_position >= 2,
    `expected kernel parse on every bound call despite memo, got ${counts.air_style_value_parse_background_position}`,
  );
  assertParity(withProvider(null, () => parseBackgroundPositionEntry(text)), oracleEntry, 'unbound-after-bound');

  // image-resources component objects go straight to parseLength (not background-position).
  // Unbound now fails closed with ValueCoreAdapterError on parseLength instead of JS fallback.
  counts.air_style_value_parse_length = 0;
  counts.air_style_value_parse_background_position = 0;
  const comp = { x: 'calc(10px + 5%)', y: '2em' };
  const startUnbound = totalSpyCount(counts);
  withProvider(null, () => {
    assert.throws(
      () => resolveObjectPositionOffsets(comp, 300, 200, 120, 80),
      (err) => isUnboundValueCoreError(err) && err.operation === 'parseLength',
    );
  });
  assert.equal(totalSpyCount(counts) - startUnbound, 0, 'unbound component failure must not call kernel');
  const objExpected = oracleObjectPositionOffsets(comp, 300, 200, 120, 80);
  const objBound = withProvider(binding, () => resolveObjectPositionOffsets(comp, 300, 200, 120, 80));
  assertParity(objBound, objExpected, 'objectPosition-component');
  assert.ok(counts.air_style_value_parse_length >= 2, 'component lengths must route through kernel parseLength');
  assert.equal(counts.air_style_value_parse_background_position, 0, 'component path does not parse whole-string position');

  // Layer image geometry exported entry also routes size/position strings via adapter.
  const geomUnbound = withProvider(null, () => resolveLayerImageGeometry(BOX, { size: '10px 20%', position: 'left 10px top 20%', repeat: 'no-repeat' }, {}, NATURAL, CTX));
  const geomBound = withProvider(binding, () => resolveLayerImageGeometry(BOX, { size: '10px 20%', position: 'left 10px top 20%', repeat: 'no-repeat' }, {}, NATURAL, CTX));
  assertParity(geomBound, geomUnbound, 'resolveLayerImageGeometry');
});

test('M548 adapter surface: parseObjectPosition canonical text and parseGradient records (CSS literals)', () => {
  // Neither target file calls adapter parseObjectPosition or parseGradient
  // directly (object-position offsets need 4-value <position> via
  // parseBackgroundPosition, and gradient layers stay in
  // parseBackgroundImageLayers); verify the adapter methods themselves on the
  // same wasm module against hand-written CSS spec literals.
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });
  const canonicalObjectPositions = [
    ['left top', 'left top'],
    ['center', 'center center'],
    ['20% 30%', '20% 30%'],
    ['10px 20px', '10px 20px'],
    ['left 10px', 'left 10px'],
    ['bogus value', null],
  ];
  for (const [text, expected] of canonicalObjectPositions) {
    assert.deepEqual(adapter.parseObjectPosition(text), expected, `parseObjectPosition(${text})`);
  }
  const red = { r: 1, g: 0, b: 0, a: 1 };
  const blue = { r: 0, g: 0, b: 1, a: 1 };
  assertParity(
    adapter.parseGradient('linear-gradient(red, blue)'),
    { type: 'linear', angle: null, stops: [{ color: red, position: null }, { color: blue, position: null }] },
    'parseGradient(linear-gradient(red, blue))',
  );
  assertParity(
    adapter.parseGradient('linear-gradient(45deg, red 10%, blue 90%)'),
    { type: 'linear', angle: 45, stops: [{ color: red, position: 0.1 }, { color: blue, position: 0.9 }] },
    'parseGradient(linear-gradient(45deg, red 10%, blue 90%))',
  );
  assertParity(
    adapter.parseGradient('radial-gradient(circle, red, blue)'),
    { type: 'radial', descriptor: 'circle', stops: [{ color: red, position: null }, { color: blue, position: null }] },
    'parseGradient(radial-gradient(circle, red, blue))',
  );
  assert.equal(adapter.parseGradient('not-a-gradient'), null, 'parseGradient rejects non-gradient text');
});

test('M548 fail-closed: status 11 on parseBackgroundPosition raises ValueCoreAdapterError (no fallback, no cache hit)', () => {
  // Warm unbound cache first — a cached canonical string must never hide a kernel fault.
  const warm = 'left 10px top 20%';
  const warmEntry = withProvider(null, () => parseBackgroundPositionEntry(warm));
  assert.notDeepEqual(warmEntry, { x: { type: 'length', length: { value: 0, unit: '%' } }, y: { type: 'length', length: { value: 0, unit: '%' } } });

  const spyExports = makeFaultExports('air_style_value_parse_background_position', () => 11);
  const adapter = createValueCoreAdapter({ exports: spyExports, memory: realExports.memory });
  const isOob = (err) => err instanceof ValueCoreAdapterError
    && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
    && err.status === 11;

  withProvider(adapter, () => {
    assert.throws(() => parseBackgroundPositionEntry(warm), isOob);
    assert.throws(() => parseBackgroundPositionEntry('center'), isOob);
    assert.throws(() => parsePositionToken('left'), isOob);
    assert.throws(() => resolveBackgroundPositionPx(warm, AREA, IMAGE, CTX), isOob);
    assert.throws(() => resolveLayerImageGeometry(BOX, { size: 'cover', position: warm }, {}, NATURAL, CTX), isOob);
    assert.throws(
      () => resolveBackgroundGeometry(effectiveOf([['background-position', warm]]), { layerCount: 1, ...CTX }),
      isOob,
    );
    assert.throws(() => resolveObjectPositionOffsets(warm, 300, 200, 120, 80), isOob);
    assert.throws(() => resolveObjectPositionOffsets(['left', 'top'], 300, 200, 120, 80), isOob);
    assert.throws(
      () => resolveObjectFitConcrete({
        fit: 'cover',
        position: warm,
        contentRect: { x: 0, y: 0, w: 300, h: 200 },
        natural: { width: 120, height: 80 },
      }),
      isOob,
    );
    // CSS-invalid input (kernel status 2) still follows the normal fallback path — only faults throw.
  });

  const invalidCounts = zeroCounts();
  const invalidSpy = makeSpyExports(invalidCounts);
  withProvider({ exports: invalidSpy, memory: realExports.memory }, () => {
    const invalidPos = resolveObjectPositionOffsets('totally invalid css', 300, 200, 120, 80);
    assert.deepEqual(invalidPos, { x: 90, y: 60 }, 'CSS-invalid position still falls back to centered');
    assert.equal(
      invalidCounts.air_style_value_parse_background_position,
      1,
      'CSS-invalid position must be rejected by the kernel (returned null), not the JS oracle',
    );
  });
});

test('M548 fail-closed: status 11 on parseBackgroundSize raises ValueCoreAdapterError (no fallback geometry)', () => {
  const warm = 'cover';
  withProvider(null, () => parseBackgroundSizeEntry(warm));

  const spyExports = makeFaultExports('air_style_value_parse_background_size', () => 11);
  const binding = { exports: spyExports, memory: realExports.memory };
  const isOob = (err) => err instanceof ValueCoreAdapterError
    && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
    && err.status === 11;

  withProvider(binding, () => {
    assert.throws(() => parseBackgroundSizeEntry(warm), isOob);
    assert.throws(() => resolveBackgroundSizePx('10px 20%', AREA, NATURAL, CTX), isOob);
    assert.throws(() => resolveLayerImageGeometry(BOX, { size: '10px 20%', position: 'center' }, {}, NATURAL, CTX), isOob);
    assert.throws(
      () => resolveBackgroundGeometry(effectiveOf([['background-size', '10px 20%']]), { layerCount: 1, ...CTX }),
      isOob,
    );
  });
});

test('M548 fail-closed: status 11 or throw on parseLength raises ValueCoreAdapterError out of insets and offsets', () => {
  const spyExports = makeFaultExports('air_style_value_parse_length', () => 11);
  const binding = { exports: spyExports, memory: realExports.memory };
  const isOob = (err) => err instanceof ValueCoreAdapterError
    && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
    && err.status === 11;

  withProvider(binding, () => {
    assert.throws(() => parsePositionToken('10px'), isOob);
    assert.throws(
      () => resolveBackgroundGeometry(
        effectiveOf([['background-repeat', 'no-repeat'], ['border-top-width', '2em']]),
        { layerCount: 1, ...CTX },
      ),
      isOob,
    );
    assert.throws(() => resolveObjectPositionOffsets({ x: '2em', y: '10px' }, 300, 200, 120, 80), isOob);
    assert.throws(() => resolveObjectPositionOffsets('left calc(10px + 5%) top 20px', 300, 200, 120, 80), isOob);
  });

  const throwingExports = makeFaultExports('air_style_value_parse_length', () => { throw new Error('kernel length trap'); });
  withProvider({ exports: throwingExports, memory: realExports.memory }, () => {
    assert.throws(
      () => resolveObjectPositionOffsets({ x: '2em', y: '10px' }, 300, 200, 120, 80),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    );
  });
});

test('M548 cleanup: provider restored to bound adapter between tests and pre-test value after all tests', () => {
  assert.equal(getValueCoreAdapterProvider(), boundCoreAdapter);
  assert.equal(typeof boundCoreAdapter.parseBackgroundPosition, 'function');
  assert.equal(typeof boundCoreAdapter.parseBackgroundSize, 'function');
  assert.equal(typeof boundCoreAdapter.parseLength, 'function');
});
