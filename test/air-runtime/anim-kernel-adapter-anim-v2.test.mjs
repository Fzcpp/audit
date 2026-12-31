/**
 * M305 anim-v2 adapter tests (rework r1): ANC1 context encoding, ANM1 metadata
 * decoding, feature probe / fail-closed behavior, overrideMask-driven discrete
 * overrides, and transition-registry counters/tracks mapping.
 *
 * The committed dist-v5 unified core (the only accepted core artifact since
 * S5-7a / M483) enables the `anim-v2` Cargo feature (M307), so the probe
 * reports `{ supported: true, status: 3 }` and the live core exercises the
 * anim-v2 paths. Unavailable-path coverage (probe status 2, INVALID_FLAGS
 * reason `anim-v2-unavailable`, ANIM_V2_UNAVAILABLE, registry flags-2
 * fallback) is driven through a test-only fake anim-v1 core wrapper whose
 * `air_anim_sample` rejects flag bits 2/3 with status 2. The wire formats are
 * additionally pinned by Rust `extension.rs` test vectors and a test-only
 * fake anim-v2 core wrapper that lifts the real core with an `ANM1` metadata
 * block.
 *
 * Core ABI / capability pins are read from the live production constants
 * (core-loader.mjs, capability-router.mjs, anim-kernel-adapter.mjs) instead
 * of hardcoded dist-v5 export counts or masks.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  CORE_ABI_VERSION_V5,
  CORE_CAPABILITY_BITS_V5,
  CORE_FUNCTION_EXPORTS_V5,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';
import { CORE_KNOWN_MASK_V5 } from '../../src/air-kernel-core/capability-router.mjs';
import {
  ANIM_KERNEL_ANIM_V2_PROBE_FLAGS,
  ANIM_KERNEL_CONTEXT,
  ANIM_KERNEL_CORE_ABI_VERSION_V4,
  ANIM_KERNEL_CORE_ABI_VERSION_V5,
  ANIM_KERNEL_KNOWN_CAPABILITIES_V4,
  ANIM_KERNEL_KNOWN_CAPABILITIES_V5,
  ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS,
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_METADATA,
  ANIM_KERNEL_OVERRIDE_BITS,
  ANIM_KERNEL_OVERRIDE_MASK_KNOWN,
  ANIM_KERNEL_REQUIRED_EXPORTS,
  ANIM_KERNEL_SAMPLE_FLAGS,
  ANIM_KERNEL_SAMPLE_FLAGS_ANIM_V2,
  ANIM_KERNEL_SAMPLE_FLAGS_BASE,
  ANIM_KERNEL_TRANSITION_KINDS,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  createAnimTransitionRegistry,
  decodeAnimMetadataBlock,
  decodeRowOverrides,
  encodeAnimContextTable,
  isAnimKernelAdapterError,
  probeAnimV2Support,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createTransitionRegistryOracle } from '../../src/air-runtime/render-plan-anim-records.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const CORE_V5_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);

let cachedV5 = null;
function loadV5Core() {
  if (cachedV5 === null) cachedV5 = loadCoreWasm({ wasmBytes: readFileSync(CORE_V5_WASM_PATH), abi: CORE_ABI_VERSION_V5 });
  return cachedV5;
}

const INITIAL_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

test.before(() => {
  const core = loadV5Core();
  setValueCoreAdapterProvider(createValueCoreAdapter({ exports: core.exports, memory: core.memory }));
});

test.after(() => {
  setValueCoreAdapterProvider(INITIAL_VALUE_CORE_PROVIDER);
});

function expectError(fn, code, label) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AnimKernelAdapterError, `${label}: expected AnimKernelAdapterError, got ${error && error.name}`);
    assert.equal(isAnimKernelAdapterError(error), true, `${label}: isAnimKernelAdapterError`);
    assert.equal(error.code, code, `${label}: code ${error.code} !== ${code} (${error.message})`);
    return true;
  }, label);
}

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

// ---------------------------------------------------------------------------
// Minimal UST1 / row / KEY1 builders (self-contained for the air-runtime suite)
// ---------------------------------------------------------------------------

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);
function f32Bits(value) {
  F32_SCRATCH[0] = Math.fround(value);
  return U32_SCRATCH[0] >>> 0;
}
function f32OfWord(word) {
  U32_SCRATCH[0] = word >>> 0;
  return F32_SCRATCH[0];
}

const F64_SCRATCH = new DataView(new ArrayBuffer(8));
function pushF64(out, value) {
  F64_SCRATCH.setFloat64(0, value, true);
  out.push(F64_SCRATCH.getUint32(0, true), F64_SCRATCH.getUint32(4, true));
}

function makePool() {
  const strings = [];
  const ids = new Map();
  return {
    strings,
    intern(text) {
      if (!ids.has(text)) {
        strings.push(text);
        ids.set(text, strings.length);
      }
      return ids.get(text);
    },
  };
}

function easingFromToken(timing) {
  const token = String(timing === undefined ? 'ease' : timing).trim().toLowerCase();
  const keywords = {
    linear: 1, ease: 2, 'ease-in': 3, 'ease-out': 4, 'ease-in-out': 5, 'step-start': 6, 'step-end': 7,
  };
  if (Object.prototype.hasOwnProperty.call(keywords, token)) {
    return {
      easingKind: 1,
      easingKeyword: keywords[token],
      bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
      stepsCount: 0, stepsPosition: 0,
    };
  }
  const bezier = /^cubic-bezier\(([^)]*)\)$/i.exec(token);
  if (bezier) {
    const nums = bezier[1].split(',').map((p) => Number(p.trim()));
    if (nums.length !== 4 || !nums.every(Number.isFinite)) throw new Error(`bad cubic-bezier ${timing}`);
    return {
      easingKind: 2,
      easingKeyword: 0,
      bezierX1: Math.fround(nums[0]), bezierY1: Math.fround(nums[1]),
      bezierX2: Math.fround(nums[2]), bezierY2: Math.fround(nums[3]),
      stepsCount: 0, stepsPosition: 0,
    };
  }
  const steps = /^steps\(([^)]*)\)$/i.exec(token);
  if (steps) {
    const parts = steps[1].split(',').map((p) => p.trim());
    const count = Number(parts[0]);
    const pos = (parts.length > 1 ? parts[1] : 'end').toLowerCase();
    const positions = {
      'jump-start': 1, 'jump-end': 2, 'jump-none': 3, 'jump-both': 4, start: 5, end: 6,
    };
    if (!Number.isInteger(count) || count < 1 || positions[pos] === undefined) throw new Error(`bad steps ${timing}`);
    return {
      easingKind: 3,
      easingKeyword: 0,
      bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
      stepsCount: count, stepsPosition: positions[pos],
    };
  }
  throw new Error(`unsupported timing ${timing}`);
}

function animationEntry(pool, opts = {}) {
  const {
    name, duration = 0, delay = 0, timing = 'ease', iterationCount = 1, direction = 1, fillMode = 1, playState = 1,
  } = opts;
  return {
    entryKind: 1,
    keyframesRef: pool.intern(name),
    propertyId: 0,
    duration: Math.fround(duration),
    delay: Math.fround(delay),
    ...easingFromToken(timing),
    iterationKind: 1,
    iterationCount: Math.fround(iterationCount),
    direction,
    fillMode,
    playState,
    easingStops: [],
  };
}

function transitionEntry(pool, opts = {}) {
  const { property = 'all', duration = 0, delay = 0, timing = 'ease' } = opts;
  return {
    entryKind: 2,
    keyframesRef: 0,
    propertyId: pool.intern(property),
    duration: Math.fround(duration),
    delay: Math.fround(delay),
    ...easingFromToken(timing),
    iterationKind: 0,
    iterationCount: 0,
    direction: 0,
    fillMode: 0,
    playState: 0,
    easingStops: [],
  };
}

function encodeUst1Doc({ animations = [], transforms = [], shadows = [], strings = [] } = {}) {
  const tables = createSideTables();
  tables.animations = animations;
  tables.transforms = transforms;
  tables.shadows = shadows;
  return encodeUst1({ tables, strings, styleCount: 0 });
}

function transformRow(matrix) {
  const unset = { unit: 0, value: 0, pxTerm: 0 };
  return {
    matrix: matrix.map((v) => Math.fround(v)),
    originX: unset,
    originY: unset,
    originZ: unset,
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: unset,
  };
}

function shadowLayer({ x = 0, y = 0, blur = 0, spread = 0, color = [0, 0, 0, 0.5], inset = false } = {}) {
  return {
    offsetX: Math.fround(x),
    offsetY: Math.fround(y),
    blur: Math.fround(blur),
    spread: Math.fround(spread),
    color: color.map((c) => Math.fround(c)),
    inset: inset === true,
  };
}

function shadowRow(target, layers, counts = {}) {
  return {
    target,
    boxLayers: counts.boxLayers || 0,
    textLayers: counts.textLayers || 0,
    layers,
  };
}

function makeStyleRow(opts = {}) {
  const {
    opacity = 1,
    fontSize = 16,
    borderWidths = [0, 0, 0, 0],
    borderStyle = 0,
    visibility = 0,
    bgColor = [0, 0, 0, 0],
    color = [0, 0, 0, 1],
    borderColor = [0, 0, 0, 1],
    radius = [0, 0, 0, 0],
    shadowRef = 0,
    transformRef = 0,
    animationsRef = 0,
  } = opts;
  const row = new Uint32Array(128);
  for (let i = 0; i < 4; i += 1) {
    const w = Math.max(0, borderWidths[i] ?? 0);
    if (w !== 0) {
      row[35 + i * 2] = 1;
      row[36 + i * 2] = f32Bits(w);
    }
  }
  row[75] = 1;
  row[76] = f32Bits(fontSize);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[86] = borderStyle;
  row[87] = visibility;
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bgColor[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  row[109] = shadowRef >>> 0;
  row[110] = transformRef >>> 0;
  row[116] = animationsRef >>> 0;
  return row;
}

function encodeKey1({ keyframes = [] } = {}) {
  const strings = [];
  const ids = new Map();
  const intern = (text) => {
    if (!ids.has(text)) {
      strings.push(text);
      ids.set(text, strings.length);
    }
    return ids.get(text);
  };
  const keyframeRows = [];
  const stopRows = [];
  for (const kf of keyframes) {
    const nameId = intern(kf.name);
    const start = stopRows.length;
    for (const frame of kf.frames) {
      const declarations = Object.entries(frame.declarations || {}).map(([k, v]) => `${k}: ${v}`).join('; ');
      const declId = intern(declarations);
      const timingId = frame.timingFunction ? intern(frame.timingFunction) : 0;
      const offsetBits = Math.fround(frame.offset) === 0 ? 0 : f32Bits(frame.offset);
      stopRows.push([offsetBits, declId, timingId, 0]);
    }
    keyframeRows.push([nameId, start, stopRows.length - start, 0]);
  }
  const encoder = new TextEncoder();
  const pool = [];
  for (const text of strings) {
    const bytes = encoder.encode(text);
    pool.push(bytes.length >>> 0);
    for (let i = 0; i < bytes.length; i += 4) {
      let word = 0;
      for (let j = 0; j < 4 && i + j < bytes.length; j += 1) word |= bytes[i + j] << (8 * j);
      pool.push(word >>> 0);
    }
  }
  const keyframeOffset = 12;
  const stopOffset = keyframeOffset + keyframeRows.length * 4;
  const poolOffset = stopOffset + stopRows.length * 4;
  const total = poolOffset + pool.length;
  const words = new Uint32Array(total);
  words[0] = 0x3159454b;
  words[1] = 1;
  words[2] = 0;
  words[3] = total;
  words[4] = strings.length;
  words[5] = strings.length > 0 ? poolOffset : 0;
  words[6] = keyframeRows.length;
  words[7] = keyframeRows.length > 0 ? keyframeOffset : 0;
  words[8] = stopRows.length;
  words[9] = stopRows.length > 0 ? stopOffset : 0;
  for (let i = 0; i < keyframeRows.length; i += 1) words.set(keyframeRows[i], keyframeOffset + i * 4);
  for (let i = 0; i < stopRows.length; i += 1) words.set(stopRows[i], stopOffset + i * 4);
  words.set(pool, poolOffset);
  return words;
}

// ---------------------------------------------------------------------------
// ANM1 mirror encoder (test-side mirror of extension.rs::encode_metadata_block)
// ---------------------------------------------------------------------------

function encodeAnm1TrackValue(kind, value, out) {
  if (kind === 0 || kind === 5) {
    pushF64(out, value);
    return;
  }
  if (kind === 1 || kind === 7 || kind === 2 || kind === 3 || kind === 4) {
    for (const v of value) pushF64(out, v);
    return;
  }
  if (kind === 6 || kind === 8) {
    out.push(value >>> 0);
    return;
  }
  if (kind === 9) {
    out.push(value.length);
    for (const layer of value) {
      pushF64(out, layer.x);
      pushF64(out, layer.y);
      pushF64(out, layer.blur);
      pushF64(out, layer.spread);
      for (const c of layer.color) pushF64(out, c);
      out.push(layer.inset ? 1 : 0);
    }
    return;
  }
  throw new Error(`mirror: unsupported track kind ${kind}`);
}

function encodeAnm1Track(track) {
  const out = [track.kind, 0];
  pushF64(out, track.startTimeMs);
  pushF64(out, track.durationMs);
  pushF64(out, track.delayMs || 0);
  const easing = track.easing || { kind: 1, keyword: 1 };
  if (easing.kind === 1) {
    out.push(1, easing.keyword || 1, 0, 0, 0, 0, 0, 0);
  } else if (easing.kind === 2) {
    out.push(2, 0, f32Bits(easing.x1), f32Bits(easing.y1), f32Bits(easing.x2), f32Bits(easing.y2), 0, 0);
  } else if (easing.kind === 3) {
    out.push(3, 0, 0, 0, 0, 0, easing.count, easing.position);
  } else {
    throw new Error(`mirror: unsupported easing ${JSON.stringify(easing)}`);
  }
  encodeAnm1TrackValue(track.kind, track.from, out);
  encodeAnm1TrackValue(track.kind, track.to, out);
  out[1] = out.length;
  return out;
}

function encodeAnm1Mirror(nodes) {
  const headerWords = ANIM_KERNEL_METADATA.HEADER_WORDS;
  const recordWords = ANIM_KERNEL_METADATA.NODE_RECORD_WORDS;
  const tracksOffset = headerWords + nodes.length * recordWords;
  let trackWords = [];
  const records = [];
  let started = 0;
  let retargeted = 0;
  let settled = 0;
  let running = 0;
  let trackRecords = 0;
  for (const node of nodes) {
    const tracks = node.tracks || [];
    const offset = tracks.length === 0 ? 0 : tracksOffset + trackWords.length;
    for (const track of tracks) trackWords = trackWords.concat(encodeAnm1Track(track));
    const startedCount = node.startedCount || 0;
    const retargetedCount = node.retargetedCount || 0;
    const settledCount = node.settledCount || 0;
    const trackCount = node.trackCount === undefined ? tracks.length : node.trackCount;
    const runningCount = node.runningCount === undefined ? (tracks.length > 0 ? 1 : 0) : node.runningCount;
    records.push(
      node.overrideMask || 0,
      node.transitionMask || 0,
      startedCount,
      retargetedCount,
      settledCount,
      trackCount,
      runningCount,
      offset,
      tracks.length,
      (node.nodeId | 0) >>> 0,
      node.pseudo || 0,
      0,
    );
    started = (started + startedCount) >>> 0;
    retargeted = (retargeted + retargetedCount) >>> 0;
    settled = (settled + settledCount) >>> 0;
    running = (running + runningCount) >>> 0;
    trackRecords = (trackRecords + tracks.length) >>> 0;
  }
  const totalWords = headerWords + records.length + trackWords.length;
  return [
    ANIM_KERNEL_METADATA.MAGIC,
    ANIM_KERNEL_METADATA.VERSION,
    headerWords,
    nodes.length,
    recordWords,
    trackWords.length === 0 ? 0 : tracksOffset,
    trackWords.length,
    started,
    retargeted,
    settled,
    running,
    trackRecords,
    0,
    totalWords,
    0,
    0,
    ...records,
    ...trackWords,
  ];
}

// ---------------------------------------------------------------------------
// Test-only fake anim-v2 core: lifts the real default core with an ANM1 block
// ---------------------------------------------------------------------------

function createFakeAnimV2Core(baseCore, options = {}) {
  const base = baseCore.exports;
  const state = {
    sampleCalls: 0,
    captured: [],
    stage: null,
    metaProvider: options.metaProvider || null,
    sideTablesSet: new Map(),
  };
  const exportsObj = { memory: base.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) exportsObj[name] = base[name];
  exportsObj.air_core_abi_version = () => base.air_core_abi_version();
  exportsObj.air_core_capabilities = () => base.air_core_capabilities();
  exportsObj.air_anim_session_new = () => {
    const handle = base.air_anim_session_new();
    state.sideTablesSet.set(handle, false);
    return handle;
  };
  exportsObj.air_anim_session_free = (handle) => {
    const status = base.air_anim_session_free(handle);
    if (status === 0) {
      state.sideTablesSet.delete(handle);
      if (state.stage && state.stage.handle === handle) state.stage = null;
    }
    return status;
  };
  exportsObj.air_anim_set_side_tables = (handle, ptr, count) => {
    const status = base.air_anim_set_side_tables(handle, ptr, count);
    if (status === 0) state.sideTablesSet.set(handle, true);
    return status;
  };
  exportsObj.air_anim_sample = (handle, timeMs, stylesPtr, styleWords, treePtr, nodeWords, flags) => {
    state.stage = null;
    const wantsContext = (flags & ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT) !== 0;
    const wantsMeta = (flags & ANIM_KERNEL_SAMPLE_FLAGS.METADATA) !== 0;
    if (!wantsContext && !wantsMeta) {
      return base.air_anim_sample(handle, timeMs, stylesPtr, styleWords, treePtr, nodeWords, flags);
    }
    if (!state.sideTablesSet.get(handle)) {
      // Feature probe on a fresh session: flags accepted, side tables missing.
      return 3;
    }
    const memoryWords = new Uint32Array(base.memory.buffer);
    const styles = memoryWords.slice(stylesPtr >>> 2, (stylesPtr >>> 2) + styleWords);
    const rawTree = memoryWords.slice(treePtr >>> 2, (treePtr >>> 2) + nodeWords);
    let kernelTree = rawTree;
    let kernelNodeWords = nodeWords;
    if (wantsContext) {
      const nodeCount = rawTree[3] >>> 0;
      kernelNodeWords = nodeCount * 8;
      kernelTree = rawTree.slice(ANIM_KERNEL_CONTEXT.HEADER_WORDS, ANIM_KERNEL_CONTEXT.HEADER_WORDS + kernelNodeWords);
    }
    state.captured.push({
      flags,
      styleWords,
      nodeWords,
      treeWords: Array.from(rawTree),
      nodeWordsList: Array.from(kernelTree),
    });
    const staged = base.air_anim_input_ensure((styleWords + kernelNodeWords) * 4);
    const bytes = new Uint8Array(base.memory.buffer);
    bytes.set(new Uint8Array(styles.buffer, styles.byteOffset, styleWords * 4), staged);
    if (kernelNodeWords > 0) {
      bytes.set(new Uint8Array(kernelTree.buffer, kernelTree.byteOffset, kernelNodeWords * 4), staged + styleWords * 4);
    }
    const status = base.air_anim_sample(
      handle,
      timeMs,
      styleWords > 0 ? staged : 0,
      styleWords,
      kernelNodeWords > 0 ? staged + styleWords * 4 : 0,
      kernelNodeWords,
      flags & ANIM_KERNEL_SAMPLE_FLAGS_BASE,
    );
    if (status !== 0 || !wantsMeta) return status;
    const realCount = base.air_anim_styles_count(handle);
    const realPtr = base.air_anim_styles_ptr(handle);
    const rows = realCount > 0 && realPtr !== 0
      ? new Uint32Array(base.memory.buffer, realPtr, realCount * 128).slice()
      : new Uint32Array(0);
    const nodeRowsList = [];
    for (let i = 0; i < kernelNodeWords / 8; i += 1) nodeRowsList.push(Array.from(kernelTree.slice(i * 8, i * 8 + 8)));
    if (!state.metaProvider) throw new Error('fake anim-v2 core: metadata requested without a metaProvider');
    const metaWords = Uint32Array.from(state.metaProvider({
      callIndex: state.sampleCalls,
      timeMs,
      flags,
      nodeRows: nodeRowsList,
      rows,
    }));
    state.sampleCalls += 1;
    const stagePtr = base.air_anim_input_ensure((rows.length + metaWords.length) * 4);
    const stageBytes = new Uint8Array(base.memory.buffer);
    stageBytes.set(new Uint8Array(rows.buffer, rows.byteOffset, rows.length * 4), stagePtr);
    stageBytes.set(new Uint8Array(metaWords.buffer, metaWords.byteOffset, metaWords.length * 4), stagePtr + rows.length * 4);
    state.stage = { handle, ptr: stagePtr, count: realCount };
    return 0;
  };
  exportsObj.air_anim_styles_count = (handle) => (
    state.stage && state.stage.handle === handle ? state.stage.count : base.air_anim_styles_count(handle)
  );
  exportsObj.air_anim_styles_ptr = (handle) => (
    state.stage && state.stage.handle === handle ? state.stage.ptr : base.air_anim_styles_ptr(handle)
  );
  return { core: { exports: exportsObj, memory: base.memory, capabilities: baseCore.capabilities }, state };
}

/** Test-only pre-M307 anim-v1 core: `air_anim_sample` rejects flag bits 2/3 with status 2. */
function createFakeAnimV1Core(baseCore) {
  const base = baseCore.exports;
  const exportsObj = { memory: base.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) exportsObj[name] = base[name];
  exportsObj.air_core_abi_version = () => base.air_core_abi_version();
  exportsObj.air_core_capabilities = () => base.air_core_capabilities();
  exportsObj.air_anim_sample = (handle, timeMs, stylesPtr, styleWords, treePtr, nodeWords, flags) => {
    if ((flags & (ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT | ANIM_KERNEL_SAMPLE_FLAGS.METADATA)) !== 0) {
      return 2;
    }
    return base.air_anim_sample(handle, timeMs, stylesPtr, styleWords, treePtr, nodeWords, flags);
  };
  return { exports: exportsObj, memory: base.memory, capabilities: baseCore.capabilities };
}

