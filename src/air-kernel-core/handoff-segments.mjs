/**
 * JS helpers for the Core ABI v3/v4/v5 handoff registry (`CAP_ARENA_HANDOFF`,
 * M254/M375/M418; contract in `crates/audit-core/ABI.md` §11).
 *
 * The unified core module (ABI v3 `crates/audit-core/dist-v3/audit_core.wasm`,
 * ABI v4 `crates/audit-core/dist-v4/audit_core.wasm` or ABI v5
 * `crates/audit-core/dist-v5/audit_core.wasm`)
 * links a thread-local segment registry (`crates/audit-arena/src/handoff.rs`)
 * exposed through seven `air_arena_*` exports. Producers (style / layout)
 * publish segment descriptors and ids; consumers (layout / render) borrow the
 * same linear-memory bytes without a JS round trip. This module is the single
 * JS-side client for that registry:
 *
 *   - `createCoreHandoffBinding(core, options)` validates a core binding
 *     fail-closed: `air_core_abi_version()` is `3`, `4` or `5`, a valid
 *     capability mask for that ABI (v3 `0x1ffe` / v4 `0x7ffe` / v5 `0x3ffffe`)
 *     with `CAP_ARENA_HANDOFF`
 *     (0x1000) set, all seven `air_arena_*` exports callable,
 *     `air_arena_handoff_abi_version() === 1`, and one shared memory. ABI
 *     v1/v2 cores and any missing export/capability are rejected with a typed
 *     `CoreHandoffError`; there is no silent downgrade.
 *   - `loadCoreHandoff(options)` / `loadCoreHandoffAsync(options)` load a
 *     committed ABI v3/v4/v5 core artifact (or an injected core binding)
 *     through the multi-ABI core-loader profile and wrap it in the same
 *     binding.
 *   - Segment helpers: `segmentCount()`, `epoch()`, `ptr(id)`,
 *     `validate(id, kind, expectedLen, align)`, `release(id)`,
 *     `desc(id, scratch)`, `tryDesc(id, scratch)` and `bytes(id, scratch)`
 *     over the `air_arena_segment_*` exports, plus the pure
 *     `decodeSegmentDesc(words)` codec for the 32-byte `SegmentDesc`
 *     (`8 x LE u32`).
 *   - `air_arena_segment_desc` writes into a caller-supplied 4-byte-aligned
 *     32 B scratch inside linear memory (ABI §11.5; there is no dedicated
 *     staging export). Scratches come from a namespace `input_ensure` window,
 *     which lives in the shared `CoreArena`: any later `ensure` on any slot
 *     can repack/relocate the arena, so a previously taken numeric pointer is
 *     only valid until the next arena capacity change. Bindings therefore
 *     accept a `descScratch` resolver (`(words) => ptr` or
 *     `{ ensure(words) => ptr }`, called immediately before every
 *     `air_arena_segment_desc`) or a fixed `descScratchPtr` when the caller
 *     guarantees no intervening arena growth; a missing scratch fails closed
 *     (`SCRATCH_REQUIRED`) instead of guessing a buffer.
 *   - Error-surface helpers shared by the kernel bridges:
 *     `styleStatusToSegmentError` (31..=41), `layoutStatusToSegmentError`
 *     (44..=54) and `renderProtocolErrorToSegmentError` (`handoff-*` names).
 *
 * Pure ESM leaf: imports only sibling `air-kernel-core` modules, no `node:`
 * built-ins, no DOM/host globals, no dynamic code generation, LF endings.
 * Safe for browser, Node and WeChat mini-game bundles.
 */

import {
  CORE_ABI_VERSION_V3,
  CORE_ABI_VERSION_V4,
  CORE_ABI_VERSION_V5,
  CORE_ARENA_EXPORTS,
  CORE_LAYOUT_EXPORTS_V3,
  CORE_RENDER_EXPORTS_V3,
  CORE_STYLE_EXPORTS_V3,
  loadCoreWasm,
  loadCoreWasmAsync,
} from './core-loader.mjs';
import {
  CORE_CAP_V3,
  CORE_KNOWN_MASK_V3,
  CORE_KNOWN_MASK_V4,
  CORE_KNOWN_MASK_V5,
} from './capability-router.mjs';

