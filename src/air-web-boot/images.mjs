/**
 * Document image loader, SVG decode adapter and resource-map helpers for air-web-boot.
 *
 * `createDocumentImageLoader({ env, platform, getBaseUrl, baseUrl, fetchBytes, fetchTimeoutMs, decodeTimeoutMs, imageElementTimeoutUnused })` returns the
 * loader attached through `doc.setImageLoader(loader)` (M559 vnode contract):
 *   - `load(src, img)` resolves relative `src` values against the live document base URL,
 *     reads `data:` URLs inline (pure JS base64 / percent decoding, no host globals), otherwise
 *     fetches the resolved URL as bytes through the injected `env.fetch` (when present,
 *     otherwise `fetchBytes`) and decodes once through `platform.decodeImage` when provided,
 *     else `env.decodeImage`, else `env.createImageBitmap`. A malformed `data:` URL fails
 *     closed before fetch. When no fetch source exists the resolved URL itself is handed to
 *     the single selected decoder.
 *   - Results normalize to `{ image, width, height }` (positive finite raster dimensions) and
 *     reject with typed `AirWebBootError` (`code`, `details.url`, `cause`) on fetch/decode
 *     failure. No secondary decoder leg, no `<img>` retry and no URL fallback run after a
 *     failure (ADR-037). `getStats()`
 *     exposes call counters plus the in-flight `pending` count used by boot frame gating and
 *     the most recent failure (`lastError` string and `lastFailure { src, url, message }`,
 *     each bounded so long data URLs cannot bloat diagnostics); `getPendingEntries()` lists
 *     each in-flight load (`{ id, src, url, startedAt }`) for per-source age diagnostics
 *     (M701 R4), where `startedAt` is read from the injected `now` clock (defaults to 0 when absent).
 *     The loader object also carries `createImageElement(options)` (M1290), a shortcut for
 *     `createDocumentImageElement` bound to this loader.
 *
 * `createDocumentImageElement({ loader, loadImage, decodeImage, src, ...loaderOptions })` returns the
 * virtual HTMLImageElement surface consumed by Three.js texture uploads (`setTexture2D` skips
 * when `image === null || image.complete === false`): `complete` is false only while a request
 * is pending and true once loaded, after a failure (broken image keeps `complete === true` with
 * `naturalWidth`/`naturalHeight` 0) or for an empty `src`; reassigning `src` resets to pending
 * and generation-guards settlement so stale responses from superseded sources never clobber the
 * newer state or fire an extra event; exactly one `load`/`error` fires per request, always
 * deferred to a microtask so cached/instant data URLs still let `img.src = url; img.onload = fn`
 * catch it; re-setting an identical `src` while pending/loaded is a no-op (after a failure it
 * retries) and an empty `src` clears the image without events. An explicit loader option wins;
 * otherwise a `createDocumentImageLoader` is built from the remaining options.
 *
 * `createSvgImageDecoder({ env, platform, decodeTimeoutMs, imageElementTimeoutUnused })` returns the `decodeImage(dataUrl, request)`
 * adapter consumed by air-svg's raster cache (M564): data URL bytes are produced by the shared
 * data URL decoder and rasterized through `env.createImageBitmap` (Blob when `env.Blob` exists),
 * then `platform.decodeImage`, then `env.decodeImage`, normalizing to `{ image, width, height }`.
 * When every injected decoder fails and the env exposes a real `Image` constructor
 * (`env.Image`, falling back to `env.window.Image` / `env.realDocument.defaultView.Image`),
 * the adapter retries through an off-DOM `<img>` load of the original data URL and rasterizes
 * the decoded element with `createImageBitmap` when available (M711: headless Chrome rejects
 * every Blob-sourced bitmap — SVG and PNG alike — with `InvalidStateError: The source image
 * could not be decoded.`, while the same markup decodes through `<img>`; without the retry
 * every inline SVG on such a host fails closed as DECODE_FAILED). Non-data URL strings load
 * through the same element leg and non-string byte input is re-encoded to a data URL for it
 * (M780). An optional `options.imageElementTimeoutUnused` bounds the element wait: a load that
 * never settles fails with `image element load timed out` instead of holding the boot
 * media gate open until its fail-open budget expires. `getStats()` additionally carries the
 * bounded most-recent failure (`lastError` / `lastFailure { message }`) so decode causes are
 * distinguishable in diagnostics (M760 sections 6.3/7) without copying source markup.
 *
 * `createSvgResolverBridge({ getResolver, getResolveOptions })` returns the lazy
 * `resolveStyle` object passed to air-svg's registry: SVG nodes resolve directly through the
 * shared single-tree StyleResolver (cascade fill / stroke / color / opacity and reset reads
 * included), returning null before the assembly exists. Its `_cache` is a `Map` (required by
 * air-svg's resolver-entry reader) that reads entries on demand without a second retention
 * map. Its `_rules` exposes only reset-relevant resolver rules: rules that declare a
 * reset-capable property with a reset keyword (`inherit` / `initial` / `unset` / `var()`), or
 * reset-capable declarations when such a keyword or an `!important` reset-capable declaration
 * exists (inline reset declarations are read directly from the node by air-svg, so typical
 * stylesheets with no reset keywords yield an empty list and skip the per-node selector scan).
 *
 * Resource-map helpers: `seedBootResourceMap` snapshots a user `options.resourceMap`
 * (Map / array-like / plain object) into a fresh live Map; `resourceTargetGet/Has/SetIfAbsent/Delete/Size`
 * read and write either a Map or a plain object target (the assembly creates a merged plain
 * object when images descriptors exist and the caller resourceMap was not a Map).
 * All four key operations fail closed (return undefined/false rather than throwing)
 * on non-extensible objects, non-configurable keys or throwing proxies (M680 G1).
 *
 * Pure JS, browser-safe: no Node imports, no code generation; the only host
 * access is the ES2018-safe host-global lookup for optional timer bounds.
 */