// ---------------------------------------------------------------------------
// Feature probe and anim-v2-unavailable fail-closed fallback
// ---------------------------------------------------------------------------

test('probe: committed dist-v5 core accepts anim-v2 flag 8 (probe status 3)', () => {
  assert.equal(ANIM_KERNEL_ANIM_V2_PROBE_FLAGS, 8);
  assert.equal(ANIM_KERNEL_SAMPLE_FLAGS_BASE, 3);
  assert.equal(ANIM_KERNEL_SAMPLE_FLAGS_ANIM_V2, 0xf);
  // Live production pins: the ABI 5 core artifact exposes the live function
  // surface, the anim namespace exports, and the live known capability mask.
  const v5 = loadV5Core();
  assert.equal(v5.exports.air_core_abi_version(), CORE_ABI_VERSION_V5);
  assert.equal(v5.capabilities >>> 0, CORE_CAPABILITY_BITS_V5.KNOWN_MASK);
  assert.equal(CORE_CAPABILITY_BITS_V5.KNOWN_MASK, CORE_KNOWN_MASK_V5);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, CORE_FUNCTION_EXPORTS_V5.length);
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) {
    assert.equal(typeof v5.exports[name], 'function', `committed dist-v5 exposes anim export ${name}`);
  }
  for (const [label, core] of [['v5', v5]]) {
    const probe = probeAnimV2Support({ core });
    assert.deepEqual({ ...probe }, { supported: true, status: 3, flags: 8 }, `${label} probe`);
    assert.deepEqual({ ...probeAnimV2Support(core) }, { supported: true, status: 3, flags: 8 }, `${label} probe core binding`);
    const adapter = createAnimKernelAdapter({ core });
    assert.equal(adapter.coreAbiVersion, CORE_ABI_VERSION_V5, `${label} core abi`);
    assert.equal(adapter.animV2Supported, true, `${label} animV2Supported`);
    assert.equal(adapter.animV2ProbeStatus, 3, `${label} animV2ProbeStatus`);
    assert.equal(adapter.report().animV2Supported, true, `${label} report`);
    assert.equal(adapter.report().animV2ProbeStatus, 3, `${label} report probe status`);
    assert.deepEqual({ ...probeAnimV2Support(adapter) }, { supported: true, status: 3, flags: 8 }, `${label} probe via adapter`);
    const session = adapter.createSession();
    assert.equal(session.animV2Supported, true);
    assert.equal(session.supportedFlags, 0xf);
    session.dispose();
  }
  expectError(() => probeAnimV2Support(null), ANIM_KERNEL_ERROR.INVALID_SOURCE, 'probe without source');
});

