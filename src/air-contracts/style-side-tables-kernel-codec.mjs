/**
 * Pure side-table decoders, export-surface probes and session-table readers
 * extracted verbatim from the style kernel bridge adapter (M318) so
 * src/air-style/kernel-resolver.mjs no longer pulls the wasm adapter into the
 * production bundle. Pure ESM: DataView/Uint8Array decoding only, zero host
 * built-ins, zero wasm runtime, session or bridge code, LF endings.
 */

import { SIDE_TABLE_KIND } from './style-side-tables-core.mjs';
import { UST1_FLAG_CANONICAL_SORTED_ROWS, decodeUst1FrozenShared } from './ust1-codec.mjs';

const STYLE_KERNEL_SIDE_TABLE_COUNT = SIDE_TABLE_KIND.length;

const STYLE_KERNEL_SST1_VERSION = 2;

const STYLE_KERNEL_SST1_STRING_POOLS = Object.freeze(['resources', 'fontFamilies', 'keyframes', 'properties']);

const STYLE_KERNEL_SST1_STRING_POOL_COUNT = STYLE_KERNEL_SST1_STRING_POOLS.length;

const STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL = 'gridLineNames';

const STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES = STYLE_KERNEL_SST1_STRING_POOL_COUNT + 1;

const STYLE_KERNEL_UST1_MAGIC = 'UST1';

const STYLE_KERNEL_UST1_VERSION = 1;

const STYLE_KERNEL_SCT1_MAGIC = 'SCT1';

const STYLE_KERNEL_SCT1_VERSION = 1;

const STYLE_KERNEL_SCT1_HEADER_BYTES = 24;

const STYLE_KERNEL_SCT1_ROW_BYTES = 16;

const STYLE_KERNEL_SCT1_FLAGS_KNOWN = 0;

const STYLE_KERNEL_CONTENT_KIND = Object.freeze({
  ABSENT: 0,
  STRING: 1,
  NONE: 2,
  NORMAL: 3,
  UNSUPPORTED: 4,
});

const STYLE_KERNEL_CONTENT_KIND_NAMES = Object.freeze({
  1: 'string',
  2: 'none',
  3: 'normal',
  4: 'unsupported',
});

const STYLE_KERNEL_CONTENT_UNSUPPORTED_CODE_NAMES = Object.freeze({
  1: 'attr',
  2: 'counter',
  3: 'counters',
  4: 'url',
  5: 'open-quote',
  6: 'close-quote',
  7: 'no-open-quote',
  8: 'no-close-quote',
});

const STYLE_KERNEL_CONTENT_EXPORTS = Object.freeze([
  'air_style_content_count',
  'air_style_content_ptr',
  'air_style_content_len',
]);

const STYLE_KERNEL_ERROR = Object.freeze({
  INVALID_OPTIONS: 'STYLE_KERNEL_INVALID_OPTIONS',
  INVALID_WASM_SOURCE: 'STYLE_KERNEL_INVALID_WASM_SOURCE',
  WASM_UNAVAILABLE: 'STYLE_KERNEL_WASM_UNAVAILABLE',
  WASM_COMPILE_FAILED: 'STYLE_KERNEL_WASM_COMPILE_FAILED',
  WASM_INSTANTIATE_FAILED: 'STYLE_KERNEL_WASM_INSTANTIATE_FAILED',
  ASYNC_LOAD_REQUIRED: 'STYLE_KERNEL_ASYNC_LOAD_REQUIRED',
  MISSING_EXPORT: 'STYLE_KERNEL_MISSING_EXPORT',
  ABI_VERSION_MISMATCH: 'STYLE_KERNEL_ABI_VERSION_MISMATCH',
  INVALID_BYTES: 'STYLE_KERNEL_INVALID_BYTES',
  INVALID_TREE: 'STYLE_KERNEL_INVALID_TREE',
  APR1_REJECTED: 'STYLE_KERNEL_APR1_REJECTED',
  TREE_REJECTED: 'STYLE_KERNEL_TREE_REJECTED',
  BAD_HANDLE: 'STYLE_KERNEL_BAD_HANDLE',
  OUT_OF_BOUNDS: 'STYLE_KERNEL_OUT_OF_BOUNDS',
  RULES_NOT_SET: 'STYLE_KERNEL_RULES_NOT_SET',
  TREE_NOT_SET: 'STYLE_KERNEL_TREE_NOT_SET',
  RESOLVE_FAILED: 'STYLE_KERNEL_RESOLVE_FAILED',
  NODE_NON_REPRESENTABLE: 'STYLE_KERNEL_NODE_NON_REPRESENTABLE',
  NODE_UNSUPPORTED: 'STYLE_KERNEL_NODE_UNSUPPORTED',
  NODE_ERROR: 'STYLE_KERNEL_NODE_ERROR',
  NOT_RESOLVED: 'STYLE_KERNEL_NOT_RESOLVED',
  DISPOSED: 'STYLE_KERNEL_DISPOSED',
  SST1_INVALID: 'STYLE_KERNEL_SST1_INVALID',
  UST1_INVALID: 'STYLE_KERNEL_UST1_INVALID',
  SCT1_INVALID: 'STYLE_KERNEL_SCT1_INVALID',
  SCX1_INVALID: 'STYLE_KERNEL_SCX1_INVALID',
  SCR1_INVALID: 'STYLE_KERNEL_SCR1_INVALID',
  SIDE_ENCODE_FAILED: 'STYLE_KERNEL_SIDE_ENCODE_FAILED',
  ABI_VIOLATION: 'STYLE_KERNEL_ABI_VIOLATION',
  INJECTION_CONFLICT: 'STYLE_KERNEL_INJECTION_CONFLICT',
  MEMORY_INVALID: 'STYLE_KERNEL_MEMORY_INVALID',
  MEMORY_CONFLICT: 'STYLE_KERNEL_MEMORY_CONFLICT',
  HANDOFF_UNAVAILABLE: 'STYLE_KERNEL_HANDOFF_UNAVAILABLE',
  HANDOFF_REJECTED: 'STYLE_KERNEL_HANDOFF_REJECTED',
});

class StyleKernelError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'StyleKernelError';
    this.code = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    const status = detailObject.status === undefined ? null : detailObject.status;
    this.status = status;
    this.details = Object.freeze(detailObject);
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isArrayBuffer(value) {
  return typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer;
}

function errorMessage(err) {
  return err && err.message ? String(err.message) : String(err);
}

function normalizeInputBytes(value, label) {
  let bytes;
  if (value instanceof Uint8Array) {
    bytes = value;
  } else if (isArrayBuffer(value)) {
    bytes = new Uint8Array(value);
  } else if (typeof ArrayBuffer !== 'undefined' && typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else {
    throw new StyleKernelError(
      `${label} must be a Uint8Array, ArrayBuffer, or ArrayBufferView`,
      STYLE_KERNEL_ERROR.INVALID_BYTES,
      { label },
    );
  }
  if (bytes.byteLength > 0xffffffff) {
    throw new StyleKernelError(
      `${label} exceeds the 32-bit wasm ABI length limit`,
      STYLE_KERNEL_ERROR.INVALID_BYTES,
      { label, byteLength: bytes.byteLength },
    );
  }
  return bytes;
}

function abiViolation(message, details = {}) {
  return new StyleKernelError(`style kernel ABI violation: ${message}`, STYLE_KERNEL_ERROR.ABI_VIOLATION, details);
}

function sstError(message, details = {}) {
  return new StyleKernelError(`style kernel SST1 side tables invalid: ${message}`, STYLE_KERNEL_ERROR.SST1_INVALID, details);
}

const SIDE_CODEC_MEMO_CONTENT_LIMIT = 64;

const sideCodecMemoByContent = new Map();

const sideCodecMemoFifo = [];

const SIDE_CODEC_FREEZE_DONE = new WeakSet();

function freezeSideCodecTemplate(value) {
  if (value === null || typeof value !== 'object') return value;
  if (SIDE_CODEC_FREEZE_DONE.has(value)) return value;
  const seen = new Set();
  freezeSideCodecWalk(value, seen);
  for (const node of seen) SIDE_CODEC_FREEZE_DONE.add(node);
  return value;
}

function freezeSideCodecWalk(value, seen) {
  if (SIDE_CODEC_FREEZE_DONE.has(value) || seen.has(value)) return;
  seen.add(value);
  Object.freeze(value);
  if (Array.isArray(value)) {
    const length = value.length;
    for (let i = 0; i < length; i += 1) {
      const child = value[i];
      if (child !== null && typeof child === 'object') freezeSideCodecWalk(child, seen);
    }
  } else {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const child = value[keys[i]];
      if (child !== null && typeof child === 'object') freezeSideCodecWalk(child, seen);
    }
  }
}

