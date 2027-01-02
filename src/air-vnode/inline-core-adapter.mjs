/**
 * M507 inline CSSOM core adapter: fail-closed JS bridge between the
 * air-vnode style declaration entry points and the Rust inline-parse kernel
 * exports (`air_style_inline_*` + `air_style_input_ensure`, M501,
 * `crates/audit-style-kernel/src/inline.rs`).
 *
 * The adapter consumes an injected core handle `{ exports, memory }` or a raw
 * wasm exports object (the binding is resolved lazily from a module-level
 * provider registered through `setInlineCoreAdapterProvider`).
 *
 * Contract:
 *   - `createInlineCoreAdapter(binding)` validates the full 12-export surface
 *     (11 inline functions + `air_style_input_ensure`), the memory handle and
 *     the inline ABI version (must be 1). Missing/partial/non-callable
 *     exports, invalid memory or a wrong ABI throw a typed
 *     `InlineCoreAdapterError` (fail closed; no silent fallback);
 *   - input strings are encoded to UTF-8 with a pure-JS encoder (no host
 *     `TextEncoder`), staged in the shared Style slot window via
 *     `air_style_input_ensure`; `memory.buffer` is re-read after every ensure
 *     / kernel call (views are rebuilt, never cached across calls);
 *   - inline style encoding is memoized (INLINEDECODEMEMO): the packed UTF-8
 *     windows for 1..3 string tuples are kept in a bounded exact-string-keyed
 *     FIFO cache whose bytes live only in JS heap memory (never on
 *     `wasm.memory.buffer`). Cached bytes are read-only: staging copies them
 *     into the freshly re-read wasm memory view after `air_style_input_ensure`
 *     (memory.grow safe) and never hands the cached array to wasm or callers.
 *     Lone-surrogate inputs always fail closed before any cache insert.
 *     `getInlineCoreAdapterEncodeCacheStats` / `clearInlineCoreAdapterEncodeCache`
 *     expose the bounded occupancy and reset it for diagnostics/tests;
 *   - output entry records use the stride-8 u32 layout
 *     `[nameOff, nameLen, valueOff, valueLen, prioOff, prioLen, flags, 0]`
 *     into the UTF-8 string pool; flags bit0 = important, bit1 = custom.
 *     Decoded strings are copied out into fresh JS arrays/triples
 *     `[camelName, value, priority]` before returning — no wasm views leak;
 *   - `parseCssText(cssText)` mirrors `_applyCssText` (kernel status 0 -> ok,
 *     status 1 empty input -> `[]`);
 *   - `expandNewProperty(name, value, priority)` computes ONLY the new
 *     declaration on an EMPTY kernel state (clear via
 *     `air_style_inline_parse_css_text(0, 0)`, then a single
 *     `air_style_inline_set_property`) and returns `{ invalid, entries }`
 *     where `entries` are the kernel's expanded/validated longhand triples
 *     for that declaration alone. Existing stored entries are never passed
 *     through the kernel, so their stored values stay lossless; placement
 *     and same-value comparison stay in style.mjs;
 *   - kernel failures map to typed errors: 3 -> INVALID_UTF8, 4 ->
 *     LIMIT_EXCEEDED, 11 -> OUT_OF_BOUNDS, 12 -> MISALIGNED; unexpected
 *     statuses or malformed output buffers -> KERNEL_ERROR / MALFORMED_OUTPUT.
 *
 * Pure ESM + WebAssembly only: no `node:` imports, no host globals, LF.
 */

export const INLINE_CORE_ADAPTER_NAME = 'inline-core-adapter';
export const INLINE_CORE_ADAPTER_ABI_VERSION = 1;

export const INLINE_CORE_ADAPTER_ERROR = Object.freeze({
  INVALID_OPTIONS: 'INLINE_CORE_ADAPTER_INVALID_OPTIONS',
  MISSING_EXPORTS: 'INLINE_CORE_ADAPTER_MISSING_EXPORTS',
  ABI_MISMATCH: 'INLINE_CORE_ADAPTER_ABI_MISMATCH',
  MEMORY_INVALID: 'INLINE_CORE_ADAPTER_MEMORY_INVALID',
  INVALID_INPUT: 'INLINE_CORE_ADAPTER_INVALID_INPUT',
  INVALID_UTF8: 'INLINE_CORE_ADAPTER_INVALID_UTF8',
  LIMIT_EXCEEDED: 'INLINE_CORE_ADAPTER_LIMIT_EXCEEDED',
  OUT_OF_BOUNDS: 'INLINE_CORE_ADAPTER_OUT_OF_BOUNDS',
  MISALIGNED: 'INLINE_CORE_ADAPTER_MISALIGNED',
  STAGING_FAILED: 'INLINE_CORE_ADAPTER_STAGING_FAILED',
  MALFORMED_OUTPUT: 'INLINE_CORE_ADAPTER_MALFORMED_OUTPUT',
  KERNEL_ERROR: 'INLINE_CORE_ADAPTER_KERNEL_ERROR',
  DISPOSED: 'INLINE_CORE_ADAPTER_DISPOSED',
});

export const INLINE_CORE_REQUIRED_EXPORTS = Object.freeze([
  'air_style_input_ensure',
  'air_style_inline_abi_version',
  'air_style_inline_parse_css_text',
  'air_style_inline_set_property',
  'air_style_inline_validate_longhand',
  'air_style_inline_is_dynamic',
  'air_style_inline_entry_count',
  'air_style_inline_entry_stride_u32',
  'air_style_inline_entry_ptr',
  'air_style_inline_text_pool_ptr',
  'air_style_inline_text_pool_len',
  'air_style_inline_error_code',
]);

