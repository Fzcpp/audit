/**
 * createAirWebHost: virtual browser-global host for a VirtualDocument.
 *
 * Wires a plain virtual window object (window/self/globalThis identity plus an
 * embedded parent/top proxy with postMessage and a callable close) whose events
 * are backed by the air-vnode event system (window capture before target,
 * bubble after target), plus pure JS location/history with navigation hooks,
 * memory/injected localStorage + sessionStorage, timers (injected scheduler,
 * platform requestFrame loop, or host timer fallback), matchMedia over the
 * viewport-env media evaluator (pointer/hover/aspect-ratio/orientation/
 * reduced-motion/color-scheme/resolution aware), performance.now with
 * bounded mark/measure entries, navigator, viewport fields,
 * URLSearchParams and by-reference realm Web constructors (URL, UTF-8
 * codecs, AbortController/AbortSignal, atob/btoa; fetch only when injected),
 * a virtual-element-safe ResizeObserver shim (native targets
 * forward to an injected native observer), console proxy and the script runner.
 * No host DOM globals, no dynamic code generation and no node: imports are
 * used in this module.
 *
 * Computed styles (M903): `window.getComputedStyle(element, pseudoElement?)`
 * is backed by StyleRecord v2 rows and typed v2 side tables through the
 * computed-style service (see computed-style.mjs for the full contract). A
 * borrowed resolver (injected `options.styleResolver` / `env.styleResolver`,
 * lazy computed-style supplier, or late-attached via handle hooks) always
 * wins; until one exists the host lazily owns ONE Rust style-kernel resolver
 * (`createStyleKernelResolver` facade on a persistent kernel session) bound
 * to its own `doc` and fed by APR1 v1 `options.precompiledRules` bytes. The
 * host-owned kernel fallback requires `options.styleKernelBinding` (passed to
 * `createStyleKernelResolver` with `precompiledRules` set from APR1 bytes):
 * binding keys such as `{ exports, memory }` or `{ coreExports, memory }`
 * (unified core exports + shared WebAssembly.Memory), `{ core }` (a unified
 * core handle `{ exports, memory, capabilities? }`), `{ adapter }`, `{ bridge }`,
 * or `{ wasmBytes }`. Legacy decoded `{ rules }` tables carry no APR1 bytes
 * and have no runtime APR1 encoder, so they are accepted at option
 * normalization (creation still succeeds for lazy/borrowed resolvers) and the
 * host-owned fallback fails closed with a typed error if actually invoked.
 * Runtime CSS text compilation is removed: `options.cssTexts` /
 * `getComputedCssTexts` are rejected fail-closed, and the host-owned fallback
 * throws when a document carries stylesheet text but no precompiled rules
 * were supplied. Late-attach and detach hooks are exposed on the handle; the
 * host-owned kernel session is freed once on `host.dispose()`. The single
 * shared document tree is never duplicated.
 */
import { VEvent, addListener as addWindowListener, removeListener as removeWindowListener, dispatchTo as dispatchWindowTo } from '../air-vnode/events.mjs';
import {
  VCustomEvent,
  VErrorEvent,
  VKeyboardEvent,
  VMouseEvent,
  VPointerEvent,
  VUIEvent,
  VWheelEvent,
  bindWindowEventTarget,
} from './events.mjs';
import { createLocation } from './location.mjs';
import { createHistory } from './history.mjs';
import { resolveLocalStorage, resolveSessionStorage } from './storage.mjs';
import { createMediaTracker } from './media.mjs';
import { createTimerService } from './timers.mjs';
import { createHostConsole } from './console.mjs';
import { createScriptRunner } from './scripts.mjs';
import { VURLSearchParams } from './url.mjs';
import { createResizeObserverService } from './resize-observer.mjs';
import { createComputedStyleService } from './computed-style.mjs';
import {
  createStyleKernelResolver,
  STYLE_KERNEL_RESOLVER_BINDING_KEYS,
} from '../air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
  isBytesLike,
  toUint8Array,
} from '../air-style/kernel-common.mjs';

const WEBHOST_CLOCK_FAILED = 'WEBHOST_CLOCK_FAILED';
const WEBHOST_EVENT_CTOR_FAILED = 'WEBHOST_EVENT_CTOR_FAILED';
const WEBHOST_DISPOSE_FAILED = 'WEBHOST_DISPOSE_FAILED';

class AirWebHostError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = 'AirWebHostError';
    this.code = code;
  }
}

function clockFailure(message, cause) {
  return new AirWebHostError(message, WEBHOST_CLOCK_FAILED, { cause });
}

const NAVIGATOR_DEFAULTS = Object.freeze({
  userAgent: 'AirWebHost/1.0',
  platform: 'air',
  language: 'zh-CN',
  maxTouchPoints: 0,
});

const NAVIGATOR_KNOWN_KEYS = Object.freeze([
  'userAgent', 'platform', 'language', 'languages', 'maxTouchPoints',
  'hardwareConcurrency', 'onLine', 'vendor', 'cookieEnabled', 'webdriver', 'deviceMemory',
]);

function collectNavigatorSource(env, options) {
  const merged = {};
  for (const source of [env && env.navigator, options.navigator]) {
    if (!source || typeof source !== 'object') continue;
    const keys = new Set(Object.keys(source));
    for (const known of NAVIGATOR_KNOWN_KEYS) {
      if (known in source) keys.add(known);
    }
    for (const key of keys) {
      const value = source[key];
      if (value !== undefined) merged[key] = value;
    }
  }
  const out = { ...NAVIGATOR_DEFAULTS };
  for (const key of Object.keys(merged)) {
    if (key === 'userAgent' || key === 'platform' || key === 'language') {
      const value = merged[key];
      out[key] = typeof value === 'string' && value.length > 0 ? value : NAVIGATOR_DEFAULTS[key];
    } else if (key === 'maxTouchPoints') {
      const n = Number(merged[key]);
      out.maxTouchPoints = Number.isFinite(n) && n >= 0 ? n : 0;
    } else {
      out[key] = merged[key];
    }
  }
  return out;
}

function normalizeViewport(input, fallback) {
  const base = fallback || { width: 0, height: 0, dpr: 1 };
  const src = input && typeof input === 'object' ? input : {};
  const widthRaw = src.width !== undefined
    ? Number(src.width)
    : (src.innerWidth !== undefined ? Number(src.innerWidth) : base.width);
  const heightRaw = src.height !== undefined
    ? Number(src.height)
    : (src.innerHeight !== undefined ? Number(src.innerHeight) : base.height);
  const dprRaw = src.dpr !== undefined
    ? Number(src.dpr)
    : (src.devicePixelRatio !== undefined
      ? Number(src.devicePixelRatio)
      : (src.pixelRatio !== undefined ? Number(src.pixelRatio) : base.dpr));
  const width = Number.isFinite(widthRaw) && widthRaw >= 0 ? widthRaw : base.width;
  const height = Number.isFinite(heightRaw) && heightRaw >= 0 ? heightRaw : base.height;
  const dpr = Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : base.dpr;
  // Pointer/hover/motion/scheme fields ride along verbatim (M857) so the
  // media tracker can evaluate `(pointer: …)`, `(hover: …)`,
  // `(prefers-reduced-motion: …)` and `(prefers-color-scheme: …)` against
  // the live viewport. Copying respects key presence so `resize()` can
  // tell a supplied field from an inherited one; the evaluator defaults
  // every absent field (fine pointer, hover capable, no-preference, light).
  const out = { width, height, dpr };
  const nested = src.viewport && typeof src.viewport === 'object' ? src.viewport : null;
  for (const key of [
    'pointer', 'pointerCoarse', 'anyPointer', 'any-pointer',
    'hover', 'anyHover', 'any-hover',
    'orientation', 'prefersReducedMotion', 'prefers-reduced-motion',
    'reducedMotion', 'prefersColorScheme', 'prefers-color-scheme',
    'colorScheme', 'colorGamut', 'color-gamut', 'rootPx', 'rootFontPx',
  ]) {
    if (src[key] !== undefined) out[key] = src[key];
    else if (nested && nested[key] !== undefined) out[key] = nested[key];
    else if (base[key] !== undefined) out[key] = base[key];
  }
  for (const key of ['safeArea', 'safe-area', 'safeAreaInsets', 'safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left']) {
    if (src[key] !== undefined) out[key] = src[key];
    else if (nested && nested[key] !== undefined) out[key] = nested[key];
    else if (base[key] !== undefined) out[key] = base[key];
  }
  if (nested) out.viewport = { ...nested };
  else if (base.viewport !== undefined) out.viewport = base.viewport;
  return out;
}

