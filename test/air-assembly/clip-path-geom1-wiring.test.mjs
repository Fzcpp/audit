// M450 GEOM-1: production wiring of the render kernel abi-v8 clip-path slice.
//
// dist-v5 (`crates/audit-core/dist-v5/audit_core.wasm`, core ABI 5, caps
// 0xfffffe / bit 17 CAP_RENDER_GEOM_CLIP 0x20000) exports the abi-v8 clip
// surface (`air_render_set_clip_refbox` / `air_render_clip_refbox_stride_u32`
// + `air_render_abi_version() === 3`). `src/air-assembly/assembly.mjs` now
// calls `configureClipPathKernel` with the validated unified-core binding when
// that surface is present, and leaves the JS oracle path active when absent.
//
// Layers:
//   1. dist-v5 feature detection + adapter parity vs the JS oracle
//      (`resolveClipPathForBox`): rect / xywh kinds, em/rem/vw/vh/ch units,
//      per-node reference-box insets (padding-box / content-box), explicit
//      referenceBox, calc, var(), and kernel-declined records.
//   2. Fail-closed malformed kernel outputs: NaN / non-integer / short /
//      out-of-range clip tables, wrong row shape, protocol errors, throwing
//      exports, and malformed shapes from a prebuilt adapter all fall back to
//      the JS oracle (never throw, never return bad geometry).
//   3. Assembly wiring: a dist-v5 unified core installs the kernel adapter
//      (`handle.clipPathKernel`, `getClipPathKernel()`) and frame clip
//      resolution calls the kernel exports; a core without the abi-v8 exports
//      (dist-v4, or dist-v5 with the two exports stripped) keeps the JS
//      fallback; dispose clears the installed kernel.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
import {
  createAir1RuntimeAssembly,
  createFakePlatform,
  createMockGL2,
} from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const DIST_V5_PATH = path.join(REPO_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const DIST_V4_PATH = path.join(REPO_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const CAP_RENDER_GEOM_CLIP = 0x20000;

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
// 1. dist-v5 feature detection + adapter parity vs JS oracle
// ---------------------------------------------------------------------------

test('M450 dist-v5 exposes the abi-v8 clip surface; dist-v4 keeps JS fallback', () => {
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

  const v4 = loadCore(DIST_V4_PATH);
  const v4Report = detectClipPathKernelAbiV8(v4);
  assert.equal(v4Report.available, false);
  assert.equal(v4Report.abiV8, false);
  assert.equal(v4Report.reason, 'missing-exports');
  for (const name of CLIP_PATH_KERNEL_V8_EXPORTS) {
    assert.ok(v4Report.missing.includes(name), `dist-v4 must miss ${name}`);
  }
  assert.equal(configureClipPathKernel(v4), null);
  assert.equal(getClipPathKernel(), null);
});

test('M450 dist-v5 adapter parity vs JS oracle (rect/xywh, units, refBox/insets)', () => {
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
    assert.ok(adapter, `${label}: dist-v5 must install the clip kernel adapter`);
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
// 2. Malformed kernel outputs fail closed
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

test('M450 malformed kernel clip tables fail closed to the JS oracle', () => {
  const record = parseBasicClipPath('inset(10px 20px 30px 40px)');
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });

  const shortPolygon = new Float32Array(16);
  shortPolygon[0] = 1;
  shortPolygon[1] = 0;
  shortPolygon[2] = 100; // count claims 100 points, table only holds 16 floats

  const cases = [
    ['nan kind', clipRow([NaN, 0, 0, 0, 1, 2, 3, 4])],
    ['fractional kind', clipRow([1.5, 0, 3, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    ['unknown kind', clipRow([9, 0, 0, 0, 1, 2, 3, 4])],
    ['polygon bad fillRule', clipRow([1, 2, 3, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    ['polygon nan count', clipRow([1, 0, NaN, 0, 1, 2, 3, 4])],
    ['polygon fractional count', clipRow([1, 0, 3.5, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    ['polygon count too small', clipRow([1, 0, 2, 0, 1, 2, 3, 4, 5, 6, 7, 8])],
    ['polygon short table', { width: 4, height: 1, data: shortPolygon }],
    ['polygon nan coordinate', clipRow([1, 0, 3, 0, NaN, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    ['inset nan rect', clipRow([2, 0, 0, 0, NaN, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0])],
    ['inset negative round', clipRow([2, 0, 0, 0, 1, 2, 3, 4, -1, 0, 0, 0, 0, 0, 0, 0])],
    ['inset nan round', clipRow([2, 0, 0, 0, 1, 2, 3, 4, NaN, 0, 0, 0, 0, 0, 0, 0])],
    ['circle negative radius', clipRow([3, 0, 0, 0, 40, 40, -5, 0])],
    ['circle nan center', clipRow([3, 0, 0, 0, NaN, 40, 5, 0])],
    ['ellipse negative radiusY', clipRow([4, 0, 0, 0, 40, 40, 20, -10])],
    ['ellipse nan radiusX', clipRow([4, 0, 0, 0, 40, 40, NaN, 10])],
    ['empty clip sentinel', clipRow([3, 0, 0, 0, -1e9, -1e9, 0, 0])],
    ['two table rows', { width: 4, height: 2, data: new Float32Array(32) }],
    ['zero width', { width: 0, height: 1, data: new Float32Array(16) }],
    ['zero length', { width: 4, height: 1, len: 0, data: new Float32Array(16) }],
    ['len below width', { width: 8, height: 1, len: 16, data: new Float32Array(16) }],
    ['unaligned ptr', { width: 4, height: 1, ptr: 513, data: new Float32Array(16) }],
    ['out-of-bounds ptr', { width: 4, height: 1, ptr: (1 << 20) - 8, data: new Float32Array(16) }],
  ];

  for (const [label, table] of cases) {
    clearClipPathKernel();
    const { exports, state } = createMockKernel({ clipTable: table });
    const adapter = createClipPathKernelAdapter(exports);
    assert.equal(adapter.resolveClipPath(record, BOX, { ...CTX }), null, `${label}: adapter declines`);
    assert.equal(state.buildCalls, 1, `${label}: kernel attempted before declining`);
    configureClipPathKernel(exports);
    assert.deepEqual(
      resolveClipPathForBox(record, BOX, { ...CTX }),
      jsShape,
      `${label}: JS oracle fallback`,
    );
    assert.equal(state.buildCalls, 2, `${label}: routed call also declines`);
  }

  // Protocol errors and throwing exports also decline without escaping.
  for (const [label, options] of [
    ['protocol error', { buildStatus: 2, clipTable: clipRow([2, 0, 0, 0, 1, 2, 3, 4]) }],
    ['unsupported feature', { buildStatus: 3, clipTable: clipRow([2, 0, 0, 0, 1, 2, 3, 4]) }],
    ['throwing build', { failOn: 'build', clipTable: clipRow([2, 0, 0, 0, 1, 2, 3, 4]) }],
  ]) {
    clearClipPathKernel();
    const { exports } = createMockKernel(options);
    configureClipPathKernel(exports);
    assert.deepEqual(
      resolveClipPathForBox(record, BOX, { ...CTX }),
      jsShape,
      `${label}: JS oracle fallback`,
    );
  }
});

test('M450 malformed shapes from a prebuilt adapter fail closed to the JS oracle', () => {
  const record = parseBasicClipPath('inset(10px 20px 30px 40px)');
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });

  const badShapes = [
    null,
    undefined,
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
    assert.deepEqual(
      resolveClipPathForBox(record, BOX, { ...CTX }),
      jsShape,
      `prebuilt adapter shape ${JSON.stringify(bad)} must fall back to JS`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Assembly wiring
// ---------------------------------------------------------------------------

const WIRING_HTML = [
  '<div id="poly" style="width:100px;height:40px;background:#ff0000;clip-path:polygon(0 0,100% 0,50% 100%)"></div>',
  '<div id="inset" style="width:100px;height:60px;padding:10px;border:5px solid #000000;background:#00ff00;clip-path:padding-box inset(0)"></div>',
  '<div id="units" style="width:200px;height:100px;font-size:10px;background:#0000ff;clip-path:circle(2em at 10vw 50%)"></div>',
].join('');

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
  const handle = createAir1RuntimeAssembly({
    platform,
    html: WIRING_HTML,
    unifiedCore: { exports: coreExports, memory },
  });
  return handle;
}

function clipItemsByRole(plan) {
  const out = [];
  for (const item of plan.items) {
    if (item.resolvedClipPath) out.push(item);
  }
  return out;
}

test('M450 assembly installs the clip kernel from a dist-v5 unified core and routes frame clip resolution through it', async () => {
  const v5 = loadCore(DIST_V5_PATH);
  const calls = { refbox: 0, build: 0 };
  const counted = { ...v5 };
  counted.air_render_set_clip_refbox = (...args) => {
    calls.refbox += 1;
    return v5.air_render_set_clip_refbox(...args);
  };
  counted.air_render_build = (...args) => {
    calls.build += 1;
    return v5.air_render_build(...args);
  };
  const handle = buildWiringAssembly(counted, v5.memory);
  try {
    assert.equal((await handle.ready).ok, true);
    const adapter = getClipPathKernel();
    assert.ok(adapter, 'dist-v5 unified core must install the clip kernel adapter');
    assert.equal(handle.clipPathKernel, adapter);
    assert.equal(adapter.abiVersion, CLIP_PATH_KERNEL_ABI_VERSION);
    assert.equal(adapter.abiV8, true);
    assert.equal(adapter.clipRefboxStrideU32, CLIP_PATH_KERNEL_REFBOX_STRIDE_U32);
    assert.equal(adapter.report().available, true);

    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.ok(calls.refbox >= 3, `kernel clip refbox staging must run (calls=${calls.refbox})`);
    assert.ok(calls.build >= 3, `kernel build must run (calls=${calls.build})`);

    const clipped = clipItemsByRole(plans[0]);
    assert.equal(clipped.length, 3, 'three clipped elements resolved');
    const polygon = clipped.find((item) => item.resolvedClipPath.type === 'polygon');
    assert.ok(polygon, 'polygon item carries kernel-resolved geometry');
    assert.deepEqual(polygon.resolvedClipPath, {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: 40 }],
    });
    const inset = clipped.find((item) => item.resolvedClipPath.type === 'inset');
    assert.ok(inset, 'padding-box inset item carries kernel-resolved geometry');
    assert.deepEqual(inset.resolvedClipPath.rect, { x: 5, y: 45, w: 120, h: 80 });
    const circle = clipped.find((item) => item.resolvedClipPath.type === 'circle');
    assert.ok(circle, 'em/vw circle item carries kernel-resolved geometry');
    // circle(2em at 10vw 50%) in a 200x100 box at (0, 130): fontSize 10 ->
    // radius 20; center x = 0 + 30, y = 130 + 50.
    assert.deepEqual(circle.resolvedClipPath, {
      type: 'circle',
      center: { x: 30, y: 180 },
      radius: 20,
    });
  } finally {
    closeHandle(handle);
  }
  assert.equal(getClipPathKernel(), null, 'dispose clears the kernel this assembly installed');
});

test('M450 assembly keeps the JS oracle fallback when the unified core lacks abi-v8 clip exports', async () => {
  const v4 = loadCore(DIST_V4_PATH);
  const handle = buildWiringAssembly(v4, v4.memory);
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.clipPathKernel, null);
    assert.equal(getClipPathKernel(), null);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const clipped = clipItemsByRole(plans[0]);
    assert.equal(clipped.length, 3, 'JS fallback still resolves every clipped element');
    const polygon = clipped.find((item) => item.resolvedClipPath.type === 'polygon');
    assert.deepEqual(polygon.resolvedClipPath.points, [
      { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: 40 },
    ]);
    const inset = clipped.find((item) => item.resolvedClipPath.type === 'inset');
    assert.deepEqual(inset.resolvedClipPath.rect, { x: 5, y: 45, w: 120, h: 80 });
  } finally {
    closeHandle(handle);
  }
  assert.equal(getClipPathKernel(), null);
});

test('M450 assembly falls back when dist-v5 abi-v8 exports are stripped or probes throw', async () => {
  const v5 = loadCore(DIST_V5_PATH);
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
    const clipped = clipItemsByRole(plans[0]);
    assert.equal(clipped.length, 3);
  } finally {
    closeHandle(handle);
  }

  const throwing = {
    ...v5,
    air_render_abi_version: () => { throw new Error('abi probe boom'); },
  };
  const handle2 = buildWiringAssembly(throwing, v5.memory);
  try {
    assert.equal((await handle2.ready).ok, true);
    assert.equal(handle2.clipPathKernel, null);
    assert.equal(getClipPathKernel(), null);
    const plans = capturePlans(handle2);
    assert.equal(handle2.renderFrame(10).rendered, true);
    assert.equal(clipItemsByRole(plans[0]).length, 3, 'JS fallback resolves clips');
  } finally {
    closeHandle(handle2);
  }
});

test('M450 assembly dispose only clears the clip kernel it installed', async () => {
  const v5 = loadCore(DIST_V5_PATH);
  const first = buildWiringAssembly(v5, v5.memory);
  const second = buildWiringAssembly(v5, v5.memory);
  try {
    assert.equal((await first.ready).ok, true);
    assert.equal((await second.ready).ok, true);
    const secondAdapter = getClipPathKernel();
    assert.ok(secondAdapter, 'second assembly installed the kernel');
    assert.notEqual(first.clipPathKernel, secondAdapter, 'each assembly owns its adapter');
    closeHandle(first);
    assert.equal(getClipPathKernel(), secondAdapter, 'disposing the first keeps the second kernel');
    closeHandle(second);
    assert.equal(getClipPathKernel(), null, 'disposing the owner clears the kernel');
  } finally {
    closeHandle(first);
    closeHandle(second);
  }
});

test('M450 assembly clip kernel geometry matches the JS oracle for the same document', async () => {
  const v5 = loadCore(DIST_V5_PATH);
  const v4 = loadCore(DIST_V4_PATH);
  const kernelHandle = buildWiringAssembly(v5, v5.memory);
  const jsHandle = buildWiringAssembly(v4, v4.memory);
  try {
    assert.equal((await kernelHandle.ready).ok, true);
    assert.equal((await jsHandle.ready).ok, true);
    const kernelPlans = capturePlans(kernelHandle);
    const jsPlans = capturePlans(jsHandle);
    assert.equal(kernelHandle.renderFrame(10).rendered, true);
    assert.equal(jsHandle.renderFrame(10).rendered, true);
    const kernelClipped = clipItemsByRole(kernelPlans[0]);
    const jsClipped = clipItemsByRole(jsPlans[0]);
    assert.equal(kernelClipped.length, jsClipped.length);
    for (let i = 0; i < jsClipped.length; i += 1) {
      assertShapeClose(kernelClipped[i].resolvedClipPath, jsClipped[i].resolvedClipPath, `item ${i}`);
      assert.deepEqual(kernelClipped[i].clipBox, jsClipped[i].clipBox, `item ${i} clipBox`);
    }
  } finally {
    closeHandle(kernelHandle);
    closeHandle(jsHandle);
  }
});