const INLINE_STATUS_OK = 0;
const INLINE_STATUS_EMPTY = 1;
const INLINE_STATUS_INVALID = 2;
const INLINE_STATUS_BAD_UTF8 = 3;
const INLINE_STATUS_LIMIT = 4;
const INLINE_STATUS_NO_CHANGE = 5;
const STATUS_OUT_OF_BOUNDS = 11;
const STATUS_MISALIGNED = 12;
const ENTRY_STRIDE_U32 = 8;
const ENTRY_FLAG_IMPORTANT = 1;
const ENTRY_FLAG_CUSTOM = 2;
const INLINE_STYLE_PARSE_CACHE_LIMIT = 512;
const parseCachesByBinding = new WeakMap();

function parseCacheFor(bindingExports) {
  let cache = parseCachesByBinding.get(bindingExports);
  if (cache === undefined) {
    cache = new Map();
    parseCachesByBinding.set(bindingExports, cache);
  }
  return cache;
}

function cloneInlineStyleEntries(entries) {
  const len = entries.length;
  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    const item = entries[i];
    if (Array.isArray(item)) {
      const n = item.length;
      if (n === 3) {
        out[i] = [item[0], item[1], item[2]];
      } else {
        const copy = new Array(n);
        for (let k = 0; k < n; k++) copy[k] = item[k];
        out[i] = copy;
      }
    } else if (item && typeof item === 'object') {
      const copy = {};
      const keys = Object.keys(item);
      for (let k = 0; k < keys.length; k++) copy[keys[k]] = item[keys[k]];
      out[i] = copy;
    } else {
      out[i] = item;
    }
  }
  return out;
}

export class InlineCoreAdapterError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'InlineCoreAdapterError';
    this.code = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (!(key in this)) this[key] = details[key];
      }
    }
  }
}

function throwForKernelStatus(status, operation) {
  const code = status >>> 0;
  if (code === INLINE_STATUS_BAD_UTF8) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
      'inline kernel rejected non-UTF-8 input bytes',
      { operation, kernelStatus: code },
    );
  }
  if (code === INLINE_STATUS_LIMIT) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
      'inline kernel bounded limit exceeded',
      { operation, kernelStatus: code },
    );
  }
  if (code === STATUS_OUT_OF_BOUNDS) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS,
      'inline kernel rejected an out-of-bounds input span',
      { operation, kernelStatus: code },
    );
  }
  if (code === STATUS_MISALIGNED) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.MISALIGNED,
      'inline kernel rejected a misaligned input pointer',
      { operation, kernelStatus: code },
    );
  }
  throw new InlineCoreAdapterError(
    INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR,
    `inline kernel returned unexpected status ${code}`,
    { operation, kernelStatus: code },
  );
}

function malformedOutput(message, details) {
  return new InlineCoreAdapterError(
    INLINE_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
    message,
    details,
  );
}

/**
 * Shared scratch staging window: hot calls encode 1..3 UTF-8 strings straight
 * into this reusable buffer (no per-call number arrays or Uint8Array blobs),
 * then copy the packed window into the wasm Style slot in one memmove.
 *
 * INLINEDECODEMEMO: repeated inline-style tuples reuse their packed UTF-8
 * window from a bounded module-level memo keyed by the exact strings (nested
 * Maps, no concatenated keys; O(1) FIFO eviction via a ring queue + head cursor).
 * Cached `Uint8Array` bytes are plain JS-heap allocations (never views on
 * `wasm.memory.buffer`), are never mutated after creation, and are only ever
 * copied into the latest wasm memory view inside `stageEncoded`.
 */
const INLINE_SCRATCH_RETAIN_LIMIT = 65536;
const MAX_ENCODED_SPANS = 4;
let inlineEncodeScratch = new Uint8Array(512);
const encodedSpanOffsets = new Uint32Array(MAX_ENCODED_SPANS);
const encodedSpanLengths = new Uint32Array(MAX_ENCODED_SPANS);
let encodedWindow = null;
let encodedWindowBytes = 0;

const INLINE_ENCODE_CACHE_LIMIT = 256;
const INLINE_ENCODE_CACHE_BYTE_LIMIT = 2 * 1024 * 1024;
const INLINE_ENCODE_CACHE_MAX_ENTRY_BYTES = 256 * 1024;
const singleEncodeCache = new Map();
const pairEncodeCache = new Map();
const tripleEncodeCache = new Map();
const encodeCacheFifo = new Array(INLINE_ENCODE_CACHE_LIMIT);
let encodeCacheFifoHead = 0;
let encodeCacheEntries = 0;
let encodeCacheBytes = 0;
const encodeCacheCounters = { hits: 0, misses: 0, stores: 0, evictions: 0, skips: 0 };

function encodeCacheLookup(s0, s1, s2, count) {
  let entry;
  if (count === 1) {
    entry = singleEncodeCache.get(s0);
  } else if (count === 2) {
    const inner = pairEncodeCache.get(s0);
    if (inner !== undefined) entry = inner.get(s1);
  } else {
    const mid = tripleEncodeCache.get(s0);
    if (mid !== undefined) {
      const inner = mid.get(s1);
      if (inner !== undefined) entry = inner.get(s2);
    }
  }
  if (entry === undefined) {
    encodeCacheCounters.misses += 1;
    return null;
  }
  encodeCacheCounters.hits += 1;
  return entry;
}

function evictOldestEncodeEntry() {
  if (encodeCacheEntries === 0) return;
  const record = encodeCacheFifo[encodeCacheFifoHead];
  if (record === undefined) return;
  encodeCacheFifo[encodeCacheFifoHead] = undefined;
  encodeCacheFifoHead += 1;
  if (encodeCacheFifoHead === INLINE_ENCODE_CACHE_LIMIT) encodeCacheFifoHead = 0;
  if (record.count === 1) {
    singleEncodeCache.delete(record.s0);
  } else if (record.count === 2) {
    const inner = pairEncodeCache.get(record.s0);
    if (inner !== undefined) {
      inner.delete(record.s1);
      if (inner.size === 0) pairEncodeCache.delete(record.s0);
    }
  } else {
    const mid = tripleEncodeCache.get(record.s0);
    if (mid !== undefined) {
      const inner = mid.get(record.s1);
      if (inner !== undefined) {
        inner.delete(record.s2);
        if (inner.size === 0) mid.delete(record.s1);
      }
      if (mid.size === 0) tripleEncodeCache.delete(record.s0);
    }
  }
  encodeCacheEntries -= 1;
  encodeCacheBytes -= record.nbytes;
  encodeCacheCounters.evictions += 1;
}