export const CORE_HANDOFF_ABI_VERSION = 1;
export const CORE_HANDOFF_DESC_WORDS = 8;
export const CORE_HANDOFF_DESC_BYTES = CORE_HANDOFF_DESC_WORDS * 4;
export const CORE_HANDOFF_CAPABILITY = CORE_CAP_V3.ARENA_HANDOFF;
export const CORE_HANDOFF_KNOWN_CAPABILITIES = CORE_KNOWN_MASK_V3;
// Core ABI v4 adds CAP_RENDER_FILTERS_GROUPS 0x2000 and CAP_RENDER_RESOURCES
// 0x4000 on top of the v3 known mask (0x7ffe); the handoff registry itself
// (CAP_ARENA_HANDOFF 0x1000, handoff ABI 1, seven air_arena_* exports) is
// unchanged and is served identically by v3 and v4 cores.
export const CORE_HANDOFF_KNOWN_CAPABILITIES_V4 = CORE_KNOWN_MASK_V4;
// Core ABI v5 adds the seven default-off kernel slice feature bits
// 0x8000..0x200000 on top of the v4 known mask (0x3ffffe); the handoff
// registry itself (CAP_ARENA_HANDOFF 0x1000, handoff ABI 1, seven air_arena_*
// exports) is unchanged and is served identically by v3, v4 and v5 cores.
export const CORE_HANDOFF_KNOWN_CAPABILITIES_V5 = CORE_KNOWN_MASK_V5;
/** Core ABI versions that can serve the handoff registry (v3, v4, v5). */
export const CORE_HANDOFF_SUPPORTED_ABI_VERSIONS = Object.freeze([
  CORE_ABI_VERSION_V3,
  CORE_ABI_VERSION_V4,
  CORE_ABI_VERSION_V5,
]);
export const CORE_HANDOFF_REQUIRED_EXPORTS = CORE_ARENA_EXPORTS;

/** Additive kernel handoff exports per namespace (ABI §11.2). */
export const CORE_HANDOFF_NAMESPACE_EXPORTS = Object.freeze({
  style: Object.freeze(['air_style_publish_segments', 'air_style_segment_id']),
  layout: Object.freeze([
    'air_layout_publish_segments',
    'air_layout_segment_id',
    'air_layout_set_side_tables_ust1_from_segment',
    'air_layout_set_tree_from_segments',
  ]),
  render: Object.freeze([
    'air_render_set_side_tables_from_segment',
    'air_render_set_styles_from_segment',
    'air_render_set_tree_from_segments',
  ]),
});

export const SEGMENT_KIND = Object.freeze({
  STYLE_ROWS: 1,
  STYLE_UST1: 2,
  LAYOUT_ROWS: 3,
  LAYOUT_LINES: 4,
  LAYOUT_GLYPHS: 5,
  LAYOUT_TEXT_OUT: 6,
  FONT_ADVANCES: 7,
  LAYOUT_STICKY: 8,
  LAYOUT_PSEUDO: 9,
  LAYOUT_CLIP_WORDS: 10,
  LAYOUT_TREE_LINKS: 11,
  LAYOUT_CHILDREN: 12,
});

export const SEGMENT_KIND_NAME = Object.freeze({
  1: 'STYLE_ROWS',
  2: 'STYLE_UST1',
  3: 'LAYOUT_ROWS',
  4: 'LAYOUT_LINES',
  5: 'LAYOUT_GLYPHS',
  6: 'LAYOUT_TEXT_OUT',
  7: 'FONT_ADVANCES',
  8: 'LAYOUT_STICKY',
  9: 'LAYOUT_PSEUDO',
  10: 'LAYOUT_CLIP_WORDS',
  11: 'LAYOUT_TREE_LINKS',
  12: 'LAYOUT_CHILDREN',
});

export const SEGMENT_SLOT = Object.freeze({
  FONT: 0,
  STYLE: 1,
  LAYOUT: 2,
  RENDER: 3,
});

export const SEGMENT_SLOT_NAME = Object.freeze({
  0: 'FONT',
  1: 'STYLE',
  2: 'LAYOUT',
  3: 'RENDER',
});

export const SEGMENT_ERROR = Object.freeze({
  OK: 0,
  INVALID_ID: 1,
  KIND_MISMATCH: 2,
  LEN_MISMATCH: 3,
  MISALIGNED: 4,
  STALE_GENERATION: 5,
  STALE_EPOCH: 6,
  TABLE_FULL_OR_OOM: 7,
  INVALID_OWNER: 8,
  INVALID_ARGUMENT: 9,
  UNSUPPORTED: 10,
});

export const SEGMENT_ERROR_NAME = Object.freeze({
  0: 'OK',
  1: 'INVALID_ID',
  2: 'KIND_MISMATCH',
  3: 'LEN_MISMATCH',
  4: 'MISALIGNED',
  5: 'STALE_GENERATION',
  6: 'STALE_EPOCH',
  7: 'TABLE_FULL_OR_OOM',
  8: 'INVALID_OWNER',
  9: 'INVALID_ARGUMENT',
  10: 'UNSUPPORTED',
});

