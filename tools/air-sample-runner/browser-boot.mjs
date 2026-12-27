/**
 * Browser-side boot for the air sample runner (M553).
 *
 * Runs in a real headless Chrome page served by `serve-sample.mjs`. Builds the real browser
 * environment (document / window / performance / requestAnimationFrame / cancelAnimationFrame /
 * FontFace / fetch / createImageBitmap / ResizeObserver / Blob) from the page globals, fetches
 * the FontShaper wasm from `/crates/...`, then calls `createAirGameBoot` from
 * `/src/air-web-boot/index.mjs` with `baseUrl` pointing at the sample game site
 * (`<origin>/game/<id>/`). The original game page (HTML/CSS/scripts) is fetched through the
 * same origin; its scripts execute inside the virtual document (VirtualDocument + webhost),
 * while the real page document only ever hosts the single AIR screen canvas.
 *
 * Evidence surface: `window.__airSample` is the live sample record
 * `{ ready, error, diagnostics, zeroDom, frameCount, mode, baseUrl, runtimeErrors,
 * runtimeErrorCount, webhostErrorCount, qualityPin, audioRequested, bootOptions }` carrying two methods
 * (`refreshDiagnostics()` re-reads boot diagnostics, runtime error sources and DOM probe,
 * `dispose()` disposes the boot and removes the real-window error listeners); the JSON
 * fields are refreshed as the boot settles and `JSON.stringify(window.__airSample)`
 * serializes only the data fields. `qualityPin` (M738) records the deterministic-capture
 * pin the runner requested (`{ renderScale, autoQuality }`, `null` per unset axis) so the
 * report can state whether the capture ran pinned or at the game's live settings.
 * `audioRequested` (M812) records whether the WebAudio shim was requested for this boot
 * (`true` by the runner default, `false` only on explicit opt-out), and `bootOptions`
 * (M812) records the runner-forwarded boot flags (`{ holdClockWhileMediaGated }`, and
 * `audio` when explicitly set by the caller) so the Node report can attribute a capture.
 * `window.__airSampleProbe()` returns the live page DOM probe (canvas count, visible non-canvas
 * elements) consumed by the Node CDP runner.
 *
 * Script evaluation: `createAirGameBoot` requires an injected evaluator. `evaluateGameScript`
 * compiles each game script with `new Function` (never ambient `eval` on the page global scope)
 * and shadows the standard browser globals as parameters bound to the *virtual* window, so bare
 * `document` / `window` / `location` / timer references inside game code resolve to the virtual
 * host instead of leaking into the real runner page. Standard Web APIs the virtual window does
 * not provide (`fetch`, `Request`, `URL`, `URLSearchParams`, `Headers`, `Response`, `Blob`,
 * `Image`, `getComputedStyle`, `queueMicrotask`, `atob`/`btoa`, event constructors, ...) fall
 * back to the injected ambient page globals instead of being shadowed to `undefined`; `fetch`
 * and `Request` are re-anchored at the game base URL so relative game asset URLs resolve under
 * `/game/<id>/` instead of the real runner page URL (`/runner`), while `fetch(request)` keeps
 * the Request as the fetch input so method/headers/body/credentials are preserved. Timers and
 * DOM remain exclusively virtual. `ResizeObserver` is wrapped virtual-safe (M762): the injected
 * native observer brand-rejects air-vnode virtual elements, so `observe` tries the native
 * observer first and falls back to a virtual subscription (one asynchronous initial entry)
 * instead of aborting the game script at boot. Each script element gets its own function scope (top-level
 * `var`/`let` do not leak between script elements the way a classic browser would share them);
 * bundled single-file games are unaffected.
 *
 * Script/runtime failures fail closed: `scriptErrors` defaults to `'throw'` (the upstream boot
 * default) and even with `'record'` the boot fails when diagnostics report failed scripts or
 * boot errors, so `window.__airSample.ready` is never `true` for a game whose scripts failed.
 * Post-boot runtime failures fail closed too: `boot.webhost.errors` (rAF / timer / interval /
 * lifecycle callbacks), virtual console error entries, listener exceptions routed through the
 * virtual event targets (document / window / element listeners, including `DOMContentLoaded`),
 * and real page window `error` / `unhandledrejection` events are accumulated into
 * `sample.runtimeErrors` (`runtimeErrorCount` / `webhostErrorCount`) and checked before
 * `sample.ready` is set. Each entry is `{ source, phase, message }`; `source` is one of
 * `webhost`, `virtual-console`, `virtual-event`, `virtual-document`, `virtual-window`,
 * `window`, `unhandledrejection`.
 *
 * Browser module: zero `node:` imports, no third-party dependencies. All host capabilities are
 * reached through the injected `globals` object (defaults to `globalThis`) so pure Node tests
 * can drive this module with a fake page.
 */

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';

export const SAMPLE_BROWSER_BOOT_VERSION = 'air-sample-browser-boot/1';
export const SHAPER_WASM_PATH = '/crates/audit-font-shaper/dist/audit_font_shaper.wasm';
export const SYSTEM_FONTS_MANIFEST_PATH = '/fonts/manifest';
export const DEFAULT_SAMPLE_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
export const DEFAULT_MIN_FRAMES = 3;
export const DEFAULT_BOOT_TIMEOUT_MS = 15000;
export const MAX_RUNTIME_ERRORS = 32;

// M738 determinism: the render scales a game may offer in its own settings
// (boxhead video ladder). A runner pin outside the ladder is refused here as
// well as at the runner-page query layer so direct `bootSampleInPage` callers
// cannot upscale past native resolution either.
export const PINNABLE_RENDER_SCALES = Object.freeze([0.5, 0.75, 1]);

function snapPinnableRenderScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const snapped = PINNABLE_RENDER_SCALES.find((s) => Math.abs(s - n) < 1e-9);
  return snapped === undefined ? null : snapped;
}

// Stage canvas ids preferred by `readStageBackingSize` (M738 round 2): a
// game-owned renderer canvas on the real page (`#stage` for boxhead) beats
// the AIR host canvas (`#air-canvas`), whose backing only reflects the
// boot-time screen size. When neither preferred id is sized, the largest
// visible canvas wins; visibility uses the same rect + computed-style check
// as the zero-DOM probe below.
const STAGE_BACKING_CANVAS_IDS = Object.freeze(['stage', 'air-canvas']);

/**
 * Pick the stage canvas for a backing read (shared by `readStageBackingSize`
 * and the zero-DOM probe's `stageBacking`, M738 round 2): preferred id
 * (`#stage`, then `#air-canvas`) with a sized backing, else the largest
 * visible sized canvas, else null. `sized` is `width > 0 && height > 0`.
 */
function pickStageCanvas(canvases, doc) {
  const sized = (c) => c && typeof c.width === 'number' && Number.isFinite(c.width) && c.width > 0
    && typeof c.height === 'number' && Number.isFinite(c.height) && c.height > 0;
  for (const id of STAGE_BACKING_CANVAS_IDS) {
    const found = (canvases || []).find((c) => c && String(c.id) === id && sized(c));
    if (found) return found;
  }
  let best = null;
  for (const canvas of canvases || []) {
    if (!sized(canvas) || !isVisiblyRendered(canvas, doc)) continue;
    if (!best || canvas.width * canvas.height > best.width * best.height) best = canvas;
  }
  return best;
}

/**
 * Live stage backing size read from the real stage canvas (`#stage` when a
 * game-owned renderer canvas exists, else `#air-canvas`, else the largest
 * visible canvas): `{ width, height, clientWidth, clientHeight, canvasId }`
 * with finite-or-null values, or `null` when no canvas exists yet. Unlike the
 * boot's `screenCanvasSize` snapshot (sized once at boot), this reads the
 * canvas's *current* backing store, so a game that resized its stage after
 * boot (boxhead `renderer.setSize` / auto-quality pixel-ratio changes) is
 * reported at the size the screenshot actually captured.
 */
export function readStageBackingSize(documentRef) {
  const doc = documentRef;
  if (!doc || typeof doc.getElementsByTagName !== 'function') return null;
  let canvases = [];
  try {
    canvases = Array.from(doc.getElementsByTagName('canvas') || []);
  } catch {
    return null;
  }
  const canvas = pickStageCanvas(canvases, doc);
  if (!canvas) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  return {
    width: num(canvas.width),
    height: num(canvas.height),
    clientWidth: num(canvas.clientWidth),
    clientHeight: num(canvas.clientHeight),
    canvasId: canvas.id !== undefined && canvas.id !== null && String(canvas.id) !== '' ? String(canvas.id) : null,
  };
}