function sideCodecHashBytes(bytes) {
  let hash = 0x811c9dc5;
  const length = bytes.byteLength;
  const wholeEnd = length - (length & 3);
  let i = 0;
  if ((bytes.byteOffset & 3) === 0) {
    const wordCount = length >>> 2;
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, wordCount);
    const bulkEnd = wordCount - 7;
    let w = 0;
    for (; w < bulkEnd; w += 8) {
      hash = Math.imul(hash ^ words[w], 0x01000193);
      hash = Math.imul(hash ^ words[w + 1], 0x01000193);
      hash = Math.imul(hash ^ words[w + 2], 0x01000193);
      hash = Math.imul(hash ^ words[w + 3], 0x01000193);
      hash = Math.imul(hash ^ words[w + 4], 0x01000193);
      hash = Math.imul(hash ^ words[w + 5], 0x01000193);
      hash = Math.imul(hash ^ words[w + 6], 0x01000193);
      hash = Math.imul(hash ^ words[w + 7], 0x01000193);
    }
    hash >>>= 0;
    for (; w < wordCount; w += 1) hash = Math.imul(hash ^ words[w], 0x01000193) >>> 0;
    i = wholeEnd;
  } else {
    const view = new DataView(bytes.buffer, bytes.byteOffset, length);
    const bulkEnd = wholeEnd - 28;
    for (; i < bulkEnd; i += 32) {
      hash = Math.imul(hash ^ view.getUint32(i, true), 0x01000193);
      hash = Math.imul(hash ^ view.getUint32(i + 4, true), 0x01000193);
      hash = Math.imul(hash ^ view.getUint32(i + 8, true), 0x01000193);
      hash = Math.imul(hash ^ view.getUint32(i + 12, true), 0x01000193);
      hash = Math.imul(hash ^ view.getUint32(i + 16, true), 0x01000193);
      hash = Math.imul(hash ^ view.getUint32(i + 20, true), 0x01000193);
      hash = Math.imul(hash ^ view.getUint32(i + 24, true), 0x01000193);
      hash = Math.imul(hash ^ view.getUint32(i + 28, true), 0x01000193);
    }
    hash >>>= 0;
    for (; i < wholeEnd; i += 4) hash = Math.imul(hash ^ view.getUint32(i, true), 0x01000193) >>> 0;
  }
  if (i < length) {
    let word = bytes[i];
    if (i + 1 < length) word |= bytes[i + 1] << 8;
    if (i + 2 < length) word |= bytes[i + 2] << 16;
    hash = Math.imul(hash ^ (word >>> 0), 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function sideCodecBytesEqual(a, b) {
  const length = a.byteLength;
  if (length !== b.byteLength) return false;
  if (a === b) return true;
  let i = 0;
  if ((a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0) {
    const wordCount = length >>> 2;
    const wordsA = new Uint32Array(a.buffer, a.byteOffset, wordCount);
    const wordsB = new Uint32Array(b.buffer, b.byteOffset, wordCount);
    const bulkEnd = wordCount - 7;
    let w = 0;
    for (; w < bulkEnd; w += 8) {
      if (
        wordsA[w] !== wordsB[w]
        || wordsA[w + 1] !== wordsB[w + 1]
        || wordsA[w + 2] !== wordsB[w + 2]
        || wordsA[w + 3] !== wordsB[w + 3]
        || wordsA[w + 4] !== wordsB[w + 4]
        || wordsA[w + 5] !== wordsB[w + 5]
        || wordsA[w + 6] !== wordsB[w + 6]
        || wordsA[w + 7] !== wordsB[w + 7]
      ) {
        return false;
      }
    }
    for (; w < wordCount; w += 1) {
      if (wordsA[w] !== wordsB[w]) return false;
    }
    i = wordCount << 2;
  } else {
    const viewA = new DataView(a.buffer, a.byteOffset, length);
    const viewB = new DataView(b.buffer, b.byteOffset, length);
    const wholeEnd = length - (length & 3);
    const bulkEnd = wholeEnd - 28;
    for (; i < bulkEnd; i += 32) {
      if (
        viewA.getUint32(i, true) !== viewB.getUint32(i, true)
        || viewA.getUint32(i + 4, true) !== viewB.getUint32(i + 4, true)
        || viewA.getUint32(i + 8, true) !== viewB.getUint32(i + 8, true)
        || viewA.getUint32(i + 12, true) !== viewB.getUint32(i + 12, true)
        || viewA.getUint32(i + 16, true) !== viewB.getUint32(i + 16, true)
        || viewA.getUint32(i + 20, true) !== viewB.getUint32(i + 20, true)
        || viewA.getUint32(i + 24, true) !== viewB.getUint32(i + 24, true)
        || viewA.getUint32(i + 28, true) !== viewB.getUint32(i + 28, true)
      ) {
        return false;
      }
    }
    for (; i < wholeEnd; i += 4) {
      if (viewA.getUint32(i, true) !== viewB.getUint32(i, true)) return false;
    }
  }
  for (; i < length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function memoizeSideCodec(kind, input, variant, compute, clone) {
  const byteLength = input.byteLength;
  const hash = sideCodecHashBytes(input);
  const contentKey = (hash ^ Math.imul(byteLength >>> 0, 0x9e3779b1)) >>> 0;
  const bucket = sideCodecMemoByContent.get(contentKey);
  if (bucket !== undefined) {
    for (let i = 0; i < bucket.length; i += 1) {
      const cached = bucket[i];
      if (
        cached.kind === kind
        && cached.variant === variant
        && cached.hash === hash
        && cached.byteLength === byteLength
        && sideCodecBytesEqual(cached.bytes, input)
      ) {
        return clone(cached.value);
      }
    }
  }
  const value = compute();
  freezeSideCodecTemplate(value);
  const newEntry = { contentKey, kind, variant, hash, byteLength, bytes: input.slice(), value };
  if (bucket !== undefined) {
    bucket.push(newEntry);
  } else {
    sideCodecMemoByContent.set(contentKey, [newEntry]);
  }
  sideCodecMemoFifo.push(newEntry);
  while (sideCodecMemoFifo.length > SIDE_CODEC_MEMO_CONTENT_LIMIT) {
    const oldest = sideCodecMemoFifo.shift();
    const oldestList = sideCodecMemoByContent.get(oldest.contentKey);
    if (oldestList === undefined) continue;
    const index = oldestList.indexOf(oldest);
    if (index === -1) continue;
    oldestList.splice(index, 1);
    if (oldestList.length === 0) sideCodecMemoByContent.delete(oldest.contentKey);
  }
  return clone(value);
}

function cloneSideCodecValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const length = value.length;
    const out = new Array(length);
    for (let i = 0; i < length; i += 1) {
      const item = value[i];
      out[i] = item !== null && typeof item === 'object' ? cloneSideCodecValue(item) : item;
    }
    return out;
  }
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0, count = keys.length; i < count; i += 1) {
    const item = value[keys[i]];
    out[keys[i]] = item !== null && typeof item === 'object' ? cloneSideCodecValue(item) : item;
  }
  return out;
}

function cloneStyleExtrasResult(template) {
  return {
    version: template.version,
    flags: template.flags,
    nodeCount: template.nodeCount,
    stringCount: template.stringCount,
    poolBytes: template.poolBytes,
    rowsOffset: template.rowsOffset,
    strings: template.strings,
    rows: template.rows,
  };
}

function cloneStyleCustomPropsResult(template) {
  const byRow = new Map();
  for (const [rowIndex, rowMap] of template.byRow) {
    byRow.set(rowIndex, new Map(rowMap));
  }
  return {
    version: template.version,
    entryCount: template.entryCount,
    stringCount: template.stringCount,
    poolBytes: template.poolBytes,
    poolOffset: template.poolOffset,
    strings: template.strings,
    entries: template.entries,
    byRow,
  };
}

const SST1_STRING_CHUNK_SIZE = 1024;

const SST1_STRING_CHUNK_BUFFER = new Uint16Array(SST1_STRING_CHUNK_SIZE);

class SstReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
  }

  get remaining() {
    return this.bytes.length - this.offset;
  }

  ensure(n) {
    if (n < 0 || this.offset + n > this.bytes.length) {
      throw sstError(`truncated at offset ${this.offset} (need ${n}, have ${this.remaining})`, {
        offset: this.offset,
        need: n,
        remaining: this.remaining,
      });
    }
  }

  ascii(n) {
    this.ensure(n);
    let text = '';
    for (let i = 0; i < n; i += 1) text += String.fromCharCode(this.bytes[this.offset + i]);
    this.offset += n;
    return text;
  }

  u8() {
    this.ensure(1);
    const value = this.bytes[this.offset];
    this.offset += 1;
    return value;
  }

  bool() {
    const value = this.u8();
    if (value !== 0 && value !== 1) {
      throw sstError(`invalid boolean byte ${value} at offset ${this.offset - 1}`, { offset: this.offset - 1, value });
    }
    return value === 1;
  }

  u32() {
    this.ensure(4);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  f64() {
    this.ensure(8);
    const value = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return value;
  }

  color() {
    return [this.f64(), this.f64(), this.f64(), this.f64()];
  }

  string() {
    const count = this.u32();
    this.ensure(count * 2);
    const view = this.view;
    const start = this.offset;
    let out = '';
    let pos = start;
    const end = start + count * 2;
    const buf = SST1_STRING_CHUNK_BUFFER;
    while (pos < end) {
      const n = Math.min(SST1_STRING_CHUNK_SIZE, (end - pos) >>> 1);
      for (let k = 0; k < n; k += 1) {
        buf[k] = view.getUint16(pos + k * 2, true);
      }
      out += String.fromCharCode.apply(null, n === SST1_STRING_CHUNK_SIZE ? buf : buf.subarray(0, n));
      pos += n * 2;
    }
    this.offset = end;
    return out;
  }

  length() {
    const value = this.f64();
    const unit = this.u32();
    const hasPxTerm = this.bool();
    const out = { value, unit };
    if (hasPxTerm) out.pxTerm = this.f64();
    return out;
  }

  axis() {
    const kind = this.u32();
    const keyword = this.u32();
    const unit = this.u32();
    const value = this.f64();
    const hasPxTerm = this.bool();
    const out = { kind, keyword, unit, value };
    if (hasPxTerm) out.pxTerm = this.f64();
    return out;
  }

  count(minBytes = 4) {
    const start = this.offset;
    const n = this.u32();
    const minimum = minBytes > 0 ? minBytes : 1;
    if (n > Math.floor(this.remaining / minimum)) {
      throw sstError(`count ${n} exceeds remaining ${this.remaining} bytes at offset ${start}`, {
        offset: start,
        count: n,
        remaining: this.remaining,
      });
    }
    return n;
  }
}

/**
 * Legacy SST1 v2 side-table decoder (migration path; `audit-core` dist and
 * historical dumps). Mirrors `crates/audit-style-kernel/src/side_tables.rs`
 * (M236 gridTracks rows + optional fifth `gridLineNames` pool).
 *
 * Fail-closed: bad magic, any version other than
 * `STYLE_KERNEL_SST1_VERSION` (including legacy v1 dumps), wrong table/pool
 * counts, invalid booleans, truncation and trailing bytes throw
 * `STYLE_KERNEL_SST1_INVALID`.
 */
function decodeSst1SideTables(bytes) {
  const input = normalizeInputBytes(bytes, 'sideBytes');
  return memoizeSideCodec('sst1', input, '', () => decodeSst1SideTablesUncached(input), cloneSideCodecValue);
}

function decodeSst1SideTablesUncached(input) {
  const r = new SstReader(input);
  const magic = r.ascii(4);
  if (magic !== 'SST1') throw sstError(`bad magic ${JSON.stringify(magic)}`, { offset: 0 });
  const version = r.u32();
  if (version !== STYLE_KERNEL_SST1_VERSION) {
    throw sstError(
      `unsupported SST1 version ${version} (expected ${STYLE_KERNEL_SST1_VERSION})`,
      {
        offset: 4,
        versionMismatch: true,
        expectedVersion: STYLE_KERNEL_SST1_VERSION,
        actualVersion: version,
      },
    );
  }
  const tableCount = r.u32();
  if (tableCount !== STYLE_KERNEL_SIDE_TABLE_COUNT) {
    throw sstError(`unexpected table count ${tableCount} (expected ${STYLE_KERNEL_SIDE_TABLE_COUNT})`, { offset: 8 });
  }
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const kind = r.u32();
    const angle = { value: r.f64(), unit: r.u32() };
    const center = { x: r.length(), y: r.length() };
    const end = { x: r.length(), y: r.length() };
    const shape = r.u32();
    const sizeKind = r.u32();
    const sizeX = r.length();
    const sizeY = r.length();
    const stops = [];
    for (let j = 0, sn = r.count(4); j < sn; j += 1) {
      stops.push({ offset: r.length(), color: r.color() });
    }
    tables.gradients.push({ kind, angle, center, end, shape, sizeKind, sizeX, sizeY, stops });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const target = r.u32();
    const boxLayers = r.u32();
    const textLayers = r.u32();
    const layers = [];
    for (let j = 0, ln = r.count(4); j < ln; j += 1) {
      layers.push({
        offsetX: r.f64(),
        offsetY: r.f64(),
        blur: r.f64(),
        spread: r.f64(),
        color: r.color(),
        inset: r.bool(),
      });
    }
    tables.shadows.push({ target, boxLayers, textLayers, layers });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const matrix = [r.f64(), r.f64(), r.f64(), r.f64(), r.f64(), r.f64()];
    const originX = r.length();
    const originY = r.length();
    const originZ = r.length();
    const translatePercentX = r.f64();
    const translatePercentY = r.f64();
    const translatePercentCrossX = r.f64();
    const translatePercentCrossY = r.f64();
    const perspective = r.length();
    tables.transforms.push({
      matrix,
      originX,
      originY,
      originZ,
      translatePercentX,
      translatePercentY,
      translatePercentCrossX,
      translatePercentCrossY,
      perspective,
    });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const kind = r.u32();
    const fillRule = r.u32();
    const points = [];
    for (let j = 0, pn = r.count(4); j < pn; j += 1) {
      points.push({ x: r.length(), y: r.length() });
    }
    const insetTop = r.length();
    const insetRight = r.length();
    const insetBottom = r.length();
    const insetLeft = r.length();
    const roundHorizontal = [];
    for (let j = 0, hn = r.count(4); j < hn; j += 1) roundHorizontal.push(r.length());
    const roundVertical = [];
    for (let j = 0, vn = r.count(4); j < vn; j += 1) roundVertical.push(r.length());
    const radius = r.axis();
    const radiusX = r.axis();
    const radiusY = r.axis();
    const positionX = r.axis();
    const positionY = r.axis();
    const refBoxX = r.f64();
    const refBoxY = r.f64();
    const refBoxW = r.f64();
    const refBoxH = r.f64();
    tables.clipShapes.push({
      kind,
      fillRule,
      points,
      insetTop,
      insetRight,
      insetBottom,
      insetLeft,
      roundHorizontal,
      roundVertical,
      radius,
      radiusX,
      radiusY,
      positionX,
      positionY,
      refBoxX,
      refBoxY,
      refBoxW,
      refBoxH,
    });
  }

  for (const kindName of ['filters', 'backdropFilters']) {
    const rows = [];
    for (let i = 0, n = r.count(4); i < n; i += 1) {
      const steps = [];
      for (let j = 0, sn = r.count(4); j < sn; j += 1) {
        steps.push({
          kind: r.u32(),
          value: r.f64(),
          resourceId: r.u32(),
          shadowRef: r.u32(),
          offsetX: r.f64(),
          offsetY: r.f64(),
          blur: r.f64(),
          color: r.color(),
        });
      }
      rows.push({ steps });
    }
    tables[kindName] = rows;
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const layers = [];
    for (let j = 0, ln = r.count(4); j < ln; j += 1) {
      layers.push({
        kind: r.u32(),
        color: r.color(),
        gradientRef: r.u32(),
        imageRef: r.u32(),
        sizeKind: r.u32(),
        sizeX: r.length(),
        sizeY: r.length(),
        positionX: r.axis(),
        positionY: r.axis(),
        repeatX: r.u32(),
        repeatY: r.u32(),
        clip: r.u32(),
        origin: r.u32(),
        attachment: r.u32(),
      });
    }
    tables.backgroundLayers.push({ layers });
  }

  const readTrackNode = (depth) => {
    if (depth > 64) throw sstError('grid track nesting exceeds depth 64', { offset: r.offset, depth });
    const kind = r.u32();
    const unit = r.u32();
    const value = r.f64();
    const pxTerm = r.bool() ? r.f64() : 0;
    const countKind = r.u32();
    const count = r.u32();
    const min = r.bool() ? readTrackNode(depth + 1) : null;
    const max = r.bool() ? readTrackNode(depth + 1) : null;
    const fitValue = r.bool() ? readTrackNode(depth + 1) : null;
    const tracks = [];
    for (let i = 0, n = r.count(10); i < n; i += 1) tracks.push(readTrackNode(depth + 1));
    const nameIds = [];
    for (let i = 0, n = r.count(4); i < n; i += 1) nameIds.push(r.u32());
    return { kind, unit, value, pxTerm, countKind, count, min, max, fitValue, tracks, nameIds };
  };
  const readTrackList = () => {
    const out = [];
    for (let i = 0, n = r.count(12); i < n; i += 1) out.push(readTrackNode(0));
    return out;
  };
  const readGridLine = () => ({ kind: r.u32(), value: r.u32(), name: r.u32() });
  for (let i = 0, n = r.count(12); i < n; i += 1) {
    const axis = r.u32();
    const tracks = readTrackList();
    const columnTracks = readTrackList();
    const rowTracks = readTrackList();
    const autoFlow = r.u32();
    const columnStart = readGridLine();
    const columnEnd = readGridLine();
    const rowStart = readGridLine();
    const rowEnd = readGridLine();
    const flags = r.u32();
    const autoColumns = readTrackList();
    const autoRows = readTrackList();
    tables.gridTracks.push({
      axis,
      tracks,
      columnTracks,
      rowTracks,
      autoFlow,
      columnStart,
      columnEnd,
      rowStart,
      rowEnd,
      flags,
      autoColumns,
      autoRows,
    });
  }
  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const entries = [];
    for (let j = 0, en = r.count(4); j < en; j += 1) {
      const entry = {
        entryKind: r.u32(),
        keyframesRef: r.u32(),
        propertyId: r.u32(),
        duration: r.f64(),
        delay: r.f64(),
        easingKind: r.u32(),
        easingKeyword: r.u32(),
        bezierX1: r.f64(),
        bezierY1: r.f64(),
        bezierX2: r.f64(),
        bezierY2: r.f64(),
        stepsCount: r.u32(),
        stepsPosition: r.u32(),
        iterationKind: r.u32(),
        iterationCount: r.f64(),
        direction: r.u32(),
        fillMode: r.u32(),
        playState: r.u32(),
        easingStops: [],
      };
      for (let k = 0, sn = r.count(8); k < sn; k += 1) entry.easingStops.push(r.f64());
      entries.push(entry);
    }
    tables.animations.push({ entries });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const row = {
      hasTextStroke: r.bool(),
      textStrokeWidth: r.f64(),
      textStrokeColor: r.color(),
      hasTextFillColor: r.bool(),
      textFillColor: r.color(),
      fontVariantNumericMask: r.u32(),
      fontFamilyId: r.u32(),
      fontStyle: r.u32(),
      whiteSpace: r.u32(),
      wordBreak: r.u32(),
      overflowWrap: r.u32(),
    };
    const flexBasisKind = r.u32();
    if (flexBasisKind !== 0) {
      row.flexBasisKind = flexBasisKind;
      row.flexBasisValue = r.f64();
      row.flexBasisPxTerm = r.f64();
    }
    tables.textExtras.push(row);
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    tables.tableStyles.push({
      tableLayout: r.u32(),
      borderCollapse: r.u32(),
      borderSpacingX: r.length(),
      borderSpacingY: r.length(),
      borderSpacingCount: r.u32(),
      captionSide: r.u32(),
      emptyCells: r.u32(),
    });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    tables.images.push({
      resourceId: r.u32(),
      intrinsicWidth: r.f64(),
      intrinsicHeight: r.f64(),
      objectFit: r.u32(),
      objectPositionX: r.axis(),
      objectPositionY: r.axis(),
    });
  }

  const poolCountOffset = r.offset;
  const poolCount = r.u32();
  if (poolCount !== STYLE_KERNEL_SST1_STRING_POOL_COUNT
    && poolCount !== STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES) {
    throw sstError(
      `unexpected string pool count ${poolCount} (expected ${STYLE_KERNEL_SST1_STRING_POOL_COUNT} or ${STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES})`,
      {
        offset: poolCountOffset,
        poolCount,
        expected: STYLE_KERNEL_SST1_STRING_POOL_COUNT,
        expectedWithGridLineNames: STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES,
      },
    );
  }
  for (const poolName of STYLE_KERNEL_SST1_STRING_POOLS) {
    const pool = [];
    for (let i = 0, n = r.count(4); i < n; i += 1) pool.push(r.string());
    tables[poolName] = pool;
  }
  if (poolCount === STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES) {
    const pool = [];
    for (let i = 0, n = r.count(4); i < n; i += 1) pool.push(r.string());
    tables[STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL] = pool;
  }

  if (r.offset !== input.length) {
    throw sstError(`trailing bytes: ${input.length - r.offset}`, { offset: r.offset, trailing: input.length - r.offset });
  }
  return tables;
}

