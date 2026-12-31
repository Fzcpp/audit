/**
 * WeChat AIR1 boot: Phase E wx entry on the SAME single-tree stack as Web.
 *
 * `createWxAirBoot(options?) -> Promise<controller>` composes only the merged
 * shared stack (zero wx-only engine fork, zero node:* imports, no dynamic code
 * evaluation — WeChat JSVM code-string ban):
 *
 *   - VirtualDocument (air-vnode): `options.doc` is adopted as the single live
 *     tree (Phase A) or built once from `options.html` through the pure JS
 *     `buildDocumentFromHtml` parser. Unified core loading and the inline/value
 *     kernel adapter provider binding run before HTML parsing and
 *     `options.runGameScripts` (kernel-only CSSOM); boot's providers are restored
 *     after assembly disposal on `dispose` or failed boot. Phase F final form: `options.precompiledRules`
 *     (APR1 bytes or decoded table; normalized here, non-APR1 bytes fail closed)
 *     is REQUIRED — CSS text collection/compilation is removed; the assembly
 *     receives no CSS texts. `options.keyframes` injects an explicit keyframes
 *     provider alias (`keyframesOf`) for the packed `@keyframes` sidecar.
 *   - AirHostPlatform: `createWxAirHost` (13-method contract) is the platform
 *     passed to `createAir1RuntimeAssembly`; screen canvas / WebGL2 / touch /
 *     resize / font loading / image decoding / package reads all stay behind
 *     that contract.
 *   - Fonts: M186/M223/M232/M256 loads the single unified persistent core (`audit_core.wasm`
 *     + `.wasm.br` twin, `audit-core` family profile: ABI 5 default = 231 required /
 *     233 allowed exports, ABI 4 = 194 required / 196 allowed, selected by the core's
 *     own `air_core_abi_version()` probe) once through `loadWxCoreWasm`; the same
 *     exports feed the font adapter (shared
 *     `coreExports` -> `createWxFontShaper`, canonical font-core adapter) and
 *     the layout engine (assembly `layoutExports` = full validated core exports).
 *     The core is loaded path-only through an injected host (`options.host` for
 *     tests) or `wx.WXWebAssembly`; ambient `WebAssembly` byte fallback and the
 *     retired loader/byte options are gone (byte injection is inert). Provenance
 *     is reported once as the single `core` / `coreWasm` record (the font shaper
 *     reports only its `openedFaces`).
 *     Metrics require a baked FontAsset (`options.fontAsset` / `options.fontAssets`,
 *     e.g. games/<id>/font.faf1) — the sole metric authority (M273); without one
 *     the boot fails closed with WX_AIR_BOOT_FONT_REQUIRED.
 *     Raw .ttf face bytes (`fontFaces` / `faces` /
 *     `fontBytes`) only open raster/loadFont faces and never act as a metrics
 *     fallback (legacy ttf metrics path removed).
 *   - Options (M354): every accepted option key is declared in the strict
 *     `WX_AIR_BOOT_OPTION_KEYS` allowlist; any other key (retired standalone
 *     two-wasm / standalone layout wasm names, `cssTexts`, the retired
 *     `fontMetricsProvider` / `metricsProvider` / `strictFontAsset` options,
 *     byte/loader options, or arbitrary typos) fails closed with
 *     WX_AIR_BOOT_INVALID_OPTIONS before any host/wasm work. There are no
 *     per-legacy-name rejection lists.
 *   - Runtime: `createAir1RuntimeAssembly({ doc, platform, shaper,
 *     cssTexts, ... })` runs style resolve -> layout ->
 *     render plan -> WebGL2 draw on that single tree. Every frame is driven by
 *     the controller (`renderFrame` / `step` / `start` / `stop`); `dispose`
 *     tears down the input bridge, layout feedback, assembly, host and owned
 *     shaper idempotently.
 *   - Input: the shared air-input bridge is connected to `platform.onInput`
 *     and hit-tests the live document through `runtime.getLayoutBox(node)`;
 *     the validated unified core handle is forwarded as `bridgeOptions.core`
 *     so hit tests run in-core (`air_hit_*`, CAP_HIT_TEST) and taps/clicks
 *     dispatch. Missing/invalid core capability fails closed.
 *   - Scripts: the assembly never executes `<script>` text. Game scripts run
 *     only through the caller-supplied synchronous native callback
 *     `options.runGameScripts({ window, document, platform })`; the boot never
 *     compiles script strings itself.
 *   - Animation (M306): after the unified core loads, `wx-air-boot` binds it as
 *     the module-level animation kernel adapter (`createAnimKernelAdapter` with
 *     `{ exports, memory, capabilities }` + `setAnimKernelAdapter`, CAP_ANIM
 *     0x400; mirrors `air-web-boot/boot.mjs`). @keyframes sampling in
 *     `buildRenderPlan` and the assembly-owned transition registry sample
 *     through `air_anim_*`; without this binding wx rendered animations and
 *     transitions static (silent no-op). A core lacking CAP_ANIM fails closed
 *     with `WX_AIR_BOOT_ANIM_ADAPTER_FAILED`; dispose (and failed-boot
 *     cleanup) clears the binding when this boot still owns it.
 *   - Kernel providers (M533): after the unified core loads, `wx-air-boot`
 *     mirrors `air-web-boot/boot.mjs`: `doc.setQueryCoreProvider` and
 *     `doc.setHitCoreProvider` receive stable zero-arg closures returning the
 *     same validated `{ exports, memory, capabilities }` core handle reference
 *     (document adapter caches hit on every query), and `configureSvgCore` is
 *     called with that handle so SVG serialization/query helpers route through
 *     the unified core. `dispose` (and failed-boot cleanup) detaches the query
 *     and hit providers only while this boot still owns them and clears the
 *     module-level SVG core binding when it still points at this boot's adapter.
 *   - Kernel modes (M269/M510): `options.styleKernelMode` accepts only
 *     `'kernel'` (default since M453); `options.renderPlanMode` accepts only
 *     `'kernel'` (default since M387). `'js'` is retired (M482 runtime / M508
 *     assembly reject it) and any other value fails closed with
 *     `WX_AIR_BOOT_INVALID_OPTIONS` before any host/wasm work; valid values are
 *     forwarded verbatim to the assembly via `ASSEMBLY_OPTION_KEYS`, and unset
 *     keys stay absent so the assembly defaults (both 'kernel') apply.
 *     M320: `getStats()` reports
 *     `renderedFrames`, `failedFrames` and `lastFailure` (frameIndex, code,
 *     error, phase + structured feature/featureName/nodeId/reason/stage) for the
 *     most recent `{ rendered: false }` fail-closed frame result.
 *
 * Evidence layer: L1-static-host-shim (pure Node mocks; not run on L3/L4).
 */

