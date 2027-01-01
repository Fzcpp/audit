// Image resource uploader: mirrors decoded images from a vnode doc's
// image cache into RGBA8 textures and publishes a render-plan compatible
// resourceMap. Pure JS, host-agnostic: GL work goes through the injected
// texture manager (or a manager built from the injected gl), and doc
// access goes through duck-typed getDecodedImage / getDecodedImageFor /
// imageCache / onDirtyBatch hooks. No host globals are touched.
//
// Decoded entries are normalized the same way air-vnode normalizes them
// ({ image, width, height, src } with width/height falling back to
// naturalWidth/naturalHeight; the entry itself is the upload source when it
// carries no explicit image/source handle). Each src is uploaded once and
// pinned to a reserved texture page (IMAGE_PAGE_BASE 65536+ by default, the
// same page-id space as air-assembly image resources, clear of glyph atlas
// pages which start at 0; override with options.startPage). The exposed
// resourceMap is a live Map: src -> { image, width, height, naturalWidth,
// naturalHeight, src, textureRef, page, resourceId }, where textureRef and
// page are the reserved page id, so air-runtime render-plan's resource
// resolver emits texture quads carrying that page. Entries are frozen
// snapshots: a re-upload replaces the published object, it never mutates one
// a frame may already hold.
//
// Change detection: an upload is skipped while the doc cache entry for a src
// resolves to the same content identity (same image handle for source
// entries, or same pixel-data buffer for data entries, plus same dimensions,
// sampling/transform hints and version). The wrapper object itself is not
// part of the identity: a doc or caller that hands over a fresh decoded
// descriptor object each frame around an unchanged image handle or buffer
// still dedupes, so static images are uploaded once and reused. Replacing the
// image handle, swapping in a new pixel buffer, changing dimensions, or
// bumping an explicit version field forces a re-upload: the old texture is
// released and a fresh one takes the same page.
// Pixel data entries (typed-array data) are instead re-uploaded in place via
// updateSubTexture when the manager supports it, so the page keeps its
// identity and no texture is churned. Missing or non-positive dimensions
// fail closed: nothing is uploaded, and any previously published entry for
// the src is unpublished (its texture released) so no stale quad can draw;
// the failure is recorded per src (see getError(src)).
//
// Reserved pages come from a reuse pool: allocation is lowest-free from
// startPage (a released page is handed to the next upload) instead of a
// monotonic counter, so page ids stay bounded by the live entry count under
// churn instead of growing for the uploader's whole lifetime. Replacing an
// entry's texture keeps its page. releasePage(page) (alias
// releaseImageTexture(page)) is the page-id counterpart of release(src): it
// frees the owning entry's texture and returns the page to the pool. A
// non-integer or below-startPage page fails closed with
// ERR_AIR_TEXTURE_IMAGE_UNKNOWN_PAGE; a valid but currently unowned page is
// an idempotent no-op returning false. After dispose(), releasePage keeps
// the same shape-based contract: a malformed token fails closed with
// ERR_AIR_TEXTURE_IMAGE_DISPOSED while a valid-shaped token returns false.
// updateImageTexture(page[, decoded]) re-uploads the decoded image for the
// src owning the page in place (same page; same texture when the manager
// supports updateSubTexture and the dimensions match) and fails closed
// with the same code for unknown pages. An explicit updateImageTexture
// call always re-uploads: it bypasses the fingerprint short-circuit, so
// pixel bytes redrawn in place on the same entry object (identical refs,
// same dimensions, no version bump) still reach the texture. With no
// decoded override, an explicit entry re-uploads its retained last decoded
// input and is never replaced by the doc cache nor unpublished; a
// doc-sourced entry resolves through the doc cache and fails closed with
// ERR_AIR_TEXTURE_IMAGE_MISSING when the doc no longer resolves it.
//
// Metrics (M661, additive): getStats() additionally reports cumulative
// uploads (fresh creates + in-place pixel updates + forced re-uploads),
// releases (entry drops via release/releasePage/syncFromDoc/dispose), and
// dedupeHits (identical-fingerprint sync short-circuits). Page lookups go
// through a page->src index maintained by publish/unpublish, so allocation
// and per-page operations are O(1)-ish rather than linear scans. M676 adds
// bytes (live RGBA8 bytes), uploadBytes (cumulative uploaded RGBA8 bytes),
// errorCodes (per-code counts of getError(src) entries), maxTextureBytes
// (budget of an internally built texture manager, or null), and getEntry()
// byteLength. maxTextureBytes in options is forwarded when building the
// texture manager from gl. Explicit overrides passed to updateImageTexture
// pin the entry like upload(src, decoded); syncFromDoc only mass-prunes when
// the doc exposes an enumerable cache or getDecodedImage(src). As in the
// image registry (M721), a manager throwing a falsy value records a truthy
// Error instead, and error-code reads are defensive, so errors/errorCodes
// reconcile and getError never returns a falsy recorded error. M750 extends
// that reconciliation across the whole upload/sync surface: any decoded-input
// resolution, normalization, or texture-manager failure for a known src is
// recorded via getError(src) (failing closed on a previously published entry)
// instead of propagating unrecorded, so getError/getStats stay authoritative
// for every failure mode, including hostile doc/decoded getters. M774
// completes the last two: a sync-level missing-manager failure records
// under every cached src, and an img-resolution throw with no trustworthy
// src records under the empty src (observable via getError('')) instead of
// propagating unrecorded.
//
// Orientation + premultiply convention (M1054):
// By default AIR batch draws these textures with air-render/shaders.mjs
// TEXTURE_QUAD, which samples `texel`, multiplies by `vColor`, then runs
// `toPremul(combined) = (rgb * a, a)` before blending (ONE,
// ONE_MINUS_SRC_ALPHA), and air-render/batch.mjs never sets UV_FLIP_Y.
// Default uploads are therefore UNPREMULTIPLIED and UNFLIPPED (this uploader
// always forwards `premultiplyAlpha:false, flipY:false` to createTexture, so
// the manager's upload pin keeps UNPACK_PREMULTIPLY_ALPHA_WEBGL /
// UNPACK_FLIP_Y_WEBGL off even though the manager can honor those flags for
// direct native-source callers).
//
// Explicit `premultiplyAlpha: true` / `flipY: true` hints (`premultiply` /
// `premultiplyAlpha` / `premultipliedAlpha`, `flipY` / `flipYWebGL`, using
// the air-assembly texture-pipeline boolean vocabulary) are an OPT-OUT of
// that AIR batch convention for pixel-data (`data`) entries only: the raw
// RGBA bytes are transformed ONCE in-process (transformPixelData:
// premultiply rgb by alpha, reverse row order) and createTexture is still
// called with `premultiplyAlpha: false, flipY: false` (matching
// air-assembly/texture-pipeline.mjs buildCreateOptions, so GL flags stay
// off and never premultiply or flip a second time). Drawing such a texture
// through unmodified AIR TEXTURE_QUAD would double-premultiply or sample
// upside-down — the caller opting in is responsible for pairing matching
// blend/UV state. Native image SOURCES never transform at upload (the
// manager pins both UNPACK flags off), so their applied state is always
// false/false. A hint flip busts the fingerprint and forces a re-create
// (never an in-place update). Applied `premultiplyAlpha`/`flipY` and
// `requestedPremultiplyAlpha`/`requestedFlipY` are exposed on getEntry()
// and as NON-ENUMERABLE frozen properties on resourceMap snapshots (the
// enumerable render-plan shape stays the pinned 12 keys). Options
// `premultiplyAlpha` / `flipY` set the uploader-wide hint default (false).
//
// GL context state preservation (M1054): texture-manager's upload paths pin
// all 5 UNPACK_* states and bind on unit 0. Every createTexture /
// updateSubTexture call below runs inside withUploadStatePreserved, which
// saves UNPACK_* + ACTIVE_TEXTURE + TEXTURE_BINDING_2D (both unit 0 and the
// host's pre-upload active unit) beforehand and restores them in `finally`
// (reconciling the manager's unit-0 bind cache), so game Three.js uploads or
// draws running right after never inherit AIR's flags or bindings.
// M1463: the snapshot also covers UNPACK_ROW_LENGTH / UNPACK_IMAGE_HEIGHT /
// UNPACK_COLORSPACE_CONVERSION_WEBGL when the context reports them, and the
// live PIXEL_UNPACK_BUFFER_BINDING: a PBO left bound by external code is
// unbound to null before any manager upload runs (CPU ArrayBufferView
// uploads must never execute with a PBO bound) and the exact previous PBO
// binding is restored in the same finally (success or throw).
//
// Entry lifecycle is explicit: the uploader never evicts on its own. Callers
// release with release(src) / releaseAll() / dispose(), or prune entries
// whose src left the doc cache with syncFromDoc(). syncFromDoc only prunes
// doc-sourced entries (those uploaded from the doc cache/getters); explicit
// uploads (upload(src, decoded) or an img carrying its own _decodedImage)
// survive unrelated dirty batches and stay until released. An img counts as
// doc-sourced when the doc resolves an entry for its src (the vnode loader
// and cache-hit paths store the cache entry itself on img._decodedImage, so
// those imgs prune like upload(src)); a node-local _decodedImage with no doc
// entry for the src is explicit, as is an explicit override passed to
// updateImageTexture(page, decoded). syncFromDoc never overwrites an existing
// explicit entry for a cached src, and an explicit entry re-uploaded via an
// img stays explicit (origin does not flip merely because the doc cache later
// gains/loses that src). A doc-sourced entry stays doc-sourced even if
// re-uploaded from a node's stale _decodedImage after cache eviction, so it
// still prunes on the next sync. maxEntries only
// caps the number of live entries; an upload that would exceed it fails
// closed with ERR_AIR_TEXTURE_IMAGE_CAP and leaves existing entries
// untouched. When the doc exposes onDirtyBatch(cb), the uploader subscribes
// once and re-syncs on every delivered batch (newly decoded images appear
// without a manual sync); unsubscribe() detaches, and dispose() releases
// everything and unsubscribes.