function encodeCacheStore(s0, s1, s2, count, bytes, l0, l1, l2) {
  const nbytes = bytes.length;
  if (nbytes === 0 || nbytes > INLINE_ENCODE_CACHE_MAX_ENTRY_BYTES) {
    encodeCacheCounters.skips += 1;
    return null;
  }
  while (encodeCacheEntries > 0
    && (encodeCacheEntries >= INLINE_ENCODE_CACHE_LIMIT
      || encodeCacheBytes + nbytes > INLINE_ENCODE_CACHE_BYTE_LIMIT)) {
    evictOldestEncodeEntry();
  }
  if (encodeCacheEntries >= INLINE_ENCODE_CACHE_LIMIT
    || encodeCacheBytes + nbytes > INLINE_ENCODE_CACHE_BYTE_LIMIT) {
    encodeCacheCounters.skips += 1;
    return null;
  }
  const offset1 = (l0 + 3) & ~3;
  const offset2 = (offset1 + l1 + 3) & ~3;
  const entry = { bytes, l0, l1, l2, offset1, offset2 };
  if (count === 1) {
    singleEncodeCache.set(s0, entry);
  } else if (count === 2) {
    let inner = pairEncodeCache.get(s0);
    if (inner === undefined) {
      inner = new Map();
      pairEncodeCache.set(s0, inner);
    }
    inner.set(s1, entry);
  } else {
    let mid = tripleEncodeCache.get(s0);
    if (mid === undefined) {
      mid = new Map();
      tripleEncodeCache.set(s0, mid);
    }
    let inner = mid.get(s1);
    if (inner === undefined) {
      inner = new Map();
      mid.set(s1, inner);
    }
    inner.set(s2, entry);
  }
  encodeCacheFifo[(encodeCacheFifoHead + encodeCacheEntries) % INLINE_ENCODE_CACHE_LIMIT] = {
    count,
    s0,
    s1,
    s2,
    nbytes,
  };
  encodeCacheEntries += 1;
  encodeCacheBytes += nbytes;
  encodeCacheCounters.stores += 1;
  return entry;
}

/**
 * Diagnostics for the bounded inline encode memo (INLINEDECODEMEMO): live
 * entry/byte occupancy, FIFO limits and cumulative hit/miss/store counters.
 */
export function getInlineCoreAdapterEncodeCacheStats() {
  return {
    entries: encodeCacheEntries,
    bytes: encodeCacheBytes,
    entryLimit: INLINE_ENCODE_CACHE_LIMIT,
    byteLimit: INLINE_ENCODE_CACHE_BYTE_LIMIT,
    maxEntryBytes: INLINE_ENCODE_CACHE_MAX_ENTRY_BYTES,
    hits: encodeCacheCounters.hits,
    misses: encodeCacheCounters.misses,
    stores: encodeCacheCounters.stores,
    evictions: encodeCacheCounters.evictions,
    skips: encodeCacheCounters.skips,
  };
}

/**
 * Drop every cached encoded inline-style tuple and reset the memo counters
 * (diagnostics/test helper; cached bytes are pure JS-heap values, never wasm
 * views).
 */
export function clearInlineCoreAdapterEncodeCache() {
  singleEncodeCache.clear();
  pairEncodeCache.clear();
  tripleEncodeCache.clear();
  encodeCacheFifo.fill(undefined);
  encodeCacheFifoHead = 0;
  encodeCacheEntries = 0;
  encodeCacheBytes = 0;
  encodeCacheCounters.hits = 0;
  encodeCacheCounters.misses = 0;
  encodeCacheCounters.stores = 0;
  encodeCacheCounters.evictions = 0;
  encodeCacheCounters.skips = 0;
}

function scratchForBytes(minBytes) {
  if (minBytes <= inlineEncodeScratch.length) return inlineEncodeScratch;
  if (minBytes > INLINE_SCRATCH_RETAIN_LIMIT) return new Uint8Array(minBytes);
  let cap = inlineEncodeScratch.length;
  while (cap < minBytes) cap <<= 1;
  if (cap > INLINE_SCRATCH_RETAIN_LIMIT) cap = INLINE_SCRATCH_RETAIN_LIMIT;
  inlineEncodeScratch = new Uint8Array(cap);
  return inlineEncodeScratch;
}

/** Pure-JS strict UTF-8 encode of one string (lone surrogates fail closed as INVALID_UTF8). */
function encodeIntoScratch(buf, pos, str, operation) {
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const cp = str.charCodeAt(i);
    if (cp >= 0x80) return encodeUtf8Tail(buf, pos, str, i, operation);
    buf[pos++] = cp;
  }
  return pos;
}

function encodeUtf8Tail(buf, pos, str, start, operation) {
  const len = str.length;
  for (let i = start; i < len; i++) {
    let cp = str.charCodeAt(i);
    if (cp < 0x80) {
      buf[pos++] = cp;
      continue;
    }
    if (cp < 0x800) {
      buf[pos++] = 0xc0 | (cp >> 6);
      buf[pos++] = 0x80 | (cp & 0x3f);
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 < len) {
        const lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i++;
          buf[pos++] = 0xf0 | (cp >> 18);
          buf[pos++] = 0x80 | ((cp >> 12) & 0x3f);
          buf[pos++] = 0x80 | ((cp >> 6) & 0x3f);
          buf[pos++] = 0x80 | (cp & 0x3f);
          continue;
        }
        throw new InlineCoreAdapterError(
          INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
          'input contains an unpaired UTF-16 high surrogate',
          { operation },
        );
      }
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
        'input ends with an unpaired UTF-16 high surrogate',
        { operation },
      );
    }
    if (cp >= 0xdc00 && cp <= 0xdfff) {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
        'input contains an unpaired UTF-16 low surrogate',
        { operation },
      );
    }
    buf[pos++] = 0xe0 | (cp >> 12);
    buf[pos++] = 0x80 | ((cp >> 6) & 0x3f);
    buf[pos++] = 0x80 | (cp & 0x3f);
  }
  return pos;
}

