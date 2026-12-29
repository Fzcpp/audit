/**
 * SharedArena: JS-side views/allocator protocol over one shared linear memory.
 *
 * The arena wraps a `WebAssembly.Memory`-like source (any object exposing a
 * live `.buffer` ArrayBuffer, optionally with `.grow` pages) or a fixed
 * `ArrayBuffer`. It is a bump allocator: `reserve`/`alloc*` carve byte ranges
 * off a single cursor, and every range is handed back as an opaque, frozen,
 * arena-branded reservation capability. Typed views (u8/u32/f32/f64) and the
 * little-endian helpers only operate on reservations this arena issued, and
 * every operation is fail-closed: invalid lengths, misaligned views,
 * out-of-bounds accesses, stale generations, foreign reservations, and
 * exhausted capacity throw `SharedArenaError` without moving the cursor,
 * partially writing, or silently clamping/coercing.
 *
 * Generations and growth:
 * - `reset()` and `rewind(mark)` start a new generation. Every reservation
 *   from an older generation is stale (`assertCurrent` throws, `isCurrent`
 *   returns false) and checkpoints are single-use.
 * - Growing the underlying memory (real `WebAssembly.Memory.grow` detaches
 *   the old buffer; mocks swap in a larger one) is detected by buffer
 *   identity/byteLength changes. `bufferEpoch` increments on each detected
 *   change. Growth preserves reservation offsets and contents, so
 *   reservations stay current across growth — but previously returned typed
 *   views may be detached/empty and must be recreated through the arena,
 *   which always builds views on the current buffer. A detected shrink is
 *   treated as detach damage: the arena becomes unusable and operations
 *   throw `DETACHED_BUFFER`.
 * - `reset`/`rewind` never zero memory; bytes are only overwritten by later
 *   reservations.
 *
 * Alignment: `reserve` aligns the cursor up to the requested power-of-two
 * alignment (default 8). Typed views additionally require the reservation
 * offset and length to be multiples of the element size; a reservation made
 * with a smaller alignment fails closed instead of producing a misaligned
 * view.
 *
 * Little-endian helpers read/write element-indexed values inside a
 * reservation through a `DataView` with an explicit little-endian flag, so
 * results do not depend on host endianness or typed-array coercion.
 * Standalone `read*LE`/`write*LE` helpers apply the same checks to any
 * ArrayBuffer/DataView/typed-array window.
 *
 * Pure JS only: no Node built-ins, no host DOM globals, LF endings.
 */

export const ARENA_PAGE_SIZE = 65536;
export const ARENA_MAX_ALIGN = 65536;

export const ARENA_ERROR = Object.freeze({
  INVALID_MEMORY: 'INVALID_MEMORY',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_ALIGNMENT: 'INVALID_ALIGNMENT',
  MISALIGNED: 'MISALIGNED',
  BOUNDS: 'BOUNDS',
  RANGE: 'RANGE',
  OUT_OF_MEMORY: 'OUT_OF_MEMORY',
  STALE_GENERATION: 'STALE_GENERATION',
  STALE_CHECKPOINT: 'STALE_CHECKPOINT',
  INVALID_CHECKPOINT: 'INVALID_CHECKPOINT',
  FOREIGN_RESERVATION: 'FOREIGN_RESERVATION',
  DETACHED_BUFFER: 'DETACHED_BUFFER',
  GROW_UNSUPPORTED: 'GROW_UNSUPPORTED',
  GROW_FAILED: 'GROW_FAILED',
});

export const ARENA_VIEW_BYTES = Object.freeze({
  u8: 1,
  u32: 4,
  f32: 4,
  f64: 8,
});

export class SharedArenaError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'SharedArenaError';
    this.code = code;
  }
}

function fail(code, message, options) {
  throw new SharedArenaError(code, message, options);
}

function isArrayBufferLike(value) {
  return (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
  );
}

function assertSafeInteger(value, label) {
  if (!Number.isSafeInteger(value)) {
    fail(ARENA_ERROR.INVALID_ARGUMENT, `${label} must be a safe integer, got ${String(value)}`);
  }
}

