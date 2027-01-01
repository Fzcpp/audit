/**
 * KT22 kernel-only verification: SVG kernel shape/path basic geometry
 * conversion exports on the committed unified core
 * `crates/audit-core/dist/audit_core.wasm` (322 exports, ABI 5).
 *
 * Exercises only Rust kernel / facade / adapter paths over the committed
 * dist wasm — no `values.mjs`, no `resolver.mjs`, no `StyleResolver`:
 *   - `air_svg_query_*` geometry helpers through `svg-query.mjs`
 *     `createSvgQueryKernelAdapter` (parseViewBox, parseSvgLengthAttr,
 *     parseCssLengthPx, intrinsicSizeOf, aspectRatioOf, cssWidthPxOf) and
 *     direct wasm calls over the SVGQ request blob;
 *   - `air_svg_*` shape serialization (`path`/`rect`/`circle`/`ellipse`/
 *     `polygon`/`polyline`/`line`) through `svg-core-adapter.mjs` and
 *     `svg-serialize.mjs`, including nested viewport transform baking;
 *   - `air_style_value_parse_clip_path` basic-shape geometry (polygon /
 *     inset / circle / ellipse, fill rules, calc expressions, geometry-box
 *     refBox) through `value-core-adapter.mjs`, with raw wasm record
 *     offsets cross-checked directly;
 *   - `air_style_value_parse_transform` / `_parse_color` /
 *     `_parse_transition_shorthand` concrete matrix / RGBA / easing values;
 *   - fail-closed negative cases with fault-injected export wrappers (typed
 *     errors / non-zero statuses, never silent success).
 *
 * Known kernel bug (filed as a finding, since fixed): the kernel previously
 * rejected `circle(calc(50% - 4px))` (valid per CSS Values; percent-minus-length
 * is not provably negative) while accepting `circle(calc(10px + 2px))`. The
 * committed kernel now accepts the spec-valid calc radii and still fails closed
 * on provably-negative radii.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createSvgQueryKernelAdapter,
  configureSvgQueryKernel,
  clearSvgQueryKernel,
  getSvgQueryKernel,
  encodeSvgQueryRequest,
  SVG_QUERY_OP,
  SVG_QUERY_STATUS,
  SVG_QUERY_NO_STRING,
  svgIntrinsicSizeOf,
  svgAspectRatioOf,
  svgCssWidthPxOf,
} from '../../src/air-svg/svg-query.mjs';
import {
  createSvgCoreAdapter,
  configureSvgCore,
  clearConfiguredSvgCore,
  getConfiguredSvgCore,
  SVG_CORE_ERROR,
  SVG_CORE_CAP_SVG,
} from '../../src/air-svg/svg-core-adapter.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { packSvg1 } from '../../src/air-svg/svg1-packer.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createValueCoreAdapter,
  setValueCoreAdapterProvider,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  VALUE_CORE_ADAPTER_ERROR,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createInlineCoreAdapter,
  setInlineCoreAdapterProvider,
  getInlineCoreAdapterProvider,
  INLINE_CORE_ADAPTER_ERROR,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const coreBytes = new Uint8Array(readFileSync(CORE_WASM_URL));
const coreModule = new WebAssembly.Module(coreBytes);
const coreExports = new WebAssembly.Instance(coreModule, {}).exports;

const F32_TOL = 1e-4;
const encoder = new TextEncoder();

function freshExports() {
  return new WebAssembly.Instance(coreModule, {}).exports;
}

function near(actual, expected, tol = F32_TOL, label = '') {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} +/- ${tol}, got ${actual}`,
  );
}

function approxArray(actual, expected, tol = F32_TOL, label = '') {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    near(actual[i], expected[i], tol, `${label}[${i}]`);
  }
}

function vnode(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    _tagLower: String(tag).toLowerCase(),
    _attrs: new Map(Object.entries(attrs)),
    childNodes: children,
    parentNode: null,
    style: {},
  };
  for (const child of children) child.parentNode = node;
  return node;
}

function len(value, unit) {
  return { type: 'length', value, unit };
}

function kw(value) {
  return { type: 'keyword', value };
}

function stageStyleText(exports, text) {
  const encoded = encoder.encode(text);
  const ptr = exports.air_style_input_ensure(encoded.length) >>> 0;
  assert.notEqual(ptr, 0, `air_style_input_ensure(${encoded.length}) returned 0`);
  new Uint8Array(exports.memory.buffer, ptr, encoded.length).set(encoded);
  return { ptr, len: encoded.length };
}

// Run one SVGQ request word stream through the raw `air_svg_query_*` exports.
// Views are rebuilt from the live buffer after every call that may grow memory.
function runSvgQueryRaw(exports, op, args, strings, flags = 0) {
  const words = encodeSvgQueryRequest(op, flags, args, strings);
  const byteLen = words.length * 4;
  const ptr = exports.air_svg_query_input_ensure(byteLen) >>> 0;
  assert.notEqual(ptr, 0, 'air_svg_query_input_ensure must return a non-null pointer');
  let view = new DataView(exports.memory.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(ptr + i * 4, words[i] >>> 0, true);
  const status = exports.air_svg_query_run(ptr, words.length) >>> 0;
  const lastStatus = exports.air_svg_query_last_status() >>> 0;
  const len = exports.air_svg_query_output_len() >>> 0;
  let bytes = new Uint8Array(0);
  if (len > 0) {
    const outPtr = exports.air_svg_query_output_ptr() >>> 0;
    assert.notEqual(outPtr, 0, 'output pointer must be non-null with non-zero length');
    // Fresh view AFTER the call: memory.buffer may have been replaced by growth.
    bytes = new Uint8Array(exports.memory.buffer, outPtr, len).slice();
  }
  return { status, lastStatus, len, bytes };
}

function f64Words(n) {
  const scratch = new ArrayBuffer(8);
  new DataView(scratch).setFloat64(0, n, true);
  return [new DataView(scratch).getUint32(0, true), new DataView(scratch).getUint32(4, true)];
}

const queryAdapter = createSvgQueryKernelAdapter(coreExports, coreExports.memory);
const valueAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const svgAdapter = createSvgCoreAdapter({
  core: { exports: coreExports, memory: coreExports.memory, capabilities: coreExports.air_core_capabilities() },
});

// ---------------------------------------------------------------------------
// 1. Module/ABI surface of the committed dist core (kernel-only)
// ---------------------------------------------------------------------------

test('KT22 core surface: 325 exports, 0 imports, ABI 5, CAP_SVG, SVG/query/value/inline ABI 1', () => {
  assert.ok(coreBytes.length > 1024 && coreBytes.length < 16 * 1024 * 1024, 'committed dist wasm non-empty size sanity');
  assert.deepEqual(Array.from(coreBytes.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  assert.deepEqual(WebAssembly.Module.imports(coreModule), [], 'wasm32 core must have 0 imports');
  const exportNames = WebAssembly.Module.exports(coreModule).map((entry) => entry.name);
  assert.equal(exportNames.length, 325, 'dist core export count');
  for (const required of [
    'air_core_abi_version',
    'air_core_capabilities',
    'air_svg_abi_version',
    'air_svg_session_new',
    'air_svg_set_input',
    'air_svg_serialize',
    'air_svg_query_abi_version',
    'air_svg_query_run',
    'air_style_value_abi_version',
    'air_style_value_parse_clip_path',
    'air_style_value_parse_transform',
    'air_style_value_parse_color',
    'air_style_value_parse_transition_shorthand',
  ]) {
    assert.ok(exportNames.includes(required), `dist core must export ${required}`);
  }
  assert.ok(exportNames.some((n) => n.startsWith('air_style_extras_')), 'M591 extras exports present in this wasm');
  assert.equal(coreExports.air_core_abi_version(), 5, 'unified core ABI 5');
  assert.equal(coreExports.air_core_capabilities() >>> 0, 0x7ffffffe, 'dist capability mask');
  assert.equal((coreExports.air_core_capabilities() & SVG_CORE_CAP_SVG) >>> 0, SVG_CORE_CAP_SVG);
  assert.equal(coreExports.air_svg_abi_version(), 1);
  assert.equal(coreExports.air_svg_query_abi_version(), 1);
  assert.equal(coreExports.air_style_value_abi_version(), 1);
  assert.equal(coreExports.air_style_inline_abi_version(), 1);
  assert.equal(Object.isFrozen(coreExports), true, 'wasm exports table is frozen');
  assert.equal(Object.getOwnPropertyDescriptor(coreExports, 'air_svg_serialize').writable, false);

  // The public ABI-5 loader produces a handle accepted by the SVG adapter.
  const loaded = loadCoreWasm({ wasmBytes: coreBytes.slice(), abi: 5 });
  assert.deepEqual(Object.keys(loaded).sort(), ['capabilities', 'exports', 'memory']);
  assert.equal(loaded.capabilities >>> 0, 0x7ffffffe);
  const loadedAdapter = createSvgCoreAdapter({ core: loaded });
  assert.equal(loadedAdapter.backend, 'unified-core');
  assert.equal(loadedAdapter.coreAbiVersion, 5);
  assert.equal(
    loadedAdapter.serializeSvgNode(vnode('svg', { viewBox: '0 0 10 10' }, [vnode('rect', { width: '4', height: '5' })])),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10"><rect width="4" height="5"/></svg>',
  );
});

// ---------------------------------------------------------------------------
// 2. viewBox / SVG length / CSS length geometry (direct wasm + adapter)
// ---------------------------------------------------------------------------

test('KT22 parseViewBox geometry: exact f64 rectangle values and fail-closed malformed inputs', () => {
  assert.deepEqual(queryAdapter.parseViewBox('0 0 24 24'), { minX: 0, minY: 0, width: 24, height: 24 });
  assert.deepEqual(queryAdapter.parseViewBox('-10.5 2.25 100 50'), { minX: -10.5, minY: 2.25, width: 100, height: 50 });
  assert.deepEqual(queryAdapter.parseViewBox('0,0, 300 150'), { minX: 0, minY: 0, width: 300, height: 150 });
  // Malformed inputs fail closed with null (never a partially parsed box).
  for (const bad of ['0 0 0 10', '0 0 10 -1', '0 0 300 150 1', '0 0 300', '', 'NaN 0 10 10']) {
    assert.equal(queryAdapter.parseViewBox(bad), null, `viewBox ${JSON.stringify(bad)} must fail closed`);
  }

  // Direct raw wasm call: SVGQ op 6 output layout = u32 present, f64 minX,
  // f64 minY, f64 width, f64 height (36 bytes).
  const r = runSvgQueryRaw(coreExports, SVG_QUERY_OP.PARSE_VIEW_BOX, [0], ['-10.5 2.25 100 50']);
  assert.equal(r.status, SVG_QUERY_STATUS.OK);
  assert.equal(r.lastStatus, SVG_QUERY_STATUS.OK);
  assert.equal(r.len, 36);
  const view = new DataView(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength);
  assert.equal(view.getUint32(0, true), 1, 'present flag');
  near(view.getFloat64(4, true), -10.5, 1e-9, 'minX');
  near(view.getFloat64(12, true), 2.25, 1e-9, 'minY');
  near(view.getFloat64(20, true), 100, 1e-9, 'width');
  near(view.getFloat64(28, true), 50, 1e-9, 'height');
});

test('KT22 SVG/CSS length geometry: positive-only attr lengths and rem/em scaling', () => {
  // parseSvgLengthAttr: /^(\d+\.?\d*|\.\d+)(?:px)?$/ positive finite only.
  assert.equal(queryAdapter.parseSvgLengthAttr('304px'), 304);
  assert.equal(queryAdapter.parseSvgLengthAttr(' 12.5px '), 12.5);
  assert.equal(queryAdapter.parseSvgLengthAttr('.5'), 0.5);
  assert.equal(queryAdapter.parseSvgLengthAttr('304.'), 304);
  for (const bad of ['0', '0px', '-3', '1e2', '+3', '1em', '304PX', '12.5 px', '']) {
    assert.equal(queryAdapter.parseSvgLengthAttr(bad), null, `svg length ${JSON.stringify(bad)} must fail closed`);
  }

  // parseCssLengthPx: px literal; rem/em scaled by positive finite root font size.
  assert.equal(queryAdapter.parseCssLengthPx('10px'), 10);
  assert.equal(queryAdapter.parseCssLengthPx('10'), 10);
  assert.equal(queryAdapter.parseCssLengthPx('2rem', 16), 32);
  assert.equal(queryAdapter.parseCssLengthPx('2.5rem', 20), 50);
  assert.equal(queryAdapter.parseCssLengthPx('1.5em', 16), 24);
  assert.equal(queryAdapter.parseCssLengthPx('2rem', 0), null, 'zero root font size fails closed');
  assert.equal(queryAdapter.parseCssLengthPx('2rem', -1), null, 'negative root font size fails closed');
  assert.equal(queryAdapter.parseCssLengthPx('2rem'), null, 'rem without root font size fails closed');
  assert.equal(queryAdapter.parseCssLengthPx('50%', 16), null, 'percent is not a definite px length');
  assert.equal(queryAdapter.parseCssLengthPx('0px', 16), null, 'zero length rejected');

  // Direct raw wasm call: SVGQ op 8 output layout = u32 present, f64 value.
  const [lo, hi] = f64Words(16);
  const r = runSvgQueryRaw(coreExports, SVG_QUERY_OP.PARSE_CSS_LENGTH_PX, [0, 1, lo, hi], ['2rem']);
  assert.equal(r.status, SVG_QUERY_STATUS.OK);
  assert.equal(r.len, 12);
  const view = new DataView(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength);
  assert.equal(view.getUint32(0, true), 1);
  near(view.getFloat64(4, true), 32, 1e-9, '2rem @16');
});

// ---------------------------------------------------------------------------
// 3. Intrinsic size / aspect ratio / CSS width channel precedence
// ---------------------------------------------------------------------------

test('KT22 intrinsic size and aspect ratio geometry: viewBox ratio derivation and authored pairs', () => {
  // Both authored axes win over the viewBox.
  assert.deepEqual(queryAdapter.intrinsicSizeOf({ width: '120px', height: '80', viewbox: '0 0 300 150' }), { width: 120, height: 80 });
  // One authored axis rescales the other through the viewBox aspect (SVG2 §5.7).
  assert.deepEqual(queryAdapter.intrinsicSizeOf({ width: '120px', viewbox: '0 0 300 150' }), { width: 120, height: 60 });
  assert.deepEqual(queryAdapter.intrinsicSizeOf({ height: '75px', viewbox: '0 0 300 150' }), { width: 150, height: 75 });
  // viewBox-only yields the viewBox size; percent widths are not absolute.
  assert.deepEqual(queryAdapter.intrinsicSizeOf({ viewbox: '0 0 300 150' }), { width: 300, height: 150 });
  assert.deepEqual(queryAdapter.intrinsicSizeOf({ width: '50%', viewbox: '0 0 300 150' }), { width: 300, height: 150 });
  // Authored pair with no viewBox.
  assert.deepEqual(queryAdapter.intrinsicSizeOf({ width: '120px', height: '80px' }), { width: 120, height: 80 });
  // No usable pair fails closed with null.
  assert.equal(queryAdapter.intrinsicSizeOf({}), null);
  assert.equal(queryAdapter.intrinsicSizeOf({ width: '120px' }), null);
  assert.equal(queryAdapter.intrinsicSizeOf({ viewbox: '0 0 0 10' }), null);

  // Aspect ratio: viewBox wins; otherwise the authored pair.
  assert.deepEqual(queryAdapter.aspectRatioOf({ viewbox: '0 0 16 9' }), { width: 16, height: 9 });
  assert.deepEqual(queryAdapter.aspectRatioOf({ width: '120px', height: '80px' }), { width: 120, height: 80 });
  assert.deepEqual(queryAdapter.aspectRatioOf({ width: '120px', viewbox: '0 0 300 150' }), { width: 300, height: 150 });
  assert.equal(queryAdapter.aspectRatioOf({ width: '50%', height: '25%' }), null, 'percent axes carry no ratio');
  assert.equal(queryAdapter.aspectRatioOf({ width: '120px' }), null, 'single axis without viewBox carries no ratio');
  assert.equal(queryAdapter.aspectRatioOf({ viewbox: '0 0 0 10' }), null);

  // Direct raw wasm call: SVGQ op 4 intrinsic size layout = u32 present, f64 w, f64 h.
  const r = runSvgQueryRaw(
    coreExports,
    SVG_QUERY_OP.INTRINSIC_SIZE,
    [SVG_QUERY_NO_STRING, SVG_QUERY_NO_STRING, 0],
    ['0 0 300 150'],
  );
  assert.equal(r.status, SVG_QUERY_STATUS.OK);
  assert.equal(r.len, 20);
  const view = new DataView(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength);
  assert.equal(view.getUint32(0, true), 1);
  near(view.getFloat64(4, true), 300, 1e-9, 'intrinsic width');
  near(view.getFloat64(12, true), 150, 1e-9, 'intrinsic height');
});

test('KT22 cssWidthPxOf channel precedence: record / string / number / inline px-rem-em resolution', () => {
  // Record channel (PX unit 0, value 123.5).
  assert.deepEqual(queryAdapter.cssWidthPxOf([{ kind: 'record', unit: 0, value: 123.5 }], 16), { kind: 'px', value: 123.5 });
  // Record channel EM (unit 3) and REM (unit 4) scale by root font size.
  assert.deepEqual(queryAdapter.cssWidthPxOf([{ kind: 'record', unit: 3, value: 2 }], 16), { kind: 'px', value: 32 });
  assert.deepEqual(queryAdapter.cssWidthPxOf([{ kind: 'record', unit: 4, value: 2.5 }], 10), { kind: 'px', value: 25 });
  // String and inline channels.
  assert.deepEqual(queryAdapter.cssWidthPxOf([{ kind: 'string', value: '2rem' }], 16), { kind: 'px', value: 32 });
  assert.deepEqual(queryAdapter.cssWidthPxOf([{ kind: 'inline', value: '12.5px' }], 16), { kind: 'px', value: 12.5 });
  // Raw number channel.
  assert.deepEqual(queryAdapter.cssWidthPxOf([{ kind: 'number', value: 304 }], 16), { kind: 'px', value: 304 });
  // AUTO/NONE record skips to the next channel (unit 7 = AUTO).
  assert.deepEqual(
    queryAdapter.cssWidthPxOf([{ kind: 'record', unit: 7, value: 0 }, { kind: 'string', value: '10px' }], 16),
    { kind: 'px', value: 10 },
  );
  assert.deepEqual(
    queryAdapter.cssWidthPxOf([{ kind: 'record', unit: 7, value: 0 }, { kind: 'inline', value: '2em' }], 10),
    { kind: 'px', value: 20 },
  );
  // Percent and auto strings stop as unconvertible; no channel yields none.
  assert.deepEqual(queryAdapter.cssWidthPxOf([{ kind: 'string', value: '50%' }], 16), { kind: 'unconvertible', value: null });
  assert.deepEqual(queryAdapter.cssWidthPxOf([{ kind: 'record', unit: 7, value: 0 }], 16), { kind: 'none', value: null });

  // Direct raw wasm call: SVGQ op 9 output layout = u32 kind (1=px), f64 value.
  const [rlo, rhi] = f64Words(16);
  const r = runSvgQueryRaw(
    coreExports,
    SVG_QUERY_OP.CSS_WIDTH_PX,
    [1, 1, rlo, rhi, 1, 0, 0],
    ['2rem'],
  );
  assert.equal(r.status, SVG_QUERY_STATUS.OK);
  assert.equal(r.len, 12);
  const view = new DataView(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength);
  assert.equal(view.getUint32(0, true), 1, 'px kind');
  near(view.getFloat64(4, true), 32, 1e-9, 'css width 2rem @16');
});

test('KT22 public svg-query helpers route through the configured kernel and restore cleanly', () => {
  const prevKernel = getSvgQueryKernel();
  configureSvgQueryKernel(queryAdapter);
  try {
    assert.equal(getSvgQueryKernel(), queryAdapter, 'query kernel installed');
    const sized = { nodeType: 1, _attrs: new Map([['viewbox', '0 0 300 150'], ['width', '120px']]) };
    assert.deepEqual(svgIntrinsicSizeOf(sized), { width: 120, height: 60 });
    const ratio = { nodeType: 1, _attrs: new Map([['viewbox', '0 0 16 9']]) };
    assert.deepEqual(svgAspectRatioOf(ratio), { width: 16, height: 9 });
    const mk = (style) => ({ nodeType: 1, _attrs: new Map(), childNodes: [], style });
    assert.deepEqual(svgCssWidthPxOf(mk({ width: '2.5rem' }), { rootFontSize: 10 }), { kind: 'px', value: 25 });
    assert.deepEqual(svgCssWidthPxOf(mk({ width: '12.5px' }), { rootFontSize: 16 }), { kind: 'px', value: 12.5 });
    assert.deepEqual(svgCssWidthPxOf(mk({ width: '50%' }), { rootFontSize: 16 }), { kind: 'unconvertible', value: null });
    assert.deepEqual(
      svgCssWidthPxOf(mk({}), { rootFontSize: 16, resolveStyle: () => ({ width: 304 }) }),
      { kind: 'px', value: 304 },
    );
  } finally {
    if (prevKernel !== null) configureSvgQueryKernel(prevKernel);
    else clearSvgQueryKernel();
  }
  assert.equal(getSvgQueryKernel(), prevKernel, 'query kernel provider restored');
});

// ---------------------------------------------------------------------------
// 4. Basic shape serialization (path/rect/circle/ellipse/polygon/polyline/line)
// ---------------------------------------------------------------------------

test('KT22 shape serialization: path d and basic shape attributes round-trip through air_svg_*', () => {
  const root = vnode('svg', { viewBox: '0 0 24 24' }, [
    vnode('path', { d: 'M0 0 L10 0 L10 10 Z', fill: 'none', stroke: '#ff0000', 'stroke-width': '2' }),
    vnode('rect', { x: '1', y: '2', width: '10', height: '20', rx: '3', ry: '4' }),
    vnode('circle', { cx: '12', cy: '12', r: '5' }),
    vnode('ellipse', { cx: '12', cy: '12', rx: '5', ry: '3' }),
    vnode('polygon', { points: '0,0 10,0 10,10' }),
    vnode('polyline', { points: '0,0 5,5 10,0' }),
    vnode('line', { x1: '0', y1: '0', x2: '10', y2: '10' }),
  ]);
  const expected = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
    + '<path d="M0 0 L10 0 L10 10 Z" fill="none" stroke="#ff0000" stroke-width="2"/>'
    + '<rect x="1" y="2" width="10" height="20" rx="3" ry="4"/>'
    + '<circle cx="12" cy="12" r="5"/>'
    + '<ellipse cx="12" cy="12" rx="5" ry="3"/>'
    + '<polygon points="0,0 10,0 10,10"/>'
    + '<polyline points="0,0 5,5 10,0"/>'
    + '<line x1="0" y1="0" x2="10" y2="10"/>'
    + '</svg>';
  // Adapter path.
  assert.equal(svgAdapter.serializeSvgNode(root), expected, 'adapter shape serialization');
  // Public serialize entry with an injected core binding.
  assert.equal(
    serializeSvgNode(root, { core: { exports: coreExports, memory: coreExports.memory } }),
    expected,
    'svg-serialize entry shape serialization',
  );

  // Direct raw air_svg_* session over a packSvg1 word stream: the output bytes
  // must be byte-identical to the adapter markup (no hidden JS serialization).
  const words = packSvg1(root, {});
  const handle = coreExports.air_svg_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  try {
    const byteLen = words.length * 4;
    const ptr = coreExports.air_svg_input_ensure(byteLen) >>> 0;
    assert.notEqual(ptr, 0, 'input_ensure');
    let dv = new DataView(coreExports.memory.buffer);
    for (let i = 0; i < words.length; i += 1) dv.setUint32(ptr + i * 4, words[i] >>> 0, true);
    // Re-read the live buffer before the consuming call.
    dv = new DataView(coreExports.memory.buffer);
    assert.equal(coreExports.air_svg_set_input(handle, ptr, words.length) >>> 0, 0, 'set_input status');
    assert.equal(coreExports.air_svg_serialize(handle) >>> 0, 0, 'serialize status');
    assert.equal(coreExports.air_svg_last_status(handle) >>> 0, 0, 'last_status');
    const outLen = coreExports.air_svg_output_len(handle) >>> 0;
    const outPtr = coreExports.air_svg_output_ptr(handle) >>> 0;
    assert.notEqual(outLen, 0);
    assert.notEqual(outPtr, 0);
    const markup = new TextDecoder().decode(new Uint8Array(coreExports.memory.buffer, outPtr, outLen));
    assert.equal(markup, expected, 'raw air_svg_* markup parity');
  } finally {
    assert.equal(coreExports.air_svg_session_free(handle) >>> 0, 0, 'session_free');
  }
});

test('KT22 viewBox-derived root size, option overrides and currentColor bake', () => {
  // viewBox-only root derives width/height from the viewBox dimensions.
  assert.equal(
    svgAdapter.serializeSvgNode(vnode('svg', { viewBox: '0 0 300 150' }, [vnode('rect', { width: '1', height: '1' })])),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150" width="300" height="150">'
    + '<rect width="1" height="1"/></svg>',
  );
  // Explicit width/height options override the derived size.
  assert.equal(
    svgAdapter.serializeSvgNode(vnode('svg', { viewBox: '0 0 300 150' }, [vnode('rect', { width: '1', height: '1' })]), { width: 600, height: 300 }),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150" width="600" height="300">'
    + '<rect width="1" height="1"/></svg>',
  );
  // currentColor fill bakes to the supplied color option.
  assert.equal(
    svgAdapter.serializeSvgNode(
      vnode('svg', { viewBox: '0 0 10 10' }, [vnode('path', { d: 'M0 0 L10 10', fill: 'currentColor' })]),
      { color: '#336699' },
    ),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10" color="#336699">'
    + '<path d="M0 0 L10 10" fill="#336699"/></svg>',
  );
  // Attribute canonicalization: pathLength / stroke-linejoin casing is preserved.
  assert.equal(
    svgAdapter.serializeSvgNode(vnode('svg', { viewBox: '0 0 24 24' }, [
      vnode('path', { d: 'M2 2 h10 v10 z', pathLength: '100', 'stroke-linejoin': 'round' }),
    ])),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
    + '<path d="M2 2 h10 v10 z" pathLength="100" stroke-linejoin="round"/></svg>',
  );
});

test('KT22 nested svg viewport transform bake: meet/slice/none matrices', () => {
  const wrap = (preserveAspectRatio) => svgAdapter.serializeSvgNode(
    vnode('svg', { viewBox: '0 0 100 100', width: '100', height: '100' }, [
      vnode('svg', { x: '10', y: '20', width: '50', height: '50', viewBox: '0 0 50 100', preserveAspectRatio }, [
        vnode('rect', { x: '0', y: '0', width: '50', height: '100' }),
      ]),
    ]),
  );
  const matrixOf = (markup) => {
    const m = markup.match(/matrix\(([^)]*)\)/);
    assert.ok(m, `expected a matrix() transform in ${markup}`);
    return m[1].split(/\s+/).map(Number);
  };
  // viewBox 50x100 into 50x50 viewport: uniform scale 0.5, meet centers in Y,
  // slice covers in X, none stretches axes independently.
  approxArray(matrixOf(wrap('xMidYMid meet')), [0.5, 0, 0, 0.5, 22.5, 20], 1e-9, 'xMidYMid meet');
  approxArray(matrixOf(wrap('xMinYMin meet')), [0.5, 0, 0, 0.5, 10, 20], 1e-9, 'xMinYMin meet');
  approxArray(matrixOf(wrap('xMaxYMax meet')), [0.5, 0, 0, 0.5, 35, 20], 1e-9, 'xMaxYMax meet');
  approxArray(matrixOf(wrap('none')), [1, 0, 0, 0.5, 10, 20], 1e-9, 'none');
  approxArray(matrixOf(wrap('xMidYMid slice')), [1, 0, 0, 1, 10, -5], 1e-9, 'xMidYMid slice');
  // The nested viewBox is stripped after baking; the wrapper carries the matrix.
  assert.match(wrap('xMidYMid meet'), /<svg width="50" height="50"><g transform="matrix\(0\.5 0 0 0\.5 22\.5 20\)">/);
  assert.doesNotMatch(wrap('xMidYMid meet'), /viewBox="0 0 50 100"/);
});

// ---------------------------------------------------------------------------
// 5. Basic-shape clip-path geometry through air_style_value_parse_clip_path
// ---------------------------------------------------------------------------

test('KT22 clip-path polygon geometry: points, fill rule and calc coordinate', () => {
  const poly = valueAdapter.parseClipPath('polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)');
  assert.equal(poly.type, 'polygon');
  assert.equal(poly.fillRule, 'nonzero');
  assert.deepEqual(poly.points, [
    { x: len(50, '%'), y: len(0, '%') },
    { x: len(100, '%'), y: len(50, '%') },
    { x: len(50, '%'), y: len(100, '%') },
    { x: len(0, '%'), y: len(50, '%') },
  ]);
  const evenodd = valueAdapter.parseClipPath('polygon(evenodd, 0 0, 100% 0, calc(100% - 10px) 100%)');
  assert.equal(evenodd.fillRule, 'evenodd');
  assert.deepEqual(evenodd.points[0], { x: len(0, 'px'), y: len(0, 'px') });
  assert.deepEqual(evenodd.points[2].x, { type: 'length', value: 0, unit: 'calc', expression: 'calc(100% - 10px)' });
  assert.deepEqual(evenodd.points[2].y, len(100, '%'));
  const negative = valueAdapter.parseClipPath('polygon(nonzero, -10px 5%, 20px 30px, 40% 50%)');
  assert.equal(negative.fillRule, 'nonzero');
  assert.deepEqual(negative.points[0], { x: len(-10, 'px'), y: len(5, '%') });

  // Direct raw record cross-check: dynamic stride (112 + 3 * 8) * 4 = 544
  // bytes, shape kind 1, fill rule word 2 = 1 (evenodd), point count word 3 =
  // 3, points at word 112, stride 8 words with x = (f32 value, u32 unit) at
  // +0/+1 and y at +4/+5.
  const staged = stageStyleText(coreExports, 'polygon(evenodd, 10px 20px, 30px 40px, 50% 60%)');
  const status = coreExports.air_style_value_parse_clip_path(staged.ptr, staged.len) >>> 0;
  assert.equal(status, 0, 'raw clip_path status');
  assert.equal(coreExports.air_style_value_error_code() >>> 0, 0);
  assert.equal(coreExports.air_style_value_result_count() >>> 0, 1);
  assert.equal(coreExports.air_style_value_result_stride() >>> 0, 544);
  const recPtr = coreExports.air_style_value_result_ptr() >>> 0;
  assert.notEqual(recPtr, 0);
  const dv = new DataView(coreExports.memory.buffer, recPtr, 544);
  assert.equal(dv.getUint32(0, true), 1, 'CLIP_SHAPE_POLYGON');
  assert.equal(dv.getUint32(1 * 4, true), 0, 'refbox none');
  assert.equal(dv.getUint32(2 * 4, true), 1, 'evenodd fill rule');
  assert.equal(dv.getUint32(3 * 4, true), 3, 'point count');
  const pt0 = 112 * 4;
  near(dv.getFloat32(pt0, true), 10, F32_TOL, 'pt0.x');
  assert.equal(dv.getUint32(pt0 + 4, true), 0, 'pt0.x unit px');
  near(dv.getFloat32(pt0 + 16, true), 20, F32_TOL, 'pt0.y');
  const pt2 = (112 + 2 * 8) * 4;
  near(dv.getFloat32(pt2, true), 50, F32_TOL, 'pt2.x');
  assert.equal(dv.getUint32(pt2 + 4, true), 4, 'pt2.x unit %');
  near(dv.getFloat32(pt2 + 16, true), 60, F32_TOL, 'pt2.y');
  assert.equal(dv.getUint32(pt2 + 20, true), 4, 'pt2.y unit %');
});

test('KT22 clip-path inset geometry: 1/2/3/4-value expansion and round radii', () => {
  // 1 value: all four edges.
  assert.deepEqual(valueAdapter.parseClipPath('inset(10px)'), {
    type: 'inset', top: len(10, 'px'), right: len(10, 'px'), bottom: len(10, 'px'), left: len(10, 'px'), round: null,
  });
  // 2 values: top/bottom = first, left/right = second.
  assert.deepEqual(valueAdapter.parseClipPath('inset(10px 20px)'), {
    type: 'inset', top: len(10, 'px'), right: len(20, 'px'), bottom: len(10, 'px'), left: len(20, 'px'), round: null,
  });
  // 3 values: left = right.
  assert.deepEqual(valueAdapter.parseClipPath('inset(10px 20px 30px)'), {
    type: 'inset', top: len(10, 'px'), right: len(20, 'px'), bottom: len(30, 'px'), left: len(20, 'px'), round: null,
  });
  // 4 values: top right bottom left; negative inset offsets are valid per CSS.
  assert.deepEqual(valueAdapter.parseClipPath('inset(10px 20px 30px 40px)'), {
    type: 'inset', top: len(10, 'px'), right: len(20, 'px'), bottom: len(30, 'px'), left: len(40, 'px'), round: null,
  });
  assert.deepEqual(valueAdapter.parseClipPath('inset(-5px)'), {
    type: 'inset', top: len(-5, 'px'), right: len(-5, 'px'), bottom: len(-5, 'px'), left: len(-5, 'px'), round: null,
  });
  // Elliptical round radii: horizontal/vertical expand with 4-value box rules.
  const elliptical = valueAdapter.parseClipPath('inset(1px 2px round 10px 20px / 5px)');
  assert.deepEqual([elliptical.top, elliptical.right, elliptical.bottom, elliptical.left], [len(1, 'px'), len(2, 'px'), len(1, 'px'), len(2, 'px')]);
  assert.deepEqual(elliptical.round, {
    horizontal: [len(10, 'px'), len(20, 'px'), len(10, 'px'), len(20, 'px')],
    vertical: [len(5, 'px'), len(5, 'px'), len(5, 'px'), len(5, 'px')],
  });
  const percentRound = valueAdapter.parseClipPath('inset(50% 10px round 8px)');
  assert.deepEqual([percentRound.top, percentRound.right, percentRound.bottom, percentRound.left], [len(50, '%'), len(10, 'px'), len(50, '%'), len(10, 'px')]);
  assert.deepEqual(percentRound.round, {
    horizontal: [len(8, 'px'), len(8, 'px'), len(8, 'px'), len(8, 'px')],
    vertical: null,
  });

  // Raw record cross-check: shape kind 2 (inset), round flags at words 4/5,
  // inset lengths start at word 16 (stride 4 words: f32 value, u32 unit,
  // u32 calc offset, u32 calc len).
  const staged = stageStyleText(coreExports, 'inset(10px 20px 30px 40px round 8px 12px / 4px)');
  assert.equal(coreExports.air_style_value_parse_clip_path(staged.ptr, staged.len) >>> 0, 0);
  const recPtr = coreExports.air_style_value_result_ptr() >>> 0;
  const dv = new DataView(coreExports.memory.buffer, recPtr, 448);
  assert.equal(dv.getUint32(0, true), 2, 'CLIP_SHAPE_INSET');
  assert.equal(dv.getUint32(4 * 4, true), 1, 'round horizontal flag');
  assert.equal(dv.getUint32(5 * 4, true), 1, 'round vertical flag');
  const insetOffsets = [0, 1, 2, 3].map((i) => dv.getFloat32((16 + i * 4) * 4, true));
  approxArray(insetOffsets, [10, 20, 30, 40], F32_TOL, 'inset offsets');
  for (let i = 0; i < 4; i += 1) {
    assert.equal(dv.getUint32((16 + i * 4 + 1) * 4, true), 0, `inset offset ${i} unit px`);
  }
});

test('KT22 clip-path circle/ellipse geometry: default radius, keywords, positions, geometry-box', () => {
  // Defaults: closest-side radius at center.
  assert.deepEqual(valueAdapter.parseClipPath('circle()'), {
    type: 'circle', radius: kw('closest-side'), position: { x: kw('center'), y: kw('center') },
  });
  assert.deepEqual(valueAdapter.parseClipPath('ellipse()'), {
    type: 'ellipse', radiusX: kw('closest-side'), radiusY: kw('closest-side'), position: { x: kw('center'), y: kw('center') },
  });
  // Percentage radius and position.
  assert.deepEqual(valueAdapter.parseClipPath('circle(40% at 30% 40%)'), {
    type: 'circle', radius: len(40, '%'), position: { x: len(30, '%'), y: len(40, '%') },
  });
  // Single position keyword fills the missing axis with center.
  assert.deepEqual(valueAdapter.parseClipPath('circle(closest-side at top)'), {
    type: 'circle', radius: kw('closest-side'), position: { x: kw('center'), y: kw('top') },
  });
  assert.deepEqual(valueAdapter.parseClipPath('circle(farthest-side at right 25%)'), {
    type: 'circle', radius: kw('farthest-side'), position: { x: kw('right'), y: len(25, '%') },
  });
  assert.deepEqual(valueAdapter.parseClipPath('circle(at 10px 20px)'), {
    type: 'circle', radius: kw('closest-side'), position: { x: len(10, 'px'), y: len(20, 'px') },
  });
  // Ellipse radii keywords and explicit lengths.
  assert.deepEqual(valueAdapter.parseClipPath('ellipse(closest-side farthest-side at center top)'), {
    type: 'ellipse', radiusX: kw('closest-side'), radiusY: kw('farthest-side'), position: { x: kw('center'), y: kw('top') },
  });
  assert.deepEqual(valueAdapter.parseClipPath('ellipse(50% 30% at 10px 20px)'), {
    type: 'ellipse', radiusX: len(50, '%'), radiusY: len(30, '%'), position: { x: len(10, 'px'), y: len(20, 'px') },
  });
  // Valid calc expressions are preserved verbatim (value 0, unit calc).
  assert.deepEqual(valueAdapter.parseClipPath('circle(calc(10px + 2px))'), {
    type: 'circle',
    radius: { type: 'length', value: 0, unit: 'calc', expression: 'calc(10px + 2px)' },
    position: { x: kw('center'), y: kw('center') },
  });

  // Geometry-box keyword: refBox rides as a non-enumerable property.
  const boxed = valueAdapter.parseClipPath('padding-box circle(10px at center)');
  assert.equal(boxed.refBox, 'padding-box');
  assert.deepEqual(Object.keys(boxed), ['type', 'radius', 'position']);
  const suffix = valueAdapter.parseClipPath('circle(10px) fill-box');
  assert.equal(suffix.refBox, 'fill-box');
  assert.equal(suffix.radius.value, 10);
  const bare = valueAdapter.parseClipPath('content-box');
  assert.equal(bare.type, 'inset');
  assert.equal(bare.refBox, 'content-box');
  assert.deepEqual([bare.top, bare.right, bare.bottom, bare.left], [len(0, 'px'), len(0, 'px'), len(0, 'px'), len(0, 'px')]);

  // Raw circle record cross-check: shape kind 3, radius at word 64 (kind 2
  // length, f32 value at +2, unit at +3), position x at 88, position y at 96.
  const staged = stageStyleText(coreExports, 'circle(40% at 30% 40%)');
  assert.equal(coreExports.air_style_value_parse_clip_path(staged.ptr, staged.len) >>> 0, 0);
  const recPtr = coreExports.air_style_value_result_ptr() >>> 0;
  const dv = new DataView(coreExports.memory.buffer, recPtr, 448);
  assert.equal(dv.getUint32(0, true), 3, 'CLIP_SHAPE_CIRCLE');
  assert.equal(dv.getUint32(64 * 4, true), 2, 'radius kind length');
  near(dv.getFloat32(66 * 4, true), 40, F32_TOL, 'radius value');
  assert.equal(dv.getUint32(67 * 4, true), 4, 'radius unit %');
  near(dv.getFloat32(90 * 4, true), 30, F32_TOL, 'position x');
  assert.equal(dv.getUint32(91 * 4, true), 4, 'position x unit %');
  near(dv.getFloat32(98 * 4, true), 40, F32_TOL, 'position y');
  assert.equal(dv.getUint32(99 * 4, true), 4, 'position y unit %');

  // Raw keyword record cross-check: circle() default radius = keyword 6
  // (closest-side), position x/y = keyword 5 (center).
  const stagedDefault = stageStyleText(coreExports, 'circle()');
  assert.equal(coreExports.air_style_value_parse_clip_path(stagedDefault.ptr, stagedDefault.len) >>> 0, 0);
  const recPtr2 = coreExports.air_style_value_result_ptr() >>> 0;
  const dv2 = new DataView(coreExports.memory.buffer, recPtr2, 448);
  assert.equal(dv2.getUint32(64 * 4, true), 1, 'radius kind keyword');
  assert.equal(dv2.getUint32(65 * 4, true), 6, 'closest-side keyword code');
  assert.equal(dv2.getUint32(88 * 4, true), 1, 'position x keyword');
  assert.equal(dv2.getUint32(89 * 4, true), 5, 'center keyword code');
});

// ---------------------------------------------------------------------------
// 6. Transform matrix / color / easing concrete values
// ---------------------------------------------------------------------------

test('KT22 transform matrix conversion: rotation/translation/scale/skew/percent literals', () => {
  // rotate(90deg): [cos, sin, -sin, cos, 0, 0] = [0, 1, -1, 0, 0, 0].
  assert.deepEqual(valueAdapter.parseTransform('rotate(90deg)'), [0, 1, -1, 0, 0, 0]);
  // Angle units normalize: 0.25turn == 90deg == 1.5707963267948966rad == 100grad.
  assert.deepEqual(valueAdapter.parseTransform('rotate(0.25turn)'), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(valueAdapter.parseTransform('rotate(1.5707963267948966rad)'), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(valueAdapter.parseTransform('rotate(100grad)'), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(valueAdapter.parseTransform('rotate(180deg)'), [-1, 0, 0, -1, 0, 0]);
  assert.deepEqual(valueAdapter.parseTransform('rotate(-90deg)'), [0, -1, 1, 0, 0, 0]);
  // Function-list composition: rotate(90deg) translate(10px, 20px) maps
  // (10, 20) -> (-20, 10), so the translation column is [-20, 10].
  assert.deepEqual(valueAdapter.parseTransform('rotate(90deg) translate(10px, 20px)'), [0, 1, -1, 0, -20, 10]);
  // translate then scale: translation is NOT scaled (right-to-left matrix product).
  assert.deepEqual(valueAdapter.parseTransform('translate(10px, 20px) scale(2)'), [2, 0, 0, 2, 10, 20]);
  assert.deepEqual(valueAdapter.parseTransform('scale(2, 3) translateX(5px)'), [2, 0, 0, 3, 10, 0]);
  assert.deepEqual(valueAdapter.parseTransform('scale(2) rotate(90deg)'), [0, 2, -2, 0, 0, 0]);
  // skew(30deg, 15deg): [1, tan(15deg), tan(30deg), 1, 0, 0].
  approxArray(valueAdapter.parseTransform('skew(30deg, 15deg)'), [1, Math.tan(Math.PI / 12), Math.tan(Math.PI / 6), 1, 0, 0], F32_TOL, 'skew');
  // matrix() passes the 6 literals straight through.
  assert.deepEqual(valueAdapter.parseTransform('matrix(1, 2, 3, 4, 5, 6)'), [1, 2, 3, 4, 5, 6]);
  // Percentage translate decomposes into pctW/pctH coefficient vectors.
  const pct = valueAdapter.parseTransform('translate(50%, 25%)');
  assert.deepEqual(pct.matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(pct.pctW, [50, 0]);
  assert.deepEqual(pct.pctH, [0, 25]);

  // Direct raw wasm call: 48-byte transform record = 6 f32 matrix + 4 f32
  // percent coefficients (pctW x/y, pctH x/y).
  const staged = stageStyleText(coreExports, 'translate(10px, 20px) scale(2)');
  assert.equal(coreExports.air_style_value_parse_transform(staged.ptr, staged.len, 16, 16, 0, 0) >>> 0, 0);
  assert.equal(coreExports.air_style_value_result_stride() >>> 0, 48);
  const recPtr = coreExports.air_style_value_result_ptr() >>> 0;
  const dv = new DataView(coreExports.memory.buffer, recPtr, 48);
  approxArray(
    [0, 1, 2, 3, 4, 5].map((i) => dv.getFloat32(i * 4, true)),
    [2, 0, 0, 2, 10, 20],
    F32_TOL,
    'raw transform matrix',
  );
});

test('KT22 color and transition easing concrete values: rgba/hsl/hex/currentcolor and cubic-bezier/steps', () => {
  // rgba(255, 128, 0, 0.5): channels are 0..1 (128/255 = 0.5019608).
  const rgba = valueAdapter.parseColor('rgba(255, 128, 0, 0.5)');
  near(rgba.r, 1, F32_TOL, 'r');
  near(rgba.g, 128 / 255, F32_TOL, 'g');
  near(rgba.b, 0, F32_TOL, 'b');
  near(rgba.a, 0.5, F32_TOL, 'a');
  // hsl(120, 100%, 50%) = pure green.
  const green = valueAdapter.parseColor('hsl(120, 100%, 50%)');
  approxArray([green.r, green.g, green.b, green.a], [0, 1, 0, 1], F32_TOL, 'hsl green');
  // #336699 = (51/255, 102/255, 153/255, 1) = (0.2, 0.4, 0.6, 1).
  const hex = valueAdapter.parseColor('#336699');
  approxArray([hex.r, hex.g, hex.b, hex.a], [0.2, 0.4, 0.6, 1], F32_TOL, 'hex');
  // Space-separated rgb with slash alpha: rgb(10 20 30 / 40%).
  const slash = valueAdapter.parseColor('rgb(10 20 30 / 40%)');
  approxArray([slash.r, slash.g, slash.b, slash.a], [10 / 255, 20 / 255, 30 / 255, 0.4], F32_TOL, 'slash alpha');
  // currentcolor resolves from a CSS string or RGBA object.
  const current = valueAdapter.parseColor('currentcolor', { currentColor: { r: 0.2, g: 0.4, b: 0.6, a: 1 } });
  approxArray([current.r, current.g, current.b, current.a], [0.2, 0.4, 0.6, 1], F32_TOL, 'currentcolor object');
  const currentStr = valueAdapter.parseColor('currentcolor', { currentColor: '#336699' });
  approxArray([currentStr.r, currentStr.g, currentStr.b, currentStr.a], [0.2, 0.4, 0.6, 1], F32_TOL, 'currentcolor string');

  // Transition shorthand: duration/delay in seconds (f32), timing preserved.
  const tEase = valueAdapter.parseTransitionShorthand('1s ease 100ms');
  assert.equal(tEase.property, 'all');
  near(tEase.duration, 1, F32_TOL, '1s duration');
  near(tEase.delay, 0.1, F32_TOL, '100ms delay');
  assert.equal(tEase.timingFunction, 'ease');
  const tLinear = valueAdapter.parseTransitionShorthand('200ms linear 50ms');
  assert.equal(tLinear.property, 'all');
  near(tLinear.duration, 0.2, F32_TOL, '200ms duration');
  near(tLinear.delay, 0.05, F32_TOL, '50ms delay');
  assert.equal(tLinear.timingFunction, 'linear');
  assert.deepEqual(valueAdapter.parseTransitionShorthand('1s cubic-bezier(0.25, 0.1, 0.25, 1)'), {
    property: 'all', duration: 1, delay: 0, timingFunction: 'cubic-bezier(0.25, 0.1, 0.25, 1)',
  });
  const tSteps = valueAdapter.parseTransitionShorthand('500ms steps(4, jump-end) 250ms');
  assert.equal(tSteps.property, 'all');
  near(tSteps.duration, 0.5, F32_TOL, '500ms duration');
  near(tSteps.delay, 0.25, F32_TOL, '250ms delay');
  assert.equal(tSteps.timingFunction, 'steps(4, jump-end)');
  assert.deepEqual(valueAdapter.parseTransitionShorthand('1s ease-in-out 2s'), {
    property: 'all', duration: 1, delay: 2, timingFunction: 'ease-in-out',
  });

  // Direct raw color record cross-check: 16-byte RGBA f32 record.
  const staged = stageStyleText(coreExports, 'rgba(255, 128, 0, 0.5)');
  assert.equal(coreExports.air_style_value_parse_color(staged.ptr, staged.len, 0, 0, 0, 0, 0) >>> 0, 0);
  assert.equal(coreExports.air_style_value_result_stride() >>> 0, 16);
  const recPtr = coreExports.air_style_value_result_ptr() >>> 0;
  const dv = new DataView(coreExports.memory.buffer, recPtr, 16);
  approxArray(
    [dv.getFloat32(0, true), dv.getFloat32(4, true), dv.getFloat32(8, true), dv.getFloat32(12, true)],
    [1, 128 / 255, 0, 0.5],
    F32_TOL,
    'raw rgba',
  );
});

// ---------------------------------------------------------------------------
// 7. Provider bindings + restore (inline/value adapters, CSSOM-safe)
// ---------------------------------------------------------------------------

test('KT22 inline + value core providers bind, parse, and restore previous providers', () => {
  const prevValue = getValueCoreAdapterProvider();
  const prevInline = getInlineCoreAdapterProvider();
  const prevSvg = getConfiguredSvgCore();
  try {
    setValueCoreAdapterProvider({ exports: coreExports, memory: coreExports.memory });
    const resolved = resolveValueCoreAdapter();
    assert.equal(resolved.name, 'value-core-adapter');
    assert.equal(resolved.abiVersion, 1);
    assert.deepEqual(resolved.parseClipPath('circle(10px)'), {
      type: 'circle', radius: len(10, 'px'), position: { x: kw('center'), y: kw('center') },
    });

    setInlineCoreAdapterProvider({ exports: coreExports, memory: coreExports.memory });
    const inline = createInlineCoreAdapter({ exports: coreExports, memory: coreExports.memory });
    assert.deepEqual(inline.parseCssText('clip-path: circle(10px at center); transform: translate(10px, 20px) scale(2)'), [
      ['clipPath', 'circle(10px at center)', ''],
      ['transform', 'translate(10px, 20px) scale(2)', ''],
    ]);
    assert.deepEqual(inline.expandNewProperty('clip-path', 'polygon(0 0, 100% 0, 100% 100%)', ''), {
      invalid: false,
      entries: [['clipPath', 'polygon(0 0, 100% 0, 100% 100%)', '']],
    });

    configureSvgCore({ core: { exports: coreExports, memory: coreExports.memory } });
    assert.equal(getConfiguredSvgCore().backend, 'unified-core');
    assert.equal(getConfiguredSvgCore().coreAbiVersion, 5);
    assert.equal(getConfiguredSvgCore().report().queryKernel, true);
    // Configured default drives the public serialize entry with no per-call core.
    assert.equal(
      serializeSvgNode(vnode('svg', { viewBox: '0 0 10 10' }, [vnode('rect', { width: '4', height: '5' })])),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10"><rect width="4" height="5"/></svg>',
    );
  } finally {
    setValueCoreAdapterProvider(prevValue);
    setInlineCoreAdapterProvider(prevInline);
    if (prevSvg !== null) configureSvgCore(prevSvg);
    else clearConfiguredSvgCore();
  }
  assert.equal(getValueCoreAdapterProvider(), prevValue, 'value provider restored');
  assert.equal(getInlineCoreAdapterProvider(), prevInline, 'inline provider restored');
  assert.equal(getConfiguredSvgCore(), prevSvg, 'configured svg core restored');
});

// ---------------------------------------------------------------------------
// 8. Fail-closed negatives & fault-injected export wrappers
// ---------------------------------------------------------------------------

test('KT22 fail-closed negative geometry: malformed clip-path / transform / color / easing inputs', () => {
  // Invalid clip-path strings yield null (strict mode throws typed INVALID_VALUE).
  for (const bad of ['', 'none', 'url(#clip)', 'path("M0 0")', 'polygon(0 0, 10px 0)', 'polygon(0 0, 100% 0, 100% 100% 50%)', 'inset()', 'inset(10px 20px 30px 40px 50px)', 'circle(-5px)', 'circle(10px 20px)', 'circle(10px at)', 'circle(10px at 10px 20px 30px)', 'ellipse(10px)', 'ellipse(10px 20px 30px)']) {
    assert.equal(valueAdapter.parseClipPath(bad), null, `clip-path ${JSON.stringify(bad)} must fail closed`);
  }
  assert.throws(
    () => valueAdapter.parseClipPath('polygon(0 0, 10px 0)', { strict: true }),
    (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE && error.status === 2,
  );
  assert.throws(
    () => valueAdapter.parseClipPath('', { strict: true }),
    (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY && error.status === 1,
  );
  // 4097 polygon points exceed the 4096-point kernel cap -> typed LIMIT (status 4).
  const overCap = `polygon(${Array.from({ length: 4097 }, (_, i) => `${i}px ${i}px`).join(', ')})`;
  assert.throws(
    () => valueAdapter.parseClipPath(overCap),
    (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED && error.status === 4,
  );
  // Exactly 4096 points is accepted (dynamic-stride clip carrier).
  const atCap = `polygon(${Array.from({ length: 4096 }, (_, i) => `${i}px ${i}px`).join(', ')})`;
  assert.equal(valueAdapter.parseClipPath(atCap).points.length, 4096);

  // Invalid transform / color / transition inputs yield null, strict throws.
  for (const bad of ['rotate(90)', 'translate(10px, 20px', 'scale()', 'translate(10px 20px 30px)', 'matrix(1,2,3,4,5)', 'rotate(90deg', 'foo(1)', 'scale(2) foo(1)']) {
    assert.equal(valueAdapter.parseTransform(bad), null, `transform ${JSON.stringify(bad)} must fail closed`);
  }
  for (const bad of ['notacolor', '#12345', 'rgb(1,2)', '', 'rgb(1 2 3 4)']) {
    assert.equal(valueAdapter.parseColor(bad), null, `color ${JSON.stringify(bad)} must fail closed`);
  }
  for (const bad of ['1s cubic-bezier(1.5, 0, 0, 1)', '1s ease 100', '100', '1s linear 2s 3s']) {
    assert.equal(valueAdapter.parseTransitionShorthand(bad), null, `transition ${JSON.stringify(bad)} must fail closed`);
  }
  assert.throws(
    () => valueAdapter.parseTransform('rotate(90)', { strict: true }),
    (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE && error.status === 2,
  );
  assert.throws(
    () => valueAdapter.parseColor('notacolor', { strict: true }),
    (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE && error.status === 2,
  );
  assert.throws(
    () => valueAdapter.parseTransitionShorthand('1s cubic-bezier(1.5, 0, 0, 1)', { strict: true }),
    (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE && error.status === 2,
  );
});

test('KT22 raw air_svg_* fail-closed statuses: session handles, bad input, OOB pointers, caps', () => {
  const h = coreExports.air_svg_session_new() >>> 0;
  assert.notEqual(h, 0, 'session handle');
  try {
    // Serialize before set_input -> status 4 INPUT_NOT_SET.
    assert.equal(coreExports.air_svg_serialize(h) >>> 0, 4, 'serialize without input');
    assert.equal(coreExports.air_svg_last_status(h) >>> 0, 4, 'last_status records 4');
    // Bad handle -> status 1.
    assert.equal(coreExports.air_svg_set_input(0, 0, 0) >>> 0, 1, 'bad handle');
    // Null ptr with non-zero words -> status 2 INVALID_ARGUMENT.
    assert.equal(coreExports.air_svg_set_input(h, 0, 1) >>> 0, 2, 'null ptr with words');
    // Out-of-bounds pointer -> status 3 BAD_POINTER.
    assert.equal(coreExports.air_svg_set_input(h, 0x7ffffff0, 1) >>> 0, 3, 'oob pointer');
    // Null ptr with zero words -> decode TRUNCATED_HEADER (103), never success.
    assert.equal(coreExports.air_svg_set_input(h, 0, 0) >>> 0, 103, 'empty word stream');
    assert.equal(coreExports.air_svg_last_status(h) >>> 0, 103);
  } finally {
    assert.equal(coreExports.air_svg_session_free(h) >>> 0, 0, 'free ok');
    assert.equal(coreExports.air_svg_session_free(h) >>> 0, 1, 'double free rejected');
  }
  // Input staging caps: 64 MiB ok, 64 MiB + 4 fails closed with null pointer.
  assert.notEqual(coreExports.air_svg_input_ensure(64 * 1024 * 1024) >>> 0, 0, '64 MiB staging allowed');
  assert.equal(coreExports.air_svg_input_ensure(64 * 1024 * 1024 + 4) >>> 0, 0, 'over-cap staging returns null');
  assert.equal(coreExports.air_svg_query_input_ensure(64 * 1024 * 1024 + 4) >>> 0, 0, 'query over-cap staging returns null');

  // SVGQ raw request validation: typed 300..=308 statuses, empty output, last_status pinned.
  const good = encodeSvgQueryRequest(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 24 24']);
  const mutate = (fn) => {
    const w = Uint32Array.from(good);
    fn(w);
    return w;
  };
  const cases = [
    ['bad magic', mutate((w) => { w[0] = 0x12345678; }), SVG_QUERY_STATUS.BAD_MAGIC],
    ['unsupported version', mutate((w) => { w[1] = 2; }), SVG_QUERY_STATUS.UNSUPPORTED_VERSION],
    ['total words mismatch', mutate((w) => { w[2] = 999; }), SVG_QUERY_STATUS.TOTAL_WORDS_MISMATCH],
    ['unknown op', encodeSvgQueryRequest(99, 0, [], []), SVG_QUERY_STATUS.UNKNOWN_OP],
    ['invalid args', encodeSvgQueryRequest(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [], []), SVG_QUERY_STATUS.INVALID_ARGS],
    ['string id out of range', encodeSvgQueryRequest(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [5], ['0 0 24 24']), SVG_QUERY_STATUS.STRING_ID_OUT_OF_RANGE],
    ['string pool invalid', mutate((w) => { w[w.length - 1] = 0x01000000; }), SVG_QUERY_STATUS.STRING_POOL_INVALID],
  ];
  for (const [label, words, expectedStatus] of cases) {
    const ptr = coreExports.air_svg_query_input_ensure(words.length * 4) >>> 0;
    assert.notEqual(ptr, 0, `${label}: ensure`);
    const dv = new DataView(coreExports.memory.buffer);
    for (let i = 0; i < words.length; i += 1) dv.setUint32(ptr + i * 4, words[i] >>> 0, true);
    const status = coreExports.air_svg_query_run(ptr, words.length) >>> 0;
    assert.equal(status, expectedStatus, `${label}: status`);
    assert.equal(coreExports.air_svg_query_last_status() >>> 0, expectedStatus, `${label}: last_status`);
    assert.equal(coreExports.air_svg_query_output_len() >>> 0, 0, `${label}: no stale output`);
    assert.equal(coreExports.air_svg_query_output_ptr() >>> 0, 0, `${label}: null output pointer`);
  }
  // Truncated header (< 8 words) -> status 302, output cleared.
  const trunc = good.slice(0, 3);
  const tptr = coreExports.air_svg_query_input_ensure(trunc.length * 4) >>> 0;
  const tdv = new DataView(coreExports.memory.buffer);
  for (let i = 0; i < trunc.length; i += 1) tdv.setUint32(tptr + i * 4, trunc[i] >>> 0, true);
  assert.equal(coreExports.air_svg_query_run(tptr, trunc.length) >>> 0, SVG_QUERY_STATUS.TRUNCATED);
  // Zero-word run also fails closed with TRUNCATED.
  const zptr = coreExports.air_svg_query_input_ensure(0) >>> 0;
  assert.equal(coreExports.air_svg_query_run(zptr, 0) >>> 0, SVG_QUERY_STATUS.TRUNCATED);
});

test('KT22 fault-injected export wrappers fail closed with typed errors (no silent success)', () => {
  // Wasm exports are non-writable, so wrappers are plain spread objects.
  const makeWrapper = (overrides) => ({ ...freshExports(), ...overrides });

  // (a) Value adapter: ABI version mismatch rejected at construction.
  {
    const wrapped = makeWrapper({ air_style_value_abi_version: () => 2 });
    assert.throws(
      () => createValueCoreAdapter({ exports: wrapped, memory: wrapped.memory }),
      (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
    );
  }
  // (b) Value adapter: missing required export rejected at construction.
  {
    const wrapped = makeWrapper({});
    delete wrapped.air_style_value_parse_color;
    assert.throws(
      () => createValueCoreAdapter({ exports: wrapped, memory: wrapped.memory }),
      (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
  }
  // (c) Value adapter: missing ext export fails at call time with typed MISSING_EXPORTS.
  {
    const wrapped = makeWrapper({});
    delete wrapped.air_style_value_parse_clip_path;
    const adapter = createValueCoreAdapter({ exports: wrapped, memory: wrapped.memory });
    assert.throws(
      () => adapter.parseClipPath('circle(10px)'),
      (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
  }
  // (d) Value adapter: export returning 0 without producing a record is caught
  //     as malformed output (never a silent empty parse).
  {
    const fresh = freshExports();
    const wrapped = { ...fresh, memory: fresh.memory, air_style_value_parse_clip_path: () => 0 };
    const adapter = createValueCoreAdapter({ exports: wrapped, memory: fresh.memory });
    assert.throws(
      () => adapter.parseClipPath('circle(10px)'),
      (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    );
  }
  // (e) Value adapter: export reporting INVALID status without updating the
  //     error slot is caught as malformed output (error_code disagreement).
  {
    const fresh = freshExports();
    const wrapped = { ...fresh, memory: fresh.memory, air_style_value_parse_clip_path: () => 2 };
    const adapter = createValueCoreAdapter({ exports: wrapped, memory: fresh.memory });
    assert.throws(
      () => adapter.parseClipPath('circle(10px)'),
      (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    );
  }
  // (f) Value adapter: export throwing is wrapped in typed KERNEL_FAILURE.
  {
    const fresh = freshExports();
    const wrapped = { ...fresh, memory: fresh.memory, air_style_value_parse_clip_path: () => { throw new Error('boom'); } };
    const adapter = createValueCoreAdapter({ exports: wrapped, memory: fresh.memory });
    assert.throws(
      () => adapter.parseClipPath('circle(10px)'),
      (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE && /boom/.test(error.message),
    );
  }
  // (g) Value adapter: export returning a non-integer status is caught.
  {
    const fresh = freshExports();
    const wrapped = { ...fresh, memory: fresh.memory, air_style_value_parse_clip_path: () => 'oops' };
    const adapter = createValueCoreAdapter({ exports: wrapped, memory: fresh.memory });
    assert.throws(
      () => adapter.parseClipPath('circle(10px)'),
      (error) => error instanceof Error && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    );
  }

  // (h) SVG query adapter: ABI mismatch / missing exports / missing memory.
  assert.throws(
    () => createSvgQueryKernelAdapter(makeWrapper({ air_svg_query_abi_version: () => 2 }), coreExports.memory),
    TypeError,
  );
  {
    const wrapped = makeWrapper({});
    delete wrapped.air_svg_query_run;
    assert.throws(() => createSvgQueryKernelAdapter(wrapped, wrapped.memory), /missing export air_svg_query_run/);
  }
  assert.throws(() => createSvgQueryKernelAdapter(makeWrapper({ memory: null }), undefined), /missing wasm memory/);
  // (i) SVG query adapter: run returning 0 without writing output -> RangeError
  //     (short output buffer), non-zero status -> RangeError, throwing -> propagates.
  {
    const fresh = freshExports();
    const wrapped = { ...fresh, memory: fresh.memory, air_svg_query_run: () => 0 };
    const adapter = createSvgQueryKernelAdapter(wrapped, fresh.memory);
    assert.throws(() => adapter.parseViewBox('0 0 24 24'), RangeError);
  }
  {
    const fresh = freshExports();
    const wrapped = { ...fresh, memory: fresh.memory, air_svg_query_run: () => 304 };
    const adapter = createSvgQueryKernelAdapter(wrapped, fresh.memory);
    assert.throws(() => adapter.parseViewBox('0 0 24 24'), /status 304/);
  }
  {
    const fresh = freshExports();
    const wrapped = { ...fresh, memory: fresh.memory, air_svg_query_run: () => { throw new Error('trap'); } };
    const adapter = createSvgQueryKernelAdapter(wrapped, fresh.memory);
    assert.throws(() => adapter.parseViewBox('0 0 24 24'), /trap/);
  }

  // (j) SVG core adapter: capability / ABI / missing-export / partial-query gates.
  // Wrapper capability mask without CAP_SVG disagrees with the probe mask
  // (0x7ffffffe) -> CAPABILITIES_INVALID (fail closed before any SVG export).
  assert.throws(
    () => createSvgCoreAdapter({ core: { exports: coreExports, memory: coreExports.memory, capabilities: 0x7ffffffe & ~SVG_CORE_CAP_SVG } }),
    (error) => error instanceof Error && error.code === SVG_CORE_ERROR.CAPABILITIES_INVALID,
  );
  // Core whose own air_core_capabilities() lacks CAP_SVG -> CAPABILITY_MISSING.
  {
    const fresh = freshExports();
    const wrapped = { ...fresh, memory: fresh.memory, air_core_capabilities: () => 0x7ffffdfe };
    assert.throws(
      () => createSvgCoreAdapter({ core: { exports: wrapped, memory: fresh.memory } }),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.CAPABILITY_MISSING && error.requiredBit === SVG_CORE_CAP_SVG,
    );
  }
  assert.throws(
    () => createSvgCoreAdapter({ core: { exports: makeWrapper({ air_svg_abi_version: () => 2 }), memory: coreExports.memory } }),
    (error) => error instanceof Error && error.code === SVG_CORE_ERROR.ABI_VERSION_MISMATCH,
  );
  {
    const wrapped = makeWrapper({});
    delete wrapped.air_svg_serialize;
    assert.throws(
      () => createSvgCoreAdapter({ core: { exports: wrapped, memory: wrapped.memory } }),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.MISSING_EXPORTS && error.missing.includes('air_svg_serialize'),
    );
  }
  {
    const wrapped = makeWrapper({});
    delete wrapped.air_svg_query_run;
    assert.throws(
      () => createSvgCoreAdapter({ core: { exports: wrapped, memory: wrapped.memory } }),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
    );
  }
  // (k) SVG core adapter serialize fault injection: empty output, OOB pointer,
  //     non-<svg> root, invalid UTF-8, throwing export, non-zero statuses.
  const svgNode = vnode('svg', { viewBox: '0 0 10 10' });
  const makeSvgAdapter = (fresh, overrides) => createSvgCoreAdapter({
    core: { exports: { ...fresh, memory: fresh.memory, ...overrides }, memory: fresh.memory, capabilities: fresh.air_core_capabilities() },
  });
  {
    const fresh = freshExports();
    const adapter = makeSvgAdapter(fresh, { air_svg_output_len: () => 0 });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.MALFORMED_OUTPUT && error.reason === 'empty-output',
    );
  }
  {
    const fresh = freshExports();
    const adapter = makeSvgAdapter(fresh, { air_svg_output_ptr: () => 0x7fffffff });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.MALFORMED_OUTPUT && error.reason === 'output-out-of-bounds',
    );
  }
  {
    // Stage non-<svg> bytes in a stable spot and make serialize a no-op so the
    // staged bytes survive as the output buffer.
    const fresh = freshExports();
    const base = fresh.air_style_input_ensure(65536) >>> 0;
    const outPtr = base + 32768;
    new Uint8Array(fresh.memory.buffer, outPtr, 4).set(encoder.encode('xxxx'));
    const adapter = makeSvgAdapter(fresh, {
      air_svg_serialize: () => 0,
      air_svg_output_len: () => 4,
      air_svg_output_ptr: () => outPtr,
    });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.MALFORMED_OUTPUT && error.reason === 'root-not-svg',
    );
  }
  {
    const fresh = freshExports();
    const base = fresh.air_style_input_ensure(65536) >>> 0;
    const outPtr = base + 32768;
    new Uint8Array(fresh.memory.buffer, outPtr, 4).set(new Uint8Array([0xff, 0xfe, 0xfd, 0xfc]));
    const adapter = makeSvgAdapter(fresh, {
      air_svg_serialize: () => 0,
      air_svg_output_len: () => 4,
      air_svg_output_ptr: () => outPtr,
    });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.INVALID_UTF8 && error.reason === 'invalid-utf8',
    );
  }
  {
    const fresh = freshExports();
    const adapter = makeSvgAdapter(fresh, { air_svg_serialize: () => { throw new Error('boom'); } });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.EXPORT_CALL_FAILED && error.exportName === 'air_svg_serialize',
    );
  }
  {
    const fresh = freshExports();
    const adapter = makeSvgAdapter(fresh, { air_svg_serialize: () => 4 });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.SERIALIZE_FAILED && error.status === 4,
    );
  }
  {
    const fresh = freshExports();
    const adapter = makeSvgAdapter(fresh, { air_svg_session_new: () => 0 });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.SESSION_ALLOC_FAILED,
    );
  }
  {
    const fresh = freshExports();
    const adapter = makeSvgAdapter(fresh, { air_svg_set_input: () => 123 });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.INPUT_REJECTED && error.status === 123,
    );
  }
  {
    const fresh = freshExports();
    const adapter = makeSvgAdapter(fresh, { air_svg_last_status: () => 2 });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.INVALID_RESULT && error.status === 2,
    );
  }
  {
    const fresh = freshExports();
    const adapter = makeSvgAdapter(fresh, { air_svg_session_free: () => 1 });
    assert.throws(
      () => adapter.serializeSvgNode(svgNode),
      (error) => error instanceof Error && error.code === SVG_CORE_ERROR.SESSION_FREE_FAILED && error.status === 1,
    );
  }

  // (l) Unbound serialize (no configured core, no injected binding) fails closed.
  {
    const prevSvg = getConfiguredSvgCore();
    clearConfiguredSvgCore();
    try {
      assert.throws(
        () => serializeSvgNode(svgNode),
        (error) => error instanceof Error && error.code === SVG_CORE_ERROR.CORE_REQUIRED,
      );
    } finally {
      if (prevSvg !== null) configureSvgCore(prevSvg);
    }
  }
  // (m) Invalid serializer options fail closed (unsafe color / bad width).
  assert.throws(
    () => serializeSvgNode(svgNode, { core: { exports: coreExports, memory: coreExports.memory }, color: 'red; evil' }),
    TypeError,
  );
  assert.throws(
    () => serializeSvgNode(svgNode, { core: { exports: coreExports, memory: coreExports.memory }, width: 'abc' }),
    TypeError,
  );
  // (n) Inline adapter: ABI mismatch and missing export fail closed typed.
  {
    const fresh = freshExports();
    assert.throws(
      () => createInlineCoreAdapter({ exports: { ...fresh, memory: fresh.memory, air_style_inline_abi_version: () => 2 }, memory: fresh.memory }),
      (error) => error instanceof Error && error.code === INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
    );
    const wrapped = { ...fresh, memory: fresh.memory };
    delete wrapped.air_style_inline_parse_css_text;
    assert.throws(
      () => createInlineCoreAdapter({ exports: wrapped, memory: fresh.memory }),
      (error) => error instanceof Error && error.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
  }
});

// ---------------------------------------------------------------------------
// 9. CSS Values calc() clip-path geometry — percent-minus-length radii
// ---------------------------------------------------------------------------

test('KT22 calc(percentage - length) circle radius is accepted per CSS Values', () => {
  // CSS Values: calc(50% - 4px) is not provably negative when the percentage
  // base is unknown, so circle(calc(50% - 4px)) is a valid radius.
  const circle = valueAdapter.parseClipPath('circle(calc(50% - 4px))');
  assert.equal(circle.type, 'circle');
  assert.deepEqual(circle.radius, { type: 'length', value: 0, unit: 'calc', expression: 'calc(50% - 4px)' });
  const circle2 = valueAdapter.parseClipPath('circle(calc(100% - 10px))');
  assert.equal(circle2.type, 'circle');
  assert.deepEqual(circle2.radius, { type: 'length', value: 0, unit: 'calc', expression: 'calc(100% - 10px)' });
  const ellipse = valueAdapter.parseClipPath('ellipse(calc(50% - 4px) 10px)');
  assert.equal(ellipse.type, 'ellipse');
  assert.deepEqual(ellipse.radiusX, { type: 'length', value: 0, unit: 'calc', expression: 'calc(50% - 4px)' });
  assert.deepEqual(ellipse.radiusY, { type: 'length', value: 10, unit: 'px' });
  const rounded = valueAdapter.parseClipPath('inset(10px round calc(50% - 4px))');
  assert.equal(rounded.type, 'inset');
  assert.deepEqual(rounded.round.horizontal[0], { type: 'length', value: 0, unit: 'calc', expression: 'calc(50% - 4px)' });
  // Same expression is accepted in inset offsets (non_negative=false path) and
  // when the percentage term cannot make the result negative.
  const inset = valueAdapter.parseClipPath('inset(calc(50% - 4px))');
  assert.equal(inset.type, 'inset');
  assert.deepEqual(inset.top, { type: 'length', value: 0, unit: 'calc', expression: 'calc(50% - 4px)' });
  const positive = valueAdapter.parseClipPath('circle(calc(10px + 2px))');
  assert.equal(positive.type, 'circle');
  assert.deepEqual(positive.radius, { type: 'length', value: 0, unit: 'calc', expression: 'calc(10px + 2px)' });
  // Provably-negative calc radius still fails closed (correct behaviour).
  assert.equal(valueAdapter.parseClipPath('circle(calc(10px - 20px))'), null);
});

// ---------------------------------------------------------------------------
// 10. Hygiene: module source checks (kernel-only, LF, no oracle imports)
// ---------------------------------------------------------------------------

test('KT22 hygiene: this test imports kernel/adapter paths only and files are LF', () => {
  const selfSource = readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(selfSource.includes('\r'), false, 'test file must be LF (0 CR)');
  // Scan actual import specifiers: no oracle module may be imported.
  const specifiers = [...selfSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(specifiers.length >= 6, 'expected adapter imports');
  for (const spec of specifiers) {
    assert.equal(/air-style\/(?:values|resolver)\.mjs$/.test(spec), false, `test must not import ${spec}`);
  }
  for (const required of [
    '../../src/air-svg/svg-query.mjs',
    '../../src/air-svg/svg-core-adapter.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
    '../../src/air-kernel-core/core-loader.mjs',
  ]) {
    assert.ok(specifiers.includes(required), `test must import ${required}`);
  }
  // Adapter sources stay free of oracle imports (kernel-only cutover invariant).
  for (const rel of [
    '../../src/air-svg/svg-query.mjs',
    '../../src/air-svg/svg-core-adapter.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(/\bfrom\s+['"][^'"]*(?:values|resolver)\.mjs['"]/.test(src), false, `${rel} must not import values.mjs/resolver.mjs`);
    assert.equal(src.includes('\r'), false, `${rel} must be LF`);
  }
  // Determinism: repeated adapter calls return identical values.
  assert.deepEqual(queryAdapter.parseViewBox('0 0 24 24'), queryAdapter.parseViewBox('0 0 24 24'));
  assert.deepEqual(valueAdapter.parseClipPath('circle(40% at 30% 40%)'), valueAdapter.parseClipPath('circle(40% at 30% 40%)'));
  assert.equal(
    svgAdapter.serializeSvgNode(vnode('svg', { viewBox: '0 0 24 24' }, [vnode('circle', { cx: '12', cy: '12', r: '5' })])),
    svgAdapter.serializeSvgNode(vnode('svg', { viewBox: '0 0 24 24' }, [vnode('circle', { cx: '12', cy: '12', r: '5' })])),
  );
});
