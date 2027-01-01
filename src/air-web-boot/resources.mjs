/**
 * Resource loading and VirtualDocument inspection helpers for air-web-boot.
 *
 * Pure JS with no ambient host globals beyond the ES2018-safe host-global
 * lookup used for optional readiness timer bounds: all fetching goes through injected
 * `fetchText` / `fetchBytes` functions or the injected `env.fetch`; byte decoding
 * reuses the pure JS UTF-8 decoder from air-webhost.
 *
 * HTML/CSS/script collection:
 * - `collectCssSources(doc, baseUrl)`: walks the document in order and returns `<style>`
 *   inline texts and `<link rel="stylesheet" href>` entries with URLs resolved against the
 *   document base (`<base href>` or the page URL).
 * - `collectScriptEntries(doc)`: diagnostic list of `<script>` elements (inline/external).
 *
 * Bounded-concurrency and lazy font-face helpers (M950):
 * - `createResourceLoader`: deduplicates concurrent identical-URL raw fetches via
 *   an in-flight Promise map cleared on settle (failures retryable), then applies
 *   the exact legacy precedence + `loadedValueToText` / `loadedValueToScriptData`
 *   normalization per caller, so `Response`-like script results keep their
 *   `Content-Type` header (Wasm source-phase imports) and string `fetchText`
 *   results stay strings. An optional `maxBytes` cap (config `maxBytes` and/or
 *   per-call `meta.maxBytes`, enforced per caller with the stricter limit) is the
 *   only added failure mode. Every loader call is tracked as pending until it
 *   settles (M1291): `getPending()` reports the in-flight count, `track(promise)`
 *   registers external loads (e.g. a font/image batch) in the same set, and
 *   `whenReady({ timeoutMs })` resolves `{ timedOut, pending }` once the tracked
 *   set drains or — when `timeoutMs` (or config `readyTimeoutMs`) is given and
 *   expires first — resolves `{ timedOut: true, pending }` instead of hanging
 *   readiness forever on a never-settling fetch. Tracking handlers never turn a
 *   tracked rejection into an unhandled rejection; ownership stays with the
 *   caller awaiting the original promise.
 * - `mapWithConcurrency(items, worker, { concurrency = 6, required = false })`:
 *   bounded parallel worker pool with input-ordered results and per-item failure
 *   isolation (`{ status: 'fulfilled' | 'rejected', ... }`); `required: true`
 *   (or `settle: false`) fails closed after started workers settle.
 * - `loadFontFaces(source, options)` / `loadFontFaceManifest` / `createFontFaceLoader`:
 *   load manifest URLs (`{ fonts: [...] }`), arrays or face descriptors through
 *   injected `fetchBytes` / `fetch` / `env.fetch` / `fetchText`. Faces sharing a
 *   file URL fetch & read bytes once per URL (bounded per-fetcher cache of successes
 *   plus in-flight Promise dedup; failures are never cached so retries work), with
 *   non-shared byte buffers per face and `maxBytes` enforced per caller against
 *   the shared bytes (M1291). Optional faces fail open into `.skipped` /
 *   `.errors`; `required: true` (per face or batch) fails closed. Non-ok HTTP
 *   statuses (`RESOURCE_FETCH_FAILED`) and `maxBytes` overflow (`RESOURCE_TOO_LARGE`)
 *   are rejected before decoding downstream. Supports additive `usedFamilies` /
 *   `families` / `filter` / `skipUnreferenced` (derives `collectUsedFontFamilies`
 *   from `doc`) and returns an Array of `{ family, bytes, weight, style, faceIndex }`
 *   with non-enumerable metadata (`.faces`, `.skipped`, `.errors`, `.failed`, etc.).
 * - `collectUsedFontFamilies(doc, opts)` / `parseFontFamilyList(value)` /
 *   `collectFontFaceRules(css, baseUrl)` / `filterFontFaceDescriptors(list, opts)`:
 *   pure CSS/font-family inspection helpers, never throwing on hostile inputs.
 * - `loadImageBatch(sources, options)`: bounded parallel binary URL loads with
 *   URL dedup and optional per-item failure isolation.
 * - `wasmBrUrl(url)` / `isWasmBrUrl(url)` / `decompressWasmBr(bytes, options)` /
 *   `createWasmLoader(config)` and `loader.fetchWasm(url, meta)` (M109):
 *   fail-closed plain-first wasm loading with an opt-in `.wasm.br` fallback.
 *   The plain `.wasm` variant is always preferred; the brotli variant is
 *   requested only after a plain 404 / fetch failure (probes opt in with
 *   `meta.preferBr` or a `wasmBr: true` config / `*.wasm.br` URL) or when
 *   the caller explicitly asks for brotli. Decompression uses the injected
 *   `decompressBrotli` / `decompressBr` function first and the injected
 *   `DecompressionStream` constructor second (never an ambient global), and
 *   every failure is typed (`AIR_WEB_BOOT_WASM_*`): unsupported decompressors
 *   or a failed/oversized plain fetch are rethrown typed, nothing is
 *   invented. `maxBytes` caps the compressed payload first and the
 *   decompressed payload second; the wasm magic header is verified.
 * - `resolveCoreWasmUrlCandidates(baseUrl, override, envHref)`:
 *   unified-core candidate resolution mirroring `resolveLayoutKernelUrlCandidates`
 *   with the single `crates/audit-core` unified ABI 5 `audit_core.wasm`
 *   (path pinned by `CORE_WASM_RELATIVE_PATH` in `core-loader.mjs`) as the
 *   default relative path; an explicit override is
 *   resolved against the bases only (no root/relative fallbacks), mirroring
 *   the layout override contract.
 */

import { resolveUrl, defaultBaseHref } from '../air-webhost/url.mjs';
import { decodeUtf8Bytes, collectScriptElements } from '../air-webhost/scripts.mjs';
import { AIR_WEB_BOOT_ERROR, AirWebBootError } from './errors.mjs';

export function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

export function isThenable(value) {
  return isObjectLike(value) && typeof value.then === 'function';
}

export function attrOf(el, name) {
  if (!el || typeof el !== 'object') return null;
  if (typeof el.getAttribute === 'function') {
    const value = el.getAttribute(name);
    return value === null || value === undefined ? null : String(value);
  }
  if (el._attrs && typeof el._attrs.get === 'function') {
    const value = el._attrs.get(name);
    return value === undefined || value === null ? null : String(value);
  }
  return null;
}

export function tagLowerOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}

export function isResponseLike(value) {
  return isObjectLike(value) && (typeof value.arrayBuffer === 'function' || typeof value.text === 'function');
}

export function responseFailure(response, url) {
  if (!isObjectLike(response)) {
    return new Error(`empty response for ${url}`);
  }
  const ok = response.ok;
  const status = response.status;
  if (ok === false) {
    const detail = status !== undefined && status !== null && status !== '' ? ` (${status})` : '';
    const err = new Error(`request failed${detail} for ${url}`);
    err.code = 'RESOURCE_FETCH_FAILED';
    err.status = status === undefined ? null : status;
    return err;
  }
  if (typeof status === 'number' && Number.isFinite(status) && status >= 400) {
    const err = new Error(`request failed (${status}) for ${url}`);
    err.code = 'RESOURCE_FETCH_FAILED';
    err.status = status;
    return err;
  }
  return null;
}

function bytesToText(bytes) {
  const decoded = decodeUtf8Bytes(bytes);
  if (decoded === null) throw new Error('unsupported byte payload');
  return decoded;
}

function isBytesLike(value) {
  if (value instanceof ArrayBuffer) return true;
  if (ArrayBuffer.isView(value)) return true;
  return Array.isArray(value);
}

function safeGet(obj, key) {
  try {
    return obj === null || obj === undefined ? undefined : obj[key];
  } catch {
    return undefined;
  }
}

function safeString(value, fallback = '') {
  try {
    return typeof value === 'string' ? value : (value === undefined || value === null ? fallback : String(value));
  } catch {
    return fallback;
  }
}

function makeResourceError(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details && typeof details === 'object') {
    if (details.status !== undefined) err.status = details.status;
    if (details.url !== undefined) err.url = details.url;
    if (details.maxBytes !== undefined) err.maxBytes = details.maxBytes;
    if (details.byteLength !== undefined) err.byteLength = details.byteLength;
    if (details.cause !== undefined) {
      try { err.cause = details.cause; } catch { /* ignore frozen Error */ }
    }
  }
  return err;
}

function positiveLimit(value) {
  if (value === undefined || value === null || value === false) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function contentLengthOf(response) {
  const headers = safeGet(response, 'headers');
  if (!headers) return null;
  let raw;
  if (typeof safeGet(headers, 'get') === 'function') {
    try { raw = headers.get('content-length'); } catch { raw = undefined; }
  } else {
    raw = safeGet(headers, 'content-length') ?? safeGet(headers, 'Content-Length');
  }
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function assertWithinByteLimit(byteLength, url, maxBytes) {
  if (maxBytes !== null && Number.isFinite(byteLength) && byteLength > maxBytes) {
    throw makeResourceError(
      'RESOURCE_TOO_LARGE',
      `response exceeds maxBytes (${byteLength} > ${maxBytes}) for ${url}`,
      { url, maxBytes, byteLength },
    );
  }
}

// ---- wasm / wasm.br helpers (M109) ----
// Pure URL surgery (mirrors tools/wasm-pack `brRelativePath` output naming:
// `.wasm` -> `.wasm.br`, query/fragment preserved after the suffix) plus a
// fail-closed decompressor resolution. The decompressor is always injected
// (opts.decompressBrotli / opts.decompressBr, then the injected
// DecompressionStream constructor from `opts.DecompressionStream` or
// `opts.env.DecompressionStream`); no ambient host global is ever read.
export function isWasmBrUrl(url) {
  return typeof url === 'string' && /\.wasm\.br(?:[?#]|$)/i.test(url);
}

export function wasmBrUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return url;
  if (isWasmBrUrl(url)) return url;
  const cut = url.search(/[?#]/);
  const head = cut >= 0 ? url.slice(0, cut) : url;
  const tail = cut >= 0 ? url.slice(cut) : '';
  return /\.wasm$/i.test(head) ? `${head}.br${tail}` : null;
}

function stripWasmBrSuffix(url) {
  const cut = url.search(/[?#]/);
  const head = cut >= 0 ? url.slice(0, cut) : url;
  const tail = cut >= 0 ? url.slice(cut) : '';
  return /\.wasm\.br$/i.test(head) ? `${head.slice(0, -3)}${tail}` : url;
}

const WASM_MAGIC = Object.freeze([0x00, 0x61, 0x73, 0x6d]);

function isWasmBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.byteLength >= 8
    && bytes[0] === WASM_MAGIC[0] && bytes[1] === WASM_MAGIC[1]
    && bytes[2] === WASM_MAGIC[2] && bytes[3] === WASM_MAGIC[3]
    && bytes[4] === 0x01 && bytes[5] === 0x00 && bytes[6] === 0x00 && bytes[7] === 0x00;
}

function assertWasmBytes(bytes, url, cause) {
  if (!isWasmBytes(bytes)) {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_INVALID,
      `air-web-boot: payload from ${url} is not a valid wasm module (bad magic/version)`,
      cause !== undefined && cause !== null ? { url, cause } : { url },
    );
  }
  return bytes;
}

function wrapPlainWasmError(plainError, plainUrl) {
  if (plainError instanceof AirWebBootError) return plainError;
  return new AirWebBootError(
    AIR_WEB_BOOT_ERROR.WASM_FETCH_FAILED,
    `air-web-boot: failed to fetch wasm from ${plainUrl}: ${safeString(safeGet(plainError, 'message'), 'unknown error')}`,
    { url: plainUrl, cause: plainError },
  );
}

// Decompress brotli bytes with an injected function or DecompressionStream.
// Function form: `decompressBrotli(bytes)` / `decompressBr(bytes)` may return
// Uint8Array/ArrayBuffer/view synchronously or as a Promise; a wrong-shaped
// result is a decompress failure, never a silent pass-through. Stream form:
// `new InjectedDecompressionStream('brotli')` with `readable`/`writable`
// web streams; a missing reader/writer surface is an unsupported error.
// When neither is injected the error is `AIR_WEB_BOOT_WASM_BR_UNSUPPORTED`.
export async function decompressWasmBr(bytes, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const input = copyToUint8Array(bytes);
  if (!input) {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_BR_DECOMPRESS_FAILED,
      'air-web-boot: wasm brotli decompression received a non-byte payload',
      {},
    );
  }
  const fn = typeof safeGet(opts, 'decompressBrotli') === 'function'
    ? safeGet(opts, 'decompressBrotli')
    : (typeof safeGet(opts, 'decompressBr') === 'function' ? safeGet(opts, 'decompressBr') : null);
  if (fn) {
    let out;
    try {
      out = await fn(new Uint8Array(input));
    } catch (err) {
      throw new AirWebBootError(
        AIR_WEB_BOOT_ERROR.WASM_BR_DECOMPRESS_FAILED,
        `air-web-boot: injected brotli decompressor failed: ${safeString(safeGet(err, 'message'), 'unknown error')}`,
        { cause: err },
      );
    }
    const decoded = copyToUint8Array(out);
    if (!decoded) {
      throw new AirWebBootError(
        AIR_WEB_BOOT_ERROR.WASM_BR_DECOMPRESS_FAILED,
        'air-web-boot: injected brotli decompressor returned a non-byte payload',
        {},
      );
    }
    return decoded;
  }
  const StreamCtor = typeof safeGet(opts, 'DecompressionStream') === 'function'
    ? safeGet(opts, 'DecompressionStream')
    : (isObjectLike(safeGet(opts, 'env')) && typeof safeGet(safeGet(opts, 'env'), 'DecompressionStream') === 'function'
      ? safeGet(safeGet(opts, 'env'), 'DecompressionStream')
      : null);
  if (!StreamCtor) {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_BR_UNSUPPORTED,
      'air-web-boot: wasm brotli decompression is unsupported (no injected decompressBrotli/decompressBr function and no DecompressionStream constructor)',
      {},
    );
  }
  let stream;
  try {
    stream = new StreamCtor('brotli');
  } catch (err) {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_BR_UNSUPPORTED,
      `air-web-boot: DecompressionStream('brotli') is unsupported: ${safeString(safeGet(err, 'message'), 'unknown error')}`,
      { cause: err },
    );
  }
  const readable = safeGet(stream, 'readable');
  const writable = safeGet(stream, 'writable');
  if (!readable || !writable || typeof safeGet(writable, 'getWriter') !== 'function' || typeof safeGet(readable, 'getReader') !== 'function') {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_BR_UNSUPPORTED,
      'air-web-boot: DecompressionStream instance lacks readable/writable web-stream surfaces',
      {},
    );
  }
  try {
    const writer = writable.getWriter();
    const reader = readable.getReader();
    const writePromise = writer.write(input).then(() => writer.close());
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = copyToUint8Array(value);
      if (!chunk) throw new Error('DecompressionStream emitted a non-byte chunk');
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return out;
  } catch (err) {
    if (err instanceof AirWebBootError) throw err;
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_BR_DECOMPRESS_FAILED,
      `air-web-boot: DecompressionStream('brotli') decompression failed: ${safeString(safeGet(err, 'message'), 'unknown error')}`,
      { cause: err },
    );
  }
}

