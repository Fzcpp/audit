/**
 * M70 (KT17): kernel-only verification of the hit-test kernel on the committed
 * `crates/audit-core/dist/audit_core.wasm`:
 *
 *   - transformed boxes: affine composition with transform-origin (px / % /
 *     keywords / unresolved fallback), percent translation, baked shifts,
 *     localMatrix ancestor chains (world = parentLocal * ownLocal), skew,
 *     rotate, scale, singular matrices, rounded rects, clipRect and overflow;
 *   - z-order hit precedence: layer ordering (negative / normal flow /
 *     positive), DOM tie-break, opacity / transform / isolation / StyleRecord
 *     transform-ref stacking contexts, static z-index ignored except for
 *     flex/grid items;
 *   - negative / fail-closed paths: typed wasm statuses, atomic scene
 *     replacement, adapter error codes with fault-injected export wrappers
 *     (WebAssembly exports are non-writable, so wrappers are spread into a
 *     plain object), CSSOM inline-kernel fault propagation with provider
 *     restore, and source/module hygiene.
 *
 * Expected numbers are computed from CSS spec semantics (matrix composition
 * D = T(origin) * M * T(-origin), half-open box bounds, global border-radius
 * overlap factor) and asserted as literals with f32 tolerance, never by
 * calling the code under test to derive its own expectation. The JS value
 * resolver modules are not imported: the Rust kernel / production adapter /
 * packer are exercised directly.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createHitCoreAdapter,
  validateHitCore,
  HitCoreAdapterError,
  HIT_CORE_ADAPTER_ERROR,
  HIT_CORE_STATUS,
  HIT_CORE_ABI_VERSION,
  HIT_CORE_KNOWN_CAPABILITIES_V5,
  HIT_CORE_FUNCTION_EXPORTS,
  HIT_CORE_REQUIRED_EXPORTS,
  HIT_KERNEL_ABI_VERSION,
} from '../../src/air-input/hit-core-adapter.mjs';
import {
  packHit1,
  HIT1_MAGIC,
  HIT1_VERSION,
  HIT1_HEADER_WORDS,
  HIT1_NODE_STRIDE_U32,
  HIT1_BOX_STRIDE_U32,
  HIT1_STYLE_STRIDE_U32,
  HIT1_TRANSFORM_STRIDE_U32,
  HIT1_AUX_NONE,
} from '../../src/air-input/hit1-pack.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  setInlineCoreAdapterProvider,
  getInlineCoreAdapterProvider,
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  setValueCoreAdapterProvider,
  getValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  encodeStyleRecordV2,
  STYLE_V2_SIDE_REF,
} from '../../src/air-contracts/style-record-v2.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const ADAPTER_SOURCE_URL = new URL('../../src/air-input/hit-core-adapter.mjs', import.meta.url);
const PACKER_SOURCE_URL = new URL('../../src/air-input/hit1-pack.mjs', import.meta.url);
const SELF_SOURCE_URL = new URL(import.meta.url);

const WASM_BYTES = readFileSync(fileURLToPath(WASM_URL));
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(WASM_BYTES));

function instantiateCore() {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  return {
    exports: instance.exports,
    memory: instance.exports.memory,
    capabilities: instance.exports.air_core_capabilities(),
  };
}

const BASE_CORE = instantiateCore();
const BASE_EXPORTS = BASE_CORE.exports;

function makeAdapter() {
  return createHitCoreAdapter({ core: BASE_CORE });
}

function close(actual, expected, eps = 1e-4, message = '') {
  assert.equal(typeof actual, 'number', `${message}: expected number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${message}: expected finite, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message}: expected ${actual} to be within ${eps} of ${expected} (delta ${Math.abs(actual - expected)})`,
  );
}

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

function f32Bits(value) {
  F32_SCRATCH[0] = Math.fround(value);
  return U32_SCRATCH[0] >>> 0;
}

function readF32(words, index) {
  U32_SCRATCH[0] = words[index] >>> 0;
  return F32_SCRATCH[0];
}

function makeScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  const styles = new Map();
  return {
    d,
    layout,
    styles,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    style(node, value) {
      styles.set(node, value);
      return node;
    },
    getLayoutOf: (n) => layout.get(n) || null,
    styleOf: (n) => (styles.has(n) ? styles.get(n) : null),
  };
}

function hitId(adapter, scene, x, y) {
  const result = adapter.hitTestDocument({
    doc: scene.d,
    x,
    y,
    getLayoutOf: scene.getLayoutOf,
    styleOf: scene.styleOf,
  });
  if (!result) return null;
  return result.target.id || result.target.tagName || `nodeType:${result.target.nodeType}`;
}

function hitAllIds(adapter, scene, x, y) {
  return adapter
    .collectHitElementsAtPoint({
      doc: scene.d,
      x,
      y,
      getLayoutOf: scene.getLayoutOf,
      styleOf: scene.styleOf,
    })
    .map((n) => n.id || n.tagName || `nodeType:${n.nodeType}`);
}

function hitPathIds(adapter, scene, x, y) {
  const result = adapter.hitTestDocument({
    doc: scene.d,
    x,
    y,
    getLayoutOf: scene.getLayoutOf,
    styleOf: scene.styleOf,
  });
  if (!result) return [];
  return result.path.map((n) => n.id || n.tagName || `nodeType:${n.nodeType}`);
}

// ---------------------------------------------------------------------------
// Direct wasm ABI helpers (always refresh typed views after any call that can
// grow memory; `air_hit_input_ensure` / `air_hit_session_new` may grow).
// ---------------------------------------------------------------------------

function stageWords(ex, words) {
  const ptr = ex.air_hit_input_ensure(words.length * 4);
  assert.notEqual(ptr, 0, 'air_hit_input_ensure must return a non-null staging pointer');
  new Uint32Array(ex.memory.buffer, ptr, words.length).set(words);
  return ptr;
}

function readRowList(ex, handle, countFn, ptrFn) {
  const count = ex[countFn](handle);
  if (count === 0) return { count: 0, rows: [] };
  const ptr = ex[ptrFn](handle);
  assert.notEqual(ptr, 0, `${ptrFn} must return a non-null pointer when count=${count}`);
  return {
    count,
    rows: Array.from(new Uint32Array(ex.memory.buffer, ptr, count)),
  };
}

function rawHit(ex, handle, x, y, flags = 0) {
  const status = ex.air_hit_test(handle, x, y, flags);
  const lastStatus = ex.air_hit_last_status(handle);
  const hits = readRowList(ex, handle, 'air_hit_hit_count', 'air_hit_hits_ptr');
  const path = readRowList(ex, handle, 'air_hit_path_count', 'air_hit_path_ptr');
  return { status, lastStatus, hits: hits.rows, path: path.rows };
}

function makeRawHit1Scene({ box, transform }) {
  const total = HIT1_HEADER_WORDS + HIT1_NODE_STRIDE_U32 + HIT1_BOX_STRIDE_U32
    + (transform ? HIT1_TRANSFORM_STRIDE_U32 : 0);
  const w = new Uint32Array(total);
  w[0] = HIT1_MAGIC;
  w[1] = HIT1_VERSION;
  w[2] = transform ? 1 : 0;
  w[3] = total;
  w[4] = 1;
  w[5] = HIT1_HEADER_WORDS;
  w[6] = 0;
  w[7] = 0;
  w[8] = 0;
  w[9] = 0;
  w[10] = 1;
  w[11] = HIT1_HEADER_WORDS + HIT1_NODE_STRIDE_U32;
  w[12] = transform ? 1 : 0;
  w[13] = transform ? HIT1_HEADER_WORDS + HIT1_NODE_STRIDE_U32 + HIT1_BOX_STRIDE_U32 : 0;
  w[14] = 0;
  w[15] = 0;
  // Node row: parent -1, no children, nodeId 0, no style, boxStart 0, boxCount 1,
  // kind 0 (element), flags 0, transform row 0 or none.
  w[16] = 0xffffffff;
  w[17] = 0;
  w[18] = 0;
  w[19] = 0;
  w[20] = HIT1_AUX_NONE;
  w[21] = 0;
  w[22] = 1;
  w[23] = 0;
  w[24] = 0;
  w[25] = transform ? 0 : HIT1_AUX_NONE;
  // Box row: nodeRow 0, boxIndex 0, flags 0, reserved 0, x/y/w/h f32, no clip.
  w[32] = 0;
  w[33] = 0;
  w[34] = 0;
  w[35] = 0;
  w[36] = f32Bits(box.x);
  w[37] = f32Bits(box.y);
  w[38] = f32Bits(box.w);
  w[39] = f32Bits(box.h);
  if (transform) {
    const base = 48;
    for (let i = 0; i < 6; i += 1) w[base + i] = f32Bits(transform.matrix[i]);
    if (transform.pctW) {
      w[base + 6] = f32Bits(transform.pctW[0]);
      w[base + 7] = f32Bits(transform.pctW[1]);
    }
    if (transform.pctH) {
      w[base + 8] = f32Bits(transform.pctH[0]);
      w[base + 9] = f32Bits(transform.pctH[1]);
    }
    w[base + 10] = transform.flags >>> 0;
    if (transform.originX) {
      w[base + 11] = transform.originX.unit >>> 0;
      w[base + 12] = f32Bits(transform.originX.value);
    }
    if (transform.originY) {
      w[base + 13] = transform.originY.unit >>> 0;
      w[base + 14] = f32Bits(transform.originY.value);
    }
    if (transform.baked) {
      w[base + 15] = f32Bits(transform.baked[0]);
      w[base + 16] = f32Bits(transform.baked[1]);
    }
  }
  return w;
}

function runRawScene(spec, probes, flags = 0) {
  const ex = BASE_EXPORTS;
  const words = makeRawHit1Scene(spec);
  const handle = ex.air_hit_session_new();
  assert.notEqual(handle, 0, 'air_hit_session_new must return a non-zero handle');
  try {
    const ptr = stageWords(ex, words);
    const setStatus = ex.air_hit_set_scene(handle, ptr, words.length);
    assert.equal(setStatus, HIT_CORE_STATUS.OK, `air_hit_set_scene must accept the raw scene, got ${setStatus}`);
    return probes.map(([x, y]) => ({ x, y, ...rawHit(ex, handle, x, y, flags) }));
  } finally {
    assert.equal(ex.air_hit_session_free(handle), HIT_CORE_STATUS.OK);
  }
}

// ---------------------------------------------------------------------------
// 1. dist export surface, ABI probes and session lifecycle
// ---------------------------------------------------------------------------

test('M70 dist committed wasm exports 325 symbols (324 fn + 1 memory) with core ABI 5 / caps 0x7ffffffe / hit ABI 1', () => {
  const ex = BASE_EXPORTS;
  const names = Object.keys(ex);
  assert.equal(names.length, 325, 'committed dist export count');
  assert.equal(ex.air_core_abi_version(), 5);
  assert.equal(ex.air_core_capabilities(), 0x7ffffffe);
  assert.equal(ex.air_core_capabilities(), 2147483646);
  assert.equal(ex.air_hit_abi_version(), 1);
  assert.equal(HIT_CORE_ABI_VERSION, 5);
  assert.equal(HIT_KERNEL_ABI_VERSION, 1);
  assert.equal(HIT_CORE_KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.ok(names.some((n) => n.startsWith('air_style_extras_')), 'M591 extras present');
  // All 11 air_hit_* function exports + memory are present and callable.
  assert.equal(HIT_CORE_FUNCTION_EXPORTS.length, 11);
  assert.equal(HIT_CORE_REQUIRED_EXPORTS.length, 12);
  assert.ok(HIT_CORE_REQUIRED_EXPORTS.includes('memory'));
  for (const name of HIT_CORE_FUNCTION_EXPORTS) {
    assert.equal(typeof ex[name], 'function', `${name} must be a function export`);
    assert.ok(names.includes(name), `${name} must be exported`);
  }
  // WebAssembly exports are non-writable / non-configurable.
  for (const name of ['air_hit_test', 'air_hit_set_scene', 'air_hit_session_new', 'memory']) {
    const desc = Object.getOwnPropertyDescriptor(ex, name);
    assert.equal(desc.writable, false, `${name} export must be non-writable`);
    assert.equal(desc.configurable, false, `${name} export must be non-configurable`);
  }
  assert.throws(() => { ex.air_hit_test = () => 1; }, TypeError, 'assigning to a wasm export throws in strict mode');
  assert.equal(typeof ex.air_hit_test, 'function');
  // validateHitCore summary literals + frozen.
  const summary = validateHitCore({ core: BASE_CORE });
  assert.deepEqual({ ...summary }, {
    abiVersion: 5,
    kernelAbiVersion: 1,
    capabilities: 0x7ffffffe,
    hasHitTest: true,
  });
  assert.equal(Object.isFrozen(summary), true);
  // Session lifecycle literals.
  const h = ex.air_hit_session_new();
  assert.ok(Number.isInteger(h) && h > 0);
  assert.equal(ex.air_hit_session_free(h), 0);
  assert.equal(ex.air_hit_session_free(h), 1, 'double free returns INVALID_HANDLE');
  assert.equal(ex.air_hit_last_status(h), 1, 'last_status on a freed handle is INVALID_HANDLE');
  assert.equal(ex.air_hit_session_free(0), 1, 'freeing handle 0 is INVALID_HANDLE');
});

// ---------------------------------------------------------------------------
// 2. Packer HIT1 wire encoding: f32 matrix, origin tokens, style record words
// ---------------------------------------------------------------------------

test('M70 packHit1 emits exact f32 matrix rows, origin tokens and StyleRecord v2 hit words', () => {
  // rotate(45deg) on a 100x50 box at (0,0): matrix [cos45, sin45, -sin45, cos45, 0, 0]
  // with default origin token (units 0 = unset -> center at kernel decode).
  {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="n"></div>';
    const n = d.getElementById('n');
    const packed = packHit1(d, {
      getLayoutOf: (node) => (node === n ? { x: 0, y: 0, width: 100, height: 50 } : null),
      styleOf: (node) => (node === n ? { transform: 'rotate(45deg)' } : null),
    });
    const w = packed.words;
    assert.equal(w[0], HIT1_MAGIC);
    assert.equal(w[0], 0x31544948);
    assert.equal(w[1], HIT1_VERSION);
    assert.equal(w[1], 1);
    assert.equal(w[2], 1, 'HAS_TRANSFORMS flag');
    assert.equal(packed.transformCount, 1);
    assert.equal(packed.boxCount, 1);
    assert.equal(packed.styleCount, 1);
    assert.equal(w.length, 247);
    assert.equal(packed.fingerprint, '247:d5e5cfd5:a9af8268');
    const trBase = w[13];
    const m = [0, 1, 2, 3, 4, 5].map((i) => readF32(w, trBase + i));
    close(m[0], 0.7071067690849304, 1e-6, 'a = cos45 f32');
    close(m[1], 0.7071067690849304, 1e-6, 'b = sin45 f32');
    close(m[2], -0.7071067690849304, 1e-6, 'c = -sin45 f32');
    close(m[3], 0.7071067690849304, 1e-6, 'd = cos45 f32');
    close(m[4], 0, 1e-6, 'tx');
    close(m[5], 0, 1e-6, 'ty');
    assert.equal(w[trBase + 10], 1, 'ORIGIN_PRESENT flag set');
    assert.equal(w[trBase + 11], 0, 'originX unit unset (default center)');
    assert.equal(w[trBase + 13], 0, 'originY unit unset (default center)');
  }
  // rotate(90deg) with origin '100px 20px': matrix [0,1,-1,0,0,0], origin px tokens.
  {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="n"></div>';
    const n = d.getElementById('n');
    const packed = packHit1(d, {
      getLayoutOf: (node) => (node === n ? { x: 0, y: 0, width: 100, height: 50 } : null),
      styleOf: (node) => (node === n ? { transform: 'rotate(90deg)', transformOrigin: '100px 20px' } : null),
    });
    const w = packed.words;
    const trBase = w[13];
    const m = [0, 1, 2, 3, 4, 5].map((i) => readF32(w, trBase + i));
    close(m[0], 0, 1e-6);
    close(m[1], 1, 1e-6);
    close(m[2], -1, 1e-6);
    close(m[3], 0, 1e-6);
    close(m[4], 0, 1e-6);
    close(m[5], 0, 1e-6);
    assert.equal(w[trBase + 10], 1);
    assert.equal(w[trBase + 11], 1, 'originX unit px');
    close(readF32(w, trBase + 12), 100, 1e-4, 'originX px');
    assert.equal(w[trBase + 13], 1, 'originY unit px');
    close(readF32(w, trBase + 14), 20, 1e-4, 'originY px');
  }
  // skewX(45deg) and scale(2) matrices.
  {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
    const a = d.getElementById('a');
    const b = d.getElementById('b');
    const packed = packHit1(d, {
      getLayoutOf: (node) => (node === a ? { x: 0, y: 0, width: 100, height: 50 } : node === b ? { x: 100, y: 100, width: 40, height: 20 } : null),
      styleOf: (node) => (node === a ? { transform: 'skewX(45deg)' } : node === b ? { transform: 'scale(2)' } : null),
    });
    const w = packed.words;
    assert.equal(packed.transformCount, 2);
    const trBase = w[13];
    const m0 = [0, 1, 2, 3, 4, 5].map((i) => readF32(w, trBase + i));
    close(m0[0], 1, 1e-6);
    close(m0[1], 0, 1e-6);
    close(m0[2], 1, 1e-6, 'tan(45deg) = 1');
    close(m0[3], 1, 1e-6);
    const m1 = [0, 1, 2, 3, 4, 5].map((i) => readF32(w, trBase + 20 + i));
    close(m1[0], 2, 1e-6);
    close(m1[1], 0, 1e-6);
    close(m1[2], 0, 1e-6);
    close(m1[3], 2, 1e-6);
  }
  // StyleRecord v2 mapped row literals: display flex=5, position absolute=3,
  // z-index integer 10, opacity f32 0.5 = 0x3f000000, border-radius 25px x4.
  {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="n"></div>';
    const n = d.getElementById('n');
    const packed = packHit1(d, {
      getLayoutOf: (node) => (node === n ? { x: 0, y: 0, width: 100, height: 100 } : null),
      styleOf: (node) => (node === n ? {
        display: 'flex', position: 'absolute', zIndex: 10, opacity: 0.5, borderRadius: '25%',
      } : null),
    });
    const so = packed.words[9];
    const row = packed.words.subarray(so, so + HIT1_STYLE_STRIDE_U32);
    assert.equal(row[0], 0, 'schema rev 0');
    assert.equal(row[1], 5, 'display flex -> 5');
    assert.equal(row[2], 3, 'position absolute -> 3');
    assert.equal(row[5], 1, 'overflow-x visible -> 1');
    assert.equal(row[6], 1, 'overflow-y visible -> 1');
    assert.equal(row[81], 1, 'z-index kind integer');
    assert.equal(row[82], 10, 'z-index value 10');
    assert.equal(row[83], 1, 'opacity kind value');
    assert.equal(row[84], 0x3f000000, 'opacity 0.5 f32 bits');
    assert.equal(row[84], 1056964608);
    close(readF32(row, 84), 0.5, 1e-6, 'opacity f32 decode');
    for (const idx of [101, 102, 103, 104]) {
      close(readF32(row, idx), 25, 1e-4, `border-radius word ${idx} (25% of 100px)`);
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Adapter: translate / rotate with exact visual box boundaries
// ---------------------------------------------------------------------------

test('M70 adapter translate(50px,30px) moves the hit box; rotate(90deg) with px origin maps to exact quad', () => {
  const adapter = makeAdapter();
  try {
    // translate: layout [100,180)x[100,140) -> visual [150,230)x[130,170).
    const s = makeScene();
    s.d.body.innerHTML = '<div id="under"></div><div id="btn"></div>';
    const under = s.d.getElementById('under');
    const btn = s.d.getElementById('btn');
    s.set(under, 0, 0, 800, 600);
    s.set(btn, 100, 100, 80, 40);
    s.style(btn, { transform: 'translate(50px, 30px)' });
    assert.equal(hitId(adapter, s, 170, 145), 'btn', 'visual box center hits');
    assert.equal(hitId(adapter, s, 150, 130), 'btn', 'visual top-left corner is closed');
    assert.equal(hitId(adapter, s, 229.999, 169.999), 'btn', 'half-open bottom-right interior hits');
    assert.equal(hitId(adapter, s, 230, 145), 'under', 'visual right edge is open');
    assert.equal(hitId(adapter, s, 170, 170), 'under', 'visual bottom edge is open');
    assert.equal(hitId(adapter, s, 149.9, 145), 'under', 'left of visual box misses');
    assert.equal(hitId(adapter, s, 120, 115), 'under', 'pre-transform layout center misses');
    assert.deepEqual(hitPathIds(adapter, s, 170, 145), ['HTML', 'BODY', 'btn']);

    // rotate(90deg) with origin '100px 20px' on box [0,100)x[0,50):
    // cx=100, cy=20, M=[0,1,-1,0,0,0] -> D=[0,1,-1,0,120,-80] (tx'=100+20=120, ty'=20-100=-80).
    // Local corners -> visual: (0,0)->(120,-80); (100,0)->(120,20); (100,50)->(70,20); (0,50)->(70,-80).
    // Visual rect is [70,120] x [-80,20] with local left/top closed and local right/bottom open.
    const s2 = makeScene();
    s2.d.body.innerHTML = '<div id="under"></div><div id="rot"></div>';
    const under2 = s2.d.getElementById('under');
    const rot = s2.d.getElementById('rot');
    s2.set(under2, -200, -200, 800, 600);
    s2.set(rot, 0, 0, 100, 50);
    s2.style(rot, { transform: 'rotate(90deg)', transformOrigin: '100px 20px' });
    assert.equal(hitId(adapter, s2, 120, -80), 'rot', 'local (0,0) maps to closed corner (120,-80)');
    assert.equal(hitId(adapter, s2, 119.999, -79.999), 'rot', 'inside near closed corner hits');
    assert.equal(hitId(adapter, s2, 100, -30), 'rot', 'center of visual quad hits');
    assert.equal(hitId(adapter, s2, 70, 20), 'under', 'local (100,50) is half-open -> miss');
    assert.equal(hitId(adapter, s2, 120, 20), 'under', 'local (100,0) right edge is open -> miss');
    assert.equal(hitId(adapter, s2, 70, -80), 'under', 'local (0,50) bottom edge is open -> miss');
    assert.equal(hitId(adapter, s2, 70.001, 19.999), 'rot', 'just inside open edges hits');
    assert.equal(hitId(adapter, s2, 119.999, 19.999), 'rot', 'local (100,50)-epsilon inside hits');
    assert.equal(hitId(adapter, s2, 120.001, -80), 'under', 'beyond closed right edge misses');
  } finally {
    adapter.dispose();
  }
});

test('M70 adapter rotate(45deg) origin 0 0 exact quad with computed inverse coordinates', () => {
  const adapter = makeAdapter();
  try {
    const s = makeScene();
    s.d.body.innerHTML = '<div id="under"></div><div id="dial"></div>';
    const under = s.d.getElementById('under');
    const dial = s.d.getElementById('dial');
    s.set(under, -200, -200, 800, 600);
    s.set(dial, 100, 100, 80, 40);
    s.style(dial, { transform: 'rotate(45deg)', transformOrigin: '0 0' });
    // D = T(100,100) * R45 * T(-100,-100), cos=sin=0.7071067811865476:
    // a=c=0.7071067811865476, b=0.7071067811865475, c=-0.7071067811865475,
    // tx' = 100 - 0.70710678*100 + 0.70710678*100 = 100
    // ty' = 100 - 0.70710678*100 - 0.70710678*100 = -41.42135623730951
    // Inverse: localX = 0.70710678*x + 0.70710678*y - 41.42135624,
    //          localY = -0.70710678*x + 0.70710678*y + 100.
    // Visual corners: (100,100) (156.5685,156.5685) (128.2843,184.8528) (71.7157,128.2843).
    assert.equal(hitId(adapter, s, 100, 100), 'dial', 'pivot corner is the closed local top-left');
    assert.equal(hitId(adapter, s, 99.999, 100.001), 'dial', 'inside near pivot corner');
    assert.equal(hitId(adapter, s, 100.001, 99.999), 'under', 'outside near pivot corner');
    assert.equal(hitId(adapter, s, 156.56, 156.56), 'dial', 'inside near TR corner (local ~179.988,100)');
    assert.equal(hitId(adapter, s, 156.57, 156.57), 'under', 'past TR corner (local x > 180)');
    assert.equal(hitId(adapter, s, 71.72, 128.28), 'dial', 'inside near BL corner');
    assert.equal(hitId(adapter, s, 71.71, 128.29), 'under', 'outside near BL corner');
    assert.equal(hitId(adapter, s, 128, 128), 'dial', 'inside rotated quad');
    assert.equal(hitId(adapter, s, 129, 129), 'dial', 'inside rotated quad diagonal');
    assert.equal(hitId(adapter, s, 129, 128), 'under', 'AABB corner (129,128) is outside the rotated quad');
    assert.equal(hitId(adapter, s, 128, 129), 'dial', 'inside on the other diagonal side');
    // Point (140,120) inverse-maps to local (142.4264, 85.8579): y < 100 -> outside.
    const invX = Math.SQRT1_2 * 140 + Math.SQRT1_2 * 120 - 41.42135623730951;
    const invY = -Math.SQRT1_2 * 140 + Math.SQRT1_2 * 120 + 100;
    close(invX, 142.4264, 1e-3, 'computed inverse local x for (140,120)');
    close(invY, 85.8579, 1e-3, 'computed inverse local y for (140,120)');
    assert.equal(hitId(adapter, s, 140, 120), 'under', 'layout center maps above the box');
  } finally {
    adapter.dispose();
  }
});

test('M70 adapter scale(2) default center and explicit origins enlarge/hold the exact box', () => {
  const adapter = makeAdapter();
  try {
    // Default origin 50% 50% on layout [100,140)x[100,120), center (120,110):
    // scale(2) about center -> [80,160)x[90,130).
    const s = makeScene();
    s.d.body.innerHTML = '<div id="under"></div><div id="pop"></div>';
    const under = s.d.getElementById('under');
    const pop = s.d.getElementById('pop');
    s.set(under, 0, 0, 800, 600);
    s.set(pop, 100, 100, 40, 20);
    s.style(pop, { transform: 'scale(2)' });
    assert.equal(hitId(adapter, s, 80, 90), 'pop', 'enlarged top-left corner is closed');
    assert.equal(hitId(adapter, s, 79.99, 90), 'under', 'left of enlarged box misses');
    assert.equal(hitId(adapter, s, 160, 90), 'under', 'enlarged right edge is open');
    assert.equal(hitId(adapter, s, 159.99, 129.99), 'pop', 'enlarged bottom-right interior hits');
    assert.equal(hitId(adapter, s, 120, 130), 'under', 'enlarged bottom edge is open');
    assert.equal(hitId(adapter, s, 120, 129.99), 'pop');
    assert.equal(hitId(adapter, s, 100, 110), 'pop', 'old layout box still inside enlarged box');
    assert.equal(hitId(adapter, s, 140, 110), 'pop');

    // Explicit origin '0 0': [100,180)x[100,140).
    s.style(pop, { transform: 'scale(2)', transformOrigin: '0 0' });
    assert.equal(hitId(adapter, s, 100, 100), 'pop', 'top-left origin pivot corner hits');
    assert.equal(hitId(adapter, s, 99.9, 100), 'under', 'no expansion left of origin 0 0');
    assert.equal(hitId(adapter, s, 179.9, 139.9), 'pop');
    assert.equal(hitId(adapter, s, 180, 100), 'under', 'scaled right edge open');

    // Explicit origin 'right bottom' = (140,120): x'=2x-140, y'=2y-120 -> [60,140)x[80,120).
    s.style(pop, { transform: 'scale(2)', transformOrigin: 'right bottom' });
    assert.equal(hitId(adapter, s, 61, 81), 'pop');
    assert.equal(hitId(adapter, s, 59.9, 81), 'under', 'no expansion past bottom-right pivot');
    assert.equal(hitId(adapter, s, 139.9, 119.9), 'pop');
    assert.equal(hitId(adapter, s, 140, 81), 'under', 'scaled right edge open');
    assert.equal(hitId(adapter, s, 61, 79.9), 'under', 'scaled top edge open');
  } finally {
    adapter.dispose();
  }
});

test('M70 adapter skewX / skewY / matrix array exact shear mapping with computed inverse coordinates', () => {
  const adapter = makeAdapter();
  try {
    // skewX(45deg) on [0,100)x[0,50), center (50,25): x' = x + (y - 25), y' = y.
    // Visual quad: TL(-25,0) TR(75,0) BR(125,50) BL(25,50).
    const s = makeScene();
    s.d.body.innerHTML = '<div id="under"></div><div id="sk"></div>';
    const under = s.d.getElementById('under');
    const sk = s.d.getElementById('sk');
    s.set(under, -300, -300, 900, 900);
    s.set(sk, 0, 0, 100, 50);
    s.style(sk, { transform: 'skewX(45deg)' });
    assert.equal(hitId(adapter, s, -25, 0), 'sk', 'TL corner (-25,0) closed');
    assert.equal(hitId(adapter, s, -24.99, 0.01), 'sk', 'inside near TL');
    assert.equal(hitId(adapter, s, -25.01, 0.01), 'under', 'outside near TL');
    assert.equal(hitId(adapter, s, 75, 0), 'under', 'TR corner x=75 maps to local x=100 (open)');
    assert.equal(hitId(adapter, s, 74.99, 0.01), 'sk');
    assert.equal(hitId(adapter, s, 125, 50), 'under', 'BR corner maps to local bottom (open)');
    assert.equal(hitId(adapter, s, 124.99, 49.99), 'sk');
    assert.equal(hitId(adapter, s, 25, 50), 'under', 'BL corner maps to local bottom (open)');
    assert.equal(hitId(adapter, s, 25.01, 49.99), 'sk');
    assert.equal(hitId(adapter, s, 0, 25), 'sk', 'origin row y=25 is unshifted');
    assert.equal(hitId(adapter, s, 100, 25), 'under', 'origin row right edge open');
    assert.equal(hitId(adapter, s, 90, 5), 'under', 'top-right cut by shear misses');
    assert.equal(hitId(adapter, s, 110, 45), 'sk', 'bottom edge sheared right hits');
    assert.equal(hitId(adapter, s, 10, 45), 'under', 'bottom-left cut by shear misses');
    assert.equal(hitId(adapter, s, -20, 25), 'under', 'origin row left of box misses');
    assert.equal(hitId(adapter, s, -20, 2), 'sk', 'near TL corner left of layout box hits via shear');

    // skewY(45deg): x' = x, y' = y + (x - 50).
    s.style(sk, { transform: 'skewY(45deg)' });
    assert.equal(hitId(adapter, s, 50, 25), 'sk', 'center stays on axis');
    assert.equal(hitId(adapter, s, 90, 55), 'sk', 'right side sheared down hits');
    assert.equal(hitId(adapter, s, 90, 10), 'under', 'right-top cut misses');
    assert.equal(hitId(adapter, s, 10, 0), 'sk', 'left side sheared up hits (local y=40)');
    assert.equal(hitId(adapter, s, 10, 45), 'under', 'left-bottom cut misses');

    // matrix(1,0,1,1,10,20) on [50,90)x[50,70), center (70,60):
    // tx' = 10 + 70 - 1*70 - 1*60 = -50; ty' = 20 + 60 - 0*70 - 1*60 = 20 -> D=[1,0,1,1,-50,20].
    // Inverse: localX = x - y + 70; localY = y - 20.
    // Visual corners: TL(50,70) TR(90,70) BR(110,90) BL(70,90).
    s.style(sk, { transform: [1, 0, 1, 1, 10, 20] });
    s.set(sk, 50, 50, 40, 20);
    assert.equal(hitId(adapter, s, 50, 70), 'sk', 'TL corner closed');
    assert.equal(hitId(adapter, s, 49.99, 70), 'under', 'left of TL misses');
    assert.equal(hitId(adapter, s, 50, 69.99), 'under', 'above TL misses');
    assert.equal(hitId(adapter, s, 90, 70), 'under', 'TR corner maps to local x=90 (open)');
    assert.equal(hitId(adapter, s, 89.99, 70), 'sk');
    assert.equal(hitId(adapter, s, 110, 90), 'under', 'BR corner maps to local y=70 (open)');
    assert.equal(hitId(adapter, s, 70, 90), 'under', 'BL corner maps to local x=50, y=70 (open)');
    assert.equal(hitId(adapter, s, 70.01, 89.99), 'sk');
    assert.equal(hitId(adapter, s, 60, 80), 'sk');
    assert.equal(hitId(adapter, s, 100, 80), 'under', 'top-right cut by shear misses');
    assert.equal(hitId(adapter, s, 70, 80), 'sk');
    assert.equal(hitId(adapter, s, 52, 88), 'under', 'bottom-left cut by shear misses');
    assert.equal(hitId(adapter, s, 105, 88), 'sk', 'bottom-right sheared interior hits');
    // Computed inverse local coordinates for (105,88): (87, 68), inside [50,90)x[50,70).
    const localX = 105 - 88 + 70;
    const localY = 88 - 20;
    close(localX, 87, 1e-6);
    close(localY, 68, 1e-6);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Adapter: localMatrix scene-graph chains and descendant own transforms
// ---------------------------------------------------------------------------

test('M70 adapter localMatrix composes world = parentLocal * ownLocal (scale2 then translate(50,30))', () => {
  const adapter = makeAdapter();
  try {
    const s = makeScene();
    s.d.body.innerHTML = '<div id="rootM"><div id="midM"><span id="leaf"></span></div></div>';
    const rootM = s.d.getElementById('rootM');
    const midM = s.d.getElementById('midM');
    const leaf = s.d.getElementById('leaf');
    // root localMatrix scale(2) = [2,0,0,2,0,0]; mid localMatrix translate(50,30) = [1,0,0,1,50,30].
    // world = scale2 * translate = [2,0,0,2,100,60] -> (x,y) -> (2x+100, 2y+60).
    // leaf raw box [10,30)x[10,20) -> visual [120,160)x[80,100).
    s.set(rootM, 0, 0, 100, 100, { localMatrix: [2, 0, 0, 2, 0, 0] });
    s.set(midM, 0, 0, 60, 60, { localMatrix: [1, 0, 0, 1, 50, 30] });
    s.set(leaf, 10, 10, 20, 10);
    assert.equal(hitId(adapter, s, 130, 90), 'leaf', 'leaf visual center hits');
    assert.equal(hitId(adapter, s, 120, 80), 'leaf', 'leaf visual top-left closed');
    assert.equal(hitId(adapter, s, 159.9, 99.9), 'leaf', 'leaf visual bottom-right interior');
    assert.equal(hitId(adapter, s, 160, 90), 'midM', 'leaf right edge open -> falls through to midM');
    assert.equal(hitId(adapter, s, 120, 100), 'midM', 'leaf bottom edge open -> falls through to midM');
    assert.equal(hitId(adapter, s, 119.9, 90), 'midM', 'left of leaf hits midM');
    assert.equal(hitId(adapter, s, 90, 60), 'rootM', 'wrong multiplication order point (90,60) hits rootM');
    assert.equal(hitId(adapter, s, 70, 50), 'rootM', 'alternate wrong-order point misses leaf');
    assert.deepEqual(hitPathIds(adapter, s, 130, 90), ['HTML', 'BODY', 'rootM', 'midM', 'leaf']);

    // Single-level ancestor localMatrix translate(100,0) + descendant own scale(2):
    // parent box [0,200)^2; child layout [20,40)^2 center (30,30) -> moved to (130,30)
    // by the ancestor chain; scale(2) in parent-local space about (130,30) maps raw
    // [20,40)^2 to [110,150)x[10,50).
    const s2 = makeScene();
    s2.d.body.innerHTML = '<div id="p"><div id="c"></div></div>';
    const p = s2.d.getElementById('p');
    const c = s2.d.getElementById('c');
    s2.set(p, 0, 0, 200, 200, { localMatrix: [1, 0, 0, 1, 100, 0] });
    s2.set(c, 20, 20, 20, 20);
    s2.style(c, { transform: 'scale(2)' });
    assert.equal(hitId(adapter, s2, 115, 15), 'c', 'inside scaled child beyond translated-only bounds');
    assert.equal(hitId(adapter, s2, 145, 45), 'c', 'scaled child bottom-right interior');
    assert.equal(hitId(adapter, s2, 109, 30), 'p', 'outside scaled child hits translated parent');
    assert.equal(hitId(adapter, s2, 30, 30), null, 'untransformed layout position misses both');
    assert.equal(hitId(adapter, s2, 149.9, 49.9), 'c');
    assert.equal(hitId(adapter, s2, 150, 30), 'p', 'scaled child right edge open');
  } finally {
    adapter.dispose();
  }
});

test('M70 adapter singular transform scale(0) is unhittable and falls through', () => {
  const adapter = makeAdapter();
  try {
    for (const carrier of [{ transform: 'scale(0)' }, { localMatrix: [0, 0, 0, 0, 0, 0] }]) {
      const s = makeScene();
      s.d.body.innerHTML = '<div id="under"></div><div id="flat"></div>';
      const under = s.d.getElementById('under');
      const flat = s.d.getElementById('flat');
      s.set(under, 0, 0, 100, 100);
      s.set(flat, 0, 0, 100, 100, carrier);
      assert.equal(hitId(adapter, s, 50, 50), 'under', `singular carrier ${JSON.stringify(carrier)} falls through`);
      assert.deepEqual(hitAllIds(adapter, s, 50, 50), ['under']);
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Adapter: border-radius, clipRect, overflow, pointer-events/visibility
// ---------------------------------------------------------------------------

test('M70 adapter rounded rects use exact CSS corner geometry (square px, overlap scaling, rotated local space)', () => {
  const adapter = makeAdapter();
  try {
    const s = makeScene();
    s.d.body.innerHTML = [
      '<div id="under"></div>',
      '<div id="r30"></div>',
      '<div id="over80"></div>',
      '<div id="tilted"></div>',
      '<div id="movedRound"></div>',
    ].join('');
    const under = s.d.getElementById('under');
    const r30 = s.d.getElementById('r30');
    const over80 = s.d.getElementById('over80');
    const tilted = s.d.getElementById('tilted');
    const movedRound = s.d.getElementById('movedRound');
    s.set(under, -500, -500, 2000, 2000);

    // 30px radius on 100x100 at (0,0): TL corner center (30,30).
    // (5,5): dx=-25/30, dy=-25/30 -> 0.694+0.694=1.389 > 1 -> miss.
    // (12,12): dx=-18/30=-0.6 -> 0.36+0.36=0.72 <= 1 -> hit.
    s.set(r30, 0, 0, 100, 100);
    s.style(r30, { borderRadius: '30px' });
    assert.equal(hitId(adapter, s, 5, 5), 'under', 'r30 cuts (5,5)');
    assert.equal(hitId(adapter, s, 12, 12), 'r30', 'r30 includes (12,12)');
    assert.equal(hitId(adapter, s, 50, 50), 'r30');
    assert.equal(hitId(adapter, s, 50, 1), 'r30', 'top straight edge between corners hits');
    assert.equal(hitId(adapter, s, 95, 95), 'under', 'r30 cuts bottom-right (95,95)');
    assert.equal(hitId(adapter, s, 88, 88), 'r30', 'r30 includes (88,88)');

    // 80px radius on 100x100: global overlap factor f = 100/(80+80) = 0.625
    // -> all four radii scale to 50px. TL center (50,50):
    // (12,12): dx=-38/50=-0.76 -> 0.5776+0.5776=1.1552 > 1 -> miss;
    // (49,49): dx=-1/50 -> 0.0004+0.0004 <= 1 -> hit.
    s.set(over80, 0, 200, 100, 100);
    s.style(over80, { borderRadius: '80px' });
    assert.equal(hitId(adapter, s, 5, 205), 'under');
    assert.equal(hitId(adapter, s, 12, 212), 'under', 'overlap-scaled 50px radius still excludes (12,12)');
    assert.equal(hitId(adapter, s, 49, 249), 'over80', 'overlap-scaled 50px radius includes (49,49)');
    assert.equal(hitId(adapter, s, 50, 250), 'over80');
    assert.equal(hitId(adapter, s, 88, 288), 'under');
    assert.equal(hitId(adapter, s, 95, 295), 'under');

    // 30px radius + rotate(90deg) on [200,300)x[0,100), center (250,50).
    // Local (5,5) is cut out; local offset (-45,-45) rotated 90deg CW -> (45,-45)
    // -> visual (295,5) must miss. Local (250,50) center hits.
    s.set(tilted, 200, 0, 100, 100);
    s.style(tilted, { borderRadius: '30px', transform: 'rotate(90deg)' });
    assert.equal(hitId(adapter, s, 295, 5), 'under', 'rotated cut-out corner excluded in local coords');
    assert.equal(hitId(adapter, s, 250, 50), 'tilted');
    assert.equal(hitId(adapter, s, 205, 5), 'under', 'visual TL maps to cut-out local BL');
    assert.equal(hitId(adapter, s, 218, 18), 'tilted', 'local interior under rotation hits');
    assert.equal(hitId(adapter, s, 250, 5), 'tilted', 'visual top midpoint maps to local interior');
    assert.equal(hitId(adapter, s, 250, 95), 'tilted', 'visual bottom midpoint maps to local interior');

    // Translated rounded box: layout [600,700)x[0,100), translate(200px,0) -> [800,900)x[0,100).
    s.set(movedRound, 600, 0, 100, 100, { transform: 'translate(200px, 0px)' });
    s.style(movedRound, { borderRadius: '30px' });
    assert.equal(hitId(adapter, s, 805, 5), 'under', 'translated rounded corner cut-out');
    assert.equal(hitId(adapter, s, 812, 12), 'movedRound');
    assert.equal(hitId(adapter, s, 605, 5), 'under', 'original untranslated position misses');
    assert.equal(hitId(adapter, s, 810, 10), 'movedRound');
    assert.equal(hitId(adapter, s, 880, 80), 'movedRound');
  } finally {
    adapter.dispose();
  }
});

test('M70 adapter clipRect and overflow:hidden clip transformed descendants; pointer-events/visibility/display stay intact', () => {
  const adapter = makeAdapter();
  try {
    // clipRect [0,300,40,80] on box [0,80)x[300,380) translated by (100,0):
    // clip visual AABB [100,140)x[300,380), box visual [100,180)x[300,380).
    const s = makeScene();
    s.d.body.innerHTML = '<div id="under"></div><div id="cb"></div>';
    const under = s.d.getElementById('under');
    const cb = s.d.getElementById('cb');
    s.set(under, 0, 0, 800, 600);
    s.set(cb, 0, 300, 80, 80, { clipRect: [0, 300, 40, 80], transform: 'translate(100px, 0px)' });
    assert.equal(hitId(adapter, s, 100, 300), 'cb', 'inside translated clip corner');
    assert.equal(hitId(adapter, s, 139.99, 379.99), 'cb', 'clip bottom-right interior');
    assert.equal(hitId(adapter, s, 140, 320), 'under', 'clip right edge open');
    assert.equal(hitId(adapter, s, 150, 320), 'under', 'inside box but outside clip');
    assert.equal(hitId(adapter, s, 99.99, 320), 'under', 'left of translated clip');
    assert.equal(hitId(adapter, s, 120, 380), 'under', 'clip bottom edge open');
    assert.equal(hitId(adapter, s, 120, 299.99), 'under', 'above clip top');

    // overflow:hidden clipper [200,300)x[200,300); kid [200,300)x[200,300) translated
    // by (150,0) -> visual [350,450)x[200,300), fully outside untransformed clipper.
    const s2 = makeScene();
    s2.d.body.innerHTML = '<div id="under"></div><div id="clipper"><div id="kid"></div></div>';
    const under2 = s2.d.getElementById('under');
    const clipper = s2.d.getElementById('clipper');
    const kid = s2.d.getElementById('kid');
    s2.set(under2, 0, 0, 800, 600);
    s2.set(clipper, 200, 200, 100, 100);
    s2.style(clipper, { overflow: 'hidden' });
    s2.set(kid, 200, 200, 100, 100, { transform: 'translate(150px, 0px)' });
    assert.equal(hitId(adapter, s2, 360, 250), 'under', 'translated kid clipped out by untransformed ancestor');
    assert.equal(hitId(adapter, s2, 350, 250), 'under');
    assert.equal(hitId(adapter, s2, 300, 250), 'under', 'clipper right edge open');
    assert.equal(hitId(adapter, s2, 299.99, 299.99), 'clipper', 'inside clipper and untransformed kid');
    assert.equal(hitId(adapter, s2, 210, 250), 'clipper');
    assert.equal(hitId(adapter, s2, 250, 250), 'clipper');
    assert.deepEqual(hitPathIds(adapter, s2, 250, 250), ['HTML', 'BODY', 'clipper']);

    // pointer-events / visibility / display:none under transforms.
    const s3 = makeScene();
    s3.d.body.innerHTML = [
      '<div id="under"></div>',
      '<div id="peNone"><span id="peAuto"></span></div>',
      '<div id="visHidden"><span id="visShown"></span></div>',
      '<div id="gone"></div>',
    ].join('');
    const under3 = s3.d.getElementById('under');
    const peNone = s3.d.getElementById('peNone');
    const peAuto = s3.d.getElementById('peAuto');
    const visHidden = s3.d.getElementById('visHidden');
    const visShown = s3.d.getElementById('visShown');
    const gone = s3.d.getElementById('gone');
    s3.set(under3, 0, 0, 600, 600);
    s3.set(peNone, 0, 0, 100, 100);
    s3.style(peNone, { transform: 'translate(100px, 100px)', pointerEvents: 'none' });
    s3.set(peAuto, 0, 0, 30, 30, { transform: 'translate(100px, 100px)' });
    s3.style(peAuto, { pointerEvents: 'auto' });
    assert.equal(hitId(adapter, s3, 50, 50), 'under', 'pe:none old position passes through');
    assert.equal(hitId(adapter, s3, 150, 150), 'under', 'pe:none new position passes through');
    assert.equal(hitId(adapter, s3, 110, 110), 'peAuto', 'explicit auto child hits through none parent');
    assert.equal(hitId(adapter, s3, 10, 10), 'under', 'peAuto old position misses');
    s3.set(visHidden, 300, 0, 100, 100);
    s3.style(visHidden, { transform: 'translate(0px, 100px)', visibility: 'hidden' });
    s3.set(visShown, 300, 0, 30, 30, { transform: 'translate(0px, 100px)' });
    s3.style(visShown, { visibility: 'visible' });
    assert.equal(hitId(adapter, s3, 315, 115), 'visShown', 'explicit visible child hits through hidden parent');
    assert.equal(hitId(adapter, s3, 350, 10), 'under', 'hidden parent old position excluded');
    assert.equal(hitId(adapter, s3, 350, 115), 'under', 'hidden parent body excluded');
    s3.set(gone, 400, 400, 50, 50, { localMatrix: [1, 0, 0, 1, 20, 20] });
    s3.style(gone, { display: 'none' });
    assert.equal(hitId(adapter, s3, 430, 430), 'under', 'display:none prunes transformed subtree');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. Adapter: z-order stacking precedence
// ---------------------------------------------------------------------------

test('M70 adapter z-order layers: negative z < normal flow < positive z, DOM order ties', () => {
  const adapter = makeAdapter();
  try {
    // negative z-index context is painted under normal flow.
    {
      const s = makeScene();
      s.d.body.innerHTML = '<div id="neg"></div><div id="flow"></div>';
      const neg = s.d.getElementById('neg');
      const flow = s.d.getElementById('flow');
      s.set(neg, 0, 0, 100, 100);
      s.set(flow, 0, 0, 100, 100);
      s.style(neg, { position: 'absolute', zIndex: -1 });
      s.style(flow, { position: 'relative' });
      assert.equal(hitId(adapter, s, 50, 50), 'flow');
      assert.deepEqual(hitAllIds(adapter, s, 50, 50), ['flow', 'neg']);
    }
    // positive z-index context hoists above later normal-flow siblings.
    {
      const s = makeScene();
      s.d.body.innerHTML = '<div id="pos"></div><div id="later"></div>';
      const pos = s.d.getElementById('pos');
      const later = s.d.getElementById('later');
      s.set(pos, 0, 0, 100, 100);
      s.set(later, 0, 0, 100, 100);
      s.style(pos, { position: 'absolute', zIndex: 1 });
      assert.equal(hitId(adapter, s, 50, 50), 'pos');
      assert.deepEqual(hitAllIds(adapter, s, 50, 50), ['pos', 'later']);
    }
    // equal z-index: preorder DOM order breaks the tie (later wins).
    {
      const s = makeScene();
      s.d.body.innerHTML = '<div id="first"></div><div id="second"></div>';
      const first = s.d.getElementById('first');
      const second = s.d.getElementById('second');
      s.set(first, 0, 0, 100, 100);
      s.set(second, 0, 0, 100, 100);
      s.style(first, { position: 'absolute', zIndex: 3 });
      s.style(second, { position: 'absolute', zIndex: 3 });
      assert.equal(hitId(adapter, s, 50, 50), 'second');
      assert.deepEqual(hitAllIds(adapter, s, 50, 50), ['second', 'first']);
    }
    // four layers in one scene: pos z=2 > posLow z=1 > flow > neg z=-1.
    {
      const s = makeScene();
      s.d.body.innerHTML = '<div id="neg"></div><div id="flow"></div><div id="pos"></div><div id="posLow"></div>';
      const neg = s.d.getElementById('neg');
      const flow = s.d.getElementById('flow');
      const pos = s.d.getElementById('pos');
      const posLow = s.d.getElementById('posLow');
      for (const n of [neg, flow, pos, posLow]) s.set(n, 0, 0, 100, 100);
      s.style(neg, { position: 'absolute', zIndex: -1 });
      s.style(flow, { position: 'relative' });
      s.style(pos, { position: 'absolute', zIndex: 2 });
      s.style(posLow, { position: 'absolute', zIndex: 1 });
      assert.equal(hitId(adapter, s, 10, 10), 'pos');
      assert.deepEqual(hitAllIds(adapter, s, 10, 10), ['pos', 'posLow', 'flow', 'neg']);
    }
    // missing position keeps legacy z-index applicability (no explicit static).
    {
      const s = makeScene();
      s.d.body.innerHTML = '<div id="x"></div><div id="y"></div>';
      const x = s.d.getElementById('x');
      const y = s.d.getElementById('y');
      s.set(x, 0, 0, 100, 100);
      s.set(y, 0, 0, 100, 100);
      s.style(x, { zIndex: 5 });
      s.style(y, { position: 'absolute' });
      assert.equal(hitId(adapter, s, 10, 10), 'x');
    }
  } finally {
    adapter.dispose();
  }
});

test('M70 adapter stacking contexts isolate descendants: opacity, transform, isolation, StyleRecord transform-ref', () => {
  const adapter = makeAdapter();
  try {
    const build = () => {
      const s = makeScene();
      s.d.body.innerHTML = '<div id="p"><div id="c"></div></div><div id="s"></div>';
      const p = s.d.getElementById('p');
      const c = s.d.getElementById('c');
      const sib = s.d.getElementById('s');
      for (const n of [p, c, sib]) s.set(n, 0, 0, 100, 100);
      s.style(c, { position: 'absolute', zIndex: 999 });
      s.style(sib, { position: 'absolute', zIndex: 2 });
      return { s, p, c, sib };
    };
    // opacity < 1 forms a stacking context: subtree keyed at parent key, sibling z=2 wins.
    {
      const { s, p } = build();
      s.style(p, { opacity: 0.5 });
      assert.equal(hitId(adapter, s, 10, 10), 's', 'opacity 0.5 isolates child z=999 under sibling z=2');
      assert.deepEqual(hitAllIds(adapter, s, 10, 10), ['s', 'c', 'p']);
      s.style(p, { opacity: 1 });
      assert.equal(hitId(adapter, s, 10, 10), 'c', 'opacity 1 does not form a context; child z=999 hoists');
      assert.deepEqual(hitAllIds(adapter, s, 10, 10), ['c', 's', 'p']);
    }
    // non-identity transform forms a context; none / identity does not.
    {
      const { s, p } = build();
      s.style(p, { transform: 'translate(5px, 0px)' });
      assert.equal(hitId(adapter, s, 10, 10), 's', 'translated parent isolates subtree');
      assert.deepEqual(hitAllIds(adapter, s, 10, 10), ['s', 'c', 'p']);
      s.style(p, { transform: 'none' });
      assert.equal(hitId(adapter, s, 10, 10), 'c', 'transform none does not form a context');
      s.style(p, { transform: 'matrix(1, 0, 0, 1, 0, 0)' });
      assert.equal(hitId(adapter, s, 10, 10), 'c', 'identity matrix does not form a context');
    }
    // isolation: isolate forms a context; auto does not.
    {
      const { s, p } = build();
      s.style(p, { isolation: 'isolate' });
      assert.equal(hitId(adapter, s, 10, 10), 's', 'isolation isolate isolates subtree');
      assert.deepEqual(hitAllIds(adapter, s, 10, 10), ['s', 'c', 'p']);
      s.style(p, { isolation: 'auto' });
      assert.equal(hitId(adapter, s, 10, 10), 'c');
    }
    // StyleRecord v2 word 110 transform-ref (non-zero, not AUX_NONE) is a context marker.
    {
      const { s, p } = build();
      const rec = encodeStyleRecordV2({ display: 'block' });
      rec[STYLE_V2_SIDE_REF.transformTableId] = 1;
      s.style(p, rec);
      assert.equal(hitId(adapter, s, 10, 10), 's', 'v2 transform-ref isolates subtree');
      assert.deepEqual(hitAllIds(adapter, s, 10, 10), ['s', 'c', 'p']);
    }
  } finally {
    adapter.dispose();
  }
});

test('M70 adapter static z-index ignored in block container, honored for flex/grid items', () => {
  const adapter = makeAdapter();
  try {
    const build = (parentDisplay) => {
      const s = makeScene();
      s.d.body.innerHTML = '<div id="wrap"><div id="item"></div></div><div id="sib"></div>';
      const wrap = s.d.getElementById('wrap');
      const item = s.d.getElementById('item');
      const sib = s.d.getElementById('sib');
      s.set(wrap, 0, 0, 100, 100);
      s.set(item, 0, 0, 100, 100);
      s.set(sib, 0, 0, 100, 100);
      s.style(wrap, { display: parentDisplay });
      s.style(item, { position: 'static', zIndex: 5 });
      s.style(sib, { position: 'absolute', zIndex: 1 });
      return s;
    };
    // block parent: static child z=5 is ignored -> later absolute sibling z=1 wins.
    const block = build('block');
    assert.equal(hitId(adapter, block, 10, 10), 'sib');
    assert.deepEqual(hitAllIds(adapter, block, 10, 10), ['sib', 'item', 'wrap']);
    // flex parent: static child is a flex item -> z=5 applies -> item wins.
    const flex = build('flex');
    assert.equal(hitId(adapter, flex, 10, 10), 'item');
    assert.deepEqual(hitAllIds(adapter, flex, 10, 10), ['item', 'sib', 'wrap']);
    // grid and inline-grid parents likewise honor static child z-index.
    for (const display of ['grid', 'inline-grid']) {
      const s = build(display);
      assert.equal(hitId(adapter, s, 10, 10), 'item', `${display} parent honors static z-index`);
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. Direct wasm export calls: transform row composition (percent translate,
//    pctH cross-axis, baked shift, origin unit tokens, unresolved fallback)
// ---------------------------------------------------------------------------

test('M70 raw kernel transform rows: percent translation, cross-axis pctH and baked shift', () => {
  const ex = BASE_EXPORTS;
  // pctW [50,25] on box [10,210)x[20,100): tx = 50*200/100 = 100, ty = 25*200/100 = 50
  // -> visual [110,310)x[70,150).
  const pct = runRawScene({
    box: { x: 10, y: 20, w: 200, h: 80 },
    transform: {
      matrix: [1, 0, 0, 1, 0, 0],
      pctW: [50, 25],
      pctH: [0, 0],
      flags: 1,
      originX: { unit: 3, value: 0 },
      originY: { unit: 3, value: 0 },
    },
  }, [
    [110, 70], [109.9, 70], [110, 69.9],
    [309.9, 149.9], [310, 70], [110, 150], [200, 100],
  ]);
  assert.deepEqual(pct.map((r) => r.status), [0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(pct.map((r) => r.hits), [[0], [], [], [0], [], [], [0]]);
  assert.deepEqual(pct.map((r) => r.path), [[0], [], [], [0], [], [], [0]]);

  // pctH [25,50] cross-axis coefficients on box 200x80: tx = 25*80/100 = 20,
  // ty = 50*80/100 = 40 -> visual [30,230)x[60,140).
  const cross = runRawScene({
    box: { x: 10, y: 20, w: 200, h: 80 },
    transform: {
      matrix: [1, 0, 0, 1, 0, 0],
      pctW: [0, 0],
      pctH: [25, 50],
      flags: 1,
      originX: { unit: 3, value: 0 },
      originY: { unit: 3, value: 0 },
    },
  }, [[30, 60], [29.9, 60], [229.9, 139.9], [230, 60], [30, 140]]);
  assert.deepEqual(cross.map((r) => r.hits), [[0], [], [0], [], []]);

  // BAKED_SHIFT: box already shifted to [150,250)x[50,150), baked (50,0),
  // matrix translate(10,0), origin 0px 0px. Effective pre-bake box x = 150-50 = 100,
  // then +10 -> visual [110,210)x[50,150).
  const baked = runRawScene({
    box: { x: 150, y: 50, w: 100, h: 100 },
    transform: {
      matrix: [1, 0, 0, 1, 10, 0],
      flags: 3,
      originX: { unit: 1, value: 0 },
      originY: { unit: 1, value: 0 },
      baked: [50, 0],
    },
  }, [[110, 50], [109.9, 50], [209.9, 149.9], [210, 50], [110, 150], [100, 50]]);
  assert.deepEqual(baked.map((r) => r.hits), [[0], [], [0], [], [], []]);

  // Sanity: kernel session is reusable and deterministic across identical runs.
  const again = runRawScene({
    box: { x: 10, y: 20, w: 200, h: 80 },
    transform: {
      matrix: [1, 0, 0, 1, 0, 0],
      pctW: [50, 25],
      pctH: [0, 0],
      flags: 1,
      originX: { unit: 3, value: 0 },
      originY: { unit: 3, value: 0 },
    },
  }, [[110, 70], [109.9, 70], [309.9, 149.9], [310, 70], [110, 150], [200, 100]]);
  assert.deepEqual(again.map((r) => r.hits), [[0], [], [0], [], [], [0]]);
  assert.equal(ex.air_hit_abi_version(), 1);
});

test('M70 raw kernel transform rows: percent origin, start/end keywords, unresolved origin falls back to center', () => {
  // rotate(90deg) M=[0,1,-1,0,0,0], origin 25% 75% on box [100,200)x[50,150):
  // cx = 100 + 0.25*100 = 125, cy = 50 + 0.75*100 = 125.
  // D = [0,1,-1,0, 0+125-(-1)*125=250, 0+125-1*125=0] -> (x,y) -> (250-y, x).
  // Local x in [100,200) -> visual y' in [100,200); local y in [50,150) -> x' in (100,200].
  const pctOrigin = runRawScene({
    box: { x: 100, y: 50, w: 100, h: 100 },
    transform: {
      matrix: [0, 1, -1, 0, 0, 0],
      flags: 1,
      originX: { unit: 2, value: 25 },
      originY: { unit: 2, value: 75 },
    },
  }, [
    [200, 150], [200.001, 150], [100.001, 150], [100, 150],
    [150, 100], [150, 99.999], [150, 199.999], [150, 200],
    [150, 150], [200, 250],
  ]);
  assert.deepEqual(pctOrigin.map((r) => r.status), new Array(10).fill(0));
  assert.deepEqual(pctOrigin.map((r) => r.hits), [
    [0], [], [0], [], [0], [], [0], [], [0], [],
  ]);

  // Origin start/end keywords: originX start (unit 4) = 0px, originY end (unit 5) = 100px
  // -> left bottom (100,150). D=[0,1,-1,0,250,50] -> (x,y) -> (250-y, x+50).
  // Local x in [100,200) -> y' in [150,250); local y in [50,150) -> x' in (100,200].
  const startEnd = runRawScene({
    box: { x: 100, y: 50, w: 100, h: 100 },
    transform: {
      matrix: [0, 1, -1, 0, 0, 0],
      flags: 1,
      originX: { unit: 4, value: 0 },
      originY: { unit: 5, value: 0 },
    },
  }, [
    [200, 150], [200.001, 150], [100.001, 150], [100, 150],
    [150, 149.999], [150, 150], [150, 249.999], [150, 250],
    [150, 200], [150, 250],
  ]);
  assert.deepEqual(startEnd.map((r) => r.hits), [
    [0], [], [0], [], [], [0], [0], [], [0], [],
  ]);

  // Unresolved origin units (6) fall back to center (50% 50%) like the hit oracle:
  // box [0,100)x[0,50), center (50,25), D=[0,1,-1,0,75,-25] -> (x,y) -> (75-y, x-25).
  // Local x in [0,100) -> y' in [-25,75); local y in [0,50) -> x' in (25,75]
  // (x'=75 is closed at local y=0; x'=25 is open at local y=50).
  const unresolved = runRawScene({
    box: { x: 0, y: 0, w: 100, h: 50 },
    transform: {
      matrix: [0, 1, -1, 0, 0, 0],
      flags: 1,
      originX: { unit: 6, value: 123 },
      originY: { unit: 6, value: 456 },
    },
  }, [
    [75, -25], [74.99, -24.99], [75, 74.999], [75, 75],
    [25, 25], [25.001, 25], [25, -25], [25, 75], [50, 25],
  ]);
  assert.deepEqual(unresolved.map((r) => r.hits), [
    [0], [0], [0], [], [], [0], [], [], [0],
  ]);
});

// ---------------------------------------------------------------------------
// 8. Direct wasm export calls: raw StyleRecord v2 z-order, flex parent, and
//    atomic scene rejection
// ---------------------------------------------------------------------------

function rawStyleRow({ display = 2, position = 0, zIndex = null, opacity = null } = {}) {
  const row = new Uint32Array(HIT1_STYLE_STRIDE_U32);
  row[0] = 0;
  row[1] = display;
  row[2] = position;
  row[5] = 1;
  row[6] = 1;
  if (zIndex !== null) {
    row[81] = 1;
    row[82] = zIndex >>> 0;
  }
  if (opacity !== null) {
    row[83] = 1;
    row[84] = f32Bits(opacity);
  }
  return row;
}

function makeRawZScene({ parentDisplay, childPosition, childZ, sibPosition, sibZ }) {
  // 3 nodes: 0 parent, 1 child, 2 sibling. Node0 has children [1, 2].
  // Layout: header 16; nodes 16..63; children 64..65; boxes 66..113; styles 114..497.
  const total = 16 + 3 * HIT1_NODE_STRIDE_U32 + 2 + 3 * HIT1_BOX_STRIDE_U32 + 3 * HIT1_STYLE_STRIDE_U32;
  const w = new Uint32Array(total);
  w[0] = HIT1_MAGIC;
  w[1] = HIT1_VERSION;
  w[2] = 0;
  w[3] = total;
  w[4] = 3;
  w[5] = 16;
  w[6] = 2;
  w[7] = 64;
  w[8] = 3;
  w[9] = 114;
  w[10] = 3;
  w[11] = 66;
  w[12] = 0;
  w[13] = 0;
  // node 0 (root parent): parent -1, childStart 0, childCount 2, nodeId 0,
  // styleRow 0, boxStart 0, boxCount 1, kind 0, flags 0, transform none.
  w[16] = 0xffffffff;
  w[17] = 0;
  w[18] = 2;
  w[19] = 0;
  w[20] = 0;
  w[21] = 0;
  w[22] = 1;
  w[23] = 0;
  w[24] = 0;
  w[25] = HIT1_AUX_NONE;
  // node 1 (child): parent 0, styleRow 1, boxStart 1, boxCount 1.
  w[32] = 0;
  w[33] = 0;
  w[34] = 0;
  w[35] = 1;
  w[36] = 1;
  w[37] = 1;
  w[38] = 1;
  w[39] = 0;
  w[40] = 0;
  w[41] = HIT1_AUX_NONE;
  // node 2 (sibling): parent 0, styleRow 2, boxStart 2, boxCount 1.
  w[48] = 0;
  w[49] = 0;
  w[50] = 0;
  w[51] = 2;
  w[52] = 2;
  w[53] = 2;
  w[54] = 1;
  w[55] = 0;
  w[56] = 0;
  w[57] = HIT1_AUX_NONE;
  // children CSR
  w[64] = 1;
  w[65] = 2;
  // boxes: 100x100 at (0,0) for all three nodes
  for (let i = 0; i < 3; i += 1) {
    const b = 66 + i * HIT1_BOX_STRIDE_U32;
    w[b] = i;
    w[b + 1] = 0;
    w[b + 2] = 0;
    w[b + 3] = 0;
    w[b + 4] = f32Bits(0);
    w[b + 5] = f32Bits(0);
    w[b + 6] = f32Bits(100);
    w[b + 7] = f32Bits(100);
  }
  // styles: parent (flex/block/grid), child static z, sibling absolute z.
  w.set(rawStyleRow({ display: parentDisplay, position: 1 }), 114);
  w.set(rawStyleRow({ display: 2, position: childPosition, zIndex: childZ }), 242);
  w.set(rawStyleRow({ display: 2, position: sibPosition, zIndex: sibZ }), 370);
  return w;
}

test('M70 raw kernel StyleRecord v2 z-order: z=10 over z=5, flex/grid parent honors static child z', () => {
  const ex = BASE_EXPORTS;
  // Two absolute siblings, DOM order [low z=10, high z=5]: low wins (higher z).
  {
    const total = 16 + 2 * HIT1_NODE_STRIDE_U32 + 2 * HIT1_BOX_STRIDE_U32 + 2 * HIT1_STYLE_STRIDE_U32;
    const w = new Uint32Array(total);
    w[0] = HIT1_MAGIC;
    w[1] = HIT1_VERSION;
    w[2] = 0;
    w[3] = total;
    w[4] = 2;
    w[5] = 16;
    w[6] = 0;
    w[7] = 0;
    w[8] = 2;
    w[9] = 80;
    w[10] = 2;
    w[11] = 48;
    w[12] = 0;
    w[13] = 0;
    for (let i = 0; i < 2; i += 1) {
      const nb = 16 + i * HIT1_NODE_STRIDE_U32;
      w[nb] = 0xffffffff;
      w[nb + 1] = 0;
      w[nb + 2] = 0;
      w[nb + 3] = i;
      w[nb + 4] = i;
      w[nb + 5] = i;
      w[nb + 6] = 1;
      w[nb + 7] = 0;
      w[nb + 8] = 0;
      w[nb + 9] = HIT1_AUX_NONE;
      const bb = 48 + i * HIT1_BOX_STRIDE_U32;
      w[bb] = i;
      w[bb + 1] = 0;
      w[bb + 2] = 0;
      w[bb + 3] = 0;
      w[bb + 4] = f32Bits(0);
      w[bb + 5] = f32Bits(0);
      w[bb + 6] = f32Bits(100);
      w[bb + 7] = f32Bits(100);
    }
    w.set(rawStyleRow({ display: 2, position: 3, zIndex: 10 }), 80);
    w.set(rawStyleRow({ display: 2, position: 3, zIndex: 5 }), 208);
    const handle = ex.air_hit_session_new();
    try {
      const ptr = stageWords(ex, w);
      assert.equal(ex.air_hit_set_scene(handle, ptr, w.length), 0);
      const single = rawHit(ex, handle, 50, 50, 0);
      assert.equal(single.status, 0);
      assert.deepEqual(single.hits, [0], 'z=10 row 0 wins over z=5 row 1');
      assert.deepEqual(single.path, [0]);
      const all = rawHit(ex, handle, 50, 50, 1);
      assert.deepEqual(all.hits, [0, 1], 'collectAll is topmost-first [z=10, z=5]');
    } finally {
      ex.air_hit_session_free(handle);
    }
  }
  // 3-node raw scenes: parent display block/flex/grid; static child z=5 vs sibling z=1.
  const expectations = [
    [2, [2], [2, 1, 0]], // block: static z ignored -> sibling (row 2) wins
    [5, [1], [1, 2, 0]], // flex: static child is a flex item -> child z=5 wins
    [7, [1], [1, 2, 0]], // grid: same
  ];
  for (const [parentDisplay, singleRows, allRows] of expectations) {
    const w = makeRawZScene({
      parentDisplay,
      childPosition: 1,
      childZ: 5,
      sibPosition: 3,
      sibZ: 1,
    });
    const handle = ex.air_hit_session_new();
    try {
      const ptr = stageWords(ex, w);
      assert.equal(ex.air_hit_set_scene(handle, ptr, w.length), 0, `parent display ${parentDisplay} scene accepted`);
      const single = rawHit(ex, handle, 10, 10, 0);
      assert.deepEqual(single.hits, singleRows, `parent display ${parentDisplay} single hit`);
      const all = rawHit(ex, handle, 10, 10, 1);
      assert.deepEqual(all.hits, allRows, `parent display ${parentDisplay} collectAll order`);
    } finally {
      ex.air_hit_session_free(handle);
    }
  }
});

test('M70 raw kernel fails closed with typed statuses and keeps the previous scene on rejection', () => {
  const ex = BASE_EXPORTS;
  const h = ex.air_hit_session_new();
  try {
    assert.equal(ex.air_hit_test(0, 1, 1, 0), HIT_CORE_STATUS.INVALID_HANDLE);
    assert.equal(ex.air_hit_test(h, 1, 1, 0), HIT_CORE_STATUS.NO_SCENE);
    assert.equal(ex.air_hit_test(h, NaN, 1, 0), HIT_CORE_STATUS.NON_FINITE_POINT);
    assert.equal(ex.air_hit_test(h, 1, Infinity, 0), HIT_CORE_STATUS.NON_FINITE_POINT);
    assert.equal(ex.air_hit_test(h, 1, 1, 2), HIT_CORE_STATUS.INVALID_ARGUMENT, 'flags bit1 must be 0');
    assert.equal(ex.air_hit_set_scene(h, 0, 16), HIT_CORE_STATUS.INVALID_ARGUMENT, 'null ptr');

    // Good scene first: 1 node, box [0,100)x[0,50).
    const good = makeRawHit1Scene({ box: { x: 0, y: 0, w: 100, h: 50 }, transform: null });
    let ptr = stageWords(ex, good);
    assert.equal(ex.air_hit_set_scene(h, ptr, good.length), HIT_CORE_STATUS.OK);
    assert.deepEqual(rawHit(ex, h, 10, 10, 0).hits, [0]);
    assert.equal(ex.air_hit_hit_count(h), 1);

    const expectSetStatus = (label, words, status) => {
      const p = stageWords(ex, words);
      assert.equal(ex.air_hit_set_scene(h, p, words.length), status, `${label} status`);
      assert.equal(ex.air_hit_last_status(h), status, `${label} last_status`);
    };

    // Header/section layout failures (13) and magic/version/flags (10/11/12).
    {
      const w = new Uint32Array(8);
      expectSetStatus('truncated 8 words', w, HIT_CORE_STATUS.HIT1_BAD_LAYOUT);
    }
    {
      const w = new Uint32Array(16);
      w[0] = 0x12345678;
      w[1] = 1;
      w[3] = 16;
      expectSetStatus('bad magic', w, HIT_CORE_STATUS.HIT1_BAD_MAGIC);
      w[0] = HIT1_MAGIC;
      w[1] = 2;
      expectSetStatus('bad version', w, HIT_CORE_STATUS.HIT1_BAD_VERSION);
      w[1] = 1;
      w[2] = 0x80000000;
      expectSetStatus('bad header flags', w, HIT_CORE_STATUS.HIT1_BAD_FLAGS);
      w[2] = 0;
      w[3] = 17;
      expectSetStatus('total words mismatch', w, HIT_CORE_STATUS.HIT1_BAD_LAYOUT);
      w[3] = 16;
      w[14] = 1;
      expectSetStatus('reserved header word 14', w, HIT_CORE_STATUS.HIT1_BAD_LAYOUT);
      w[14] = 0;
      w[15] = 1;
      expectSetStatus('reserved header word 15', w, HIT_CORE_STATUS.HIT1_BAD_LAYOUT);
      w[15] = 0;
      w[4] = 1;
      w[5] = 16;
      expectSetStatus('node row out of range', w, HIT_CORE_STATUS.HIT1_BAD_LAYOUT);
    }
    // Box row ownership out of range (14).
    {
      const w = makeRawHit1Scene({ box: { x: 0, y: 0, w: 10, h: 10 }, transform: null });
      w[32] = 1;
      expectSetStatus('box node_row out of range', w, HIT_CORE_STATUS.HIT1_OUT_OF_RANGE);
    }
    // Non-finite box geometry (16).
    {
      const w = makeRawHit1Scene({ box: { x: 0, y: 0, w: 10, h: 10 }, transform: null });
      w[36] = 0x7fc00000;
      expectSetStatus('non-finite box x', w, HIT_CORE_STATUS.HIT1_NON_FINITE_GEOMETRY);
    }
    // Style row: unknown schema rev 4 (15), non-finite radius (16).
    {
      const buildStyleScene = (mutate) => {
        const total = 16 + HIT1_NODE_STRIDE_U32 + HIT1_BOX_STRIDE_U32 + HIT1_STYLE_STRIDE_U32;
        const w = new Uint32Array(total);
        w[0] = HIT1_MAGIC;
        w[1] = HIT1_VERSION;
        w[2] = 0;
        w[3] = total;
        w[4] = 1;
        w[5] = 16;
        w[6] = 0;
        w[7] = 0;
        w[8] = 1;
        w[9] = 48;
        w[10] = 1;
        w[11] = 32;
        w[12] = 0;
        w[13] = 0;
        w[16] = 0xffffffff;
        w[17] = 0;
        w[18] = 0;
        w[19] = 0;
        w[20] = 0;
        w[21] = 0;
        w[22] = 1;
        w[23] = 0;
        w[24] = 0;
        w[25] = HIT1_AUX_NONE;
        w[32] = 0;
        w[33] = 0;
        w[34] = 0;
        w[35] = 0;
        w[36] = f32Bits(0);
        w[37] = f32Bits(0);
        w[38] = f32Bits(100);
        w[39] = f32Bits(50);
        const row = rawStyleRow({ display: 2 });
        mutate(row);
        w.set(row, 48);
        return w;
      };
      expectSetStatus('unknown style schema rev 4', buildStyleScene((r) => { r[0] = 4; }), HIT_CORE_STATUS.HIT1_BAD_ROW);
      expectSetStatus('non-finite border radius', buildStyleScene((r) => { r[101] = 0x7fc00000; }), HIT_CORE_STATUS.HIT1_NON_FINITE_GEOMETRY);
      expectSetStatus('z-index kind 3 invalid', buildStyleScene((r) => { r[81] = 3; }), HIT_CORE_STATUS.HIT1_BAD_ROW);
      expectSetStatus('display code 15 invalid', buildStyleScene((r) => { r[1] = 15; }), HIT_CORE_STATUS.HIT1_BAD_ROW);
    }
    // Transform row decode failures (15 BAD_ROW, 16 NON_FINITE_GEOMETRY).
    {
      const buildTransformScene = (mutate) => {
        const w = makeRawHit1Scene({
          box: { x: 0, y: 0, w: 100, h: 50 },
          transform: {
            matrix: [1, 0, 0, 1, 0, 0],
            flags: 1,
            originX: { unit: 3, value: 0 },
            originY: { unit: 3, value: 0 },
          },
        });
        mutate(w);
        return w;
      };
      expectSetStatus('origin unit 7 invalid', buildTransformScene((w) => { w[48 + 11] = 7; }), HIT_CORE_STATUS.HIT1_BAD_ROW);
      expectSetStatus('transform flags bit 2 invalid', buildTransformScene((w) => { w[48 + 10] = 4; }), HIT_CORE_STATUS.HIT1_BAD_ROW);
      expectSetStatus('reserved transform word 17', buildTransformScene((w) => { w[48 + 17] = 1; }), HIT_CORE_STATUS.HIT1_BAD_ROW);
      expectSetStatus('non-finite matrix entry', buildTransformScene((w) => { w[48] = 0x7f800000; }), HIT_CORE_STATUS.HIT1_NON_FINITE_GEOMETRY);
      expectSetStatus('non-finite origin value', buildTransformScene((w) => { w[48 + 12] = 0x7fc00000; }), HIT_CORE_STATUS.HIT1_NON_FINITE_GEOMETRY);
      expectSetStatus('baked shift with non-identity matrix', buildTransformScene((w) => {
        w[48 + 10] = 3;
        w[48 + 15] = f32Bits(1);
        w[48] = f32Bits(2);
      }), HIT_CORE_STATUS.HIT1_BAD_ROW);
      expectSetStatus('baked shift nonzero without flag', buildTransformScene((w) => {
        w[48 + 15] = f32Bits(5);
      }), HIT_CORE_STATUS.HIT1_BAD_ROW);
    }

    // Atomic rejection: the previously accepted scene is still testable after
    // every rejected set_scene above (rejected blobs never replace the scene).
    const after = rawHit(ex, h, 10, 10, 0);
    assert.equal(after.status, HIT_CORE_STATUS.OK);
    assert.equal(after.lastStatus, HIT_CORE_STATUS.OK);
    assert.deepEqual(after.hits, [0]);
    assert.equal(ex.air_hit_hit_count(h), 1);
    // Explicit bad magic rejection preserves the scene and records status 10.
    {
      const bad = new Uint32Array(16);
      bad[0] = 0xdeadbeef;
      const p = stageWords(ex, bad);
      assert.equal(ex.air_hit_set_scene(h, p, bad.length), HIT_CORE_STATUS.HIT1_BAD_MAGIC);
      assert.equal(ex.air_hit_last_status(h), HIT_CORE_STATUS.HIT1_BAD_MAGIC);
      assert.deepEqual(rawHit(ex, h, 10, 10, 0).hits, [0], 'old scene survives a rejected replacement');
    }
  } finally {
    ex.air_hit_session_free(h);
  }
});

// ---------------------------------------------------------------------------
// 9. Adapter fail-closed paths and fault-injected export wrappers
// ---------------------------------------------------------------------------

function coreWithOverrides(overrides) {
  // WebAssembly exports are non-writable: spread them into a plain object and
  // override the individual functions to fault-inject the adapter.
  const wrappedExports = { ...BASE_EXPORTS, memory: BASE_EXPORTS.memory, ...overrides };
  return {
    exports: wrappedExports,
    memory: BASE_EXPORTS.memory,
    capabilities: BASE_EXPORTS.air_core_capabilities(),
  };
}

test('M70 adapter fault-injected exports fail closed with typed errors (never silent success)', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="x"></div>';
  const x = d.getElementById('x');
  const layout = (n) => (n === x ? { x: 0, y: 0, width: 10, height: 10 } : null);

  const expectAdapterError = (overrides, expectedCode, check = null) => {
    const adapter = createHitCoreAdapter({ core: coreWithOverrides(overrides) });
    try {
      adapter.setScene(d, { getLayoutOf: layout });
      adapter.hitTestDocument({ doc: d, x: 5, y: 5, getLayoutOf: layout });
      assert.fail(`fault ${JSON.stringify(Object.keys(overrides))} must not silently succeed`);
    } catch (err) {
      assert.ok(err instanceof HitCoreAdapterError, `expected HitCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
      assert.equal(err.name, 'HitCoreAdapterError');
      assert.equal(err.code, expectedCode, `code for ${JSON.stringify(Object.keys(overrides))}`);
      assert.equal(err.errorCode, expectedCode);
      if (check) check(err);
    } finally {
      adapter.dispose();
    }
  };

  // air_hit_set_scene returns 15 (HIT1_BAD_ROW) -> SCENE_REJECTED, scene cleared.
  expectAdapterError({ air_hit_set_scene: () => 15 }, HIT_CORE_ADAPTER_ERROR.SCENE_REJECTED, (err) => {
    assert.equal(err.status, 15);
    assert.equal(err.statusName, 'HIT1_BAD_ROW');
    assert.equal(err.exportName, 'air_hit_set_scene');
  });
  // air_hit_test returns 4 (NON_FINITE_POINT) -> TEST_REJECTED.
  expectAdapterError({ air_hit_test: () => 4 }, HIT_CORE_ADAPTER_ERROR.TEST_REJECTED, (err) => {
    assert.equal(err.status, 4);
    assert.equal(err.statusName, 'NON_FINITE_POINT');
    assert.equal(err.exportName, 'air_hit_test');
  });
  // air_hit_test throws -> EXPORT_CALL_FAILED (wrapped typed, not raw error).
  expectAdapterError({ air_hit_test: () => { throw new Error('boom'); } }, HIT_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED, (err) => {
    assert.equal(err.exportName, 'air_hit_test');
    assert.ok(err.cause instanceof Error);
  });
  // air_hit_input_ensure returns null -> STAGING_FAILED.
  expectAdapterError({ air_hit_input_ensure: () => 0 }, HIT_CORE_ADAPTER_ERROR.STAGING_FAILED, (err) => {
    assert.equal(err.exportName, 'air_hit_input_ensure');
    assert.equal(err.ptr, 0);
  });
  // hit count exceeds node count -> MALFORMED_OUTPUT.
  expectAdapterError({ air_hit_hit_count: () => 999 }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.count, 999);
    assert.equal(err.nodeCount, 4);
  });
  // negative hit count -> MALFORMED_OUTPUT.
  expectAdapterError({ air_hit_hit_count: () => -1 }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT);
  // last_status disagrees with air_hit_test status 0 -> MALFORMED_OUTPUT.
  expectAdapterError({ air_hit_last_status: () => 7 }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.status, 7);
    assert.equal(err.expected, 0);
  });
  // hits_ptr null while count > 0 -> MALFORMED_OUTPUT.
  expectAdapterError({ air_hit_hits_ptr: () => 0 }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.exportName, 'air_hit_hits_ptr');
  });
  // count 0 but non-null pointer -> MALFORMED_OUTPUT.
  expectAdapterError({
    air_hit_hit_count: () => 0,
    air_hit_hits_ptr: () => 1234,
  }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.exportName, 'air_hit_hits_ptr');
    assert.equal(err.count, 0);
  });

  // Stable staging region for malformed result-row injection: allocate 8192
  // bytes once; the adapter's scene upload (~2444 bytes) does not touch +4096.
  const basePtr = BASE_EXPORTS.air_hit_input_ensure(8192);
  assert.notEqual(basePtr, 0);
  const rowPtr = basePtr + 4096;
  const writeRows = (rows) => {
    new Uint32Array(BASE_EXPORTS.memory.buffer, rowPtr, rows.length).set(rows);
  };
  // Row index out of range (99 for 4 nodes) -> MALFORMED_OUTPUT with row/nodeCount.
  writeRows([99]);
  expectAdapterError({
    air_hit_hit_count: () => 1,
    air_hit_hits_ptr: () => rowPtr,
  }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.row, 99);
    assert.equal(err.nodeCount, 4);
    assert.equal(err.exportName, 'air_hit_hit_count');
  });
  // Duplicate hit rows -> MALFORMED_OUTPUT.
  writeRows([3, 3]);
  expectAdapterError({
    air_hit_hit_count: () => 2,
    air_hit_hits_ptr: () => rowPtr,
  }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.row, 3);
    assert.equal(err.exportName, 'air_hit_hit_count');
  });
  // Single-hit mode returning 2 rows -> MALFORMED_OUTPUT.
  writeRows([3, 0]);
  expectAdapterError({
    air_hit_hit_count: () => 2,
    air_hit_hits_ptr: () => rowPtr,
  }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.exportName, 'air_hit_hit_count');
    assert.equal(err.count, 2);
  });
  // Path target row disagrees with topmost hit row -> MALFORMED_OUTPUT.
  writeRows([3, 0]);
  expectAdapterError({
    air_hit_hit_count: () => 1,
    air_hit_hits_ptr: () => rowPtr,
    air_hit_path_count: () => 1,
    air_hit_path_ptr: () => rowPtr + 4,
  }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.exportName, 'air_hit_path_ptr');
    assert.equal(err.row, 0);
    assert.equal(err.expected, 3);
  });
  // Path rows present with no hit -> MALFORMED_OUTPUT.
  writeRows([3]);
  expectAdapterError({
    air_hit_hit_count: () => 0,
    air_hit_hits_ptr: () => 0,
    air_hit_path_count: () => 1,
    air_hit_path_ptr: () => rowPtr,
  }, HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, (err) => {
    assert.equal(err.exportName, 'air_hit_path_count');
    assert.equal(err.count, 1);
  });
  // Non-element path row -> MALFORMED_OUTPUT (row 0 is HTML element; row 1 is HEAD
  // element, row 2 BODY element; row 0 with kind document would fail, so use row 3
  // element vs an out-of-range row covered above). Verify valid 0-hit scene works:
  {
    const adapter = createHitCoreAdapter({ core: coreWithOverrides({
      air_hit_hit_count: () => 0,
      air_hit_hits_ptr: () => 0,
      air_hit_path_count: () => 0,
      air_hit_path_ptr: () => 0,
    }) });
    try {
      adapter.setScene(d, { getLayoutOf: layout });
      assert.equal(adapter.hitTestDocument({ doc: d, x: 5, y: 5, getLayoutOf: layout }), null, 'consistent 0-hit result is null');
    } finally {
      adapter.dispose();
    }
  }

  // Constructor-time fail-closed paths.
  const expectCtorError = (options, expectedCode, check = null) => {
    assert.throws(() => createHitCoreAdapter(options), (err) => {
      assert.ok(err instanceof HitCoreAdapterError, `expected HitCoreAdapterError, got ${err && err.name}`);
      assert.equal(err.code, expectedCode);
      if (check) check(err);
      return true;
    });
  };
  expectCtorError({}, HIT_CORE_ADAPTER_ERROR.CORE_REQUIRED);
  expectCtorError(null, HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
  expectCtorError({ core: { exports: BASE_EXPORTS, memory: {} } }, HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID, (err) => {
    assert.equal(err.reason, 'invalid-buffer');
  });
  expectCtorError({
    core: {
      exports: { ...BASE_EXPORTS, memory: BASE_EXPORTS.memory, air_core_capabilities: () => 0x7ffffffe & ~0x100 },
      memory: BASE_EXPORTS.memory,
    },
  }, HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING, (err) => {
    assert.equal(err.requiredBit, 0x100);
    assert.equal(err.namespace, 'hit');
  });
  expectCtorError({
    core: {
      exports: { ...BASE_EXPORTS, memory: BASE_EXPORTS.memory, air_core_capabilities: () => 0x7fffffff },
      memory: BASE_EXPORTS.memory,
    },
  }, HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID);
  expectCtorError({
    core: {
      exports: { ...BASE_EXPORTS, memory: BASE_EXPORTS.memory, air_core_abi_version: () => 4 },
      memory: BASE_EXPORTS.memory,
      capabilities: 0x7ffffffe,
    },
  }, HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH, (err) => {
    assert.equal(err.expected, 5);
    assert.equal(err.actual, 4);
  });
  expectCtorError({
    core: {
      exports: { ...BASE_EXPORTS, memory: BASE_EXPORTS.memory, air_hit_abi_version: () => 2 },
      memory: BASE_EXPORTS.memory,
      capabilities: 0x7ffffffe,
    },
  }, HIT_CORE_ADAPTER_ERROR.HIT_ABI_VERSION_MISMATCH, (err) => {
    assert.equal(err.expected, 1);
    assert.equal(err.actual, 2);
  });
  expectCtorError({
    core: coreWithOverrides({ air_hit_session_new: () => 0 }),
  }, HIT_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED, (err) => {
    assert.equal(err.actual, 0);
  });
  expectCtorError({
    core: {
      exports: BASE_EXPORTS,
      memory: BASE_EXPORTS.memory,
      capabilities: 0x7ffffe,
    },
  }, HIT_CORE_ADAPTER_ERROR.CAPABILITIES_MISMATCH);
  {
    const wrappedExports = { ...BASE_EXPORTS, memory: BASE_EXPORTS.memory };
    delete wrappedExports.air_hit_test;
    expectCtorError({
      core: {
        exports: wrappedExports,
        memory: BASE_EXPORTS.memory,
        capabilities: BASE_EXPORTS.air_core_capabilities(),
      },
    }, HIT_CORE_ADAPTER_ERROR.MISSING_EXPORTS, (err) => {
      assert.deepEqual(err.missing, ['air_hit_test']);
    });
  }
  // Memory mismatch between core.memory and exports.memory.
  {
    const otherInstance = new WebAssembly.Instance(WASM_MODULE, {});
    expectCtorError({
      core: {
        exports: BASE_EXPORTS,
        memory: otherInstance.exports.memory,
        capabilities: BASE_EXPORTS.air_core_capabilities(),
      },
    }, HIT_CORE_ADAPTER_ERROR.MEMORY_MISMATCH, (err) => {
      assert.equal(err.reason, 'exports-vs-core');
    });
  }
});

test('M70 adapter invalid input, scene lifecycle, stale/disposed and typed rejection statuses', () => {
  const adapter = makeAdapter();
  try {
    assert.equal(adapter.name, 'hit-core-adapter');
    assert.equal(adapter.namespace, 'hit');
    assert.equal(adapter.abiVersion, 5);
    assert.equal(adapter.kernelAbiVersion, 1);
    assert.equal(adapter.capabilities, 0x7ffffffe);
    const before = adapter.report();
    assert.deepEqual({ ...before }, {
      name: 'hit-core-adapter',
      namespace: 'hit',
      abiVersion: 5,
      kernelAbiVersion: 1,
      capabilities: 0x7ffffffe,
      hasHitTest: true,
      sessionActive: true,
      scene: null,
      lastDisposeStatus: null,
    });
    assert.equal(Object.isFrozen(before), true);

    // Invalid input throws typed INVALID_OPTIONS and never silently returns a bogus hit.
    for (const call of [
      () => adapter.hitTestDocument(null),
      () => adapter.hitTestDocument({ doc: null, x: 0, y: 0 }),
      () => adapter.hitTestDocument({ doc: createVirtualDocument(), x: NaN, y: 0 }),
      () => adapter.hitTestDocument({ doc: createVirtualDocument(), x: 0, y: Infinity }),
      () => adapter.collectHitElementsAtPoint(null, 0, 0),
      () => adapter.collectHitElementsAtPoint({ doc: createVirtualDocument(), x: NaN, y: 0 }),
    ]) {
      assert.throws(call, (err) => err instanceof HitCoreAdapterError
        && err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
    }

    // testAt before setScene -> NO_SCENE.
    assert.throws(() => adapter.testAt(1, 1), (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.NO_SCENE);
    // setScene requires a document object -> INVALID_OPTIONS.
    assert.throws(() => adapter.setScene(null), (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);

    const s = makeScene();
    s.d.body.innerHTML = '<div id="ok"></div>';
    const ok = s.d.getElementById('ok');
    s.set(ok, 0, 0, 100, 100);
    const info = adapter.setScene(s.d, { getLayoutOf: s.getLayoutOf, styleOf: s.styleOf });
    assert.equal(info.nodeCount, 4);
    assert.equal(info.boxCount, 1);
    assert.equal(info.styleCount, 0);
    assert.equal(info.transformCount, 0);
    assert.equal(info.token, info.fingerprint);
    assert.match(info.token, /^\d+:[0-9a-f]+:[0-9a-f]+$/);
    assert.equal(adapter.report().scene.nodeCount, 4);
    assert.equal(adapter.report().scene.token, info.token);

    assert.equal(adapter.testAt(50, 50).target.id, 'ok');
    // testAt non-finite point -> typed TEST_REJECTED with status 4 (wasm NON_FINITE_POINT).
    assert.throws(() => adapter.testAt(NaN, 50), (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.TEST_REJECTED
      && err.status === HIT_CORE_STATUS.NON_FINITE_POINT
      && err.statusName === 'NON_FINITE_POINT');
    // expectedToken mismatch -> STALE_SCENE with both tokens populated.
    assert.throws(() => adapter.testAt(50, 50, { expectedToken: 'bogus' }), (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE
      && err.sceneToken === 'bogus'
      && err.liveToken === info.token);
    // Live mutation invalidates the uploaded scene unless checkFresh:false.
    s.style(ok, { opacity: 0.5 });
    assert.throws(() => adapter.testAt(50, 50, { doc: s.d, getLayoutOf: s.getLayoutOf, styleOf: s.styleOf }), (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE
      && err.sceneToken === info.token
      && err.liveToken !== info.token);
    const refreshed = adapter.testAt(50, 50, {
      doc: s.d,
      getLayoutOf: s.getLayoutOf,
      styleOf: s.styleOf,
      checkFresh: false,
    });
    assert.equal(refreshed.target.id, 'ok', 'checkFresh:false re-uploads and hits');
    assert.equal(refreshed.hits.length, 1);
    assert.deepEqual(refreshed.hitRows, [3]);
    assert.deepEqual(refreshed.pathRows, [0, 2, 3]);

    // Scene rejection clears the adapter scene state.
    const badAdapter = createHitCoreAdapter({ core: coreWithOverrides({ air_hit_set_scene: () => 15 }) });
    try {
      assert.throws(() => badAdapter.setScene(s.d, { getLayoutOf: s.getLayoutOf }), (err) => err instanceof HitCoreAdapterError
        && err.code === HIT_CORE_ADAPTER_ERROR.SCENE_REJECTED
        && err.status === 15);
      assert.throws(() => badAdapter.testAt(50, 50), (err) => err instanceof HitCoreAdapterError
        && err.code === HIT_CORE_ADAPTER_ERROR.NO_SCENE);
    } finally {
      badAdapter.dispose();
    }
  } finally {
    assert.equal(adapter.dispose(), true);
    assert.equal(adapter.dispose(), false, 'second dispose returns false');
    const after = adapter.report();
    assert.equal(after.sessionActive, false);
    assert.equal(after.lastDisposeStatus, 0);
    assert.throws(() => adapter.testAt(1, 1), (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.DISPOSED);
    assert.throws(() => adapter.setScene({ nodeType: 9, childNodes: [] }), (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.DISPOSED);
  }
});

// ---------------------------------------------------------------------------
// 10. CSSOM provider binding (inline + value core) and fault propagation
// ---------------------------------------------------------------------------

test('M70 CSSOM VStyleDeclaration transform routes through inline kernel and hits the transformed box', () => {
  const prevInline = getInlineCoreAdapterProvider();
  const prevValue = getValueCoreAdapterProvider();
  const counts = { parse: 0, setProperty: 0, serialize: 0 };
  const spyExports = new Proxy({}, {
    get(target, prop) {
      if (prop === 'air_style_inline_parse_css_text') {
        return (ptr, len) => {
          counts.parse += 1;
          return BASE_EXPORTS.air_style_inline_parse_css_text(ptr, len);
        };
      }
      if (prop === 'air_style_inline_set_property') {
        return (...args) => {
          counts.setProperty += 1;
          return BASE_EXPORTS.air_style_inline_set_property(...args);
        };
      }
      if (prop === 'air_style_inline_serialize_entries') {
        return (...args) => {
          counts.serialize += 1;
          return BASE_EXPORTS.air_style_inline_serialize_entries(...args);
        };
      }
      return Reflect.get(BASE_EXPORTS, prop);
    },
  });
  const adapter = makeAdapter();
  try {
    setInlineCoreAdapterProvider(() => createInlineCoreAdapter({ exports: spyExports, memory: BASE_EXPORTS.memory }));
    setValueCoreAdapterProvider(() => createValueCoreAdapter({ exports: BASE_EXPORTS, memory: BASE_EXPORTS.memory }));

    const decl = new VStyleDeclaration();
    decl.transform = 'translate(50px, 30px)';
    assert.equal(decl.transform, 'translate(50px, 30px)');
    assert.deepEqual(decl._entriesArray(), [['transform', 'translate(50px, 30px)', '']]);
    assert.equal(decl.cssText, 'transform: translate(50px, 30px)');
    assert.ok(counts.parse > 0, 'inline parse kernel called');
    assert.ok(counts.setProperty > 0, 'inline set_property kernel called');
    assert.ok(counts.serialize > 0, 'inline serialize kernel called');

    // Layout box [100,180)x[100,140) -> visual [150,230)x[130,170).
    const s = makeScene();
    s.d.body.innerHTML = '<div id="under"></div><div id="btn"></div>';
    const under = s.d.getElementById('under');
    const btn = s.d.getElementById('btn');
    s.set(under, 0, 0, 500, 500);
    s.set(btn, 100, 100, 80, 40);
    s.style(btn, decl);
    assert.equal(hitId(adapter, s, 170, 145), 'btn', 'CSSOM transform hits visual box');
    assert.equal(hitId(adapter, s, 120, 115), 'under', 'CSSOM transform old layout position misses');
    assert.equal(hitId(adapter, s, 149.9, 145), 'under', 'left of visual box misses');
    assert.equal(hitId(adapter, s, 229.9, 169.9), 'btn', 'visual bottom-right interior hits');
    assert.equal(hitId(adapter, s, 230, 145), 'under', 'visual right edge open');
    assert.equal(hitId(adapter, s, 170, 170), 'under', 'visual bottom edge open');
  } finally {
    setInlineCoreAdapterProvider(prevInline);
    setValueCoreAdapterProvider(prevValue);
    adapter.dispose();
  }
  assert.equal(getInlineCoreAdapterProvider(), prevInline, 'inline provider restored');
  assert.equal(getValueCoreAdapterProvider(), prevValue, 'value provider restored');
});

test('M70 CSSOM unbound inline provider and kernel faults fail closed with typed InlineCoreAdapterError', () => {
  const prevInline = getInlineCoreAdapterProvider();
  try {
    // Unbound provider: every CSSOM parse/read/write path throws MISSING_EXPORTS.
    setInlineCoreAdapterProvider(null);
    const unbound = new VStyleDeclaration();
    for (const [label, fn] of [
      ['cssText getter', () => unbound.cssText],
      ['cssText setter', () => { unbound.cssText = 'color: red'; }],
      ['setProperty', () => unbound.setProperty('color', 'red')],
      ['Proxy named setter', () => { unbound.color = 'blue'; }],
    ]) {
      assert.throws(fn, (err) => err instanceof InlineCoreAdapterError
        && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, `unbound ${label}`);
    }

    // Kernel status fault on parse_css_text (status 4 -> LIMIT_EXCEEDED).
    const faultExports = { ...BASE_EXPORTS, memory: BASE_EXPORTS.memory, air_style_inline_parse_css_text: () => 4 };
    setInlineCoreAdapterProvider(() => createInlineCoreAdapter({ exports: faultExports, memory: BASE_EXPORTS.memory }));
    const faultDecl = new VStyleDeclaration();
    assert.throws(() => { faultDecl.cssText = 'color: red'; }, (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED);
    assert.deepEqual(faultDecl._entriesArray(), [], 'failed parse leaves entries unchanged');

    // Kernel status fault on set_property (status 4) during a longhand write.
    const faultSet = { ...BASE_EXPORTS, memory: BASE_EXPORTS.memory, air_style_inline_set_property: () => 4 };
    setInlineCoreAdapterProvider(() => createInlineCoreAdapter({ exports: faultSet, memory: BASE_EXPORTS.memory }));
    const faultWrite = new VStyleDeclaration();
    assert.throws(() => faultWrite.setProperty('color', 'red'), (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED);
    assert.deepEqual(faultWrite._entriesArray(), [], 'failed write leaves entries unchanged');
  } finally {
    setInlineCoreAdapterProvider(prevInline);
  }
  assert.equal(getInlineCoreAdapterProvider(), prevInline, 'inline provider restored after faults');
});

// ---------------------------------------------------------------------------
// 11. Determinism and source/module hygiene
// ---------------------------------------------------------------------------

test('M70 determinism: two fresh dist instances produce identical pack tokens and hit results', () => {
  const sceneSpec = () => {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="under"></div><div id="card"></div>';
    const under = d.getElementById('under');
    const card = d.getElementById('card');
    const layout = new Map();
    layout.set(under, { x: 0, y: 0, width: 500, height: 500 });
    layout.set(card, { x: 100, y: 100, width: 80, height: 40 });
    const styles = new Map();
    styles.set(card, { transform: 'rotate(30deg)', position: 'absolute', zIndex: 4 });
    const opts = {
      getLayoutOf: (n) => layout.get(n) || null,
      styleOf: (n) => styles.get(n) || null,
    };
    return { d, opts };
  };
  const runOnce = () => {
    const core = instantiateCore();
    const adapter = createHitCoreAdapter({ core });
    try {
      const { d, opts } = sceneSpec();
      const packed = packHit1(d, opts);
      const info = adapter.setScene(d, opts);
      const probes = [[140, 120], [120, 115], [180, 140], [10, 10], [230, 145], [100, 100]];
      const results = probes.map(([x, y]) => {
        const hit = adapter.hitTestDocument({ doc: d, x, y, ...opts });
        return hit ? hit.target.id : null;
      });
      const all = adapter.collectHitElementsAtPoint({ doc: d, x: 140, y: 120, ...opts }).map((n) => n.id || n.tagName);
      return {
        fingerprint: packed.fingerprint,
        token: info.token,
        nodeCount: packed.nodeCount,
        boxCount: packed.boxCount,
        transformCount: packed.transformCount,
        results,
        all,
      };
    } finally {
      adapter.dispose();
    }
  };
  const first = runOnce();
  const second = runOnce();
  assert.deepEqual(second, first, 'fresh instances must produce byte-identical results');
  assert.equal(first.fingerprint, first.token);
  assert.equal(first.transformCount, 1);
  assert.equal(first.boxCount, 2);
  // card at [100,180)x[100,140), rotate(30deg) about center (140,120):
  // D=[0.866,0.5,-0.5,0.866,78.756,-53.923]; inverse local for (120,115) is
  // (120.18, 125.66), inside the box; (180,140) maps to local (184.64, ...) outside.
  assert.deepEqual(first.results, ['card', 'card', 'under', 'under', 'under', 'under']);
  assert.deepEqual(first.all, ['card', 'under']);
  // Identical scene packing on the base instance reproduces the same token.
  const { d, opts } = sceneSpec();
  assert.equal(packHit1(d, opts).fingerprint, first.fingerprint);
});

test('M70 hygiene: test imports no JS oracle/resolver, sources are pure LF and kernel-bound', () => {
  // Forbidden identifiers are assembled from parts so this test's own source
  // does not contain the literal tokens it scans for.
  const styleResolverToken = ['Style', 'Resolver'].join('');
  const valuesFile = ['values', '.mjs'].join('');
  const resolverFile = ['resolver', '.mjs'].join('');
  const oracleFile = ['hit-test', '.mjs'].join('');
  // Test file itself: LF only, ends with newline, no forbidden imports.
  const selfSource = readFileSync(fileURLToPath(SELF_SOURCE_URL), 'utf8');
  assert.equal(selfSource.includes('\r'), false, 'test file must use LF only');
  assert.ok(selfSource.endsWith('\n'), 'test file must end with a newline');
  assert.doesNotMatch(selfSource, /from\s+['"][^'"]*values\.mjs['"]/, `test must not import ${valuesFile}`);
  assert.doesNotMatch(selfSource, /from\s+['"][^'"]*resolver\.mjs['"]/, `test must not import ${resolverFile}`);
  assert.equal(selfSource.includes(styleResolverToken), false, `test must not reference ${styleResolverToken}`);
  assert.doesNotMatch(selfSource, /from\s+['"][^'"]*hit-test\.mjs['"]/, `test must not import the JS oracle (${oracleFile})`);
  // Production adapter + packer sources: pure LF, no node: imports, no resolver/value fallbacks.
  for (const [label, url] of [
    ['hit-core-adapter.mjs', ADAPTER_SOURCE_URL],
    ['hit1-pack.mjs', PACKER_SOURCE_URL],
  ]) {
    const src = readFileSync(fileURLToPath(url), 'utf8');
    assert.equal(src.includes('\r'), false, `${label} must use LF only`);
    assert.ok(src.endsWith('\n'), `${label} must end with a newline`);
    assert.doesNotMatch(src, /\bfrom\s*['"]node:/, `${label} must not import node: modules`);
    assert.equal(src.includes(valuesFile), false, `${label} must not reference ${valuesFile}`);
    assert.equal(src.includes(resolverFile), false, `${label} must not reference ${resolverFile}`);
    assert.equal(src.includes(styleResolverToken), false, `${label} must not reference ${styleResolverToken}`);
  }
  // dist wasm committed in this worktree is a valid module with the hit namespace.
  assert.ok(WASM_BYTES.length > 0, 'dist wasm must be non-empty');
  assert.ok(WASM_BYTES.length > 1000000, 'dist wasm size sanity');
  assert.ok(WASM_MODULE instanceof WebAssembly.Module);
});