const SAMPLE_ERROR_CODES = Object.freeze({
  BASE_URL_REQUIRED: 'SAMPLE_BASE_URL_REQUIRED',
  ENV_UNAVAILABLE: 'SAMPLE_ENV_UNAVAILABLE',
  FETCH_UNAVAILABLE: 'SAMPLE_FETCH_UNAVAILABLE',
  SHAPER_FETCH_FAILED: 'SAMPLE_SHAPER_FETCH_FAILED',
  FRAME_TIMEOUT: 'SAMPLE_BOOT_TIMEOUT',
  SCRIPT_FAILED: 'SAMPLE_SCRIPT_FAILED',
});

function sampleError(code, message, cause) {
  const err = new Error(message);
  err.name = 'AirSampleBootError';
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function errorMessageOf(err) {
  if (err && typeof err.message === 'string') return err.message;
  return String(err);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function safeJsonClone(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function nowMsFrom(globals) {
  const perf = globals && globals.performance;
  if (perf && typeof perf.now === 'function') {
    try {
      const v = perf.now();
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    } catch {
      // Fall through to Date.now.
    }
  }
  return Date.now();
}

/**
 * Resolve the FontShaper wasm URL for a game base URL. Absolute http(s) base URLs contribute
 * their origin; anything else falls back to a same-origin absolute path.
 */
export function resolveShaperWasmUrl(baseUrl) {
  if (typeof baseUrl === 'string' && /^https?:\/\//i.test(baseUrl)) {
    try {
      const origin = new URL(baseUrl).origin;
      if (origin && origin !== 'null') return `${origin}${SHAPER_WASM_PATH}`;
    } catch {
      // Fall through to the relative absolute path.
    }
  }
  return SHAPER_WASM_PATH;
}

/**
 * Wrap a fetch function so relative URLs resolve against the game base URL instead of the
 * runner page URL (the virtual game location is `<origin>/game/<id>/`, the real page is
 * `/runner`). Absolute and special-scheme URLs pass through `new URL` unchanged. Request
 * inputs stay Request objects (passing the original request through, or rebasing it with
 * `RequestCtor` only when its URL is not already under the base) so method, headers, body,
 * credentials and signal survive; the caller's `init` is forwarded.
 */
export function createBaseResolvingFetch(fetchFn, baseUrl, RequestCtor) {
  if (typeof fetchFn !== 'function') {
    throw new TypeError('createBaseResolvingFetch requires a fetch function');
  }
  const hasBase = typeof baseUrl === 'string' && baseUrl.length > 0;
  const resolveUrl = (value) => {
    if (!hasBase) return value;
    try {
      return new URL(value, baseUrl).href;
    } catch {
      return value;
    }
  };
  return function baseResolvingFetch(url, init) {
    if (typeof url === 'string') {
      return fetchFn(resolveUrl(url), init);
    }
    if (isObjectLike(url) && typeof url.url === 'string') {
      const resolved = resolveUrl(url.url);
      if (resolved !== url.url && typeof RequestCtor === 'function') {
        try {
          return fetchFn(new RequestCtor(resolved, url), init);
        } catch {
          // Uncopyable request: fall through to the original request so its fields survive.
        }
      }
      return fetchFn(url, init);
    }
    return fetchFn(url, init);
  };
}

/**
 * Wrap a Request constructor so relative URL inputs resolve against the virtual game base URL
 * (`<origin>/game/<id>/`) instead of the real runner page URL (`/runner`). Three.js FileLoader
 * calls `new Request(relativeAssetUrl, init)`; the native constructor resolves against the real
 * page document, dropping the `/game/<id>/` mount prefix (404s). Absolute URLs and non-string
 * Request inputs pass through unchanged.
 */
export function createBaseResolvingRequest(RequestCtor, baseUrl) {
  if (typeof RequestCtor !== 'function') return null;
  const hasBase = typeof baseUrl === 'string' && baseUrl.length > 0;
  const resolveUrl = (value) => {
    if (!hasBase || typeof value !== 'string' || value.length === 0) return value;
    try {
      return new URL(value, baseUrl).href;
    } catch {
      return value;
    }
  };
  const resolveInput = (input) => {
    if (typeof input === 'string') return resolveUrl(input);
    if (isObjectLike(input) && typeof input.href === 'string' && typeof input.protocol === 'string' && typeof input.pathname === 'string') {
      return resolveUrl(input.href);
    }
    return input;
  };
  try {
    class BaseResolvingRequest extends RequestCtor {
      constructor(input, init) {
        super(resolveInput(input), init);
      }
    }
    try {
      Object.defineProperty(BaseResolvingRequest, 'name', { value: 'Request', configurable: true });
    } catch {
      // Keep the default class name when the constructor is not configurable.
    }
    return BaseResolvingRequest;
  } catch {
    const fallbackRequest = function Request(input, init) {
      return new RequestCtor(resolveInput(input), init);
    };
    return fallbackRequest;
  }
}

/**
 * Wrap a ResizeObserver constructor so observing a non-native (air-vnode virtual) element never
 * aborts game boot (M762; M755 fruit-ninja in real Chrome). A native observer brand-rejects
 * virtual elements — `observe(app)` throws a TypeError before paint — so the wrapper:
 *   - forwards native-element observes to a lazily created native observer with the caller's
 *     callback (entries pass through untouched), unobserving a never-natively-observed target
 *     as a no-op and disconnecting the native observer when nothing native remains;
 *   - subscribes virtual elements virtually: one asynchronous initial entry built from the
 *     element's current rect (matching Chrome's first-report contract), then size changes are
 *     polled on `options.onFrame` (`requestAnimationFrame` by default) and reported when the
 *     content size changes — mirroring the shim's observe-once behavior without throwing;
 *   - catches a native `observe` rejection and re-subscribes that target virtually, so even a
 *     native-looking target the host realm rejects cannot kill the script.
 * Options: `onFrame(cb)` frame hook (default: ambient
 * `requestAnimationFrame` when present, else a `setTimeout` fallback), `scheduleMicrotask(fn)`
 * (default `queueMicrotask` when present), `maxVirtualTargets` (cap on virtual polling fan-out,
 * default 64; excess virtual observes subscribe silently and never report). Returns `null` when
 * there is no native constructor to wrap and no virtual subscription is possible — callers treat
 * that as "ResizeObserver unavailable", matching the pre-shim behavior.
 *
 * Why not a pure virtual-only ResizeObserver? `createBrowserHost.onResize` observes the real
 * screen canvas through `env.ResizeObserver`; routing that through a purely virtual shim would
 * silently degrade host resize to window-resize. The hybrid wrapper keeps real elements native.
 */
export function createVirtualSafeResizeObserver(NativeResizeObserver, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const scheduleMicrotask = typeof opts.scheduleMicrotask === 'function' ? opts.scheduleMicrotask
    : (typeof queueMicrotask === 'function' ? (fn) => queueMicrotask(fn) : (fn) => { Promise.resolve().then(fn); });
  const onFrame = typeof opts.onFrame === 'function' ? opts.onFrame
    : (typeof requestAnimationFrame === 'function'
      ? (cb) => requestAnimationFrame(cb)
      : (cb) => setTimeout(cb, 16));
  const maxVirtualTargets = Number.isInteger(opts.maxVirtualTargets) && opts.maxVirtualTargets >= 1
    ? opts.maxVirtualTargets
    : 64;

  const hasNative = typeof NativeResizeObserver === 'function';
  if (!hasNative && opts.virtualOnly !== true) return null;

  const isNativeElement = (target) => {
    if (!isObjectLike(target) || !hasNative) return false;
    // A virtual (air-vnode) element advertises itself with a numeric nodeType and a layout
    // surface; a real Element of the ambient realm also does. Prefer the realm check when the
    // ambient Element constructor is reachable: a virtual element is never an instance of it.
    try {
      const ElementCtor = typeof Element !== 'undefined' ? Element : null;
      if (ElementCtor && target instanceof ElementCtor) {
        // Still virtual-shaped (nodeType + ownerDocument mismatch)? Trust instanceof.
        return true;
      }
      if (ElementCtor) return false;
    } catch {
      // Fall through to the shape probes below.
    }
    return typeof target.nodeType === 'number' && typeof target.getBoundingClientRect === 'function'
      && !('__isVirtualElementForResizeObserver' in target);
  };

  function virtualRectOf(target) {
    let width = 0;
    let height = 0;
    try {
      if (target && typeof target.getBoundingClientRect === 'function') {
        const rect = target.getBoundingClientRect();
        if (rect && typeof rect === 'object') {
          width = Number(rect.width) || 0;
          height = Number(rect.height) || 0;
        }
      }
    } catch {
      // Keep the zero rect.
    }
    if (!(width > 0) || !(height > 0)) {
      const cw = Number(target && target.clientWidth) || 0;
      const ch = Number(target && target.clientHeight) || 0;
      if (cw > 0) width = cw;
      if (ch > 0) height = ch;
    }
    return { width, height };
  }

  function virtualEntry(target, size) {
    const contentRect = {
      x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height,
      width: size.width, height: size.height,
    };
    const box = [{ inlineSize: size.width, blockSize: size.height }];
    return {
      target,
      contentRect,
      contentBoxSize: box,
      borderBoxSize: [{ inlineSize: size.width, blockSize: size.height }],
      devicePixelContentBoxSize: box,
    };
  }

  class VirtualSafeResizeObserver {
    constructor(callback) {
      if (typeof callback !== 'function') {
        throw new TypeError("Failed to construct 'ResizeObserver': parameter 1 is not of type 'Function'.");
      }
      this._callback = callback;
      this._native = null;
      this._nativeTargets = new Set();
      this._virtualTargets = new Map(); // target -> { width, height } last reported size
      this._virtualOverflow = new Set(); // subscribed virtually but never polled (cap)
      this._frameHandle = null;
      this._frameScheduled = false;
      this._disconnected = false;
    }

    _ensureNative() {
      if (this._native || !hasNative) return this._native;
      this._native = new NativeResizeObserver((entries, observer) => {
        if (this._disconnected) return;
        this._callback(entries, this);
      });
      return this._native;
    }

    _scheduleInitial(target) {
      scheduleMicrotask(() => {
        if (this._disconnected || !this._virtualTargets.has(target)) return;
        const size = virtualRectOf(target);
        this._virtualTargets.set(target, size);
        try {
          this._callback([virtualEntry(target, size)], this);
        } catch {
          // A throwing game callback must not surface as an unhandled rejection on the
          // runner page; boot/runtime error surfaces already record listener throws.
        }
        this._scheduleFramePoll();
      });
    }

    _scheduleFramePoll() {
      if (this._frameScheduled || this._disconnected || this._virtualTargets.size === 0) return;
      this._frameScheduled = true;
      const handle = onFrame(() => {
        this._frameScheduled = false;
        this._frameHandle = null;
        if (this._disconnected) return;
        const changed = [];
        for (const target of Array.from(this._virtualTargets.keys())) {
          const last = this._virtualTargets.get(target);
          if (!last) continue;
          const size = virtualRectOf(target);
          if (size.width !== last.width || size.height !== last.height) {
            this._virtualTargets.set(target, size);
            changed.push(virtualEntry(target, size));
          }
        }
        if (changed.length > 0 && !this._disconnected) {
          try {
            this._callback(changed, this);
          } catch {
            // Same rationale as the initial report.
          }
        }
        if (!this._disconnected && this._virtualTargets.size > 0) this._scheduleFramePoll();
      });
      this._frameHandle = handle === undefined ? null : handle;
    }

    _subscribeVirtual(target) {
      if (this._virtualTargets.has(target) || this._virtualOverflow.has(target)) return;
      if (this._virtualTargets.size >= maxVirtualTargets) {
        this._virtualOverflow.add(target);
        return;
      }
      this._virtualTargets.set(target, virtualRectOf(target));
      this._scheduleInitial(target);
    }

    observe(target, observeOptions) {
      if (!isObjectLike(target)) {
        throw new TypeError("Failed to execute 'observe' on 'ResizeObserver': parameter 1 is not of type 'Element'.");
      }
      this._disconnected = false;
      if (this._nativeTargets.has(target) || this._virtualTargets.has(target) || this._virtualOverflow.has(target)) {
        return;
      }
      if (hasNative && isNativeElement(target)) {
        try {
          const native = this._ensureNative();
          native.observe(target, observeOptions);
          this._nativeTargets.add(target);
          return;
        } catch {
          // The host realm rejected a native-looking target: fall through to virtual.
        }
      }
      this._subscribeVirtual(target);
    }

    unobserve(target) {
      if (this._nativeTargets.has(target)) {
        this._nativeTargets.delete(target);
        if (this._native) {
          try { this._native.unobserve(target); } catch { /* best-effort */ }
        }
        if (this._nativeTargets.size === 0 && this._native) {
          try { this._native.disconnect(); } catch { /* best-effort */ }
          this._native = null;
        }
        return;
      }
      this._virtualTargets.delete(target);
      this._virtualOverflow.delete(target);
    }

    disconnect() {
      this._disconnected = true;
      this._nativeTargets.clear();
      this._virtualTargets.clear();
      this._virtualOverflow.clear();
      if (this._native) {
        try { this._native.disconnect(); } catch { /* best-effort */ }
        this._native = null;
      }
    }
  }

  try {
    Object.defineProperty(VirtualSafeResizeObserver, 'name', { value: 'ResizeObserver', configurable: true });
  } catch {
    // Keep the default class name when the constructor is not configurable.
  }
  return VirtualSafeResizeObserver;
}

/**
 * Resolve a server-relative path (e.g. `/fonts/manifest` or `/fonts/segoeui.ttf`) against the
 * origin of an absolute game base URL; relative base URLs or absolute targets pass through.
 */
export function resolveFontsManifestUrl(baseUrl, manifestUrl) {
  const target = typeof manifestUrl === 'string' && manifestUrl.trim() !== '' ? manifestUrl.trim() : null;
  if (!target) return null;
  if (/^https?:\/\//i.test(target)) return target;
  if (typeof baseUrl === 'string' && /^https?:\/\//i.test(baseUrl)) {
    try {
      return new URL(target, new URL(baseUrl).origin).href;
    } catch {
      return target;
    }
  }
  return target;
}

/**
 * Load the opt-in system font manifest and its font files through `env.fetch` for local
 * pixel-parity tests (serve-sample `/fonts/manifest` + `/fonts/<file>`). Fail-open: any
 * manifest/network/parse failure yields an empty face list so the sample still boots.
 * Returns `{ manifestUrl, enabled, faces: [{ family, bytes, weight, style, faceIndex }],
 * files, skipped }`. Bytes are fetched once per file URL and shared across face descriptors.
 */
export async function loadSystemFontFaces(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const env = isObjectLike(opts.env) ? opts.env : null;
  const fetchFn = typeof opts.fetch === 'function'
    ? opts.fetch
    : (env && typeof env.fetch === 'function' ? (url, init) => env.fetch(url, init) : null);
  const manifestTarget = typeof opts.manifestUrl === 'string' && opts.manifestUrl.trim() !== ''
    ? opts.manifestUrl.trim()
    : SYSTEM_FONTS_MANIFEST_PATH;
  const manifestUrl = resolveFontsManifestUrl(opts.baseUrl, manifestTarget);
  const result = { manifestUrl, enabled: false, faces: [], files: 0, skipped: [] };
  if (!manifestUrl || !fetchFn) return result;
  let manifest = null;
  try {
    const res = await fetchFn(manifestUrl);
    if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) return result;
    let text = null;
    if (typeof res.text === 'function') text = await res.text();
    else if (typeof res.json === 'function') text = JSON.stringify(await res.json());
    if (typeof text !== 'string' || text.trim() === '') return result;
    manifest = JSON.parse(text);
  } catch {
    return result;
  }
  const entries = manifest && Array.isArray(manifest.fonts)
    ? manifest.fonts
    : (Array.isArray(manifest) ? manifest : []);
  result.enabled = true;
  const fileCache = new Map();
  function loadFontFile(entry) {
    let url = null;
    if (typeof entry.url === 'string' && entry.url.trim() !== '') url = entry.url.trim();
    else if (typeof entry.file === 'string' && entry.file.trim() !== '') url = `/fonts/${entry.file.trim()}`;
    if (!url) return Promise.resolve(null);
    const absolute = resolveFontsManifestUrl(opts.baseUrl, url);
    if (!absolute) return Promise.resolve(null);
    if (fileCache.has(absolute)) return fileCache.get(absolute);
    const pending = (async () => {
      try {
        const res = await fetchFn(absolute);
        if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) return null;
        if (typeof res.arrayBuffer !== 'function') return null;
        const buf = await res.arrayBuffer();
        if (buf instanceof Uint8Array) return buf;
        if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
        if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return null;
      } catch {
        return null;
      }
    })();
    fileCache.set(absolute, pending);
    return pending;
  }
  for (let i = 0; i < entries.length; i += 1) {
    const entry = isObjectLike(entries[i]) ? entries[i] : null;
    if (!entry || typeof entry.family !== 'string' || entry.family.trim() === '') {
      result.skipped.push({ index: i, reason: 'invalid-entry' });
      continue;
    }
    const bytes = await loadFontFile(entry);
    if (!bytes || bytes.byteLength === 0) {
      result.skipped.push({ index: i, family: entry.family.trim(), reason: 'fetch-failed' });
      continue;
    }
    const rawWeight = Number(entry.weight);
    const weight = Number.isFinite(rawWeight) && rawWeight >= 1 && rawWeight <= 1000 ? rawWeight : 400;
    const style = entry.style === 'italic' || entry.style === 'oblique' ? entry.style : 'normal';
    const faceIndex = Number.isInteger(entry.faceIndex) && entry.faceIndex >= 0 ? entry.faceIndex : 0;
    result.faces.push({ family: entry.family.trim(), bytes, weight, style, faceIndex });
  }
  result.files = fileCache.size;
  return result;
}

/**
 * Host font registration that tolerates a browser FontFace rejecting a source (e.g. TrueType
 * collections for installed Windows families). The assembly's shaper already opened the face
 * for metrics; a skipped host registration resolves (never rejects) so boot stays ready and
 * canvas glyph rasterization falls back to the host-installed family name.
 */
export function createResilientFontLoader(env) {
  const scope = isObjectLike(env) ? env : {};
  return async function loadFontResilient(family, bytes) {
    if (typeof family !== 'string' || family.length === 0) return { family, skipped: true, reason: 'invalid-family' };
    let view = null;
    if (bytes instanceof Uint8Array) view = bytes;
    else if (bytes instanceof ArrayBuffer) view = new Uint8Array(bytes);
    else if (ArrayBuffer.isView(bytes)) view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!view || view.byteLength === 0) return { family, skipped: true, reason: 'invalid-bytes' };
    // TrueType collection (ttcf) magic: browsers reject collections in FontFace; the system
    // family is already installed for rasterization.
    if (view.byteLength >= 4 && view[0] === 0x74 && view[1] === 0x74 && view[2] === 0x63 && view[3] === 0x66) {
      return { family, skipped: true, reason: 'font-collection' };
    }
    try {
      const FontFaceCtor = scope.FontFace;
      const fonts = scope.realDocument && scope.realDocument.fonts;
      if (typeof FontFaceCtor !== 'function' || !fonts || typeof fonts.add !== 'function') {
        return { family, skipped: true, reason: 'fontface-unavailable' };
      }
      const face = new FontFaceCtor(family, view);
      if (face && typeof face.load === 'function') await face.load();
      fonts.add(face);
      return { family };
    } catch (err) {
      return { family, skipped: true, reason: errorMessageOf(err) };
    }
  };
}

/**
 * Build the injected browser env expected by `createBrowserHost(env)` (and therefore by
 * `createAirGameBoot`) from explicit page globals. `globals` defaults to `globalThis`;
 * pure Node tests inject a fake page object.
 */
export function createBrowserEnvFromPage(globals, baseUrl) {
  const g = globals !== undefined && globals !== null ? globals : globalThis;
  if (!isObjectLike(g)) {
    throw sampleError(SAMPLE_ERROR_CODES.ENV_UNAVAILABLE, 'createBrowserEnvFromPage: globals object is required');
  }
  const doc = g.document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw sampleError(
      SAMPLE_ERROR_CODES.ENV_UNAVAILABLE,
      'createBrowserEnvFromPage: globals.document with createElement is required',
    );
  }
  const win = isObjectLike(g.window) ? g.window : g;
  const env = {
    document: doc,
    realDocument: doc,
    window: win,
    globalThis: g,
    performance: g.performance,
    FontFace: g.FontFace,
    // M762: keep the host's own canvas observation native (createBrowserHost.onResize),
    // but a host that hands this env's observer to virtual elements gets the same
    // virtual-safe fallback instead of a boot-aborting TypeError.
    ResizeObserver: typeof g.ResizeObserver === 'function'
      ? createVirtualSafeResizeObserver(g.ResizeObserver)
      : g.ResizeObserver,
    Blob: g.Blob,
    location: g.location,
  };
  const rafTarget = typeof win.requestAnimationFrame === 'function' ? win : g;
  if (typeof rafTarget.requestAnimationFrame === 'function') {
    env.requestAnimationFrame = (cb) => rafTarget.requestAnimationFrame(cb);
  }
  const cafTarget = typeof win.cancelAnimationFrame === 'function' ? win : g;
  if (typeof cafTarget.cancelAnimationFrame === 'function') {
    env.cancelAnimationFrame = (id) => cafTarget.cancelAnimationFrame(id);
  }
  if (typeof g.fetch === 'function') {
    const requestCtor = typeof g.Request === 'function' ? g.Request : null;
    env.fetch = createBaseResolvingFetch((url, init) => g.fetch(url, init), baseUrl, requestCtor);
  }
  if (typeof g.createImageBitmap === 'function') {
    env.createImageBitmap = (blob, options) => g.createImageBitmap(blob, options);
  }
  // Forward virtual console calls to the real page console so game `console.error` reaches CDP
  // `Runtime.consoleAPICalled` evidence instead of only the virtual host entry list.
  if (isObjectLike(g.console)) env.console = g.console;
  return env;
}