async function responseToBytes(response, url, maxBytes) {
  if (isBytesLike(response)) {
    const out = copyToUint8Array(response);
    assertWithinByteLimit(out.byteLength, url, maxBytes);
    return out;
  }
  if (!isObjectLike(response)) {
    throw makeResourceError('RESOURCE_FETCH_FAILED', `empty response for ${url}`, { url });
  }
  const failure = responseFailure(response, url);
  if (failure) throw failure;
  const declared = contentLengthOf(response);
  if (declared !== null) assertWithinByteLimit(declared, url, maxBytes);
  const arrayBufferFn = safeGet(response, 'arrayBuffer');
  if (typeof arrayBufferFn === 'function') {
    const buf = await arrayBufferFn.call(response);
    const out = copyToUint8Array(buf);
    if (!out) throw makeResourceError('RESOURCE_INVALID_PAYLOAD', `unsupported byte payload for ${url}`, { url });
    assertWithinByteLimit(out.byteLength, url, maxBytes);
    return out;
  }
  const textFn = safeGet(response, 'text');
  if (typeof textFn === 'function') {
    const text = await textFn.call(response);
    if (typeof text !== 'string') {
      throw makeResourceError('RESOURCE_INVALID_PAYLOAD', `unsupported text payload for ${url}`, { url });
    }
    return utf8Encode(text);
  }
  throw makeResourceError('RESOURCE_INVALID_PAYLOAD', `response has no arrayBuffer/text for ${url}`, { url });
}

function copyToUint8Array(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value, (v) => Number(v) & 0xff);
  }
  return null;
}

// Zero-copy view over the same bytes (M44 cold-start): used only where the
// caller must not mutate the result and no ownership transfer is needed.
// Returns null for non-byte values (arrays included: callers that need a
// copy keep the copying path).
function viewToUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

// Byte length without allocating a copy (M44 cold-start). Null when the value
// is not byte-like; strings are measured by the caller via utf8ByteLength.
function byteLengthOf(value) {
  if (typeof value === 'string') return null;
  if (value instanceof Uint8Array) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (Array.isArray(value)) return value.length;
  return null;
}