/** Kind -> producer / row size / declared alignment (ABI §11.6). */
export const SEGMENT_KIND_INFO = Object.freeze({
  1: Object.freeze({ kind: 1, name: 'STYLE_ROWS', producer: 'style', rowBytes: 512, align: 4 }),
  2: Object.freeze({ kind: 2, name: 'STYLE_UST1', producer: 'style', rowBytes: 0, align: 4 }),
  3: Object.freeze({ kind: 3, name: 'LAYOUT_ROWS', producer: 'layout', rowBytes: 136, align: 8 }),
  4: Object.freeze({ kind: 4, name: 'LAYOUT_LINES', producer: 'layout', rowBytes: 40, align: 4 }),
  5: Object.freeze({ kind: 5, name: 'LAYOUT_GLYPHS', producer: 'layout', rowBytes: 64, align: 8 }),
  6: Object.freeze({ kind: 6, name: 'LAYOUT_TEXT_OUT', producer: 'layout', rowBytes: 0, align: 1 }),
  7: Object.freeze({ kind: 7, name: 'FONT_ADVANCES', producer: 'font', rowBytes: 4, align: 4 }),
  8: Object.freeze({ kind: 8, name: 'LAYOUT_STICKY', producer: 'layout', rowBytes: 64, align: 4 }),
  9: Object.freeze({ kind: 9, name: 'LAYOUT_PSEUDO', producer: 'layout', rowBytes: 12, align: 4 }),
  10: Object.freeze({ kind: 10, name: 'LAYOUT_CLIP_WORDS', producer: 'layout', rowBytes: 4, align: 4 }),
  11: Object.freeze({ kind: 11, name: 'LAYOUT_TREE_LINKS', producer: 'layout', rowBytes: 48, align: 4 }),
  12: Object.freeze({ kind: 12, name: 'LAYOUT_CHILDREN', producer: 'layout', rowBytes: 4, align: 4 }),
});

/** Style kernel handoff status band (ABI §11.8): `31 + SegmentError`. */
export const STYLE_HANDOFF_ERROR_BASE = 31;
export const STYLE_HANDOFF_OUTPUT_NOT_RESOLVED = 22;
/** Layout kernel handoff status band (ABI §11.7): `44 + SegmentError`. */
export const LAYOUT_HANDOFF_ERROR_BASE = 44;
export const LAYOUT_HANDOFF_SESSION_NOT_READY = 33;

/** Render kernel protocol_error string -> SegmentError code (ABI §11.9). */
export const RENDER_HANDOFF_PROTOCOL_ERRORS = Object.freeze({
  'handoff-invalid-id': SEGMENT_ERROR.INVALID_ID,
  'handoff-kind': SEGMENT_ERROR.KIND_MISMATCH,
  'handoff-len': SEGMENT_ERROR.LEN_MISMATCH,
  'handoff-misaligned': SEGMENT_ERROR.MISALIGNED,
  'handoff-stale': SEGMENT_ERROR.STALE_GENERATION,
  'handoff-capacity': SEGMENT_ERROR.TABLE_FULL_OR_OOM,
  'handoff-owner': SEGMENT_ERROR.INVALID_OWNER,
  'handoff-argument': SEGMENT_ERROR.INVALID_ARGUMENT,
  'handoff-unsupported': SEGMENT_ERROR.UNSUPPORTED,
});

export const CORE_HANDOFF_ERROR = Object.freeze({
  INVALID_OPTIONS: 'CORE_HANDOFF_INVALID_OPTIONS',
  INVALID_CORE: 'CORE_HANDOFF_INVALID_CORE',
  MISSING_EXPORT: 'CORE_HANDOFF_MISSING_EXPORT',
  ABI_PROBE_FAILED: 'CORE_HANDOFF_ABI_PROBE_FAILED',
  ABI_VERSION_UNSUPPORTED: 'CORE_HANDOFF_ABI_VERSION_UNSUPPORTED',
  CAPABILITIES_INVALID: 'CORE_HANDOFF_CAPABILITIES_INVALID',
  CAPABILITY_MISSING: 'CORE_HANDOFF_CAPABILITY_MISSING',
  HANDOFF_ABI_PROBE_FAILED: 'CORE_HANDOFF_HANDOFF_ABI_PROBE_FAILED',
  HANDOFF_ABI_MISMATCH: 'CORE_HANDOFF_HANDOFF_ABI_MISMATCH',
  MEMORY_INVALID: 'CORE_HANDOFF_MEMORY_INVALID',
  SCRATCH_REQUIRED: 'CORE_HANDOFF_SCRATCH_REQUIRED',
  SCRATCH_INVALID: 'CORE_HANDOFF_SCRATCH_INVALID',
  ARGUMENT_INVALID: 'CORE_HANDOFF_ARGUMENT_INVALID',
  DESC_INVALID: 'CORE_HANDOFF_DESC_INVALID',
  SEGMENT_ERROR: 'CORE_HANDOFF_SEGMENT_ERROR',
});

export class CoreHandoffError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'CoreHandoffError';
    this.code = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    this.details = Object.freeze(detailObject);
    if (detailObject.status !== undefined) this.status = detailObject.status;
    if (detailObject.segmentError !== undefined) this.segmentError = detailObject.segmentError;
    if (detailObject.segmentErrorName !== undefined) this.segmentErrorName = detailObject.segmentErrorName;
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

const OWN = Object.prototype.hasOwnProperty;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function errorMessage(err) {
  return err && typeof err.message === 'string' ? err.message : String(err);
}

function segmentErrorName(code) {
  return OWN.call(SEGMENT_ERROR_NAME, code) ? SEGMENT_ERROR_NAME[code] : `UNKNOWN_${code}`;
}

function requireU32(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new CoreHandoffError(
      `handoff: ${label} must be a u32 integer, got ${String(value)}`,
      CORE_HANDOFF_ERROR.ARGUMENT_INVALID,
      { argument: label },
    );
  }
  return value >>> 0;
}

