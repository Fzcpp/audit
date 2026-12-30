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
 * `v2` is a StyleRecord v2 `Uint32Array(128)` or `{ styleRecordV2, sideTablesV2 }`; schema rev 0,
 * rev 1, rev 2 and rev 3 records are accepted (rev > 3 rejects the stamp). Rev 1 words 120..125 and the
 * rev 2/rev 3 words 126/127 extras payload are validated fail-closed
 * (`displayOverride`/`textOverflow` enum ranges, `verticalAlign` unit/value consistency,
 * `transformPctFlags` mask and transforms-row agreement, rev1 reserved words 126..127 zero, rev2/rev3
 * extras flags/enums and the word 127 gradient registry bound) and must not
 * contradict the paired legacy display / extras `text-overflow`; any violation rejects the stamp and
 * takes the legacy path. A rev 2/rev 3 row also supplies the extras-only fields (mix-blend-mode, isolation,
 * text-decoration lines, selectionStyle, textGradient, percentage radius, outline) when the payload
 * carries a non-default value, and rev 3 word 126 bit 20 supplies `backgroundClip: 'text'` (M441/M447). For a legacy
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
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  VISIBILITY,
} from '../air-contracts/style-contract.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../air-contracts/style-record-v2.mjs';
import {
  decodeRowOverrides,
  encodeKey1Keyframes,
  isAnimKernelAdapterError,
  keyframesFromLookup,
  packUst1SideTables,
  pseudoCodeOf,
} from './anim-kernel-adapter.mjs';
import { NODE_FLAGS } from '../air-contracts/abi.mjs';
import { RENDER_KIND } from '../air-contracts/instance-layout.mjs';
import { SVG_NS } from '../air-vnode/helpers.mjs';
import {
  OBJECT_FIT,
  attachStyleV2Meta,
  backdropBlurFromFilterChain,
  clamp01,
  copyStyleV2Meta,
  finiteOr,
  formatFontFamilyList,
  isStyleRecordV2Row,
  isStyleRecordV2Words,
  meaningfulFontVariantNumeric,
  normalizeColor4,
  parseFontFamilyList,
  parseFontFamilyName,
  styleV2MetaOf,
  v2AnimationStyleFromRow,
  v2RowState,
} from './style-record-v2-normalize.mjs';

