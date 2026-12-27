/**
 * AIR1 runtime assembly factory (host-agnostic, pure JS).
 *
 * Wires the merged AIR1 modules into a runnable frame loop:
 *   VirtualDocument (air-vnode `buildDocumentFromHtml`)
 *     -> CSS rule collection/parsing + StyleResolver (air-style)
 *     -> layout engine (air-layout `createLayoutEngine`)
 *     -> font engine (air-font shaper + metrics provider + glyph atlas + layout/quads)
 *     -> texture upload pipeline (air-texture `createTextureManager`) + external bindings
 *     -> WebGL2 renderer (air-render `createWebGL2Renderer`)
 *     -> air-runtime `createAirRuntime` orchestrator.
 *
 * All host access is injected through `options.platform`, which must implement the 13-method
 * `AirHostPlatform` contract (air-contracts/platform-contract.mjs):
 *   getScreenCanvas, getWebGL2Context, getViewport, now, requestFrame, cancelFrame, loadFont,
 *   rasterizeGlyph, decodeImage, fetchBytes, onInput, onResize, createDocumentShim.
 * `options.platform` may also expose `publishDiagnostics(snapshot)` (used by default when no
 * explicit `publishDiagnostics` option is given).
 *
 * Font registration:
 *   - legacy mode (`options.fontBytes` only): one face opened in the shaper and registered with
 *     `platform.loadFont(family, fontBytes)` (async); `handle.ready` resolves
 *     `{ ok, loaded, family, face, error }`.
 *   - multi-face mode (`options.fontFaces` / `options.fontFamilies`, see font-faces.mjs): every
 *     face is opened in the shaper and each family is registered through `platform.loadFont`;
 *     faces are matched with air-font-stack semantics (weight/style), the configured fallback
 *     chain is appended for per-code-point coverage (CJK fallback), and `resolveRasterFont`
 *     routes glyph rasterization to the covering face family. When `options.fontFamilies` is
 *     absent, all distinct face families join the default chain after the default family. Full
 *     CSS `font-family` lists interned by the StyleResolver are preserved natively by air-runtime
 *     (`parseFontFamilyList` / `fontFamilyList` / `fontFamilyCss`) into the layoutText /
 *     measureText descriptors (plus the `resolveFontFamilyList` hook for raw `fontFamilyStrId`
 *     descriptors), so `font-family: Latin, CJK` resolves per code point without duplicating the
 *     list in `options.fontFamilies`. Array family-list inputs treat each entry as a literal family
 *     name (commas inside a quoted family name stay part of that name) and CSS strings decode escapes
 *     through air-font-stack's parser. Every host glyph rasterization call resolves through
 *     `fontEngine.resolveRasterFont`, so canvas rasterizers receive one valid family name (resolved
 *     face, or the first family of the CSS chain when no face is opened) rather than a quoted list.
 *     Multi-face `handle.ready` additionally carries `faces` / `families` (legacy `ready` keeps
 *     `{ ok, loaded, family, face, error }`). Host `loadFont` has no weight/style parameters and
 *     shaping is not GSUB-complete (limits in font-faces.mjs).
 *
 * Box extras (M539 `StyleResolver#getBoxExtras`):
 *   - the runtime receives `boxExtrasOf(node) -> resolver.getBoxExtras(node)` plus a live read-only
 *     view of the resolver side tables (`getSideTables`) alongside the `resolveTree` /
 *     `resolveDirty` side tables adopted per frame. air-runtime caches `getBoxExtras` per node per
 *     frame and feeds non-default `objectFit` / `objectPosition` (M544 IMG sizing; the resolver
 *     default `fill` carried by unrelated extras is ignored), `backdropFilter` blur chains
 *     (`backdropBlur` / `BACKDROP_BLUR` items for the composite pass, which air-render skips) and the
 *     parsed `clipPath` / `filter` / non-default `fontVariantNumeric` metadata into normalized
 *     styles and emitted items. Nodes without meaningful box-extras declarations keep the pre-bridge
 *     behavior (`getBoxExtras` returns null, or a default-only record adds no item fields).
 *   - runtime frames are held while registration (or image decoding) is pending, so glyphs are
 *     never rasterized from an unloaded family; `handle.ready` (alias `handle.fontReady`,
 *     `handle.loadFonts()`) resolves once registration settles:
 *       `const handle = createAir1RuntimeAssembly({...}); await handle.ready; handle.renderFrame();`
 *   - `handle.renderFrame()` returns `{ rendered: false, reason: 'font-pending', pending: true }`
 *     (or `'images-pending'`) while registration/decoding is pending;
 *   - when `platform.loadFont` rejects, `handle.fontState === 'failed'`, `handle.fontError` carries
 *     an `AirAssemblyError(FONT_LOAD_FAILED)`, and frames fail closed with diagnostics recording the
 *     error instead of drawing substituted glyphs with the metrics of the custom face.
 *   - unknown CSS font families are measured with the registered face and rasterized under that
 *     same family so metrics and glyph shapes cannot diverge.
 *
 * Layout options:
 *   - `options.layoutOptions` is passed through to air-layout's `createLayoutEngine`, and the
 *     same layoutEngine object (returned as `handle.layoutEngine` and used by the runtime) carries
 *     the wrapped `layoutTree` / `layoutPseudos` that fail closed while font/image resources are
 *     pending or failed and merge resolver-backed hooks per call (the original methods are
 *     restored on `dispose()`); `layoutPseudos` routes through the same wrapper so per-call
 *     viewports and dynamic pseudo rules behave exactly as `layoutTree(...).pseudos`.
 *     When the caller does not supply `getGridStyle` / `getFlexBasis` / `getRootFontSize` /
 *     `getMarginAuto` / `getPseudoStyle` / `getPseudoBox` / `getPseudoContent` (and no explicit
 *     `rootFontSize`), per-call layoutTree contexts receive resolver-backed hooks
 *     (layout-options.mjs):
 *     `StyleResolver#getGridStyle(node)` structured grid side records are converted into the raw
 *     CSS declaration object air-layout consumes, `rem` resolves through
 *     `StyleResolver#getRootFontSize(node, { viewport })`, flex-basis forwards to
 *     `resolver.getFlexBasis` when present (the current resolver has no flex-basis accessor, so
 *     explicit `layoutOptions.getFlexBasis` remains the supported path), auto margins forward to
 *     `StyleResolver#getMarginAuto(node, { viewport })` (M567; pseudo nodes route to
 *     `getMarginAuto(origin, pseudo)`), and pseudo-element boxes lay out from
 *     `StyleResolver#resolvePseudo` + `StyleResolver#getPseudoContent` (M567/M568). Explicit
 *     caller hooks always win.
 *
 * Pseudo-elements (M573):
 *   - when the resolver supports `resolvePseudo` + `getPseudoContent` and captured pseudo rules
 *     (`getPseudoRules()` non-empty), layout produces the `pseudos` map
 *     (`Map<originNode, Map<'::before'|'::after', LayoutBox>>`) and after every layout pass the
 *     assembly builds descriptor records through air-runtime `preparePseudoElements` from that map
 *     (only origins/pseudos with a laid-out box) and publishes them as runtime
 *     `deps.pseudoElements`. Descriptor style/content come from the effective layout pseudo hooks
 *     (per-call > user `layoutOptions` > resolver-backed `resolvePseudo` + `getPseudoContent`), so
 *     explicit caller pseudo hooks drive paint exactly as they drive layout; the box comes from the
 *     layout map. `deps.pseudoBoxExtrasOf = (node, pseudo) => resolver.getBoxExtras(node, pseudo)`
 *     feeds pseudo box extras to `buildRenderPlan`.
 *   - no pseudo rules / an empty layout pseudo map leaves `deps.pseudoElements` unset so frame
 *     plans stay byte-identical to the element-only path; the bridge is skipped (no tree walk)
 *     when there are no pseudo boxes; the published descriptor batch is cleared on `dispose()`.
 *     A resolver lacking the new APIs leaves the legacy layout/paint path untouched.
 *
 * Image resources:
 *   - `options.images` descriptors are decoded through `platform.decodeImage` (or an injected
 *     `options.decodeImage` / descriptor hook, with `options.env.decodeImage` as fallback when the
 *     primary decoder is unavailable, rejects, or returns an invalid result), uploaded as RGBA8
 *     textures through the assembly texture pipeline under reserved page ids (IMAGE_PAGE_BASE +
 *     index), and registered in a merged resource map handed to air-runtime's render plan for
 *     `<img src>` lookups. Relative string sources resolve against `options.baseUrl` (when it is
 *     an absolute URL) before decoding while declared keys stay verbatim. Frames are held while
 *     decoding is pending (`reason: 'images-pending'`); decode/upload failures fail closed with
 *     `AirAssemblyError(IMAGE_DECODE_FAILED)`. `options.resourceMap` entries win over decoded
 *     image entries for the same src.
 *
 * Viewport / frame loop:
 *   - `platform.onResize` is subscribed (unsubscribed on `dispose()`) and the live viewport is also
 *     compared on frame entry; a change invalidates styles and marks the runtime dirty so layout and
 *     renderer size track the new viewport;
 *   - `handle.renderFrame(timestamp?)` first flushes pending document dirty batches (so imperative
 *     rendering after DOM/style/text mutations renders the new state) and then delegates to the
 *     runtime frame.
 *   - CSS `@keyframes` are captured by the CSS text compiler, registered on the resolver
 *     (`setKeyframes`, later same-name block wins) and sampled per frame by the runtime render
 *     plan against the frame timestamp (origin `options.animationStartMs`, default 0).
 *     `options.keyframesOf` / `options.getKeyframes` forward an explicit provider that beats the
 *     resolver registry (M656); without a clock or provider frames stay on the static style.
 *
 * Composite:
 *   - explicit `options.composite` (`{ composite(ctx) | present(ctx) }`) is passed straight to
 *     air-runtime and takes precedence; the assembly does not own or dispose it.
 *   - when `options.composite` is absent and the platform provides a WebGL2 context, the assembly
 *     creates the default air-composite pipeline `createCompositePipeline({ gl, viewport })` and
 *     passes it as runtime `deps.composite`. Plans with no backdrop-blur items and no layers take
 *     the pipeline's no-op path (no GL state touched, byte-identical frame output); plans carrying
 *     `RENDER_KIND.BACKDROP_BLUR` items composite through the default backdrop-blur pass. The
 *     default pipeline is exposed as `handle.composite` and disposed on `dispose()`/rollback;
 *     construction failure fails closed with `AirAssemblyError(COMPOSITE_FAILED)`.
 *
 * Returned handle:
 *   { doc, root, runtime, styleResolver, layoutEngine, fontEngine, shaper, atlas, renderer,
 *     textureManager, composite, platform, env, baseUrl, resourceMap, viewport, init, ready,
 *     fontReady, loadFonts, fontState, fontError, imageState, imageError, renderFrame(timestamp?),
 *     flushDirty(), diagnostics(), getStats(), getViewport(), dispose() }
 *
 * Fail-closed: invalid options/platform, missing or invalid shaper wasm, missing WebGL2 context,
 * composite pipeline, renderer/texture construction failures, or invalid layout resources throw an
 * AirAssemblyError with a stable `code`.
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { buildDocumentFromHtml } from '../air-vnode/html-builder.mjs';
import { StyleResolver } from '../air-style/resolver.mjs';
import { createLayoutEngine } from '../air-layout/engine.mjs';
import { createWebGL2Renderer } from '../air-render/renderer.mjs';
import { createAirRuntime } from '../air-runtime/runtime.mjs';
import { createCompositePipeline } from '../air-composite/composite-pipeline.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError, airAssemblyError, errorMessage } from './errors.mjs';
import { createPlatformView, normalizeViewportLoose, resolveViewportOption } from './platform-view.mjs';
import { BASE_HIDE_RULES, collectStyleTexts, compileCssTextsToRules } from './css-text.mjs';
import { createAssemblyFontEngine } from './font-engine.mjs';
import { createAssemblyTexturePipeline } from './texture-pipeline.mjs';
import { buildLayoutCallContext, createResolverLayoutHooks } from './layout-options.mjs';
import { adaptBackgroundLayersForPaint, adaptBoxExtrasForPaint } from './background-layers-adapter.mjs';
import { createImageResourceLoader, normalizeImageDescriptors } from './image-resources.mjs';
import { createPseudoElementsFromLayout } from './pseudo-elements.mjs';

export const AIR1_ASSEMBLY_VERSION = 'air-assembly/1';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameViewport(a, b) {
  return Boolean(a && b)
    && a.width === b.width
    && a.height === b.height
    && a.dpr === b.dpr;
}

function normalizeHtml(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: options.html must be a string, got ${typeof value}`,
    );
  }
  return value;
}

function normalizeCssTexts(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.cssTexts must be an array of CSS strings',
    );
  }
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAir1RuntimeAssembly: options.cssTexts[${i}] must be a string`,
      );
    }
    out.push(value[i]);
  }
  return out;
}

function normalizeComposite(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value) || (typeof value.composite !== 'function' && typeof value.present !== 'function')) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.composite must be an object with composite(ctx) or present(ctx)',
    );
  }
  return value;
}

const COMPOSITE_OPTION_PASSTHROUGHS = Object.freeze([
  'fboPool', 'blur', 'layers', 'throwOnError', 'errorMode', 'earlyRelease',
  'algorithm', 'levels', 'dpr', 'scale', 'blurScale', 'tintColor',
]);

// M745: options.compositeOptions tunes the assembly-owned default composite
// pipeline (forwarded keys only; `viewport`/`gl` stay assembly-owned so a
// resize can never fight the factory viewport). Ignored entirely when an
// explicit options.composite hook is supplied (caller-owned wins).
function normalizeCompositeOptions(value) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.compositeOptions must be a plain object',
    );
  }
  const out = {};
  for (const key of COMPOSITE_OPTION_PASSTHROUGHS) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

// True when the resolver exposes pseudo resolution/content accessors AND currently captured at
// least one pseudo-element rule. StyleResolver keeps the parsed pseudo rules in `_pseudoRules`
// (checked without allocating the copied array `getPseudoRules()` returns); custom resolvers fall
// back to `getPseudoRules()`, and resolvers without it are treated as rule-bearing so the layout
// callbacks can answer per pseudo.
function resolverHasPseudoRules(resolver) {
  if (!resolver || typeof resolver !== 'object') return false;
  if (typeof resolver.resolvePseudo !== 'function' || typeof resolver.getPseudoContent !== 'function') return false;
  let internal;
  try {
    internal = resolver._pseudoRules;
  } catch (_pseudoRulesReadError) {
    internal = undefined;
  }
  if (Array.isArray(internal)) return internal.length > 0;
  if (typeof resolver.getPseudoRules === 'function') {
    try {
      const rules = resolver.getPseudoRules();
      return Array.isArray(rules) && rules.length > 0;
    } catch (_pseudoRulesError) {
      return false;
    }
  }
  return true;
}

function cloneRule(rule) {
  return {
    selector: rule.selector,
    declarations: rule.declarations.map((d) => ({ prop: d.prop, value: d.value, important: d.important })),
    media: rule.media,
    order: rule.order,
  };
}

function resolveInternedFontFamilyList(resolver, ref) {
  if (!resolver || typeof resolver !== 'object') return null;
  const numeric = Number(ref);
  if (!Number.isInteger(numeric) || numeric < 0) return null;
  const tables = resolver._tables;
  const table = tables && typeof tables === 'object' ? tables.fontFamilies : null;
  if (!table) return null;
  let value;
  if (Array.isArray(table) || ArrayBuffer.isView(table)) value = table[numeric];
  else if (typeof table === 'function') value = table(numeric);
  else if (typeof table.get === 'function') value = table.get(numeric);
  else if (typeof table === 'object') value = table[numeric];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

// Read-only view of the resolver's interned side tables (shadows / transforms / gradients / images /
// fontFamilies) for air-runtime's per-frame side-table merge. Mirrors the resolver's own sideTablesView
// shape without mutating or re-encoding it; safely returns null when the resolver exposes no `_tables`.
function resolverSideTablesView(resolver) {
  if (!resolver || typeof resolver !== 'object') return null;
  const tables = resolver._tables;
  if (!tables || typeof tables !== 'object') return null;
  return {
    shadows: tables.shadows,
    transforms: tables.transforms,
    gradients: tables.gradients,
    images: tables.images,
    fontFamilies: tables.fontFamilies,
  };
}

/**
 * Create the AIR1 runtime assembly.
 * @param {object} options
 * @param {string} [options.html]
 * @param {string[]} [options.cssTexts]
 * @param {string} [options.baseUrl]
 * @param {{width:number,height:number,dpr?:number}|Function} [options.viewport]
 * @param {object} options.platform AirHostPlatform implementation
 * @param {Uint8Array|ArrayBuffer} [options.shaperWasmBytes] audit_font_shaper.wasm bytes
 * @param {object} [options.shaper] prebuilt font shaper instead of wasm bytes
 * @param {Uint8Array|ArrayBuffer} [options.fontBytes] optional face bytes opened in the shaper and
 *   registered through `platform.loadFont(family, bytes)` (await `handle.ready`)
 * @param {Array<object>} [options.fontFaces] multi-face descriptors `{ family, bytes, weight?, style?, faceIndex? }`
 * @param {Array<string|string[]|object>} [options.fontFamilies] configured fallback family chain
 * @param {string} [options.fontFamily] default family (default 'font', or first configured family)
 * @param {function} [options.loadFont] override for `platform.loadFont(family, bytes)`
 * @param {boolean} [options.rasterizeMissingGlyphs] default true
 * @param {object} [options.composite] optional composite hook object
 * @param {object} [options.compositeOptions] default-pipeline passthroughs (M745):
 *   `fboPool`/`blur`/`layers`/`throwOnError`/`errorMode`/`earlyRelease`/
 *   `algorithm`/`levels`/`dpr`/`scale`/`blurScale`/`tintColor`; ignored when
 *   `options.composite` is supplied
 * @param {object} [options.resourceMap] image resource table passed to render plan
 * @param {Array|Map|object|string} [options.images] image descriptors decoded into textures and
 *   merged into the render-plan resource map (see image-resources.mjs)
 * @param {function} [options.decodeImage] override for `platform.decodeImage(input)`
 * @param {object} [options.externalTextures] extra page -> GL handle bindings
 * @param {object} [options.layoutOptions] air-layout engine options (passed through; explicit
 *   hooks win over resolver-backed grid/flex/root-font-size adapters)
 */