/** Numeric kind or kind name -> numeric kind; returns null for unknown names. */
export function normalizeSegmentKind(kind) {
  if (typeof kind === 'number') {
    return Number.isInteger(kind) && OWN.call(SEGMENT_KIND_INFO, kind) ? kind : null;
  }
  if (typeof kind === 'string') {
    const upper = kind.toUpperCase();
    if (OWN.call(SEGMENT_KIND, upper)) return SEGMENT_KIND[upper];
    const numeric = Number(kind);
    if (Number.isInteger(numeric) && OWN.call(SEGMENT_KIND_INFO, numeric)) return numeric;
  }
  return null;
}

function decodeSegmentDescWords(words) {
  if (!words || typeof words.length !== 'number' || words.length < CORE_HANDOFF_DESC_WORDS) {
    throw new CoreHandoffError(
      `handoff: SegmentDesc needs ${CORE_HANDOFF_DESC_WORDS} u32 words, got ${words ? words.length : String(words)}`,
      CORE_HANDOFF_ERROR.DESC_INVALID,
      { reason: 'length' },
    );
  }
  const at = (i) => (words[i] === undefined ? 0 : Number(words[i])) >>> 0;
  const id = at(0);
  const kind = at(1);
  const slot = at(2);
  const ownerHandle = at(3);
  const ownerGeneration = at(4);
  const ptr = at(5);
  const len = at(6);
  const align = at(7);
  const fail = (reason, extra = {}) => {
    throw new CoreHandoffError(
      `handoff: invalid SegmentDesc (${reason})`,
      CORE_HANDOFF_ERROR.DESC_INVALID,
      { reason, id, kind, slot, ptr, len, align, ...extra },
    );
  };
  if (id === 0) fail('id');
  if (!OWN.call(SEGMENT_KIND_INFO, kind)) fail('kind', { kind });
  if (!OWN.call(SEGMENT_SLOT_NAME, slot)) fail('slot', { slot });
  if (align < 1 || align > 64 || (align & (align - 1)) !== 0) fail('align', { align });
  if (len === 0) {
    if (ptr !== 0) fail('ptr-nonzero-for-empty');
  } else {
    if (ptr === 0) fail('ptr-zero-for-nonempty');
    if (ptr % align !== 0) fail('ptr-misaligned');
  }
  return Object.freeze({
    id,
    kind,
    kindName: SEGMENT_KIND_INFO[kind].name,
    slot,
    slotName: SEGMENT_SLOT_NAME[slot],
    ownerHandle,
    ownerGeneration,
    ptr,
    len,
    align,
  });
}

/**
 * Decode a 32-byte `SegmentDesc` from eight LE u32 words (ABI §11.5). Accepts
 * a `Uint32Array`, `Int32Array` or plain number array; fail-closed on a short
 * array or a descriptor that violates the registry invariants.
 */
export function decodeSegmentDesc(words) {
  return decodeSegmentDescWords(words);
}

/** Map a style-kernel status in `31..=41` to its SegmentError; else null. */
export function styleStatusToSegmentError(status) {
  if (typeof status !== 'number' || !Number.isInteger(status)) return null;
  const code = status - STYLE_HANDOFF_ERROR_BASE;
  if (code < 0 || code > 10) return null;
  return Object.freeze({ code, name: segmentErrorName(code) });
}

/** Map a layout-kernel status in `44..=54` to its SegmentError; else null. */
export function layoutStatusToSegmentError(status) {
  if (typeof status !== 'number' || !Number.isInteger(status)) return null;
  const code = status - LAYOUT_HANDOFF_ERROR_BASE;
  if (code < 0 || code > 10) return null;
  return Object.freeze({ code, name: segmentErrorName(code) });
}

/** Map a render-kernel `handoff-*` protocol error string to its SegmentError. */
export function renderProtocolErrorToSegmentError(protocolError) {
  if (typeof protocolError !== 'string' || !OWN.call(RENDER_HANDOFF_PROTOCOL_ERRORS, protocolError)) {
    return null;
  }
  const code = RENDER_HANDOFF_PROTOCOL_ERRORS[protocolError];
  return Object.freeze({ code, name: segmentErrorName(code) });
}

function extractCoreBinding(core, source) {
  if (!isObjectLike(core)) {
    throw new CoreHandoffError(
      `handoff: ${source} must be a unified core { exports, memory } binding, a WebAssembly.Instance, or a wasm exports table`,
      CORE_HANDOFF_ERROR.INVALID_CORE,
      { source, type: typeof core },
    );
  }
  let exportsObj = null;
  let wrapperMemory;
  if (isObjectLike(core.exports)) {
    exportsObj = core.exports;
    wrapperMemory = core.memory;
  } else if (typeof core.air_core_abi_version === 'function' || typeof core.air_core_capabilities === 'function') {
    exportsObj = core;
  } else {
    throw new CoreHandoffError(
      `handoff: ${source} does not expose a unified core exports table`,
      CORE_HANDOFF_ERROR.INVALID_CORE,
      { source },
    );
  }
  return { exportsObj, wrapperMemory };
}

function isMemoryLike(value) {
  return isObjectLike(value) && isObjectLike(value.buffer)
    && typeof value.buffer.byteLength === 'number';
}

