// WebGL2 immutable texture manager with upload accounting, bind dedup and refcounts.
// Pure JS, host-agnostic: receives WebGL2 context via options.gl and uses no host globals.
//
// M934: sampling + parameter caching.
// - A `sampling: 'nearest'` hint or an M912 `imageRendering:
//   'pixelated'|'crisp-edges'` keyword on createTexture selects NEAREST for
//   BOTH MAG_FILTER and MIN_FILTER on that texture. Absent hints keep the
//   existing filter (linear default; nearest for rgba32f) — glyph/font
//   atlas textures are created with filter:'linear' and no hint by the
//   assembly texture pipeline, so their LINEAR sampling never regresses.
// - Each texture record caches the texParameteri values actually issued
//   for it (appliedParams, pname -> value, per TEXTURE never per unit).
//   applyTextureParams() re-binds the texture on unit 0 first, then issues
//   only params whose cached value differs: a redundant re-bind with
//   unchanged MIN/MAG/WRAP issues zero texParameteri calls. The cache dies
//   with the record (release/destroy/recreate) and is cleared wholesale by
//   invalidateBindCache()/onContextLost() — a restored context holds fresh
//   GL objects at defaults, so the next re-apply re-issues the full set.
//
// M951: glyph atlas dirty-rect coalescing and batched uploads.
// - Full-page immediate updateSubTexture on pixel-backed r8/rgba8 textures
//   (the air-assembly texture-pipeline flush path) diffs incoming bytes against
//   a CPU shadow of what was last uploaded to the GPU and uploads only tight
//   coalesced sub-rects (<= maxRects, default 4 texSubImage2D calls, area ratio
//   1.5, greedy closest merge). Large deltas (>= fullUploadCoalesceThreshold,
//   default 50% of atlas area) or zero-delta calls fall back to a single full
//   page texSubImage2D. Every immediate updateSubTexture stays synchronous, so
//   callers that draw right after updateSubTexture/sync never sample stale pixels.
// - queueAtlasUpdate(texIdOrKey, { x, y, width, height, data, page, full }) (or
//   markAtlasDirty / updateSubTexture with defer:true) accumulates glyph dirty
//   rects and defers texSubImage2D until flushAtlasUploads() — which also runs
//   before bindTexture(texId) and, when autoFlushOnDraw:true is passed, inside
//   GL draw hooks. GL draw hooks are OPT-IN (autoFlushOnDraw === true) so the
//   synchronous production pipeline pays zero per-draw wrapper overhead, and
//   when enabled they save and restore unit 0's live TEXTURE_BINDING_2D around
//   the flush so a draw never samples the last uploaded atlas by accident.
// - All deferred extractions read from a full-size CPU staging mirror seeded
//   with the texture's initial pixel data (never a zero-filled stand-in) and
//   kept in sync on every immediate update, staged data write and page rect
//   snapshot. Staged `data` always takes precedence over `page` for the same
//   queued rect. Partial immediate updates never overwrite full-page sources.
// - Full upload / clear / release / context loss clears or replaces pending
//   rects. Steady-state idle flushes of the deferred queue issue zero
//   texSubImage2D calls. M934 per-texture param cache and filter selection and
//   M908 live-binding verification are unchanged.

// M1037: atlas page overflow eviction, dirty-upload failure retention and
// UNPACK restore.
// - Budget eviction: release(texId) keeps its legacy ledger contract and
//   destroys a sole-reference record immediately (clearing its batcher
//   state); releaseToZero() is the explicit opt-in that keeps a record
//   unreferenced-but-alive, and createTexture over maxTextureBytes evicts
//   zero-ref, no-pending records (oldest texId first) before hard-rejecting.
//   evictUnusedTexture() evicts one on demand. Live refCount>=1 textures
//   are never evicted.
// - Failure-atomic flush: flushAtlasUploadsInternal peeks, consumes only
//   after every texSubImage2D succeeds (a `false` return counts as failure
//   like a throw), and restores the exact unsent rects on failure so the
//   next flush retries them verbatim.
// - UNPACK save/restore: the outermost pin section per upload operation
//   (createTexture upload, uploadSubRectNow / flushAtlasUploads*, immediate
//   and coalesced updateSubTexture) snapshots the live caller UNPACK_FLIP_Y /
//   PREMULTIPLY / ALIGNMENT / SKIP_* tuple before pinning and restores it
//   in a finally; nested sections reuse the outer pin and restore once at
//   the outermost exit. restoreUnpackState() remains an explicit escape
//   hatch for hosts that batch several manager calls under one pin.
//
// M23: upload-state query and dirty-subrect cost reductions (contracts kept).
// - Nested unpackPinSection/pboPinSection sections no longer re-query every
//   UNPACK/PBO pname or re-issue pins per transfer: a multi-rect flush
//   snapshots UNPACK once, snapshots/unbinds PIXEL_UNPACK_BUFFER once, and
//   restores both once on exit.
// - Idle flushAtlasUploads / flushBeforeDraw (nothing pending for the filter)
//   returns zeros without touching GL state; the opt-in draw hook skips its
//   UNPACK/PBO/primary-binding bracket when the batcher has no pending work.
// - hasPendingAtlasUploads([texIdOrKey]) is an additive O(1)-ish pending probe.
// - queueAtlasDirty blits full-row deferred pixel data straight from the
//   caller buffer instead of allocating an intermediate tightly packed rect.
// - createAtlasUploadBatcher caches the coalesced dirty snapshot across
//   peek()/consume() (invalidated on every new mark, snapshots still cloned
//   for isolation) and exposes hasAnyPending().
//
// M1463: upload GL-state convergence.
// - Extended UNPACK tuple: when the context exposes UNPACK_ROW_LENGTH /
//   UNPACK_IMAGE_HEIGHT / UNPACK_COLORSPACE_CONVERSION_WEBGL (real WebGL2
//   does), the pin section ALSO snapshots their exact live values before
//   pinning ROW_LENGTH=0, IMAGE_HEIGHT=0, COLORSPACE_CONVERSION=Browser
//   default, and restores the exact saved values in the same finally. A
//   host left at ROW_LENGTH=<page width> can no longer skew tightly packed
//   sub-rect uploads. Minimal mocks that omit those constants keep the
//   historical five-parameter pin sequence.
// - PIXEL_UNPACK_BUFFER: the outermost CPU upload bracket reads the live
//   PIXEL_UNPACK_BUFFER_BINDING once; if a PBO is bound (shared WebGL2
//   context left one bound by other code) the manager unbinds it to null
//   before texStorage2D/texSubImage2D and restores the exact previous binding
//   in the finally (success, false-return or throw). Nested per-rect
//   sections reuse that bracket. CPU ArrayBufferView uploads never run while
//   a PBO is bound (they would be misread as PBO offsets or throw
//   INVALID_OPERATION).
// - preserveGLState:true opt-in: upload paths also snapshot the caller's
//   live primary TEXTURE_BINDING_2D before binding the upload target and
//   restore it in the finally (success or throw), so an upload is invisible
//   to ambient Three.js bindings. Default false keeps the pinned legacy
//   M908 contract (the uploaded texture stays bound on unit 0) that the
//   existing manager/atlas suites assert.
// - applyTextureParams(texId, overrides): optional filter/wrap overrides
//   issue only the params whose cached value changed (per-texture cache);
//   redundant re-applies still issue zero texParameteri. Cache stays keyed
//   per manager-owned texture record and dies with release/recreate or is
//   cleared by invalidateBindCache()/onContextLost().
// - Dirty merge / allocation guard: records carry allocated/storage size;
//   sub-rect texSubImage2D is refused (ERR_AIR_TEXTURE_NOT_ALLOCATED) unless
//   the full-size immutable texStorage2D storage was actually allocated.
//   Deferred flush escalates to a single full-page transfer when the summed
//   coalesced dirty area exceeds dirtyAreaFullThreshold (default 0.6) of the
//   page area.
// - Budget eviction: pin(texId)/unpin(texId) add an explicit eviction pin;
//   eviction never picks a pinned texture (or a live refCount>=1 / pending
//   upload texture), and destroyRecord clears the pin + handle + param cache.

import { coalesceDirtyRects, createAtlasUploadBatcher, extractTightlyPackedSubRect, normalizeDirtyRect } from './atlas-dirty.mjs';
import {
  readTrackedActiveTexture,
  readTrackedPixelStorei,
  readTrackedTextureBinding,
  snapshotTrackedGLState,
} from '../air-composite/gl-state-tracker.mjs';

// M450: tracked GL reads through the shared per-context tracker (seeded once,
// kept current by its wrapped mutators) instead of per-call getParameter
// polling. Accessor-backed or post-seed-replaced methods bypass those wrappers,
// so such contexts fall back to the legacy live-query path.
const TRACKED_READ_SIG = new WeakMap();

function trackedRead(gl, read) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return undefined;
  let sig = TRACKED_READ_SIG.get(gl);
  if (sig === null) return undefined;
  try {
    if (sig === undefined) {
      for (const name of ['getParameter', 'activeTexture', 'bindTexture', 'pixelStorei']) {
        const desc = Object.getOwnPropertyDescriptor(gl, name);
        if (desc && (desc.get || desc.set)) {
          TRACKED_READ_SIG.set(gl, null);
          return undefined;
        }
      }
      if (typeof gl.getParameter !== 'function') {
        TRACKED_READ_SIG.set(gl, null);
        return undefined;
      }
      const value = read();
      TRACKED_READ_SIG.set(gl, {
        gp: gl.getParameter,
        at: gl.activeTexture,
        bt: gl.bindTexture,
      });
      return value;
    }
    if (gl.getParameter !== sig.gp || gl.activeTexture !== sig.at || gl.bindTexture !== sig.bt) {
      TRACKED_READ_SIG.set(gl, null);
      return undefined;
    }
    return read();
  } catch (_err) {
    TRACKED_READ_SIG.set(gl, null);
    return undefined;
  }
}

function readTrackedActiveEnum(gl) {
  const value = trackedRead(gl, () => readTrackedActiveTexture(gl));
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readTrackedBinding(gl, unitEnum) {
  return trackedRead(gl, () => readTrackedTextureBinding(gl, unitEnum));
}

const TRACKED_PIXELSTORE_TRUST = new WeakMap();

function readTrackedPixelStore(gl, pname) {
  const value = trackedRead(gl, () => readTrackedPixelStorei(gl, pname));
  if (value === undefined) return undefined;
  // Only trust the tracked UNPACK cache when the live query channel actually
  // reports UNPACK values (real WebGL). Minimal mocks whose getParameter
  // returns null keep the legacy live-read semantics, where an unreadable
  // pname contributes no snapshot entry. Probed once per context.
  let trusted = TRACKED_PIXELSTORE_TRUST.get(gl);
  if (trusted === undefined) {
    trusted = false;
    try {
      const probeName = typeof gl.UNPACK_ALIGNMENT === 'number' ? gl.UNPACK_ALIGNMENT : 0x0cf5;
      const probe = gl.getParameter(probeName);
      trusted = typeof probe === 'boolean' || (typeof probe === 'number' && Number.isFinite(probe));
    } catch (_err) {
      trusted = false;
    }
    TRACKED_PIXELSTORE_TRUST.set(gl, trusted);
  }
  return trusted ? value : undefined;
}

function normalizeTrackedBinding(handle) {
  if (handle === null || typeof handle === 'object' || typeof handle === 'function') {
    return { known: true, handle };
  }
  return { known: false, handle: null };
}

const FALLBACK_GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  NEAREST_MIPMAP_NEAREST: 0x2700,
  LINEAR_MIPMAP_NEAREST: 0x2701,
  NEAREST_MIPMAP_LINEAR: 0x2702,
  LINEAR_MIPMAP_LINEAR: 0x2703,
  CLAMP_TO_EDGE: 0x812f,
  REPEAT: 0x2900,
  MIRRORED_REPEAT: 0x8370,
  SRGB8: 0x8c41,
  SRGB8_ALPHA8: 0x8c43,
  ACTIVE_TEXTURE: 0x84e0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_IMAGE_HEIGHT: 0x806e,
  UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
  BROWSER_DEFAULT_WEBGL: 0x9244,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  PIXEL_UNPACK_BUFFER: 0x88ec,
  PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
  TEXTURE_BINDING_2D: 0x8069,
  TEXTURE0: 0x84c0,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  RGBA32F: 0x8814,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
});

const FORMAT_SPECS = Object.freeze({
  rgba8: Object.freeze({ bytesPerPixel: 4, internalName: 'RGBA8', formatName: 'RGBA', typeName: 'UNSIGNED_BYTE' }),
  r8: Object.freeze({ bytesPerPixel: 1, internalName: 'R8', formatName: 'RED', typeName: 'UNSIGNED_BYTE' }),
  rgba32f: Object.freeze({ bytesPerPixel: 16, internalName: 'RGBA32F', formatName: 'RGBA', typeName: 'FLOAT' }),
});

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function structuredError(Ctor, code, message, details) {
  const err = new Ctor(message);
  err.code = code;
  if (details) Object.assign(err, details);
  return err;
}

function describeValue(value) {
  // Error-message formatting must never throw on its own: a hostile
  // toString/Symbol.toPrimitive getter would otherwise mask the documented
  // validation error with a raw throw (M861).
  try {
    return String(value);
  } catch (_describeError) {
    return '<unreadable>';
  }
}

const UNREADABLE_OPTION = Symbol('unreadable-option');

function readOption(options, name) {
  try {
    return options[name];
  } catch (_readError) {
    return UNREADABLE_OPTION;
  }
}

function safeNumber(value) {
  // Number() coercion invokes valueOf/toString/Symbol.toPrimitive on the
  // returned value; a hostile one throws raw. NaN routes to the documented
  // validation error instead (M861 follow-up).
  try {
    return Number(value);
  } catch (_coerceError) {
    return NaN;
  }
}

function safeLowerString(value) {
  try {
    return String(value).toLowerCase();
  } catch (_coerceError) {
    return null;
  }
}

// M934: M912 image-rendering sampling hint vocabulary ('pixelated' /
// 'crisp-edges' -> nearest, everything else -> linear). A hostile value
// whose string coercion throws degrades to the linear default instead of
// escaping creation (safeLowerString already returns null for it).
function normalizeSamplingHint(value) {
  if (value === undefined || value === null) return null;
  const hint = safeLowerString(value);
  if (hint === 'nearest' || hint === 'pixelated' || hint === 'crisp-edges' || hint === 'crisp_edges') return 'nearest';
  if (hint === 'linear' || hint === 'smooth' || hint === 'auto') return hint === 'linear' ? 'linear' : null;
  return null;
}

// M934/M861: read an optional hint field off create options without ever
// letting a throwing getter escape creation raw — an unreadable hint
// degrades to "no hint" (null), exactly like safeLowerString's null path.
function readHintField(options, name) {
  try {
    return options[name];
  } catch (_readError) {
    return undefined;
  }
}

// M1277: per-axis sampler / upload-option vocabulary. Two materials sharing
// one image (same cache key) used to collide on the first texture's GL
// handle whenever their colorSpace, flipY, premultiplyAlpha, wrapS/wrapT,
// min/mag filter, or mipmap settings differed — wrong sampling (dark from
// mismatched sRGB storage, flipped, repeat-wrapped, double-premultiplied).
// Each option now resolves to a canonical effective value stored on the
// record and folded into the cache key space, so variants never collide
// while identical effective options still dedupe. Hostile getters and
// uncoercible values degrade to the documented defaults instead of
// escaping creation raw (M861/M934 precedent).
const MIN_FILTER_NAMES = Object.freeze([
  'nearest', 'linear', 'nearest-mipmap-nearest', 'linear-mipmap-nearest',
  'nearest-mipmap-linear', 'linear-mipmap-linear',
]);
const MIPMAP_MIN_FILTERS = new Set([
  'nearest-mipmap-nearest', 'linear-mipmap-nearest',
  'nearest-mipmap-linear', 'linear-mipmap-linear',
]);

function readFilterEnumName(options, name) {
  const raw = readHintField(options, name);
  if (raw === undefined || raw === null) return null;
  const hint = safeLowerString(raw);
  return hint !== null && MIN_FILTER_NAMES.includes(hint) ? hint : null;
}

// Truthy/falsy upload flags (flipY, premultiplyAlpha, mipmaps): only an
// explicit truthy value opts in; undefined/null/non-boolean garbage keeps
// the historical false default.
function readBooleanOption(options, name) {
  const raw = readHintField(options, name);
  if (raw === undefined || raw === null) return false;
  return raw === true || raw === 1 || raw === 'true' || raw === '1';
}

// Wrap modes accept the legacy single-axis `wrap` spelling plus CSS-style
// mirrored variants; anything unrecognized degrades to clamp (mirrored
// repeat has no WebGL2 enum in the fallback table).
function normalizeWrapName(value) {
  if (value === undefined || value === null) return null;
  const hint = safeLowerString(value);
  if (hint === 'repeat') return 'repeat';
  if (hint === 'clamp' || hint === 'clamp-to-edge' || hint === 'no-repeat') return 'clamp';
  if (hint === 'mirrored-repeat' || hint === 'mirror-repeat' || hint === 'repeat-mirrored') return 'mirrored-repeat';
  return null;
}

function resolveWrapOption(options, axisName, legacyName) {
  const axis = normalizeWrapName(readHintField(options, axisName));
  if (axis !== null) return axis;
  const legacy = normalizeWrapName(readHintField(options, legacyName));
  return legacy !== null ? legacy : 'clamp';
}

// colorSpace: the texture manager uploads with sRGB-aware internal formats
// when asked ('srgb'/'sRGB'/'srgb8...' spellings); every other recognized
// space ('linear', 'no-color-space', rgba16f spellings, ...) uploads as
// plain linear storage. Unknown values are rejected loudly (RangeError)
// instead of silently aliasing onto the wrong storage class.
function normalizeColorSpaceOption(options) {
  const raw = readHintField(options, 'colorSpace');
  // Historical default: omitting colorSpace uploads plain linear RGBA8
  // storage (pinned by the existing manager tests); only an explicit
  // sRGB spelling selects sRGB-aware internal formats.
  if (raw === undefined || raw === null) return 'linear';
  const hint = safeLowerString(raw);
  if (hint === null) return 'linear';
  const compact = hint.replace(/[^a-z0-9]/g, '');
  if (compact === '' || compact === 'srgb' || compact === 'srgb8' || compact === 'srgbalpha8'
    || compact === 'srgb8alpha8' || compact === 'srgblinear') return 'srgb';
  if (compact === 'linear' || compact === 'linearrgb' || compact === 'linearsrgb' || compact === 'displayp3'
    || compact === 'nocolorspace'
    || compact === 'rgba8' || compact === 'rgba16f' || compact === 'rgba32f') return 'linear';
  throw new RangeError(`createTexture: unsupported colorSpace "${describeValue(raw)}" (expected srgb or linear)`);
}

function normalizeMinFilterName(options) {
  const explicit = readFilterEnumName(options, 'minFilter');
  if (explicit !== null) return explicit;
  const legacy = readFilterEnumName(options, 'filter');
  if (legacy !== null) return legacy;
  return null;
}

function normalizeMagFilterName(options) {
  const explicit = readFilterEnumName(options, 'magFilter');
  if (explicit !== null) return explicit;
  if (MIPMAP_MIN_FILTERS.has(normalizeMinFilterName(options) || '')) return 'linear';
  const legacy = readFilterEnumName(options, 'filter');
  if (legacy !== null) return legacy;
  return null;
}

function mipLevelCount(width, height) {
  let levels = 1;
  let w = width;
  let h = height;
  while (w > 1 || h > 1) {
    w = Math.max(1, Math.floor(w / 2));
    h = Math.max(1, Math.floor(h / 2));
    levels += 1;
  }
  return levels;
}

// In-process pixel transforms for CPU `data` uploads (mirrors the
// image-registry / texture-pipeline transforms): premultiply rgb by
// alpha/255 (rounded) and/or reverse row order for flipY. The GL UNPACK
// flags stay off for byte uploads so pixels are never transformed twice;
// native `source` uploads instead pin the UNPACK flags per texture.
function transformUploadPixels(pixels, width, height, formatName, flipY, premultiplyAlpha) {
  const spec = FORMAT_SPECS[formatName];
  const bpp = spec.bytesPerPixel;
  const srcBytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const out = new Uint8Array(srcBytes);
  if (premultiplyAlpha && formatName === 'rgba8') {
    for (let i = 0; i + 3 < out.length; i += 4) {
      const a = out[i + 3];
      if (a === 255) continue;
      out[i] = Math.round((out[i] * a) / 255);
      out[i + 1] = Math.round((out[i + 1] * a) / 255);
      out[i + 2] = Math.round((out[i + 2] * a) / 255);
    }
  }
  if (flipY) {
    const rowBytes = width * bpp;
    if (rowBytes > 0 && out.length >= rowBytes * height) {
      const tmp = new Uint8Array(rowBytes);
      for (let y = 0; y < Math.floor(height / 2); y += 1) {
        const top = y * rowBytes;
        const bottom = (height - 1 - y) * rowBytes;
        tmp.set(out.subarray(top, top + rowBytes));
        out.set(out.subarray(bottom, bottom + rowBytes), top);
        out.set(tmp, bottom);
      }
    }
  }
  if (formatName === 'rgba32f') return new Float32Array(out.buffer);
  return out;
}

