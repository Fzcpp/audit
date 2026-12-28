/**
 * Document image loader, SVG decode adapter and resource-map helpers for air-web-boot.
 *
 * `createDocumentImageLoader({ env, platform, getBaseUrl, baseUrl, fetchBytes, fetchTimeoutMs, decodeTimeoutMs, imageElementTimeoutMs })` returns the
 * loader attached through `doc.setImageLoader(loader)` (M559 vnode contract):
 *   - `load(src, img)` resolves relative `src` values against the live document base URL,
 *     reads `data:` URLs inline (pure JS base64 / percent decoding, no host globals), otherwise
 *     fetches the resolved URL as bytes through the injected `env.fetch` (falling back to an
 *     injected `fetchBytes`) and decodes through `platform.decodeImage` (BrowserHost), then.
 *     A malformed `data:` URL (invalid base64 / missing comma) fails closed before the fetch
 *     leg - the raw `data:` string is never fetched as a remote URL (M780 gap 4),
 *     `env.decodeImage`, then `env.createImageBitmap`. When no fetch source exists the resolved
 *     URL itself is handed to the decoder (a host decoder may fetch it).
 *   - Results normalize to `{ image, width, height }` (positive finite raster dimensions) and
 *     reject with an Error on fetch/decode failure so the vnode surface fires `error` and the
 *     broken image settles `complete === true` with `naturalWidth` 0 (WHATWG HTML img semantics:
 *     `complete` is false only while loading or with no src). When every injected decoder leg rejects (the headless-Chrome
 *     Blob `createImageBitmap` failure M711 diagnosed for SVG), data-URL and URL-direct loads
 *     retry through an off-DOM `<img>` element (M780) before failing closed. `getStats()`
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
 * `createSvgImageDecoder({ env, platform, decodeTimeoutMs, imageElementTimeoutMs })` returns the `decodeImage(dataUrl, request)`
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
 * (M780). An optional `options.imageElementTimeoutMs` bounds the element wait: a load that
 * never settles fails with `image element load timed out` instead of holding the boot
 * media gate open until its fail-open budget expires. `getStats()` additionally carries the
 * bounded most-recent failure (`lastError` / `lastFailure { message }`) so decode causes are
 * distinguishable in diagnostics (M760 sections 6.3/7) without copying source markup.
 *
 * `createLiveSvgStyleBridge({ getResolver, mapNode, getResolveOptions })` returns the lazy
 * `resolveStyle` object passed to air-svg's registry: live SVG nodes are mapped to their
 * paired assembly nodes and resolved through the current assembly StyleResolver (cascade
 * fill / stroke / color / opacity and reset reads included), returning null before the
 * assembly exists. Its `_cache` is a `Map` (required by air-svg's resolver-entry reader) that
 * resolves entries on demand without storing live nodes, so detached SVG subtrees are never
 * retained. Its `_rules` exposes only reset-relevant resolver rules: rules that declare a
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
 * Pure JS, browser-safe: zero host globals, no Node imports, no code generation.
 */

import { resolveUrl } from '../air-webhost/url.mjs';
import { createImageElementLike } from '../air-assembly/image-resources.mjs';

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
// On expiry the leg fails closed with a `timed out` Error so the load settles
// as a counted failure (or falls through to the next leg); the abandoned
// underlying promise keeps running but its late settle is ignored (same
// contract as the SVG `<img>` timeout below and boot's M786 decode race).
// `globalThis` timers stay inside try/catch like `loadImageElement`: a host
// without timers simply gets no bound rather than a throw.
export const IMAGE_LEG_TIMEOUT_DEFAULT_MS = 15000;