import { resolveUrl } from '../air-webhost/url.mjs';
import { createImageElementLike } from '../air-assembly/image-resources.mjs';
import { AirWebBootError } from './errors.mjs';

function makeImageError(code, message, url, cause) {
  const details = {};
  if (url !== undefined && url !== null) details.url = url;
  if (cause !== undefined) details.cause = cause;
  return new AirWebBootError(code, message, details);
}

// ES2018-safe host global lookup: WeChat exposes GameGlobal and lacks the
// ES2019+ global-object builtin; browser hosts expose window/self and Node
// exposes global. Never reference the ES2019+ builtin here.
function resolveHostGlobal() {
  if (typeof GameGlobal !== 'undefined' && GameGlobal) return GameGlobal;
  if (typeof window !== 'undefined' && window) return window;
  if (typeof self !== 'undefined' && self) return self;
  if (typeof global !== 'undefined' && global) return global;
  return null;
}

const HOST_GLOBAL = resolveHostGlobal();

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function errorText(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

// Diagnostics-only truncation (M780): failure messages may embed full data URLs; keep the
// recorded `lastError` / `lastFailure` bounded without trimming the rejection Error itself.
const DIAGNOSTIC_TEXT_LIMIT = 240;

function boundedErrorText(err) {
  const text = errorText(err);
  return text.length > DIAGNOSTIC_TEXT_LIMIT ? `${text.slice(0, DIAGNOSTIC_TEXT_LIMIT)}…` : text;
}

function positiveTimeoutMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// M891: image legs with no liveness bound. A decoder/fetch promise that never
// settles (headless-Chrome first `createImageBitmap`/fetch stall, hibernated
// GPU process, wedged network) previously held boot's media gate `pending`
// forever: the gate's 5000ms budget only fails frames open, it never settles
// the load, so the runner's frame wait timed out with `decoded 0`. Each leg is
// now raced against a budget: `options.fetchTimeoutMs` / `options.decodeTimeoutMs`
// (positive finite ms). Behaviour by value: `undefined` (the boot/runner
// default) uses `IMAGE_LEG_TIMEOUT_DEFAULT_MS` (15s — cold first fetch in
// headless Chrome has been observed at ~10s, so the default must clear cold
// warm-up while still bounding a wedged leg); `null` disables the bound
// (historical unbounded behaviour for embedders that set their own budgets).
// On expiry the leg fails closed with a typed timeout error; there is no next leg.
export const IMAGE_LEG_TIMEOUT_DEFAULT_MS = 15000;

function legTimeoutMs(value, fallbackMs) {
  if (value === undefined) return fallbackMs;
  if (value === null) return null;
  return positiveTimeoutMs(value);
}
function raceLegTimeout(promise, timeoutMs, label, code, url) {
  if (timeoutMs === null) return promise;
  if (!HOST_GLOBAL || typeof HOST_GLOBAL.setTimeout !== 'function') {
    throw makeImageError(code, `${label} timer unavailable`, url);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        HOST_GLOBAL.clearTimeout(timer);
        timer = null;
      }
      fn(value);
    };
    timer = HOST_GLOBAL.setTimeout(
      () => {
        const timeoutCause = new Error(`${label} timed out after ${timeoutMs}ms`);
        timeoutCause.code = 'IMAGE_TIMEOUT';
        settle(reject, makeImageError(code, `${label} timed out after ${timeoutMs}ms`, url, timeoutCause));
      },
      timeoutMs,
    );
    Promise.resolve(promise).then(
      (value) => settle(resolve, value),
      (err) => settle(reject, err),
    );
  });
}

function positiveDimension() {
  for (let i = 0; i < arguments.length; i += 1) {
    const n = Number(arguments[i]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * Resolve a document image `src` against `baseUrl`. Absolute URLs (any scheme, including
 * `data:` and `blob:`) pass through trimmed; relative sources resolve against an absolute base
 * when available, otherwise stay trimmed. Empty input yields ''.
 */
export function resolveDocumentImageUrl(src, baseUrl) {
  if (typeof src !== 'string') return '';
  const trimmed = src.trim();
  if (trimmed === '') return '';
  if (SCHEME_RE.test(trimmed)) return trimmed;
  if (typeof baseUrl === 'string' && baseUrl.trim() !== '') {
    const resolved = resolveUrl(trimmed, baseUrl.trim());
    if (typeof resolved !== 'string' || resolved.length === 0) {
      throw makeImageError('AIR_WEB_BOOT_IMAGE_URL_INVALID', `cannot resolve image src ${trimmed} against ${baseUrl}`, trimmed);
    }
    return resolved;
  }
  return trimmed;
}

function hexNibble(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function pushUtf8(bytes, codePoint) {
  if (codePoint <= 0x7f) {
    bytes.push(codePoint);
  } else if (codePoint <= 0x7ff) {
    bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
  } else if (codePoint <= 0xffff) {
    bytes.push(0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3f), 0x80 | (codePoint & 0x3f));
  } else {
    bytes.push(
      0xf0 | (codePoint >> 18),
      0x80 | ((codePoint >> 12) & 0x3f),
      0x80 | ((codePoint >> 6) & 0x3f),
      0x80 | (codePoint & 0x3f),
    );
  }
}

function base64Value(code) {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43) return 62;
  if (code === 47) return 63;
  return -1;
}

function decodeBase64Bytes(text) {
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 61) break;
    if (code === 32 || code === 9 || code === 10 || code === 13) continue;
    const value = base64Value(code);
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
      buffer = bits > 0 ? buffer & ((1 << bits) - 1) : 0;
    }
  }
  return Uint8Array.from(out);
}