/**
 * Pure-JS strict UTF-8 byte length of one string; lone surrogates fail closed
 * as INVALID_UTF8 with the same messages (and left-to-right order) as
 * `encodeUtf8Tail`.
 */
function utf8Length(str, operation) {
  const len = str.length;
  let i = 0;
  while (i < len && str.charCodeAt(i) < 0x80) i += 1;
  if (i === len) return len;
  let bytes = i;
  while (i < len) {
    const cp = str.charCodeAt(i);
    if (cp < 0x80) {
      bytes += 1;
      i += 1;
    } else if (cp < 0x800) {
      bytes += 2;
      i += 1;
    } else if (cp < 0xd800 || cp > 0xdfff) {
      bytes += 3;
      i += 1;
    } else if (cp <= 0xdbff) {
      if (i + 1 < len) {
        const lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          bytes += 4;
          i += 2;
          continue;
        }
        throw new InlineCoreAdapterError(
          INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
          'input contains an unpaired UTF-16 high surrogate',
          { operation },
        );
      }
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
        'input ends with an unpaired UTF-16 high surrogate',
        { operation },
      );
    } else {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
        'input contains an unpaired UTF-16 low surrogate',
        { operation },
      );
    }
  }
  return bytes;
}

/**
 * Pack 1..3 strings into a fresh exact-size bundle Uint8Array (written
 * directly at the 4-byte aligned span offsets, no scratch copy) and hand it
 * to the encode memo; oversized/empty/non-cacheable shapes fall back to the
 * shared scratch window. Repeated tuples reuse their packed UTF-8 window from
 * the bounded encode memo (read-only JS-heap bytes; staging copies them into
 * the freshly re-read wasm memory view, so wasm memory.grow never leaves
 * stale views).
 */
function encodeSpans(s0, s1, s2, count, operation) {
  const cacheable = count >= 1 && count <= 3;
  if (cacheable) {
    const cached = encodeCacheLookup(s0, s1, s2, count);
    if (cached !== null) {
      encodedWindow = cached.bytes;
      encodedWindowBytes = cached.bytes.length;
      encodedSpanOffsets[0] = 0;
      encodedSpanLengths[0] = cached.l0;
      if (count > 1) {
        encodedSpanOffsets[1] = cached.offset1;
        encodedSpanLengths[1] = cached.l1;
        if (count > 2) {
          encodedSpanOffsets[2] = cached.offset2;
          encodedSpanLengths[2] = cached.l2;
        }
      }
      return;
    }
  }
  const l0 = s0.length === 0 ? 0 : utf8Length(s0, operation);
  const l1 = count > 1 && s1.length > 0 ? utf8Length(s1, operation) : 0;
  const l2 = count > 2 && s2.length > 0 ? utf8Length(s2, operation) : 0;
  const off1 = (l0 + 3) & ~3;
  const off2 = (off1 + l1 + 3) & ~3;
  const end = count > 2 ? (off2 + l2 + 3) & ~3 : count > 1 ? (off1 + l1 + 3) & ~3 : (l0 + 3) & ~3;
  encodedSpanOffsets[0] = 0;
  encodedSpanLengths[0] = l0;
  if (count > 1) {
    encodedSpanOffsets[1] = off1;
    encodedSpanLengths[1] = l1;
  }
  if (count > 2) {
    encodedSpanOffsets[2] = off2;
    encodedSpanLengths[2] = l2;
  }
  const packable = cacheable && end > 0 && end <= INLINE_ENCODE_CACHE_MAX_ENTRY_BYTES;
  const buf = packable ? new Uint8Array(end) : scratchForBytes(end);
  let pos = l0 > 0 ? encodeIntoScratch(buf, 0, s0, operation) : 0;
  if (l1 > 0) pos = encodeIntoScratch(buf, off1, s1, operation);
  if (l2 > 0) pos = encodeIntoScratch(buf, off2, s2, operation);
  let entry = null;
  if (packable) {
    entry = encodeCacheStore(s0, s1, s2, count, buf, l0, l1, l2);
  } else if (cacheable) {
    encodeCacheCounters.skips += 1;
  }
  encodedWindow = entry !== null ? entry.bytes : buf;
  encodedWindowBytes = end;
}

function decodeAsciiRun(bytes, start, end) {
  let out = '';
  let i = start;
  const limit16 = end - 15;
  while (i < limit16) {
    out += String.fromCharCode(
      bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3],
      bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7],
      bytes[i + 8], bytes[i + 9], bytes[i + 10], bytes[i + 11],
      bytes[i + 12], bytes[i + 13], bytes[i + 14], bytes[i + 15],
    );
    i += 16;
  }
  const rem = end - i;
  if (rem > 0) {
    if (rem >= 8) {
      out += String.fromCharCode(
        bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3],
        bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7],
      );
      i += 8;
    }
    const rem2 = end - i;
    if (rem2 >= 4) {
      out += String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
      i += 4;
    }
    if (end - i >= 2) {
      out += String.fromCharCode(bytes[i], bytes[i + 1]);
      i += 2;
    }
    if (i < end) out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/** Pure-JS strict UTF-8 decoder over a byte range (invalid bytes fail closed). */