import { createTextureManager } from './texture-manager.mjs';
import {
  readTrackedActiveTexture,
  readTrackedPixelStorei,
  readTrackedTextureBinding,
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

const DEFAULT_IMAGE_PAGE_BASE = 0x10000;
const DEFAULT_MAX_ENTRIES = 256;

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
  // Error-message / key formatting must never throw on its own (M861).
  try {
    return String(value);
  } catch (_describeError) {
    return '<unreadable>';
  }
}

function srcKey(src) {
  if (src === undefined || src === null) return '';
  try {
    return String(src);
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
  // returned option value; a hostile one throws raw. NaN routes to the
  // documented validation error instead (M861 follow-up).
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

function positiveIntOrNull(value) {
  // Number() coercion can throw on a hostile valueOf/toString (M861);
  // an uncoercible dimension is simply invalid (null), so the caller
  // records the structured DIMS error instead of leaking the raw throw.
  let numeric;
  try {
    numeric = Number(value);
  } catch (_coerceError) {
    return null;
  }
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  return numeric;
}

function binaryBytes(value) {
  if (value instanceof Uint8Array || value instanceof Uint8ClampedArray) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  // Other typed-array views (Float32Array, Uint16Array, DataView, ...) are
  // passed through unchanged so the texture manager applies its own
  // data-type validation (ERR_AIR_TEXTURE_DATA_TYPE for non-Uint8 views in
  // rgba8) instead of the uploader silently reinterpreting their raw
  // backing bytes as pixel data.
  if (ArrayBuffer.isView(value)) return value;
  return null;
}

function safeEntryRead(decoded, name) {
  try {
    return decoded[name];
  } catch (_readError) {
    return undefined;
  }
}

// M934: resolve the effective texture filter for a decoded entry from the
// M912 hint fields (`sampling`, `imageRendering`, `filter`). Nearest wins
// when any field asks for it ('nearest', 'pixelated', 'crisp-edges'); an
// explicit 'linear' entry never downgrades... it also never upgrades: the
// uploader-level default applies when no field asks for nearest. Returns
// { filter: 'nearest'|'linear'|null, imageRendering } where filter null
// means "use the uploader default". Guarded reads: a hostile hint getter
// degrades to the default instead of escaping normalization.
function resolveEntrySampling(decoded) {
  const samplingRaw = safeEntryRead(decoded, 'sampling');
  const renderingRaw = safeEntryRead(decoded, 'imageRendering');
  const filterRaw = safeEntryRead(decoded, 'filter');
  const lower = (v) => {
    try {
      return typeof v === 'string' ? v.trim().toLowerCase() : null;
    } catch (_coerceError) {
      return null;
    }
  };
  const sampling = lower(samplingRaw);
  const rendering = lower(renderingRaw);
  const entryFilter = lower(filterRaw);
  const wantsNearest = sampling === 'nearest' || sampling === 'pixelated' || sampling === 'crisp-edges' || sampling === 'crisp_edges'
    || rendering === 'pixelated' || rendering === 'crisp-edges' || rendering === 'crisp_edges'
    || entryFilter === 'nearest';
  const knownRendering = rendering === 'pixelated' || rendering === 'crisp-edges'
    ? rendering
    : (rendering === 'smooth' || rendering === 'auto' ? rendering : null);
  return {
    filter: wantsNearest ? 'nearest' : null,
    imageRendering: knownRendering,
  };
}

const PREMULTIPLY_HINT_NAMES = Object.freeze(['premultiply', 'premultiplyAlpha', 'premultipliedAlpha']);
const FLIP_Y_HINT_NAMES = Object.freeze(['flipY', 'flipYWebGL']);

// M1054: read a boolean transform hint (`premultiply`/`premultiplyAlpha`/
// `premultipliedAlpha` or `flipY`/`flipYWebGL`, the air-assembly
// texture-pipeline vocabulary) off a decoded entry. Guarded like the
// sampling hints: a throwing getter degrades to the uploader default, and
// string spellings ('true'/'premultiply'...) resolve like the pipeline's
// normalizeBooleanVariant. The FIRST present field wins.
function resolveBoolHint(decoded, names) {
  for (const name of names) {
    const raw = safeEntryRead(decoded, name);
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'string') {
      const s = raw.trim().toLowerCase();
      if (s === 'true' || s === '1' || s === 'yes' || s === 'premultiply' || s === 'premultiplied' || s === 'flip' || s === 'flipped') return true;
      if (s === 'false' || s === '0' || s === 'no' || s === 'none' || s === 'unpremultiplied') return false;
      continue;
    }
    return Boolean(raw);
  }
  return null;
}

// M1054: apply the requested premultiply/flipY transforms to raw RGBA bytes
// IN-PROCESS (mirrors air-assembly texture-pipeline applyPixelTransforms).
// This runs only on the pixel-data path: a native image source bypasses it
// because texSubImage2D with a TexImageSource would double-transform if the
// GL unpack flags transformed it (this uploader forwards both flags false, so
// the manager's pin keeps a source upload unpremultiplied and unflipped).
function transformPixelData(data, width, height, premultiply, flipY) {
  if (!premultiply && !flipY) return data;
  if (!(data instanceof Uint8Array) && !(data instanceof Uint8ClampedArray)) return data;
  const out = new Uint8Array(data.length);
  out.set(data);
  if (premultiply) {
    for (let i = 0; i + 3 < out.length; i += 4) {
      const a = out[i + 3];
      if (a === 255) continue;
      out[i] = Math.round((out[i] * a) / 255);
      out[i + 1] = Math.round((out[i + 1] * a) / 255);
      out[i + 2] = Math.round((out[i + 2] * a) / 255);
    }
  }
  if (flipY) {
    const rowBytes = width * 4;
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
  return out;
}

const UPLOAD_GL_ENUM_DEFAULTS = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE0: 0x84c0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_IMAGE_HEIGHT: 0x806e,
  UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  PIXEL_UNPACK_BUFFER: 0x88ec,
  PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
});

const UPLOAD_UNPACK_PNAMES = Object.freeze([
  'UNPACK_SKIP_PIXELS', 'UNPACK_SKIP_ROWS', 'UNPACK_FLIP_Y_WEBGL',
  'UNPACK_PREMULTIPLY_ALPHA_WEBGL', 'UNPACK_ALIGNMENT',
  'UNPACK_ROW_LENGTH', 'UNPACK_IMAGE_HEIGHT', 'UNPACK_COLORSPACE_CONVERSION_WEBGL',
]);

function readPropSafe(obj, name) {
  try {
    return obj ? obj[name] : undefined;
  } catch (_err) {
    return undefined;
  }
}

function glEnumOf(gl, name) {
  const value = readPropSafe(gl, name);
  return typeof value === 'number' ? value : UPLOAD_GL_ENUM_DEFAULTS[name];
}

function readBoundTexture2DSafe(gl, getParameter, bindingEnum) {
  // Mirror texture-manager savePrimaryBinding (M908): minimal mocks that omit
  // the TEXTURE_BINDING_2D constant may return null from getParameter for
  // unknown pnames even while a texture is bound — never unbind unit 0 based
  // on that fake null.
  const constVal = readPropSafe(gl, 'TEXTURE_BINDING_2D');
  if (constVal === undefined || constVal === null) return { known: false, handle: null };
  if (typeof getParameter !== 'function') return { known: false, handle: null };
  try {
    const handle = getParameter.call(gl, bindingEnum);
    if (handle === null || typeof handle === 'object' || typeof handle === 'function') {
      return { known: true, handle };
    }
    return { known: false, handle: null };
  } catch (_err) {
    return { known: false, handle: null };
  }
}