/**
 * Fetch the FontShaper wasm bytes through the env fetch. Fails closed with
 * `SAMPLE_SHAPER_FETCH_FAILED` on HTTP errors.
 */
export async function fetchShaperWasmBytes(env, baseUrl, shaperUrl) {
  if (!env || typeof env.fetch !== 'function') {
    throw sampleError(SAMPLE_ERROR_CODES.FETCH_UNAVAILABLE, 'fetchShaperWasmBytes: env.fetch is required');
  }
  const url = typeof shaperUrl === 'string' && shaperUrl.length > 0 ? shaperUrl : resolveShaperWasmUrl(baseUrl);
  let res;
  try {
    res = await env.fetch(url);
  } catch (err) {
    throw sampleError(
      SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED,
      `failed to fetch FontShaper wasm from ${url}: ${errorMessageOf(err)}`,
      err,
    );
  }
  if (!res || res.ok === false) {
    throw sampleError(
      SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED,
      `failed to fetch FontShaper wasm from ${url} (${res ? res.status : 'no-response'})`,
    );
  }
  if (typeof res.arrayBuffer !== 'function') {
    throw sampleError(SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED, `FontShaper wasm response for ${url} has no arrayBuffer()`);
  }
  const buf = await res.arrayBuffer();
  if (buf instanceof Uint8Array) return buf;
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  throw sampleError(SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED, `FontShaper wasm response for ${url} is not binary data`);
}

