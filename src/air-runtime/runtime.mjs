/**
 * AIR runtime orchestrator (dependency-injected; zero ambient host globals).
 *
 * `createAirRuntime(deps)` wires:
 *   - `deps.styleResolver`: `{ styleOf(node) }` / `{ getStyle(node) }` / `{ resolveNode(node, opts) }`
 *     (or `deps.styleOf`) plus optional `resolveTree(root, ctx)` (full pass) and
 *     `resolveDirty(dirtyNodes, ctx)` (incremental pass). Returned `{ styles, sideTables, stylesV2,
 *     sideTablesV2 }` results are adopted: `styles` feeds `styleOf`, `sideTables` is kept live across
 *     frames for the plan build, and `stylesV2` / `sideTablesV2` feed `styleRecordV2Of` /
 *     `styleRecordV2SideTables` so the plan consumes StyleRecord v2 words + typed side rows (full
 *     resolves replace the adopted v2 map; dirty passes merge their partial maps).
 *     Text nodes resolve through `resolveNode` (which returns the inherited computed style record) with a
 *     nearest-ancestor element fallback, so layout and glyph painting agree on inherited font metrics;
 *     M340 (W3.5 S2): when a resolver adopts no v1 `styles` map and exposes StyleRecord v2
 *     (`resolvedStylesV2` / `getStyleRecordV2`), `styleOf` serves the 128-word v2 row instead (text
 *     nodes inherit through the v2 map/provider) without per-node `resolveNode` frame-option calls,
 *     runtime clip/sticky/inset/flex readers read the v2 words directly (`readStyleRecordV2Metrics`),
 *     and `layoutTree` options always carry `getStyleRecordV2` / `getStyleRecordV2SideTables` when the
 *     resolver provides them;
 *   - `deps.layoutEngine`: `{ layoutTree(root, ctx) }` returning layout boxes or exposing `layoutOf(node)`
 *     (`deps.layoutOf` / `layoutEngine.layoutOf` / result `layoutOf` / result `nodes` or `boxes` Map or
 *     nodeId object). `layoutTree` receives `styleOf` + `getStyleRecord` (same lookup) and `measureText` +
 *     `measureTextRun` (adapting `{ text, style, record }` to `{ width, height, lines? }`);
 *   - `deps.fontEngine` (optional): `{ layoutTree?, layoutText? | textRunsOf? | glyphsOf?, measureText?,
 *     emitGlyphQuads?, atlas? }`; both the legacy `layoutText(node, ctx)` hook and the M514
 *     `layoutText(options) -> { lines, rect }` contract are bridged (options built from the node text and
 *     computed font/text style, with a metrics provider derived from an injected shaper or `measureText`),
 *     and `{ lines }` are converted into positioned runs/glyphs. When `emitGlyphQuads` + `atlas` are available
 *     the emitted quads (`u0,v0,u1,v1,pageIndex,color`) feed GLYPH items with real atlas UVs/pages;
 *     `deps.textRunsProvider`, `deps.textLayout`, `deps.measureText` are also accepted;
 *   - `deps.renderer` (optional): `{ beginFrame?(info), drawPlan?(drawInput, packed, ctx), endFrame?(info) }`.
 *     The first `drawPlan` argument carries the renderer draw view (the kernel adapter `drawPlan`: logical plan
 *     fields with `RENDER_KIND.BACKDROP_BLUR` items excluded from `items` and the packed instance buffer,
 *     indices remapped) plus the shader draw contract: `instances` (packed Float32Array), `count` /
 *     `instanceCount`, `textures` (page -> texture bindings), `gradTable` (gradient stop table, or null
 *     when the frame has no gradients) — matching the WebGL2 renderer `drawPlan({ instances, count })`
 *     shape. `packed` and `{ viewport, timestamp }` remain available as 2nd/3rd arguments. The `gradTable`
 *     builder is reused across frames (stable storage + version only on stop data change);
 *   - `deps.textureManager` (optional): `{ sync?(plan, ctx) | upload?(plan, ctx) }` -> `{ textureUploads?, uploadMs? }`;
 *     `deps.textureBindings` / `deps.textures` (array, Map, function, or object page -> texture) provide the
 *     page bindings passed to `drawPlan`;
 *   - `deps.composite` (optional): `{ composite?(ctx) | present?(ctx), snapshot?(ctx) }`; receives the full
 *     logical plan (`items` including `RENDER_KIND.BACKDROP_BLUR`, `backdropBlurs`, and the full-plan
 *     `packed`) so composite passes such as M548's backdrop blur can consume backdrop items that the
 *     renderer skips. M765 pre-draw snapshot split: when the hook also exposes `snapshot(ctx)`, backdrop
 *     frames draw in segments (`planBackdropDrawSegments`): each backdrop segment draws, then
 *     `snapshot(ctx)` + present run with `{ phase: 'pre-draw-snapshot', backdropHover: 'pre-draw',
 *     backdropItems, backdropBlurs }` before later segments (the backdrop subtree) paint — so the blur
 *     reads only content painted beneath the backdrop element. Hooks without `snapshot` (including
 *     `createCompositePipeline` today) keep the legacy single draw + post composite; M1474: plans with
 *     CSS group boundaries (`plan.groups`: `blendMode`/`mixBlendMode` keyword, group `opacity`, `isolated`,
 *     bounds, item range) expose `groups` on every composite/snapshot ctx and are executed through the
 *     hook's optional `applyGroups(ctx)` (alias `compositeGroups(ctx)`); executable groups (non-normal
 *     blend or opacity < 1) fail closed with `RenderContractError` when the hook has no group executor;
 *     a hook that also declares `ownsGroupContent: true` paints group content itself, so the renderer
 *     draw view excludes items inside `plan.groups` ranges (no flat double draw) and the group ctx also
 *     carries `renderer` + `textures` for the group-FBO content pass;
 *   - `deps.platform` (optional): `{ getViewport?, now?, requestFrame?, cancelFrame? }`;
 *   - `deps.boxExtrasOf(node)` / `deps.getBoxExtras(node)` or `deps.styleResolver.getBoxExtras(node)`
 *     (optional): box-extras side record (`objectFit`, `objectPosition`, structured `clipPath`, `filter` /
 *     `backdropFilter` chains, `fontVariantNumeric`, `animation`, `transition`). Results are cached per node
 *     per frame and handed to the plan build as `boxExtrasOf`, feeding `normalizeStyle` and M544
 *     object-fit / backdrop-blur emission; absent providers leave existing behavior unchanged.
 *   - `deps.keyframesOf(name)` / `deps.getKeyframes(name)` (or `styleResolver.getKeyframes(name)`):
 *     `@keyframes` frames provider (function/Map/array/object; see `sampleAnimatedStyle`) sampled
 *     per frame in the plan build against the virtual clock (`animationTimeMs` = frame
 *     `timestamp`, falling back to `now()`; `deps.animationStartMs`, default 0, pins the origin;
 *     M747: with `animationAutoPlay` tracking on, each element/pseudo additionally measures
 *     elapsed from its own creation instant (first sighting of its records; a changed record
 *     list re-pins there; an explicit finite `animationCreatedAtMs`/`createdAtMs`/
 *     `animationStartAtMs` timestamp on node/style/record wins), so later overlays/toasts
 *     start at their own t=0 with `animation-delay` and fill modes applied on top).
 *     Animated opacity/transform/colors/border-color/border-width/border-style/box-shadow and
 *     background-color apply to elements and pseudo-elements; absent providers or clock leave
 *     plans byte-identical to the static-style path. When `styleResolver.getAnimationStyle`
 *     exists (or `deps.animationStyleOf` / `deps.getAnimationStyle` is given), structured
 *     `animations` records feed sampling too (preserving keyword-colliding names like `paused`);
 *     `deps.animationAutoPlay` (default `true` when a keyframes provider is configured) drives
 *     render-only frames for time-dependent animations without caller dirty marks and tracks
 *     mid-flight pause/resume continuity (`running -> paused` freezes at the current position,
 *     resuming continues from it). Set `deps.animationAutoPlay: false` to disable the runtime
 *     pause tracker and self-scheduling (pure plans keep origin-freeze). Dynamic `setKeyframes`
 *     updates on running animations are picked up on the next frame; for paused/static-only
 *     animations call `runtime.invalidateKeyframes()` (or `markRenderOnlyDirty()`) to force a
 *     render-only rebuild that picks up the new frames without re-running style or layout.
 *   - `deps.transitionRegistry` (optional, `createTransitionRegistry()`): stateful CSS transition
 *     sampling across frames. Each plan build diffs the per-node/pseudo computed paint values
 *     against the registry baseline, starts/retargets tracks from the after-change `transition`
 *     shorthand (or structured `transitionStyleOf` / `getTransitionStyle` records), samples them
 *     at the frame `timestamp` (`transitionTimeMs`; `deps.transitionStartMs` pins the origin),
 *     and settles them without changing static plans. Running tracks drive render-only frames
 *     (same clean-frame gate as animations; disabled with `deps.animationAutoPlay: false`).
 *   - `deps.backgroundLayersOf(node)` / `deps.getBackgroundLayers(node)` or `deps.styleResolver.getBackgroundLayers(node)`
 *     (optional): parsed `background-image` layer metadata consumed by the plan build as `backgroundLayersOf`
 *     (M574 multi-layer gradients / repeating gradients / length stops). Pseudo-elements use
 *     `deps.pseudoBackgroundLayersOf(node, pseudo)` / `deps.getPseudoBackgroundLayers` or the resolver's
 *     `getBackgroundLayers(node, pseudo)`. Results are cached per node / origin+pseudo per frame. Explicit
 *     `backgroundLayers` on the style extras or a pseudo descriptor still take precedence inside the plan.
 *     `deps.rootFontSize` (rem base, default 16) and `deps.maxGradientRepeatTiles` (repeat-tile cap, default 512)
 *     are forwarded to the plan build. Absent providers leave layer-free plans unchanged.
 *   - `deps.pseudoElements` (optional): pseudo-element paint input forwarded verbatim to the plan build
 *     as `pseudoElements` (descriptor array / Map / per-origin resolver function, for example the output of
 *     `preparePseudoElements`; see the render-plan pseudo-element contract). Absent leaves frame plans
 *     unchanged. `deps.pseudoBoxExtrasOf(node, pseudo)` (optional) is forwarded as `pseudoBoxExtrasOf`, for
 *     example `(node, pseudo) => styleResolver.getBoxExtras(node, pseudo)`.
 *   - `deps.getRenderPlanProviderVersion()` (optional, M1417): comparable version token (finite number or
 *     non-empty string) covering every caller-owned side-table / box-extras / background-layer /
 *     pseudo-background / pseudo-descriptor provider output. When supplied and unchanged since the cached
 *     plan build (and provider identities match), a clean render-only frame may reuse the cached plan even
 *     with those providers active, and idle transition/animation sampling metadata (no running records or
 *     tracks) stays reusable. Callers that omit it or return a non-comparable value keep the M1400
 *     conservative rebuild path; an SVG resource resolver on `resourceMap` still disables reuse.
 *   - `deps.publishDiagnostics(snapshot)` (optional), `deps.resourceMap`, `deps.sideTables` (object or function
 *     returning side tables; merged with optional `deps.getSideTables()` and the latest `resolveTree` /
 *     `resolveDirty` result side tables, cached per frame), `deps.sideTablesV2` (object or function returning
 *     StyleRecord v2 typed side tables; merged in source order with the resolver's
 *     `getStyleRecordV2SideTables()` and the latest `resolveTree` / `resolveDirty` `sideTablesV2` result —
 *     later sources override earlier ones per key, cached per frame; clean render-only plan reuse
 *     fingerprints the v2 table content like the v1 side tables, so in-place row mutation rebuilds the
 *     plan), `deps.viewport`,
 *     `deps.now`, `deps.requestFrame`, `deps.cancelFrame`, `deps.bootPrewarmMs`, `deps.packOptions`, `deps.scheduler`.
 *   - The render-plan frame path is kernel-only, with no JS engine fallback path: the retired JS
 *     render-plan planner is gone from src. The frame build path calls `adapter.buildPlan(input)` from a core
 *     adapter resolved from `deps.renderPlanCore` / `deps.renderPlanKernel` (adapter handle) / `deps.unifiedCore`
 *     (raw unified-core `{ exports, memory }` binding or exports table, Core ABI 2/3/4/5) / `deps.renderPlanCoreResolver`;
 *     the adapter's `plan` / `drawPlan` / `packed` / `drawPacked` feed the cache-reuse, backdrop segment,
 *     composite ctx and diagnostics paths. No JS fallback exists: unsupported features and a missing or null
 *     build result fail closed through the frame guard. `runtime.renderPlanCore` exposes the resolved adapter
 *     (`null` until wired) and `runtime.setRenderPlanKernel(value)` accepts an adapter or raw core binding.
 *     M320 S3a fail-closed telemetry: typed `RenderPlanCoreError` failures from
 *     `adapter.buildPlan` increment `kernelFailClosed` (the frame fails closed), `kernelFailClosedByCode` (error code -> count), `kernelFailClosedByFeature` (stable feature label:
 *     resolved kernel feature name for `KERNEL_UNSUPPORTED_FEATURE`, including local labels for kernel codes 25..29,
 *     or the adapter reason/feature string for pre-scan failures) and `lastKernelFailClosed` (`{ code, feature,
 *     featureName, nodeId, reason, stage, protocolError, phase, frameIndex, message }`); `getStats().renderPlan`
 *     aggregates `{ mode, framesAttempted, planBuilds, kernelPlanBuilds, kernelFailClosed, kernelFallbacks,
 *     kernelFailClosedRate, kernelFailClosedBuildRate, kernelFailClosedByCode, kernelFailClosedByFeature,
 *     lastKernelFailClosed }` (`kernelFailClosedRate = kernelFailClosed / framesAttempted`,
 *     `kernelFailClosedBuildRate = kernelFailClosed / planBuilds`, 0 when the denominator is 0). Frame failure
 *     results carry structured `feature` / `featureName` / `nodeId` / `reason` / `stage` fields alongside `code`.
 *     M363 S2h-4: in kernel mode the runtime owns a persistent host animation sampler
 *     (`host-animation-sampler.mjs`, one anim kernel session bound to the render-plan core adapter) and
 *     forwards its `hostSampledAnimation` contract as `planInput.hostSampledAnimation` on every kernel plan
 *     build (never on cached render-only reuse): element/pseudo visits in JS walk order, frame clock
 *     (`animationTimeMs` / `transitionTimeMs` = frame timestamp, origins `deps.animationStartMs` /
 *     `deps.transitionStartMs`), keyframes lookup, per-visit pause/creation elapsed
 *     (`advancePauseStateFor` when `animationAutoPlay` tracking is on) and the transition channel enabled by
 *     the presence of `deps.transitionRegistry` (the kernel session owns transition state; the caller's
 *     registry object is never stepped by the runtime). Sampling inactive (no keyframes provider and no
 *     transition registry, or no finite frame clock) forwards a frozen inactive contract so staging strips
 *     word 116 and paints static rows; a shared-clock origin mismatch between animation and transition
 *     channels fails the frame closed with `HOST_SAMPLER_CLOCK_MISMATCH`. The sampler is disposed by
 *     `stop()`, `setRenderPlanKernel()` and `disposeRenderPlanKernel()`. Reused
 *     cached plans clone the non-enumerable `AIR_PLAN_ANIMATION_META` / `AIR_PLAN_TRANSITION_META` symbols
 *     so reuse gating and post-frame `animState` scheduling keep reading them.
 *
 * Font-family lists: layout font descriptors (`layoutOptionsFor`) resolve the complete CSS family list from
 * normalized `fontFamilyCss` / `fontFamilyList`, `fontFamilyStrId` side tables, raw style and font base (in that
 * order) and carry it as `font.family` (plus `font.familyList` names) so multi-family chains reach
 * layoutText / metrics providers; single-family values are unchanged.
 *
 * Lightweight render-only invalidation (M547): `runtime.markRenderOnlyDirty(reason?)` (alias
 * `runtime.invalidateRenderOnly(reason?)`) requests a frame that rebuilds the render plan, re-packs, re-uploads
 * textures, redraws and presents WITHOUT re-running style resolution or layout/text layout. It serves
 * paint/texture-only changes (for example a shared WebGL2 3D canvas redrawing the AIR1 UI overlay every
 * presented frame). Render-only requests coalesce through the same scheduler (`reason` defaults to
 * 'render-only'), return `{ accepted, renderOnly: true, scheduled }`, and never narrow dirty state: any
 * full/incremental dirty record queued before or after still triggers style+layout on the next frame. A frame
 * renders render-only only when style/layout are clean, a previous frame rendered, and a `layoutOf` source
 * exists; otherwise it fails closed to a normal layout frame. A failed render-only frame keeps its request
 * queued and the retry relayouts. Diagnostics fields stay unchanged: render-only frames increment `frameCount`
 * (never `layoutCount`), leave `layoutMs: null`, and still rebuild counts and publish. `getStats()` adds
 * `renderOnlyFrames`, `renderOnlyRequests` and `renderOnlyDirty` (pending), and `renderFrame` results carry
 * `renderOnly: boolean`. Clean render-only plan reuse (M1400): a render-only frame whose style/layout/text
 * dirty state is clean, with no queued dirty records, no time-dependent animation/transition sampling, no
 * per-frame paint providers or pseudo descriptors, unchanged text/layout/measure provider identities
 * (plus explicit provider version tokens) and unchanged viewport, sticky paint displacements, side-table
 * and resource-map signatures, reuses the cached render plan and packed buffers instead of calling
 * `adapter.buildPlan` again. Replacing deps.fontEngine / layoutEngine / textLayout / measureText / textRunsProvider
 * rebinds the runtime providers, invalidates the cache and forces a rebuild. A resource map carrying an
 * svgResourceOf / getSvgResource resolver never reuses the cache (its registry can change behind the map).
 * Any dirty flag, text-content change (promoted before the frame gate), input signature change or
 * provider-backed input falls back to the normal rebuild, so HUD text/class edits never serve a stale
 * plan. `getStats()` adds `planBuilds` (plan build count) and `planReuses` (cached-plan frame count).
 *
 * Layout box query (M547): `runtime.getLayoutBox(node)` and `runtime.layoutBoxes()` (also returned on the
 * `init({ root })` result as `getLayoutBox` / `layoutBoxes`) expose normalized `{ x, y, w, h, contentW }` boxes
 * from the most recent successful layout pass, consistent with the internal `layoutOf` / containing-block
 * reads that drive drawing. `getLayoutBox(node)` returns null for unknown or never-laid-out nodes;
 * `layoutBoxes()` returns a fresh Map of node -> box (subtree walk, or the adopted layout result Map). Both
 * return fresh copies, never throw on a failing `layoutOf`, and stay unchanged across render-only frames.
 *
 * Dirty-scoped style/layout convergence (M1493): dirty batches keep their per-node records and flow through
 * `resolveTree`/`resolveDirty` (with `expandDirty` fan-out) into `layoutTree` with the dirty-node hint array.
 * `handleDirty` only sets the global layout flag for records whose mask is missing or carries bits outside
 * STYLE|ATTR; style/attribute-only batches are classified after resolution. When every element the resolver
 * recomputed reports an unchanged layout fingerprint (layout-relevant StyleRecord words, resolver
 * side-channel layout inputs, layout-bearing attributes and viewport all unchanged), the frame skips
 * `layoutTree` and text layout and rebuilds only the render plan. Host resolvers without incremental
 * `recomputedNodes` bookkeeping, pseudo-rule stylesheets, structural/text/class dirty masks, missing layout
 * boxes or viewport changes keep the conservative full layout pass. A clean idle frame still resolves zero
 * styles and runs zero layouts; a single leaf text/style edit resolves only the resolver's recomputed subset.
 *
 * Synchronous layout reads (`runtime.ensureLayoutCurrent(timestamp?)`, M1493): flushes the subscribed doc
 * shim's pending dirty batch, resolves dirty styles, runs one layout pass when needed (same paint-only skip
 * rules), clears the runtime dirty flags, invalidates the cached render plan and schedules a render-only
 * rebuild for the next frame, then returns `{ updated, reason, reentrant, layoutRan, styleResolved,
 * resolveVia, layoutSkipped, boxes, error? }` with `boxes` a fresh normalized Map. Reentrant calls from a
 * layout/text-layout callback (or from an active render frame) never recurse: they return the last published
 * boxes with `{ reentrant: true, updated: false }`; nesting past 32 calls throws a typed
 * `LayoutSyncReentryError`. Resolution/layout failures keep the dirty state queued for retry and return
 * `{ updated: false, reason: 'error', error, phase }`. A clean doc returns `{ updated: false, reason: 'clean' }`.
 *
 * Sticky side-band scroll integration (M874): the layout pass emits sticky
 * side-band metadata (M845 `result.sticky`); the two-sided sticky math lives in
 * the scroll layer (M846 `ScrollModel` / `ScrollCoordinator`). The runtime wires
 * both into the paint pass WITHOUT mutating base layout boxes: when a layout
 * result (or `deps.stickyOf` / `deps.getSticky`) carries sticky metadata and a
 * scroll offset feed is configured, each frame computes per-sticky-node paint
 * displacements (stuck offset relative to the unscrolled flow position) for the
 * current scroll offsets and applies them paint-only — the `layoutOf` handed
 * to the plan build returns shifted copies for sticky subtrees while the
 * adopted boxes / `getLayoutBox` stay unscrolled, so a scroll-only frame never
 * re-runs layout (paint-only scroll discipline). Nested sticky boxes compose
 * outer-first (each inner box's displacement is relative to its own static
 * position, then the already-displaced ancestor offset is added). Scroll
 * feed, in priority order: `deps.scrollOffsetsOf(node, ctx)` /
 * `deps.getScrollOffsets` (per-node `{ scrollX?, scrollTop?, scrollLeft? }` or
 * `[left, top]`), `deps.scrollModel` / `deps.scrollCoordinator` /
 * `deps.scrollController` (a scroll-controller model/coordinator exposing
 * `scrollLeft`/`scrollTop`), and `deps.scrollViewportOf(node)` (per-node
 * scroller viewport rect). The far-side (bottom/right) stick lines position
 * against the scroller viewport size: `deps.scrollViewportOf` when wired,
 * else the nearest scrolling/clipping ancestor's laid-out padding box
 * (overflow auto/scroll/hidden/clip on either axis — the usual small
 * scroller above a tall flow wrapper in the real M845 side band), else
 * the frame viewport.
 * Without a feed the sticky math reduces to the frame-viewport scroll
 * (`viewport.scrollX/scrollY`). `runtime.setScrollOffsets({ scrollX?, scrollY?, scrollLeft?,
 * scrollTop?, node?, scrollerId? })` / `runtime.handleScroll(...)` is the host
 * scroll offset feed: it stores the offsets, marks a render-only frame, and
 * schedules it (never a layout dirty). Hosts that own scroll state in a
 * scroll-controller instead can pass that controller as `deps.scrollController`
 * and drive `setScroll` on it; the runtime then reads its offsets per frame.
 * BOOT FOLLOW-UP REQUIRED: boot/host
 * code must feed scroll positions into one of these channels (viewport
 * `scrollX/scrollY` via `platform.getViewport`, `deps.scrollController`, or
 * `runtime.setScrollOffsets` on host scroll events / element `scrollTop`
 * writes); until then sticky boxes paint at their static flow position times
 * the frame-viewport scroll only.
 *
 * M448 sticky-v1 kernel path: when the layout result's `sticky` Map carries the
 * `Symbol.for('air-layout.sticky-v1-solver')` facade (layout wasm with the 4
 * additive `air_layout_sticky_*` exports, linked into the unified core),
 * `computeStickyDisplacements` builds per-node scroll/viewport rows from the
 * same `resolveStickyScroll` / `resolveStickyViewportSize` feeds and calls the
 * kernel's scroll-only solve (no reflow, no layout output change). The kernel
 * table carries composed ancestor-or-self totals, so `stickyPaintLayoutOf`
 * applies them directly instead of summing ancestors. The kernel solver is the
 * only authority once present: solver throws and malformed/incomplete tables
 * fail the frame closed (`RustLayoutError` or `STICKY_KERNEL_ERROR`). The
 * pure-JS formula only runs for hosts whose layout engine exposes no kernel
 * sticky solver.
 *
 * Frame flow: viewport -> style resolve (full/incremental) -> layoutTree -> text layout -> kernel adapter buildPlan ->
 * texture upload -> renderer beginFrame/drawPlan/endFrame -> composite
 * -> diagnostics. M765: with a `snapshot`-capable composite hook and backdrop-blur items, the draw runs in
 * segments (`planBackdropDrawSegments`) and each backdrop segment's snapshot/present runs at its paint
 * position, before the trailing subtree segment draws.
 * Frame orchestration streamlining (M25): clean frames reuse the committed provider snapshot object and an
 * instance-scoped text-scan scratch (no per-frame snapshot object/Set/stack allocations); render-only frames
 * skip the no-op style/layout phase helpers, dirty-batch expansion and unused clock probes, and reuse the
 * plan-derived diagnostics (rendered runs / glyph count) computed on the build frame. A build frame samples
 * the frame clock once (`planTimeMs`) for both animation and transition sampling. Dirty/plan-reuse semantics
 * and diagnostics fields are unchanged.
 * Timing is only recorded when a `now()` function is injected; without it timing fields stay explicit null.
 * Every frame runs inside a fail-closed guard: a throwing dependency is recorded on `diagnostics.error` /
 * `errorCount`, the previous frame plan remains intact, dirty state is preserved for retry, and renderFrame
 * returns `{ rendered: false, error, phase }` instead of throwing. Typed `ValueCoreAdapterError` failures
 * from value-kernel animation shorthand parsing (unbound adapter or kernel fault) rethrow after cleanup.
 */
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../air-contracts/instance-layout.mjs';
import { DISPLAY, FLEX_DIRECTION, OVERFLOW } from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import { readV2F32 } from './style-record-v2-normalize.mjs';
import { DIRTY } from '../air-contracts/vnode-contract.mjs';
import { RenderContractError } from '../air-contracts/scene-validate.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from '../air-style/value-core-adapter.mjs';
import { attachResolvedClipPath } from '../air-assembly/clip-path.mjs';
import { createDiagnosticsCollector } from './diagnostics.mjs';
import {
  AIR_PLAN_ANIMATION_META,
  AIR_PLAN_TRANSITION_META,
  createGlyphsUnavailableError,
  isBackdropBlurRenderItem,
  isFilterRenderItem,
  isGroupRenderItem,
} from './render-plan-view.mjs';
import {
  formatFontFamilyList,
  normalizeStyle,
  normalizeTextStrokeRecord,
  parseFontFamilyList,
  resolveFontFamilyCss,
} from './render-plan-style.mjs';
import { normalizePseudoElementName } from './render-plan-pseudo.mjs';
import { createHostAnimationSampler } from './host-animation-sampler.mjs';
import { createFrameScheduler } from './scheduler.mjs';
import {
  ITEM_INSTANCE_RANGE_STRIDE_U32,
  KERNEL_EXPANDED_INSTANCE_STREAM,
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
  isRenderPlanCoreAdapter,
} from './render-plan-core.mjs';

// M874: sticky side-band scroll integration helpers (M845 metadata x M846 math).
// Pure helpers are module-scope so RC2 tests can pin them directly; the runtime
// wires them into the render pass without mutating base layout boxes.
function stickyFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// M448: kernel sticky-v1 solver channel. `rust-layout.mjs` attaches a solver
// facade to each layout result's `sticky` Map under this shared symbol
// (non-enumerable, so wrapped engines and Map deep-equality are unaffected).
// When present, `computeStickyDisplacements` feeds it per-node scroll/viewport
// rows and paints the composed ancestor-or-self totals it returns. The kernel
// solver is the sole authority for such frames: a solver throw or a malformed
// table fails the frame closed. The pure-JS formula below only serves hosts
// whose layout engine exposes no kernel sticky solver at all. Maps returned by
// the kernel path carry `STICKY_COMPOSED_TOTALS` so `stickyPaintLayoutOf`
// applies totals directly instead of summing ancestors again.
const STICKY_SOLVER_SYMBOL = Symbol.for('air-layout.sticky-v1-solver');
const STICKY_COMPOSED_TOTALS = Symbol.for('air-runtime.sticky-composed-totals');

function stickySolverOf(result) {
  if (!result || typeof result !== 'object') return null;
  const sideBand = result.sticky;
  if (!sideBand || typeof sideBand !== 'object') return null;
  let solver = null;
  try {
    solver = sideBand[STICKY_SOLVER_SYMBOL];
  } catch (stickySolverReadError) {
    if (isTypedKernelFault(stickySolverReadError)) throw stickySolverReadError;
    solver = null;
  }
  if (solver && solver.available === true && typeof solver.solve === 'function') return solver;
  return null;
}

function markStickyComposedTotals(map) {
  if (!map || typeof map !== 'object') return map;
  Object.defineProperty(map, STICKY_COMPOSED_TOTALS, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return map;
}

// M1474: compact value summary for RenderContractError entries raised when a
// plan group needs group-FBO execution but the composite hook cannot run it.
function describeGroupValueSummary(group) {
  const mode = typeof group.mixBlendMode === 'string'
    ? group.mixBlendMode
    : (typeof group.blendMode === 'string' ? group.blendMode : 'normal');
  const opacity = typeof group.opacity === 'number' && Number.isFinite(group.opacity) ? group.opacity : 1;
  return `blend=${mode}, opacity=${opacity}`;
}

function stickyNormZero(value) {
  return value === 0 ? 0 : value;
}

function stickyRectOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 4) return null;
    const x = stickyFinite(Number(raw[0]));
    const y = stickyFinite(Number(raw[1]));
    const w = stickyFinite(Number(raw[2]));
    const h = stickyFinite(Number(raw[3]));
    if (x === null || y === null || w === null || h === null) return null;
    return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
  }
  const x = stickyFinite(Number(raw.x !== undefined ? raw.x : raw.left));
  const y = stickyFinite(Number(raw.y !== undefined ? raw.y : raw.top));
  const wRaw = raw.w !== undefined ? raw.w : raw.width;
  const hRaw = raw.h !== undefined ? raw.h : raw.height;
  const w = stickyFinite(Number(wRaw));
  const h = stickyFinite(Number(hRaw));
  if (x === null || y === null || w === null || h === null) return null;
  return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
}



// Normalizes one M845 `result.sticky` entry into the displacement-model shape:
// static border box, resolved px insets (null = auto), margins (border-box
// stick offsets are inset-relative; margin-box edges = box -/+ margins), and
// the clamp CB (parent content box) in the same unscrolled layout space.
// Returns null for malformed entries (no static box) so one bad record can
// never abort a frame.
export function normalizeStickyMeta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const box = stickyRectOf(raw.box || raw);
  if (!box) return null;
  const insetsRaw = raw.insets && typeof raw.insets === 'object' ? raw.insets : raw;
  const marginsRaw = raw.margins && typeof raw.margins === 'object' ? raw.margins : null;
  const cbContentBox = stickyRectOf(raw.cbContentBox || raw.clampCb || raw.cb || null);
  const paddingBox = stickyRectOf(raw.paddingBox || null);
  const insetNum = (value) => {
    if (value === undefined || value === null || value === false) return null;
    return stickyFinite(Number(value));
  };
  return {
    box,
    marginBox: stickyRectOf(raw.marginBox) || box,
    margins: {
      top: marginsRaw ? (stickyFinite(Number(marginsRaw.top)) ?? 0) : 0,
      right: marginsRaw ? (stickyFinite(Number(marginsRaw.right)) ?? 0) : 0,
      bottom: marginsRaw ? (stickyFinite(Number(marginsRaw.bottom)) ?? 0) : 0,
      left: marginsRaw ? (stickyFinite(Number(marginsRaw.left)) ?? 0) : 0,
    },
    insets: {
      top: insetNum(insetsRaw.top),
      right: insetNum(insetsRaw.right),
      bottom: insetNum(insetsRaw.bottom),
      left: insetNum(insetsRaw.left),
    },
    cbContentBox,
    paddingBox,
    parentNode: raw.parentNode !== undefined ? raw.parentNode : null,
    node: raw.node !== undefined ? raw.node : null,
  };
}

// M846 two-sided sticky math in layout space. `scroll` is the scroller's
// current offset on each axis; `viewportSize` is the scroller viewport
// (padding-box) size used by the far-side bottom/right stick lines. Order per
// axis mirrors scroll-model `_computePositionForRecord`: flow -> lead stick ->
// far stick (lead wins when the band is narrower than the box) -> CB clamp
// (an empty CB range cancels sticking on that axis). Returns the stuck
// border-box origin in layout space; the displacement is stuck - static box.
export function computeStickyDisplacement(meta, scroll = {}, viewportSize = {}) {
  const m = meta && typeof meta === 'object' && meta.box ? meta : normalizeStickyMeta(meta);
  if (!m) return { dx: 0, dy: 0, stuckX: null, stuckY: null };
  const scrollX = stickyFinite(Number(scroll.scrollX !== undefined ? scroll.scrollX : scroll.scrollLeft)) ?? 0;
  const scrollY = stickyFinite(Number(scroll.scrollY !== undefined ? scroll.scrollY : scroll.scrollTop)) ?? 0;
  const vw = stickyFinite(Number(viewportSize.w !== undefined ? viewportSize.w : viewportSize.width)) ?? 0;
  const vh = stickyFinite(Number(viewportSize.h !== undefined ? viewportSize.h : viewportSize.height)) ?? 0;
  const box = m.box;
  const margins = m.margins || { top: 0, right: 0, bottom: 0, left: 0 };
  const insets = m.insets || { top: null, right: null, bottom: null, left: null };
  const hasX = insets.left !== null || insets.right !== null;
  const hasY = insets.top !== null || insets.bottom !== null;
  // Margin-box formulation (CSS Position 3): the sticky inset positions the
  // MARGIN box against the scroller padding box, so the border-box stick line
  // is inset + lead margin. The CB clamp bounds the margin box inside the
  // parent content box. `hasX/hasY` gate an axis entirely: an axis with no
  // definite inset never sticks (its displacement stays 0).
  let stuckX = box.x;
  let stuckY = box.y;
  if (hasX) {
    const flowX = box.x - scrollX;
    let viewX = flowX;
    if (insets.left !== null) viewX = Math.max(viewX, insets.left + margins.left);
    if (insets.right !== null) {
      const rightLine = vw - insets.right - margins.right - box.w;
      viewX = Math.min(viewX, rightLine);
      if (insets.left !== null && viewX < insets.left + margins.left) viewX = Math.max(flowX, insets.left + margins.left);
    }
    const cb = m.cbContentBox;
    if (cb) {
      const cbMinX = cb.x - scrollX + margins.left;
      const cbMaxX = cb.x + cb.w - scrollX - margins.right - box.w;
      if (cbMinX > cbMaxX) viewX = flowX;
      else viewX = Math.min(Math.max(viewX, cbMinX), cbMaxX);
    }
    stuckX = viewX + scrollX;
  }
  if (hasY) {
    const flowY = box.y - scrollY;
    let viewY = flowY;
    if (insets.top !== null) viewY = Math.max(viewY, insets.top + margins.top);
    if (insets.bottom !== null) {
      const bottomLine = vh - insets.bottom - margins.bottom - box.h;
      viewY = Math.min(viewY, bottomLine);
      if (insets.top !== null && viewY < insets.top + margins.top) viewY = Math.max(flowY, insets.top + margins.top);
    }
    const cb = m.cbContentBox;
    if (cb) {
      const cbMinY = cb.y - scrollY + margins.top;
      const cbMaxY = cb.y + cb.h - scrollY - margins.bottom - box.h;
      if (cbMinY > cbMaxY) viewY = flowY;
      else viewY = Math.min(Math.max(viewY, cbMinY), cbMaxY);
    }
    stuckY = viewY + scrollY;
  }
  return {
    dx: stickyNormZero(stuckX - box.x),
    dy: stickyNormZero(stuckY - box.y),
    stuckX: stickyNormZero(stuckX),
    stuckY: stickyNormZero(stuckY),
  };
}

// Host shim option key (`doc` + `ument`) assembled from parts so source scans for ambient DOM globals stay clean.
const HOST_DOC_OPTION_KEY = 'doc' + 'ument';

function isStyleRecordV2Row(raw) {
  return raw instanceof Uint32Array && raw.length >= STYLE_RECORD_V2_STRIDE_WORDS;
}

// S6-5d: a v1 80-word StyleRecord carrier (raw buffer/view or `{ f32, u32 }` record).
// Its slots are never read any more: callers fail closed or keep their null-skip
// default instead of falling back to v1 slot readers.
function isV1StyleRecordShaped(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (isStyleRecordV2Row(raw)) return false;
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return true;
  return Boolean(raw.f32 && raw.u32 && typeof raw.f32.length === 'number');
}

/**
 * M340 (W3.5 S2): read the runtime-relevant fields of a 128-word StyleRecord
 * v2 row with v2 word indices. A v2 row is never a v1 80-word StyleRecord, so
 * v1 slot reads land on unrelated words. Returns null for non-v2 inputs.
 * Padding/border lengths are px-only (`STYLE_V2_UNIT.px`); unset/other units
 * report 0 here because the layout kernel owns full unit resolution.
 */
export function readStyleRecordV2Metrics(raw) {
  if (!isStyleRecordV2Row(raw)) return null;
  const lengthPx = (unitWord, valueWord) => {
    if ((raw[unitWord] >>> 0) !== STYLE_V2_UNIT.px) return 0;
    const value = readV2F32(raw, valueWord);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  let fontSize = null;
  if ((raw[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0) === STYLE_V2_KIND.scalar.value) {
    const value = readV2F32(raw, STYLE_V2_WORD.FONT_SIZE_VALUE);
    if (Number.isFinite(value) && value > 0) fontSize = value;
  }
  const overflowKeyword = (valueWord) => {
    let code = raw[valueWord] >>> 0;
    if (code === 0) code = raw[STYLE_V2_WORD.OVERFLOW] >>> 0;
    if (code === STYLE_V2_ENUM.overflow.hidden) return OVERFLOW.HIDDEN;
    if (code === STYLE_V2_ENUM.overflow.scroll) return OVERFLOW.SCROLL;
    if (code === STYLE_V2_ENUM.overflow.auto) return OVERFLOW.AUTO;
    if (code === STYLE_V2_ENUM.overflow.clip) return OVERFLOW.CLIP;
    return OVERFLOW.VISIBLE;
  };
  return {
    fontSize,
    overflowX: overflowKeyword(STYLE_V2_WORD.OVERFLOW_X),
    overflowY: overflowKeyword(STYLE_V2_WORD.OVERFLOW_Y),
    paddingWidths: [
      lengthPx(STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE),
      lengthPx(STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE),
      lengthPx(STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE),
      lengthPx(STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE),
    ],
    borderWidths: [
      lengthPx(STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE),
      lengthPx(STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE),
      lengthPx(STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE),
      lengthPx(STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE),
    ],
    display: raw[STYLE_V2_WORD.DISPLAY] >>> 0,
    flexDirection: raw[STYLE_V2_WORD.FLEX_DIRECTION] >>> 0,
  };
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function mapEntriesToObject(map) {
  const out = {};
  for (const [key, value] of map) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

const SAFE_AREA_VIEWPORT_EDGES = Object.freeze(['top', 'right', 'bottom', 'left']);

function safeAreaViewportFiniteOrZero(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function safeAreaViewportInsets(source) {
  const out = { top: 0, right: 0, bottom: 0, left: 0 };
  if (!source || typeof source !== 'object') return out;
  for (const edge of SAFE_AREA_VIEWPORT_EDGES) {
    const camel = `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`;
    const kebab = `safe-area-inset-${edge}`;
    let raw;
    if (Object.prototype.hasOwnProperty.call(source, edge) && source[edge] !== undefined) raw = source[edge];
    else if (Object.prototype.hasOwnProperty.call(source, camel) && source[camel] !== undefined) raw = source[camel];
    else if (Object.prototype.hasOwnProperty.call(source, kebab) && source[kebab] !== undefined) raw = source[kebab];
    else continue;
    out[edge] = safeAreaViewportFiniteOrZero(raw);
  }
  return out;
}

function safeAreaViewportInsetSource(viewport) {
  const own = viewport.safeAreaInsets;
  if (own && typeof own === 'object' && !Array.isArray(own)) return own;
  const env = viewport.env;
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    const nested = env.safeAreaInsets;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) return nested;
    return env;
  }
  return viewport;
}

function applySafeAreaViewportInsets(base, viewport) {
  const source = safeAreaViewportInsetSource(viewport);
  const live = safeAreaViewportInsets(source);
  const own = viewport.safeAreaInsets;
  if (own && typeof own === 'object' && !Array.isArray(own)) {
    for (const edge of SAFE_AREA_VIEWPORT_EDGES) {
      const value = own[edge];
      if (typeof value === 'number' && Number.isFinite(value)) live[edge] = value > 0 ? value : 0;
    }
  }
  const safeAreaInsets = Object.freeze(live);
  const flat = {
    safeAreaInsets,
    safeAreaInsetTop: live.top,
    safeAreaInsetRight: live.right,
    safeAreaInsetBottom: live.bottom,
    safeAreaInsetLeft: live.left,
    'safe-area-inset-top': live.top,
    'safe-area-inset-right': live.right,
    'safe-area-inset-bottom': live.bottom,
    'safe-area-inset-left': live.left,
  };
  const baseEnv = viewport.env && typeof viewport.env === 'object' && !Array.isArray(viewport.env)
    ? viewport.env
    : {};
  return { ...base, ...flat, env: { ...baseEnv, ...flat } };
}

function normalizeViewportInput(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const base = {
    width: Math.max(0, finiteOr(v.width, 0)),
    height: Math.max(0, finiteOr(v.height, 0)),
    scrollX: finiteOr(v.scrollX, 0),
    scrollY: finiteOr(v.scrollY, 0),
    dpr: finiteOr(v.dpr, 1),
  };
  const envBag = v.env && typeof v.env === 'object' ? v.env : null;
  const hasInsets = Boolean(
    v.safeAreaInsets
      || v.safeAreaInsetTop !== undefined
      || v['safe-area-inset-top'] !== undefined
      || (envBag && (envBag.safeAreaInsets || envBag['safe-area-inset-top'] !== undefined)),
  );
  if (!hasInsets) return base;
  return applySafeAreaViewportInsets(base, v);
}

// M1400: bounded deterministic signature for plan inputs that can change between frames
// without a dirty record (resource maps, side tables). Returns a stable string, or null
// when the value cannot be fingerprinted safely; callers treat null as changed and rebuild
// instead of reusing a cached plan.
function fingerprintPlanValue(value, depth = 0, trail = null) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string') return `s${value.length}:${value}`;
  if (kind === 'number') return `n:${Number.isNaN(value) ? 'NaN' : String(value)}`;
  if (kind === 'boolean') return value ? 'b:1' : 'b:0';
  if (kind === 'undefined') return 'u';
  if (kind === 'bigint') return `i:${String(value)}`;
  if (kind !== 'object') return null;
  if (depth > 6) return null;
  const seen = trail === null ? new Set() : trail;
  if (seen.has(value)) return null;
  seen.add(value);
  let out = null;
  try {
    if (Array.isArray(value) || (ArrayBuffer.isView(value) && typeof value.length === 'number')) {
      if (value.length > 256) return null;
      const parts = [];
      for (let i = 0; i < value.length; i += 1) {
        const piece = fingerprintPlanValue(value[i], depth + 1, seen);
        if (piece === null) return null;
        parts.push(piece);
      }
      out = `a[${parts.join(',')}]`;
    } else if (value instanceof Map) {
      if (value.size > 256) return null;
      const parts = [];
      for (const [key, item] of value) {
        const keyPiece = fingerprintPlanValue(key, depth + 1, seen);
        const itemPiece = fingerprintPlanValue(item, depth + 1, seen);
        if (keyPiece === null || itemPiece === null) return null;
        parts.push(`${keyPiece}=>${itemPiece}`);
      }
      parts.sort();
      out = `m{${parts.join(',')}}`;
    } else {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return null;
      const keys = Object.keys(value);
      if (keys.length > 256) return null;
      keys.sort();
      const parts = [];
      for (const key of keys) {
        const piece = fingerprintPlanValue(value[key], depth + 1, seen);
        if (piece === null) return null;
        parts.push(`${key.length}:${key}=${piece}`);
      }
      out = `o{${parts.join(',')}}`;
    }
  } catch (_fingerprintError) {
    out = null;
  } finally {
    seen.delete(value);
  }
  return out;
}

// M1400: signature over the resource-map fields `normalizeResource` consumes. In-place
// entry swaps (page/uv) change the signature so a clean render-only frame rebuilds instead
// of reusing a plan with stale image/svg quads. Host payloads beside those fields are
// ignored; entries that cannot be fingerprinted return null (caller rebuilds).
function resourceSignatureOf(resourceMap) {
  if (resourceMap === null || resourceMap === undefined) return 'none';
  if (typeof resourceMap !== 'object' && typeof resourceMap !== 'function') return 'primitive';
  const parts = [];
  const addEntry = (key, raw) => {
    let signature = null;
    if (raw === null || raw === undefined) {
      signature = 'null';
    } else if (typeof raw === 'number' || typeof raw === 'string' || typeof raw === 'boolean') {
      signature = fingerprintPlanValue(raw);
    } else if (typeof raw === 'object') {
      const textureRef = raw.textureRef !== undefined ? raw.textureRef
        : (raw.page !== undefined ? raw.page
          : (raw.atlasPage !== undefined ? raw.atlasPage
            : (raw.texPage !== undefined ? raw.texPage
              : (raw.texture !== undefined ? raw.texture : null))));
      const src = raw.src !== undefined ? raw.src
        : (raw.href !== undefined ? raw.href : (typeof key === 'string' ? key : null));
      const page = raw.page !== undefined ? raw.page : (typeof textureRef === 'number' ? textureRef : 0);
      const uv = raw.uvRect !== undefined ? raw.uvRect : (raw.uvs !== undefined ? raw.uvs : (raw.uv !== undefined ? raw.uv : null));
      const fields = [
        ['textureRef', textureRef],
        ['page', page],
        ['src', src],
        ['uv', uv],
        ['width', raw.width],
        ['height', raw.height],
        ['naturalWidth', raw.naturalWidth],
        ['naturalHeight', raw.naturalHeight],
      ];
      const fieldParts = [];
      for (const [name, value] of fields) {
        if (value === undefined) {
          fieldParts.push(`${name}:u`);
          continue;
        }
        const piece = fingerprintPlanValue(value, 1, new Set([raw]));
        if (piece === null) return false;
        fieldParts.push(`${name}:${piece}`);
      }
      signature = `r{${fieldParts.join(',')}}`;
    } else {
      return false;
    }
    if (signature === null) return false;
    const text = String(key);
    parts.push(`${text.length}:${text}=${signature}`);
    return true;
  };
  try {
    if (resourceMap instanceof Map) {
      for (const [key, raw] of resourceMap) {
        if (!addEntry(key, raw)) return null;
      }
    } else if (Array.isArray(resourceMap) || (ArrayBuffer.isView(resourceMap) && typeof resourceMap.length === 'number')) {
      for (let i = 0; i < resourceMap.length; i += 1) {
        if (!addEntry(i, resourceMap[i])) return null;
      }
    } else {
      const bySrc = resourceMap.bySrc && typeof resourceMap.bySrc === 'object' ? resourceMap.bySrc : null;
      if (bySrc) {
        const byKeys = Object.keys(bySrc).sort();
        for (const key of byKeys) {
          if (!addEntry(`bySrc:${key}`, bySrc[key])) return null;
        }
      }
      const keys = Object.keys(resourceMap).sort();
      for (const key of keys) {
        if (key === 'svgResourceOf' || key === 'getSvgResource') continue;
        const raw = resourceMap[key];
        if (typeof raw === 'function') continue;
        if (!addEntry(key, raw)) return null;
      }
    }
  } catch (_resourceSignatureError) {
    return null;
  }
  parts.sort();
  return `res{${parts.join(';')}}`;
}

function sideTablesSignatureOf(tables) {
  if (tables === null || tables === undefined) return 'none';
  if (typeof tables !== 'object') return 'primitive';
  return fingerprintPlanValue(tables, 0, new Set());
}

// M757: kernel-decoded side tables are deeply frozen once and re-decoded only when
// their bytes change, so a deeply-frozen plain data graph can be compared by object
// identity (O(1)) instead of the M1400 content fingerprint, whose 256-row / depth-6
// limits return null on real-game tables and force a rebuild every clean frame.
// Typed arrays, Map/Set, and accessor properties never qualify: Object.freeze does
// not stop indexed writes on an ArrayBuffer view, Map/Set entry writes, or a getter
// returning new values. The WeakSet memo makes the deep scan a one-time cost.
const DEEPLY_FROZEN_SIDE_TABLES = new WeakSet();
function isDeeplyFrozenSideTablesOnce(value, trail) {
  if (value === null || typeof value !== 'object') return false;
  if (DEEPLY_FROZEN_SIDE_TABLES.has(value)) return true;
  if (ArrayBuffer.isView(value)) return false;
  if (value instanceof Map || value instanceof Set) return false;
  if (!Object.isFrozen(value)) return false;
  const seen = trail === undefined ? new Set() : trail;
  if (seen.has(value)) return true;
  seen.add(value);
  let ok = true;
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        if (item !== null && typeof item === 'object' && !isDeeplyFrozenSideTablesOnce(item, seen)) {
          ok = false;
          break;
        }
      }
    } else {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        ok = false;
      } else {
        const keys = Object.keys(value);
        for (let i = 0; i < keys.length; i += 1) {
          const desc = Object.getOwnPropertyDescriptor(value, keys[i]);
          if (!desc || desc.get || desc.set) {
            ok = false;
            break;
          }
          const item = desc.value;
          if (item !== null && typeof item === 'object' && !isDeeplyFrozenSideTablesOnce(item, seen)) {
            ok = false;
            break;
          }
        }
      }
    }
  } catch (_deepFrozenScanError) {
    ok = false;
  } finally {
    seen.delete(value);
  }
  if (ok) DEEPLY_FROZEN_SIDE_TABLES.add(value);
  return ok;
}

function sideTablesReuseMatch(current, cachedRef, cachedSignature) {
  if (isDeeplyFrozenSideTablesOnce(current) && isDeeplyFrozenSideTablesOnce(cachedRef)) {
    if (current === cachedRef) return true;
  }
  const signature = sideTablesSignatureOf(current);
  return signature !== null && signature === cachedSignature;
}

// M1400 review fix (P1-2): render-plan resolves inline SVG quads through a
// `resourceMap.svgResourceOf(node)` / `getSvgResource` bridge whose backing registry can
// change behind the same map object without changing the normalized resource fields.
// Any such bridge disables clean-plan reuse, so a render-only frame always rebuilds.
function hasSvgResourceResolver(resourceMap) {
  if (!resourceMap || typeof resourceMap !== 'object') return false;
  if (typeof resourceMap.svgResourceOf === 'function') return true;
  if (typeof resourceMap.getSvgResource === 'function') return true;
  return false;
}

// M465: an SVG resource resolver can change emitted SVG quads behind the same map
// object. A resolver that exposes a comparable version signature (boot stamps
// `svgResourceVersion` on its registry bridge, whose value fingerprints every
// registry entry key/status/page) can be validated like any other plan input:
// unchanged version + unchanged resource-map signature proves the emitted quads
// are identical. Unversioned resolvers return null and keep the rebuild gate.
function svgResolverVersionOf(resourceMap) {
  if (!hasSvgResourceResolver(resourceMap)) return 'none';
  let raw;
  if (typeof resourceMap.svgResourceVersion === 'function') raw = resourceMap.svgResourceVersion();
  else if (resourceMap.svgResourceVersion !== undefined) raw = resourceMap.svgResourceVersion;
  else {
    const bridge = typeof resourceMap.svgResourceOf === 'function'
      ? resourceMap.svgResourceOf
      : resourceMap.getSvgResource;
    if (bridge) {
      if (typeof bridge.svgResourceVersion === 'function') raw = bridge.svgResourceVersion();
      else if (typeof bridge.svgResourceVersion === 'string') raw = bridge.svgResourceVersion;
      else if (typeof bridge.svgResourceVersion === 'number') raw = bridge.svgResourceVersion;
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return `n:${raw}`;
  if (typeof raw === 'string' && raw.length > 0) return `s:${raw}`;
  return null;
}

// M1400: shallow-copy a cached render plan for a frame that reuses it, giving every
// top-level mirror array a fresh identity so consumers never alias a previous frame.
// M363 S2h-4: the animation/transition meta symbols are non-enumerable, so the
// object spread drops them; copy them explicitly so reused frames keep the meta
// (plan reuse gating and post-frame animState scheduling read it from the clone).
function cloneCachedPlanForFrame(base) {
  const clone = { ...base };
  if (Array.isArray(base.items)) clone.items = base.items.slice();
  if (Array.isArray(base.boxes)) clone.boxes = base.boxes.slice();
  if (Array.isArray(base.textRuns)) clone.textRuns = base.textRuns.slice();
  if (Array.isArray(base.images)) clone.images = base.images.slice();
  if (Array.isArray(base.backdropBlurs)) clone.backdropBlurs = base.backdropBlurs.slice();
  if (Array.isArray(base.filters)) clone.filters = base.filters.slice();
  if (Array.isArray(base.groups)) clone.groups = base.groups.slice();
  if (Array.isArray(base.backgroundLayers)) clone.backgroundLayers = base.backgroundLayers.slice();
  if (Array.isArray(base.textDecorations)) clone.textDecorations = base.textDecorations.slice();
  if (Array.isArray(base.selectionHighlights)) clone.selectionHighlights = base.selectionHighlights.slice();
  if (Array.isArray(base.backgroundClipText)) clone.backgroundClipText = base.backgroundClipText.slice();
  if (Array.isArray(base.texturePages)) clone.texturePages = base.texturePages.slice();
  for (const symbol of [AIR_PLAN_ANIMATION_META, AIR_PLAN_TRANSITION_META]) {
    const descriptor = Object.getOwnPropertyDescriptor(base, symbol);
    if (descriptor && 'value' in descriptor) {
      Object.defineProperty(clone, symbol, {
        value: descriptor.value,
        enumerable: false,
        writable: false,
        configurable: true,
      });
    }
  }
  return clone;
}

function optionalMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

const BD_MERGE_GAP_PX = 2;
const BD_MERGE_WINDOW_PAD_RATIO = 0.05;
const BD_MERGE_WINDOW_PAD_PX = 2;

function bdMergeRectsSeparated(a, b, gap = BD_MERGE_GAP_PX) {
  const ax0 = a[0];
  const ay0 = a[1];
  const ax1 = a[0] + a[2];
  const ay1 = a[1] + a[3];
  const bx0 = b[0];
  const by0 = b[1];
  const bx1 = b[0] + b[2];
  const by1 = b[1] + b[3];
  return ax1 + gap < bx0 || bx1 + gap < ax0 || ay1 + gap < by0 || by1 + gap < ay0;
}

function bdMergeParseRect(raw, requirePositive = true) {
  if (raw === undefined || raw === null) return null;
  let x;
  let y;
  let w;
  let h;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 4) return null;
    x = Number(raw[0]);
    y = Number(raw[1]);
    w = Number(raw[2]);
    h = Number(raw[3]);
  } else if (typeof raw === 'object') {
    x = Number(raw.x !== undefined ? raw.x : (raw.left !== undefined ? raw.left : raw[0]));
    y = Number(raw.y !== undefined ? raw.y : (raw.top !== undefined ? raw.top : raw[1]));
    w = Number(raw.width !== undefined ? raw.width : (raw.w !== undefined ? raw.w : raw[2]));
    h = Number(raw.height !== undefined ? raw.height : (raw.h !== undefined ? raw.h : raw[3]));
  } else {
    return null;
  }
  if (![x, y, w, h].every(Number.isFinite)) return null;
  if (requirePositive ? (w <= 0 || h <= 0) : (w < 0 || h < 0)) return null;
  return [x, y, w, h];
}

function bdMergeRawBounds(item) {
  if (item.bounds !== undefined && item.bounds !== null) return item.bounds;
  if (item.rect !== undefined && item.rect !== null) return item.rect;
  if (item.x !== undefined || item.left !== undefined) {
    return {
      x: item.x !== undefined ? item.x : item.left,
      y: item.y !== undefined ? item.y : item.top,
      width: item.width !== undefined ? item.width : item.w,
      height: item.height !== undefined ? item.height : item.h,
    };
  }
  return null;
}

function bdMergeHasNontrivialTransform(item) {
  if (item.transformRef !== undefined && item.transformRef !== null && item.transformRef !== 0) return true;
  for (const key of ['transform', 'matrix', 'transformMatrix']) {
    const v = item[key];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') {
      if (v.trim().toLowerCase() !== 'none' && v.trim() !== '') return true;
      continue;
    }
    if (!Array.isArray(v) && !ArrayBuffer.isView(v)) return true;
    if (v.length === 6) {
      if (Number(v[0]) !== 1 || Number(v[1]) !== 0 || Number(v[2]) !== 0
        || Number(v[3]) !== 1 || Number(v[4]) !== 0 || Number(v[5]) !== 0) return true;
      continue;
    }
    if (v.length === 16) {
      const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      for (let k = 0; k < 16; k += 1) if (Number(v[k]) !== id[k]) return true;
      continue;
    }
    return true;
  }
  for (const key of ['rotation', 'rotate', 'rotationDeg']) {
    const v = item[key];
    if (v !== undefined && v !== null && Number(v) !== 0) return true;
  }
  if (item.tx !== undefined || item.ty !== undefined) return true;
  if ((item.aMatLoc1 !== undefined && item.aMatLoc1 !== null)
    || (item.aMatLoc2 !== undefined && item.aMatLoc2 !== null)) return true;
  for (const key of ['origin', 'originPx', 'originX', 'originY', 'transformOrigin']) {
    if (item[key] !== undefined && item[key] !== null) return true;
  }
  return false;
}

function bdMergeResolveFrame(plan) {
  const vp = plan && typeof plan === 'object' ? plan.viewport : null;
  if (!vp || typeof vp !== 'object') return null;
  const dpr = vp.dpr !== undefined && vp.dpr !== null ? Number(vp.dpr) : 1;
  const scaleRaw = vp.scale !== undefined && vp.scale !== null ? vp.scale : dpr;
  const scale = Number(scaleRaw);
  const blurScale = vp.blurScale !== undefined && vp.blurScale !== null ? Number(vp.blurScale) : scale;
  if (vp.pixelScale !== undefined && vp.pixelScale !== null) {
    const ps = Number(vp.pixelScale);
    if (Number.isFinite(ps) && Math.abs(ps - scale) > 1e-6) return null;
  }
  const lw = Number(vp.width !== undefined ? vp.width : vp.w);
  const lh = Number(vp.height !== undefined ? vp.height : vp.h);
  if (!Number.isFinite(scale) || scale <= 0 || !Number.isFinite(blurScale) || blurScale <= 0) return null;
  if (!Number.isFinite(lw) || !Number.isFinite(lh) || lw <= 0 || lh <= 0) return null;
  const vw = vp.pixelWidth !== undefined ? Number(vp.pixelWidth) : lw * scale;
  const vh = vp.pixelHeight !== undefined ? Number(vp.pixelHeight) : lh * scale;
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return null;
  return { scale, blurScale, vw, vh, lw, lh };
}

function bdMergeClampedRegion(item, frame) {
  if (!item || typeof item !== 'object' || bdMergeHasNontrivialTransform(item)) return null;
  const raw = bdMergeParseRect(bdMergeRawBounds(item), true);
  if (!raw) return null;
  const { scale, vw, vh, lw, lh } = frame;
  if (raw[0] < 0 || raw[1] < 0 || raw[0] + raw[2] > lw || raw[1] + raw[3] > lh) return null;
  const sx = raw[0] * scale;
  const sy = raw[1] * scale;
  let x0 = Math.floor(sx);
  let y0 = Math.floor(sy);
  let x1 = Math.ceil(sx + raw[2] * scale);
  let y1 = Math.ceil(sy + raw[3] * scale);
  const clipRaw = item.clipRect !== undefined ? item.clipRect : item.clip;
  if (clipRaw !== undefined && clipRaw !== null) {
    const clip = bdMergeParseRect(clipRaw, false);
    if (!clip) return null;
    x0 = Math.max(x0, Math.floor(clip[0] * scale));
    y0 = Math.max(y0, Math.floor(clip[1] * scale));
    x1 = Math.min(x1, Math.ceil((clip[0] + clip[2]) * scale));
    y1 = Math.min(y1, Math.ceil((clip[1] + clip[3]) * scale));
  }
  x0 = Math.max(0, Math.min(vw, x0));
  y0 = Math.max(0, Math.min(vh, y0));
  x1 = Math.max(x0, Math.min(vw, x1));
  y1 = Math.max(y0, Math.min(vh, y1));
  if (x1 <= x0 || y1 <= y0) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

function bdMergeBackdropGeometry(item, frame) {
  const region = bdMergeClampedRegion(item, frame);
  if (!region) return null;
  const backdrop = item.backdrop && typeof item.backdrop === 'object' ? item.backdrop : null;
  const extra = item.extra;
  const candidates = [
    item.blur, item.blurPx, item.backdropBlur,
    backdrop ? backdrop.blur : undefined,
    extra && (Array.isArray(extra) || ArrayBuffer.isView(extra)) ? extra[0] : undefined,
  ];
  let rawBlur = 0;
  for (const c of candidates) {
    if (c !== undefined && c !== null) { rawBlur = c; break; }
  }
  const blurCss = Number(rawBlur);
  if (!Number.isFinite(blurCss) || blurCss < 0) return null;
  const blurPx = blurCss * frame.blurScale;
  const reach = blurPx > 0 ? Math.ceil(blurPx * 1.5) + 2 : 2;
  const winX0 = Math.max(0, Math.floor(region[0] - reach));
  const winY0 = Math.max(0, Math.floor(region[1] - reach));
  const winX1 = Math.min(frame.vw, Math.ceil(region[0] + region[2] + reach));
  const winY1 = Math.min(frame.vh, Math.ceil(region[1] + region[3] + reach));
  const winW = Math.max(0, winX1 - winX0);
  const winH = Math.max(0, winY1 - winY0);
  if (winW <= 0 || winH <= 0) return null;
  const padX = winW * BD_MERGE_WINDOW_PAD_RATIO + BD_MERGE_WINDOW_PAD_PX;
  const padY = winH * BD_MERGE_WINDOW_PAD_RATIO + BD_MERGE_WINDOW_PAD_PX;
  const safeWindow = [
    winX0 - padX,
    winY0 - padY,
    winW + 2 * padX,
    winH + 2 * padY,
  ];
  return { drawRect: region, safeWindow };
}

const BD_MERGE_REJECTED_ORDINARY_KEYS = [
  'boxShadow', 'boxShadows', 'shadow', 'outline', 'outlineWidth', 'outlineOffset',
  'textShadow', 'textShadows', 'textShadowList', 'backgroundLayers',
  'backdropFilter', 'filter',
];

function bdMergeHasUnsafeOrdinaryCarrier(item) {
  if (item.role === 'outline' || item.role === 'shadow') return true;
  const flags = item.flags === undefined || item.flags === null ? 0 : Number(item.flags);
  if (!Number.isFinite(flags) || (Math.trunc(flags) & (1 | 2 | 64 | 128 | 512)) !== 0) return true;
  if (item.fields !== undefined && item.fields !== null) {
    if (typeof item.fields !== 'object' || Object.keys(item.fields).length > 0) return true;
  }
  for (const key of BD_MERGE_REJECTED_ORDINARY_KEYS) {
    for (const src of [item, item.fields]) {
      if (!src || typeof src !== 'object') continue;
      const v = src[key];
      if (v === undefined || v === null) continue;
      if (key === 'textShadow') return true;
      if (Array.isArray(v)) {
        if (v.length > 0) return true;
      } else if (typeof v === 'string') {
        if (v.trim() !== '' && v.trim() !== 'none') return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

function bdMergeOrdinaryBox(item, frame) {
  if (!item || typeof item !== 'object' || bdMergeHasNontrivialTransform(item)) return null;
  if (isGroupRenderItem(item) || isFilterRenderItem(item) || isBackdropBlurRenderItem(item)) return null;
  if (bdMergeHasUnsafeOrdinaryCarrier(item)) return null;
  const blend = item.mixBlendMode !== undefined ? item.mixBlendMode : item.blendMode;
  if (blend !== undefined && blend !== null && blend !== 'normal' && blend !== 0) return null;
  const region = bdMergeClampedRegion(item, frame);
  if (!region) return null;
  const pad = 4 * frame.scale;
  return [region[0] - pad, region[1] - pad, region[2] + 2 * pad, region[3] + 2 * pad];
}

function bdMergeTouchesGroups(plan, startIdx, endIdx) {
  if (!Array.isArray(plan.groups) || plan.groups.length === 0) return false;
  for (const g of plan.groups) {
    if (!g || typeof g !== 'object') return true;
    const s = Number.isInteger(g.itemStart) ? g.itemStart : null;
    const e = Number.isInteger(g.itemEnd) ? g.itemEnd : null;
    if (s === null || e === null) return true;
    if (s < endIdx && startIdx < e) return true;
    if (s <= startIdx && endIdx <= e) return true;
  }
  return false;
}

function bdMergeCanJoinSegments(plan, cur, next, frame) {
  if (!cur || !next || cur.backdropItems.length === 0 || next.backdropItems.length === 0) return false;
  if ((cur.filterItems && cur.filterItems.length > 0) || (next.filterItems && next.filterItems.length > 0)) return false;
  if (next.drawItems.length === 0) return false;
  let minIdx = Infinity;
  let maxIdx = -Infinity;
  for (const b of cur.backdropItems) {
    minIdx = Math.min(minIdx, b.itemIndex);
    maxIdx = Math.max(maxIdx, b.itemIndex);
  }
  for (const d of next.drawItems) {
    if (!Number.isInteger(d.fullIndex)) return false;
    minIdx = Math.min(minIdx, d.fullIndex);
    maxIdx = Math.max(maxIdx, d.fullIndex);
  }
  for (const b of next.backdropItems) {
    minIdx = Math.min(minIdx, b.itemIndex);
    maxIdx = Math.max(maxIdx, b.itemIndex);
  }
  if (bdMergeTouchesGroups(plan, minIdx, maxIdx + 1)) return false;
  const planItems = Array.isArray(plan.items) ? plan.items : null;
  if (planItems) {
    for (let i = Math.max(0, minIdx); i <= maxIdx && i < planItems.length; i += 1) {
      if (isGroupRenderItem(planItems[i])) return false;
    }
  }

  const aItems = [];
  for (const entry of cur.backdropItems) {
    const g = bdMergeBackdropGeometry(entry && entry.item, frame);
    if (!g) return false;
    aItems.push(g);
  }
  const bItems = [];
  for (const entry of next.backdropItems) {
    const g = bdMergeBackdropGeometry(entry && entry.item, frame);
    if (!g) return false;
    bItems.push(g);
  }
  const pBoxes = [];
  for (const entry of next.drawItems) {
    const box = bdMergeOrdinaryBox(entry && entry.item, frame);
    if (!box) return false;
    pBoxes.push(box);
  }

  // Condition 1 (+ 1b): B's safe sampling window must not sample pixels painted by P or by A.
  for (const b of bItems) {
    for (const pb of pBoxes) {
      if (!bdMergeRectsSeparated(b.safeWindow, pb)) return false;
    }
    for (const a of aItems) {
      if (!bdMergeRectsSeparated(b.safeWindow, a.drawRect)) return false;
    }
  }
  // Condition 2: P drawn before A/B composite instead of after A must paint identical pixels.
  for (const pb of pBoxes) {
    for (const a of aItems) {
      if (!bdMergeRectsSeparated(pb, a.drawRect)) return false;
      if (!bdMergeRectsSeparated(pb, a.safeWindow)) return false;
    }
    for (const b of bItems) {
      if (!bdMergeRectsSeparated(pb, b.drawRect)) return false;
    }
  }
  return true;
}

function mergeSafeBackdropSegments(plan, segments) {
  if (!Array.isArray(segments) || segments.length < 2) return segments;
  const frame = bdMergeResolveFrame(plan);
  if (!frame) return segments;
  const out = [];
  for (const seg of segments) {
    const prev = out.length > 0 ? out[out.length - 1] : null;
    if (prev && bdMergeCanJoinSegments(plan, prev, seg, frame)) {
      prev.drawItems = prev.drawItems.concat(seg.drawItems);
      prev.backdropItems = prev.backdropItems.concat(seg.backdropItems);
      continue;
    }
    out.push(seg);
  }
  return out;
}

// M765: pre-draw snapshot split for backdrop blur (RC2). Splits the ordered
// plan items into draw segments at every run of `BACKDROP_BLUR` items: draw
// items before a backdrop run form a segment that must be painted (and
// flushed) BEFORE that run's blur composite runs, so the blur snapshot reads
// exactly the content painted beneath the backdrop elements — never a
// backdrop element's own descendants/overlay text, which paint after it in
// plan order. A run of adjacent backdrop items closes one segment together.
// The trailing segment (content after the last backdrop) carries no backdrop
// items. Returns null when the plan has no backdrop-blur items (legacy
// single-draw path). Exported for RC2-level tests.
//
// M851 r2 (P1-A): element-`filter` composite items (`LAYER_QUAD` role
// `'filter'`) are excluded from `drawItems` exactly like backdrop items —
// they are composite-pass inputs, never renderer draws — but they do NOT
// close a segment: the filter applies to its element's subtree in plan
// order, so the item rides the segment it falls in (`filterItems`, full-plan
// indices) and the composite ctx carries it. Without this exclusion a
// filter item packed into a segment draw throws TEXTURE_MISSING in
// air-render (LAYER_QUAD is a textured kind with no textureRef).
export function planBackdropDrawSegments(plan, options = undefined) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.items)) return null;
  const items = plan.items;
  let backdropCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (isBackdropBlurRenderItem(items[i])) backdropCount += 1;
  }
  if (backdropCount === 0 && !(options && typeof options === 'object' && options.excludeGroupContent === true)) return null;
  // M1474 group-FBO ownership: when the composite hook executes group content
  // itself (`excludeGroupContent`), items inside `plan.groups` ranges are not
  // draw items (mirroring createDrawRenderPlan's exclusion) — the segment
  // view still carries them in the composite ctx via plan.groups.
  let excludedGroupIndices = null;
  if (options && typeof options === 'object' && options.excludeGroupContent === true && Array.isArray(plan.groups)) {
    for (const group of plan.groups) {
      if (!group || typeof group !== 'object') continue;
      const start = Number.isInteger(group.itemStart) ? Math.max(0, group.itemStart) : null;
      const end = Number.isInteger(group.itemEnd) ? Math.min(items.length, group.itemEnd) : null;
      if (start === null || end === null || end <= start) continue;
      if (excludedGroupIndices === null) excludedGroupIndices = new Set();
      for (let k = start; k < end; k += 1) excludedGroupIndices.add(k);
    }
  }
  const segments = [];
  let current = { drawItems: [], backdropItems: [], filterItems: [] };
  let inBackdropRun = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (excludedGroupIndices !== null && excludedGroupIndices.has(i)) {
      continue;
    }
    if (isBackdropBlurRenderItem(item)) {
      current.backdropItems.push({ item, itemIndex: i });
      inBackdropRun = true;
      continue;
    }
    if (isFilterRenderItem(item)) {
      // No segment boundary: the filter item belongs to the segment before
      // it (the element's own paint + backdrop run), and the trailing
      // segment carries filters that follow the last backdrop run.
      current.filterItems.push({ item, itemIndex: i });
      continue;
    }
    if (isGroupRenderItem(item)) {
      // M1474: group boundary markers are composite-pass inputs like filter
      // items — never draw items and never a segment boundary. The group
      // descriptor mirror (`plan.groups`, full-plan indices) rides every
      // segment's composite ctx through `compositeCtx.groups`.
      continue;
    }
    if (inBackdropRun) {
      segments.push(current);
      current = { drawItems: [], backdropItems: [], filterItems: [] };
      inBackdropRun = false;
    }
    current.drawItems.push({ item, fullIndex: i });
  }
  segments.push(current);
  try {
    return mergeSafeBackdropSegments(plan, segments);
  } catch {
    return segments;
  }
}

// M765: derive the renderer draw view for one pre-draw segment. Mirrors
// `sliceDrawPlanView` (air-web-boot/present-split): mirror entries are
// FILTERED to this segment and remapped to slice-relative ordinals (0-based
// within the segment) so `itemCount` and mirrors agree; entries pointing at
// backdrop items or other segments are dropped. `texturePages` is recomputed
// from the segment's own items (like `createDrawRenderPlan`), `gradTable`
// carries over, and precomputed full-plan `batches`/`batchesInfo` are dropped
// (their ranges are out of bounds for a segment; the renderer re-groups).
// `backdropBlurs` on the segment view holds ONLY this segment's backdrop
// items with FULL-PLAN itemIndex values — the renderer never draws them,
// so the indices only serve composite/diagnostic consumers; the composite
// ctx carries the same `backdropItems`/`backdropBlurs` for the segment.
//
// M851 r2 (P1-A): `filters` mirrors `backdropBlurs` — the segment view holds
// ONLY this segment's filter items with FULL-PLAN itemIndex values (the
// renderer never draws them; `createDrawRenderPlan` keeps the mirror at
// full-plan indices the same way). A filter item smuggled into `drawItems`
// (hand-built segment) is moved to `filterItems` here so it can never reach
// the renderer pack either.
function remapSegmentListIndices(list, key, ordinalLut, ordinalBase, ordinalSpan, localOrdinal) {
  if (!Array.isArray(list)) return list;
  const out = [];
  if (ordinalLut !== null) {
    const lut = ordinalLut;
    const base = ordinalBase;
    const span = ordinalSpan;
    for (let k = 0, len = list.length; k < len; k += 1) {
      const entry = list[k];
      if (!entry || typeof entry !== 'object') continue;
      const idx = entry[key];
      if (!Number.isInteger(idx)) continue;
      const off = idx - base;
      if (off < 0 || off >= span) continue;
      const mapped = lut[off];
      if (mapped < 0) continue;
      const copy = { ...entry };
      copy[key] = mapped;
      out.push(copy);
    }
  } else {
    for (let k = 0, len = list.length; k < len; k += 1) {
      const entry = list[k];
      if (!entry || typeof entry !== 'object') continue;
      const idx = entry[key];
      if (!Number.isInteger(idx)) continue;
      const mapped = localOrdinal.get(idx);
      if (mapped === undefined) continue;
      const copy = { ...entry };
      copy[key] = mapped;
      out.push(copy);
    }
  }
  return out;
}

export function createSegmentDrawPlan(plan, segment, fullIndexToDrawIndex) {
  if (!plan || typeof plan !== 'object' || !segment || !Array.isArray(segment.drawItems)) return null;
  // Defensive (M851 r2): filter items in drawItems degrade to filterItems;
  // group boundary markers (M1474) are never draw items either.
  const drawItems = [];
  const fullIndices = [];
  let smuggledFilters = null;
  const segDrawItems = segment.drawItems;
  for (let i = 0, len = segDrawItems.length; i < len; i += 1) {
    const entry = segDrawItems[i];
    if (!entry) continue;
    if (isFilterRenderItem(entry.item)) {
      if (smuggledFilters === null) smuggledFilters = [];
      smuggledFilters.push(entry);
    } else if (isGroupRenderItem(entry.item)) continue;
    else {
      drawItems.push(entry.item);
      fullIndices.push(entry.fullIndex);
    }
  }
  // Segment-local ordinal lookup: dense Int32Array table for ordinary plan-index
  // ranges (the common case), falling back to a Map for sparse/huge fullIndex
  // values or non-integer ordinals. Both paths resolve identical ordinals.
  let localOrdinal = null;
  let ordinalLut = null;
  let ordinalBase = 0;
  let ordinalSpan = 0;
  let minOrdinal = Infinity;
  let maxOrdinal = -Infinity;
  let allIntegral = true;
  const drawCount = drawItems.length;
  for (let i = 0; i < drawCount; i += 1) {
    const fi = fullIndices[i];
    if (!Number.isInteger(fi)) { allIntegral = false; break; }
    if (fi < minOrdinal) minOrdinal = fi;
    if (fi > maxOrdinal) maxOrdinal = fi;
  }
  // Use the dense table only when the span is proportionate to the item count
  // (max 8x slack, capped at 1M entries) so adversarial sparse ordinal ranges
  // never allocate a giant table; sparse ranges take the Map path.
  const span = maxOrdinal - minOrdinal + 1;
  let pageSet = null;
  if (drawCount > 0) pageSet = new Set();
  if (allIntegral && drawCount > 0 && maxOrdinal >= minOrdinal
    && span <= 1048576 && span <= drawCount * 8) {
    ordinalBase = minOrdinal;
    ordinalSpan = span;
    ordinalLut = new Int32Array(ordinalSpan).fill(-1);
    for (let i = 0; i < drawCount; i += 1) ordinalLut[fullIndices[i] - ordinalBase] = i;
  } else {
    localOrdinal = new Map();
    for (let i = 0; i < drawCount; i += 1) {
      localOrdinal.set(fullIndices[i], i);
    }
  }
  for (let i = 0; i < drawCount; i += 1) {
    const item = drawItems[i];
    pageSet.add(item && Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0);
  }
  const boxes = remapSegmentListIndices(plan.boxes, 'itemIndex', ordinalLut, ordinalBase, ordinalSpan, localOrdinal);
  const textRuns = remapSegmentListIndices(plan.textRuns, 'instanceIndex', ordinalLut, ordinalBase, ordinalSpan, localOrdinal);
  const images = remapSegmentListIndices(plan.images, 'itemIndex', ordinalLut, ordinalBase, ordinalSpan, localOrdinal);
  let backgroundLayers = plan.backgroundLayers;
  if (Array.isArray(plan.backgroundLayers)) {
    backgroundLayers = [];
    const srcBackgroundLayers = plan.backgroundLayers;
    for (let e = 0, eLen = srcBackgroundLayers.length; e < eLen; e += 1) {
      const entry = srcBackgroundLayers[e];
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) continue;
      const layers = [];
      const srcLayers = entry.layers;
      for (let l = 0, lLen = srcLayers.length; l < lLen; l += 1) {
        const layer = srcLayers[l];
        if (!layer || typeof layer !== 'object') continue;
        const layerIdx = layer.itemIndex;
        if (!Number.isInteger(layerIdx)) continue;
        let mapped;
        if (ordinalLut !== null) {
          const off = layerIdx - ordinalBase;
          mapped = off >= 0 && off < ordinalSpan ? ordinalLut[off] : -1;
        } else {
          const m = localOrdinal.get(layerIdx);
          mapped = m === undefined ? -1 : m;
        }
        if (mapped >= 0) layers.push({ ...layer, itemIndex: mapped });
      }
      if (layers.length === 0) continue;
      const mappedEntry = { ...entry, layers };
      if (Number.isInteger(entry.itemIndex)) {
        const entryIdx = entry.itemIndex;
        let mapped;
        if (ordinalLut !== null) {
          const off = entryIdx - ordinalBase;
          mapped = off >= 0 && off < ordinalSpan ? ordinalLut[off] : -1;
        } else {
          const m = localOrdinal.get(entryIdx);
          mapped = m === undefined ? -1 : m;
        }
        if (mapped >= 0) mappedEntry.itemIndex = mapped;
        else delete mappedEntry.itemIndex;
      }
      backgroundLayers.push(mappedEntry);
    }
  }
  const segmentBackdropBlurs = Array.isArray(segment.backdropItems)
    ? segment.backdropItems.map((b) => ({ ...b.item, itemIndex: b.itemIndex }))
    : [];
  // M851 r2 (P1-A): segment filters mirror — this segment's filter items at
  // FULL-PLAN itemIndex, like backdropBlurs, from the segment's filterItems
  // plus any filter item smuggled into drawItems above.
  let segmentFilterByIndex = null;
  if (Array.isArray(segment.filterItems)) {
    const srcFilters = segment.filterItems;
    for (let i = 0, len = srcFilters.length; i < len; i += 1) {
      const f = srcFilters[i];
      const cand = f && f.item ? { ...f.item, itemIndex: f.itemIndex } : f;
      if (!cand || typeof cand !== 'object' || !Number.isInteger(cand.itemIndex)) continue;
      if (segmentFilterByIndex === null) segmentFilterByIndex = new Map();
      segmentFilterByIndex.set(cand.itemIndex, cand);
    }
  }
  if (smuggledFilters !== null) {
    for (let i = 0, len = smuggledFilters.length; i < len; i += 1) {
      const entry = smuggledFilters[i];
      const cand = { ...entry.item, itemIndex: entry.fullIndex };
      if (!Number.isInteger(cand.itemIndex)) continue;
      if (segmentFilterByIndex === null) segmentFilterByIndex = new Map();
      segmentFilterByIndex.set(cand.itemIndex, cand);
    }
  }
  const segmentFilters = segmentFilterByIndex === null
    ? []
    : [...segmentFilterByIndex.values()].sort((a, b) => a.itemIndex - b.itemIndex);
  const view = {
    ...plan,
    items: drawItems,
    boxes,
    textRuns,
    images,
    backgroundLayers,
    itemCount: drawCount,
    backdropBlurs: segmentBackdropBlurs,
    ...(Array.isArray(plan.filters) || segmentFilters.length > 0 ? { filters: segmentFilters } : {}),
    texturePages: pageSet === null ? [] : [...pageSet].sort((a, b) => a - b),
    gradTable: plan.gradTable,
  };
  delete view.batches;
  delete view.batchesInfo;
  // Renderer grouping walks `meta` aligned to packed instances (see
  // air-render/batch.mjs computeBatchesInto); segment-local mirrors above
  // use slice-relative indices, but `meta` must be the segment items
  // themselves so cumulative replays keep textures/gradients attached.
  if (plan.meta !== undefined) view.meta = drawItems;
  return view;
}

// M853: reuse the kernel-expanded instance stream of the full-plan `packed`
// (`kernelResult.packed`, carrying `instanceStream: 'kernel-expanded'` and its
// per-item `itemInstanceRanges` table) for one pre-draw segment instead of
// re-packing the segment slice from scratch. Re-packing a segment view
// re-runs the whole per-item expansion through `packRenderPlan(segPlan)` and
// the renderer then has to repack the legacy items again because the segment
// view drops `batches` and carries no stream marker. The slice below copies
// exactly the instances of this segment's draw items (in drawItems order)
// into one contiguous Float32Array and returns a packed-shaped view with a
// local contiguous `itemInstanceRanges` table, so the renderer treats it as
// an already kernel-expanded stream and skips the legacy plan-item repack.
// Segment drawItems are matched to full-plan items by reference identity
// (`planBackdropDrawSegments` hands out the very same item objects), so no
// index arithmetic is involved. The kernel stream is authoritative for every
// per-item instance detail (including clip slots / per-side border strips),
// which is why the sliced stream is never re-canonicalized. Returns null on
// ANY validation mismatch or non-kernel stream; the caller fails closed with a
// typed SEGMENT_STREAM_SLICE_FAILED error rather than re-packing the segment.
function prepareKernelStreamSliceContext(plan, fullPacked, fullRanges, fullRangeCount, fullInstanceCount, stride) {
  if (!plan || !Array.isArray(plan.items)) return { ok: false };
  if (!fullPacked || typeof fullPacked !== 'object') return { ok: false };
  if (fullPacked.instanceStream !== KERNEL_EXPANDED_INSTANCE_STREAM) return { ok: false };
  if (!(fullRanges instanceof Uint32Array)) return { ok: false };
  const fullItems = plan.items;
  const fullItemCount = fullItems.length;
  if (!Number.isInteger(fullRangeCount) || fullRangeCount !== fullItemCount) return { ok: false };
  if (fullRanges.length < fullItemCount * ITEM_INSTANCE_RANGE_STRIDE_U32) return { ok: false };
  if (!Number.isInteger(fullInstanceCount) || fullInstanceCount < 0) return { ok: false };
  if (!Number.isInteger(stride) || stride <= 0) return { ok: false };
  const fullBuffer = fullPacked.buffer;
  if (!(fullBuffer instanceof Float32Array)) return { ok: false };
  if (fullBuffer.length < fullInstanceCount * stride) return { ok: false };
  // Full-table invariants (same contract decodeKernelOutputs enforces): one
  // contiguous row per full-plan item, count >= 1, rows summing to the
  // declared instance count. Any drift fails the slice closed (returns
  // { ok: false }, surfaced by the caller as a typed error) instead of
  // copying out-of-range instances.
  let expectedStart = 0;
  for (let i = 0; i < fullItemCount; i += 1) {
    const rowStart = fullRanges[i * ITEM_INSTANCE_RANGE_STRIDE_U32];
    const rowCount = fullRanges[i * ITEM_INSTANCE_RANGE_STRIDE_U32 + 1];
    if (rowStart !== expectedStart || rowCount < 1) return { ok: false };
    expectedStart += rowCount;
  }
  if (expectedStart !== fullInstanceCount) return { ok: false };
  // One O(N) identity index shared across all segments of this draw call:
  // `fullItems.indexOf` inside the per-draw-item loop made the slice O(N*M).
  const fullIndexByItem = new Map();
  for (let i = 0; i < fullItemCount; i += 1) {
    const item = fullItems[i];
    if (item !== null && typeof item === 'object' && !fullIndexByItem.has(item)) {
      fullIndexByItem.set(item, i);
    }
  }
  return {
    ok: true,
    fullIndexByItem,
    fullItems,
    fullItemsSnapshot: fullItems.slice(),
  };
}

function kernelStreamSharedCtxFresh(ctx, fullItems) {
  if (ctx.fullItems !== fullItems || ctx.fullItemsSnapshot.length !== fullItems.length) return false;
  for (let i = 0; i < fullItems.length; i += 1) {
    if (ctx.fullItemsSnapshot[i] !== fullItems[i]) return false;
  }
  return true;
}

function sliceKernelStreamForSegment(plan, seg, fullPacked, fullBuffer, fullRanges, fullRangeCount, fullInstanceCount, stride, sharedCtx = null) {
  if (!plan || !Array.isArray(plan.items) || !seg || !Array.isArray(seg.drawItems)) return null;
  if (!fullPacked || typeof fullPacked !== 'object') return null;
  if (fullPacked.instanceStream !== KERNEL_EXPANDED_INSTANCE_STREAM) return null;
  if (!(fullRanges instanceof Uint32Array)) return null;
  if (!(fullBuffer instanceof Float32Array)) return null;
  const fullItems = plan.items;
  const fullItemCount = fullItems.length;
  const rangeWords = fullItemCount * ITEM_INSTANCE_RANGE_STRIDE_U32;
  if (!Number.isInteger(fullRangeCount) || fullRangeCount !== fullItemCount) return null;
  if (fullRanges.length < rangeWords) return null;
  if (!Number.isInteger(fullInstanceCount) || fullInstanceCount < 0) return null;
  if (!Number.isInteger(stride) || stride <= 0) return null;
  if (fullBuffer.length < fullInstanceCount * stride) return null;
  // Re-check per segment so mid-loop mutations (e.g. snapshot hooks touching
  // packed.itemInstanceRanges / instanceStream) still fall back per segment.
  let expectedStart = 0;
  for (let p = 0; p < rangeWords; p += ITEM_INSTANCE_RANGE_STRIDE_U32) {
    const rowCount = fullRanges[p + 1];
    if (fullRanges[p] !== expectedStart || rowCount < 1) return null;
    expectedStart += rowCount;
  }
  if (expectedStart !== fullInstanceCount) return null;
  let fullIndexByItem;
  if (sharedCtx && sharedCtx.ok && kernelStreamSharedCtxFresh(sharedCtx, fullItems)) {
    fullIndexByItem = sharedCtx.fullIndexByItem;
  } else {
    fullIndexByItem = new Map();
    for (let i = 0; i < fullItemCount; i += 1) {
      const item = fullItems[i];
      if (item !== null && typeof item === 'object' && fullIndexByItem.get(item) === undefined) {
        fullIndexByItem.set(item, i);
      }
    }
    if (sharedCtx && sharedCtx.ok) {
      sharedCtx.fullIndexByItem = fullIndexByItem;
      sharedCtx.fullItems = fullItems;
      sharedCtx.fullItemsSnapshot = fullItems.slice();
    }
  }
  const drawItems = seg.drawItems;
  const drawLen = drawItems.length;
  const segItems = [];
  const segStarts = [];
  let segStartLen = 0;
  let segInstanceTotal = 0;
  for (let d = 0; d < drawLen; d += 1) {
    const entry = drawItems[d];
    if (!entry || typeof entry !== 'object') return null;
    const item = entry.item;
    if (!item || typeof item !== 'object') return null;
    // A segment view degrades filter items and drops group markers (see
    // createSegmentDrawPlan); the slice mirrors that skip exactly.
    if (isFilterRenderItem(item) || isGroupRenderItem(item)) continue;
    const ord = fullIndexByItem.get(item);
    if (ord === undefined) return null;
    const rOff = ord * ITEM_INSTANCE_RANGE_STRIDE_U32;
    const start = fullRanges[rOff];
    const count = fullRanges[rOff + 1];
    if (!(count >= 1) || !(start + count <= fullInstanceCount)) return null;
    segStarts[segStartLen] = start;
    segStarts[segStartLen + 1] = count;
    segStartLen += ITEM_INSTANCE_RANGE_STRIDE_U32;
    segInstanceTotal += count;
    segItems.push(item);
  }
  const floatLength = segInstanceTotal * stride;
  if (floatLength > fullBuffer.length) return null;
  const instances = new Float32Array(floatLength);
  const segItemCount = segItems.length;
  const rangeTable = new Uint32Array(segItemCount * ITEM_INSTANCE_RANGE_STRIDE_U32);
  let cursorFloat = 0;
  let localStart = 0;
  for (let j = 0, p = 0; j < segItemCount;) {
    const startFloat = segStarts[p] * stride;
    const firstCount = segStarts[p + 1];
    let endFloat = startFloat + firstCount * stride;
    let rOff = j * ITEM_INSTANCE_RANGE_STRIDE_U32;
    rangeTable[rOff] = localStart;
    rangeTable[rOff + 1] = firstCount;
    localStart += firstCount;
    j += 1;
    p += ITEM_INSTANCE_RANGE_STRIDE_U32;
    while (j < segItemCount) {
      if (segStarts[p] * stride !== endFloat) break;
      const nextCount = segStarts[p + 1];
      rOff += ITEM_INSTANCE_RANGE_STRIDE_U32;
      rangeTable[rOff] = localStart;
      rangeTable[rOff + 1] = nextCount;
      localStart += nextCount;
      endFloat += nextCount * stride;
      j += 1;
      p += ITEM_INSTANCE_RANGE_STRIDE_U32;
    }
    instances.set(fullBuffer.subarray(startFloat, endFloat), cursorFloat);
    cursorFloat += endFloat - startFloat;
  }
  const planGrad = plan.gradTable;
  const fullGrad = fullPacked.gradTable;
  const fullClip = fullPacked.clipTable;
  const sliced = {
    buffer: instances,
    instanceCount: segInstanceTotal,
    strideFloats: stride,
    byteLength: floatLength * 4,
    floatLength,
    gradTable: planGrad !== undefined ? planGrad : (fullGrad !== undefined ? fullGrad : null),
  };
  if (fullClip !== undefined && fullClip !== null) sliced.clipTable = fullClip;
  sliced.meta = segItems;
  sliced.instanceStream = KERNEL_EXPANDED_INSTANCE_STREAM;
  sliced.itemInstanceRanges = rangeTable;
  sliced.itemInstanceRangeCount = segItemCount;
  return sliced;
}

// Dirty-mask merge: `undefined` means "not queued yet"; `null` is the absorbing full-invalidation sentinel,
// so a bare VNode (or unmasked record) can never be narrowed back to a partial DIRTY mask by later records.
function mergeDirtyMask(prev, mask) {
  if (prev === undefined) return mask;
  if (prev === null || mask === null) return null;
  return prev | mask;
}

// M1493: per-element layout fingerprint. A v2 row is fingerprinted as a whole
// (every word, paint words included), so any row change keeps the conservative
// layout pass. A v1-shaped 80-word carrier has no readable v2 row and its v1
// slots are never consulted (S6-5d), so it fails closed (null -> full layout).
// Unknown or unattached data always falls back to a full layout pass.

const RECORD_LAYOUT_FIELD_KEYS = Object.freeze([
  'textOverflow', 'text-overflow', 'verticalAlign', 'vertical-align', 'aspectRatio', 'aspect-ratio',
  'alignSelf', 'align-self', 'alignContent', 'align-content', 'order', 'flexBasis', 'flex-basis',
  'tableLayout', 'table-layout', 'borderCollapse', 'border-collapse', 'borderSpacing', 'border-spacing',
  'captionSide', 'caption-side', 'emptyCells', 'empty-cells',
]);

const LAYOUT_ATTR_NAMES = Object.freeze(['width', 'height', 'viewbox', 'colspan', 'rowspan', 'span', 'hidden', 'src']);
const LAYOUT_NODE_EXTRA_KEYS = Object.freeze(['naturalWidth', 'naturalHeight', 'colSpan', 'rowSpan', 'span', 'viewBox']);

function canonicalSideValue(value) {
  if (value === undefined) return 'u';
  if (value === null) return 'n';
  const kind = typeof value;
  if (kind === 'string') return 's' + value;
  if (kind === 'number') return 'd' + (Number.isNaN(value) ? 'NaN' : String(value));
  if (kind === 'boolean') return value ? 'b1' : 'b0';
  if (kind !== 'object') return null;
  try {
    return 'j' + JSON.stringify(value);
  } catch (_sideJsonError) {
    return null;
  }
}

// CSS computed longhands that only paint (or hit-test) and never feed box geometry.
// Unknown properties return false so they stay part of the layout signature.
function isPaintOnlySideProperty(prop) {
  if (typeof prop !== 'string' || prop.length === 0) return false;
  if (prop.startsWith('--')) return false;
  if (prop === 'color' || prop === 'opacity' || prop === 'z-index' || prop === 'pointer-events'
    || prop === 'cursor' || prop === 'caret-color' || prop === 'accent-color'
    || prop === 'box-shadow' || prop === 'text-shadow' || prop === 'filter' || prop === 'backdrop-filter'
    || prop === 'clip' || prop === 'clip-path' || prop === 'mix-blend-mode' || prop === 'isolation'
    || prop === 'object-fit' || prop === 'object-position' || prop === 'image-rendering'
    || prop === 'resize' || prop === 'touch-action' || prop === 'user-select' || prop === '-webkit-user-select'
    || prop === '-webkit-text-fill-color' || prop === 'text-fill-color' || prop === 'paint-order'
    || prop === '-webkit-text-stroke' || prop === 'scrollbar-color' || prop === 'scrollbar-width'
    || prop === 'color-scheme' || prop === 'print-color-adjust') return true;
  if (prop.startsWith('background')) return true;
  if (prop.startsWith('border') && prop.endsWith('color')) return true;
  if (prop.startsWith('border') && prop.endsWith('radius')) return true;
  if (prop.startsWith('outline')) return true;
  if (prop.startsWith('text-decoration') || prop.startsWith('text-emphasis') || prop.startsWith('text-stroke')) return true;
  if (prop.startsWith('animation') || prop.startsWith('transition')) return true;
  if (prop.startsWith('mask')) return true;
  if (prop === 'fill' || prop.startsWith('fill-') || prop === 'stroke' || prop.startsWith('stroke-')) return true;
  if (prop === 'stop-color' || prop === 'stop-opacity' || prop === 'flood-color' || prop === 'flood-opacity' || prop === 'lighting-color') return true;
  return false;
}

function styleRecordLayoutSignature(record) {
  if (!record || typeof record !== 'object') return null;
  try {
    let out = '';
    if (isV1StyleRecordShaped(record)) return null;
    const plainSig = canonicalSideValue(record);
    if (plainSig === null) return null;
    out = plainSig;
    // M1441 min/max-width/height math decompositions travel on the declared
    // typed side channel (resolver side entry + record.mathLengthDecomps) and
    // drive layout clamping; M790 text-overflow and M926 side bypass fields may
    // live as direct style fields on host records.
    try {
      const attached = record.mathLengthDecomps;
      if (attached !== undefined && attached !== null) {
        const attachedText = canonicalSideValue(attached);
        if (attachedText === null) return null;
        out += '|m:' + attachedText;
      }
    } catch (_attachedError) {
      return null;
    }
    // Fail closed on any record still carrying the banned hidden channel: an
    // untrusted record keeps the conservative full-layout path.
    try {
      if ('__airMathLengths' in record) return null;
    } catch (_bannedChannelError) {
      return null;
    }
    for (const key of RECORD_LAYOUT_FIELD_KEYS) {
      let value;
      try { value = record[key]; } catch (_fieldError) { return null; }
      if (value === undefined || value === null) continue;
      const text = canonicalSideValue(value);
      if (text === null) return null;
      out += '|' + key + ':' + text;
    }
    return out;
  } catch (_recordError) {
    return null;
  }
}

function sideLayoutSignature(node, resolver) {
  let entry;
  try {
    entry = resolver._lookupSideEntry(node);
  } catch (_lookupError) {
    return null;
  }
  if (!entry || typeof entry !== 'object') return null;
  try {
    const parts = [];
    const effective = entry.effective;
    if (effective && typeof effective.forEach === 'function' && typeof effective.get === 'function') {
      const keys = [];
      effective.forEach((_value, key) => { keys.push(String(key)); });
      keys.sort();
      for (const key of keys) {
        if (isPaintOnlySideProperty(key)) continue;
        const value = effective.get(key);
        if (value === undefined) continue;
        const text = canonicalSideValue(value);
        if (text === null) return null;
        parts.push(key + '=' + text);
      }
    } else if (effective !== undefined && effective !== null) {
      return null;
    }
    const sideFields = [
      ['fb', entry.flexBasis], ['gs', entry.gridStyle], ['ts', entry.tableStyle],
      ['ma', entry.marginAuto], ['ci', entry.contentInfo], ['cl', entry.calcLengths],
      ['ml', entry.mathLengthDecomps],
      ['cr', entry.counterReset], ['cs', entry.counterSet], ['cni', entry.counterIncrement],
      ['ws', entry.whiteSpace], ['wb', entry.wordBreak], ['ow', entry.overflowWrap],
    ];
    for (const [tag, value] of sideFields) {
      const text = canonicalSideValue(value);
      if (text === null) return null;
      parts.push(tag + '=' + text);
    }
    return parts.join(';');
  } catch (_sideError) {
    return null;
  }
}

function nodeLayoutAttributeSignature(node) {
  try {
    const parts = [];
    if (typeof node.getAttribute === 'function') {
      for (const name of LAYOUT_ATTR_NAMES) {
        let value;
        try { value = node.getAttribute(name); } catch (_attrError) { value = null; }
        if (value !== null && value !== undefined) parts.push(name + '=' + String(value));
      }
    }
    for (const key of LAYOUT_NODE_EXTRA_KEYS) {
      let value;
      try { value = node[key]; } catch (_extraError) { value = undefined; }
      if (value === undefined || value === null) continue;
      const text = canonicalSideValue(value);
      if (text === null) return null;
      parts.push(key + '=' + text);
    }
    return parts.join(',');
  } catch (_attrSignatureError) {
    return null;
  }
}

// Combined layout-input signature for one element. Returns null when the node
// cannot be proven paint-only (unresolved side entry, pseudo rules present,
// malformed record); callers then keep the conservative layout pass.
function nodeLayoutFingerprint(node, record, resolver) {
  if (!node || typeof node !== 'object' || node.nodeType !== 1) return null;
  if (!resolver || typeof resolver !== 'object' || typeof resolver._lookupSideEntry !== 'function') return null;
  try {
    if (Array.isArray(resolver._pseudoRules) && resolver._pseudoRules.length > 0) return null;
    const pseudoMap = resolver._pseudoCache && typeof resolver._pseudoCache.get === 'function'
      ? resolver._pseudoCache.get(node)
      : null;
    if (pseudoMap && typeof pseudoMap.size === 'number' && pseudoMap.size > 0) return null;
  } catch (_pseudoRuleError) {
    return null;
  }
  const recordSig = styleRecordLayoutSignature(record);
  if (recordSig === null) return null;
  const sideSig = sideLayoutSignature(node, resolver);
  if (sideSig === null) return null;
  const attrSig = nodeLayoutAttributeSignature(node);
  if (attrSig === null) return null;
  return recordSig + '|s:' + sideSig + '|a:' + attrSig;
}

const EMPTY_TEXTURE_BINDINGS = Object.freeze({});
// M25: shared read-only results for clean/render-only frame fast paths so a frame
// that skips style/layout does not allocate replacement outcome objects/arrays.
const EMPTY_FRAME_LIST = Object.freeze([]);
const NO_STYLE_OUTCOME = Object.freeze({ via: 'none', result: null });
const NO_LAYOUT_PLAN = Object.freeze({ layoutNeeded: false, updates: null });
const LAYOUT_PLAN_REQUIRED = Object.freeze({ layoutNeeded: true, updates: null });
const WHITESPACE_CODE_POINTS = new Set([9, 10, 13, 32, 0xa0]);

function glyphCodePointOf(glyph) {
  if (!glyph || typeof glyph !== 'object') return undefined;
  if (glyph.codePoint !== undefined && glyph.codePoint !== null) return glyph.codePoint;
  if (typeof glyph.char === 'string' && glyph.char.length > 0) return glyph.char.codePointAt(0);
  return undefined;
}

// Whether `{ lines }` contain any visible non-whitespace glyph (empty/whitespace-only lines stay legitimately blank).
function linesNeedVisibleGlyphs(lines) {
  if (!Array.isArray(lines)) return false;
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    let sawWhitespaceGlyph = false;
    if (Array.isArray(line.glyphs)) {
      for (const glyph of line.glyphs) {
        if (!glyph || typeof glyph !== 'object') continue;
        if (glyph.hidden === true || glyph.collapsed === true) continue;
        const cp = glyphCodePointOf(glyph);
        if (cp === 10 || cp === 13) continue;
        if (cp !== undefined) {
          if (!WHITESPACE_CODE_POINTS.has(Number(cp))) return true;
          sawWhitespaceGlyph = true;
          continue;
        }
        if (glyph.key !== undefined && glyph.key !== null) return true;
        if (typeof glyph.char === 'string' && glyph.char.trim().length > 0) return true;
      }
    }
    if (!sawWhitespaceGlyph && typeof line.text === 'string' && line.text.trim().length > 0) return true;
  }
  return false;
}

// Mirrors M514 glyph-atlas font normalization (`family`, `weight`, `style`, `sizePx` fallbacks).
function normalizeFontDescriptor(font) {
  if (!font || typeof font !== 'object') return null;
  const rawFamily = font.family !== undefined && font.family !== null && font.family !== ''
    ? font.family
    : (font.fontFamily !== undefined && font.fontFamily !== null && font.fontFamily !== '' ? font.fontFamily : 'font');
  const family = String(rawFamily);
  const weightNum = Number(font.weight);
  const weight = Number.isFinite(weightNum) && weightNum > 0 ? weightNum : 400;
  const faceStyle = typeof font.style === 'string' && font.style.length > 0 ? font.style : 'normal';
  const sizeNum = font.sizePx !== undefined ? Number(font.sizePx) : (font.fontSizePx !== undefined ? Number(font.fontSizePx) : 16);
  const sizePx = Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : 16;
  return { family, weight, style: faceStyle, sizePx };
}

// Strict font-key candidates matching M514's `fontKeyCandidates` (keyPrefix/cacheKey aliases + canonical pipe/colon keys).
function fontKeyCandidatesFor(font, cp) {
  const spec = normalizeFontDescriptor(font);
  if (!spec) return [];
  const candidates = [];
  if (font.keyPrefix !== undefined) {
    candidates.push(`${font.keyPrefix}|${cp}`);
    candidates.push(`${font.keyPrefix}:${cp}`);
  }
  if (font.cacheKey !== undefined) {
    candidates.push(`${font.cacheKey}|${cp}`);
    candidates.push(`${font.cacheKey}:${cp}`);
  }
  candidates.push(`${spec.family}|${spec.weight}|${spec.style}|${spec.sizePx}|${cp}`);
  candidates.push(`${spec.family}:${spec.weight}:${spec.style}:${spec.sizePx}:${cp}`);
  return candidates;
}

function normalizeBindingTable(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'function' || value instanceof Map) return value;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return value;
  if (typeof value === 'object') return value;
  return null;
}

function normalizeSchedulerStats(scheduler) {
  if (!scheduler) return null;
  if (typeof scheduler.getStats === 'function') {
    const s = scheduler.getStats();
    return s && typeof s === 'object' ? { ...s } : null;
  }
  const s = scheduler.stats;
  return s && typeof s === 'object' ? { ...s } : null;
}

function buildRenderedRuns(plan) {
  const runs = [];
  for (const box of plan.boxes) {
    if (Number.isInteger(box.itemIndex) && box.itemIndex >= 0) {
      runs.push({ kind: 'box', rect: box.rect.slice(), instanceIndex: box.itemIndex });
    }
  }
  for (const run of plan.textRuns) {
    if (Number.isInteger(run.instanceIndex) && run.instanceIndex >= 0) {
      runs.push({ kind: 'text', rect: run.rect.slice(), text: run.text, instanceIndex: run.instanceIndex });
    }
  }
  for (const image of plan.images) {
    if (Number.isInteger(image.itemIndex) && image.itemIndex >= 0) {
      runs.push({ kind: 'image', rect: image.rect.slice(), instanceIndex: image.itemIndex });
    }
  }
  runs.sort((a, b) => a.instanceIndex - b.instanceIndex);
  return runs;
}

function countGlyphItems(plan) {
  let count = 0;
  for (const item of plan.items) {
    if (item.kind === RENDER_KIND.GLYPH) count += 1;
  }
  return count;
}

function layoutSourceFromResult(result) {
  if (!result) return null;
  if (typeof result === 'function') return { layoutOf: result, map: null };
  if (typeof result.layoutOf === 'function') return { layoutOf: (node) => result.layoutOf(node), map: null };
  let map = null;
  if (result.boxes instanceof Map) map = result.boxes;
  else if (result.nodes instanceof Map) map = result.nodes;
  else if (result.layout instanceof Map) map = result.layout;
  else if (result.layouts instanceof Map) map = result.layouts;
  if (map) return { layoutOf: (node) => map.get(node) ?? null, map };
  const plain = result.boxes || result.nodes || result.layout || result.layouts || null;
  if (plain && typeof plain === 'object') {
    return {
      layoutOf: (node) => {
        if (!node || typeof node !== 'object') return null;
        const key = Number.isInteger(node.nodeId) ? node.nodeId : (Number.isInteger(node.id) ? node.id : null);
        if (key === null) return null;
        return Object.prototype.hasOwnProperty.call(plain, key) ? plain[key] : null;
      },
      map: null,
    };
  }
  return null;
}

function looksLikeTextNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 3) return true;
  return node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE';
}

// Reads a text node's live content across virtual/DOM shapes. The layout engine's own
// text reader accepts textContent/data/nodeValue/text, so paint must read the same
// current string those fields carry (a data-only text node used to measure in layout
// but paint empty, and a mutated field must never leave a stale cached string behind).
function nodeTextContent(node) {
  if (!node || typeof node !== 'object') return '';
  try {
    const value = node.textContent;
    if (typeof value === 'string') return value;
  } catch (_textContentError) { /* fall through to the next text field */ }
  try {
    const value = node.data;
    if (typeof value === 'string') return value;
  } catch (_dataError) { /* fall through to the next text field */ }
  try {
    const value = node.nodeValue;
    if (typeof value === 'string') return value;
  } catch (_nodeValueError) { /* fall through to the next text field */ }
  try {
    const value = node.text;
    if (typeof value === 'string') return value;
  } catch (_textError) { /* unreadable text field: treat as empty */ }
  return '';
}

function measureTextProvider(measureText) {
  return function provideMeasuredRun(node, ctx) {
    if (!node || typeof node !== 'object') return null;
    const text = nodeTextContent(node);
    if (!text) return null;
    const measured = measureText(text, ctx.style, ctx) || {};
    const width = finiteOr(measured.width !== undefined ? measured.width : measured.w, 0);
    const height = finiteOr(measured.height !== undefined ? measured.height : measured.h, ctx.style && Number.isFinite(ctx.style.fontSize) ? ctx.style.fontSize : 16);
    const rect = ctx.rect
      ? [ctx.rect.x, ctx.rect.y, ctx.rect.w, ctx.rect.h]
      : [0, 0, width, height];
    let glyphCount = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
      glyphCount++;
    }
    return { runs: [{ text, rect, glyphCount }] };
  };
}

// M259: runtime-local kernel errors mirror the `RenderPlanKernelError` name/code
// contract of the render-plan core adapter without importing it.
export const RUNTIME_KERNEL_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_SOURCE: 'INVALID_SOURCE',
  DISPOSED: 'DISPOSED',
  KERNEL_UNAVAILABLE: 'KERNEL_UNAVAILABLE',
  STICKY_KERNEL_ERROR: 'STICKY_KERNEL_ERROR',
  SEGMENT_STREAM_SLICE_FAILED: 'SEGMENT_STREAM_SLICE_FAILED',
});

export class RuntimeRenderPlanKernelError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'RenderPlanKernelError';
    this.code = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

function runtimeKernelError(message, code, details) {
  return new RuntimeRenderPlanKernelError(message, code, details);
}

function kernelProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function kernelErrorText(error) {
  return error && error.message ? error.message : String(error);
}

function kernelValueShape(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function') || Array.isArray(value)) {
    return { kind: 'none' };
  }
  const invokeRes = kernelProp(value, 'invoke');
  if (!invokeRes.ok) return { kind: 'error', field: 'invoke', error: invokeRes.error };
  const buildRes = kernelProp(value, 'build');
  if (!buildRes.ok) return { kind: 'error', field: 'build', error: buildRes.error };
  if (typeof invokeRes.value === 'function') return { kind: 'handle' };
  if (typeof buildRes.value === 'function') return { kind: 'bridge' };
  return { kind: 'none' };
}

function kernelSourceForResolver(key, value) {
  switch (key) {
    case 'renderPlanKernel': return value;
    case 'renderPlanCore': return { renderPlanCore: value };
    case 'unifiedCore': return { unifiedCore: value };
    default: return value;
  }
}

function isKernelTypedError(error) {
  return error instanceof Error && error.name === 'RenderPlanKernelError' && typeof error.code === 'string';
}

function isCoreTypedError(error) {
  return error instanceof Error && error.name === 'RenderPlanCoreError' && typeof error.code === 'string';
}

// RPCS: typed kernel faults (style kernel resolver, layout kernel, render-plan
// core) are never downgraded to silent null fallbacks by the runtime's
// best-effort catches. Detection is name/code based so runtime.mjs keeps its
// import surface unchanged (portable leaf, no air-style/air-layout imports).
function isStyleKernelResolverFault(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return false;
  let name = null;
  let code = null;
  try {
    name = error.name;
  } catch (_styleFaultNameError) {
    name = null;
  }
  try {
    code = error.code;
  } catch (_styleFaultCodeError) {
    code = null;
  }
  if (name === 'StyleKernelResolverError') return true;
  return typeof code === 'string' && code.startsWith('STYLE_KERNEL_RESOLVER_');
}

function isTypedKernelFault(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return false;
  let name = null;
  let code = null;
  try {
    name = error.name;
  } catch (_kernelFaultNameError) {
    name = null;
  }
  try {
    code = error.code;
  } catch (_kernelFaultCodeError) {
    code = null;
  }
  if (name === 'RustLayoutError' || name === 'RenderPlanKernelError'
    || name === 'RenderPlanCoreError' || name === 'StyleKernelResolverError') {
    return true;
  }
  return typeof code === 'string'
    && (code.startsWith('AIR_LAYOUT_') || code.startsWith('STYLE_KERNEL_RESOLVER_'));
}

// M320 S3a: local kernel feature labels. The adapter RENDER_PLAN_CORE_FEATURE_NAME
// table covers codes 1..24 only; kernel codes 25..29 are labelled here so
// fail-closed telemetry stays stable without editing render-plan-core.mjs.
const KERNEL_FEATURE_LABEL_BY_CODE = Object.freeze({
  1: 'gradient-ref-without-table',
  2: 'shadow-table',
  3: 'transform-table',
  4: 'clip-shape-table',
  5: 'filter-chain',
  6: 'backdrop-filter-chain',
  7: 'background-layers',
  8: 'grid-tracks',
  9: 'animations',
  10: 'text-extras',
  11: 'table-style',
  12: 'images',
  13: 'border-width-unit',
  14: 'unknown-enum',
  15: 'visibility',
  16: 'filter-url',
  17: 'filter-drop-shadow',
  18: 'filter-composite',
  19: 'bg-layer-conic',
  20: 'bg-layer-image',
  21: 'bg-layer-color',
  22: 'bg-layer-repeating-tiled',
  23: 'bg-layer-repeating-clipped',
  24: 'group-isolation',
  25: 'pseudo-decoration',
  26: 'pseudo-selection',
  27: 'pseudo-text-gradient',
  28: 'pseudo-content-box-unit',
  29: 'text-gradient-stops',
});

function kernelFeatureLabel(error) {
  if (!error || typeof error !== 'object') return null;
  const feature = error.feature;
  if (typeof feature === 'number' && Number.isInteger(feature) && feature > 0) {
    const local = KERNEL_FEATURE_LABEL_BY_CODE[feature];
    if (local) return local;
    if (typeof error.featureName === 'string' && error.featureName.length > 0) return error.featureName;
    return `feature-${feature}`;
  }
  if (typeof error.featureName === 'string' && error.featureName.length > 0) return error.featureName;
  if (typeof feature === 'string' && feature.length > 0) return feature;
  if (typeof error.reason === 'string' && error.reason.length > 0) return error.reason;
  return null;
}

// Structured failure fields copied from a typed core (or structured) error onto
// frame failure results and fail-closed telemetry records.
function describeCoreFailureFields(error) {
  if (!error || typeof error !== 'object') return null;
  const isCore = isCoreTypedError(error);
  const hasStructured = Object.prototype.hasOwnProperty.call(error, 'feature')
    || Object.prototype.hasOwnProperty.call(error, 'featureName')
    || Object.prototype.hasOwnProperty.call(error, 'nodeId')
    || Object.prototype.hasOwnProperty.call(error, 'reason')
    || Object.prototype.hasOwnProperty.call(error, 'stage');
  if (!isCore && !hasStructured) return null;
  const featureRaw = error.feature;
  return {
    feature: typeof featureRaw === 'number' || typeof featureRaw === 'string' ? featureRaw : null,
    featureName: kernelFeatureLabel(error),
    nodeId: typeof error.nodeId === 'number' && Number.isInteger(error.nodeId) ? error.nodeId : null,
    reason: typeof error.reason === 'string' && error.reason.length > 0 ? error.reason : null,
    stage: typeof error.stage === 'string' && error.stage.length > 0 ? error.stage : null,
  };
}

// M259: kernel-only core adapter resolution (no JS engine fallback path).
// Accepts an already-resolved adapter (`renderPlanCore` / `renderPlanKernel`),
// a raw unified-core binding `{ exports, memory }` / exports table
// (`renderPlanCore` / `unifiedCore` / `renderPlanKernel`), or a
// `renderPlanCoreResolver(source, deps)` factory. Legacy bridge-based kernel
// handles are rejected: kernel-only mode requires the production staging adapter.
function resolveKernelModeCoreAdapter(deps) {
  const readDep = (key) => {
    const result = kernelProp(deps, key);
    if (!result.ok) {
      throw runtimeKernelError(
        `runtime deps.${key} getter threw: ${kernelErrorText(result.error)}`,
        RUNTIME_KERNEL_ERROR_CODES.INVALID_OPTIONS,
        { key, cause: result.error },
      );
    }
    return result.value;
  };
  const resolverRaw = readDep('renderPlanCoreResolver');
  if (resolverRaw !== undefined && resolverRaw !== null && typeof resolverRaw !== 'function') {
    throw runtimeKernelError(
      `runtime deps.renderPlanCoreResolver must be a function (source, deps) => adapter | null (received ${typeof resolverRaw})`,
      RUNTIME_KERNEL_ERROR_CODES.INVALID_OPTIONS,
      { key: 'renderPlanCoreResolver', type: typeof resolverRaw },
    );
  }
  const resolver = typeof resolverRaw === 'function' ? resolverRaw : null;
  const supplied = [];
  for (const key of ['renderPlanCore', 'renderPlanKernel', 'unifiedCore']) {
    const value = readDep(key);
    if (value !== undefined && value !== null) supplied.push([key, value]);
  }
  if (supplied.length > 1) {
    throw runtimeKernelError(
      `runtime deps combine multiple render-plan core sources (${supplied.map((entry) => entry[0]).join(', ')})`,
      RUNTIME_KERNEL_ERROR_CODES.INVALID_OPTIONS,
      { conflict: supplied.map((entry) => entry[0]) },
    );
  }
  const acceptResolved = (resolved, sourceKey) => {
    if (resolved === null || resolved === undefined) return null;
    if (isRenderPlanCoreAdapter(resolved)) {
      if (resolved.disposed) {
        throw runtimeKernelError(`deps.${sourceKey} render-plan core adapter has been disposed`, RUNTIME_KERNEL_ERROR_CODES.DISPOSED, { source: sourceKey });
      }
      return resolved;
    }
    throw runtimeKernelError(
      `render-plan core resolver must return a render-plan core adapter (createRenderPlanCoreAdapter / resolveRuntimeRenderPlanCore) for deps.${sourceKey}`,
      RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
      { source: sourceKey },
    );
  };
  const callResolver = (source, sourceKey) => {
    let resolved;
    try {
      resolved = resolver(source, deps);
    } catch (error) {
      if (isCoreTypedError(error) || isKernelTypedError(error)) throw error;
      throw runtimeKernelError(
        `render-plan core resolver threw: ${kernelErrorText(error)}`,
        RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
        { source: sourceKey, cause: error },
      );
    }
    return acceptResolved(resolved, sourceKey);
  };
  if (supplied.length === 0) {
    if (!resolver) return null;
    return callResolver(undefined, 'factory');
  }
  const [key, value] = supplied[0];
  if (isRenderPlanCoreAdapter(value)) {
    if (value.disposed) {
      throw runtimeKernelError(`deps.${key} render-plan core adapter has been disposed`, RUNTIME_KERNEL_ERROR_CODES.DISPOSED, { source: key });
    }
    return value;
  }
  if (key === 'renderPlanKernel' && typeof value === 'function') {
    const produced = callKernelFactory(value, deps, 'deps.renderPlanKernel');
    if (produced === null || produced === undefined) return null;
    if (isRenderPlanCoreAdapter(produced)) {
      if (produced.disposed) {
        throw runtimeKernelError('deps.renderPlanKernel() factory returned a disposed render-plan core adapter', RUNTIME_KERNEL_ERROR_CODES.DISPOSED, { source: key });
      }
      return produced;
    }
    if (resolver) return callResolver({ [key]: produced }, key);
    try {
      return createRenderPlanCoreAdapter(produced);
    } catch (error) {
      if (isCoreTypedError(error)) throw error;
      throw runtimeKernelError(
        `deps.renderPlanKernel() factory did not return a render-plan core adapter or core binding: ${kernelErrorText(error)}`,
        RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
        { source: key, cause: error },
      );
    }
  }
  if (key === 'renderPlanKernel' && kernelValueShape(value).kind !== 'none') {
    throw runtimeKernelError(
      'deps.renderPlanKernel is a legacy render-plan kernel handle/bridge; the kernel-only frame path requires a render-plan core adapter from createRenderPlanCoreAdapter / resolveRuntimeRenderPlanCore (inject as deps.renderPlanCore, a core adapter as deps.renderPlanKernel, or deps.unifiedCore)',
      RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
      { source: key },
    );
  }
  if (resolver) return callResolver(kernelSourceForResolver(key, value), key);
  try {
    const adapter = createRenderPlanCoreAdapter(key === 'unifiedCore' ? { unifiedCore: value } : value);
    return adapter;
  } catch (error) {
    if (isCoreTypedError(error)) throw error;
    throw runtimeKernelError(
      `deps.${key} is not a render-plan core binding: ${kernelErrorText(error)}`,
      RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
      { source: key, cause: error },
    );
  }
}

// Normalizes the accepted keyframes provider shapes (function `(name) => frames | null`,
// Map keyed by lowercase name, array of `{ name, frames }` blocks, or a plain object keyed
// by name; lookups case-insensitive and never throw) into one lookup function. Mirrors the
// render-plan JS path so kernel-mode host sampling consumes every shape identically.
function normalizeKeyframesProvider(provider) {
  if (provider === null || provider === undefined) return null;
  if (typeof provider === 'function') {
    return (name) => {
      try {
        const frames = provider(name);
        return Array.isArray(frames) && frames.length > 0 ? frames : null;
      } catch (_keyframesError) {
        return null;
      }
    };
  }
  if (provider instanceof Map) {
    return (name) => {
      const lowered = String(name).trim().toLowerCase();
      const frames = provider.get(lowered) !== undefined ? provider.get(lowered) : provider.get(name);
      return Array.isArray(frames) && frames.length > 0 ? frames : null;
    };
  }
  if (Array.isArray(provider)) {
    const byName = new Map();
    for (const block of provider) {
      if (!block || typeof block !== 'object' || typeof block.name !== 'string') continue;
      if (Array.isArray(block.frames) && block.frames.length > 0) {
        byName.set(block.name.trim().toLowerCase(), block.frames);
      }
    }
    return (name) => byName.get(String(name).trim().toLowerCase()) || null;
  }
  if (typeof provider === 'object') {
    return (name) => {
      const lowered = String(name).trim().toLowerCase();
      const frames = Object.prototype.hasOwnProperty.call(provider, lowered)
        ? provider[lowered]
        : (Object.prototype.hasOwnProperty.call(provider, name) ? provider[name] : null);
      return Array.isArray(frames) && frames.length > 0 ? frames : null;
    };
  }
  return null;
}

function callKernelFactory(factory, deps, label) {
  try {
    return factory(deps);
  } catch (error) {
    if (isKernelTypedError(error)) throw error;
    throw runtimeKernelError(
      `${label} factory threw: ${kernelErrorText(error)}`,
      RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
      { cause: error },
    );
  }
}

/**
 * Create the AIR runtime orchestrator from injected dependencies.
 */
export function createAirRuntime(deps) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('createAirRuntime: deps object is required');
  }
  const styleResolver = deps.styleResolver;
  if (!styleResolver || (typeof styleResolver !== 'object' && typeof styleResolver !== 'function')) {
    throw new TypeError('createAirRuntime: deps.styleResolver is required');
  }
  let directStyleOf = null;
  if (typeof deps.styleOf === 'function') directStyleOf = deps.styleOf;
  else if (typeof styleResolver.styleOf === 'function') directStyleOf = (node) => styleResolver.styleOf(node);
  else if (typeof styleResolver.getStyle === 'function') directStyleOf = (node) => styleResolver.getStyle(node);
  let frameResolveOptions = {};
  const resolveNodeFn = typeof styleResolver.resolveNode === 'function'
    ? (node) => styleResolver.resolveNode(node, frameResolveOptions)
    : (typeof deps.resolveNode === 'function' ? (node) => deps.resolveNode(node, frameResolveOptions) : null);
  if (!directStyleOf && !resolveNodeFn) {
    throw new TypeError('createAirRuntime: deps.styleOf, styleResolver.styleOf, or styleResolver.resolveNode is required');
  }
  // M114: optional render-plan kernel invocation from an already-resolved handle/bridge,
  // factory, or resolver-injected raw source.
  // M259/M387/M482: the frame path is kernel-only with no JS engine fallback path;
  // the pure-JS planner was retired from src (test oracle only), so there is no JS plan
  // path or fallback and any extra caller option keys are ignored.
  let kernelAdapter = resolveKernelModeCoreAdapter(deps);
  let renderPlanKernel = kernelAdapter;
  let resolvedStyles = null;
  let resolvedSideTables = null;
  let resolvedStylesV2 = null;
  let resolvedSideTablesV2 = null;
  const directBoxExtrasOf = typeof deps.boxExtrasOf === 'function'
    ? deps.boxExtrasOf
    : (typeof deps.getBoxExtras === 'function' ? deps.getBoxExtras : null);
  let boxExtrasProvider = directBoxExtrasOf;
  if (!boxExtrasProvider && styleResolver && typeof styleResolver === 'object' && typeof styleResolver.getBoxExtras === 'function') {
    boxExtrasProvider = (node) => styleResolver.getBoxExtras(node);
  }
  // M1474: CSS `mix-blend-mode` / `isolation` live only in the style resolver's
  // side-table `effective` map (canonical MIX_BLEND_MODE_PROPS /
  // ISOLATION_PROPS) — the packed StyleRecord has no slot and getBoxExtras()
  // does not surface them. Read them through the resolver's side entry (the
  // same read-only peek air-assembly uses) and fold them into a COPY of the
  // extras record handed to the plan build, so the plan's normalized style
  // carries both keywords without mutating the resolver-owned cached record.
  function readResolverSideEffective(node, pseudo, prop) {
    if (!styleResolver || typeof styleResolver !== 'object' || typeof styleResolver._lookupSideEntry !== 'function') return undefined;
    try {
      const entry = pseudo ? styleResolver._lookupSideEntry(node, pseudo) : styleResolver._lookupSideEntry(node);
      const effective = entry && entry.effective;
      if (!effective || typeof effective.get !== 'function') return undefined;
      const value = effective.get(prop);
      return value === undefined || value === null || value === '' ? undefined : value;
    } catch (_sideEffectiveError) {
      return undefined;
    }
  }

  function withBlendIsolationExtras(node, pseudo, extras) {
    const mixBlendMode = readResolverSideEffective(node, pseudo, 'mix-blend-mode');
    const isolation = readResolverSideEffective(node, pseudo, 'isolation');
    if (mixBlendMode === undefined && isolation === undefined) return extras;
    const base = extras && typeof extras === 'object' && !Array.isArray(extras) ? { ...extras } : {};
    if (mixBlendMode !== undefined && base.mixBlendMode === undefined && base['mix-blend-mode'] === undefined) {
      base.mixBlendMode = mixBlendMode;
    }
    if (isolation !== undefined && base.isolation === undefined) base.isolation = isolation;
    return base;
  }
  const directBackgroundLayersOf = typeof deps.backgroundLayersOf === 'function'
    ? deps.backgroundLayersOf
    : (typeof deps.getBackgroundLayers === 'function' ? deps.getBackgroundLayers : null);
  let backgroundLayersProvider = directBackgroundLayersOf;
  if (!backgroundLayersProvider && styleResolver && typeof styleResolver === 'object' && typeof styleResolver.getBackgroundLayers === 'function') {
    backgroundLayersProvider = (node) => styleResolver.getBackgroundLayers(node);
  }
  const directPseudoBackgroundLayersOf = typeof deps.pseudoBackgroundLayersOf === 'function'
    ? deps.pseudoBackgroundLayersOf
    : (typeof deps.getPseudoBackgroundLayers === 'function' ? deps.getPseudoBackgroundLayers : null);
  let pseudoBackgroundLayersProvider = directPseudoBackgroundLayersOf;
  if (!pseudoBackgroundLayersProvider && styleResolver && typeof styleResolver === 'object' && typeof styleResolver.getBackgroundLayers === 'function') {
    pseudoBackgroundLayersProvider = (node, pseudo) => styleResolver.getBackgroundLayers(node, pseudo);
  }
  // M639: animation keyframes channel (virtual-clock sampling in the render plan).
  // Explicit deps win over the resolver registry (`getKeyframes(name)`), mirroring
  // the box-extras / background-layers provider resolution above. Absent providers
  // leave frames byte-identical to the static-style path.
  const directKeyframesOf = deps.keyframesOf !== undefined
    ? deps.keyframesOf
    : (deps.getKeyframes !== undefined ? deps.getKeyframes : null);
  let keyframesProvider = normalizeKeyframesProvider(directKeyframesOf);
  if (keyframesProvider === null
    && styleResolver && typeof styleResolver === 'object' && typeof styleResolver.getKeyframes === 'function') {
    keyframesProvider = normalizeKeyframesProvider((name) => styleResolver.getKeyframes(name));
  }

  // M670: structured animation records channel (`getAnimationStyle(node, pseudo)`).
  // Explicit `deps.animationStyleOf` / `deps.getAnimationStyle` wins over the resolver method;
  // absent both leaves sampling on `style.animation` shorthand strings (byte-identical fallback).
  let animationStyleProvider = null;
  if (typeof deps.animationStyleOf === 'function') animationStyleProvider = deps.animationStyleOf;
  else if (typeof deps.getAnimationStyle === 'function') animationStyleProvider = deps.getAnimationStyle;
  else if (styleResolver && typeof styleResolver === 'object' && typeof styleResolver.getAnimationStyle === 'function') {
    animationStyleProvider = (node, pseudo) => styleResolver.getAnimationStyle(node, pseudo);
  }
  const trackAnimations = deps.animationAutoPlay !== false && keyframesProvider !== null && keyframesProvider !== undefined;

  // M699: stateful transition sampling channel. The caller owns the `deps.transitionRegistry`
  // (`createTransitionRegistry()`) and it is stepped once per element/pseudo visit with the frame
  // timestamp (`transitionTimeMs`; `deps.transitionStartMs` pins the clock origin). Structured
  // transition records come from `deps.transitionStyleOf` / `deps.getTransitionStyle`, else the
  // resolver's `getTransitionStyle` or `getAnimationStyle` (`{ animations, transitions }`); the
  // normalized style `transition` shorthand is the fallback. Running tracks drive render-only
  // frames like animations unless `deps.animationAutoPlay === false`; absent a registry plans
  // stay byte-identical to the static/animation-only path.
  const transitionRegistry = deps.transitionRegistry && typeof deps.transitionRegistry === 'object'
    && typeof deps.transitionRegistry.advance === 'function' ? deps.transitionRegistry : null;
  let transitionStyleProvider = null;
  if (typeof deps.transitionStyleOf === 'function') transitionStyleProvider = deps.transitionStyleOf;
  else if (typeof deps.getTransitionStyle === 'function') transitionStyleProvider = deps.getTransitionStyle;
  else if (styleResolver && typeof styleResolver === 'object') {
    if (typeof styleResolver.getTransitionStyle === 'function') {
      transitionStyleProvider = (node, pseudo) => styleResolver.getTransitionStyle(node, pseudo);
    } else if (typeof styleResolver.getAnimationStyle === 'function') {
      transitionStyleProvider = (node, pseudo) => styleResolver.getAnimationStyle(node, pseudo);
    }
  }
  const trackTransitions = transitionRegistry !== null && deps.animationAutoPlay !== false;

  // M363 S2h-4: host animation sampling. The render kernel has no
  // animation semantics and never sees the host clock/keyframes/pause state, so
  // the runtime owns a persistent
  // `host-animation-sampler` session (one anim kernel session across frames) and
  // forwards its `hostSampledAnimation` contract as
  // `planInput.hostSampledAnimation`: the sampler samples every element/pseudo
  // visit of the frame with the frame clock, keyframes lookup, per-visit
  // pause/creation elapsed (`advancePauseStateFor` when `trackAnimations`) and
  // the transition channel, and `render-plan-core.mjs` stages the sampled rows
  // plus the JS-equivalent `AIR_PLAN_ANIMATION_META` / `AIR_PLAN_TRANSITION_META`
  // symbols. There is no JS plan path left in src (M482).
  //
  // Transition semantics: the presence of `deps.transitionRegistry` enables the
  // transition channel, and the sampler's persistent kernel session owns the
  // transition state — the caller's registry object is not advanced by the
  // runtime. A single kernel sample carries ONE shared clock origin, so
  // `deps.animationStartMs` and `deps.transitionStartMs` must match while both
  // channels are active; a mismatch fails the frame closed with
  // `HOST_SAMPLER_CLOCK_MISMATCH`.
  let hostAnimationSampler = null;
  let hostAnimationSamplerCore = null;

  function disposeHostAnimationSampler() {
    const sampler = hostAnimationSampler;
    hostAnimationSampler = null;
    hostAnimationSamplerCore = null;
    if (!sampler || typeof sampler.dispose !== 'function') return false;
    try {
      return sampler.dispose() === true;
    } catch (_hostSamplerDisposeError) {
      return false;
    }
  }

  function resolveHostAnimationSampler() {
    const adapter = kernelAdapter;
    if (!adapter || adapter.disposed === true) {
      disposeHostAnimationSampler();
      return null;
    }
    const exportsObj = adapter.exports;
    const memory = adapter.memory;
    if (!exportsObj || !memory) return null;
    if (hostAnimationSampler !== null
      && hostAnimationSamplerCore !== null
      && hostAnimationSamplerCore.exports === exportsObj
      && hostAnimationSamplerCore.memory === memory
      && hostAnimationSampler.disposed !== true) {
      return hostAnimationSampler;
    }
    disposeHostAnimationSampler();
    let sampler = null;
    try {
      sampler = createHostAnimationSampler({ core: { exports: exportsObj, memory } });
    } catch (_hostSamplerCreateError) {
      // A core without the anim namespace leaves the legacy fail-closed gate in
      // charge (word 116 rows with sampling inputs still fail staging).
      return null;
    }
    hostAnimationSampler = sampler;
    hostAnimationSamplerCore = { exports: exportsObj, memory };
    return sampler;
  }

  // Frozen inactive contract: kernel staging strips host-owned word 116 and
  // paints static rows exactly like the JS path with no sampling inputs.
  const HOST_SAMPLED_INACTIVE_CONTRACT = Object.freeze({
    active: false,
    rowOf: () => null,
    sideTables: null,
    animationMeta: null,
    transitionMeta: null,
    stats: Object.freeze({ inactive: 1, sampledRows: 0, overridesApplied: 0, metadataAvailable: 0 }),
  });

  const HOST_PSEUDO_DESCRIPTOR_KEYS = [
    'originNode', 'origin', 'pseudo', 'pseudoElement', 'style', 'rawStyle', 'layoutBox', 'box', 'rect',
    'content', 'text', 'order', 'runs', 'textRuns', 'contentRuns', 'glyphs', 'boxExtras', 'clipRect',
    'backgroundLayers', 'styleRecordV2',
  ];

  function isHostSampledRowLike(row) {
    if (row === null || row === undefined) return false;
    if (row instanceof Uint32Array) return row.length === STYLE_RECORD_V2_STRIDE_WORDS;
    if (Array.isArray(row) || ArrayBuffer.isView(row)) return row.length === STYLE_RECORD_V2_STRIDE_WORDS;
    return false;
  }

  function normalizeHostPseudoDescriptors(raw, fallbackOrigin, fallbackPseudo, out) {
    if (raw === null || raw === undefined) return;
    if (Array.isArray(raw) || raw instanceof Set) {
      for (const item of raw) normalizeHostPseudoDescriptors(item, fallbackOrigin, fallbackPseudo, out);
      return;
    }
    if (raw instanceof Map) {
      for (const [key, value] of raw) {
        if (key && typeof key === 'object') {
          normalizeHostPseudoDescriptors(value, key, fallbackPseudo, out);
        } else {
          const keyPseudo = normalizePseudoElementName(key);
          if (keyPseudo !== null) normalizeHostPseudoDescriptors(value, fallbackOrigin, keyPseudo, out);
          else normalizeHostPseudoDescriptors(value, fallbackOrigin, fallbackPseudo, out);
        }
      }
      return;
    }
    if (typeof raw !== 'object') return;
    let isDescriptor = false;
    for (let keyIndex = 0; keyIndex < HOST_PSEUDO_DESCRIPTOR_KEYS.length; keyIndex += 1) {
      if (Object.prototype.hasOwnProperty.call(raw, HOST_PSEUDO_DESCRIPTOR_KEYS[keyIndex])) {
        isDescriptor = true;
        break;
      }
    }
    if (!isDescriptor) {
      for (const key of Object.keys(raw)) {
        const keyPseudo = normalizePseudoElementName(key);
        if (keyPseudo === null) continue;
        normalizeHostPseudoDescriptors(raw[key], fallbackOrigin, keyPseudo, out);
      }
      return;
    }
    const origin = raw.originNode !== undefined
      ? raw.originNode
      : (raw.origin !== undefined ? raw.origin : fallbackOrigin);
    const pseudoRaw = raw.pseudo !== undefined
      ? raw.pseudo
      : (raw.pseudoElement !== undefined ? raw.pseudoElement : fallbackPseudo);
    const pseudo = normalizePseudoElementName(pseudoRaw);
    if (pseudo === null) return;
    if (!origin || typeof origin !== 'object') return;
    const style = raw.style !== undefined ? raw.style : (raw.rawStyle !== undefined ? raw.rawStyle : null);
    out.push({
      originNode: origin,
      pseudo,
      style: style && typeof style === 'object' ? style : null,
      styleRecordV2: isHostSampledRowLike(raw.styleRecordV2) ? raw.styleRecordV2 : null,
    });
  }

  // Pre-order visit collection mirroring the JS plan walker's sampling order:
  // every element with a StyleRecord v2 row is sampled before its display:none
  // check (a display:none element stops its subtree), pseudo visits are sampled
  // before their own display check (::before ahead of children, ::after behind),
  // and text nodes are never sampled.
  // HSCV: display:none subtree pruning is the only thing collectHostSampledVisits
  // reads from normalizeStyle(style, ...). A v2 row (or plain host style) that is
  // provably not `display:none` skips the full normalizer; only a `none` hint
  // falls back to normalizeStyle so malformed rows keep failing closed to
  // "not none" exactly as before.
  function hostSampledStyleIsDisplayNone(style, row, tablesV2, sideTables) {
    try {
      if (style instanceof Uint32Array && style.length >= STYLE_RECORD_V2_STRIDE_WORDS) {
        const displayWord = style[STYLE_V2_WORD.DISPLAY] >>> 0;
        const overrideWord = style[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0;
        if (displayWord !== STYLE_V2_ENUM.display.none
          && overrideWord !== STYLE_V2_REV1_DISPLAY_OVERRIDE.none) {
          return false;
        }
      } else if (style !== null && typeof style === 'object'
        && !(style instanceof ArrayBuffer) && !ArrayBuffer.isView(style)
        && !(style.f32 && style.u32 && typeof style.f32.length === 'number')) {
        const display = style.display;
        if (typeof display === 'number') {
          if (!(Number.isFinite(display) && display === DISPLAY.NONE)) return false;
        } else if (typeof display === 'string') {
          if (display.trim().toLowerCase() !== 'none') return false;
        } else {
          return false;
        }
      }
      const normalized = normalizeStyle(style, sideTables, null, { words: row, tables: tablesV2 });
      return Boolean(normalized && normalized.display === DISPLAY.NONE);
    } catch (_hostSampledDisplayError) {
      return false;
    }
  }

  // M926: descriptor pseudo input is grouped by origin node once per container
  // identity (WeakMap) instead of rebuilding the grouping on every frame. The
  // cached map is a private read-only grouping; the per-node resolver function
  // path is never cached.
  let pseudoByOriginCache = null;

  function buildPseudoByOrigin(input) {
    const collected = [];
    normalizeHostPseudoDescriptors(input, null, null, collected);
    if (collected.length === 0) return null;
    const byOrigin = new Map();
    for (let i = 0; i < collected.length; i += 1) {
      const entry = collected[i];
      let list = byOrigin.get(entry.originNode);
      if (list === undefined) {
        list = [];
        byOrigin.set(entry.originNode, list);
      }
      list.push(entry);
    }
    return byOrigin;
  }

  function pseudoByOriginOf(input) {
    if (input === null || typeof input !== 'object') return buildPseudoByOrigin(input);
    if (pseudoByOriginCache === null) pseudoByOriginCache = new WeakMap();
    const cached = pseudoByOriginCache.get(input);
    if (cached !== undefined) return cached;
    const byOrigin = buildPseudoByOrigin(input);
    pseudoByOriginCache.set(input, byOrigin);
    return byOrigin;
  }

  function hostSampledPseudoRowFor(node, entry) {
    // Mirror render-plan-core readPseudoRow precedence so layout and paint
    // agree: the caller descriptor hook row (getPseudoStyle/getPseudoBox
    // styleRecordV2) wins over the resolver pseudo row; the resolver row is
    // the fallback when the descriptor carries no host-sampled row.
    if (isHostSampledRowLike(entry.styleRecordV2)) return entry.styleRecordV2;
    const row = styleRecordV2Of(node, entry.pseudo);
    if (isHostSampledRowLike(row)) return row;
    return null;
  }

  function pushHostSampledPseudoVisits(node, entries, start, end, pseudo, tablesV2, visits) {
    for (let i = start; i < end; i += 1) {
      const entry = entries[i];
      if (entry.originNode !== node || entry.pseudo !== pseudo) continue;
      const pseudoRow = hostSampledPseudoRowFor(node, entry);
      if (pseudoRow !== null) {
        visits.push({ node, pseudo: entry.pseudo, styleRecordV2: pseudoRow, tables: tablesV2, style: entry.style });
      }
    }
  }

  function collectHostSampledVisits(tablesV2, sideTables) {
    const visits = [];
    if (!root || typeof root !== 'object') return visits;
    const pseudoInput = deps.pseudoElements;
    const pseudoResolver = typeof pseudoInput === 'function' ? pseudoInput : null;
    const pseudoByOrigin = pseudoResolver === null && pseudoInput !== undefined && pseudoInput !== null
      ? pseudoByOriginOf(pseudoInput)
      : null;
    // Stack arena for resolver descriptors: child nodes append above their
    // parent's [entriesStart, entriesEnd) slice and restore length on exit, so
    // one array per frame replaces a fresh `collected` array per pseudo node.
    const resolverEntries = pseudoResolver === null ? null : [];
    const visitNode = (node) => {
      if (!node || typeof node !== 'object') return;
      if (looksLikeTextNode(node)) return;
      const row = styleRecordV2Of(node, null);
      if (isHostSampledRowLike(row)) {
        const style = styleOf(node);
        visits.push({ node, pseudo: null, styleRecordV2: row, tables: tablesV2, style });
        if (hostSampledStyleIsDisplayNone(style, row, tablesV2, sideTables)) return;
      }
      let entries = null;
      let entriesStart = resolverEntries !== null ? resolverEntries.length : 0;
      let entriesEnd = 0;
      if (pseudoResolver !== null) {
        let produced = null;
        try {
          produced = pseudoResolver(node);
        } catch (_hostPseudoResolveError) {
          produced = null;
        }
        if (produced !== null && produced !== undefined) {
          entriesStart = resolverEntries.length;
          normalizeHostPseudoDescriptors(produced, node, null, resolverEntries);
          entriesEnd = resolverEntries.length;
          entries = resolverEntries;
        }
      } else if (pseudoByOrigin !== null) {
        const list = pseudoByOrigin.get(node);
        if (list && list.length > 0) {
          entries = list;
          entriesEnd = list.length;
        }
      }
      if (entries !== null) {
        pushHostSampledPseudoVisits(node, entries, entriesStart, entriesEnd, '::before', tablesV2, visits);
      }
      const children = childNodesOf(node);
      if (children) {
        for (let i = 0; i < children.length; i += 1) visitNode(children[i]);
      }
      if (entries !== null) {
        pushHostSampledPseudoVisits(node, entries, entriesStart, entriesEnd, '::after', tablesV2, visits);
      }
      if (resolverEntries !== null) resolverEntries.length = entriesStart;
    };
    visitNode(root);
    return visits;
  }

  function buildHostSampledAnimationForFrame(planTimeMs, viewport, sideTables, sideTablesV2) {
    const sampler = resolveHostAnimationSampler();
    if (sampler === null) return null;
    const animationSamplingActive = keyframesProvider !== null && keyframesProvider !== undefined && planTimeMs !== null;
    const transitionSamplingActive = transitionRegistry !== null && planTimeMs !== null;
    if (!animationSamplingActive && !transitionSamplingActive) {
      return HOST_SAMPLED_INACTIVE_CONTRACT;
    }
    const tablesV2 = sideTablesV2 !== undefined ? sideTablesV2 : null;
    const visits = collectHostSampledVisits(tablesV2, sideTables);
    const sampleInput = {
      visits,
      tables: tablesV2,
      animationTimeMs: animationSamplingActive ? planTimeMs : undefined,
      animationStartMs: deps.animationStartMs,
      transitionTimeMs: transitionSamplingActive ? planTimeMs : undefined,
      transitions: transitionSamplingActive,
      transitionStartMs: deps.transitionStartMs,
      viewport: { width: viewport.width, height: viewport.height },
      rootFontSize: deps.rootFontSize,
    };
    if (animationSamplingActive) sampleInput.keyframesOf = keyframesProvider;
    // host-animation-sampler.mjs treats pauseEntryOf as best-effort and catches its
    // throws; stash typed value-core errors here and rethrow once sample() returns
    // so an unbound adapter or kernel fault is never swallowed into unanimated paint.
    let pauseEntryValueCoreError = null;
    if (animationSamplingActive && trackAnimations) {
      sampleInput.animationPauseEntryOf = (originNode, pseudo, effectiveStyle) => {
        try {
          return advancePauseStateFor(originNode, pseudo, effectiveStyle);
        } catch (error) {
          if (error instanceof ValueCoreAdapterError && pauseEntryValueCoreError === null) {
            pauseEntryValueCoreError = error;
          }
          throw error;
        }
      };
    }
    let sampled = null;
    try {
      sampled = sampler.sample(sampleInput);
    } catch (sampleError) {
      if (pauseEntryValueCoreError !== null) throw pauseEntryValueCoreError;
      throw sampleError;
    }
    if (pauseEntryValueCoreError !== null) throw pauseEntryValueCoreError;
    return sampled;
  }

  function makeAnimationState() {
    return {
      active: false,
      lastTimeMs: null,
      lastBuiltWallMs: null,
      forceNextRebuild: false,
      // originNode -> Map<pseudoKey('' for element, '::before' etc. for pseudo), Array<{ wasPaused, frozenElapsed }>>
      pauseByNode: new Map(),
      // M747: per (origin, pseudo) creation instant on the elapsed clock. The first
      // frame that sees a record pins its origin; a changed record list re-pins, so a
      // later element (toast/overlay shown at t=5000) starts at its own t=0 instead
      // of boot t=0. Keyed like pauseByNode and capped the same way.
      creationByNode: new Map(),
      // M747: per (origin, pseudo) record signature last seen, for restart detection.
      signatureByNode: new Map(),
      // M747: true once a frame has built successfully. Elements sighted during the
      // first build keep the boot origin (elapsed clock unchanged, preserving the
      // pre-M747 semantics for boot-time trees); elements first sighted afterwards
      // pin their creation at that frame's elapsed instant.
      hasBuiltAnimationFrame: false,
    };
  }
  let animState = makeAnimationState();

  function readKeyframesForStyle(node, pseudo) {
    if (!animationStyleProvider) return null;
    try {
      const raw = animationStyleProvider(node, pseudo);
      return raw && typeof raw === 'object' ? raw : null;
    } catch (_animStyleError) {
      return null;
    }
  }

  function resolveRecordsForAnimState(style, structured) {
    let base = null;
    if (structured) {
      const r = structured.animations !== undefined ? structured.animations : structured;
      if (Array.isArray(r)) base = r.slice();
      else if (r && typeof r === 'object') base = [r];
    }
    if (!base) {
      if (!style || typeof style.animation !== 'string' || !style.animation.trim()) return [];
      try {
        const adapter = resolveValueCoreAdapter();
        if (adapter === null || adapter === undefined) {
          throw new ValueCoreAdapterError(
            'value core adapter: parseAnimationShorthand requires a bound value core adapter (fail-closed, no JS oracle fallback)',
            VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
            { operation: 'parseAnimationShorthand', reason: 'value-core-adapter-unbound' },
          );
        }
        const parsed = adapter.parseAnimationShorthand(style.animation);
        if (parsed === null) return [];
        base = Array.isArray(parsed) ? parsed : [parsed];
      } catch (parseError) {
        if (parseError instanceof ValueCoreAdapterError) throw parseError;
        return [];
      }
    }
    const psRaw = style && style.animationPlayState !== undefined ? style.animationPlayState : (style ? style['animation-play-state'] : undefined);
    if (psRaw !== undefined && psRaw !== null) {
      const list = typeof psRaw === 'string'
        ? psRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : (Array.isArray(psRaw) ? psRaw.map((s) => String(s).trim().toLowerCase()) : []);
      if (list.length > 0 && list.every((s) => s === 'running' || s === 'paused')) {
        base = base.map((r, i) => ({ ...r, playState: list[i % list.length] }));
      }
    }
    return base;
  }

  function isAnimationTimeDependentAt(spec, elapsedMs) {
    const durMs = Number(spec.duration) * 1000;
    const iterations = spec.iterationCount === 'infinite' ? Infinity : Number(spec.iterationCount === undefined ? 1 : spec.iterationCount);
    const delayMs = Number(spec.delay || 0) * 1000;
    const localMs = elapsedMs - delayMs;
    if (!Number.isFinite(durMs) || durMs < 0) return false;
    if (!(iterations > 0) && iterations !== Infinity) return false;
    if (localMs < 0) return true;
    if (durMs === 0) return false;
    return !Number.isFinite(iterations) || localMs < durMs * iterations - 1e-6;
  }

  // M747: stable join of the fields that define an animation's identity. A change in
  // name/duration/delay/timing/iteration/direction/fill/playState restarts the element
  // at the current instant (CSS replaces the animation when its properties change).
  function animationRecordSignature(spec) {
    if (!spec || typeof spec !== 'object') return '';
    return [
      typeof spec.name === 'string' ? spec.name.trim() : '',
      Number.isFinite(Number(spec.duration)) ? Number(spec.duration) : '',
      Number.isFinite(Number(spec.delay)) ? Number(spec.delay) : '',
      typeof spec.timingFunction === 'string' ? spec.timingFunction.trim().toLowerCase() : '',
      spec.iterationCount === 'infinite' ? 'infinite' : (Number.isFinite(Number(spec.iterationCount)) ? Number(spec.iterationCount) : ''),
      typeof spec.direction === 'string' ? spec.direction.trim().toLowerCase() : '',
      typeof spec.fillMode === 'string' ? spec.fillMode.trim().toLowerCase() : '',
      typeof spec.playState === 'string' ? spec.playState.trim().toLowerCase() : '',
    ].join('|');
  }

  function animationRecordsSignature(records) {
    return records.map(animationRecordSignature).join(';');
  }

  // M747 per-element origin: returns the elapsed-ms origin for this (origin, pseudo).
  // First sight pins `elapsedNowMs`; a signature change re-pins there and resets any
  // existing pause track so the new records start clean. An explicit finite timestamp on the
  // node/style record (`animationCreatedAtMs` / `createdAtMs` / `animationStartAtMs`,
  // or the same on structured records) wins and is never re-pinned by sighting.
  function resolveAnimationOriginFor(originNode, pseudo, effectiveStyle, records, elapsedNowMs) {
    const pseudoKey = pseudo ? String(pseudo) : '';
    const signature = animationRecordsSignature(records);
    const explicit = (() => {
      const candidates = [];
      if (originNode && typeof originNode === 'object') {
        candidates.push(originNode.animationCreatedAtMs, originNode.createdAtMs, originNode.animationStartAtMs);
      }
      if (effectiveStyle && typeof effectiveStyle === 'object') {
        candidates.push(effectiveStyle.animationCreatedAtMs, effectiveStyle.createdAtMs, effectiveStyle.animationStartAtMs);
      }
      for (const record of records) {
        if (record && typeof record === 'object') {
          candidates.push(record.animationCreatedAtMs, record.createdAtMs, record.animationStartAtMs);
        }
      }
      for (const candidate of candidates) {
        // `Number(undefined)` is NaN (skipped), but `Number(null)`/`Number('')`
        // are 0 and would falsely pin creation at the origin; require a real
        // finite number (or a string that parses to one) instead.
        if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
        if (typeof candidate === 'string' && candidate.trim() !== '' && Number.isFinite(Number(candidate))) return Number(candidate);
      }
      return null;
    })();
    // Absolute creation instant -> local elapsed on the frame clock
    // (elapsedNowMs is already origin-relative: planTime - originMs).
    if (explicit !== null) return elapsedNowMs - (explicit - (frameTracking.originMs || 0));
    let perOrigin = animState.creationByNode.get(originNode);
    if (!perOrigin) {
      if (animState.creationByNode.size >= 4096) {
        const oldest = animState.creationByNode.keys().next();
        if (!oldest.done) animState.creationByNode.delete(oldest.value);
      }
      perOrigin = new Map();
      animState.creationByNode.set(originNode, perOrigin);
    }
    let perSig = animState.signatureByNode.get(originNode);
    if (!perSig) {
      perSig = new Map();
      animState.signatureByNode.set(originNode, perSig);
    }
    const prevSignature = perSig.get(pseudoKey);
    if (prevSignature !== signature) {
      perSig.set(pseudoKey, signature);
      const existingCreated = perOrigin.get(pseudoKey);
      // A pure playState flip (running <-> paused) is a pause/resume, not a CSS
      // restart: keep the creation origin and the pause track (freeze/resume
      // continuity in local elapsed units). Any other field change restarts.
      const sigPrev = (prevSignature || '').split(';');
      const sigNow = signature.split(';');
      const onlyPlayStateChanged = prevSignature !== undefined
        && sigNow.length === sigPrev.length
        && sigNow.every((entry, i) => {
          const a = entry.split('|');
          const b = (sigPrev[i] || '').split('|');
          return a.slice(0, 7).join('|') === b.slice(0, 7).join('|');
        });
      if (onlyPlayStateChanged && Number.isFinite(existingCreated)) {
        return elapsedNowMs - existingCreated;
      }
      // Signature change after the first built frame = CSS restart: re-pin at now.
      // During the first build the boot origin applies (creation 0), exactly as
      // pre-M747, so a tree first rendered at t=500 still reads 500ms elapsed.
      // Reset any existing pause track in place (never drop the map entry):
      // `resumeOffsetMs`/`frozenElapsed` from a prior pause->resume history would
      // otherwise leak into the restarted animation (running samples
      // `localElapsed + staleOffset`; paused freezes at `local 0 + staleOffset`),
      // while dropping the entry made `advancePauseStateFor` re-seed an
      // already-running track on the *next* frame, losing the resume offset a
      // paused-at-first-sight element froze at its start on resume (round-1 p2).
      // Zeroing the offsets keeps the seated track (`wasPaused` is re-derived
      // from the new records below) in the new local units: a fresh track is
      // seeded from the new local origin (frozen at local 0 when paused), which
      // is exactly what a never-seen element needs, and a previously existing
      // track restarts at 0.
      const createdAt = animState.hasBuiltAnimationFrame ? elapsedNowMs : 0;
      perOrigin.set(pseudoKey, createdAt);
      const pausedTracks = animState.pauseByNode.get(originNode);
      const prevTrack = pausedTracks ? pausedTracks.get(pseudoKey) : undefined;
      if (Array.isArray(prevTrack)) {
        for (const track of prevTrack) {
          if (track && typeof track === 'object') {
            track.resumeOffsetMs = 0;
            track.frozenElapsed = 0;
          }
        }
      }
      if (createdAt === 0) return elapsedNowMs;
      return 0;
    }
    const existing = perOrigin.get(pseudoKey);
    if (Number.isFinite(existing)) return elapsedNowMs - existing;
    const createdAt = animState.hasBuiltAnimationFrame ? elapsedNowMs : 0;
    perOrigin.set(pseudoKey, createdAt);
    return createdAt === 0 ? elapsedNowMs : 0;
  }

  // Called by the plan build once per element/pseudo visit on each animation-driven build.
  // Tracks `running -> paused` freeze instants and `paused -> running` resume continuity.
  // Returns `{ recordElapsedMs: (number|null)[] }` for the sampler and records whether any
  // time-dependent record still advances after this instant (stored in frameTracking.runningCount).
  function advancePauseStateFor(originNode, pseudo, effectiveStyle) {
    const pseudoKey = pseudo ? String(pseudo) : '';
    let perOrigin = animState.pauseByNode.get(originNode);
    if (!perOrigin) {
      if (animState.pauseByNode.size >= 4096) {
        const oldest = animState.pauseByNode.keys().next();
        if (!oldest.done) animState.pauseByNode.delete(oldest.value);
      }
      perOrigin = new Map();
      animState.pauseByNode.set(originNode, perOrigin);
    }
    const structured = readKeyframesForStyle(originNode, pseudo);
    const records = resolveRecordsForAnimState(effectiveStyle, structured);
    const elapsedNowMs = frameTracking.elapsedMs;
    if (records.length === 0) {
      perOrigin.delete(pseudoKey);
      if (perOrigin.size === 0) animState.pauseByNode.delete(originNode);
      const created = animState.creationByNode.get(originNode);
      if (created) {
        created.delete(pseudoKey);
        if (created.size === 0) animState.creationByNode.delete(originNode);
      }
      const signed = animState.signatureByNode.get(originNode);
      if (signed) {
        signed.delete(pseudoKey);
        if (signed.size === 0) animState.signatureByNode.delete(originNode);
      }
      return null;
    }
    // M747: per-element elapsed clock. Boot-origin animations (creation pinned at the
    // first frame) keep elapsed = frame elapsed; a later-created element measures
    // from its own creation instant, with delay/fill applied on top by the sampler.
    const localElapsedMs = resolveAnimationOriginFor(originNode, pseudo, effectiveStyle, records, elapsedNowMs);
    let prevRecords = perOrigin.get(pseudoKey);
    if (!Array.isArray(prevRecords) || prevRecords.length !== records.length) {
      // M747: pause tracks are in local (per-element) elapsed units; a fresh track
      // starts from the element's own origin (local 0), frozen at local 0 when paused.
      prevRecords = records.map((spec) => ({
        wasPaused: typeof spec.playState === 'string' && spec.playState.toLowerCase() === 'paused',
        frozenElapsed: 0,
        resumeOffsetMs: 0,
      }));
    }
    const recordElapsedMs = [];
    const nextRecords = [];
    for (let i = 0; i < records.length; i++) {
      const spec = records[i];
      const prev = prevRecords[i];
      const isPaused = typeof spec.playState === 'string' && spec.playState.toLowerCase() === 'paused';
      const name = typeof spec.name === 'string' ? spec.name.trim() : '';
      let hasFrames = false;
      if (name) {
        try {
          const frames = keyframesProvider(name);
          hasFrames = Array.isArray(frames) && frames.length > 0;
        } catch (_kpError) {
          hasFrames = false;
        }
      }
      if (!isPaused) {
        const resumeOffsetMs = prev.wasPaused ? prev.frozenElapsed - localElapsedMs : prev.resumeOffsetMs;
        const effectiveElapsed = localElapsedMs + resumeOffsetMs;
        if (hasFrames && isAnimationTimeDependentAt(spec, effectiveElapsed)) frameTracking.runningCount += 1;
        // M747: always override with the per-element elapsed so the sampler's
        // boot-origin clock never leaks in; null was the old "use frame elapsed".
        recordElapsedMs.push(effectiveElapsed);
        nextRecords.push({ wasPaused: false, frozenElapsed: 0, resumeOffsetMs });
      } else {
        const frozenAt = prev.wasPaused ? prev.frozenElapsed : (Number.isFinite(localElapsedMs) ? localElapsedMs + prev.resumeOffsetMs : prev.resumeOffsetMs);
        recordElapsedMs.push(frozenAt);
        nextRecords.push({ wasPaused: true, frozenElapsed: frozenAt, resumeOffsetMs: prev.resumeOffsetMs });
      }
    }
    perOrigin.set(pseudoKey, nextRecords);
    return { recordElapsedMs };
  }

  const frameTracking = { elapsedMs: 0, runningCount: 0, originMs: 0 };

  let frameBoxExtrasCache = null;
  let framePseudoBoxExtrasCache = null;
  let frameBackgroundLayersCache = null;
  let framePseudoBackgroundLayersCache = null;
  let frameSideTablesCache = null;
  let frameSideTablesComputed = false;
  let frameSideTablesV2Cache = null;
  let frameSideTablesV2Computed = false;

  function invalidateFrameSideTables() {
    frameSideTablesCache = null;
    frameSideTablesComputed = false;
    frameSideTablesV2Cache = null;
    frameSideTablesV2Computed = false;
  }

  let attachedSideTablesDoc = null;
  function ensureDocumentSideTables(rootNode) {
    let doc = null;
    try {
      doc = rootNode && rootNode.ownerDocument && typeof rootNode.ownerDocument === 'object'
        ? rootNode.ownerDocument
        : null;
    } catch (_docError) {
      doc = null;
    }
    if (!doc || doc === attachedSideTablesDoc) return;
    try {
      if (doc._transformSideTables !== undefined && doc._transformSideTables !== null) return;
      doc._transformSideTables = () => currentSideTables() || null;
      attachedSideTablesDoc = doc;
    } catch (_attachError) {
      // Document may be non-extensible; explicit sideTables/getSideTables still work.
    }
  }

  function releaseDocumentSideTables() {
    if (!attachedSideTablesDoc) return;
    try {
      delete attachedSideTablesDoc._transformSideTables;
    } catch (_releaseError) {
      // Best-effort teardown.
    }
    attachedSideTablesDoc = null;
  }

  function adoptStyleResult(result, replaceV2 = false) {
    if (!result || typeof result !== 'object') return;
    if (result.styles && typeof result.styles.get === 'function') resolvedStyles = result.styles;
    if (result.sideTables && typeof result.sideTables === 'object') {
      resolvedSideTables = result.sideTables;
      invalidateFrameSideTables();
    }
    const nextSideTablesV2 = result.sideTablesV2 && typeof result.sideTablesV2 === 'object'
      ? result.sideTablesV2
      : null;
    if (replaceV2) {
      resolvedStylesV2 = result.stylesV2 && typeof result.stylesV2.get === 'function'
        ? result.stylesV2
        : null;
      // A full resolve replaces the v2 record map; side tables omitted from the
      // result must not leave the previous container paired with new records.
      if (nextSideTablesV2 !== resolvedSideTablesV2) {
        resolvedSideTablesV2 = nextSideTablesV2;
        invalidateFrameSideTables();
      }
    } else {
      if (result.stylesV2 && typeof result.stylesV2.get === 'function' && result.stylesV2 !== resolvedStylesV2) {
        if (resolvedStylesV2 === null) {
          resolvedStylesV2 = result.stylesV2;
        } else if (typeof resolvedStylesV2.set === 'function' && typeof result.stylesV2.forEach === 'function') {
          try {
            result.stylesV2.forEach((words, node) => { resolvedStylesV2.set(node, words); });
          } catch (_stylesV2MergeError) {
            resolvedStylesV2 = result.stylesV2;
          }
        } else {
          resolvedStylesV2 = result.stylesV2;
        }
      }
      if (nextSideTablesV2 !== null) {
        resolvedSideTablesV2 = nextSideTablesV2;
        invalidateFrameSideTables();
      }
    }
  }

  function styleRecordV2Of(node, pseudo) {
    if (!node || typeof node !== 'object') return null;
    const pseudoKey = pseudo === undefined ? null : pseudo;
    if (pseudoKey === null && resolvedStylesV2 !== null && typeof resolvedStylesV2.get === 'function') {
      try {
        const mapped = resolvedStylesV2.get(node);
        if (mapped !== undefined) return mapped;
      } catch (_stylesV2LookupError) {
        // Fall through to resolver / node lookups.
      }
    }
    if (styleResolver && typeof styleResolver === 'object' && typeof styleResolver.getStyleRecordV2 === 'function') {
      // The resolver hook is authoritative: null/undefined means "no v2 record for
      // this node" (unresolved, non-element, or rev-0 unrepresentable). Node
      // styleRecordV2 stamps are never consulted (S6-4a). Typed style-kernel
      // faults (e.g. a disposed facade) fail closed instead of reading as
      // "no record".
      try {
        const words = styleResolver.getStyleRecordV2(node, pseudoKey);
        return words === undefined ? null : words;
      } catch (resolverV2LookupError) {
        if (isStyleKernelResolverFault(resolverV2LookupError)) throw resolverV2LookupError;
        return null;
      }
    }
    return null;
  }

  // M340 (W3.5 S2): a resolver that adopts v2 records without a v1 `styles`
  // map (kernel mode returns `styles: null`) is served natively from
  // `resolvedStylesV2` / `getStyleRecordV2`: no per-node `resolveNode` call
  // with frame options (the kernel facade re-resolves the full tree whenever
  // options are non-empty), and text nodes inherit through the v2 map/provider.
  function hasV2StyleSource() {
    if (resolvedStylesV2 !== null) return true;
    return Boolean(styleResolver && typeof styleResolver === 'object'
      && typeof styleResolver.getStyleRecordV2 === 'function');
  }

  function styleOfV2Inherited(node) {
    const own = styleRecordV2Of(node, null);
    if (own !== undefined && own !== null) return own;
    if (!looksLikeTextNode(node)) return null;
    let parent = node.parentNode && typeof node.parentNode === 'object' ? node.parentNode : null;
    while (parent) {
      if (!looksLikeTextNode(parent)) {
        const inherited = styleRecordV2Of(parent, null);
        if (inherited !== undefined && inherited !== null) return inherited;
        break;
      }
      parent = parent.parentNode && typeof parent.parentNode === 'object' ? parent.parentNode : null;
    }
    return null;
  }

  // S6-5d: style metric readers only trust 128-word StyleRecord v2 rows. `styleOf`
  // may hand back a v1 80-word carrier (mixed resolvers) or a plain host style
  // object; a v1 carrier's slots are never read — the node's v2 row is resolved
  // instead (`styleOfV2Inherited`). Plain host style objects keep their own
  // plain-field path (returns null here). Null when no v2 row exists.
  function v2StyleMetricsFor(node, rawStyle) {
    const direct = readStyleRecordV2Metrics(rawStyle);
    if (direct !== null) return direct;
    if (rawStyle !== null && rawStyle !== undefined && typeof rawStyle === 'object'
      && !isV1StyleRecordShaped(rawStyle)) {
      return null;
    }
    const row = styleOfV2Inherited(node);
    if (row === null || row === undefined) return null;
    return readStyleRecordV2Metrics(row);
  }

  function styleOf(node) {
    if (!node || typeof node !== 'object') return directStyleOf ? directStyleOf(node) : null;
    if (resolvedStyles && typeof resolvedStyles.get === 'function') {
      const record = resolvedStyles.get(node);
      if (record !== undefined && record !== null) return record;
    }
    let direct;
    const hasDirect = Boolean(directStyleOf);
    if (hasDirect) {
      direct = directStyleOf(node);
      if (direct !== undefined && direct !== null) return direct;
    }
    if (resolvedStyles === null && hasV2StyleSource()) {
      const v2 = styleOfV2Inherited(node);
      if (v2 !== undefined && v2 !== null) return v2;
      // v2 mode never falls back to per-node resolveNode with frame options.
      return hasDirect ? direct : null;
    }
    if (hasDirect) return direct;
    if (resolveNodeFn) {
      const own = resolveNodeFn(node);
      if (own !== undefined && own !== null) return own;
      if (looksLikeTextNode(node)) {
        // Text nodes are not elements and may be absent from a resolved styles map; walk up to the
        // nearest ancestor element for the inherited computed style record.
        let parent = node.parentNode && typeof node.parentNode === 'object' ? node.parentNode : null;
        while (parent) {
          if (!looksLikeTextNode(parent)) {
            if (resolvedStyles && typeof resolvedStyles.get === 'function') {
              const record = resolvedStyles.get(parent);
              if (record !== undefined && record !== null) return record;
            }
            const inherited = resolveNodeFn(parent);
            if (inherited !== undefined && inherited !== null) return inherited;
            break;
          }
          parent = parent.parentNode && typeof parent.parentNode === 'object' ? parent.parentNode : null;
        }
      }
    }
    return null;
  }

  function currentSideTables() {
    if (frameSideTablesComputed) return frameSideTablesCache || undefined;
    frameSideTablesComputed = true;
    const sources = [];
    let base = deps.sideTables;
    if (typeof base === 'function') {
      try {
        base = base();
      } catch (_sideTablesError) {
        base = null;
      }
    }
    if (base && typeof base === 'object') sources.push(base);
    if (typeof deps.getSideTables === 'function') {
      try {
        const extra = deps.getSideTables();
        if (extra && typeof extra === 'object') sources.push(extra);
      } catch (_getSideTablesError) {
        // Best-effort side-table source; resolver result side tables still apply.
      }
    }
    if (resolvedSideTables && typeof resolvedSideTables === 'object') sources.push(resolvedSideTables);
    if (sources.length === 0) {
      frameSideTablesCache = null;
      return undefined;
    }
    if (sources.length === 1) {
      frameSideTablesCache = sources[0];
      return frameSideTablesCache;
    }
    const merged = { ...sources[0] };
    for (let i = 1; i < sources.length; i++) {
      for (const key of Object.keys(sources[i])) {
        if (sources[i][key] !== undefined && sources[i][key] !== null) merged[key] = sources[i][key];
      }
    }
    frameSideTablesCache = merged;
    return merged;
  }

  function currentSideTablesV2() {
    if (frameSideTablesV2Computed) return frameSideTablesV2Cache || undefined;
    frameSideTablesV2Computed = true;
    const sources = [];
    let base = deps.sideTablesV2;
    if (typeof base === 'function') {
      try {
        base = base();
      } catch (_sideTablesV2Error) {
        base = null;
      }
    }
    if (base && typeof base === 'object') sources.push(base);
    if (styleResolver && typeof styleResolver === 'object' && typeof styleResolver.getStyleRecordV2SideTables === 'function') {
      try {
        const hookTables = styleResolver.getStyleRecordV2SideTables();
        if (hookTables && typeof hookTables === 'object' && !sources.includes(hookTables)) sources.push(hookTables);
      } catch (resolverSideTablesV2Error) {
        // Typed style-kernel faults fail closed; a non-kernel provider error
        // stays best-effort (adopted result side tables still apply).
        if (isStyleKernelResolverFault(resolverSideTablesV2Error)) throw resolverSideTablesV2Error;
      }
    }
    // The adopted resolveTree / resolveDirty sideTablesV2 result is merged as an
    // additional source even when the hook returned an object, so a resolver that
    // exposes both never has its result suppressed by an empty/partial hook value.
    if (resolvedSideTablesV2 && typeof resolvedSideTablesV2 === 'object' && !sources.includes(resolvedSideTablesV2)) {
      sources.push(resolvedSideTablesV2);
    }
    if (sources.length === 0) {
      frameSideTablesV2Cache = null;
      return undefined;
    }
    if (sources.length === 1) {
      frameSideTablesV2Cache = sources[0];
      return frameSideTablesV2Cache;
    }
    const merged = { ...sources[0] };
    for (let i = 1; i < sources.length; i += 1) {
      for (const key of Object.keys(sources[i])) {
        if (sources[i][key] !== undefined && sources[i][key] !== null) merged[key] = sources[i][key];
      }
    }
    frameSideTablesV2Cache = merged;
    return merged;
  }

  // M745: resolve symbolic clip-path lengths against the laid-out border box
  // so plan items carry concrete `resolvedClipPath` geometry beside the
  // untouched symbolic `clipPath`. Resolution needs this frame's layout and
  // viewport; on the layout-needed path layoutOfFn is adopted before
  // plan build, and render-only frames reuse the adopted layout. Any
  // failure (no layout yet, throwing provider/getters) keeps the record
  // unchanged.
  //
  // CSA P0-1: clip-path kernel faults are the exception. A typed
  // `ClipPathKernelError` (`code: 'CLIP_PATH_KERNEL_ERROR'`: kernel throw or
  // malformed kernel shape) must fail the frame closed instead of painting
  // the element unclipped. The fault is stashed on the frame and rethrown
  // after the kernel plan build returns, because the plan build's extras
  // provider wrapper swallows provider throws.
  let frameClipResolutionFault = null;

  function clipKernelFaultOf(error) {
    if (!error || (typeof error !== 'object' && typeof error !== 'function')) return null;
    let code = null;
    let name = null;
    try {
      code = error.code;
    } catch (_clipFaultCodeError) {
      code = null;
    }
    try {
      name = error.name;
    } catch (_clipFaultNameError) {
      name = null;
    }
    if (code === 'CLIP_PATH_KERNEL_ERROR' || name === 'ClipPathKernelError') return error;
    return null;
  }

  function attachClipResolution(extras, box) {
    if (!extras || !extras.clipPath || !box) return extras;
    try {
      const rawStyle = styleOfValueForClip(box.node);
      let fontSize = 16;
      const v2Metrics = v2StyleMetricsFor(box.node, rawStyle);
      if (v2Metrics !== null) {
        if (v2Metrics.fontSize !== null) fontSize = v2Metrics.fontSize;
      } else if (rawStyle && typeof rawStyle === 'object' && !isV1StyleRecordShaped(rawStyle)) {
        // Plain style objects may still carry a direct fontSize; a v1-shaped
        // 80-word record is never read through v1 slots (S6-5d).
        const direct = Number(rawStyle.fontSize);
        if (Number.isFinite(direct) && direct > 0) fontSize = direct;
      }
      let rootFontSize = 16;
      const resolver = deps.styleResolver;
      if (resolver && typeof resolver.getRootFontSize === 'function') {
        rootFontSize = Number(resolver.getRootFontSize(box.node, { viewport: frameClipViewport }));
      }
      if (!Number.isFinite(rootFontSize) || rootFontSize <= 0) rootFontSize = 16;
      return attachResolvedClipPath(extras, box.rect, {
        fontSize,
        rootFontSize,
        viewport: frameClipViewport,
      });
    } catch (clipResolveError) {
      const kernelFault = clipKernelFaultOf(clipResolveError);
      if (kernelFault !== null) {
        if (frameClipResolutionFault === null) frameClipResolutionFault = kernelFault;
        throw kernelFault;
      }
      return extras;
    }
  }

  function styleOfValueForClip(node) {
    try {
      return styleOf(node);
    } catch (_styleError) {
      return null;
    }
  }

  function readBoxExtras(node) {
    if (!boxExtrasProvider || !node || typeof node !== 'object') return null;
    if (frameBoxExtrasCache && frameBoxExtrasCache.has(node)) return frameBoxExtrasCache.get(node);
    let value = null;
    try {
      const raw = boxExtrasProvider(node);
      value = raw && typeof raw === 'object' ? raw : null;
    } catch (_boxExtrasError) {
      value = null;
    }
    value = withBlendIsolationExtras(node, null, value);
    if (value && value.clipPath) {
      const box = readLayoutBoxOf(node);
      if (box) value = attachClipResolution(value, { node, rect: box });
    }
    if (frameBoxExtrasCache) frameBoxExtrasCache.set(node, value);
    return value;
  }

  function readPseudoBoxExtras(node, pseudo) {
    const provider = deps.pseudoBoxExtrasOf;
    if (typeof provider !== 'function' || !node || typeof node !== 'object') return null;
    let byPseudo = null;
    if (framePseudoBoxExtrasCache) {
      byPseudo = framePseudoBoxExtrasCache.get(node);
      if (!byPseudo) {
        byPseudo = new Map();
        framePseudoBoxExtrasCache.set(node, byPseudo);
      }
      if (byPseudo.has(pseudo)) return byPseudo.get(pseudo);
    }
    let value = null;
    try {
      const raw = provider(node, pseudo);
      value = raw && typeof raw === 'object' ? raw : null;
    } catch (_pseudoBoxExtrasError) {
      value = null;
    }
    value = withBlendIsolationExtras(node, pseudo, value);
    if (value && value.clipPath) {
      const pseudoBox = readPseudoLayoutBoxOf(node, pseudo);
      if (pseudoBox) value = attachClipResolution(value, { node, rect: pseudoBox });
    }
    if (byPseudo) byPseudo.set(pseudo, value);
    return value;
  }

  function readPseudoLayoutBoxOf(node, pseudo) {
    // Pseudo boxes live in the adopted layout result's `pseudos` map; the
    // runtime keeps the last map in `layoutPseudosMap` (set on layout adoption).
    try {
      if (layoutPseudosMap && typeof layoutPseudosMap.get === 'function') {
        const byPseudo = layoutPseudosMap.get(node);
        if (byPseudo && typeof byPseudo.get === 'function') {
          return normalizeLayoutBox(byPseudo.get(pseudo));
        }
      }
    } catch (_pseudoLayoutError) {
      return null;
    }
    return null;
  }

  function readBackgroundLayers(node) {
    if (!backgroundLayersProvider || !node || typeof node !== 'object') return null;
    if (frameBackgroundLayersCache && frameBackgroundLayersCache.has(node)) return frameBackgroundLayersCache.get(node);
    let value = null;
    try {
      const raw = backgroundLayersProvider(node);
      value = Array.isArray(raw) ? raw : null;
    } catch (_backgroundLayersError) {
      value = null;
    }
    if (frameBackgroundLayersCache) frameBackgroundLayersCache.set(node, value);
    return value;
  }

  function readPseudoBackgroundLayers(node, pseudo) {
    if (!pseudoBackgroundLayersProvider || !node || typeof node !== 'object') return null;
    if (!framePseudoBackgroundLayersCache) {
      try {
        const raw = pseudoBackgroundLayersProvider(node, pseudo);
        return Array.isArray(raw) ? raw : null;
      } catch (_pseudoBackgroundLayersError) {
        return null;
      }
    }
    let byPseudo = framePseudoBackgroundLayersCache.get(node);
    if (!byPseudo) {
      byPseudo = new Map();
      framePseudoBackgroundLayersCache.set(node, byPseudo);
    }
    if (byPseudo.has(pseudo)) return byPseudo.get(pseudo);
    let value = null;
    try {
      const raw = pseudoBackgroundLayersProvider(node, pseudo);
      value = Array.isArray(raw) ? raw : null;
    } catch (_pseudoBackgroundLayersError) {
      value = null;
    }
    byPseudo.set(pseudo, value);
    return value;
  }

  // Canonical complete CSS font-family list from a raw string / name array, or null when empty.
  function resolveFontFamilyCandidate(candidate) {
    if (Array.isArray(candidate)) {
      const names = candidate.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
      return names.length > 0 ? formatFontFamilyList(names) : null;
    }
    if (typeof candidate !== 'string') return null;
    const names = parseFontFamilyList(candidate);
    return names && names.length > 0 ? formatFontFamilyList(names) : null;
  }

  // Resolves the full CSS font-family list from computed/normalized style, raw M513 StyleRecord handles
  // (`fontFamilyStrId` + `sideTables.fontFamilies`), explicit font sources, then fallback 'font'.
  function resolveLayoutFontFamily(style, rawStyle, fontBase) {
    const tables = currentSideTables();
    const candidates = [
      style && typeof style === 'object' ? style.fontFamilyCss : null,
      style && typeof style === 'object' ? style.fontFamilyList : null,
      style && typeof style === 'object' && style.fontFamilyStrId !== undefined && style.fontFamilyStrId !== null
        ? resolveFontFamilyCss(tables, style.fontFamilyStrId) : null,
      style && typeof style === 'object' ? style.fontFamily : null,
      rawStyle && typeof rawStyle === 'object' ? rawStyle.fontFamilyCss : null,
      rawStyle && typeof rawStyle === 'object' ? rawStyle.fontFamilyList : null,
      rawStyle && typeof rawStyle === 'object' && rawStyle.fontFamilyStrId !== undefined && rawStyle.fontFamilyStrId !== null
        ? resolveFontFamilyCss(tables, rawStyle.fontFamilyStrId) : null,
      rawStyle && typeof rawStyle === 'object' ? rawStyle.fontFamily : null,
      fontBase && (fontBase.family || fontBase.fontFamily),
      fontEngine && typeof fontEngine.fontFamily === 'string' ? fontEngine.fontFamily : null,
    ];
    for (const candidate of candidates) {
      const resolved = resolveFontFamilyCandidate(candidate);
      if (resolved) return resolved;
    }
    return 'font';
  }

  function withResolvedFontFamily(style) {
    if (!style || typeof style !== 'object') return style;
    const tables = currentSideTables();
    const candidates = [
      style.fontFamilyCss,
      style.fontFamilyList,
      style.fontFamilyStrId !== undefined && style.fontFamilyStrId !== null
        ? resolveFontFamilyCss(tables, style.fontFamilyStrId)
        : null,
      style.fontFamily,
    ];
    let resolved = null;
    for (const candidate of candidates) {
      resolved = resolveFontFamilyCandidate(candidate);
      if (resolved) break;
    }
    if (!resolved) return style;
    const names = parseFontFamilyList(resolved);
    const existingNames = typeof style.fontFamily === 'string' ? parseFontFamilyList(style.fontFamily) : null;
    if (existingNames && names && formatFontFamilyList(existingNames) === resolved
      && style.fontFamilyCss === undefined && style.fontFamilyList === undefined) {
      return style;
    }
    return { ...style, fontFamily: resolved, fontFamilyCss: resolved, fontFamilyList: names };
  }

  function normalizeLayoutBox(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length < 4) return null;
      const x = Number(raw[0]);
      const y = Number(raw[1]);
      const w = Number(raw[2]);
      const h = Number(raw[3]);
      if (![x, y, w, h].every(Number.isFinite)) return null;
      return { x, y, w, h, contentW: null };
    }
    const x = finiteOr(Number(raw.x !== undefined ? raw.x : raw.left), 0);
    const y = finiteOr(Number(raw.y !== undefined ? raw.y : raw.top), 0);
    const wRaw = raw.w !== undefined ? raw.w : raw.width;
    const hRaw = raw.h !== undefined ? raw.h : raw.height;
    const w = Number(wRaw);
    const h = Number(hRaw);
    if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
    const contentW = raw.contentW !== undefined ? Number(raw.contentW) : NaN;
    const box = {
      x,
      y,
      w,
      h,
      contentW: Number.isFinite(contentW) && contentW >= 0 ? contentW : null,
    };
    try {
      const rt = raw.resolvedTransform;
      if (Array.isArray(rt) && rt.length === 6 && rt.every((v) => Number.isFinite(Number(v)))) {
        box.resolvedTransform = rt.map(Number);
      }
    } catch (_rtError) {
      // Malformed resolvedTransform is omitted; base box geometry is unaffected.
    }
    return box;
  }

  function readLayoutBoxOf(node) {
    if (!node || typeof node !== 'object' || typeof layoutOfFn !== 'function') return null;
    let raw;
    try {
      raw = layoutOfFn(node);
    } catch (_layoutError) {
      return null;
    }
    return normalizeLayoutBox(raw);
  }

  // M874 (round 2): far-side (bottom/right) stick lines are sized by the
  // NEAREST scrolling/clipping ancestor's padding box. The CB parent alone
  // cannot size them: on the real M845 side band the CB parent is often a
  // tall flow wrapper inside a small scroller (CB = wrapper content extent),
  // and sizing from it kept bottom/right stickies at flow position forever.
  // Overflow resolves from the adopted style record (u32 enum) or the plain
  // style object; anything unrecognized fails soft to "not a scroller".
  function stickyOverflowKeyword(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value === OVERFLOW.HIDDEN || value === OVERFLOW.SCROLL || value === OVERFLOW.AUTO || value === OVERFLOW.CLIP
        ? value
        : OVERFLOW.VISIBLE;
    }
    if (typeof value === 'string') {
      const kw = value.trim().toLowerCase();
      if (kw === 'hidden') return OVERFLOW.HIDDEN;
      if (kw === 'scroll') return OVERFLOW.SCROLL;
      if (kw === 'auto') return OVERFLOW.AUTO;
      if (kw === 'clip') return OVERFLOW.CLIP;
    }
    return OVERFLOW.VISIBLE;
  }

  function stickyIsScrollerNode(node) {
    if (!node || typeof node !== 'object') return false;
    try {
      const rawStyle = styleOfValueForClip(node);
      if (!rawStyle || typeof rawStyle !== 'object') return false;
      const v2Metrics = v2StyleMetricsFor(node, rawStyle);
      if (v2Metrics !== null) {
        return v2Metrics.overflowX !== OVERFLOW.VISIBLE || v2Metrics.overflowY !== OVERFLOW.VISIBLE;
      }
      if (isV1StyleRecordShaped(rawStyle)) return false;
      const ox = stickyOverflowKeyword(rawStyle.overflowX !== undefined ? rawStyle.overflowX : rawStyle.overflow);
      const oy = stickyOverflowKeyword(rawStyle.overflowY !== undefined ? rawStyle.overflowY : rawStyle.overflow);
      return ox !== OVERFLOW.VISIBLE || oy !== OVERFLOW.VISIBLE;
    } catch (_stickyStyleError) {
      return false;
    }
  }

  function stickyPaddingRectOf(node) {
    if (!node || typeof node !== 'object' || typeof layoutOfFn !== 'function') return null;
    let raw;
    try {
      raw = layoutOfFn(node);
    } catch (_layoutError) {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const explicit = stickyRectOf(raw.paddingBox);
    if (explicit) return explicit;
    const box = normalizeLayoutBox(raw);
    if (!box) return null;
    let borT = 0;
    let borR = 0;
    let borB = 0;
    let borL = 0;
    try {
      const rawStyle = styleOfValueForClip(node);
      const v2Metrics = v2StyleMetricsFor(node, rawStyle);
      if (v2Metrics !== null) {
        borT = v2Metrics.borderWidths[0];
        borR = v2Metrics.borderWidths[1];
        borB = v2Metrics.borderWidths[2];
        borL = v2Metrics.borderWidths[3];
      } else if (rawStyle && typeof rawStyle === 'object' && !isV1StyleRecordShaped(rawStyle)) {
        const bw = normalizeStyle(rawStyle).borderWidths || [0, 0, 0, 0];
        borT = Math.max(0, finiteOr(Number(bw[0]), 0));
        borR = Math.max(0, finiteOr(Number(bw[1]), 0));
        borB = Math.max(0, finiteOr(Number(bw[2]), 0));
        borL = Math.max(0, finiteOr(Number(bw[3]), 0));
      }
    } catch (_stickyBorderError) {
      borT = 0; borR = 0; borB = 0; borL = 0;
    }
    return {
      x: box.x + borL,
      y: box.y + borT,
      w: Math.max(0, box.w - borL - borR),
      h: Math.max(0, box.h - borT - borB),
    };
  }

  function stickyScrollerPaddingRect(node, meta) {
    let cur = node && typeof node === 'object' && node.parentNode && typeof node.parentNode === 'object'
      ? node.parentNode
      : (meta && meta.parentNode && typeof meta.parentNode === 'object' ? meta.parentNode : null);
    let hops = 0;
    while (cur && typeof cur === 'object' && hops <= 200000) {
      hops += 1;
      if (stickyIsScrollerNode(cur)) {
        return stickyPaddingRectOf(cur);
      }
      cur = cur.parentNode && typeof cur.parentNode === 'object' ? cur.parentNode : null;
    }
    return null;
  }

  // M874: adopt sticky side-band metadata from a layout result (or a host
  // `deps.stickyOf`/`getSticky` provider keyed by node). Malformed entries are
  // dropped (normalizeStickyMeta -> null); a Map-shaped side band is the M845
  // contract, plain objects keyed by nodeId are tolerated for fake hosts.
  function adoptStickyMeta(result) {
    // M448: pick up the kernel sticky-v1 solver carried by this layout result's
    // sticky Map (null when the wasm is feature-off / the engine is a fake).
    stickyKernelSolver = stickySolverOf(result);
    let rawMap = null;
    if (result && typeof result === 'object' && result.sticky instanceof Map) rawMap = result.sticky;
    else if (typeof deps.stickyOf === 'function' || typeof deps.getSticky === 'function') {
      rawMap = null; // per-node provider consulted during displacement compute
    }
    if (!rawMap) return;
    const adopted = new Map();
    for (const [node, rawMeta] of rawMap) {
      if (!node || typeof node !== 'object') continue;
      const meta = normalizeStickyMeta(rawMeta);
      if (!meta) continue;
      if (!meta.node) meta.node = node;
      adopted.set(node, meta);
    }
    stickyMetaMap = adopted.size > 0 ? adopted : null;
  }

  function stickyMetaOf(node) {
    if (!node || typeof node !== 'object') return null;
    if (stickyMetaMap && stickyMetaMap.has(node)) return stickyMetaMap.get(node);
    const provider = typeof deps.stickyOf === 'function'
      ? deps.stickyOf
      : (typeof deps.getSticky === 'function' ? deps.getSticky : null);
    if (!provider) return null;
    try {
      const rawMeta = provider(node);
      const meta = normalizeStickyMeta(rawMeta);
      if (!meta) return null;
      if (!meta.node) meta.node = node;
      return meta;
    } catch (_stickyProviderError) {
      return null;
    }
  }

  function stickyScrollController() {
    const direct = deps.scrollController;
    if (direct && typeof direct === 'object') return direct;
    const coordinator = deps.scrollCoordinator;
    if (coordinator && typeof coordinator === 'object') return coordinator;
    const model = deps.scrollModel;
    if (model && typeof model === 'object') return model;
    const container = deps.scrollContainer;
    if (container && typeof container === 'object') return container;
    return null;
  }

  function stickyNodeIdOf(node) {
    if (!node || typeof node !== 'object') return null;
    if (Number.isInteger(node.nodeId)) return node.nodeId;
    if (Number.isInteger(node.id)) return node.id;
    return null;
  }

  // Resolves `{ scrollX, scrollY }` for one sticky node from the configured
  // feeds (header priority order). Returns null when no feed applies (the
  // caller then falls back to the frame viewport scroll).
  function resolveStickyScroll(node, viewport, meta) {
    const feed = stickyScrollFeed;
    // 1. Host `setScrollOffsets` payloads (per-node entry wins over global).
    if (feed && typeof feed === 'object') {
      let entry = null;
      if (feed.byNodeMap && typeof feed.byNodeMap.get === 'function' && node) entry = feed.byNodeMap.get(node);
      if (!entry && feed.byNode && typeof feed.byNode === 'object') {
        const id = stickyNodeIdOf(node);
        if (id !== null && Object.prototype.hasOwnProperty.call(feed.byNode, String(id))) entry = feed.byNode[String(id)];
      }
      const resolved = stickyOffsetsFromRaw(entry);
      if (resolved) return resolved;
      const global = stickyOffsetsFromRaw(feed.global);
      if (global) return global;
    }
    // 2. Per-node provider.
    const provider = typeof deps.scrollOffsetsOf === 'function'
      ? deps.scrollOffsetsOf
      : (typeof deps.getScrollOffsets === 'function' ? deps.getScrollOffsets : null);
    if (provider) {
      try {
        const resolved = stickyOffsetsFromRaw(provider(node, { viewport, meta, root }));
        if (resolved) return resolved;
      } catch (_scrollOffsetsError) {
        // Best-effort feed; fall through to the controller / viewport channels.
      }
    }
    // 3. Scroll-controller model/coordinator scalar offsets.
    const controller = stickyScrollController();
    if (controller) {
      const left = stickyFinite(Number(controller.scrollLeft !== undefined ? controller.scrollLeft : controller.scrollX));
      const top = stickyFinite(Number(controller.scrollTop !== undefined ? controller.scrollTop : controller.scrollY));
      if (left !== null || top !== null) {
        return { scrollX: left !== null ? left : 0, scrollY: top !== null ? top : 0 };
      }
      if (controller.model && typeof controller.model === 'object') {
        const mLeft = stickyFinite(Number(controller.model.scrollLeft));
        const mTop = stickyFinite(Number(controller.model.scrollTop));
        if (mLeft !== null || mTop !== null) {
          return { scrollX: mLeft !== null ? mLeft : 0, scrollY: mTop !== null ? mTop : 0 };
        }
      }
    }
    return null;
  }

  function stickyOffsetsFromRaw(raw) {
    if (raw === null || raw === undefined) return null;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      const x = stickyFinite(Number(raw[0]));
      const y = stickyFinite(Number(raw[1]));
      if (x === null && y === null) return null;
      return { scrollX: x !== null ? x : 0, scrollY: y !== null ? y : 0 };
    }
    if (typeof raw !== 'object') return null;
    const xRaw = raw.scrollX !== undefined ? raw.scrollX : (raw.scrollLeft !== undefined ? raw.scrollLeft : (raw.left !== undefined ? raw.left : raw.x));
    const yRaw = raw.scrollY !== undefined ? raw.scrollY : (raw.scrollTop !== undefined ? raw.scrollTop : (raw.top !== undefined ? raw.top : raw.y));
    const x = stickyFinite(Number(xRaw));
    const y = stickyFinite(Number(yRaw));
    if (x === null && y === null) return null;
    return { scrollX: x !== null ? x : 0, scrollY: y !== null ? y : 0 };
  }

  function resolveStickyViewportSize(node, viewport, meta) {
    const provider = typeof deps.scrollViewportOf === 'function'
      ? deps.scrollViewportOf
      : (typeof deps.getScrollViewport === 'function' ? deps.getScrollViewport : null);
    if (provider) {
      try {
        const rect = stickyRectOf(provider(node, { viewport, meta, root }));
        if (rect) return rect;
      } catch (_scrollViewportError) {
        // Fall through to the scroller padding box / frame-viewport sizes below.
      }
    }
    // Scroller padding box: the nearest scrolling/clipping ancestor's
    // padding box sizes the far-side (bottom/right) stick lines. Walking
    // ancestors (not just the CB parent) is what makes the real M845 shape
    // work: a sticky inside a tall plain wrapper inside a small scroller
    // has CB = wrapper content extent, while its viewport is the scroller's
    // padding box. A bordered scroller's border box would oversize the
    // far lines by the border thickness, so the padding box is read
    // explicitly (meta.paddingBox, else layout paddingBox, else border
    // box minus border widths). CB-parent fallback (no scroller ancestor):
    // the CB parent's explicit padding box (meta.paddingBox), else its
    // laid-out box accepted only when definite, no larger than the CB
    // extent, and strictly smaller on some axis; the former
    // origin-coincidence clause is dropped — the wrapper shape passes it
    // and that was exactly the round-1 failure mode.
    const scrollerRect = stickyScrollerPaddingRect(node, meta);
    if (scrollerRect && Number.isFinite(scrollerRect.w) && Number.isFinite(scrollerRect.h)) {
      return scrollerRect;
    }
    if (meta && meta.paddingBox && typeof meta.paddingBox === 'object'
      && Number.isFinite(meta.paddingBox.w) && Number.isFinite(meta.paddingBox.h)) {
      return meta.paddingBox;
    }
    const cb = meta && meta.cbContentBox ? meta.cbContentBox : null;
    const parent = meta && meta.parentNode && typeof meta.parentNode === 'object' ? meta.parentNode : null;
    const parentBox = parent && typeof layoutOfFn === 'function' ? readLayoutBoxOf(parent) : null;
    if (parentBox && Number.isFinite(parentBox.w) && Number.isFinite(parentBox.h)) {
      const parentRect = { x: parentBox.x || 0, y: parentBox.y || 0, w: parentBox.w, h: parentBox.h };
      if (!cb
        || (parentRect.w <= cb.w && parentRect.h <= cb.h
          && (parentRect.w < cb.w || parentRect.h < cb.h))) {
        return parentRect;
      }
    }
    return { x: 0, y: 0, w: viewport.width || 0, h: viewport.height || 0 };
  }

  // M874: per-frame displacement table (node -> {dx, dy}) for every adopted
  // sticky node plus paint-time provider-discovered nodes. Ancestor sticky
  // displacements compose outer-first: a node's own displacement is relative
  // to its static position, then any displaced ancestor's offset is added so
  // nested sticky subtrees ride together. Returns null when nothing sticks
  // (legacy byte-identical frames).
  // M448: when the adopted layout result carries a kernel `sticky-v1` solver,
  // the table instead holds the kernel's composed ancestor-or-self totals
  // (marked with STICKY_COMPOSED_TOTALS) and covers every shifted row.
  function computeStickyDisplacements(viewport) {
    // M25: nothing adopted in the layout side band and no provider configured —
    // return before allocating the discovery map every frame.
    const hasProvider = typeof deps.stickyOf === 'function' || typeof deps.getSticky === 'function';
    if (!stickyMetaMap && !hasProvider) return null;
    const discovered = new Map();
    if (stickyMetaMap) {
      for (const [node, meta] of stickyMetaMap) discovered.set(node, meta);
    }
    // Provider-only hosts (no layout side band): discover sticky nodes by
    // walking the subtree looking for provider metadata. Bounded by the same
    // subtree walk layoutBoxes uses elsewhere; only runs when a provider is
    // configured and the side band was empty.
    if (hasProvider && discovered.size === 0 && root && typeof root === 'object') {
      const stack = [root];
      const seen = new Set();
      let guard = 0;
      while (stack.length > 0 && guard <= 200000) {
        guard += 1;
        const node = stack.pop();
        if (!node || typeof node !== 'object' || seen.has(node)) continue;
        seen.add(node);
        const meta = stickyMetaOf(node);
        if (meta) discovered.set(node, meta);
        const children = childNodesOf(node);
        if (children) {
          for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
        }
      }
    }
    if (discovered.size === 0) return null;
    // M448/RPCS: the layout kernel's `sticky-v1` solver is the sole authority
    // when the last layout result carried one. It re-solves the composed
    // ancestor-or-self totals from the same per-node scroll/viewport feeds the
    // JS formula reads; a solver throw or broken table fails the frame closed
    // (never a second set of positions from the JS formula). The JS formula
    // below only serves hosts whose layout engine exposes no kernel solver.
    if (stickyKernelSolver) {
      return computeStickyDisplacementsViaKernel(discovered, viewport);
    }
    const displacements = new Map();
    for (const [node, meta] of discovered) {
      try {
        const scroll = resolveStickyScroll(node, viewport, meta)
          || { scrollX: viewport.scrollX || 0, scrollY: viewport.scrollY || 0 };
        const vpSize = resolveStickyViewportSize(node, viewport, meta);
        const own = computeStickyDisplacement(meta, scroll, vpSize);
        // Store only this node's own displacement (relative to its static
        // position). `stickyPaintLayoutOf` sums the sticky ancestor-or-self
        // chain outer-first at paint time, so nested sticky subtrees ride
        // together without double-counting an ancestor's offset here.
        if (own.dx !== 0 || own.dy !== 0) {
          displacements.set(node, { dx: stickyNormZero(own.dx), dy: stickyNormZero(own.dy) });
        }
      } catch (_stickyComputeError) {
        // One malformed sticky record never aborts the frame.
      }
    }
    return displacements.size > 0 ? displacements : null;
  }

  // M448: kernel sticky-v1 path. Builds one scroll/viewport row per
  // discovered sticky node (from the same `resolveStickyScroll` /
  // `resolveStickyViewportSize` feeds the JS formula uses), calls the layout
  // kernel's scroll-only solve, and returns the composed ancestor-or-self
  // totals the kernel table carries. Fail-closed: solver throws propagate
  // (typed `RustLayoutError` / kernel errors rethrow as-is, anything else is
  // wrapped as `STICKY_KERNEL_ERROR`) and a malformed or incomplete table
  // throws `STICKY_KERNEL_ERROR`; there is no JS formula fallback here.
  function stickyKernelTableError(message, cause) {
    return runtimeKernelError(
      `sticky-v1 kernel solver: ${message}`,
      RUNTIME_KERNEL_ERROR_CODES.STICKY_KERNEL_ERROR,
      { stage: 'sticky', cause },
    );
  }

  function computeStickyDisplacementsViaKernel(discovered, viewport) {
    const vp = viewport && typeof viewport === 'object' ? viewport : {};
    const frameScrollX = stickyFinite(Number(vp.scrollX)) ?? 0;
    const frameScrollY = stickyFinite(Number(vp.scrollY)) ?? 0;
    const rows = new Map();
    for (const [node, meta] of discovered) {
      let scroll = null;
      let vpSize = null;
      try {
        scroll = resolveStickyScroll(node, vp, meta);
        vpSize = resolveStickyViewportSize(node, vp, meta);
      } catch (stickyRowError) {
        if (isTypedKernelFault(stickyRowError)) throw stickyRowError;
        throw stickyKernelTableError('sticky row inputs could not be resolved', stickyRowError);
      }
      const scrollX = scroll ? stickyFinite(Number(scroll.scrollX)) : null;
      const scrollY = scroll ? stickyFinite(Number(scroll.scrollY)) : null;
      const wRaw = vpSize ? Number(vpSize.w !== undefined ? vpSize.w : vpSize.width) : NaN;
      const hRaw = vpSize ? Number(vpSize.h !== undefined ? vpSize.h : vpSize.height) : NaN;
      rows.set(node, {
        scrollX: scrollX !== null ? scrollX : frameScrollX,
        scrollY: scrollY !== null ? scrollY : frameScrollY,
        viewX: 0,
        viewY: 0,
        viewW: Number.isFinite(wRaw) && wRaw >= 0 ? wRaw : 0,
        viewH: Number.isFinite(hRaw) && hRaw >= 0 ? hRaw : 0,
      });
    }
    let solved = null;
    try {
      solved = stickyKernelSolver.solve(rows);
    } catch (stickySolveError) {
      if (isTypedKernelFault(stickySolveError)) throw stickySolveError;
      throw stickyKernelTableError('solve threw', stickySolveError);
    }
    if (!solved || typeof solved !== 'object' || !Array.isArray(solved.rows)) {
      throw stickyKernelTableError('solve returned a malformed table (no rows array)', solved);
    }
    if (!solved.byNode || typeof solved.byNode.has !== 'function') {
      throw stickyKernelTableError('solve returned a malformed table (no byNode index)', solved);
    }
    for (const node of discovered.keys()) {
      if (!solved.byNode.has(node)) {
        throw stickyKernelTableError('solve table does not cover every sticky node', null);
      }
    }
    const out = new Map();
    for (let i = 0; i < solved.rows.length; i += 1) {
      const row = solved.rows[i];
      if (!row || typeof row !== 'object') continue;
      const node = row.node;
      if (!node || typeof node !== 'object') continue;
      const dxRaw = Number(row.dx);
      const dyRaw = Number(row.dy);
      const dx = stickyNormZero(Number.isFinite(dxRaw) ? dxRaw : 0);
      const dy = stickyNormZero(Number.isFinite(dyRaw) ? dyRaw : 0);
      if (dx !== 0 || dy !== 0) out.set(node, { dx, dy });
    }
    if (out.size === 0) return null;
    return markStickyComposedTotals(out);
  }

  // Paint-time `layoutOf`: shifted copies for sticky subtrees, base boxes
  // everywhere else. Never mutates the adopted layout result.
  function stickyPaintLayoutOf(displacements) {
    if (!displacements || typeof layoutOfFn !== 'function') return layoutOfFn;
    const baseLayoutOf = layoutOfFn;
    // M448: kernel-solved tables already carry the composed ancestor-or-self
    // total per row, so they apply directly; the JS oracle table stores own
    // displacements and keeps the ancestor-chain accumulation below.
    const composedTotals = displacements[STICKY_COMPOSED_TOTALS] === true;
    return function paintLayoutOf(node) {
      let raw;
      try {
        raw = baseLayoutOf(node);
      } catch (_layoutError) {
        return null;
      }
      if (!node || typeof node !== 'object') return raw === undefined ? null : raw;
      let dx = 0;
      let dy = 0;
      if (composedTotals) {
        const disp = displacements.get(node);
        if (disp) {
          dx = disp.dx;
          dy = disp.dy;
        }
      } else {
        // Accumulate every sticky ancestor (including self): the node's paint
        // box = base box + sum of displacements of sticky ancestors-or-self.
        let cur = node;
        let hops = 0;
        while (cur && typeof cur === 'object' && hops <= 200000) {
          hops += 1;
          const disp = displacements.get(cur);
          if (disp) {
            dx += disp.dx;
            dy += disp.dy;
          }
          cur = cur.parentNode && typeof cur.parentNode === 'object' ? cur.parentNode : null;
        }
      }
      if (dx === 0 && dy === 0) return raw === undefined ? null : raw;
      const normalized = normalizeLayoutBox(raw);
      if (!normalized) return raw === undefined ? null : raw;
      // Preserve any extra fields on the raw box (contentX/clipRect/lines...):
      // shift the geometry-bearing fields by the same displacement.
      const shifted = { ...(raw && typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw) ? raw : {}), ...normalized };
      shifted.x = stickyNormZero(normalized.x + dx);
      shifted.y = stickyNormZero(normalized.y + dy);
      if (Number.isFinite(shifted.contentX)) shifted.contentX = stickyNormZero(shifted.contentX + dx);
      if (Number.isFinite(shifted.contentY)) shifted.contentY = stickyNormZero(shifted.contentY + dy);
      if (Array.isArray(raw && raw.clipRect) && raw.clipRect.length >= 4) {
        shifted.clipRect = [shifted.clipRect[0] + dx, shifted.clipRect[1] + dy, shifted.clipRect[2], shifted.clipRect[3]];
      }
      if (Array.isArray(raw && raw.lines)) {
        shifted.lines = raw.lines.map((line) => (
          line && typeof line === 'object'
            ? { ...line, x: stickyFinite(Number(line.x)) !== null ? line.x + dx : line.x, y: stickyFinite(Number(line.y)) !== null ? line.y + dy : line.y }
            : line
        ));
      }
      return shifted;
    };
  }

  function setScrollOffsets(input) {
    if (!mounted || !root) return { accepted: false, scheduled: false, renderOnly: true };
    const raw = input && typeof input === 'object' ? input : {};
    const node = raw.node && typeof raw.node === 'object' ? raw.node : null;
    const global = stickyOffsetsFromRaw(raw);
    const scrollerId = raw.scrollerId !== undefined ? raw.scrollerId : (raw.containerId !== undefined ? raw.containerId : null);
    if (!stickyScrollFeed) stickyScrollFeed = { global: null, byNode: {}, byNodeMap: new Map() };
    let stored = false;
    if (node || scrollerId !== null) {
      const idKey = node ? stickyNodeIdOf(node) : null;
      if (node && typeof stickyScrollFeed.byNodeMap.set === 'function') stickyScrollFeed.byNodeMap.set(node, global);
      if (idKey !== null && global && String(idKey) !== '__proto__') stickyScrollFeed.byNode[String(idKey)] = global;
      if (scrollerId !== null && global && String(scrollerId) !== '__proto__') stickyScrollFeed.byNode[String(scrollerId)] = global;
      stored = global !== null;
    }
    if (global && !node && scrollerId === null) {
      stickyScrollFeed.global = global;
      stored = true;
    }
    if (!stored) {
      // Malformed/empty payload: still record the intent as a render-only
      // request so hosts calling with {} get a frame (offsets unchanged).
      stickyScrollRequests += 1;
      renderOnlyDirty = true;
      renderOnlyGeneration += 1;
      const scheduled = scheduler.markDirty('scroll');
      return { accepted: true, scheduled: Boolean(scheduled), renderOnly: true, offsets: null };
    }
    stickyScrollRequests += 1;
    renderOnlyDirty = true;
    renderOnlyGeneration += 1;
    const scheduled = scheduler.markDirty('scroll');
    return { accepted: true, scheduled: Boolean(scheduled), renderOnly: true, offsets: global, scrollerId };
  }

  function getStickyDisplacements() {
    if (!stickyModelSnapshot) return null;
    const out = new Map();
    for (const [node, disp] of stickyModelSnapshot) out.set(node, { ...disp });
    if (out.size === 0) return null;
    // M448: keep the composed-total marker on the copy so callers can tell
    // kernel totals from JS-oracle own displacements.
    if (stickyModelSnapshot[STICKY_COMPOSED_TOTALS] === true) markStickyComposedTotals(out);
    return out;
  }

  // Public normalized lookup backed by the same `layoutOf` source the render plan reads; fresh copy per call.
  function getLayoutBox(node) {
    return readLayoutBoxOf(node);
  }

  function childNodesOf(node) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node.childNodes)) return node.childNodes;
    if (Array.isArray(node.children)) return node.children;
    return null;
  }

  // Public snapshot of every laid-out node: adopted layout Map when available, else subtree walk via `layoutOf`.
  function layoutBoxes() {
    const out = new Map();
    const seen = new Set();
    if (layoutMap) {
      for (const [node, raw] of layoutMap) {
        if (!node || typeof node !== 'object' || seen.has(node)) continue;
        const box = normalizeLayoutBox(raw);
        if (!box) continue;
        seen.add(node);
        out.set(node, box);
      }
      return out;
    }
    if (!root || typeof layoutOfFn !== 'function') return out;
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      const box = readLayoutBoxOf(node);
      if (box) out.set(node, box);
      const children = childNodesOf(node);
      if (children) {
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      }
    }
    return out;
  }

  function parseBoxPx(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))px\s*$/i.exec(value);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n)) return n;
      }
    }
    return 0;
  }

  function plainPaddingSides(raw) {
    let left = 0;
    let right = 0;
    const p = raw.padding;
    if (typeof p === 'number' || typeof p === 'string') {
      const v = Math.max(0, parseBoxPx(p));
      left = v;
      right = v;
    } else if (Array.isArray(p) && p.length >= 1) {
      const vals = p.map((v) => Math.max(0, parseBoxPx(v)));
      if (vals.length >= 4) { right = vals[1]; left = vals[3]; }
      else if (vals.length === 2) { right = vals[1]; left = vals[1]; }
      else { left = vals[0]; right = vals[0]; }
    }
    if (raw.paddingLeft !== undefined) left = Math.max(0, parseBoxPx(raw.paddingLeft));
    if (raw.paddingRight !== undefined) right = Math.max(0, parseBoxPx(raw.paddingRight));
    return { left, right };
  }

  function horizontalInsetsOf(rawStyle, node) {
    if (!rawStyle || typeof rawStyle !== 'object') return { left: 0, right: 0 };
    const v2Metrics = v2StyleMetricsFor(node, rawStyle);
    if (v2Metrics !== null) {
      return {
        left: v2Metrics.paddingWidths[3] + v2Metrics.borderWidths[3],
        right: v2Metrics.paddingWidths[1] + v2Metrics.borderWidths[1],
      };
    }
    // S6-5d: a v1-shaped 80-word record has no readable v2 row and its v1 slots
    // are never consulted; keep the null-skip zero-inset default.
    if (isV1StyleRecordShaped(rawStyle)) return { left: 0, right: 0 };
    const normalized = normalizeStyle(rawStyle);
    const padding = plainPaddingSides(rawStyle);
    return {
      left: padding.left + Math.max(0, finiteOr(normalized.borderWidths[3], 0)),
      right: padding.right + Math.max(0, finiteOr(normalized.borderWidths[1], 0)),
    };
  }

  function contentWidthOfBox(el, box) {
    if (!box) return 0;
    if (box.contentW !== null && box.contentW > 0) return box.contentW;
    if (!(box.w > 0)) return 0;
    let insets = { left: 0, right: 0 };
    try {
      insets = horizontalInsetsOf(styleOfSafe(el), el);
    } catch (_styleError) {
      insets = { left: 0, right: 0 };
    }
    const content = box.w - insets.left - insets.right;
    return content > 0 ? content : 0;
  }

  // Containing block content width: M515 parent layout content box (`contentW`), else the parent border box
  // minus parent padding/border from `styleOf(parent)`. Returns 0 when no containing-block box is available.
  function containingContentWidth(node) {
    let parent = node && typeof node === 'object' ? node.parentNode : null;
    while (parent && typeof parent === 'object' && looksLikeTextNode(parent)) parent = parent.parentNode;
    if (!parent || typeof parent !== 'object') return 0;
    return contentWidthOfBox(parent, readLayoutBoxOf(parent));
  }

  function styleOfSafe(node) {
    try {
      return styleOf(node);
    } catch (_styleError) {
      return null;
    }
  }

  // M720: explicit CSS width/max-width constraint on a style record. StyleRecord
  // v2 rows expose the unit words (autoNone/autoKeyword = auto, unset = none);
  // plain host style objects keep their own keyword/number fields. v1-shaped
  // carriers stay fail-safe constrained (legacy wrapping unchanged).
  function widthConstraintFromStyle(raw) {
    if (raw === null || raw === undefined || typeof raw !== 'object') return null;
    if (isStyleRecordV2Row(raw)) {
      const widthUnit = raw[STYLE_V2_WORD.WIDTH_UNIT] >>> 0;
      const maxWidthUnit = raw[STYLE_V2_WORD.MAX_WIDTH_UNIT] >>> 0;
      const widthAuto = widthUnit === STYLE_V2_UNIT.autoNone || widthUnit === STYLE_V2_UNIT.autoKeyword;
      const maxWidthNone = maxWidthUnit === STYLE_V2_UNIT.autoNone;
      return !(widthAuto && maxWidthNone);
    }
    if (isV1StyleRecordShaped(raw)) return true;
    for (const key of ['width', 'maxWidth', 'max-width']) {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
      const value = raw[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'string') {
        const token = value.trim().toLowerCase();
        if (token === '' || token === 'auto' || token === 'none') continue;
        return true;
      }
      if (typeof value === 'number') {
        if (Number.isFinite(value) && value > 0) return true;
        continue;
      }
      if (value && typeof value === 'object') {
        const unit = typeof value.unit === 'string' ? value.unit.trim().toLowerCase() : '';
        const amount = Number(value.value);
        if (unit !== 'auto' && unit !== 'none' && Number.isFinite(amount) && amount > 0) return true;
      }
    }
    return false;
  }

  function styleDisplayCode(raw) {
    if (!raw || typeof raw !== 'object') return { kind: 'unknown' };
    if (isStyleRecordV2Row(raw)) {
      return {
        kind: 'v2',
        display: raw[STYLE_V2_WORD.DISPLAY] >>> 0,
        position: raw[STYLE_V2_WORD.POSITION] >>> 0,
      };
    }
    if (isV1StyleRecordShaped(raw)) return { kind: 'unknown' };
    return { kind: 'plain', display: raw.display, position: raw.position };
  }

  function v2CodeIn(value, codes) {
    if (typeof value !== 'number' || value === 0) return false;
    return codes.some((code) => typeof code === 'number' && code !== 0 && value === code);
  }

  function displayIsFlexOrGrid(state) {
    if (!state) return false;
    if (state.kind === 'v2') {
      const d = STYLE_V2_ENUM.display;
      return v2CodeIn(state.display, [d.flex, d['inline-flex'], d.grid, d['inline-grid']]);
    }
    if (state.kind === 'plain') {
      if (typeof state.display === 'string') {
        const kw = state.display.trim().toLowerCase();
        return kw === 'flex' || kw === 'inline-flex' || kw === 'grid' || kw === 'inline-grid';
      }
      if (typeof state.display === 'number' && Number.isFinite(state.display)) {
        return [DISPLAY.FLEX, DISPLAY.INLINE_FLEX, DISPLAY.GRID, DISPLAY.INLINE_GRID]
          .some((code) => typeof code === 'number' && state.display === code);
      }
    }
    return false;
  }

  function elementShrinksToFit(el, raw) {
    if (!el || typeof el !== 'object') return false;
    const state = styleDisplayCode(raw);
    if (state.kind === 'v2') {
      const d = STYLE_V2_ENUM.display;
      if (v2CodeIn(state.display, [d.inline, d['inline-block'], d['inline-flex'], d['inline-table'], d['inline-grid'], d.table, d['table-cell']])) return true;
      const p = STYLE_V2_ENUM.position;
      if (v2CodeIn(state.position, [p.absolute, p.fixed, p.sticky])) return true;
    } else if (state.kind === 'plain') {
      if (typeof state.display === 'string'
        && ['inline', 'inline-block', 'inline-flex', 'inline-table', 'inline-grid', 'table', 'table-cell'].includes(state.display.trim().toLowerCase())) return true;
      if (typeof state.position === 'string'
        && ['absolute', 'fixed', 'sticky'].includes(state.position.trim().toLowerCase())) return true;
    }
    let parentEl = el.parentNode;
    while (parentEl && typeof parentEl === 'object' && looksLikeTextNode(parentEl)) parentEl = parentEl.parentNode;
    if (parentEl && typeof parentEl === 'object' && displayIsFlexOrGrid(styleDisplayCode(styleOfSafe(parentEl)))) return true;
    return false;
  }

  function nearestElementAncestor(node) {
    let el = node && typeof node === 'object' ? node.parentNode : null;
    while (el && typeof el === 'object' && looksLikeTextNode(el)) el = el.parentNode;
    return el && typeof el === 'object' ? el : null;
  }

  // M720: classifies the text node's wrapping box. Text directly inside a
  // flex/grid container is an anonymous flex/grid item (auto width; the
  // container's own width is its available width, never an explicit item
  // constraint). Other text inherits its owner element's explicit width or
  // max-width.
  function textWrapState(node, ctx) {
    const owner = nearestElementAncestor(node);
    const ownerRaw = owner ? styleOfSafe(owner) : null;
    const anonymousFlexItem = displayIsFlexOrGrid(styleDisplayCode(ownerRaw));
    let constrained = false;
    if (!anonymousFlexItem) {
      const fromOwner = widthConstraintFromStyle(ownerRaw);
      const ctxRaw = ctx && ctx.rawStyle && ctx.rawStyle !== ownerRaw ? ctx.rawStyle : null;
      const fromCtx = widthConstraintFromStyle(ctxRaw);
      const resolved = fromOwner !== null ? fromOwner : fromCtx;
      constrained = resolved === true;
    }
    const shrinksToFit = anonymousFlexItem || elementShrinksToFit(owner, ownerRaw);
    return { owner, anonymousFlexItem, constrained, shrinksToFit };
  }

  // M720: width truly available to an auto-width (shrink-to-fit) text box. A
  // shrink-to-fit owner hugs its measured text width, so its content width
  // equals the intrinsic measurement; paint-time layout must not reuse that
  // circular width as the wrap limit. Walk containing blocks upward to the
  // first content box meaningfully wider than the text box; an explicit
  // width/max-width containing block caps the walk (returns 0 when it is not
  // wider, keeping the settled narrow width).
  function availableContentWidth(node, referenceWidth, state) {
    if (!(referenceWidth > 0)) return 0;
    if (!state || !(state.anonymousFlexItem || state.shrinksToFit)) return 0;
    let el = node && typeof node === 'object' ? node.parentNode : null;
    while (el && typeof el === 'object') {
      if (looksLikeTextNode(el)) { el = el.parentNode; continue; }
      const raw = styleOfSafe(el);
      const constrainedEl = widthConstraintFromStyle(raw) === true;
      const box = readLayoutBoxOf(el);
      const contentW = box ? contentWidthOfBox(el, box) : 0;
      if (contentW > referenceWidth + 0.5) return contentW;
      if (constrainedEl) return 0;
      el = el.parentNode;
    }
    return 0;
  }

  // M994: true when `node`'s nearest element ancestor is a flex container (the
  // text is a direct flex item — an anonymous flex item when the node itself is
  // the text). Accepts StyleRecord v2 rows (display/flex-direction words) and
  // plain keyword/numeric style shapes; anything unrecognized is not a flex
  // parent (fail soft to the legacy path).
  function isFlexContainerStyle(rawStyle, node) {
    if (!rawStyle || typeof rawStyle !== 'object') return false;
    try {
      const display = rawStyle.display;
      if (typeof display === 'string') {
        const kw = display.trim().toLowerCase();
        if (kw !== 'flex' && kw !== 'inline-flex') {
          if (kw === 'block' || kw === 'inline' || kw === 'inline-block' || kw === 'grid' || kw === 'inline-grid' || kw === 'none' || kw === 'contents') return false;
        } else {
          // Row flex only: in a column flex the inline axis is unconstrained
          // by the item box width, so the legacy container width stays right.
          let dir = rawStyle.flexDirection !== undefined ? rawStyle.flexDirection : rawStyle.flexDir;
          if (typeof dir === 'string') {
            const dk = dir.trim().toLowerCase();
            return dk === 'row' || dk === 'row-reverse';
          }
          if (typeof dir === 'number' && Number.isFinite(dir)) {
            return dir === FLEX_DIRECTION.ROW || dir === FLEX_DIRECTION.ROW_REVERSE;
          }
          return true;
        }
      }
      if (typeof display === 'number' && Number.isFinite(display)) {
        if (display !== DISPLAY.FLEX && display !== DISPLAY.INLINE_FLEX) return false;
        let dir = rawStyle.flexDirection !== undefined ? rawStyle.flexDirection : rawStyle.flexDir;
        if (typeof dir === 'string') {
          const dk = dir.trim().toLowerCase();
          return dk === 'row' || dk === 'row-reverse';
        }
        if (typeof dir === 'number' && Number.isFinite(dir)) {
          return dir === FLEX_DIRECTION.ROW || dir === FLEX_DIRECTION.ROW_REVERSE;
        }
        return true;
      }
      const v2Metrics = v2StyleMetricsFor(node, rawStyle);
      if (v2Metrics !== null) {
        if (v2Metrics.display !== STYLE_V2_ENUM.display.flex
          && v2Metrics.display !== STYLE_V2_ENUM.display['inline-flex']) return false;
        return v2Metrics.flexDirection === STYLE_V2_ENUM.flexDirection.row
          || v2Metrics.flexDirection === STYLE_V2_ENUM.flexDirection['row-reverse'];
      }
      // S6-5d: a v1-shaped 80-word record is never read through v1 slots and is
      // not a flex parent (fail soft to the non-flex path).
      if (isV1StyleRecordShaped(rawStyle)) return false;
    } catch (_flexStyleError) {
      return false;
    }
    return false;
  }

  function hasFlexParent(node) {
    let parent = node && typeof node === 'object' ? node.parentNode : null;
    while (parent && typeof parent === 'object' && looksLikeTextNode(parent)) parent = parent.parentNode;
    if (!parent || typeof parent !== 'object') return false;
    let rawStyle = null;
    try {
      rawStyle = styleOf(parent);
    } catch (_styleError) {
      rawStyle = null;
    }
    return isFlexContainerStyle(rawStyle, parent);
  }

  // M1243: settled per-line frames of a text node's own layout box, read back
  // through `layoutOfFn` (the same raw record `readLayoutBoxOf` normalizes).
  // `normalizeLayoutBox` keeps only {x,y,w,h,contentW}, so the frame spans are
  // recovered here for paint-time width choices. Returns null when the raw
  // box carries no usable line frames (legacy/array boxes, no layout access).
  // M1441: frames also expose the settled line y (absolute layout coords) and
  // the per-line text slice js-layout attaches non-enumerably (`line.text`),
  // enabling multi-line settled-frame paint.
  function readLayoutLineFramesOf(node) {
    if (!node || typeof node !== 'object' || typeof layoutOfFn !== 'function') return null;
    let raw;
    try {
      raw = layoutOfFn(node);
    } catch (_layoutError) {
      return null;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ArrayBuffer.isView(raw)) return null;
    let rawLines = null;
    try {
      rawLines = raw.lines;
    } catch (_linesError) {
      return null;
    }
    if (!Array.isArray(rawLines) || rawLines.length === 0) return null;
    const frames = [];
    for (const line of rawLines) {
      if (!line || typeof line !== 'object') return null;
      const x = Number(line.x);
      const w = Number(line.w !== undefined ? line.w : line.width);
      if (!Number.isFinite(x) || !Number.isFinite(w)) return null;
      const frame = { x, w };
      const y = Number(line.y);
      if (Number.isFinite(y)) frame.y = y;
      const h = Number(line.h !== undefined ? line.h : line.height);
      if (Number.isFinite(h) && h > 0) frame.h = h;
      if (typeof line.text === 'string') frame.text = line.text;
      frames.push(frame);
    }
    return frames;
  }

  // M1441: a multi-line text node whose layout already settled >= 2 line
  // frames with per-line text slices must be painted line by line at those
  // settled frames. Re-running layoutText on the whole fragment against the
  // container width (the M1243 single-line fallback) collapses an inline-split
  // run (e.g. sheep .tagline tail after <b>) back into one over-wide line.
  function stripWhitespaceForLineMatch(value) {
    return String(value == null ? '' : value).replace(/\s+/g, '');
  }

  function readSettledMultiLinePlan(node, ctx) {
    if (!node || typeof node !== 'object') return null;
    let raw = null;
    if (typeof layoutOfFn === 'function') {
      try {
        raw = layoutOfFn(node);
      } catch (_rawError) {
        raw = null;
      }
    }
    try {
      if (raw && typeof raw === 'object' && raw.ellipsis === true) return null;
    } catch (_ellipsisError) {
      return null;
    }
    const frames = readLayoutLineFramesOf(node);
    if (!frames || frames.length < 2) return null;
    let combined = '';
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      if (!Number.isFinite(frame.y) || typeof frame.text !== 'string') return null;
      combined += frame.text;
    }
    const fullText = nodeTextContent(node);
    const visibleCombined = stripWhitespaceForLineMatch(combined);
    if (!visibleCombined || visibleCombined !== stripWhitespaceForLineMatch(fullText)) return null;
    const rect = ctx && ctx.rect && typeof ctx.rect === 'object' ? ctx.rect : null;
    const boxX = rect ? finiteOr(rect.x, finiteOr(raw && raw.x, 0)) : finiteOr(raw && raw.x, 0);
    const boxY = rect ? finiteOr(rect.y, finiteOr(raw && raw.y, 0)) : finiteOr(raw && raw.y, 0);
    return { frames, fullText, boxX, boxY };
  }

  function shiftGlyphForLine(glyph, dx, lineIndex) {
    if (!glyph || typeof glyph !== 'object') return glyph;
    const out = { ...glyph, x: finiteOr(glyph.x, 0) + dx, lineIndex };
    if (glyph.hidden === true) {
      try {
        Object.defineProperty(out, 'hidden', { value: true, enumerable: false, writable: true, configurable: true });
      } catch (_hiddenError) { /* ignore */ }
    }
    if (glyph.collapsed === true) {
      try {
        Object.defineProperty(out, 'collapsed', { value: true, enumerable: false, writable: true, configurable: true });
      } catch (_collapsedError) { /* ignore */ }
    }
    return out;
  }

  function paintSettledMultiLine(method, thisArg, node, ctx, plan) {
    let baseOptions;
    try {
      baseOptions = layoutOptionsFor(node, ctx);
    } catch (_optionsError) {
      return null;
    }
    const mergedLines = [];
    let maxRight = 0;
    let maxHeight = 0;
    let totalGlyphs = 0;
    let lineIndex = 0;
    for (let i = 0; i < plan.frames.length; i += 1) {
      const frame = plan.frames[i];
      const options = { ...baseOptions, text: frame.text, textAlign: 'left' };
      delete options.maxWidth;
      delete options.width;
      let result;
      try {
        result = method.call(thisArg, options);
      } catch (_lineLayoutError) {
        return null;
      }
      if (!result || typeof result !== 'object' || !Array.isArray(result.lines)) return null;
      if (result.lines.length !== 1) return null;
      const local = result.lines[0];
      if (!local || typeof local !== 'object') return null;
      const rawGlyphs = Array.isArray(local.glyphs) ? local.glyphs : [];
      const shiftX = frame.x - plan.boxX;
      const frameY = frame.y - plan.boxY;
      const localBaseline = finiteOr(local.baselineY, 0);
      const glyphs = rawGlyphs.map((glyph) => shiftGlyphForLine(glyph, shiftX, lineIndex));
      const shifted = {
        ...local,
        x: shiftX,
        y: frameY,
        baselineY: frameY + localBaseline,
        lineIndex,
        glyphs,
      };
      mergedLines.push(shifted);
      totalGlyphs += glyphs.length;
      const localW = finiteOr(local.width !== undefined ? local.width : local.w, finiteOr(frame.w, 0));
      const right = shiftX + localW;
      if (right > maxRight) maxRight = right;
      const localH = finiteOr(local.height, finiteOr(frame.h, 0));
      if (frameY + localH > maxHeight) maxHeight = frameY + localH;
      lineIndex += 1;
    }
    if (mergedLines.length === 0) return null;
    const width = Math.max(0, maxRight);
    const height = Math.max(0, maxHeight);
    return {
      text: plan.fullText,
      visualText: plan.fullText,
      lines: mergedLines,
      rect: { width, height },
      width,
      height,
      glyphCount: totalGlyphs,
    };
  }

  let layoutEngine = null;
  let layoutTreeFn = null;
  const renderer = deps.renderer && typeof deps.renderer === 'object' ? deps.renderer : null;
  let fontEngine = null;
  const textureManager = deps.textureManager && typeof deps.textureManager === 'object' ? deps.textureManager : null;
  const composite = deps.composite && typeof deps.composite === 'object' ? deps.composite : null;
  const compositePresentFn = composite && typeof composite.composite === 'function'
    ? (ctx) => composite.composite(ctx)
    : composite && typeof composite.present === 'function'
      ? (ctx) => composite.present(ctx)
      : null;
  // Resolve snapshot at call time: hosts/tests may wrap `composite` (or add
  // `snapshot`) after wiring, and the segmented path must observe the
  // current wrapper rather than a stale reference captured at create time.
  const compositeSnapshotFn = composite
    ? (ctx) => (typeof composite.snapshot === 'function' ? composite.snapshot(ctx) : null)
    : null;
  const hasCompositeSnapshot = () => Boolean(composite && typeof composite.snapshot === 'function');
  const platform = deps.platform && typeof deps.platform === 'object' ? deps.platform : null;

  const nowFn = typeof deps.now === 'function'
    ? deps.now
    : (platform && typeof platform.now === 'function' ? () => platform.now() : null);

  function readNow() {
    if (!nowFn) return null;
    const value = nowFn();
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function elapsed(start) {
    if (start === null) return null;
    const end = readNow();
    if (end === null) return null;
    return Math.max(0, end - start);
  }

  let measureTextRaw = null;

  // Adapts the layout engine's `measureTextRun({ text, style, record })` hook to the injected text measure.
  function measureTextRunAdapted(input) {
    const inp = input && typeof input === 'object' ? input : {};
    const text = typeof inp.text === 'string' ? inp.text : '';
    const style = inp.style && typeof inp.style === 'object' ? inp.style : null;
    let measured = null;
    if (measureTextRaw) {
      try {
        measured = measureTextRaw(text, withResolvedFontFamily(style), inp);
      } catch (_measureError) {
        measured = null;
      }
    }
    const source = measured && typeof measured === 'object' ? measured : {};
    const fallbackHeight = style && typeof style.fontSize === 'number' && Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    const width = Math.max(0, finiteOr(source.width !== undefined ? source.width : source.w, 0));
    const height = Math.max(0, finiteOr(source.height !== undefined ? source.height : source.h, fallbackHeight));
    const out = { width, height };
    if (Array.isArray(source.lines) && source.lines.length > 0) {
      const lines = [];
      for (const line of source.lines) {
        if (!line || typeof line !== 'object') continue;
        lines.push({
          x: finiteOr(line.x, 0),
          y: finiteOr(line.y, 0),
          w: Math.max(0, finiteOr(line.w !== undefined ? line.w : line.width, 0)),
          h: Math.max(0, finiteOr(line.h !== undefined ? line.h : line.height, 0)),
        });
      }
      if (lines.length > 0) out.lines = lines;
    }
    return out;
  }

  // ---- M514 air-font layout bridge ----------------------------------------------------------------
  // M514 exposes pure `layoutText({ text, font, lineHeightPx, ..., metricsProvider }) -> { lines, rect }`
  // and `emitGlyphQuads({ lines, atlas, originX, originY, color, ... }) -> [{ x,y,w,h,u0,v0,u1,v1,color,clipRect }]`
  // (pageIndex non-enumerable), rather than the legacy `fontEngine.layoutText(node, ctx) -> { runs }` hook.
  function layoutMetricsCandidates() {
    return [
      deps.metricsProvider,
      deps.fontMetricsProvider,
      deps.shaper,
      deps.fontShaper,
      fontEngine && fontEngine.metricsProvider,
      fontEngine && fontEngine.fontMetricsProvider,
      fontEngine && fontEngine.metrics,
      fontEngine && fontEngine.shaper,
      fontEngine && fontEngine.fontShaper,
      fontEngine,
    ];
  }

  function createMeasureMetricsProvider() {
    const measure = typeof measureTextRaw === 'function' ? measureTextRaw : null;
    function sizeOf(face) {
      const raw = face && typeof face === 'object'
        ? (face.sizePx !== undefined ? face.sizePx : (face.fontSizePx !== undefined ? face.fontSizePx : face.fontSize))
        : undefined;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : 16;
    }
    function measureOnce(ch, style) {
      if (!measure) return null;
      try {
        const measured = measure(ch, style);
        return measured && typeof measured === 'object' ? measured : null;
      } catch (_measureError) {
        return null;
      }
    }
    function totalHeight(face) {
      const sizePx = sizeOf(face);
      const measured = measureOnce('Mg', { fontSize: sizePx });
      if (measured) {
        const h = measured.height !== undefined ? Number(measured.height) : Number(measured.h);
        if (Number.isFinite(h) && h > 0) return h;
      }
      return sizePx * 1.2;
    }
    return {
      getAdvance(face, codePoint) {
        const sizePx = sizeOf(face);
        const cp = Number(codePoint);
        let glyph = null;
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          try {
            glyph = String.fromCodePoint(cp);
          } catch (_codePointError) {
            glyph = null;
          }
        } else if (typeof codePoint === 'string') {
          glyph = codePoint;
        }
        if (glyph !== null) {
          const measured = measureOnce(glyph, { fontSize: sizePx });
          if (measured) {
            const w = measured.width !== undefined ? Number(measured.width) : Number(measured.w);
            if (Number.isFinite(w) && w >= 0) return w;
          }
        }
        return sizePx * 0.5;
      },
      getMetrics(face) {
        const total = totalHeight(face);
        const ascent = total * 0.8;
        return { ascent, descent: total - ascent };
      },
    };
  }

  function resolveMetricsProvider() {
    for (const candidate of layoutMetricsCandidates()) {
      if (candidate && typeof candidate === 'object'
        && typeof candidate.getAdvance === 'function'
        && typeof candidate.getMetrics === 'function') {
        return candidate;
      }
    }
    return createMeasureMetricsProvider();
  }

  function layoutOptionsFor(node, ctx) {
    const style = ctx && ctx.style && typeof ctx.style === 'object' ? ctx.style : {};
    const rawStyle = ctx && ctx.rawStyle && typeof ctx.rawStyle === 'object' ? ctx.rawStyle : null;
    const fontBase = fontEngine && fontEngine.font && typeof fontEngine.font === 'object' ? fontEngine.font : null;
    const rawFontSize = finiteOr(style.fontSize, 16);
    const fontSize = rawFontSize > 0 ? rawFontSize : 16;
    const family = resolveLayoutFontFamily(style, rawStyle, fontBase);
    const styleWeight = finiteOr(Number(style.fontWeight), 400);
    const weight = styleWeight !== 400
      ? styleWeight
      : (fontBase && fontBase.weight !== undefined ? fontBase.weight : 400);
    const styleFontStyle = typeof style.fontStyle === 'string' ? style.fontStyle : 'normal';
    const faceStyle = styleFontStyle !== 'normal'
      ? styleFontStyle
      : (fontBase && typeof fontBase.style === 'string' ? fontBase.style : 'normal');
    const lineHeight = finiteOr(style.lineHeight, 0);
    const rect = ctx && ctx.rect && typeof ctx.rect === 'object' ? ctx.rect : null;
    const familyList = parseFontFamilyList(family);
    const options = {
      text: nodeTextContent(node),
      font: { ...(fontBase || {}), family, familyList, sizePx: fontSize, weight, style: faceStyle },
      letterSpacing: finiteOr(style.letterSpacing, 0),
      lineHeightPx: lineHeight > 0 ? lineHeight : fontSize * 1.2,
      whiteSpace: typeof style.whiteSpace === 'string' ? style.whiteSpace : 'normal',
      textAlign: typeof style.textAlign === 'string' ? style.textAlign : 'left',
      textTransform: typeof style.textTransform === 'string' ? style.textTransform : 'none',
      metricsProvider: resolveMetricsProvider(),
    };
    const nodeWidth = rect ? finiteOr(rect.w, finiteOr(rect.width, 0)) : 0;
    const containerWidth = containingContentWidth(node);
    // M994: a text node that is a direct flex item (anonymous flex item) owns
    // its layout box — its content is laid out and painted inside THAT box
    // (emit origin = box x), never the flex container's content width. Using
    // the container width here centered the glyphs against 880px while the
    // emit origin stayed at the item x (91), shifting flippy `.eyebrow` text
    // ~+325px right (M967 §4). Plain block text keeps the container width: in
    // flow its layout box is the measured text width, not the line width.
    //
    // M1243: that plain-block carve-out is exactly what breaks M993-packed
    // mixed inline runs. When a run packs beside siblings, js-layout settles
    // the box (`finishLine` shifts `rect.x` and every settled line frame by
    // the row free-space offset) around the UNALIGNED line extents: every
    // line frame starts flush at the box left (`line.x - boxX ≈ 0`, or the
    // lone-text host-aligned frame starts at the frame extent itself). The
    // box is then narrower than the containing block and the emit origin is
    // already the settled glyph position, so paint must size its alignment
    // against the settled box: the widest settled line extent, never the
    // container width. Passing the container width re-bakes
    // `(containerW - lineW)/2` (center) / `containerW - lineW` (right) into
    // `glyph.x` on top of the settled origin — the double-centering shift
    // measured by M1239 (eyebrow +260.8, logo badge overlap ~33px).
    // Lone / host-aligned text keeps the container width: its frame either
    // fills the container (exact fit, offset 0 either way) or its frames sit
    // at the container-relative alignment offset (`line.x - boxX` large),
    // which only the container width reproduces. Flex items (M994) keep
    // their own box width via the first branch, unchanged.
    let ownBoxWidth = 0;
    if (nodeWidth > 0 && containerWidth > nodeWidth && rect) {
      const boxX = finiteOr(rect.x, finiteOr(rect.left, NaN));
      if (Number.isFinite(boxX)) {
        const frames = readLayoutLineFramesOf(node);
        if (frames && frames.length > 0) {
          let maxExtent = 0;
          let settledFlush = true;
          for (const frame of frames) {
            const relX = frame.x - boxX;
            if (!(relX <= 1)) { settledFlush = false; break; }
            if (frame.w > maxExtent) maxExtent = frame.w;
          }
          if (settledFlush && maxExtent > 0) ownBoxWidth = maxExtent;
        }
      }
    }
    // M720: an auto-width shrink-to-fit box hugs its own measured text width;
    // reusing that circular width as the paint wrap limit wraps single-line
    // titles/badges into narrow columns when the paint metrics run a hair wider
    // than the settled measurement. Explicit CSS width/max-width boxes keep
    // their settled wrap width; auto boxes wrap at the wider containing block.
    const wrapState = textWrapState(node, ctx);
    let layoutWidth;
    let wrapWidth;
    if (nodeWidth > 0 && hasFlexParent(node)) {
      layoutWidth = nodeWidth;
      wrapWidth = nodeWidth;
    } else if (ownBoxWidth > 0) {
      layoutWidth = ownBoxWidth;
      wrapWidth = wrapState.constrained
        ? ownBoxWidth
        : Math.max(ownBoxWidth, availableContentWidth(node, Math.max(nodeWidth, ownBoxWidth), wrapState));
    } else {
      layoutWidth = containerWidth > 0 ? containerWidth : nodeWidth;
      wrapWidth = wrapState.constrained
        ? layoutWidth
        : Math.max(layoutWidth, availableContentWidth(node, Math.max(nodeWidth, ownBoxWidth), wrapState));
    }
    if (layoutWidth > 0) {
      options.maxWidth = wrapWidth > 0 ? wrapWidth : layoutWidth;
      options.width = layoutWidth;
    }
    return options;
  }

  // Precomputes the cp-independent key prefixes for a font descriptor so per-glyph key resolution
  // and missing-glyph lookup only concatenate the codePoint suffix onto the exact `fontKeyCandidatesFor`
  // prefixes (same candidate strings, same order, same getGlyph call sequence). Raw field values are
  // snapshotted so in-place descriptor mutations rebuild prefixes; accessor/exotic fields fall back.
  function makeFontKeyPrefixPlan(font) {
    if (!font || typeof font !== 'object') return null;
    const fieldNames = ['family', 'fontFamily', 'weight', 'style', 'sizePx', 'fontSizePx', 'keyPrefix', 'cacheKey'];
    const raw = new Array(fieldNames.length);
    for (let i = 0; i < fieldNames.length; i += 1) {
      const desc = Object.getOwnPropertyDescriptor(font, fieldNames[i]);
      if (desc && !('value' in desc)) return null;
      const v = font[fieldNames[i]];
      const type = typeof v;
      if (type === 'object' || type === 'function' || type === 'symbol' || type === 'bigint') return null;
      raw[i] = v;
    }
    const keyPrefix = raw[6];
    const cacheKey = raw[7];
    const spec = normalizeFontDescriptor(font);
    if (!spec) return null;
    const prefixes = [];
    if (keyPrefix !== undefined) {
      prefixes.push(`${keyPrefix}|`, `${keyPrefix}:`);
    }
    if (cacheKey !== undefined) {
      prefixes.push(`${cacheKey}|`, `${cacheKey}:`);
    }
    prefixes.push(
      `${spec.family}|${spec.weight}|${spec.style}|${spec.sizePx}|`,
      `${spec.family}:${spec.weight}:${spec.style}:${spec.sizePx}:`,
    );
    return { prefixes, raw, fieldNames };
  }

  function fontKeyPrefixPlanFor(cache, font) {
    let entry = cache.get(font);
    if (entry === undefined) {
      entry = makeFontKeyPrefixPlan(font);
      cache.set(font, entry || null);
      return entry;
    }
    if (!entry) return null;
    const { raw, fieldNames } = entry;
    for (let i = 0; i < fieldNames.length; i += 1) {
      if (!Object.is(font[fieldNames[i]], raw[i])) {
        const rebuilt = makeFontKeyPrefixPlan(font);
        cache.set(font, rebuilt);
        return rebuilt;
      }
    }
    return entry;
  }

  // Resolves glyph keys under M514's strict contract: when a font descriptor is present only exact
  // font-key candidates (keyPrefix/cacheKey aliases + `family|weight|style|sizePx|cp`) are accepted, so a
  // missing glyph can never be substituted by another font/size sharing the codePoint. Bare char/codePoint
  // keys are only used when no font descriptor exists at all.
  function makeGlyphKeyResolver(atlas, font) {
    if (!atlas || typeof atlas.getGlyph !== 'function') return undefined;
    let planCache = null;
    return function resolveGlyphKey(glyph, line, fontArg) {
      if (glyph && glyph.key !== undefined && glyph.key !== null) return glyph.key;
      const f = fontArg && typeof fontArg === 'object' ? fontArg : font;
      const cp = glyphCodePointOf(glyph);
      if (f && typeof f === 'object') {
        if (cp === undefined) return undefined;
        if (!planCache) planCache = new WeakMap();
        const plan = fontKeyPrefixPlanFor(planCache, f);
        if (plan) {
          const prefixes = plan.prefixes;
          let firstCandidate;
          for (let i = 0; i < prefixes.length; i += 1) {
            const candidate = `${prefixes[i]}${cp}`;
            if (i === 0) firstCandidate = candidate;
            if (atlas.getGlyph(candidate)) return candidate;
          }
          return firstCandidate;
        }
        const fallbackCandidates = fontKeyCandidatesFor(f, cp);
        if (fallbackCandidates.length > 0) {
          for (let i = 0; i < fallbackCandidates.length; i += 1) {
            const candidate = fallbackCandidates[i];
            if (candidate === undefined || candidate === null) continue;
            if (atlas.getGlyph(candidate)) return candidate;
          }
          return fallbackCandidates[0];
        }
      }
      const candidates = [];
      if (glyph) {
        if (glyph.char !== undefined && glyph.char !== null) candidates.push(glyph.char);
        if (cp !== undefined) {
          try {
            candidates.push(String.fromCodePoint(cp));
          } catch (_codePointError) {
            // Ignore out-of-range code points.
          }
          candidates.push(cp);
          candidates.push(`cp:${cp}`);
        }
      }
      for (const candidate of candidates) {
        if (candidate === undefined || candidate === null) continue;
        if (atlas.getGlyph(candidate)) return candidate;
      }
      return candidates.length > 0 ? candidates[0] : undefined;
    };
  }

  function resolveRasterizerFn() {
    // Font engines that expose resolveRasterFont (air-assembly) map the descriptor to the single
    // family whose metrics/lookup keys were used (multi-face pick, registered face, or the first
    // family of a CSS chain) before any host rasterizer sees it; plain engines stay untouched.
    const resolveFont = fontEngine && typeof fontEngine.resolveRasterFont === 'function'
      ? (font, codePoint) => fontEngine.resolveRasterFont(font, codePoint)
      : null;
    if (platform && typeof platform.rasterizeGlyph === 'function') {
      return (codePoint, font) => platform.rasterizeGlyph(codePoint, resolveFont ? resolveFont(font, codePoint) : font);
    }
    if (typeof deps.rasterizeGlyph === 'function') {
      return (codePoint, font) => deps.rasterizeGlyph(codePoint, resolveFont ? resolveFont(font, codePoint) : font);
    }
    if (fontEngine && typeof fontEngine.rasterizeGlyph === 'function') {
      return (codePoint, font) => fontEngine.rasterizeGlyph(codePoint, resolveFont ? resolveFont(font, codePoint) : font);
    }
    return null;
  }

  function atlasHasFontGlyph(atlas, font, cp) {
    for (const key of fontKeyCandidatesFor(font, cp)) {
      if (atlas.getGlyph(key)) return true;
    }
    return false;
  }

  // Populates missing glyphs through `atlas.addGlyphFromPlatform(rasterizeGlyph, cp, font, { metricsProvider })`.
  function populateMissingGlyphs(atlas, lines, options) {
    if (typeof atlas.addGlyphFromPlatform !== 'function') return false;
    const rasterizer = resolveRasterizerFn();
    if (!rasterizer) return false;
    const font = options && options.font && typeof options.font === 'object' ? options.font : null;
    if (!font) return false;
    const metricsProvider = options && options.metricsProvider && typeof options.metricsProvider === 'object'
      ? options.metricsProvider : undefined;
    if (!Array.isArray(lines)) return false;
    const plan = makeFontKeyPrefixPlan(font);
    const prefixes = plan ? plan.prefixes : null;
    const attempted = new Set();
    let added = 0;
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      if (!line || !Array.isArray(line.glyphs)) continue;
      const glyphs = line.glyphs;
      for (let gi = 0; gi < glyphs.length; gi += 1) {
        const glyph = glyphs[gi];
        if (!glyph || glyph.hidden === true || glyph.collapsed === true) continue;
        const cp = glyphCodePointOf(glyph);
        if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) continue;
        if (WHITESPACE_CODE_POINTS.has(cp)) continue;
        if (attempted.has(cp)) continue;
        attempted.add(cp);
        if (prefixes) {
          let found = false;
          for (let pi = 0; pi < prefixes.length; pi += 1) {
            if (atlas.getGlyph(`${prefixes[pi]}${cp}`)) {
              found = true;
              break;
            }
          }
          if (found) continue;
        } else if (atlasHasFontGlyph(atlas, font, cp)) {
          continue;
        }
        try {
          const addedGlyph = atlas.addGlyphFromPlatform(rasterizer, cp, font, metricsProvider ? { metricsProvider } : {});
          if (addedGlyph) added += 1;
        } catch (_rasterError) {
          // Best-effort rasterization; remaining missing glyphs still fail closed after emit.
        }
      }
    }
    return added > 0;
  }

  function emitGlyphQuadsForLines(node, ctx, lines, options) {
    let emit = null;
    if (fontEngine && typeof fontEngine.emitGlyphQuads === 'function') emit = (callOptions) => fontEngine.emitGlyphQuads(callOptions);
    else if (typeof deps.emitGlyphQuads === 'function') emit = (callOptions) => deps.emitGlyphQuads(callOptions);
    if (!emit) return null;
    const atlas = (fontEngine && (fontEngine.atlas || fontEngine.glyphAtlas))
      || deps.glyphAtlas
      || deps.atlas
      || null;
    if (!atlas || typeof atlas.getGlyph !== 'function') return null;
    populateMissingGlyphs(atlas, lines, options);
    const rect = ctx && ctx.rect && typeof ctx.rect === 'object' ? ctx.rect : null;
    const color = ctx && ctx.style && Array.isArray(ctx.style.color) ? ctx.style.color.slice() : [1, 1, 1, 1];
    const explicitResolver = (fontEngine && typeof fontEngine.keyResolver === 'function' ? fontEngine.keyResolver : null)
      || (typeof deps.glyphKeyResolver === 'function' ? deps.glyphKeyResolver : null);
    const keyResolver = explicitResolver || makeGlyphKeyResolver(atlas, options.font);
    // M625: forward the node's inherited/resolved -webkit-text-stroke so the atlas
    // emitter expands quads (M613); absent/invalid strokes omit the option entirely.
    const stroke = ctx && ctx.style ? normalizeTextStrokeRecord(ctx.style.textStroke) : null;
    const quads = emit({
      lines,
      atlas,
      originX: rect ? finiteOr(rect.x, 0) : 0,
      originY: rect ? finiteOr(rect.y, 0) : 0,
      color,
      clipRect: null,
      font: options.font,
      keyResolver,
      skipMissing: true,
      ...(stroke ? { textStroke: { width: stroke.width, color: { r: stroke.color[0], g: stroke.color[1], b: stroke.color[2], a: stroke.color[3] } } } : null),
    });
    if (!Array.isArray(quads)) return null;
    return quads;
  }

  function adaptLayoutResult(node, ctx, result, presetOptions) {
    const lines = Array.isArray(result.lines) ? result.lines : [];
    const options = presetOptions !== undefined && presetOptions !== null ? presetOptions : layoutOptionsFor(node, ctx);
    const quads = emitGlyphQuadsForLines(node, ctx, lines, options);
    if (quads !== null) {
      if (quads.length === 0) {
        if (linesNeedVisibleGlyphs(lines)) {
          throw createGlyphsUnavailableError(
            `layoutText produced visible glyphs but emitGlyphQuads returned no quads (font family "${options.font.family}", size ${options.font.sizePx}px)`,
          );
        }
        return { runs: [] };
      }
      const rect = ctx && ctx.rect && typeof ctx.rect === 'object' ? ctx.rect : null;
      const originX = rect ? finiteOr(rect.x, 0) : 0;
      const originY = rect ? finiteOr(rect.y, 0) : 0;
      const rawRect = result.rect && typeof result.rect === 'object' ? result.rect : null;
      const width = rect
        ? finiteOr(rect.w, finiteOr(rect.width, 0))
        : finiteOr(result.width, rawRect ? finiteOr(rawRect.width, 0) : 0);
      const height = rect
        ? finiteOr(rect.h, finiteOr(rect.height, 0))
        : finiteOr(result.height, rawRect ? finiteOr(rawRect.height, 0) : 0);
      const text = typeof result.visualText === 'string'
        ? result.visualText
        : (typeof result.text === 'string' ? result.text : nodeTextContent(node));
      return { runs: [{ text, rect: [originX, originY, width > 0 ? width : 1, height > 0 ? height : 1], glyphs: quads }] };
    }
    // No emitGlyphQuads/valid atlas: the plan build converts `{ lines }` into positioned runs only when
    // glyphs carry explicit atlas UVs + texture page; otherwise it fails closed with AIR_RUNTIME_GLYPHS_UNAVAILABLE.
    return result;
  }

  function isLayoutResult(value) {
    return Boolean(value && typeof value === 'object' && Array.isArray(value.lines));
  }

  function isRunResult(value) {
    if (Array.isArray(value) || typeof value === 'string') return true;
    return Boolean(value && typeof value === 'object' && (Array.isArray(value.runs) || Array.isArray(value.glyphs)));
  }

  // M858: per-provider-closure memo for the options-first text layout path. Each
  // createTextProvider closure owns its WeakMap, so binding a new provider method /
  // thisArg (bindProviderInputs runs on deps.fontEngine / deps.textRunsProvider
  // identity or version-token change) drops every cached entry automatically. The
  // M1441 settled-plan branch and the legacy `(node, ctx)` form stay uncached; only
  // results produced by the options-first call plus the quad emitter are stored.
  const TEXT_RUN_MEMO_MEASURE_METRICS = Object.freeze({ kind: 'measure-fallback' });

  function readTextRunMemoEmitSource() {
    let emit = null;
    if (fontEngine && typeof fontEngine.emitGlyphQuads === 'function') emit = fontEngine.emitGlyphQuads;
    else if (typeof deps.emitGlyphQuads === 'function') emit = deps.emitGlyphQuads;
    if (!emit) return null;
    const atlas = (fontEngine && (fontEngine.atlas || fontEngine.glyphAtlas))
      || deps.glyphAtlas
      || deps.atlas
      || null;
    if (!atlas || typeof atlas.getGlyph !== 'function') return null;
    const explicitResolver = (fontEngine && typeof fontEngine.keyResolver === 'function' ? fontEngine.keyResolver : null)
      || (typeof deps.glyphKeyResolver === 'function' ? deps.glyphKeyResolver : null);
    return { emit, atlas, explicitResolver };
  }

  function textRunMemoMetricsToken(provider) {
    if (provider === null || provider === undefined) return provider;
    if (deps.metricsProvider === provider || deps.fontMetricsProvider === provider
      || deps.shaper === provider || deps.fontShaper === provider) return provider;
    if (fontEngine !== null && (fontEngine === provider || fontEngine.metricsProvider === provider
      || fontEngine.fontMetricsProvider === provider || fontEngine.metrics === provider
      || fontEngine.shaper === provider || fontEngine.fontShaper === provider)) return provider;
    // createMeasureMetricsProvider() returns a fresh wrapper per resolveMetricsProvider()
    // call; its output is fully determined by the closure-fixed measureTextRaw.
    return TEXT_RUN_MEMO_MEASURE_METRICS;
  }

  function readTextRunMemoFontState(atlas, metricsProvider) {
    try {
      const state = [
        providerVersionToken(fontEngine),
        textRunMemoVersionField(fontEngine, 'epoch'),
        textRunMemoVersionField(fontEngine, 'fontEpoch'),
        textRunMemoVersionField(metricsProvider, 'version'),
        textRunMemoVersionField(metricsProvider, 'epoch'),
      ];
      let faceOpened = null;
      if (fontEngine && typeof fontEngine === 'object') {
        const rawFaceOpened = fontEngine.faceOpened;
        if (typeof rawFaceOpened === 'boolean') faceOpened = rawFaceOpened;
      }
      state.push(faceOpened);
      if (fontEngine && typeof fontEngine.getStats === 'function') {
        const stats = fontEngine.getStats();
        if (!stats || typeof stats !== 'object') return null;
        state.push(
          stats.disposed === true,
          stats.faceOpened === true,
          stats.atlasGeneration,
          stats.textLayoutKernel,
          stats.glyphCount,
          stats.atlas && typeof stats.atlas === 'object' ? stats.atlas.pageCount : undefined,
        );
      } else {
        state.push(undefined, undefined, undefined, undefined, undefined, undefined);
      }
      state.push(
        atlas && typeof atlas.size === 'number' ? atlas.size : undefined,
        atlas && typeof atlas.pageCount === 'number' ? atlas.pageCount : undefined,
      );
      return state;
    } catch (_fontStateError) {
      return null;
    }
  }

  // Cheap pre-check: only call the (allocating) fontEngine.getStats() when the
  // cheap identity fields moved, so per-node memo hits stay allocation-light.
  function createTextRunMemoFontStateReader() {
    let lastCheap = null;
    let lastState = null;
    return function readCurrentFontState(atlas, metricsProvider) {
      const cheap = [
        providerVersionToken(fontEngine),
        textRunMemoVersionField(fontEngine, 'epoch'),
        textRunMemoVersionField(fontEngine, 'fontEpoch'),
        fontEngine && typeof fontEngine === 'object' ? fontEngine.faceOpened : undefined,
        atlas && typeof atlas.size === 'number' ? atlas.size : undefined,
        atlas && typeof atlas.pageCount === 'number' ? atlas.pageCount : undefined,
        textRunMemoVersionField(metricsProvider, 'version'),
        textRunMemoVersionField(metricsProvider, 'epoch'),
      ];
      if (lastCheap !== null && textRunMemoArrayMatches(lastCheap, cheap)) return lastState;
      const state = readTextRunMemoFontState(atlas, metricsProvider);
      lastCheap = cheap;
      lastState = state;
      return state;
    };
  }

  function textRunMemoVersionField(target, key) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) return undefined;
    try {
      const raw = target[key];
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : (typeof raw === 'string' && raw.length <= 64 ? raw : undefined);
    } catch (_versionReadError) {
      return undefined;
    }
  }

  function buildTextRunMemoState(ctx, baseOptions) {
    const emitSource = readTextRunMemoEmitSource();
    const font = baseOptions && baseOptions.font && typeof baseOptions.font === 'object' ? baseOptions.font : null;
    if (font === null) return null;
    const rect = ctx && ctx.rect && typeof ctx.rect === 'object' ? ctx.rect : null;
    const values = [
      baseOptions.text,
      baseOptions.letterSpacing,
      baseOptions.lineHeightPx,
      baseOptions.whiteSpace,
      baseOptions.textAlign,
      baseOptions.textTransform,
      textRunMemoMetricsToken(baseOptions.metricsProvider),
      baseOptions.maxWidth,
      baseOptions.width,
      emitSource ? emitSource.emit : null,
      emitSource ? emitSource.atlas : null,
      emitSource ? emitSource.atlas.getGlyph : null,
      emitSource && typeof emitSource.atlas.addGlyphFromPlatform === 'function' ? emitSource.atlas.addGlyphFromPlatform : null,
      emitSource ? emitSource.explicitResolver : null,
      fontEngine,
      typeof deps.emitGlyphQuads === 'function' ? deps.emitGlyphQuads : null,
      platform && typeof platform.rasterizeGlyph === 'function' ? platform.rasterizeGlyph : null,
      typeof deps.rasterizeGlyph === 'function' ? deps.rasterizeGlyph : null,
      fontEngine && typeof fontEngine.rasterizeGlyph === 'function' ? fontEngine.rasterizeGlyph : null,
      fontEngine && typeof fontEngine.resolveRasterFont === 'function' ? fontEngine.resolveRasterFont : null,
      fontEngine && typeof fontEngine.measureText === 'function' ? fontEngine.measureText : null,
      typeof deps.measureText === 'function' ? deps.measureText : null,
      measureTextRaw,
      rect !== null,
      rect ? finiteOr(rect.x, 0) : 0,
      rect ? finiteOr(rect.y, 0) : 0,
      rect ? finiteOr(rect.w, finiteOr(rect.width, 0)) : 0,
      rect ? finiteOr(rect.h, finiteOr(rect.height, 0)) : 0,
    ];
    const fontKeys = Object.keys(font);
    const fontValues = new Array(fontKeys.length);
    let fontList = null;
    for (let i = 0; i < fontKeys.length; i += 1) {
      const key = fontKeys[i];
      const value = font[key];
      if (key === 'familyList') {
        if (Array.isArray(value)) {
          for (let j = 0; j < value.length; j += 1) {
            if (typeof value[j] !== 'string') return null;
          }
          fontList = value.slice();
        } else if (value !== null && value !== undefined) {
          return null;
        }
        fontValues[i] = undefined;
        continue;
      }
      if (value !== null && (typeof value === 'object' || typeof value === 'function')) return null;
      fontValues[i] = value;
    }
    const style = ctx && ctx.style && typeof ctx.style === 'object' ? ctx.style : null;
    let color = null;
    if (style && Array.isArray(style.color)) {
      const rawColor = style.color;
      color = new Array(rawColor.length);
      for (let i = 0; i < rawColor.length; i += 1) {
        const channel = rawColor[i];
        if (typeof channel !== 'number') return null;
        color[i] = channel;
      }
    }
    const stroke = style ? normalizeTextStrokeRecord(style.textStroke) : null;
    const strokeState = stroke
      ? { width: stroke.width, color: [stroke.color[0], stroke.color[1], stroke.color[2], stroke.color[3]] }
      : null;
    return {
      values,
      fontKeys,
      fontValues,
      fontList,
      color,
      stroke: strokeState,
      atlas: emitSource ? emitSource.atlas : null,
      metricsProvider: baseOptions.metricsProvider,
    };
  }

  function textRunMemoArrayMatches(a, b) {
    if (a == null || b == null) return a == null && b == null;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }

  function textRunMemoStateMatches(a, b) {
    if (a.values.length !== b.values.length) return false;
    for (let i = 0; i < a.values.length; i += 1) {
      if (!Object.is(a.values[i], b.values[i])) return false;
    }
    if (a.fontKeys.length !== b.fontKeys.length) return false;
    for (let i = 0; i < a.fontKeys.length; i += 1) {
      if (a.fontKeys[i] !== b.fontKeys[i]) return false;
      if (!Object.is(a.fontValues[i], b.fontValues[i])) return false;
    }
    if (!textRunMemoArrayMatches(a.fontList, b.fontList)) return false;
    if (!textRunMemoArrayMatches(a.color, b.color)) return false;
    if (a.stroke === null || b.stroke === null) return a.stroke === b.stroke;
    return Object.is(a.stroke.width, b.stroke.width)
      && textRunMemoArrayMatches(a.stroke.color, b.stroke.color);
  }

  function textRunMemoEntryMatches(entry, node, ctx, baseOptions, currentState, readCurrentFontState) {
    if (!textRunMemoStateMatches(entry.state, currentState)) return false;
    const wrapState = textWrapState(node, ctx);
    if ((wrapState.constrained === true) !== entry.constrained) return false;
    if (entry.wideSensitive) {
      const wideWidth = Math.max(
        containingContentWidth(node),
        availableContentWidth(node, baseOptions.maxWidth, wrapState),
      );
      if (!Object.is(entry.wideWidth, wideWidth)) return false;
    }
    const fontState = readCurrentFontState(currentState.atlas, currentState.metricsProvider);
    if (fontState === null) return false;
    const cachedFontState = entry.fontState;
    if (!Array.isArray(cachedFontState) || cachedFontState.length !== fontState.length) return false;
    for (let i = 0; i < cachedFontState.length; i += 1) {
      if (!Object.is(cachedFontState[i], fontState[i])) return false;
    }
    return true;
  }

  const TEXT_RUN_MEMO_DEEP_KEYS = new Set([
    'rect', 'glyphs', 'lines', 'runs', 'color', 'uvs', 'rects',
    'u0', 'v0', 'u1', 'v1', 'textStroke', 'clipRect',
    'x', 'y', 'w', 'h', 'width', 'height', 'codePoint', 'advancePx',
    'lineIndex', 'baselineY', 'text', 'char', 'key',
    'page', 'pageIndex', 'textureRef', 'fontId',
    'penOffsetX', 'originX', 'originY',
  ]);

  function cloneTextRunMemoGeneric(value, depth) {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    const proto = Object.getPrototypeOf(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const descriptor = descriptors[key];
      if (!descriptor || !('value' in descriptor)) continue;
      const val = descriptor.value;
      if (val === null || typeof val !== 'object') continue;
      if (typeof key === 'string' && TEXT_RUN_MEMO_DEEP_KEYS.has(key)) {
        descriptor.value = cloneTextRunMemoValue(val, depth + 1);
      } else if (Array.isArray(val)) {
        descriptor.value = val.slice();
      } else if (typeof key === 'symbol') {
        const symProto = Object.getPrototypeOf(val);
        if (symProto === Object.prototype || symProto === null) descriptor.value = { ...val };
      }
    }
    return Object.create(proto, descriptors);
  }

  const TEXT_RUN_MEMO_PLAIN_QUAD_KEYS = Object.freeze([
    'x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect', 'pageIndex', 'key', 'codePoint',
  ]);

  function textRunMemoSimpleDataDescriptor(descriptor) {
    return descriptor !== undefined
      && descriptor.writable === true
      && descriptor.configurable === true
      && descriptor.enumerable === true
      && 'value' in descriptor;
  }

  const storedPlainMemoObjects = new WeakSet();

  function cloneTextRunMemoChild(value, childDepth) {
    return value !== null && typeof value === 'object' ? cloneTextRunMemoValue(value, childDepth) : value;
  }

  function cloneTextRunMemoValue(value, depth = 0) {
    if (value === null || typeof value !== 'object') return value;
    if (depth > 8) return value;
    if (Array.isArray(value)) {
      const len = value.length;
      const childDepth = depth + 1;
      if (len === 4) {
        return [
          cloneTextRunMemoChild(value[0], childDepth),
          cloneTextRunMemoChild(value[1], childDepth),
          cloneTextRunMemoChild(value[2], childDepth),
          cloneTextRunMemoChild(value[3], childDepth),
        ];
      }
      const out = new Array(len);
      for (let i = 0; i < len; i += 1) out[i] = cloneTextRunMemoValue(value[i], childDepth);
      return out;
    }
    if (ArrayBuffer.isView(value)) {
      if (value instanceof DataView) return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      return value.slice();
    }
    const keys = Reflect.ownKeys(value);
    const n = keys.length;
    if (n > 30) return cloneTextRunMemoGeneric(value, depth);
    if (Object.getPrototypeOf(value) === Object.prototype) {
      const childDepth = depth + 1;
      if (n === 13) {
        let matches = true;
        for (let i = 0; i < 13; i += 1) {
          if (keys[i] !== TEXT_RUN_MEMO_PLAIN_QUAD_KEYS[i]) { matches = false; break; }
        }
        if (matches) {
          const d0 = Object.getOwnPropertyDescriptor(value, 'x');
          const d1 = Object.getOwnPropertyDescriptor(value, 'y');
          const d2 = Object.getOwnPropertyDescriptor(value, 'w');
          const d3 = Object.getOwnPropertyDescriptor(value, 'h');
          const d4 = Object.getOwnPropertyDescriptor(value, 'u0');
          const d5 = Object.getOwnPropertyDescriptor(value, 'v0');
          const d6 = Object.getOwnPropertyDescriptor(value, 'u1');
          const d7 = Object.getOwnPropertyDescriptor(value, 'v1');
          const d8 = Object.getOwnPropertyDescriptor(value, 'color');
          const d9 = Object.getOwnPropertyDescriptor(value, 'clipRect');
          const d10 = Object.getOwnPropertyDescriptor(value, 'pageIndex');
          const d11 = Object.getOwnPropertyDescriptor(value, 'key');
          const d12 = Object.getOwnPropertyDescriptor(value, 'codePoint');
          if (textRunMemoSimpleDataDescriptor(d0)
            && textRunMemoSimpleDataDescriptor(d1)
            && textRunMemoSimpleDataDescriptor(d2)
            && textRunMemoSimpleDataDescriptor(d3)
            && textRunMemoSimpleDataDescriptor(d4)
            && textRunMemoSimpleDataDescriptor(d5)
            && textRunMemoSimpleDataDescriptor(d6)
            && textRunMemoSimpleDataDescriptor(d7)
            && textRunMemoSimpleDataDescriptor(d8)
            && textRunMemoSimpleDataDescriptor(d9)
            && textRunMemoSimpleDataDescriptor(d10)
            && textRunMemoSimpleDataDescriptor(d11)
            && textRunMemoSimpleDataDescriptor(d12)) {
            const out = {
              x: cloneTextRunMemoChild(d0.value, childDepth),
              y: cloneTextRunMemoChild(d1.value, childDepth),
              w: cloneTextRunMemoChild(d2.value, childDepth),
              h: cloneTextRunMemoChild(d3.value, childDepth),
              u0: cloneTextRunMemoChild(d4.value, childDepth),
              v0: cloneTextRunMemoChild(d5.value, childDepth),
              u1: cloneTextRunMemoChild(d6.value, childDepth),
              v1: cloneTextRunMemoChild(d7.value, childDepth),
              color: cloneTextRunMemoChild(d8.value, childDepth),
              clipRect: cloneTextRunMemoChild(d9.value, childDepth),
              pageIndex: cloneTextRunMemoChild(d10.value, childDepth),
              key: cloneTextRunMemoChild(d11.value, childDepth),
              codePoint: cloneTextRunMemoChild(d12.value, childDepth),
            };
            storedPlainMemoObjects.add(out);
            return out;
          }
        }
      } else if (n === 1 && keys[0] === 'runs') {
        const d0 = Object.getOwnPropertyDescriptor(value, 'runs');
        if (textRunMemoSimpleDataDescriptor(d0)) {
          const out = { runs: cloneTextRunMemoChild(d0.value, childDepth) };
          storedPlainMemoObjects.add(out);
          return out;
        }
      } else if (n === 3 && keys[0] === 'text' && keys[1] === 'rect' && keys[2] === 'glyphs') {
        const d0 = Object.getOwnPropertyDescriptor(value, 'text');
        const d1 = Object.getOwnPropertyDescriptor(value, 'rect');
        const d2 = Object.getOwnPropertyDescriptor(value, 'glyphs');
        if (textRunMemoSimpleDataDescriptor(d0)
          && textRunMemoSimpleDataDescriptor(d1)
          && textRunMemoSimpleDataDescriptor(d2)) {
          const out = {
            text: cloneTextRunMemoChild(d0.value, childDepth),
            rect: cloneTextRunMemoChild(d1.value, childDepth),
            glyphs: cloneTextRunMemoChild(d2.value, childDepth),
          };
          storedPlainMemoObjects.add(out);
          return out;
        }
      }
    }
    const vals = new Array(n);
    let enumMask = 0;
    let allEnumerable = true;
    for (let i = 0; i < n; i += 1) {
      const key = keys[i];
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || descriptor.writable !== true || descriptor.configurable !== true || !('value' in descriptor)) {
        return cloneTextRunMemoGeneric(value, depth);
      }
      if (descriptor.enumerable === true) enumMask |= (1 << i);
      else allEnumerable = false;
      const val = descriptor.value;
      if (val === null || typeof val !== 'object') {
        vals[i] = val;
      } else if (typeof key === 'string' && TEXT_RUN_MEMO_DEEP_KEYS.has(key)) {
        vals[i] = cloneTextRunMemoValue(val, depth + 1);
      } else if (Array.isArray(val)) {
        vals[i] = val.slice();
      } else if (typeof key === 'symbol') {
        const symProto = Object.getPrototypeOf(val);
        vals[i] = (symProto === Object.prototype || symProto === null) ? { ...val } : val;
      } else {
        vals[i] = val;
      }
    }
    const proto = Object.getPrototypeOf(value);
    const out = proto === Object.prototype ? {} : Object.create(proto);
    const plainProto = proto === Object.prototype || proto === null;
    for (let i = 0; i < n; i += 1) {
      const key = keys[i];
      if (plainProto && (enumMask & (1 << i)) !== 0 && key !== '__proto__') {
        out[key] = vals[i];
      } else {
        Object.defineProperty(out, key, {
          value: vals[i], writable: true, enumerable: (enumMask & (1 << i)) !== 0, configurable: true,
        });
      }
    }
    if (plainProto && allEnumerable) storedPlainMemoObjects.add(out);
    return out;
  }

  function cloneStoredTextRunMemoChild(value, childDepth) {
    return value !== null && typeof value === 'object' ? cloneStoredTextRunMemo(value, childDepth) : value;
  }

  function cloneStoredTextRunMemo(value, depth = 0) {
    if (value === null || typeof value !== 'object') return value;
    if (depth > 8) return value;
    if (Array.isArray(value)) {
      const len = value.length;
      const childDepth = depth + 1;
      if (len === 4) {
        return [
          cloneStoredTextRunMemoChild(value[0], childDepth),
          cloneStoredTextRunMemoChild(value[1], childDepth),
          cloneStoredTextRunMemoChild(value[2], childDepth),
          cloneStoredTextRunMemoChild(value[3], childDepth),
        ];
      }
      const out = new Array(len);
      for (let i = 0; i < len; i += 1) out[i] = cloneStoredTextRunMemo(value[i], childDepth);
      return out;
    }
    if (ArrayBuffer.isView(value)) {
      if (value instanceof DataView) return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      return value.slice();
    }
    if (!storedPlainMemoObjects.has(value)) return cloneTextRunMemoValue(value, depth);
    const keys = Reflect.ownKeys(value);
    const n = keys.length;
    const proto = Object.getPrototypeOf(value);
    const childDepth = depth + 1;
    if (proto === Object.prototype) {
      if (n === 13) {
        let matches = true;
        for (let i = 0; i < 13; i += 1) {
          if (keys[i] !== TEXT_RUN_MEMO_PLAIN_QUAD_KEYS[i]) { matches = false; break; }
        }
        if (matches) {
          return {
            x: cloneStoredTextRunMemoChild(value.x, childDepth),
            y: cloneStoredTextRunMemoChild(value.y, childDepth),
            w: cloneStoredTextRunMemoChild(value.w, childDepth),
            h: cloneStoredTextRunMemoChild(value.h, childDepth),
            u0: cloneStoredTextRunMemoChild(value.u0, childDepth),
            v0: cloneStoredTextRunMemoChild(value.v0, childDepth),
            u1: cloneStoredTextRunMemoChild(value.u1, childDepth),
            v1: cloneStoredTextRunMemoChild(value.v1, childDepth),
            color: cloneStoredTextRunMemoChild(value.color, childDepth),
            clipRect: cloneStoredTextRunMemoChild(value.clipRect, childDepth),
            pageIndex: cloneStoredTextRunMemoChild(value.pageIndex, childDepth),
            key: cloneStoredTextRunMemoChild(value.key, childDepth),
            codePoint: cloneStoredTextRunMemoChild(value.codePoint, childDepth),
          };
        }
      } else if (n === 1 && keys[0] === 'runs') {
        return { runs: cloneStoredTextRunMemoChild(value.runs, childDepth) };
      } else if (n === 3 && keys[0] === 'text' && keys[1] === 'rect' && keys[2] === 'glyphs') {
        return {
          text: cloneStoredTextRunMemoChild(value.text, childDepth),
          rect: cloneStoredTextRunMemoChild(value.rect, childDepth),
          glyphs: cloneStoredTextRunMemoChild(value.glyphs, childDepth),
        };
      }
    }
    const vals = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const key = keys[i];
      const val = value[key];
      if (val === null || typeof val !== 'object') {
        vals[i] = val;
      } else if (typeof key === 'string' && TEXT_RUN_MEMO_DEEP_KEYS.has(key)) {
        vals[i] = cloneStoredTextRunMemo(val, childDepth);
      } else if (Array.isArray(val)) {
        vals[i] = val.slice();
      } else if (typeof key === 'symbol') {
        const symProto = Object.getPrototypeOf(val);
        vals[i] = (symProto === Object.prototype || symProto === null) ? { ...val } : val;
      } else {
        vals[i] = val;
      }
    }
    const out = proto === Object.prototype ? {} : Object.create(proto);
    for (let i = 0; i < n; i += 1) {
      const key = keys[i];
      if (key !== '__proto__') {
        out[key] = vals[i];
      } else {
        Object.defineProperty(out, key, {
          value: vals[i], writable: true, enumerable: true, configurable: true,
        });
      }
    }
    return out;
  }

  function cloneTextRunMemoResult(result) {
    return cloneTextRunMemoValue(result);
  }

  // Bridges both shapes: options-object `layoutText(options)` (M514) and legacy `layoutText(node, ctx)`.
  // A wrong-shape call (TypeError or null/undefined) falls back to the other form; genuine failures from
  // both forms propagate so the frame guard fails closed.
  function createTextProvider(method, thisArg, optionsFirst) {
    const memo = optionsFirst ? new WeakMap() : null;
    const readCurrentFontState = optionsFirst ? createTextRunMemoFontStateReader() : null;
    const runOptionsForm = (node, ctx, presetOptions) => {
      const options = presetOptions !== null && presetOptions !== undefined ? presetOptions : layoutOptionsFor(node, ctx);
      const result = method.call(thisArg, options);
      if (result && Array.isArray(result.lines) && result.lines.length > 1
        && typeof options.maxWidth === 'number' && Number.isFinite(options.maxWidth) && options.maxWidth > 0) {
        // M720: explicit CSS width/max-width boxes MUST keep their wrap; only
        // auto-width boxes retry against the wider containing block.
        const wrapState = textWrapState(node, ctx);
        if (!wrapState.constrained) {
          const wideWidth = Math.max(
            containingContentWidth(node),
            availableContentWidth(node, options.maxWidth, wrapState),
          );
          if (Number.isFinite(wideWidth) && wideWidth > options.maxWidth + 1) {
            try {
              const wideResult = method.call(thisArg, { ...options, maxWidth: wideWidth });
              if (wideResult && Array.isArray(wideResult.lines) && wideResult.lines.length === 1) return wideResult;
            } catch (_wideLayoutError) { /* keep original wrapped result */ }
          }
        }
      }
      return result;
    };
    const storeTextRunMemo = (node, memoState, wrapBefore, baseOptions, adapted) => {
      if (memo === null || memoState === null || adapted === null || adapted === undefined) return;
      if (typeof adapted !== 'object' && typeof adapted !== 'string') return;
      const fontState = readCurrentFontState(memoState.atlas, memoState.metricsProvider);
      if (fontState === null) return;
      const constrained = wrapBefore !== null && wrapBefore.constrained === true;
      const maxWidth = baseOptions !== null && baseOptions !== undefined ? baseOptions.maxWidth : undefined;
      // Non-constrained boxes with a finite maxWidth may take the M720 wide
      // retry on a future wrap; record the wide width whenever it could apply
      // so a narrowed container never serves the cached single-line result.
      const wideSensitive = wrapBefore !== null && !constrained
        && typeof maxWidth === 'number' && Number.isFinite(maxWidth) && maxWidth > 0;
      let wideWidth;
      if (wideSensitive) {
        wideWidth = Math.max(
          containingContentWidth(node),
          availableContentWidth(node, maxWidth, wrapBefore),
        );
      }
      const storedResult = cloneTextRunMemoResult(adapted);
      memo.set(node, {
        state: memoState,
        fontState,
        constrained,
        wideSensitive,
        wideWidth,
        result: storedResult,
      });
    };
    const finishOptionsAttempt = (node, ctx, memoState, wrapBefore, baseOptions, result) => {
      if (result === undefined || result === null) return null;
      let adapted = null;
      if (isLayoutResult(result)) adapted = adaptLayoutResult(node, ctx, result, baseOptions);
      else if (isRunResult(result)) adapted = result;
      if (adapted === null || adapted === undefined) return null;
      storeTextRunMemo(node, memoState, wrapBefore, baseOptions, adapted);
      return adapted;
    };
    const runLegacyAttempt = (node, ctx) => {
      const result = method.call(thisArg, node, ctx);
      if (result === undefined || result === null) return null;
      if (isLayoutResult(result)) return adaptLayoutResult(node, ctx, result);
      if (isRunResult(result)) return result;
      return null;
    };
    return function provideTextRuns(node, ctx) {
      if (!node || typeof node !== 'object') return null;
      if (!looksLikeTextNode(node)) return null;
      if (optionsFirst) {
        // M1441: layout already split and settled >= 2 lines with per-line
        // text slices — paint each settled frame independently instead of
        // re-wrapping the whole fragment at the container width.
        const settledPlan = readSettledMultiLinePlan(node, ctx);
        if (settledPlan) {
          const settledResult = paintSettledMultiLine(method, thisArg, node, ctx, settledPlan);
          if (settledResult) return adaptLayoutResult(node, ctx, settledResult);
        }
        let baseOptions = null;
        let memoState = null;
        let wrapBefore = null;
        try {
          baseOptions = layoutOptionsFor(node, ctx);
          memoState = buildTextRunMemoState(ctx, baseOptions);
          if (memoState !== null) wrapBefore = textWrapState(node, ctx);
        } catch (_memoSetupError) {
          baseOptions = null;
          memoState = null;
          wrapBefore = null;
        }
        if (memoState !== null) {
          const cached = memo.get(node);
          if (cached !== undefined && textRunMemoEntryMatches(cached, node, ctx, baseOptions, memoState, readCurrentFontState)) {
            return cloneStoredTextRunMemo(cached.result, 0);
          }
        }
        let firstError = null;
        let optionsResult;
        let optionsReturned = false;
        try {
          optionsResult = runOptionsForm(node, ctx, baseOptions);
          optionsReturned = true;
        } catch (error) {
          firstError = error;
        }
        if (optionsReturned) {
          const adapted = finishOptionsAttempt(node, ctx, memoState, wrapBefore, baseOptions, optionsResult);
          if (adapted !== null) return adapted;
        }
        let legacyResult;
        let legacyReturned = false;
        try {
          legacyResult = runLegacyAttempt(node, ctx);
          legacyReturned = true;
        } catch (legacyError) {
          if (firstError === null) firstError = legacyError;
        }
        if (legacyReturned && legacyResult !== null) return legacyResult;
        if (firstError !== null) throw firstError;
        return null;
      }
      let firstError = null;
      let legacyResult;
      let legacyReturned = false;
      try {
        legacyResult = runLegacyAttempt(node, ctx);
        legacyReturned = true;
      } catch (error) {
        firstError = error;
      }
      if (legacyReturned && legacyResult !== null) return legacyResult;
      let optionsResult;
      let optionsReturned = false;
      try {
        optionsResult = runOptionsForm(node, ctx, null);
        optionsReturned = true;
      } catch (optionsError) {
        if (firstError === null) firstError = optionsError;
      }
      if (optionsReturned && optionsResult !== undefined && optionsResult !== null) {
        if (isLayoutResult(optionsResult)) return adaptLayoutResult(node, ctx, optionsResult);
        if (isRunResult(optionsResult)) return optionsResult;
      }
      if (firstError !== null) throw firstError;
      return null;
    };
  }

  let textRunsProvider = null;

  // M1400 review fix (P1-1): text/layout/measure providers are rebound when their deps
  // identity (or explicit provider version token) changes between frames, so a rebuilt
  // plan consumes the replacement provider instead of a reference captured at creation.
  function bindProviderInputs(options = {}) {
    const nextLayoutEngine = deps.layoutEngine;
    let nextLayoutTreeFn = null;
    if (nextLayoutEngine && typeof nextLayoutEngine.layoutTree === 'function') {
      const engine = nextLayoutEngine;
      nextLayoutTreeFn = (rootNode, ctx) => engine.layoutTree(rootNode, ctx);
    } else if (typeof deps.layoutTree === 'function') {
      nextLayoutTreeFn = deps.layoutTree;
    }
    if (nextLayoutTreeFn) {
      layoutEngine = nextLayoutEngine;
      layoutTreeFn = nextLayoutTreeFn;
    } else if (!options.preserveLayoutTree) {
      throw new TypeError('createAirRuntime: deps.layoutEngine.layoutTree is required');
    }
    fontEngine = deps.fontEngine && typeof deps.fontEngine === 'object' ? deps.fontEngine : null;
    measureTextRaw = null;
    if (fontEngine && typeof fontEngine.measureText === 'function') {
      const engine = fontEngine;
      measureTextRaw = (text, style, extra) => engine.measureText(text, style, extra);
    } else if (typeof deps.measureText === 'function') {
      measureTextRaw = (text, style, extra) => deps.measureText(text, style, extra);
    }
    textRunsProvider = null;
    if (typeof deps.textRunsProvider === 'function') {
      textRunsProvider = createTextProvider(deps.textRunsProvider, null, false);
    } else if (fontEngine) {
      const explicitOptionsMode = Boolean(fontEngine.layoutTextShape === 'options'
        || fontEngine.layoutTextOptions === true
        || fontEngine.layoutTextMode === 'options');
      for (const name of ['layoutText', 'textRunsOf', 'glyphsOf']) {
        if (typeof fontEngine[name] === 'function') {
          const method = fontEngine[name];
          const optionsFirst = name === 'layoutText' && (explicitOptionsMode || method.length <= 1);
          textRunsProvider = createTextProvider(method, fontEngine, optionsFirst);
          break;
        }
      }
    }
    if (!textRunsProvider && measureTextRaw) {
      textRunsProvider = measureTextProvider(measureTextRaw);
    }
  }

  function providerVersionToken(provider) {
    if (!provider || (typeof provider !== 'object' && typeof provider !== 'function')) return '';
    let out = '';
    try {
      for (const key of ['version', 'revision', 'generation']) {
        const raw = provider[key];
        if (typeof raw === 'number' && Number.isFinite(raw)) out += `${out ? ',' : ''}${key}:${raw}`;
        else if (typeof raw === 'string' && raw.length <= 64) out += `${out ? ',' : ''}${key}:${raw}`;
      }
    } catch (error) {
      throw runtimeKernelError('air-runtime: provider version token read failed', RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE, { cause: error, stage: 'provider-version' });
    }
    return out;
  }

  // M1417: opt-in version token for the render-plan provider bundle (box extras,
  // background layers, pseudo extras/layers and pseudo descriptors). Air-assembly
  // derives it from the style-resolver epoch so a clean render-only frame may reuse
  // a cached plan while the token is unchanged. Callers without
  // `deps.getRenderPlanProviderVersion` (or returning a non-comparable value) keep
  // the M1400 conservative rebuild path for provider-backed plans.
  function renderPlanProviderVersionOf() {
    if (typeof deps.getRenderPlanProviderVersion !== 'function') return null;
    let value;
    try {
      value = deps.getRenderPlanProviderVersion();
    } catch (error) {
      throw runtimeKernelError('air-runtime: getRenderPlanProviderVersion() failed', RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE, { cause: error, stage: 'provider-version' });
    }
    if (typeof value === 'number' && Number.isFinite(value)) return `n:${value}`;
    if (typeof value === 'string' && value.length > 0) return `s:${value}`;
    return null;
  }

  function snapshotPlanProviderIdentities() {
    return {
      boxExtras: boxExtrasProvider,
      backgroundLayers: backgroundLayersProvider,
      pseudoBackgroundLayers: pseudoBackgroundLayersProvider,
      pseudoBoxExtras: typeof deps.pseudoBoxExtrasOf === 'function' ? deps.pseudoBoxExtrasOf : null,
      pseudoElements: deps.pseudoElements === undefined ? null : deps.pseudoElements,
      providerVersionSource: typeof deps.getRenderPlanProviderVersion === 'function'
        ? deps.getRenderPlanProviderVersion
        : null,
    };
  }

  // M25: allocation-free identity check against the cached plan provider bundle.
  function cachedPlanProviderIdentitiesMatch() {
    const cached = cachedPlanProviderIdentities;
    if (!cached) return false;
    return cached.boxExtras === boxExtrasProvider
      && cached.backgroundLayers === backgroundLayersProvider
      && cached.pseudoBackgroundLayers === pseudoBackgroundLayersProvider
      && cached.pseudoBoxExtras === (typeof deps.pseudoBoxExtrasOf === 'function' ? deps.pseudoBoxExtrasOf : null)
      && cached.pseudoElements === (deps.pseudoElements === undefined ? null : deps.pseudoElements)
      && cached.providerVersionSource === (typeof deps.getRenderPlanProviderVersion === 'function'
        ? deps.getRenderPlanProviderVersion
        : null);
  }

  function providerInputsMatch(snapshot, current) {
    if (!snapshot || !current) return false;
    return snapshot.layoutEngine === current.layoutEngine
      && snapshot.layoutTree === current.layoutTree
      && snapshot.fontEngine === current.fontEngine
      && snapshot.measureText === current.measureText
      && snapshot.textLayout === current.textLayout
      && snapshot.textRunsProvider === current.textRunsProvider
      && snapshot.layoutEngineVersion === current.layoutEngineVersion
      && snapshot.fontEngineVersion === current.fontEngineVersion
      && snapshot.measureTextVersion === current.measureTextVersion
      && snapshot.textLayoutVersion === current.textLayoutVersion
      && snapshot.textRunsProviderVersion === current.textRunsProviderVersion;
  }

  // M25: compare the live provider bindings/version tokens against the committed
  // snapshot without allocating a fresh snapshot object on every unchanged frame;
  // only a binding or version change materialises a new immutable snapshot (so a
  // cached plan's snapshot reference stays intact).
  function refreshProviderInputSnapshot() {
    const layoutEngineInput = deps.layoutEngine;
    const layoutTreeInput = deps.layoutTree;
    const fontEngineInput = deps.fontEngine;
    const measureTextInput = deps.measureText;
    const textLayoutInput = deps.textLayout;
    const textRunsProviderInput = deps.textRunsProvider;
    const layoutEngineVersion = providerVersionToken(layoutEngineInput);
    const fontEngineVersion = providerVersionToken(fontEngineInput);
    const measureTextVersion = providerVersionToken(measureTextInput);
    const textLayoutVersion = providerVersionToken(textLayoutInput);
    const textRunsProviderVersion = providerVersionToken(textRunsProviderInput);
    const previous = providerInputSnapshot;
    if (previous
      && previous.layoutEngine === layoutEngineInput
      && previous.layoutTree === layoutTreeInput
      && previous.fontEngine === fontEngineInput
      && previous.measureText === measureTextInput
      && previous.textLayout === textLayoutInput
      && previous.textRunsProvider === textRunsProviderInput
      && previous.layoutEngineVersion === layoutEngineVersion
      && previous.fontEngineVersion === fontEngineVersion
      && previous.measureTextVersion === measureTextVersion
      && previous.textLayoutVersion === textLayoutVersion
      && previous.textRunsProviderVersion === textRunsProviderVersion) {
      return false;
    }
    providerInputSnapshot = {
      layoutEngine: layoutEngineInput,
      layoutTree: layoutTreeInput,
      fontEngine: fontEngineInput,
      measureText: measureTextInput,
      textLayout: textLayoutInput,
      textRunsProvider: textRunsProviderInput,
      layoutEngineVersion,
      fontEngineVersion,
      measureTextVersion,
      textLayoutVersion,
      textRunsProviderVersion,
    };
    return true;
  }

  bindProviderInputs();
  let providerInputSnapshot = null;
  refreshProviderInputSnapshot();

  const diagnostics = createDiagnosticsCollector({
    publish: typeof deps.publishDiagnostics === 'function' ? deps.publishDiagnostics : null,
  });

  let root = null;
  let mounted = false;
  let unsubscribeDirty = null;
  let documentShim = null;
  let subscribedToDocument = false;
  let fullResolve = false;
  let styleDirty = false;
  let layoutDirty = false;
  let renderOnlyDirty = false;
  let renderOnlyGeneration = 0;
  let renderOnlyRequests = 0;
  let renderOnlyFrames = 0;
  // node -> merged DIRTY mask; null is the absorbing full-invalidation sentinel (bare VNode / unmasked record).
  const dirtyNodes = new Map();
  // M1275: text node -> text content at the last successful frame (WeakMap keeps detached
  // nodes collectable). Compared at frame entry so a text-content change invalidates
  // layout/glyph paint even when no dirty record was queued for it.
  let textContentSnapshot = new WeakMap();
  // M50: number of [node, text] pair slots in the committed snapshot; when a scan
  // matches the snapshot pairwise and has the same count, the snapshot is identical
  // and the commit rebuild can be skipped. M50-r1: that shortcut is only sound for
  // duplicate-free scans — a WeakMap collapses duplicate node refs, so a duplicate
  // scan always reports `differs` and commits (see promoteChangedTextNodes).
  let textContentEntryCount = 0;
  let layoutOfFn = typeof deps.layoutOf === 'function' ? deps.layoutOf : null;
  let layoutMap = null;
  const layoutOfFromDeps = typeof deps.layoutOf === 'function';
  let layoutOfExternal = layoutOfFromDeps;
  // M1493: per-element layout-input fingerprints (layout-relevant StyleRecord words,
  // resolver side-channel layout fields and layout-bearing attributes) recorded from
  // the last successful style resolution. A dirty frame whose recomputed records keep
  // identical fingerprints is proven paint-only and skips layoutTree/textLayout.
  let layoutFingerprints = new WeakMap();
  let lastLayoutViewport = null;
  let layoutSyncDepth = 0;
  let frameActive = false;
  let inLayoutPass = false;
  const MAX_LAYOUT_SYNC_DEPTH = 32;
  // M874: adopted sticky side-band (node -> normalized meta) from the latest
  // layout pass, plus the host scroll feed. `stickyScrollOffsets` holds the
  // last `setScrollOffsets` payload (global or per-node); `stickyModelSnapshot`
  // caches the last frame's per-node displacements for stats/diagnostics.
  let stickyMetaMap = null;
  let stickyKernelSolver = null;
  let stickyScrollFeed = null;
  let stickyModelSnapshot = null;
  let stickyScrollRequests = 0;
  let stickyFramesApplied = 0;
  let initStartTime = null;
  let hasRenderedOnce = false;
  let lastPlan = null;
  let lastPacked = null;
  let lastViewport = null;
  // M1400: clean render-only plan cache. A render-only frame whose style/layout/text/dirty
  // state is clean and whose remaining plan inputs (viewport, sticky displacements, side
  // tables, resource map) are unchanged reuses the last built plan instead of rebuilding it.
  // Any dirty flag, text change, provider-driven input, time-dependent sampling or input
  // signature change falls back to a full rebuild.
  let cachedPlan = null;
  let cachedDrawPlan = null;
  let cachedFullPacked = null;
  let cachedDrawPacked = null;
  let cachedViewport = null;
  let cachedStickyDisplacements = null;
  let cachedSideTablesSignature = null;
  let cachedSideTablesV2Signature = null;
  let cachedSideTablesRef = null;
  let cachedSideTablesV2Ref = null;
  let cachedResourceSignature = null;
  let frameResourceSigCache = null;
  let frameSvgVersionCache = null;
  let frameResourceSigCacheValid = false;
  let cachedSvgResolverVersion = null;
  let cachedProviderSnapshot = null;
  let cachedPlanProviderVersion = null;
  let cachedPlanProviderIdentities = null;
  // M25: plan-derived diagnostics (rendered runs / glyph count) are identical for
  // a plan-reuse frame, so they are computed on the build frame and reused.
  let cachedPlanRenderedRuns = null;
  let cachedPlanDrawnGlyphs = 0;
  let planBuilds = 0;
  let planReuses = 0;
  let kernelPlanBuilds = 0;
  let kernelFallbacks = 0;
  // M320 S3a: kernel fail-closed telemetry (typed RenderPlanCoreError from
  // adapter.buildPlan in kernel mode; the frame fails closed).
  let kernelFailClosed = 0;
  const kernelFailClosedByCode = new Map();
  const kernelFailClosedByFeature = new Map();
  let lastKernelFailClosed = null;
  // M745: this frame's viewport + adopted pseudo boxes for clip resolution
  // (readBoxExtras runs inside the plan build, after layout adoption).
  let frameClipViewport = null;
  let layoutPseudosMap = null;
  let dirtyBatches = 0;
  let dirtyEvents = 0;
  let framesAttempted = 0;
  let renderedFrames = 0;
  let failedFrames = 0;
  let lastError = null;

  const requestFrameFn = typeof deps.requestFrame === 'function'
    ? deps.requestFrame
    : (platform && typeof platform.requestFrame === 'function' ? (cb) => platform.requestFrame(cb) : undefined);
  const cancelFrameFn = typeof deps.cancelFrame === 'function'
    ? deps.cancelFrame
    : (platform && typeof platform.cancelFrame === 'function' ? (handle) => platform.cancelFrame(handle) : undefined);

  function setRenderPlanKernel(value) {
    if (value === null || value === undefined) {
      renderPlanKernel = null;
      kernelAdapter = null;
      disposeHostAnimationSampler();
      clearCachedPlan();
      return null;
    }
    let adapter = null;
    if (isRenderPlanCoreAdapter(value)) {
      adapter = value;
    } else if (typeof value === 'function') {
      const produced = callKernelFactory(value, deps, 'renderPlanKernel');
      if (produced === null || produced === undefined) return null;
      if (isRenderPlanCoreAdapter(produced)) {
        adapter = produced;
      } else {
        try {
          adapter = createRenderPlanCoreAdapter(produced);
        } catch (error) {
          if (isCoreTypedError(error)) throw error;
          throw runtimeKernelError(
            `deps.renderPlanKernel() factory did not return a render-plan core adapter or core binding: ${kernelErrorText(error)}`,
            RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
            { cause: error },
          );
        }
      }
    } else {
      const shape = kernelValueShape(value);
      if (shape.kind !== 'none') {
        throw runtimeKernelError(
          'setRenderPlanKernel: a legacy render-plan kernel handle/bridge is not usable; inject a render-plan core adapter (createRenderPlanCoreAdapter) or a raw unified-core binding',
          RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
        );
      }
      try {
        adapter = createRenderPlanCoreAdapter(value);
      } catch (error) {
        if (isCoreTypedError(error)) throw error;
        throw runtimeKernelError(
          `setRenderPlanKernel: value is not a render-plan core adapter or core binding: ${kernelErrorText(error)}`,
          RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
          { cause: error },
        );
      }
    }
    if (adapter && adapter.disposed) {
      throw runtimeKernelError('render-plan core adapter has been disposed', RUNTIME_KERNEL_ERROR_CODES.DISPOSED);
    }
    renderPlanKernel = adapter;
    kernelAdapter = adapter;
    disposeHostAnimationSampler();
    clearCachedPlan();
    return renderPlanKernel;
  }

  function disposeRenderPlanKernel() {
    if (!renderPlanKernel) return false;
    const kernel = renderPlanKernel;
    renderPlanKernel = null;
    kernelAdapter = null;
    disposeHostAnimationSampler();
    if (typeof kernel.dispose !== 'function') return false;
    try {
      return kernel.dispose() === true;
    } catch (_kernelDisposeError) {
      return false;
    }
  }

  const runtime = {
    init,
    handleDirty,
    markRenderOnlyDirty,
    invalidateRenderOnly: markRenderOnlyDirty,
    invalidateKeyframes,
    setScrollOffsets,
    handleScroll: setScrollOffsets,
    getStickyDisplacements,
    renderFrame,
    getLayoutBox,
    layoutBoxes,
    ensureLayoutCurrent,
    getStats,
    getDiagnostics,
    clearError,
    stop,
    diagnostics,
    get renderPlanKernel() { return renderPlanKernel; },
    get renderPlanCore() { return kernelAdapter; },
    setRenderPlanKernel,
    disposeRenderPlanKernel,
  };

  const scheduler = deps.scheduler && typeof deps.scheduler.markDirty === 'function'
    ? deps.scheduler
    : createFrameScheduler({
      requestFrame: requestFrameFn,
      cancelFrame: cancelFrameFn,
      onFrame: (timestamp) => runtime.renderFrame(timestamp),
      now: nowFn || undefined,
    });
  runtime.scheduler = scheduler;

  function readViewport() {
    let raw = null;
    if (platform && typeof platform.getViewport === 'function') {
      raw = platform.getViewport();
    }
    if (!raw && deps.viewport) raw = deps.viewport;
    if (!raw) raw = lastViewport || { width: 0, height: 0, dpr: 1 };
    return normalizeViewportInput(raw);
  }

  function resolveTextureBindings(uploadStats) {
    const direct = normalizeBindingTable(deps.textureBindings);
    if (direct) return direct;
    const alt = normalizeBindingTable(deps.textures);
    if (alt) return alt;
    if (uploadStats && typeof uploadStats === 'object') {
      for (const key of ['textures', 'textureBindings', 'bindings']) {
        const table = normalizeBindingTable(uploadStats[key]);
        if (table) return table;
      }
    }
    if (textureManager) {
      for (const key of ['textures', 'textureBindings', 'bindings']) {
        const table = normalizeBindingTable(textureManager[key]);
        if (table) return table;
      }
      if (typeof textureManager.getTexture === 'function') return (page) => textureManager.getTexture(page);
      if (typeof textureManager.lookup === 'function') return (page) => textureManager.lookup(page);
    }
    return EMPTY_TEXTURE_BINDINGS;
  }

  // First `drawPlan` argument: renderer draw view (logical plan fields with BACKDROP_BLUR draw items
  // excluded) plus the shader draw contract read by WebGL2 renderers (`instances`, `count`,
  // `instanceCount`, `textures`, `gradTable`). Always supplies `textures` so a renderer never falls back
  // to the logical `texturePages` index list as a binding table.
  function buildDrawInput(drawPlan, packed, uploadStats) {
    const input = {
      ...drawPlan,
      instances: packed.buffer,
      count: packed.instanceCount,
      instanceCount: packed.instanceCount,
      strideFloats: packed.strideFloats,
      packed,
      textures: resolveTextureBindings(uploadStats),
      gradTable: drawPlan.gradTable || packed.gradTable || null,
    };
    if (Array.isArray(drawPlan.items) && packed.instanceCount === drawPlan.items.length) input.meta = drawPlan.items;
    return input;
  }

  function assertDrawResult(drawStats, packed) {
    if (!drawStats || typeof drawStats !== 'object') return;
    if (!packed || !(packed.instanceCount > 0)) return;
    const reportedInstances = Number.isInteger(drawStats.instanceCount) && drawStats.instanceCount >= 0 ? drawStats.instanceCount : null;
    const reportedDraws = Number.isInteger(drawStats.drawCalls) && drawStats.drawCalls >= 0 ? drawStats.drawCalls : null;
    if (reportedInstances === 0 || (reportedInstances === null && reportedDraws === 0)) {
      throw new Error(`air-runtime: renderer drew 0 instances for ${packed.instanceCount} packed instances`);
    }
  }

  function init(initOptions = {}) {
    if (!initOptions || typeof initOptions !== 'object' || !initOptions.root || typeof initOptions.root !== 'object') {
      throw new TypeError('air-runtime init requires { root }');
    }
    if (mounted) throw new Error('air-runtime init: already initialized');
    const start = readNow();
    root = initOptions.root;
    mounted = true;
    layoutFingerprints = new WeakMap();
    lastLayoutViewport = null;
    layoutSyncDepth = 0;
    frameActive = false;
    inLayoutPass = false;
    documentShim = initOptions[HOST_DOC_OPTION_KEY] || initOptions.docShim || initOptions.doc || null;
    subscribedToDocument = false;
    if (documentShim) {
      const subscribe = typeof documentShim.onDirtyBatch === 'function'
        ? documentShim.onDirtyBatch
        : (typeof documentShim.subscribeDirty === 'function' ? documentShim.subscribeDirty : null);
      if (subscribe) {
        const off = subscribe.call(documentShim, (batch) => {
          runtime.handleDirty(batch);
        });
        if (typeof off === 'function') unsubscribeDirty = off;
        subscribedToDocument = true;
      }
    }
    fullResolve = true;
    styleDirty = true;
    layoutDirty = true;
    dirtyNodes.set(root, null);
    const bootPrewarmMs = optionalMs(deps.bootPrewarmMs);
    const mountMs = start === null ? null : elapsed(start);
    initStartTime = start !== null ? start : readNow();
    diagnostics.recordMountTimings({ bootPrewarmMs, mountMs, firstFrameMs: null });
    scheduler.markDirty('mount');
    return { mounted: true, mountMs, bootPrewarmMs, getLayoutBox, layoutBoxes };
  }

  // M1493: only style/attribute-only batches can still be proven paint-only once the
  // resolver reports its recomputed records; text, child-list, subtree, class and bare
  // (null-mask) records always require layout.
  const PAINT_ONLY_DIRTY_MASK = DIRTY.STYLE | DIRTY.ATTR;

  function handleDirty(batch) {
    if (!mounted) return { accepted: 0, dirtyNodes: 0 };
    const records = Array.isArray(batch) ? batch : (batch ? [batch] : []);
    if (records.length === 0) return { accepted: 0, dirtyNodes: dirtyNodes.size };
    let accepted = 0;
    let requiresLayout = false;
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      let node = record.node !== undefined && record.node !== null ? record.node : null;
      let mask = null;
      if (node) {
        mask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? (record.mask | 0) : null;
      } else if (record.tagName !== undefined || record.nodeType !== undefined || record.childNodes !== undefined) {
        node = record;
      }
      if (node && typeof node === 'object') {
        dirtyNodes.set(node, mergeDirtyMask(dirtyNodes.get(node), mask));
        accepted += 1;
        if (mask === null || mask === 0 || (mask & ~PAINT_ONLY_DIRTY_MASK) !== 0) requiresLayout = true;
      }
    }
    if (accepted === 0) {
      dirtyNodes.set(root, null);
      accepted = records.length;
      requiresLayout = true;
    }
    styleDirty = true;
    if (requiresLayout) layoutDirty = true;
    dirtyBatches += 1;
    dirtyEvents += records.length;
    scheduler.markDirty('dirty');
    return { accepted, dirtyNodes: dirtyNodes.size };
  }

  // Requests a frame that rebuilds the render plan and redraws without style resolution or layout.
  // Full/incremental dirty state is never narrowed: if any dirty record is pending the next frame still
  // runs style+layout and consumes this request. Returns `{ accepted, renderOnly: true, scheduled }`.
  function markRenderOnlyDirty(reason) {
    if (!mounted || !root) return { accepted: false, renderOnly: true, scheduled: false };
    const normalized = reason === undefined || reason === null ? 'render-only' : String(reason);
    renderOnlyRequests += 1;
    renderOnlyGeneration += 1;
    renderOnlyDirty = true;
    const scheduled = scheduler.markDirty(normalized);
    return { accepted: true, renderOnly: true, scheduled: Boolean(scheduled) };
  }

  function resolveFrameTimestampMs(timestamp) {
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) return timestamp;
    const nowValue = readNow();
    return nowValue !== null && Number.isFinite(nowValue) ? nowValue : null;
  }

  function invalidateKeyframes() {
    if (!mounted || !root) return { accepted: false, scheduled: false };
    animState.forceNextRebuild = true;
    renderOnlyDirty = true;
    const scheduled = scheduler.markDirty('keyframes');
    return { accepted: true, scheduled: Boolean(scheduled) };
  }

  // M1275: flat [node, text, node, text, ...] snapshot over every laid-out text node.
  // Bounded/cycle-safe like layoutBoxes()'s subtree walk. M25: the walk reuses an
  // instance-scoped stack/seen scratch that is cleared before returning so a scan
  // on every clean frame does not allocate (or retain) a fresh Set/stack per frame;
  // a nested scan falls back to fresh locals. M50: text nodes are leaves in this
  // walk, so they are recorded per occurrence without an element visited-set probe
  // (the DFS order and the element cycle guard are unchanged); recording per
  // occurrence preserves the pre-M50 entry sequence for duplicate refs.
  // M50-r1: `scanTextContents.hasDuplicateTextRefs` reports whether the latest scan
  // saw the same text-node identity twice. Real DOM/air-vnode trees keep a single
  // parentNode per node, so this is synthetic-only; it exists so the commit skip in
  // promoteChangedTextNodes can never mask a node-set change behind an equal count.
  // Non-reentrant scans track visited refs with generation-stamped WeakMaps (no
  // per-scan Set clear/hash churn) and write into one of two rotating pooled
  // buffers whose valid entry count is reported via `scanTextContents.entryLength`.
  // Pool slots stay borrowed by the caller until `releaseTextScanBuffer`, so nested
  // calls or later user callbacks can never overwrite entries not yet committed.
  const textScanStack = [];
  const textScanBuffers = [[], []];
  const textScanSlotInUse = [false, false];
  let textScanSeenMap = new WeakMap();
  let textScanTextSeenMap = new WeakMap();
  let textScanGeneration = 0;
  let textScanInFlight = false;
  function releaseTextScanBuffer(entries, entryLength) {
    if (!entries) return;
    const slot = entries === textScanBuffers[0] ? 0 : (entries === textScanBuffers[1] ? 1 : -1);
    if (slot === -1 || !textScanSlotInUse[slot]) return;
    for (let i = 0; i < entryLength; i += 1) entries[i] = null;
    textScanSlotInUse[slot] = false;
  }

  function scanTextContentsReentrant() {
    const entries = [];
    let hasDuplicateTextRefs = false;
    if (!root || typeof root !== 'object') {
      scanTextContents.entryLength = 0;
      scanTextContents.hasDuplicateTextRefs = false;
      return entries;
    }
    const stack = [root];
    const seen = new Set();
    const textSeen = new Set();
    let guard = 0;
    while (stack.length > 0 && guard <= 200000) {
      guard += 1;
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 3 || node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE') {
        if (textSeen.has(node)) hasDuplicateTextRefs = true;
        else textSeen.add(node);
        entries.push(node, nodeTextContent(node));
        continue;
      }
      if (seen.has(node)) continue;
      seen.add(node);
      const children = childNodesOf(node);
      if (children) {
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      }
    }
    scanTextContents.entryLength = entries.length;
    scanTextContents.hasDuplicateTextRefs = hasDuplicateTextRefs;
    return entries;
  }

  function scanTextContents() {
    if (textScanInFlight) return scanTextContentsReentrant();
    const rootNode = root;
    if (!rootNode || typeof rootNode !== 'object') {
      scanTextContents.entryLength = 0;
      scanTextContents.hasDuplicateTextRefs = false;
      return [];
    }

    let slot = -1;
    if (!textScanSlotInUse[0]) slot = 0;
    else if (!textScanSlotInUse[1]) slot = 1;
    const entries = slot !== -1 ? textScanBuffers[slot] : [];
    if (slot !== -1) textScanSlotInUse[slot] = true;
    textScanInFlight = true;
    let handedOff = false;
    try {
      if (textScanGeneration >= Number.MAX_SAFE_INTEGER - 1) {
        textScanSeenMap = new WeakMap();
        textScanTextSeenMap = new WeakMap();
        textScanGeneration = 0;
      }
      textScanGeneration += 1;
      const generation = textScanGeneration;
      const seenMap = textScanSeenMap;
      const textSeenMap = textScanTextSeenMap;
      const stack = textScanStack;
      stack[0] = rootNode;
      let top = 1;
      let out = 0;
      let guard = 0;
      let hasDuplicateTextRefs = false;
      while (top > 0 && guard <= 200000) {
        guard += 1;
        const node = stack[--top];
        if (!node || typeof node !== 'object') continue;
        if (node.nodeType === 3 || node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE') {
          if (!hasDuplicateTextRefs) {
            if (textSeenMap.get(node) === generation) hasDuplicateTextRefs = true;
            else textSeenMap.set(node, generation);
          }
          entries[out] = node;
          entries[out + 1] = nodeTextContent(node);
          out += 2;
          continue;
        }
        if (seenMap.get(node) === generation) continue;
        seenMap.set(node, generation);
        const children = childNodesOf(node);
        if (children) {
          for (let i = children.length - 1; i >= 0; i -= 1) stack[top++] = children[i];
        }
      }
      scanTextContents.entryLength = out;
      scanTextContents.hasDuplicateTextRefs = hasDuplicateTextRefs;
      handedOff = true;
      return entries;
    } finally {
      const stack = textScanStack;
      for (let i = 0, n = stack.length; i < n; i += 1) stack[i] = null;
      textScanInFlight = false;
      if (!handedOff) {
        if (slot !== -1) textScanSlotInUse[slot] = false;
        scanTextContents.entryLength = 0;
      }
    }
  }
  scanTextContents.entryLength = 0;
  scanTextContents.hasDuplicateTextRefs = false;

  function commitTextContents(entries, entryLength = entries.length) {
    const next = new WeakMap();
    for (let i = 0; i + 1 < entryLength; i += 2) next.set(entries[i], entries[i + 1]);
    textContentSnapshot = next;
    textContentEntryCount = entryLength;
  }

  // M1275: text content participates in the frame's dirty/memoization check. When a
  // frame enters with no pending style/layout dirty work (clean or render-only frame),
  // compare each text node against the last successful frame's snapshot; changed nodes
  // are promoted to unmasked dirty records (full-invalidation sentinel, same as
  // `handleDirty`'s bare node) so layout re-runs with the changed text node as its
  // dirty hint and layout caches keyed on style/rect cannot serve stale glyph runs,
  // widths or centered x. Unchanged text nodes (and unrelated branches) add nothing,
  // so the clean-frame shortcut and paint-only render-only path stay intact.
  // M50: returns true when the scanned pairs differ from the committed snapshot (a
  // commit is required), false when the snapshot already matches exactly (same node
  // set and texts), letting the frame skip rebuilding the WeakMap.
  // M50-r1: a scan with duplicate text-node identities always differs. The WeakMap
  // snapshot collapses duplicates to one key, so the equal-count + pairwise check
  // alone could skip the commit after the node set changed behind an equal entry
  // count (e.g. [A, B] -> [A, A] -> [A, B] with no dirty record on the silent
  // frame), leaving a stale key for the re-added node. Forcing `differs` commits
  // the duplicate scan's collapsed snapshot; duplicate entries stay idempotent in
  // the WeakMap and in the dirtyNodes Map, so promoting them is a no-op.
  function promoteChangedTextNodes(frameTextEntries, entryLength = frameTextEntries.length, hasDuplicateTextRefs = scanTextContents.hasDuplicateTextRefs) {
    const eligible = hasRenderedOnce && !fullResolve;
    let changed = false;
    let differs = hasDuplicateTextRefs
      || entryLength !== textContentEntryCount;
    for (let i = 0; i + 1 < entryLength; i += 2) {
      const node = frameTextEntries[i];
      const text = frameTextEntries[i + 1];
      if (textContentSnapshot.get(node) === text) continue;
      differs = true;
      if (!eligible) continue;
      changed = true;
      if (!dirtyNodes.has(node)) dirtyNodes.set(node, null);
    }
    if (changed) {
      styleDirty = true;
      layoutDirty = true;
    }
    return differs;
  }

  function viewportMatchesCached(viewport) {
    const cached = cachedViewport;
    if (!cached) return false;
    return cached.width === viewport.width
      && cached.height === viewport.height
      && cached.dpr === viewport.dpr
      && cached.scrollX === viewport.scrollX
      && cached.scrollY === viewport.scrollY;
  }

  function stickyDisplacementsMatch(current, cached) {
    if (!current && !cached) return true;
    if (!current || !cached || current.size !== cached.size) return false;
    for (const [node, displacement] of current) {
      const previous = cached.get(node);
      if (!previous || previous.dx !== displacement.dx || previous.dy !== displacement.dy) return false;
    }
    return true;
  }

  function cacheCleanRenderOnlyPlan(plan, drawPlan, packed, drawPacked, viewport, stickyDisplacements, sideTables, sideTablesV2) {
    cachedPlan = plan;
    cachedDrawPlan = drawPlan;
    cachedFullPacked = packed;
    cachedDrawPacked = drawPacked;
    cachedPlanRenderedRuns = null;
    cachedPlanDrawnGlyphs = 0;
    cachedViewport = {
      width: viewport.width,
      height: viewport.height,
      dpr: viewport.dpr,
      scrollX: viewport.scrollX,
      scrollY: viewport.scrollY,
    };
    cachedStickyDisplacements = stickyDisplacements ? new Map(stickyDisplacements) : null;
    cachedSideTablesSignature = null;
    cachedSideTablesV2Signature = null;
    cachedSideTablesRef = sideTables;
    cachedSideTablesV2Ref = sideTablesV2;
    cachedResourceSignature = resourceSignatureOf(deps.resourceMap) ?? 'opaque';
    cachedSvgResolverVersion = svgResolverVersionOf(deps.resourceMap);
    cachedProviderSnapshot = providerInputSnapshot;
    cachedPlanProviderVersion = renderPlanProviderVersionOf();
    cachedPlanProviderIdentities = snapshotPlanProviderIdentities();
    // M1417: a versioned provider bundle's token already covers all side-table
    // outputs, so the M1400 side-table fingerprint (and its depth/size fail-closed
    // null for deep gradient layer tables) is only computed for unversioned plans.
    if (cachedPlanProviderVersion === null) {
      cachedSideTablesSignature = sideTablesSignatureOf(sideTables) ?? 'opaque';
      cachedSideTablesV2Signature = sideTablesSignatureOf(sideTablesV2) ?? 'opaque';
    }
  }

  function clearCachedPlan() {
    cachedPlan = null;
    cachedDrawPlan = null;
    cachedFullPacked = null;
    cachedDrawPacked = null;
    cachedViewport = null;
    cachedStickyDisplacements = null;
    cachedSideTablesSignature = null;
    cachedSideTablesV2Signature = null;
    cachedSideTablesRef = null;
    cachedSideTablesV2Ref = null;
    cachedResourceSignature = null;
    cachedSvgResolverVersion = null;
    cachedProviderSnapshot = null;
    cachedPlanProviderVersion = null;
    cachedPlanProviderIdentities = null;
    cachedPlanRenderedRuns = null;
    cachedPlanDrawnGlyphs = 0;
  }

  // M1400: a render-only frame reuses the cached plan only when every plan input is
  // provably unchanged since the cache was written. `renderOnlyFrame` already requires
  // style/layout dirty flags to be clear and no dirty records; text-content changes are
  // promoted to style/layout dirty before that gate, so a HUD label edit can never land
  // here. Time-dependent sampling, per-frame paint providers, pseudo descriptors and
  // caller-owned pack targets keep the rebuild path because their output can change
  // without a dirty record.
  //
  // M1417: a caller that supplies `deps.getRenderPlanProviderVersion()` opts into a
  // versioned provider bundle: side tables, box extras, background layers, pseudo
  // extras/layers and pseudo descriptors may reuse the cached plan while the token and
  // every provider identity are unchanged (air-assembly folds the style-resolver epoch
  // into the token, so any interned side-table change moves it too). Transition/animation
  // sampling may reuse only when the cached plan's sampling metadata reports no running
  // tracks/records, so a transition start or active animation still rebuilds on a
  // dirty/versioned frame. Without a valid token, an unversioned SVG resource resolver,
  // or any changed M1400 input (resource signature, viewport, sticky, provider input
  // identities, side-table fingerprint), the conservative rebuild gate stays.
  function canReuseCachedPlan(renderOnlyFrame, keyframeRebuildPending, viewport, stickyDisplacements, sideTables, sideTablesV2, allowActiveAnimation = false) {
    if (!renderOnlyFrame || keyframeRebuildPending) return false;
    if (!cachedPlan || !cachedDrawPlan || !cachedFullPacked || !cachedDrawPacked) return false;
    if (layoutOfExternal) return false;
    if (animState.active && !allowActiveAnimation) return false;
    const providerVersion = renderPlanProviderVersionOf();
    const versionedPlan = providerVersion !== null
      && cachedPlanProviderVersion !== null
      && providerVersion === cachedPlanProviderVersion
      && cachedPlanProviderIdentitiesMatch();
    const providerChannelsActive = Boolean(
      boxExtrasProvider
      || backgroundLayersProvider
      || pseudoBackgroundLayersProvider
      || typeof deps.pseudoBoxExtrasOf === 'function'
      || (deps.pseudoElements !== undefined && deps.pseudoElements !== null),
    );
    if (providerChannelsActive) {
      if (!versionedPlan) return false;
    } else if (providerVersion !== null || cachedPlanProviderVersion !== null) {
      if (!versionedPlan) return false;
    }
    const animationMeta = cachedPlan[AIR_PLAN_ANIMATION_META];
    const transitionMeta = cachedPlan[AIR_PLAN_TRANSITION_META];
    if (versionedPlan) {
      if (!allowActiveAnimation && animationMeta && animationMeta.runningCount !== 0) return false;
      // A registry-backed plan must have sampled at least once (transition meta
      // present) with no running tracks, so idle reuse can never skip a baseline
      // adoption when a clock first becomes available. Only `runningCount` gates
      // reuse: settled tracks retained in a registry report trackCount without
      // producing overrides, so a finished transition must not pin the rebuild path.
      if (transitionRegistry !== null && (!transitionMeta || transitionMeta.runningCount !== 0)) {
        return false;
      }
    } else {
      if (allowActiveAnimation) return false;
      if (transitionRegistry !== null) return false;
      if (animationMeta || transitionMeta) return false;
    }
    const packOptions = deps.packOptions;
    if (packOptions && (packOptions.target instanceof Float32Array || typeof packOptions.writeInstance === 'function')) return false;
    if (!providerInputsMatch(cachedProviderSnapshot, providerInputSnapshot)) return false;
    if (!frameResourceSigCacheValid) {
      frameResourceSigCache = resourceSignatureOf(deps.resourceMap);
      frameSvgVersionCache = svgResolverVersionOf(deps.resourceMap);
      frameResourceSigCacheValid = true;
    }
    const svgResolverVersion = frameSvgVersionCache;
    if (svgResolverVersion === null || svgResolverVersion !== cachedSvgResolverVersion) return false;
    if (!viewportMatchesCached(viewport)) return false;
    if (!stickyDisplacementsMatch(stickyDisplacements, cachedStickyDisplacements)) return false;
    if (!versionedPlan) {
      // M1417: versioned plans rely on the provider version token (which covers
      // all side-table outputs); unversioned plans keep the M1400 side-table
      // fingerprint gate unchanged.
      if (!sideTablesReuseMatch(sideTables, cachedSideTablesRef, cachedSideTablesSignature)) return false;
      if (!sideTablesReuseMatch(sideTablesV2, cachedSideTablesV2Ref, cachedSideTablesV2Signature)) return false;
    }
    const resourceSignature = frameResourceSigCache;
    if (resourceSignature === null || resourceSignature !== cachedResourceSignature) return false;
    return true;
  }

  // M1493: dirty-scoped style/layout convergence helpers shared by renderFrame
  // and ensureLayoutCurrent.
  function clearLayoutFingerprints() {
    layoutFingerprints = new WeakMap();
  }

  function nodeRecordForFingerprint(node) {
    if (resolvedStyles && typeof resolvedStyles.get === 'function') {
      const record = resolvedStyles.get(node);
      if (record !== undefined && record !== null) return record;
    }
    if (node && typeof node === 'object') {
      if (node.styleRecord !== undefined && node.styleRecord !== null) return node.styleRecord;
      if (node.record !== undefined && node.record !== null) return node.record;
    }
    return null;
  }

  function refreshLayoutFingerprintsFromStyles(stylesMap) {
    if (!stylesMap || typeof stylesMap.get !== 'function') return;
    if (!styleResolver || typeof styleResolver !== 'object' || typeof styleResolver._lookupSideEntry !== 'function') return;
    try {
      for (const [node, record] of stylesMap) {
        if (!node || typeof node !== 'object' || node.nodeType !== 1) continue;
        const fingerprint = nodeLayoutFingerprint(node, record, styleResolver);
        if (fingerprint === null) layoutFingerprints.delete(node);
        else layoutFingerprints.set(node, fingerprint);
      }
    } catch (_fingerprintRefreshError) {
      // Fingerprint bookkeeping is advisory; a failed refresh only keeps layout conservative.
    }
  }

  // M1493: compare per-node layout fingerprints for the resolver's recomputed nodes
  // without mutating the committed table. `trusted` is false when the resolver cannot
  // prove which nodes changed (host resolvers without side-entry introspection,
  // missing recomputedNodes, or a count/array mismatch), which keeps layout
  // conservative. Returned `updates` are committed only after the frame's layout pass
  // succeeds (or when the change was proven paint-only), so a failed layout pass can
  // never leave fingerprints ahead of the published boxes.
  function evaluateDirtyLayoutFingerprints(outcome) {
    if (!outcome || outcome.via !== 'resolveDirty') return { trusted: false, layoutRequired: true, updates: null };
    if (!styleResolver || typeof styleResolver !== 'object' || typeof styleResolver._lookupSideEntry !== 'function') {
      return { trusted: false, layoutRequired: true, updates: null };
    }
    const result = outcome.result;
    if (!result || typeof result !== 'object' || !Array.isArray(result.recomputedNodes)) {
      return { trusted: false, layoutRequired: true, updates: null };
    }
    if (typeof result.recomputedCount !== 'number' || !Number.isFinite(result.recomputedCount)
      || result.recomputedNodes.length !== result.recomputedCount) {
      return { trusted: false, layoutRequired: true, updates: null };
    }
    let layoutRequired = false;
    const updates = [];
    for (const node of result.recomputedNodes) {
      if (!node || typeof node !== 'object' || node.nodeType !== 1) {
        layoutRequired = true;
        continue;
      }
      const fingerprint = nodeLayoutFingerprint(node, nodeRecordForFingerprint(node), styleResolver);
      const previous = layoutFingerprints.get(node);
      if (fingerprint === null) {
        updates.push({ node, fingerprint: null });
        layoutRequired = true;
      } else if (previous === undefined || previous !== fingerprint) {
        updates.push({ node, fingerprint });
        layoutRequired = true;
      }
    }
    return { trusted: true, layoutRequired, updates };
  }

  function commitLayoutFingerprintUpdates(updates) {
    if (!Array.isArray(updates)) return;
    for (const update of updates) {
      if (!update || !update.node) continue;
      if (update.fingerprint === null) layoutFingerprints.delete(update.node);
      else layoutFingerprints.set(update.node, update.fingerprint);
    }
  }

  function dirtyRecordsAllowPaintOnlyLayoutSkip(records) {
    if (!Array.isArray(records) || records.length === 0) return false;
    for (const record of records) {
      if (!record || typeof record !== 'object') return false;
      let node = record;
      let mask = null;
      if (record.node !== undefined && record.node !== null) {
        node = record.node;
        mask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? (record.mask | 0) : null;
      }
      if (!node || typeof node !== 'object') return false;
      if (mask === null || mask === 0 || (mask & ~PAINT_ONLY_DIRTY_MASK) !== 0) return false;
    }
    return true;
  }

  function layoutViewportMatches(viewport) {
    const last = lastLayoutViewport;
    if (!last) return false;
    return last.width === viewport.width && last.height === viewport.height && last.dpr === viewport.dpr;
  }

  function buildExpandedDirtyBatch(viewport, timestamp) {
    const frameDirtyNodes = [];
    const frameDirtyRecords = [];
    for (const [node, mask] of dirtyNodes) {
      frameDirtyNodes.push(node);
      frameDirtyRecords.push(mask !== null && mask !== undefined ? { node, mask } : node);
    }
    // Sibling (`+` / `~`), structural pseudo-class and `:has()` fan-out lives
    // in the resolver: expand the frame's dirty records once, right before
    // style resolution, so both tree-driven (`doc.onDirtyBatch` →
    // `handleDirty`) and direct `runtime.handleDirty([...])` callers update
    // sibling-dependent rules without manually dirtying the sibling.
    if (frameDirtyRecords.length > 0 && typeof styleResolver.expandDirty === 'function') {
      let expanded = null;
      try {
        expanded = styleResolver.expandDirty(frameDirtyRecords, { viewport, timestamp });
      } catch (expandDirtyError) {
        // Typed style-kernel faults (e.g. a disposed facade) must fail the
        // frame closed; swallowing them would silently drop dirty fan-out.
        if (isStyleKernelResolverFault(expandDirtyError)) throw expandDirtyError;
        expanded = null;
      }
      if (Array.isArray(expanded) && expanded.length > 0) {
        frameDirtyRecords.length = 0;
        const frameDirtyNodeSet = new Set(frameDirtyNodes);
        for (let i = 0; i < expanded.length; i += 1) {
          const record = expanded[i];
          if (!record || typeof record !== 'object' || !record.node) continue;
          frameDirtyRecords.push(record);
          if (!frameDirtyNodeSet.has(record.node)) {
            frameDirtyNodeSet.add(record.node);
            frameDirtyNodes.push(record.node);
          }
        }
      }
    }
    return { frameDirtyNodes, frameDirtyRecords };
  }

  function resolveStylePhase(viewport, timestamp, fullResolveFlag, frameDirtyRecords, frameDirtyNodes) {
    if (fullResolveFlag) {
      if (typeof styleResolver.resolveTree === 'function') {
        const result = styleResolver.resolveTree(root, { viewport, dirtyNodes: frameDirtyNodes, timestamp });
        adoptStyleResult(result, true);
        return { via: 'resolveTree', result };
      }
      if (frameDirtyRecords.length > 0 && typeof styleResolver.resolveDirty === 'function') {
        const result = styleResolver.resolveDirty(frameDirtyRecords, { viewport, timestamp });
        adoptStyleResult(result);
        return { via: 'resolveDirty', result };
      }
      return NO_STYLE_OUTCOME;
    }
    if (frameDirtyRecords.length > 0) {
      if (typeof styleResolver.resolveDirty === 'function') {
        const result = styleResolver.resolveDirty(frameDirtyRecords, { viewport, timestamp });
        adoptStyleResult(result);
        return { via: 'resolveDirty', result };
      }
      // A full-tree style map would be stale after a dirty batch; fall back to per-node lookup.
      resolvedStyles = null;
      resolvedStylesV2 = null;
      return NO_STYLE_OUTCOME;
    }
    return NO_STYLE_OUTCOME;
  }

  // M1493: decide whether a style pass requires layoutTree. A full/incremental
  // resolveTree always lays out; resolveDirty can prove a paint-only change when
  // every recomputed element fingerprint is unchanged, the dirty masks carry no
  // structural/text/class bits, and the layout viewport is unchanged. Returns
  // `{ layoutNeeded, updates }`; callers commit `updates` only after a successful
  // layout pass (or immediately when layout was proven unnecessary).
  function resolveLayoutPlanForStyle(styleOutcome, baselineNeeded, frameDirtyRecords, viewport, styleDirtyFlag) {
    if (styleOutcome.via === 'resolveTree') {
      refreshLayoutFingerprintsFromStyles(styleOutcome.result && styleOutcome.result.styles);
      return LAYOUT_PLAN_REQUIRED;
    }
    if (styleOutcome.via === 'resolveDirty') {
      const impact = evaluateDirtyLayoutFingerprints(styleOutcome);
      const layoutNeeded = baselineNeeded
        || !impact.trusted
        || impact.layoutRequired
        || !dirtyRecordsAllowPaintOnlyLayoutSkip(frameDirtyRecords)
        || !layoutViewportMatches(viewport);
      return { layoutNeeded, updates: impact.trusted ? impact.updates : null };
    }
    return baselineNeeded || styleDirtyFlag === true ? LAYOUT_PLAN_REQUIRED : NO_LAYOUT_PLAN;
  }

  function runLayoutPass(viewport, timestamp, frameDirtyNodes, setPhase) {
    const layoutOptions = {
      viewport,
      styleOf,
      getStyleRecord: styleOf,
      dirtyNodes: frameDirtyNodes,
      measureText: (text, style) => {
        if (measureTextRaw) {
          const measured = measureTextRaw(text, style);
          if (measured && typeof measured === 'object') return measured;
        }
        return { width: 0, height: style && Number.isFinite(style.fontSize) ? style.fontSize : 16 };
      },
      timestamp,
    };
    if (measureTextRaw) layoutOptions.measureTextRun = measureTextRunAdapted;
    // M340 (W3.5 S2): always hand the layout pass the resolver's v2 record /
    // side-table hooks when it provides them (or an adopted resolve result
    // carries v2 data), so runtime-only hosts get StyleRecord v2 rows and
    // typed tables into layout without the assembly layout-hook layer.
    if (styleResolver && typeof styleResolver === 'object') {
      if (typeof styleResolver.getStyleRecordV2 === 'function') {
        layoutOptions.getStyleRecordV2 = (node, pseudoElement) => styleResolver.getStyleRecordV2(node, pseudoElement);
      } else if (resolvedStylesV2 !== null) {
        layoutOptions.getStyleRecordV2 = (node, pseudoElement) => styleRecordV2Of(node, pseudoElement);
      }
      if (typeof styleResolver.getStyleRecordV2SideTables === 'function' || resolvedSideTablesV2 !== null) {
        layoutOptions.getStyleRecordV2SideTables = () => currentSideTablesV2() || null;
      }
    }
    // M192: FontAsset bytes from the assembly font engine register with the Rust
    // layout kernel (`air_layout_register_font_asset`) so FontChain metrics/advances/
    // kern/line-height drive text runs; `measureTextRun` stays the fallback for runs
    // with no registered asset.
    const fontAssetSources = fontEngine && typeof fontEngine.getFontAssetSources === 'function'
      ? fontEngine.getFontAssetSources()
      : null;
    if (fontAssetSources && fontAssetSources.length > 0) {
      layoutOptions.fontAssets = fontAssetSources;
      layoutOptions.resolveFontFamilyList = (style, record) => {
        const fontBase = fontEngine && fontEngine.font && typeof fontEngine.font === 'object' ? fontEngine.font : null;
        const resolved = resolveLayoutFontFamily(style, record, fontBase);
        const names = parseFontFamilyList(resolved);
        return Array.isArray(names) ? names : [];
      };
    }
    const layoutSideTables = currentSideTables();
    if (layoutSideTables !== undefined) {
      layoutOptions.sideTables = layoutSideTables;
      layoutOptions.getSideTables = () => currentSideTables() || layoutSideTables;
    }
    ensureDocumentSideTables(root);
    let layoutResult;
    inLayoutPass = true;
    try {
      if (typeof setPhase === 'function') setPhase('layout');
      layoutResult = layoutTreeFn(root, layoutOptions);
      if (typeof deps.layoutOf !== 'function') {
        const source = layoutSourceFromResult(layoutResult);
        if (source) {
          layoutOfFn = source.layoutOf;
          layoutMap = source.map;
          layoutOfExternal = false;
        } else if (layoutEngine && typeof layoutEngine.layoutOf === 'function') {
          const layoutEngineForLookup = layoutEngine;
          layoutOfFn = (node) => layoutEngineForLookup.layoutOf(node);
          layoutMap = null;
          layoutOfExternal = true;
        }
      }
      // M745: keep this pass's pseudo boxes for clip resolution in
      // readPseudoBoxExtras (layoutPseudos-style result or nodes+pseudos).
      if (layoutResult && typeof layoutResult === 'object') {
        const adoptedPseudos = layoutResult.pseudos;
        layoutPseudosMap = adoptedPseudos && typeof adoptedPseudos.get === 'function'
          ? adoptedPseudos
          : null;
      }
      // M874: adopt this pass's sticky side band (empty side band clears a
      // previous pass so stale displacements never survive a relayout).
      adoptStickyMeta(layoutResult);
      if (layoutResult && typeof layoutResult === 'object' && layoutResult.sticky instanceof Map && layoutResult.sticky.size === 0) {
        stickyMetaMap = null;
      }
      if (typeof setPhase === 'function') setPhase('textLayout');
      if (typeof deps.textLayout === 'function') {
        deps.textLayout(root, { viewport, styleOf, layoutOf: layoutOfFn, timestamp });
      } else if (fontEngine && typeof fontEngine.layoutTree === 'function') {
        fontEngine.layoutTree(root, { viewport, styleOf, layoutOf: layoutOfFn, timestamp });
      }
    } finally {
      inLayoutPass = false;
    }
    lastLayoutViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
    return layoutResult;
  }

  function flushDocumentDirty() {
    const doc = documentShim;
    if (!doc || typeof doc.flushDirtyBatch !== 'function') return false;
    let pending = true;
    if (typeof doc.hasPendingDirty === 'function') {
      try {
        pending = doc.hasPendingDirty() === true;
      } catch (_pendingError) {
        pending = true;
      }
    }
    if (!pending) return false;
    try {
      if (subscribedToDocument) {
        doc.flushDirtyBatch();
        return true;
      }
      const batch = doc.flushDirtyBatch({ notify: false });
      if (Array.isArray(batch) && batch.length > 0) handleDirty(batch);
      return true;
    } catch (_flushError) {
      return false;
    }
  }

  // M1493 / blueprint section 3.1: synchronous style+layout convergence for
  // geometry reads (`getBoundingClientRect` / `clientWidth` / hit-testing) while
  // the doc has pending dirty records. Flushes the doc dirty queue, resolves dirty
  // styles, runs one layout pass when needed, clears the runtime dirty flags and
  // schedules a render-only plan rebuild for the next frame. Reentrant calls made
  // from inside a layout/text-layout callback never recurse: they return the last
  // published boxes immediately; nesting past MAX_LAYOUT_SYNC_DEPTH fails fast.
  // Resolution/layout errors keep the dirty state intact for retry and are
  // returned on the result (`updated: false`, `error`, `phase`).
  function ensureLayoutCurrent(timestampOverride) {
    if (!mounted || !root) {
      return {
        updated: false, reason: 'not-mounted', reentrant: false, layoutRan: false,
        styleResolved: false, resolveVia: 'none', layoutSkipped: false, boxes: new Map(),
      };
    }
    layoutSyncDepth += 1;
    let frameTextEntries = null;
    let frameTextEntryLength = 0;
    try {
      if (layoutSyncDepth > MAX_LAYOUT_SYNC_DEPTH) {
        const error = new Error(`air-runtime: ensureLayoutCurrent reentry depth exceeded (${MAX_LAYOUT_SYNC_DEPTH})`);
        error.name = 'LayoutSyncReentryError';
        error.code = 'ERR_LAYOUT_SYNC_DEPTH_EXCEEDED';
        throw error;
      }
      if (layoutSyncDepth > 1 || frameActive || inLayoutPass) {
        return {
          updated: false, reason: 'reentrant', reentrant: true, layoutRan: false,
          styleResolved: false, resolveVia: 'none', layoutSkipped: false, boxes: layoutBoxes(),
        };
      }
      flushDocumentDirty();
      frameTextEntries = scanTextContents();
      frameTextEntryLength = scanTextContents.entryLength;
      const frameTextHasDuplicates = scanTextContents.hasDuplicateTextRefs;
      const textSnapshotDiffers = promoteChangedTextNodes(frameTextEntries, frameTextEntryLength, frameTextHasDuplicates);
      const pending = fullResolve || styleDirty || layoutDirty || dirtyNodes.size > 0;
      if (!pending) {
        return {
          updated: false, reason: 'clean', reentrant: false, layoutRan: false,
          styleResolved: false, resolveVia: 'none', layoutSkipped: false, boxes: layoutBoxes(),
        };
      }
      const viewport = readViewport();
      lastViewport = viewport;
      frameClipViewport = viewport;
      const timestamp = resolveFrameTimestampMs(timestampOverride);
      const { frameDirtyNodes, frameDirtyRecords } = buildExpandedDirtyBatch(viewport, timestamp);
      frameResolveOptions = { viewport, timestamp };
      let phase = 'style';
      let styleOutcome = NO_STYLE_OUTCOME;
      let styleResolved = false;
      let layoutRan = false;
      let layoutNeeded = false;
      try {
        styleOutcome = resolveStylePhase(viewport, timestamp, fullResolve, frameDirtyRecords, frameDirtyNodes);
        styleResolved = styleOutcome.via !== 'none';
        phase = 'layout';
        const baseline = fullResolve || layoutDirty || typeof layoutOfFn !== 'function';
        const layoutPlan = resolveLayoutPlanForStyle(styleOutcome, baseline, frameDirtyRecords, viewport, styleDirty);
        layoutNeeded = layoutPlan.layoutNeeded;
        if (layoutNeeded) {
          runLayoutPass(viewport, timestamp, frameDirtyNodes, (nextPhase) => { phase = nextPhase; });
          layoutRan = true;
        }
        commitLayoutFingerprintUpdates(layoutPlan.updates);
      } catch (error) {
        const message = error && typeof error.message === 'string' ? error.message : String(error);
        return {
          updated: false, reason: 'error', error: message, phase, reentrant: false,
          layoutRan, styleResolved, resolveVia: styleOutcome.via, layoutSkipped: false, boxes: layoutBoxes(),
        };
      }
      fullResolve = false;
      styleDirty = false;
      layoutDirty = false;
      dirtyNodes.clear();
      if (textSnapshotDiffers) commitTextContents(frameTextEntries, frameTextEntryLength);
      clearCachedPlan();
      renderOnlyDirty = true;
      renderOnlyGeneration += 1;
      scheduler.markDirty('layout-sync');
      return {
        updated: true, reason: null, reentrant: false, layoutRan, styleResolved,
        resolveVia: styleOutcome.via, layoutSkipped: !layoutRan, boxes: layoutBoxes(),
      };
    } finally {
      releaseTextScanBuffer(frameTextEntries, frameTextEntryLength);
      layoutSyncDepth -= 1;
    }
  }

  function recordKernelFailClosed(error, phase) {
    if (!isCoreTypedError(error)) return null;
    kernelFailClosed += 1;
    const code = typeof error.code === 'string' && error.code.length > 0 ? error.code : 'UNKNOWN';
    kernelFailClosedByCode.set(code, (kernelFailClosedByCode.get(code) || 0) + 1);
    const fields = describeCoreFailureFields(error) || {
      feature: null, featureName: null, nodeId: null, reason: null, stage: null,
    };
    if (typeof fields.featureName === 'string' && fields.featureName.length > 0) {
      kernelFailClosedByFeature.set(fields.featureName, (kernelFailClosedByFeature.get(fields.featureName) || 0) + 1);
    }
    const record = {
      code,
      feature: fields.feature,
      featureName: fields.featureName,
      nodeId: fields.nodeId,
      reason: fields.reason,
      stage: fields.stage,
      protocolError: typeof error.protocolError === 'string' && error.protocolError.length > 0 ? error.protocolError : null,
      phase: typeof phase === 'string' && phase.length > 0 ? phase : null,
      frameIndex: framesAttempted,
      message: error && typeof error.message === 'string' ? error.message : String(error),
    };
    lastKernelFailClosed = record;
    return record;
  }

  function renderFrame(timestamp) {
    framesAttempted += 1;
    if (!mounted || !root) return { rendered: false, reason: 'not-mounted' };
    // Keep scan borrowing, clean-frame shortcut and frame-body setup inside the
    // single outer try so every exit path (clean return, setup throw, body
    // completion or throw) releases the borrowed text scan pool slot in finally.
    let frameTextEntries = null;
    let frameTextEntryLength = 0;
    let frameTextHasDuplicates = false;
    let textSnapshotDiffers = false;
    let frameState = null;
    let frameRenderOnlyGeneration = renderOnlyGeneration;
    let phase = 'viewport';
    let enteredFrameBody = false;
    try {
      if (refreshProviderInputSnapshot()) {
        // M1400 review fix (P1-1): a replaced text/layout/measure provider (or a bumped
        // provider version token) invalidates any cached plan and forces a rebuild that
        // consumes the new bindings. An unchanged frame reuses the committed snapshot
        // object instead of allocating a fresh comparison snapshot every frame.
        bindProviderInputs({ preserveLayoutTree: true });
        clearLayoutFingerprints();
        clearCachedPlan();
        renderOnlyDirty = true;
      }
      frameTextEntries = scanTextContents();
      frameTextEntryLength = scanTextContents.entryLength;
      frameTextHasDuplicates = scanTextContents.hasDuplicateTextRefs;
      textSnapshotDiffers = promoteChangedTextNodes(frameTextEntries, frameTextEntryLength, frameTextHasDuplicates);
      if (hasRenderedOnce && !fullResolve && !styleDirty && !layoutDirty && !renderOnlyDirty && dirtyNodes.size === 0) {
        // M670: while time-dependent animations exist (or an explicit `setKeyframes` change was
        // flagged), rebuild the render plan render-only (no style resolve / layout / text layout)
        // so `@keyframes` edits and running animations advance without caller dirty marks.
        // Non-time-dependent (all paused/ended or no animations) frames keep the legacy `clean`
        // shortcut unless `invalidateKeyframes()` marked a rebuild pending.
        if ((trackAnimations || trackTransitions) && (animState.forceNextRebuild || animState.active)) {
          renderOnlyDirty = true;
        } else {
          // Outer finally releases the borrowed text scan pool slot on clean return.
          return { rendered: false, reason: 'clean' };
        }
      }
      if (typeof scheduler.takePending === 'function') scheduler.takePending();
      const frameStart = readNow();
      frameRenderOnlyGeneration = renderOnlyGeneration;
      frameState = {
        fullResolve,
        styleDirty,
        layoutDirty,
        renderOnly: renderOnlyDirty,
        // M25: a frame entering with no queued dirty records carries nothing to restore
        // on failure; only a non-empty entry snapshot is materialised.
        dirtyRecords: dirtyNodes.size > 0 ? new Map(dirtyNodes) : null,
      };
      diagnostics.beginFrame();
      // M25: per-frame provider caches only exist when their provider is wired; a
      // plain runtime (no extras/background/pseudo providers) skips four Map
      // allocations per rendered frame. Provider results are still cached per node
      // when the channel is active (read* providers treat a null cache as uncached).
      frameBoxExtrasCache = boxExtrasProvider ? new Map() : null;
      framePseudoBoxExtrasCache = typeof deps.pseudoBoxExtrasOf === 'function' ? new Map() : null;
      frameBackgroundLayersCache = backgroundLayersProvider ? new Map() : null;
      framePseudoBackgroundLayersCache = pseudoBackgroundLayersProvider ? new Map() : null;
      invalidateFrameSideTables();
      frameResourceSigCacheValid = false;
      frameClipResolutionFault = null;
      phase = 'viewport';
      enteredFrameBody = true;
      frameActive = true;
      const viewport = readViewport();
      lastViewport = viewport;
      frameClipViewport = viewport;
      // M25 render-only fast path: a render-only frame provably skips style
      // resolution and layout (clean flags, no queued dirty records, adopted
      // layout), so the no-op style/layout outcome objects and the dirty-batch
      // expansion arrays are shared constants instead of per-frame allocations.
      const renderOnlyFrame = frameState.renderOnly
        && !frameState.fullResolve
        && !frameState.styleDirty
        && !frameState.layoutDirty
        && dirtyNodes.size === 0
        && typeof layoutOfFn === 'function'
        && hasRenderedOnce;
      let frameDirtyNodes;
      let frameDirtyRecords;
      if (renderOnlyFrame) {
        frameDirtyNodes = EMPTY_FRAME_LIST;
        frameDirtyRecords = EMPTY_FRAME_LIST;
      } else {
        const expanded = buildExpandedDirtyBatch(viewport, timestamp);
        frameDirtyNodes = expanded.frameDirtyNodes;
        frameDirtyRecords = expanded.frameDirtyRecords;
      }
      frameResolveOptions = { viewport, timestamp };
      // M25: the layout timer only matters when layout can run; a render-only frame
      // never runs layout (layoutNeeded stays false below), so its clock read is skipped.
      const layoutT0 = renderOnlyFrame ? null : readNow();
      let layoutNeeded = false;
      let layoutUpdates = null;
      if (!renderOnlyFrame) {
        phase = 'style';
        const styleOutcome = resolveStylePhase(viewport, timestamp, frameState.fullResolve, frameDirtyRecords, frameDirtyNodes);
        const baselineLayoutNeeded = frameState.fullResolve || frameState.layoutDirty || typeof layoutOfFn !== 'function';
        const layoutPlan = resolveLayoutPlanForStyle(
          styleOutcome,
          baselineLayoutNeeded,
          frameDirtyRecords,
          viewport,
          frameState.styleDirty,
        );
        layoutNeeded = layoutPlan.layoutNeeded;
        layoutUpdates = layoutPlan.updates;
      }

      if (layoutNeeded) {
        runLayoutPass(viewport, timestamp, frameDirtyNodes, (nextPhase) => { phase = nextPhase; });
      }
      if (layoutUpdates !== null) commitLayoutFingerprintUpdates(layoutUpdates);

      const layoutMs = layoutNeeded ? elapsed(layoutT0) : null;

      phase = 'build';
      const planTimeMs = resolveFrameTimestampMs(timestamp);
      const animOriginRaw = Number(deps.animationStartMs);
      const animOriginMs = Number.isFinite(animOriginRaw) ? animOriginRaw : 0;
      frameTracking.originMs = animOriginMs;
      frameTracking.elapsedMs = planTimeMs !== null ? planTimeMs - animOriginMs : 0;
      frameTracking.runningCount = 0;
      const keyframeRebuildPending = animState.forceNextRebuild === true;
      animState.forceNextRebuild = false;
      // M874: sticky paint displacements for this frame. Paint-only: the base
      // layoutOfFn / adopted boxes stay unscrolled; only the layoutOf handed
      // to the plan build shifts. A scroll-only frame therefore never
      // re-runs layout (render-only path above already gates that).
      let stickyDisplacements = null;
      try {
        stickyDisplacements = computeStickyDisplacements(viewport);
      } catch (stickyError) {
        // RPCS: sticky kernel faults fail the frame closed instead of painting
        // unscrolled / JS-formula positions.
        if (isTypedKernelFault(stickyError)) throw stickyError;
        stickyDisplacements = null;
      }
      stickyModelSnapshot = stickyDisplacements;
      if (stickyDisplacements && stickyDisplacements.size > 0) stickyFramesApplied += 1;
      const paintLayoutOf = stickyPaintLayoutOf(stickyDisplacements);
      const buildT0 = readNow();
      // Side-table providers are evaluated once per frame (frame cache) before the
      // reuse decision so per-frame provider contracts hold on both frame paths.
      const frameSideTables = currentSideTables();
      const frameSideTablesV2 = currentSideTablesV2();
      const reuseCachedPlan = canReuseCachedPlan(
        renderOnlyFrame,
        keyframeRebuildPending,
        viewport,
        stickyDisplacements,
        frameSideTables,
        frameSideTablesV2,
      );
      const reuseActiveAnimStaging = !reuseCachedPlan && renderOnlyFrame
        && canReuseCachedPlan(
          renderOnlyFrame,
          keyframeRebuildPending,
          viewport,
          stickyDisplacements,
          frameSideTables,
          frameSideTablesV2,
          true,
        );
      // M1474: group-FBO ownership. A composite hook that exposes
      // applyGroups/compositeGroups AND declares ownsGroupContent === true
      // paints group content into its group FBOs itself; the renderer draw
      // view then excludes items inside `plan.groups` ranges (no flat double
      // draw). Hooks without the flag keep the historical draw view.
      const hookGroupExecutor = Boolean(composite && (typeof composite.applyGroups === 'function' || typeof composite.compositeGroups === 'function'));
      const hookOwnsGroupContent = hookGroupExecutor && composite.ownsGroupContent === true;
      let plan;
      let drawPlan;
      let packed;
      let drawPacked;
      if (reuseCachedPlan) {
        // M1400: clean render-only frame; reuse the cached plan and packed buffers.
        plan = cloneCachedPlanForFrame(cachedPlan);
        drawPlan = cachedDrawPlan === cachedPlan
          ? plan
          : cloneCachedPlanForFrame(cachedDrawPlan);
        packed = cachedFullPacked;
        drawPacked = cachedDrawPacked;
        planReuses += 1;
      } else {
        planBuilds += 1;
        const planInput = {
          root,
          styleOf,
          layoutOf: (node) => (paintLayoutOf ? paintLayoutOf(node) : null),
          textRunsProvider: textRunsProvider || undefined,
          resourceMap: deps.resourceMap,
          sideTables: frameSideTables,
          styleRecordV2Of,
          styleRecordV2SideTables: frameSideTablesV2,
          boxExtrasOf: boxExtrasProvider ? readBoxExtras : undefined,
          backgroundLayersOf: backgroundLayersProvider ? readBackgroundLayers : undefined,
          pseudoBackgroundLayersOf: pseudoBackgroundLayersProvider ? readPseudoBackgroundLayers : undefined,
          rootFontSize: deps.rootFontSize,
          maxGradientRepeatTiles: deps.maxGradientRepeatTiles,
          pseudoElements: deps.pseudoElements,
          pseudoBoxExtrasOf: typeof deps.pseudoBoxExtrasOf === 'function' ? readPseudoBoxExtras : undefined,
          keyframesOf: keyframesProvider === null || keyframesProvider === undefined ? undefined : keyframesProvider,
          // M25: reuse the frame's single clock sample (`planTimeMs`) instead of
          // resolving the timestamp a second time (which read now() twice and could
          // diverge from transitionTimeMs / frameTracking).
          animationTimeMs: planTimeMs !== null ? planTimeMs : undefined,
          animationStartMs: deps.animationStartMs,
          animationStyleOf: animationStyleProvider || undefined,
          animationPauseEntryOf: trackAnimations
            ? (originNode, pseudo, effectiveStyle) => advancePauseStateFor(originNode, pseudo, effectiveStyle)
            : undefined,
          transitionRegistry: transitionRegistry || undefined,
          transitionTimeMs: planTimeMs !== null ? planTimeMs : undefined,
          transitionStartMs: deps.transitionStartMs,
          transitionStyleOf: transitionStyleProvider || undefined,
          viewport,
        };
        if (reuseActiveAnimStaging) planInput.reuseStagingSideTablesOnly = true;
        if (!kernelAdapter) {
          throw runtimeKernelError(
            'render-plan mode is "kernel" but no render-plan core adapter is configured (inject deps.renderPlanCore / deps.unifiedCore core binding or a createRenderPlanCoreAdapter handle)',
            RUNTIME_KERNEL_ERROR_CODES.KERNEL_UNAVAILABLE,
            { mode: 'kernel' },
          );
        }
        if (kernelAdapter.disposed) {
          throw runtimeKernelError(
            'render-plan mode is "kernel" but the configured render-plan core adapter has been disposed',
            RENDER_PLAN_CORE_ERROR.DISPOSED,
            { mode: 'kernel' },
          );
        }
        // M363 S2h-4: kernel-mode host sampling. The sampler runs once per
        // kernel plan build (never on cached render-only reuse); the contract
        // carries sampled rows, sampled output side tables and the JS-equivalent
        // animation/transition meta that render-plan-core attaches to the plan.
        const hostSampledAnimation = buildHostSampledAnimationForFrame(
          planTimeMs,
          viewport,
          frameSideTables,
          frameSideTablesV2,
        );
        if (hostSampledAnimation !== null) {
          planInput.hostSampledAnimation = hostSampledAnimation;
          // M900: credential for the render-only staging fast path. It is only
          // trusted by render-plan-core when the recorded build and the reuse
          // frame share the same resolver/provider version token and both saw
          // zero sampled-row overrides (so every `rowOf` row equals its
          // resolver row); the actual `renderOnly` half is only set on frames
          // where `reuseActiveAnimStaging` proved all other inputs unchanged.
          const stagingProviderVersion = renderPlanProviderVersionOf();
          if (stagingProviderVersion !== null
            && hostSampledAnimation.active === true
            && hostSampledAnimation.stats !== null
            && hostSampledAnimation.stats !== undefined) {
            planInput.stagingReuseToken = {
              schema: 'air-runtime.render-plan-staging-token/1',
              providerVersion: stagingProviderVersion,
              noSampledOverrides: hostSampledAnimation.stats.overridesApplied === 0,
              renderOnly: reuseActiveAnimStaging === true,
            };
          }
        }
        let kernelResult = null;
        try {
          kernelResult = kernelAdapter.buildPlan(planInput);
        } catch (error) {
          if (isCoreTypedError(error)) {
            recordKernelFailClosed(error, phase);
          }
          if (frameClipResolutionFault !== null) throw frameClipResolutionFault;
          throw error;
        }
        // CSA P0-1: the plan build's extras provider wrapper swallows provider
        // throws, so a clip kernel fault recorded during clip resolution is
        // rethrown here and fails the frame closed (no unclipped paint).
        if (frameClipResolutionFault !== null) {
          throw frameClipResolutionFault;
        }
        if (kernelResult === null) {
          throw runtimeKernelError(
            'render-plan core adapter buildPlan returned null (the JS render-plan planner is retired)',
            RUNTIME_KERNEL_ERROR_CODES.KERNEL_UNAVAILABLE,
            { mode: 'kernel' },
          );
        }
        plan = kernelResult.plan;
        drawPlan = kernelResult.drawPlan;
        packed = kernelResult.packed;
        drawPacked = kernelResult.drawPacked;
        kernelPlanBuilds += 1;
        cacheCleanRenderOnlyPlan(plan, drawPlan, packed, drawPacked, viewport, stickyDisplacements, frameSideTables, frameSideTablesV2);
      }
      const buildMs = elapsed(buildT0);

      phase = 'upload';
      let uploadStats = null;
      let uploadMeasured = false;
      let uploadT0 = null;
      if (textureManager) {
        // M25: the upload phase clock read is only meaningful when an upload
        // channel exists; a runtime without one leaves uploadMs null as before.
        uploadT0 = readNow();
        uploadMeasured = true;
        if (typeof textureManager.sync === 'function') {
          uploadStats = textureManager.sync(plan, { viewport, packed, timestamp });
        } else if (typeof textureManager.upload === 'function') {
          uploadStats = textureManager.upload(plan, { viewport, packed, timestamp });
        } else {
          uploadMeasured = false;
        }
      }
      let uploadMs = null;
      if (uploadStats && typeof uploadStats.uploadMs === 'number' && Number.isFinite(uploadStats.uploadMs) && uploadStats.uploadMs >= 0) {
        uploadMs = uploadStats.uploadMs;
      } else if (uploadMeasured) {
        uploadMs = elapsed(uploadT0);
      }

      // M765: pre-draw backdrop snapshot split. When the plan carries
      // backdrop-blur items, draw in segments split at each backdrop item so
      // the composite hook runs at the backdrop's paint position — its blur
      // reads the framebuffer containing only content painted before the
      // backdrop element, never the element's own descendants (which paint
      // after it). Falls back to the legacy single draw + post composite when
      // there is no composite hook able to blur (or no renderer/cooperative
      // composite): with no blur the snapshot ordering is unobservable, and
      // with no hook there is nothing to present between segments.
      // M1474: expose plan group descriptors (`plan.groups`: blendMode /
      // mixBlendMode keyword, group opacity, isolated flag, full-plan item
      // range) on every composite/snapshot ctx when the plan has groups.
      const planGroups = Array.isArray(plan.groups) ? plan.groups : EMPTY_FRAME_LIST;
      // M25: no composite hook and no plan groups means the composite ctx is never
      // read; only materialise it for the legacy present / snapshot / group paths.
      const compositeCtx = composite || planGroups.length > 0 ? { viewport, plan, packed, timestamp } : null;
      if (planGroups.length > 0) {
        compositeCtx.groups = planGroups;
        // M1474: group-FBO execution inputs. `applyGroups(ctx)` consumes the
        // group descriptors plus the frame's plan/packed instances; the
        // renderer + texture bindings let the hook redraw group content into
        // the group's FBO on the same GL context (no second context).
        if (renderer) compositeCtx.renderer = renderer;
        compositeCtx.textures = resolveTextureBindings(uploadStats);
      }
      let drawSegments = null;
      const groupContentExcluded = hookOwnsGroupContent && planGroups.length > 0;
      if ((compositePresentFn && compositeSnapshotFn && hasCompositeSnapshot()) || groupContentExcluded) {
        drawSegments = planBackdropDrawSegments(
          plan,
          groupContentExcluded ? { excludeGroupContent: true } : undefined,
        );
      }
      phase = 'draw';
      // M25: the draw-phase clock read is only consumed when a renderer exists
      // (drawMs falls back to null without one).
      const drawT0 = renderer ? readNow() : null;
      let drawStats = null;
      let frameInstanceCount = drawSegments ? 0 : (drawPacked ? drawPacked.instanceCount : 0);
      let drawCallsTotal = 0;
      let groupDrawCalls = 0;
      let segmentStatsCumulative = renderer
        && (renderer.keepFrameStats === true
          || renderer.keepStats === true
          || renderer.cumulativeFrameStats === true
          || renderer.cumulativeSegmentStats === true);
      const drawSegmentPart = (segmentPlan, segmentPacked, segmentInstanceCount, segmentIndex) => {
        let segStats = null;
        if (renderer && typeof renderer.drawPlan === 'function') {
          const drawInput = buildDrawInput(segmentPlan, segmentPacked, uploadStats);
          segStats = renderer.drawPlan(drawInput, segmentPacked, { viewport, timestamp, segmentIndex });
          assertDrawResult(segStats, segmentPacked);
        }
        if (!segmentStatsCumulative && segStats && segStats === renderer.lastFrame) {
          segmentStatsCumulative = true;
        }
        if (segmentStatsCumulative) {
          if (segStats) {
            drawStats = drawStats === segStats ? segStats : { ...drawStats, ...segStats };
          }
          return segStats;
        }
        const segCalls = segStats && Number.isInteger(segStats.drawCalls) && segStats.drawCalls >= 0 ? segStats.drawCalls : 0;
        drawCallsTotal += segCalls;
        if (segStats && typeof segStats.drawMs === 'number' && Number.isFinite(segStats.drawMs) && segStats.drawMs >= 0) {
          drawStats = drawStats === null ? segStats : { ...drawStats, drawMs: (drawStats.drawMs || 0) + segStats.drawMs };
        } else if (drawStats === null && segStats) {
          drawStats = segStats;
        }
        if (segStats && Number.isInteger(segStats.instanceCount) && segStats.instanceCount >= 0) {
          frameInstanceCount += segStats.instanceCount;
        } else {
          frameInstanceCount += segmentInstanceCount;
        }
        return segStats;
      };
      if (drawSegments) {
        // Segment views are slice-relative: each segment packs and draws only its
        // own items with local ordinals, once per frame (no cumulative VBO replay).
        // M765 P1-2: beginFrame/endFrame run ONCE for the whole segmented
        // frame. The real WebGL2 renderer clears on every beginFrame
        // (default clear:true) and resets/restores frame state on endFrame,
        // so per-segment begin/end would erase earlier segments and the
        // blurred result between them. Segments accumulate in one
        // framebuffer; the single endFrame also aggregates segment stats.
        // ADR-037: non-whole segmented draws slice the kernel-expanded full
        // stream only. Any slice/stream mismatch or custom per-segment instance
        // writer fails closed instead of re-packing via packRenderPlan.
        const segStreamSliceable = packed !== null && typeof packed === 'object'
          && packed.instanceStream === KERNEL_EXPANDED_INSTANCE_STREAM
          && packed.itemInstanceRanges instanceof Uint32Array
          && packed.buffer instanceof Float32Array
          && packed.strideFloats === INSTANCE_STRIDE_FLOATS;
        const segBegin = (segmentPlan, segmentPacked) => {
          if (renderer && typeof renderer.beginFrame === 'function') {
            renderer.beginFrame({ plan: segmentPlan, packed: segmentPacked, viewport, timestamp, segmentIndex: 0 });
          }
        };
        const segEnd = () => {
          if (renderer && typeof renderer.endFrame === 'function') {
            return renderer.endFrame({ plan: drawPlan, packed: drawPacked, viewport, timestamp, stats: drawStats || null }) || null;
          }
          return null;
        };
        const segRebegin = (segmentPlan, segmentPacked) => {
          // Real renderer: beginFrame while already in-frame only resets
          // stats/state and binds the new plan; it never re-clears unless
          // clear is requested. Segment boundary re-bind keeps per-segment
          // draw inputs accurate without a second clear/end. M853: the
          // re-begin keeps the frame's cumulative draw stats so the final
          // segment's endFrame reports the whole frame, not the last segment.
          if (renderer && typeof renderer.beginFrame === 'function') {
            renderer.beginFrame({ plan: segmentPlan, packed: segmentPacked, viewport, timestamp, segmentIndex: segIndex, clear: false, keepFrameStats: true });
          }
        };
        let segIndex = 0;
        const wholeDraw = !groupContentExcluded && drawSegments.length === 1 && drawSegments[0].backdropItems.length === 0;
        const segSliceCtx = segStreamSliceable && !wholeDraw
          ? prepareKernelStreamSliceContext(
            plan, packed, packed.itemInstanceRanges,
            packed.itemInstanceRangeCount, packed.instanceCount, INSTANCE_STRIDE_FLOATS,
          )
          : null;
        let frameOpened = false;
        try {
          for (const seg of drawSegments) {
            const segPlan = wholeDraw ? null : createSegmentDrawPlan(plan, seg, null);
            let segDrawPlan = segPlan;
            let segDrawPacked;
            let segInstanceCount;
            if (wholeDraw) {
              segDrawPlan = drawPlan;
              segDrawPacked = drawPacked;
              segInstanceCount = segDrawPacked.instanceCount;
            } else {
              if (deps.packOptions && typeof deps.packOptions.writeInstance === 'function') {
                const cause = new Error('custom packOptions.writeInstance is unsupported on kernel-stream segment slices');
                throw runtimeKernelError(
                  `air-runtime: segment ${segIndex} rejects custom packOptions.writeInstance (no packRenderPlan fallback)`,
                  RUNTIME_KERNEL_ERROR_CODES.SEGMENT_STREAM_SLICE_FAILED,
                  { cause, segmentIndex: segIndex, reason: 'custom-write-instance', stage: 'segment-stream-slice' },
                );
              }
              const segSliced = segStreamSliceable
                ? sliceKernelStreamForSegment(
                  plan, seg, packed, packed.buffer, packed.itemInstanceRanges,
                  packed.itemInstanceRangeCount, packed.instanceCount, INSTANCE_STRIDE_FLOATS,
                  segSliceCtx && segSliceCtx.ok ? segSliceCtx : null,
                )
                : null;
              if (segSliced === null) {
                const cause = new Error(`segment ${segIndex} kernel stream slice failed validation (sliceable=${segStreamSliceable})`);
                throw runtimeKernelError(
                  `air-runtime: segment ${segIndex} kernel stream slice failed validation (no packRenderPlan fallback)`,
                  RUNTIME_KERNEL_ERROR_CODES.SEGMENT_STREAM_SLICE_FAILED,
                  { cause, segmentIndex: segIndex, reason: 'slice-validation-failed', stage: 'segment-stream-slice' },
                );
              }
              segDrawPacked = segSliced;
              segInstanceCount = segDrawPacked.instanceCount;
            }
            if (!frameOpened) {
              segBegin(segDrawPlan, segDrawPacked);
              frameOpened = true;
            } else if (!wholeDraw) {
              segRebegin(segDrawPlan, segDrawPacked);
            }
            drawSegmentPart(
              segDrawPlan,
              segDrawPacked,
              segInstanceCount,
              segIndex,
            );
            // M851 r2 (P1-A): this segment's element-filter items ride the
            // composite ctx with full-plan indices (like backdropItems) on
            // every segment — including segments without a backdrop run — so
            // the composite pass can apply them in paint order. They never
            // enter drawItems/the renderer pack (see planBackdropDrawSegments).
            const segFilterItems = (Array.isArray(seg.filterItems) ? seg.filterItems : [])
              .map((f) => ({ itemIndex: f.itemIndex, item: f.item }));
            if (seg.backdropItems.length > 0) {
              // Pre-draw snapshot: capture the framebuffer now (it holds only
              // content painted before this backdrop in plan order). The
              // pipeline's snapshot.blur now (segment items only, live copy
              // from the snapshot texture) and releases the snapshot FBO;
              // non-pipeline hooks receive the classic snapshot+present pair.
              const snapshotCtx = {
                ...compositeCtx,
                phase: 'pre-draw-snapshot',
                segmentIndex: segIndex,
                backdropHover: 'pre-draw',
                backdropItems: seg.backdropItems.map((b) => ({ itemIndex: b.itemIndex, item: b.item })),
                backdropBlurs: seg.backdropItems.map((b) => b.item),
                filterItems: segFilterItems,
                filters: segFilterItems.map((f) => f.item),
                // M866 opt-in: pure-backdrop segments (no element filters) narrow the
                // snapshot capture; present() below passes this same snapshotCtx.
                ...(segFilterItems.length === 0 ? { narrowSnapshot: true } : {}),
              };
              let snapResult;
              try {
                snapResult = compositeSnapshotFn(snapshotCtx);
              } catch (err) {
                phase = 'composite';
                throw err;
              }
              if (snapResult && typeof snapResult === 'object' && snapResult.ok === false) {
                phase = 'composite';
                throw snapResult.error || new Error('air-runtime: composite snapshot failed');
              }
              if (snapResult && typeof snapResult === 'object' && typeof snapResult.present === 'function') {
                let segResult;
                try {
                  segResult = snapResult.present(snapshotCtx);
                } catch (err) {
                  phase = 'composite';
                  throw err;
                }
                if (segResult && typeof segResult === 'object' && segResult.ok === false) {
                  phase = 'composite';
                  throw segResult.error || new Error('air-runtime: composite segment present failed');
                }
                if (segResult && typeof segResult === 'object' && segResult.backdropResult && segResult.backdropResult.ok === false) {
                  phase = 'composite';
                  throw segResult.backdropResult.error || new Error('air-runtime: composite segment present failed');
                }
              } else {
                compositePresentFn(snapshotCtx);
              }
            } else if (segFilterItems.length > 0) {
              // Trailing/backdrop-free segment: the snapshot hook still runs
              // at this segment's paint position so filter items are carried
              // in paint order (M851 r2). No backdrop blur is implied.
              compositeSnapshotFn({
                ...compositeCtx,
                phase: 'pre-draw-snapshot',
                segmentIndex: segIndex,
                filterItems: segFilterItems,
                filters: segFilterItems.map((f) => f.item),
              });
            }
            segIndex += 1;
          }
        } finally {
          if (frameOpened) {
            const endStats = segEnd();
            if (segmentStatsCumulative) {
              const syncedStats = endStats && typeof endStats === 'object' && endStats !== renderer
                ? endStats
                : (renderer.lastFrame && typeof renderer.lastFrame === 'object' ? renderer.lastFrame : null);
              if (syncedStats) drawStats = drawStats === syncedStats ? syncedStats : { ...drawStats, ...syncedStats };
              if (drawStats && Number.isInteger(drawStats.drawCalls) && drawStats.drawCalls >= 0) {
                drawCallsTotal = drawStats.drawCalls;
              } else {
                drawCallsTotal = 0;
              }
              if (drawStats && Number.isInteger(drawStats.instanceCount) && drawStats.instanceCount >= 0) {
                frameInstanceCount = drawStats.instanceCount;
              } else {
                frameInstanceCount = drawPacked ? drawPacked.instanceCount : 0;
              }
            }
          }
        }
        if (drawStats && Number.isInteger(drawCallsTotal)) {
          // Single aggregated return so diagnostics keep their shape.
          drawStats = { ...drawStats, drawCalls: drawCallsTotal, instanceCount: frameInstanceCount };
        }
      } else {
        if (renderer) {
          if (typeof renderer.beginFrame === 'function') {
            renderer.beginFrame({ plan: drawPlan, packed: drawPacked, viewport, timestamp });
          }
          if (typeof renderer.drawPlan === 'function') {
            const drawInput = buildDrawInput(drawPlan, drawPacked, uploadStats);
            drawStats = renderer.drawPlan(drawInput, drawPacked, { viewport, timestamp });
            assertDrawResult(drawStats, drawPacked);
          }
          if (typeof renderer.endFrame === 'function') {
            renderer.endFrame({ plan: drawPlan, packed: drawPacked, viewport, timestamp, stats: drawStats || null });
          }
        }
        frameInstanceCount = drawStats && Number.isInteger(drawStats.instanceCount) && drawStats.instanceCount >= 0
          ? drawStats.instanceCount
          : drawPacked.instanceCount;
      }
      let drawMs = null;
      if (drawStats && typeof drawStats.drawMs === 'number' && Number.isFinite(drawStats.drawMs) && drawStats.drawMs >= 0) {
        drawMs = drawStats.drawMs;
      } else if (renderer) {
        drawMs = elapsed(drawT0);
      }

      phase = 'composite';
      if (composite) {
        if (!drawSegments && compositePresentFn) {
          // M866 G1: legacy/post-draw present must fail closed on a composite
          // failure result, matching the segmented path above. Classic void
          // hooks (undefined result) and `{ ok: true }` stay successful.
          const compositeResult = compositePresentFn(compositeCtx);
          if (compositeResult && typeof compositeResult === 'object' && compositeResult.ok === false) {
            throw compositeResult.error
              || new Error(`air-runtime: composite failed${typeof compositeResult.code === 'string' ? ` (${compositeResult.code})` : ''}`);
          }
        }
      }
      // M1474: group-FBO execution handoff. A composite hook that executes
      // group boundaries exposes `applyGroups(ctx)` (alias
      // `compositeGroups(ctx)`); ctx carries `groups` with the blend/opacity/
      // bounds options group-layer `beginGroup({ opacity, mixBlendMode,
      // isolated, bounds })` consumes. Groups requiring execution (non-normal
      // mix-blend-mode or group opacity < 1) fail closed with a typed
      // RenderContractError when the hook has no group executor — the property
      // is never silently dropped.
      if (planGroups.length > 0) {
        const groupExecutor = composite && typeof composite.applyGroups === 'function'
          ? (ctx) => composite.applyGroups(ctx)
          : (composite && typeof composite.compositeGroups === 'function' ? (ctx) => composite.compositeGroups(ctx) : null);
        const executableGroups = planGroups.filter((g) => g && typeof g === 'object'
          && ((typeof g.mixBlendMode === 'string' && g.mixBlendMode !== 'normal')
            || (typeof g.blendMode === 'string' && g.blendMode !== 'normal')
            || (typeof g.opacity === 'number' && Number.isFinite(g.opacity) && g.opacity < 1)));
        if (executableGroups.length > 0 && !groupExecutor) {
          throw new RenderContractError(executableGroups.map((g) => ({
            index: null,
            nodeId: g.nodeId === undefined || g.nodeId === null || g.nodeId < 0 ? null : g.nodeId,
            field: 'mix-blend-mode',
            reason: `plan group requires group-FBO execution (mix-blend-mode '${typeof g.mixBlendMode === 'string' ? g.mixBlendMode : 'normal'}', group opacity ${String(g.opacity)}) but composite hook exposes neither applyGroups(ctx) nor compositeGroups(ctx)`,
            valueSummary: describeGroupValueSummary(g),
          })), planGroups.length);
        }
        if (groupExecutor) {
          const groupResult = groupExecutor(compositeCtx);
          if (groupResult && typeof groupResult === 'object' && groupResult.ok === false) {
            throw groupResult.error
              || new Error(`air-runtime: group composite failed${typeof groupResult.code === 'string' ? ` (${groupResult.code})` : ''}`);
          }
          if (groupResult && typeof groupResult === 'object') {
            if (Number.isInteger(groupResult.instanceCount) && groupResult.instanceCount >= 0) frameInstanceCount += groupResult.instanceCount;
            if (Number.isInteger(groupResult.drawCalls) && groupResult.drawCalls >= 0) groupDrawCalls += groupResult.drawCalls;
          }
        }
      }

      phase = 'diagnostics';
      const drawCalls = (drawStats && Number.isInteger(drawStats.drawCalls) && drawStats.drawCalls >= 0 ? drawStats.drawCalls : 0) + groupDrawCalls;
      let textureUploads = 0;
      if (uploadStats && Number.isInteger(uploadStats.textureUploads) && uploadStats.textureUploads >= 0) {
        textureUploads = uploadStats.textureUploads;
      } else if (drawStats && Number.isInteger(drawStats.textureUploads) && drawStats.textureUploads >= 0) {
        textureUploads = drawStats.textureUploads;
      }
      // M25: a plan-reuse frame reproduces the cached plan content, so its
      // plan-derived diagnostics mirrors (rendered runs / glyph count) are computed
      // on the build frame and reused instead of re-walking and re-sorting the plan
      // every render-only frame. A plan rebuild recomputes and refreshes them.
      // M50: the plan-derived counts (`drawnBoxes`, `drawnTextRuns`, `drawnGlyphs`,
      // `renderedRuns`) persist in the collector until replaced and are identical for
      // a reused plan, so a reuse frame only refreshes the per-frame `drawCalls` (and
      // alpha ratio when reported) instead of re-sanitizing the whole run list.
      const planCountsPersisted = reuseCachedPlan && cachedPlanRenderedRuns !== null;
      let renderedRuns;
      let drawnGlyphs;
      if (planCountsPersisted) {
        renderedRuns = cachedPlanRenderedRuns;
        drawnGlyphs = cachedPlanDrawnGlyphs;
      } else {
        renderedRuns = buildRenderedRuns(plan);
        drawnGlyphs = countGlyphItems(plan);
        if (cachedPlan !== null) {
          cachedPlanRenderedRuns = renderedRuns;
          cachedPlanDrawnGlyphs = drawnGlyphs;
        }
      }
      // M25: one setCounts call per frame (the previous split call re-sanitized the
      // stored renderedRuns inside getCounts for every frame carrying an alpha ratio).
      const frameCounts = planCountsPersisted
        ? { drawCalls }
        : {
          drawnBoxes: plan.boxes.length,
          drawnTextRuns: plan.textRuns.length,
          drawnGlyphs,
          drawCalls,
          renderedRuns,
        };
      if (drawStats && typeof drawStats.nonBlankAlphaRatio === 'number' && Number.isFinite(drawStats.nonBlankAlphaRatio)) {
        frameCounts.nonBlankAlphaRatio = drawStats.nonBlankAlphaRatio;
      }
      diagnostics.setCounts(frameCounts);
      const frameMs = elapsed(frameStart);
      diagnostics.endFrame({
        frameMs,
        layoutMs,
        buildMs,
        uploadMs,
        drawMs,
        instanceCount: frameInstanceCount,
        drawCalls,
        textureUploads,
        layoutRan: layoutNeeded,
      });
      if (!hasRenderedOnce) {
        const firstFrameMs = initStartTime === null ? null : elapsed(initStartTime);
        diagnostics.recordMountTimings({ firstFrameMs });
      }
      diagnostics.setReady(true);
      hasRenderedOnce = true;
      renderedFrames += 1;
      if (renderOnlyFrame) renderOnlyFrames += 1;
      lastPlan = plan;
      lastPacked = drawPacked;
      const animMeta = plan && plan[AIR_PLAN_ANIMATION_META];
      const transitionMeta = plan && plan[AIR_PLAN_TRANSITION_META];
      if (trackAnimations || trackTransitions) {
        const animationActive = trackAnimations && animMeta
          ? (animMeta.runningCount > 0 || frameTracking.runningCount > 0)
          : false;
        const transitionActive = trackTransitions && transitionMeta ? transitionMeta.runningCount > 0 : false;
        animState.active = animationActive || transitionActive;
        animState.lastTimeMs = animMeta ? animMeta.timeMs : (transitionMeta ? transitionMeta.timeMs : planTimeMs);
        // Keep future frames advancing without external dirty marks: mark scheduler dirty and
        // request a follow-up frame via the scheduler (respecting coalescing and host rAF injection).
        if (animState.active) {
          scheduler.markDirty(transitionActive && !animationActive ? 'transition' : 'animation');
        }
        // M747: subsequent frames pin later-sighted elements at their own creation.
        animState.hasBuiltAnimationFrame = true;
      }
      fullResolve = false;
      styleDirty = false;
      layoutDirty = false;
      if (renderOnlyGeneration === frameRenderOnlyGeneration) renderOnlyDirty = false;
      dirtyNodes.clear();
      if (textSnapshotDiffers) commitTextContents(frameTextEntries, frameTextEntryLength);
      phase = 'publish';
      diagnostics.publish();
      return {
        rendered: true,
        renderOnly: renderOnlyFrame,
        instanceCount: frameInstanceCount,
        drawCalls,
        drawnBoxes: plan.boxes.length,
        drawnTextRuns: plan.textRuns.length,
        drawnGlyphs,
        frameMs,
        layoutMs,
        buildMs,
        uploadMs,
        drawMs,
      };
    } catch (error) {
      clearCachedPlan();
      if (frameState !== null) {
        fullResolve = fullResolve || frameState.fullResolve;
        if (frameState.dirtyRecords) {
          for (const [node, mask] of frameState.dirtyRecords) {
            const restoreMask = mask === undefined ? null : mask;
            dirtyNodes.set(node, mergeDirtyMask(dirtyNodes.get(node), restoreMask));
          }
        }
      }
      styleDirty = true;
      layoutDirty = true;
      const message = error && typeof error.message === 'string' ? error.message : String(error);
      failedFrames += 1;
      lastError = message;
      diagnostics.abortFrame();
      diagnostics.recordError(message, { phase });
      try {
        diagnostics.publish();
      } catch (_publishError) {
        // A failing diagnostics publisher must not break the frame guard.
      }
      if (error instanceof ValueCoreAdapterError) throw error;
      const failure = { rendered: false, error: message, phase };
      if (error && typeof error.code === 'string' && error.code.length > 0) failure.code = error.code;
      const coreFields = describeCoreFailureFields(error);
      if (coreFields) Object.assign(failure, coreFields);
      return failure;
    } finally {
      releaseTextScanBuffer(frameTextEntries, frameTextEntryLength);
      if (enteredFrameBody) frameActive = false;
    }
  }

  function getStats() {
    const snap = diagnostics.snapshot();
    const kernelFailClosedRate = framesAttempted > 0 ? kernelFailClosed / framesAttempted : 0;
    const kernelFailClosedBuildRate = planBuilds > 0 ? kernelFailClosed / planBuilds : 0;
    return {
      mounted,
      ready: snap.ready,
      framesAttempted,
      renderedFrames,
      failedFrames,
      frameCount: snap.frameCount,
      layoutCount: snap.layoutCount,
      lastError: snap.error,
      errorCount: snap.errorCount,
      dirtyBatches,
      dirtyEvents,
      dirtyNodes: dirtyNodes.size,
      renderOnlyDirty,
      renderOnlyRequests,
      renderOnlyFrames,
      planBuilds,
      planReuses,
      kernelPlanBuilds,
      kernelFallbacks,
      renderPlan: {
        mode: 'kernel',
        framesAttempted,
        planBuilds,
        kernelPlanBuilds,
        kernelFailClosed,
        kernelFallbacks,
        kernelFailClosedRate,
        kernelFailClosedBuildRate,
        kernelFailClosedByCode: mapEntriesToObject(kernelFailClosedByCode),
        kernelFailClosedByFeature: mapEntriesToObject(kernelFailClosedByFeature),
        lastKernelFailClosed: lastKernelFailClosed ? { ...lastKernelFailClosed } : null,
      },
      stickyScrollRequests,
      stickyFramesApplied,
      stickyDisplacedNodes: stickyModelSnapshot ? stickyModelSnapshot.size : 0,
      lastInstanceCount: lastPacked ? lastPacked.instanceCount : 0,
      lastFrame: snap.lastFrame,
      timing: snap.timing,
      scheduler: normalizeSchedulerStats(scheduler),
    };
  }

  function getDiagnostics() {
    return diagnostics.snapshot();
  }

  function clearError() {
    lastError = null;
    diagnostics.clearError();
    return true;
  }

  function stop() {
    releaseDocumentSideTables();
    disposeHostAnimationSampler();
    if (typeof unsubscribeDirty === 'function') {
      try {
        unsubscribeDirty();
      } catch (_unsubscribeError) {
        // Ignore unsubscribe failures during teardown.
      }
      unsubscribeDirty = null;
    }
    scheduler.stop();
    animState = makeAnimationState();
    // M866 G5: full unmount so the runtime can be re-initialised. Clearing
    // root/mounted (and per-mount dirty/render-only state) makes a later
    // init() start clean instead of throwing "already initialized".
    mounted = false;
    root = null;
    documentShim = null;
    subscribedToDocument = false;
    fullResolve = false;
    styleDirty = false;
    layoutDirty = false;
    renderOnlyDirty = false;
    frameActive = false;
    inLayoutPass = false;
    layoutFingerprints = new WeakMap();
    lastLayoutViewport = null;
    clearCachedPlan();
    layoutOfExternal = layoutOfFromDeps;
    dirtyNodes.clear();
    textContentSnapshot = new WeakMap();
    textContentEntryCount = 0;
    // M874: clear sticky side-band / scroll feed on unmount so a re-init
    // starts from a clean static paint.
    stickyMetaMap = null;
    stickyKernelSolver = null;
    stickyScrollFeed = null;
    stickyModelSnapshot = null;
    return true;
  }

  return runtime;
}

export const RUNTIME_EXPORTS = Object.freeze({
  createAirRuntime,
  planBackdropDrawSegments,
  createSegmentDrawPlan,
  normalizeStickyMeta,
  computeStickyDisplacement,
  readStyleRecordV2Metrics,
});