// M1277 cache identity: caller key + canonical effective-option tuple. Two
// textures share a record only when every upload-affecting option resolves
// identically; any difference lands in a distinct entry under the same
// caller key. The option tuple folds into a small integer code (no
// per-lookup composite string) indexed in a nested Map under the caller
// key, so lookups allocate nothing. (The legacy single-axis `filter`/`wrap`
// spellings additionally keep the module's strict same-key mismatch
// contract — see the anchor checks in createTexture.)
const VARIANT_COLORSPACE_CODES = new Map([['linear', 0], ['srgb', 1]]);
const VARIANT_WRAP_CODES = new Map([['clamp', 0], ['repeat', 1], ['mirrored-repeat', 2]]);
const VARIANT_FILTER_CODES = new Map(MIN_FILTER_NAMES.map((name, index) => [name, index]));

function textureVariantCode(colorSpace, flipY, premultiplyAlpha, wrapS, wrapT, minFilter, magFilter, mipmaps) {
  const cs = VARIANT_COLORSPACE_CODES.get(colorSpace);
  const ws = VARIANT_WRAP_CODES.get(wrapS);
  const wt = VARIANT_WRAP_CODES.get(wrapT);
  const mn = VARIANT_FILTER_CODES.get(minFilter);
  const mg = VARIANT_FILTER_CODES.get(magFilter);
  if (cs === undefined || ws === undefined || wt === undefined || mn === undefined || mg === undefined) return -1;
  let code = cs;
  code = code * 2 + (flipY ? 1 : 0);
  code = code * 2 + (premultiplyAlpha ? 1 : 0);
  code = code * 3 + ws;
  code = code * 3 + wt;
  code = code * 6 + mn;
  code = code * 6 + mg;
  code = code * 2 + (mipmaps ? 1 : 0);
  return code;
}

// Human-readable variant spelling, built only for the cold key-collision
// error details (never on the lookup hot path).
function textureVariantLabel(baseKey, colorSpace, flipY, premultiplyAlpha, wrapS, wrapT, minFilter, magFilter, mipmaps) {
  return [
    String(baseKey),
    colorSpace,
    flipY ? '1' : '0',
    premultiplyAlpha ? '1' : '0',
    wrapS,
    wrapT,
    minFilter,
    magFilter,
    mipmaps ? '1' : '0',
  ].join('');
}

function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`createTextureManager: ${label} must be a positive integer, got ${describeValue(value)}`);
  }
  return value;
}

function requireNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`createTextureManager: ${label} must be a non-negative integer, got ${describeValue(value)}`);
  }
  return value;
}

function unwrapSource(source) {
  if (isObjectLike(source) && source.__raw !== undefined && source.__raw !== null) {
    return source.__raw;
  }
  return source;
}

function describeDataType(data) {
  if (Array.isArray(data)) return 'Array';
  if (ArrayBuffer.isView(data)) {
    if (data.constructor && typeof data.constructor.name === 'string' && data.constructor.name) {
      return data.constructor.name;
    }
    return 'ArrayBufferView';
  }
  if (data instanceof ArrayBuffer) return 'ArrayBuffer';
  return data === null ? 'null' : typeof data;
}

function asPixelView(data, formatName, label) {
  const wantsFloat = formatName === 'rgba32f';
  const expected = wantsFloat ? 'Float32Array' : 'Uint8Array or Uint8ClampedArray';
  const actual = describeDataType(data);

  if (data instanceof ArrayBuffer) {
    if (wantsFloat) {
      if (data.byteLength % 4 !== 0) {
        throw structuredError(
          RangeError,
          'ERR_AIR_TEXTURE_DATA_LENGTH',
          `createTextureManager: ${label} ArrayBuffer byteLength ${data.byteLength} is not a multiple of 4 for format rgba32f`,
          { format: formatName, expected },
        );
      }
      return new Float32Array(data);
    }
    return new Uint8Array(data);
  }

  if (ArrayBuffer.isView(data)) {
    const compatible = wantsFloat
      ? data instanceof Float32Array
      : (data instanceof Uint8Array || data instanceof Uint8ClampedArray);
    if (compatible) {
      return data;
    }
  }

  throw structuredError(
    TypeError,
    'ERR_AIR_TEXTURE_DATA_TYPE',
    `createTextureManager: ${label} for format ${formatName} must be ${expected}, got ${actual}`,
    { format: formatName, expected, actual },
  );
}

function keyMismatchError(key, field, requested, existing) {
  return structuredError(
    Error,
    'ERR_AIR_TEXTURE_KEY_MISMATCH',
    `createTexture: key "${describeValue(key)}" already exists with ${field}=${describeValue(existing)}; requested ${field}=${describeValue(requested)}`,
    { key, field, requested, existing },
  );
}

