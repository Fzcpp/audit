// KT06 (M59): kernel-only verification of the layout kernel's block box model
// (margin / padding / border / box-sizing: content-box vs border-box) on the
// committed unified core `crates/audit-core/dist/audit_core.wasm` present in
// this worktree.
//
// The suite exercises ONLY the Rust kernel paths:
//   - `createRustLayout({ layoutCore })` / `createLayoutEngine` /
//     `createWasmLayoutAdapter` (src/air-layout/*) over the dist core's
//     `air_layout_*` namespace;
//   - direct `air_layout_*` wasm export calls with manual ptr/len memory writes
//     and freshly rebuilt typed views after every call that may grow memory;
//   - the public style-kernel resolver facade (`createStyleKernelResolver`,
//     unified-core adapter mode) feeding layout via `getStyleRecordV2` /
//     `getStyleRecordV2SideTables`;
//   - the fail-closed value/inline core adapters (`createValueCoreAdapter`,
//     `createInlineCoreAdapter`) with `set*Provider` bindings restored in
//     `try/finally` / `afterEach`.
//
// No retired legacy JS value/resolver oracle or StyleResolver is imported
// anywhere here; every source module imports only its allowlisted modules.
//
// Known kernel quirk (filed as a finding, NOT asserted as green): an
// inline-block with a non-zero `margin-bottom` and no in-flow text baseline has
// its bottom margin counted twice in the line-box height (root 40px inline-block
// + margin-bottom:10 yields a 60px parent instead of 50). The assertions below
// therefore cover the verified-correct margins around inline-block boxes
// (margin-top / horizontal margins / margin-bottom:0) and block-level margins.
//
// Expected numbers are literal values derived from CSS 2.1 box-model semantics
// (§8.3 margin, §8.4 padding, §8.5.3 border, §10.3.3 block width, §10.8.1
// inline-block baseline) with tight f32 tolerances (1e-4).

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RustLayoutError,
  createRustLayout,
} from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine, createWasmLayoutAdapter } from '../../src/air-layout/engine.mjs';
import { createLayoutEngine as createEngineAlias } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2, STYLE_V2_WORD, STYLE_V2_ENUM, STYLE_V2_UNIT } from '../../src/air-contracts/style-record-v2.mjs';
import { loadCoreWasm, CoreLoaderError, CORE_LOADER_ERROR } from '../../src/air-kernel-core/core-loader.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));
const CORE = loadCoreWasm({ wasmBytes: CORE_BYTES, abi: 5 });
const VIEWPORT = Object.freeze({ width: 800, height: 600 });
const EPS = 1e-4;

const PRIOR_VALUE_PROVIDER = getValueCoreAdapterProvider();
const PRIOR_INLINE_PROVIDER = getInlineCoreAdapterProvider();

afterEach(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_PROVIDER);
  setInlineCoreAdapterProvider(PRIOR_INLINE_PROVIDER);
});