function ustError(message, details = {}) {
  return new StyleKernelError(`style kernel UST1 side tables invalid: ${message}`, STYLE_KERNEL_ERROR.UST1_INVALID, details);
}

function cloneUstLength(len) {
  const out = { value: len.value, unit: len.unit };
  if (len.pxTerm !== undefined) out.pxTerm = len.pxTerm;
  return out;
}

function cloneUstAxis(axis) {
  const out = { kind: axis.kind, keyword: axis.keyword, unit: axis.unit, value: axis.value };
  if (axis.pxTerm !== undefined) out.pxTerm = axis.pxTerm;
  return out;
}

function mapUst1SideTables(decoded) {
  const header = decoded.header;
  const tables = decoded.tables;
  const strings = decoded.strings;
  if ((header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS) !== 0) {
    throw ustError('canonical UST1 streams cannot be mapped to insertion-order StyleRecord row ids', {
      flags: header.flags,
    });
  }
  const categoryIds = {
    resources: new Set(),
    fontFamilies: new Set(),
    keyframes: new Set(),
    properties: new Set(),
    gridLineNames: new Set(),
  };
  // The UST1 stream carries one deduplicated pool, so a StringId may be
  // referenced by several categories (e.g. a keyframe name that also names a
  // transition property or a font family, or a grid line name shared with a
  // custom property). Every StringId must still be claimed by at least one
  // category.
  const referenced = new Set();
  const claim = (category, id, context) => {
    if (id === 0) return;
    if (!Number.isInteger(id) || id < 0 || id > strings.length) {
      throw ustError(`string reference ${id} out of range (limit ${strings.length}) at ${context}`, {
        context,
        stringId: id,
        limit: strings.length,
      });
    }
    categoryIds[category].add(id);
    referenced.add(id);
  };
  for (const row of tables.images) claim('resources', row.resourceId, 'images.resourceId');
  for (const kind of ['filters', 'backdropFilters']) {
    for (const row of tables[kind]) {
      for (const step of row.steps) claim('resources', step.resourceId, `${kind}.steps.resourceId`);
    }
  }
  for (const row of tables.textExtras) claim('fontFamilies', row.fontFamilyId, 'textExtras.fontFamilyId');
  for (const row of tables.animations) {
    for (const entry of row.entries) {
      claim('keyframes', entry.keyframesRef, 'animations.keyframesRef');
      claim('properties', entry.propertyId, 'animations.propertyId');
    }
  }
  const claimTrackNames = (node, context) => {
    for (const id of node.nameIds) claim('gridLineNames', id, `${context}.nameIds`);
    for (const field of ['min', 'max', 'fitValue']) {
      const child = node[field];
      if (child !== null && child !== undefined) claimTrackNames(child, `${context}.${field}`);
    }
    for (const child of node.tracks) claimTrackNames(child, `${context}.tracks`);
  };
  for (const row of tables.gridTracks) {
    for (const lineKey of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
      const line = row[lineKey];
      if (line) claim('gridLineNames', line.name, `gridTracks.${lineKey}.name`);
    }
    for (const [listKey, list] of [
      ['tracks', row.tracks],
      ['columnTracks', row.columnTracks],
      ['rowTracks', row.rowTracks],
      ['autoColumns', row.autoColumns],
      ['autoRows', row.autoRows],
    ]) {
      if (!Array.isArray(list)) continue;
      for (const node of list) claimTrackNames(node, `gridTracks.${listKey}`);
    }
  }
  for (let id = 1; id <= strings.length; id += 1) {
    if (!referenced.has(id)) {
      throw ustError(`string id ${id} is not referenced by any string category`, {
        stringId: id,
        value: strings[id - 1],
      });
    }
  }
  const buildCategory = (category) => {
    const ids = Array.from(categoryIds[category]).sort((a, b) => a - b);
    const pool = ids.map((id) => strings[id - 1]);
    const map = new Map(ids.map((id, index) => [id, index + 1]));
    return { pool, map };
  };
  const pools = {
    resources: buildCategory('resources'),
    fontFamilies: buildCategory('fontFamilies'),
    keyframes: buildCategory('keyframes'),
    properties: buildCategory('properties'),
    gridLineNames: buildCategory('gridLineNames'),
  };
  const remap = (category, id, context) => {
    if (id === 0) return 0;
    const mapped = pools[category].map.get(id);
    if (mapped === undefined) {
      throw ustError(`string reference ${id} is not in category ${category} at ${context}`, {
        context,
        stringId: id,
        category,
      });
    }
    return mapped;
  };

  const out = {};
  out.gradients = tables.gradients.map((row) => ({
    kind: row.kind,
    angle: cloneUstLength(row.angle),
    center: { x: cloneUstLength(row.center.x), y: cloneUstLength(row.center.y) },
    end: { x: cloneUstLength(row.end.x), y: cloneUstLength(row.end.y) },
    shape: row.shape,
    sizeKind: row.sizeKind,
    sizeX: cloneUstLength(row.sizeX),
    sizeY: cloneUstLength(row.sizeY),
    stops: row.stops.map((stop) => ({
      offset: cloneUstLength(stop.offset),
      color: stop.color.slice(),
    })),
  }));
  out.shadows = tables.shadows.map((row) => ({
    target: row.target,
    boxLayers: row.boxLayers === undefined ? 0 : row.boxLayers,
    textLayers: row.textLayers === undefined ? 0 : row.textLayers,
    layers: row.layers.map((layer) => ({
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
      blur: layer.blur,
      spread: layer.spread,
      color: layer.color.slice(),
      inset: layer.inset,
    })),
  }));
  out.transforms = tables.transforms.map((row) => ({
    matrix: row.matrix.slice(),
    originX: cloneUstLength(row.originX),
    originY: cloneUstLength(row.originY),
    originZ: cloneUstLength(row.originZ),
    translatePercentX: row.translatePercentX,
    translatePercentY: row.translatePercentY,
    translatePercentCrossX: row.translatePercentCrossX === undefined ? 0 : row.translatePercentCrossX,
    translatePercentCrossY: row.translatePercentCrossY === undefined ? 0 : row.translatePercentCrossY,
    perspective: cloneUstLength(row.perspective),
  }));
  out.clipShapes = tables.clipShapes.map((row) => ({
    kind: row.kind,
    fillRule: row.fillRule,
    points: row.points.map((point) => ({ x: cloneUstLength(point.x), y: cloneUstLength(point.y) })),
    insetTop: cloneUstLength(row.insetTop),
    insetRight: cloneUstLength(row.insetRight),
    insetBottom: cloneUstLength(row.insetBottom),
    insetLeft: cloneUstLength(row.insetLeft),
    roundHorizontal: row.roundHorizontal.map(cloneUstLength),
    roundVertical: row.roundVertical.map(cloneUstLength),
    radius: cloneUstAxis(row.radius),
    radiusX: cloneUstAxis(row.radiusX),
    radiusY: cloneUstAxis(row.radiusY),
    positionX: cloneUstAxis(row.positionX),
    positionY: cloneUstAxis(row.positionY),
    refBoxX: row.refBoxX,
    refBoxY: row.refBoxY,
    refBoxW: row.refBoxW,
    refBoxH: row.refBoxH,
  }));
  for (const kind of ['filters', 'backdropFilters']) {
    out[kind] = tables[kind].map((row) => ({
      steps: row.steps.map((step) => ({
        kind: step.kind,
        value: step.value,
        resourceId: remap('resources', step.resourceId, `${kind}.steps.resourceId`),
        shadowRef: step.shadowRef,
        offsetX: step.offsetX,
        offsetY: step.offsetY,
        blur: step.blur,
        color: step.color.slice(),
      })),
    }));
  }
  out.backgroundLayers = tables.backgroundLayers.map((row) => ({
    layers: row.layers.map((layer) => ({
      kind: layer.kind,
      color: layer.color.slice(),
      gradientRef: layer.gradientRef,
      imageRef: layer.imageRef,
      sizeKind: layer.sizeKind,
      sizeX: cloneUstLength(layer.sizeX),
      sizeY: cloneUstLength(layer.sizeY),
      positionX: cloneUstAxis(layer.positionX),
      positionY: cloneUstAxis(layer.positionY),
      repeatX: layer.repeatX,
      repeatY: layer.repeatY,
      clip: layer.clip,
      origin: layer.origin,
      attachment: layer.attachment,
    })),
  }));
  const remapTrack = (node) => {
    const mapped = { ...node };
    mapped.min = node.min === null || node.min === undefined ? null : remapTrack(node.min);
    mapped.max = node.max === null || node.max === undefined ? null : remapTrack(node.max);
    mapped.fitValue = node.fitValue === null || node.fitValue === undefined ? null : remapTrack(node.fitValue);
    mapped.tracks = node.tracks.map(remapTrack);
    mapped.nameIds = node.nameIds.map((id) => remap('gridLineNames', id, 'gridTracks.track.nameIds'));
    return mapped;
  };
  const remapLine = (line, context) => ({
    ...line,
    name: remap('gridLineNames', line.name, context),
  });
  out.gridTracks = tables.gridTracks.map((row) => {
    const raw = {
      axis: row.axis,
      tracks: row.tracks.map(remapTrack),
      columnTracks: (row.columnTracks === undefined ? [] : row.columnTracks).map(remapTrack),
      rowTracks: (row.rowTracks === undefined ? [] : row.rowTracks).map(remapTrack),
    };
    if (row.autoFlow !== undefined && row.autoFlow !== 0) raw.autoFlow = row.autoFlow;
    for (const lineKey of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
      const line = row[lineKey];
      if (line && (line.kind !== 0 || line.value !== 0 || line.name !== 0)) {
        raw[lineKey] = remapLine(line, `gridTracks.${lineKey}.name`);
      }
    }
    if (row.flags !== undefined && row.flags !== 0) raw.flags = row.flags;
    if (Array.isArray(row.autoColumns) && row.autoColumns.length !== 0) {
      raw.autoColumns = row.autoColumns.map(remapTrack);
    }
    if (Array.isArray(row.autoRows) && row.autoRows.length !== 0) {
      raw.autoRows = row.autoRows.map(remapTrack);
    }
    return raw;
  });
  out.animations = tables.animations.map((row) => ({
    entries: row.entries.map((entry) => ({
      entryKind: entry.entryKind,
      keyframesRef: remap('keyframes', entry.keyframesRef, 'animations.keyframesRef'),
      propertyId: remap('properties', entry.propertyId, 'animations.propertyId'),
      duration: entry.duration,
      delay: entry.delay,
      easingKind: entry.easingKind,
      easingKeyword: entry.easingKeyword,
      bezierX1: entry.bezierX1,
      bezierY1: entry.bezierY1,
      bezierX2: entry.bezierX2,
      bezierY2: entry.bezierY2,
      stepsCount: entry.stepsCount,
      stepsPosition: entry.stepsPosition,
      iterationKind: entry.iterationKind,
      iterationCount: entry.iterationCount,
      direction: entry.direction,
      fillMode: entry.fillMode,
      playState: entry.playState,
      easingStops: entry.easingStops.slice(),
    })),
  }));
  out.textExtras = tables.textExtras.map((row) => {
    if (row.fontChainId !== undefined && row.fontChainId !== 0) {
      throw ustError(`textExtras fontChainId ${row.fontChainId} is not representable in raw JS rows`, {
        fontChainId: row.fontChainId,
      });
    }
    const flexBasisKind = row.flexBasisKind === undefined ? 0 : row.flexBasisKind;
    const flexBasisValue = row.flexBasisValue === undefined ? 0 : row.flexBasisValue;
    const flexBasisPxTerm = row.flexBasisPxTerm === undefined ? 0 : row.flexBasisPxTerm;
    if (flexBasisKind === 0 && (flexBasisValue !== 0 || flexBasisPxTerm !== 0)) {
      throw ustError('textExtras flexBasisValue/flexBasisPxTerm set with flexBasisKind 0', {
        flexBasisValue,
        flexBasisPxTerm,
      });
    }
    const mapped = {
      hasTextStroke: row.hasTextStroke,
      textStrokeWidth: row.textStrokeWidth,
      textStrokeColor: row.textStrokeColor.slice(),
      hasTextFillColor: row.hasTextFillColor,
      textFillColor: row.textFillColor.slice(),
      fontVariantNumericMask: row.fontVariantNumericMask,
      fontFamilyId: remap('fontFamilies', row.fontFamilyId, 'textExtras.fontFamilyId'),
      fontStyle: row.fontStyle,
      whiteSpace: row.whiteSpace,
      wordBreak: row.wordBreak,
      overflowWrap: row.overflowWrap,
    };
    if (flexBasisKind !== 0) {
      mapped.flexBasisKind = flexBasisKind;
      mapped.flexBasisValue = flexBasisValue;
      mapped.flexBasisPxTerm = flexBasisPxTerm;
    }
    if (Array.isArray(row.borderColors) && row.borderColors.length === 4) {
      mapped.borderColors = row.borderColors.map((c) => c.slice());
    }
    return mapped;
  });
  out.tableStyles = tables.tableStyles.map((row) => ({
    tableLayout: row.tableLayout,
    borderCollapse: row.borderCollapse,
    borderSpacingX: cloneUstLength(row.borderSpacingX),
    borderSpacingY: cloneUstLength(row.borderSpacingY),
    borderSpacingCount: row.borderSpacingCount,
    captionSide: row.captionSide,
    emptyCells: row.emptyCells,
  }));
  out.images = tables.images.map((row) => ({
    resourceId: remap('resources', row.resourceId, 'images.resourceId'),
    intrinsicWidth: row.intrinsicWidth,
    intrinsicHeight: row.intrinsicHeight,
    objectFit: row.objectFit,
    objectPositionX: cloneUstAxis(row.objectPositionX),
    objectPositionY: cloneUstAxis(row.objectPositionY),
  }));
  out.resources = pools.resources.pool;
  out.fontFamilies = pools.fontFamilies.pool;
  out.keyframes = pools.keyframes.pool;
  out.properties = pools.properties.pool;
  // M236: grid line names are a fifth UST1 category. The key is only exposed
  // when the pool is non-empty so streams without named grid lines keep the
  // legacy four-pool decoded shape.
  if (pools.gridLineNames.pool.length > 0) out.gridLineNames = pools.gridLineNames.pool;
  return out;
}