function assertNonNegativeSafeInteger(value, label) {
  assertSafeInteger(value, label);
  if (value < 0) {
    fail(ARENA_ERROR.INVALID_ARGUMENT, `${label} must be >= 0, got ${value}`);
  }
}

function assertAlignment(value, label = 'align') {
  assertSafeInteger(value, label);
  if (value < 1 || value > ARENA_MAX_ALIGN || (value & (value - 1)) !== 0) {
    fail(
      ARENA_ERROR.INVALID_ALIGNMENT,
      `${label} must be a power of two in [1, ${ARENA_MAX_ALIGN}], got ${value}`,
    );
  }
}

function alignUp(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0 ? value : value + (alignment - remainder);
}

function assertOptionsObject(options, label) {
  if (options === undefined) return {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    fail(ARENA_ERROR.INVALID_ARGUMENT, `${label} options must be an object`);
  }
  return options;
}

function validateUintValue(value, max, label) {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    fail(ARENA_ERROR.RANGE, `${label} must be an integer in [0, ${max}], got ${String(value)}`);
  }
}

function validateFloatValue(value, label) {
  if (typeof value !== 'number') {
    fail(ARENA_ERROR.INVALID_ARGUMENT, `${label} must be a number, got ${String(value)}`);
  }
}

function resolveWindow(input, label = 'buffer') {
  if (isArrayBufferLike(input)) {
    return { buffer: input, start: 0, length: input.byteLength };
  }
  if (input instanceof DataView) {
    return { buffer: input.buffer, start: input.byteOffset, length: input.byteLength };
  }
  if (ArrayBuffer.isView(input)) {
    return { buffer: input.buffer, start: input.byteOffset, length: input.byteLength };
  }
  fail(ARENA_ERROR.INVALID_ARGUMENT, `${label} must be an ArrayBuffer, DataView, or typed array`);
}

function windowDataView(input, byteOffset, size, label) {
  const win = resolveWindow(input, label);
  assertNonNegativeSafeInteger(byteOffset, 'byteOffset');
  if (byteOffset + size > win.length) {
    fail(
      ARENA_ERROR.BOUNDS,
      `${label} access of ${size} bytes at offset ${byteOffset} exceeds window length ${win.length}`,
    );
  }
  return new DataView(win.buffer, win.start + byteOffset, size);
}

export function readU8(input, byteOffset) {
  return windowDataView(input, byteOffset, 1, 'readU8').getUint8(0);
}

export function writeU8(input, byteOffset, value) {
  validateUintValue(value, 0xff, 'writeU8 value');
  windowDataView(input, byteOffset, 1, 'writeU8').setUint8(0, value);
}

export function readU16LE(input, byteOffset) {
  return windowDataView(input, byteOffset, 2, 'readU16LE').getUint16(0, true);
}

export function writeU16LE(input, byteOffset, value) {
  validateUintValue(value, 0xffff, 'writeU16LE value');
  windowDataView(input, byteOffset, 2, 'writeU16LE').setUint16(0, value, true);
}

export function readU32LE(input, byteOffset) {
  return windowDataView(input, byteOffset, 4, 'readU32LE').getUint32(0, true);
}

export function writeU32LE(input, byteOffset, value) {
  validateUintValue(value, 0xffffffff, 'writeU32LE value');
  windowDataView(input, byteOffset, 4, 'writeU32LE').setUint32(0, value, true);
}

export function readF32LE(input, byteOffset) {
  return windowDataView(input, byteOffset, 4, 'readF32LE').getFloat32(0, true);
}

export function writeF32LE(input, byteOffset, value) {
  validateFloatValue(value, 'writeF32LE value');
  windowDataView(input, byteOffset, 4, 'writeF32LE').setFloat32(0, value, true);
}

export function readF64LE(input, byteOffset) {
  return windowDataView(input, byteOffset, 8, 'readF64LE').getFloat64(0, true);
}

export function writeF64LE(input, byteOffset, value) {
  validateFloatValue(value, 'writeF64LE value');
  windowDataView(input, byteOffset, 8, 'writeF64LE').setFloat64(0, value, true);
}