/**
 * Standard browser globals shadowed as parameters when evaluating game scripts. Each is bound to
 * the corresponding property of the virtual window first; when the virtual window does not
 * supply it, standard Web APIs fall back to the ambient page globals (see `evaluateGameScript`)
 * while DOM/timer globals stay virtual-only so game code cannot reach the real page's timers.
 */
export const EVALUATOR_SHADOW_GLOBALS = Object.freeze([
  'window', 'document', 'self', 'globalThis', 'location', 'navigator',
  'localStorage', 'sessionStorage',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
  'fetch', 'performance', 'console',
  'Request', 'Headers', 'Response',
  'innerWidth', 'innerHeight', 'devicePixelRatio', 'addEventListener', 'removeEventListener', 'dispatchEvent',
  'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'ErrorEvent',
  'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'WheelEvent', 'TouchEvent', 'FocusEvent', 'InputEvent',
  'Image', 'Audio', 'Option', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'FormData',
  'XMLHttpRequest', 'atob', 'btoa', 'structuredClone',
  'alert', 'confirm', 'prompt', 'getComputedStyle', 'matchMedia',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'FontFace',
  'CanvasRenderingContext2D', 'WebGLRenderingContext', 'WebGL2RenderingContext', 'OffscreenCanvas',
]);

const FORCE_SELF_GLOBALS = Object.freeze(['window', 'self', 'globalThis']);

// Globals that must resolve only to the virtual window: resolving them to the real runner page
// would let game code reach the real document, real timers, or the real console/metadata.
export const EVALUATOR_VIRTUAL_ONLY_GLOBALS = Object.freeze([
  'window', 'document', 'self', 'globalThis', 'location', 'navigator',
  'localStorage', 'sessionStorage',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'performance', 'console',
  'innerWidth', 'innerHeight', 'devicePixelRatio', 'addEventListener', 'removeEventListener',
  'dispatchEvent', 'matchMedia',
]);

const VIRTUAL_ONLY_SET = new Set(EVALUATOR_VIRTUAL_ONLY_GLOBALS);

// Ambient functions that brand-check their receiver (Window methods) are bound to the ambient
// page globals so strict-mode game scripts can call them bare without "Illegal invocation".
const AMBIENT_BOUND_METHODS = new Set([
  'getComputedStyle', 'queueMicrotask', 'atob', 'btoa', 'alert', 'confirm', 'prompt',
]);

/**
 * Evaluator injected into `createAirGameBoot`: compiles the game script text with
 * `new Function` and invokes it with `this === win` plus one parameter per shadow global.
 * `window`/`self`/`globalThis` always bind to the virtual window; other names bind to
 * `win[name]` when the virtual host provides a defined value, standard Web APIs the virtual
 * host lacks (`fetch` base-resolved against `options.baseUrl`, `URL`, `URLSearchParams`,
 * `Blob`, `Image`, `getComputedStyle`, `queueMicrotask`, `atob`/`btoa`, event constructors, ...)
 * fall back to `options.ambient` (the page globals), and DOM/timer names stay virtual-only
 * (`undefined` when the virtual window lacks them). `meta.src` (when present) is appended as a
 * `sourceURL` comment so Chrome stacks point at the served game file.
 */