function utf8Encode(text) {
  const out = [];
  const source = String(text);
  for (let i = 0; i < source.length; i += 1) {
    let cp = source.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < source.length) {
      const low = source.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return Uint8Array.from(out);
}

// UTF-8 byte length without allocating the encoded array (M44 cold-start):
// `enforceScriptByteLimit` only needs the length for the maxBytes check.
function utf8ByteLength(text) {
  const source = String(text);
  let bytes = 0;
  for (let i = 0; i < source.length; i += 1) {
    let cp = source.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < source.length) {
      const low = source.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) bytes += 1;
    else if (cp < 0x800) bytes += 2;
    else if (cp < 0x10000) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/**
 * Normalize a loaded value (string, bytes, Response-like) to text.
 * Throws on failed responses or unsupported payloads. May return a Promise when async
 * response readers are involved (callers always await).
 */
export function loadedValueToText(value, url) {
  if (typeof value === 'string') return value;
  if (isBytesLike(value)) return bytesToText(value);
  if (isResponseLike(value)) {
    const failure = responseFailure(value, url);
    if (failure) throw failure;
    const readFromArrayBuffer = () => {
      const buf = value.arrayBuffer();
      return isThenable(buf)
        ? Promise.resolve(buf).then((bytes) => bytesToText(bytes))
        : bytesToText(buf);
    };
    if (typeof value.arrayBuffer === 'function') return readFromArrayBuffer();
    const text = value.text();
    return isThenable(text) ? Promise.resolve(text).then((t) => String(t)) : String(text);
  }
  throw new Error(`unsupported resource payload for ${url}`);
}

/**
 * Normalize a loaded value to script bytes/string accepted by air-webhost runScripts
 * (Uint8Array, string, or Response-like which runScripts inspects itself).
 */
export function loadedValueToScriptData(value, url) {
  if (typeof value === 'string') return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) return Uint8Array.from(value, (v) => Number(v) & 0xff);
  if (isResponseLike(value)) {
    const failure = responseFailure(value, url);
    if (failure) throw failure;
    return value;
  }
  throw new Error(`unsupported script payload for ${url}`);
}

/**
 * Create the boot resource loader over injected fetchers.
 * Precedence for text: fetchText -> fetchBytes -> env.fetch.
 * Precedence for scripts: fetchBytes -> deps.loadScriptBytes -> fetchText -> env.fetch.
 *
 * Concurrent requests for the same URL share one underlying fetch (in-flight
 * Promise dedup, cleared on settle so failures can be retried). Byte results are
 * copied per caller so mutating one caller's Uint8Array never affects another.
 */
export function createResourceLoader(config) {
  const opts = isObjectLike(config) ? config : {};
  const env = safeGet(opts, 'env');
  const fetchTextFn = typeof safeGet(opts, 'fetchText') === 'function' ? safeGet(opts, 'fetchText') : null;
  const fetchBytesFn = typeof safeGet(opts, 'fetchBytes') === 'function' ? safeGet(opts, 'fetchBytes') : null;
  const scriptBytesFn = typeof safeGet(opts, 'loadScriptBytes') === 'function' ? safeGet(opts, 'loadScriptBytes') : null;
  const envFetchFn = env && typeof safeGet(env, 'fetch') === 'function' ? safeGet(env, 'fetch').bind(env) : null;
  const envFetch = envFetchFn ? (url, meta) => envFetchFn(url, meta) : null;
  const loaderMaxBytes = positiveLimit(safeGet(opts, 'maxBytes'));
  const calls = { text: 0, bytes: 0, script: 0 };
  const inFlight = new Map();

  function hasAnyLoader() {
    return Boolean(fetchTextFn || fetchBytesFn || scriptBytesFn || envFetch);
  }

  // In-flight dedup applies to the raw fetcher promise only; legacy
  // normalization (`loadedValueToText` / `loadedValueToScriptData`) runs per
  // caller afterwards, so return types and Response pass-through match base.
  function dedup(key, produce) {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const pending = Promise.resolve()
      .then(produce)
      .finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      });
    inFlight.set(key, pending);
    return pending;
  }

  function metaMaxBytes(meta) {
    if (!isObjectLike(meta)) return null;
    let found = null;
    for (const key of ['maxBytes', 'maxFontBytes']) {
      const v = positiveLimit(safeGet(meta, key));
      if (v !== null) found = found === null ? v : Math.min(found, v);
    }
    return found;
  }

  function effectiveLoaderMax(meta) {
    let found = loaderMaxBytes;
    const m = metaMaxBytes(meta);
    if (m !== null) found = found === null ? m : Math.min(found, m);
    return found;
  }

  // Per-caller post-normalization cap: the shared raw fetch is never aborted
  // or rejected for another caller's stricter limit. Byte-like results are
  // copied per caller only when the raw value came from the shared in-flight
  // map (`shared === true`), which preserves mutation isolation without
  // changing the single-caller legacy return value. The limit check itself
  // never allocates a copy (M44 cold-start): lengths are read directly and
  // only the shared-path isolation copy remains.
  function enforceScriptByteLimit(value, url, meta, shared) {
    const limit = effectiveLoaderMax(meta);
    if (limit === null) return value;
    if (typeof value === 'string') {
      assertWithinByteLimit(utf8ByteLength(value), url, limit);
      return value;
    }
    const len = byteLengthOf(value);
    if (len !== null) {
      assertWithinByteLimit(len, url, limit);
      if (shared && isBytesLike(value)) {
        const view = viewToUint8Array(value);
        return view ? new Uint8Array(view) : value;
      }
    }
    return value;
  }

  function copySharedScriptValue(value) {
    if (typeof value === 'string' || isResponseLike(value)) return value;
    const copy = copyToUint8Array(value);
    return copy || value;
  }

  async function fetchText(url) {
    calls.text += 1;
    let value;
    if (fetchTextFn) value = await dedup(`t:${url}`, () => fetchTextFn(url));
    else if (fetchBytesFn) value = await dedup(`b:${url}`, () => fetchBytesFn(url));
    else if (envFetch) value = await dedup(`e:${url}`, () => envFetch(url));
    else throw new Error(`no fetchText/fetchBytes/env.fetch loader available for ${url}`);
    return loadedValueToText(value, url);
  }

  async function fetchBytes(url, meta) {
    calls.bytes += 1;
    let value;
    let shared = false;
    if (fetchBytesFn) { value = await dedup(`b:${url}`, () => fetchBytesFn(url, meta)); shared = true; }
    else if (scriptBytesFn) { value = await dedup(`s:${url}`, () => scriptBytesFn(url, meta)); shared = true; }
    else if (fetchTextFn) value = await dedup(`t:${url}`, () => fetchTextFn(url));
    else if (envFetch) { value = await dedup(`e:${url}`, () => envFetch(url, meta)); shared = true; }
    else throw new Error(`no fetchBytes/fetchText/env.fetch loader available for ${url}`);
    const normalized = loadedValueToScriptData(value, url);
    return enforceScriptByteLimit(shared ? copySharedScriptValue(normalized) : normalized, url, meta, shared);
  }

  async function loadScriptBytes(url, meta) {
    calls.script += 1;
    let value;
    let shared = false;
    if (scriptBytesFn) { value = await dedup(`s:${url}`, () => scriptBytesFn(url, meta)); shared = true; }
    else if (fetchBytesFn) { value = await dedup(`b:${url}`, () => fetchBytesFn(url, meta)); shared = true; }
    else if (fetchTextFn) value = await dedup(`t:${url}`, () => fetchTextFn(url));
    else if (envFetch) { value = await dedup(`e:${url}`, () => envFetch(url, meta)); shared = true; }
    else throw new Error(`no script loader available for ${url}`);
    const normalized = loadedValueToScriptData(value, url);
    return enforceScriptByteLimit(shared ? copySharedScriptValue(normalized) : normalized, url, meta, shared);
  }

  // Pending-load tracking lives alongside the in-flight dedup map so
  // `whenReady()` can report readiness without re-tracking raw promises:
  // every public loader call registers one settle-blind tracking entry
  // (failures count as settled for readiness and stay owned by the caller),
  // plus `track()` lets callers register external loads (font/image
  // batches) in the same set. A shared (deduped) raw fetch is counted once
  // per caller even though its presence in `inFlight` is single.
  const pendingLoads = new Set();
  const readyWaiters = new Set();
  const defaultReadyTimeoutMs = positiveLimit(safeGet(opts, 'readyTimeoutMs'));

  function settleTracked(tracked) {
    if (!pendingLoads.delete(tracked)) return;
    if (pendingLoads.size !== 0) return;
    for (const waiter of Array.from(readyWaiters)) {
      readyWaiters.delete(waiter);
      cancelBoundTimer(waiter.timer);
      waiter.resolve({ timedOut: false, pending: 0 });
    }
  }

  function track(promiseLike) {
    const tracked = Promise.resolve(promiseLike);
    pendingLoads.add(tracked);
    tracked.then(
      () => settleTracked(tracked),
      () => settleTracked(tracked),
    );
    return promiseLike;
  }

  function whenReady(options) {
    const opts = isObjectLike(options) ? options : {};
    const timeoutMs = safeGet(opts, 'timeoutMs') !== undefined && safeGet(opts, 'timeoutMs') !== null
      ? positiveLimit(safeGet(opts, 'timeoutMs'))
      : defaultReadyTimeoutMs;
    if (pendingLoads.size === 0) return Promise.resolve({ timedOut: false, pending: 0 });
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      readyWaiters.add(waiter);
      if (timeoutMs !== null) {
        waiter.timer = scheduleBoundTimer(() => {
          if (!readyWaiters.delete(waiter)) return;
          resolve({ timedOut: true, pending: pendingLoads.size });
        }, timeoutMs);
      }
    });
  }

  // ---- wasm / wasm.br loading (M109) ----
  // The plain variant always wins. The brotli variant is probed only when the
  // caller opts in (`meta.preferBr`, a `wasmBr: true` / `allowWasmBr: true`
  // config, or a `.wasm.br` URL) AND the plain fetch fails or returns a
  // non-ok response: an unsupported decompressor, a decompression failure,
  // or an over-limit decompressed payload is then rethrown as a typed
  // `AIR_WEB_BOOT_WASM_BR_*` / `AIR_WEB_BOOT_WASM_TOO_LARGE` error, and an
  // invalid wasm header as `AIR_WEB_BOOT_WASM_INVALID`. When brotli is not
  // opted in, a failed plain fetch is rethrown as
  // `AIR_WEB_BOOT_WASM_FETCH_FAILED` (cause preserved). The brotli fetch
  // itself reuses this loader's byte precedence + dedup + per-caller limits.
  async function fetchWasm(url, meta) {
    calls.wasm = (calls.wasm || 0) + 1;
    const urlText = typeof url === 'string' ? url : safeString(url, '');
    const isBr = isWasmBrUrl(urlText);
    const plainUrl = isBr ? stripWasmBrSuffix(urlText) : urlText;
    const brOptIn = isBr
      || (isObjectLike(meta) && (safeGet(meta, 'preferBr') === true || safeGet(meta, 'wasmBr') === true))
      || safeGet(opts, 'wasmBr') === true
      || safeGet(opts, 'allowWasmBr') === true
      || typeof safeGet(opts, 'decompressBrotli') === 'function'
      || typeof safeGet(opts, 'decompressBr') === 'function'
      || typeof safeGet(opts, 'DecompressionStream') === 'function'
      || (isObjectLike(safeGet(opts, 'env')) && typeof safeGet(safeGet(opts, 'env'), 'DecompressionStream') === 'function');
    const max = effectiveLoaderMax(meta);
    let plainError = null;
    try {
      const value = await fetchBytes(plainUrl, meta);
      const bytes = await responseToBytes(value, plainUrl, null);
      assertWithinByteLimit(bytes.byteLength, plainUrl, max);
      assertWasmBytes(bytes, plainUrl);
      return { bytes, url: plainUrl, source: isBr ? 'plain-after-br-url' : 'plain', compressedBytes: bytes.byteLength, decompressedBytes: bytes.byteLength };
    } catch (err) {
      plainError = err;
    }
    if (!brOptIn) {
      throw wrapPlainWasmError(plainError, plainUrl);
    }
    const brUrl = wasmBrUrl(plainUrl);
    if (!brUrl) {
      throw wrapPlainWasmError(plainError, plainUrl);
    }
    let compressed;
    try {
      const value = await fetchBytes(brUrl, meta);
      compressed = await responseToBytes(value, brUrl, null);
      assertWithinByteLimit(compressed.byteLength, brUrl, max);
    } catch (err) {
      throw new AirWebBootError(
        AIR_WEB_BOOT_ERROR.WASM_FETCH_FAILED,
        `air-web-boot: failed to fetch wasm brotli variant from ${brUrl}: ${safeString(safeGet(err, 'message'), 'unknown error')}`,
        { url: brUrl, cause: err },
      );
    }
    let decompressed;
    try {
      decompressed = await decompressWasmBr(compressed, {
        decompressBrotli: safeGet(opts, 'decompressBrotli'),
        decompressBr: safeGet(opts, 'decompressBr'),
        DecompressionStream: safeGet(opts, 'DecompressionStream'),
        env: safeGet(opts, 'env'),
      });
    } catch (err) {
      if (err instanceof AirWebBootError) {
        if (err.details && err.details.url === undefined) err.details = { ...err.details, url: brUrl };
        throw err;
      }
      throw new AirWebBootError(
        AIR_WEB_BOOT_ERROR.WASM_BR_DECOMPRESS_FAILED,
        `air-web-boot: failed to decompress wasm brotli variant from ${brUrl}: ${safeString(safeGet(err, 'message'), 'unknown error')}`,
        { url: brUrl, cause: err },
      );
    }
    if (max !== null && decompressed.byteLength > max) {
      throw new AirWebBootError(
        AIR_WEB_BOOT_ERROR.WASM_TOO_LARGE,
        `air-web-boot: decompressed wasm exceeds maxBytes (${decompressed.byteLength} > ${max}) for ${brUrl}`,
        { url: brUrl, maxBytes: max, byteLength: decompressed.byteLength, cause: plainError },
      );
    }
    assertWasmBytes(decompressed, brUrl, plainError);
    return { bytes: decompressed, url: brUrl, source: 'br', compressedBytes: compressed.byteLength, decompressedBytes: decompressed.byteLength };
  }

  function fetchWasmTracked(url, meta) {
    const pending = fetchWasm(url, meta);
    track(pending);
    return pending;
  }

  function fetchTextTracked(url) {
    const pending = fetchText(url);
    track(pending);
    return pending;
  }

  function fetchBytesTracked(url, meta) {
    const pending = fetchBytes(url, meta);
    track(pending);
    return pending;
  }

  function loadScriptBytesTracked(url, meta) {
    const pending = loadScriptBytes(url, meta);
    track(pending);
    return pending;
  }

  // Convenience wrapper over the standalone `fetchWasmWithLoader` below so
  // hosts with only a resource loader (no direct fetch functions) share the
  // exact same fail-closed semantics.
  async function fetchWasmWithLoader(url, meta) {
    return fetchWasmWithLoaderImpl(url, meta, api);
  }

  const api = {
    hasAnyLoader,
    fetchText: fetchTextTracked,
    fetchBytes: fetchBytesTracked,
    fetchWasm: fetchWasmTracked,
    loadScriptBytes: loadScriptBytesTracked,
    track,
    whenReady,
    getPending: () => pendingLoads.size,
    // Legacy shape `{ text, bytes, script }` is preserved exactly; the
    // pending count is exposed via getPending() / whenReady() instead, so
    // strict deep-equal consumers of getStats() never break (M1291).
    getStats: () => ({ ...calls }),
  };
  api.fetchWasmWithLoader = fetchWasmWithLoader;
  return api;
}

// Standalone wasm loader over an arbitrary fetchBytes-capable host. `config`
// accepts the same decompressor injection points as `createResourceLoader`
// (`decompressBrotli` / `decompressBr` / `DecompressionStream` / `env`) plus
// optional `maxBytes` (config and/or per-call `meta.maxBytes`, stricter wins).
// Plain is preferred; brotli is probed only after a plain failure when the
// caller opts in via `meta.preferBr`/`meta.wasmBr`, config `wasmBr`/
// `allowWasmBr`, an injected decompressor, or a `.wasm.br` URL. All failures
// are typed `AIR_WEB_BOOT_WASM_*` errors; invalid URLs, missing fetchers and
// empty payloads fail closed instead of inventing bytes.
export async function fetchWasmWithLoader(url, meta, loader) {
  return fetchWasmWithLoaderImpl(url, meta, loader);
}

async function fetchWasmWithLoaderImpl(url, meta, loader) {
  const opts = isObjectLike(meta) ? meta : {};
  const host = isObjectLike(loader) ? loader : {};
  const urlText = typeof url === 'string' ? url : safeString(url, '');
  if (typeof url !== 'string' || urlText.length === 0) {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_INVALID,
      'air-web-boot: wasm URL must be a non-empty string',
      { url: typeof url === 'string' ? url : null },
    );
  }
  if (typeof safeGet(host, 'fetchBytes') !== 'function') {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_FETCH_FAILED,
      `air-web-boot: no fetchBytes loader available for wasm ${urlText}`,
      { url: urlText },
    );
  }
  const isBr = isWasmBrUrl(urlText);
  const plainUrl = isBr ? stripWasmBrSuffix(urlText) : urlText;
  const max = positiveLimit(safeGet(opts, 'maxBytes')) ?? positiveLimit(safeGet(opts, 'maxWasmBytes'));
  const brOptIn = isBr
    || safeGet(opts, 'preferBr') === true
    || safeGet(opts, 'wasmBr') === true
    || typeof safeGet(opts, 'decompressBrotli') === 'function'
    || typeof safeGet(opts, 'decompressBr') === 'function'
    || typeof safeGet(opts, 'DecompressionStream') === 'function'
    || (isObjectLike(safeGet(opts, 'env')) && typeof safeGet(safeGet(opts, 'env'), 'DecompressionStream') === 'function');
  let plainError = null;
  try {
    const value = await host.fetchBytes(plainUrl, meta);
    const bytes = await responseToBytes(value, plainUrl, null);
    assertWithinByteLimit(bytes.byteLength, plainUrl, max);
    assertWasmBytes(bytes, plainUrl);
    return { bytes, url: plainUrl, source: isBr ? 'plain-after-br-url' : 'plain', compressedBytes: bytes.byteLength, decompressedBytes: bytes.byteLength };
  } catch (err) {
    plainError = err;
  }
  if (!brOptIn) throw wrapPlainWasmError(plainError, plainUrl);
  const brUrl = wasmBrUrl(plainUrl);
  if (!brUrl) throw wrapPlainWasmError(plainError, plainUrl);
  let compressed;
  try {
    const value = await host.fetchBytes(brUrl, meta);
    compressed = await responseToBytes(value, brUrl, null);
    assertWithinByteLimit(compressed.byteLength, brUrl, max);
  } catch (err) {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_FETCH_FAILED,
      `air-web-boot: failed to fetch wasm brotli variant from ${brUrl}: ${safeString(safeGet(err, 'message'), 'unknown error')}`,
      { url: brUrl, cause: err },
    );
  }
  let decompressed;
  try {
    decompressed = await decompressWasmBr(compressed, {
      decompressBrotli: safeGet(opts, 'decompressBrotli'),
      decompressBr: safeGet(opts, 'decompressBr'),
      DecompressionStream: safeGet(opts, 'DecompressionStream'),
      env: safeGet(opts, 'env'),
    });
  } catch (err) {
    if (err instanceof AirWebBootError) {
      if (err.details && err.details.url === undefined) err.details = { ...err.details, url: brUrl };
      throw err;
    }
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_BR_DECOMPRESS_FAILED,
      `air-web-boot: failed to decompress wasm brotli variant from ${brUrl}: ${safeString(safeGet(err, 'message'), 'unknown error')}`,
      { url: brUrl, cause: err },
    );
  }
  if (max !== null && decompressed.byteLength > max) {
    throw new AirWebBootError(
      AIR_WEB_BOOT_ERROR.WASM_TOO_LARGE,
      `air-web-boot: decompressed wasm exceeds maxBytes (${decompressed.byteLength} > ${max}) for ${brUrl}`,
      { url: brUrl, maxBytes: max, byteLength: decompressed.byteLength, cause: plainError },
    );
  }
  assertWasmBytes(decompressed, brUrl, plainError);
  return { bytes: decompressed, url: brUrl, source: 'br', compressedBytes: compressed.byteLength, decompressedBytes: decompressed.byteLength };
}