function checkHandoffCapabilities(rawMask, abiVersion = CORE_ABI_VERSION_V3) {
  if (typeof rawMask !== 'number' || !Number.isInteger(rawMask) || rawMask < 0 || rawMask > 0xffffffff) {
    throw new CoreHandoffError(
      `handoff: air_core_capabilities() returned an invalid mask: ${String(rawMask)}`,
      CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
      { reason: 'not-u32', capabilities: rawMask },
    );
  }
  const mask = rawMask >>> 0;
  if ((mask & CORE_CAP_V3.RESERVED) !== 0) {
    throw new CoreHandoffError(
      `handoff: air_core_capabilities() set reserved bit 0 (mask ${mask})`,
      CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
      { reason: 'reserved-bit-set', capabilities: mask },
    );
  }
  const knownCapabilities = abiVersion === CORE_ABI_VERSION_V5
    ? CORE_HANDOFF_KNOWN_CAPABILITIES_V5
    : abiVersion === CORE_ABI_VERSION_V4
      ? CORE_HANDOFF_KNOWN_CAPABILITIES_V4
      : CORE_HANDOFF_KNOWN_CAPABILITIES;
  const unknownBits = (mask & ~knownCapabilities) >>> 0;
  if (unknownBits !== 0) {
    throw new CoreHandoffError(
      `handoff: air_core_capabilities() set unknown bits ${unknownBits} (mask ${mask})`,
      CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
      { reason: 'unknown-bits', capabilities: mask, unknownBits },
    );
  }
  if ((mask & CORE_HANDOFF_CAPABILITY) === 0) {
    throw new CoreHandoffError(
      `handoff: core capability mask ${mask} lacks CAP_ARENA_HANDOFF (${CORE_HANDOFF_CAPABILITY})`,
      CORE_HANDOFF_ERROR.CAPABILITY_MISSING,
      { reason: 'capability-missing', capabilities: mask, requiredBit: CORE_HANDOFF_CAPABILITY },
    );
  }
  return mask;
}

function resolveScratchPointer(binding, scratch, words) {
  const spec = scratch !== undefined ? scratch : binding._descScratch;
  if (spec === undefined || spec === null) {
    throw new CoreHandoffError(
      'handoff: air_arena_segment_desc requires a 4-byte-aligned 32 B linear-memory scratch pointer '
        + '(pass descScratchPtr / descScratch to the binding or a per-call scratch)',
      CORE_HANDOFF_ERROR.SCRATCH_REQUIRED,
      { operation: 'desc' },
    );
  }
  let pointer;
  try {
    if (typeof spec === 'number') pointer = spec;
    else if (typeof spec === 'function') pointer = spec(words);
    else if (isObjectLike(spec) && typeof spec.ensure === 'function') pointer = spec.ensure(words);
    else if (isObjectLike(spec) && typeof spec.ensureCapacity === 'function') pointer = spec.ensureCapacity(words);
    else pointer = undefined;
  } catch (err) {
    throw new CoreHandoffError(
      `handoff: segment desc scratch resolver threw: ${errorMessage(err)}`,
      CORE_HANDOFF_ERROR.SCRATCH_INVALID,
      { cause: err },
    );
  }
  if (typeof pointer !== 'number' || !Number.isInteger(pointer) || pointer <= 0 || pointer > 0xffffffff) {
    throw new CoreHandoffError(
      `handoff: segment desc scratch pointer is invalid: ${String(pointer)}`,
      CORE_HANDOFF_ERROR.SCRATCH_INVALID,
      { pointer },
    );
  }
  if (pointer % 4 !== 0) {
    throw new CoreHandoffError(
      `handoff: segment desc scratch pointer ${pointer} is not 4-byte aligned`,
      CORE_HANDOFF_ERROR.SCRATCH_INVALID,
      { pointer, reason: 'misaligned' },
    );
  }
  return pointer >>> 0;
}

function checkScratchBounds(memory, pointer, bytes) {
  const length = memory.buffer.byteLength;
  if (pointer + bytes > length) {
    throw new CoreHandoffError(
      `handoff: segment desc scratch [${pointer}, ${pointer + bytes}) exceeds wasm memory (${length} bytes)`,
      CORE_HANDOFF_ERROR.SCRATCH_INVALID,
      { pointer, bytes, memoryBytes: length, reason: 'out-of-bounds' },
    );
  }
}

/**
 * Validate and bind a unified core ABI v3/v4/v5 handoff registry. Fail-closed:
 * rejects non-v3/v4/v5 cores, capability masks without `CAP_ARENA_HANDOFF`, missing
 * `air_arena_*` exports, a wrong handoff ABI version and missing/invalid
 * memory with typed `CoreHandoffError`s.
 *
 * Options:
 *   - `descScratch`: preferred; function `(words) => ptr` or
 *     `{ ensure(words) => ptr }` (for example an
 *     `air_*_input_ensure_capacity` wrapper) resolved immediately before each
 *     `air_arena_segment_desc` call so an arena repack cannot leave a stale
 *     pointer (note that calling a namespace input_ensure resets that slot's
 *     cursor);
 *   - `descScratchPtr`: fixed 4-byte-aligned 32 B scratch pointer in linear
 *     memory, valid only while the caller guarantees the shared `CoreArena`
 *     does not grow/repack between `ensure` and the desc calls;
 *   - either may be overridden per call on `desc(id, scratch)` /
 *     `bytes(id, scratch)` / `tryDesc(id, scratch)`. A numeric scratch is
 *     validated against the current memory bounds and 4-byte alignment; a
 *     resolver is called fresh on every desc call.
 */
