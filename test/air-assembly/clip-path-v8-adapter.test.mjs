// M400 GEOM-1: render kernel abi-v8 clip-path adapter.
//
// `src/air-assembly/clip-path.mjs` feature-detects the render kernel abi-v8
// clip surface (`air_render_set_clip_refbox` /
// `air_render_clip_refbox_stride_u32` + the `air_render_*` build session) and
// routes clip-path resolution through the kernel when installed. Under
// kernel-first routing, kernel faults (protocol errors, empty/malformed clip
// tables, throwing exports or malformed kernel shapes) fail CLOSED by throwing
// a typed `ClipPathKernelError` (`code: 'CLIP_PATH_KERNEL_ERROR'`) and NEVER
// fall back to JS oracle geometry; JS resolution runs only when no kernel is
// configured or for kernel-uncovered records.
//
// Two layers:
//   1. Always-run coverage with a JS mock of the abi-v8 export contract:
//      feature detection (missing / partial / wrong stride / wrong ABI /
//      wrapper shapes; throwing probes throw ClipPathKernelError), adapter construction fail-closed,
//      routing + staged input assertions (refbox row kind/insets, viewport,
//      context, style fontSize/clipShapeRef, decodable UST1 side table),
//      fail-closed ClipPathKernelError on protocol error / empty table /
//      malformed table / throwing exports, kernel empty-sentinel
//      reconstruction without JS oracle geometry, uncovered records declined
//      before any kernel call, and typed errors on revoked proxies.
//   2. Real abi-v8 kernel parity against the committed unified core
//      `crates/audit-core/dist/audit_core.wasm` (ABI 5, render abi 3):
//      resolved shapes match `resolveClipPathForBox` within 1e-3 for
//      polygon / inset / rect / xywh / circle / ellipse, px/%/em/rem/vw/vh/ch
//      units, affine calc, and border-/padding-/content-box reference boxes.
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  CLIP_PATH_KERNEL_ABI_VERSION,
  CLIP_PATH_KERNEL_REFBOX_KIND,
  CLIP_PATH_KERNEL_REFBOX_STRIDE_U32,
  CLIP_PATH_KERNEL_REQUIRED_FUNCTIONS,
  CLIP_PATH_KERNEL_V8_EXPORTS,
  attachResolvedClipPath,
  clearClipPathKernel,
  configureClipPathKernel,
  createClipPathKernelAdapter,
  detectClipPathKernelAbiV8,
  getClipPathKernel,
  parseBasicClipPath,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';
import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const VALUE_CORE_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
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

afterEach(() => {
  clearClipPathKernel();
});

const BOX = { x: 10, y: 20, w: 100, h: 50 };
const CTX = { fontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } };
const INSETS = {
  border: { top: 5, right: 5, bottom: 5, left: 5 },
  padding: { top: 3, right: 3, bottom: 3, left: 3 },
};

const F32 = new Float32Array(1);
const U32 = new Uint32Array(F32.buffer);
function f32Bits(value) {
  F32[0] = value;
  return U32[0] >>> 0;
}
function f32Of(bits) {
  U32[0] = bits >>> 0;
  return F32[0];
}