import { createWxAirHost } from './wx-air-host.mjs';
import { WX_AIR_FONT_CORE_PROFILE, createWxFontShaper } from './wx-air-font.mjs';
import {
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_CAPABILITY_BITS,
  loadWxCoreWasm,
  validateWasmExports,
  verifyCoreWasmAbi,
} from './wx-wasm-loader.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from './wx-entry.mjs';
import { buildDocumentFromHtml } from '../../air-vnode/html-builder.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../air-style/value-core-adapter.mjs';
import { createAir1RuntimeAssembly } from '../../air-assembly/assembly.mjs';
import { createAnimKernelAdapter } from '../../air-runtime/anim-kernel-adapter.mjs';
import { getAnimKernelAdapter, setAnimKernelAdapter } from '../../air-runtime/render-plan-anim-records.mjs';
import { createAirInputBridge } from '../../air-input/bridge.mjs';
import { createLayoutFeedback } from '../../air-web-boot/layout.mjs';
import { configureSvgCore, getConfiguredSvgCore, clearConfiguredSvgCore } from '../../air-svg/svg-core-adapter.mjs';

export const WX_AIR_BOOT_SCHEMA_VERSION = 'audit-wx-air-boot/1';
export const WX_AIR_BOOT_EVIDENCE_LAYER = 'L1-static-host-shim';
// M186/M223/M232/M256/M446: the only wasm source is the single unified persistent
// core (`audit-wasm/audit_core.wasm` + `.wasm.br` twin, `audit-core` family
// profile: ABI 5 default = 231 required / 233 allowed exports; ABI 4 = 194
// required / 196 allowed; selected by the core's own air_core_abi_version() probe;
// retired ABI v3/v2/v1 cores fail closed on the export surface and ABI probe).
// Standalone layout/font shaper loading was retired.
export const WX_AIR_CORE_WASM_PACKAGE_PATH = WX_ENTRY_AUDIT_CORE_WASM_PATHS.core;
// Only live loader options are forwarded to loadWxCoreWasm. `host` is resolved
// separately (options.host > options.wxWebAssembly > wx.WXWebAssembly); the
// retired byte/fallback/mode options and `expectedExports` are gone.
const CORE_LOADER_PASSTHROUGH_KEYS = Object.freeze([
  'hostKind', 'imports', 'instantiateWxWasmFn', 'brFallback', 'brPackagePath',
]);

export const WX_AIR_BOOT_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_AIR_BOOT_INVALID_OPTIONS',
  WX_REQUIRED: 'WX_AIR_BOOT_WX_REQUIRED',
  DOCUMENT_REQUIRED: 'WX_AIR_BOOT_DOCUMENT_REQUIRED',
  FONT_REQUIRED: 'WX_AIR_BOOT_FONT_REQUIRED',
  FONT_SHAPER_FAILED: 'WX_AIR_BOOT_FONT_SHAPER_FAILED',
  CORE_WASM_FAILED: 'WX_AIR_BOOT_CORE_WASM_FAILED',
  ANIM_ADAPTER_FAILED: 'WX_AIR_BOOT_ANIM_ADAPTER_FAILED',
  KERNEL_PROVIDER_FAILED: 'WX_AIR_BOOT_KERNEL_PROVIDER_FAILED',
  PRECOMPILED_RULES_REQUIRED: 'WX_AIR_BOOT_PRECOMPILED_RULES_REQUIRED',
  PRECOMPILED_RULES_INVALID: 'WX_AIR_BOOT_PRECOMPILED_RULES_INVALID',
  KEYFRAMES_INVALID: 'WX_AIR_BOOT_KEYFRAMES_INVALID',
  ASSEMBLY_FAILED: 'WX_AIR_BOOT_ASSEMBLY_FAILED',
  READY_FAILED: 'WX_AIR_BOOT_READY_FAILED',
  RUN_SCRIPT_FAILED: 'WX_AIR_BOOT_RUN_SCRIPT_FAILED',
  INPUT_FAILED: 'WX_AIR_BOOT_INPUT_FAILED',
});

export class WxAirBootError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'WxAirBootError';
    this.code = code || 'WX_AIR_BOOT_ERROR';
    this.errCode = this.code;
    if (cause !== undefined) this.cause = cause;
  }
}

const HOST_OPTION_KEYS = Object.freeze([
  'screenCanvas',
  'canvas',
  'glAttributes',
  'now',
  'fetchImpl',
  'glyphCanvasFactory',
  'createDocumentShim',
  'registeredFamily',
  'fontRegistry',
  'userDataPath',
  'padding',
  'color',
  'metrics',
  'includeAlphaData',
  'reuseCanvas',
]);

// M336: the font shaper consumes only the preloaded validated core exports; the
// retired loader/self-load keys are gone, so only the live shaper options
// object is forwarded (faces/family/faceIndex/weight/style/defaults are built
// explicitly in buildFontShaperOptions).
const FONT_SHAPER_OPTION_KEYS = Object.freeze([
  'fontShaperOptions',
]);

const ASSEMBLY_OPTION_KEYS = Object.freeze([
  'baseUrl',
  'precompiledRules',
  'layoutOptions',
  'resolverOptions',
  'composite',
  'compositeOptions',
  'transitionRegistry',
  'transitions',
  'transitionStartMs',
  'transitionStyleOf',
  'getTransitionStyle',
  'animationStyleOf',
  'getAnimationStyle',
  'animationStartMs',
  'keyframesOf',
  'getKeyframes',
  'animationAutoPlay',
  'resourceMap',
  'images',
  'svg',
  'svgResources',
  'svgResourceOf',
  'getSvgResource',
  'svgRegistry',
  'decodeImage',
  'externalTextures',
  'maxTextureBytes',
  'rendererOptions',
  'env',
  'publishDiagnostics',
  'loadFont',
  'rasterizeGlyph',
  'rasterizeMissingGlyphs',
  'fetchBytes',
  'requestFrame',
  'cancelFrame',
  'now',
  'scheduler',
  'packOptions',
  'bootPrewarmMs',
  'atlas',
  'atlasOptions',
  'passThroughUnknownFamily',
  'fontFamilies',
  'fontFamily',
  'fontAsset',
  'fontAssets',
  'fontAssetFamily',
  'defaultFontSizePx',
  'defaultFontWeight',
  'defaultFontStyle',
  'faceIndex',
  'fontBytes',
  // M269: kernel-mode plumbing forwarded verbatim (validated above; unset
  // keys stay absent so the assembly defaults are unchanged).
  'styleKernelMode',
  'renderPlanMode',
]);

const INPUT_BRIDGE_OPTION_KEYS = Object.freeze([
  'clickThresholdPx',
  'clickIntervalMs',
  'compatMouse',
  'viewportToDocument',
  'getStyleOf',
  'getSideTables',
  'sideTables',
  'boxExtrasOf',
  'getBoxExtras',
  'defaultScroll',
  'onDefaultScroll',
  'defaultScrollHook',
  'touchScroll',
  'preventScroll',
]);