test('probe: fake anim-v1 core rejects anim-v2 flag 8 (probe status 2)', () => {
  const core = createFakeAnimV1Core(loadV5Core());
  assert.deepEqual({ ...probeAnimV2Support({ core }) }, { supported: false, status: 2, flags: 8 });
  assert.deepEqual({ ...probeAnimV2Support(core) }, { supported: false, status: 2, flags: 8 });
  const adapter = createAnimKernelAdapter({ core });
  assert.equal(adapter.animV2Supported, false);
  assert.equal(adapter.animV2ProbeStatus, 2);
  assert.equal(adapter.report().animV2Supported, false);
  assert.equal(adapter.report().animV2ProbeStatus, 2);
  assert.deepEqual({ ...probeAnimV2Support(adapter) }, { supported: false, status: 2, flags: 8 });
  const session = adapter.createSession();
  assert.equal(session.animV2Supported, false);
  assert.equal(session.supportedFlags, 0x3);
  session.dispose();
});

test('probe: a core accepting anim-v2 flag 8 reports supported (status 3 side-tables-not-set)', () => {
  const { core } = createFakeAnimV2Core(loadV5Core(), { metaProvider: () => encodeAnm1Mirror([]) });
  const probe = probeAnimV2Support({ core });
  assert.deepEqual({ ...probe }, { supported: true, status: 3, flags: 8 });
  const adapter = createAnimKernelAdapter({ core });
  assert.equal(adapter.animV2Supported, true);
  assert.equal(adapter.animV2ProbeStatus, 3);
  assert.equal(adapter.report().animV2Supported, true);
  const session = adapter.createSession();
  assert.equal(session.animV2Supported, true);
  assert.equal(session.supportedFlags, 0xf);
  session.dispose();
});

test('anim-v2 unavailable (fake anim-v1 core) fails closed: INVALID_FLAGS, ANIM_V2_UNAVAILABLE and registry flags-2 fallback', () => {
  const core = createFakeAnimV1Core(loadV5Core());
  const adapter = createAnimKernelAdapter({ core });
  assert.equal(adapter.animV2Supported, false);
  const pool = makePool();
  const doc = encodeUst1Doc({ animations: [{ entries: [animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' })] }], strings: pool.strings });
  const row = makeStyleRow({ animationsRef: 1 });
  const session = adapter.createSession();
  session.setSideTables(doc);
  session.setKeyframes(encodeKey1({ keyframes: [
    { name: 'fade', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] },
  ] }));
  // Base flags still sample through the kernel (fallback path works).
  const baseRes = session.sample({ timeMs: 500, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], flags: 1 });
  assert.equal(baseRes.flags, 1);
  assert.equal(baseRes.metadata, null);
  close(f32OfWord(baseRes.rows[0][84]), 0.5, 1e-6, 'base flags sample on fake anim-v1 core');
  for (const flags of [4, 8, 12]) {
    assert.throws(
      () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], flags }),
      (error) => {
        assert.ok(error instanceof AnimKernelAdapterError);
        assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_FLAGS);
        assert.equal(error.details.animV2Supported, false);
        assert.equal(error.details.reason, 'anim-v2-unavailable');
        assert.equal(error.details.supportedFlags, 0x3);
        assert.equal(error.details.flags, flags);
        return true;
      },
      `flags ${flags}`,
    );
  }
  for (const flags of [16, 32, 0xffffffff, 0x100000000, 4294967296, -1, 1.5, 'x']) {
    expectError(
      () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], flags }),
      ANIM_KERNEL_ERROR.INVALID_FLAGS,
      `out-of-range flags ${String(flags)}`,
    );
  }
  for (const extra of [
    { context: {} },
    { context: { viewport: { width: 100, height: 100 } } },
    { metadata: true },
    { flags: 1, context: { startMs: 5 } },
    { flags: 1, metadata: true },
  ]) {
    assert.throws(
      () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], ...extra }),
      (error) => {
        assert.ok(error instanceof AnimKernelAdapterError);
        assert.equal(error.code, ANIM_KERNEL_ERROR.ANIM_V2_UNAVAILABLE);
        assert.equal(error.details.animV2Supported, false);
        assert.equal(error.details.probeStatus, 2);
        assert.equal(error.details.contextRequested, extra.context !== undefined);
        assert.equal(error.details.metadataRequested, extra.metadata === true);
        return true;
      },
      `option ${JSON.stringify(extra)}`,
    );
  }
  expectError(
    () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], flags: 1, metadata: 'yes' }),
    ANIM_KERNEL_ERROR.INVALID_INPUT,
    'non-boolean metadata option',
  );
  // sampleOnce forwards context/metadata and fails closed on an anim-v1 core.
  expectError(
    () => adapter.sampleOnce({ ust1: doc, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], timeMs: 0, flags: 1, context: {} }),
    ANIM_KERNEL_ERROR.ANIM_V2_UNAVAILABLE,
    'sampleOnce context',
  );
  expectError(
    () => adapter.sampleOnce({ ust1: doc, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], timeMs: 0, flags: 1, metadata: true }),
    ANIM_KERNEL_ERROR.ANIM_V2_UNAVAILABLE,
    'sampleOnce metadata',
  );
  session.dispose();
  // Registry fallback on an anim-v1 core: flags 2, zero counters, no ANM1 tracks.
  const registry = createAnimTransitionRegistry({ adapter });
  const node = {};
  const computed = {
    opacity: 1, transform: [1, 0, 0, 1, 0, 0], color: [0, 0, 0, 1], bgColor: [0, 0, 0, 0], borderColor: [0, 0, 0, 1],
    borderWidth: 0, borderStyle: 0, radius: [0, 0, 0, 0], visibility: 0, shadow: [],
  };
  const records = [{ property: 'opacity', duration: 0.4, delay: 0, timingFunction: 'linear' }];
  const baseline = registry.advance({ node, pseudo: '', computed, transitionRecords: records, timeMs: 0, startMs: 0, animKernelAdapter: adapter });
  const started = registry.advance({
    node, pseudo: '', computed: { ...computed, opacity: 0.5 }, transitionRecords: records, timeMs: 100, startMs: 0, animKernelAdapter: adapter,
  });
  assert.equal(baseline.overrides, null);
  assert.equal(started.startedCount, 0);
  assert.equal(started.retargetedCount, 0);
  assert.equal(started.settledCount, 0);
  assert.equal(started.trackCount, 1);
  assert.equal(started.runningCount, 1);
  assert.equal(started.overrides.opacity, 1);
  assert.equal(registry.inspect(node, '').tracks.length, 0);
  registry.clear();
});