export function evaluateGameScript(code, win, meta, options = {}) {
  if (!isObjectLike(win)) {
    throw new TypeError('evaluateGameScript requires the virtual window object');
  }
  const opts = isObjectLike(options) ? options : {};
  const ambient = isObjectLike(opts.ambient) ? opts.ambient : (typeof globalThis !== 'undefined' ? globalThis : {});
  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.length > 0
    ? opts.baseUrl
    : (meta && typeof meta.baseUrl === 'string' ? meta.baseUrl : null);
  let ambientFetch = null;
  let ambientRequest = null;
  let ambientRequestResolved = false;
  let ambientResizeObserver = null;
  let ambientResizeObserverResolved = false;
  const resolveGlobal = (name) => {
    if (FORCE_SELF_GLOBALS.includes(name)) return win;
    let present = false;
    let value;
    try {
      if (name in win && win[name] !== undefined) {
        value = win[name];
        present = true;
      }
    } catch {
      present = false;
    }
    if (present) return value;
    if (VIRTUAL_ONLY_SET.has(name)) return undefined;
    if (name === 'fetch') {
      if (typeof ambient.fetch !== 'function') return undefined;
      if (!ambientFetch) {
        const requestCtor = typeof ambient.Request === 'function' ? ambient.Request : null;
        ambientFetch = createBaseResolvingFetch((url, init) => ambient.fetch(url, init), baseUrl, requestCtor);
      }
      return ambientFetch;
    }
    if (name === 'Request') {
      if (!ambientRequestResolved) {
        ambientRequestResolved = true;
        const ctor = typeof ambient.Request === 'function' ? ambient.Request : null;
        ambientRequest = ctor ? createBaseResolvingRequest(ctor, baseUrl) : null;
      }
      return ambientRequest === null ? undefined : ambientRequest;
    }
    if (name === 'ResizeObserver') {
      // M762: the ambient native observer brand-rejects virtual elements; wrap it so a
      // game's observe(virtualApp) subscribes virtually instead of aborting boot.
      if (!ambientResizeObserverResolved) {
        ambientResizeObserverResolved = true;
        const ctor = typeof ambient.ResizeObserver === 'function' ? ambient.ResizeObserver : null;
        ambientResizeObserver = ctor ? createVirtualSafeResizeObserver(ctor) : null;
      }
      return ambientResizeObserver === null ? undefined : ambientResizeObserver;
    }
    try {
      if (!(name in ambient)) return undefined;
      const value = ambient[name];
      if (typeof value === 'function' && AMBIENT_BOUND_METHODS.has(name)) return value.bind(ambient);
      return value;
    } catch {
      return undefined;
    }
  };
  const args = EVALUATOR_SHADOW_GLOBALS.map(resolveGlobal);
  let body = String(code);
  const src = meta && typeof meta.src === 'string' ? meta.src : null;
  if (src) body += `\n//# sourceURL=${src.replace(/[\s]/g, '')}`;
  const fn = new Function(...EVALUATOR_SHADOW_GLOBALS, body);
  return fn.apply(win, args);
}

function rectOf(el) {
  if (el && typeof el.getBoundingClientRect === 'function') {
    try {
      const raw = el.getBoundingClientRect();
      if (raw && typeof raw === 'object') {
        return {
          width: Number(raw.width) || 0,
          height: Number(raw.height) || 0,
        };
      }
    } catch {
      // Fall through to client dimensions.
    }
  }
  return {
    width: Number(el && el.clientWidth) || 0,
    height: Number(el && el.clientHeight) || 0,
  };
}

function isVisiblyRendered(el, doc) {
  const rect = rectOf(el);
  if (!(rect.width > 0 && rect.height > 0)) return false;
  let style = el && el.style && typeof el.style === 'object' ? el.style : null;
  const view = doc && doc.defaultView;
  if (view && typeof view.getComputedStyle === 'function' && el && typeof el === 'object') {
    try {
      const computed = view.getComputedStyle(el);
      if (computed && typeof computed === 'object') style = computed;
    } catch {
      // Keep the inline style reading.
    }
  }
  if (style) {
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
  }
  return true;
}

function collectElements(root, out) {
  if (!root || typeof root !== 'object') return out;
  const children = root.children;
  if (children && typeof children.length === 'number') {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child && typeof child === 'object') out.push(child);
      collectElements(child, out);
    }
  }
  return out;
}

/**
 * Live page DOM probe over the *real* runner page document. Only the AIR screen canvas may be
 * visibly rendered; any visible non-canvas element is zero-DOM evidence failure material. The
 * returned shape matches the probe fields `tools/air-demo/eval.mjs` `evaluateZeroDom` consumes.
 */
export function collectPageDomEvidence(documentRef) {
  const doc = documentRef;
  const probe = {
    canvasCount: 0,
    visibleCanvasCount: 0,
    canvasId: null,
    canvasVisible: false,
    canvas: null,
    visibleNonCanvasCount: 0,
    visibleNonCanvas: [],
    visibleNonCanvasTruncated: false,
    queryLog: [],
    queryLogSource: 'page-dom-scan',
  };
  if (!doc || typeof doc.getElementsByTagName !== 'function') return probe;

  let canvases = [];
  try {
    canvases = Array.from(doc.getElementsByTagName('canvas') || []);
  } catch {
    canvases = [];
  }
  probe.canvasCount = canvases.length;

  let screenCanvas = null;
  for (const canvas of canvases) {
    const rect = rectOf(canvas);
    const descriptor = {
      id: canvas && canvas.id !== undefined && canvas.id !== null ? String(canvas.id) : null,
      width: Number(canvas && canvas.width) || 0,
      height: Number(canvas && canvas.height) || 0,
      clientWidth: Number(canvas && canvas.clientWidth) || 0,
      clientHeight: Number(canvas && canvas.clientHeight) || 0,
      rectWidth: rect.width,
      rectHeight: rect.height,
      visible: isVisiblyRendered(canvas, doc),
    };
    if (descriptor.visible) probe.visibleCanvasCount += 1;
    if (!screenCanvas || (descriptor.id === 'air-canvas' && screenCanvas.id !== 'air-canvas')) {
      screenCanvas = descriptor;
    }
  }
  if (screenCanvas) {
    probe.canvas = screenCanvas;
    probe.canvasId = screenCanvas.id;
    probe.canvasVisible = screenCanvas.visible === true;
  }
  // Stage backing (M738 round 2): the same picker as `readStageBackingSize`
  // (`#stage`, then `#air-canvas`, then the largest visible canvas), so this
  // evidence describes the game's renderer canvas rather than always the
  // AIR host canvas, which cannot observe render-scale/tier resizes.
  const stageCanvas = pickStageCanvas(canvases, doc);
  probe.stageBacking = stageCanvas
    ? {
      width: Number(stageCanvas.width) || 0,
      height: Number(stageCanvas.height) || 0,
      clientWidth: Number(stageCanvas.clientWidth) || 0,
      clientHeight: Number(stageCanvas.clientHeight) || 0,
      canvasId: stageCanvas.id !== undefined && stageCanvas.id !== null && String(stageCanvas.id) !== ''
        ? String(stageCanvas.id)
        : null,
    }
    : null;

  const bodyElements = [];
  if (doc.body && typeof doc.body === 'object') collectElements(doc.body, bodyElements);
  // `collectElements` walks children recursively via the helper above; the body itself is not
  // a UI element, so only descendants are considered.
  for (const el of bodyElements) {
    const tag = String((el && (el.tagName || el.nodeName)) || '').toUpperCase();
    if (!tag || tag === 'CANVAS' || tag === 'SCRIPT') continue;
    if (isVisiblyRendered(el, doc)) probe.visibleNonCanvas.push(tag);
  }
  probe.visibleNonCanvasCount = probe.visibleNonCanvas.length;
  return probe;
}