function captureUploadGLState(manager, fallbackGl) {
  const managerGl = readPropSafe(manager, 'gl');
  const isContext = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');
  const gl = isContext(managerGl) ? managerGl : (isContext(fallbackGl) ? fallbackGl : null);
  if (!gl) {
    const saveForDraw = readPropSafe(manager, 'saveUploadContextForDraw');
    if (typeof saveForDraw === 'function') {
      try {
        return { mode: 'manager', manager, saved: saveForDraw.call(manager) };
      } catch (_err) {
        // Fall through to a no-op token when even the manager snapshot fails.
      }
    }
    return { mode: 'none' };
  }

  const getParameter = readPropSafe(gl, 'getParameter');
  const canQuery = typeof getParameter === 'function';
  const texture0 = glEnumOf(gl, 'TEXTURE0');
  const activeTexEnum = glEnumOf(gl, 'ACTIVE_TEXTURE');
  const binding2dEnum = glEnumOf(gl, 'TEXTURE_BINDING_2D');
  const texture2dEnum = glEnumOf(gl, 'TEXTURE_2D');

  const unpack = [];
  for (const name of UPLOAD_UNPACK_PNAMES) {
    const pname = glEnumOf(gl, name);
    let value;
    let have = false;
    const trackedValue = readTrackedPixelStore(gl, pname);
    if (trackedValue !== undefined) {
      value = trackedValue;
      have = true;
    } else if (canQuery) {
      try {
        value = getParameter.call(gl, pname);
        have = true;
      } catch (_err) {
        // Skip unreadable unpack state rather than guessing a host value.
      }
    }
    if (have && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) {
      unpack.push([pname, value]);
    }
  }

  // M1463: a PIXEL_UNPACK_BUFFER left bound by external code would make any
  // CPU texSubImage2D/texStorage2D with an ArrayBufferView misinterpret the
  // bytes as a PBO offset (or throw). Unbind it for the upload bracket and
  // restore the exact previous binding in restoreUploadGLState.
  let pbo = null;
  const bindBuffer = readPropSafe(gl, 'bindBuffer');
  const pboEnum = readPropSafe(gl, 'PIXEL_UNPACK_BUFFER');
  const pboBindingEnum = readPropSafe(gl, 'PIXEL_UNPACK_BUFFER_BINDING');
  if (typeof bindBuffer === 'function'
    && typeof pboEnum === 'number' && Number.isFinite(pboEnum)
    && typeof pboBindingEnum === 'number' && Number.isFinite(pboBindingEnum)) {
    let savedPbo;
    let readablePbo = canQuery;
    if (canQuery) {
      try {
        savedPbo = getParameter.call(gl, pboBindingEnum);
      } catch (_err) {
        readablePbo = false;
      }
    }
    if (readablePbo && (savedPbo === null || savedPbo === 0)) {
      pbo = { bindBuffer, pboEnum, unbound: false, handle: null };
    } else {
      const handle = readablePbo
        && (typeof savedPbo === 'object' || typeof savedPbo === 'function' || typeof savedPbo === 'number')
        ? savedPbo
        : null;
      try {
        bindBuffer.call(gl, pboEnum, null);
        pbo = { bindBuffer, pboEnum, unbound: true, handle };
      } catch (_err) {
        pbo = null;
      }
    }
  }

  let savedActiveUnit = null;
  const trackedActive = readTrackedActiveEnum(gl);
  if (trackedActive !== undefined && trackedActive >= texture0) {
    savedActiveUnit = trackedActive;
  } else if (canQuery) {
    try {
      const v = getParameter.call(gl, activeTexEnum);
      if (typeof v === 'number' && Number.isFinite(v)) savedActiveUnit = v;
    } catch (_err) {
      // Unknown active unit: never guess a switch target.
    }
  }
  // Read the mutators only after the tracked reads above: the tracker seed has
  // installed its wrappers by now, so these are the live wrapped references.
  const activeTexture = readPropSafe(gl, 'activeTexture');
  const pixelStorei = readPropSafe(gl, 'pixelStorei');
  const bindTexture = readPropSafe(gl, 'bindTexture');
  const canSwitch = typeof activeTexture === 'function';

  let activeBinding = { known: false, handle: null };
  let unit0Binding = { known: false, handle: null };
  const bindingConst = readPropSafe(gl, 'TEXTURE_BINDING_2D');
  if (bindingConst !== undefined && bindingConst !== null) {
    const trackedActiveBinding = savedActiveUnit !== null
      ? readTrackedBinding(gl, savedActiveUnit)
      : undefined;
    activeBinding = trackedActiveBinding !== undefined
      ? normalizeTrackedBinding(trackedActiveBinding)
      : readBoundTexture2DSafe(gl, getParameter, binding2dEnum);
    if (savedActiveUnit !== null && canSwitch) {
      if (savedActiveUnit === texture0) {
        unit0Binding = activeBinding;
      } else {
        const trackedUnit0 = readTrackedBinding(gl, texture0);
        if (trackedUnit0 !== undefined) {
          unit0Binding = normalizeTrackedBinding(trackedUnit0);
        } else {
          let switched = false;
          try {
            activeTexture.call(gl, texture0);
            switched = true;
            unit0Binding = readBoundTexture2DSafe(gl, getParameter, binding2dEnum);
          } catch (_err) {
            unit0Binding = { known: false, handle: null };
          } finally {
            if (switched) {
              try {
                activeTexture.call(gl, savedActiveUnit);
              } catch (_restoreErr) {
                savedActiveUnit = null;
              }
            }
          }
        }
      }
    }
  }

  let managerFallback = null;
  const saveForDraw = readPropSafe(manager, 'saveUploadContextForDraw');
  if (typeof saveForDraw === 'function') {
    try { managerFallback = saveForDraw.call(manager); } catch (_err) { managerFallback = null; }
  }

  return {
    mode: 'gl',
    manager,
    managerFallback,
    gl,
    unpack,
    texture2dEnum,
    texture0,
    activeTexEnum,
    savedActiveUnit,
    activeBinding,
    unit0Binding,
    pbo,
    pixelStorei,
    bindTexture,
    activeTexture: canSwitch ? activeTexture : null,
    getParameter: canQuery ? getParameter : null,
  };
}

function restoreUploadGLState(state) {
  if (!state || state.mode === 'none') return;
  if (state.mode === 'manager') {
    const restoreForDraw = readPropSafe(state.manager, 'restoreUploadContextForDraw');
    if (typeof restoreForDraw === 'function') {
      try { restoreForDraw.call(state.manager, state.saved); } catch (_err) { /* best-effort */ }
    }
    return;
  }

  const { gl, manager } = state;
  const { getParameter, texture2dEnum, texture0, savedActiveUnit } = state;
  // Re-read the live mutators at restore time: the tracker (or another host
  // wrapper) may have wrapped them after this snapshot was captured, and a
  // stale pre-wrap reference would bypass the tracking bookkeeping.
  const pixelStorei = readPropSafe(gl, 'pixelStorei');
  const bindTexture = readPropSafe(gl, 'bindTexture');
  const activeTexture = readPropSafe(gl, 'activeTexture');
  if (typeof pixelStorei === 'function') {
    for (const [pname, value] of state.unpack) {
      try { pixelStorei.call(gl, pname, value); } catch (_err) { /* best-effort */ }
    }
  }

  // M1279: restore the manager snapshot whenever it was taken. It used to
  // run only when the raw unit-0 binding was unreadable
  // (!unit0Binding.known), but a context whose getParameter cannot report
  // UNPACK_* (minimal mocks) leaves state.unpack short while the binding
  // IS readable — the manager-held caller tuple is then the only copy of
  // the host flags those pnames, and skipping it pinned FLIP_Y /
  // PREMULTIPLY / ALIGNMENT at the manager's values forever. When the raw
  // save captured every pname the manager holds, the re-apply below is a
  // no-op duplicate of identical values.
  if (state.managerFallback) {
    const restoreForDraw = readPropSafe(manager, 'restoreUploadContextForDraw');
    if (typeof restoreForDraw === 'function') {
      try {
        restoreForDraw.call(manager, state.managerFallback);
      } catch (_err) {
        const invalidateU0 = readPropSafe(manager, 'invalidateUnitZeroBindingCache');
        if (typeof invalidateU0 === 'function') {
          try { invalidateU0.call(manager); } catch (_e) { /* best-effort */ }
        }
      }
    }
    // Re-apply raw-saved unpack values after any manager-context restore so
    // every host unpack flag wins over manager defaults.
    if (typeof pixelStorei === 'function') {
      for (const [pname, value] of state.unpack) {
        try { pixelStorei.call(gl, pname, value); } catch (_err) { /* best-effort */ }
      }
    }
  }

  let unit0HandledByManager = false;
  if (state.unit0Binding.known) {
    const restorePrimary = readPropSafe(manager, 'restorePrimaryBinding');
    if (typeof restorePrimary === 'function') {
      try {
        restorePrimary.call(manager, state.unit0Binding.handle);
        unit0HandledByManager = true;
      } catch (_err) {
        unit0HandledByManager = false;
      }
    }
  }

  if (!unit0HandledByManager && state.unit0Binding.known && typeof bindTexture === 'function') {
    if (activeTexture) {
      try {
        activeTexture.call(gl, texture0);
        bindTexture.call(gl, texture2dEnum, state.unit0Binding.handle);
      } catch (_err) {
        // Fall through to active-unit restoration below.
      }
    } else if (savedActiveUnit === null || savedActiveUnit === texture0) {
      try {
        bindTexture.call(gl, texture2dEnum, state.unit0Binding.handle);
      } catch (_err) { /* best-effort */ }
    }
  }

  const targetActiveUnit = savedActiveUnit !== null
    ? savedActiveUnit
    : (() => {
      const tracked = readTrackedActiveEnum(gl);
      if (tracked !== undefined) return tracked;
      if (!getParameter) return null;
      try {
        const v = getParameter.call(gl, state.activeTexEnum);
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      } catch (_err) {
        return null;
      }
    })();

  if (typeof bindTexture === 'function' && state.activeBinding.known) {
    try {
      if (activeTexture && targetActiveUnit !== null) {
        activeTexture.call(gl, targetActiveUnit);
      }
      if (!activeTexture || targetActiveUnit === null || targetActiveUnit !== texture0 || !unit0HandledByManager) {
        bindTexture.call(gl, texture2dEnum, state.activeBinding.handle);
      }
    } catch (_err) {
      // best-effort
    }
  }

  if (activeTexture && targetActiveUnit !== null) {
    try { activeTexture.call(gl, targetActiveUnit); } catch (_err) { /* best-effort */ }
  }

  if (!unit0HandledByManager) {
    const invalidateUnit0 = readPropSafe(manager, 'invalidateUnitZeroBindingCache');
    if (typeof invalidateUnit0 === 'function') {
      try { invalidateUnit0.call(manager); } catch (_err) { /* best-effort */ }
    }
  }

  // M1463: restore the exact pre-upload PIXEL_UNPACK_BUFFER binding last.
  if (state.pbo && state.pbo.unbound) {
    try {
      state.pbo.bindBuffer.call(gl, state.pbo.pboEnum, state.pbo.handle);
    } catch (_err) { /* best-effort */ }
  }
}