export function createCoreHandoffBinding(core, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  if (opts.abi !== undefined && opts.abi !== null
    && opts.abi !== CORE_ABI_VERSION_V3 && opts.abi !== CORE_ABI_VERSION_V4 && opts.abi !== CORE_ABI_VERSION_V5) {
    throw new CoreHandoffError(
      `handoff: core ABI ${String(opts.abi)} cannot serve the handoff registry (expected ${CORE_HANDOFF_SUPPORTED_ABI_VERSIONS.join(', ')})`,
      CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
      { expected: CORE_ABI_VERSION_V3, supported: [...CORE_HANDOFF_SUPPORTED_ABI_VERSIONS], actual: opts.abi },
    );
  }
  const { exportsObj, wrapperMemory } = extractCoreBinding(core, 'core');
  const missing = [];
  for (const name of ['air_core_abi_version', 'air_core_capabilities']) {
    let value;
    try {
      value = exportsObj[name];
    } catch (err) {
      throw new CoreHandoffError(
        `handoff: reading core export ${name} threw: ${errorMessage(err)}`,
        CORE_HANDOFF_ERROR.INVALID_CORE,
        { exportName: name, cause: err },
      );
    }
    if (typeof value !== 'function') missing.push(name);
  }
  if (missing.length > 0) {
    throw new CoreHandoffError(
      `handoff: unified core is missing ${missing.length} core export(s): ${missing.join(', ')}`,
      CORE_HANDOFF_ERROR.MISSING_EXPORT,
      { missing },
    );
  }
  let abiVersion;
  try {
    abiVersion = exportsObj.air_core_abi_version();
  } catch (err) {
    throw new CoreHandoffError(
      `handoff: air_core_abi_version() threw: ${errorMessage(err)}`,
      CORE_HANDOFF_ERROR.ABI_PROBE_FAILED,
      { cause: err },
    );
  }
  if (abiVersion !== CORE_ABI_VERSION_V3 && abiVersion !== CORE_ABI_VERSION_V4 && abiVersion !== CORE_ABI_VERSION_V5) {
    throw new CoreHandoffError(
      `handoff: core ABI version ${String(abiVersion)} is unsupported (expected ${CORE_HANDOFF_SUPPORTED_ABI_VERSIONS.join(', ')})`,
      CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
      { expected: CORE_ABI_VERSION_V3, supported: [...CORE_HANDOFF_SUPPORTED_ABI_VERSIONS], actual: abiVersion },
    );
  }
  let rawMask;
  try {
    rawMask = exportsObj.air_core_capabilities();
  } catch (err) {
    throw new CoreHandoffError(
      `handoff: air_core_capabilities() threw: ${errorMessage(err)}`,
      CORE_HANDOFF_ERROR.ABI_PROBE_FAILED,
      { cause: err },
    );
  }
  const capabilities = checkHandoffCapabilities(rawMask, abiVersion);

  const missingArena = [];
  for (const name of CORE_HANDOFF_REQUIRED_EXPORTS) {
    let value;
    try {
      value = exportsObj[name];
    } catch (err) {
      throw new CoreHandoffError(
        `handoff: reading arena export ${name} threw: ${errorMessage(err)}`,
        CORE_HANDOFF_ERROR.MISSING_EXPORT,
        { exportName: name, cause: err },
      );
    }
    if (typeof value !== 'function') missingArena.push(name);
  }
  if (missingArena.length > 0) {
    throw new CoreHandoffError(
      `handoff: core is missing ${missingArena.length} air_arena_* export(s): ${missingArena.join(', ')}`,
      CORE_HANDOFF_ERROR.MISSING_EXPORT,
      { missing: missingArena },
    );
  }

  let handoffAbiVersion;
  try {
    handoffAbiVersion = exportsObj.air_arena_handoff_abi_version() >>> 0;
  } catch (err) {
    throw new CoreHandoffError(
      `handoff: air_arena_handoff_abi_version() threw: ${errorMessage(err)}`,
      CORE_HANDOFF_ERROR.HANDOFF_ABI_PROBE_FAILED,
      { cause: err },
    );
  }
  if (handoffAbiVersion !== CORE_HANDOFF_ABI_VERSION) {
    throw new CoreHandoffError(
      `handoff: registry ABI version ${handoffAbiVersion} is unsupported (expected ${CORE_HANDOFF_ABI_VERSION})`,
      CORE_HANDOFF_ERROR.HANDOFF_ABI_MISMATCH,
      { expected: CORE_HANDOFF_ABI_VERSION, actual: handoffAbiVersion },
    );
  }

  let memory = exportsObj.memory !== undefined ? exportsObj.memory : wrapperMemory;
  if (exportsObj.memory !== undefined && wrapperMemory !== undefined && exportsObj.memory !== wrapperMemory) {
    throw new CoreHandoffError(
      'handoff: injected wrapper memory disagrees with exports.memory',
      CORE_HANDOFF_ERROR.MEMORY_INVALID,
      { reason: 'memory-mismatch' },
    );
  }
  if (!isMemoryLike(memory)) {
    throw new CoreHandoffError(
      'handoff: unified core handoff binding requires a shared wasm memory (exports.memory)',
      CORE_HANDOFF_ERROR.MEMORY_INVALID,
      { reason: memory === undefined || memory === null ? 'missing' : 'invalid' },
    );
  }
  if (opts.descScratchPtr !== undefined && opts.descScratch !== undefined) {
    throw new CoreHandoffError(
      'handoff: pass only one of descScratchPtr or descScratch',
      CORE_HANDOFF_ERROR.INVALID_OPTIONS,
      { conflict: ['descScratchPtr', 'descScratch'] },
    );
  }

  const e = exportsObj;
  const binding = {
    _descScratch: opts.descScratch !== undefined ? opts.descScratch : opts.descScratchPtr,
    exports: e,
    memory,
    abiVersion,
    capabilities,
    handoffAbiVersion: CORE_HANDOFF_ABI_VERSION,
    segmentCount() {
      return e.air_arena_segment_count() >>> 0;
    },
    epoch() {
      return e.air_arena_segment_epoch() >>> 0;
    },
    ptr(id) {
      return e.air_arena_segment_ptr(requireU32(id, 'id')) >>> 0;
    },
    validate(id, kind, expectedLen, align) {
      const k = normalizeSegmentKind(kind);
      if (k === null) {
        throw new CoreHandoffError(
          `handoff: unknown segment kind ${String(kind)}`,
          CORE_HANDOFF_ERROR.ARGUMENT_INVALID,
          { argument: 'kind', kind },
        );
      }
      return e.air_arena_segment_validate(
        requireU32(id, 'id'),
        k,
        requireU32(expectedLen, 'expectedLen'),
        requireU32(align, 'align'),
      ) >>> 0;
    },
    release(id) {
      return e.air_arena_segment_release(requireU32(id, 'id')) >>> 0;
    },
    tryDesc(id, scratch = undefined) {
      const sid = requireU32(id, 'id');
      const pointer = resolveScratchPointer(binding, scratch, CORE_HANDOFF_DESC_WORDS);
      checkScratchBounds(memory, pointer, CORE_HANDOFF_DESC_BYTES);
      const status = e.air_arena_segment_desc(sid, pointer) >>> 0;
      if (status !== 0) {
        return Object.freeze({
          ok: false,
          status,
          code: status,
          name: segmentErrorName(status),
          segmentError: status,
          segmentErrorName: segmentErrorName(status),
        });
      }
      const live = memory.buffer;
      if (pointer + CORE_HANDOFF_DESC_BYTES > live.byteLength) {
        throw new CoreHandoffError(
          'handoff: desc scratch left wasm memory during air_arena_segment_desc',
          CORE_HANDOFF_ERROR.SCRATCH_INVALID,
          { pointer },
        );
      }
      const view = new DataView(live, pointer, CORE_HANDOFF_DESC_BYTES);
      const words = new Array(CORE_HANDOFF_DESC_WORDS);
      for (let i = 0; i < CORE_HANDOFF_DESC_WORDS; i += 1) words[i] = view.getUint32(i * 4, true);
      const desc = decodeSegmentDescWords(words);
      if (desc.id !== sid) {
        throw new CoreHandoffError(
          `handoff: air_arena_segment_desc(${sid}) returned a descriptor for id ${desc.id}`,
          CORE_HANDOFF_ERROR.DESC_INVALID,
          { reason: 'id-mismatch', requested: sid, id: desc.id },
        );
      }
      return Object.freeze({ ok: true, status: 0, code: 0, name: 'OK', desc });
    },
    desc(id, scratch = undefined) {
      const result = binding.tryDesc(id, scratch);
      if (!result.ok) {
        throw new CoreHandoffError(
          `handoff: air_arena_segment_desc failed for segment ${String(id)}: ${result.name} (${result.code})`,
          CORE_HANDOFF_ERROR.SEGMENT_ERROR,
          {
            operation: 'desc',
            status: result.status,
            segmentError: result.code,
            segmentErrorName: result.name,
          },
        );
      }
      return result.desc;
    },
    bytes(id, scratch = undefined) {
      const segment = binding.desc(id, scratch);
      if (segment.len === 0) return new Uint8Array(0);
      const live = memory.buffer;
      if (segment.ptr + segment.len > live.byteLength) {
        throw new CoreHandoffError(
          `handoff: segment ${segment.id} bytes [${segment.ptr}, ${segment.ptr + segment.len}) exceed wasm memory (${live.byteLength})`,
          CORE_HANDOFF_ERROR.DESC_INVALID,
          { reason: 'memory-bounds', id: segment.id, ptr: segment.ptr, len: segment.len },
        );
      }
      return new Uint8Array(live, segment.ptr, segment.len).slice();
    },
    readSegment(id, scratch = undefined) {
      const desc = binding.desc(id, scratch);
      if (desc.len === 0) return Object.freeze({ desc, bytes: new Uint8Array(0) });
      const live = memory.buffer;
      if (desc.ptr + desc.len > live.byteLength) {
        throw new CoreHandoffError(
          `handoff: segment ${desc.id} bytes [${desc.ptr}, ${desc.ptr + desc.len}) exceed wasm memory (${live.byteLength})`,
          CORE_HANDOFF_ERROR.DESC_INVALID,
          { reason: 'memory-bounds', id: desc.id, ptr: desc.ptr, len: desc.len },
        );
      }
      return Object.freeze({ desc, bytes: new Uint8Array(live, desc.ptr, desc.len).slice() });
    },
  };
  return Object.freeze(binding);
}

