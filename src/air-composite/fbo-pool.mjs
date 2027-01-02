import { RenderContractError } from '../air-contracts/scene-validate.mjs';
import {
  readTrackedActiveTexture,
  readTrackedConstantParameter,
  readTrackedDrawFramebuffer,
  readTrackedReadFramebuffer,
  readTrackedRenderbuffer,
  readTrackedTextureBinding,
  readTrackedViewport,
} from './gl-state-tracker.mjs';
const GL_ENUM_DEFAULTS = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  TEXTURE_BINDING_2D: 0x8069,
  LINEAR: 0x2601,
  CLAMP_TO_EDGE: 0x812f,
  RGBA8: 0x8058,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  COLOR_ATTACHMENT0: 0x8ce0,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  DEPTH24_STENCIL8: 0x88f0,
  DEPTH32F_STENCIL8: 0x8f03,
  RGBA16F: 0x881a,
  RGBA32F: 0x8814,
  HALF_FLOAT: 0x140b,
  FLOAT: 0x1406,
  DEPTH_STENCIL_ATTACHMENT: 0x821a,
  VIEWPORT: 0x0ba2,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE0: 0x84c0,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  STENCIL_BUFFER_BIT: 0x0400,
});

// Cache a key only when gl has an OWN non-accessor, non-writable,
// non-configurable data property (an immutable constant). Mutable mock
// contexts keep reading gl[key] on every call, so a changed mock constant is
// never stale.
const GL_ENUM_CACHE = new WeakMap();
const GL_ENUM_DIRECT = Object.freeze({});

function readEnumDirectly(gl, key) {
  const value = gl[key];
  return value === undefined || value === null ? GL_ENUM_DEFAULTS[key] : value;
}

function immutableEnumValue(gl, key) {
  const desc = Object.getOwnPropertyDescriptor(gl, key);
  if (desc !== undefined && desc.get === undefined && desc.set === undefined
    && desc.writable === false && desc.configurable === false
    && desc.value !== undefined && desc.value !== null) {
    return desc.value;
  }
  return undefined;
}

function enumOf(gl, key) {
  if (gl === null || gl === undefined) return GL_ENUM_DEFAULTS[key];
  const kind = typeof gl;
  if (kind !== 'object' && kind !== 'function') return readEnumDirectly(gl, key);
  let table = GL_ENUM_CACHE.get(gl);
  if (table !== undefined) {
    const hit = table[key];
    if (hit !== undefined) return hit === GL_ENUM_DIRECT ? readEnumDirectly(gl, key) : hit;
  } else {
    table = Object.create(null);
    GL_ENUM_CACHE.set(gl, table);
  }
  const immutable = immutableEnumValue(gl, key);
  if (immutable !== undefined) {
    table[key] = immutable;
    return immutable;
  }
  table[key] = GL_ENUM_DIRECT;
  return readEnumDirectly(gl, key);
}

function poolFailError(code, reason, cause) {
  const err = new RenderContractError([{
    index: null,
    nodeId: null,
    field: 'fbo-pool',
    reason: String(reason),
    valueSummary: code,
  }], 1);
  err.code = code;
  err.message = `createFboPool: ${reason}`;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function queryParameter(gl, pname) {
  if (pname === undefined || pname === null) {
    throw poolFailError('FBO_POOL_GL_ENUM_MISSING', `missing GL enum value for parameter query ${String(pname)}`);
  }
  return readTrackedConstantParameter(gl, pname);
}

export const FBO_COLOR_BYTES_PER_PIXEL = 4;
export const FBO_DEPTH_STENCIL_BYTES_PER_PIXEL = 4;
export const FBO_DEFAULT_BUCKET_SIZE = 32;
export const FBO_DEFAULT_MAX_SLOTS = 64;
export const FBO_DEFAULT_MAX_BYTES = 256 * 1024 * 1024;

const COLOR_FORMATS = new Map([
  ['rgba8', Object.freeze({ key: 'rgba8', internalFormat: 'RGBA8', format: 'RGBA', type: 'UNSIGNED_BYTE', bytesPerPixel: 4 })],
  ['rgba16f', Object.freeze({ key: 'rgba16f', internalFormat: 'RGBA16F', format: 'RGBA', type: 'HALF_FLOAT', bytesPerPixel: 8 })],
  ['rgba32f', Object.freeze({ key: 'rgba32f', internalFormat: 'RGBA32F', format: 'RGBA', type: 'FLOAT', bytesPerPixel: 16 })],
]);

const DEPTH_FORMATS = new Map([
  ['depth24stencil8', Object.freeze({ key: 'depth24stencil8', internalFormat: 'DEPTH24_STENCIL8', bytesPerPixel: 4 })],
  ['depth32fstencil8', Object.freeze({ key: 'depth32fstencil8', internalFormat: 'DEPTH32F_STENCIL8', bytesPerPixel: 8 })],
]);

export const FBO_COLOR_FORMATS = Object.freeze(['rgba8', 'rgba16f', 'rgba32f']);
export const FBO_DEPTH_FORMATS = Object.freeze(['depth24_stencil8', 'depth32f_stencil8']);

function normalizeFormatName(value, label) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new TypeError(`createFboPool: ${label} must be a string, got ${typeof value}`);
  }
  return value.trim().toLowerCase().replace(/[_-]/g, '');
}

