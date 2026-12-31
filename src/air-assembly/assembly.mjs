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
 *   - FontAsset mode (`options.fontAsset` / `options.fontAssets` / `options.fontAssetFamily`,
 *     forwarded verbatim to `createAssemblyFontEngine`): the baked FAF1 FontAsset is the sole
 *     metric authority (Rust FontAsset; the JS legacy/synthetic-shaper/`0.5em` fallbacks are
 *     deleted, M273). No shaper wasm is required while no raw face bytes are opened; uncovered
 *     code points always throw `FontAssetMissingAdvanceError` (there is no relaxed mode), and
 *     an engine with neither a FontAsset nor explicit shaper face metrics fails closed
 *     (`FONT_ASSET_REQUIRED`) on every metric query. The removed `options.metricsProvider` and
 *     `options.strictFontAsset` fail closed with `AirAssemblyError(INVALID_OPTIONS)` (`reason`
 *     `METRICS_PROVIDER_UNSUPPORTED` / `STRICT_FONT_ASSET_UNSUPPORTED`). Invalid assets fail
 *     closed with `AirAssemblyError(INVALID_OPTIONS)`; `handle.fontEngine.fontAssetBacked` and
 *     `handle.getStats().font` expose the mode (`metricsSource: 'font-asset' | 'shaper' |
 *     'missing-font-asset'`, `fontAssetCount`, `fontAssetFamilies`).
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
 *   - the assembly supplies `deps.getRenderPlanProviderVersion` (M1417): a monotonic resolver epoch
 *     folding `styleResolver.generation`, the pseudo-state epoch, the recomputed-entry count, resolver
 *     cache sizes, the pseudo-descriptor publish epoch and pending doc-dirty count, so air-runtime's
 *     clean render-only plan cache reuses assembly-built plans while all provider/side-table outputs
 *     are unchanged and rebuilds on any style/rule/pseudo/DOM mutation.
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
 *   - M132: layout wasm injection accepts the air-layout M113 unified-core surface at the
 *     top level or inside `layoutOptions`: a binding `{ exports, memory }` (an exports table,
 *     a wasm instance, or wrapper) under `unifiedCore` / `layoutCore` / `core`, plus
 *     `layoutExports` / `layoutInstance` / ... and shared-memory aliases
 *     (`layoutMemory` / `memory` / `sharedMemory` / `wasmMemory` / `coreMemory`). Aliases
 *     that normalize to the same exports table and memory are one binding (wx-air-boot
 *     forwards `layoutExports` alongside its instance); conflicting bindings, memories,
 *     capability masks or same-key `layoutWasmBytes`/module/source values across `options`
 *     and `layoutOptions` throw `AirAssemblyError` (`LAYOUT_CORE_BINDING_CONFLICT` /
 *     `LAYOUT_CORE_BINDING_INVALID`). Injected bindings and explicit wasm sources skip the
 *     standalone auto-loader. The layout engine runs on the unified core only: the
 *     standalone `audit_layout_kernel.wasm` fetch path is removed and both the legacy
 *     `legacyWasm` opt-in and `layoutWasmUrl` are rejected fail-closed
 *     (`AirAssemblyError(INVALID_OPTIONS)`); no standalone layout dist is ever fetched.
 *     With no layout source at all, `ready` resolves
 *     `{ ok: false, layoutWasm: { ok: false, error } }` with
 *     `AirAssemblyError(LAYOUT_WASM_FAILED)`.
 *   - M132 unified-core end-to-end: a binding whose capability mask advertises the FONT
 *     namespace (`1 << 4`) supplies the font shaper (`createFontShaper({ exports })` over
 *     the same shared exports/memory) when `shaper` / `shaperWasmBytes` are absent — explicit
 *     shaper inputs still win and FontAsset mode stays unchanged. A binding advertising the
 *     RENDER namespace (`1 << 3`) is forwarded to runtime deps (`deps.unifiedCore`) in kernel
 *     mode (the runtime resolves the core adapter from it directly); pre-resolved
 *     `options.renderPlanCore` / `options.renderPlanKernel` pass through directly and take
 *     precedence over the raw binding forwarding (`null` counts as absent).
 *   - M450/M540 GEOM-1 clip kernel: when the unified-core binding exposes the render abi-v8 clip
 *     exports (`air_render_set_clip_refbox` / `air_render_clip_refbox_stride_u32` +
 *     `air_render_abi_version() === 3`, e.g. dist-v5 `CAP_RENDER_GEOM_CLIP`), the assembly
 *     installs the clip-path kernel adapter via `configureClipPathKernel`; a core whose
 *     abi-v8 surface is genuinely absent returns `null` (no kernel installed). A thrown
 *     configuration failure fails closed with a typed `AirAssemblyError` instead of
 *     falling back to the JS clip oracle. `handle.clipPathKernel` exposes the installed
 *     adapter, and `dispose()`/rollback restores the previous module adapter (LIFO guard).
 *
 * Render-plan mode (M266/M387, M259 runtime deps forwarding):
 *   - `options.renderPlanMode: 'kernel'` (default since M387) selects the M259 production staging
 *     adapter (`src/air-runtime/render-plan-core.mjs`) in the runtime; the core
 *     adapter is resolved from `options.renderPlanCore` / `options.renderPlanKernel`
 *     (core adapter or raw binding) or, when neither is supplied, from a
 *     RENDER-capable unified-core binding forwarded as `deps.unifiedCore` (runtime
 *     constructs the adapter itself in kernel mode). Missing/unsupported cores fail
 *     closed at frame time (`KERNEL_UNAVAILABLE` / typed adapter error); there is no
 *     silent JS fallback. The normalized mode is always forwarded to runtime deps,
 *     including when the option was omitted.
 *   - `options.renderPlanMode` accepts `'kernel'` or undefined/null only; `'js'`
 *     is retired and fails closed at construction with
 *     `AirAssemblyError(INVALID_OPTIONS)`.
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
 * Inline SVG (M821):
 *   - by default the assembly owns the same svg wiring boot uses: an
 *     `air-svg` registry scans the assembly doc, pending entries decode
 *     through `platform.decodeImage` (or `options.svg.decodeImage` /
 *     `options.decodeImage`), upload through the texture pipeline under
 *     `SVG_PAGE_BASE` pages, and the merged `deps.resourceMap` carries the
 *     ready entries plus a non-enumerable `svgResourceOf(node)` bridge so
 *     `buildRenderPlan` emits one `TEXTURE_QUAD` per inline `<svg>`.
 *     Frames are held while decodes are pending (`'svg-pending'`); failures
 *     fail closed with `AirAssemblyError(SVG_DECODE_FAILED)` and are exposed
 *     through `handle.svgResources` / `handle.getStats().svg`.
 *     `options.svg: false` (or an explicit caller bridge without
 *     `options.svgResources: true`) keeps the legacy bridge-less plans.
 *     `options.svg` may be `{ maxEntries, dpr, decodeTimeoutMs, timers, decodeImage }`;
 *     the wiring activates only when the doc carries a sized inline `<svg>`
 *     (width/height attributes or a viewBox) unless `svgResources: true`.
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
 * Precompiled CSS rules (M1469, Phase F W3.2 final form):
 *   - `options.precompiledRules` is REQUIRED and accepts APR1 bytes
 *     (`Uint8Array`/`ArrayBuffer`) or a decoded `{ version: 1, rules }` table
 *     (materialized selector ASTs, no selector string). The assembly decodes
 *     bytes with its own pure-JS APR1 reader and feeds `StyleResolver.setRules`
 *     through the AST branch (`cssStats.precompiled === true`, `sourceCount: 0`,
 *     `ruleCount` = table rule count). Runtime CSS text compilation is removed:
 *     a missing `precompiledRules` fails closed with
 *     `AirAssemblyError(CSS_TEXT_INVALID)`, and non-empty `options.cssTexts` is
 *     rejected fail-closed with `AirAssemblyError(INVALID_OPTIONS)`.
 *     `BASE_HIDE_RULES` stays prepended, the clip-path / backdrop-filter
 *     recovery side tables read the decoded rules, and `setKeyframes` is still
 *     invoked with the (empty) static keyframe list, preserving the text-compiled
 *     path's assembly steps. Malformed or truncated bytes/tables fail closed
 *     with `AirAssemblyError(CSS_TEXT_INVALID)`. Live DOM mutations (class /
 *     attribute / inline style / pseudo-state changes) continue resolving
 *     incrementally on the same resolver; static `@keyframes` come from the
 *     host's sidecar (`options.keyframesOf` / `options.getKeyframes`).
 *
 * Style kernel mode (M260; default 'kernel' since M453, ADR-030/ADR-032 S3b;
 * M508 retired the explicit 'js' oracle — kernel is the only accepted mode):
 *   - `options.styleKernelMode` accepts `'kernel'` or undefined/null (default
 *     `'kernel'`). `'js'` (or any other non-null value) is retired and fails
 *     closed with `AirAssemblyError(INVALID_OPTIONS)`: the unified style kernel
 *     is the only production style resolver. The mode constructs the M250
 *     style-kernel resolver facade (`src/air-style/kernel-resolver.mjs`) from
 *     APR1 v1 `precompiledRules` bytes (the facade merges `BASE_HIDE_RULES`
 *     into the rule table itself) plus a unified core advertising the STYLE
 *     namespace (the same validated binding layout uses: `unifiedCore` /
 *     `layoutCore` / `core` or exports+memory) or an explicit
 *     `options.styleKernel` binding (`core`/`exports`/`memory`/`wasmBytes`/
 *     `wasmModule`/`bridge`/`adapter`, `includeBaseHideRules`, `allowNodeErrors`).
 *   - `handle.styleResolver` becomes a frozen resolver-shaped view over the
 *     facade (`createStyleKernelResolverView`): `resolveTree`, `resolveDirty`,
 *     `resolveNode`, `resolvePseudo`, `expandDirty`, `getStyleRecordV2`,
 *     `getStyleRecordV2Error`, `getStyleRecordV2SideTables`, the
 *     computedBox-facing getters (`getRootFontSize`, `getTextOverflow`,
 *     `getVerticalAlign`, `getFlexBasis`, `getTableStyle`), `getPseudoRules`,
 *     `getPseudoContent`, `invalidate*`, `stats`/`generation`/`_pseudoEpoch`,
 *     `report`, `dispose`. `resolveTree` returns `{ styles: null, stylesV2,
 *     sideTables: null, sideTablesV2, recomputedNodes, recomputedCount,
 *     cacheHitCount, nodeErrors, nodeCount, kernelRecomputedCount }` — the
 *     128-word rev1 v2 rows and decoded UST1 side tables are authoritative and
 *     no v1 80-word records exist in kernel mode.
 *   - Content/counter lookups resolve kernel SCT1 content rows through the facade
 *     (`air_style_content_*` content-info slice, linked in dist-v5); M540 removed
 *     the assembly's lazy JS `contentDelegate` resolver, so no JS resolver is
 *     constructed for content. A kernel binding without content-info exports
 *     fails closed with the facade's typed CONTENT_UNSUPPORTED error.
 *     M309 exposed the facade getters over the kernel's existing outputs
 *     (`getMarginAuto`, `getGridStyle`, `getBackgroundLayers`, `getStyleShadows`,
 *     `getAnimationStyle`, `getTextStyle`, `getComputedBox`, `getFlexStyle`,
 *     `getAlignSelf`, `getAlignContent`, `getFlexOrder`, `getAspectRatio`);
 *     remaining facade gaps (`getBoxExtras`, `getTableSpan`, `getCalcLengths`,
 *     `getMathLengthDecomps`, `getSideTables`, `setRules`, JS-private
 *     `_lookup*`/`_tables`/`_cache` introspection) are omitted from the view:
 *     assembly/runtime providers gated on those members are not installed.
 *     Filter chains still surface through `deps.boxExtrasOf` derived from
 *     `getComputedBox` and parsed by the bound value-core kernel (M562).
 *   - W3.5 S3 render unlock (M347): kernel mode renders. `styleOf` serves the
 *     128-word v2 rows (`styles` stays null; runtime v2-native access, M340
 *     S2), the render plan normalizes v2-only rows with the UST1 side tables
 *     (M308 S1), pseudo descriptors carry the v2 row + `styleRecordV2`
 *     (`pseudo-elements.mjs`), and the layout hooks consume the M309 facade
 *     getters over v2 rows (`getStyleRecordV2` / `getStyleRecordV2SideTables` /
 *     `getGridStyle` / `getMarginAuto` / `getTextStyle` / ...). `hookResolver`
 *     still omits `resolveNode`: every hook is v2-native through the facade
 *     getters, while the remaining v1-slot readers (`svg-resources` style
 *     resolution, layout-options `resolveNode` fallbacks, `_lookupSideEntry`
 *     side-entry readers) stay on their fail-soft "unavailable" paths instead
 *     of reading v2 rows as v1 slots. `handle.renderFrame` /
 *     `handle.runtime.renderFrame` render in kernel mode; extras-only fields
 *     the kernel cannot represent fail closed with a typed kernel row error
 *     (M309 S4a) rather than silently dropping.
 *   - Kernel mode fails closed on: missing kernel binding (no JS fallback),
 *     unified core without the STYLE capability bit, decoded (non-APR1-bytes)
 *     `precompiledRules`, malformed rules, kernel binding validation failures
 *     (wrapped as `AirAssemblyError(INVALID_OPTIONS)` with the underlying
 *     `StyleKernelResolverError` as `cause` / `details.kernelCode`) and typed
 *     kernel row errors during `resolveTree` (default; opt in to
 *     `styleKernel: { allowNodeErrors: true }` for diagnostics).
 *     `handle.styleKernelMode` and `handle.styleKernelFacade` expose the
 *     active mode (always `'kernel'`, M508) and facade; `dispose()` releases
 *     the kernel session.
 *
 * Viewport / frame loop:
 *   - `platform.onResize` is subscribed (unsubscribed on `dispose()`) and the live viewport is also
 *     compared on frame entry; a change invalidates styles and marks the runtime dirty so layout and
 *     renderer size track the new viewport;
 *   - `handle.renderFrame(timestamp?)` first flushes pending document dirty batches (so imperative
 *     rendering after DOM/style/text mutations renders the new state) and then delegates to the
 *     runtime frame.
 *   - CSS `@keyframes` are registered by the host from the baked sidecar via
 *     `options.keyframesOf` / `options.getKeyframes` (explicit provider beats
 *     the resolver registry, M656); without a clock or provider frames stay on
 *     the static style.
 *     `options.animationStyleOf` / `options.getAnimationStyle` forward structured animation
 *     records and `options.animationAutoPlay: false` disables runtime autoplay tracking.
 *   - CSS transitions (M896): air-runtime only samples transitions when the caller owns a
 *     `createTransitionRegistry()` registry (`deps.transitionRegistry`), so by default the
 *     assembly creates its own registry and passes it to the runtime — declared `transition`
 *     specs animate instead of snapping (M879/M886 gameplay-audit findings). An explicit
 *     `options.transitionRegistry` (registry-shaped, with `advance()`) wins and stays
 *     caller-owned (never cleared on dispose); `options.transitionRegistry: false` or
 *     `options.transitions: false` disables transition sampling entirely.
 *     `options.transitionStartMs` pins the transition clock origin (default: the animation
 *     origin) and `options.transitionStyleOf` / `options.getTransitionStyle` forward
 *     structured transition records. The effective registry and provider surface are exposed
 *     for boot consumers as `handle.transitionRegistry` and `handle.animation`
 *     (`{ transitionRegistry, transitionOwned, keyframesOf, getKeyframes, animationStyleOf,
 *     getAnimationStyle, transitionStyleOf, getTransitionStyle, animationStartMs,
 *     transitionStartMs, animationAutoPlay }`); `getStats()` carries plain-data
 *     `animation` / `transitions` summaries. An assembly-owned registry is cleared on
 *     `dispose()`/rollback.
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
 *   { doc, root, runtime, styleResolver, styleKernelMode, styleKernelFacade,
 *     renderPlanMode, layoutEngine,
 *     fontEngine, shaper, atlas, renderer, textureManager, composite, transitionRegistry,
 *     animation, platform, env, baseUrl, resourceMap, viewport, init, ready, fontReady,
 *     loadFonts, fontState, fontError, imageState, imageError, renderFrame(timestamp?),
 *     flushDirty(), diagnostics(), getStats(), getViewport(), dispose() }
 *
 * Fail-closed: invalid options/platform, missing or invalid shaper wasm, missing WebGL2 context,
 * composite pipeline, renderer/texture construction failures, or invalid layout resources throw an
 * AirAssemblyError with a stable `code`.
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { buildDocumentFromHtml } from '../air-vnode/html-builder.mjs';
import { matchesMedia } from '../air-style/resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_BINDING_KEYS,
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../air-style/kernel-resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR } from '../air-style/kernel-common.mjs';
import { getStyleRecordV2Interner } from '../air-style/style-record-v2-emit.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_REQUIRED_EXPORTS,
  ValueCoreAdapterError,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../air-style/value-core-adapter.mjs';