function decodeUst1SideTables(bytes) {
  const input = normalizeInputBytes(bytes, 'sideBytes');
  return memoizeSideCodec('ust1', input, '', () => decodeUst1SideTablesUncached(input), cloneSideCodecValue);
}

function decodeUst1SideTablesUncached(input) {
  let decoded;
  try {
    decoded = decodeUst1FrozenShared(input);
  } catch (err) {
    throw ustError(errorMessage(err), { cause: err });
  }
  if (decoded.header.magic !== 0x31545355) {
    throw ustError(`bad UST1 magic 0x${(decoded.header.magic >>> 0).toString(16)}`, { magic: decoded.header.magic });
  }
  if (decoded.header.version !== STYLE_KERNEL_UST1_VERSION) {
    throw ustError(
      `unsupported UST1 version ${decoded.header.version} (expected ${STYLE_KERNEL_UST1_VERSION})`,
      { version: decoded.header.version, expectedVersion: STYLE_KERNEL_UST1_VERSION },
    );
  }
  return mapUst1SideTables(decoded);
}

function decodeSideTables(bytes) {
  const input = normalizeInputBytes(bytes, 'sideBytes');
  if (input.length >= 4) {
    const magic = String.fromCharCode(input[0], input[1], input[2], input[3]);
    if (magic === STYLE_KERNEL_UST1_MAGIC) return decodeUst1SideTables(input);
    if (magic === 'SST1') return decodeSst1SideTables(input);
    throw sstError(`bad magic ${JSON.stringify(magic)}`, { offset: 0 });
  }
  return decodeSst1SideTables(input);
}

function sct1Error(message, details = {}) {
  return new StyleKernelError(`style kernel SCT1 content table invalid: ${message}`, STYLE_KERNEL_ERROR.SCT1_INVALID, details);
}

/**
 * Strict UTF-8 decode of `bytes[start..start+length)` (RFC 3629 well-formed
 * byte sequences, no BOM stripping, no replacement characters). Any invalid
 * lead byte, truncated sequence, bad continuation, overlong encoding,
 * surrogate code point or code point above U+10FFFF throws `SCT1_INVALID`.
 */