test('base flags path keeps sampling byte-identical with metadata null on the anim-v2 core', () => {
  const core = loadV5Core();
  const adapter = createAnimKernelAdapter({ core });
  const pool = makePool();
  const doc = encodeUst1Doc({ animations: [{ entries: [animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' })] }], strings: pool.strings });
  const kf = encodeKey1({ keyframes: [
    { name: 'fade', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] },
  ] });
  const row = makeStyleRow({ opacity: 1, animationsRef: 1 });
  const res = adapter.sampleOnce({ ust1: doc, keyframes: kf, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], timeMs: 500 });
  assert.equal(res.flags, 3, 'default flags unchanged');
  assert.equal(res.metadata, null, 'no ANM1 block without the metadata flag');
  close(f32OfWord(res.rows[0][84]), 0.5, 1e-6, 'sampled opacity at 500ms');
  assert.equal(res.sideTables, null);
  assert.equal(res.sideTablesWords.length, 0);
  // The anim-v2 core's own session.sample result shape carries metadata: null.
  const session = adapter.createSession();
  session.setSideTables(doc);
  session.setKeyframes(kf);
  const direct = session.sample({ timeMs: 500, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], flags: 1 });
  assert.equal(direct.metadata, null);
  assert.equal(direct.flags, 1);
  close(f32OfWord(direct.rows[0][84]), 0.5, 1e-6, 'direct sample opacity');
  session.dispose();
});

// ---------------------------------------------------------------------------
// ANC1 context encoder: layout vs Rust extension.rs vectors + validation
// ---------------------------------------------------------------------------

const NODE_ROW_NODE1 = [0xffffffff, 0, 0, 1, 0, 0, 0, 0];

test('encodeAnimContextTable matches the Rust ANC1 header and pause-entry vectors', () => {
  // Rust context_header(0, 1, 0, 0, 0, 16, 0) + node_row(1, 0): default context.
  assert.deepEqual(
    Array.from(encodeAnimContextTable({}, [{ nodeId: 1, styleRow: 0 }])),
    [
      0x31434e41, 1, 16, 1, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0x40300000, 0, 0,
      ...NODE_ROW_NODE1,
    ],
  );
  // Rust context_header(CONTEXT_FLAG_VIEWPORT|ROOT_FONT_SIZE|START_MS, 1, 0, 200, 100, 20, 100).
  assert.deepEqual(
    Array.from(encodeAnimContextTable(
      { viewport: { width: 200, height: 100 }, rootFontSize: 20, startMs: 100 },
      [{ nodeId: 1, styleRow: 0 }],
    )),
    [
      0x31434e41, 1, 16, 1, 7, 0, 0, 0,
      0, 0x40690000, 0, 0x40590000,
      0, 0x40340000, 0, 0x40590000,
      ...NODE_ROW_NODE1,
    ],
  );
  // Two nodes + one pause entry whose elapsedMs 0.1 has a non-zero low f64 word
  // (0x3FB999999999999A -> lo 0x9999999a, hi 0x3fb99999), mirroring Rust
  // pause_entry(node_row, record_index, elapsed_ms).
  assert.deepEqual(
    Array.from(encodeAnimContextTable(
      { pauseElapsed: [{ nodeRow: 0, recordIndex: 0, elapsedMs: 0.1 }] },
      [{ nodeId: 1, styleRow: 0 }, { nodeId: 2, styleRow: 1 }],
    )),
    [
      0x31434e41, 1, 16, 2, 8, 1, 0, 0,
      0, 0, 0, 0, 0, 0x40300000, 0, 0,
      ...NODE_ROW_NODE1,
      0xffffffff, 0, 0, 2, 1, 0, 0, 0,
      0, 0, 0x9999999a, 0x3fb99999, 0, 0, 0, 0,
    ],
  );
  // nodeRowIndex alias + viewportWidth/viewportHeight top-level aliases.
  assert.deepEqual(
    Array.from(encodeAnimContextTable(
      { viewportWidth: 320, viewportHeight: 240, pauseElapsed: [{ nodeRowIndex: 0, recordIndex: 1, elapsedMs: 500 }] },
      new Uint32Array(NODE_ROW_NODE1),
    )),
    [
      0x31434e41, 1, 16, 1, 1 | 8, 1, 0, 0,
      0, 0x40740000, 0, 0x406e0000,
      0, 0x40300000, 0, 0,
      ...NODE_ROW_NODE1,
      0, 1, 0, 0x407f4000, 0, 0, 0, 0,
    ],
  );
  // -0 is cleaned to +0 and derives no presence flags.
  assert.deepEqual(
    Array.from(encodeAnimContextTable({ startMs: -0 }, [{ nodeId: 1, styleRow: 0 }])),
    Array.from(encodeAnimContextTable({}, [{ nodeId: 1, styleRow: 0 }])),
  );
  // Explicit contextFlags can force zero-valued presence bits (ABI.md).
  assert.equal(encodeAnimContextTable({ contextFlags: 1 }, [{ nodeId: 1, styleRow: 0 }])[4], 1);
  assert.equal(encodeAnimContextTable({ contextFlags: 6 }, [{ nodeId: 1, styleRow: 0 }])[4], 6);
  assert.equal(encodeAnimContextTable({ contextFlags: 8 }, [{ nodeId: 1, styleRow: 0 }])[4], 8);
});

test('encodeAnimContextTable validates fail-closed (mirrors parse_context_table)', () => {
  const node = [{ nodeId: 1, styleRow: 0 }];
  const cases = [
    ['non-object context', 'x'],
    ['array context', []],
    ['bad viewport type', { viewport: 'x' }],
    ['NaN viewport width', { viewport: { width: Number.NaN, height: 10 } }],
    ['non-finite viewport height', { viewport: { width: 10, height: Number.POSITIVE_INFINITY } }],
    ['negative viewport', { viewport: { width: -1, height: 10 } }],
    ['negative rootFontSize', { rootFontSize: -1 }],
    ['NaN rootFontSize', { rootFontSize: Number.NaN }],
    ['non-finite startMs', { startMs: Number.POSITIVE_INFINITY }],
    ['pauseElapsed not array', { pauseElapsed: {} }],
    ['pause entry not object', { pauseElapsed: [1] }],
    ['pause nodeRow out of range', { pauseElapsed: [{ nodeRow: 1, recordIndex: 0, elapsedMs: 1 }] }],
    ['pause nodeRow negative', { pauseElapsed: [{ nodeRow: -1, recordIndex: 0, elapsedMs: 1 }] }],
    ['pause recordIndex negative', { pauseElapsed: [{ nodeRow: 0, recordIndex: -1, elapsedMs: 1 }] }],
    ['pause elapsed non-finite', { pauseElapsed: [{ nodeRow: 0, recordIndex: 0, elapsedMs: Number.NaN }] }],
    ['pause elapsed missing', { pauseElapsed: [{ nodeRow: 0, recordIndex: 0 }] }],
    ['unsorted pause entries', { pauseElapsed: [
      { nodeRow: 0, recordIndex: 1, elapsedMs: 1 },
      { nodeRow: 0, recordIndex: 0, elapsedMs: 1 },
    ] }],
    ['duplicate pause entries', { pauseElapsed: [
      { nodeRow: 0, recordIndex: 0, elapsedMs: 1 },
      { nodeRow: 0, recordIndex: 0, elapsedMs: 2 },
    ] }],
    ['unknown contextFlags bit', { contextFlags: 0x10 }],
    ['contextFlags above u32 range', { contextFlags: 0x100000000 }],
    ['pause entries without pauseElapsed flag', { contextFlags: 0, pauseElapsed: [{ nodeRow: 0, recordIndex: 0, elapsedMs: 1 }] }],
    ['viewport value with viewport flag clear', { contextFlags: 0, viewport: { width: 1, height: 1 } }],
    ['rootFontSize value with flag clear', { contextFlags: 1, rootFontSize: 20 }],
    ['startMs value with flag clear', { contextFlags: 2, startMs: 5 }],
  ];
  for (const [label, context] of cases) {
    expectError(() => encodeAnimContextTable(context, node), ANIM_KERNEL_ERROR.INVALID_CONTEXT, label);
  }
  // Two pause entries for distinct nodes in ascending order are accepted.
  const table = encodeAnimContextTable({ pauseElapsed: [
    { nodeRow: 0, recordIndex: 0, elapsedMs: 1 },
    { nodeRow: 1, recordIndex: 0, elapsedMs: 2 },
  ] }, [{ nodeId: 1, styleRow: 0 }, { nodeId: 2, styleRow: 1 }]);
  assert.equal(table[3], 2);
  assert.equal(table[5], 2);
  assert.equal(table.length, 16 + 16 + 16);
});

// ---------------------------------------------------------------------------
// ANM1 metadata decoder: Rust extension.rs vectors + fail-closed validation
// ---------------------------------------------------------------------------

function anm1OpacityVector() {
  // extension.rs metadata_transition_counters_and_tracks_inspect t=100 frame:
  // node 7 starts an opacity track (from 1 to 0, 100ms -> 600ms, linear).
  return Uint32Array.from([
    0x314d4e41, 1, 16, 1, 12, 28, 20, 1, 0, 0, 1, 1, 0, 48, 0, 0,
    1, 1, 1, 0, 0, 1, 1, 28, 1, 7, 0, 0,
    0, 20, 0, 0x40590000, 0, 0x407f4000, 0, 0,
    1, 1, 0, 0, 0, 0, 0, 0,
    0, 0x3ff00000, 0, 0,
  ]);
}

test('decodeAnimMetadataBlock decodes the Rust extension.rs opacity-track vector', () => {
  const words = anm1OpacityVector();
  const meta = decodeAnimMetadataBlock(words, { expectedNodeCount: 1 });
  assert.equal(meta.magic, ANIM_KERNEL_METADATA.MAGIC);
  assert.equal(meta.version, 1);
  assert.equal(meta.headerWords, 16);
  assert.equal(meta.nodeCount, 1);
  assert.equal(meta.nodeRecordWords, 12);
  assert.equal(meta.tracksOffsetWords, 28);
  assert.equal(meta.tracksWordCount, 20);
  assert.equal(meta.trackRecordCount, 1);
  assert.equal(meta.metadataFlags, 0);
  assert.equal(meta.totalWords, 48);
  assert.deepEqual({ ...meta.totals }, { startedCount: 1, retargetedCount: 0, settledCount: 0, runningCount: 1, trackRecordCount: 1 });
  assert.equal(meta.nodes.length, 1);
  const node = meta.nodes[0];
  assert.equal(node.nodeId, 7);
  assert.equal(node.pseudo, 0);
  assert.equal(node.overrideMask, ANIM_KERNEL_OVERRIDE_BITS.OPACITY);
  assert.equal(node.transitionMask, 1 << 0);
  assert.deepEqual([node.startedCount, node.retargetedCount, node.settledCount, node.trackCount, node.runningCount], [1, 0, 0, 1, 1]);
  assert.equal(node.trackRecordOffset, 28);
  assert.equal(node.trackRecordCount, 1);
  assert.equal(meta.tracks.length, 1);
  const track = meta.tracks[0];
  assert.equal(track, node.tracks[0]);
  assert.equal(track.kind, 0);
  assert.equal(track.property, 'opacity');
  assert.equal(track.recordWords, 20);
  assert.equal(track.startTimeMs, 100);
  assert.equal(track.durationMs, 500);
  assert.equal(track.delayMs, 0);
  assert.equal(track.timingFunction, 'linear');
  assert.deepEqual(track.easing, {
    kind: 1, keyword: 1, bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0,
  });
  assert.equal(track.from, 1);
  assert.equal(track.to, 0);
  // Plain array and little-endian bytes decode identically.
  assert.deepEqual(decodeAnimMetadataBlock(Array.from(words)), decodeAnimMetadataBlock(words));
  const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
  assert.deepEqual(decodeAnimMetadataBlock(bytes), decodeAnimMetadataBlock(words));
});

test('decodeAnimMetadataBlock decodes transform + shadow tracks (Rust extension.rs sizes)', () => {
  const shadowFrom = [{ x: 0, y: 0, blur: 2, spread: 0, color: [0, 0, 0, 0.5], inset: false }];
  const shadowTo = [{ x: 10, y: 0, blur: 2, spread: 0, color: [0, 0, 0, 0.5], inset: false }];
  const words = encodeAnm1Mirror([{
    nodeId: 3,
    pseudo: 0,
    overrideMask: (1 << 9) | (1 << 1),
    transitionMask: (1 << 1) | (1 << 9),
    startedCount: 2,
    retargetedCount: 0,
    settledCount: 0,
    tracks: [
      {
        kind: 1, startTimeMs: 100, durationMs: 400, delayMs: 0,
        easing: { kind: 1, keyword: 1 }, from: [1, 0, 0, 1, 0, 0], to: [1, 0, 0, 1, 40, 0],
      },
      {
        kind: 9, startTimeMs: 100, durationMs: 400, delayMs: 0,
        easing: { kind: 1, keyword: 1 }, from: shadowFrom, to: shadowTo,
      },
    ],
  }]);
  // 16 header + 12 record + transform (16 + 12 + 12 = 40) + shadow (16 + 18 + 18 = 52).
  assert.equal(words.length, 16 + 12 + 40 + 52);
  assert.equal(words[5], 28);
  assert.equal(words[6], 92);
  assert.equal(words[7], 2);
  assert.equal(words[10], 1);
  assert.equal(words[11], 2);
  assert.equal(words[13], 120);
  assert.equal(words[23], 28);
  assert.equal(words[24], 2);
  const meta = decodeAnimMetadataBlock(words, { expectedNodeCount: 1 });
  const node = meta.nodes[0];
  assert.equal(node.nodeId, 3);
  assert.equal(node.overrideMask, (1 << 9) | (1 << 1));
  assert.equal(node.transitionMask, (1 << 1) | (1 << 9));
  assert.deepEqual([node.startedCount, node.retargetedCount, node.settledCount, node.trackCount, node.runningCount], [2, 0, 0, 2, 1]);
  assert.equal(meta.tracks.length, 2);
  const [t0, t1] = meta.tracks;
  assert.equal(t0.kind, 1);
  assert.equal(t0.property, 'transform');
  assert.equal(t0.recordWords, 40);
  assert.deepEqual(t0.from, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(t0.to, [1, 0, 0, 1, 40, 0]);
  assert.equal(t1.kind, 9);
  assert.equal(t1.property, 'shadow');
  assert.equal(t1.recordWords, 52);
  assert.deepEqual(t1.from, shadowFrom);
  assert.deepEqual(t1.to, shadowTo);
});

test('decodeAnimMetadataBlock covers every track value kind and easing kind', () => {
  const words = encodeAnm1Mirror([{
    nodeId: 5,
    pseudo: 1,
    overrideMask: 0x7ff,
    transitionMask: 0x3ff,
    startedCount: 1,
    retargetedCount: 1,
    settledCount: 1,
    tracks: [
      { kind: 0, startTimeMs: 10, durationMs: 100, delayMs: 5, easing: { kind: 3, count: 4, position: 6 }, from: 0.25, to: 0.75 },
      { kind: 1, startTimeMs: 10, durationMs: 100, delayMs: 0, easing: { kind: 2, x1: 0.25, y1: 0.1, x2: 0.25, y2: 1 }, from: [1, 0, 0, 1, 0, 0], to: [1, 0, 0, 1, 20, 0] },
      { kind: 2, startTimeMs: 10, durationMs: 100, delayMs: 0, easing: { kind: 1, keyword: 2 }, from: [0, 0, 0, 1], to: [1, 0.5, 0.25, 1] },
      { kind: 3, startTimeMs: 10, durationMs: 100, delayMs: 0, easing: { kind: 1, keyword: 2 }, from: [0, 0, 0, 0], to: [0, 0, 1, 1] },
      { kind: 4, startTimeMs: 10, durationMs: 100, delayMs: 0, easing: { kind: 1, keyword: 2 }, from: [0, 0, 0, 1], to: [0, 0, 1, 1] },
      { kind: 5, startTimeMs: 10, durationMs: 100, delayMs: 0, easing: { kind: 1, keyword: 2 }, from: 0, to: 4 },
      { kind: 6, startTimeMs: 10, durationMs: 100, delayMs: 0, easing: { kind: 1, keyword: 2 }, from: 1, to: 2 },
      { kind: 7, startTimeMs: 10, durationMs: 100, delayMs: 0, easing: { kind: 1, keyword: 2 }, from: [0, 0, 0, 0], to: [8, 0, 0, 0] },
      { kind: 8, startTimeMs: 10, durationMs: 100, delayMs: 0, easing: { kind: 1, keyword: 2 }, from: 0, to: 1 },
    ],
  }]);
  const meta = decodeAnimMetadataBlock(words);
  assert.equal(meta.tracks.length, 9);
  const byKind = new Map(meta.tracks.map((t) => [t.kind, t]));
  const expectedWords = new Map([
    [0, 20], [1, 40], [2, 32], [3, 32], [4, 32], [5, 20], [6, 18], [7, 32], [8, 18],
  ]);
  for (const [kind, wordsCount] of expectedWords) {
    assert.equal(byKind.get(kind).recordWords, wordsCount, `kind ${kind} recordWords`);
    assert.equal(byKind.get(kind).property, ANIM_KERNEL_TRANSITION_KINDS[kind]);
  }
  assert.equal(byKind.get(0).timingFunction, 'steps(4, end)');
  assert.equal(byKind.get(0).easing.kind, 3);
  assert.equal(byKind.get(0).easing.stepsCount, 4);
  assert.equal(byKind.get(0).easing.stepsPosition, 6);
  assert.equal(byKind.get(1).easing.kind, 2);
  assert.equal(byKind.get(1).easing.bezierX1, 0.25);
  assert.equal(byKind.get(1).easing.bezierY1, Math.fround(0.1));
  assert.equal(byKind.get(1).timingFunction, `cubic-bezier(0.25, ${Math.fround(0.1)}, 0.25, 1)`);
  assert.equal(byKind.get(2).timingFunction, 'ease');
  assert.deepEqual(byKind.get(2).from, [0, 0, 0, 1]);
  assert.deepEqual(byKind.get(2).to, [1, 0.5, 0.25, 1]);
  assert.equal(byKind.get(5).from, 0);
  assert.equal(byKind.get(5).to, 4);
  assert.equal(byKind.get(6).from, 1);
  assert.equal(byKind.get(6).to, 2);
  assert.deepEqual(byKind.get(7).to, [8, 0, 0, 0]);
  assert.equal(byKind.get(8).to, 1);
  assert.equal(meta.nodes[0].nodeId, 5);
  assert.equal(meta.nodes[0].pseudo, 1);
  assert.equal(meta.nodes[0].trackCount, 9);
  assert.equal(meta.totals.startedCount, 1);
  assert.equal(meta.totals.retargetedCount, 1);
  assert.equal(meta.totals.settledCount, 1);
});

test('decodeAnimMetadataBlock decodes multi-node records, totals and the empty-tree header', () => {
  const words = encodeAnm1Mirror([
    { nodeId: 10, pseudo: 0 },
    {
      nodeId: 11,
      pseudo: 2,
      overrideMask: 1,
      transitionMask: 1,
      startedCount: 1,
      tracks: [{ kind: 0, startTimeMs: 100, durationMs: 400, delayMs: 0, from: 1, to: 0 }],
    },
  ]);
  assert.equal(words[3], 2);
  assert.equal(words[7], 1);
  assert.equal(words[10], 1);
  assert.equal(words[11], 1);
  assert.equal(words[23], 0, 'first node has no track offset');
  assert.equal(words[28 + 7], 16 + 24, 'second node track offset follows both records');
  const meta = decodeAnimMetadataBlock(words, { expectedNodeCount: 2 });
  assert.equal(meta.nodes.length, 2);
  assert.equal(meta.nodes[0].nodeId, 10);
  assert.equal(meta.nodes[0].tracks.length, 0);
  assert.equal(meta.nodes[1].nodeId, 11);
  assert.equal(meta.nodes[1].pseudo, 2);
  assert.equal(meta.nodes[1].tracks.length, 1);
  assert.equal(meta.tracks.length, 1);
  assert.equal(meta.totalWords, 16 + 24 + 20);

  const empty = decodeAnimMetadataBlock(encodeAnm1Mirror([]), { expectedNodeCount: 0 });
  assert.equal(empty.nodeCount, 0);
  assert.equal(empty.totalWords, 16);
  assert.equal(empty.tracksOffsetWords, 0);
  assert.equal(empty.tracksWordCount, 0);
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.tracks, []);
  assert.deepEqual({ ...empty.totals }, { startedCount: 0, retargetedCount: 0, settledCount: 0, runningCount: 0, trackRecordCount: 0 });
});

test('decodeAnimMetadataBlock rejects malformed blocks fail-closed', () => {
  const base = anm1OpacityVector();
  const tampered = (fn) => {
    const words = Uint32Array.from(base);
    fn(words);
    return words;
  };
  const cases = [
    ['short header', () => new Uint32Array(15)],
    ['bad magic', () => tampered((w) => { w[0] ^= 1; })],
    ['bad version', () => tampered((w) => { w[1] = 2; })],
    ['bad headerWords', () => tampered((w) => { w[2] = 15; })],
    ['bad nodeRecordWords', () => tampered((w) => { w[4] = 13; })],
    ['non-zero metadataFlags', () => tampered((w) => { w[12] = 1; })],
    ['reserved header word 14', () => tampered((w) => { w[14] = 1; })],
    ['reserved header word 15', () => tampered((w) => { w[15] = 1; })],
    ['totalWords mismatch', () => tampered((w) => { w[13] = 49; })],
    ['block length mismatch', () => { const w = new Uint32Array(base.length + 1); w.set(base); return w; }],
    ['nodeCount mismatch', () => tampered((w) => { w[3] = 2; })],
    ['unknown overrideMask bit', () => tampered((w) => { w[16] = (1 << 11) | 1; })],
    ['unknown transitionMask bit', () => tampered((w) => { w[17] = (1 << 10) | 1; })],
    ['invalid pseudo', () => tampered((w) => { w[26] = 3; })],
    ['reserved node word', () => tampered((w) => { w[27] = 1; })],
    ['runningCount out of range', () => tampered((w) => { w[22] = 2; })],
    ['runningCount/trackCount mismatch', () => tampered((w) => { w[22] = 0; })],
    ['trackCount mismatch tracks', () => tampered((w) => { w[21] = 2; })],
    ['trackRecordOffset nonzero without tracks', () => {
      const words = Uint32Array.from(encodeAnm1Mirror([{ nodeId: 1, pseudo: 0 }]));
      words[23] = 28;
      return words;
    }],
    ['non-sequential trackRecordOffset', () => tampered((w) => { w[23] = 30; })],
    ['tracksOffset nonzero without track words', () => {
      const words = Uint32Array.from(encodeAnm1Mirror([{ nodeId: 1, pseudo: 0 }]));
      words[5] = 28;
      return words;
    }],
    ['invalid track kind', () => tampered((w) => { w[28] = 10; })],
    ['track recordWords mismatch', () => tampered((w) => { w[29] = 18; })],
    ['track recordWords below prefix', () => tampered((w) => { w[29] = 8; })],
    ['non-finite track time', () => tampered((w) => { w[30] = 0; w[31] = 0x7ff80000; })],
    ['invalid easing kind', () => tampered((w) => { w[36] = 4; })],
    ['invalid easing keyword', () => tampered((w) => { w[37] = 8; })],
    ['keyword easing with non-zero bezier', () => tampered((w) => { w[38] = 1; })],
    ['header totalStartedCount mismatch', () => tampered((w) => { w[7] = 2; })],
    ['header trackRecordCount mismatch', () => tampered((w) => { w[11] = 2; })],
    ['bezier x out of range', () => Uint32Array.from(encodeAnm1Mirror([{
      nodeId: 1,
      pseudo: 0,
      tracks: [{ kind: 0, startTimeMs: 0, durationMs: 1, delayMs: 0, easing: { kind: 2, x1: 1.5, y1: 0, x2: 0.5, y2: 1 }, from: 0, to: 1 }],
    }]))],
    ['steps count zero', () => Uint32Array.from(encodeAnm1Mirror([{
      nodeId: 1,
      pseudo: 0,
      tracks: [{ kind: 0, startTimeMs: 0, durationMs: 1, delayMs: 0, easing: { kind: 3, count: 0, position: 2 }, from: 0, to: 1 }],
    }]))],
    ['jump-none steps count 1', () => Uint32Array.from(encodeAnm1Mirror([{
      nodeId: 1,
      pseudo: 0,
      tracks: [{ kind: 0, startTimeMs: 0, durationMs: 1, delayMs: 0, easing: { kind: 3, count: 1, position: 3 }, from: 0, to: 1 }],
    }]))],
    ['non-finite scalar track value', () => Uint32Array.from(encodeAnm1Mirror([{
      nodeId: 1,
      pseudo: 0,
      tracks: [{ kind: 0, startTimeMs: 0, durationMs: 1, delayMs: 0, from: 0, to: 1 }],
    }])).fill(0x7ff80000, 16 + 12 + 16 + 1, 16 + 12 + 16 + 2)],
    ['shadow layer inset invalid', () => {
      const words = Uint32Array.from(encodeAnm1Mirror([{
        nodeId: 1,
        pseudo: 0,
        tracks: [{
          kind: 9, startTimeMs: 0, durationMs: 1, delayMs: 0,
          from: [{ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
          to: [{ x: 1, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
        }],
      }]));
      // track prefix 16 + layer count 1 + 17-word layer: inset is the 17th layer word.
      words[16 + 12 + 16 + 1 + 16] = 2;
      return words;
    }],
    ['shadow layer count overflow', () => {
      const words = Uint32Array.from(encodeAnm1Mirror([{
        nodeId: 1,
        pseudo: 0,
        tracks: [{
          kind: 9, startTimeMs: 0, durationMs: 1, delayMs: 0,
          from: [{ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
          to: [{ x: 1, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
        }],
      }]));
      words[16 + 12 + 16] = 5;
      return words;
    }],
    ['non-word input', () => 'not words'],
    ['non-integer word array', () => [1.5, 2]],
  ];
  for (const [label, make] of cases) {
    const input = make();
    expectError(() => decodeAnimMetadataBlock(input), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, label);
  }
  expectError(
    () => decodeAnimMetadataBlock(base, { expectedNodeCount: 2 }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'expectedNodeCount mismatch',
  );
});

// ---------------------------------------------------------------------------
// decodeRowOverrides with ANM1 overrideMask
// ---------------------------------------------------------------------------

test('decodeRowOverrides with overrideMask emits static-equal discrete overrides and unions row diffs', () => {
  const row = makeStyleRow({ opacity: 0.5, borderStyle: 2, visibility: 1, borderWidths: [2, 2, 2, 2] });
  // Identical rows: row-diff sees nothing, the mask reports the applied kinds.
  assert.equal(decodeRowOverrides(row, row, null), null);
  assert.equal(decodeRowOverrides(row, row, null, 0), null);
  const mask = ANIM_KERNEL_OVERRIDE_BITS.BORDER_STYLE | ANIM_KERNEL_OVERRIDE_BITS.VISIBILITY
    | ANIM_KERNEL_OVERRIDE_BITS.OPACITY | ANIM_KERNEL_OVERRIDE_BITS.BORDER_WIDTH;
  const masked = decodeRowOverrides(row, row, null, mask);
  assert.deepEqual(masked, {
    opacity: 0.5,
    borderWidths: [2, 2, 2, 2],
    borderWidth: 2,
    borderStyle: 2,
    visibility: 1,
  });
  assert.deepEqual(decodeRowOverrides(row, row, null, { overrideMask: mask }), masked);
  // Mask bits do not suppress row-diff detection (union semantics).
  const changed = Uint32Array.from(row);
  changed[84] = f32Bits(0.25);
  assert.deepEqual(decodeRowOverrides(row, changed, null, 0), { opacity: 0.25 });
  // Transform override whose static row already carries the same matrix ref.
  const tables = {
    tables: {
      transforms: [{ matrix: [1, 0, 0, 1, 5, 0] }],
      shadows: [{ target: 1, boxLayers: 0, textLayers: 0, layers: [{ offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: [1, 0, 0, 1], inset: false }] }],
    },
  };
  const refRow = makeStyleRow({ transformRef: 1, shadowRef: 1 });
  const transformMasked = decodeRowOverrides(refRow, refRow, tables, ANIM_KERNEL_OVERRIDE_BITS.TRANSFORM);
  assert.deepEqual(transformMasked, { transform: [1, 0, 0, 1, 5, 0] });
  const shadowOnly = decodeRowOverrides(refRow, refRow, tables, ANIM_KERNEL_OVERRIDE_BITS.SHADOW);
  assert.deepEqual(shadowOnly, { shadowRef: [{ x: 1, y: 2, blur: 3, spread: 0, color: [1, 0, 0, 1], inset: false }] });
  assert.equal(shadowOnly.textShadowRef, undefined);
  const textShadowOnly = decodeRowOverrides(refRow, refRow, tables, ANIM_KERNEL_OVERRIDE_BITS.TEXT_SHADOW);
  assert.deepEqual(textShadowOnly, { textShadowRef: [] });
  assert.equal(textShadowOnly.shadowRef, undefined);
  // Row-diff shadow ref change without a mask still reports both keys.
  const refRow0 = makeStyleRow({ shadowRef: 0 });
  const diffShadow = decodeRowOverrides(refRow0, refRow, tables);
  assert.deepEqual(diffShadow.shadowRef, [{ x: 1, y: 2, blur: 3, spread: 0, color: [1, 0, 0, 1], inset: false }]);
  assert.deepEqual(diffShadow.textShadowRef, []);
  // Invalid masks fail closed.
  for (const bad of [ANIM_KERNEL_OVERRIDE_MASK_KNOWN + 1, 0x100000000, -1, 1.5, 'x']) {
    expectError(() => decodeRowOverrides(row, row, null, bad), ANIM_KERNEL_ERROR.INVALID_INPUT, `bad mask ${String(bad)}`);
  }
});

// ---------------------------------------------------------------------------
// Fake anim-v2 core: sample() context/metadata plumbing
// ---------------------------------------------------------------------------

test('fake anim-v2 core: sample encodes the ANC1 context table and decodes the ANM1 block', () => {
  const { core, state } = createFakeAnimV2Core(loadV5Core(), {
    metaProvider: ({ nodeRows }) => (nodeRows.length === 0
      ? encodeAnm1Mirror([])
      : encodeAnm1Mirror([{
        nodeId: nodeRows[0][3] | 0,
        pseudo: nodeRows[0][5],
        overrideMask: ANIM_KERNEL_OVERRIDE_BITS.OPACITY,
        transitionMask: 0,
        startedCount: 0,
        retargetedCount: 0,
        settledCount: 0,
        tracks: [],
      }])),
  });
  const adapter = createAnimKernelAdapter({ core });
  assert.equal(adapter.animV2Supported, true);
  const pool = makePool();
  const doc = encodeUst1Doc({ animations: [{ entries: [animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' })] }], strings: pool.strings });
  const kf = encodeKey1({ keyframes: [
    { name: 'fade', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] },
  ] });
  const row = makeStyleRow({ opacity: 1, animationsRef: 1 });
  const session = adapter.createSession();
  session.setSideTables(doc);
  session.setKeyframes(kf);

  // CONTEXT flag only: the staged node table is the ANC1 block, base flags are
  // forwarded to the kernel (no metadata block, result.metadata null).
  const context = {
    viewport: { width: 200, height: 100 },
    rootFontSize: 20,
    startMs: 5,
    pauseElapsed: [{ nodeRow: 0, recordIndex: 0, elapsedMs: 10 }],
  };
  const node = { nodeId: 4, styleRow: 0 };
  const ctxRes = session.sample({ timeMs: 500, styleRows: [row], nodeRows: [node], flags: 1, context });
  assert.equal(ctxRes.flags, 1 | ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT);
  assert.equal(ctxRes.metadata, null);
  close(f32OfWord(ctxRes.rows[0][84]), 0.5, 1e-6, 'base core still samples opacity');
  const capturedCtx = state.captured[state.captured.length - 1];
  assert.equal(capturedCtx.flags, 1 | ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT);
  assert.equal(capturedCtx.nodeWords, 16 + 8 + 8);
  assert.deepEqual(capturedCtx.treeWords, Array.from(encodeAnimContextTable(context, [node])));
  // Flags-only CONTEXT bit (no context option) encodes the default ANC1 header.
  const ctxDefault = session.sample({ timeMs: 500, styleRows: [row], nodeRows: [node], flags: 1 | 4 });
  assert.equal(ctxDefault.flags, 5);
  assert.equal(ctxDefault.metadata, null);
  assert.deepEqual(state.captured[state.captured.length - 1].treeWords, Array.from(encodeAnimContextTable({}, [node])));

  // METADATA option: flags gains bit 3 and the appended ANM1 block is decoded.
  const metaRes = session.sample({
    timeMs: 500,
    styleRows: [row],
    nodeRows: [{ nodeId: 11, styleRow: 0, pseudo: 2 }],
    flags: 1,
    metadata: true,
  });
  assert.equal(metaRes.flags, 1 | ANIM_KERNEL_SAMPLE_FLAGS.METADATA);
  assert.equal(metaRes.rows.length, 1);
  close(f32OfWord(metaRes.rows[0][84]), 0.5, 1e-6, 'sampled row from base core');
  assert.equal(metaRes.metadata.nodeCount, 1);
  assert.equal(metaRes.metadata.nodes[0].nodeId, 11);
  assert.equal(metaRes.metadata.nodes[0].pseudo, 2);
  assert.equal(metaRes.metadata.nodes[0].overrideMask, ANIM_KERNEL_OVERRIDE_BITS.OPACITY);
  assert.equal(state.captured[state.captured.length - 1].flags, 1 | ANIM_KERNEL_SAMPLE_FLAGS.METADATA);

  // CONTEXT + METADATA together (flags 13): ANC1 input + ANM1 output.
  const bothRes = session.sample({
    timeMs: 500,
    styleRows: [row],
    nodeRows: [{ nodeId: 12, styleRow: 0 }],
    flags: 1,
    context: { rootFontSize: 20 },
    metadata: true,
  });
  assert.equal(bothRes.flags, 1 | 4 | 8);
  assert.equal(bothRes.metadata.nodes[0].nodeId, 12);
  const capturedBoth = state.captured[state.captured.length - 1];
  assert.equal(capturedBoth.flags, 13);
  assert.deepEqual(capturedBoth.treeWords, Array.from(encodeAnimContextTable({ rootFontSize: 20 }, [{ nodeId: 12, styleRow: 0 }])));

  // Empty tree with metadata: the 16-word header with nodeCount 0.
  const emptyRes = session.sample({ timeMs: 0, styleRows: [], nodeRows: [], flags: ANIM_KERNEL_SAMPLE_FLAGS.METADATA });
  assert.equal(emptyRes.rows.length, 0);
  assert.equal(emptyRes.metadata.nodeCount, 0);
  assert.equal(emptyRes.metadata.totalWords, 16);
  assert.equal(emptyRes.metadata.tracksOffsetWords, 0);
  assert.equal(emptyRes.metadata.trackRecordCount, 0);
  session.dispose();
});

test('fake anim-v2 core: sampleOnce forwards context/metadata and surfaces metadata', () => {
  const { core } = createFakeAnimV2Core(loadV5Core(), {
    metaProvider: ({ nodeRows }) => encodeAnm1Mirror(nodeRows.map((row) => ({
      nodeId: row[3] | 0,
      pseudo: row[5],
      overrideMask: 0,
      transitionMask: 0,
      startedCount: 0,
      retargetedCount: 0,
      settledCount: 0,
      tracks: [],
    }))),
  });
  const adapter = createAnimKernelAdapter({ core });
  const pool = makePool();
  const doc = encodeUst1Doc({ animations: [{ entries: [transitionEntry(pool, { property: 'opacity', duration: 0.4, timing: 'linear' })] }], strings: pool.strings });
  const row = makeStyleRow({ opacity: 1, animationsRef: 1 });
  const res = adapter.sampleOnce({
    ust1: doc,
    styleRows: [row],
    nodeRows: [{ nodeId: 21, styleRow: 0 }, { nodeId: 22, styleRow: 0, pseudo: 1 }],
    timeMs: 0,
    flags: 2,
    context: { startMs: 1000 },
    metadata: true,
  });
  assert.equal(res.flags, 2 | 4 | 8);
  assert.equal(res.metadata.nodeCount, 2);
  assert.deepEqual(res.metadata.nodes.map((n) => [n.nodeId, n.pseudo]), [[21, 0], [22, 1]]);
  assert.equal(res.metadata.totalWords, 16 + 24);
});

// ---------------------------------------------------------------------------
// Fake anim-v2 core: transition registry flags 2|8, counters and tracks
// ---------------------------------------------------------------------------

const REGISTRY_TRANSITION_KINDS = ['opacity', 'transform', 'color', 'bgColor', 'borderColor', 'borderWidth', 'borderStyle', 'radius', 'visibility', 'shadow'];

function overrideKindsToMask(overrides) {
  if (!overrides) return 0;
  let mask = 0;
  for (const key of Object.keys(overrides)) {
    const idx = REGISTRY_TRANSITION_KINDS.indexOf(key);
    if (idx >= 0) mask |= 1 << idx;
  }
  return mask;
}

function mirrorEasingFromTiming(timing) {
  const token = String(timing || 'ease').trim().toLowerCase();
  const keywords = {
    linear: 1, ease: 2, 'ease-in': 3, 'ease-out': 4, 'ease-in-out': 5, 'step-start': 6, 'step-end': 7,
  };
  return { kind: 1, keyword: keywords[token] || 2 };
}

function tolerantDeepEqual(actual, expected, eps, label) {
  if (typeof actual === 'number' && typeof expected === 'number') {
    close(actual, expected, eps, label);
    return;
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    assert.equal(actual.length, expected.length, `${label} length`);
    for (let i = 0; i < actual.length; i += 1) tolerantDeepEqual(actual[i], expected[i], eps, `${label}[${i}]`);
    return;
  }
  if (actual && expected && typeof actual === 'object' && typeof expected === 'object') {
    for (const key of Object.keys(expected)) tolerantDeepEqual(actual[key], expected[key], eps, `${label}.${key}`);
    return;
  }
  assert.equal(actual, expected, label);
}

test('fake anim-v2 core: transition registry samples flags 2|8 and maps ANM1 counters/tracks', () => {
  const oracle = createTransitionRegistryOracle();
  let oracleFrame = null;
  const { core, state } = createFakeAnimV2Core(loadV5Core(), {
    metaProvider: ({ nodeRows }) => {
      assert.ok(oracleFrame, 'oracle frame prepared before adapter advance');
      const row = nodeRows[0];
      assert.equal(nodeRows.length, 1);
      return encodeAnm1Mirror([{
        nodeId: row[3] | 0,
        pseudo: row[5],
        overrideMask: oracleFrame.overrideMask,
        transitionMask: oracleFrame.transitionMask,
        startedCount: oracleFrame.startedCount,
        retargetedCount: oracleFrame.retargetedCount,
        settledCount: oracleFrame.settledCount,
        trackCount: oracleFrame.trackCount,
        runningCount: oracleFrame.runningCount,
        tracks: oracleFrame.tracks,
      }]);
    },
  });
  const adapter = createAnimKernelAdapter({ core });
  assert.equal(adapter.animV2Supported, true);
  const registry = createAnimTransitionRegistry({ adapter });
  const nodeObj = {};
  const transitionRecords = [
    { property: 'all', duration: 0.5, delay: 0, timingFunction: 'linear' },
    { property: 'background', duration: 0.25, delay: 0, timingFunction: 'ease' },
    { property: 'opacity', duration: 0.25, delay: 0.125, timingFunction: 'linear' },
  ];
  const base = {
    opacity: 1,
    transform: [1, 0, 0, 1, 0, 0],
    color: [0, 0, 0, 1],
    bgColor: [0, 0, 0, 1],
    borderColor: [0, 0, 0, 1],
    borderWidth: 0,
    borderStyle: 1,
    radius: [0, 0, 0, 0],
    visibility: 0,
    shadow: [{ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
  };
  const next = {
    ...base,
    opacity: 0.5,
    transform: [1, 0, 0, 1, 40, 0],
    color: [1, 0, 0, 1],
    bgColor: [0, 1, 0, 1],
    borderColor: [0, 0, 1, 1],
    borderWidth: 4,
    borderStyle: 2,
    radius: [8, 8, 8, 8],
    visibility: 1,
    shadow: [{ x: 40, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
  };
  // Frames: baseline -> change at 100ms -> mid 200/300ms -> retarget 400ms ->
  // settled frames; durations are binary-exact so the kernel f32 row matches.
  const frames = [
    { t: 0, style: base },
    { t: 100, style: next },
    { t: 200, style: next },
    { t: 300, style: next },
    { t: 400, style: base },
    { t: 500, style: base },
    { t: 600, style: base },
    { t: 700, style: base },
    { t: 900, style: base },
    { t: 1200, style: base },
  ];
  let sawStarted = false;
  let sawRetargeted = false;
  let sawSettled = false;
  let sawTracks = false;
  for (const frame of frames) {
    const oracleRes = oracle.advance({
      node: nodeObj, pseudo: '', computed: frame.style, transitionRecords, timeMs: frame.t, startMs: 0,
    });
    const oracleInspected = oracle.inspect(nodeObj, '');
    const mask = overrideKindsToMask(oracleRes.overrides);
    oracleFrame = {
      overrideMask: mask,
      transitionMask: mask,
      startedCount: oracleRes.startedCount,
      retargetedCount: oracleRes.retargetedCount,
      settledCount: oracleRes.settledCount,
      trackCount: oracleRes.trackCount,
      runningCount: oracleRes.runningCount,
      tracks: oracleInspected.tracks.map((track) => ({
        kind: REGISTRY_TRANSITION_KINDS.indexOf(track.property),
        startTimeMs: track.startTimeMs,
        durationMs: track.durationMs,
        delayMs: track.delayMs,
        easing: mirrorEasingFromTiming(track.timingFunction),
        from: track.from,
        to: track.to,
      })),
    };
    const adapterRes = registry.advance({
      node: nodeObj, pseudo: '', computed: frame.style, transitionRecords, timeMs: frame.t, startMs: 0, animKernelAdapter: adapter,
    });
    assert.equal(state.captured[state.captured.length - 1].flags, 2 | 8, `registry flags t=${frame.t}`);
    assert.equal(adapterRes.runningCount, oracleRes.runningCount, `runningCount t=${frame.t}`);
    assert.equal(adapterRes.trackCount, oracleRes.trackCount, `trackCount t=${frame.t}`);
    assert.equal(adapterRes.startedCount, oracleRes.startedCount, `startedCount t=${frame.t}`);
    assert.equal(adapterRes.retargetedCount, oracleRes.retargetedCount, `retargetedCount t=${frame.t}`);
    assert.equal(adapterRes.settledCount, oracleRes.settledCount, `settledCount t=${frame.t}`);
    if (oracleRes.startedCount > 0) sawStarted = true;
    if (oracleRes.retargetedCount > 0) sawRetargeted = true;
    if (oracleRes.settledCount > 0) sawSettled = true;
    const inspected = registry.inspect(nodeObj, '');
    assert.equal(inspected.tracks.length, oracleInspected.tracks.length, `tracks length t=${frame.t}`);
    for (let i = 0; i < inspected.tracks.length; i += 1) {
      const a = inspected.tracks[i];
      const o = oracleInspected.tracks[i];
      sawTracks = true;
      assert.equal(a.kind, REGISTRY_TRANSITION_KINDS.indexOf(o.property), `track[${i}] kind t=${frame.t}`);
      assert.equal(a.property, o.property, `track[${i}] property t=${frame.t}`);
      assert.equal(a.timingFunction, o.timingFunction, `track[${i}] timingFunction t=${frame.t}`);
      close(a.startTimeMs, o.startTimeMs, 1e-6, `track[${i}] startTimeMs t=${frame.t}`);
      close(a.durationMs, o.durationMs, 1e-6, `track[${i}] durationMs t=${frame.t}`);
      close(a.delayMs, o.delayMs, 1e-6, `track[${i}] delayMs t=${frame.t}`);
      tolerantDeepEqual(a.from, o.from, 1e-5, `track[${i}] from t=${frame.t}`);
      tolerantDeepEqual(a.to, o.to, 1e-5, `track[${i}] to t=${frame.t}`);
    }
    if (oracleRes.overrides) {
      assert.ok(adapterRes.overrides, `overrides present t=${frame.t}`);
      for (const key of Object.keys(oracleRes.overrides)) {
        assert.ok(adapterRes.overrides[key] !== undefined, `override ${key} t=${frame.t}`);
        tolerantDeepEqual(adapterRes.overrides[key], oracleRes.overrides[key], 1e-4, `override ${key} t=${frame.t}`);
      }
    } else {
      assert.equal(adapterRes.overrides, null, `no overrides t=${frame.t}`);
    }
  }
  assert.equal(sawStarted, true, 'saw a started frame');
  assert.equal(sawRetargeted, true, 'saw a retargeted frame');
  assert.equal(sawSettled, true, 'saw a settled frame');
  assert.equal(sawTracks, true, 'saw active tracks');
  // After the settled frame inspect() reports no active tracks and the
  // registry still prunes/clears like the production registry.
  const inspectedEnd = registry.inspect(nodeObj, '');
  assert.equal(inspectedEnd.tracks.length, 0);
  assert.equal(registry.pruneUnvisited(new Set([nodeObj])), 0);
  assert.equal(registry.pruneUnvisited(new Set()), 1);
  assert.equal(registry.inspect(nodeObj, ''), null);
  registry.clear();
  assert.equal(registry.size, 0);
});

test('fake anim-v2 core: registry flags 2|8 keeps discrete static-equal overrides via overrideMask', () => {
  // border-style flips to the after-change static value at progress 0.5: the
  // sampled row equals the input row, so only the ANM1 overrideMask reveals
  // the active borderStyle override.
  const { core } = createFakeAnimV2Core(loadV5Core(), {
    metaProvider: ({ nodeRows }) => encodeAnm1Mirror([{
      nodeId: nodeRows[0][3] | 0,
      pseudo: nodeRows[0][5],
      overrideMask: ANIM_KERNEL_OVERRIDE_BITS.BORDER_STYLE,
      transitionMask: 1 << 6,
      startedCount: 0,
      retargetedCount: 0,
      settledCount: 0,
      trackCount: 1,
      runningCount: 1,
      tracks: [{
        kind: 6, startTimeMs: 100, durationMs: 500, delayMs: 0, easing: { kind: 1, keyword: 1 }, from: 1, to: 2,
      }],
    }]),
  });
  const adapter = createAnimKernelAdapter({ core });
  const registry = createAnimTransitionRegistry({ adapter });
  const node = {};
  const records = [{ property: 'border-style', duration: 0.5, delay: 0, timingFunction: 'linear' }];
  const base = {
    opacity: 1, transform: [1, 0, 0, 1, 0, 0], color: [0, 0, 0, 1], bgColor: [0, 0, 0, 0], borderColor: [0, 0, 0, 1],
    borderWidth: 2, borderStyle: 1, radius: [0, 0, 0, 0], visibility: 0, shadow: [],
  };
  const next = { ...base, borderStyle: 2 };
  registry.advance({ node, pseudo: '', computed: base, transitionRecords: records, timeMs: 0, startMs: 0, animKernelAdapter: adapter });
  registry.advance({ node, pseudo: '', computed: next, transitionRecords: records, timeMs: 100, startMs: 0, animKernelAdapter: adapter });
  const res = registry.advance({ node, pseudo: '', computed: next, transitionRecords: records, timeMs: 350, startMs: 0, animKernelAdapter: adapter });
  assert.equal(res.overrides.borderStyle, 2, 'mask-driven discrete override reaches the result');
  assert.equal(res.trackCount, 1);
  assert.equal(res.runningCount, 1);
  const inspected = registry.inspect(node, '');
  assert.equal(inspected.tracks.length, 1);
  assert.equal(inspected.tracks[0].property, 'borderStyle');
  assert.equal(inspected.tracks[0].kind, 6);
  assert.equal(inspected.tracks[0].from, 1);
  assert.equal(inspected.tracks[0].to, 2);
  registry.clear();
});

test('fake anim-v2 core: registry fails closed when ANM1 metadata is missing', () => {
  const { core, state } = createFakeAnimV2Core(loadV5Core(), { metaProvider: () => encodeAnm1Mirror([]) });
  const adapter = createAnimKernelAdapter({ core });
  const registry = createAnimTransitionRegistry({ adapter });
  const node = {};
  const computed = {
    opacity: 1, transform: [1, 0, 0, 1, 0, 0], color: [0, 0, 0, 1], bgColor: [0, 0, 0, 0], borderColor: [0, 0, 0, 1],
    borderWidth: 0, borderStyle: 0, radius: [0, 0, 0, 0], visibility: 0, shadow: [],
  };
  // metaProvider returns a 0-node block: the registry expects the nodeId 1 record.
  expectError(
    () => registry.advance({ node, pseudo: '', computed, transitionRecords: null, timeMs: 0, startMs: 0, animKernelAdapter: adapter }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'missing registry node metadata',
  );
  assert.equal(state.captured.length, 1);
  registry.dispose();
});

test('M376/M484 anim-kernel-adapter binds core ABI v5 only with the live known cap mask', () => {
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION_V4, 4, 'historical ABI 4 constant stays exported');
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES_V4, 0x7ffe, 'historical ABI 4 mask stays exported');
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION_V5, CORE_ABI_VERSION_V5);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES_V5, CORE_CAPABILITY_BITS_V5.KNOWN_MASK);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES_V5, CORE_KNOWN_MASK_V5);
  assert.deepEqual([...ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS], [CORE_ABI_VERSION_V5]);
  const base = loadV5Core();
  const mk = (abi, caps) => {
    const exportsObj = Object.create(base.exports);
    Object.defineProperty(exportsObj, 'air_core_abi_version', { value: () => abi });
    Object.defineProperty(exportsObj, 'air_core_capabilities', { value: () => caps });
    return { exports: exportsObj, memory: base.memory, capabilities: caps };
  };
  // Core ABI v5 with the live known mask binds.
  const v5 = createAnimKernelAdapter({ core: mk(CORE_ABI_VERSION_V5, ANIM_KERNEL_KNOWN_CAPABILITIES_V5) });
  assert.equal(v5.coreAbiVersion, CORE_ABI_VERSION_V5);
  assert.equal(v5.capabilities, ANIM_KERNEL_KNOWN_CAPABILITIES_V5);
  // Valid ABI 5 subset masks (a strict subset of the live known mask) bind.
  const v5SubsetMask = ANIM_KERNEL_KNOWN_CAPABILITIES_V5 & 0xfffffe;
  assert.notEqual(v5SubsetMask, ANIM_KERNEL_KNOWN_CAPABILITIES_V5, 'subset is strictly smaller than the known mask');
  const v5Subset = createAnimKernelAdapter({ core: mk(CORE_ABI_VERSION_V5, v5SubsetMask) });
  assert.equal(v5Subset.coreAbiVersion, CORE_ABI_VERSION_V5);
  assert.equal(v5Subset.capabilities, v5SubsetMask);
  // Retired ABI 2 / 3 / 4 and unsupported ABI 6 cores fail closed typed.
  for (const abi of [2, 3, 4, 6]) {
    expectError(
      () => createAnimKernelAdapter({ core: mk(abi, ANIM_KERNEL_KNOWN_CAPABILITIES_V4) }),
      ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
      `abi ${abi} rejected`,
    );
  }
  // Unknown bits outside the live v5 known mask and the reserved bit 0 fail closed.
  expectError(
    () => createAnimKernelAdapter({ core: mk(CORE_ABI_VERSION_V5, (ANIM_KERNEL_KNOWN_CAPABILITIES_V5 | (1 << 31)) >>> 0) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v5 bit 31 outside known mask',
  );
  expectError(
    () => createAnimKernelAdapter({ core: mk(CORE_ABI_VERSION_V5, 0xffffffff) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v5 0xffffffff outside known mask',
  );
  expectError(
    () => createAnimKernelAdapter({ core: mk(CORE_ABI_VERSION_V5, (ANIM_KERNEL_KNOWN_CAPABILITIES_V5 | 1) >>> 0) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v5 reserved bit 0 set',
  );
  // Valid ABI 5 mask without CAP_ANIM (0x400) fails closed as CAPABILITY_MISSING.
  expectError(
    () => createAnimKernelAdapter({ core: mk(CORE_ABI_VERSION_V5, ANIM_KERNEL_KNOWN_CAPABILITIES_V5 & ~0x400) }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'v5 missing CAP_ANIM',
  );
});

test('M471 anim-kernel-adapter accepts the committed dist-v5 (abi 5 / live known caps)', () => {
  const bytes = readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)));
  const core = {
    exports: instance.exports,
    memory: instance.exports.memory,
    capabilities: instance.exports.air_core_capabilities(),
  };
  assert.equal(core.exports.air_core_abi_version(), CORE_ABI_VERSION_V5);
  assert.equal(core.capabilities >>> 0, CORE_CAPABILITY_BITS_V5.KNOWN_MASK);
  assert.equal(core.capabilities >>> 0, ANIM_KERNEL_KNOWN_CAPABILITIES_V5);
  const adapter = createAnimKernelAdapter({ core });
  assert.equal(adapter.coreAbiVersion, CORE_ABI_VERSION_V5);
  assert.equal(adapter.capabilities, CORE_CAPABILITY_BITS_V5.KNOWN_MASK);
  assert.equal(adapter.report().capabilities, CORE_CAPABILITY_BITS_V5.KNOWN_MASK);
});