import {
  INLINE_CORE_REQUIRED_EXPORTS,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../air-vnode/inline-core-adapter.mjs';
import { QUERY_CORE_REQUIRED_EXPORTS } from '../air-vnode/query-core-adapter.mjs';
import { createLayoutEngine } from '../air-layout/engine.mjs';
import { hasDefaultLayoutWasmSource } from '../air-layout/rust-layout.mjs';
import { createWebGL2Renderer } from '../air-render/renderer.mjs';
import { createAirRuntime } from '../air-runtime/runtime.mjs';
import { createCompositePipeline } from '../air-composite/composite-pipeline.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError, airAssemblyError, errorMessage } from './errors.mjs';
import { createPlatformView, normalizeViewportLoose, resolveViewportOption } from './platform-view.mjs';
import { createAssemblyFontEngine } from './font-engine.mjs';
import { createAssemblyTexturePipeline } from './texture-pipeline.mjs';
import {
  LAYOUT_CORE_CAP_FONT,
  LAYOUT_CORE_CAP_RENDER,
  bindLayoutExportsMemory,
  buildLayoutCallContext,
  createResolverLayoutHooks,
  resolveAssemblyLayoutCoreOptions,
} from './layout-options.mjs';
import { adaptBackgroundLayersForPaint, adaptBoxExtrasForPaint } from './background-layers-adapter.mjs';
import {
  applyBackgroundGeometryToPlan,
  applyKernelBackgroundGeometryToPlan,
  backgroundGeometryForNode,
  conicProceduralParams,
} from './background-geometry.mjs';
import { createTransitionRegistry } from '../air-runtime/render-plan-anim-records.mjs';
import { packRenderPlan } from '../air-runtime/render-plan-pack.mjs';
import { createImageResourceLoader, normalizeImageDescriptors } from './image-resources.mjs';
import {
  createAssemblySvgResources,
  hasExplicitSvgBridge,
  normalizeSvgOptions,
} from './svg-resources.mjs';
import { createPseudoElementsFromLayout } from './pseudo-elements.mjs';
import { parseBasicClipPath, configureClipPathKernel, clearClipPathKernel, getClipPathKernel } from './clip-path.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
export const AIR1_ASSEMBLY_VERSION = 'air-assembly/1';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// M260/M453/M508: style kernel mode. Kernel is the only production style
// resolver (ADR-030/ADR-032): default 'kernel' routes style resolution through
// the M250 style kernel resolver facade (`src/air-style/kernel-resolver.mjs`)
// backed by a unified core advertising the STYLE namespace, or an explicit
// `options.styleKernel` binding. The legacy explicit `'js'` oracle path is
// retired and fails closed with AirAssemblyError(INVALID_OPTIONS). No JS
// cascade fallback is provided: a missing binding, missing STYLE capability,
// malformed rules or a facade construction failure fail closed with
// AirAssemblyError.
export const STYLE_KERNEL_MODE_KERNEL = 'kernel';
const STYLE_CORE_CAP_STYLE = 1 << 2;

function normalizeStyleKernelModeOption(value) {
  if (value === undefined || value === null) return STYLE_KERNEL_MODE_KERNEL;
  if (value === STYLE_KERNEL_MODE_KERNEL) return STYLE_KERNEL_MODE_KERNEL;
  throw airAssemblyError(
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    `createAir1RuntimeAssembly: options.styleKernelMode must be 'kernel' (or omitted); styleKernelMode 'js' is retired and the unified style kernel is the only production style resolver, got ${describeRenderPlanOptionValue(value)}`,
  );
}

// M266/M387/M482: render-plan mode forwarding (M259 runtime deps). Kernel is
// the only render-plan mode: undefined/null resolve to 'kernel', and 'js' (the
// retired pure-JS buildRenderPlan planner) fails closed with INVALID_OPTIONS.
export const RENDER_PLAN_MODE_KERNEL = 'kernel';

function describeRenderPlanOptionValue(value) {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch (_stringifyError) {
    return String(value);
  }
}

function normalizeRenderPlanModeOption(value) {
  if (value === undefined || value === null) return RENDER_PLAN_MODE_KERNEL;
  if (value === RENDER_PLAN_MODE_KERNEL) return RENDER_PLAN_MODE_KERNEL;
  if (value === 'js') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: options.renderPlanMode 'js' is retired and the kernel render-plan adapter is the only production render-plan mode (expected 'kernel' or omitted), got ${describeRenderPlanOptionValue(value)}`,
    );
  }
  throw airAssemblyError(
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    `createAir1RuntimeAssembly: options.renderPlanMode must be 'kernel' (or omitted); got ${describeRenderPlanOptionValue(value)}`,
  );
}

function normalizeStyleKernelOptions(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.styleKernel must be a plain object of style kernel binding options',
    );
  }
  return value;
}

function normalizeStyleKernelRulesBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof ArrayBuffer !== 'undefined') {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function hasExplicitStyleKernelBinding(styleKernelOptions) {
  if (styleKernelOptions === null) return false;
  for (const key of STYLE_KERNEL_RESOLVER_BINDING_KEYS) {
    if (styleKernelOptions[key] !== undefined && styleKernelOptions[key] !== null) return true;
  }
  return false;
}

function coreExportsCarryRequiredSurface(exportsObj, requiredExports) {
  if (!exportsObj || typeof exportsObj !== 'object') return false;
  for (const name of requiredExports) {
    let value;
    try {
      value = exportsObj[name];
    } catch (_exportReadError) {
      return false;
    }
    if (typeof value !== 'function') return false;
  }
  return true;
}

// M520: resolve the adapter provider a single assembly scope should install.
// An explicit option (binding, adapter instance or null) always wins; when the
// option is undefined the resolved unified core binding is feature-detected
// against the adapter's required export list so partial/synthetic cores and
// pre-expansion dist-v5 keep working with the module provider untouched.
function resolveCoreAdapterProviderOption(optionValue, coreBinding, requiredExports) {
  if (optionValue !== undefined) return { install: true, provider: optionValue };
  if (coreBinding === null || coreBinding === undefined) return { install: false, provider: null };
  if (!coreExportsCarryRequiredSurface(coreBinding.exports, requiredExports)) {
    return { install: false, provider: null };
  }
  return {
    install: true,
    provider: { exports: coreBinding.exports, memory: coreBinding.memory },
  };
}

// M529: resolve the selector-query core provider a single assembly scope binds
// on its document (`doc.setQueryCoreProvider`). `undefined` auto-detects the
// resolved unified-core binding against QUERY_CORE_REQUIRED_EXPORTS so cores
// without the full selector-query surface leave the document provider
// untouched; `null` leaves the document provider untouched (explicit opt-out);
// an explicit provider function installs verbatim, and any other explicit
// binding must carry the full query surface or fail closed.
function resolveQueryCoreProviderOption(optionValue, coreBinding, requiredExports) {
  if (optionValue === null) return { install: false, provider: null };
  if (optionValue === undefined) {
    if (coreBinding === null || coreBinding === undefined) return { install: false, provider: null };
    if (!coreExportsCarryRequiredSurface(coreBinding.exports, requiredExports)) {
      return { install: false, provider: null };
    }
    return {
      install: true,
      provider: { exports: coreBinding.exports, memory: coreBinding.memory },
    };
  }
  if (typeof optionValue === 'function') return { install: true, provider: optionValue };
  if (typeof optionValue !== 'object') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.queryCore must be a selector-query core binding ({ exports, memory } or exports table), a provider function, or null',
    );
  }
  const exportsObj = optionValue.exports && typeof optionValue.exports === 'object'
    ? optionValue.exports
    : optionValue;
  if (!coreExportsCarryRequiredSurface(exportsObj, requiredExports)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.queryCore binding does not carry the full selector-query core export surface',
    );
  }
  const memory = optionValue.memory !== undefined && optionValue.memory !== null
    ? optionValue.memory
    : exportsObj.memory;
  return { install: true, provider: { exports: exportsObj, memory } };
}

// Kernel binding resolution, fail-closed:
//   - an explicit kernel source in `options.styleKernel` (core / exports /
//     memory / wasmBytes / wasmModule / bridge / adapter) wins;
//   - otherwise the validated unified-core binding from the layout resolution
//     (`unifiedCore` / `layoutCore` / `core` or exports+memory) feeds the
//     facade's style-core-adapter when it advertises the STYLE capability bit
//     (the adapter re-validates `air_core_abi_version` + `air_core_capabilities`
//     + the 15 `air_style_*` exports);
//   - no source at all returns null so the caller fails closed.
function resolveStyleKernelBindingOptions(styleKernelOptions, layoutCoreResolution) {
  const explicit = styleKernelOptions !== null ? styleKernelOptions : {};
  if (hasExplicitStyleKernelBinding(styleKernelOptions)) return { ...explicit };
  const binding = layoutCoreResolution && layoutCoreResolution.binding
    ? layoutCoreResolution.binding
    : null;
  if (binding === null) return null;
  if (typeof binding.capabilities === 'number' && (binding.capabilities & STYLE_CORE_CAP_STYLE) === 0) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.styleKernelMode: \'kernel\' requires the unified core STYLE capability bit; the injected core does not advertise it and no JS fallback is provided',
      { capabilities: binding.capabilities },
    );
  }
  return {
    ...explicit,
    core: { exports: binding.exports, memory: binding.memory },
  };
}

function sameViewport(a, b) {
  return Boolean(a && b)
    && a.width === b.width
    && a.height === b.height
    && a.dpr === b.dpr;
}

// M1002: recover `backdrop-filter` chains the resolver side record can lose.
//
// Pure-Node reproduction (real StyleResolver + full flippy-knife stylesheet)
// shows the happy path is sound: `.screen { backdrop-filter: blur(5px) }`
// lands in the side entry's effective map and `getBoxExtras().backdropFilter`
// is `[{type:'blur',value:5}]`, and the assembly emits one BACKDROP_BLUR item.
// The loss modes that DO reproduce isolate to the side-table read in
// `deps.boxExtrasOf`, which blindly trusts `resolver.getBoxExtras(node)`:
//   - the entry is absent (node not yet resolved, or pruned from the
//     resolver cache by a subtree-only `resolveTree`), so extras read null;
//   - the entry is stale: `backdrop-filter: inherit` copies the parent's
//     raw text into the child's effective map at compute time, and the
//     resolver's inherited fingerprint carries no backdrop field, so a
//     parent inline change (`el.style.backdropFilter` on the parent,
//     DIRTY.STYLE) leaves the child serving the old chain. The same gap
//     hits a dirty entry whose inline declaration changed after compute.
// `boxExtrasOf` runs per node per frame inside the render plan, so recovery
// must stay cheap and side-effect-free: never call `resolveNode` without the
// current frame viewport (the M953 0x0-viewport cache-poisoning lesson), and
// prefer read-only peeks (`_lookupSideEntry`, inline style, recovered
// stylesheet rules) before any single-node refresh. M1002 r2 bounds that
// refresh: the runtime calls `deps.boxExtrasOf` once per node per frame
// (per-frame cached) in its build phase, which runs AFTER its style/layout
// phases — so on ordinary dirty frames the resolver has already recomputed
// the entry and no refresh fires. The refresh only runs when the entry is
// still missing at paint time (render-only frames skip style entirely, or
// a subtree-only resolve pruned it). Each missing node resolves at most once
// per assembly frame generation (a WeakMap generation stamp), so a frame
// paints at most N refresh resolves for N missing nodes — linear in the
// missing set, never re-resolving the same node within one frame. The
// generation bumps on every `handle.renderFrame` entry. The recovered raw text
// is parsed exclusively through the value-core kernel `parseFilterList` adapter
// (M540); an unbound adapter fails closed with `ValueCoreAdapterError`, and
// typed kernel failures propagate instead of degrading to `none` or a JS parse.
// Invalid CSS filter syntax still yields `null` (no chain recovered). When the winning
// declaration is the CSS-wide `inherit` keyword, the value is read from the
// nearest ancestor side entry instead (its effective map is freshly computed
// for ancestors the plan already visited). Records that already carry a
// non-empty chain pass through untouched (same reference).
function backdropExtrasSafeGet(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function filterDeclarationPattern(prop) {
  return prop === 'filter'
    ? /(?:^|;)\s*filter\s*:\s*([^;]+)/i
    : /(?:^|;)\s*(?:-webkit-)?backdrop-filter\s*:\s*([^;]+)/i;
}

function filterStyleKeys(prop) {
  return prop === 'filter'
    ? ['filter']
    : ['backdropFilter', 'backdrop-filter', '-webkit-backdrop-filter'];
}

function backdropDeclarationFromNodeStyle(node, prop = 'backdrop-filter') {
  try {
    if (!node || typeof node !== 'object') return null;
    const pattern = filterDeclarationPattern(prop);
    const styleRes = backdropExtrasSafeGet(node, 'style');
    if (!styleRes.ok) return null;
    const style = styleRes.value;
    if (!style) return null;
    if (typeof style === 'string') {
      const m = pattern.exec(style);
      return m ? m[1].trim() : null;
    }
    if (typeof style !== 'object') return null;
    let value = null;
    for (const key of filterStyleKeys(prop)) {
      const direct = backdropExtrasSafeGet(style, key);
      if (direct.ok && typeof direct.value === 'string' && direct.value.trim()) {
        value = direct.value;
        break;
      }
      if (direct.ok && direct.value && typeof direct.value === 'object') {
        const inner = backdropExtrasSafeGet(direct.value, 'value');
        if (inner.ok && typeof inner.value === 'string' && inner.value.trim()) {
          value = inner.value;
          break;
        }
      }
    }
    if (value === null) {
      const cssText = backdropExtrasSafeGet(style, 'cssText');
      if (cssText.ok && typeof cssText.value === 'string') {
        const m = pattern.exec(cssText.value);
        if (m) value = m[1].trim();
      }
    }
    if (value === null && typeof style.getPropertyValue === 'function') {
      try {
        const got = style.getPropertyValue(prop);
        if (typeof got === 'string' && got.trim()) value = got;
      } catch { /* fall through */ }
    }
    return value && value.trim() !== '' ? value.trim() : null;
  } catch {
    return null;
  }
}

function backdropDeclarationFromAttribute(node, prop = 'backdrop-filter') {
  try {
    if (!node || typeof node !== 'object' || typeof node.getAttribute !== 'function') return null;
    let raw = null;
    try {
      raw = node.getAttribute('style');
    } catch {
      return null;
    }
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const m = filterDeclarationPattern(prop).exec(raw);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

function backdropLookupSideEntry(resolver, node, pseudo) {
  try {
    if (!resolver || typeof resolver !== 'object' || typeof resolver._lookupSideEntry !== 'function') return null;
    const entry = pseudo ? resolver._lookupSideEntry(node, pseudo) : resolver._lookupSideEntry(node);
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

function backdropEffectiveRaw(entry, prop = 'backdrop-filter') {
  try {
    if (!entry || typeof entry !== 'object') return null;
    const effectiveRes = backdropExtrasSafeGet(entry, 'effective');
    if (!effectiveRes.ok || !effectiveRes.value || typeof effectiveRes.value.get !== 'function') return null;
    let raw;
    try {
      raw = effectiveRes.value.get(prop);
    } catch {
      return null;
    }
    return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
  } catch {
    return null;
  }
}

// True when a clean side entry proves the resolver cascade already decided
// this property for `node`: the entry exists (and is not dirty) and its
// effective map confirms state — either a `backdrop-filter` value is present,
// or the resolver computed the node without one. The second arm is what
// stops stylesheet recovery from resurrecting a chain the cascade removed
// (host `setRules` swap, later `none` winner, invalid value dropped by the
// cascade validator): after any resolve that ran under the CURRENT rules,
// a missing effective value is the computed answer, not a loss. Recovery
// only proceeds on a missing/dirty entry (never resolved, pruned, or
// invalidated before recompute).
function backdropEntryProvesAbsent(entry, prop = 'backdrop-filter') {
  try {
    if (!entry || typeof entry !== 'object') return false;
    const dirtyRead = backdropExtrasSafeGet(entry, 'dirty');
    if (!dirtyRead.ok) return false;
    if (dirtyRead.value === true) return false;
    const hasRead = backdropExtrasSafeGet(entry, 'effective');
    if (!hasRead.ok || !hasRead.value || typeof hasRead.value.get !== 'function' || typeof hasRead.value.has !== 'function') return false;
    let present = false;
    try {
      present = hasRead.value.has(prop);
    } catch {
      return false;
    }
    return present === false;
  } catch {
    return false;
  }
}

function backdropInheritedRaw(resolver, node, pseudo, prop = 'backdrop-filter') {
  try {
    if (pseudo) return null;
    if (!node || typeof node !== 'object') return null;
    let parent = null;
    try {
      parent = node.parentNode;
    } catch {
      return null;
    }
    let guard = 0;
    while (parent && guard < 64) {
      guard += 1;
      const entry = backdropLookupSideEntry(resolver, parent, null);
      if (entry) {
        const raw = backdropEffectiveRaw(entry, prop);
        if (raw !== null) return raw;
      }
      try {
        parent = parent.parentNode;
      } catch {
        return null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function backdropWinningRuleValue(recoveredRules, node, pseudo, viewport) {
  try {
    if (!Array.isArray(recoveredRules) || recoveredRules.length === 0) return null;
    if (!node || typeof node !== 'object') return null;
    const wanted = pseudo ? pseudo.trim().toLowerCase() : null;
    let winner = null;
    for (const entry of recoveredRules) {
      if (!entry || typeof entry !== 'object') continue;
      // Recovered rules carry either the compiled selector string (text path)
      // or the decoded selector AST whose list `text` keeps the source
      // selector text (precompiled path); resolve both through one accessor.
      const selector = ruleSelectorTextOf(entry);
      if (!selector) continue;
      // Pseudo-element and element selectors live in separate worlds: a rule
      // only wins for the pseudo it names (or for elements when it names none).
      const isPseudoRule = /::?(?:before|after)\s*$/i.test(selector);
      if (wanted === null && isPseudoRule) continue;
      if (wanted !== null && !isPseudoRule) continue;
      if (wanted !== null) {
        const m = /::?(before|after)\s*$/i.exec(selector);
        const named = m ? `::${m[1].toLowerCase()}` : null;
        if (named !== wanted) continue;
      }
      // A rule gated behind a non-matching @media must not win recovery.
      if (entry.media !== null && entry.media !== undefined) {
        let mediaOk = false;
        try {
          mediaOk = matchesMedia(entry.media, viewport || undefined);
        } catch {
          mediaOk = false;
        }
        if (!mediaOk) continue;
      }
      let matches = false;
      try {
        if (typeof node.matches === 'function') {
          const probeSelector = wanted !== null
            ? selector.replace(/::?(?:before|after)\s*$/i, '').trim() || '*'
            : selector;
          matches = !!node.matches(probeSelector);
        }
      } catch {
        matches = false;
      }
      if (!matches) continue;
      if (typeof entry.value === 'string' && entry.value.trim()) winner = entry.value.trim();
    }
    return winner;
  } catch {
    return null;
  }
}

function backdropFilterOptsForEntry(entry, viewport, resolver) {
  try {
    let fontSize = 16;
    let color = { r: 0, g: 0, b: 0, a: 1 };
    if (entry && typeof entry === 'object') {
      const fsRead = backdropExtrasSafeGet(entry, 'fontSize');
      if (fsRead.ok && typeof fsRead.value === 'number' && Number.isFinite(fsRead.value) && fsRead.value > 0) {
        fontSize = fsRead.value;
      }
      const colorRead = backdropExtrasSafeGet(entry, 'color');
      if (colorRead.ok && colorRead.value && typeof colorRead.value === 'object') {
        color = colorRead.value;
      }
    }
    let rootFontSize = fontSize;
    if (entry && typeof entry === 'object') {
      const rootRead = backdropExtrasSafeGet(entry, 'rootFontSizeForChildren');
      if (rootRead.ok && typeof rootRead.value === 'number' && Number.isFinite(rootRead.value) && rootRead.value > 0) {
        rootFontSize = rootRead.value;
      }
    }
    const vp = viewport && typeof viewport === 'object' ? viewport : { width: 0, height: 0 };
    void resolver;
    return {
      currentColor: color,
      lengthCtx: {
        parentFontSize: fontSize,
        rootFontSize,
        viewport: vp,
        percentBase: typeof vp.width === 'number' && Number.isFinite(vp.width) ? vp.width : 0,
      },
    };
  } catch {
    return {
      currentColor: { r: 0, g: 0, b: 0, a: 1 },
      lengthCtx: {
        parentFontSize: 16,
        rootFontSize: 16,
        viewport: viewport && typeof viewport === 'object' ? viewport : { width: 0, height: 0 },
        percentBase: 0,
      },
    };
  }
}

// M540/M562: filter chains are parsed exclusively by the bound value-core
// kernel `parseFilterList` with the same `{ currentColor, lengthCtx }` option
// shape. Adapter `null` (kernel status 1/2) means invalid CSS filter syntax and
// stays `null`; an unbound adapter throws fail-closed `ValueCoreAdapterError`
// instead of falling back to a JS parser, and typed kernel faults propagate.
function parseBackdropFilterList(raw, opts) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      'assembly filter parse requires a bound value core adapter: resolveValueCoreAdapter() returned null (no JS parseFilterList fallback)',
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation: 'parseFilterList', reason: 'adapter-unbound' },
    );
  }
  const canonicalOpts = {};
  if (opts && typeof opts === 'object') {
    if (opts.currentColor !== undefined && opts.currentColor !== null) {
      const cc = opts.currentColor;
      canonicalOpts.currentColor = { r: cc.r, g: cc.g, b: cc.b, a: cc.a };
    }
    if (opts.lengthCtx !== undefined && opts.lengthCtx !== null && typeof opts.lengthCtx === 'object') {
      const lc = opts.lengthCtx;
      canonicalOpts.lengthCtx = {
        parentFontSize: lc.parentFontSize,
        rootFontSize: lc.rootFontSize,
        viewport: lc.viewport && typeof lc.viewport === 'object'
          ? { width: lc.viewport.width, height: lc.viewport.height }
          : undefined,
      };
    }
  }
  return adapter.parseFilterList(raw, canonicalOpts);
}

function isCssWideKeywordValue(raw) {
  if (typeof raw !== 'string') return false;
  const low = raw.trim().toLowerCase();
  return low === 'inherit' || low === 'initial' || low === 'unset'
    || low === 'revert' || low === 'revert-layer';
}

function rawFilterChainForNode(resolver, node, pseudo, recoveredRules, pseudoRecoveredRules, viewport, prop) {
  const entry = backdropLookupSideEntry(resolver, node, pseudo);
  let raw = backdropEffectiveRaw(entry, prop);
  if (!pseudo) {
    const liveRaw = backdropDeclarationFromNodeStyle(node, prop) || backdropDeclarationFromAttribute(node, prop);
    if (liveRaw !== null && liveRaw.trim().toLowerCase() !== 'inherit') raw = liveRaw;
  }
  if ((raw === null || typeof raw !== 'string') && entry === null) {
    raw = backdropWinningRuleValue(pseudo ? pseudoRecoveredRules : recoveredRules, node, pseudo, viewport);
  }
  if (raw === null || typeof raw !== 'string' || raw.trim() === '') return null;
  if (raw.trim().toLowerCase() === 'inherit') {
    raw = backdropInheritedRaw(resolver, node, pseudo, prop);
  }
  if (raw === null || typeof raw !== 'string' || raw.trim() === '') return null;
  const low = raw.trim().toLowerCase();
  if (low === 'none' || isCssWideKeywordValue(low)) return null;
  return raw;
}

function adaptBackdropFilterExtrasForPaint(extras, resolver, node, pseudo, recoveredRules, pseudoRecoveredRules, caches, viewport) {
  try {
    if (extras && typeof extras !== 'object') return extras;
    const existing = extras ? backdropExtrasSafeGet(extras, 'backdropFilter') : { ok: true, value: null };
    if (!node || typeof node !== 'object') return extras;
    const isElement = typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
    if (!isElement) return extras;
    let entryDirtyForPass = false;
    try {
      const passEntry = backdropLookupSideEntry(resolver, node, pseudo);
      entryDirtyForPass = !!(passEntry && passEntry.dirty === true);
    } catch {
      entryDirtyForPass = false;
    }
    if (!entryDirtyForPass && existing.ok && Array.isArray(existing.value) && existing.value.length > 0) return extras;

    let entry = backdropLookupSideEntry(resolver, node, pseudo);
    if (!entry && resolver && typeof resolver === 'object') {
      let alreadyRefreshed = false;
      try {
        if (caches && caches.refreshStamp && typeof caches.refreshStamp.get === 'function'
          && typeof caches.frameGeneration === 'number') {
          alreadyRefreshed = caches.refreshStamp.get(node) === caches.frameGeneration;
          if (!alreadyRefreshed) caches.refreshStamp.set(node, caches.frameGeneration);
        }
      } catch { alreadyRefreshed = false; }
      if (!alreadyRefreshed) {
        try {
          if (pseudo && typeof resolver.resolvePseudo === 'function') {
            resolver.resolvePseudo(node, pseudo, { viewport });
          } else if (!pseudo && typeof resolver.resolveNode === 'function') {
            resolver.resolveNode(node, { viewport });
          }
        } catch { /* fall through to declaration recovery */ }
        entry = backdropLookupSideEntry(resolver, node, pseudo);
      }
    }

    const rules = pseudo ? pseudoRecoveredRules : recoveredRules;
    let raw = backdropEffectiveRaw(entry);
    let entryDirty = false;
    try {
      entryDirty = !!(entry && entry.dirty === true);
    } catch {
      entryDirty = false;
    }
    if (raw === null && entry && backdropEntryProvesAbsent(entry) && !entryDirty && !pseudo) {
      const live = backdropDeclarationFromNodeStyle(node) || backdropDeclarationFromAttribute(node);
      if (live === null) return extras;
      raw = live;
      if (raw.trim().toLowerCase() === 'inherit') {
        raw = backdropInheritedRaw(resolver, node, pseudo);
      } else if (isCssWideKeywordValue(raw)) {
        return extras;
      }
      if (raw === null || typeof raw !== 'string' || raw.trim() === '') return extras;
      if (raw.trim().toLowerCase() === 'none') return extras;
      const opts = backdropFilterOptsForEntry(entry, viewport, resolver);
      const parsed = parseBackdropFilterList(raw, opts);
      if (!Array.isArray(parsed) || parsed.length === 0) return extras;
      const base = extras && typeof extras === 'object' ? extras : {
        objectFit: 'fill',
        objectPosition: '50% 50%',
        clipPath: null,
        filter: [],
        backdropFilter: parsed,
        fontVariantNumeric: ['normal'],
      };
      return { ...base, backdropFilter: parsed };
    }

    let inherited = false;
    if (raw !== null && raw.trim().toLowerCase() === 'inherit') {
      inherited = true;
      let liveInline = null;
      if (entryDirty && !pseudo) {
        liveInline = backdropDeclarationFromNodeStyle(node) || backdropDeclarationFromAttribute(node);
      }
      if (liveInline !== null && liveInline.trim().toLowerCase() !== 'inherit'
        && !isCssWideKeywordValue(liveInline)) {
        raw = liveInline;
        inherited = false;
      } else {
        raw = backdropInheritedRaw(resolver, node, pseudo);
      }
    } else if (raw !== null && isCssWideKeywordValue(raw)) {
      return extras;
    }
    if ((raw === null || entryDirty) && !inherited) {
      if (!pseudo) {
        raw = backdropDeclarationFromNodeStyle(node);
        if (raw === null) raw = backdropDeclarationFromAttribute(node);
      }
      if (raw === null) {
        raw = backdropWinningRuleValue(rules, node, pseudo, viewport);
      }
      if (raw !== null && raw.trim().toLowerCase() === 'inherit') {
        raw = backdropInheritedRaw(resolver, node, pseudo);
      } else if (raw !== null && isCssWideKeywordValue(raw)) {
        return extras;
      }
    }
    if (raw === null || typeof raw !== 'string' || raw.trim() === '') return extras;
    if (raw.trim().toLowerCase() === 'none') return extras;

    const opts = backdropFilterOptsForEntry(entry, viewport, resolver);
    const parsed = parseBackdropFilterList(raw, opts);
    if (!Array.isArray(parsed) || parsed.length === 0) return extras;
    const base = extras && typeof extras === 'object' ? extras : {
      objectFit: 'fill',
      objectPosition: '50% 50%',
      clipPath: null,
      filter: [],
      backdropFilter: [],
      fontVariantNumeric: ['normal'],
    };
    return { ...base, backdropFilter: parsed };
  } catch (backdropError) {
    if (backdropError instanceof ValueCoreAdapterError) throw backdropError;
    return extras;
  }
}

// M915: recover clip-path declarations the resolver's getBoxExtras drops.
// M240: the resolver computes entry.computedBox.clipPath and getBoxExtras is
// derived from it; the recovered geometry-box/rect()/xywh() forms still ride
// the runtime extras record and the explicit clip geometry computed channel
// (resolvedClipPath/clipBox), which left the BoxExtras contract.
// StyleResolver only structures polygon/inset/circle/ellipse against the
// border box (its cascade validator rejects geometry-box prefixes, `rect()`
// and `xywh()` before they reach the computed entry); those forms arrive with
// a null symbolic clipPath (or no extras record at all). The raw declaration
// text survives on the node's inline style / style attribute, which is where
// this recovery reads it (pseudo-elements carry their winning declaration on
// the computed entry instead). The recovered declaration is re-parsed with
// clip-path.mjs (full basic-shape surface) and the reference insets the
// padding/content reference boxes need are stamped alongside. Records that
// already carry a structured clip, nodes with no clip-path declaration, and
// declaration forms that stay unparseable (`none`, `url()`, `path()`) pass
// through untouched (same reference). Never throws.
function clipExtrasSafeGet(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function clipDeclarationFromNodeStyle(node) {
  try {
    if (!node || typeof node !== 'object') return null;
    const styleRes = clipExtrasSafeGet(node, 'style');
    if (!styleRes.ok) return null;
    const style = styleRes.value;
    if (!style) return null;
    if (typeof style === 'string') {
      const m = /(?:^|;)\s*clip-path\s*:\s*([^;]+)/i.exec(style);
      return m ? m[1].trim() : null;
    }
    if (typeof style !== 'object') return null;
    let value = null;
    const direct = clipExtrasSafeGet(style, 'clipPath');
    if (direct.ok && typeof direct.value === 'string' && direct.value.trim()) value = direct.value;
    else if (direct.ok && direct.value && typeof direct.value === 'object') {
      const inner = clipExtrasSafeGet(direct.value, 'value');
      if (inner.ok && typeof inner.value === 'string' && inner.value.trim()) value = inner.value;
    }
    if (value === null) {
      const kebab = clipExtrasSafeGet(style, 'clip-path');
      if (kebab.ok && typeof kebab.value === 'string' && kebab.value.trim()) value = kebab.value;
    }
    if (value === null) {
      const cssText = clipExtrasSafeGet(style, 'cssText');
      if (cssText.ok && typeof cssText.value === 'string') {
        const m = /(?:^|;)\s*clip-path\s*:\s*([^;]+)/i.exec(cssText.value);
        if (m) value = m[1].trim();
      }
    }
    if (value === null && typeof style.getPropertyValue === 'function') {
      try {
        const got = style.getPropertyValue('clip-path');
        if (typeof got === 'string' && got.trim()) value = got;
      } catch { /* fall through */ }
    }
    return value && value.trim() !== '' ? value.trim() : null;
  } catch {
    return null;
  }
}

function clipDeclarationFromAttribute(node) {
  try {
    if (!node || typeof node !== 'object' || typeof node.getAttribute !== 'function') return null;
    let raw = null;
    try {
      raw = node.getAttribute('style');
    } catch {
      return null;
    }
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const m = /(?:^|;)\s*clip-path\s*:\s*([^;]+)/i.exec(raw);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

function clipDeclarationFromRecoveredRules(recoveredRules, resolver, node, pseudo) {
  try {
    if (!Array.isArray(recoveredRules) || recoveredRules.length === 0) return null;
    if (!node || typeof node !== 'object') return null;
    const wanted = pseudo ? pseudo.trim().toLowerCase() : null;
    let winner = null;
    for (const entry of recoveredRules) {
      if (!entry || typeof entry !== 'object') continue;
      // Recovered rules carry either the compiled selector string (text path)
      // or the decoded selector AST whose list `text` keeps the source
      // selector text (precompiled path); resolve both through one accessor.
      const selector = ruleSelectorTextOf(entry);
      if (!selector) continue;
      // Pseudo-element and element selectors live in separate worlds: a rule
      // only wins for the pseudo it names (or for elements when it names none).
      const isPseudoRule = /::?(?:before|after)\s*$/i.test(selector);
      if (wanted === null && isPseudoRule) continue;
      if (wanted !== null && !isPseudoRule) continue;
      if (wanted !== null) {
        const m = /::?(before|after)\s*$/i.exec(selector);
        const named = m ? `::${m[1].toLowerCase()}` : null;
        if (named !== wanted) continue;
      }
      let matches = false;
      try {
        if (typeof node.matches === 'function') {
          const probeSelector = wanted !== null
            ? selector.replace(/::?(?:before|after)\s*$/i, '').trim() || '*'
            : selector;
          matches = !!node.matches(probeSelector);
        }
      } catch {
        matches = false;
      }
      if (!matches) continue;
      if (typeof entry.value === 'string' && entry.value.trim()) winner = entry.value.trim();
    }
    return winner;
  } catch {
    return null;
  }
}

function clipLookupSideEntry(resolver, node, pseudo) {
  try {
    if (!resolver || typeof resolver !== 'object' || typeof resolver._lookupSideEntry !== 'function') return null;
    const entry = pseudo ? resolver._lookupSideEntry(node, pseudo) : resolver._lookupSideEntry(node);
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

function clipDeclarationForNode(resolver, node, pseudo, recoveredRules, entry) {
  try {
    if (!node || typeof node !== 'object') return null;
    if (!pseudo) {
      const fromStyle = clipDeclarationFromNodeStyle(node);
      if (fromStyle !== null) return fromStyle;
      const fromAttr = clipDeclarationFromAttribute(node);
      if (fromAttr !== null) return fromAttr;
      const fromRules = clipDeclarationFromRecoveredRules(recoveredRules, resolver, node, pseudo);
      if (fromRules !== null) return fromRules;
    } else {
      const fromRules = clipDeclarationFromRecoveredRules(recoveredRules, resolver, node, pseudo);
      if (fromRules !== null) return fromRules;
    }
    // Read-only peek at the resolver's side table. Never call resolveNode /
    // resolvePseudo here: this runs inside boxExtrasOf for every node (including
    // text nodes during render-plan child classification), and resolving with a
    // missing/default viewport would overwrite viewport-keyed cache entries and
    // force full-tree StyleRecord recomputes on every frame.
    if (!entry || typeof entry !== 'object') return null;
    const effectiveRes = clipExtrasSafeGet(entry, 'effective');
    if (!effectiveRes.ok || !effectiveRes.value || typeof effectiveRes.value.get !== 'function') return null;
    let raw;
    try {
      raw = effectiveRes.value.get('clip-path');
    } catch {
      return null;
    }
    return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
  } catch {
    return null;
  }
}

const V2_INSET_F32 = new Float32Array(1);
const V2_INSET_U32 = new Uint32Array(V2_INSET_F32.buffer);

// S5-7d: reference-box insets come from the resolver's StyleRecord v2 row
// (words 27..42: padding/border unit+value pairs). Padding/border lengths in
// the v2 row are resolved px values; an unset/other unit reports 0, mirroring
// the runtime's `readStyleRecordV2Metrics` contract. A missing or malformed
// row fails closed to null (padding-box / content-box clips then resolve to
// null rather than guessing the border box).
function readV2PxLength(words, unitWord, valueWord) {
  if ((words[unitWord] >>> 0) !== STYLE_V2_UNIT.px) return 0;
  V2_INSET_U32[0] = words[valueWord] >>> 0;
  const value = V2_INSET_F32[0];
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function clipReferenceInsetsForEntry(entry, resolver, node, pseudo) {
  try {
    let words = null;
    if (entry && typeof entry === 'object') {
      const rowRes = clipExtrasSafeGet(entry, 'styleRecordV2');
      if (rowRes.ok && rowRes.value && typeof rowRes.value.length === 'number') words = rowRes.value;
    }
    if (!words && resolver && typeof resolver.getStyleRecordV2 === 'function' && node && typeof node === 'object') {
      try {
        const row = resolver.getStyleRecordV2(node, pseudo ? pseudo : undefined);
        if (row && typeof row.length === 'number') words = row;
      } catch {
        words = null;
      }
    }
    if (!words || words.length < STYLE_RECORD_V2_STRIDE_WORDS) return null;
    return {
      border: {
        top: readV2PxLength(words, STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE),
        right: readV2PxLength(words, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE),
        bottom: readV2PxLength(words, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE),
        left: readV2PxLength(words, STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE),
      },
      padding: {
        top: readV2PxLength(words, STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE),
        right: readV2PxLength(words, STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE),
        bottom: readV2PxLength(words, STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE),
        left: readV2PxLength(words, STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE),
      },
    };
  } catch {
    return null;
  }
}

function sameClipInsets(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const group of ['border', 'padding']) {
    for (const side of ['top', 'right', 'bottom', 'left']) {
      if (a[group][side] !== b[group][side]) return false;
    }
  }
  return true;
}

const CLIP_PARSE_CACHE_LIMIT = 1024;

function cachedParseBasicClipPath(raw, parseCache) {
  try {
    if (parseCache.has(raw)) return parseCache.get(raw);
    const parsed = parseBasicClipPath(raw);
    if (parseCache.size >= CLIP_PARSE_CACHE_LIMIT) parseCache.clear();
    parseCache.set(raw, parsed);
    return parsed;
  } catch {
    return parseBasicClipPath(raw);
  }
}

function adaptClipPathExtrasForPaint(extras, resolver, node, pseudo, recoveredRules, pseudoRecoveredRules, caches) {
  try {
    if (extras && typeof extras !== 'object') return extras;
    const existing = extras ? clipExtrasSafeGet(extras, 'clipPath') : { ok: true, value: null };
    if (existing.ok && existing.value && typeof existing.value === 'object') return extras;
    if (!node || typeof node !== 'object') return extras;
    const isElement = typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
    if (!isElement) return extras;
    const entry = clipLookupSideEntry(resolver, node, pseudo);
    const rules = pseudo ? pseudoRecoveredRules : recoveredRules;
    const raw = clipDeclarationForNode(resolver, node, pseudo, rules, entry);
    if (raw === null) return extras;

    const pseudoKey = pseudo ? String(pseudo).trim().toLowerCase() : '';
    let byPseudo = null;
    let cached = null;
    if (caches && caches.byNode) {
      try {
        byPseudo = caches.byNode.get(node) || null;
        cached = byPseudo ? (byPseudo.get(pseudoKey) || null) : null;
      } catch {
        byPseudo = null;
        cached = null;
      }
    }

    let insets = null;
    let insetsFresh = false;
    if (cached && cached.raw === raw && cached.baseExtras === extras) {
      if (cached.needsInsets) {
        if (cached.entry === entry) return cached.result;
        insets = clipReferenceInsetsForEntry(entry, resolver, node, pseudo);
        insetsFresh = true;
        if (sameClipInsets(cached.insets, insets)) return cached.result;
      } else {
        return cached.result;
      }
    }

    const parsed = cached && cached.raw === raw
      ? cached.parsed
      : cachedParseBasicClipPath(raw, caches && caches.parseCache);
    let out = extras;
    let needsInsets = false;
    if (parsed !== null) {
      const base = extras && typeof extras === 'object' ? extras : {
        objectFit: 'fill',
        objectPosition: '50% 50%',
        filter: [],
        backdropFilter: [],
        fontVariantNumeric: ['normal'],
      };
      out = { ...base, clipPath: parsed };
      const refBoxRes = clipExtrasSafeGet(parsed, 'refBox');
      needsInsets = !!(refBoxRes.ok && (refBoxRes.value === 'padding-box' || refBoxRes.value === 'content-box'));
      if (needsInsets) {
        if (!insetsFresh) insets = clipReferenceInsetsForEntry(entry, resolver, node, pseudo);
        if (insets) {
          try {
            Object.defineProperty(out, 'clipReferenceInsets', {
              value: insets,
              enumerable: false,
              configurable: true,
              writable: true,
            });
          } catch { /* resolution then fails closed for that shape */ }
        }
      }
    }

    if (caches && caches.byNode) {
      try {
        if (!byPseudo) {
          byPseudo = new Map();
          caches.byNode.set(node, byPseudo);
        }
        byPseudo.set(pseudoKey, {
          raw,
          baseExtras: extras,
          entry,
          needsInsets,
          insets,
          parsed,
          result: out,
        });
      } catch { /* cache is best-effort */ }
    }
    return out;
  } catch {
    return extras;
  }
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

// ---- APR1 precompiled CSS rule table decoder ----
// Self-contained pure-JS reader for the deterministic APR1 rule-table format
// (materialized selector AST + declarations + media + specificity + order +
// optional diagnostics / selector buckets). The assembly keeps its own reader
// so browser/wx builds carry no build-tool dependency; decoded rules feed
// `StyleResolver.setRules` through its AST branch with zero selector string
// tokenization. Malformed input throws RangeError (truncation, bad magic /
// version / flags, oversized lengths, depth / node limits, trailing bytes) or
// TypeError (corrupt AST node kinds / fields); init wraps both as
// AirAssemblyError(CSS_TEXT_INVALID).
const APR1_MAGIC = Object.freeze([0x41, 0x50, 0x52, 0x31]);
const APR1_VERSION = 1;
const APR1_FLAG_DIAGNOSTICS = 1;
const APR1_FLAG_BUCKETS = 2;
const APR1_KNOWN_FLAGS = APR1_FLAG_DIAGNOSTICS | APR1_FLAG_BUCKETS;
const APR1_TAG = Object.freeze({
  LIST: 1,
  COMPLEX: 2,
  COMPOUND: 3,
  TYPE: 4,
  UNIVERSAL: 5,
  ID: 6,
  CLASS: 7,
  ATTR: 8,
  PSEUDO: 9,
});
const APR1_PSEUDO_SIMPLE = 0;
const APR1_PSEUDO_SELECTORS = 1;
const APR1_PSEUDO_HAS = 2;
const APR1_PSEUDO_NTH = 3;
const APR1_SIMPLE_PSEUDO_NAMES = new Set([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within', 'disabled', 'checked', 'enabled',
  'first-child', 'last-child', 'only-child', 'first-of-type', 'last-of-type', 'only-of-type',
  'empty', 'root',
]);
const APR1_SELECTOR_LIST_PSEUDO_NAMES = new Set(['not', 'is', 'where']);
const APR1_HAS_PSEUDO_NAME = 'has';
const APR1_NTH_PSEUDO_NAMES = new Set([
  'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type',
]);
const APR1_COMBINATOR_VALUES = [' ', '>', '+', '~'];
const APR1_ANCHOR_VALUES = [' ', '>', '+', '~'];
const APR1_ATTR_OP_VALUES = [null, '=', '~=', '|=', '^=', '$=', '*='];
const APR1_MEDIA_BOUND_FIELDS = ['minWidth', 'maxWidth', 'minHeight', 'maxHeight'];
const APR1_MAX_AST_DEPTH = 128;
const APR1_MAX_AST_NODES = 1000000;
const APR1_MAX_ARRAY_ITEMS = 1000000;
const APR1_MAX_STRING_UNITS = 0x3fffffff;
const APR1_MIN_RULE_BYTES = 64;
const APR1_MIN_DIAGNOSTIC_BYTES = 6;
const APR1_MIN_BUCKET_BYTES = 8;

function apr1CreateReader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = bytes.byteLength;
  let offset = 0;
  function remaining() {
    return length - offset;
  }
  function ensure(count, label) {
    if (!Number.isInteger(count) || count < 0 || count > length - offset) {
      throw new RangeError(
        `precompiled rules: unexpected end of data while reading ${label} at offset ${offset} (need ${count}, remaining ${length - offset})`,
      );
    }
  }
  function u8(label = 'u8') {
    ensure(1, label);
    const value = bytes[offset];
    offset += 1;
    return value;
  }
  function u32(label = 'u32') {
    ensure(4, label);
    const value = view.getUint32(offset, true);
    offset += 4;
    return value;
  }
  function f64(label = 'f64') {
    ensure(8, label);
    const value = view.getFloat64(offset, true);
    offset += 8;
    return value;
  }
  function count(minBytesPerItem, label) {
    const value = u32(`${label} count`);
    if (value > APR1_MAX_ARRAY_ITEMS) {
      throw new RangeError(`precompiled rules: ${label} count ${value} exceeds limit`);
    }
    const left = length - offset;
    if (minBytesPerItem > 0 && value > Math.floor(left / minBytesPerItem)) {
      throw new RangeError(
        `precompiled rules: ${label} count ${value} exceeds remaining data (${left} bytes at min ${minBytesPerItem} bytes each)`,
      );
    }
    return value;
  }
  function string(label = 'string') {
    const units = u32(`${label} length`);
    if (units > APR1_MAX_STRING_UNITS) {
      throw new RangeError(`precompiled rules: ${label} length ${units} exceeds limit`);
    }
    const left = length - offset;
    if (units > Math.floor(left / 2)) {
      throw new RangeError(`precompiled rules: ${label} length ${units} exceeds remaining data (${left} bytes)`);
    }
    const CHUNK = 4096;
    let out = '';
    let done = 0;
    while (done < units) {
      const chunkLength = Math.min(CHUNK, units - done);
      const codes = new Array(chunkLength);
      for (let i = 0; i < chunkLength; i += 1) {
        const low = bytes[offset];
        const high = bytes[offset + 1];
        offset += 2;
        codes[i] = String.fromCharCode(low | (high << 8));
      }
      out += codes.join('');
      done += chunkLength;
    }
    return out;
  }
  return { remaining, u8, u32, f64, count, string };
}

function apr1EnterNode(state) {
  state.depth += 1;
  if (state.depth > APR1_MAX_AST_DEPTH) {
    throw new RangeError(`precompiled rules: selector AST nesting exceeds ${APR1_MAX_AST_DEPTH}`);
  }
  state.nodes += 1;
  if (state.nodes > APR1_MAX_AST_NODES) {
    throw new RangeError(`precompiled rules: selector AST node count exceeds ${APR1_MAX_AST_NODES}`);
  }
}

function apr1LeaveNode(state) {
  state.depth -= 1;
}

function apr1ReadNullableString(reader, label) {
  const present = reader.u8(`${label} presence`);
  if (present === 0) return null;
  if (present !== 1) throw new TypeError(`precompiled rules: corrupt ${label} presence flag ${present}`);
  return reader.string(label);
}

function apr1ReadSpecificity(reader, label) {
  return [reader.u32(`${label}[0]`), reader.u32(`${label}[1]`), reader.u32(`${label}[2]`)];
}

function apr1DecodeCombinator(code) {
  if (code >= APR1_COMBINATOR_VALUES.length) {
    throw new TypeError(`precompiled rules: corrupt combinator code ${code}`);
  }
  return APR1_COMBINATOR_VALUES[code];
}

function apr1DecodeAnchor(code) {
  if (code >= APR1_ANCHOR_VALUES.length) {
    throw new TypeError(`precompiled rules: corrupt :has() anchor code ${code}`);
  }
  return APR1_ANCHOR_VALUES[code];
}

function apr1ReadComplexArray(reader, label, state, requireNonEmpty) {
  const count = reader.count(1, label);
  if (requireNonEmpty && count === 0) {
    throw new TypeError(`precompiled rules: corrupt AST: ${label} must contain at least one selector`);
  }
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) out[i] = apr1ReadComplexNode(reader, state);
  return out;
}

function apr1ReadCompoundNode(reader, state) {
  apr1EnterNode(state);
  const tag = reader.u8('compound tag');
  if (tag !== APR1_TAG.COMPOUND) {
    throw new TypeError(`precompiled rules: corrupt AST: expected compound node tag ${APR1_TAG.COMPOUND}, got ${tag}`);
  }
  const specificity = apr1ReadSpecificity(reader, 'compound.specificity');
  const pseudoElement = apr1ReadNullableString(reader, 'compound.pseudoElement');
  const simpleCount = reader.count(1, 'compound.simples');
  if (simpleCount === 0 && pseudoElement === null) {
    throw new TypeError('precompiled rules: corrupt AST: compound selector without simples requires a pseudo-element');
  }
  const simples = new Array(simpleCount);
  for (let i = 0; i < simpleCount; i += 1) simples[i] = apr1ReadSimpleNode(reader, state);
  apr1LeaveNode(state);
  return { kind: 'compound', simples, pseudoElement, specificity };
}

function apr1ReadComplexNode(reader, state) {
  apr1EnterNode(state);
  const tag = reader.u8('complex tag');
  if (tag !== APR1_TAG.COMPLEX) {
    throw new TypeError(`precompiled rules: corrupt AST: expected complex node tag ${APR1_TAG.COMPLEX}, got ${tag}`);
  }
  const specificity = apr1ReadSpecificity(reader, 'complex.specificity');
  const pseudoElement = apr1ReadNullableString(reader, 'complex.pseudoElement');
  const partCount = reader.count(1, 'complex.parts');
  if (partCount === 0) {
    throw new TypeError('precompiled rules: corrupt AST: complex selector requires at least one compound');
  }
  const parts = new Array(partCount);
  for (let i = 0; i < partCount; i += 1) parts[i] = apr1ReadCompoundNode(reader, state);
  const combinatorCount = reader.count(1, 'complex.combinators');
  if (combinatorCount !== partCount - 1) {
    throw new TypeError('precompiled rules: corrupt AST: complex combinator count does not match parts');
  }
  const combinators = new Array(combinatorCount);
  for (let i = 0; i < combinatorCount; i += 1) {
    combinators[i] = apr1DecodeCombinator(reader.u8('combinator'));
  }
  apr1LeaveNode(state);
  return { kind: 'complex', parts, combinators, specificity, pseudoElement };
}

function apr1ReadAttrNode(reader, specificity) {
  const name = reader.string('attr.name');
  if (!name) throw new TypeError('precompiled rules: corrupt AST: empty attr name');
  const opCode = reader.u8('attr.op');
  if (opCode >= APR1_ATTR_OP_VALUES.length) {
    throw new TypeError(`precompiled rules: corrupt AST: unknown attr operator code ${opCode}`);
  }
  const op = APR1_ATTR_OP_VALUES[opCode];
  const hasValue = reader.u8('attr.value presence');
  let value;
  if (op === null) {
    if (hasValue !== 0) throw new TypeError('precompiled rules: corrupt AST: attr without operator carries a value');
    value = null;
  } else {
    if (hasValue !== 1) throw new TypeError('precompiled rules: corrupt AST: attr with operator is missing value');
    value = reader.string('attr.value');
  }
  const caseInsensitiveFlag = reader.u8('attr.caseInsensitive');
  if (caseInsensitiveFlag !== 0 && caseInsensitiveFlag !== 1) {
    throw new TypeError(`precompiled rules: corrupt AST: attr caseInsensitive flag ${caseInsensitiveFlag}`);
  }
  return { kind: 'attr', name, op, value, caseInsensitive: caseInsensitiveFlag === 1, specificity };
}

function apr1ReadPseudoNode(reader, state, specificity) {
  const name = reader.string('pseudo.name');
  if (!name) throw new TypeError('precompiled rules: corrupt AST: empty pseudo name');
  const variant = reader.u8('pseudo.variant');
  if (variant === APR1_PSEUDO_SIMPLE) {
    if (!APR1_SIMPLE_PSEUDO_NAMES.has(name)) {
      throw new TypeError(`precompiled rules: corrupt AST: pseudo-class :${name} is not a runtime simple pseudo`);
    }
    return { kind: 'pseudo', name, specificity };
  }
  if (variant === APR1_PSEUDO_SELECTORS) {
    if (!APR1_SELECTOR_LIST_PSEUDO_NAMES.has(name)) {
      throw new TypeError(`precompiled rules: corrupt AST: pseudo-class :${name} does not take a selector list`);
    }
    const selectors = apr1ReadComplexArray(reader, `${name}.selectors`, state, true);
    return { kind: 'pseudo', name, selectors, specificity };
  }
  if (variant === APR1_PSEUDO_HAS) {
    if (name !== APR1_HAS_PSEUDO_NAME) {
      throw new TypeError(`precompiled rules: corrupt AST: pseudo-class :${name} is not :has()`);
    }
    const relativeCount = reader.count(2, 'has.relatives');
    if (relativeCount === 0) {
      throw new TypeError('precompiled rules: corrupt AST: :has() requires at least one relative selector');
    }
    const relatives = new Array(relativeCount);
    for (let i = 0; i < relativeCount; i += 1) {
      const anchor = apr1DecodeAnchor(reader.u8('has.anchor'));
      const selector = apr1ReadComplexNode(reader, state);
      relatives[i] = { anchor, selector };
    }
    return {
      kind: 'pseudo',
      name: APR1_HAS_PSEUDO_NAME,
      relatives,
      selectors: relatives.map((relative) => relative.selector),
      specificity,
    };
  }
  if (variant === APR1_PSEUDO_NTH) {
    if (!APR1_NTH_PSEUDO_NAMES.has(name)) {
      throw new TypeError(`precompiled rules: corrupt AST: pseudo-class :${name} is not :nth-*()`);
    }
    const a = reader.f64(`${name}.a`);
    const b = reader.f64(`${name}.b`);
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      throw new RangeError(`precompiled rules: corrupt AST: non-finite :${name}() An+B coefficients`);
    }
    const arg = reader.string(`${name}.arg`);
    const hasOf = reader.u8(`${name}.of presence`);
    const node = { kind: 'pseudo', name, a, b, arg, specificity };
    if (hasOf === 1) {
      node.of = apr1ReadComplexArray(reader, `${name}.of`, state, true);
    } else if (hasOf !== 0) {
      throw new TypeError(`precompiled rules: corrupt AST: :${name}() of-presence flag ${hasOf}`);
    }
    return node;
  }
  throw new TypeError(`precompiled rules: corrupt AST: unknown pseudo variant ${variant}`);
}

function apr1ReadSimpleNode(reader, state) {
  apr1EnterNode(state);
  const tag = reader.u8('simple tag');
  let node;
  switch (tag) {
    case APR1_TAG.TYPE: {
      const specificity = apr1ReadSpecificity(reader, 'type.specificity');
      const name = reader.string('type.name');
      if (!name) throw new TypeError('precompiled rules: corrupt AST: empty type name');
      node = { kind: 'type', name, specificity };
      break;
    }
    case APR1_TAG.UNIVERSAL: {
      const specificity = apr1ReadSpecificity(reader, 'universal.specificity');
      node = { kind: 'universal', specificity };
      break;
    }
    case APR1_TAG.ID: {
      const specificity = apr1ReadSpecificity(reader, 'id.specificity');
      const name = reader.string('id.name');
      if (!name) throw new TypeError('precompiled rules: corrupt AST: empty id name');
      node = { kind: 'id', name, specificity };
      break;
    }
    case APR1_TAG.CLASS: {
      const specificity = apr1ReadSpecificity(reader, 'class.specificity');
      const name = reader.string('class.name');
      if (!name) throw new TypeError('precompiled rules: corrupt AST: empty class name');
      node = { kind: 'class', name, specificity };
      break;
    }
    case APR1_TAG.ATTR: {
      const specificity = apr1ReadSpecificity(reader, 'attr.specificity');
      node = apr1ReadAttrNode(reader, specificity);
      break;
    }
    case APR1_TAG.PSEUDO: {
      const specificity = apr1ReadSpecificity(reader, 'pseudo.specificity');
      node = apr1ReadPseudoNode(reader, state, specificity);
      break;
    }
    default:
      throw new TypeError(`precompiled rules: corrupt AST: unknown simple node tag ${tag}`);
  }
  apr1LeaveNode(state);
  return node;
}

function apr1ReadListAst(reader) {
  const state = { depth: 0, nodes: 0 };
  apr1EnterNode(state);
  const tag = reader.u8('list tag');
  if (tag !== APR1_TAG.LIST) {
    throw new TypeError(`precompiled rules: corrupt AST: expected list node tag ${APR1_TAG.LIST}, got ${tag}`);
  }
  const specificity = apr1ReadSpecificity(reader, 'list.specificity');
  const text = reader.string('list.text');
  const selectors = apr1ReadComplexArray(reader, 'list.selectors', state, true);
  apr1LeaveNode(state);
  return { kind: 'list', selectors, specificity, text };
}

function apr1ReadMedia(reader) {
  const kind = reader.u8('media kind');
  if (kind === 0) return null;
  if (kind === 1) return reader.string('media string');
  if (kind !== 2) throw new TypeError(`precompiled rules: corrupt media kind ${kind}`);
  const mask = reader.u8('media mask');
  if ((mask & ~0x0f) !== 0) throw new TypeError(`precompiled rules: corrupt media mask ${mask}`);
  const media = {};
  for (let i = 0; i < APR1_MEDIA_BOUND_FIELDS.length; i += 1) {
    if ((mask & (1 << i)) === 0) continue;
    const value = reader.f64(`media.${APR1_MEDIA_BOUND_FIELDS[i]}`);
    if (!Number.isFinite(value)) {
      throw new RangeError(`precompiled rules: corrupt media.${APR1_MEDIA_BOUND_FIELDS[i]} value`);
    }
    media[APR1_MEDIA_BOUND_FIELDS[i]] = value;
  }
  return media;
}

function apr1ReadRule(reader, index) {
  const selector = apr1ReadListAst(reader);
  const declarationCount = reader.count(9, `rule ${index} declarations`);
  const declarations = new Array(declarationCount);
  for (let i = 0; i < declarationCount; i += 1) {
    const prop = reader.string('declaration.prop');
    const value = reader.string('declaration.value');
    const importantFlag = reader.u8('declaration.important');
    if (importantFlag !== 0 && importantFlag !== 1) {
      throw new TypeError(`precompiled rules: corrupt important flag ${importantFlag}`);
    }
    if (!prop) throw new TypeError('precompiled rules: corrupt declaration: empty prop');
    declarations[i] = { prop, value, important: importantFlag === 1 };
  }
  const media = apr1ReadMedia(reader);
  const specificity = apr1ReadSpecificity(reader, `rule ${index} specificity`);
  const order = reader.f64(`rule ${index} order`);
  if (!Number.isFinite(order)) {
    throw new RangeError(`precompiled rules: corrupt rule ${index} order`);
  }
  const rule = { selector, declarations, media, specificity, order };
  for (const field of ['selectorKey', 'supports', 'container']) {
    const mode = reader.u8(`rule ${index} ${field} mode`);
    if (mode === 0) continue;
    if (mode === 1) rule[field] = null;
    else if (mode === 2) rule[field] = reader.string(`rule ${index} ${field}`);
    else throw new TypeError(`precompiled rules: corrupt rule ${index} ${field} mode ${mode}`);
  }
  return rule;
}

function apr1ReadDiagnostic(reader) {
  const keyMode = reader.u8('diagnostic selectorKey mode');
  let selectorKey;
  if (keyMode === 0) selectorKey = undefined;
  else if (keyMode === 1) selectorKey = null;
  else if (keyMode === 2) selectorKey = reader.string('diagnostic selectorKey');
  else throw new TypeError(`precompiled rules: corrupt diagnostic selectorKey mode ${keyMode}`);
  const reason = reader.string('diagnostic reason');
  const orderMode = reader.u8('diagnostic order mode');
  let order;
  if (orderMode === 0) order = undefined;
  else if (orderMode === 1) order = null;
  else if (orderMode === 2) {
    order = reader.f64('diagnostic order');
    if (!Number.isFinite(order)) {
      throw new RangeError('precompiled rules: corrupt diagnostic order');
    }
  } else {
    throw new TypeError(`precompiled rules: corrupt diagnostic order mode ${orderMode}`);
  }
  const branchMode = reader.u8('diagnostic branchIndex mode');
  let branchIndex;
  if (branchMode === 0) branchIndex = undefined;
  else if (branchMode === 1) branchIndex = reader.u32('diagnostic branchIndex');
  else throw new TypeError(`precompiled rules: corrupt diagnostic branchIndex mode ${branchMode}`);
  const diagnostic = {};
  if (selectorKey !== undefined) diagnostic.selectorKey = selectorKey;
  diagnostic.reason = reason;
  if (order !== undefined) diagnostic.order = order;
  if (branchIndex !== undefined) diagnostic.branchIndex = branchIndex;
  return diagnostic;
}

function apr1ReadBucket(reader, ruleCount) {
  const key = reader.string('selectorBucket.key');
  const indexCount = reader.count(4, 'selectorBucket.ruleIndices');
  const ruleIndices = new Array(indexCount);
  for (let i = 0; i < indexCount; i += 1) {
    const ruleIndex = reader.u32('selectorBucket.ruleIndex');
    if (ruleIndex >= ruleCount) {
      throw new RangeError(`precompiled rules: corrupt selectorBucket rule index ${ruleIndex} (ruleCount ${ruleCount})`);
    }
    ruleIndices[i] = ruleIndex;
  }
  return { key, ruleIndices };
}

export function decodePrecompiledRules(bytes) {
  let view;
  if (bytes instanceof Uint8Array) {
    view = bytes;
  } else if (typeof ArrayBuffer !== 'undefined' && bytes instanceof ArrayBuffer) {
    view = new Uint8Array(bytes);
  } else {
    throw new TypeError('decodePrecompiledRules requires a Uint8Array or ArrayBuffer');
  }
  if (view.byteLength < 16) {
    throw new RangeError(`precompiled rules: truncated header (${view.byteLength} bytes)`);
  }
  const reader = apr1CreateReader(view);
  for (let i = 0; i < APR1_MAGIC.length; i += 1) {
    const byte = reader.u8('magic');
    if (byte !== APR1_MAGIC[i]) {
      throw new RangeError(`precompiled rules: bad magic byte ${byte} at offset ${i}`);
    }
  }
  const version = reader.u32('version');
  if (version !== APR1_VERSION) {
    throw new RangeError(`precompiled rules: unsupported version ${version}`);
  }
  const flags = reader.u32('flags');
  if ((flags & ~APR1_KNOWN_FLAGS) !== 0) {
    throw new RangeError(`precompiled rules: unknown header flags 0x${flags.toString(16)}`);
  }
  const hasDiagnostics = (flags & APR1_FLAG_DIAGNOSTICS) !== 0;
  const hasBuckets = (flags & APR1_FLAG_BUCKETS) !== 0;
  const ruleCount = reader.u32('ruleCount');
  if (ruleCount > APR1_MAX_ARRAY_ITEMS) {
    throw new RangeError(`precompiled rules: rule count ${ruleCount} exceeds limit`);
  }
  if (ruleCount > Math.floor(reader.remaining() / APR1_MIN_RULE_BYTES)) {
    throw new RangeError(`precompiled rules: rule count ${ruleCount} exceeds remaining data (${reader.remaining()} bytes)`);
  }
  let diagnosticCount = 0;
  if (hasDiagnostics) {
    diagnosticCount = reader.u32('diagnosticCount');
    if (diagnosticCount > APR1_MAX_ARRAY_ITEMS) {
      throw new RangeError(`precompiled rules: diagnostic count ${diagnosticCount} exceeds limit`);
    }
    if (diagnosticCount > Math.floor(reader.remaining() / APR1_MIN_DIAGNOSTIC_BYTES)) {
      throw new RangeError(`precompiled rules: diagnostic count ${diagnosticCount} exceeds remaining data`);
    }
  }
  let bucketCount = 0;
  if (hasBuckets) {
    bucketCount = reader.u32('bucketCount');
    if (bucketCount > APR1_MAX_ARRAY_ITEMS) {
      throw new RangeError(`precompiled rules: selectorBuckets count ${bucketCount} exceeds limit`);
    }
    if (bucketCount > Math.floor(reader.remaining() / APR1_MIN_BUCKET_BYTES)) {
      throw new RangeError(`precompiled rules: selectorBuckets count ${bucketCount} exceeds remaining data`);
    }
  }
  const rules = new Array(ruleCount);
  for (let i = 0; i < ruleCount; i += 1) rules[i] = apr1ReadRule(reader, i);
  const table = { version, rules };
  if (hasDiagnostics) {
    const diagnostics = new Array(diagnosticCount);
    for (let i = 0; i < diagnosticCount; i += 1) diagnostics[i] = apr1ReadDiagnostic(reader);
    table.diagnostics = diagnostics;
  }
  if (hasBuckets) {
    const selectorBuckets = new Array(bucketCount);
    for (let i = 0; i < bucketCount; i += 1) selectorBuckets[i] = apr1ReadBucket(reader, ruleCount);
    table.selectorBuckets = selectorBuckets;
  }
  if (reader.remaining() !== 0) {
    throw new RangeError(`precompiled rules: ${reader.remaining()} trailing byte(s) after table`);
  }
  return table;
}

export function normalizePrecompiledRulesOption(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Uint8Array || (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer)) {
    return decodePrecompiledRules(value);
  }
  if (!isPlainObject(value)) {
    throw new TypeError('precompiled rules: expected APR1 Uint8Array/ArrayBuffer bytes or a decoded rule table object');
  }
  if (value.version !== undefined && value.version !== APR1_VERSION) {
    throw new RangeError(`precompiled rules: unsupported table version ${String(value.version)}`);
  }
  if (!Array.isArray(value.rules)) {
    throw new TypeError('precompiled rules: table.rules must be an array');
  }
  if (value.rules.length > APR1_MAX_ARRAY_ITEMS) {
    throw new RangeError('precompiled rules: rule count exceeds limit');
  }
  for (let i = 0; i < value.rules.length; i += 1) {
    const rule = value.rules[i];
    if (!isPlainObject(rule) || !isPlainObject(rule.selector) || !Array.isArray(rule.declarations)) {
      throw new TypeError(`precompiled rules: rule ${i} requires a selector AST object and a declarations array`);
    }
    if (rule.media !== null && rule.media !== undefined && typeof rule.media !== 'string' && !isPlainObject(rule.media)) {
      throw new TypeError(`precompiled rules: rule ${i} media must be null, a string, or a bounds object`);
    }
    if (typeof rule.order !== 'number' || !Number.isFinite(rule.order)) {
      throw new TypeError(`precompiled rules: rule ${i} requires a finite numeric order`);
    }
    for (const decl of rule.declarations) {
      if (!isPlainObject(decl) || typeof decl.prop !== 'string' || typeof decl.value !== 'string' || typeof decl.important !== 'boolean') {
        throw new TypeError(`precompiled rules: rule ${i} declarations must be { prop, value, important } objects`);
      }
    }
  }
  const table = { version: APR1_VERSION, rules: value.rules };
  if (Array.isArray(value.diagnostics)) table.diagnostics = value.diagnostics;
  if (Array.isArray(value.selectorBuckets)) table.selectorBuckets = value.selectorBuckets;
  return table;
}

function ruleSelectorTextOf(rule) {
  const selector = rule ? rule.selector : null;
  if (typeof selector === 'string') return selector.trim();
  if (selector && typeof selector === 'object' && typeof selector.text === 'string') return selector.text.trim();
  return '';
}

function isPseudoElementRecoveryRule(rule, selectorText) {
  if (typeof selectorText === 'string' && selectorText.length > 0) {
    return /::?(?:before|after)\s*$/i.test(selectorText);
  }
  const selector = rule ? rule.selector : null;
  if (selector && typeof selector === 'object' && Array.isArray(selector.selectors)) {
    return selector.selectors.some((complex) => complex && typeof complex.pseudoElement === 'string' && complex.pseudoElement.length > 0);
  }
  return false;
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

// M896: transition sampling needs a caller-owned registry — air-runtime only
// steps one when `deps.transitionRegistry.advance` exists, and no assembly/boot
// caller ever passed one, so every CSS transition declaration snapped. The
// assembly therefore owns a registry by default. An explicit registry-shaped
// option wins (caller-owned, never cleared here); `false` on either spelling
// disables sampling. Anything else is a fail-closed options error.
function normalizeTransitionRegistry(value, transitionsOpt) {
  if (value === false || transitionsOpt === false) return null;
  if (value === undefined || value === null) {
    return { registry: createTransitionRegistry(), owned: true, explicit: false };
  }
  const isRegistry = value && typeof value === 'object' && typeof value.advance === 'function';
  if (!isRegistry) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.transitionRegistry must be a registry from createTransitionRegistry() (with advance()) or false',
    );
  }
  return { registry: value, owned: false, explicit: true };
}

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

// M821: true when the doc contains at least one inline `<svg>` whose raster
// size is determinable (width/height attributes or a viewBox). Sized-less
// svgs keep the legacy box walk (see the svgWiringEffective note).
function docHasSizedInlineSvg(rootNode) {
  if (!rootNode || typeof rootNode !== 'object') return false;
  const stack = [rootNode];
  let guard = 0;
  while (stack.length > 0 && guard < 20000) {
    guard += 1;
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.nodeType === 1) {
      const tag = typeof node._tagLower === 'string' && node._tagLower
        ? node._tagLower.toLowerCase()
        : String(node.tagName || node.nodeName || '').toLowerCase();
      if (tag === 'svg' && node._svgNamespace !== false) {
        const ns = node.namespaceURI;
        if (!(typeof ns === 'string' && ns && ns !== 'http://www.w3.org/2000/svg')) {
          const widthAttr = typeof node.getAttribute === 'function' ? node.getAttribute('width') : null;
          const heightAttr = typeof node.getAttribute === 'function' ? node.getAttribute('height') : null;
          const viewBox = typeof node.getAttribute === 'function'
            ? (node.getAttribute('viewBox') ?? node.getAttribute('viewbox'))
            : null;
          const sized = (value) => {
            if (typeof value !== 'string') return false;
            const parsed = Number.parseFloat(value.trim());
            return Number.isFinite(parsed) && parsed > 0;
          };
          const viewBoxSized = typeof viewBox === 'string'
            && viewBox.trim().split(/[\s,]+/).filter(Boolean).length === 4;
          if ((sized(widthAttr) && sized(heightAttr)) || viewBoxSized) return true;
        }
      }
    }
    const kids = node.childNodes;
    if (kids && typeof kids.length === 'number') {
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  }
  return false;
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

function withResolverTransformTable(callerTables, resolver) {
  const base = resolverSideTablesView(resolver);
  if (!callerTables || typeof callerTables !== 'object') return callerTables || base;
  if (callerTables.transforms !== undefined || callerTables.transform !== undefined) return callerTables;
  if (!base || base.transforms === undefined) return callerTables;
  return { ...callerTables, transforms: base.transforms };
}

const KERNEL_SIDE_TABLE_POOL_KEYS = Object.freeze([
  'resources',
  'fontFamilies',
  'keyframes',
  'properties',
  'gridLineNames',
]);

// M453: kernel-decoded side tables carry their string pools as 0-based arrays
// (`tables.fontFamilies[0]` is id 1), while layout/UST1 consumers read the live
// string->id interner attached to the container. Seed the interner from the
// decoded pools so kernel-emitted font-family / keyframes / resource strings
// resolve through `getStyleRecordV2Interner(tables)`.
function seedKernelSideTablePools(tables) {
  if (!tables || typeof tables !== 'object') return tables;
  let interner;
  try {
    interner = getStyleRecordV2Interner(tables);
  } catch (_internerError) {
    return tables;
  }
  if (!interner || typeof interner !== 'object') return tables;
  for (const key of KERNEL_SIDE_TABLE_POOL_KEYS) {
    const pool = tables[key];
    if (!Array.isArray(pool)) continue;
    const map = interner[key];
    if (!(map instanceof Map)) continue;
    for (let i = 0; i < pool.length; i += 1) {
      const text = pool[i];
      if (typeof text === 'string' && !map.has(text)) map.set(text, i + 1);
    }
  }
  return tables;
}

// Kernel resolver view whose side-table accessor seeds the decoded string
// pools on every snapshot before returning it to runtime/layout hooks.
function withSeededKernelSideTablePools(resolver) {
  if (!resolver || typeof resolver !== 'object'
    || typeof resolver.getStyleRecordV2SideTables !== 'function') return resolver;
  const view = Object.create(resolver);
  Object.defineProperty(view, 'getStyleRecordV2SideTables', {
    enumerable: false,
    configurable: false,
    writable: false,
    value: () => seedKernelSideTablePools(resolver.getStyleRecordV2SideTables()),
  });
  return view;
}

/**
 * Create the AIR1 runtime assembly.
 * @param {object} options
 * @param {object} [options.doc] existing VirtualDocument to own as the single
 *   live tree (scripts, style, layout and runtime share this one document; no
 *   HTML serialization or re-parse happens when supplied); `options.html` is
 *   ignored when `options.doc` is set. `<style>` texts are never compiled.
 * @param {string} [options.html]
 * @param {string[]} [options.cssTexts] removed: non-empty CSS texts fail closed
 *   with `AirAssemblyError(INVALID_OPTIONS)` (runtime CSS text compilation
 *   is gone; bake rules with bake-rules.mjs).
 * @param {Uint8Array|ArrayBuffer} options.precompiledRules REQUIRED precompiled APR1
 *   v1 rule table bytes (decoded rule tables fail closed with
 *   `AirAssemblyError(CSS_TEXT_INVALID)` in kernel style mode). Decoded rules feed the
 *   kernel style facade and the clip/backdrop recovery lists. Missing, malformed or
 *   truncated bytes fail closed with `AirAssemblyError(CSS_TEXT_INVALID)`. Live DOM
 *   mutations (class / attribute / inline-style changes and pseudo states) resolve
 *   incrementally on the same kernel facade. Static `@keyframes` and `@import` are not
 *   representable in APR1 (see the offline baker's diagnostics); `cssStats.precompiled`
 *   marks the path and `precompiledDiagnosticsCount` mirrors the table's diagnostics.
 * @param {'kernel'} [options.styleKernelMode='kernel'] M260 style kernel mode.
 *   Kernel is the only accepted mode (default `'kernel'` since M453; M508
 *   retired the explicit `'js'` oracle: `'js'` or any other non-null value
 *   fails closed with `AirAssemblyError(INVALID_OPTIONS)`). Constructs the
 *   M250 style-kernel
 *   resolver facade from APR1 v1 `precompiledRules` bytes (BASE_HIDE_RULES merged
 *   at the rule-record level by the facade) plus a
 *   unified core advertising the STYLE namespace (or an explicit `options.styleKernel`
 *   binding) and routes `resolveTree` / `resolveDirty` / `resolveNode` /
 *   `resolvePseudo` / `getStyleRecordV2` / `getStyleRecordV2SideTables` / the
 *   computedBox-facing getters (`getRootFontSize`, `getTextOverflow`,
 *   `getVerticalAlign`, `getFlexBasis`, `getTableStyle`) / `expandDirty` /
 *   `invalidate*` through the facade. Content and counter lookups resolve the
 *   kernel SCT1 content rows (`air_style_content_*` content-info slice); M540
 *   removed the assembly's lazy JS `contentDelegate` resolver. Kernel facade
 *   gaps (v1 80-word `styles`, BoxExtras
 *   `getBoxExtras`/`getComputedBox`, `getMarginAuto`, `getGridStyle`,
 *   `getBackgroundLayers`, `getStyleShadows`, `getAnimationStyle`, `getTableSpan`,
 *   `getTextStyle`, `getFlexStyle`, `getAlignSelf`, `getAlignContent`,
 *   `getFlexOrder`, `getAspectRatio`, `getCalcLengths`, `getMathLengthDecomps`,
 *   JS-private `_lookup*`/`_tables`/`_cache` introspection) are omitted from the
 *   resolver view, so assembly/runtime providers gated on those members are not
 *   installed (never silently routed to the JS cascade). A missing kernel binding,
 *   missing STYLE capability, non-APR1-bytes `precompiledRules` or a facade
 *   construction failure fails closed with `AirAssemblyError`; kernel mode never
 *   falls back to the JS resolver.
 * @param {object} [options.styleKernel] explicit style kernel binding/options
 *   forwarded to `createStyleKernelResolver` (`core`/`exports`/`memory`/
 *   `wasmBytes`/`wasmModule`/`bridge`/`adapter`, `includeBaseHideRules`,
 *   `allowNodeErrors`, ...). When it carries no kernel source, the validated
 *   unified-core binding (`unifiedCore`/`layoutCore`/`core`) is used when it
 *   advertises the STYLE capability bit.
 * @param {'kernel'} [options.renderPlanMode='kernel'] M266/M387 render-plan mode forwarded
 *   to runtime `deps.renderPlanMode` (M259). `'kernel'` (default since M387; kernel-only
 *   since M482) selects the production staging adapter
 *   (`src/air-runtime/render-plan-core.mjs`), resolving its core adapter from
 *   `options.renderPlanCore` / `options.renderPlanKernel` or a RENDER-capable
 *   unified-core binding. `'js'` and all other non-kernel values fail closed with
 *   `AirAssemblyError(INVALID_OPTIONS)`.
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
 * @param {object|Uint8Array|ArrayBuffer} [options.fontAsset] baked FontAsset (FAF1) backing the
 *   font engine's metrics provider: raw FAF1 bytes, a decoded FontAsset object, an encode-shape
 *   object, or a `{ family?, asset|fontAsset|bytes }` descriptor. Forwarded verbatim to
 *   `createAssemblyFontEngine` (normalization/validation lives there; invalid assets fail closed
 *   with `AirAssemblyError(INVALID_OPTIONS)`). FontAsset mode needs no shaper wasm when no raw
 *   face bytes are opened, and baked advances/kerns/metrics are the sole metric authority
 *   (M273; there is no JS metric fallback).
 * @param {object|Array|Map} [options.fontAssets] additional baked FontAssets for family lookup
 *   and the missing-glyph fallback chain: `{ family: assetOrBytes }` map, Map, ordered array, a
 *   single asset, or descriptors. Forwarded verbatim to `createAssemblyFontEngine`.
 * @param {string} [options.fontAssetFamily] explicit family binding for `options.fontAsset`
 *   (forwarded verbatim to `createAssemblyFontEngine`)
 * @param {boolean} [options.strictFontAsset] removed (M273): uncovered code points always
 *   throw `FontAssetMissingAdvanceError` (no relaxed mode). Any non-null value fails closed
 *   with `AirAssemblyError(INVALID_OPTIONS)` (`reason: 'STRICT_FONT_ASSET_UNSUPPORTED'`).
 * @param {object} [options.metricsProvider] removed (M273): explicit JS metrics providers fail
 *   closed with `AirAssemblyError(INVALID_OPTIONS)` (`reason: 'METRICS_PROVIDER_UNSUPPORTED'`);
 *   supply `options.fontAsset` / `options.fontAssets`.
 * @param {function} [options.loadFont] override for `platform.loadFont(family, bytes)`
 * @param {boolean} [options.rasterizeMissingGlyphs] default true
 * @param {object} [options.composite] optional composite hook object
 * @param {object} [options.compositeOptions] default-pipeline passthroughs (M745):
 *   `fboPool`/`blur`/`layers`/`throwOnError`/`errorMode`/`earlyRelease`/
 *   `algorithm`/`levels`/`dpr`/`scale`/`blurScale`/`tintColor`; ignored when
 *   `options.composite` is supplied
 * @param {object} [options.transitionRegistry] CSS transition registry (M896): explicit
 *   `createTransitionRegistry()` wins (caller-owned); omitted creates an assembly-owned
 *   registry; `false` disables transition sampling
 * @param {boolean} [options.transitions] `false` disables transition sampling (alias for
 *   `options.transitionRegistry: false`)
 * @param {number} [options.transitionStartMs] transition clock origin (default: animation origin)
 * @param {function} [options.transitionStyleOf] structured transition records provider
 * @param {function} [options.getTransitionStyle] structured transition records provider (alias)
 * @param {function} [options.animationStyleOf] structured animation records provider
 * @param {function} [options.getAnimationStyle] structured animation records provider (alias)
 * @param {boolean} [options.animationAutoPlay] `false` disables runtime animation/transition autoplay tracking
 * @param {object} [options.resourceMap] image resource table passed to render plan
 * @param {Array|Map|object|string} [options.images] image descriptors decoded into textures and
 *   merged into the render-plan resource map (see image-resources.mjs)
 * @param {boolean|object} [options.svg] inline svg wiring (default on for docs with a
 *   sized inline `<svg>`): `false` disables it, or
 *   `{ maxEntries?, dpr?, decodeTimeoutMs?, timers?, decodeImage? }` (see svg-resources.mjs);
 *   explicit `options.svgResourceOf` / `getSvgResource` / `svgRegistry` inputs win
 * @param {boolean} [options.svgResources] opt the assembly svg wiring in alongside an
 *   explicit caller bridge (default false when a caller bridge is supplied)
 * @param {function} [options.decodeImage] override for `platform.decodeImage(input)`
 * @param {object} [options.externalTextures] extra page -> GL handle bindings
 * @param {object} [options.layoutOptions] air-layout engine options (passed through; explicit
 *   hooks win over resolver-backed grid/flex/root-font-size adapters)
 * @param {object|null} [options.inlineCore] M520 explicit inline core adapter provider
 *   (`{ exports, memory }`, adapter instance or `null` to disable for this assembly scope);
 *   when omitted the resolved unified core is feature-detected against
 *   `INLINE_CORE_REQUIRED_EXPORTS` and bound only when the full surface is present
 * @param {object|null} [options.valueCore] M520 explicit value core adapter provider
 *   (`{ exports, memory }`, adapter instance or `null` to disable for this assembly scope);
 *   when omitted the resolved unified core is feature-detected against
 *   `VALUE_CORE_REQUIRED_EXPORTS` and bound only when the full surface is present
 * @param {object|Function|null} [options.queryCore] M529 explicit selector-query core
 *   provider for the assembly document (`doc.setQueryCoreProvider`): `{ exports, memory }`
 *   or raw exports table carrying `QUERY_CORE_REQUIRED_EXPORTS`, a provider function
 *   installed verbatim, or `null` to leave the document provider untouched; when
 *   omitted the resolved unified core is feature-detected against
 *   `QUERY_CORE_REQUIRED_EXPORTS` and bound only when the full surface is present. An
 *   explicit binding without the full surface fails closed with
 *   `AirAssemblyError(INVALID_OPTIONS)`. The installed provider is restored on
 *   `dispose()` and on construction failure only while it is still the provider this
 *   assembly installed (document-level LIFO guard).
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
  // M273: the Rust FontAsset authority is the only metric path. The removed
  // explicit JS metrics provider and `strictFontAsset` escape hatch fail closed
  // at the assembly factory instead of being forwarded to the font engine.
  if (options.metricsProvider !== undefined && options.metricsProvider !== null) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.metricsProvider is no longer supported; the Rust FontAsset authority is the only metric path (supply options.fontAsset/options.fontAssets)',
      { reason: 'METRICS_PROVIDER_UNSUPPORTED' },
    );
  }
  if (options.strictFontAsset !== undefined && options.strictFontAsset !== null) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.strictFontAsset is no longer supported; uncovered code points always throw FontAssetMissingAdvanceError (no relaxed mode)',
      { reason: 'STRICT_FONT_ASSET_UNSUPPORTED' },
    );
  }
  const renderPlanMode = normalizeRenderPlanModeOption(options.renderPlanMode);
  const styleKernelMode = normalizeStyleKernelModeOption(options.styleKernelMode);

  const providedDoc = options.doc !== undefined && options.doc !== null ? options.doc : null;
  if (providedDoc !== null
    && (typeof providedDoc !== 'object' || !providedDoc.documentElement || typeof providedDoc.documentElement !== 'object')) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.doc must be a VirtualDocument with a documentElement',
    );
  }
  const html = providedDoc ? '' : normalizeHtml(options.html);
  const cssTexts = normalizeCssTexts(options.cssTexts);
  if (cssTexts.length > 0) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.cssTexts is no longer supported (runtime CSS text compilation removed; pass options.precompiledRules baked as rules.apr1 by bake-rules.mjs)',
    );
  }
  let precompiledTable = null;
  try {
    precompiledTable = normalizePrecompiledRulesOption(options.precompiledRules);
  } catch (err) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
      `createAir1RuntimeAssembly: invalid precompiled rules: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  if (precompiledTable === null) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
      'createAir1RuntimeAssembly: options.precompiledRules (APR1 bytes or decoded rule table) is required; runtime CSS text compilation is removed (bake rules with bake-rules.mjs)',
    );
  }
  const styleKernelOptions = normalizeStyleKernelOptions(options.styleKernel);
  const composite = normalizeComposite(options.composite);
  const compositeOptions = normalizeCompositeOptions(options.compositeOptions);
  const baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl : null;
  // S5-7d final form: the layout engine runs on the unified persistent core
  // only. The legacy `legacyWasm` opt-in and the standalone layout wasm URL
  // (`layoutWasmUrl`, top-level or inside layoutOptions) are rejected
  // fail-closed; the standalone `audit_layout_kernel.wasm` fetch path is gone.
  const layoutOptionsInput = isPlainObject(options.layoutOptions) ? options.layoutOptions : null;
  for (const [label, raw] of [
    ['options.legacyWasm', options.legacyWasm],
    ['options.layoutOptions.legacyWasm', layoutOptionsInput ? layoutOptionsInput.legacyWasm : undefined],
    ['options.layoutWasmUrl', options.layoutWasmUrl],
    ['options.layoutOptions.layoutWasmUrl', layoutOptionsInput ? layoutOptionsInput.layoutWasmUrl : undefined],
  ]) {
    if (raw === undefined || raw === null) continue;
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: ${label} is retired; the unified persistent core audit_core.wasm is the only layout wasm source (pass a unified-core binding via unifiedCore/layoutCore/layoutExports)`,
    );
  }
  const imageSpecs = normalizeImageDescriptors(options.images);
  // M821: inline-svg wiring. Default-on for assembly-only hosts; `options.svg: false`
  // or an explicit caller bridge (unless `options.svgResources: true`) keeps the
  // legacy bridge-less plan path byte-identical.
  const transitionWiring = normalizeTransitionRegistry(
    options.transitionRegistry,
    options.transitions,
  );
  const svgOptions = normalizeSvgOptions(options.svg);
  const svgWiringEnabled = svgOptions !== null
    && (options.svgResources === true || !hasExplicitSvgBridge(options));
  const viewportPinned = options.viewport !== undefined && options.viewport !== null;

  // Validate/resolve viewport once, and route live reads through the same option when provided.
  const initialViewport = resolveViewportOption(platform, options.viewport);

  let doc = null;
  // M915: stylesheet clip-path declarations the resolver cascade rejects
  // (geometry-box prefixes, rect(), xywh()) kept for extras recovery; the
  // resolver's own rule list still drives every other property. Element and
  // pseudo-element rules are split once so per-frame recovery never scans
  // irrelevant rules when no recovered rules exist.
  let recoveredClipRules = [];
  let recoveredPseudoClipRules = [];
  const clipExtrasCaches = { byNode: new WeakMap(), parseCache: new Map() };
  // M1002: winning `backdrop-filter` declaration per compiled rule (with its
  // @media gate), split element/pseudo like the clip recovery above. Recovery
  // in deps.boxExtrasOf consults these only when the resolver side record
  // lost the chain (missing/stale entry); the resolver rule list stays the
  // primary cascade.
  let recoveredBackdropRules = [];
  let recoveredPseudoBackdropRules = [];
  let recoveredFilterRules = [];
  let recoveredPseudoFilterRules = [];
  // M1002 r2: bound the missing-entry refresh resolves — each node refreshes
  // at most once per assembly frame generation (stamped in a WeakMap; the
  // generation bumps per handle.renderFrame). See the adapter header.
  const backdropExtrasCaches = { parseCache: new Map(), refreshStamp: new WeakMap(), frameGeneration: 0 };
  // M1417: bumped whenever pseudo-element paint descriptors are published or
  // cleared; folded into the render-plan provider version below.
  let pseudoDescriptorEpoch = 0;
  let styleResolver = null;
  let runtimeStyleResolver = null;
  let kernelStyleFacade = null;
  let installedClipPathKernel = null;
  let installedClipPathKernelPrevious = null;
  let clipPathKernelConfigured = false;
  let layoutEngine = null;
  let layoutHooks = null;
  let originalLayoutTree = null;
  let originalLayoutPseudos = null;
  let attachedDocTransformSideTables = false;
  let wrappedLayoutTree = null;
  let wrappedLayoutPseudos = null;
  let fontEngine = null;
  let texturePipeline = null;
  let imageResources = null;
  let svgResources = null;
  let renderer = null;
  // M854: per-node background geometry + conic procedural params collected
  // at the layer providers for the draw-boundary plan application below.
  let backgroundInfoByKey = new Map();
  let lastBackgroundMirror = [];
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
  let inlineProviderInstalled = false;
  let inlineProviderInstalledValue = null;
  let inlineProviderPrevious = null;
  let valueProviderInstalled = false;
  let valueProviderInstalledValue = null;
  let valueProviderPrevious = null;
  let queryProviderInstalled = false;
  let queryProviderInstalledValue = null;
  let queryProviderPrevious = null;

  // M520: inline/value core adapter provider lifecycle. M541: the module-level
  // inline/value providers are installed before the document HTML is parsed so
  // inline `style="..."` attribute parsing routes through the bound core
  // kernel; the document selector-query provider is installed once the document
  // exists. dispose() and the construction-failure rollback restore the
  // previous module providers only when the current provider is still the exact
  // value this assembly installed, so nested or concurrent assemblies and test
  // providers are never clobbered.
  // M529: the same lifecycle covers the document selector-query provider
  // (`doc.setQueryCoreProvider`) with a document-level LIFO guard.
  function restoreCoreAdapterProviders() {
    if (inlineProviderInstalled) {
      inlineProviderInstalled = false;
      const installed = inlineProviderInstalledValue;
      const previous = inlineProviderPrevious;
      inlineProviderInstalledValue = null;
      inlineProviderPrevious = null;
      try {
        if (getInlineCoreAdapterProvider() === installed) {
          setInlineCoreAdapterProvider(previous ?? null);
        }
      } catch (_inlineProviderRestoreError) {
        // Best-effort teardown.
      }
    }
    if (valueProviderInstalled) {
      valueProviderInstalled = false;
      const installed = valueProviderInstalledValue;
      const previous = valueProviderPrevious;
      valueProviderInstalledValue = null;
      valueProviderPrevious = null;
      try {
        if (getValueCoreAdapterProvider() === installed) {
          setValueCoreAdapterProvider(previous ?? null);
        }
      } catch (_valueProviderRestoreError) {
        // Best-effort teardown.
      }
    }
    if (queryProviderInstalled) {
      queryProviderInstalled = false;
      const installed = queryProviderInstalledValue;
      const previous = queryProviderPrevious;
      queryProviderInstalledValue = null;
      queryProviderPrevious = null;
      try {
        if (doc && typeof doc.setQueryCoreProvider === 'function') {
          const current = typeof doc.getQueryCoreProvider === 'function'
            ? doc.getQueryCoreProvider()
            : (doc._queryCoreProvider ?? null);
          if (current === installed) doc.setQueryCoreProvider(previous ?? null);
        }
      } catch (_queryProviderRestoreError) {
        // Best-effort teardown.
      }
    }
  }

  // M540: clip-path kernel lifecycle. The adapter installed from the unified
  // core's abi-v8 surface is restored on dispose()/rollback via the same LIFO
  // guard as the core adapter providers: the previous module adapter is put
  // back only when the active kernel is still the exact adapter this assembly
  // installed, so nested or concurrently constructed assemblies are never
  // clobbered.
  function restoreClipPathKernel() {
    if (!clipPathKernelConfigured) return;
    clipPathKernelConfigured = false;
    const installed = installedClipPathKernel;
    const previous = installedClipPathKernelPrevious;
    installedClipPathKernel = null;
    installedClipPathKernelPrevious = null;
    try {
      if (getClipPathKernel() === installed) {
        if (previous !== null && previous !== undefined) configureClipPathKernel(previous);
        else clearClipPathKernel();
      }
    } catch (_clipKernelRestoreError) {
      // Best-effort teardown.
    }
  }

  // M541: install the module-level inline/value core adapter providers before
  // the document HTML is parsed. The installed flags keep a repeat call from
  // saving our own provider as `previous`, so rollback always reaches the
  // provider that was active before this assembly.
  function bindCoreAdapterModuleProviders(coreBinding) {
    if (!inlineProviderInstalled) {
      const inlineChoice = resolveCoreAdapterProviderOption(
        options.inlineCore,
        coreBinding,
        INLINE_CORE_REQUIRED_EXPORTS,
      );
      if (inlineChoice.install) {
        const previous = getInlineCoreAdapterProvider();
        const installed = setInlineCoreAdapterProvider(inlineChoice.provider);
        inlineProviderPrevious = previous;
        inlineProviderInstalledValue = installed === undefined ? null : installed;
        inlineProviderInstalled = true;
      }
    }
    if (!valueProviderInstalled) {
      const valueChoice = resolveCoreAdapterProviderOption(
        options.valueCore,
        coreBinding,
        VALUE_CORE_REQUIRED_EXPORTS,
      );
      if (valueChoice.install) {
        const previous = getValueCoreAdapterProvider();
        const installed = setValueCoreAdapterProvider(valueChoice.provider);
        valueProviderPrevious = previous;
        valueProviderInstalledValue = installed === undefined ? null : installed;
        valueProviderInstalled = true;
      }
    }
  }

  // M529/M541: bind the document selector-query core provider once the
  // document exists. The installed provider is one closure over a single stable
  // `{ exports, memory }` handle so the document adapter cache (`source`
  // identity) and the LIFO restore guard (`doc.getQueryCoreProvider() ===
  // installed`) both hold across calls.
  function bindCoreAdapterQueryProvider(coreBinding) {
    if (queryProviderInstalled) return;
    const queryChoice = resolveQueryCoreProviderOption(
      options.queryCore,
      coreBinding,
      QUERY_CORE_REQUIRED_EXPORTS,
    );
    if (queryChoice.install && doc && typeof doc.setQueryCoreProvider === 'function') {
      const chosen = queryChoice.provider;
      const readProvider = () => (typeof doc.getQueryCoreProvider === 'function'
        ? doc.getQueryCoreProvider()
        : (doc._queryCoreProvider ?? null));
      const previous = readProvider();
      let installed;
      if (typeof chosen === 'function') {
        doc.setQueryCoreProvider(chosen);
        installed = chosen;
      } else {
        // One stable `{ exports, memory }` handle per assembly: the document
        // adapter cache keys on source identity and the LIFO guard compares
        // the provider function identity.
        const stableCoreHandle = { exports: chosen.exports, memory: chosen.memory };
        const provider = () => stableCoreHandle;
        doc.setQueryCoreProvider(provider);
        installed = provider;
      }
      queryProviderPrevious = previous;
      queryProviderInstalledValue = installed;
      queryProviderInstalled = true;
    }
  }

  function runCoreAdapterProviderBinding(bind) {
    try {
      bind();
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAir1RuntimeAssembly: invalid inlineCore/valueCore/queryCore adapter binding: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  // Host font registration / image decode state. `pending` holds runtime frames; `failed` fails
  // frames closed with diagnostics instead of drawing with unloaded resources.
  let fontState = 'none';
  let fontError = null;
  let imagesState = 'none';
  let imageError = null;
  let svgState = 'none';
  let svgError = null;
  let layoutState = 'none';
  let layoutError = null;
  function assertLayoutReadyForFrame() {
    if (layoutState === 'failed') {
      throw layoutError || airAssemblyError(AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED, 'layout kernel wasm load failed');
    }
    if (layoutState === 'pending') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.LAYOUT_WASM_NOT_READY,
        'createAir1RuntimeAssembly: layout kernel wasm load is still pending',
      );
    }
  }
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
  function assertSvgReadyForFrame() {
    if (svgState === 'failed') {
      throw svgError || airAssemblyError(AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED, 'inline svg decoding failed');
    }
    if (svgState === 'pending') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SVG_NOT_READY,
        'createAir1RuntimeAssembly: inline svg resources are still pending',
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
      pseudoDescriptorEpoch += 1;
      return;
    }
    if (pseudoElementsPublished || Object.prototype.hasOwnProperty.call(runtimeDeps, 'pseudoElements')) {
      delete runtimeDeps.pseudoElements;
      pseudoElementsPublished = false;
      pseudoDescriptorEpoch += 1;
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
    pseudoDescriptorEpoch += 1;
    runtimeDeps = null;
  }

  // M1417: render-plan provider version token consumed by air-runtime's clean
  // render-only plan cache (`deps.getRenderPlanProviderVersion`). The token is a
  // comparable primitive that changes whenever any input of the assembly-owned
  // providers (`boxExtrasOf`, `backgroundLayersOf`, `pseudoBackgroundLayersOf`,
  // `pseudoBoxExtrasOf`, `pseudoElements`) or the resolver side tables can change:
  //   - `styleResolver.generation`: `setRules`, `invalidate`, `invalidateAll` and
  //     resolve-context changes (viewport/media/pseudo fingerprint, object-form
  //     media mutation);
  //   - `styleResolver._pseudoEpoch`: `invalidatePseudoState` (hover/active epoch);
  //   - `styleResolver.stats.recomputedCount`: every element/pseudo cache-miss
  //     recompute — class/style/attr changes via `resolveDirty`, pseudo-state changes
  //     via `resolveNode`/`resolvePseudo` (including air-input / getComputedStyle
  //     on-demand node resolution), and on-demand recovery refreshes;
  //   - `_cache` / `_pseudoCache` sizes: dropped or cleared entries (private
  //     invalidation paths and recovery refreshes);
  //   - `pseudoDescriptorEpoch`: `syncPseudoElements` publish/clear of descriptors;
  //   - `doc.dirtyPendingCount`: unflushed DOM mutations when a runtime frame is
  //     invoked without the assembly handle's `flushDirtyBatch`.
  // It is never constant: any of those sources moving changes the token, and an
  // unreadable resolver returns `null` so the runtime keeps the conservative
  // rebuild path.
  function renderPlanProviderVersion() {
    const resolver = styleResolver;
    let generation = 0;
    let pseudoEpoch = 0;
    let recomputed = 0;
    let cacheSize = 0;
    let pseudoCacheSize = 0;
    try {
      if (resolver && typeof resolver === 'object') {
        if (typeof resolver.generation === 'number' && Number.isFinite(resolver.generation)) {
          generation = resolver.generation;
        }
        if (typeof resolver._pseudoEpoch === 'number' && Number.isFinite(resolver._pseudoEpoch)) {
          pseudoEpoch = resolver._pseudoEpoch;
        }
        const stats = resolver.stats;
        if (stats && typeof stats.recomputedCount === 'number' && Number.isFinite(stats.recomputedCount)) {
          recomputed = stats.recomputedCount;
        }
        if (resolver._cache && typeof resolver._cache.size === 'number') {
          cacheSize = resolver._cache.size;
        }
        if (resolver._pseudoCache && typeof resolver._pseudoCache.size === 'number') {
          pseudoCacheSize = resolver._pseudoCache.size;
        }
      }
    } catch (_providerVersionReadError) {
      return null;
    }
    let docPending = 0;
    try {
      if (doc && typeof doc.dirtyPendingCount === 'number' && Number.isFinite(doc.dirtyPendingCount)) {
        docPending = doc.dirtyPendingCount;
      }
    } catch (_docPendingReadError) {
      return null;
    }
    return `rpv1:${generation}:${pseudoEpoch}:${recomputed}:${cacheSize}:${pseudoCacheSize}:${pseudoDescriptorEpoch}:${docPending}`;
  }

  try {
    // M541: resolve the unified-core binding and install the module-level
    // inline/value core adapter providers before the document HTML is parsed,
    // so inline `style="..."` attribute parsing during buildDocumentFromHtml
    // routes through the bound core kernel. Both option reads are pure and
    // have no dependency on `doc`; the outer catch rolls the install back if
    // any later construction step throws.
    const userLayoutOptions = isPlainObject(options.layoutOptions) ? options.layoutOptions : {};
    // M132: forward an injected unified-core layout binding (M113 aliases:
    // unifiedCore/layoutCore/core, layoutExports/layoutInstance, layoutMemory/...)
    // from top-level options or layoutOptions with fail-closed conflict checks.
    // M260: the same validated unified-core binding feeds the kernel style
    // resolver when it advertises the STYLE namespace.
    const layoutCoreResolution = resolveAssemblyLayoutCoreOptions(options, userLayoutOptions);
    const layoutCoreBinding = layoutCoreResolution.binding;
    runCoreAdapterProviderBinding(() => bindCoreAdapterModuleProviders(layoutCoreBinding));

    doc = providedDoc || buildDocumentFromHtml(html);
    const root = doc.documentElement || doc.body || doc;

    // With a caller-owned document (`options.doc`), `<style>` elements remain
    // in the live DOM; their texts are never compiled at runtime. Precompiled
    // rules (`options.precompiledRules`, APR1 bytes or a decoded table) are the
    // only static rule source: the decoded AST rules feed `setRules` directly.
    // Live DOM / class / inline-style mutations keep resolving incrementally on
    // the same resolver.
    const compiled = {
      rules: precompiledTable.rules,
      keyframes: [],
      imports: [],
      stats: {
        sourceCount: 0,
        ruleCount: precompiledTable.rules.length,
        keyframesCount: 0,
        skippedRules: 0,
        skippedSelectors: [],
        parseErrors: [],
      },
    };
    // M915: keep the winning clip-path declaration of every compiled rule for
    // extras recovery (forms the resolver cascade rejects never reach the
    // computed entry); recovery re-parses with clip-path.mjs at extras time.
    recoveredClipRules = [];
    recoveredPseudoClipRules = [];
    recoveredBackdropRules = [];
    recoveredPseudoBackdropRules = [];
    recoveredFilterRules = [];
    recoveredPseudoFilterRules = [];
    for (const rule of compiled.rules || []) {
      try {
        let winning = null;
        let winningBackdrop = null;
        let winningFilter = null;
        for (const decl of rule.declarations || []) {
          if (!decl || typeof decl.prop !== 'string' || typeof decl.value !== 'string' || !decl.value.trim()) continue;
          const propName = decl.prop.trim().toLowerCase();
          if (propName === 'clip-path') winning = decl.value.trim();
          else if (propName === 'backdrop-filter' || propName === '-webkit-backdrop-filter') {
            winningBackdrop = decl.value.trim();
          } else if (propName === 'filter') {
            winningFilter = decl.value.trim();
          }
        }
        const selectorText = ruleSelectorTextOf(rule);
        const pseudoRecovery = isPseudoElementRecoveryRule(rule, selectorText);
        if (winning !== null) {
          const item = { selector: rule.selector, value: winning, media: rule.media };
          if (pseudoRecovery) recoveredPseudoClipRules.push(item);
          else recoveredClipRules.push(item);
        }
        if (winningBackdrop !== null) {
          const item = { selector: rule.selector, value: winningBackdrop, media: rule.media };
          if (pseudoRecovery) recoveredPseudoBackdropRules.push(item);
          else recoveredBackdropRules.push(item);
        }
        if (winningFilter !== null) {
          const item = { selector: rule.selector, value: winningFilter, media: rule.media };
          if (pseudoRecovery) recoveredPseudoFilterRules.push(item);
          else recoveredFilterRules.push(item);
        }
      } catch { /* skip hostile rule records */ }
    }
    cssStats = {
      sourceCount: 0,
      ruleCount: compiled.stats.ruleCount,
      keyframesCount: compiled.stats.keyframesCount || 0,
      skippedRules: compiled.stats.skippedRules,
      skippedSelectors: compiled.stats.skippedSelectors,
      parseErrors: compiled.stats.parseErrors,
      precompiled: true,
      precompiledDiagnosticsCount: Array.isArray(precompiledTable.diagnostics)
        ? precompiledTable.diagnostics.length
        : 0,
    };

    const resolverDefaultFontSize = isPlainObject(options.resolverOptions) && Number(options.resolverOptions.defaultFontSize) > 0
      ? Number(options.resolverOptions.defaultFontSize)
      : 16;
    let hookResolver = null;
    // M508: kernel is the only production style resolver; the legacy explicit
    // 'js' StyleResolver branch is retired (normalizeStyleKernelModeOption
    // rejects it fail-closed).
    const kernelRulesBytes = normalizeStyleKernelRulesBytes(options.precompiledRules);
    if (kernelRulesBytes === null) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
        "createAir1RuntimeAssembly: options.styleKernelMode: 'kernel' requires options.precompiledRules as APR1 v1 bytes (decoded rule tables have no runtime encoder; pass the baked rules.apr1 bytes)",
      );
    }
    const kernelBindingOptions = resolveStyleKernelBindingOptions(styleKernelOptions, layoutCoreResolution);
    if (kernelBindingOptions === null) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        "createAir1RuntimeAssembly: options.styleKernelMode: 'kernel' requires a style kernel binding: a unified core advertising the STYLE capability (unifiedCore/layoutCore/core) or options.styleKernel (core/exports/memory/wasmBytes/wasmModule/bridge/adapter); no JS fallback is provided",
      );
    }
    // M540: the JS StyleResolver content delegate is retired. The unified core
    // (dist-v5) links the kernel content-info slice (air_style_content_*), so
    // `getPseudoContent` resolves SCT1 content rows from the style kernel
    // facade directly and the assembly constructs no JS resolver at all.
    try {
      kernelStyleFacade = createStyleKernelResolver({
        ...kernelBindingOptions,
        precompiledRules: kernelRulesBytes,
        defaultFontSize: resolverDefaultFontSize,
      });
    } catch (err) {
      const kernelErrorCode = err && err.code === STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID
        ? AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID
        : AIR_ASSEMBLY_ERROR.INVALID_OPTIONS;
      throw airAssemblyError(
        kernelErrorCode,
        `createAir1RuntimeAssembly: kernel style mode failed to start the style kernel resolver: ${errorMessage(err)}`,
        {
          cause: err,
          kernelCode: err && err.code !== undefined ? err.code : null,
        },
      );
    }
    styleResolver = createStyleKernelResolverView(kernelStyleFacade);
    runtimeStyleResolver = withSeededKernelSideTablePools(styleResolver);
    // M347 (W3.5 S3): the layout hooks are v2-native through the M309
    // facade getters (getStyleRecordV2 / getStyleRecordV2SideTables /
    // getGridStyle / getMarginAuto / getTextStyle / getFlexStyle /
    // getAspectRatio / ...), so they need no v1 `resolveNode` record. The
    // view keeps `resolveNode` omitted: `svg-resources` style resolution and
    // the layout-options fallbacks that still read v1 80-word slots from
    // `resolveNode` results then take their fail-soft "unavailable" paths
    // instead of misreading a 128-word v2 row as a v1 record.
    hookResolver = withSeededKernelSideTablePools(
      createStyleKernelResolverView(kernelStyleFacade, { omit: ['resolveNode'] }),
    );

    layoutHooks = createResolverLayoutHooks(hookResolver, { viewport: initialViewport });
    const layoutEngineOptions = layoutCoreResolution.layoutEngineOptions;
    // Margin-auto may stay an engine-level default (it has no per-call suppression semantics);
    // pseudo hooks must not (see the note at createLayoutEngine below).
    if (typeof layoutEngineOptions.getMarginAuto !== 'function' && typeof layoutHooks.getMarginAuto === 'function') {
      layoutEngineOptions.getMarginAuto = (node) => layoutHooks.getMarginAuto(node, resolvedViewport);
    }
    // M947: transform side tables are injected per call in wrappedLayoutTreeCall
    // because air-layout's createLayoutEngine forwards only a fixed list of
    // engine-level options into createJsLayout (not sideTables/getSideTables).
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
      assertLayoutReadyForFrame();
      assertFontReadyForFrame();
      assertImagesReadyForFrame();
      assertSvgReadyForFrame();
      const pseudoEnabled = resolverHasPseudoRules(styleResolver);
      const callContext = buildLayoutCallContext(ctx, layoutHooks, userLayoutOptions, initialViewport, {
        pseudoEnabled,
      });
      // M192: FontAsset bytes from the assembly font engine register with the Rust
      // layout kernel for direct layoutEngine.layoutTree calls too (runtime passes
      // the same sources per call; explicit caller/layoutOptions sources always win).
      if (userLayoutOptions.fontAssets !== undefined || userLayoutOptions.fontAsset !== undefined) {
        callContext.fontAssets = userLayoutOptions.fontAssets !== undefined
          ? userLayoutOptions.fontAssets
          : userLayoutOptions.fontAsset;
      } else if (callContext.fontAssets === undefined && callContext.fontAsset === undefined
        && typeof callContext.getFontAssets !== 'function'
        && fontEngine && typeof fontEngine.getFontAssetSources === 'function') {
        const fontAssetSources = fontEngine.getFontAssetSources();
        if (fontAssetSources && fontAssetSources.length > 0) callContext.fontAssets = fontAssetSources;
      }
      // M947: supply resolver transform side tables on every direct layoutTree
      // call so `TRANSFORM_REF` percentage records resolve (`resolvedTransform`).
      // Per-call `sideTables` / `getSideTables` win over `options.layoutOptions`,
      // which win over the resolver default; partial caller side tables still
      // inherit the resolver's `transforms` table rather than hiding it.
      try {
        if (callContext.sideTables === undefined && typeof callContext.getSideTables !== 'function') {
          if (typeof userLayoutOptions.getSideTables === 'function') {
            const userGet = userLayoutOptions.getSideTables;
            callContext.getSideTables = () => withResolverTransformTable(userGet(), styleResolver);
          } else if (userLayoutOptions.sideTables !== undefined) {
            const userTables = typeof userLayoutOptions.sideTables === 'function'
              ? userLayoutOptions.sideTables()
              : userLayoutOptions.sideTables;
            callContext.sideTables = withResolverTransformTable(userTables, styleResolver);
          } else {
            callContext.getSideTables = () => resolverSideTablesView(styleResolver);
          }
        } else if (callContext.sideTables && typeof callContext.sideTables === 'object') {
          callContext.sideTables = withResolverTransformTable(callContext.sideTables, styleResolver);
        } else if (typeof callContext.getSideTables === 'function') {
          // Per-call getSideTables without a `transforms` table still inherits it.
          const callerGet = callContext.getSideTables;
          callContext.getSideTables = (...args) => withResolverTransformTable(callerGet(...args), styleResolver);
        }
      } catch (_sideTableWiringError) {
        // Leave hostile caller hooks untouched; layout handles them fail-soft.
      }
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

    // M132: when no explicit shaper/shaperWasmBytes is supplied, a unified-core
    // binding advertising the FONT namespace feeds createFontShaper({ exports })
    // in the font engine (same shared-core exports + memory). Explicit shaper
    // inputs always win (handled inside createAssemblyFontEngine).
    const layoutCoreCapabilities = layoutCoreBinding && typeof layoutCoreBinding.capabilities === 'number'
      ? layoutCoreBinding.capabilities
      : null;
    // M450/M540 GEOM-1: the unified core's render abi-v8 clip-path slice
    // (dist-v5 CAP_RENDER_GEOM_CLIP: air_render_set_clip_refbox +
    // air_render_clip_refbox_stride_u32, air_render_abi_version() === 3) feeds
    // the clip-path kernel adapter installed by clip-path.mjs. Feature
    // detection lives in configureClipPathKernel: a core whose abi-v8 surface
    // is genuinely absent returns null (no kernel installed). A thrown
    // configuration failure fails closed with a typed AirAssemblyError instead
    // of being swallowed into a silent JS clip oracle. The previous module
    // adapter is restored on dispose()/rollback (LIFO guard).
    if (layoutCoreBinding !== null) {
      const previousClipKernel = typeof getClipPathKernel === 'function' ? getClipPathKernel() : null;
      let clipKernelAdapter = null;
      try {
        clipKernelAdapter = configureClipPathKernel({
          exports: layoutCoreBinding.exports,
          memory: layoutCoreBinding.memory,
        });
      } catch (clipKernelError) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
          `createAir1RuntimeAssembly: clip-path kernel configuration failed: ${errorMessage(clipKernelError)}`,
          { cause: clipKernelError },
        );
      }
      installedClipPathKernel = clipKernelAdapter;
      installedClipPathKernelPrevious = previousClipKernel;
      clipPathKernelConfigured = true;
    }
    const fontCoreExports = layoutCoreBinding !== null
      && layoutCoreCapabilities !== null
      && (layoutCoreCapabilities & LAYOUT_CORE_CAP_FONT) !== 0
      ? bindLayoutExportsMemory(layoutCoreBinding.exports, layoutCoreBinding.memory)
      : null;
    fontEngine = createAssemblyFontEngine({
      shaperWasmBytes: options.shaperWasmBytes,
      shaper: options.shaper,
      shaperExports: fontCoreExports,
      fontBytes: options.fontBytes,
      fontFaces: options.fontFaces,
      fontFamilies: options.fontFamilies,
      fontFamily: options.fontFamily,
      defaultFontSizePx: options.defaultFontSizePx,
      defaultFontWeight: options.defaultFontWeight,
      defaultFontStyle: options.defaultFontStyle,
      faceIndex: options.faceIndex,
      fontAsset: options.fontAsset,
      fontAssets: options.fontAssets,
      fontAssetFamily: options.fontAssetFamily,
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
    // M821: an `<svg>` with no determinable raster size (no viewBox /
    // width / height attributes) cannot decode; the registry entry fails
    // closed at ensure time, which would fail every frame of a host that
    // only paints the element's CSS box (the pre-M821 legacy walk). Such
    // svgs keep the legacy walk: only register when at least one inline
    // svg in the doc carries a determinable size. Explicit
    // `options.svgResources: true` opts into the strict path regardless.
    const svgWiringEffective = svgWiringEnabled && (options.svgResources === true || docHasSizedInlineSvg(doc));
    // M821: inline-svg registry over the assembly doc. Created after the
    // texture pipeline exists so decoded entries upload eagerly; the merged
    // map (when active) becomes the runtime resourceMap and carries the
    // `svgResourceOf` bridge the render plan consumes. Caller resourceMap
    // entries win over ready svg entries inside the loader merge.
    const bootSvgMap = svgWiringEffective
      ? createAssemblySvgResources({
        doc,
        styleResolver: hookResolver,
        texturePipeline,
        resourceMap: imageResources.active ? imageResources.resourceMap : options.resourceMap,
        decodeImage: typeof options.decodeImage === 'function'
          ? options.decodeImage
          : (typeof effectivePlatform.decodeImage === 'function' ? (input) => effectivePlatform.decodeImage(input) : null),
        svgOptions,
        viewport: initialViewport,
      })
      : null;
    svgResources = bootSvgMap && bootSvgMap.active ? bootSvgMap : null;
    if (svgResources && svgResources.getStats().requested > 0) svgState = 'pending';
    const effectiveResourceMap = svgResources
      ? svgResources.resourceMap
      : (imageResources.active ? imageResources.resourceMap : options.resourceMap);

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
    // M854: wrap the renderer draw boundary so resolved background geometry
    // (size/position/repeat/origin/clip) retiles paintable layers and conic
    // layers carry renderable procedural params in the plan mirror. The
    // runtime packs instances from `planArg.items` after this hook returns,
    // so a retiled plan handed here is what actually draws; when nothing
    // changed the original argument passes through untouched.
    //
    // The instance buffer is repacked here from the retiled items: the
    // packed argument was built from the pre-retile plan, so drawing it
    // verbatim would replay the old full-box quads. Repacking reuses the
    // same target buffer when it fits (growing a fresh one otherwise,
    // mirroring the runtime's backdrop-segment scratch handling).
    function recordBackgroundMirror(plan) {
      try {
        lastBackgroundMirror = plan && Array.isArray(plan.backgroundLayers) ? plan.backgroundLayers : [];
      } catch {
        lastBackgroundMirror = [];
      }
    }
    if (renderer && typeof renderer.drawPlan === 'function') {
      const baseDrawPlan = renderer.drawPlan.bind(renderer);
      const naturalSizeFromMap = (url) => {
        const map = options.resourceMap;
        if (!map || typeof map !== 'object') return null;
        let entry;
        try {
          if (map instanceof Map) entry = map.get(url);
          else if (Object.prototype.hasOwnProperty.call(map, url)) entry = map[url];
          else if (map.bySrc && typeof map.bySrc === 'object') entry = map.bySrc[url];
        } catch {
          return null;
        }
        if (!entry || typeof entry !== 'object') return null;
        const width = typeof entry.width === 'number' && Number.isFinite(entry.width) && entry.width > 0 ? entry.width : null;
        const height = typeof entry.height === 'number' && Number.isFinite(entry.height) && entry.height > 0 ? entry.height : null;
        return width !== null && height !== null ? { width, height } : null;
      };
      renderer.drawPlan = (planArg, packedArg, ctxArg) => {
        let drawPlan = planArg;
        let drawPacked = packedArg;
        try {
          // M460: prefer the kernel abi-v10 bg-geometry rows when the draw
          // view carries them (render-plan-core dist-v5); the JS oracle
          // re-derive stays the fallback when rows are absent or rejected.
          const kernelBgRows = Boolean(planArg && Array.isArray(planArg.bgGeometry) && planArg.bgGeometry.length > 0);
          if (kernelBgRows || backgroundInfoByKey.size > 0) {
            const ctxSegment = ctxArg && typeof ctxArg === 'object' ? ctxArg.segmentIndex : undefined;
            const isSegment = ctxSegment !== undefined && ctxSegment !== null;
            // Backdrop-segment draws replay cumulative packs built by the
            // runtime before this hook; retile there would desync offsets.
            // Segment frames keep the legacy full-box paint (iterative
            // follow-up), non-segment frames retile below.
            if (!isSegment) {
              let applied;
              if (kernelBgRows) {
                const kernelApplied = applyKernelBackgroundGeometryToPlan(planArg, {
                  infoByKey: backgroundInfoByKey,
                });
                if (kernelApplied.invalid || kernelApplied.fallback) {
                  applied = backgroundInfoByKey.size > 0
                    ? applyBackgroundGeometryToPlan(planArg, backgroundInfoByKey, { naturalSizeOf: naturalSizeFromMap })
                    : { changed: false, plan: planArg };
                } else {
                  applied = kernelApplied;
                }
              } else {
                applied = applyBackgroundGeometryToPlan(planArg, backgroundInfoByKey, {
                  naturalSizeOf: naturalSizeFromMap,
                });
              }
              if (applied.changed && packedArg && packedArg.buffer instanceof Float32Array) {
                // Repack the retiled items into the caller's instance
                // buffer when it fits (the runtime reads count/instances
                // from the draw input built from this packed record), and
                // keep that packed record's counts consistent so the
                // runtime draw assertion sees the retiled frame (an
                // empty-tile frame legitimately draws 0 instances).
                const repacked = packRenderPlan(applied.plan, {
                  target: packedArg.buffer.length >= applied.plan.itemCount * 40 ? packedArg.buffer : undefined,
                });
                drawPlan = applied.plan;
                drawPacked = repacked;
                try {
                  packedArg.buffer = repacked.buffer;
                  packedArg.instanceCount = repacked.instanceCount;
                  packedArg.floatLength = repacked.floatLength;
                  packedArg.byteLength = repacked.byteLength;
                } catch {
                  // Best-effort record sync; draw still uses repacked.
                }
                drawPlan = {
                  ...drawPlan,
                  instances: repacked.buffer,
                  count: repacked.instanceCount,
                  instanceCount: repacked.instanceCount,
                  strideFloats: repacked.strideFloats,
                  packed: repacked,
                  meta: drawPlan.items,
                };
                recordBackgroundMirror(drawPlan);
              } else if (applied.changed) {
                drawPlan = applied.plan;
                recordBackgroundMirror(drawPlan);
              }
            }
          }
        } catch {
          drawPlan = planArg;
          drawPacked = packedArg;
        }
        return baseDrawPlan(drawPlan, drawPacked, ctxArg);
      };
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
    // S5-7d: the layout engine runs on the unified core only. With no unified
    // core binding and no explicit layout source, the assembly fails closed on
    // `ready` with LAYOUT_WASM_FAILED; no standalone layout dist is fetched.
    const hasDefaultLayoutSource = hasDefaultLayoutWasmSource();
    const layoutSourceMissing = !hasDefaultLayoutSource
      && !layoutCoreResolution.hasExplicitLayoutSource;
    let fontGatePending = fontState === 'pending';
    let imageGatePending = imagesState === 'pending';
    let svgGatePending = svgState === 'pending';
    if (layoutSourceMissing) {
      layoutState = 'failed';
      layoutError = airAssemblyError(
        AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED,
        'createAir1RuntimeAssembly: no layout wasm source: pass a unified-core binding (unifiedCore/layoutCore/layoutExports) or explicit layoutWasmBytes/layoutWasmModule/layoutWasmInstance/layoutExports; the standalone layout kernel fetch path is retired',
      );
    }
    const gatingEnabled = fontGatePending || imageGatePending || svgGatePending;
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
      if (fontGatePending || imageGatePending || svgGatePending) return;
      releaseFrameGate();
    }

    // M854: collect per-node background geometry + conic procedural params
    // alongside the layer providers below; the renderer draw-boundary
    // wrapper (installed above) consumes this map once per frame.
    function collectBackgroundInfo(node, pseudo, layers) {
      try {
        if (!node || typeof node !== 'object' || !Array.isArray(layers) || layers.length === 0) return;
        const nodeId = node.nodeId;
        if (!Number.isInteger(nodeId)) return;
        const key = `${nodeId}|${pseudo || ''}`;
        let conic = null;
        for (let i = 0; i < layers.length; i += 1) {
          const layer = layers[i];
          if (!layer || typeof layer !== 'object' || layer.type !== 'gradient') continue;
          const gradient = layer.gradient;
          if (!gradient || typeof gradient !== 'object') continue;
          if (gradient.type === 'conic' || gradient.kind === 'conic' || gradient.gradientType === 'conic') {
            const params = conicProceduralParams(gradient);
            if (params) {
              if (conic === null) conic = new Map();
              conic.set(i, params);
            }
          }
        }
        const viewport = resolvedViewport && typeof resolvedViewport === 'object'
          ? resolvedViewport
          : initialViewport;
        const geometry = backgroundGeometryForNode(styleResolver, node, pseudo || undefined, {
          layerCount: layers.length,
          viewport,
        });
        if (!conic && !geometry) return;
        backgroundInfoByKey.set(key, { geometry, conic, viewport });
      } catch {
        // Background info is an additive paint refinement; never fail a frame.
      }
    }
    // The runtime receives the resolver directly: full CSS family lists are preserved by
    // air-runtime's own list parsing, getBoxExtras feeds the box-extras bridge with per-frame
    // caching, and the live intern side tables are exposed through getSideTables.
    const deps = {
      styleResolver: runtimeStyleResolver || styleResolver,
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
    // M132/M259: render-plan kernel sources (M114 runtime deps).
    // Runtime does not import the render-plan core adapter; the raw unified-core
    // binding is handed to runtime when the core advertises the RENDER namespace.
    // Pre-resolved `renderPlanCore` / `renderPlanKernel` pass through directly.
    if (options.renderPlanKernel !== undefined) deps.renderPlanKernel = options.renderPlanKernel;
    if (options.renderPlanCore !== undefined) deps.renderPlanCore = options.renderPlanCore;
    // M266/M387: forward the M259 render-plan mode. The normalized default
    // (kernel) is always forwarded so the runtime receives the default kernel
    // mode and the RENDER-capable unifiedCore forwarding below activates when
    // the option was omitted.
    deps.renderPlanMode = renderPlanMode;
    // A host-supplied pre-resolved core is itself a runtime kernel source (null
    // is treated as absent, matching runtime's dep read); it wins over forwarding
    // the raw unifiedCore binding, which would otherwise combine two sources and
    // fail runtime deps validation.
    const hasPreResolvedRenderPlanCore = (options.renderPlanCore !== undefined && options.renderPlanCore !== null)
      || (options.renderPlanKernel !== undefined && options.renderPlanKernel !== null);
    // M259/M266: in kernel mode the runtime resolves the core adapter from
    // deps.renderPlanCore / renderPlanKernel / unifiedCore directly, so a
    // RENDER-capable unifiedCore forwards whenever no pre-resolved core source
    // is supplied.
    const forwardUnifiedCoreAsRenderPlanSource = renderPlanMode === RENDER_PLAN_MODE_KERNEL
      && !hasPreResolvedRenderPlanCore;
    if (layoutCoreBinding !== null
      && layoutCoreCapabilities !== null
      && (layoutCoreCapabilities & LAYOUT_CORE_CAP_RENDER) !== 0
      && forwardUnifiedCoreAsRenderPlanSource) {
      deps.unifiedCore = layoutCoreBinding.sourceValue;
    }
    if (typeof styleResolver.getBoxExtras === 'function') {
      // M724: box extras can carry a backgroundLayers list that the render
      // plan consumes ahead of the getBackgroundLayers provider, so run the
      // same conic paint guard over extras records as over layer providers.
      // M974: box-extras layer lists are collected for the draw-boundary
      // conic conversion too (the runtime reads them ahead of the
      // getBackgroundLayers provider, so conic params collected only there
      // never reached box-extras conic layers).
      const collectExtrasBackgroundInfo = (node, pseudo, extras) => {
        try {
          if (!extras || typeof extras !== 'object') return;
          const layersRead = extras.backgroundLayers !== undefined && extras.backgroundLayers !== null
            ? extras.backgroundLayers : extras.background_layers;
          collectBackgroundInfo(node, pseudo || null, layersRead);
        } catch {
          // Additive paint refinement only; never fail a frame.
        }
      };
      deps.boxExtrasOf = (node) => {
        // M1002: backdrop recovery runs after clip recovery so a record
        // synthesized by either step keeps the other's field.
        const extras = adaptBackdropFilterExtrasForPaint(
          adaptClipPathExtrasForPaint(
            styleResolver.getBoxExtras(node),
            styleResolver,
            node,
            undefined,
            recoveredClipRules,
            recoveredPseudoClipRules,
            clipExtrasCaches,
          ),
          styleResolver,
          node,
          undefined,
          recoveredBackdropRules,
          recoveredPseudoBackdropRules,
          backdropExtrasCaches,
          resolvedViewport,
        );
        collectExtrasBackgroundInfo(node, null, extras);
        return adaptBoxExtrasForPaint(extras);
      };
    } else if (typeof styleResolver.getComputedBox === 'function' || typeof kernelStyleFacade === 'object') {
      // Kernel-only extras bridge (M562): the kernel resolver view omits
      // getBoxExtras, so derive the extras record from the kernel computed
      // box / v2 row and verify filter & backdrop-filter chains through the
      // bound value-core adapter (parseFilterList). Filter chains are attached
      // to the extras record only when the v2 row already carries that ref
      // word, so render-plan staging never sees a ref mismatch.
      const readKernelExtras = (node, pseudo) => {
        const isElement = node && typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
        if (!isElement) return null;
        let computedBox = null;
        if (typeof styleResolver.getComputedBox === 'function') {
          try {
            computedBox = styleResolver.getComputedBox(node, pseudo || undefined);
          } catch (err) {
            if (err instanceof ValueCoreAdapterError) throw err;
            computedBox = null;
          }
        }
        let row = null;
        if (typeof styleResolver.getStyleRecordV2 === 'function') {
          try {
            row = styleResolver.getStyleRecordV2(node, pseudo || undefined);
          } catch (err) {
            if (err instanceof ValueCoreAdapterError) throw err;
            row = null;
          }
        }
        const backdropOpts = backdropFilterOptsForEntry(null, resolvedViewport, styleResolver);
        const verifyFilterProp = (prop, existingChain, rowRefWord) => {
          const raw = rawFilterChainForNode(
            styleResolver, node, pseudo,
            prop === 'filter' ? recoveredFilterRules : recoveredBackdropRules,
            prop === 'filter' ? recoveredPseudoFilterRules : recoveredPseudoBackdropRules,
            resolvedViewport, prop,
          );
          if (raw === null) return Array.isArray(existingChain) ? existingChain : [];
          const parsed = parseBackdropFilterList(raw, backdropOpts);
          if (!Array.isArray(parsed) || parsed.length === 0) {
            return Array.isArray(existingChain) ? existingChain : [];
          }
          if (row && typeof row.length === 'number' && row.length >= 114 && (row[rowRefWord] >>> 0) === 0) {
            return Array.isArray(existingChain) ? existingChain : [];
          }
          return parsed;
        };
        const filterChain = verifyFilterProp('filter', computedBox && computedBox.filter, 112);
        const backdropChain = verifyFilterProp('backdrop-filter', computedBox && computedBox.backdropFilter, 113);
        if (computedBox && typeof computedBox === 'object') {
          return adaptBoxExtrasForPaint({ ...computedBox, filter: filterChain, backdropFilter: backdropChain });
        }
        if (filterChain.length === 0 && backdropChain.length === 0) return null;
        return {
          objectFit: 'fill',
          objectPosition: '50% 50%',
          clipPath: null,
          filter: filterChain,
          backdropFilter: backdropChain,
          fontVariantNumeric: ['normal'],
        };
      };
      deps.boxExtrasOf = (node) => readKernelExtras(node, null);
      deps.pseudoBoxExtrasOf = (node, pseudo) => readKernelExtras(node, pseudo);
    }
    if (
      typeof styleResolver.resolvePseudo === 'function'
      && typeof styleResolver.getPseudoContent === 'function'
      && typeof styleResolver.getBoxExtras === 'function'
    ) {
      deps.pseudoBoxExtrasOf = (node, pseudo) => {
        const extras = adaptBackdropFilterExtrasForPaint(
          adaptClipPathExtrasForPaint(
            styleResolver.getBoxExtras(node, pseudo),
            styleResolver,
            node,
            pseudo,
            recoveredClipRules,
            recoveredPseudoClipRules,
            clipExtrasCaches,
          ),
          styleResolver,
          node,
          pseudo,
          recoveredBackdropRules,
          recoveredPseudoBackdropRules,
          backdropExtrasCaches,
          resolvedViewport,
        );
        try {
          if (extras && typeof extras === 'object') {
            const layersRead = extras.backgroundLayers !== undefined && extras.backgroundLayers !== null
              ? extras.backgroundLayers : extras.background_layers;
            collectBackgroundInfo(node, pseudo || null, layersRead);
          }
        } catch {
          // Additive paint refinement only; never fail a frame.
        }
        return adaptBoxExtrasForPaint(extras);
      };
    }
    if (typeof styleResolver.getBackgroundLayers === 'function') {
      // M709 (M685 G6 follow-up): the resolver exposes conic gradient layers as metadata, but
      // the frozen gradient record/shader only paint linear/radial kinds and would coerce conic
      // to linear. Adapt the layer lists at the runtime boundary so conic layers stay
      // metadata-only in the render plan while linear/radial/url layers pass through unchanged.
      deps.backgroundLayersOf = (node) => {
        const layers = styleResolver.getBackgroundLayers(node);
        collectBackgroundInfo(node, null, layers);
        return adaptBackgroundLayersForPaint(layers);
      };
      deps.pseudoBackgroundLayersOf = (node, pseudo) => {
        const layers = styleResolver.getBackgroundLayers(node, pseudo);
        collectBackgroundInfo(node, pseudo, layers);
        return adaptBackgroundLayersForPaint(layers);
      };
    }
    // M1417: let air-runtime's clean render-only plan cache reuse this
    // assembly-owned provider bundle while the resolver epoch token is unchanged.
    deps.getRenderPlanProviderVersion = renderPlanProviderVersion;
    deps.getSideTables = () => resolverSideTablesView(styleResolver);
    try {
      if (doc && doc._transformSideTables === undefined) {
        doc._transformSideTables = () => resolverSideTablesView(styleResolver);
        attachedDocTransformSideTables = true;
      }
    } catch (_docSideTablesError) {
      // Non-extensible document: runtime layout still receives getSideTables via deps.
    }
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
    // M821: explicit caller svg bridges always win over the assembly wiring.
    // air-runtime forwards only `deps.resourceMap` to `buildRenderPlan`, so the
    // bridge must ride on the map itself: the plan checks the map's own
    // `svgResourceOf` member before any registry-shaped input (the same slot
    // boot stamps). When the assembly wiring is active its merged map already
    // carries its bridge; caller bridges stamp over it on the effective map.
    if (!svgResources) {
      const callerBridge = typeof options.svgResourceOf === 'function'
        ? options.svgResourceOf
        : (typeof options.getSvgResource === 'function'
          ? options.getSvgResource
          : (options.svgRegistry && typeof options.svgRegistry.get === 'function'
            ? (node) => options.svgRegistry.get(node)
            : null));
      if (callerBridge && effectiveResourceMap
        && (typeof effectiveResourceMap === 'object' || typeof effectiveResourceMap === 'function')) {
        try {
          Object.defineProperty(effectiveResourceMap, 'svgResourceOf', {
            value: callerBridge,
            enumerable: false,
            configurable: true,
            writable: true,
          });
        } catch (_stampError) {
          // A frozen caller map keeps its own member (or stays bridge-less).
        }
      }
    } else if (typeof options.svgResourceOf === 'function'
      || typeof options.getSvgResource === 'function'
      || (options.svgRegistry && typeof options.svgRegistry.get === 'function')) {
      // Caller opted into assembly resources (`svgResources: true`) AND gave an
      // explicit bridge: the explicit bridge wins on the merged map.
      const callerBridge = typeof options.svgResourceOf === 'function'
        ? options.svgResourceOf
        : (typeof options.getSvgResource === 'function'
          ? options.getSvgResource
          : (node) => options.svgRegistry.get(node));
      try {
        Object.defineProperty(effectiveResourceMap, 'svgResourceOf', {
          value: callerBridge,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      } catch (_stampError) {
        // Best-effort; the assembly bridge stays in place.
      }
    }
    // Animation sampling (M656): forward a host-pinned clock origin and/or an
    // explicit keyframes provider to the runtime. The resolver registry fed
    // from CSS text stays the fallback (air-runtime resolves explicit deps
    // first, then `styleResolver.getKeyframes`), so absence changes nothing.
    if (options.animationStartMs !== undefined) deps.animationStartMs = options.animationStartMs;
    if (options.keyframesOf !== undefined) deps.keyframesOf = options.keyframesOf;
    if (options.getKeyframes !== undefined) deps.getKeyframes = options.getKeyframes;
    // M896: structured animation/transition record providers + autoplay flag.
    // Explicit deps win over the resolver methods in air-runtime; forwarding
    // undefined values would shadow the deps-before-resolver resolution, so
    // every forward stays conditional.
    if (options.animationStyleOf !== undefined) deps.animationStyleOf = options.animationStyleOf;
    if (options.getAnimationStyle !== undefined) deps.getAnimationStyle = options.getAnimationStyle;
    if (options.animationAutoPlay !== undefined) deps.animationAutoPlay = options.animationAutoPlay;
    // M896: transition registry. air-runtime needs a caller-owned registry
    // (stepped once per element/pseudo visit at the frame timestamp); the
    // assembly-owned default makes declared CSS transitions animate instead
    // of snapping. `false` disables sampling (no registry reaches the plan).
    if (transitionWiring) deps.transitionRegistry = transitionWiring.registry;
    if (options.transitionStartMs !== undefined) {
      deps.transitionStartMs = options.transitionStartMs;
    } else if (options.animationStartMs !== undefined) {
      // Same virtual-clock origin as animations unless the caller pins the
      // transition clock separately (both default to 0 in the sampler).
      deps.transitionStartMs = options.animationStartMs;
    }
    if (options.transitionStyleOf !== undefined) deps.transitionStyleOf = options.transitionStyleOf;
    if (options.getTransitionStyle !== undefined) deps.getTransitionStyle = options.getTransitionStyle;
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

    // M821: decode inline svg entries eagerly; frames hold (`svg-pending`)
    // until every pending entry settles. The frame-entry sync in svgResources
    // reconciles late-appearing/mutated svgs on later frames.
    const svgPromise = svgResources && svgState === 'pending'
      ? svgResources.load().then((result) => {
        if (disposed || (result && result.disposed)) {
          return { ok: false, disposed: true, error: null };
        }
        const failure = svgResources.failure();
        if (failure || (result && result.error > 0)) {
          svgState = 'failed';
          svgError = failure || airAssemblyError(
            AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
            'createAir1RuntimeAssembly: inline svg decode failed',
          );
          svgGatePending = false;
          maybeReleaseFrameGate();
          return { ok: false, error: svgError };
        }
        svgState = 'ready';
        svgGatePending = false;
        maybeReleaseFrameGate();
        try {
          runtime.handleDirty([{ node: root, mask: null }]);
        } catch (_dirtyError) {
          // Runtime is already dirty from init.
        }
        return { ok: true, error: null };
      }, (err) => {
        if (disposed) return { ok: false, disposed: true, error: null };
        svgState = 'failed';
        svgError = airAssemblyError(
          AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
          `createAir1RuntimeAssembly: inline svg decode failed: ${errorMessage(err)}`,
          { cause: err },
        );
        svgGatePending = false;
        maybeReleaseFrameGate();
        return { ok: false, error: svgError };
      })
      : null;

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

    const layoutWasmPromise = layoutSourceMissing
      ? Promise.resolve({ ok: false, loaded: false, url: null, error: layoutError })
      : Promise.resolve({ ok: true, loaded: false, url: null, error: null });
    const awaitsLayoutResult = layoutSourceMissing;

    const readyParts = [fontPromise];
    if (imagePromise) readyParts.push(imagePromise);
    if (svgPromise) readyParts.push(svgPromise);
    if (awaitsLayoutResult) readyParts.push(layoutWasmPromise);
    const combineReadyParts = (results) => {
      const fontResult = results[0];
      let cursor = 1;
      let imageResult = null;
      let svgResult = null;
      let layoutResult = null;
      if (imagePromise) { imageResult = results[cursor]; cursor += 1; }
      if (svgPromise) { svgResult = results[cursor]; cursor += 1; }
      if (awaitsLayoutResult) { layoutResult = results[cursor]; cursor += 1; }
      const combined = { ...fontResult };
      const parts = [fontResult];
      if (imagePromise) {
        combined.images = imageResult;
        parts.push(imageResult);
      }
      if (svgPromise) {
        combined.svg = svgResult;
        parts.push(svgResult);
      }
      if (awaitsLayoutResult) {
        combined.layoutWasm = layoutResult;
        parts.push(layoutResult);
      }
      combined.ok = parts.every((part) => Boolean(part && part.ok));
      const firstError = parts.find((part) => part && part.error);
      if (firstError) combined.error = firstError.error;
      if (parts.some((part) => part && part.disposed)) combined.disposed = true;
      return combined;
    };
    const readyPromise = readyParts.length === 1
      ? fontPromise
      : Promise.all(readyParts).then(combineReadyParts);

    let filterChainFaultNode = null;
    function verifyFilterChainsOutsideRuntimeGuard(dirtySeeds, fullPass) {
      if (!runtimeDeps || typeof runtimeDeps.boxExtrasOf !== 'function') return;
      const stack = [];
      if (filterChainFaultNode) stack.push(filterChainFaultNode);
      if (fullPass) {
        stack.push(root);
      } else {
        for (const entry of dirtySeeds) {
          const node = entry && typeof entry === 'object' && entry.node ? entry.node : entry;
          if (node && typeof node === 'object') stack.push(node);
        }
      }
      const seen = new Set();
      let guard = 0;
      try {
        while (stack.length > 0) {
          guard += 1;
          if (guard > 200000) break;
          const node = stack.pop();
          if (!node || typeof node !== 'object' || seen.has(node)) continue;
          seen.add(node);
          const tagName = typeof node.tagName === 'string' ? node.tagName : '';
          if (tagName.length > 0 && tagName[0] !== '#') {
            runtimeDeps.boxExtrasOf(node);
            if (node === filterChainFaultNode) filterChainFaultNode = null;
          }
          const kids = node.childNodes;
          if (kids && typeof kids.length === 'number') {
            for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
          }
        }
      } catch (error) {
        if (error instanceof ValueCoreAdapterError) {
          if (!filterChainFaultNode) filterChainFaultNode = root;
          throw error;
        }
      }
    }

    function renderFrame(timestamp) {
      if (disposed) return { rendered: false, reason: 'disposed' };
      // M1002 r2: new assembly frame generation bounds missing-entry refresh
      // resolves in deps.boxExtrasOf to one per node per frame.
      backdropExtrasCaches.frameGeneration = (backdropExtrasCaches.frameGeneration || 0) + 1;
      let pendingDirtySnapshot = [];
      try {
        if (Array.isArray(doc._dirtyRecords) && doc._dirtyRecords.length > 0) {
          pendingDirtySnapshot = doc._dirtyRecords.slice();
        }
      } catch (_dirtySnapshotError) {
        pendingDirtySnapshot = [];
      }
      const hadEverRendered = typeof runtime.getStats === 'function'
        ? (runtime.getStats().renderedFrames || 0) > 0
        : true;
      if (typeof doc.flushDirtyBatch === 'function' && doc.dirtyPendingCount > 0) {
        doc.flushDirtyBatch();
      }
      applyViewportChange(null);
      try {
        backgroundInfoByKey = new Map();
      } catch {
        // ignore
      }
      if (fontState === 'pending') {
        return { rendered: false, reason: 'font-pending', pending: true };
      }
      if (imagesState === 'pending') {
        return { rendered: false, reason: 'images-pending', pending: true };
      }
      // M562: air-runtime wraps readBoxExtras in a broad try/catch that returns
      // null (filter:none). Verify filter/backdrop-filter chains on dirty
      // subtrees (and the full tree on the first frame) outside runtime's
      // provider guard so unbound-adapter and kernel ValueCoreAdapterError
      // faults propagate typed to the caller instead of dropping to none.
      verifyFilterChainsOutsideRuntimeGuard(pendingDirtySnapshot, !hadEverRendered);
      if (svgResources) {
        // M821: reconcile newly appeared / mutated inline svgs on frame
        // entry; hold while their decodes are in flight.
        const synced = svgResources.sync();
        const failure = svgState === 'failed' ? svgError : svgResources.failure();
        if (failure) {
          svgState = 'failed';
          svgError = failure;
          return runtime.renderFrame(timestamp);
        }
        if (synced && synced.pending > 0) {
          if (svgState !== 'failed') svgState = 'pending';
          return { rendered: false, reason: 'svg-pending', pending: true };
        }
        if (svgState === 'pending' && synced && synced.pending === 0) {
          svgState = 'ready';
          svgGatePending = false;
        }
      } else if (svgState === 'pending') {
        return { rendered: false, reason: 'svg-pending', pending: true };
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

    function transitionStatsSummary() {
      if (!transitionWiring) {
        return {
          enabled: false,
          owned: false,
          size: 0,
          transitionStartMs: deps.transitionStartMs !== undefined ? deps.transitionStartMs : null,
        };
      }
      let size = 0;
      try {
        size = Number(transitionWiring.registry.size) || 0;
      } catch (_sizeError) {
        size = 0;
      }
      return {
        enabled: true,
        owned: transitionWiring.owned,
        size,
        transitionStartMs: deps.transitionStartMs !== undefined ? deps.transitionStartMs : null,
      };
    }

    function animationStatsSummary() {
      return {
        animationStartMs: options.animationStartMs !== undefined ? options.animationStartMs : null,
        transitionStartMs: deps.transitionStartMs !== undefined ? deps.transitionStartMs : null,
        animationAutoPlay: options.animationAutoPlay !== undefined ? options.animationAutoPlay : null,
        keyframesProvider: options.keyframesOf !== undefined || options.getKeyframes !== undefined
          ? 'explicit'
          : 'resolver',
        animationStyleProvider: options.animationStyleOf !== undefined || options.getAnimationStyle !== undefined
          ? 'explicit'
          : null,
        transitionStyleProvider: options.transitionStyleOf !== undefined || options.getTransitionStyle !== undefined
          ? 'explicit'
          : null,
      };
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
        svg: {
          state: svgState,
          ...(svgResources ? svgResources.getStats() : { requested: 0, loaded: 0, pending: 0, failed: 0, pages: [] }),
          error: svgError ? { code: svgError.code, message: svgError.message } : null,
        },
        textures: texturePipeline.getStats(),
        renderer: rendererStats,
        transitions: transitionStatsSummary(),
        animation: animationStatsSummary(),
      };
    }

    function dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      if (attachedDocTransformSideTables && doc) {
        try { delete doc._transformSideTables; } catch (_docCleanupError) { /* best effort */ }
        attachedDocTransformSideTables = false;
      }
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
      // M896: only the assembly-owned registry is cleared here; a caller-owned
      // registry keeps its state for reuse by the caller.
      try {
        if (transitionWiring && transitionWiring.owned
          && transitionWiring.registry && typeof transitionWiring.registry.clear === 'function') {
          transitionWiring.registry.clear();
        }
      } catch (_transitionError) {
        // Best-effort teardown of the assembly-owned transition registry.
      }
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
        if (svgResources && typeof svgResources.dispose === 'function') svgResources.dispose();
      } catch (_svgResourcesError) {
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
      if (kernelStyleFacade) {
        const toDispose = kernelStyleFacade;
        kernelStyleFacade = null;
        try { toDispose.dispose(); } catch (_styleKernelDisposeError) { /* best-effort teardown */ }
      }
      restoreClipPathKernel();
      restoreCoreAdapterProviders();
      return { disposed: true, alreadyDisposed: false };
    }

    // M529/M541: install the document selector-query core adapter provider
    // last, once the document exists and every fallible construction step has
    // succeeded (the module-level inline/value providers were installed before
    // the document HTML was parsed). The outer catch rolls it back if anything
    // below throws.
    runCoreAdapterProviderBinding(() => bindCoreAdapterQueryProvider(layoutCoreBinding));

    const handle = {
      version: AIR1_ASSEMBLY_VERSION,
      doc,
      root,
      runtime,
      styleResolver,
      styleKernelMode,
      styleKernelFacade: kernelStyleFacade,
      get clipPathKernel() {
        return installedClipPathKernel;
      },
      get renderPlanMode() {
        return runtime.renderPlanMode;
      },
      layoutEngine,
      fontEngine,
      shaper: fontEngine.shaper,
      atlas: fontEngine.atlas,
      renderer,
      textureManager: texturePipeline,
      svgResources,
      composite: runtimeComposite,
      // M896: effective transition registry (assembly-owned by default, the
      // explicit caller registry when one was passed, null when disabled)
      // plus the clean animation-provider surface boot consumers read.
      transitionRegistry: transitionWiring ? transitionWiring.registry : null,
      animation: {
        transitionRegistry: transitionWiring ? transitionWiring.registry : null,
        transitionOwned: transitionWiring ? transitionWiring.owned : false,
        keyframesOf: options.keyframesOf !== undefined ? options.keyframesOf : null,
        getKeyframes: options.getKeyframes !== undefined ? options.getKeyframes : null,
        animationStyleOf: options.animationStyleOf !== undefined ? options.animationStyleOf : null,
        getAnimationStyle: options.getAnimationStyle !== undefined ? options.getAnimationStyle : null,
        transitionStyleOf: options.transitionStyleOf !== undefined ? options.transitionStyleOf : null,
        getTransitionStyle: options.getTransitionStyle !== undefined ? options.getTransitionStyle : null,
        animationStartMs: options.animationStartMs !== undefined ? options.animationStartMs : null,
        transitionStartMs: deps.transitionStartMs !== undefined ? deps.transitionStartMs : null,
        animationAutoPlay: options.animationAutoPlay !== undefined ? options.animationAutoPlay : null,
      },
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
      get svgState() {
        return svgState;
      },
      get svgError() {
        return svgError;
      },
      renderFrame,
      flushDirty,
      diagnostics,
      getStats,
      getViewport: viewportNow,
      getBackgroundMirror: () => lastBackgroundMirror,
      dispose,
    };
    return handle;
  } catch (err) {
    if (attachedDocTransformSideTables && doc) {
      try { delete doc._transformSideTables; } catch (_docCleanupError) { /* best effort */ }
      attachedDocTransformSideTables = false;
    }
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
      if (transitionWiring && transitionWiring.owned
        && transitionWiring.registry && typeof transitionWiring.registry.clear === 'function') {
        transitionWiring.registry.clear();
      }
    } catch (_transitionError) {
      // Best-effort rollback of the assembly-owned transition registry.
    }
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
      if (svgResources && typeof svgResources.dispose === 'function') svgResources.dispose();
    } catch (_svgResourcesError) {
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
    if (kernelStyleFacade) {
      const toDispose = kernelStyleFacade;
      kernelStyleFacade = null;
      try { toDispose.dispose(); } catch (_styleKernelDisposeError) { /* best-effort rollback */ }
    }
    restoreClipPathKernel();
    restoreCoreAdapterProviders();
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