export function createTextureManager(options = {}) {
  // Guarded option reads (M861): a throwing options/gl getter must fail with
  // the documented TypeError, not leak the raw getter throw.
  const glOption = isObjectLike(options) ? readOption(options, 'gl') : undefined;
  if (!isObjectLike(options) || !isObjectLike(glOption)) {
    throw new TypeError('createTextureManager: options.gl must be a WebGL2 context or compatible mock');
  }
  const gl = glOption;
  for (const method of ['createTexture', 'texStorage2D', 'texSubImage2D', 'texParameteri', 'bindTexture']) {
    let methodFn;
    try {
      methodFn = gl[method];
    } catch (_methodReadError) {
      methodFn = undefined;
    }
    if (typeof methodFn !== 'function') {
      throw new TypeError(`createTextureManager: gl.${method} must be a function`);
    }
  }

  const maxTextureBytesOption = readOption(options, 'maxTextureBytes');
  if (maxTextureBytesOption === UNREADABLE_OPTION) {
    throw new RangeError('createTextureManager: maxTextureBytes must be a non-negative number');
  }
  const maxTextureBytes = maxTextureBytesOption === undefined || maxTextureBytesOption === null
    ? Infinity
    : safeNumber(maxTextureBytesOption);
  if (Number.isNaN(maxTextureBytes) || maxTextureBytes < 0) {
    throw new RangeError('createTextureManager: maxTextureBytes must be a non-negative number');
  }

  function constOf(name) {
    // A throwing GL constant getter degrades to the fallback constant
    // (M861) instead of escaping construction raw.
    let value;
    try {
      value = gl[name];
    } catch (_constReadError) {
      value = undefined;
    }
    return value !== undefined && value !== null ? value : FALLBACK_GL[name];
  }

  const TEXTURE_2D = constOf('TEXTURE_2D');
  const TEXTURE0 = constOf('TEXTURE0');
  const TEXTURE_MIN_FILTER = constOf('TEXTURE_MIN_FILTER');
  const TEXTURE_MAG_FILTER = constOf('TEXTURE_MAG_FILTER');
  const TEXTURE_WRAP_S = constOf('TEXTURE_WRAP_S');
  const TEXTURE_WRAP_T = constOf('TEXTURE_WRAP_T');
  const NEAREST = constOf('NEAREST');
  const LINEAR = constOf('LINEAR');
  const NEAREST_MIPMAP_NEAREST = constOf('NEAREST_MIPMAP_NEAREST');
  const LINEAR_MIPMAP_NEAREST = constOf('LINEAR_MIPMAP_NEAREST');
  const NEAREST_MIPMAP_LINEAR = constOf('NEAREST_MIPMAP_LINEAR');
  const LINEAR_MIPMAP_LINEAR = constOf('LINEAR_MIPMAP_LINEAR');
  const CLAMP_TO_EDGE = constOf('CLAMP_TO_EDGE');
  const REPEAT = constOf('REPEAT');
  const MIRRORED_REPEAT = constOf('MIRRORED_REPEAT');
  const SRGB8 = constOf('SRGB8');
  const SRGB8_ALPHA8 = constOf('SRGB8_ALPHA8');
  const ACTIVE_TEXTURE = constOf('ACTIVE_TEXTURE');
  const UNPACK_ALIGNMENT = constOf('UNPACK_ALIGNMENT');
  const UNPACK_SKIP_PIXELS = constOf('UNPACK_SKIP_PIXELS');
  const UNPACK_SKIP_ROWS = constOf('UNPACK_SKIP_ROWS');
  const UNPACK_FLIP_Y_WEBGL = constOf('UNPACK_FLIP_Y_WEBGL');
  const UNPACK_PREMULTIPLY_ALPHA_WEBGL = constOf('UNPACK_PREMULTIPLY_ALPHA_WEBGL');
  const TEXTURE_BINDING_2D = constOf('TEXTURE_BINDING_2D');

  // M1463: extended pixel-store / PBO constants are OPTIONAL on minimal
  // mocks: only a context that actually exposes them (real WebGL2 does) gets
  // the extended UNPACK tuple / PBO handling, so existing minimal-mock
  // suites keep their pinned five-parameter pin sequence and zero extra
  // calls.
  function optionalEnum(name) {
    let value;
    try {
      value = gl[name];
    } catch (_constReadError) {
      value = undefined;
    }
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }
  const UNPACK_ROW_LENGTH = optionalEnum('UNPACK_ROW_LENGTH');
  const UNPACK_IMAGE_HEIGHT = optionalEnum('UNPACK_IMAGE_HEIGHT');
  const UNPACK_COLORSPACE_CONVERSION_WEBGL = optionalEnum('UNPACK_COLORSPACE_CONVERSION_WEBGL');
  const BROWSER_DEFAULT_WEBGL = optionalEnum('BROWSER_DEFAULT_WEBGL') ?? 0x9244;
  const PIXEL_UNPACK_BUFFER = optionalEnum('PIXEL_UNPACK_BUFFER');
  const PIXEL_UNPACK_BUFFER_BINDING = optionalEnum('PIXEL_UNPACK_BUFFER_BINDING');
  const preserveGLStateOption = readOption(options, 'preserveGLState') === true;
  const dirtyAreaFullThresholdOption = readOption(options, 'dirtyAreaFullThreshold');
  const dirtyAreaFullThreshold = Number.isFinite(dirtyAreaFullThresholdOption)
    && dirtyAreaFullThresholdOption > 0 && dirtyAreaFullThresholdOption <= 1
    ? dirtyAreaFullThresholdOption
    : 0.6;
  const pinnedTexIds = new Set();

  const byId = new Map();
  // M1277: String(callerKey) -> Map<variantCode, texId>. Nested maps keep
  // variant lookups allocation-free (no composite string concat/join).
  const byKey = new Map();
  const byHandle = new Map();
  let nextTexId = 1;

  let totalTextureBytes = 0;
  let uploadBytesFrame = 0;
  let uploadsFrame = 0;
  let uploadBytesTotal = 0;
  let uploadsTotal = 0;
  let lastBindChanges = 0;
  let totalBindChanges = 0;
  let suppressedBindsFrame = 0;
  let suppressedBindsTotal = 0;
  let texturesCreatedTotal = 0;
  let texturesReleasedTotal = 0;
  let budgetRejectionsTotal = 0;
  let peakTextureBytes = 0;
  // M934: texParameteri accounting. texParameteriIssuedTotal counts every
  // gl.texParameteri call this manager issues; texParameteriSuppressedTotal
  // counts params skipped because the per-texture cache already held the
  // same value for the same pname (redundant re-bind/re-apply).
  let texParameteriIssuedTotal = 0;
  let texParameteriSuppressedTotal = 0;

  // M620: monotonic context epoch. onContextLost() bumps it so consumers that
  // cache per-frame upload fingerprints (image-resource-uploader) can drop
  // their short-circuit and re-upload unchanged images into the restored
  // context instead of dedupe-hitting pre-loss state.
  let contextEpoch = 0;

  // M951: glyph atlas dirty-rect batching state.
  // GL draw hooks are opt-in (autoFlushOnDraw === true); the production
  // texture pipeline uploads synchronously inside updateSubTexture before
  // any draw and must not pay a JS wrapper on every drawArrays call.
  const autoDrawHookOption = readOption(options, 'autoFlushOnDraw');
  const maxDirtyRectsOption = readOption(options, 'maxDirtyRects');
  const maxDirtyRects = Number.isInteger(maxDirtyRectsOption) && maxDirtyRectsOption >= 1
    ? maxDirtyRectsOption
    : 4;
  const unionAreaRatioOption = readOption(options, 'unionAreaRatio');
  const unionAreaRatio = Number.isFinite(unionAreaRatioOption) && unionAreaRatioOption > 0
    ? unionAreaRatioOption
    : 1.5;
  const fullUploadCoalesceThresholdOption = readOption(options, 'fullUploadCoalesceThreshold');
  const fullUploadCoalesceThreshold = Number.isFinite(fullUploadCoalesceThresholdOption)
    && fullUploadCoalesceThresholdOption > 0 && fullUploadCoalesceThresholdOption <= 1
    ? fullUploadCoalesceThresholdOption
    : 0.5;
  const coalesceFullUploadsOption = readOption(options, 'coalesceFullUploads');
  const atlasBatcher = createAtlasUploadBatcher({ maxRects: maxDirtyRects, unionAreaRatio });
  // atlasMirrors: full-texture CPU staging mirror of desired pixel contents
  // (seeded from real initial data, synced on every staged and immediate write).
  // atlasGpuShadows: full-texture CPU shadow of what was last actually uploaded
  // to the GPU (updated only after successful GL texSubImage2D writes).
  const atlasMirrors = new Map();
  const atlasGpuShadows = new Map();
  let pendingUploadsFlushed = 0;
  let pendingUploadRectsFlushed = 0;
  let queuedDirtyRectsTotal = 0;
  let fullPageCoalescedUploads = 0;
  let fullPageCoalescedSubRects = 0;
  let fullPageUploadsFallback = 0;
  let fullPageUploadBytesSaved = 0;
  let installingDrawHook = false;
  let removeDrawHooks = null;

  // M1037: atlas page-overflow eviction state + upload-failure accounting.
  // The manager never allocates glyph pixels itself (glyph-page/air-font do);
  // its page-overflow surface is texture-creation budget: prefer reusing a
  // zero-ref atlas texture's slot (eviction) over a hard budget rejection,
  // and account failed deferred uploads so callers can observe retries.
  let flushFailuresTotal = 0;
  let flushRetryRectsTotal = 0;
  let evictedTexturesTotal = 0;
  let lastFlushFailure = null;

  // Bind caches are keyed by texture unit; a missing key means the GL binding for
  // that unit is unknown (external code may have bound anything), so the next bind
  // must be issued explicitly.
  const boundHandleByUnit = new Map();
  const boundTexIdByUnit = new Map();
  let primaryBoundTexId = null;
  let lastKnownActiveEnum = null;

  function glMethod(name) {
    // A throwing GL method getter degrades like a missing method (M861):
    // getParameter/activeTexture/pixelStorei are optional in this module.
    try {
      return gl[name];
    } catch (_methodReadError) {
      return undefined;
    }
  }

  function readActiveTextureEnum() {
    const tracked = readTrackedActiveEnum(gl);
    if (tracked !== undefined) return tracked >= TEXTURE0 ? tracked : null;
    const getParameterFn = glMethod('getParameter');
    if (typeof getParameterFn !== 'function') return null;
    if (ACTIVE_TEXTURE === undefined || ACTIVE_TEXTURE === null) return null;
    let value;
    try {
      value = getParameterFn.call(gl, ACTIVE_TEXTURE);
    } catch (err) {
      return null;
    }
    if (typeof value === 'number' && Number.isFinite(value) && value >= TEXTURE0) {
      return value;
    }
    return null;
  }

  // Explicitly selects TEXTURE0 + targetUnit, runs fn while that unit is active,
  // and restores the actual previously active unit on success and on exception.
  function withActiveUnit(targetUnit, fn) {
    // Query the active unit first: readActiveTextureEnum() seeds the shared GL
    // state tracker, which wraps gl.activeTexture in place. Resolving the
    // method afterwards keeps every switch tracked, so readBoundHandleOnActiveUnit
    // sees the unit this call actually selected instead of the stale seed unit.
    const queried = readActiveTextureEnum();
    const activeTextureFn = glMethod('activeTexture');
    if (typeof activeTextureFn !== 'function') {
      if (targetUnit !== 0) {
        throw structuredError(
          Error,
          'ERR_AIR_TEXTURE_NO_ACTIVE_TEXTURE',
          'createTextureManager: gl.activeTexture is required to bind textures on non-zero units',
          { unit: targetUnit },
        );
      }
      return fn();
    }
    const restoreEnum = queried !== null ? queried : lastKnownActiveEnum;
    const targetEnum = TEXTURE0 + targetUnit;
    // A throwing switch to the target unit propagates with no state
    // recorded (fn never ran) and known-active tracking dropped, since
    // the active unit is now unknown (M829). Without this the tracking
    // assignment below was unreachable on throw but a stale non-null
    // value survived, letting a later restore target the wrong unit.
    try {
      activeTextureFn.call(gl, targetEnum);
    } catch (switchError) {
      lastKnownActiveEnum = null;
      throw switchError;
    }
    lastKnownActiveEnum = targetEnum;
    let result;
    let fnError;
    let fnFailed = false;
    try {
      result = fn();
    } catch (err) {
      fnFailed = true;
      fnError = err;
    }
    if (restoreEnum !== null && restoreEnum !== targetEnum) {
      try {
        activeTextureFn.call(gl, restoreEnum);
        lastKnownActiveEnum = restoreEnum;
      } catch (restoreError) {
        // The restore switch failed: the active unit is now unknown, so
        // drop the known-active tracking (the next call re-queries GL)
        // instead of asserting a unit GL may not be on (M800). A throwing
        // restore must never mask the operation's own failure; when the
        // operation succeeded, its result is already recorded in the bind
        // caches, so the restore failure surfaces only alongside a fn
        // failure (where the fn error stays caller-visible).
        lastKnownActiveEnum = null;
        if (!fnFailed) return result;
        throw fnError;
      }
    }
    if (fnFailed) throw fnError;
    return result;
  }

  function isCachedBound(unit, handle) {
    return boundHandleByUnit.has(unit) && Object.is(boundHandleByUnit.get(unit), handle);
  }

  function suppressBind() {
    suppressedBindsFrame += 1;
    suppressedBindsTotal += 1;
  }

  function recordBind(unit, texIdOrNull, handle) {
    boundHandleByUnit.set(unit, handle);
    boundTexIdByUnit.set(unit, texIdOrNull);
    if (unit === 0) {
      primaryBoundTexId = texIdOrNull;
    }
    lastBindChanges += 1;
    totalBindChanges += 1;
  }

  // Requires `unit` to already be the active texture unit (see withActiveUnit).
  // Dedup is cache-only under the manager's own accounting assumption that
  // nothing outside this manager rebinds unit 0 between calls. The renderer
  // and canvas host DO rebind unit 0 directly (every frame draws glyphs and
  // images through TEXTURE_UNIT_MAIN=0 after uploads), so an upload path
  // must not trust the cache alone: it verifies the live GL binding first
  // (M908, see forceBindOnActiveUnit).
  function bindOnActiveUnit(texIdOrNull, handle, unit) {
    if (isCachedBound(unit, handle)) {
      suppressBind();
      return false;
    }
    gl.bindTexture(TEXTURE_2D, handle);
    recordBind(unit, texIdOrNull, handle);
    return true;
  }

  // GL query for the texture currently bound on the active unit. Returns
  // undefined when the answer is unknown (no getParameter, throwing getter,
  // non-numeric result) so callers fall back to an explicit bind.
  function readBoundHandleOnActiveUnit() {
    const activeEnum = readTrackedActiveEnum(gl);
    if (activeEnum !== undefined) {
      const tracked = readTrackedBinding(gl, activeEnum);
      if (tracked !== undefined) {
        if (tracked === null || typeof tracked === 'object' || typeof tracked === 'function') return tracked;
        return undefined;
      }
    }
    const getParameterFn = glMethod('getParameter');
    if (typeof getParameterFn !== 'function') return undefined;
    let value;
    try {
      value = getParameterFn.call(gl, TEXTURE_BINDING_2D);
    } catch (_queryError) {
      return undefined;
    }
    // WebGL2 getParameter(TEXTURE_BINDING_2D) returns the texture object or
    // null; mocks may return numbers/undefined, which count as unknown.
    if (value === null || (typeof value === 'object' || typeof value === 'function')) return value;
    return undefined;
  }

  // Upload-path bind (M908): texSubImage2D targets whichever texture is
  // bound on unit 0 at call time, so a stale bind cache (external code
  // rebound unit 0 since the last manager call) would silently upload the
  // new pixels into the wrong texture — e.g. modal CJK glyphs rasterized
  // after the menu frame landing in an image/gradient texture while the
  // atlas texture keeps its stale contents. Verify the live binding via
  // getParameter(TEXTURE_BINDING_2D) and bind explicitly on mismatch or
  // unknown; dedup only when GL confirms our handle is bound.
  function forceBindOnActiveUnit(texIdOrNull, handle, unit) {
    const live = readBoundHandleOnActiveUnit();
    if (live !== undefined && Object.is(live, handle)) {
      if (isCachedBound(unit, handle)) {
        suppressBind();
        return false;
      }
      // GL already has our handle bound but the cache did not know:
      // reconcile the cache without a redundant GL bind.
      boundHandleByUnit.set(unit, handle);
      boundTexIdByUnit.set(unit, texIdOrNull);
      if (unit === 0) primaryBoundTexId = texIdOrNull;
      return false;
    }
    gl.bindTexture(TEXTURE_2D, handle);
    recordBind(unit, texIdOrNull, handle);
    return true;
  }

  function bindHandleOnUnit(texIdOrNull, handle, unit) {
    const targetUnit = unit === undefined ? 0 : unit;
    if (isCachedBound(targetUnit, handle)) {
      suppressBind();
      return false;
    }
    let bound = false;
    withActiveUnit(targetUnit, () => {
      bound = bindOnActiveUnit(texIdOrNull, handle, targetUnit);
    });
    return bound;
  }

  // M934: per-texture texParameteri state cache. A texture record carries
  // `appliedParams` (pname enum -> last value issued for that texture) so a
  // redundant re-bind/re-apply of unchanged MIN/MAG_FILTER + WRAP_S/T never
  // re-issues gl.texParameteri. The cache is per TEXTURE (keyed by handle via
  // the record), never per unit, so params can never leak across units: the
  // caller must bind the target handle on the active unit BEFORE calling
  // applyTextureParams. The cache is invalidated with the record on
  // release/destroy (a recreated texture starts with an empty cache, so its
  // initial params always issue) and cleared wholesale by
  // invalidateBindCache()/onContextLost(), because a restored context has
  // fresh GL objects whose parameters hold GL defaults, not our cached
  // values — re-applying after restore must re-issue.
  function applyTextureParams(rec, desired) {
    // `desired` is a Map pname -> value. Only mismatched/missing entries
    // issue; each issued param updates the record cache.
    let issued = 0;
    for (const [pname, value] of desired) {
      if (rec.appliedParams.has(pname) && Object.is(rec.appliedParams.get(pname), value)) {
        texParameteriSuppressedTotal += 1;
        continue;
      }
      gl.texParameteri(TEXTURE_2D, pname, value);
      texParameteriIssuedTotal += 1;
      issued += 1;
      rec.appliedParams.set(pname, value);
    }
    return issued;
  }

  // M1037: per-manager last-known caller UNPACK_* tuple. normalizeUnpackState
  // pins the atlas tuple before every upload, so the pinned interval is
  // exactly the texSubImage2D calls below: upload wrappers restore the
  // snapshot in a finally once the calls return. Without a restore, a game's
  // own later uploads (e.g. Three.js crossy 3D textures expecting its FLIP_Y /
  // alignment) would silently inherit the atlas pins. The snapshot is read
  // live before pinning (single guarded read per getter like M861): the pinned
  // tuple carries no caller information, so a live tuple that still equals the
  // pins must never overwrite the held snapshot. restoreUnpackState() remains
  // a public escape hatch for hosts that manage UNPACK state across a batch
  // of manager calls themselves.
  const UNPACK_PNAMES_EARLY = [];
  if (UNPACK_ROW_LENGTH !== undefined) UNPACK_PNAMES_EARLY.push(UNPACK_ROW_LENGTH);
  if (UNPACK_IMAGE_HEIGHT !== undefined) UNPACK_PNAMES_EARLY.push(UNPACK_IMAGE_HEIGHT);
  if (UNPACK_COLORSPACE_CONVERSION_WEBGL !== undefined) UNPACK_PNAMES_EARLY.push(UNPACK_COLORSPACE_CONVERSION_WEBGL);
  for (const pname of [UNPACK_SKIP_PIXELS, UNPACK_SKIP_ROWS, UNPACK_FLIP_Y_WEBGL, UNPACK_PREMULTIPLY_ALPHA_WEBGL, UNPACK_ALIGNMENT]) {
    if (pname !== undefined && pname !== null) UNPACK_PNAMES_EARLY.push(pname);
  }
  let callerUnpackSnapshot = null;
  let unpackPinsOutstanding = 0;

  function readUnpackSnapshot() {
    const getParam = glMethod('getParameter');
    if (typeof getParam !== 'function') return null;
    const entries = [];
    for (const pname of UNPACK_PNAMES_EARLY) {
      if (pname === undefined || pname === null) continue;
      let v;
      const tracked = readTrackedPixelStore(gl, pname);
      if (tracked !== undefined) {
        v = tracked;
      } else {
        try {
          v = getParam.call(gl, pname);
        } catch (_err) {
          continue;
        }
      }
      if (typeof v === 'number' || typeof v === 'boolean') entries.push([pname, v]);
    }
    return entries;
  }

  // Applies held entries via pixelStorei. Map -> single guarded fn read so a
  // flip-flopping getter can never escape mid-restore.
  function applyUnpackEntries(entries) {
    if (!entries || entries.length === 0) return;
    const pixelStoreiFn = glMethod('pixelStorei');
    if (typeof pixelStoreiFn !== 'function') return;
    for (const [pname, value] of entries) {
      try {
        pixelStoreiFn.call(gl, pname, value);
      } catch (_err) {
        // Best-effort: a throwing restore must never mask the upload.
      }
    }
  }

  function restoreCallerUnpackSnapshot() {
    applyUnpackEntries(callerUnpackSnapshot);
  }

  // Bracket one pinned upload sequence: normalizeUnpackState() pins for the
  // section; done() restores the caller tuple exactly once when the last
  // nested section exits (including on throw). Nested pins (coalesced
  // full-page loop reusing uploadSubRectNow, draw hooks around a flush) must
  // stay pinned for the outer section, so only the outermost exit restores —
  // and only the outermost entry snapshots/re-pins the live UNPACK tuple;
  // nested sections reuse the already-pinned tuple instead of re-querying
  // every UNPACK pname and re-issuing every pin per transfer.
  function unpackPinSection() {
    const nested = unpackPinsOutstanding > 0;
    unpackPinsOutstanding += 1;
    if (!nested) {
      try {
        normalizeUnpackState();
      } catch (err) {
        // M1037 (P1-3): a throwing pixelStorei during the pin must not leak
        // the outstanding-pin counter, or no later upload ever restores.
        unpackPinsOutstanding -= 1;
        if (unpackPinsOutstanding === 0) {
          restoreCallerUnpackSnapshot();
          callerUnpackSnapshot = null;
        }
        throw err;
      }
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      unpackPinsOutstanding -= 1;
      if (unpackPinsOutstanding <= 0) {
        unpackPinsOutstanding = 0;
        restoreCallerUnpackSnapshot();
        callerUnpackSnapshot = null;
      }
    };
  }

  // Pins the unpack state so uploads never inherit external skip/flip/premultiply
  // state (docs/07 §6.1): skip origin 0, no vertical flip, no premultiply, 1-byte alignment.
  // M1463: when the context exposes them, ROW_LENGTH=0 / IMAGE_HEIGHT=0 /
  // COLORSPACE_CONVERSION=Browser default are pinned too (ALIGNMENT stays last).
  const PINNED_UNPACK_VALUES = new Map();
  if (UNPACK_ROW_LENGTH !== undefined) PINNED_UNPACK_VALUES.set(UNPACK_ROW_LENGTH, 0);
  if (UNPACK_IMAGE_HEIGHT !== undefined) PINNED_UNPACK_VALUES.set(UNPACK_IMAGE_HEIGHT, 0);
  if (UNPACK_COLORSPACE_CONVERSION_WEBGL !== undefined) {
    PINNED_UNPACK_VALUES.set(UNPACK_COLORSPACE_CONVERSION_WEBGL, BROWSER_DEFAULT_WEBGL);
  }
  if (UNPACK_SKIP_PIXELS !== undefined && UNPACK_SKIP_PIXELS !== null) PINNED_UNPACK_VALUES.set(UNPACK_SKIP_PIXELS, 0);
  if (UNPACK_SKIP_ROWS !== undefined && UNPACK_SKIP_ROWS !== null) PINNED_UNPACK_VALUES.set(UNPACK_SKIP_ROWS, 0);
  if (UNPACK_FLIP_Y_WEBGL !== undefined && UNPACK_FLIP_Y_WEBGL !== null) PINNED_UNPACK_VALUES.set(UNPACK_FLIP_Y_WEBGL, false);
  if (UNPACK_PREMULTIPLY_ALPHA_WEBGL !== undefined && UNPACK_PREMULTIPLY_ALPHA_WEBGL !== null) {
    PINNED_UNPACK_VALUES.set(UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }
  if (UNPACK_ALIGNMENT !== undefined && UNPACK_ALIGNMENT !== null) PINNED_UNPACK_VALUES.set(UNPACK_ALIGNMENT, 1);

  // M1277: the pin section for one createTexture upload. Byte `data`
  // uploads are transformed in-process (transformUploadPixels) so the
  // standard pin (flip/premultiply off) applies; native `source` uploads
  // instead pin the record's flipY/premultiply through the GL flags so
  // the GPU applies them exactly once. Extra applies happen via the same
  // single guarded pixelStorei read as the standard pin.
  function applyCreateUnpackPins(flipY, premultiplyAlpha) {
    const pixelStoreiFn = glMethod('pixelStorei');
    if (typeof pixelStoreiFn === 'function') {
      if (UNPACK_FLIP_Y_WEBGL !== undefined && UNPACK_FLIP_Y_WEBGL !== null) {
        pixelStoreiFn.call(gl, UNPACK_FLIP_Y_WEBGL, flipY === true);
      }
      if (UNPACK_PREMULTIPLY_ALPHA_WEBGL !== undefined && UNPACK_PREMULTIPLY_ALPHA_WEBGL !== null) {
        pixelStoreiFn.call(gl, UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiplyAlpha === true);
      }
    }
    // M1277: record the standard pinned tuple as this section's caller
    // baseline. applyCreateUnpackPins runs after normalizeUnpackState()
    // already captured the true caller tuple (held in
    // callerUnpackSnapshot since the pin section began), so restoring
    // that snapshot at section exit lands the caller back on its own
    // values — not on our flipped/premultiplied pins. A mock whose
    // getParameter reports no numbers leaves any prior snapshot intact.
    const snap = readUnpackSnapshot();
    if (snap && snap.length > 0) {
      const expected = new Map(PINNED_UNPACK_VALUES);
      if (UNPACK_FLIP_Y_WEBGL !== undefined && UNPACK_FLIP_Y_WEBGL !== null) {
        expected.set(UNPACK_FLIP_Y_WEBGL, flipY === true);
      }
      if (UNPACK_PREMULTIPLY_ALPHA_WEBGL !== undefined && UNPACK_PREMULTIPLY_ALPHA_WEBGL !== null) {
        expected.set(UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiplyAlpha === true);
      }
      const differsFromExpected = snap.some(
        ([pname, value]) => expected.has(pname) && value !== expected.get(pname),
      );
      const matchesExpected = !differsFromExpected && snap.every(
        ([pname, value]) => expected.has(pname) && value === expected.get(pname),
      );
      if (differsFromExpected || (!callerUnpackSnapshot && !matchesExpected)) callerUnpackSnapshot = snap;
    }
  }

  function normalizeUnpackState() {
    // M1037: refresh the caller snapshot from live GL state ONLY when the
    // caller actually re-dirtied something since our last pin (live differs
    // from the pinned tuple). When live still equals the pinned tuple the
    // caller has not touched unpack state, so the previously held snapshot
    // (captured before our first pin) must survive. getParameter is one
    // guarded call per pname (M861-safe); minimal mocks that report no
    // numbers/booleans leave any prior snapshot untouched.
    const snap = readUnpackSnapshot();
    if (snap && snap.length > 0) {
      const differsFromPinned = snap.some(
        ([pname, value]) => PINNED_UNPACK_VALUES.has(pname) && value !== PINNED_UNPACK_VALUES.get(pname),
      );
      // A snapshot that is exactly our own pinned tuple carries no caller
      // information (the tracked pixel-store cache reflects our pin writes),
      // so it is never adopted as the caller tuple to restore.
      const isPinnedTuple = !differsFromPinned && snap.every(
        ([pname, value]) => PINNED_UNPACK_VALUES.has(pname) && value === PINNED_UNPACK_VALUES.get(pname),
      );
      if (differsFromPinned || (!callerUnpackSnapshot && !isPinnedTuple)) callerUnpackSnapshot = snap;
    }
    // Single guarded read (M861 follow-up): re-reading gl.pixelStorei per
    // pin let a flip-flopping getter escape createTexture/updateSubTexture
    // raw; cache the fn and .call(gl, ...) like activeTexture.
    const pixelStoreiFn = glMethod('pixelStorei');
    if (typeof pixelStoreiFn !== 'function') return;
    for (const pname of UNPACK_PNAMES_EARLY) {
      if (PINNED_UNPACK_VALUES.has(pname)) {
        pixelStoreiFn.call(gl, pname, PINNED_UNPACK_VALUES.get(pname));
      }
    }
  }

  // M1463: PIXEL_UNPACK_BUFFER guard. On a shared WebGL2 context external
  // code (streaming/PBO uploaders) may leave a PBO bound; any CPU
  // texStorage2D/texSubImage2D with an ArrayBufferView in that state would
  // be interpreted as a PBO byte offset (or throw INVALID_OPERATION). Every
  // upload bracket reads the live binding, unbinds the PBO for the duration
  // of the upload, and restores the exact previous binding in its finally.
  function uploadPboSnapshot() {
    if (PIXEL_UNPACK_BUFFER === undefined || PIXEL_UNPACK_BUFFER_BINDING === undefined) return null;
    const bindBufferFn = glMethod('bindBuffer');
    if (typeof bindBufferFn !== 'function') return null;
    const getParameterFn = glMethod('getParameter');
    let saved = null;
    let readable = true;
    if (typeof getParameterFn === 'function') {
      try {
        saved = getParameterFn.call(gl, PIXEL_UNPACK_BUFFER_BINDING);
      } catch (_pboQueryError) {
        readable = false;
      }
    } else {
      readable = false;
    }
    if (readable && (saved === null || saved === 0)) {
      return { bindBufferFn, unbound: false, handle: null };
    }
    const handle = readable && (typeof saved === 'object' || typeof saved === 'function' || typeof saved === 'number')
      ? saved
      : null;
    try {
      bindBufferFn.call(gl, PIXEL_UNPACK_BUFFER, null);
    } catch (_pboUnbindError) {
      return null;
    }
    return { bindBufferFn, unbound: true, handle };
  }

  function restoreUploadPbo(snap) {
    if (!snap || !snap.unbound) return;
    try {
      snap.bindBufferFn.call(gl, PIXEL_UNPACK_BUFFER, snap.handle);
    } catch (_pboRestoreError) {
      // Best-effort restore: a failing PBO restore must never mask the upload result.
    }
  }

  // Nested PBO bracket mirroring unpackPinSection: the outermost section
  // snapshots the live PIXEL_UNPACK_BUFFER_BINDING once (unbinding it for the
  // whole upload interval when needed) and restores it once on exit; inner
  // per-rect sections skip the redundant getParameter/bindBuffer churn.
  let pboPinsOutstanding = 0;
  let pboSnapHeld = null;

  function pboPinSection() {
    pboPinsOutstanding += 1;
    if (pboPinsOutstanding === 1) pboSnapHeld = uploadPboSnapshot();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      pboPinsOutstanding -= 1;
      if (pboPinsOutstanding <= 0) {
        pboPinsOutstanding = 0;
        const snap = pboSnapHeld;
        pboSnapHeld = null;
        restoreUploadPbo(snap);
      }
    };
  }

  // M1463: opt-in ambient primary-binding restore (preserveGLState:true).
  function capturePrimaryForUpload() {
    if (!preserveGLStateOption) return null;
    return savePrimaryBinding();
  }

  function restorePrimaryForUpload(saved) {
    if (!saved) return;
    try {
      restorePrimaryBindingValue(saved);
    } catch (_restorePrimaryError) {
      boundHandleByUnit.delete(0);
      boundTexIdByUnit.delete(0);
      primaryBoundTexId = null;
    }
  }

  // Copies a tightly packed `w x h` sub-rect of pixel bytes `src` (row stride
  // `srcStridePx * bpp`) into `dst` at (x, y) (row stride `dstStridePx * bpp`).
  function blitIntoMirror(dst, dstStridePx, x, y, w, h, src, srcStridePx, bpp) {
    const rowBytes = w * bpp;
    const srcStride = srcStridePx * bpp;
    for (let row = 0; row < h; row += 1) {
      const srcStart = row * srcStride;
      const dstStart = ((y + row) * dstStridePx + x) * bpp;
      if (srcStart + rowBytes > src.length || dstStart + rowBytes > dst.length) return false;
      dst.set(src.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
  }

  function copyFullToShadow(target, source, byteLength) {
    if (!target || target.length !== byteLength) {
      const next = new Uint8Array(byteLength);
      next.set(source.subarray(0, byteLength));
      return next;
    }
    target.set(source.subarray(0, byteLength));
    return target;
  }

  function ensureMirror(rec, seedPixels) {
    let mirror = atlasMirrors.get(rec.texId);
    if (mirror && mirror.length === rec.byteLength) return mirror;
    mirror = new Uint8Array(rec.byteLength);
    if (seedPixels && seedPixels.length >= rec.byteLength) {
      mirror.set(seedPixels.subarray(0, rec.byteLength));
    }
    atlasMirrors.set(rec.texId, mirror);
    return mirror;
  }

  // Read live pixel bytes + pixel stride width from a page-like object.
  function readPagePixels(page) {
    if (!page || typeof page !== 'object') return null;
    let raw = null;
    try {
      raw = typeof page.getPixels === 'function' ? page.getPixels() : page.data;
    } catch (_err) {
      return null;
    }
    if (!raw) return null;
    try {
      const view = asPixelView(raw, 'r8', 'data');
      const pw = Number(page.width);
      return { pixels: view, width: Number.isInteger(pw) && pw > 0 ? pw : 0 };
    } catch (_err) {
      return null;
    }
  }

  // Diff incoming full-page bytes against the GPU shadow (what is actually on
  // the GPU now) into <= maxRects coalesced dirty sub-rects. Row runs bridge
  // tiny <=2 texel gaps and coalesce incrementally so pathological scattered
  // input never blows up the rect list.
  function diffFullPageRects(pixels, shadow, width, height, bpp) {
    const rowStride = width * bpp;
    let rects = [];
    let pendingRow = null;
    const flushRun = () => {
      if (!pendingRow) return;
      rects.push(pendingRow);
      pendingRow = null;
      if (rects.length >= 48) {
        rects = coalesceDirtyRects(rects, {
          width,
          height,
          maxRects: Math.max(maxDirtyRects, 8),
          unionAreaRatio,
        });
      }
    };
    const bpp4 = bpp === 4;
    for (let y = 0; y < height; y += 1) {
      const rowBase = y * rowStride;
      let x = 0;
      while (x < width) {
        const i0 = rowBase + x * bpp;
        let differs = false;
        if (bpp4) {
          differs = pixels[i0] !== shadow[i0]
            || pixels[i0 + 1] !== shadow[i0 + 1]
            || pixels[i0 + 2] !== shadow[i0 + 2]
            || pixels[i0 + 3] !== shadow[i0 + 3];
        } else {
          for (let b = 0; b < bpp; b += 1) {
            if (pixels[i0 + b] !== shadow[i0 + b]) { differs = true; break; }
          }
        }
        if (!differs) {
          x += 1;
          continue;
        }
        const startX = x;
        let lastDiff = x;
        let scanX = x + 1;
        while (scanX < width) {
          const i1 = rowBase + scanX * bpp;
          let scanDiffers = false;
          if (bpp4) {
            scanDiffers = pixels[i1] !== shadow[i1]
              || pixels[i1 + 1] !== shadow[i1 + 1]
              || pixels[i1 + 2] !== shadow[i1 + 2]
              || pixels[i1 + 3] !== shadow[i1 + 3];
          } else {
            for (let b = 0; b < bpp; b += 1) {
              if (pixels[i1 + b] !== shadow[i1 + b]) { scanDiffers = true; break; }
            }
          }
          if (scanDiffers) {
            lastDiff = scanX;
            scanX += 1;
            continue;
          }
          let bridged = -1;
          for (let gap = 1; gap <= 2 && scanX + gap < width; gap += 1) {
            const i2 = rowBase + (scanX + gap) * bpp;
            let gapDiffers = false;
            if (bpp4) {
              gapDiffers = pixels[i2] !== shadow[i2]
                || pixels[i2 + 1] !== shadow[i2 + 1]
                || pixels[i2 + 2] !== shadow[i2 + 2]
                || pixels[i2 + 3] !== shadow[i2 + 3];
            } else {
              for (let b = 0; b < bpp; b += 1) {
                if (pixels[i2 + b] !== shadow[i2 + b]) { gapDiffers = true; break; }
              }
            }
            if (gapDiffers) {
              bridged = scanX + gap;
              break;
            }
          }
          if (bridged === -1) break;
          scanX = bridged;
        }
        // M85 R3: merge vertically adjacent runs within this diff — an
        // edge-adjacent successor (same x-span) extends the pending run
        // instead of pushing a second rect the final coalesce would fuse
        // anyway. This only collapses runs coalesceDirtyRects would have
        // merged with certainty (overlapX > 0 && overlapY >= 0); any other
        // adjacency (overlapping x-spans on adjacent rows, ratio merges)
        // still goes through coalesce unchanged.
        if (pendingRow
          && pendingRow.y + pendingRow.h === y
          && pendingRow.x === startX
          && pendingRow.w === lastDiff - startX + 1) {
          pendingRow.h += 1;
        } else {
          flushRun();
          pendingRow = { x: startX, y, w: lastDiff - startX + 1, h: 1 };
        }
        x = lastDiff + 1;
      }
    }
    flushRun();
    return coalesceDirtyRects(rects, { width, height, maxRects: maxDirtyRects, unionAreaRatio });
  }

  // Perform an immediate sub-rect upload from a tightly packed buffer
  // (UNPACK_ALIGNMENT=1 via normalizeUnpackState). Updates the GPU shadow on
  // success only so the shadow always mirrors real GL texture contents.
  function uploadSubRectNow(rec, x, y, width, height, pixels) {
    // M1463: a partial sub-rect upload is only legal into full-size immutable
    // storage that was actually allocated via texStorage2D — never into an
    // unallocated or mismatched texture.
    if (rec.allocated !== true || rec.storageWidth !== rec.width || rec.storageHeight !== rec.height) {
      throw structuredError(
        Error,
        'ERR_AIR_TEXTURE_NOT_ALLOCATED',
        'createTextureManager: sub-rect upload requires full-size storage allocated via texStorage2D',
        { texId: rec.texId },
      );
    }
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height)
      || x < 0 || y < 0 || width <= 0 || height <= 0
      || x + width > rec.width || y + height > rec.height) {
      throw new RangeError(
        `uploadSubRectNow: region (${x}, ${y}, ${width}, ${height}) exceeds texture size ${rec.width}x${rec.height}`,
      );
    }
    const byteLength = width * height * rec.bytesPerPixel;
    let failed = false;
    // M1037: the pin interval is exactly this upload; the finally restores
    // the caller's UNPACK_* tuple (on success, false-return and throw).
    const restoreUnpack = unpackPinSection();
    let restorePbo = null;
    let savedPrimary = null;
    try {
    savedPrimary = capturePrimaryForUpload();
    restorePbo = pboPinSection();
    withActiveUnit(0, () => {
      forceBindOnActiveUnit(rec.texId, rec.handle, 0);
      // M1037: a `false` return is failure exactly like a throw — do not
      // account bytes or touch the GPU shadow; caller retains dirty rects.
      if (gl.texSubImage2D(TEXTURE_2D, 0, x, y, width, height, rec.glFormat, rec.type, pixels) === false) {
        failed = true;
        return;
      }
      uploadBytesFrame += byteLength;
      uploadBytesTotal += byteLength;
      uploadsFrame += 1;
      uploadsTotal += 1;
    });
    } finally {
      restorePrimaryForUpload(savedPrimary);
      if (restorePbo) restorePbo();
      restoreUnpack();
    }
    if (failed) return false;
    const shadow = atlasGpuShadows.get(rec.texId);
    if (shadow && shadow.length === rec.byteLength) {
      // M85 R3: a full-width sub-rect is one contiguous span of the
      // preimage — copy it with a single native set() (identical bytes).
      if (x === 0 && width === rec.width && pixels instanceof Uint8Array) {
        const start = y * rec.width * rec.bytesPerPixel;
        const len = height * rec.width * rec.bytesPerPixel;
        if (start + len <= shadow.length && len <= pixels.length) {
          shadow.set(pixels.subarray(0, len), start);
        } else {
          blitIntoMirror(shadow, rec.width, x, y, width, height, pixels, width, rec.bytesPerPixel);
        }
      } else {
        blitIntoMirror(shadow, rec.width, x, y, width, height, pixels, width, rec.bytesPerPixel);
      }
    }
    pendingUploadRectsFlushed += 1;
    return byteLength;
  }

  // Save and restore unit 0's live TEXTURE_BINDING_2D around deferred flushes
  // that run inside draw hooks (after the renderer already bound its draw
  // texture). Reconciles the manager's unit-0 bind cache without touching the
  // M934 per-texture appliedParams cache.
  function savePrimaryBinding() {
    // Query live binding only when the context exposes TEXTURE_BINDING_2D as a
    // real constant (all real WebGL2 contexts do). Minimal mocks that omit the
    // constant return null from getParameter for unknown pnames even while a
    // texture is bound — trusting that null would wrongly unbind unit 0. For
    // such mocks fall back to manager's last-known unit-0 handle cache.
    let live;
    let hasConst = false;
    try {
      hasConst = gl.TEXTURE_BINDING_2D !== undefined && gl.TEXTURE_BINDING_2D !== null;
    } catch (_err) {
      hasConst = false;
    }
    if (hasConst) {
      live = withActiveUnit(0, () => readBoundHandleOnActiveUnit());
    }
    if (live !== undefined) return { known: true, handle: live };
    if (boundHandleByUnit.has(0)) return { known: true, handle: boundHandleByUnit.get(0) };
    return { known: false, handle: null };
  }

  function restorePrimaryBindingValue(savedOrHandle) {
    const isRecord = savedOrHandle !== null && typeof savedOrHandle === 'object'
      && Object.prototype.hasOwnProperty.call(savedOrHandle, 'known')
      && Object.prototype.hasOwnProperty.call(savedOrHandle, 'handle');
    const saved = isRecord ? savedOrHandle : { known: true, handle: savedOrHandle ?? null };
    if (!saved.known) {
      boundHandleByUnit.delete(0);
      boundTexIdByUnit.delete(0);
      primaryBoundTexId = null;
      return;
    }
    withActiveUnit(0, () => {
      gl.bindTexture(TEXTURE_2D, saved.handle);
    });
    const mapped = saved.handle !== null ? byHandle.get(saved.handle) : undefined;
    const tid = mapped !== undefined ? mapped : null;
    boundHandleByUnit.set(0, saved.handle);
    boundTexIdByUnit.set(0, tid);
    primaryBoundTexId = tid;
  }

  // Draw-hook context preservation: uploads pin UNPACK_* state, so a flush run
  // inside a draw hook must also restore the caller's UNPACK_* values before
  // the real draw executes. Direct updateSubTexture calls are unchanged (they
  // still leave ALIGNMENT=1 pinned as contract tests require).
  const UNPACK_PNAMES = UNPACK_PNAMES_EARLY;

  function saveUploadContextForDraw() {
    // pixelStorei state is only readable via getParameter; if unavailable we
    // omit unknown pnames (never guess fake values). When GL still shows
    // exactly our pinned tuple the live read carries no caller information:
    // the snapshot taken just before pinning is the exact value the pre-draw
    // caller configured (M1037), so keep it instead of the pinned tuple.
    const live = readUnpackSnapshot();
    const pinned = live !== null && live.length > 0 && live.every(
      ([pname, value]) => PINNED_UNPACK_VALUES.has(pname) && value === PINNED_UNPACK_VALUES.get(pname),
    );
    const unpack = pinned ? (callerUnpackSnapshot ? callerUnpackSnapshot.slice() : []) : (live || []);
    const pbo = uploadPboSnapshot();
    return { primary: savePrimaryBinding(), unpack, pbo };
  }

  function restoreUploadContextForDraw(ctx) {
    if (!ctx) return;
    restorePrimaryBindingValue(ctx.primary);
    applyUnpackEntries(ctx.unpack);
    if (ctx.pbo) restoreUploadPbo(ctx.pbo);
  }

  function queueAtlasDirty(texIdOrKey, update = {}) {
    const rec = requireRecord(texIdOrKey, 'queueAtlasUpdate');
    const u = isObjectLike(update) ? update : {};
    const width = rec.width;
    const height = rec.height;
    const bpp = rec.bytesPerPixel;
    const hasData = u.data !== undefined && u.data !== null;
    const hasPage = Boolean(u.page && typeof u.page === 'object');

    const hasRect = u.rect !== undefined || u.x !== undefined || u.y !== undefined
      || u.width !== undefined || u.height !== undefined || u.w !== undefined || u.h !== undefined;
    const raw = u.rect !== undefined && u.rect !== null ? u.rect : u;
    const rx = raw.x === undefined ? 0 : Number(raw.x);
    const ry = raw.y === undefined ? 0 : Number(raw.y);
    const rw = raw.w !== undefined ? Number(raw.w) : (raw.width !== undefined ? Number(raw.width) : width);
    const rh = raw.h !== undefined ? Number(raw.h) : (raw.height !== undefined ? Number(raw.height) : height);
    const full = u.full === true || (!hasRect && !hasData && !hasPage);

    // Validate data length up-front so invalid calls throw before any state mutation.
    let dataView = null;
    if (hasData) {
      dataView = asPixelView(u.data, rec.format, 'data');
      const expected = full ? rec.byteLength : Math.max(0, rw) * Math.max(0, rh) * bpp;
      if (dataView.byteLength < expected) {
        throw new RangeError(`queueAtlasUpdate: data byteLength ${dataView.byteLength} is smaller than required ${expected}`);
      }
    }

    let mirror = atlasMirrors.get(rec.texId);
    if (!mirror || mirror.length !== rec.byteLength) {
      // If this texture's initial contents came from a native `source` rather
      // than pixel `data`, we have no CPU copy of its clean pixels; deferring
      // partial sub-rects from an empty mirror would overwrite clean pixels
      // with zeros. Fall back to an immediate exact partial upload instead.
      if (rec.nativeSourceOnly) {
        if (full && !hasData && !hasPage) {
          throw new RangeError('queueAtlasUpdate: full defer on a native-source texture requires data or page');
        }
        if (!full) {
          const n = normalizeDirtyRect({ x: rx, y: ry, w: rw, h: rh }, width, height);
          if (n && dataView) {
            const tight = extractTightlyPackedSubRect(dataView, Math.max(1, Math.floor(rw)), {
              x: n.x - Math.floor(Number(rx)),
              y: n.y - Math.floor(Number(ry)),
              w: n.w,
              h: n.h,
            }, bpp);
            if (tight) {
              api.updateSubTexture(rec.texId, { x: n.x, y: n.y, width: n.w, height: n.h, data: tight });
              return true;
            }
          }
        }
      }
      // Seed mirror from real texture contents (GPU shadow = exact last uploaded
      // bytes), never blind zeros when prior pixel contents exist.
      const gpuShadow = atlasGpuShadows.get(rec.texId);
      mirror = ensureMirror(rec, gpuShadow || null);
    }

    if (full) {
      if (dataView) {
        ensureMirror(rec).set(dataView.subarray(0, rec.byteLength));
      } else if (hasPage) {
        const pp = readPagePixels(u.page);
        if (pp && pp.pixels.length >= rec.byteLength) {
          // Copy using page row stride (handles matching-width atlas pages).
          const srcStridePx = pp.width > 0 ? pp.width : width;
          if (srcStridePx === width) {
            mirror.set(pp.pixels.subarray(0, rec.byteLength));
          } else {
            blitIntoMirror(mirror, width, 0, 0, width, height, pp.pixels, srcStridePx, bpp);
          }
        }
      } else if (rec.nativeSourceOnly) {
        throw new RangeError('queueAtlasUpdate: full defer on a native-source texture requires data or page');
      }
      if (hasData || hasPage) rec.nativeSourceOnly = false;
      atlasBatcher.markFull(rec.texId, { width, height });
      queuedDirtyRectsTotal += 1;
      return true;
    }

    // Stage page pixels first, then staged `data` on top so `data` always wins
    // for the queued rect even when both `page` and `data` are passed (P2-2).
    // Work in source coordinates before atlas-bound clipping so rects that
    // partially extend past (0,0) still copy the right sub-rect offsets.
    const norm = normalizeDirtyRect({ x: rx, y: ry, w: rw, h: rh }, width, height);
    if (norm && hasPage) {
      const pp = readPagePixels(u.page);
      if (pp && pp.width > 0) {
        const originX = Math.floor(Number(rx));
        const originY = Math.floor(Number(ry));
        const pageMaxRow = Math.floor(pp.pixels.length / (pp.width * bpp));
        const cx0 = Math.max(norm.x, originX, 0);
        const cy0 = Math.max(norm.y, originY, 0);
        const cx1 = Math.min(norm.x + norm.w, originX + Math.floor(rw), width, pp.width);
        const cy1 = Math.min(norm.y + norm.h, originY + Math.floor(rh), height, pageMaxRow);
        for (let row = cy0; row < cy1; row += 1) {
          const sOff = (row * pp.width + cx0) * bpp;
          const dOff = (row * width + cx0) * bpp;
          const len = (cx1 - cx0) * bpp;
          if (len > 0 && sOff + len <= pp.pixels.length && dOff + len <= mirror.length) {
            mirror.set(pp.pixels.subarray(sOff, sOff + len), dOff);
          }
        }
      }
    }
    if (norm && dataView) {
      // `data` is tightly packed rw x rh starting at (rx, ry); map the
      // normalized atlas rect back into data's local (0..rw, 0..rh) coordinates.
      const originX = Math.floor(Number(rx));
      const originY = Math.floor(Number(ry));
      const dataRowStride = Math.max(1, Math.floor(rw));
      const localX = norm.x - originX;
      const localY = norm.y - originY;
      if (localX === 0 && localY === 0 && norm.w === dataRowStride
        && dataView.byteLength >= norm.w * norm.h * bpp) {
        // Common case: the queued rect covers full data rows from the data
        // origin — blit directly from the caller's buffer instead of
        // allocating and copying an intermediate tightly packed sub-rect.
        blitIntoMirror(mirror, width, norm.x, norm.y, norm.w, norm.h, dataView, dataRowStride, bpp);
      } else {
        const local = { x: localX, y: localY, w: norm.w, h: norm.h };
        const tight = extractTightlyPackedSubRect(dataView, dataRowStride, local, bpp);
        if (tight) {
          blitIntoMirror(mirror, width, norm.x, norm.y, norm.w, norm.h, tight, norm.w, bpp);
        }
      }
    }
    const added = atlasBatcher.markDirty(rec.texId, { x: rx, y: ry, w: rw, h: rh }, { width, height });
    if (added) queuedDirtyRectsTotal += 1;
    return added;
  }

  function flushAtlasUploadsInternal(texFilter) {
    // Nothing pending for this filter: skip the GL state snapshot/pin/restore
    // bracket entirely (an idle flush used to query and re-issue every UNPACK
    // flag for zero transfers).
    if (texFilter !== undefined) {
      if (!atlasBatcher.hasPending(texFilter)) return { uploaded: 0, rects: 0, bytes: 0 };
    } else if (!atlasBatcher.hasAnyPending()) {
      return { uploaded: 0, rects: 0, bytes: 0 };
    }
    // M1037: one pin section per flush; inner uploadSubRectNow sections stay
    // pinned (no restore/repin churn between transfers) and the caller
    // tuple lands back exactly once when the flush returns or throws.
    const restoreUnpack = unpackPinSection();
    const restorePbo = pboPinSection();
    try {
      return flushAtlasUploadsInner(texFilter);
    } finally {
      restorePbo();
      restoreUnpack();
    }
  }

  function flushAtlasUploadsInner(texFilter) {
    // Filtered flushes (per-atlas-page flushAtlasUploads(texId) calls from the
    // glyph uploader) only need to visit that texture: skip building/scanning
    // the full pending-key list when nothing is queued for it.
    const keys = texFilter !== undefined ? [texFilter] : atlasBatcher.pendingKeys();
    if (keys.length === 0) return { uploaded: 0, rects: 0, bytes: 0 };
    let uploaded = 0;
    let rects = 0;
    let bytes = 0;
    for (const key of keys) {
      if (texFilter !== undefined && key !== texFilter) continue;
      const rec = byId.get(key);
      if (!rec) {
        atlasBatcher.clear(key);
        continue;
      }
      const snapshot = atlasBatcher.peek(key);
      const mirror = atlasMirrors.get(rec.texId);
      if (!mirror || mirror.length !== rec.byteLength) {
        // No full-size CPU mirror to draw from: keep pending rather than
        // fabricating pixels, and leave dirty state intact.
        continue;
      }
      let escalatedFull = false;
      let transfers;
      if (snapshot.full) {
        transfers = [{ x: 0, y: 0, width: rec.width, height: rec.height }];
      } else {
        const rectTransfers = snapshot.rects.map((r) => ({ x: r.x, y: r.y, width: r.w, height: r.h }));
        const pageArea = rec.width * rec.height;
        let dirtyArea = 0;
        for (const t of rectTransfers) dirtyArea += t.width * t.height;
        if (rectTransfers.length > 0 && pageArea > 0 && dirtyArea > dirtyAreaFullThreshold * pageArea) {
          // M1463: coalesced dirty area above the full-page threshold uploads
          // the whole page in one transfer instead of several large sub-rects.
          escalatedFull = true;
          transfers = [{ x: 0, y: 0, width: rec.width, height: rec.height }];
        } else {
          transfers = rectTransfers;
        }
      }

      // Extract all buffers BEFORE clearing so a failed GL call never drops
      // unsent pixels silently; on failure re-mark full so a later flush repairs.
      const payloads = [];
      let extractFailed = false;
      for (const t of transfers) {
        if (t.width === rec.width && t.height === rec.height && t.x === 0 && t.y === 0) {
          payloads.push(new Uint8Array(mirror));
        } else {
          const tight = extractTightlyPackedSubRect(mirror, rec.width, t, rec.bytesPerPixel);
          if (!tight) { extractFailed = true; break; }
          payloads.push(tight);
        }
      }
      if (extractFailed) {
        // M1037: retry the exact peeked rects first; only a persistently
        // unextractable mirror escalates — a single extract failure keeps
        // accounting visible via pending state + failure counters.
        flushFailuresTotal += 1;
        flushRetryRectsTotal += transfers.length;
        lastFlushFailure = { texId: rec.texId, reason: 'extract-failed', rects: transfers.length };
        atlasBatcher.restore(key, snapshot);
        continue;
      }

      // M1037 failure-atomic flush: peek first (snapshot above), consume ONLY
      // after every texSubImage2D succeeds. texSubImage2D returning `false`
      // is treated as failure exactly like a throw (some GL wrappers signal
      // failure that way) — pending rects are restored so the next flush
      // retries the exact unsent rects instead of losing them or falling
      // back to a blunt full-page re-upload.
      atlasBatcher.consume(key);
      let failureError = null;
      let failureIndex = -1;
      for (let i = 0; i < transfers.length; i += 1) {
        const t = transfers[i];
        let result;
        try {
          result = uploadSubRectNow(rec, t.x, t.y, t.width, t.height, payloads[i]);
        } catch (err) {
          failureError = err;
          failureIndex = i;
          break;
        }
        if (result === false) {
          failureError = new Error('createTextureManager.flushAtlasUploads: texSubImage2D returned false');
          failureIndex = i;
          break;
        }
        bytes += result;
        uploaded += 1;
        rects += 1;
      }
      if (failureError) {
        // M1037: record failure BEFORE rethrow (visible even to no-catch
        // callers via getAtlasDirtyStats); re-mark exact unsent rects.
        // Re-mark only the FAILED + unsent rects (already-uploaded prefix is
        // on the GPU and tracked in gpuShadow); never drop to full silently.
        const remaining = transfers.slice(failureIndex).map((t) => ({ x: t.x, y: t.y, w: t.width, h: t.height }));
        const restoreSnap = snapshot.full || escalatedFull
          ? { full: true, rects: [] }
          : { full: false, rects: remaining };
        atlasBatcher.restore(key, restoreSnap);
        flushFailuresTotal += 1;
        flushRetryRectsTotal += remaining.length;
        lastFlushFailure = { texId: rec.texId, reason: 'upload-failed', rects: remaining.length };
        throw failureError;
      }
      pendingUploadsFlushed += 1;
    }
    return { uploaded, rects, bytes };
  }

  function ensureDrawHooks() {
    if (removeDrawHooks || autoDrawHookOption !== true) return;
    if (installingDrawHook) return;
    installingDrawHook = true;
    try {
      const candidates = [
        'drawArrays',
        'drawElements',
        'drawArraysInstanced',
        'drawElementsInstanced',
        'drawRangeElements',
        'blitFramebuffer',
        'copyTexSubImage2D',
        'readPixels',
      ];
      const originals = [];
      for (const name of candidates) {
        let fn;
        try {
          fn = gl[name];
        } catch (_err) {
          fn = undefined;
        }
        if (typeof fn !== 'function') continue;
        const wrapped = function batchedDrawHook(...args) {
          // Idle draw: nothing queued, so skip the UNPACK/PBO/primary-binding
          // snapshot+restore bracket entirely and call the real draw directly.
          if (!atlasBatcher.hasAnyPending()) return fn.apply(this, args);
          const ctx = saveUploadContextForDraw();
          const restore = () => {
            try {
              restoreUploadContextForDraw(ctx);
            } catch (_restoreError) {
              boundHandleByUnit.delete(0);
              boundTexIdByUnit.delete(0);
              primaryBoundTexId = null;
            }
          };
          try {
            api.flushAtlasUploads();
          } catch (err) {
            restore();
            throw err;
          }
          // Restore unit 0's bound texture and UNPACK state BEFORE the real
          // draw runs so the draw samples what the renderer bound/configured.
          restore();
          return fn.apply(this, args);
        };
        try {
          gl[name] = wrapped;
          originals.push([name, fn]);
        } catch (_assignError) {
          // Non-writable GL method (some mocks / host bindings): bindTexture
          // and explicit flush hooks still cover the draw boundary.
        }
      }
      if (originals.length > 0) {
        removeDrawHooks = () => {
          for (const [name, fn] of originals) {
            try {
              if (gl[name] !== undefined) gl[name] = fn;
            } catch (_restoreError) {
              // best-effort restore
            }
          }
          removeDrawHooks = null;
        };
      }
    } finally {
      installingDrawHook = false;
    }
  }

  if (autoDrawHookOption === true) {
    ensureDrawHooks();
  }

  function variantBucketString(key) {
    return typeof key === 'string' ? key : String(key);
  }

  function variantIndexGet(key, code) {
    if (key === undefined || key === null || code < 0) return undefined;
    const bucket = byKey.get(variantBucketString(key));
    return bucket === undefined ? undefined : bucket.get(code);
  }

  function variantIndexSet(key, code, texId) {
    if (key === undefined || key === null || code < 0) return;
    const stringKey = variantBucketString(key);
    let bucket = byKey.get(stringKey);
    if (bucket === undefined) {
      bucket = new Map();
      byKey.set(stringKey, bucket);
    }
    bucket.set(code, texId);
  }

  function variantIndexDelete(key, code, texId) {
    if (key === undefined || key === null || code < 0) return;
    const stringKey = variantBucketString(key);
    const bucket = byKey.get(stringKey);
    if (bucket === undefined) return;
    if (bucket.get(code) === texId) bucket.delete(code);
    if (bucket.size === 0) byKey.delete(stringKey);
  }

  function resolveRecord(texIdOrKey) {
    if (texIdOrKey === null || texIdOrKey === undefined) return null;
    if (typeof texIdOrKey === 'number') {
      return byId.get(texIdOrKey) || null;
    }
    // M1277: the nested index is keyed by String(caller key), so a bare
    // caller key only visits its own variant bucket (first live record
    // wins, oldest texId first for determinism) instead of every texture.
    if (typeof texIdOrKey === 'string') {
      const bucket = byKey.get(texIdOrKey);
      if (bucket !== undefined) {
        let best = null;
        for (const id of bucket.values()) {
          const rec = byId.get(id);
          if (rec !== undefined && rec.key === texIdOrKey && (best === null || rec.texId < best.texId)) best = rec;
        }
        if (best !== null) return best;
      }
    }
    if (isObjectLike(texIdOrKey)) {
      // Single guarded read (M861): a throwing texId getter resolves as
      // unknown (has() false, release() no-op) instead of escaping every
      // lookup; reading once also pins flip-flopping getters.
      let embeddedTexId;
      try {
        embeddedTexId = texIdOrKey.texId;
      } catch (_texIdReadError) {
        embeddedTexId = undefined;
      }
      if (embeddedTexId !== undefined && byId.has(embeddedTexId)) {
        return byId.get(embeddedTexId);
      }
      if (byHandle.has(texIdOrKey)) {
        return byId.get(byHandle.get(texIdOrKey));
      }
    }
    return null;
  }

  function requireRecord(texIdOrKey, operation) {
    const rec = resolveRecord(texIdOrKey);
    if (!rec) {
      throw new Error(`createTextureManager.${operation}: unknown texture ${describeValue(texIdOrKey)}`);
    }
    return rec;
  }

  function formatEnumInfo(formatName, colorSpaceName) {
    const spec = FORMAT_SPECS[formatName];
    // M1277: sRGB-aware storage for rgba8 only; r8/rgba32f keep their
    // linear internal formats regardless of the requested colorSpace.
    let internalFormat = constOf(spec.internalName);
    if (colorSpaceName === 'srgb' && formatName === 'rgba8' && SRGB8_ALPHA8 !== undefined && SRGB8_ALPHA8 !== null) {
      internalFormat = SRGB8_ALPHA8;
    }
    return {
      internalFormat,
      format: constOf(spec.formatName),
      type: constOf(spec.typeName),
      bytesPerPixel: spec.bytesPerPixel,
    };
  }

  // M1277: resolve a stored filter *name* to its live GL enum (with the
  // fallback table for constants a minimal mock omits).
  function filterNameToEnum(name) {
    switch (name) {
      case 'nearest': return NEAREST;
      case 'nearest-mipmap-nearest': return NEAREST_MIPMAP_NEAREST;
      case 'linear-mipmap-nearest': return LINEAR_MIPMAP_NEAREST;
      case 'nearest-mipmap-linear': return NEAREST_MIPMAP_LINEAR;
      case 'linear-mipmap-linear': return LINEAR_MIPMAP_LINEAR;
      default: return LINEAR;
    }
  }

  function wrapNameToEnum(name) {
    if (name === 'repeat') return REPEAT;
    if (name === 'mirrored-repeat') return MIRRORED_REPEAT;
    return CLAMP_TO_EDGE;
  }

  function destroyRecord(rec) {
    if (!byId.has(rec.texId)) return false;
    atlasBatcher.clear(rec.texId);
    atlasMirrors.delete(rec.texId);
    atlasGpuShadows.delete(rec.texId);
    pinnedTexIds.delete(rec.texId);
    // Unaccount before the host delete so a throwing gl.deleteTexture can
    // neither wedge the record half-live nor lose the accounting (M774;
    // mirrors the create-failure rollback below).
    byId.delete(rec.texId);
    byHandle.delete(rec.handle);
    // M1277: the nested key index is keyed by caller key + variant code;
    // drop only this record's own entry.
    variantIndexDelete(rec.key, rec.variantCode, rec.texId);
    texturesReleasedTotal += 1;
    totalTextureBytes -= rec.byteLength;
    for (const [unit, boundHandle] of Array.from(boundHandleByUnit.entries())) {
      if (Object.is(boundHandle, rec.handle)) {
        boundHandleByUnit.delete(unit);
        boundTexIdByUnit.delete(unit);
        if (unit === 0) {
          primaryBoundTexId = null;
        }
      }
    }
    if (primaryBoundTexId === rec.texId) {
      primaryBoundTexId = null;
    }
    // Single guarded read + cached call (M861 follow-up, mirroring
    // pixelStorei): a flip-flopping deleteTexture getter must not escape
    // release()/destroyAll() raw after accounting already completed.
    const deleteTextureFn = glMethod('deleteTexture');
    if (typeof deleteTextureFn === 'function') {
      deleteTextureFn.call(gl, rec.handle);
    }
    return true;
  }

  const api = {
    createTexture(createOptions = {}) {
      if (!isObjectLike(createOptions)) {
        throw new TypeError('createTexture: options must be an object');
      }
      const key = createOptions.key !== undefined && createOptions.key !== null ? createOptions.key : undefined;
      const width = requirePositiveInt(createOptions.width, 'width');
      const height = requirePositiveInt(createOptions.height, 'height');
      const formatName = createOptions.format === undefined || createOptions.format === null
        ? 'rgba8'
        : safeLowerString(createOptions.format);
      if (!Object.prototype.hasOwnProperty.call(FORMAT_SPECS, formatName)) {
        throw new RangeError(`createTexture: unsupported format "${describeValue(createOptions.format)}" (expected rgba8, r8 or rgba32f)`);
      }
      // M1277: resolve every upload/sampling option into its canonical
      // effective value BEFORE any cache lookup, so the key space below
      // can never alias two different effective configurations.
      const colorSpaceName = normalizeColorSpaceOption(createOptions);
      const flipY = readBooleanOption(createOptions, 'flipY');
      const premultiplyAlpha = readBooleanOption(createOptions, 'premultiplyAlpha');
      const wrapSName = resolveWrapOption(createOptions, 'wrapS', 'wrap');
      const wrapTName = resolveWrapOption(createOptions, 'wrapT', 'wrap');
      // An explicitly spelled wrap axis must name a known mode (the legacy
      // single-axis `wrap` keeps its pinned RangeError contract too).
      const rawWrapS = readHintField(createOptions, 'wrapS');
      const rawWrapT = readHintField(createOptions, 'wrapT');
      const rawWrap = readHintField(createOptions, 'wrap');
      if (rawWrapS !== undefined && rawWrapS !== null && normalizeWrapName(rawWrapS) === null) {
        throw new RangeError(`createTexture: unsupported wrapS "${describeValue(rawWrapS)}" (expected clamp, repeat or mirrored-repeat)`);
      }
      if (rawWrapT !== undefined && rawWrapT !== null && normalizeWrapName(rawWrapT) === null) {
        throw new RangeError(`createTexture: unsupported wrapT "${describeValue(rawWrapT)}" (expected clamp, repeat or mirrored-repeat)`);
      }
      if ((rawWrapS === undefined || rawWrapS === null) && (rawWrapT === undefined || rawWrapT === null)
        && rawWrap !== undefined && rawWrap !== null && normalizeWrapName(rawWrap) === null) {
        throw new RangeError(`createTexture: unsupported wrap "${describeValue(rawWrap)}" (expected clamp or repeat)`);
      }
      let resolvedMinFilter = normalizeMinFilterName(createOptions);
      let resolvedMagFilter = normalizeMagFilterName(createOptions);
      const mipmapsWanted = readBooleanOption(createOptions, 'mipmaps');
      if (mipmapsWanted && resolvedMinFilter !== null && !MIPMAP_MIN_FILTERS.has(resolvedMinFilter)) {
        throw new RangeError('createTexture: mipmaps:true requires a mipmap minFilter (e.g. linear-mipmap-linear)');
      }
      if (mipmapsWanted && resolvedMinFilter === null) {
        resolvedMinFilter = 'linear-mipmap-linear';
      }
      const enums = formatEnumInfo(formatName, colorSpaceName);

      let filterName = createOptions.filter === undefined || createOptions.filter === null
        ? (formatName === 'rgba32f' ? 'nearest' : 'linear')
        : safeLowerString(createOptions.filter);
      if (filterName !== 'linear' && filterName !== 'nearest' && !MIPMAP_MIN_FILTERS.has(filterName)) {
        throw new RangeError(`createTexture: unsupported filter "${describeValue(createOptions.filter)}" (expected linear or nearest)`);
      }
      // M934: explicit M912 sampling hints win over the filter field when
      // they ask for nearest filtering: a `sampling: 'nearest'` / `filter`
      // already nearest, or an `imageRendering: 'pixelated'|'crisp-edges'`
      // keyword (the M912 render-plan payload fields), selects NEAREST for
      // BOTH MAG and MIN below. Read sampling first, then imageRendering;
      // neither overrides an explicit non-nearest `filter` unless the hint
      // itself is nearest — i.e. nearest wins, linear hints never downgrade
      // an explicit nearest filter. Direct glyph/font atlas callers build
      // their textures through the assembly texture pipeline with
      // filter:'linear' and no sampling hint, so they keep LINEAR (M934
      // regression guard in getTextureInfo / the sampling test suite).
      const samplingHint = normalizeSamplingHint(readHintField(createOptions, 'sampling'));
      const renderingHint = samplingHint === null
        ? normalizeSamplingHint(readHintField(createOptions, 'imageRendering'))
        : null;
      if (samplingHint === 'nearest' || renderingHint === 'nearest') {
        filterName = 'nearest';
      }
      // M1277: fold the legacy single filter into per-axis defaults, then
      // let an explicit nearest sampling hint win on both axes (unless a
      // mipmap min filter was requested, which the hint never overrides).
      if (resolvedMinFilter === null) resolvedMinFilter = filterName;
      if (resolvedMagFilter === null) {
        resolvedMagFilter = MIPMAP_MIN_FILTERS.has(filterName) ? 'linear' : filterName;
      }
      if ((samplingHint === 'nearest' || renderingHint === 'nearest') && !MIPMAP_MIN_FILTERS.has(resolvedMinFilter)) {
        resolvedMinFilter = 'nearest';
        resolvedMagFilter = 'nearest';
      }
      const mipmaps = MIPMAP_MIN_FILTERS.has(resolvedMinFilter);
      const wrapName = wrapSName === wrapTName ? wrapSName : `${wrapSName}/${wrapTName}`;
      const variantCode = key !== undefined
        ? textureVariantCode(colorSpaceName, flipY, premultiplyAlpha, wrapSName, wrapTName, resolvedMinFilter, resolvedMagFilter, mipmaps)
        : -1;

      // M1277 legacy anchor contract: a keyed re-create that spells the
      // legacy single-axis fields (`filter`/`sampling` hints, `wrap`)
      // with different values than the anchor record under this key must
      // fail with the structured key-mismatch error (existing suites pin
      // this). The new per-axis options (colorSpace, flipY,
      // premultiplyAlpha, wrapS/wrapT, minFilter/magFilter, mipmaps)
      // instead open their own variant entries under the same key.
      if (key !== undefined) {
        const legacyFilter = readHintField(createOptions, 'filter');
        const legacyWrap = readHintField(createOptions, 'wrap');
        const hintNearest = samplingHint === 'nearest' || renderingHint === 'nearest';
        const spellsLegacyFilter = legacyFilter !== undefined && legacyFilter !== null;
        const spellsLegacyWrap = legacyWrap !== undefined && legacyWrap !== null
          && (rawWrapS === undefined || rawWrapS === null)
          && (rawWrapT === undefined || rawWrapT === null);
        const spellsLegacy = spellsLegacyFilter || spellsLegacyWrap || hintNearest;
        if (spellsLegacy) {
          // Anchor = oldest live record under this caller key.
          let anchor = null;
          const anchorBucket = byKey.get(variantBucketString(key));
          if (anchorBucket !== undefined) {
            for (const id of anchorBucket.values()) {
              const rec = byId.get(id);
              if (rec !== undefined && rec.key === key && rec.refCount > 0 && (anchor === null || rec.texId < anchor.texId)) anchor = rec;
            }
          }
          if (anchor) {
            if (anchor.width !== width) throw keyMismatchError(key, 'width', width, anchor.width);
            if (anchor.height !== height) throw keyMismatchError(key, 'height', height, anchor.height);
            if (anchor.format !== formatName) throw keyMismatchError(key, 'format', formatName, anchor.format);
            if (spellsLegacyFilter) {
              const requested = safeLowerString(legacyFilter);
              // Legacy means "both axes": it only matches an anchor whose
              // effective min AND mag both equal the requested value
              // (a nearest-mag/linear-min anchor is not a `filter:
              // 'nearest'` texture). Mipmap min filters never match a
              // legacy linear/nearest spelling.
              if (requested !== anchor.minFilter || requested !== anchor.magFilter) {
                throw keyMismatchError(key, 'filter', requested, anchor.filter);
              }
            }
            if (hintNearest && anchor.sampling !== 'nearest') {
              throw keyMismatchError(key, 'sampling', 'nearest', anchor.sampling);
            }
            if (!hintNearest && spellsLegacyFilter
              && filterName !== anchor.sampling && anchor.sampling !== undefined) {
              // A legacy filter spelling that resolves to a different
              // effective sampling than the anchor stored (e.g. a
              // pixelated-created record re-requested as linear).
              throw keyMismatchError(key, 'sampling', filterName, anchor.sampling);
            }
            if (spellsLegacyWrap) {
              const requestedWrap = normalizeWrapName(legacyWrap);
              // Legacy `wrap: X` means both axes X: it only matches an
              // anchor whose wrapS AND wrapT both equal X (a
              // repeat/clamp anchor is not a `wrap: 'repeat'` texture).
              if (requestedWrap !== null && (anchor.wrapS !== requestedWrap || anchor.wrapT !== requestedWrap)) {
                throw keyMismatchError(key, 'wrap', requestedWrap, anchor.wrap);
              }
            }
          }
        }
      }

      if (key !== undefined && variantCode >= 0) {
        const existingId = variantIndexGet(key, variantCode);
        if (existingId !== undefined) {
          const existing = byId.get(existingId);
          if (existing !== undefined && existing.refCount <= 0) {
            // M1037: a zero-ref record parked via releaseToZero() belongs to a
            // previous owner. Never hand it back with stale pixels or pending
            // uploads — retire it and create a fresh texture for this caller.
            destroyRecord(existing);
          } else if (existing !== undefined) {
            if (existing.width !== width) {
              throw keyMismatchError(key, 'width', width, existing.width);
            }
            if (existing.height !== height) {
              throw keyMismatchError(key, 'height', height, existing.height);
            }
            if (existing.format !== formatName) {
              throw keyMismatchError(key, 'format', formatName, existing.format);
            }
            if (existing.filter !== resolvedMagFilter) {
              throw keyMismatchError(key, 'filter', resolvedMagFilter, existing.filter);
            }
            // M934: a keyed re-create whose sampling hint resolves to a
            // different effective filter than the stored one is a mismatch
            // too (existing.filter already reflects any hint applied at
            // creation); the same key with the same effective filter is an
            // idempotent refcount hit below.
            if (existing.sampling !== resolvedMagFilter) {
              throw keyMismatchError(key, 'sampling', resolvedMagFilter, existing.sampling);
            }
            existing.refCount += 1;
            return existing.texId;
          }
          variantIndexDelete(key, variantCode, existingId);
        }
      }

      const byteLength = width * height * enums.bytesPerPixel;
      if (totalTextureBytes + byteLength > maxTextureBytes) {
        // M1037: before rejecting a new atlas page, deterministically evict
        // zero-reference textures (oldest texId first, no pending uploads)
        // until the page fits. Live (refCount>=1) textures are never
        // evicted — a Chinese-label page must not blank a still-bound atlas.
        // Candidates are records explicitly marked unreferenced-but-alive
        // via releaseToZero(); legacy release() already destroyed and freed
        // its budget. Never evict pending uploads that belong to a live page.
        while (totalTextureBytes + byteLength > maxTextureBytes) {
          let victim = null;
          for (const rec of byId.values()) {
            if (rec.refCount <= 0 && !pinnedTexIds.has(rec.texId) && !atlasBatcher.hasPending(rec.texId)) {
              if (!victim || rec.texId < victim.texId) victim = rec;
            }
          }
          if (!victim) break;
          if (!destroyRecord(victim)) break;
          evictedTexturesTotal += 1;
        }
        if (totalTextureBytes + byteLength > maxTextureBytes) {
          // Live pages (refCount >= 1) are never evicted; hard-reject with a
          // structured RangeError so the caller never gets a blank page.
          budgetRejectionsTotal += 1;
          throw new RangeError(
            `createTexture: texture budget exceeded (${totalTextureBytes} + ${byteLength} > ${maxTextureBytes} bytes)`,
          );
        }
      }

      const hasData = createOptions.data !== undefined && createOptions.data !== null;
      const hasSource = !hasData && createOptions.source !== undefined && createOptions.source !== null;
      let pixels = null;
      let nativeSource = null;
      if (hasData) {
        pixels = asPixelView(createOptions.data, formatName, 'data');
        if (pixels.byteLength < byteLength) {
          throw new RangeError(`createTexture: data byteLength ${pixels.byteLength} is smaller than required ${byteLength}`);
        }
        // M1277: byte uploads apply flipY/premultiply in-process exactly
        // once (the GL UNPACK flags stay pinned off for this path).
        if (flipY || premultiplyAlpha) {
          pixels = transformUploadPixels(pixels, width, height, formatName, flipY, premultiplyAlpha);
        }
      } else if (hasSource) {
        nativeSource = unwrapSource(createOptions.source);
      }

      // A throwing gl.createTexture (M829) propagates as the operation
      // failure with no accounting recorded and none to roll back,
      // mirroring the empty-handle guard below.
      const handle = gl.createTexture();
      if (!handle) {
        throw new Error('createTexture: gl.createTexture returned no texture handle');
      }

      // Legacy `filter` reports the MAG axis for per-axis textures.
      filterName = resolvedMagFilter;
      const minFilter = filterNameToEnum(resolvedMinFilter);
      const magFilter = filterNameToEnum(resolvedMagFilter);
      // M934: per-texture param cache for the fresh handle; starts empty so
      // the initial MIN/MAG + WRAP set always issues exactly once.
      const pendingRec = { appliedParams: new Map() };
      const desiredParams = new Map([
        [TEXTURE_MIN_FILTER, minFilter],
        [TEXTURE_MAG_FILTER, magFilter],
        [TEXTURE_WRAP_S, wrapNameToEnum(wrapSName)],
        [TEXTURE_WRAP_T, wrapNameToEnum(wrapTName)],
      ]);
      const storageLevels = mipmaps ? mipLevelCount(width, height) : 1;

      // M1037: restore caller UNPACK_* on every exit (success, false
      // return, throw) so initial page uploads leak no pinned state either.
      let uploadFailed = false;
      let storageAllocated = false;
      let savedPrimary = null;
      let restorePbo = null;
      const restoreUnpack = unpackPinSection();
      try {
        savedPrimary = capturePrimaryForUpload();
        restorePbo = pboPinSection();
        withActiveUnit(0, () => {
          // M908: a fresh handle is never the live binding, but verify the
          // same way as updateSubTexture so a hostile/echoing getParameter
          // can never suppress the storage bind this texture needs.
          // M1277: native-source uploads apply flipY/premultiply via the
          // UNPACK flags; byte uploads were transformed in-process above
          // and keep the standard off-pin (never transform twice).
          if (hasSource) applyCreateUnpackPins(flipY, premultiplyAlpha);
          forceBindOnActiveUnit(null, handle, 0);
          gl.texStorage2D(TEXTURE_2D, storageLevels, enums.internalFormat, width, height);
          storageAllocated = true;
          // M934: this texture is bound on unit 0 right now (post-bind), so
          // the cached param apply can never leak onto another unit/texture.
          applyTextureParams(pendingRec, desiredParams);

          if (hasData) {
            if (gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, width, height, enums.format, enums.type, pixels) === false) {
              uploadFailed = true;
              return;
            }
            uploadBytesFrame += byteLength;
            uploadBytesTotal += byteLength;
            uploadsFrame += 1;
            uploadsTotal += 1;
          } else if (hasSource) {
            if (gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, enums.format, enums.type, nativeSource) === false) {
              uploadFailed = true;
              return;
            }
            uploadBytesFrame += byteLength;
            uploadBytesTotal += byteLength;
            uploadsFrame += 1;
            uploadsTotal += 1;
          }
          // M1277: build the mip chain for mipmapped textures (guarded
          // like the other optional GL entry points).
          if (mipmaps) {
            const generateMipmapFn = glMethod('generateMipmap');
            if (typeof generateMipmapFn === 'function') {
              generateMipmapFn.call(gl, TEXTURE_2D);
            }
          }
        });
        if (uploadFailed) {
          throw new Error('createTexture: texSubImage2D returned false');
        }
      } catch (err) {
        for (const [unit, boundHandle] of Array.from(boundHandleByUnit.entries())) {
          if (Object.is(boundHandle, handle)) {
            boundHandleByUnit.delete(unit);
            boundTexIdByUnit.delete(unit);
            if (unit === 0) {
              primaryBoundTexId = null;
            }
          }
        }
        const rollbackDeleteFn = glMethod('deleteTexture');
        if (typeof rollbackDeleteFn === 'function') {
          try {
            rollbackDeleteFn.call(gl, handle);
          } catch (_deleteError) {
            // Best-effort rollback: the original upload error stays the
            // caller-visible failure (M774).
          }
        }
        throw err;
      } finally {
        restorePrimaryForUpload(savedPrimary);
        if (restorePbo) restorePbo();
        restoreUnpack();
      }

      const texId = nextTexId;
      nextTexId += 1;
      const rec = {
        texId,
        handle,
        key,
        variantCode,
        // M1277: canonical effective upload/sampling options. These are
        // part of cache identity (see textureVariantCode) so variants of
        // one image can never alias onto each other's GL handle.
        colorSpace: colorSpaceName,
        flipY,
        premultiplyAlpha,
        wrapS: wrapSName,
        wrapT: wrapTName,
        minFilter: resolvedMinFilter,
        magFilter: resolvedMagFilter,
        mipmaps,
        width,
        height,
        format: formatName,
        // M1277: legacy single-axis views of the per-axis filters —
        // `filter`/`sampling` mirror the effective MAG filter, which is
        // also what the M934/pixelated nearest-hint path has always set.
        filter: resolvedMagFilter,
        sampling: resolvedMagFilter,
        wrap: wrapName,
        // M934: cache of texParameteri values actually issued for THIS
        // texture (pname -> value); transferred from pendingRec.
        appliedParams: pendingRec.appliedParams,
        internalFormat: enums.internalFormat,
        glFormat: enums.format,
        type: enums.type,
        bytesPerPixel: enums.bytesPerPixel,
        byteLength,
        // M1463: full-size immutable storage was allocated via texStorage2D
        // (partial sub-rect uploads are only legal against this storage).
        allocated: storageAllocated === true,
        storageWidth: width,
        storageHeight: height,
        refCount: 1,
        nativeSourceOnly: Boolean(hasSource),
      };
      byId.set(texId, rec);
      byHandle.set(handle, texId);
      // M951: seed CPU staging mirror and GPU shadow for byte-backed pixel
      // textures so deferred coalesced flushes never sample uninitialized
      // (zero) clean pixels and full-page updates can diff against exact GPU
      // contents. Native `source` textures keep nativeSourceOnly until pixel
      // data uploads establish real CPU shadows.
      if (formatName === 'r8' || formatName === 'rgba8') {
        if (hasData) {
          atlasMirrors.set(texId, new Uint8Array(pixels.subarray(0, byteLength)));
          atlasGpuShadows.set(texId, new Uint8Array(pixels.subarray(0, byteLength)));
        } else if (!hasSource) {
          atlasMirrors.set(texId, new Uint8Array(byteLength));
          atlasGpuShadows.set(texId, new Uint8Array(byteLength));
        }
      }
      if (variantCode >= 0) variantIndexSet(key, variantCode, texId);
      if (isCachedBound(0, handle)) {
        boundTexIdByUnit.set(0, texId);
        primaryBoundTexId = texId;
      }
      totalTextureBytes += byteLength;
      texturesCreatedTotal += 1;
      if (totalTextureBytes > peakTextureBytes) peakTextureBytes = totalTextureBytes;
      return texId;
    },

    acquire(texIdOrKeyOrOptions) {
      // Guarded classification read (M861): a throwing texId/width getter
      // routes to the record lookup (unknown texture) instead of escaping.
      if (isObjectLike(texIdOrKeyOrOptions)) {
        const embeddedTexId = readOption(texIdOrKeyOrOptions, 'texId');
        const embeddedWidth = embeddedTexId === UNREADABLE_OPTION
          ? UNREADABLE_OPTION
          : readOption(texIdOrKeyOrOptions, 'width');
        if (embeddedTexId === undefined && embeddedWidth !== undefined && embeddedWidth !== UNREADABLE_OPTION) {
          return api.createTexture(texIdOrKeyOrOptions);
        }
      }
      const rec = requireRecord(texIdOrKeyOrOptions, 'acquire');
      rec.refCount += 1;
      return rec.texId;
    },

    release(texIdOrKey) {
      const rec = resolveRecord(texIdOrKey);
      if (!rec) return false;
      if (rec.refCount > 1) {
        rec.refCount -= 1;
        return false;
      }
      rec.refCount = 0;
      return destroyRecord(rec);
    },

    has(texIdOrKey) {
      return resolveRecord(texIdOrKey) !== null;
    },

    getTextureHandle(texIdOrKey) {
      return requireRecord(texIdOrKey, 'getTextureHandle').handle;
    },

    getHandle(texIdOrKey) {
      return requireRecord(texIdOrKey, 'getHandle').handle;
    },

    getTextureInfo(texIdOrKey) {
      const rec = requireRecord(texIdOrKey, 'getTextureInfo');
      return {
        texId: rec.texId,
        key: rec.key,
        width: rec.width,
        height: rec.height,
        format: rec.format,
        filter: rec.filter,
        // M934: effective sampling ('nearest' for pixelated hint textures,
        // 'linear' for defaults and every glyph/font atlas).
        sampling: rec.sampling,
        wrap: rec.wrap,
        // M1277: canonical effective upload options (see createTexture).
        colorSpace: rec.colorSpace,
        flipY: rec.flipY,
        premultiplyAlpha: rec.premultiplyAlpha,
        wrapS: rec.wrapS,
        wrapT: rec.wrapT,
        minFilter: rec.minFilter,
        magFilter: rec.magFilter,
        mipmaps: rec.mipmaps,
        refCount: rec.refCount,
        byteLength: rec.byteLength,
      };
    },

    // M934: re-apply a texture's stored MIN/MAG/Wrap params through the
    // per-texture cache. Binds the texture on unit 0 first (inside
    // withActiveUnit, so params can never leak to another unit's texture),
    // then issues only the params whose cached value differs — a redundant
    // re-bind with unchanged params issues zero texParameteri calls. After
    // a context loss the cache is empty, so the first re-apply re-issues
    // the full set. M1463: an optional `overrides` object ({ minFilter,
    // magFilter, filter, wrapS, wrapT, wrap }) updates the record's params
    // first; only the params whose effective value changed are issued, and
    // the record's variant key / cache identity stays in lockstep. Returns
    // { issued, suppressed } for this call.
    applyTextureParams(texIdOrKey, overrides) {
      const rec = requireRecord(texIdOrKey, 'applyTextureParams');
      if (isObjectLike(overrides)) {
        let minName = rec.minFilter || rec.filter;
        let magName = rec.magFilter || rec.filter;
        let wrapSName = rec.wrapS || rec.wrap;
        let wrapTName = rec.wrapT || rec.wrap;
        const rawMin = readHintField(overrides, 'minFilter');
        const rawMag = readHintField(overrides, 'magFilter');
        const rawLegacyFilter = readHintField(overrides, 'filter');
        const nextMin = readFilterEnumName(overrides, 'minFilter');
        const nextMag = readFilterEnumName(overrides, 'magFilter');
        const nextLegacy = readFilterEnumName(overrides, 'filter');
        if (rawMin !== undefined && rawMin !== null && nextMin === null) {
          throw new RangeError(`applyTextureParams: unsupported minFilter "${describeValue(rawMin)}" (expected nearest or linear)`);
        }
        if (rawMag !== undefined && rawMag !== null && nextMag === null) {
          throw new RangeError(`applyTextureParams: unsupported magFilter "${describeValue(rawMag)}" (expected nearest or linear)`);
        }
        if (rawLegacyFilter !== undefined && rawLegacyFilter !== null && nextLegacy === null) {
          throw new RangeError(`applyTextureParams: unsupported filter "${describeValue(rawLegacyFilter)}" (expected linear or nearest)`);
        }
        if (nextLegacy !== null) {
          if (nextMin === null) minName = nextLegacy;
          if (nextMag === null) magName = nextLegacy;
        }
        if (nextMin !== null) minName = nextMin;
        if (nextMag !== null) magName = nextMag;
        const rawWrapS = readHintField(overrides, 'wrapS');
        const rawWrapT = readHintField(overrides, 'wrapT');
        const rawWrap = readHintField(overrides, 'wrap');
        const nextWrapS = normalizeWrapName(rawWrapS);
        const nextWrapT = normalizeWrapName(rawWrapT);
        const nextWrap = normalizeWrapName(rawWrap);
        if (rawWrapS !== undefined && rawWrapS !== null && nextWrapS === null) {
          throw new RangeError(`applyTextureParams: unsupported wrapS "${describeValue(rawWrapS)}" (expected clamp, repeat or mirrored-repeat)`);
        }
        if (rawWrapT !== undefined && rawWrapT !== null && nextWrapT === null) {
          throw new RangeError(`applyTextureParams: unsupported wrapT "${describeValue(rawWrapT)}" (expected clamp, repeat or mirrored-repeat)`);
        }
        if ((rawWrapS === undefined || rawWrapS === null) && (rawWrapT === undefined || rawWrapT === null)
          && rawWrap !== undefined && rawWrap !== null && nextWrap === null) {
          throw new RangeError(`applyTextureParams: unsupported wrap "${describeValue(rawWrap)}" (expected clamp or repeat)`);
        }
        if (nextWrap !== null) {
          if (rawWrapS === undefined || rawWrapS === null) wrapSName = nextWrap;
          if (rawWrapT === undefined || rawWrapT === null) wrapTName = nextWrap;
        }
        if (nextWrapS !== null) wrapSName = nextWrapS;
        if (nextWrapT !== null) wrapTName = nextWrapT;
        if (MIPMAP_MIN_FILTERS.has(minName) && rec.mipmaps !== true) {
          throw new RangeError('applyTextureParams: mipmap minFilter requires a texture created with mipmaps:true');
        }
        const nextMipmaps = rec.mipmaps === true;
        const nextVariantCode = rec.key !== undefined
          ? textureVariantCode(rec.colorSpace, rec.flipY, rec.premultiplyAlpha, wrapSName, wrapTName, minName, magName, nextMipmaps)
          : -1;
        if (rec.key !== undefined && nextVariantCode >= 0 && nextVariantCode !== rec.variantCode) {
          const owner = variantIndexGet(rec.key, nextVariantCode);
          if (owner !== undefined && owner !== rec.texId) {
            throw structuredError(
              Error,
              'ERR_AIR_TEXTURE_KEY_MISMATCH',
              `applyTextureParams: params for key "${describeValue(rec.key)}" would collide with texture ${owner}`,
              {
                key: rec.key,
                field: 'params',
                requested: textureVariantLabel(rec.key, rec.colorSpace, rec.flipY, rec.premultiplyAlpha, wrapSName, wrapTName, minName, magName, nextMipmaps),
                existing: owner,
              },
            );
          }
          variantIndexDelete(rec.key, rec.variantCode, rec.texId);
          rec.variantCode = nextVariantCode;
          variantIndexSet(rec.key, nextVariantCode, rec.texId);
        }
        rec.minFilter = minName;
        rec.magFilter = magName;
        rec.filter = magName;
        rec.sampling = magName;
        rec.wrapS = wrapSName;
        rec.wrapT = wrapTName;
        rec.wrap = wrapSName === wrapTName ? wrapSName : `${wrapSName}/${wrapTName}`;
      }
      // M1277: replay this texture's own per-axis filters/wraps (falling
      // back to the legacy single-axis fields for any record shape).
      const minFilter = filterNameToEnum(rec.minFilter || rec.filter);
      const magFilter = filterNameToEnum(rec.magFilter || rec.filter);
      const desired = new Map([
        [TEXTURE_MIN_FILTER, minFilter],
        [TEXTURE_MAG_FILTER, magFilter],
        [TEXTURE_WRAP_S, wrapNameToEnum(rec.wrapS || rec.wrap)],
        [TEXTURE_WRAP_T, wrapNameToEnum(rec.wrapT || rec.wrap)],
      ]);
      // M620: redundant re-apply fast path. GL keeps params on the texture
      // object and rec.appliedParams is per texture, so when every desired
      // param already holds there is nothing to bind or issue: skip the
      // withActiveUnit/forceBind bracket entirely (zero activeTexture,
      // getParameter, bindTexture and texParameteri calls) while keeping the
      // suppressed accounting identical to the issuing path.
      let needsIssue = false;
      for (const [pname, value] of desired) {
        if (!(rec.appliedParams.has(pname) && Object.is(rec.appliedParams.get(pname), value))) {
          needsIssue = true;
          break;
        }
      }
      if (!needsIssue) {
        texParameteriSuppressedTotal += desired.size;
        return { issued: 0, suppressed: desired.size };
      }
      const issuedBefore = texParameteriIssuedTotal;
      const suppressedBefore = texParameteriSuppressedTotal;
      withActiveUnit(0, () => {
        forceBindOnActiveUnit(rec.texId, rec.handle, 0);
        applyTextureParams(rec, desired);
      });
      return {
        issued: texParameteriIssuedTotal - issuedBefore,
        suppressed: texParameteriSuppressedTotal - suppressedBefore,
      };
    },

    bindTexture(texIdOrNull, unit) {
      const targetUnit = unit === undefined ? 0 : requireNonNegInt(unit, 'unit');
      if (texIdOrNull === null || texIdOrNull === undefined) {
        return bindHandleOnUnit(null, null, targetUnit);
      }
      const rec = requireRecord(texIdOrNull, 'bindTexture');
      // M951: flushing before binding for draw guarantees bind-for-draw
      // never returns a texture with unflushed glyph pixels. When binding
      // on a non-zero unit, keep unit 0's prior binding intact after flush.
      if (atlasBatcher.hasPending(rec.texId)) {
        const saved = targetUnit === 0 ? null : savePrimaryBinding();
        try {
          flushAtlasUploadsInternal(rec.texId);
        } finally {
          if (saved) restorePrimaryBindingValue(saved);
        }
      }
      return bindHandleOnUnit(rec.texId, rec.handle, targetUnit);
    },

    // M951: explicit unit-0 binding save/restore helpers used by draw hooks
    // (both textureManager's opt-in hooks and createGlyphAtlasUploader's hooks)
    // so pre-draw atlas uploads never leave the last uploaded atlas texture
    // bound on unit 0 in place of the texture the draw intends to sample.
    savePrimaryBinding() {
      return savePrimaryBinding();
    },
    restorePrimaryBinding(savedOrHandle) {
      restorePrimaryBindingValue(savedOrHandle);
    },
    invalidateUnitZeroBindingCache() {
      boundHandleByUnit.delete(0);
      boundTexIdByUnit.delete(0);
      primaryBoundTexId = null;
    },
    saveUploadContextForDraw() {
      return saveUploadContextForDraw();
    },
    restoreUploadContextForDraw(ctx) {
      restoreUploadContextForDraw(ctx);
    },
    flushAtlasTexture(texIdOrKey) {
      const rec = requireRecord(texIdOrKey, 'flushAtlasTexture');
      if (atlasBatcher.hasPending(rec.texId)) {
        return flushAtlasUploadsInternal(rec.texId);
      }
      return { uploaded: 0, rects: 0, bytes: 0 };
    },

    // M951: dirty-rect coalescing API for glyph atlas textures.
    queueAtlasUpdate(texIdOrKey, update = {}) {
      return queueAtlasDirty(texIdOrKey, update);
    },

    markAtlasDirty(texIdOrKey, rect, extra = {}) {
      return queueAtlasDirty(texIdOrKey, { ...(isObjectLike(extra) ? extra : {}), ...(isObjectLike(rect) ? rect : {}), full: false });
    },

    markAtlasFullDirty(texIdOrKey, extra = {}) {
      return queueAtlasDirty(texIdOrKey, { ...(isObjectLike(extra) ? extra : {}), full: true });
    },

    // Marks an entire atlas dirty with its current CPU pixel source (e.g.
    // page.data or page.getPixels()) so a full upload replaces pending rects.
    markAtlasPixels(texIdOrKey, dataOrPage) {
      if (!isObjectLike(dataOrPage)) return queueAtlasDirty(texIdOrKey, { full: true, data: dataOrPage });
      if (typeof dataOrPage.getPixels === 'function' || dataOrPage.data) {
        const pixels = typeof dataOrPage.getPixels === 'function' ? dataOrPage.getPixels() : dataOrPage.data;
        return queueAtlasDirty(texIdOrKey, { full: true, data: pixels });
      }
      return queueAtlasDirty(texIdOrKey, { full: true, data: dataOrPage });
    },

    flushAtlasUploads(texIdOrKey) {
      const filter = texIdOrKey === undefined || texIdOrKey === null ? undefined : requireRecord(texIdOrKey, 'flushAtlasUploads').texId;
      return flushAtlasUploadsInternal(filter);
    },

    // Pending probe for callers (atlas texture uploader idle checks): true
    // when any queued dirty rect/full flag targets the given texture (or any
    // texture when omitted).
    hasPendingAtlasUploads(texIdOrKey) {
      if (texIdOrKey === undefined || texIdOrKey === null) return atlasBatcher.hasAnyPending();
      if (typeof texIdOrKey === 'number') return atlasBatcher.hasPending(texIdOrKey);
      const rec = resolveRecord(texIdOrKey);
      return rec ? atlasBatcher.hasPending(rec.texId) : false;
    },

    flushBeforeDraw() {
      return flushAtlasUploadsInternal(undefined);
    },

    getAtlasDirtyStats() {
      return {
        pendingTextures: atlasBatcher.pendingKeys().length,
        flushedUploads: pendingUploadsFlushed,
        flushedRects: pendingUploadRectsFlushed,
        queuedDirtyRects: queuedDirtyRectsTotal,
        fullPageCoalescedUploads,
        fullPageCoalescedSubRects,
        fullPageUploadsFallback,
        fullPageUploadBytesSaved,
        // M1037 additive failure/eviction accounting (see module header).
        flushFailures: flushFailuresTotal,
        flushRetryRects: flushRetryRectsTotal,
        evictedTextures: evictedTexturesTotal,
        lastFlushFailure: lastFlushFailure ? { ...lastFlushFailure } : null,
      };
    },

    // M1037: evict one zero-reference texture to free budget for a new atlas
    // page. Only textures whose refCount has been explicitly released to 0
    // via releaseToZero() (never live refCount>=1 records) are candidates;
    // deterministic oldest-texId-first order. Returns the evicted texId or
    // null when nothing is evictable. Callers (uploader/atlas overflow
    // policy) decide WHEN to evict; this primitive guarantees it never drops
    // a still-referenced texture.
    evictUnusedTexture() {
      let victim = null;
      for (const rec of byId.values()) {
        if (rec.refCount <= 0 && !pinnedTexIds.has(rec.texId) && atlasBatcher.hasPending(rec.texId) === false) {
          if (!victim || rec.texId < victim.texId) victim = rec;
        }
      }
      if (!victim) return null;
      // destroyRecord unaccounts + deletes GL handle; count only on real destroy.
      const destroyed = destroyRecord(victim);
      if (destroyed) evictedTexturesTotal += 1;
      return destroyed ? victim.texId : null;
    },

    // M1463: explicit eviction pin. A pinned texture is never chosen by
    // budget eviction (createTexture over budget / evictUnusedTexture), even
    // after releaseToZero() parked it; unpin() makes it evictable again.
    // Explicit release() still destroys a sole-reference record (legacy
    // ledger contract); pins only gate eviction.
    pin(texIdOrKey) {
      const rec = requireRecord(texIdOrKey, 'pin');
      pinnedTexIds.add(rec.texId);
      return true;
    },

    unpin(texIdOrKey) {
      const rec = resolveRecord(texIdOrKey);
      if (!rec) return false;
      return pinnedTexIds.delete(rec.texId);
    },

    // M1037: mark a texture evictable (refCount -> 0) without destroying it,
    // so a later createTexture over budget can evict it deterministically.
    // Live textures (refCount>=1) refuse: returns false, record untouched.
    releaseToZero(texIdOrKey) {
      const rec = resolveRecord(texIdOrKey);
      if (!rec) return false;
      // Only drop to zero when the sole reference is being given up; callers
      // holding extra acquires must release those first (refcount contract).
      if (rec.refCount > 1) return false;
      rec.refCount = 0;
      return true;
    },

    // M1037: snapshot + restore the caller's UNPACK_* state around an atlas
    // upload so game textures (Three.js/crossy) never inherit the pinned
    // atlas tuple after the upload returns. See normalizeUnpackState.
    restoreUnpackState() {
      const had = callerUnpackSnapshot !== null;
      restoreCallerUnpackSnapshot();
      callerUnpackSnapshot = null;
      unpackPinsOutstanding = 0;
      return had;
    },

    updateSubTexture(texIdOrKey, update = {}) {
      if (!isObjectLike(update)) {
        throw new TypeError('updateSubTexture: update must be an object');
      }
      const rec = requireRecord(texIdOrKey, 'updateSubTexture');
      const x = requireNonNegInt(update.x === undefined ? 0 : update.x, 'x');
      const y = requireNonNegInt(update.y === undefined ? 0 : update.y, 'y');
      const width = requirePositiveInt(update.width, 'width');
      const height = requirePositiveInt(update.height, 'height');
      if (x + width > rec.width || y + height > rec.height) {
        throw new RangeError(
          `updateSubTexture: region (${x}, ${y}, ${width}, ${height}) exceeds texture size ${rec.width}x${rec.height}`,
        );
      }

      const byteLength = width * height * rec.bytesPerPixel;
      const hasPixels = update.data !== undefined && update.data !== null;
      const hasSource = !hasPixels && update.source !== undefined && update.source !== null;
      if (!hasPixels && !hasSource) {
        throw new TypeError('updateSubTexture: data (tightly packed pixels) or source is required');
      }

      let pixels = null;
      let nativeSource = null;
      if (hasPixels) {
        pixels = asPixelView(update.data, rec.format, 'data');
        if (pixels.byteLength < byteLength) {
          throw new RangeError(`updateSubTexture: data byteLength ${pixels.byteLength} is smaller than required ${byteLength}`);
        }
      } else {
        nativeSource = unwrapSource(update.source);
      }

      const isFullUpload = x === 0 && y === 0 && width === rec.width && height === rec.height;
      // M951: opt-in deferred/coalesced queue. For native-source textures with
      // no CPU shadow of clean pixels, deferral could overwrite clean pixels
      // inside merged bounding boxes, so fall through to immediate upload.
      if (update.defer === true || update.coalesce === true) {
        if (!hasPixels) {
          throw new TypeError('updateSubTexture: defer/coalesce requires tightly packed pixel data');
        }
        if (!rec.nativeSourceOnly || atlasMirrors.has(rec.texId)) {
          queueAtlasDirty(rec.texId, { x, y, w: width, h: height, data: pixels });
          return byteLength;
        }
      }

      // M951: production full-page glyph atlas flush optimization. When
      // texture-pipeline uploads the whole page buffer via immediate
      // updateSubTexture on a pixel-backed r8/rgba8 texture, diff incoming
      // bytes against the GPU shadow and upload only tight coalesced dirty
      // sub-rects (<= maxRects, default 4) instead of the whole 1024x2048 page.
      // Falls back to a single full-page upload on large/cleared deltas
      // (>= fullUploadCoalesceThreshold area, default 50%) or when zero bytes
      // changed (preserving M908 redundant-upload bind/accounting behavior).
      // Always synchronous: by the time updateSubTexture returns, GPU pixels
      // already match `pixels` everywhere.
      if (
        isFullUpload && hasPixels
        && (rec.format === 'r8' || rec.format === 'rgba8')
        && coalesceFullUploadsOption !== false
        && update.coalesce !== false
        && update.full !== true
        && !rec.nativeSourceOnly
      ) {
        const shadow = atlasGpuShadows.get(rec.texId);
        const coherentShadow = shadow && shadow.length === rec.byteLength;
        if (coherentShadow) {
          // M53 R2: opt-in byte-identical full-page fast path. When the
          // caller passes `skipIdenticalFullUpload: true`, an incoming
          // page byte-identical to the GPU shadow skips the per-pixel
          // diff AND the redundant whole-page texSubImage2D: same
          // uploads/bytes accounting and fallback counter as the legacy
          // fallback (which is exactly where this call lands today),
          // minus the transfer itself. Default (option absent) keeps the
          // legacy diff-to-fallback sequence byte-for-byte — identical
          // re-uploads still issue their texSubImage2D, throw/binding
          // behavior included (M829/M908/M1054/M1463 contracts pin this).
          // Callers that already dedupe by fingerprint (image uploader)
          // never reach here on the identical path; atlas pipelines that
          // re-sync whole pages per frame opt in explicitly.
          // Word-at-a-time equality (exact for any size via the byte
          // tail); short-circuits on the first differing word.
          if (update.skipIdenticalFullUpload === true) {
            const shadowView = shadow.subarray(0, rec.byteLength);
            const incomingView = pixels.subarray(0, rec.byteLength);
            let byteIdentical = true;
            const wordCount = Math.floor(rec.byteLength / 4);
            if (wordCount > 0
              && shadowView.byteOffset % 4 === 0 && incomingView.byteOffset % 4 === 0) {
              const sw = new Uint32Array(shadowView.buffer, shadowView.byteOffset, wordCount);
              const iw = new Uint32Array(incomingView.buffer, incomingView.byteOffset, wordCount);
              for (let wi = 0; wi < wordCount; wi += 1) {
                if (sw[wi] !== iw[wi]) { byteIdentical = false; break; }
              }
            } else {
              for (let bi = 0; bi < wordCount * 4; bi += 1) {
                if (shadowView[bi] !== incomingView[bi]) { byteIdentical = false; break; }
              }
            }
            if (byteIdentical) {
              for (let bi = wordCount * 4; bi < rec.byteLength; bi += 1) {
                if (shadowView[bi] !== incomingView[bi]) { byteIdentical = false; break; }
              }
            }
            if (byteIdentical) {
              uploadsFrame += 1;
              uploadsTotal += 1;
              uploadBytesFrame += byteLength;
              uploadBytesTotal += byteLength;
              fullPageUploadsFallback += 1;
              const mirror = ensureMirror(rec, pixels);
              mirror.set(incomingView);
              rec.nativeSourceOnly = false;
              atlasBatcher.clear(rec.texId);
              return byteLength;
            }
          }
          const rects = diffFullPageRects(pixels, shadow, rec.width, rec.height, rec.bytesPerPixel);
          const atlasArea = rec.width * rec.height;
          let sumArea = 0;
          for (const r of rects) sumArea += r.w * r.h;
          if (rects.length > 0 && sumArea < fullUploadCoalesceThreshold * atlasArea) {
            const payloads = [];
            for (const r of rects) {
              const tight = extractTightlyPackedSubRect(pixels, rec.width, r, rec.bytesPerPixel);
              if (!tight) break;
              payloads.push({ rect: r, tight });
            }
            if (payloads.length === rects.length) {
              // M1037: one pin section for the whole coalesced loop; the
              // inner uploadSubRectNow sections stay pinned for the outer
              // section and only the outermost finally restores.
              let coalescedFailed = false;
              const restoreUnpack = unpackPinSection();
              const restorePbo = pboPinSection();
              try {
                for (const item of payloads) {
                  if (uploadSubRectNow(rec, item.rect.x, item.rect.y, item.rect.w, item.rect.h, item.tight) === false) {
                    coalescedFailed = true;
                    break;
                  }
                }
              } finally {
                restorePbo();
                restoreUnpack();
              }
              if (coalescedFailed) {
                // P1-2: uploadSubRectNow only blits shadow for sub-rects that
                // actually landed. Abort before full-mirror sync and before
                // atlasBatcher.clear so unsent rects are still retried.
                throw new Error('updateSubTexture: coalesced texSubImage2D returned false');
              }
              const mirror = ensureMirror(rec, pixels);
              mirror.set(pixels.subarray(0, rec.byteLength));
              rec.nativeSourceOnly = false;
              atlasBatcher.clear(rec.texId);
              fullPageCoalescedUploads += 1;
              fullPageCoalescedSubRects += rects.length;
              fullPageUploadBytesSaved += Math.max(0, byteLength - sumArea * rec.bytesPerPixel);
              return byteLength;
            }
          }
          fullPageUploadsFallback += 1;
        }
      }

      // M1037 (P1-2): supersede pending rects ONLY after the immediate GL
      // upload succeeds — a failed upload must leave dirty rects queued for
      // retry instead of losing them.
      const snapshotPendingRects = () => {
        if (!atlasBatcher.hasPending(rec.texId)) return null;
        const pending = atlasBatcher.peek(rec.texId);
        if (!pending) return null;
        return pending.full
          ? { full: true, rects: [] }
          : { full: false, rects: pending.rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h })) };
      };
      const pendingBeforeImmediate = snapshotPendingRects();

      // M1037: auto-restore around the immediate upload — the pinned tuple
      // is visible to the game only inside this call (success or throw).
      if (rec.allocated !== true || rec.storageWidth !== rec.width || rec.storageHeight !== rec.height) {
        throw structuredError(
          Error,
          'ERR_AIR_TEXTURE_NOT_ALLOCATED',
          'createTextureManager.updateSubTexture: upload requires full-size storage allocated via texStorage2D',
          { texId: rec.texId },
        );
      }
      let immediateFailed = false;
      let savedPrimary = null;
      let restorePbo = null;
      const restoreUnpack = unpackPinSection();
      try {
      savedPrimary = capturePrimaryForUpload();
      restorePbo = pboPinSection();
      withActiveUnit(0, () => {
        // M908: never trust the dedup cache alone here. The renderer rebinds
        // unit 0 directly every frame (TEXTURE_UNIT_MAIN), so after external
        // binds the cache can claim our handle is bound while GL targets a
        // different texture; texSubImage2D would then upload new glyph
        // pixels into the wrong texture and the atlas stays blank.
        forceBindOnActiveUnit(rec.texId, rec.handle, 0);
        // Native-source uploads honor the record's canonical flipY /
        // premultiplyAlpha through the GL UNPACK flags exactly like
        // createTexture's source path (pixel uploads stay pinned off).
        if (hasSource) applyCreateUnpackPins(rec.flipY, rec.premultiplyAlpha);
        // M1037: snapshot-then-pin happens in unpackPinSection() below:
        // normalizeUnpackState reads live caller UNPACK_* (re-dirtied by the
        // game between atlas uploads) BEFORE pinning, refreshing
        // callerUnpackSnapshot when live differs from the pinned tuple.
        // The pin itself overwrites all five pnames, so no restore-then-pin
        // interlude is needed for upload correctness.
        if (hasPixels) {
          if (gl.texSubImage2D(TEXTURE_2D, 0, x, y, width, height, rec.glFormat, rec.type, pixels) === false) {
            immediateFailed = true;
            return;
          }
        } else if (isFullUpload) {
          // Full-page native source uses the 7-arg DOM-source overload
          // (target, level, x, y, format, type, source), matching the
          // createTexture source upload contract.
          if (gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, rec.glFormat, rec.type, nativeSource) === false) {
            immediateFailed = true;
            return;
          }
        } else {
          if (gl.texSubImage2D(TEXTURE_2D, 0, x, y, width, height, rec.glFormat, rec.type, nativeSource) === false) {
            immediateFailed = true;
            return;
          }
        }
        uploadBytesFrame += byteLength;
        uploadBytesTotal += byteLength;
        uploadsFrame += 1;
        uploadsTotal += 1;
      });
      } finally {
        restorePrimaryForUpload(savedPrimary);
        if (restorePbo) restorePbo();
        restoreUnpack();
      }
      if (immediateFailed) {
        // P1-2: throw (like a GL exception) so neither gpuShadow/mirror nor
        // caller retry assumptions are poisoned by a failed upload.
        throw new Error('updateSubTexture: texSubImage2D returned false');
      }

      // Upload succeeded: now supersede pending rects covered by it.
      if (isFullUpload || update.replacePending === true) {
        atlasBatcher.clear(rec.texId);
      } else if (pendingBeforeImmediate) {
        atlasBatcher.clear(rec.texId);
        if (pendingBeforeImmediate.full) {
          // A pending full dirty covers pixels outside this partial rect;
          // keep it pending so those pixels still reach the GPU.
          atlasBatcher.markFull(rec.texId, { width: rec.width, height: rec.height });
        } else {
          for (const r of pendingBeforeImmediate.rects) {
            const inside = r.x >= x && r.y >= y && (r.x + r.w) <= (x + width) && (r.y + r.h) <= (y + height);
            if (!inside) {
              atlasBatcher.markDirty(rec.texId, r, { width: rec.width, height: rec.height });
            }
          }
        }
      }

      // Post-success CPU bookkeeping (never record state for a failed GL call).
      if (hasPixels) {
        if (isFullUpload) {
          // Real full-page pixel source: replace both mirror and GPU shadow
          // with exact uploaded full-page bytes. Never store partial buffers.
          rec.nativeSourceOnly = false;
          atlasMirrors.set(rec.texId, copyFullToShadow(atlasMirrors.get(rec.texId), pixels, rec.byteLength));
          atlasGpuShadows.set(rec.texId, copyFullToShadow(atlasGpuShadows.get(rec.texId), pixels, rec.byteLength));
        } else {
          // Partial immediate pixel upload: sync an existing mirror and GPU
          // shadow at the uploaded rect, but never allocate a full mirror from
          // a partial sub-rect buffer (clean base would be unknown/wrong).
          if (atlasMirrors.has(rec.texId) || !rec.nativeSourceOnly) {
            const mirror = ensureMirror(rec, atlasGpuShadows.get(rec.texId) || null);
            blitIntoMirror(mirror, rec.width, x, y, width, height, pixels, width, rec.bytesPerPixel);
          }
          const shadow = atlasGpuShadows.get(rec.texId);
          if (shadow && shadow.length === rec.byteLength) {
            blitIntoMirror(shadow, rec.width, x, y, width, height, pixels, width, rec.bytesPerPixel);
          }
        }
      }
      return byteLength;
    },

    invalidateBindCache() {
      boundHandleByUnit.clear();
      boundTexIdByUnit.clear();
      primaryBoundTexId = null;
      lastKnownActiveEnum = null;
      // M934: a bind-cache invalidation is also the context-loss /
      // context-restore boundary callers already use (texture-presenter
      // calls it around external binds). A restored context holds fresh GL
      // texture objects at GL defaults, so every per-texture param cache
      // must reset here — otherwise a later re-apply would wrongly
      // suppress params the new context never received.
      for (const rec of byId.values()) {
        rec.appliedParams.clear();
      }
    },

    // M934: explicit context-loss notification. Drops the bind caches and
    // every per-texture param cache (the GL objects are gone); the next
    // applyTextureParams / createTexture re-issues the full param set on
    // the restored context. Safe to call redundantly (idempotent).
    onContextLost() {
      // M620: bump the context epoch first; cached upload fingerprints and
      // param caches both key off pre-loss state and must invalidate.
      contextEpoch += 1;
      api.invalidateBindCache();
      // M951: a restored context holds fresh empty GL textures; sub-rect
      // deltas are no longer sufficient — mark textures with a real CPU
      // mirror full-dirty so the next flush re-uploads complete texture
      // contents (seeded from initial pixels and kept in sync on updates).
      // Also drop GPU shadows' authority: they will be re-synced from mirror
      // on the next full flush.
      for (const rec of byId.values()) {
        const mirror = atlasMirrors.get(rec.texId);
        if (mirror && mirror.length === rec.byteLength && !rec.nativeSourceOnly) {
          atlasBatcher.markFull(rec.texId, { width: rec.width, height: rec.height });
        }
      }
      return api.getStats();
    },

    // M620: monotonic context epoch, bumped on every onContextLost(). Frame
    // caches (image-resource-uploader fingerprints) compare against this so a
    // context restore forces exactly one re-upload of unchanged images into
    // the fresh context and pre-loss cached state is never served.
    getContextEpoch() {
      return contextEpoch;
    },

    resetFrameCounters() {
      uploadBytesFrame = 0;
      uploadsFrame = 0;
      lastBindChanges = 0;
      suppressedBindsFrame = 0;
      return api.getStats();
    },

    getStats() {
      return {
        textures: byId.size,
        boundTexId: primaryBoundTexId,
        uploadBytes: uploadBytesFrame,
        totalTextureBytes,
        uploads: uploadsFrame,
        lastBindChanges,
      };
    },

    getCumulativeStats() {
      return {
        uploadBytes: uploadBytesTotal,
        uploads: uploadsTotal,
        bindChanges: totalBindChanges,
        suppressedBinds: suppressedBindsTotal,
        suppressedBindsFrame,
        created: texturesCreatedTotal,
        released: texturesReleasedTotal,
        budgetRejections: budgetRejectionsTotal,
        peakTextureBytes,
        texParameteriIssued: texParameteriIssuedTotal,
        texParameteriSuppressed: texParameteriSuppressedTotal,
      };
    },

    // Live budget/headroom view; separate from getStats() and getCumulativeStats()
    // whose key sets are pinned by existing contract tests.
    getBudgetStats() {
      return {
        textures: byId.size,
        totalTextureBytes,
        maxTextureBytes,
        remainingTextureBytes: Number.isFinite(maxTextureBytes)
          ? Math.max(0, maxTextureBytes - totalTextureBytes)
          : Infinity,
        peakTextureBytes,
        budgetRejections: budgetRejectionsTotal,
      };
    },

    // Additive per-format footprint and refcount histogram of live textures;
    // separate from getStats()/getCumulativeStats()/getBudgetStats() whose key
    // sets are pinned by existing contract tests.
    getFormatStats() {
      const formats = {};
      for (const name of Object.keys(FORMAT_SPECS)) {
        formats[name] = { textures: 0, bytes: 0 };
      }
      const refCounts = {};
      for (const rec of byId.values()) {
        const bucket = formats[rec.format];
        bucket.textures += 1;
        bucket.bytes += rec.byteLength;
        const key = String(rec.refCount);
        refCounts[key] = (refCounts[key] || 0) + 1;
      }
      return {
        textures: byId.size,
        totalTextureBytes,
        formats,
        refCounts,
      };
    },

    destroyAll() {
      // A throwing host delete must not skip the remaining records (M774);
      // every record is unaccounted before its delete, so rethrow the first
      // failure only after the sweep completes.
      let firstError;
      let hasError = false;
      for (const rec of Array.from(byId.values())) {
        try {
          destroyRecord(rec);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }
      boundHandleByUnit.clear();
      boundTexIdByUnit.clear();
      primaryBoundTexId = null;
      lastKnownActiveEnum = null;
      pinnedTexIds.clear();
      atlasBatcher.clear();
      atlasMirrors.clear();
      atlasGpuShadows.clear();
      if (removeDrawHooks) removeDrawHooks();
      if (hasError) throw firstError;
    },
  };

  Object.defineProperty(api, 'gl', { value: gl, enumerable: false });
  return api;
}