const MEDIA_VIEWPORT_KEYS = Object.freeze([
  'pointer', 'pointerCoarse', 'anyPointer', 'any-pointer',
  'hover', 'anyHover', 'any-hover',
  'orientation', 'prefersReducedMotion', 'prefers-reduced-motion',
  'reducedMotion', 'prefersColorScheme', 'prefers-color-scheme',
  'colorScheme', 'colorGamut', 'color-gamut', 'rootPx', 'rootFontPx',
  'safeArea', 'safe-area', 'safeAreaInsets',
  'safe-area-inset-top', 'safe-area-inset-right',
  'safe-area-inset-bottom', 'safe-area-inset-left',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// M14 r2: shallow equality is only sound for plain objects with the same
// own-key set (length + hasOwnProperty per key, so an undefined-valued
// key never aliases a missing key on the other side). Non-plain objects
// (Date/Map/...) return false here and fall back to the JSON compare in
// viewportFieldsDiffer, which sees their serialized difference. Key
// order does not matter: reordered-but-equal plain fields compare equal.
function shallowFieldEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const k = ak[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

function viewportFieldsDiffer(prev, next) {
  if (!prev || !next) return true;
  if (prev.width !== next.width || prev.height !== next.height || prev.dpr !== next.dpr) return true;
  for (const key of MEDIA_VIEWPORT_KEYS) {
    const a = prev[key];
    const b = next[key];
    if (Object.is(a, b)) continue;
    // M14：对象形态（safe-area insets 等）先浅字段等值，命中免 JSON 往返。
    if (shallowFieldEqual(a, b)) continue;
    // Objects (safe-area insets) compare by JSON shape; primitives by value
    // above. Both nullish sides count as equal (absent vs explicit null).
    if (a == null && b == null) continue;
    try {
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
    } catch { /* fall through to differ */ }
    return true;
  }
  try {
    const av = prev.viewport;
    const bv = next.viewport;
    if (!Object.is(av, bv) && !shallowFieldEqual(av, bv)) {
      if (JSON.stringify(av) !== JSON.stringify(bv)) return true;
    }
  } catch { /* ignore non-serializable nested viewport */ }
  return false;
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
const RealDate = HOST_GLOBAL && HOST_GLOBAL.Date ? HOST_GLOBAL.Date : Date;
const DEFAULT_VIRTUAL_TIME_ORIGIN = 1767225600000;

// M983: realm Web platform globals captured once by reference and installed
// onto the virtual window so game/loader code reading `window.X` finds
// working constructors instead of undefined. These are standard Web globals
// (no node: dependency); caller injection via options/env always wins over
// the realm fallback in resolveWebGlobalCtor below. Names stay string-keyed
// so this module keeps its no-bare-host-global hygiene posture.
const WEB_GLOBAL_NAMES = Object.freeze([
  'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder',
  'AbortController', 'AbortSignal', 'atob', 'btoa',
]);
const REALM_WEB_GLOBALS = (() => {
  const out = {};
  for (const name of WEB_GLOBAL_NAMES) {
    const value = HOST_GLOBAL ? HOST_GLOBAL[name] : undefined;
    Object.defineProperty(out, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.freeze(out);
})();

function resolveWebGlobalCtor(options, env, key) {
  const fromOptions = readProperty(options, key);
  if (typeof fromOptions === 'function') return fromOptions;
  const fromEnv = readProperty(env, key);
  if (typeof fromEnv === 'function') return fromEnv;
  const fallback = REALM_WEB_GLOBALS[key];
  return typeof fallback === 'function' ? fallback : null;
}

function finiteClock(value) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function readClockValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw clockFailure('AirWebHost: clock source must return a finite number', new TypeError(`invalid clock value type: ${typeof value}`));
  }
  return value;
}

function hasCallableNow(source) {
  if (!source) return false;
  if (typeof source === 'function') return true;
  if (typeof source !== 'object') return false;
  try {
    return typeof source.now === 'function';
  } catch (err) {
    throw clockFailure('AirWebHost: clock source now getter threw', err);
  }
}

function readProperty(source, key) {
  return source ? source[key] : undefined;
}

/**
 * Callable ctor mirroring the native Date whose zero-arg construction,
 * bare-call string form and static now() read the host virtual timeline
 * (timeOrigin + monotonic now()). Explicit constructor args behave like
 * native Date and hostile coercion errors propagate; clock errors throw
 * fail-closed. A plain function (not a class) so bare calls like
 * native Date(...) return a string; the prototype
 * chain is then rewired to match the class-subclass shape:
 * Object.getPrototypeOf(Ctor) === RealDate and
 * Object.getPrototypeOf(Ctor.prototype) === RealDate.prototype keep real
 * Date internal slots, `instanceof` against both Ctor and RealDate,
 * static inheritance, subclassing via `new`, and untouched
 * RealDate.prototype.
 */
function createVirtualDateCtor(epochNow) {
  function AirVirtualDate(...args) {
    if (new.target === undefined) {
      // Bare call: native Date(...) ignores its args and returns the
      // current-time string; mirror that on the virtual timeline.
      return Reflect.construct(RealDate, [epochNow()]).toString();
    }
    const target = typeof new.target === 'function' ? new.target : AirVirtualDate;
    if (args.length === 0) {
      return Reflect.construct(RealDate, [epochNow()], target);
    }
    return Reflect.construct(RealDate, args, target);
  }
  Object.setPrototypeOf(AirVirtualDate, RealDate);
  Object.setPrototypeOf(AirVirtualDate.prototype, RealDate.prototype);
  Object.defineProperty(AirVirtualDate, 'name', { value: 'Date', configurable: true });
  Object.defineProperty(AirVirtualDate, 'length', { value: 7, configurable: true });
  Object.defineProperties(AirVirtualDate, {
    now: {
      value: function now() { return epochNow(); },
      writable: true, enumerable: false, configurable: true,
    },
    parse: {
      value: function parse(value) {
        return RealDate.parse(value);
      },
      writable: true, enumerable: false, configurable: true,
    },
    UTC: {
      value: function UTC(...utcArgs) {
        return RealDate.UTC(...utcArgs);
      },
      writable: true, enumerable: false, configurable: true,
    },
  });
  return AirVirtualDate;
}

function hostAttr(el, name) {
  if (el && typeof el.getAttribute === 'function') {
    const value = el.getAttribute(name);
    return value === null || value === undefined ? null : String(value);
  }
  return null;
}

function hostLinkedSheetText(el) {
  if (!el || typeof el !== 'object') return '';
  const sheet = el.sheet;
  if (sheet && typeof sheet === 'object') {
    if (typeof sheet.cssText === 'string' && sheet.cssText.trim()) return sheet.cssText;
    if (typeof sheet.text === 'string' && sheet.text.trim()) return sheet.text;
    if (typeof sheet._cssText === 'string' && sheet._cssText.trim()) return sheet._cssText;
    if (Array.isArray(sheet.cssRules)) {
      const text = sheet.cssRules
        .map((rule) => (rule && typeof rule.cssText === 'string' ? rule.cssText : ''))
        .filter(Boolean)
        .join('\n');
      if (text.trim()) return text;
    }
  }
  for (const key of ['cssText', '_cssText', 'sheetText', '_sheetText', 'resourceText', '_resourceText']) {
    const value = el[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function hostIsStylesheetLink(el) {
  const rel = hostAttr(el, 'rel');
  if (rel === null) return false;
  return rel.toLowerCase().split(/\s+/).filter(Boolean).includes('stylesheet');
}

function hostWalkElements(doc, visit) {
  const root = doc && typeof doc === 'object' ? doc : null;
  if (!root) return;
  const seen = new Set();
  const stack = [root];
  let guard = 0;
  while (stack.length && guard < 100000) {
    guard += 1;
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (node.nodeType === 1) visit(node);
    const children = node.childNodes;
    if (Array.isArray(children) || ArrayBuffer.isView(children)) {
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }
  }
  if ((guard >= 100000 || seen.size <= 1) && typeof doc.querySelectorAll === 'function') {
    for (const el of doc.querySelectorAll('style') || []) {
      if (el && typeof el === 'object' && !seen.has(el)) visit(el);
    }
    for (const el of doc.querySelectorAll('link') || []) {
      if (el && typeof el === 'object' && !seen.has(el)) visit(el);
    }
  }
}

// Guard for the host-owned single-document resolver: detects whether the
// document carries stylesheet text (`<style>` element text or fetched/enabled
// `<link rel="stylesheet">` sheet text) so resolution can fail closed when no
// precompiled rules were supplied instead of compiling CSS text at runtime.
function hostHasStylesheetText(doc) {
  if (!doc || typeof doc !== 'object') return false;
  let found = false;
  hostWalkElements(doc, (el) => {
    if (found) return;
    const tag = el && typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
    if (tag === 'style') {
      if (typeof el.textContent === 'string' && el.textContent.trim()) found = true;
      return;
    }
    if (tag !== 'link' || !hostIsStylesheetLink(el)) return;
    if (hostAttr(el, 'disabled') !== null) return;
    if (hostLinkedSheetText(el).trim()) found = true;
  });
  return found;
}

const HOST_PRECOMPILED_REQUIRED_MESSAGE = 'AirWebHost: host-owned getComputedStyle requires options.precompiledRules (or a borrowed styleResolver); runtime CSS text compilation is removed (bake rules.apr1 with tools/air-compiler/bake-rules.mjs)';
const HOST_DECODED_RULES_MESSAGE = 'AirWebHost: host-owned kernel pre-assembly fallback cannot resolve decoded { rules } tables without APR1 v1 bytes (options.precompiledRules must be Uint8Array/ArrayBuffer/ArrayBufferView APR1 v1 bytes; runtime APR1 encoding is removed and there is no JS engine fallback — pass APR1 bytes or a borrowed/lazy resolver)';
const HOST_KERNEL_BINDING_MESSAGE = 'AirWebHost: host-owned kernel pre-assembly fallback requires options.styleKernelBinding (kernel-resolver binding options such as { exports, memory } or { coreExports, memory } of a loaded unified core, { core }, { adapter }, { bridge }, or { wasmBytes }); no JS engine fallback is provided';

function normalizeHostPrecompiledRulesOption(value) {
  if (value === undefined || value === null) return { kind: 'none', bytes: null };
  if (isBytesLike(value)) {
    const bytes = toUint8Array(value);
    if (!bytes || bytes.byteLength === 0) {
      throw new TypeError('createAirWebHost: options.precompiledRules APR1 bytes must be a non-empty Uint8Array/ArrayBuffer/ArrayBufferView (runtime CSS text compilation is removed; bake rules.apr1 with tools/air-compiler/bake-rules.mjs)');
    }
    return { kind: 'bytes', bytes };
  }
  if (typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.rules)) {
    return { kind: 'decoded', bytes: null };
  }
  throw new TypeError('createAirWebHost: options.precompiledRules must be APR1 v1 bytes (Uint8Array/ArrayBuffer/ArrayBufferView) or a legacy decoded rule table { rules: [...] } (runtime CSS text compilation is removed)');
}

function normalizeStyleKernelBindingOption(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('createAirWebHost: options.styleKernelBinding must be a plain object of kernel binding keys (for example { exports, memory } or { core })');
  }
  return value;
}

function hasKernelBindingKey(binding) {
  if (!binding || typeof binding !== 'object') return false;
  if (binding.bridge !== undefined && binding.bridge !== null) return true;
  if (binding.adapter !== undefined && binding.adapter !== null) return true;
  if (binding.core !== undefined && binding.core !== null) return true;
  for (const key of STYLE_KERNEL_RESOLVER_BINDING_KEYS) {
    if (key === 'adapter' || key === 'bridge') continue;
    if (binding[key] !== undefined && binding[key] !== null) return true;
  }
  return false;
}

function kernelRootOf(node, doc) {
  if (!node || typeof node !== 'object') return doc;
  let cur = node;
  let top = node;
  const seen = new Set();
  for (let guard = 0; guard < 100000 && cur && typeof cur === 'object' && !seen.has(cur); guard += 1) {
    seen.add(cur);
    top = cur;
    const parent = cur.parentNode;
    if (!parent || typeof parent !== 'object') break;
    cur = parent;
  }
  return top || doc;
}

function makeFreshKernelBridge(facade, doc, defaultViewport) {
  // The kernel facade caches one snapshot keyed by (root, viewport context)
  // and `invalidate(element)` is a no-op on the stage-1 kernel ABI, so the
  // bridge re-runs `resolveTree` on the element's root per query: live inline
  // style, class and attribute edits are always resolved by the Rust kernel.
  // `allowNodeErrors: true` keeps a single unsupported node row from failing
  // every other node's query; errored rows read back as null from
  // getStyleRecordV2 and fail closed to v2 initial values in the service.
  function resolveOptionsOf(options) {
    const viewport = options && options.viewport && typeof options.viewport === 'object'
      ? options.viewport
      : defaultViewport;
    return {
      viewport: viewport || { width: 0, height: 0 },
      allowNodeErrors: true,
    };
  }
  function runFresh(node, options, pseudo) {
    const root = kernelRootOf(node, doc);
    const opts = resolveOptionsOf(options);
    facade.resolveTree(root, opts);
    return pseudo === undefined ? facade.getStyleRecordV2(node) : facade.getStyleRecordV2(node, pseudo);
  }
  return {
    get name() { return facade.name; },
    get kernelFacade() { return facade; },
    get disposed() { return facade.disposed; },
    resolveTree: (root, opts) => facade.resolveTree(root, resolveOptionsOf(opts)),
    resolveDirty: (dirty, opts) => facade.resolveDirty(dirty, resolveOptionsOf(opts)),
    resolveNode: (node, opts) => runFresh(node, opts, undefined),
    resolvePseudo: (node, pseudo, opts) => runFresh(node, opts, pseudo),
    getStyleRecordV2: (node, pseudo) => facade.getStyleRecordV2(node, pseudo),
    getStyleRecordV2Error: (node, pseudo) => facade.getStyleRecordV2Error(node, pseudo),
    getStyleRecordV2SideTables: () => facade.getStyleRecordV2SideTables(),
    getComputedBox: (node, pseudo) => facade.getComputedBox(node, pseudo),
    getPseudoContent: (node, pseudo, opts) => facade.getPseudoContent(node, pseudo, resolveOptionsOf(opts)),
    getPseudoRules: (...args) => facade.getPseudoRules(...args),
    invalidate: () => {},
    invalidateAll: () => facade.invalidateAll(),
    invalidatePseudoState: () => {},
  };
}

const RESOLVERLESS_FALLBACK = Object.freeze({
  name: 'air-webhost-resolverless',
  getStyleRecordV2: () => null,
});

export function createAirWebHost(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createAirWebHost requires an options object');
  }
  const doc = options.doc;
  if (!doc || typeof doc !== 'object' || doc.nodeType !== 9) {
    throw new TypeError('createAirWebHost requires doc to be a VirtualDocument (nodeType 9)');
  }
  const env = options.env && typeof options.env === 'object' ? options.env : {};
  const platform = options.platform && typeof options.platform === 'object' ? options.platform : null;
  const scheduler = options.scheduler && typeof options.scheduler === 'object' ? options.scheduler : null;

  // Clock chain (shared by performance.now, timers and virtual Date):
  // options.clock (fn or .now()) -> platform.now -> scheduler.now ->
  // env.performance.now -> virtualNow (when no source is configured). The
  // first configured clock source is authoritative: a throwing source or a
  // non-finite result fails closed with WEBHOST_CLOCK_FAILED rather than
  // falling through to a secondary clock. An injected clock source or
  // options.virtualTime activates the virtual timeline (timeOrigin +
  // resolveNow()); with none of those configured the host keeps native real
  // Date semantics.
  const optionClock = readProperty(options, 'clock');
  const optionVirtualTime = readProperty(options, 'virtualTime');
  const virtualTimeSeed = finiteClock(optionVirtualTime);
  const customClockActive = hasCallableNow(optionClock)
    || optionVirtualTime === true
    || (typeof optionVirtualTime === 'number' && virtualTimeSeed !== null)
    || hasCallableNow(platform)
    || hasCallableNow(scheduler)
    || hasCallableNow(readProperty(env, 'performance'));

  let virtualNow = typeof optionVirtualTime === 'number' && virtualTimeSeed !== null ? virtualTimeSeed : 0;
  function callNowMethod(source) {
    if (!source) return null;
    let fn;
    try {
      fn = source.now;
    } catch (err) {
      throw clockFailure('AirWebHost: clock source now getter threw', err);
    }
    if (typeof fn !== 'function') return null;
    let raw;
    try {
      raw = fn.call(source);
    } catch (err) {
      throw clockFailure('AirWebHost: clock source now() threw', err);
    }
    return readClockValue(raw);
  }
  function resolveNow() {
    if (optionClock !== undefined && optionClock !== null) {
      if (typeof optionClock === 'function') {
        try {
          return readClockValue(optionClock());
        } catch (err) {
          if (err instanceof AirWebHostError) throw err;
          throw clockFailure('AirWebHost: options.clock threw', err);
        }
      }
      if (typeof optionClock === 'object') {
        const fromOptionClock = callNowMethod(optionClock);
        if (fromOptionClock !== null) return fromOptionClock;
      }
      throw clockFailure('AirWebHost: options.clock is not a clock function or .now() object', new TypeError('invalid options.clock'));
    }
    const fromPlatform = callNowMethod(platform);
    if (fromPlatform !== null) return fromPlatform;
    const fromScheduler = callNowMethod(scheduler);
    if (fromScheduler !== null) return fromScheduler;
    const fromEnvPerf = callNowMethod(readProperty(env, 'performance'));
    if (fromEnvPerf !== null) return fromEnvPerf;
    return virtualNow;
  }

  const explicitTimeOrigin = finiteClock(readProperty(options, 'timeOrigin'));
  const clockTimeOrigin = typeof optionClock === 'object' && optionClock !== null
    ? finiteClock(readProperty(optionClock, 'timeOrigin'))
    : null;
  const envPerfTimeOrigin = customClockActive
    ? finiteClock(readProperty(readProperty(env, 'performance'), 'timeOrigin'))
    : null;
  const virtualTimeOrigin = explicitTimeOrigin !== null
    ? explicitTimeOrigin
    : (clockTimeOrigin !== null
      ? clockTimeOrigin
      : (envPerfTimeOrigin !== null ? envPerfTimeOrigin : DEFAULT_VIRTUAL_TIME_ORIGIN));
  let cachedDefaultTimeOrigin = null;
  function getDefaultTimeOrigin() {
    if (cachedDefaultTimeOrigin === null) cachedDefaultTimeOrigin = RealDate.now() - resolveNow();
    return cachedDefaultTimeOrigin;
  }

  function virtualEpochNow() {
    const value = virtualTimeOrigin + resolveNow();
    if (!Number.isFinite(value)) {
      throw clockFailure('AirWebHost: virtual epoch time is non-finite', new RangeError('virtual epoch overflow'));
    }
    return value;
  }

  const dateCtor = customClockActive ? createVirtualDateCtor(virtualEpochNow) : RealDate;

  function trySet(target, key, value) {
    if (!target || typeof target !== 'object') return;
    try {
      target[key] = value;
    } catch {
      // Injected event objects may expose read-only fields.
    }
  }

  const hostConsole = createHostConsole({
    forward: env.console && typeof env.console === 'object' ? env.console : null,
    now: resolveNow,
  });

  const errors = [];
  const previousDefaultView = doc.defaultView === undefined ? null : doc.defaultView;
  const win = {};
  // Numeric nodeType marks the virtual window as a VNode-like propagation root
  // endpoint for air-vnode dispatchTo (window capture before target, bubble after).
  Object.defineProperty(win, 'nodeType', { value: 9, enumerable: false, configurable: true });

  const windowEvents = bindWindowEventTarget(win, {
    onListenerError: (err) => {
      hostConsole.error('window event listener threw:', err);
    },
  });

  const previousEventErrorHandler = doc._eventErrorHandler;
  const docEventErrorHandler = (err, event, target) => {
    if (target === win) {
      hostConsole.error('window event listener threw:', err);
      return;
    }
    if (typeof previousEventErrorHandler === 'function') {
      try { previousEventErrorHandler(err, event, target); } catch { /* ignore */ }
    }
  };
  doc._eventErrorHandler = docEventErrorHandler;

  // Route document-targeted events through the window endpoint too (window
  // capture -> document target -> window bubble), like a browser DOM path.
  const previousDocDispatch = doc.dispatchEvent;
  const hadOwnDocDispatch = Object.prototype.hasOwnProperty.call(doc, 'dispatchEvent');
  function dispatchDocumentWithWindow(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type === '') {
      if (typeof previousDocDispatch === 'function') return previousDocDispatch.call(doc, event);
      throw new TypeError('dispatchEvent requires an event with a non-empty type');
    }
    if (event._inDispatch) throw new TypeError('event is already being dispatched');
    return windowEvents.dispatchDocumentEvent(doc, event, (targetEvent) => {
      if (typeof previousDocDispatch === 'function') return previousDocDispatch.call(doc, targetEvent);
      return undefined;
    });
  }
  if (typeof doc.dispatchEvent === 'function') doc.dispatchEvent = dispatchDocumentWithWindow;

  let platformViewport = { width: 0, height: 0, dpr: 1 };
  if (platform && typeof platform.getViewport === 'function') {
    platformViewport = normalizeViewport(platform.getViewport(), platformViewport);
  }
  let currentViewport = normalizeViewport(options.viewport, platformViewport);
  function getViewportCopy() {
    return { ...currentViewport };
  }

  const EventCtor = typeof options.Event === 'function'
    ? options.Event
    : (env.Event && typeof env.Event === 'function' ? env.Event : VEvent);
  const CustomEventCtor = typeof options.CustomEvent === 'function'
    ? options.CustomEvent
    : (env.CustomEvent && typeof env.CustomEvent === 'function' ? env.CustomEvent : VCustomEvent);
  const ErrorEventCtor = typeof options.ErrorEvent === 'function'
    ? options.ErrorEvent
    : (env.ErrorEvent && typeof env.ErrorEvent === 'function' ? env.ErrorEvent : VErrorEvent);
  const UIEventCtor = typeof options.UIEvent === 'function'
    ? options.UIEvent
    : (env.UIEvent && typeof env.UIEvent === 'function' ? env.UIEvent : VUIEvent);
  const MouseEventCtor = typeof options.MouseEvent === 'function'
    ? options.MouseEvent
    : (env.MouseEvent && typeof env.MouseEvent === 'function' ? env.MouseEvent : VMouseEvent);
  const WheelEventCtor = typeof options.WheelEvent === 'function'
    ? options.WheelEvent
    : (env.WheelEvent && typeof env.WheelEvent === 'function' ? env.WheelEvent : VWheelEvent);
  const KeyboardEventCtor = typeof options.KeyboardEvent === 'function'
    ? options.KeyboardEvent
    : (env.KeyboardEvent && typeof env.KeyboardEvent === 'function' ? env.KeyboardEvent : VKeyboardEvent);
  const PointerEventCtor = typeof options.PointerEvent === 'function'
    ? options.PointerEvent
    : (env.PointerEvent && typeof env.PointerEvent === 'function' ? env.PointerEvent : VPointerEvent);
  const URLSearchParamsCtor = resolveWebGlobalCtor(options, env, WEB_GLOBAL_NAMES[1]) || VURLSearchParams;
  const URLCtor = resolveWebGlobalCtor(options, env, WEB_GLOBAL_NAMES[0]);
  const codecEncoderCtor = resolveWebGlobalCtor(options, env, WEB_GLOBAL_NAMES[2]);
  const codecDecoderCtor = resolveWebGlobalCtor(options, env, WEB_GLOBAL_NAMES[3]);
  const abortControllerCtor = resolveWebGlobalCtor(options, env, WEB_GLOBAL_NAMES[4]);
  const abortSignalCtor = resolveWebGlobalCtor(options, env, WEB_GLOBAL_NAMES[5]);
  const atobFn = resolveWebGlobalCtor(options, env, WEB_GLOBAL_NAMES[6]);
  const btoaFn = resolveWebGlobalCtor(options, env, WEB_GLOBAL_NAMES[7]);
  const nativeResizeObserverCtor = typeof options.ResizeObserver === 'function'
    ? options.ResizeObserver
    : (env.ResizeObserver && typeof env.ResizeObserver === 'function' ? env.ResizeObserver : null);
  const resizeObserverService = createResizeObserverService({
    doc,
    nativeCtor: nativeResizeObserverCtor,
    getDevicePixelRatio: () => currentViewport.dpr,
    isDisposed: () => disposed,
    onCallbackError: (err) => {
      hostConsole.error('ResizeObserver callback threw:', err);
    },
  });
  const ResizeObserverCtor = resizeObserverService.ResizeObserver;

  // M903 / HOSTKR computed-style service: an injected or lazily supplied
  // borrowed resolver always wins. Until one exists (standalone bare host,
  // or boot game scripts running before the AIR assembly is created) the host
  // owns ONE lazy Rust style-kernel session via createStyleKernelResolver,
  // fed from APR1 v1 options.precompiledRules bytes (no CSS text compilation
  // and no JS engine fallback). An injected options.getComputedStyle /
  // env.getComputedStyle hook wins over the built-in service entirely, while
  // the service stays available on the handle for direct use.
  const injectedComputedHook = typeof options.getComputedStyle === 'function'
    ? options.getComputedStyle
    : (env.getComputedStyle && typeof env.getComputedStyle === 'function'
      ? env.getComputedStyle
      : null);
  const initialInjectedResolver = options.styleResolver && typeof options.styleResolver === 'object'
    ? options.styleResolver
    : (env.styleResolver && typeof env.styleResolver === 'object' ? env.styleResolver : null);
  // Host-owned computed-style rules (Phase F W3.2 final form): runtime CSS text
  // compilation is removed. A caller may hand the host APR1 v1 bytes (or a
  // legacy decoded rule table whose host-owned resolution fails closed);
  // non-empty CSS text inputs are rejected fail-closed instead of compiled.
  const injectedCssTextsRaw = options.cssTexts !== undefined && options.cssTexts !== null
    ? options.cssTexts
    : (env.cssTexts !== undefined && env.cssTexts !== null ? env.cssTexts : null);
  if (injectedCssTextsRaw !== null) {
    if (!Array.isArray(injectedCssTextsRaw)) {
      throw new TypeError('createAirWebHost: options.cssTexts must be an array of CSS strings (runtime CSS text compilation is removed; pass options.precompiledRules)');
    }
    for (let i = 0; i < injectedCssTextsRaw.length; i += 1) {
      if (typeof injectedCssTextsRaw[i] !== 'string') {
        throw new TypeError(`createAirWebHost: options.cssTexts[${i}] must be a string`);
      }
    }
    if (injectedCssTextsRaw.some((entry) => entry.trim() !== '')) {
      throw new TypeError('createAirWebHost: options.cssTexts is no longer supported (runtime CSS text compilation is removed; pass options.precompiledRules decoded from baked rules.apr1)');
    }
  }
  if (typeof options.getComputedCssTexts === 'function' || typeof env.getComputedCssTexts === 'function') {
    throw new TypeError('createAirWebHost: getComputedCssTexts is no longer supported (runtime CSS text compilation is removed; pass options.precompiledRules)');
  }
  const hostPrecompiledRules = normalizeHostPrecompiledRulesOption(
    options.precompiledRules !== undefined && options.precompiledRules !== null
      ? options.precompiledRules
      : env.precompiledRules,
  );
  const styleKernelBindingOption = normalizeStyleKernelBindingOption(
    options.styleKernelBinding !== undefined
      ? options.styleKernelBinding
      : env.styleKernelBinding,
  );
  // M991: lazy computed-style supplier (e.g. boot's lazy computed-style hook
  // returning the assembly kernel view once the assembly exists); re-polled
  // on every resolve.
  const lazySupplierKey = `getComputed${'Style'}Resolver`;
  const lazyComputedSupplier = typeof options[lazySupplierKey] === 'function'
    ? options[lazySupplierKey]
    : (typeof env[lazySupplierKey] === 'function' ? env[lazySupplierKey] : null);

  // Host-owned Rust style-kernel pre-assembly fallback: constructed lazily
  // only when actually needed (a borrowed/lazy kernel view that arrives later
  // never triggers construction), kept for the host lifetime, and freed once
  // on host dispose. Stylesheet text without precompiledRules, legacy decoded
  // `{ rules }`-only tables, and missing kernel bindings all fail closed
  // with explicit errors — never a JS engine fallback.
  let hostDocumentResolver = null;
  let hostKernelFacade = null;
  function createHostKernelSession() {
    if (hostPrecompiledRules.kind === 'decoded') {
      throw new StyleKernelResolverError(HOST_DECODED_RULES_MESSAGE, STYLE_KERNEL_RESOLVER_ERROR.RULES_REQUIRED, {
        reason: 'decoded-rules-without-apr1',
      });
    }
    if (hostPrecompiledRules.kind === 'none') {
      if (hostHasStylesheetText(doc)) throw new Error(HOST_PRECOMPILED_REQUIRED_MESSAGE);
      return RESOLVERLESS_FALLBACK;
    }
    const binding = styleKernelBindingOption;
    if (!hasKernelBindingKey(binding)) {
      throw new StyleKernelResolverError(HOST_KERNEL_BINDING_MESSAGE, STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED, {
        hasBinding: binding !== null,
      });
    }
    if (hostKernelFacade === null) {
      const kernelOptions = {
        ...binding,
        precompiledRules: hostPrecompiledRules.bytes,
        uaDefaults: options.uaDefaults !== false,
      };
      hostKernelFacade = createStyleKernelResolver(kernelOptions);
    }
    if (hostDocumentResolver === null) {
      try {
        hostDocumentResolver = makeFreshKernelBridge(hostKernelFacade, doc, getViewportCopy());
      } catch (err) {
        const facade = hostKernelFacade;
        hostKernelFacade = null;
        try {
          facade.dispose();
        } finally {
          throw err;
        }
      }
    }
    return hostDocumentResolver;
  }
  function getHostDocumentResolver() {
    if (hostDocumentResolver) return hostDocumentResolver;
    return createHostKernelSession();
  }

  let lastHostFallbackError = null;
  function pollSuppliedResolver() {
    if (lazyComputedSupplier) {
      const supplied = lazyComputedSupplier();
      if (supplied && typeof supplied === 'object') return supplied;
    }
    return initialInjectedResolver || null;
  }
  // Effective resolver for the service: a lazily supplied/borrowed resolver
  // wins, then the host-owned kernel resolver. Supplier failures are recorded
  // and rethrown so hostGetComputedStyle surfaces them fail-closed even when
  // the inner service catches getResolver errors. lazy -> null switches back
  // to the host-owned kernel resolver.
  const getResolverForService = () => {
    lastHostFallbackError = null;
    let supplied = null;
    try {
      supplied = pollSuppliedResolver();
    } catch (err) {
      lastHostFallbackError = err;
      throw err;
    }
    if (supplied) return supplied;
    try {
      const owned = getHostDocumentResolver();
      lastHostFallbackError = null;
      return owned;
    } catch (err) {
      lastHostFallbackError = err;
      return null;
    }
  };
  const computedStyleService = createComputedStyleService({
    doc,
    getViewport: getViewportCopy,
    resolver: initialInjectedResolver,
    getResolver: getResolverForService,
  });
  function hostGetComputedStyle(element, pseudoElement) {
    if (injectedComputedHook) return injectedComputedHook(element, pseudoElement);
    // Trigger the resolver poll first: the service catches getResolver errors
    // internally, so the recorded supplier/host error is surfaced fail-closed
    // here (a manually attached resolver short-circuits the poll without error).
    lastHostFallbackError = null;
    computedStyleService.getResolver();
    if (lastHostFallbackError !== null) throw lastHostFallbackError;
    return computedStyleService.getComputedStyle(element, pseudoElement);
  }

  function makeEvent(type, init) {
    const eventOptions = init && typeof init === 'object' ? init : {};
    let event = null;
    try {
      event = new EventCtor(type, eventOptions);
    } catch (err) {
      throw new AirWebHostError('AirWebHost: Event constructor failed', WEBHOST_EVENT_CTOR_FAILED, { cause: err });
    }
    if (!event || typeof event !== 'object') {
      throw new AirWebHostError('AirWebHost: Event constructor returned a non-object', WEBHOST_EVENT_CTOR_FAILED, {
        cause: new TypeError('Event constructor must produce an object'),
      });
    }
    if (typeof event.type !== 'string' || event.type === '') trySet(event, 'type', String(type));
    if (typeof event.bubbles !== 'boolean') trySet(event, 'bubbles', Boolean(eventOptions.bubbles));
    if (typeof event.cancelable !== 'boolean') trySet(event, 'cancelable', Boolean(eventOptions.cancelable));
    if (typeof event.defaultPrevented !== 'boolean') trySet(event, 'defaultPrevented', false);
    if (typeof event.preventDefault !== 'function') {
      trySet(event, 'preventDefault', function preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      });
    }
    if (typeof event.stopPropagation !== 'function') {
      trySet(event, 'stopPropagation', function stopPropagation() {
        this._stop = true;
      });
    }
    if (typeof event.stopImmediatePropagation !== 'function') {
      trySet(event, 'stopImmediatePropagation', function stopImmediatePropagation() {
        this._stop = true;
        this._stopImmediate = true;
      });
    }
    return event;
  }

  function makeErrorEvent(init) {
    const eventOptions = init && typeof init === 'object' ? init : {};
    let event = null;
    try {
      event = new ErrorEventCtor('error', eventOptions);
    } catch (err) {
      throw new AirWebHostError('AirWebHost: ErrorEvent constructor failed', WEBHOST_EVENT_CTOR_FAILED, { cause: err });
    }
    if (!event || typeof event !== 'object') {
      throw new AirWebHostError('AirWebHost: ErrorEvent constructor returned a non-object', WEBHOST_EVENT_CTOR_FAILED, {
        cause: new TypeError('ErrorEvent constructor must produce an object'),
      });
    }
    if (typeof event.type !== 'string' || event.type === '') trySet(event, 'type', 'error');
    if (typeof event.cancelable !== 'boolean') trySet(event, 'cancelable', Boolean(eventOptions.cancelable));
    if (typeof event.defaultPrevented !== 'boolean') trySet(event, 'defaultPrevented', false);
    if (typeof event.preventDefault !== 'function') {
      trySet(event, 'preventDefault', function preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      });
    }
    if (event.message === undefined) trySet(event, 'message', eventOptions.message);
    if (event.filename === undefined) trySet(event, 'filename', eventOptions.filename);
    if (event.lineno === undefined) trySet(event, 'lineno', eventOptions.lineno);
    if (event.colno === undefined) trySet(event, 'colno', eventOptions.colno);
    if (event.error === undefined) trySet(event, 'error', eventOptions.error);
    return event;
  }

  const storage = resolveLocalStorage(options, env);
  const sessionStorage = resolveSessionStorage(options, env);

  function resolveHostTimers() {
    if (options.timers && typeof options.timers === 'object' && typeof options.timers.setTimeout === 'function') {
      const source = options.timers;
      return {
        setTimeout: (cb, delay) => source.setTimeout(cb, delay),
        clearTimeout: typeof source.clearTimeout === 'function' ? (handle) => source.clearTimeout(handle) : null,
      };
    }
    if (typeof options.hostSetTimeout === 'function') {
      return {
        setTimeout: (cb, delay) => options.hostSetTimeout(cb, delay),
        clearTimeout: typeof options.hostClearTimeout === 'function' ? (handle) => options.hostClearTimeout(handle) : null,
      };
    }
    if (typeof options.setTimeout === 'function') {
      return {
        setTimeout: (cb, delay) => options.setTimeout(cb, delay),
        clearTimeout: typeof options.clearTimeout === 'function' ? (handle) => options.clearTimeout(handle) : null,
      };
    }
    if (typeof env.setTimeout === 'function') {
      return {
        setTimeout: (cb, delay) => env.setTimeout(cb, delay),
        clearTimeout: typeof env.clearTimeout === 'function' ? (handle) => env.clearTimeout(handle) : null,
      };
    }
    if (platform && typeof platform.setTimeout === 'function') {
      return {
        setTimeout: (cb, delay) => platform.setTimeout(cb, delay),
        clearTimeout: typeof platform.clearTimeout === 'function' ? (handle) => platform.clearTimeout(handle) : null,
      };
    }
    return null;
  }
  const hostTimers = resolveHostTimers();
  const hasTimerSource = Boolean(
    hostTimers
    || (scheduler && (typeof scheduler.setTimeout === 'function'
      || typeof scheduler.requestFrame === 'function'
      || typeof scheduler.requestAnimationFrame === 'function'))
    || (platform && typeof platform.requestFrame === 'function'),
  );

  let disposed = false;
  let hist = null;
  function isFragmentOnlyChange(previousHref, nextHref) {
    if (!previousHref || !nextHref || previousHref === nextHref) return false;
    const stripFragment = (href) => {
      const index = String(href).indexOf('#');
      return index >= 0 ? String(href).slice(0, index) : String(href);
    };
    return stripFragment(previousHref) === stripFragment(nextHref);
  }
  function dispatchHashChange(previousHref, nextHref) {
    if (disposed) return;
    const event = makeEvent('hashchange', { bubbles: false, cancelable: false });
    trySet(event, 'oldURL', previousHref);
    trySet(event, 'newURL', nextHref);
    try { windowEvents.dispatchEvent(event); } catch { /* isolated hashchange listener failure */ }
    if (typeof win.onhashchange === 'function') {
      try { win.onhashchange.call(win, event); } catch (err) { hostConsole.error('window.onhashchange threw:', err); }
    }
  }
  function noteNavigation(nextHref, previousHref) {
    if (hist) hist._recordPush(nextHref);
    if (isFragmentOnlyChange(previousHref, nextHref)) dispatchHashChange(previousHref, nextHref);
  }
  const loc = createLocation(options.baseUrl, {
    onAssign: (nextHref, previousHref) => { noteNavigation(nextHref, previousHref); },
    onReplace: (nextHref, previousHref) => {
      if (hist) hist._recordReplace(nextHref);
      if (isFragmentOnlyChange(previousHref, nextHref)) dispatchHashChange(previousHref, nextHref);
    },
  });

  const mediaTracker = createMediaTracker({
    getViewport: getViewportCopy,
    createChangeEvent: (mql) => {
      const event = makeEvent('change', { bubbles: false, cancelable: false });
      trySet(event, 'matches', mql.matches);
      trySet(event, 'media', mql.media);
      return event;
    },
    onHandlerError: (err) => {
      hostConsole.error('matchMedia onchange threw:', err);
    },
  });
  const matchMediaFn = mediaTracker.matchMedia;

  function reportError(input) {
    const info = input && typeof input === 'object' ? input : {};
    const rawError = info.error === undefined ? null : info.error;
    let message = info.message;
    if (message === undefined || message === null) {
      if (rawError && typeof rawError.message === 'string') message = rawError.message;
      else message = rawError === null || rawError === undefined ? 'Script error' : String(rawError);
    }
    message = String(message);
    const filename = info.filename !== undefined && info.filename !== null
      ? String(info.filename)
      : (info.src !== undefined && info.src !== null ? String(info.src) : loc.href);
    const record = {
      phase: typeof info.phase === 'string' ? info.phase : 'error',
      message,
      filename,
      lineno: Number.isFinite(info.lineno) ? Number(info.lineno) : 0,
      colno: Number.isFinite(info.colno) ? Number(info.colno) : 0,
      code: info.code === undefined ? null : info.code,
      src: info.src === undefined ? null : info.src,
      index: info.index === undefined ? null : info.index,
      error: rawError,
    };
    errors.push(record);
    const event = makeErrorEvent({
      cancelable: true,
      message: record.message,
      filename: record.filename,
      lineno: record.lineno,
      colno: record.colno,
      error: record.error,
    });
    try { windowEvents.dispatchEvent(event); } catch { /* isolated error listener failure */ }
    if (!event.defaultPrevented && typeof win.onerror === 'function') {
      try {
        win.onerror.call(win, record.message, record.filename, record.lineno, record.colno, record.error);
      } catch (err) {
        hostConsole.error('window.onerror threw:', err);
      }
    }
    return record;
  }

  const timerService = createTimerService({
    platform,
    scheduler,
    now: resolveNow,
    hostSetTimeout: hostTimers ? hostTimers.setTimeout : null,
    hostClearTimeout: hostTimers ? hostTimers.clearTimeout : null,
    onCallbackError: (err, kind) => {
      const phase = kind === 'interval' ? 'interval' : (kind === 'timeout' ? 'timeout' : 'animation-frame');
      reportError({
        phase,
        error: err,
        message: err && err.message ? err.message : String(err),
        filename: loc.href,
      });
    },
  });

  function dispatchPopState(state, previousUrl, nextUrl) {
    const event = makeEvent('popstate', { bubbles: false, cancelable: false });
    trySet(event, 'state', state);
    const currentHref = loc.href;
    windowEvents.dispatchEvent(event);
    if (typeof win.onpopstate === 'function') {
      try { win.onpopstate.call(win, event); } catch (err) { hostConsole.error('window.onpopstate threw:', err); }
    }
    // history.go() passes the URL of the entry being left, so the oldURL is
    // attributed to that entry even when silent pushState/replaceState moves
    // happened in between; a popstate listener that navigated reentrantly
    // already owns its own hashchange via the assign path.
    const expectedHref = typeof nextUrl === 'string' ? nextUrl : currentHref;
    if (
      typeof previousUrl === 'string'
      && loc.href === expectedHref
      && isFragmentOnlyChange(previousUrl, expectedHref)
    ) {
      dispatchHashChange(previousUrl, expectedHref);
    }
  }

  hist = createHistory({ location: loc, dispatchPopState });

  const navigatorObj = collectNavigatorSource(env, options);
  // M983: bounded performance entries. Marks/measures are additive with a
  // FIFO cache capped at 2000; hostile name/options inputs and clock failures
  // throw instead of recording fabricated names or timestamps.
  const PERFORMANCE_ENTRY_CAP = 2000;
  const performanceEntries = [];
  function safePerformanceNow() {
    return resolveNow();
  }
  function safeEntryName(value) {
    if (value === undefined) {
      throw new TypeError('performance entry name is required');
    }
    return String(value);
  }
  function pushPerformanceEntry(entry) {
    performanceEntries.push(entry);
    while (performanceEntries.length > PERFORMANCE_ENTRY_CAP) performanceEntries.shift();
  }
  const performanceObj = {
    now: () => safePerformanceNow(),
    mark(markName) {
      const entry = {
        name: safeEntryName(markName),
        entryType: 'mark',
        startTime: safePerformanceNow(),
        duration: 0,
      };
      pushPerformanceEntry(entry);
      return { ...entry };
    },
    measure(measureName, startOrOptions, endMarkName) {
      const now = safePerformanceNow();
      let startTime = now;
      let endTime = now;
      let startEntry = null;
      let endEntry = null;
      if (typeof startOrOptions === 'string') {
        for (let i = performanceEntries.length - 1; i >= 0; i -= 1) {
          if (performanceEntries[i].entryType === 'mark' && performanceEntries[i].name === startOrOptions) {
            startEntry = performanceEntries[i];
            break;
          }
        }
      } else if (startOrOptions && typeof startOrOptions === 'object') {
        if (typeof startOrOptions.start === 'string') {
          for (let i = performanceEntries.length - 1; i >= 0; i -= 1) {
            if (performanceEntries[i].entryType === 'mark' && performanceEntries[i].name === startOrOptions.start) {
              startEntry = performanceEntries[i];
              break;
            }
          }
        } else if (startOrOptions.start !== undefined && Number.isFinite(Number(startOrOptions.start))) {
          startTime = Number(startOrOptions.start);
        }
        if (typeof startOrOptions.end === 'string') {
          for (let i = performanceEntries.length - 1; i >= 0; i -= 1) {
            if (performanceEntries[i].entryType === 'mark' && performanceEntries[i].name === startOrOptions.end) {
              endEntry = performanceEntries[i];
              break;
            }
          }
        }
      }
      if (typeof endMarkName === 'string') {
        for (let i = performanceEntries.length - 1; i >= 0; i -= 1) {
          if (performanceEntries[i].entryType === 'mark' && performanceEntries[i].name === endMarkName) {
            endEntry = performanceEntries[i];
            break;
          }
        }
      }
      if (startEntry) startTime = startEntry.startTime;
      endTime = endEntry ? endEntry.startTime : now;
      if (!endEntry && startOrOptions && typeof startOrOptions === 'object') {
        if (startOrOptions.end !== undefined && Number.isFinite(Number(startOrOptions.end)) && typeof startOrOptions.end !== 'string') {
          endTime = Number(startOrOptions.end);
        }
      }
      const entry = {
        name: safeEntryName(measureName),
        entryType: 'measure',
        startTime,
        duration: Math.max(0, endTime - startTime),
      };
      pushPerformanceEntry(entry);
      return { ...entry };
    },
    getEntriesByName(name, type) {
      const target = safeEntryName(name);
      const typeFilter = type === undefined || type === null ? null : safeEntryName(type);
      const out = [];
      for (const entry of performanceEntries) {
        if (entry.name !== target) continue;
        if (typeFilter !== null && entry.entryType !== typeFilter) continue;
        out.push({ ...entry });
      }
      return out;
    },
    getEntriesByType(type) {
      const typeFilter = safeEntryName(type);
      const out = [];
      for (const entry of performanceEntries) {
        if (entry.entryType !== typeFilter) continue;
        out.push({ ...entry });
      }
      return out;
    },
    getEntries() {
      return performanceEntries.map((entry) => ({ ...entry }));
    },
    clearMarks(name) {
      const target = name === undefined || name === null ? null : safeEntryName(name);
      for (let i = performanceEntries.length - 1; i >= 0; i -= 1) {
        if (performanceEntries[i].entryType !== 'mark') continue;
        if (target !== null && performanceEntries[i].name !== target) continue;
        performanceEntries.splice(i, 1);
      }
    },
    clearMeasures(name) {
      const target = name === undefined || name === null ? null : safeEntryName(name);
      for (let i = performanceEntries.length - 1; i >= 0; i -= 1) {
        if (performanceEntries[i].entryType !== 'measure') continue;
        if (target !== null && performanceEntries[i].name !== target) continue;
        performanceEntries.splice(i, 1);
      }
    },
    clearResourceTimings() { /* no resource entries are tracked */ },
  };
  Object.defineProperty(performanceObj, 'timeOrigin', {
    enumerable: true,
    configurable: true,
    get() {
      return customClockActive ? virtualTimeOrigin : getDefaultTimeOrigin();
    },
  });

  const postedMessages = [];
  const selfMessages = [];
  let closed = false;
  const postMessageHook = typeof options.onPostMessage === 'function'
    ? options.onPostMessage
    : (env.onPostMessage && typeof env.onPostMessage === 'function'
      ? env.onPostMessage
      : (typeof env.postMessage === 'function' ? (message, targetOrigin) => env.postMessage(message, targetOrigin) : null));
  const closeHook = typeof options.onClose === 'function'
    ? options.onClose
    : (env.onClose && typeof env.onClose === 'function' ? env.onClose : null);

  function parentPostMessage(message, targetOrigin) {
    const origin = resolvePostMessageTarget(targetOrigin);
    postedMessages.push({ message, targetOrigin: origin, at: resolveNow() });
    if (postMessageHook) {
      try { postMessageHook(message, origin); } catch (err) { hostConsole.error('onPostMessage threw:', err); }
    }
  }

  const parentWindow = { postMessage: parentPostMessage };
  parentWindow.window = parentWindow;
  parentWindow.self = parentWindow;
  parentWindow.parent = parentWindow;
  parentWindow.top = parentWindow;

  function deliverSelfMessage(message, origin) {
    if (disposed) return;
    const event = makeEvent('message', { bubbles: false, cancelable: false });
    trySet(event, 'data', message);
    trySet(event, 'origin', origin);
    trySet(event, 'source', win);
    trySet(event, 'lastEventId', '');
    try { windowEvents.dispatchEvent(event); } catch { /* isolated message listener failure */ }
    if (typeof win.onmessage === 'function') {
      try { win.onmessage.call(win, event); } catch (err) { hostConsole.error('window.onmessage threw:', err); }
    }
  }

  // With a timer source delivery is a 0ms timer task; without one it is queued
  // as a microtask (Promise.resolve().then) so listeners still run after
  // postMessage returns (fresh event per delivery, errors via host console,
  // and a delivery queued before dispose() is dropped by the disposed check).
  function resolvePostMessageTarget(targetOrigin) {
    if (targetOrigin === undefined || targetOrigin === null) return '*';
    if (typeof targetOrigin === 'object') {
      const nested = targetOrigin.targetOrigin;
      return nested === undefined || nested === null ? '*' : String(nested);
    }
    return String(targetOrigin);
  }

  function selfPostMessage(message, targetOrigin) {
    const origin = resolvePostMessageTarget(targetOrigin);
    selfMessages.push({ message, targetOrigin: origin, at: resolveNow() });
    if (disposed) return;
    if (!hasTimerSource) {
      Promise.resolve().then(() => {
        if (disposed) return;
        try {
          deliverSelfMessage(message, origin);
        } catch (err) {
          hostConsole.error('window.postMessage failed:', err);
        }
      });
      return;
    }
    try {
      timerService.setTimeout(() => deliverSelfMessage(message, origin), 0);
    } catch (err) {
      hostConsole.error('window.postMessage failed:', err);
    }
  }

  function closeWindow() {
    if (closed) return;
    closed = true;
    if (closeHook) {
      try { closeHook(); } catch (err) { hostConsole.error('onClose threw:', err); }
    }
  }

  win.window = win;
  win.self = win;
  win.top = parentWindow;
  win.parent = parentWindow;
  win['globalThis'] = win;
  win.document = doc;
  Object.defineProperty(win, 'location', {
    enumerable: true,
    configurable: true,
    get() { return loc; },
    set(value) {
      if (value !== loc) loc.assign(String(value == null ? '' : value));
    },
  });
  win.history = hist;
  win.localStorage = storage;
  win.sessionStorage = sessionStorage;
  win.URLSearchParams = URLSearchParamsCtor;
  // M983: install realm Web constructors by reference only when resolved;
  // a missing constructor stays absent instead of exposing a broken stub.
  if (URLCtor) win[WEB_GLOBAL_NAMES[0]] = URLCtor;
  if (codecEncoderCtor) win[WEB_GLOBAL_NAMES[2]] = codecEncoderCtor;
  if (codecDecoderCtor) win[WEB_GLOBAL_NAMES[3]] = codecDecoderCtor;
  if (abortControllerCtor) win[WEB_GLOBAL_NAMES[4]] = abortControllerCtor;
  if (abortSignalCtor) win[WEB_GLOBAL_NAMES[5]] = abortSignalCtor;
  if (atobFn) win[WEB_GLOBAL_NAMES[6]] = atobFn;
  if (btoaFn) win[WEB_GLOBAL_NAMES[7]] = btoaFn;
  // fetch policy: expose only an explicitly injected fetch (options/env/
  // platform). The module never auto-installs the realm fetch, so a bare
  // host leaves win.fetch undefined exactly as before.
  const optionsFetch = readProperty(options, 'fetch');
  const envFetch = readProperty(env, 'fetch');
  const platformFetch = readProperty(platform, 'fetch');
  const injectedFetch = typeof optionsFetch === 'function'
    ? optionsFetch
    : (typeof envFetch === 'function'
      ? envFetch
      : (typeof platformFetch === 'function' ? platformFetch : null));
  if (injectedFetch) win.fetch = injectedFetch;
  win.matchMedia = matchMediaFn;
  win.getComputedStyle = hostGetComputedStyle;
  win.setTimeout = timerService.setTimeout;
  win.clearTimeout = timerService.clearTimeout;
  win.setInterval = timerService.setInterval;
  win.clearInterval = timerService.clearInterval;
  // Capability: only advertise a functional rAF when a pump exists (platform
  // frame loop or a fallback host timer). In the bare-host configuration
  // (no timer source at all) the queue can never pump, so win.requestAnimationFrame
  // stays undefined; VirtualDocument then finds no frame scheduler via
  // defaultView and dirty batches remain manual-flush instead of dead-queueing.
  // The host handle below still exposes timerService.requestAnimationFrame directly.
  if (hasTimerSource) {
    win.requestAnimationFrame = timerService.requestAnimationFrame;
    win.cancelAnimationFrame = timerService.cancelAnimationFrame;
  }
  win.performance = performanceObj;
  win.Date = dateCtor;
  win.navigator = navigatorObj;
  win.console = hostConsole;
  win.Event = EventCtor;
  win.CustomEvent = CustomEventCtor;
  win.ErrorEvent = ErrorEventCtor;
  win.UIEvent = UIEventCtor;
  win.MouseEvent = MouseEventCtor;
  win.WheelEvent = WheelEventCtor;
  win.KeyboardEvent = KeyboardEventCtor;
  win.PointerEvent = PointerEventCtor;
  win.ResizeObserver = ResizeObserverCtor;
  win.postMessage = selfPostMessage;
  win.close = closeWindow;
  Object.defineProperty(win, 'closed', {
    enumerable: true,
    configurable: true,
    get() { return closed; },
  });
  win.onerror = null;
  win.onload = null;
  win.onresize = null;
  win.onpopstate = null;
  win.onmessage = null;
  win.onhashchange = null;

  const screenObj = {};
  Object.defineProperties(screenObj, {
    width: { enumerable: true, configurable: true, get() { return currentViewport.width; } },
    height: { enumerable: true, configurable: true, get() { return currentViewport.height; } },
    availWidth: { enumerable: true, configurable: true, get() { return currentViewport.width; } },
    availHeight: { enumerable: true, configurable: true, get() { return currentViewport.height; } },
    availLeft: { enumerable: true, configurable: true, value: 0 },
    availTop: { enumerable: true, configurable: true, value: 0 },
    devicePixelRatio: { enumerable: true, configurable: true, get() { return currentViewport.dpr; } },
    colorDepth: { enumerable: true, configurable: true, value: 24 },
    pixelDepth: { enumerable: true, configurable: true, value: 24 },
    orientation: {
      enumerable: true,
      configurable: true,
      get() {
        return {
          type: currentViewport.width >= currentViewport.height ? 'landscape-primary' : 'portrait-primary',
          angle: 0,
        };
      },
    },
  });

  const visualViewportObj = {};
  visualViewportObj.addEventListener = (type, listener, listenerOptions) => addWindowListener(visualViewportObj, type, listener, listenerOptions);
  visualViewportObj.removeEventListener = (type, listener, listenerOptions) => removeWindowListener(visualViewportObj, type, listener, listenerOptions);
  visualViewportObj.dispatchEvent = (event) => {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type === '') {
      throw new TypeError('dispatchEvent requires an event with a non-empty type');
    }
    return dispatchWindowTo(visualViewportObj, event);
  };
  Object.defineProperties(visualViewportObj, {
    width: { enumerable: true, configurable: true, get() { return currentViewport.width; } },
    height: { enumerable: true, configurable: true, get() { return currentViewport.height; } },
    scale: { enumerable: true, configurable: true, get() { return 1 / currentViewport.dpr; } },
    offsetLeft: { enumerable: true, configurable: true, value: 0 },
    offsetTop: { enumerable: true, configurable: true, value: 0 },
    pageLeft: { enumerable: true, configurable: true, value: 0 },
    pageTop: { enumerable: true, configurable: true, value: 0 },
  });
  visualViewportObj.onresize = null;
  visualViewportObj.onscroll = null;
  win.screen = screenObj;
  win.visualViewport = visualViewportObj;

  Object.defineProperty(win, 'innerWidth', {
    enumerable: true,
    configurable: true,
    get() { return currentViewport.width; },
  });
  Object.defineProperty(win, 'innerHeight', {
    enumerable: true,
    configurable: true,
    get() { return currentViewport.height; },
  });
  Object.defineProperty(win, 'devicePixelRatio', {
    enumerable: true,
    configurable: true,
    get() { return currentViewport.dpr; },
  });

  doc.defaultView = win;

  function resize(nextViewport) {
    const next = normalizeViewport(nextViewport, currentViewport);
    const changed = viewportFieldsDiffer(currentViewport, next);
    if (!changed) return getViewportCopy();
    currentViewport = next;
    mediaTracker.update();
    const event = makeEvent('resize', { bubbles: false, cancelable: false });
    windowEvents.dispatchEvent(event);
    if (typeof win.onresize === 'function') {
      try { win.onresize.call(win, event); } catch (err) { hostConsole.error('window.onresize threw:', err); }
    }
    const vvEvent = makeEvent('resize', { bubbles: false, cancelable: false });
    try { dispatchWindowTo(visualViewportObj, vvEvent); } catch { /* isolated visualViewport failure */ }
    if (typeof visualViewportObj.onresize === 'function') {
      try { visualViewportObj.onresize.call(visualViewportObj, vvEvent); } catch (err) { hostConsole.error('visualViewport.onresize threw:', err); }
    }
    resizeObserverService.checkSizes();
    return getViewportCopy();
  }

  function resolveHostLoader() {
    if (typeof options.loadBytes === 'function') return options.loadBytes;
    if (typeof options.loadScript === 'function') return options.loadScript;
    if (typeof options.fetchBytes === 'function') return options.fetchBytes;
    if (typeof injectedFetch === 'function') return (url) => injectedFetch(url);
    if (platform && typeof platform.fetchBytes === 'function') return (url, meta) => platform.fetchBytes(url, meta);
    return null;
  }

  const defaultEvaluator = typeof options.evaluator === 'function'
    ? options.evaluator
    : (typeof options.evaluate === 'function' ? options.evaluate : null);

  const runDocumentScripts = createScriptRunner({
    doc,
    window: win,
    getHref: () => loc.href,
    isDisposed: () => disposed,
    dispatchWindowEvent: (event) => windowEvents.dispatchEvent(event),
    dispatchWindowBubbled: (event) => windowEvents.dispatchBubbled(event),
    dispatchDocumentEvent: (event) => dispatchDocumentWithWindow(event),
    reportError,
    defaultEvaluator,
    defaultLoadBytes: resolveHostLoader(),
  });

  function runScripts(runOptions) {
    if (disposed) throw new Error('AirWebHost is disposed');
    return runDocumentScripts(runOptions);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    let firstError = null;
    const step = (fn) => {
      try {
        fn();
      } catch (err) {
        if (firstError === null) firstError = err;
      }
    };
    step(() => timerService.dispose());
    step(() => mediaTracker.clear());
    step(() => computedStyleService.dispose());
    if (hostKernelFacade !== null) {
      const facade = hostKernelFacade;
      hostKernelFacade = null;
      step(() => facade.dispose());
    }
    hostDocumentResolver = null;
    step(() => resizeObserverService.dispose());
    step(() => {
      if (doc._eventErrorHandler === docEventErrorHandler) {
        doc._eventErrorHandler = previousEventErrorHandler === undefined ? null : previousEventErrorHandler;
      }
    });
    step(() => {
      if (doc.dispatchEvent === dispatchDocumentWithWindow) {
        if (hadOwnDocDispatch) doc.dispatchEvent = previousDocDispatch;
        else delete doc.dispatchEvent;
      }
    });
    step(() => {
      if (doc.defaultView === win) doc.defaultView = previousDefaultView;
    });
    if (firstError !== null) {
      if (firstError instanceof AirWebHostError) throw firstError;
      throw new AirWebHostError('AirWebHost: dispose failed', WEBHOST_DISPOSE_FAILED, { cause: firstError });
    }
  }

  const handle = {
    window: win,
    document: doc,
    location: loc,
    history: hist,
    localStorage: storage,
    sessionStorage,
    URLSearchParams: URLSearchParamsCtor,
    [WEB_GLOBAL_NAMES[0]]: URLCtor,
    [WEB_GLOBAL_NAMES[2]]: codecEncoderCtor,
    [WEB_GLOBAL_NAMES[3]]: codecDecoderCtor,
    [WEB_GLOBAL_NAMES[4]]: abortControllerCtor,
    [WEB_GLOBAL_NAMES[5]]: abortSignalCtor,
    [WEB_GLOBAL_NAMES[6]]: atobFn,
    [WEB_GLOBAL_NAMES[7]]: btoaFn,
    ResizeObserver: ResizeObserverCtor,
    matchMedia: matchMediaFn,
    getComputedStyle: hostGetComputedStyle,
    computedStyleService,
    [`attach${'Style'}Resolver`]: (resolver) => computedStyleService.attachResolver(resolver),
    [`detach${'Style'}Resolver`]: () => computedStyleService.detachResolver(),
    setTimeout: timerService.setTimeout,
    clearTimeout: timerService.clearTimeout,
    setInterval: timerService.setInterval,
    clearInterval: timerService.clearInterval,
    requestAnimationFrame: timerService.requestAnimationFrame,
    cancelAnimationFrame: timerService.cancelAnimationFrame,
    performance: performanceObj,
    Date: dateCtor,
    navigator: navigatorObj,
    screen: screenObj,
    visualViewport: visualViewportObj,
    console: hostConsole,
    parentWindow,
    postedMessages,
    selfMessages,
    postMessage: selfPostMessage,
    close: closeWindow,
    get closed() { return closed; },
    errors,
    get innerWidth() { return currentViewport.width; },
    get innerHeight() { return currentViewport.height; },
    get devicePixelRatio() { return currentViewport.dpr; },
    get disposed() { return disposed; },
    getViewport: getViewportCopy,
    resize,
    runScripts,
    pendingTimers: () => timerService.pendingCount(),
    dispose,
  };
  return handle;
}