function assertHandoffAbiOption(opts) {
  if (opts.abi !== undefined && opts.abi !== null
    && opts.abi !== CORE_ABI_VERSION_V3 && opts.abi !== CORE_ABI_VERSION_V4 && opts.abi !== CORE_ABI_VERSION_V5) {
    throw new CoreHandoffError(
      `handoff: core ABI profile ${String(opts.abi)} cannot load the handoff registry (expected ${CORE_HANDOFF_SUPPORTED_ABI_VERSIONS.join(', ')})`,
      CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
      { expected: CORE_ABI_VERSION_V3, supported: [...CORE_HANDOFF_SUPPORTED_ABI_VERSIONS], actual: opts.abi },
    );
  }
}

function handoffLoadAbiOption(opts) {
  if (opts.abi === undefined || opts.abi === null) {
    return [...CORE_HANDOFF_SUPPORTED_ABI_VERSIONS];
  }
  return opts.abi;
}

/**
 * Load an ABI v3, v4 or v5 core (from `wasmBytes` / `wasmModule` through the
 * multi-ABI core-loader profile) or bind an injected exports/instance/`{ exports, memory }`
 * core, and return the validated handoff binding.
 */
export function loadCoreHandoff(options = {}) {
  if (!isObjectLike(options)) {
    throw new CoreHandoffError(
      'handoff: loadCoreHandoff options must be an object',
      CORE_HANDOFF_ERROR.INVALID_OPTIONS,
    );
  }
  let coreInput;
  if (options.core !== undefined) coreInput = options.core;
  else if (options.exports !== undefined) coreInput = { exports: options.exports, memory: options.memory };
  else if (options.wasmBytes !== undefined || options.wasmModule !== undefined) {
    assertHandoffAbiOption(options);
    coreInput = loadCoreWasm({ ...options, abi: handoffLoadAbiOption(options) });
  } else {
    throw new CoreHandoffError(
      'handoff: loadCoreHandoff requires wasmBytes, wasmModule, core, or exports',
      CORE_HANDOFF_ERROR.INVALID_OPTIONS,
    );
  }
  return createCoreHandoffBinding(coreInput, options);
}