function decodeSct1Utf8(bytes, start, length) {
  const end = start + length;
  const chunks = [];
  let i = start;
  while (i < end) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      chunks.push(String.fromCharCode(b0));
      i += 1;
      continue;
    }
    let cp;
    let need;
    let min;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f;
      need = 1;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f;
      need = 2;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07;
      need = 3;
      min = 0x10000;
    } else {
      throw sct1Error(`bad UTF-8 lead byte 0x${b0.toString(16)} at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-lead',
      });
    }
    if (i + need >= end) {
      throw sct1Error(`truncated UTF-8 sequence at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-truncated',
      });
    }
    for (let k = 1; k <= need; k += 1) {
      const b = bytes[i + k];
      if ((b & 0xc0) !== 0x80) {
        throw sct1Error(`invalid UTF-8 continuation byte at string offset ${i - start + k}`, {
          offset: i + k,
          stringOffset: i - start + k,
          reason: 'utf8-continuation',
        });
      }
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min) {
      throw sct1Error(`overlong UTF-8 sequence at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-overlong',
      });
    }
    if (cp > 0x10ffff) {
      throw sct1Error(`UTF-8 code point out of range at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-range',
      });
    }
    if (cp >= 0xd800 && cp <= 0xdfff) {
      throw sct1Error(`UTF-8 surrogate code point at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-surrogate',
      });
    }
    if (cp <= 0xffff) {
      chunks.push(String.fromCharCode(cp));
    } else {
      const value = cp - 0x10000;
      chunks.push(String.fromCharCode(0xd800 + (value >> 10), 0xdc00 + (value & 0x3ff)));
    }
    i += need + 1;
  }
  return chunks.join('');
}

function decodeSct1ContentTable(bytes) {
  const input = normalizeInputBytes(bytes, 'contentBytes');
  return memoizeSideCodec('sct1', input, '', () => decodeSct1ContentTableUncached(input), cloneSideCodecValue);
}

function decodeSct1ContentTableUncached(input) {
  if (input.length < STYLE_KERNEL_SCT1_HEADER_BYTES) {
    throw sct1Error(`truncated header (${input.length} bytes, need ${STYLE_KERNEL_SCT1_HEADER_BYTES})`, {
      byteLength: input.length,
      need: STYLE_KERNEL_SCT1_HEADER_BYTES,
      reason: 'truncated-header',
    });
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const magic = String.fromCharCode(input[0], input[1], input[2], input[3]);
  if (magic !== STYLE_KERNEL_SCT1_MAGIC) {
    throw sct1Error(`bad magic ${JSON.stringify(magic)}`, {
      offset: 0,
      magic,
      expectedMagic: STYLE_KERNEL_SCT1_MAGIC,
      reason: 'bad-magic',
    });
  }
  const version = view.getUint32(4, true);
  if (version !== STYLE_KERNEL_SCT1_VERSION) {
    throw sct1Error(`unsupported SCT1 version ${version} (expected ${STYLE_KERNEL_SCT1_VERSION})`, {
      offset: 4,
      version,
      expectedVersion: STYLE_KERNEL_SCT1_VERSION,
      reason: 'bad-version',
    });
  }
  const nodeCount = view.getUint32(8, true);
  const stringCount = view.getUint32(12, true);
  const poolBytes = view.getUint32(16, true);
  const flags = view.getUint32(20, true);
  if ((flags & ~STYLE_KERNEL_SCT1_FLAGS_KNOWN) !== 0) {
    throw sct1Error(`unknown SCT1 flags 0x${(flags >>> 0).toString(16)}`, {
      offset: 20,
      flags,
      reason: 'unknown-flags',
    });
  }
  if (stringCount > (poolBytes >>> 2)) {
    throw sct1Error(`string count ${stringCount} exceeds pool bytes ${poolBytes}`, {
      offset: 12,
      stringCount,
      poolBytes,
      reason: 'string-count',
    });
  }
  const poolEnd = STYLE_KERNEL_SCT1_HEADER_BYTES + poolBytes;
  if (!Number.isSafeInteger(poolEnd) || poolEnd > input.length) {
    throw sct1Error(`truncated string pool (pool_bytes=${poolBytes}, need ${poolEnd}, have ${input.length})`, {
      offset: STYLE_KERNEL_SCT1_HEADER_BYTES,
      poolBytes,
      poolEnd,
      byteLength: input.length,
      reason: 'truncated-pool',
    });
  }
  const pool = new Array(stringCount + 1);
  pool[0] = '';
  let offset = STYLE_KERNEL_SCT1_HEADER_BYTES;
  for (let i = 0; i < stringCount; i += 1) {
    if (offset + 4 > poolEnd) {
      throw sct1Error(`truncated string length ${i + 1} at offset ${offset}`, {
        offset,
        index: i + 1,
        reason: 'truncated-pool-length',
      });
    }
    const len = view.getUint32(offset, true);
    offset += 4;
    if (offset + len > poolEnd) {
      throw sct1Error(`truncated string ${i + 1} at offset ${offset}`, {
        offset,
        index: i + 1,
        length: len,
        poolEnd,
        reason: 'truncated-pool-entry',
      });
    }
    pool[i + 1] = decodeSct1Utf8(input, offset, len);
    offset += len;
  }
  if (offset !== poolEnd) {
    throw sct1Error(`pool length mismatch: consumed ${offset - STYLE_KERNEL_SCT1_HEADER_BYTES} of ${poolBytes} bytes`, {
      offset,
      poolEnd,
      poolBytes,
      reason: 'pool-length',
    });
  }
  const rowBytes = nodeCount * STYLE_KERNEL_SCT1_ROW_BYTES;
  const rowsEnd = poolEnd + rowBytes;
  if (!Number.isSafeInteger(rowBytes) || !Number.isSafeInteger(rowsEnd) || rowsEnd !== input.length) {
    throw sct1Error(`row bytes mismatch: expected ${rowsEnd} bytes, have ${input.length}`, {
      offset: poolEnd,
      nodeCount,
      expectedEnd: rowsEnd,
      byteLength: input.length,
      reason: 'row-bytes',
    });
  }
  const rows = new Array(nodeCount);
  let pos = poolEnd;
  for (let i = 0; i < nodeCount; i += 1) {
    const rowOffset = pos;
    const kind = view.getUint32(pos, true);
    const rawId = view.getUint32(pos + 4, true);
    const textId = view.getUint32(pos + 8, true);
    let codes = view.getUint32(pos + 12, true);
    pos += STYLE_KERNEL_SCT1_ROW_BYTES;
    if (kind > STYLE_KERNEL_CONTENT_KIND.UNSUPPORTED) {
      throw sct1Error(`unknown content row kind ${kind} at row ${i}`, {
        offset: rowOffset,
        row: i,
        kind,
        reason: 'row-kind',
      });
    }
    if (rawId > stringCount) {
      throw sct1Error(`row ${i} raw_id ${rawId} exceeds string count ${stringCount}`, {
        offset: rowOffset + 4,
        row: i,
        rawId,
        stringCount,
        reason: 'string-id',
      });
    }
    if (textId > stringCount) {
      throw sct1Error(`row ${i} text_id ${textId} exceeds string count ${stringCount}`, {
        offset: rowOffset + 8,
        row: i,
        textId,
        stringCount,
        reason: 'string-id',
      });
    }
    const unsupported = [];
    while (codes !== 0) {
      const code = codes & 0xf;
      const name = STYLE_KERNEL_CONTENT_UNSUPPORTED_CODE_NAMES[code];
      if (code === 0 || name === undefined) {
        throw sct1Error(`row ${i} has bad unsupported code nibble ${code}`, {
          offset: rowOffset + 12,
          row: i,
          code,
          reason: 'unsupported-code',
        });
      }
      unsupported.push(name);
      codes >>>= 4;
    }
    if (kind === STYLE_KERNEL_CONTENT_KIND.ABSENT) {
      rows[i] = null;
    } else {
      rows[i] = {
        kind: STYLE_KERNEL_CONTENT_KIND_NAMES[kind],
        raw: pool[rawId],
        text: pool[textId],
        unsupported,
      };
    }
  }
  return {
    version,
    flags,
    nodeCount,
    stringCount,
    poolBytes,
    rows,
  };
}

function inspectStyleKernelContentExports(exportsObj) {
  if (!isObjectLike(exportsObj)) {
    throw new StyleKernelError(
      'style kernel exports object is missing',
      STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
      { operation: 'validate' },
    );
  }
  let defined = 0;
  const missing = [];
  for (const name of STYLE_KERNEL_CONTENT_EXPORTS) {
    const value = exportsObj[name];
    if (value === undefined || value === null) {
      missing.push(name);
    } else if (typeof value !== 'function') {
      defined += 1;
      missing.push(name);
    } else {
      defined += 1;
    }
  }
  if (defined === 0) {
    return Object.freeze({ available: false, missing: Object.freeze([]) });
  }
  if (missing.length > 0) {
    throw new StyleKernelError(
      `style kernel content-info exports are incomplete (missing or non-callable: ${missing.join(', ')})`,
      STYLE_KERNEL_ERROR.MISSING_EXPORT,
      { operation: 'validate', missing, exportGroup: 'content-info', partial: true },
    );
  }
  return Object.freeze({ available: true, missing: Object.freeze([]) });
}

function readStyleKernelContentTable(exportsObj, handle, memory = undefined) {
  const contract = inspectStyleKernelContentExports(exportsObj);
  if (!contract.available) return undefined;
  const callU32 = (name, ...args) => {
    let raw;
    try {
      raw = exportsObj[name].call(exportsObj, ...args);
    } catch (err) {
      throw abiViolation(`${name}() threw: ${errorMessage(err)}`, { exportName: name, cause: err });
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw abiViolation(
        `${name}() returned non-integer value ${typeof raw === 'number' ? String(raw) : typeof raw}`,
        { exportName: name, actual: raw },
      );
    }
    return raw >>> 0;
  };
  const count = callU32('air_style_content_count', handle);
  const ptr = callU32('air_style_content_ptr', handle);
  const len = callU32('air_style_content_len', handle);
  if (len === 0) {
    throw abiViolation(
      'air_style_content_len returned 0 for a content-info kernel after resolve (expected a 24-byte SCT1 header)',
      { operation: 'readOutputs', ptr, length: len, count },
    );
  }
  if (ptr === 0) {
    throw abiViolation(
      'air_style_content_ptr returned 0 with non-empty SCT1 content bytes',
      { operation: 'readOutputs', ptr, length: len, count },
    );
  }
  const mem = memory !== undefined && memory !== null ? memory : exportsObj.memory;
  if (!isObjectLike(mem) || !('buffer' in mem)) {
    throw new StyleKernelError(
      'style kernel SCT1 content table requires a wasm memory with a buffer',
      STYLE_KERNEL_ERROR.MEMORY_INVALID,
      { operation: 'readOutputs', reason: 'content-memory-missing' },
    );
  }
  const buffer = mem.buffer;
  if (!buffer || typeof buffer.byteLength !== 'number' || !Number.isSafeInteger(ptr + len) || ptr + len > buffer.byteLength) {
    throw abiViolation(
      'SCT1 content table exceeds wasm memory',
      { operation: 'readOutputs', ptr, length: len, memoryBytes: buffer && typeof buffer.byteLength === 'number' ? buffer.byteLength : null },
    );
  }
  const bytes = new Uint8Array(buffer, ptr, len).slice();
  const decoded = decodeSct1ContentTable(bytes);
  if (decoded.nodeCount !== count) {
    throw abiViolation(
      `air_style_content_count ${count} does not match SCT1 header node_count ${decoded.nodeCount}`,
      { operation: 'readOutputs', count, nodeCount: decoded.nodeCount },
    );
  }
  return {
    bytes,
    version: decoded.version,
    flags: decoded.flags,
    nodeCount: decoded.nodeCount,
    stringCount: decoded.stringCount,
    poolBytes: decoded.poolBytes,
    rows: decoded.rows,
  };
}

const STYLE_KERNEL_SCX1_MAGIC = 'SCX1';

const STYLE_KERNEL_SCX1_VERSION = 1;

const STYLE_KERNEL_SCX1_HEADER_BYTES = 24;

const STYLE_KERNEL_SCX1_STRIDE_U32 = 48;

const STYLE_KERNEL_SCX1_ROW_BYTES = STYLE_KERNEL_SCX1_STRIDE_U32 * 4;

const STYLE_KERNEL_SCX1_FLAG = Object.freeze({
  TRANSLATE_RAW: 1 << 0,
  ROTATE_RAW: 1 << 1,
  SCALE_RAW: 1 << 2,
  PERSPECTIVE_RAW: 1 << 3,
  OUTLINE_COLOR_SPECIFIED: 1 << 4,
  OUTLINE_WIDTH_SPECIFIED: 1 << 5,
  WORD_SPACING_DECLARED: 1 << 6,
});

const STYLE_KERNEL_SCX1_FLAGS_KNOWN = 0x7f;

const STYLE_KERNEL_SCX1_CURSOR_KEYWORDS = Object.freeze([
  'auto', 'default', 'none', 'context-menu', 'help', 'pointer', 'progress', 'wait',
  'cell', 'crosshair', 'text', 'vertical-text', 'alias', 'copy', 'move', 'no-drop',
  'not-allowed', 'e-resize', 'n-resize', 'ne-resize', 'nw-resize', 's-resize',
  'se-resize', 'sw-resize', 'w-resize', 'ew-resize', 'ns-resize', 'nesw-resize',
  'nwse-resize', 'col-resize', 'row-resize', 'all-scroll', 'zoom-in', 'zoom-out',
  'grab', 'grabbing',
]);

const STYLE_KERNEL_SCX1_DIRECTION_NAMES = Object.freeze({ 0: 'ltr', 1: 'ltr', 2: 'rtl' });

const STYLE_KERNEL_SCX1_WRITING_MODE_NAMES = Object.freeze({
  0: 'horizontal-tb', 1: 'horizontal-tb', 2: 'vertical-rl', 3: 'vertical-lr',
  4: 'sideways-rl', 5: 'sideways-lr',
});

const STYLE_KERNEL_SCX1_WORD_SPACING_KINDS = Object.freeze({ 0: 'normal', 1: 'px', 2: 'percent' });

const STYLE_KERNEL_SCX1_OUTLINE_COLOR_MODES = Object.freeze({ 0: 'rgba', 1: 'currentcolor' });

const STYLE_KERNEL_SCX1_TRANSLATE_KINDS = Object.freeze({ 0: 'none', 1: 'xy', 2: 'xyz' });

const STYLE_KERNEL_SCX1_ROTATE_KINDS = Object.freeze({ 0: 'none', 1: 'angle' });

const STYLE_KERNEL_SCX1_SCALE_KINDS = Object.freeze({ 0: 'none', 1: 'x', 2: 'xy', 3: 'xyz' });

const STYLE_KERNEL_SCX1_PERSPECTIVE_KINDS = Object.freeze({ 0: 'none', 1: 'px' });

const STYLE_KERNEL_SCX1_MATH_PROPERTIES = Object.freeze([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'right', 'top', 'bottom',
]);

const STYLE_KERNEL_SCX1_F32_WORD_SLOTS = Object.freeze([6, 7, 8, 15, 16, 17, 21, 25, 26, 28, 30, 42, 43, 44, 45]);

const STYLE_KERNEL_EXTRAS_EXPORTS = Object.freeze([
  'air_style_extras_count',
  'air_style_extras_ptr',
  'air_style_extras_len',
]);

const STYLE_KERNEL_EXTRAS_STRIDE_EXPORT = 'air_style_extras_stride_u32';

const STYLE_KERNEL_SCR1_MAGIC = 'SCR1';

const STYLE_KERNEL_SCR1_VERSION = 1;

const STYLE_KERNEL_SCR1_HEADER_BYTES = 20;

const STYLE_KERNEL_SCR1_STRIDE_U32 = 5;

const STYLE_KERNEL_SCR1_ENTRY_BYTES = STYLE_KERNEL_SCR1_STRIDE_U32 * 4;

const STYLE_KERNEL_CUSTOM_PROPS_EXPORTS = Object.freeze([
  'air_style_custom_props_count',
  'air_style_custom_props_ptr',
  'air_style_custom_props_len',
]);

const STYLE_KERNEL_CUSTOM_PROPS_STRIDE_EXPORT = 'air_style_custom_props_stride_u32';

function scx1Error(message, details = {}) {
  return new StyleKernelError(`style kernel SCX1 computed-extras table invalid: ${message}`, STYLE_KERNEL_ERROR.SCX1_INVALID, details);
}

function scr1Error(message, details = {}) {
  return new StyleKernelError(`style kernel SCR1 raw custom-props table invalid: ${message}`, STYLE_KERNEL_ERROR.SCR1_INVALID, details);
}

const SCX_UTF8_CHUNK_UNITS = 1024;

const SCX_UTF8_UNIT_BUFFER = new Uint16Array(SCX_UTF8_CHUNK_UNITS);

/**
 * Strict UTF-8 decode of `bytes[start..start+length)` with an injectable error
 * factory (same RFC 3629 rules as `decodeSct1Utf8`: no BOM stripping, no
 * replacement characters; overlongs, surrogates, truncated sequences and code
 * points above U+10FFFF fail closed).
 */
function decodeScxUtf8(bytes, start, length, errorFactory) {
  if (length === 0) return '';
  const end = start + length;
  const units = SCX_UTF8_UNIT_BUFFER;
  let result = '';
  let count = 0;
  let i = start;
  while (i < end) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      const limit = SCX_UTF8_CHUNK_UNITS - count;
      const runEnd = end - i < limit ? end : i + limit;
      while (i < runEnd) {
        const b = bytes[i];
        if (b >= 0x80) break;
        units[count++] = b;
        i += 1;
      }
      if (count === SCX_UTF8_CHUNK_UNITS) {
        result += String.fromCharCode.apply(null, units);
        count = 0;
      }
      continue;
    }
    let cp;
    let need;
    let min;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f;
      need = 1;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f;
      need = 2;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07;
      need = 3;
      min = 0x10000;
    } else {
      throw errorFactory(`bad UTF-8 lead byte 0x${b0.toString(16)} at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-lead',
      });
    }
    if (i + need >= end) {
      throw errorFactory(`truncated UTF-8 sequence at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-truncated',
      });
    }
    for (let k = 1; k <= need; k += 1) {
      const b = bytes[i + k];
      if ((b & 0xc0) !== 0x80) {
        throw errorFactory(`invalid UTF-8 continuation byte at string offset ${i - start + k}`, {
          offset: i + k,
          stringOffset: i - start + k,
          reason: 'utf8-continuation',
        });
      }
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min) {
      throw errorFactory(`overlong UTF-8 sequence at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-overlong',
      });
    }
    if (cp > 0x10ffff) {
      throw errorFactory(`UTF-8 code point out of range at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-range',
      });
    }
    if (cp >= 0xd800 && cp <= 0xdfff) {
      throw errorFactory(`UTF-8 surrogate code point at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-surrogate',
      });
    }
    if (count > SCX_UTF8_CHUNK_UNITS - 3) {
      result += String.fromCharCode.apply(null, units.subarray(0, count));
      count = 0;
    }
    if (cp <= 0xffff) {
      units[count++] = cp;
    } else {
      const value = cp - 0x10000;
      units[count++] = 0xd800 + (value >> 10);
      units[count++] = 0xdc00 + (value & 0x3ff);
    }
    i += need + 1;
  }
  if (count > 0) {
    result += String.fromCharCode.apply(null, units.subarray(0, count));
  }
  return result;
}

