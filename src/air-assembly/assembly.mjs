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
 *   { doc, root, runtime, styleResolver, layoutEngine, fontEngine, shaper, atlas, renderer,
 *     textureManager, composite, transitionRegistry, animation, platform, env, baseUrl,
 *     resourceMap, viewport, init, ready, fontReady, loadFonts, fontState, fontError,
 *     imageState, imageError, renderFrame(timestamp?), flushDirty(), diagnostics(),
 *     getStats(), getViewport(), dispose() }
 *
 * Fail-closed: invalid options/platform, missing or invalid shaper wasm, missing WebGL2 context,
 * composite pipeline, renderer/texture construction failures, or invalid layout resources throw an
 * AirAssemblyError with a stable `code`.
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { buildDocumentFromHtml } from '../air-vnode/html-builder.mjs';
import { StyleResolver, matchesMedia } from '../air-style/resolver.mjs';
import { parseFilterList } from '../air-style/values.mjs';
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
import {
  applyBackgroundGeometryToPlan,
  backgroundGeometryForNode,
  conicProceduralParams,
} from './background-geometry.mjs';
import { createTransitionRegistry, packRenderPlan } from '../air-runtime/render-plan.mjs';
import { createImageResourceLoader, normalizeImageDescriptors } from './image-resources.mjs';
import {
  createAssemblySvgResources,
  hasExplicitSvgBridge,
  normalizeSvgOptions,
} from './svg-resources.mjs';
import { createPseudoElementsFromLayout } from './pseudo-elements.mjs';
import { parseBasicClipPath } from './clip-path.mjs';
import { readStyleF32, STYLE_U32 } from '../air-contracts/style-contract.mjs';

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
// is re-parsed with the resolver's own `parseFilterList` (values.mjs), so
// valid chains surface exactly as the resolver would emit them while
// `none` / invalid values stay `[]`. When the winning declaration is the
// CSS-wide `inherit` keyword, the value is read from the nearest ancestor
// side entry instead (its effective map is freshly computed for ancestors
// the plan already visited). Never throws; records that already carry a
// non-empty chain pass through untouched (same reference).
function backdropExtrasSafeGet(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function backdropDeclarationFromNodeStyle(node) {
  try {
    if (!node || typeof node !== 'object') return null;
    const styleRes = backdropExtrasSafeGet(node, 'style');
    if (!styleRes.ok) return null;
    const style = styleRes.value;
    if (!style) return null;
    if (typeof style === 'string') {
      const m = /(?:^|;)\s*(?:-webkit-)?backdrop-filter\s*:\s*([^;]+)/i.exec(style);
      return m ? m[1].trim() : null;
    }
    if (typeof style !== 'object') return null;
    let value = null;
    for (const key of ['backdropFilter', 'backdrop-filter', '-webkit-backdrop-filter']) {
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
        const m = /(?:^|;)\s*(?:-webkit-)?backdrop-filter\s*:\s*([^;]+)/i.exec(cssText.value);
        if (m) value = m[1].trim();
      }
    }
    if (value === null && typeof style.getPropertyValue === 'function') {
      try {
        const got = style.getPropertyValue('backdrop-filter');
        if (typeof got === 'string' && got.trim()) value = got;
      } catch { /* fall through */ }
    }
    return value && value.trim() !== '' ? value.trim() : null;
  } catch {
    return null;
  }
}