function close(actual, expected, label, eps = EPS) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} ± ${eps}, got ${actual}`,
  );
}

function makeNode(fields, children = [], tag = 'DIV') {
  return {
    nodeType: 1,
    tagName: tag,
    childNodes: children,
    styleRecordV2: encodeStyleRecordV2(fields),
  };
}

function boxesOf(result) {
  return [...result.nodes.values()].map((box) => ({
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    contentX: box.contentX,
    contentY: box.contentY,
    contentW: box.contentW,
    contentH: box.contentH,
  }));
}

function layoutWithCore(root, options = {}) {
  const engine = createRustLayout({ layoutCore: { exports: CORE.exports, memory: CORE.memory } });
  try {
    return engine.layoutTree(root, { viewport: VIEWPORT, ...options });
  } finally {
    engine.dispose();
  }
}

function expectBox(actual, expected, label, eps = EPS) {
  for (const key of ['x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH']) {
    close(actual[key], expected[key], `${label}.${key}`, eps);
  }
}

function withProvider(setter, getter, provider, fn) {
  const previous = getter();
  setter(provider);
  try {
    return fn();
  } finally {
    setter(previous);
  }
}

function wrapExports(overrides = {}) {
  const out = { memory: CORE.memory };
  for (const key of Object.keys(CORE.exports)) {
    if (key === 'memory') continue;
    out[key] = CORE.exports[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Direct wasm ABI v2 helper: stage a flat tree + StyleRecord v2 table by hand
// (no JS adapter in the loop), write the input arena with a fresh DataView
// after every capacity call, and return the raw output rows.
// ---------------------------------------------------------------------------

const LAYOUT_ROW_COUNT = 10;
const HEADER_BYTES = 48;
const STYLE_BYTES = 512;
const STYLE_WORDS = 128;
const OUT_RECT_BORDER = 8;
const OUT_RECT_CONTENT = 24;
const OUT_EXTERNAL_NODE_ID = 132;

function directLayout(styles, parents, viewport = VIEWPORT, mutate = null) {
  const api = CORE.exports;
  const n = styles.length;
  const stride = api.air_layout_output_stride() >>> 0;
  const total = HEADER_BYTES + n * 4 * LAYOUT_ROW_COUNT + n * STYLE_BYTES + 64;
  const base = api.air_layout_input_ensure_capacity(total) >>> 0;
  assert.ok(base > 0, 'air_layout_input_ensure_capacity returned a non-zero slot base');

  let dv = new DataView(api.memory.buffer);
  dv.setUint32(base + 0, 2, true);
  dv.setUint32(base + 4, 1, true);
  dv.setFloat32(base + 8, viewport.width, true);
  dv.setFloat32(base + 12, viewport.height, true);
  dv.setFloat32(base + 16, 16, true);
  dv.setUint32(base + 20, n, true);
  dv.setUint32(base + 24, n, true);
  dv.setUint32(base + 28, 0, true);
  dv.setUint32(base + 32, 0xffffffff, true);
  dv.setFloat32(base + 36, 0, true);
  dv.setFloat32(base + 40, 0, true);
  dv.setFloat32(base + 44, 1, true);

  let cursor = HEADER_BYTES;
  const parentOff = cursor; cursor += n * 4;
  const styleIdOff = cursor; cursor += n * 4;
  const flagsOff = cursor; cursor += n * 4;
  const textRunOff = cursor; cursor += n * 4;
  const intWOff = cursor; cursor += n * 4;
  const intHOff = cursor; cursor += n * 4;
  const colSpanOff = cursor; cursor += n * 2;
  const rowSpanOff = cursor; cursor += n * 2;
  const extOff = cursor; cursor += n * 4;
  const styleTableOff = cursor; cursor += n * STYLE_BYTES;
  const dirtyOff = cursor;

  for (let i = 0; i < n; i += 1) {
    dv.setInt32(base + parentOff + i * 4, parents[i], true);
    dv.setUint32(base + styleIdOff + i * 4, i, true);
    dv.setUint32(base + flagsOff + i * 4, 0, true);
    dv.setUint32(base + textRunOff + i * 4, 0xffffffff, true);
    dv.setFloat32(base + intWOff + i * 4, 0, true);
    dv.setFloat32(base + intHOff + i * 4, 0, true);
    dv.setUint16(base + colSpanOff + i * 2, 1, true);
    dv.setUint16(base + rowSpanOff + i * 2, 1, true);
    dv.setUint32(base + extOff + i * 4, i, true);
    dv.setUint32(base + dirtyOff + i * 4, i, true);
    for (let w = 0; w < STYLE_WORDS; w += 1) {
      dv.setUint32(base + styleTableOff + i * STYLE_BYTES + w * 4, styles[i][w] >>> 0, true);
    }
  }
  if (mutate) {
    mutate(new DataView(api.memory.buffer), base, { parentOff, styleTableOff, dirtyOff });
  }

  const handle = api.air_layout_session_new() >>> 0;
  assert.ok(handle > 0, 'air_layout_session_new returned a live handle');
  try {
    const setStatus = api.air_layout_set_tree(
      handle,
      base,
      base + parentOff,
      base + styleIdOff,
      base + flagsOff,
      base + textRunOff,
      base + intWOff,
      base + intHOff,
      base + colSpanOff,
      base + rowSpanOff,
      base + extOff,
      base + styleTableOff,
    ) >>> 0;
    if (setStatus !== 0) return { setStatus, relayoutStatus: -1, rows: [], stride };
    const relayoutStatus = api.air_layout_relayout(handle, base, base + dirtyOff, n) >>> 0;
    if (relayoutStatus !== 0) return { setStatus, relayoutStatus, rows: [], stride };

    // Rebuild the view after the kernel calls that may have grown memory.
    dv = new DataView(api.memory.buffer);
    const outCount = api.air_layout_output_count(handle) >>> 0;
    const outPtr = api.air_layout_output_ptr(handle) >>> 0;
    const outStride = api.air_layout_output_stride() >>> 0;
    const rows = [];
    for (let i = 0; i < outCount; i += 1) {
      const p = outPtr + i * outStride;
      rows.push({
        x: dv.getFloat32(p + OUT_RECT_BORDER, true),
        y: dv.getFloat32(p + OUT_RECT_BORDER + 4, true),
        w: dv.getFloat32(p + OUT_RECT_BORDER + 8, true),
        h: dv.getFloat32(p + OUT_RECT_BORDER + 12, true),
        contentX: dv.getFloat32(p + OUT_RECT_CONTENT, true),
        contentY: dv.getFloat32(p + OUT_RECT_CONTENT + 4, true),
        contentW: dv.getFloat32(p + OUT_RECT_CONTENT + 8, true),
        contentH: dv.getFloat32(p + OUT_RECT_CONTENT + 12, true),
        external: dv.getUint32(p + OUT_EXTERNAL_NODE_ID, true),
      });
    }
    return { setStatus, relayoutStatus, rows, stride: outStride };
  } finally {
    api.air_layout_session_free(handle);
  }
}

// ---------------------------------------------------------------------------
// T1: committed dist core surface + concrete box-model geometry
// ---------------------------------------------------------------------------

test('dist core surface: 325 exports (324 fn + 1 memory), ABI 5, caps 0x7ffffffe, M591 extras present', () => {
  const names = Object.keys(CORE.exports);
  assert.equal(names.length, 325, 'dist export table has 325 entries');
  assert.equal(CORE.exports.air_core_abi_version(), 5, 'core ABI is 5');
  assert.equal(CORE.capabilities, 0x7ffffffe, 'core capability mask is 0x7ffffffe');
  assert.ok(names.some((name) => name.startsWith('air_style_extras_')),
    'M591 air_style_extras_* exports are part of this wasm');
  for (const required of [
    'air_layout_session_new',
    'air_layout_session_free',
    'air_layout_set_tree',
    'air_layout_relayout',
    'air_layout_output_ptr',
    'air_layout_output_count',
    'air_layout_output_stride',
    'air_layout_input_ensure_capacity',
    'air_layout_abi_version',
  ]) {
    assert.equal(typeof CORE.exports[required], 'function', `dist exports ${required}`);
  }
  assert.equal(CORE.exports.air_layout_abi_version(), 2, 'layout namespace ABI is 2');
  assert.equal(CORE.exports.air_layout_output_stride(), 136, 'layout output row stride is 136 B');
  // WebAssembly exports are non-writable: fault injection must build a new object.
  const descriptor = Object.getOwnPropertyDescriptor(CORE.exports, 'air_layout_relayout');
  assert.equal(descriptor.writable, false, 'wasm export properties are non-writable');
  assert.equal(descriptor.configurable, false, 'wasm export properties are non-configurable');
});

test('content-box block: width/height exclude padding and border, content origin shifts by border+padding', () => {
  const child = makeNode({
    display: 'block',
    width: 100,
    height: 50,
    paddingTop: 10,
    paddingRight: 10,
    paddingBottom: 10,
    paddingLeft: 10,
    borderTopWidth: 2,
    borderRightWidth: 2,
    borderBottomWidth: 2,
    borderLeftWidth: 2,
  });
  const root = makeNode({ display: 'block', width: 300 }, [child]);
  const result = layoutWithCore(root);
  assert.equal(result.source, 'wasm');
  const rootBox = result.nodes.get(root);
  const childBox = result.nodes.get(child);
  // content-box: 100 + 2*(10 + 2) = 124 wide, 50 + 24 = 74 tall.
  expectBox(childBox, {
    x: 0, y: 0, w: 124, h: 74,
    contentX: 12, contentY: 12, contentW: 100, contentH: 50,
  }, 'content-box child');
  expectBox(rootBox, {
    x: 0, y: 0, w: 300, h: 74,
    contentX: 0, contentY: 0, contentW: 300, contentH: 74,
  }, 'content-box root');
});

test('border-box block: declared width/height are the border box, content shrinks by chrome', () => {
  const child = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    width: 100,
    height: 50,
    paddingTop: 10,
    paddingRight: 10,
    paddingBottom: 10,
    paddingLeft: 10,
    borderTopWidth: 2,
    borderRightWidth: 2,
    borderBottomWidth: 2,
    borderLeftWidth: 2,
  });
  const root = makeNode({ display: 'block', width: 300 }, [child]);
  const result = layoutWithCore(root);
  expectBox(result.nodes.get(child), {
    x: 0, y: 0, w: 100, h: 50,
    contentX: 12, contentY: 12, contentW: 76, contentH: 26,
  }, 'border-box child');
  expectBox(result.nodes.get(root), {
    x: 0, y: 0, w: 300, h: 50,
    contentX: 0, contentY: 0, contentW: 300, contentH: 50,
  }, 'border-box root');
});

test('asymmetric padding/border: content origin uses per-edge border+padding, chrome sums all edges', () => {
  const chrome = {
    paddingTop: 1, paddingRight: 2, paddingBottom: 3, paddingLeft: 4,
    borderTopWidth: 5, borderRightWidth: 6, borderBottomWidth: 7, borderLeftWidth: 8,
  };
  const contentBox = makeNode({ display: 'block', width: 100, height: 50, ...chrome });
  const borderBox = makeNode({ display: 'block', boxSizing: 'border-box', width: 100, height: 50, ...chrome });
  const root = makeNode({ display: 'block', width: 300 }, [contentBox, borderBox]);
  const result = layoutWithCore(root);
  // content-box: w = 100 + (4+2) + (8+6) = 120, h = 50 + (1+3) + (5+7) = 66;
  // content origin = (borderLeft 8 + paddingLeft 4, borderTop 5 + paddingTop 1) = (12, 6).
  expectBox(result.nodes.get(contentBox), {
    x: 0, y: 0, w: 120, h: 66,
    contentX: 12, contentY: 6, contentW: 100, contentH: 50,
  }, 'asymmetric content-box');
  // border-box: 100x50 border box; content = 100 - 20 = 80, 50 - 16 = 34.
  expectBox(result.nodes.get(borderBox), {
    x: 0, y: 66, w: 100, h: 50,
    contentX: 12, contentY: 72, contentW: 80, contentH: 34,
  }, 'asymmetric border-box');
  expectBox(result.nodes.get(root), {
    x: 0, y: 0, w: 300, h: 116,
    contentX: 0, contentY: 0, contentW: 300, contentH: 116,
  }, 'asymmetric root');
});

test('border-box underflow: chrome larger than declared size clamps content to 0 but keeps chrome border box', () => {
  const tiny = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    width: 10,
    height: 10,
    paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
    borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
  });
  const root = makeNode({ display: 'block', width: 300 }, [tiny]);
  const result = layoutWithCore(root);
  // Declared 10x10 is below the 24px chrome on each axis; CSS clamps the content
  // box to 0 and the border box expands to the chrome minimum (24x24).
  expectBox(result.nodes.get(tiny), {
    x: 0, y: 0, w: 24, h: 24,
    contentX: 12, contentY: 12, contentW: 0, contentH: 0,
  }, 'border-box underflow');
  expectBox(result.nodes.get(root), {
    x: 0, y: 0, w: 300, h: 24,
    contentX: 0, contentY: 0, contentW: 300, contentH: 24,
  }, 'border-box underflow root');
});

test('block margin: left/right offset border box, top/bottom place it and stack siblings; margins are outside the border box', () => {
  const child = makeNode({
    display: 'block',
    width: 100,
    height: 50,
    marginTop: 10, marginRight: 20, marginBottom: 30, marginLeft: 40,
  });
  const root = makeNode({ display: 'block', width: 300 }, [child]);
  const result = layoutWithCore(root);
  // Block width:auto fills the containing block, explicit width 100 stays 100;
  // margin-left 40 shifts the border box, margin-top 10 pushes it down.
  expectBox(result.nodes.get(child), {
    x: 40, y: 10, w: 100, h: 50,
    contentX: 40, contentY: 10, contentW: 100, contentH: 50,
  }, 'margin block child');
  // Auto root height = marginTop + border box + marginBottom = 10 + 50 + 30 = 90.
  expectBox(result.nodes.get(root), {
    x: 0, y: 0, w: 300, h: 90,
    contentX: 0, contentY: 0, contentW: 300, contentH: 90,
  }, 'margin block root');
});

test('adjacent sibling margins collapse to max(positive) + min(negative), never sum', () => {
  const a = makeNode({ display: 'block', width: 100, height: 40, marginBottom: 30 });
  const b = makeNode({ display: 'block', width: 100, height: 40, marginTop: 20 });
  const root = makeNode({ display: 'block', width: 300 }, [a, b]);
  const collapsed = layoutWithCore(root);
  // max(30, 20) = 30: b starts at 40 + 30 = 70, root height 110.
  expectBox(collapsed.nodes.get(b), {
    x: 0, y: 70, w: 100, h: 40,
    contentX: 0, contentY: 70, contentW: 100, contentH: 40,
  }, 'positive collapse b');
  expectBox(collapsed.nodes.get(root), {
    x: 0, y: 0, w: 300, h: 110,
    contentX: 0, contentY: 0, contentW: 300, contentH: 110,
  }, 'positive collapse root');

  const negA = makeNode({ display: 'block', width: 100, height: 40, marginBottom: 30 });
  const negB = makeNode({ display: 'block', width: 100, height: 40, marginTop: -50 });
  const negRoot = makeNode({ display: 'block', width: 300 }, [negA, negB]);
  const neg = layoutWithCore(negRoot);
  // collapse(30, -50) = max(30) + min(-50) = -20: b starts at 40 - 20 = 20.
  expectBox(neg.nodes.get(negB), {
    x: 0, y: 20, w: 100, h: 40,
    contentX: 0, contentY: 20, contentW: 100, contentH: 40,
  }, 'negative collapse b');
  expectBox(neg.nodes.get(negRoot), {
    x: 0, y: 0, w: 300, h: 60,
    contentX: 0, contentY: 0, contentW: 300, contentH: 60,
  }, 'negative collapse root');
});

test('percentage padding and margin resolve against the containing block WIDTH (CSS 2.1 §8.3/§8.4)', () => {
  const pad = makeNode({
    display: 'block',
    width: 100,
    height: 40,
    paddingTop: { value: 10, unit: '%' },
    paddingRight: { value: 10, unit: '%' },
    paddingBottom: { value: 10, unit: '%' },
    paddingLeft: { value: 10, unit: '%' },
  });
  const padRoot = makeNode({ display: 'block', width: 500, height: 200 }, [pad]);
  const padResult = layoutWithCore(padRoot);
  // 10% of containing block width 500 = 50 on ALL four sides, including top/bottom.
  expectBox(padResult.nodes.get(pad), {
    x: 0, y: 0, w: 200, h: 140,
    contentX: 50, contentY: 50, contentW: 100, contentH: 40,
  }, 'percentage padding');

  const mar = makeNode({
    display: 'block',
    width: 100,
    height: 40,
    marginTop: { value: 10, unit: '%' },
    marginRight: { value: 10, unit: '%' },
    marginBottom: { value: 10, unit: '%' },
    marginLeft: { value: 10, unit: '%' },
  });
  const marRoot = makeNode({ display: 'block', width: 500 }, [mar]);
  const marResult = layoutWithCore(marRoot);
  // 10% of 500 = 50 on every side: border box at (50, 50); auto root height = 50 + 40 + 50 = 140.
  expectBox(marResult.nodes.get(mar), {
    x: 50, y: 50, w: 100, h: 40,
    contentX: 50, contentY: 50, contentW: 100, contentH: 40,
  }, 'percentage margin');
  expectBox(marResult.nodes.get(marRoot), {
    x: 0, y: 0, w: 500, h: 140,
    contentX: 0, contentY: 0, contentW: 500, contentH: 140,
  }, 'percentage margin root');
});

test('auto horizontal margins center a fixed-width block; auto vertical margins stay 0 in block flow', () => {
  const centered = makeNode({ display: 'block', width: 100, height: 20, marginLeft: 'auto', marginRight: 'auto' });
  const leftOnly = makeNode({ display: 'block', width: 100, height: 20, marginLeft: 'auto', marginRight: 20 });
  const rightOnly = makeNode({ display: 'block', width: 100, height: 20, marginLeft: 20, marginRight: 'auto' });
  const root = makeNode({ display: 'block', width: 500 }, [centered, leftOnly, rightOnly]);
  const result = layoutWithCore(root);
  // (500 - 100) / 2 = 200; one auto margin absorbs the whole 500 - 100 - 20 = 380.
  expectBox(result.nodes.get(centered), {
    x: 200, y: 0, w: 100, h: 20,
    contentX: 200, contentY: 0, contentW: 100, contentH: 20,
  }, 'auto margins centered');
  expectBox(result.nodes.get(leftOnly), {
    x: 380, y: 20, w: 100, h: 20,
    contentX: 380, contentY: 20, contentW: 100, contentH: 20,
  }, 'auto margin left only');
  expectBox(result.nodes.get(rightOnly), {
    x: 20, y: 40, w: 100, h: 20,
    contentX: 20, contentY: 40, contentW: 100, contentH: 20,
  }, 'auto margin right only');

  const vAuto = makeNode({ display: 'block', width: 100, height: 20, marginTop: 'auto', marginBottom: 'auto' });
  const vRoot = makeNode({ display: 'block', width: 300, height: 100 }, [vAuto]);
  const vResult = layoutWithCore(vRoot);
  // CSS 2.1 §10.6.3: auto vertical margins on a static block resolve to 0.
  expectBox(vResult.nodes.get(vAuto), {
    x: 0, y: 0, w: 100, h: 20,
    contentX: 0, contentY: 0, contentW: 100, contentH: 20,
  }, 'vertical auto margins resolve to 0');
});

test('auto-width block fills containing block; content-box chrome expands border box, border-box chrome stays inside', () => {
  const contentBox = makeNode({
    display: 'block',
    height: 20,
    paddingTop: 5, paddingRight: 7, paddingBottom: 5, paddingLeft: 9,
    borderTopWidth: 1, borderRightWidth: 2, borderBottomWidth: 3, borderLeftWidth: 4,
  });
  const borderBox = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    height: 20,
    paddingTop: 5, paddingRight: 7, paddingBottom: 5, paddingLeft: 9,
    borderTopWidth: 1, borderRightWidth: 2, borderBottomWidth: 3, borderLeftWidth: 4,
  });
  const root = makeNode({ display: 'block', width: 300 }, [contentBox, borderBox]);
  const result = layoutWithCore(root);
  // content-box auto width: border box fills 300; content width = 300 - (9+7) - (4+2) = 278.
  // height auto: content height 20 + (5+5) + (1+3) = 34.
  expectBox(result.nodes.get(contentBox), {
    x: 0, y: 0, w: 300, h: 34,
    contentX: 13, contentY: 6, contentW: 278, contentH: 20,
  }, 'content-box auto width');
  // border-box auto width: border box stays 300; content height = 20 - (5+5) - (1+3) = 6.
  expectBox(result.nodes.get(borderBox), {
    x: 0, y: 34, w: 300, h: 20,
    contentX: 13, contentY: 40, contentW: 278, contentH: 6,
  }, 'border-box auto width');
});

test('border-box min-width/max-width and percentage width/height resolve in border-box units', () => {
  const maxed = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    width: 500,
    maxWidth: 120,
    height: 60,
    paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
    borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
  });
  const mined = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    width: 50,
    minWidth: 120,
    height: 60,
    paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
    borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
  });
  const root = makeNode({ display: 'block', width: 300 }, [maxed, mined]);
  const result = layoutWithCore(root);
  // max-width 120 clamps the border box to 120; content = 120 - 24 = 96.
  expectBox(result.nodes.get(maxed), {
    x: 0, y: 0, w: 120, h: 60,
    contentX: 12, contentY: 12, contentW: 96, contentH: 36,
  }, 'border-box max-width');
  // min-width 120 raises the border box to 120.
  expectBox(result.nodes.get(mined), {
    x: 0, y: 60, w: 120, h: 60,
    contentX: 12, contentY: 72, contentW: 96, contentH: 36,
  }, 'border-box min-width');

  const pctW = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    width: { value: 50, unit: '%' },
    height: 40,
    paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
    borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
  });
  const pctWRoot = makeNode({ display: 'block', width: 300 }, [pctW]);
  const pctWResult = layoutWithCore(pctWRoot);
  // 50% of containing block width 300 = 150 border box; content = 150 - 24 = 126, 40 - 24 = 16.
  expectBox(pctWResult.nodes.get(pctW), {
    x: 0, y: 0, w: 150, h: 40,
    contentX: 12, contentY: 12, contentW: 126, contentH: 16,
  }, 'border-box percentage width');

  const pctH = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    width: 100,
    height: { value: 50, unit: '%' },
    paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
    borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
  });
  const pctHRoot = makeNode({ display: 'block', width: 300, height: 200 }, [pctH]);
  const pctHResult = layoutWithCore(pctHRoot);
  // 50% of definite containing block height 200 = 100 border box; content = 100 - 24 = 76.
  expectBox(pctHResult.nodes.get(pctH), {
    x: 0, y: 0, w: 100, h: 100,
    contentX: 12, contentY: 12, contentW: 76, contentH: 76,
  }, 'border-box percentage height');
});

test('nested containing block: percentage child resolves against the parent content box, not the border box', () => {
  const leaf = makeNode({ display: 'block', width: { value: 100, unit: '%' }, height: 10 });
  const mid = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    width: 150,
    height: 60,
    paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
    borderTopWidth: 5, borderRightWidth: 5, borderBottomWidth: 5, borderLeftWidth: 5,
  }, [leaf]);
  const root = makeNode({ display: 'block', width: 300 }, [mid]);
  const result = layoutWithCore(root);
  // mid border box 150x60, content box 150 - 2*(10+5) = 120 wide, 60 - 30 = 30 tall at (15, 15).
  expectBox(result.nodes.get(mid), {
    x: 0, y: 0, w: 150, h: 60,
    contentX: 15, contentY: 15, contentW: 120, contentH: 30,
  }, 'nested mid');
  // leaf width 100% of 120 = 120, positioned at the content origin (15, 15).
  expectBox(result.nodes.get(leaf), {
    x: 15, y: 15, w: 120, h: 10,
    contentX: 15, contentY: 15, contentW: 120, contentH: 10,
  }, 'nested leaf');
});

test('inline-block margins verified: horizontal margins and margin-top place the box; border-box content shrinks', () => {
  // margin-top 10 / margin-left 4 / margin-right 6 with height 40 and
  // margin-bottom 0: line box = 10 + 40 = 50, child at (4, 10).
  const ib = makeNode({
    display: 'inline-block',
    width: 100,
    height: 40,
    marginTop: 10,
    marginLeft: 4,
    marginRight: 6,
  });
  const root = makeNode({ display: 'block', width: 300 }, [ib]);
  const result = layoutWithCore(root);
  expectBox(result.nodes.get(ib), {
    x: 4, y: 10, w: 100, h: 40,
    contentX: 4, contentY: 10, contentW: 100, contentH: 40,
  }, 'inline-block margins');
  expectBox(result.nodes.get(root), {
    x: 0, y: 0, w: 300, h: 50,
    contentX: 0, contentY: 0, contentW: 300, contentH: 50,
  }, 'inline-block margins root');

  const ibBorder = makeNode({
    display: 'inline-block',
    boxSizing: 'border-box',
    width: 100,
    height: 40,
    paddingTop: 5, paddingRight: 5, paddingBottom: 5, paddingLeft: 5,
    borderTopWidth: 1, borderRightWidth: 1, borderBottomWidth: 1, borderLeftWidth: 1,
  });
  const ibRoot = makeNode({ display: 'block', width: 300 }, [ibBorder]);
  const ibResult = layoutWithCore(ibRoot);
  // border-box inline-block 100x40; content = 88x28 at (6, 6); root height 40.
  expectBox(ibResult.nodes.get(ibBorder), {
    x: 0, y: 0, w: 100, h: 40,
    contentX: 6, contentY: 6, contentW: 88, contentH: 28,
  }, 'inline-block border-box');
  expectBox(ibResult.nodes.get(ibRoot), {
    x: 0, y: 0, w: 300, h: 40,
    contentX: 0, contentY: 0, contentW: 300, contentH: 40,
  }, 'inline-block border-box root');
});

test('direct wasm ABI call (no JS adapter): manual ptr/len writes yield the same box geometry', () => {
  const styles = [
    encodeStyleRecordV2({ display: 'block', width: 300 }),
    encodeStyleRecordV2({
      display: 'block', width: 100, height: 50,
      paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
      borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
      marginTop: 4, marginLeft: 6,
    }),
    encodeStyleRecordV2({
      display: 'block', boxSizing: 'border-box', width: 100, height: 50,
      paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
      borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
    }),
  ];
  const { setStatus, relayoutStatus, rows } = directLayout(styles, [-1, 0, 0]);
  assert.equal(setStatus, 0, 'air_layout_set_tree status 0');
  assert.equal(relayoutStatus, 0, 'air_layout_relayout status 0');
  assert.equal(rows.length, 3, 'three output rows');
  // Row 1: content-box 100x50 + chrome 24 = 124x74, margin (6, 4) -> border box at (6, 4);
  // content origin (6 + 2 + 10, 4 + 2 + 10) = (18, 16).
  expectBox(rows[1], {
    x: 6, y: 4, w: 124, h: 74,
    contentX: 18, contentY: 16, contentW: 100, contentH: 50,
  }, 'direct content-box row');
  // Row 2: border-box 100x50 at y = 4 + 74 = 78 (second sibling), content 76x26 at (12, 90).
  expectBox(rows[2], {
    x: 0, y: 78, w: 100, h: 50,
    contentX: 12, contentY: 90, contentW: 76, contentH: 26,
  }, 'direct border-box row');
  // Row 0: root auto height = 4 + 74 + 50 = 128 (top margin + two children).
  expectBox(rows[0], {
    x: 0, y: 0, w: 300, h: 128,
    contentX: 0, contentY: 0, contentW: 300, contentH: 128,
  }, 'direct root row');
  for (const row of rows) assert.equal(row.external, rows.indexOf(row), 'external node id column maps row index');
});

test('public adapter paths (createLayoutEngine / createWasmLayoutAdapter) match createRustLayout and are repeat-stable', () => {
  const child = makeNode({
    display: 'block',
    boxSizing: 'border-box',
    width: 100,
    height: 50,
    paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
    borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
  });
  const root = makeNode({ display: 'block', width: 300 }, [child]);
  const baseline = boxesOf(layoutWithCore(root));
  assert.equal(baseline.length, 2);
  expectBox(baseline[0], {
    x: 0, y: 0, w: 300, h: 50,
    contentX: 0, contentY: 0, contentW: 300, contentH: 50,
  }, 'rust-layout baseline root');
  expectBox(baseline[1], {
    x: 0, y: 0, w: 100, h: 50,
    contentX: 12, contentY: 12, contentW: 76, contentH: 26,
  }, 'rust-layout baseline child');

  const adapters = [
    ['createLayoutEngine', createLayoutEngine({ layoutCore: { exports: CORE.exports, memory: CORE.memory } })],
    ['createEngineAlias', createEngineAlias({ layoutCore: { exports: CORE.exports, memory: CORE.memory } })],
    ['createWasmLayoutAdapter', createWasmLayoutAdapter({ layoutCore: { exports: CORE.exports, memory: CORE.memory } })],
  ];
  for (const [label, engine] of adapters) {
    try {
      const first = boxesOf(engine.layoutTree(root, { viewport: VIEWPORT }));
      const second = boxesOf(engine.layoutTree(root, { viewport: VIEWPORT }));
      assert.deepEqual(first, baseline, `${label} first pass matches rust-layout`);
      assert.deepEqual(second, baseline, `${label} repeat pass matches rust-layout`);
      const caps = engine.getCapabilities();
      assert.equal(caps.source, 'wasm', `${label} source is wasm`);
      assert.equal(caps.wasm.available, true, `${label} wasm available`);
      assert.equal(caps.wasm.injected, true, `${label} wasm injected`);
      assert.deepEqual(caps.wasm.missingExports, [], `${label} no missing exports`);
    } finally {
      engine.dispose();
    }
  }
});

test('style-kernel resolver facade (unified-core adapter) feeds layout boxes for border-box/margin/padding/auto-margin', () => {
  const rules = [
    { selector: '.card', declarations: { display: 'block', 'box-sizing': 'border-box', width: '200px', height: '80px', padding: '10px', border: '2px solid black', margin: '8px' } },
    { selector: '.inner', declarations: { display: 'block', width: '50%', height: '20px', padding: '4px', border: '1px solid black' } },
    { selector: '.centered', declarations: { display: 'block', width: '100px', height: '20px', 'margin-left': 'auto', 'margin-right': 'auto' } },
  ];
  const rulesBytes = encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({ prop, value: String(value), important: false })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
  const facade = createStyleKernelResolver({
    core: { exports: CORE.exports, memory: CORE.memory },
    precompiledRules: rulesBytes,
  });
  assert.equal(facade.mode, 'unified-core');
  assert.equal(facade.report().kernelKind, 'adapter');

  const mk = (className, children = []) => ({
    nodeType: 1, tagName: 'DIV', childNodes: children, className, attributes: {}, style: {},
  });
  const inner = mk('inner');
  const card = mk('card', [inner]);
  const centered = mk('centered');
  const root = mk('', [card, centered]);
  inner.parentNode = card;
  card.parentNode = root;
  centered.parentNode = root;

  let engine = null;
  try {
    const resolved = facade.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(resolved.nodeErrors.length, 0, 'style kernel resolves without row errors');

    // Record words carry the box-model declarations into the kernel unchanged.
    const cardRow = facade.getStyleRecordV2(card);
    assert.equal(cardRow[STYLE_V2_WORD.BOX_SIZING], STYLE_V2_ENUM.boxSizing['border-box'], 'box-sizing word = border-box');
    assert.equal(cardRow[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px, 'width unit = px');
    close(new Float32Array(new Uint32Array([cardRow[STYLE_V2_WORD.WIDTH_VALUE]]).buffer)[0], 200, 'width value');
    close(new Float32Array(new Uint32Array([cardRow[STYLE_V2_WORD.PADDING_TOP_VALUE]]).buffer)[0], 10, 'padding-top value');
    close(new Float32Array(new Uint32Array([cardRow[STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE]]).buffer)[0], 2, 'border-left width');
    close(new Float32Array(new Uint32Array([cardRow[STYLE_V2_WORD.MARGIN_TOP_VALUE]]).buffer)[0], 8, 'margin-top value');
    const innerRow = facade.getStyleRecordV2(inner);
    assert.equal(innerRow[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.percent, 'inner width unit = percent');
    const centeredRow = facade.getStyleRecordV2(centered);
    assert.equal(centeredRow[STYLE_V2_WORD.MARGIN_LEFT_UNIT], STYLE_V2_UNIT.autoKeyword, 'centered margin-left = auto');
    assert.equal(centeredRow[STYLE_V2_WORD.MARGIN_RIGHT_UNIT], STYLE_V2_UNIT.autoKeyword, 'centered margin-right = auto');

    engine = createLayoutEngine({
      layoutCore: { exports: CORE.exports, memory: CORE.memory },
      getStyleRecordV2: (node) => facade.getStyleRecordV2(node),
      getStyleRecordV2SideTables: () => facade.getStyleRecordV2SideTables(),
    });
    const result = engine.layoutTree(root, { viewport: VIEWPORT });
    const rootBox = result.nodes.get(root);
    const cardBox = result.nodes.get(card);
    const innerBox = result.nodes.get(inner);
    const centeredBox = result.nodes.get(centered);

    // .card: border-box 200x80 at margin (8,8); content = 200 - 2*(10+2) = 176, 80 - 24 = 56 at (20,20).
    expectBox(cardBox, {
      x: 8, y: 8, w: 200, h: 80,
      contentX: 20, contentY: 20, contentW: 176, contentH: 56,
    }, 'resolver card');
    // .inner: width 50% of card content 176 = 88 content-box; + 2*(4+1) chrome = 98x30
    // at card content origin (20, 20); inner content (25, 25).
    expectBox(innerBox, {
      x: 20, y: 20, w: 98, h: 30,
      contentX: 25, contentY: 25, contentW: 88, contentH: 20,
    }, 'resolver inner');
    // .centered: block at y = 8 + 80 + 8 = 96, auto margins (800 - 100)/2 = 350.
    expectBox(centeredBox, {
      x: 350, y: 96, w: 100, h: 20,
      contentX: 350, contentY: 96, contentW: 100, contentH: 20,
    }, 'resolver centered');
    // root auto height: margin-top 8 + card border 80 + margin-bottom 8 + centered 20 = 116.
    expectBox(rootBox, {
      x: 0, y: 0, w: 800, h: 116,
      contentX: 0, contentY: 0, contentW: 800, contentH: 116,
    }, 'resolver root');
  } finally {
    if (engine) engine.dispose();
    facade.dispose();
  }
});

// ---------------------------------------------------------------------------
// T2: fail-closed negative cases, fault injection, provider binding, hygiene
// ---------------------------------------------------------------------------

function expectRustLayoutError(fn, code, label, extra) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RustLayoutError, `${label}: expected RustLayoutError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code}: ${err.message}`);
    if (extra) extra(err);
    return true;
  }, label);
}

test('negative: invalid viewport, disposed engine and bad layout options fail closed with typed errors', () => {
  const root = makeNode({ display: 'block', width: 100 });
  for (const viewport of [
    { width: 0, height: 600 },
    { width: -5, height: 600 },
    { width: NaN, height: 600 },
    { width: 800, height: 0 },
    { width: 800, height: Infinity },
  ]) {
    const engine = createRustLayout({ layoutCore: { exports: CORE.exports, memory: CORE.memory } });
    try {
      assert.throws(
        () => engine.layoutTree(root, { viewport }),
        (err) => err instanceof TypeError && /invalid viewport/.test(err.message),
        `viewport ${JSON.stringify(viewport)} fails closed`,
      );
    } finally {
      engine.dispose();
    }
  }

  const engine = createRustLayout({ layoutCore: { exports: CORE.exports, memory: CORE.memory } });
  engine.dispose();
  expectRustLayoutError(
    () => engine.layoutTree(root, { viewport: VIEWPORT }),
    'AIR_LAYOUT_DISPOSED',
    'disposed engine rejects layoutTree',
  );
});

test('negative: injected export table missing/non-callable entries or bad ABI fail closed (no silent default)', () => {
  const root = makeNode({ display: 'block', width: 100 });
  {
    const engine = createRustLayout({ layoutCore: { exports: wrapExports({ air_layout_set_tree: undefined }), memory: CORE.memory } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        'AIR_LAYOUT_WASM_INCOMPLETE',
        'missing air_layout_set_tree',
        (err) => assert.ok(err.details.missing.includes('air_layout_set_tree')),
      );
      assert.equal(engine.getCapabilities().wasm.available, false, 'capabilities report unavailable');
      assert.equal(engine.getCapabilities().wasm.error.code, 'AIR_LAYOUT_WASM_INCOMPLETE');
    } finally {
      engine.dispose();
    }
  }
  {
    const engine = createRustLayout({ layoutCore: { exports: wrapExports({ air_layout_relayout: 12345 }), memory: CORE.memory } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        'AIR_LAYOUT_WASM_INCOMPLETE',
        'non-callable air_layout_relayout',
        (err) => assert.ok(err.details.missing.includes('air_layout_relayout')),
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const engine = createRustLayout({ layoutCore: { exports: wrapExports({ air_layout_abi_version: () => 3 }), memory: CORE.memory } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        'AIR_LAYOUT_ABI_VERSION',
        'layout ABI version 3',
        (err) => {
          assert.equal(err.details.expected, 2);
          assert.equal(err.details.actual, 3);
        },
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const engine = createRustLayout({ layoutCore: { exports: wrapExports({ air_layout_abi_version: () => 2.5 }), memory: CORE.memory } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        'AIR_LAYOUT_ABI_VERSION',
        'fractional layout ABI version',
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const engine = createRustLayout({ layoutCore: { exports: wrapExports({ air_core_abi_version: () => 4 }), memory: CORE.memory } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        'AIR_LAYOUT_CORE_ABI_VERSION',
        'retired core ABI 4',
        (err) => assert.equal(err.details.actual, 4),
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const engine = createRustLayout({ layoutCore: { exports: wrapExports({ air_core_capabilities: () => 0x0c }), memory: CORE.memory } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        'AIR_LAYOUT_CAPABILITY_MISSING',
        'core capabilities without layout bit',
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const engine = createRustLayout({ layoutCore: { exports: wrapExports({ air_core_capabilities: () => '2' }), memory: CORE.memory } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        'AIR_LAYOUT_CAPABILITY_INVALID',
        'non-numeric core capability mask',
      );
    } finally {
      engine.dispose();
    }
  }
});

test('negative: fault-injected kernel statuses and traps propagate as typed RustLayoutError, never silent success', () => {
  const root = makeNode({ display: 'block', width: 100 });
  const runWith = (overrides, viewport = VIEWPORT) => {
    const engine = createRustLayout({ layoutCore: { exports: wrapExports(overrides), memory: CORE.memory } });
    try {
      return engine.layoutTree(root, { viewport });
    } finally {
      engine.dispose();
    }
  };

  // Kernel status codes from the ABI table: 9 STYLE_RECORD_LENGTH, 10 TREE,
  // 11 STYLE_DECODE, 27 DRIVER. The adapter must surface each as a typed error.
  expectRustLayoutError(
    () => runWith({ air_layout_set_tree: () => 9 }),
    'AIR_LAYOUT_STYLE_RECORD_LENGTH',
    'set_tree status 9',
    (err) => assert.equal(err.status, 9),
  );
  expectRustLayoutError(
    () => runWith({ air_layout_set_tree: () => 10 }),
    'AIR_LAYOUT_TREE',
    'set_tree status 10',
    (err) => assert.equal(err.status, 10),
  );
  expectRustLayoutError(
    () => runWith({ air_layout_relayout: () => 27 }),
    'AIR_LAYOUT_DRIVER',
    'relayout status 27',
    (err) => assert.equal(err.status, 27),
  );
  expectRustLayoutError(
    () => runWith({ air_layout_relayout: () => 10 }),
    'AIR_LAYOUT_TREE',
    'relayout status 10',
    (err) => assert.equal(err.call, 'air_layout_relayout'),
  );
  expectRustLayoutError(
    () => runWith({ air_layout_session_new: () => 0 }),
    'AIR_LAYOUT_SESSION_NEW_FAILED',
    'session_new returning 0',
  );

  // A kernel trap (JS exception from the injected export) propagates, never swallowed.
  const trap = new Error('injected relayout trap');
  assert.throws(
    () => runWith({ air_layout_relayout: () => { throw trap; } }),
    (err) => err === trap,
    'kernel trap propagates unchanged',
  );
});

test('negative: direct wasm ABI rejects malformed header/tree/style words with non-zero status and zero output rows', () => {
  const baseStyles = [
    encodeStyleRecordV2({ display: 'block', width: 300 }),
    encodeStyleRecordV2({
      display: 'block', boxSizing: 'border-box', width: 100, height: 50,
      paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
      borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
    }),
  ];
  const mutateStyle = (index, word, value) => (dv, base, { styleTableOff }) => {
    dv.setUint32(base + styleTableOff + index * STYLE_BYTES + word * 4, value >>> 0, true);
  };

  // Unknown box-sizing enum code (99, and the out-of-range 3) -> STYLE_DECODE 11.
  for (const code of [99, 3]) {
    const result = directLayout(baseStyles, [-1, 0], VIEWPORT,
      mutateStyle(1, STYLE_V2_WORD.BOX_SIZING, code));
    assert.equal(result.setStatus, 11, `box-sizing enum ${code} rejected with STYLE_DECODE`);
    assert.equal(result.rows.length, 0, `box-sizing enum ${code} yields no output rows`);
  }
  // Non-finite padding f32 (NaN bits) -> STYLE_DECODE 11.
  {
    const result = directLayout(baseStyles, [-1, 0], VIEWPORT,
      mutateStyle(1, STYLE_V2_WORD.PADDING_TOP_VALUE, 0x7fc00000));
    assert.equal(result.setStatus, 11, 'NaN padding rejected with STYLE_DECODE');
    assert.equal(result.rows.length, 0);
  }
  // Unknown length unit code 99 -> STYLE_DECODE 11.
  {
    const result = directLayout(baseStyles, [-1, 0], VIEWPORT,
      mutateStyle(0, STYLE_V2_WORD.WIDTH_UNIT, 99));
    assert.equal(result.setStatus, 11, 'unknown width unit rejected with STYLE_DECODE');
    assert.equal(result.rows.length, 0);
  }
  // Parent row out of range / negative -> TREE 10.
  for (const parent of [5, -7]) {
    const result = directLayout(baseStyles, [-1, 0], VIEWPORT,
      (dv, base, { parentOff }) => dv.setInt32(base + parentOff + 4, parent, true));
    assert.equal(result.setStatus, 10, `parent ${parent} rejected with TREE`);
    assert.equal(result.rows.length, 0);
  }
  // Header styleCount disagreeing with the flat style table -> STYLE_TABLE_LENGTH 43.
  {
    const result = directLayout(baseStyles, [-1, 0], VIEWPORT,
      (dv, base) => dv.setUint32(base + 24, 5, true));
    assert.equal(result.setStatus, 43, 'header styleCount mismatch rejected with STYLE_TABLE_LENGTH');
    assert.equal(result.rows.length, 0);
  }
  // Header version != 2 -> INVALID_ABI_VERSION 1; unknown mode -> UNKNOWN_HEADER_FLAGS 2;
  // zero viewport -> INVALID_VIEWPORT 4.
  assert.equal(directLayout(baseStyles, [-1, 0], VIEWPORT, (dv, base) => dv.setUint32(base + 0, 3, true)).setStatus, 1,
    'header version 3 rejected with INVALID_ABI_VERSION');
  assert.equal(directLayout(baseStyles, [-1, 0], VIEWPORT, (dv, base) => dv.setUint32(base + 4, 9, true)).setStatus, 2,
    'header mode 9 rejected with UNKNOWN_HEADER_FLAGS');
  assert.equal(directLayout(baseStyles, [-1, 0], VIEWPORT, (dv, base) => dv.setFloat32(base + 8, 0, true)).setStatus, 4,
    'zero viewport width rejected with INVALID_VIEWPORT');
  // Bad session handle on relayout -> INVALID_HANDLE 32 (direct ABI, no adapter).
  {
    const api = CORE.exports;
    const handle = api.air_layout_session_new() >>> 0;
    api.air_layout_session_free(handle);
    const badRelayout = api.air_layout_relayout(0, 0, 0, 0) >>> 0;
    assert.equal(badRelayout, 32, 'relayout on null handle returns INVALID_HANDLE 32');
    const badSet = api.air_layout_set_tree(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) >>> 0;
    assert.equal(badSet, 32, 'set_tree on null handle returns INVALID_HANDLE 32');
  }
});

test('fail-closed: core-loader rejects missing exports and retired ABI profiles', () => {
  const missing = { ...CORE.exports };
  delete missing.air_layout_session_new;
  assert.throws(
    () => loadCoreWasm({ exports: missing, abi: 5 }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && err.details.missing.includes('air_layout_session_new'),
    'missing export rejected by core-loader',
  );
  for (const abi of [4, 7]) {
    assert.throws(
      () => loadCoreWasm({ wasmBytes: CORE_BYTES, abi }),
      (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
      `core-loader rejects ABI ${abi}`,
    );
  }
});

test('negative: value-core adapter fails closed on kernel faults and status 11; provider binding is restored', () => {
  // Real adapter parses the length tokens the layout kernel receives as f32/unit.
  const realValue = createValueCoreAdapter({ exports: CORE.exports, memory: CORE.memory });
  const parsed = [
    ['10%', { value: 10, unit: '%' }],
    ['12px', { value: 12, unit: 'px' }],
    ['-4px', { value: -4, unit: 'px' }],
    ['2em', { value: 2, unit: 'em' }],
    ['auto', { value: 0, unit: 'auto' }],
  ];
  for (const [text, expected] of parsed) {
    const out = realValue.parseLength(text);
    assert.ok(out && typeof out === 'object', `parseLength(${text}) non-null`);
    assert.equal(out.unit, expected.unit, `parseLength(${text}) unit`);
    close(out.value, expected.value, `parseLength(${text}) value`);
  }
  assert.equal(realValue.parseLength('bogus'), null, 'invalid length is null (non-strict)');
  assert.equal(realValue.parseLength(''), null, 'empty length is null (non-strict)');
  assert.throws(
    () => realValue.parseLength('bogus', { strict: true }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    'strict invalid length throws typed INVALID_VALUE',
  );
  assert.throws(
    () => realValue.parseLength('', { strict: true }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
    'strict empty length throws typed STATUS_EMPTY',
  );

  // Status 11 (OUT_OF_BOUNDS) injected on the length parse export propagates.
  const oob = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_length: () => 11,
      air_style_value_error_code: () => 11,
    }),
    memory: CORE.memory,
  });
  assert.throws(
    () => oob.parseLength('10px'),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
      && err.status === 11,
    'status 11 propagates as typed OOB',
  );

  // Error slot disagreeing with the parse status is a structural failure, not success.
  const mismatch = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_length: () => 11,
      air_style_value_error_code: () => 0,
    }),
    memory: CORE.memory,
  });
  assert.throws(
    () => mismatch.parseLength('10px'),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    'error-code mismatch fails closed',
  );

  // A kernel trap propagates as typed KERNEL_FAILURE carrying the cause.
  const trap = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_length: () => { throw new Error('value kernel trap'); },
    }),
    memory: CORE.memory,
  });
  assert.throws(
    () => trap.parseLength('10px'),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
      && err.cause instanceof Error
      && err.cause.message === 'value kernel trap',
    'kernel trap propagates as typed KERNEL_FAILURE',
  );

  // set*Provider round-trip with try/finally restore.
  const restoreOk = withProvider(
    setValueCoreAdapterProvider,
    getValueCoreAdapterProvider,
    realValue,
    () => {
      assert.equal(getValueCoreAdapterProvider(), realValue, 'value provider bound inside scope');
      return true;
    },
  );
  assert.equal(restoreOk, true);
  assert.equal(getValueCoreAdapterProvider(), PRIOR_VALUE_PROVIDER, 'value provider restored after scope');
  withProvider(
    setValueCoreAdapterProvider,
    getValueCoreAdapterProvider,
    () => null,
    () => {
      assert.equal(getValueCoreAdapterProvider()(), null, 'null-returning provider resolves unbound');
    },
  );
  assert.equal(getValueCoreAdapterProvider(), PRIOR_VALUE_PROVIDER, 'value provider restored after null scope');
});

test('negative: inline-core adapter fails closed on kernel faults/ABI mismatch and parses box-model declarations', () => {
  const inline = createInlineCoreAdapter({ exports: CORE.exports, memory: CORE.memory });
  const entries = inline.parseCssText('box-sizing: border-box; padding: 10px 4px; margin: 8px auto; border: 2px solid red');
  assert.ok(Array.isArray(entries) && entries.length > 0, 'inline kernel parsed declarations');
  const byName = new Map(entries.map(([name, value, priority]) => [name, { value, priority }]));
  assert.equal(byName.get('boxSizing').value, 'border-box', 'box-sizing parsed');
  assert.equal(byName.get('paddingTop').value, '10px', 'padding shorthand top');
  assert.equal(byName.get('paddingRight').value, '4px', 'padding shorthand right');
  assert.equal(byName.get('paddingBottom').value, '10px', 'padding shorthand bottom');
  assert.equal(byName.get('paddingLeft').value, '4px', 'padding shorthand left');
  assert.equal(byName.get('marginTop').value, '8px', 'margin shorthand top');
  assert.equal(byName.get('marginRight').value, 'auto', 'margin shorthand right auto');
  assert.equal(byName.get('marginBottom').value, '8px', 'margin shorthand bottom');
  assert.equal(byName.get('marginLeft').value, 'auto', 'margin shorthand left auto');
  assert.equal(byName.get('borderTopWidth').value, '2px', 'border shorthand width');
  assert.deepEqual(inline.parseCssText(''), [], 'empty css text yields []');
  assert.deepEqual(inline.parseCssText('padding: ;'), [], 'invalid declaration yields [] (non-strict)');

  // ABI mismatch fails closed at construction.
  assert.throws(
    () => createInlineCoreAdapter({
      exports: wrapExports({ air_style_inline_abi_version: () => 2 }),
      memory: CORE.memory,
    }),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
    'inline ABI 2 rejected',
  );
  // Missing required export fails closed.
  assert.throws(
    () => createInlineCoreAdapter({
      exports: wrapExports({ air_style_inline_parse_css_text: undefined }),
      memory: CORE.memory,
    }),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
      && Array.isArray(err.missing)
      && err.missing.includes('air_style_inline_parse_css_text'),
    'missing inline export rejected',
  );

  // Kernel status 11 -> typed OUT_OF_BOUNDS; unexpected status 99 -> KERNEL_ERROR.
  const oob = createInlineCoreAdapter({
    exports: wrapExports({ air_style_inline_parse_css_text: () => 11 }),
    memory: CORE.memory,
  });
  assert.throws(
    () => oob.parseCssText('padding: 10px'),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS
      && err.kernelStatus === 11,
    'inline status 11 propagates as typed OUT_OF_BOUNDS',
  );
  const weird = createInlineCoreAdapter({
    exports: wrapExports({ air_style_inline_parse_css_text: () => 99 }),
    memory: CORE.memory,
  });
  assert.throws(
    () => weird.parseCssText('padding: 10px'),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR
      && err.kernelStatus === 99,
    'inline status 99 propagates as typed KERNEL_ERROR',
  );

  // Malformed output envelope (bad stride / oversized text pool) fails closed.
  for (const overrides of [
    { air_style_inline_entry_stride_u32: () => 7 },
    { air_style_inline_text_pool_len: () => 0xfffffff0 },
  ]) {
    const malformed = createInlineCoreAdapter({ exports: wrapExports(overrides), memory: CORE.memory });
    assert.throws(
      () => malformed.parseCssText('padding: 10px'),
      (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
      `malformed inline output ${JSON.stringify(overrides)} fails closed`,
    );
  }

  // set*Provider round-trip with try/finally restore.
  withProvider(
    setInlineCoreAdapterProvider,
    getInlineCoreAdapterProvider,
    inline,
    () => {
      assert.equal(getInlineCoreAdapterProvider(), inline, 'inline provider bound inside scope');
    },
  );
  assert.equal(getInlineCoreAdapterProvider(), PRIOR_INLINE_PROVIDER, 'inline provider restored after scope');
});

test('hygiene: module sources are kernel-only (0 node: imports, LF) and test file itself is LF with 0 CR', () => {
  const sources = [
    new URL('../../src/air-layout/rust-layout.mjs', import.meta.url),
    new URL('../../src/air-layout/engine.mjs', import.meta.url),
    new URL('../../src/air-style/kernel-resolver.mjs', import.meta.url),
    new URL('../../src/air-style/value-core-adapter.mjs', import.meta.url),
    new URL('../../src/air-vnode/inline-core-adapter.mjs', import.meta.url),
  ];
  for (const url of sources) {
    const source = readFileSync(url, 'utf8');
    assert.equal(source.includes('\r'), false, `${url.pathname} uses LF line endings`);
    const nodeImportLines = source.split('\n').filter((line) => /^\s*import\b/.test(line) && /\bnode:/.test(line));
    assert.equal(nodeImportLines.length, 0, `${url.pathname} has 0 node: imports`);
  }
  // The kernel-only modules import strictly their allowlisted dependencies.
  const MODULE_IMPORT_ALLOWLISTS = new Map([
    ['kernel-resolver.mjs', new Set([
      './kernel-common.mjs',
      './kernel-rules.mjs',
      './kernel-tree-encode.mjs',
      './value-core-adapter.mjs',
      '../air-contracts/style-side-tables-kernel-codec.mjs',
      './style-core-adapter.mjs',
      './selector.mjs',
      '../air-contracts/style-side-tables-core.mjs',
      '../air-contracts/style-record-v2.mjs',
      '../air-contracts/vnode-contract.mjs',
      '../air-contracts/sgp1-codec.mjs',
    ])],
    ['value-core-adapter.mjs', new Set([])],
    ['inline-core-adapter.mjs', new Set([])],
  ]);
  const collectImportSpecifiers = (source) => {
    const specs = [];
    for (const match of source.matchAll(/^\s*(?:import|export)\s+(?:[\w*\s{},$]+)\s+from\s+['"]([^'"]+)['"]/gm)) specs.push(match[1]);
    for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specs.push(match[1]);
    for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(match[1]);
    return specs;
  };
  const isAllowlistedSpecifier = (allowed, specifier) => allowed.has(specifier);
  for (const [name, url] of [
    ['kernel-resolver.mjs', new URL('../../src/air-style/kernel-resolver.mjs', import.meta.url)],
    ['value-core-adapter.mjs', new URL('../../src/air-style/value-core-adapter.mjs', import.meta.url)],
    ['inline-core-adapter.mjs', new URL('../../src/air-vnode/inline-core-adapter.mjs', import.meta.url)],
  ]) {
    const source = readFileSync(url, 'utf8');
    const allowed = MODULE_IMPORT_ALLOWLISTS.get(name);
    const specs = collectImportSpecifiers(source);
    assert.deepEqual([...new Set(specs)].sort(), [...allowed].sort(), `${name}: imports equal the allowlist`);
    for (const spec of specs) {
      assert.ok(isAllowlistedSpecifier(allowed, spec), `${name}: import ${spec} is outside the allowlist`);
    }
    assert.equal(
      isAllowlistedSpecifier(allowed, './evil-external-value-parser.mjs'),
      false,
      `${name}: mutation self-check rejects an unknown external value parser`,
    );
  }

  const self = readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(self.includes('\r'), false, 'test file uses LF line endings (0 CR)');
  assert.ok(self.includes('crates/audit-core/dist/audit_core.wasm'), 'test file targets committed dist core');
  const TEST_IMPORT_ALLOWLIST = new Set([
    'node:test',
    'node:assert/strict',
    'node:fs',
    '../../src/air-layout/rust-layout.mjs',
    '../../src/air-layout/engine.mjs',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-kernel-core/core-loader.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/selector.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
  ]);
  const selfSpecs = collectImportSpecifiers(self);
  assert.deepEqual([...new Set(selfSpecs)].sort(), [...TEST_IMPORT_ALLOWLIST].sort(), 'test imports equal the allowlist');
  for (const spec of selfSpecs) {
    assert.ok(isAllowlistedSpecifier(TEST_IMPORT_ALLOWLIST, spec), `test import ${spec} is outside the allowlist`);
  }
  assert.equal(
    isAllowlistedSpecifier(TEST_IMPORT_ALLOWLIST, './evil-external-value-parser.mjs'),
    false,
    'mutation self-check: test allowlist rejects an unknown external value parser',
  );
  assert.ok(!/import\s*\{[^}]*\bStyleResolver\b/.test(self), 'test file does not import StyleResolver');

  // Determinism: the same direct ABI call twice yields identical raw f32 boxes.
  const styles = [
    encodeStyleRecordV2({ display: 'block', width: 300 }),
    encodeStyleRecordV2({
      display: 'block', boxSizing: 'border-box', width: 100, height: 50,
      paddingTop: 10, paddingRight: 10, paddingBottom: 10, paddingLeft: 10,
      borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
    }),
  ];
  const first = directLayout(styles, [-1, 0]);
  const second = directLayout(styles, [-1, 0]);
  assert.deepEqual(second.rows, first.rows, 'repeated direct wasm layout is bit-identical');
  assert.deepEqual(second, first, 'repeated direct wasm layout envelope is identical');
});

test('providers restored to their initial values after the suite', () => {
  assert.equal(getValueCoreAdapterProvider(), PRIOR_VALUE_PROVIDER, 'value provider restored');
  assert.equal(getInlineCoreAdapterProvider(), PRIOR_INLINE_PROVIDER, 'inline provider restored');
});