function legTimeoutMs(value, fallbackMs) {
  if (value === undefined) return fallbackMs;
  if (value === null) return null;
  return positiveTimeoutMs(value);
}
function raceLegTimeout(promise, timeoutMs, label) {
  if (timeoutMs === null) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try { globalThis.clearTimeout(timer); } catch { /* ignore */ }
        timer = null;
      }
      fn(value);
    };
    try {
      timer = globalThis.setTimeout(
        () => settle(reject, new Error(`${label} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    } catch {
      timer = null;
    }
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
    try {
      const resolved = resolveUrl(trimmed, baseUrl.trim());
      if (typeof resolved === 'string' && resolved.length > 0) return resolved;
    } catch (err) {
      // Fall back to the trimmed source when resolution fails.
    }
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
    try {
      return new env.Blob([bytes], { type: mime || 'application/octet-stream' });
    } catch (err) {
      return bytes;
    }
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
  const imageElementTimeoutMs = positiveTimeoutMs(opts.imageElementTimeoutMs);
  const fetchTimeoutMs = legTimeoutMs(opts.fetchTimeoutMs, IMAGE_LEG_TIMEOUT_DEFAULT_MS);
  const decodeTimeoutMs = legTimeoutMs(opts.decodeTimeoutMs, IMAGE_LEG_TIMEOUT_DEFAULT_MS);
  let pending = 0;
  let pendingSeq = 0;
  const pendingEntries = new Map();
  let disposed = false;

  function pendingNowMs() {
    if (!nowFn) return 0;
    try {
      const value = nowFn();
      return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  function currentBaseUrl() {
    if (getBaseUrl) {
      try {
        const value = getBaseUrl();
        if (typeof value === 'string' && value.length > 0) return value;
      } catch (err) {
        // Fall through to the fixed base URL.
      }
    }
    return fixedBaseUrl;
  }

  async function decodeAsync(input, meta) {
    stats.decodeCalls += 1;
    const failures = [];
    const attempts = [];
    if (platform && typeof platform.decodeImage === 'function') {
      attempts.push(() => platform.decodeImage(input));
    }
    if (env && typeof env.decodeImage === 'function') {
      attempts.push(() => env.decodeImage(input));
    }
    if (env && typeof env.createImageBitmap === 'function') {
      const bytes = bytesOf(input);
      attempts.push(() => env.createImageBitmap(bytes ? blobInputFor(env, bytes, meta.mime) : input));
    }
    for (let i = 0; i < attempts.length; i += 1) {
      try {
        const decoded = await raceLegTimeout(attempts[i](), decodeTimeoutMs, 'document image decode');
        const normalized = normalizeDecodedImage(decoded, meta);
        if (normalized) return normalized;
        failures.push('decoder returned an invalid image result');
      } catch (err) {
        failures.push(boundedErrorText(err));
      }
    }
    // M780: hosts that reject every Blob-sourced bitmap (M711 headless Chrome)
    // must not fail closed here when the same bytes decode through an <img>
    // element. Only self-contained sources qualify: inline data URLs and
    // URL-direct loads (no fetch leg ran). M891: fetched bytes whose decoder
    // legs timed out (never settled) also qualify — the fetched bytes are
    // re-encoded to a data URL for the element leg instead of holding the
    // media gate pending forever; a fetched leg that rejected for a real
    // decode error still stops at the byte decoders (re-encoding is wasteful
    // and lossy, M780). Fetched loads carry no parsed mime, so the re-encode
    // type is sniffed from the payload magic instead of assuming octet-stream.
    // A fetched retry must load the fetched bytes, never the URL again (the
    // URL-direct leg would just re-fetch into the same wedged decoder path),
    // so it goes through imageElementSrcFor with a null URL.
    const timedOut = failures.some((f) => typeof f === 'string' && f.includes('timed out'));
    const elementSrc = meta && timedOut && meta.kind === 'fetched'
      ? imageElementSrcFor(null, bytesOf(input), meta.mime || sniffImageMime(bytesOf(input)))
      : (meta && meta.kind !== 'fetched'
        ? imageElementSrcFor(typeof meta.url === 'string' ? meta.url : null, bytesOf(input), meta.mime)
        : null);
    const ImageCtor = elementSrc ? svgImageConstructorOf(env) : null;
    if (ImageCtor) {
      try {
        const img = await loadImageElement(ImageCtor, elementSrc, imageElementTimeoutMs);
        let decoded = null;
        let decodeError = null;
        if (env && typeof env.createImageBitmap === 'function') {
          try {
            decoded = await raceLegTimeout(
              env.createImageBitmap(img),
              decodeTimeoutMs,
              'document image decode',
            );
          } catch (err) {
            decodeError = err;
          }
        } else {
          decoded = {
            image: img,
            width: safeImageDimension(img, 'naturalWidth'),
            height: safeImageDimension(img, 'naturalHeight'),
          };
        }
        let normalized = null;
        try {
          normalized = decoded ? normalizeDecodedImage(decoded, meta) : null;
        } catch (err) {
          if (decodeError === null) decodeError = err;
        }
        if (!normalized) {
          const natW = safeImageDimension(img, 'naturalWidth');
          const natH = safeImageDimension(img, 'naturalHeight');
          if (natW !== null && natH !== null) {
            normalized = { image: img, width: Math.trunc(natW), height: Math.trunc(natH) };
          }
        }
        if (normalized) {
          stats.imageElement += 1;
          return normalized;
        }
        failures.push(decodeError ? boundedErrorText(decodeError) : 'image element decoded without usable dimensions');
      } catch (err) {
        failures.push(boundedErrorText(err));
      }
    }
    const suffix = failures.length > 0 ? `: ${failures[0]}` : ' (no decoder available)';
    throw new Error(`document image decode failed${meta && meta.src ? ` for ${meta.src}` : ''}${suffix}`);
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
        let res;
        try {
          res = await raceLegTimeout(fetchFn(resolvedUrl), fetchTimeoutMs, 'document image fetch');
        } catch (err) {
          // M891: a fetch that never settled is a timeout failure, not a fetch
          // rejection — keep it attributable in stats and in the message.
          if (/timed out/.test(errorText(err))) stats.fetchTimeouts += 1;
          throw new Error(`image fetch failed for ${resolvedUrl}: ${errorText(err)}`);
        }
        let bytes;
        try {
          bytes = await raceLegTimeout(
            readResponseBytes(res, resolvedUrl),
            fetchTimeoutMs,
            'document image fetch',
          );
        } catch (err) {
          if (/timed out/.test(errorText(err))) stats.fetchTimeouts += 1;
          throw new Error(`image fetch failed for ${resolvedUrl}: ${errorText(err)}`);
        }
        if (!bytes || bytes.byteLength === 0) {
          throw new Error(`image fetch returned empty bytes for ${resolvedUrl}`);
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
      let base = {};
      try {
        base = isObjectLike(elementOptions) ? { ...elementOptions } : {};
      } catch {
        base = {};
      }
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
    let candidate;
    try { candidate = options[keys[i]]; } catch { candidate = null; }
    if (typeof candidate === 'function') return candidate;
    if (!isObjectLike(candidate)) continue;
    let fn = null;
    try { fn = candidate.load; } catch { fn = null; }
    if (typeof fn === 'function') return (src, el) => candidate.load(src, el);
    try { fn = candidate.loadImage; } catch { fn = null; }
    if (typeof fn === 'function') return (src, el) => candidate.loadImage(src, el);
    try { fn = candidate.decodeImage; } catch { fn = null; }
    if (typeof fn === 'function') return (src, el) => candidate.decodeImage(src, el);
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
  let loader = elementLoaderOf(opts);
  if (!loader) {
    try {
      loader = createDocumentImageLoader(opts);
    } catch {
      loader = null;
    }
  }
  let elementOptions = {};
  try {
    elementOptions = { ...opts };
  } catch {
    elementOptions = {};
  }
  elementOptions.loader = loader;
  return createImageElementLike(elementOptions);
}

function svgImageConstructorOf(env) {
  if (!env) return null;
  let ctor = null;
  try { ctor = env.Image; } catch { ctor = null; }
  if (typeof ctor !== 'function') {
    try {
      const win = env.window;
      ctor = win && typeof win.Image === 'function' ? win.Image : null;
    } catch { ctor = null; }
  }
  if (typeof ctor !== 'function') {
    try {
      const view = env.realDocument && env.realDocument.defaultView;
      ctor = view && typeof view.Image === 'function' ? view.Image : null;
    } catch { ctor = null; }
  }
  return typeof ctor === 'function' ? ctor : null;
}

function positiveRequestDimension(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function safeRequestDimension(request, key) {
  try {
    return positiveRequestDimension(request && request[key]);
  } catch {
    return null;
  }
}

function safeImageDimension(image, key) {
  try {
    return positiveDimension(image && image[key]);
  } catch {
    return null;
  }
}

function loadImageElement(ImageCtor, src, timeoutMs) {
  return new Promise((resolve, reject) => {
    let img;
    try {
      img = new ImageCtor();
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    let timer = null;
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try { globalThis.clearTimeout(timer); } catch { /* ignore */ }
        timer = null;
      }
      if (err) reject(err);
      else resolve(img);
    };
    try {
      img.onload = () => done(null);
      img.onerror = () => done(new Error('image element failed to load'));
    } catch (err) {
      done(err);
      return;
    }
    if (timeoutMs !== null) {
      try {
        timer = globalThis.setTimeout(() => done(new Error('image element load timed out')), timeoutMs);
      } catch {
        timer = null;
      }
    }
    try {
      img.src = src;
    } catch (err) {
      done(err);
      return;
    }
    // A cached image may already be complete before the handlers run; settle from
    // `complete` (proven by positive natural size) instead of waiting for a load
    // event that already fired.
    try {
      if (img.complete === true && positiveDimension(img.naturalWidth) !== null) {
        done(null);
      }
    } catch { /* keep waiting for the load/error handlers */ }
  });
}

// M891: payload-magic mime sniff for fetched bytes with no parsed mime (the
// fetched leg previously discarded the response content-type). PNG/JPEG/GIF/
// WebP signatures plus an SVG-markup probe; anything else stays octet-stream
// (the element leg then still tries, but a browser will refuse it — fail
// closed with the element-leg cause instead of hanging). Power-of-byte checks
// only; no host globals.
function sniffImageMime(bytes) {
  if (!bytes || bytes.byteLength < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  const head = bytes.byteLength > 512 ? bytes.subarray(0, 512) : bytes;
  let text = '';
  for (let i = 0; i < head.length; i += 1) {
    if (head[i] >= 0x80) { text = ''; break; }
    text += String.fromCharCode(head[i]);
  }
  if (text && /<\?xml|<\s*svg[\s>]/i.test(text)) return 'image/svg+xml';
  return null;
}

// Resolve the off-DOM image element for a source the byte decoders already rejected
// (M780): data URLs and URL-direct sources load as-is; raw bytes of a known mime are
// re-encoded to a data URL (SVG markup is UTF-8 text; raster payloads go base64).
function imageElementSrcFor(dataUrl, inputBytes, mime) {
  if (typeof dataUrl === 'string' && dataUrl.length > 0) {
    return SCHEME_RE.test(dataUrl) ? dataUrl : null;
  }
  if (inputBytes && inputBytes.byteLength > 0) {
    const type = typeof mime === 'string' && mime ? mime : 'application/octet-stream';
    if (type === 'image/svg+xml' || type.endsWith('+xml')) {
      // ASCII markup takes the readable charset path; bytes >= 0x80 would
      // need real UTF-8 decoding, so fall through to base64 instead.
      let ascii = true;
      for (let i = 0; i < inputBytes.length; i += 1) {
        if (inputBytes[i] >= 0x80) { ascii = false; break; }
      }
      if (ascii) {
        let markup = '';
        for (let i = 0; i < inputBytes.length; i += 1) {
          markup += String.fromCodePoint(inputBytes[i]);
        }
        return `data:${type};charset=utf-8,${encodeURIComponent(markup)}`;
      }
    }
    return `data:${type};base64,${encodeBase64Bytes(inputBytes)}`;
  }
  return null;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64Bytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[a >> 2];
    out += BASE64_ALPHABET[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? BASE64_ALPHABET[c & 63] : '=';
  }
  return out;
}

/**
 * Create the air-svg raster cache decodeImage adapter. See the module header.
 */
export function createSvgImageDecoder(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const env = isObjectLike(opts.env) ? opts.env : null;
  const platform = isObjectLike(opts.platform) ? opts.platform : null;
  const stats = { calls: 0, createImageBitmap: 0, platform: 0, env: 0, imageElement: 0, failed: 0, lastError: null, lastFailure: null };
  const imageElementTimeoutMs = positiveTimeoutMs(opts.imageElementTimeoutMs);
  const decodeTimeoutMs = legTimeoutMs(opts.decodeTimeoutMs, IMAGE_LEG_TIMEOUT_DEFAULT_MS);

  async function decodeSvgImage(dataUrl, request) {
    stats.calls += 1;
    // M780 gap (4): a malformed data: string (invalid base64 / missing comma)
    // fails closed with a clear cause instead of reaching decoders or the
    // <img> leg as if it were a loadable URL.
    if (typeof dataUrl === 'string') {
      const malformed = malformedDataUrlError(dataUrl);
      if (malformed) {
        stats.failed += 1;
        const failure = new Error(`svg image decode failed: ${malformed.message}`);
        const message = boundedErrorText(failure);
        stats.lastError = message;
        stats.lastFailure = { message };
        throw failure;
      }
    }
    const data = typeof dataUrl === 'string' ? decodeDataUrl(dataUrl) : null;
    const meta = isObjectLike(request) ? request : {};
    // M780: byte input (Uint8Array / ArrayBuffer view) carries no parsed mime;
    // keep its bytes for the decoder legs and the <img> re-encode below, and
    // honor a caller-declared `request.mime` for the re-encode type.
    const rawBytes = data ? data.bytes : bytesOf(dataUrl);
    const inputBytes = rawBytes;
    const mime = data ? data.mime : (typeof meta.mime === 'string' && meta.mime ? meta.mime : 'image/svg+xml');
    const failures = [];

    if (env && typeof env.createImageBitmap === 'function') {
      try {
        const input = inputBytes ? blobInputFor(env, inputBytes, mime) : dataUrl;
        const decoded = await raceLegTimeout(
          env.createImageBitmap(input),
          decodeTimeoutMs,
          'svg image decode',
        );
        const normalized = normalizeDecodedImage(decoded, meta);
        if (normalized) {
          stats.createImageBitmap += 1;
          return normalized;
        }
        failures.push('createImageBitmap returned an invalid image');
      } catch (err) {
        failures.push(boundedErrorText(err));
      }
    }
    if (platform && typeof platform.decodeImage === 'function') {
      try {
        const decoded = await raceLegTimeout(
          platform.decodeImage(inputBytes !== null ? inputBytes : dataUrl),
          decodeTimeoutMs,
          'svg image decode',
        );
        const normalized = normalizeDecodedImage(decoded, meta);
        if (normalized) {
          stats.platform += 1;
          return normalized;
        }
        failures.push('platform.decodeImage returned an invalid image');
      } catch (err) {
        failures.push(boundedErrorText(err));
      }
    }
    if (env && typeof env.decodeImage === 'function') {
      try {
        const decoded = await raceLegTimeout(
          env.decodeImage(inputBytes !== null ? inputBytes : dataUrl),
          decodeTimeoutMs,
          'svg image decode',
        );
        const normalized = normalizeDecodedImage(decoded, meta);
        if (normalized) {
          stats.env += 1;
          return normalized;
        }
        failures.push('env.decodeImage returned an invalid image');
      } catch (err) {
        failures.push(boundedErrorText(err));
      }
    }
    // M711: last-resort <img> element decode. Some hosts (observed: Chrome 159
    // headless on this machine) reject every Blob passed to createImageBitmap
    // with InvalidStateError ("The source image could not be decoded.") for
    // SVG and PNG alike, while the identical bytes decode through an <img>
    // element. The element is never attached to a document; on success the
    // bitmap is rasterized through createImageBitmap when available so the
    // texture pipeline still receives an ImageBitmap handle. M780: the leg
    // now also covers non-data URL strings and byte input (re-encoded to a
    // data URL), and an optional timeout bounds a load that never settles.
    const elementSrc = imageElementSrcFor(
      typeof dataUrl === 'string' ? dataUrl : null,
      inputBytes,
      mime,
    );
    const ImageCtor = elementSrc ? svgImageConstructorOf(env) : null;
    if (ImageCtor) {
      try {
        const img = await loadImageElement(ImageCtor, elementSrc, imageElementTimeoutMs);
        const reqW = safeRequestDimension(meta, 'width');
        const reqH = safeRequestDimension(meta, 'height');
        let decoded = null;
        let decodeError = null;
        if (env && typeof env.createImageBitmap === 'function') {
          try {
            decoded = await raceLegTimeout(
              env.createImageBitmap(img),
              decodeTimeoutMs,
              'svg image decode',
            );
          } catch (err) {
            decodeError = err;
          }
        }
        let normalized = null;
        try {
          normalized = decoded ? normalizeDecodedImage(decoded, meta) : null;
        } catch (err) {
          if (decodeError === null) decodeError = err;
        }
        if (!normalized) {
          const natW = safeImageDimension(img, 'naturalWidth');
          const natH = safeImageDimension(img, 'naturalHeight');
          if (natW !== null && natH !== null) {
            normalized = { image: img, width: Math.trunc(natW), height: Math.trunc(natH) };
          } else if (reqW !== null && reqH !== null) {
            normalized = { image: img, width: Math.trunc(reqW), height: Math.trunc(reqH) };
          }
        }
        if (normalized) {
          stats.imageElement += 1;
          return normalized;
        }
        failures.push(decodeError ? boundedErrorText(decodeError) : 'image element decoded without usable dimensions');
      } catch (err) {
        failures.push(boundedErrorText(err));
      }
    }
    stats.failed += 1;
    const suffix = failures.length > 0 ? `: ${failures[0]}` : ' (no decoder available)';
    const failure = new Error(`svg image decode failed${suffix}`);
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
 * the live document's computed cascade.
 *
 * The registry scans the live document, while the AIR1 assembly StyleResolver resolves the
 * paired assembly document, so the bridge translates each live node through `mapNode`
 * (doc-sync pairing) before delegating to the current assembly resolver. The returned object
 * matches air-svg's resolver-object shape:
 *   - `resolveNode(liveNode)` resolves the paired assembly node and returns its StyleRecord;
 *   - `_cache` is a Map (required by air-svg's resolver-entry reader) whose `get(liveNode)`
 *     resolves the assembly resolver cache entry on demand without storing live nodes
 *     (`effective` declarations drive cascade fill / stroke / color / opacity and reset reads);
 *   - `_rules` exposes only reset-relevant resolver rules (reset-capable declarations with
 *     `inherit` / `initial` / `unset` / `var()`, or all reset-capable rules when such a keyword
 *     or an `!important` reset-capable declaration exists) so normal stylesheets skip the
 *     per-node selector scan in air-svg reset reads.
 * Before the assembly exists (or when a stub assembly has no style resolver) every lookup
 * returns null, so the registry falls back to inline style / presentation attributes only and
 * `refresh()` recomputes signatures (version bump) once the resolver appears.
 */
export function createLiveSvgStyleBridge(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const getResolver = typeof opts.getResolver === 'function' ? opts.getResolver : () => null;
  const mapNode = typeof opts.mapNode === 'function' ? opts.mapNode : (node) => node;
  const getResolveOptions = typeof opts.getResolveOptions === 'function' ? opts.getResolveOptions : () => undefined;
  const resolveLiveStyle = typeof opts.resolveLiveStyle === 'function' ? opts.resolveLiveStyle : null;

  function currentResolver() {
    let resolver = null;
    try { resolver = getResolver(); } catch { resolver = null; }
    if (!resolver || (typeof resolver !== 'object' && typeof resolver !== 'function')) return null;
    return typeof resolver.resolveNode === 'function' ? resolver : null;
  }

  function mapPaired(liveNode) {
    if (!liveNode || typeof liveNode !== 'object') return null;
    let mapped;
    try { mapped = mapNode(liveNode); } catch { mapped = null; }
    return mapped && typeof mapped === 'object' ? mapped : null;
  }

  function resolveOptions() {
    let value;
    try { value = getResolveOptions(); } catch { value = undefined; }
    return isObjectLike(value) ? value : undefined;
  }

  function cachedEntry(resolver, asmNode) {
    const cache = resolver ? resolver._cache : null;
    if (!cache || typeof cache.get !== 'function') return undefined;
    try {
      const entry = cache.get(asmNode);
      return entry === null || entry === undefined ? undefined : entry;
    } catch {
      return undefined;
    }
  }

  // Prefer the injected live-style hook (boot wires doc-sync's refreshLiveStyle, which
  // invalidates stale resolver entries for dirty nodes before resolving); fall back to a
  // direct resolver call when the hook is absent or returns nothing.
  function resolveRecord(liveNode, resolver, asmNode, options) {
    if (resolveLiveStyle) {
      try {
        const record = resolveLiveStyle(liveNode, resolver, options);
        if (record !== null && record !== undefined) return record;
      } catch {
        // Fall through to the direct resolver call.
      }
    }
    try {
      const record = resolver.resolveNode(asmNode, options);
      return record === null || record === undefined ? null : record;
    } catch {
      return null;
    }
  }

  function resolveEntry(liveNode) {
    const resolver = currentResolver();
    if (!resolver) return undefined;
    const asmNode = mapPaired(liveNode);
    if (!asmNode) return undefined;
    const record = resolveRecord(liveNode, resolver, asmNode, resolveOptions());
    if (!record) return undefined;
    return cachedEntry(resolver, asmNode);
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
    let rules;
    try { rules = resolver._rules; } catch { rules = null; }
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
    resolveNode(liveNode) {
      const resolver = currentResolver();
      if (!resolver) return null;
      const asmNode = mapPaired(liveNode);
      if (!asmNode) return null;
      const record = resolveRecord(liveNode, resolver, asmNode, resolveOptions());
      if (record === null || record === undefined) return null;
      return record;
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
 * Throws from hostile Map subclasses / Proxy traps are swallowed (fail closed
 * to `undefined`) so media sync never crashes a frame (M680 G1).
 */
export function resourceTargetGet(target, key) {
  if (target === null || target === undefined) return undefined;
  try {
    if (isMapTarget(target)) return target.get(key);
    if (typeof target === 'object') return target[key];
  } catch {
    return undefined;
  }
  return undefined;
}

/** True when a Map or plain-object resource target already resolves `key` (fail closed to false). */
export function resourceTargetHas(target, key) {
  if (target === null || target === undefined) return false;
  try {
    if (isMapTarget(target)) return target.has(key);
    if (typeof target === 'object') return Object.prototype.hasOwnProperty.call(target, key);
  } catch {
    return false;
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
      if (Object.prototype.hasOwnProperty.call(target, key)) return false;
      Object.defineProperty(target, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      return Object.prototype.hasOwnProperty.call(target, key) && target[key] === value;
    }
  } catch {
    return false;
  }
  return false;
}

/** Delete a key previously inserted into a Map or plain-object target (fail closed to false). */
export function resourceTargetDelete(target, key) {
  if (target === null || target === undefined) return false;
  try {
    if (isMapTarget(target)) return target.delete(key);
    if (typeof target === 'object' && Object.prototype.hasOwnProperty.call(target, key)) {
      delete target[key];
      return !Object.prototype.hasOwnProperty.call(target, key);
    }
  } catch {
    return false;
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
  try {
    const wRaw = candidate && candidate.width !== undefined && candidate.width !== null
      ? candidate.width
      : (candidate ? candidate.naturalWidth : undefined);
    const hRaw = candidate && candidate.height !== undefined && candidate.height !== null
      ? candidate.height
      : (candidate ? candidate.naturalHeight : undefined);
    width = positiveDimension(wRaw);
    height = positiveDimension(hRaw);
  } catch (err) {
    width = null;
    height = null;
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
    try {
      if (!obj || typeof obj !== 'object') return null;
      const raw = obj[key];
      if (raw === null || raw === undefined) return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    } catch (err) {
      return null;
    }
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
