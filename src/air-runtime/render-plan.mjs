/**
 * AIR runtime RenderPlan builder (pure functions; browser and host agnostic).
 *
 * `buildRenderPlan({ root, styleOf, layoutOf, fontGlyphsOf?, textRunsProvider?, resourceMap, sideTables, viewport,
 *   gradTableBuilder?, styleRecordV2Of?, styleRecordV2SideTables? })`
 * walks the virtual node tree in paint order and emits an ordered item list plus summary tables:
 *   - each element emits (1) outer shadow boxes, (2) background (gradient / texture / box) and border box,
 *     (2b) inset shadow boxes above the background/border, then (3) its descendants (text glyphs after the
 *     inset shadow items); the legacy single `GRAD_REF` path keeps inset shadows before its gradient item so
 *     historical legacy snapshots stay byte-identical;
 *   - text nodes emit GLYPH items in the position of the text node. Providers may return runs/glyph arrays,
 *     M514 `emitGlyphQuads` quads (`{ x, y, w, h, u0, v0, u1, v1, color, pageIndex }`), or an M514
 *     `layoutText(options)` result (`{ lines, rect }`) which is converted into positioned glyphs;
 *   - child paint order: negative zIndex children (ascending, stable), then zIndex 0 in tree order,
 *     then positive zIndex children (ascending, stable);
 *   - IMG `object-fit` / `object-position`: when the resolved style declares an `objectFit`, the IMG
 *     TEXTURE_QUAD is sized and cropped to the concrete object size inside the content box. `fill` stretches
 *     the full resource UV over the content box; `contain` / `scale-down` fit the whole image inside without
 *     cropping; `cover` scales to cover and crops the overflow; `none` keeps the natural size centered by
 *     position. The resource's own `uvRect` anchors the math: full UV means `[0,0,1,1]`, an atlas sub-rect
 *     crops within that sub-rect and the emitted UV is re-mapped into it, so `packRenderPlan` stays valid.
 *     Natural dimensions come from the resource entry (`naturalWidth`/`naturalHeight`, then `width`/`height`)
 *     or the IMG node's `naturalWidth`/`naturalHeight` host readback. When no positive natural dimensions are
 *     known, or no `objectFit` is declared, emission is byte-identical to the legacy full-image quad on the
 *     element rect with the resource UV. Explicit fit geometry is additionally clipped to the content box
 *     (the emitted `clipRect` becomes the intersection with the parent clip) and the item records
 *     `objectFit`, `objectPosition` and `contentRect`; `plan.images` mirrors the emitted rect/UV.
 *     `objectPosition` follows the CSS Values 4 §8.3 `<position>` grammar (1/2/4 values; the
 *     three-value `<bg-position>` form is invalid here): one value names one axis (a
 *     `top`/`bottom` keyword names Y, everything else names X) and the other axis centers. In the
 *     keyword-only two-value form `left`/`right` claim X and `top`/`bottom` claim Y wherever they
 *     appear, so `center left` means x=left, y=center just like `left center`; once a
 *     length/percentage is present the two-value form is positional
 *     (`[left|center|right|<lp>] [top|center|bottom|<lp>]`), so `40px top` and `right 40%` are
 *     valid while `top 20px`, `bottom 10%` and `15px left` are not. The four-value form is two
 *     `<keyword> <offset>` groups, one per axis in either order (`left 10px top 20px`,
 *     `right 10% bottom 5%`), where the offset moves inward from its keyword edge and `center`
 *     cannot head a group. An unknown/garbage token, a duplicated explicit axis, or any other
 *     value outside this grammar invalidates the whole value and falls back to centered 50%/50%;
 *     array forms take the same token grammar and the `{ x, y }` form must name its own axis or
 *     the whole value also falls back to centered;
 *   - Inline `<svg>` (M764): an element whose tag resolves to `svg` and that is not an
 *     HTML-namespace impersonator (`_svgNamespace === false` or a non-SVG `namespaceURI`
 *     disqualifies it, mirroring the air-svg registry) emits one `TEXTURE_QUAD` role `'svg'`
 *     over its screen rect — same fields as IMG (`color [1,1,1,opacity]`, resource `uvRect`,
 *     `clipRect`) — when the node -> registry-key bridge resolves the node to a key present
 *     in `resourceMap`. The bridge is the optional `svgResourceOf(node)` input (also
 *     `getSvgResource`, a registry-shaped `svgRegistry` input, or a `svgResourceOf` function
 *     stamped on the live `resourceMap` by boot); it returns the registry key string, an
 *     entry `{ key }`, or a resource carrying `src`. The resource is consumed exactly like
 *     IMG (boot stamps `textureRef`/`page` onto the shared resource object; the registry
 *     resource shape is `{ image, width, height, naturalWidth, naturalHeight, src,
 *     resourceId, textureRef?, page? }`). `plan.images` mirrors
 *     `{ nodeId, itemIndex, rect, resourceId, textureRef, src, uvRect }` per svg quad.
 *     An emitted svg suppresses its subtree walk (the serialized interior is baked into the
 *     raster; descendants never double-paint as boxes/glyphs, and its `::before`/`::after`
 *     are skipped with it). Without a bridge, an unresolvable key, or a missing resource the
 *     node keeps the legacy walk byte-identically (no svg quad, children visited as before).
 *     Pseudo-element visits never emit an svg quad (the origin element keeps its own).
 *   - `backdrop-filter: blur(...)` (`style.backdropBlur` > 0, plain styles and style records alike): one
 *     `RENDER_KIND.BACKDROP_BLUR` item (role `'backdrop-blur'`) per element, emitted BEFORE that element's own
 *     outer/inset shadows, background/border, gradient and IMG image items (and before its descendants) so
 *     the pre-draw composite snapshot captures only content painted beneath the element — CSS backdrop-filter
 *     filters what is behind the element and the element's own paint composites on top of the blurred result.
 *     Item contract: `bounds`/`rect` = element screen rect `[x, y, w, h]` (`bounds` is the same array
 *     value as `rect`), `blur`/`backdropBlur` = blur px, `radius`/`matrix` = element radius/transform,
 *     `color` = `[1, 1, 1, accumulatedOpacity]`, `opacity` = accumulated opacity, `extra` = `[blurPx, 0, 0, 0]`,
 *     `uvRect` = `[0, 0, 1, 1]`, plus `backdrop` (`{ blur, radius }`) metadata mirroring the same fields.
 *     `plan.backdropBlurs` mirrors `{ nodeId, itemIndex, bounds, rect, radius, blur, opacity }` per item.
 *     `packRenderPlan` maps the item like any texture kind (`aParams = [BACKDROP_BLUR, page, -1, flags]`,
 *     `aExtra = [blurPx, 0, 0, 0]`) when packed directly; renderer draw input must use `createDrawRenderPlan`
 *     (runtime does) so `air-render` never draws a `BACKDROP_BLUR` instance. The M548 composite pass consumes
 *     the full `plan.items` / `plan.backdropBlurs` and samples/refines the backdrop on the framebuffer.
 *   - Element `filter` (M851): the normalized style's parsed `filter` function chain is consumed through the
 *     air-composite `buildFilterState` pipeline contract (stepwise color matrices with a clamp after every
 *     step, `opacity()` folded into `filterAlpha`, at most `FILTER_MAX_OPS` matrix steps). When the chain
 *     carries any paint-affecting work — a color-matrix step, `opacity()` below 1, `blur(...)` above 0, or a
 *     `drop-shadow(...)` entry — `paintBoxSurface` emits one composite item per element/pseudo, after that
 *     element's shadow, background/border, image and backdrop-blur items and before its descendants, so the
 *     composite pass can capture the element subtree and apply the state offscreen (docs/03 §6.2 item 6 /
 *     §9.2 multi-subtree filter). Unlike `BACKDROP_BLUR` there is no new `RENDER_KIND`: the item reuses
 *     `RENDER_KIND.LAYER_QUAD` (role `'filter'`) with `extra = [blurPx, 0, 0, 0]` (`blurPx` is the root-sum-of-
 *     squares blur radius, mirroring `backdropBlurFromFilterChain`), `bounds`/`rect` = element screen rect,
 *     `radius`/`matrix` = element radius/transform, `color = [1, 1, 1, accumulatedOpacity]`, `uvRect = [0,0,1,1]`,
 *     plus a `filterState` descriptor (`{ kind: 'filter-steps', steps, clampEachStep, stepCount, alpha /
 *     filterAlpha, blurPx, supported, unsupported, warnings, functions, truncated, hasColorOps,
 *     needsOffscreenPass, composed }` built by `buildFilterState`, cloned per item) and a `filter` metadata
 *     alias `{ blur, blurPx, steps, alpha, filterAlpha, needsOffscreenPass, supported, unsupported, state }`
 *     so composite consumers can read either `{ steps, alpha }` (the `applyFilterMatrix` / group-layer
 *     `filter` passthrough shape) or the full state. `plan.filters` mirrors
 *     `{ nodeId, itemIndex, bounds, rect, radius, blur, opacity, filterAlpha, supported, needsOffscreenPass }`
 *     per item (plus `pseudo` on pseudo items). Empty/`none` chains, identity-only chains (`brightness(1)`,
 *     `grayscale(0)`, `opacity(1)`, `blur(0)`, hue 0) and unsupported-only chains (`url(...)`) emit nothing, and
 *     elements that were culled or painted nothing through `paintBoxSurface` emit no filter item (the state
 *     still rides the element's own painted items as `filter` chain metadata, unchanged).
 *     `createDrawRenderPlan` excludes `LAYER_QUAD` filter items from the renderer draw view exactly like
 *     `BACKDROP_BLUR` items (indices remapped, `plan.filters` kept at full-plan indices), so `air-render`
 *     never draws a filter composite quad; `packRenderPlan` maps one packed directly like any texture kind.
 *     `isFilterRenderItem(item)` / `collectFilterItems(planOrItems)` mirror the backdrop-blur helpers.
 *   - CSS `mix-blend-mode` / `isolation` group isolation (M1474, blueprint §4.1–4.2): normalized style
 *     fields `mixBlendMode` (default `'normal'`, lowercased keyword from plain style fields, kebab/camel
 *     forms, box extras, or the resolver effective map folded into extras by the runtime) and `isolation`
 *     (`'auto'` | `'isolate'`). Elements with a non-normal blend keyword or `isolation: isolate` emit a
 *     `group-open` / `group-close` pair of `RENDER_KIND.LAYER_QUAD` marker items enclosing the element's
 *     own paint and descendants, and one descriptor in `plan.groups`:
 *     `{ groupId, nodeId, openItemIndex, closeItemIndex, itemStart, itemEnd, bounds, rect, radius, opacity,
 *     blendMode, mixBlendMode, isolation, isolated }` (`itemStart`/`itemEnd` are the full-plan draw-item
 *     range inside the markers; open/close items carry the same options plus `groupId` / `groupBoundary`).
 *     `blendMode` / `mixBlendMode` carry the group-layer keyword (`normal` + the 15 CSS blend modes +
 *     `plus-lighter`); unsupported keywords throw `RenderContractError` with the property name, node id
 *     and value (fail-fast, never a silent `normal`). `createDrawRenderPlan` excludes the markers from
 *     renderer draws (indices remapped, `plan.groups` kept at full-plan indices) and `isGroupRenderItem` /
 *     `collectGroupItems` mirror the filter helpers. Opacity §4.2 rule: an element with `opacity < 1`
 *     multiplies opacity into item colors only when neither it nor a descendant carries an isolation
 *     trigger (`mix-blend-mode` != normal, `isolation: isolate`, paint-bearing `filter`, `backdrop-filter`);
 *     otherwise it forms a group boundary whose `opacity` is applied once to the composited group result
 *     and inner items keep their own alpha (element filter/backdrop at opacity 1 keep m851/M544 emission).
 *     R1: the per-item suppression only applies when the boundary is actually emitted (`visible` with a
 *     non-empty layout rect); invisible / zero-size / unlaid-out wrappers with painting descendants keep
 *     the legacy `ctx.opacity * style.opacity` multiplication so their opacity is never dropped, and a
 *     nested group under such an ungrouped opacity folds the incoming opacity into its own group opacity
 *     once (content stays alpha 1 — never 0.5 content * 0.5 group).
 *
 * Coordinates: `layoutOf(node)` and text providers report in layout logical pixels; every emitted rect is
 * converted to screen logical pixels with `viewport.scrollX/scrollY` subtracted. Rect arrays are [x, y, w, h].
 *
 * Style input: `styleOf(node)` may return either a frozen style contract record
 * (`{ f32, u32 }` shared view, an ArrayBuffer or a typed view of STYLE_STRIDE_U32 words) or a plain resolved
 * style object `{ bgColor, color, borderColor, borderWidth(s), radius, opacity, zIndex, display, visibility,
 * overflowX/overflowY, transform/transformRef, shadow/shadowRef, gradient/gradRef, bgImage/bgImageResId, ... }`.
 *
 * Font-family lists: `parseFontFamilyName` stays the single-name helper (first family). `parseFontFamilyList`
 * reuses the air-font-stack CSS parser (quoted names, CSS escapes) with a lenient fallback for malformed
 * input; `parseFontFamilyList` / `resolveFontFamilyList` / `resolveFontFamilyCss` preserve the complete CSS
 * family chain, and normalized styles carry `fontFamily` (first name), `fontFamilyList` (`string[] | null`)
 * and `fontFamilyCss` (canonical complete CSS list or null) so runtime layout/font descriptors can forward
 * multi-family chains.
 *
 * Side tables: `sideTables = { shadow | shadows, transform | transforms, gradient | gradients }`; each table may be
 * an array, a Map (or `{ get(handle) }`), a plain object keyed by handle, or a resolver function.
 * Handle refs that are already inline objects are used directly. `auxHandle` in packed instances is the numeric
 * handle index, or -1 when none / inline.
 *
 * Box extras (`resolver.getBoxExtras(node)` shape: `{ objectFit, objectPosition, clipPath, filter, backdropFilter,
 * fontVariantNumeric, animation, transition, textStroke }`): `buildRenderPlan` accepts an optional `boxExtrasOf(node)` (alias
 * `getBoxExtras`) provider, called at most once per node per plan. The record feeds
 * `normalizeStyle(raw, sideTables, extras)`:
 *   - `resolvedClipPath` / `clipBox` (M240): layout-box derived clip geometry left the BoxExtras
 *     contract (`BOX_EXTRAS_FIELDS` / `validateBoxExtrasRecord`). The runtime provider
 *     (`attachResolvedClipPath`) still stamps them onto the extras record, and plain styles may carry
 *     them explicitly (`style.resolvedClipPath` / `style.clipBox`); `mergeBoxExtrasFields` reads the
 *     computed pair from the explicit style fields first, then raw extras objects, and
 *     `normalizeBoxExtras` no longer emits them. The explicit normalized-style fields
 *     (`style.resolvedClipPath` / `style.clipBox`) remain the sole consumer channel; orphan geometry
 *     (no symbolic clip) is cleared here as before. Contract: `validateClipGeometryRecord`.
 *   - `fontStyle` / `whiteSpace` / `wordBreak` / `overflowWrap` (M819/M184): normalized keyword strings
 *     carried on plain and StyleRecord normalized styles. On the StyleRecord path the v2 `textExtras`
 *     row owns them when present+decoded (`whiteSpace` preserves `break-spaces`, which the frozen
 *     legacy slot folds to NORMAL); absent/undecodable rows fall back to the BoxExtras fields.
 *   - `objectFit` / `objectPosition`: extras supply normalized style fields when the raw style has no valid
 *     explicit `objectFit` AND the extras record carries a non-default fit declaration (`objectFit !== 'fill'`
 *     or `objectPosition !== '50% 50%'`). `getBoxExtras` returns a non-null record for any of the eight
 *     longhands (including inherited `font-variant-numeric`, `clip-path: none`, etc.) with the resolver
 *     default `objectFit: 'fill'`; that default-only form is never adopted, so unrelated extras leave legacy
 *     IMG sizing/clipping untouched. Non-default fit values (for example `object-fit: contain`) drive the M544
 *     object-fit geometry and content-box clipping as before. M184: a present+decoded v2 `images` row
 *     owns both fields and skips the extras reads; word 0 / undecodable rows keep this extras fallback.
 *   - `backdropFilter`: parsed `blur(...)` entries derive `style.backdropBlur` as the root sum of squares of the
 *     blur radii (`blur(8px)` = 8, `blur(3px) blur(4px)` = 5; non-blur chains or `[]` derive 0); a positive
 *     `backdropBlur` emits the M544 BACKDROP_BLUR item and `plan.backdropBlurs` mirror when no explicit raw
 *     `backdropBlur`/slot overrides an empty filter chain.
 *   - `clipPath` (structured object or null), `filter` / `backdropFilter` (cloned parsed function chains),
 *     `fontVariantNumeric` (keyword array or null), `animation` / `transition` (verbatim strings or null) are
 *     carried on every normalized style. Default-only metadata is dropped: an extras/raw `fontVariantNumeric`
 *     of exactly `['normal']` normalizes to null. Emitted element items expose the meaningful ones as metadata:
 *     `clipPath`, `filter`, `backdropFilter`, `fontVariantNumeric`. `clipPath` is the CSS clip-path value,
 *     distinct from the `clipRect` scissor rectangle. Absent/empty/default-only extras add no item fields.
 *   - `textStroke` (`-webkit-text-stroke`, M613/M625): the resolver/extras stroke is validated by
 *     `normalizeTextStrokeRecord` into `{ width, color: [r,g,b,a] }` and carried on every normalized
 *     style (`style.textStroke`, null when absent/invalid). GLYPH items expose it as `textStroke`
 *     (per-glyph quad stroke > run stroke > own/inherited style stroke, alpha premultiplied by the
 *     accumulated opacity); `renderPlanItemToInstanceFields` encodes it exactly like the air-render
 *     batcher (flag `GLYPH_STROKE`=64, `aExtra=[width, 1.5, 0, 0]`, stroke color in `aBorderColor`).
 *     `createAirRuntime` also forwards the style stroke into the atlas `emitGlyphQuads` options so
 *     quads expand. Absent stroke keeps plans and packed instances byte-identical.
 *   - `textOverflow` (M850/M1439): normalized keyword `'clip' | 'ellipsis' | null` from the plain style
 *     fields `textOverflow` / `text-overflow` (the 80-word StyleRecord has no slot). When the layout box
 *     handed to `layoutOf` flags `ellipsis` (M740/M790: a nowrap line already truncated by the layout
 *     measurer) and the effective style does not allow soft wrapping, glyph emission keeps only the
 *     longest glyph prefix whose PEN advance plus the U+2026 advance fits the layout content right edge
 *     (`contentW` channel, else the box right edge, also bounded by the active clip). Pen positions come
 *     from consecutive glyph cell x differences, so the per-glyph cell bearing padding never counts as
 *     advance; the layout's own `ellipsisText` prefix wins when it is a literal prefix of the run. The
 *     trailing ellipsis quad is the genuine U+2026 glyph (atlas UVs/page/color + pen advance) resolved
 *     per font style once per plan by shaping a synthetic `'……'` text node through the text provider
 *     (same pattern as pseudo content; the runtime provider rasterizes U+2026 into the atlas on
 *     demand). A U+2026 glyph already present in the run is reused (never a second one), and
 *     codePoint-less provider quads fall back to the legacy first-overflowing-glyph UV proxy. If even
 *     the ellipsis glyph does not fit, the run paints nothing. Truncated glyph items and their
 *     `textRuns` mirror carry the truncated text plus `ellipsis: true`. Without a flagged layout box
 *     the run paints in full (legacy path); multi-run text nodes ellipsize per run.
 *   - `textDecoration` (M850): normalized record `{ lines, style, color, thickness, offset }` parsed from
 *     the `text-decoration` shorthand or the `textDecorationLine` / `textDecorationStyle` /
 *     `textDecorationColor` / `textDecorationThickness` / `textUnderlineOffset` longhands (plain style
 *     fields, box extras raw fields, glyph/run records; `color: null` = currentColor). `lines` is the
 *     canonical-order subset of `underline` / `overline` / `line-through` / `blink`; `thickness` /
 *     `offset` are resolved px (null = auto). The nearest record wins (glyph > run > style > inherited
 *     from ancestors, mirroring text-stroke). After a run's glyphs, each painted line emits BOX items
 *     (role `'text-decoration'`, metadata `textDecoration: { line, style, color, thickness, offset }`)
 *     in layout space converted to screen px: underline below the baseline (ascent = 0.8 of the glyph
 *     line height, auto offset 0.1em), overline at the top of the em box, line-through at the x-height
 *     center; auto thickness is max(1px, 5% of font size). `double` paints two bars, `dotted` / `dashed`
 *     paint segmented bars, `wavy` paints a basic zigzag band (alternating half-wavelength bars
 *     offset by one thickness; wave tessellation is a renderer refinement),
 *     and `blink` paints nothing. `plan.textDecorations` mirrors `{ nodeId, itemIndex, line, style,
 *     rect, color, thickness }` per bar; `createDrawRenderPlan` remaps its indices like `textRuns`.
 *   - `::selection` (M871): normalized record `{ backgroundColor, color }` (`normalizeSelectionStyle`)
 *     from a `selectionStyle` / `'::selection'` style or box-extras declaration (CSS declaration
 *     string or record; the element's own `color`/`backgroundColor` never count). Selected glyphs
 *     arrive via provider metadata — per-glyph `selected` flags (`selected` / `isSelected` /
 *     scalar `selection: true`, any declared flag wins per run) or a run/node range —
 *     `selectionRange` / `selectedRange` `[start, end)` or a range-valued `selection`
 *     (treated purely as a range, never as a whole-run selection; code-point indices over
 *     the run's glyphs). The `{ lines }` layout-result path carries per-glyph flags verbatim
 *     and re-bases each line's range onto the flattened glyph list. Before a run's glyphs, consecutive
 *     selected glyphs on one baseline emit BOX items (role `'selection'`, metadata
 *     `selectionStyle`) in screen px colored by the declared record (nearest ancestor wins, mirroring
 *     text-stroke) or the platform default highlight `[0.2, 0.45, 0.85, 0.45]` when none is declared;
 *     a declared `color` also recolors the selected glyph fill (a solid text-fill/gradient fill still
 *     wins). Selected glyph items carry `selected: true`. `plan.selectionHighlights` mirrors
 *     `{ nodeId, itemIndex, rect, color, backgroundColor, foregroundColor? }` per box (plus `pseudo` for
 *     pseudo content); `createDrawRenderPlan` remaps its indices like `textDecorations`. No selection
 *     metadata keeps plans byte-identical apart from the empty mirror.
 *   - `transformOrigin` (M712): the resolver token object `{x, y, z}` (plus pixel/array forms) is validated by
 *     `normalizeTransformOriginRecord` into a cloned token carried on every normalized style; element/pseudo
 *     items expose it verbatim and `renderPlanItemToInstanceFields` resolves it against the item rect into
 *     `aMatLoc2.zw` so the shader pivots the baked matrix about the origin (CSS default 50% 50% for `.title-slash`
 *     skewX) instead of the top-left. Absent origins keep `aMatLoc2.zw = [0, 0]` byte-identically (legacy path).
 *   - Animation sampling (M639): when `buildRenderPlan` receives both a keyframes provider
 *     (`keyframesOf` / `getKeyframes`: function `(name) => frames | null`, Map, `{ name, frames }`
 *     array, or name-keyed object; frames are `[{ offset, declarations }]` as produced by
 *     `parseKeyframes`) and a virtual clock (`animationTimeMs` / `timeMs`, origin `animationStartMs`
 *     default 0), each element/pseudo style's `animation` shorthand (carried above) is sampled
 *     per frame via `sampleAnimatedStyle` (air-style sampler: delay/iteration/direction/fill +
 *     timing) and the animated `opacity` / `transform` / `color` / `background-color` /
 *     `border-color` replace the static values for that visit (descendants, shadows, gradients
 *     and backdrop-blur inherit through the accumulated opacity/matrix). The timing function
 *     eases each keyframe segment's local fraction. Missing clock or
 *     keyframes, unknown names, malformed records, and fill-none outside the active phase all
 *     fall through to the static style, so no-animation plans stay byte-identical.
 *   - Play-state / per-keyframe timing / easing range (M655): a record whose `playState` is
 *     `paused` freezes at the clock origin (elapsed 0; delay/fill still apply upstream), the
 *     honest stateless model for an animation paused since creation — resuming needs runtime
 *     state. A keyframe block's own `animation-timing-function` eases the segment starting at
 *     that block (CSS Animations), falling back to the animation-level function. Eased
 *     fractions are not clamped to [0, 1], so cubic-bezier overshoot/undershoot and
 *     `steps(jump-*)` starts reach transform/colors (opacity and color channels still clamp).
 *   - Multi-animation / coverage extensions (M670): `sampleAnimatedStyle` and the plan sampler
 *     also accept structured `animations` records (`style.animations` / `style.animationStyle.animations`,
 *     fed by `animationStyleOf(node, pseudo)` in the plan or `deps.animationStyleOf` /
 *     `deps.getAnimationStyle` / `styleResolver.getAnimationStyle` in runtime) and an explicit
 *     style `animationPlayState` / `'animation-play-state'` override (string or comma list, cycling).
 *     Animated paint properties extend to `background` shorthand color, `border-color` (1-4 shorthand,
 *     side longhands and `border`/`border-<side>` shorthands), `border-width` (`borderWidth` scalar
 *     plus `borderWidths` 4-tuple, paint-only without layout re-run), discrete `border-style`, and
 *     `box-shadow` (layer list returned as `shadowRef` object array, premultiplied color, transparent
 *     zero-length padding with matching `inset`, discrete flip on `inset` mismatch). Multiple records
 *     compose in order with later in-effect records winning per property and missing 0%/100% endpoints
 *     synthesizing from lower in-effect records before static style. Discrete fallbacks use eased
 *     progress (`steps()`-aware). Optional `animationPauseEntryOf` supplies per-node/pseudo elapsed
 *     arrays for runtime mid-flight pause/resume continuity; plans that sampled animations carry
 *     non-enumerable `AIR_PLAN_ANIMATION_META` (invisible to `deepEqual`/`Object.keys`/JSON).
 *   - Transition sampling (M699): when `buildRenderPlan` receives a `transitionRegistry`
 *     (`createTransitionRegistry()`) plus a virtual clock (`transitionTimeMs` / `timeMs`, origin
 *     `transitionStartMs` default 0), each element/pseudo visit diffs the previous computed
 *     `styleOf` record adopted by the registry (baseline pass: no transitions started, first
 *     sight paints computed values verbatim) against the current normalized style and starts
 *     interpolation tracks for changed properties matched by the after-change style's
 *     `transition` spec (`parseTransitionShorthand` over `style.transition`, or structured
 *     `style.transitions` / `style.transitionStyle.transitions` records from
 *     `transitionStyleOf(node, pseudo)` / `getTransitionStyle`). Covered paint properties mirror
 *     the animation sampler (`opacity`, `transform`, `color`, `background-color`, `border-color`,
 *     `border-width`, discrete `border-style`, `border-radius`, discrete `visibility`,
 *     `box-shadow` layers) with the same premultiplied/discrete/visibility rules (`border-radius`
 *     interpolates the full four-corner tuple; `border-width` keeps the scalar/uniform model).
 *     Normalized transition endpoints are already-resolved color arrays; raw `currentColor`
 *     tokens inside animated keyframes resolve via two-pass eval against the animated `color`
 *     (see `sampleAnimatedStyle`). Each track keeps old/new computed values, start time,
 *     duration/easing/delay; interrupting a running track retargets from its exact interpolated
 *     value at the interruption instant (CSS Transitions reversal adjustment is deliberately not
 *     modelled). Running tracks apply above the animation sampler (transitions composite after
 *     animations) and settled tracks are dropped without overrides, so settled plans stay
 *     byte-identical to the static path. Plans sampled with an active registry + clock carry
 *     non-enumerable `AIR_PLAN_TRANSITION_META` (visit/start/retarget/settle counters and
 *     `runningCount` for runtime frame drive); the registry also offers `pruneUnvisited(seen)` /
 *     `clear()` lifecycle hooks. Absent registry or clock leaves plans byte-identical and the
 *     registry untouched (plans without a clock never start tracks).
 *
 * `normalizeStyle(raw, sideTables, extras, v2?)` accepts an optional pre-fetched extras record directly.
 * `v2` is a StyleRecord v2 `Uint32Array(128)` or `{ styleRecordV2, sideTablesV2 }`; both schema rev 0
 * and schema rev 1 records are accepted. Rev 1 words 120..125 are validated fail-closed
 * (`displayOverride`/`textOverflow` enum ranges, `verticalAlign` unit/value consistency,
 * `transformPctFlags` mask and transforms-row agreement, reserved words 126..127 zero) and must not
 * contradict the paired legacy display / extras `text-overflow`; any violation rejects the stamp and
 * takes the legacy path. For a legacy
 * StyleRecord whose v2 words/rows agree with it (colour/font/spacing/geometry/opacity/z-index
 * words, display/overflow/text-align/white-space enums, shadow presence, and side-row payloads
 * checked against paired legacy handles/extras — including structured animation/transition
 * entries decoded and compared against the extras `animation`/`transition` shorthand strings),
 * paint/font/layout words and typed side rows (textExtras, shadows, filters,
 * backdropFilters, images, transforms, backgroundLayers, gradients, animations, clipShapes) are
 * preferred once the record+tables are accepted (M172): a row that is present and decodes owns its
 * style field (symbolic clip-path shape, filter, backdrop-filter, box/text shadows,
 * animation/transition shorthand + structured records, transform/transform-origin, background
 * layers), and the BoxExtras/extras reads for it are skipped; an absent (word 0) or undecodable row
 * keeps the legacy record/extras/side-table/provider fallback, which assembly recovery and the
 * display-list providers rely on. M184 extends the same ownership to the `images` row (word 119:
 * `objectFit` / `objectPosition`) and the `textExtras` row (word 117: `textStroke`, `textFillColor`,
 * `fontVariantNumeric`, `fontStyle`, `whiteSpace` incl. `break-spaces`, `wordBreak`, `overflowWrap`):
 * a present+decoded row skips those BoxExtras fields, while an absent (word 0) or undecodable row
 * falls back to extras. Unrepresented fields stay on the legacy path (textOverflow/decoration/selection, mix-blend/isolation,
 * backgroundClip, textGradient, radial gradients with authored descriptor, conic gradients, and the
 * M240 explicit clip-geometry computed channel `resolvedClipPath`/`clipBox`). A v2-only input (no extras record at
 * all) trusts a present row as the sole source. `buildRenderPlan` also accepts optional
 * `styleRecordV2Of(node, pseudo)` and `styleRecordV2SideTables` (or `sideTablesV2`) inputs and reads
 * the resolver-stamped `node.styleRecordV2` when no provider is given; explicit `boxExtrasOf` /
 * `backgroundLayersOf` values supply the fallback for absent/undecodable rows and the residual
 * blend/isolation fields.
 * Family-list fields win on pre-normalized input: a non-empty `fontFamilyList` (or `fontFamilyCss` when
 * the list field is absent/empty) supplies the chain, `fontFamily` only supplies the list when both are
 * absent and its parsed first name otherwise derives from the preserved list, so normalizing an
 * already-normalized style keeps the complete chain.
 *
 * Background image layers (M574): `buildRenderPlan` consumes the air-style `parseBackgroundImageLayers` metadata
 * (`[{ type: 'gradient', gradient }, { type: 'url', url }]`, CSS first layer topmost) from one of:
 *   - the normalized style `backgroundLayers` field (fed by `boxExtras.backgroundLayers` / `background_layers`,
 *     a pseudo descriptor's `backgroundLayers`, or a plain style object `backgroundLayers`); or
 *   - optional providers `backgroundLayersOf(node)` (alias `getBackgroundLayers`) for elements and
 *     `pseudoBackgroundLayersOf(node, pseudo)` (alias `getPseudoBackgroundLayers`) for `::before`/`::after`,
 *     for example `(node) => styleResolver.getBackgroundLayers(node)`. Element results are cached per node per
 *     plan, pseudo results per origin + pseudo; provider exceptions are swallowed as null. Providers are not
 *     called for a node whose normalized style already carries `backgroundLayers`. The air-style interned
 *     `sideTables.backgroundLayers` array carries no per-node handle in the StyleRecord, so node-keyed
 *     `getBackgroundLayers` (auto-wired by the runtime) is the supported bridge to that side table.
 * The legacy `GRAD_REF` / `BG_IMAGE_RES_ID` paint path stays byte-identical whenever the resolved list is
 * absent, empty, has no valid gradient layer, or is a single `url()` layer with a legacy `BG_IMAGE_RES_ID`
 * ref, so side-table-only plans keep exactly their historical items and `plan.backgroundLayers` stays `[]`.
 * When the list carries at least one gradient layer, or multiple layers with a paintable `url()` layer, the
 * whole list is painted as background layers: the last CSS layer first (bottom) and the first CSS layer last
 * (top) — so `background-image: A, B` emits B before A and A ends up on top; each
 * gradient layer emits `LINEAR_GRAD` / `RADIAL_GRAD` items over the element/pseudo box using the legacy shader
 * fields (`extra`, `uvRect`, `gradient.stopBase/stopCount`, opacity-scaled stops in `plan.gradTable`).
 *   - `px` / `em` (element font-size) / `rem` (`rootFontSize` option, default 16) / `vw` / `vh` stop lengths
 *     resolve to gradient-line fractions (`|w·sin θ|+|h·cos θ|` for linear; ending-shape horizontal radius `rx`
 *     for radial). Prefixed `-webkit-` / `-moz-` / `-ms-` gradients and `to <side>` / `to <corner>` keyword
 *     directions are consumed from the parsed metadata; a raw linear layer without a finite `angle` may also
 *     carry a `direction` string (`to right` and legacy bare/`from` side keywords, e.g. `from bottom` = 0deg).
 *     air-style `parseGradient` only emits a numeric angle for angle units and `to <side>` / `<corner>`
 *     keyword forms; a bare legacy `-webkit-linear-gradient(top, ...)` value fails upstream parsing and stays
 *     metadata-absent (legacy path unchanged). Unresolvable lengths distribute as omitted positions and record
 *     `gradientFallback: 'length-stop-unresolved'`.
 *   - A visible `background-color` paints as a `BOX` role `background` item below the layers, then the layer items
 *     bottom-to-top, then the border `BOX` (layer-free plans keep the legacy single box behavior).
 *   - Repeating gradients: the period is `last - first` stop offset per CSS Images 3 §3.3, anchored at the
 *     first stop (§3.4.3 fixup keeps negative positions; repeats extend in both directions). A period
 *     spanning the whole line stays one `GRADIENT_REPEAT` item when the stops already lie in `[0, 1]`
 *     (legacy-compatible); a period ≥ 1 that overflows or starts past 0 clips the phase-shifted ramp
 *     (including the preceding-cycle segment before the first stop) to `[0, 1]`
 *     (`gradientRepeat: 'clipped'`). Radial gradients with 0 < period < 1 scale stops by `1/period`
 *     (cycle-relative) and radii by `period` (`gradientRepeat: 'scaled'`); a nonzero first stop there
 *     cannot be expressed by one `fract()` item and records `gradientFallback: 'cycle-phase'` with the
 *     cycle-relative scaled stops/radii. Axis-aligned linear gradients with 0 < period < 1 and a zero
 *     radius tile the box into repeated gradient quads in gradient-line start order (`tileIndex`,
 *     `tileCount`, `gradientRepeat: 'tiles'`): tiles are phased by the first stop (a partial
 *     preceding-cycle head tile when the first-stop phase inside its cycle is positive) with
 *     cycle-relative stops on cycle-aligned tiles and CSS-span slices on the rest (negative or
 *     beyond-line first stops), and the remainder tile slices stops to its visible cycle fraction.
 *     Slice endpoints resolve on the authored stops at the CSS cycle phase so hard-stop pairs on a cut
 *     keep their interior color. Angled repeating gradients, rounded boxes
 *     (`radius` any > 0), and tile counts above `maxGradientRepeatTiles` (default 512, clamped to 4096)
 *     fall back to one `GRADIENT_REPEAT` item documented with `gradientRepeat: 'fallback'`,
 *     `gradientFallback` (`angled-repeating` / `rounded-corners` / `tile-budget` / `zero-period` /
 *     `length-stop-unresolved`).
 *   - `url()` layers in a gradient-bearing or multi-layer list paint as `TEXTURE_QUAD` role `background-image`
 *     items in reverse CSS order when `resourceMap` resolves the URL, otherwise they stay metadata-only
 *     (`reason: 'resource-unresolved'`). A single-url list with no legacy image ref also paints through the
 *     layer path (with its `plan.backgroundLayers` mirror).
 *   - Multi-layer items carry `layerIndex` (CSS layer index, 0 = topmost) and `layerCount`. `plan.backgroundLayers`
 *     mirrors every node painted through the layer path as `{ nodeId, pseudo?, layerCount, layers: [{ index, type,
 *     repeat?, paint, itemIndex?, itemCount?, tileCount?, gradientRepeat?, gradientFallback?, reason?, url? }] }`
 *     in CSS layer order (`paint`: `single` / `tiles` / `scaled` / `fallback` / `image` / `metadata-only`);
 *     `createDrawRenderPlan` remaps each mirror `itemIndex` when backdrop-blur items are excluded.
 *   - `background-clip: text` gradient fill (M791): under `clip: text` the gradient layer is never emitted
 *     as a background quad; glyphs instead take the gradient color evaluated at each glyph center against
 *     the element-box frame (the source stays on `plan.backgroundClipText[i].textGradient` and on each
 *     affected glyph item as `textGradient`, cloned per item). Precedence per glyph: explicit solid
 *     `textFillColor` (glyph/run/style) wins, then the gradient sample, then run/glyph/style color. The
 *     source resolves from the topmost valid gradient layer, else an explicit `textGradient` style/box
 *     record, else the legacy `GRAD_REF`. A pseudo placeholder (no glyphs) samples the gradient at the
 *     content-box center. Plans without `clip: text` or without a gradient source are byte-identical.
 *
 * Renderer draw views: `RENDER_KIND.BACKDROP_BLUR` items are composite-pass inputs (`plan.items` /
 * `plan.backdropBlurs`), not textured draws. `createDrawRenderPlan(plan)` returns `plan` unchanged when no
 * backdrop-blur item exists and otherwise returns a draw view whose `items`, `boxes`, `textRuns`, `images`,
 * `itemCount` and `texturePages` exclude them (indices remapped) while keeping the full `backdropBlurs`
 * mirror; `air-runtime` packs and hands this view to the renderer while composite receives the full plan.
 *
 * Instance packing: `packRenderPlan(plan, { writeInstance?, clipTableBuilder?, clipTable? })` produces one
 * 40-float instance per item, aligned to `air-contracts/instance-layout.mjs` and the WebGL2 shader slot
 * contract (ADR-026). M1420: concrete clip-path geometry is interned at pack time so prepacked/sliced draw
 * paths (including runtime cumulative backdrop-segment replay where the renderer canonical-repack gate is
 * skipped because the packed prefix length differs from the full draw-view item count) carry CLIP_PATH +
 * valid clip-table slot indices instead of silently dropping polygon clipping. Each item's own
 * `resolvedClipPath` wins, an explicit `clipSlot`/`clipHandle` is caller-owned, and plain descendants inherit
 * through the plan tree ancestry maps (`nodeParentIds`/`nodeClipShapes`) when published, else the paint-order
 * containment fallback — mirroring renderer.mjs M788 R2 / M1415. When any clip shape/slot is present the noted
 * result carries `clipTable` (a ClipShapeTableBuilder descriptor) for the renderer to upload/bind; the builder
 * is shared across calls that reuse the same `options` object, pass an explicit `clipTableBuilder`, or share
 * a plan-carried clip ancestry map (`nodeClipShapes`/`nodeParentIds`) — including object-spread option clones
 * and frozen options, via an enumerable own Symbol context on the options object (P2-1) — so slot indices stay
 * consistent when segment packs are concatenated into one cumulative buffer. Clip-free plans (no resolved
 * shape, no clip signal, no ancestry shapes) skip the clip pass and keep their exact prior result shape and
 * byte-identical packed buffer.
 *
 * Field layout:
 *   aPosSize=[x,y,w,h] | aMatLoc1=[a,b,c,d] aMatLoc2=[tx,ty,originX,originY] | aRadius=[tl,tr,br,bl]
 *   aColor=non-premultiplied RGBA 0..1 | aParams=[kind, texOrAtlasPage, auxHandle, flags]
 *   aExtra=[slot0, slot1, slot2, slot3]:
 *     BOX / border: [borderWidth, borderPattern, 0, 0] (M1391: borderPattern 0 solid,
 *       2 dashed, 3 dotted in aExtra[EXTRA_SLOTS.borderPattern]; dashed/dotted border
 *       items carry `borderStyle` + an explicit `aExtra` quad so batch.mjs repack keeps
 *       the slot; solid/none borders stay [borderWidth, 0, 0, 0]). M1391 rework:
 *       non-uniform dashed/dotted BOX items additionally carry the four widths in
 *       `uvRect`/`aUVRect` ([top, right, bottom, left] CSS px; uniform dashed uses
 *       the [0, 0, 0, 0] sentinel) and omit `borderWidths`, so batch.mjs keeps the
 *       uniform fast path and the shader masks per side (solid non-uniform still
 *       decomposes into strips there, byte-identical);
 *     BOX + OUTER_SHADOW / INSET_SHADOW flag: [blur, spread, offsetX, offsetY] on the unexpanded element rect;
 *     LINEAR_GRAD: [angleDeg, stopBase, stopCount, borderWidth];
 *     RADIAL_GRAD: [rx, ry, centerX, centerY] with aUVRect=[stopBase, stopCount, 0, 0];
 *     BACKDROP_BLUR: [blurPx, 0, 0, 0] (aUVRect carries the backdrop UV, full-image by default);
 *     other texture kinds (TEXTURE_QUAD / GLYPH / ...): unused, zeros.
 *   aBorderColor=RGBA 0..1 | aClipRect=[x,y,w,h] or [0,0,-1,0] when unclipped | aUVRect=[u0,v0,u1,v1].
 * Gradient stops are laid out in `plan.gradTable` (packed into `packed.gradTable`): 2 texels (8 floats) per stop,
 * `[r,g,b,a]` followed by `[pos,0,0,0]`, matching the shader `uGradTable` contract. Stop alpha is scaled by the
 * element's accumulated opacity (the shader reads gradient color exclusively from `uGradTable`). Passing a
 * shared `gradTableBuilder` (see `createGradientTableBuilder`) reuses the backing `Float32Array` and descriptor
 * identity across frames and bumps `version` only when stop data changes; plans without gradients emit
 * `gradTable: null` so renderers bind their default table instead of allocating/uploads.
 *
 * Pseudo-elements (M565): `buildRenderPlan` accepts an optional `pseudoElements` paint input; absent, null,
 * empty or resolver-returning-nothing input leaves the plan byte-identical to the element-only path.
 * Accepted container shapes:
 *   - an array (or Set) of descriptor records;
 *   - a Map keyed by origin node (or integer nodeId) whose values are a descriptor, an array of descriptors
 *     or a pseudo-keyed record `{ '::before'?: descriptor|descriptor[], '::after'?: ... }`. In a
 *     pseudo-keyed record, keys that are not `::before` / `::after` (e.g. `::placeholder`, `::marker`
 *     entries of a broader pseudo dictionary) are skipped individually; recognized entries still paint;
 *   - one descriptor record;
 *   - a resolver function `(originNode)` returning any of the above. Resolver output is collected in a
 *     pre-pass over the visited elements (text nodes, `display: none` subtrees and depth beyond the plan
 *     limit are skipped; each visited element is queried once, in paint order) before the paint walk, so
 *     returned descriptors default their origin to that element when no explicit `originNode` is present,
 *     while an explicit `originNode` — node object or integer nodeId — is honored and painted at its own
 *     origin in its natural paint position. Descriptors may therefore target descendants, ancestors or
 *     earlier siblings regardless of which visited element returned them. Resolver output is
 *     deduplicated per resolved origin + pseudo (object and matching integer nodeId forms count as the
 *     same origin); the first descriptor returned for an origin's `::before` or `::after` wins and later
 *     returns of the same pseudo are ignored, so returning one shared/precomputed
 *     `preparePseudoElements` batch from every call paints each descriptor exactly once and is skipped
 *     by identity on later visits (the pre-pass stays linear in visits; only survivors are normalized).
 * Descriptors for one origin may mix node-object and integer-nodeId `originNode` forms; both forms are
 * merged per origin and sorted by `(order, input position)`.
 * Descriptor record contract:
 *   {
 *     originNode,        // originating element node, or integer nodeId (Map keys / resolver calls may supply
 *                        // it instead); descriptors for origins outside the visited tree are not painted
 *     pseudo,            // '::before' | '::after' (also ':before' / ':after' / 'before' / 'after'); any other
 *                        // pseudo-element name is ignored
 *     style,             // raw style: StyleRecord ({ buffer, f32, u32, i32 }) or plain resolved style object;
 *                        // normalized once through the shared normalizeStyle(raw, sideTables, extras) path
 *     layoutBox,         // { x, y, w, h } / [x, y, w, h] in layout logical px (same space as layoutOf); null or
 *                        // an invalid (non-finite / unparseable) box falls back to the origin element's layout
 *                        // rect; a zero or negative-size box paints nothing (no box items and no content)
 *     content?,          // resolved text or CSS content string; a quoted CSS string literal (or adjacent
 *                        // literal sequence) is decoded once, `none` / `normal` / quote keywords and any
 *                        // value carrying an attr(...) / counter(...) / url(...) function outside quotes
 *                        // produce no text; already-resolved plain text is preserved as given (including
 *                        // meaningful leading/trailing spaces)
 *     text?,             // explicit text override; non-empty text wins over content
 *     order?,            // finite sort key among descriptors of the same origin + pseudo; defaults to the
 *                        // descriptor's input position; equal keys tie-break by input position
 *     runs? / textRuns? / contentRuns? / glyphs?, // optional precomputed content runs/glyphs (first present
 *                        // wins; same shapes as text-provider output, bypasses the provider call)
 *     clipRect?,         // optional extra clip in layout logical px, intersected with the origin clip
 *     boxExtras?,        // optional box-extras record fed to normalizeStyle for this pseudo
 *   }
 * Normalization: extras are `descriptor.boxExtras`, else `pseudoBoxExtrasOf(originNode, pseudo)` (alias
 * `getPseudoBoxExtras`) when that optional provider is supplied, else null; `boxExtrasOf` is never applied to
 * pseudo-elements (its record describes the origin element). Paint emission:
 *   - background / border / shadow / gradient / background-image / backdrop-blur items reuse the element
 *     paint path (same roles, field layout, side-table lookups, gradient-table stops, `boxes` / `images` /
 *     `backdropBlurs` mirrors) with the pseudo box rect, pseudo transform (`matrix`), pseudo radius/border/
 *     colors and opacity = accumulated origin opacity * pseudo opacity. Element IMG quads are never emitted
 *     for pseudo-elements;
 *   - the pseudo box is the descriptor `layoutBox` (normalized) or the origin's layout rect; `clipRect` is
 *     the origin's child clip (origin overflow content box intersected with ancestor clips, scroll
 *     subtracted) further intersected with `descriptor.clipRect` when present; boxes outside the clip emit
 *     no box items and shadows are culled against that clip like elements;
 *   - content text: when content is non-empty (or descriptor `runs`/`glyphs` are supplied), a synthetic text
 *     node `{ nodeId: originId, nodeType: 3, tagName: '#TEXT', textContent: content, pseudo, originNode }` is
 *     handed to the existing text provider (`textRunsProvider` / `fontGlyphsOf` / runtime adapter) with
 *     provider context `{ node, style, rawStyle, rect, viewport, pseudo, originNode, content, descriptor }`
 *     where `rect` is the pseudo **content box** (M625: descriptor/origin border box inset by the
 *     pseudo style's border widths + padding widths, falling back to the border box when the insets
 *     would invert it), so M514 `lines` results anchor at the content origin rather than the border
 *     origin; the placeholder box below uses the same content rect;
 *     descriptor `runs` / `glyphs` bypass the provider. Resulting glyph runs emit GLYPH items through the
 *     existing emission path and mirror into `plan.textRuns` with `nodeId` + `pseudo` fields. When no run
 *     yields any glyph (no provider, provider returns null, or runs carry zero glyphs) the placeholder box
 *     contract applies: one BOX item role `'pseudo-content'` with `rect` = pseudo content box, `color` = pseudo
 *     style color scaled by accumulated opacity, `text` = content, `opacity`, `fontSize`, `letterSpacing`,
 *     `placeholder: true` and `pseudo`, plus a matching `plan.boxes` entry (`role: 'pseudo-content'`,
 *     `text`, `placeholder: true`, `pseudo`). Runs whose glyphs are all clipped emit neither glyphs nor a
 *     placeholder;
 *   - `::before` acts as the origin's first generated child and `::after` as its last: both join the same
 *     sibling ordering as real children (negative zIndex ascending, then zIndex 0 in order, then positive
 *     zIndex ascending; ties break by child order, so `::before` precedes all children of equal z and
 *     `::after` follows them). Pseudo style `display: none` is skipped; visibility follows the element
 *     rule (`visibilityExplicit` ? pseudo visibility === visible : inherited from the origin context) and a
 *     `display: none` origin skips its pseudo-elements entirely;
 *   - `plan.boxes`, `plan.images`, `plan.textRuns` and `plan.backdropBlurs` entries produced for a pseudo
 *     carry `pseudo` (their `nodeId` is the origin node id); items carry `pseudo` at the end of the item
 *     record. Non-pseudo items / entries gain no fields;
 *   - deterministic: descriptors sort by `(order, input position)` per origin and pseudo and identical
 *     input reproduces identical item order, rects, colors and gradient stops.
 *
 * `preparePseudoElements(root, { getPseudoStyle, layoutPseudoBox?, contentOf? / getPseudoContent?,
 * boxExtrasOf? / getPseudoBoxExtras? })` (M565): walks `root` in pre-order (`childNodes`, else `children`),
 * calls `getPseudoStyle(element, '::before')` then `getPseudoStyle(element, '::after')` for every element
 * node (`nodeType === 1` or a tagName not starting with '#'), keeps non-null results and returns an array of
 * descriptor records ready for `buildRenderPlan({ pseudoElements })`. `getPseudoStyle` may return a
 * StyleRecord, a plain style object, or a wrapper `{ style, content?, text?, layoutBox?, boxExtras?,
 * runs? / glyphs?, clipRect? }` so a resolver record can travel with its resolved content and geometry.
 * Defaults: `layoutBox` = `normalizeRect(layoutPseudoBox(element, pseudo, style))` when supplied, else null;
 * `content` = explicit `text`, else explicit `content`, else `contentOf(element, pseudo, style)` (string or
 * `{ content?, text? }`), else ''; `order` = 0, 1, 2, ... in visit order. Content is passed through verbatim
 * (buildRenderPlan performs the single decode); box extras come from `boxExtrasOf(element, pseudo, style)`
 * when supplied. A non-object `root` or missing `getPseudoStyle` throws TypeError.
 *
 * Wiring the helper into the engine (follow-up outside this module): `src/air-assembly/assembly.mjs` (or the
 * boot layer) builds descriptors per frame and passes them to the runtime as `deps.pseudoElements` (the
 * runtime forwards the value verbatim to `buildRenderPlan`; direct `buildRenderPlan` callers pass
 * `pseudoElements` themselves):
 *   preparePseudoElements(root, {
 *     getPseudoStyle: (node, pseudo) => styleResolver.resolvePseudo(node, pseudo, { viewport, pseudoStates }),
 *     getPseudoContent: (node, pseudo) => resolvedPseudoContent(node, pseudo), // StyleResolver records carry no content slot
 *     layoutPseudoBox: (node, pseudo) => layoutOfPseudo(node, pseudo),          // once air-layout exposes pseudo boxes
 *     boxExtrasOf: (node, pseudo) => styleResolver.getBoxExtras(node, pseudo),
 *   });
 * Until `air-layout` produces pseudo boxes, omit `layoutPseudoBox`: descriptors carry `layoutBox: null` and
 * pseudo paint falls back to the origin element's layout rect (card bars / bullets paint at the origin box;
 * labels paint as placeholder boxes where no glyph provider handles the synthetic text node). Once layout
 * exposes pseudo geometry in the same logical px space as `layoutOf`, supplying `layoutPseudoBox` is enough.
 * Passing a resolver function directly as `pseudoElements` is the alternative when enumeration should follow
 * only the elements the plan actually visits.
 */
import {
  AUX_NONE,
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  STYLE_STRIDE_U32,
  STYLE_U32,
  TEXT_ALIGN,
  TEXT_TRANSFORM,
  VISIBILITY,
  WHITE_SPACE,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV0_RESERVED_WORDS,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_CLIP_RADIUS_KEYWORD,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FILL_RULE,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_GRADIENT_SIZE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_UNIT,
  SIDE_V2_WORD_BREAK,
} from '../air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_PAINT_WORD, getStyleRecordV2Interner } from '../air-style/style-record-v2-emit.mjs';
import {
  createAnimTransitionRegistry,
  decodeRowOverrides,
  encodeKey1Keyframes,
  isAnimKernelAdapter,
  isAnimKernelAdapterError,
  keyframesFromLookup,
  packUst1SideTables,
  pseudoCodeOf,
  resolveAnimKernelAdapter,
} from './anim-kernel-adapter.mjs';
import { NODE_FLAGS } from '../air-contracts/abi.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
  writeInstance,
} from '../air-contracts/instance-layout.mjs';
import { ClipShapeTableBuilder } from '../air-render/batch.mjs';
import { parseFontFamilyList as parseCssFontFamilyList } from '../air-font-stack/index.mjs';
import { SVG_NS } from '../air-vnode/helpers.mjs';
import {
  OVERFLOW_WRAP_KEYWORDS,
  WHITE_SPACE_KEYWORDS,
  WORD_BREAK_KEYWORDS,
  evaluateTimingFunction,
  expandShorthand,
  parseAnimationShorthand,
  parseColor,
  parseFontStyle,
  parseLength,
  parseShadowList,
  parseTransitionShorthand,
  resolveClipPath,
  resolveLength,
  sampleAnimationProgress,
  serializeAnimationShorthand,
  serializeTransitionShorthand,
  splitTopLevel,
  splitValueTokens,
} from '../air-style/values.mjs';
import {
  parseTransform as parseCssTransform,
  resolveTransformPercentMatrix,
} from '../air-style/resolver.mjs';
import { buildFilterState } from '../air-composite/filters.mjs';
import { classifyLayerBlendMode, LINEAR_BLEND_MODES } from '../air-composite/group-layer.mjs';
import { RenderContractError } from '../air-contracts/scene-validate.mjs';

// M1474: CSS `mix-blend-mode` / `isolation` group isolation. The accepted
// keyword set is the 15 CSS Compositing and Blending Level 1 blend keywords
// plus `plus-lighter` (group-layer fixed-function alias), each gated through
// air-composite group-layer's `classifyLayerBlendMode` support verdict.
// Unsupported keywords fail the plan build with a typed RenderContractError
// (blueprint §4.5) instead of silently degrading to `normal`.
const MIX_BLEND_GROUP_KEYWORDS = new Set(['normal', ...LINEAR_BLEND_MODES, 'plus-lighter']);
export const GROUP_ROLE_OPEN = 'group-open';
export const GROUP_ROLE_CLOSE = 'group-close';

const MIX_BLEND_STYLE_KEYS = Object.freeze(['mixBlendMode', 'mix-blend-mode', 'mix_blend_mode']);
const ISOLATION_STYLE_KEYS = Object.freeze(['isolation']);

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 1, 0, 0]);
const DEFAULT_UV = Object.freeze([0, 0, 1, 1]);
const TRANSPARENT = Object.freeze([0, 0, 0, 0]);
const DEFAULT_COLOR = Object.freeze([0, 0, 0, 1]);
const ZERO4 = Object.freeze([0, 0, 0, 0]);
const NO_CLIP = Object.freeze([0, 0, -1, 0]);
const MAX_DEPTH = 512;

export const AIR_RUNTIME_GLYPHS_UNAVAILABLE = 'AIR_RUNTIME_GLYPHS_UNAVAILABLE';

// Non-enumerable plan metadata describing sampled animation activity for the runtime's
// per-frame animation drive (keeps Object.keys / assert.deepEqual / JSON plans byte-identical).
export const AIR_PLAN_ANIMATION_META = Symbol('airRuntimeAnimationMeta');

// Non-enumerable plan metadata describing running transition tracks (mirrors the animation meta
// channel above; keeps plans byte-identical to deepEqual / Object.keys / JSON).
export const AIR_PLAN_TRANSITION_META = Symbol('airRuntimeTransitionMeta');

export function createGlyphsUnavailableError(detail) {
  const error = new Error(`${AIR_RUNTIME_GLYPHS_UNAVAILABLE}: ${detail}`);
  error.code = AIR_RUNTIME_GLYPHS_UNAVAILABLE;
  return error;
}

function readKeyedPaintField(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (let i = 0; i < keys.length; i++) {
    try {
      const value = source[keys[i]];
      if (value !== undefined && value !== null) return value;
    } catch (_keyedPaintReadError) { /* hostile getter: treat as absent */ }
  }
  return undefined;
}

function normalizeMixBlendModePaint(raw) {
  if (raw === undefined || raw === null) return 'normal';
  if (typeof raw !== 'string') return raw;
  const token = raw.trim().toLowerCase();
  return token === '' ? 'normal' : token;
}

function normalizeIsolationPaint(raw) {
  if (raw === undefined || raw === null) return 'auto';
  if (typeof raw !== 'string') return raw;
  const token = raw.trim().toLowerCase();
  return token === '' ? 'auto' : token;
}

/**
 * Pure (M1474): whether a `mix-blend-mode` keyword is supported by the group
 * execution path. CSS Compositing Level 1 keywords (plus `plus-lighter`) must
 * also classify as supported through air-composite group-layer's
 * `classifyLayerBlendMode` (the same table `beginGroup` enforces). Never throws.
 */
export function isSupportedMixBlendModeKeyword(keyword) {
  if (typeof keyword !== 'string') return false;
  const token = keyword.trim().toLowerCase();
  if (!MIX_BLEND_GROUP_KEYWORDS.has(token)) return false;
  try {
    return classifyLayerBlendMode(token).supported === true;
  } catch (_blendClassifyError) {
    return false;
  }
}

function describeContractValue(value) {
  try {
    if (typeof value === 'string') {
      const trimmed = value.length > 64 ? `${value.slice(0, 64)}...` : value;
      return JSON.stringify(trimmed);
    }
    const rendered = String(value);
    return `${typeof value} ${rendered.length > 64 ? `${rendered.slice(0, 64)}...` : rendered}`;
  } catch (_describeError) {
    return 'unreadable';
  }
}

function blendIsolationContractError(nodeId, field, value, reason) {
  return new RenderContractError([{
    index: null,
    nodeId: nodeId === undefined || nodeId === null || nodeId < 0 ? null : nodeId,
    field,
    reason,
    valueSummary: describeContractValue(value),
  }], 0);
}

function resolveBlendIsolationForStyle(style, nodeId) {
  const rawMix = style && style.mixBlendMode !== undefined ? style.mixBlendMode : 'normal';
  const mixToken = typeof rawMix === 'string' ? rawMix.trim().toLowerCase() : rawMix;
  const mixBlendMode = mixToken === '' ? 'normal' : mixToken;
  if (!isSupportedMixBlendModeKeyword(mixBlendMode)) {
    throw blendIsolationContractError(
      nodeId,
      'mix-blend-mode',
      rawMix,
      `unsupported mix-blend-mode keyword (group-layer classifyLayerBlendMode reports unsupported; supported: normal, ${LINEAR_BLEND_MODES.join(', ')}, plus-lighter)`,
    );
  }
  const rawIsolation = style && style.isolation !== undefined ? style.isolation : 'auto';
  const isolationToken = typeof rawIsolation === 'string' ? rawIsolation.trim().toLowerCase() : rawIsolation;
  const isolation = isolationToken === '' ? 'auto' : isolationToken;
  if (isolation !== 'auto' && isolation !== 'isolate') {
    throw blendIsolationContractError(nodeId, 'isolation', rawIsolation, 'unsupported isolation keyword (supported: auto, isolate)');
  }
  return { mixBlendMode, isolation };
}

export const INSTANCE_FLAGS = Object.freeze({
  NONE: 0,
  OUTER_SHADOW: 1,
  INSET_SHADOW: 2,
  ALPHA_FROM_R: 4,
  GRADIENT_REPEAT: 8,
  UV_FLIP_Y: 16,
  GLYPH_STROKE: 64,
  // M1420: polygon clip-path slot flag (matches air-render/shaders.mjs
  // INSTANCE_FLAGS.CLIP_PATH; aParams.z carries the clip table row slot).
  CLIP_PATH: 128,
});

// M1461: adapt one canonical air-style `parseShadowList` layer record
// (`{ offsetX, offsetY, blur, spread, color: { r, g, b, a }, inset }`) to the
// runtime shadow layer shape (`{ x, y, blur, spread, color: [r, g, b, a],
// inset }`). Geometry is finitized with blur clamped >= 0 and color channels
// clamped to 0..1, matching the legacy hand-written mapping.
function canonicalShadowLayerToRuntimeLayer(layer) {
  const c = layer && typeof layer.color === 'object' && layer.color !== null ? layer.color : null;
  return {
    x: finiteOr(layer ? layer.offsetX : 0, 0),
    y: finiteOr(layer ? layer.offsetY : 0, 0),
    blur: Math.max(0, finiteOr(layer ? layer.blur : 0, 0)),
    spread: finiteOr(layer ? layer.spread : 0, 0),
    color: [
      clamp01(c ? Number(c.r) : 0),
      clamp01(c ? Number(c.g) : 0),
      clamp01(c ? Number(c.b) : 0),
      clamp01(c ? Number(c.a) : 0),
    ],
    inset: !!(layer && layer.inset === true),
  };
}

// CSS `text-shadow` declaration strings (`0 0 36px rgba(255, 203, 99, .18)`,
// `0 0 28px rgba(...), 0 4px 0 rgba(...)`, `none`) normalize through
// air-style's canonical `parseShadowList` owner. The static normalizer has no
// layout context, so only px lengths resolve (relative units reject the
// declaration), matching the animated endpoint parser. Spread/inset reject
// the declaration (CSS text-shadow has neither). Layered `{ x, y, blur,
// color }` output keeps the blur radius intact for glyph items and the
// renderer repack.
function parseTextShadowCssString(raw) {
  const text = String(raw).trim();
  if (!text || text.toLowerCase() === 'none') return [];
  let parsed = null;
  try {
    parsed = parseShadowList(text, { currentColor: { r: 0, g: 0, b: 0, a: 1 } });
  } catch (_e) {
    return [];
  }
  if (!Array.isArray(parsed) || shadowHasPercentageLength(text)) return [];
  const out = [];
  for (const layer of parsed) {
    if (!layer || typeof layer !== 'object') return [];
    if (layer.inset === true || (Number.isFinite(layer.spread) && layer.spread !== 0)) return [];
    const x = Number(layer.offsetX);
    const y = Number(layer.offsetY);
    const blur = Number(layer.blur);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur) || blur < 0) continue;
    const runtime = canonicalShadowLayerToRuntimeLayer(layer);
    if (!runtime.color.every(Number.isFinite) || !(runtime.color[3] > 0)) continue;
    out.push({ x: runtime.x, y: runtime.y, blur: runtime.blur, color: runtime.color });
  }
  return out;
}

// M700 (M684 F6): normalize one static `text-shadow` layer list into the
// runtime form `[{ x, y, blur, color: [r,g,b,a] }]` (spread/inset dropped:
// neither exists for text-shadow). Accepts resolver shapes
// (`{ offsetX, offsetY, blur, color: {r,g,b,a} }`), runtime shapes
// (`{ x, y, blur, color: [r,g,b,a] }`), flat tuples
// `[x, y, blur, spread, color]`, grouped side-table entries
// (`{ textShadow: [...] }`), and CSS declaration strings. Colors read through
// normalizeColor4 (string colors rejected inside layer objects, like
// normalizeTextStrokeRecord). Returns [] for absent/malformed input; layers
// with non-finite geometry or a fully transparent/unparseable color are
// dropped. Never throws.
export function normalizeTextShadowLayers(raw) {
  if (raw === null || raw === undefined) return [];
  if (typeof raw === 'string') return parseTextShadowCssString(raw);
  const toLayer = (layer) => {
    try {
      if (!layer || typeof layer !== 'object') return null;
      let x;
      let y;
      let blur;
      let colorRaw;
      if (Array.isArray(layer) || ArrayBuffer.isView(layer)) {
        x = Number(layer[0]);
        y = Number(layer[1]);
        blur = Math.max(0, finiteOr(Number(layer[2]), 0));
        colorRaw = layer[4];
      } else {
        x = Number(layer.x !== undefined ? layer.x : layer.offsetX);
        y = Number(layer.y !== undefined ? layer.y : layer.offsetY);
        const blurRaw = layer.blur !== undefined ? layer.blur
          : (layer.blurRadius !== undefined ? layer.blurRadius : 0);
        blur = Math.max(0, finiteOr(blurRaw, 0));
        colorRaw = layer.color;
      }
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur)) return null;
      let color = null;
      if (colorRaw !== undefined && colorRaw !== null) {
        try { color = normalizeColor4(colorRaw, null); } catch (_e) { color = null; }
      }
      if (!color) color = [0, 0, 0, 1];
      if (!(color[3] > 0)) return null;
      return { x, y, blur, color };
    } catch (_e) {
      return null;
    }
  };
  try {
    if (Array.isArray(raw.textShadow)) return normalizeTextShadowLayers(raw.textShadow);
  } catch (_e) {
    return [];
  }
  let list;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const first = raw.length > 0 ? raw[0] : undefined;
    if (first !== undefined && first !== null && typeof first === 'object'
      && !Array.isArray(first) && !ArrayBuffer.isView(first)) {
      list = raw;
    } else if (typeof first === 'number') {
      list = [raw];
    } else if (Array.isArray(first) || ArrayBuffer.isView(first)) {
      list = raw;
    } else {
      return [];
    }
  } else if (raw && typeof raw === 'object') {
    list = [raw];
  } else {
    return [];
  }
  const out = [];
  for (const layer of list) {
    const normalized = toLayer(layer);
    if (normalized) out.push(normalized);
  }
  return out;
}

const GRADIENT_TABLE_TEXELS_PER_STOP = 2;
const GRADIENT_TABLE_FLOATS_PER_STOP = 8;
const GRADIENT_TABLE_MAX_STOPS = 64;
const GRADIENT_TABLE_INITIAL_TEXELS = 16;
const DEFAULT_GRADIENT_REPEAT_MAX_TILES = 512;
const MAX_GRADIENT_REPEAT_MAX_TILES = 4096;
const DEFAULT_ROOT_FONT_SIZE = 16;
const GRADIENT_REPEAT_EPSILON = 1e-9;

const OVERFLOW_BY_NAME = Object.freeze({
  visible: OVERFLOW.VISIBLE,
  hidden: OVERFLOW.HIDDEN,
  scroll: OVERFLOW.SCROLL,
  auto: OVERFLOW.AUTO,
  clip: OVERFLOW.CLIP,
});

const DISPLAY_BY_NAME = Object.freeze({
  none: DISPLAY.NONE,
  block: DISPLAY.BLOCK,
  inline: DISPLAY.INLINE,
  'inline-block': DISPLAY.INLINE_BLOCK,
  flex: DISPLAY.FLEX,
  'inline-flex': DISPLAY.INLINE_FLEX,
  grid: DISPLAY.GRID,
  'inline-grid': DISPLAY.INLINE_GRID,
  contents: DISPLAY.CONTENTS,
});

const VISIBILITY_BY_NAME = Object.freeze({
  visible: VISIBILITY.VISIBLE,
  hidden: VISIBILITY.HIDDEN,
  collapse: VISIBILITY.COLLAPSE,
});

const BORDER_STYLE_BY_NAME = Object.freeze({
  none: BORDER_STYLE.NONE,
  solid: BORDER_STYLE.SOLID,
  dashed: BORDER_STYLE.DASHED,
  dotted: BORDER_STYLE.DOTTED,
});

export const OBJECT_FIT = Object.freeze({
  FILL: 'fill',
  CONTAIN: 'contain',
  COVER: 'cover',
  NONE: 'none',
  SCALE_DOWN: 'scale-down',
});

const OBJECT_FIT_BY_NAME = Object.freeze({
  fill: OBJECT_FIT.FILL,
  contain: OBJECT_FIT.CONTAIN,
  cover: OBJECT_FIT.COVER,
  none: OBJECT_FIT.NONE,
  'scale-down': OBJECT_FIT.SCALE_DOWN,
  scaledown: OBJECT_FIT.SCALE_DOWN,
});

function normalizeObjectFit(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(OBJECT_FIT_BY_NAME, key) ? OBJECT_FIT_BY_NAME[key] : null;
}

const WHITE_SPACE_KEYWORD_SET = new Set(WHITE_SPACE_KEYWORDS);
const WORD_BREAK_KEYWORD_SET = new Set(WORD_BREAK_KEYWORDS);
const OVERFLOW_WRAP_KEYWORD_SET = new Set(OVERFLOW_WRAP_KEYWORDS);

function normalizeBoxKeyword(value, allowed) {
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  return allowed.has(low) ? low : null;
}

function normalizeBoxFontStyle(value) {
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  if (low === 'normal' || low === 'italic' || low === 'oblique') return low;
  const parsed = parseFontStyle(value);
  return parsed === 'normal' || parsed === 'italic' || parsed === 'oblique' ? parsed : null;
}

// M184: the typography keywords stay off the normalized BoxExtras record
// (M775/M819 contract: normalizeBoxExtras drops fontStyle/whiteSpace/
// wordBreak/overflowWrap) and are read through this helper by the v2
// consistency cross-check and the mergeBoxExtrasFields fallback instead.
function normalizeBoxTypographyFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const overflowWrapRaw = raw.overflowWrap !== undefined
    ? raw.overflowWrap
    : (raw.overflow_wrap !== undefined
      ? raw.overflow_wrap
      : (raw.wordWrap !== undefined ? raw.wordWrap : raw.word_wrap));
  return {
    fontStyle: normalizeBoxFontStyle(raw.fontStyle !== undefined ? raw.fontStyle : raw.font_style),
    whiteSpace: normalizeBoxKeyword(raw.whiteSpace !== undefined ? raw.whiteSpace : raw.white_space, WHITE_SPACE_KEYWORD_SET),
    wordBreak: normalizeBoxKeyword(raw.wordBreak !== undefined ? raw.wordBreak : raw.word_break, WORD_BREAK_KEYWORD_SET),
    overflowWrap: normalizeBoxKeyword(overflowWrapRaw, OVERFLOW_WRAP_KEYWORD_SET),
  };
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp01(value) {
  if (!(typeof value === 'number') || Number.isNaN(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function enumFrom(value, map, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
  }
  return fallback;
}

// Maps an enum value (number) or CSS keyword string back to its lowercase CSS keyword (`pre-wrap`, `center`, ...).
function enumKeyName(value, enumTable, fallback) {
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    for (const key of Object.keys(enumTable)) {
      const name = key.toLowerCase();
      if (name === t || name.replace(/_/g, '-') === t) return name.replace(/_/g, '-');
    }
    return fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = Math.trunc(value);
    for (const key of Object.keys(enumTable)) {
      if (enumTable[key] === n) return key.toLowerCase().replace(/_/g, '-');
    }
  }
  return fallback;
}

function normalizeFontWeight(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (t === 'normal') return 400;
    if (t === 'bold' || t === 'bolder') return 700;
    if (t === 'lighter') return 300;
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 400;
}

function parseLineHeightValue(value, fontSize) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (!t || t === 'normal') return 0;
    const px = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/.exec(t);
    if (px) {
      const v = Number(px[1]);
      return Number.isFinite(v) && v > 0 ? v : 0;
    }
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) return n <= 4 ? n * fontSize : n;
  }
  return 0;
}

function firstDefinedValue(values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function exactInt(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  return fallback;
}

/**
 * Pure: normalize [x, y, w, h] from an array, typed view, or `{x,y,width,height}` / `{left,top,w,h}` object.
 * Returns `{ x, y, w, h }` or null when any component is not finite.
 */
export function normalizeRect(raw) {
  if (!raw) return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 4) return null;
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    const w = Number(raw[2]);
    const h = Number(raw[3]);
    if (![x, y, w, h].every(Number.isFinite)) return null;
    return { x, y, w, h };
  }
  if (typeof raw === 'object') {
    const x = raw.x !== undefined ? raw.x : (raw.left !== undefined ? raw.left : raw[0]);
    const y = raw.y !== undefined ? raw.y : (raw.top !== undefined ? raw.top : raw[1]);
    const w = raw.width !== undefined ? raw.width : (raw.w !== undefined ? raw.w : raw[2]);
    const h = raw.height !== undefined ? raw.height : (raw.h !== undefined ? raw.h : raw[3]);
    if (![x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    return { x, y, w, h };
  }
  return null;
}

/** Pure: normalize an RGBA color (arrays/typed views of 3-4 numbers or `{r,g,b,a}`) into clamped [r,g,b,a]. */
export function normalizeColor4(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback ? fallback.slice() : null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 3) return fallback ? fallback.slice() : null;
    const r = Number(raw[0]);
    const g = Number(raw[1]);
    const b = Number(raw[2]);
    const a = raw.length >= 4 ? Number(raw[3]) : 1;
    if (![r, g, b, a].every(Number.isFinite)) return fallback ? fallback.slice() : null;
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  }
  if (typeof raw === 'object') {
    const r = raw.r !== undefined ? raw.r : raw.R;
    const g = raw.g !== undefined ? raw.g : raw.G;
    const b = raw.b !== undefined ? raw.b : raw.B;
    const a = raw.a !== undefined ? raw.a : (raw.A !== undefined ? raw.A : (raw.alpha !== undefined ? raw.alpha : 1));
    if (![r, g, b, a].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return fallback ? fallback.slice() : null;
    }
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  }
  return fallback ? fallback.slice() : null;
}

function normalizeUv(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
    const u0 = Number(raw.u0);
    const v0 = Number(raw.v0);
    const u1 = Number(raw.u1);
    const v1 = Number(raw.v1);
    if ([u0, v0, u1, v1].every(Number.isFinite)) return [u0, v0, u1, v1];
    return null;
  }
  if (!(Array.isArray(raw) || ArrayBuffer.isView(raw)) || raw.length < 4) return null;
  const out = [];
  for (let i = 0; i < 4; i++) {
    const v = Number(raw[i]);
    if (!Number.isFinite(v)) return null;
    out.push(v);
  }
  return out;
}

function normalizeSides4(value, fallback) {
  if (value === undefined || value === null) return fallback.slice();
  if (typeof value === 'number') {
    const v = finiteOr(value, fallback[0]);
    return [v, v, v, v];
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 4) {
      return [finiteOr(Number(value[0]), fallback[0]), finiteOr(Number(value[1]), fallback[1]), finiteOr(Number(value[2]), fallback[2]), finiteOr(Number(value[3]), fallback[3])];
    }
    if (value.length === 2) {
      const a = finiteOr(Number(value[0]), fallback[0]);
      const b = finiteOr(Number(value[1]), fallback[1]);
      return [a, b, a, b];
    }
    if (value.length === 1) {
      const a = finiteOr(Number(value[0]), fallback[0]);
      return [a, a, a, a];
    }
  }
  return fallback.slice();
}

function normalizeRadius(value) {
  if (value === undefined || value === null) return ZERO4.slice();
  if (typeof value === 'number') {
    const v = Math.max(0, finiteOr(value, 0));
    return [v, v, v, v];
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 4) {
      return [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(value[i]), 0)));
    }
    if (value.length === 2) {
      const a = Math.max(0, finiteOr(Number(value[0]), 0));
      const b = Math.max(0, finiteOr(Number(value[1]), 0));
      return [a, b, a, b];
    }
    if (value.length === 1) {
      const a = Math.max(0, finiteOr(Number(value[0]), 0));
      return [a, a, a, a];
    }
  }
  return ZERO4.slice();
}

// M992: box-relative border-radius resolution. The packed StyleRecord stores
// radius slots as plain px floats (the air-style resolver resolves `%` against
// the viewport width, so `border-radius: 50%` on a 42px box written into a
// 1000px viewport lands as 500px), while plain resolved styles may still carry
// the raw declaration (`borderRadius: '50%'`, slash-elliptical forms, per-corner
// longhands). Corner radii are CSS-relative to the element's own border box
// (horizontal % of width, vertical % of height).
//
// M1492: corner radii are ELLIPTICAL — each corner keeps its own (rx, ry).
// The item carries `radius: [rxTL, rxTR, rxBR, rxBL]` (horizontal radii, the
// legacy scalar field name so existing circle tests/mirrors stay unchanged)
// and `radiusY: [ryTL, ryTR, ryBR, ryBL]` (vertical radii, omitted when equal
// to `radius` so circular plans stay byte-identical). CSS Backgrounds global
// corner-overlap scaling computes ONE factor f = min(side / adjacent-radius-
// sum) over the four sides (horizontal sums vs width, vertical sums vs
// height) and scales all eight radii by that same f — never min(rx, ry).
function expandRadiusQuad(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > 4) return null;
  if (tokens.length === 1) return [tokens[0], tokens[0], tokens[0], tokens[0]];
  if (tokens.length === 2) return [tokens[0], tokens[1], tokens[0], tokens[1]];
  if (tokens.length === 3) return [tokens[0], tokens[1], tokens[2], tokens[1]];
  return tokens.slice();
}

function parseRadiusLengthToken(token, percentBase, lengthCtx) {
  const t = String(token).trim().toLowerCase();
  if (t === '') return null;
  if (t === '0') return 0;
  let len = null;
  try {
    len = parseLength(t);
  } catch (_radiusLengthError) {
    return null;
  }
  if (!len) return null;
  const needsBase = len.unit === '%'
    || (len.unit === 'calc' && typeof len.expression === 'string' && len.expression.includes('%'));
  if (needsBase && !(percentBase > 0)) return null;
  let px = null;
  try {
    px = resolveLength(len, { ...(lengthCtx || {}), percentBase });
  } catch (_radiusResolveError) {
    return null;
  }
  return px !== null && Number.isFinite(px) ? Math.max(0, px) : null;
}

// Returns [[rx, ry] x TL, TR, BR, BL] in px, or null when the raw value is
// absent/malformed (callers then fall back to the numeric radius slots).
function parseBorderRadiusRaw(raw, boxWidth, boxHeight, lengthCtx) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    const v = Math.max(0, finiteOr(raw, 0));
    return [[v, v], [v, v], [v, v], [v, v]];
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length !== 4) return null;
    const pairs = [];
    for (let i = 0; i < 4; i += 1) {
      const corner = raw[i];
      let pair = null;
      if (Array.isArray(corner) || ArrayBuffer.isView(corner)) {
        if (corner.length === 2) {
          const hx = parseRadiusLengthToken(corner[0], boxWidth, lengthCtx);
          const vy = parseRadiusLengthToken(corner[1], boxHeight, lengthCtx);
          pair = hx !== null && vy !== null ? [hx, vy] : null;
        }
      } else if (typeof corner === 'number') {
        const v = Math.max(0, finiteOr(corner, 0));
        pair = [v, v];
      } else if (typeof corner === 'string') {
        const toks = splitValueTokens(corner.trim());
        if (toks.length === 1) {
          const hx = parseRadiusLengthToken(toks[0], boxWidth, lengthCtx);
          const vy = parseRadiusLengthToken(toks[0], boxHeight, lengthCtx);
          pair = hx !== null && vy !== null ? [hx, vy] : null;
        } else if (toks.length === 2) {
          const hx = parseRadiusLengthToken(toks[0], boxWidth, lengthCtx);
          const vy = parseRadiusLengthToken(toks[1], boxHeight, lengthCtx);
          pair = hx !== null && vy !== null ? [hx, vy] : null;
        }
      }
      if (!pair) return null;
      pairs.push(pair);
    }
    return pairs;
  }
  if (typeof raw === 'object') {
    if (Array.isArray(raw.corners)) return parseBorderRadiusRaw(raw.corners, boxWidth, boxHeight, lengthCtx);
    return null;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (text === '') return null;
  if (text === '0') return [[0, 0], [0, 0], [0, 0], [0, 0]];
  let slashParts = null;
  try {
    slashParts = splitTopLevel(text, '/');
  } catch (_radiusSplitError) {
    return null;
  }
  if (!slashParts || slashParts.length > 2) return null;
  let hTokens = null;
  let vTokens = null;
  try {
    hTokens = expandRadiusQuad(splitValueTokens(slashParts[0].trim()));
    vTokens = expandRadiusQuad(splitValueTokens((slashParts.length === 2 ? slashParts[1] : slashParts[0]).trim()));
  } catch (_radiusTokenError) {
    return null;
  }
  if (!hTokens || !vTokens) return null;
  const pairs = [];
  for (let i = 0; i < 4; i += 1) {
    const hx = parseRadiusLengthToken(hTokens[i], boxWidth, lengthCtx);
    const vy = parseRadiusLengthToken(vTokens[i], boxHeight, lengthCtx);
    if (hx === null || vy === null) return null;
    pairs.push([hx, vy]);
  }
  return pairs;
}

// Raw border-radius declaration carried by a plain style / box-extras record:
// an explicit `radiusRaw`, else a string `borderRadius` / `border-radius` /
// string `radius`, else the four per-corner longhands as `{ corners }`. An
// explicit numeric/array `radius` stays authoritative (returns null) so the
// pre-existing numeric-radius path is untouched.
function radiusRawFromStyleFields(fields) {
  if (!fields || typeof fields !== 'object') return null;
  if (fields.radiusRaw !== undefined && fields.radiusRaw !== null) return fields.radiusRaw;
  if (typeof fields.radius === 'number' || Array.isArray(fields.radius) || ArrayBuffer.isView(fields.radius)) return null;
  if (typeof fields.radius === 'string' && fields.radius.trim() !== '') return fields.radius;
  const shorthand = typeof fields.borderRadius === 'string' ? fields.borderRadius
    : (typeof fields['border-radius'] === 'string' ? fields['border-radius'] : null);
  if (shorthand !== null && shorthand.trim() !== '') return shorthand;
  const corners = [
    fields.borderTopLeftRadius !== undefined ? fields.borderTopLeftRadius : fields['border-top-left-radius'],
    fields.borderTopRightRadius !== undefined ? fields.borderTopRightRadius : fields['border-top-right-radius'],
    fields.borderBottomRightRadius !== undefined ? fields.borderBottomRightRadius : fields['border-bottom-right-radius'],
    fields.borderBottomLeftRadius !== undefined ? fields.borderBottomLeftRadius : fields['border-bottom-left-radius'],
  ];
  if (corners.some((value) => value !== undefined && value !== null)) return { corners };
  return null;
}

function effectiveRadiiPair(pairs, boxWidth, boxHeight) {
  const w = Math.max(0, finiteOr(boxWidth, 0));
  const h = Math.max(0, finiteOr(boxHeight, 0));
  if (!(w > 0) || !(h > 0)) return { radius: [0, 0, 0, 0], radiusY: [0, 0, 0, 0] };
  const [tl, tr, br, bl] = pairs;
  let f = 1;
  // CSS global overlap factor: horizontal sides sum horizontal radii against
  // width, vertical sides sum vertical radii against height; one f scales
  // all eight radii uniformly.
  const sides = [
    [tl[0] + tr[0], w],
    [tr[1] + br[1], h],
    [br[0] + bl[0], w],
    [bl[1] + tl[1], h],
  ];
  for (const [sum, side] of sides) {
    if (sum > side) f = Math.min(f, side / sum);
  }
  return {
    radius: pairs.map(([rx]) => Math.max(0, rx * f)),
    radiusY: pairs.map(([, ry]) => Math.max(0, ry * f)),
  };
}

function sameRadii4(a, b) {
  return Array.isArray(a) && Array.isArray(b)
    && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

// M1492: full elliptical corner radii for one painted box (horizontal radius
// + vertical radiusY). A raw declaration wins (resolved against this box),
// otherwise the numeric slots get the same global corner-overlap scaling.
function resolveBoxRadii(style, rect, lengthCtx) {
  if (!style) return { radius: ZERO4.slice(), radiusY: ZERO4.slice() };
  const w = rect ? Math.max(0, finiteOr(rect.w, 0)) : 0;
  const h = rect ? Math.max(0, finiteOr(rect.h, 0)) : 0;
  if (!(w > 0) || !(h > 0)) return { radius: [0, 0, 0, 0], radiusY: [0, 0, 0, 0] };
  const rawPairs = parseBorderRadiusRaw(style.radiusRaw, w, h, lengthCtx);
  if (rawPairs) return effectiveRadiiPair(rawPairs, w, h);
  const base = normalizeRadius(style.radius);
  return effectiveRadiiPair(base.map((v) => [v, v]), w, h);
}

function matrixRecordCoeffs(raw) {
  if (!raw || typeof raw !== 'object') return false;
  try {
    const live = (v) => Array.isArray(v) && (Number(v[0]) !== 0 || Number(v[1]) !== 0);
    if (live(raw.pctW) || live(raw.pctH)) return true;
    if (typeof raw.pctX === 'number' && Number.isFinite(raw.pctX) && raw.pctX !== 0) return true;
    if (typeof raw.pctY === 'number' && Number.isFinite(raw.pctY) && raw.pctY !== 0) return true;
    return !Array.isArray(raw) && !ArrayBuffer.isView(raw) && raw.matrix !== undefined
      && (raw.pctW !== undefined || raw.pctH !== undefined || raw.pctX !== undefined || raw.pctY !== undefined);
  } catch (_coeffError) {
    return false;
  }
}

function normalizeMatrix(raw, boxWidth, boxHeight, depth = 0) {
  if (!raw || depth > 16) return null;
  try {
    if (matrixRecordCoeffs(raw)) {
      const resolved = resolveTransformPercentMatrix(raw, boxWidth, boxHeight);
      return Array.isArray(resolved) && resolved.length === 6
        ? normalizeMatrix(resolved, boxWidth, boxHeight, depth + 1)
        : null;
    }
    let vals = null;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      vals = raw;
    } else if (typeof raw === 'string') {
      const match = /^matrix\(([^)]*)\)$/.exec(raw.trim());
      if (match) vals = match[1].split(',').map((s) => Number(s.trim()));
    } else if (typeof raw === 'object') {
      if (raw.matrix !== undefined) return normalizeMatrix(raw.matrix, boxWidth, boxHeight, depth + 1);
      vals = [raw.a !== undefined ? raw.a : raw[0], raw.b !== undefined ? raw.b : raw[1], raw.c !== undefined ? raw.c : raw[2], raw.d !== undefined ? raw.d : raw[3], raw.tx !== undefined ? raw.tx : (raw.e !== undefined ? raw.e : raw[4]), raw.ty !== undefined ? raw.ty : (raw.f !== undefined ? raw.f : raw[5])];
    }
    if (!vals || vals.length !== 6) return null;
    const out = [];
    for (let i = 0; i < 6; i++) {
      const v = Number(vals[i]);
      if (!Number.isFinite(v)) return null;
      out.push(v);
    }
    return out;
  } catch (_normalizeMatrixError) {
    return null;
  }
}

const STYLE_V2_META = Symbol('airRuntimeStyleV2');

const V2_F32_SCRATCH = new Float32Array(1);
const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);

function isStyleRecordV2Words(value) {
  return value instanceof Uint32Array && value.length >= 128;
}

function readV2F32(words, index) {
  V2_U32_SCRATCH[0] = words[index] >>> 0;
  const value = V2_F32_SCRATCH[0];
  if (!Number.isFinite(value)) return NaN;
  return value === 0 ? 0 : value;
}

function reverseEnumTable(table) {
  const out = new Map();
  for (const key of Object.keys(table)) out.set(table[key], key);
  return out;
}

const V2_DISPLAY_NAME = reverseEnumTable(STYLE_V2_ENUM.display);
const V2_OVERFLOW_NAME = reverseEnumTable(STYLE_V2_ENUM.overflow);
const V2_TEXT_ALIGN_NAME = reverseEnumTable(STYLE_V2_ENUM.textAlign);
const V2_WHITE_SPACE_NAME = reverseEnumTable(STYLE_V2_ENUM.whiteSpace);
const V2_OBJECT_FIT_NAME = reverseEnumTable(SIDE_V2_OBJECT_FIT);
const V2_FONT_STYLE_NAME = new Map([
  [SIDE_V2_FONT_STYLE.normal, 'normal'],
  [SIDE_V2_FONT_STYLE.italic, 'italic'],
  [SIDE_V2_FONT_STYLE.oblique, 'oblique'],
]);
const V2_WORD_BREAK_NAME = new Map([
  [SIDE_V2_WORD_BREAK.normal, 'normal'],
  [SIDE_V2_WORD_BREAK.breakAll, 'break-all'],
  [SIDE_V2_WORD_BREAK.keepAll, 'keep-all'],
  [SIDE_V2_WORD_BREAK.breakWord, 'break-word'],
]);
const V2_OVERFLOW_WRAP_NAME = new Map([
  [SIDE_V2_OVERFLOW_WRAP.normal, 'normal'],
  [SIDE_V2_OVERFLOW_WRAP.breakWord, 'break-word'],
  [SIDE_V2_OVERFLOW_WRAP.anywhere, 'anywhere'],
]);
const V2_POSITION_KEYWORD_NAME = reverseEnumTable(SIDE_V2_POSITION_KEYWORD);
const V2_EASING_KEYWORD_TOKEN = new Map([
  [SIDE_V2_EASING_KEYWORD.linear, 'linear'],
  [SIDE_V2_EASING_KEYWORD.ease, 'ease'],
  [SIDE_V2_EASING_KEYWORD.easeIn, 'ease-in'],
  [SIDE_V2_EASING_KEYWORD.easeOut, 'ease-out'],
  [SIDE_V2_EASING_KEYWORD.easeInOut, 'ease-in-out'],
  [SIDE_V2_EASING_KEYWORD.stepStart, 'step-start'],
  [SIDE_V2_EASING_KEYWORD.stepEnd, 'step-end'],
]);
const V2_STEPS_POSITION_TOKEN = new Map([
  [SIDE_V2_STEPS_POSITION.jumpStart, 'jump-start'],
  [SIDE_V2_STEPS_POSITION.jumpEnd, 'jump-end'],
  [SIDE_V2_STEPS_POSITION.jumpNone, 'jump-none'],
  [SIDE_V2_STEPS_POSITION.jumpBoth, 'jump-both'],
  [SIDE_V2_STEPS_POSITION.start, 'start'],
  [SIDE_V2_STEPS_POSITION.end, 'end'],
]);
const V2_ANIMATION_DIRECTION_NAME = new Map([
  [SIDE_V2_ANIMATION_DIRECTION.normal, 'normal'],
  [SIDE_V2_ANIMATION_DIRECTION.reverse, 'reverse'],
  [SIDE_V2_ANIMATION_DIRECTION.alternate, 'alternate'],
  [SIDE_V2_ANIMATION_DIRECTION.alternateReverse, 'alternate-reverse'],
]);
const V2_FILL_MODE_NAME = new Map([
  [SIDE_V2_FILL_MODE.none, 'none'],
  [SIDE_V2_FILL_MODE.forwards, 'forwards'],
  [SIDE_V2_FILL_MODE.backwards, 'backwards'],
  [SIDE_V2_FILL_MODE.both, 'both'],
]);
const V2_PLAY_STATE_NAME = new Map([
  [SIDE_V2_PLAY_STATE.running, 'running'],
  [SIDE_V2_PLAY_STATE.paused, 'paused'],
]);
const V2_FONT_VARIANT_KEYWORDS = [
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal, 'normal'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums, 'lining-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums, 'oldstyle-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums, 'proportional-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums, 'tabular-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions, 'diagonal-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions, 'stacked-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal, 'ordinal'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero, 'slashed-zero'],
];
const V2_LENGTH_UNIT_NAME = new Map([
  [SIDE_V2_UNIT.px, 'px'],
  [SIDE_V2_UNIT.percent, '%'],
  [SIDE_V2_UNIT.em, 'em'],
  [SIDE_V2_UNIT.rem, 'rem'],
  [SIDE_V2_UNIT.vw, 'vw'],
  [SIDE_V2_UNIT.vh, 'vh'],
  [SIDE_V2_UNIT.ch, 'ch'],
]);
const V2_FILTER_TYPE_NAME = new Map([
  [SIDE_V2_FILTER_KIND.blur, 'blur'],
  [SIDE_V2_FILTER_KIND.brightness, 'brightness'],
  [SIDE_V2_FILTER_KIND.contrast, 'contrast'],
  [SIDE_V2_FILTER_KIND.grayscale, 'grayscale'],
  [SIDE_V2_FILTER_KIND.invert, 'invert'],
  [SIDE_V2_FILTER_KIND.opacity, 'opacity'],
  [SIDE_V2_FILTER_KIND.saturate, 'saturate'],
  [SIDE_V2_FILTER_KIND.sepia, 'sepia'],
  [SIDE_V2_FILTER_KIND.hueRotate, 'hue-rotate'],
  [SIDE_V2_FILTER_KIND.url, 'url'],
  [SIDE_V2_FILTER_KIND.dropShadow, 'drop-shadow'],
]);
const V2_CLIP_KIND_NAME = new Map([
  [SIDE_V2_CLIP_KIND.polygon, 'polygon'],
  [SIDE_V2_CLIP_KIND.inset, 'inset'],
  [SIDE_V2_CLIP_KIND.circle, 'circle'],
  [SIDE_V2_CLIP_KIND.ellipse, 'ellipse'],
]);
const V2_CLIP_RADIUS_KEYWORD_NAME = new Map([
  [SIDE_V2_CLIP_RADIUS_KEYWORD.closestSide, 'closest-side'],
  [SIDE_V2_CLIP_RADIUS_KEYWORD.farthestSide, 'farthest-side'],
  [SIDE_V2_CLIP_RADIUS_KEYWORD.closestCorner, 'closest-corner'],
  [SIDE_V2_CLIP_RADIUS_KEYWORD.farthestCorner, 'farthest-corner'],
]);
const LEGACY_TEXT_ALIGN_CODE_BY_NAME = Object.freeze({
  left: 0, center: 1, right: 2, justify: 3, start: 4, end: 5,
});
const LEGACY_WHITE_SPACE_CODE_BY_NAME = Object.freeze({
  normal: 0, nowrap: 1, pre: 2, 'pre-wrap': 3, 'pre-line': 4,
});

function styleV2MetaOf(style) {
  return style && typeof style === 'object' ? style[STYLE_V2_META] || null : null;
}

function attachStyleV2Meta(style, meta) {
  if (!style || typeof style !== 'object' || !meta) return style;
  Object.defineProperty(style, STYLE_V2_META, {
    value: meta, enumerable: false, configurable: true, writable: true,
  });
  return style;
}

function copyStyleV2Meta(from, to) {
  const meta = styleV2MetaOf(from);
  if (meta) attachStyleV2Meta(to, meta);
  return to;
}

function normalizeStyleV2Context(v2) {
  if (!v2) return null;
  let words = null;
  let tables = null;
  if (isStyleRecordV2Words(v2)) {
    words = v2;
  } else if (typeof v2 === 'object') {
    const w = v2.words !== undefined ? v2.words
      : (v2.styleRecordV2 !== undefined ? v2.styleRecordV2 : v2.record);
    if (isStyleRecordV2Words(w)) words = w;
    const t = v2.tables !== undefined ? v2.tables
      : (v2.sideTablesV2 !== undefined ? v2.sideTablesV2
        : v2.styleRecordV2SideTables);
    if (t && typeof t === 'object') tables = t;
  }
  if (!words) return null;
  return { words, tables };
}

function v2RowState(ctx, kind) {
  if (!ctx || !ctx.words) return null;
  const wordIndex = SIDE_TABLE_REF_WORD[kind];
  if (wordIndex === undefined) return null;
  const id = ctx.words[wordIndex] >>> 0;
  if (id === 0) return { available: true, row: null };
  const tables = ctx.tables;
  if (!tables || typeof tables !== 'object') return { available: false, row: null };
  const table = tables[kind];
  if (!Array.isArray(table) || id > table.length) return { available: false, row: null };
  const row = table[id - 1];
  return row && typeof row === 'object' ? { available: true, row } : { available: false, row: null };
}

function v2InternerValue(tables, bucket, id) {
  if (!tables || typeof tables !== 'object' || !(id > 0)) return null;
  let interner;
  try {
    interner = getStyleRecordV2Interner(tables);
  } catch (_internerError) {
    return null;
  }
  const map = interner && interner[bucket];
  if (!(map instanceof Map)) return null;
  for (const [value, internedId] of map) {
    if (internedId === id) return value;
  }
  return null;
}

function v2ColorObjectFromRow(color) {
  if (Array.isArray(color)) {
    const r = Number(color[0]);
    const g = Number(color[1]);
    const b = Number(color[2]);
    const a = color.length >= 4 ? Number(color[3]) : 1;
    if (![r, g, b, a].every(Number.isFinite)) return null;
    return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a: clamp01(a) };
  }
  if (color && typeof color === 'object') {
    return v2ColorObjectFromRow([color.r, color.g, color.b, color.a === undefined ? 1 : color.a]);
  }
  return null;
}

function v2LengthTokenFromRow(length) {
  if (!length || typeof length !== 'object') return null;
  const unit = length.unit >>> 0;
  if (unit === SIDE_V2_UNIT.unset) return null;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return undefined;
  const unitName = V2_LENGTH_UNIT_NAME.get(unit);
  if (unitName === undefined) return undefined;
  return `${value === 0 ? 0 : value}${unitName}`;
}

function v2AxisToken(axis) {
  if (!axis || typeof axis !== 'object') return null;
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.unset) return null;
  if (kind === SIDE_V2_AXIS_KIND.keyword) {
    const name = V2_POSITION_KEYWORD_NAME.get(axis.keyword >>> 0);
    return name === undefined || name === 'unset' ? undefined : name;
  }
  if (kind === SIDE_V2_AXIS_KIND.length) {
    const token = v2LengthTokenFromRow(axis);
    return token === null ? undefined : token;
  }
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const name = V2_POSITION_KEYWORD_NAME.get(axis.keyword >>> 0);
    const offset = v2LengthTokenFromRow(axis);
    if (name === undefined || name === 'unset' || offset === null || offset === undefined) return undefined;
    return `${name} ${offset}`;
  }
  return undefined;
}

function v2ObjectPositionText(xAxis, yAxis) {
  const x = v2AxisToken(xAxis);
  const y = v2AxisToken(yAxis);
  if (x === undefined || y === undefined) return undefined;
  if (x === null && y === null) return null;
  if (x === null || y === null) return undefined;
  return `${x} ${y}`;
}

// M184: decode an `images` row (word 119) into the object-fit/object-position
// fields it owns. Returns null when the row is malformed (out-of-range enum or
// undecodable axis) so callers fall back to the legacy extras path.
function v2ImagesRowDecoded(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  try {
    const fitCode = row.objectFit === undefined ? 0 : row.objectFit;
    if (!Number.isInteger(fitCode) || fitCode < 0) return null;
    let fitName = 'unset';
    if (fitCode !== 0) {
      fitName = V2_OBJECT_FIT_NAME.get(fitCode);
      if (fitName === undefined) return null;
    }
    let fit = null;
    if (fitName !== 'unset') {
      fit = normalizeObjectFit(fitName);
      if (fit === null) return null;
    }
    const positionText = v2ObjectPositionText(row.objectPositionX, row.objectPositionY);
    if (positionText === undefined) return null;
    return { fit, position: positionText };
  } catch (_imagesDecodeError) {
    return null;
  }
}

function v2TextExtrasEnumName(code, table) {
  if (code === undefined || code === null) return { ok: true, name: null };
  if (!Number.isInteger(code) || code < 0) return { ok: false, name: null };
  if (code === 0) return { ok: true, name: null };
  const name = table.get(code);
  return name === undefined ? { ok: false, name: null } : { ok: true, name };
}

// M184: decode a `textExtras` row (word 117) into the typography fields it
// owns. Returns null when the row is malformed so callers keep the legacy
// BoxExtras fallback.
function v2TextExtrasRowDecoded(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  try {
    const fontStyle = v2TextExtrasEnumName(row.fontStyle, V2_FONT_STYLE_NAME);
    if (!fontStyle.ok) return null;
    const whiteSpace = v2TextExtrasEnumName(row.whiteSpace, V2_WHITE_SPACE_NAME);
    if (!whiteSpace.ok) return null;
    const wordBreak = v2TextExtrasEnumName(row.wordBreak, V2_WORD_BREAK_NAME);
    if (!wordBreak.ok) return null;
    const overflowWrap = v2TextExtrasEnumName(row.overflowWrap, V2_OVERFLOW_WRAP_NAME);
    if (!overflowWrap.ok) return null;
    const hasTextStroke = row.hasTextStroke === undefined ? false : row.hasTextStroke;
    if (typeof hasTextStroke !== 'boolean') return null;
    let textStroke = null;
    if (hasTextStroke) {
      const width = Number(row.textStrokeWidth);
      const color = normalizeColor4(row.textStrokeColor, null);
      if (!Number.isFinite(width) || width <= 0 || !color || color[3] <= 0) return null;
      textStroke = { width, color };
    }
    const hasTextFillColor = row.hasTextFillColor === undefined ? false : row.hasTextFillColor;
    if (typeof hasTextFillColor !== 'boolean') return null;
    let textFillColor = null;
    if (hasTextFillColor) {
      const fill = normalizeColor4(row.textFillColor, null);
      if (!fill) return null;
      textFillColor = fill;
    }
    const mask = row.fontVariantNumericMask === undefined ? 0 : row.fontVariantNumericMask;
    if (!Number.isInteger(mask) || mask < 0) return null;
    return {
      fontStyle: fontStyle.name,
      whiteSpace: whiteSpace.name,
      wordBreak: wordBreak.name,
      overflowWrap: overflowWrap.name,
      textStroke,
      textFillColor,
      fontVariantNumeric: meaningfulFontVariantNumeric(v2FontVariantKeywords(mask)),
    };
  } catch (_textExtrasDecodeError) {
    return null;
  }
}

function v2TransformOriginFromRow(row) {
  const x = v2LengthTokenFromRow(row.originX);
  const y = v2LengthTokenFromRow(row.originY);
  const z = v2LengthTokenFromRow(row.originZ);
  if (x === undefined || y === undefined || z === undefined) return undefined;
  if (x === null && y === null && z === null) return null;
  if (x === null || y === null) return undefined;
  return { x, y, z };
}

function v2TransformRecordFromRow(row) {
  const matrix = Array.isArray(row.matrix) ? row.matrix.map((v) => Number(v)) : null;
  if (!matrix || matrix.length !== 6 || !matrix.every(Number.isFinite)) return undefined;
  const tx = finiteOr(Number(row.translatePercentX), 0);
  const ty = finiteOr(Number(row.translatePercentY), 0);
  const cx = finiteOr(Number(row.translatePercentCrossX), 0);
  const cy = finiteOr(Number(row.translatePercentCrossY), 0);
  if (tx === 0 && ty === 0 && cx === 0 && cy === 0) return matrix;
  return { matrix, pctW: [tx, cy], pctH: [cx, ty] };
}

function v2ClipLengthToken(length) {
  if (!length || typeof length !== 'object') return null;
  const unit = length.unit >>> 0;
  if (unit === SIDE_V2_UNIT.unset) return null;
  if (unit === SIDE_V2_UNIT.linear) {
    const pct = Number(length.value);
    const px = Number(length.pxTerm);
    if (!Number.isFinite(pct) || !Number.isFinite(px)) return undefined;
    if (px === 0) return { type: 'length', value: pct, unit: '%' };
    if (pct === 0) return { type: 'length', value: px, unit: 'px' };
    const sign = px < 0 ? '-' : '+';
    return { type: 'length', value: 0, unit: 'calc', expression: `calc(${pct}% ${sign} ${Math.abs(px)}px)` };
  }
  const unitName = V2_LENGTH_UNIT_NAME.get(unit);
  if (unitName === undefined) return undefined;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return undefined;
  return { type: 'length', value, unit: unitName };
}

function v2ClipRadiusToken(row) {
  if (!row || typeof row !== 'object') return undefined;
  const kind = row.kind >>> 0;
  if (kind === 1) return v2ClipLengthToken(row);
  if (kind === 2) {
    const keyword = V2_CLIP_RADIUS_KEYWORD_NAME.get(row.keyword >>> 0);
    return keyword === undefined ? undefined : { type: 'keyword', value: keyword };
  }
  return null;
}

function v2ClipPositionToken(axis) {
  if (!axis || typeof axis !== 'object') return undefined;
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.unset) return undefined;
  if (kind === SIDE_V2_AXIS_KIND.keyword) {
    const keyword = V2_POSITION_KEYWORD_NAME.get(axis.keyword >>> 0);
    return keyword === undefined || keyword === 'unset' ? undefined : { type: 'keyword', value: keyword };
  }
  if (kind === SIDE_V2_AXIS_KIND.length) return v2ClipLengthToken(axis);
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const keyword = V2_POSITION_KEYWORD_NAME.get(axis.keyword >>> 0);
    const offset = v2ClipLengthToken(axis);
    if (keyword === undefined || keyword === 'unset' || offset === null || offset === undefined) return undefined;
    return { type: 'offset', keyword, offset };
  }
  return undefined;
}

function clipPathFromV2Row(row) {
  try {
    if (!row || typeof row !== 'object') return undefined;
    const kind = V2_CLIP_KIND_NAME.get(row.kind >>> 0);
    if (kind === 'polygon') {
      if (!Array.isArray(row.points) || row.points.length < 3) return undefined;
      const points = [];
      for (const point of row.points) {
        if (!point || typeof point !== 'object') return undefined;
        const x = v2ClipLengthToken(point.x);
        const y = v2ClipLengthToken(point.y);
        if (!x || !y) return undefined;
        points.push({ x, y });
      }
      const fillRuleCode = row.fillRule >>> 0;
      const fillRule = fillRuleCode === SIDE_V2_FILL_RULE.evenodd ? 'evenodd' : 'nonzero';
      return { type: 'polygon', fillRule, points };
    }
    if (kind === 'inset') {
      const top = v2ClipLengthToken(row.insetTop);
      const right = v2ClipLengthToken(row.insetRight);
      const bottom = v2ClipLengthToken(row.insetBottom);
      const left = v2ClipLengthToken(row.insetLeft);
      if (!top || !right || !bottom || !left) return undefined;
      let round = null;
      const horizontalRaw = Array.isArray(row.roundHorizontal) ? row.roundHorizontal : [];
      const verticalRaw = Array.isArray(row.roundVertical) ? row.roundVertical : [];
      if (horizontalRaw.length !== 0 && horizontalRaw.length !== 4) return undefined;
      if (verticalRaw.length !== 0 && verticalRaw.length !== 4) return undefined;
      if (horizontalRaw.length === 4) {
        const horizontal = horizontalRaw.map((item) => v2ClipLengthToken(item));
        if (horizontal.some((item) => !item)) return undefined;
        let vertical = null;
        if (verticalRaw.length === 4) {
          vertical = verticalRaw.map((item) => v2ClipLengthToken(item));
          if (vertical.some((item) => !item)) return undefined;
        }
        round = { horizontal, vertical };
      }
      return { type: 'inset', top, right, bottom, left, round };
    }
    if (kind === 'circle' || kind === 'ellipse') {
      const positionX = v2ClipPositionToken(row.positionX);
      const positionY = v2ClipPositionToken(row.positionY);
      if (!positionX || !positionY) return undefined;
      if (kind === 'circle') {
        const radius = v2ClipRadiusToken(row.radius);
        if (!radius) return undefined;
        return { type: 'circle', radius, position: { x: positionX, y: positionY } };
      }
      const radiusX = v2ClipRadiusToken(row.radiusX);
      const radiusY = v2ClipRadiusToken(row.radiusY);
      if (!radiusX || !radiusY) return undefined;
      return { type: 'ellipse', radiusX, radiusY, position: { x: positionX, y: positionY } };
    }
    return undefined;
  } catch (_clipDecodeError) {
    return undefined;
  }
}

function v2ClipResolvedEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' || typeof b === 'number') {
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-6;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!v2ClipResolvedEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!v2ClipResolvedEqual(a[key], b[key])) return false;
  }
  return true;
}

function v2ClipPathsAgree(v2Shape, legacyShape) {
  if (v2Shape === null || v2Shape === undefined) return legacyShape === null || legacyShape === undefined;
  if (legacyShape === null || legacyShape === undefined) return false;
  try {
    if (JSON.stringify(v2Shape) === JSON.stringify(legacyShape)) return true;
  } catch (_clipJsonError) {
    // Fall through to geometric comparison.
  }
  try {
    const box = {
      width: 200,
      height: 100,
      viewport: { width: 200, height: 100 },
      parentFontSize: 16,
      rootFontSize: 16,
    };
    const a = resolveClipPath(v2Shape, box);
    const b = resolveClipPath(legacyShape, box);
    if (!a || !b) return false;
    return v2ClipResolvedEqual(a, b);
  } catch (_clipCompareError) {
    return false;
  }
}

function resolveStyleTransformSide(style, sideTables) {
  const ref = style ? style.transformRef : null;
  // An object ref (matrix / `{ matrix, pctW, pctH }` override written by a
  // sampler) mirrors resolveSideRef's object-first semantics and must win over
  // the static v2 row meta copied onto sampled/transitioned style copies.
  if (ref && typeof ref === 'object') return resolveSideRef(sideTables, 'transform', ref);
  const meta = styleV2MetaOf(style);
  if (meta && meta.transform && meta.transform.available) return meta.transform.record;
  return resolveSideRef(sideTables, 'transform', ref);
}

function resolveStyleShadowGrouped(style, sideTables) {
  const meta = styleV2MetaOf(style);
  if (meta && meta.shadow && meta.shadow.available) {
    const shadowRef = style ? style.shadowRef : null;
    const textRef = style ? style.textShadowRef : null;
    // Sampled animation copies replace `shadowRef`/`textShadowRef` with layer
    // arrays while keeping the static v2 meta (copyStyleV2Meta); the override
    // arrays take precedence over the static v2 layers (including `[]`, an
    // animation to `box-shadow`/`text-shadow: none`).
    const boxLayers = shadowRef && typeof shadowRef === 'object'
      ? (Array.isArray(shadowRef) ? shadowRef : meta.shadow.boxLayers)
      : meta.shadow.boxLayers;
    const textLayers = Array.isArray(textRef) ? textRef : meta.shadow.textLayers;
    if (boxLayers.length === 0 && textLayers.length === 0) return null;
    return { boxShadow: boxLayers, textShadow: textLayers };
  }
  return resolveSideRef(sideTables, 'shadow', style ? style.shadowRef : null);
}

function resolveStyleShadowSide(style, sideTables) {
  const ref = style ? style.shadowRef : null;
  if (ref && typeof ref === 'object') return resolveSideRef(sideTables, 'shadow', ref);
  const meta = styleV2MetaOf(style);
  if (meta && meta.shadow && meta.shadow.available) {
    return meta.shadow.boxLayers.length > 0 ? { boxShadow: meta.shadow.boxLayers } : null;
  }
  return resolveSideRef(sideTables, 'shadow', ref);
}

function resolveStyleGradientRaw(style, sideTables) {
  const meta = styleV2MetaOf(style);
  if (meta && meta.gradient && meta.gradient.available) return meta.gradient.raw;
  return resolveSideRef(sideTables, 'gradient', style ? style.gradRef : null);
}

function resolveStyleBackgroundImage(style, meta, resourceMap, sideTables) {
  if (meta && meta.image && meta.image.available) {
    const url = meta.image.url;
    if (typeof url !== 'string' || url === '') return null;
    const mapped = resolveResource(resourceMap, url);
    if (mapped) return mapped;
    return { resourceId: url, textureRef: 0, page: 0, uvRect: null, src: url };
  }
  return resolveBackgroundImage(style ? style.bgImageResId : null, resourceMap, sideTables);
}

function v2ShadowLayerSplit(row) {
  if (!row || typeof row !== 'object') return { box: [], text: [] };
  const layers = Array.isArray(row.layers) ? row.layers : [];
  const target = row.target >>> 0;
  if (target === SIDE_V2_SHADOW_TARGET.box) return { box: layers, text: [] };
  if (target === SIDE_V2_SHADOW_TARGET.text) return { box: [], text: layers };
  if (target === SIDE_V2_SHADOW_TARGET.combined) {
    const boxCount = Math.max(0, row.boxLayers >>> 0);
    const textCount = Math.max(0, row.textLayers >>> 0);
    return { box: layers.slice(0, boxCount), text: layers.slice(boxCount, boxCount + textCount) };
  }
  return { box: [], text: [] };
}

function v2FilterChainFromRow(row, tables) {
  if (!row || !Array.isArray(row.steps)) return null;
  const chain = [];
  for (const step of row.steps) {
    if (!step || typeof step !== 'object') return null;
    const type = V2_FILTER_TYPE_NAME.get(step.kind >>> 0);
    if (type === undefined) return null;
    if (type === 'url') {
      const url = v2InternerValue(tables, 'resources', step.resourceId >>> 0);
      if (typeof url !== 'string' || url === '') return null;
      chain.push({ type: 'url', url });
      continue;
    }
    if (type === 'drop-shadow') {
      const color = v2ColorObjectFromRow(step.color);
      if (!color) return null;
      chain.push({
        type: 'drop-shadow',
        offsetX: finiteOr(Number(step.offsetX), 0),
        offsetY: finiteOr(Number(step.offsetY), 0),
        blur: Math.max(0, finiteOr(Number(step.blur), 0)),
        color,
      });
      continue;
    }
    chain.push({ type, value: finiteOr(Number(step.value), 0) });
  }
  return chain;
}

function v2FontVariantKeywords(mask) {
  const bits = mask >>> 0;
  if (bits === 0) return [];
  const out = [];
  for (const [bit, keyword] of V2_FONT_VARIANT_KEYWORDS) {
    if ((bits & bit) !== 0) out.push(keyword);
  }
  return out;
}

function v2GradientStopOffset(offset) {
  if (!offset || typeof offset !== 'object') return { position: null };
  const unit = offset.unit >>> 0;
  if (unit === SIDE_V2_UNIT.unset) return { position: null };
  const value = Number(offset.value);
  if (!Number.isFinite(value)) return { invalid: true };
  if (unit === SIDE_V2_UNIT.percent) return { position: value / 100 };
  const unitName = V2_LENGTH_UNIT_NAME.get(unit);
  if (unitName === undefined || unitName === '%') return { invalid: true };
  return { position: null, length: { value, unit: unitName } };
}

function v2GradientAngleDegrees(angle) {
  if (!angle || typeof angle !== 'object') return null;
  const unit = angle.unit >>> 0;
  if (unit === 0) return null;
  const value = Number(angle.value);
  if (!Number.isFinite(value)) return undefined;
  if (unit === SIDE_V2_ANGLE_UNIT.deg) return value;
  return undefined;
}

function v2LengthIsPercent(length, expected) {
  return Boolean(length) && (length.unit >>> 0) === SIDE_V2_UNIT.percent && Number(length.value) === expected;
}

function v2LengthIsUnset(length) {
  return !length || (length.unit >>> 0) === SIDE_V2_UNIT.unset;
}

function v2RadialGradientIsDefault(row) {
  const center = row.center && typeof row.center === 'object' ? row.center : null;
  const sizeX = row.sizeX && typeof row.sizeX === 'object' ? row.sizeX : null;
  const sizeY = row.sizeY && typeof row.sizeY === 'object' ? row.sizeY : null;
  if (!center || !v2LengthIsPercent(center.x, 50) || !v2LengthIsPercent(center.y, 50)) return false;
  if ((row.shape >>> 0) !== SIDE_V2_GRADIENT_SHAPE.ellipse) return false;
  if ((row.sizeKind >>> 0) !== SIDE_V2_GRADIENT_SIZE.farthestCorner) return false;
  if (!v2LengthIsUnset(sizeX) || !v2LengthIsUnset(sizeY)) return false;
  return true;
}

function legacyGradientFromV2Row(row) {
  if (!row || typeof row !== 'object') return undefined;
  const kind = row.kind >>> 0;
  const repeating = kind === SIDE_V2_GRADIENT_KIND.repeatingLinear
    || kind === SIDE_V2_GRADIENT_KIND.repeatingRadial
    || kind === SIDE_V2_GRADIENT_KIND.repeatingConic;
  const baseKind = repeating ? kind - 3 : kind;
  if (baseKind !== SIDE_V2_GRADIENT_KIND.linear && baseKind !== SIDE_V2_GRADIENT_KIND.radial) return undefined;
  if (!Array.isArray(row.stops) || row.stops.length === 0) return undefined;
  const stops = [];
  for (const stop of row.stops) {
    if (!stop || typeof stop !== 'object') return undefined;
    const color = v2ColorObjectFromRow(stop.color);
    if (!color) return undefined;
    const parsedOffset = v2GradientStopOffset(stop.offset);
    if (parsedOffset.invalid) return undefined;
    stops.push({
      color,
      position: parsedOffset.position,
      ...(parsedOffset.length ? { length: parsedOffset.length } : {}),
    });
  }
  if (baseKind === SIDE_V2_GRADIENT_KIND.linear) {
    const angle = v2GradientAngleDegrees(row.angle);
    if (angle === undefined) return undefined;
    return repeating ? { type: 'linear', repeating: true, angle, stops } : { type: 'linear', angle, stops };
  }
  if (!v2RadialGradientIsDefault(row)) return undefined;
  return repeating
    ? { type: 'radial', repeating: true, descriptor: null, stops }
    : { type: 'radial', descriptor: null, stops };
}

function legacyBackgroundLayersFromV2Row(row, tables) {
  if (!row || !Array.isArray(row.layers)) return undefined;
  if (row.layers.length === 0) return null;
  const out = [];
  for (const layer of row.layers) {
    if (!layer || typeof layer !== 'object') return undefined;
    const kind = layer.kind >>> 0;
    if (kind === SIDE_V2_BG_LAYER_KIND.gradient) {
      const gradientId = layer.gradientRef >>> 0;
      if (!gradientId || !tables || !Array.isArray(tables.gradients) || gradientId > tables.gradients.length) return undefined;
      const gradient = legacyGradientFromV2Row(tables.gradients[gradientId - 1]);
      if (gradient === undefined) return undefined;
      out.push({ type: 'gradient', gradient });
      continue;
    }
    if (kind === SIDE_V2_BG_LAYER_KIND.image) {
      const imageId = layer.imageRef >>> 0;
      if (!imageId || !tables || !Array.isArray(tables.images) || imageId > tables.images.length) return undefined;
      const imageRow = tables.images[imageId - 1];
      const resourceId = imageRow && imageRow.resourceId !== undefined ? (imageRow.resourceId >>> 0) : 0;
      const url = v2InternerValue(tables, 'resources', resourceId);
      if (typeof url !== 'string' || url === '') return undefined;
      out.push({ type: 'url', url });
      continue;
    }
    return undefined;
  }
  return out;
}

function v2EasingTimingString(entry) {
  const kind = entry.easingKind >>> 0;
  if (kind === SIDE_V2_EASING_KIND.keyword) {
    const token = V2_EASING_KEYWORD_TOKEN.get(entry.easingKeyword >>> 0);
    return token !== undefined ? token : null;
  }
  if (kind === SIDE_V2_EASING_KIND.cubicBezier) {
    const x1 = Number(entry.bezierX1);
    const y1 = Number(entry.bezierY1);
    const x2 = Number(entry.bezierX2);
    const y2 = Number(entry.bezierY2);
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    return `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`;
  }
  if (kind === SIDE_V2_EASING_KIND.steps) {
    const count = Number(entry.stepsCount);
    const position = V2_STEPS_POSITION_TOKEN.get(entry.stepsPosition >>> 0);
    if (!Number.isInteger(count) || count < 1 || position === undefined) return null;
    return `steps(${count}, ${position})`;
  }
  return null;
}

function v2AnimationStyleFromRow(row, tables) {
  if (!row || !Array.isArray(row.entries)) return null;
  const animations = [];
  const transitions = [];
  for (const entry of row.entries) {
    if (!entry || typeof entry !== 'object') return null;
    const timingFunction = v2EasingTimingString(entry);
    if (timingFunction === null) return null;
    const duration = Number(entry.duration);
    const delay = Number(entry.delay);
    if (!Number.isFinite(duration) || !Number.isFinite(delay)) return null;
    const entryKind = entry.entryKind >>> 0;
    if (entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.animation) {
      let name = null;
      const keyframesId = entry.keyframesRef >>> 0;
      if (keyframesId !== 0) {
        name = v2InternerValue(tables, 'keyframes', keyframesId);
        if (typeof name !== 'string') return null;
      }
      const direction = V2_ANIMATION_DIRECTION_NAME.get(entry.direction >>> 0);
      const fillMode = V2_FILL_MODE_NAME.get(entry.fillMode >>> 0);
      const playState = V2_PLAY_STATE_NAME.get(entry.playState >>> 0);
      if (!direction || !fillMode || !playState) return null;
      const iterationKind = entry.iterationKind >>> 0;
      let iterationCount;
      if (iterationKind === SIDE_V2_ITERATION_KIND.infinite) iterationCount = 'infinite';
      else if (iterationKind === SIDE_V2_ITERATION_KIND.finite) {
        iterationCount = Number(entry.iterationCount);
        if (!Number.isFinite(iterationCount) || !(iterationCount > 0)) return null;
      } else return null;
      animations.push({ name, duration, delay, timingFunction, iterationCount, direction, fillMode, playState });
    } else if (entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.transition) {
      let property = 'all';
      const propertyId = entry.propertyId >>> 0;
      if (propertyId !== 0) {
        property = v2InternerValue(tables, 'properties', propertyId);
        if (typeof property !== 'string') return null;
      }
      transitions.push({ property, duration, delay, timingFunction });
    } else return null;
  }
  if (animations.length === 0 && transitions.length === 0) return null;
  return { animations, transitions };
}

const V2_EASING_KEYWORD_KEYS = new Set([
  'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
]);

// Canonical easing token shared by decoded v2 easing rows and
// shorthand-parsed timingFunction strings: lowercase keywords, whitespace-free
// cubic-bezier numbers, and steps() with the CSS default `end` position
// spelled out (`steps(4)` and `steps(4, end)` compare equal).
function v2EasingCanonicalKey(timingFunction) {
  if (typeof timingFunction !== 'string') return null;
  const token = timingFunction.trim();
  const low = token.toLowerCase();
  if (V2_EASING_KEYWORD_KEYS.has(low)) return low;
  if (low.startsWith('cubic-bezier(') && low.endsWith(')')) {
    const parts = token.slice(token.indexOf('(') + 1, -1).split(',').map((p) => Number(p.trim()));
    if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
    return `cubic-bezier(${parts.join(',')})`;
  }
  if (low.startsWith('steps(') && low.endsWith(')')) {
    const parts = token.slice(token.indexOf('(') + 1, -1).split(',').map((p) => p.trim().toLowerCase());
    if (parts.length < 1 || parts.length > 2) return null;
    const count = Number(parts[0]);
    if (!Number.isInteger(count) || count < 1) return null;
    const position = parts.length === 2 ? parts[1] : 'end';
    return `steps(${count},${position})`;
  }
  return null;
}

function v2RecordList(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function v2AnimationListsAgree(v2List, legacyList) {
  if (v2List.length !== legacyList.length) return false;
  for (let i = 0; i < v2List.length; i += 1) {
    const v2Entry = v2List[i];
    const legacyEntry = legacyList[i];
    if (!v2Entry || !legacyEntry || typeof legacyEntry !== 'object') return false;
    const legacyName = legacyEntry.name === null || legacyEntry.name === undefined ? null : String(legacyEntry.name);
    if ((v2Entry.name === null ? null : String(v2Entry.name)) !== legacyName) return false;
    if (!sameV2Number(v2Entry.duration, Number(legacyEntry.duration === undefined ? 0 : legacyEntry.duration))) return false;
    if (!sameV2Number(v2Entry.delay, Number(legacyEntry.delay === undefined ? 0 : legacyEntry.delay))) return false;
    const v2Timing = v2EasingCanonicalKey(v2Entry.timingFunction);
    const legacyTiming = v2EasingCanonicalKey(legacyEntry.timingFunction === undefined ? 'ease' : legacyEntry.timingFunction);
    if (v2Timing === null || legacyTiming === null || v2Timing !== legacyTiming) return false;
    const legacyIteration = legacyEntry.iterationCount === undefined ? 1 : legacyEntry.iterationCount;
    if (legacyIteration === 'infinite') {
      if (v2Entry.iterationCount !== 'infinite') return false;
    } else if (v2Entry.iterationCount === 'infinite'
      || !sameV2Number(v2Entry.iterationCount, Number(legacyIteration))) return false;
    if (v2Entry.direction !== String(legacyEntry.direction === undefined ? 'normal' : legacyEntry.direction).toLowerCase()) return false;
    if (v2Entry.fillMode !== String(legacyEntry.fillMode === undefined ? 'none' : legacyEntry.fillMode).toLowerCase()) return false;
    if (v2Entry.playState !== String(legacyEntry.playState === undefined ? 'running' : legacyEntry.playState).toLowerCase()) return false;
  }
  return true;
}

function v2TransitionListsAgree(v2List, legacyList) {
  if (v2List.length !== legacyList.length) return false;
  for (let i = 0; i < v2List.length; i += 1) {
    const v2Entry = v2List[i];
    const legacyEntry = legacyList[i];
    if (!v2Entry || !legacyEntry || typeof legacyEntry !== 'object') return false;
    const legacyProperty = legacyEntry.property === undefined ? 'all' : String(legacyEntry.property);
    if (v2Entry.property !== legacyProperty) return false;
    if (!sameV2Number(v2Entry.duration, Number(legacyEntry.duration === undefined ? 0 : legacyEntry.duration))) return false;
    if (!sameV2Number(v2Entry.delay, Number(legacyEntry.delay === undefined ? 0 : legacyEntry.delay))) return false;
    const v2Timing = v2EasingCanonicalKey(v2Entry.timingFunction);
    const legacyTiming = v2EasingCanonicalKey(legacyEntry.timingFunction === undefined ? 'ease' : legacyEntry.timingFunction);
    if (v2Timing === null || legacyTiming === null || v2Timing !== legacyTiming) return false;
  }
  return true;
}

const V2_PAINT_F32_CHECKS = Object.freeze([
  [STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, STYLE_U32.BG_COLOR_R],
  [STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G, STYLE_U32.BG_COLOR_G],
  [STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B, STYLE_U32.BG_COLOR_B],
  [STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A, STYLE_U32.BG_COLOR_A],
  [STYLE_V2_PAINT_WORD.COLOR_R, STYLE_U32.COLOR_R],
  [STYLE_V2_PAINT_WORD.COLOR_G, STYLE_U32.COLOR_G],
  [STYLE_V2_PAINT_WORD.COLOR_B, STYLE_U32.COLOR_B],
  [STYLE_V2_PAINT_WORD.COLOR_A, STYLE_U32.COLOR_A],
  [STYLE_V2_PAINT_WORD.BORDER_COLOR_R, STYLE_U32.BORDER_COLOR_R],
  [STYLE_V2_PAINT_WORD.BORDER_COLOR_G, STYLE_U32.BORDER_COLOR_G],
  [STYLE_V2_PAINT_WORD.BORDER_COLOR_B, STYLE_U32.BORDER_COLOR_B],
  [STYLE_V2_PAINT_WORD.BORDER_COLOR_A, STYLE_U32.BORDER_COLOR_A],
  [STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT, STYLE_U32.RADIUS_TL],
  [STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT, STYLE_U32.RADIUS_TR],
  [STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT, STYLE_U32.RADIUS_BR],
  [STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT, STYLE_U32.RADIUS_BL],
  [STYLE_V2_PAINT_WORD.LETTER_SPACING, STYLE_U32.LETTER_SPACING],
  [STYLE_V2_PAINT_WORD.FONT_WEIGHT, STYLE_U32.FONT_WEIGHT],
]);

const V2_PX_LENGTH_CHECKS = Object.freeze([
  [STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE, STYLE_U32.BT],
  [STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE, STYLE_U32.BR],
  [STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE, STYLE_U32.BB],
  [STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE, STYLE_U32.BL],
  [STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE, STYLE_U32.PT],
  [STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE, STYLE_U32.PR],
  [STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE, STYLE_U32.PB],
  [STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE, STYLE_U32.PL],
]);

function sameV2Number(a, b) {
  if (Number.isFinite(a) && Number.isFinite(b)) return a === b || (a === 0 && b === 0);
  return Number.isNaN(a) && Number.isNaN(b);
}

function v2ScalarWordValue(words, kindWord, valueWord) {
  if ((words[kindWord] >>> 0) !== STYLE_V2_KIND.scalar.value) return NaN;
  return readV2F32(words, valueWord);
}

const LEGACY_DISPLAY_NAME_BY_CODE = (() => {
  const out = new Map();
  for (const key of Object.keys(DISPLAY)) {
    const code = DISPLAY[key];
    if (typeof code === 'number') out.set(code, key.toLowerCase().replace(/_/g, '-'));
  }
  return out;
})();

const LEGACY_OVERFLOW_NAME_BY_CODE = (() => {
  const out = new Map();
  for (const key of Object.keys(OVERFLOW)) {
    const code = OVERFLOW[key];
    if (typeof code === 'number') out.set(code, key.toLowerCase().replace(/_/g, '-'));
  }
  return out;
})();

const V2_DISPLAY_KEYWORD_SET = new Set(V2_DISPLAY_NAME.values());

function v2NumberClose(a, b) {
  return typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b)
    && (a === b || Math.abs(a - b) <= 1e-6);
}

function v2ColorKey(color) {
  const arr = normalizeColor4(color, null);
  if (!arr) return null;
  return arr.map((channel) => Math.round(channel * 1e6) / 1e6).join(',');
}

function v2SameColor(a, b) {
  const ka = v2ColorKey(a);
  const kb = v2ColorKey(b);
  return ka !== null && kb !== null && ka === kb;
}

function v2NullableColorsAgree(a, b) {
  const na = a === null || a === undefined ? null : normalizeColor4(a, null);
  const nb = b === null || b === undefined ? null : normalizeColor4(b, null);
  if (na === null || nb === null) return na === nb;
  return v2SameColor(na, nb);
}

function v2TextStrokesAgree(a, b) {
  const na = a || null;
  const nb = b || null;
  if (na === null || nb === null) return na === nb;
  return v2NumberClose(Number(na.width), Number(nb.width)) && v2SameColor(na.color, nb.color);
}

function v2KeywordListsAgree(a, b) {
  const na = Array.isArray(a) ? a.slice().sort() : null;
  const nb = Array.isArray(b) ? b.slice().sort() : null;
  if (na === null || nb === null) return na === nb;
  if (na.length !== nb.length) return false;
  for (let i = 0; i < na.length; i += 1) {
    if (na[i] !== nb[i]) return false;
  }
  return true;
}

function v2ShadowLayersMatch(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i];
    const vb = b[i];
    if (!va || !vb || typeof va !== 'object' || typeof vb !== 'object') return false;
    const ax = va.offsetX !== undefined ? va.offsetX : va.x;
    const ay = va.offsetY !== undefined ? va.offsetY : va.y;
    const bx = vb.offsetX !== undefined ? vb.offsetX : vb.x;
    const by = vb.offsetY !== undefined ? vb.offsetY : vb.y;
    if (!v2NumberClose(Number(ax), Number(bx))) return false;
    if (!v2NumberClose(Number(ay), Number(by))) return false;
    if (!v2NumberClose(Number(va.blur), Number(vb.blur))) return false;
    if (!v2NumberClose(Number(va.spread), Number(vb.spread))) return false;
    if ((va.inset === true) !== (vb.inset === true)) return false;
    if (!v2SameColor(va.color, vb.color)) return false;
  }
  return true;
}

function v2GradientCanonicalKey(gradient) {
  if (!gradient || typeof gradient !== 'object') return null;
  const type = gradient.type;
  if (type !== 'linear' && type !== 'radial') return null;
  const repeating = gradient.repeating === true ? 1 : 0;
  let angleKey = 'x';
  if (type === 'linear') {
    const angle = gradient.angle === null || gradient.angle === undefined ? null : Number(gradient.angle);
    if (angle !== null && !Number.isFinite(angle)) return null;
    angleKey = angle === null ? 'x' : String(angle);
  } else {
    const descriptor = gradient.descriptor === null || gradient.descriptor === undefined ? null : String(gradient.descriptor);
    if (descriptor !== null) return null;
  }
  if (!Array.isArray(gradient.stops) || gradient.stops.length === 0) return null;
  const stops = [];
  for (const stop of gradient.stops) {
    if (!stop || typeof stop !== 'object') return null;
    const color = v2ColorKey(stop.color);
    if (color === null) return null;
    const position = stop.position === null || stop.position === undefined ? null : Number(stop.position);
    if (position !== null && !Number.isFinite(position)) return null;
    let lengthKey = '';
    if (stop.length && typeof stop.length === 'object') {
      const value = Number(stop.length.value);
      const unit = stop.length.unit;
      if (!Number.isFinite(value) || typeof unit !== 'string') return null;
      lengthKey = `L${value}|${unit}`;
    }
    stops.push(`${color}@${position === null ? 'x' : position}#${lengthKey}`);
  }
  return `${type}|${repeating}|${angleKey}|${stops.join(';')}`;
}

function v2GradientsAgree(a, b) {
  const ka = v2GradientCanonicalKey(a);
  const kb = v2GradientCanonicalKey(b);
  return ka !== null && kb !== null && ka === kb;
}

function v2BackgroundLayersAgree(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const la = a[i];
    const lb = b[i];
    if (!la || !lb || typeof la !== 'object' || typeof lb !== 'object') return false;
    if (la.type !== lb.type) return false;
    if (la.type === 'url') {
      if (la.url !== lb.url) return false;
    } else if (la.type === 'gradient') {
      if (!v2GradientsAgree(la.gradient, lb.gradient)) return false;
    } else return false;
  }
  return true;
}

function v2TransformCanonical(record) {
  if (!record) return null;
  let matrix = null;
  let pctW = [0, 0];
  let pctH = [0, 0];
  if (Array.isArray(record) || ArrayBuffer.isView(record)) {
    if (record.length !== 6) return null;
    matrix = Array.from(record, (v) => Number(v));
  } else if (typeof record === 'object') {
    if (!Array.isArray(record.matrix) || record.matrix.length !== 6) return null;
    matrix = record.matrix.map((v) => Number(v));
    if (Array.isArray(record.pctW)) pctW = [Number(record.pctW[0] || 0), Number(record.pctW[1] || 0)];
    if (Array.isArray(record.pctH)) pctH = [Number(record.pctH[0] || 0), Number(record.pctH[1] || 0)];
  } else return null;
  if (!matrix.every(Number.isFinite) || !pctW.every(Number.isFinite) || !pctH.every(Number.isFinite)) return null;
  return { matrix, pctW, pctH };
}

function v2TransformsAgree(a, b) {
  const ca = v2TransformCanonical(a);
  const cb = v2TransformCanonical(b);
  if (!ca || !cb) return false;
  for (let i = 0; i < 6; i += 1) {
    if (!v2NumberClose(ca.matrix[i], cb.matrix[i])) return false;
  }
  for (let i = 0; i < 2; i += 1) {
    if (!v2NumberClose(ca.pctW[i], cb.pctW[i])) return false;
    if (!v2NumberClose(ca.pctH[i], cb.pctH[i])) return false;
  }
  return true;
}

function v2TransformIsIdentity(record) {
  const c = v2TransformCanonical(record);
  if (!c) return false;
  const identity = [1, 0, 0, 1, 0, 0];
  for (let i = 0; i < 6; i += 1) {
    if (!v2NumberClose(c.matrix[i], identity[i])) return false;
  }
  return v2NumberClose(c.pctW[0], 0) && v2NumberClose(c.pctW[1], 0)
    && v2NumberClose(c.pctH[0], 0) && v2NumberClose(c.pctH[1], 0);
}

function v2OriginsAgree(a, b) {
  const na = a === undefined || a === null ? null : normalizeTransformOriginRecord(a);
  const nb = b === undefined || b === null ? null : normalizeTransformOriginRecord(b);
  if (na === null || nb === null) return na === nb;
  const az = na.z === undefined ? null : na.z;
  const bz = nb.z === undefined ? null : nb.z;
  return String(na.x) === String(nb.x) && String(na.y) === String(nb.y) && az === bz;
}

function v2FilterChainKey(chain) {
  if (!Array.isArray(chain)) return null;
  const parts = [];
  for (const step of chain) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return null;
    const type = typeof step.type === 'string' ? step.type : null;
    if (type === null) return null;
    if (type === 'url') {
      if (typeof step.url !== 'string') return null;
      parts.push(`url:${step.url}`);
      continue;
    }
    if (type === 'drop-shadow') {
      const ox = Number(step.offsetX);
      const oy = Number(step.offsetY);
      const blur = Number(step.blur);
      if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(blur)) return null;
      const color = v2ColorKey(step.color);
      if (color === null) return null;
      parts.push(`ds:${ox}:${oy}:${blur}:${color}`);
      continue;
    }
    const value = Number(step.value);
    if (!Number.isFinite(value)) return null;
    parts.push(`${type}:${value}`);
  }
  return parts.join('|');
}

function v2NormalizePositionText(value) {
  return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
}

// A `node.styleRecordV2` stamp is written by whichever StyleResolver last
// resolved that node object. Another resolver touching the same node (for
// example an external `layoutOptions.getPseudoStyle` resolver computing an
// unrelated element entry) can leave the stamp pointing at a foreign record
// while `styleOf(node)` still serves the intended v1 record. Refuse words
// that disagree with the record they are paired with and take the legacy path.
// Agreement covers every record-representable field: paint/font f32 words,
// border/padding widths, scalar/line-height/z-index kinds, enum words
// (display/overflow/text-align/white-space/border-style/visibility/
// text-transform), and the side-row payloads that have a 1:1 legacy
// counterpart — the record handle side tables (shadows/transform/gradient/
// image url/font-family) and the box-extras record/duplicate fields
// (text stroke/fill/variant, filter/backdrop chains, transform origin,
// object-fit/position, background-layer list and its single-layer handles,
// animation/transition entries vs the extras animation/transition shorthand
// strings). Animation/transition entries are split by entryKind: a row
// carrying entries of a kind whose extras shorthand is absent/empty, or whose
// decoded entries disagree with the parsed shorthand, rejects the stamp. When
// the extras record itself is absent (v2-only inputs), the animations row is
// trusted as the sole source, like every other side row.
// Schema rev 1 records (M112/M141) are accepted after fail-closed validation:
// reserved words 126..127 must be zero, enum/unit ranges and verticalAlign
// unit/value bits are checked by decodeStyleRecordV2Strict, transformPctFlags
// must match the transforms side row (when present), and non-zero
// displayOverride / textOverflow words must not contradict the legacy display
// slot / extras text-overflow (resolved through textOverflowFromStyleFields, the
// same parser the consumer uses, so `!important` / cssText / object extras shapes
// agree with it). Rev 0 records keep words 120..127 zero. Any failure rejects
// the v2 ctx and the caller falls back to the legacy record.
function v2Rev1TransformPctFlagsFromRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const matrix = row.matrix;
  if (!Array.isArray(matrix) || matrix.length !== 6) return null;
  for (let i = 0; i < 6; i += 1) {
    if (!Number.isFinite(Number(matrix[i]))) return null;
  }
  const tx = finiteOr(Number(row.translatePercentX), 0);
  const ty = finiteOr(Number(row.translatePercentY), 0);
  const cx = finiteOr(Number(row.translatePercentCrossX), 0);
  const cy = finiteOr(Number(row.translatePercentCrossY), 0);
  let flags = 0;
  if (tx !== 0 || cx !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateX;
  if (ty !== 0 || cy !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateY;
  return flags & STYLE_V2_REV1_TRANSFORM_PCT.mask;
}

function v2WordsConsistentWithRecord(words, record, sideTables, extras, tables) {
  try {
    if (words.length !== STYLE_RECORD_V2_STRIDE_WORDS) return false;
    const schemaRev = words[STYLE_V2_WORD.SCHEMA_REV] >>> 0;
    if (schemaRev === 0) {
      for (const word of STYLE_V2_REV0_RESERVED_WORDS) {
        if ((words[word] >>> 0) !== 0) return false;
      }
    } else if (schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V1) {
      let expectedTransformPctFlags = null;
      if (tables && typeof tables === 'object' && Array.isArray(tables.transforms)) {
        const transformRef = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
        expectedTransformPctFlags = transformRef === 0
          ? 0
          : v2Rev1TransformPctFlagsFromRow(tables.transforms[transformRef - 1]);
      }
      const rev1 = decodeStyleRecordV2Strict(
        words,
        expectedTransformPctFlags === null ? undefined : { expectedTransformPctFlags },
      );
      if (rev1.displayOverride !== 0) {
        const legacyDisplayName = LEGACY_DISPLAY_NAME_BY_CODE.get(readStyleU32(record, STYLE_U32.DISPLAY) >>> 0);
        if (legacyDisplayName !== undefined) {
          const expectedDisplayOverride = STYLE_V2_REV1_DISPLAY_OVERRIDE[legacyDisplayName];
          if (expectedDisplayOverride !== undefined && rev1.displayOverride !== expectedDisplayOverride) return false;
        }
      }
      if (rev1.textOverflow !== 0 && extras && typeof extras === 'object' && !Array.isArray(extras)) {
        // Mirror the consumer: resolve the legacy text-overflow keyword with the
        // same parser textOverflowFromStyleFields uses (bare keyword with
        // !important, cssText declaration, or object shape); only an unresolvable
        // extras value (null) skips the cross-check.
        const expectedKeyword = textOverflowFromStyleFields(extras);
        if (expectedKeyword !== null) {
          const expectedTextOverflow = expectedKeyword === 'clip'
            ? STYLE_V2_REV1_TEXT_OVERFLOW.clip
            : STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis;
          if (rev1.textOverflow !== expectedTextOverflow) return false;
        }
      }
    } else {
      return false;
    }
    for (const [v2Word, legacySlot] of V2_PAINT_F32_CHECKS) {
      if (!sameV2Number(readV2F32(words, v2Word), readStyleF32(record, legacySlot))) return false;
    }
    if ((words[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0) !== STYLE_V2_KIND.lineHeight.px
      || !sameV2Number(readV2F32(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE), readStyleF32(record, STYLE_U32.LINE_HEIGHT))) return false;
    if (!sameV2Number(v2ScalarWordValue(words, STYLE_V2_WORD.FONT_SIZE_KIND, STYLE_V2_WORD.FONT_SIZE_VALUE), readStyleF32(record, STYLE_U32.FONT_SIZE))) return false;
    if (!sameV2Number(v2ScalarWordValue(words, STYLE_V2_WORD.OPACITY_KIND, STYLE_V2_WORD.OPACITY_VALUE), readStyleF32(record, STYLE_U32.OPACITY))) return false;
    if ((words[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0) !== STYLE_V2_KIND.zIndex.integer
      || (words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0) !== readStyleI32(record, STYLE_U32.Z_INDEX)) return false;
    if ((words[STYLE_V2_PAINT_WORD.BORDER_STYLE] >>> 0) !== readStyleU32(record, STYLE_U32.BORDER_STYLE)) return false;
    if ((words[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0) !== readStyleU32(record, STYLE_U32.VISIBILITY)) return false;
    if ((words[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0) !== readStyleU32(record, STYLE_U32.TEXT_TRANSFORM)) return false;
    for (const [unitWord, valueWord, legacySlot] of V2_PX_LENGTH_CHECKS) {
      if ((words[unitWord] >>> 0) !== STYLE_V2_UNIT.px) return false;
      if (!sameV2Number(readV2F32(words, valueWord), readStyleF32(record, legacySlot))) return false;
    }
    // Enum words consumed by normalizeStyleRecord without a legacy f32 slot
    // compare: map both sides to keyword names and require agreement.
    const legacyDisplay = readStyleU32(record, STYLE_U32.DISPLAY) >>> 0;
    const legacyDisplayName = LEGACY_DISPLAY_NAME_BY_CODE.get(legacyDisplay);
    if (legacyDisplayName !== undefined) {
      const v2DisplayName = V2_DISPLAY_NAME.get(words[STYLE_V2_WORD.DISPLAY] >>> 0);
      const expectedDisplay = legacyDisplay < DISPLAY.TABLE
        ? legacyDisplayName
        : (V2_DISPLAY_KEYWORD_SET.has(legacyDisplayName) ? legacyDisplayName : 'block');
      if (v2DisplayName !== expectedDisplay) return false;
    }
    const legacyOverflowXName = LEGACY_OVERFLOW_NAME_BY_CODE.get(readStyleU32(record, STYLE_U32.OVERFLOW_X) >>> 0);
    if (legacyOverflowXName !== undefined
      && V2_OVERFLOW_NAME.get(words[STYLE_V2_WORD.OVERFLOW_X] >>> 0) !== legacyOverflowXName) return false;
    const legacyOverflowYName = LEGACY_OVERFLOW_NAME_BY_CODE.get(readStyleU32(record, STYLE_U32.OVERFLOW_Y) >>> 0);
    if (legacyOverflowYName !== undefined
      && V2_OVERFLOW_NAME.get(words[STYLE_V2_WORD.OVERFLOW_Y] >>> 0) !== legacyOverflowYName) return false;
    const legacyTextAlign = enumKeyName(readStyleU32(record, STYLE_U32.TEXT_ALIGN), TEXT_ALIGN, 'left');
    const v2TextAlign = V2_TEXT_ALIGN_NAME.get(words[STYLE_V2_WORD.TEXT_ALIGN] >>> 0);
    if (v2TextAlign !== undefined && LEGACY_TEXT_ALIGN_CODE_BY_NAME[v2TextAlign] !== undefined
      && v2TextAlign !== legacyTextAlign) return false;
    const legacyWhiteSpace = enumKeyName(readStyleU32(record, STYLE_U32.WHITE_SPACE), WHITE_SPACE, 'normal');
    const v2WhiteSpace = V2_WHITE_SPACE_NAME.get(words[STYLE_V2_WORD.WHITE_SPACE] >>> 0);
    if (v2WhiteSpace !== undefined && LEGACY_WHITE_SPACE_CODE_BY_NAME[v2WhiteSpace] !== undefined
      && v2WhiteSpace !== legacyWhiteSpace) return false;

    const extraBox = extras && typeof extras === 'object' && !Array.isArray(extras)
      ? normalizeBoxExtras(extras)
      : null;
    const extraTypography = extras && typeof extras === 'object' && !Array.isArray(extras)
      ? normalizeBoxTypographyFields(extras)
      : null;

    // shadows (word 109): presence + grouped layer payload vs AUX_SHADOW_REF.
    const shadowRefLegacy = readStyleU32(record, STYLE_U32.AUX_SHADOW_REF);
    const shadowWord = words[SIDE_TABLE_REF_WORD.shadows] >>> 0;
    if ((shadowRefLegacy === AUX_NONE) !== (shadowWord === 0)) return false;
    if (tables && shadowWord !== 0) {
      const shadowsState = v2RowState({ words, tables }, 'shadows');
      if (shadowsState && shadowsState.available && shadowsState.row) {
        const split = v2ShadowLayerSplit(shadowsState.row);
        if (sideTables) {
          const legacyShadows = shadowRefLegacy !== AUX_NONE
            ? resolveSideRef(sideTables, 'shadow', shadowRefLegacy)
            : null;
          if (legacyShadows && typeof legacyShadows === 'object' && !Array.isArray(legacyShadows)) {
            const legacyBox = Array.isArray(legacyShadows.boxShadow) ? legacyShadows.boxShadow : [];
            const legacyText = Array.isArray(legacyShadows.textShadow) ? legacyShadows.textShadow : [];
            if (!v2ShadowLayersMatch(split.box, legacyBox) || !v2ShadowLayersMatch(split.text, legacyText)) return false;
          }
        }
        if (extras && typeof extras === 'object' && !Array.isArray(extras)) {
          if (extras.boxShadow !== undefined) {
            const legacyBox = Array.isArray(extras.boxShadow) ? extras.boxShadow : [];
            if (!v2ShadowLayersMatch(split.box, legacyBox)) return false;
          }
          if (extras.textShadow !== undefined || extras.text_shadows !== undefined) {
            const rawText = extras.textShadow !== undefined ? extras.textShadow : extras.text_shadows;
            const legacyText = Array.isArray(rawText) ? rawText : [];
            if (!v2ShadowLayersMatch(split.text, legacyText)) return false;
          }
        }
      }
    }

    // clipShapes (word 111): decoded symbolic clip-path vs extras clipPath.
    const clipShapeWord = words[SIDE_TABLE_REF_WORD.clipShapes] >>> 0;
    if (tables && clipShapeWord !== 0) {
      const clipState = v2RowState({ words, tables }, 'clipShapes');
      if (!clipState || !clipState.available || !clipState.row) return false;
      const v2Clip = clipPathFromV2Row(clipState.row);
      if (v2Clip === undefined) return false;
      if (extraBox && !v2ClipPathsAgree(v2Clip, extraBox.clipPath)) return false;
    }

    // gradients (word 108): presence + reconstructed gradient vs GRAD_REF.
    const gradRefLegacy = readStyleU32(record, STYLE_U32.GRAD_REF);
    const gradWord = words[SIDE_TABLE_REF_WORD.gradients] >>> 0;
    if ((gradRefLegacy === AUX_NONE) !== (gradWord === 0)) return false;
    if (tables && gradWord !== 0 && sideTables) {
      const gradientsState = v2RowState({ words, tables }, 'gradients');
      if (gradientsState && gradientsState.available && gradientsState.row) {
        const v2Raw = legacyGradientFromV2Row(gradientsState.row);
        if (v2Raw !== undefined) {
          const legacyRaw = gradRefLegacy !== AUX_NONE ? resolveSideRef(sideTables, 'gradient', gradRefLegacy) : null;
          if (!legacyRaw || !v2GradientsAgree(v2Raw, legacyRaw)) return false;
        }
      }
    }

    // transforms (word 110): matrix/percentage payload vs TRANSFORM_REF and
    // transform-origin vs the extras record.
    const transformHandle = readStyleU32(record, STYLE_U32.TRANSFORM_REF);
    const transformWord = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
    if (transformHandle !== AUX_NONE && transformWord === 0) return false;
    if (tables && transformWord !== 0) {
      const transformsState = v2RowState({ words, tables }, 'transforms');
      if (transformsState && transformsState.available && transformsState.row) {
        const transformRow = transformsState.row;
        const v2Record = v2TransformRecordFromRow(transformRow);
        const v2Origin = v2TransformOriginFromRow(transformRow);
        if (sideTables) {
          if (transformHandle !== AUX_NONE) {
            const legacyTransform = resolveSideRef(sideTables, 'transform', transformHandle);
            if (!legacyTransform || v2Record === undefined || !v2TransformsAgree(v2Record, legacyTransform)) return false;
          } else if (v2Record !== undefined && !v2TransformIsIdentity(v2Record)) {
            return false;
          }
        }
        if (extraBox && v2Origin !== undefined) {
          const legacyOrigin = extraBox.transformOrigin === null ? null : extraBox.transformOrigin;
          if (v2Origin === null) {
            if (legacyOrigin !== null) return false;
          } else if (!v2OriginsAgree(v2Origin, legacyOrigin)) return false;
        }
      }
    }

    // images (word 119): resource url vs BG_IMAGE_RES_ID and object-fit /
    // object-position vs extras. M184: a present row must decode (or the stamp
    // is rejected) and its fields must agree with the extras record; extras are
    // only a fallback for an absent (word 0) or undecodable row.
    const imageHandle = readStyleU32(record, STYLE_U32.BG_IMAGE_RES_ID);
    const imageWord = words[SIDE_TABLE_REF_WORD.images] >>> 0;
    if (tables && imageWord !== 0) {
      const imagesState = v2RowState({ words, tables }, 'images');
      if (!imagesState || !imagesState.available || !imagesState.row) return false;
      const imageRow = imagesState.row;
      const decodedImage = v2ImagesRowDecoded(imageRow);
      if (decodedImage === null) return false;
      const resourceId = imageRow.resourceId !== undefined ? (imageRow.resourceId >>> 0) : 0;
      const v2Url = resourceId === 0 ? null : v2InternerValue(tables, 'resources', resourceId);
      if (sideTables) {
        const legacyUrl = imageHandle !== AUX_NONE ? resolveSideRef(sideTables, 'image', imageHandle) : null;
        const expectedUrl = typeof legacyUrl === 'string' && legacyUrl !== '' ? legacyUrl : null;
        if (resourceId === 0) {
          if (expectedUrl !== null) return false;
        } else if (typeof v2Url === 'string' && v2Url !== '' && v2Url !== expectedUrl) {
          return false;
        }
      }
      if (extraBox) {
        if (extraBox.objectFit !== null) {
          if (decodedImage.fit === null) {
            if (extraBox.objectFit !== DEFAULT_OBJECT_FIT) return false;
          } else if (decodedImage.fit !== extraBox.objectFit) return false;
        }
        if (typeof extraBox.objectPosition === 'string' && extraBox.objectPosition !== '') {
          const legacyPosition = v2NormalizePositionText(extraBox.objectPosition);
          const v2Position = decodedImage.position === null
            ? null
            : v2NormalizePositionText(decodedImage.position);
          if (v2Position === null) {
            if (legacyPosition !== v2NormalizePositionText(DEFAULT_OBJECT_POSITION)) return false;
          } else if (v2Position !== legacyPosition) return false;
        }
      }
    }

    // textExtras (word 117): font family interner id vs FONT_FAMILY_STR_ID,
    // stroke/fill/variant and the typography keywords vs extras. M184: a
    // present row must decode and agree with the extras record; extras are
    // only a fallback for an absent (word 0) or undecodable row.
    const textExtrasWord = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
    if (tables && textExtrasWord !== 0) {
      const textState = v2RowState({ words, tables }, 'textExtras');
      if (!textState || !textState.available || !textState.row) return false;
      const textRow = textState.row;
      const decodedText = v2TextExtrasRowDecoded(textRow);
      if (decodedText === null) return false;
      if (sideTables) {
        const fontHandle = readStyleU32(record, STYLE_U32.FONT_FAMILY_STR_ID);
        const legacyFamilyRaw = fontHandle !== AUX_NONE ? lookupFontFamilyValue(sideTables, fontHandle) : undefined;
        const expectedFamily = typeof legacyFamilyRaw === 'string' && legacyFamilyRaw !== '' ? legacyFamilyRaw : null;
        const familyId = textRow.fontFamilyId !== undefined ? (textRow.fontFamilyId >>> 0) : 0;
        if (familyId === 0) {
          if (expectedFamily !== null) return false;
        } else {
          const v2Family = v2InternerValue(tables, 'fontFamilies', familyId);
          if (typeof v2Family === 'string' && v2Family !== '' && v2Family !== expectedFamily) return false;
        }
      }
      if (extraBox) {
        if (!v2TextStrokesAgree(decodedText.textStroke, extraBox.textStroke)) return false;
        if (!v2NullableColorsAgree(decodedText.textFillColor, extraBox.textFillColor)) return false;
        if (!v2KeywordListsAgree(decodedText.fontVariantNumeric, meaningfulFontVariantNumeric(extraBox.fontVariantNumeric))) return false;
        if (extraTypography && typeof extraTypography.fontStyle === 'string' && extraTypography.fontStyle !== '') {
          const expected = decodedText.fontStyle !== null ? decodedText.fontStyle : 'normal';
          if (extraTypography.fontStyle !== expected) return false;
        }
        if (extraTypography && typeof extraTypography.whiteSpace === 'string' && extraTypography.whiteSpace !== '') {
          const expected = decodedText.whiteSpace !== null ? decodedText.whiteSpace : 'normal';
          if (extraTypography.whiteSpace !== expected) return false;
        }
        if (extraTypography && typeof extraTypography.wordBreak === 'string' && extraTypography.wordBreak !== '') {
          const expected = decodedText.wordBreak !== null ? decodedText.wordBreak : 'normal';
          if (extraTypography.wordBreak !== expected) return false;
        }
        if (extraTypography && typeof extraTypography.overflowWrap === 'string' && extraTypography.overflowWrap !== '') {
          const expected = decodedText.overflowWrap !== null ? decodedText.overflowWrap : 'normal';
          if (extraTypography.overflowWrap !== expected) return false;
        }
      }
    }

    // filters (word 112) / backdropFilters (word 113): chain payload vs the
    // normalized extras chains.
    const filtersWord = words[SIDE_TABLE_REF_WORD.filters] >>> 0;
    if (tables && filtersWord !== 0 && extraBox) {
      const filtersState = v2RowState({ words, tables }, 'filters');
      if (filtersState && filtersState.available && filtersState.row) {
        const v2Chain = v2FilterChainFromRow(filtersState.row, tables);
        if (v2Chain !== null) {
          const v2Key = v2FilterChainKey(v2Chain);
          const legacyKey = v2FilterChainKey(extraBox.filter);
          if (v2Key === null || legacyKey === null || v2Key !== legacyKey) return false;
        }
      }
    }
    const backdropFiltersWord = words[SIDE_TABLE_REF_WORD.backdropFilters] >>> 0;
    if (tables && backdropFiltersWord !== 0 && extraBox) {
      const backdropState = v2RowState({ words, tables }, 'backdropFilters');
      if (backdropState && backdropState.available && backdropState.row) {
        const v2Chain = v2FilterChainFromRow(backdropState.row, tables);
        if (v2Chain !== null) {
          const v2Key = v2FilterChainKey(v2Chain);
          const legacyKey = v2FilterChainKey(extraBox.backdropFilter);
          if (v2Key === null || legacyKey === null || v2Key !== legacyKey) return false;
        }
      }
    }

    // backgroundLayers (word 114): reconstructed layer list vs extras and,
    // for single-layer lists, the single GRAD_REF / BG_IMAGE_RES_ID handle.
    const backgroundLayersWord = words[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0;
    if (tables && backgroundLayersWord !== 0) {
      const layersState = v2RowState({ words, tables }, 'backgroundLayers');
      if (layersState && layersState.available && layersState.row) {
        const v2Layers = legacyBackgroundLayersFromV2Row(layersState.row, tables);
        if (Array.isArray(v2Layers)) {
          if (extraBox && Array.isArray(extraBox.backgroundLayers)
            && !v2BackgroundLayersAgree(v2Layers, extraBox.backgroundLayers)) return false;
          if (sideTables && v2Layers.length === 1) {
            const layer = v2Layers[0];
            if (layer.type === 'url') {
              const legacyUrl = imageHandle !== AUX_NONE ? resolveSideRef(sideTables, 'image', imageHandle) : null;
              if (typeof legacyUrl !== 'string' || legacyUrl !== layer.url) return false;
            } else if (layer.type === 'gradient' && gradWord !== 0) {
              const legacyRaw = resolveSideRef(sideTables, 'gradient', gradRefLegacy);
              if (!legacyRaw || !v2GradientsAgree(layer.gradient, legacyRaw)) return false;
            }
          }
        }
      }
    }

    // animations (word 116): decoded animation/transition entries vs the
    // extras animation/transition shorthand strings (both serialize the same
    // structured resolver records). A row carrying entries of a kind whose
    // legacy shorthand is absent/empty conflicts, as does any field mismatch.
    const animationsWord = words[SIDE_TABLE_REF_WORD.animations] >>> 0;
    if (tables && animationsWord !== 0 && extraBox) {
      const animationsState = v2RowState({ words, tables }, 'animations');
      if (animationsState && animationsState.available && animationsState.row) {
        const v2Animation = v2AnimationStyleFromRow(animationsState.row, tables);
        if (!v2Animation) return false;
        const legacyAnimationText = typeof extraBox.animation === 'string' && extraBox.animation.trim() !== ''
          ? extraBox.animation
          : null;
        if (legacyAnimationText === null) {
          if (v2Animation.animations.length > 0) return false;
        } else {
          const legacyAnimation = parseAnimationShorthand(legacyAnimationText);
          if (legacyAnimation === null
            || !v2AnimationListsAgree(v2Animation.animations, v2RecordList(legacyAnimation))) return false;
        }
        const legacyTransitionText = typeof extraBox.transition === 'string' && extraBox.transition.trim() !== ''
          ? extraBox.transition
          : null;
        if (legacyTransitionText === null) {
          if (v2Animation.transitions.length > 0) return false;
        } else {
          const legacyTransition = parseTransitionShorthand(legacyTransitionText);
          if (legacyTransition === null
            || !v2TransitionListsAgree(v2Animation.transitions, v2RecordList(legacyTransition))) return false;
        }
      }
    }
    return true;
  } catch (_v2ConsistencyError) {
    return false;
  }
}

function isStyleRecord(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw instanceof ArrayBuffer) return raw.byteLength >= STYLE_STRIDE_U32 * 4;
  if (ArrayBuffer.isView(raw)) return raw.byteLength >= STYLE_STRIDE_U32 * 4;
  return Boolean(raw.f32 && raw.u32 && typeof raw.f32.length === 'number');
}

function refValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || value === AUX_NONE)) return null;
  return value;
}

function defaultNormalizedStyle() {
  return {
    bgColor: [0, 0, 0, 0],
    color: [0, 0, 0, 1],
    borderColor: [0, 0, 0, 1],
    borderWidths: [0, 0, 0, 0],
    borderWidth: 0,
    borderStyle: BORDER_STYLE.NONE,
    radius: [0, 0, 0, 0],
    radiusRaw: null,
    opacity: 1,
    // M1474: CSS blend/isolation group fields (normal/auto defaults keep
    // legacy plans group-free).
    mixBlendMode: 'normal',
    isolation: 'auto',
    zIndex: 0,
    display: DISPLAY.BLOCK,
    visibility: VISIBILITY.VISIBLE,
    visibilityExplicit: false,
    overflowX: OVERFLOW.VISIBLE,
    overflowY: OVERFLOW.VISIBLE,
    transform: null,
    transformRef: null,
    shadowRef: null,
    // M700: static text-shadow layers (empty = none). The packed style
    // record has no text-shadow slot, so record normalization fills this
    // from explicit style/extras fields when present.
    textShadowRef: [],
    gradRef: null,
    backgroundLayers: null,
    textGradient: null,
    bgImageResId: null,
    objectFit: null,
    objectPosition: null,
    backdropBlur: 0,
    flags: 0,
    fontSize: 16,
    letterSpacing: 0,
    fontFamilyStrId: null,
    lineHeight: 0,
    fontWeight: 400,
    fontStyle: 'normal',
    fontFamily: null,
    fontFamilyList: null,
    fontFamilyCss: null,
    clipPath: null,
    resolvedClipPath: null,
    clipBox: null,
    filter: [],
    backdropFilter: [],
    fontVariantNumeric: null,
    animation: null,
    transition: null,
    backgroundClip: null,
    textFillColor: null,
    textStroke: null,
    // M850: text-overflow keyword ('clip' | 'ellipsis' | null) + text-decoration record
    // ({ lines, style, color, thickness, offset } | null); both arrive via plain style /
    // box-extras fields (the 80-word StyleRecord has no slot for either).
    textOverflow: null,
    textDecoration: null,
    // M871: `::selection` declaration ({ backgroundColor, color } | null); null =
    // no declared selection style — selected glyphs then still paint the
    // platform default highlight (see DEFAULT_SELECTION_STYLE).
    selectionStyle: null,
    // M712: transform-origin token (resolver `{x, y, z}` or pixel/array form); null = absent, items
    // then pack with the legacy zero origin slots.
    transformOrigin: null,
    paddingWidths: [0, 0, 0, 0],
    whiteSpace: 'normal',
    wordBreak: 'normal',
    overflowWrap: 'normal',
    textAlign: 'left',
    textTransform: 'none',
  };
}

function normalizeStyleRecord(record, sideTables, extras, v2) {
  const f = (i) => readStyleF32(record, i);
  const u = (i) => readStyleU32(record, i);
  const i32 = (i) => readStyleI32(record, i);
  let v2ctx = normalizeStyleV2Context(v2);
  if (v2ctx && !v2WordsConsistentWithRecord(v2ctx.words, record, sideTables, extras, v2ctx.tables)) v2ctx = null;
  const vw = v2ctx ? v2ctx.words : null;
  const vt = v2ctx ? v2ctx.tables : null;
  const v2OwnsRows = Boolean(v2ctx && vt);
  // M172: each v2 row owns its style field only when the row is present and
  // decodes; an absent (word 0) or undecodable row keeps the legacy
  // BoxExtras/extras/provider fallback that assembly recovery relies on.
  const clipRowState = v2RowState(v2ctx, 'clipShapes');
  const filtersRowState = v2RowState(v2ctx, 'filters');
  const backdropFiltersRowState = v2RowState(v2ctx, 'backdropFilters');
  const shadowState = v2RowState(v2ctx, 'shadows');
  const transformsState = v2RowState(v2ctx, 'transforms');
  const backgroundLayersState = v2RowState(v2ctx, 'backgroundLayers');
  const animationsState = v2RowState(v2ctx, 'animations');
  // M184: images (word 119) and textExtras (word 117) rows own their fields
  // when present and decodable; an absent (word 0) or undecodable row keeps
  // the legacy BoxExtras/extras fallback.
  const imagesState = v2RowState(v2ctx, 'images');
  const v2ImagesRow = imagesState && imagesState.available ? imagesState.row : null;
  const v2ImagesDecoded = v2ImagesRow !== null ? v2ImagesRowDecoded(v2ImagesRow) : null;
  const v2ImagesOwned = Boolean(v2OwnsRows && v2ImagesRow !== null && v2ImagesDecoded !== null);
  const textExtrasState = v2RowState(v2ctx, 'textExtras');
  const textExtrasAvailable = Boolean(textExtrasState && textExtrasState.available);
  const textExtrasRow = textExtrasAvailable ? textExtrasState.row : null;
  const v2TextExtrasDecoded = textExtrasRow !== null ? v2TextExtrasRowDecoded(textExtrasRow) : null;
  const v2TextExtrasOwned = Boolean(v2OwnsRows && textExtrasRow !== null && v2TextExtrasDecoded !== null);
  const v2DecodedClip = v2OwnsRows && clipRowState && clipRowState.available && clipRowState.row
    ? clipPathFromV2Row(clipRowState.row)
    : undefined;
  const v2ClipOwned = v2DecodedClip !== undefined && v2DecodedClip !== null;
  const v2FilterChain = v2OwnsRows && filtersRowState && filtersRowState.available && filtersRowState.row
    ? v2FilterChainFromRow(filtersRowState.row, vt)
    : null;
  const v2BackdropFilterChain = v2OwnsRows && backdropFiltersRowState && backdropFiltersRowState.available && backdropFiltersRowState.row
    ? v2FilterChainFromRow(backdropFiltersRowState.row, vt)
    : null;
  const v2BackgroundLayersDecoded = v2OwnsRows && backgroundLayersState && backgroundLayersState.available && backgroundLayersState.row
    ? legacyBackgroundLayersFromV2Row(backgroundLayersState.row, vt)
    : undefined;
  const v2AnimationStyle = v2OwnsRows && animationsState && animationsState.available && animationsState.row
    ? v2AnimationStyleFromRow(animationsState.row, vt)
    : null;
  const v2F = (word) => {
    if (!vw) return null;
    const value = readV2F32(vw, word);
    return Number.isFinite(value) ? value : null;
  };
  const v2PxLength = (unitWord, valueWord) => {
    if (!vw) return null;
    if ((vw[unitWord] >>> 0) !== STYLE_V2_UNIT.px) return null;
    return v2F(valueWord);
  };
  const v2Color = (redWord) => {
    if (!vw) return null;
    const r = v2F(redWord);
    const g = v2F(redWord + 1);
    const b = v2F(redWord + 2);
    const a = v2F(redWord + 3);
    if (r === null || g === null || b === null || a === null) return null;
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  };
  const v2Scalar = (kindWord, valueWord) => {
    if (!vw) return null;
    if ((vw[kindWord] >>> 0) !== STYLE_V2_KIND.scalar.value) return null;
    return v2F(valueWord);
  };
  const pickNonNegative = (v2Value, legacyValue) => Math.max(0, finiteOr(v2Value !== null ? v2Value : legacyValue, 0));
  const borderWidths = [
    pickNonNegative(v2PxLength(STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE), f(STYLE_U32.BT)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE), f(STYLE_U32.BR)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE), f(STYLE_U32.BB)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE), f(STYLE_U32.BL)),
  ];
  const paddingWidths = [
    pickNonNegative(v2PxLength(STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE), f(STYLE_U32.PT)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE), f(STYLE_U32.PR)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE), f(STYLE_U32.PB)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE), f(STYLE_U32.PL)),
  ];
  const radius = [
    pickNonNegative(v2F(STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT), f(STYLE_U32.RADIUS_TL)),
    pickNonNegative(v2F(STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT), f(STYLE_U32.RADIUS_TR)),
    pickNonNegative(v2F(STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT), f(STYLE_U32.RADIUS_BR)),
    pickNonNegative(v2F(STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT), f(STYLE_U32.RADIUS_BL)),
  ];
  const bgColor = v2Color(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R)
    || [clamp01(f(STYLE_U32.BG_COLOR_R)), clamp01(f(STYLE_U32.BG_COLOR_G)), clamp01(f(STYLE_U32.BG_COLOR_B)), clamp01(f(STYLE_U32.BG_COLOR_A))];
  const color = v2Color(STYLE_V2_PAINT_WORD.COLOR_R)
    || [clamp01(f(STYLE_U32.COLOR_R)), clamp01(f(STYLE_U32.COLOR_G)), clamp01(f(STYLE_U32.COLOR_B)), clamp01(f(STYLE_U32.COLOR_A))];
  const borderColor = v2Color(STYLE_V2_PAINT_WORD.BORDER_COLOR_R)
    || [clamp01(f(STYLE_U32.BORDER_COLOR_R)), clamp01(f(STYLE_U32.BORDER_COLOR_G)), clamp01(f(STYLE_U32.BORDER_COLOR_B)), clamp01(f(STYLE_U32.BORDER_COLOR_A))];
  const borderStyle = vw ? (vw[STYLE_V2_PAINT_WORD.BORDER_STYLE] >>> 0) : u(STYLE_U32.BORDER_STYLE);
  const visibility = vw ? (vw[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0) : u(STYLE_U32.VISIBILITY);
  let display = u(STYLE_U32.DISPLAY);
  if (vw) {
    const name = V2_DISPLAY_NAME.get(vw[STYLE_V2_WORD.DISPLAY] >>> 0);
    if (name !== undefined && DISPLAY_BY_NAME[name] !== undefined && display < DISPLAY.TABLE) display = DISPLAY_BY_NAME[name];
  }
  let overflowX = u(STYLE_U32.OVERFLOW_X);
  let overflowY = u(STYLE_U32.OVERFLOW_Y);
  if (vw) {
    const xName = V2_OVERFLOW_NAME.get(vw[STYLE_V2_WORD.OVERFLOW_X] >>> 0);
    const yName = V2_OVERFLOW_NAME.get(vw[STYLE_V2_WORD.OVERFLOW_Y] >>> 0);
    if (xName !== undefined && OVERFLOW_BY_NAME[xName] !== undefined) overflowX = OVERFLOW_BY_NAME[xName];
    if (yName !== undefined && OVERFLOW_BY_NAME[yName] !== undefined) overflowY = OVERFLOW_BY_NAME[yName];
  }
  let zIndex = i32(STYLE_U32.Z_INDEX);
  if (vw && (vw[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0) === STYLE_V2_KIND.zIndex.integer) {
    zIndex = vw[STYLE_V2_WORD.Z_INDEX_VALUE] | 0;
  }
  let lineHeight = Math.max(0, finiteOr(f(STYLE_U32.LINE_HEIGHT), 0));
  if (vw && (vw[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0) === STYLE_V2_KIND.lineHeight.px) {
    const pxLineHeight = v2F(STYLE_V2_WORD.LINE_HEIGHT_VALUE);
    if (pxLineHeight !== null) lineHeight = Math.max(0, pxLineHeight);
  }
  let textAlign = enumKeyName(u(STYLE_U32.TEXT_ALIGN), TEXT_ALIGN, 'left');
  if (vw) {
    const name = V2_TEXT_ALIGN_NAME.get(vw[STYLE_V2_WORD.TEXT_ALIGN] >>> 0);
    if (name !== undefined && LEGACY_TEXT_ALIGN_CODE_BY_NAME[name] !== undefined) textAlign = name;
  }
  const v2LetterSpacing = vw ? v2F(STYLE_V2_PAINT_WORD.LETTER_SPACING) : null;
  const letterSpacing = v2LetterSpacing !== null ? v2LetterSpacing : finiteOr(f(STYLE_U32.LETTER_SPACING), 0);
  const v2FontWeight = vw ? v2F(STYLE_V2_PAINT_WORD.FONT_WEIGHT) : null;
  const fontWeight = normalizeFontWeight(v2FontWeight !== null ? v2FontWeight : f(STYLE_U32.FONT_WEIGHT));
  const fontSize = Math.max(0, finiteOr(v2Scalar(STYLE_V2_WORD.FONT_SIZE_KIND, STYLE_V2_WORD.FONT_SIZE_VALUE), Math.max(0, finiteOr(f(STYLE_U32.FONT_SIZE), 16))));
  const opacity = clamp01(finiteOr(v2Scalar(STYLE_V2_WORD.OPACITY_KIND, STYLE_V2_WORD.OPACITY_VALUE), f(STYLE_U32.OPACITY)));
  const textTransformCode = vw ? (vw[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0) : u(STYLE_U32.TEXT_TRANSFORM);
  const fontFamilyStrId = refValue(u(STYLE_U32.FONT_FAMILY_STR_ID));
  let fontFamilyInfo = resolveFontFamilyInfo(sideTables, fontFamilyStrId);
  if (textExtrasAvailable) {
    const fontFamilyId = textExtrasRow && textExtrasRow.fontFamilyId !== undefined ? (textExtrasRow.fontFamilyId >>> 0) : 0;
    if (fontFamilyId === 0) {
      fontFamilyInfo = { name: null, list: null, css: null };
    } else {
      const familyCss = v2InternerValue(vt, 'fontFamilies', fontFamilyId);
      if (typeof familyCss === 'string') {
        const list = parseFontFamilyList(familyCss);
        fontFamilyInfo = {
          name: parseFontFamilyName(familyCss),
          list,
          css: list && list.length > 0 ? formatFontFamilyList(list) : null,
        };
      }
    }
  }
  const shadowRefValue = refValue(u(STYLE_U32.AUX_SHADOW_REF));
  // M1260: the packed StyleRecord has no text-shadow slot, so the text half
  // of the grouped shadow side-table entry (or the resolver box-extras
  // `textShadow`/`text_shadows` list) supplies the static layers for every
  // real resolver-produced element/pseudo record. Without this the whole
  // text-shadow list vanished on the StyleRecord path (glyph.textShadow
  // undefined). Missing/empty stays [] like defaultNormalizedStyle.
  let textShadowRef = [];
  let shadowMeta = null;
  if (shadowState && shadowState.available) {
    const shadowSplit = v2ShadowLayerSplit(shadowState.row);
    shadowMeta = { available: true, boxLayers: shadowSplit.box, textLayers: shadowSplit.text };
    textShadowRef = normalizeTextShadowLayers({ textShadow: shadowSplit.text });
  } else {
    // Dead extras read guard (M172): only consult extras/side tables when the
    // shadow row is unavailable; an available row (incl. word 0) owns the field.
    let layers = [];
    try {
      if (extras && typeof extras === 'object' && !Array.isArray(extras)) {
        layers = normalizeTextShadowLayers(
          extras.textShadow !== undefined ? extras.textShadow : extras.text_shadows,
        );
      }
    } catch (_textShadowExtrasError) {
      layers = [];
    }
    if (layers.length === 0) {
      try {
        const grouped = resolveSideRef(sideTables, 'shadow', shadowRefValue);
        if (grouped && Array.isArray(grouped.textShadow)) {
          layers = normalizeTextShadowLayers(grouped.textShadow);
        }
      } catch (_textShadowGroupedError) {
        layers = [];
      }
    }
    textShadowRef = layers;
  }
  const boxFields = mergeBoxExtrasFields({
    objectFit: null,
    objectPositionRaw: null,
    backdropBlur: Math.max(0, finiteOr(f(STYLE_U32.BACKDROP_BLUR), 0)),
    clipPath: null,
    resolvedClipPath: null,
    clipBox: null,
    filter: null,
    backdropFilter: null,
    fontVariantNumeric: null,
    animation: null,
    transition: null,
    backgroundLayers: null,
    textGradient: null,
    textStroke: null,
    // M850: extras carry no textOverflow/textDecoration slots in the contract; read raw (like
    // textGradient) so plain-style/extras producers can still declare them.
    // M871: same raw read for the `::selection` declaration.
    textOverflow: null,
    textDecoration: null,
    selectionStyle: null,
    transformOrigin: null,
  }, extras, {
    skipV2OwnedFields: {
      clipPath: v2ClipOwned,
      filter: v2FilterChain !== null,
      backdropFilter: v2BackdropFilterChain !== null,
      animation: Boolean(v2AnimationStyle),
      transition: Boolean(v2AnimationStyle),
      backgroundLayers: v2BackgroundLayersDecoded !== undefined,
      objectFit: v2ImagesOwned,
      objectPosition: v2ImagesOwned,
      textStroke: v2TextExtrasOwned,
      textFillColor: v2TextExtrasOwned,
      fontVariantNumeric: v2TextExtrasOwned,
      fontStyle: v2TextExtrasOwned,
      whiteSpace: v2TextExtrasOwned,
      wordBreak: v2TextExtrasOwned,
      overflowWrap: v2TextExtrasOwned,
    },
  });
  const legacyBackdropBlur = Math.max(0, finiteOr(f(STYLE_U32.BACKDROP_BLUR), 0));
  let textStroke = boxFields.textStroke;
  let textFillColor = boxFields.textFillColor;
  let fontVariantNumeric = boxFields.fontVariantNumeric;
  // M184: a present+decoded textExtras row owns stroke/fill/variant; absent
  // (word 0) or undecodable rows keep the extras fallback merged above.
  if (v2TextExtrasOwned) {
    textStroke = v2TextExtrasDecoded.textStroke;
    textFillColor = v2TextExtrasDecoded.textFillColor;
    fontVariantNumeric = v2TextExtrasDecoded.fontVariantNumeric;
  }
  let clipPath = boxFields.clipPath;
  let resolvedClipPath = boxFields.resolvedClipPath;
  let clipBox = boxFields.clipBox;
  if (v2ClipOwned) {
    clipPath = v2DecodedClip;
    if (boxFields.resolvedClipPath === null) {
      resolvedClipPath = null;
      clipBox = null;
    } else {
      resolvedClipPath = boxFields.resolvedClipPath;
      clipBox = boxFields.clipBox;
    }
  }
  const filter = v2FilterChain !== null ? v2FilterChain : boxFields.filter;
  let backdropFilter;
  let backdropBlur;
  if (v2BackdropFilterChain !== null) {
    backdropFilter = v2BackdropFilterChain;
    backdropBlur = v2BackdropFilterChain.length > 0
      ? backdropBlurFromFilterChain(v2BackdropFilterChain)
      : legacyBackdropBlur;
  } else {
    backdropFilter = boxFields.backdropFilter;
    backdropBlur = boxFields.backdropBlur;
  }
  let objectFit = boxFields.objectFit;
  let objectPosition = boxFields.objectPosition;
  // M184: a present+decoded images row owns object-fit/object-position; absent
  // (word 0) or undecodable rows keep the extras fallback merged above.
  if (v2ImagesOwned) {
    const fitNorm = v2ImagesDecoded.fit;
    const positionText = v2ImagesDecoded.position;
    const declares = (fitNorm !== null && fitNorm !== DEFAULT_OBJECT_FIT)
      || (positionText !== null && positionText !== DEFAULT_OBJECT_POSITION);
    if (declares && fitNorm !== null) {
      objectFit = fitNorm;
      objectPosition = positionText;
    } else {
      objectFit = null;
      objectPosition = null;
    }
  }
  let imageMeta = null;
  if (v2ImagesRow !== null) {
    const resourceId = v2ImagesRow.resourceId !== undefined ? (v2ImagesRow.resourceId >>> 0) : 0;
    if (resourceId === 0) {
      imageMeta = { available: true, url: null };
    } else {
      const url = v2InternerValue(vt, 'resources', resourceId);
      if (typeof url === 'string' && url !== '') imageMeta = { available: true, url };
    }
  }
  // M184: font-style / white-space / word-break / overflow-wrap follow the
  // textExtras row when owned; otherwise the legacy channels (record slot /
  // v2 word for white-space, BoxExtras extras for all four) apply.
  let fontStyle = 'normal';
  let whiteSpace = enumKeyName(u(STYLE_U32.WHITE_SPACE), WHITE_SPACE, 'normal');
  if (vw) {
    const name = V2_WHITE_SPACE_NAME.get(vw[STYLE_V2_WORD.WHITE_SPACE] >>> 0);
    if (name !== undefined && LEGACY_WHITE_SPACE_CODE_BY_NAME[name] !== undefined) whiteSpace = name;
  }
  let wordBreak = 'normal';
  let overflowWrap = 'normal';
  if (v2TextExtrasOwned) {
    if (v2TextExtrasDecoded.fontStyle !== null) fontStyle = v2TextExtrasDecoded.fontStyle;
    if (v2TextExtrasDecoded.whiteSpace !== null) whiteSpace = v2TextExtrasDecoded.whiteSpace;
    if (v2TextExtrasDecoded.wordBreak !== null) wordBreak = v2TextExtrasDecoded.wordBreak;
    if (v2TextExtrasDecoded.overflowWrap !== null) overflowWrap = v2TextExtrasDecoded.overflowWrap;
  } else {
    if (boxFields.fontStyle !== null) fontStyle = boxFields.fontStyle;
    if (boxFields.whiteSpace !== null) whiteSpace = boxFields.whiteSpace;
    if (boxFields.wordBreak !== null) wordBreak = boxFields.wordBreak;
    if (boxFields.overflowWrap !== null) overflowWrap = boxFields.overflowWrap;
  }
  let transformOrigin = boxFields.transformOrigin;
  let transformMeta = null;
  if (transformsState && transformsState.available) {
    const row = transformsState.row;
    if (!row) {
      transformOrigin = null;
      transformMeta = { available: true, record: null };
    } else {
      const originCandidate = v2TransformOriginFromRow(row);
      if (originCandidate !== undefined) transformOrigin = originCandidate;
      const record = v2TransformRecordFromRow(row);
      if (record !== undefined) transformMeta = { available: true, record };
    }
  }
  let gradientMeta = null;
  const gradientsState = v2RowState(v2ctx, 'gradients');
  if (gradientsState && gradientsState.available) {
    if (!gradientsState.row) {
      gradientMeta = { available: true, raw: null };
    } else {
      const raw = legacyGradientFromV2Row(gradientsState.row);
      if (raw !== undefined) gradientMeta = { available: true, raw };
    }
  }
  let backgroundLayersMeta = null;
  if (backgroundLayersState && backgroundLayersState.available) {
    if (!backgroundLayersState.row) {
      backgroundLayersMeta = { available: true, layers: null };
    } else {
      const layers = legacyBackgroundLayersFromV2Row(backgroundLayersState.row, vt);
      if (layers !== undefined) backgroundLayersMeta = { available: true, layers };
    }
  }
  const animationStyleMeta = v2AnimationStyle;
  let animation = boxFields.animation;
  let transition = boxFields.transition;
  if (animationStyleMeta) {
    let rawAnimation = null;
    let rawTransition = null;
    if (extras && typeof extras === 'object' && !Array.isArray(extras)) {
      try {
        if (animationStyleMeta.animations.length > 0 && typeof extras.animation === 'string') rawAnimation = extras.animation;
        if (animationStyleMeta.transitions.length > 0 && typeof extras.transition === 'string') rawTransition = extras.transition;
      } catch (_rawShorthandError) {
        rawAnimation = null;
        rawTransition = null;
      }
    }
    animation = rawAnimation !== null
      ? rawAnimation
      : (animationStyleMeta.animations.length > 0 ? serializeAnimationShorthand(animationStyleMeta.animations) : null);
    transition = rawTransition !== null
      ? rawTransition
      : (animationStyleMeta.transitions.length > 0 ? serializeTransitionShorthand(animationStyleMeta.transitions) : null);
  }
  const style = {
    bgColor,
    color,
    borderColor,
    borderWidths,
    borderWidth: Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]),
    borderStyle,
    radius,
    // M992: a raw border-radius declaration on the style/extras wins at paint
    // time (resolved against the element box in resolveBoxRadii); the f32
    // slots above only carry already-resolved px (viewport-based for `%`).
    radiusRaw: radiusRawFromStyleFields(extras),
    opacity,
    // M1474: the packed StyleRecord has no slot for either property; both ride
    // the extras record (runtime folds the resolver effective map into extras).
    mixBlendMode: boxFields.mixBlendMode,
    isolation: boxFields.isolation,
    zIndex,
    display,
    visibility,
    visibilityExplicit: true,
    overflowX,
    overflowY,
    transform: normalizeMatrix(refValue(u(STYLE_U32.TRANSFORM_REF))),
    transformRef: refValue(u(STYLE_U32.TRANSFORM_REF)),
    shadowRef: shadowRefValue,
    textShadowRef,
    gradRef: refValue(u(STYLE_U32.GRAD_REF)),
    backgroundLayers: boxFields.backgroundLayers,
    textGradient: boxFields.textGradient,
    bgImageResId: refValue(u(STYLE_U32.BG_IMAGE_RES_ID)),
    objectFit,
    objectPosition,
    backdropBlur,
    flags: u(STYLE_U32.FLAGS),
    fontSize,
    letterSpacing,
    fontFamilyStrId,
    lineHeight,
    fontWeight,
    fontStyle,
    fontFamily: fontFamilyInfo.name,
    fontFamilyList: fontFamilyInfo.list,
    fontFamilyCss: fontFamilyInfo.css,
    clipPath,
    resolvedClipPath,
    clipBox,
    filter,
    backdropFilter,
    fontVariantNumeric,
    animation,
    transition,
    backgroundClip: boxFields.backgroundClip,
    textFillColor,
    textStroke,
    // M850: a StyleRecord has no text-overflow / text-decoration slot; explicit style
    // fields and box extras still supply both (merged raw, extras-supplied values).
    // M871: same for the `::selection` declaration.
    textOverflow: boxFields.textOverflow,
    textDecoration: boxFields.textDecoration,
    selectionStyle: boxFields.selectionStyle,
    transformOrigin,
    paddingWidths,
    whiteSpace,
    wordBreak,
    overflowWrap,
    textAlign,
    textTransform: enumKeyName(textTransformCode, TEXT_TRANSFORM, 'none'),
  };
  if (v2ctx) {
    attachStyleV2Meta(style, {
      shadow: shadowMeta,
      transform: transformMeta,
      gradient: gradientMeta,
      backgroundLayers: backgroundLayersMeta,
      image: imageMeta,
      animationStyle: animationStyleMeta,
    });
  }
  return style;
}

/**
 * Pure: normalize a plain resolved style object or a style contract record into a uniform descriptor.
 */
/**
 * Extracts the first family from a CSS `font-family` value (`"Times New Roman", serif` -> `Times New Roman`).
 * Single-name helper kept compatible; use `parseFontFamilyList` for the complete chain.
 */
export function parseFontFamilyName(value) {
  const names = parseFontFamilyList(value);
  return names && names.length > 0 ? names[0] : null;
}

function parseFontFamilyListLenient(text) {
  const names = [];
  let out = '';
  let quote = null;
  let tokenQuoted = false;
  const push = () => {
    const name = tokenQuoted ? out.trim() : out.replace(/\s+/g, ' ').trim();
    if (name.length > 0) names.push(name);
    out = '';
    tokenQuoted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenQuoted = true;
      continue;
    }
    if (ch === ',') {
      push();
      continue;
    }
    out += ch;
  }
  push();
  return names.length > 0 ? names : null;
}

/**
 * Pure: parse a CSS `font-family` list into ordered family names, handling quoted names (commas and
 * escapes inside quotes are preserved) and collapsing unquoted whitespace. Delegates to the air-font-stack
 * CSS parser (CSS escapes such as `\26` decode) and falls back to the lenient scanner for malformed
 * values so previously accepted inputs keep parsing. Returns null for non-strings or empty lists.
 */
export function parseFontFamilyList(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  try {
    const parsed = parseCssFontFamilyList(text);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed.slice();
  } catch (_parseError) {
    // Fall through to the lenient scanner for malformed CSS values.
  }
  return parseFontFamilyListLenient(text);
}

function formatFontFamilyToken(name) {
  const value = String(name).trim();
  if (/^[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_\u00A0-\uFFFF-]*(?: [A-Za-z0-9_\u00A0-\uFFFF-]+)*$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Canonical CSS font-family list string from a list of names (or a raw CSS string).
export function formatFontFamilyList(names) {
  if (Array.isArray(names)) {
    const list = names
      .filter((name) => typeof name === 'string' && name.trim() !== '')
      .map((name) => formatFontFamilyToken(name));
    return list.length > 0 ? list.join(', ') : null;
  }
  const parsed = parseFontFamilyList(names);
  if (!parsed || parsed.length === 0) return null;
  return parsed.map(formatFontFamilyToken).join(', ');
}

function lookupFontFamilyValue(sideTables, ref) {
  if (!sideTables || typeof sideTables !== 'object') return undefined;
  for (const key of ['fontFamilies', 'fontFamily', 'families']) {
    const table = sideTables[key];
    if (table === undefined || table === null) continue;
    let value;
    if (typeof table === 'function') value = table(ref);
    else if (Array.isArray(table) || ArrayBuffer.isView(table)) value = table[ref];
    else if (typeof table.get === 'function') value = table.get(ref);
    else if (typeof table === 'object') value = table[ref];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

// Resolves an M513 `FONT_FAMILY_STR_ID` handle through `sideTables.fontFamilies` (array/Map/get/function/object).
export function resolveFontFamilyName(sideTables, ref) {
  if (ref === undefined || ref === null) return null;
  if (typeof ref === 'string') return parseFontFamilyName(ref);
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (value === undefined) return null;
  return parseFontFamilyName(value);
}

/**
 * Resolves an M513 `FONT_FAMILY_STR_ID` handle (or raw CSS string/name array) into the complete family
 * name list. Null when the handle cannot be resolved or the value has no family names.
 */
export function resolveFontFamilyList(sideTables, ref) {
  if (ref === undefined || ref === null) return null;
  if (Array.isArray(ref)) return ref.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
  if (typeof ref === 'string') return parseFontFamilyList(ref);
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (value === undefined) return null;
  return parseFontFamilyList(typeof value === 'string' ? value : String(value));
}

/**
 * Resolves an M513 `FONT_FAMILY_STR_ID` handle (or raw CSS string/name array) into the canonical complete
 * CSS family list string (e.g. `Arial, sans-serif`). Null when unresolved/empty.
 */
export function resolveFontFamilyCss(sideTables, ref) {
  const names = resolveFontFamilyList(sideTables, ref);
  return names && names.length > 0 ? formatFontFamilyList(names) : null;
}

function resolveFontFamilyInfo(sideTables, ref) {
  const empty = { name: null, list: null, css: null };
  if (ref === undefined || ref === null) return empty;
  if (typeof ref === 'string' || Array.isArray(ref)) {
    const list = resolveFontFamilyList(null, ref);
    return {
      name: list && list.length > 0 ? list[0] : (typeof ref === 'string' ? parseFontFamilyName(ref) : null),
      list,
      css: list && list.length > 0 ? formatFontFamilyList(list) : null,
    };
  }
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return empty;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (typeof value !== 'string') return empty;
  const list = parseFontFamilyList(value);
  return {
    name: parseFontFamilyName(value),
    list,
    css: list && list.length > 0 ? formatFontFamilyList(list) : null,
  };
}

function positiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

// Natural size for object-fit math: resource entry fields first, then the IMG host readback (`naturalWidth`).
function naturalSizeOf(resource, node) {
  const fromResource = resource && typeof resource === 'object'
    ? [
      positiveFinite(resource.naturalWidth) || positiveFinite(resource.width),
      positiveFinite(resource.naturalHeight) || positiveFinite(resource.height),
    ]
    : [null, null];
  const fromNode = node && typeof node === 'object'
    ? [positiveFinite(node.naturalWidth), positiveFinite(node.naturalHeight)]
    : [null, null];
  const width = fromResource[0] !== null ? fromResource[0] : fromNode[0];
  const height = fromResource[1] !== null ? fromResource[1] : fromNode[1];
  if (width === null || height === null || !(width > 0) || !(height > 0)) return null;
  return { width, height };
}

// One axis of CSS `object-position`: a percentage resolves against (content - concrete) so 50% centers and
// 100% aligns the far edge; a px length offsets from the content-box start. Keywords map to 0%/50%/100%.
function parseObjectPositionToken(token, axis) {
  const t = token.trim().toLowerCase();
  if (!t) return null;
  if (axis === 'x' && (t === 'left' || t === 'start')) return { percent: 0 };
  if (axis === 'x' && (t === 'right' || t === 'end')) return { percent: 1 };
  if (axis === 'y' && (t === 'top' || t === 'start')) return { percent: 0 };
  if (axis === 'y' && (t === 'bottom' || t === 'end')) return { percent: 1 };
  if (t === 'center') return { percent: 0.5 };
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return match[2] === '%' || match[2] === undefined ? { percent: value / 100 } : { px: value };
}

function classifyObjectPositionToken(token) {
  if (token === 'left' || token === 'right') return 'x';
  if (token === 'top' || token === 'bottom') return 'y';
  if (token === 'center' || token === 'start' || token === 'end') return 'flex';
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|%)?$/.test(token)) return 'len';
  return 'unknown';
}

function specToOffset(spec, free) {
  const percent = spec && spec.percent !== undefined && spec.percent !== null ? spec.percent : 0;
  const px = spec && spec.px !== undefined && spec.px !== null ? spec.px : 0;
  return percent * free + px;
}

function offsetsFromPositionSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH) {
  return {
    x: xSpec ? specToOffset(xSpec, contentW - concreteW) : (contentW - concreteW) / 2,
    y: ySpec ? specToOffset(ySpec, contentH - concreteH) : (contentH - concreteH) / 2,
  };
}

// `<keyword> <offset>` group of the 3/4-value forms: the offset moves inward from the keyword edge,
// so `right 10px` leaves a 10px gap at the right edge and `right 10%` sits 10% of the free space from it.
function keywordOffsetSpec(keyword, axis, offsetToken) {
  const offset = parseObjectPositionToken(offsetToken, axis);
  if (!offset) return null;
  const base = parseObjectPositionToken(keyword, axis);
  const fromEnd = base !== null && base.percent === 1;
  if (offset.percent !== undefined) return { percent: fromEnd ? 1 - offset.percent : offset.percent };
  return fromEnd ? { percent: 1, px: -offset.px } : { px: offset.px };
}

// CSS Values 4 §8.3 `<position-two>`: with no length/percentage both values are keywords and
// `left`/`right` claim X while `top`/`bottom` claim Y in either order (`center left` is
// `left center`); `center`/`start`/`end` fill the remaining axis in order. As soon as a
// length/percentage appears the form is positional — `[left|center|right|<lp>] [top|center|bottom|<lp>]` —
// so `40px top` and `right 40%` are valid but `top 20px`, `bottom 10%` and `15px left` are not.
function positionTwoValueSpecs(tokens) {
  const classes = tokens.map((token) => classifyObjectPositionToken(token));
  if (classes[0] !== 'len' && classes[1] !== 'len') {
    let xSpec = null;
    let ySpec = null;
    for (let i = 0; i < tokens.length; i++) {
      if (classes[i] === 'x') {
        if (xSpec !== null) return null;
        xSpec = parseObjectPositionToken(tokens[i], 'x');
      } else if (classes[i] === 'y') {
        if (ySpec !== null) return null;
        ySpec = parseObjectPositionToken(tokens[i], 'y');
      }
    }
    for (let i = 0; i < tokens.length; i++) {
      if (classes[i] !== 'flex') continue;
      if (xSpec === null) xSpec = parseObjectPositionToken(tokens[i], 'x');
      else if (ySpec === null) ySpec = parseObjectPositionToken(tokens[i], 'y');
      else return null;
    }
    return { xSpec, ySpec };
  }
  if (classes[0] === 'y' || classes[1] === 'x') return null;
  return { xSpec: parseObjectPositionToken(tokens[0], 'x'), ySpec: parseObjectPositionToken(tokens[1], 'y') };
}

// CSS Values 4 §8.3 `<position-four>`: two `<edge keyword> <offset>` groups, one for each axis,
// in either order; the offset moves inward from its keyword edge. `center` takes no offset and
// cannot head a group. There is no three-value form in `<position>` (that is `<bg-position>`).
function positionFourValueSpecs(tokens) {
  const groups = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const keyword = tokens[i];
    const cls = classifyObjectPositionToken(keyword);
    if ((cls !== 'x' && cls !== 'y' && cls !== 'flex') || keyword === 'center') return null;
    if (classifyObjectPositionToken(tokens[i + 1]) !== 'len') return null;
    groups.push({ keyword, cls, offsetToken: tokens[i + 1] });
  }
  let xSpec = null;
  let ySpec = null;
  const flexGroups = [];
  for (const group of groups) {
    if (group.cls === 'flex') {
      flexGroups.push(group);
      continue;
    }
    const spec = keywordOffsetSpec(group.keyword, group.cls, group.offsetToken);
    if (spec === null) return null;
    if (group.cls === 'x') {
      if (xSpec !== null) return null;
      xSpec = spec;
    } else {
      if (ySpec !== null) return null;
      ySpec = spec;
    }
  }
  for (const group of flexGroups) {
    const axis = xSpec === null ? 'x' : 'y';
    const spec = keywordOffsetSpec(group.keyword, axis, group.offsetToken);
    if (spec === null) return null;
    if (axis === 'x') xSpec = spec;
    else ySpec = spec;
  }
  if (xSpec === null || ySpec === null) return null;
  return { xSpec, ySpec };
}

// CSS Values 4 §8.3 `<position>` token grammar (1/2/4 values only; CSS Images 3 gives
// `object-position` the `<position>` type, not `<bg-position>`). An unknown token anywhere
// invalidates the whole value, as do a duplicated explicit axis and a three-value form;
// callers fall back to centered 50%/50% (the CSS initial value) on null specs.
function positionTokenSequenceSpecs(tokens) {
  if (tokens.length === 0) return null;
  if (tokens.some((token) => classifyObjectPositionToken(token) === 'unknown')) return null;
  if (tokens.length === 1) {
    const token = tokens[0];
    if (classifyObjectPositionToken(token) === 'y') return { xSpec: null, ySpec: parseObjectPositionToken(token, 'y') };
    return { xSpec: parseObjectPositionToken(token, 'x'), ySpec: null };
  }
  if (tokens.length === 2) return positionTwoValueSpecs(tokens);
  if (tokens.length === 4) return positionFourValueSpecs(tokens);
  return null;
}

function objectPositionOffsets(raw, contentW, contentH, concreteW, concreteH) {
  const fallback = { x: (contentW - concreteW) / 2, y: (contentH - concreteH) / 2 };
  if (raw === undefined || raw === null) return fallback;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const tokens = Array.from(raw, (value) => (value === undefined || value === null ? '' : String(value).trim().toLowerCase()));
    const specs = positionTokenSequenceSpecs(tokens);
    return specs ? offsetsFromPositionSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH) : fallback;
  }
  if (typeof raw === 'object') {
    const xRaw = raw.x !== undefined ? raw.x : raw[0];
    const yRaw = raw.y !== undefined ? raw.y : raw[1];
    let xSpec = null;
    let ySpec = null;
    if (xRaw !== undefined && xRaw !== null) {
      xSpec = parseObjectPositionToken(String(xRaw), 'x');
      if (xSpec === null) return fallback;
    }
    if (yRaw !== undefined && yRaw !== null) {
      ySpec = parseObjectPositionToken(String(yRaw), 'y');
      if (ySpec === null) return fallback;
    }
    return offsetsFromPositionSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH);
  }
  if (typeof raw !== 'string') return fallback;
  const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return fallback;
  const specs = positionTokenSequenceSpecs(tokens);
  return specs ? offsetsFromPositionSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH) : fallback;
}

/**
 * Pure: resolve an IMG element's concrete object size, content-box offset and cropped UV for an
 * `object-fit` mode. `contentRect`/`rect` are layout `{x,y,w,h}` boxes; `resourceUv` anchors the math
 * (full image `[0,0,1,1]` or an atlas sub-rect). Returns null when dimensions are unknown so callers can
 * fall back to the legacy full-image quad. The emitted UV is always mapped back into `resourceUv`.
 */
export function resolveObjectFitGeometry(input = {}) {
  const fit = normalizeObjectFit(input.fit !== undefined ? input.fit : input.objectFit);
  if (fit === null) return null;
  const content = normalizeRect(input.contentRect);
  const natural = input.natural && typeof input.natural === 'object'
    ? { width: positiveFinite(input.natural.width), height: positiveFinite(input.natural.height) }
    : null;
  if (!content || !natural || natural.width === null || natural.height === null) return null;
  if (!(content.w > 0) || !(content.h > 0)) return null;
  const resourceUv = normalizeUv(input.resourceUv) || DEFAULT_UV.slice();
  const uSpan = resourceUv[2] - resourceUv[0];
  const vSpan = resourceUv[3] - resourceUv[1];
  let concreteW;
  let concreteH;
  if (fit === OBJECT_FIT.FILL) {
    concreteW = content.w;
    concreteH = content.h;
  } else if (fit === OBJECT_FIT.NONE) {
    concreteW = natural.width;
    concreteH = natural.height;
  } else if (fit === OBJECT_FIT.CONTAIN) {
    const scale = Math.min(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else if (fit === OBJECT_FIT.SCALE_DOWN) {
    const scale = Math.min(1, Math.min(content.w / natural.width, content.h / natural.height));
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else {
    const scale = Math.max(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  }
  const offsets = objectPositionOffsets(input.position, content.w, content.h, concreteW, concreteH);
  const x = content.x + offsets.x;
  const y = content.y + offsets.y;
  const cropLeft = Math.max(0, content.x - x);
  const cropTop = Math.max(0, content.y - y);
  const cropRight = Math.max(0, x + concreteW - (content.x + content.w));
  const cropBottom = Math.max(0, y + concreteH - (content.y + content.h));
  const visibleW = Math.max(0, concreteW - cropLeft - cropRight);
  const visibleH = Math.max(0, concreteH - cropTop - cropBottom);
  const fracX0 = concreteW > 0 ? cropLeft / concreteW : 0;
  const fracY0 = concreteH > 0 ? cropTop / concreteH : 0;
  const fracX1 = concreteW > 0 ? (cropLeft + visibleW) / concreteW : 1;
  const fracY1 = concreteH > 0 ? (cropTop + visibleH) / concreteH : 1;
  return {
    fit,
    rect: { x: x + cropLeft, y: y + cropTop, w: visibleW, h: visibleH },
    concreteRect: { x, y, w: concreteW, h: concreteH },
    contentRect: { x: content.x, y: content.y, w: content.w, h: content.h },
    uvRect: [
      resourceUv[0] + fracX0 * uSpan,
      resourceUv[1] + fracY0 * vSpan,
      resourceUv[0] + fracX1 * uSpan,
      resourceUv[1] + fracY1 * vSpan,
    ],
    naturalSize: { width: natural.width, height: natural.height },
  };
}

function cloneExtraValue(value) {
  if (Array.isArray(value)) return value.map(cloneExtraValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneExtraValue(value[key]);
    return out;
  }
  return value;
}

function normalizeFilterChain(raw) {
  // M851 r2 (P2-B): cloneExtraValue walks own keys, so a throwing accessor or a
  // Proxy entry would propagate out of normalizeStyle/emitItem and abort the
  // frame build. A hostile entry degrades to [] (none) like normalizeStyle's
  // other hostile-read guards; a good entry before a hostile one degrades the
  // whole chain to [] rather than partially cloning it.
  let list;
  try {
    if (!Array.isArray(raw)) return [];
    list = raw;
  } catch (_hostileFilterChainError) {
    return [];
  }
  const out = [];
  try {
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      out.push(cloneExtraValue(entry));
    }
  } catch (_hostileFilterChainError) {
    return [];
  }
  return out;
}

/**
 * Pure: derive a backdrop blur radius (px) from a parsed CSS filter/backdrop-filter function chain
 * (`{ type: 'blur', value }` entries from air-style). Successive Gaussian blurs compose in variance,
 * so the equivalent single radius is the root sum of squares of the blur radii; non-blur entries are
 * ignored and an absent/non-blur chain yields 0.
 */
export function backdropBlurFromFilterChain(chain) {
  if (!Array.isArray(chain)) return 0;
  let sumSquares = 0;
  for (const fn of chain) {
    if (!fn || typeof fn !== 'object') continue;
    const type = fn.type !== undefined ? fn.type : fn.name;
    if (typeof type !== 'string' || type.trim().toLowerCase() !== 'blur') continue;
    const raw = fn.value !== undefined ? fn.value : (fn.radius !== undefined ? fn.radius : fn.px);
    const radius = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
    sumSquares += radius * radius;
  }
  return sumSquares > 0 ? Math.sqrt(sumSquares) : 0;
}

const ELLIPSIS_CHAR = '…';
const ELLIPSIS_CODE_POINT = 0x2026;
const ELLIPSIS_PROBE_TEXT = `${ELLIPSIS_CHAR}${ELLIPSIS_CHAR}`;
// M1439: negative synthetic node id for the per-plan U+2026 provider probe, so it can never collide
// with a real node id.
const ELLIPSIS_PROBE_NODE_ID = -123456789;
const TEXT_DECORATION_LINES = Object.freeze(['underline', 'overline', 'line-through', 'blink']);
const TEXT_DECORATION_STYLES = Object.freeze(['solid', 'double', 'dotted', 'dashed', 'wavy']);
// `text-overflow` keyword extraction (M850), mirroring air-layout M740/M790: accepts a bare keyword
// string (trailing `!important` stripped), a `{ textOverflow | 'text-overflow' | value | text }` box,
// or a `cssText`/declaration string carrying a `text-overflow:` declaration (last valid wins).
// Returns `'ellipsis' | 'clip' | null`; never throws on hostile getters.
export function normalizeTextOverflow(raw) {
  try {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const bare = trimmed.toLowerCase().replace(/\s*!important\s*$/, '');
      if (bare === 'ellipsis' || bare === 'clip') return bare;
      let found = null;
      for (const decl of trimmed.split(';')) {
        const idx = decl.indexOf(':');
        if (idx < 0) continue;
        if (decl.slice(0, idx).trim().toLowerCase() !== 'text-overflow') continue;
        const val = decl.slice(idx + 1).trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
        if (val === 'ellipsis' || val === 'clip') found = val;
      }
      return found;
    }
    if (typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
      const inner = raw.textOverflow !== undefined ? raw.textOverflow
        : (raw['text-overflow'] !== undefined ? raw['text-overflow'] : (raw.value !== undefined ? raw.value : raw.text));
      if (inner !== undefined && inner !== raw) return normalizeTextOverflow(inner);
      const css = raw.cssText;
      if (typeof css === 'string') return normalizeTextOverflow(css);
      const getProp = raw.getPropertyValue;
      if (typeof getProp === 'function') return normalizeTextOverflow(getProp.call(raw, 'text-overflow'));
    }
  } catch (_e) {
    return null;
  }
  return null;
}

function textOverflowFromStyleFields(source) {
  if (source === null || source === undefined || typeof source !== 'object') return null;
  try {
    const direct = normalizeTextOverflow(
      source.textOverflow !== undefined ? source.textOverflow : source['text-overflow'],
    );
    if (direct) return direct;
  } catch (_e) { /* fall through */ }
  try {
    if (typeof source.cssText === 'string') {
      const fromCss = normalizeTextOverflow(source.cssText);
      if (fromCss) return fromCss;
    }
  } catch (_e) { /* ignore */ }
  try {
    const getProp = source.getPropertyValue;
    if (typeof getProp === 'function') {
      const fromGetter = normalizeTextOverflow(getProp.call(source, 'text-overflow'));
      if (fromGetter) return fromGetter;
    }
  } catch (_e) { /* ignore */ }
  return null;
}

function parseDecorationColorToken(token, currentColor) {
  if (typeof token !== 'string') return undefined;
  const t = token.trim();
  if (!t) return undefined;
  if (t.toLowerCase() === 'currentcolor') {
    const current = normalizeColor4(currentColor, null);
    return current ? current.slice() : null;
  }
  try {
    const parsed = parseColor(t, normalizeColor4(currentColor, null)
      ? { r: currentColor[0], g: currentColor[1], b: currentColor[2], a: currentColor[3] }
      : currentColor);
    if (parsed && typeof parsed === 'object') {
      const color = normalizeColor4(parsed, null);
      if (color) return color;
    }
  } catch (_e) { /* fall through */ }
  const direct = normalizeColor4(token, null);
  return direct || undefined;
}

const DECORATION_META = Symbol('textDecorationMeta');

function stripImportantSuffix(text) {
  return typeof text === 'string' ? text.trim().replace(/\s*!important\s*$/i, '').trim() : '';
}

function parseDecorationLengthToken(token, fontSize, rootFontSize, options = {}) {
  const allowNegative = options && options.allowNegative === true;
  let value = null;
  if (typeof token === 'number') {
    value = Number.isFinite(token) ? token : null;
  } else if (typeof token === 'string') {
    const t = stripImportantSuffix(token).toLowerCase();
    if (!t || t === 'auto' || t === 'from-font') return null;
    const len = parseLength(t);
    if (!len || len.unit === 'auto' || len.unit === 'none') return null;
    value = resolveLength(len, {
      parentFontSize: fontSize,
      rootFontSize,
      percentBase: fontSize,
    });
  }
  if (value === null || !Number.isFinite(value)) return null;
  if (!allowNegative && value < 0) return null;
  return value;
}

function parseDecorationThicknessValue(value, fontSize, rootFontSize) {
  if (typeof value === 'string') {
    const t = stripImportantSuffix(value).toLowerCase();
    if (t === 'from-font') return 'from-font';
    if (!t || t === 'auto') return null;
  }
  const px = parseDecorationLengthToken(value, fontSize, rootFontSize, { allowNegative: false });
  return px === null ? null : px;
}

function withDecorationMeta(record, meta) {
  if (!record || typeof record !== 'object') return record;
  if (meta && Object.keys(meta).length > 0) {
    try {
      Object.defineProperty(record, DECORATION_META, {
        value: meta,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    } catch (_e) { /* non-fatal */ }
  }
  return record;
}

function decorationMetaOf(record) {
  if (!record || typeof record !== 'object') return null;
  try {
    return record[DECORATION_META] || null;
  } catch (_e) {
    return null;
  }
}

function applyDeclarationText(text, onProperty) {
  if (typeof text !== 'string' || typeof onProperty !== 'function') return;
  for (const part of splitTopLevel(text, ';')) {
    let colon = -1;
    let depth = 0;
    let quote = null;
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i];
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ':' && depth === 0) { colon = i; break; }
    }
    if (colon < 0) continue;
    let prop = part.slice(0, colon).trim().toLowerCase().replace(/\s+/g, '');
    if (!prop) continue;
    if (prop === 'textdecoration') prop = 'text-decoration';
    else if (prop === 'textdecorationline') prop = 'text-decoration-line';
    else if (prop === 'textdecorationstyle') prop = 'text-decoration-style';
    else if (prop === 'textdecorationcolor') prop = 'text-decoration-color';
    else if (prop === 'textdecorationthickness') prop = 'text-decoration-thickness';
    else if (prop === 'textunderlineoffset') prop = 'text-underline-offset';
    onProperty(prop, stripImportantSuffix(part.slice(colon + 1)));
  }
}

/**
 * Pure: normalize a `text-decoration` declaration set into the runtime record
 * `{ lines, style, color, thickness, offset }` (`color: null` = currentColor,
 * `thickness`: resolved px, `'from-font'`, or null for auto; `offset`: resolved px
 * or null for auto). Accepts shorthand strings (including `none` alone), declaration
 * strings (`text-decoration-line: ...`), pre-shaped `{ lines }` records, and longhand
 * fields (camelCase or kebab; longhands win over shorthand as in the CSS cascade).
 */
export function normalizeTextDecoration(raw, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fontSize = typeof opts.fontSize === 'number' && Number.isFinite(opts.fontSize) && opts.fontSize > 0 ? opts.fontSize : 16;
  const rootFontSize = typeof opts.rootFontSize === 'number' && Number.isFinite(opts.rootFontSize) && opts.rootFontSize > 0 ? opts.rootFontSize : DEFAULT_ROOT_FONT_SIZE;
  const currentColor = Array.isArray(opts.currentColor) ? opts.currentColor : null;
  try {
    if (raw === null || raw === undefined) return null;
    const linesFound = new Set();
    let style = 'solid';
    let color = null;
    let thickness = null;
    let offset = null;
    let explicitColor = false;
    let explicitThickness = false;
    let colorInitial = false;
    let linesReset = false;

    const resetInitial = () => {
      style = 'solid';
      color = null;
      thickness = null;
      offset = null;
      explicitColor = true;
      colorInitial = true;
      explicitThickness = false;
    };
    const applyColorToken = (value) => {
      if (value === null || value === undefined) return;
      const low = typeof value === 'string' ? stripImportantSuffix(value).toLowerCase() : '';
      if (low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') {
        color = null;
        explicitColor = true;
        colorInitial = true;
        return;
      }
      if (low === 'inherit') return;
      if (low === 'currentcolor') {
        color = currentColor ? currentColor.slice(0, 4) : null;
        explicitColor = true;
        colorInitial = false;
        return;
      }
      if (typeof value === 'string') {
        const parsedColor = parseDecorationColorToken(value, currentColor);
        if (parsedColor !== undefined) {
          color = parsedColor;
          explicitColor = true;
          colorInitial = false;
        }
      } else {
        const normalizedColor = normalizeColor4(value, null);
        if (normalizedColor) {
          color = normalizedColor;
          explicitColor = true;
          colorInitial = false;
        }
      }
    };
    const applyThicknessToken = (value) => {
      if (value === null || value === undefined) return;
      const low = typeof value === 'string' ? stripImportantSuffix(value).toLowerCase() : '';
      if (low === 'auto' || low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') {
        thickness = null;
        explicitThickness = true;
        return;
      }
      const parsed = parseDecorationThicknessValue(value, fontSize, rootFontSize);
      if (parsed !== null) {
        thickness = parsed;
        explicitThickness = true;
      }
    };
    const applyOffsetToken = (value) => {
      if (value === null || value === undefined) return;
      const low = typeof value === 'string' ? stripImportantSuffix(value).toLowerCase() : '';
      if (low === 'auto' || low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') {
        offset = null;
        return;
      }
      const parsed = parseDecorationLengthToken(value, fontSize, rootFontSize, { allowNegative: true });
      if (parsed !== null) offset = parsed;
    };
    const addLineToken = (token) => {
      if (typeof token !== 'string') return;
      const t = token.trim().toLowerCase();
      if (TEXT_DECORATION_LINES.includes(t)) {
        linesFound.add(t);
        linesReset = false;
      }
    };
    const applyLineList = (value) => {
      if (typeof value === 'string') {
        const tokens = splitValueTokens(stripImportantSuffix(value));
        const lowAll = tokens.map((t) => t.trim().toLowerCase()).filter(Boolean);
        if (lowAll.includes('none') || lowAll.includes('initial') || lowAll.includes('unset') || lowAll.includes('revert')) {
          linesFound.clear();
          linesReset = true;
          return;
        }
        for (const low of lowAll) addLineToken(low);
      } else if (Array.isArray(value)) {
        linesFound.clear();
        for (const entry of value) addLineToken(entry);
      }
    };
    const applyStyleToken = (value) => {
      if (typeof value !== 'string') return;
      const low = stripImportantSuffix(value).toLowerCase();
      if (TEXT_DECORATION_STYLES.includes(low)) style = low;
      else if (low === 'initial' || low === 'unset') style = 'solid';
    };
    const applyShorthand = (value) => {
      if (typeof value !== 'string') return;
      const cleaned = stripImportantSuffix(value);
      const lowTrim = cleaned.toLowerCase();
      if (lowTrim === 'none') {
        linesFound.clear();
        linesReset = true;
        return;
      }
      if (lowTrim === 'initial' || lowTrim === 'unset' || lowTrim === 'revert' || lowTrim === 'revert-layer') {
        linesFound.clear();
        linesReset = true;
        resetInitial();
        return;
      }
      const tokens = splitValueTokens(cleaned);
      if (tokens.some((t) => t.trim().toLowerCase() === 'none')) {
        linesFound.clear();
        linesReset = true;
        return;
      }
      for (const token of tokens) {
        const t = token.trim();
        if (!t) continue;
        const low = t.toLowerCase();
        if (TEXT_DECORATION_LINES.includes(low)) {
          linesFound.add(low);
          linesReset = false;
          continue;
        }
        if (TEXT_DECORATION_STYLES.includes(low)) {
          style = low;
          continue;
        }
        if (low === 'auto' || low === 'from-font') {
          applyThicknessToken(low);
          continue;
        }
        if (low === 'initial' || low === 'unset') {
          color = null;
          explicitColor = true;
          colorInitial = true;
          thickness = null;
          continue;
        }
        const parsedColor = parseDecorationColorToken(t, currentColor);
        if (parsedColor !== undefined || low === 'currentcolor') {
          applyColorToken(low === 'currentcolor' ? 'currentcolor' : t);
          continue;
        }
        const parsedLength = parseDecorationLengthToken(t, fontSize, rootFontSize, { allowNegative: false });
        if (parsedLength !== null) {
          thickness = parsedLength;
          explicitThickness = true;
        }
      }
    };
    const applyPreset = (obj) => {
      for (const entry of obj.lines) addLineToken(entry);
      if (linesFound.size === 0 && obj.line !== undefined) addLineToken(obj.line);
      const presetStyle = obj.textDecorationStyle !== undefined ? obj.textDecorationStyle
        : (obj['text-decoration-style'] !== undefined ? obj['text-decoration-style'] : obj.style);
      applyStyleToken(presetStyle);
      applyColorToken(obj.color !== undefined ? obj.color
        : (obj.textDecorationColor !== undefined ? obj.textDecorationColor : obj['text-decoration-color']));
      applyThicknessToken(obj.textDecorationThickness !== undefined ? obj.textDecorationThickness
        : (obj['text-decoration-thickness'] !== undefined ? obj['text-decoration-thickness'] : obj.thickness));
      applyOffsetToken(obj.textUnderlineOffset !== undefined ? obj.textUnderlineOffset
        : (obj['text-underline-offset'] !== undefined ? obj['text-underline-offset'] : obj.offset));
    };
    const applyLonghands = (obj, includeBare) => {
      const lineValue = obj.textDecorationLine !== undefined ? obj.textDecorationLine : obj['text-decoration-line'];
      if (lineValue !== undefined) applyLineList(lineValue);
      const styleValue = obj.textDecorationStyle !== undefined ? obj.textDecorationStyle : obj['text-decoration-style'];
      if (styleValue !== undefined) applyStyleToken(styleValue);
      else if (includeBare && typeof obj.style === 'string' && TEXT_DECORATION_STYLES.includes(obj.style.trim().toLowerCase())) {
        applyStyleToken(obj.style);
      }
      applyColorToken(obj.textDecorationColor !== undefined ? obj.textDecorationColor : obj['text-decoration-color']);
      applyThicknessToken(obj.textDecorationThickness !== undefined ? obj.textDecorationThickness
        : (obj['text-decoration-thickness'] !== undefined ? obj['text-decoration-thickness'] : obj.thickness));
      applyOffsetToken(obj.textUnderlineOffset !== undefined ? obj.textUnderlineOffset
        : (obj['text-underline-offset'] !== undefined ? obj['text-underline-offset'] : obj.offset));
    };
    if (typeof raw === 'string') {
      if (raw.indexOf(':') >= 0) {
        applyDeclarationText(raw, (prop, value) => {
          if (prop === 'text-decoration') applyShorthand(value);
          else if (prop === 'text-decoration-line') applyLineList(value);
          else if (prop === 'text-decoration-style') applyStyleToken(value);
          else if (prop === 'text-decoration-color') applyColorToken(value);
          else if (prop === 'text-decoration-thickness') applyThicknessToken(value);
          else if (prop === 'text-underline-offset') applyOffsetToken(value);
        });
      } else {
        applyShorthand(raw);
      }
    } else if (typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
      if (Array.isArray(raw.lines) && raw.lines.length > 0) {
        applyPreset(raw);
      } else {
        const shorthand = raw.textDecoration !== undefined ? raw.textDecoration : raw['text-decoration'];
        if (shorthand !== undefined && shorthand !== null) {
          if (typeof shorthand === 'string') applyShorthand(shorthand);
          else if (shorthand && typeof shorthand === 'object') {
            if (Array.isArray(shorthand.lines)) applyPreset(shorthand);
            else if (shorthand.value !== undefined) applyShorthand(shorthand.value);
          }
        }
        applyLonghands(raw, true);
      }
    } else {
      return null;
    }
    if (linesFound.size === 0) return null;
    const meta = {};
    if (linesReset) meta.noneReset = true;
    if (Array.isArray(currentColor)) meta.originColor = currentColor.slice(0, 4);
    if (explicitColor) {
      meta.colorMode = colorInitial ? 'initial' : (color ? 'explicit' : 'currentcolor');
    }
    if (explicitThickness) meta.thicknessExplicit = true;
    const resolvedThickness = typeof thickness === 'number' ? thickness : (thickness === 'from-font' ? 'from-font' : null);
    return withDecorationMeta({
      lines: TEXT_DECORATION_LINES.filter((line) => linesFound.has(line)),
      style,
      color: color ? color.slice() : null,
      thickness: resolvedThickness,
      offset,
    }, meta);
  } catch (_e) {
    return null;
  }
}

// M850: resolve the effective text-decoration record for one style-ish source set.
// Priority order: a pre-shaped record (`source.textDecoration` object with lines) beats the
// shorthand/longhand fields on the same source; longhands override shorthand components.
// `baseColor` supplies currentColor so `currentColor` tokens resolve eagerly when known.
function textDecorationFromFields(source, fontSize, rootFontSize, baseColor) {
  if (!source || typeof source !== 'object') return null;
  try {
    const fontPx = typeof fontSize === 'number' && Number.isFinite(fontSize) && fontSize > 0
      ? fontSize
      : (isStyleRecord(source) ? Math.max(1, finiteOr(readStyleF32(source, STYLE_U32.FONT_SIZE), 16)) : Math.max(1, finiteOr(source.fontSize, 16)));
    const rootPx = typeof rootFontSize === 'number' && Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : DEFAULT_ROOT_FONT_SIZE;
    const record = source.textDecoration !== undefined ? source.textDecoration : source['text-decoration'];
    if (record && typeof record === 'object' && !Array.isArray(record) && Array.isArray(record.lines) && record.lines.length > 0) {
      return normalizeTextDecoration(record, { fontSize: fontPx, rootFontSize: rootPx, currentColor: baseColor });
    }
    return normalizeTextDecoration(source, { fontSize: fontPx, rootFontSize: rootPx, currentColor: baseColor });
  } catch (_e) {
    return null;
  }
}

function cloneTextDecoration(record) {
  if (!record || typeof record !== 'object' || !Array.isArray(record.lines)) return null;
  const thickness = record.thickness === 'from-font'
    ? 'from-font'
    : (typeof record.thickness === 'number' && Number.isFinite(record.thickness) ? record.thickness : null);
  const cloned = {
    lines: record.lines.slice(),
    style: typeof record.style === 'string' ? record.style : 'solid',
    color: Array.isArray(record.color) ? record.color.slice() : null,
    thickness,
    offset: typeof record.offset === 'number' && Number.isFinite(record.offset) ? record.offset : null,
  };
  const meta = decorationMetaOf(record);
  return withDecorationMeta(cloned, meta ? { ...meta } : null);
}

// M871: `::selection` style record `{ backgroundColor, color }` (either channel
// may be null = undeclared). Platform defaults paint a semi-opaque highlight
// behind selected glyphs; a declared `color` also recolors the glyph fill.
const DEFAULT_SELECTION_STYLE = Object.freeze({
  backgroundColor: Object.freeze([0.2, 0.45, 0.85, 0.45]),
  color: null,
});

function selectionColorValue(value, currentColor) {
  try {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') {
      const parsed = parseDecorationColorToken(value, currentColor);
      return parsed === undefined ? null : parsed;
    }
    return normalizeColor4(value, null);
  } catch (_e) {
    return null;
  }
}

function cloneSelectionStyle(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || ArrayBuffer.isView(record)) return null;
  try {
    const backgroundColor = record.backgroundColor !== undefined
      ? selectionColorValue(record.backgroundColor, null)
      : null;
    const color = record.color !== undefined ? selectionColorValue(record.color, null) : null;
    if (!backgroundColor && !color) return null;
    return { backgroundColor, color };
  } catch (_e) {
    return null;
  }
}

/**
 * Pure (M871): normalize a `::selection` declaration into
 * `{ backgroundColor, color }` (RGBA arrays or null per channel). Accepts a
 * declaration string (`background-color: …; color: …`, last valid wins, also
 * the `background` shorthand), a declaration record
 * (`{ backgroundColor | 'background-color' | background, color, … }`), or a
 * wrapper carrying `selectionStyle` / `'::selection'` / `selection`. Colors
 * accept CSS strings (via the decoration color parser, `currentColor`
 * resolved through `options.currentColor`) and array/object RGBA forms.
 * Returns null when neither channel declares a usable color; never throws
 * on hostile getters.
 */
export function normalizeSelectionStyle(raw, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const currentColor = Array.isArray(opts.currentColor) ? opts.currentColor : null;
  try {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
      const text = raw.trim();
      if (!text) return null;
      let backgroundColor = null;
      let color = null;
      let found = false;
      for (const decl of text.split(';')) {
        const idx = decl.indexOf(':');
        if (idx < 0) continue;
        const prop = decl.slice(0, idx).trim().toLowerCase();
        const value = decl.slice(idx + 1).trim().replace(/\s*!important\s*$/i, '').trim();
        if (!value) continue;
        if (prop === 'background-color' || prop === 'background') {
          const parsed = selectionColorValue(value, currentColor);
          if (parsed) { backgroundColor = parsed; found = true; }
        } else if (prop === 'color') {
          const parsed = selectionColorValue(value, currentColor);
          if (parsed) { color = parsed; found = true; }
        }
      }
      return found ? { backgroundColor, color } : null;
    }
    if (typeof raw !== 'object' || Array.isArray(raw) || ArrayBuffer.isView(raw)) return null;
    for (const key of ['selectionStyle', '::selection', '::Selection', 'selection']) {
      let inner;
      try { inner = raw[key]; } catch (_e) { continue; }
      if (inner === undefined || inner === null || inner === raw) continue;
      if (typeof inner !== 'string' && (typeof inner !== 'object' || Array.isArray(inner))) continue;
      const nested = normalizeSelectionStyle(inner, { currentColor });
      if (nested) return nested;
    }
    const backgroundColor = selectionColorValue(firstDefinedValue([
      raw.backgroundColor, raw['background-color'], raw.background,
      raw.selectionBackgroundColor, raw.selectionBgColor, raw.selectionBackground,
    ]), currentColor);
    const color = selectionColorValue(firstDefinedValue([
      raw.color, raw.selectionColor, raw.foregroundColor,
    ]), currentColor);
    if (!backgroundColor && !color) return null;
    return { backgroundColor, color };
  } catch (_e) {
    return null;
  }
}

// M871: explicit selection channels on a style/extras source. Plain
// `backgroundColor`/`color` fields are the element's own paint and never count
// as a `::selection` declaration here; only `selectionStyle` / `'::selection'`
// records and the flat `selectionBackground*` / `selectionColor` spellings do.
function selectionStyleFromFields(source, currentColor) {
  if (!source || typeof source !== 'object') return null;
  try {
    for (const key of ['selectionStyle', '::selection', '::Selection']) {
      let inner;
      try { inner = source[key]; } catch (_e) { continue; }
      if (inner === undefined || inner === null || inner === source) continue;
      const nested = normalizeSelectionStyle(inner, { currentColor });
      if (nested) return nested;
    }
    const backgroundColor = selectionColorValue(firstDefinedValue([
      source.selectionBackgroundColor, source.selectionBgColor, source.selectionBackground,
    ]), currentColor);
    const color = selectionColorValue(source.selectionColor, currentColor);
    if (!backgroundColor && !color) return null;
    return { backgroundColor, color };
  } catch (_e) {
    return null;
  }
}

// M871: resolve which of `raw`'s glyphs are selected. `raw.selection` carries
// two different meanings, split first: a range array/object (`selectionRangeFromValue`
// parses it) is a *range*, never a whole-run/per-glyph truth flag — otherwise a
// run with `selection: [1, 3]` would select the whole run; only a scalar
// `selection` (`true`/`false`/`'true'`/`'false'`) is a declared flag. Used
// at glyph level, run level and node level uniformly.
//    `flag`: declared scalar flag from host metadata (`selected` / `isSelected`
//      / `inSelection` / `highlighted` / `selectionActive` booleans or strings,
//      a scalar `selection`, or a `state: 'selected'` marker): `true`/`false`
//      when declared, `undefined` otherwise.
//    `range`: normalized `{ start, end }` code-point range from any of
//      `selectionRange` / `selectedRange` / `selection`, or `null`.
function selectionInfoOf(raw) {
  let flag = undefined;
  let range = null;
  try {
    if (!raw || typeof raw !== 'object') return { flag, range };
    for (const key of ['selected', 'isSelected', 'inSelection', 'highlighted', 'selectionActive']) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      if (value === true) { flag = true; break; }
      if (value === false) { flag = false; break; }
      if (typeof value === 'string') {
        const t = value.trim().toLowerCase();
        if (t === 'true') { flag = true; break; }
        if (t === 'false') { flag = false; break; }
      }
    }
    range = selectionRangeFromValue(raw.selectionRange ?? raw.selectedRange ?? raw.selection);
    if (flag === undefined) {
      const sel = raw.selection;
      if (sel === true) flag = true;
      else if (sel === false) flag = false;
      else if (typeof sel === 'string') {
        const t = sel.trim().toLowerCase();
        if (t === 'true') flag = true;
        else if (t === 'false') flag = false;
      }
      if (flag === undefined && raw.state === 'selected') flag = true;
    }
    return { flag, range };
  } catch (_e) {
    return { flag, range };
  }
}

function selectionFlagValue(raw) {
  return selectionInfoOf(raw).flag;
}

function selectionRangeEndpoint(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  if (value && typeof value === 'object') {
    const inner = value.offset !== undefined ? value.offset
      : (value.index !== undefined ? value.index : value.position);
    return selectionRangeEndpoint(inner);
  }
  return null;
}

// M871: normalize a host selection range (`[start, end]`, `{ start, end }`,
// `{ startOffset, endOffset }`, `{ from, to }`, …) into `{ start, end }`
// code-point indices over a run's glyphs. Backward ranges swap; empty,
// negative-start or unparseable ranges return null.
function selectionRangeFromValue(value) {
  try {
    if (!value || typeof value !== 'object') return null;
    let startRaw;
    let endRaw;
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      if (value.length < 2) return null;
      startRaw = value[0];
      endRaw = value[1];
    } else {
      startRaw = firstDefinedValue([value.startOffset, value.start, value.from, value.begin, value.offsetStart]);
      endRaw = firstDefinedValue([value.endOffset, value.end, value.to, value.offsetEnd]);
      if (startRaw === undefined || endRaw === undefined) return null;
    }
    let start = selectionRangeEndpoint(startRaw);
    let end = selectionRangeEndpoint(endRaw);
    if (start === null || end === null || start < 0 || end < 0) return null;
    if (end < start) { const swap = start; start = end; end = swap; }
    if (!(end > start)) return null;
    return { start, end };
  } catch (_e) {
    return null;
  }
}

// M871: resolve which of a run's glyphs are selected. Explicit per-glyph flags
// (from `normalizeGlyph`'s `selection` stamp when present) win outright
// (unflagged glyphs are unselected); otherwise the run-level range, otherwise
// the node's range, otherwise a scalar `selection: true`, otherwise nothing.
// A range-valued `selection` (array/range record) on the run or node is
// applied purely as that range — never as a whole-run selection. No host
// selection metadata at all keeps plans byte-identical (no highlight items).
function selectionFlagsForRun(run, node) {
  const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : [];
  let anyFlag = false;
  const flags = glyphs.map((glyph) => {
    const flag = selectionFlagValue(glyph);
    if (flag !== undefined) anyFlag = true;
    return flag === true;
  });
  if (anyFlag) return flags;
  let range = null;
  let wholeRun = false;
  try {
    const runInfo = selectionInfoOf(run);
    const runRanges = [];
    if (runInfo.range) runRanges.push(runInfo.range);
    if (run && Array.isArray(run.selectionRanges)) {
      for (const entry of run.selectionRanges) {
        const parsed = selectionRangeFromValue(entry);
        if (parsed) runRanges.push(parsed);
      }
    }
    if (runRanges.length > 0) {
      const flags = glyphs.map(() => false);
      for (const one of runRanges) {
        for (let i = Math.max(0, one.start); i < Math.min(one.end, glyphs.length); i++) flags[i] = true;
      }
      return flags;
    }
    if (runInfo.flag === true) wholeRun = true;
    else {
      const nodeInfo = selectionInfoOf(node);
      if (nodeInfo.range) range = nodeInfo.range;
      else if (nodeInfo.flag === true) wholeRun = true;
    }
  } catch (_e) {
    range = null;
    wholeRun = false;
  }
  if (wholeRun) return glyphs.map(() => true);
  if (!range) return glyphs.map(() => false);
  return glyphs.map((_, i) => i >= range.start && i < range.end);
}

// M871: merge consecutive selected glyphs into layout-space highlight segments
// (same baseline row only), mirroring the decoration bar segmentation.
function selectionSegmentsForRun(run, flags) {
  const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : [];
  const segments = [];
  glyphs.forEach((glyph, i) => {
    if (!flags || !flags[i]) return;
    const last = segments.length > 0 ? segments[segments.length - 1] : null;
    if (last && last.end === i - 1
      && Math.abs(last.rect.y - glyph.rect.y) <= TEXT_PAINT_EPS
      && Math.abs(last.rect.h - glyph.rect.h) <= TEXT_PAINT_EPS) {
      const maxX = Math.max(last.rect.x + last.rect.w, glyph.rect.x + glyph.rect.w);
      last.rect.x = Math.min(last.rect.x, glyph.rect.x);
      last.rect.w = maxX - last.rect.x;
      last.end = i;
    } else {
      segments.push({
        rect: { x: glyph.rect.x, y: glyph.rect.y, w: glyph.rect.w, h: glyph.rect.h },
        start: i,
        end: i,
      });
    }
  });
  return segments;
}

// M850: allow soft wrapping per CSS Text 3 §5.2 (ellipsis only applies to nowrap
// single-line text). Mirrors air-layout `allowsSoftWrap` on the normalized keyword.
function allowsSoftWrapKeyword(whiteSpace) {
  if (typeof whiteSpace !== 'string') return whiteSpace === WHITE_SPACE.NORMAL || whiteSpace === WHITE_SPACE.PRE_WRAP || whiteSpace === WHITE_SPACE.PRE_LINE || whiteSpace === 5;
  return whiteSpace === 'normal' || whiteSpace === 'pre-wrap' || whiteSpace === 'prewrap'
    || whiteSpace === 'pre-line' || whiteSpace === 'preline' || whiteSpace === 'break-spaces';
}

// M851: air-style chains carry `{ type, value }` entries while air-composite
// `buildFilterState` consumes CSS strings or `{ functions: [{ name, value }] }`
// records. Adapt one normalized chain entry at a time so the composite builder
// stays the single source of truth for stepwise matrices / clamping / alpha.
function filterChainEntryToCompositeFunction(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  let type = entry.type !== undefined ? entry.type : entry.name;
  if (typeof type !== 'string') return null;
  type = type.trim().toLowerCase();
  if (type === 'hue-rotate' || type === 'hue_rotate' || type === 'huerotate') type = 'hue-rotate';
  if (type === 'blur') {
    const raw = entry.value !== undefined ? entry.value : (entry.radius !== undefined ? entry.radius : entry.px);
    const radius = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
    return { name: 'blur', value: radius };
  }
  if (type === 'drop-shadow' || type === 'drop_shadow' || type === 'dropshadow') {
    // buildFilterState only needs presence for `needsOffscreenPass` / unsupported
    // reporting; the structured shadow geometry stays on the item `filter` chain
    // metadata for the composite shadow pass to consume.
    return { name: 'drop-shadow', value: entry };
  }
  if (type === 'url') return { name: 'url', value: entry.url !== undefined ? entry.url : entry.value };
  const raw = entry.value !== undefined ? entry.value : (entry.amount !== undefined ? entry.amount : 1);
  return { name: type, value: raw };
}

function isIdentityFilterStep(step) {
  if (!step || typeof step !== 'object') return true;
  const matrix = step.matrix;
  const offset = step.offset || step.offsets;
  const identity = Array.isArray(matrix) && matrix.length === 9
    && matrix[0] === 1 && matrix[1] === 0 && matrix[2] === 0
    && matrix[3] === 0 && matrix[4] === 1 && matrix[5] === 0
    && matrix[6] === 0 && matrix[7] === 0 && matrix[8] === 1;
  const zeroOffset = !Array.isArray(offset) || offset.length === 0
    || offset.every((v) => Number(v) === 0);
  return identity && zeroOffset;
}

// M851: decide whether a normalized `style.filter` chain carries paint work the
// composite pass must apply. Identity-only and unsupported-only (`url(...)`)
// chains paint nothing and emit no filter item (byte-identical legacy plans).
function filterChainHasPaintWork(chain) {
  if (!Array.isArray(chain) || chain.length === 0) return false;
  for (const entry of chain) {
    const fn = filterChainEntryToCompositeFunction(entry);
    if (!fn) continue;
    if (fn.name === 'blur') {
      if (typeof fn.value === 'number' && fn.value > 0) return true;
      continue;
    }
    if (fn.name === 'drop-shadow') return true;
    if (fn.name === 'url') continue;
    if (fn.name === 'opacity') {
      const v = typeof fn.value === 'number' && Number.isFinite(fn.value) ? fn.value : 1;
      if (v !== 1) return true;
      continue;
    }
    if (fn.name === 'hue-rotate') {
      const v = typeof fn.value === 'number' && Number.isFinite(fn.value) ? fn.value : 0;
      if (v !== 0) return true;
      continue;
    }
    // Color-matrix functions are paint work even at their identity parameter
    // (brightness(1) etc. still run the stepwise pipeline in the composite
    // contract); the identity short-circuit below only drops chains whose
    // built steps all collapse to the identity matrix.
    return true;
  }
  return false;
}

function cloneFilterState(state) {
  if (!state || typeof state !== 'object') return null;
  const copy = { ...state };
  if (Array.isArray(state.steps)) {
    copy.steps = state.steps.map((step) => ({
      ...step,
      matrix: Array.isArray(step.matrix) ? step.matrix.slice() : step.matrix,
      offset: Array.isArray(step.offset) ? step.offset.slice()
        : (Array.isArray(step.offsets) ? step.offsets.slice() : step.offset),
    }));
  }
  if (Array.isArray(state.functions)) {
    copy.functions = state.functions.map((fn) => (fn && typeof fn === 'object' ? { ...fn } : fn));
  }
  if (Array.isArray(state.unsupported)) copy.unsupported = state.unsupported.slice();
  if (Array.isArray(state.warnings)) copy.warnings = state.warnings.slice();
  if (Array.isArray(state.matrix)) copy.matrix = state.matrix.slice();
  if (Array.isArray(state.colorMatrix)) copy.colorMatrix = state.colorMatrix.slice();
  if (Array.isArray(state.offset)) copy.offset = state.offset.slice();
  if (Array.isArray(state.colorOffset)) copy.colorOffset = state.colorOffset.slice();
  return copy;
}

/**
 * Pure (M851): build the air-composite filter state for one normalized element
 * `filter` chain through `buildFilterState`. Returns null when the chain is
 * absent/empty, carries no paint work (identity-only / unsupported-only), or
 * the composite builder fails closed on hostile entries — the plan then keeps
 * the legacy `filter` chain metadata with no composite item. Never throws.
 */
export function buildElementFilterState(chain) {
  // M851 r2 (P2-B): the classification/adaptation reads run before the
  // buildFilterState try/catch, so a throwing accessor or a Proxy entry would
  // propagate out of here into paintBoxSurface/buildRenderPlan. Reading a
  // hostile chain fails closed to null (legacy filter metadata only), exactly
  // like the normalizeStyle hostile-read guards elsewhere in this module.
  let hasPaintWork;
  let functions;
  try {
    if (!Array.isArray(chain) || chain.length === 0) return null;
    hasPaintWork = filterChainHasPaintWork(chain);
    if (!hasPaintWork) return null;
    functions = [];
    for (const entry of chain) {
      const fn = filterChainEntryToCompositeFunction(entry);
      if (fn) functions.push(fn);
    }
  } catch (_hostileChainError) {
    return null;
  }
  if (!functions || functions.length === 0) return null;
  // `normalizeParsedFilter` inside buildFilterState spreads the functions
  // record over a `parseCssFilter('none')` base, so aggregate fields that the
  // string parser would derive (blurPx sum, drop-shadow/url unsupported
  // flags) must ride along explicitly or they silently read as defaults.
  let blurPxSum = 0;
  const unsupported = [];
  for (const fn of functions) {
    if (fn.name === 'blur' && typeof fn.value === 'number' && fn.value > 0) blurPxSum += fn.value;
    if ((fn.name === 'drop-shadow' || fn.name === 'url') && !unsupported.includes(fn.name)) unsupported.push(fn.name);
  }
  let state = null;
  try {
    state = buildFilterState({
      functions,
      blurPx: blurPxSum,
      ...(unsupported.length > 0 ? { unsupported, supported: false } : {}),
    });
  } catch (_filterStateError) {
    return null;
  }
  if (!state || typeof state !== 'object') return null;
  const steps = Array.isArray(state.steps) ? state.steps : [];
  const blurPx = typeof state.blurPx === 'number' && Number.isFinite(state.blurPx) && state.blurPx > 0
    ? state.blurPx
    : (typeof state.blur === 'number' && Number.isFinite(state.blur) ? state.blur : 0);
  const hasStepsWork = steps.length > 0 && !steps.every(isIdentityFilterStep);
  const hasAlphaWork = typeof state.alpha === 'number' && Number.isFinite(state.alpha) && state.alpha !== 1;
  const hasBlurWork = blurPx > 0;
  const hasDropShadow = functions.some((fn) => fn.name === 'drop-shadow');
  if (!hasStepsWork && !hasAlphaWork && !hasBlurWork && !hasDropShadow) return null;
  return cloneFilterState({ ...state, blurPx });
}

/**
 * Pure: normalize a `-webkit-text-stroke` side record into the runtime form
 * `{ width, color: [r,g,b,a] }` (M613/M625). Accepts the air-style resolver shape
 * `{ width, color: { r, g, b, a } }` and runtime array-color/widthPx forms (colors
 * read through `normalizeColor4`, so string colors are rejected). Returns null for
 * non-objects, non-finite or non-positive widths, unparseable colors, and
 * fully transparent strokes; never throws on hostile getters. A missing color
 * stays null here (callers may fall back to the fill color).
 */
export function normalizeTextStrokeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ArrayBuffer.isView(raw)) return null;
  let width = 0;
  try {
    width = Number(raw.width !== undefined ? raw.width : raw.widthPx);
  } catch (_e) {
    return null;
  }
  if (!Number.isFinite(width) || width <= 0) return null;
  let color = null;
  try {
    color = normalizeColor4(raw.color !== undefined ? raw.color : raw.strokeColor, null);
  } catch (_e) {
    return null;
  }
  if (!color) return null;
  if (color[3] <= 0) return null;
  return { width, color };
}

/**
 * Pure: validate + clone one transform-origin token in any producer form it reaches the plan
 * (`{x, y, z}` resolver tokens, resolved pixel `{x, y}`, or `[ox, oy]` arrays; axis values may be
 * numbers or keyword/percentage/`px` strings). Returns null for absent/invalid/hostile input, so a
 * bogus origin degrades to the legacy zero origin slots. Unknown extra axes are dropped; a present
 * `z` is kept verbatim (2D paint ignores it).
 */
export function normalizeTransformOriginRecord(raw) {
  if (typeof raw === 'string') {
    // Bare CSS origin shorthand ('left top', 'center', 'top', '10px 20%', ...): split positional
    // tokens; a lone top/bottom keyword names Y with X centered (air-input grammar), a lone other
    // token names X with Y centered. Tokens are axis-validated at resolve time.
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0 || tokens.length > 3) return null;
    const low = tokens.map((t) => t.toLowerCase());
    const isYKeyword = (t) => t === 'top' || t === 'bottom';
    if (tokens.length === 1) {
      return isYKeyword(low[0])
        ? { x: '50%', y: tokens[0] }
        : { x: tokens[0], y: '50%' };
    }
    if (isYKeyword(low[0]) && !isYKeyword(low[1])) {
      return { x: tokens[1], y: tokens[0] };
    }
    const isXKeyword = (t) => t === 'left' || t === 'right';
    if (isXKeyword(low[1]) && !isXKeyword(low[0])) {
      return { x: tokens[1], y: tokens[0] };
    }
    return { x: tokens[0], y: tokens[1] };
  }
  if (!raw || typeof raw !== 'object') return null;
  let x;
  let y;
  let z;
  try {
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length === 0) return null;
      x = raw[0];
      y = raw.length > 1 ? raw[1] : undefined;
      if (x === undefined && y === undefined) return null;
      if (typeof x !== 'number' && typeof x !== 'string') return null;
      if (y !== undefined && typeof y !== 'number' && typeof y !== 'string') return null;
      return { x, y: y === undefined ? '50%' : y };
    }
    x = raw.x;
    y = raw.y;
    z = raw.z;
  } catch (_e) {
    return null;
  }
  if (x === undefined && y === undefined && z === undefined) return null;
  if (x !== undefined && typeof x !== 'number' && typeof x !== 'string') return null;
  if (y !== undefined && typeof y !== 'number' && typeof y !== 'string') return null;
  if (z !== undefined && z !== null && typeof z !== 'string') return null;
  const out = {
    x: x === undefined ? '50%' : x,
    y: y === undefined ? '50%' : y,
  };
  if (z !== undefined) out.z = z;
  return out;
}

// M712: resolve one origin axis against the item rect size, mirroring
// `air-render/batch.mjs` `originTokenPx` / `air-input` `parseOriginToken`
// (keyword/percentage/`px` strings, numbers verbatim; invalid -> null).
function resolveOriginAxisPx(tok, axis, width, height) {
  if (typeof tok === 'number') return Number.isFinite(tok) ? tok : null;
  if (typeof tok !== 'string') return null;
  const t = tok.trim().toLowerCase();
  if (t === '') return null;
  const base = axis === 'x' ? width : height;
  if (t === 'center') return base * 0.5;
  if (axis === 'x') {
    if (t === 'left') return 0;
    if (t === 'right') return base;
  } else {
    if (t === 'top') return 0;
    if (t === 'bottom') return base;
  }
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  return (!m[2] || m[2] === 'px') ? v : (v * base) / 100;
}

// M712: resolve a normalized transform-origin token against an item rect into the shader's local
// origin slots `[originX, originY]` (CSS px relative to the rect top-left). A completely invalid
// token resolves to [0, 0] (the legacy top-left pivot).
export function resolveTransformOriginPx(origin, rect) {
  const normalized = normalizeTransformOriginRecord(origin);
  if (!normalized || !Array.isArray(rect) || rect.length < 4) return [0, 0];
  const width = Math.max(0, finiteOr(Number(rect[2]), 0));
  const height = Math.max(0, finiteOr(Number(rect[3]), 0));
  const ox = resolveOriginAxisPx(normalized.x, 'x', width, height);
  const oy = resolveOriginAxisPx(normalized.y, 'y', width, height);
  return [
    cleanZeroOr0(ox === null ? 0 : ox),
    cleanZeroOr0(oy === null ? 0 : oy),
  ];
}

function cleanZeroOr0(v) {
  return v === 0 ? 0 : v;
}

// Resolves a keyframes provider input into a frames lookup. Accepted shapes: a function
// `(name) => frames | null`, a Map keyed by lowercase name, an array of `{ name, frames }`
// blocks, or a plain object keyed by name. Lookups are case-insensitive (resolver.mjs
// lowercases registry keys) and never throw: hostile providers yield null frames.
function keyframesLookupOf(provider) {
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
      const lowered = name.trim().toLowerCase();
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
    return (name) => byName.get(name.trim().toLowerCase()) || null;
  }
  if (typeof provider === 'object') {
    return (name) => {
      const lowered = name.trim().toLowerCase();
      const frames = Object.prototype.hasOwnProperty.call(provider, lowered)
        ? provider[lowered]
        : (Object.prototype.hasOwnProperty.call(provider, name) ? provider[name] : null);
      return Array.isArray(frames) && frames.length > 0 ? frames : null;
    };
  }
  return null;
}

function animatedPropertyValue(keyframeDecls, prop) {
  if (!keyframeDecls || typeof keyframeDecls !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(keyframeDecls, prop)) return keyframeDecls[prop];
  return undefined;
}

// CSS keyframe property endpoint synthesis: collect the (offset, value) stops for one
// property from the frames, sorted by offset with duplicate offsets keeping the last
// declaration (CSS cascade inside @keyframes). Per Web Animations "property-specific
// keyframes" (and CSS Animations 3), keyframes without a value for `prop` are removed
// before interpolation; each remaining stop carries its block's `animation-timing-function`
// (M655; last declaration per offset wins). Missing 0/1 endpoints synthesize from the
// underlying value supplied by the caller.
function keyframeStopsFor(frames, prop) {
  const byOffset = new Map();
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') continue;
    const offset = Number(frame.offset);
    if (!Number.isFinite(offset) || offset < 0 || offset > 1) continue;
    const value = animatedPropertyValue(frame.declarations, prop);
    if (value === undefined) continue;
    const timing = animatedPropertyValue(frame.declarations, 'animation-timing-function');
    byOffset.set(offset, {
      offset,
      value,
      timingFunction: typeof timing === 'string' && timing.trim() ? timing : null,
    });
  }
  if (byOffset.size === 0) return null;
  return [...byOffset.values()].sort((a, b) => a.offset - b.offset);
}

const BORDER_SIDES4 = ['top', 'right', 'bottom', 'left'];
const BORDER_WIDTH_KEYWORDS_PX = Object.freeze({ thin: 1, medium: 3, thick: 5 });

function expandFourTokens(raw) {
  if (typeof raw !== 'string') return null;
  const flat = splitValueTokens(raw.trim());
  if (flat.length < 1 || flat.length > 4 || flat.includes('/')) return null;
  let t;
  let r;
  let b;
  let l;
  if (flat.length === 1) [t, r, b, l] = [flat[0], flat[0], flat[0], flat[0]];
  else if (flat.length === 2) [t, r, b, l] = [flat[0], flat[1], flat[0], flat[1]];
  else if (flat.length === 3) [t, r, b, l] = [flat[0], flat[1], flat[2], flat[1]];
  else [t, r, b, l] = flat;
  return [t, r, b, l];
}

// Extract one side's border color/width for a keyframe block, expanding `border-color` (1-4
// values, local because air-style TRBL_SHORTHANDS omits border-color) and `border` /
// `border-<side>` shorthands via air-style `expandShorthand`. Explicit longhand keys on the
// same block win over shorthand expansion.
function keyframeBorderSideValue(decls, side, kind) {
  if (!decls || typeof decls !== 'object') return undefined;
  const sideProp = `border-${side}-${kind}`;
  const direct = animatedPropertyValue(decls, sideProp);
  if (direct !== undefined) return direct;
  const shorthand = animatedPropertyValue(decls, kind === 'color' ? 'border-color' : 'border-width');
  if (shorthand !== undefined) {
    const expanded = expandFourTokens(shorthand);
    if (!expanded) return undefined;
    return expanded[BORDER_SIDES4.indexOf(side)];
  }
  const sideShorthand = animatedPropertyValue(decls, `border-${side}`);
  const allShorthand = animatedPropertyValue(decls, 'border');
  const chosen = sideShorthand !== undefined ? sideShorthand : allShorthand;
  if (typeof chosen === 'string') {
    const props = expandShorthand(sideShorthand !== undefined ? `border-${side}` : 'border', chosen);
    if (props && props[sideProp] !== undefined) return props[sideProp];
  }
  return undefined;
}

function stopsForExtractor(frames, extract) {
  const byOffset = new Map();
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') continue;
    const offset = Number(frame.offset);
    if (!Number.isFinite(offset) || offset < 0 || offset > 1) continue;
    const value = extract(frame.declarations);
    if (value === undefined) continue;
    const timing = animatedPropertyValue(frame.declarations, 'animation-timing-function');
    byOffset.set(offset, {
      offset,
      value,
      timingFunction: typeof timing === 'string' && timing.trim() ? timing : null,
    });
  }
  if (byOffset.size === 0) return null;
  return [...byOffset.values()].sort((a, b) => a.offset - b.offset);
}

// Single-color border model (StyleRecord / paintBoxSurface carry one borderColor):
// prefer `border-color` first token, else `border-top-color` (resolver firstDefined order).
function extractBorderColorDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'border-color');
  if (direct !== undefined) {
    const expanded = expandFourTokens(direct);
    return expanded ? expanded[0] : undefined;
  }
  const topColor = keyframeBorderSideValue(decls, 'top', 'color');
  if (topColor !== undefined) return topColor;
  for (const side of ['right', 'bottom', 'left']) {
    const v = keyframeBorderSideValue(decls, side, 'color');
    if (v !== undefined) return v;
  }
  return undefined;
}

function parseAnimatedLengthPx(raw, lengthCtx) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(0, raw) : null;
  if (typeof raw !== 'string') return null;
  const t = raw.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BORDER_WIDTH_KEYWORDS_PX, t)) return BORDER_WIDTH_KEYWORDS_PX[t];
  const len = parseLength(t);
  if (!len) return null;
  const px = resolveLength(len, lengthCtx || {});
  return px !== null && Number.isFinite(px) ? Math.max(0, px) : null;
}

function extractBorderWidthDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'border-width');
  if (direct !== undefined) {
    const expanded = expandFourTokens(direct);
    return expanded ? expanded[0] : undefined;
  }
  const topWidth = keyframeBorderSideValue(decls, 'top', 'width');
  if (topWidth !== undefined) return topWidth;
  for (const side of ['right', 'bottom', 'left']) {
    const v = keyframeBorderSideValue(decls, side, 'width');
    if (v !== undefined) return v;
  }
  return undefined;
}

// M684: animated border-radius uses the same single-value TRBL model as border-width
// (top token representative, expanded to a uniform 4-tuple); elliptical `/` forms and
// percentage tokens fail closed (undefined) because the sampler has no box-relative base.
function extractBorderRadiusDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'border-radius');
  if (direct === undefined) return undefined;
  if (typeof direct !== 'string') return undefined;
  const expanded = expandFourTokens(direct);
  return expanded ? expanded[0] : undefined;
}

function parseAnimatedVisibility(raw) {
  if (typeof raw === 'number') {
    return raw === VISIBILITY.VISIBLE || raw === VISIBILITY.HIDDEN || raw === VISIBILITY.COLLAPSE ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const low = raw.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(VISIBILITY_BY_NAME, low) ? VISIBILITY_BY_NAME[low] : null;
}

// CSS Transitions/Animations visibility interpolation: if either endpoint is `visible`,
// the segment stays visible throughout (flips only at the exact endpoints, which the
// sampler's first/last-stop paths already return as authored); otherwise discrete at eased 0.5.
// M684 r1: at eased 0 the visible-throughout rule must yield the authored first-stop
// value (hidden->visible at t=0 is HIDDEN, matching the discrete sampler convention);
// only strictly inside the segment (local > 0) does the visible endpoint win.
function interpolateAnimatedVisibility(stops, progress, easeLocal, easeSegment) {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (progress >= last.offset) return parseAnimatedVisibility(last.value);
  if (progress <= first.offset) {
    if (stops.length < 2) return parseAnimatedVisibility(first.value);
    const segmentEased = easeSegment ? easeSegment(first, 0) : null;
    const eased = segmentEased !== null && segmentEased !== undefined ? segmentEased : (easeLocal ? easeLocal(0) : 0);
    const a = parseAnimatedVisibility(first.value);
    const b = parseAnimatedVisibility(stops[1].value);
    if (a === null || b === null) return eased < 0.5 ? a : b;
    if (eased === 0) return a;
    if (a === VISIBILITY.VISIBLE || b === VISIBILITY.VISIBLE) return VISIBILITY.VISIBLE;
    return eased < 0.5 ? a : b;
  }
  for (let i = 1; i < stops.length; i += 1) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (progress > next.offset) continue;
    const span = next.offset - prev.offset;
    const local = span > 0 ? (progress - prev.offset) / span : 0;
    const easedSeg = easeSegment ? easeSegment(prev, local) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : (easeLocal ? easeLocal(local) : local);
    const a = parseAnimatedVisibility(prev.value);
    const b = parseAnimatedVisibility(next.value);
    if (a === null || b === null) return eased < 0.5 ? a : b;
    if (a === VISIBILITY.VISIBLE || b === VISIBILITY.VISIBLE) return VISIBILITY.VISIBLE;
    return eased < 0.5 ? a : b;
  }
  return parseAnimatedVisibility(last.value);
}

function extractBorderStyleDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'border-style');
  if (direct !== undefined) {
    const expanded = expandFourTokens(direct);
    return expanded ? expanded[0] : undefined;
  }
  const sideVal = keyframeBorderSideStyle(decls);
  return sideVal === undefined ? undefined : sideVal;
}

function keyframeBorderSideStyle(decls) {
  const directTop = animatedPropertyValue(decls, 'border-top-style');
  if (directTop !== undefined) return directTop;
  const sideShorthand = animatedPropertyValue(decls, 'border-top');
  const allShorthand = animatedPropertyValue(decls, 'border');
  const chosen = sideShorthand !== undefined ? sideShorthand : allShorthand;
  if (typeof chosen === 'string') {
    const props = expandShorthand(sideShorthand !== undefined ? 'border-top' : 'border', chosen);
    if (props && props['border-top-style'] !== undefined) return props['border-top-style'];
  }
  return undefined;
}

function parseAnimatedBorderStyle(raw) {
  if (typeof raw !== 'string') return null;
  const low = raw.trim().toLowerCase();
  if (low === 'none' || low === 'hidden') return BORDER_STYLE.NONE;
  if (low === 'solid') return BORDER_STYLE.SOLID;
  if (low === 'dashed') return BORDER_STYLE.DASHED;
  if (low === 'dotted') return BORDER_STYLE.DOTTED;
  return null;
}

function extractBackgroundColorDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'background-color');
  if (direct !== undefined) return direct;
  const bg = animatedPropertyValue(decls, 'background');
  if (typeof bg === 'string') {
    const expanded = expandShorthand('background', bg);
    if (expanded && expanded['background-color'] !== undefined) return expanded['background-color'];
  }
  return undefined;
}

// True when a box-shadow / text-shadow value carries a percentage in a length
// position (a bare `10%` token or a `calc()/clamp()/min()/max()` length
// containing `%`). Kept (M1461) as a spec guard around air-style
// `parseShadowList`: its lengthCtx resolution accepts `%` lengths even though
// CSS Backgrounds 3 / Text Decoration 3 forbid percentages in shadow <length>
// slots, so the animated parser rejects them here. Uses the canonical
// values.mjs tokenizer + parseLength; percentages inside color functions stay
// one token and parseColor owns them.
function shadowHasPercentageLength(text) {
  for (const layerText of splitTopLevel(text, ',')) {
    for (const tok of splitValueTokens(layerText.trim())) {
      const len = parseLength(tok);
      if (!len) continue;
      if (len.unit === '%') return true;
      if (len.unit === 'calc' && len.expression && len.expression.includes('%')) return true;
    }
  }
  return false;
}

function parseAnimatedShadowLayers(raw, currentColor, lengthCtx) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' && (Array.isArray(raw) || ArrayBuffer.isView(raw) || typeof raw === 'object') && !Array.isArray(raw)) {
    const norm = normalizeBoxShadows(raw).map((layer) => ({
      x: layer.x, y: layer.y, blur: Math.max(0, layer.blur), spread: layer.spread, color: layer.color.slice(), inset: layer.inset === true,
    }));
    return norm;
  }
  if (Array.isArray(raw)) {
    const out = [];
    for (const layer of raw) {
      if (!layer || typeof layer !== 'object') return null;
      const color = normalizeColor4(layer.color, [0, 0, 0, 0.5]);
      out.push({
        x: finiteOr(layer.x !== undefined ? layer.x : layer.offsetX, 0),
        y: finiteOr(layer.y !== undefined ? layer.y : layer.offsetY, 0),
        blur: Math.max(0, finiteOr(layer.blur, 0)),
        spread: finiteOr(layer.spread, 0),
        color: color.slice(),
        inset: layer.inset === true,
      });
    }
    return out;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  let parsed = null;
  try {
    parsed = parseShadowList(text, { currentColor, lengthCtx });
  } catch (_shadowError) {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  // M684: CSS forbids <percentage> lengths in box-shadow; air-style resolves them against
  // context bases, which would silently mis-size the layer — reject the value instead so
  // interpolation falls back discretely/static like any malformed endpoint. M684 r1:
  // percentages inside color functions (rgb(100%,0%,0%), hsl, alpha) are legal and must
  // still interpolate, so only reject %-length tokens and %-bearing calc() expressions:
  // tokens that parse as lengths (`10%`, `calc(10% + 2px)`), never color functions.
  if (shadowHasPercentageLength(text)) return null;
  return parsed.map((layer) => canonicalShadowLayerToRuntimeLayer(layer));
}

function mixAnimatedShadowLists(l0, l1, f, discreteFlip) {
  const a = Array.isArray(l0) ? l0 : [];
  const b = Array.isArray(l1) ? l1 : [];
  if (discreteFlip) {
    const chosen = f < 0.5 ? a : b;
    return chosen.map((layer) => ({ ...layer, color: layer.color.slice() }));
  }
  const n = Math.max(a.length, b.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    const sa = a[i];
    const sb = b[i];
    const pa = sa || { x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 0], inset: sb ? sb.inset : false };
    const pb = sb || { x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 0], inset: sa ? sa.inset : false };
    if (pa.inset !== pb.inset) return null;
    out.push({
      x: pa.x + (pb.x - pa.x) * f,
      y: pa.y + (pb.y - pa.y) * f,
      blur: Math.max(0, pa.blur + (pb.blur - pa.blur) * f),
      spread: pa.spread + (pb.spread - pa.spread) * f,
      color: mixAnimatedColors(pa.color, pb.color, f),
      inset: pa.inset,
    });
  }
  return out;
}

function interpolateAnimatedShadows(stops, progress, parseLayers, easeLocal, easeSegment) {
  const mixPair = (rawA, rawB, f, forceDiscrete) => {
    if (f === 0) return parseLayers(rawA);
    if (f === 1) return parseLayers(rawB);
    const a = parseLayers(rawA);
    const b = parseLayers(rawB);
    if (a === null || b === null || forceDiscrete) {
      return mixAnimatedShadowLists(a, b, f, true);
    }
    const mixed = mixAnimatedShadowLists(a, b, f, false);
    return mixed !== null ? mixed : mixAnimatedShadowLists(a, b, f, true);
  };
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (progress >= last.offset) return parseLayers(last.value);
  if (progress <= first.offset) {
    if (stops.length < 2) return parseLayers(first.value);
    const easedSeg = easeSegment ? easeSegment(first, 0) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : easeLocal(0);
    return mixPair(first.value, stops[1].value, eased, false);
  }
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (progress > next.offset) continue;
    const span = next.offset - prev.offset;
    const local = span > 0 ? (progress - prev.offset) / span : 0;
    const easedSeg = easeSegment ? easeSegment(prev, local) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : easeLocal(local);
    return mixPair(prev.value, next.value, eased, false);
  }
  return parseLayers(last.value);
}

function parseAnimatedOpacity(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? clamp01(raw) : null;
  if (typeof raw !== 'string') return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? clamp01(n) : null;
}

function parseAnimatedColor(raw, currentColor) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    const normalized = normalizeColor4(raw, null);
    return normalized ? normalized.slice() : null;
  }
  let parsed = null;
  try {
    parsed = parseColor(raw, currentColor || null);
  } catch (_colorError) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const color = normalizeColor4(parsed, null);
  return color ? color.slice() : null;
}

function parseAnimatedTransform(raw, ctx) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return normalizeMatrix(raw);
  const text = raw.trim();
  if (!text || text.toLowerCase() === 'none') return IDENTITY_MATRIX.slice();
  let parsed = null;
  try {
    parsed = parseCssTransform(text, ctx);
  } catch (_transformError) {
    return null;
  }
  return normalizeMatrix(parsed);
}

// Premultiplied color interpolation matching the shader mix used for gradient stops.
function mixAnimatedColors(c0, c1, f) {
  const a0 = c0[3];
  const a1 = c1[3];
  const a = a0 + (a1 - a0) * f;
  if (a <= 0) return [0, 0, 0, 0];
  const r = (c0[0] * a0 + (c1[0] * a1 - c0[0] * a0) * f) / a;
  const g = (c0[1] * a0 + (c1[1] * a1 - c0[1] * a0) * f) / a;
  const b = (c0[2] * a0 + (c1[2] * a1 - c0[2] * a0) * f) / a;
  return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
}

function interpolateAnimatedStops(stops, progress, parseValue, mixValues, discreteValue, easeLocal, easeSegment) {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (progress >= last.offset) return parseValue(last.value);
  // M655: at/below the first stop, still run the segment easing at local 0 so
  // `steps(jump-start/jump-both)` yields its first jump instead of the authored
  // value; linear/ease-like functions return 0 there and mix back to it. The
  // last stop above keeps the authored value (every timing function is 1 at 1).
  if (progress <= first.offset) {
    if (stops.length < 2) return parseValue(first.value);
    const segmentEased = easeSegment ? easeSegment(first, 0) : null;
    const eased = segmentEased !== null && segmentEased !== undefined
      ? segmentEased
      : (easeLocal ? easeLocal(0) : null);
    if (eased === null || eased === undefined || eased === 0) return parseValue(first.value);
    const a = parseValue(first.value);
    const b = parseValue(stops[1].value);
    if (a === null || a === undefined || b === null || b === undefined) {
      return discreteValue(eased < 0.5 ? first.value : stops[1].value);
    }
    return mixValues(a, b, eased);
  }
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (progress > next.offset) continue;
    const span = next.offset - prev.offset;
    const local = span > 0 ? (progress - prev.offset) / span : 0;
    const a = parseValue(prev.value);
    const b = parseValue(next.value);
    const easedSeg = easeSegment ? easeSegment(prev, local) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : (easeLocal ? easeLocal(local) : local);
    if (a === null || a === undefined || b === null || b === undefined) {
      return discreteValue(eased < 0.5 ? prev.value : next.value);
    }
    // CSS Animations applies the timing function to the segment-local fraction
    // between the two surrounding keyframes, so authored keyframes are hit exactly
    // at their offsets under any timing function (including the default ease).
    return mixValues(a, b, eased);
  }
  return parseValue(last.value);
}

// Discrete CSS interpolation (used for border-style): flip at eased 0.5 so `steps()`
// jump positions and bezier curves decide the switch point, matching CSS discrete interpolation.
function interpolateDiscreteStops(stops, progress, parseValue, easeLocal, easeSegment) {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (progress >= last.offset) return parseValue(last.value);
  if (progress <= first.offset) {
    if (stops.length < 2) return parseValue(first.value);
    const easedSeg = easeSegment ? easeSegment(first, 0) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : (easeLocal ? easeLocal(0) : 0);
    return parseValue(eased < 0.5 ? first.value : stops[1].value);
  }
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (progress > next.offset) continue;
    const span = next.offset - prev.offset;
    const local = span > 0 ? (progress - prev.offset) / span : 0;
    const easedSeg = easeSegment ? easeSegment(prev, local) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : (easeLocal ? easeLocal(local) : local);
    return parseValue(eased < 0.5 ? prev.value : next.value);
  }
  return parseValue(last.value);
}

function splitAnimationCommaList(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const parts = splitTopLevel(text, ',').map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => !p)) return null;
  return parts;
}

// Structured records from resolver `getAnimationStyle().animations` (`style.animations` or
// `style.animationStyle.animations`). Returns null when absent so callers use the shorthand string.
function structuredAnimationRecords(style) {
  if (!style || typeof style !== 'object') return null;
  let raw = style.animations !== undefined ? style.animations : undefined;
  if (raw === undefined && style.animationStyle && typeof style.animationStyle === 'object') {
    raw = style.animationStyle.animations;
  }
  if (raw === undefined || raw === null) {
    const meta = styleV2MetaOf(style);
    if (meta && meta.animationStyle && Array.isArray(meta.animationStyle.animations) && meta.animationStyle.animations.length > 0) {
      raw = meta.animationStyle.animations;
    }
  }
  if (raw === undefined || raw === null) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0 || !list.every((r) => r && typeof r === 'object' && !Array.isArray(r))) return null;
  return list.map((r) => ({ ...r }));
}

function normalizePlayStateToken(value) {
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  return low === 'running' || low === 'paused' ? low : null;
}

// Resolve animation records for `style`:
// 1. Structured records (`style.animations` / `style.animationStyle.animations`) win when present
//    (preserves keyword-colliding names like `paused` that the shorthand string cannot carry).
// 2. Explicit `style.animationPlayState` / `style['animation-play-state']` (string or comma list,
//    cycling modulo record count per CSS list rules) overrides per-record playState.
function resolveAnimationRecordsForStyle(style) {
  if (!style || typeof style !== 'object') return null;
  let records = structuredAnimationRecords(style);
  if (!records) {
    if (typeof style.animation !== 'string' || !style.animation.trim()) return null;
    let parsed = null;
    try {
      parsed = parseAnimationShorthand(style.animation);
    } catch (_parseError) {
      return null;
    }
    if (parsed === null) return null;
    records = Array.isArray(parsed) ? parsed : [parsed];
  }
  const psRaw = style.animationPlayState !== undefined ? style.animationPlayState
    : (style['animation-play-state'] !== undefined ? style['animation-play-state'] : undefined);
  if (psRaw !== undefined && psRaw !== null) {
    const list = Array.isArray(psRaw) ? psRaw.map((s) => String(s)) : splitAnimationCommaList(String(psRaw));
    if (!list || list.length === 0) return null;
    const states = list.map(normalizePlayStateToken);
    if (states.some((s) => s === null)) return null;
    records = records.map((r, i) => ({ ...r, playState: states[i % states.length] }));
  }
  return records;
}

function sampleRecordAtElapsed(spec, elapsedMs) {
  let sampled = null;
  try {
    sampled = sampleAnimationProgress(spec, elapsedMs);
  } catch (_sampleError) {
    sampled = null;
  }
  if (!sampled || !Number.isFinite(sampled.progress)) return null;
  const easeWith = (timingFunction, local) => {
    try {
      const evaluated = evaluateTimingFunction(timingFunction, local);
      return Number.isFinite(evaluated) ? evaluated : null;
    } catch (_timingError) {
      return null;
    }
  };
  const easeLocal = (local) => {
    const evaluated = easeWith(spec.timingFunction, local);
    return evaluated === null ? local : evaluated;
  };
  const easeSegment = (stop, local) => {
    if (!stop || typeof stop.timingFunction !== 'string' || !stop.timingFunction.trim()) return null;
    return easeWith(stop.timingFunction, local);
  };
  return { progress: Math.min(1, Math.max(0, sampled.progress)), easeLocal, easeSegment };
}

/**
 * Pure: sample the animation shorthand (or structured `style.animations` records from
 * `getAnimationStyle`) of a normalized style at a virtual clock time and return the
 * paint-relevant animated overrides (`{ opacity?, transform?, color?, bgColor?, borderColor?,
 * borderWidths?, borderWidth?, borderStyle?, shadowRef? }`), or null when no animation applies
 * (no/invalid shorthand, unknown keyframes, malformed record, or a fill-mode that yields no
 * value at `timeMs`).
 *
 * `keyframesOf` (alias `getKeyframes`) accepts a provider function `(name) => frames | null`,
 * a Map, an array of `{ name, frames }` blocks, or a name-keyed object (case-insensitive;
 * frames are `[{ offset, declarations }]` with kebab-case string values). Delay/iteration/
 * direction/fill use the air-style sampler; each segment's local fraction is eased by the
 * starting keyframe's `animation-timing-function` when valid, else the animation-level
 * timing function (CSS Animations per-segment easing, so intermediate keyframes are hit
 * exactly at their offsets). `playState: 'paused'` freezes at the clock origin (elapsed 0;
 * delay/fill still apply), exact for animations paused since creation; an explicit style
 * `animationPlayState` / `'animation-play-state'` (string or comma list, cycling) overrides
 * record play states.
 *
 * Animated properties covered (paint-only; no layout re-run):
 *   - `opacity`, `transform` (matrix interpolation, discrete fallback on mismatch), `color`;
 *   - `background-color` and `background` shorthand color (premultiplied interpolation);
 *   - `border-color` (1-4 shorthand + side longhands in single-color border model), `border`/
 *     `border-<side>` color, `border-width`/`border` width (lengths + thin=1/medium=3/thick=5
 *     keywords; returns `borderWidth` scalar + `borderWidths` 4-tuple), and discrete
 *     `border-style` (`none|hidden|solid|dashed|dotted`);
 *   - `box-shadow` lists via air-style `parseShadowList` (premultiplied color, numeric lengths,
 *     transparent zero-length padding with matching `inset`, discrete flip on `inset` mismatch
 *     or malformed endpoint) returned as a `shadowRef` layer array (empty array = no shadow);
 *   - M684: `border-radius` lengths (uniform 4-tuple from the top-token representative;
 *     percentage/elliptical forms fail closed) returned as `radius`, and discrete
 *     `visibility` (CSS rule: visible throughout any segment with a visible endpoint)
 *     returned as the `VISIBILITY` enum. Percentage lengths inside `box-shadow` values are
 *     invalid per CSS and reject the value (discrete/static fallback);
 *   - M700: `text-shadow` lists via the same parser (spread/inset rejected:
 *     neither exists for text-shadow; percentage lengths reject as invalid,
 *     matching box-shadow) returned as a `textShadowRef` layer array
 *     (`{ x, y, blur, color }[]`, empty array = no shadow). Consumed by glyph
 *     paint in buildRenderPlan and unanimated by default.
 * M699 (F10): raw `currentColor` tokens in color-carrying declarations resolve against the
 * element's animated `color` at the same instant (two-pass eval: `color` is sampled first, then
 * `background-color`/`border-color`/`box-shadow` re-parse with that animated color). An animated
 * `color` endpoint of `currentColor` itself resolves against the static style color (the cyclic
 * reference is broken by construction).
 * Multiple comma-separated animations compose in order with later in-effect records winning
 * per property; when an in-effect record omits a 0% or 100% endpoint for a property, that
 * endpoint synthesizes from the underlying chain (lower in-effect records, else static style)
 * at the current instant. Missing clock or keyframes returns null so plans stay byte-identical.
 *
 * Test-only JS oracle: production animation sampling inside `buildRenderPlan`
 * routes through the unified core (`anim-kernel-adapter.mjs`, `air_anim_*`);
 * only parity/oracle tests import this function.
 *
 * @param {{ style: object, keyframesOf?: *, getKeyframes?: *, timeMs: number, startMs?: number, viewport?: object, rootFontSize?: number, sideTables?: object, staticTransform?: *, recordElapsedMs?: Array<number|null> }} input
 * @returns {object|null}
 */
export function sampleAnimatedStyle(input = {}) {
  const style = input && typeof input.style === 'object' ? input.style : null;
  if (!style) return null;
  const timeMs = Number(input.timeMs);
  if (!Number.isFinite(timeMs)) return null;
  const lookup = input.__skipLookupWrap && typeof input.keyframesOf === 'function'
    ? (name) => {
      try {
        const frames = input.keyframesOf(name);
        return Array.isArray(frames) && frames.length > 0 ? frames : null;
      } catch (_lookupError) {
        return null;
      }
    }
    : keyframesLookupOf(input.keyframesOf !== undefined ? input.keyframesOf : input.getKeyframes);
  if (!lookup) return null;
  const records = resolveAnimationRecordsForStyle(style);
  if (!records) return null;
  const startMs = Number.isFinite(Number(input.startMs)) ? Number(input.startMs) : 0;
  const elapsedMs = timeMs - startMs;
  const viewport = input.viewport && typeof input.viewport === 'object'
    ? { width: Number(input.viewport.width) || 0, height: Number(input.viewport.height) || 0 }
    : { width: 0, height: 0 };
  const rootFontSize = Number.isFinite(Number(input.rootFontSize)) ? Number(input.rootFontSize) : DEFAULT_ROOT_FONT_SIZE;
  const fontSize = Number.isFinite(Number(style.fontSize)) && Number(style.fontSize) > 0 ? Number(style.fontSize) : 16;
  const transformCtx = { viewport, parentFontSize: fontSize, rootFontSize };
  const lengthCtx = { parentFontSize: fontSize, rootFontSize, viewport, percentBase: viewport.width || fontSize };
  // M699 (M684 F10): `currentColor` color tokens inside animated declarations resolve against the
  // element's animated `color` at the same instant, not the static style color. Evaluation is
  // two-pass — the `color` property samples first, then the color-carrying properties re-parse
  // their endpoints with the animated color as currentColor (see `rawEndpointColorFor`): an
  // animated `color` keyframe of `currentColor` itself keeps the static color (CSS forbids the
  // cyclic reference), so the second pass is cycle-safe by construction.
  const staticCurrentColor = Array.isArray(style.color)
    ? { r: style.color[0], g: style.color[1], b: style.color[2], a: style.color[3] }
    : null;
  let currentColor = staticCurrentColor;
  const rawEndpointColorFor = (kind) => {
    if (kind === 'color') return staticCurrentColor;
    return Array.isArray(currentColor)
      ? { r: currentColor[0], g: currentColor[1], b: currentColor[2], a: currentColor[3] }
      : currentColor;
  };

  let resolvedStaticTransform = null;
  try {
    resolvedStaticTransform = normalizeMatrix(input.staticTransform);
  } catch (_matrixError) {
    resolvedStaticTransform = null;
  }
  if (!resolvedStaticTransform && style.transform !== undefined && style.transform !== null) {
    resolvedStaticTransform = normalizeMatrix(style.transform);
  }
  if (!resolvedStaticTransform) {
    try {
      resolvedStaticTransform = normalizeMatrix(resolveStyleTransformSide(style, input.sideTables));
    } catch (_refError) {
      resolvedStaticTransform = null;
    }
  }

  let staticShadowLayers = null;
  const getStaticShadowLayers = () => {
    if (staticShadowLayers === null) {
      const raw = resolveStyleShadowSide(style, input.sideTables);
      staticShadowLayers = raw ? normalizeBoxShadows(raw).map((layer) => ({
        x: layer.x, y: layer.y, blur: Math.max(0, layer.blur), spread: layer.spread, color: layer.color.slice(), inset: layer.inset === true,
      })) : [];
    }
    return staticShadowLayers;
  };

  const baseBorderWidth = Number.isFinite(Number(style.borderWidth))
    ? Number(style.borderWidth)
    : (Array.isArray(style.borderWidths) ? Math.max(0, ...style.borderWidths.map((v) => Number(v) || 0)) : 0);
  const synthStatic = {
    opacity: Number.isFinite(Number(style.opacity)) ? Number(style.opacity) : 1,
    transform: resolvedStaticTransform || 'none',
    color: style.color !== undefined && style.color !== null ? style.color : [0, 0, 0, 1],
    bgColor: style.bgColor !== undefined && style.bgColor !== null ? style.bgColor : [0, 0, 0, 0],
    borderColor: style.borderColor !== undefined && style.borderColor !== null ? style.borderColor : [0, 0, 0, 1],
    borderWidth: baseBorderWidth,
    borderStyle: style.borderStyle !== undefined && style.borderStyle !== null
      ? style.borderStyle
      : (baseBorderWidth > 0 ? BORDER_STYLE.SOLID : BORDER_STYLE.NONE),
    // M684: uniform radius value (top corner) + static visibility for endpoint synthesis.
    radius: normalizeRadius(style.radius !== undefined ? style.radius : style.borderRadius)[0],
    visibility: style.visibility !== undefined && style.visibility !== null
      ? style.visibility
      : VISIBILITY.VISIBLE,
    shadow: getStaticShadowLayers(),
    // M700: static text-shadow layers for endpoint synthesis. A grouped
    // side-table entry ({ textShadow: [...] }).textShadow wins over a flat
    // style.textShadow / style.textShadows field; missing halves mean [].
    textShadow: (() => {
      let raw = null;
      try {
        const grouped = resolveStyleShadowGrouped(style, input.sideTables);
        if (grouped && Array.isArray(grouped.textShadow)) raw = grouped.textShadow;
      } catch (_e) {
        raw = null;
      }
      if (raw === null) {
        const ref = style.textShadowRef;
        raw = Array.isArray(ref) && ref.length > 0
          ? ref
          : (style.textShadow !== undefined ? style.textShadow : style.textShadows);
      }
      try {
        return normalizeTextShadowLayers(raw);
      } catch (_e) {
        return [];
      }
    })(),
  };

  const stopsMemo = input.__stopsMemo instanceof Map ? input.__stopsMemo : new Map();
  const stopsForKind = (kind, frames) => {
    if (kind === 'bgColor') return stopsForExtractor(frames, extractBackgroundColorDecl);
    if (kind === 'borderColor') return stopsForExtractor(frames, extractBorderColorDecl);
    if (kind === 'borderWidth') return stopsForExtractor(frames, extractBorderWidthDecl);
    if (kind === 'borderStyle') return stopsForExtractor(frames, extractBorderStyleDecl);
    if (kind === 'radius') return stopsForExtractor(frames, extractBorderRadiusDecl);
    const directProp = kind === 'shadow' ? 'box-shadow' : (kind === 'textShadow' ? 'text-shadow' : kind);
    return keyframeStopsFor(frames, directProp);
  };

  const evalProperty = (kind) => {
    const parseFns = {
      opacity: parseAnimatedOpacity,
      transform: (raw) => parseAnimatedTransform(raw, transformCtx),
      // M699 (F10): `color` itself never resolves `currentColor` against the animated value
      // (cycle); the other color-carrying kinds read the pass-1 animated color via
      // `rawEndpointColorFor` once `color` has been sampled below.
      color: (raw) => parseAnimatedColor(raw, rawEndpointColorFor('color')),
      bgColor: (raw) => parseAnimatedColor(raw, rawEndpointColorFor('bgColor')),
      borderColor: (raw) => parseAnimatedColor(raw, rawEndpointColorFor('borderColor')),
      borderWidth: (raw) => parseAnimatedLengthPx(raw, lengthCtx),
      borderStyle: parseAnimatedBorderStyle,
      // M684: percentage radii are box-relative in CSS but the sampler has no box base;
      // fail closed (null -> property absent) instead of resolving against an unrelated base.
      radius: (raw) => (typeof raw === 'string' && raw.includes('%') ? null : parseAnimatedLengthPx(raw, lengthCtx)),
      visibility: parseAnimatedVisibility,
      shadow: (raw) => parseAnimatedShadowLayers(raw, rawEndpointColorFor('shadow'), lengthCtx),
      // M700: text-shadow reuses the box-shadow parser, but CSS text-shadow
      // has no spread and no inset: a string layer carrying either rejects
      // the whole value. Layers are stripped to { x, y, blur, color } here;
      // object/array endpoints are normalized via normalizeTextShadowLayers
      // (spread/inset simply dropped, like the static path). Like shadow,
      // `currentColor` resolves against the same-instant animated color.
      textShadow: (raw) => {
        if (typeof raw === 'string') {
          const layers = parseAnimatedShadowLayers(raw, rawEndpointColorFor('textShadow'), lengthCtx);
          if (layers === null) return null;
          for (const layer of layers) {
            if (layer.inset === true || layer.spread !== 0) return null;
          }
          return layers.map((layer) => ({ x: layer.x, y: layer.y, blur: layer.blur, color: layer.color.slice() }));
        }
        return normalizeTextShadowLayers(raw).map((layer) => ({
          x: layer.x, y: layer.y, blur: layer.blur, color: layer.color.slice(),
        }));
      },
    };
    const parseValue = parseFns[kind];
    let under = null;
    for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
      const spec = records[recordIndex];
      if (!spec || typeof spec !== 'object') continue;
      const name = typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : null;
      if (!name) continue;
      const frames = lookup(name);
      if (!frames) continue;
      const isPaused = typeof spec.playState === 'string' && spec.playState.toLowerCase() === 'paused';
      const overrideElapsed = Array.isArray(input.recordElapsedMs) && Number.isFinite(input.recordElapsedMs[recordIndex]);
      const recordElapsedMs = overrideElapsed
        ? input.recordElapsedMs[recordIndex]
        : (isPaused
          ? (input.__pauseElapsedOverride && Number.isFinite(Number(spec.__pauseElapsedMs)) ? Number(spec.__pauseElapsedMs) : 0)
          : elapsedMs);
      const sampler = sampleRecordAtElapsed(spec, recordElapsedMs);
      if (!sampler) continue;
      let stopsByKind = stopsMemo.get(frames);
      if (!stopsByKind) {
        stopsByKind = new Map();
        stopsMemo.set(frames, stopsByKind);
      }
      let stops = stopsByKind.get(kind);
      if (stops === undefined) {
        stops = stopsForKind(kind, frames);
        stopsByKind.set(kind, stops);
      }
      if (!stops) continue;
      const synthVal = under !== null ? under : synthStatic[kind];
      const full = stops.slice();
      if (full[0].offset > 0) full.unshift({ offset: 0, value: synthVal, timingFunction: null });
      if (full[full.length - 1].offset < 1) full.push({ offset: 1, value: synthVal, timingFunction: null });
      let value = null;
      if (kind === 'shadow' || kind === 'textShadow') {
        value = interpolateAnimatedShadows(full, sampler.progress, parseValue, sampler.easeLocal, sampler.easeSegment);
        // M700: mixing/discrete clones carry box-shadow spread/inset keys;
        // text-shadow results expose only { x, y, blur, color }.
        if (kind === 'textShadow' && Array.isArray(value)) {
          value = value.map((layer) => ({ x: layer.x, y: layer.y, blur: layer.blur, color: layer.color.slice() }));
        }
      } else if (kind === 'borderStyle') {
        value = interpolateDiscreteStops(full, sampler.progress, parseValue, sampler.easeLocal, sampler.easeSegment);
      } else if (kind === 'visibility') {
        value = interpolateAnimatedVisibility(full, sampler.progress, sampler.easeLocal, sampler.easeSegment);
      } else {
        const mixer = kind === 'color' || kind === 'bgColor' || kind === 'borderColor'
          ? mixAnimatedColors
          : (kind === 'transform'
            ? (a, b, f) => [
              a[0] + (b[0] - a[0]) * f,
              a[1] + (b[1] - a[1]) * f,
              a[2] + (b[2] - a[2]) * f,
              a[3] + (b[3] - a[3]) * f,
              a[4] + (b[4] - a[4]) * f,
              a[5] + (b[5] - a[5]) * f,
            ]
            : (a, b, f) => a + (b - a) * f);
        value = interpolateAnimatedStops(full, sampler.progress, parseValue, mixer, parseValue, sampler.easeLocal, sampler.easeSegment);
      }
      if (value !== null && value !== undefined) under = value;
    }
    return under;
  };

  let out = null;
  const put = (key, value, clone) => {
    if (value === null || value === undefined) return;
    if (!out) out = {};
    out[key] = clone && Array.isArray(value) ? value.slice() : value;
  };
  const opacityVal = evalProperty('opacity');
  put('opacity', opacityVal !== null && opacityVal !== undefined ? clamp01(opacityVal) : opacityVal, false);
  put('transform', evalProperty('transform'), true);
  // M699 (F10): two-pass eval — `color` first, then re-resolve color-carrying properties
  // against that animated color. An absent/non-animating `color` keeps the static color.
  const colorVal = evalProperty('color');
  put('color', colorVal, true);
  if (Array.isArray(colorVal)) {
    currentColor = { r: colorVal[0], g: colorVal[1], b: colorVal[2], a: colorVal[3] };
  }
  put('bgColor', evalProperty('bgColor'), true);
  put('borderColor', evalProperty('borderColor'), true);
  const borderWidthVal = evalProperty('borderWidth');
  if (borderWidthVal !== null && borderWidthVal !== undefined) {
    if (!out) out = {};
    out.borderWidth = Math.max(0, borderWidthVal);
    out.borderWidths = [out.borderWidth, out.borderWidth, out.borderWidth, out.borderWidth];
  }
  put('borderStyle', evalProperty('borderStyle'), false);
  const radiusVal = evalProperty('radius');
  if (radiusVal !== null && radiusVal !== undefined) {
    if (!out) out = {};
    const r = Math.max(0, radiusVal);
    out.radius = [r, r, r, r];
  }
  put('visibility', evalProperty('visibility'), false);
  put('shadowRef', evalProperty('shadow'), false);
  put('textShadowRef', evalProperty('textShadow'), false);
  return out;
}

// ---------------------------------------------------------------------------
// M699: CSS transition sampling registry (stateful across plans)
// ---------------------------------------------------------------------------

const TRANSITION_KINDS = Object.freeze([
  'opacity', 'transform', 'color', 'bgColor', 'borderColor', 'borderWidth', 'borderStyle', 'radius', 'visibility', 'shadow',
]);

// CSS property names matched per sampled paint kind (mirrors the animation sampler's coverage).
// Side longhands alias the shared single-color/scalar border model; custom properties never match.
const TRANSITION_PROPERTY_ALIASES = Object.freeze({
  opacity: Object.freeze(['opacity']),
  transform: Object.freeze(['transform']),
  color: Object.freeze(['color']),
  bgColor: Object.freeze(['background-color', 'background']),
  borderColor: Object.freeze([
    'border-color', 'border', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'border-top', 'border-right', 'border-bottom', 'border-left',
  ]),
  borderWidth: Object.freeze([
    'border-width', 'border', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top', 'border-right', 'border-bottom', 'border-left',
  ]),
  borderStyle: Object.freeze([
    'border-style', 'border', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    'border-top', 'border-right', 'border-bottom', 'border-left',
  ]),
  radius: Object.freeze(['border-radius']),
  visibility: Object.freeze(['visibility']),
  shadow: Object.freeze(['box-shadow']),
});

function cloneTransitionShadowLayers(layers) {
  if (!Array.isArray(layers)) return [];
  return layers.map((layer) => ({
    x: layer.x,
    y: layer.y,
    blur: layer.blur,
    spread: layer.spread,
    color: Array.isArray(layer.color) ? layer.color.slice() : [0, 0, 0, 0],
    inset: layer.inset === true,
  }));
}

function cloneTransitionValue(kind, value) {
  if (kind === 'shadow') return cloneTransitionShadowLayers(value);
  if (kind === 'transform' || kind === 'color' || kind === 'bgColor' || kind === 'borderColor' || kind === 'radius') {
    return Array.isArray(value) ? value.slice() : value;
  }
  return value;
}

function transitionNumberArraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function transitionShadowLayersEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (x.x !== y.x || x.y !== y.y || x.blur !== y.blur || x.spread !== y.spread
      || (x.inset === true) !== (y.inset === true)
      || !transitionNumberArraysEqual(x.color, y.color)) return false;
  }
  return true;
}

function transitionValueEqual(kind, a, b) {
  if (kind === 'shadow') return transitionShadowLayersEqual(a, b);
  if (kind === 'transform' || kind === 'color' || kind === 'bgColor' || kind === 'borderColor' || kind === 'radius') {
    return transitionNumberArraysEqual(a, b);
  }
  return a === b;
}

// Capture the paint-relevant computed values of a normalized style. Every endpoint is a fresh
// value so registry snapshots never alias caller style objects.
function captureTransitionComputed(style, sideTables) {
  if (!style || typeof style !== 'object') return null;
  const opacityRaw = Number(style.opacity);
  const opacity = Number.isFinite(opacityRaw) ? clamp01(opacityRaw) : 1;
  let matrix = null;
  try {
    if (style.transform !== undefined && style.transform !== null) matrix = normalizeMatrix(style.transform);
    if (!matrix) matrix = normalizeMatrix(resolveStyleTransformSide(style, sideTables));
  } catch (_transitionTransformError) {
    matrix = null;
  }
  let borderWidth = Number(style.borderWidth);
  if (!Number.isFinite(borderWidth)) {
    const widths = normalizeSides4(style.borderWidths, ZERO4);
    borderWidth = Math.max(widths[0], widths[1], widths[2], widths[3]);
  }
  borderWidth = Math.max(0, borderWidth);
  let borderStyle = BORDER_STYLE.NONE;
  if (typeof style.borderStyle === 'number' && Number.isFinite(style.borderStyle)) {
    borderStyle = style.borderStyle;
  } else if (typeof style.borderStyle === 'string') {
    const low = style.borderStyle.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(BORDER_STYLE_BY_NAME, low)) borderStyle = BORDER_STYLE_BY_NAME[low];
  } else if (borderWidth > 0) {
    borderStyle = BORDER_STYLE.SOLID;
  }
  let visibility = VISIBILITY.VISIBLE;
  if (typeof style.visibility === 'number' && Number.isFinite(style.visibility)) {
    visibility = style.visibility;
  } else if (typeof style.visibility === 'string') {
    const low = style.visibility.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(VISIBILITY_BY_NAME, low)) visibility = VISIBILITY_BY_NAME[low];
  }
  let shadowRaw = null;
  try {
    shadowRaw = resolveStyleShadowSide(style, sideTables);
  } catch (_transitionShadowError) {
    shadowRaw = null;
  }
  const shadow = shadowRaw
    ? cloneTransitionShadowLayers(normalizeBoxShadows(shadowRaw).map((layer) => ({
      x: finiteOr(layer.x, 0),
      y: finiteOr(layer.y, 0),
      blur: Math.max(0, finiteOr(layer.blur, 0)),
      spread: finiteOr(layer.spread, 0),
      color: normalizeColor4(layer.color, [0, 0, 0, 0.5]),
      inset: layer.inset === true,
    })))
    : [];
  const color = normalizeColor4(style.color, DEFAULT_COLOR) || DEFAULT_COLOR.slice();
  const bgColor = normalizeColor4(style.bgColor, [0, 0, 0, 0]) || [0, 0, 0, 0];
  const borderColor = normalizeColor4(style.borderColor, [0, 0, 0, 1]) || [0, 0, 0, 1];
  return {
    opacity,
    transform: matrix ? matrix.slice() : IDENTITY_MATRIX.slice(),
    color: color.slice(),
    bgColor: bgColor.slice(),
    borderColor: borderColor.slice(),
    borderWidth,
    borderStyle,
    radius: normalizeRadius(style.radius !== undefined ? style.radius : style.borderRadius),
    visibility,
    shadow,
  };
}

// Premultiplied color mixing, matrix/radius/number mixing, discrete border-style and the CSS
// visibility rule (any visible endpoint stays visible for 0 < progress < 1). Shadow layers
// share the animation sampler's transparent zero-length padding + inset-mismatch discrete flip.
function mixTransitionValue(kind, from, to, fraction) {
  const f = Number.isFinite(fraction) ? fraction : 0;
  if (kind === 'opacity') return clamp01(from + (to - from) * f);
  if (kind === 'borderWidth') return Math.max(0, from + (to - from) * f);
  if (kind === 'color' || kind === 'bgColor' || kind === 'borderColor') return mixAnimatedColors(from, to, f);
  if (kind === 'transform') {
    if (!Array.isArray(from) || !Array.isArray(to)) {
      return f < 0.5 ? cloneTransitionValue(kind, from) : cloneTransitionValue(kind, to);
    }
    const out = new Array(6);
    for (let i = 0; i < 6; i += 1) out[i] = from[i] + (to[i] - from[i]) * f;
    return out;
  }
  if (kind === 'radius') {
    const a = Array.isArray(from) && from.length >= 4 ? from : ZERO4;
    const b = Array.isArray(to) && to.length >= 4 ? to : ZERO4;
    return [0, 1, 2, 3].map((i) => Math.max(0, a[i] + (b[i] - a[i]) * f));
  }
  if (kind === 'borderStyle') return f < 0.5 ? from : to;
  if (kind === 'visibility') {
    if (from === VISIBILITY.VISIBLE || to === VISIBILITY.VISIBLE) return VISIBILITY.VISIBLE;
    return f < 0.5 ? from : to;
  }
  if (kind === 'shadow') {
    const a = Array.isArray(from) ? from : [];
    const b = Array.isArray(to) ? to : [];
    const mixed = mixAnimatedShadowLists(a, b, f, false);
    return mixed !== null ? mixed : mixAnimatedShadowLists(a, b, f, true);
  }
  return f < 0.5 ? from : to;
}

// Match the after-change style's transition records for one paint kind. Later matching
// records win (CSS list order); `none` and non-matching properties are skipped. Malformed
// durations/negative durations collapse to 0 (no transition -> caller cancels any track).
function findTransitionSpec(records, kind) {
  if (!Array.isArray(records) || records.length === 0) return null;
  const aliases = TRANSITION_PROPERTY_ALIASES[kind];
  if (!aliases) return null;
  let match = null;
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record || typeof record !== 'object') continue;
    const rawProperty = record.property === undefined || record.property === null ? 'all' : record.property;
    if (typeof rawProperty !== 'string') continue;
    const property = rawProperty.trim().toLowerCase();
    if (!property || property === 'none') continue;
    if (property !== 'all' && !aliases.includes(property)) continue;
    match = record;
  }
  if (!match) return null;
  const durationSec = Number(match.duration === undefined ? 0 : match.duration);
  const delaySec = Number(match.delay === undefined ? 0 : match.delay);
  const durationMs = Number.isFinite(durationSec) && durationSec > 0 ? durationSec * 1000 : 0;
  const delayMs = Number.isFinite(delaySec) ? delaySec * 1000 : 0;
  const timingFunction = typeof match.timingFunction === 'string' && match.timingFunction.trim()
    ? match.timingFunction.trim()
    : 'ease';
  return { durationMs, delayMs, timingFunction };
}

function sampleTransitionTrack(kind, track, nowMs) {
  const elapsed = nowMs - track.startTimeMs - track.delayMs;
  if (!(elapsed > 0)) return { value: cloneTransitionValue(kind, track.from), settled: false };
  if (elapsed >= track.durationMs) return { value: cloneTransitionValue(kind, track.to), settled: true };
  const progress = track.durationMs > 0 ? elapsed / track.durationMs : 1;
  let eased = null;
  try {
    eased = evaluateTimingFunction(track.timingFunction, progress);
  } catch (_transitionTimingError) {
    eased = null;
  }
  if (!Number.isFinite(eased)) eased = progress;
  if (kind === 'visibility') {
    // CSS visibility interpolation: exact eased 0 keeps the authored start; strictly inside
    // the segment any visible endpoint wins, else discrete flip at eased 0.5.
    if (eased === 0) return { value: track.from, settled: false };
    if (track.from === VISIBILITY.VISIBLE || track.to === VISIBILITY.VISIBLE) {
      return { value: VISIBILITY.VISIBLE, settled: false };
    }
    return { value: eased < 0.5 ? track.from : track.to, settled: false };
  }
  if (kind === 'borderStyle') return { value: eased < 0.5 ? track.from : track.to, settled: false };
  return { value: mixTransitionValue(kind, track.from, track.to, eased), settled: false };
}

function normalizeTransitionRecordList(raw) {
  if (raw === null || raw === undefined) return null;
  let list;
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'object') list = [raw];
  else return null;
  if (list.length === 0) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    out.push({ ...item });
  }
  return out;
}

function resolveTransitionRecordsForStyle(style, structured) {
  let rawStructured = null;
  if (structured !== null && structured !== undefined) {
    if (Array.isArray(structured)) rawStructured = structured;
    else if (typeof structured === 'object') {
      if (structured.transitions !== undefined) rawStructured = structured.transitions;
      else if ('property' in structured || 'duration' in structured || 'delay' in structured || 'timingFunction' in structured) rawStructured = structured;
    }
  }
  if (rawStructured === null && style && typeof style === 'object') {
    if (style.transitions !== undefined) rawStructured = style.transitions;
    else if (style.transitionStyle && typeof style.transitionStyle === 'object' && style.transitionStyle.transitions !== undefined) {
      rawStructured = style.transitionStyle.transitions;
    } else {
      const meta = styleV2MetaOf(style);
      if (meta && meta.animationStyle && Array.isArray(meta.animationStyle.transitions) && meta.animationStyle.transitions.length > 0) {
        rawStructured = meta.animationStyle.transitions;
      }
    }
  }
  if (rawStructured !== null && rawStructured !== undefined) {
    const list = normalizeTransitionRecordList(rawStructured);
    if (list !== null) return list;
  }
  if (!style || typeof style.transition !== 'string' || !style.transition.trim()) return null;
  let parsed = null;
  try {
    parsed = parseTransitionShorthand(style.transition);
  } catch (_transitionParseError) {
    parsed = null;
  }
  if (parsed === null) return null;
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter((record) => record && typeof record === 'object').map((record) => ({ ...record }));
}

function applyTransitionStyleOverrides(baseStyle, overrides) {
  if (!overrides || typeof overrides !== 'object') return baseStyle;
  if (Object.keys(overrides).length === 0) return baseStyle;
  const out = copyStyleV2Meta(baseStyle, { ...baseStyle });
  if (overrides.opacity !== undefined) out.opacity = overrides.opacity;
  if (overrides.transform !== undefined) {
    out.transform = overrides.transform.slice();
    out.transformRef = null;
  }
  if (overrides.color !== undefined) out.color = overrides.color.slice();
  if (overrides.bgColor !== undefined) out.bgColor = overrides.bgColor.slice();
  if (overrides.borderColor !== undefined) out.borderColor = overrides.borderColor.slice();
  if (overrides.borderWidth !== undefined) {
    out.borderWidth = overrides.borderWidth;
    out.borderWidths = [overrides.borderWidth, overrides.borderWidth, overrides.borderWidth, overrides.borderWidth];
  }
  if (overrides.borderStyle !== undefined) out.borderStyle = overrides.borderStyle;
  if (overrides.radius !== undefined) out.radius = overrides.radius.slice();
  if (overrides.visibility !== undefined) {
    out.visibility = overrides.visibility;
    out.visibilityExplicit = true;
  }
  if (overrides.shadow !== undefined) {
    out.shadowRef = overrides.shadow.map((layer) => ({ ...layer, color: layer.color.slice() }));
  }
  return out;
}

/**
 * Create a stateful CSS transition registry for `buildRenderPlan({ transitionRegistry, transitionTimeMs })`.
 * Test-only JS oracle implementation (behaviour parity reference for the Rust
 * `audit-anim-kernel`); production code routes through the unified core adapter via
 * `createTransitionRegistry(options)` below.
 * Per element/pseudo entry (keyed by node object identity + pseudo string) it keeps the last
 * observed computed values and active interpolation tracks (`from`, `to`, `startTimeMs`,
 * `durationMs`, `delayMs`, `timingFunction`). `advance({ node, pseudo, computed, transitionRecords,
 * timeMs, startMs })` is called once per visit by the plan builder: the first visit adopts the
 * baseline snapshot and paints computed values verbatim; later visits diff computed values,
 * start tracks matched by the after-change style's transitions (`parseTransitionShorthand` or
 * structured records), retarget interrupted tracks from their exact interpolated value at the
 * interruption instant, sample running tracks, and drop settled ones so settled plans stay
 * byte-identical to the static path. Call `pruneUnvisited(seen)` with the nodes visited in a
 * plan (Set/Map/array/iterable), or `clear()` to reset, to bound memory across DOM changes.
 */
export function createTransitionRegistryOracle() {
  const entries = new Map();

  function advance(input = {}) {
    const empty = {
      overrides: null, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0,
    };
    const node = input && typeof input === 'object' ? input.node : null;
    const computed = input && input.computed && typeof input.computed === 'object' ? input.computed : null;
    const timeMs = Number(input ? input.timeMs : NaN);
    if (!node || typeof node !== 'object' || !computed || !Number.isFinite(timeMs)) return empty;
    const origin = Number.isFinite(Number(input.startMs)) ? Number(input.startMs) : 0;
    const nowMs = timeMs - origin;
    const pseudoKey = typeof input.pseudo === 'string' && input.pseudo.length > 0 ? input.pseudo : '';
    const records = Array.isArray(input.transitionRecords) ? input.transitionRecords : null;
    let byPseudo = entries.get(node);
    if (!byPseudo) {
      byPseudo = new Map();
      entries.set(node, byPseudo);
    }
    const entry = byPseudo.get(pseudoKey);
    if (!entry) {
      const snapshot = {};
      for (const kind of TRANSITION_KINDS) snapshot[kind] = cloneTransitionValue(kind, computed[kind]);
      byPseudo.set(pseudoKey, { computed: snapshot, tracks: new Map() });
      return empty;
    }
    const stats = {
      overrides: null, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0,
    };
    // Settle tracks whose duration already elapsed; keep active track values at `nowMs` so an
    // interruption can retarget from the exact interpolated value.
    let activeValues = null;
    if (entry.tracks.size > 0) {
      activeValues = new Map();
      for (const [kind, track] of entry.tracks) {
        const sampled = sampleTransitionTrack(kind, track, nowMs);
        if (sampled.settled) {
          entry.tracks.delete(kind);
          stats.settledCount += 1;
          continue;
        }
        activeValues.set(kind, sampled.value);
      }
    }
    const previous = entry.computed;
    for (const kind of TRANSITION_KINDS) {
      const before = previous[kind];
      const after = computed[kind];
      if (transitionValueEqual(kind, before, after)) continue;
      const spec = findTransitionSpec(records, kind);
      const activeTrack = entry.tracks.get(kind);
      if (spec && spec.durationMs > 0) {
        let from;
        if (activeTrack) {
          from = cloneTransitionValue(kind, activeValues && activeValues.has(kind)
            ? activeValues.get(kind)
            : sampleTransitionTrack(kind, activeTrack, nowMs).value);
          stats.retargetedCount += 1;
        } else {
          from = cloneTransitionValue(kind, before);
          stats.startedCount += 1;
        }
        entry.tracks.set(kind, {
          property: kind,
          from,
          to: cloneTransitionValue(kind, after),
          startTimeMs: nowMs,
          durationMs: spec.durationMs,
          delayMs: spec.delayMs,
          timingFunction: spec.timingFunction,
        });
      } else {
        if (activeTrack) stats.settledCount += 1;
        entry.tracks.delete(kind);
      }
      previous[kind] = cloneTransitionValue(kind, after);
    }
    let overrides = null;
    for (const [kind, track] of entry.tracks) {
      const sampled = sampleTransitionTrack(kind, track, nowMs);
      if (sampled.settled) {
        entry.tracks.delete(kind);
        stats.settledCount += 1;
        continue;
      }
      if (!overrides) overrides = {};
      overrides[kind] = sampled.value;
    }
    stats.trackCount = entry.tracks.size;
    stats.runningCount = entry.tracks.size > 0 ? 1 : 0;
    stats.overrides = overrides;
    return stats;
  }

  function inspect(node, pseudo) {
    if (!node || typeof node !== 'object') return null;
    const byPseudo = entries.get(node);
    if (!byPseudo) return null;
    const pseudoKey = typeof pseudo === 'string' && pseudo.length > 0 ? pseudo : '';
    const entry = byPseudo.get(pseudoKey);
    if (!entry) return null;
    const computed = {};
    for (const kind of TRANSITION_KINDS) computed[kind] = cloneTransitionValue(kind, entry.computed[kind]);
    const tracks = [];
    for (const kind of TRANSITION_KINDS) {
      const track = entry.tracks.get(kind);
      if (!track) continue;
      tracks.push({
        property: kind,
        from: cloneTransitionValue(kind, track.from),
        to: cloneTransitionValue(kind, track.to),
        startTimeMs: track.startTimeMs,
        durationMs: track.durationMs,
        delayMs: track.delayMs,
        timingFunction: track.timingFunction,
      });
    }
    return { computed, tracks };
  }

  function pruneUnvisited(seen) {
    let seenSet = null;
    if (seen instanceof Set) seenSet = seen;
    else if (seen instanceof Map) seenSet = new Set(seen.keys());
    else if (Array.isArray(seen)) seenSet = new Set(seen);
    else if (seen && typeof seen[Symbol.iterator] === 'function') {
      try {
        seenSet = new Set(seen);
      } catch (_seenError) {
        return 0;
      }
    }
    if (!seenSet) return 0;
    let removed = 0;
    for (const [node, byPseudo] of entries) {
      if (seenSet.has(node)) continue;
      removed += byPseudo.size;
      entries.delete(node);
    }
    return removed;
  }

  function clear() {
    entries.clear();
  }

  return {
    advance,
    inspect,
    pruneUnvisited,
    clear,
    get size() {
      let count = 0;
      for (const byPseudo of entries.values()) count += byPseudo.size;
      return count;
    },
  };
}

/**
 * Production CSS transition registry backed by the unified core animation
 * kernel (`air_anim_*`, CAP_ANIM 0x400) through `anim-kernel-adapter.mjs`.
 * Re-exported for production modules (`air-assembly`); the pure-JS registry
 * above is the test oracle (`createTransitionRegistryOracle`). Options are
 * forwarded to `createAnimTransitionRegistry`; `advance()` resolves the core
 * from `options`/`input.animKernelAdapter`/`resolveAdapter` and fails closed
 * with `ANIM_KERNEL_ADAPTER_CORE_REQUIRED` when no CAP_ANIM core is bound.
 */
export function createTransitionRegistry(options = {}) {
  return createAnimTransitionRegistry(options);
}

/**
 * Pure: normalize one `resolver.getBoxExtras(node)` side record into cloned, defaulted BoxExtras fields
 * (`{ objectFit, objectPosition, clipPath, filter, backdropFilter, fontVariantNumeric, animation, transition, textStroke, transformOrigin }`).
 * Returns null for non-objects. Invalid object-fit values become null; non-array filter chains become [].
 * M240: `resolvedClipPath` / `clipBox` are no longer BoxExtras contract fields and are not emitted here;
 * `mergeBoxExtrasFields` reads the computed clip-geometry channel from explicit style fields / raw extras.
 */
const BACKGROUND_CLIP_KEYWORDS = new Set(['border-box', 'padding-box', 'content-box', 'text']);

export function normalizeBackgroundClip(value) {
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  return BACKGROUND_CLIP_KEYWORDS.has(low) ? low : null;
}

export function normalizeTextFillColor(value) {
  if (value === null || value === undefined) return null;
  const color = normalizeColor4(value, null);
  if (!color) return null;
  return color.slice();
}

export function normalizeBoxExtras(raw, options) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // M172: per-field skip flags for v2 row-owned fields; transforms/background
  // layer ownership is decided per row so an absent v2 row keeps the legacy
  // BoxExtras fallback (assembly clip/backdrop/background recovery relies on it).
  // M184 adds the images-row (objectFit/objectPosition) and textExtras-row
  // (stroke/fill/variant + typography keywords) owned fields.
  const skip = options && options.skipV2OwnedFields && typeof options.skipV2OwnedFields === 'object'
    ? options.skipV2OwnedFields : null;
  const skipClipPath = Boolean(skip && skip.clipPath);
  const skipFilter = Boolean(skip && skip.filter);
  const skipBackdropFilter = Boolean(skip && skip.backdropFilter);
  const skipAnimation = Boolean(skip && skip.animation);
  const skipTransition = Boolean(skip && skip.transition);
  const skipBackgroundLayers = Boolean(skip && skip.backgroundLayers);
  const skipObjectFit = Boolean(skip && skip.objectFit);
  const skipObjectPosition = Boolean(skip && skip.objectPosition);
  const skipFontVariantNumeric = Boolean(skip && skip.fontVariantNumeric);
  const skipTextFillColor = Boolean(skip && skip.textFillColor);
  const skipTextStroke = Boolean(skip && skip.textStroke);
  const objectFitRaw = skipObjectFit
    ? null
    : (raw.objectFit !== undefined ? raw.objectFit : raw.object_fit);
  const objectPositionRaw = skipObjectPosition
    ? null
    : (raw.objectPosition !== undefined ? raw.objectPosition : raw.object_position);
  const fontVariantNumericRaw = skipFontVariantNumeric
    ? null
    : (raw.fontVariantNumeric !== undefined ? raw.fontVariantNumeric : raw.font_variant_numeric);
  const backgroundLayersRaw = skipBackgroundLayers
    ? null
    : (raw.backgroundLayers !== undefined ? raw.backgroundLayers : raw.background_layers);
  const transformOriginRaw = raw.transformOrigin !== undefined ? raw.transformOrigin : raw.transform_origin;
  return {
    objectFit: skipObjectFit ? null : normalizeObjectFit(objectFitRaw),
    objectPosition: skipObjectPosition
      ? null
      : (objectPositionRaw !== undefined && objectPositionRaw !== null ? cloneExtraValue(objectPositionRaw) : null),
    clipPath: !skipClipPath && raw.clipPath && typeof raw.clipPath === 'object' && !Array.isArray(raw.clipPath) ? cloneExtraValue(raw.clipPath) : null,
    filter: skipFilter ? [] : normalizeFilterChain(raw.filter),
    backdropFilter: skipBackdropFilter ? [] : normalizeFilterChain(raw.backdropFilter !== undefined ? raw.backdropFilter : raw.backdrop_filter),
    fontVariantNumeric: skipFontVariantNumeric
      ? null
      : (Array.isArray(fontVariantNumericRaw)
        ? fontVariantNumericRaw.filter((keyword) => typeof keyword === 'string')
        : null),
    animation: !skipAnimation && typeof raw.animation === 'string' ? raw.animation : null,
    transition: !skipTransition && typeof raw.transition === 'string' ? raw.transition : null,
    backgroundLayers: !skipBackgroundLayers && Array.isArray(backgroundLayersRaw) ? cloneExtraValue(backgroundLayersRaw) : null,
    // M791-R2: no `textGradient` key here. The strict contracts validator does not declare a
    // BoxExtras field by that name, so emitting it (cloned or null) breaks strict validation of
    // legitimate normalized output (M775). The clipped-text glyph fill still resolves an explicit
    // record from the raw extras via mergeBoxExtrasFields below; only the normalized record omits it.
    backgroundClip: normalizeBackgroundClip(raw.backgroundClip !== undefined ? raw.backgroundClip : raw.background_clip),
    textFillColor: skipTextFillColor
      ? null
      : normalizeTextFillColor(raw.textFillColor !== undefined ? raw.textFillColor : raw.text_fill_color),
    textStroke: skipTextStroke
      ? null
      : normalizeTextStrokeRecord(raw.textStroke !== undefined ? raw.textStroke : raw.text_stroke),
    // M850: the strict BoxExtras contract declares no textOverflow/textDecoration field,
    // so the normalized record never emits them (like textGradient); mergeBoxExtrasFields
    // reads both raw from extras instead.
    // M712: keep the structured origin token alive through normalization (it used to be dropped here).
    transformOrigin: normalizeTransformOriginRecord(transformOriginRaw),
  };
}

const DEFAULT_OBJECT_FIT = 'fill';
const DEFAULT_OBJECT_POSITION = '50% 50%';

// `getBoxExtras` returns a record whenever any of the eight box-extras longhands applies and always reports
// the resolver default `objectFit: 'fill'` / `objectPosition: '50% 50%'`. Adopt extras object-fit geometry
// only when the record carries a non-default fit declaration so inherited font-variant-numeric, clip-path:
// none or other unrelated extras never flip an undeclared IMG out of its legacy border-box quad.
function extrasDeclaresObjectFit(box) {
  if (!box) return false;
  if (box.objectFit !== null && box.objectFit !== DEFAULT_OBJECT_FIT) return true;
  return box.objectPosition !== null && box.objectPosition !== DEFAULT_OBJECT_POSITION;
}

// Default-only `font-variant-numeric: normal` is the resolver default, not a meaningful declaration.
function meaningfulFontVariantNumeric(value) {
  if (!Array.isArray(value)) return null;
  const keywords = [];
  for (const keyword of value) {
    if (typeof keyword !== 'string') continue;
    const trimmed = keyword.trim();
    if (trimmed !== '') keywords.push(trimmed);
  }
  if (keywords.length === 0) return null;
  if (keywords.length === 1 && keywords[0] === 'normal') return null;
  return keywords;
}

function mergeBoxExtrasFields(explicit, extras, options) {
  const skip = options && options.skipV2OwnedFields && typeof options.skipV2OwnedFields === 'object'
    ? options.skipV2OwnedFields : null;
  const skipClipPath = Boolean(skip && skip.clipPath);
  const skipObjectFit = Boolean(skip && skip.objectFit);
  const skipObjectPosition = Boolean(skip && skip.objectPosition);
  const skipFontVariantNumeric = Boolean(skip && skip.fontVariantNumeric);
  const skipTextStroke = Boolean(skip && skip.textStroke);
  const skipTextFillColor = Boolean(skip && skip.textFillColor);
  const skipFontStyle = Boolean(skip && skip.fontStyle);
  const skipWhiteSpace = Boolean(skip && skip.whiteSpace);
  const skipWordBreak = Boolean(skip && skip.wordBreak);
  const skipOverflowWrap = Boolean(skip && skip.overflowWrap);
  const box = normalizeBoxExtras(extras, options);
  // M184: typography keywords are not part of the normalized BoxExtras record
  // (see normalizeBoxTypographyFields); when all four are owned by a decoded
  // v2 textExtras row the extras object is not touched at all.
  const boxTypography = (skipFontStyle && skipWhiteSpace && skipWordBreak && skipOverflowWrap)
    ? null
    : normalizeBoxTypographyFields(extras);
  let objectFit = !skipObjectFit && explicit.objectFit !== undefined ? explicit.objectFit : null;
  if (!skipObjectFit && objectFit === null && box && box.objectFit !== null && extrasDeclaresObjectFit(box)) objectFit = box.objectFit;
  let positionRaw = skipObjectPosition ? null : explicit.objectPositionRaw;
  if (!skipObjectPosition && (positionRaw === undefined || positionRaw === null) && box && box.objectPosition !== null) positionRaw = box.objectPosition;
  const objectPosition = objectFit !== null && positionRaw !== undefined && positionRaw !== null
    ? cloneExtraValue(positionRaw)
    : null;
  let backdropBlur = Math.max(0, finiteOr(explicit.backdropBlur, 0));
  if (box && box.backdropFilter.length > 0) backdropBlur = backdropBlurFromFilterChain(box.backdropFilter);
  let clipPath = explicit.clipPath !== undefined ? explicit.clipPath : null;
  if (clipPath === null && box && box.clipPath !== null) clipPath = box.clipPath;
  // M745/M240: resolved geometry only rides along with a symbolic clip it covers. It left the
  // BoxExtras contract (computed channel): read the explicit normalized-style fields first, then
  // the raw extras record the runtime clip-resolution provider stamps (cloned like textGradient).
  let resolvedClipPath = explicit.resolvedClipPath !== undefined ? explicit.resolvedClipPath : null;
  if (resolvedClipPath === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      const rawResolved = extras.resolvedClipPath;
      if (rawResolved && typeof rawResolved === 'object' && !Array.isArray(rawResolved)) resolvedClipPath = cloneExtraValue(rawResolved);
    } catch (_resolvedClipError) {
      resolvedClipPath = null;
    }
  }
  let clipBox = explicit.clipBox !== undefined ? explicit.clipBox : null;
  if (clipBox === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      const rawClipBox = extras.clipBox;
      if (rawClipBox && typeof rawClipBox === 'object' && !Array.isArray(rawClipBox)) clipBox = cloneExtraValue(rawClipBox);
    } catch (_clipBoxError) {
      clipBox = null;
    }
  }
  if (!skipClipPath && (clipPath === null || resolvedClipPath === null)) { resolvedClipPath = null; clipBox = null; }
  let filter = explicit.filter !== undefined ? explicit.filter : null;
  if (filter === null && box) filter = box.filter;
  let backdropFilter = explicit.backdropFilter !== undefined ? explicit.backdropFilter : null;
  if (backdropFilter === null && box) backdropFilter = box.backdropFilter;
  let fontVariantNumeric = !skipFontVariantNumeric && explicit.fontVariantNumeric !== undefined ? explicit.fontVariantNumeric : null;
  if (!skipFontVariantNumeric && fontVariantNumeric === null && box) fontVariantNumeric = box.fontVariantNumeric;
  const fontStyle = skipFontStyle
    ? null
    : (explicit.fontStyle !== undefined && explicit.fontStyle !== null
      ? explicit.fontStyle
      : (boxTypography ? boxTypography.fontStyle : null));
  const whiteSpace = skipWhiteSpace
    ? null
    : (explicit.whiteSpace !== undefined && explicit.whiteSpace !== null
      ? explicit.whiteSpace
      : (boxTypography ? boxTypography.whiteSpace : null));
  const wordBreak = skipWordBreak
    ? null
    : (explicit.wordBreak !== undefined && explicit.wordBreak !== null
      ? explicit.wordBreak
      : (boxTypography ? boxTypography.wordBreak : null));
  const overflowWrap = skipOverflowWrap
    ? null
    : (explicit.overflowWrap !== undefined && explicit.overflowWrap !== null
      ? explicit.overflowWrap
      : (boxTypography ? boxTypography.overflowWrap : null));
  const animation = explicit.animation !== undefined && explicit.animation !== null
    ? explicit.animation
    : (box ? box.animation : null);
  const transition = explicit.transition !== undefined && explicit.transition !== null
    ? explicit.transition
    : (box ? box.transition : null);
  let backgroundLayers = explicit.backgroundLayers !== undefined ? explicit.backgroundLayers : null;
  if (backgroundLayers === null && box && Array.isArray(box.backgroundLayers)) backgroundLayers = box.backgroundLayers;
  // M791: the gradient source rides the same explicit > extras merge as backgroundLayers so the clip:text
  // glyph fill can be resolved at the element visit even when the layer list comes from a provider.
  // M791-R2: the extras record is read raw (not via normalizeBoxExtras) because the normalized record
  // no longer carries `textGradient` (undeclared in the strict contracts validator); only plain-object
  // records are accepted, matching explicitBoxFieldsFromStyle.
  let textGradientSource = explicit.textGradient !== undefined ? explicit.textGradient : null;
  if (textGradientSource === null && extras && typeof extras === 'object' && !Array.isArray(extras)
    && extras.textGradient && typeof extras.textGradient === 'object' && !Array.isArray(extras.textGradient)) {
    textGradientSource = cloneExtraValue(extras.textGradient);
  }
  let textStroke = !skipTextStroke && explicit.textStroke !== undefined ? explicit.textStroke : null;
  if (!skipTextStroke && textStroke === null && box && box.textStroke) textStroke = box.textStroke;
  let backgroundClip = explicit.backgroundClip !== undefined ? explicit.backgroundClip : null;
  if (backgroundClip === null && box) backgroundClip = box.backgroundClip;
  let textFillColor = !skipTextFillColor && explicit.textFillColor !== undefined ? explicit.textFillColor : null;
  if (!skipTextFillColor && textFillColor === null && box) textFillColor = box.textFillColor;
  // M712: explicit style origin wins over the extras token; absent both means null (legacy zero slots).
  let transformOrigin = explicit.transformOrigin !== undefined ? explicit.transformOrigin : null;
  if (transformOrigin === null && box) transformOrigin = box.transformOrigin;
  // M850: text-overflow + text-decoration ride the same explicit > extras merge as textGradient:
  // both are read raw from extras (the normalized extras record omits them — no contract slot),
  // and the decoration record is cloned so styles never alias provider records.
  let textOverflow = explicit.textOverflow !== undefined ? explicit.textOverflow : null;
  if (textOverflow === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      textOverflow = textOverflowFromStyleFields(extras);
    } catch (_textOverflowError) {
      textOverflow = null;
    }
  }
  let textDecoration = explicit.textDecoration !== undefined ? explicit.textDecoration : null;
  if (textDecoration === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      const fontSizeHint = explicit.fontSizeHint;
      const hintColor = explicit.colorHint !== undefined ? explicit.colorHint : null;
      textDecoration = textDecorationFromFields(extras, fontSizeHint, explicit.rootFontSizeHint, hintColor);
    } catch (_decorationError) {
      textDecoration = null;
    }
  }
  // M871: `::selection` declaration rides the same explicit > extras merge
  // (read raw from extras — the normalized extras record has no slot for it).
  let selectionStyle = explicit.selectionStyle !== undefined ? explicit.selectionStyle : null;
  if (selectionStyle === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      selectionStyle = selectionStyleFromFields(extras, null);
    } catch (_selectionError) {
      selectionStyle = null;
    }
  }
  // M1474: mix-blend-mode / isolation fields ride the same explicit > extras
  // merge (the packed StyleRecord and strict BoxExtras record have no slot for
  // either; runtime resolves them from the resolver effective map into extras
  // and plain styles may declare them directly). Keywords are normalized to
  // lowercase tokens here; unsupported tokens fail at visit with a typed
  // RenderContractError carrying the node id.
  let mixBlendModeRaw = explicit.mixBlendMode !== undefined ? explicit.mixBlendMode : undefined;
  if (mixBlendModeRaw === undefined && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    mixBlendModeRaw = readKeyedPaintField(extras, MIX_BLEND_STYLE_KEYS);
  }
  let isolationRaw = explicit.isolation !== undefined ? explicit.isolation : undefined;
  if (isolationRaw === undefined && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    isolationRaw = readKeyedPaintField(extras, ISOLATION_STYLE_KEYS);
  }
  return {
    objectFit,
    objectPosition,
    backdropBlur,
    clipPath,
    resolvedClipPath,
    clipBox,
    filter: Array.isArray(filter) ? filter : [],
    backdropFilter: Array.isArray(backdropFilter) ? backdropFilter : [],
    mixBlendMode: normalizeMixBlendModePaint(mixBlendModeRaw),
    isolation: normalizeIsolationPaint(isolationRaw),
    fontVariantNumeric: meaningfulFontVariantNumeric(fontVariantNumeric),
    fontStyle,
    whiteSpace,
    wordBreak,
    overflowWrap,
    animation,
    transition,
    backgroundLayers: Array.isArray(backgroundLayers) ? backgroundLayers : null,
    textGradient: textGradientSource !== null && typeof textGradientSource === 'object' ? textGradientSource : null,
    backgroundClip,
    textFillColor: textFillColor ? textFillColor.slice() : null,
    textStroke: textStroke ? { width: textStroke.width, color: textStroke.color.slice() } : null,
    textOverflow,
    textDecoration: textDecoration ? cloneTextDecoration(textDecoration) : null,
    selectionStyle: selectionStyle ? cloneSelectionStyle(selectionStyle) : null,
    transformOrigin: transformOrigin ? { ...transformOrigin } : null,
  };
}

function explicitBoxFieldsFromStyle(s) {
  const objectPositionRaw = s.objectPosition !== undefined ? s.objectPosition : s.object_position;
  const fontVariantRaw = s.fontVariantNumeric !== undefined ? s.fontVariantNumeric : s.font_variant_numeric;
  return {
    objectFit: normalizeObjectFit(s.objectFit !== undefined ? s.objectFit : s.object_fit),
    objectPositionRaw: objectPositionRaw !== undefined && objectPositionRaw !== null ? cloneExtraValue(objectPositionRaw) : null,
    backdropBlur: Math.max(0, finiteOr(s.backdropBlur, 0)),
    clipPath: s.clipPath && typeof s.clipPath === 'object' && !Array.isArray(s.clipPath) ? cloneExtraValue(s.clipPath) : null,
    resolvedClipPath: s.resolvedClipPath && typeof s.resolvedClipPath === 'object' && !Array.isArray(s.resolvedClipPath) ? cloneExtraValue(s.resolvedClipPath) : null,
    clipBox: s.clipBox && typeof s.clipBox === 'object' && !Array.isArray(s.clipBox) ? cloneExtraValue(s.clipBox) : null,
    filter: Array.isArray(s.filter) ? normalizeFilterChain(s.filter) : null,
    backdropFilter: Array.isArray(s.backdropFilter) ? normalizeFilterChain(s.backdropFilter) : null,
    // M1474: explicit mix-blend-mode / isolation declarations on plain styles
    // (kebab/camel/snake forms); extras records supply them when absent here.
    mixBlendMode: readKeyedPaintField(s, MIX_BLEND_STYLE_KEYS),
    isolation: readKeyedPaintField(s, ISOLATION_STYLE_KEYS),
    fontVariantNumeric: Array.isArray(fontVariantRaw) ? fontVariantRaw.filter((keyword) => typeof keyword === 'string') : null,
    fontStyle: typeof s.fontStyle === 'string' && s.fontStyle.length > 0 ? s.fontStyle : null,
    whiteSpace: normalizeBoxKeyword(s.whiteSpace, WHITE_SPACE_KEYWORD_SET),
    wordBreak: normalizeBoxKeyword(
      s.wordBreak !== undefined ? s.wordBreak : s['word-break'],
      WORD_BREAK_KEYWORD_SET,
    ),
    overflowWrap: normalizeBoxKeyword(
      s.overflowWrap !== undefined
        ? s.overflowWrap
        : (s['overflow-wrap'] !== undefined
          ? s['overflow-wrap']
          : (s.wordWrap !== undefined ? s.wordWrap : s['word-wrap'])),
      OVERFLOW_WRAP_KEYWORD_SET,
    ),
    animation: typeof s.animation === 'string' ? s.animation : null,
    transition: typeof s.transition === 'string' ? s.transition : null,
    backgroundLayers: Array.isArray(s.backgroundLayers) ? cloneExtraValue(s.backgroundLayers) : null,
    textGradient: (s.textGradient && typeof s.textGradient === 'object' && !Array.isArray(s.textGradient)) ? cloneExtraValue(s.textGradient) : null,
    backgroundClip: normalizeBackgroundClip(s.backgroundClip !== undefined ? s.backgroundClip : s.background_clip),
    textFillColor: normalizeTextFillColor(s.textFillColor !== undefined ? s.textFillColor : s.text_fill_color),
    textStroke: normalizeTextStrokeRecord(s.textStroke !== undefined ? s.textStroke : s.text_stroke),
    // M850: explicit text-overflow / text-decoration fields. Lengths resolve against the
    // style font size here; the currentColor token stays null (resolved at paint time).
    textOverflow: textOverflowFromStyleFields(s),
    textDecoration: textDecorationFromFields(
      s,
      Math.max(0, finiteOr(s.fontSize, 16)),
      DEFAULT_ROOT_FONT_SIZE,
      normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR),
    ),
    // M871: explicit `::selection` declaration (selectionStyle record / CSS string);
    // the style's own `color`/`backgroundColor` fields never count here.
    selectionStyle: (() => {
      try {
        return selectionStyleFromFields(s, normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR));
      } catch (_selectionError) {
        return null;
      }
    })(),
    // M712: explicit style origin (all producer forms) wins over the box-extras token in the merge.
    transformOrigin: normalizeTransformOriginRecord(
      s.transformOrigin !== undefined ? s.transformOrigin
        : (s['transform-origin'] !== undefined ? s['transform-origin']
          : (s.transform_origin !== undefined ? s.transform_origin : undefined)),
    ),
  };
}

export function normalizeStyle(raw, sideTables, extras, v2) {
  if (!raw || typeof raw !== 'object') {
    const base = defaultNormalizedStyle();
    if (extras === undefined || extras === null) return base;
    const fields = mergeBoxExtrasFields({
      objectFit: null,
      objectPositionRaw: null,
      backdropBlur: 0,
      clipPath: null,
      resolvedClipPath: null,
      clipBox: null,
      filter: null,
      backdropFilter: null,
      fontVariantNumeric: null,
      animation: null,
      transition: null,
      backgroundLayers: null,
      backgroundClip: null,
      textFillColor: null,
      textStroke: null,
      textOverflow: null,
      textDecoration: null,
      selectionStyle: null,
      transformOrigin: null,
    }, extras);
    return {
      ...base,
      ...fields,
      fontStyle: fields.fontStyle !== null ? fields.fontStyle : base.fontStyle,
      whiteSpace: fields.whiteSpace !== null ? fields.whiteSpace : base.whiteSpace,
      wordBreak: fields.wordBreak !== null ? fields.wordBreak : base.wordBreak,
      overflowWrap: fields.overflowWrap !== null ? fields.overflowWrap : base.overflowWrap,
    };
  }
  if (isStyleRecord(raw)) return normalizeStyleRecord(raw, sideTables, extras, v2);
  const s = raw;
  const borderWidths = normalizeSides4(
    s.borderWidths !== undefined ? s.borderWidths : (s.borderWidth !== undefined ? s.borderWidth : [s.borderWidthTop, s.borderWidthRight, s.borderWidthBottom, s.borderWidthLeft]),
    ZERO4,
  ).map((v) => Math.max(0, v));
  const borderWidth = Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]);
  const borderStyle = s.borderStyle !== undefined
    ? enumFrom(s.borderStyle, BORDER_STYLE_BY_NAME, BORDER_STYLE.NONE)
    : (borderWidth > 0 ? BORDER_STYLE.SOLID : BORDER_STYLE.NONE);
  let transform = null;
  let transformRef = null;
  if (s.transform !== undefined && s.transform !== null) {
    transform = matrixRecordCoeffs(s.transform) ? s.transform : normalizeMatrix(s.transform);
    if (!transform && typeof s.transform === 'number') transformRef = refValue(s.transform);
  }
  if (s.transformRef !== undefined && s.transformRef !== null) {
    transformRef = refValue(s.transformRef);
  }
  const shadowRef = s.shadowRef !== undefined ? refValue(s.shadowRef) : refValue(s.shadow);
  const gradRef = s.gradRef !== undefined
    ? refValue(s.gradRef)
    : (s.gradientRef !== undefined ? refValue(s.gradientRef) : (s.gradient !== undefined ? refValue(s.gradient) : refValue(s.backgroundGradient)));
  const bgImageResId = s.bgImageResId !== undefined
    ? refValue(s.bgImageResId)
    : (s.backgroundImage !== undefined ? refValue(s.backgroundImage) : refValue(s.bgImage));
  const explicitFields = explicitBoxFieldsFromStyle(s);
  explicitFields.fontSizeHint = Math.max(1, finiteOr(s.fontSize, 16));
  explicitFields.rootFontSizeHint = DEFAULT_ROOT_FONT_SIZE;
  explicitFields.colorHint = normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR);
  const boxFields = mergeBoxExtrasFields(explicitFields, extras);
  const fontSize = Math.max(0, finiteOr(s.fontSize, 16));
  const fontFamilyStrId = refValue(s.fontFamilyStrId);
  const sideInfo = fontFamilyStrId !== null ? resolveFontFamilyInfo(sideTables, fontFamilyStrId) : { name: null, list: null, css: null };
  let plainName = null;
  let plainList = null;
  let plainCss = null;
  // Prefer complete family-list fields over the single-name `fontFamily` compat field: pre-normalized
  // styles carry `fontFamily` (first name) together with `fontFamilyList` / `fontFamilyCss`, and a second
  // normalization pass must not truncate the list back to the first family.
  if (Array.isArray(s.fontFamilyList)) {
    const names = s.fontFamilyList.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
    if (names.length > 0) plainList = names;
  }
  if (plainList === null && typeof s.fontFamilyCss === 'string') {
    const names = parseFontFamilyList(s.fontFamilyCss);
    if (names && names.length > 0) plainList = names;
  }
  if (typeof s.fontFamily === 'string') {
    if (plainList === null) {
      const names = parseFontFamilyList(s.fontFamily);
      if (names && names.length > 0) plainList = names;
    }
    if (plainList === null) plainName = parseFontFamilyName(s.fontFamily);
  }
  if (plainList !== null) {
    plainCss = formatFontFamilyList(plainList);
    plainName = plainList[0];
  }
  return {
    bgColor: normalizeColor4(s.bgColor !== undefined ? s.bgColor : (s.backgroundColor !== undefined ? s.backgroundColor : s.background), [0, 0, 0, 0]),
    color: normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR),
    borderColor: normalizeColor4(s.borderColor, [0, 0, 0, 1]),
    borderWidths,
    borderWidth,
    borderStyle,
    radius: normalizeRadius(s.radius !== undefined ? s.radius : s.borderRadius),
    // M992: raw declaration kept for box-relative resolution at paint time;
    // an explicit numeric/array `radius` wins over it (see
    // radiusRawFromStyleFields). Box extras supply it only when the style
    // itself does not declare one.
    radiusRaw: (() => {
      const own = radiusRawFromStyleFields(s);
      return own !== null ? own : radiusRawFromStyleFields(extras);
    })(),
    opacity: clamp01(finiteOr(s.opacity, 1)),
    zIndex: exactInt(s.zIndex, 0),
    display: enumFrom(s.display, DISPLAY_BY_NAME, DISPLAY.BLOCK),
    visibility: enumFrom(s.visibility, VISIBILITY_BY_NAME, VISIBILITY.VISIBLE),
    visibilityExplicit: s.visibility !== undefined && s.visibility !== null,
    overflowX: enumFrom(s.overflowX !== undefined ? s.overflowX : s.overflow, OVERFLOW_BY_NAME, OVERFLOW.VISIBLE),
    overflowY: enumFrom(s.overflowY !== undefined ? s.overflowY : s.overflow, OVERFLOW_BY_NAME, OVERFLOW.VISIBLE),
    transform,
    transformRef,
    shadowRef,
    // M700: static text-shadow layers — explicit style fields win, then a
    // grouped shadow side-table entry; absent/empty both mean [].
    textShadowRef: (() => {
      let fields = [];
      try {
        fields = normalizeTextShadowLayers(
          s.textShadowRef !== undefined ? s.textShadowRef
            : (s.textShadow !== undefined ? s.textShadow : s.textShadows),
        );
      } catch (_e) {
        fields = [];
      }
      if (fields.length === 0) {
        try {
          const grouped = resolveSideRef(sideTables, 'shadow', shadowRef);
          if (grouped && Array.isArray(grouped.textShadow)) {
            fields = normalizeTextShadowLayers(grouped.textShadow);
          }
        } catch (_e) {
          // keep explicit fields ([]) — hostile side tables degrade to none
        }
      }
      return fields;
    })(),
    gradRef: gradRef,
    backgroundLayers: boxFields.backgroundLayers,
    textGradient: boxFields.textGradient,
    bgImageResId,
    objectFit: boxFields.objectFit,
    objectPosition: boxFields.objectPosition,
    backdropBlur: boxFields.backdropBlur,
    flags: exactInt(s.flags, 0),
    fontSize,
    letterSpacing: finiteOr(s.letterSpacing, 0),
    fontFamilyStrId,
    lineHeight: parseLineHeightValue(s.lineHeight, fontSize),
    fontWeight: normalizeFontWeight(s.fontWeight),
    fontStyle: boxFields.fontStyle !== null ? boxFields.fontStyle : 'normal',
    fontFamily: sideInfo.name || plainName,
    fontFamilyList: sideInfo.list || plainList,
    fontFamilyCss: sideInfo.css || plainCss,
    clipPath: boxFields.clipPath,
    resolvedClipPath: boxFields.resolvedClipPath,
    clipBox: boxFields.clipBox,
    filter: boxFields.filter,
    backdropFilter: boxFields.backdropFilter,
    mixBlendMode: boxFields.mixBlendMode,
    isolation: boxFields.isolation,
    fontVariantNumeric: boxFields.fontVariantNumeric,
    animation: boxFields.animation,
    transition: boxFields.transition,
    backgroundClip: boxFields.backgroundClip,
    textFillColor: boxFields.textFillColor,
    textStroke: boxFields.textStroke,
    textOverflow: boxFields.textOverflow,
    textDecoration: boxFields.textDecoration,
    selectionStyle: boxFields.selectionStyle,
    transformOrigin: boxFields.transformOrigin,
    paddingWidths: normalizeSides4(
      s.paddingWidths !== undefined ? s.paddingWidths
        : (s.padding !== undefined ? s.padding : [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft]),
      ZERO4,
    ).map((v) => Math.max(0, v)),
    whiteSpace: boxFields.whiteSpace !== null ? boxFields.whiteSpace : enumKeyName(s.whiteSpace, WHITE_SPACE, 'normal'),
    wordBreak: boxFields.wordBreak !== null ? boxFields.wordBreak : 'normal',
    overflowWrap: boxFields.overflowWrap !== null ? boxFields.overflowWrap : 'normal',
    textAlign: enumKeyName(s.textAlign, TEXT_ALIGN, 'left'),
    textTransform: enumKeyName(s.textTransform, TEXT_TRANSFORM, 'none'),
    ...((s.animationPlayState !== undefined || s['animation-play-state'] !== undefined)
      ? { animationPlayState: s.animationPlayState !== undefined ? s.animationPlayState : s['animation-play-state'] }
      : {}),
    ...((s.animations !== undefined || (s.animationStyle && s.animationStyle.animations !== undefined))
      ? { animations: s.animations !== undefined ? s.animations : s.animationStyle.animations }
      : {}),
    ...((s.transitions !== undefined || (s.transitionStyle && s.transitionStyle.transitions !== undefined))
      ? { transitions: s.transitions !== undefined ? s.transitions : s.transitionStyle.transitions }
      : {}),
    // M747: carry a plain-style creation instant through normalization so the
    // runtime pause tracker can read it off the normalized (effective) style.
    ...((typeof s.animationCreatedAtMs === 'number' || typeof s.animationCreatedAtMs === 'string')
      ? { animationCreatedAtMs: s.animationCreatedAtMs }
      : {}),
    ...((typeof s.createdAtMs === 'number' || typeof s.createdAtMs === 'string')
      ? { createdAtMs: s.createdAtMs }
      : {}),
    ...((typeof s.animationStartAtMs === 'number' || typeof s.animationStartAtMs === 'string')
      ? { animationStartAtMs: s.animationStartAtMs }
      : {}),
  };
}

/** Pure: normalize a viewport descriptor; scroll offsets default to 0 and are subtracted from layout coords. */
export function normalizeViewport(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  return {
    width: Math.max(0, finiteOr(v.width, 0)),
    height: Math.max(0, finiteOr(v.height, 0)),
    scrollX: finiteOr(v.scrollX, 0),
    scrollY: finiteOr(v.scrollY, 0),
    dpr: finiteOr(v.dpr, 1),
  };
}

function resolveSideRef(sideTables, kind, ref) {
  if (ref === undefined || ref === null) return null;
  if (typeof ref === 'object') return ref;
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  if (!sideTables) return null;
  const keys = kind === 'gradient'
    ? ['gradient', 'gradients', 'grad']
    : (kind === 'shadow'
      ? ['shadow', 'shadows']
      : (kind === 'image' ? ['image', 'images', 'bgImage', 'bgImages'] : ['transform', 'transforms']));
  for (const key of keys) {
    const table = sideTables[key];
    if (table === undefined || table === null) continue;
    if (typeof table === 'function') {
      const value = table(ref);
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (Array.isArray(table) || ArrayBuffer.isView(table)) {
      const value = table[ref];
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (typeof table.get === 'function') {
      const value = table.get(ref);
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, ref)) {
      const value = table[ref];
      if (value !== undefined && value !== null) return value;
    }
  }
  return null;
}

function numericHandle(ref) {
  return typeof ref === 'number' && Number.isInteger(ref) && ref >= 0 && ref !== AUX_NONE ? ref : -1;
}

function normalizeShadowLayer(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const out = {
      x: finiteOr(Number(raw[0]), 0),
      y: finiteOr(Number(raw[1]), 0),
      blur: Math.max(0, finiteOr(Number(raw[2]), 0)),
      spread: finiteOr(Number(raw[3]), 0),
      color: normalizeColor4(raw[4], [0, 0, 0, 0.5]),
    };
    if (raw.inset === true) out.inset = true;
    return out;
  }
  const out = {
    x: finiteOr(raw.x !== undefined ? raw.x : raw.offsetX, 0),
    y: finiteOr(raw.y !== undefined ? raw.y : raw.offsetY, 0),
    blur: Math.max(0, finiteOr(raw.blur !== undefined ? raw.blur : raw.blurRadius, 0)),
    spread: finiteOr(raw.spread, 0),
    color: normalizeColor4(raw.color, [0, 0, 0, 0.5]),
  };
  if (raw.inset === true) out.inset = true;
  return out;
}

function normalizeShadowLayers(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const layer of list) {
    const shadow = normalizeShadowLayer(layer);
    if (shadow) out.push(shadow);
  }
  return out;
}

/**
 * Normalize a shadow side-table entry into a list of layers. Accepts:
 *   - a flat numeric tuple `[x, y, blur, spread, color]`;
 *   - an array of layer objects;
 *   - a flat layer object `{ x, y, blur, spread, color }` / `{ offsetX, offsetY, ... }`;
 *   - a grouped entry `{ boxShadow: [layer...], textShadow: [layer...] }`.
 */
function normalizeShadows(raw) {
  return normalizeBoxShadows(raw);
}

// M992: box-shadow layers only. A grouped side-table entry
// (`{ boxShadow, textShadow }` — the resolver interns both lists under ONE
// handle) yields its `boxShadow` half verbatim (empty stays empty); the
// text-shadow half NEVER falls back into a box-shadow result. Ungrouped
// layer lists / flat layers / tuples keep the legacy treatment.
function normalizeBoxShadows(raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (ArrayBuffer.isView(raw)) {
    const single = normalizeShadowLayer(raw);
    return single ? [single] : [];
  }
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw[0] && typeof raw[0] === 'object' && !Array.isArray(raw[0])) {
      return normalizeShadowLayers(raw);
    }
    const single = normalizeShadowLayer(raw);
    return single ? [single] : [];
  }
  if (Array.isArray(raw.boxShadow)) {
    return normalizeShadowLayers(raw.boxShadow);
  }
  if (Array.isArray(raw.textShadow)) {
    return [];
  }
  if (raw.x === undefined && raw.y === undefined && raw.offsetX === undefined && raw.offsetY === undefined
    && raw.blur === undefined && raw.blurRadius === undefined && raw.spread === undefined && raw.color === undefined) {
    return [];
  }
  const single = normalizeShadowLayer(raw);
  return single ? [single] : [];
}

// M992: text-shadow layers only (the mirror of normalizeBoxShadows): a
// grouped entry yields its `textShadow` half; box layers never leak in.
function normalizeTextShadowsGrouped(raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (Array.isArray(raw.textShadow)) {
    return normalizeTextShadowLayers(raw.textShadow);
  }
  if (Array.isArray(raw.boxShadow)) {
    return [];
  }
  return normalizeTextShadowLayers(raw);
}

function readStopOffset(stop) {
  const raw = stop.offset !== undefined && stop.offset !== null
    ? stop.offset
    : (stop.position !== undefined && stop.position !== null
      ? stop.position
      : (stop.pos !== undefined && stop.pos !== null ? stop.pos : null));
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const pct = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(trimmed);
    if (pct) {
      const v = Number(pct[1]) / 100;
      return Number.isFinite(v) ? v : null;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// CSS Images 3 §3.4.1: fill omitted stop positions by even distribution between the nearest
// specified neighbors (first -> 0, last -> 1), then clamp non-decreasing into [0, 1].
function resolveGradientStopOffsets(entries) {
  const n = entries.length;
  if (n === 0) return [];
  const pos = entries.map((e) => e.offset);
  if (n >= 2) {
    if (pos[0] === null || pos[0] === undefined) pos[0] = 0;
    if (pos[n - 1] === null || pos[n - 1] === undefined) pos[n - 1] = 1;
  } else if (pos[0] === null || pos[0] === undefined) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i++) {
    if (pos[i] === null || pos[i] === undefined) continue;
    if (last !== null && pos[i] < last) pos[i] = last;
    last = pos[i];
  }
  let i = 0;
  while (i < n) {
    if (pos[i] !== null && pos[i] !== undefined) {
      i += 1;
      continue;
    }
    const start = i - 1;
    let end = i;
    while (end < n && (pos[end] === null || pos[end] === undefined)) end += 1;
    if (end >= n || start < 0) break;
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k++) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = 0;
  return entries.map((entry, index) => {
    let offset = clamp01(finiteOr(pos[index], 0));
    if (offset < prev) offset = prev;
    prev = offset;
    return { offset, color: entry.color };
  });
}

function normalizeRootFontSize(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_ROOT_FONT_SIZE;
}

function normalizeRepeatTileLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return DEFAULT_GRADIENT_REPEAT_MAX_TILES;
  return Math.min(MAX_GRADIENT_REPEAT_MAX_TILES, Math.max(1, Math.floor(value)));
}

function resolveGradientLengthPx(length, ctx) {
  if (!length || typeof length !== 'object') return null;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return null;
  const unit = typeof length.unit === 'string' ? length.unit.trim().toLowerCase() : 'px';
  let px;
  if (unit === 'px') px = value;
  else if (unit === 'em') px = value * ctx.fontSize;
  else if (unit === 'rem') px = value * ctx.rootFontSize;
  else if (unit === 'vw') px = (value * ctx.viewport.width) / 100;
  else if (unit === 'vh') px = (value * ctx.viewport.height) / 100;
  else return null;
  return Number.isFinite(px) ? px : null;
}

function axisAlignedSinCos(angleDeg) {
  const normalized = normalizeGradientAngle(angleDeg);
  if (normalized <= 1e-6) return [0, 1];
  if (Math.abs(normalized - 90) <= 1e-6) return [1, 0];
  if (Math.abs(normalized - 180) <= 1e-6) return [0, -1];
  if (Math.abs(normalized - 270) <= 1e-6) return [-1, 0];
  const rad = (normalized * Math.PI) / 180;
  return [Math.sin(rad), Math.cos(rad)];
}

function linearGradientLineLength(angleDeg, w, h) {
  const [sin, cos] = axisAlignedSinCos(angleDeg);
  return Math.abs(w * sin) + Math.abs(h * cos);
}

function normalizeGradientAngle(angle) {
  if (typeof angle !== 'number' || !Number.isFinite(angle)) return 180;
  const mod = angle % 360;
  return mod < 0 ? mod + 360 : mod;
}

// Legacy CSS gradient direction strings: modern `to <side>` / corner forms plus the old -webkit bare-side
// (`top` = start at top, going down) and `from <side>` spellings. Returns CSS degrees or null.
function parseGradientDirectionDegrees(text) {
  if (typeof text !== 'string') return null;
  const norm = text.trim().toLowerCase().replace(/\s+/g, ' ');
  const modern = {
    'to top': 0,
    'to right': 90,
    'to bottom': 180,
    'to left': 270,
    'to top right': 45,
    'to right top': 45,
    'to bottom right': 135,
    'to right bottom': 135,
    'to bottom left': 225,
    'to left bottom': 225,
    'to top left': 315,
    'to left top': 315,
  };
  if (Object.prototype.hasOwnProperty.call(modern, norm)) return modern[norm];
  // Legacy syntax names the starting side: gradient runs from that side toward the opposite side.
  const legacy = {
    top: 180,
    'from top': 180,
    bottom: 0,
    'from bottom': 0,
    left: 90,
    'from left': 90,
    right: 270,
    'from right': 270,
    'top left': 135,
    'from top left': 135,
    'left top': 135,
    'from left top': 135,
    'bottom left': 45,
    'from bottom left': 45,
    'left bottom': 45,
    'from left bottom': 45,
    'top right': 225,
    'from top right': 225,
    'right top': 225,
    'from right top': 225,
    'bottom right': 315,
    'from bottom right': 315,
    'right bottom': 315,
    'from right bottom': 315,
  };
  return Object.prototype.hasOwnProperty.call(legacy, norm) ? legacy[norm] : null;
}

function gradientAxisAlignedKind(angle) {
  const normalized = normalizeGradientAngle(angle);
  if (normalized <= 1e-6) return 'y-reverse';
  if (Math.abs(normalized - 90) <= 1e-6) return 'x';
  if (Math.abs(normalized - 180) <= 1e-6) return 'y';
  if (Math.abs(normalized - 270) <= 1e-6) return 'x-reverse';
  return null;
}

// Premultiplied interpolation matching the shader's `mix(toPremul(c0), toPremul(ci), f)`, returned as
// unpremultiplied storage color for a gradient table stop.
function mixGradientStorageColors(c0, c1, f) {
  const a0 = c0[3];
  const a1 = c1[3];
  const a = a0 + (a1 - a0) * f;
  if (a <= 0) return [0, 0, 0, 0];
  const r = (c0[0] * a0 + (c1[0] * a1 - c0[0] * a0) * f) / a;
  const g = (c0[1] * a0 + (c1[1] * a1 - c0[1] * a0) * f) / a;
  const b = (c0[2] * a0 + (c1[2] * a1 - c0[2] * a0) * f) / a;
  return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
}

// M791: gradient fill color for one point of the element-box-relative gradient frame (linear t along the
// gradient line, radial elliptical t from the center). Mirrors the shader's normalized ramp: the point's
// color is evaluated on the authored stops (premultiplied mix) so glyphs baked into the atlas keep the
// element-wide ramp phase instead of a per-glyph one. Repeating ramps wrap with the CSS cycle phase.
function gradientColorAtFramePosition(gradient, geometry, rect, px, py) {
  const stops = gradient.stops;
  if (stops.length === 0) return [0, 0, 0, 0];
  let t;
  if (gradient.kind === 'radial') {
    const geom = geometry || radialGeometryOf(gradient, rect);
    const rx = Math.max(geom.rx, 0.0001);
    const ry = Math.max(geom.ry, 0.0001);
    const cx = rect.x + rect.w / 2 + geom.cx;
    const cy = rect.y + rect.h / 2 + geom.cy;
    t = Math.hypot((px - cx) / rx, (py - cy) / ry);
  } else {
    const [sin, cos] = axisAlignedSinCos(gradient.angle);
    const len = Math.abs(rect.w * sin) + Math.abs(rect.h * cos);
    if (!(len > 0)) return stops[0].color.slice();
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    t = ((px - cx) * sin + (py - cy) * (-cos)) / len + 0.5;
  }
  if (gradient.repeating === true) {
    const pFirst = stops[0].offset;
    const pLast = stops[stops.length - 1].offset;
    const period = pLast - pFirst;
    if (period > 0) {
      let phase = (t - pFirst) % period;
      if (phase < 0) phase += period;
      t = pFirst + phase;
    }
    return gradientColorAt(stops, t);
  }
  const clamped = Math.min(1, Math.max(0, t));
  return gradientColorAt(stops, clamped);
}

function gradientColorAt(stops, pos) {
  if (stops.length === 0) return [0, 0, 0, 0];
  if (pos <= stops[0].offset) return stops[0].color.slice();
  const last = stops[stops.length - 1];
  if (pos >= last.offset) return last.color.slice();
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (pos <= next.offset) {
      const span = next.offset - prev.offset;
      const f = span > 0 ? (pos - prev.offset) / span : 0;
      return mixGradientStorageColors(prev.color, next.color, f);
    }
  }
  return last.color.slice();
}

// Re-maps the visible [0, fraction] portion of a normalized [0, 1] stop list onto [0, 1], adding an
// interpolated endpoint stop and a leading stop at 0 when needed. Used for clipped/remainder gradient quads.
// Two normalized offsets from independent float paths (stop fraction vs tile remainder) count as the
// same position when they agree to a few ulps, so remainder slicing keeps hard-stop pairs on the cut.
function gradientOffsetEpsilon(a, b) {
  return Math.max(Math.abs(a), Math.abs(b), 1) * 1e-12;
}

// Spacing between adjacent float32 values at `v` (gradient-table positions are stored as float32, so a
// double-space nudge below one float32 ulp would round back onto its neighbour).
function float32Spacing(v) {
  const a = Math.abs(v);
  if (!(a > 0) || !Number.isFinite(a)) return 0;
  return Math.pow(2, Math.floor(Math.log2(a)) - 23);
}

function sliceGradientStops(stops, fraction) {
  const out = [];
  for (let i = 0; i < stops.length; i++) {
    const stop = stops[i];
    if (stop.offset < fraction - gradientOffsetEpsilon(stop.offset, fraction)) {
      out.push({ offset: stop.offset / fraction, color: stop.color.slice() });
    } else {
      break;
    }
  }
  const endColor = gradientColorAt(stops, fraction);
  const lastKept = out[out.length - 1];
  if (lastKept && lastKept.offset >= 1 - gradientOffsetEpsilon(lastKept.offset, 1)) {
    out[out.length - 1] = { offset: 1, color: endColor };
  } else {
    out.push({ offset: 1, color: endColor });
  }
  if (out[0].offset > 0) out.unshift({ offset: 0, color: out[0].color.slice() });
  return out;
}

// Position of `pos` inside one repetition cycle, in [0, period): the CSS (§3.3) phase of a line position
// whose cycle starts at `pFirst`. Cycle stops authored at the phase join (the last stop of one cycle and
// the first stop of the next share a position) stay split there instead of leaking across the cut.
function cyclePhasePosition(pos, pFirst, period) {
  let phasePos = (pos - pFirst) % period;
  if (phasePos < 0) phasePos += period;
  return pFirst + phasePos;
}

// Repeating gradients allow stop positions outside [0, 1] (one period may exceed the gradient line and the
// first stop may be negative), so this fills omitted positions with only the §3.4.3 non-decreasing fixup
// and no [0, 1] clamp, unlike resolveGradientStopOffsets.
function fillRepeatingStopPositions(positions) {
  const n = positions.length;
  const pos = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = positions[i];
    pos[i] = typeof p === 'number' && Number.isFinite(p) ? p : null;
  }
  if (n === 0) return pos;
  if (n >= 2) {
    if (pos[0] === null) pos[0] = 0;
    if (pos[n - 1] === null) pos[n - 1] = 1;
  } else if (pos[0] === null) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i++) {
    if (pos[i] === null) continue;
    if (last !== null && pos[i] < last) pos[i] = last;
    last = pos[i];
  }
  let i = 0;
  while (i < n) {
    if (pos[i] !== null) {
      i += 1;
      continue;
    }
    const start = i - 1;
    let end = i;
    while (end < n && pos[end] === null) end += 1;
    if (end >= n || start < 0) {
      const fallback = start >= 0 ? pos[start] : (end < n ? pos[end] : 0);
      for (let k = i; k < n; k++) pos[k] = fallback;
      break;
    }
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k++) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = null;
  for (let k = 0; k < n; k++) {
    let v = pos[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) v = prev === null ? 0 : prev;
    if (prev !== null && v < prev) v = prev;
    pos[k] = v;
    prev = v;
  }
  return pos;
}

// Normalizes one air-style gradient layer into the legacy normalizeGradient descriptor shape plus resolved
// stop fractions, radial geometry and unresolved-length flag. Mirrors normalizeGradient field-for-field so a
// single layer without lengths is byte-compatible with the legacy GRAD_REF item.
function normalizeLayerGradient(raw, ctx) {
  if (!raw || typeof raw !== 'object') return null;
  const kindRaw = raw.kind !== undefined ? raw.kind : (raw.type !== undefined ? raw.type : raw.gradientType);
  const kind = kindRaw === 'radial' ? 'radial' : 'linear';
  const stopsRaw = Array.isArray(raw.stops) ? raw.stops : [];
  if (stopsRaw.length === 0) return null;
  const entries = [];
  let lengthUnresolved = false;
  for (const stop of stopsRaw) {
    let offset = null;
    let length = null;
    let colorRaw = null;
    if (Array.isArray(stop) && stop.length >= 2) {
      const rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
      offset = Number.isFinite(rawOffset) ? rawOffset : null;
      colorRaw = stop[1];
    } else if (stop && typeof stop === 'object') {
      offset = readStopOffset(stop);
      colorRaw = stop.color;
      if (stop.length && typeof stop.length === 'object') length = { value: stop.length.value, unit: stop.length.unit };
    } else {
      continue;
    }
    const color = normalizeColor4(colorRaw, [0, 0, 0, 1]);
    if (length !== null) {
      entries.push({ offset: null, lengthPx: resolveGradientLengthPx(length, ctx), hasLength: true, color });
    } else {
      entries.push({ offset, lengthPx: null, hasLength: false, color });
    }
  }
  if (entries.length === 0) return null;
  const rawAngle = raw.angle !== null ? raw.angle : raw.angleDeg;
  let angle = finiteOr(rawAngle, finiteOr(raw.angleDeg, null));
  if (angle === null) {
    const direction = raw.direction !== undefined ? raw.direction : (raw.from !== undefined ? `from ${raw.from}` : null);
    const parsedDirection = parseGradientDirectionDegrees(direction);
    angle = parsedDirection !== null ? parsedDirection : 180;
  }
  const explicitRadius = typeof raw.radius === 'number' && Number.isFinite(raw.radius) && raw.radius > 0 ? raw.radius : null;
  const descriptor = typeof raw.descriptor === 'string' ? raw.descriptor : null;
  const repeating = raw.repeating === true;
  const gradient = {
    kind,
    stops: [],
    angle,
    descriptor,
    radius: explicitRadius,
    rx: optionalNumber(raw.rx),
    ry: optionalNumber(raw.ry),
    centerX: optionalNumber(raw.centerX !== undefined ? raw.centerX : raw.cx),
    centerY: optionalNumber(raw.centerY !== undefined ? raw.centerY : raw.cy),
    repeating,
  };
  let geometry = null;
  let pxScale = 0;
  let hasUsableScale = false;
  if (kind === 'radial') {
    geometry = radialGeometryOf(gradient, ctx.rect);
    if (geometry.rx > 0 && Number.isFinite(geometry.rx)) {
      pxScale = 1 / geometry.rx;
      hasUsableScale = true;
    }
  } else {
    const lineLength = linearGradientLineLength(angle, ctx.rect.w, ctx.rect.h);
    if (lineLength > 0 && Number.isFinite(lineLength)) {
      pxScale = 1 / lineLength;
      hasUsableScale = true;
    }
  }
  const rawOffsets = [];
  for (const entry of entries) {
    if (entry.hasLength) {
      if (entry.lengthPx === null || !hasUsableScale) {
        lengthUnresolved = true;
        rawOffsets.push(null);
      } else {
        rawOffsets.push(entry.lengthPx * pxScale);
      }
    } else {
      rawOffsets.push(entry.offset);
    }
  }
  if (repeating) {
    const filled = fillRepeatingStopPositions(rawOffsets);
    gradient.stops = filled.map((offset, i) => ({ offset, color: entries[i].color }));
  } else {
    gradient.stops = resolveGradientStopOffsets(rawOffsets.map((offset, i) => ({ offset, color: entries[i].color })));
  }
  return { gradient, geometry, lengthUnresolved };
}

// Slices the repeated stops to the span [lineStart, lineStart+lineFraction] of the gradient line and
// remaps it onto [0, 1] for the tile quad. The ramp repeats every `period` starting at pFirst (CSS Images
// 3 §3.3, in both directions), so a span crossing a cycle boundary keeps the boundary stops and the
// preceding-cycle segment before pFirst. Endpoint colors are evaluated on the full repeated list (span
// start resolves to the right-limit color, span end to the shader color at the cut). Interior cycle joins
// keep authored order (preceding-cycle last stop, then next-cycle first stop), with the trailing authored
// cluster nudged just below the join offset: coincident offsets alone would let the shader's <= walk paint
// the left color at the join, and float sorting can flip a join pair whose endpoints differ by an ulp.
function sliceCycleWindow(stops, pFirst, period, lineStart, lineFraction) {
  const pLast = pFirst + period;
  const endLine = lineStart + lineFraction;
  // Generate the repeated cycles (in line units) that can touch the span, plus one cycle of margin on
  // each side for endpoint interpolation. Callers keep lineFraction <= period (tiles) or period >= 1
  // (clipped), so the generated list stays O(stops). Stops accumulate in authored cycle order (cycles in
  // increasing order, stops in authored order), never float-sorted: a join pair computed via independent
  // float paths (a px-length conversion vs a cycle shift) can differ by an ulp, and sorting would then
  // emit the next cycle's first stop before the preceding cycle's last stop, poisoning both segments.
  const kMin = Math.floor((lineStart - pLast) / period) - 1;
  const kMax = Math.ceil((endLine - pFirst) / period) + 1;
  const cycleStops = [];
  for (let k = kMin; k <= kMax; k++) {
    const shift = k * period;
    for (let s = 0; s < stops.length; s++) {
      cycleStops.push({ offset: stops[s].offset + shift, color: stops[s].color, cycle: k, stopIndex: s });
    }
  }
  const start = lineStart;
  const fraction = lineFraction;
  const endOffset = endLine;
  // Snap the span ends onto nearby stops within ulp tolerance so a hard-stop pair sitting on the cut is
  // consumed once (as the endpoint) instead of leaking a next-cycle stop into the span.
  const snapToStop = (pos) => {
    for (const stop of cycleStops) {
      if (Math.abs(stop.offset - pos) <= gradientOffsetEpsilon(stop.offset, pos)) return stop.offset;
    }
    return pos;
  };
  const snappedStart = snapToStop(start);
  const snappedEnd = snapToStop(endOffset);
  const inWindow = (stop) => stop.offset >= snappedStart - gradientOffsetEpsilon(stop.offset, snappedStart)
    && stop.offset <= snappedEnd + gradientOffsetEpsilon(stop.offset, snappedEnd);
  // Endpoint colors resolve on the authored base stops at the CSS cycle phase, never on the generated
  // list: float sorting can flip a hard-stop pair whose two offsets differ by an ulp (one from a px-length
  // conversion, one from a cycle shift), which as the span-end color would paint a fade to the next
  // segment. The wrap join keeps the adjacent cycle in the phase, so a span starting on the join (its
  // authored position wraps to one period earlier) resolves inside the preceding cycle's last segment.
  const baseColorAtPhase = (pos, atStart) => {
    const phasePos = cyclePhasePosition(pos, pFirst, period);
    const baseStops = stops.map((stop) => ({ offset: stop.offset, color: stop.color }));
    const inCluster = (stop) => Math.abs(stop.offset - phasePos) <= gradientOffsetEpsilon(stop.offset, phasePos);
    const cluster = baseStops.filter(inCluster);
    if (cluster.length > 0) {
      // A cut landing on a cycle join sits between the preceding cycle's last stop and this cycle's
      // first stop, which share the position but not the color: the span start takes the right limit
      // (this cycle's first stop), the span end the left limit (preceding cycle's last stop). The join
      // phase-wraps to either pFirst or pFirst + period depending on float rounding, so test both.
      const atJoin = Math.abs(phasePos - pFirst) <= gradientOffsetEpsilon(phasePos, pFirst)
        || Math.abs(phasePos - (pFirst + period)) <= gradientOffsetEpsilon(phasePos, pFirst + period);
      if (atJoin) {
        return atStart
          ? [{ offset: phasePos, color: baseStops[0].color }]
          : [{ offset: phasePos, color: baseStops[baseStops.length - 1].color }];
      }
      return cluster;
    }
    // No base stop within an ulp here: field a one-stop cluster at the CSS color clamped to this cycle.
    // phasePos only leaves [pFirst, pFirst+period] at the join, where the clamp yields the base ends.
    const clamped = Math.min(pFirst + period, Math.max(pFirst, phasePos));
    return [{ offset: phasePos, color: gradientColorAt(baseStops, clamped) }];
  };
  const startCluster = baseColorAtPhase(start, true);
  const endCluster = baseColorAtPhase(endOffset, false);
  // Start color is the right limit (cluster's last authored stop; the join case is already a single
  // this-cycle-first stop), end color the left limit (cluster's first authored stop).
  const out = [{ offset: 0, color: startCluster[startCluster.length - 1].color.slice() }];
  for (let i = 0; i < cycleStops.length; i++) {
    const stop = cycleStops[i];
    if (!inWindow(stop)) continue;
    const local = (stop.offset - start) / fraction;
    if (local <= gradientOffsetEpsilon(local, 0) || local >= 1 - gradientOffsetEpsilon(local, 1)) continue;
    out.push({ offset: local, color: stop.color.slice() });
    // Interior cycle join: this stop opens cycle k+1 at (within an ulp of) the preceding cycle's last
    // authored cluster position. Collapse the pair onto this stop's offset for the following segment, but
    // shift the trailing preceding-cycle cluster just below the join (by more than a float32 ulp, since
    // gradient-table positions are stored as float32): at the join itself the shader's <= walk must land
    // on this stop's color (the CSS right limit), and coincident or ulp-split offsets instead paint the
    // preceding segment's end color across the whole following segment. Only a float32-ulp sliver on each
    // side of the join shifts color.
    const prev = cycleStops[i - 1];
    const isJoinStart = stop.stopIndex === 0
      && prev !== undefined
      && prev.stopIndex === stops.length - 1
      && prev.cycle === stop.cycle - 1
      && Math.abs(stop.offset - prev.offset) <= gradientOffsetEpsilon(stop.offset, prev.offset);
    if (isJoinStart) {
      const stepLocal = Math.max(
        float32Spacing(stop.offset) * 4,
        gradientOffsetEpsilon(stop.offset, prev.offset) * 2,
      ) / fraction;
      for (let j = out.length - 2; j >= 1 && local - out[j].offset <= gradientOffsetEpsilon(local, out[j].offset); j--) {
        out[j] = { offset: out[j].offset - stepLocal, color: out[j].color };
      }
    }
  }
  out.push({ offset: 1, color: endCluster[0].color.slice() });
  return out;
}

// Splits the box into consecutive period-sized gradient quads along the gradient line start edge, phased by
// `phasePx` (the first stop position): the first tile is the partial preceding-cycle head [0, phasePx) when
// the phase is positive, and each later tile carries its cycle-relative slice. Returns null when the tile
// count would exceed `maxTiles` (or geometry is degenerate) without allocating them.
function planRepeatingGradientTiles(axis, rect, periodPx, phasePx, maxTiles) {
  if (!(periodPx > 0) || !Number.isFinite(periodPx)) return null;
  const alongY = axis === 'y' || axis === 'y-reverse';
  const axisSize = alongY ? rect.h : rect.w;
  if (!(axisSize > 0) || !Number.isFinite(axisSize)) return null;
  const phase = Number.isFinite(phasePx) ? phasePx : 0;
  const tol = Math.max(axisSize, periodPx) * 1e-12;
  // Head is the first-stop phase inside its own cycle: a phase past one period (or past the whole axis)
  // does not make the head a full period; the following tiles then slice their CSS span directly, so
  // they stay painted correctly even when no tile starts cycle-aligned.
  let head = 0;
  if (phase > tol) {
    const phaseInCycle = phase % periodPx;
    if (phaseInCycle > tol && phaseInCycle < periodPx - tol) head = phaseInCycle;
    else if (phaseInCycle >= periodPx - tol) head = Math.min(periodPx, axisSize);
  }
  const tiles = [];
  if (head > 0) {
    if (axisSize <= head + tol) {
      tiles.push(makeRepeatingTileRect(axis, rect, 0, axisSize, -1));
      return tiles.length > maxTiles ? null : tiles;
    }
    tiles.push(makeRepeatingTileRect(axis, rect, 0, head, -1));
  }
  const remaining = axisSize - head;
  let full = Math.floor(remaining / periodPx + 1e-9);
  let remainder = remaining - full * periodPx;
  if (remainder <= tol || remainder <= periodPx * 1e-12) remainder = 0;
  else if (remainder > periodPx) remainder = periodPx;
  if (full < 0) full = 0;
  const total = tiles.length + full + (remainder > 0 ? 1 : 0);
  if (total < 1 || total > maxTiles) return null;
  for (let i = 0; i < full; i++) {
    tiles.push(makeRepeatingTileRect(axis, rect, head + i * periodPx, periodPx, 1));
  }
  if (remainder > 0) {
    tiles.push(makeRepeatingTileRect(axis, rect, head + full * periodPx, remainder, remainder / periodPx));
  }
  return tiles;
}

// Distance of a tile's gradient-line-start edge from the box's start edge (0 for the first tile), used to
// phase cycle-relative tile slices without recomputing tile positions.
function tilePlanStartPx(axis, rect, tile) {
  if (axis === 'y') return tile.rect.y - rect.y;
  if (axis === 'y-reverse') return rect.y + rect.h - tile.rect.y - tile.rect.h;
  if (axis === 'x') return tile.rect.x - rect.x;
  return rect.x + rect.w - tile.rect.x - tile.rect.w;
}

function makeRepeatingTileRect(axis, rect, offset, extent, fraction) {
  const x = rect.x;
  const y = rect.y;
  const w = rect.w;
  const h = rect.h;
  let tile;
  if (axis === 'y') {
    tile = { x, y: y + offset, w, h: extent };
  } else if (axis === 'y-reverse') {
    tile = { x, y: y + h - offset - extent, w, h: extent };
  } else if (axis === 'x') {
    tile = { x: x + offset, y, w: extent, h };
  } else {
    tile = { x: x + w - offset - extent, y, w: extent, h };
  }
  return { rect: tile, fraction };
}

function optionalNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeGradient(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kindRaw = raw.kind !== undefined ? raw.kind : raw.type;
  const kind = kindRaw === 'radial' ? 'radial' : 'linear';
  const stopsRaw = Array.isArray(raw.stops) ? raw.stops : [];
  const entries = [];
  for (const stop of stopsRaw) {
    if (Array.isArray(stop) && stop.length >= 2) {
      const rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
      entries.push({ offset: Number.isFinite(rawOffset) ? rawOffset : null, color: normalizeColor4(stop[1], [0, 0, 0, 1]) });
    } else if (stop && typeof stop === 'object') {
      entries.push({ offset: readStopOffset(stop), color: normalizeColor4(stop.color, [0, 0, 0, 1]) });
    }
  }
  const stops = resolveGradientStopOffsets(entries);
  if (stops.length === 0) return null;
  const explicitRadius = typeof raw.radius === 'number' && Number.isFinite(raw.radius) && raw.radius > 0 ? raw.radius : null;
  return {
    kind,
    stops,
    angle: finiteOr(raw.angle !== null ? raw.angle : raw.angleDeg, finiteOr(raw.angleDeg, 180)),
    descriptor: typeof raw.descriptor === 'string' ? raw.descriptor : null,
    radius: explicitRadius,
    rx: optionalNumber(raw.rx),
    ry: optionalNumber(raw.ry),
    centerX: optionalNumber(raw.centerX !== undefined ? raw.centerX : raw.cx),
    centerY: optionalNumber(raw.centerY !== undefined ? raw.centerY : raw.cy),
    repeating: raw.repeating === true,
  };
}

// Parses a radial size/position length token (`50px`, `25%`, bare `0`); returns null for keywords/other units.
function parseRadialLength(token) {
  if (typeof token !== 'string') return null;
  const t = token.trim().toLowerCase();
  if (!t) return null;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return { value, percent: match[2] === '%' };
}

function radialAxisOffset(edge, offsetPx, size) {
  if (edge === 'right' || edge === 'bottom') return size / 2 - offsetPx;
  return offsetPx - size / 2;
}

// CSS Images 3 <position> for the `at ...` part: 1-4 tokens combining edge keywords, `center`, lengths and
// percentages, including the 4-token `<edge> <offset> <edge> <offset>` form (right/bottom measured from the far edge).
function parseRadialPosition(parts, w, h) {
  let horizontal = null;
  let vertical = null;
  let index = 0;
  const setHorizontal = (edge, spec) => {
    if (horizontal === null) horizontal = { edge, value: spec ? spec.value : 0, percent: spec ? spec.percent : false };
  };
  const setVertical = (edge, spec) => {
    if (vertical === null) vertical = { edge, value: spec ? spec.value : 0, percent: spec ? spec.percent : false };
  };
  const takeOffset = (edgeIndex) => {
    if (edgeIndex + 1 >= parts.length) return { spec: null, next: edgeIndex + 1 };
    const spec = parseRadialLength(parts[edgeIndex + 1]);
    if (!spec) return { spec: null, next: edgeIndex + 1 };
    return { spec, next: edgeIndex + 2 };
  };
  while (index < parts.length) {
    const token = parts[index];
    if (token === 'center') {
      index += 1;
      continue;
    }
    if (token === 'left' || token === 'right') {
      const took = takeOffset(index);
      setHorizontal(token, took.spec);
      index = took.next;
      continue;
    }
    if (token === 'top' || token === 'bottom') {
      const took = takeOffset(index);
      setVertical(token, took.spec);
      index = took.next;
      continue;
    }
    const spec = parseRadialLength(token);
    if (spec) {
      if (vertical === null && (horizontal !== null || index > 0)) setVertical('top', spec);
      else if (horizontal === null) setHorizontal('left', spec);
      else if (vertical === null) setVertical('top', spec);
    }
    index += 1;
  }
  let cx = 0;
  let cy = 0;
  if (horizontal) {
    const offsetPx = horizontal.percent ? (horizontal.value / 100) * w : horizontal.value;
    cx = radialAxisOffset(horizontal.edge, offsetPx, w);
  }
  if (vertical) {
    const offsetPx = vertical.percent ? (vertical.value / 100) * h : vertical.value;
    cy = radialAxisOffset(vertical.edge, offsetPx, h);
  }
  return { cx, cy };
}

// CSS Images 3 radial ending-shape geometry. Returns center offset from box center and ellipse radii (CSS px).
function radialGeometryOf(gradient, rect) {
  const w = Math.max(0, finiteOr(rect && rect.w, 0));
  const h = Math.max(0, finiteOr(rect && rect.h, 0));
  let centerX = gradient.centerX;
  let centerY = gradient.centerY;
  let shape = 'ellipse';
  let extent = 'farthest-corner';
  let descriptorRx = null;
  let descriptorRy = null;
  const descriptor = typeof gradient.descriptor === 'string' ? gradient.descriptor.trim().toLowerCase() : '';
  if (descriptor) {
    const atIndex = descriptor.search(/\bat\b/);
    const shapePart = atIndex >= 0 ? descriptor.slice(0, atIndex).trim() : descriptor;
    const positionPart = atIndex >= 0 ? descriptor.slice(atIndex + 2).trim() : '';
    const sizes = [];
    for (const tok of shapePart.split(/\s+/).filter(Boolean)) {
      if (tok === 'circle' || tok === 'ellipse') shape = tok;
      else if (tok === 'closest-side' || tok === 'farthest-side' || tok === 'closest-corner' || tok === 'farthest-corner') extent = tok;
      else {
        const spec = parseRadialLength(tok);
        if (spec) sizes.push(spec);
      }
    }
    if (sizes.length === 1) {
      const only = sizes[0];
      if (only.percent) {
        descriptorRx = (only.value / 100) * w;
        descriptorRy = (only.value / 100) * h;
      } else {
        descriptorRx = only.value;
        descriptorRy = only.value;
      }
    } else if (sizes.length >= 2) {
      const rxSpec = sizes[0];
      const rySpec = sizes[1];
      descriptorRx = rxSpec.percent ? (rxSpec.value / 100) * w : rxSpec.value;
      descriptorRy = rySpec.percent ? (rySpec.value / 100) * h : rySpec.value;
    }
    if (positionPart) {
      const position = parseRadialPosition(positionPart.split(/\s+/).filter(Boolean), w, h);
      if (centerX === null || centerX === undefined) centerX = position.cx;
      if (centerY === null || centerY === undefined) centerY = position.cy;
    }
  }
  const cx = centerX !== null && centerX !== undefined ? finiteOr(centerX, 0) : 0;
  const cy = centerY !== null && centerY !== undefined ? finiteOr(centerY, 0) : 0;
  const dxLeft = Math.max(0, w / 2 + cx);
  const dxRight = Math.max(0, w / 2 - cx);
  const dyTop = Math.max(0, h / 2 + cy);
  const dyBottom = Math.max(0, h / 2 - cy);
  let rx = gradient.rx;
  let ry = gradient.ry;
  if ((rx === null || rx === undefined) && (ry === null || ry === undefined) && gradient.radius !== null && gradient.radius !== undefined) {
    rx = gradient.radius;
    ry = gradient.radius;
  }
  if (rx === null || rx === undefined) rx = descriptorRx;
  if (ry === null || ry === undefined) ry = descriptorRy;
  if (rx === null || ry === null) {
    let computedX;
    let computedY;
    if (shape === 'circle') {
      let r;
      if (extent === 'closest-side') {
        r = Math.min(dxLeft, dxRight, dyTop, dyBottom);
      } else if (extent === 'farthest-side') {
        r = Math.max(dxLeft, dxRight, dyTop, dyBottom);
      } else {
        const corners = [Math.hypot(dxLeft, dyTop), Math.hypot(dxLeft, dyBottom), Math.hypot(dxRight, dyTop), Math.hypot(dxRight, dyBottom)];
        r = extent === 'closest-corner' ? Math.min.apply(null, corners) : Math.max.apply(null, corners);
      }
      computedX = r;
      computedY = r;
    } else if (extent === 'closest-side') {
      computedX = Math.min(dxLeft, dxRight);
      computedY = Math.min(dyTop, dyBottom);
    } else if (extent === 'farthest-side') {
      computedX = Math.max(dxLeft, dxRight);
      computedY = Math.max(dyTop, dyBottom);
    } else {
      const baseRx = extent === 'closest-corner' ? Math.min(dxLeft, dxRight) : Math.max(dxLeft, dxRight);
      const baseRy = extent === 'closest-corner' ? Math.min(dyTop, dyBottom) : Math.max(dyTop, dyBottom);
      const sRx = baseRx > 0 ? baseRx : 1;
      const sRy = baseRy > 0 ? baseRy : 1;
      const scales = [[dxLeft, dyTop], [dxLeft, dyBottom], [dxRight, dyTop], [dxRight, dyBottom]]
        .map((pair) => Math.hypot(pair[0] / sRx, pair[1] / sRy));
      const k = extent === 'closest-corner' ? Math.min.apply(null, scales) : Math.max.apply(null, scales);
      computedX = baseRx * k;
      computedY = baseRy * k;
    }
    if (rx === null) rx = computedX;
    if (ry === null) ry = computedY;
  }
  return {
    rx: Math.max(finiteOr(rx, 0), 0.0001),
    ry: Math.max(finiteOr(ry, 0), 0.0001),
    cx,
    cy,
  };
}

function gradientStopsKey(stops) {
  const parts = new Array(stops.length);
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    parts[i] = `${s.offset}:${s.color[0]},${s.color[1]},${s.color[2]},${s.color[3]}`;
  }
  return parts.join('|');
}

function nextPowerOfTwo(value) {
  let p = 1;
  const n = Math.max(1, Math.ceil(Number(value) || 1));
  while (p < n && p < 0x40000000) p *= 2;
  return p;
}

// Builds the shader `uGradTable` data texture descriptor: 2 texels (8 floats) per stop, colors unpremultiplied.
// The builder is reusable across frames: `begin()` resets the per-frame stop list while the backing
// Float32Array and returned descriptor object stay stable; `version` increments only when stop data changes.
// `build()` returns null when the frame has no gradient stops so renderers bind their default table.
export function createGradientTableBuilder() {
  let data = null;
  let stopCount = 0;
  let version = 0;
  let frameChanged = false;
  const seen = new Map();
  const descriptor = {
    data: null,
    width: 0,
    height: 1,
    usedTexels: 0,
    texelCount: 0,
    stopCount: 0,
    version: 0,
    texelsPerStop: GRADIENT_TABLE_TEXELS_PER_STOP,
    floatsPerStop: GRADIENT_TABLE_FLOATS_PER_STOP,
  };

  function begin() {
    seen.clear();
    stopCount = 0;
    frameChanged = false;
    return builder;
  }

  function ensureCapacity(neededTexels) {
    if (data === null) {
      data = new Float32Array(nextPowerOfTwo(Math.max(GRADIENT_TABLE_INITIAL_TEXELS, neededTexels)) * 4);
      frameChanged = true;
      return;
    }
    const capacityTexels = data.length / 4;
    if (neededTexels > capacityTexels) {
      const grown = new Float32Array(nextPowerOfTwo(Math.max(neededTexels, capacityTexels * 2)) * 4);
      grown.set(data);
      data = grown;
      frameChanged = true;
    }
  }

  function addStops(stops) {
    const list = Array.isArray(stops) ? stops.slice(0, GRADIENT_TABLE_MAX_STOPS) : [];
    if (list.length === 0) return { stopBase: 0, stopCount: 0 };
    const key = gradientStopsKey(list);
    const cached = seen.get(key);
    if (cached !== undefined) return { stopBase: cached, stopCount: list.length };
    const neededTexels = (stopCount + list.length) * GRADIENT_TABLE_TEXELS_PER_STOP;
    ensureCapacity(neededTexels);
    const stopBase = stopCount;
    for (let j = 0; j < list.length; j++) {
      const base = (stopBase + j) * GRADIENT_TABLE_FLOATS_PER_STOP;
      const color = list[j].color;
      const values = [color[0], color[1], color[2], color[3], list[j].offset, 0, 0, 0];
      for (let k = 0; k < values.length; k++) {
        // Float32Array stores single-precision values; compare against the float32-rounded input so
        // non-binary stop alphas (e.g. 0.8) do not look changed on every identical frame.
        const stored = Math.fround(values[k]);
        if (data[base + k] !== stored) frameChanged = true;
        data[base + k] = stored;
      }
    }
    stopCount += list.length;
    seen.set(key, stopBase);
    return { stopBase, stopCount: list.length };
  }

  function build() {
    if (stopCount === 0) return null;
    if (frameChanged || descriptor.version === 0 || descriptor.data !== data || descriptor.stopCount !== stopCount) {
      version += 1;
    }
    const usedTexels = stopCount * GRADIENT_TABLE_TEXELS_PER_STOP;
    descriptor.data = data;
    descriptor.width = data.length / 4;
    descriptor.height = 1;
    descriptor.usedTexels = usedTexels;
    descriptor.texelCount = usedTexels;
    descriptor.stopCount = stopCount;
    descriptor.version = version;
    return descriptor;
  }

  const builder = { begin, addStops, build };
  return builder;
}

function resolveBackgroundImage(ref, resourceMap, sideTables) {
  if (ref === null || ref === undefined) return null;
  const direct = resolveResource(resourceMap, ref);
  if (direct) return direct;
  if (typeof ref === 'object') return normalizeResource(ref, ref.resourceId !== undefined ? ref.resourceId : (ref.id !== undefined ? ref.id : null));
  const fromTable = resolveSideRef(sideTables, 'image', ref);
  if (fromTable === null || fromTable === undefined) return null;
  if (typeof fromTable === 'string') {
    const mapped = resolveResource(resourceMap, fromTable);
    if (mapped) return mapped;
    return { resourceId: fromTable, textureRef: 0, page: 0, uvRect: null, src: fromTable };
  }
  if (typeof fromTable === 'number' && Number.isFinite(fromTable)) {
    return { resourceId: ref, textureRef: Math.trunc(fromTable), page: Math.trunc(fromTable), uvRect: null, src: null };
  }
  if (typeof fromTable === 'object') {
    const resourceId = fromTable.src !== undefined ? fromTable.src : (fromTable.href !== undefined ? fromTable.href : (fromTable.url !== undefined ? fromTable.url : ref));
    return normalizeResource(fromTable, resourceId);
  }
  return null;
}

function svgTagLowerOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}

// M764: inline <svg> raster emission. A node is an <svg> element when its tag
// resolves to `svg` (duck-typed `_tagLower` wins, then `tagName`/`nodeName`
// lowercase) and it is not an HTML-namespace impersonator: `_svgNamespace ===
// false` or a non-empty non-SVG `namespaceURI` disqualifies it, mirroring the
// air-svg registry's isSvgElement predicate. Pseudo-element visits (`meta`)
// never emit an SVG quad (the origin element keeps its own).
function isSvgNode(node, meta) {
  if (!node || typeof node !== 'object' || meta) return false;
  if (svgTagLowerOf(node) !== 'svg') return false;
  if (node._svgNamespace === false) return false;
  const ns = node.namespaceURI;
  if (typeof ns === 'string' && ns && ns !== SVG_NS) return false;
  return true;
}

function attributeOf(node, name) {
  const attrs = node.attributes;
  if (!attrs) return null;
  if (typeof attrs.get === 'function') {
    const direct = attrs.get(name);
    if (direct !== undefined && direct !== null) return direct;
    const upper = attrs.get(name.toUpperCase());
    if (upper !== undefined && upper !== null) return upper;
    return null;
  }
  if (typeof attrs === 'object') {
    if (attrs[name] !== undefined && attrs[name] !== null) return attrs[name];
    if (attrs[name.toUpperCase()] !== undefined && attrs[name.toUpperCase()] !== null) return attrs[name.toUpperCase()];
  }
  return null;
}

function normalizeResource(raw, key) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const page = Math.trunc(raw);
    return { resourceId: key, textureRef: page, page, uvRect: null, src: typeof key === 'string' ? key : null };
  }
  if (typeof raw === 'string') {
    return { resourceId: key, textureRef: 0, page: 0, uvRect: null, src: raw };
  }
  if (!raw || typeof raw !== 'object') return null;
  const textureRef = raw.textureRef !== undefined ? raw.textureRef : (raw.page !== undefined ? raw.page : (raw.atlasPage !== undefined ? raw.atlasPage : (raw.texPage !== undefined ? raw.texPage : (raw.texture !== undefined ? raw.texture : null))));
  const src = raw.src !== undefined ? raw.src : (raw.href !== undefined ? raw.href : (typeof key === 'string' ? key : null));
  if (textureRef === null && src === null) return null;
  const page = raw.page !== undefined ? exactInt(raw.page, 0) : (typeof textureRef === 'number' ? exactInt(textureRef, 0) : 0);
  return {
    resourceId: key,
    textureRef: textureRef === null ? 0 : textureRef,
    page,
    uvRect: normalizeUv(raw.uvRect !== undefined ? raw.uvRect : (raw.uvs !== undefined ? raw.uvs : raw.uv)),
    src,
    width: finiteOr(raw.width, null),
    height: finiteOr(raw.height, null),
    naturalWidth: finiteOr(raw.naturalWidth, null),
    naturalHeight: finiteOr(raw.naturalHeight, null),
  };
}

function resolveResource(resourceMap, key) {
  if (!resourceMap || key === null || key === undefined) return null;
  if (key && typeof key === 'object') {
    const inner = key.resourceId !== undefined ? key.resourceId : (key.id !== undefined ? key.id : key.res);
    if (inner !== undefined) return resolveResource(resourceMap, inner);
    return normalizeResource(key, inner === undefined ? null : inner);
  }
  let raw;
  if (resourceMap instanceof Map) {
    if (resourceMap.has(key)) raw = resourceMap.get(key);
  } else if (Array.isArray(resourceMap) || ArrayBuffer.isView(resourceMap)) {
    if (typeof key === 'number' && Number.isInteger(key) && key >= 0) raw = resourceMap[key];
    else if (typeof key === 'string' && /^\d+$/.test(key)) raw = resourceMap[Number(key)];
  } else if (typeof resourceMap === 'object') {
    if (Object.prototype.hasOwnProperty.call(resourceMap, key)) raw = resourceMap[key];
    else if (typeof resourceMap.get === 'function') raw = resourceMap.get(key);
    else if (typeof key === 'string' && resourceMap.bySrc && Object.prototype.hasOwnProperty.call(resourceMap.bySrc, key)) raw = resourceMap.bySrc[key];
  }
  if (raw === undefined || raw === null) return null;
  return normalizeResource(raw, key);
}

function intersectRect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}

function rectIntersectsClip(screenRect, clip) {
  if (!clip) return true;
  if (screenRect[2] <= 0 || screenRect[3] <= 0) return false;
  // M710: a degenerate (zero-area) clip is the root-height regression shape —
  // it must not cull descendants that carry real rects. Only a clip that is
  // collapsed on BOTH axes counts as genuinely empty.
  if (clip[2] <= 0 && clip[3] <= 0) return false;
  if (clip[2] <= 0 || clip[3] <= 0) return true;
  return screenRect[0] < clip[0] + clip[2] && screenRect[0] + screenRect[2] > clip[0]
    && screenRect[1] < clip[1] + clip[3] && screenRect[1] + screenRect[3] > clip[1];
}

function toScreenRect(rect, viewport) {
  return [rect.x - viewport.scrollX, rect.y - viewport.scrollY, rect.w, rect.h];
}

// M625: clone a normalized text stroke with its alpha premultiplied by the accumulated
// opacity (mirrors glyph fill opacity scaling); null when absent or fully transparent after scaling.
function scaledStroke(stroke, opacity) {
  if (!stroke || typeof stroke !== 'object') return null;
  const color = Array.isArray(stroke.color) ? stroke.color.slice() : null;
  if (!color || !(stroke.width > 0)) return null;
  color[3] = clamp01(finiteOr(color[3], 1) * opacity);
  if (color[3] <= 0) return null;
  return { width: stroke.width, color };
}

// M700: clone normalized text-shadow layers with each alpha premultiplied by
// the accumulated opacity (mirrors scaledStroke); null when no visible layer
// survives. Input goes through normalizeTextShadowLayers so resolver and
// runtime shapes both work.
function scaledTextShadows(layers, opacity) {
  const normalized = normalizeTextShadowLayers(layers);
  const out = [];
  for (const layer of normalized) {
    const alpha = clamp01(layer.color[3] * opacity);
    if (!(alpha > 0)) continue;
    out.push({ x: layer.x, y: layer.y, blur: layer.blur, color: [layer.color[0], layer.color[1], layer.color[2], alpha] });
  }
  return out.length > 0 ? out : null;
}

const TEXT_PAINT_EPS = 0.01;

// M850/M1439: full layout-box metrics for one node (rect already normalized by getLayoutRect, plus
// the content-width channel, the M740 ellipsis flag and the M740 layout-chosen ellipsisText), read
// from the raw `layoutOf` result. `ellipsisText` is only consulted for ellipsis boxes.
function normalizeLayoutBoxMetrics(raw) {
  const rect = normalizeRect(raw);
  if (!rect) return null;
  let contentW = null;
  let contentX = null;
  let ellipsis = false;
  let ellipsisText = null;
  try {
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
      if (raw.contentW !== undefined) {
        const value = Number(raw.contentW);
        if (Number.isFinite(value) && value >= 0) contentW = value;
      }
      if (raw.contentX !== undefined) {
        const value = Number(raw.contentX);
        if (Number.isFinite(value)) contentX = value;
      }
      ellipsis = raw.ellipsis === true;
      if (ellipsis || typeof raw.ellipsisText === 'string') {
        if (typeof raw.ellipsisText === 'string') {
          ellipsisText = raw.ellipsisText;
        } else if (raw.lines && raw.lines[0] && typeof raw.lines[0].text === 'string') {
          ellipsisText = raw.lines[0].text;
        }
      }
    }
  } catch (_e) {
    contentW = null;
    contentX = null;
    ellipsis = false;
    ellipsisText = null;
  }
  return { rect, contentW, contentX, ellipsis, ellipsisText };
}

// M850/M1439: cut one normalized run's glyphs at a layout-space right edge (the ellipsized layout
// line's content right edge), mirroring M740's fit rule: the painted text is the longest prefix whose
// PEN width plus the U+2026 advance fits the edge. Pen positions come from consecutive glyph cell x
// differences, so the uniform per-glyph cell bearing padding (cell width = advance + 2*padding) never
// counts as advance and the fit matches layout's measured prefix. The trailing quad is the real
// U+2026 glyph resolved by `resolveEllipsis` (atlas UVs/page/color + pen advance measured from a
// synthetic "……" provider probe or from a U+2026 already in the run); when no real glyph is available
// (codePoint-less provider quads) the first cell-overflowing glyph is reused as a legacy UV proxy.
// `ellipsisText` (the layout-chosen M740 ellipsis text) pins the prefix when it is a literal prefix of
// the run. A run already ending in U+2026 keeps its glyphs (never a second ellipsis). When even the
// ellipsis alone does not fit, nothing paints. Untruncated runs pass through by reference.
function truncateRunGlyphs(run, rightEdge, resolveEllipsis, ellipsisText) {
  if (!run || !Array.isArray(run.glyphs) || run.glyphs.length === 0 || !Number.isFinite(rightEdge)) {
    return { run, truncated: false };
  }
  const glyphs = run.glyphs;
  const chars = Array.from(typeof run.text === 'string' ? run.text : '');
  const anchor = glyphs[0].rect.x;
  const penOriginX = run.rect && Number.isFinite(run.rect.x) ? run.rect.x : anchor;
  const penOriginY = run.rect && Number.isFinite(run.rect.y) ? run.rect.y : glyphs[0].rect.y;
  // Pen advance of the first `count` glyphs relative to glyph 0's cell: consecutive cell x
  // differences cancel the uniform cell bearing (penOffsetX = -padding), so this equals the layout
  // pen position. For the full run the last cell edge is the only available estimate.
  const penRight = (count) => {
    if (count <= 0) return 0;
    if (count < glyphs.length) return glyphs[count].rect.x - anchor;
    const last = glyphs[glyphs.length - 1];
    return last.rect.x + last.rect.w - anchor;
  };
  let ellipsisResolved = false;
  let ellipsisInfo = null;
  const getEllipsis = () => {
    if (!ellipsisResolved) {
      ellipsisResolved = true;
      try {
        ellipsisInfo = typeof resolveEllipsis === 'function' ? resolveEllipsis() : null;
      } catch (_ellipsisError) {
        ellipsisInfo = null;
      }
    }
    return ellipsisInfo;
  };
  const ellipsisDescriptor = () => {
    const info = getEllipsis();
    if (!info || typeof info !== 'object') return null;
    let descriptor = null;
    if (info.alreadyPresent === true && info.glyph && info.glyph.rect) {
      const g = info.glyph;
      const index = Number.isInteger(info.index) ? info.index : -1;
      descriptor = {
        uvs: g.uvs,
        textureRef: g.textureRef,
        color: g.color,
        textFillColor: g.textFillColor,
        textStroke: g.textStroke,
        rect: {
          x: g.rect.x - (penOriginX + (index >= 0 ? penRight(index) : 0)),
          y: g.rect.y - penOriginY,
          w: g.rect.w,
          h: g.rect.h,
        },
        advance: info.advance,
      };
    } else if (info.rect && typeof info.rect === 'object') {
      descriptor = info;
    }
    if (!descriptor || !descriptor.rect) return null;
    const uvsOk = Array.isArray(descriptor.uvs) && descriptor.uvs.length === 4
      && descriptor.uvs.every((v) => Number.isFinite(v));
    const pageOk = typeof descriptor.textureRef === 'number' && Number.isFinite(descriptor.textureRef)
      && descriptor.textureRef >= 0;
    const advanceOk = typeof descriptor.advance === 'number' && Number.isFinite(descriptor.advance)
      && descriptor.advance > 0;
    if (!uvsOk || !pageOk || !advanceOk || !(descriptor.rect.w > 0) || !(descriptor.rect.h > 0)) return null;
    return descriptor;
  };

  // Provider already shaped an ellipsized line: keep the run's real glyphs by reference when the
  // U+2026 glyph ends within the edge (text ending in a literal ellipsis that still overflows falls
  // through to normal truncation below).
  if (glyphCodePointOf(glyphs[glyphs.length - 1]) === ELLIPSIS_CODE_POINT) {
    const info = getEllipsis();
    const existingAdvance = info && typeof info.advance === 'number' && Number.isFinite(info.advance) && info.advance > 0
      ? info.advance
      : null;
    if (existingAdvance === null) return { run, truncated: true };
    const penEnd = penOriginX + penRight(glyphs.length - 1) + existingAdvance;
    if (penEnd <= rightEdge + TEXT_PAINT_EPS) return { run, truncated: true };
  }

  // Pen-based overflow: the first glyph whose pen right passes the edge (cell bearing padding is not
  // advance, so a cell that pokes past the edge by its trailing padding does not truncate early).
  let overflowIndex = -1;
  for (let i = 0; i < glyphs.length; i += 1) {
    if (penOriginX + penRight(i + 1) > rightEdge + TEXT_PAINT_EPS) {
      overflowIndex = i;
      break;
    }
  }
  if (overflowIndex < 0) return { run, truncated: false };

  const descriptor = ellipsisDescriptor();
  let ellipsisAdvance = descriptor ? descriptor.advance : 0;
  let legacyGlyph = null;
  if (!descriptor) {
    // Legacy UV proxy when the provider exposes no glyph code points: first glyph whose padded cell
    // passes the edge (the M850 stub-provider contract).
    let legacyIndex = -1;
    for (let i = 0; i < glyphs.length; i += 1) {
      const rect = glyphs[i].rect;
      if (rect.x + rect.w > rightEdge + TEXT_PAINT_EPS) {
        legacyIndex = i;
        break;
      }
    }
    if (legacyIndex < 0) legacyIndex = overflowIndex;
    legacyGlyph = glyphs[legacyIndex] || glyphs[glyphs.length - 1];
    ellipsisAdvance = legacyGlyph.rect.w;
  }
  const fitsWith = (count) => penOriginX + penRight(count) + ellipsisAdvance <= rightEdge + TEXT_PAINT_EPS;
  if (!fitsWith(0)) {
    return { run: { ...run, glyphs: [], text: '', glyphCount: 0 }, truncated: true };
  }
  let prefixCount = 0;
  for (let k = 1; k <= glyphs.length; k += 1) {
    if (!fitsWith(k)) break;
    prefixCount = k;
  }
  // Layout's own ellipsisText (M740) pins the painted prefix when it is a literal prefix of this run.
  if (typeof ellipsisText === 'string' && ellipsisText.length > 0) {
    const layoutChars = Array.from(ellipsisText);
    if (layoutChars[layoutChars.length - 1] === ELLIPSIS_CHAR) {
      const layoutPrefix = layoutChars.slice(0, -1);
      let matches = layoutPrefix.length <= glyphs.length;
      for (let i = 0; matches && i < layoutPrefix.length; i += 1) {
        if (chars[i] !== layoutPrefix[i]) matches = false;
      }
      if (matches && fitsWith(layoutPrefix.length)) prefixCount = layoutPrefix.length;
    }
  }
  const ellipsisX = anchor + penRight(prefixCount);
  let appended;
  if (descriptor) {
    appended = {
      rect: {
        x: ellipsisX,
        y: Number.isFinite(descriptor.rect.y) ? penOriginY + descriptor.rect.y : glyphs[0].rect.y,
        w: descriptor.rect.w,
        h: descriptor.rect.h,
      },
      uvs: descriptor.uvs,
      textureRef: descriptor.textureRef,
      color: descriptor.color,
      textFillColor: descriptor.textFillColor,
      textStroke: descriptor.textStroke,
      textDecoration: undefined,
      codePoint: ELLIPSIS_CODE_POINT,
    };
  } else {
    appended = {
      rect: {
        x: ellipsisX,
        y: legacyGlyph.rect.y,
        w: legacyGlyph.rect.w,
        h: legacyGlyph.rect.h,
      },
      uvs: legacyGlyph.uvs,
      textureRef: legacyGlyph.textureRef,
      color: legacyGlyph.color,
      textFillColor: legacyGlyph.textFillColor,
      textStroke: legacyGlyph.textStroke,
      textDecoration: undefined,
    };
  }
  const outGlyphs = [...glyphs.slice(0, prefixCount), appended];
  return {
    run: {
      ...run,
      glyphs: outGlyphs,
      text: chars.slice(0, prefixCount).join('') + ELLIPSIS_CHAR,
      glyphCount: outGlyphs.length,
    },
    truncated: true,
  };
}

// M850: decoration geometry for one run. Returns layout-space bars
// `{ rect: {x,y,w,h}, line, style, thickness }` (blink paints nothing; wavy
// paints a basic zigzag band of alternating half-wavelength bars offset by
// one thickness — wave tessellation is a renderer refinement). The baseline sits at 80% of the
// glyph line height (the runtime metrics ascent/descent split); auto thickness is
// max(1px, 5% of font size) and the auto underline offset is 0.1em below the baseline.
function textDecorationBars(record, glyphs, fontSize) {
  const bars = [];
  if (!record || !Array.isArray(record.lines) || !Array.isArray(glyphs) || glyphs.length === 0) return bars;
  const sizePx = typeof fontSize === 'number' && Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
  const thickness = typeof record.thickness === 'number' && Number.isFinite(record.thickness) && record.thickness > 0
    ? record.thickness
    : Math.max(1, sizePx * 0.05);
  if (!(thickness > 0) || !Number.isFinite(thickness)) return bars;
  const styleName = TEXT_DECORATION_STYLES.includes(record.style) ? record.style : 'solid';
  const offset = typeof record.offset === 'number' && Number.isFinite(record.offset) ? record.offset : null;
  const pushBar = (line, x, y, w) => {
    if (w > 0 && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w)) {
      bars.push({ rect: { x, y, w, h: thickness }, line, style: styleName, thickness });
    }
  };
  for (const line of record.lines) {
    if (line === 'blink') continue;
    const tops = glyphs.map((glyph) => {
      const lineHeight = glyph.rect.h;
      const ascent = lineHeight * 0.8;
      if (line === 'underline') return glyph.rect.y + ascent + (offset !== null ? offset : sizePx * 0.1);
      if (line === 'overline') return Math.max(glyph.rect.y, glyph.rect.y + Math.max(0, (lineHeight - sizePx) / 2) - (offset !== null ? offset : 0));
      // line-through sits at the x-height center; underline offset pushes it down (like underline).
      return Math.max(glyph.rect.y, glyph.rect.y + ascent - sizePx * 0.5 + (offset !== null ? offset : 0));
    });
    if (styleName === 'dotted') {
      glyphs.forEach((glyph, i) => {
        for (let x = glyph.rect.x; x < glyph.rect.x + glyph.rect.w - 1e-9; x += thickness * 2) {
          pushBar(line, x, tops[i], Math.min(thickness, glyph.rect.x + glyph.rect.w - x));
        }
      });
      continue;
    }
    const segments = [];
    glyphs.forEach((glyph, i) => {
      const top = tops[i];
      const seg = segments.length > 0 ? segments[segments.length - 1] : null;
      if (seg && Math.abs(seg.y - top) <= TEXT_PAINT_EPS && Math.abs(seg.h - glyph.rect.h) <= TEXT_PAINT_EPS) {
        seg.x1 = Math.max(seg.x1, glyph.rect.x + glyph.rect.w);
      } else {
        segments.push({ x0: glyph.rect.x, x1: glyph.rect.x + glyph.rect.w, y: top, h: glyph.rect.h });
      }
    });
    for (const seg of segments) {
      const width = seg.x1 - seg.x0;
      if (!(width > 0)) continue;
      if (styleName === 'dashed') {
        const dash = Math.max(thickness * 2, sizePx * 0.35);
        for (let x = seg.x0; x < seg.x1 - 1e-9; x += dash * 2) {
          pushBar(line, x, seg.y, Math.min(dash, seg.x1 - x));
        }
      } else if (styleName === 'double') {
        pushBar(line, seg.x0, seg.y, width);
        pushBar(line, seg.x0, seg.y + thickness * 2, width);
      } else if (styleName === 'wavy') {
        // M871: basic wavy band — per-wavelength segments alternate a small
        // vertical step (thickness) so the BOX bars zigzag around the line
        // axis instead of one flat solid bar. The wavelength scales with the
        // font size (1em), clamped to at least the bar thickness.
        const wavelength = Math.max(sizePx, thickness);
        const half = wavelength / 2;
        let segIndex = 0;
        for (let x = seg.x0; x < seg.x1 - 1e-9; x += half, segIndex += 1) {
          const row = segIndex % 2 === 0 ? seg.y : seg.y + thickness;
          pushBar(line, x, row, Math.min(half, seg.x1 - x));
        }
      } else {
        pushBar(line, seg.x0, seg.y, width);
      }
    }
  }
  return bars;
}

// M850: resolve the decoration record for one paint level. An explicitly carried raw value
// (glyph/run) wins outright (normalizing to null = declared none, no fallback); otherwise
// the style's normalized record, otherwise the inherited ancestor record.
const NONE_DECORATION = Object.freeze({ lines: Object.freeze([]) });

function resolveDecorationForPaint(rawValue, styleRecord, fontSize, rootFontSize, fallbackColor, inheritedRecord) {
  try {
    if (rawValue !== undefined) {
      return normalizeTextDecoration(rawValue, { fontSize, rootFontSize, currentColor: fallbackColor }) || NONE_DECORATION;
    }
    const fromStyle = cloneTextDecoration(styleRecord);
    if (fromStyle) {
      const meta = decorationMetaOf(fromStyle);
      if (!meta || !Array.isArray(meta.originColor)) {
        return withDecorationMeta(fromStyle, { ...(meta || {}), originColor: Array.isArray(fallbackColor) ? fallbackColor.slice(0, 4) : null });
      }
      return fromStyle;
    }
  } catch (_e) {
    return cloneTextDecoration(inheritedRecord);
  }
  return cloneTextDecoration(inheritedRecord);
}

function stylePaddingWidths(style) {
  const widths = style && Array.isArray(style.paddingWidths) ? style.paddingWidths : ZERO4;
  return [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(widths[i]), 0)));
}

// M625/G3: content-box rect of a border-box rect, inset by border + padding. Falls back to the
// border box when the insets would invert the box (defensive against inconsistent layout input).
function contentBoxRect(rect, style) {
  if (!rect) return rect;
  const [borderTop, borderRight, borderBottom, borderLeft] = style.borderWidths || ZERO4;
  const [padTop, padRight, padBottom, padLeft] = stylePaddingWidths(style);
  const insetX = borderLeft + padLeft;
  const insetY = borderTop + padTop;
  const w = rect.w - insetX - (borderRight + padRight);
  const h = rect.h - insetY - (borderBottom + padBottom);
  if (w <= 0 || h <= 0) return rect;
  if (insetX === 0 && insetY === 0) return rect;
  return { x: rect.x + insetX, y: rect.y + insetY, w, h };
}

function subtreeExtentRect(node, getRect) {
  if (!node || typeof node !== 'object') return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const stack = [node];
  let guard = 0;
  while (stack.length > 0 && guard <= 200000) {
    guard += 1;
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    const r = getRect(cur);
    if (r && r.w > 0 && r.h > 0) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    }
    const kids = childrenOf(cur);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  if (!(maxX > minX && maxY > minY)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function contentClipRect(rect, style, parentClip, subtreeExtent) {
  const clips = style.overflowX !== OVERFLOW.VISIBLE || style.overflowY !== OVERFLOW.VISIBLE;
  if (!clips) return parentClip;
  const [top, right, bottom, left] = style.borderWidths;
  let own = {
    x: rect.x + left,
    y: rect.y + top,
    w: Math.max(0, rect.w - left - right),
    h: Math.max(0, rect.h - top - bottom),
  };
  // M710: a degenerate clip (zero width or zero height padding box) must not
  // cull the whole subtree when descendants carry real rects — e.g. a legacy
  // layout snapshot whose root/body height resolved to 0 while fixed
  // descendants span the viewport. Union the clip with the descendant extent
  // so descendants stay paintable; a genuinely empty subtree still culls.
  if ((own.w <= 0 || own.h <= 0) && subtreeExtent && subtreeExtent.w > 0 && subtreeExtent.h > 0) {
    const minX = Math.min(own.x, subtreeExtent.x);
    const minY = Math.min(own.y, subtreeExtent.y);
    const maxX = Math.max(own.x + own.w, subtreeExtent.x + subtreeExtent.w);
    const maxY = Math.max(own.y + own.h, subtreeExtent.y + subtreeExtent.h);
    own = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }
  return parentClip ? intersectRect(own, parentClip) : own;
}

function isTextNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 3) return true;
  return node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE';
}

function nodeIdOf(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}

function childrenOf(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node.childNodes)) return node.childNodes;
  if (Array.isArray(node.children)) return node.children;
  return [];
}

function codePointLength(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

// M850: raw `text-decoration` declaration value carried by a glyph/run record (shorthand
// string, pre-shaped record, or longhand fields ride along on the record itself).
// Returns undefined when the record declares nothing (fall through to the style record).
function textDecorationSourceValue(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  try {
    if (raw.textDecoration !== undefined && raw.textDecoration !== null) return raw.textDecoration;
    if (raw['text-decoration'] !== undefined && raw['text-decoration'] !== null) return raw['text-decoration'];
    if (Array.isArray(raw.lines) && raw.lines.length > 0) return raw;
    if (raw.textDecorationLine !== undefined || raw['text-decoration-line'] !== undefined
      || raw.textDecorationStyle !== undefined || raw['text-decoration-style'] !== undefined
      || raw.textDecorationColor !== undefined || raw['text-decoration-color'] !== undefined
      || raw.textDecorationThickness !== undefined || raw['text-decoration-thickness'] !== undefined
      || raw.textUnderlineOffset !== undefined || raw['text-underline-offset'] !== undefined) {
      return raw;
    }
  } catch (_e) {
    return undefined;
  }
  return undefined;
}

function selectionFlagOf(raw) {
  // M871: carry the declared selected flag onto the normalized glyph so the
  // text paint can split runs into highlight segments; undefined = undeclared.
  // A range-shaped `selection` (array/range record) yields no flag here — it
  // is applied as a run/node range, never as a per-glyph truth.
  return selectionFlagValue(raw);
}

function normalizeGlyph(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let rect = normalizeRect(raw.rect);
  if (!rect) {
    const x = raw.x !== undefined ? raw.x : raw.left;
    const y = raw.y !== undefined ? raw.y : raw.top;
    const w = raw.width !== undefined ? raw.width : raw.w;
    const h = raw.height !== undefined ? raw.height : raw.h;
    rect = normalizeRect([x, y, w, h]);
  }
  if (!rect || rect.w <= 0 || rect.h <= 0) return null;
  // M514 emitGlyphQuads quads expose { u0, v0, u1, v1, pageIndex } (pageIndex non-enumerable) with no `uvs`/`rect`.
  const uvRaw = firstDefinedValue([raw.uvs, raw.glyphUvs, raw.uvRect, raw.uv]);
  let uvs = uvRaw !== null ? normalizeUv(uvRaw) : null;
  if (!uvs && raw.u0 !== undefined) uvs = normalizeUv([raw.u0, raw.v0, raw.u1, raw.v1]);
  const textureRef = firstDefinedValue([raw.textureRef, raw.page, raw.atlasPage, raw.texPage, raw.pageIndex]);
  // M1439: preserve the glyph's code point (M514 quads carry non-enumerable `codePoint`, legacy
  // records may use `cp` / `char` / `charCode`) so paint can recognize a real U+2026 glyph.
  const rawCodePoint = raw.codePoint !== undefined ? raw.codePoint : raw.cp;
  const codePoint = typeof rawCodePoint === 'number' && Number.isFinite(rawCodePoint)
    ? rawCodePoint
    : (typeof rawCodePoint === 'string' && rawCodePoint.length > 0 && Number.isFinite(Number(rawCodePoint))
      ? Number(rawCodePoint)
      : undefined);
  const char = typeof raw.char === 'string' && raw.char.length > 0 ? raw.char : undefined;
  const charCode = typeof raw.charCode === 'number' && Number.isFinite(raw.charCode) ? raw.charCode : undefined;
  return {
    rect,
    uvs,
    textureRef,
    color: normalizeColor4(raw.color, null),
    textFillColor: normalizeTextFillColor(raw.textFillColor),
    textStroke: normalizeTextStrokeRecord(raw.textStroke),
    // M850: raw decoration declaration (shorthand/record/longhand fields), resolved at
    // paint time against the effective font size; undefined = not declared on this glyph.
    textDecoration: textDecorationSourceValue(raw),
    // M871: declared selected flag (undefined when the glyph declares nothing).
    selection: selectionFlagOf(raw),
    ...(codePoint !== undefined ? { codePoint } : null),
    ...(char !== undefined ? { char } : null),
    ...(charCode !== undefined ? { charCode } : null),
  };
}

function boundsOfGlyphs(glyphs) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const g of glyphs) {
    minX = Math.min(minX, g.rect.x);
    minY = Math.min(minY, g.rect.y);
    maxX = Math.max(maxX, g.rect.x + g.rect.w);
    maxY = Math.max(maxY, g.rect.y + g.rect.h);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || maxX <= minX || maxY <= minY) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function looksLikeGlyphEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.text !== undefined || value.glyphs !== undefined || value.runs !== undefined) return false;
  if (value.textContent !== undefined) return false;
  return value.rect !== undefined || value.x !== undefined || value.uvs !== undefined || value.glyphUvs !== undefined
    || value.uv !== undefined || value.u0 !== undefined || value.page !== undefined || value.pageIndex !== undefined;
}

// Converts an M514 `layoutText(options)` result (`{ lines: [{ y, height, glyphs: [{ x, advancePx }] }], rect }`)
// into normalized runs positioned relative to the layout box origin. Only glyphs carrying explicit atlas UVs
// plus a texture page become paintable GLYPH items; visible glyphs without them fail closed.
function glyphCodePointOf(g) {
  if (g.codePoint !== undefined && g.codePoint !== null) return g.codePoint;
  if (typeof g.char === 'string' && g.char.length > 0) return g.char.codePointAt(0);
  return undefined;
}

function isWhitespaceCodePoint(cp) {
  return cp === 9 || cp === 10 || cp === 13 || cp === 32 || cp === 0xa0;
}

function textRunsFromLayoutLines(node, raw, fallbackRect) {
  const lines = raw.lines;
  const originX = fallbackRect ? fallbackRect.x : 0;
  const originY = fallbackRect ? fallbackRect.y : 0;
  const rawRect = raw.rect && typeof raw.rect === 'object' ? raw.rect : null;
  const rawWidth = finiteOr(raw.width, rawRect ? finiteOr(rawRect.width, 0) : 0);
  const rawHeight = finiteOr(raw.height, rawRect ? finiteOr(rawRect.height, 0) : 0);
  const boxWidth = fallbackRect && fallbackRect.w > 0 ? fallbackRect.w : rawWidth;
  const boxHeight = fallbackRect && fallbackRect.h > 0 ? fallbackRect.h : rawHeight;
  const rawPageRef = firstDefinedValue([raw.textureRef, raw.page, raw.atlasPage, raw.texPage, raw.pageIndex]);
  const glyphs = [];
  let unpaintable = 0;
  // M871: collect every line's selection declaration so it survives the
  // flattening into the single returned run: per-glyph flags ride on the
  // normalized glyphs verbatim (see below), while a line-level range is
  // re-based by the number of *surviving* glyphs already flattened (the
  // range indices count paintable glyphs of that line, preceding lines in
  // flattened order) and later lines' ranges are shifted forward likewise.
  const lineRanges = [];
  for (const line of lines) {
    if (!line || typeof line !== 'object' || !Array.isArray(line.glyphs)) continue;
    const lineY = finiteOr(line.y, finiteOr(line.lineTop, 0));
    const lineHeight = Math.max(0, finiteOr(line.height, boxHeight));
    const linePageRef = firstDefinedValue([line.textureRef, line.page, line.atlasPage, line.texPage, line.pageIndex, rawPageRef]);
    const lineSelection = selectionRangeFromValue(line.selectionRange ?? line.selectedRange ?? line.selection);
    const lineBase = glyphs.length;
    let lineSurvivors = 0;
    for (const g of line.glyphs) {
      if (!g || typeof g !== 'object') continue;
      if (g.hidden === true || g.collapsed === true) continue;
      const cp = glyphCodePointOf(g);
      if (cp === 10 || cp === 13) continue;
      const gx = finiteOr(g.x !== undefined ? g.x : g.penX, 0);
      const advance = g.advancePx !== undefined ? g.advancePx : (g.advance !== undefined ? g.advance : g.w);
      const w = finiteOr(advance, 0);
      if (!(w > 0) || !(lineHeight > 0)) continue;
      const explicitUvs = firstDefinedValue([g.uvs, g.glyphUvs, g.uvRect, g.uv])
        ?? (g.u0 !== undefined ? [g.u0, g.v0, g.u1, g.v1] : undefined);
      const pageRef = firstDefinedValue([g.textureRef, g.page, g.atlasPage, g.texPage, g.pageIndex, linePageRef]);
      // M871: carry the glyph's declared selection flag through normalization
      // (scalar flag only — a range-shaped `selection` resolves as the
      // line/run range, never as a whole-glyph/per-glyph truth).
      const glyphFlag = selectionInfoOf(g).flag;
      const normalized = normalizeGlyph({
        rect: [originX + gx, originY + lineY, w, lineHeight],
        uvs: explicitUvs,
        textureRef: pageRef,
        color: g.color,
        ...(cp !== undefined ? { codePoint: cp } : null),
        ...(typeof g.char === 'string' && g.char.length > 0 ? { char: g.char } : null),
        ...(glyphFlag !== undefined ? { selected: glyphFlag } : null),
      });
      if (!normalized) continue;
      const hasUvs = Array.isArray(normalized.uvs) && normalized.uvs.length === 4;
      const hasPage = typeof normalized.textureRef === 'number' && Number.isFinite(normalized.textureRef) && normalized.textureRef >= 0;
      if (hasUvs && hasPage) {
        glyphs.push(normalized);
        lineSurvivors += 1;
      } else if (cp === undefined || !isWhitespaceCodePoint(cp)) {
        unpaintable += 1;
      }
    }
    if (lineSelection) {
      lineRanges.push({
        start: lineBase + lineSelection.start,
        end: lineBase + lineSelection.end,
      });
    }
  }
  if (unpaintable > 0) {
    throw createGlyphsUnavailableError(`${unpaintable} visible text glyph(s) have no explicit atlas UVs/texture page; supply emitGlyphQuads with a glyph atlas or explicit UV/page glyphs`);
  }
  if (glyphs.length === 0) return [];
  const text = typeof raw.visualText === 'string'
    ? raw.visualText
    : (typeof raw.text === 'string' ? raw.text : (typeof node.textContent === 'string' ? node.textContent : ''));
  const bounds = boundsOfGlyphs(glyphs);
  const width = boxWidth > 0 ? boxWidth : (bounds ? bounds.w : 1);
  const height = boxHeight > 0 ? boxHeight : (bounds ? bounds.h : 1);
  const resultSelection = runSelectionFields(raw);
  // M871: a multi-line result has no single run range — carry every line's
  // re-based range so paint can resolve them all against the flattened glyphs.
  // A top-level range still applies as-is; per-glyph flags (any declared)
  // win over all ranges at paint time, mirroring the `runs` path.
  const selectionRanges = lineRanges.length > 0
    ? [...(resultSelection.selectionRange ? [resultSelection.selectionRange] : []), ...lineRanges]
    : null;
  return [{
    text,
    rect: { x: originX, y: originY, w: width, h: height },
    glyphs,
    glyphCount: glyphs.length,
    color: normalizeColor4(raw.color, null),
    textureRef: rawPageRef,
    textFillColor: normalizeTextFillColor(raw.textFillColor),
    textStroke: normalizeTextStrokeRecord(raw.textStroke),
    // M850: raw decoration declaration at the lines-result level.
    textDecoration: textDecorationSourceValue(raw),
    // M871: run-level selection range / flag at the lines-result level.
    ...resultSelection,
    ...(selectionRanges ? { selectionRanges } : null),
  }];
}

// M871: the run-level selection declaration for one raw run record, in the
// normalized shape paint resolves: the parsed range when one is declared
// (via `selectionRange` / `selectedRange` / a range-valued `selection`), else
// the declared scalar `selection` flag. A range `selection` must never be
// re-stamped as a `selection: true` run flag (that would select the whole run).
function runSelectionFields(raw) {
  const info = selectionInfoOf(raw);
  return {
    ...(info.range ? { selectionRange: info.range } : null),
    ...(info.flag !== undefined ? { selection: info.flag } : null),
  };
}

export function normalizeTextRuns(node, raw, fallbackRect) {
  if (raw === null || raw === undefined) return [];
  if (typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.lines)) {
    return textRunsFromLayoutLines(node, raw, fallbackRect);
  }
  let container;
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw.every((entry) => looksLikeGlyphEntry(entry))) {
      container = { runs: [{ glyphs: raw }] };
    } else {
      container = { runs: raw };
    }
  } else if (typeof raw === 'string') {
    container = { runs: [{ text: raw }] };
  } else if (typeof raw === 'object') {
    if (Array.isArray(raw.runs)) container = raw;
    else if (Array.isArray(raw.glyphs)) container = { runs: [raw] };
    else container = { runs: [raw] };
  } else {
    return [];
  }
  const runs = [];
  for (const rawRun of container.runs) {
    let run = rawRun;
    if (typeof rawRun === 'string') run = { text: rawRun };
    if (!run || typeof run !== 'object') continue;
    const glyphs = [];
    if (Array.isArray(run.glyphs)) {
      for (const rawGlyph of run.glyphs) {
        const g = normalizeGlyph(rawGlyph);
        if (g) glyphs.push(g);
      }
    }
    const text = typeof run.text === 'string' ? run.text : (typeof node.textContent === 'string' ? node.textContent : '');
    const rect = normalizeRect(run.rect) || boundsOfGlyphs(glyphs) || fallbackRect;
    if (!rect) continue;
    if (rect.w <= 0 || rect.h <= 0) continue;
    if (!text && glyphs.length === 0) continue;
    let glyphCount;
    if (Number.isInteger(run.glyphCount) && run.glyphCount >= 0) glyphCount = run.glyphCount;
    else if (glyphs.length > 0) glyphCount = glyphs.length;
    else glyphCount = codePointLength(text);
    const textureRef = firstDefinedValue([run.textureRef, run.page, run.atlasPage, run.texPage, run.pageIndex]);
    runs.push({
      text,
      rect,
      glyphs,
      glyphCount,
      color: normalizeColor4(run.color, null),
      textureRef,
      textFillColor: normalizeTextFillColor(run.textFillColor),
      textStroke: normalizeTextStrokeRecord(run.textStroke),
      // M850: raw decoration declaration at the run level (resolved at paint time).
      textDecoration: textDecorationSourceValue(run),
      // M871: run-level selection range / flag (resolved at paint time against
      // the run's glyphs; per-glyph flags win when any glyph declares one).
      // A provider-supplied `selectionRanges` list is re-normalized verbatim.
      ...runSelectionFields(run),
      ...(Array.isArray(run.selectionRanges)
        ? { selectionRanges: run.selectionRanges.map((entry) => selectionRangeFromValue(entry)).filter(Boolean) }
        : null),
    });
  }
  return runs;
}

function classifyChildren(children, getStyle) {
  const negative = [];
  const zero = [];
  const positive = [];
  for (let order = 0; order < children.length; order++) {
    const child = children[order];
    const style = child && typeof child === 'object' ? getStyle(child) : null;
    const z = style && Number.isFinite(style.zIndex) ? style.zIndex : 0;
    const entry = { child, order, z };
    if (z < 0) negative.push(entry);
    else if (z > 0) positive.push(entry);
    else zero.push(entry);
  }
  negative.sort((a, b) => a.z - b.z || a.order - b.order);
  positive.sort((a, b) => a.z - b.z || a.order - b.order);
  const ordered = [];
  for (const e of negative) ordered.push(e.child);
  for (const e of zero) ordered.push(e.child);
  for (const e of positive) ordered.push(e.child);
  return ordered;
}

const PSEUDO_BEFORE = '::before';
const PSEUDO_AFTER = '::after';
const PSEUDO_PAINT_ORDER = Object.freeze([PSEUDO_BEFORE, PSEUDO_AFTER]);
const PSEUDO_NAME_BY_KEY = Object.freeze({ before: PSEUDO_BEFORE, after: PSEUDO_AFTER });
const PSEUDO_DESCRIPTOR_KEYS = new Set([
  'originNode', 'origin', 'pseudo', 'pseudoElement', 'style', 'rawStyle', 'layoutBox', 'box', 'rect',
  'content', 'text', 'order', 'runs', 'textRuns', 'contentRuns', 'glyphs', 'boxExtras', 'clipRect',
  'backgroundLayers', 'styleRecordV2',
]);
const PSEUDO_CONTENT_KEYWORDS = new Set([
  'none', 'normal', 'open-quote', 'close-quote', 'no-open-quote', 'no-close-quote',
]);
const PSEUDO_UNRESOLVABLE_FUNCTION = /\b(?:attr|counters?|url)\s*\(/i;

// Returns `s` with string-literal spans blanked out, so unresolvable CSS content functions are
// detected outside quotes without mistaking literal text such as `"counter(x)"` for a function.
function pseudoContentOutsideQuotes(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < s.length && s[i] !== quote) {
        if (s[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Pure: normalize a pseudo-element selector name to the supported paintable set (`'::before'` / `'::after'`).
 * Accepts `'::before'`, `':before'`, `'before'`, `'::AFTER'` (trimmed, case-insensitive); returns null for
 * any other pseudo-element name or malformed input.
 */
export function normalizePseudoElementName(value) {
  if (value === PSEUDO_BEFORE || value === PSEUDO_AFTER) return value;
  if (typeof value !== 'string') return null;
  let s = value.trim().toLowerCase();
  if (s.startsWith('::')) s = s.slice(2);
  else if (s.startsWith(':')) s = s.slice(1);
  return Object.prototype.hasOwnProperty.call(PSEUDO_NAME_BY_KEY, s) ? PSEUDO_NAME_BY_KEY[s] : null;
}

// Decodes a CSS content value made of one or more adjacent string literals (`"a" "b"` -> 'ab'), handling
// simple and hex escapes; returns null when the text is not a well-formed literal sequence.
function decodeCssContentStrings(text) {
  const s = text.trim();
  if (!s) return null;
  let i = 0;
  let out = '';
  let sawString = false;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    const quote = s[i];
    if (quote !== '"' && quote !== "'") return null;
    sawString = true;
    i += 1;
    let closed = false;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\' && i + 1 < s.length) {
        const next = s[i + 1];
        if (/[0-9a-fA-F]/.test(next)) {
          let j = i + 1;
          let hex = '';
          while (j < s.length && hex.length < 6 && /[0-9a-fA-F]/.test(s[j])) {
            hex += s[j];
            j += 1;
          }
          if (j < s.length && /\s/.test(s[j])) j += 1;
          const codePoint = parseInt(hex, 16);
          out += codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd';
          i = j;
          continue;
        }
        if (next === 'n') out += '\n';
        else if (next === 't') out += '\t';
        else if (next !== '\n') out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        i += 1;
        break;
      }
      out += ch;
      i += 1;
    }
    if (!closed) return null;
  }
  return sawString ? out : null;
}

// Resolves descriptor content/text into the text painted for a pseudo-element. Non-empty `text` wins.
// A CSS string literal sequence is decoded once; keywords and content carrying an unresolvable
// attr()/counter()/url() function outside quotes yield ''. Already-resolved plain text is preserved
// as given (meaningful leading/trailing spaces), so only its emptiness test uses a trimmed copy.
function normalizePseudoContent(content, text) {
  if (typeof text === 'string' && text.length > 0) return text;
  if (typeof content !== 'string') return '';
  const trimmed = content.trim();
  if (!trimmed) return '';
  if (PSEUDO_CONTENT_KEYWORDS.has(trimmed.toLowerCase())) return '';
  if (PSEUDO_UNRESOLVABLE_FUNCTION.test(pseudoContentOutsideQuotes(trimmed))) return '';
  const decoded = decodeCssContentStrings(content);
  return decoded !== null ? decoded : content;
}

function intersectScreenClip(a, b) {
  const x = Math.max(a[0], b[0]);
  const y = Math.max(a[1], b[1]);
  const right = Math.min(a[0] + a[2], b[0] + b[2]);
  const bottom = Math.min(a[1] + a[3], b[1] + b[3]);
  return [x, y, Math.max(0, right - x), Math.max(0, bottom - y)];
}

function isElementLikeNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 1) return true;
  return typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}

function isPseudoOriginKey(value) {
  if (value && typeof value === 'object') return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function normalizePseudoDescriptor(raw, fallbackOrigin, forcedPseudo, sequence) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const originCandidate = raw.originNode !== undefined
    ? raw.originNode
    : (raw.origin !== undefined ? raw.origin : fallbackOrigin);
  if (!isPseudoOriginKey(originCandidate)) return null;
  const pseudoRaw = raw.pseudo !== undefined ? raw.pseudo : (raw.pseudoElement !== undefined ? raw.pseudoElement : forcedPseudo);
  const pseudo = normalizePseudoElementName(pseudoRaw);
  if (pseudo === null) return null;
  const rawStyle = raw.style !== undefined ? raw.style : (raw.rawStyle !== undefined ? raw.rawStyle : null);
  const boxRaw = raw.layoutBox !== undefined ? raw.layoutBox : (raw.box !== undefined ? raw.box : raw.rect);
  const layoutBox = boxRaw === undefined || boxRaw === null ? null : normalizeRect(boxRaw);
  const clipRaw = raw.clipRect;
  const clipRect = clipRaw === undefined || clipRaw === null ? null : normalizeRect(clipRaw);
  let runsRaw = null;
  for (const key of ['runs', 'textRuns', 'contentRuns', 'glyphs']) {
    if (raw[key] !== undefined && raw[key] !== null) {
      runsRaw = raw[key];
      break;
    }
  }
  const order = typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : sequence;
  return {
    originNode: originCandidate,
    pseudo,
    rawStyle: rawStyle && typeof rawStyle === 'object' ? rawStyle : null,
    layoutBox,
    clipRect,
    content: normalizePseudoContent(raw.content, raw.text),
    runsRaw,
    order,
    sequence,
    boxExtras: raw.boxExtras !== undefined ? raw.boxExtras : null,
    backgroundLayers: Array.isArray(raw.backgroundLayers) ? cloneExtraValue(raw.backgroundLayers) : null,
    descriptor: raw,
    styleReady: false,
    normalizedStyle: null,
  };
}

/**
 * Pure: enumerate elements of `root` that resolve a non-null `::before` / `::after` style and synthesize
 * descriptor records for `buildRenderPlan({ pseudoElements })`. See the module header for the callback
 * contract (`getPseudoStyle`, `layoutPseudoBox`, `contentOf`/`getPseudoContent`, `boxExtrasOf`/
 * `getPseudoBoxExtras`), defaults (layoutBox null, content '', sequential order) and engine wiring notes.
 */
export function preparePseudoElements(root, options = {}) {
  if (!root || typeof root !== 'object') throw new TypeError('preparePseudoElements: root is required');
  const opts = options && typeof options === 'object' ? options : {};
  const getPseudoStyle = opts.getPseudoStyle;
  if (typeof getPseudoStyle !== 'function') {
    throw new TypeError('preparePseudoElements: options.getPseudoStyle(node, pseudo) is required');
  }
  const layoutPseudoBox = typeof opts.layoutPseudoBox === 'function' ? opts.layoutPseudoBox : null;
  const contentOf = typeof opts.contentOf === 'function'
    ? opts.contentOf
    : (typeof opts.getPseudoContent === 'function' ? opts.getPseudoContent : null);
  const boxExtrasOf = typeof opts.boxExtrasOf === 'function'
    ? opts.boxExtrasOf
    : (typeof opts.getPseudoBoxExtras === 'function' ? opts.getPseudoBoxExtras : null);
  const descriptors = [];
  let order = 0;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    const kids = childrenOf(node);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    if (!isElementLikeNode(node)) continue;
    for (const pseudo of PSEUDO_PAINT_ORDER) {
      const raw = getPseudoStyle(node, pseudo);
      if (!raw || typeof raw !== 'object') continue;
      let wrapper = null;
      let style = raw;
      if (!isStyleRecord(raw) && Object.prototype.hasOwnProperty.call(raw, 'style')) {
        wrapper = raw;
        style = raw.style;
      }
      if (!style || typeof style !== 'object') continue;
      const holder = wrapper || raw;
      const hasOwn = (key) => Object.prototype.hasOwnProperty.call(holder, key);
      let content;
      if (hasOwn('text') && typeof holder.text === 'string') content = holder.text;
      else if (hasOwn('content') && typeof holder.content === 'string') content = holder.content;
      if (content === undefined && contentOf) {
        const provided = contentOf(node, pseudo, style);
        if (typeof provided === 'string') content = provided;
        else if (provided && typeof provided === 'object') {
          if (typeof provided.text === 'string') content = provided.text;
          else if (typeof provided.content === 'string') content = provided.content;
        }
      }
      if (content === undefined) content = '';
      let layoutBox = null;
      if (hasOwn('layoutBox')) {
        layoutBox = holder.layoutBox === null || holder.layoutBox === undefined ? null : normalizeRect(holder.layoutBox);
      } else if (layoutPseudoBox) {
        layoutBox = normalizeRect(layoutPseudoBox(node, pseudo, style));
      }
      let boxExtras = null;
      if (hasOwn('boxExtras')) boxExtras = holder.boxExtras;
      else if (boxExtrasOf) boxExtras = boxExtrasOf(node, pseudo, style);
      let runs;
      for (const key of ['runs', 'textRuns', 'contentRuns', 'glyphs']) {
        if (hasOwn(key) && holder[key] !== undefined && holder[key] !== null) {
          runs = holder[key];
          break;
        }
      }
      const clipRect = hasOwn('clipRect') && holder.clipRect !== null && holder.clipRect !== undefined
        ? normalizeRect(holder.clipRect)
        : null;
      const descriptor = {
        originNode: node,
        pseudo,
        style,
        layoutBox,
        content,
        order: order++,
      };
      if (boxExtras !== null && boxExtras !== undefined) descriptor.boxExtras = boxExtras;
      if (isStyleRecordV2Words(holder.styleRecordV2)) descriptor.styleRecordV2 = holder.styleRecordV2;
      if (runs !== undefined) descriptor.runs = runs;
      if (clipRect !== null) descriptor.clipRect = clipRect;
      descriptors.push(descriptor);
    }
  }
  return descriptors;
}

function defaultTextRunProvider() {
  return null;
}

// ---------------------------------------------------------------------------
// Animation kernel adapter wiring (core ABI v2 `air_anim_*`, CAP_ANIM 0x400).
// Production animation/transition sampling runs through the unified core via
// `anim-kernel-adapter.mjs`; the pure-JS `sampleAnimatedStyle` and
// `createTransitionRegistryOracle` implementations are kept only as the test
// oracle (parity tests import them from test files). No JS fallback: absent an
// injected core, production sampling is inactive (static plans); an explicitly
// injected core lacking CAP_ANIM fails closed with a typed
// `AnimKernelAdapterError`.
// ---------------------------------------------------------------------------

let defaultAnimKernelAdapter = null;

function normalizeAnimKernelSourceValue(value) {
  if (value === undefined || value === null) return null;
  if (isAnimKernelAdapter(value)) return value;
  return resolveAnimKernelAdapter(value);
}

/**
 * Configure the module-level default animation kernel adapter used by
 * `buildRenderPlan` when the plan input carries no explicit `animKernel` /
 * `animKernelAdapter` / `animCore` / `unifiedCore` source. Accepts an adapter
 * from `createAnimKernelAdapter`, a unified-core binding `{ exports, memory,
 * capabilities }`, a bootstrap result, exports+memory, or wasm bytes; `null`
 * clears it. Validation is fail-closed (CAP_ANIM required).
 */
export function setAnimKernelAdapter(value) {
  if (value === null || value === undefined) {
    defaultAnimKernelAdapter = null;
    return null;
  }
  defaultAnimKernelAdapter = normalizeAnimKernelSourceValue(value);
  return defaultAnimKernelAdapter;
}

/** Current module-level default animation kernel adapter (or null). */
export function getAnimKernelAdapter() {
  return defaultAnimKernelAdapter;
}

/**
 * Pure: build the ordered RenderPlan from the virtual tree. `backdropBlurs` mirrors every
 * `RENDER_KIND.BACKDROP_BLUR` item as `{ nodeId, itemIndex, bounds, rect, radius, blur, opacity }`,
 * where `bounds` is the element screen rect `[x, y, w, h]` (the same value as the item's `rect`/`bounds`)
 * and `blur` is the blur radius in px (the same value as the item's `blur`/`backdropBlur`).
 * @returns {{ items: object[], boxes: object[], textRuns: object[], images: object[], backdropBlurs: object[], backgroundLayers: object[], itemCount: number, texturePages: number[], viewport: object }}
 */
export function buildRenderPlan(input = {}) {
  const { root, styleOf } = input || {};
  if (!root || typeof root !== 'object') throw new TypeError('buildRenderPlan: root is required');
  if (typeof styleOf !== 'function') throw new TypeError('buildRenderPlan: styleOf(node) is required');
  // Core animation kernel wiring (CAP_ANIM 0x400): an explicit plan-input
  // source wins over the module-level default set via `setAnimKernelAdapter`.
  const explicitAnimKernelSource = input.animKernel !== undefined && input.animKernel !== null
    ? input.animKernel
    : (input.animKernelAdapter !== undefined && input.animKernelAdapter !== null
      ? input.animKernelAdapter
      : (input.animCore !== undefined && input.animCore !== null
        ? input.animCore
        : (input.unifiedCore !== undefined && input.unifiedCore !== null ? input.unifiedCore : null)));
  const planAnimKernelAdapter = explicitAnimKernelSource !== null
    ? normalizeAnimKernelSourceValue(explicitAnimKernelSource)
    : defaultAnimKernelAdapter;
  let planAnimSession = null;
  let planAnimSessionTables = null;
  let planAnimSessionKeyframes = null;
  const planAnimUst1Cache = new WeakMap();
  const planAnimKeyframesCache = new Map();
  function disposePlanAnimSession() {
    if (planAnimSession !== null) {
      try {
        planAnimSession.dispose();
      } catch (_animSessionDisposeError) {
        // Kernel handle already released or invalid; nothing left to free.
      }
      planAnimSession = null;
      planAnimSessionTables = null;
      planAnimSessionKeyframes = null;
    }
  }
  try {
  const layoutOf = typeof input.layoutOf === 'function' ? input.layoutOf : () => null;
  const fontGlyphsOf = typeof input.fontGlyphsOf === 'function' ? input.fontGlyphsOf : null;
  const textRunsProvider = typeof input.textRunsProvider === 'function' ? input.textRunsProvider : null;
  const provider = textRunsProvider || fontGlyphsOf || defaultTextRunProvider();
  const sideTables = input.sideTables || null;
  const resourceMap = input.resourceMap || null;
  // M764: node -> registry-key bridge for inline <svg> emission. Accepts a
  // `svgResourceOf(node)` function (returning the registry key string, an
  // entry `{ key }`, or a resource object carrying `src`) or a registry-shaped
  // input (`{ get(node) }` returning the entry). Absent bridge = no svg quads.
  const rawSvgResourceOf = typeof input.svgResourceOf === 'function'
    ? input.svgResourceOf
    : (input.svgRegistry && typeof input.svgRegistry.get === 'function'
      ? (node) => input.svgRegistry.get(node)
      : (typeof input.getSvgResource === 'function'
        ? input.getSvgResource
        : (resourceMap && typeof resourceMap.svgResourceOf === 'function'
          ? resourceMap.svgResourceOf
          : null)));
  const svgKeyMemo = new Map();
  function resolveSvgResourceKey(node) {
    if (rawSvgResourceOf === null || !node || typeof node !== 'object') return null;
    if (svgKeyMemo.has(node)) return svgKeyMemo.get(node);
    let key = null;
    try {
      const out = rawSvgResourceOf(node);
      if (typeof out === 'string' && out !== '') key = out;
      else if (out && typeof out === 'object') {
        if (typeof out.key === 'string' && out.key !== '') key = out.key;
        else if (typeof out.src === 'string' && out.src !== '') key = out.src;
      }
    } catch (_svgBridgeError) {
      key = null;
    }
    svgKeyMemo.set(node, key);
    return key;
  }
  const viewport = normalizeViewport(input.viewport);
  const rootFontSize = normalizeRootFontSize(input.rootFontSize);
  const maxGradientRepeatTiles = normalizeRepeatTileLimit(input.maxGradientRepeatTiles);
  const rawBoxExtrasOf = typeof input.boxExtrasOf === 'function'
    ? input.boxExtrasOf
    : (typeof input.getBoxExtras === 'function' ? input.getBoxExtras : null);
  const rawPseudoBoxExtrasOf = typeof input.pseudoBoxExtrasOf === 'function'
    ? input.pseudoBoxExtrasOf
    : (typeof input.getPseudoBoxExtras === 'function' ? input.getPseudoBoxExtras : null);
  const rawBackgroundLayersOf = typeof input.backgroundLayersOf === 'function'
    ? input.backgroundLayersOf
    : (typeof input.getBackgroundLayers === 'function' ? input.getBackgroundLayers : null);
  const rawPseudoBackgroundLayersOf = typeof input.pseudoBackgroundLayersOf === 'function'
    ? input.pseudoBackgroundLayersOf
    : (typeof input.getPseudoBackgroundLayers === 'function' ? input.getPseudoBackgroundLayers : null);
  const rawStyleRecordV2Of = typeof input.styleRecordV2Of === 'function'
    ? input.styleRecordV2Of
    : (typeof input.getStyleRecordV2 === 'function' ? input.getStyleRecordV2 : null);
  const styleRecordV2TablesInput = input.styleRecordV2SideTables !== undefined
    ? input.styleRecordV2SideTables
    : (input.sideTablesV2 !== undefined ? input.sideTablesV2 : null);
  let planV2Tables = null;
  if (typeof styleRecordV2TablesInput === 'function') {
    try {
      planV2Tables = styleRecordV2TablesInput();
    } catch (_v2TablesError) {
      planV2Tables = null;
    }
  } else if (styleRecordV2TablesInput && typeof styleRecordV2TablesInput === 'object') {
    planV2Tables = styleRecordV2TablesInput;
  }
  if (planV2Tables !== null && typeof planV2Tables !== 'object') planV2Tables = null;
  function styleRecordV2ForNode(node, pseudo, explicitWords) {
    if (!node || typeof node !== 'object') return null;
    let words = explicitWords;
    if (rawStyleRecordV2Of) {
      if (!isStyleRecordV2Words(words)) {
        try {
          words = rawStyleRecordV2Of(node, pseudo === undefined ? null : pseudo);
        } catch (_v2ProviderError) {
          words = null;
        }
      }
      if (!isStyleRecordV2Words(words)) return null;
      return planV2Tables ? { words, tables: planV2Tables } : { words, tables: null };
    }
    if (!isStyleRecordV2Words(words) && !pseudo) {
      try {
        words = node.styleRecordV2;
      } catch (_v2NodeError) {
        words = null;
      }
    }
    if (!isStyleRecordV2Words(words)) return null;
    return planV2Tables ? { words, tables: planV2Tables } : { words, tables: null };
  }
  function styleRecordV2ForTextNode(node) {
    const direct = styleRecordV2ForNode(node, null);
    if (direct) return direct;
    let ownRaw = null;
    try {
      ownRaw = getRawStyle(node);
    } catch (_ownRawError) {
      ownRaw = null;
    }
    if (!ownRaw) return null;
    let parent = node && typeof node === 'object' ? node.parentNode : null;
    let guard = 0;
    while (parent && typeof parent === 'object' && guard < 64) {
      guard += 1;
      let parentRaw = null;
      try {
        parentRaw = getRawStyle(parent);
      } catch (_parentRawError) {
        parentRaw = null;
      }
      if (parentRaw === ownRaw) {
        const parentV2 = styleRecordV2ForNode(parent, null);
        if (parentV2) return parentV2;
      }
      parent = parent.parentNode;
    }
    return null;
  }
  const rawKeyframesLookup = keyframesLookupOf(
    input.keyframesOf !== undefined ? input.keyframesOf : input.getKeyframes,
  );
  const perPlanFramesMemo = new Map();
  const animationKeyframesLookup = rawKeyframesLookup === null ? null : (name) => {
    const key = String(name);
    if (perPlanFramesMemo.has(key)) return perPlanFramesMemo.get(key);
    const value = rawKeyframesLookup(key);
    perPlanFramesMemo.set(key, value);
    return value;
  };
  const animationStopsMemo = new Map();
  const animationTimeMsRaw = input.animationTimeMs !== undefined ? input.animationTimeMs : input.timeMs;
  const animationTimeMs = Number.isFinite(Number(animationTimeMsRaw)) ? Number(animationTimeMsRaw) : null;
  const animationSamplingActive = animationKeyframesLookup !== null && animationTimeMs !== null;
  const animationStartMs = Number.isFinite(Number(input.animationStartMs)) ? Number(input.animationStartMs) : 0;
  const rawAnimationStyleOf = typeof input.animationStyleOf === 'function' ? input.animationStyleOf : null;
  let animationSampleCount = 0;
  let animationRunningSampleCount = 0;
  const animationMetaTrack = input.__trackAnimationMeta !== false;
  function requirePlanAnimSession() {
    if (planAnimSession === null) planAnimSession = planAnimKernelAdapter.createSession();
    return planAnimSession;
  }
  function planAnimUst1WordsFor(tables) {
    if (tables !== null && typeof tables === 'object' && planAnimUst1Cache.has(tables)) {
      return planAnimUst1Cache.get(tables);
    }
    const words = packUst1SideTables(tables);
    if (tables !== null && typeof tables === 'object') planAnimUst1Cache.set(tables, words);
    return words;
  }
  function sampleAnimatedStyleViaCore(v2, originNode, pseudo) {
    if (planAnimKernelAdapter === null) return null;
    const animState = v2RowState({ words: v2.words, tables: v2.tables }, 'animations');
    if (!animState || !animState.available || !animState.row) return null;
    const animStyle = v2AnimationStyleFromRow(animState.row, v2.tables);
    if (!animStyle || animStyle.animations.length === 0) return null;
    const names = animStyle.animations
      .map((record) => (record && typeof record.name === 'string' ? record.name.trim() : ''))
      .filter((name) => name !== '');
    if (names.length === 0) return null;
    const spec = keyframesFromLookup(animationKeyframesLookup, names);
    if (spec.keyframes.length === 0) return null;
    const keyframesSignature = spec.keyframes.map((block) => block.name.toLowerCase()).sort().join('\u0000');
    let keyframesWords = planAnimKeyframesCache.get(keyframesSignature);
    if (keyframesWords === undefined) {
      keyframesWords = encodeKey1Keyframes(spec);
      planAnimKeyframesCache.set(keyframesSignature, keyframesWords);
    }
    const session = requirePlanAnimSession();
    const ust1Words = planAnimUst1WordsFor(v2.tables);
    if (planAnimSessionTables !== ust1Words) {
      session.setSideTables(ust1Words);
      planAnimSessionTables = ust1Words;
    }
    if (planAnimSessionKeyframes !== keyframesWords) {
      session.setKeyframes(keyframesWords);
      planAnimSessionKeyframes = keyframesWords;
    }
    const res = session.sample({
      timeMs: animationTimeMs - animationStartMs,
      styleRows: [v2.words],
      nodeRows: [{
        nodeId: nodeIdOf(originNode),
        styleRow: 0,
        pseudo: pseudoCodeOf(pseudo),
      }],
      flags: 1,
    });
    const outputTables = res.sideTables ? res.sideTables.tables : v2.tables;
    return decodeRowOverrides(v2.words, res.rows[0], outputTables);
  }
  // M699: stateful transition sampling channel. Requires both a registry and a finite
  // virtual clock; absent either leaves plans byte-identical and the registry untouched.
  const rawTransitionStyleOf = typeof input.transitionStyleOf === 'function'
    ? input.transitionStyleOf
    : (typeof input.getTransitionStyle === 'function' ? input.getTransitionStyle : null);
  const transitionRegistry = input.transitionRegistry && typeof input.transitionRegistry === 'object'
    && typeof input.transitionRegistry.advance === 'function'
    ? input.transitionRegistry
    : null;
  const transitionClockRaw = input.transitionTimeMs !== undefined ? input.transitionTimeMs : input.timeMs;
  const transitionTimeMs = transitionRegistry !== null && Number.isFinite(Number(transitionClockRaw))
    ? Number(transitionClockRaw)
    : null;
  const transitionSamplingActive = transitionRegistry !== null && transitionTimeMs !== null;
  const transitionStartMs = Number.isFinite(Number(input.transitionStartMs)) ? Number(input.transitionStartMs) : 0;
  let transitionSampleCount = 0;
  let transitionRunningSampleCount = 0;
  let transitionTrackCount = 0;
  let transitionStartedCount = 0;
  let transitionRetargetedCount = 0;
  let transitionSettledCount = 0;
  function hasRunningRecord(style, elapsedMs, overrideElapsed) {
    const records = resolveAnimationRecordsForStyle(style) || [];
    for (let i = 0; i < records.length; i += 1) {
      const spec = records[i];
      if (!spec || typeof spec !== 'object') continue;
      const name = typeof spec.name === 'string' ? spec.name.trim() : '';
      if (!name) continue;
      const frames = animationKeyframesLookup(name);
      if (!frames) continue;
      const paused = typeof spec.playState === 'string' && spec.playState.toLowerCase() === 'paused';
      if (paused) continue;
      const isOverridden = Array.isArray(overrideElapsed) && Number.isFinite(overrideElapsed[i]);
      const sampleTime = isOverridden ? overrideElapsed[i] : elapsedMs;
      const durMs = Number(spec.duration) * 1000;
      const iterations = spec.iterationCount === 'infinite' ? Infinity : Number(spec.iterationCount === undefined ? 1 : spec.iterationCount);
      const delayMs = Number(spec.delay || 0) * 1000;
      const localMs = sampleTime - delayMs;
      // M684 (F1): a zero-duration infinite animation never enters the sampler's active
      // phase, but it is still time-dependent for frame driving (its forwards-fill value
      // must be re-evaluated on explicit frames instead of sticking at `clean` forever).
      if (localMs < 0 || (Number.isFinite(durMs) && durMs > 0 && (!Number.isFinite(iterations) || localMs < durMs * iterations - 1e-6)) || (Number.isFinite(durMs) && durMs === 0 && !Number.isFinite(iterations))) return true;
    }
    return false;
  }
  const pseudoByNode = new Map();
  const pseudoByNodeId = new Map();
  let pseudoResolver = null;
  let pseudoSequence = 0;
  const pseudoInput = input.pseudoElements;
  if (typeof pseudoInput === 'function') {
    pseudoResolver = pseudoInput;
  } else if (pseudoInput !== undefined && pseudoInput !== null) {
    const initialPseudoEntries = [];
    appendPseudoValue(pseudoInput, null, null, initialPseudoEntries);
    registerPseudoEntries(initialPseudoEntries);
  }
  const pseudoInputActive = pseudoResolver !== null || pseudoByNode.size > 0 || pseudoByNodeId.size > 0;

  const items = [];
  const boxes = [];
  const textRuns = [];
  const textDecorations = [];
  // M871: mirror of every `::selection` highlight BOX item ({ nodeId, itemIndex,
  // rect, color, backgroundColor, foregroundColor? }, plus `pseudo` for pseudo content).
  const selectionHighlights = [];
  const images = [];
  const backdropBlurs = [];
  const filters = [];
  // M1474: CSS mix-blend-mode / isolation group boundaries. Every group emits
  // an open/close pair of LAYER_QUAD marker items (excluded from renderer draws
  // by createDrawRenderPlan, like filter/backdrop composite items) and one
  // descriptor in this mirror carrying the group-FBO options (blendMode /
  // mixBlendMode keyword, group opacity, isolated flag) plus the full-plan
  // item range [itemStart, itemEnd).
  const groups = [];
  let nextGroupId = 0;
  const elementFilterStateMemo = new WeakMap();
  const opacityIsolationTriggerMemo = new WeakMap();
  const subtreeIsolationTriggerMemo = new Map();
  const backgroundLayersMirror = [];
  const backgroundClipTextMirror = [];
  // M791: textGradient source for the element currently being visited. paintBoxSurface (element /
  // pseudo) publishes its clipped-text gradient here so the immediate text-child and pseudo-content
  // paints below resolve glyph colors against the element-box frame. Saved/restored around nested
  // visits so children that declare their own clip start from a clean frame.
  let activeTextGradient = null;
  // M1415: tree-authoritative resolved clip-path inheritance. The walk knows
  // the real DOM parent/child chain and publishes node ancestry + clip-owner
  // maps on the plan (`nodeParentIds` / `nodeClipShapes`) so the renderer
  // resolves an ancestor's concrete shape across draw slices even when the
  // ancestor item is absent from the slice. Composite items (backdrop-blur /
  // filter) are consumed outside the renderer's repack path, so they
  // additionally carry the nearest clipped ancestor's shape on the item.
  // Plans with no resolved clip geometry keep their prior exact shape.
  const nodeParentIds = new Map();
  const nodeClipShapes = new Map();
  let sawResolvedClip = false;
  let activeInheritedClip = null;
  const resolvedClipShapeOf = (style) => {
    if (!style || typeof style !== 'object') return null;
    const shape = style.resolvedClipPath;
    if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return null;
    sawResolvedClip = true;
    return shape;
  };
  const recordNodeAncestry = (nodeId, parentNodeId, ownClipShape) => {
    if (typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId < 0) return;
    if (typeof parentNodeId === 'number' && Number.isInteger(parentNodeId)) {
      nodeParentIds.set(nodeId, parentNodeId);
    }
    if (ownClipShape) nodeClipShapes.set(nodeId, cloneExtraValue(ownClipShape));
  };
  const clipChainFor = (ownClipShape, ownerNodeId, inherited) => {
    if (ownClipShape) {
      return { shape: ownClipShape, ownerNodeId: typeof ownerNodeId === 'number' ? ownerNodeId : -1 };
    }
    return inherited || null;
  };
  const textGradientColorAt = (glyphRect) => {
    if (!activeTextGradient) return null;
    const gr = activeTextGradient;
    const cx = glyphRect.x + glyphRect.w / 2;
    const cy = glyphRect.y + glyphRect.h / 2;
    return gradientColorAtFramePosition(gr.gradient, gr.geometry, gr.rect, cx, cy);
  };
  // M791: shared clipped-text gradient resolution (topmost gradient layer > explicit textGradient
  // > legacy GRAD_REF). Used by paintBoxSurface, the culled-box fallbacks, and the mirror below.
  function textGradientForStyle(style, node, pseudo, rect) {
    if (!style || style.backgroundClip !== 'text') return null;
    const ctx = {
      rect,
      fontSize: finiteOr(style.fontSize, 16),
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    };
    const layers = backgroundLayersForStyle(style, node, pseudo);
    if (Array.isArray(layers)) {
      for (const layer of layers) {
        if (layer && layer.type === 'gradient' && layer.gradient && typeof layer.gradient === 'object') {
          const norm = normalizeLayerGradient(layer.gradient, ctx);
          if (norm) return { gradient: norm.gradient, geometry: norm.geometry || null };
        }
      }
    }
    if (style.textGradient && typeof style.textGradient === 'object') {
      const norm = normalizeLayerGradient(style.textGradient, ctx);
      if (norm) return { gradient: norm.gradient, geometry: norm.geometry || null };
    }
    const legacy = normalizeGradient(resolveStyleGradientRaw(style, sideTables));
    if (legacy) return { gradient: legacy, geometry: null };
    return null;
  }

  function backgroundLayersForStyle(style, node, pseudo) {
    if (style && Array.isArray(style.backgroundLayers)) return style.backgroundLayers;
    const meta = styleV2MetaOf(style);
    if (meta && meta.backgroundLayers && meta.backgroundLayers.available && Array.isArray(meta.backgroundLayers.layers)) {
      // M172: decoded v2 row layers win; still consult the provider (cached,
      // fail-closed on errors) because assembly collects background geometry
      // and conic paint state inside getBackgroundLayers.
      getBackgroundLayersOptional(node, pseudo);
      return meta.backgroundLayers.layers;
    }
    const provided = getBackgroundLayersOptional(node, pseudo);
    if (Array.isArray(provided)) return provided;
    return provided;
  }
  const providedGradientBuilder = input.gradTableBuilder;
  const gradientTable = providedGradientBuilder
    && typeof providedGradientBuilder.begin === 'function'
    && typeof providedGradientBuilder.addStops === 'function'
    && typeof providedGradientBuilder.build === 'function'
    ? providedGradientBuilder
    : createGradientTableBuilder();
  gradientTable.begin();
  const styleCache = new Map();
  const rawStyleCache = new Map();
  const layoutCache = new Map();
  const layoutRawCache = new Map();
  const layoutMetricsCache = new Map();
  const ellipsisGlyphMemo = new Map();
  const boxExtrasCache = new Map();
  const backgroundLayersCache = new Map();
  const pseudoBackgroundLayersCache = new Map();

  function getBoxExtrasOptional(node) {
    if (!rawBoxExtrasOf || !node || typeof node !== 'object') return null;
    if (boxExtrasCache.has(node)) return boxExtrasCache.get(node);
    let value = null;
    try {
      const raw = rawBoxExtrasOf(node);
      value = raw && typeof raw === 'object' ? raw : null;
    } catch (_boxExtrasError) {
      value = null;
    }
    boxExtrasCache.set(node, value);
    return value;
  }

  // Optional background-image layer provider (element or pseudo). Cached per node / origin+pseudo per plan.
  function getBackgroundLayersOptional(node, pseudo) {
    if (!node || typeof node !== 'object') return null;
    const pseudoKey = typeof pseudo === 'string' && pseudo.length > 0 ? pseudo : null;
    if (pseudoKey === null) {
      if (!rawBackgroundLayersOf) return null;
      if (backgroundLayersCache.has(node)) return backgroundLayersCache.get(node);
      let value = null;
      try {
        const raw = rawBackgroundLayersOf(node);
        value = Array.isArray(raw) ? raw : null;
      } catch (_backgroundLayersError) {
        value = null;
      }
      backgroundLayersCache.set(node, value);
      return value;
    }
    if (!rawPseudoBackgroundLayersOf) return null;
    let byPseudo = pseudoBackgroundLayersCache.get(node);
    if (!byPseudo) {
      byPseudo = new Map();
      pseudoBackgroundLayersCache.set(node, byPseudo);
    }
    if (byPseudo.has(pseudoKey)) return byPseudo.get(pseudoKey);
    let value = null;
    try {
      const raw = rawPseudoBackgroundLayersOf(node, pseudoKey);
      value = Array.isArray(raw) ? raw : null;
    } catch (_pseudoBackgroundLayersError) {
      value = null;
    }
    byPseudo.set(pseudoKey, value);
    return value;
  }

  function getRawStyle(node) {
    if (node && typeof node === 'object') {
      if (rawStyleCache.has(node)) return rawStyleCache.get(node);
      const raw = styleOf(node);
      const value = raw === undefined ? null : raw;
      rawStyleCache.set(node, value);
      return value;
    }
    const raw = styleOf(node);
    return raw === undefined ? null : raw;
  }

  function getStyleOptional(node) {
    if (node && typeof node === 'object') {
      if (styleCache.has(node)) return styleCache.get(node);
      const raw = getRawStyle(node);
      const extras = getBoxExtrasOptional(node);
      const v2 = isTextNode(node) ? styleRecordV2ForTextNode(node) : styleRecordV2ForNode(node, null);
      const normalized = raw && typeof raw === 'object' ? normalizeStyle(raw, sideTables, extras, v2) : null;
      styleCache.set(node, normalized);
      return normalized;
    }
    const raw = getRawStyle(node);
    const extras = getBoxExtrasOptional(node);
    const v2 = isTextNode(node) ? styleRecordV2ForTextNode(node) : styleRecordV2ForNode(node, null);
    return raw && typeof raw === 'object' ? normalizeStyle(raw, sideTables, extras, v2) : null;
  }

  function getStyle(node) {
    return getStyleOptional(node) || defaultNormalizedStyle();
  }

  // M639/M655/M670: per-frame animation sampling. Returns a shallow style copy carrying the
  // sampled paint overrides (opacity/transform/colors/border widths/border style/shadowRef),
  // or the base style unchanged when sampling is inactive (no clock/keyframes input) or no
  // animation applies — keeping no-animation plans byte-identical. Optional `animationStyleOf`
  // supplies structured `getAnimationStyle` records (`{ animations }`); `animationPauseEntryOf`
  // returns `{ pausedElapsedMs: number[] }` per node/pseudo for runtime mid-flight pause tracking.
  function sampledStyleFor(style, originNode, pseudo) {
    let animatedStyle = style;
    if (animationSamplingActive && style) {
      const styleMeta = styleV2MetaOf(style);
      const v2AnimationStyle = styleMeta && styleMeta.animationStyle ? styleMeta.animationStyle : null;
      let structured = v2AnimationStyle || null;
      if (!structured && typeof rawAnimationStyleOf === 'function') {
        try {
          structured = rawAnimationStyleOf(originNode, pseudo);
        } catch (_animStyleError) {
          structured = null;
        }
      }
      const hasShorthand = (typeof style.animation === 'string' && style.animation.trim().length > 0)
        || Boolean(v2AnimationStyle && Array.isArray(v2AnimationStyle.animations) && v2AnimationStyle.animations.length > 0);
      // M747: the pause entry is also the removal signal — a tracked origin whose
      // records vanished must clear its runtime origin state even when this visit
      // has neither shorthand nor structured records to sample.
      if (typeof input.animationPauseEntryOf === 'function' && !hasShorthand && !structured) {
        try {
          input.animationPauseEntryOf(originNode, pseudo, style);
        } catch (_pauseError) {
          // Removal notification is best-effort; sampling proceeds statically.
        }
      }
      if (hasShorthand || structured) {
        let effectiveStyle = style;
        if (structured) {
          const records = structured.animations !== undefined ? structured.animations : structured;
          if (records && (Array.isArray(records) || typeof records === 'object')) {
            effectiveStyle = copyStyleV2Meta(style, { ...style, animations: records });
          }
        }
        let overrideRecordElapsedMs = null;
        if (typeof input.animationPauseEntryOf === 'function') {
          let pauseEntry = null;
          try {
            pauseEntry = input.animationPauseEntryOf(originNode, pseudo, effectiveStyle);
          } catch (_pauseError) {
            pauseEntry = null;
          }
          if (pauseEntry && Array.isArray(pauseEntry.recordElapsedMs)) {
            overrideRecordElapsedMs = pauseEntry.recordElapsedMs;
          }
        }
        let animated = null;
        // Production sampling routes through the unified core (`air_anim_*`,
        // CAP_ANIM 0x400). The kernel ABI takes the StyleRecord v2 row + UST1
        // side tables + KEY1 keyframes and has no viewport/rootFontSize or
        // per-record pause-elapsed parameters; `recordElapsedMs` /
        // `__pauseElapsedOverride` stay runtime-side pause bookkeeping only
        // (documented migration gap, no JS fallback sampler here).
        const v2SampleContext = styleRecordV2ForNode(originNode, pseudo);
        if (v2SampleContext && v2SampleContext.words && v2SampleContext.tables) {
          try {
            animated = sampleAnimatedStyleViaCore(v2SampleContext, originNode, pseudo);
          } catch (sampleError) {
            if (isAnimKernelAdapterError(sampleError)) throw sampleError;
            animated = null;
          }
        }
        if (animationMetaTrack) {
          animationSampleCount += 1;
          if (hasRunningRecord(effectiveStyle, animationTimeMs - animationStartMs, overrideRecordElapsedMs)) animationRunningSampleCount += 1;
        }
        if (animated) {
          const out = copyStyleV2Meta(style, { ...style });
          if (animated.opacity !== undefined) out.opacity = animated.opacity;
          if (animated.transform !== undefined) {
            out.transform = animated.transform.slice();
            out.transformRef = null;
          }
          if (animated.color !== undefined) out.color = animated.color.slice();
          if (animated.bgColor !== undefined) out.bgColor = animated.bgColor.slice();
          if (animated.borderColor !== undefined) out.borderColor = animated.borderColor.slice();
          if (animated.borderWidths !== undefined) out.borderWidths = animated.borderWidths.slice();
          if (animated.borderWidth !== undefined) out.borderWidth = animated.borderWidth;
          if (animated.borderStyle !== undefined) out.borderStyle = animated.borderStyle;
          if (animated.radius !== undefined) out.radius = animated.radius.slice();
          if (animated.visibility !== undefined) {
            out.visibility = animated.visibility;
            out.visibilityExplicit = true;
          }
          if (animated.shadowRef !== undefined) out.shadowRef = animated.shadowRef.map((layer) => ({ ...layer, color: layer.color.slice() }));
          if (animated.textShadowRef !== undefined) {
            out.textShadowRef = animated.textShadowRef.map((layer) => ({ x: layer.x, y: layer.y, blur: layer.blur, color: layer.color.slice() }));
          }
          animatedStyle = out;
        }
      }
    }
    if (!transitionSamplingActive || !style) return animatedStyle;
    let computed = null;
    try {
      computed = captureTransitionComputed(style, sideTables);
    } catch (_transitionCaptureError) {
      computed = null;
    }
    if (!computed) return animatedStyle;
    let transitionStructured = null;
    const transitionStyleMeta = styleV2MetaOf(style);
    if (transitionStyleMeta && transitionStyleMeta.animationStyle
      && Array.isArray(transitionStyleMeta.animationStyle.transitions)
      && transitionStyleMeta.animationStyle.transitions.length > 0) {
      transitionStructured = { transitions: transitionStyleMeta.animationStyle.transitions };
    }
    if (!transitionStructured && typeof rawTransitionStyleOf === 'function') {
      try {
        transitionStructured = rawTransitionStyleOf(originNode, pseudo);
      } catch (_transitionStyleError) {
        transitionStructured = null;
      }
    }
    const transitionRecords = resolveTransitionRecordsForStyle(style, transitionStructured);
    let result = null;
    try {
      result = transitionRegistry.advance({
        node: originNode,
        pseudo,
        computed,
        transitionRecords,
        timeMs: transitionTimeMs,
        startMs: transitionStartMs,
        animKernelAdapter: planAnimKernelAdapter,
      });
    } catch (transitionAdvanceError) {
      if (isAnimKernelAdapterError(transitionAdvanceError)) throw transitionAdvanceError;
      result = null;
    }
    transitionSampleCount += 1;
    if (result) {
      if (Number(result.runningCount) > 0) transitionRunningSampleCount += 1;
      transitionTrackCount += Number(result.trackCount) || 0;
      transitionStartedCount += Number(result.startedCount) || 0;
      transitionRetargetedCount += Number(result.retargetedCount) || 0;
      transitionSettledCount += Number(result.settledCount) || 0;
    }
    if (!result || !result.overrides) return animatedStyle;
    return applyTransitionStyleOverrides(animatedStyle, result.overrides);
  }

  function getLayoutRect(node) {
    if (node && typeof node === 'object') {
      if (layoutCache.has(node)) return layoutCache.get(node);
      const raw = layoutOf(node);
      const normalized = normalizeRect(raw);
      layoutCache.set(node, normalized);
      layoutRawCache.set(node, raw);
      return normalized;
    }
    return normalizeRect(layoutOf(node));
  }

  // M1242: whether any node in `node`'s subtree carries a layout box. A
  // `display:none` subtree has NO boxes at all (air-layout drops the whole
  // subtree), distinguishing it from a box-generating element whose own box
  // is missing while descendants were laid out (partial fixtures).
  function subtreeHasLayoutBox(node) {
    if (!node || typeof node !== 'object') return false;
    const stack = [node];
    let guard = 0;
    while (stack.length > 0 && guard <= 200000) {
      guard += 1;
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object') continue;
      if (getLayoutRect(cur)) return true;
      const kids = childrenOf(cur);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return false;
  }

  // M947: layout boxes that resolved a %-bearing pure-translation transform at
  // layout time (M922) have ALREADY had `resolvedTransform`'s (tx, ty) baked into
  // their layout records (and their descendants' records). Returning the resolved
  // matrix as the item matrix therefore pairs with the pre-transform rect so the
  // shader applies the translation exactly once (rect.x - tx + tx = rect.x), while
  // item.matrix still carries the resolved `-100px` rather than dropping `%` or
  // double-shifting. Non-translation matrices never shifted layout boxes.
  function layoutBoxResolvedTransform(node) {
    if (!node || typeof node !== 'object') return null;
    const raw = layoutRawCache.get(node);
    if (!raw || typeof raw !== 'object') return null;
    let rt = null;
    try { rt = raw.resolvedTransform; } catch (_rtError) { return null; }
    if (!rt) return null;
    return normalizeMatrix(rt);
  }

  function isPureTranslation(m) {
    return Array.isArray(m) && m.length === 6
      && m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;
  }

  function elementLocalTransform(node, style, rect, pseudo = false) {
    const boxW = rect ? rect.w : undefined;
    const boxH = rect ? rect.h : undefined;
    const fromLayout = pseudo ? null : layoutBoxResolvedTransform(node);
    let matrix = fromLayout
      || (style.transform !== undefined && style.transform !== null ? normalizeMatrix(style.transform, boxW, boxH) : null)
      || normalizeMatrix(resolveStyleTransformSide(style, sideTables), boxW, boxH);
    if (!matrix) return { matrix: IDENTITY_MATRIX, bakedShift: null };
    const bakedShift = fromLayout && isPureTranslation(fromLayout) ? [fromLayout[4], fromLayout[5]] : null;
    return { matrix, bakedShift };
  }

  // M850: full layout metrics (rect + contentW + M740 ellipsis flag) for ellipsis paint
  // truncation. `layoutOf(node)` is consulted once per node per plan through layoutCache.
  function getLayoutMetrics(node) {
    if (node && typeof node === 'object') {
      if (layoutMetricsCache.has(node)) return layoutMetricsCache.get(node);
      let metrics = null;
      try {
        metrics = normalizeLayoutBoxMetrics(layoutOf(node));
      } catch (_layoutError) {
        metrics = null;
      }
      layoutMetricsCache.set(node, metrics);
      return metrics;
    }
    try {
      return normalizeLayoutBoxMetrics(layoutOf(node));
    } catch (_layoutError) {
      return null;
    }
  }

  // M1439: style signature for the per-plan U+2026 probe memo (font face + size + tracking).
  function ellipsisFontSignature(style) {
    const s = style && typeof style === 'object' ? style : {};
    let family = '';
    if (Array.isArray(s.fontFamilyList) && s.fontFamilyList.length > 0) {
      family = s.fontFamilyList.filter((name) => typeof name === 'string').join(',');
    } else if (typeof s.fontFamilyCss === 'string' && s.fontFamilyCss !== '') {
      family = s.fontFamilyCss;
    } else if (typeof s.fontFamily === 'string') {
      family = s.fontFamily;
    }
    const size = Number.isFinite(Number(s.fontSize)) ? Number(s.fontSize) : '';
    const weight = Number.isFinite(Number(s.fontWeight)) ? Number(s.fontWeight) : '';
    const fontStyle = typeof s.fontStyle === 'string' ? s.fontStyle : '';
    const spacing = Number.isFinite(Number(s.letterSpacing)) ? Number(s.letterSpacing) : 0;
    return `${family}|${size}|${weight}|${fontStyle}|${spacing}`;
  }

  // M1439: shape a synthetic "……" text node through the text provider (same parentless nodeType:3
  // pattern emitPseudoContent uses) to get the real U+2026 atlas cell: UVs/page/shape from the first
  // ellipsis quad and the pen advance from the two ellipsis pen positions (bearing offsets cancel and
  // letter-spacing between the two ellipsis glyphs is included exactly like layout's measure).
  // Memoized per font style per plan (null cached too, so a stub provider without code points is
  // probed once and the legacy UV-proxy fallback stays in effect).
  function probeEllipsisGlyph(providerFn, providerCtx, style) {
    const key = ellipsisFontSignature(style);
    if (ellipsisGlyphMemo.has(key)) return ellipsisGlyphMemo.get(key);
    let descriptor = null;
    try {
      if (typeof providerFn === 'function' && providerCtx && typeof providerCtx === 'object') {
        const synthetic = {
          nodeId: ELLIPSIS_PROBE_NODE_ID,
          nodeType: 3,
          tagName: '#TEXT',
          textContent: ELLIPSIS_PROBE_TEXT,
          childNodes: [],
        };
        const rect = providerCtx.rect && typeof providerCtx.rect === 'object' ? providerCtx.rect : null;
        const probeCtx = { ...providerCtx, node: synthetic };
        const raw = providerFn(synthetic, probeCtx);
        if (raw !== null && raw !== undefined) {
          const probeRuns = normalizeTextRuns(synthetic, raw, rect);
          const probeGlyphs = [];
          for (const probeRun of probeRuns) {
            if (probeRun && Array.isArray(probeRun.glyphs)) {
              for (const glyph of probeRun.glyphs) probeGlyphs.push(glyph);
            }
          }
          if (probeGlyphs.length >= 2) {
            const first = probeGlyphs[0];
            const second = probeGlyphs[1];
            const advance = second.rect.x - first.rect.x;
            const uvsOk = Array.isArray(first.uvs) && first.uvs.length === 4
              && first.uvs.every((v) => Number.isFinite(v));
            const pageOk = typeof first.textureRef === 'number' && Number.isFinite(first.textureRef)
              && first.textureRef >= 0;
            if (glyphCodePointOf(first) === ELLIPSIS_CODE_POINT && uvsOk && pageOk
              && Number.isFinite(advance) && advance > 0
              && first.rect.w > 0 && first.rect.h > 0) {
              const originX = rect && Number.isFinite(rect.x) ? rect.x : 0;
              const originY = rect && Number.isFinite(rect.y) ? rect.y : 0;
              descriptor = {
                uvs: first.uvs,
                textureRef: first.textureRef,
                color: first.color,
                textFillColor: first.textFillColor,
                textStroke: first.textStroke,
                rect: {
                  x: first.rect.x - originX,
                  y: first.rect.y - originY,
                  w: first.rect.w,
                  h: first.rect.h,
                },
                advance,
              };
            }
          }
        }
      }
    } catch (_ellipsisProbeError) {
      descriptor = null;
    }
    ellipsisGlyphMemo.set(key, descriptor);
    return descriptor;
  }

  // M1439: resolve the U+2026 glyph for one truncated run. A U+2026 already present in the run
  // (prefer the last one — the provider already shaped an ellipsized line) is returned as
  // `{ glyph, advance, alreadyPresent: true }`; otherwise the memoized "……" probe descriptor (or
  // null when the provider exposes no U+2026 quad).
  function resolveEllipsisGlyph(run, providerFn, providerCtx, style) {
    const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : null;
    if (glyphs) {
      for (let i = glyphs.length - 1; i >= 0; i -= 1) {
        const glyph = glyphs[i];
        if (glyphCodePointOf(glyph) !== ELLIPSIS_CODE_POINT) continue;
        let advance = null;
        if (i + 1 < glyphs.length) {
          const delta = glyphs[i + 1].rect.x - glyph.rect.x;
          if (Number.isFinite(delta) && delta > 0) advance = delta;
        }
        if (advance === null) {
          const probe = probeEllipsisGlyph(providerFn, providerCtx, style);
          advance = probe ? probe.advance : null;
        }
        return { glyph, advance, alreadyPresent: true, index: i };
      }
    }
    return probeEllipsisGlyph(providerFn, providerCtx, style);
  }

  // M850: emit the BOX bars for one run's text decoration after its glyphs. Bars paint in
  // layout space converted to screen px, clipped to the active clip, colored by the
  // decoration color (currentColor falls back to the run fill) premultiplied by opacity,
  // and mirrored into `textDecorations` ({ nodeId, itemIndex, line, style, rect, color,
  // thickness }, plus `pseudo` for pseudo content).
  function emitTextDecorationBars(bars, record, fallbackColor, nodeId, opacity, clipScreen, matrix, fontSize, pseudo) {
    if (!Array.isArray(bars) || bars.length === 0 || !record) return;
    if (Array.isArray(record.color) && record.color.length >= 4 && !(record.color[3] > 0)) return;
    const meta = decorationMetaOf(record);
    const originColor = meta && Array.isArray(meta.originColor) ? meta.originColor : null;
    const baseColor = record.color ? record.color.slice()
      : (originColor ? originColor.slice() : (Array.isArray(fallbackColor) ? fallbackColor.slice() : [0, 0, 0, 1]));
    baseColor[3] = clamp01(baseColor[3] * opacity);
    if (!(baseColor[3] > 0)) return;
    for (const bar of bars) {
      const screen = toScreenRect(bar.rect, viewport);
      if (!rectIntersectsClip(screen, clipScreen)) continue;
      if (Array.isArray(clipScreen) && clipScreen.length >= 4 && clipScreen[2] > 0 && clipScreen[3] > 0) {
        const left = Math.max(screen[0], clipScreen[0]);
        const right = Math.min(screen[0] + screen[2], clipScreen[0] + clipScreen[2]);
        const top = Math.max(screen[1], clipScreen[1]);
        const bottom = Math.min(screen[1] + screen[3], clipScreen[1] + clipScreen[3]);
        if (!(right > left && bottom > top)) continue;
        screen[0] = left;
        screen[1] = top;
        screen[2] = right - left;
        screen[3] = bottom - top;
      }
      const index = emitItem({
        kind: RENDER_KIND.BOX,
        role: 'text-decoration',
        nodeId,
        rect: screen,
        radius: ZERO4,
        color: baseColor,
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: matrix || IDENTITY_MATRIX,
        clipRect: clipScreen,
        textureRef: null,
        texOrAtlasPage: 0,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: ZERO4,
        fontSize,
        textDecoration: {
          line: bar.line,
          style: bar.style,
          color: baseColor.slice(),
          thickness: bar.thickness,
          offset: record.offset !== undefined ? record.offset : null,
        },
        ...(pseudo ? { pseudo } : null),
      });
      textDecorations.push({
        nodeId,
        itemIndex: index,
        line: bar.line,
        style: bar.style,
        rect: screen.slice(),
        color: baseColor.slice(),
        thickness: bar.thickness,
        ...(pseudo ? { pseudo } : null),
      });
    }
  }

  // M871: emit the `::selection` highlight BOX items for one run's selected
  // segments BEFORE its glyphs (the background paints under the ink). The
  // effective record is the declared `::selection` style (nearest ancestor
  // wins, like text-stroke) or the platform default highlight
  // (DEFAULT_SELECTION_STYLE) when none is declared; the segment glyphs
  // themselves recolor through the glyph paint when the record declares a
  // `color`. Mirrors into `selectionHighlights` ({ nodeId, itemIndex, rect,
  // color, backgroundColor, color? }, plus `pseudo` for pseudo content).
  function emitSelectionHighlights(segments, styleRecord, nodeId, opacity, clipScreen, matrix, fontSize, pseudo) {
    if (!Array.isArray(segments) || segments.length === 0) return;
    const record = styleRecord
      ? cloneSelectionStyle(styleRecord)
      : {
        backgroundColor: DEFAULT_SELECTION_STYLE.backgroundColor.slice(),
        color: DEFAULT_SELECTION_STYLE.color ? DEFAULT_SELECTION_STYLE.color.slice() : null,
      };
    if (!record) return;
    const background = record.backgroundColor
      ? record.backgroundColor.slice()
      : DEFAULT_SELECTION_STYLE.backgroundColor.slice();
    background[3] = clamp01(background[3] * opacity);
    if (!(background[3] > 0)) return;
    for (const segment of segments) {
      const screen = toScreenRect(segment.rect, viewport);
      if (!rectIntersectsClip(screen, clipScreen)) continue;
      const index = emitItem({
        kind: RENDER_KIND.BOX,
        role: 'selection',
        nodeId,
        rect: screen,
        radius: ZERO4,
        color: background,
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: matrix || IDENTITY_MATRIX,
        clipRect: clipScreen,
        textureRef: null,
        texOrAtlasPage: 0,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: ZERO4,
        fontSize,
        selectionStyle: record,
        ...(pseudo ? { pseudo } : null),
      });
      selectionHighlights.push({
        nodeId,
        itemIndex: index,
        rect: screen.slice(),
        color: background.slice(),
        backgroundColor: background.slice(),
        ...(record.color ? { foregroundColor: record.color.slice() } : null),
        ...(pseudo ? { pseudo } : null),
      });
    }
  }

  // M1391: pattern code carried for non-solid visible borders (matches the shader's
  // BORDER_PATTERN / EXTRA_SLOTS.borderPattern contract in air-render/shaders.mjs).
  // `style.borderStyle` is the normalized BORDER_STYLE enum (solid=1, dashed=2, dotted=3);
  // solid/none yield 0 so legacy item shapes and packed slots stay byte-identical.
  function borderPatternCode(raw) {
    if (raw === BORDER_STYLE.DASHED || raw === BORDER_STYLE.DOTTED) return raw;
    return 0;
  }

  // M1069: attach `borderWidths: [top, right, bottom, left]` only when a box-family item
  // has a visible border whose four side widths are not all equal (and at least one side
  // is positive). Uniform widths, zero borders, invisible border color, and non-box kinds
  // omit the field so legacy item/box snapshots and the uniform shader path stay byte-identical.
  function nonUniformBorderWidths4(raw) {
    if (raw === undefined || raw === null) return null;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length < 4) return null;
      const w = [
        Math.max(0, finiteOr(Number(raw[0]), 0)),
        Math.max(0, finiteOr(Number(raw[1]), 0)),
        Math.max(0, finiteOr(Number(raw[2]), 0)),
        Math.max(0, finiteOr(Number(raw[3]), 0)),
      ];
      if (w[0] === w[1] && w[1] === w[2] && w[2] === w[3]) return null;
      return w[0] > 0 || w[1] > 0 || w[2] > 0 || w[3] > 0 ? w : null;
    }
    if (typeof raw === 'object' && (raw.top !== undefined || raw.left !== undefined)) {
      return nonUniformBorderWidths4([raw.top, raw.right, raw.bottom, raw.left]);
    }
    return null;
  }

  function emitItem(fields) {
    const rawTexture = fields.textureRef !== undefined ? fields.textureRef : null;
    const pageSource = fields.texOrAtlasPage !== undefined
      ? fields.texOrAtlasPage
      : (typeof rawTexture === 'number' ? rawTexture : 0);
    const item = {
      kind: fields.kind,
      role: fields.role || 'box',
      nodeId: fields.nodeId !== undefined ? fields.nodeId : -1,
      rect: fields.rect.slice(),
      radius: (fields.radius || ZERO4).slice(),
      color: (fields.color || TRANSPARENT).slice(),
      borderColor: (fields.borderColor || TRANSPARENT).slice(),
      borderWidth: Math.max(0, finiteOr(fields.borderWidth, 0)),
      matrix: (fields.matrix || IDENTITY_MATRIX).slice(),
      clipRect: fields.clipRect ? fields.clipRect.slice() : null,
      textureRef: rawTexture,
      texOrAtlasPage: Math.max(0, exactInt(pageSource, 0)),
      glyphUvs: fields.glyphUvs ? fields.glyphUvs.slice() : null,
      uvRect: fields.uvRect ? fields.uvRect.slice() : null,
      auxHandle: exactInt(fields.auxHandle !== undefined ? fields.auxHandle : -1, -1),
      flags: exactInt(fields.flags, 0),
      opacity: clamp01(finiteOr(fields.opacity, 1)),
      extra: (fields.extra || ZERO4).slice(),
    };
    // M1492: only elliptical boxes (ry differs from rx) gain radiusY, keeping
    // circular plans byte-identical to the pre-ellipse item shape.
    if (fields.radiusY !== undefined && fields.radiusY !== null) {
      const ry = Array.from(fields.radiusY, (v) => Math.max(0, finiteOr(v, 0)));
      if (!sameRadii4(item.radius, ry)) item.radiusY = ry;
    }
    if (fields.text !== undefined) item.text = fields.text;
    if (fields.fontSize !== undefined) item.fontSize = fields.fontSize;
    if (fields.letterSpacing !== undefined) item.letterSpacing = fields.letterSpacing;
    if (fields.shadow) item.shadow = fields.shadow;
    if (fields.gradient) item.gradient = fields.gradient;
    if (fields.resourceId !== undefined) item.resourceId = fields.resourceId;
    if (fields.src !== undefined) item.src = fields.src;
    if (fields.objectFit !== undefined) item.objectFit = fields.objectFit;
    if (fields.objectPosition !== undefined) item.objectPosition = fields.objectPosition;
    if (fields.contentRect !== undefined) item.contentRect = fields.contentRect;
    if (fields.bounds !== undefined) item.bounds = fields.bounds.slice();
    if (fields.blur !== undefined) item.blur = fields.blur;
    if (fields.backdropBlur !== undefined) item.backdropBlur = fields.backdropBlur;
    if (fields.backdrop !== undefined) item.backdrop = fields.backdrop;
    if (fields.clipPath !== undefined && fields.clipPath !== null) item.clipPath = cloneExtraValue(fields.clipPath);
    // M745: concrete clip geometry (absolute layout px) + its reference box,
    // cloned like the symbolic clipPath so plans never alias provider records.
    if (fields.resolvedClipPath !== undefined && fields.resolvedClipPath !== null) {
      item.resolvedClipPath = cloneExtraValue(fields.resolvedClipPath);
    } else if ((item.kind === RENDER_KIND.BACKDROP_BLUR || item.role === 'backdrop-blur' || item.role === 'filter'
      || item.role === GROUP_ROLE_OPEN || item.role === GROUP_ROLE_CLOSE)
      && activeInheritedClip && activeInheritedClip.shape) {
      // M1415: composite items (backdrop-blur / filter) are consumed outside
      // the renderer's repack path, so they carry the nearest clipped
      // ancestor's concrete shape directly for parseItemMask; ordinary
      // descendant draw items stay metadata-free and resolve the clip through
      // the plan-level tree ancestry maps in the renderer.
      item.resolvedClipPath = cloneExtraValue(activeInheritedClip.shape);
    }
    if (fields.clipBox !== undefined && fields.clipBox !== null) item.clipBox = cloneExtraValue(fields.clipBox);
    // M1474: group boundary markers / group-FBO options.
    if (fields.groupId !== undefined) item.groupId = exactInt(fields.groupId, 0);
    if (fields.groupBoundary !== undefined) item.groupBoundary = fields.groupBoundary;
    if (fields.mixBlendMode !== undefined) item.mixBlendMode = fields.mixBlendMode;
    if (fields.blendMode !== undefined) item.blendMode = fields.blendMode;
    if (fields.isolation !== undefined) item.isolation = fields.isolation;
    if (fields.isolated !== undefined) item.isolated = Boolean(fields.isolated);
    if (fields.itemStart !== undefined) item.itemStart = exactInt(fields.itemStart, 0);
    if (fields.itemEnd !== undefined) item.itemEnd = exactInt(fields.itemEnd, 0);
    if (fields.filter !== undefined && Array.isArray(fields.filter) && fields.filter.length > 0) {
      item.filter = normalizeFilterChain(fields.filter);
    }
    // M851: composite filter state rides the LAYER_QUAD filter item. The state
    // descriptor (filterState) and its `filter` alias are cloned per item so
    // plans never alias the builder output shared across element visits.
    if (fields.filterState !== undefined && fields.filterState !== null) {
      const stateCopy = cloneFilterState(fields.filterState);
      if (stateCopy) {
        item.filterState = stateCopy;
        item.filter = {
          blur: stateCopy.blurPx !== undefined ? stateCopy.blurPx : 0,
          blurPx: stateCopy.blurPx !== undefined ? stateCopy.blurPx : 0,
          steps: stateCopy.steps,
          alpha: stateCopy.alpha,
          filterAlpha: stateCopy.filterAlpha !== undefined ? stateCopy.filterAlpha : stateCopy.alpha,
          clampEachStep: stateCopy.clampEachStep,
          stepCount: stateCopy.stepCount,
          needsOffscreenPass: stateCopy.needsOffscreenPass,
          supported: stateCopy.supported,
          unsupported: stateCopy.unsupported,
          state: stateCopy,
        };
      }
    }
    if (fields.backdropFilter !== undefined && Array.isArray(fields.backdropFilter) && fields.backdropFilter.length > 0) {
      item.backdropFilter = normalizeFilterChain(fields.backdropFilter);
    }
    if (fields.fontVariantNumeric !== undefined && Array.isArray(fields.fontVariantNumeric)) {
      item.fontVariantNumeric = fields.fontVariantNumeric.slice();
    }
    if (fields.textStroke !== undefined && fields.textStroke !== null) {
      item.textStroke = { width: fields.textStroke.width, color: fields.textStroke.color.slice() };
    }
    if (fields.textFillColor !== undefined && fields.textFillColor !== null) {
      item.textFillColor = fields.textFillColor.slice();
    }
    if (fields.textGradient !== undefined && fields.textGradient !== null) {
      // M791: per-glyph gradient fill (background-clip:text). Deep-cloned so plans never alias the
      // normalized style's stops; stopBase/stopCount ride along when the source was table-interned.
      const src = fields.textGradient;
      const copy = { ...src };
      if (Array.isArray(src.stops)) {
        copy.stops = src.stops.map((stop) => ({ offset: stop.offset, color: stop.color.slice() }));
      }
      item.textGradient = copy;
    }
    // M712: element transform-origin token (verbatim, cloned). GLYPH quads are sub-rects of the
    // element box, so the element pivot cannot be expressed against their rect; they keep the
    // legacy zero origin slots (identity glyph matrices make the origin a no-op in the shader).
    if (fields.transformOrigin !== undefined && fields.transformOrigin !== null && fields.kind !== RENDER_KIND.GLYPH) {
      const originToken = normalizeTransformOriginRecord(fields.transformOrigin);
      if (originToken) item.transformOrigin = originToken;
    }
    if (fields.textShadow !== undefined && fields.textShadow !== null) {
      const layers = normalizeTextShadowLayers(fields.textShadow);
      if (layers.length > 0) item.textShadow = layers;
    }
    if (fields.layerIndex !== undefined) item.layerIndex = fields.layerIndex;
    if (fields.layerCount !== undefined) item.layerCount = fields.layerCount;
    if (fields.tileIndex !== undefined) item.tileIndex = fields.tileIndex;
    if (fields.tileCount !== undefined) item.tileCount = fields.tileCount;
    if (fields.gradientRepeat !== undefined) item.gradientRepeat = fields.gradientRepeat;
    if (fields.gradientFallback !== undefined) item.gradientFallback = fields.gradientFallback;
    if (fields.pseudo !== undefined) item.pseudo = fields.pseudo;
    if (fields.placeholder === true) item.placeholder = true;
    // M850: carried metadata for text emission — textDecoration metadata is rebuilt
    // (never aliased); the ellipsis flag is a boolean marker on the truncated glyphs.
    if (fields.textDecoration !== undefined && fields.textDecoration !== null) {
      const record = fields.textDecoration;
      if (Array.isArray(record.lines)) {
        const cloned = cloneTextDecoration(record);
        if (cloned && cloned.lines.length > 0) item.textDecoration = cloned;
      } else if (typeof record.line === 'string' && record.line) {
        item.textDecoration = {
          line: record.line,
          style: typeof record.style === 'string' ? record.style : 'solid',
          color: Array.isArray(record.color) ? record.color.slice() : null,
          thickness: finiteOr(Number(record.thickness), 0),
          offset: record.offset !== undefined ? record.offset : null,
        };
      }
    }
    // M871: selected-glyph marker on GLYPH items (selection highlight boxes
    // carry the full `selectionStyle` record below).
    if (fields.selected === true) item.selected = true;
    if (fields.selectionStyle !== undefined && fields.selectionStyle !== null) {
      const cloned = cloneSelectionStyle(fields.selectionStyle);
      if (cloned) item.selectionStyle = cloned;
    }
    if (fields.ellipsis === true) item.ellipsis = true;
    if ((item.kind === RENDER_KIND.BOX || item.kind === RENDER_KIND.LINEAR_GRAD || item.kind === RENDER_KIND.RADIAL_GRAD)
      && item.borderWidth > 0
      && Array.isArray(item.borderColor) && item.borderColor[3] > 0) {
      const perSide = nonUniformBorderWidths4(fields.borderWidths);
      if (perSide) item.borderWidths = perSide;
    }
    // M1391: non-solid visible borders carry their pattern (`borderStyle` + explicit `aExtra`
    // [borderWidth, borderPattern, 0, 0]) through the packed instance to the shader. Only the
    // dashed/dotted branches attach these fields; solid borders omit both (byte-identical).
    // The explicit `aExtra` quad is what air-render/batch.mjs `createInstanceFields` keeps
    // verbatim through renderer repack (its generic BOX `extra` path resets to [bw, 0, 0, 0]).
    if (fields.borderStyle === BORDER_STYLE.DASHED || fields.borderStyle === BORDER_STYLE.DOTTED) {
      item.borderStyle = fields.borderStyle;
      item.aExtra = [item.borderWidth, fields.borderStyle, 0, 0];
      // M1391 rework (rev r1 P2): non-uniform dashed/dotted BOX borders keep the
      // uniform shader path instead of batch.mjs per-side strip decomposition
      // (which painted those strips solid). The four widths ride the otherwise
      // unused BOX `uvRect` slot ([top, right, bottom, left] CSS px; the shader
      // reads vUVRect), and `borderWidths` is dropped so
      // expandPerSideBorderSpecs sees a uniform spec and leaves the item intact.
      // Uniform dashed writes the [0, 0, 0, 0] sentinel (all-equal in GLSL).
      if (item.kind === RENDER_KIND.BOX) {
        if (item.borderWidths) {
          item.uvRect = item.borderWidths.slice();
          delete item.borderWidths;
        } else {
          item.uvRect = [0, 0, 0, 0];
        }
      }
    }
    const index = items.length;
    items.push(item);
    return index;
  }

  // Metadata fields derived from parsed box extras; absent/empty/default-only extras contribute nothing so
  // legacy item shapes stay byte-compatible when no meaningful box extras are present.
  function extrasItemFields(style) {
    if (!style || typeof style !== 'object') return null;
    const clipPath = style.clipPath !== undefined && style.clipPath !== null ? style.clipPath : null;
    // M745: concrete clip geometry resolved by the assembly/runtime against
    // the element border box (absolute layout px). Metadata only: the
    // rectangular `clipRect` scissor is unchanged, so polygon cut corners
    // still paint until a render consumer tessellates resolvedClipPath.
    const resolvedClipPath = style.resolvedClipPath !== undefined && style.resolvedClipPath !== null
      ? style.resolvedClipPath
      : null;
    const clipBox = style.clipBox !== undefined && style.clipBox !== null ? style.clipBox : null;
    const filter = Array.isArray(style.filter) && style.filter.length > 0 ? style.filter : null;
    const backdropFilter = Array.isArray(style.backdropFilter) && style.backdropFilter.length > 0 ? style.backdropFilter : null;
    const fontVariantNumeric = meaningfulFontVariantNumeric(style.fontVariantNumeric);
    const transformOrigin = normalizeTransformOriginRecord(style.transformOrigin);
    if (clipPath === null && resolvedClipPath === null && filter === null && backdropFilter === null && fontVariantNumeric === null && transformOrigin === null) return null;
    const out = {};
    if (clipPath !== null) out.clipPath = clipPath;
    if (resolvedClipPath !== null) out.resolvedClipPath = resolvedClipPath;
    if (clipBox !== null) out.clipBox = clipBox;
    if (filter !== null) out.filter = filter;
    if (backdropFilter !== null) out.backdropFilter = backdropFilter;
    if (fontVariantNumeric !== null) out.fontVariantNumeric = fontVariantNumeric;
    // M712: any declared origin pivots the element paint (even the CSS-default center token).
    if (transformOrigin !== null) out.transformOrigin = transformOrigin;
    return out;
  }

  // Emits one gradient shader item for the layer path with the legacy field layout (opacity-scaled stops in
  // the shared gradient table, `extra` / `uvRect` shader slots, stopBase/stopCount attached to `gradient`).
  function emitGradientItem(gradient, opts) {
    const kindCode = gradient.kind === 'radial' ? RENDER_KIND.RADIAL_GRAD : RENDER_KIND.LINEAR_GRAD;
    const firstColor = gradient.stops.length > 0 ? gradient.stops[0].color.slice() : [0, 0, 0, 0];
    firstColor[3] = clamp01(firstColor[3] * opts.opacity);
    const tableStops = gradient.stops.map((stop) => ({
      offset: stop.offset,
      color: [stop.color[0], stop.color[1], stop.color[2], clamp01(stop.color[3] * opts.opacity)],
    }));
    const placed = gradientTable.addStops(tableStops);
    gradient.stopBase = placed.stopBase;
    gradient.stopCount = placed.stopCount;
    let extra;
    let uvRect = null;
    if (kindCode === RENDER_KIND.RADIAL_GRAD) {
      const geom = opts.geometry || radialGeometryOf(gradient, opts.localRect);
      extra = [geom.rx, geom.ry, geom.cx, geom.cy];
      uvRect = [placed.stopBase, placed.stopCount, 0, 0];
    } else {
      extra = [gradient.angle, placed.stopBase, placed.stopCount, 0];
    }
    return emitItem({
      kind: kindCode,
      role: 'gradient',
      nodeId: opts.nodeId,
      rect: opts.screenRect,
      radius: opts.radius,
      radiusY: opts.radiusY,
      color: firstColor,
      borderColor: TRANSPARENT,
      borderWidth: 0,
      matrix: opts.matrix,
      clipRect: opts.clipScreen,
      textureRef: null,
      auxHandle: opts.auxHandle,
      flags: opts.flags,
      opacity: opts.opacity,
      uvRect,
      extra,
      gradient,
      ...(opts.meta || {}),
    });
  }

  // Emits one prepared gradient layer (single item, radial-scaled repeat, axis-aligned tiled repeat, or the
  // documented single-item fallback) and returns its plan.backgroundLayers mirror entry.
  function emitPreparedGradientLayer(entry, opts) {
    const { nodeId, style, rect, screen, clipScreen, localMatrix, opacity, baseMeta, singleAux, index } = opts;
    const gradient = entry.norm.gradient;
    const lengthUnresolved = entry.norm.lengthUnresolved;
    // M992: gradient layers share the element's box-relative radii (opts may
    // carry the paintBoxSurface resolution; standalone calls resolve here).
    const resolvedLayerRadii = Array.isArray(opts.radius)
      ? { radius: opts.radius, radiusY: Array.isArray(opts.radiusY) ? opts.radiusY : opts.radius }
      : resolveBoxRadii(style, rect, {
        parentFontSize: finiteOr(style.fontSize, 16),
        rootFontSize,
        viewport: { width: viewport.width, height: viewport.height },
      });
    const layerRadius = resolvedLayerRadii.radius;
    const layerRadiusY = resolvedLayerRadii.radiusY;
    const single = (g, flags, extraMeta, geometry) => emitGradientItem(g, {
      nodeId,
      screenRect: screen,
      localRect: rect,
      radius: layerRadius,
      radiusY: layerRadiusY,
      matrix: localMatrix,
      clipScreen,
      opacity,
      auxHandle: singleAux,
      flags,
      geometry: geometry || null,
      meta: extraMeta ? { ...baseMeta, ...extraMeta } : baseMeta,
    });
    const mirrorBase = { index, type: 'gradient', repeat: gradient.repeating === true };
    if (gradient.repeating !== true) {
      const itemIndex = single(gradient, 0, lengthUnresolved ? { gradientFallback: 'length-stop-unresolved' } : null);
      return {
        itemIndex,
        itemCount: 1,
        mirror: {
          ...mirrorBase,
          paint: 'single',
          itemIndex,
          itemCount: 1,
          ...(lengthUnresolved ? { gradientFallback: 'length-stop-unresolved' } : {}),
        },
      };
    }
    const stops = gradient.stops;
    const pFirst = stops.length > 0 ? stops[0].offset : 0;
    const pLast = stops.length > 0 ? stops[stops.length - 1].offset : 0;
    const period = pLast - pFirst;
    const fallback = (reason) => {
      const itemIndex = single(gradient, INSTANCE_FLAGS.GRADIENT_REPEAT, {
        gradientRepeat: 'fallback',
        gradientFallback: reason,
      });
      return {
        itemIndex,
        itemCount: 1,
        mirror: { ...mirrorBase, paint: 'fallback', gradientRepeat: 'fallback', gradientFallback: reason, itemIndex, itemCount: 1 },
      };
    };
    if (lengthUnresolved) return fallback('length-stop-unresolved');
    if (!(period > 0)) return fallback('zero-period');
    // Stops already ordered within [0, 1] with the cycle spanning the whole line: one fract() item paints
    // the CSS cycles exactly (legacy-compatible when the first stop sits at 0).
    const inBoxOrdered = pFirst >= -GRADIENT_REPEAT_EPSILON
      && pLast <= 1 + GRADIENT_REPEAT_EPSILON
      && period >= 1 - GRADIENT_REPEAT_EPSILON;
    if (inBoxOrdered) {
      const exact = pLast === 1 && pFirst === 0
        ? gradient
        : {
          ...gradient,
          stops: stops.map((stop) => ({
            offset: Math.min(1, Math.max(0, stop.offset)),
            color: stop.color,
          })),
        };
      const itemIndex = single(exact, INSTANCE_FLAGS.GRADIENT_REPEAT, null);
      return { itemIndex, itemCount: 1, mirror: { ...mirrorBase, paint: 'single', itemIndex, itemCount: 1 } };
    }
    // One cycle covers/overflows the whole line (period >= 1): no fract wrap is visible, so paint the CSS
    // ramp clipped to [0, 1] including any preceding-cycle segment before pFirst. The span slice keeps
    // only the stops on [0, 1] with both endpoint colors interpolated on the current cycle.
    if (period >= 1 - GRADIENT_REPEAT_EPSILON) {
      const clippedStops = sliceCycleWindow(stops, pFirst, period, 0, 1);
      const clipped = { ...gradient, stops: clippedStops };
      const itemIndex = single(clipped, 0, { gradientRepeat: 'clipped' });
      return { itemIndex, itemCount: 1, mirror: { ...mirrorBase, paint: 'single', gradientRepeat: 'clipped', itemIndex, itemCount: 1 } };
    }
    if (gradient.kind === 'radial') {
      const scaledStops = stops.map((stop) => {
        let offset = (stop.offset - pFirst) / period;
        if (Math.abs(offset - 1) <= 1e-9) offset = 1;
        if (Math.abs(offset) <= 1e-9) offset = 0;
        return { offset: Math.min(1, Math.max(0, offset)), color: stop.color };
      });
      const scaledGradient = { ...gradient, stops: scaledStops };
      const geom = entry.norm.geometry || radialGeometryOf(gradient, rect);
      const scaledGeometry = {
        rx: Math.max(geom.rx * period, 0.0001),
        ry: Math.max(geom.ry * period, 0.0001),
        cx: geom.cx,
        cy: geom.cy,
      };
      // fract(t) wraps at scaled-radius multiples while the CSS cycle starts at pFirst of the unscaled
      // radius; with a nonzero phase the inner disc [0, pFirst) would paint the first stop solid instead
      // of the preceding-cycle ramp, which one fract() item cannot express. That is the documented
      // fallback shape for the phased radial case.
      const phased = Math.abs(pFirst) > GRADIENT_REPEAT_EPSILON;
      const itemIndex = single(scaledGradient, INSTANCE_FLAGS.GRADIENT_REPEAT, phased
        ? { gradientRepeat: 'fallback', gradientFallback: 'cycle-phase' }
        : { gradientRepeat: 'scaled' }, scaledGeometry);
      const paint = phased ? 'fallback' : 'scaled';
      const repeatMeta = phased ? { gradientRepeat: 'fallback', gradientFallback: 'cycle-phase' } : { gradientRepeat: 'scaled' };
      return { itemIndex, itemCount: 1, mirror: { ...mirrorBase, paint, ...repeatMeta, itemIndex, itemCount: 1 } };
    }
    const axis = gradientAxisAlignedKind(gradient.angle);
    if (axis === null) return fallback('angled-repeating');
    if (layerRadius.some((value) => value > 0) || layerRadiusY.some((value) => value > 0)) return fallback('rounded-corners');
    const axisLength = axis === 'y' || axis === 'y-reverse' ? rect.h : rect.w;
    const periodPx = period * axisLength;
    const phasePx = pFirst * axisLength;
    const tilePlan = planRepeatingGradientTiles(axis, rect, periodPx, phasePx, maxGradientRepeatTiles);
    if (!tilePlan) return fallback('tile-budget');
    const fullStops = stops.map((stop) => {
      let offset = (stop.offset - pFirst) / period;
      if (Math.abs(offset - 1) <= 1e-9) offset = 1;
      if (Math.abs(offset) <= 1e-9) offset = 0;
      return { offset: Math.min(1, Math.max(0, offset)), color: stop.color };
    });
    // A full-period tile paints cycle-relative stops exactly only when its line start is congruent to
    // pFirst modulo the period (the head plan phases tiles that way, but a negative or beyond-line first
    // stop leaves every tile offset by the phase); otherwise the tile must slice its CSS span. Aligned
    // tiles reuse the shared cycle-relative stop list so the gradient table dedupes them to one group.
    const cycleAligned = (lineStart) => {
      const phasePos = cyclePhasePosition(lineStart, pFirst, period);
      const distance = Math.min(
        Math.abs(phasePos - pFirst),
        Math.abs(phasePos - (pFirst + period)),
      );
      return distance <= Math.max(gradientOffsetEpsilon(phasePos, pFirst), period * 1e-9);
    };
    const tileCount = tilePlan.length;
    let firstIndex = -1;
    for (let tileIndex = 0; tileIndex < tileCount; tileIndex++) {
      const tile = tilePlan[tileIndex];
      const alongY = axis === 'y' || axis === 'y-reverse';
      const tileStartPx = tilePlanStartPx(axis, rect, tile);
      const tileLineStart = tileStartPx / axisLength;
      const tileLineFraction = (alongY ? tile.rect.h : tile.rect.w) / axisLength;
      const tileStops = tile.fraction < 0
        ? sliceCycleWindow(stops, pFirst, period, tileLineStart, tileLineFraction)
        : tile.fraction >= 1 - gradientOffsetEpsilon(tile.fraction, 1) && cycleAligned(tileLineStart)
          ? fullStops.map((stop) => ({ offset: stop.offset, color: stop.color }))
          : sliceCycleWindow(stops, pFirst, period, tileLineStart, tileLineFraction);
      const itemIndex = emitGradientItem({ ...gradient, stops: tileStops }, {
        nodeId,
        screenRect: toScreenRect(tile.rect, viewport),
        localRect: tile.rect,
        radius: ZERO4,
        matrix: localMatrix,
        clipScreen,
        opacity,
        auxHandle: -1,
        flags: 0,
        geometry: null,
        meta: { ...baseMeta, tileIndex, tileCount, gradientRepeat: 'tiles' },
      });
      if (firstIndex < 0) firstIndex = itemIndex;
    }
    return {
      itemIndex: firstIndex,
      itemCount: tileCount,
      mirror: { ...mirrorBase, paint: 'tiles', gradientRepeat: 'tiles', tileCount, itemIndex: firstIndex, itemCount: tileCount },
    };
  }

  // Recursively normalizes the accepted `pseudoElements` shapes (descriptor, array/Set, Map, pseudo-keyed
  // record) into descriptor entries, defaulting origin / pseudo from the enclosing container or key.
  function appendPseudoValue(value, fallbackOrigin, forcedPseudo, out) {
    if (value === null || value === undefined) return;
    if (Array.isArray(value) || value instanceof Set) {
      for (const item of value) appendPseudoValue(item, fallbackOrigin, forcedPseudo, out);
      return;
    }
    if (value instanceof Map) {
      for (const [key, inner] of value) {
        const keyOrigin = isPseudoOriginKey(key) ? key : fallbackOrigin;
        appendPseudoValue(inner, keyOrigin, forcedPseudo, out);
      }
      return;
    }
    if (typeof value !== 'object') return;
    const keys = Object.keys(value);
    let isDescriptor = false;
    for (const key of keys) {
      if (PSEUDO_DESCRIPTOR_KEYS.has(key)) {
        isDescriptor = true;
        break;
      }
    }
    if (!isDescriptor) {
      if (keys.length === 0) return;
      // Pseudo-keyed record: skip keys that are not ::before / ::after individually (e.g. a broader
      // pseudo dictionary carrying ::placeholder / ::marker entries) instead of dropping valid pairs.
      const pairs = [];
      for (const key of keys) {
        const pseudo = normalizePseudoElementName(key);
        if (pseudo === null) continue;
        pairs.push([pseudo, value[key]]);
      }
      if (pairs.length === 0) return;
      for (const [pseudo, inner] of pairs) appendPseudoValue(inner, fallbackOrigin, pseudo, out);
      return;
    }
    const entry = normalizePseudoDescriptor(value, fallbackOrigin, forcedPseudo, pseudoSequence);
    if (!entry) return;
    pseudoSequence += 1;
    out.push(entry);
  }

  function registerPseudoEntries(entries) {
    for (const entry of entries) {
      const origin = entry.originNode;
      let bucket = null;
      if (origin && typeof origin === 'object') {
        bucket = pseudoByNode.get(origin);
        if (!bucket) {
          bucket = { before: [], after: [] };
          pseudoByNode.set(origin, bucket);
        }
      } else if (typeof origin === 'number' && Number.isInteger(origin) && origin >= 0) {
        bucket = pseudoByNodeId.get(origin);
        if (!bucket) {
          bucket = { before: [], after: [] };
          pseudoByNodeId.set(origin, bucket);
        }
      } else {
        continue;
      }
      (entry.pseudo === PSEUDO_BEFORE ? bucket.before : bucket.after).push(entry);
    }
  }

  // Normalizes the descriptor style once per plan through the shared normalizeStyle sideTables/boxExtras path.
  function pseudoStyleFor(entry) {
    if (entry.styleReady) return entry.normalizedStyle;
    let extras = entry.boxExtras !== undefined && entry.boxExtras !== null ? entry.boxExtras : null;
    if (extras === null && rawPseudoBoxExtrasOf) {
      try {
        const rawExtras = rawPseudoBoxExtrasOf(entry.originNode, entry.pseudo);
        extras = rawExtras && typeof rawExtras === 'object' ? rawExtras : null;
      } catch (_pseudoExtrasError) {
        extras = null;
      }
    }
    const descriptorWords = entry.descriptor && entry.descriptor !== null ? entry.descriptor.styleRecordV2 : undefined;
    const v2Pseudo = styleRecordV2ForNode(
      entry.originNode,
      entry.pseudo,
      isStyleRecordV2Words(descriptorWords) ? descriptorWords : undefined,
    );
    entry.normalizedStyle = normalizeStyle(entry.rawStyle, sideTables, extras, v2Pseudo);
    if (Array.isArray(entry.backgroundLayers)) {
      const nextStyle = copyStyleV2Meta(entry.normalizedStyle, { ...entry.normalizedStyle, backgroundLayers: entry.backgroundLayers });
      const meta = styleV2MetaOf(nextStyle);
      if (meta) {
        attachStyleV2Meta(nextStyle, { ...meta, backgroundLayers: { available: true, layers: entry.backgroundLayers } });
      }
      entry.normalizedStyle = nextStyle;
    }
    entry.styleReady = true;
    return entry.normalizedStyle;
  }

  function sortPseudoEntries(list) {
    return list.slice().sort((a, b) => (a.order - b.order) || (a.sequence - b.sequence));
  }

  // Collects the descriptor buckets for `node` from both key forms. Descriptors may address the same
  // origin by node object and by integer nodeId; the two forms are merged (never mutually exclusive)
  // and sorted by (order, sequence) so cross-form descriptors keep deterministic order.
  function mergedPseudoBuckets(node) {
    const beforeList = [];
    const afterList = [];
    const bucket = pseudoByNode.get(node) || null;
    if (bucket) {
      beforeList.push(...bucket.before);
      afterList.push(...bucket.after);
    }
    const id = nodeIdOf(node);
    if (id >= 0) {
      const idBucket = pseudoByNodeId.get(id) || null;
      if (idBucket) {
        beforeList.push(...idBucket.before);
        afterList.push(...idBucket.after);
      }
    }
    return { beforeList, afterList, id };
  }

  // Resolver output is collected once per visited element before the paint walk, so descriptors may
  // target descendants as well as already-visited origins (ancestors / earlier siblings) and still
  // paint at their own origin in its natural paint position. Deduplicated per resolved origin + pseudo
  // on the raw descriptor values before normalization: shared/precomputed batches returned on multiple
  // visits register each descriptor once, and the first descriptor returned for an origin's ::before /
  // ::after wins over later duplicates (object originNode and its matching integer nodeId count as the
  // same origin). Containers whose walk does not depend on the incoming fallback origin or forced pseudo
  // are remembered by identity and skipped in O(1) on later visits, so a shared `() => prepared` batch
  // keeps the pre-pass linear in visits; only surviving descriptors pay normalizePseudoDescriptor, once
  // per plan. Descriptors omitting `pseudo`/`pseudoElement` depend on the forced pseudo, so containers
  // holding them are never memoized (a shared array under both ::before / ::after keys paints both).
  function collectResolverPseudoEntries(rootNode) {
    // Bitmask per canonical origin: 1 = ::before seen, 2 = ::after seen.
    const seenById = new Map();
    const seenByObject = new Map();
    const skipContainers = new WeakSet();
    // Dependence bits returned by walkValue / considerDescriptor: a container is identity-memoized
    // only when its walk needed neither context input (bitmask 0). An origin-keyed Map entry
    // supplies its own fallback origin internally, so only the origin bit is masked out there;
    // the forced-pseudo bit still comes from outside the Map and must keep propagating.
    const DEP_ORIGIN = 1;
    const DEP_PSEUDO = 2;
    const propertyIsEnumerable = Object.prototype.propertyIsEnumerable;
    // Most descriptor records carry one of these enumerable own keys; checking them first avoids an
    // Object.keys allocation on the repeated-batch path while staying identical to the Object.keys scan.
    const fastDescriptorKeys = ['originNode', 'pseudo', 'style', 'content', 'layoutBox', 'rawStyle', 'text', 'order'];

    function considerDescriptor(raw, visitNode, queriedId, fallbackOrigin, forcedPseudo) {
      const usesFallback = raw.originNode === undefined && raw.origin === undefined;
      // A descriptor omitting both pseudo spellings reads the forced pseudo supplied by the enclosing
      // pseudo-keyed record (or the bare walk's null), so its container can never be remembered as
      // context-independent: the same shared array under ::before / ::after keys, or bare before a
      // pseudo key, must be walked again under each forced pseudo.
      const usesForcedPseudo = raw.pseudo === undefined && raw.pseudoElement === undefined;
      const depends = (usesFallback ? DEP_ORIGIN : 0) | (usesForcedPseudo ? DEP_PSEUDO : 0);
      let origin = usesFallback ? fallbackOrigin : (raw.originNode !== undefined ? raw.originNode : raw.origin);
      if (!isPseudoOriginKey(origin)) return depends;
      if (origin === visitNode || (typeof origin === 'number' && queriedId >= 0 && origin === queriedId)) origin = visitNode;
      const pseudoRaw = raw.pseudo !== undefined
        ? raw.pseudo
        : (raw.pseudoElement !== undefined ? raw.pseudoElement : forcedPseudo);
      const pseudo = normalizePseudoElementName(pseudoRaw);
      if (pseudo === null) return depends;
      const mask = pseudo === PSEUDO_BEFORE ? 1 : 2;
      let seenMap;
      let originKey;
      if (origin !== null && typeof origin === 'object') {
        const originId = nodeIdOf(origin);
        if (originId >= 0) {
          seenMap = seenById;
          originKey = originId;
        } else {
          seenMap = seenByObject;
          originKey = origin;
        }
      } else {
        seenMap = seenById;
        originKey = origin;
      }
      const seenMask = seenMap.get(originKey) || 0;
      if (seenMask & mask) return depends;
      const entry = normalizePseudoDescriptor(raw, fallbackOrigin, forcedPseudo, pseudoSequence);
      if (!entry) return depends;
      seenMap.set(originKey, seenMask | mask);
      pseudoSequence += 1;
      if (entry.originNode === visitNode
        || (typeof entry.originNode === 'number' && queriedId >= 0 && entry.originNode === queriedId)) {
        entry.originNode = visitNode;
      }
      registerPseudoEntries([entry]);
      return depends;
    }

    // Walks one resolver result and returns a dependence bitmask of the context inputs the outcome
    // depended on: DEP_ORIGIN (the fallback origin — visit node, or a Map key for values nested inside
    // that Map) and/or DEP_PSEUDO (the forced pseudo). Only containers with mask 0 are remembered in
    // `skipContainers`, so a shared precomputed batch is skipped in O(1) on later visits while reused
    // containers reached from another context (e.g. one array shared under two Map-key origins, shared
    // bare and inside a Map, or shared under ::before / ::after keys) are still walked for that context.
    function walkValue(value, visitNode, queriedId, fallbackOrigin, forcedPseudo) {
      if (value === null || value === undefined || typeof value !== 'object') return 0;
      if (skipContainers.has(value)) return 0;
      if (Array.isArray(value) || value instanceof Set) {
        let depends = 0;
        for (const item of value) {
          depends |= walkValue(item, visitNode, queriedId, fallbackOrigin, forcedPseudo);
        }
        if (!depends) skipContainers.add(value);
        return depends;
      }
      if (value instanceof Map) {
        let depends = 0;
        for (const [key, inner] of value) {
          if (isPseudoOriginKey(key)) {
            // The key is part of this Map, so fallback use inside its value is internal to the Map;
            // dependence on the forced pseudo (supplied from outside the Map) must still propagate.
            depends |= walkValue(inner, visitNode, queriedId, key, forcedPseudo) & ~DEP_ORIGIN;
          } else {
            depends |= walkValue(inner, visitNode, queriedId, fallbackOrigin, forcedPseudo);
          }
        }
        if (!depends) skipContainers.add(value);
        return depends;
      }
      let keys = null;
      let isDescriptor = false;
      for (let i = 0; i < fastDescriptorKeys.length; i++) {
        if (propertyIsEnumerable.call(value, fastDescriptorKeys[i])) {
          isDescriptor = true;
          break;
        }
      }
      if (!isDescriptor) {
        keys = Object.keys(value);
        for (let i = 0; i < keys.length; i++) {
          if (PSEUDO_DESCRIPTOR_KEYS.has(keys[i])) {
            isDescriptor = true;
            break;
          }
        }
      }
      if (isDescriptor) return considerDescriptor(value, visitNode, queriedId, fallbackOrigin, forcedPseudo);
      // Pseudo-keyed record: skip keys that are not ::before / ::after individually; an empty record or
      // irrelevant dictionary yields no descriptors and is safe to skip by identity.
      let depends = 0;
      for (let i = 0; i < keys.length; i++) {
        const pseudo = normalizePseudoElementName(keys[i]);
        if (pseudo === null) continue;
        depends |= walkValue(value[keys[i]], visitNode, queriedId, fallbackOrigin, pseudo);
      }
      if (!depends) skipContainers.add(value);
      return depends;
    }

    const stack = [{ node: rootNode, depth: 0 }];
    while (stack.length > 0) {
      const frame = stack.pop();
      const node = frame.node;
      if (!node || typeof node !== 'object') continue;
      if (frame.depth > MAX_DEPTH) continue;
      if (isTextNode(node)) continue;
      getRawStyle(node);
      const style = getStyle(node);
      if (style.display === DISPLAY.NONE) continue;
      const produced = pseudoResolver(node);
      if (produced !== null && produced !== undefined) {
        walkValue(produced, node, nodeIdOf(node), node, null);
      }
      const children = childrenOf(node);
      if (children.length === 0) continue;
      const ordered = classifyChildren(children, getStyle);
      for (let i = ordered.length - 1; i >= 0; i--) {
        stack.push({ node: ordered[i], depth: frame.depth + 1 });
      }
    }
  }

  function pseudoBucketsFor(node) {
    const merged = mergedPseudoBuckets(node);
    const beforeList = merged.beforeList;
    const afterList = merged.afterList;
    if ((beforeList.length === 0) && (afterList.length === 0)) return null;
    const resolvedBefore = beforeList.map((entry) => (typeof entry.originNode === 'number'
      ? { ...entry, originNode: node, styleReady: false, normalizedStyle: null }
      : entry));
    const resolvedAfter = afterList.map((entry) => (typeof entry.originNode === 'number'
      ? { ...entry, originNode: node, styleReady: false, normalizedStyle: null }
      : entry));
    return {
      before: sortPseudoEntries(resolvedBefore),
      after: sortPseudoEntries(resolvedAfter),
    };
  }

  // Sibling paint order shared by real children and generated ::before (first) / ::after (last) children:
  // negative zIndex ascending, then zIndex 0 in order, then positive zIndex ascending; ties keep order.
  function orderPaintEntries(children, pseudoBuckets, styleOfChild) {
    const entries = [];
    const beforeCount = pseudoBuckets.before.length;
    for (let i = 0; i < beforeCount; i++) {
      const pe = pseudoBuckets.before[i];
      const ps = pseudoStyleFor(pe);
      entries.push({ pseudoEntry: pe, order: i - beforeCount, z: Number.isFinite(ps.zIndex) ? ps.zIndex : 0 });
    }
    for (let order = 0; order < children.length; order++) {
      const child = children[order];
      const style = child && typeof child === 'object' ? styleOfChild(child) : null;
      const z = style && Number.isFinite(style.zIndex) ? style.zIndex : 0;
      entries.push({ child, order, z });
    }
    for (let i = 0; i < pseudoBuckets.after.length; i++) {
      const pe = pseudoBuckets.after[i];
      const ps = pseudoStyleFor(pe);
      entries.push({ pseudoEntry: pe, order: children.length + i, z: Number.isFinite(ps.zIndex) ? ps.zIndex : 0 });
    }
    const negative = [];
    const zero = [];
    const positive = [];
    for (const e of entries) {
      if (e.z < 0) negative.push(e);
      else if (e.z > 0) positive.push(e);
      else zero.push(e);
    }
    negative.sort((a, b) => a.z - b.z || a.order - b.order);
    positive.sort((a, b) => a.z - b.z || a.order - b.order);
    zero.sort((a, b) => a.order - b.order);
    return negative.concat(zero, positive);
  }

  // M1474: memoized element filter-state lookup shared by paintBoxSurface
  // (filter item emission) and the visit-level group-isolation decision.
  function elementFilterStateFor(style) {
    if (!style || typeof style !== 'object') return null;
    if (elementFilterStateMemo.has(style)) return elementFilterStateMemo.get(style);
    const chain = Array.isArray(style.filter) && style.filter.length > 0 ? style.filter : null;
    let state = null;
    if (chain !== null) {
      try {
        state = buildElementFilterState(chain);
      } catch (_elementFilterStateError) {
        state = null;
      }
    }
    elementFilterStateMemo.set(style, state);
    return state;
  }

  function boxRadiiOf(style, rect) {
    return resolveBoxRadii(style, rect, {
      parentFontSize: finiteOr(style.fontSize, 16),
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    });
  }

  function boxRadiusOf(style, rect) {
    return boxRadiiOf(style, rect).radius;
  }

  // M1474: CSS isolation-trigger list for the group-opacity rule (§4.2).
  // `opacity < 1` may only bake into per-item colors when neither the element
  // nor any descendant carries an isolation trigger; a single trigger requires
  // a group FBO with the group opacity applied once to the composited group
  // result (never per-descendant alpha multiplication, which squares/double-
  // dims overlapping children and breaks blend backdrops):
  //   - `mix-blend-mode` other than `normal` (element or descendant),
  //   - `isolation: isolate` (element or descendant),
  //   - a paint-bearing element `filter` chain (identity/unsupported-only
  //     chains excluded, matching m851 filter item emission),
  //   - `backdrop-filter` (style.backdropBlur > 0).
  // Element-level filter/backdrop at opacity 1 keep their existing composite
  // items (m851 contract); only opacity<1 promotes them to a group boundary.
  function styleHasOpacityIsolationTrigger(style) {
    if (!style || typeof style !== 'object') return false;
    if (opacityIsolationTriggerMemo.has(style)) return opacityIsolationTriggerMemo.get(style);
    let triggered = false;
    const mixRaw = style.mixBlendMode;
    const mix = typeof mixRaw === 'string' ? mixRaw.trim().toLowerCase() : 'normal';
    if (mix !== '' && mix !== 'normal') triggered = true;
    if (!triggered && typeof style.isolation === 'string' && style.isolation.trim().toLowerCase() === 'isolate') triggered = true;
    if (!triggered && style.backdropBlur > 0) triggered = true;
    if (!triggered && elementFilterStateFor(style) !== null) triggered = true;
    opacityIsolationTriggerMemo.set(style, triggered);
    return triggered;
  }

  function subtreeHasOpacityIsolationTrigger(node) {
    if (!node || typeof node !== 'object') return false;
    if (subtreeIsolationTriggerMemo.has(node)) return subtreeIsolationTriggerMemo.get(node);
    subtreeIsolationTriggerMemo.set(node, false);
    let triggered = false;
    const kids = childrenOf(node);
    for (let i = 0; i < kids.length && !triggered; i++) {
      const child = kids[i];
      if (!child || typeof child !== 'object' || isTextNode(child)) continue;
      if (styleHasOpacityIsolationTrigger(getStyle(child)) || subtreeHasOpacityIsolationTrigger(child)) triggered = true;
    }
    if (!triggered && pseudoInputActive) {
      const buckets = pseudoBucketsFor(node);
      if (buckets) {
        for (const entry of [...buckets.before, ...buckets.after]) {
          if (styleHasOpacityIsolationTrigger(pseudoStyleFor(entry))) {
            triggered = true;
            break;
          }
        }
      }
    }
    subtreeIsolationTriggerMemo.set(node, triggered);
    return triggered;
  }

  function openGroupBoundary(nodeId, style, rect, screen, clipScreen, localMatrix, groupOpacity, blend, iso, pseudoFields, styleExtras) {
    const groupId = nextGroupId;
    nextGroupId += 1;
    const groupRadii = boxRadiiOf(style, rect);
    const radius = groupRadii.radius;
    const radiusY = groupRadii.radiusY;
    const { filter: _groupFilterMeta, backdropFilter: _groupBackdropMeta, ...groupStyleExtras } = styleExtras || {};
    const openIndex = emitItem({
      kind: RENDER_KIND.LAYER_QUAD,
      role: GROUP_ROLE_OPEN,
      nodeId,
      rect: screen,
      radius,
      radiusY,
      color: [1, 1, 1, 1],
      borderColor: TRANSPARENT,
      borderWidth: 0,
      matrix: localMatrix,
      clipRect: clipScreen,
      textureRef: null,
      texOrAtlasPage: 0,
      uvRect: DEFAULT_UV,
      auxHandle: -1,
      flags: 0,
      opacity: groupOpacity,
      extra: ZERO4,
      bounds: screen,
      groupId,
      groupBoundary: 'open',
      blendMode: blend,
      mixBlendMode: blend,
      isolation: iso,
      isolated: true,
      ...(pseudoFields || {}),
      ...groupStyleExtras,
    });
    const descriptor = {
      groupId,
      nodeId,
      openItemIndex: openIndex,
      closeItemIndex: null,
      itemStart: openIndex + 1,
      itemEnd: null,
      bounds: screen.slice(),
      rect: screen.slice(),
      radius: radius.slice(),
      ...(sameRadii4(radius, radiusY) ? {} : { radiusY: radiusY.slice() }),
      opacity: groupOpacity,
      blendMode: blend,
      mixBlendMode: blend,
      isolation: iso,
      isolated: true,
      ...(pseudoFields || {}),
    };
    groups.push(descriptor);
    return descriptor;
  }

  function closeGroupBoundary(descriptor, nodeId, style, rect, screen, clipScreen, localMatrix, groupOpacity, blend, iso, pseudoFields) {
    if (!descriptor || descriptor.closeItemIndex !== null) return;
    const groupRadii = boxRadiiOf(style, rect);
    const radius = groupRadii.radius;
    const radiusY = groupRadii.radiusY;
    const closeIndex = emitItem({
      kind: RENDER_KIND.LAYER_QUAD,
      role: GROUP_ROLE_CLOSE,
      nodeId,
      rect: screen,
      radius,
      radiusY,
      color: [1, 1, 1, 1],
      borderColor: TRANSPARENT,
      borderWidth: 0,
      matrix: localMatrix,
      clipRect: clipScreen,
      textureRef: null,
      texOrAtlasPage: 0,
      uvRect: DEFAULT_UV,
      auxHandle: -1,
      flags: 0,
      opacity: groupOpacity,
      extra: ZERO4,
      bounds: screen,
      groupId: descriptor.groupId,
      groupBoundary: 'close',
      blendMode: blend,
      mixBlendMode: blend,
      isolation: iso,
      isolated: true,
      ...(pseudoFields || {}),
    });
    descriptor.closeItemIndex = closeIndex;
    descriptor.itemEnd = closeIndex;
    const openItem = items[descriptor.openItemIndex];
    if (openItem) {
      openItem.itemStart = descriptor.itemStart;
      openItem.itemEnd = closeIndex;
    }
  }

  // Shared element / pseudo-element box paint: backdrop-blur first (it only reads the framebuffer painted
  // beneath the element; the element's own paint composites over the blurred backdrop), then shadows,
  // gradient / background-image / background+border box, inset shadows and the IMG image quad. `meta`
  // ({ pseudo }) is null for elements so element items / mirrors gain no fields.
  function paintBoxSurface(node, style, rect, screen, clipScreen, localMatrix, opacity, styleExtras, meta) {
    // M791: publish this box's clipped-text gradient frame for the text painted immediately after it
    // (text children / pseudo content). The caller restores the previous frame after the subtree walk.
    const resolvedClipGradient = textGradientForStyle(style, node, meta ? meta.pseudo : null, rect);
    if (resolvedClipGradient) {
      activeTextGradient = { gradient: resolvedClipGradient.gradient, geometry: resolvedClipGradient.geometry, rect };
    }
    const nodeId = nodeIdOf(node);
    const pseudoFields = meta ? { pseudo: meta.pseudo } : null;
    // M992: every box-surface item below shares this element's box-relative
    // corner radii (shadow, background color/gradient/image, border,
    // backdrop-blur, filter) so no path sees the raw viewport-resolved f32
    // slots or a stale zero.
    const boxRadii = resolveBoxRadii(style, rect, {
      parentFontSize: finiteOr(style.fontSize, 16),
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    });
    const boxRadius = boxRadii.radius;
    const boxRadiusY = boxRadii.radiusY;
    // CSS backdrop-filter order: the blur snapshot reads only what was painted
    // beneath this element (preceding siblings / ancestors / backdrop content),
    // so the BACKDROP_BLUR item is emitted BEFORE this element's own outer
    // shadows, background/border, inset shadow and image quad; those own-paint
    // items composite on top of the blurred result. Descendants still follow.
    // M1415: emitItem stamps the active inherited clip shape onto composite
    // items (backdrop-blur / filter) when the item has no own resolvedClipPath.
    if (style.backdropBlur > 0) {
      const blurPx = style.backdropBlur;
      const backdropIndex = emitItem({
        kind: RENDER_KIND.BACKDROP_BLUR,
        role: 'backdrop-blur',
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: [1, 1, 1, opacity],
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        texOrAtlasPage: 0,
        uvRect: DEFAULT_UV,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: [blurPx, 0, 0, 0],
        bounds: screen,
        blur: blurPx,
        backdropBlur: blurPx,
        backdrop: {
          blur: blurPx,
          radius: boxRadius.slice(),
          ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        },
        ...(pseudoFields || {}),
        ...(styleExtras || {}),
      });
      const backdropMirror = {
        nodeId,
        itemIndex: backdropIndex,
        bounds: screen.slice(),
        rect: screen.slice(),
        radius: boxRadius.slice(),
        ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        blur: blurPx,
        opacity,
        ...(pseudoFields || {}),
      };
      // M1415: carry the concrete resolved clip geometry (own clip-path or
      // inherited ancestor shape stamped on the item) onto the backdropBlurs
      // mirror so the backdrop-blur pass masks the blur to the polygon
      // bounds; symbolic-only clip metadata keeps the legacy mirror shape.
      const backdropClipItem = items[backdropIndex];
      if (backdropClipItem && backdropClipItem.resolvedClipPath) {
        backdropMirror.resolvedClipPath = cloneExtraValue(backdropClipItem.resolvedClipPath);
      }
      backdropBlurs.push(backdropMirror);
    }
    const shadowRaw = resolveStyleShadowSide(style, sideTables);
    // M992: box-shadow layers only. The grouped side-table entry also carries
    // the text-shadow half (same handle); normalizeBoxShadows never falls
    // back to it, so a text-shadow-only element paints no shadow quad here
    // (its glyph halo still rides style.textShadowRef onto glyph items).
    const shadows = shadowRaw ? normalizeBoxShadows(shadowRaw) : [];
    // M1260: CSS paint order splits box-shadow layers: outer shadows paint
    // beneath the background/border, inset shadows paint above the background
    // and border (but below content/text). Emit outer shadows now and inset
    // shadows after the background/border block below; the legacy single
    // GRAD_REF path keeps its historical pre-gradient inset slot so legacy
    // snapshots stay byte-identical.
    const outerShadows = [];
    const insetShadows = [];
    for (const shadow of shadows) {
      if (shadow.inset) insetShadows.push(shadow);
      else outerShadows.push(shadow);
    }
    const emitShadow = (shadow) => {
      // Shader contract: shadow draws on the unexpanded element rect; flags select outer/inset mode and
      // aExtra carries [blur, spread, offsetX, offsetY].
      const reach = Math.max(shadow.blur, 0) + Math.abs(shadow.spread) + Math.hypot(shadow.x, shadow.y) + 1;
      const cullRect = {
        x: rect.x + shadow.x - shadow.spread - reach,
        y: rect.y + shadow.y - shadow.spread - reach,
        w: rect.w + shadow.spread * 2 + reach * 2,
        h: rect.h + shadow.spread * 2 + reach * 2,
      };
      if (!rectIntersectsClip(toScreenRect(cullRect, viewport), clipScreen)) return;
      const shadowColor = shadow.color.slice();
      shadowColor[3] = clamp01(shadowColor[3] * opacity);
      emitItem({
        kind: RENDER_KIND.BOX,
        role: 'shadow',
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: shadowColor,
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        auxHandle: numericHandle(style.shadowRef),
        flags: shadow.inset ? INSTANCE_FLAGS.INSET_SHADOW : INSTANCE_FLAGS.OUTER_SHADOW,
        opacity,
        extra: [shadow.blur, shadow.spread, shadow.x, shadow.y],
        shadow,
        ...(pseudoFields || {}),
        ...(styleExtras || {}),
      });
    };
    let insetEmitted = false;
    const emitInsetShadows = () => {
      if (insetEmitted) return;
      insetEmitted = true;
      for (const shadow of insetShadows) emitShadow(shadow);
    };
    for (const shadow of outerShadows) emitShadow(shadow);

    const borderVisible = style.borderWidth > 0 && style.borderStyle !== BORDER_STYLE.NONE && style.borderColor[3] > 0;
    const borderPattern = borderVisible ? borderPatternCode(style.borderStyle) : 0;
    const bgColor = style.bgColor;
    const bgVisible = bgColor[3] > 0;

    const layerList = backgroundLayersForStyle(style, node, meta ? meta.pseudo : null);
    const clipText = style.backgroundClip === 'text';
    // M791: gradient-through-glyphs fill source for this element visit. The topmost valid gradient
    // layer wins: the normalized backgroundLayers list, an explicit `textGradient` record, or the
    // legacy GRAD_REF. The source stays metadata-only for the background box (never emitted as a
    // gradient quad under clip): text paint re-evaluates it per glyph center. It also leaves the
    // plan.backgroundClipText mirror below (the description channel stays intact).
    const textGradient = clipText ? textGradientForStyle(style, node, meta ? meta.pseudo : null, rect) : null;
    let layerPrepared = null;
    if (Array.isArray(layerList) && layerList.length > 0) {
      const layerCtx = {
        rect,
        fontSize: finiteOr(style.fontSize, 16),
        rootFontSize,
        viewport: { width: viewport.width, height: viewport.height },
      };
      const prepared = new Array(layerList.length);
      let gradientReady = false;
      let paintableUrl = false;
      for (let i = 0; i < layerList.length; i++) {
        const layer = layerList[i];
        if (!layer || typeof layer !== 'object') {
          prepared[i] = { index: i, type: 'invalid', paintable: false, reason: 'invalid-layer' };
          continue;
        }
        if (layer.type === 'gradient' && layer.gradient && typeof layer.gradient === 'object') {
          const norm = normalizeLayerGradient(layer.gradient, layerCtx);
          if (clipText) {
            prepared[i] = { index: i, type: 'gradient', ...(norm ? { norm } : {}), paintable: false, reason: 'background-clip-text' };
          } else if (norm) {
            prepared[i] = { index: i, type: 'gradient', norm, paintable: true };
            gradientReady = true;
          } else {
            prepared[i] = { index: i, type: 'gradient', paintable: false, reason: 'invalid-gradient' };
          }
          continue;
        }
        if (layer.type === 'url' && typeof layer.url === 'string') {
          if (clipText) {
            prepared[i] = { index: i, type: 'url', url: layer.url, paintable: false, reason: 'background-clip-text' };
            continue;
          }
          const resource = resolveResource(resourceMap, layer.url);
          if (resource) {
            prepared[i] = { index: i, type: 'url', url: layer.url, resource, paintable: true };
            paintableUrl = true;
          } else {
            prepared[i] = { index: i, type: 'url', url: layer.url, paintable: false, reason: 'resource-unresolved' };
          }
          continue;
        }
        prepared[i] = { index: i, type: typeof layer.type === 'string' ? layer.type : 'invalid', paintable: false, reason: 'unsupported-layer' };
      }
      // M1260: a multi-layer list carrying a paintable url() layer paints
      // through the layer path in CSS order (last layer first, first layer
      // on top) even without a gradient — the resolver clears the legacy
      // BG_IMAGE_RES_ID ref for multi-url lists, so the old gradient-only
      // gate silently dropped every url layer. A single url() layer keeps
      // the legacy BG_IMAGE_RES_ID path byte-identical when that ref exists;
      // plain-style single-url lists with no legacy ref also paint here.
      const hasLegacyImageRef = style.bgImageResId !== null && style.bgImageResId !== undefined;
      if (gradientReady || clipText || (paintableUrl && (prepared.length > 1 || !hasLegacyImageRef))) {
        layerPrepared = prepared;
      }
    }

    let backgroundEmitted = false;
    if (layerPrepared) {
      // CSS background-color paints below every background image layer (never for background-clip: text).
      if (bgVisible && !clipText) {
        const fill = bgColor.slice();
        fill[3] = clamp01(fill[3] * opacity);
        const index = emitItem({
          kind: RENDER_KIND.BOX,
          role: 'background',
          nodeId,
          rect: screen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: fill,
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: null,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          ...(pseudoFields || {}),
          ...(styleExtras || {}),
        });
        boxes.push({
          nodeId,
          itemIndex: index,
          role: 'background',
          rect: screen.slice(),
          radius: boxRadius.slice(),
          ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
          color: fill.slice(),
          borderColor: TRANSPARENT.slice(),
          borderWidth: 0,
          ...(pseudoFields || {}),
        });
      }
      const multiLayer = layerPrepared.length > 1;
      const mirrorLayers = new Array(layerPrepared.length);
      // CSS paints the last listed background layer first (bottom); the first listed layer is topmost.
      for (let i = layerPrepared.length - 1; i >= 0; i--) {
        const entry = layerPrepared[i];
        const layerMeta = multiLayer ? { layerIndex: entry.index, layerCount: layerPrepared.length } : null;
        const baseMeta = { ...(layerMeta || {}), ...(styleExtras || {}), ...(pseudoFields || {}) };
        if (entry.type === 'gradient' && entry.paintable) {
          const singleAux = multiLayer ? -1 : numericHandle(style.gradRef);
          const result = emitPreparedGradientLayer(entry, {
            nodeId,
            style,
            rect,
            screen,
            clipScreen,
            localMatrix,
            opacity,
            baseMeta,
            singleAux,
            index: entry.index,
            radius: boxRadius,
            radiusY: boxRadiusY,
          });
          mirrorLayers[entry.index] = result.mirror;
          continue;
        }
        if (entry.type === 'url' && entry.paintable) {
          const resource = entry.resource;
          const uv = resource.uvRect || DEFAULT_UV;
          const resourceId = resource.resourceId !== undefined && resource.resourceId !== null ? resource.resourceId : entry.url;
          const index = emitItem({
            kind: RENDER_KIND.TEXTURE_QUAD,
            role: 'background-image',
            nodeId,
            rect: screen,
            radius: boxRadius,
            radiusY: boxRadiusY,
            color: [1, 1, 1, opacity],
            borderColor: TRANSPARENT,
            borderWidth: 0,
            matrix: localMatrix,
            clipRect: clipScreen,
            textureRef: resource.textureRef,
            texOrAtlasPage: resource.page,
            uvRect: uv,
            auxHandle: -1,
            flags: 0,
            opacity,
            extra: ZERO4,
            resourceId,
            src: resource.src,
            ...baseMeta,
          });
          images.push({
            nodeId,
            itemIndex: index,
            rect: screen.slice(),
            resourceId,
            textureRef: resource.textureRef,
            src: resource.src,
            uvRect: uv.slice(),
            ...(pseudoFields || {}),
          });
          mirrorLayers[entry.index] = { index: entry.index, type: 'url', paint: 'image', itemIndex: index, itemCount: 1 };
          continue;
        }
        mirrorLayers[entry.index] = {
          index: entry.index,
          type: entry.type,
          paint: 'metadata-only',
          ...(entry.reason ? { reason: entry.reason } : {}),
          ...(entry.url ? { url: entry.url } : {}),
        };
      }
      if (clipText) {
        backgroundClipTextMirror.push({
          nodeId,
          ...(pseudoFields || {}),
          ...(textGradient ? { textGradient: { ...textGradient.gradient, stops: textGradient.gradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) } } : {}),
          layers: mirrorLayers.map((m) => ({ ...m })),
        });
      }
      backgroundLayersMirror.push({
        nodeId,
        ...(pseudoFields || {}),
        layerCount: layerPrepared.length,
        layers: mirrorLayers,
      });
      backgroundEmitted = true;
    }

    if (!backgroundEmitted) {
      const gradientRaw = resolveStyleGradientRaw(style, sideTables);
      const gradient = (!clipText && gradientRaw) ? normalizeGradient(gradientRaw) : null;
      const styleV2Meta = styleV2MetaOf(style);
      const imageResource = clipText ? null : resolveStyleBackgroundImage(style, styleV2Meta, resourceMap, sideTables);
      if (gradient) {
        // Legacy single GRAD_REF path keeps its historical inset-shadow slot
        // (before the gradient) so legacy snapshots stay byte-identical.
        emitInsetShadows();
        const firstColor = gradient.stops.length > 0 ? gradient.stops[0].color.slice() : [0, 0, 0, 0];
        firstColor[3] = clamp01(firstColor[3] * opacity);
        const kind = gradient.kind === 'radial' ? RENDER_KIND.RADIAL_GRAD : RENDER_KIND.LINEAR_GRAD;
        // M516 gradient shaders read color/alpha exclusively from uGradTable (aColor is ignored), so the
        // element's accumulated opacity must scale every stop alpha before interning into the table.
        const tableStops = gradient.stops.map((stop) => ({
          offset: stop.offset,
          color: [stop.color[0], stop.color[1], stop.color[2], clamp01(stop.color[3] * opacity)],
        }));
        const placed = gradientTable.addStops(tableStops);
        let extra;
        let uvRect = null;
        if (kind === RENDER_KIND.RADIAL_GRAD) {
          const geom = radialGeometryOf(gradient, rect);
          extra = [geom.rx, geom.ry, geom.cx, geom.cy];
          uvRect = [placed.stopBase, placed.stopCount, 0, 0];
        } else {
          extra = [gradient.angle, placed.stopBase, placed.stopCount, 0];
        }
        const gradientItem = gradient;
        gradientItem.stopBase = placed.stopBase;
        gradientItem.stopCount = placed.stopCount;
        emitItem({
          kind,
          role: 'gradient',
          nodeId,
          rect: screen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: firstColor,
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: null,
          auxHandle: numericHandle(style.gradRef),
          flags: gradient.repeating ? INSTANCE_FLAGS.GRADIENT_REPEAT : 0,
          opacity,
          uvRect,
          extra,
          gradient,
          ...(pseudoFields || {}),
          ...(styleExtras || {}),
        });
        backgroundEmitted = true;
      } else if (imageResource) {
        const uv = imageResource.uvRect || DEFAULT_UV;
        const bgResourceId = imageResource.resourceId !== undefined && imageResource.resourceId !== null ? imageResource.resourceId : style.bgImageResId;
        const index = emitItem({
          kind: RENDER_KIND.TEXTURE_QUAD,
          role: 'background-image',
          nodeId,
          rect: screen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: [1, 1, 1, opacity],
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: imageResource.textureRef,
          texOrAtlasPage: imageResource.page,
          uvRect: uv,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          resourceId: bgResourceId,
          src: imageResource.src,
          ...(pseudoFields || {}),
          ...(styleExtras || {}),
        });
        backgroundEmitted = true;
        images.push({
          nodeId,
          itemIndex: index,
          rect: screen.slice(),
          resourceId: bgResourceId,
          textureRef: imageResource.textureRef,
          src: imageResource.src,
          uvRect: uv.slice(),
          ...(pseudoFields || {}),
        });
      }
    }

    if (!backgroundEmitted && (bgVisible || borderVisible)) {
      const fill = (bgVisible && !clipText) ? bgColor.slice() : TRANSPARENT.slice();
      fill[3] = clamp01(fill[3] * opacity);
      const borderColor = borderVisible ? style.borderColor.slice() : TRANSPARENT.slice();
      borderColor[3] = clamp01(borderColor[3] * opacity);
      const borderWidth = borderVisible ? style.borderWidth : 0;
      const role = (bgVisible && !clipText) ? 'background' : 'border';
      const index = emitItem({
        kind: RENDER_KIND.BOX,
        role,
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: fill,
        borderColor,
        borderWidth,
        borderWidths: style.borderWidths,
        borderStyle: borderPattern,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: [borderWidth, 0, 0, 0],
        ...(pseudoFields || {}),
        ...(styleExtras || {}),
      });
      boxes.push({
        nodeId,
        itemIndex: index,
        role,
        rect: screen.slice(),
        radius: boxRadius.slice(),
        ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        color: fill.slice(),
        borderColor: borderColor.slice(),
        borderWidth,
        ...(pseudoFields || {}),
      });
    } else if (backgroundEmitted && borderVisible) {
      const borderColor = style.borderColor.slice();
      borderColor[3] = clamp01(borderColor[3] * opacity);
      const index = emitItem({
        kind: RENDER_KIND.BOX,
        role: 'border',
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: TRANSPARENT,
        borderColor,
        borderWidth: style.borderWidth,
        borderWidths: style.borderWidths,
        borderStyle: borderPattern,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: [style.borderWidth, 0, 0, 0],
        ...(pseudoFields || {}),
        ...(styleExtras || {}),
      });
      boxes.push({
        nodeId,
        itemIndex: index,
        role: 'border',
        rect: screen.slice(),
        radius: boxRadius.slice(),
        ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        color: TRANSPARENT.slice(),
        borderColor: borderColor.slice(),
        borderWidth: style.borderWidth,
        ...(pseudoFields || {}),
      });
    }

    // M1260: inset box-shadow paints above the element's background/border
    // (including the background-layers path, legacy image boxes, and the
    // solid background+border box) and below content/descendants. The legacy
    // gradient branch above already emitted them; this is a no-op there.
    emitInsetShadows();

    // M764: inline <svg> emission. The air-svg registry owns the node -> key
    // mapping (svg:n<token>:<variant>|v<n>); the plan bridges node -> key via
    // the optional `svgResourceOf(node)` input (or the registry entry's
    // `get(node)` shape) and consumes `resourceMap` exactly like IMG: boot
    // stamps textureRef/page onto the shared resource object, and when the
    // bridge is absent (or resolves to nothing) the node paints nothing through
    // this path rather than inventing a key. SVG elements also suppress their
    // descendant walk upstream (visit() never recurses into an emitted svg;
    // see the plan header), so the serialized subtree can never double-paint
    // as boxes/text. `role: 'svg'` mirrors into plan.images like IMG.
    const isSvgElementNode = !meta && isSvgNode(node);
    if (isSvgElementNode) {
      const svgKey = resolveSvgResourceKey(node);
      const svgRes = typeof svgKey === 'string' && svgKey !== ''
        ? resolveResource(resourceMap, svgKey)
        : null;
      if (svgRes) {
        const uv = svgRes.uvRect || DEFAULT_UV;
        const index = emitItem({
          kind: RENDER_KIND.TEXTURE_QUAD,
          role: 'svg',
          nodeId,
          rect: screen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: [1, 1, 1, opacity],
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: svgRes.textureRef,
          texOrAtlasPage: svgRes.page,
          uvRect: uv,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          resourceId: svgKey,
          src: svgRes.src,
          ...(styleExtras || {}),
        });
        images.push({
          nodeId,
          itemIndex: index,
          rect: screen.slice(),
          resourceId: svgKey,
          textureRef: svgRes.textureRef,
          src: svgRes.src,
          uvRect: uv.slice(),
        });
      }
    } else {
      const isImageNode = !meta && (node.tagName === 'IMG' || (Number.isInteger(node.flags) && (node.flags & NODE_FLAGS.IS_IMAGE) !== 0));
      if (isImageNode) {
      const src = attributeOf(node, 'src');
      const imageRes = src !== null ? resolveResource(resourceMap, src) : null;
      if (imageRes) {
        const resourceUv = imageRes.uvRect || DEFAULT_UV;
        const [borderTop, borderRight, borderBottom, borderLeft] = style.borderWidths;
        const contentRect = {
          x: rect.x + borderLeft,
          y: rect.y + borderTop,
          w: Math.max(0, rect.w - borderLeft - borderRight),
          h: Math.max(0, rect.h - borderTop - borderBottom),
        };
        const natural = naturalSizeOf(imageRes, node);
        const geometry = style.objectFit !== null && natural !== null
          ? resolveObjectFitGeometry({
            fit: style.objectFit,
            position: style.objectPosition,
            contentRect,
            natural,
            resourceUv,
          })
          : null;
        const imageRectScreen = geometry ? toScreenRect(geometry.rect, viewport) : screen;
        const uv = geometry ? geometry.uvRect : (imageRes.uvRect || DEFAULT_UV);
        let imageClipScreen = clipScreen;
        if (geometry) {
          const contentScreen = toScreenRect(geometry.contentRect, viewport);
          imageClipScreen = clipScreen
            ? intersectRect({ x: contentScreen[0], y: contentScreen[1], w: contentScreen[2], h: contentScreen[3] }, { x: clipScreen[0], y: clipScreen[1], w: clipScreen[2], h: clipScreen[3] })
            : { x: contentScreen[0], y: contentScreen[1], w: contentScreen[2], h: contentScreen[3] };
        }
        const imageClipRect = geometry
          ? [imageClipScreen.x, imageClipScreen.y, imageClipScreen.w, imageClipScreen.h]
          : clipScreen;
        const index = emitItem({
          kind: RENDER_KIND.TEXTURE_QUAD,
          role: 'image',
          nodeId,
          rect: imageRectScreen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: [1, 1, 1, opacity],
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: imageClipRect,
          textureRef: imageRes.textureRef,
          texOrAtlasPage: imageRes.page,
          uvRect: uv,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          resourceId: src,
          src: imageRes.src,
          ...(geometry ? {
            objectFit: geometry.fit,
            objectPosition: style.objectPosition,
            contentRect: toScreenRect(geometry.contentRect, viewport),
          } : {}),
          ...(styleExtras || {}),
        });
        images.push({
          nodeId,
          itemIndex: index,
          rect: imageRectScreen.slice(),
          resourceId: src,
          textureRef: imageRes.textureRef,
          src: imageRes.src,
          uvRect: uv.slice(),
          ...(geometry ? { objectFit: geometry.fit, objectPosition: style.objectPosition } : {}),
        });
      }
      }
    }

    // M851: element `filter` composite item. The chain was parsed upstream
    // (air-style) but never painted; consume it through the air-composite
    // `buildFilterState` contract (stepwise matrices + stepwise clamp,
    // opacity() folded into filterAlpha, blur/drop-shadow flagged
    // needsOffscreenPass) and emit one LAYER_QUAD composite item after this
    // element's own paint + backdrop-blur, before descendants. The composite
    // pass captures the element subtree offscreen and applies the state;
    // `createDrawRenderPlan` excludes the item from renderer draws. Identity /
    // unsupported-only chains build no state and emit nothing.
    const elementFilterState = elementFilterStateFor(style);
    if (elementFilterState) {
      const filterBlurPx = typeof elementFilterState.blurPx === 'number' && Number.isFinite(elementFilterState.blurPx)
        ? elementFilterState.blurPx
        : 0;
      const { filter: _chainMeta, backdropFilter: _backdropMeta, ...filterStyleExtras } = styleExtras || {};
      const filterIndex = emitItem({
        kind: RENDER_KIND.LAYER_QUAD,
        role: 'filter',
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: [1, 1, 1, opacity],
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        texOrAtlasPage: 0,
        uvRect: DEFAULT_UV,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: [filterBlurPx, 0, 0, 0],
        bounds: screen,
        blur: filterBlurPx,
        filterState: elementFilterState,
        ...(pseudoFields || {}),
        ...filterStyleExtras,
      });
      filters.push({
        nodeId,
        itemIndex: filterIndex,
        bounds: screen.slice(),
        rect: screen.slice(),
        radius: boxRadius.slice(),
        ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        blur: filterBlurPx,
        opacity,
        filterAlpha: elementFilterState.filterAlpha !== undefined ? elementFilterState.filterAlpha : elementFilterState.alpha,
        alpha: elementFilterState.alpha,
        supported: elementFilterState.supported !== false,
        needsOffscreenPass: Boolean(elementFilterState.needsOffscreenPass),
        ...(pseudoFields || {}),
      });
    }
  }

  function emitPseudoContent(entry, style, rect, clipScreen, localMatrix, opacity, styleExtras, meta, nodeId) {
    const content = entry.content;
    // M625/G3: content text anchors at the content box (border box inset by border + padding),
    // not the border box — the M514 bridge lays lines out from the provider rect origin.
    const contentRect = contentBoxRect(rect, style);
    const synthetic = {
      nodeId,
      nodeType: 3,
      tagName: '#TEXT',
      textContent: content,
      childNodes: [],
      pseudo: meta.pseudo,
      originNode: entry.originNode,
    };
    let raw = entry.runsRaw;
    if (raw === null || raw === undefined) {
      if (provider) {
        const providerCtx = {
          node: synthetic,
          style,
          rawStyle: entry.rawStyle,
          rect: contentRect,
          viewport: { width: viewport.width, height: viewport.height },
          pseudo: meta.pseudo,
          originNode: entry.originNode,
          content,
          descriptor: entry.descriptor,
        };
        raw = provider(synthetic, providerCtx);
      }
    }
    const runs = raw !== null && raw !== undefined ? normalizeTextRuns(synthetic, raw, contentRect) : [];
    let totalGlyphs = 0;
    for (const run of runs) totalGlyphs += run.glyphs.length;
    const pseudoFields = { pseudo: meta.pseudo };
    // M850: pseudo-content decoration (ellipsis truncation does not apply here — pseudo
    // boxes carry no M740 layout flag; a clipped run still paints only its visible glyphs).
    const pseudoDecoration = resolveDecorationForPaint(
      undefined, style.textDecoration, style.fontSize, rootFontSize, style.color, null,
    );
    // M871: pseudo content honors the same selection flags/ranges as ordinary text.
    const pseudoSelectionRecord = cloneSelectionStyle(style.selectionStyle);
    if (totalGlyphs > 0) {
      for (const paintedRun of runs) {
        const run = paintedRun;
        const runRectScreen = toScreenRect(run.rect, viewport);
        if (!rectIntersectsClip(runRectScreen, clipScreen)) continue;
        const baseColor = run.color ? run.color.slice() : style.color.slice();
        const selectionFlags = selectionFlagsForRun(run, synthetic);
        emitSelectionHighlights(
          selectionSegmentsForRun(run, selectionFlags), pseudoSelectionRecord, nodeId, opacity, clipScreen, localMatrix, style.fontSize, meta.pseudo,
        );
        const selectionColor = pseudoSelectionRecord && pseudoSelectionRecord.color
          ? pseudoSelectionRecord.color
          : null;
        const paintedGlyphs = [];
        let firstGlyphIndex = -1;
        let glyphIndex = -1;
        for (const glyph of run.glyphs) {
          glyphIndex += 1;
          const glyphScreen = toScreenRect(glyph.rect, viewport);
          if (!rectIntersectsClip(glyphScreen, clipScreen)) continue;
          const glyphFill = style.backgroundClip === 'text' ? (glyph.textFillColor || run.textFillColor || style.textFillColor) : null;
          const glyphGradient = (style.backgroundClip === 'text' && !glyphFill && activeTextGradient)
            ? { ...activeTextGradient.gradient, stops: activeTextGradient.gradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) }
            : null;
          const gradColor = (style.backgroundClip === 'text' && !glyphFill && activeTextGradient)
            ? textGradientColorAt(glyph.rect)
            : null;
          const glyphBase = glyphFill ? glyphFill : (gradColor || (glyph.color ? glyph.color : baseColor));
          const color = glyphBase.slice();
          const glyphSelected = selectionFlags[glyphIndex] === true;
          if (glyphSelected && selectionColor && !glyphFill) {
            color[0] = selectionColor[0];
            color[1] = selectionColor[1];
            color[2] = selectionColor[2];
            color[3] = selectionColor[3];
          }
          color[3] = clamp01(color[3] * opacity);
          const textureRef = glyph.textureRef !== null && glyph.textureRef !== undefined
            ? glyph.textureRef
            : (run.textureRef !== null && run.textureRef !== undefined ? run.textureRef : 0);
          const glyphStroke = scaledStroke(glyph.textStroke || run.textStroke || style.textStroke, opacity);
          // M1260: pseudo content carries the same ordered text-shadow layers
          // as ordinary text (style record textShadowRef / run / glyph wins).
          const glyphTextShadow = scaledTextShadows(
            glyph.textShadow !== undefined ? glyph.textShadow
              : (run.textShadow !== undefined ? run.textShadow : style.textShadowRef),
            opacity,
          );
          const index = emitItem({
            kind: RENDER_KIND.GLYPH,
            role: 'glyph',
            nodeId,
            rect: glyphScreen,
            radius: ZERO4,
            color,
            borderColor: TRANSPARENT,
            borderWidth: 0,
            matrix: localMatrix,
            clipRect: clipScreen,
            textureRef,
            texOrAtlasPage: textureRef,
            glyphUvs: glyph.uvs || DEFAULT_UV,
            auxHandle: -1,
            flags: 0,
            opacity,
            extra: ZERO4,
            fontSize: style.fontSize,
            letterSpacing: style.letterSpacing,
            text: run.text,
            ...(glyphStroke ? { textStroke: glyphStroke } : null),
            ...(glyphFill ? { textFillColor: glyphFill.slice() } : null),
            ...(glyphGradient ? { textGradient: glyphGradient } : null),
            ...(glyphTextShadow ? { textShadow: glyphTextShadow } : null),
            ...pseudoFields,
            ...(styleExtras || {}),
            ...(glyphSelected ? { selected: true } : null),
          });
          paintedGlyphs.push(glyph);
          if (firstGlyphIndex < 0) firstGlyphIndex = index;
        }
        if (firstGlyphIndex >= 0) {
          textRuns.push({
            text: run.text,
            rect: runRectScreen,
            glyphCount: run.glyphCount,
            source: 'air',
            instanceIndex: firstGlyphIndex,
            nodeId,
            pseudo: meta.pseudo,
          });
          // M850: decoration bars paint after the run's glyphs (glyph > run > style > inherited).
          emitTextDecorationBars(
            textDecorationBars(pseudoDecoration, paintedGlyphs, style.fontSize),
            pseudoDecoration, baseColor, nodeId, opacity, clipScreen, localMatrix, style.fontSize, meta.pseudo,
          );
        }
      }
      return;
    }
    // Placeholder box contract: no glyph runs (no provider, null provider output or zero glyphs) -> one
    // BOX role 'pseudo-content' carrying the text so labels stay visible without an atlas.
    if (content === '') return;
    const screen = toScreenRect(contentRect, viewport);
    if (!rectIntersectsClip(screen, clipScreen)) return;
    // M791: under clip:text with a gradient source and no solid fill, the placeholder samples the
    // gradient at the content-box center and carries the source for renderer-side refinement.
    const placeholderGradient = (style.backgroundClip === 'text' && !style.textFillColor && activeTextGradient)
      ? { ...activeTextGradient.gradient, stops: activeTextGradient.gradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) }
      : null;
    const gradAtContent = placeholderGradient ? textGradientColorAt(contentRect) : null;
    const fill = (gradAtContent || (style.backgroundClip === 'text' && style.textFillColor ? style.textFillColor : style.color)).slice();
    fill[3] = clamp01(fill[3] * opacity);
    // M992: the placeholder quad shares the pseudo box's resolved radii.
    const pseudoPlaceholderRadii = resolveBoxRadii(style, rect, {
      parentFontSize: finiteOr(style.fontSize, 16),
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    });
    const pseudoPlaceholderRadius = pseudoPlaceholderRadii.radius;
    const pseudoPlaceholderRadiusY = pseudoPlaceholderRadii.radiusY;
    const index = emitItem({
      kind: RENDER_KIND.BOX,
      role: 'pseudo-content',
      nodeId,
      rect: screen,
      radius: pseudoPlaceholderRadius,
      radiusY: pseudoPlaceholderRadiusY,
      color: fill,
      borderColor: TRANSPARENT,
      borderWidth: 0,
      matrix: localMatrix,
      clipRect: clipScreen,
      textureRef: null,
      auxHandle: -1,
      flags: 0,
      opacity,
      extra: ZERO4,
      fontSize: style.fontSize,
      letterSpacing: style.letterSpacing,
      text: content,
      placeholder: true,
      ...(placeholderGradient ? { textGradient: placeholderGradient } : null),
      ...pseudoFields,
      ...(styleExtras || {}),
    });
    boxes.push({
      nodeId,
      itemIndex: index,
      role: 'pseudo-content',
      rect: screen.slice(),
      radius: pseudoPlaceholderRadius.slice(),
      ...(sameRadii4(pseudoPlaceholderRadius, pseudoPlaceholderRadiusY) ? {} : { radiusY: pseudoPlaceholderRadiusY.slice() }),
      color: fill.slice(),
      borderColor: TRANSPARENT.slice(),
      borderWidth: 0,
      text: content,
      placeholder: true,
      ...(placeholderGradient ? { textGradient: { ...placeholderGradient, stops: placeholderGradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) } } : null),
      ...pseudoFields,
    });
  }

  function visitPseudo(entry, ctx) {
    const style = sampledStyleFor(pseudoStyleFor(entry), entry.originNode, entry.pseudo);
    if (style.display === DISPLAY.NONE) return;
    const visible = style.visibilityExplicit ? style.visibility === VISIBILITY.VISIBLE : ctx.visible !== false;
    if (!visible) return;
    const originNode = entry.originNode && typeof entry.originNode === 'object' ? entry.originNode : null;
    if (!originNode) return;
    const nodeId = nodeIdOf(originNode);
    const originRect = getLayoutRect(originNode);
    const rect = entry.layoutBox !== null ? entry.layoutBox : originRect;
    if (!rect || !(rect.w > 0) || !(rect.h > 0)) return;
    const meta = { pseudo: entry.pseudo };
    const pseudoFields = { pseudo: entry.pseudo };
    const blendInfo = resolveBlendIsolationForStyle(style, nodeId);
    const elementFilterState = elementFilterStateFor(style);
    const ownBlendGroup = blendInfo.mixBlendMode !== 'normal' || blendInfo.isolation === 'isolate';
    const ownIsolationTrigger = ownBlendGroup || elementFilterState !== null || style.backdropBlur > 0;
    const formsGroup = ownBlendGroup || (style.opacity < 1 && ownIsolationTrigger);
    // M1474 (§4.2): group-forming pseudo content composites through a group
    // FBO (the boundary is always emitted here — early returns above already
    // require the pseudo to be visible with a non-empty rect); all accumulated
    // opacity (incoming ctx.opacity + pseudo style.opacity) applies once on
    // the group descriptor and is not pre-multiplied into its paint items.
    const opacity = formsGroup ? 1 : clamp01(ctx.opacity * style.opacity);
    const groupOpacity = formsGroup ? clamp01(ctx.opacity * style.opacity) : opacity;
    const localMatrix = elementLocalTransform(originNode, style, rect, true).matrix;
    const styleExtras = extrasItemFields(style);
    const pseudoClipShape = resolvedClipShapeOf(style);
    const savedInheritedClip = activeInheritedClip;
    activeInheritedClip = clipChainFor(pseudoClipShape, nodeId, ctx.inheritedClip || null);
    let groupDescriptor = null;
    let groupScreen = null;
    let groupClipScreen = null;
    try {
    let clipScreen = ctx.clipScreen;
    if (entry.clipRect !== null) {
      const extraClip = [entry.clipRect.x - viewport.scrollX, entry.clipRect.y - viewport.scrollY, entry.clipRect.w, entry.clipRect.h];
      clipScreen = clipScreen ? intersectScreenClip(clipScreen, extraClip) : extraClip;
    }
    const savedTextGradient = activeTextGradient;
    const screen = toScreenRect(rect, viewport);
    if (formsGroup) {
      groupScreen = screen;
      groupClipScreen = clipScreen;
      groupDescriptor = openGroupBoundary(nodeId, style, rect, screen, clipScreen, localMatrix, groupOpacity, blendInfo.mixBlendMode, blendInfo.isolation, pseudoFields, styleExtras);
    }
    if (rectIntersectsClip(screen, clipScreen)) {
      paintBoxSurface(originNode, style, rect, screen, clipScreen, localMatrix, opacity, styleExtras, meta);
    } else if (style.backgroundClip === 'text') {
      // M791: a culled pseudo box still owns its text paint below; publish its gradient frame so
      // glyph colors resolve against the pseudo box even without a visible box paint.
      const resolved = textGradientForStyle(style, originNode, meta.pseudo, rect);
      if (resolved) activeTextGradient = { gradient: resolved.gradient, geometry: resolved.geometry, rect };
    }
    if (entry.content !== '' || entry.runsRaw !== null) {
      emitPseudoContent(entry, style, rect, clipScreen, localMatrix, opacity, styleExtras, meta, nodeId);
    }
    // Pseudo gradient frame consumed by emitPseudoContent above; restore the origin frame.
    activeTextGradient = savedTextGradient;
    } finally {
      if (groupDescriptor) {
        closeGroupBoundary(groupDescriptor, nodeId, style, rect, groupScreen, groupClipScreen, localMatrix, groupOpacity, blendInfo.mixBlendMode, blendInfo.isolation, pseudoFields);
      }
      activeInheritedClip = savedInheritedClip;
    }
  }

  function visitTextNode(node, ctx) {
    const rawOwn = getRawStyle(node);
    const ownStyle = getStyleOptional(node);
    // A style resolver may hand text nodes their ancestor's computed record; that record's opacity and
    // visibility are already applied by the element walk, so do not apply them a second time. The
    // parent's normalized style also carries its box extras (e.g. inherited font-variant-numeric).
    const distinctOwn = ownStyle !== null && rawOwn !== ctx.parentRawStyle;
    const effectiveStyle = ownStyle
      ? (rawOwn === ctx.parentRawStyle && ctx.parentStyle ? ctx.parentStyle : ownStyle)
      : (ctx.parentStyle || defaultNormalizedStyle());
    const visible = distinctOwn
      ? (ownStyle.visibilityExplicit ? ownStyle.visibility === VISIBILITY.VISIBLE : ctx.visible !== false)
      : ctx.visible !== false;
    if (!visible) return;
    if (!provider) return;
    // M1242: text under a block-level gap in the layout chain (a box-
    // generating element with no layout box under a boxed ancestor — the
    // `display:none` subtree the layout engine excluded) must not paint.
    // `visit()` prunes such subtrees at the gap element; this gate covers
    // text reached without that prune. Inline elements (no own block box)
    // and provider-only fixtures with no layout boxes keep the legacy path.
    // A text node carrying its own layout box always paints (its box is the
    // evidence it was laid out).
    if (ctx.ancestorHasLayout === true && ctx.boxChainIntact === false && !getLayoutRect(node)) return;
    const layoutRect = getLayoutRect(node) || ctx.parentLayoutRect || null;
    const providerCtx = { node, style: effectiveStyle, rawStyle: rawOwn, rect: layoutRect, viewport: { width: viewport.width, height: viewport.height } };
    const raw = provider(node, providerCtx);
    const runs = normalizeTextRuns(node, raw, layoutRect);
    const opacity = clamp01(ctx.opacity * (distinctOwn ? ownStyle.opacity : 1));
    // M625: -webkit-text-stroke inherits. A text node's own normalized style wins when it carries
    // a stroke; otherwise inherit the nearest ancestor stroke carried by the walk context. This
    // mirrors resolver.getBoxExtras inheritance without forcing providers to re-resolve ancestry.
    const inheritedStroke = effectiveStyle.textStroke || ctx.inheritedTextStroke || null;
    const inheritedTextFill = (effectiveStyle.backgroundClip === 'text' && effectiveStyle.textFillColor)
      ? effectiveStyle.textFillColor
      : (ctx.inheritedTextFillColor || null);
    const hasOwnTextFill = effectiveStyle.textFillColor !== null && effectiveStyle.textFillColor !== undefined;
    // M700: text-shadow inherits like text-stroke — the node's own layers win,
    // else the nearest ancestor's (carried by the walk context).
    const inheritedTextShadow = (Array.isArray(effectiveStyle.textShadowRef) && effectiveStyle.textShadowRef.length > 0)
      ? effectiveStyle.textShadowRef
      : (ctx.inheritedTextShadow || null);
    // M871: `::selection` declaration inherits like text-stroke (nearest declared
    // record wins; effective style wins over ancestors).
    const selectionRecord = cloneSelectionStyle(effectiveStyle.selectionStyle)
      || cloneSelectionStyle(ctx.inheritedSelectionStyle || null);
    const textExtras = extrasItemFields(effectiveStyle);
    // M1415: register the text node's parent link (the renderer walks it to
    // the clipped ancestor) and track the effective clip chain for any
    // composite descendant emitted in this subtree.
    const textNodeId = nodeIdOf(node);
    recordNodeAncestry(textNodeId, ctx.parentNodeId, null);
    const savedInheritedClip = activeInheritedClip;
    activeInheritedClip = clipChainFor(resolvedClipShapeOf(effectiveStyle), textNodeId, ctx.inheritedClip || null);
    try {
    // M850: ellipsis paint truncation. Only a layout-flagged box (M740/M790 already truncated
    // the measured line to the container) with a nowrap effective style paints the truncated
    // prefix + trailing ellipsis instead of the full provider run; everything else is legacy.
    const layoutMetrics = getLayoutMetrics(node);
    const ellipsisEdge = layoutMetrics && layoutMetrics.ellipsis
      && !allowsSoftWrapKeyword(effectiveStyle.whiteSpace)
      ? (() => {
        const rect = layoutMetrics.rect;
        const contentW = layoutMetrics.contentW;
        const contentX = layoutMetrics.contentX !== null && layoutMetrics.contentX !== undefined
          ? layoutMetrics.contentX
          : rect.x;
        let edge = contentW !== null ? contentX + contentW : rect.x + rect.w;
        if (ctx.clipScreen) {
          const clipRight = ctx.clipScreen[0] + ctx.clipScreen[2] + viewport.scrollX;
          edge = Math.min(edge, clipRight);
        }
        return edge;
      })()
      : null;
    const ellipsisText = ellipsisEdge !== null && layoutMetrics ? layoutMetrics.ellipsisText : null;
    for (const rawRun of runs) {
      const cut = ellipsisEdge !== null
        ? truncateRunGlyphs(
          rawRun,
          ellipsisEdge,
          () => resolveEllipsisGlyph(rawRun, provider, providerCtx, effectiveStyle),
          ellipsisText,
        )
        : { run: rawRun, truncated: false };
      const run = cut.run;
      const runRectScreen = toScreenRect(run.rect, viewport);
      if (!rectIntersectsClip(runRectScreen, ctx.clipScreen)) continue;
      const baseColor = run.color ? run.color.slice() : effectiveStyle.color.slice();
      const runDecoration = resolveDecorationForPaint(
        run.textDecoration, null, effectiveStyle.fontSize, rootFontSize, baseColor, null,
      );
      // M871: selection flags over the run's (possibly truncated) glyphs; the
      // highlight boxes paint BEFORE the glyphs and the glyphs themselves
      // recolor when the `::selection` record declares a `color`. On an
      // ellipsis-truncated run the flags resolve against the *pre-truncation*
      // run — the surviving prefix glyphs keep their declared flags/ranges,
      // the synthesized ellipsis quad is never selected, and a range reaching
      // past the prefix paints only its in-bounds part.
      const selectionFlags = cut.truncated
        ? (() => {
          const fullFlags = selectionFlagsForRun(rawRun, node);
          // The truncated run's last glyph is the synthesized ellipsis quad
          // (present whenever anything painted); it is never selected.
          const isEllipsisQuad = (i) => i === run.glyphs.length - 1 && run.glyphs.length > 0 && rawRun.glyphs.length > run.glyphs.length - 1;
          return run.glyphs.map((glyph, i) => !isEllipsisQuad(i) && fullFlags[i] === true);
        })()
        : selectionFlagsForRun(run, node);
      const selectionSegments = selectionSegmentsForRun(run, selectionFlags);
      emitSelectionHighlights(
        selectionSegments, selectionRecord, nodeIdOf(node), opacity, ctx.clipScreen, IDENTITY_MATRIX, effectiveStyle.fontSize, null,
      );
      const selectionColor = selectionRecord && selectionRecord.color
        ? selectionRecord.color
        : null;
      const paintedGlyphs = [];
      let firstGlyphIndex = -1;
      let firstGlyphDecoration = null;
      let glyphIndex = -1;
      for (const glyph of run.glyphs) {
        glyphIndex += 1;
        const glyphScreen = toScreenRect(glyph.rect, viewport);
        if (!rectIntersectsClip(glyphScreen, ctx.clipScreen)) continue;
        const glyphFill = (glyph.textFillColor || run.textFillColor || (hasOwnTextFill ? effectiveStyle.textFillColor : inheritedTextFill) || null);
        // M791: gradient-through-glyphs — only when the owning element clips its background to text.
        // A declared solid fill still wins (Chrome paints text-fill-color over the clipped background).
        const glyphGradient = (!glyphFill && activeTextGradient)
          ? { ...activeTextGradient.gradient, stops: activeTextGradient.gradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) }
          : null;
        const gradColor = (!glyphFill && activeTextGradient) ? textGradientColorAt(glyph.rect) : null;
        const glyphBase = glyphFill ? glyphFill : (gradColor || (glyph.color ? glyph.color : baseColor));
        const color = glyphBase.slice();
        // M871: a declared `::selection` color recolors selected glyphs (a solid
        // text-fill/gradient fill still wins, mirroring the clip:text precedence).
        const glyphSelected = selectionFlags[glyphIndex] === true;
        if (glyphSelected && selectionColor && !glyphFill) {
          color[0] = selectionColor[0];
          color[1] = selectionColor[1];
          color[2] = selectionColor[2];
          color[3] = selectionColor[3];
        }
        color[3] = clamp01(color[3] * opacity);
        const textureRef = glyph.textureRef !== null && glyph.textureRef !== undefined ? glyph.textureRef : (run.textureRef !== null && run.textureRef !== undefined ? run.textureRef : 0);
        const glyphStroke = scaledStroke(glyph.textStroke || run.textStroke || inheritedStroke, opacity);
        const glyphTextShadow = scaledTextShadows(
          glyph.textShadow !== undefined ? glyph.textShadow
            : (run.textShadow !== undefined ? run.textShadow : inheritedTextShadow),
          opacity,
        );
        const index = emitItem({
          kind: RENDER_KIND.GLYPH,
          role: 'glyph',
          nodeId: nodeIdOf(node),
          rect: glyphScreen,
          radius: ZERO4,
          color,
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: IDENTITY_MATRIX,
          clipRect: ctx.clipScreen,
          textureRef,
          texOrAtlasPage: textureRef,
          glyphUvs: glyph.uvs || DEFAULT_UV,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          fontSize: effectiveStyle.fontSize,
          letterSpacing: effectiveStyle.letterSpacing,
          text: run.text,
          ...(glyphStroke ? { textStroke: glyphStroke } : null),
          ...(glyphFill ? { textFillColor: glyphFill.slice() } : null),
          ...(glyphGradient ? { textGradient: glyphGradient } : null),
          ...(glyphTextShadow ? { textShadow: glyphTextShadow } : null),
          ...(textExtras || {}),
          ...(cut.truncated ? { ellipsis: true } : null),
          ...(glyphSelected ? { selected: true } : null),
        });
        paintedGlyphs.push(glyph);
        if (firstGlyphIndex < 0) {
          firstGlyphIndex = index;
          // M850: the first painted glyph's own decoration (when declared) wins run-wide.
          firstGlyphDecoration = resolveDecorationForPaint(
            glyph.textDecoration, null, effectiveStyle.fontSize, rootFontSize, glyph.color || baseColor, null,
          );
        }
      }
      if (firstGlyphIndex >= 0) {
        textRuns.push({
          text: run.text,
          rect: runRectScreen,
          glyphCount: run.glyphCount,
          source: 'air',
          instanceIndex: firstGlyphIndex,
          ...(cut.truncated ? { ellipsis: true } : null),
        });
        // M850: bars paint after the run's glyphs. Precedence: first painted glyph >
        // run > effective style > inherited ancestor record (mirrors text-stroke).
        const ownStyleDecoration = cloneTextDecoration(effectiveStyle.textDecoration);
        const styleDecoration = ownStyleDecoration
          ? resolveDecorationForPaint(undefined, ownStyleDecoration, effectiveStyle.fontSize, rootFontSize, effectiveStyle.color, null)
          : null;
        const decorationRecord = firstGlyphDecoration !== null ? firstGlyphDecoration
          : (runDecoration !== null ? runDecoration
            : (styleDecoration || cloneTextDecoration(ctx.inheritedTextDecoration || null)));
        if (decorationRecord && decorationRecord.lines.length > 0) {
          emitTextDecorationBars(
            textDecorationBars(decorationRecord, paintedGlyphs, effectiveStyle.fontSize),
            decorationRecord, baseColor, nodeIdOf(node), opacity, ctx.clipScreen, IDENTITY_MATRIX, effectiveStyle.fontSize, null,
          );
        }
      }
    }
    } finally {
      activeInheritedClip = savedInheritedClip;
    }
  }

  function visit(node, ctx) {
    if (!node || typeof node !== 'object') return;
    if (ctx.depth > MAX_DEPTH) return;
    if (isTextNode(node)) {
      visitTextNode(node, ctx);
      return;
    }
    const rawStyle = getRawStyle(node);
    const style = sampledStyleFor(getStyle(node), node, undefined);
    if (style.display === DISPLAY.NONE) return;
    const nodeId = nodeIdOf(node);
    const blendInfo = resolveBlendIsolationForStyle(style, nodeId);
    const rect = getLayoutRect(node);
    // M1242: a subtree excluded from layout (no box in the layout map — the
    // air-layout contract produces no LayoutBox under `display:none`) must
    // not paint text even when this element's own computed display is not
    // `none` (display is not inherited, so descendants of a hidden ancestor
    // still compute `inline`/`block`). The walk context carries whether any
    // ancestor above this element has a layout box (`ctx.ancestorHasLayout`)
    // and whether the box-generating chain is still intact
    // (`ctx.boxChainIntact`): once an ancestor has a box, a box-generating
    // element (block-level display — inline elements legitimately have no
    // own box) with no box was excluded from layout; its subtree is pruned
    // here and the break is latched into the child context for text.
    // Chains with no box anywhere above the root (provider-only fixtures
    // with no layout pass) keep the legacy paint path.
    const hasLaidOutAncestor = ctx.hasLaidOutAncestor === true || !!rect;
    const isInlineLevel = style.display === DISPLAY.INLINE
      || style.display === DISPLAY.INLINE_TABLE
      || style.display === DISPLAY.TABLE_COLUMN
      || style.display === DISPLAY.TABLE_COLUMN_GROUP;
    // A null-box box-generating element prunes its subtree only when the
    // whole subtree is box-free (true `display:none` exclusion); a missing
    // box with laid-out descendants (partial fixture) keeps painting.
    const boxChainIntact = ctx.boxChainIntact !== false
      && (!ctx.ancestorHasLayout || !!rect || isInlineLevel || subtreeHasLayoutBox(node));
    if (!boxChainIntact && ctx.ancestorHasLayout === true && ctx.boxChainIntact !== false) return;
    const visible = style.visibilityExplicit ? style.visibility === VISIBILITY.VISIBLE : ctx.visible !== false;
    const elementFilterState = elementFilterStateFor(style);
    const ownBlendGroup = blendInfo.mixBlendMode !== 'normal' || blendInfo.isolation === 'isolate';
    const ownIsolationTrigger = ownBlendGroup || elementFilterState !== null || style.backdropBlur > 0;
    const opacityGroup = style.opacity < 1 && (ownIsolationTrigger || subtreeHasOpacityIsolationTrigger(node));
    const formsGroup = ownBlendGroup || opacityGroup;
    // M1474 R1: the opacity suppression below is only valid when a group
    // boundary is actually emitted for this element. Invisible elements and
    // zero-size / unlaid-out wrappers with painting descendants emit no
    // boundary, so they keep the legacy per-item multiplication
    // (`ctx.opacity * style.opacity`) — otherwise the element's own opacity
    // would be silently dropped from overflowing / visibility: visible
    // descendants. When the boundary IS emitted, all accumulated opacity
    // (incoming ctx.opacity + this element's style.opacity) is applied ONCE
    // at the group composite (`groupOpacity`) and the group content paints at
    // full alpha, so child/item colors never pre-multiply the group alpha and
    // a nested blend group under an ungrouped ancestor opacity never squares
    // its alpha (0.5 content * 0.5 group).
    const groupEmitted = formsGroup && visible && rect && rect.w > 0 && rect.h > 0;
    const opacity = groupEmitted ? 1 : clamp01(ctx.opacity * style.opacity);
    const groupOpacity = groupEmitted ? clamp01(ctx.opacity * style.opacity) : opacity;
    const ownResolvedClip = resolvedClipShapeOf(style);
    recordNodeAncestry(nodeId, ctx.parentNodeId, ownResolvedClip);
    const inheritedClip = clipChainFor(ownResolvedClip, nodeId, ctx.inheritedClip || null);
    const savedInheritedClip = activeInheritedClip;
    activeInheritedClip = inheritedClip;
    let groupDescriptor = null;
    let groupScreen = null;
    let groupClipScreen = null;
    let groupMatrix = IDENTITY_MATRIX;
    try {
    const { matrix: localMatrix, bakedShift } = elementLocalTransform(node, style, rect, false);
    groupMatrix = localMatrix;
    const styleExtras = extrasItemFields(style);
    // M1474: emit the group-open boundary before this element's own paint so
    // the [itemStart, itemEnd) range covers own paint + backdrop + filter
    // items + descendants; the matching close item is emitted in `finally`.
    if (groupEmitted) {
      groupScreen = toScreenRect(rect, viewport);
      groupClipScreen = ctx.clipScreen;
      groupDescriptor = openGroupBoundary(nodeId, style, rect, groupScreen, groupClipScreen, localMatrix, groupOpacity, blendInfo.mixBlendMode, blendInfo.isolation, null, styleExtras);
    }

    const savedTextGradient = activeTextGradient;
    if (visible && rect && rect.w > 0 && rect.h > 0) {
      const screen = toScreenRect(rect, viewport);
      const paintRect = bakedShift && (bakedShift[0] !== 0 || bakedShift[1] !== 0)
        ? { x: rect.x - bakedShift[0], y: rect.y - bakedShift[1], w: rect.w, h: rect.h }
        : rect;
      const paintScreen = paintRect === rect ? screen : toScreenRect(paintRect, viewport);
      const clipScreen = ctx.clipScreen;
      if (rectIntersectsClip(screen, clipScreen)) {
        paintBoxSurface(node, style, paintRect, paintScreen, clipScreen, localMatrix, opacity, styleExtras, null);
        if (activeTextGradient && paintRect !== rect) {
          activeTextGradient = { ...activeTextGradient, rect };
        }
      } else if (style.backgroundClip === 'text') {
        // M791: culled element box — publish its clipped-text gradient frame for descendant text.
        const resolved = textGradientForStyle(style, node, null, rect);
        if (resolved) activeTextGradient = { gradient: resolved.gradient, geometry: resolved.geometry, rect };
      }
    }

    // M764: an <svg> interior is serialized into its raster resource, so its
    // subtree (paths, shapes, text) must never paint as boxes/glyphs. When the
    // node resolves to an emitted svg quad, stop here — the raster covers the
    // whole box. Without a resolvable key/resource the legacy walk continues
    // unchanged (byte-identical plans for bridge-less callers).
    if (visible && rect && rect.w > 0 && rect.h > 0 && isSvgNode(node)) {
      const svgKey = resolveSvgResourceKey(node);
      if (typeof svgKey === 'string' && svgKey !== '' && resolveResource(resourceMap, svgKey)) {
        activeTextGradient = savedTextGradient;
        return;
      }
    }

    let childClip = ctx.clip;
    let childClipScreen = ctx.clipScreen;
    if (rect) {
      // M710: degenerate-clip rescue applies only near the root (root + body
      // layer); deeper zero-size overflow clippers keep culling as before.
      const subtreeExtent = ctx.depth <= 1 ? subtreeExtentRect(node, getLayoutRect) : null;
      const ownClip = contentClipRect(rect, style, ctx.clip, subtreeExtent);
      if (ownClip !== ctx.clip) {
        childClip = ownClip;
        childClipScreen = [ownClip.x - viewport.scrollX, ownClip.y - viewport.scrollY, ownClip.w, ownClip.h];
      }
    }
    const children = childrenOf(node);
    const pseudoBuckets = pseudoInputActive ? pseudoBucketsFor(node) : null;
    if (children.length === 0 && !pseudoBuckets) {
      activeTextGradient = savedTextGradient;
      return;
    }
    const childCtx = {
      clip: childClip,
      clipScreen: childClipScreen,
      // M1415: tree clip context + parent node id for descendants/pseudos.
      inheritedClip,
      parentNodeId: nodeId,
      opacity,
      visible,
      inheritedTextStroke: style.textStroke || ctx.inheritedTextStroke || null,
      inheritedTextFillColor: (style.textFillColor !== null && style.textFillColor !== undefined)
        ? style.textFillColor
        : (ctx.inheritedTextFillColor || null),
      // M700: text-shadow inherits like text-stroke (nearest non-empty wins).
      inheritedTextShadow: (Array.isArray(style.textShadowRef) && style.textShadowRef.length > 0)
        ? style.textShadowRef
        : (ctx.inheritedTextShadow || null),
      // M850: text-decoration propagates to descendants (nearest declared record wins),
      // keeping the originating element's color unless a closer decoration overrides it.
      inheritedTextDecoration: (() => {
        const own = cloneTextDecoration(style.textDecoration);
        if (own) return resolveDecorationForPaint(undefined, own, style.fontSize, rootFontSize, style.color, null);
        return ctx.inheritedTextDecoration || null;
      })(),
      // M871: `::selection` declaration inherits the same way.
      inheritedSelectionStyle: cloneSelectionStyle(style.selectionStyle) || ctx.inheritedSelectionStyle || null,
      parentStyle: style,
      parentRawStyle: rawStyle,
      parentLayoutRect: rect,
      // M1242: whether this element or an ancestor has a layout box, and
      // whether any ancestor above this element has one.
      hasLaidOutAncestor,
      ancestorHasLayout: ctx.ancestorHasLayout === true || !!rect,
      boxChainIntact,
      depth: ctx.depth + 1,
    };
    if (!pseudoBuckets) {
      for (const child of classifyChildren(children, getStyle)) visit(child, childCtx);
      activeTextGradient = savedTextGradient;
      return;
    }
    for (const entry of orderPaintEntries(children, pseudoBuckets, getStyle)) {
      if (entry.pseudoEntry) visitPseudo(entry.pseudoEntry, childCtx);
      else visit(entry.child, childCtx);
    }
    activeTextGradient = savedTextGradient;
    } finally {
      if (groupDescriptor) {
        closeGroupBoundary(groupDescriptor, nodeId, style, rect, groupScreen, groupClipScreen, groupMatrix, groupOpacity, blendInfo.mixBlendMode, blendInfo.isolation, null);
      }
      activeInheritedClip = savedInheritedClip;
    }
  }

  if (pseudoResolver) collectResolverPseudoEntries(root);

  visit(root, {
    clip: null,
    clipScreen: null,
    inheritedClip: null,
    parentNodeId: -1,
    opacity: 1,
    visible: true,
    inheritedTextStroke: null,
    inheritedTextShadow: null,
    inheritedTextDecoration: null,
    inheritedSelectionStyle: null,
    parentStyle: null,
    parentRawStyle: null,
    parentLayoutRect: null,
    hasLaidOutAncestor: false,
    ancestorHasLayout: false,
    boxChainIntact: true,
    depth: 0,
  });

  const pageSet = new Set();
  for (const item of items) pageSet.add(item.texOrAtlasPage);
  const texturePages = [...pageSet].sort((a, b) => a - b);

  const plan = {
    items,
    boxes,
    textRuns,
    images,
    backdropBlurs,
    filters,
    groups,
    backgroundLayers: backgroundLayersMirror,
    backgroundClipText: backgroundClipTextMirror,
    // M850: mirror of every text-decoration bar item ({ nodeId, itemIndex, line, style,
    // rect, color, thickness }, plus `pseudo` for pseudo content). Empty for plans
    // without a declared decoration, keeping legacy plans unaffected apart from this [].
    textDecorations,
    // M871: mirror of every `::selection` highlight BOX item ({ nodeId, itemIndex,
    // rect, color, backgroundColor, foregroundColor? }, plus `pseudo` for pseudo content).
    // Empty for plans without selected glyphs, keeping legacy plans unaffected
    // apart from this [].
    selectionHighlights,
    itemCount: items.length,
    texturePages,
    gradTable: gradientTable.build(),
    viewport,
  };
  // M1415: publish tree clip ancestry only for plans that actually declare
  // resolved clip-path geometry, so clip-free plans keep their exact prior
  // field set (byte-identical JSON / snapshots).
  if (sawResolvedClip) {
    plan.nodeParentIds = Object.fromEntries(nodeParentIds);
    plan.nodeClipShapes = Object.fromEntries(nodeClipShapes);
  }
  if (animationSamplingActive && animationSampleCount > 0) {
    Object.defineProperty(plan, AIR_PLAN_ANIMATION_META, {
      value: Object.freeze({
        count: animationSampleCount,
        runningCount: animationRunningSampleCount,
        timeMs: animationTimeMs,
      }),
      enumerable: false,
    });
  }
  if (transitionSamplingActive && transitionSampleCount > 0) {
    Object.defineProperty(plan, AIR_PLAN_TRANSITION_META, {
      value: Object.freeze({
        count: transitionSampleCount,
        runningCount: transitionRunningSampleCount,
        trackCount: transitionTrackCount,
        startedCount: transitionStartedCount,
        retargetedCount: transitionRetargetedCount,
        settledCount: transitionSettledCount,
        timeMs: transitionTimeMs,
        originMs: transitionStartMs,
      }),
      enumerable: false,
    });
  }
  return plan;
  } finally {
    disposePlanAnimSession();
  }
}

/**
 * Pure: map one RenderPlan item into named contract instance fields (`aPosSize` ... `aUVRect`).
 * `item.extra` / `item.flags` / `item.uvRect` already carry the shader slot values (see module header).
 */
export function renderPlanItemToInstanceFields(item) {
  if (!item || typeof item !== 'object') throw new TypeError('renderPlanItemToInstanceFields: item is required');
  const rect = Array.isArray(item.rect) && item.rect.length >= 4 ? item.rect : [0, 0, 0, 0];
  const values = [0, 1, 2, 3].map((i) => finiteOr(Number(rect[i]), 0));
  const matrix = Array.isArray(item.matrix) && item.matrix.length === 6
    ? item.matrix.map((v) => finiteOr(Number(v), 0))
    : IDENTITY_MATRIX.slice();
  if (!Array.isArray(item.matrix) || item.matrix.length !== 6) {
    matrix[0] = 1;
    matrix[1] = 0;
    matrix[2] = 0;
    matrix[3] = 1;
    matrix[4] = 0;
    matrix[5] = 0;
  }
  const radius = Array.isArray(item.radius) && item.radius.length >= 4
    ? [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(item.radius[i]), 0)))
    : [0, 0, 0, 0];
  // M1492: vertical ellipse radii travel in item.radiusY; absent means circle
  // (ry mirrors rx), keeping legacy items unchanged.
  const radiusY = Array.isArray(item.radiusY) && item.radiusY.length >= 4
    ? [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(item.radiusY[i]), 0)))
    : radius.slice();
  const color = normalizeColor4(item.color, DEFAULT_COLOR);
  const borderColor = normalizeColor4(item.borderColor, TRANSPARENT);
  const extra = Array.isArray(item.extra) && item.extra.length >= 4
    ? [0, 1, 2, 3].map((i) => finiteOr(Number(item.extra[i]), 0))
    : [0, 0, 0, 0];
  const clip = Array.isArray(item.clipRect) && item.clipRect.length >= 4
    ? [0, 1, 2, 3].map((i) => finiteOr(Number(item.clipRect[i]), 0))
    : NO_CLIP.slice();
  const uvSource = item.glyphUvs || item.uvRect || DEFAULT_UV;
  const uv = Array.isArray(uvSource) && uvSource.length >= 4
    ? [0, 1, 2, 3].map((i) => finiteOr(Number(uvSource[i]), i === 2 || i === 3 ? 1 : 0))
    : DEFAULT_UV.slice();
  const kind = finiteOr(Number(item.kind), RENDER_KIND.BOX);
  const texPage = exactInt(item.texOrAtlasPage !== undefined ? item.texOrAtlasPage : (typeof item.textureRef === 'number' ? item.textureRef : 0), 0);
  const aux = exactInt(item.auxHandle !== undefined ? item.auxHandle : -1, -1);
  let flags = exactInt(item.flags, 0);
  let packedExtra = extra;
  let packedBorderColor = borderColor;
  // M1391: BOX border pattern lives in aExtra[EXTRA_SLOTS.borderPattern] = aExtra[1], read by
  // MAIN_FRAGMENT_SHADER as vExtra.y (int(vExtra.y + 0.5) = borderPattern). Emitted dashed/
  // dotted border items carry the explicit `aExtra` quad; manually built items with only
  // `borderStyle` derive the same slot so the two paths never drift.
  if (kind === RENDER_KIND.BOX || kind === 0) {
    if (Array.isArray(item.aExtra) && item.aExtra.length >= 4) {
      packedExtra = [0, 1, 2, 3].map((i) => finiteOr(Number(item.aExtra[i]), 0));
    } else {
      const pattern = enumFrom(item.borderStyle, BORDER_STYLE_BY_NAME, 0);
      if (pattern === BORDER_STYLE.DASHED || pattern === BORDER_STYLE.DOTTED) {
        packedExtra = [extra[0], pattern, extra[2], extra[3]];
      }
    }
  }
  // M1391 rework: dashed/dotted BOX items pack their per-side widths into the
  // idle aUVRect slot (GLSL vUVRect; see emitItem). Manually built items with
  // `borderWidths` derive the same encoding; uniform dashed packs the
  // all-zero sentinel so the shader's all-equal check stays on the uniform
  // path. Solid BOX UVs are untouched (byte-identical).
  let packedUV = uv;
  if (kind === RENDER_KIND.BOX || kind === 0) {
    const packedPattern = Math.round(finiteOr(packedExtra[1], 0));
    if (packedPattern === BORDER_STYLE.DASHED || packedPattern === BORDER_STYLE.DOTTED) {
      if (Array.isArray(item.borderWidths) && item.borderWidths.length >= 4) {
        const widths4 = [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(item.borderWidths[i]), 0)));
        packedUV = (widths4[0] === widths4[1] && widths4[1] === widths4[2] && widths4[2] === widths4[3])
          ? [0, 0, 0, 0]
          : widths4;
      } else if (!Array.isArray(item.uvRect)) {
        packedUV = [0, 0, 0, 0];
      }
    }
  }
  // M625: GLYPH text-stroke encodes exactly like air-render batch.mjs (flag bit 6,
  // aExtra [width, sdfRadiusPx=1.5, 0, 0], stroke color in aBorderColor). Items without
  // a valid stroke keep their historical flags/extra/borderColor byte-identically.
  if (kind === RENDER_KIND.GLYPH) {
    const stroke = normalizeTextStrokeRecord(item.textStroke);
    if (stroke) {
      flags |= INSTANCE_FLAGS.GLYPH_STROKE;
      packedExtra = [stroke.width, 1.5, 0, 0];
      packedBorderColor = stroke.color;
    }
  }
  // M712: a carried transform-origin token resolves against the item rect into the shader's local
  // origin slots (like `createInstanceFields` in air-render/batch.mjs), so a baked skew/rotate
  // pivots about the origin (CSS default center) instead of the top-left. Absent/invalid origins
  // keep the historical `[0, 0]` slots byte-identically, and explicit `[ox, oy]` / `originX` /
  // `originY` fields on the item win over the token when present.
  let originPx = [0, 0];
  if (item.transformOrigin !== undefined && item.transformOrigin !== null) {
    originPx = resolveTransformOriginPx(item.transformOrigin, values);
  } else if (item.origin !== undefined && item.origin !== null) {
    originPx = resolveTransformOriginPx(item.origin, values);
  }
  if (Array.isArray(item.originPx) && item.originPx.length >= 2) {
    originPx = [finiteOr(Number(item.originPx[0]), 0), finiteOr(Number(item.originPx[1]), 0)];
  } else if (item.originX !== undefined || item.originY !== undefined) {
    originPx = [finiteOr(Number(item.originX), 0), finiteOr(Number(item.originY), 0)];
  }
  return {
    aPosSize: values,
    aMatLoc1: [matrix[0], matrix[1], matrix[2], matrix[3]],
    aMatLoc2: [matrix[4], matrix[5], originPx[0], originPx[1]],
    aRadius: radius,
    aRadiusY: radiusY,
    aColor: color,
    aParams: [kind, Math.max(0, texPage), aux, flags],
    aExtra: packedExtra,
    aBorderColor: packedBorderColor,
    aClipRect: clip,
    aUVRect: packedUV,
  };
}

export function isBackdropBlurRenderItem(item) {
  if (!item || typeof item !== 'object') return false;
  const kind = item.kind;
  if (kind === RENDER_KIND.BACKDROP_BLUR || kind === 'BACKDROP_BLUR' || kind === 'backdrop-blur') return true;
  return (kind === undefined || kind === null) && (item.role === 'backdrop-blur' || item.blur !== undefined || item.backdropBlur !== undefined);
}

/**
 * Pure (M851): whether a plan item is an element-`filter` composite item
 * (role `'filter'` carrying a `buildFilterState` descriptor). Kind alone is
 * not sufficient — `RENDER_KIND.LAYER_QUAD` is shared — so the check requires
 * the filter role plus a stepwise state (or a `steps`/`filterAlpha` descriptor
 * in the composite `filter` passthrough shape).
 */
export function isFilterRenderItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.role !== 'filter' && item.role !== 'FILTER_FILTER') return false;
  const state = item.filterState !== undefined && item.filterState !== null ? item.filterState : item.filter;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  return Array.isArray(state.steps)
    || state.filterAlpha !== undefined
    || state.needsOffscreenPass !== undefined
    || state.clampEachStep !== undefined
    || (typeof state.state === 'object' && state.state !== null && Array.isArray(state.state.steps));
}

/**
 * Pure (M1474): whether a plan item is a CSS group-isolation boundary marker
 * (`group-open` / `group-close`). Group markers are composite-pass inputs like
 * filter items and are excluded from renderer draw views.
 */
export function isGroupRenderItem(item) {
  if (!item || typeof item !== 'object') return false;
  return item.role === GROUP_ROLE_OPEN || item.role === GROUP_ROLE_CLOSE
    || item.groupBoundary === 'open' || item.groupBoundary === 'close';
}

/**
 * Pure (M1474): collect the group descriptors of a plan (mirror `plan.groups`
 * when present, else scan items for group boundary markers and pair them by
 * groupId). Returns `[{ item, itemIndex }]` for item scans or the plan's group
 * mirror entries unchanged.
 */
export function collectGroupItems(planOrItems) {
  if (planOrItems && typeof planOrItems === 'object' && !Array.isArray(planOrItems) && Array.isArray(planOrItems.groups)) {
    return planOrItems.groups;
  }
  const list = Array.isArray(planOrItems)
    ? planOrItems
    : (planOrItems && typeof planOrItems === 'object' && Array.isArray(planOrItems.items) ? planOrItems.items : null);
  if (!list) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (isGroupRenderItem(item)) out.push({ item, itemIndex: i });
  }
  return out;
}

/**
 * Pure (M851): collect every element-`filter` composite item in a plan (or
 * items array) as `{ item, itemIndex }` entries, mirroring
 * air-composite `collectBackdropBlurItems`. Bare item records with a top-level
 * `steps` array and `role: 'filter'` are accepted; anything else yields [].
 */
export function collectFilterItems(planOrItems) {
  let list = null;
  if (Array.isArray(planOrItems)) list = planOrItems;
  else if (planOrItems && typeof planOrItems === 'object' && Array.isArray(planOrItems.items)) list = planOrItems.items;
  else if (planOrItems && typeof planOrItems === 'object' && Array.isArray(planOrItems.filters)) list = planOrItems.filters;
  if (!list) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item === null || item === undefined) continue;
    if (isFilterRenderItem(item)) out.push({ item, itemIndex: i });
    else if (item && typeof item === 'object' && item.role === 'filter' && Array.isArray(item.steps)) {
      out.push({ item, itemIndex: i });
    }
  }
  return out;
}

/**
 * Pure: derive the renderer draw view of a RenderPlan. `RENDER_KIND.BACKDROP_BLUR` items are consumed by
 * the composite pass (`plan.items` / `plan.backdropBlurs`), never drawn as textured quads by `air-render`:
 * they are removed from the draw items and instance pack, and `boxes` / `textRuns` / `images` indices are
 * remapped to the remaining draw items. Plans without backdrop-blur items are returned unchanged (same
 * reference), keeping legacy draw inputs byte-compatible. M851: element-`filter` composite items
 * (`LAYER_QUAD` role `'filter'`) are excluded the same way (`plan.filters` keeps full-plan indices), so
 * `air-render` never draws a filter composite quad; plans with neither are returned unchanged.
 * M1474: CSS group-isolation boundary markers (`group-open` / `group-close`, mirrored in
 * `plan.groups` with full-plan item indices) are excluded the same way. Optional
 * `options.excludeGroupContent === true` additionally excludes items inside every
 * `plan.groups` `[itemStart, itemEnd)` range (and their mirrors) when the composite hook
 * paints group content into its group FBOs itself (`ownsGroupContent`); absent, group
 * content stays in the draw view for hooks without a group executor.
 */
export function createDrawRenderPlan(plan, options = undefined) {
  if (!plan || typeof plan !== 'object') return plan;
  const items = Array.isArray(plan.items) ? plan.items : [];
  const isCompositeMarker = (item) => isBackdropBlurRenderItem(item) || isFilterRenderItem(item) || isGroupRenderItem(item);
  // M1474 group-FBO ownership: when the composite hook executes group
  // boundaries itself (`excludeGroupContent`), items inside any `plan.groups`
  // `[itemStart, itemEnd)` range are excluded from the renderer draw view so
  // group content is painted once — into the group FBO by `applyGroups(ctx)`.
  // Default (option absent) keeps the historical draw view byte-identical.
  const excludeGroupContent = Boolean(options && typeof options === 'object' && options.excludeGroupContent === true);
  let excludedGroupIndices = null;
  if (excludeGroupContent && Array.isArray(plan.groups) && plan.groups.length > 0) {
    for (const group of plan.groups) {
      if (!group || typeof group !== 'object') continue;
      const start = Number.isInteger(group.itemStart) ? Math.max(0, group.itemStart) : null;
      const end = Number.isInteger(group.itemEnd) ? Math.min(items.length, group.itemEnd) : null;
      if (start === null || end === null || end <= start) continue;
      if (excludedGroupIndices === null) excludedGroupIndices = new Set();
      for (let i = start; i < end; i += 1) excludedGroupIndices.add(i);
    }
  }
  const isExcludedItem = (item, index) => isCompositeMarker(item)
    || (excludedGroupIndices !== null && excludedGroupIndices.has(index));
  let excludedCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (isExcludedItem(items[i], i)) excludedCount += 1;
  }
  if (excludedCount === 0) return plan;
  const indexMap = new Int32Array(items.length).fill(-1);
  const drawItems = [];
  const pageSet = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isExcludedItem(item, i)) continue;
    indexMap[i] = drawItems.length;
    drawItems.push(item);
    pageSet.add(item && Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0);
  }
  const remap = (index) => (Number.isInteger(index) && index >= 0 && index < indexMap.length && indexMap[index] >= 0
    ? indexMap[index]
    : index);
  const remapEntry = (entry, key) => {
    if (!entry || !Number.isInteger(entry[key])) return entry;
    if (excludedGroupIndices !== null && excludedGroupIndices.has(entry[key])) return null;
    return { ...entry, [key]: remap(entry[key]) };
  };
  const remapList = (list, key) => (Array.isArray(list)
    ? list.map((entry) => remapEntry(entry, key)).filter((entry) => entry !== null)
    : list);
  const boxes = remapList(plan.boxes, 'itemIndex');
  const textRuns = remapList(plan.textRuns, 'instanceIndex');
  // M850: decoration bar indices remap like textRuns so a draw view never points at a
  // dropped backdrop-blur slot.
  const textDecorations = remapList(plan.textDecorations, 'itemIndex');
  // M871: selection highlight indices remap the same way.
  const selectionHighlights = remapList(plan.selectionHighlights, 'itemIndex');
  const images = remapList(plan.images, 'itemIndex');
  const backgroundLayers = Array.isArray(plan.backgroundLayers)
    ? plan.backgroundLayers.map((entry) => {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) return entry;
      const layers = entry.layers
        .map((layer) => remapEntry(layer, 'itemIndex'))
        .filter((layer) => layer !== null);
      if (entry.layers.length > 0 && layers.length === 0) return null;
      return { ...entry, layers };
    }).filter((entry) => entry !== null)
    : plan.backgroundLayers;
  return {
    ...plan,
    items: drawItems,
    boxes,
    textRuns,
    textDecorations,
    selectionHighlights,
    images,
    backgroundLayers,
    itemCount: drawItems.length,
    texturePages: [...pageSet].sort((a, b) => a - b),
  };
}

// M1420: prepacked clip-path resolution. packRenderPlan output is consumed
// directly by the renderer whenever its legacy-repack gate is skipped (for
// example runtime cumulative backdrop-segment views, where the packed prefix
// count differs from the full draw-view item count), so the packer itself
// interns concrete clip shapes into the clip data-texture table, stamps
// CLIP_PATH + the row slot in aParams[2..3], and returns the table descriptor
// as `clipTable`. Resolution mirrors renderer.mjs M788 R2 / M1415: an item's
// own resolvedClipPath wins, an explicit clipSlot/clipHandle is caller-owned,
// plain descendants inherit through the plan tree ancestry maps
// (nodeParentIds / nodeClipShapes) when published, else the paint-order /
// bbox containment fallback. Clip-free plans (no resolved shapes, no clip
// slots, no ancestry shapes) skip this pass and keep their exact prior result
// shape and byte-identical packed buffer.
//
// M1420 P2-1: the shared builder context rides the caller's options object as
// an enumerable own Symbol property so host `target` packOptions spreads
// (`{ ...basePackOptions, target: scratch }`, runtime.mjs full/draw/segment
// packs) copy the same context reference and keep slot numbering stable across
// every segment of one frame. The Symbol is enumerable so object spread copies
// it; options objects that cannot be mutated (Object.freeze / sealed / hostile
// hosts) fall back to a WeakMap keyed by a plan-carried ancestry object
// (`nodeClipShapes` / `nodeParentIds`, shared by identity across segment and
// draw views) and then by the options object identity — never throwing.
const PACK_CLIP_CTX_SYMBOL = Symbol('airRuntime.clipPackContext');
const sharedPackClipBuilders = new WeakMap();

function packClipContextOf(clipOptions) {
  if (!clipOptions || typeof clipOptions !== 'object') return null;
  try {
    if (!Object.prototype.hasOwnProperty.call(clipOptions, PACK_CLIP_CTX_SYMBOL)) return null;
    const ctx = clipOptions[PACK_CLIP_CTX_SYMBOL];
    if (ctx && typeof ctx === 'object'
      && ctx.builder && typeof ctx.builder.addShape === 'function'
      && typeof ctx.builder.build === 'function') {
      return ctx;
    }
  } catch (_packClipCtxReadError) { /* hostile options: treat as absent */ }
  return null;
}

function attachPackClipContext(clipOptions, builder) {
  if (!clipOptions || typeof clipOptions !== 'object') return;
  try {
    clipOptions[PACK_CLIP_CTX_SYMBOL] = { builder };
  } catch (_packClipCtxWriteError) { /* frozen/sealed/hostile options: WeakMap fallback */ }
}

function packClipItemPick(item, key) {
  if (!item || typeof item !== 'object') return undefined;
  try {
    if (Object.prototype.hasOwnProperty.call(item, key) && item[key] !== undefined) return item[key];
    const inner = item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields) ? item.fields : null;
    if (inner && Object.prototype.hasOwnProperty.call(inner, key) && inner[key] !== undefined) return inner[key];
  } catch (_packClipPickError) { /* hostile getter: treat as absent */ }
  return undefined;
}

function packClipItemInfo(item) {
  const info = { shape: null, hasSignal: false, hasSlot: false, slot: null };
  if (!item || typeof item !== 'object') return info;
  try {
    const shape = packClipItemPick(item, 'resolvedClipPath');
    if (shape !== undefined && shape !== null) {
      info.shape = shape;
      info.hasSignal = true;
    }
    const symbolic = packClipItemPick(item, 'clipPath');
    if (symbolic !== undefined && symbolic !== null) info.hasSignal = true;
    let slotRaw = packClipItemPick(item, 'clipSlot');
    if (slotRaw === undefined) slotRaw = packClipItemPick(item, 'clipHandle');
    if (typeof slotRaw === 'number' && Number.isFinite(slotRaw) && Math.round(slotRaw) >= 0) {
      info.slot = Math.round(slotRaw);
      info.hasSlot = true;
    }
  } catch (_packClipInfoError) { /* hostile item: keep no-signal */ }
  return info;
}

function packClipItemNodeId(item) {
  const raw = packClipItemPick(item, 'nodeId');
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return -1;
}

function packClipLookup(map, key) {
  if (map === null || map === undefined) return undefined;
  try {
    if (typeof map.get === 'function') return map.get(key);
    if (typeof map !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
    const asString = String(key);
    if (Object.prototype.hasOwnProperty.call(map, asString)) return map[asString];
    if (typeof key === 'string') {
      const asNumber = Number(key);
      if (Number.isInteger(asNumber) && Object.prototype.hasOwnProperty.call(map, asNumber)) return map[asNumber];
    }
  } catch (_packClipLookupError) { /* hostile map: treat as absent */ }
  return undefined;
}

function packClipAncestryOf(plan) {
  if (!plan || typeof plan !== 'object' || ArrayBuffer.isView(plan) || Array.isArray(plan)) return null;
  try {
    const parents = plan.nodeParentIds !== undefined && plan.nodeParentIds !== null ? plan.nodeParentIds : null;
    const shapes = plan.nodeClipShapes !== undefined && plan.nodeClipShapes !== null ? plan.nodeClipShapes : null;
    if (parents === null && shapes === null) return null;
    return { nodeParentIds: parents, nodeClipShapes: shapes };
  } catch (_packClipAncestryError) {
    return null;
  }
}

function packClipAncestryHasShapes(ancestry) {
  if (!ancestry || ancestry.nodeClipShapes === null || ancestry.nodeClipShapes === undefined) return false;
  try {
    const shapes = ancestry.nodeClipShapes;
    if (typeof shapes.get === 'function' && typeof shapes.size === 'number') return shapes.size > 0;
    return Object.keys(shapes).length > 0;
  } catch (_packClipShapesError) {
    return false;
  }
}

function packClipTreeShape(nodeId, ancestry) {
  if (!ancestry || typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId < 0) return null;
  let current = nodeId;
  for (let depth = 0; depth < 2048; depth += 1) {
    const shape = packClipLookup(ancestry.nodeClipShapes, current);
    if (shape !== undefined && shape !== null && typeof shape === 'object') return shape;
    const parent = packClipLookup(ancestry.nodeParentIds, current);
    if (parent === undefined || parent === null || parent === -1 || parent === '-1') return null;
    if (typeof parent !== 'number' && typeof parent !== 'string') return null;
    const next = typeof parent === 'string' && /^-?\d+$/.test(parent) ? Number(parent) : parent;
    if (next === current) return null;
    current = next;
  }
  return null;
}

function packClipItemRect(item) {
  const readRect = (value) => {
    if (!value || typeof value !== 'object') return null;
    if (typeof value.length === 'number' && value.length >= 4) {
      const r = [Number(value[0]), Number(value[1]), Number(value[2]), Number(value[3])];
      return r.every(Number.isFinite) ? r : null;
    }
    const r = [
      Number(value.x !== undefined ? value.x : value.left),
      Number(value.y !== undefined ? value.y : value.top),
      Number(value.w !== undefined ? value.w : (value.width !== undefined ? value.width : 0)),
      Number(value.h !== undefined ? value.h : (value.height !== undefined ? value.height : 0)),
    ];
    return r.every(Number.isFinite) ? r : null;
  };
  try {
    return readRect(packClipItemPick(item, 'clipBox')) || readRect(packClipItemPick(item, 'rect'));
  } catch (_packClipRectError) {
    return null;
  }
}

function packClipRectsOverlap(a, b) {
  if (!a || !b) return false;
  return a[0] <= b[0] + b[2] && b[0] <= a[0] + a[2] && a[1] <= b[1] + b[3] && b[1] <= a[1] + a[3];
}

function packClipLegacyInherited(items) {
  const inherited = new Map();
  const stack = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const info = packClipItemInfo(item);
    const rect = packClipItemRect(item);
    if (!info.hasSignal && !info.hasSlot) {
      while (stack.length > 0 && rect && !packClipRectsOverlap(rect, stack[stack.length - 1].rect)) stack.pop();
      if (rect && stack.length > 0) inherited.set(i, stack[stack.length - 1].shape);
    }
    if (info.shape !== null) {
      stack.push({ shape: info.shape, rect: rect || [0, 0, 0, 0] });
    } else if (info.hasSignal || info.hasSlot) {
      stack.length = 0;
    }
  }
  return inherited;
}

// Returns null when the plan carries no clip geometry/slot/ancestry shapes at
// all (clip-free fast path); otherwise one `{ shape, slot }` entry per item
// (shape/slot null for unclipped items) so multi-call packs with shared
// options still return the shared clip table descriptor on clip-free slices.
function resolvePackClipInputs(items, ancestry) {
  if (!Array.isArray(items) || items.length === 0) return null;
  let anyShapeOrSlot = false;
  for (let i = 0; i < items.length; i += 1) {
    const info = packClipItemInfo(items[i]);
    if (info.shape !== null || info.slot !== null) anyShapeOrSlot = true;
  }
  const ancestryShapes = packClipAncestryHasShapes(ancestry);
  if (!anyShapeOrSlot && !ancestryShapes) return null;
  const hasAncestry = ancestry !== null;
  let legacy = null;
  const legacyShapes = () => {
    if (legacy === null) legacy = packClipLegacyInherited(items);
    return legacy;
  };
  const inputs = new Array(items.length);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const info = packClipItemInfo(item);
    let shape = info.shape;
    if (shape === null && !info.hasSignal && !info.hasSlot) {
      const nodeId = packClipItemNodeId(item);
      if (hasAncestry && nodeId >= 0) shape = packClipTreeShape(nodeId, ancestry);
      else shape = legacyShapes().get(i) || null;
    }
    inputs[i] = { shape, slot: info.slot };
  }
  return inputs;
}

/**
 * Pure: pack a RenderPlan into a contiguous Float32Array instance buffer (INSTANCE_STRIDE_FLOATS floats per item) using contract
 * field names/offsets. Returns `{ buffer, instanceCount, strideFloats, byteLength, floatLength, gradTable }`
 * plus `clipTable` (a ClipShapeTableBuilder descriptor) when the plan carries resolved clip-path geometry /
 * clip slots / tree clip ancestry. See the module header (Instance packing) for the M1420 clip contract.
 */
export function packRenderPlan(plan, options = {}) {
  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  const count = items.length;
  const customWriter = options && typeof options.writeInstance === 'function' ? options.writeInstance : null;
  const target = options && options.target instanceof Float32Array ? options.target : null;
  const floatLength = count * INSTANCE_STRIDE_FLOATS;
  if (target && target.length < floatLength) {
    throw new RangeError(`packRenderPlan: target Float32Array length ${target.length} < required ${floatLength}`);
  }
  const buffer = target || new Float32Array(floatLength);
  const writer = customWriter || writeInstance;
  const clipAncestry = packClipAncestryOf(plan);
  const clipInputs = resolvePackClipInputs(items, clipAncestry);
  const clipOptions = options && typeof options === 'object' ? options : null;
  const explicitClipBuilder = clipOptions
    && clipOptions.clipTableBuilder
    && typeof clipOptions.clipTableBuilder.addShape === 'function'
    && typeof clipOptions.clipTableBuilder.build === 'function'
    ? clipOptions.clipTableBuilder
    : null;
  const suppliedClipTable = clipOptions && clipOptions.clipTable !== undefined && clipOptions.clipTable !== null
    ? clipOptions.clipTable
    : null;
  let clipInputsHaveShapes = false;
  if (clipInputs !== null) {
    for (let i = 0; i < clipInputs.length; i += 1) {
      if (clipInputs[i].shape !== null && clipInputs[i].shape !== undefined) {
        clipInputsHaveShapes = true;
        break;
      }
    }
  }
  const useSuppliedTableOnly = clipInputs !== null && suppliedClipTable !== null && explicitClipBuilder === null && !clipInputsHaveShapes;
  let clipBuilder = explicitClipBuilder;
  // P3-1: when options is frozen and the plan carries no ancestry carrier
  // (nodeClipShapes / nodeParentIds), spread clones of that frozen options
  // object cannot share this builder across clones; production runtime
  // segment/draw views always carry the shared plan ancestry maps, which is
  // the contract that keeps slots consistent there.
  const ensureClipBuilder = () => {
    if (clipBuilder !== null) return clipBuilder;
    if (clipOptions !== null) {
      const existingCtx = packClipContextOf(clipOptions);
      if (existingCtx) {
        clipBuilder = existingCtx.builder;
        return clipBuilder;
      }
      const carrierKey = clipAncestry
        ? (clipAncestry.nodeClipShapes && typeof clipAncestry.nodeClipShapes === 'object'
          ? clipAncestry.nodeClipShapes
          : (clipAncestry.nodeParentIds && typeof clipAncestry.nodeParentIds === 'object'
            ? clipAncestry.nodeParentIds
            : null))
        : null;
      let shared = null;
      if (carrierKey !== null) {
        shared = sharedPackClipBuilders.get(carrierKey) || null;
        if (!shared) {
          shared = new ClipShapeTableBuilder();
          sharedPackClipBuilders.set(carrierKey, shared);
        }
      } else {
        shared = sharedPackClipBuilders.get(clipOptions) || null;
        if (!shared) {
          shared = new ClipShapeTableBuilder();
          sharedPackClipBuilders.set(clipOptions, shared);
        }
      }
      clipBuilder = shared;
      attachPackClipContext(clipOptions, clipBuilder);
      return clipBuilder;
    }
    clipBuilder = new ClipShapeTableBuilder();
    return clipBuilder;
  };
  if (clipInputs !== null && !useSuppliedTableOnly) ensureClipBuilder();
  for (let i = 0; i < count; i++) {
    const fields = renderPlanItemToInstanceFields(items[i]);
    if (clipInputs !== null) {
      const entry = clipInputs[i];
      const params = Array.isArray(fields.aParams) ? fields.aParams : null;
      if (params) {
        if (entry.shape !== null && entry.shape !== undefined) {
          const slot = ensureClipBuilder().addShape(entry.shape);
          if (slot >= 0) {
            params[2] = slot;
            params[3] = Math.round(finiteOr(params[3], 0)) | INSTANCE_FLAGS.CLIP_PATH;
          } else {
            // Present-but-invalid shape: fail closed to rect-only (mirrors
            // batch.mjs applyClipSlotToInstance).
            params[3] = Math.round(finiteOr(params[3], 0)) & ~INSTANCE_FLAGS.CLIP_PATH;
            params[2] = -1;
          }
        } else if (entry.slot !== null) {
          params[2] = entry.slot;
          params[3] = Math.round(finiteOr(params[3], 0)) | INSTANCE_FLAGS.CLIP_PATH;
        }
      }
    }
    writer(buffer, i, fields);
  }
  const result = {
    buffer,
    instanceCount: count,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: floatLength * 4,
    floatLength,
    gradTable: plan && plan.gradTable ? plan.gradTable : null,
  };
  if (clipInputs !== null) {
    if (useSuppliedTableOnly) result.clipTable = suppliedClipTable;
    else if (clipBuilder !== null) result.clipTable = clipBuilder.build();
  }
  return result;
}

export const RENDER_PLAN_EXPORTS = Object.freeze({
  buildRenderPlan,
  createTransitionRegistry,
  createTransitionRegistryOracle,
  setAnimKernelAdapter,
  getAnimKernelAdapter,
  createGradientTableBuilder,
  createDrawRenderPlan,
  preparePseudoElements,
  normalizePseudoElementName,
  isBackdropBlurRenderItem,
  isFilterRenderItem,
  collectFilterItems,
  buildElementFilterState,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  resolveObjectFitGeometry,
  normalizeStyle,
  normalizeBoxExtras,
  normalizeTextOverflow,
  normalizeTextDecoration,
  normalizeSelectionStyle,
  normalizeTextStrokeRecord,
  normalizeTransformOriginRecord,
  resolveTransformOriginPx,
  sampleAnimatedStyle,
  backdropBlurFromFilterChain,
  normalizeRect,
  normalizeColor4,
  normalizeViewport,
  parseFontFamilyName,
  parseFontFamilyList,
  formatFontFamilyList,
  resolveFontFamilyName,
  resolveFontFamilyList,
  resolveFontFamilyCss,
  OBJECT_FIT,
  AIR_RUNTIME_GLYPHS_UNAVAILABLE,
  INSTANCE_FLAGS,
});
