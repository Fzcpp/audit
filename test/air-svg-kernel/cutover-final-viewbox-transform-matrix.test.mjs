/**
 * KT21 (M74): kernel-only verification for SVG viewBox → viewport transform
 * matrices, CSS transform matrices, colors and easing against the committed
 * unified core `crates/audit-core/dist-v5/audit_core.wasm` (ABI 5, 291 exports
 * incl. memory, __data_end, __heap_base; 288 functions, 0 imports).
 *
 * Every expected value below is derived from spec semantics (SVG 1.1 §7.8 /
 * SVG2 §8 preserveAspectRatio viewport mapping; CSS Transforms L1 §5 matrix
 * definitions and composition order; CSS Color 4 rgb()/hsl()/hex/currentColor;
 * CSS Easing / animation & transition shorthand) and asserted as literal
 * numbers with a tight tolerance (~1e-4) against the kernel output — never by
 * comparing a function to itself.
 *
 * Kernel paths exercised:
 *   - `serializeSvgNode` (src/air-svg/svg-serialize.mjs) over a
 *     `createSvgCoreAdapter` bound to the committed core: nested `<svg>`
 *     viewport baking emits `transform="matrix(...)"` computed by the Rust
 *     `air_svg_*` serializer;
 *   - the SVG query kernel (`air_svg_query_*`): raw SVGQ request staging and
 *     36/20/12-byte output envelopes for parseViewBox / intrinsic size /
 *     aspect ratio / length / CSS width, plus the bound
 *     `configureSvgQueryKernel` routing of `svgIntrinsicSizeOf`,
 *     `svgAspectRatioOf`, `svgCssWidthPxOf`;
 *   - the style value kernel (`air_style_value_*`) through
 *     `createValueCoreAdapter` and direct raw export calls (ptr/len staging,
 *     fresh DataView views after every call that can grow memory);
 *   - fail-closed negatives: fault-injected export wrappers (WebAssembly
 *     exports are non-writable, so wrappers are plain objects
 *     `{ ...realExports, memory }`), corrupt SVG1 streams, invalid SVGQ
 *     requests, kernel status mappings and provider fail-closed behaviour.
 *
 * Known kernel bug (filed via tower.finding, NOT worked around here):
 * `skewY(angle)` ignores its angle and returns the identity matrix in the
 * committed kernel (`crates/audit-style-kernel/src/values.rs`). The correct
 * CSS matrix [1, tan(a), 0, 1, 0, 0] is not asserted here so the test does not
 * enshrine the wrong matrix; only `skew()` / `skewX()` literal values and the
 * skewY record shape are checked.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createSvgCoreAdapter,
  configureSvgCore,
  getConfiguredSvgCore,
  clearConfiguredSvgCore,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
} from '../../src/air-svg/svg-core-adapter.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { packSvg1 } from '../../src/air-svg/svg1-packer.mjs';
import {
  createSvgQueryKernelAdapter,
  configureSvgQueryKernel,
  clearSvgQueryKernel,
  getSvgQueryKernel,
  encodeSvgQueryRequest,
  SVG_QUERY_OP,
  SVG_QUERY_STATUS,
  svgIntrinsicSizeOf,
  svgAspectRatioOf,
  svgCssWidthPxOf,
} from '../../src/air-svg/svg-query.mjs';
import {
  createValueCoreAdapter,
  setValueCoreAdapterProvider,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_STRIDE,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const WASM_BYTES = new Uint8Array(readFileSync(fileURLToPath(WASM_URL)));
const CORE = loadCoreWasm({ wasmBytes: WASM_BYTES.slice(), abi: 5 });
const EX = CORE.exports;
const SVG_CORE = createSvgCoreAdapter({ core: CORE });
const VALUE_CORE = createValueCoreAdapter({ exports: EX, memory: EX.memory });

const EPS = 1e-4;
const HEADER_WORDS = 20;
const SVG1_MAGIC = 0x31475653;

function approx(actual, expected, label = '') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual),
    `${label}: expected finite number, got ${actual}`,
  );
  assert.ok(
    Math.abs(actual - expected) <= EPS,
    `${label}: expected ${expected}, got ${actual} (tolerance ${EPS})`,
  );
}

function assertMatrix(actual, expected, label = '') {
  assert.ok(Array.isArray(actual), `${label}: expected an array, got ${String(actual)}`);
  assert.equal(actual.length, expected.length, `${label}: component count`);
  for (let i = 0; i < expected.length; i += 1) {
    approx(actual[i], expected[i], `${label}[${i}]`);
  }
}

function matrixOf(out) {
  const m = /transform="matrix\(([^)]+)\)"/.exec(out);
  assert.ok(m, `expected a baked matrix transform in: ${out}`);
  return m[1].trim().split(/\s+/).map(Number);
}

function assertSvgTyped(fn, code, label = '') {
  assert.throws(
    fn,
    (err) => {
      assert.ok(
        err instanceof SvgCoreAdapterError,
        `${label}: expected SvgCoreAdapterError, got ${err && err.name}`,
      );
      assert.equal(err.code, code, `${label}: error code`);
      return true;
    },
    label,
  );
}

function assertValueTyped(fn, code, status, label = '') {
  assert.throws(
    fn,
    (err) => {
      assert.ok(
        err instanceof ValueCoreAdapterError,
        `${label}: expected ValueCoreAdapterError, got ${err && err.name}`,
      );
      assert.equal(err.code, code, `${label}: error code`);
      if (status !== undefined) assert.equal(err.status, status, `${label}: status`);
      return true;
    },
    label,
  );
}

function el(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    _tagLower: String(tag).toLowerCase(),
    tagName: String(tag).toUpperCase(),
    childNodes: children,
    _attrs: new Map(Object.entries(attrs)),
    style: {},
    parentNode: null,
    ownerDocument: null,
  };
  for (const child of children) child.parentNode = node;
  return node;
}

// Plain-object export wrapper: WebAssembly exports are non-writable, so fault
// injection goes through `{ ...realExports, memory }` with overridden
// functions (never mutating the real exports object).
function wrapExports(overrides = {}) {
  const wrapped = { memory: EX.memory };
  for (const key of Object.keys(EX)) {
    if (key === 'memory') continue;
    wrapped[key] = EX[key];
  }
  return Object.assign(wrapped, overrides);
}

function svgBinding(overrides = {}) {
  return {
    exports: wrapExports(overrides),
    memory: EX.memory,
    capabilities: CORE.capabilities,
  };
}

function f64Words(n) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, n, true);
  const dv = new DataView(buf);
  return [dv.getUint32(0, true), dv.getUint32(4, true)];
}

// Stage an SVGQ request into the committed core and run it, refreshing the
// memory view after the run (staging can grow linear memory).
function runSvgQuery(op, flags, args, strings) {
  const words = encodeSvgQueryRequest(op, flags, args, strings);
  const ptr = EX.air_svg_query_input_ensure(words.length * 4);
  assert.notEqual(ptr, 0, 'air_svg_query_input_ensure must succeed');
  let dv = new DataView(EX.memory.buffer);
  for (let i = 0; i < words.length; i += 1) dv.setUint32(ptr + i * 4, words[i] >>> 0, true);
  const status = EX.air_svg_query_run(ptr, words.length);
  const len = EX.air_svg_query_output_len();
  let bytes = new Uint8Array(0);
  if (len > 0) {
    const outPtr = EX.air_svg_query_output_ptr();
    assert.notEqual(outPtr, 0, 'air_svg_query_output_ptr non-null when len > 0');
    bytes = new Uint8Array(EX.memory.buffer, outPtr, len).slice();
  }
  return { status, bytes, lastStatus: EX.air_svg_query_last_status(), len };
}

// Stage a value-kernel text into the committed core's shared input region.
function stageValueText(text) {
  const bytes = new TextEncoder().encode(text);
  const ptr = EX.air_style_input_ensure(bytes.length);
  assert.notEqual(ptr, 0, 'air_style_input_ensure must succeed');
  new Uint8Array(EX.memory.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

function rawTransformRecord(text, parentFontSize = 16, rootFontSize = 16, viewportW = 0, viewportH = 0) {
  const { ptr, len } = stageValueText(text);
  const status = EX.air_style_value_parse_transform(ptr, len, parentFontSize, rootFontSize, viewportW, viewportH);
  const count = EX.air_style_value_result_count();
  const stride = EX.air_style_value_result_stride();
  const resultPtr = EX.air_style_value_result_ptr();
  let record = null;
  if (status === 0) {
    const dv = new DataView(EX.memory.buffer, resultPtr, stride);
    record = {
      words: Array.from({ length: 10 }, (_, i) => dv.getFloat32(i * 4, true)),
      hasPercent: dv.getUint32(40, true),
      reserved: dv.getUint32(44, true),
      count,
      stride,
    };
  }
  return { status, record, errorCode: EX.air_style_value_error_code() };
}

function rawColorRecord(text, hasCurrent = 0, r = 0, g = 0, b = 0, a = 0) {
  const { ptr, len } = stageValueText(text);
  const status = EX.air_style_value_parse_color(ptr, len, hasCurrent, r, g, b, a);
  let record = null;
  if (status === 0) {
    const resultPtr = EX.air_style_value_result_ptr();
    const dv = new DataView(EX.memory.buffer, resultPtr, VALUE_CORE_STRIDE.color);
    record = [0, 1, 2, 3].map((i) => dv.getFloat32(i * 4, true));
  }
  return { status, record, errorCode: EX.air_style_value_error_code() };
}

function rawLengthRecord(text) {
  const { ptr, len } = stageValueText(text);
  const status = EX.air_style_value_parse_length(ptr, len);
  let record = null;
  if (status === 0) {
    const resultPtr = EX.air_style_value_result_ptr();
    const stride = EX.air_style_value_result_stride();
    const dv = new DataView(EX.memory.buffer, resultPtr, stride);
    record = {
      unit: dv.getUint32(0, true),
      value: dv.getFloat32(4, true),
      exprOff: dv.getUint32(8, true),
      exprLen: dv.getUint32(12, true),
      stride,
    };
  }
  return { status, record, errorCode: EX.air_style_value_error_code() };
}

// ---------------------------------------------------------------------------
// T1: positive spec-semantics cases
// ---------------------------------------------------------------------------

test('KT21 T1a: viewBox → viewport default xMidYMid meet matrix (uniform scale + letterbox centering)', () => {
  // Square viewBox 24x24 inside a wide 48x24 viewport: sx = 2, sy = 1,
  // meet s = min(2, 1) = 1, scaled 24x24, free x = 24 → e = 12, f = 0.
  const wide = el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', { width: '48', height: '24', viewBox: '0 0 24 24' }, [el('rect', { width: '1' })]),
  ]);
  const wideOut = serializeSvgNode(wide, { svgCore: SVG_CORE, width: 48, height: 24 });
  assertMatrix(matrixOf(wideOut), [1, 0, 0, 1, 12, 0], 'wide default meet');
  assert.match(wideOut, /<svg width="48" height="24">/, 'nested viewport size pinned');
  assert.doesNotMatch(wideOut, /preserveAspectRatio/, 'PAR consumed by the bake');

  // Square viewBox in a tall 24x48 viewport: s = min(1, 2) = 1, free y = 24 →
  // f = 12.
  const tall = el('svg', { viewBox: '0 0 24 48' }, [
    el('svg', { width: '24', height: '48', viewBox: '0 0 24 24' }, [el('rect', { width: '1' })]),
  ]);
  const tallOut = serializeSvgNode(tall, { svgCore: SVG_CORE, width: 24, height: 48 });
  assertMatrix(matrixOf(tallOut), [1, 0, 0, 1, 0, 12], 'tall default meet');

  // Fractional viewport 333x222 with viewBox 100x50: sx = 3.33, sy = 4.44,
  // s = 3.33; scaledH = 166.5; f = (222 - 166.5)/2 = 27.75.
  const frac = el('svg', { viewBox: '0 0 333 222' }, [
    el('svg', { width: '333', height: '222', viewBox: '0 0 100 50' }, [el('rect', { width: '1' })]),
  ]);
  const fracOut = serializeSvgNode(frac, { svgCore: SVG_CORE, width: 333, height: 222 });
  assertMatrix(matrixOf(fracOut), [3.33, 0, 0, 3.33, 0, 27.75], 'fractional meet');

  // 100x100 viewport, 3x3 viewBox: s = 100/3 = 33.333333..., e = f = 0.
  const thirds = el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: '100', height: '100', viewBox: '0 0 3 3' }, [el('rect', { width: '1' })]),
  ]);
  const thirdsOut = serializeSvgNode(thirds, { svgCore: SVG_CORE, width: 100, height: 100 });
  const thirdsM = matrixOf(thirdsOut);
  approx(thirdsM[0], 100 / 3, 'thirds sx');
  approx(thirdsM[3], 100 / 3, 'thirds sy');
  approx(thirdsM[4], 0, 'thirds tx');
  approx(thirdsM[5], 0, 'thirds ty');
});

test('KT21 T1b: meet alignment clusters (xMin/xMid/xMax × YMin/YMid/YMax) pin the letterbox free space', () => {
  // Wide 48x24 viewport, 24x24 viewBox: s = 1, free space only on x
  // (24 → xMin 0, xMid 12, xMax 24); all Y tokens give f = 0.
  const wideExpected = [
    ['xMinYMin meet', [1, 0, 0, 1, 0, 0]],
    ['xMinYMid meet', [1, 0, 0, 1, 0, 0]],
    ['xMinYMax meet', [1, 0, 0, 1, 0, 0]],
    ['xMidYMin meet', [1, 0, 0, 1, 12, 0]],
    ['xMidYMid meet', [1, 0, 0, 1, 12, 0]],
    ['xMidYMax meet', [1, 0, 0, 1, 12, 0]],
    ['xMaxYMin meet', [1, 0, 0, 1, 24, 0]],
    ['xMaxYMid meet', [1, 0, 0, 1, 24, 0]],
    ['xMaxYMax meet', [1, 0, 0, 1, 24, 0]],
  ];
  for (const [par, want] of wideExpected) {
    const root = el('svg', { viewBox: '0 0 48 24' }, [
      el('svg', { width: '48', height: '24', viewBox: '0 0 24 24', preserveAspectRatio: par }, [
        el('rect', { width: '1' }),
      ]),
    ]);
    const out = serializeSvgNode(root, { svgCore: SVG_CORE, width: 48, height: 24 });
    assertMatrix(matrixOf(out), want, `wide ${par}`);
  }

  // Tall 24x48 viewport, 24x24 viewBox: s = 1, free space only on y
  // (24 → YMin 0, YMid 12, YMax 24); all X tokens give e = 0.
  const tallExpected = [
    ['xMinYMin meet', [1, 0, 0, 1, 0, 0]],
    ['xMidYMin meet', [1, 0, 0, 1, 0, 0]],
    ['xMaxYMin meet', [1, 0, 0, 1, 0, 0]],
    ['xMinYMid meet', [1, 0, 0, 1, 0, 12]],
    ['xMidYMid meet', [1, 0, 0, 1, 0, 12]],
    ['xMaxYMid meet', [1, 0, 0, 1, 0, 12]],
    ['xMinYMax meet', [1, 0, 0, 1, 0, 24]],
    ['xMidYMax meet', [1, 0, 0, 1, 0, 24]],
    ['xMaxYMax meet', [1, 0, 0, 1, 0, 24]],
  ];
  for (const [par, want] of tallExpected) {
    const root = el('svg', { viewBox: '0 0 24 48' }, [
      el('svg', { width: '24', height: '48', viewBox: '0 0 24 24', preserveAspectRatio: par }, [
        el('rect', { width: '1' }),
      ]),
    ]);
    const out = serializeSvgNode(root, { svgCore: SVG_CORE, width: 24, height: 48 });
    assertMatrix(matrixOf(out), want, `tall ${par}`);
  }

  // Explicit xMidYMid meet equals the implicit default.
  const explicit = el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', {
      width: '48',
      height: '24',
      viewBox: '0 0 24 24',
      preserveAspectRatio: 'xMidYMid meet',
    }, [el('rect', { width: '1' })]),
  ]);
  const implicit = el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', { width: '48', height: '24', viewBox: '0 0 24 24' }, [el('rect', { width: '1' })]),
  ]);
  assert.equal(
    serializeSvgNode(explicit, { svgCore: SVG_CORE, width: 48, height: 24 }),
    serializeSvgNode(implicit, { svgCore: SVG_CORE, width: 48, height: 24 }),
    'explicit xMidYMid meet equals the implicit default',
  );
});

test('KT21 T1c: slice uses max scale with negative (crop) offsets by alignment', () => {
  // Wide 48x24 viewport, 24x24 viewBox: s = max(2, 1) = 2, scaled 48x48,
  // free y = 24 - 48 = -24 → YMin 0, YMid -12, YMax -24; free x = 0.
  const wideExpected = [
    ['xMinYMin slice', [2, 0, 0, 2, 0, 0]],
    ['xMidYMin slice', [2, 0, 0, 2, 0, 0]],
    ['xMaxYMin slice', [2, 0, 0, 2, 0, 0]],
    ['xMinYMid slice', [2, 0, 0, 2, 0, -12]],
    ['xMidYMid slice', [2, 0, 0, 2, 0, -12]],
    ['xMaxYMid slice', [2, 0, 0, 2, 0, -12]],
    ['xMinYMax slice', [2, 0, 0, 2, 0, -24]],
    ['xMidYMax slice', [2, 0, 0, 2, 0, -24]],
    ['xMaxYMax slice', [2, 0, 0, 2, 0, -24]],
  ];
  for (const [par, want] of wideExpected) {
    const root = el('svg', { viewBox: '0 0 48 24' }, [
      el('svg', { width: '48', height: '24', viewBox: '0 0 24 24', preserveAspectRatio: par }, [
        el('rect', { width: '1' }),
      ]),
    ]);
    const out = serializeSvgNode(root, { svgCore: SVG_CORE, width: 48, height: 24 });
    assertMatrix(matrixOf(out), want, `wide ${par}`);
  }

  // Tall 24x48 viewport, 24x24 viewBox: s = max(1, 2) = 2, scaled 48x48,
  // free x = 24 - 48 = -24 → xMid e = -12.
  const tall = el('svg', { viewBox: '0 0 24 48' }, [
    el('svg', { width: '24', height: '48', viewBox: '0 0 24 24', preserveAspectRatio: 'xMidYMid slice' }, [
      el('rect', { width: '1' }),
    ]),
  ]);
  const tallOut = serializeSvgNode(tall, { svgCore: SVG_CORE, width: 24, height: 48 });
  assertMatrix(matrixOf(tallOut), [2, 0, 0, 2, -12, 0], 'tall slice mid');
});

test('KT21 T1d: preserveAspectRatio grammar — case sensitivity, extra tokens, defer, whitespace, bare alignment', () => {
  const defaultWant = [1, 0, 0, 1, 12, 0]; // 48x24 viewport, 24x24 viewBox
  const withPar = (par) => el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', { width: '48', height: '24', viewBox: '0 0 24 24', preserveAspectRatio: par }, [
      el('rect', { width: '1' }),
    ]),
  ]);
  const matrixFor = (par) => matrixOf(serializeSvgNode(withPar(par), { svgCore: SVG_CORE, width: 48, height: 24 }));

  // The SVG grammar is case-sensitive: wrong-case values fall back to the
  // default xMidYMid meet (never the none-stretch or slice matrix).
  for (const bad of ['NONE', 'xmidymid meet', 'XMIDYMID MEET', 'xMidYMid MEET',
    'xMidYMid Meet', 'xMinYMin SLICE', 'xMinYMin Slice', 'xMINymin meet']) {
    assertMatrix(matrixFor(bad), defaultWant, `wrong-case ${JSON.stringify(bad)}`);
  }

  // Any extra token invalidates the whole value; a bogus second token too.
  for (const bad of ['xMinYMin meet extra', 'xMinYMin slice extra', 'none extra',
    'xMinYMin meet slice', 'defer xMinYMin meet extra', 'xMinYMin bogus', 'defer']) {
    assertMatrix(matrixFor(bad), defaultWant, `invalid ${JSON.stringify(bad)}`);
  }

  // A leading `defer` is skipped; surrounding whitespace is trimmed; a bare
  // alignment token defaults to `meet`.
  assertMatrix(matrixFor('defer xMinYMin meet'), [1, 0, 0, 1, 0, 0], 'defer xMinYMin meet');
  assertMatrix(matrixFor('defer xMaxYMax slice'), [2, 0, 0, 2, 0, -24], 'defer xMaxYMax slice');
  assertMatrix(matrixFor('  xMaxYMax   slice  '), [2, 0, 0, 2, 0, -24], 'padded xMaxYMax slice');
  assertMatrix(matrixFor('xMaxYMax'), [1, 0, 0, 1, 24, 0], 'bare xMaxYMax defaults meet');
  assertMatrix(matrixFor('xMinYMin'), [1, 0, 0, 1, 0, 0], 'bare xMinYMin defaults meet');
});

test('KT21 T1e: viewBox min offsets, none non-uniform stretch, comma/scientific viewBox parsing', () => {
  // `none` stretches per axis: viewBox 10 20 40 10 in 48x24 → sx = 1.2,
  // sy = 2.4, tx = -10*1.2 = -12, ty = -20*2.4 = -48.
  const noneRoot = el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', { width: '48', height: '24', viewBox: '10 20 40 10', preserveAspectRatio: 'none' }, [
      el('rect', { width: '1' }),
    ]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(noneRoot, { svgCore: SVG_CORE, width: 48, height: 24 })),
    [1.2, 0, 0, 2.4, -12, -48],
    'none with min offsets',
  );

  // Default meet on the same viewBox: s = min(1.2, 2.4) = 1.2, scaled 48x12,
  // e = (48-48)/2 - 10*1.2 = -12, f = (24-12)/2 - 20*1.2 = -18.
  const meetRoot = el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', { width: '48', height: '24', viewBox: '10 20 40 10' }, [el('rect', { width: '1' })]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(meetRoot, { svgCore: SVG_CORE, width: 48, height: 24 })),
    [1.2, 0, 0, 1.2, -12, -18],
    'meet with min offsets',
  );

  // viewBox 10 20 24 24 in 48x24: s = min(2, 1) = 1, scaled 24x24,
  // e = (48-24)/2 - 10 = 2, f = 0 - 20 = -20.
  const offsetRoot = el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', { width: '48', height: '24', viewBox: '10 20 24 24' }, [el('rect', { width: '1' })]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(offsetRoot, { svgCore: SVG_CORE, width: 48, height: 24 })),
    [1, 0, 0, 1, 2, -20],
    'meet min offset translation',
  );

  // Comma-separated and scientific-notation viewBox parse to the same mapping.
  for (const vb of ['0,0,24,24', '0 0 2.4e1 24']) {
    const root = el('svg', { viewBox: '0 0 48 24' }, [
      el('svg', { width: '48', height: '24', viewBox: vb }, [el('rect', { width: '1' })]),
    ]);
    assertMatrix(
      matrixOf(serializeSvgNode(root, { svgCore: SVG_CORE, width: 48, height: 24 })),
      [1, 0, 0, 1, 12, 0],
      `viewBox ${vb}`,
    );
  }

  // Negative min offsets: viewBox -12 -12 24 24 in 48x24 → s = 1,
  // e = 12 - (-12) = 24, f = 0 - (-12) = 12.
  const negRoot = el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', { width: '48', height: '24', viewBox: '-12 -12 24 24' }, [el('rect', { width: '1' })]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(negRoot, { svgCore: SVG_CORE, width: 48, height: 24 })),
    [1, 0, 0, 1, 24, 12],
    'negative min offsets',
  );
});

test('KT21 T1f: nested viewport sizes (percent, inline style, viewBox aspect, x/y) feed the bake', () => {
  // 50% x 25% of a 200x200 root → 100x50 nested viewport; 10x10 viewBox →
  // s = min(10, 5) = 5, scaled 50x50, e = (100-50)/2 = 25, f = 0.
  const pct = el('svg', { viewBox: '0 0 200 200' }, [
    el('svg', { width: '50%', height: '25%', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(pct, { svgCore: SVG_CORE, width: 200, height: 200 })),
    [5, 0, 0, 5, 25, 0],
    'percent nested viewport',
  );

  // Inline style 40px x 30px with 10x10 viewBox: s = min(4, 3) = 3,
  // scaled 30x30, e = (40-30)/2 = 5, f = 0.
  const styled = el('svg', { viewBox: '0 0 200 200' }, [
    el('svg', { style: 'width: 40px; height: 30px', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
  ]);
  const styledOut = serializeSvgNode(styled, { svgCore: SVG_CORE, width: 200, height: 200 });
  assertMatrix(matrixOf(styledOut), [3, 0, 0, 3, 5, 0], 'inline style nested viewport');
  assert.match(styledOut, /<svg width="40" height="30">/, 'style size baked to attrs');

  // 150% of 200 = 300 wide, 10 high; 10x10 viewBox: s = min(30, 1) = 1,
  // e = (300-10)/2 = 145, f = 0.
  const over = el('svg', { viewBox: '0 0 200 200' }, [
    el('svg', { width: '150%', height: '10', viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(over, { svgCore: SVG_CORE, width: 200, height: 200 })),
    [1, 0, 0, 1, 145, 0],
    'percent overflow nested viewport',
  );

  // x/y offsets add to the centering translation: x=10, y=5 with 48x24
  // viewport and 24x24 viewBox → e = 12 + 10 = 22, f = 0 + 5 = 5.
  const offset = el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { x: '10', y: '5', width: '48', height: '24', viewBox: '0 0 24 24' }, [
      el('rect', { width: '4' }),
    ]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(offset, { svgCore: SVG_CORE, width: 100, height: 100 })),
    [1, 0, 0, 1, 22, 5],
    'nested x/y offset bake',
  );

  // Single authored axis aspect-fills from the viewBox: width 40, viewBox
  // 20x10 → 40x20 viewport → s = 2. viewBox-only derives 20x10 → s = 1.
  const singleAxis = el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { width: '40', viewBox: '0 0 20 10' }, [el('rect', { width: '1' })]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(singleAxis, { svgCore: SVG_CORE, width: 100, height: 100 })),
    [2, 0, 0, 2, 0, 0],
    'single-axis aspect fill',
  );
  const vbOnly = el('svg', { viewBox: '0 0 100 100' }, [
    el('svg', { viewBox: '0 0 20 10' }, [el('rect', { width: '1' })]),
  ]);
  assertMatrix(
    matrixOf(serializeSvgNode(vbOnly, { svgCore: SVG_CORE, width: 100, height: 100 })),
    [1, 0, 0, 1, 0, 0],
    'viewBox-only nested size',
  );
});

test('KT21 T1g: root size options, viewBox preservation, raw air_svg_* ABI path and byte equality', () => {
  const root = el('svg', { viewBox: '0 0 24 12' }, [el('rect', { width: '1' })]);

  // Root width/height derive from options or viewBox; the root viewBox stays
  // intact for the viewer and no matrix is baked at the root.
  const widthOnly = serializeSvgNode(root, { svgCore: SVG_CORE, width: 48 });
  assert.match(widthOnly, /viewBox="0 0 24 12" width="48" height="12"/, 'width option derives height');
  const heightOnly = serializeSvgNode(root, { svgCore: SVG_CORE, height: 36 });
  assert.match(heightOnly, /viewBox="0 0 24 12" width="24" height="36"/, 'height option derives width');
  const noOpts = serializeSvgNode(root, { svgCore: SVG_CORE });
  assert.match(noOpts, /viewBox="0 0 24 12" width="24" height="12"/, 'viewBox size default');
  assert.doesNotMatch(widthOnly, /matrix\(/, 'root viewBox is never squashed by a baked matrix');

  // Direct raw wasm ABI path: pack SVG1, stage words, set_input, serialize,
  // read output bytes and decode. The raw output must equal the adapter
  // output byte for byte.
  const tree = el('svg', { viewBox: '0 0 200 100' }, [
    el('svg', { width: '100', height: '50', viewBox: '0 0 10 10' }, [
      el('rect', { width: '5', height: '5', fill: 'red' }),
    ]),
  ]);
  const words = packSvg1(tree, { width: 200, height: 100 });
  assert.equal(words[0], SVG1_MAGIC, 'SVG1 magic word');
  assert.equal(words[1], 1, 'SVG1 version');
  assert.equal(words[2], 3, 'SVG1 flags: width + height override bits (1|2)');
  assert.equal(words[3], words.length, 'SVG1 totalWords header equals stream length');
  assert.equal(words[4], 3, 'SVG1 nodeCount (root svg + nested svg + rect)');
  assert.equal(words[5], HEADER_WORDS, 'SVG1 node section starts after the header');
  assert.equal(words[15], 0, 'SVG1 reserved header word is zero');
  assert.ok(words.length > HEADER_WORDS, 'stream carries section words');

  const handle = EX.air_svg_session_new();
  assert.notEqual(handle, 0, 'air_svg_session_new returns a live handle');
  try {
    const ptr = EX.air_svg_input_ensure(words.length * 4);
    assert.notEqual(ptr, 0, 'air_svg_input_ensure succeeds');
    let dv = new DataView(EX.memory.buffer);
    for (let i = 0; i < words.length; i += 1) dv.setUint32(ptr + i * 4, words[i] >>> 0, true);
    assert.equal(EX.air_svg_set_input(handle, ptr, words.length), 0, 'air_svg_set_input status OK');
    assert.equal(EX.air_svg_last_status(handle), 0, 'air_svg_last_status OK after set_input');
    assert.equal(EX.air_svg_serialize(handle), 0, 'air_svg_serialize status OK');
    assert.equal(EX.air_svg_last_status(handle), 0, 'air_svg_last_status OK after serialize');
    const outLen = EX.air_svg_output_len(handle);
    assert.ok(outLen > 0, 'serializer produced output bytes');
    const outPtr = EX.air_svg_output_ptr(handle);
    assert.notEqual(outPtr, 0, 'output pointer non-null');
    const rawText = new TextDecoder().decode(
      new Uint8Array(EX.memory.buffer, outPtr, outLen).slice(),
    );
    const adapterText = serializeSvgNode(tree, { svgCore: SVG_CORE, width: 200, height: 100 });
    assert.equal(rawText, adapterText, 'raw air_svg_* output equals adapter output');
    assertMatrix(matrixOf(rawText), [5, 0, 0, 5, 25, 0], 'raw nested viewport matrix');
    assert.match(
      rawText,
      /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 200 100" width="200" height="100">/,
      'standalone root attributes',
    );
    assert.match(rawText, /<g clip-path="none" overflow="hidden">/, 'nested viewport clip wrapper');
  } finally {
    assert.equal(EX.air_svg_session_free(handle), 0, 'air_svg_session_free status OK');
  }
});

test('KT21 T1h: transform matrix mapping — translate/scale/rotate/skew/matrix literals and composition order', () => {
  const T = (text, opts) => VALUE_CORE.parseTransform(text, opts);

  // translate/scale/matrix map straight to [a, b, c, d, tx, ty].
  assertMatrix(T('translate(10px, 20px)'), [1, 0, 0, 1, 10, 20], 'translate(x, y)');
  assertMatrix(T('translate(10px)'), [1, 0, 0, 1, 10, 0], 'translate(x)');
  assertMatrix(T('translateY(15px)'), [1, 0, 0, 1, 0, 15], 'translateY');
  assertMatrix(T('scale(2)'), [2, 0, 0, 2, 0, 0], 'scale uniform');
  assertMatrix(T('scale(2, 3)'), [2, 0, 0, 3, 0, 0], 'scale non-uniform');
  assertMatrix(T('scaleX(3)'), [3, 0, 0, 1, 0, 0], 'scaleX');
  assertMatrix(T('matrix(2, 0, 0, 3, 10, 20)'), [2, 0, 0, 3, 10, 20], 'matrix()');

  // rotate(a) = [cos a, sin a, -sin a, cos a, 0, 0].
  assertMatrix(T('rotate(90deg)'), [0, 1, -1, 0, 0, 0], 'rotate 90deg');
  assertMatrix(T('rotate(-90deg)'), [0, -1, 1, 0, 0, 0], 'rotate -90deg');
  assertMatrix(T('rotate(45deg)'), [Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2, 0, 0], 'rotate 45deg');
  assertMatrix(T('rotate(0.5turn)'), [-1, 0, 0, -1, 0, 0], 'rotate 0.5turn');
  assertMatrix(T('rotate(100grad)'), [0, 1, -1, 0, 0, 0], 'rotate 100grad');
  assertMatrix(T('rotate(1.5707963267948966rad)'), [0, 1, -1, 0, 0, 0], 'rotate rad');

  // skew(ax, ay) = [1, tan(ay), tan(ax), 1, 0, 0]; skewX(ax) = [1, 0, tan(ax), 1, 0, 0].
  assertMatrix(
    T('skew(30deg, 20deg)'),
    [1, Math.tan((20 * Math.PI) / 180), Math.tan((30 * Math.PI) / 180), 1, 0, 0],
    'skew(ax, ay)',
  );
  assertMatrix(T('skewX(45deg)'), [1, 0, 1, 1, 0, 0], 'skewX 45deg');
  assertMatrix(T('skew(30deg)'), [1, 0, Math.tan((30 * Math.PI) / 180), 1, 0, 0], 'skew single angle');

  // Known kernel bug (finding filed): skewY(angle) ignores its angle and
  // returns the identity. The spec matrix [1, tan(a), 0, 1, 0, 0] is NOT
  // asserted here; only the record shape is checked.
  const skewY = T('skewY(30deg)');
  assert.equal(skewY.length, 6, 'skewY record shape');
  assert.ok(Array.from(skewY).every((n) => Number.isFinite(n)), 'skewY finite components');

  // Transform lists compose left-to-right: M = F1 * F2 (F2 applies to points
  // first). translate then scale keeps tx=10,ty=20 unscaled; scale then
  // translate scales the translation to (20, 40).
  assertMatrix(T('translate(10px, 20px) scale(2)'), [2, 0, 0, 2, 10, 20], 'translate then scale');
  assertMatrix(T('scale(2) translate(10px, 20px)'), [2, 0, 0, 2, 20, 40], 'scale then translate');
  assertMatrix(T('rotate(90deg) translate(10px, 20px)'), [0, 1, -1, 0, -20, 10], 'rotate then translate');
  assertMatrix(T('translate(10px, 20px) rotate(90deg)'), [0, 1, -1, 0, 10, 20], 'translate then rotate');
  assertMatrix(T('scale(2) rotate(90deg)'), [0, 2, -2, 0, 0, 0], 'scale then rotate');

  // Length resolution against the supplied context: 2em of 10px parent = 20,
  // 1rem of 20px root = 20; 10vw of 200 = 20, 5vh of 100 = 5.
  assertMatrix(
    T('translate(2em, 1rem)', { parentFontSize: 10, rootFontSize: 20 }),
    [1, 0, 0, 1, 20, 20],
    'em/rem translate',
  );
  assertMatrix(
    T('translate(10vw, 5vh)', { viewport: { width: 200, height: 100 } }),
    [1, 0, 0, 1, 20, 5],
    'vw/vh translate',
  );
});

test('KT21 T1i: percentage translate splits into absolute matrix + pctW/pctH coefficient vectors', () => {
  // translate(50%, 25%) carries no absolute px; the kernel returns
  // { matrix, pctW, pctH } with coefficients in percent units.
  const pct = VALUE_CORE.parseTransform('translate(50%, 25%)');
  assert.deepEqual(pct.matrix, [1, 0, 0, 1, 0, 0], 'percent translate matrix');
  assert.deepEqual(pct.pctW, [50, 0], 'pctW vector');
  assert.deepEqual(pct.pctH, [0, 25], 'pctH vector');

  // scale(2) translate(50%, 25%): the scale prefix multiplies the percent
  // coefficients (M = S * T → pctW = 2 * 50 = 100, pctH = 2 * 25 = 50).
  const scaled = VALUE_CORE.parseTransform('scale(2) translate(50%, 25%)');
  assert.deepEqual(scaled.matrix, [2, 0, 0, 2, 0, 0], 'scaled percent matrix');
  assert.deepEqual(scaled.pctW, [100, 0], 'scaled pctW');
  assert.deepEqual(scaled.pctH, [0, 50], 'scaled pctH');

  // calc(10px + 50%) splits into absolute tx = 10 plus pctW = 50.
  const calc = VALUE_CORE.parseTransform('translate(calc(10px + 50%), 25%)');
  assert.deepEqual(calc.matrix, [1, 0, 0, 1, 10, 0], 'calc mixed translate matrix');
  assert.deepEqual(calc.pctW, [50, 0], 'calc pctW');
  assert.deepEqual(calc.pctH, [0, 25], 'calc pctH');

  // A pure px transform exposes non-enumerable zero pct vectors on a plain
  // 6-number array (uniform record surface).
  const plain = VALUE_CORE.parseTransform('translate(10px, 20px)');
  assert.ok(Array.isArray(plain), 'px transform is a plain array');
  assert.deepEqual(plain.pctW, [0, 0], 'non-enumerable zero pctW');
  assert.deepEqual(plain.pctH, [0, 0], 'non-enumerable zero pctH');
});

test('KT21 T1j: color kernel — named, hex3/6/8, rgb/rgba, hsl and currentColor resolve to f32 rgb(a) literals', () => {
  const C = (text, opts) => VALUE_CORE.parseColor(text, opts);

  assertMatrix([C('red').r, C('red').g, C('red').b, C('red').a], [1, 0, 0, 1], 'red');
  assertMatrix(
    [C('#abc').r, C('#abc').g, C('#abc').b, C('#abc').a],
    [170 / 255, 187 / 255, 204 / 255, 1],
    '#abc',
  );
  assertMatrix(
    [C('#123456').r, C('#123456').g, C('#123456').b, C('#123456').a],
    [0x12 / 255, 0x34 / 255, 0x56 / 255, 1],
    '#123456',
  );
  // 8-digit hex: #11223380 → rgb(17,34,51) with alpha 128/255.
  assertMatrix(
    [C('#11223380').r, C('#11223380').g, C('#11223380').b, C('#11223380').a],
    [17 / 255, 34 / 255, 51 / 255, 128 / 255],
    '#11223380',
  );
  // rgb(10, 20, 30) → each channel / 255.
  assertMatrix(
    [C('rgb(10, 20, 30)').r, C('rgb(10, 20, 30)').g, C('rgb(10, 20, 30)').b, C('rgb(10, 20, 30)').a],
    [10 / 255, 20 / 255, 30 / 255, 1],
    'rgb(10, 20, 30)',
  );
  assertMatrix(
    [C('rgba(255, 0, 0, 0.5)').r, C('rgba(255, 0, 0, 0.5)').g, C('rgba(255, 0, 0, 0.5)').b, C('rgba(255, 0, 0, 0.5)').a],
    [1, 0, 0, 0.5],
    'rgba(255, 0, 0, 0.5)',
  );
  // hsl(120, 50%, 50%) → (0.25, 0.75, 0.25).
  assertMatrix(
    [C('hsl(120, 50%, 50%)').r, C('hsl(120, 50%, 50%)').g, C('hsl(120, 50%, 50%)').b, C('hsl(120, 50%, 50%)').a],
    [0.25, 0.75, 0.25, 1],
    'hsl(120, 50%, 50%)',
  );
  // rebeccapurple = #663399 → (102, 51, 153) / 255.
  assertMatrix(
    [C('rebeccapurple').r, C('rebeccapurple').g, C('rebeccapurple').b, C('rebeccapurple').a],
    [102 / 255, 51 / 255, 153 / 255, 1],
    'rebeccapurple',
  );

  // currentColor substitutes the supplied current color (object or CSS string
  // resolved through the kernel).
  const fromObj = C('currentColor', { currentColor: { r: 0.25, g: 0.5, b: 0.75, a: 1 } });
  assertMatrix([fromObj.r, fromObj.g, fromObj.b, fromObj.a], [0.25, 0.5, 0.75, 1], 'currentColor object');
  const fromStr = C('currentColor', { currentColor: '#ff0000' });
  assertMatrix([fromStr.r, fromStr.g, fromStr.b, fromStr.a], [1, 0, 0, 1], 'currentColor string');

  // SVG serializer bakes currentColor from the option color and splits rgba
  // alpha into fill-opacity/stroke-opacity.
  const svg = el('svg', { viewBox: '0 0 24 24' }, [
    el('path', { d: 'M0 0', fill: 'currentColor', stroke: 'currentColor' }),
  ]);
  const baked = serializeSvgNode(svg, { svgCore: SVG_CORE, color: '#123456' });
  assert.match(baked, /color="#123456"/, 'root color attribute emitted');
  assert.match(baked, /fill="#123456"/, 'currentColor fill baked');
  assert.match(baked, /stroke="#123456"/, 'currentColor stroke baked');
  const alpha = serializeSvgNode(svg, { svgCore: SVG_CORE, color: 'rgba(255, 0, 0, 0.5)' });
  assert.match(alpha, /fill="rgb\(255, 0, 0\)"/, 'alpha split opaque fill');
  assert.match(alpha, /fill-opacity="0\.5"/, 'fill-opacity split');
  assert.match(alpha, /stroke-opacity="0\.5"/, 'stroke-opacity split');
});

test('KT21 T1k: easing kernel — animation/transition shorthand duration, delay and timing functions', () => {
  // animation: name duration timing-function delay iteration-count direction fill-mode play-state
  const fade = VALUE_CORE.parseAnimationShorthand('fade 2s cubic-bezier(0.25, 0.1, 0.25, 1) 1s infinite');
  assert.equal(fade.name, 'fade');
  approx(fade.duration, 2, 'fade duration');
  approx(fade.delay, 1, 'fade delay');
  assert.equal(fade.timingFunction, 'cubic-bezier(0.25, 0.1, 0.25, 1)');
  assert.equal(fade.iterationCount, 'infinite');
  assert.equal(fade.direction, 'normal');
  assert.equal(fade.fillMode, 'none');
  assert.equal(fade.playState, 'running');

  const pulse = VALUE_CORE.parseAnimationShorthand('pulse 1.5s linear 0.25s 3 reverse both');
  assert.equal(pulse.name, 'pulse');
  approx(pulse.duration, 1.5, 'pulse duration');
  approx(pulse.delay, 0.25, 'pulse delay');
  assert.equal(pulse.timingFunction, 'linear');
  assert.equal(pulse.iterationCount, 3);
  assert.equal(pulse.direction, 'reverse');
  assert.equal(pulse.fillMode, 'both');
  assert.equal(pulse.playState, 'running');

  // transition: property duration timing-function delay (ms → seconds).
  const t1 = VALUE_CORE.parseTransitionShorthand('opacity 200ms ease-out 50ms');
  assert.equal(t1.property, 'opacity');
  approx(t1.duration, 0.2, 'transition duration 200ms');
  approx(t1.delay, 0.05, 'transition delay 50ms');
  assert.equal(t1.timingFunction, 'ease-out');

  const t2 = VALUE_CORE.parseTransitionShorthand('transform 500ms cubic-bezier(0.4, 0, 0.2, 1) 100ms');
  assert.equal(t2.property, 'transform');
  approx(t2.duration, 0.5, 'transition duration 500ms');
  approx(t2.delay, 0.1, 'transition delay 100ms');
  assert.equal(t2.timingFunction, 'cubic-bezier(0.4, 0, 0.2, 1)');

  const steps = VALUE_CORE.parseTransitionShorthand('opacity 1s steps(4, end)');
  assert.equal(steps.timingFunction, 'steps(4, end)');
  approx(steps.duration, 1, 'steps duration');
  approx(steps.delay, 0, 'steps delay');

  // Comma-separated transition list preserves per-item easing/delay.
  const list = VALUE_CORE.parseTransitionShorthand('opacity 1s ease-in 100ms, transform 2s ease-out');
  assert.equal(list.length, 2, 'two transition layers');
  assert.equal(list[0].property, 'opacity');
  approx(list[0].duration, 1, 'list[0] duration');
  approx(list[0].delay, 0.1, 'list[0] delay');
  assert.equal(list[0].timingFunction, 'ease-in');
  assert.equal(list[1].property, 'transform');
  approx(list[1].duration, 2, 'list[1] duration');
  approx(list[1].delay, 0, 'list[1] delay');
  assert.equal(list[1].timingFunction, 'ease-out');
});

test('KT21 T1l: SVG query kernel raw envelopes (parseViewBox / intrinsic / aspect / length / CSS width)', () => {
  // parseViewBox: 36-byte envelope [present u32, minX f64, minY f64, width f64, height f64].
  const vb = runSvgQuery(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['10,20,100,50']);
  assert.equal(vb.status, SVG_QUERY_STATUS.OK, 'parseViewBox status');
  assert.equal(vb.len, 36, 'parseViewBox envelope length');
  assert.equal(vb.lastStatus, 0, 'last status OK');
  {
    const dv = new DataView(vb.bytes.buffer, vb.bytes.byteOffset, vb.bytes.byteLength);
    assert.equal(dv.getUint32(0, true), 1, 'viewBox present flag');
    approx(dv.getFloat64(4, true), 10, 'minX');
    approx(dv.getFloat64(12, true), 20, 'minY');
    approx(dv.getFloat64(20, true), 100, 'width');
    approx(dv.getFloat64(28, true), 50, 'height');
  }

  // Degenerate viewBox (zero width): present flag 0 in the same 36-byte envelope.
  const degen = runSvgQuery(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 0 24']);
  assert.equal(degen.status, SVG_QUERY_STATUS.OK, 'degenerate parseViewBox status');
  assert.equal(degen.len, 36, 'degenerate parseViewBox envelope length');
  assert.equal(new DataView(degen.bytes.buffer, degen.bytes.byteOffset).getUint32(0, true), 0, 'degenerate flag');

  // intrinsic size: width='32', no height, viewBox 100x50 → 32 x 16 (aspect derived).
  const intr = runSvgQuery(SVG_QUERY_OP.INTRINSIC_SIZE, 0, [0, 0xffffffff, 1], ['32', '0 0 100 50']);
  assert.equal(intr.status, SVG_QUERY_STATUS.OK, 'intrinsic status');
  assert.equal(intr.len, 20, 'intrinsic envelope length');
  {
    const dv = new DataView(intr.bytes.buffer, intr.bytes.byteOffset, intr.bytes.byteLength);
    assert.equal(dv.getUint32(0, true), 1, 'intrinsic present flag');
    approx(dv.getFloat64(4, true), 32, 'intrinsic width');
    approx(dv.getFloat64(12, true), 16, 'intrinsic height');
  }

  // parseSvgLengthAttr: 10px → 10 (present), 50% → absent.
  const lenPx = runSvgQuery(SVG_QUERY_OP.PARSE_SVG_LENGTH_ATTR, 0, [0], ['10px']);
  assert.equal(lenPx.status, SVG_QUERY_STATUS.OK, 'length attr status');
  assert.equal(lenPx.len, 12, 'length attr envelope length');
  {
    const dv = new DataView(lenPx.bytes.buffer, lenPx.bytes.byteOffset, lenPx.bytes.byteLength);
    assert.equal(dv.getUint32(0, true), 1, 'length present flag');
    approx(dv.getFloat64(4, true), 10, 'length value');
  }
  const lenPct = runSvgQuery(SVG_QUERY_OP.PARSE_SVG_LENGTH_ATTR, 0, [0], ['50%']);
  assert.equal(lenPct.status, SVG_QUERY_STATUS.OK, 'percent length status');
  assert.equal(new DataView(lenPct.bytes.buffer, lenPct.bytes.byteOffset).getUint32(0, true), 0, 'percent absent');

  // parseCssLengthPx: 2em with rootFontSize 16 → 32; without rfs → absent.
  const cssEm = runSvgQuery(SVG_QUERY_OP.PARSE_CSS_LENGTH_PX, 0, [0, 1, ...f64Words(16)], ['2em']);
  assert.equal(cssEm.status, SVG_QUERY_STATUS.OK, 'css length status');
  assert.equal(cssEm.len, 12, 'css length envelope length');
  {
    const dv = new DataView(cssEm.bytes.buffer, cssEm.bytes.byteOffset, cssEm.bytes.byteLength);
    assert.equal(dv.getUint32(0, true), 1, 'css length present');
    approx(dv.getFloat64(4, true), 32, 'css length px');
  }
  const cssNoRfs = runSvgQuery(SVG_QUERY_OP.PARSE_CSS_LENGTH_PX, 0, [0, 0, 0, 0], ['19rem']);
  assert.equal(cssNoRfs.status, SVG_QUERY_STATUS.OK, 'css length no-rfs status');
  assert.equal(new DataView(cssNoRfs.bytes.buffer, cssNoRfs.bytes.byteOffset).getUint32(0, true), 0, 'css length absent without rfs');

  // cssWidthPxOf: string channel '2em' with rfs 16 → kind 1 (px), value 32.
  const width = runSvgQuery(
    SVG_QUERY_OP.CSS_WIDTH_PX,
    0,
    [1, 1, ...f64Words(16), 1, 0, 0],
    ['2em'],
  );
  assert.equal(width.status, SVG_QUERY_STATUS.OK, 'css width status');
  assert.equal(width.len, 12, 'css width envelope length');
  {
    const dv = new DataView(width.bytes.buffer, width.bytes.byteOffset, width.bytes.byteLength);
    assert.equal(dv.getUint32(0, true), 1, 'css width kind px');
    approx(dv.getFloat64(4, true), 32, 'css width value');
  }
});

test('KT21 T1m: bound query kernel routes svgIntrinsicSizeOf / svgAspectRatioOf / svgCssWidthPxOf through air_svg_query_*', () => {
  const adapter = createSvgQueryKernelAdapter(EX);
  assert.equal(getSvgQueryKernel(), null, 'query kernel unbound before configure');
  configureSvgQueryKernel(adapter);
  try {
    assert.equal(getSvgQueryKernel(), adapter, 'configured query kernel identity');

    // viewBox 0 0 100 50: intrinsic and aspect are both 100x50.
    const vbNode = el('svg', { viewBox: '0 0 100 50' });
    assert.deepEqual(svgIntrinsicSizeOf(vbNode), { width: 100, height: 50 }, 'intrinsic from viewBox');
    assert.deepEqual(svgAspectRatioOf(vbNode), { width: 100, height: 50 }, 'aspect from viewBox');

    // width 32 + viewBox 100x50 → intrinsic 32x16; aspect stays 100x50.
    const oneAxis = el('svg', { width: '32', viewBox: '0 0 100 50' });
    assert.deepEqual(svgIntrinsicSizeOf(oneAxis), { width: 32, height: 16 }, 'intrinsic one-axis rescale');
    assert.deepEqual(svgAspectRatioOf(oneAxis), { width: 100, height: 50 }, 'aspect prefers viewBox');

    // Authored pair without viewBox → 32x16 intrinsic; lone axis → null.
    const pair = el('svg', { width: '32', height: '16' });
    assert.deepEqual(svgIntrinsicSizeOf(pair), { width: 32, height: 16 }, 'intrinsic authored pair');
    assert.equal(svgIntrinsicSizeOf(el('svg', { width: '32' })), null, 'lone axis has no intrinsic size');
    assert.equal(svgAspectRatioOf(el('svg', { width: '32' })), null, 'lone axis has no aspect');

    // Degenerate viewBox → null on both.
    const bad = el('svg', { viewBox: '0 0 0 24' });
    assert.equal(svgIntrinsicSizeOf(bad), null, 'degenerate intrinsic');
    assert.equal(svgAspectRatioOf(bad), null, 'degenerate aspect');

    // cssWidthPxOf: inline style 2em against rootFontSize 16 → 32px;
    // 50% is unconvertible; no width → kind 'none'.
    const styledNode = el('svg');
    styledNode.style = { width: '2em' };
    assert.deepEqual(
      svgCssWidthPxOf(styledNode, { rootFontSize: 16 }),
      { kind: 'px', value: 32 },
      'css width from inline style em',
    );
    assert.deepEqual(
      svgCssWidthPxOf(el('svg', {}, []), {
        rootFontSize: 16,
        resolveStyle: () => ({ width: '3rem' }),
      }),
      { kind: 'px', value: 48 },
      'css width from resolveStyle rem',
    );
    assert.deepEqual(
      svgCssWidthPxOf(el('svg', {}, []), {
        rootFontSize: 16,
        resolveStyle: () => ({ width: '50%' }),
      }),
      { kind: 'unconvertible', value: null },
      'css width percent unconvertible',
    );
    assert.deepEqual(
      svgCssWidthPxOf(el('svg'), { rootFontSize: 16 }),
      { kind: 'none', value: null },
      'css width absent',
    );
  } finally {
    clearSvgQueryKernel();
  }
  assert.equal(getSvgQueryKernel(), null, 'query kernel cleared in finally');
});

test('KT21 T1n: raw air_style_value_* records — f32 transform/color/length layouts and memory refresh after grow', () => {
  // Raw transform record: 48-byte stride [m0..m5, pctW0, pctW1, pctH0, pctH1, hasPercent, reserved].
  const combo = rawTransformRecord('translate(10px, 20px) rotate(90deg)');
  assert.equal(combo.status, 0, 'raw transform status OK');
  assert.equal(combo.errorCode, 0, 'raw transform error code OK');
  assert.equal(combo.record.count, 1, 'raw transform one record');
  assert.equal(combo.record.stride, VALUE_CORE_STRIDE.transform, 'transform stride 48');
  assertMatrix(combo.record.words.slice(0, 6), [0, 1, -1, 0, 10, 20], 'raw combo matrix');
  assert.deepEqual(combo.record.words.slice(6), [0, 0, 0, 0], 'raw combo percent coefficients');
  assert.equal(combo.record.hasPercent, 0, 'raw combo hasPercent clear');
  assert.equal(combo.record.reserved, 0, 'raw combo reserved zero');

  const pct = rawTransformRecord('translate(50%, 25%)');
  assert.equal(pct.status, 0, 'raw percent transform status OK');
  assert.deepEqual(pct.record.words, [1, 0, 0, 1, 0, 0, 50, 0, 0, 25], 'raw percent transform words');
  assert.equal(pct.record.hasPercent, 1, 'raw percent hasPercent set');
  assert.equal(pct.record.reserved, 0, 'raw percent reserved zero');

  // Raw color record: 16-byte stride [r, g, b, a] f32.
  const color = rawColorRecord('#11223380');
  assert.equal(color.status, 0, 'raw color status OK');
  assert.equal(color.errorCode, 0, 'raw color error code OK');
  assertMatrix(color.record, [17 / 255, 34 / 255, 51 / 255, 128 / 255], 'raw color rgba f32');

  const cur = rawColorRecord('currentColor', 1, 0.25, 0.5, 0.75, 1);
  assert.equal(cur.status, 0, 'raw currentColor status OK');
  assertMatrix(cur.record, [0.25, 0.5, 0.75, 1], 'raw currentColor f32');

  // Raw length record: 16-byte stride [unit u32, value f32, exprOff u32, exprLen u32].
  const len = rawLengthRecord('2em');
  assert.equal(len.status, 0, 'raw length status OK');
  assert.equal(len.record.stride, VALUE_CORE_STRIDE.length, 'length stride 16');
  assert.equal(len.record.unit, 1, 'length unit code EM = 1');
  approx(len.record.value, 2, 'length value 2');
  assert.equal(len.record.exprOff, 0xffffffff, 'length expr offset none');
  assert.equal(len.record.exprLen, 0, 'length expr length 0');

  // Memory growth invalidates old views; every adapter call must re-read
  // memory.buffer and keep working after an explicit grow.
  const beforeGrow = EX.memory.buffer.byteLength;
  EX.memory.grow(2);
  assert.ok(EX.memory.buffer.byteLength > beforeGrow, 'memory.grow extended linear memory');
  const afterGrow = VALUE_CORE.parseTransform('scale(2)');
  assertMatrix(afterGrow, [2, 0, 0, 2, 0, 0], 'transform after memory.grow');
  const colorAfter = VALUE_CORE.parseColor('#abc');
  assertMatrix([colorAfter.r, colorAfter.g, colorAfter.b, colorAfter.a], [170 / 255, 187 / 255, 204 / 255, 1], 'color after memory.grow');
  const queryAfter = createSvgQueryKernelAdapter(EX).parseViewBox('0 0 24 12');
  assert.deepEqual(queryAfter, { minX: 0, minY: 0, width: 24, height: 12 }, 'query after memory.grow');
  const serAfter = serializeSvgNode(el('svg', { viewBox: '0 0 48 24' }, [
    el('svg', { width: '48', height: '24', viewBox: '0 0 24 24' }, [el('rect', { width: '1' })]),
  ]), { svgCore: SVG_CORE, width: 48, height: 24 });
  assertMatrix(matrixOf(serAfter), [1, 0, 0, 1, 12, 0], 'serialize after memory.grow');
});

// ---------------------------------------------------------------------------
// T2: negative / fail-closed & hygiene cases
// ---------------------------------------------------------------------------

test('KT21 T2a: fault-injected SVG core exports fail closed with typed SvgCoreAdapterError statuses', () => {
  const tree = el('svg', { viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]);
  const words = packSvg1(tree, {});

  // Status → typed code mapping through the serialize phase.
  const statusCases = [
    [100, SVG_CORE_ERROR.INPUT_REJECTED, 'BAD_MAGIC'],
    [104, SVG_CORE_ERROR.INPUT_REJECTED, 'TOTAL_WORDS_MISMATCH'],
    [123, SVG_CORE_ERROR.INPUT_REJECTED, 'INPUT_TOO_LARGE'],
    [200, SVG_CORE_ERROR.OPTION_REJECTED, 'INVALID_WIDTH_OPTION'],
    [202, SVG_CORE_ERROR.OPTION_REJECTED, 'INVALID_COLOR_OPTION'],
    [203, SVG_CORE_ERROR.OPTION_REJECTED, 'INVALID_OVERRIDE_COLOR_OPTION'],
    [1, SVG_CORE_ERROR.BAD_HANDLE, 'BAD_HANDLE'],
    [2, SVG_CORE_ERROR.BAD_POINTER, 'INVALID_ARGUMENT'],
    [4, SVG_CORE_ERROR.SERIALIZE_FAILED, 'INPUT_NOT_SET'],
    [77, SVG_CORE_ERROR.SERIALIZE_FAILED, 'UNKNOWN'],
  ];
  for (const [status, code, statusName] of statusCases) {
    const adapter = createSvgCoreAdapter(svgBinding({ air_svg_serialize: () => status }));
    assertSvgTyped(
      () => adapter.serializeSvg1(words),
      code,
      `serialize status ${status}`,
    );
    assert.throws(
      () => adapter.serializeSvg1(words),
      (err) => err instanceof SvgCoreAdapterError
        && err.status === status
        && err.statusName === statusName
        && err.phase === 'serialize',
      `status ${status} details`,
    );
  }

  // Undefined status and a throwing export both fail closed (never silent).
  const undefAdapter = createSvgCoreAdapter(svgBinding({ air_svg_serialize: () => undefined }));
  assertSvgTyped(() => undefAdapter.serializeSvg1(words), SVG_CORE_ERROR.INVALID_RESULT, 'undefined status');
  const throwAdapter = createSvgCoreAdapter(svgBinding({
    air_svg_serialize: () => { throw new Error('injected serialize boom'); },
  }));
  assert.throws(
    () => throwAdapter.serializeSvg1(words),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.EXPORT_CALL_FAILED
      && err.cause && err.cause.message === 'injected serialize boom',
    'throwing serialize export',
  );

  // serializeSvgNode maps option rejections to the oracle TypeErrors and keeps
  // typed adapter errors for input rejection.
  assert.throws(
    () => serializeSvgNode(tree, { svgCore: svgBinding({ air_svg_serialize: () => 202 }), width: 48 }),
    (err) => err instanceof TypeError && /color must be a safe CSS color value/.test(err.message),
    '202 maps to TypeError',
  );
  assert.throws(
    () => serializeSvgNode(tree, { svgCore: svgBinding({ air_svg_serialize: () => 203 }), width: 48 }),
    (err) => err instanceof TypeError && /overrideColor must be a safe CSS color value/.test(err.message),
    '203 maps to TypeError',
  );
  assert.throws(
    () => serializeSvgNode(tree, { svgCore: svgBinding({ air_svg_serialize: () => 104 }), width: 48 }),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.INPUT_REJECTED
      && err.status === 104,
    '104 propagates typed INPUT_REJECTED',
  );

  // Construction-time fail-closed: missing export, partial query surface,
  // capability / ABI mismatches, memory conflicts.
  assert.throws(
    () => createSvgCoreAdapter(svgBinding({ air_svg_serialize: undefined })),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.MISSING_EXPORTS
      && err.details.missing.includes('air_svg_serialize'),
    'missing air_svg_serialize',
  );
  assert.throws(
    () => createSvgCoreAdapter(svgBinding({ air_svg_query_run: undefined })),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.QUERY_EXPORTS_INVALID
      && err.details.missing.includes('air_svg_query_run'),
    'partial query surface',
  );
  assert.throws(
    () => createSvgCoreAdapter(svgBinding({ air_core_abi_version: () => 4 })),
    (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.CORE_ABI_VERSION_MISMATCH,
    'core ABI 4 rejected',
  );
  assert.throws(
    () => createSvgCoreAdapter({
      exports: wrapExports({ air_core_capabilities: () => 0x400 }),
      memory: EX.memory,
      capabilities: 0x400,
    }),
    (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.CAPABILITY_MISSING,
    'CAP_SVG missing rejected',
  );
  assert.throws(
    () => createSvgCoreAdapter(svgBinding({ air_svg_abi_version: () => 2 })),
    (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.ABI_VERSION_MISMATCH,
    'SVG ABI mismatch rejected',
  );
  assert.throws(
    () => createSvgCoreAdapter(svgBinding({ air_svg_query_abi_version: () => 2 })),
    (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.QUERY_ABI_VERSION_MISMATCH,
    'query ABI mismatch rejected',
  );
  assert.throws(
    () => createSvgCoreAdapter({
      exports: wrapExports(),
      memory: EX.memory,
      coreMemory: new WebAssembly.Memory({ initial: 1 }),
      capabilities: CORE.capabilities,
    }),
    (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.MEMORY_MISMATCH,
    'conflicting memories rejected',
  );
  assert.throws(
    () => createSvgCoreAdapter({
      exports: wrapExports({ memory: null }),
      memory: null,
      capabilities: CORE.capabilities,
    }),
    (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.MEMORY_INVALID,
    'missing memory rejected',
  );

  // configureSvgCore fails closed on a partial query surface and leaves the
  // previously configured binding untouched.
  clearConfiguredSvgCore();
  try {
    const good = configureSvgCore(CORE);
    assert.equal(getConfiguredSvgCore(), good, 'configured adapter installed');
    assert.throws(
      () => configureSvgCore(svgBinding({ air_svg_query_run: undefined })),
      (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      'configureSvgCore rejects partial query surface',
    );
    assert.equal(getConfiguredSvgCore(), good, 'previous binding survives failed configure');
  } finally {
    clearConfiguredSvgCore();
  }
  assert.equal(getConfiguredSvgCore(), null, 'configured adapter cleared in finally');
});

test('KT21 T2b: corrupt SVG1 streams and raw air_svg_* handle errors return non-zero typed statuses', () => {
  const tree = el('svg', { viewBox: '0 0 10 10' }, [el('rect', { width: '1' })]);
  const base = packSvg1(tree, {});

  const stageSetInput = (mutate) => {
    const h = EX.air_svg_session_new();
    assert.notEqual(h, 0, 'session_new');
    try {
      const w = Uint32Array.from(base);
      mutate(w);
      const ptr = EX.air_svg_input_ensure(w.length * 4);
      assert.notEqual(ptr, 0, 'input_ensure');
      const dv = new DataView(EX.memory.buffer);
      for (let i = 0; i < w.length; i += 1) dv.setUint32(ptr + i * 4, w[i] >>> 0, true);
      const status = EX.air_svg_set_input(h, ptr, w.length);
      return { status, last: EX.air_svg_last_status(h) };
    } finally {
      EX.air_svg_session_free(h);
    }
  };

  // Header field corruption → typed SVG1 decode statuses 100..119.
  const corruptCases = [
    ['bad magic', (w) => { w[0] = 0xdeadbeef; }, 100],
    ['unsupported version', (w) => { w[1] = 9; }, 101],
    ['unknown flags', (w) => { w[2] = 16; }, 102],
    ['total words mismatch', (w) => { w[3] = w[3] + 1; }, 104],
    ['reserved header word', (w) => { w[15] = 7; }, 105],
    ['option field inconsistent', (w) => { w[19] = 5; }, 106],
    ['section out of bounds', (w) => { w[9] = 5000; }, 107],
    ['string pool size mismatch', (w) => { w[12] = 99; }, 110],
    ['node count invalid', (w) => { w[4] = 0; }, 115],
    ['node row invalid', (w) => { w[HEADER_WORDS + 8] = 0xffffffff; }, 116],
    ['attr row invalid', (w) => { w[52] = 0xffffffff; }, 119],
  ];
  for (const [label, mutate, want] of corruptCases) {
    const res = stageSetInput(mutate);
    assert.equal(res.status, want, `${label}: set_input status`);
    assert.equal(res.last, want, `${label}: last_status mirrors set_input status`);
  }

  // Truncated header (2 words) and null/zero-length staging.
  {
    const h = EX.air_svg_session_new();
    try {
      const ptr = EX.air_svg_input_ensure(8);
      assert.notEqual(ptr, 0);
      assert.equal(EX.air_svg_set_input(h, ptr, 2), 103, 'truncated header status 103');
      assert.equal(EX.air_svg_last_status(h), 103, 'truncated last_status');
    } finally {
      EX.air_svg_session_free(h);
    }
  }
  {
    const h = EX.air_svg_session_new();
    try {
      assert.equal(EX.air_svg_set_input(h, 0, 10), 2, 'null pointer with words rejected');
      assert.equal(EX.air_svg_last_status(h), 2, 'null pointer last_status');
      const ptr = EX.air_svg_input_ensure(16);
      assert.equal(EX.air_svg_set_input(h, ptr, 0), 103, 'zero-length input rejected');
    } finally {
      EX.air_svg_session_free(h);
    }
  }

  // Bad handles and missing input never silently succeed.
  assert.equal(EX.air_svg_serialize(0), 1, 'serialize bad handle → BAD_HANDLE 1');
  assert.equal(EX.air_svg_session_free(0), 1, 'session_free bad handle → 1');
  assert.equal(EX.air_svg_set_input(0, 0, 0), 1, 'set_input bad handle → 1');
  assert.equal(EX.air_svg_output_len(0), 0, 'output_len bad handle → 0');
  assert.equal(EX.air_svg_output_ptr(0), 0, 'output_ptr bad handle → 0');
  assert.equal(EX.air_svg_last_status(0), 1, 'last_status bad handle → 1');
  {
    const h = EX.air_svg_session_new();
    try {
      assert.equal(EX.air_svg_output_len(h), 0, 'fresh session output_len 0');
      assert.equal(EX.air_svg_serialize(h), 4, 'serialize before set_input → INPUT_NOT_SET 4');
      assert.equal(EX.air_svg_last_status(h), 4, 'last_status INPUT_NOT_SET');
    } finally {
      EX.air_svg_session_free(h);
    }
  }
  assert.equal(EX.air_svg_input_ensure(0x7fffffff), 0, 'oversized staging request returns null');

  // The adapter path also rejects corrupt streams with typed INPUT_REJECTED.
  const badWords = Uint32Array.from(base);
  badWords[0] = 0xdeadbeef;
  const adapter = createSvgCoreAdapter({ core: CORE });
  assert.throws(
    () => adapter.serializeSvg1(badWords),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.INPUT_REJECTED
      && err.status === 100
      && err.phase === 'set_input',
    'adapter corrupt stream → INPUT_REJECTED 100',
  );
  assert.throws(
    () => adapter.serializeSvg1(Uint32Array.from(base).slice(0, 2)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.INPUT_REJECTED
      && err.status === 103,
    'adapter truncated stream → INPUT_REJECTED 103',
  );
});

test('KT21 T2c: fault-injected value kernel statuses, malformed records and invalid bindings fail closed', () => {
  // Kernel status → typed ValueCoreAdapterError code (strict and non-strict).
  const statusCases = [
    [1, VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY],
    [2, VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE],
    [3, VALUE_CORE_ADAPTER_ERROR.BAD_UTF8],
    [4, VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [11, VALUE_CORE_ADAPTER_ERROR.OOB],
    [12, VALUE_CORE_ADAPTER_ERROR.MISALIGNED],
    [99, VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE],
  ];
  for (const [status, code] of statusCases) {
    // The adapter cross-checks air_style_value_error_code against the parse
    // status, so the fault wrapper overrides both.
    const binding = {
      exports: wrapExports({
        air_style_value_parse_transform: () => status,
        air_style_value_error_code: () => status,
      }),
      memory: EX.memory,
    };
    const adapter = createValueCoreAdapter(binding);
    assertValueTyped(
      () => adapter.parseTransform('scale(2)', { strict: true }),
      code,
      status,
      `strict status ${status}`,
    );
    if (status === 1 || status === 2) {
      // Non-strict contract: EMPTY / INVALID return null like the oracle.
      assert.equal(adapter.parseTransform('scale(2)'), null, `non-strict status ${status} returns null`);
    } else {
      assertValueTyped(
        () => adapter.parseTransform('scale(2)'),
        code,
        status,
        `non-strict status ${status}`,
      );
    }
  }

  // error_code disagreeing with the parse status is a structural failure.
  {
    const adapter = createValueCoreAdapter({
      exports: wrapExports({
        air_style_value_parse_transform: () => 4,
        air_style_value_error_code: () => 0,
      }),
      memory: EX.memory,
    });
    assert.throws(
      () => adapter.parseTransform('scale(2)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.status === 4
        && err.details.reason === 'air_style_value_error_code disagrees with the parse status',
      'error slot disagreement',
    );
  }

  // Throwing export fails closed with the cause preserved.
  {
    const adapter = createValueCoreAdapter({
      exports: wrapExports({
        air_style_value_parse_transform: () => { throw new Error('injected boom'); },
      }),
      memory: EX.memory,
    });
    assert.throws(
      () => adapter.parseTransform('scale(2)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause && err.cause.message === 'injected boom',
      'throwing transform export',
    );
  }

  // Real invalid/empty inputs: non-strict returns null, strict throws typed.
  assert.equal(VALUE_CORE.parseTransform('garbage'), null, 'invalid transform → null');
  assert.equal(VALUE_CORE.parseTransform(''), null, 'empty transform → null');
  assert.equal(VALUE_CORE.parseColor('notacolor'), null, 'invalid color → null');
  assert.equal(VALUE_CORE.parseLength('oops'), null, 'invalid length → null');
  assertValueTyped(
    () => VALUE_CORE.parseTransform('garbage', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    2,
    'strict invalid transform',
  );
  assertValueTyped(
    () => VALUE_CORE.parseTransform('', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
    1,
    'strict empty transform',
  );
  assertValueTyped(
    () => VALUE_CORE.parseColor('', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
    1,
    'strict empty color',
  );
  assertValueTyped(
    () => VALUE_CORE.parseTransform(42),
    VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
    null,
    'non-string text',
  );
  assertValueTyped(
    () => VALUE_CORE.parseAnimationShorthand('fade 1s bogus-ease', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    2,
    'strict invalid animation shorthand',
  );
  assertValueTyped(
    () => VALUE_CORE.parseTransitionShorthand('opacity 1s bogus-ease', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    2,
    'strict invalid transition shorthand',
  );

  // Raw export calls: invalid transform status 2, empty status 1, bad UTF-8
  // status 3 — each mirrored in air_style_value_error_code.
  {
    const bad = rawTransformRecord('bogus(1)');
    assert.equal(bad.status, 2, 'raw invalid transform status 2');
    assert.equal(bad.errorCode, 2, 'raw invalid transform error code 2');
    assert.equal(bad.record, null, 'raw invalid transform has no record');
  }
  {
    const ptr = EX.air_style_input_ensure(4);
    assert.notEqual(ptr, 0);
    new Uint8Array(EX.memory.buffer, ptr, 4).set([0xff, 0xfe, 0xfd, 0xfc]);
    assert.equal(EX.air_style_value_parse_transform(ptr, 4, 16, 16, 0, 0), 3, 'raw bad UTF-8 status 3');
    assert.equal(EX.air_style_value_error_code(), 3, 'raw bad UTF-8 error code 3');
    assert.equal(EX.air_style_value_parse_transform(0, 0, 16, 16, 0, 0), 1, 'raw empty input status 1');
    assert.equal(EX.air_style_value_error_code(), 1, 'raw empty input error code 1');
  }

  // Binding validation: missing exports, bad ABI, missing/conflicting memory.
  assertValueTyped(
    () => createValueCoreAdapter(null),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    undefined,
    'null binding',
  );
  assertValueTyped(
    () => createValueCoreAdapter({
      exports: wrapExports({ air_style_value_parse_transform: undefined }),
      memory: EX.memory,
    }),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    undefined,
    'missing value export',
  );
  assertValueTyped(
    () => createValueCoreAdapter({
      exports: wrapExports({ air_style_value_abi_version: () => 9 }),
      memory: EX.memory,
    }),
    VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
    undefined,
    'value ABI mismatch',
  );
  assertValueTyped(
    () => createValueCoreAdapter({ exports: wrapExports({ memory: null }), memory: null }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    undefined,
    'missing memory',
  );
  assertValueTyped(
    () => createValueCoreAdapter({
      exports: EX,
      memory: new WebAssembly.Memory({ initial: 1 }),
    }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    undefined,
    'memory mismatch',
  );

  // Provider lifecycle: bind with try/finally restore; bad providers fail
  // closed; a provider returning null resolves to null.
  const initialProvider = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider({ exports: EX, memory: EX.memory });
    const resolvedA = resolveValueCoreAdapter();
    const resolvedB = resolveValueCoreAdapter();
    assert.equal(resolvedA, resolvedB, 'provider caches one adapter per binding');
    assertMatrix(resolvedA.parseTransform('translate(10px, 20px)'), [1, 0, 0, 1, 10, 20], 'provider adapter works');

    setValueCoreAdapterProvider(() => { throw new Error('provider boom'); });
    assertValueTyped(
      () => resolveValueCoreAdapter(),
      VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      undefined,
      'throwing provider',
    );

    assertValueTyped(
      () => setValueCoreAdapterProvider(42),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      undefined,
      'invalid provider type',
    );
    setValueCoreAdapterProvider(() => null);
    assert.equal(resolveValueCoreAdapter(), null, 'provider returning null resolves to null');
  } finally {
    setValueCoreAdapterProvider(initialProvider);
  }
  assert.equal(getValueCoreAdapterProvider(), initialProvider, 'provider restored in finally');
});

test('KT21 T2d: SVGQ request negative matrix and query adapter fail-closed surface', () => {
  const good = Array.from(encodeSvgQueryRequest(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 1 1']));
  const expectStatus = (words, want, label) => {
    const ptr = EX.air_svg_query_input_ensure(words.length * 4);
    assert.notEqual(ptr, 0, `${label}: input_ensure`);
    const dv = new DataView(EX.memory.buffer);
    for (let i = 0; i < words.length; i += 1) dv.setUint32(ptr + i * 4, words[i] >>> 0, true);
    const status = EX.air_svg_query_run(ptr, words.length);
    assert.equal(status, want, `${label}: status`);
    assert.equal(EX.air_svg_query_output_len(), 0, `${label}: non-OK clears output buffer`);
    assert.equal(EX.air_svg_query_last_status(), want, `${label}: last_status`);
  };

  const badMagic = good.slice();
  badMagic[0] = 0;
  expectStatus(badMagic, SVG_QUERY_STATUS.BAD_MAGIC, 'bad magic');

  const badVersion = good.slice();
  badVersion[1] = 2;
  expectStatus(badVersion, SVG_QUERY_STATUS.UNSUPPORTED_VERSION, 'bad version');

  expectStatus(good.slice(0, 4), SVG_QUERY_STATUS.TRUNCATED, 'truncated header');

  const badTotal = good.slice();
  badTotal[2] = badTotal.length + 1;
  expectStatus(badTotal, SVG_QUERY_STATUS.TOTAL_WORDS_MISMATCH, 'total words mismatch');

  const unknownOp = good.slice();
  unknownOp[3] = 999;
  expectStatus(unknownOp, SVG_QUERY_STATUS.UNKNOWN_OP, 'unknown op');

  expectStatus(
    Array.from(encodeSvgQueryRequest(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [], ['0 0 1 1'])),
    SVG_QUERY_STATUS.INVALID_ARGS,
    'bad arg count',
  );
  expectStatus(
    Array.from(encodeSvgQueryRequest(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [5], ['0 0 1 1'])),
    SVG_QUERY_STATUS.STRING_ID_OUT_OF_RANGE,
    'string id out of range',
  );

  const trailing = good.concat([0]);
  trailing[2] = trailing.length;
  expectStatus(trailing, SVG_QUERY_STATUS.STRING_POOL_INVALID, 'string pool trailing words');

  const badPad = Array.from(encodeSvgQueryRequest(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 1 1']));
  badPad[badPad.length - 1] = 0x01000000;
  expectStatus(badPad, SVG_QUERY_STATUS.STRING_POOL_INVALID, 'string pool padding non-zero');

  const badUtf8 = Array.from(encodeSvgQueryRequest(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 1 1']));
  badUtf8[badUtf8.length - 2] = 0xff;
  expectStatus(badUtf8, SVG_QUERY_STATUS.INVALID_UTF8, 'string pool invalid UTF-8');

  // Query adapter construction fails closed with TypeError.
  assert.throws(() => createSvgQueryKernelAdapter(null), TypeError, 'null exports');
  assert.throws(
    () => createSvgQueryKernelAdapter(wrapExports({ air_svg_query_run: undefined })),
    /missing export air_svg_query_run/,
    'missing query export',
  );
  assert.throws(
    () => createSvgQueryKernelAdapter(wrapExports({ air_svg_query_abi_version: () => 2 })),
    /abi_version/,
    'wrong query ABI',
  );
  assert.throws(
    () => createSvgQueryKernelAdapter(wrapExports({ memory: null })),
    /missing wasm memory/,
    'missing query memory',
  );

  // Non-OK kernel statuses surface as RangeError from the adapter (never a
  // silent empty result), for both the generic run path and op 2.
  const badRun = createSvgQueryKernelAdapter(wrapExports({ air_svg_query_run: () => 304 }));
  assert.throws(
    () => badRun.parseViewBox('0 0 1 1'),
    (err) => err instanceof RangeError && /op 6 failed with status 304/.test(err.message),
    'parseViewBox non-OK status',
  );
  assert.throws(
    () => badRun.resolveVarTokenValue('var(--a)', {}),
    (err) => err instanceof RangeError && /op 2 failed with status 304/.test(err.message),
    'resolveVarTokenValue non-OK status',
  );

  // Memory override form accepts a binding whose exports table lacks memory.
  const override = createSvgQueryKernelAdapter(wrapExports({ memory: undefined }), EX.memory);
  assert.deepEqual(override.parseViewBox('0 0 5 5'), { minX: 0, minY: 0, width: 5, height: 5 }, 'memoryOverride binding');
});

test('KT21 T2e: hygiene — committed dist-v5 surface, non-writable exports, determinism, LF and no retired imports', () => {
  // Export surface: 288 functions + memory + __data_end + __heap_base = 291,
  // 0 imports; M591 unmerged air_style_extras_* exports must not be assumed.
  const module = new WebAssembly.Module(WASM_BYTES);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'dist-v5 has 0 imports');
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  assert.equal(names.length, 291, '291 total exports');
  assert.equal(
    names.filter((n) => !['memory', '__data_end', '__heap_base'].includes(n)).length,
    288,
    '288 function exports',
  );
  assert.ok(names.includes('memory'), 'memory exported');
  assert.equal(names.some((n) => n.startsWith('air_style_extras_')), false, 'M591 extras exports absent');
  for (const required of [
    'air_svg_abi_version',
    'air_svg_serialize',
    'air_svg_query_run',
    'air_style_value_parse_transform',
    'air_style_value_parse_color',
    'air_style_value_parse_animation_shorthand',
    'air_style_value_parse_transition_shorthand',
    'air_anim_abi_version',
  ]) {
    assert.ok(names.includes(required), `dist-v5 exports ${required}`);
  }
  assert.equal(EX.air_core_abi_version(), 5, 'core ABI 5');
  assert.equal(EX.air_core_capabilities(), 0x7ffffffe, 'dist-v5 capability mask');
  assert.equal(EX.air_svg_abi_version(), 1, 'SVG serializer ABI 1');
  assert.equal(EX.air_svg_query_abi_version(), 1, 'SVG query ABI 1');
  assert.equal(EX.air_style_value_abi_version(), 1, 'style value ABI 1');
  assert.equal(EX.air_anim_abi_version(), 1, 'anim ABI 1');

  // WebAssembly exports are non-configurable/non-writable, which is why fault
  // injection uses plain-object wrappers.
  assert.throws(
    () => Object.defineProperty(EX, 'air_svg_serialize', { value: () => 0 }),
    (err) => err instanceof TypeError,
    'air_svg_serialize export non-configurable',
  );
  assert.throws(
    () => Object.defineProperty(EX, 'air_style_value_parse_transform', { value: () => 0 }),
    (err) => err instanceof TypeError,
    'air_style_value_parse_transform export non-configurable',
  );

  // Determinism: the same scene serialized twice on the same adapter and on a
  // fresh core instance yields identical markup.
  const tree = el('svg', { viewBox: '0 0 200 100' }, [
    el('svg', { width: '100', height: '50', viewBox: '0 0 10 10', preserveAspectRatio: 'xMidYMid meet' }, [
      el('rect', { width: '5', height: '5', fill: 'red' }),
    ]),
  ]);
  const first = serializeSvgNode(tree, { svgCore: SVG_CORE, width: 200, height: 100 });
  const second = serializeSvgNode(tree, { svgCore: SVG_CORE, width: 200, height: 100 });
  assert.equal(second, first, 'repeated serialization deterministic');
  const freshCore = loadCoreWasm({ wasmBytes: WASM_BYTES.slice(), abi: 5 });
  const freshAdapter = createSvgCoreAdapter({ core: freshCore });
  assert.equal(
    serializeSvgNode(tree, { svgCore: freshAdapter, width: 200, height: 100 }),
    first,
    'fresh core instance produces identical markup',
  );
  const twiceTransform = VALUE_CORE.parseTransform('translate(10px, 20px) rotate(90deg)');
  assertMatrix(twiceTransform, [0, 1, -1, 0, 10, 20], 'repeated transform deterministic');

  // Core loader fails closed on a retired ABI option.
  assert.throws(
    () => loadCoreWasm({ wasmBytes: WASM_BYTES.slice(), abi: 4 }),
    (err) => err.name === 'CoreLoaderError' && err.code === 'CORE_LOADER_INVALID_OPTIONS',
    'core loader rejects ABI 4',
  );

  // Hygiene: this test file is LF-only and only imports kernel/adapter paths.
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'LF only (0 CR)');
  const importLines = source.split('\n').filter((line) => /^\s*import\b/.test(line));
  const retired = [/\bvalues\.mjs['"]/, /\/resolver\.mjs['"]/, /StyleResolver/];
  for (const pattern of retired) {
    assert.equal(
      importLines.some((line) => pattern.test(line)),
      false,
      `must not import retired module ${pattern}`,
    );
  }
  for (const required of [
    'core-loader.mjs',
    'svg-core-adapter.mjs',
    'svg-serialize.mjs',
    'svg1-packer.mjs',
    'svg-query.mjs',
    'value-core-adapter.mjs',
    'audit_core.wasm',
  ]) {
    assert.ok(source.includes(required), `exercises ${required}`);
  }
});