function withUploadStatePreserved(manager, fallbackGl, fn) {
  const state = captureUploadGLState(manager, fallbackGl);
  try {
    return fn();
  } finally {
    restoreUploadGLState(state);
  }
}

function normalizeDecoded(src, decoded) {
  if (!isObjectLike(decoded)) return null;
  const width = positiveIntOrNull(
    decoded.width !== undefined && decoded.width !== null ? decoded.width : decoded.naturalWidth,
  );
  const height = positiveIntOrNull(
    decoded.height !== undefined && decoded.height !== null ? decoded.height : decoded.naturalHeight,
  );
  if (width === null || height === null) return null;
  const image = decoded.image !== undefined && decoded.image !== null
    ? decoded.image
    : (decoded.source !== undefined && decoded.source !== null ? decoded.source : decoded);
  const rawData = decoded.data !== undefined && decoded.data !== null ? decoded.data : null;
  // Non-binary pixel data (plain arrays, strings, numbers) is passed through
  // unchanged so the texture manager rejects it with
  // ERR_AIR_TEXTURE_DATA_TYPE instead of the value being dropped to null and
  // the descriptor itself being uploaded as an image source handle.
  const data = rawData !== null ? (binaryBytes(rawData) ?? rawData) : null;
  const entrySampling = resolveEntrySampling(decoded);
  // M1054: per-entry flipY/premultiply hints, null when the entry carries
  // none (the uploader default applies). Applied state is resolved in
  // uploadEntry: pixel-data entries transform in-process; native sources
  // never transform (the manager pins the GL unpack flags off).
  const premultiplyHint = resolveBoolHint(decoded, PREMULTIPLY_HINT_NAMES);
  const flipYHint = resolveBoolHint(decoded, FLIP_Y_HINT_NAMES);
  return {
    image,
    data,
    rawData,
    width,
    height,
    // M934: null = uploader default; 'nearest' = M912 pixelated hint.
    entryFilter: entrySampling.filter,
    imageRendering: entrySampling.imageRendering,
    premultiplyHint,
    flipYHint,
  };
}

/**
 * Create an image resource uploader over a vnode doc's decoded image cache.
 *
 * @param {object} options
 * @param {object} [options.textureManager] createTextureManager instance; when
 *   omitted, one is built lazily from `options.gl` on the first upload.
 * @param {object} [options.gl] WebGL2 context used to build the texture manager
 *   when `textureManager` is not supplied.
 * @param {object} [options.doc] vnode doc exposing getDecodedImage(src),
 *   getDecodedImageFor(img), an imageCache Map (or _imageCache), and optionally
 *   onDirtyBatch(cb). May be attached later via attachDoc().
 * @param {number} [options.startPage] first reserved texture page id
 *   (default 65536, the air-assembly image page space). Alias: imagePageBase.
 * @param {number} [options.maxEntries] cap on live entries (default 256).
 * @param {number} [options.maxTextureBytes] byte budget forwarded to the texture
 *   manager built from options.gl when textureManager is not supplied.
 * @param {string} [options.filter] texture filter 'linear' (default) or 'nearest'.
 * @param {string} [options.wrap] texture wrap 'clamp' (default) or 'repeat'.
 * @param {boolean} [options.premultiplyAlpha] uploader-wide M1054 premultiply
 *   hint default (false). Applied in-process ONCE to pixel-data entries only
 *   (opt-out of AIR batch's unpremultiplied convention — caller must pair
 *   blend/UV state); GL create flags are still forwarded false, and native
 *   sources always upload unpremultiplied (manager pins the flag off).
 * @param {boolean} [options.flipY] uploader-wide M1054 flipY hint default
 *   (false). Applied in-process ONCE to pixel-data entries only (opt-out of
 *   AIR batch's unflipped UV convention); GL create flags stay false.
 * @returns {object} uploader facade
 */