// Shared WebGL2 textured-quad program owned by the air-texture manager surface.
// Extracted from air-canvas-host/texture-presenter so there is a single quad
// program implementation: one lazily compiled GLSL ES 3.00 program per GL
// context, cached per drawer, with the surrounding GL state snapshotted and
// restored around every draw (success or throw). Pure JS over an injected
// WebGL2 context; zero host globals, zero node: imports.

export const TEXTURE_QUAD_VERTEX_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'layout(location = 0) in vec2 aPosition;',
  'layout(location = 1) in vec2 aUv;',
  'out vec2 vUv;',
  'void main() {',
  '  vUv = aUv;',
  '  gl_Position = vec4(aPosition, 0.0, 1.0);',
  '}',
].join('\n');

export const TEXTURE_QUAD_FRAGMENT_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'in vec2 vUv;',
  'uniform sampler2D uTexture;',
  'uniform vec4 uUvRect;',
  'uniform float uOpacity;',
  'uniform float uAlphaFromRed;',
  'uniform float uPremultiply;',
  'out vec4 outColor;',
  'void main() {',
  '  vec2 uv = uUvRect.xy + vUv * (uUvRect.zw - uUvRect.xy);',
  '  vec4 texel = texture(uTexture, uv);',
  '  if (uAlphaFromRed > 0.5) {',
  '    texel = vec4(1.0, 1.0, 1.0, texel.r);',
  '  }',
  '  float alpha = clamp(texel.a * uOpacity, 0.0, 1.0);',
  '  vec3 premulRgb = mix(texel.rgb, texel.rgb * texel.a, uPremultiply);',
  '  outColor = vec4(premulRgb * uOpacity, alpha);',
  '}',
].join('\n');