export class SharedArena {
  #memory = null;
  #fixedBuffer = null;
  #bufferRef = null;
  #lastByteLength = 0;
  #baseOffset = 0;
  #limitBytes = null;
  #cursor = 0;
  #generation = 0;
  #bufferEpoch = 0;
  #detached = false;
  #reservations = new WeakSet();
  #checkpoints = new WeakSet();

  constructor(source, options) {
    const opts = assertOptionsObject(options, 'SharedArena');
    if (isArrayBufferLike(source)) {
      this.#fixedBuffer = source;
    } else if (
      source !== null &&
      typeof source === 'object' &&
      'buffer' in source &&
      isArrayBufferLike(source.buffer)
    ) {
      this.#memory = source;
    } else {
      fail(
        ARENA_ERROR.INVALID_MEMORY,
        'arena source must be an ArrayBuffer or a memory-like object with an ArrayBuffer .buffer',
      );
    }

    const baseOffset = opts.baseOffset === undefined ? 0 : opts.baseOffset;
    assertNonNegativeSafeInteger(baseOffset, 'baseOffset');
    this.#baseOffset = baseOffset;

    const buffer = this.#fixedBuffer ?? this.#memory.buffer;
    if (baseOffset > buffer.byteLength) {
      fail(
        ARENA_ERROR.INVALID_ARGUMENT,
        `baseOffset ${baseOffset} exceeds backing buffer length ${buffer.byteLength}`,
      );
    }
    if (opts.capacityBytes !== undefined) {
      assertNonNegativeSafeInteger(opts.capacityBytes, 'capacityBytes');
      if (baseOffset + opts.capacityBytes > buffer.byteLength) {
        fail(
          ARENA_ERROR.INVALID_ARGUMENT,
          `baseOffset + capacityBytes (${baseOffset + opts.capacityBytes}) exceeds backing buffer length ${buffer.byteLength}`,
        );
      }
      this.#limitBytes = baseOffset + opts.capacityBytes;
    }

    this.#bufferRef = buffer;
    this.#lastByteLength = buffer.byteLength;
    this.#cursor = baseOffset;
  }

