/**
 * Shared primitives for the production style-kernel resolver facade
 * (`kernel-resolver.mjs`, `kernel-rules.mjs`, `kernel-tree-encode.mjs`).
 *
 * Pure ESM leaf: zero host built-ins, zero DOM access, zero host encoding
 * globals, no dynamic code generation, LF endings.
 */

export const STYLE_KERNEL_RESOLVER_NAME = 'style-kernel-resolver';
export const STYLE_KERNEL_RESOLVER_ABI_VERSION = 1;

export const STYLE_KERNEL_RESOLVER_ERROR = Object.freeze({
  INVALID_OPTIONS: 'STYLE_KERNEL_RESOLVER_INVALID_OPTIONS',
  KERNEL_REQUIRED: 'STYLE_KERNEL_RESOLVER_KERNEL_REQUIRED',
  KERNEL_ABI_UNSUPPORTED: 'STYLE_KERNEL_RESOLVER_KERNEL_ABI_UNSUPPORTED',
  RULES_REQUIRED: 'STYLE_KERNEL_RESOLVER_RULES_REQUIRED',
  RULES_INVALID: 'STYLE_KERNEL_RESOLVER_RULES_INVALID',
  TREE_INVALID: 'STYLE_KERNEL_RESOLVER_TREE_INVALID',
  RESOLVE_FAILED: 'STYLE_KERNEL_RESOLVER_RESOLVE_FAILED',
  NODE_ERROR: 'STYLE_KERNEL_RESOLVER_NODE_ERROR',
  NODE_NON_REPRESENTABLE: 'STYLE_KERNEL_RESOLVER_NODE_NON_REPRESENTABLE',
  NODE_UNSUPPORTED: 'STYLE_KERNEL_RESOLVER_NODE_UNSUPPORTED',
  SIDE_TABLES_INVALID: 'STYLE_KERNEL_RESOLVER_SIDE_TABLES_INVALID',
  NOT_RESOLVED: 'STYLE_KERNEL_RESOLVER_NOT_RESOLVED',
  DISPOSED: 'STYLE_KERNEL_RESOLVER_DISPOSED',
  UNSUPPORTED_METHOD: 'STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHOD',
  CONTENT_UNSUPPORTED: 'STYLE_KERNEL_RESOLVER_CONTENT_UNSUPPORTED',
});

export class StyleKernelResolverError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'StyleKernelResolverError';
    this.code = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    const status = detailObject.status === undefined ? null : detailObject.status;
    this.status = status;
    this.details = Object.freeze(detailObject);
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

/** Kernel per-node error codes (`air_style_errors_ptr`). */
export const STYLE_KERNEL_ROW_ERROR = Object.freeze({
  NONE: 0,
  NON_REPRESENTABLE: 1,
  UNSUPPORTED: 2,
});

/** AST1 per-node / header pseudo-state bit vocabulary (mirrors tree.rs). */
export const STYLE_KERNEL_PSEUDO_BITS = Object.freeze({
  hover: 1 << 0,
  active: 1 << 1,
  focus: 1 << 2,
  'focus-visible': 1 << 3,
  'focus-within': 1 << 4,
  disabled: 1 << 5,
  checked: 1 << 6,
  enabled: 1 << 7,
});

export const STYLE_KERNEL_PSEUDO_STATE_MASK = 0xff;

export function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

export function isBytesLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof Uint8Array) return true;
  if (typeof ArrayBuffer !== 'undefined') {
    if (value instanceof ArrayBuffer) return true;
    if (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) return true;
  }
  try {
    const tag = Object.prototype.toString.call(value);
    return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
  } catch {
    return false;
  }
}

/**
 * Normalize a Uint8Array/ArrayBuffer/ArrayBufferView into a Uint8Array view.
 * Returns null for any other shape (callers raise their own typed error).
 */
export function toUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof ArrayBuffer !== 'undefined') {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
  }
  try {
    const tag = Object.prototype.toString.call(value);
    if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') return new Uint8Array(value);
  } catch {
    // fall through
  }
  return null;
}