/**
 * Decode the packed SCX1/SCR1 string pool: `stringCount` records of
 * `[u32 byteLen][UTF-8 bytes]` starting at `start`, consuming exactly
 * `poolBytes` bytes. Returns a 1-based lookup array where `strings[0] === ''`
 * and `strings[id]` is the decoded string for id `1..=stringCount`.
 */
function decodeScxPool(bytes, view, start, stringCount, poolBytes, errorFactory, label) {
  const poolEnd = start + poolBytes;
  if (!Number.isSafeInteger(poolEnd) || poolEnd > bytes.length) {
    throw errorFactory(`truncated ${label} string pool (poolBytes=${poolBytes}, need ${poolEnd}, have ${bytes.length})`, {
      offset: start,
      poolBytes,
      poolEnd,
      byteLength: bytes.length,
      reason: 'truncated-pool',
    });
  }
  if (stringCount > (poolBytes >>> 2)) {
    throw errorFactory(`string count ${stringCount} exceeds pool bytes ${poolBytes}`, {
      offset: start,
      stringCount,
      poolBytes,
      reason: 'string-count',
    });
  }
  const strings = new Array(stringCount + 1);
  strings[0] = '';
  let offset = start;
  for (let i = 0; i < stringCount; i += 1) {
    if (offset + 4 > poolEnd) {
      throw errorFactory(`truncated string length ${i + 1} at offset ${offset}`, {
        offset,
        index: i + 1,
        reason: 'truncated-pool-length',
      });
    }
    const len = view.getUint32(offset, true);
    offset += 4;
    if (offset + len > poolEnd) {
      throw errorFactory(`truncated string ${i + 1} at offset ${offset}`, {
        offset,
        index: i + 1,
        length: len,
        poolEnd,
        reason: 'truncated-pool-entry',
      });
    }
    strings[i + 1] = decodeScxUtf8(bytes, offset, len, errorFactory);
    offset += len;
  }
  if (offset !== poolEnd) {
    throw errorFactory(`pool length mismatch: consumed ${offset - start} of ${poolBytes} bytes`, {
      offset,
      poolEnd,
      poolBytes,
      reason: 'pool-length',
    });
  }
  return { strings, poolEnd };
}

function scxStringAt(strings, id, errorFactory, context) {
  if (id === 0) return '';
  if (id >= strings.length) {
    throw errorFactory(`string id ${id} out of range (stringCount ${strings.length - 1}) at ${context}`, {
      context,
      stringId: id,
      stringCount: strings.length - 1,
      reason: 'string-id',
    });
  }
  return strings[id];
}

function readScxFiniteF32(view, offset, errorFactory, context) {
  const value = view.getFloat32(offset, true);
  if (!Number.isFinite(value)) {
    throw errorFactory(`non-finite f32 value at ${context}`, { context, reason: 'non-finite' });
  }
  return value;
}

function decodeStyleExtrasTable(bytes) {
  const input = normalizeInputBytes(bytes, 'extrasBytes');
  return memoizeSideCodec('scx1', input, '', () => decodeStyleExtrasTableUncached(input), cloneStyleExtrasResult);
}