function backdropDeclarationFromAttribute(node) {
  try {
    if (!node || typeof node !== 'object' || typeof node.getAttribute !== 'function') return null;
    let raw = null;
    try {
      raw = node.getAttribute('style');
    } catch {
      return null;
    }
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const m = /(?:^|;)\s*(?:-webkit-)?backdrop-filter\s*:\s*([^;]+)/i.exec(raw);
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

function backdropEffectiveRaw(entry) {
  try {
    if (!entry || typeof entry !== 'object') return null;
    const effectiveRes = backdropExtrasSafeGet(entry, 'effective');
    if (!effectiveRes.ok || !effectiveRes.value || typeof effectiveRes.value.get !== 'function') return null;
    let raw;
    try {
      raw = effectiveRes.value.get('backdrop-filter');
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
function backdropEntryProvesAbsent(entry) {
  try {
    if (!entry || typeof entry !== 'object') return false;
    const dirtyRead = backdropExtrasSafeGet(entry, 'dirty');
    if (!dirtyRead.ok) return false;
    if (dirtyRead.value === true) return false;
    const hasRead = backdropExtrasSafeGet(entry, 'effective');
    if (!hasRead.ok || !hasRead.value || typeof hasRead.value.get !== 'function' || typeof hasRead.value.has !== 'function') return false;
    let present = false;
    try {
      present = hasRead.value.has('backdrop-filter');
    } catch {
      return false;
    }
    return present === false;
  } catch {
    return false;
  }
}

function backdropInheritedRaw(resolver, node, pseudo) {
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
        const raw = backdropEffectiveRaw(entry);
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
      if (!entry || typeof entry !== 'object' || typeof entry.selector !== 'string') continue;
      const selector = entry.selector.trim();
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

const BACKDROP_PARSE_CACHE_LIMIT = 1024;

function cachedParseBackdropFilter(raw, parseCache, opts) {
  try {
    if (parseCache && parseCache.has(raw)) return parseCache.get(raw);
    const parsed = parseFilterList(raw, opts);
    if (parseCache && parseCache.size >= BACKDROP_PARSE_CACHE_LIMIT) parseCache.clear();
    if (parseCache) parseCache.set(raw, parsed);
    return parsed;
  } catch {
    return parseFilterList(raw, opts);
  }
}

function isCssWideKeywordValue(raw) {
  if (typeof raw !== 'string') return false;
  const low = raw.trim().toLowerCase();
  return low === 'inherit' || low === 'initial' || low === 'unset'
    || low === 'revert' || low === 'revert-layer';
}

function adaptBackdropFilterExtrasForPaint(extras, resolver, node, pseudo, recoveredRules, pseudoRecoveredRules, caches, viewport) {
  try {
    if (extras && typeof extras !== 'object') return extras;
    const existing = extras ? backdropExtrasSafeGet(extras, 'backdropFilter') : { ok: true, value: null };
    if (!node || typeof node !== 'object') return extras;
    const isElement = typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
    if (!isElement) return extras;
    // M1002 r2: a dirty entry's cached extras predate its invalidation — a
    // non-empty chain on the record is stale, not proof of the current
    // computed value, so clean-entry pass-through must not short-circuit it.
    let entryDirtyForPass = false;
    try {
      const passEntry = backdropLookupSideEntry(resolver, node, pseudo);
      entryDirtyForPass = !!(passEntry && passEntry.dirty === true);
    } catch {
      entryDirtyForPass = false;
    }
    if (!entryDirtyForPass && existing.ok && Array.isArray(existing.value) && existing.value.length > 0) return extras;

    let entry = backdropLookupSideEntry(resolver, node, pseudo);
    // Missing entry (unresolved/pruned, or invalidated before its recompute):
    // refresh this single node with the CURRENT frame viewport so the cache
    // is keyed correctly. Never resolve without a viewport (M953).
    // Pseudo-elements refresh via resolvePseudo. An existing dirty entry is
    // deliberately NOT refreshed here: the runtime style pass owns dirty
    // recomputation, and a per-node resolve inside boxExtrasOf would defeat
    // its batched invalidation (the clip recovery above keeps the same
    // read-only discipline). Dirty entries fall through to the live-inline
    // and stylesheet reads below, then to the proves-absent gate.
    // M1002 r2: at most one refresh per node per assembly frame generation
    // (deps.boxExtrasOf is normally called once per node per frame by the
    // runtime, but a repeated call must not re-resolve). Frames without a
    // generation stamp (direct unit calls) keep the plain one-shot refresh.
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
    // Clean entry that computed WITHOUT a backdrop-filter: the cascade's
    // answer under the current rules (no declaration, `none` winner, or a
    // validator-dropped invalid value). Recovery must not resurrect a
    // chain from the assembly's compile-time rule snapshot here — that is
    // what keeps a host `setRules` swap authoritative. The one exception
    // is a live inline declaration the entry predates (covers inline edits
    // whose invalidation has not been folded into the side cache yet —
    // the inline text is read straight off the node, so it cannot be
    // staler than the entry).
    // M1002 r2: a dirty entry predates its invalidation, so its raw text (or
    // its proves-absent snapshot) is stale by construction. Dirty entries
    // skip both snapshot reads below and fall through to the live-inline /
    // stylesheet recovery, which reads current declarations off the node.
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
      const parsed = cachedParseBackdropFilter(raw, caches && caches.parseCache, opts);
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
    // `inherit` (and `unset` on this non-inherited property, which computes to
    // its initial `none`) must not be re-parsed as a filter chain: an
    // inherited value comes from the ancestor chain, everything else
    // CSS-wide means no chain.
    // M1002 r2: a DIRTY entry's raw text predates its invalidation, and an
    // `inherit` fold reads the ANCESTOR entry — which a parent inline edit
    // (the very edit that dirtied this entry via inherit-dirty) has already
    // staled. When the entry is dirty, prefer the node's own live inline
    // declaration when it already resolves the keyword (an explicit chain
    // beats the stale ancestor snapshot); a live `inherit` still resolves
    // against the ancestor entry, the freshest ancestor read available
    // without a re-resolve.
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
    const parsed = cachedParseBackdropFilter(raw, caches && caches.parseCache, opts);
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
  } catch {
    return extras;
  }
}

// M915: recover clip-path declarations the resolver's getBoxExtras drops.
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
      if (!entry || typeof entry !== 'object' || typeof entry.selector !== 'string') continue;
      const selector = entry.selector.trim();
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

function clipReferenceInsetsForEntry(entry) {
  try {
    if (!entry || typeof entry !== 'object') return null;
    const recordRes = clipExtrasSafeGet(entry, 'record');
    if (!recordRes.ok || !recordRes.value || typeof recordRes.value !== 'object') return null;
    const readSlot = (index) => {
      try {
        const n = Number(readStyleF32(recordRes.value, index));
        return Number.isFinite(n) && n > 0 ? n : 0;
      } catch {
        return 0;
      }
    };
    return {
      border: {
        top: readSlot(STYLE_U32.BT),
        right: readSlot(STYLE_U32.BR),
        bottom: readSlot(STYLE_U32.BB),
        left: readSlot(STYLE_U32.BL),
      },
      padding: {
        top: readSlot(STYLE_U32.PT),
        right: readSlot(STYLE_U32.PR),
        bottom: readSlot(STYLE_U32.PB),
        left: readSlot(STYLE_U32.PL),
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
        insets = clipReferenceInsetsForEntry(entry);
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
        if (!insetsFresh) insets = clipReferenceInsetsForEntry(entry);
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

function withResolverTransformTable(callerTables, resolver) {
  const base = resolverSideTablesView(resolver);
  if (!callerTables || typeof callerTables !== 'object') return callerTables || base;
  if (callerTables.transforms !== undefined || callerTables.transform !== undefined) return callerTables;
  if (!base || base.transforms === undefined) return callerTables;
  return { ...callerTables, transforms: base.transforms };
}

/**
 * Create the AIR1 runtime assembly.
 * @param {object} options
 * @param {object} [options.doc] existing VirtualDocument to own as the single
 *   live tree (scripts, style, layout and runtime share this one document; no
 *   HTML serialization or re-parse happens when supplied). `cssTexts` is then
 *   the sole stylesheet source (inline `<style>` texts are already collected
 *   there in document order); `options.html` is ignored when `options.doc` is set.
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
  const composite = normalizeComposite(options.composite);
  const compositeOptions = normalizeCompositeOptions(options.compositeOptions);
  const baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl : null;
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
  // M1002 r2: bound the missing-entry refresh resolves — each node refreshes
  // at most once per assembly frame generation (stamped in a WeakMap; the
  // generation bumps per handle.renderFrame). See the adapter header.
  const backdropExtrasCaches = { parseCache: new Map(), refreshStamp: new WeakMap(), frameGeneration: 0 };
  // M1417: bumped whenever pseudo-element paint descriptors are published or
  // cleared; folded into the render-plan provider version below.
  let pseudoDescriptorEpoch = 0;
  let styleResolver = null;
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

  // Host font registration / image decode state. `pending` holds runtime frames; `failed` fails
  // frames closed with diagnostics instead of drawing with unloaded resources.
  let fontState = 'none';
  let fontError = null;
  let imagesState = 'none';
  let imageError = null;
  let svgState = 'none';
  let svgError = null;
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
    doc = providedDoc || buildDocumentFromHtml(html);
    const root = doc.documentElement || doc.body || doc;

    // With a caller-owned document (`options.doc`), `<style>` elements remain
    // in the live DOM and their texts are already part of the ordered
    // `cssTexts` list; scanning the document again would parse every inline
    // stylesheet twice.
    const cssSources = providedDoc ? cssTexts.slice() : collectStyleTexts(doc, cssTexts);
    const compiled = compileCssTextsToRules(cssSources);
    // M915: keep the winning clip-path declaration of every compiled rule for
    // extras recovery (forms the resolver cascade rejects never reach the
    // computed entry); recovery re-parses with clip-path.mjs at extras time.
    recoveredClipRules = [];
    recoveredPseudoClipRules = [];
    recoveredBackdropRules = [];
    recoveredPseudoBackdropRules = [];
    for (const rule of compiled.rules || []) {
      try {
        let winning = null;
        let winningBackdrop = null;
        for (const decl of rule.declarations || []) {
          if (!decl || typeof decl.prop !== 'string' || typeof decl.value !== 'string' || !decl.value.trim()) continue;
          const propName = decl.prop.trim().toLowerCase();
          if (propName === 'clip-path') winning = decl.value.trim();
          else if (propName === 'backdrop-filter' || propName === '-webkit-backdrop-filter') {
            winningBackdrop = decl.value.trim();
          }
        }
        const selectorText = String(rule.selector || '').trim();
        if (winning !== null) {
          const item = { selector: rule.selector, value: winning, media: rule.media };
          if (/::?(?:before|after)\s*$/i.test(selectorText)) recoveredPseudoClipRules.push(item);
          else recoveredClipRules.push(item);
        }
        if (winningBackdrop !== null) {
          const item = { selector: rule.selector, value: winningBackdrop, media: rule.media };
          if (/::?(?:before|after)\s*$/i.test(selectorText)) recoveredPseudoBackdropRules.push(item);
          else recoveredBackdropRules.push(item);
        }
      } catch { /* skip hostile rule records */ }
    }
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
      assertFontReadyForFrame();
      assertImagesReadyForFrame();
      assertSvgReadyForFrame();
      const pseudoEnabled = resolverHasPseudoRules(styleResolver);
      const callContext = buildLayoutCallContext(ctx, layoutHooks, userLayoutOptions, initialViewport, {
        pseudoEnabled,
      });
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
        styleResolver,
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
          if (backgroundInfoByKey.size > 0) {
            const ctxSegment = ctxArg && typeof ctxArg === 'object' ? ctxArg.segmentIndex : undefined;
            const isSegment = ctxSegment !== undefined && ctxSegment !== null;
            // Backdrop-segment draws replay cumulative packs built by the
            // runtime before this hook; retile there would desync offsets.
            // Segment frames keep the legacy full-box paint (iterative
            // follow-up), non-segment frames retile below.
            if (!isSegment) {
              const applied = applyBackgroundGeometryToPlan(planArg, backgroundInfoByKey, {
                naturalSizeOf: naturalSizeFromMap,
              });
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
    let fontGatePending = fontState === 'pending';
    let imageGatePending = imagesState === 'pending';
    let svgGatePending = svgState === 'pending';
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

    const readyParts = [fontPromise];
    if (imagePromise) readyParts.push(imagePromise);
    if (svgPromise) readyParts.push(svgPromise);
    const readyPromise = readyParts.length === 1
      ? fontPromise
      : Promise.all(readyParts).then((results) => {
        const fontResult = results[0];
        let cursor = 1;
        let imageResult = null;
        let svgResult = null;
        if (imagePromise) { imageResult = results[cursor]; cursor += 1; }
        if (svgPromise) { svgResult = results[cursor]; cursor += 1; }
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
        combined.ok = parts.every((part) => Boolean(part && part.ok));
        const firstError = parts.find((part) => part && part.error);
        if (firstError) combined.error = firstError.error;
        if (parts.some((part) => part && part.disposed)) combined.disposed = true;
        return combined;
      });

    function renderFrame(timestamp) {
      if (disposed) return { rendered: false, reason: 'disposed' };
      // M1002 r2: new assembly frame generation bounds missing-entry refresh
      // resolves in deps.boxExtrasOf to one per node per frame.
      backdropExtrasCaches.frameGeneration = (backdropExtrasCaches.frameGeneration || 0) + 1;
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