export function createWasmLoader(config) {
  const opts = isObjectLike(config) ? config : {};
  return {
    fetchWasm(url, meta) {
      const merged = { ...opts, ...(isObjectLike(meta) ? meta : {}) };
      return fetchWasmWithLoaderImpl(url, merged, opts);
    },
  };
}

// ---- unified core candidate resolution ----
// Mirrors `resolveLayoutKernelUrlCandidates` in boot.mjs exactly, with the
// single unified persistent core (`crates/audit-core` ABI 5 `audit_core.wasm`,
// path pinned by `CORE_WASM_RELATIVE_PATH` in `core-loader.mjs`, ADR-030) as
// the default relative path (the boot core-loader accepts ABI 5 only,
// selecting the profile from the core's own air_core_abi_version() probe).
// An explicit override is resolved against the bases only (no root/`rel`
// fallbacks), mirroring the layout override contract.
export const CORE_WASM_REL = 'crates/audit-core/dist/audit_core.wasm';
export const CORE_WASM_ROOT_PATH = `/${CORE_WASM_REL}`;

export function resolveCoreWasmUrlCandidates(baseUrl, override, envHref = null) {
  const custom = typeof override === 'string' && override.length > 0 ? override : null;
  const rel = custom || CORE_WASM_REL;
  const bases = [];
  for (const candidate of [baseUrl, envHref]) {
    if (typeof candidate === 'string' && candidate.length > 0 && !bases.includes(candidate)) {
      bases.push(candidate);
    }
  }
  const urls = [];
  const push = (value) => {
    if (typeof value === 'string' && value.length > 0 && !urls.includes(value)) urls.push(value);
  };
  for (const base of bases) {
    try {
      if (typeof URL === 'function') {
        if (!custom && /^[a-z][a-z0-9+.-]*:/i.test(base)) {
          push(new URL(CORE_WASM_ROOT_PATH, base).href);
        }
        push(new URL(rel, base).href);
      }
    } catch (_coreUrlError) {
      const trimmed = base.split('#')[0].split('?')[0];
      const slash = trimmed.lastIndexOf('/');
      push(slash >= 0 ? `${trimmed.slice(0, slash + 1)}${rel}` : rel);
    }
  }
  if (!custom) push(CORE_WASM_ROOT_PATH);
  push(rel);
  return urls;
}

export function resolveCoreWasmUrl(baseUrl, override, envHref = null) {
  return resolveCoreWasmUrlCandidates(baseUrl, override, envHref)[0];
}

/**
 * Bounded-concurrency mapper. `worker(item, index)` may be sync or async.
 * Returns a Promise of an array in input order. Never rejects when
 * `options.required === false` (default): failed slots resolve to
 * `{ status: 'rejected', reason }`. With `settle: false` or `required: true`,
 * rejects on the first
 * failure (after in-flight workers settle) for fail-closed callers.
 */
export function mapWithConcurrency(items, worker, options = {}) {
  if (typeof worker !== 'function') throw new TypeError('mapWithConcurrency worker must be a function');
  const opts = isObjectLike(options) ? options : {};
  const list = Array.isArray(items) ? items : [];
  const rawLimit = Number(safeGet(opts, 'concurrency'));
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 1024) : 6;
  const failClosed = safeGet(opts, 'required') === true || safeGet(opts, 'settle') === false;
  const workerFn = worker;
  return new Promise((resolve, reject) => {
    const results = new Array(list.length);
    if (list.length === 0) {
      resolve(results);
      return;
    }
    let nextIndex = 0;
    let completed = 0;
    let firstError = null;
    let failed = false;
    let startedCount = 0;
    let settledStarted = 0;
    let rejectedFirst = false;
    const maybeDrain = () => {
      if (failClosed && failed && settledStarted === startedCount && !rejectedFirst) {
        rejectedFirst = true;
        reject(firstError);
      }
    };
    const runNext = () => {
      if (failed) return;
      if (nextIndex >= list.length) return;
      const index = nextIndex;
      nextIndex += 1;
      startedCount += 1;
      let out;
      try {
        out = workerFn(list[index], index);
      } catch (err) {
        out = Promise.reject(err);
      }
      Promise.resolve(out).then(
        (value) => {
          settledStarted += 1;
          results[index] = failClosed ? value : { status: 'fulfilled', value, ok: true, index, item: list[index] };
          completed += 1;
          maybeDrain();
          if (!failed && !rejectedFirst) {
            if (completed === list.length) resolve(results);
            else runNext();
          }
        },
        (err) => {
          settledStarted += 1;
          if (failClosed) {
            if (!failed) {
              failed = true;
              firstError = err;
            }
            maybeDrain();
            return;
          }
          results[index] = { status: 'rejected', reason: err, error: err, ok: false, index, item: list[index] };
          completed += 1;
          if (completed === list.length) resolve(results);
          else runNext();
        },
      );
    };
    const seed = Math.min(limit, list.length);
    for (let i = 0; i < seed; i += 1) runNext();
  });
}

export const loadWithConcurrency = mapWithConcurrency;

export const DEFAULT_RESOURCE_CONCURRENCY = 6;
export const DEFAULT_MAX_FONT_BYTES = 64 * 1024 * 1024;

const GENERIC_FONT_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji',
  'fangsong', 'initial', 'inherit', 'unset', 'revert', 'revert-layer', 'default',
]);

const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export function isGenericFontFamily(name) {
  return typeof name === 'string' && GENERIC_FONT_FAMILIES.has(name.trim().toLowerCase());
}

function isCssSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function decodeCssEscapes(text) {
  let out = '';
  const s = String(text || '');
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== '\\' || i + 1 >= s.length) {
      out += ch;
      continue;
    }
    i += 1;
    const next = s[i];
    if (next === '\n' || next === '\r' || next === '\f') continue;
    if (/[0-9a-fA-F]/.test(next)) {
      let hex = next;
      let count = 1;
      while (i + 1 < s.length && count < 6 && /[0-9a-fA-F]/.test(s[i + 1])) {
        hex += s[i + 1];
        i += 1;
        count += 1;
      }
      if (i + 1 < s.length && isCssSpace(s[i + 1])) i += 1;
      let cp = parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
      out += String.fromCodePoint(cp);
    } else {
      out += next;
    }
  }
  return out;
}

/**
 * Parse a CSS `font-family` value into ordered family names. Never throws on
 * malformed or hostile input (returns [] instead).
 */
export function parseFontFamilyList(value) {
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) {
        if (typeof item === 'string' && item.trim() !== '') {
          const trimmed = item.trim();
          if (trimmed.startsWith('"') || trimmed.startsWith("'")) out.push(...parseFontFamilyList(trimmed));
          else out.push(trimmed);
        }
      }
      return out;
    }
    if (typeof value !== 'string') return [];
    const s = value;
    const out = [];
    let i = 0;
    const len = s.length;
    while (i < len) {
      while (i < len && (isCssSpace(s[i]) || s[i] === ',')) i += 1;
      if (i >= len) break;
      let name = '';
      if (s[i] === '"' || s[i] === "'") {
        const quote = s[i];
        i += 1;
        let raw = '';
        let closed = false;
        while (i < len) {
          const ch = s[i];
          if (ch === '\\' && i + 1 < len) {
            raw += ch + s[i + 1];
            i += 2;
            continue;
          }
          if (ch === quote) { i += 1; closed = true; break; }
          if (ch === '\n' || ch === '\r' || ch === '\f') break;
          raw += ch;
          i += 1;
        }
        if (!closed) return out;
        name = decodeCssEscapes(raw).trim();
        while (i < len && isCssSpace(s[i])) i += 1;
        if (i < len && s[i] !== ',') return out;
      } else {
        const start = i;
        while (i < len && s[i] !== ',') i += 1;
        name = decodeCssEscapes(s.slice(start, i)).replace(/\s+/g, ' ').trim();
      }
      if (name !== '') out.push(name);
      while (i < len && s[i] !== ',') i += 1;
      if (s[i] === ',') i += 1;
    }
    return out;
  } catch {
    return [];
  }
}

function normalizeFamilyKey(name) {
  if (typeof name !== 'string') return '';
  let trimmed = name.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed.toLowerCase();
}

function normalizeFamilySet(spec) {
  const set = new Set();
  const add = (raw) => {
    if (typeof raw === 'string' && raw.trim() !== '') {
      const names = parseFontFamilyList(raw);
      const list = names.length > 0 ? names : [raw.trim()];
      for (const n of list) {
        const key = normalizeFamilyKey(n);
        if (key) set.add(key);
      }
    }
  };
  try {
    if (typeof spec === 'string') add(spec);
    else if (Array.isArray(spec)) for (const item of spec) add(typeof item === 'string' ? item : safeString(safeGet(item, 'family'), ''));
    else if (spec && typeof spec.forEach === 'function') spec.forEach((item) => add(typeof item === 'string' ? item : ''));
  } catch {
    // Partial collection is fine; never throw on hostile iterables.
  }
  return set;
}

function normalizeWeightDescriptor(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = Math.round(value);
    return n >= 1 && n <= 1000 ? n : 400;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'normal') return 400;
    if (trimmed === 'bold') return 700;
    if (trimmed === 'bolder') return 700;
    if (trimmed === 'lighter') return 300;
    const first = trimmed.split(/\s+/)[0];
    const n = Number(first);
    if (Number.isFinite(n) && n >= 1 && n <= 1000) return Math.round(n);
  }
  if (Array.isArray(value) && value.length > 0) return normalizeWeightDescriptor(value[0]);
  return 400;
}

function normalizeStyleDescriptor(value) {
  if (typeof value !== 'string') return 'normal';
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith('italic')) return 'italic';
  if (trimmed.startsWith('oblique')) return 'oblique';
  return 'normal';
}

function inlineStyleFontFamily(el) {
  const style = safeGet(el, 'style');
  if (style && typeof style === 'object') {
    const direct = safeGet(style, 'fontFamily');
    if (typeof direct === 'string' && direct.trim() !== '') return direct;
    const getProp = safeGet(style, 'getPropertyValue');
    if (typeof getProp === 'function') {
      try {
        const val = getProp.call(style, 'font-family');
        if (typeof val === 'string' && val.trim() !== '') return val;
      } catch { /* ignore */ }
    }
  }
  const styleAttr = attrOf(el, 'style');
  if (styleAttr && /font-family\s*:/i.test(styleAttr)) {
    const match = /(?:^|;)\s*font-family\s*:\s*([^;]+)/i.exec(styleAttr);
    if (match) return match[1];
  }
  return null;
}

function familiesFromStyleObject(style, sideTables) {
  const out = [];
  if (!style || typeof style !== 'object') return out;
  const list = safeGet(style, 'fontFamilyList');
  if (Array.isArray(list)) for (const n of list) out.push(n);
  const css = safeGet(style, 'fontFamilyCss');
  if (typeof css === 'string') out.push(...parseFontFamilyList(css));
  const single = safeGet(style, 'fontFamily');
  if (typeof single === 'string') out.push(...parseFontFamilyList(single));
  const u32 = safeGet(style, 'u32');
  if (u32 && typeof u32.length === 'number' && u32.length > 78 && sideTables) {
    const ref = safeGet(u32, 78);
    const table = safeGet(sideTables, 'fontFamilies') || safeGet(sideTables, 'fontFamily');
    if (typeof ref === 'number' && ref >= 0 && table) {
      let v;
      try {
        if (typeof table.get === 'function') v = table.get(ref);
        else v = table[ref];
      } catch { v = undefined; }
      if (typeof v === 'string') out.push(...parseFontFamilyList(v));
    }
  }
  return out;
}