function decodeStyleExtrasTableUncached(input) {
  if (input.length < STYLE_KERNEL_SCX1_HEADER_BYTES) {
    throw scx1Error(`truncated header (${input.length} bytes, need ${STYLE_KERNEL_SCX1_HEADER_BYTES})`, {
      byteLength: input.length,
      need: STYLE_KERNEL_SCX1_HEADER_BYTES,
      reason: 'truncated-header',
    });
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const magic = String.fromCharCode(input[0], input[1], input[2], input[3]);
  if (magic !== STYLE_KERNEL_SCX1_MAGIC) {
    throw scx1Error(`bad magic ${JSON.stringify(magic)}`, {
      offset: 0,
      magic,
      expectedMagic: STYLE_KERNEL_SCX1_MAGIC,
      reason: 'bad-magic',
    });
  }
  const version = view.getUint32(4, true);
  if (version !== STYLE_KERNEL_SCX1_VERSION) {
    throw scx1Error(`unsupported SCX1 version ${version} (expected ${STYLE_KERNEL_SCX1_VERSION})`, {
      offset: 4,
      version,
      expectedVersion: STYLE_KERNEL_SCX1_VERSION,
      reason: 'bad-version',
    });
  }
  const nodeCount = view.getUint32(8, true);
  const stringCount = view.getUint32(12, true);
  const poolBytes = view.getUint32(16, true);
  const headerFlags = view.getUint32(20, true);
  if (headerFlags !== 0) {
    throw scx1Error(`nonzero header flags 0x${headerFlags.toString(16)}`, {
      offset: 20,
      flags: headerFlags,
      reason: 'header-flags',
    });
  }
  const { strings, poolEnd } = decodeScxPool(
    input,
    view,
    STYLE_KERNEL_SCX1_HEADER_BYTES,
    stringCount,
    poolBytes,
    scx1Error,
    'SCX1',
  );
  const rowsOffset = STYLE_KERNEL_SCX1_HEADER_BYTES + Math.ceil(poolBytes / 4) * 4;
  if (!Number.isSafeInteger(rowsOffset) || rowsOffset < poolEnd || rowsOffset > input.length) {
    throw scx1Error(`bad rows offset ${rowsOffset} (pool end ${poolEnd}, byte length ${input.length})`, {
      rowsOffset,
      poolEnd,
      byteLength: input.length,
      reason: 'rows-offset',
    });
  }
  for (let p = poolEnd; p < rowsOffset; p += 1) {
    if (input[p] !== 0) {
      throw scx1Error(`nonzero pool padding byte 0x${input[p].toString(16)} at offset ${p}`, {
        offset: p,
        value: input[p],
        reason: 'pool-padding',
      });
    }
  }
  const rowBytes = nodeCount * STYLE_KERNEL_SCX1_ROW_BYTES;
  const expectedLen = rowsOffset + rowBytes;
  if (!Number.isSafeInteger(rowBytes) || !Number.isSafeInteger(expectedLen) || expectedLen !== input.length) {
    throw scx1Error(`total length mismatch: expected ${expectedLen} bytes, have ${input.length}`, {
      rowsOffset,
      nodeCount,
      expectedLen,
      byteLength: input.length,
      reason: 'total-length',
    });
  }

  const rows = new Array(nodeCount);
  const f32Offsets = STYLE_KERNEL_SCX1_F32_WORD_SLOTS;
  for (let i = 0; i < nodeCount; i += 1) {
    const base = rowsOffset + i * STYLE_KERNEL_SCX1_ROW_BYTES;
    const w = new Array(STYLE_KERNEL_SCX1_STRIDE_U32);
    for (let k = 0; k < STYLE_KERNEL_SCX1_STRIDE_U32; k += 1) w[k] = view.getUint32(base + k * 4, true);
    if ((w[0] & ~STYLE_KERNEL_SCX1_FLAGS_KNOWN) !== 0) {
      throw scx1Error(`row ${i} has unknown flag bits 0x${w[0].toString(16)}`, {
        row: i,
        flags: w[0],
        knownMask: STYLE_KERNEL_SCX1_FLAGS_KNOWN,
        reason: 'row-flags',
      });
    }
    if (w[1] > 36 || w[3] > 2 || w[4] > 5 || w[5] > 2 || w[13] > 1) {
      throw scx1Error(`row ${i} has an out-of-range enum code`, {
        row: i,
        cursorCode: w[1],
        directionCode: w[3],
        writingModeCode: w[4],
        wordSpacingKind: w[5],
        outlineColorMode: w[13],
        reason: 'enum-range',
      });
    }
    if (w[14] > 2 || w[20] > 1 || w[24] > 3 || w[29] > 1) {
      throw scx1Error(`row ${i} has an out-of-range transform kind`, {
        row: i,
        translateKind: w[14],
        rotateKind: w[20],
        scaleKind: w[24],
        perspectiveKind: w[29],
        reason: 'enum-range',
      });
    }
    for (let c = 0; c < 4; c += 1) {
      if (w[9 + c] > 255) {
        throw scx1Error(`row ${i} color channel ${c} ${w[9 + c]} exceeds 255`, {
          row: i,
          channel: c,
          value: w[9 + c],
          reason: 'color-range',
        });
      }
    }
    if (w[18] !== 0 || w[22] !== 0 || w[47] !== 0) {
      throw scx1Error(`row ${i} reserved word is nonzero`, {
        row: i,
        words: { 18: w[18], 22: w[22], 47: w[47] },
        reason: 'reserved-nonzero',
      });
    }
    if ((w[46] & ~0xf) !== 0) {
      throw scx1Error(`row ${i} marginAutoMask 0x${w[46].toString(16)} sets reserved bits`, {
        row: i,
        marginAutoMask: w[46],
        reason: 'reserved-nonzero',
      });
    }
    for (let s = 0; s < f32Offsets.length; s += 1) {
      const slot = f32Offsets[s];
      if (!Number.isFinite(view.getFloat32(base + slot * 4, true))) {
        throw scx1Error(`row ${i} non-finite f32 at word ${slot}`, {
          row: i,
          word: slot,
          reason: 'non-finite',
        });
      }
    }
    const cursorUrlPrefix = scxStringAt(strings, w[2], scx1Error, `row ${i} cursorUrlPrefix`);
    if (cursorUrlPrefix !== '' && !cursorUrlPrefix.endsWith(', ')) {
      throw scx1Error(`row ${i} cursor URL prefix must end with ', '`, {
        row: i,
        stringId: w[2],
        value: cursorUrlPrefix,
        reason: 'cursor-prefix',
      });
    }
    const rawStrings = {
      translate: scxStringAt(strings, w[19], scx1Error, `row ${i} translateRaw`),
      rotate: scxStringAt(strings, w[23], scx1Error, `row ${i} rotateRaw`),
      scale: scxStringAt(strings, w[27], scx1Error, `row ${i} scaleRaw`),
      perspective: scxStringAt(strings, w[31], scx1Error, `row ${i} perspectiveRaw`),
    };
    const math = {};
    const mathStrings = new Array(STYLE_KERNEL_SCX1_MATH_PROPERTIES.length);
    for (let m = 0; m < STYLE_KERNEL_SCX1_MATH_PROPERTIES.length; m += 1) {
      const id = w[32 + m];
      const text = scxStringAt(strings, id, scx1Error, `row ${i} math ${STYLE_KERNEL_SCX1_MATH_PROPERTIES[m]}`);
      const value = id === 0 ? null : text;
      math[STYLE_KERNEL_SCX1_MATH_PROPERTIES[m]] = value;
      mathStrings[m] = value;
    }
    const flags = w[0];
    const cursorCode = w[1];
    const cursorKeyword = STYLE_KERNEL_SCX1_CURSOR_KEYWORDS[Math.max(cursorCode, 1) - 1];
    const directionCode = w[3];
    const writingModeCode = w[4];
    const wordSpacingKind = w[5];
    const outlineColorMode = w[13];
    const translateKind = w[14];
    const rotateKind = w[20];
    const scaleKind = w[24];
    const perspectiveKind = w[29];
    const marginAutoMask = w[46];
    rows[i] = Object.freeze({
      flags,
      translateRaw: (flags & STYLE_KERNEL_SCX1_FLAG.TRANSLATE_RAW) !== 0,
      rotateRaw: (flags & STYLE_KERNEL_SCX1_FLAG.ROTATE_RAW) !== 0,
      scaleRaw: (flags & STYLE_KERNEL_SCX1_FLAG.SCALE_RAW) !== 0,
      perspectiveRaw: (flags & STYLE_KERNEL_SCX1_FLAG.PERSPECTIVE_RAW) !== 0,
      outlineColorSpecified: (flags & STYLE_KERNEL_SCX1_FLAG.OUTLINE_COLOR_SPECIFIED) !== 0,
      outlineWidthSpecified: (flags & STYLE_KERNEL_SCX1_FLAG.OUTLINE_WIDTH_SPECIFIED) !== 0,
      wordSpacingDeclared: (flags & STYLE_KERNEL_SCX1_FLAG.WORD_SPACING_DECLARED) !== 0,
      cursorCode,
      cursorKeyword,
      cursorUrlPrefix,
      cursor: cursorUrlPrefix + cursorKeyword,
      directionCode,
      direction: STYLE_KERNEL_SCX1_DIRECTION_NAMES[directionCode],
      writingModeCode,
      writingMode: STYLE_KERNEL_SCX1_WRITING_MODE_NAMES[writingModeCode],
      wordSpacingKind,
      wordSpacingKindName: STYLE_KERNEL_SCX1_WORD_SPACING_KINDS[wordSpacingKind],
      wordSpacingValue: readScxFiniteF32(view, base + 6 * 4, scx1Error, `row ${i} wordSpacingValue`),
      outlineWidthPx: readScxFiniteF32(view, base + 7 * 4, scx1Error, `row ${i} outlineWidthPx`),
      outlineOffsetPx: readScxFiniteF32(view, base + 8 * 4, scx1Error, `row ${i} outlineOffsetPx`),
      outlineColor: Object.freeze({ r: w[9], g: w[10], b: w[11], a: w[12] }),
      outlineColorMode,
      outlineColorModeName: STYLE_KERNEL_SCX1_OUTLINE_COLOR_MODES[outlineColorMode],
      translate: Object.freeze({
        kind: translateKind,
        kindName: STYLE_KERNEL_SCX1_TRANSLATE_KINDS[translateKind],
        x: readScxFiniteF32(view, base + 15 * 4, scx1Error, `row ${i} translateX`),
        y: readScxFiniteF32(view, base + 16 * 4, scx1Error, `row ${i} translateY`),
        z: readScxFiniteF32(view, base + 17 * 4, scx1Error, `row ${i} translateZ`),
        raw: rawStrings.translate,
      }),
      rotate: Object.freeze({
        kind: rotateKind,
        kindName: STYLE_KERNEL_SCX1_ROTATE_KINDS[rotateKind],
        deg: readScxFiniteF32(view, base + 21 * 4, scx1Error, `row ${i} rotateDeg`),
        raw: rawStrings.rotate,
      }),
      scale: Object.freeze({
        kind: scaleKind,
        kindName: STYLE_KERNEL_SCX1_SCALE_KINDS[scaleKind],
        x: readScxFiniteF32(view, base + 25 * 4, scx1Error, `row ${i} scaleX`),
        y: readScxFiniteF32(view, base + 26 * 4, scx1Error, `row ${i} scaleY`),
        z: readScxFiniteF32(view, base + 28 * 4, scx1Error, `row ${i} scaleZ`),
        raw: rawStrings.scale,
      }),
      perspective: Object.freeze({
        kind: perspectiveKind,
        kindName: STYLE_KERNEL_SCX1_PERSPECTIVE_KINDS[perspectiveKind],
        px: readScxFiniteF32(view, base + 30 * 4, scx1Error, `row ${i} perspectivePx`),
        raw: rawStrings.perspective,
      }),
      math: Object.freeze(math),
      mathStrings: Object.freeze(mathStrings),
      origMarginPx: Object.freeze([
        readScxFiniteF32(view, base + 42 * 4, scx1Error, `row ${i} origMarginTop`),
        readScxFiniteF32(view, base + 43 * 4, scx1Error, `row ${i} origMarginRight`),
        readScxFiniteF32(view, base + 44 * 4, scx1Error, `row ${i} origMarginBottom`),
        readScxFiniteF32(view, base + 45 * 4, scx1Error, `row ${i} origMarginLeft`),
      ]),
      marginAutoMask,
      marginAuto: Object.freeze({
        top: (marginAutoMask & 1) !== 0,
        right: (marginAutoMask & 2) !== 0,
        bottom: (marginAutoMask & 4) !== 0,
        left: (marginAutoMask & 8) !== 0,
      }),
    });
  }
  return {
    version,
    flags: headerFlags,
    nodeCount,
    stringCount,
    poolBytes,
    rowsOffset,
    strings: Object.freeze(strings),
    rows: Object.freeze(rows),
  };
}

function decodeStyleCustomPropsTable(bytes, expectedNodeCount = undefined) {
  const input = normalizeInputBytes(bytes, 'customPropsBytes');
  const variant = expectedNodeCount === undefined ? 'u' : `n:${String(expectedNodeCount)}`;
  return memoizeSideCodec('scr1', input, variant, () => decodeStyleCustomPropsTableUncached(input, expectedNodeCount), cloneStyleCustomPropsResult);
}

function decodeStyleCustomPropsTableUncached(input, expectedNodeCount = undefined) {
  if (expectedNodeCount !== undefined
    && (typeof expectedNodeCount !== 'number' || !Number.isInteger(expectedNodeCount) || expectedNodeCount < 0)) {
    throw scr1Error(`expectedNodeCount must be a non-negative integer (got ${String(expectedNodeCount)})`, {
      expectedNodeCount,
      reason: 'expected-node-count',
    });
  }
  if (input.length < STYLE_KERNEL_SCR1_HEADER_BYTES) {
    throw scr1Error(`truncated header (${input.length} bytes, need ${STYLE_KERNEL_SCR1_HEADER_BYTES})`, {
      byteLength: input.length,
      need: STYLE_KERNEL_SCR1_HEADER_BYTES,
      reason: 'truncated-header',
    });
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const magic = String.fromCharCode(input[0], input[1], input[2], input[3]);
  if (magic !== STYLE_KERNEL_SCR1_MAGIC) {
    throw scr1Error(`bad magic ${JSON.stringify(magic)}`, {
      offset: 0,
      magic,
      expectedMagic: STYLE_KERNEL_SCR1_MAGIC,
      reason: 'bad-magic',
    });
  }
  const version = view.getUint32(4, true);
  if (version !== STYLE_KERNEL_SCR1_VERSION) {
    throw scr1Error(`unsupported SCR1 version ${version} (expected ${STYLE_KERNEL_SCR1_VERSION})`, {
      offset: 4,
      version,
      expectedVersion: STYLE_KERNEL_SCR1_VERSION,
      reason: 'bad-version',
    });
  }
  const entryCount = view.getUint32(8, true);
  const stringCount = view.getUint32(12, true);
  const poolBytes = view.getUint32(16, true);
  const poolOffset = STYLE_KERNEL_SCR1_HEADER_BYTES + entryCount * STYLE_KERNEL_SCR1_ENTRY_BYTES;
  const expectedLen = poolOffset + poolBytes;
  if (!Number.isSafeInteger(poolOffset) || !Number.isSafeInteger(expectedLen) || expectedLen !== input.length) {
    throw scr1Error(`total length mismatch: expected ${expectedLen} bytes, have ${input.length}`, {
      entryCount,
      poolOffset,
      poolBytes,
      expectedLen,
      byteLength: input.length,
      reason: 'total-length',
    });
  }
  const { strings, poolEnd } = decodeScxPool(
    input,
    view,
    poolOffset,
    stringCount,
    poolBytes,
    scr1Error,
    'SCR1',
  );
  if (poolEnd !== input.length) {
    throw scr1Error(`pool end ${poolEnd} does not match byte length ${input.length}`, {
      poolEnd,
      byteLength: input.length,
      reason: 'pool-length',
    });
  }
  const entries = new Array(entryCount);
  const byRow = new Map();
  let prevRow = null;
  for (let i = 0; i < entryCount; i += 1) {
    const base = STYLE_KERNEL_SCR1_HEADER_BYTES + i * STYLE_KERNEL_SCR1_ENTRY_BYTES;
    const rowIndex = view.getUint32(base, true);
    const nameId = view.getUint32(base + 4, true);
    const valueId = view.getUint32(base + 8, true);
    const flags = view.getUint32(base + 12, true);
    const reserved = view.getUint32(base + 16, true);
    if (flags !== 0 || reserved !== 0) {
      throw scr1Error(`entry ${i} flags/reserved word is nonzero`, {
        entry: i,
        flags,
        reserved,
        reason: 'entry-reserved',
      });
    }
    if (expectedNodeCount !== undefined && rowIndex >= expectedNodeCount) {
      throw scr1Error(`entry ${i} rowIndex ${rowIndex} is outside node count ${expectedNodeCount}`, {
        entry: i,
        rowIndex,
        nodeCount: expectedNodeCount,
        reason: 'row-index',
      });
    }
    if (prevRow !== null && rowIndex < prevRow) {
      throw scr1Error(`entry ${i} rowIndex ${rowIndex} decreases from ${prevRow}`, {
        entry: i,
        rowIndex,
        previousRowIndex: prevRow,
        reason: 'row-order',
      });
    }
    prevRow = rowIndex;
    if (nameId === 0 || nameId > stringCount) {
      throw scr1Error(`entry ${i} name string id ${nameId} out of range (stringCount ${stringCount})`, {
        entry: i,
        stringId: nameId,
        stringCount,
        reason: 'name-string-id',
      });
    }
    const name = strings[nameId];
    if (!name.startsWith('--') || name.length < 3) {
      throw scr1Error(`entry ${i} custom property name ${JSON.stringify(name)} must start with '--' and have length >= 3`, {
        entry: i,
        name,
        reason: 'name-format',
      });
    }
    if (valueId > stringCount) {
      throw scr1Error(`entry ${i} value string id ${valueId} out of range (stringCount ${stringCount})`, {
        entry: i,
        stringId: valueId,
        stringCount,
        reason: 'value-string-id',
      });
    }
    const value = valueId === 0 ? '' : strings[valueId];
    entries[i] = Object.freeze({ rowIndex, name, value, flags });
    let rowMap = byRow.get(rowIndex);
    if (rowMap === undefined) {
      rowMap = new Map();
      byRow.set(rowIndex, rowMap);
    }
    rowMap.set(name, value);
  }
  return {
    version,
    entryCount,
    stringCount,
    poolBytes,
    poolOffset,
    strings: Object.freeze(strings),
    entries: Object.freeze(entries),
    byRow,
  };
}

function inspectStyleKernelOptionalExportGroup(exportsObj, requiredNames, strideExport, exportGroup) {
  if (!isObjectLike(exportsObj)) {
    throw new StyleKernelError(
      'style kernel exports object is missing',
      STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
      { operation: 'validate' },
    );
  }
  let defined = 0;
  const missing = [];
  for (const name of requiredNames) {
    const value = exportsObj[name];
    if (value === undefined || value === null) {
      missing.push(name);
    } else if (typeof value !== 'function') {
      defined += 1;
      missing.push(name);
    } else {
      defined += 1;
    }
  }
  if (strideExport !== undefined) {
    const stride = exportsObj[strideExport];
    if (stride !== undefined && stride !== null) {
      defined += 1;
      if (typeof stride !== 'function') missing.push(strideExport);
    }
  }
  if (defined === 0) {
    return Object.freeze({ available: false, missing: Object.freeze([]) });
  }
  if (missing.length > 0) {
    throw new StyleKernelError(
      `style kernel ${exportGroup} exports are incomplete (missing or non-callable: ${missing.join(', ')})`,
      STYLE_KERNEL_ERROR.MISSING_EXPORT,
      { operation: 'validate', missing, exportGroup, partial: true },
    );
  }
  return Object.freeze({ available: true, missing: Object.freeze([]) });
}

function inspectStyleKernelExtrasExports(exportsObj) {
  return inspectStyleKernelOptionalExportGroup(
    exportsObj,
    STYLE_KERNEL_EXTRAS_EXPORTS,
    STYLE_KERNEL_EXTRAS_STRIDE_EXPORT,
    'computed-extras',
  );
}

function inspectStyleKernelCustomPropsExports(exportsObj) {
  return inspectStyleKernelOptionalExportGroup(
    exportsObj,
    STYLE_KERNEL_CUSTOM_PROPS_EXPORTS,
    STYLE_KERNEL_CUSTOM_PROPS_STRIDE_EXPORT,
    'custom-props',
  );
}

function makeU32ExportCaller(exportsObj, groupLabel) {
  return (name, ...args) => {
    let raw;
    try {
      raw = exportsObj[name].call(exportsObj, ...args);
    } catch (err) {
      throw abiViolation(`${name}() threw: ${errorMessage(err)}`, { exportName: name, cause: err });
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw abiViolation(
        `${name}() returned non-integer value ${typeof raw === 'number' ? String(raw) : typeof raw}`,
        { exportName: name, actual: raw, exportGroup: groupLabel },
      );
    }
    return raw >>> 0;
  };
}

function sliceSessionTableBytes(exportsObj, memory, ptr, len, label, groupLabel) {
  if (len === 0) {
    throw abiViolation(
      `${label} returned 0 for a ${groupLabel} kernel after resolve`,
      { operation: 'readOutputs', ptr, length: len, exportGroup: groupLabel },
    );
  }
  if (ptr === 0) {
    throw abiViolation(
      `${label} returned 0 with non-empty ${groupLabel} bytes`,
      { operation: 'readOutputs', ptr, length: len, exportGroup: groupLabel },
    );
  }
  const mem = memory !== undefined && memory !== null ? memory : exportsObj.memory;
  if (!isObjectLike(mem) || !('buffer' in mem)) {
    throw new StyleKernelError(
      `style kernel ${groupLabel} table requires a wasm memory with a buffer`,
      STYLE_KERNEL_ERROR.MEMORY_INVALID,
      { operation: 'readOutputs', reason: `${groupLabel}-memory-missing` },
    );
  }
  const buffer = mem.buffer;
  if (!buffer || typeof buffer.byteLength !== 'number' || !Number.isSafeInteger(ptr + len) || ptr + len > buffer.byteLength) {
    throw abiViolation(
      `${groupLabel} table exceeds wasm memory`,
      {
        operation: 'readOutputs',
        ptr,
        length: len,
        memoryBytes: buffer && typeof buffer.byteLength === 'number' ? buffer.byteLength : null,
        exportGroup: groupLabel,
      },
    );
  }
  return new Uint8Array(buffer, ptr, len).slice();
}

function readStyleKernelExtrasTable(exportsObj, handle, memory = undefined) {
  const contract = inspectStyleKernelExtrasExports(exportsObj);
  if (!contract.available) return undefined;
  const callU32 = makeU32ExportCaller(exportsObj, 'computed-extras');
  if (typeof exportsObj.air_style_extras_stride_u32 === 'function') {
    const stride = callU32('air_style_extras_stride_u32');
    if (stride !== STYLE_KERNEL_SCX1_STRIDE_U32) {
      throw abiViolation(
        `air_style_extras_stride_u32 returned ${stride} (expected ${STYLE_KERNEL_SCX1_STRIDE_U32})`,
        { operation: 'readOutputs', exportName: 'air_style_extras_stride_u32', stride },
      );
    }
  }
  const count = callU32('air_style_extras_count', handle);
  const ptr = callU32('air_style_extras_ptr', handle);
  const len = callU32('air_style_extras_len', handle);
  if (typeof exportsObj.air_style_node_count === 'function') {
    const nodeCount = callU32('air_style_node_count', handle);
    if (count !== nodeCount) {
      throw abiViolation(
        `air_style_extras_count ${count} does not match air_style_node_count ${nodeCount}`,
        { operation: 'readOutputs', count, nodeCount },
      );
    }
  }
  const bytes = sliceSessionTableBytes(exportsObj, memory, ptr, len, 'air_style_extras_len', 'computed-extras');
  const decoded = decodeStyleExtrasTable(bytes);
  if (decoded.nodeCount !== count) {
    throw abiViolation(
      `air_style_extras_count ${count} does not match SCX1 header node_count ${decoded.nodeCount}`,
      { operation: 'readOutputs', count, nodeCount: decoded.nodeCount },
    );
  }
  return {
    bytes,
    version: decoded.version,
    flags: decoded.flags,
    nodeCount: decoded.nodeCount,
    stringCount: decoded.stringCount,
    poolBytes: decoded.poolBytes,
    rowsOffset: decoded.rowsOffset,
    strings: decoded.strings,
    rows: decoded.rows,
  };
}

function readStyleKernelCustomPropsTable(exportsObj, handle, memory = undefined, expectedNodeCount = undefined) {
  const contract = inspectStyleKernelCustomPropsExports(exportsObj);
  if (!contract.available) return undefined;
  const callU32 = makeU32ExportCaller(exportsObj, 'custom-props');
  if (typeof exportsObj.air_style_custom_props_stride_u32 === 'function') {
    const stride = callU32('air_style_custom_props_stride_u32');
    if (stride !== STYLE_KERNEL_SCR1_STRIDE_U32) {
      throw abiViolation(
        `air_style_custom_props_stride_u32 returned ${stride} (expected ${STYLE_KERNEL_SCR1_STRIDE_U32})`,
        { operation: 'readOutputs', exportName: 'air_style_custom_props_stride_u32', stride },
      );
    }
  }
  const count = callU32('air_style_custom_props_count', handle);
  const ptr = callU32('air_style_custom_props_ptr', handle);
  const len = callU32('air_style_custom_props_len', handle);
  let nodeBound = expectedNodeCount;
  if (nodeBound === undefined && typeof exportsObj.air_style_node_count === 'function') {
    nodeBound = callU32('air_style_node_count', handle);
  }
  const bytes = sliceSessionTableBytes(
    exportsObj,
    memory,
    ptr,
    len,
    'air_style_custom_props_len',
    'custom-props',
  );
  const decoded = decodeStyleCustomPropsTable(bytes, nodeBound);
  if (decoded.entryCount !== count) {
    throw abiViolation(
      `air_style_custom_props_count ${count} does not match SCR1 header entryCount ${decoded.entryCount}`,
      { operation: 'readOutputs', count, entryCount: decoded.entryCount },
    );
  }
  return decoded.byRow;
}

export { STYLE_KERNEL_CONTENT_EXPORTS, STYLE_KERNEL_CONTENT_KIND, STYLE_KERNEL_CONTENT_KIND_NAMES, STYLE_KERNEL_CONTENT_UNSUPPORTED_CODE_NAMES, STYLE_KERNEL_CUSTOM_PROPS_EXPORTS, STYLE_KERNEL_CUSTOM_PROPS_STRIDE_EXPORT, STYLE_KERNEL_ERROR, STYLE_KERNEL_EXTRAS_EXPORTS, STYLE_KERNEL_EXTRAS_STRIDE_EXPORT, STYLE_KERNEL_SCR1_ENTRY_BYTES, STYLE_KERNEL_SCR1_HEADER_BYTES, STYLE_KERNEL_SCR1_MAGIC, STYLE_KERNEL_SCR1_STRIDE_U32, STYLE_KERNEL_SCR1_VERSION, STYLE_KERNEL_SCT1_FLAGS_KNOWN, STYLE_KERNEL_SCT1_HEADER_BYTES, STYLE_KERNEL_SCT1_MAGIC, STYLE_KERNEL_SCT1_ROW_BYTES, STYLE_KERNEL_SCT1_VERSION, STYLE_KERNEL_SCX1_CURSOR_KEYWORDS, STYLE_KERNEL_SCX1_DIRECTION_NAMES, STYLE_KERNEL_SCX1_FLAG, STYLE_KERNEL_SCX1_FLAGS_KNOWN, STYLE_KERNEL_SCX1_HEADER_BYTES, STYLE_KERNEL_SCX1_MAGIC, STYLE_KERNEL_SCX1_MATH_PROPERTIES, STYLE_KERNEL_SCX1_OUTLINE_COLOR_MODES, STYLE_KERNEL_SCX1_PERSPECTIVE_KINDS, STYLE_KERNEL_SCX1_ROTATE_KINDS, STYLE_KERNEL_SCX1_ROW_BYTES, STYLE_KERNEL_SCX1_SCALE_KINDS, STYLE_KERNEL_SCX1_STRIDE_U32, STYLE_KERNEL_SCX1_TRANSLATE_KINDS, STYLE_KERNEL_SCX1_VERSION, STYLE_KERNEL_SCX1_WORD_SPACING_KINDS, STYLE_KERNEL_SCX1_WRITING_MODE_NAMES, STYLE_KERNEL_SIDE_TABLE_COUNT, STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL, STYLE_KERNEL_SST1_STRING_POOLS, STYLE_KERNEL_SST1_STRING_POOL_COUNT, STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES, STYLE_KERNEL_SST1_VERSION, STYLE_KERNEL_UST1_MAGIC, STYLE_KERNEL_UST1_VERSION, StyleKernelError, decodeSct1ContentTable, decodeSideTables, decodeStyleCustomPropsTable, decodeStyleExtrasTable, decodeUst1SideTables, inspectStyleKernelContentExports, inspectStyleKernelCustomPropsExports, inspectStyleKernelExtrasExports, readStyleKernelContentTable, readStyleKernelCustomPropsTable, readStyleKernelExtrasTable };