function decodePercentBytes(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 37 && i + 2 < text.length) {
      const hi = hexNibble(text.charCodeAt(i + 1));
      const lo = hexNibble(text.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        out.push((hi << 4) | lo);
        i += 2;
        continue;
      }
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        pushUtf8(out, 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00));
        i += 1;
        continue;
      }
    }
    pushUtf8(out, code);
  }
  return Uint8Array.from(out);
}

/**
 * Parse a `data:` URL into `{ mime, bytes, base64 }`. Returns null for non-data or malformed
 * input (bad base64 characters or missing comma). Pure JS; no host decoding globals.
 * Callers that must distinguish "not a data URL" from "malformed data URL" use the
 * fail-closed guard below (M780 gap 4) instead of treating a null result as a fetchable URL.
 */
export function decodeDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const trimmed = dataUrl.trim();
  if (trimmed.length < 6 || trimmed.slice(0, 5).toLowerCase() !== 'data:') return null;
  const comma = trimmed.indexOf(',');
  if (comma < 0) return null;
  const meta = trimmed.slice(5, comma);
  const payload = trimmed.slice(comma + 1);
  const parts = meta.split(';');
  const mimeRaw = (parts[0] || '').trim();
  const mime = mimeRaw || 'text/plain';
  let base64 = false;
  for (let i = 1; i < parts.length; i += 1) {
    if (parts[i].trim().toLowerCase() === 'base64') base64 = true;
  }
  const bytes = base64 ? decodeBase64Bytes(payload) : decodePercentBytes(payload);
  if (bytes === null) return null;
  return { mime, bytes, base64 };
}