function isResolvedFormatObject(value) {
  return Boolean(value && typeof value === 'object' && typeof value.key === 'string'
    && 'internalFormat' in value && 'bytesPerPixel' in value);
}

function resolveColorFormat(options, defaultFormat) {
  const raw = options.format !== undefined ? options.format
    : options.colorFormat !== undefined ? options.colorFormat
    : options.internalFormat !== undefined ? options.internalFormat
    : defaultFormat;
  if (isResolvedFormatObject(raw)) return raw;
  if (typeof raw === 'string') {
    const direct = COLOR_FORMATS.get(raw);
    if (direct !== undefined) return direct;
  }
  if (raw !== undefined && raw !== null && typeof raw === 'number') {
    if (raw === GL_ENUM_DEFAULTS.RGBA8) return COLOR_FORMATS.get('rgba8');
    // Numeric GL enums for other formats are resolved against the live context in createSlot.
    return Object.freeze({ key: `enum:${raw}`, internalFormat: raw, format: 'RGBA', type: 'UNSIGNED_BYTE', bytesPerPixel: 4, enumValue: raw });
  }
  const name = normalizeFormatName(raw, 'format');
  const hit = COLOR_FORMATS.get(name);
  if (!hit) {
    throw new RangeError(`createFboPool: unsupported color format ${String(raw)}; expected one of ${FBO_COLOR_FORMATS.join(', ')} (or a numeric RGBA8 enum)`);
  }
  return hit;
}

function resolveDepthFormat(options, defaultFormat, needDepth) {
  const raw = options.depthFormat !== undefined ? options.depthFormat
    : options.depthInternalFormat !== undefined ? options.depthInternalFormat
    : defaultFormat;
  if (!needDepth && (raw === undefined || raw === null || raw === '')) return null;
  if (isResolvedFormatObject(raw)) return raw;
  if (typeof raw === 'string') {
    const direct = DEPTH_FORMATS.get(raw);
    if (direct !== undefined) return direct;
  }
  if (raw !== undefined && raw !== null && typeof raw === 'number') {
    if (raw === GL_ENUM_DEFAULTS.DEPTH24_STENCIL8) return DEPTH_FORMATS.get('depth24stencil8');
    return Object.freeze({ key: `enum:${raw}`, internalFormat: raw, bytesPerPixel: 4, enumValue: raw });
  }
  const name = normalizeFormatName(raw === undefined || raw === null ? 'depth24stencil8' : raw, 'depthFormat');
  const hit = DEPTH_FORMATS.get(name);
  if (!hit) {
    throw new RangeError(`createFboPool: unsupported depth format ${String(raw)}; expected one of ${FBO_DEPTH_FORMATS.join(', ')}`);
  }
  return hit;
}

function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function assertNonNegativeCap(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`createFboPool: ${label} must be a non-negative finite number or undefined, got ${String(value)}`);
  }
  return Math.floor(value);
}

