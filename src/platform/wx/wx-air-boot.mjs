/**
 * WeChat AIR1 boot: Phase E wx entry on the SAME single-tree stack as Web.
 *
 * `createWxAirBoot(options?) -> Promise<controller>` composes only the merged
 * shared stack (zero wx-only engine fork, zero node:* imports, no dynamic code
 * evaluation — WeChat JSVM code-string ban):
 *
 *   - VirtualDocument (air-vnode): `options.doc` is adopted as the single live
 *     tree (Phase A) or built once from `options.html` through the pure JS
 *     `buildDocumentFromHtml` parser. Phase F final form: `options.precompiledRules`
 *     (APR1 bytes or decoded table; normalized here, non-APR1 bytes fail closed)
 *     is REQUIRED — CSS text collection/compilation is removed and
 *     `options.cssTexts` is rejected fail-closed; the assembly receives no CSS
 *     texts. `options.keyframes` injects an explicit keyframes provider alias
 *     (`keyframesOf`) for the packed `@keyframes` sidecar.
 *   - AirHostPlatform: `createWxAirHost` (13-method contract) is the platform
 *     passed to `createAir1RuntimeAssembly`; screen canvas / WebGL2 / touch /
 *     resize / font loading / image decoding / package reads all stay behind
 *     that contract.
 *   - Fonts: M186 loads the single unified persistent core (`audit_core.wasm`
 *     + `.wasm.br` twin, `audit-core` 112-export profile) once through
 *     `loadWxCoreWasm`; the same exports feed the font namespace (shared
 *     `coreExports` -> `createWxFontShaper`, canonical font-core adapter) and
 *     the layout namespace (assembly `layoutExports`). Explicit legacy
 *     options (`fontWasmBytes` / `fontWasmPackagePath` / `packagePath` /
 *     `wasmBytes` / `legacyTwoWasm`) keep the old standalone
 *     `audit_font_shaper.wasm` + `audit_layout_kernel.wasm` two-wasm loading;
 *     combining explicit core options with explicit legacy options fails closed
 *     with WX_AIR_BOOT_WASM_SOURCE_CONFLICT (no silent precedence).
 *     Metrics require a baked FontAsset (`options.fontAsset` / `options.fontAssets`,
 *     e.g. games/<id>/font.faf1) or an explicit `options.fontMetricsProvider`
 *     override; without one the boot fails closed with
 *     WX_AIR_BOOT_FONT_REQUIRED. Raw .ttf face bytes (`fontFaces` / `faces` /
 *     `fontBytes`) only open raster/loadFont faces and never act as a metrics
 *     fallback (legacy ttf metrics path removed).
 *   - Runtime: `createAir1RuntimeAssembly({ doc, platform, shaper,
 *     metricsProvider, cssTexts, ... })` runs style resolve -> layout ->
 *     render plan -> WebGL2 draw on that single tree. Every frame is driven by
 *     the controller (`renderFrame` / `step` / `start` / `stop`); `dispose`
 *     tears down the input bridge, layout feedback, assembly, host and owned
 *     shaper idempotently.
 *   - Input: the shared air-input bridge is connected to `platform.onInput`
 *     and hit-tests the live document through `runtime.getLayoutBox(node)`.
 *   - Scripts: the assembly never executes `<script>` text. Game scripts run
 *     only through the caller-supplied synchronous native callback
 *     `options.runGameScripts({ window, document, platform })`; the boot never
 *     compiles script strings itself.
 *
 * Evidence layer: L1-static-host-shim (pure Node mocks; not run on L3/L4).
 */

import { createWxAirHost } from './wx-air-host.mjs';
import { WX_AIR_FONT_CORE_PROFILE, createWxFontShaper } from './wx-air-font.mjs';
import { WASM_EXPORT_PROFILES, instantiateWxWasm, loadWxCoreWasm, validateWasmExports } from './wx-wasm-loader.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from './wx-entry.mjs';
import { buildDocumentFromHtml } from '../../air-vnode/html-builder.mjs';
import { createAir1RuntimeAssembly } from '../../air-assembly/assembly.mjs';
import { createAirInputBridge } from '../../air-input/bridge.mjs';
import { createLayoutFeedback } from '../../air-web-boot/layout.mjs';