/**
 * Collect font families used by the document (or subtree), prioritizing text
 * nodes and their ancestors. Reads resolved style records, inline styles and
 * injected `options.resolveStyle(node)` / `options.getStyle(node)` callbacks
 * (bare host globals are never touched). Generic CSS families are omitted.
 */
export function collectUsedFontFamilies(docOrRoot, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const found = new Set();
  const ordered = [];
  const pushName = (name) => {
    const key = normalizeFamilyKey(name);
    if (!key || isGenericFontFamily(name) || found.has(key)) return;
    found.add(key);
    ordered.push(String(name).trim());
  };
  const pushSpec = (spec) => {
    if (!spec) return;
    for (const name of parseFontFamilyList(spec)) pushName(name);
  };
  const sideTables = safeGet(opts, 'sideTables');
  const resolveStyleFn = typeof safeGet(opts, 'resolveStyle') === 'function'
    ? safeGet(opts, 'resolveStyle')
    : (typeof safeGet(opts, 'getStyle') === 'function' ? safeGet(opts, 'getStyle') : null);
  const includeElements = safeGet(opts, 'includeElements') !== false;

  const inspectNode = (node, isText) => {
    let el = node;
    if (isText) el = safeGet(node, 'parentNode');
    let guard = 0;
    while (el && typeof el === 'object' && guard < 64) {
      if (safeGet(el, 'nodeType') === 1) {
        const pushStyle = (styleObj) => {
          for (const n of familiesFromStyleObject(styleObj, sideTables)) pushName(n);
        };
        if (resolveStyleFn) {
          try { pushStyle(resolveStyleFn(el)); } catch { /* ignore */ }
        }
        pushStyle(safeGet(el, 'styleRecord'));
        pushSpec(inlineStyleFontFamily(el));
        pushSpec(attrOf(el, 'font-family'));
        pushSpec(attrOf(el, 'fontFamily'));
        const custom = safeGet(opts, 'resolveFontFamily');
        if (typeof custom === 'function') {
          try {
            const val = custom(el);
            if (Array.isArray(val)) for (const n of val) pushName(n);
            else pushSpec(val);
          } catch { /* ignore */ }
        }
        if (isText || !includeElements) break;
      }
      el = safeGet(el, 'parentNode');
      guard += 1;
    }
  };

  try {
    const root = safeGet(docOrRoot, 'documentElement') || docOrRoot;
    if (!root || typeof root !== 'object') return ordered;
    walkDocumentOrder(root, (node) => {
      const nodeType = safeGet(node, 'nodeType');
      if (nodeType === 3) {
        const text = safeGet(node, 'textContent') ?? safeGet(node, 'nodeValue');
        if (typeof text === 'string' && text.trim() !== '') inspectNode(node, true);
        return true;
      }
      if (nodeType === 1) {
        const tag = tagLowerOf(node);
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return false;
        if (includeElements) inspectNode(node, false);
      }
      return true;
    });
  } catch {
    // Never throw on hostile trees.
  }
  return ordered;
}

function extractBalancedBlocks(css, atRuleLower) {
  const blocks = [];
  if (typeof css !== 'string' || css.length === 0) return blocks;
  let i = 0;
  const len = css.length;
  while (i < len) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (css[i] === '\\') { i += 2; continue; }
        if (css[i] === quote) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '@') {
      let j = i + 1;
      while (j < len && /[a-zA-Z-]/.test(css[j])) j += 1;
      const name = css.slice(i + 1, j).toLowerCase();
      if (name === atRuleLower) {
        const headerStart = j;
        while (j < len && css[j] !== '{' && css[j] !== ';') j += 1;
        if (css[j] === '{') {
          let depth = 1;
          let k = j + 1;
          while (k < len && depth > 0) {
            const c = css[k];
            if (c === '/' && css[k + 1] === '*') {
              const end = css.indexOf('*/', k + 2);
              k = end < 0 ? len : end + 2;
              continue;
            }
            if (c === '"' || c === "'") {
              const q = c;
              k += 1;
              while (k < len) {
                if (css[k] === '\\') { k += 2; continue; }
                if (css[k] === q) { k += 1; break; }
                k += 1;
              }
              continue;
            }
            if (c === '{') depth += 1;
            else if (c === '}') depth -= 1;
            k += 1;
          }
          if (depth === 0) {
            blocks.push({ prelude: css.slice(headerStart, j).trim(), body: css.slice(j + 1, k - 1) });
            i = k;
            continue;
          }
        }
      }
    }
    i += 1;
  }
  return blocks;
}

function parseCssDeclarations(body) {
  const decls = {};
  const clean = String(body || '').replace(/\/\*[\s\S]*?\*\//g, '');
  let i = 0;
  const len = clean.length;
  while (i < len) {
    while (i < len && (isCssSpace(clean[i]) || clean[i] === ';')) i += 1;
    if (i >= len) break;
    const colon = clean.indexOf(':', i);
    if (colon < 0) break;
    const prop = clean.slice(i, colon).trim().toLowerCase();
    let j = colon + 1;
    let depth = 0;
    let quote = null;
    while (j < len) {
      const c = clean[j];
      if (quote) {
        if (c === '\\') { j += 2; continue; }
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '(') {
        depth += 1;
      } else if (c === ')') {
        if (depth > 0) depth -= 1;
      } else if (c === ';' && depth === 0) {
        break;
      }
      j += 1;
    }
    const val = clean.slice(colon + 1, j).replace(/\s*!important\s*$/i, '').trim();
    if (prop && val) decls[prop] = val;
    i = j + 1;
  }
  return decls;
}

function parseCssUrls(rawValue) {
  const urls = [];
  if (typeof rawValue !== 'string') return urls;
  const re = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi;
  let m;
  while ((m = re.exec(rawValue)) !== null) {
    const u = m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]);
    if (typeof u === 'string' && u.trim() !== '') urls.push(u.trim());
  }
  return urls;
}

function fontUrlFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const candidates = ['url', 'src', 'href', 'file', 'path'];
  for (const key of candidates) {
    const val = safeGet(entry, key);
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return null;
}

function resolveFontUrl(rawUrl, baseUrl) {
  if (typeof rawUrl !== 'string') return null;
  const target = rawUrl.trim();
  if (!target) return null;
  if (target.slice(0, 5).toLowerCase() === 'data:') return target;
  const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  // Without a base there is nothing to resolve against: keep relative
  // references verbatim for the fetcher instead of rebasing them onto the
  // origin root (M1291: `assets/icon.png` / `../fonts/x.woff2` must not
  // become wrong absolute paths).
  if (base === '') return target;
  let rewritten = target;
  if (!rewritten.startsWith('/') && !rewritten.startsWith('//') && !URL_SCHEME_RE.test(rewritten) && /[/\\]/.test(rewritten) === false && /\.(ttf|otf|ttc|woff2?)(?:[?#]|$)/i.test(rewritten)) {
    rewritten = `/fonts/${rewritten}`;
  }
  try {
    return resolveUrl(rewritten, base) || target;
  } catch {
    return target;
  }
}

/**
 * Extract `@font-face` descriptors from CSS text(s). Relative `url(...)` sources
 * are resolved against `baseUrl` when given. Never throws.
 */
export function collectFontFaceRules(cssInput, baseUrl) {
  const out = [];
  const texts = Array.isArray(cssInput) ? cssInput : [cssInput];
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    for (const block of extractBalancedBlocks(text, 'font-face')) {
      const decls = parseCssDeclarations(block.body);
      const families = parseFontFamilyList(decls['font-family'] || '');
      const urls = parseCssUrls(decls.src || '');
      if (families.length === 0 || urls.length === 0) continue;
      for (const family of families) {
        out.push({
          family,
          src: urls[0],
          url: resolveFontUrl(urls[0], baseUrl) || urls[0],
          urls: urls.map((u) => resolveFontUrl(u, baseUrl) || u),
          weight: normalizeWeightDescriptor(decls['font-weight']),
          weightRange: decls['font-weight'],
          style: normalizeStyleDescriptor(decls['font-style']),
          unicodeRange: decls['unicode-range'] || undefined,
          required: false,
        });
      }
    }
  }
  return out;
}

function faceFamilyOf(entry) {
  const fam = safeGet(entry, 'family') ?? safeGet(entry, 'fontFamily') ?? safeGet(entry, 'name');
  if (typeof fam !== 'string') return '';
  const names = parseFontFamilyList(fam);
  return names.length > 0 ? names[0] : fam.trim();
}

/**
 * Filter face descriptors by `options.usedFamilies` (or `families` / `filter`)
 * and `options.skipUnreferenced` (derives families from `doc` when given).
 * Faces with no family descriptor are kept unless `skipUnreferenced` explicitly
 * rejects them via a custom `filter`. Never mutates input, never throws.
 */
export function filterFontFaceDescriptors(entries, options = {}) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  const opts = isObjectLike(options) ? options : {};
  let usedSpec = safeGet(opts, 'usedFamilies');
  if (usedSpec === undefined || usedSpec === null) usedSpec = safeGet(opts, 'families');
  if (typeof usedSpec === 'string' && usedSpec.trim().toLowerCase() === 'auto') usedSpec = null;
  const skipFlag = safeGet(opts, 'skipUnreferenced') === true
    || safeGet(opts, 'referencedOnly') === true
    || safeGet(opts, 'lazy') === true;
  if ((usedSpec === undefined || usedSpec === null) && skipFlag) {
    const docLike = safeGet(opts, 'doc') || safeGet(opts, 'document') || safeGet(opts, 'root') || safeGet(opts, 'realDocument');
    if (docLike) {
      // A doc was inspected: even an empty derived list is authoritative
      // (e.g. generic-only text needs zero custom font files).
      usedSpec = collectUsedFontFamilies(docLike, opts);
    }
  }

  let familySet = null;
  let usedProvided = false;
  if (usedSpec !== undefined && usedSpec !== null) {
    familySet = normalizeFamilySet(usedSpec);
    usedProvided = true;
  }

  const filterOpt = safeGet(opts, 'filter');
  const filterFn = typeof filterOpt === 'function' ? filterOpt : null;
  const filterRe = filterOpt instanceof RegExp ? filterOpt : null;
  const filterSet = (Array.isArray(filterOpt) || (filterOpt instanceof Set)) ? normalizeFamilySet(filterOpt) : null;

  if (!usedProvided && !filterFn && !filterRe && !filterSet) return list;
  if (familySet && familySet.size === 0 && !skipFlag && !filterFn && !filterRe && !filterSet) {
    // An empty usedFamilies list with skipUnreferenced not set is treated as
    // "usage unknown" so callers never accidentally starve all fonts.
    return list;
  }

  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const family = faceFamilyOf(entry);
    const key = normalizeFamilyKey(family);
    let keep = true;
    if (familySet && familySet.size > 0) keep = familySet.has(key);
    else if (familySet && familySet.size === 0 && skipFlag) keep = false;
    if (keep && filterSet) keep = filterSet.has(key);
    if (keep && filterRe) {
      try { filterRe.lastIndex = 0; keep = filterRe.test(family) || filterRe.test(safeString(fontUrlFromEntry(entry), '')); } catch { keep = false; }
    }
    if (keep && filterFn) {
      try { keep = Boolean(filterFn(entry, i)); } catch { keep = false; }
    }
    if (keep) out.push(entry);
  }
  return out;
}

function bytesOfDescriptor(entry) {
  const raw = safeGet(entry, 'bytes') ?? safeGet(entry, 'fontBytes') ?? safeGet(entry, 'data');
  if (raw === undefined || raw === null) return null;
  const copy = copyToUint8Array(raw);
  return copy && copy.byteLength > 0 ? copy : null;
}

const byteCachesByFetcher = new WeakMap();
const boundEnvFetchByEnv = new WeakMap();
const MAX_CACHED_FONT_URLS = 64;

function envFetchGetter(env) {
  if (!isObjectLike(env) || typeof safeGet(env, 'fetch') !== 'function') return null;
  let fn = boundEnvFetchByEnv.get(env);
  if (!fn) {
    fn = (url) => safeGet(env, 'fetch').call(env, url);
    try { boundEnvFetchByEnv.set(env, fn); } catch { /* ignore */ }
  }
  return fn;
}