function decodeUtf8Range(bytes, start, end, operation) {
  let out = '';
  let i = start;
  while (i < end) {
    let b0 = bytes[i];
    if (b0 < 0x80) {
      const runStart = i;
      do {
        i++;
      } while (i < end && bytes[i] < 0x80);
      out += decodeAsciiRun(bytes, runStart, i);
      if (i >= end) break;
      b0 = bytes[i];
    }
    i++;
    let cp;
    let need;
    let min;
    if ((b0 & 0xe0) === 0xc0) {
      cp = b0 & 0x1f;
      need = 1;
      min = 0x80;
    } else if ((b0 & 0xf0) === 0xe0) {
      cp = b0 & 0x0f;
      need = 2;
      min = 0x800;
    } else if ((b0 & 0xf8) === 0xf0) {
      cp = b0 & 0x07;
      need = 3;
      min = 0x10000;
    } else {
      throw malformedOutput('inline kernel string pool contains invalid UTF-8 lead byte', { operation });
    }
    if (i + need > end) {
      throw malformedOutput('inline kernel string pool contains a truncated UTF-8 sequence', { operation });
    }
    for (let k = 0; k < need; k++) {
      const b = bytes[i++];
      if ((b & 0xc0) !== 0x80) {
        throw malformedOutput('inline kernel string pool contains an invalid UTF-8 continuation byte', { operation });
      }
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw malformedOutput('inline kernel string pool contains an invalid UTF-8 code point', { operation });
    }
    if (cp <= 0xffff) {
      out += String.fromCharCode(cp);
    } else {
      const v = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    }
  }
  return out;
}