// True when a trimmed source is syntactically a `data:` URL but malformed
// (missing comma or invalid base64). Such input must fail closed: handing the
// raw `data:...` string to `fetch` as if it were a remote URL is a category
// error (M780 gap 4) that wastes a request and muddies diagnostics. Non-data
// sources (relative paths, other schemes) return false and keep fetching.
function malformedDataUrlError(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const trimmed = dataUrl.trim();
  if (trimmed.length < 6 || trimmed.slice(0, 5).toLowerCase() !== 'data:') return null;
  const comma = trimmed.indexOf(',');
  if (comma < 0) return new Error('malformed data URL (missing comma)');
  const meta = trimmed.slice(5, comma);
  const payload = trimmed.slice(comma + 1);
  const parts = meta.split(';');
  let base64 = false;
  for (let i = 1; i < parts.length; i += 1) {
    if (parts[i].trim().toLowerCase() === 'base64') base64 = true;
  }
  if (base64 && decodeBase64Bytes(payload) === null) {
    return new Error('malformed data URL (invalid base64 payload)');
  }
  return null;
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function blobInputFor(env, bytes, mime) {
  if (env && typeof env.Blob === 'function') {
    return new env.Blob([bytes], { type: mime || 'application/octet-stream' });
  }
  return bytes;
}

function normalizeDecodedImage(decoded, request) {
  if (!isObjectLike(decoded)) return null;
  const reqW = request ? positiveDimension(request.width) : null;
  const reqH = request ? positiveDimension(request.height) : null;
  let width = positiveDimension(decoded.width, decoded.naturalWidth, decoded.w);
  let height = positiveDimension(decoded.height, decoded.naturalHeight, decoded.h);
  if (width === null) width = reqW;
  if (height === null) height = reqH;
  if (width === null || height === null) return null;
  const image = decoded.image !== undefined && decoded.image !== null
    ? decoded.image
    : (decoded.source !== undefined && decoded.source !== null ? decoded.source : decoded);
  if (image === null || image === undefined) return null;
  return { image, width: Math.trunc(width), height: Math.trunc(height) };
}

async function readResponseBytes(res, url) {
  if (res === null || res === undefined) throw new Error(`image fetch returned no response for ${url}`);
  const direct = bytesOf(res);
  if (direct) return direct;
  if (!isObjectLike(res)) throw new Error(`image fetch returned an unsupported payload for ${url}`);
  const status = typeof res.status === 'number' ? res.status : null;
  if (res.ok === false || (status !== null && status >= 400)) {
    throw new Error(`image fetch failed${status === null ? '' : ` (${status})`} for ${url}`);
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = await res.arrayBuffer();
    const bytes = bytesOf(buf);
    if (bytes) return bytes;
    throw new Error(`image fetch returned invalid bytes for ${url}`);
  }
  if (typeof res.blob === 'function') {
    const blob = await res.blob();
    if (blob && typeof blob.arrayBuffer === 'function') {
      const bytes = bytesOf(await blob.arrayBuffer());
      if (bytes) return bytes;
    }
    throw new Error(`image fetch returned an unreadable blob for ${url}`);
  }
  throw new Error(`image fetch response has no arrayBuffer() for ${url}`);
}

/**
 * Create the vnode document image loader. See the module header for the contract.
 */
export function createDocumentImageLoader(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const env = isObjectLike(opts.env) ? opts.env : null;
  const platform = isObjectLike(opts.platform) ? opts.platform : null;
  const getBaseUrl = typeof opts.getBaseUrl === 'function' ? opts.getBaseUrl : null;
  const fixedBaseUrl = typeof opts.baseUrl === 'string' ? opts.baseUrl : '';
  const fetchBytesFn = typeof opts.fetchBytes === 'function' ? opts.fetchBytes : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : null;
  const stats = {
    loadCalls: 0,
    decoded: 0,
    failed: 0,
    fetchCalls: 0,
    fetchTimeouts: 0,
    decodeCalls: 0,
    dataUrlCalls: 0,
    imageElement: 0,
    lastError: null,
    lastFailure: null,
  };
  const fetchTimeoutMs = legTimeoutMs(opts.fetchTimeoutMs, IMAGE_LEG_TIMEOUT_DEFAULT_MS);
  const decodeTimeoutMs = legTimeoutMs(opts.decodeTimeoutMs, IMAGE_LEG_TIMEOUT_DEFAULT_MS);
  let pending = 0;
  let pendingSeq = 0;
  const pendingEntries = new Map();
  let disposed = false;

  function pendingNowMs() {
    if (!nowFn) return 0;
    const value = nowFn();
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  function currentBaseUrl() {
    if (getBaseUrl) {
      const value = getBaseUrl();
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return fixedBaseUrl;
  }

  const canonicalDecoder = platform && typeof platform.decodeImage === 'function'
    ? (input) => platform.decodeImage(input)
    : (env && typeof env.decodeImage === 'function'
      ? (input) => env.decodeImage(input)
      : (env && typeof env.createImageBitmap === 'function'
        ? (input, meta) => env.createImageBitmap(bytesOf(input) ? blobInputFor(env, bytesOf(input), meta && meta.mime) : input)
        : null));

  async function decodeAsync(input, meta) {
    stats.decodeCalls += 1;
    const url = meta && meta.url ? meta.url : (meta && meta.src ? meta.src : '');
    if (!canonicalDecoder) {
      throw makeImageError('AIR_WEB_BOOT_IMAGE_DECODE_FAILED', `no image decoder available for ${url}`, url);
    }
    let decoded;
    try {
      decoded = await raceLegTimeout(canonicalDecoder(input, meta), decodeTimeoutMs, 'document image decode', 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED', url);
    } catch (err) {
      if (err instanceof AirWebBootError) throw err;
      throw makeImageError('AIR_WEB_BOOT_IMAGE_DECODE_FAILED', `document image decode failed for ${url}`, url, err);
    }
    const normalized = normalizeDecodedImage(decoded, meta);
    if (normalized) return normalized;
    const invalidCause = new Error('decoder returned an invalid image result');
    throw makeImageError('AIR_WEB_BOOT_IMAGE_DECODE_FAILED', `document image decode failed for ${url}: invalid image result`, url, invalidCause);
  }

  function load(src, img) {
    stats.loadCalls += 1;
    pending += 1;
    const rawSrc = typeof src === 'string' ? src : String(src === undefined || src === null ? '' : src);
    const trimmed = rawSrc.trim();
    const resolvedUrl = resolveDocumentImageUrl(trimmed, currentBaseUrl());
    const entryId = pendingSeq;
    pendingSeq += 1;
    pendingEntries.set(entryId, { id: entryId, src: rawSrc, url: resolvedUrl, startedAt: pendingNowMs() });

    const work = (async () => {
      if (disposed) throw new Error('document image loader is disposed');
      if (trimmed === '') throw new Error('document image loader requires a non-empty src');
      const data = decodeDataUrl(trimmed);
      if (data) {
        stats.dataUrlCalls += 1;
        return decodeAsync(data.bytes, { src: rawSrc, url: resolvedUrl, mime: data.mime, kind: 'data-url' });
      }
      // M780 gap (4): a malformed data: URL (invalid base64 / missing comma)
      // fails closed - never fetch the raw data: string as a remote URL.
      const malformed = malformedDataUrlError(trimmed);
      if (malformed) throw malformed;
      const fetchFn = env && typeof env.fetch === 'function'
        ? (url) => env.fetch(url)
        : fetchBytesFn;
      if (fetchFn) {
        stats.fetchCalls += 1;
        const res = await raceLegTimeout(fetchFn(resolvedUrl), fetchTimeoutMs, 'document image fetch', 'AIR_WEB_BOOT_IMAGE_FETCH_FAILED', resolvedUrl).catch((err) => {
          if (err && err.code === 'AIR_WEB_BOOT_IMAGE_FETCH_FAILED' && err.cause && err.cause.code === 'IMAGE_TIMEOUT') stats.fetchTimeouts += 1;
          throw err instanceof AirWebBootError ? err : makeImageError('AIR_WEB_BOOT_IMAGE_FETCH_FAILED', `image fetch failed for ${resolvedUrl}`, resolvedUrl, err);
        });
        const bytes = await raceLegTimeout(
          readResponseBytes(res, resolvedUrl),
          fetchTimeoutMs,
          'document image fetch',
          'AIR_WEB_BOOT_IMAGE_FETCH_FAILED',
          resolvedUrl,
        ).catch((err) => {
          if (err && err.code === 'AIR_WEB_BOOT_IMAGE_FETCH_FAILED' && err.cause && err.cause.code === 'IMAGE_TIMEOUT') stats.fetchTimeouts += 1;
          throw err instanceof AirWebBootError ? err : makeImageError('AIR_WEB_BOOT_IMAGE_FETCH_FAILED', `image fetch failed for ${resolvedUrl}`, resolvedUrl, err);
        });
        if (!bytes || bytes.byteLength === 0) {
          throw makeImageError('AIR_WEB_BOOT_IMAGE_FETCH_FAILED', `image fetch returned empty bytes for ${resolvedUrl}`, resolvedUrl);
        }
        return decodeAsync(bytes, { src: rawSrc, url: resolvedUrl, kind: 'fetched' });
      }
      return decodeAsync(resolvedUrl, { src: rawSrc, url: resolvedUrl, kind: 'url' });
    })();

    return work.then(
      (decoded) => {
        pending -= 1;
        pendingEntries.delete(entryId);
        stats.decoded += 1;
        return decoded;
      },
      (err) => {
        pending -= 1;
        pendingEntries.delete(entryId);
        stats.failed += 1;
        const message = boundedErrorText(err);
        stats.lastError = message;
        stats.lastFailure = { src: rawSrc, url: resolvedUrl, message };
        throw err;
      },
    );
  }

  const docLoader = {
    load,
    getPending: () => pending,
    getPendingEntries: () => {
      const out = [];
      for (const entry of pendingEntries.values()) out.push({ ...entry });
      return out;
    },
    getStats: () => ({
      ...stats,
      lastFailure: stats.lastFailure ? { ...stats.lastFailure } : null,
      pending,
    }),
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      return { disposed: true, alreadyDisposed: false };
    },
    createImageElement(elementOptions) {
      const base = isObjectLike(elementOptions) ? { ...elementOptions } : {};
      if (elementLoaderOf(base) === null) base.loader = docLoader;
      return createDocumentImageElement(base);
    },
  };
  return docLoader;
}

// Explicit element loader shapes: function or `{ load | loadImage | decodeImage }`.
function elementLoaderOf(options) {
  if (!isObjectLike(options)) return null;
  const keys = ['loader', 'loadImage', 'decodeImage'];
  for (let i = 0; i < keys.length; i += 1) {
    const candidate = options[keys[i]];
    if (typeof candidate === 'function') return candidate;
    if (!isObjectLike(candidate)) continue;
    if (typeof candidate.load === 'function') return (src, el) => candidate.load(src, el);
    if (typeof candidate.loadImage === 'function') return (src, el) => candidate.loadImage(src, el);
    if (typeof candidate.decodeImage === 'function') return (src, el) => candidate.decodeImage(src, el);
  }
  return null;
}

/**
 * M1290: virtual HTMLImageElement surface backed by the document image loader. See the
 * module header for the complete / naturalWidth / src reassignment contract. An explicit
 * loader option (`loader` / `loadImage` / `decodeImage`, function or object) wins over the
 * default `createDocumentImageLoader(options)` built from the remaining options (env,
 * platform, baseUrl, timeouts, ...).
 */
export function createDocumentImageElement(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const loader = elementLoaderOf(opts) || createDocumentImageLoader(opts);
  const elementOptions = { ...opts };
  elementOptions.loader = loader;
  return createImageElementLike(elementOptions);
}

function positiveRequestDimension(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Create the air-svg raster cache decodeImage adapter. See the module header.
 */
export function createSvgImageDecoder(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const env = isObjectLike(opts.env) ? opts.env : null;
  const platform = isObjectLike(opts.platform) ? opts.platform : null;
  const stats = { calls: 0, createImageBitmap: 0, platform: 0, env: 0, imageElement: 0, failed: 0, lastError: null, lastFailure: null };
  const decodeTimeoutMs = legTimeoutMs(opts.decodeTimeoutMs, IMAGE_LEG_TIMEOUT_DEFAULT_MS);
  const canonicalKind = platform && typeof platform.decodeImage === 'function'
    ? 'platform'
    : (env && typeof env.createImageBitmap === 'function'
      ? 'createImageBitmap'
      : (env && typeof env.decodeImage === 'function' ? 'env' : null));

  async function decodeSvgImage(dataUrl, request) {
    stats.calls += 1;
    if (typeof dataUrl === 'string') {
      const malformed = malformedDataUrlError(dataUrl);
      if (malformed) {
        stats.failed += 1;
        const failure = makeImageError('AIR_WEB_BOOT_IMAGE_DECODE_FAILED', `svg image decode failed: ${malformed.message}`, dataUrl, malformed);
        const message = boundedErrorText(failure);
        stats.lastError = message;
        stats.lastFailure = { message };
        throw failure;
      }
    }
    const data = typeof dataUrl === 'string' ? decodeDataUrl(dataUrl) : null;
    const meta = isObjectLike(request) ? request : {};
    const inputBytes = data ? data.bytes : bytesOf(dataUrl);
    const mime = data ? data.mime : (typeof meta.mime === 'string' && meta.mime ? meta.mime : 'image/svg+xml');
    const label = typeof dataUrl === 'string' && !data ? dataUrl : (mime || 'svg');
    if (canonicalKind) {
      let decoded;
      try {
        const promise = canonicalKind === 'platform'
          ? platform.decodeImage(inputBytes !== null ? inputBytes : dataUrl)
          : canonicalKind === 'createImageBitmap'
            ? env.createImageBitmap(inputBytes ? blobInputFor(env, inputBytes, mime) : dataUrl)
            : env.decodeImage(inputBytes !== null ? inputBytes : dataUrl);
        decoded = await raceLegTimeout(promise, decodeTimeoutMs, 'svg image decode', 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED', label);
      } catch (err) {
        stats.failed += 1;
        const failure = err instanceof AirWebBootError
          ? err
          : makeImageError('AIR_WEB_BOOT_IMAGE_DECODE_FAILED', `svg image decode failed: ${boundedErrorText(err)}`, label, err);
        const message = boundedErrorText(failure);
        stats.lastError = message;
        stats.lastFailure = { message };
        throw failure;
      }
      const normalized = normalizeDecodedImage(decoded, meta);
      if (normalized) {
        stats[canonicalKind] += 1;
        return normalized;
      }
    }
    stats.failed += 1;
    const cause = new Error(canonicalKind ? `${canonicalKind} returned an invalid image` : 'no decoder available');
    const failure = makeImageError('AIR_WEB_BOOT_IMAGE_DECODE_FAILED', `svg image decode failed: ${cause.message}`, label, cause);
    const message = boundedErrorText(failure);
    stats.lastError = message;
    stats.lastFailure = { message };
    throw failure;
  }

  decodeSvgImage.getStats = () => ({
    ...stats,
    lastFailure: stats.lastFailure ? { ...stats.lastFailure } : null,
  });
  return decodeSvgImage;
}

const BRIDGE_RESET_PROPS = new Set([
  'fill', 'stroke', 'opacity', 'fill-opacity', 'stroke-opacity', 'stroke-width',
]);

function normalizeBridgeProp(prop) {
  let p = String(prop ?? '').trim();
  if (!p) return '';
  if (p.startsWith('--')) return p;
  p = p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).toLowerCase();
  if (/^-(?:webkit|moz|ms)-/.test(p)) p = p.replace(/^-(?:webkit|moz|ms)-/, '');
  return p;
}

function isBridgeResetValue(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === 'inherit' || raw === 'initial' || raw === 'unset' || raw.startsWith('var(');
}

/**
 * Create the lazy `resolveStyle` bridge for air-svg's registry so inline SVG styles come from
 * the single-tree StyleResolver.
 *
 * The registry scans the live document and the resolver resolves the same nodes (one shared
 * VirtualDocument), so lookups go straight to `resolver.resolveNode(node)`. The returned object
 * matches air-svg's resolver-object shape:
 *   - `resolveNode(node)` resolves the node itself and returns its StyleRecord;
 *   - `_cache` is a Map (required by air-svg's resolver-entry reader) whose `get(node)`
 *     reads the resolver cache entry on demand without storing nodes in a second map
 *     (`effective` declarations drive cascade fill / stroke / color / opacity and reset reads);
 *   - `_rules` exposes only reset-relevant resolver rules (reset-capable declarations with
 *     `inherit` / `initial` / `unset` / `var()`, or all reset-capable rules when such a keyword
 *     or an `!important` reset-capable declaration exists) so normal stylesheets skip the
 *     per-node selector scan in air-svg reset reads.
 * Before the assembly exists (or when a stub assembly has no style resolver) every lookup
 * returns null, so the registry falls back to inline style / presentation attributes only and
 * `refresh()` recomputes signatures (version bump) once the resolver appears.
 */
export function createSvgResolverBridge(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const getResolver = typeof opts.getResolver === 'function' ? opts.getResolver : () => null;
  const getResolveOptions = typeof opts.getResolveOptions === 'function' ? opts.getResolveOptions : () => undefined;

  function currentResolver() {
    const resolver = getResolver();
    if (!resolver || (typeof resolver !== 'object' && typeof resolver !== 'function')) return null;
    return typeof resolver.resolveNode === 'function' ? resolver : null;
  }

  function resolveOptions() {
    const value = getResolveOptions();
    return isObjectLike(value) ? value : undefined;
  }

  function cachedEntry(resolver, node) {
    const cache = resolver ? resolver._cache : null;
    if (!cache || typeof cache.get !== 'function') return undefined;
    const entry = cache.get(node);
    return entry === null || entry === undefined ? undefined : entry;
  }

  function resolveRecord(node, resolver, options) {
    const record = resolver.resolveNode(node, options);
    return record === null || record === undefined ? null : record;
  }

  function resolveEntry(node) {
    const resolver = currentResolver();
    if (!resolver || !node || typeof node !== 'object') return undefined;
    const record = resolveRecord(node, resolver, resolveOptions());
    if (!record) return undefined;
    return cachedEntry(resolver, node);
  }

  // Map-compatible view without strong retention: air-svg's readResolverEntry checks
  // `instanceof Map` and calls `.get(node)`, so entries are resolved on demand and never
  // stored in the backing Map (detached live nodes cannot accumulate here).
  class LiveResolverEntryCache extends Map {
    get(liveNode) {
      return resolveEntry(liveNode);
    }

    has(liveNode) {
      return this.get(liveNode) !== undefined;
    }
  }

  const entryCache = new LiveResolverEntryCache();
  // Cache safety: keyed by the resolver's `_rules` array identity. Safe because
  // StyleResolver.setRules replaces `_rules` with a fresh array (nothing mutates it in place),
  // and the length check guards a same-identity append. A mutated-in-place array with unchanged
  // length would serve stale filtered rules until the resolver replaces the array.
  const filteredRulesCache = new WeakMap();

  function relevantRules(resolver) {
    const rules = resolver._rules;
    if (!Array.isArray(rules) || rules.length === 0) return [];
    const cached = filteredRulesCache.get(rules);
    if (cached && cached.length === rules.length) return cached.rules;
    const kept = [];
    let sawReset = false;
    let sawImportant = false;
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      if (!rule || typeof rule !== 'object' || !Array.isArray(rule.declarations)) continue;
      let relevant = false;
      for (let j = 0; j < rule.declarations.length; j += 1) {
        const decl = rule.declarations[j];
        if (!decl || typeof decl.prop !== 'string') continue;
        const prop = normalizeBridgeProp(decl.prop);
        if (!BRIDGE_RESET_PROPS.has(prop)) continue;
        relevant = true;
        if (isBridgeResetValue(decl.value)) sawReset = true;
        if (decl.important === true) sawImportant = true;
      }
      if (relevant) kept.push(rule);
    }
    const result = sawReset || sawImportant ? kept : [];
    filteredRulesCache.set(rules, { length: rules.length, rules: result });
    return result;
  }

  return {
    get _rules() {
      const resolver = currentResolver();
      return resolver ? relevantRules(resolver) : [];
    },
    get _cache() {
      return entryCache;
    },
    resolveNode(node) {
      const resolver = currentResolver();
      if (!resolver || !node || typeof node !== 'object') return null;
      return resolveRecord(node, resolver, resolveOptions());
    },
  };
}

/**
 * Snapshot a user `options.resourceMap` (Map / array-like / plain object) into a fresh Map.
 * The caller map is not mutated or adopted: boot owns the live map it passes to the assembly.
 */
export function seedBootResourceMap(userResourceMap) {
  const map = new Map();
  if (userResourceMap instanceof Map) {
    for (const [key, value] of userResourceMap) map.set(String(key), value);
    return map;
  }
  if (Array.isArray(userResourceMap) || ArrayBuffer.isView(userResourceMap)) {
    for (let i = 0; i < userResourceMap.length; i += 1) map.set(String(i), userResourceMap[i]);
    return map;
  }
  if (isObjectLike(userResourceMap)) {
    const keys = Object.keys(userResourceMap);
    for (let i = 0; i < keys.length; i += 1) map.set(keys[i], userResourceMap[keys[i]]);
  }
  return map;
}

function isMapTarget(target) {
  return target instanceof Map;
}

/**
 * Read the entry stored under `key` in a Map or plain-object resource target.
 * Hostile Map subclasses / Proxy traps throw typed `AIR_WEB_BOOT_RESOURCE_TARGET_FAILED` (ADR-037).
 */
export function resourceTargetGet(target, key) {
  if (target === null || target === undefined) return undefined;
  if (typeof target !== 'object' && typeof target !== 'function') return undefined;
  try {
    if (isMapTarget(target)) return target.get(key);
    if (typeof target === 'object') return target[key];
  } catch (err) {
    throw makeImageError('AIR_WEB_BOOT_RESOURCE_TARGET_FAILED', 'resource target get failed', key, err);
  }
  return undefined;
}

/** True when a Map or plain-object resource target already resolves `key`. */
export function resourceTargetHas(target, key) {
  if (target === null || target === undefined) return false;
  if (typeof target !== 'object' && typeof target !== 'function') return false;
  try {
    if (isMapTarget(target)) return target.has(key);
    if (typeof target === 'object') return Object.prototype.hasOwnProperty.call(target, key);
  } catch (err) {
    throw makeImageError('AIR_WEB_BOOT_RESOURCE_TARGET_FAILED', 'resource target has failed', key, err);
  }
  return false;
}

/**
 * Insert `value` under `key` without overwriting an existing entry. Returns true if inserted.
 * Non-extensible objects, non-configurable conflicts or throwing proxies fail closed
 * (return false) rather than throwing (M680 G1).
 */
export function resourceTargetSetIfAbsent(target, key, value) {
  if (target === null || target === undefined) return false;
  try {
    if (isMapTarget(target)) {
      if (target.has(key)) return false;
      target.set(key, value);
      return target.get(key) === value;
    }
    if (typeof target === 'object') {
      if (!Object.isExtensible(target) && !Object.prototype.hasOwnProperty.call(target, key)) return false;
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (desc && desc.configurable === false) return false;
      Object.defineProperty(target, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      return Object.prototype.hasOwnProperty.call(target, key) && target[key] === value;
    }
  } catch (err) {
    throw makeImageError('AIR_WEB_BOOT_RESOURCE_TARGET_FAILED', 'resource target set failed', key, err);
  }
  return false;
}

/** Delete a key previously inserted into a Map or plain-object target (fail closed to false). */
export function resourceTargetDelete(target, key) {
  if (target === null || target === undefined) return false;
  try {
    if (isMapTarget(target)) return target.delete(key);
    if (typeof target === 'object' && Object.prototype.hasOwnProperty.call(target, key)) {
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (desc && desc.configurable === false) return false;
      delete target[key];
      return !Object.prototype.hasOwnProperty.call(target, key);
    }
  } catch (err) {
    throw makeImageError('AIR_WEB_BOOT_RESOURCE_TARGET_FAILED', 'resource target delete failed', key, err);
  }
  return false;
}

/** Number of entries currently visible in a Map or plain-object resource target. */
export function resourceTargetSize(target) {
  if (target === null || target === undefined) return 0;
  if (isMapTarget(target)) return target.size;
  if (typeof target === 'object') return Object.keys(target).length;
  return 0;
}

/**
 * Convert a decoded document image cache entry `{ image, width, height }` into the render-plan
 * resource shape keyed by `src` (raw attribute string). `image` is the decoded host handle.
 * Third argument (M912): optional presentation hints `{ imageRendering?, sampling?, filter? }`
 * — `pixelated`/`crisp-edges` stamp the nearest-neighbour sampling hint (`sampling`/`filter`)
 * the caller threads into the image plan payload; `auto`/`smooth` keep linear. Broken entries
 * (zero/missing natural size) still return null so no resource is published — the vnode surface
 * keeps `naturalWidth`/`naturalHeight` at 0 for broken images (never-throws contract), and
 * `resolveObjectFitConcrete` in `air-assembly/image-resources.mjs` degrades to a finite
 * zero-size fallback when such a resource would be drawn.
 */
export function documentImageResource(src, entry, presentation) {
  const width = positiveDimension(entry && entry.width);
  const height = positiveDimension(entry && entry.height);
  if (!entry || width === null || height === null) return null;
  const image = entry.image !== undefined && entry.image !== null ? entry.image : entry;
  const hint = normalizeBootImageRenderingHint(
    presentation && presentation.imageRendering !== undefined ? presentation.imageRendering : (entry.imageRendering !== undefined && entry.imageRendering !== null ? entry.imageRendering : undefined),
  );
  const sampling = presentation && (presentation.sampling === 'nearest' || presentation.sampling === 'linear')
    ? presentation.sampling
    : (presentation && presentation.filter === 'nearest' ? 'nearest' : hint.sampling);
  return {
    image,
    width: Math.trunc(width),
    height: Math.trunc(height),
    naturalWidth: Math.trunc(width),
    naturalHeight: Math.trunc(height),
    src,
    resourceId: src,
    imageRendering: hint.keyword,
    sampling,
    filter: sampling,
  };
}

// M912: image-rendering normalisation for the document-image path. Mirrors
// `normalizeImageRendering` in air-assembly/image-resources.mjs (which cannot
// be imported here without a new dependency edge): `pixelated`/`crisp-edges`
// -> nearest-neighbour, everything else (auto/smooth/unknown/hostile) -> linear.
// Throws are swallowed to the auto default; never throws.
export function normalizeBootImageRenderingHint(value) {
  let raw = '';
  try {
    raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  } catch (err) {
    raw = '';
  }
  const keyword = raw === 'pixelated' || raw === 'crisp-edges' || raw === 'crisp_edges' || raw === 'smooth' || raw === 'auto'
    ? raw.replace(/_/g, '-')
    : 'auto';
  return Object.freeze({
    keyword,
    sampling: keyword === 'pixelated' || keyword === 'crisp-edges' ? 'nearest' : 'linear',
  });
}

/**
 * M912 never-throws broken-image fallback dims: positive finite natural size
 * passes through (truncated like `normalizeDecodedImage`); zero, negative,
 * NaN, Infinity or missing dims yield `{ width: 0, height: 0, broken: true }`
 * so plan rect math can clamp instead of propagating NaN.
 */
export function brokenImageFallbackSize(candidate) {
  let width = null;
  let height = null;
  if (candidate !== null && candidate !== undefined && (typeof candidate === 'object' || typeof candidate === 'function')) {
    const wRaw = candidate.width !== undefined && candidate.width !== null
      ? candidate.width
      : candidate.naturalWidth;
    const hRaw = candidate.height !== undefined && candidate.height !== null
      ? candidate.height
      : candidate.naturalHeight;
    width = positiveDimension(wRaw);
    height = positiveDimension(hRaw);
  }
  if (width === null || height === null) return Object.freeze({ width: 0, height: 0, broken: true });
  return Object.freeze({ width: Math.trunc(width), height: Math.trunc(height), broken: false });
}

/**
 * M912 finite-size clamp for plan rects: each component is funnelled through
 * `Number` + finiteness; NaN/Infinity collapse to `fallback` components
 * (default all-zero), negative extents clamp to 0. Never throws.
 */
export function finiteImageSize(candidate, fallback) {
  const component = (obj, key) => {
    if (!obj || typeof obj !== 'object') return null;
    const raw = obj[key];
    if (raw === null || raw === undefined) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  const width = component(candidate, 'width');
  const height = component(candidate, 'height');
  const fallbackW = component(fallback, 'width');
  const fallbackH = component(fallback, 'height');
  return Object.freeze({
    width: Math.max(0, width !== null ? width : (fallbackW !== null ? fallbackW : 0)),
    height: Math.max(0, height !== null ? height : (fallbackH !== null ? fallbackH : 0)),
  });
}