/** Decode a lowercase/uppercase hex string into bytes. */
export function hexToBytes(hex) {
  const length = hex.length >>> 1;
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    const hi = hex.charCodeAt(i * 2);
    const lo = hex.charCodeAt(i * 2 + 1);
    const h = hi >= 48 && hi <= 57 ? hi - 48 : (hi | 32) - 87;
    const l = lo >= 48 && lo <= 57 ? lo - 48 : (lo | 32) - 87;
    out[i] = ((h << 4) | l) & 0xff;
  }
  return out;
}

/** Growable little-endian byte writer (mirrors the bridge's ByteWriter). */
export class ByteWriter {
  constructor(initialCapacity = 256) {
    this.buffer = new Uint8Array(initialCapacity > 0 ? initialCapacity : 256);
    this.length = 0;
  }

  ensure(extra) {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }

  u8(value) {
    this.ensure(1);
    this.buffer[this.length] = value & 0xff;
    this.length += 1;
  }

  u32(value) {
    this.ensure(4);
    const b = this.buffer;
    const o = this.length;
    const v = value >>> 0;
    b[o] = v & 0xff;
    b[o + 1] = (v >>> 8) & 0xff;
    b[o + 2] = (v >>> 16) & 0xff;
    b[o + 3] = (v >>> 24) & 0xff;
    this.length = o + 4;
  }

  i32(value) {
    this.u32(value >>> 0);
  }

  f64(value) {
    this.ensure(8);
    new DataView(this.buffer.buffer, this.buffer.byteOffset + this.length, 8).setFloat64(0, Number(value), true);
    this.length += 8;
  }

  ascii(text) {
    this.ensure(text.length);
    for (let i = 0; i < text.length; i += 1) {
      this.buffer[this.length + i] = text.charCodeAt(i) & 0xff;
    }
    this.length += text.length;
  }

  string(value) {
    const text = String(value);
    this.u32(text.length);
    this.ensure(text.length * 2);
    const o = this.length;
    for (let i = 0; i < text.length; i += 1) {
      const unit = text.charCodeAt(i);
      this.buffer[o + i * 2] = unit & 0xff;
      this.buffer[o + i * 2 + 1] = (unit >>> 8) & 0xff;
    }
    this.length = o + text.length * 2;
  }

  toUint8Array() {
    return this.buffer.slice(0, this.length);
  }
}

/** Bounds-checked little-endian byte reader used by the APR1 scanner. */
export class ByteReader {
  constructor(bytes, errorFactory) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
    this.error = errorFactory;
  }

  get remaining() {
    return this.bytes.length - this.offset;
  }

  ensure(n, label) {
    if (!Number.isInteger(n) || n < 0 || this.offset + n > this.bytes.length) {
      throw this.error(`truncated ${label} at offset ${this.offset} (need ${n}, have ${this.remaining})`, {
        offset: this.offset,
        need: n,
        remaining: this.remaining,
        field: label,
      });
    }
  }

  u8(label) {
    this.ensure(1, label);
    const value = this.bytes[this.offset];
    this.offset += 1;
    return value;
  }

  u32(label) {
    this.ensure(4, label);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  f64(label) {
    this.ensure(8, label);
    const value = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return value;
  }

  skip(n, label) {
    this.ensure(n, label);
    this.offset += n;
  }

  ascii(n, label) {
    this.ensure(n, label);
    let text = '';
    for (let i = 0; i < n; i += 1) text += String.fromCharCode(this.bytes[this.offset + i]);
    this.offset += n;
    return text;
  }

  string(label) {
    const units = this.u32(`${label}.length`);
    if (units > 0x3fffffff) {
      throw this.error(`string length ${units} exceeds limit for ${label}`, { offset: this.offset - 4, field: label });
    }
    this.ensure(units * 2, label);
    let out = '';
    const base = this.offset;
    for (let i = 0; i < units; i += 1) {
      out += String.fromCharCode(this.bytes[base + i * 2] | (this.bytes[base + i * 2 + 1] << 8));
    }
    this.offset = base + units * 2;
    return out;
  }
}

export function f32FromBits(bits) {
  const scratch = new Float32Array(1);
  new Uint32Array(scratch.buffer)[0] = bits >>> 0;
  return scratch[0];
}

export function bitsFromF32(value) {
  const scratch = new Float32Array(1);
  scratch[0] = value;
  return new Uint32Array(scratch.buffer)[0] >>> 0;
}

export function u32ArraysEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