function zeroDomFromProbe(probe) {
  const stage = probe && isObjectLike(probe.stageBacking) ? probe.stageBacking : null;
  return {
    pass: probe.visibleNonCanvasCount === 0 && probe.canvasCount >= 1,
    canvasCount: probe.canvasCount,
    visibleCanvasCount: probe.visibleCanvasCount,
    visibleNonCanvasCount: probe.visibleNonCanvasCount,
    visibleNonCanvas: probe.visibleNonCanvas.slice(),
    canvasId: probe.canvasId,
    canvasVisible: probe.canvasVisible,
    // Stage backing comes from the same picker as `readStageBackingSize`
    // (M738 round 2), so the probe and the exported read cannot diverge.
    // `width`/`height` are recorded 0-or-null verbatim; shaping in run-sample
    // treats 0 as absent, same as before.
    stageBacking: stage
      ? {
        width: typeof stage.width === 'number' && Number.isFinite(stage.width) ? stage.width : null,
        height: typeof stage.height === 'number' && Number.isFinite(stage.height) ? stage.height : null,
        clientWidth: typeof stage.clientWidth === 'number' && Number.isFinite(stage.clientWidth) ? stage.clientWidth : null,
        clientHeight: typeof stage.clientHeight === 'number' && Number.isFinite(stage.clientHeight) ? stage.clientHeight : null,
        canvasId: typeof stage.canvasId === 'string' && stage.canvasId !== '' ? stage.canvasId : null,
      }
      : null,
  };
}

/**
 * Apply the runner's deterministic-capture quality pin to the virtual window
 * *before* any game script runs (M738). Games such as boxhead read their own
 * persisted settings (`bh_settings_v1` in `localStorage`, surfaced through
 * `BH.settings`) at module init and multiply `renderScale` into the renderer
 * pixel ratio; an adaptive auto-quality ladder then re-scales by frame time,
 * so two unpinned runs capture at different backing sizes. The pin:
 *   - writes `renderScale` / `autoQuality` through `BH.settings.set` when the
 *     game's settings API exists (the game's own `bh:settings` handler then
 *     re-applies the pinned pixel ratio), and
 *   - merges the same keys into any existing `bh_settings_v1` record (and a
 *     `bh_settings_v1` record seeded from scratch when none exists) in the
 *     virtual `localStorage`, for games that read the raw record instead.
 * Only keys that are actually pinned are touched; a missing settings API or
 * storage is skipped silently (recorded-only pin). Returns the applied pin
 * `{ renderScale, autoQuality }` with `null` per unpinned axis.
 */
export function applyQualityPinToVirtualWindow(winRef, pin) {
  const applied = { renderScale: null, autoQuality: null };
  if (!isObjectLike(winRef) || !isObjectLike(pin)) return applied;
  const renderScale = pin.renderScale !== undefined && pin.renderScale !== null
    ? snapPinnableRenderScale(pin.renderScale)
    : null;
  const autoQuality = typeof pin.autoQuality === 'boolean' ? pin.autoQuality : null;
  if (renderScale === null && autoQuality === null) return applied;
  const settingsApi = isObjectLike(winRef.BH) && isObjectLike(winRef.BH.settings)
    && typeof winRef.BH.settings.set === 'function'
    ? winRef.BH.settings
    : null;
  if (settingsApi) {
    try {
      if (renderScale !== null) settingsApi.set('renderScale', renderScale);
    } catch { /* recorded-only pin: a throwing settings API must not fail boot */ }
    try {
      if (autoQuality !== null) settingsApi.set('autoQuality', autoQuality);
    } catch { /* recorded-only pin */ }
  }
  const storage = winRef.localStorage;
  if (isObjectLike(storage) && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    try {
      const raw = storage.getItem('bh_settings_v1');
      let record = {};
      if (typeof raw === 'string' && raw.length > 0) {
        try {
          const parsed = JSON.parse(raw);
          if (isObjectLike(parsed) && !Array.isArray(parsed)) record = parsed;
        } catch { /* corrupt seed: start from an empty record */ }
      }
      let touched = false;
      if (renderScale !== null) { record.renderScale = renderScale; touched = true; }
      if (autoQuality !== null) { record.autoQuality = autoQuality; touched = true; }
      if (touched) storage.setItem('bh_settings_v1', JSON.stringify(record));
    } catch { /* recorded-only pin */ }
  }
  applied.renderScale = renderScale;
  applied.autoQuality = autoQuality;
  return applied;
}

/**
 * Inspect boot diagnostics and collected runtime errors for script/initialization/runtime
 * failures that must fail the sample closed. `extraErrors` accepts an array of runtime error
 * records (or a sample object carrying `runtimeErrors`). Returns a human-readable reason
 * string, or `null` when no failure is recorded.
 */
export function sampleFailureFromDiagnostics(diagnostics, extraErrors) {
  const issues = [];
  if (isObjectLike(diagnostics)) {
    const scripts = isObjectLike(diagnostics.scripts) ? diagnostics.scripts : null;
    if (scripts && typeof scripts.failed === 'number' && scripts.failed > 0) {
      const entries = Array.isArray(scripts.entries) ? scripts.entries : [];
      const failedEntry = entries.find((entry) => entry && entry.status === 'failed');
      const src = failedEntry && typeof failedEntry.src === 'string' && failedEntry.src.length > 0
        ? ` (${failedEntry.src})`
        : '';
      issues.push(`${scripts.failed} game script(s) failed${src}`);
    }
    if (Array.isArray(diagnostics.errors) && diagnostics.errors.length > 0) {
      const first = diagnostics.errors[0];
      const firstMessage = isObjectLike(first) && typeof first.message === 'string'
        ? first.message
        : String(first);
      issues.push(`${diagnostics.errors.length} boot error(s): ${firstMessage}`);
    }
  }
  const runtimeList = Array.isArray(extraErrors)
    ? extraErrors
    : (isObjectLike(extraErrors) && Array.isArray(extraErrors.runtimeErrors) ? extraErrors.runtimeErrors : []);
  if (runtimeList.length > 0) {
    const first = runtimeList[0];
    const firstMessage = isObjectLike(first)
      ? `${typeof first.phase === 'string' && first.phase ? `${first.phase}: ` : ''}${first.message !== undefined ? String(first.message) : ''}`
      : String(first);
    issues.push(`${runtimeList.length} runtime error(s): ${firstMessage}`);
  }
  return issues.length > 0 ? issues.join('; ') : null;
}

/**
 * Boot one sample game in the current page and publish `window.__airSample`.
 *
 * Options:
 *   baseUrl        (required) game site URL, e.g. `<origin>/game/brick-breaker/`
 *   globals        page globals (default `globalThis`)
 *   env            prebuilt env (default `createBrowserEnvFromPage(globals, baseUrl)`)
 *   shaperWasmBytes / shaperUrl   wasm bytes or URL (default fetched from `/crates/...`)
 *   fetchText/fetchBytes          injected loaders (default env.fetch)
 *   evaluator      script evaluator `(code, win, meta)` (default `evaluateGameScript` with
 *                  ambient page globals + `baseUrl`)
 *   createBoot     `createAirGameBoot` factory override (tests)
 *   viewport       `{width,height,dpr}` (default 1000x900 dpr 1)
 *   mode           boot mode (default `auto`)
 *   fontsManifestUrl / fonts  opt-in system font manifest URL (`/fonts/manifest`) loaded through
 *                  env.fetch; served faces are passed as `fontFaces` (+ resilient `loadFont`)
 *                  into `createAirGameBoot` so metrics use the real font faces instead of the
 *                  0.5em fallback
 *   scriptErrors   `throw` (default, fail-closed) or `record` (record and continue; the sample
 *                  still fails closed when diagnostics report failed scripts/boot errors)
 *   minFrames      rendered frames required for `ready` (default 3)
 *   timeoutMs      frame wait budget (default 15000)
 *   preserveDrawingBuffer  true merges `preserveDrawingBuffer: true` into
 *                  `bootOptions.contextAttributes` (M566 runner screenshot request; existing
 *                  caller context attributes are kept, `preserveDrawingBuffer` is forced true)
 *   pinRenderScale  pin the game's own render-scale setting to a ladder value
 *                  (0.5/0.75/1) before game scripts run (M738 determinism; values
 *                  outside the ladder are refused — treated as unset)
 *   pinAutoQuality  `false` disables the game's adaptive auto-quality tier
 *                  ladder before game scripts run (M738); `true` leaves it on
 *   audio          WebAudio shim request (M812 follow-up to M736-B3): `true`
 *                  (default when unset) installs the air-audio shim on the
 *                  virtual window before game scripts run; `false` opts out.
 *                  An options object forwards to the shim (with `enabled:false`
 *                  / `install:false` opting out); an explicit `bootOptions.audio`
 *                  or `bootOptions.installAudio` wins over this key. Recorded
 *                  on the sample as `audioRequested`.
 *   holdClockWhileMediaGated  `true` forwards the M763 opt-in held clock into
 *                  `createAirGameBoot` (default `false`); an explicit
 *                  `bootOptions.holdClockWhileMediaGated` wins. Recorded on
 *                  the sample as `bootOptions.holdClockWhileMediaGated`.
 *   bootOptions    extra `options` forwarded to `createAirGameBoot`
 *
 * Resolves `{ sample, boot, env }`. On failure the sample records `{ message, code }`, the
 * error is rethrown with `err.sample` attached, and `window.__airSample` still exposes the
 * partial evidence (fail-closed for the Node runner).
 */