// M354 strict option allowlist (final form): every accepted createWxAirBoot
// option key is declared here; any other key (retired standalone two-wasm /
// layout wasm names, cssTexts, fontMetricsProvider / metricsProvider /
// strictFontAsset, byte/loader options, or arbitrary typos) fails closed with
// WX_AIR_BOOT_INVALID_OPTIONS before any host/wasm work. There are no
// per-legacy-name rejection lists.
export const WX_AIR_BOOT_OPTION_KEYS = Object.freeze([...new Set([
  // Boot-owned options and test hooks (injected core variants, host/loader).
  'wx',
  'html',
  'doc',
  'window',
  'runGameScripts',
  'viewport',
  'connectInput',
  'precompiledRules',
  'keyframes',
  'keyframesOf',
  'getKeyframes',
  'fontFaces',
  'faces',
  'fontBytes',
  'fontFamily',
  'faceIndex',
  'weight',
  'style',
  'fontDefaults',
  'fontSizePx',
  'fontAsset',
  'fontAssets',
  'fontAssetFamily',
  'coreExports',
  'coreInstance',
  'coreWasmInstance',
  'coreWasmModule',
  'coreWasmPackagePath',
  'host',
  'wxWebAssembly',
  ...HOST_OPTION_KEYS,
  ...CORE_LOADER_PASSTHROUGH_KEYS,
  ...FONT_SHAPER_OPTION_KEYS,
  ...ASSEMBLY_OPTION_KEYS,
  ...INPUT_BRIDGE_OPTION_KEYS,
])]);
const BOOT_OPTION_ALLOWLIST = new Set(WX_AIR_BOOT_OPTION_KEYS);

function rejectUnknownOptions(options) {
  const unknownKeys = Object.keys(options)
    .filter((key) => !BOOT_OPTION_ALLOWLIST.has(key))
    .sort();
  if (unknownKeys.length > 0) {
    throw optionError(
      `unknown option${unknownKeys.length === 1 ? '' : 's'} ${unknownKeys.map((key) => JSON.stringify(key)).join(', ')} (createWxAirBoot options are strictly allowlisted in WX_AIR_BOOT_OPTION_KEYS)`,
    );
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

// ES2018-safe host global lookup: the WeChat JSVM exposes GameGlobal and
// lacks the ES2019+ global-object builtin; browser hosts expose window/self
// and Node exposes global. Never reference the ES2019+ builtin here.
function resolveHostGlobal() {
  if (typeof GameGlobal !== 'undefined' && GameGlobal) return GameGlobal;
  if (typeof window !== 'undefined' && window) return window;
  if (typeof self !== 'undefined' && self) return self;
  if (typeof global !== 'undefined' && global) return global;
  return null;
}

function resolveDefaultWx() {
  if (typeof wx !== 'undefined' && wx) return wx;
  const hostGlobal = resolveHostGlobal();
  return hostGlobal && hostGlobal.wx !== undefined ? hostGlobal.wx : undefined;
}

function isByteSource(value) {
  return value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(value);
}

function errorMessage(error) {
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string' && error.message.length > 0) return error.message;
    if (typeof error.errMsg === 'string' && error.errMsg.length > 0) return error.errMsg;
  }
  return String(error);
}

function optionError(message) {
  return new WxAirBootError(`createWxAirBoot: ${message}`, WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS);
}

function describeKernelModeOptionValue(value) {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch (_stringifyError) {
    return String(value);
  }
}

// M269/M510: style/render-plan kernel-mode plumbing (mirrors the assembly
// option contract). undefined/null leave the assembly keys absent so the
// assembly defaults apply (both 'kernel' since M453/M387); kernel-only — 'js'
// is retired (M482 runtime / M508 assembly reject it) and rejected fail-closed
// here at entry; only explicit 'kernel' is forwarded.
function validateKernelModeOptions(options) {
  if (options.styleKernelMode !== undefined && options.styleKernelMode !== null
    && options.styleKernelMode !== 'kernel') {
    throw optionError(`options.styleKernelMode 'js' is retired; only 'kernel' is accepted (received ${describeKernelModeOptionValue(options.styleKernelMode)})`);
  }
  if (options.renderPlanMode !== undefined && options.renderPlanMode !== null
    && options.renderPlanMode !== 'kernel') {
    throw optionError(`options.renderPlanMode 'js' is retired; only 'kernel' is accepted (received ${describeKernelModeOptionValue(options.renderPlanMode)})`);
  }
}

// Phase F precompiled rules normalization (mirrors air-web-boot's option
// normalizer minus URL fetching: wx reads package bytes directly). Accepts
// APR1 Uint8Array/ArrayBuffer/ArrayBufferView bytes or a decoded `{ rules }`
// table object; anything else (and non-APR1 bytes) fails closed before the
// assembly is created.
function normalizePrecompiledRulesOption(raw) {
  if (raw === undefined || raw === null) {
    throw new WxAirBootError(
      'createWxAirBoot: options.precompiledRules (APR1 bytes or decoded rule table) is required; CSS text compilation fallback is forbidden',
      WX_AIR_BOOT_ERROR_CODES.PRECOMPILED_RULES_REQUIRED,
    );
  }
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength === 0) {
      throw new WxAirBootError('createWxAirBoot: options.precompiledRules bytes are empty', WX_AIR_BOOT_ERROR_CODES.PRECOMPILED_RULES_INVALID);
    }
    return new Uint8Array(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    if (raw.byteLength === 0) {
      throw new WxAirBootError('createWxAirBoot: options.precompiledRules bytes are empty', WX_AIR_BOOT_ERROR_CODES.PRECOMPILED_RULES_INVALID);
    }
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (isPlainObject(raw) && Array.isArray(raw.rules)) return raw;
  throw optionError('options.precompiledRules must be APR1 Uint8Array/ArrayBuffer bytes or a decoded rule table object { rules }');
}

function assertApr1ByteHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 16
    || bytes[0] !== 0x41 || bytes[1] !== 0x50 || bytes[2] !== 0x52 || bytes[3] !== 0x31) {
    throw new WxAirBootError(
      'createWxAirBoot: options.precompiledRules bytes are not a valid APR1 table (magic/header check failed)',
      WX_AIR_BOOT_ERROR_CODES.PRECOMPILED_RULES_INVALID,
    );
  }
}

// `options.keyframes` injection alias (keyframes sidecar blocks / provider):
// forwarded as the assembly `keyframesOf` provider (function, Map, array of
// `{ name, frames }` blocks, or `{ name: frames }` object; same shapes the
// runtime keyframes lookup accepts).
function normalizeKeyframesOption(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'function' || Array.isArray(raw) || raw instanceof Map || isPlainObject(raw)) return raw;
  throw optionError('options.keyframes must be a function, Map, array of keyframe blocks, or { name: frames } object');
}

function normalizeFaceListFromMap(input, label) {
  const out = [];
  const entries = input instanceof Map ? Array.from(input.entries()) : Object.entries(input);
  for (const [rawFamily, value] of entries) {
    if (typeof rawFamily !== 'string' || rawFamily.trim().length === 0) {
      throw optionError(`${label} family name must be a non-empty string`);
    }
    const family = rawFamily.trim();
    if (isByteSource(value)) {
      out.push({ family, bytes: value });
    } else if (isPlainObject(value)) {
      out.push({ family, ...value });
    } else {
      throw optionError(`${label}[${JSON.stringify(rawFamily)}] must be font bytes or a face descriptor object`);
    }
  }
  return out;
}