function createAdapterInstance(exports, memory) {
  let disposed = false;

  const assertLive = () => {
    if (disposed) {
      throw new InlineCoreAdapterError(INLINE_CORE_ADAPTER_ERROR.DISPOSED, 'inline core adapter disposed');
    }
  };

  const bufferOf = () => {
    let buf;
    try {
      buf = memory.buffer;
    } catch (err) {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
        'inline core memory buffer access threw',
        { cause: err },
      );
    }
    if (!buf || typeof buf.byteLength !== 'number') {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
        'inline core memory buffer is invalid',
      );
    }
    return buf;
  };

  const spanPtrs = new Uint32Array(MAX_ENCODED_SPANS);
  const spanLens = new Uint32Array(MAX_ENCODED_SPANS);
  let stageMemView = null;

  /**
   * Publish the packed scratch window (1..3 spans, each 4-byte aligned) into
   * the shared Style slot via `air_style_input_ensure`; empty strings report
   * `{ ptr: 0, len: 0 }` in `spanPtrs`/`spanLens`. Re-reads `memory.buffer`
   * after ensure (memory.grow detaches older views).
   */
  const stageEncoded = (count, operation) => {
    const total = encodedWindowBytes;
    if (total === 0) {
      for (let i = 0; i < count; i++) {
        spanPtrs[i] = 0;
        spanLens[i] = 0;
      }
      return;
    }
    const base = exports.air_style_input_ensure(total) >>> 0;
    if (base === 0) {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.STAGING_FAILED,
        `air_style_input_ensure returned 0 (${total} bytes)`,
        { operation, bytes: total },
      );
    }
    const buf = bufferOf();
    if (base + total > buf.byteLength) {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.STAGING_FAILED,
        'staged input span exceeds wasm memory',
        { operation, base, bytes: total },
      );
    }
    let dst = stageMemView;
    if (dst === null || dst.buffer !== buf) {
      dst = stageMemView = new Uint8Array(buf);
    }
    const src = encodedWindow;
    if (src.length === total) {
      dst.set(src, base);
    } else {
      for (let i = 0, j = base; i < total; i++, j++) dst[j] = src[i];
    }
    let p0 = 0, n0 = 0, p1 = 0, n1 = 0, p2 = 0, n2 = 0;
    if (count > 0) {
      n0 = encodedSpanLengths[0];
      if (n0 !== 0) p0 = base + encodedSpanOffsets[0];
    }
    if (count > 1) {
      n1 = encodedSpanLengths[1];
      if (n1 !== 0) p1 = base + encodedSpanOffsets[1];
    }
    if (count > 2) {
      n2 = encodedSpanLengths[2];
      if (n2 !== 0) p2 = base + encodedSpanOffsets[2];
    }
    spanPtrs[0] = p0; spanLens[0] = n0;
    spanPtrs[1] = p1; spanLens[1] = n1;
    spanPtrs[2] = p2; spanLens[2] = n2;
  };

  /** Decode the kernel entry records + string pool into fresh JS triples. */
  const readEntries = (operation) => {
    const count = exports.air_style_inline_entry_count() >>> 0;
    const stride = exports.air_style_inline_entry_stride_u32() >>> 0;
    if (count === 0) {
      if (stride !== 0 && stride !== ENTRY_STRIDE_U32) {
        throw malformedOutput(`unexpected entry stride ${stride} with zero entries`, { operation });
      }
      const ptr0 = exports.air_style_inline_entry_ptr() >>> 0;
      const poolPtr0 = exports.air_style_inline_text_pool_ptr() >>> 0;
      const poolLen0 = exports.air_style_inline_text_pool_len() >>> 0;
      if (ptr0 !== 0 || poolPtr0 !== 0 || poolLen0 !== 0) {
        throw malformedOutput('zero-entry inline output reported non-empty buffers', {
          operation,
          entryPtr: ptr0,
          poolPtr: poolPtr0,
          poolLen: poolLen0,
        });
      }
      return [];
    }
    if (stride !== ENTRY_STRIDE_U32) {
      throw malformedOutput(`unexpected inline entry stride ${stride}`, { operation });
    }
    const ptr = exports.air_style_inline_entry_ptr() >>> 0;
    if (ptr === 0 || ptr % 4 !== 0) {
      throw malformedOutput('inline entry pointer is null or misaligned', { operation, entryPtr: ptr });
    }
    const poolPtr = exports.air_style_inline_text_pool_ptr() >>> 0;
    const poolLen = exports.air_style_inline_text_pool_len() >>> 0;
    if (poolLen === 0 || poolPtr === 0) {
      throw malformedOutput('inline output entries reported an empty string pool', {
        operation,
        poolPtr,
        poolLen,
      });
    }
    const buf = bufferOf();
    const recordBytes = count * stride * 4;
    if (ptr + recordBytes > buf.byteLength) {
      throw malformedOutput('inline entry records exceed wasm memory', {
        operation,
        entryPtr: ptr,
        recordBytes,
      });
    }
    if (poolPtr + poolLen > buf.byteLength) {
      throw malformedOutput('inline string pool exceeds wasm memory', {
        operation,
        poolPtr,
        poolLen,
      });
    }
    const view = new DataView(buf, ptr, recordBytes);
    const pool = new Uint8Array(buf, poolPtr, poolLen);
    const out = new Array(count);
    const recordStride = stride * 4;
    for (let i = 0, base = 0; i < count; i++, base += recordStride) {
      const nameOff = view.getUint32(base, true);
      const nameLen = view.getUint32(base + 4, true);
      const valueOff = view.getUint32(base + 8, true);
      const valueLen = view.getUint32(base + 12, true);
      const prioOff = view.getUint32(base + 16, true);
      const prioLen = view.getUint32(base + 20, true);
      const flags = view.getUint32(base + 24, true);
      const reserved = view.getUint32(base + 28, true);
      if (reserved !== 0) {
        throw malformedOutput('inline entry reserved word is non-zero', { operation, entryIndex: i });
      }
      if ((flags & ~(ENTRY_FLAG_IMPORTANT | ENTRY_FLAG_CUSTOM)) !== 0) {
        throw malformedOutput('inline entry flags contain unknown bits', { operation, entryIndex: i, flags });
      }
      if (nameLen === 0 || valueLen === 0) {
        throw malformedOutput('inline entry has an empty name or value', { operation, entryIndex: i });
      }
      if (nameOff + nameLen > poolLen || valueOff + valueLen > poolLen || prioOff + prioLen > poolLen) {
        throw malformedOutput('inline entry span exceeds the string pool', { operation, entryIndex: i });
      }
      const name = decodeUtf8Range(pool, nameOff, nameOff + nameLen, operation);
      const value = decodeUtf8Range(pool, valueOff, valueOff + valueLen, operation);
      const priority = prioLen ? decodeUtf8Range(pool, prioOff, prioOff + prioLen, operation) : '';
      const expectedPriority = (flags & ENTRY_FLAG_IMPORTANT) ? 'important' : '';
      if (priority !== expectedPriority) {
        throw malformedOutput('inline entry priority disagrees with its flags', { operation, entryIndex: i });
      }
      const isCustom = (flags & ENTRY_FLAG_CUSTOM) !== 0;
      if (isCustom !== name.startsWith('--')) {
        throw malformedOutput('inline entry custom flag disagrees with its name', { operation, entryIndex: i });
      }
      out[i] = [name, value, priority];
    }
    return out;
  };

  /**
   * Resolve an `inline-parse-ext` export at call time. Bindings built from the
   * plain 12-export `inline-parse` profile still construct normally; calling
   * `serializeEntries` on such a binding throws typed MISSING_EXPORTS (never a
   * JS fallback).
   */
  const extExport = (name, operation) => {
    const fn = exports[name];
    if (typeof fn !== 'function') {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        `serializeEntries requires the inline-parse-ext export ${name} which this binding does not provide`,
        { operation, exportName: name, missing: [name] },
      );
    }
    return fn;
  };

  /** Decode the `air_style_inline_serialize_*` UTF-8 result buffer into a fresh string. */
  const readSerializeResult = (operation) => {
    const ptr = exports.air_style_inline_serialize_result_ptr() >>> 0;
    const len = exports.air_style_inline_serialize_result_len() >>> 0;
    if (len === 0) {
      if (ptr !== 0) {
        throw malformedOutput('serialize result pointer is non-null with an empty result', {
          operation,
          resultPtr: ptr,
        });
      }
      return '';
    }
    if (ptr === 0) {
      throw malformedOutput('serialize result pointer is null with a non-empty result', {
        operation,
        resultLen: len,
      });
    }
    const buf = bufferOf();
    if (ptr + len > buf.byteLength) {
      throw malformedOutput('serialize result bytes exceed wasm memory', {
        operation,
        resultPtr: ptr,
        resultLen: len,
      });
    }
    return decodeUtf8Range(new Uint8Array(buf, ptr, len), 0, len, operation);
  };

  /** Clear the thread-local kernel entry list (`parse_css_text(0, 0)` -> status 1). */
  const clearKernelEntries = (operation) => {
    const clearStatus = exports.air_style_inline_parse_css_text(0, 0) >>> 0;
    if (clearStatus !== INLINE_STATUS_EMPTY) throwForKernelStatus(clearStatus, operation);
    if ((exports.air_style_inline_entry_count() >>> 0) !== 0) {
      throw malformedOutput('inline kernel state was not cleared', { operation });
    }
  };

  /** Stage one `(name, value, priority)` triple into the kernel via `set_property`. */
  const applyTriple = (name, value, priority, operation) => {
    encodeSpans(name, value, priority, 3, operation);
    stageEncoded(3, operation);
    const status = exports.air_style_inline_set_property(
      spanPtrs[0], spanLens[0],
      spanPtrs[1], spanLens[1],
      spanPtrs[2], spanLens[2],
    ) >>> 0;
    if (status === INLINE_STATUS_OK || status === INLINE_STATUS_INVALID || status === INLINE_STATUS_NO_CHANGE) {
      return status;
    }
    throwForKernelStatus(status, operation);
    return status;
  };

  const adapter = {
    name: INLINE_CORE_ADAPTER_NAME,
    abiVersion: INLINE_CORE_ADAPTER_ABI_VERSION,
    exports,
    memory,

    /**
     * Parse `cssText` through `air_style_inline_parse_css_text` and return the
     * applied entries as `[camelName, value, priority]` triples. Status 1
     * (empty input) yields `[]`; kernel failures throw typed errors.
     */
    parseCssText(cssText) {
      assertLive();
      const text = String(cssText == null ? '' : cssText);
      const cache = parseCacheFor(exports);
      const cached = cache.get(text);
      if (cached !== undefined) return cloneInlineStyleEntries(cached);
      encodeSpans(text, '', '', 1, 'parse_css_text');
      stageEncoded(1, 'parse_css_text');
      const status = exports.air_style_inline_parse_css_text(spanPtrs[0], spanLens[0]) >>> 0;
      if (status === INLINE_STATUS_OK) {
        const entries = readEntries('parse_css_text');
        if (cache.size >= INLINE_STYLE_PARSE_CACHE_LIMIT) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(text, entries);
        return cloneInlineStyleEntries(entries);
      }
      if (status === INLINE_STATUS_EMPTY) return [];
      throwForKernelStatus(status, 'parse_css_text');
    },

    /**
     * Compute ONLY the new declaration `(name, value, priority)` through the
     * kernel on an EMPTY state: clear the thread-local entry list via
     * `air_style_inline_parse_css_text(0, 0)` (expects status 1 empty and a
     * zero entry count), stage the three UTF-8 strings, then a single
     * `air_style_inline_set_property`. Existing stored entries are never
     * re-seeded, so stored values stay lossless (no radius re-normalization,
     * no re-validation of previously stored dynamic pass-through values).
     *
     * Returns `{ invalid: true, entries: [] }` when the kernel rejects the
     * declaration (status 2 invalid, or status 5 no-change on an empty seed
     * / empty expansion); `{ invalid: false, entries }` with the decoded
     * kernel triples otherwise. Typed `InlineCoreAdapterError` for
     * ABI/staging/UTF-8/limit/OOB/misaligned/malformed-output failures.
     */
    expandNewProperty(name, value, priority) {
      assertLive();
      if (typeof name !== 'string') {
        throw new InlineCoreAdapterError(
          INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT,
          'expandNewProperty name must be a string',
        );
      }
      encodeSpans(
        name,
        String(value == null ? '' : value),
        String(priority == null ? '' : priority),
        3,
        'set_property',
      );
      stageEncoded(3, 'set_property');
      const clearStatus = exports.air_style_inline_parse_css_text(0, 0) >>> 0;
      if (clearStatus !== INLINE_STATUS_EMPTY) throwForKernelStatus(clearStatus, 'set_property');
      if ((exports.air_style_inline_entry_count() >>> 0) !== 0) {
        throw malformedOutput('inline kernel state was not cleared before set_property', {
          operation: 'set_property',
        });
      }
      const status = exports.air_style_inline_set_property(
        spanPtrs[0], spanLens[0],
        spanPtrs[1], spanLens[1],
        spanPtrs[2], spanLens[2],
      ) >>> 0;
      if (status === INLINE_STATUS_INVALID || status === INLINE_STATUS_NO_CHANGE) {
        return { invalid: true, entries: [] };
      }
      if (status !== INLINE_STATUS_OK) throwForKernelStatus(status, 'set_property');
      const entries = readEntries('set_property');
      if (entries.length === 0) return { invalid: true, entries: [] };
      return { invalid: false, entries };
    },

    /** Mirror `isValidLonghandValue` via `air_style_inline_validate_longhand`. */
    validateLonghand(name, value) {
      assertLive();
      encodeSpans(
        String(name == null ? '' : name),
        String(value == null ? '' : value),
        '',
        2,
        'validate_longhand',
      );
      stageEncoded(2, 'validate_longhand');
      const result = exports.air_style_inline_validate_longhand(
        spanPtrs[0], spanLens[0],
        spanPtrs[1], spanLens[1],
      ) >>> 0;
      if (result === 1) return true;
      if (result === 0) return false;
      throwForKernelStatus(result, 'validate_longhand');
    },

    /** Mirror `isDynamicDeclarationValue` via `air_style_inline_is_dynamic`. */
    isDynamic(value) {
      assertLive();
      encodeSpans(String(value == null ? '' : value), '', '', 1, 'is_dynamic');
      stageEncoded(1, 'is_dynamic');
      const result = exports.air_style_inline_is_dynamic(spanPtrs[0], spanLens[0]) >>> 0;
      if (result === 1) return true;
      if (result === 0) return false;
      throwForKernelStatus(result, 'is_dynamic');
    },

    /**
     * Serialize inline entries through `air_style_inline_serialize_entries`
     * (the kernel `inline::serialize_entries` / JS `cssText` oracle,
     * including the 9-longhand `background` shorthand synthesis) and return
     * the canonical CSS text string.
     *
     * `serializeEntries()` serializes the current kernel entry state. With an
     * `entries` array of `[name, value, priority]` triples the kernel entry
     * list is first cleared via `air_style_inline_parse_css_text(0, 0)` and
     * each triple applied through `air_style_inline_set_property` (kernel
     * shorthand expansion and longhand validation; invalid declarations are
     * dropped, status 5 no-change ignored), leaving only the caller's entries
     * in the thread-local state before serializing. The clear + staging makes
     * repeated calls independent (zero cross-call contamination).
     *
     * Typed `InlineCoreAdapterError`: MISSING_EXPORTS when the binding lacks
     * the `inline-parse-ext` exports; LIMIT_EXCEEDED on kernel status 4;
     * INVALID_UTF8 on status 3; OUT_OF_BOUNDS / MISALIGNED on 11 / 12;
     * KERNEL_ERROR on any other serialize status; MALFORMED_OUTPUT on
     * inconsistent result buffers.
     */
    serializeEntries(entries) {
      assertLive();
      // Resolve the inline-parse-ext exports at call time (plain inline-parse
      // bindings still construct; the missing export fails closed here).
      const serializeFn = extExport('air_style_inline_serialize_entries', 'serialize_entries');
      extExport('air_style_inline_serialize_result_ptr', 'serialize_entries');
      extExport('air_style_inline_serialize_result_len', 'serialize_entries');
      if (entries !== undefined) {
        if (!Array.isArray(entries)) {
          throw new InlineCoreAdapterError(
            INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT,
            'serializeEntries entries must be an array of [name, value, priority] triples',
          );
        }
        clearKernelEntries('serialize_entries');
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (!Array.isArray(entry)) {
            throw new InlineCoreAdapterError(
              INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT,
              'serializeEntries entries must be an array of [name, value, priority] triples',
            );
          }
          const name = entry[0];
          if (typeof name !== 'string') {
            throw new InlineCoreAdapterError(
              INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT,
              'serializeEntries entry name must be a string',
            );
          }
          const rawValue = entry[1];
          const rawPriority = entry[2];
          const value = rawValue === undefined || rawValue === null ? '' : String(rawValue);
          const priority = rawPriority === undefined || rawPriority === null ? '' : String(rawPriority);
          applyTriple(name, value, priority, 'serialize_entries');
        }
      }
      const status = serializeFn() >>> 0;
      if (status !== INLINE_STATUS_OK) {
        throwForKernelStatus(status, 'serialize_entries');
      }
      return readSerializeResult('serialize_entries');
    },

    dispose() {
      disposed = true;
    },

    get isDisposed() {
      return disposed;
    },
  };
  return adapter;
}