import {
  RENDER_PLAN_DEFAULT_ROOT_FONT_SIZE as DEFAULT_ROOT_FONT_SIZE,
  DEFAULT_UV,
  IDENTITY_MATRIX,
  MAX_DEPTH,
  TRANSPARENT,
  ZERO4,
  childrenOf,
  cloneExtraValue,
  exactInt,
  intersectScreenClip,
  isStyleRecord,
  normalizeMatrix,
  normalizeRect,
  numericHandle,
  resolveStyleGradientRaw,
  resolveStyleShadowSide,
  resolveStyleTransformSide,
} from './render-plan-base.mjs';
import {
  AIR_PLAN_ANIMATION_META,
  AIR_PLAN_TRANSITION_META,
  AIR_RUNTIME_GLYPHS_UNAVAILABLE,
  GROUP_ROLE_CLOSE,
  GROUP_ROLE_OPEN,
  collectFilterItems,
  collectGroupItems,
  createDrawRenderPlan,
  createGlyphsUnavailableError,
  isBackdropBlurRenderItem,
  isFilterRenderItem,
  isGroupRenderItem,
} from './render-plan-view.mjs';
import {
  DEFAULT_SELECTION_STYLE,
  ELLIPSIS_CODE_POINT,
  ELLIPSIS_PROBE_NODE_ID,
  ELLIPSIS_PROBE_TEXT,
  allowsSoftWrapKeyword,
  buildElementFilterState,
  cloneFilterState,
  cloneSelectionStyle,
  cloneTextDecoration,
  decorationMetaOf,
  defaultNormalizedStyle,
  glyphCodePointOf,
  isSupportedMixBlendModeKeyword,
  naturalSizeOf,
  normalizeBackgroundClip,
  normalizeBoxExtras,
  normalizeBoxShadows,
  normalizeFilterChain,
  normalizeSelectionStyle,
  normalizeStyle,
  normalizeTextDecoration,
  normalizeTextFillColor,
  normalizeTextOverflow,
  normalizeTextRuns,
  normalizeTextShadowLayers,
  normalizeTextStrokeRecord,
  normalizeTransformOriginRecord,
  normalizeViewport,
  resolveBlendIsolationForStyle,
  resolveBoxRadii,
  resolveDecorationForPaint,
  resolveFontFamilyCss,
  resolveFontFamilyList,
  resolveFontFamilyName,
  resolveObjectFitGeometry,
  resolveResource,
  resolveStyleBackgroundImage,
  sameRadii4,
  selectionFlagsForRun,
  selectionSegmentsForRun,
  textDecorationBars,
  truncateRunGlyphs,
} from './render-plan-style.mjs';
import {
  PSEUDO_BEFORE,
  PSEUDO_DESCRIPTOR_KEYS,
  isPseudoOriginKey,
  normalizePseudoDescriptor,
  normalizePseudoElementName,
  preparePseudoElements,
} from './render-plan-pseudo.mjs';
import {
  animationRecordIsRunning,
  applyTransitionStyleOverrides,
  captureTransitionComputed,
  createTransitionRegistry,
  createTransitionRegistryOracle,
  defaultAnimKernelAdapter,
  getAnimKernelAdapter,
  hasRunningAnimationRecord,
  keyframesLookupOf,
  normalizeAnimKernelSourceValue,
  resolveAnimationRecordsForStyle,
  resolveTransitionRecordsForStyle,
  sampleAnimatedStyle,
  setAnimKernelAdapter,
} from './render-plan-anim-records.mjs';
import {
  INSTANCE_FLAGS,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  resolveTransformOriginPx,
} from './render-plan-pack.mjs';

export {
  OBJECT_FIT,
  backdropBlurFromFilterChain,
  formatFontFamilyList,
  normalizeColor4,
  parseFontFamilyList,
  parseFontFamilyName,
};

export { GROUP_ROLE_OPEN, GROUP_ROLE_CLOSE, AIR_RUNTIME_GLYPHS_UNAVAILABLE, AIR_PLAN_ANIMATION_META, AIR_PLAN_TRANSITION_META, createGlyphsUnavailableError, isSupportedMixBlendModeKeyword, INSTANCE_FLAGS, normalizeTextShadowLayers, normalizeRect, resolveFontFamilyName, resolveFontFamilyList, resolveFontFamilyCss, resolveObjectFitGeometry, normalizeTextOverflow, normalizeTextDecoration, normalizeSelectionStyle, buildElementFilterState, normalizeTextStrokeRecord, normalizeTransformOriginRecord, resolveTransformOriginPx, resolveAnimationRecordsForStyle, animationRecordIsRunning, hasRunningAnimationRecord, sampleAnimatedStyle, captureTransitionComputed, resolveTransitionRecordsForStyle, applyTransitionStyleOverrides, createTransitionRegistryOracle, createTransitionRegistry, normalizeBackgroundClip, normalizeTextFillColor, normalizeBoxExtras, normalizeStyle, normalizeViewport, normalizeTextRuns, normalizePseudoElementName, preparePseudoElements, setAnimKernelAdapter, getAnimKernelAdapter, renderPlanItemToInstanceFields, isBackdropBlurRenderItem, isFilterRenderItem, isGroupRenderItem, collectGroupItems, collectFilterItems, createDrawRenderPlan, packRenderPlan };


const GRADIENT_TABLE_TEXELS_PER_STOP = 2;

const GRADIENT_TABLE_FLOATS_PER_STOP = 8;

const GRADIENT_TABLE_MAX_STOPS = 64;

const GRADIENT_TABLE_INITIAL_TEXELS = 16;

const DEFAULT_GRADIENT_REPEAT_MAX_TILES = 512;