function closeTo(actual, expected, label, eps = 1e-3) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: ${actual} != ${expected} (eps ${eps})`,
  );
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

// Structural comparison with numeric tolerance for the f32 kernel output.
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

function wordsToBytes(words) {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i], true);
  return bytes;
}

function insetTable(rect, width = 4) {
  const data = new Float32Array(width * 4);
  data[0] = 2;
  data[4] = rect.x;
  data[5] = rect.y;
  data[6] = rect.w;
  data[7] = rect.h;
  return { width, height: 1, data };
}

function circleTable(center, radius, width = 4) {
  const data = new Float32Array(width * 4);
  data[0] = 3;
  data[4] = center.x;
  data[5] = center.y;
  data[6] = radius;
  return { width, height: 1, data };
}

// JS mock of the render kernel abi-v8 export contract: stages copies of the
// input tables, records session calls and returns a configurable clip table.
function createMockKernel(options = {}) {
  const memory = { buffer: new ArrayBuffer(1 << 20) };
  const u32View = new Uint32Array(memory.buffer);
  let nextPtr = 1024;
  const state = {
    buildCalls: 0,
    sessionNewCalls: 0,
    sessionFreeCalls: 0,
    staged: {},
    viewport: null,
    context: null,
    tableLen: 0,
    tableWidth: 0,
    tableHeight: 0,
    tablePtr: 0,
  };
  const exportsObj = {
    memory,
    air_render_abi_version: () => (options.abiVersion ?? CLIP_PATH_KERNEL_ABI_VERSION),
    air_render_clip_refbox_stride_u32: () => (options.stride ?? CLIP_PATH_KERNEL_REFBOX_STRIDE_U32),
    air_render_input_ensure_capacity(bytes) {
      const ptr = nextPtr;
      nextPtr += Math.max(16, (bytes + 15) & ~15);
      return ptr;
    },
    air_render_session_new() {
      state.sessionNewCalls += 1;
      return 7;
    },
    air_render_session_free() {
      state.sessionFreeCalls += 1;
      return 1;
    },
    air_render_set_viewport(handle, width, height, dpr, scrollX, scrollY) {
      state.viewport = { width, height, dpr, scrollX, scrollY };
      return 0;
    },
    air_render_set_tree(handle, nodesPtr, nodeWords, childrenPtr, childWords) {
      state.staged.nodes = u32View.slice(nodesPtr >> 2, (nodesPtr >> 2) + nodeWords);
      state.staged.children = u32View.slice(childrenPtr >> 2, (childrenPtr >> 2) + childWords);
      return 0;
    },
    air_render_set_styles(handle, stylesPtr, styleWords) {
      state.staged.styles = u32View.slice(stylesPtr >> 2, (stylesPtr >> 2) + styleWords);
      return 0;
    },
    air_render_set_text: () => 0,
    air_render_set_side_tables(handle, ptr, words) {
      state.staged.sideTables = u32View.slice(ptr >> 2, (ptr >> 2) + words);
      return 0;
    },
    air_render_set_context(handle, rootFontSize, maxTiles) {
      state.context = { rootFontSize, maxTiles };
      return 0;
    },
    air_render_set_clip_refbox(handle, ptr, rows) {
      state.staged.refboxRows = u32View.slice(ptr >> 2, (ptr >> 2) + rows * 16);
      if (options.failOn === 'set_clip_refbox') throw new Error('mock refbox failure');
      return 0;
    },
    air_render_build() {
      state.buildCalls += 1;
      if (options.failOn === 'build') throw new Error('mock build failure');
      if (options.buildStatus !== undefined && options.buildStatus !== 0) {
        return options.buildStatus;
      }
      const table = options.clipTable ?? null;
      if (table === null) {
        state.tableLen = 0;
        state.tableWidth = 0;
        state.tableHeight = 0;
        state.tablePtr = 0;
        return 0;
      }
      const tablePtr = 512;
      new Float32Array(memory.buffer, tablePtr, table.data.length).set(table.data);
      state.tablePtr = tablePtr;
      state.tableLen = table.data.length;
      state.tableWidth = table.width;
      state.tableHeight = table.height;
      return 0;
    },
    air_render_clip_table_len: () => state.tableLen,
    air_render_clip_table_width: () => state.tableWidth,
    air_render_clip_table_height: () => state.tableHeight,
    air_render_clip_table_ptr: () => state.tablePtr,
  };
  return { exports: exportsObj, state };
}

// A synthetic feature-off kernel (mock exports minus the abi-v8 clip pair):
// all session exports present, the two abi-v8 clip exports absent. Negative
// fixture for the feature-detection matrix only; the committed unified core
// dist carries both abi-v8 exports.
function featureOffExports() {
  const { exports } = createMockKernel();
  const out = { ...exports };
  for (const name of CLIP_PATH_KERNEL_V8_EXPORTS) delete out[name];
  return out;
}

// ---------------------------------------------------------------------------
// 1. Feature detection
// ---------------------------------------------------------------------------

test('M400 detect: non-kernel sources report unavailable without throwing', () => {
  for (const source of [null, undefined, 42, 'kernel']) {
    const report = detectClipPathKernelAbiV8(source);
    assert.equal(report.available, false, `available for ${String(source)}`);
    assert.equal(report.abiV8, false, `abiV8 for ${String(source)}`);
    assert.equal(report.reason, 'kernel-source-invalid');
    assert.equal(report.abiVersion, null);
    assert.equal(report.clipRefboxStrideU32, null);
    assert.deepEqual(report.missing, []);
  }
  for (const source of [[], {}, () => {}]) {
    const report = detectClipPathKernelAbiV8(source);
    assert.equal(report.available, false);
    assert.equal(report.abiV8, false);
    assert.equal(report.reason, 'missing-exports');
    assert.equal(report.abiVersion, null);
    assert.ok(report.missing.length > 0, 'missing export list must be populated');
  }
});

test('M400 detect: feature-off kernel (no abi-v8 exports) is not available', () => {
  const report = detectClipPathKernelAbiV8(featureOffExports());
  assert.equal(report.available, false);
  assert.equal(report.abiV8, false);
  assert.equal(report.reason, 'missing-exports');
  for (const name of CLIP_PATH_KERNEL_V8_EXPORTS) {
    assert.ok(report.missing.includes(name), `missing must list ${name}`);
  }
  // A kernel without the abi-v8 exports exposes neither probe value.
  assert.equal(report.abiVersion, null);
  assert.equal(report.clipRefboxStrideU32, null);
});

test('M400 detect: partial abi-v8 surface is not abi-v8', () => {
  const { exports } = createMockKernel();
  delete exports.air_render_clip_refbox_stride_u32;
  const report = detectClipPathKernelAbiV8(exports);
  assert.equal(report.abiV8, false);
  assert.equal(report.available, false);
  assert.deepEqual(report.missing, ['air_render_clip_refbox_stride_u32']);
});

test('M400 detect: wrong stride / wrong ABI version / missing memory fail closed', () => {
  const wrongStride = detectClipPathKernelAbiV8(createMockKernel({ stride: 8 }).exports);
  assert.equal(wrongStride.abiV8, true);
  assert.equal(wrongStride.available, false);
  assert.equal(wrongStride.clipRefboxStrideU32, 8);
  assert.equal(wrongStride.reason, 'clip-refbox-stride-mismatch');

  const wrongAbi = detectClipPathKernelAbiV8(createMockKernel({ abiVersion: 4 }).exports);
  assert.equal(wrongAbi.abiVersion, 4);
  assert.equal(wrongAbi.available, false);
  assert.equal(wrongAbi.reason, 'abi-version-mismatch');

  const { exports: noMemoryExports } = createMockKernel();
  const noMemory = { ...noMemoryExports };
  delete noMemory.memory;
  const noMemReport = detectClipPathKernelAbiV8(noMemory);
  assert.equal(noMemReport.available, false);
  assert.equal(noMemReport.reason, 'memory-missing');
});

test('M400/ADR-037 detect: throwing probes and hostile getters throw ClipPathKernelError with cause', () => {
  const { exports } = createMockKernel();
  const assertDetectFault = (fn, reason, causeMessage) => {
    assert.throws(fn, (error) => {
      assert.equal(error.name, 'ClipPathKernelError');
      assert.equal(error.code, 'CLIP_PATH_KERNEL_ERROR');
      assert.equal(error.reason, reason);
      assert.equal(error.cause?.message, causeMessage);
      return true;
    });
  };

  const throwingAbi = { ...exports, air_render_abi_version: () => { throw new Error('abi boom'); } };
  assertDetectFault(() => detectClipPathKernelAbiV8(throwingAbi), 'abi-probe-threw', 'abi boom');

  const throwingStride = { ...exports, air_render_clip_refbox_stride_u32: () => { throw new Error('stride boom'); } };
  assertDetectFault(() => detectClipPathKernelAbiV8(throwingStride), 'stride-probe-threw', 'stride boom');

  const hostile = {};
  Object.defineProperty(hostile, 'exports', { get() { throw new Error('hostile'); }, enumerable: true });
  assertDetectFault(() => detectClipPathKernelAbiV8(hostile), 'kernel-source-probe-threw', 'hostile');
});

test('M400 detect: wrapper / instance / alias shapes normalize to the same kernel', () => {
  const { exports, memory } = createMockKernel();
  for (const source of [
    exports,
    { exports, memory },
    { exports },
    { kernel: exports },
    { unifiedCore: { exports, memory } },
    { renderPlanKernel: { exports } },
  ]) {
    const report = detectClipPathKernelAbiV8(source);
    assert.equal(report.available, true, 'normalized kernel must be available');
    assert.equal(report.abiV8, true);
    assert.equal(report.abiVersion, CLIP_PATH_KERNEL_ABI_VERSION);
    assert.equal(report.clipRefboxStrideU32, CLIP_PATH_KERNEL_REFBOX_STRIDE_U32);
    assert.deepEqual(report.missing, []);
    assert.equal(report.reason, null);
  }
});

test('M400 required function list covers the abi-v8 clip refbox exports', () => {
  for (const name of CLIP_PATH_KERNEL_V8_EXPORTS) {
    assert.ok(CLIP_PATH_KERNEL_REQUIRED_FUNCTIONS.includes(name), `${name} must be required`);
  }
  assert.ok(CLIP_PATH_KERNEL_REQUIRED_FUNCTIONS.includes('air_render_set_clip_refbox'));
  assert.ok(CLIP_PATH_KERNEL_REQUIRED_FUNCTIONS.includes('air_render_clip_refbox_stride_u32'));
});

// ---------------------------------------------------------------------------
// 2. Adapter construction + install / clear
// ---------------------------------------------------------------------------

test('M400 adapter: createClipPathKernelAdapter fails closed without abi-v8', () => {
  assert.throws(
    () => createClipPathKernelAdapter(featureOffExports()),
    (error) => error instanceof TypeError
      && error.code === 'CLIP_PATH_KERNEL_UNAVAILABLE'
      && error.report && error.report.abiV8 === false,
  );
  assert.throws(
    () => createClipPathKernelAdapter(null),
    (error) => error instanceof TypeError && error.code === 'CLIP_PATH_KERNEL_UNAVAILABLE',
  );
});

test('M400 adapter: configureClipPathKernel installs abi-v8 kernels and skips feature-off ones', () => {
  const { exports } = createMockKernel();
  assert.equal(configureClipPathKernel(featureOffExports()), null);
  assert.equal(getClipPathKernel(), null);

  const adapter = configureClipPathKernel(exports);
  assert.ok(adapter);
  assert.equal(getClipPathKernel(), adapter);
  assert.equal(adapter.abiVersion, CLIP_PATH_KERNEL_ABI_VERSION);
  assert.equal(adapter.abiV8, true);
  assert.equal(adapter.clipRefboxStrideU32, CLIP_PATH_KERNEL_REFBOX_STRIDE_U32);
  assert.equal(adapter.report().available, true);

  clearClipPathKernel();
  assert.equal(getClipPathKernel(), null);

  // Prebuilt adapter objects install as-is.
  assert.equal(configureClipPathKernel(adapter), adapter);
  assert.equal(getClipPathKernel(), adapter);
  assert.equal(configureClipPathKernel(null), null);
  assert.equal(getClipPathKernel(), null);
  assert.throws(() => configureClipPathKernel('not-a-kernel'), TypeError);
});

// ---------------------------------------------------------------------------
// 3. Kernel routing + staged inputs (JS mock of the abi-v8 contract)
// ---------------------------------------------------------------------------

test('M400 routing: resolveClipPathForBox uses the installed kernel result', () => {
  const { exports, state } = createMockKernel({
    clipTable: insetTable({ x: 1, y: 2, w: 3, h: 4 }),
  });
  const adapter = createClipPathKernelAdapter(exports);
  configureClipPathKernel(adapter);

  const shape = resolveClipPathForBox(parseBasicClipPath('inset(10px)'), BOX, { ...CTX });
  assert.deepEqual(shape, {
    type: 'inset',
    rect: { x: 1, y: 2, w: 3, h: 4 },
    round: null,
  });
  assert.equal(state.buildCalls, 1);
  assert.equal(state.sessionNewCalls, 1);
  assert.equal(state.sessionFreeCalls, 1);
});

test('M400 routing: staged session inputs mirror the record (tree, styles, UST1, refbox)', () => {
  const { exports, state } = createMockKernel({
    clipTable: insetTable({ x: 15, y: 25, w: 90, h: 40 }),
  });
  configureClipPathKernel(exports);
  const shape = resolveClipPathForBox(parseBasicClipPath('inset(10px 20px 30px 40px)'), BOX, { ...CTX });
  assert.ok(shape);

  // Viewport / context staged from ctx.
  assert.equal(state.viewport.width, CTX.viewport.width);
  assert.equal(state.viewport.height, CTX.viewport.height);
  assert.equal(state.viewport.dpr, 1);
  assert.equal(state.context.rootFontSize, CTX.rootFontSize);

  // Two-node tree: root + clipped element carrying the border box.
  assert.equal(state.staged.nodes.length, 24);
  assert.equal(state.staged.children.length, 1);
  assert.equal(state.staged.children[0], 1);
  assert.equal(state.staged.nodes[12 + 4], 1, 'clipped node style row');
  closeTo(f32Of(state.staged.nodes[12 + 8]), BOX.x, 'node rect x');
  closeTo(f32Of(state.staged.nodes[12 + 9]), BOX.y, 'node rect y');
  closeTo(f32Of(state.staged.nodes[12 + 10]), BOX.w, 'node rect w');
  closeTo(f32Of(state.staged.nodes[12 + 11]), BOX.h, 'node rect h');

  // Clipped style row: font size scalar (words 75/76), clipShapes ref
  // (word 111) and opaque background (words 89..92).
  const styleRow = state.staged.styles.subarray(128, 256);
  assert.equal(styleRow[1], 2, 'display block');
  assert.equal(styleRow[75], 1, 'font-size kind value');
  closeTo(f32Of(styleRow[76]), CTX.fontSize, 'font-size value');
  assert.equal(styleRow[111], 1, 'clipShapes ref 1-based row 0');
  closeTo(f32Of(styleRow[89]), 1, 'bg r');
  closeTo(f32Of(styleRow[92]), 1, 'bg a');

  // Staged refbox rows: node 0 none, node 1 border-box with the box.
  assert.equal(state.staged.refboxRows.length, 32);
  assert.equal(state.staged.refboxRows[0], CLIP_PATH_KERNEL_REFBOX_KIND.NONE);
  assert.equal(state.staged.refboxRows[16], CLIP_PATH_KERNEL_REFBOX_KIND.BORDER_BOX);
  closeTo(f32Of(state.staged.refboxRows[16 + 1]), BOX.x, 'refbox x');
  closeTo(f32Of(state.staged.refboxRows[16 + 2]), BOX.y, 'refbox y');
  closeTo(f32Of(state.staged.refboxRows[16 + 3]), BOX.w, 'refbox w');
  closeTo(f32Of(state.staged.refboxRows[16 + 4]), BOX.h, 'refbox h');

  // The staged UST1 side-table stream decodes through the canonical codec.
  const doc = decodeUst1(wordsToBytes(state.staged.sideTables));
  assert.equal(doc.tables.clipShapes.length, 1);
  const row = doc.tables.clipShapes[0];
  assert.equal(row.kind, 2, 'UST1 inset clip kind');
  closeTo(row.insetTop.value, 10, 'insetTop');
  closeTo(row.insetRight.value, 20, 'insetRight');
  closeTo(row.insetBottom.value, 30, 'insetBottom');
  closeTo(row.insetLeft.value, 40, 'insetLeft');
  closeTo(row.refBoxX, BOX.x, 'UST1 refBoxX');
  closeTo(row.refBoxW, BOX.w, 'UST1 refBoxW');
});

test('M400 routing: padding-box / content-box stage the matching refbox kind and insets', () => {
  for (const [decl, kind, expectedEffective] of [
    ['padding-box inset(0)', CLIP_PATH_KERNEL_REFBOX_KIND.PADDING_BOX, { x: 15, y: 25, w: 90, h: 40 }],
    ['content-box inset(0)', CLIP_PATH_KERNEL_REFBOX_KIND.CONTENT_BOX, { x: 18, y: 28, w: 84, h: 34 }],
  ]) {
    const { exports, state } = createMockKernel({
      clipTable: insetTable({ x: 0, y: 0, w: 10, h: 10 }),
    });
    configureClipPathKernel(exports);
    const context = { ...CTX, referenceInsets: INSETS };
    const probe = { ...context };
    const shape = resolveClipPathForBox(parseBasicClipPath(decl), BOX, probe);
    assert.ok(shape, `${decl}: kernel shape`);
    assert.equal(state.staged.refboxRows[16], kind, `${decl}: refbox kind`);
    for (let i = 0; i < 4; i += 1) {
      closeTo(f32Of(state.staged.refboxRows[16 + 5 + i]), 5, `${decl}: border inset ${i}`);
    }
    if (kind === CLIP_PATH_KERNEL_REFBOX_KIND.CONTENT_BOX) {
      for (let i = 0; i < 4; i += 1) {
        closeTo(f32Of(state.staged.refboxRows[16 + 9 + i]), 3, `${decl}: padding inset ${i}`);
      }
    }
    assert.deepEqual(probe.refBoxUsed, expectedEffective, `${decl}: refBoxUsed probe`);
    clearClipPathKernel();
  }
});

test('M400 routing: ctx.referenceBox overrides the refbox row border box', () => {
  const { exports, state } = createMockKernel({
    clipTable: insetTable({ x: 0, y: 0, w: 5, h: 5 }),
  });
  configureClipPathKernel(exports);
  const explicit = { x: 20, y: 30, w: 40, h: 20 };
  resolveClipPathForBox(parseBasicClipPath('padding-box inset(0)'), BOX, {
    ...CTX,
    referenceBox: explicit,
    referenceInsets: INSETS,
  });
  assert.equal(state.staged.refboxRows[16], CLIP_PATH_KERNEL_REFBOX_KIND.BORDER_BOX);
  closeTo(f32Of(state.staged.refboxRows[16 + 1]), explicit.x, 'explicit refbox x');
  closeTo(f32Of(state.staged.refboxRows[16 + 3]), explicit.w, 'explicit refbox w');
});

test('M400 routing: attachResolvedClipPath reports the kernel ref box as clipBox', () => {
  const { exports } = createMockKernel({
    clipTable: insetTable({ x: 15, y: 25, w: 90, h: 40 }),
  });
  configureClipPathKernel(exports);
  const extras = { clipPath: parseBasicClipPath('padding-box inset(0)') };
  const attached = attachResolvedClipPath(extras, BOX, { ...CTX, referenceInsets: INSETS });
  assert.deepEqual(attached.clipBox, { x: 15, y: 25, w: 90, h: 40 });
  assert.equal(attached.resolvedClipPath.type, 'inset');
});

// ---------------------------------------------------------------------------
// 4. Kernel fail-closed faults and uncovered-record routing
// ---------------------------------------------------------------------------

test('M400/M550 fail-closed: protocol error / empty table / malformed table throw ClipPathKernelError', () => {
  const decl = 'inset(10px 20px 30px 40px)';
  const record = parseBasicClipPath(decl);
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });
  assert.ok(jsShape && jsShape.type === 'inset', 'JS oracle would resolve this shape if it were consulted');

  const unknownKindTable = { width: 4, height: 1, data: new Float32Array(16) };
  unknownKindTable.data[0] = 9;

  for (const [label, options, expectedReason] of [
    ['protocol-error', { buildStatus: 2 }, 'build-status-2'],
    ['unsupported-feature', { buildStatus: 3 }, 'build-status-3'],
    ['empty-table', { clipTable: null }, 'malformed-clip-table:empty-clip-table'],
    ['two-rows', { clipTable: { width: 4, height: 2, data: new Float32Array(32) } }, 'malformed-clip-table:bad-clip-table-dims:4x2:32'],
    ['non-finite-rect', { clipTable: insetTable({ x: NaN, y: 2, w: 3, h: 4 }) }, 'malformed-clip-table:non-finite-rect'],
    ['unknown-row-kind', { clipTable: unknownKindTable }, 'malformed-clip-table:unknown-row-kind'],
  ]) {
    clearClipPathKernel();
    const { exports, state } = createMockKernel(options);
    const adapter = createClipPathKernelAdapter(exports);

    const buildsBefore = state.buildCalls;
    assertKernelFault(() => adapter.resolveClipPath(record, BOX, { ...CTX }), `${label} direct adapter`, expectedReason);
    assert.equal(state.buildCalls, buildsBefore + 1, `${label}: direct adapter attempted kernel build`);

    configureClipPathKernel(exports);
    assertKernelFault(() => resolveClipPathForBox(record, BOX, { ...CTX }), `${label} resolveClipPathForBox`, expectedReason);
    assertKernelFault(() => resolveClipPathString(decl, BOX, { ...CTX }), `${label} resolveClipPathString`, expectedReason);
    const extras = { clipPath: record };
    assertKernelFault(() => attachResolvedClipPath(extras, BOX, { ...CTX }), `${label} attachResolvedClipPath`, expectedReason);
    assert.equal(extras.resolvedClipPath, undefined, `${label}: kernel fault never stamps JS geometry onto extras`);

    assert.equal(state.buildCalls, buildsBefore + 4, `${label}: all four entry points ran the kernel and failed closed`);
    assert.equal(state.sessionFreeCalls, state.sessionNewCalls, `${label}: kernel sessions released on fault`);
    clearClipPathKernel();
  }

  // Documented fail-closed `null`: the kernel's explicit `clip-shape-invalid`
  // input-domain rejection returns `null` (never JS geometry and never throws).
  clearClipPathKernel();
  const rejected = createMockKernel({ buildStatus: 2 });
  const messageBytes = new TextEncoder().encode('clip-shape-invalid');
  const messagePtr = 65536;
  new Uint8Array(rejected.exports.memory.buffer, messagePtr, messageBytes.length).set(messageBytes);
  rejected.exports.air_render_protocol_error_ptr = () => messagePtr;
  rejected.exports.air_render_protocol_error_len = () => messageBytes.length;
  configureClipPathKernel(rejected.exports);
  assert.equal(resolveClipPathForBox(record, BOX, { ...CTX }), null, 'input-rejected maps to fail-closed null');
  assert.equal(rejected.state.buildCalls, 1, 'input-rejected consulted the kernel once');
});

test('M400/M550 routing: empty clip sentinel reconstructs degenerate geometry without JS oracle', () => {
  const decl = 'circle(20px at 30px 20px)';
  const record = parseBasicClipPath(decl);
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });
  assert.equal(jsShape.radius, 20, 'JS oracle would return radius 20 for this declaration');

  const { exports, state } = createMockKernel({
    clipTable: circleTable({ x: -1e9, y: -1e9 }, 0),
  });
  configureClipPathKernel(exports);
  const shape = resolveClipPathForBox(record, BOX, { ...CTX });
  assert.equal(state.buildCalls, 1, 'kernel was consulted for the sentinel');
  assert.deepEqual(shape, { type: 'circle', center: { x: 40, y: 40 }, radius: 0 });
  assert.notDeepEqual(shape, jsShape, 'sentinel geometry is kernel-derived, not the JS oracle result');
});

test('M400/M550 fail-closed: throwing kernel exports throw ClipPathKernelError without JS fallback', () => {
  const decl = 'inset(10px)';
  const record = parseBasicClipPath(decl);
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });
  assert.ok(jsShape && jsShape.type === 'inset', 'JS oracle would resolve this shape if it were consulted');

  for (const [label, options, buildReached] of [
    ['throwing build export', { failOn: 'build' }, true],
    ['throwing refbox export', { failOn: 'set_clip_refbox' }, false],
  ]) {
    clearClipPathKernel();
    const { exports, state } = createMockKernel(options);
    const adapter = createClipPathKernelAdapter(exports);
    assertKernelFault(() => adapter.resolveClipPath(record, BOX, { ...CTX }), `${label} direct adapter`, 'kernel-export-threw');

    configureClipPathKernel(exports);
    assertKernelFault(() => resolveClipPathForBox(record, BOX, { ...CTX }), `${label} resolveClipPathForBox`, 'kernel-export-threw');
    assertKernelFault(() => resolveClipPathString(decl, BOX, { ...CTX }), `${label} resolveClipPathString`, 'kernel-export-threw');
    const extras = { clipPath: record, marker: 1 };
    assertKernelFault(() => attachResolvedClipPath(extras, BOX, { ...CTX }), `${label} attachResolvedClipPath`, 'kernel-export-threw');
    assert.deepEqual(extras, { clipPath: record, marker: 1 }, `${label}: extras returned unchanged only on success, never after throw`);

    assert.equal(state.buildCalls, buildReached ? 4 : 0, `${label}: kernel build attempt count`);
    assert.equal(state.sessionFreeCalls, state.sessionNewCalls, `${label}: sessions released after throwing exports`);
    clearClipPathKernel();
  }

  // A plain Error from a prebuilt adapter is normalized to a typed
  // ClipPathKernelError and still never delegates to JS oracle geometry.
  let prebuiltCalls = 0;
  configureClipPathKernel({
    kernelFirst: true,
    resolveClipPath() {
      prebuiltCalls += 1;
      throw new Error('prebuilt adapter boom');
    },
  });
  assertKernelFault(() => resolveClipPathForBox(record, BOX, { ...CTX }), 'prebuilt throwing adapter', 'kernel-threw');
  assertKernelFault(() => attachResolvedClipPath({ clipPath: record }, BOX, { ...CTX }), 'prebuilt throwing adapter attach', 'kernel-threw');
  assert.equal(prebuiltCalls, 2);
});

test('M400/M550 routing: kernel-uncovered records resolve without calling the kernel', () => {
  const { exports, state } = createMockKernel({
    clipTable: insetTable({ x: 0, y: 0, w: 5, h: 5 }),
  });
  configureClipPathKernel(exports);

  const cases = [
    ['fill-box inset(0)', 'fill-box inset(0)', { ...CTX, referenceInsets: INSETS }],
    ['stroke-box inset(0)', 'stroke-box inset(0)', { ...CTX, referenceInsets: INSETS }],
    ['padding-box without insets', 'padding-box inset(0)', { ...CTX }],
    ['ellipse corner keywords', 'ellipse(closest-corner farthest-corner at 50% 50%)', { ...CTX }],
  ];
  for (const [label, decl, context] of cases) {
    clearClipPathKernel();
    const jsShape = resolveClipPathForBox(parseBasicClipPath(decl, context), BOX, { ...context });
    configureClipPathKernel(exports);
    const before = state.buildCalls;
    const shape = resolveClipPathForBox(parseBasicClipPath(decl, context), BOX, { ...context });
    assert.equal(state.buildCalls, before, `${label}: kernel must not be called`);
    assert.deepEqual(shape, jsShape, `${label}: JS result`);
  }

  // inherit records never encode a kernel clip row of their own: a concrete
  // parentResolvedClipPath passes through cloned with no kernel call, and a
  // symbolic parentClipPath re-resolves against the child box.
  const resolvedParent = { type: 'polygon', fillRule: 'nonzero', points: [{ x: 10, y: 20 }, { x: 110, y: 20 }, { x: 10, y: 70 }] };
  const inheritResolvedCtx = { ...CTX, parentResolvedClipPath: resolvedParent };
  clearClipPathKernel();
  const jsResolved = resolveClipPathForBox({ type: 'inherit' }, BOX, { ...inheritResolvedCtx });
  configureClipPathKernel(exports);
  const beforeResolved = state.buildCalls;
  const kernelResolved = resolveClipPathForBox({ type: 'inherit' }, BOX, { ...inheritResolvedCtx });
  assert.equal(state.buildCalls, beforeResolved, 'resolved inherit must not reach the kernel');
  assert.deepEqual(kernelResolved, jsResolved);

  const parent = parseBasicClipPath('polygon(0 0, 100% 0, 0 100%)');
  const inheritCtx = { ...CTX, parentClipPath: parent };
  configureClipPathKernel(exports);
  const beforeParent = state.buildCalls;
  const kernelInherited = resolveClipPathForBox({ type: 'inherit' }, BOX, { ...inheritCtx });
  // The inherit record itself is never encoded; only the symbolic parent is
  // re-resolved (one build) and the mock's staged result comes back.
  assert.equal(state.buildCalls, beforeParent + 1, 'only the symbolic parent reaches the kernel');
  assert.deepEqual(kernelInherited, {
    type: 'inset',
    rect: { x: 0, y: 0, w: 5, h: 5 },
    round: null,
  });
});

test('M400/ADR-037 adapter: invalid records return null per contract; revoked proxies throw typed errors', () => {
  const { exports } = createMockKernel({ clipTable: insetTable({ x: 0, y: 0, w: 5, h: 5 }) });
  const adapter = createClipPathKernelAdapter(exports);
  clearClipPathKernel();
  const hostile = [
    null, undefined, 42, 'polygon(0 0, 10px 0, 0 10px)', [], {}, { type: 'polygon' },
    { type: 'inset', top: { type: 'length', value: 1, unit: 'bogus' } },
    { type: 'circle', radius: { type: 'length', value: 1, unit: 'calc', expression: 'min(10px, 5%)' } },
  ];
  for (const input of hostile) {
    assert.equal(adapter.resolveClipPath(input, BOX, { ...CTX }), null);
    assert.doesNotThrow(() => resolveClipPathForBox(input, BOX, { ...CTX }));
  }
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.throws(
    () => adapter.resolveClipPath(revoked.proxy, BOX, { ...CTX }),
    (error) => error.code === 'CLIP_PATH_KERNEL_ERROR' && error.cause instanceof TypeError,
  );
  assert.equal(adapter.resolveClipPathString(revoked.proxy, BOX, { ...CTX }), null);
  assert.throws(
    () => resolveClipPathForBox(revoked.proxy, BOX, { ...CTX }),
    (error) => error.code === 'CLIP_PATH_ERROR' && error.cause instanceof TypeError,
  );
});

// ---------------------------------------------------------------------------
// 5. Real abi-v8 kernel parity on the committed unified core wasm
// ---------------------------------------------------------------------------

let realKernelPromise = null;
function realAbiV8Kernel() {
  if (!realKernelPromise) {
    const bytes = readFileSync(CORE_WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    realKernelPromise = {
      bytes,
      module,
      exports: WebAssembly.Module.exports(module),
      wasm: new WebAssembly.Instance(module, {}).exports,
    };
  }
  return realKernelPromise;
}

test('M400 abi-v8 kernel: unified core surface (325 exports / 324 functions / 101 air_render_*, 0 imports, render abi 3) + detection + adapter surface', () => {
  const kernel = realAbiV8Kernel();
  assert.equal(WebAssembly.Module.imports(kernel.module).length, 0, '0 imports');
  assert.equal(kernel.exports.length, 325, '325 total exports');
  const funcNames = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(funcNames.length, 324, '324 function exports');
  assert.equal(funcNames.filter((name) => name.startsWith('air_render_')).length, 101, '101 air_render_* functions');
  assert.equal(kernel.exports.filter((e) => e.kind === 'memory').length, 1, 'one memory export');
  assert.deepEqual(
    kernel.exports.filter((e) => e.kind === 'global').map((e) => e.name),
    [],
    'no linker globals',
  );
  const report = detectClipPathKernelAbiV8(kernel.wasm);
  assert.equal(report.available, true, JSON.stringify(report));
  assert.equal(report.abiV8, true);
  assert.equal(report.abiVersion, CLIP_PATH_KERNEL_ABI_VERSION);
  assert.equal(report.clipRefboxStrideU32, CLIP_PATH_KERNEL_REFBOX_STRIDE_U32);
  assert.deepEqual(report.missing, []);

  const adapter = createClipPathKernelAdapter(kernel.wasm);
  assert.equal(adapter.abiVersion, 3);
  assert.equal(adapter.clipRefboxStrideU32, 16);
  assert.equal(adapter.abiV8, true);
});

test('M400 abi-v8 kernel: resolved shapes match the JS oracle', () => {
  const kernel = realAbiV8Kernel();
  const adapter = createClipPathKernelAdapter(kernel.wasm);
  const cases = [
    ['polygon px', 'polygon(10px 10px, 90px 10px, 50px 40px)', CTX, true],
    ['polygon evenodd', 'polygon(evenodd, 10px 10px, 90px 10px, 50px 40px)', CTX, true],
    ['polygon pct', 'polygon(0% 0%, 100% 0%, 50% 100%)', CTX, true],
    ['polygon em/rem/vw/vh/ch', 'polygon(2em 1rem, 10vw 10vh, 2ch 5px)', CTX, true],
    ['inset', 'inset(10px 20px 30px 40px)', CTX, true],
    ['inset negative', 'inset(-5px 10px -5px 10px)', CTX, true],
    ['inset round single', 'inset(5px round 10px 20px)', CTX, true],
    ['inset round slash', 'inset(5px round 10px / 20px)', CTX, true],
    ['inset round pct', 'inset(0 round 10%)', CTX, true],
    ['inset calc', 'inset(calc(10% + 5px))', CTX, true],
    ['rect', 'rect(10px 80px 40px 20px)', CTX, true],
    ['rect auto', 'rect(auto 80px auto 20px)', CTX, true],
    ['xywh', 'xywh(20px 10px 50px 30px)', CTX, true],
    ['circle length', 'circle(20px at 30px 20px)', CTX, true],
    ['circle keyword', 'circle(closest-side at 30px 20px)', CTX, true],
    ['circle corner keyword', 'circle(farthest-corner at 30px 20px)', CTX, true],
    ['circle pct', 'circle(20% at 50% 50%)', CTX, true],
    ['ellipse lengths', 'ellipse(20px 10px at 30px 20px)', CTX, true],
    ['ellipse side keywords', 'ellipse(closest-side farthest-side at 30px 20px)', CTX, true],
    ['ellipse pct', 'ellipse(20% 30% at 50% 50%)', CTX, true],
    ['em units in circle', 'circle(3em at 1em 50%)', CTX, true],
    ['padding-box', 'padding-box inset(0)', { ...CTX, referenceInsets: INSETS }, true],
    ['content-box', 'content-box inset(0)', { ...CTX, referenceInsets: INSETS }, true],
    ['explicit referenceBox', 'inset(0)', { ...CTX, referenceBox: { x: 20, y: 30, w: 40, h: 20 } }, true],
    ['var() substitution', 'polygon(0 0, calc(100% - var(--cut)) 0, 100% 100%, 0 100%)', { ...CTX, vars: { '--cut': '12px' } }, true],
    // Kernel-uncovered / input-domain-unsupported records must not reach the
    // kernel adapter and resolve via the JS oracle path, asserted equal below.
    ['fill-box declined', 'fill-box inset(0)', { ...CTX, referenceInsets: INSETS }, false],
    ['ellipse corner keyword declined', 'ellipse(closest-corner farthest-corner at 50% 50%)', CTX, false],
    ['padding-box without insets declined', 'padding-box inset(0)', CTX, false],
  ];

  for (const [label, decl, context, expectRouted] of cases) {
    const record = parseBasicClipPath(decl, context);
    assert.ok(record, `${label}: declaration must parse`);
    clearClipPathKernel();
    const jsShape = resolveClipPathForBox(record, BOX, { ...context });
    configureClipPathKernel(kernel.wasm);
    const kernelShape = adapter.resolveClipPath(record, BOX, { ...context });
    const viaBox = resolveClipPathForBox(record, BOX, { ...context });
    assert.equal(kernelShape !== null, expectRouted, `${label}: kernel routing decision`);
    if (jsShape === null) {
      assert.equal(viaBox, null, `${label}: both fail closed`);
      assert.equal(kernelShape, null, `${label}: kernel declines`);
    } else {
      assertShapeClose(viaBox, jsShape, label);
      if (expectRouted) {
        assertShapeClose(kernelShape, jsShape, `${label} (direct adapter)`);
      }
    }
  }
});

test('M400 abi-v8 kernel: resolveClipPathString + attachResolvedClipPath parity', () => {
  const kernel = realAbiV8Kernel();
  const decl = 'polygon(2em 1rem, 10vw 10vh, 2ch 5px)';
  clearClipPathKernel();
  const jsString = resolveClipPathString(decl, BOX, { ...CTX });
  configureClipPathKernel(kernel.wasm);
  const kernelString = resolveClipPathString(decl, BOX, { ...CTX });
  assertShapeClose(kernelString, jsString, 'resolveClipPathString');

  const extras = { clipPath: parseBasicClipPath('padding-box inset(0)') };
  const context = { ...CTX, referenceInsets: INSETS };
  clearClipPathKernel();
  const jsAttached = attachResolvedClipPath(extras, BOX, { ...context });
  configureClipPathKernel(kernel.wasm);
  const kernelAttached = attachResolvedClipPath(extras, BOX, { ...context });
  assert.deepEqual(kernelAttached.clipBox, jsAttached.clipBox);
  assertShapeClose(kernelAttached.resolvedClipPath, jsAttached.resolvedClipPath, 'attachResolvedClipPath');
  // Symbolic metadata stays verbatim.
  assert.equal(kernelAttached.clipPath, extras.clipPath);
});

test('M400 abi-v8 kernel: fail-closed parity (circle outside box, zero radius)', () => {
  const kernel = realAbiV8Kernel();
  for (const decl of ['circle(closest-side at 200px 20px)', 'circle(0px at 30px 20px)']) {
    const record = parseBasicClipPath(decl);
    clearClipPathKernel();
    const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });
    configureClipPathKernel(kernel.wasm);
    const viaBox = resolveClipPathForBox(record, BOX, { ...CTX });
    if (jsShape === null) {
      assert.equal(viaBox, null, `${decl}: both fail closed`);
    } else {
      assertShapeClose(viaBox, jsShape, decl);
    }
  }
});