/**
 * Validate an injected `{ exports, memory }` core handle or raw wasm exports
 * object and return an inline core adapter. Throws typed
 * `InlineCoreAdapterError` on any invalid/partial/mismatched binding (fail
 * closed).
 */
export function createInlineCoreAdapter(binding) {
  if (!binding || typeof binding !== 'object') {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      'inline core binding must be an object',
    );
  }
  let exports;
  if (binding.exports !== undefined) {
    if (!binding.exports || typeof binding.exports !== 'object') {
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        'inline core binding.exports must be an object',
      );
    }
    exports = binding.exports;
  } else {
    exports = binding;
  }
  const missing = [];
  for (const name of INLINE_CORE_REQUIRED_EXPORTS) {
    if (typeof exports[name] !== 'function') missing.push(name);
  }
  if (missing.length > 0) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      `inline core is missing required exports: ${missing.join(', ')}`,
      { missing, exportName: missing[0] },
    );
  }

  let coreMemory;
  let exportMemory;
  try {
    coreMemory = binding.exports !== undefined ? binding.memory : undefined;
    exportMemory = exports.memory;
  } catch (err) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      `inline core memory property access threw: ${err && err.message ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (coreMemory && exportMemory && coreMemory !== exportMemory) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      'inline core memory handle and exports.memory disagree',
    );
  }
  const memory = coreMemory || exportMemory;
  let memoryBuffer;
  try {
    memoryBuffer = memory && typeof memory === 'object' ? memory.buffer : undefined;
  } catch (err) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      `inline core memory.buffer access threw: ${err && err.message ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!memory || typeof memory !== 'object' || !memoryBuffer || typeof memoryBuffer.byteLength !== 'number') {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      'inline core memory is missing or invalid',
    );
  }

  let abi;
  try {
    abi = exports.air_style_inline_abi_version() >>> 0;
  } catch (err) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
      `air_style_inline_abi_version threw: ${err && err.message ? err.message : String(err)}`,
      { exportName: 'air_style_inline_abi_version', cause: err },
    );
  }
  if (abi !== INLINE_CORE_ADAPTER_ABI_VERSION) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
      `unsupported inline parse ABI version ${abi} (expected ${INLINE_CORE_ADAPTER_ABI_VERSION})`,
      { expected: INLINE_CORE_ADAPTER_ABI_VERSION, actual: abi },
    );
  }
  return createAdapterInstance(exports, memory);
}