export function createFboPool(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createFboPool: options object is required');
  }
  const { gl } = options;
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw new TypeError('createFboPool: gl context is required');
  }
  for (const method of [
    'createFramebuffer', 'createTexture', 'bindFramebuffer', 'bindTexture', 'framebufferTexture2D',
    'deleteFramebuffer', 'deleteTexture', 'bindRenderbuffer', 'deleteRenderbuffer',
    'texParameteri', 'renderbufferStorage', 'framebufferRenderbuffer', 'checkFramebufferStatus',
    'getParameter',
  ]) {
    if (typeof gl[method] !== 'function') {
      throw poolFailError('FBO_POOL_GL_METHOD_MISSING', `gl.${method} is required`);
    }
  }
  if (typeof gl.texStorage2D !== 'function' && typeof gl.texImage2D !== 'function') {
    throw poolFailError('FBO_POOL_GL_METHOD_MISSING', 'gl.texStorage2D or gl.texImage2D is required');
  }

  let maxWidth = options.maxWidth === undefined ? 4096 : options.maxWidth;
  let maxHeight = options.maxHeight === undefined ? 4096 : options.maxHeight;
  assertPositiveDimension(maxWidth, 'maxWidth');
  assertPositiveDimension(maxHeight, 'maxHeight');
  maxWidth = Math.floor(maxWidth);
  maxHeight = Math.floor(maxHeight);

  const bucketSize = options.bucketSize === undefined ? FBO_DEFAULT_BUCKET_SIZE : options.bucketSize;
  if (!Number.isInteger(bucketSize) || bucketSize < 1) {
    throw new RangeError(`createFboPool: bucketSize must be a positive integer, got ${String(bucketSize)}`);
  }

  const defaultColorFormat = resolveColorFormat(options, 'rgba8');
  const defaultDepthFormat = resolveDepthFormat(options, 'depth24stencil8', true);
  const maxSlots = assertNonNegativeCap(
    options.maxSlots !== undefined ? options.maxSlots : options.maxIdleSlots,
    'maxSlots',
  ) ?? FBO_DEFAULT_MAX_SLOTS;
  const maxBytes = assertNonNegativeCap(
    options.maxBytes !== undefined ? options.maxBytes : options.maxTotalBytes,
    'maxBytes',
  ) ?? FBO_DEFAULT_MAX_BYTES;
  const clearOnAcquire = options.clearOnAcquire !== undefined ? Boolean(options.clearOnAcquire) : false;

  const slotsByKey = new Map();
  const handleSlots = new WeakMap();
  let nextSlotId = 1;
  let allocatedCount = 0;
  let inUseCount = 0;
  let peakInUse = 0;
  let allocationCount = 0;
  let reuseCount = 0;
  let totalBytes = 0;
  let trackedDrawFramebuffer = null;
  let trackedReadFramebuffer = null;
  let trackedRenderbuffer = null;
  let trackedTexture = null;
  let trackedViewport = null;
  let disposed = false;

  function getBoundDrawFramebuffer() {
    const tracked = readTrackedDrawFramebuffer(gl);
    if (tracked !== undefined) return tracked;
    const value = queryParameter(gl, enumOf(gl, 'DRAW_FRAMEBUFFER_BINDING'));
    return value === undefined || value === null ? null : value;
  }

  function getBoundReadFramebuffer() {
    const tracked = readTrackedReadFramebuffer(gl);
    if (tracked !== undefined) return tracked;
    const value = queryParameter(gl, enumOf(gl, 'READ_FRAMEBUFFER_BINDING'));
    return value === undefined || value === null ? null : value;
  }

  function getBoundRenderbuffer() {
    const tracked = readTrackedRenderbuffer(gl);
    if (tracked !== undefined) return tracked;
    const value = queryParameter(gl, enumOf(gl, 'RENDERBUFFER_BINDING'));
    return value === undefined || value === null ? null : value;
  }

  function getBoundTexture() {
    const tracked = readTrackedTextureBinding(gl, readTrackedActiveTexture(gl));
    if (tracked !== undefined) return tracked;
    const value = queryParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
    return value === undefined || value === null ? null : value;
  }

  function getViewport() {
    const raw = readTrackedViewport(gl);
    const source = raw && typeof raw.length === 'number' && raw.length >= 4
      ? raw
      : queryParameter(gl, enumOf(gl, 'VIEWPORT'));
    if (!source || typeof source.length !== 'number' || source.length < 4) {
      throw poolFailError('FBO_POOL_GL_STATE_INVALID', 'GL viewport query returned no 4-component value');
    }
    const x = Number(source[0]);
    const y = Number(source[1]);
    const w = Number(source[2]);
    const h = Number(source[3]);
    const cur = trackedViewport;
    if (cur && cur[0] === x && cur[1] === y && cur[2] === w && cur[3] === h) return cur;
    trackedViewport = [x, y, w, h];
    return trackedViewport;
  }

  function restoreFramebuffers(prevDraw, prevRead) {
    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
    const drawValue = prevDraw === undefined || prevDraw === null ? null : prevDraw;
    const readValue = prevRead === undefined || prevRead === null ? null : prevRead;
    gl.bindFramebuffer(drawTarget, drawValue);
    trackedDrawFramebuffer = drawValue;
    const tracked = readTrackedReadFramebuffer(gl);
    if (tracked !== readValue) {
      gl.bindFramebuffer(readTarget, readValue);
    }
    trackedReadFramebuffer = readValue;
  }

  function restoreRenderbuffer(prevRb) {
    const value = prevRb === undefined || prevRb === null ? null : prevRb;
    gl.bindRenderbuffer(enumOf(gl, 'RENDERBUFFER'), value);
    trackedRenderbuffer = value;
  }

  function restoreTexture(prevTex) {
    const value = prevTex === undefined || prevTex === null ? null : prevTex;
    gl.bindTexture(enumOf(gl, 'TEXTURE_2D'), value);
    trackedTexture = value;
  }

  function unbindFramebufferIfBound(framebuffer) {
    if (!framebuffer) return;
    if (getBoundDrawFramebuffer() === framebuffer) {
      gl.bindFramebuffer(enumOf(gl, 'DRAW_FRAMEBUFFER'), null);
      trackedDrawFramebuffer = null;
    }
    if (getBoundReadFramebuffer() === framebuffer) {
      gl.bindFramebuffer(enumOf(gl, 'READ_FRAMEBUFFER'), null);
      trackedReadFramebuffer = null;
    }
  }

  function unbindTextureIfBound(texture) {
    if (!texture) return;
    if (getBoundTexture() === texture) restoreTexture(null);
  }

  function unbindRenderbufferIfBound(renderbuffer) {
    if (!renderbuffer) return;
    if (getBoundRenderbuffer() === renderbuffer) restoreRenderbuffer(null);
  }

  // M789: memoize bucket key strings in a direct-mapped cache so repeated
  // per-group acquires reuse the interned key instead of allocating one per lookup.
  const bucketKeyCache = [];
  for (let i = 0; i < 16; i += 1) {
    bucketKeyCache.push({ bw: 0, bh: 0, colorKey: '', depthKey: null, key: '' });
  }

  function hashKeyText(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    }
    return h;
  }

  function bucketKey(bw, bh, colorFormat, depthFormat) {
    const colorKey = colorFormat.key;
    const depthKey = depthFormat ? depthFormat.key : null;
    let h = Math.imul(bw, 73856093) ^ Math.imul(bh, 19349663) ^ hashKeyText(colorKey);
    if (depthKey !== null) h = (h ^ Math.imul(hashKeyText(depthKey), 31)) | 0;
    const entry = bucketKeyCache[((h >>> 0) ^ (h >>> 16)) & 15];
    if (entry.bw === bw && entry.bh === bh && entry.colorKey === colorKey && entry.depthKey === depthKey) {
      return entry.key;
    }
    const key = `${bw}x${bh}:${colorKey}:${depthKey === null ? 'none' : depthKey}`;
    entry.bw = bw;
    entry.bh = bh;
    entry.colorKey = colorKey;
    entry.depthKey = depthKey;
    entry.key = key;
    return key;
  }

  function colorInternalFormat(fmt) {
    return fmt.enumValue !== undefined ? fmt.enumValue : enumOf(gl, fmt.internalFormat);
  }

  function colorFormatEnum(fmt) {
    return fmt.enumValue !== undefined ? enumOf(gl, 'RGBA') : enumOf(gl, fmt.format);
  }

  function colorTypeEnum(fmt) {
    return fmt.enumValue !== undefined ? enumOf(gl, 'UNSIGNED_BYTE') : enumOf(gl, fmt.type);
  }

  function depthInternalFormat(fmt) {
    return fmt.enumValue !== undefined ? fmt.enumValue : enumOf(gl, fmt.internalFormat);
  }

  function slotBytes(bw, bh, colorFormat, depthFormat) {
    const pixels = bw * bh;
    return pixels * colorFormat.bytesPerPixel + (depthFormat ? pixels * depthFormat.bytesPerPixel : 0);
  }

  function computeBucket(width, height) {
    const bw = Math.min(maxWidth, Math.ceil(width / bucketSize) * bucketSize);
    const bh = Math.min(maxHeight, Math.ceil(height / bucketSize) * bucketSize);
    return { width: Math.max(1, bw), height: Math.max(1, bh) };
  }

  function createSlot(bw, bh, colorFormat, depthFormat, reqW, reqH) {
    const withDepthStencil = Boolean(depthFormat);
    const prevDraw = getBoundDrawFramebuffer();
    const prevRead = getBoundReadFramebuffer();
    const prevRb = getBoundRenderbuffer();
    const prevTex = getBoundTexture();
    const prevViewport = getViewport();
    const textureTarget = enumOf(gl, 'TEXTURE_2D');
    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const renderbufferTarget = enumOf(gl, 'RENDERBUFFER');

    let framebuffer = null;
    let texture = null;
    let renderbuffer = null;

    try {
      framebuffer = gl.createFramebuffer();
      if (!framebuffer) {
        throw poolFailError('FBO_POOL_CREATE_FRAMEBUFFER_NULL', 'gl.createFramebuffer returned null');
      }
      texture = gl.createTexture();
      if (!texture) {
        throw poolFailError('FBO_POOL_CREATE_TEXTURE_NULL', 'gl.createTexture returned null');
      }
      gl.bindTexture(textureTarget, texture);
      trackedTexture = texture;
      gl.texParameteri(textureTarget, enumOf(gl, 'TEXTURE_MIN_FILTER'), enumOf(gl, 'LINEAR'));
      gl.texParameteri(textureTarget, enumOf(gl, 'TEXTURE_MAG_FILTER'), enumOf(gl, 'LINEAR'));
      gl.texParameteri(textureTarget, enumOf(gl, 'TEXTURE_WRAP_S'), enumOf(gl, 'CLAMP_TO_EDGE'));
      gl.texParameteri(textureTarget, enumOf(gl, 'TEXTURE_WRAP_T'), enumOf(gl, 'CLAMP_TO_EDGE'));
      if (typeof gl.texStorage2D === 'function') {
        gl.texStorage2D(textureTarget, 1, colorInternalFormat(colorFormat), bw, bh);
      } else {
        gl.texImage2D(textureTarget, 0, colorInternalFormat(colorFormat), bw, bh, 0, colorFormatEnum(colorFormat), colorTypeEnum(colorFormat), null);
      }

      gl.bindFramebuffer(drawTarget, framebuffer);
      trackedDrawFramebuffer = framebuffer;
      gl.framebufferTexture2D(drawTarget, enumOf(gl, 'COLOR_ATTACHMENT0'), textureTarget, texture, 0);
      if (typeof gl.drawBuffers === 'function') {
        gl.drawBuffers([enumOf(gl, 'COLOR_ATTACHMENT0')]);
      }

      if (withDepthStencil) {
        if (typeof gl.createRenderbuffer !== 'function') {
          throw poolFailError('FBO_POOL_GL_METHOD_MISSING', 'needDepth requires gl.createRenderbuffer');
        }
        renderbuffer = gl.createRenderbuffer();
        if (!renderbuffer) {
          throw poolFailError('FBO_POOL_CREATE_RENDERBUFFER_NULL', 'gl.createRenderbuffer returned null');
        }
        gl.bindRenderbuffer(renderbufferTarget, renderbuffer);
        trackedRenderbuffer = renderbuffer;
        gl.renderbufferStorage(renderbufferTarget, depthInternalFormat(depthFormat), bw, bh);
        gl.framebufferRenderbuffer(
          drawTarget,
          enumOf(gl, 'DEPTH_STENCIL_ATTACHMENT'),
          renderbufferTarget,
          renderbuffer,
        );
      }

      const status = gl.checkFramebufferStatus(drawTarget);
      if (status !== enumOf(gl, 'FRAMEBUFFER_COMPLETE')) {
        throw poolFailError(
          'FBO_POOL_FRAMEBUFFER_INCOMPLETE',
          `framebuffer incomplete (status=0x${Number(status).toString(16)})`,
        );
      }
    } catch (err) {
      if (renderbuffer) {
        gl.bindRenderbuffer(renderbufferTarget, null);
        gl.deleteRenderbuffer(renderbuffer);
      }
      if (texture) {
        gl.bindTexture(textureTarget, null);
        gl.deleteTexture(texture);
      }
      if (framebuffer) {
        gl.bindFramebuffer(drawTarget, null);
        gl.deleteFramebuffer(framebuffer);
      }
      restoreRenderbuffer(prevRb);
      restoreTexture(prevTex);
      restoreFramebuffers(prevDraw, prevRead);
      if (prevViewport && typeof gl.viewport === 'function') {
        gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
        trackedViewport = prevViewport;
      }
      if (err instanceof RenderContractError) throw err;
      throw poolFailError('FBO_POOL_ALLOC_FAILED', `createSlot failed: ${err && err.message ? err.message : String(err)}`, err);
    }

    restoreRenderbuffer(prevRb);
    restoreTexture(prevTex);
    restoreFramebuffers(prevDraw, prevRead);
    if (prevViewport && typeof gl.viewport === 'function') {
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      trackedViewport = prevViewport;
    }

    const slotId = nextSlotId++;
    const slot = {
      handle: null,
      slotId,
      framebuffer,
      texture,
      renderbuffer,
      width: bw,
      height: bh,
      colorFormat,
      depthFormat,
      depthStencil: Boolean(withDepthStencil),
      bytes: slotBytes(bw, bh, colorFormat, depthFormat),
      inUse: false,
      retired: false,
      destroyed: false,
      lastUsed: 0,
      requestedWidth: reqW,
      requestedHeight: reqH,
    };
    allocationCount += 1;
    return slot;
  }

  function destroySlot(slot) {
    if (slot.destroyed) return;
    const wasInUse = slot.inUse;
    slot.inUse = false;
    if (wasInUse) inUseCount -= 1;
    // Unbind before deleting so the pool's tracked state never points at a deleted
    // object and no later restore path can rebind one.
    unbindFramebufferIfBound(slot.framebuffer);
    unbindRenderbufferIfBound(slot.renderbuffer);
    unbindTextureIfBound(slot.texture);
    try {
      gl.deleteFramebuffer(slot.framebuffer);
      gl.deleteTexture(slot.texture);
      if (slot.renderbuffer) gl.deleteRenderbuffer(slot.renderbuffer);
    } catch (err) {
      throw poolFailError('FBO_POOL_DELETE_FAILED', `destroySlot delete failed: ${err && err.message ? err.message : String(err)}`, err);
    } finally {
      slot.destroyed = true;
      const key = bucketKey(slot.width, slot.height, slot.colorFormat, slot.depthFormat);
      const list = slotsByKey.get(key);
      if (list) {
        const idx = list.indexOf(slot);
        if (idx !== -1) list.splice(idx, 1);
        if (list.length === 0) slotsByKey.delete(key);
      }
      allocatedCount -= 1;
      totalBytes -= slot.bytes;
      if (slot.handle) handleSlots.delete(slot.handle);
    }
  }

  function evictIdleSlot(excludeSlot) {
    const candidates = [];
    for (const list of slotsByKey.values()) {
      for (const slot of list) {
        if (!slot.inUse && !slot.destroyed && slot !== excludeSlot) candidates.push(slot);
      }
    }
    if (candidates.length === 0) return false;
    candidates.sort((x, y) => x.lastUsed - y.lastUsed);
    destroySlot(candidates[0]);
    return true;
  }

  // Caps bound idle retention: in-use working set may exceed them transiently
  // (callers own concurrency), but released slots are evicted LRU-first so a
  // sweep of distinct sizes cannot grow the pool without bound.
  function pruneIdleCaps(incomingBytes = 0) {
    let guard = 0;
    while (guard < 10000) {
      guard += 1;
      const overSlots = maxSlots > 0 && allocatedCount + (incomingBytes ? 1 : 0) > maxSlots;
      const overBytes = maxBytes > 0 && totalBytes + incomingBytes > maxBytes;
      if (!overSlots && !overBytes) return;
      if (!evictIdleSlot(null)) return;
    }
  }

  let useCounter = 0;

  function touchSlot(slot) {
    useCounter += 1;
    slot.lastUsed = useCounter;
  }

  function makeLease(slot, reqW, reqH) {
    return Object.freeze({
      framebuffer: slot.framebuffer,
      texture: slot.texture,
      width: slot.width,
      height: slot.height,
      slotId: slot.slotId,
      requestedWidth: reqW,
      requestedHeight: reqH,
      depthStencil: slot.depthStencil,
      format: slot.colorFormat.key,
      internalFormat: colorInternalFormat(slot.colorFormat),
      depthFormat: slot.depthFormat ? slot.depthFormat.key : null,
      depthInternalFormat: slot.depthFormat ? depthInternalFormat(slot.depthFormat) : null,
    });
  }

  function clearSlot(slot) {
    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const prevDraw = getBoundDrawFramebuffer();
    const prevRead = getBoundReadFramebuffer();
    const prevViewport = getViewport();
    try {
      gl.bindFramebuffer(drawTarget, slot.framebuffer);
      trackedDrawFramebuffer = slot.framebuffer;
      if (typeof gl.viewport === 'function') {
        gl.viewport(0, 0, slot.requestedWidth, slot.requestedHeight);
        trackedViewport = [0, 0, slot.requestedWidth, slot.requestedHeight];
      }
      let mask = enumOf(gl, 'COLOR_BUFFER_BIT');
      if (slot.depthFormat) {
        mask |= enumOf(gl, 'DEPTH_BUFFER_BIT');
        mask |= enumOf(gl, 'STENCIL_BUFFER_BIT');
      }
      if (typeof gl.clear !== 'function') {
        throw poolFailError('FBO_POOL_GL_METHOD_MISSING', 'clearOnAcquire requires gl.clear');
      }
      gl.clear(mask);
    } finally {
      gl.bindFramebuffer(drawTarget, prevDraw === undefined || prevDraw === null ? null : prevDraw);
      trackedDrawFramebuffer = prevDraw === undefined || prevDraw === null ? null : prevDraw;
      gl.bindFramebuffer(enumOf(gl, 'READ_FRAMEBUFFER'), prevRead === undefined || prevRead === null ? null : prevRead);
      trackedReadFramebuffer = prevRead === undefined || prevRead === null ? null : prevRead;
      if (prevViewport && typeof gl.viewport === 'function') {
        gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
        trackedViewport = prevViewport;
      }
    }
  }

  function assertNotDisposed(action) {
    if (disposed) throw new Error(`fboPool.${action}: pool has been disposed`);
  }

  function acquire(request = {}) {
    assertNotDisposed('acquire');
    if (!request || typeof request !== 'object') {
      throw new TypeError('fboPool.acquire: options object is required');
    }
    const { width, height, needDepth = false } = request;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new RangeError(`fboPool.acquire: width and height must be positive finite numbers, got ${String(width)}x${String(height)}`);
    }
    const reqW = Math.ceil(width);
    const reqH = Math.ceil(height);
    if (reqW > maxWidth || reqH > maxHeight) {
      throw new RangeError(`fboPool.acquire: requested ${reqW}x${reqH} exceeds pool max ${maxWidth}x${maxHeight}`);
    }
    const colorFormat = resolveColorFormat(request, defaultColorFormat);
    const depthFormat = Boolean(needDepth) ? resolveDepthFormat(request, defaultDepthFormat, true) : null;
    const bw = Math.max(1, Math.min(maxWidth, Math.ceil(reqW / bucketSize) * bucketSize));
    const bh = Math.max(1, Math.min(maxHeight, Math.ceil(reqH / bucketSize) * bucketSize));
    const key = bucketKey(bw, bh, colorFormat, depthFormat);
    let list = slotsByKey.get(key);
    if (!list) {
      list = [];
      slotsByKey.set(key, list);
    }
    let slot = null;
    for (let i = 0; i < list.length; i += 1) {
      const candidate = list[i];
      if (!candidate.inUse && !candidate.retired && !candidate.destroyed) {
        candidate.colorFormat = colorFormat;
        candidate.depthFormat = depthFormat;
        slot = candidate;
        break;
      }
    }
    const incomingBytes = slot ? 0 : slotBytes(bw, bh, colorFormat, depthFormat);
    if (!slot) pruneIdleCaps(incomingBytes);
    if (slot) {
      reuseCount += 1;
    } else {
      slot = createSlot(bw, bh, colorFormat, depthFormat, reqW, reqH);
      // pruneIdleCaps may have evicted this bucket's last idle slot and dropped the
      // key; re-attach the bucket so the fresh slot stays reachable for reuse/dispose.
      list = slotsByKey.get(key);
      if (!list) {
        list = [];
        slotsByKey.set(key, list);
      }
      list.push(slot);
      allocatedCount += 1;
      totalBytes += slot.bytes;
    }
    slot.requestedWidth = reqW;
    slot.requestedHeight = reqH;
    slot.inUse = true;
    touchSlot(slot);
    inUseCount += 1;
    if (inUseCount > peakInUse) peakInUse = inUseCount;
    const lease = makeLease(slot, reqW, reqH);
    handleSlots.set(lease, slot);
    slot.handle = lease;
    if (clearOnAcquire) {
      try {
        clearSlot(slot);
      } catch (err) {
        slot.inUse = false;
        inUseCount -= 1;
        handleSlots.delete(lease);
        slot.handle = null;
        touchSlot(slot);
        if (err instanceof RenderContractError || err instanceof TypeError || err instanceof RangeError) throw err;
        throw poolFailError('FBO_POOL_CLEAR_FAILED', `clearOnAcquire failed: ${err && err.message ? err.message : String(err)}`, err);
      }
    }
    return lease;
  }

  function release(handle) {
    if (!handle || (typeof handle !== 'object' && typeof handle !== 'function')) {
      throw new TypeError('fboPool.release: handle must be an object returned by acquire');
    }
    if (disposed) throw new Error('fboPool.release: pool has been disposed');
    const slot = handleSlots.get(handle);
    if (!slot) {
      throw new Error('fboPool.release: unknown or foreign FBO handle');
    }
    if (!slot.inUse || slot.handle !== handle) {
      throw new Error(`fboPool.release: handle ${String(handle.slotId)} is not currently acquired`);
    }
    // A released lease must not stay bound: leaving it bound lets later draws land
    // in recycled pool storage (or alias a re-acquired slot) and would make
    // createSlot/clearSlot restore a released target as the caller's binding.
    unbindFramebufferIfBound(slot.framebuffer);
    unbindTextureIfBound(slot.texture);
    slot.inUse = false;
    inUseCount -= 1;
    touchSlot(slot);
    pruneIdleCaps(0);
    if (slot.retired && !slot.destroyed) {
      destroySlot(slot);
    } else if (slot.destroyed) {
      // Evicted by pruneIdleCaps above; nothing further to do.
    }
  }

  function withTarget(handle, fn, viewport) {
    if (typeof fn !== 'function') {
      throw new TypeError('fboPool.withTarget: fn must be a function');
    }
    if (disposed) throw new Error('fboPool.withTarget: pool has been disposed');
    const slot = handle && handleSlots.get(handle);
    if (!slot || slot.handle !== handle) throw new Error('fboPool.withTarget: unknown or foreign FBO handle');
    if (!slot.inUse) throw new Error('fboPool.withTarget: handle is not currently acquired');

    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
    const prevDraw = getBoundDrawFramebuffer();
    const prevRead = getBoundReadFramebuffer();
    const prevViewport = getViewport();

    let vx = 0;
    let vy = 0;
    let vw = slot.requestedWidth;
    let vh = slot.requestedHeight;
    if (viewport !== undefined && viewport !== null) {
      if (Array.isArray(viewport) || ArrayBuffer.isView(viewport)) {
        if (viewport.length < 4) {
          throw new RangeError('fboPool.withTarget: viewport array must have 4 entries [x, y, width, height]');
        }
        vx = Number(viewport[0]);
        vy = Number(viewport[1]);
        vw = Number(viewport[2]);
        vh = Number(viewport[3]);
      } else if (typeof viewport === 'object') {
        vx = viewport.x !== undefined ? Number(viewport.x) : vx;
        vy = viewport.y !== undefined ? Number(viewport.y) : vy;
        vw = viewport.width !== undefined ? Number(viewport.width) : vw;
        vh = viewport.height !== undefined ? Number(viewport.height) : vh;
      } else {
        throw new TypeError('fboPool.withTarget: viewport must be [x, y, width, height] or { x, y, width, height }');
      }
      if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vw) || !Number.isFinite(vh) || vw < 0 || vh < 0) {
        throw new RangeError(
          `fboPool.withTarget: viewport must be finite with non-negative width/height, got [${vx}, ${vy}, ${vw}, ${vh}]`,
        );
      }
      // Note: callers may legitimately set a viewport larger than the slot
      // (existing tests exercise coercion with a 32x32 slot and a 50x40
      // viewport). The pool does not reject oversized viewports; it only
      // guarantees the default viewport never renders into bucket padding.
    }

    gl.bindFramebuffer(drawTarget, handle.framebuffer);
    trackedDrawFramebuffer = handle.framebuffer;
    if (typeof gl.viewport === 'function') {
      gl.viewport(vx, vy, vw, vh);
    }
    trackedViewport = prevViewport && prevViewport[0] === vx && prevViewport[1] === vy && prevViewport[2] === vw && prevViewport[3] === vh
      ? prevViewport
      : [vx, vy, vw, vh];

    try {
      return fn(handle);
    } finally {
      gl.bindFramebuffer(drawTarget, prevDraw === undefined || prevDraw === null ? null : prevDraw);
      trackedDrawFramebuffer = prevDraw === undefined || prevDraw === null ? null : prevDraw;
      gl.bindFramebuffer(readTarget, prevRead === undefined || prevRead === null ? null : prevRead);
      trackedReadFramebuffer = prevRead === undefined || prevRead === null ? null : prevRead;
      if (prevViewport && typeof gl.viewport === 'function') {
        gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
        trackedViewport = prevViewport;
      }
    }
  }

  function resize(nextMaxWidth, nextMaxHeight) {
    assertNotDisposed('resize');
    if (nextMaxWidth && typeof nextMaxWidth === 'object') {
      nextMaxHeight = nextMaxWidth.maxHeight;
      nextMaxWidth = nextMaxWidth.maxWidth;
    }
    if (nextMaxWidth === undefined) nextMaxWidth = maxWidth;
    if (nextMaxHeight === undefined) nextMaxHeight = maxHeight;
    assertPositiveDimension(nextMaxWidth, 'maxWidth');
    assertPositiveDimension(nextMaxHeight, 'maxHeight');
    maxWidth = Math.floor(nextMaxWidth);
    maxHeight = Math.floor(nextMaxHeight);

    for (const list of Array.from(slotsByKey.values())) {
      for (const slot of list.slice()) {
        if (slot.width > maxWidth || slot.height > maxHeight) {
          if (slot.inUse) {
            slot.retired = true;
          } else {
            destroySlot(slot);
          }
        }
      }
    }
    return getStats();
  }

  function clearIdle() {
    assertNotDisposed('clearIdle');
    for (const list of Array.from(slotsByKey.values())) {
      for (const slot of list.slice()) {
        if (!slot.inUse) destroySlot(slot);
      }
    }
    return getStats();
  }

  function dispose() {
    if (disposed) return;
    for (const list of Array.from(slotsByKey.values())) {
      for (const slot of list.slice()) {
        destroySlot(slot);
      }
    }
    slotsByKey.clear();
    disposed = true;
  }

  function getStats() {
    return {
      allocated: allocatedCount,
      inUse: inUseCount,
      totalBytes,
      allocationCount,
      reuseCount,
      free: allocatedCount - inUseCount,
      peakInUse,
      maxWidth,
      maxHeight,
      maxSlots,
      maxBytes,
      bucketSize,
      clearOnAcquire,
      defaultFormat: defaultColorFormat.key,
      defaultDepthFormat: defaultDepthFormat ? defaultDepthFormat.key : null,
      disposed,
    };
  }

  return {
    acquire,
    release,
    withTarget,
    resize,
    getStats,
    clearIdle,
    dispose,
    computeBucket: (width, height) => {
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new RangeError(`fboPool.computeBucket: width and height must be positive finite numbers, got ${String(width)}x${String(height)}`);
      }
      return computeBucket(Math.ceil(width), Math.ceil(height));
    },
    get disposed() {
      return disposed;
    },
    get maxWidth() {
      return maxWidth;
    },
    get maxHeight() {
      return maxHeight;
    },
    get bucketSize() {
      return bucketSize;
    },
    get maxSlots() {
      return maxSlots;
    },
    get maxBytes() {
      return maxBytes;
    },
    get clearOnAcquire() {
      return clearOnAcquire;
    },
  };
}

function assertPositiveDimension(value, label) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number, got ${String(value)}`);
  }
}