export const WX_AIR_BOOT_SCHEMA_VERSION = 'audit-wx-air-boot/1';
export const WX_AIR_BOOT_EVIDENCE_LAYER = 'L1-static-host-shim';
// M186: default wasm source is the single unified persistent core
// (`audit-wasm/audit_core.wasm` + `.wasm.br` twin, 112-export `audit-core`
// profile). The standalone layout kernel path below is legacy-explicit only.
export const WX_AIR_CORE_WASM_PACKAGE_PATH = WX_ENTRY_AUDIT_CORE_WASM_PATHS.core;
export const WX_AIR_LAYOUT_KERNEL_PACKAGE_PATH = 'audit_layout_kernel.wasm';
const LAYOUT_LOADER_PASSTHROUGH_KEYS = Object.freeze([
  'byteHost', 'mode', 'imports', 'readBytes', 'fetch', 'allowByteFallback', 'expectedExports', 'hostKind',
]);
const CORE_LOADER_PASSTHROUGH_KEYS = Object.freeze([
  'byteHost', 'mode', 'imports', 'readBytes', 'fetch', 'allowByteFallback', 'expectedExports', 'hostKind',
  'brFallback', 'brPackagePath',
]);

export const WX_AIR_BOOT_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_AIR_BOOT_INVALID_OPTIONS',
  WX_REQUIRED: 'WX_AIR_BOOT_WX_REQUIRED',
  DOCUMENT_REQUIRED: 'WX_AIR_BOOT_DOCUMENT_REQUIRED',
  FONT_REQUIRED: 'WX_AIR_BOOT_FONT_REQUIRED',
  FONT_SHAPER_FAILED: 'WX_AIR_BOOT_FONT_SHAPER_FAILED',
  CORE_WASM_FAILED: 'WX_AIR_BOOT_CORE_WASM_FAILED',
  LAYOUT_WASM_FAILED: 'WX_AIR_BOOT_LAYOUT_WASM_FAILED',
  WASM_SOURCE_CONFLICT: 'WX_AIR_BOOT_WASM_SOURCE_CONFLICT',
  PRECOMPILED_RULES_REQUIRED: 'WX_AIR_BOOT_PRECOMPILED_RULES_REQUIRED',
  PRECOMPILED_RULES_INVALID: 'WX_AIR_BOOT_PRECOMPILED_RULES_INVALID',
  CSS_TEXT_UNSUPPORTED: 'WX_AIR_BOOT_CSS_TEXT_UNSUPPORTED',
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