export function createAir1RuntimeAssembly(options = {}) {
  if (!isPlainObject(options)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options object is required',
    );
  }
  const platform = options.platform;
  if (platform === undefined || platform === null) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_REQUIRED,
      'createAir1RuntimeAssembly: options.platform is required (AirHostPlatform contract)',
    );
  }
  if (typeof platform !== 'object' && typeof platform !== 'function') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      'createAir1RuntimeAssembly: options.platform must be an object implementing the AirHostPlatform contract',
    );
  }
  const platformCheck = validatePlatform(platform);
  if (!platformCheck.ok) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      `createAir1RuntimeAssembly: platform missing required method(s): ${platformCheck.missing.join(', ')}`,
      { missing: platformCheck.missing },
    );
  }

  const html = normalizeHtml(options.html);
  const cssTexts = normalizeCssTexts(options.cssTexts);
  const composite = normalizeComposite(options.composite);
  const compositeOptions = normalizeCompositeOptions(options.compositeOptions);
  const baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl : null;
  const imageSpecs = normalizeImageDescriptors(options.images);
  const viewportPinned = options.viewport !== undefined && options.viewport !== null;

  // Validate/resolve viewport once, and route live reads through the same option when provided.
  const initialViewport = resolveViewportOption(platform, options.viewport);

  let doc = null;
  let styleResolver = null;
  let layoutEngine = null;
  let layoutHooks = null;
  let originalLayoutTree = null;
  let originalLayoutPseudos = null;
  let wrappedLayoutTree = null;
  let wrappedLayoutPseudos = null;
  let fontEngine = null;
  let texturePipeline = null;
  let imageResources = null;
  let renderer = null;
  let runtime = null;
  let compositePipeline = null;
  let runtimeComposite = null;
  let runtimeDeps = null;
  let pseudoElementsPublished = false;
  let resolvedViewport = { ...initialViewport };
  let disposed = false;
  let cssStats = null;
  let effectivePlatform = platform;
  let initResult = null;

  // Host font registration / image decode state. `pending` holds runtime frames; `failed` fails
  // frames closed with diagnostics instead of drawing with unloaded resources.
  let fontState = 'none';
  let fontError = null;
  let imagesState = 'none';
  let imageError = null;
  function assertFontReadyForFrame() {
    if (fontState === 'failed') {
      throw fontError || airAssemblyError(AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED, 'host font registration failed');
    }
    if (fontState === 'pending') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.FONT_NOT_READY,
        'createAir1RuntimeAssembly: host font registration is still pending',
      );
    }
  }
  function assertImagesReadyForFrame() {
    if (imagesState === 'failed') {
      throw imageError || airAssemblyError(AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED, 'image resource decoding failed');
    }
    if (imagesState === 'pending') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.IMAGE_NOT_READY,
        'createAir1RuntimeAssembly: image resources are still pending',
      );
    }
  }

  // Publish (or clear) the pseudo-element paint batch consumed by the runtime's next buildRenderPlan
  // call. Only descriptors whose pseudo box was actually laid out survive (see pseudo-elements.mjs);
  // absent/empty results leave `deps.pseudoElements` unset so the plan stays byte-identical.
  function syncPseudoElements(rootNode, callContext, layoutResult, pseudoHooks) {
    if (!runtimeDeps) return;
    const layoutPseudos = layoutResult && typeof layoutResult === 'object' ? layoutResult.pseudos : null;
    let descriptors = null;
    if (
      layoutPseudos
      && typeof layoutPseudos.get === 'function'
      && typeof layoutPseudos.size === 'number'
      && layoutPseudos.size > 0
    ) {
      const viewport = callContext && isPlainObject(callContext.viewport) ? callContext.viewport : initialViewport;
      descriptors = createPseudoElementsFromLayout({
        root: rootNode,
        layoutPseudos,
        styleResolver,
        viewport,
        pseudoHooks,
      });
    }
    if (descriptors) {
      runtimeDeps.pseudoElements = descriptors;
      pseudoElementsPublished = true;
      return;
    }
    if (pseudoElementsPublished || Object.prototype.hasOwnProperty.call(runtimeDeps, 'pseudoElements')) {
      delete runtimeDeps.pseudoElements;
      pseudoElementsPublished = false;
    }
  }

  function clearPseudoElementsState() {
    if (runtimeDeps) {
      try {
        if (Object.prototype.hasOwnProperty.call(runtimeDeps, 'pseudoElements')) delete runtimeDeps.pseudoElements;
      } catch (_pseudoStateError) {
        // Best-effort teardown; the runtime is stopped before this is called.
      }
    }
    pseudoElementsPublished = false;
    runtimeDeps = null;
  }

  try {
    doc = buildDocumentFromHtml(html);
    const root = doc.documentElement || doc.body || doc;

    const cssSources = collectStyleTexts(doc, cssTexts);
    const compiled = compileCssTextsToRules(cssSources);
    cssStats = {
      sourceCount: cssSources.length,
      ruleCount: compiled.stats.ruleCount,
      keyframesCount: compiled.stats.keyframesCount || 0,
      skippedRules: compiled.stats.skippedRules,
      skippedSelectors: compiled.stats.skippedSelectors,
      parseErrors: compiled.stats.parseErrors,
    };

    styleResolver = new StyleResolver({
      defaultFontSize: isPlainObject(options.resolverOptions) && Number(options.resolverOptions.defaultFontSize) > 0
        ? Number(options.resolverOptions.defaultFontSize)
        : 16,
    });
    const resolverRules = [
      ...BASE_HIDE_RULES.map(cloneRule),
      ...compiled.rules,
    ];
    try {
      styleResolver.setRules(resolverRules);
      if (typeof styleResolver.setKeyframes === 'function' && Array.isArray(compiled.keyframes)) {
        styleResolver.setKeyframes(compiled.keyframes);
      }
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
        `createAir1RuntimeAssembly: style rules rejected by resolver: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    layoutHooks = createResolverLayoutHooks(styleResolver, { viewport: initialViewport });
    const userLayoutOptions = isPlainObject(options.layoutOptions) ? options.layoutOptions : {};
    const layoutEngineOptions = { ...userLayoutOptions };
    // Margin-auto may stay an engine-level default (it has no per-call suppression semantics);
    // pseudo hooks must not (see the note at createLayoutEngine below).
    if (typeof layoutEngineOptions.getMarginAuto !== 'function' && typeof layoutHooks.getMarginAuto === 'function') {
      layoutEngineOptions.getMarginAuto = (node) => layoutHooks.getMarginAuto(node, resolvedViewport);
    }
    // Resolver-backed pseudo hooks are deliberately NOT installed as engine-level defaults:
    // createJsLayout backfills engine defaults into every call context that omits them, which
    // would bypass the per-call pseudoEnabled gate (rules removed after construction would keep
    // resolving pseudos) and suppress a per-call getPseudoStyle/getPseudoBox with resolver
    // content. Pseudo resolution is injected per call by buildLayoutCallContext instead, and
    // direct layoutPseudos calls route through the same wrapper below.
    layoutEngine = createLayoutEngine(layoutEngineOptions);
    // Install the guarded/adapter layoutTree directly on the engine object so direct
    // `handle.layoutEngine.layoutTree(...)` calls and the runtime share one wrapper (gates + grid/
    // flex/root-font-size/margin-auto/pseudo hooks + pseudo-element paint descriptors). The
    // original method is restored on dispose().
    originalLayoutTree = layoutEngine.layoutTree;
    originalLayoutPseudos = typeof layoutEngine.layoutPseudos === 'function' ? layoutEngine.layoutPseudos : null;
    wrappedLayoutTree = function wrappedLayoutTreeCall(rootNode, ctx) {
      assertFontReadyForFrame();
      assertImagesReadyForFrame();
      const pseudoEnabled = resolverHasPseudoRules(styleResolver);
      const callContext = buildLayoutCallContext(ctx, layoutHooks, userLayoutOptions, initialViewport, {
        pseudoEnabled,
      });
      const layoutResult = originalLayoutTree.call(layoutEngine, rootNode, callContext);
      // Mirror the effective layout pseudo hooks (per-call > user layoutOptions > engine defaults)
      // so painted pseudo descriptors use the same style/content source as layout.
      const pseudoHooks = {};
      const effectivePseudoStyle = callContext.getPseudoStyle
        || userLayoutOptions.getPseudoStyle
        || layoutEngineOptions.getPseudoStyle;
      const effectivePseudoBox = callContext.getPseudoBox
        || userLayoutOptions.getPseudoBox
        || layoutEngineOptions.getPseudoBox;
      const effectivePseudoContent = callContext.getPseudoContent
        || userLayoutOptions.getPseudoContent
        || layoutEngineOptions.getPseudoContent;
      if (typeof effectivePseudoStyle === 'function') pseudoHooks.getPseudoStyle = effectivePseudoStyle;
      if (typeof effectivePseudoBox === 'function') pseudoHooks.getPseudoBox = effectivePseudoBox;
      if (typeof effectivePseudoContent === 'function') pseudoHooks.getPseudoContent = effectivePseudoContent;
      const mergedPseudoHooks = Object.keys(pseudoHooks).length > 0 ? pseudoHooks : null;
      syncPseudoElements(rootNode, callContext, layoutResult, mergedPseudoHooks);
      return layoutResult;
    };
    layoutEngine.layoutTree = wrappedLayoutTree;
    // Route layoutPseudos through the same wrapper so per-call viewports, dynamic pseudo rules,
    // and the post-dispose restore behave exactly as layoutTree(...).pseudos.
    if (originalLayoutPseudos) {
      wrappedLayoutPseudos = function wrappedLayoutPseudosCall(rootNode, ctx) {
        return wrappedLayoutTree(rootNode, ctx).pseudos;
      };
      layoutEngine.layoutPseudos = wrappedLayoutPseudos;
    }

    fontEngine = createAssemblyFontEngine({
      shaperWasmBytes: options.shaperWasmBytes,
      shaper: options.shaper,
      fontBytes: options.fontBytes,
      fontFaces: options.fontFaces,
      fontFamilies: options.fontFamilies,
      fontFamily: options.fontFamily,
      defaultFontSizePx: options.defaultFontSizePx,
      defaultFontWeight: options.defaultFontWeight,
      defaultFontStyle: options.defaultFontStyle,
      faceIndex: options.faceIndex,
      metricsProvider: options.metricsProvider,
      atlasOptions: options.atlasOptions,
      atlas: options.atlas,
      passThroughUnknownFamily: options.passThroughUnknownFamily === true,
      fontGate: assertFontReadyForFrame,
      resolveFontFamilyList: (ref) => resolveInternedFontFamilyList(styleResolver, ref),
    });
    const multiFaceFontMode = fontEngine.multiFace === true;
    const fontTargets = Array.isArray(fontEngine.loadTargets) ? fontEngine.loadTargets : [];
    if (fontTargets.length > 0) fontState = 'pending';

    const platformOverrides = {};
    if (options.viewport !== undefined) {
      platformOverrides.getViewport = () => resolveViewportOption(platform, options.viewport);
    }
    if (typeof options.loadFont === 'function') {
      platformOverrides.loadFont = (family, bytes) => options.loadFont(family, bytes);
    }
    if (typeof options.decodeImage === 'function') {
      platformOverrides.decodeImage = (input) => options.decodeImage(input);
    }
    // Rasterization paths run through runtime's resolveRasterFont step so the host glyph rasterizer
    // receives the resolved single-face family; the assembly keeps platform overrides opt-in so the
    // original platform identity is preserved when no override is requested.
    if (options.rasterizeMissingGlyphs === false) {
      platformOverrides.rasterizeGlyph = () => null;
    }
    if (typeof options.rasterizeGlyph === 'function') {
      platformOverrides.rasterizeGlyph = (codePoint, font) => options.rasterizeGlyph(
        codePoint,
        fontEngine.resolveRasterFont(font, codePoint),
      );
    } else if (fontEngine.faceOpened && options.rasterizeMissingGlyphs !== false) {
      platformOverrides.rasterizeGlyph = (codePoint, font) => platform.rasterizeGlyph(
        codePoint,
        fontEngine.resolveRasterFont(font, codePoint),
      );
    }
    if (typeof options.fetchBytes === 'function') {
      platformOverrides.fetchBytes = (url) => options.fetchBytes(url);
    }
    effectivePlatform = createPlatformView(platform, platformOverrides);

    let gl;
    try {
      gl = effectivePlatform.getWebGL2Context();
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
        `createAir1RuntimeAssembly: WebGL2 context unavailable: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
        'createAir1RuntimeAssembly: getWebGL2Context() returned no context (WebGL2 required: no fallback)',
      );
    }

    // Explicit options.composite wins and stays caller-owned; otherwise create the default
    // air-composite pipeline (no-op for plans without backdrop-blur items / layers) and own its
    // disposal. M745: air-composite prefers the per-frame ctx viewport (the
    // runtime reads the live platform viewport every frame) and only falls
    // back to the factory viewport, so the factory value is a cold-start
    // fallback — a pinned viewport leaves ctx and fallback identical.
    // compositeOptions passthroughs tune the default pipeline
    // (fboPool/layers/blur...); viewport/gl stay assembly-owned.
    if (composite) {
      runtimeComposite = composite;
    } else {
      try {
        compositePipeline = createCompositePipeline({
          ...compositeOptions,
          gl,
          viewport: resolvedViewport,
        });
        runtimeComposite = compositePipeline;
      } catch (err) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.COMPOSITE_FAILED,
          `createAir1RuntimeAssembly: default composite pipeline construction failed: ${errorMessage(err)}`,
          { cause: err },
        );
      }
    }

    texturePipeline = createAssemblyTexturePipeline({
      gl,
      atlas: fontEngine.atlas,
      maxTextureBytes: options.maxTextureBytes,
      externalTextures: options.externalTextures,
    });

    imageResources = createImageResourceLoader({
      platform: effectivePlatform,
      texturePipeline,
      descriptors: imageSpecs,
      resourceMap: options.resourceMap,
      decodeImage: typeof options.decodeImage === 'function' ? options.decodeImage : null,
      baseUrl,
      env: options.env && typeof options.env === 'object' ? options.env : null,
    });
    if (imageResources.active) imagesState = 'pending';
    const effectiveResourceMap = imageResources.active ? imageResources.resourceMap : options.resourceMap;

    try {
      renderer = createWebGL2Renderer({
        gl,
        width: initialViewport.width,
        height: initialViewport.height,
        dpr: initialViewport.dpr,
        ...(isPlainObject(options.rendererOptions) ? options.rendererOptions : {}),
      });
    } catch (err) {
      if (err instanceof AirAssemblyError) throw err;
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RENDERER_FAILED,
        `createAir1RuntimeAssembly: WebGL2 renderer construction failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    let publishDiagnostics;
    if (typeof options.publishDiagnostics === 'function') {
      publishDiagnostics = options.publishDiagnostics;
    } else if (typeof effectivePlatform.publishDiagnostics === 'function') {
      publishDiagnostics = (snapshot) => effectivePlatform.publishDiagnostics(snapshot);
    }

    // Host resource gate: while font registration or image decoding is pending, runtime frame
    // requests are held so no frame rasterizes unloaded families or draws unresolved images.
    // Once every pending resource settles the held requests are released onto the host loop.
    const baseRequestFrame = typeof options.requestFrame === 'function'
      ? options.requestFrame
      : (cb) => effectivePlatform.requestFrame(cb);
    const baseCancelFrame = typeof options.cancelFrame === 'function'
      ? options.cancelFrame
      : (handle) => effectivePlatform.cancelFrame(handle);
    let fontGatePending = fontState === 'pending';
    let imageGatePending = imagesState === 'pending';
    const gatingEnabled = fontGatePending || imageGatePending;
    let frameGateHeld = gatingEnabled;
    let gateSeq = 1;
    const heldFrames = new Map();
    const releasedFrames = new Map();

    function gateRequestFrame(cb) {
      if (frameGateHeld) {
        const id = `air-font-hold-${gateSeq}`;
        gateSeq += 1;
        heldFrames.set(id, cb);
        return id;
      }
      return baseRequestFrame(cb);
    }

    function gateCancelFrame(id) {
      if (heldFrames.delete(id)) return;
      if (releasedFrames.has(id)) {
        const real = releasedFrames.get(id);
        releasedFrames.delete(id);
        try {
          baseCancelFrame(real);
        } catch (_cancelError) {
          // Best-effort cancel; the host may already have fired the callback.
        }
        return;
      }
      return baseCancelFrame(id);
    }

    function releaseFrameGate() {
      if (!frameGateHeld) return;
      frameGateHeld = false;
      const pendingFrames = Array.from(heldFrames.entries());
      heldFrames.clear();
      for (const [id, cb] of pendingFrames) {
        let fired = false;
        try {
          const real = baseRequestFrame((ts) => {
            fired = true;
            releasedFrames.delete(id);
            cb(ts);
          });
          if (!fired) releasedFrames.set(id, real);
        } catch (_requestError) {
          // Host frame request failed; imperative handle.renderFrame still works.
        }
      }
    }

    function maybeReleaseFrameGate() {
      if (fontGatePending || imageGatePending) return;
      releaseFrameGate();
    }

    // The runtime receives the resolver directly: full CSS family lists are preserved by
    // air-runtime's own list parsing, getBoxExtras feeds the box-extras bridge with per-frame
    // caching, and the live intern side tables are exposed through getSideTables.
    const deps = {
      styleResolver,
      layoutEngine,
      fontEngine,
      renderer,
      textureManager: texturePipeline,
      platform: effectivePlatform,
      viewport: initialViewport,
      bootPrewarmMs: options.bootPrewarmMs,
      packOptions: options.packOptions,
      metricsProvider: fontEngine.metricsProvider,
    };
    if (typeof styleResolver.getBoxExtras === 'function') {
      // M724: box extras can carry a backgroundLayers list that the render
      // plan consumes ahead of the getBackgroundLayers provider, so run the
      // same conic paint guard over extras records as over layer providers.
      deps.boxExtrasOf = (node) => adaptBoxExtrasForPaint(styleResolver.getBoxExtras(node));
    }
    if (
      typeof styleResolver.resolvePseudo === 'function'
      && typeof styleResolver.getPseudoContent === 'function'
      && typeof styleResolver.getBoxExtras === 'function'
    ) {
      deps.pseudoBoxExtrasOf = (node, pseudo) => adaptBoxExtrasForPaint(
        styleResolver.getBoxExtras(node, pseudo),
      );
    }
    if (typeof styleResolver.getBackgroundLayers === 'function') {
      // M709 (M685 G6 follow-up): the resolver exposes conic gradient layers as metadata, but
      // the frozen gradient record/shader only paint linear/radial kinds and would coerce conic
      // to linear. Adapt the layer lists at the runtime boundary so conic layers stay
      // metadata-only in the render plan while linear/radial/url layers pass through unchanged.
      deps.backgroundLayersOf = (node) => adaptBackgroundLayersForPaint(styleResolver.getBackgroundLayers(node));
      deps.pseudoBackgroundLayersOf = (node, pseudo) => adaptBackgroundLayersForPaint(
        styleResolver.getBackgroundLayers(node, pseudo),
      );
    }
    deps.getSideTables = () => resolverSideTablesView(styleResolver);
    if (publishDiagnostics) deps.publishDiagnostics = publishDiagnostics;
    if (runtimeComposite) deps.composite = runtimeComposite;
    if (effectiveResourceMap !== undefined) deps.resourceMap = effectiveResourceMap;
    if (typeof options.now === 'function') deps.now = options.now;
    if (gatingEnabled) {
      deps.requestFrame = gateRequestFrame;
      deps.cancelFrame = gateCancelFrame;
    } else {
      if (typeof options.requestFrame === 'function') deps.requestFrame = options.requestFrame;
      if (typeof options.cancelFrame === 'function') deps.cancelFrame = options.cancelFrame;
    }
    if (isPlainObject(options.scheduler)) deps.scheduler = options.scheduler;
    // Animation sampling (M656): forward a host-pinned clock origin and/or an
    // explicit keyframes provider to the runtime. The resolver registry fed
    // from CSS text stays the fallback (air-runtime resolves explicit deps
    // first, then `styleResolver.getKeyframes`), so absence changes nothing.
    if (options.animationStartMs !== undefined) deps.animationStartMs = options.animationStartMs;
    if (options.keyframesOf !== undefined) deps.keyframesOf = options.keyframesOf;
    if (options.getKeyframes !== undefined) deps.getKeyframes = options.getKeyframes;
    runtimeDeps = deps;

    try {
      runtime = createAirRuntime(deps);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
        `createAir1RuntimeAssembly: air runtime construction failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    if (typeof doc.setPlatform === 'function') doc.setPlatform(effectivePlatform);
    try {
      initResult = runtime.init({ root, doc });
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
        `createAir1RuntimeAssembly: air runtime init failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    const viewportNow = () => {
      try {
        return resolveViewportOption(platform, options.viewport);
      } catch (_viewportError) {
        return { ...initialViewport };
      }
    };

    let lastKnownViewport = { ...initialViewport };
    function applyViewportChange(pushed) {
      if (disposed) return false;
      let next;
      try {
        next = viewportNow();
      } catch (_viewportError) {
        return false;
      }
      if (!viewportPinned && pushed && typeof pushed === 'object') {
        const candidate = normalizeViewportLoose(pushed, next);
        if (!sameViewport(candidate, next) && sameViewport(next, lastKnownViewport)) next = candidate;
      }
      if (sameViewport(next, lastKnownViewport)) return false;
      lastKnownViewport = { ...next };
      resolvedViewport = { ...next };
      try {
        styleResolver.invalidateAll();
      } catch (_invalidateError) {
        // Best-effort style invalidation; layout dirty below still re-runs layout.
      }
      try {
        runtime.handleDirty([{ node: root, mask: null }]);
      } catch (_dirtyError) {
        // Best-effort dirty marking; the viewport comparison repeats on frame entry.
      }
      return true;
    }

    let unsubscribeResize = null;
    if (typeof effectivePlatform.onResize === 'function') {
      try {
        const off = effectivePlatform.onResize((pushedViewport) => {
          if (disposed) return;
          applyViewportChange(pushedViewport);
        });
        if (typeof off === 'function') unsubscribeResize = off;
      } catch (_resizeSubscribeError) {
        unsubscribeResize = null;
      }
    }

    const attachFaceSummary = (result, faces, families) => {
      if (!multiFaceFontMode) return result;
      return { ...result, faces, families };
    };

    const fontPromise = fontTargets.length > 0
      ? (async () => {
        const loadedTargets = [];
        let currentFamily = fontEngine.family;
        try {
          for (let i = 0; i < fontTargets.length; i += 1) {
            const target = fontTargets[i];
            currentFamily = target.family;
            const loaded = await effectivePlatform.loadFont(target.family, target.bytes);
            if (disposed) {
              return attachFaceSummary({
                ok: false,
                loaded: false,
                family: fontEngine.family,
                error: null,
                disposed: true,
              }, [], []);
            }
            loadedTargets.push({
              family: target.family,
              weight: target.weight,
              style: target.style,
              loadedFamily: loaded && typeof loaded === 'object' && loaded.family !== undefined
                ? loaded.family
                : target.family,
            });
          }
          if (disposed) {
            return attachFaceSummary({
              ok: false,
              loaded: false,
              family: fontEngine.family,
              error: null,
              disposed: true,
            }, [], []);
          }
          fontState = 'loaded';
          fontGatePending = false;
          maybeReleaseFrameGate();
          try {
            styleResolver.invalidateAll();
          } catch (_invalidateError) {
            // Best-effort style invalidation.
          }
          try {
            runtime.handleDirty([{ node: root, mask: null }]);
          } catch (_dirtyError) {
            // Runtime is already dirty from init (no frame rendered while pending).
          }
          const families = [];
          for (const entry of loadedTargets) {
            if (!families.includes(entry.family)) families.push(entry.family);
          }
          return attachFaceSummary({
            ok: true,
            loaded: true,
            family: fontEngine.family,
            face: loadedTargets.length > 0 ? loadedTargets[0].loadedFamily : fontEngine.family,
            error: null,
          }, loadedTargets, families);
        } catch (err) {
          if (disposed) {
            return attachFaceSummary({
              ok: false,
              loaded: false,
              family: fontEngine.family,
              error: null,
              disposed: true,
            }, [], []);
          }
          fontState = 'failed';
          fontError = airAssemblyError(
            AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED,
            `createAir1RuntimeAssembly: platform.loadFont("${currentFamily}") failed: ${errorMessage(err)}`,
            { cause: err },
          );
          fontGatePending = false;
          maybeReleaseFrameGate();
          return attachFaceSummary({
            ok: false,
            loaded: false,
            family: fontEngine.family,
            error: fontError,
          }, [], []);
        }
      })()
      : Promise.resolve({
        ok: true,
        loaded: false,
        family: fontEngine.family,
        error: null,
      });

    const imagePromise = imageResources.active
      ? imageResources.load().then((result) => {
        const requested = imageResources.count;
        if (result && result.disposed) {
          return { ok: false, requested, loaded: false, entries: [], disposed: true, error: null };
        }
        if (result && result.ok) {
          if (disposed) {
            return { ok: false, requested, loaded: false, entries: [], disposed: true, error: null };
          }
          imagesState = 'ready';
          imageGatePending = false;
          maybeReleaseFrameGate();
          try {
            runtime.handleDirty([{ node: root, mask: null }]);
          } catch (_dirtyError) {
            // Runtime is already dirty from init.
          }
          return {
            ok: true,
            requested,
            loaded: true,
            entries: Array.isArray(result.entries) ? result.entries.map((entry) => ({ ...entry })) : [],
            error: null,
          };
        }
        if (disposed) {
          return { ok: false, requested, loaded: false, entries: [], disposed: true, error: null };
        }
        imagesState = 'failed';
        imageError = airAssemblyError(
          AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED,
          `createAir1RuntimeAssembly: ${result && result.message ? result.message : 'image resource load failed'}`,
          result && result.cause ? { cause: result.cause } : undefined,
        );
        imageGatePending = false;
        maybeReleaseFrameGate();
        return {
          ok: false,
          requested,
          loaded: false,
          entries: [],
          error: imageError,
        };
      })
      : null;

    const readyPromise = imagePromise
      ? Promise.all([fontPromise, imagePromise]).then(([fontResult, imageResult]) => {
        const combined = {
          ...fontResult,
          ok: Boolean(fontResult.ok) && Boolean(imageResult.ok),
          images: imageResult,
        };
        if (!fontResult.error && imageResult.error) combined.error = imageResult.error;
        if (fontResult.disposed || imageResult.disposed) combined.disposed = true;
        return combined;
      })
      : fontPromise;

    function renderFrame(timestamp) {
      if (disposed) return { rendered: false, reason: 'disposed' };
      if (typeof doc.flushDirtyBatch === 'function' && doc.dirtyPendingCount > 0) {
        doc.flushDirtyBatch();
      }
      applyViewportChange(null);
      if (fontState === 'pending') {
        return { rendered: false, reason: 'font-pending', pending: true };
      }
      if (imagesState === 'pending') {
        return { rendered: false, reason: 'images-pending', pending: true };
      }
      return runtime.renderFrame(timestamp);
    }

    function flushDirty() {
      if (disposed) return [];
      return typeof doc.flushDirtyBatch === 'function' ? doc.flushDirtyBatch() : [];
    }

    function diagnostics() {
      return runtime.getDiagnostics();
    }

    function getStats() {
      const runtimeStats = typeof runtime.getStats === 'function' ? runtime.getStats() : {};
      let rendererStats = null;
      try {
        rendererStats = typeof renderer.getStats === 'function' ? { ...renderer.getStats() } : null;
      } catch (_rendererStatsError) {
        rendererStats = null;
      }
      const fontStats = fontEngine.getStats();
      return {
        ...runtimeStats,
        assembler: AIR1_ASSEMBLY_VERSION,
        disposed,
        viewport: viewportNow(),
        css: cssStats ? { ...cssStats } : null,
        font: {
          ...fontStats,
          state: fontState,
          loadError: fontError ? { code: fontError.code, message: fontError.message } : null,
        },
        images: {
          state: imagesState,
          ...(imageResources ? imageResources.getStats() : { requested: 0, loaded: 0, pages: [] }),
          error: imageError ? { code: imageError.code, message: imageError.message } : null,
        },
        textures: texturePipeline.getStats(),
        renderer: rendererStats,
      };
    }

    function dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      if (layoutEngine && wrappedLayoutTree && layoutEngine.layoutTree === wrappedLayoutTree) {
        try {
          layoutEngine.layoutTree = originalLayoutTree;
        } catch (_layoutRestoreError) {
          // Best-effort restore; the engine may be frozen by an external consumer.
        }
      }
      if (layoutEngine && wrappedLayoutPseudos && layoutEngine.layoutPseudos === wrappedLayoutPseudos) {
        try {
          layoutEngine.layoutPseudos = originalLayoutPseudos;
        } catch (_layoutPseudosRestoreError) {
          // Best-effort restore; the engine may be frozen by an external consumer.
        }
      }
      if (typeof unsubscribeResize === 'function') {
        try {
          unsubscribeResize();
        } catch (_unsubscribeError) {
          // Best-effort teardown.
        }
        unsubscribeResize = null;
      }
      try {
        if (runtime && typeof runtime.stop === 'function') runtime.stop();
      } catch (_stopError) {
        // Best-effort teardown.
      }
      clearPseudoElementsState();
      try {
        if (compositePipeline && typeof compositePipeline.dispose === 'function') compositePipeline.dispose();
      } catch (_compositeError) {
        // Best-effort teardown of the assembly-owned default composite pipeline.
      }
      heldFrames.clear();
      for (const real of Array.from(releasedFrames.values())) {
        try {
          baseCancelFrame(real);
        } catch (_cancelError) {
          // Best-effort teardown.
        }
      }
      releasedFrames.clear();
      try {
        if (doc && typeof doc.setPlatform === 'function') doc.setPlatform(null);
      } catch (_platformError) {
        // Best-effort teardown.
      }
      try {
        if (imageResources && typeof imageResources.dispose === 'function') imageResources.dispose();
      } catch (_imageResourcesError) {
        // Best-effort teardown.
      }
      try {
        if (renderer && typeof renderer.dispose === 'function') renderer.dispose();
      } catch (_rendererError) {
        // Best-effort teardown.
      }
      try {
        if (texturePipeline && typeof texturePipeline.dispose === 'function') texturePipeline.dispose();
      } catch (_textureError) {
        // Best-effort teardown.
      }
      try {
        if (fontEngine && typeof fontEngine.dispose === 'function') fontEngine.dispose();
      } catch (_fontError) {
        // Best-effort teardown.
      }
      return { disposed: true, alreadyDisposed: false };
    }

    const handle = {
      version: AIR1_ASSEMBLY_VERSION,
      doc,
      root,
      runtime,
      styleResolver,
      layoutEngine,
      fontEngine,
      shaper: fontEngine.shaper,
      atlas: fontEngine.atlas,
      renderer,
      textureManager: texturePipeline,
      composite: runtimeComposite,
      platform: effectivePlatform,
      env: options.env !== undefined ? options.env : null,
      baseUrl,
      resourceMap: effectiveResourceMap,
      viewport: { ...initialViewport },
      init: initResult,
      ready: readyPromise,
      fontReady: readyPromise,
      loadFonts: () => readyPromise,
      get fontState() {
        return fontState;
      },
      get fontError() {
        return fontError;
      },
      get imageState() {
        return imagesState;
      },
      get imageError() {
        return imageError;
      },
      renderFrame,
      flushDirty,
      diagnostics,
      getStats,
      getViewport: viewportNow,
      dispose,
    };
    return handle;
  } catch (err) {
    if (layoutEngine && wrappedLayoutTree && layoutEngine.layoutTree === wrappedLayoutTree) {
      try {
        layoutEngine.layoutTree = originalLayoutTree;
      } catch (_layoutRestoreError) {
        // Best-effort rollback.
      }
    }
    if (layoutEngine && wrappedLayoutPseudos && layoutEngine.layoutPseudos === wrappedLayoutPseudos) {
      try {
        layoutEngine.layoutPseudos = originalLayoutPseudos;
      } catch (_layoutPseudosRestoreError) {
        // Best-effort rollback.
      }
    }
    try {
      if (runtime && typeof runtime.stop === 'function') runtime.stop();
    } catch (_stopError) {
      // Best-effort rollback.
    }
    clearPseudoElementsState();
    try {
      if (compositePipeline && typeof compositePipeline.dispose === 'function') compositePipeline.dispose();
    } catch (_compositeError) {
      // Best-effort rollback of the assembly-owned default composite pipeline.
    }
    try {
      if (imageResources && typeof imageResources.dispose === 'function') imageResources.dispose();
    } catch (_imageResourcesError) {
      // Best-effort rollback.
    }
    try {
      if (renderer && typeof renderer.dispose === 'function') renderer.dispose();
    } catch (_rendererError) {
      // Best-effort rollback.
    }
    try {
      if (texturePipeline && typeof texturePipeline.dispose === 'function') texturePipeline.dispose();
    } catch (_textureError) {
      // Best-effort rollback.
    }
    try {
      if (fontEngine && typeof fontEngine.dispose === 'function') fontEngine.dispose();
    } catch (_fontError) {
      // Best-effort rollback.
    }
    if (err instanceof AirAssemblyError) throw err;
    if (err && err.name === 'AirAssemblyError' && typeof err.code === 'string') throw err;
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
      `createAir1RuntimeAssembly: unexpected failure: ${errorMessage(err)}`,
      { cause: err },
    );
  }
}

export default createAir1RuntimeAssembly;