const QUAD_VERTEX_FLOATS = 4;
const QUAD_VERTICES = new Float32Array([
  -1, -1, 0, 0,
  1, -1, 1, 0,
  -1, 1, 0, 1,
  1, 1, 1, 1,
]);

export const TEXTURE_QUAD_REQUIRED_METHODS = Object.freeze([
  'useProgram', 'createShader', 'shaderSource', 'compileShader', 'createProgram', 'linkProgram',
  'getUniformLocation', 'drawArrays', 'createBuffer', 'bindBuffer', 'bufferData',
  'vertexAttribPointer', 'enableVertexAttribArray', 'activeTexture', 'bindTexture', 'viewport',
  'enable', 'disable',
]);

const QUAD_FALLBACK_GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  FLOAT: 0x1406,
  TRIANGLE_STRIP: 0x0005,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ARRAY_BUFFER_BINDING: 0x8894,
  VIEWPORT: 0x0ba2,
  BLEND: 0x0be2,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  ONE: 0x0001,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FUNC_ADD: 0x8006,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  SCISSOR_BOX: 0x0c10,
});

// Lists every built-in quad requirement a target GL context is missing (empty
// when the context can run the quad program). Callers wrap the result in their
// own structured error vocabulary.
export function getMissingTextureQuadMethods(targetGl) {
  if (!isObjectLike(targetGl)) return [...TEXTURE_QUAD_REQUIRED_METHODS, 'blendFuncSeparate'];
  const missing = [];
  for (const method of TEXTURE_QUAD_REQUIRED_METHODS) {
    if (typeof targetGl[method] !== 'function') missing.push(method);
  }
  if (typeof targetGl.blendFunc !== 'function' && typeof targetGl.blendFuncSeparate !== 'function') {
    missing.push('blendFuncSeparate');
  }
  return missing;
}