  #readBuffer() {
    const buffer = this.#fixedBuffer ?? this.#memory.buffer;
    if (!isArrayBufferLike(buffer)) {
      fail(ARENA_ERROR.INVALID_MEMORY, 'memory-like source no longer exposes an ArrayBuffer .buffer');
    }
    return buffer;
  }

  #sync() {
    const buffer = this.#readBuffer();
    if (buffer !== this.#bufferRef || buffer.byteLength !== this.#lastByteLength) {
      this.#bufferEpoch += 1;
      if (buffer.byteLength < this.#lastByteLength) {
        this.#detached = true;
      }
      this.#bufferRef = buffer;
      this.#lastByteLength = buffer.byteLength;
    }
    return buffer;
  }

  #limit(buffer) {
    const carved = this.#limitBytes === null ? buffer.byteLength : this.#limitBytes;
    return Math.min(carved, buffer.byteLength);
  }

  #assertOperational(buffer) {
    if (this.#detached || buffer.byteLength < this.#baseOffset) {
      fail(ARENA_ERROR.DETACHED_BUFFER, 'backing buffer shrank or detached; arena is unusable');
    }
  }

  /** Detect underlying buffer identity/length changes; returns the epoch. */
  sync() {
    this.#sync();
    return this.#bufferEpoch;
  }

  get bufferEpoch() {
    return this.#sync(), this.#bufferEpoch;
  }

  get generation() {
    return this.#generation;
  }

  get baseOffset() {
    return this.#baseOffset;
  }

  /** Current backing buffer byteLength (fresh read). */
  get bufferByteLength() {
    return this.#sync().byteLength;
  }

  /** Absolute end offset of the usable window. */
  get limitBytes() {
    return this.#limit(this.#sync());
  }

  /** Usable byte capacity from baseOffset to the window limit. */
  get capacity() {
    const buffer = this.#sync();
    return Math.max(0, this.#limit(buffer) - this.#baseOffset);
  }

  /** Absolute cursor offset where the next reservation starts (pre-alignment). */
  get offset() {
    return this.#cursor;
  }

  get usedBytes() {
    return this.#cursor - this.#baseOffset;
  }

  get remainingBytes() {
    const buffer = this.#sync();
    return Math.max(0, this.#limit(buffer) - this.#cursor);
  }

  mark() {
    const buffer = this.#sync();
    this.#assertOperational(buffer);
    const checkpoint = Object.freeze({
      offset: this.#cursor,
      generation: this.#generation,
      bufferEpoch: this.#bufferEpoch,
    });
    this.#checkpoints.add(checkpoint);
    return checkpoint;
  }

  /**
   * Rewind to a checkpoint: moves the cursor back and starts a new
   * generation, invalidating every reservation and consuming the checkpoint.
   * Returns the new generation.
   */
  rewind(checkpoint) {
    if (checkpoint === null || typeof checkpoint !== 'object' || !this.#checkpoints.has(checkpoint)) {
      fail(ARENA_ERROR.INVALID_CHECKPOINT, 'checkpoint was not issued by this arena');
    }
    if (checkpoint.generation !== this.#generation) {
      fail(ARENA_ERROR.STALE_CHECKPOINT, 'checkpoint belongs to an older generation');
    }
    if (checkpoint.offset > this.#cursor) {
      fail(ARENA_ERROR.INVALID_CHECKPOINT, 'checkpoint offset is ahead of the cursor');
    }
    this.#cursor = checkpoint.offset;
    this.#generation += 1;
    return this.#generation;
  }

  /** Reset the cursor to baseOffset and start a new generation. Contents are not zeroed. */
  reset() {
    this.#cursor = this.#baseOffset;
    this.#generation += 1;
    return this.#generation;
  }

  #growToFit(endAbsolute) {
    const buffer = this.#sync();
    if (endAbsolute <= buffer.byteLength) return;
    const pages = Math.ceil((endAbsolute - buffer.byteLength) / ARENA_PAGE_SIZE);
    this.growByPages(pages);
  }

  growByPages(pages) {
    assertSafeInteger(pages, 'growByPages pages');
    if (pages < 1) {
      fail(ARENA_ERROR.INVALID_ARGUMENT, `growByPages pages must be >= 1, got ${pages}`);
    }
    this.#sync();
    if (this.#memory === null || typeof this.#memory.grow !== 'function') {
      fail(ARENA_ERROR.GROW_UNSUPPORTED, 'backing source does not support grow');
    }
    try {
      this.#memory.grow(pages);
    } catch (cause) {
      fail(ARENA_ERROR.GROW_FAILED, `memory.grow(${pages}) failed`, { cause });
    }
    const buffer = this.#sync();
    return buffer.byteLength;
  }

  /** Grow (if growable) until at least `minUsableBytes` are usable; returns bufferByteLength. */
  growToCapacity(minUsableBytes) {
    assertNonNegativeSafeInteger(minUsableBytes, 'minUsableBytes');
    if (this.#limitBytes !== null && minUsableBytes > this.#limitBytes - this.#baseOffset) {
      fail(
        ARENA_ERROR.INVALID_ARGUMENT,
        'minUsableBytes exceeds the fixed capacityBytes window; growth cannot extend it',
      );
    }
    const needed = this.#baseOffset + minUsableBytes;
    const buffer = this.#sync();
    if (needed <= buffer.byteLength) return buffer.byteLength;
    return this.growByPages(Math.ceil((needed - buffer.byteLength) / ARENA_PAGE_SIZE));
  }

  #reserveInternal(byteLength, align, grow) {
    let buffer = this.#sync();
    this.#assertOperational(buffer);
    const aligned = alignUp(this.#cursor, align);
    let end = aligned + byteLength;
    if (!Number.isSafeInteger(end)) {
      fail(ARENA_ERROR.INVALID_ARGUMENT, 'reservation end offset overflows the safe integer range');
    }
    if (end > this.#limit(buffer)) {
      if (!grow) {
        fail(
          ARENA_ERROR.OUT_OF_MEMORY,
          `reservation of ${byteLength} bytes at aligned offset ${aligned} exceeds limit ${this.#limit(buffer)}`,
        );
      }
      this.#growToFit(end);
      buffer = this.#sync();
      this.#assertOperational(buffer);
      if (end > this.#limit(buffer)) {
        fail(
          ARENA_ERROR.OUT_OF_MEMORY,
          `reservation of ${byteLength} bytes at aligned offset ${aligned} exceeds limit ${this.#limit(buffer)} after growth`,
        );
      }
    }
    const reservation = Object.freeze({
      offset: aligned,
      byteLength,
      generation: this.#generation,
      bufferEpoch: this.#bufferEpoch,
    });
    this.#reservations.add(reservation);
    this.#cursor = end;
    return reservation;
  }

  /**
   * Reserve `byteLength` bytes. Options: `align` (power of two, default 8),
   * `grow` (grow the backing memory to fit instead of failing, default false).
   * On failure the cursor is unchanged.
   */
  reserve(byteLength, options) {
    const opts = assertOptionsObject(options, 'reserve');
    assertNonNegativeSafeInteger(byteLength, 'byteLength');
    const align = opts.align === undefined ? 8 : opts.align;
    assertAlignment(align);
    return this.#reserveInternal(byteLength, align, opts.grow === true);
  }

  #alloc(kind, count, options) {
    const opts = assertOptionsObject(options, `alloc${kind}`);
    assertNonNegativeSafeInteger(count, 'count');
    const elemBytes = ARENA_VIEW_BYTES[kind];
    const byteLength = count * elemBytes;
    if (!Number.isSafeInteger(byteLength)) {
      fail(ARENA_ERROR.INVALID_ARGUMENT, `count * element size overflows for kind ${kind}`);
    }
    const align = opts.align === undefined ? elemBytes : opts.align;
    assertAlignment(align);
    const aligned = alignUp(this.#cursor, align);
    if (aligned % elemBytes !== 0) {
      fail(
        ARENA_ERROR.MISALIGNED,
        `aligned offset ${aligned} is not a multiple of the ${elemBytes}-byte element size for kind ${kind}`,
      );
    }
    const reservation = this.#reserveInternal(byteLength, align, opts.grow === true);
    const view = this.#makeView(this.#sync(), reservation, kind);
    return Object.freeze({
      reservation,
      view,
      kind,
      offset: reservation.offset,
      byteLength: reservation.byteLength,
      count,
      generation: reservation.generation,
    });
  }

  #makeView(buffer, reservation, kind) {
    const elemBytes = ARENA_VIEW_BYTES[kind];
    if (reservation.offset % elemBytes !== 0 || reservation.byteLength % elemBytes !== 0) {
      fail(
        ARENA_ERROR.MISALIGNED,
        `reservation [${reservation.offset}, +${reservation.byteLength}) is not ${elemBytes}-byte aligned for kind ${kind}`,
      );
    }
    const count = reservation.byteLength / elemBytes;
    switch (kind) {
      case 'u8':
        return new Uint8Array(buffer, reservation.offset, count);
      case 'u32':
        return new Uint32Array(buffer, reservation.offset, count);
      case 'f32':
        return new Float32Array(buffer, reservation.offset, count);
      case 'f64':
        return new Float64Array(buffer, reservation.offset, count);
      default:
        fail(ARENA_ERROR.INVALID_ARGUMENT, `unknown view kind ${String(kind)}`);
    }
  }

  /**
   * Validate a reservation capability. Throws FOREIGN_RESERVATION for values
   * this arena did not issue (including spread copies), STALE_GENERATION
   * after reset/rewind, BOUNDS when the range no longer fits the window, and
   * DETACHED_BUFFER after a detected shrink. Returns the reservation.
   */
  assertCurrent(reservation) {
    const buffer = this.#sync();
    this.#assertOperational(buffer);
    if (
      reservation === null ||
      typeof reservation !== 'object' ||
      !this.#reservations.has(reservation)
    ) {
      fail(ARENA_ERROR.FOREIGN_RESERVATION, 'reservation was not issued by this arena');
    }
    if (reservation.generation !== this.#generation) {
      fail(
        ARENA_ERROR.STALE_GENERATION,
        `reservation generation ${reservation.generation} is stale (current ${this.#generation})`,
      );
    }
    if (
      reservation.offset < this.#baseOffset ||
      reservation.offset + reservation.byteLength > this.#limit(buffer)
    ) {
      fail(ARENA_ERROR.BOUNDS, 'reservation range exceeds the current usable window');
    }
    return reservation;
  }

  /** Boolean predicate form of assertCurrent; never throws. */
  isCurrent(reservation) {
    try {
      this.assertCurrent(reservation);
      return true;
    } catch {
      return false;
    }
  }

  /** Fresh typed view over an existing reservation, bound to the current buffer. */
  view(reservation, kind) {
    if (!Object.prototype.hasOwnProperty.call(ARENA_VIEW_BYTES, kind)) {
      fail(ARENA_ERROR.INVALID_ARGUMENT, `unknown view kind ${String(kind)} (expected u8|u32|f32|f64)`);
    }
    this.assertCurrent(reservation);
    return this.#makeView(this.#sync(), reservation, kind);
  }

  u8View(reservation) {
    return this.view(reservation, 'u8');
  }

  u32View(reservation) {
    return this.view(reservation, 'u32');
  }

  f32View(reservation) {
    return this.view(reservation, 'f32');
  }

  f64View(reservation) {
    return this.view(reservation, 'f64');
  }

  dataView(reservation) {
    this.assertCurrent(reservation);
    const buffer = this.#sync();
    return new DataView(buffer, reservation.offset, reservation.byteLength);
  }

  allocU8(count, options) {
    return this.#alloc('u8', count, options);
  }

  allocU32(count, options) {
    return this.#alloc('u32', count, options);
  }

  allocF32(count, options) {
    return this.#alloc('f32', count, options);
  }

  allocF64(count, options) {
    return this.#alloc('f64', count, options);
  }

  #elementOffset(reservation, index, elemBytes, label) {
    this.assertCurrent(reservation);
    assertNonNegativeSafeInteger(index, 'index');
    const byteOff = index * elemBytes;
    if (!Number.isSafeInteger(byteOff) || byteOff + elemBytes > reservation.byteLength) {
      fail(
        ARENA_ERROR.BOUNDS,
        `${label} index ${index} (${elemBytes} bytes) exceeds reservation length ${reservation.byteLength}`,
      );
    }
    return reservation.offset + byteOff;
  }

  #reservationDataView(reservation, index, elemBytes, label) {
    const absolute = this.#elementOffset(reservation, index, elemBytes, label);
    return new DataView(this.#sync(), absolute, elemBytes);
  }

  readU8(reservation, index) {
    return this.#reservationDataView(reservation, index, 1, 'readU8').getUint8(0);
  }

  writeU8(reservation, index, value) {
    validateUintValue(value, 0xff, 'writeU8 value');
    this.#reservationDataView(reservation, index, 1, 'writeU8').setUint8(0, value);
  }

  readU16LE(reservation, index) {
    return this.#reservationDataView(reservation, index, 2, 'readU16LE').getUint16(0, true);
  }

  writeU16LE(reservation, index, value) {
    validateUintValue(value, 0xffff, 'writeU16LE value');
    this.#reservationDataView(reservation, index, 2, 'writeU16LE').setUint16(0, value, true);
  }

  readU32LE(reservation, index) {
    return this.#reservationDataView(reservation, index, 4, 'readU32LE').getUint32(0, true);
  }

  writeU32LE(reservation, index, value) {
    validateUintValue(value, 0xffffffff, 'writeU32LE value');
    this.#reservationDataView(reservation, index, 4, 'writeU32LE').setUint32(0, value, true);
  }

  readF32LE(reservation, index) {
    return this.#reservationDataView(reservation, index, 4, 'readF32LE').getFloat32(0, true);
  }

  writeF32LE(reservation, index, value) {
    validateFloatValue(value, 'writeF32LE value');
    this.#reservationDataView(reservation, index, 4, 'writeF32LE').setFloat32(0, value, true);
  }

  readF64LE(reservation, index) {
    return this.#reservationDataView(reservation, index, 8, 'readF64LE').getFloat64(0, true);
  }

  writeF64LE(reservation, index, value) {
    validateFloatValue(value, 'writeF64LE value');
    this.#reservationDataView(reservation, index, 8, 'writeF64LE').setFloat64(0, value, true);
  }
}

export function createSharedArena(source, options) {
  return new SharedArena(source, options);
}