const MAX_GRADIENT_REPEAT_MAX_TILES = 4096;

const GRADIENT_REPEAT_EPSILON = 1e-9;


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


function defaultTextRunProvider() {
  return null;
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
    if (!isStyleRecordV2Words(words)) {
      // M308: `node.styleRecordV2` is an untrusted stamp. It is only used on
      // the mixed v1+v2 path, paired with a v1 80-word record (where
      // v2WordsConsistentWithRecord rejects foreign stamps). The pure v2-only
      // path trusts provider rows only.
      if (pseudo) return null;
      let raw = null;
      try {
        raw = getRawStyle(node);
      } catch (_rawForV2Error) {
        raw = null;
      }
      if (!isStyleRecord(raw)) return null;
      // A 128-word v2 row returned by styleOf is a provider row, never a v1
      // record paired with a stamp: ignore any node.styleRecordV2 stamp so an
      // untrusted/differing stamp cannot abort plan construction with
      // V2_ROW_CONFLICT. getStyleOptional wires the raw row + tables instead.
      if (raw instanceof Uint32Array && raw.length >= STYLE_RECORD_V2_STRIDE_WORDS) return null;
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
    return hasRunningAnimationRecord(style, animationKeyframesLookup, elapsedMs, overrideElapsed);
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
      let v2 = isTextNode(node) ? styleRecordV2ForTextNode(node) : styleRecordV2ForNode(node, null);
      if (v2 === null && planV2Tables && isStyleRecordV2Row(raw)) {
        v2 = { words: raw, tables: planV2Tables };
      }
      const normalized = (raw && typeof raw === 'object') || v2 !== null
        ? normalizeStyle(raw, sideTables, extras, v2)
        : null;
      styleCache.set(node, normalized);
      return normalized;
    }
    const raw = getRawStyle(node);
    const extras = getBoxExtrasOptional(node);
    let v2 = isTextNode(node) ? styleRecordV2ForTextNode(node) : styleRecordV2ForNode(node, null);
    if (v2 === null && planV2Tables && isStyleRecordV2Row(raw)) {
      v2 = { words: raw, tables: planV2Tables };
    }
    return (raw && typeof raw === 'object') || v2 !== null
      ? normalizeStyle(raw, sideTables, extras, v2)
      : null;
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
        // (documented migration gap, no JS fallback sampler here). The
        // kernel-mode host sampler (`host-animation-sampler.mjs`) carries
        // `recordElapsedMs` as ANC1 pause entries; the runtime still encodes
        // per-element creation origins as animation-delay for this JS path.
        let v2SampleContext = styleRecordV2ForNode(originNode, pseudo);
        if (v2SampleContext === null && planV2Tables && originNode && typeof originNode === 'object') {
          let sampleRaw = null;
          try {
            sampleRaw = getRawStyle(originNode);
          } catch (_sampleRawError) {
            sampleRaw = null;
          }
          if (isStyleRecordV2Row(sampleRaw)) {
            v2SampleContext = { words: sampleRaw, tables: planV2Tables };
          }
        }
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
    let v2Pseudo = styleRecordV2ForNode(
      entry.originNode,
      entry.pseudo,
      isStyleRecordV2Words(descriptorWords) ? descriptorWords : undefined,
    );
    if (v2Pseudo === null && planV2Tables && isStyleRecordV2Row(entry.rawStyle)) {
      v2Pseudo = { words: entry.rawStyle, tables: planV2Tables };
    }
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
    const parentIds = {};
    for (const [nodeId, parentId] of nodeParentIds) parentIds[nodeId] = parentId;
    const clipShapes = {};
    for (const [nodeId, shape] of nodeClipShapes) clipShapes[nodeId] = shape;
    plan.nodeParentIds = parentIds;
    plan.nodeClipShapes = clipShapes;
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
  resolveAnimationRecordsForStyle,
  animationRecordIsRunning,
  hasRunningAnimationRecord,
  captureTransitionComputed,
  resolveTransitionRecordsForStyle,
  applyTransitionStyleOverrides,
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