// ---- module-level provider (cached per binding object) ----
let moduleProvider = null;
const adapterCache = new WeakMap();

function isAdapterInstance(value) {
  return !!value && typeof value === 'object'
    && value.name === INLINE_CORE_ADAPTER_NAME
    && typeof value.parseCssText === 'function'
    && typeof value.expandNewProperty === 'function'
    && typeof value.validateLonghand === 'function';
}

/**
 * Register the module-level inline core provider: a `{ exports, memory }`
 * binding, a raw exports object, an adapter instance, a zero-arg function
 * returning one of those (or `null`), or `null` to clear. Adapters are cached
 * per binding object (one adapter per core handle).
 */
export function setInlineCoreAdapterProvider(provider) {
  if (provider === null || provider === undefined) {
    moduleProvider = null;
    return null;
  }
  if (typeof provider !== 'function' && (typeof provider !== 'object' || provider === null)) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      'inline core adapter provider must be a binding object, adapter instance, function or null',
    );
  }
  moduleProvider = provider;
  return provider;
}

export function getInlineCoreAdapterProvider() {
  return moduleProvider;
}

/**
 * Resolve the active inline core adapter from the module-level provider.
 * Returns `null` when no provider is bound (unbound pure-JS usage); throws a
 * typed `InlineCoreAdapterError` when the bound provider/binding is invalid
 * (fail closed — never silently routes back to the JS parser).
 */
export function resolveInlineCoreAdapter() {
  const provider = moduleProvider;
  if (provider === null || provider === undefined) return null;
  let source = provider;
  if (typeof provider === 'function') {
    try {
      source = provider();
    } catch (err) {
      if (err instanceof InlineCoreAdapterError) throw err;
      throw new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        `inline core adapter provider threw: ${err && err.message ? err.message : String(err)}`,
        { reason: 'provider-throw', cause: err },
      );
    }
    if (source === null || source === undefined) return null;
  }
  if (!source || typeof source !== 'object') {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      'inline core adapter provider returned an invalid binding',
    );
  }
  if (isAdapterInstance(source)) return source;
  const cached = adapterCache.get(source);
  if (cached) {
    if (cached.error) throw cached.error;
    return cached.adapter;
  }
  let adapter = null;
  let error = null;
  try {
    adapter = createInlineCoreAdapter(source);
  } catch (err) {
    error = err instanceof InlineCoreAdapterError
      ? err
      : new InlineCoreAdapterError(
        INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        `inline core adapter binding rejected: ${err && err.message ? err.message : String(err)}`,
        { cause: err, reason: 'binding-rejected' },
      );
  }
  adapterCache.set(source, { adapter, error });
  if (error) throw error;
  return adapter;
}