export function createImageResourceUploader(options = {}) {
  if (!isObjectLike(options)) {
    throw new TypeError('createImageResourceUploader: options must be an object');
  }

  // Guarded option reads (M861): a throwing options getter fails with the
  // documented validation error instead of leaking the raw getter throw.
  const startPageOption = readOption(options, 'startPage');
  const imagePageBaseOption = startPageOption === UNREADABLE_OPTION
    ? UNREADABLE_OPTION
    : readOption(options, 'imagePageBase');
  const startPageRaw = startPageOption !== undefined && startPageOption !== null && startPageOption !== UNREADABLE_OPTION
    ? startPageOption
    : (imagePageBaseOption !== undefined && imagePageBaseOption !== null && imagePageBaseOption !== UNREADABLE_OPTION
      ? imagePageBaseOption
      : DEFAULT_IMAGE_PAGE_BASE);
  if (startPageOption === UNREADABLE_OPTION || imagePageBaseOption === UNREADABLE_OPTION) {
    throw new RangeError('createImageResourceUploader: startPage must be a non-negative integer, got <unreadable>');
  }
  const startPage = safeNumber(startPageRaw);
  if (!Number.isInteger(startPage) || startPage < 0) {
    throw new RangeError(`createImageResourceUploader: startPage must be a non-negative integer, got ${describeValue(startPageRaw)}`);
  }

  const maxEntriesOption = readOption(options, 'maxEntries');
  if (maxEntriesOption === UNREADABLE_OPTION) {
    throw new RangeError('createImageResourceUploader: maxEntries must be a positive integer, got <unreadable>');
  }
  const maxEntriesRaw = maxEntriesOption !== undefined && maxEntriesOption !== null
    ? maxEntriesOption
    : DEFAULT_MAX_ENTRIES;
  const maxEntries = safeNumber(maxEntriesRaw);
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new RangeError(`createImageResourceUploader: maxEntries must be a positive integer, got ${describeValue(maxEntriesRaw)}`);
  }

  const maxTextureBytesOption = readOption(options, 'maxTextureBytes');
  if (maxTextureBytesOption === UNREADABLE_OPTION) {
    throw new RangeError('createImageResourceUploader: maxTextureBytes must be a non-negative number, got <unreadable>');
  }
  const maxTextureBytes = maxTextureBytesOption === undefined || maxTextureBytesOption === null
    ? undefined
    : safeNumber(maxTextureBytesOption);
  if (maxTextureBytes !== undefined && (Number.isNaN(maxTextureBytes) || maxTextureBytes < 0)) {
    throw new RangeError(`createImageResourceUploader: maxTextureBytes must be a non-negative number, got ${describeValue(maxTextureBytesOption)}`);
  }

  const filterOption = readOption(options, 'filter');
  const filter = filterOption === undefined || filterOption === null
    ? 'linear'
    : safeLowerString(filterOption);
  if (filter !== 'linear' && filter !== 'nearest') {
    throw new RangeError(`createImageResourceUploader: unsupported filter "${describeValue(filterOption)}" (expected linear or nearest)`);
  }
  const wrapOption = readOption(options, 'wrap');
  const wrap = wrapOption === undefined || wrapOption === null
    ? 'clamp'
    : safeLowerString(wrapOption);
  if (wrap !== 'clamp' && wrap !== 'repeat') {
    throw new RangeError(`createImageResourceUploader: unsupported wrap "${describeValue(wrapOption)}" (expected clamp or repeat)`);
  }

  // M1054: uploader-wide flipY/premultiply hint defaults. Guarded reads
  // (M861 discipline): an unreadable option degrades to false instead of
  // leaking the raw getter throw; the resolveBoolHint string vocabulary
  // ('true'/'false'/...) applies.
  const premultiplyOption = readOption(options, 'premultiplyAlpha');
  const premultiplyDefault = premultiplyOption === UNREADABLE_OPTION || premultiplyOption === undefined || premultiplyOption === null
    ? false
    : (resolveBoolHint({ premultiplyAlpha: premultiplyOption }, ['premultiplyAlpha']) === true);
  const flipYOption = readOption(options, 'flipY');
  const flipYDefault = flipYOption === UNREADABLE_OPTION || flipYOption === undefined || flipYOption === null
    ? false
    : (resolveBoolHint({ flipY: flipYOption }, FLIP_Y_HINT_NAMES) === true);

  const textureManagerOption = readOption(options, 'textureManager');
  let textureManager = textureManagerOption !== undefined && textureManagerOption !== null && textureManagerOption !== UNREADABLE_OPTION
    ? textureManagerOption
    : null;
  if (textureManagerOption === UNREADABLE_OPTION) {
    throw new TypeError('createImageResourceUploader: options.textureManager must provide createTexture');
  }
  if (textureManager !== null) {
    // A throwing createTexture getter must fail with the documented
    // validation error, not leak the raw getter throw (M829, mirroring
    // releaseTex's guarded-read contract).
    let createTextureFn;
    try {
      createTextureFn = textureManager.createTexture;
    } catch (_createReadError) {
      createTextureFn = undefined;
    }
    if (typeof createTextureFn !== 'function') {
      throw new TypeError('createImageResourceUploader: options.textureManager must provide createTexture');
    }
  }
  const glOption = readOption(options, 'gl');
  const gl = glOption !== undefined && glOption !== null && glOption !== UNREADABLE_OPTION ? glOption : null;

  const entries = new Map();
  const pageToSrc = new Map();
  const errors = new Map();
  const resourceMap = new Map();
  let generation = 0;
  let disposed = false;
  let doc = null;
  let unsubscribeDirty = null;
  let uploadCount = 0;
  let uploadBytesTotal = 0;
  let releaseCount = 0;
  let dedupeHitCount = 0;

  function noteUpload(byteLength) {
    uploadCount += 1;
    uploadBytesTotal += byteLength;
  }

  function ensureTextureManager() {
    if (textureManager) return textureManager;
    if (!gl) {
      throw structuredError(
        TypeError,
        'ERR_AIR_TEXTURE_IMAGE_NO_MANAGER',
        'createImageResourceUploader: textureManager or gl is required to upload images',
      );
    }
    const managerOptions = { gl };
    if (maxTextureBytes !== undefined) managerOptions.maxTextureBytes = maxTextureBytes;
    textureManager = createTextureManager(managerOptions);
    return textureManager;
  }

  function releaseTex(texId) {
    if (texId === undefined || texId === null) return;
    // M1279: manager.release runs inside the same state preservation as the
    // upload calls. A manager whose release path pins UNPACK_* (deferred
    // flush inside delete) or binds on unit 0 must not leak those flags to
    // the game's next upload after release/dispose/re-create.
    // Reading .release itself may throw on a hostile manager (throwing
    // getter); that must not wedge dropEntry/releaseAll/dispose, so the
    // read stays inside the best-effort guard (M800).
    try {
      if (textureManager && typeof textureManager.release === 'function') {
        withUploadStatePreserved(textureManager, gl, () => textureManager.release(texId));
      }
    } catch (_releaseError) {
      // Best-effort release; the entry is dropped regardless.
    }
  }

  function safeRead(read) {
    try {
      return read();
    } catch (_readError) {
      return undefined;
    }
  }

  function safeManagerRead(manager, name) {
    try {
      return manager ? manager[name] : undefined;
    } catch (_readError) {
      return undefined;
    }
  }

  // M620: manager context epoch. A manager that reports getContextEpoch()
  // (texture-manager does) invalidates every cached upload fingerprint when
  // onContextLost() bumps it: the GL objects behind the dedupe'd texture are
  // gone, so the next sync must re-create and re-upload instead of returning
  // the stale published snapshot. Managers without the method (minimal
  // custom mocks) keep the epoch-less content-only dedupe (null).
  function managerContextEpoch(manager) {
    const fn = safeManagerRead(manager, 'getContextEpoch');
    if (typeof fn !== 'function') return null;
    try {
      const value = fn.call(manager);
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    } catch (_epochError) {
      return null;
    }
  }

  function fingerprintOf(rawEntry, normalized) {
    return {
      // M565: identity is content-based, never the wrapper object itself.
      // Pixel-data uploads carry no image handle (their bytes are the upload
      // identity), so the source handle is compared only for source entries;
      // a fresh wrapper object per frame around an unchanged handle/buffer
      // must still dedupe or every frame re-uploads all static images.
      imageRef: normalized.data !== null ? null : normalized.image,
      dataRef: normalized.rawData,
      width: normalized.width,
      height: normalized.height,
      // M934: effective texture filter is part of upload identity — a hint
      // flip (linear -> pixelated) with identical pixels must re-create the
      // texture, not dedupe-hit the old LINEAR one.
      filter: normalized.entryFilter,
      imageRendering: normalized.imageRendering,
      // M1054: requested flipY/premultiply hints are upload identity too —
      // a hint flip changes the uploaded bytes (pixel data) or the
      // recorded applied state (native sources), so it must never
      // dedupe-hit the previous texture.
      premultiplyHint: normalized.premultiplyHint,
      flipYHint: normalized.flipYHint,
      // A hostile decoded entry may throw on version reads; an unreadable
      // version fingerprints as undefined rather than failing the upload.
      version: isObjectLike(rawEntry) ? safeRead(() => rawEntry.version) : undefined,
    };
  }

  function fingerprintEqual(a, b) {
    return Object.is(a.imageRef, b.imageRef)
      && Object.is(a.dataRef, b.dataRef)
      && Object.is(a.version, b.version)
      && a.width === b.width
      && a.height === b.height
      && a.filter === b.filter
      && a.imageRendering === b.imageRendering
      && Object.is(a.premultiplyHint, b.premultiplyHint)
      && Object.is(a.flipYHint, b.flipYHint);
  }

  // Lowest-free page allocation from startPage over the live entry pages.
  // pageToSrc is kept in sync by publish/unpublish (the single choke points
  // for entry visibility), so allocation and page lookups stay O(1)-ish
  // instead of rescanning every live entry per call (bounded by maxEntries).
  function allocatePage() {
    let page = startPage;
    while (pageToSrc.has(page)) page += 1;
    return page;
  }

  function entryByPage(page) {
    const src = pageToSrc.get(page);
    return src === undefined ? null : (entries.get(src) || null);
  }

  function unknownPageError(page) {
    return structuredError(
      RangeError,
      'ERR_AIR_TEXTURE_IMAGE_UNKNOWN_PAGE',
      `createImageResourceUploader: image page ${describeValue(page)} is not a reserved page owned by this uploader (startPage ${startPage})`,
      { page, startPage },
    );
  }

  function requireOwnedPage(page, operation) {
    if (!Number.isInteger(page) || page < startPage) {
      throw unknownPageError(page);
    }
    const entry = entryByPage(page);
    if (entry) return entry;
    if (operation === 'updateImageTexture') {
      throw unknownPageError(page);
    }
    return null;
  }

  function publish(entry) {
    pageToSrc.set(entry.page, entry.src);
    // M934: additive hint fields on the published snapshot. `sampling` /
    // `filter` carry the effective texture filter ('nearest' for pixelated
    // entries, 'linear' otherwise) and `imageRendering` the normalized
    // keyword ('pixelated'/'crisp-edges' when known, else 'auto'), matching
    // the M912 descriptor vocabulary air-assembly emits. Frozen snapshots
    // keep their creation-time values (a re-upload replaces the object).
    const entryFilter = entry.fingerprint ? entry.fingerprint.filter : null;
    // M1054: applied vs requested transform state. The texture manager pins
    // UNPACK_PREMULTIPLY_ALPHA_WEBGL / UNPACK_FLIP_Y_WEBGL off, so a native
    // source always lands unpremultiplied + unflipped (applied false) even
    // when the entry asked for true; pixel-data entries apply the request
    // in-process (uploadEntry stores the applied pair on the entry).
    // These four fields are non-enumerable so the render-plan enumerable
    // shape (Object.keys) stays the pinned 12 keys; getEntry() also returns
    // them for callers that want a plain descriptor.
    const requestedPremultiplyAlpha = entry.premultiplyHint === null || entry.premultiplyHint === undefined
      ? premultiplyDefault
      : entry.premultiplyHint;
    const requestedFlipY = entry.flipYHint === null || entry.flipYHint === undefined
      ? flipYDefault
      : entry.flipYHint;
    const resource = {
      image: entry.image,
      width: entry.width,
      height: entry.height,
      naturalWidth: entry.width,
      naturalHeight: entry.height,
      src: entry.src,
      textureRef: entry.page,
      page: entry.page,
      resourceId: entry.src,
      sampling: entryFilter === 'nearest' ? 'nearest' : 'linear',
      filter: entryFilter === 'nearest' ? 'nearest' : 'linear',
      imageRendering: entry.fingerprint && entry.fingerprint.imageRendering
        ? entry.fingerprint.imageRendering
        : 'auto',
    };
    Object.defineProperties(resource, {
      premultiplyAlpha: { value: entry.appliedPremultiply === true, enumerable: false },
      flipY: { value: entry.appliedFlipY === true, enumerable: false },
      requestedPremultiplyAlpha: { value: requestedPremultiplyAlpha, enumerable: false },
      requestedFlipY: { value: requestedFlipY, enumerable: false },
    });
    entry.resource = Object.freeze(resource);
    resourceMap.set(entry.src, entry.resource);
  }

  function unpublish(entry) {
    if (pageToSrc.get(entry.page) === entry.src) {
      pageToSrc.delete(entry.page);
    }
    if (resourceMap.get(entry.src) === entry.resource) {
      resourceMap.delete(entry.src);
    }
  }

  function dropEntry(entry) {
    releaseTex(entry.texId);
    entry.texId = null;
    unpublish(entry);
    entries.delete(entry.src);
    releaseCount += 1;
  }

  function recordError(src, err) {
    // A manager may throw a falsy value (null/undefined/''/0/false); recording
    // it as-is would make getError(src) indistinguishable from "no error" and
    // break the recorded-errors == errorCodes invariant (M721, mirroring the
    // M705 image-registry normalization).
    const recorded = err ? err : new Error('createImageResourceUploader: texture operation threw a falsy value');
    errors.set(src, recorded);
    return recorded;
  }

  function safeErrorCode(err) {
    try {
      const rawCode = err !== null && err !== undefined ? err.code : undefined;
      return typeof rawCode === 'string' && rawCode ? rawCode : 'UNKNOWN';
    } catch (_codeError) {
      return 'UNKNOWN';
    }
  }

  function invalidDimsError(src, decoded) {
    // Guarded reads (M861): a throwing width/height getter on an already
    // invalid decoded entry must not mask the structured DIMS error.
    const width = isObjectLike(decoded) ? safeRead(() => decoded.width) : undefined;
    const height = isObjectLike(decoded) ? safeRead(() => decoded.height) : undefined;
    return structuredError(
      RangeError,
      'ERR_AIR_TEXTURE_IMAGE_DIMS',
      `createImageResourceUploader: decoded image for src "${describeValue(src)}" has invalid dimensions ${describeValue(width)}x${describeValue(height)}`,
      { src, width, height },
    );
  }

  function failClosed(entry) {
    if (!entry) return;
    dropEntry(entry);
  }

  function missingDecodedError(src) {
    return structuredError(
      Error,
      'ERR_AIR_TEXTURE_IMAGE_MISSING',
      `createImageResourceUploader: no decoded image for src "${src}" in the doc image cache`,
      { src },
    );
  }

  function uploadEntry(src, rawEntry, manager, sourceOrigin, opts) {
    const normalized = normalizeDecoded(src, rawEntry);
    if (!normalized) {
      failClosed(entries.get(src));
      throw recordError(src, invalidDimsError(src, rawEntry));
    }
    const fingerprint = fingerprintOf(rawEntry, normalized);
    const existing = entries.get(src);
    const contextEpoch = managerContextEpoch(manager);
    // M620: a context-epoch change (manager.onContextLost()) means the GL
    // objects behind the existing entry are gone; content identity alone must
    // not dedupe-hit or in-place update a texture from the old context.
    const epochCurrent = !existing || contextEpoch === null || existing.contextEpoch === contextEpoch;

    // Force re-upload (explicit updateImageTexture) bypasses the fingerprint
    // short-circuit: pixel bytes redrawn in place on the same entry object
    // share the fingerprint with the last upload, and only an explicit
    // refresh request can tell them apart from an unchanged upload.
    if (existing && !(opts && opts.force) && epochCurrent && fingerprintEqual(existing.fingerprint, fingerprint)) {
      dedupeHitCount += 1;
      existing.pinnedExplicit = sourceOrigin === 'explicit';
      existing.fromDoc = sourceOrigin === 'doc';
      errors.delete(src);
      return existing.resource;
    }

    const isPixelData = normalized.data !== null;
    // M1054: resolve the effective transform request (entry hint wins over
    // the uploader default). Only pixel-data uploads apply it (in-process);
    // native sources stay unpremultiplied + unflipped under the manager's
    // UNPACK pin, so their applied state is always false/false.
    const requestedPremultiply = normalized.premultiplyHint === null ? premultiplyDefault : normalized.premultiplyHint;
    const requestedFlipY = normalized.flipYHint === null ? flipYDefault : normalized.flipYHint;
    const appliedPremultiply = isPixelData ? requestedPremultiply : false;
    const appliedFlipY = isPixelData ? requestedFlipY : false;
    const uploadData = isPixelData
      ? transformPixelData(normalized.data, normalized.width, normalized.height, appliedPremultiply, appliedFlipY)
      : null;
    const canUpdateInPlace = existing
      && epochCurrent
      && isPixelData
      && existing.width === normalized.width
      && existing.height === normalized.height
      // M934: an in-place pixel update cannot change the texture's filter;
      // a hint flip must go through the recreate path below.
      && (existing.fingerprint ? existing.fingerprint.filter : null) === (fingerprint.filter)
      // M1054: same for the transform hints — a premultiply/flipY flip with
      // identical bytes must re-create, not silently keep the old bytes.
      && Object.is(existing.premultiplyHint, fingerprint.premultiplyHint)
      && Object.is(existing.flipYHint, fingerprint.flipYHint)
      && typeof safeManagerRead(manager, 'updateSubTexture') === 'function';
    if (canUpdateInPlace) {
      try {
        withUploadStatePreserved(manager, gl, () => manager.updateSubTexture(existing.texId, {
          x: 0,
          y: 0,
          width: normalized.width,
          height: normalized.height,
          data: uploadData,
        }));
      } catch (err) {
        // Fail closed: a failed in-place update must not leave the stale
        // texture published under a recorded error (P2-1).
        failClosed(entries.get(src));
        throw recordError(src, err);
      }
      noteUpload(normalized.width * normalized.height * 4);
      existing.fingerprint = fingerprint;
      existing.image = normalized.image;
      existing.lastDecoded = rawEntry;
      existing.premultiplyHint = fingerprint.premultiplyHint;
      existing.flipYHint = fingerprint.flipYHint;
      existing.appliedPremultiply = appliedPremultiply;
      existing.appliedFlipY = appliedFlipY;
      existing.contextEpoch = contextEpoch;
      existing.pinnedExplicit = sourceOrigin === 'explicit';
      existing.fromDoc = sourceOrigin === 'doc';
      errors.delete(src);
      publish(existing);
      return existing.resource;
    }

    if (!existing && entries.size >= maxEntries) {
      throw recordError(src, structuredError(
        RangeError,
        'ERR_AIR_TEXTURE_IMAGE_CAP',
        `createImageResourceUploader: maxEntries ${maxEntries} reached; cannot upload new src "${src}"`,
        { src, maxEntries },
      ));
    }

    const createOptions = {
      width: normalized.width,
      height: normalized.height,
      format: 'rgba8',
      // M934: a per-entry M912 pixelated hint (nearest) wins over the
      // uploader default for THIS texture only; entries without a hint
      // keep the uploader-level filter (linear by default, so default
      // images and every glyph atlas stay LINEAR through their own path).
      filter: normalized.entryFilter !== null ? normalized.entryFilter : filter,
      wrap,
    };
    if (normalized.entryFilter === 'nearest') {
      createOptions.sampling = 'nearest';
      if (normalized.imageRendering !== null) {
        createOptions.imageRendering = normalized.imageRendering;
      }
    }
    // M1054: pixel-data transforms were already applied ONCE in-process
    // above, and native sources must not be transformed by GL (the real
    // manager pins UNPACK flags off and has no flipY/premultiply support).
    // Always pass false/false to createTexture so a manager that honours
    // createOptions.premultiplyAlpha/flipY via GL flags never transforms a
    // second time (matches texture-pipeline.mjs buildCreateOptions). The
    // APPLIED transform state lives on entry / resource / getEntry instead.
    createOptions.premultiplyAlpha = false;
    createOptions.flipY = false;
    if (isPixelData) createOptions.data = uploadData;
    else createOptions.source = normalized.image;

    let texId;
    try {
      texId = withUploadStatePreserved(manager, gl, () => {
        // Read the method guarded (M829): a manager whose createTexture getter
        // throws after construction must record/fail-closed with the getter's
        // own error (M750 contract), not propagate unrecorded or be masked
        // behind a generic missing-method error.
        const createTextureFn = safeManagerRead(manager, 'createTexture');
        if (createTextureFn === undefined) {
          // Guarded read failed (throwing getter): re-read unguarded inside
          // this try so the getter's own error is what records.
          return manager.createTexture(createOptions);
        }
        if (typeof createTextureFn !== 'function') {
          throw new TypeError('createImageResourceUploader: textureManager must provide createTexture');
        }
        return createTextureFn.call(manager, createOptions);
      });
    } catch (err) {
      // Fail closed: a failed re-allocation unpublishes any previously
      // published entry for the src so no stale quad can draw (P2-1).
      failClosed(entries.get(src));
      throw recordError(src, err);
    }

    if (existing) {
      noteUpload(normalized.width * normalized.height * 4);
      unpublish(existing);
      releaseTex(existing.texId);
      existing.texId = texId;
      existing.width = normalized.width;
      existing.height = normalized.height;
      existing.image = normalized.image;
      existing.fingerprint = fingerprint;
      existing.lastDecoded = rawEntry;
      existing.premultiplyHint = fingerprint.premultiplyHint;
      existing.flipYHint = fingerprint.flipYHint;
      existing.appliedPremultiply = appliedPremultiply;
      existing.appliedFlipY = appliedFlipY;
      existing.generation = generation;
      existing.contextEpoch = contextEpoch;
      existing.pinnedExplicit = sourceOrigin === 'explicit';
      existing.fromDoc = sourceOrigin === 'doc';
      errors.delete(src);
      publish(existing);
      return existing.resource;
    }

    const entry = {
      src,
      page: allocatePage(),
      texId,
      width: normalized.width,
      height: normalized.height,
      image: normalized.image,
      fingerprint,
      lastDecoded: rawEntry,
      premultiplyHint: fingerprint.premultiplyHint,
      flipYHint: fingerprint.flipYHint,
      appliedPremultiply,
      appliedFlipY,
      generation,
      contextEpoch,
      fromDoc: sourceOrigin === 'doc',
      pinnedExplicit: sourceOrigin === 'explicit',
      resource: null,
    };
    noteUpload(normalized.width * normalized.height * 4);
    entries.set(src, entry);
    errors.delete(src);
    publish(entry);
    return entry.resource;
  }

  function decodedForImg(img) {
    if (!isObjectLike(img)) return null;
    // Resolve the doc's own entry for this img's src first: whenever the doc
    // resolves an entry for the src, that entry is the upload source, even
    // if img._decodedImage still holds superseded bytes (real
    // getDecodedImageFor echoes _decodedImage first, so its result must not
    // outrank the cache entry for the src). With no doc attached, a
    // node-local _decodedImage is the only source and counts as explicit.
    const src = srcOfImg(img);
    if (doc && src) {
      const fromDoc = decodeFromDoc(src);
      if (fromDoc) return fromDoc;
    }
    if (img._decodedImage) return img._decodedImage;
    // Guarded read (M861): a throwing getDecodedImageFor getter must not
    // escape resolution raw when a doc is attached without this path.
    const getForFn = doc ? safeRead(() => doc.getDecodedImageFor) : undefined;
    if (doc && typeof getForFn === 'function') {
      const decoded = getForFn.call(doc, img);
      if (decoded) return decoded;
    }
    return null;
  }

  function srcOfImg(img) {
    if (!isObjectLike(img)) return null;
    if (typeof img.getAttribute === 'function') {
      const value = img.getAttribute('src');
      if (value !== undefined && value !== null && value !== '') return String(value);
    }
    const attrs = img._attrs;
    if (attrs && typeof attrs.get === 'function') {
      const value = attrs.get('src');
      if (value !== undefined && value !== null && value !== '') return String(value);
    }
    if (typeof img.src === 'string' && img.src !== '') return img.src;
    return null;
  }

  function docCache() {
    if (!doc) return null;
    const cache = safeRead(() => (doc.imageCache !== undefined && doc.imageCache !== null ? doc.imageCache : doc._imageCache));
    return cache === undefined ? null : cache;
  }

  function decodeFromDoc(src) {
    if (!doc) return null;
    const getter = safeRead(() => doc.getDecodedImage);
    if (typeof getter === 'function') {
      const decoded = getter.call(doc, src);
      if (decoded) return decoded;
    }
    const cache = docCache();
    if (cache && typeof cache.get === 'function') {
      const decoded = cache.get(src);
      if (decoded) return decoded;
    }
    return null;
  }

  function cacheSrcs() {
    if (!doc) return [];
    const cache = docCache();
    if (!cache || typeof cache.keys !== 'function') return [];
    return Array.from(cache.keys()).map((key) => String(key));
  }

  function assertAlive(operation) {
    if (disposed) {
      throw structuredError(
        Error,
        'ERR_AIR_TEXTURE_IMAGE_DISPOSED',
        `createImageResourceUploader.${operation}: uploader has been disposed`,
      );
    }
  }

  function resolveDecodedInput(srcOrImg, decodedOverride) {
    if (decodedOverride !== undefined && decodedOverride !== null) {
      if (typeof srcOrImg === 'string') {
        return { src: srcOrImg, decoded: decodedOverride, origin: 'explicit' };
      }
      const derived = srcOfImg(srcOrImg)
        || (isObjectLike(decodedOverride) && decodedOverride.src != null ? String(decodedOverride.src) : '');
      return { src: derived, decoded: decodedOverride, origin: 'explicit' };
    }
    if (typeof srcOrImg === 'string') {
      const src = srcOrImg;
      return { src, decoded: decodeFromDoc(src), origin: 'doc' };
    }
    const img = srcOrImg;
    // Classify by the doc cache, not by node-local bytes: whenever the doc
    // resolves an entry for the img src, that entry is the upload source
    // with origin 'doc' (fromDoc true, refreshable by syncFromDoc and
    // prunable after cache eviction), even if img._decodedImage still holds
    // superseded bytes. Real getDecodedImageFor echoes _decodedImage first,
    // so it must never outrank the cache entry for the src. Only when the
    // doc resolves nothing for the src does a node-local _decodedImage count
    // as an explicit upload; the getDecodedImageFor fallback below covers
    // docs that resolve by node rather than by src.
    if (doc) {
      const srcOfNode = srcOfImg(img);
      const existingForSrc = srcOfNode ? entries.get(srcOfNode) : undefined;
      if (existingForSrc && !existingForSrc.fromDoc) {
        // Already-pinned explicit entries stay explicit across node re-uploads
        // (syncFromDoc never overwrites them either); an img with _decodedImage
        // uses its own pixels, otherwise its last explicit input is retained.
        const local = isObjectLike(img) && img._decodedImage
          ? img._decodedImage
          : existingForSrc.lastDecoded;
        return { src: srcOfNode, decoded: local, origin: 'explicit' };
      }
      const docEntry = srcOfNode ? decodeFromDoc(srcOfNode) : null;
      if (docEntry) {
        return { src: srcOfNode, decoded: docEntry, origin: 'doc' };
      }
      if (isObjectLike(img) && img._decodedImage) {
        const decoded = img._decodedImage;
        const src = srcOfNode || (isObjectLike(decoded) && decoded.src != null ? String(decoded.src) : '');
        // A doc-sourced entry whose cache entry was evicted stays doc-sourced
        // even if re-uploaded from a stale node _decodedImage, so syncFromDoc
        // still prunes it once the cache entry is gone.
        return { src, decoded, origin: existingForSrc ? 'doc' : 'explicit' };
      }
      // Guarded read (M861): a throwing getDecodedImageFor getter now
      // surfaces inside upload()'s recording try under the known src
      // instead of escaping unrecorded when no prior probe consumed it.
      const getForFn = safeRead(() => doc.getDecodedImageFor);
      if (typeof getForFn === 'function') {
        const decoded = getForFn.call(doc, img);
        if (decoded) {
          const src = srcOfNode || (isObjectLike(decoded) && decoded.src != null ? String(decoded.src) : '');
          return { src, decoded, origin: 'doc' };
        }
      }
      return {
        src: srcOfNode,
        decoded: null,
        origin: 'doc',
      };
    }
    const decoded = decodedForImg(img);
    const src = srcOfImg(img) || (isObjectLike(decoded) && decoded.src != null ? String(decoded.src) : '');
    return { src, decoded, origin: 'explicit' };
  }

  function subscribeToDoc() {
    unsubscribeDirty = null;
    // Guarded read (M861): a throwing onDirtyBatch getter must not wedge
    // construction/attachDoc; the doc simply stays unsubscribed, matching
    // the existing best-effort subscribe contract.
    const onDirtyFn = doc ? safeRead(() => doc.onDirtyBatch) : undefined;
    if (!doc || typeof onDirtyFn !== 'function') return;
    try {
      const off = onDirtyFn.call(doc, () => {
        if (disposed) return;
        try {
          api.syncFromDoc();
        } catch (_syncError) {
          // Dirty-driven sync is best-effort; explicit sync/upload surfaces errors.
        }
      });
      unsubscribeDirty = typeof off === 'function' ? off : null;
    } catch (_subscribeError) {
      unsubscribeDirty = null;
    }
  }

  function detachFromDoc() {
    generation += 1;
    if (unsubscribeDirty) {
      try {
        unsubscribeDirty();
      } catch (_unsubscribeError) {
        // Unsubscribe is best-effort.
      }
      unsubscribeDirty = null;
    }
  }

  const api = {
    resourceMap,

    upload(srcOrImg, decodedOverride) {
      assertAlive('upload');
      let resolved;
      try {
        resolved = resolveDecodedInput(srcOrImg, decodedOverride);
      } catch (err) {
        // Resolution touched a throwing doc/img/decoded getter before a src
        // could be trusted (M750). Record against the best-known src when
        // one is derivable without re-touching hostile getters; otherwise
        // surface the throw unrecorded (there is no src to key it under).
        const fallbackSrc = typeof srcOrImg === 'string'
          ? srcOrImg
          : (safeRead(() => srcOfImg(srcOrImg)) || '');
        if (fallbackSrc) {
          failClosed(entries.get(fallbackSrc));
          throw recordError(fallbackSrc, err);
        }
        // No trustworthy src to key the failure under (e.g. the img's own
        // src getter threw in srcOfImg): record it under the empty src so
        // it stays observable via getError('')/getStats() instead of
        // vanishing until a generic catch (M774).
        if (isObjectLike(srcOrImg)) {
          throw recordError('', err);
        }
        throw err;
      }
      const src = resolved.src;
      const decoded = resolved.decoded;
      if (!src) {
        throw recordError(src, structuredError(
          TypeError,
          'ERR_AIR_TEXTURE_IMAGE_SRC',
          'createImageResourceUploader.upload: src must be a non-empty string (or an img node with a src)',
          { src },
        ));
      }
      if (!decoded) {
        // Fail closed: a missing doc entry must not leave a stale published
        // texture serving render-plan quads for this src.
        failClosed(entries.get(src));
        throw recordError(src, missingDecodedError(src));
      }
      let manager;
      try {
        manager = ensureTextureManager();
      } catch (err) {
        // Manager construction failure (e.g. neither textureManager nor gl
        // supplied) is recorded like every other upload failure (M750).
        failClosed(entries.get(src));
        throw recordError(src, err);
      }
      try {
        return uploadEntry(src, decoded, manager, resolved.origin);
      } catch (err) {
        // uploadEntry already records manager/dimension failures; anything
        // escaping it unrecorded (hostile decoded getters in normalization)
        // fails closed and records here (M750). Allocation/normalization
        // stage failures also unpublish any previously published entry so a
        // recorded error never coexists with a stale published texture.
        failClosed(entries.get(src));
        if (!errors.has(src) || errors.get(src) !== err) {
          const recorded = recordError(src, err);
          if (recorded !== err) throw recorded;
        }
        throw err;
      }
    },

    register(srcOrImg, decodedOverride) {
      return api.upload(srcOrImg, decodedOverride);
    },

    uploadFor(img) {
      assertAlive('uploadFor');
      if (!isObjectLike(img)) {
        throw new TypeError('createImageResourceUploader.uploadFor: img node is required');
      }
      return api.upload(img);
    },

    syncFromDoc() {
      assertAlive('syncFromDoc');
      let srcs;
      try {
        srcs = cacheSrcs();
      } catch (err) {
        // The cache enumeration itself failed; there is no per-src key to
        // record under, so surface it instead of silently syncing nothing.
        throw err;
      }
      if (srcs.length > 0) {
        try {
          ensureTextureManager();
        } catch (err) {
          // Record the sync-level manager failure under every cached src
          // (M774): getError(src)/errorCodes would otherwise under-report a
          // failure that upload(src) alone records.
          for (const src of srcs) recordError(src, err);
          throw err;
        }
      }
      const live = new Set(srcs);
      const uploaded = [];
      const cache = docCache();
      const canPrune = Boolean(
        (cache && typeof cache.keys === 'function') || (doc && typeof safeRead(() => doc.getDecodedImage) === 'function'),
      );
      if (canPrune) {
        for (const entry of Array.from(entries.values())) {
          if (!entry.fromDoc) continue;
          let stillThere = live.has(entry.src);
          if (!stillThere && doc !== null) {
            try {
              stillThere = decodeFromDoc(entry.src) !== null;
            } catch (err) {
              // A doc that throws while answering for this src fails closed
              // for that entry (unpublished + recorded) without aborting the
              // rest of the sync (M750).
              failClosed(entries.get(entry.src));
              recordError(entry.src, err);
              continue;
            }
          }
          if (!stillThere) dropEntry(entry);
        }
      }
      for (const src of srcs) {
        const existingForSrc = entries.get(src);
        if (existingForSrc && !existingForSrc.fromDoc) {
          // Explicitly pinned entry for a cached src (upload(src, decoded)
          // override or a node-local _decodedImage upload): syncFromDoc must
          // not clobber it with the cache version or flip it to doc-sourced.
          continue;
        }
        let decoded;
        try {
          decoded = decodeFromDoc(src);
        } catch (err) {
          // Per-src resolution failure: fail closed and record it, then keep
          // syncing the remaining cached images (M750).
          failClosed(entries.get(src));
          recordError(src, err);
          continue;
        }
        if (!decoded) {
          // Cached src whose value turned falsy (key still enumerated):
          // fail closed so no stale texture stays published for it.
          failClosed(entries.get(src));
          recordError(src, missingDecodedError(src));
          continue;
        }
        try {
          const manager = ensureTextureManager();
          const resource = uploadEntry(src, decoded, manager, 'doc');
          uploaded.push(resource.src);
        } catch (entryError) {
          // Fail-closed per entry: unpublish any stale entry and record
          // under the src (idempotent when uploadEntry already recorded
          // it), then continue with the rest.
          failClosed(entries.get(src));
          if (!errors.has(src)) recordError(src, entryError);
        }
      }
      return uploaded;
    },

    release(src) {
      const key = srcKey(src);
      const entry = entries.get(key);
      if (!entry) {
        // Error-only srcs (failed upload, no live entry) release their
        // recorded error too, so release() fully clears the src (M750);
        // an entirely unknown src still reports false.
        if (errors.has(key)) {
          errors.delete(key);
          return true;
        }
        return false;
      }
      dropEntry(entry);
      errors.delete(key);
      return true;
    },

    releasePage(page) {
      if (disposed && (!Number.isInteger(page) || page < startPage)) {
        // Post-dispose shape errors report the disposed state like the other
        // mutating APIs; a valid-shaped token below is an idempotent false.
        assertAlive('releasePage');
      }
      const entry = requireOwnedPage(page, 'releasePage');
      if (!entry) return false;
      dropEntry(entry);
      errors.delete(entry.src);
      return true;
    },

    releaseImageTexture(page) {
      return api.releasePage(page);
    },

    updateImageTexture(page, decodedOverride) {
      assertAlive('updateImageTexture');
      const entry = requireOwnedPage(page, 'updateImageTexture');
      const src = entry.src;
      let decoded = decodedOverride !== undefined && decodedOverride !== null ? decodedOverride : null;
      if (!decoded) {
        if (entry.fromDoc) {
          // Doc-sourced entries refresh from the doc cache; a doc that no
          // longer resolves the src fails closed below, mirroring upload().
          try {
            decoded = decodeFromDoc(src);
          } catch (err) {
            failClosed(entries.get(src));
            throw recordError(src, err);
          }
        } else {
          // Explicit entries retain their last decoded input, so a
          // no-override refresh re-uploads the owner's own image: the doc
          // cache never clobbers it and a missing doc entry never unpublishes
          // a still-valid texture.
          decoded = entry.lastDecoded !== undefined && entry.lastDecoded !== null ? entry.lastDecoded : null;
        }
      }
      if (!decoded) {
        // Mirror upload(): a missing decoded image fails closed so no stale
        // texture stays published for the page's src.
        failClosed(entries.get(src));
        throw recordError(src, missingDecodedError(src));
      }
      let manager;
      try {
        manager = ensureTextureManager();
      } catch (err) {
        failClosed(entries.get(src));
        throw recordError(src, err);
      }
      // Force: an explicit update must re-upload even when the fingerprint is
      // unchanged, so bytes redrawn in place on the same entry object (same
      // refs and dimensions, no version bump) reach the texture.
      const origin = decodedOverride !== undefined && decodedOverride !== null
        ? 'explicit'
        : (entry.fromDoc ? 'doc' : 'explicit');
      try {
        return uploadEntry(src, decoded, manager, origin, { force: true });
      } catch (err) {
        // Fail closed like upload(): an allocation/normalization failure
        // unpublishes the stale entry instead of leaving it published
        // under a recorded error.
        failClosed(entries.get(src));
        if (!errors.has(src) || errors.get(src) !== err) {
          const recorded = recordError(src, err);
          if (recorded !== err) throw recorded;
        }
        throw err;
      }
    },

    releaseAll() {
      for (const entry of Array.from(entries.values())) dropEntry(entry);
      errors.clear();
      return { released: true };
    },

    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      detachFromDoc();
      for (const entry of Array.from(entries.values())) dropEntry(entry);
      errors.clear();
      return { disposed: true, alreadyDisposed: false };
    },

    attachDoc(nextDoc) {
      assertAlive('attachDoc');
      detachFromDoc();
      doc = nextDoc !== undefined && nextDoc !== null ? nextDoc : null;
      subscribeToDoc();
      return doc;
    },

    unsubscribe() {
      if (unsubscribeDirty) {
        try {
          unsubscribeDirty();
        } catch (_unsubscribeError) {
          // Unsubscribe is best-effort.
        }
        unsubscribeDirty = null;
      }
      return { unsubscribed: true };
    },

    detachDoc() {
      detachFromDoc();
      doc = null;
      return null;
    },

    get(src) {
      const key = srcKey(src);
      const entry = entries.get(key);
      return entry ? entry.resource : undefined;
    },

    getEntry(src) {
      const key = srcKey(src);
      const entry = entries.get(key);
      if (!entry) return undefined;
      return {
        src: entry.src,
        page: entry.page,
        texId: entry.texId,
        width: entry.width,
        height: entry.height,
        byteLength: entry.width * entry.height * 4,
        // M1054: applied transform state actually uploaded (pixel data
        // only; native sources are always false/false under the pin) plus
        // the resolved request hints.
        premultiplyAlpha: entry.appliedPremultiply === true,
        flipY: entry.appliedFlipY === true,
        requestedPremultiplyAlpha: entry.premultiplyHint === null || entry.premultiplyHint === undefined
          ? premultiplyDefault
          : entry.premultiplyHint,
        requestedFlipY: entry.flipYHint === null || entry.flipYHint === undefined
          ? flipYDefault
          : entry.flipYHint,
        generation: entry.generation,
      };
    },

    getTextureHandle(srcOrPage) {
      let entry = null;
      if (typeof srcOrPage === 'number') {
        entry = entryByPage(srcOrPage);
      } else if (srcOrPage !== undefined && srcOrPage !== null) {
        entry = entries.get(srcKey(srcOrPage)) || null;
      }
      if (!entry) return null;
      // Guard the read as well as the call (M829): a throwing
      // getTextureHandle getter must degrade to the documented null.
      const getHandleFn = safeManagerRead(textureManager, 'getTextureHandle');
      if (typeof getHandleFn !== 'function') return null;
      try {
        return getHandleFn.call(textureManager, entry.texId);
      } catch (_handleError) {
        return null;
      }
    },

    getError(src) {
      const key = srcKey(src);
      return errors.get(key);
    },

    has(src) {
      const key = srcKey(src);
      return entries.has(key);
    },

    getStats() {
      let bytes = 0;
      for (const entry of entries.values()) {
        bytes += entry.width * entry.height * 4;
      }
      const errorCodeCounts = new Map();
      for (const err of errors.values()) {
        const code = safeErrorCode(err);
        errorCodeCounts.set(code, (errorCodeCounts.get(code) || 0) + 1);
      }
      const errorCodes = {};
      for (const [code, count] of errorCodeCounts) {
        Object.defineProperty(errorCodes, code, {
          value: count,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return {
        entries: entries.size,
        pages: Array.from(entries.values()).map((entry) => entry.page).sort((a, b) => a - b),
        startPage,
        maxEntries,
        maxTextureBytes: maxTextureBytes === undefined ? null : maxTextureBytes,
        errors: errors.size,
        errorCodes,
        bytes,
        uploads: uploadCount,
        uploadBytes: uploadBytesTotal,
        releases: releaseCount,
        dedupeHits: dedupeHitCount,
        disposed,
      };
    },
  };

  if (options.doc !== undefined && options.doc !== null) {
    doc = options.doc;
    subscribeToDoc();
  }

  return api;
}

export const IMAGE_PAGE_BASE = DEFAULT_IMAGE_PAGE_BASE;

export default createImageResourceUploader;