export async function bootSampleInPage(options = {}) {
  const globals = options.globals !== undefined && options.globals !== null ? options.globals : globalThis;
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw sampleError(SAMPLE_ERROR_CODES.BASE_URL_REQUIRED, 'bootSampleInPage: options.baseUrl (game site URL) is required');
  }
  const win = isObjectLike(globals.window) ? globals.window : globals;
  const doc = globals.document;
  const mode = typeof options.mode === 'string' && options.mode.length > 0 ? options.mode : 'auto';
  const minFrames = Number.isInteger(options.minFrames) && options.minFrames >= 1 ? options.minFrames : DEFAULT_MIN_FRAMES;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_BOOT_TIMEOUT_MS;

  let boot = null;
  const runtimeErrors = [];
  let runtimeErrorTotal = 0;
  const sample = {
    ready: false,
    error: null,
    diagnostics: null,
    zeroDom: null,
    frameCount: 0,
    mode,
    baseUrl,
    runtimeErrors: [],
    runtimeErrorCount: 0,
    webhostErrorCount: 0,
    qualityPin: { renderScale: null, autoQuality: null },
    // M812: runner-resolved audio request (filled when boot options are built
    // below; stays null only for a sample that never reaches boot construction).
    audioRequested: null,
    bootOptions: { holdClockWhileMediaGated: false },
  };

  function recordRuntimeError(source, phase, message) {
    runtimeErrorTotal += 1;
    if (runtimeErrors.length >= MAX_RUNTIME_ERRORS) return;
    let text;
    if (message && typeof message === 'object') {
      text = typeof message.message === 'string' ? message.message : errorMessageOf(message);
    } else if (message === undefined || message === null) {
      text = '';
    } else {
      text = String(message);
    }
    runtimeErrors.push({
      source: String(source || 'runtime'),
      phase: String(phase || 'error'),
      message: text.slice(0, 400),
    });
  }

  // Real page window errors / unhandled rejections never enter the virtual host error list;
  // listen on the actual page window (and the globals object when distinct) so they fail the
  // sample closed too.
  const realWin = isObjectLike(globals.window) ? globals.window : globals;
  const pageListenerTargets = [];
  for (const target of [realWin, globals]) {
    if (isObjectLike(target) && typeof target.addEventListener === 'function' && !pageListenerTargets.includes(target)) {
      pageListenerTargets.push(target);
    }
  }
  const onPageError = (event) => {
    const e = isObjectLike(event) ? event : {};
    const err = isObjectLike(e.error) ? e.error : null;
    const message = typeof e.message === 'string' && e.message.length > 0
      ? e.message
      : (err && typeof err.message === 'string' ? err.message : String(e.error === undefined ? 'window error' : e.error));
    recordRuntimeError('window', 'error', message);
  };
  const onPageRejection = (event) => {
    const e = isObjectLike(event) ? event : {};
    const reason = 'reason' in e ? e.reason : e;
    const message = isObjectLike(reason) && typeof reason.message === 'string' ? reason.message : String(reason);
    recordRuntimeError('unhandledrejection', 'unhandledrejection', message);
  };
  for (const target of pageListenerTargets) {
    try {
      target.addEventListener('error', onPageError);
      target.addEventListener('unhandledrejection', onPageRejection);
    } catch {
      // Ignore targets that reject listeners.
    }
  }
  function removePageListeners() {
    for (const target of pageListenerTargets) {
      try {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener('error', onPageError);
          target.removeEventListener('unhandledrejection', onPageRejection);
        }
      } catch {
        // Ignore.
      }
    }
  }

  // Instrument the virtual window/document listener entry points and air-vnode's event error
  // handler (element listeners) so post-evaluation listener throws (e.g. DOMContentLoaded)
  // are recorded instead of being swallowed by the virtual event dispatch. Installed from the
  // default evaluator before each script runs and idempotent per target.
  const wrappedListenerTargets = new WeakSet();
  const hookedVirtualDocs = new WeakSet();
  const captureOf = (opts) => (typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture));
  function wrapVirtualListenerTarget(target, label) {
    if (!isObjectLike(target) || wrappedListenerTargets.has(target)) return;
    if (typeof target.addEventListener !== 'function') return;
    wrappedListenerTargets.add(target);
    const cache = new Map();
    const keyOf = (type, opts) => `${String(type)}:${captureOf(opts) ? '1' : '0'}`;
    const originalAdd = target.addEventListener;
    const originalRemove = typeof target.removeEventListener === 'function' ? target.removeEventListener : null;
    try {
      target.addEventListener = function airSampleWrappedAdd(type, listener, opts) {
        const isFunctionListener = typeof listener === 'function';
        const isObjectListener = !isFunctionListener
          && isObjectLike(listener)
          && typeof listener.handleEvent === 'function';
        if (!isFunctionListener && !isObjectListener) return originalAdd.call(this, type, listener, opts);
        const key = keyOf(type, opts);
        let bucket = cache.get(key);
        if (!bucket) {
          bucket = new Map();
          cache.set(key, bucket);
        }
        let wrapped = bucket.get(listener);
        if (!wrapped) {
          wrapped = function airSampleWrappedListener(event) {
            try {
              if (isFunctionListener) return listener.call(this, event);
              return listener.handleEvent.call(listener, event);
            } catch (err) {
              recordRuntimeError(label, String(type), err);
              throw err;
            }
          };
          bucket.set(listener, wrapped);
        }
        return originalAdd.call(this, type, wrapped, opts);
      };
      if (originalRemove) {
        target.removeEventListener = function airSampleWrappedRemove(type, listener, opts) {
          const bucket = cache.get(keyOf(type, opts));
          const wrapped = bucket ? bucket.get(listener) : null;
          return originalRemove.call(this, type, wrapped || listener, opts);
        };
      }
    } catch {
      // Non-writable target: skip instrumentation.
    }
  }
  function installVirtualErrorHooks(winRef) {
    if (!isObjectLike(winRef)) return;
    const doc = isObjectLike(winRef.document) ? winRef.document : null;
    if (doc && !hookedVirtualDocs.has(doc)) {
      hookedVirtualDocs.add(doc);
      const previous = typeof doc._eventErrorHandler === 'function' ? doc._eventErrorHandler : null;
      const hook = (err, event, target) => {
        if (target !== winRef && target !== doc) {
          recordRuntimeError('virtual-event', isObjectLike(event) && typeof event.type === 'string' ? event.type : 'event', err);
        }
        if (previous) {
          try { return previous(err, event, target); } catch { /* ignore */ }
        }
        return undefined;
      };
      try {
        doc._eventErrorHandler = hook;
      } catch {
        // Non-writable handler: listener wrappers still cover document/window listeners.
      }
    }
    wrapVirtualListenerTarget(winRef, 'virtual-window');
    if (doc) wrapVirtualListenerTarget(doc, 'virtual-document');
  }

  let webhostErrorCursor = 0;
  let consoleEntryCursor = 0;
  function snapshotRuntimeSources() {
    const wh = boot && isObjectLike(boot.webhost) ? boot.webhost : null;
    if (!wh) return;
    if (Array.isArray(wh.errors)) {
      for (let i = webhostErrorCursor; i < wh.errors.length; i += 1) {
        const rec = isObjectLike(wh.errors[i]) ? wh.errors[i] : {};
        const message = rec.message !== undefined && rec.message !== null
          ? rec.message
          : (rec.error !== undefined ? rec.error : String(wh.errors[i]));
        recordRuntimeError('webhost', typeof rec.phase === 'string' && rec.phase ? rec.phase : 'error', message);
      }
      webhostErrorCursor = Math.max(webhostErrorCursor, wh.errors.length);
      sample.webhostErrorCount = wh.errors.length;
    }
    const whConsole = isObjectLike(wh.console) ? wh.console : null;
    const entries = whConsole && Array.isArray(whConsole.entries) ? whConsole.entries : null;
    if (entries) {
      for (let i = consoleEntryCursor; i < entries.length; i += 1) {
        const entry = entries[i];
        if (!isObjectLike(entry) || entry.level !== 'error') continue;
        const args = Array.isArray(entry.args) ? entry.args : [];
        // Window listener errors are already recorded verbatim by the wrapper above.
        if (typeof args[0] === 'string' && args[0].startsWith('window event listener threw:')) continue;
        const text = args.map((arg) => {
          if (typeof arg === 'string') return arg;
          if (arg && typeof arg.message === 'string') return arg.message;
          try { return JSON.stringify(arg); } catch { return String(arg); }
        }).join(' ');
        recordRuntimeError('virtual-console', 'console-error', text || 'console.error');
      }
      consoleEntryCursor = Math.max(consoleEntryCursor, entries.length);
    }
  }

  function refresh() {
    if (boot && typeof boot.getDiagnostics === 'function') {
      try {
        const diag = boot.getDiagnostics();
        sample.diagnostics = safeJsonClone(diag);
        if (diag && diag.frames && typeof diag.frames.renderedFrames === 'number') {
          sample.frameCount = diag.frames.renderedFrames;
        }
        if (diag && typeof diag.mode === 'string' && diag.mode.length > 0) sample.mode = diag.mode;
      } catch {
        // Keep the previous diagnostics snapshot.
      }
    }
    try {
      snapshotRuntimeSources();
    } catch {
      // Keep previously collected runtime errors.
    }
    sample.runtimeErrors = runtimeErrors.slice();
    sample.runtimeErrorCount = runtimeErrorTotal;
    if (doc) {
      try {
        sample.zeroDom = zeroDomFromProbe(collectPageDomEvidence(doc));
      } catch {
        sample.zeroDom = null;
      }
    }
    return sample;
  }

  sample.refreshDiagnostics = () => refresh().diagnostics;
  sample.dispose = () => {
    removePageListeners();
    try {
      return boot && typeof boot.dispose === 'function' ? boot.dispose() : { disposed: false };
    } catch {
      return { disposed: false };
    }
  };

  win.__airSample = sample;
  if (doc && typeof doc === 'object') {
    win.__airSampleProbe = () => collectPageDomEvidence(doc);
  }

  try {
    const env = options.env || createBrowserEnvFromPage(globals, baseUrl);
    const shaperWasmBytes = options.shaperWasmBytes !== undefined && options.shaperWasmBytes !== null
      ? options.shaperWasmBytes
      : await fetchShaperWasmBytes(env, baseUrl, options.shaperUrl);
    const fontsManifestRaw = options.fontsManifestUrl !== undefined && options.fontsManifestUrl !== null
      ? options.fontsManifestUrl
      : (options.fonts === true ? SYSTEM_FONTS_MANIFEST_PATH : (typeof options.fonts === 'string' ? options.fonts : null));
    let systemFonts = null;
    if (fontsManifestRaw) {
      try {
        systemFonts = await loadSystemFontFaces({ env, baseUrl, manifestUrl: fontsManifestRaw });
      } catch {
        systemFonts = null;
      }
    }

    const createBoot = typeof options.createBoot === 'function' ? options.createBoot : createAirGameBoot;
    const customEvaluator = typeof options.evaluator === 'function' ? options.evaluator : null;
    const qualityPinRequest = {
      ...(options.pinRenderScale !== undefined && options.pinRenderScale !== null
        ? { renderScale: options.pinRenderScale } : {}),
      ...(typeof options.pinAutoQuality === 'boolean' ? { autoQuality: options.pinAutoQuality } : {}),
    };
    const evaluator = (code, winRef, meta) => {
      installVirtualErrorHooks(winRef);
      // M738: pin deterministically before the first game script reads its settings.
      sample.qualityPin = applyQualityPinToVirtualWindow(winRef, qualityPinRequest);
      if (customEvaluator) return customEvaluator(code, winRef, meta);
      return evaluateGameScript(code, winRef, meta, { ambient: globals, baseUrl });
    };
    const scriptErrors = options.scriptErrors === 'record' ? 'record' : 'throw';
    const bootOptions = {
      ...(options.bootOptions && typeof options.bootOptions === 'object' ? options.bootOptions : {}),
      // Runner-owned keys always win over caller extras.
      evaluator,
      mode,
      scriptErrors,
    };
    // M812 (M736-B3): the sample runner installs the WebAudio shim by default
    // (`audio: true`) unless the caller explicitly opts out. Precedence mirrors
    // the boot's own surface: an explicit `bootOptions.audio` /
    // `bootOptions.installAudio` (already spread above) wins, then the
    // top-level `options.audio` request, then the default. Never clobbers a
    // caller-provided shim-options object.
    const callerAudio = bootOptions.audio !== undefined && bootOptions.audio !== null
      ? bootOptions.audio
      : (bootOptions.installAudio !== undefined && bootOptions.installAudio !== null ? bootOptions.installAudio : undefined);
    const audioRequest = callerAudio !== undefined
      ? callerAudio
      : (options.audio !== undefined && options.audio !== null ? options.audio : true);
    if (callerAudio === undefined) bootOptions.audio = audioRequest;
    sample.audioRequested = audioRequest !== false
      && !(isObjectLike(audioRequest) && !Array.isArray(audioRequest) && typeof audioRequest !== 'function'
        && (audioRequest.enabled === false || audioRequest.install === false));
    // M812 (M763 follow-up): forward the opt-in held clock. An explicit
    // `bootOptions.holdClockWhileMediaGated` (already spread) wins over the
    // top-level request and is forwarded verbatim (non-boolean junk fails
    // closed at boot factory time); unset forwards the top-level request.
    if (bootOptions.holdClockWhileMediaGated === undefined || bootOptions.holdClockWhileMediaGated === null) {
      bootOptions.holdClockWhileMediaGated = options.holdClockWhileMediaGated === true;
    }
    sample.bootOptions = {
      holdClockWhileMediaGated: bootOptions.holdClockWhileMediaGated === true,
      ...(callerAudio !== undefined ? { audio: callerAudio } : (options.audio !== undefined && options.audio !== null ? { audio: options.audio } : {})),
    };
    if (options.preserveDrawingBuffer === true) {
      const callerAttrs = isObjectLike(bootOptions.contextAttributes) && !Array.isArray(bootOptions.contextAttributes)
        ? bootOptions.contextAttributes
        : {};
      bootOptions.contextAttributes = { ...callerAttrs, preserveDrawingBuffer: true };
    }
    if (systemFonts && systemFonts.faces.length > 0) {
      const callerFaces = Array.isArray(bootOptions.fontFaces) ? bootOptions.fontFaces.slice() : null;
      const callerHasBytes = bootOptions.fontBytes !== undefined && bootOptions.fontBytes !== null;
      let appliedSystemFaces = false;
      if (callerFaces) {
        bootOptions.fontFaces = callerFaces.concat(systemFonts.faces);
        appliedSystemFaces = true;
      } else if (!callerHasBytes) {
        bootOptions.fontFaces = systemFonts.faces.slice();
        appliedSystemFaces = true;
      }
      if (appliedSystemFaces && typeof bootOptions.loadFont !== 'function') {
        bootOptions.loadFont = createResilientFontLoader(env);
      }
    }
    const bootInput = {
      env,
      baseUrl,
      shaperWasmBytes,
      options: bootOptions,
    };
    if (options.viewport && typeof options.viewport === 'object') bootInput.viewport = { ...options.viewport };
    else bootInput.viewport = { ...DEFAULT_SAMPLE_VIEWPORT };
    if (typeof options.fetchText === 'function') bootInput.fetchText = options.fetchText;
    if (typeof options.fetchBytes === 'function') bootInput.fetchBytes = options.fetchBytes;

    boot = createBoot(bootInput);
    win.__airSampleBoot = boot;
    await boot.init();
    await boot.start();

    const requestFrame = typeof env.requestAnimationFrame === 'function'
      ? (cb) => env.requestAnimationFrame(cb)
      : (cb) => setTimeout(cb, 16);
    const deadline = nowMsFrom(globals) + timeoutMs;
    for (;;) {
      refresh();
      const diagnosticFailure = sampleFailureFromDiagnostics(sample.diagnostics, runtimeErrors);
      if (diagnosticFailure) {
        throw sampleError(SAMPLE_ERROR_CODES.SCRIPT_FAILED, `sample boot reported failures: ${diagnosticFailure}`);
      }
      if (sample.frameCount >= minFrames) break;
      if (nowMsFrom(globals) >= deadline) {
        throw sampleError(
          SAMPLE_ERROR_CODES.FRAME_TIMEOUT,
          `timed out after ${timeoutMs}ms waiting for ${minFrames} rendered frames (frameCount=${sample.frameCount})`,
        );
      }
      await new Promise((resolve) => { requestFrame(() => resolve()); });
    }

    refresh();
    const finalFailure = sampleFailureFromDiagnostics(sample.diagnostics, runtimeErrors);
    if (finalFailure) {
      throw sampleError(SAMPLE_ERROR_CODES.SCRIPT_FAILED, `sample boot reported failures: ${finalFailure}`);
    }
    sample.ready = true;
    refresh();
    win.__airSample = sample;
    return { sample, boot, env };
  } catch (err) {
    sample.ready = false;
    sample.error = {
      name: err && err.name ? String(err.name) : 'Error',
      code: err && err.code ? String(err.code) : null,
      message: errorMessageOf(err),
    };
    try { refresh(); } catch { /* keep partial evidence */ }
    removePageListeners();
    win.__airSample = sample;
    if (err && typeof err === 'object') err.sample = sample;
    throw err;
  }
}