function cacheBucketFor(fetchKey) {
  if (!fetchKey || (typeof fetchKey !== 'function' && typeof fetchKey !== 'object')) return null;
  let bucket = byteCachesByFetcher.get(fetchKey);
  if (!bucket) {
    bucket = new Map();
    byteCachesByFetcher.set(fetchKey, bucket);
  }
  return bucket;
}

function rememberBytes(bucket, url, bytes) {
  if (!bucket) return;
  if (bucket.has(url)) bucket.delete(url);
  bucket.set(url, bytes);
  while (bucket.size > MAX_CACHED_FONT_URLS) {
    const oldest = bucket.keys().next().value;
    bucket.delete(oldest);
  }
}

function attachBatchMetadata(array, meta) {
  const props = {
    faces: array,
    skipped: meta.skipped || [],
    errors: meta.errors || [],
    failed: meta.failed || 0,
    loaded: array.length,
    requested: meta.requested || 0,
    files: meta.files || 0,
    bytesFetched: meta.bytesFetched || 0,
    enabled: meta.enabled !== false,
    manifestUrl: meta.manifestUrl || null,
  };
  for (const [key, value] of Object.entries(props)) {
    try {
      Object.defineProperty(array, key, { value, enumerable: false, configurable: true, writable: true });
    } catch { /* ignore */ }
  }
  return array;
}

function normalizeFontSourceInput(source, options) {
  const extra = isObjectLike(options) ? options : {};
  let sourceSpec = source;
  let opts = extra;
  if (arguments.length < 2 || options === undefined) {
    if (isObjectLike(source) && !Array.isArray(source)) {
      const looksLikeOptions = source.manifestUrl !== undefined
        || source.entries !== undefined
        || source.fontFaces !== undefined
        || source.fonts !== undefined
        || source.faces !== undefined
        || source.fetch !== undefined
        || source.fetchBytes !== undefined
        || source.fetchText !== undefined
        || source.env !== undefined
        || source.usedFamilies !== undefined
        || source.skipUnreferenced !== undefined
        || source.lazy !== undefined
        || source.concurrency !== undefined
        || source.required !== undefined
        || source.maxBytes !== undefined
        || source.maxFontBytes !== undefined;
      if (looksLikeOptions) {
        opts = source;
        sourceSpec = source.entries ?? source.fontFaces ?? source.faces ?? source.fonts
          ?? (source.manifestUrl !== undefined ? source.manifestUrl : null);
      }
    }
  }
  return { sourceSpec, opts };
}

function fontMetaMaxBytes(meta) {
  if (!isObjectLike(meta)) return null;
  let found = null;
  for (const key of ['maxBytes', 'maxFontBytes']) {
    const v = positiveLimit(safeGet(meta, key));
    if (v !== null) found = found === null ? v : Math.min(found, v);
  }
  return found;
}

function fontEffectiveMaxBytes(meta, opts, fallback) {
  let found = fontMetaMaxBytes(meta);
  for (const source of [opts]) {
    for (const key of ['maxBytes', 'maxFontBytes']) {
      const v = positiveLimit(safeGet(source, key));
      if (v !== null) found = found === null ? v : Math.min(found, v);
    }
  }
  if (found === null) found = fallback;
  return found;
}

function assertFontWithinLimit(bytes, url, maxBytes) {
  assertWithinByteLimit(bytes && bytes.byteLength, url, maxBytes);
  return bytes;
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

// M1291: readiness budgets use real host timers, mirroring
// images.mjs `raceLegTimeout` / boot's decode race — an injected virtual
// clock could stall while media is gated, defeating the bound exactly when
// needed. A host without timers simply gets no timeout bound.
function scheduleBoundTimer(callback, timeoutMs) {
  try {
    const timer = HOST_GLOBAL.setTimeout(callback, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  } catch {
    return null;
  }
}

function cancelBoundTimer(timer) {
  if (timer === null || timer === undefined) return;
  try { HOST_GLOBAL.clearTimeout(timer); } catch { /* ignore */ }
}

function batchTimeoutMs(opts) {
  const explicit = safeGet(opts, 'timeoutMs');
  if (explicit !== undefined && explicit !== null) return positiveLimit(explicit);
  const alias = safeGet(opts, 'readyTimeoutMs');
  return alias !== undefined && alias !== null ? positiveLimit(alias) : null;
}

function raceWithTimeout(promise, timeoutMs, url) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = scheduleBoundTimer(() => {
      const ageHint = timeoutMs === null ? '' : ` after ${timeoutMs}ms`;
      resolve({ timedOut: true, error: makeResourceError('RESOURCE_TIMEOUT', `resource load timed out${ageHint} for ${url}`, { url }) });
    }, timeoutMs);
  });
  Promise.resolve(promise).then(
    () => cancelBoundTimer(timer),
    () => cancelBoundTimer(timer),
  );
  return Promise.race([
    Promise.resolve(promise).then(
      (value) => ({ timedOut: false, value }),
      (error) => ({ timedOut: false, error }),
    ),
    timeout,
  ]);
}

async function fetchFontBytesShared(url, meta, opts, dedupState) {
  const callerMax = fontEffectiveMaxBytes(meta, opts, DEFAULT_MAX_FONT_BYTES);
  const useCache = safeGet(opts, 'cache') !== false;
  const fetchBytesFn = typeof safeGet(opts, 'fetchBytes') === 'function' ? safeGet(opts, 'fetchBytes') : null;
  const fetchFn = typeof safeGet(opts, 'fetch') === 'function' ? safeGet(opts, 'fetch') : envFetchGetter(safeGet(opts, 'env'));
  const fetchTextFn = typeof safeGet(opts, 'fetchText') === 'function' ? safeGet(opts, 'fetchText') : null;
  const rawEnvFetch = isObjectLike(safeGet(opts, 'env')) && typeof safeGet(safeGet(opts, 'env'), 'fetch') === 'function'
    ? safeGet(safeGet(opts, 'env'), 'fetch')
    : null;
  const fetchKey = fetchBytesFn || (typeof safeGet(opts, 'fetch') === 'function' ? safeGet(opts, 'fetch') : null) || rawEnvFetch || fetchTextFn || opts;
  const explicitBucket = safeGet(opts, '__byteCache');
  const bucket = useCache ? (explicitBucket || cacheBucketFor(fetchKey)) : null;

  if (dedupState && dedupState.bytePromises.has(url)) {
    // Shared in-flight fetch: `maxBytes` is enforced per caller against the
    // shared bytes (M1291), so a strict first caller must not poison a
    // looser sibling with its own limit (the raw fetch below is cached
    // under no limit at all).
    return dedupState.bytePromises.get(url).then((bytes) => assertFontWithinLimit(bytes, url, callerMax));
  }
  if (bucket && bucket.has(url)) {
    return Promise.resolve(assertFontWithinLimit(bucket.get(url), url, callerMax));
  }

  // Defer fetcher invocation by one microtask so the in-flight entry is placed
  // into `bytePromises` synchronously before any sibling worker can check it.
  // The shared fetch is byte-limit-agnostic: each caller re-checks its own
  // cap against the result (M1291), so whichever sibling starts the fetch
  // cannot impose its stricter limit on the rest of the dedup group.
  const pending = Promise.resolve().then(async () => {
    let value;
    if (fetchBytesFn) {
      value = await fetchBytesFn(url, meta);
    } else if (fetchFn) {
      value = await fetchFn(url);
    } else if (fetchTextFn) {
      value = await fetchTextFn(url);
    } else {
      throw makeResourceError('RESOURCE_FETCH_FAILED', `no fetch loader available for ${url}`, { url });
    }
    if (typeof value === 'string') {
      throw makeResourceError('RESOURCE_INVALID_PAYLOAD', `font fetch returned text string instead of bytes for ${url}`, { url });
    }
    const bytes = await responseToBytes(value, url, null);
    if (bytes.byteLength === 0) {
      throw makeResourceError('RESOURCE_INVALID_PAYLOAD', `empty font payload for ${url}`, { url });
    }
    return bytes;
  });

  if (dedupState) {
    dedupState.bytePromises.set(url, pending);
    const cleanup = () => {
      if (dedupState.bytePromises.get(url) === pending) dedupState.bytePromises.delete(url);
    };
    pending.then(cleanup, cleanup);
  }
  pending.then(
    (bytes) => { rememberBytes(bucket, url, bytes); },
    () => { if (bucket && bucket.has(url)) bucket.delete(url); },
  );
  // The originating caller applies its own cap against the shared bytes;
  // siblings arriving through the dedup map above re-check independently.
  return pending.then((bytes) => assertFontWithinLimit(bytes, url, callerMax));
}

/**
 * Load font face descriptors (or a manifest URL / `{ fonts: [...] }` manifest
 * object) into `fontFaces`-compatible `{ family, bytes, weight, style, faceIndex }`
 * records. An array of bare URL strings is NOT accepted as descriptors
 * (each string entry is reported `invalid-entry`); pass `{ family, url }`
 * descriptors or a manifest URL instead.
 *
 * A descriptor with neither inline `bytes` nor any URL field (`url`/`src`/
 * `href`/`file`/`path` per `fontUrlFromEntry`) is reported `missing-source`
 * (never fetched). Relative descriptor URLs resolve against
 * `options.baseUrl` via `resolveUrl`; without a base they stay verbatim.
 * `options.timeoutMs` / `options.readyTimeoutMs` optionally race the whole
 * batch (M1291) and — once the budget expires — fail open into the usual
 * `.skipped`/`.errors` shape (reason `fetch-failed`, `RESOURCE_TIMEOUT`)
 * instead of hanging readiness forever; `required: true` still fails closed
 * by rejecting with `RESOURCE_TIMEOUT`. An abandoned in-flight fetch may
 * settle later without unhandled rejection (its bytes are not delivered).
 *
 * Safe defaults without caller plumbing:
 *  - bounded-concurrency parallel fetches (default concurrency 6);
 *  - per-URL in-flight + sequential success dedup (failures are never cached,
 *    so later calls retry); each face receives its own non-shared bytes;
 *  - optional faces fail open (recorded in `.skipped` / `.errors`, never reject
 *    the batch); `required: true` on a descriptor (or `options.required: true`)
 *    fails closed by rejecting with the underlying error after in-flight work
 *    settles;
 *  - non-ok HTTP responses and payloads exceeding `maxBytes` fail closed per
 *    `responseFailure` / `RESOURCE_TOO_LARGE` convention;
 *  - additive `usedFamilies` / `filter` / `skipUnreferenced` filtering.
 *
 * The returned value is an Array of face objects with non-enumerable `.faces`
 * (self), `.skipped`, `.errors`, `.failed`, `.requested`, `.loaded`, `.files`,
 * `.bytesFetched`, `.manifestUrl` metadata so array consumers and report
 * consumers both work directly.
 */