/** Async variant of `loadCoreHandoff` (Promise bytes / `loadBytes`). */
export async function loadCoreHandoffAsync(options = {}) {
  if (!isObjectLike(options)) {
    throw new CoreHandoffError(
      'handoff: loadCoreHandoffAsync options must be an object',
      CORE_HANDOFF_ERROR.INVALID_OPTIONS,
    );
  }
  let coreInput;
  if (options.core !== undefined) {
    coreInput = await options.core;
  } else if (options.exports !== undefined) {
    coreInput = { exports: await options.exports, memory: options.memory };
  } else if (options.wasmBytes !== undefined || options.wasmModule !== undefined || options.loadBytes !== undefined) {
    assertHandoffAbiOption(options);
    coreInput = await loadCoreWasmAsync({ ...options, abi: handoffLoadAbiOption(options) });
  } else {
    throw new CoreHandoffError(
      'handoff: loadCoreHandoffAsync requires wasmBytes, wasmModule, loadBytes, core, or exports',
      CORE_HANDOFF_ERROR.INVALID_OPTIONS,
    );
  }
  return createCoreHandoffBinding(coreInput, options);
}

/** All ABI v3 handoff export names (the 16 additive v3 functions). */
export const CORE_HANDOFF_ALL_EXPORTS = Object.freeze([
  ...CORE_HANDOFF_REQUIRED_EXPORTS,
  ...CORE_HANDOFF_NAMESPACE_EXPORTS.style,
  ...CORE_HANDOFF_NAMESPACE_EXPORTS.layout,
  ...CORE_HANDOFF_NAMESPACE_EXPORTS.render,
]);

/** v3 namespace export lists re-exported for bridge surface checks. */
export const CORE_HANDOFF_V3_SURFACE = Object.freeze({
  layout: CORE_LAYOUT_EXPORTS_V3,
  style: CORE_STYLE_EXPORTS_V3,
  render: CORE_RENDER_EXPORTS_V3,
  arena: CORE_ARENA_EXPORTS,
});

export default createCoreHandoffBinding;