function enumOf(name, targetGl) {
  return targetGl[name] !== undefined && targetGl[name] !== null ? targetGl[name] : QUAD_FALLBACK_GL[name];
}

function compileShader(targetGl, type, source, label) {
  const shader = targetGl.createShader(type);
  if (!shader) {
    throw new Error(`built-in ${label} shader creation returned null`);
  }
  try {
    targetGl.shaderSource(shader, source);
    targetGl.compileShader(shader);
    if (typeof targetGl.getShaderParameter === 'function') {
      const status = targetGl.getShaderParameter(shader, enumOf('COMPILE_STATUS', targetGl) || targetGl.COMPILE_STATUS || QUAD_FALLBACK_GL.COMPILE_STATUS);
      if (!status) {
        const log = typeof targetGl.getShaderInfoLog === 'function' ? targetGl.getShaderInfoLog(shader) : '';
        throw new Error(`built-in ${label} shader compile failed: ${String(log || 'unknown error')}`);
      }
    }
    return shader;
  } catch (err) {
    if (typeof targetGl.deleteShader === 'function') {
      try { targetGl.deleteShader(shader); } catch { /* best effort */ }
    }
    throw err;
  }
}

function destroyProgramResources(res) {
  const targetGl = res.gl;
  try {
    if (res.vao && typeof targetGl.deleteVertexArray === 'function') targetGl.deleteVertexArray(res.vao);
  } catch { /* best effort */ }
  try {
    if (res.buffer && typeof targetGl.deleteBuffer === 'function') targetGl.deleteBuffer(res.buffer);
  } catch { /* best effort */ }
  try {
    if (res.program && typeof targetGl.deleteProgram === 'function') targetGl.deleteProgram(res.program);
  } catch { /* best effort */ }
  res.vao = null;
  res.buffer = null;
  res.program = null;
}