function normalizeFontFaces(raw, label) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    const out = [];
    for (let i = 0; i < raw.length; i += 1) {
      if (!isPlainObject(raw[i])) {
        throw optionError(`${label}[${i}] must be a face descriptor object`);
      }
      out.push({ ...raw[i] });
    }
    return out;
  }
  if (raw instanceof Map) return normalizeFaceListFromMap(raw, label);
  if (isPlainObject(raw)) {
    const descriptorKeys = ['bytes', 'fontBytes', 'data'];
    const looksLikeSingle = descriptorKeys.some((key) => Object.prototype.hasOwnProperty.call(raw, key));
    if (looksLikeSingle) return [{ ...raw }];
    return normalizeFaceListFromMap(raw, label);
  }
  throw optionError(`${label} must be an array of face descriptors, a Map, or a family -> bytes map`);
}

// M273: the Rust FontAsset authority (options.fontAsset / options.fontAssets) is
// the sole metric path and uncovered glyphs always fail closed. The retired
// explicit metrics provider injection and strictFontAsset switch are absent
// from WX_AIR_BOOT_OPTION_KEYS and fail closed as unknown options.
function positiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function buildHostOptions(options, wx) {
  const hostOptions = { wx };
  for (const key of HOST_OPTION_KEYS) {
    if (options[key] !== undefined) hostOptions[key] = options[key];
  }
  return hostOptions;
}

function buildFontShaperOptions(options, wx, normalizedFaces, familyHint, sizePxHint) {
  const shaperOptions = { wx };
  for (const key of FONT_SHAPER_OPTION_KEYS) {
    if (options[key] !== undefined) shaperOptions[key] = options[key];
  }
  if (normalizedFaces.length > 0) shaperOptions.faces = normalizedFaces;
  if (options.fontBytes !== undefined) shaperOptions.fontBytes = options.fontBytes;
  if (options.fontFamily !== undefined) shaperOptions.family = options.fontFamily;
  if (options.faceIndex !== undefined) shaperOptions.faceIndex = options.faceIndex;
  if (options.weight !== undefined) shaperOptions.weight = options.weight;
  if (options.style !== undefined) shaperOptions.style = options.style;
  const defaults = {};
  if (isPlainObject(options.fontDefaults)) {
    for (const key of Object.keys(options.fontDefaults)) defaults[key] = options.fontDefaults[key];
  }
  if (familyHint && defaults.family === undefined) defaults.family = familyHint;
  if (sizePxHint && defaults.sizePx === undefined) defaults.sizePx = sizePxHint;
  if (Object.keys(defaults).length > 0) shaperOptions.defaults = defaults;
  return shaperOptions;
}

/**
 * Phase E wx AIR1 boot on the shared single-tree stack.
 *
 * @param {object} [options]
 * @param {object} [options.wx] WeChat wx host object (defaults to the host global wx: bare wx / GameGlobal.wx inside the call).
 * @param {object} [options.screenCanvas] Main screen canvas (else wx.createCanvas() first call).
 * @param {string} [options.html] HTML string parsed into a single VirtualDocument.
 * @param {object} [options.doc] Prebuilt VirtualDocument adopted as the single live tree.
 * @param {Function} [options.runGameScripts] Synchronous native callback ({ window, document, platform }).
 * @param {object|Array|Map} [options.fontAsset] Baked FontAsset (FAF1) metrics source.
 * @param {Array|Map|object} [options.fontFaces] Optional raster face descriptors (never a metrics fallback).
 * @returns {Promise<object>} boot controller
 */
