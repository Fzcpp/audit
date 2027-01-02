// M450 GEOM-1: production wiring of the render kernel abi-v8 clip-path slice
// on the ABI 5 unified core (`crates/audit-core/dist/audit_core.wasm`,
// caps bit 17 CAP_RENDER_GEOM_CLIP 0x20000). The core exports the abi-v8 clip
// surface (`air_render_set_clip_refbox` /
// `air_render_clip_refbox_stride_u32` + `air_render_abi_version() === 3`) and
// `src/air-assembly/assembly.mjs` installs the clip kernel adapter via
// `configureClipPathKernel` for the validated binding.
//
// Layers:
//   1. dist feature detection + adapter parity vs the JS oracle
//      (`resolveClipPathForBox`): rect / xywh kinds, em/rem/vw/vh/ch units,
//      per-node reference-box insets (padding-box / content-box), explicit
//      referenceBox, calc, var(), and kernel-declined records.
//   2. Fail-closed malformed kernel outputs: NaN / non-integer / short /
//      out-of-range clip tables, wrong row shape, protocol errors, throwing
//      exports, and malformed shapes from a prebuilt adapter all throw a typed
//      `ClipPathKernelError` (`code: 'CLIP_PATH_KERNEL_ERROR'`, message prefix
//      `CLIP_PATH_KERNEL_FAULT:`) — never JS oracle geometry.
//   3. Kernel-only ABI5 assembly wiring: a dist unified core installs the
//      kernel adapter (`handle.clipPathKernel`, `getClipPathKernel()`) and
//      frame clip resolution routes clip geometry through the kernel exports
//      (`air_render_set_clip_refbox` / `air_render_build`, clip table shapes
//      decoded per item); non-ABI5 cores fail closed at construction and a
//      core with the abi-v8 exports missing installs no kernel adapter (no JS
//      fallback is wired at all); dispose restores the previous module adapter
//      (LIFO) and only clears the kernel it installed.
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

import {
  CLIP_PATH_KERNEL_ABI_VERSION,
  CLIP_PATH_KERNEL_REFBOX_STRIDE_U32,
  CLIP_PATH_KERNEL_V8_EXPORTS,
  clearClipPathKernel,
  configureClipPathKernel,
  createClipPathKernelAdapter,
  detectClipPathKernelAbiV8,
  getClipPathKernel,
  parseBasicClipPath,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiled } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createAir1RuntimeAssembly,
  createFakePlatform,
  createMockGL2,
} from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const DIST_V5_PATH = path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const CAP_RENDER_GEOM_CLIP = 0x20000;
const CLIP_PATH_FLAG = 128;

const VALUE_CORE_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(DIST_V5_PATH))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_INSTANCE.exports,
  memory: VALUE_CORE_INSTANCE.exports.memory,
});
let priorValueCoreProvider = null;

before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

const BOX = { x: 10, y: 20, w: 100, h: 50 };
const CTX = { fontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } };
const INSETS = {
  border: { top: 5, right: 5, bottom: 5, left: 5 },
  padding: { top: 3, right: 3, bottom: 3, left: 3 },
};

afterEach(() => {
  clearClipPathKernel();
});

const coreCache = new Map();
function loadCore(file) {
  if (!coreCache.has(file)) {
    const bytes = fs.readFileSync(file);
    const module = new WebAssembly.Module(bytes);
    coreCache.set(file, new WebAssembly.Instance(module, {}).exports);
  }
  return coreCache.get(file);
}

function assertKernelFault(fn, label, expectedReason) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof Error, `${label}: expected an Error instance`);
    assert.equal(error.name, 'ClipPathKernelError', `${label}: error name`);
    assert.equal(error.code, 'CLIP_PATH_KERNEL_ERROR', `${label}: error code`);
    assert.match(error.message, /^CLIP_PATH_KERNEL_FAULT:/, `${label}: fault message prefix`);
    if (expectedReason !== undefined) {
      assert.equal(error.reason, expectedReason, `${label}: fault reason`);
    }
    return true;
  });
}