export async function loadFontFaces(source, options = undefined) {
  const { sourceSpec, opts } = normalizeFontSourceInput(source, options);
  const concurrencyRaw = Number(safeGet(opts, 'concurrency'));
  const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1
    ? Math.min(Math.floor(concurrencyRaw), 128)
    : DEFAULT_RESOURCE_CONCURRENCY;
  const requiredAll = safeGet(opts, 'required') === true || safeGet(opts, 'failClosed') === true;
  const baseUrl = safeGet(opts, 'baseUrl');
  const dedupState = { bytePromises: new Map() };
  const skipped = [];
  const errors = [];

  let manifestUrl = null;
  let entries = [];
  let manifestEnabled = true;

  if (typeof sourceSpec === 'string') {
    manifestUrl = sourceSpec.trim();
    if (typeof baseUrl === 'string' && baseUrl.trim() !== '') {
      try { manifestUrl = resolveUrl(manifestUrl, baseUrl.trim()); } catch { /* keep raw */ }
    }
    try {
      const rawFetch = typeof safeGet(opts, 'fetch') === 'function'
        ? safeGet(opts, 'fetch')
        : (safeGet(opts, 'env') && typeof safeGet(safeGet(opts, 'env'), 'fetch') === 'function'
          ? safeGet(safeGet(opts, 'env'), 'fetch').bind(safeGet(opts, 'env'))
          : null);
      const fetchTextFn = typeof safeGet(opts, 'fetchText') === 'function' ? safeGet(opts, 'fetchText') : null;
      const fetchBytesFn = typeof safeGet(opts, 'fetchBytes') === 'function' ? safeGet(opts, 'fetchBytes') : null;
      let text = null;
      if (fetchTextFn) {
        text = await fetchTextFn(manifestUrl);
      } else {
        const res = rawFetch ? await rawFetch(manifestUrl) : (fetchBytesFn ? await fetchBytesFn(manifestUrl) : null);
        if (isResponseLike(res)) {
          const failure = responseFailure(res, manifestUrl);
          if (failure) throw failure;
          if (typeof res.text === 'function') text = await res.text();
          else {
            const buf = await responseToBytes(res, manifestUrl, positiveLimit(safeGet(opts, 'maxManifestBytes')) || 16 * 1024 * 1024);
            text = bytesToText(buf);
          }
        } else if (isBytesLike(res)) {
          text = bytesToText(copyToUint8Array(res));
        } else if (typeof res === 'string') {
          text = res;
        }
      }
      const parsed = typeof text === 'string' ? JSON.parse(text) : text;
      if (Array.isArray(parsed)) entries = parsed;
      else if (parsed && Array.isArray(parsed.fonts)) entries = parsed.fonts;
      else if (parsed && Array.isArray(parsed.faces)) entries = parsed.faces;
      else throw new Error('font manifest has no fonts array');
    } catch (err) {
      if (requiredAll) throw err;
      skipped.push({ index: -1, reason: 'manifest-failed', error: err, message: safeString(safeGet(err, 'message'), '') });
      errors.push(err);
      manifestEnabled = false;
      return attachBatchMetadata([], { skipped, errors, failed: 1, requested: 0, enabled: false, manifestUrl });
    }
  } else if (Array.isArray(sourceSpec)) {
    entries = sourceSpec;
  } else if (sourceSpec && typeof sourceSpec === 'object') {
    if (Array.isArray(sourceSpec.fonts)) entries = sourceSpec.fonts;
    else if (Array.isArray(sourceSpec.faces)) entries = sourceSpec.faces;
    else if (Array.isArray(sourceSpec.entries)) entries = sourceSpec.entries;
  } else if (sourceSpec !== undefined && sourceSpec !== null) {
    entries = [sourceSpec];
  }

  const totalEntries = entries.length;
  const indexedEntries = entries.map((entry, index) => ({ entry, index, family: faceFamilyOf(entry) }));
  const callerFilter = opts.filter;
  const wrappedFilter = typeof callerFilter === 'function'
    ? (_wrapped, position) => callerFilter(indexedEntries[position].entry, indexedEntries[position].index)
    : callerFilter;
  const filteredPairs = filterFontFaceDescriptors(indexedEntries, {
    usedFamilies: opts.usedFamilies,
    families: opts.families,
    skipUnreferenced: opts.skipUnreferenced,
    referencedOnly: opts.referencedOnly,
    lazy: opts.lazy,
    doc: opts.doc,
    document: opts.document,
    root: opts.root,
    realDocument: opts.realDocument,
    sideTables: opts.sideTables,
    resolveStyle: opts.resolveStyle,
    getStyle: opts.getStyle,
    resolveFontFamily: opts.resolveFontFamily,
    filter: wrappedFilter,
  });
  const keptSet = new Set(filteredPairs.map((p) => p.index));
  const skipFlag = opts.skipUnreferenced === true || opts.referencedOnly === true || opts.lazy === true;
  const hasUsedSpec = opts.usedFamilies !== undefined && opts.usedFamilies !== null
    || opts.families !== undefined && opts.families !== null
    || skipFlag && Boolean(opts.doc || opts.document || opts.root || opts.realDocument);
  const filterOnlyReason = hasUsedSpec ? 'unreferenced-family' : 'filtered-out';
  for (let i = 0; i < entries.length; i += 1) {
    if (!keptSet.has(i)) {
      skipped.push({ index: i, family: faceFamilyOf(entries[i]) || null, reason: hasUsedSpec || skipFlag ? filterOnlyReason : 'filtered-out' });
    }
  }

  const loadedByIndex = new Map();
  const skippedLocal = [];
  const errorsLocal = [];
  const bytesPerUrl = new Map();
  const fetchedUrls = new Set();

  await mapWithConcurrency(filteredPairs, async (pair) => {
    const { entry, index } = pair;
    const position = index;
    const family = faceFamilyOf(entry);
    const required = requiredAll || safeGet(entry, 'required') === true;
    const failOne = (err, reason) => {
      if (required) throw err;
      skippedLocal.push({ index, family: family || null, reason, error: err, message: safeString(safeGet(err, 'message'), '') });
      errorsLocal.push(err);
      return null;
    };

    if (!entry || typeof entry !== 'object') {
      return failOne(makeResourceError('RESOURCE_INVALID_PAYLOAD', `invalid font face descriptor at index ${position}`), 'invalid-entry');
    }
    if (!family) {
      return failOne(makeResourceError('RESOURCE_INVALID_PAYLOAD', `font face descriptor missing family at index ${position}`), 'invalid-entry');
    }

    let bytes = bytesOfDescriptor(entry);
    const rawUrl = fontUrlFromEntry(entry);
    const resolvedUrl = rawUrl ? resolveFontUrl(rawUrl, baseUrl) : null;

    if (!bytes) {
      if (!resolvedUrl) {
        return failOne(makeResourceError('RESOURCE_INVALID_PAYLOAD', `font face "${family}" has neither bytes nor url`), 'missing-source');
      }
      const timeoutMs = batchTimeoutMs(opts);
      try {
        const fetched = timeoutMs !== null
          ? await raceWithTimeout(fetchFontBytesShared(resolvedUrl, entry, opts, dedupState), timeoutMs, resolvedUrl)
          : { timedOut: false, value: await fetchFontBytesShared(resolvedUrl, entry, opts, dedupState) };
        if (fetched.timedOut) {
          return failOne(fetched.error, 'fetch-failed');
        }
        if (fetched.error) throw fetched.error;
        bytes = fetched.value;
      } catch (err) {
        return failOne(err, safeGet(err, 'code') === 'RESOURCE_TOO_LARGE' ? 'too-large' : 'fetch-failed');
      }
      if (!bytesPerUrl.has(resolvedUrl)) bytesPerUrl.set(resolvedUrl, bytes.byteLength);
      fetchedUrls.add(resolvedUrl);
    }

    const rawWeight = safeGet(entry, 'weight') ?? safeGet(entry, 'fontWeight');
    const faceIndexRaw = Number(safeGet(entry, 'faceIndex') ?? safeGet(entry, 'index'));
    const face = {
      family,
      bytes: new Uint8Array(bytes),
      weight: normalizeWeightDescriptor(rawWeight),
      style: normalizeStyleDescriptor(safeGet(entry, 'style') ?? safeGet(entry, 'fontStyle')),
      faceIndex: Number.isInteger(faceIndexRaw) && faceIndexRaw >= 0 ? faceIndexRaw : 0,
    };
    const unicodeRange = safeGet(entry, 'unicodeRange') ?? safeGet(entry, 'unicode-range');
    if (unicodeRange !== undefined && unicodeRange !== null) face.unicodeRange = unicodeRange;
    const stretch = safeGet(entry, 'stretch');
    if (stretch !== undefined && stretch !== null) face.stretch = stretch;
    if (resolvedUrl) face.url = resolvedUrl;
    loadedByIndex.set(index, face);
    return face;
  }, { concurrency, required: true });

  let bytesFetched = 0;
  for (const size of bytesPerUrl.values()) bytesFetched += size;

  skipped.push(...skippedLocal);
  // Keep `.errors` in descriptor order so `errors[i]` lines up with the
  // i-th failed entry of the index-sorted `.skipped` list below.
  skippedLocal.sort((a, b) => (a.index || 0) - (b.index || 0));
  errors.push(...skippedLocal.map((entry) => entry.error).filter((err) => err !== undefined));
  const orderedFaces = [];
  for (const pair of filteredPairs) {
    const face = loadedByIndex.get(pair.index);
    if (face) orderedFaces.push(face);
  }
  skipped.sort((a, b) => (a.index || 0) - (b.index || 0));

  const result = attachBatchMetadata(orderedFaces, {
    skipped,
    errors,
    failed: skipped.filter((s) => s.reason !== 'unreferenced-family' && s.reason !== 'filtered-out').length,
    requested: totalEntries,
    files: fetchedUrls.size,
    bytesFetched,
    enabled: manifestEnabled,
    manifestUrl,
  });
  return result;
}

export const loadFontFaceManifest = loadFontFaces;

/**
 * Load image (or generic binary) URLs with bounded concurrency, per-URL dedup
 * and optional per-item failure isolation. Returns an Array of
 * `{ url, bytes, ok: true, index }` in input order (failures omitted unless
 * `options.settle === true`, which emits `{ url, ok: false, error, index }`);
 * throws on failure when `options.required === true`,
 * `options.failClosed === true`, a source item is `required: true`, or
 * `options.settle === false`.
 *
 * Relative URLs resolve against `options.baseUrl` (M1291); without a base
 * they stay verbatim. `options.timeoutMs` (alias `readyTimeoutMs`) races
 * each item and, on expiry, fails that item open (`RESOURCE_TIMEOUT`) into
 * the usual per-item result instead of hanging readiness forever;
 * `required` items still throw. An abandoned fetch may settle later without
 * unhandled rejection (its bytes are not delivered).
 */
export async function loadImageBatch(sources, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const list = Array.isArray(sources) ? sources : [];
  const concurrencyRaw = Number(safeGet(opts, 'concurrency'));
  const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1
    ? Math.min(Math.floor(concurrencyRaw), 128)
    : DEFAULT_RESOURCE_CONCURRENCY;
  const requiredAll = safeGet(opts, 'required') === true || safeGet(opts, 'failClosed') === true;
  const baseUrl = safeGet(opts, 'baseUrl');
  const dedupState = { bytePromises: new Map() };
  const results = new Array(list.length);
  await mapWithConcurrency(list.map((src, index) => ({ src, index })), async ({ src, index }) => {
    const rawUrl = typeof src === 'string' ? src : fontUrlFromEntry(src);
    const url = rawUrl ? resolveFontUrl(rawUrl, baseUrl) : null;
    try {
      if (!url) throw makeResourceError('RESOURCE_INVALID_PAYLOAD', `image source at index ${index} has no URL`);
      const timeoutMs = batchTimeoutMs(opts);
      const fetched = timeoutMs !== null
        ? await raceWithTimeout(fetchFontBytesShared(url, src, opts, dedupState), timeoutMs, url)
        : { timedOut: false, value: await fetchFontBytesShared(url, src, opts, dedupState) };
      if (fetched.timedOut) throw fetched.error;
      if (fetched.error) throw fetched.error;
      results[index] = { url, src, index, ok: true, bytes: new Uint8Array(fetched.value) };
    } catch (err) {
      const itemRequired = requiredAll || (src && typeof src === 'object' && safeGet(src, 'required') === true);
      if (itemRequired || safeGet(opts, 'settle') === false) throw err;
      results[index] = { url, src, index, ok: false, error: err };
    }
    return results[index];
  }, { concurrency, required: true });
  if (safeGet(opts, 'settle') !== true) return results.filter((r) => r && r.ok);
  return results;
}

/**
 * Stateful font-face loader sharing per-loader caching and exposing an explicit
 * `clearCache()` for tests / host font lifecycle resets.
 */
export function createFontFaceLoader(options = {}) {
  const opts = isObjectLike(options) ? { ...options } : {};
  const ownerCache = new Map();
  const callOpts = (callOptions) => ({
    ...opts,
    ...(isObjectLike(callOptions) ? callOptions : {}),
    __byteCache: ownerCache,
  });
  return {
    loadFontFaces(source, callOptions) {
      return loadFontFaces(source, callOpts(callOptions));
    },
    load(source, callOptions) {
      return loadFontFaces(source, callOpts(callOptions));
    },
    loadManifest(manifestUrl, callOptions) {
      return loadFontFaces(manifestUrl, callOpts(callOptions));
    },
    clearCache() {
      ownerCache.clear();
      return { cleared: true, cachedUrls: 0 };
    },
    getStats() {
      return { cachedUrls: ownerCache.size };
    },
  };
}