const FONT_SHAPER_OPTION_KEYS = Object.freeze([
  'byteHost',
  'mode',
  'imports',
  'readBytes',
  'fetch',
  'allowByteFallback',
  'expectedExports',
  'host',
  'wxWebAssembly',
  'WXWebAssembly',
  'hostKind',
  'instantiateWxWasmFn',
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
  'strictFontAsset',
  'defaultFontSizePx',
  'defaultFontWeight',
  'defaultFontStyle',
  'faceIndex',
  'fontBytes',
  'layoutWasmBytes',
  'layoutWasmModule',
  'layoutWasmInstance',
  'layoutInstance',
  'layoutExports',
  'layoutWasmExports',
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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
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

function rejectCssTexts(raw) {
  if (raw === undefined || raw === null) return;
  if (!Array.isArray(raw)) throw optionError('options.cssTexts must be an array of CSS strings');
  for (let i = 0; i < raw.length; i += 1) {
    if (typeof raw[i] !== 'string') {
      throw optionError(`options.cssTexts[${i}] must be a string`);
    }
  }
  if (raw.length > 0) {
    throw new WxAirBootError(
      'createWxAirBoot: options.cssTexts is no longer supported (CSS text compilation fallback removed; pass options.precompiledRules baked as rules.apr1)',
      WX_AIR_BOOT_ERROR_CODES.CSS_TEXT_UNSUPPORTED,
    );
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

function resolveMetricsProvider(options) {
  const raw = options.fontMetricsProvider !== undefined
    ? options.fontMetricsProvider
    : options.metricsProvider;
  if (raw === undefined || raw === null) return null;
  if (!isObjectLike(raw)
    || typeof raw.getAdvance !== 'function'
    || typeof raw.getMetrics !== 'function') {
    throw optionError('options.fontMetricsProvider must expose getAdvance() and getMetrics()');
  }
  return raw;
}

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
  const packagePath = options.fontWasmPackagePath !== undefined
    ? options.fontWasmPackagePath
    : options.packagePath;
  if (packagePath !== undefined) shaperOptions.packagePath = packagePath;
  const wasmBytes = options.fontWasmBytes !== undefined
    ? options.fontWasmBytes
    : options.wasmBytes;
  if (wasmBytes !== undefined) shaperOptions.bytes = wasmBytes;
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
 * @param {object} [options.wx] WeChat wx host object (defaults to globalThis.wx inside the call).
 * @param {object} [options.screenCanvas] Main screen canvas (else wx.createCanvas() first call).
 * @param {string} [options.html] HTML string parsed into a single VirtualDocument.
 * @param {object} [options.doc] Prebuilt VirtualDocument adopted as the single live tree.
 * @param {Function} [options.runGameScripts] Synchronous native callback ({ window, document, platform }).
 * @param {object|Array|Map} [options.fontAsset] Baked FontAsset (FAF1) metrics source.
 * @param {Array|Map|object} [options.fontFaces] Optional raster face descriptors (never a metrics fallback).
 * @param {object} [options.fontMetricsProvider] Deterministic metrics provider override.
 * @param {string} [options.fontWasmPackagePath] wx package path of audit_font_shaper.wasm.
 * @param {Uint8Array} [options.fontWasmBytes] Preloaded audit_font_shaper.wasm bytes.
 * @returns {Promise<object>} boot controller
 */
export async function createWxAirBoot(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('createWxAirBoot: options must be a plain object');
  }
  const wx = options.wx !== undefined
    ? options.wx
    : (typeof globalThis !== 'undefined' && globalThis ? globalThis.wx : undefined);
  if (!isObjectLike(wx)) {
    throw new WxAirBootError(
      'createWxAirBoot: options.wx (WeChat wx host object) is required',
      WX_AIR_BOOT_ERROR_CODES.WX_REQUIRED,
    );
  }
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
  rejectCssTexts(options.cssTexts);
  const precompiledRules = normalizePrecompiledRulesOption(options.precompiledRules);
  if (!(isPlainObject(precompiledRules) && Array.isArray(precompiledRules.rules))) {
    assertApr1ByteHeader(precompiledRules);
  }
  const keyframesAlias = normalizeKeyframesOption(options.keyframes);
  const explicitMetricsProvider = resolveMetricsProvider(options);
  const faceSource = options.fontFaces !== undefined ? options.fontFaces : options.faces;
  const faceLabel = options.fontFaces !== undefined ? 'options.fontFaces' : 'options.faces';
  const normalizedFaces = normalizeFontFaces(faceSource, faceLabel);
  const fontAssetOptionActive = (options.fontAsset !== undefined && options.fontAsset !== null)
    || (options.fontAssets !== undefined && options.fontAssets !== null);
  if (explicitMetricsProvider === null && !fontAssetOptionActive) {
    throw new WxAirBootError(
      'createWxAirBoot: a baked FontAsset (options.fontAsset / options.fontAssets, e.g. games/<id>/font.faf1) or options.fontMetricsProvider is required; raw .ttf font metrics fallback is forbidden',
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

  try {
    // 1. Single VirtualDocument (Phase A): adopt caller doc or parse options.html once.
    const doc = providedDoc !== null ? providedDoc : buildDocumentFromHtml(options.html);

    // 2. Scripts: host-registered synchronous native callback only (never compile script text).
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

    // 3. CSS: precompiled APR1 rules are required (fail-closed above); the
    //    assembly decodes the rule table directly and never text-compiles CSS.
    //    No <style>/cssTexts collection happens on the wx path.
    const cssTexts = [];

    // 4. Wasm source (M186): single unified persistent core by default.
    //    core mode: one audit_core.wasm (.wasm.br twin fallback) instantiation via
    //    the strict 112-export `audit-core` profile feeds BOTH the font namespace
    //    (shared exports -> createWxFontShaper({ coreExports })) and the layout
    //    namespace (assembly layoutExports).
    //    legacy mode (explicit fontWasmBytes / fontWasmPackagePath / packagePath /
    //    wasmBytes / legacyTwoWasm): standalone audit_font_shaper.wasm profile and
    //    standalone audit_layout_kernel.wasm loader, kept for explicit callers.
    //    Explicit core options combined with explicit legacy options fail closed:
    //    silent precedence would ignore one of the caller's wasm sources.
    const explicitLegacyFont = options.legacyTwoWasm === true
      || options.fontWasmBytes !== undefined
      || options.wasmBytes !== undefined
      || options.fontWasmPackagePath !== undefined
      || options.packagePath !== undefined;
    const hasCoreOption = options.coreExports !== undefined
      || options.coreInstance !== undefined
      || options.coreWasmInstance !== undefined
      || options.coreWasmModule !== undefined
      || options.coreWasmBytes !== undefined
      || options.coreWasmPackagePath !== undefined;
    if (hasCoreOption && explicitLegacyFont) {
      throw new WxAirBootError(
        'createWxAirBoot: explicit unified-core wasm options cannot be combined with explicit legacy two-wasm options (fontWasmPackagePath/fontWasmBytes/packagePath/wasmBytes/legacyTwoWasm)',
        WX_AIR_BOOT_ERROR_CODES.WASM_SOURCE_CONFLICT,
      );
    }
    const coreMode = hasCoreOption || !explicitLegacyFont;
    let coreExports = null;
    let coreWasmMeta = null;

    if (coreMode) {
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
        try {
          coreExports = validateWasmExports(injectedCore, { profile: 'audit-core' });
        } catch (err) {
          throw new WxAirBootError(
            `createWxAirBoot: injected unified core exports failed audit-core validation: ${errorMessage(err)}`,
            WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED,
            err,
          );
        }
        coreWasmMeta = {
          profile: 'audit-core',
          injected: true,
          path: null,
          mode: 'injected',
          hostKind: null,
          hostSource: null,
          usedByteFallback: false,
          usedBrFallback: false,
          exportCount: Object.keys(coreExports).length,
          expectedExportCount: WASM_EXPORT_PROFILES['audit-core'].expectedExportCount,
        };
      } else {
        const pkgPath = typeof options.coreWasmPackagePath === 'string' && options.coreWasmPackagePath.length > 0
          ? options.coreWasmPackagePath
          : WX_AIR_CORE_WASM_PACKAGE_PATH;
        const coreLoaderOptions = { packagePath: pkgPath };
        if (options.host !== undefined) coreLoaderOptions.host = options.host;
        else if (options.wxWebAssembly !== undefined) coreLoaderOptions.host = options.wxWebAssembly;
        else if (wx && wx.WXWebAssembly !== undefined) coreLoaderOptions.host = wx.WXWebAssembly;
        else if (wx && wx.WebAssembly !== undefined) coreLoaderOptions.host = wx.WebAssembly;
        for (const key of CORE_LOADER_PASSTHROUGH_KEYS) {
          if (options[key] !== undefined) coreLoaderOptions[key] = options[key];
        }
        if (options.coreWasmBytes !== undefined) coreLoaderOptions.bytes = options.coreWasmBytes;
        if (options.instantiateWxWasmFn !== undefined) coreLoaderOptions.instantiateWxWasmFn = options.instantiateWxWasmFn;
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
        coreWasmMeta = {
          profile: 'audit-core',
          injected: false,
          path: typeof coreResult.corePath === 'string' ? coreResult.corePath : pkgPath,
          requestedPath: pkgPath,
          mode: typeof coreResult.mode === 'string' ? coreResult.mode : null,
          hostKind: typeof coreResult.hostKind === 'string' ? coreResult.hostKind : null,
          hostSource: typeof coreResult.hostSource === 'string' ? coreResult.hostSource : null,
          usedByteFallback: coreResult.usedByteFallback === true,
          usedBrFallback: coreResult.coreBrFallback === true,
          attemptedPaths: Array.isArray(coreResult.attemptedPaths) ? coreResult.attemptedPaths.slice() : [pkgPath],
          exportCount: Object.keys(coreExports).length,
          expectedExportCount: WASM_EXPORT_PROFILES['audit-core'].expectedExportCount,
        };
      }
    }

    // 4a. Canonical wx font shaper + metrics provider.
    const familyHint = typeof options.fontFamily === 'string' && options.fontFamily.trim().length > 0
      ? options.fontFamily.trim()
      : (normalizedFaces.length > 0 ? normalizedFaces[0].family : undefined);
    const sizePxHint = positiveNumber(options.defaultFontSizePx) !== null
      ? options.defaultFontSizePx
      : (positiveNumber(options.fontSizePx) !== null ? options.fontSizePx : null);
    const shaperOptions = buildFontShaperOptions(options, wx, normalizedFaces, familyHint, sizePxHint);
    if (coreMode) {
      shaperOptions.coreExports = coreExports;
      shaperOptions.profile = WX_AIR_FONT_CORE_PROFILE;
    } else {
      shaperOptions.profile = 'audit-font-shaper';
    }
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
    // Unified-core mode reports the single core load (path/mode/host/br fallback)
    // as the font wasm provenance; legacy mode reports the standalone loader result.
    const fontWasmMeta = coreMode && coreWasmMeta
      ? {
        profile: 'audit-core',
        path: coreWasmMeta.path,
        mode: coreWasmMeta.mode,
        hostKind: coreWasmMeta.hostKind,
        hostSource: coreWasmMeta.hostSource,
        usedByteFallback: coreWasmMeta.usedByteFallback,
        usedBrFallback: coreWasmMeta.usedBrFallback,
        exportCount: fontResult.exportCount,
        openedFaces: Array.isArray(fontResult.openedFaces) ? fontResult.openedFaces.map((entry) => ({ ...entry })) : [],
      }
      : {
        profile: fontResult.profile,
        path: fontResult.path,
        mode: fontResult.mode,
        hostKind: fontResult.hostKind,
        hostSource: fontResult.hostSource,
        usedByteFallback: fontResult.usedByteFallback,
        usedBrFallback: fontResult.usedBrFallback === true,
        exportCount: fontResult.exportCount,
        openedFaces: Array.isArray(fontResult.openedFaces) ? fontResult.openedFaces.map((entry) => ({ ...entry })) : [],
      };
    // FontAsset mode: never hand the shaper-backed provider to the assembly (it
    // would shadow the FontAsset provider as an explicit override); the
    // assembly builds its FontAsset metrics provider from the forwarded options.
    const effectiveMetricsProvider = explicitMetricsProvider !== null
      ? explicitMetricsProvider
      : (fontAssetOptionActive ? null : fontResult.fontMetricsProvider);

    // 4b. Layout kernel wasm (ABI v2). In core mode the same unified-core
    // instantiation supplies the air_layout_* namespace (layoutExports =
    // coreExports) unless the caller injected explicit layout exports/instance.
    // In legacy mode the standalone audit-layout-kernel profile is loaded once.
    let resolvedLayoutExports = options.layoutExports || options.layoutWasmExports
      || (options.layoutInstance && options.layoutInstance.exports)
      || (options.layoutWasmInstance && options.layoutWasmInstance.exports)
      || (options.layoutWasmModule && options.layoutWasmModule.exports)
      || null;
    const hasLayoutBytesOrModule = options.layoutWasmBytes !== undefined || options.layoutWasmModule !== undefined;
    if (!resolvedLayoutExports && !hasLayoutBytesOrModule) {
      const explicitLayoutPath = typeof options.layoutWasmPackagePath === 'string' && options.layoutWasmPackagePath.length > 0;
      if (coreMode && !explicitLayoutPath) {
        resolvedLayoutExports = coreExports;
      } else {
        const layoutPkgPath = explicitLayoutPath
          ? options.layoutWasmPackagePath
          : WX_AIR_LAYOUT_KERNEL_PACKAGE_PATH;
        const loaderOptions = { profile: 'audit-layout-kernel' };
        if (options.host !== undefined) loaderOptions.host = options.host;
        else if (options.wxWebAssembly !== undefined) loaderOptions.host = options.wxWebAssembly;
        else if (wx && wx.WXWebAssembly !== undefined) loaderOptions.host = wx.WXWebAssembly;
        else if (wx && wx.WebAssembly !== undefined) loaderOptions.host = wx.WebAssembly;
        for (const key of LAYOUT_LOADER_PASSTHROUGH_KEYS) {
          if (options[key] !== undefined) loaderOptions[key] = options[key];
        }
        const instantiateFn = typeof options.instantiateWxWasmFn === 'function' ? options.instantiateWxWasmFn : instantiateWxWasm;
        let layoutResult;
        try {
          layoutResult = await instantiateFn(layoutPkgPath, loaderOptions);
        } catch (err) {
          throw new WxAirBootError(
            `createWxAirBoot: layout kernel wasm load failed (${layoutPkgPath}): ${errorMessage(err)}`,
            WX_AIR_BOOT_ERROR_CODES.LAYOUT_WASM_FAILED,
            err,
          );
        }
        resolvedLayoutExports = layoutResult && layoutResult.exports
          ? layoutResult.exports
          : (layoutResult && layoutResult.instance && layoutResult.instance.exports
            ? layoutResult.instance.exports
            : null);
        if (!resolvedLayoutExports) {
          throw new WxAirBootError(
            `createWxAirBoot: layout kernel wasm loader returned no exports (${layoutPkgPath})`,
            WX_AIR_BOOT_ERROR_CODES.LAYOUT_WASM_FAILED,
          );
        }
      }
    }

    // 5. Runtime assembly on the single tree.
    const assemblyOptions = {
      doc,
      platform: host,
      cssTexts,
      shaper,
    };
    if (effectiveMetricsProvider !== null) assemblyOptions.metricsProvider = effectiveMetricsProvider;
    if (resolvedLayoutExports) assemblyOptions.layoutExports = resolvedLayoutExports;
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
    let lastFrame = null;
    let lastError = null;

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
      try { assembly.dispose(); } catch { /* best-effort teardown */ }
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
        lastFrame,
        lastError: lastError ? errorMessage(lastError) : null,
        viewport,
        core: coreWasmMeta ? { ...coreWasmMeta, attemptedPaths: coreWasmMeta.attemptedPaths ? coreWasmMeta.attemptedPaths.slice() : undefined } : null,
        font: {
          ...fontWasmMeta,
          openedFaces: fontWasmMeta.openedFaces.map((entry) => ({ ...entry })),
          metricsProviderOverridden: explicitMetricsProvider !== null,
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
        || effectiveMetricsProvider,
      coreWasm: coreWasmMeta
        ? { ...coreWasmMeta, attemptedPaths: coreWasmMeta.attemptedPaths ? coreWasmMeta.attemptedPaths.slice() : undefined }
        : null,
      fontWasm: {
        ...fontWasmMeta,
        openedFaces: fontWasmMeta.openedFaces.map((entry) => ({ ...entry })),
      },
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
    if (inputBridge && typeof inputBridge.dispose === 'function') {
      try { inputBridge.dispose(); } catch { /* best-effort cleanup */ }
    }
    if (layoutFeedback && typeof layoutFeedback.detach === 'function') {
      try { layoutFeedback.detach(); } catch { /* best-effort cleanup */ }
    }
    if (assembly && typeof assembly.dispose === 'function') {
      try { assembly.dispose(); } catch { /* best-effort cleanup */ }
    }
    if (fontResult && fontResult.shaper && typeof fontResult.shaper.dispose === 'function') {
      try { fontResult.shaper.dispose(); } catch { /* best-effort cleanup */ }
    }
    try { host.dispose(); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

export default createWxAirBoot;