function closeTo(actual, expected, label, eps = 1e-3) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: ${actual} != ${expected} (eps ${eps})`,
  );
}

function assertShapeClose(actual, expected, label, eps = 1e-3) {
  assert.ok(actual, `${label}: resolved shape must exist`);
  assert.ok(expected, `${label}: oracle shape must exist`);
  assert.equal(actual.type, expected.type, `${label}: type`);
  if (expected.type === 'polygon') {
    assert.equal(actual.fillRule, expected.fillRule, `${label}: fillRule`);
    assert.equal(actual.points.length, expected.points.length, `${label}: point count`);
    for (let i = 0; i < expected.points.length; i += 1) {
      closeTo(actual.points[i].x, expected.points[i].x, `${label}.points[${i}].x`, eps);
      closeTo(actual.points[i].y, expected.points[i].y, `${label}.points[${i}].y`, eps);
    }
    return;
  }
  if (expected.type === 'inset') {
    closeTo(actual.rect.x, expected.rect.x, `${label}.rect.x`, eps);
    closeTo(actual.rect.y, expected.rect.y, `${label}.rect.y`, eps);
    closeTo(actual.rect.w, expected.rect.w, `${label}.rect.w`, eps);
    closeTo(actual.rect.h, expected.rect.h, `${label}.rect.h`, eps);
    if (expected.round === null) {
      assert.equal(actual.round, null, `${label}: round null`);
      return;
    }
    assert.ok(actual.round, `${label}: round present`);
    for (let i = 0; i < 4; i += 1) {
      closeTo(actual.round.horizontal[i], expected.round.horizontal[i], `${label}.round.h[${i}]`, eps);
    }
    if (expected.round.vertical === null) {
      assert.equal(actual.round.vertical, null, `${label}: round vertical null`);
    } else {
      assert.ok(actual.round.vertical, `${label}: round vertical present`);
      for (let i = 0; i < 4; i += 1) {
        closeTo(actual.round.vertical[i], expected.round.vertical[i], `${label}.round.v[${i}]`, eps);
      }
    }
    return;
  }
  if (expected.type === 'circle') {
    closeTo(actual.center.x, expected.center.x, `${label}.center.x`, eps);
    closeTo(actual.center.y, expected.center.y, `${label}.center.y`, eps);
    closeTo(actual.radius, expected.radius, `${label}.radius`, eps);
    return;
  }
  closeTo(actual.center.x, expected.center.x, `${label}.center.x`, eps);
  closeTo(actual.center.y, expected.center.y, `${label}.center.y`, eps);
  closeTo(actual.radiusX, expected.radiusX, `${label}.radiusX`, eps);
  closeTo(actual.radiusY, expected.radiusY, `${label}.radiusY`, eps);
}

// ---------------------------------------------------------------------------
// 1. dist feature detection + adapter parity vs JS oracle
// ---------------------------------------------------------------------------

test('M450/M550 dist exposes the abi-v8 clip surface; a core missing the clip exports installs no kernel', () => {
  const v5 = loadCore(DIST_V5_PATH);
  assert.equal(v5.air_render_abi_version(), CLIP_PATH_KERNEL_ABI_VERSION);
  assert.equal(v5.air_render_clip_refbox_stride_u32(), CLIP_PATH_KERNEL_REFBOX_STRIDE_U32);
  assert.equal((v5.air_core_capabilities() & CAP_RENDER_GEOM_CLIP) !== 0, true, 'CAP_RENDER_GEOM_CLIP bit set');

  const report = detectClipPathKernelAbiV8(v5);
  assert.equal(report.available, true, JSON.stringify(report));
  assert.equal(report.abiV8, true);
  assert.equal(report.abiVersion, CLIP_PATH_KERNEL_ABI_VERSION);
  assert.equal(report.clipRefboxStrideU32, CLIP_PATH_KERNEL_REFBOX_STRIDE_U32);
  assert.deepEqual(report.missing, []);

  // A binding whose clip surface is absent (the two abi-v8 exports stripped)
  // is not available: configure installs no kernel adapter and the typed
  // adapter constructor fails closed.
  const stripped = { ...v5 };
  for (const name of CLIP_PATH_KERNEL_V8_EXPORTS) delete stripped[name];
  const strippedReport = detectClipPathKernelAbiV8(stripped);
  assert.equal(strippedReport.available, false);
  assert.equal(strippedReport.abiV8, false);
  assert.equal(strippedReport.reason, 'missing-exports');
  for (const name of CLIP_PATH_KERNEL_V8_EXPORTS) {
    assert.ok(strippedReport.missing.includes(name), `stripped core must miss ${name}`);
  }
  assert.equal(configureClipPathKernel(stripped), null);
  assert.equal(getClipPathKernel(), null);
  assert.throws(
    () => createClipPathKernelAdapter(stripped),
    (error) => error instanceof TypeError
      && error.code === 'CLIP_PATH_KERNEL_UNAVAILABLE'
      && error.report && error.report.abiV8 === false,
  );
});

test('M450 dist adapter parity vs JS oracle (rect/xywh, units, refBox/insets)', () => {
  const v5 = loadCore(DIST_V5_PATH);
  const cases = [
    ['polygon px', 'polygon(10px 10px, 90px 10px, 50px 40px)', CTX, true],
    ['polygon evenodd', 'polygon(evenodd, 10px 10px, 90px 10px, 50px 40px)', CTX, true],
    ['polygon pct', 'polygon(0% 0%, 100% 0%, 50% 100%)', CTX, true],
    ['polygon em/rem/vw/vh/ch', 'polygon(2em 1rem, 10vw 10vh, 2ch 5px)', CTX, true],
    ['polygon calc', 'polygon(0 0, calc(100% - 14px) 0, 100% 100%, 0 100%)', CTX, true],
    ['inset', 'inset(10px 20px 30px 40px)', CTX, true],
    ['inset negative', 'inset(-5px 10px -5px 10px)', CTX, true],
    ['inset round single', 'inset(5px round 10px 20px)', CTX, true],
    ['inset round slash', 'inset(5px round 10px / 20px)', CTX, true],
    ['inset round pct', 'inset(0 round 10%)', CTX, true],
    ['inset calc', 'inset(calc(10% + 5px))', CTX, true],
    ['rect kind', 'rect(10px 80px 40px 20px)', CTX, true],
    ['rect auto', 'rect(auto 80px auto 20px)', CTX, true],
    ['rect em/rem', 'rect(1em 8rem 4em 2rem)', CTX, true],
    ['xywh kind', 'xywh(20px 10px 50px 30px)', CTX, true],
    ['xywh vw/vh/ch', 'xywh(10vw 10vh 20ch 5em)', CTX, true],
    ['xywh round', 'xywh(20px 10px 50px 30px round 5px)', CTX, true],
    ['circle length', 'circle(20px at 30px 20px)', CTX, true],
    ['circle keyword', 'circle(closest-side at 30px 20px)', CTX, true],
    ['circle corner keyword', 'circle(farthest-corner at 30px 20px)', CTX, true],
    ['circle pct', 'circle(20% at 50% 50%)', CTX, true],
    ['circle em/rem/vw/vh/ch', 'circle(2ch at 1em 1rem)', CTX, true],
    ['ellipse lengths', 'ellipse(20px 10px at 30px 20px)', CTX, true],
    ['ellipse side keywords', 'ellipse(closest-side farthest-side at 30px 20px)', CTX, true],
    ['ellipse pct', 'ellipse(20% 30% at 50% 50%)', CTX, true],
    ['padding-box inset', 'padding-box inset(0)', { ...CTX, referenceInsets: INSETS }, true],
    ['content-box inset', 'content-box inset(0)', { ...CTX, referenceInsets: INSETS }, true],
    ['padding-box xywh', 'padding-box xywh(2px 3px 20px 10px)', { ...CTX, referenceInsets: INSETS }, true],
    ['content-box rect', 'content-box rect(2px 98px 48px 2px)', { ...CTX, referenceInsets: INSETS }, true],
    ['explicit referenceBox', 'inset(0)', { ...CTX, referenceBox: { x: 20, y: 30, w: 40, h: 20 } }, true],
    ['var() substitution', 'polygon(0 0, calc(100% - var(--cut)) 0, 100% 100%, 0 100%)', { ...CTX, vars: { '--cut': '12px' } }, true],
    // Kernel-inexpressible records decline and rely on the JS oracle.
    ['fill-box declined', 'fill-box inset(0)', { ...CTX, referenceInsets: INSETS }, false],
    ['ellipse corner keyword declined', 'ellipse(closest-corner farthest-corner at 50% 50%)', CTX, false],
    ['padding-box without insets declined', 'padding-box inset(0)', CTX, false],
  ];

  for (const [label, decl, context, expectRouted] of cases) {
    const record = parseBasicClipPath(decl, context);
    assert.ok(record, `${label}: declaration must parse`);
    clearClipPathKernel();
    const jsShape = resolveClipPathForBox(record, BOX, { ...context });
    configureClipPathKernel(v5);
    const adapter = getClipPathKernel();
    assert.ok(adapter, `${label}: dist must install the clip kernel adapter`);
    const kernelShape = adapter.resolveClipPath(record, BOX, { ...context });
    const viaBox = resolveClipPathForBox(record, BOX, { ...context });
    assert.equal(kernelShape !== null, expectRouted, `${label}: kernel routing decision`);
    if (jsShape === null) {
      assert.equal(viaBox, null, `${label}: both fail closed`);
      assert.equal(kernelShape, null, `${label}: kernel declines`);
    } else {
      assertShapeClose(viaBox, jsShape, label);
      if (expectRouted) assertShapeClose(kernelShape, jsShape, `${label} (direct adapter)`);
    }
    clearClipPathKernel();
  }

  // String-form parity through resolveClipPathString (rect / xywh / units).
  for (const decl of [
    'rect(10px 80px 40px 20px)',
    'xywh(2em 1rem 10vw 5vh)',
    'padding-box inset(0)',
  ]) {
    const context = { ...CTX, referenceInsets: INSETS };
    clearClipPathKernel();
    const jsString = resolveClipPathString(decl, BOX, { ...context });
    configureClipPathKernel(v5);
    const kernelString = resolveClipPathString(decl, BOX, { ...context });
    assertShapeClose(kernelString, jsString, `resolveClipPathString ${decl}`);
    clearClipPathKernel();
  }
});

// ---------------------------------------------------------------------------
// 2. Malformed kernel outputs fail closed (typed ClipPathKernelError)
// ---------------------------------------------------------------------------

function createMockKernel(options = {}) {
  const memory = { buffer: new ArrayBuffer(1 << 20) };
  const state = { buildCalls: 0 };
  const table = options.clipTable ?? null;
  const exportsObj = {
    memory,
    air_render_abi_version: () => (options.abiVersion ?? CLIP_PATH_KERNEL_ABI_VERSION),
    air_render_clip_refbox_stride_u32: () => (options.stride ?? CLIP_PATH_KERNEL_REFBOX_STRIDE_U32),
    air_render_input_ensure_capacity(bytes) {
      const ptr = 1024;
      return ptr + Math.max(16, (bytes + 15) & ~15);
    },
    air_render_session_new: () => 7,
    air_render_session_free: () => 1,
    air_render_set_viewport: () => 0,
    air_render_set_tree: () => 0,
    air_render_set_styles: () => 0,
    air_render_set_text: () => 0,
    air_render_set_side_tables: () => 0,
    air_render_set_context: () => 0,
    air_render_set_clip_refbox: () => 0,
    air_render_build: () => {
      state.buildCalls += 1;
      if (options.failOn === 'build') throw new Error('mock build failure');
      if (options.buildStatus !== undefined && options.buildStatus !== 0) return options.buildStatus;
      return 0;
    },
    air_render_clip_table_len: () => (table ? (table.len ?? table.data.length) : 0),
    air_render_clip_table_width: () => (table ? (table.width ?? 4) : 0),
    air_render_clip_table_height: () => (table ? (table.height ?? 1) : 0),
    air_render_clip_table_ptr: () => (table ? (table.ptr ?? 512) : 0),
  };
  if (table && table.data) {
    const ptr = table.ptr ?? 512;
    if ((ptr % 4) === 0 && ptr >= 0 && ptr + table.data.length * 4 <= memory.buffer.byteLength) {
      new Float32Array(memory.buffer, ptr, table.data.length).set(table.data);
    }
  }
  return { exports: exportsObj, state };
}

function clipRow(values) {
  const data = new Float32Array(16);
  for (let i = 0; i < values.length; i += 1) data[i] = values[i];
  return { width: 4, height: 1, data };
}

test('M450/M550 malformed kernel clip tables throw ClipPathKernelError (never JS oracle geometry)', () => {
  const record = parseBasicClipPath('inset(10px 20px 30px 40px)');
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });
  assert.ok(jsShape && jsShape.type === 'inset', 'JS oracle would resolve this shape if it were consulted');

  const shortPolygon = new Float32Array(16);
  shortPolygon[0] = 1;
  shortPolygon[1] = 0;
  shortPolygon[2] = 100; // count claims 100 points, table only holds 16 floats

  const cases = [
    ['nan kind', clipRow([NaN, 0, 0, 0, 1, 2, 3, 4]), 'malformed-clip-table:non-integer-kind'],
    ['fractional kind', clipRow([1.5, 0, 3, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'malformed-clip-table:non-integer-kind'],
    ['unknown kind', clipRow([9, 0, 0, 0, 1, 2, 3, 4]), 'malformed-clip-table:unknown-row-kind'],
    ['polygon bad fillRule', clipRow([1, 2, 3, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'malformed-clip-table:bad-fill-rule'],
    ['polygon nan count', clipRow([1, 0, NaN, 0, 1, 2, 3, 4]), 'malformed-clip-table:bad-point-count'],
    ['polygon fractional count', clipRow([1, 0, 3.5, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'malformed-clip-table:bad-point-count'],
    ['polygon count too small', clipRow([1, 0, 2, 0, 1, 2, 3, 4, 5, 6, 7, 8]), 'malformed-clip-table:bad-point-count'],
    ['polygon short table', { width: 4, height: 1, data: shortPolygon }, 'malformed-clip-table:short-polygon-table'],
    ['polygon nan coordinate', clipRow([1, 0, 3, 0, NaN, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'malformed-clip-table:non-finite-point'],
    ['inset nan rect', clipRow([2, 0, 0, 0, NaN, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0]), 'malformed-clip-table:non-finite-rect'],
    ['inset negative round', clipRow([2, 0, 0, 0, 1, 2, 3, 4, -1, 0, 0, 0, 0, 0, 0, 0]), 'malformed-clip-table:bad-round-radius'],
    ['inset nan round', clipRow([2, 0, 0, 0, 1, 2, 3, 4, NaN, 0, 0, 0, 0, 0, 0, 0]), 'malformed-clip-table:bad-round-radius'],
    ['circle negative radius', clipRow([3, 0, 0, 0, 40, 40, -5, 0]), 'malformed-clip-table:bad-circle-radius'],
    ['circle nan center', clipRow([3, 0, 0, 0, NaN, 40, 5, 0]), 'malformed-clip-table:bad-circle-radius'],
    ['ellipse negative radiusY', clipRow([4, 0, 0, 0, 40, 40, 20, -10]), 'malformed-clip-table:bad-ellipse-radius'],
    ['ellipse nan radiusX', clipRow([4, 0, 0, 0, 40, 40, NaN, 10]), 'malformed-clip-table:bad-ellipse-radius'],
    ['two table rows', { width: 4, height: 2, data: new Float32Array(32) }, 'malformed-clip-table:bad-clip-table-dims:4x2:32'],
    ['zero width', { width: 0, height: 1, data: new Float32Array(16) }, 'malformed-clip-table:bad-clip-table-dims:0x1:16'],
    ['zero length', { width: 4, height: 1, len: 0, data: new Float32Array(16) }, 'malformed-clip-table:empty-clip-table'],
    ['len below width', { width: 8, height: 1, len: 16, data: new Float32Array(16) }, 'malformed-clip-table:bad-clip-table-dims:8x1:16'],
    ['unaligned ptr', { width: 4, height: 1, ptr: 513, data: new Float32Array(16) }, 'malformed-clip-table:bad-clip-table-dims:4x1:16'],
    ['out-of-bounds ptr', { width: 4, height: 1, ptr: (1 << 20) - 8, data: new Float32Array(16) }, 'malformed-clip-table:clip-table-out-of-bounds'],
  ];

  for (const [label, table, expectedReason] of cases) {
    clearClipPathKernel();
    const { exports, state } = createMockKernel({ clipTable: table });
    const adapter = createClipPathKernelAdapter(exports);
    assertKernelFault(() => adapter.resolveClipPath(record, BOX, { ...CTX }), `${label}: direct adapter`, expectedReason);
    assert.equal(state.buildCalls, 1, `${label}: kernel attempted before faulting`);
    configureClipPathKernel(exports);
    assertKernelFault(() => resolveClipPathForBox(record, BOX, { ...CTX }), `${label}: resolveClipPathForBox`, expectedReason);
    assertKernelFault(() => resolveClipPathString('inset(10px 20px 30px 40px)', BOX, { ...CTX }), `${label}: resolveClipPathString`, expectedReason);
    assert.equal(state.buildCalls, 3, `${label}: each routed call ran the kernel and failed closed`);
    assert.equal(state.sessionFreeCalls, state.sessionNewCalls, `${label}: sessions released on fault`);
  }

  // Protocol errors and throwing exports also fail closed with typed faults.
  for (const [label, options, expectedReason] of [
    ['protocol error', { buildStatus: 2, clipTable: clipRow([2, 0, 0, 0, 1, 2, 3, 4]) }, 'build-status-2'],
    ['unsupported feature', { buildStatus: 3, clipTable: clipRow([2, 0, 0, 0, 1, 2, 3, 4]) }, 'build-status-3'],
    ['throwing build', { failOn: 'build', clipTable: clipRow([2, 0, 0, 0, 1, 2, 3, 4]) }, 'kernel-export-threw'],
  ]) {
    clearClipPathKernel();
    const { exports } = createMockKernel(options);
    configureClipPathKernel(exports);
    assertKernelFault(() => resolveClipPathForBox(record, BOX, { ...CTX }), `${label}: resolveClipPathForBox`, expectedReason);
    clearClipPathKernel();
  }
});

test('M450/M550 malformed shapes from a prebuilt adapter throw ClipPathKernelError (never JS oracle geometry)', () => {
  const record = parseBasicClipPath('inset(10px 20px 30px 40px)');
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });
  assert.ok(jsShape && jsShape.type === 'inset', 'JS oracle would resolve this shape if it were consulted');

  // Malformed non-null shapes from a prebuilt adapter are rejected fail-closed.
  const badShapes = [
    42,
    'inset',
    {},
    { type: 'polygon', fillRule: 'nonzero', points: [] },
    { type: 'polygon', fillRule: 'bogus', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
    { type: 'polygon', fillRule: 'nonzero', points: [{ x: 0, y: 0 }, { x: NaN, y: 0 }, { x: 0, y: 1 }] },
    { type: 'inset', rect: { x: 0, y: 0, w: 5 }, round: null },
    { type: 'inset', rect: { x: 0, y: 0, w: 5, h: 5 }, round: { horizontal: [1, 2, 3], vertical: null } },
    { type: 'inset', rect: { x: 0, y: 0, w: 5, h: 5 }, round: { horizontal: [1, 2, 3, -1], vertical: null } },
    { type: 'circle', center: { x: 0, y: 0 }, radius: -1 },
    { type: 'circle', center: { x: 0, y: Infinity }, radius: 1 },
    { type: 'ellipse', center: { x: 0, y: 0 }, radiusX: 1, radiusY: -1 },
  ];

  for (const bad of badShapes) {
    clearClipPathKernel();
    configureClipPathKernel({ resolveClipPath: () => bad });
    assertKernelFault(
      () => resolveClipPathForBox(record, BOX, { ...CTX }),
      `prebuilt adapter shape ${JSON.stringify(bad)}`,
      'malformed-kernel-shape',
    );
  }

  // A clean null return from a prebuilt adapter stays fail-closed null (no JS).
  clearClipPathKernel();
  configureClipPathKernel({ resolveClipPath: () => null });
  assert.equal(resolveClipPathForBox(record, BOX, { ...CTX }), null, 'prebuilt null return stays null');
});

// ---------------------------------------------------------------------------
// 3. Kernel-only ABI5 assembly wiring
// ---------------------------------------------------------------------------

const WIRING_HTML = [
  '<div id="poly" style="width:100px;height:40px;background:#ff0000;clip-path:polygon(0 0,100% 0,50% 100%)"></div>',
  '<div id="inset" style="width:100px;height:60px;padding:10px;border:5px solid #000000;background:#00ff00;clip-path:padding-box inset(0)"></div>',
  '<div id="units" style="width:200px;height:100px;font-size:10px;background:#0000ff;clip-path:circle(2em at 10vw 50%)"></div>',
].join('');

// Baked APR1 v1 bytes for the static stylesheet (assembly requires APR1 bytes
// on the kernel-only style path; decoded rule tables have no runtime encoder).
const WIRING_RULES_BYTES = await bakeCssTextsToPrecompiled([
  '#poly { width: 100px; height: 40px; background: #ff0000; clip-path: polygon(0 0, 100% 0, 50% 100%); }',
  '#inset { width: 100px; height: 60px; padding: 10px; border: 5px solid #000000; background: #00ff00; clip-path: padding-box inset(0); }',
  '#units { width: 200px; height: 100px; font-size: 10px; background: #0000ff; clip-path: circle(2em at 10vw 50%); }',
]);

const WIRING_FONT_ASSET = encodeFontAsset({
  version: 2,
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
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

function buildWiringAssembly(coreExports, memory) {
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: { width: 300, height: 200, dpr: 1 },
  });
  return createAir1RuntimeAssembly({
    platform,
    html: WIRING_HTML,
    precompiledRules: WIRING_RULES_BYTES,
    unifiedCore: { exports: coreExports, memory },
    fontAsset: WIRING_FONT_ASSET,
  });
}

// Decode the kernel clip table rows (`clipTable.shapeCount` rows of
// width * 4 f32 each) into assembly-shaped resolved clip shapes.
function decodeClipTableRows(clipTable) {
  assert.ok(clipTable, 'plan must carry the kernel clip table');
  const { data, width, height } = clipTable;
  const rows = [];
  for (let r = 0; r < height; r += 1) {
    const row = Array.from(data.slice(r * width * 4, (r + 1) * width * 4));
    const kind = row[0];
    if (kind === 1) {
      const count = row[2];
      rows.push({
        type: 'polygon',
        fillRule: row[1] === 1 ? 'evenodd' : 'nonzero',
        points: Array.from({ length: count }, (_, i) => ({
          x: row[(1 + i * 2) * 4],
          y: row[(1 + i * 2) * 4 + 1],
        })),
      });
    } else if (kind === 2) {
      rows.push({
        type: 'inset',
        rect: { x: row[4], y: row[5], w: row[6], h: row[7] },
        round: row.slice(8, 16),
      });
    } else if (kind === 3) {
      rows.push({ type: 'circle', center: { x: row[4], y: row[5] }, radius: row[6] });
    } else if (kind === 4) {
      rows.push({
        type: 'ellipse',
        center: { x: row[4], y: row[5] },
        radiusX: row[6],
        radiusY: row[7],
      });
    } else {
      rows.push({ type: `kind-${row[0]}`, raw: row.slice(0, 8) });
    }
  }
  return rows;
}

function clipItemsBySlot(plan) {
  const out = [];
  for (const item of plan.items) {
    if ((item.flags & CLIP_PATH_FLAG) !== 0) out.push(item);
  }
  return out.sort((a, b) => a.auxHandle - b.auxHandle);
}

// Analytic expected shapes for the WIRING_HTML document:
//   #poly box (0,0,100,40): polygon(0 0,100% 0,50% 100%)
//   #inset box (0,40,130,90) (content 100x60 + 10px padding + 5px border):
//     padding-box inset(0) -> (5,45,120,80)
//   #units box (0,130,200,100), fontSize 10: circle(2em at 10vw 50%) ->
//     radius 20, center (30, 180)
const WIRING_EXPECTED_SHAPES = [
  {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: 40 }],
  },
  {
    type: 'inset',
    rect: { x: 5, y: 45, w: 120, h: 80 },
    round: [0, 0, 0, 0, 0, 0, 0, 0],
  },
  {
    type: 'circle',
    center: { x: 30, y: 180 },
    radius: 20,
  },
];

function assertAnalyticShapeClose(actual, expected, label, eps = 1e-3) {
  assert.ok(actual, `${label}: actual shape must exist`);
  assert.equal(actual.type, expected.type, `${label}: shape type`);
  if (expected.type === 'polygon') {
    assert.equal(actual.fillRule, expected.fillRule, `${label}: fillRule`);
    assert.equal(actual.points.length, expected.points.length, `${label}: point count`);
    for (let i = 0; i < expected.points.length; i += 1) {
      closeTo(actual.points[i].x, expected.points[i].x, `${label}.points[${i}].x`, eps);
      closeTo(actual.points[i].y, expected.points[i].y, `${label}.points[${i}].y`, eps);
    }
    return;
  }
  if (expected.type === 'inset') {
    closeTo(actual.rect.x, expected.rect.x, `${label}.rect.x`, eps);
    closeTo(actual.rect.y, expected.rect.y, `${label}.rect.y`, eps);
    closeTo(actual.rect.w, expected.rect.w, `${label}.rect.w`, eps);
    closeTo(actual.rect.h, expected.rect.h, `${label}.rect.h`, eps);
    if (Array.isArray(expected.round)) {
      assert.equal(actual.round.length, expected.round.length, `${label}: round length`);
      for (let i = 0; i < expected.round.length; i += 1) {
        closeTo(actual.round[i], expected.round[i], `${label}.round[${i}]`, eps);
      }
    } else {
      assert.deepEqual(actual.round, expected.round, `${label}: round`);
    }
    return;
  }
  closeTo(actual.center.x, expected.center.x, `${label}.center.x`, eps);
  closeTo(actual.center.y, expected.center.y, `${label}.center.y`, eps);
  closeTo(actual.radius, expected.radius, `${label}.radius`, eps);
}

test('M450/M550 assembly installs the clip kernel from a dist unified core and routes frame clip resolution through it', async () => {
  const v5 = loadCore(DIST_V5_PATH);
  const calls = { refbox: 0, build: 0, sessionNew: 0 };
  const counted = { ...v5 };
  counted.air_render_set_clip_refbox = (...args) => {
    calls.refbox += 1;
    return v5.air_render_set_clip_refbox(...args);
  };
  counted.air_render_build = (...args) => {
    calls.build += 1;
    return v5.air_render_build(...args);
  };
  counted.air_render_session_new = (...args) => {
    calls.sessionNew += 1;
    return v5.air_render_session_new(...args);
  };
  const handle = buildWiringAssembly(counted, v5.memory);
  try {
    assert.equal((await handle.ready).ok, true);
    const adapter = getClipPathKernel();
    assert.ok(adapter, 'dist unified core must install the clip kernel adapter');
    assert.equal(handle.clipPathKernel, adapter);
    assert.equal(adapter.abiVersion, CLIP_PATH_KERNEL_ABI_VERSION);
    assert.equal(adapter.abiV8, true);
    assert.equal(adapter.clipRefboxStrideU32, CLIP_PATH_KERNEL_REFBOX_STRIDE_U32);
    assert.equal(adapter.report().available, true);
    assert.equal('renderPlanMode' in handle, false, 'legacy mode knob is not exposed on the handle');
    assert.ok(handle.runtime.renderPlanCore, 'kernel render-plan core adapter resolved from the unified core');

    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.ok(calls.refbox >= 1, `kernel clip refbox staging must run (calls=${calls.refbox})`);
    assert.ok(calls.build >= 1, `kernel build must run (calls=${calls.build})`);

    const plan = plans[0];
    const rows = decodeClipTableRows(plan.clipTable);
    assert.equal(plan.clipTable.height, 3, 'kernel clip table carries three shapes');
    const clipped = clipItemsBySlot(plan);
    assert.equal(clipped.length, 3, 'three clipped elements carry kernel clip slots');
    assert.deepEqual(clipped.map((item) => item.auxHandle), [0, 1, 2], 'clip slots map to table rows in order');
    assertAnalyticShapeClose(rows[0], WIRING_EXPECTED_SHAPES[0], 'polygon row');
    assertAnalyticShapeClose(rows[1], WIRING_EXPECTED_SHAPES[1], 'padding-box inset row');
    assertAnalyticShapeClose(rows[2], WIRING_EXPECTED_SHAPES[2], 'em/vw circle row');

    // The installed adapter routes the same declarations to the same geometry.
    const boxOf = (id) => {
      const b = handle.runtime.getLayoutBox(handle.doc.getElementById(id));
      return { x: b.x, y: b.y, w: b.w, h: b.h };
    };
    const context = {
      fontSize: 10,
      rootFontSize: 16,
      viewport: { width: 300, height: 200 },
      referenceInsets: {
        border: { top: 5, right: 5, bottom: 5, left: 5 },
        padding: { top: 10, right: 10, bottom: 10, left: 10 },
      },
    };
    const resolvedByAdapter = [
      adapter.resolveClipPath(parseBasicClipPath('polygon(0 0, 100% 0, 50% 100%)', context), boxOf('poly'), { ...context }),
      adapter.resolveClipPath(parseBasicClipPath('padding-box inset(0)', context), boxOf('inset'), { ...context }),
      adapter.resolveClipPath(parseBasicClipPath('circle(2em at 10vw 50%)', context), boxOf('units'), { ...context }),
    ];
    for (let i = 0; i < WIRING_EXPECTED_SHAPES.length; i += 1) {
      const raw = resolvedByAdapter[i];
      const normalized = raw.type === 'inset'
        ? {
          type: 'inset',
          rect: raw.rect,
          round: raw.round === null
            ? [0, 0, 0, 0, 0, 0, 0, 0]
            : [...raw.round.horizontal, ...(raw.round.vertical ?? raw.round.horizontal)],
        }
        : raw;
      assertAnalyticShapeClose(normalized, WIRING_EXPECTED_SHAPES[i], `adapter shape ${i}`);
      assertAnalyticShapeClose(normalized, rows[i], `adapter shape ${i} vs kernel table row ${i}`);
    }
  } finally {
    closeHandle(handle);
  }
  assert.equal(getClipPathKernel(), null, 'dispose clears the kernel this assembly installed');
});

test('M450/M550 non-ABI5 cores and missing abi-v8 clip exports fail closed at assembly configure/bind', async () => {
  const v5 = loadCore(DIST_V5_PATH);

  // Non-ABI5 unified cores are rejected at construction fail-closed; no clip
  // kernel is installed and no JS fallback path is created.
  for (const abi of [1, 4]) {
    clearClipPathKernel();
    const nonAbi5 = { ...v5, air_core_abi_version: () => abi };
    assert.throws(
      () => buildWiringAssembly(nonAbi5, v5.memory),
      (error) => error.name === 'AirAssemblyError'
        && error.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
      `ABI ${abi} core must be rejected fail-closed`,
    );
    assert.equal(getClipPathKernel(), null, `ABI ${abi} rejection installs no clip kernel`);
  }

  // A throwing render ABI probe fails closed with a typed ClipPathKernelError
  // (cause preserved) and is also rejected at construction, leaving no clip kernel installed.
  clearClipPathKernel();
  const throwingAbi = {
    ...v5,
    air_render_abi_version: () => { throw new Error('abi probe boom'); },
  };
  assert.throws(
    () => detectClipPathKernelAbiV8(throwingAbi),
    (error) => error.name === 'ClipPathKernelError'
      && error.code === 'CLIP_PATH_KERNEL_ERROR'
      && error.reason === 'abi-probe-threw'
      && error.cause?.message === 'abi probe boom',
  );
  assert.throws(
    () => buildWiringAssembly(throwingAbi, v5.memory),
    (error) => error.name === 'AirAssemblyError'
      && error.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID
      && error.cause?.code === 'CLIP_PATH_KERNEL_ERROR'
      && error.cause?.cause?.message === 'abi probe boom',
  );
  assert.equal(getClipPathKernel(), null, 'throwing ABI probe installs no clip kernel');

  // A core whose abi-v8 clip exports are stripped constructs without installing
  // a clip kernel adapter: clip geometry is resolved by the render kernel's
  // own clip table (with the placeholder UST1 refBox), never by the JS oracle.
  clearClipPathKernel();
  const stripped = { ...v5 };
  for (const name of CLIP_PATH_KERNEL_V8_EXPORTS) delete stripped[name];
  assert.equal(detectClipPathKernelAbiV8(stripped).available, false);
  const handle = buildWiringAssembly(stripped, v5.memory);
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.clipPathKernel, null);
    assert.equal(getClipPathKernel(), null);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const plan = plans[0];
    assert.equal(clipItemsBySlot(plan).length, 3, 'kernel still emits clip slots for classified shapes');
    const rows = decodeClipTableRows(plan.clipTable);
    assert.equal(rows.length, 3);
    // Without refbox staging the kernel resolves against the 300x200 viewport
    // placeholder (never the analytic JS box geometry).
    assert.notDeepEqual(rows[0].points, WIRING_EXPECTED_SHAPES[0].points, 'no JS-oracle box geometry without zero-copy refbox staging');
    assert.equal(rows[2].type, 'circle');
  } finally {
    closeHandle(handle);
  }
  assert.equal(getClipPathKernel(), null);
});

test('M450/M550 assembly dispose restores only its own clip kernel (LIFO) and never clobbers a foreign kernel', async () => {
  const v5 = loadCore(DIST_V5_PATH);
  const first = buildWiringAssembly(v5, v5.memory);
  const second = buildWiringAssembly(v5, v5.memory);
  try {
    assert.equal((await first.ready).ok, true);
    assert.equal((await second.ready).ok, true);
    const firstAdapter = first.clipPathKernel;
    const secondAdapter = second.clipPathKernel;
    assert.ok(firstAdapter, 'first assembly installed its adapter');
    assert.ok(secondAdapter, 'second assembly installed its adapter');
    assert.equal(getClipPathKernel(), secondAdapter, 'the later assembly owns the active kernel');
    assert.notEqual(firstAdapter, secondAdapter, 'each assembly owns its adapter');
    // LIFO: disposing the owner restores the nested assembly's adapter.
    closeHandle(second);
    assert.equal(getClipPathKernel(), firstAdapter, 'disposing the owner restores the nested kernel');
    closeHandle(first);
    assert.equal(getClipPathKernel(), null, 'disposing the outermost assembly clears the kernel');
  } finally {
    closeHandle(first);
    closeHandle(second);
  }

  // A foreign adapter installed over an assembly-owned kernel is never
  // clobbered when that assembly disposes.
  const foreign = { resolveClipPath: () => null };
  const owned = buildWiringAssembly(v5, v5.memory);
  try {
    assert.equal((await owned.ready).ok, true);
    assert.ok(owned.clipPathKernel, 'assembly installed its adapter');
    configureClipPathKernel(foreign);
    closeHandle(owned);
    assert.equal(getClipPathKernel(), foreign, 'disposing the assembly leaves the foreign kernel untouched');
  } finally {
    closeHandle(owned);
    clearClipPathKernel();
  }
});

test('M450/M550 assembly clip kernel geometry matches the document expected clip shapes within 1e-3', async () => {
  const v5 = loadCore(DIST_V5_PATH);
  const handle = buildWiringAssembly(v5, v5.memory);
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const plan = plans[0];
    const rows = decodeClipTableRows(plan.clipTable);
    assert.equal(rows.length, WIRING_EXPECTED_SHAPES.length);
    for (let i = 0; i < WIRING_EXPECTED_SHAPES.length; i += 1) {
      assertAnalyticShapeClose(rows[i], WIRING_EXPECTED_SHAPES[i], `clip table row ${i}`);
    }
    const clipped = clipItemsBySlot(plan);
    assert.equal(clipped.length, 3, 'all three clipped elements carry kernel clip slots');
    for (const item of clipped) {
      const row = rows[item.auxHandle];
      assert.ok(row, `item auxHandle ${item.auxHandle} maps to a kernel clip row`);
      assertAnalyticShapeClose(row, WIRING_EXPECTED_SHAPES[item.auxHandle], `item ${item.nodeId} (slot ${item.auxHandle})`);
    }
  } finally {
    closeHandle(handle);
  }
});