function safeParam(targetGl, pname) {
  if (pname === undefined || pname === null || typeof targetGl.getParameter !== 'function') return undefined;
  try {
    const v = targetGl.getParameter(pname);
    return v === undefined ? undefined : v;
  } catch {
    return undefined;
  }
}

function safeCapEnabled(targetGl, cap) {
  if (cap === undefined || cap === null) return undefined;
  try {
    if (typeof targetGl.isEnabled === 'function') return Boolean(targetGl.isEnabled(cap));
    const v = safeParam(targetGl, cap);
    return typeof v === 'boolean' ? v : undefined;
  } catch {
    return undefined;
  }
}

function captureTrackedDrawState(targetGl, drawUnitEnum) {
  const activeTracked = readTrackedActiveEnum(targetGl);
  if (activeTracked === undefined) return null;
  let snap;
  try {
    snap = snapshotTrackedGLState(targetGl, {
      capNames: ['BLEND', 'DEPTH_TEST', 'CULL_FACE', 'SCISSOR_TEST'],
    });
  } catch (_err) {
    return null;
  }
  const e = (name) => enumOf(name, targetGl);
  const texture0 = e('TEXTURE0');
  const prevActive = activeTracked >= texture0 ? activeTracked : drawUnitEnum;
  const trackedBound = readTrackedBinding(targetGl, drawUnitEnum);
  const caps = snap.caps || {};
  const blend = snap.blend || [];
  return {
    activeTexture: prevActive,
    drawUnitEnum,
    drawUnitBound: trackedBound === undefined ? undefined : trackedBound,
    currentProgram: snap.prog,
    vao: snap.vao,
    arrayBuffer: safeParam(targetGl, e('ARRAY_BUFFER_BINDING')),
    viewport: snap.viewport,
    scissorBox: snap.scissorBox,
    blend: caps.BLEND,
    depthTest: caps.DEPTH_TEST,
    cullFace: caps.CULL_FACE,
    scissorTest: caps.SCISSOR_TEST,
    blendSrcRgb: blend[0],
    blendDstRgb: blend[1],
    blendSrcAlpha: blend[2],
    blendDstAlpha: blend[3],
    blendEqRgb: blend[4],
    blendEqAlpha: blend[5],
  };
}