export async function createWxAirBoot(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('createWxAirBoot: options must be a plain object');
  }
  rejectUnknownOptions(options);
  const wx = options.wx !== undefined
    ? options.wx
    : resolveDefaultWx();
  if (!isObjectLike(wx)) {
    throw new WxAirBootError(
      'createWxAirBoot: options.wx (WeChat wx host object) is required',
      WX_AIR_BOOT_ERROR_CODES.WX_REQUIRED,
    );
  }
  validateKernelModeOptions(options);
  if (options.runGameScripts !== undefined && typeof options.runGameScripts !== 'function') {
    throw optionError('options.runGameScripts must be a function when provided');
  }
  if (options.html !== undefined && typeof options.html !== 'string') {
    throw optionError('options.html must be a string');
  }
  const providedDoc = options.doc !== undefined && options.doc !== null ? options.doc : null;
  if (providedDoc !== null
    && (typeof providedDoc !== 'object'
      || !providedDoc.documentElement
      || typeof providedDoc.documentElement !== 'object')) {
    throw optionError('options.doc must be a VirtualDocument with a documentElement');
  }
  if (providedDoc === null && typeof options.html !== 'string') {
    throw new WxAirBootError(
      'createWxAirBoot: options.html (string) or options.doc (VirtualDocument) is required',
      WX_AIR_BOOT_ERROR_CODES.DOCUMENT_REQUIRED,
    );
  }
  const precompiledRules = normalizePrecompiledRulesOption(options.precompiledRules);
  if (!(isPlainObject(precompiledRules) && Array.isArray(precompiledRules.rules))) {
    assertApr1ByteHeader(precompiledRules);
  }
  const keyframesAlias = normalizeKeyframesOption(options.keyframes);
  const faceSource = options.fontFaces !== undefined ? options.fontFaces : options.faces;
  const faceLabel = options.fontFaces !== undefined ? 'options.fontFaces' : 'options.faces';
  const normalizedFaces = normalizeFontFaces(faceSource, faceLabel);
  const fontAssetOptionActive = (options.fontAsset !== undefined && options.fontAsset !== null)
    || (options.fontAssets !== undefined && options.fontAssets !== null);
  if (!fontAssetOptionActive) {
    throw new WxAirBootError(
      'createWxAirBoot: a baked FontAsset (options.fontAsset / options.fontAssets, e.g. games/<id>/font.faf1) is required; the FontAsset authority is the sole metrics source and raw .ttf font metrics fallback is forbidden',
      WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED,
    );
  }
  if (options.viewport !== undefined && options.viewport !== null) {
    const vp = options.viewport;
    const valid = isPlainObject(vp)
      && positiveNumber(vp.width) !== null
      && positiveNumber(vp.height) !== null
      && (vp.dpr === undefined || positiveNumber(vp.dpr) !== null);
    if (!valid) {
      throw optionError('options.viewport must be { width > 0, height > 0, dpr > 0 } when provided');
    }
  }

  const host = createWxAirHost(buildHostOptions(options, wx));
  let fontResult = null;
  let assembly = null;
  let layoutFeedback = null;
  let inputBridge = null;
  let animKernelAdapter = null;
  let animAdapterMeta = null;
  let bootSvgCoreAdapter = null;
  let queryCoreProvider = null;
  let hitCoreProvider = null;
  let boundDoc = null;
  let inlineCoreAdapterBoot = null;
  let inlineCorePreviousProvider = null;
  let inlineCoreInstalledProvider = null;
  let valueCoreAdapterBoot = null;
  let valueCorePreviousProvider = null;
  let valueCoreInstalledProvider = null;

  function restoreBootInlineCoreProvider() {
    if (inlineCoreInstalledProvider === null) return;
    const installed = inlineCoreInstalledProvider;
    const previous = inlineCorePreviousProvider;
    inlineCoreInstalledProvider = null;
    inlineCorePreviousProvider = null;
    try {
      if (getInlineCoreAdapterProvider() === installed) {
        setInlineCoreAdapterProvider(previous === null || previous === undefined ? null : previous);
      }
    } catch {
      // Best-effort teardown.
    }
  }

  function restoreBootValueCoreProvider() {
    if (valueCoreInstalledProvider === null) return;
    const installed = valueCoreInstalledProvider;
    const previous = valueCorePreviousProvider;
    valueCoreInstalledProvider = null;
    valueCorePreviousProvider = null;
    try {
      if (getValueCoreAdapterProvider() === installed) {
        setValueCoreAdapterProvider(previous === null || previous === undefined ? null : previous);
      }
    } catch {
      // Best-effort teardown.
    }
  }

  function clearBootCoreAdapters() {
    restoreBootInlineCoreProvider();
    restoreBootValueCoreProvider();
    if (inlineCoreAdapterBoot !== null) {
      const adapter = inlineCoreAdapterBoot;
      inlineCoreAdapterBoot = null;
      try {
        if (typeof adapter.dispose === 'function') adapter.dispose();
      } catch {
        // Best-effort teardown.
      }
    }
    valueCoreAdapterBoot = null;
  }

  function bindEarlyCoreAdapterProviders(exportsObj, memory) {
    const binding = { exports: exportsObj, memory };
    let inlineAdapter = null;
    try {
      inlineAdapter = createInlineCoreAdapter(binding);
      const valueAdapter = createValueCoreAdapter(binding);
      inlineCoreAdapterBoot = inlineAdapter;
      valueCoreAdapterBoot = valueAdapter;
      if (inlineCoreInstalledProvider === null) {
        const previousInline = getInlineCoreAdapterProvider();
        const installedInline = setInlineCoreAdapterProvider(inlineAdapter);
        inlineCorePreviousProvider = previousInline;
        inlineCoreInstalledProvider = installedInline === undefined ? inlineAdapter : installedInline;
      }
      if (valueCoreInstalledProvider === null) {
        const previousValue = getValueCoreAdapterProvider();
        const installedValue = setValueCoreAdapterProvider(valueAdapter);
        valueCorePreviousProvider = previousValue;
        valueCoreInstalledProvider = installedValue === undefined ? valueAdapter : installedValue;
      }
    } catch (err) {
      clearBootCoreAdapters();
      throw new WxAirBootError(
        `createWxAirBoot: inline/value kernel adapter binding failed: ${errorMessage(err)}`,
        WX_AIR_BOOT_ERROR_CODES.KERNEL_PROVIDER_FAILED,
        err,
      );
    }
  }

  // M306: drop the module-level animation kernel adapter binding only when this
  // boot still owns it (another boot may have rebound the process-global slot).
  function clearAnimKernelAdapter() {
    if (animKernelAdapter === null) return;
    const adapter = animKernelAdapter;
    animKernelAdapter = null;
    try {
      if (typeof getAnimKernelAdapter === 'function' && getAnimKernelAdapter() === adapter) {
        setAnimKernelAdapter(null);
      }
    } catch {
      // Best-effort teardown.
    }
  }

  // M533: detach the document query/hit core providers and the module-level SVG
  // core binding, each only while this boot still owns the slot (mirrors the
  // M306 animation binding teardown and air-web-boot boot.mjs cleanupResources).
  function clearKernelProviders() {
    const doc = boundDoc;
    boundDoc = null;
    if (doc && typeof doc.setQueryCoreProvider === 'function' && queryCoreProvider !== null) {
      try {
        if (doc._queryCoreProvider === queryCoreProvider) doc.setQueryCoreProvider(null);
      } catch {
        // Best-effort teardown.
      }
    }
    queryCoreProvider = null;
    if (doc && typeof doc.setHitCoreProvider === 'function' && hitCoreProvider !== null) {
      try {
        if (doc._hitCoreProvider === hitCoreProvider) doc.setHitCoreProvider(null);
      } catch {
        // Best-effort teardown.
      }
    }
    hitCoreProvider = null;
    if (bootSvgCoreAdapter !== null) {
      const adapter = bootSvgCoreAdapter;
      bootSvgCoreAdapter = null;
      try {
        if (typeof getConfiguredSvgCore === 'function' && getConfiguredSvgCore() === adapter) {
          clearConfiguredSvgCore();
        }
      } catch {
        // Best-effort teardown.
      }
    }
  }

  try {
    // 1. Wasm source (M186/M223/M232/M256): the single unified persistent core.
    //    One audit_core.wasm (.wasm.br twin fallback) instantiation via the
    //    strict ABI 4/5 `audit-core` family profile (ABI 5: 231 required / 233
    //    allowed; ABI 4: 194 required / 196 allowed) feeds the font
    //    adapter (createWxFontShaper({ coreExports })), the layout engine
    //    (assembly layoutExports = the full validated core exports) and the input bridge
    //    (core handle -> air_hit_* in-core hit tests).
    let coreExports = null;
    let coreCapabilities = null;
    let coreWasmMeta = null;
    {
      let injectedCore = options.coreExports
        || (options.coreInstance && options.coreInstance.exports)
        || (options.coreWasmInstance && options.coreWasmInstance.exports)
        || (options.coreWasmModule && options.coreWasmModule.exports)
        || null;
      if (!injectedCore && options.coreWasmModule !== undefined && options.coreWasmModule !== null
        && typeof WebAssembly !== 'undefined' && typeof WebAssembly.Instance === 'function') {
        try {
          const instance = new WebAssembly.Instance(options.coreWasmModule, isPlainObject(options.imports) ? options.imports : {});
          injectedCore = instance.exports;
        } catch (err) {
          throw new WxAirBootError(
            `createWxAirBoot: unified core wasm module instantiation failed: ${errorMessage(err)}`,
            WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED,
            err,
          );
        }
      }
      if (injectedCore) {
        let injectedAbi;
        try {
          coreExports = validateWasmExports(injectedCore, { profile: 'audit-core' });
          injectedAbi = verifyCoreWasmAbi(coreExports, 'injected-core');
        } catch (err) {
          throw new WxAirBootError(
            `createWxAirBoot: injected unified core exports failed audit-core validation: ${errorMessage(err)}`,
            WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED,
            err,
          );
        }
        coreCapabilities = injectedAbi.capabilities;
        coreWasmMeta = {
          profile: 'audit-core',
          injected: true,
          path: null,
          mode: 'injected',
          hostKind: null,
          hostSource: null,
          usedBrFallback: false,
          exportCount: Object.keys(coreExports).length,
          expectedExportCount: WASM_EXPORT_PROFILES['audit-core'].expectedExportCount,
          abiVersion: injectedAbi.abiVersion,
          capabilities: injectedAbi.capabilities,
        };
      } else {
        const pkgPath = typeof options.coreWasmPackagePath === 'string' && options.coreWasmPackagePath.length > 0
          ? options.coreWasmPackagePath
          : WX_AIR_CORE_WASM_PACKAGE_PATH;
        const coreLoaderOptions = { packagePath: pkgPath };
        if (options.host !== undefined) coreLoaderOptions.host = options.host;
        else if (options.wxWebAssembly !== undefined) coreLoaderOptions.host = options.wxWebAssembly;
        else if (wx && wx.WXWebAssembly !== undefined) coreLoaderOptions.host = wx.WXWebAssembly;
        for (const key of CORE_LOADER_PASSTHROUGH_KEYS) {
          if (options[key] !== undefined) coreLoaderOptions[key] = options[key];
        }
        let coreResult;
        try {
          coreResult = await loadWxCoreWasm(coreLoaderOptions);
        } catch (err) {
          throw new WxAirBootError(
            `createWxAirBoot: unified core wasm load failed (${pkgPath}): ${errorMessage(err)}`,
            WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED,
            err,
          );
        }
        coreExports = coreResult.exports;
        coreCapabilities = typeof coreResult.capabilities === 'number' ? coreResult.capabilities : null;
        coreWasmMeta = {
          profile: 'audit-core',
          injected: false,
          path: typeof coreResult.corePath === 'string' ? coreResult.corePath : pkgPath,
          requestedPath: pkgPath,
          mode: 'wx-path',
          hostKind: typeof coreResult.hostKind === 'string' ? coreResult.hostKind : null,
          hostSource: typeof coreResult.hostSource === 'string' ? coreResult.hostSource : null,
          usedBrFallback: coreResult.coreBrFallback === true,
          attemptedPaths: Array.isArray(coreResult.attemptedPaths) ? coreResult.attemptedPaths.slice() : [pkgPath],
          exportCount: Object.keys(coreExports).length,
          expectedExportCount: WASM_EXPORT_PROFILES['audit-core'].expectedExportCount,
          abiVersion: typeof coreResult.coreAbiVersion === 'number'
            ? coreResult.coreAbiVersion
            : (typeof coreResult.abiVersion === 'number' ? coreResult.abiVersion : null),
          capabilities: coreCapabilities,
        };
      }
    }

    // 1b. Early inline/value kernel adapter providers before DOM parse and
    //     scripts: kernel-only VStyleDeclaration requires a bound inline
    //     provider from the first `style="..."` attribute, and scripts/layout
    //     helpers require the value adapter before assembly creation.
    bindEarlyCoreAdapterProviders(coreExports, coreExports && coreExports.memory);

    // 2. Single VirtualDocument (Phase A): adopt caller doc or parse options.html once.
    const doc = providedDoc !== null ? providedDoc : buildDocumentFromHtml(options.html);

    // 3. Scripts: host-registered synchronous native callback only (never compile script text).
    if (typeof options.runGameScripts === 'function') {
      try {
        options.runGameScripts({
          window: options.window !== undefined ? options.window : null,
          document: doc,
          platform: host,
        });
      } catch (err) {
        throw new WxAirBootError(
          `createWxAirBoot: options.runGameScripts threw: ${errorMessage(err)}`,
          WX_AIR_BOOT_ERROR_CODES.RUN_SCRIPT_FAILED,
          err,
        );
      }
    }

    // 3c. CSS: precompiled APR1 rules are required (fail-closed above); the
    //     assembly decodes the rule table directly and never text-compiles CSS.
    //     No <style>/cssTexts collection happens on the wx path.
    const cssTexts = [];

    // 4a. Animation kernel adapter binding (M306): the validated unified core
    //     is bound as the module-level animation kernel adapter (mirrors
    //     air-web-boot boot.mjs:7592). buildRenderPlan @keyframes sampling and
    //     the assembly-owned transition registry resolve this adapter and
    //     sample through air_anim_* (CAP_ANIM 0x400); without the binding wx
    //     rendered animations/transitions static with no error. CAP_ANIM is
    //     verified fail-closed before any binding happens.
    if (typeof coreCapabilities !== 'number'
      || (coreCapabilities & WX_WASM_CORE_CAPABILITY_BITS.ANIM) !== WX_WASM_CORE_CAPABILITY_BITS.ANIM) {
      const maskText = typeof coreCapabilities === 'number'
        ? `0x${coreCapabilities.toString(16)}`
        : String(coreCapabilities);
      throw new WxAirBootError(
        `createWxAirBoot: unified core capabilities mask ${maskText} lacks CAP_ANIM (0x400); animation sampling cannot be bound`,
        WX_AIR_BOOT_ERROR_CODES.ANIM_ADAPTER_FAILED,
      );
    }
    if (!coreExports || typeof coreExports !== 'object' || !coreExports.memory) {
      throw new WxAirBootError(
        'createWxAirBoot: unified core exports/memory unavailable for the animation kernel adapter',
        WX_AIR_BOOT_ERROR_CODES.ANIM_ADAPTER_FAILED,
      );
    }
    try {
      const adapter = createAnimKernelAdapter({
        exports: coreExports,
        memory: coreExports.memory,
        capabilities: coreCapabilities,
      });
      animKernelAdapter = setAnimKernelAdapter(adapter);
      animAdapterMeta = {
        namespace: animKernelAdapter.namespace,
        abiVersion: animKernelAdapter.abiVersion,
        coreAbiVersion: animKernelAdapter.coreAbiVersion,
        capabilities: animKernelAdapter.capabilities,
        capabilityBit: animKernelAdapter.capabilityBit,
      };
    } catch (err) {
      animKernelAdapter = null;
      animAdapterMeta = null;
      throw new WxAirBootError(
        `createWxAirBoot: animation kernel adapter binding failed: ${errorMessage(err)}`,
        WX_AIR_BOOT_ERROR_CODES.ANIM_ADAPTER_FAILED,
        err,
      );
    }

    // 4a-2. M533: bind the validated unified core to the document query/hit
    //       core providers and the module-level SVG core adapter (mirrors
    //       air-web-boot boot.mjs:6729/6738/7672). The query/hit providers are
    //       stable zero-arg closures returning the same core handle reference
    //       on every call, so the document adapter cache hits; the core was
    //       already validated above (CAP_ANIM etc.), and the adapters fail
    //       closed on their own capability/surface checks when queried.
    if (doc && (typeof doc.setQueryCoreProvider === 'function' || typeof doc.setHitCoreProvider === 'function')) {
      const coreHandle = {
        exports: coreExports,
        memory: coreExports.memory,
        capabilities: coreCapabilities,
      };
      if (typeof doc.setQueryCoreProvider === 'function') {
        queryCoreProvider = () => coreHandle;
        try {
          doc.setQueryCoreProvider(queryCoreProvider);
        } catch (err) {
          queryCoreProvider = null;
          throw new WxAirBootError(
            `createWxAirBoot: document query core provider wiring failed: ${errorMessage(err)}`,
            WX_AIR_BOOT_ERROR_CODES.KERNEL_PROVIDER_FAILED,
            err,
          );
        }
      }
      if (typeof doc.setHitCoreProvider === 'function') {
        hitCoreProvider = () => coreHandle;
        try {
          doc.setHitCoreProvider(hitCoreProvider);
        } catch (err) {
          hitCoreProvider = null;
          throw new WxAirBootError(
            `createWxAirBoot: document hit core provider wiring failed: ${errorMessage(err)}`,
            WX_AIR_BOOT_ERROR_CODES.KERNEL_PROVIDER_FAILED,
            err,
          );
        }
      }
      boundDoc = doc;
    }
    try {
      bootSvgCoreAdapter = configureSvgCore({ exports: coreExports, memory: coreExports.memory, capabilities: coreCapabilities });
    } catch (err) {
      bootSvgCoreAdapter = null;
      throw new WxAirBootError(
        `createWxAirBoot: SVG core adapter binding failed: ${errorMessage(err)}`,
        WX_AIR_BOOT_ERROR_CODES.KERNEL_PROVIDER_FAILED,
        err,
      );
    }

    // 4b. Canonical wx font shaper + metrics provider.
    const familyHint = typeof options.fontFamily === 'string' && options.fontFamily.trim().length > 0
      ? options.fontFamily.trim()
      : (normalizedFaces.length > 0 ? normalizedFaces[0].family : undefined);
    const sizePxHint = positiveNumber(options.defaultFontSizePx) !== null
      ? options.defaultFontSizePx
      : (positiveNumber(options.fontSizePx) !== null ? options.fontSizePx : null);
    const shaperOptions = buildFontShaperOptions(options, wx, normalizedFaces, familyHint, sizePxHint);
    shaperOptions.coreExports = coreExports;
    shaperOptions.profile = WX_AIR_FONT_CORE_PROFILE;
    try {
      fontResult = await createWxFontShaper(shaperOptions);
    } catch (err) {
      throw new WxAirBootError(
        `createWxAirBoot: canonical wx font shaper initialization failed: ${errorMessage(err)}`,
        WX_AIR_BOOT_ERROR_CODES.FONT_SHAPER_FAILED,
        err,
      );
    }
    const shaper = fontResult.shaper;
    // The single unified core load is reported once as `core` / `coreWasm`;
    // the font shaper contributes only the faces it opened from that core.
    const fontOpenedFaces = Array.isArray(fontResult.openedFaces)
      ? fontResult.openedFaces.map((entry) => ({ ...entry }))
      : [];
    // M273: the baked FontAsset is the sole metric authority; the assembly
    // builds its FontAsset metrics provider from the forwarded options (a
    // FontAsset was required above, and explicit provider injection fails closed).

    // 4c. Layout kernel exports come from the same unified core instantiation:
    // the full validated core exports table (ABI 4 or ABI 5, selected by the
    // core's air_core_abi_version() probe) is handed to the assembly.
    // resolveAssemblyLayoutCoreOptions + the air-layout engine validate the
    // binding fail-closed themselves (per-ABI known caps mask: ABI 4 0x7ffe /
    // ABI 5 0x3fffffe, legacy v1-v3 union 0x1ffe; LAYOUT capability bit;
    // required air_layout_* exports).

    // 5. Runtime assembly on the single tree.
    const assemblyOptions = {
      doc,
      platform: host,
      cssTexts,
      shaper,
    };
    assemblyOptions.layoutExports = coreExports;
    // M533: hand the assembly the exact closure installed on the document so
    // its M529 auto-install/restore path binds the same provider identity
    // instead of overwriting it with its own handle — dispose then clears the
    // document provider via the ownership guard and the LIFO restore leaves it
    // null rather than resurrecting this boot's closure.
    if (queryCoreProvider !== null) assemblyOptions.queryCore = queryCoreProvider;
    for (const key of ASSEMBLY_OPTION_KEYS) {
      if (options[key] !== undefined) assemblyOptions[key] = options[key];
    }
    assemblyOptions.precompiledRules = precompiledRules;
    if (keyframesAlias !== null && options.keyframesOf === undefined && options.getKeyframes === undefined) {
      assemblyOptions.keyframesOf = keyframesAlias;
    }
    if (normalizedFaces.length > 0) assemblyOptions.fontFaces = normalizedFaces;
    // No pinned viewport by default: the assembly reads the live host viewport
    // (wxAirHost.getViewport()) at creation and on every frame, so wx.onWindowResize
    // adapts layout. An explicit options.viewport pins it only when the caller asks.
    if (options.viewport !== undefined && options.viewport !== null) {
      assemblyOptions.viewport = options.viewport;
    }
    try {
      assembly = createAir1RuntimeAssembly(assemblyOptions);
    } catch (err) {
      throw new WxAirBootError(
        `createWxAirBoot: runtime assembly creation failed: ${errorMessage(err)}`,
        WX_AIR_BOOT_ERROR_CODES.ASSEMBLY_FAILED,
        err,
      );
    }

    // 6. Font/resource registration settles before the boot resolves (fail closed).
    let readyResult;
    try {
      readyResult = await assembly.ready;
    } catch (err) {
      throw new WxAirBootError(
        `createWxAirBoot: runtime assembly ready failed: ${errorMessage(err)}`,
        WX_AIR_BOOT_ERROR_CODES.READY_FAILED,
        err,
      );
    }
    if (!readyResult || readyResult.ok !== true) {
      const cause = readyResult && readyResult.error ? readyResult.error : null;
      throw new WxAirBootError(
        `createWxAirBoot: runtime assembly resources failed to load: ${cause ? errorMessage(cause) : 'unknown error'}`,
        WX_AIR_BOOT_ERROR_CODES.READY_FAILED,
        cause || undefined,
      );
    }

    // 7. Layout feedback on the same document (DOM geometry + input hit testing).
    layoutFeedback = createLayoutFeedback({
      doc,
      getViewport: () => host.getViewport(),
    });
    layoutFeedback.attach();
    layoutFeedback.attachAssembly(assembly);

    // 8. Shared air-input bridge over the single document, fed by platform.onInput.
    const getLayoutOf = (node) => {
      const runtimeHandle = assembly && assembly.runtime ? assembly.runtime : null;
      if (runtimeHandle && typeof runtimeHandle.getLayoutBox === 'function') {
        try {
          const box = runtimeHandle.getLayoutBox(node);
          if (box) return box;
        } catch {
          // Fall through to a caller-provided document layout provider.
        }
      }
      const provider = doc && doc._layoutProvider ? doc._layoutProvider : null;
      if (typeof provider === 'function') return provider(node);
      if (provider && typeof provider.getRect === 'function') return provider.getRect(node);
      return null;
    };
    const bridgeOptions = {
      doc,
      platform: host,
      getViewport: () => host.getViewport(),
      getLayoutOf,
      now: () => host.now(),
    };
    for (const key of INPUT_BRIDGE_OPTION_KEYS) {
      if (options[key] !== undefined) bridgeOptions[key] = options[key];
    }
    // M232: forward the validated unified core handle so hit tests run in-core
    // through the air_hit_* namespace (CAP_HIT_TEST). The handle carries the
    // full core exports + shared memory + verified capabilities mask; the
    // bridge adapter fails closed if the core lacks CAP_HIT_TEST.
    if (coreExports && coreCapabilities !== null) {
      bridgeOptions.core = {
        exports: coreExports,
        memory: coreExports.memory,
        capabilities: coreCapabilities,
      };
    }
    try {
      inputBridge = createAirInputBridge(bridgeOptions);
      if (options.connectInput !== false) inputBridge.connect();
    } catch (err) {
      throw new WxAirBootError(
        `createWxAirBoot: input bridge wiring failed: ${errorMessage(err)}`,
        WX_AIR_BOOT_ERROR_CODES.INPUT_FAILED,
        err,
      );
    }

    // 9. Controller: frame driving, loop, stats and idempotent teardown.
    let disposed = false;
    let running = false;
    let pendingFrameId = null;
    let frameCount = 0;
    let renderedFrameCount = 0;
    let failedFrames = 0;
    let lastFrame = null;
    let lastError = null;
    let lastFailure = null;

    function renderFrame(timestamp) {
      if (disposed) return { rendered: false, reason: 'disposed' };
      let result;
      try {
        result = assembly.renderFrame(timestamp);
      } catch (err) {
        lastError = err;
        throw err;
      }
      frameCount += 1;
      lastFrame = result;
      // M320: capture rendered:false fail-closed results (runtime frame failure
      // objects carry code + structured feature fields) for getStats telemetry.
      if (result && result.rendered === true) {
        renderedFrameCount += 1;
      } else if (result && (typeof result.code === 'string' || typeof result.error === 'string')) {
        failedFrames += 1;
        const failure = {
          frameIndex: frameCount - 1,
          code: typeof result.code === 'string' && result.code.length > 0 ? result.code : null,
          error: typeof result.error === 'string' ? result.error : null,
          phase: typeof result.phase === 'string' ? result.phase : null,
        };
        for (const key of ['feature', 'featureName', 'nodeId', 'reason', 'stage']) {
          if (result[key] !== undefined && result[key] !== null) failure[key] = result[key];
        }
        lastFailure = failure;
      }
      return result;
    }

    function step(timestamp) {
      if (disposed) return { rendered: false, reason: 'disposed' };
      const ts = timestamp === undefined ? host.now() : timestamp;
      return renderFrame(ts);
    }

    function onFrame(timestamp) {
      pendingFrameId = null;
      if (!running || disposed) return;
      try {
        renderFrame(timestamp);
      } catch (err) {
        lastError = err;
        stop();
        return;
      }
      if (running && !disposed) scheduleFrame();
    }

    function scheduleFrame() {
      if (!running || disposed || pendingFrameId !== null) return false;
      pendingFrameId = host.requestFrame(onFrame);
      return true;
    }

    function start() {
      if (disposed) return false;
      if (running) return false;
      running = true;
      try {
        scheduleFrame();
      } catch (err) {
        running = false;
        lastError = err;
        throw err;
      }
      return true;
    }

    function stop() {
      const wasActive = running || pendingFrameId !== null;
      running = false;
      if (pendingFrameId !== null) {
        const id = pendingFrameId;
        pendingFrameId = null;
        try {
          host.cancelFrame(id);
        } catch {
          // Best-effort cancel.
        }
      }
      return wasActive;
    }

    function dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      try { stop(); } catch { /* best-effort teardown */ }
      try { inputBridge.dispose(); } catch { /* best-effort teardown */ }
      try { layoutFeedback.detach(); } catch { /* best-effort teardown */ }
      clearKernelProviders();
      clearAnimKernelAdapter();
      try { assembly.dispose(); } catch { /* best-effort teardown */ }
      clearBootCoreAdapters();
      try { host.dispose(); } catch { /* best-effort teardown */ }
      try {
        if (shaper && typeof shaper.dispose === 'function') shaper.dispose();
      } catch {
        // Best-effort teardown.
      }
      return { disposed: true, alreadyDisposed: false };
    }

    function getStats() {
      let assemblyStats = null;
      try {
        assemblyStats = typeof assembly.getStats === 'function' ? assembly.getStats() : null;
      } catch {
        assemblyStats = null;
      }
      let inputStats = null;
      try {
        const inputState = typeof inputBridge.getState === 'function' ? inputBridge.getState() : null;
        inputStats = inputState && inputState.stats ? { ...inputState.stats } : null;
      } catch {
        inputStats = null;
      }
      let viewport = null;
      try {
        viewport = host.getViewport();
      } catch {
        viewport = null;
      }
      return {
        schema: WX_AIR_BOOT_SCHEMA_VERSION,
        evidenceLayer: WX_AIR_BOOT_EVIDENCE_LAYER,
        disposed,
        running,
        frames: frameCount,
        renderedFrames: renderedFrameCount,
        failedFrames,
        lastFrame,
        lastFailure,
        lastError: lastError ? errorMessage(lastError) : null,
        viewport,
        core: coreWasmMeta ? { ...coreWasmMeta, attemptedPaths: coreWasmMeta.attemptedPaths ? coreWasmMeta.attemptedPaths.slice() : undefined } : null,
        anim: animAdapterMeta
          ? { ...animAdapterMeta, bound: animKernelAdapter !== null }
          : { bound: false },
        font: {
          openedFaces: fontOpenedFaces.map((entry) => ({ ...entry })),
        },
        assembly: assemblyStats,
        input: inputStats,
      };
    }

    const controller = {
      schema: WX_AIR_BOOT_SCHEMA_VERSION,
      evidenceLayer: WX_AIR_BOOT_EVIDENCE_LAYER,
      doc,
      platform: host,
      host,
      shaper,
      fontMetricsProvider: (assembly && assembly.fontEngine && assembly.fontEngine.metricsProvider)
        ? assembly.fontEngine.metricsProvider
        : null,
      coreWasm: coreWasmMeta
        ? { ...coreWasmMeta, attemptedPaths: coreWasmMeta.attemptedPaths ? coreWasmMeta.attemptedPaths.slice() : undefined }
        : null,
      assembly,
      runtime: assembly.runtime,
      inputBridge,
      layoutFeedback,
      renderFrame,
      step,
      start,
      stop,
      dispose,
      getStats,
      getViewport: () => host.getViewport(),
    };
    Object.defineProperty(controller, 'stats', {
      get: getStats,
      enumerable: true,
      configurable: false,
    });
    return controller;
  } catch (err) {
    clearKernelProviders();
    clearAnimKernelAdapter();
    if (inputBridge && typeof inputBridge.dispose === 'function') {
      try { inputBridge.dispose(); } catch { /* best-effort cleanup */ }
    }
    if (layoutFeedback && typeof layoutFeedback.detach === 'function') {
      try { layoutFeedback.detach(); } catch { /* best-effort cleanup */ }
    }
    if (assembly && typeof assembly.dispose === 'function') {
      try { assembly.dispose(); } catch { /* best-effort cleanup */ }
    }
    clearBootCoreAdapters();
    if (fontResult && fontResult.shaper && typeof fontResult.shaper.dispose === 'function') {
      try { fontResult.shaper.dispose(); } catch { /* best-effort cleanup */ }
    }
    try { host.dispose(); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

export default createWxAirBoot;