/** Find the first `<base href>` in document order and resolve it against the page URL. */
export function resolveDocumentBaseUrl(doc, pageBaseUrl) {
  const base = typeof pageBaseUrl === 'string' && pageBaseUrl.length > 0 ? pageBaseUrl : defaultBaseHref();
  if (!doc) return resolveUrl('', base) || base;
  // M44 cold-start: single-pass collection scan (see scanBootCollectionNodes).
  const scanned = scanBootCollectionNodes(doc);
  if (scanned) {
    const foundHref = firstBaseHrefOf(scanned.bases);
    // Legacy propagation preserved: an unresolvable <base href> yields null
    // here (resolveUrl returns null) rather than silently falling back to
    // the page base (M44 r2 / P2-2).
    return foundHref === null ? base : resolveUrl(foundHref, base);
  }
  let found = null;
  const visit = (node) => {
    if (found !== null || !node) return false;
    if (node.nodeType === 1 && tagLowerOf(node) === 'base') {
      const href = attrOf(node, 'href');
      if (href !== null && href.trim() !== '') {
        found = href.trim();
        return false;
      }
    }
    return true;
  };
  const walk = (node) => {
    if (!node || visit(node) === false) return;
    const kids = node.childNodes;
    if (kids && kids.length) for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
  };
  walk(doc);
  if (found === null) return base;
  return resolveUrl(found, base);
}

export function walkDocumentOrder(root, visit) {
  if (!root) return;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (visit(node) === false) continue;
    const kids = node.childNodes;
    if (kids && kids.length) {
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
  }
}

// Single forward pass collecting `<base>`/`<style>`/`<link>` elements in
// document order (M44 cold-start). One recursive traversal (cheaper than the
// stack walk's push/pop churn and repeated full-tree tag scans) replaces the
// two walks `collectCssSources` used to pay: `resolveDocumentBaseUrl` (whole
// tree when no `<base>` exists) plus the CSS walk. Template-content styles
// ARE included (template children ride `childNodes`, exactly like the legacy
// walk), so no correctness fallback is needed. Every collected element is
// stamped with an incrementing walk sequence number (`seq`) so
// `collectCssSources` can merge the per-tag lists by walk order in O(1) per
// step: template fragments sort at their `<template>` position, matching the
// legacy single walk exactly (an ancestor `parentNode` comparison cannot
// order template children, whose `#fragment` parent chain is disconnected).
// Returns null for duck-typed docs without a `childNodes` tree so callers
// keep their legacy paths.
function scanBootCollectionNodes(doc) {
  if (!doc || !doc.childNodes) return null;
  const bases = [];
  const styles = [];
  const links = [];
  let seq = 0;
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 1) {
      const tag = tagLowerOf(node);
      if (tag === 'base') bases.push({ node, seq: seq++ });
      else if (tag === 'style') styles.push({ node, seq: seq++ });
      else if (tag === 'link') links.push({ node, seq: seq++ });
    }
    const kids = node.childNodes;
    if (kids && kids.length) {
      for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
    }
  };
  walk(doc);
  return { bases, styles, links };
}

function firstBaseHrefOf(bases) {
  for (let i = 0; i < bases.length; i += 1) {
    const href = attrOf(bases[i].node, 'href');
    if (href !== null && href.trim() !== '') return href.trim();
  }
  return null;
}

/**
 * Collect CSS sources in document order.
 * @returns {Array<{kind:'inline', text:string, index:number}|{kind:'external', href:string, url:string, media:string|null, index:number}>}
 */
export function collectCssSources(doc, pageBaseUrl) {
  // M44 cold-start: one collection scan resolves the document base and lists
  // style/link elements in document order; merging the two same-tag lists by
  // their walk sequence numbers reproduces the legacy single-walk order (and
  // the legacy `index` numbering, which counts only kept sources) without a
  // second walk. Duck-typed docs without a `childNodes` tree keep the legacy
  // walk below.
  const scanned = scanBootCollectionNodes(doc);
  if (scanned) {
    const pageBase = typeof pageBaseUrl === 'string' && pageBaseUrl.length > 0 ? pageBaseUrl : defaultBaseHref();
    const foundHref = firstBaseHrefOf(scanned.bases);
    // Legacy propagation preserved (M44 r2 / P2-2): when the winning
    // <base href> is unresolvable, `resolveDocumentBaseUrl` returns null and
    // external hrefs resolve against that null (resolveUrl then falls back
    // to its own default base internally), exactly like the legacy walk.
    const base = foundHref === null ? pageBase : resolveUrl(foundHref, pageBase);
    const sources = [];
    let index = 0;
    let si = 0;
    let li = 0;
    const { styles, links } = scanned;
    while (si < styles.length || li < links.length) {
      const styleEntry = si < styles.length ? styles[si] : null;
      const linkEntry = li < links.length ? links[li] : null;
      if (linkEntry === null || (styleEntry !== null && styleEntry.seq < linkEntry.seq)) {
        si += 1;
        const style = styleEntry.node;
        const text = typeof style.textContent === 'string' ? style.textContent : '';
        sources.push({ kind: 'inline', index, text, media: attrOf(style, 'media') });
        index += 1;
      } else {
        li += 1;
        const link = linkEntry.node;
        const rel = (attrOf(link, 'rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
        if (!rel.includes('stylesheet')) continue;
        if (attrOf(link, 'disabled') !== null) continue;
        const rawHref = attrOf(link, 'href');
        if (rawHref === null || rawHref.trim() === '') continue;
        const href = rawHref.trim();
        sources.push({
          kind: 'external',
          index,
          href,
          url: resolveUrl(href, base),
          media: attrOf(link, 'media'),
        });
        index += 1;
      }
    }
    return sources;
  }
  const base = resolveDocumentBaseUrl(doc, pageBaseUrl);
  const sources = [];
  let index = 0;
  walkDocumentOrder(doc, (node) => {
    if (!node || node.nodeType !== 1) return true;
    const tag = tagLowerOf(node);
    if (tag === 'style') {
      const text = typeof node.textContent === 'string' ? node.textContent : '';
      sources.push({ kind: 'inline', index, text, media: attrOf(node, 'media') });
      index += 1;
      return false;
    }
    if (tag === 'link') {
      const rel = (attrOf(node, 'rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!rel.includes('stylesheet')) return false;
      if (attrOf(node, 'disabled') !== null) return false;
      const rawHref = attrOf(node, 'href');
      if (rawHref === null || rawHref.trim() === '') return false;
      const href = rawHref.trim();
      sources.push({
        kind: 'external',
        index,
        href,
        url: resolveUrl(href, base),
        media: attrOf(node, 'media'),
      });
      index += 1;
    }
    return true;
  });
  return sources;
}

/** Diagnostic list of script elements in document order. */
export function collectScriptEntries(doc) {
  const elements = collectScriptElements(doc);
  const out = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    const src = attrOf(el, 'src');
    const type = attrOf(el, 'type');
    const external = src !== null && src.trim() !== '';
    out.push({
      index: i,
      kind: external ? 'external' : 'inline',
      src: external ? src.trim() : null,
      type: type === null ? '' : type,
    });
  }
  return out;
}

const CANVAS_STRUCTURAL_DIRTY_MASK = 16 | 32 | 64; // DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE
const mainCanvasCache = new WeakMap();
const mainCanvasRevisionState = new WeakMap();

function isCanvasElementNode(node) {
  if (!node || node.nodeType !== 1 || tagLowerOf(node) !== 'canvas') return false;
  const rawTag = node.tagName !== undefined && node.tagName !== null ? node.tagName : node.nodeName;
  return String(rawTag || '').toUpperCase() === 'CANVAS';
}

/** All canvas elements in document order. */
export function listCanvasElements(doc) {
  if (!doc || typeof doc !== 'object') return [];
  const root = doc.documentElement || doc;
  if (root && root.childNodes && typeof root.childNodes.length === 'number') {
    try {
      const out = [];
      const stack = [root];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node || typeof node !== 'object') continue;
        if (isCanvasElementNode(node)) out.push(node);
        if (node !== root && node.nodeType === 1 && tagLowerOf(node) === 'template') continue;
        const kids = node.childNodes;
        if (kids && typeof kids.length === 'number') {
          for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
        }
      }
      return out;
    } catch {
      // Fall through to querySelectorAll below.
    }
  }
  if (typeof doc.querySelectorAll !== 'function') return [];
  try {
    return Array.from(doc.querySelectorAll('canvas') || []);
  } catch {
    return [];
  }
}

export function isNodeConnected(node, doc) {
  if (!node || typeof node !== 'object' || !doc) return false;
  try {
    let cur = node;
    let guard = 0;
    while (cur && guard < 10000) {
      if (cur === doc) return true;
      cur = cur.parentNode;
      guard += 1;
    }
  } catch {
    // Fall through to standard isConnected inspection.
  }
  let connectedFlag = false;
  try { connectedFlag = node.isConnected === true; } catch { connectedFlag = false; }
  if (!connectedFlag) return false;
  let owner = null;
  try { owner = node.ownerDocument; } catch { owner = null; }
  if (owner !== null && owner !== undefined) return owner === doc;
  try {
    let root = node;
    let guard = 0;
    while (root.parentNode && guard < 10000) {
      root = root.parentNode;
      guard += 1;
    }
    if (root !== node) {
      if (root === doc) return true;
      if (root.nodeType === 9) return false;
      if (root.host && typeof root.host === 'object') return isNodeConnected(root.host, doc);
    }
  } catch {
    // Ignore malformed parent chains and defer to isConnected.
  }
  return true;
}

function mainCanvasStructuralRevision(doc) {
  let state = mainCanvasRevisionState.get(doc);
  if (state) return state.rev;
  state = { rev: 0 };
  if (typeof doc._recordDirty === 'function') {
    const original = doc._recordDirty;
    try {
      Object.defineProperty(doc, '_recordDirty', {
        configurable: true,
        writable: true,
        enumerable: false,
        value(node, mask) {
          const m = typeof mask === 'number' ? mask : 0;
          if ((m & CANVAS_STRUCTURAL_DIRTY_MASK) !== 0) state.rev += 1;
          return original.call(this, node, mask);
        },
      });
      mainCanvasRevisionState.set(doc, state);
      return state.rev;
    } catch {
      // Try onDirtyBatch below when defineProperty is rejected.
    }
  }
  if (typeof doc.onDirtyBatch === 'function') {
    try {
      doc.onDirtyBatch((records) => {
        if (!Array.isArray(records)) return;
        for (let i = 0; i < records.length; i += 1) {
          const r = records[i];
          const m = r && typeof r.mask === 'number' ? r.mask : 0;
          if ((m & CANVAS_STRUCTURAL_DIRTY_MASK) !== 0) {
            state.rev += 1;
            break;
          }
        }
      });
      mainCanvasRevisionState.set(doc, state);
      return state.rev;
    } catch {
      // Untrackable document: do not cache across calls.
    }
  }
  return -1;
}

/**
 * Resolve the main game canvas: explicit `options.findMainCanvas(doc)`, `canvasId`,
 * `canvasSelector`, then the first canvas element in document order.
 */
export function findMainCanvas(doc, options = {}) {
  if (!doc) return null;
  if (typeof options.findMainCanvas === 'function') {
    try {
      const custom = options.findMainCanvas(doc);
      if (custom && typeof custom === 'object') return custom;
    } catch {
      return null;
    }
  }
  if (typeof options.canvasId === 'string' && options.canvasId.length > 0) {
    const byId = typeof doc.getElementById === 'function' ? doc.getElementById(options.canvasId) : null;
    if (byId && tagLowerOf(byId) === 'canvas') return byId;
  }
  if (typeof options.canvasSelector === 'string' && options.canvasSelector.length > 0) {
    try {
      const found = doc.querySelector(options.canvasSelector);
      if (found && tagLowerOf(found) === 'canvas') return found;
    } catch {
      // Ignore invalid selectors and fall through to the first canvas.
    }
  }
  const hasCustomFallbackOptions =
    (typeof options.findMainCanvas === 'function')
    || (typeof options.canvasId === 'string' && options.canvasId.length > 0)
    || (typeof options.canvasSelector === 'string' && options.canvasSelector.length > 0);
  if (!hasCustomFallbackOptions && (typeof doc === 'object' || typeof doc === 'function')) {
    const rev = mainCanvasStructuralRevision(doc);
    if (rev >= 0) {
      const cached = mainCanvasCache.get(doc);
      if (cached && cached.rev === rev) {
        if (cached.canvas === null) return null;
        if (isCanvasElementNode(cached.canvas) && isNodeConnected(cached.canvas, doc)) return cached.canvas;
      }
      const list = listCanvasElements(doc);
      const canvas = list.length > 0 ? list[0] : null;
      mainCanvasCache.set(doc, { canvas, rev: mainCanvasStructuralRevision(doc) });
      return canvas;
    }
  }
  const list = listCanvasElements(doc);
  return list.length > 0 ? list[0] : null;
}