function captureDrawState(targetGl, drawUnitEnum) {
  const trackedState = captureTrackedDrawState(targetGl, drawUnitEnum);
  if (trackedState) return trackedState;
  const e = (name) => enumOf(name, targetGl);
  const activeParam = safeParam(targetGl, e('ACTIVE_TEXTURE'));
  const prevActive = typeof activeParam === 'number' && activeParam >= e('TEXTURE0') ? activeParam : drawUnitEnum;
  const state = {
    activeTexture: prevActive,
    drawUnitEnum,
    drawUnitBound: undefined,
    currentProgram: safeParam(targetGl, e('CURRENT_PROGRAM')),
    vao: safeParam(targetGl, e('VERTEX_ARRAY_BINDING')),
    arrayBuffer: safeParam(targetGl, e('ARRAY_BUFFER_BINDING')),
    viewport: safeParam(targetGl, e('VIEWPORT')),
    scissorBox: safeParam(targetGl, e('SCISSOR_BOX')),
    blend: safeCapEnabled(targetGl, e('BLEND')),
    depthTest: safeCapEnabled(targetGl, e('DEPTH_TEST')),
    cullFace: safeCapEnabled(targetGl, e('CULL_FACE')),
    scissorTest: safeCapEnabled(targetGl, e('SCISSOR_TEST')),
    blendSrcRgb: safeParam(targetGl, e('BLEND_SRC_RGB')),
    blendDstRgb: safeParam(targetGl, e('BLEND_DST_RGB')),
    blendSrcAlpha: safeParam(targetGl, e('BLEND_SRC_ALPHA')),
    blendDstAlpha: safeParam(targetGl, e('BLEND_DST_ALPHA')),
    blendEqRgb: safeParam(targetGl, e('BLEND_EQUATION_RGB')),
    blendEqAlpha: safeParam(targetGl, e('BLEND_EQUATION_ALPHA')),
  };
  if (typeof targetGl.getParameter === 'function') {
    try {
      targetGl.activeTexture(drawUnitEnum);
      state.drawUnitBound = targetGl.getParameter(e('TEXTURE_BINDING_2D'));
    } catch {
      state.drawUnitBound = undefined;
    }
  }
  return state;
}

function restoreDrawState(targetGl, state) {
  if (!state) return;
  const e = (name) => enumOf(name, targetGl);
  try {
    targetGl.useProgram(state.currentProgram !== undefined ? state.currentProgram : null);
  } catch { /* best effort restore */ }
  try {
    if (state.vao !== undefined && typeof targetGl.bindVertexArray === 'function') {
      targetGl.bindVertexArray(state.vao || null);
    }
  } catch { /* best effort restore */ }
  try {
    if (state.arrayBuffer !== undefined) {
      targetGl.bindBuffer(e('ARRAY_BUFFER'), state.arrayBuffer || null);
    }
  } catch { /* best effort restore */ }
  try {
    targetGl.activeTexture(state.drawUnitEnum);
    if (state.drawUnitBound !== undefined) {
      targetGl.bindTexture(e('TEXTURE_2D'), state.drawUnitBound || null);
    }
    targetGl.activeTexture(state.activeTexture);
  } catch { /* best effort restore */ }
  try {
    const vp = state.viewport;
    if (vp && typeof vp.length === 'number' && vp.length >= 4) {
      targetGl.viewport(Number(vp[0]), Number(vp[1]), Number(vp[2]), Number(vp[3]));
    }
  } catch { /* best effort restore */ }
  const restoreCap = (capName, enabled) => {
    if (enabled === undefined) return;
    const cap = e(capName);
    try {
      if (enabled) targetGl.enable(cap);
      else targetGl.disable(cap);
    } catch { /* best effort restore */ }
  };
  restoreCap('BLEND', state.blend);
  restoreCap('DEPTH_TEST', state.depthTest);
  restoreCap('CULL_FACE', state.cullFace);
  restoreCap('SCISSOR_TEST', state.scissorTest);
  try {
    const vals = [state.blendSrcRgb, state.blendDstRgb, state.blendSrcAlpha, state.blendDstAlpha];
    if (vals.every((v) => typeof v === 'number')) {
      if (typeof targetGl.blendFuncSeparate === 'function') targetGl.blendFuncSeparate(vals[0], vals[1], vals[2], vals[3]);
      else if (typeof targetGl.blendFunc === 'function') targetGl.blendFunc(vals[0], vals[1]);
    }
  } catch { /* best effort restore */ }
  try {
    if (typeof state.blendEqRgb === 'number' || typeof state.blendEqAlpha === 'number') {
      const rgb = typeof state.blendEqRgb === 'number' ? state.blendEqRgb : e('FUNC_ADD');
      const alpha = typeof state.blendEqAlpha === 'number' ? state.blendEqAlpha : rgb;
      if (typeof targetGl.blendEquationSeparate === 'function') targetGl.blendEquationSeparate(rgb, alpha);
      else if (typeof targetGl.blendEquation === 'function') targetGl.blendEquation(rgb);
    }
  } catch { /* best effort restore */ }
  try {
    const sb = state.scissorBox;
    if (sb && typeof sb.length === 'number' && sb.length >= 4 && typeof targetGl.scissor === 'function') {
      targetGl.scissor(Number(sb[0]), Number(sb[1]), Number(sb[2]), Number(sb[3]));
    }
  } catch { /* best effort restore */ }
}

function markQuadStage(err, stage) {
  const wrapped = err instanceof Error ? err : new Error(String(err));
  if (wrapped.quadStage === undefined) {
    try {
      wrapped.quadStage = stage;
    } catch { /* frozen error object: keep the original throw */ }
  }
  return wrapped;
}

// Creates an independent quad-program cache keyed by target GL context. Each
// presenter owns one drawer so its lazily compiled program, VAO and buffer are
// released exactly once on dispose() while surviving per-entry disposal.
export function createTextureQuadDrawer() {
  const programs = new Map();
  let programCreations = 0;

  function ensureProgramResources(targetGl) {
    const cached = programs.get(targetGl);
    if (cached) return cached;
    const e = (name) => enumOf(name, targetGl);
    let program = null;
    let buffer = null;
    let vao = null;
    let vs = null;
    let fs = null;
    try {
      vs = compileShader(targetGl, e('VERTEX_SHADER'), TEXTURE_QUAD_VERTEX_SHADER, 'vertex');
      fs = compileShader(targetGl, e('FRAGMENT_SHADER'), TEXTURE_QUAD_FRAGMENT_SHADER, 'fragment');
      program = targetGl.createProgram();
      if (!program) throw new Error('built-in quad createProgram returned null');
      if (typeof targetGl.attachShader === 'function') {
        targetGl.attachShader(program, vs);
        targetGl.attachShader(program, fs);
      }
      if (typeof targetGl.bindAttribLocation === 'function') {
        targetGl.bindAttribLocation(program, 0, 'aPosition');
        targetGl.bindAttribLocation(program, 1, 'aUv');
      }
      targetGl.linkProgram(program);
      if (typeof targetGl.getProgramParameter === 'function') {
        const linkStatus = targetGl.getProgramParameter(program, e('LINK_STATUS'));
        if (!linkStatus) {
          const log = typeof targetGl.getProgramInfoLog === 'function' ? targetGl.getProgramInfoLog(program) : '';
          throw new Error(`built-in quad program link failed: ${String(log || 'unknown error')}`);
        }
      }
      if (typeof targetGl.detachShader === 'function') {
        try {
          targetGl.detachShader(program, vs);
          targetGl.detachShader(program, fs);
        } catch { /* best effort */ }
      }
      if (typeof targetGl.deleteShader === 'function') {
        targetGl.deleteShader(vs);
        targetGl.deleteShader(fs);
        vs = null;
        fs = null;
      }

      if (typeof targetGl.createVertexArray === 'function' && typeof targetGl.bindVertexArray === 'function') {
        vao = targetGl.createVertexArray();
        if (!vao) throw new Error('built-in quad createVertexArray returned null');
      }
      if (typeof targetGl.bindVertexArray === 'function') targetGl.bindVertexArray(vao);
      buffer = targetGl.createBuffer();
      if (!buffer) throw new Error('built-in quad createBuffer returned null');
      targetGl.bindBuffer(e('ARRAY_BUFFER'), buffer);
      targetGl.bufferData(e('ARRAY_BUFFER'), QUAD_VERTICES, e('STATIC_DRAW'));
      const stride = QUAD_VERTEX_FLOATS * 4;
      targetGl.enableVertexAttribArray(0);
      targetGl.vertexAttribPointer(0, 2, e('FLOAT'), false, stride, 0);
      targetGl.enableVertexAttribArray(1);
      targetGl.vertexAttribPointer(1, 2, e('FLOAT'), false, stride, 2 * 4);

      const res = {
        gl: targetGl,
        program,
        buffer,
        vao,
        uTexture: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uTexture') : null,
        uUvRect: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uUvRect') : null,
        uOpacity: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uOpacity') : null,
        uAlphaFromRed: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uAlphaFromRed') : null,
        uPremultiply: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uPremultiply') : null,
      };
      programs.set(targetGl, res);
      programCreations += 1;
      return res;
    } catch (err) {
      if (vs && typeof targetGl.deleteShader === 'function') {
        try { targetGl.deleteShader(vs); } catch { /* best effort */ }
      }
      if (fs && typeof targetGl.deleteShader === 'function') {
        try { targetGl.deleteShader(fs); } catch { /* best effort */ }
      }
      destroyProgramResources({ gl: targetGl, program, buffer, vao });
      throw err;
    }
  }

  function draw(targetGl, opts = {}) {
    const unit = Number.isInteger(opts.unit) && opts.unit >= 0 ? opts.unit : 0;
    const unitEnum = enumOf('TEXTURE0', targetGl) + unit;
    const snapshot = captureDrawState(targetGl, unitEnum);
    let stage = 'builtInQuadProgram';
    try {
      const res = ensureProgramResources(targetGl);
      stage = 'builtInQuad';
      const e = (name) => enumOf(name, targetGl);
      targetGl.useProgram(res.program);
      if (typeof targetGl.bindVertexArray === 'function') targetGl.bindVertexArray(res.vao);
      targetGl.bindBuffer(e('ARRAY_BUFFER'), res.buffer);

      targetGl.activeTexture(unitEnum);
      targetGl.bindTexture(e('TEXTURE_2D'), opts.handle);
      const u = (loc) => loc !== null && loc !== undefined;
      if (u(res.uTexture) && typeof targetGl.uniform1i === 'function') targetGl.uniform1i(res.uTexture, unit);

      const uvRect = opts.uvRect;
      if (u(res.uUvRect) && typeof targetGl.uniform4f === 'function') {
        targetGl.uniform4f(res.uUvRect, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
      }
      if (u(res.uOpacity) && typeof targetGl.uniform1f === 'function') targetGl.uniform1f(res.uOpacity, opts.opacity);
      if (u(res.uAlphaFromRed) && typeof targetGl.uniform1f === 'function') {
        targetGl.uniform1f(res.uAlphaFromRed, opts.alphaFromRed ? 1 : 0);
      }
      if (u(res.uPremultiply) && typeof targetGl.uniform1f === 'function') {
        targetGl.uniform1f(res.uPremultiply, opts.premultiply ? 1 : 0);
      }

      const vp = opts.viewport;
      targetGl.viewport(vp[0], vp[1], vp[2], vp[3]);

      if (opts.blend !== false) {
        targetGl.enable(e('BLEND'));
        if (typeof targetGl.blendFuncSeparate === 'function') {
          targetGl.blendFuncSeparate(e('ONE'), e('ONE_MINUS_SRC_ALPHA'), e('ONE'), e('ONE_MINUS_SRC_ALPHA'));
        } else {
          targetGl.blendFunc(e('ONE'), e('ONE_MINUS_SRC_ALPHA'));
        }
        if (typeof targetGl.blendEquation === 'function') targetGl.blendEquation(e('FUNC_ADD'));
      } else {
        targetGl.disable(e('BLEND'));
      }
      for (const cap of ['DEPTH_TEST', 'CULL_FACE', 'SCISSOR_TEST']) {
        try { targetGl.disable(e(cap)); } catch { /* optional capability */ }
      }

      targetGl.drawArrays(e('TRIANGLE_STRIP'), 0, QUAD_VERTICES.length / QUAD_VERTEX_FLOATS);
      return true;
    } catch (err) {
      throw markQuadStage(err, stage);
    } finally {
      try {
        restoreDrawState(targetGl, snapshot);
      } catch (restoreErr) {
        if (typeof opts.onRestoreError === 'function') {
          try { opts.onRestoreError(restoreErr); } catch { /* error recorder must not mask draw result */ }
        }
      }
    }
  }

  function dispose() {
    let disposedAny = false;
    for (const res of programs.values()) {
      destroyProgramResources(res);
      disposedAny = true;
    }
    programs.clear();
    return disposedAny;
  }

  function getStats() {
    return { creations: programCreations, active: programs.size };
  }

  return { draw, dispose, getStats };
}
