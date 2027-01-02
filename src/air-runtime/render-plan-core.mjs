/**
 * M259: production render-plan staging adapter for the unified-core render
 * kernel (`air_render_*` ABI v3, Core ABI 5 only since S5-7b / M496).
 *
 * This module replaces the retired bridge-based path (`air-kernel-bridge`)
 * for the production render-plan consumer: it validates a unified-core
 * binding (`{ exports, memory }`), stages the per-build render inputs (node
 * tree/children CSR, StyleRecord v2 rows, text runs/glyphs, non-canonical
 * UST1 side tables, optional handoff segments), invokes `air_render_build`,
 * and decodes the count-gated outputs (items 72 f32, item matrices 8 f32,
 * instances 44 f32, batches 8 u32, gradient table, clip table, draw map,
 * text-shadow table) into a runtime-compatible plan-like result plus packed
 * buffers.
 *
 * Core binding validation (fail-closed, typed `RenderPlanCoreError`):
 *   - Core ABI version 5 only (`air_core_abi_version() === 5`); ABI 1/2/3/4
 *     cores are rejected with `CORE_ABI_VERSION_UNSUPPORTED`. The capability
 *     mask is validated against the committed dist known mask `0x7ffffffe`
 *     (bits 1..25: the v4 bits 1..14 plus additive feature bits 15..23
 *     `CAP_RENDER_S2F_CONTEXT` 0x8000, `CAP_RENDER_S2I_INSTANCE_RANGE`
 *     0x10000, `CAP_RENDER_GEOM_CLIP` 0x20000, `CAP_LAYOUT_TEXT` 0x40000,
 *     `CAP_STYLE_SELECTOR_PARSE` 0x80000, `CAP_SVG_QUERY` 0x100000,
 *     `CAP_FONT_ATLAS_PLAN` 0x200000, `CAP_RENDER_FILTER_MATRIX` 0x400000
 *     and `CAP_RENDER_BG_GEOMETRY` 0x800000, plus bit 24
 *     `CAP_LAYOUT_STICKY_V1` 0x1000000 and bit 25 `CAP_STYLE_SELECTOR_QUERY`
 *     0x2000000, 26 CAP_RENDER_FILTER_STEP_MATRIX 0x4000000, 27
 *     CAP_RENDER_BG_CONIC 0x8000000, 28 CAP_RENDER_GROUP_BOUNDS 0x10000000,
 *     29 CAP_STYLE_VALUES_PARSE 0x20000000, 30 CAP_STYLE_INLINE_PARSE
 *     0x40000000); the render namespace bit (0x8) AND `CAP_RENDER_EXT` (0x800)
 *     must be set, shared memory (`exports.memory`) must be present and the
 *     render kernel ABI version must be 3;
 *   - required render exports on ABI 5: the 55-export abi-v3 base
 *     (`CORE_RENDER_EXPORTS_V3`, the exact hard-required subset of the
 *     committed dist 280-export surface; the 43-export surface lacks
 *     RENDER_EXT and fails closed). The additive abi-v4 S2e exports (13),
 *     abi-v5 S2d exports (5), abi-v6 S2f exports (4), abi-v7 S2i exports (3),
 *     abi-v8 GEOM-1 exports (2), abi-v9 COMP-1 filter-matrix exports (3),
 *     abi-v10 GEOM-2 bg-geometry exports (3) and abi-v11 COMP-1a per-step
 *     filter-matrix exports (3) are feature-detected, never required;
 *   - every stride probe matches the ABI v3 row layouts (plus the probed
 *     S2e table strides when those exports are present).
 *
 * Staging normalization contract (documented, tested):
 *   - Host-owned side-ref words 115 (gridTracks), 116 (animations) and 118
 *     (tableStyles) are stripped (zeroed) from a copy of every staged
 *     StyleRecord v2 row (`SIDE_TABLE_HOST_OWNED_WORDS`). Render-paint words
 *     108..114, 117 and 119 are never dropped: an unsupported paint feature
 *     surfaces as the kernel's `STATUS_UNSUPPORTED_FEATURE` code or as an
 *     adapter pre-scan rejection. Word 119 (images) follows the M255 emitter
 *     contract (only set for real image / non-default object-fit or position)
 *     and reaches the kernel unchanged.
 *   - rev1 StyleRecord v2 rows: staged unchanged (kernel `abi-v3` accepts rev1
 *     after validating reserved words 126/127). The rev1 payload words carry
 *     host / layout fields only (displayOverride, textOverflow, verticalAlign,
 *     fontChainId, transformPctFlags) that the render kernel never consumes;
 *     paint words 1..119 are untouched. The legacy Core ABI 2 rev1 -> rev0
 *     downgrade path is retired (S5-7b, M496).
 *   - rev2 StyleRecord v2 rows (M369 W3.5 S4b, M417 acceptance): validated
 *     through `decodeStyleRecordV2Strict` (rev1 payload words 120..125 +
 *     extras words 126/127 fail-closed rules) and staged unchanged.
 *   - rev3 StyleRecord v2 rows (M441 background-clip:text slot, M447
 *     consumption): validated through `decodeStyleRecordV2Strict` (word 126
 *     bit 20 + rev2 extras payload) and staged unchanged; invalid payloads
 *     fail closed as `rev3-payload-invalid`. Schema rev > 3 fails closed
 *     (`schema-rev-unsupported`).
 *   - W3.5 S5 v2-only staging: `input.styleOf` may be omitted or return null
 *     when a StyleRecord v2 provider (`styleRecordV2Of` / `getStyleRecordV2`)
 *     supplies the 128-word rows; with neither the input fails closed
 *     (`INVALID_INPUT`, field `styleOf`). The walk normalizes from the v2 row
 *     + side tables alone (`normalizeStyle(null, ..., { words, tables })`, v2
 *     provider rows only — extras are dead on that path); a rejected v2 row /
 *     side-table ref fails closed typed (`STAGING_UNSUPPORTED_STYLE`
 *     `v2-normalize-failed` with `normalizeCode`/`normalizeField`) instead of
 *     silently defaulting. Text nodes inherit by staged row identity when no
 *     raw style exists; the clip-path descendant gate also consults the staged
 *     row refs 114/119 because the v2-only normalizer leaves
 *     `backgroundLayers` null. Kernel-decoded side tables carrying the 0-based
 *     string pools (`resources` / `fontFamilies` / `keyframes` / `properties` /
 *     optional `gridLineNames`) are wrapped as `{ tables, stringPools }` with
 *     the pools shifted to the 1-based `asv2ToUst1` convention before UST1
 *     packing (`sideTablesUst1Input`); `stats.v2OnlyRows` counts rows staged on
 *     the v2-only path.
 *   - Adapter pre-scan rejects features the kernel cannot see (typed codes):
 *     residual legacy paint fields not represented in the 128-word row —
 *     mix-blend-mode, isolation (only on kernels without the abi-v4 S2e
 *     export surface — see the S2e contract below; with it the keywords are
 *     validated and staged as blend rows instead), outline / native
 *     form-control declarations
 *     (`STAGING_UNSUPPORTED_LEGACY_EXTRAS`), images / SVG resources
 *     (`STAGING_UNSUPPORTED_RESOURCE`; only on kernels without the abi-v5
 *     S2d export surface — see the S2d contract below), active
 *     animation/transition sampling
 *     inputs without host-sampled rows (`STAGING_UNSUPPORTED_ANIMATION`),
 *     text features without a row
 *     slot — run/glyph text-fill/text-shadow, run-level stroke, glyph-level
 *     decoration/text-gradient, background-clip:text layer-list / legacy
 *     gradient sources, >22 text-gradient stops, gradient directions / length
 *     stops, and silently dropped legacy paint channels whose row ref is 0
 *     (`STAGING_UNSUPPORTED_STYLE`). Ellipsized nowrap text under an ancestor
 *     overflow clip is staged with its right edge clamped to that clip
 *     (mirrors the JS walker) and the synthetic U+2026 probe memoized per font
 *     style; non-element DOM nodes (comment/doctype/fragment) carry no style
 *     row and are walked without style pre-scan.
 *   - AD-baked percent-transform contract (M303 Gate B): a layout
 *     `resolvedTransform` (6-number resolved matrix published by layout step
 *     13b for `%`-bearing transforms) is staged through the kernel's existing
 *     legacy `air_render_set_transforms` override. When any painted element
 *     carries a valid `resolvedTransform`, every UST1 transform row is
 *     converted to the 20-word legacy layout (row ids, matrices, percent
 *     coefficients and origin axes preserved; origin presence mismatch,
 *     originZ/perspective and unknown units fail closed pre-scan), then each
 *     such element appends a resolved-matrix row (`pct` 0, origin copied from
 *     its base row, `BAKED_SHIFT` flag when the resolved matrix is a pure
 *     translation with a non-zero shift) and its staged row word 110 is
 *     rewritten to the new 1-based id. Frames without baked elements keep the
 *     UST1 path and never call `set_transforms`. Segment builds with baked
 *     elements keep failing closed (`STAGING_UNSUPPORTED_BAKED_TRANSFORM`); a
 *     painted `resolvedTransform` without a staged transform row ref fails
 *     closed (`STAGING_UNSUPPORTED_STYLE` `resolved-transform-without-row`);
 *     malformed `resolvedTransform` values are ignored like JS `normalizeMatrix`;
 *     text nodes and `display: none` elements ignore `resolvedTransform` like
 *     the JS walk.
 *   - M345 S2h-3 host-sampled animation contract: the render kernel has no
 *     animation semantics, so the host samples animated/transitioned rows
 *     through the anim kernel (`air_anim_*` via `host-animation-sampler.mjs`)
 *     and passes them in `input.hostSampledAnimation`:
 *       `{ active, rowOf(node, pseudo) -> { row } | null, sideTables,
 *          animationMeta, transitionMeta, stats }`.
 *     `active: true` means host sampling ran this frame; every element and
 *     pseudo visit calls `rowOf(node, pseudo)` (element nodes include
 *     `display: none`, mirroring the JS walk). A returned 128-word row must
 *     carry word 116 === 0 (fail-closed `sampled-row-has-animations-ref`)
 *     and is staged instead of the resolver row; a null row with resolver
 *     word 116 !== 0 fails closed (`no-host-sampled-row`); a null row with
 *     word 116 === 0 stages the resolver row unchanged. `active: false`
 *     strips word 116 and stages the static resolver row (the JS static
 *     path). `sideTables` (decoded UST1 doc / u32 words) replaces the packed
 *     resolver side tables when the anim kernel appended transform/shadow
 *     rows; `animationMeta` / `transitionMeta` attach the JS-path
 *     `AIR_PLAN_ANIMATION_META` / `AIR_PLAN_TRANSITION_META` symbols
 *     (non-enumerable frozen) on the plan when non-null. Without
 *     `hostSampledAnimation` the legacy pre-scan (`hasAnimationSamplingInput`)
 *     still rejects active sampling inputs on nodes with word 116 !== 0; a
 *     present-but-unclocked `transitionRegistry` no longer trips it.
 *   - M315 S2b pseudo elements: `input.pseudoElements` (descriptor array/Set,
 *     Map, pseudo-keyed record, single descriptor or per-origin resolver
 *     function; same accepted shapes as `buildRenderPlan`) is staged as
 *     render-kernel node kind 2 rows (`::before` code 1 / `::after` code 2;
 *     other pseudo names are ignored like the JS oracle). Each staged pseudo
 *     carries the origin element index as parent, the origin node id, its own
 *     normalized StyleRecord v2 row (from descriptor `styleRecordV2` words,
 *     else `styleRecordV2Of(originNode, pseudo)`), the descriptor `layoutBox`
 *     (has_rect bit set; absent falls back to the origin layout rect), the
 *     normalized content string as bit 3 (`placeholder` eligible), the
 *     descriptor `clipRect` as 4 f32-bit children-CSR words (bit 4), and
 *     fail-closed subcase flags bit 5 decoration / bit 6 selection /
 *     bit 7 `background-clip: text` gradient fill (kernel features 25/26/27).
 *     Pseudo nodes join the origin children CSR as `::before` bucket (sorted
 *     by `(order, sequence)`), real children, `::after` bucket. Pseudo content
 *     runs come from descriptor `runs`/`textRuns`/`contentRuns`/`glyphs`, else
 *     the text provider called with the synthetic text node and the pseudo
 *     content box (border box inset by border + padding widths); run rect
 *     fallback is the content box and run/glyph row meta words stay zero
 *     (kernel `allow_run_meta = false`). `background-clip: text` pseudo rows:
 *     any gradient source (textGradient, legacy gradRef, gradient background
 *     layers, or the staged row words 108 / 114 with a v2 backgroundLayers
 *     gradient row) sets bit 7 (feature 27) regardless of a solid fill;
 *     non-gradient background layers (incl. row 114 layers rows without a
 *     gradient) and a non-transparent background color (JS normalized or
 *     staged row word 92 alpha) fail closed in pre-scan
 *     (`background-clip-text-layers` / `background-clip-text-background-color`)
 *     because JS suppresses background paint under clip:text while the kernel
 *     box path cannot reproduce JS's transparent border box. A `display: none`
 *     pseudo row is staged for kernel style decode only and skips pre-scan,
 *     providers, flags, content runs and reattachment meta after
 *     normalization. A pseudo style textExtras row (word 117) whose fill would
 *     be applied by the kernel while the JS pseudo path ignores it (no
 *     `background-clip: text`) is masked: fill-only rows drop the staged ref
 *     word, stroke+fill rows fail closed (`STAGING_UNSUPPORTED_TEXT`
 *     `pseudo-text-fill-stroke`). Pseudo items decode with JS-compatible
 *     `pseudo` (`'::before'`/`'::after'`), `placeholder: true`, reattached
 *     placeholder text / fontSize / letterSpacing (duplicate same-origin+pseudo
 *     descriptors queue meta only when they emit a placeholder — no run with
 *     paintable glyphs and not culled by the descriptor clipRect — and consume
 *     a per-content-rect FIFO list), `pseudo-content`
 *     box/textRuns/selection mirrors and pseudo-keyed text-shadow meta (keyed
 *     by opacity; conflicting duplicate descriptor layers mark the key
 *     ambiguous and fall back to the kernel text-shadow table row).
 *   - M268 S2c text metadata: text decoration / selection / ellipsis /
 *     background-clip:text gradient fill are staged as descriptor rows
 *     appended to the styles input table (magic 0x53430000 | kind 1..5;
 *     TEXT_PAINT id in the text node rect_flags bits 8..31, decoration /
 *     ellipsis ids in run words 13/14, selected flag in glyph flags bit 2)
 *     and decoded back into item metadata + the textDecorations /
 *     selectionHighlights mirrors (documented in ABI.md "S2c").
 *
 * Output mapping (kernel -> runtime plan):
 *   - item role codes 1..15 map to the JS role names (`background`, `border`,
 *     `glyph`, `gradient`, `shadow`, `backdrop-blur`, `filter`,
 *     `pseudo-content`, `text-decoration`, `selection`, `group-open`,
 *     `group-close`, `background-image`, `image`, `svg`); items carry
 *     the kernel matrix (`item.matrix` from the item matrix table) and
 *     resolved `originPx` when non-zero; `textShadow` layers are reattached
 *     from the text-shadow table to glyph items (M296 S2i-0: rebuilt from the
 *     staged raw shadow row with layer alpha recomputed in f64 against the
 *     staged accumulated glyph opacity, falling back to the table row when
 *     the layer sequence cannot be aligned); composite items
 *     (`backdrop-blur` / `filter`) reattach `resolvedClipPath` decoded from
 *     the clip table; `boxes`, `textRuns`, `backdropBlurs` and `filters`
 *     mirrors are materialized from the decoded items/staged runs. Kernel
 *     items keep the kernel CLIP_PATH flag / clip slot `auxHandle`; the
 *     decoded `drawPlan` / `drawPacked` come from the kernel draw map (the
 *     composite markers excluded), `packed.clipTable` is the decoded clip
 *     table descriptor. Gradient/shadow normalized objects are not
 *     reconstructed (the shader slots `extra`/`uvRect`/`flags`, `auxHandle`
 *     and `gradTable` are authoritative); `backgroundClipText` / `groups`
 *     mirrors stay empty (their features fail closed pre-scan or are emitted
 *     as ordinary gradient items + gradient table only); `textDecorations` /
 *     `selectionHighlights` are materialized from the S2c items + staged
 *     descriptor metadata (M268).
 *
 * M368 S2d images / inline SVG / object-fit / background url layers (kernel
 * Cargo feature `abi-v5`, export feature-detection):
 *   - Binding: when the bound core exports the 5 S2d entry points
 *     (`air_render_resource_stride_u32`, `air_render_set_resources`,
 *     `air_render_image_item_count` / `_ptr` / `_stride_floats`, probed to
 *     strides 16 u32 / 12 f32) the adapter marks `s2dAvailable` and lifts the
 *     `STAGING_UNSUPPORTED_RESOURCE` pre-scan for IMG nodes, inline SVG
 *     bindings (`svgResolver`) and background-image resources (word 119 /
 *     backgroundLayers url layers). A binding without those exports keeps
 *     failing closed with the exact pre-slice typed codes and never calls the
 *     S2d exports.
 *   - Staging: one `air_render_set_resources` call per build (count 0 clears
 *     the session table when the plan has no resources). Resource rows
 *     (stride 16 u32, 1-based row id) are built from:
 *       * style-keyed rows (quad_kind 0, node_id -1): one row per distinct
 *         UST1 `images` row `resource_id` (StringId) referenced by a staged
 *         node style row's word 119 or by a backgroundLayers row image layer
 *         (`image_ref` -> images row -> resource_id), resolved through the
 *         JS oracle's `resolveResource(resourceMap, url)` semantics (Map /
 *         array / object / bySrc / `get`, CSS url normalization, uvRect and
 *         natural-size normalization). Unresolved resources stage no row:
 *         the kernel emits the JS page-0 placeholder quad for a legacy
 *         background image and skips unresolved url layers;
 *       * node-bound rows (quad_kind 1 IMG / 2 SVG, node_id = node id,
 *         resource_id 0): IMG nodes resolve `attributes.src` (Map / object +
 *         uppercase fallback) and fold the JS `naturalSizeOf` natural size
 *         (resource `naturalWidth`/`width` then node `naturalWidth`); inline
 *         SVG nodes resolve the existing `svgResolver` bridge key
 *         (string / `{ key }` / `{ src }`). Unresolved IMG/SVG bindings
 *         stage no row (JS emits no quad and keeps the legacy walk).
 *     The UST1 string pool (StringId -> URL) is decoded from the staged
 *     non-canonical UST1 words with `decodeUst1` (cached per words array).
 *   - Decode: item roles 13 `background-image`, 14 `image`, 15 `svg` (all
 *     `TEXTURE_QUAD` kind 4) reattach the adapter-owned `resourceId` / `src`
 *     strings from the staged resource rows + UST1 pool; IMG items with the
 *     image-item `OBJECT_FIT_GEOMETRY` flag reattach `objectFit` (fit name),
 *     `objectPosition` (staged normalized style) and the screen-space
 *     `contentRect` (element rect inset by `borderWidths`). The image-item
 *     descriptor table (stride 12 f32) materializes `plan.images` in item
 *     order and `plan.backgroundLayers` (per node/pseudo layer entries in
 *     visit order; url layers map by `layerIndex`; gradient layers map to
 *     the node's gradient items in reverse layer order; unresolved url
 *     layers stay `metadata-only` with `reason: 'resource-unresolved'`).
 *     `drawPlan` remaps `images[].itemIndex` and
 *     `backgroundLayers[].layers[].itemIndex` like the JS draw view.
 *     Image-item layer metadata (`layerIndex` / `layerCount`) is reattached
 *     to multi-layer items only (JS `layerMeta` is null for single layers).
 *
 * M377 S2e filters / groups (kernel Cargo feature `abi-v4`, export
 * feature-detection):
 *   - Binding: when the bound core exports the 13 S2e entry points
 *     (`air_render_set_blend`, group `_count` / `_ptr` / `_stride_floats`,
 *     filter-state / filter-step / filter-function `_count` / `_ptr` /
 *     `_stride_floats`) and the four stride probes report 12 / 8 / 4 / 12 the
 *     adapter marks `s2eAvailable` and activates the S2e staging + decode
 *     below. A partial surface (an abi-v4-or-lower export surface, or a core
 *     missing any of the 13 exports) keeps `s2eAvailable` false: the
 *     mix-blend-mode / isolation pre-scan keeps failing closed with
 *     `STAGING_UNSUPPORTED_LEGACY_EXTRAS` and the kernel's abi-v2/v3
 *     feature 16/17/18/24 fail-closed codes stay in force.
 *   - Blend staging: every build on a `s2eAvailable` core calls
 *     `air_render_set_blend(handle, ptr, row_count)` after the tree is staged
 *     (stride 2 u32 per tree node row: `[blendCode, isolationCode]`; row_count
 *     0 clears stale session rows when every node is default). Per element /
 *     pseudo node row the codes come from the normalized style fields
 *     (`mixBlendMode` / `isolation`, already merged from explicit style +
 *     box extras exactly like the JS oracle) — text rows stay `[0, 0]`,
 *     `display: none` nodes skip validation and stay `[0, 0]` (JS `visit`
 *     returns before `resolveBlendIsolationForStyle`). Keywords are validated
 *     against the shared `LINEAR_BLEND_ID_BY_MODE` + `plus-lighter` table and
 *     `classifyLayerBlendMode`; an unsupported mix-blend-mode / isolation
 *     keyword fails closed pre-scan with `STAGING_UNSUPPORTED_BLEND`
 *     (mirroring the JS oracle's `RenderContractError`).
 *   - Decode: role codes 11 / 12 map to `group-open` / `group-close`
 *     `LAYER_QUAD` markers; the group table (stride 12 f32: `[groupId, nodeId,
 *     openItemIndex, closeItemIndex, itemStart, itemEnd, opacity, blendCode,
 *     isolationCode, isolated, pseudoCode, flags]`) materializes `plan.groups`
 *     (JS descriptor shape: `bounds`/`rect`/`radius`/optional `radiusY` from
 *     the open marker row, `blendMode`/`mixBlendMode` from the code table,
 *     `isolation`, `isolated`, optional `pseudo`) and reattaches `groupId` /
 *     `groupBoundary` / `blendMode` / `mixBlendMode` / `isolation` /
 *     `isolated` to both markers plus `itemStart` / `itemEnd` on the open
 *     marker. The filter-state tables (state stride 8 f32, step stride 4 f32,
 *     function stride 12 f32) rebuild the f64 `item.filterState` descriptor
 *     and its `item.filter` alias from the kernel filter-matrix and
 *     filter-step-matrix tables (`functions` `{name, value}` in authored order,
 *     steps `{name, value, matrix, offset, alpha: 1}`, alpha folded from the
 *     `opacity()` functions, `unsupported` = first-occurrence drop-shadow /
 *     url then `chain>8`, `warnings` = `chain>8`, default scalar summaries) and
 *     materialize the full JS-shaped `plan.filters` mirror (`blur`, `opacity`,
 *     `filterAlpha`, `alpha`, `supported`, `needsOffscreenPass`, optional
 *     `radiusY` / `pseudo`). On a non-S2e core the S2a fallback stays
 *     (`filterAlpha` / `alpha` 1, `supported` true, `needsOffscreenPass` =
 *     `blur > 0`, no `filterState`). Group markers and filter items are
 *     excluded from the kernel draw map, so `drawPlan` remaps the draw items
 *     and keeps `groups` / `filters` at full-plan indices like JS
 *     `createDrawRenderPlan`. `plan.groups` / `plan.filters` stay full-plan
 *     indices on `drawPlan`.
 *
 * M431 COMP-1 phase 2 composed filter-matrix table (kernel Cargo feature
 * `abi-v9`, export feature-detection):
 *   - Binding: when the bound core exports the 3 abi-v9 entry points
 *     (`air_render_filter_matrix_count` / `_ptr` / `_stride_floats`, probed
 *     to stride 20 f32) the adapter marks `filterMatrixAvailable`; a partial
 *     surface (an abi-v8-or-lower kernel export surface; dist carries the
 *     abi-v9 exports) leaves it false
 *     and never calls the abi-v9 exports. A wrong stride fails closed with
 *     `STRIDE_MISMATCH`, a throwing probe with `STRIDE_PROBE_FAILED`.
 *   - Decode: when the matrix table is present it is read on the S2e path
 *     (one 20-f32 row per filter-state descriptor row, same order):
 *     `[itemIndex, matrix 9, offset 3, alpha, blurPx, flags, reserved x4]`.
 *     Rows are validated fail-closed against the filter-state table (count,
 *     itemIndex, alpha / blurPx / flags equality, finite matrix / offset,
 *     zero reserved words). The descriptor's composed `matrix` / `offset` /
 *     `alpha` / `blurPx` (and `colorMatrix` / `colorOffset` / `filterAlpha`
 *     aliases) come straight from the kernel row; the per-step `steps`
 *     matrices come from the kernel abi-v11 filter-step-matrix rows because
 *     the composite filter-exec consumes descriptor step matrices directly.
 *     Filter descriptors without kernel matrix rows fail closed.
 *
 * M452 GEOM-2 background-layer geometry table (kernel Cargo feature
 * `abi-v10`, export feature-detection):
 *   - Binding: when the bound core exports the 3 abi-v10 entry points
 *     (`air_render_bg_geometry_count` / `_ptr` / `_stride_floats`, probed to
 *     stride 24 f32) the adapter marks `bgGeometryAvailable`; a partial
 *     surface (an abi-v9-or-lower kernel export surface; dist carries the
 *     abi-v10 exports) leaves it false and the adapter never calls the
 *     abi-v10 exports. A wrong stride fails closed with `STRIDE_MISMATCH`, a
 *     throwing probe with `STRIDE_PROBE_FAILED`.
 *   - Decode: one 24-f32 row per concrete tile, or one summary row per layer
 *     (`tileCount = 0`) carrying the `BG_GEOMETRY_FLAG` outcome bits:
 *     `[nodeId, layerIndex, layerCount, tileIndex, tileCount, layerKind,
 *     sizeKind, repeatX, repeatY, clip, origin, flags, tileRect x/y/w/h,
 *     areaRect x/y/w/h, imageRect x/y/w/h]`. Rows are validated fail-closed
 *     (integer header fields, enum codes, known flag bits, flag outcome
 *     consistency, finite rects, contiguous `tileIndex` 0..tileCount-1 row
 *     groups with identical layer metadata, summary rows with zero tileRect)
 *     and materialize `plan.bgGeometry` / `out.bgGeometryRows` (decoded
 *     records with code names and flag booleans). When the exports are absent
 *     the mirror stays empty and the JS `applyBackgroundGeometryToPlan`
 *     re-derive path is unchanged.
 *
 * M478 COMP-1a per-step filter-matrix table (kernel Cargo feature `abi-v11`,
 * export feature-detection):
 *   - Binding: when the bound core exports the 3 abi-v11 entry points
 *     (`air_render_filter_step_matrix_count` / `_ptr` / `_stride_floats`,
 *     probed to stride 16 f32) the adapter marks `filterStepMatrixAvailable`;
 *     a partial surface (every committed core or an abi-v10 kernel) leaves it
 *     false and the adapter never calls the abi-v11 exports. A wrong stride
 *     fails closed with `STRIDE_MISMATCH`, a throwing probe with
 *     `STRIDE_PROBE_FAILED`.
 *   - Decode: when the table is present it is read on the S2e path (one
 *     16-f32 row per filter-step descriptor row, same order):
 *     `[itemIndex, stepIndex, matrix 9, offset 3, reserved x2]`. Rows are
 *     validated fail-closed against the filter-step table (count, itemIndex /
 *     stepIndex equality, finite matrix / offset, zero reserved words) and
 *     materialize `out.filterStepMatrices` / `out.filterStepMatrixCount`.
 *     The descriptor's per-step `steps[].matrix` / `steps[].offset` then come
 *     straight from the kernel rows; filter steps without kernel step-matrix
 *     rows fail closed with `INVALID_OUTPUT_RANGE`.
 *
 * M543 COMP-1b conic procedural-params table (kernel Cargo feature `abi-v12`,
 * export feature-detection):
 *   - Binding: when the bound core exports all 3 abi-v12 entry points
 *     (`air_render_bg_conic_count` / `_ptr` / `_stride_floats`, probed to
 *     header stride 16 f32) the adapter marks `bgConicAvailable`; cores without
 *     them skip conic decode cleanly. A wrong stride fails closed with
 *     `STRIDE_MISMATCH`, a throwing probe with `STRIDE_PROBE_FAILED`.
 *   - Decode: `_count` is the number of 16-f32 header rows, each followed
 *     inline by `stopCount` 8-f32 stop rows. Headers are decoded into the
 *     `{ kind: 'conic', repeating, angleDeg, fromAngleDeg, center, stops }`
 *     procedural shape and attached as `item.procedural` (plus `item.gradient`
 *     with pre-interned `stopBase`/`stopCount`) on matching kind-10 plan items
 *     and `procedural` on matching `plan.backgroundLayers[].layers[]` mirror
 *     layers. Malformed stride / flags / units / stop fields or out-of-bounds
 *     spans fail closed instead of recomputing in JS.
 *
 * Core ABI 5 handoff segments: `buildFromSegments(input, segments)` (or
 * `buildPlan({ ...input, segments })`) consumes `STYLE_ROWS` (kind 1),
 * `STYLE_UST1` (kind 2) and `LAYOUT_TREE_LINKS` (11) + `LAYOUT_CHILDREN` (12)
 * segments published by the style/layout producers through
 * `air_render_set_styles_from_segment` / `air_render_set_side_tables_from_segment`
 * / `air_render_set_tree_from_segments`; text runs/glyphs are still staged
 * from the JS text provider. Segment failures map to `HANDOFF_REJECTED` with
 * the `handoff-*` protocol error and `SegmentError` code.
 *
 * Pure ESM: no `node:` built-ins, no air-kernel-bridge import, no DOM/host
 * globals, LF endings.
 */

import {
  CORE_CAP_V5,
  canUseCore,
} from '../air-kernel-core/capability-router.mjs';
import {
} from '../air-kernel-core/core-loader.mjs';
import {
  CORE_HANDOFF_CAPABILITY,
  renderProtocolErrorToSegmentError,
} from '../air-kernel-core/handoff-segments.mjs';
import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
} from '../air-contracts/instance-layout.mjs';
import { DISPLAY } from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  decodeStyleRecordV2Strict,
} from '../air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_HOST_OWNED_WORDS,
  SIDE_TABLE_KIND,
  SIDE_V2_BG_CLIP,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BG_ORIGIN,
  SIDE_V2_BG_REPEAT,
  SIDE_V2_BG_SIZE_KIND,
  getClipShapeRefBoxMeta,
} from '../air-contracts/style-side-tables-core.mjs';
import { NODE_FLAGS } from '../air-contracts/abi.mjs';
import { SVG_NS } from '../air-vnode/helpers.mjs';
import {
  gradientFromV2Row,
  legacyBackgroundLayersFromV2Row,
  styleV2MetaOf,
} from './style-record-v2-normalize.mjs';
import { getStyleCoreRowIndex } from '../air-style/style-core-adapter.mjs';
import { packUst1SideTables } from './anim-kernel-adapter.mjs';
import { decodeOutputSideTables } from './anim-kernel-adapter.mjs';
import {
  LINEAR_BLEND_ID_BY_MODE,
  LINEAR_BLEND_MODES,
  classifyLayerBlendMode,
} from '../air-composite/group-layer.mjs';
import {
  AIR_PLAN_ANIMATION_META,
  AIR_PLAN_TRANSITION_META,
} from './render-plan-view.mjs';
import { normalizeRect } from './render-plan-base.mjs';
import {
  mergeV2HostExtrasFields,
  normalizeStyle,
  normalizeTextDecoration,
  normalizeTextRuns,
  normalizeViewport,
} from './render-plan-style.mjs';

export const RENDER_PLAN_CORE_SCHEMA = 'render-plan-core/1';
export const RENDER_PLAN_CORE_RENDER_ABI_VERSION = 3;
export const RENDER_PLAN_CORE_CORE_ABI_VERSION_V5 = 5;
// S5-7b (M496): the adapter binds unified core ABI 5 only (committed dist:
// 280 exports, capabilities 0x7ffffffe). ABI 2/3/4 bindings fail closed with
// CORE_ABI_VERSION_UNSUPPORTED.
export const RENDER_PLAN_CORE_SUPPORTED_CORE_ABI = Object.freeze([
  RENDER_PLAN_CORE_CORE_ABI_VERSION_V5,
]);
export const RENDER_PLAN_CORE_CAPABILITY = Object.freeze({
  RENDER: CORE_CAP_V5.RENDER,
  RENDER_EXT: CORE_CAP_V5.RENDER_EXT,
  ARENA_HANDOFF: CORE_HANDOFF_CAPABILITY,
});
// Core ABI v4 capability bits (M367 / crates/audit-core ABI.md): bit 13
// CAP_RENDER_FILTERS_GROUPS (S2e) and bit 14 CAP_RENDER_RESOURCES (S2d).
// Historical values only: S5-7b (M496) validates ABI 5 masks against the
// dist known mask 0x7ffffffe.
// Core ABI v5 capability bits (M396 / crates/audit-core ABI.md §13.3, M439
// 0xfffffe, M456 0x7ffffffe, M518 0x7ffffffe): the v4 bits 1..14 plus additive
// feature bits 15..21 and bits 22 CAP_RENDER_FILTER_MATRIX 0x400000 (abi-v9
// COMP-1 aggregated into dist), 23 CAP_RENDER_BG_GEOMETRY 0x800000 (abi-v10
// GEOM-2 aggregated into dist), 24 CAP_LAYOUT_STICKY_V1 0x1000000 (layout
// sticky-v1 linked into dist), 25 CAP_STYLE_SELECTOR_QUERY 0x2000000
// (style selector-query linked into dist), 26 CAP_RENDER_FILTER_STEP_MATRIX
// 0x4000000 (render abi-v11), 27 CAP_RENDER_BG_CONIC 0x8000000 (render
// abi-v12), 28 CAP_RENDER_GROUP_BOUNDS 0x10000000 (render abi-v13), 29
// CAP_STYLE_VALUES_PARSE 0x20000000 (style values-parse) and 30
// CAP_STYLE_INLINE_PARSE 0x40000000 (style inline-parse). KNOWN_MASK is the
// exact mask reported by the committed dist core.
export const RENDER_PLAN_CORE_CAPABILITY_V5 = Object.freeze({
  RENDER_S2F_CONTEXT: 0x8000,
  RENDER_S2I_INSTANCE_RANGE: 0x10000,
  RENDER_GEOM_CLIP: 0x20000,
  LAYOUT_TEXT: 0x40000,
  STYLE_SELECTOR_PARSE: 0x80000,
  SVG_QUERY: 0x100000,
  FONT_ATLAS_PLAN: 0x200000,
  RENDER_FILTER_MATRIX: 0x400000,
  RENDER_BG_GEOMETRY: 0x800000,
  LAYOUT_STICKY_V1: 0x1000000,
  STYLE_SELECTOR_QUERY: 0x2000000,
  RENDER_FILTER_STEP_MATRIX: 0x4000000,
  RENDER_BG_CONIC: 0x8000000,
  RENDER_GROUP_BOUNDS: 0x10000000,
  STYLE_VALUES_PARSE: 0x20000000,
  STYLE_INLINE_PARSE: 0x40000000,
  KNOWN_MASK: 0x7ffffffe,
});
export const RENDER_PLAN_CORE_REQUIRED_CAPABILITIES = Object.freeze(
  CORE_CAP_V5.RENDER | CORE_CAP_V5.RENDER_EXT,
);
// S5-7b (M496): the adapter binds core ABI 5 only. The required render export
// set on ABI 5 is the 55-export abi-v3 base (the exact hard-required subset of
// the committed dist 280-export surface); the additive S2d/S2e/S2f/S2i/
// abi-v9/abi-v10/abi-v11 slices stay export feature-detected. The historical
// per-ABI constants stay exported as pinned historical values only.
export const RENDER_PLAN_CORE_REQUIRED_EXPORTS_43 = Object.freeze([
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_build',
  'air_render_glyph_stride_u32',
  'air_render_grad_table_len',
  'air_render_grad_table_present',
  'air_render_grad_table_ptr',
  'air_render_grad_table_stop_count',
  'air_render_grad_table_used_texels',
  'air_render_grad_table_version',
  'air_render_grad_table_width',
  'air_render_gradient_stop_stride_u32',
  'air_render_gradient_stride_u32',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_matrices_ptr',
  'air_render_item_matrix_stride_floats',
  'air_render_item_stride_floats',
  'air_render_items_ptr',
  'air_render_last_status',
  'air_render_node_stride_u32',
  'air_render_plan_version',
  'air_render_protocol_error_len',
  'air_render_protocol_error_ptr',
  'air_render_run_stride_u32',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_gradients',
  'air_render_set_styles',
  'air_render_set_text',
  'air_render_set_transforms',
  'air_render_set_tree',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_transform_stride_u32',
  'air_render_unsupported_feature',
  'air_render_unsupported_node',
]);
export const RENDER_PLAN_CORE_REQUIRED_EXPORTS_52 = Object.freeze([
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_build',
  'air_render_clip_table_height',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_draw_item_count',
  'air_render_draw_items_ptr',
  'air_render_glyph_stride_u32',
  'air_render_grad_table_len',
  'air_render_grad_table_present',
  'air_render_grad_table_ptr',
  'air_render_grad_table_stop_count',
  'air_render_grad_table_used_texels',
  'air_render_grad_table_version',
  'air_render_grad_table_width',
  'air_render_gradient_stop_stride_u32',
  'air_render_gradient_stride_u32',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_matrices_ptr',
  'air_render_item_matrix_stride_floats',
  'air_render_item_stride_floats',
  'air_render_items_ptr',
  'air_render_last_status',
  'air_render_node_stride_u32',
  'air_render_plan_version',
  'air_render_protocol_error_len',
  'air_render_protocol_error_ptr',
  'air_render_run_stride_u32',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_gradients',
  'air_render_set_side_tables',
  'air_render_set_styles',
  'air_render_set_text',
  'air_render_set_transforms',
  'air_render_set_tree',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_text_shadow_count',
  'air_render_text_shadow_ptr',
  'air_render_transform_stride_u32',
  'air_render_unsupported_feature',
  'air_render_unsupported_node',
]);
export const RENDER_PLAN_CORE_REQUIRED_EXPORTS_55 = Object.freeze([
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_build',
  'air_render_clip_table_height',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_draw_item_count',
  'air_render_draw_items_ptr',
  'air_render_glyph_stride_u32',
  'air_render_grad_table_len',
  'air_render_grad_table_present',
  'air_render_grad_table_ptr',
  'air_render_grad_table_stop_count',
  'air_render_grad_table_used_texels',
  'air_render_grad_table_version',
  'air_render_grad_table_width',
  'air_render_gradient_stop_stride_u32',
  'air_render_gradient_stride_u32',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_matrices_ptr',
  'air_render_item_matrix_stride_floats',
  'air_render_item_stride_floats',
  'air_render_items_ptr',
  'air_render_last_status',
  'air_render_node_stride_u32',
  'air_render_plan_version',
  'air_render_protocol_error_len',
  'air_render_protocol_error_ptr',
  'air_render_run_stride_u32',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_gradients',
  'air_render_set_side_tables',
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles',
  'air_render_set_styles_from_segment',
  'air_render_set_text',
  'air_render_set_transforms',
  'air_render_set_tree',
  'air_render_set_tree_from_segments',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_text_shadow_count',
  'air_render_text_shadow_ptr',
  'air_render_transform_stride_u32',
  'air_render_unsupported_feature',
  'air_render_unsupported_node',
]);
export const RENDER_PLAN_CORE_HANDOFF_EXPORTS = Object.freeze([
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles_from_segment',
  'air_render_set_tree_from_segments',
]);
export const RENDER_PLAN_CORE_STAGING_MAX_BYTES = 64 * 1024 * 1024;
export const RENDER_PLAN_CORE_HOST_OWNED_WORDS = SIDE_TABLE_HOST_OWNED_WORDS;

export const ITEM_STRIDE_FLOATS = 72;
export const ITEM_MATRIX_STRIDE_FLOATS = 8;
export const BATCH_STRIDE_U32 = 8;
export const NODE_STRIDE_U32 = 12;
export const STYLE_STRIDE_U32 = STYLE_RECORD_V2_STRIDE_WORDS;
export const RUN_STRIDE_U32 = 16;
export const GLYPH_STRIDE_U32 = 20;
export const GRADIENT_STRIDE_U32 = 32;
export const GRADIENT_STOP_STRIDE_U32 = 8;
export const TRANSFORM_STRIDE_U32 = 20;
export const TEXT_SHADOW_STRIDE_FLOATS = 8;

// M368 S2d (kernel Cargo feature `abi-v5`, export feature-detected): resource
// input rows (`air_render_set_resources`, stride 16 u32) and the image-item
// descriptor table (`air_render_image_item_*`, stride 12 f32).
export const RESOURCE_STRIDE_U32 = 16;
export const IMAGE_ITEM_STRIDE_FLOATS = 12;
export const RENDER_PLAN_CORE_MAX_RESOURCES = 262144;
export const RESOURCE_QUAD_KIND = Object.freeze({ STYLE: 0, IMG: 1, SVG: 2 });
export const RESOURCE_FLAG_UV_PRESENT = 1;
export const IMAGE_ITEM_FLAG = Object.freeze({
  OBJECT_FIT_GEOMETRY: 1 << 0,
  PLACEHOLDER: 1 << 1,
  SVG: 1 << 2,
  LAYER: 1 << 3,
});
export const RENDER_PLAN_CORE_S2D_EXPORTS = Object.freeze([
  'air_render_resource_stride_u32',
  'air_render_set_resources',
  'air_render_image_item_count',
  'air_render_image_item_ptr',
  'air_render_image_item_stride_floats',
]);
export const OBJECT_FIT_NAME_BY_CODE = Object.freeze(['unset', 'fill', 'contain', 'cover', 'none', 'scale-down']);

// M377 S2e (kernel Cargo feature `abi-v4`, export feature-detected): blend
// input rows (`air_render_set_blend`, stride 2 u32 per tree node row), the
// group descriptor table (stride 12 f32) and the filter-state / step /
// function descriptor tables (strides 8 / 4 / 12 f32).
export const BLEND_STRIDE_U32 = 2;
export const GROUP_STRIDE_FLOATS = 12;
export const FILTER_STATE_STRIDE_FLOATS = 8;
export const FILTER_STEP_STRIDE_FLOATS = 4;
export const FILTER_FUNCTION_STRIDE_FLOATS = 12;
export const RENDER_PLAN_CORE_S2E_EXPORTS = Object.freeze([
  'air_render_set_blend',
  'air_render_group_count',
  'air_render_group_ptr',
  'air_render_group_stride_floats',
  'air_render_filter_state_count',
  'air_render_filter_state_ptr',
  'air_render_filter_state_stride_floats',
  'air_render_filter_step_count',
  'air_render_filter_step_ptr',
  'air_render_filter_step_stride_floats',
  'air_render_filter_function_count',
  'air_render_filter_function_ptr',
  'air_render_filter_function_stride_floats',
]);
// M388 S2f (kernel Cargo feature `abi-v6`, export feature-detected): the
// build-wide gradient context staged through `air_render_set_context` and the
// background-layer info output table (`air_render_bg_layer_info_*`, stride 12
// f32, one row per emitted backgroundLayers gradient item).
export const BG_LAYER_INFO_STRIDE_FLOATS = 12;
export const RENDER_PLAN_CORE_S2F_EXPORTS = Object.freeze([
  'air_render_set_context',
  'air_render_bg_layer_info_count',
  'air_render_bg_layer_info_ptr',
  'air_render_bg_layer_info_stride_floats',
]);
export const BG_LAYER_INFO_OFF = Object.freeze({
  ITEM_INDEX: 0,
  NODE_ID: 1,
  LAYER_INDEX: 2,
  LAYER_COUNT: 3,
  PAINT: 4,
  REPEAT: 5,
  FALLBACK: 6,
  TILE_INDEX: 7,
  TILE_COUNT: 8,
  PSEUDO: 9,
  LAYER_TYPE: 10,
  RESERVED: 11,
});
// JS mirror `paint` codes: 1 single, 2 tiles, 3 fallback, 4 scaled.
export const BG_LAYER_PAINT_BY_CODE = Object.freeze({ 1: 'single', 2: 'tiles', 3: 'fallback', 4: 'scaled' });
// JS mirror `gradientRepeat` codes: 0 none / 1 single (`inBoxOrdered`) carry
// no `gradientRepeat` field; 2 clipped, 3 tiles, 4 fallback, 5 scaled.
export const BG_LAYER_REPEAT_BY_CODE = Object.freeze({ 2: 'clipped', 3: 'tiles', 4: 'fallback', 5: 'scaled' });
// JS mirror `gradientFallback` reason codes (0 = none).
export const BG_LAYER_FALLBACK_BY_CODE = Object.freeze({
  1: 'length-stop-unresolved',
  2: 'zero-period',
  3: 'cycle-phase',
  4: 'angled-repeating',
  5: 'rounded-corners',
  6: 'tile-budget',
});
export const BG_LAYER_TYPE_GRADIENT = 1;
export const BG_LAYER_REPEAT_TILES = 3;
// M394 S2i Stage B (kernel Cargo feature `abi-v7`, export feature-detected):
// per-item instance-range output table (`air_render_item_instance_range_*`,
// u32 stride 2 rows `[instanceStart, instanceCount]`, one row per item row)
// describing the kernel-expanded instance stream. Lower cores (abi-v6 and
// below) lack these exports and keep the 1:1 item<->instance behavior.
export const ITEM_INSTANCE_RANGE_STRIDE_U32 = 2;
export const RENDER_PLAN_CORE_S2I_EXPORTS = Object.freeze([
  'air_render_item_instance_range_count',
  'air_render_item_instance_range_ptr',
  'air_render_item_instance_range_stride_u32',
]);
// M502 GEOM-1 clip refbox staging (kernel Cargo feature `abi-v8`, export
// feature-detected): per-node clip reference-box rows (`air_render_set_clip_refbox`,
// stride `air_render_clip_refbox_stride_u32` = 16 u32 words:
// `[kind, borderBox x,y,w,h (f32 bits), border t/r/b/l (f32 bits), padding
// t/r/b/l (f32 bits), reserved x3]`). `kind` 0 = none (keep the UST1 clip row's
// stored refBox), 1 = border-box, 2 = padding-box, 3 = content-box,
// 4 = fill-box, 5 = stroke-box. dist carries the exports (CAP_RENDER_GEOM_CLIP);
// lower cores lack them and keep the stored-refBox path.
export const CLIP_REFBOX_STRIDE_U32 = 16;
export const RENDER_PLAN_CORE_CLIP_REFBOX_EXPORTS = Object.freeze([
  'air_render_set_clip_refbox',
  'air_render_clip_refbox_stride_u32',
]);
export const CLIP_REFBOX_KIND = Object.freeze({
  NONE: 0,
  BORDER_BOX: 1,
  PADDING_BOX: 2,
  CONTENT_BOX: 3,
  FILL_BOX: 4,
  STROKE_BOX: 5,
});
// M531: style kernel per-node clip reference-box map exports (linked into the
// unified core under the style namespace, `clip-geometry-box` Cargo feature).
// The kernel exposes a packed `[nodeIndex, code, ...]` u32 map rebuilt at the
// start of every style resolve: `nodeIndex` is the 0-based node row index on
// `air_style_styles_ptr` (node 0 = tree root), `code` is the CSS
// reference-box code 1 border-box / 2 padding-box / 3 content-box / 4
// fill-box / 5 stroke-box. Absence means the CSS default border-box. Render
// staging translates the CSS codes to the render-kernel kinds (1->1, 2->2,
// 3->3, 4->3 fill-box used value = content box, 5->1 stroke-box used value =
// border box). Both exports are feature-detected; a partial surface leaves
// `styleRefboxMapAvailable` false and kernel-resolved rows keep the JS default
// border-box kind.
export const RENDER_PLAN_CORE_STYLE_REFBOX_MAP_EXPORTS = Object.freeze([
  'air_style_clip_refbox_map_ptr',
  'air_style_clip_refbox_map_len',
]);
export const CLIP_REFBOX_CODE_TO_KIND = Object.freeze({
  1: CLIP_REFBOX_KIND.BORDER_BOX,
  2: CLIP_REFBOX_KIND.PADDING_BOX,
  3: CLIP_REFBOX_KIND.CONTENT_BOX,
  4: CLIP_REFBOX_KIND.CONTENT_BOX,
  5: CLIP_REFBOX_KIND.BORDER_BOX,
});
// M431 COMP-1 phase 2 (kernel Cargo feature `abi-v9`, export
// feature-detected): the kernel composes the per-filter-state 3x3 colour
// matrix + 3-element offset from its resolved filter step rows and exposes
// one 20-f32 row per filter-state descriptor row through
// `air_render_filter_matrix_count` / `_ptr` / `_stride_floats`
// (`[itemIndex, matrix 9, offset 3, alpha, blurPx, flags, reserved x4]`).
// Lower cores (abi-v8 and below) lack these exports; a bound core that
// resolves filter descriptors without kernel matrix rows fails closed
// instead of re-deriving them in JS. dist carries them (M439).
export const FILTER_MATRIX_STRIDE_FLOATS = 20;
export const FILTER_MATRIX_OFF = Object.freeze({
  ITEM_INDEX: 0,
  MATRIX: 1,
  OFFSET: 10,
  ALPHA: 13,
  BLUR_PX: 14,
  FLAGS: 15,
  RESERVED: 16,
});
export const RENDER_PLAN_CORE_ABI_V9_EXPORTS = Object.freeze([
  'air_render_filter_matrix_count',
  'air_render_filter_matrix_ptr',
  'air_render_filter_matrix_stride_floats',
]);
// M452 GEOM-2 G2-b (kernel Cargo feature `abi-v10`, export feature-detected):
// the kernel resolves the UST1 `backgroundLayers` per-layer geometry fields
// (size / position / repeat / clip / origin) into a 24-f32 row table through
// `air_render_bg_geometry_count` / `_ptr` / `_stride_floats`:
// `[nodeId, layerIndex, layerCount, tileIndex, tileCount, layerKind, sizeKind,
// repeatX, repeatY, clip, origin, flags, tileRect x/y/w/h, areaRect x/y/w/h,
// imageRect x/y/w/h]`. One row per concrete tile, or one summary row per
// layer (`tileCount = 0`) carrying the `BG_GEOMETRY_FLAG` outcome bits.
// Lower cores (abi-v9 and below) lack
// these exports and keep an empty mirror plus the JS
// `applyBackgroundGeometryToPlan` re-derive path; dist carries them (M439).
export const BG_GEOMETRY_STRIDE_FLOATS = 24;
export const BG_GEOMETRY_OFF = Object.freeze({
  NODE_ID: 0,
  LAYER_INDEX: 1,
  LAYER_COUNT: 2,
  TILE_INDEX: 3,
  TILE_COUNT: 4,
  LAYER_KIND: 5,
  SIZE_KIND: 6,
  REPEAT_X: 7,
  REPEAT_Y: 8,
  CLIP: 9,
  ORIGIN: 10,
  FLAGS: 11,
  TILE_RECT: 12,
  AREA_RECT: 16,
  IMAGE_RECT: 20,
});
export const BG_GEOMETRY_FLAG = Object.freeze({
  KEEP_LEGACY: 1 << 0,
  EMPTY: 1 << 1,
  TILE_BUDGET: 1 << 2,
  CLIP_TEXT: 1 << 3,
});
export const BG_GEOMETRY_FLAG_KNOWN_MASK = 0xf;
export const BG_GEOMETRY_LAYER_KIND_BY_CODE = Object.freeze({
  [SIDE_V2_BG_LAYER_KIND.color]: 'color',
  [SIDE_V2_BG_LAYER_KIND.gradient]: 'gradient',
  [SIDE_V2_BG_LAYER_KIND.image]: 'image',
  [SIDE_V2_BG_LAYER_KIND.text]: 'text',
});
export const BG_GEOMETRY_SIZE_KIND_BY_CODE = Object.freeze({
  [SIDE_V2_BG_SIZE_KIND.unset]: 'unset',
  [SIDE_V2_BG_SIZE_KIND.auto]: 'auto',
  [SIDE_V2_BG_SIZE_KIND.cover]: 'cover',
  [SIDE_V2_BG_SIZE_KIND.contain]: 'contain',
  [SIDE_V2_BG_SIZE_KIND.explicit]: 'explicit',
});
export const BG_GEOMETRY_REPEAT_BY_CODE = Object.freeze({
  [SIDE_V2_BG_REPEAT.unset]: 'unset',
  [SIDE_V2_BG_REPEAT.repeat]: 'repeat',
  [SIDE_V2_BG_REPEAT.noRepeat]: 'no-repeat',
  [SIDE_V2_BG_REPEAT.space]: 'space',
  [SIDE_V2_BG_REPEAT.round]: 'round',
});
export const BG_GEOMETRY_CLIP_BY_CODE = Object.freeze({
  [SIDE_V2_BG_CLIP.unset]: 'unset',
  [SIDE_V2_BG_CLIP.borderBox]: 'border-box',
  [SIDE_V2_BG_CLIP.paddingBox]: 'padding-box',
  [SIDE_V2_BG_CLIP.contentBox]: 'content-box',
  [SIDE_V2_BG_CLIP.text]: 'text',
});
export const BG_GEOMETRY_ORIGIN_BY_CODE = Object.freeze({
  [SIDE_V2_BG_ORIGIN.unset]: 'unset',
  [SIDE_V2_BG_ORIGIN.borderBox]: 'border-box',
  [SIDE_V2_BG_ORIGIN.paddingBox]: 'padding-box',
  [SIDE_V2_BG_ORIGIN.contentBox]: 'content-box',
});
export const RENDER_PLAN_CORE_ABI_V10_EXPORTS = Object.freeze([
  'air_render_bg_geometry_count',
  'air_render_bg_geometry_ptr',
  'air_render_bg_geometry_stride_floats',
]);
// M478 COMP-1a (kernel Cargo feature `abi-v11`, export feature-detected):
// alongside the 4-f32 filter-step table the kernel emits one 16-f32 row per
// resolved colour-matrix filter step holding that step's own 3x3 colour
// matrix + 3 offset through `air_render_filter_step_matrix_count` / `_ptr` /
// `_stride_floats` (`[itemIndex, stepIndex, matrix 9, offset 3, reserved x2]`).
// Lower cores (abi-v10 and below) lack these exports; a bound core that
// resolves filter steps without kernel per-step matrix rows fails closed
// instead of re-deriving them in JS. dist carries them.
export const FILTER_STEP_MATRIX_STRIDE_FLOATS = 16;
export const FILTER_STEP_MATRIX_OFF = Object.freeze({
  ITEM_INDEX: 0,
  STEP_INDEX: 1,
  MATRIX: 2,
  OFFSET: 11,
  RESERVED: 14,
});
export const RENDER_PLAN_CORE_ABI_V11_EXPORTS = Object.freeze([
  'air_render_filter_step_matrix_count',
  'air_render_filter_step_matrix_ptr',
  'air_render_filter_step_matrix_stride_floats',
]);
// M543 COMP-1b (kernel Cargo feature `abi-v12`, export feature-detected): the
// kernel computes the conic procedural-params table from the staged UST1
// `backgroundLayers` / `gradients` side tables through
// `air_render_bg_conic_count` / `_ptr` / `_stride_floats`. `_count` returns
// the number of 16-f32 header rows; each header is followed inline by
// `stopCount` 8-f32 stop rows, so total flat float length is
// `sum(16 + stopCount * 8)` with no separate byte-length export. Header row:
// `[nodeId, layerIndex, layerCount, gradientKind, flags, fromAngleDeg,
// angleDeg, centerX unit/value/pxTerm/0, centerY unit/value/pxTerm/0,
// stopCount]`. Stop row: `[offset, r, g, b, a, flags, 0, 0]`. The decoded
// `procedural` params attach to matching plan kind-10 items and
// `plan.backgroundLayers[].layers[]` mirror layers. Lower cores lack the
// abi-v12 exports and cleanly skip conic decode.
const BG_CONIC_STRIDE_FLOATS = 16;
const BG_CONIC_STOP_STRIDE_FLOATS = 8;
const BG_CONIC_OFF = Object.freeze({
  NODE_ID: 0,
  LAYER_INDEX: 1,
  LAYER_COUNT: 2,
  KIND: 3,
  FLAGS: 4,
  FROM_ANGLE_DEG: 5,
  ANGLE_DEG: 6,
  CENTER_X: 7,
  CENTER_Y: 11,
  STOP_COUNT: 15,
});
const BG_CONIC_STOP_OFF = Object.freeze({
  OFFSET: 0,
  COLOR: 1,
  FLAGS: 5,
});
const BG_CONIC_FLAG = Object.freeze({
  REPEATING: 1 << 0,
  FROM_ANGLE_NULL: 1 << 1,
  CENTER_X_FALLBACK: 1 << 2,
  CENTER_Y_FALLBACK: 1 << 3,
});
const BG_CONIC_FLAG_KNOWN_MASK = 0xf;
const BG_CONIC_STOP_FLAG = Object.freeze({ OFFSET_UNRESOLVED: 1 << 0 });
const BG_CONIC_STOP_FLAG_KNOWN_MASK = 0x1;
const RENDER_PLAN_CORE_ABI_V12_EXPORTS = Object.freeze([
  'air_render_bg_conic_count',
  'air_render_bg_conic_ptr',
  'air_render_bg_conic_stride_floats',
]);
// UST1 SIDE_V2_UNIT code -> JS conic center length unit name (0 = center
// fallback handled separately; 8 = linear calc handled via expression).
const BG_CONIC_UNIT_NAME = Object.freeze({
  1: 'px',
  2: '%',
  3: 'em',
  4: 'rem',
  5: 'vw',
  6: 'vh',
  9: 'ch',
});
// Enumerable marker attached to `packed` / `drawPacked` when the kernel
// itself expanded the instance stream (abi-v7 range table present). Consumers
// use it to skip JS renderer repack; enumerable so spread/clone wrappers keep
// it (M304 §3.3/§3.4).
export const KERNEL_EXPANDED_INSTANCE_STREAM = 'kernel-expanded';
export const DEFAULT_ROOT_FONT_SIZE = 16;
export const DEFAULT_MAX_GRADIENT_REPEAT_TILES = 512;
export const MAX_GRADIENT_REPEAT_TILES = 4096;
function objectFromEntries(entries) {
  const out = {};
  for (const [key, value] of entries) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

export const BLEND_CODE_BY_MODE = Object.freeze({
  ...LINEAR_BLEND_ID_BY_MODE,
  'plus-lighter': 16,
});
export const BLEND_MODE_BY_CODE = Object.freeze(
  objectFromEntries(Object.entries(BLEND_CODE_BY_MODE).map(([mode, code]) => [code, mode])),
);
export const ISOLATION_CODE_BY_KEYWORD = Object.freeze({ auto: 0, isolate: 1 });
export const ISOLATION_KEYWORD_BY_CODE = Object.freeze(['auto', 'isolate']);
export const FILTER_KIND_NAME_BY_CODE = Object.freeze({
  1: 'blur',
  2: 'brightness',
  3: 'contrast',
  4: 'grayscale',
  5: 'invert',
  6: 'opacity',
  7: 'saturate',
  8: 'sepia',
  9: 'hue-rotate',
  10: 'url',
  11: 'drop-shadow',
});
export const FILTER_STATE_FLAG = Object.freeze({
  SUPPORTED: 1 << 0,
  TRUNCATED: 1 << 1,
  HAS_COLOR_OPS: 1 << 2,
  NEEDS_OFFSCREEN_PASS: 1 << 3,
  HAS_DROP_SHADOW: 1 << 4,
  HAS_URL: 1 << 5,
  HAS_STEPS_WORK: 1 << 6,
  HAS_ALPHA_WORK: 1 << 7,
  HAS_BLUR_WORK: 1 << 8,
});

// M268 S2c: staged text metadata descriptor rows appended to the styles input
// table (stride 128 u32 words, never referenced by a node `style_row`). The
// text node `rect_flags` bits 8..31 hold the 1-based TEXT_PAINT descriptor id,
// run row words 13 / 14 hold decoration / ellipsis descriptor ids and run word
// 15 is reserved zero.
export const TEXT_META_STRIDE_U32 = STYLE_STRIDE_U32;
export const TEXT_META_MAGIC = 0x53430000;
export const TEXT_META_KIND = Object.freeze({
  DECORATION: 1,
  SELECTION: 2,
  ELLIPSIS: 3,
  TEXT_GRADIENT: 4,
  TEXT_PAINT: 5,
});
export const TEXT_GRADIENT_MAX_STOPS = 22;
export const TEXT_META_ITEM = Object.freeze({
  SELECTED: 1,
  ELLIPSIS: 2,
  TEXT_GRADIENT: 4,
  DECORATION: 8,
  SELECTION: 16,
  DECO_LINE_SHIFT: 5,
  DECO_STYLE_SHIFT: 8,
});
export const TEXT_DECORATION_MODES = Object.freeze({
  LINES: Object.freeze(['underline', 'overline', 'line-through', 'blink']),
  STYLES: Object.freeze(['solid', 'double', 'dotted', 'dashed', 'wavy']),
});

export const RENDER_PLAN_CORE_STRIDES = Object.freeze({
  itemFloats: ITEM_STRIDE_FLOATS,
  itemMatrixFloats: ITEM_MATRIX_STRIDE_FLOATS,
  instanceFloats: INSTANCE_STRIDE_FLOATS,
  batchU32: BATCH_STRIDE_U32,
  nodeU32: NODE_STRIDE_U32,
  styleU32: STYLE_STRIDE_U32,
  runU32: RUN_STRIDE_U32,
  glyphU32: GLYPH_STRIDE_U32,
  gradientU32: GRADIENT_STRIDE_U32,
  gradientStopU32: GRADIENT_STOP_STRIDE_U32,
  transformU32: TRANSFORM_STRIDE_U32,
});

export const RENDER_PLAN_CORE_STRIDE_PROBES = Object.freeze({
  itemFloats: 'air_render_item_stride_floats',
  itemMatrixFloats: 'air_render_item_matrix_stride_floats',
  instanceFloats: 'air_render_instance_stride_floats',
  batchU32: 'air_render_batch_stride_u32',
  nodeU32: 'air_render_node_stride_u32',
  styleU32: 'air_render_style_stride_u32',
  runU32: 'air_render_run_stride_u32',
  glyphU32: 'air_render_glyph_stride_u32',
  gradientU32: 'air_render_gradient_stride_u32',
  gradientStopU32: 'air_render_gradient_stop_stride_u32',
  transformU32: 'air_render_transform_stride_u32',
});

export const RENDER_PLAN_CORE_STATUS = Object.freeze({
  OK: 0,
  INVALID_HANDLE: 1,
  PROTOCOL_ERROR: 2,
  UNSUPPORTED_FEATURE: 3,
  INVALID_ARGUMENT: 4,
});

export const RENDER_PLAN_CORE_STATUS_NAME = Object.freeze({
  0: 'OK',
  1: 'INVALID_HANDLE',
  2: 'PROTOCOL_ERROR',
  3: 'UNSUPPORTED_FEATURE',
  4: 'INVALID_ARGUMENT',
});

export const RENDER_PLAN_CORE_FEATURE = Object.freeze({
  GRADIENT_TABLE: 1,
  SHADOW_TABLE: 2,
  TRANSFORM_TABLE: 3,
  CLIP_SHAPE_TABLE: 4,
  FILTER_CHAIN: 5,
  BACKDROP_FILTER_CHAIN: 6,
  BACKGROUND_LAYERS: 7,
  GRID_TRACKS: 8,
  ANIMATIONS: 9,
  TEXT_EXTRAS: 10,
  TABLE_STYLE: 11,
  IMAGES: 12,
  BORDER_WIDTH_UNIT: 13,
  UNKNOWN_ENUM: 14,
  VISIBILITY: 15,
  FILTER_URL: 16,
  FILTER_DROP_SHADOW: 17,
  FILTER_COMPOSITE: 18,
  BG_LAYER_CONIC: 19,
  BG_LAYER_IMAGE: 20,
  BG_LAYER_COLOR: 21,
  BG_LAYER_REPEATING_TILED: 22,
  BG_LAYER_REPEATING_CLIPPED: 23,
  GROUP_ISOLATION: 24,
  PSEUDO_DECORATION: 25,
  PSEUDO_SELECTION: 26,
  PSEUDO_TEXT_GRADIENT: 27,
  PSEUDO_CONTENT_BOX_UNIT: 28,
  TEXT_GRADIENT_STOPS: 29,
  BG_GEOMETRY_PADDING_UNIT: 30,
});

export const RENDER_PLAN_CORE_FEATURE_NAME = Object.freeze({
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
  30: 'bg-geometry-padding-unit',
});

export const RENDER_PLAN_CORE_ERROR = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_SOURCE: 'INVALID_SOURCE',
  INVALID_EXPORTS: 'INVALID_EXPORTS',
  MISSING_EXPORTS: 'MISSING_EXPORTS',
  ABI_PROBE_FAILED: 'ABI_PROBE_FAILED',
  ABI_VERSION_MISMATCH: 'ABI_VERSION_MISMATCH',
  CORE_PROBES_MISSING: 'CORE_PROBES_MISSING',
  CORE_PROBE_FAILED: 'CORE_PROBE_FAILED',
  CORE_ABI_VERSION_UNSUPPORTED: 'CORE_ABI_VERSION_UNSUPPORTED',
  CAPABILITIES_INVALID: 'CAPABILITIES_INVALID',
  CAPABILITY_UNSUPPORTED: 'CAPABILITY_UNSUPPORTED',
  MEMORY_INVALID: 'MEMORY_INVALID',
  MEMORY_MISMATCH: 'MEMORY_MISMATCH',
  STRIDE_PROBE_FAILED: 'STRIDE_PROBE_FAILED',
  STRIDE_MISMATCH: 'STRIDE_MISMATCH',
  DISPOSED: 'DISPOSED',
  SESSION_NEW_FAILED: 'SESSION_NEW_FAILED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_VIEWPORT: 'INVALID_VIEWPORT',
  STAGING_CAPACITY_EXCEEDED: 'STAGING_CAPACITY_EXCEEDED',
  INVALID_OUTPUT_POINTER: 'INVALID_OUTPUT_POINTER',
  INVALID_OUTPUT_RANGE: 'INVALID_OUTPUT_RANGE',
  KERNEL_INVALID_HANDLE: 'KERNEL_INVALID_HANDLE',
  KERNEL_PROTOCOL_ERROR: 'KERNEL_PROTOCOL_ERROR',
  KERNEL_UNSUPPORTED_FEATURE: 'KERNEL_UNSUPPORTED_FEATURE',
  KERNEL_INVALID_ARGUMENT: 'KERNEL_INVALID_ARGUMENT',
  KERNEL_UNKNOWN_STATUS: 'KERNEL_UNKNOWN_STATUS',
  STAGING_UNSUPPORTED_PSEUDO: 'STAGING_UNSUPPORTED_PSEUDO',
  STAGING_UNSUPPORTED_LEGACY_EXTRAS: 'STAGING_UNSUPPORTED_LEGACY_EXTRAS',
  STAGING_UNSUPPORTED_BLEND: 'STAGING_UNSUPPORTED_BLEND',
  STAGING_UNSUPPORTED_RESOURCE: 'STAGING_UNSUPPORTED_RESOURCE',
  STAGING_UNSUPPORTED_ANIMATION: 'STAGING_UNSUPPORTED_ANIMATION',
  STAGING_UNSUPPORTED_TEXT: 'STAGING_UNSUPPORTED_TEXT',
  STAGING_UNSUPPORTED_BAKED_TRANSFORM: 'STAGING_UNSUPPORTED_BAKED_TRANSFORM',
  STAGING_UNSUPPORTED_STYLE: 'STAGING_UNSUPPORTED_STYLE',
  STAGING_UNSUPPORTED_SEGMENT: 'STAGING_UNSUPPORTED_SEGMENT',
  HANDOFF_UNAVAILABLE: 'HANDOFF_UNAVAILABLE',
  HANDOFF_REJECTED: 'HANDOFF_REJECTED',
  STYLE_REFBOX_MAP_INVALID: 'STYLE_REFBOX_MAP_INVALID',
});

export class RenderPlanCoreError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'RenderPlanCoreError';
    this.code = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

function coreError(message, code, details) {
  return new RenderPlanCoreError(message, code, details);
}

const OWN = Object.prototype.hasOwnProperty;

function isObjectLike(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function readProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

// Allocation-free property read for hot paths that only need the value and
// treat a throwing accessor as absent (same fallback as readProp callers).
function safeGet(target, key) {
  try {
    return target[key];
  } catch (_safeGetError) {
    return undefined;
  }
}

function errorText(error) {
  return error && error.message ? error.message : String(error);
}

function isMemoryLike(value) {
  if (!isObjectLike(value)) return false;
  const bufferRes = readProp(value, 'buffer');
  if (!bufferRes.ok) return false;
  const buffer = bufferRes.value;
  if (!buffer || typeof buffer !== 'object') return false;
  return typeof buffer.byteLength === 'number' && Number.isFinite(buffer.byteLength) && buffer.byteLength > 0;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function present(value) {
  return value !== undefined && value !== null;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32Bits(value) {
  f32Scratch[0] = Math.fround(value);
  return u32Scratch[0] >>> 0;
}

function bitsToF32(bits) {
  u32Scratch[0] = bits >>> 0;
  return f32Scratch[0];
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function defaultLayoutOf() {
  return null;
}

// ---------------------------------------------------------------------------
// Core binding validation
// ---------------------------------------------------------------------------

function extractCoreBinding(coreInput) {
  if (!isObjectLike(coreInput)) {
    throw coreError(
      `render-plan core binding must be an object { exports, memory } (received ${typeof coreInput})`,
      RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
    );
  }
  let wrapper = coreInput;
  if (isObjectLike(coreInput.core)) wrapper = coreInput.core;
  else if (isObjectLike(coreInput.unifiedCore)) wrapper = coreInput.unifiedCore;
  else if (!present(readProp(coreInput, 'exports').value) && isObjectLike(coreInput.renderPlanCore)) wrapper = coreInput.renderPlanCore;
  const exportsRes = readProp(wrapper, 'exports');
  let exportsObj = exportsRes.ok ? exportsRes.value : undefined;
  let wrapperMemory = readProp(wrapper, 'memory').value;
  if (!isObjectLike(exportsObj)) {
    const abiProbe = readProp(wrapper, 'air_core_abi_version');
    if (abiProbe.ok && typeof abiProbe.value === 'function') {
      exportsObj = wrapper;
      if (!present(wrapperMemory)) wrapperMemory = readProp(wrapper, 'memory').value;
    }
  }
  if (!isObjectLike(exportsObj)) {
    throw coreError(
      'render-plan core binding requires a unified-core exports object (exports or { exports, memory })',
      RENDER_PLAN_CORE_ERROR.INVALID_EXPORTS,
      { reason: 'exports-missing' },
    );
  }
  return { exportsObj, wrapperMemory };
}

function validateCapabilitiesKnownMask(rawMask, knownMask, abiVersion) {
  if (typeof rawMask !== 'number' || !Number.isInteger(rawMask) || rawMask < 0 || rawMask > 0xffffffff) {
    throw new RangeError(`air_core_capabilities must be a uint32 integer, got ${String(rawMask)}`);
  }
  const mask = rawMask >>> 0;
  if ((mask & 1) !== 0) {
    throw new RangeError(`air_core_capabilities sets the reserved bit 0 (mask ${mask}); reserved bits must be 0`);
  }
  const unknown = (mask & ~knownMask) >>> 0;
  if (unknown !== 0) {
    throw new RangeError(
      `air_core_capabilities carries unknown bits ${unknown.toString(16)} (mask ${mask}); refusing to route on an unrecognised mask for Core ABI ${abiVersion}`,
    );
  }
  return mask;
}

export function validateRenderPlanCoreBinding(coreInput) {
  const { exportsObj, wrapperMemory } = extractCoreBinding(coreInput);
  const abiFnRes = readProp(exportsObj, 'air_core_abi_version');
  const capsFnRes = readProp(exportsObj, 'air_core_capabilities');
  const missingProbes = [];
  if (!abiFnRes.ok || typeof abiFnRes.value !== 'function') missingProbes.push('air_core_abi_version');
  if (!capsFnRes.ok || typeof capsFnRes.value !== 'function') missingProbes.push('air_core_capabilities');
  if (missingProbes.length > 0) {
    throw coreError(
      `render-plan core binding is missing unified-core probes: ${missingProbes.join(', ')}`,
      RENDER_PLAN_CORE_ERROR.CORE_PROBES_MISSING,
      { missing: missingProbes },
    );
  }
  let coreAbiVersion;
  try {
    coreAbiVersion = abiFnRes.value.call(exportsObj);
  } catch (error) {
    throw coreError(
      `render-plan core air_core_abi_version() threw: ${errorText(error)}`,
      RENDER_PLAN_CORE_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_abi_version', cause: error },
    );
  }
  // S5-7b (M496): core ABI 5 only. ABI 1..4 cores are rejected fail-closed;
  // the adapter never binds a legacy multi-ABI core surface.
  if (coreAbiVersion !== RENDER_PLAN_CORE_CORE_ABI_VERSION_V5) {
    throw coreError(
      `render-plan core ABI version ${String(coreAbiVersion)} is unsupported (expected ${RENDER_PLAN_CORE_SUPPORTED_CORE_ABI.join(' or ')})`,
      RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
      { abiVersion: coreAbiVersion, supported: RENDER_PLAN_CORE_SUPPORTED_CORE_ABI },
    );
  }
  let rawMask;
  try {
    rawMask = capsFnRes.value.call(exportsObj);
  } catch (error) {
    throw coreError(
      `render-plan core air_core_capabilities() threw: ${errorText(error)}`,
      RENDER_PLAN_CORE_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_capabilities', cause: error },
    );
  }
  let capabilities;
  try {
    capabilities = validateCapabilitiesKnownMask(rawMask, RENDER_PLAN_CORE_CAPABILITY_V5.KNOWN_MASK, RENDER_PLAN_CORE_CORE_ABI_VERSION_V5);
  } catch (error) {
    throw coreError(
      `render-plan core capability mask is invalid: ${errorText(error)}`,
      RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
      { capabilities: rawMask, cause: error },
    );
  }
  const renderNamespaceOk = canUseCore(capabilities, 'render', { abi: RENDER_PLAN_CORE_CORE_ABI_VERSION_V5 });
  if (!renderNamespaceOk) {
    throw coreError(
      `render-plan core capabilities mask ${capabilities} does not include the render namespace bit (${CORE_CAP_V5.RENDER})`,
      RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
      {
        capabilities,
        namespace: 'render',
        requiredBit: CORE_CAP_V5.RENDER,
        required: CORE_CAP_V5.RENDER,
      },
    );
  }
  const renderExtBit = CORE_CAP_V5.RENDER_EXT;
  if ((capabilities & renderExtBit) === 0) {
    throw coreError(
      `render-plan core capabilities mask ${capabilities} lacks CAP_RENDER_EXT (${renderExtBit}); the staging adapter requires the abi-v2 render side-table/clip/draw-map surface`,
      RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
      {
        capabilities,
        namespace: 'render',
        requiredBit: renderExtBit,
        required: renderExtBit,
        reason: 'render-ext-missing',
      },
    );
  }
  const memoryFromExports = readProp(exportsObj, 'memory').value;
  const memory = present(memoryFromExports) ? memoryFromExports : wrapperMemory;
  if (present(memoryFromExports) && present(wrapperMemory) && memoryFromExports !== wrapperMemory) {
    throw coreError(
      'render-plan core exports.memory and wrapper memory are different objects',
      RENDER_PLAN_CORE_ERROR.MEMORY_MISMATCH,
      { reason: 'exports-vs-wrapper' },
    );
  }
  if (!present(memory)) {
    throw coreError(
      'render-plan core binding requires a shared wasm memory (exports.memory)',
      RENDER_PLAN_CORE_ERROR.MEMORY_INVALID,
      { reason: 'missing' },
    );
  }
  if (!isMemoryLike(memory)) {
    throw coreError(
      'render-plan core shared memory must be a WebAssembly.Memory-like object exposing a non-empty buffer',
      RENDER_PLAN_CORE_ERROR.MEMORY_INVALID,
      { reason: 'invalid' },
    );
  }
  const requiredExports = RENDER_PLAN_CORE_REQUIRED_EXPORTS_55;
  const fns = {};
  const missing = [];
  for (const name of requiredExports) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') missing.push(name);
    else fns[name] = res.value;
  }
  if (missing.length > 0) {
    throw coreError(
      `render-plan core is missing ${missing.length} required air_render_* export(s) for Core ABI ${coreAbiVersion}: ${missing.join(', ')}`,
      RENDER_PLAN_CORE_ERROR.MISSING_EXPORTS,
      { missing, coreAbiVersion, expectedExportCount: requiredExports.length },
    );
  }
  let renderAbi;
  try {
    renderAbi = fns.air_render_abi_version.call(exportsObj);
  } catch (error) {
    throw coreError(
      `render-plan air_render_abi_version() threw: ${errorText(error)}`,
      RENDER_PLAN_CORE_ERROR.ABI_PROBE_FAILED,
      { cause: error },
    );
  }
  if (typeof renderAbi !== 'number' || !Number.isInteger(renderAbi) || renderAbi !== RENDER_PLAN_CORE_RENDER_ABI_VERSION) {
    throw coreError(
      `unsupported render-plan ABI version ${String(renderAbi)} (expected ${RENDER_PLAN_CORE_RENDER_ABI_VERSION})`,
      RENDER_PLAN_CORE_ERROR.ABI_VERSION_MISMATCH,
      { abiVersion: renderAbi, expected: RENDER_PLAN_CORE_RENDER_ABI_VERSION },
    );
  }
  for (const key of Object.keys(RENDER_PLAN_CORE_STRIDES)) {
    const probeName = RENDER_PLAN_CORE_STRIDE_PROBES[key];
    const expected = RENDER_PLAN_CORE_STRIDES[key];
    let actual;
    try {
      actual = fns[probeName].call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan ${probeName}() threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: key, probe: probeName, cause: error },
      );
    }
    if (typeof actual !== 'number' || !Number.isInteger(actual) || actual !== expected) {
      throw coreError(
        `render-plan stride mismatch for ${key}: ${String(actual)} != ${expected}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: key, actual, expected },
      );
    }
  }
  const handoffExportsPresent = RENDER_PLAN_CORE_HANDOFF_EXPORTS.every((name) => typeof readProp(exportsObj, name).value === 'function');
  const handoffAvailable = (capabilities & CORE_HANDOFF_CAPABILITY) !== 0
    && handoffExportsPresent;
  // M368 S2d: export feature-detection for the kernel abi-v5 slice. All 5
  // entry points must be functions and probe their exact strides; a partial
  // surface leaves `s2dAvailable` false so the adapter keeps its fail-closed
  // resource pre-scan and never calls them.
  const s2dFns = {};
  let s2dExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_S2D_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      s2dExportsPresent = false;
      break;
    }
    s2dFns[name] = res.value;
  }
  let s2dAvailable = false;
  let resourceStrideU32 = 0;
  let imageItemStrideFloats = 0;
  if (s2dExportsPresent) {
    try {
      resourceStrideU32 = s2dFns.air_render_resource_stride_u32.call(exportsObj);
      imageItemStrideFloats = s2dFns.air_render_image_item_stride_floats.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan S2d stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 's2d', cause: error },
      );
    }
    if (resourceStrideU32 !== RESOURCE_STRIDE_U32) {
      throw coreError(
        `render-plan S2d resource stride mismatch: ${String(resourceStrideU32)} != ${RESOURCE_STRIDE_U32}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'resourceU32', actual: resourceStrideU32, expected: RESOURCE_STRIDE_U32 },
      );
    }
    if (imageItemStrideFloats !== IMAGE_ITEM_STRIDE_FLOATS) {
      throw coreError(
        `render-plan S2d image-item stride mismatch: ${String(imageItemStrideFloats)} != ${IMAGE_ITEM_STRIDE_FLOATS}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'imageItemFloats', actual: imageItemStrideFloats, expected: IMAGE_ITEM_STRIDE_FLOATS },
      );
    }
    s2dAvailable = true;
  }
  // M377 S2e: export feature-detection for the kernel abi-v4 filters/groups
  // slice. All 13 entry points must be functions and the four table stride
  // probes must report 12 / 8 / 4 / 12; a partial surface (a core missing any
  // S2e export) leaves `s2eAvailable` false so the adapter keeps the
  // mix-blend-mode / isolation pre-scan fail-closed and never calls the S2e
  // exports.
  const s2eFns = {};
  let s2eExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_S2E_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      s2eExportsPresent = false;
      break;
    }
    s2eFns[name] = res.value;
  }
  let s2eAvailable = false;
  let groupStrideFloats = 0;
  let filterStateStrideFloats = 0;
  let filterStepStrideFloats = 0;
  let filterFunctionStrideFloats = 0;
  if (s2eExportsPresent) {
    try {
      groupStrideFloats = s2eFns.air_render_group_stride_floats.call(exportsObj);
      filterStateStrideFloats = s2eFns.air_render_filter_state_stride_floats.call(exportsObj);
      filterStepStrideFloats = s2eFns.air_render_filter_step_stride_floats.call(exportsObj);
      filterFunctionStrideFloats = s2eFns.air_render_filter_function_stride_floats.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan S2e stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 's2e', cause: error },
      );
    }
    const strideChecks = [
      ['groupFloats', groupStrideFloats, GROUP_STRIDE_FLOATS],
      ['filterStateFloats', filterStateStrideFloats, FILTER_STATE_STRIDE_FLOATS],
      ['filterStepFloats', filterStepStrideFloats, FILTER_STEP_STRIDE_FLOATS],
      ['filterFunctionFloats', filterFunctionStrideFloats, FILTER_FUNCTION_STRIDE_FLOATS],
    ];
    for (const [stride, actual, expected] of strideChecks) {
      if (actual !== expected) {
        throw coreError(
          `render-plan S2e stride mismatch for ${stride}: ${String(actual)} != ${expected}`,
          RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
          { stride, actual, expected },
        );
      }
    }
    s2eAvailable = true;
  }
  // M388 S2f: export feature-detection for the kernel abi-v6 slice. All 4
  // entry points must be functions and the bg-layer-info stride probe must
  // report 12; a partial surface (a core missing any S2f export) leaves
  // `s2fAvailable` false so the adapter never calls the S2f exports and the
  // kernel's feature 19/22/23 fail-closed codes stay in force.
  const s2fFns = {};
  let s2fExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_S2F_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      s2fExportsPresent = false;
      break;
    }
    s2fFns[name] = res.value;
  }
  let s2fAvailable = false;
  let bgLayerInfoStrideFloats = 0;
  if (s2fExportsPresent) {
    try {
      bgLayerInfoStrideFloats = s2fFns.air_render_bg_layer_info_stride_floats.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan S2f stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 's2f', cause: error },
      );
    }
    if (bgLayerInfoStrideFloats !== BG_LAYER_INFO_STRIDE_FLOATS) {
      throw coreError(
        `render-plan S2f bg-layer-info stride mismatch: ${String(bgLayerInfoStrideFloats)} != ${BG_LAYER_INFO_STRIDE_FLOATS}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'bgLayerInfoFloats', actual: bgLayerInfoStrideFloats, expected: BG_LAYER_INFO_STRIDE_FLOATS },
      );
    }
    s2fAvailable = true;
  }
  // M394 S2i Stage B: export feature-detection for the kernel abi-v7
  // instance-expansion slice. All 3 entry points must be functions and the
  // range-row stride probe must report 2; a partial surface (a core missing
  // any S2i export) leaves `s2iAvailable` false so the adapter keeps the 1:1
  // item<->instance behavior and never attaches the kernel-expanded
  // instance-stream marker.
  const s2iFns = {};
  let s2iExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_S2I_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      s2iExportsPresent = false;
      break;
    }
    s2iFns[name] = res.value;
  }
  let s2iAvailable = false;
  let itemInstanceRangeStrideU32 = 0;
  if (s2iExportsPresent) {
    try {
      itemInstanceRangeStrideU32 = s2iFns.air_render_item_instance_range_stride_u32.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan S2i stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 's2i', cause: error },
      );
    }
    if (itemInstanceRangeStrideU32 !== ITEM_INSTANCE_RANGE_STRIDE_U32) {
      throw coreError(
        `render-plan S2i instance-range stride mismatch: ${String(itemInstanceRangeStrideU32)} != ${ITEM_INSTANCE_RANGE_STRIDE_U32}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'itemInstanceRangeStrideU32', actual: itemInstanceRangeStrideU32, expected: ITEM_INSTANCE_RANGE_STRIDE_U32 },
      );
    }
    s2iAvailable = true;
  }
  // M502 GEOM-1 clip refbox: export feature-detection for the kernel abi-v8
  // clip reference-box staging slice. Both exports must be functions and the
  // stride probe must report 16; a partial surface leaves `clipRefboxAvailable`
  // false so the adapter never calls the exports and the kernel resolves clip
  // shapes against the UST1 clip row's stored refBox (historical behavior).
  const clipRefboxFns = {};
  let clipRefboxExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_CLIP_REFBOX_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      clipRefboxExportsPresent = false;
      break;
    }
    clipRefboxFns[name] = res.value;
  }
  let clipRefboxAvailable = false;
  let clipRefboxStrideU32 = 0;
  if (clipRefboxExportsPresent) {
    try {
      clipRefboxStrideU32 = clipRefboxFns.air_render_clip_refbox_stride_u32.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan clip-refbox stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 'clipRefbox', cause: error },
      );
    }
    if (clipRefboxStrideU32 !== CLIP_REFBOX_STRIDE_U32) {
      throw coreError(
        `render-plan clip-refbox stride mismatch: ${String(clipRefboxStrideU32)} != ${CLIP_REFBOX_STRIDE_U32}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'clipRefboxU32', actual: clipRefboxStrideU32, expected: CLIP_REFBOX_STRIDE_U32 },
      );
    }
    clipRefboxAvailable = true;
  }
  // M531: style kernel clip reference-box map export feature-detection. Both
  // map exports must be callable; a partial surface leaves
  // `styleRefboxMapAvailable` false so kernel-resolved style rows keep the
  // CSS default border-box kind and the map exports are never called.
  const styleRefboxMapFns = {};
  let styleRefboxMapAvailable = false;
  if (clipRefboxAvailable) {
    let presentAll = true;
    for (const name of RENDER_PLAN_CORE_STYLE_REFBOX_MAP_EXPORTS) {
      const res = readProp(exportsObj, name);
      if (!res.ok || typeof res.value !== 'function') {
        presentAll = false;
        break;
      }
      styleRefboxMapFns[name] = res.value;
    }
    styleRefboxMapAvailable = presentAll;
  }
  // composed filter-matrix table. All 3 entry points must be functions and
  // the row-stride probe must report 20 f32 words; a partial surface (an
  // abi-v8-or-lower kernel export surface; dist carries the abi-v9
  // exports) leaves `filterMatrixAvailable` false and never calls the
  // abi-v9 exports; filter descriptors without kernel matrix rows fail closed.
  const filterMatrixFns = {};
  let filterMatrixExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_ABI_V9_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      filterMatrixExportsPresent = false;
      break;
    }
    filterMatrixFns[name] = res.value;
  }
  let filterMatrixAvailable = false;
  let filterMatrixStrideFloats = 0;
  if (filterMatrixExportsPresent) {
    try {
      filterMatrixStrideFloats = filterMatrixFns.air_render_filter_matrix_stride_floats.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan abi-v9 filter-matrix stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 'filterMatrix', cause: error },
      );
    }
    if (filterMatrixStrideFloats !== FILTER_MATRIX_STRIDE_FLOATS) {
      throw coreError(
        `render-plan abi-v9 filter-matrix stride mismatch: ${String(filterMatrixStrideFloats)} != ${FILTER_MATRIX_STRIDE_FLOATS}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'filterMatrixFloats', actual: filterMatrixStrideFloats, expected: FILTER_MATRIX_STRIDE_FLOATS },
      );
    }
    filterMatrixAvailable = true;
  }
  // M452 GEOM-2: export feature-detection for the kernel abi-v10
  // background-layer geometry table. All 3 entry points must be functions and
  // the row-stride probe must report 24 f32 words; a partial surface (an
  // abi-v9-or-lower kernel export surface; dist carries the abi-v10
  // exports) leaves `bgGeometryAvailable` false so the adapter keeps an empty
  // mirror, never calls the abi-v10 exports and leaves the JS
  // `applyBackgroundGeometryToPlan` re-derive path untouched.
  const bgGeometryFns = {};
  let bgGeometryExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_ABI_V10_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      bgGeometryExportsPresent = false;
      break;
    }
    bgGeometryFns[name] = res.value;
  }
  let bgGeometryAvailable = false;
  let bgGeometryStrideFloats = 0;
  if (bgGeometryExportsPresent) {
    try {
      bgGeometryStrideFloats = bgGeometryFns.air_render_bg_geometry_stride_floats.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan abi-v10 bg-geometry stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 'bgGeometry', cause: error },
      );
    }
    if (bgGeometryStrideFloats !== BG_GEOMETRY_STRIDE_FLOATS) {
      throw coreError(
        `render-plan abi-v10 bg-geometry stride mismatch: ${String(bgGeometryStrideFloats)} != ${BG_GEOMETRY_STRIDE_FLOATS}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'bgGeometryFloats', actual: bgGeometryStrideFloats, expected: BG_GEOMETRY_STRIDE_FLOATS },
      );
    }
    bgGeometryAvailable = true;
  }
  // M478 COMP-1a: export feature-detection for the kernel abi-v11 per-step
  // filter-matrix table. All 3 entry points must be functions and the
  // row-stride probe must report 16 f32 words; a partial surface (every
  // committed core, or an abi-v10 kernel) leaves `filterStepMatrixAvailable`
  // false so the adapter never calls the abi-v11 exports; filter step
  // descriptors without kernel step-matrix rows fail closed.
  const filterStepMatrixFns = {};
  let filterStepMatrixExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_ABI_V11_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      filterStepMatrixExportsPresent = false;
      break;
    }
    filterStepMatrixFns[name] = res.value;
  }
  let filterStepMatrixAvailable = false;
  let filterStepMatrixStrideFloats = 0;
  if (filterStepMatrixExportsPresent) {
    try {
      filterStepMatrixStrideFloats = filterStepMatrixFns.air_render_filter_step_matrix_stride_floats.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan abi-v11 filter-step-matrix stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 'filterStepMatrix', cause: error },
      );
    }
    if (filterStepMatrixStrideFloats !== FILTER_STEP_MATRIX_STRIDE_FLOATS) {
      throw coreError(
        `render-plan abi-v11 filter-step-matrix stride mismatch: ${String(filterStepMatrixStrideFloats)} != ${FILTER_STEP_MATRIX_STRIDE_FLOATS}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'filterStepMatrixFloats', actual: filterStepMatrixStrideFloats, expected: FILTER_STEP_MATRIX_STRIDE_FLOATS },
      );
    }
    filterStepMatrixAvailable = true;
  }
  // M543 COMP-1b: export feature-detection for the kernel abi-v12 conic
  // procedural-params table (`air_render_bg_conic_count` / `_ptr` /
  // `_stride_floats`, header stride 16 f32). A partial surface (a pre-v12
  // kernel export surface) leaves `bgConicAvailable` false so the adapter
  // cleanly skips conic decode; a wrong stride fails closed with
  // STRIDE_MISMATCH, a throwing probe with STRIDE_PROBE_FAILED.
  const bgConicFns = {};
  let bgConicExportsPresent = true;
  for (const name of RENDER_PLAN_CORE_ABI_V12_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      bgConicExportsPresent = false;
      break;
    }
    bgConicFns[name] = res.value;
  }
  let bgConicAvailable = false;
  let bgConicStrideFloats = 0;
  if (bgConicExportsPresent) {
    try {
      bgConicStrideFloats = bgConicFns.air_render_bg_conic_stride_floats.call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan abi-v12 bg-conic stride probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: 'bgConic', cause: error },
      );
    }
    if (bgConicStrideFloats !== BG_CONIC_STRIDE_FLOATS) {
      throw coreError(
        `render-plan abi-v12 bg-conic stride mismatch: ${String(bgConicStrideFloats)} != ${BG_CONIC_STRIDE_FLOATS}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: 'bgConicFloats', actual: bgConicStrideFloats, expected: BG_CONIC_STRIDE_FLOATS },
      );
    }
    bgConicAvailable = true;
  }
  return Object.freeze({
    exports: exportsObj,
    memory,
    coreAbiVersion,
    capabilities,
    renderAbiVersion: renderAbi,
    requiredExports: Object.freeze([...requiredExports]),
    requiredExportCount: requiredExports.length,
    handoffAvailable,
    s2dAvailable,
    s2eAvailable,
    s2fAvailable,
    s2iAvailable,
    clipRefboxAvailable,
    styleRefboxMapAvailable,
    filterMatrixAvailable,
    bgGeometryAvailable,
    filterStepMatrixAvailable,
    bgConicAvailable,
    resourceStrideU32,
    imageItemStrideFloats,
    groupStrideFloats,
    filterStateStrideFloats,
    filterStepStrideFloats,
    filterFunctionStrideFloats,
    bgLayerInfoStrideFloats,
    itemInstanceRangeStrideU32,
    clipRefboxStrideU32,
    styleRefboxMapFns,
    styleRefboxMapAvailable,
    filterMatrixStrideFloats,
    bgGeometryStrideFloats,
    filterStepMatrixStrideFloats,
  });
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

const EMPTY_UST1_WORDS = packUst1SideTables(null);
// Shared empty dense lookup for an all-empty style clip-refbox map (zero
// length: no writable element exists). Non-empty lookups are fresh arrays
// per build and consumed read-only (0 = absent -> default border-box).
const EMPTY_STYLE_REFBOX_LOOKUP = new Uint8Array(0);
// Upper bound for a style clip-refbox map row index: the kernel keys 0-based
// style row indices, so an index above this bound is malformed and fails
// closed instead of forcing an unbounded dense allocation.
const STYLE_REFBOX_MAP_MAX_NODE_INDEX = 0xffffff;
// Shared zero-length staging words for absent resource/blend/clip-refbox rows:
// a length-0 typed array exposes no writable elements and `stageSingle` returns
// pointer 0 before touching wasm memory.
const EMPTY_STAGE_U32 = new Uint32Array(0);
const ADAPTER_INSTANCES = new WeakSet();

export function isRenderPlanCoreAdapter(value) {
  return isObjectLike(value) && ADAPTER_INSTANCES.has(value);
}

export function createRenderPlanCoreAdapter(coreInput) {
  const binding = validateRenderPlanCoreBinding(coreInput);
  const e = binding.exports;
  const memory = binding.memory;
  const state = {
    disposed: false,
    handle: 0,
    buildCount: 0,
  };
  const sideTablesUst1Cache = new WeakMap();
  let stagingSideTableCache = null;

  function assertOpen() {
    if (state.disposed) {
      throw coreError('render-plan core adapter has been disposed', RENDER_PLAN_CORE_ERROR.DISPOSED);
    }
  }

  function ensureSession() {
    assertOpen();
    if (state.handle === 0) {
      const handle = e.air_render_session_new() >>> 0;
      if (handle === 0) {
        throw coreError('air_render_session_new returned 0', RENDER_PLAN_CORE_ERROR.SESSION_NEW_FAILED);
      }
      state.handle = handle;
    }
    return state.handle;
  }

  // M531: read the style kernel's packed `[nodeIndex, code, ...]` clip
  // reference-box map from the bound unified core into a dense `Uint8Array`
  // row lookup (`lookup[rowIndex]` = render-kernel reference-box kind, 0 =
  // absent) using the render-kernel reference-box kinds (CSS codes 1..5
  // translated 1->1, 2->2, 3->3, 4->3, 5->1). One contiguous allocation
  // replaces a Map plus its growing hash table; absence from the map is the
  // CSS default border-box. Read fresh after any style resolve: the pointer
  // is valid only until the next resolve and `memory.grow` can detach earlier
  // views, so the length/pointer pair is probed and the words are read
  // directly from the live view with no wasm call in between. Fails closed on
  // malformed maps: odd word count, null pointer with non-zero length,
  // unaligned/out-of-bounds span, out-of-range CSS code, or a row index above
  // the dense lookup cap.
  function readStyleRefboxMap() {
    const fns = binding.styleRefboxMapFns;
    let lenRaw;
    let ptrRaw;
    try {
      lenRaw = fns.air_style_clip_refbox_map_len.call(e);
      ptrRaw = fns.air_style_clip_refbox_map_ptr.call(e);
    } catch (error) {
      throw coreError(
        `render-plan style clip-refbox map probe threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
        { cause: error },
      );
    }
    if (typeof lenRaw !== 'number' || !Number.isInteger(lenRaw) || lenRaw < 0 || lenRaw > 0xffffffff) {
      throw coreError(
        `air_style_clip_refbox_map_len() returned a non-u32 value: ${String(lenRaw)}`,
        RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
        { length: lenRaw },
      );
    }
    if (typeof ptrRaw !== 'number' || !Number.isInteger(ptrRaw) || ptrRaw < 0 || ptrRaw > 0xffffffff) {
      throw coreError(
        `air_style_clip_refbox_map_ptr() returned a non-u32 value: ${String(ptrRaw)}`,
        RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
        { pointer: ptrRaw },
      );
    }
    const len = lenRaw >>> 0;
    const ptr = ptrRaw >>> 0;
    if (len === 0) {
      if (ptr !== 0) {
        throw coreError(
          `air_style_clip_refbox_map_ptr() returned ${ptr} for an empty map (expected 0)`,
          RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
          { pointer: ptr, length: len },
        );
      }
      return EMPTY_STYLE_REFBOX_LOOKUP;
    }
    if ((len % 2) !== 0) {
      throw coreError(
        `air_style_clip_refbox_map_len() returned odd word count ${len} (map is [nodeIndex, code] pairs)`,
        RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
        { length: len },
      );
    }
    if (ptr === 0) {
      throw coreError(
        `air_style_clip_refbox_map_ptr() returned 0 for a non-empty map (length ${len})`,
        RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
        { pointer: ptr, length: len },
      );
    }
    const bytes = len * 4;
    const memoryBytes = memory.buffer.byteLength;
    if (ptr % 4 !== 0 || !Number.isSafeInteger(ptr + bytes) || ptr + bytes > memoryBytes) {
      throw coreError(
        `air_style_clip_refbox_map span [${ptr}, ${ptr + bytes}) exceeds wasm memory (${memoryBytes} bytes)`,
        RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
        { pointer: ptr, length: len, bytes, memoryBytes },
      );
    }
    // The lookup is materialized synchronously below with no wasm call in
    // between, so the live view is read directly (no defensive copy).
    const words = new Uint32Array(memory.buffer, ptr, len);
    // First pass validates every CSS code and finds the highest row index so
    // the dense lookup can be sized exactly once (a kernel map is usually
    // sparse: it carries only rows with an explicit non-default box).
    let maxNodeIndex = -1;
    for (let i = 0; i < len; i += 2) {
      const nodeIndex = words[i] >>> 0;
      const code = words[i + 1] >>> 0;
      if (code < 1 || code > 5) {
        throw coreError(
          `air_style_clip_refbox_map carries out-of-range CSS reference-box code ${code} for node index ${nodeIndex}`,
          RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
          { nodeIndex, code },
        );
      }
      if (nodeIndex > STYLE_REFBOX_MAP_MAX_NODE_INDEX) {
        throw coreError(
          `air_style_clip_refbox_map carries node index ${nodeIndex} above the ${STYLE_REFBOX_MAP_MAX_NODE_INDEX} dense lookup cap`,
          RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
          { nodeIndex, refboxCode: code },
        );
      }
      if (nodeIndex > maxNodeIndex) maxNodeIndex = nodeIndex;
    }
    const out = new Uint8Array(maxNodeIndex + 1);
    for (let i = 0; i < len; i += 2) {
      out[words[i] >>> 0] = CLIP_REFBOX_CODE_TO_KIND[words[i + 1] >>> 0];
    }
    return out;
  }

  function readProtocolError(handle) {
    const len = e.air_render_protocol_error_len(handle) >>> 0;
    if (len === 0) return '';
    const ptr = e.air_render_protocol_error_ptr(handle) >>> 0;
    if (ptr === 0) return '';
    if (ptr + len > memory.buffer.byteLength) return '';
    const bytes = new Uint8Array(memory.buffer, ptr, len);
    let out = '';
    for (let i = 0; i < len; i += 1) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function kernelStatusError(handle, status, stage) {
    const code = status >>> 0;
    const statusName = RENDER_PLAN_CORE_STATUS_NAME[code] || `STATUS_${code}`;
    if (code === RENDER_PLAN_CORE_STATUS.PROTOCOL_ERROR) {
      const protocolError = readProtocolError(handle);
      return coreError(
        `render-plan kernel protocol error${protocolError ? `: ${protocolError}` : ''} (stage ${stage})`,
        RENDER_PLAN_CORE_ERROR.KERNEL_PROTOCOL_ERROR,
        { status: code, statusName, stage, protocolError, feature: 0, featureName: null, nodeId: -1 },
      );
    }
    if (code === RENDER_PLAN_CORE_STATUS.UNSUPPORTED_FEATURE) {
      const feature = e.air_render_unsupported_feature(handle) >>> 0;
      const nodeId = e.air_render_unsupported_node(handle) | 0;
      const featureName = RENDER_PLAN_CORE_FEATURE_NAME[feature] || `feature-${feature}`;
      return coreError(
        `render-plan kernel unsupported feature ${feature} (${featureName}) at node ${nodeId} (stage ${stage})`,
        RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
        { status: code, statusName, stage, protocolError: '', feature, featureName, nodeId },
      );
    }
    if (code === RENDER_PLAN_CORE_STATUS.INVALID_HANDLE) {
      return coreError(
        `render-plan kernel rejected an invalid session handle (stage ${stage})`,
        RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_HANDLE,
        { status: code, statusName, stage, protocolError: '', feature: 0, featureName: null, nodeId: -1 },
      );
    }
    if (code === RENDER_PLAN_CORE_STATUS.INVALID_ARGUMENT) {
      return coreError(
        `render-plan kernel reported INVALID_ARGUMENT (stage ${stage})`,
        RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT,
        { status: code, statusName, stage, protocolError: '', feature: 0, featureName: null, nodeId: -1 },
      );
    }
    return coreError(
      `render-plan kernel status ${code} (${statusName}) at stage ${stage}`,
      RENDER_PLAN_CORE_ERROR.KERNEL_UNKNOWN_STATUS,
      { status: code, statusName, stage, protocolError: '', feature: 0, featureName: null, nodeId: -1 },
    );
  }

  function handoffStatusError(handle, status, stage) {
    const code = status >>> 0;
    if (code === RENDER_PLAN_CORE_STATUS.PROTOCOL_ERROR) {
      const protocolError = readProtocolError(handle);
      const segment = renderProtocolErrorToSegmentError(protocolError);
      return coreError(
        `render-plan handoff segment rejected at ${stage}: ${protocolError || 'protocol error'} (status 2)`,
        RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED,
        {
          status: code,
          statusName: 'PROTOCOL_ERROR',
          stage,
          protocolError,
          segmentError: segment ? segment.code : null,
          segmentErrorName: segment ? segment.name : null,
        },
      );
    }
    return kernelStatusError(handle, code, stage);
  }

  function ensureStagingPtr(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes > RENDER_PLAN_CORE_STAGING_MAX_BYTES) {
      throw coreError(
        `render-plan staging needs ${bytes} bytes, above the ${RENDER_PLAN_CORE_STAGING_MAX_BYTES}-byte canonical cap`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capBytes: RENDER_PLAN_CORE_STAGING_MAX_BYTES },
      );
    }
    const ptr = e.air_render_input_ensure_capacity(bytes) >>> 0;
    if (ptr === 0) {
      throw coreError(
        `air_render_input_ensure_capacity returned null for ${bytes} bytes`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capBytes: RENDER_PLAN_CORE_STAGING_MAX_BYTES },
      );
    }
    if (ptr % 4 !== 0) {
      throw coreError(
        `air_render_input_ensure_capacity returned misaligned pointer ${ptr}`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, pointer: ptr },
      );
    }
    const capacityBytes = (e.air_render_input_capacity_u32() >>> 0) * 4;
    if (capacityBytes < bytes) {
      throw coreError(
        `air_render_input_capacity_u32 reported ${capacityBytes} bytes, below the ${bytes} staged bytes`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capacityBytes, capBytes: RENDER_PLAN_CORE_STAGING_MAX_BYTES },
      );
    }
    return ptr;
  }

  function stageMany(arrays) {
    const count = arrays.length;
    const offsets = new Array(count);
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      const len = arrays[i].length;
      if (len > 0) {
        offsets[i] = total;
        total += len;
      } else {
        offsets[i] = -1;
      }
    }
    if (total === 0) {
      for (let i = 0; i < count; i += 1) offsets[i] = 0;
      return offsets;
    }
    const basePtr = ensureStagingPtr(total * 4);
    // Fresh view after ensure_capacity (memory may have grown); write every
    // input array straight into the staging slot (no combined temp array).
    const view = new Uint32Array(memory.buffer, basePtr, total);
    for (let i = 0; i < count; i += 1) {
      const words = arrays[i];
      if (words.length > 0) view.set(words, offsets[i]);
    }
    for (let i = 0; i < count; i += 1) {
      offsets[i] = offsets[i] < 0 ? 0 : basePtr + offsets[i] * 4;
    }
    return offsets;
  }

  // Allocation-free single-array staging: identical wasm call sequence and
  // pointer semantics to `stageMany([words])[0]` (returns 0 for empty input
  // without touching `air_render_input_ensure_capacity`).
  function stageSingle(words) {
    const len = words.length;
    if (len === 0) return 0;
    const basePtr = ensureStagingPtr(len * 4);
    new Uint32Array(memory.buffer, basePtr, len).set(words);
    return basePtr;
  }

  // Allocation-free two-array staging: identical wasm call sequence and
  // pointer semantics to `stageMany([first, second])` (one `ensure_capacity`
  // call for the combined words; an empty array yields pointer 0).
  function stagePairBase(first, second) {
    const firstLen = first.length;
    const secondLen = second.length;
    if (firstLen === 0 && secondLen === 0) return 0;
    const basePtr = ensureStagingPtr((firstLen + secondLen) * 4);
    const view = new Uint32Array(memory.buffer, basePtr, firstLen + secondLen);
    if (firstLen > 0) view.set(first, 0);
    if (secondLen > 0) view.set(second, firstLen);
    return basePtr;
  }

  function requireHandoff(operation) {
    if (binding.handoffAvailable) return;
    throw coreError(
      `render-plan handoff segments are unavailable for ${operation} (Core ABI ${binding.coreAbiVersion}, capabilities ${binding.capabilities}; need ABI 5 + CAP_ARENA_HANDOFF 0x1000 and the segment consumer exports)`,
      RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
      {
        operation,
        coreAbiVersion: binding.coreAbiVersion,
        capabilities: binding.capabilities,
        requiredCapability: CORE_HANDOFF_CAPABILITY,
        requiredExports: RENDER_PLAN_CORE_HANDOFF_EXPORTS,
      },
    );
  }

  function readOutputView(label, pointer, count, stride, Ctor, details) {
    if (pointer === 0) {
      throw coreError(
        `air_render_* output ${label} pointer is null with non-zero count ${count}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label, pointer, count, ...details },
      );
    }
    const bytes = count * stride * 4;
    const memoryBytes = memory.buffer.byteLength;
    if (!Number.isSafeInteger(bytes) || pointer % 4 !== 0 || pointer + bytes > memoryBytes) {
      throw coreError(
        `air_render_* output ${label} range [${pointer}, ${pointer + bytes}) for ${count} row(s) exceeds wasm memory (${memoryBytes} bytes)`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label, pointer, count, stride, bytes, memoryBytes, ...details },
      );
    }
    return new Ctor(memory.buffer, pointer, count * stride).slice();
  }

  function readOutputs(handle, prepared) {
    const itemCount = e.air_render_item_count(handle) >>> 0;
    const instanceCount = e.air_render_instance_count(handle) >>> 0;
    const batchCount = e.air_render_batch_count(handle) >>> 0;

    let itemWords = new Float32Array(0);
    if (itemCount > 0) {
      itemWords = readOutputView('items', e.air_render_items_ptr(handle) >>> 0, itemCount, ITEM_STRIDE_FLOATS, Float32Array, { itemCount });
    }
    let itemMatrixWords = new Float32Array(0);
    if (itemCount > 0) {
      itemMatrixWords = readOutputView('itemMatrices', e.air_render_item_matrices_ptr(handle) >>> 0, itemCount, ITEM_MATRIX_STRIDE_FLOATS, Float32Array, { itemCount });
    }
    let instances = new Float32Array(0);
    if (instanceCount > 0) {
      instances = readOutputView('instances', e.air_render_instances_ptr(handle) >>> 0, instanceCount, INSTANCE_STRIDE_FLOATS, Float32Array, { instanceCount });
    }
    let batchWords = new Uint32Array(0);
    if (batchCount > 0) {
      batchWords = readOutputView('batches', e.air_render_batches_ptr(handle) >>> 0, batchCount, BATCH_STRIDE_U32, Uint32Array, { batchCount });
    }
    const gradTablePresent = e.air_render_grad_table_present(handle) === 1;
    const gradTableLen = e.air_render_grad_table_len(handle) >>> 0;
    let gradTableData = new Float32Array(0);
    if (gradTableLen > 0) {
      gradTableData = readOutputView('gradTable', e.air_render_grad_table_ptr(handle) >>> 0, gradTableLen, 1, Float32Array, { gradTableLen });
    }
    let gradTable = null;
    if (gradTablePresent) {
      const stopCount = e.air_render_grad_table_stop_count(handle) >>> 0;
      const usedTexels = e.air_render_grad_table_used_texels(handle) >>> 0;
      const width = e.air_render_grad_table_width(handle) >>> 0;
      const version = e.air_render_grad_table_version(handle) >>> 0;
      gradTable = {
        data: gradTableData,
        width,
        height: 1,
        usedTexels,
        texelCount: usedTexels,
        stopCount,
        version,
        texelsPerStop: 2,
        floatsPerStop: 8,
      };
    }
    const clipLen = e.air_render_clip_table_len(handle) >>> 0;
    let clipTable = null;
    if (clipLen > 0) {
      const data = readOutputView('clipTable', e.air_render_clip_table_ptr(handle) >>> 0, clipLen, 1, Float32Array, { clipLen });
      const width = e.air_render_clip_table_width(handle) >>> 0;
      const height = e.air_render_clip_table_height(handle) >>> 0;
      clipTable = {
        data,
        width,
        height,
        usedRows: height,
        shapeCount: height,
        version: 1,
        maxPolygonPoints: width > 1 ? Math.floor((width - 1) / 2) : 0,
      };
    }
    const drawItemCount = e.air_render_draw_item_count(handle) >>> 0;
    let drawItems = new Uint32Array(0);
    if (drawItemCount > 0) {
      drawItems = readOutputView('drawItems', e.air_render_draw_items_ptr(handle) >>> 0, drawItemCount, 1, Uint32Array, { drawItemCount });
    }
    const textShadowCount = e.air_render_text_shadow_count(handle) >>> 0;
    let textShadows = new Float32Array(0);
    if (textShadowCount > 0) {
      textShadows = readOutputView('textShadows', e.air_render_text_shadow_ptr(handle) >>> 0, textShadowCount, TEXT_SHADOW_STRIDE_FLOATS, Float32Array, { textShadowCount });
    }
    const planVersion = e.air_render_plan_version(handle) >>> 0;
    // M368 S2d: image-item descriptor table (stride 12 f32), present only on
    // abi-v5 cores. Rows are item-ordered `[itemIndex, nodeId, role,
    // resourceRow, resourceId, layerIndex, layerCount, objectFit, flags,
    // pseudo, 0, 0]`.
    let imageItemCount = 0;
    let imageItems = new Float32Array(0);
    if (binding.s2dAvailable) {
      imageItemCount = e.air_render_image_item_count(handle) >>> 0;
      if (imageItemCount > 0) {
        imageItems = readOutputView(
          'imageItems',
          e.air_render_image_item_ptr(handle) >>> 0,
          imageItemCount,
          IMAGE_ITEM_STRIDE_FLOATS,
          Float32Array,
          { imageItemCount },
        );
      }
    }
    // M377 S2e: group table (stride 12 f32) and filter-state / step / function
    // tables (strides 8 / 4 / 12 f32), present only on abi-v4 cores.
    let groupCount = 0;
    let groups = new Float32Array(0);
    let filterStateCount = 0;
    let filterStates = new Float32Array(0);
    let filterStepCount = 0;
    let filterSteps = new Float32Array(0);
    let filterFunctionCount = 0;
    let filterFunctions = new Float32Array(0);
    let filterMatrixCount = 0;
    let filterMatrices = new Float32Array(0);
    let filterStepMatrixCount = 0;
    let filterStepMatrices = new Float32Array(0);
    if (binding.s2eAvailable) {
      groupCount = e.air_render_group_count(handle) >>> 0;
      if (groupCount > 0) {
        groups = readOutputView(
          'groups',
          e.air_render_group_ptr(handle) >>> 0,
          groupCount,
          GROUP_STRIDE_FLOATS,
          Float32Array,
          { groupCount },
        );
      }
      filterStateCount = e.air_render_filter_state_count(handle) >>> 0;
      if (filterStateCount > 0) {
        filterStates = readOutputView(
          'filterStates',
          e.air_render_filter_state_ptr(handle) >>> 0,
          filterStateCount,
          FILTER_STATE_STRIDE_FLOATS,
          Float32Array,
          { filterStateCount },
        );
      }
      filterStepCount = e.air_render_filter_step_count(handle) >>> 0;
      if (filterStepCount > 0) {
        filterSteps = readOutputView(
          'filterSteps',
          e.air_render_filter_step_ptr(handle) >>> 0,
          filterStepCount,
          FILTER_STEP_STRIDE_FLOATS,
          Float32Array,
          { filterStepCount },
        );
      }
      filterFunctionCount = e.air_render_filter_function_count(handle) >>> 0;
      if (filterFunctionCount > 0) {
        filterFunctions = readOutputView(
          'filterFunctions',
          e.air_render_filter_function_ptr(handle) >>> 0,
          filterFunctionCount,
          FILTER_FUNCTION_STRIDE_FLOATS,
          Float32Array,
          { filterFunctionCount },
        );
      }
      // M431 COMP-1 phase 2: abi-v9 composed filter-matrix table (stride 20
      // f32, one row per filter-state descriptor row in the same order).
      // Only read when the bound core exposes the abi-v9 export surface
      // (dist carries it, M439); filter descriptors without kernel
      // matrix rows fail closed in `decodeKernelOutputs`.
      if (binding.filterMatrixAvailable) {
        filterMatrixCount = e.air_render_filter_matrix_count(handle) >>> 0;
        if (filterMatrixCount > 0) {
          filterMatrices = readOutputView(
            'filterMatrices',
            e.air_render_filter_matrix_ptr(handle) >>> 0,
            filterMatrixCount,
            FILTER_MATRIX_STRIDE_FLOATS,
            Float32Array,
            { filterMatrixCount },
          );
        }
      }
      // M478 COMP-1a: abi-v11 per-step filter-matrix table (stride 16 f32,
      // one row per filter-step descriptor row in the same order). Only read
      // when the bound core exposes the abi-v11 export surface (dist
      // carries it); filter steps without kernel step-matrix rows fail closed.
      if (binding.filterStepMatrixAvailable) {
        filterStepMatrixCount = e.air_render_filter_step_matrix_count(handle) >>> 0;
        if (filterStepMatrixCount > 0) {
          filterStepMatrices = readOutputView(
            'filterStepMatrices',
            e.air_render_filter_step_matrix_ptr(handle) >>> 0,
            filterStepMatrixCount,
            FILTER_STEP_MATRIX_STRIDE_FLOATS,
            Float32Array,
            { filterStepMatrixCount },
          );
        }
      }
    }
    // M388 S2f: background-layer info table (stride 12 f32), present only on
    // abi-v6 cores. Rows are item-ordered `[itemIndex, nodeId, layerIndex,
    // layerCount, paintCode, repeatCode, fallbackCode, tileIndex, tileCount,
    // pseudoCode, layerTypeCode, 0]`.
    let bgLayerInfoCount = 0;
    let bgLayerInfo = new Float32Array(0);
    if (binding.s2fAvailable) {
      bgLayerInfoCount = e.air_render_bg_layer_info_count(handle) >>> 0;
      if (bgLayerInfoCount > 0) {
        bgLayerInfo = readOutputView(
          'bgLayerInfo',
          e.air_render_bg_layer_info_ptr(handle) >>> 0,
          bgLayerInfoCount,
          BG_LAYER_INFO_STRIDE_FLOATS,
          Float32Array,
          { bgLayerInfoCount },
        );
      }
    }
    // M394 S2i Stage B: per-item instance-range output table (u32 stride 2),
    // present only on abi-v7 cores. Rows are item-ordered `[instanceStart,
    // instanceCount]` describing the kernel-expanded instance stream.
    let itemInstanceRangeCount = 0;
    let itemInstanceRanges = new Uint32Array(0);
    let itemInstanceRangeStride = 0;
    if (binding.s2iAvailable) {
      itemInstanceRangeCount = e.air_render_item_instance_range_count(handle) >>> 0;
      itemInstanceRangeStride = binding.itemInstanceRangeStrideU32;
      if (itemInstanceRangeCount > 0) {
        itemInstanceRanges = readOutputView(
          'itemInstanceRanges',
          e.air_render_item_instance_range_ptr(handle) >>> 0,
          itemInstanceRangeCount,
          ITEM_INSTANCE_RANGE_STRIDE_U32,
          Uint32Array,
          { itemInstanceRangeCount },
        );
      }
    }
    // M452 GEOM-2: background-layer geometry table (stride 24 f32), present
    // only on abi-v10 cores. Rows are one per concrete tile, or one summary
    // row per layer (`tileCount = 0`) carrying `BG_GEOMETRY_FLAG` outcome bits.
    let bgGeometryCount = 0;
    let bgGeometry = new Float32Array(0);
    if (binding.bgGeometryAvailable) {
      bgGeometryCount = e.air_render_bg_geometry_count(handle) >>> 0;
      if (bgGeometryCount > 0) {
        bgGeometry = readOutputView(
          'bgGeometry',
          e.air_render_bg_geometry_ptr(handle) >>> 0,
          bgGeometryCount,
          BG_GEOMETRY_STRIDE_FLOATS,
          Float32Array,
          { bgGeometryCount },
        );
      }
    }
    // M543 COMP-1b: abi-v12 conic table. `_count` is the number of 16-f32
    // header rows; the `stopCount` word in each header gives the number of
    // trailing 8-f32 stop rows before the next header. Because there is no
    // byte-length export, read a bounded slice from the current
    // `memory.buffer` starting at `_ptr` (range-checked before viewing),
    // walk `bgConicCount` headers, and slice out exactly the consumed floats.
    let bgConicCount = 0;
    let bgConic = new Float32Array(0);
    if (binding.bgConicAvailable) {
      bgConicCount = e.air_render_bg_conic_count(handle) >>> 0;
      if (bgConicCount > 0) {
        const ptr = e.air_render_bg_conic_ptr(handle) >>> 0;
        const memoryBytes = memory.buffer.byteLength;
        if (ptr === 0 || ptr % 4 !== 0 || ptr >= memoryBytes) {
          throw coreError(
            `air_render_* output bgConic pointer ${ptr} is invalid for ${bgConicCount} header row(s) in ${memoryBytes} bytes of wasm memory`,
            RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
            { label: 'bgConic', pointer: ptr, count: bgConicCount, memoryBytes },
          );
        }
        const availableFloats = Math.floor((memoryBytes - ptr) / 4);
        const maxWords = Math.min(availableFloats, bgConicCount * (BG_CONIC_STRIDE_FLOATS + 65535 * BG_CONIC_STOP_STRIDE_FLOATS));
        const raw = new Float32Array(memory.buffer, ptr, maxWords);
        let cursor = 0;
        for (let i = 0; i < bgConicCount; i += 1) {
          if (cursor + BG_CONIC_STRIDE_FLOATS > maxWords) {
            throw coreError(
              `render-plan kernel bg-conic table is short of header row ${i} (${cursor + BG_CONIC_STRIDE_FLOATS} float(s) needed)`,
              RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
              { label: 'bgConic', row: i, needed: cursor + BG_CONIC_STRIDE_FLOATS, available: maxWords },
            );
          }
          const stopCount = raw[cursor + BG_CONIC_OFF.STOP_COUNT];
          if (!Number.isInteger(stopCount) || stopCount < 0 || stopCount > 65535) {
            throw coreError(
              `render-plan kernel bg-conic header row ${i} has invalid stopCount ${String(stopCount)}`,
              RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
              { label: 'bgConic', row: i, field: 'stopCount', value: stopCount },
            );
          }
          cursor += BG_CONIC_STRIDE_FLOATS + stopCount * BG_CONIC_STOP_STRIDE_FLOATS;
          if (cursor > maxWords) {
            throw coreError(
              `render-plan kernel bg-conic table payload ends at float ${cursor}, past readable memory (${maxWords} float(s) from pointer ${ptr})`,
              RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
              { label: 'bgConic', row: i, needed: cursor, available: maxWords },
            );
          }
        }
        bgConic = raw.slice(0, cursor);
      }
    }
    return decodeKernelOutputs({
      planVersion,
      itemCount,
      instanceCount,
      batchCount,
      itemWords,
      itemMatrixWords,
      instances,
      batchWords,
      gradTable,
      clipTable,
      drawItems,
      textShadows,
      imageItems,
      imageItemCount,
      groups,
      groupCount,
      filterStates,
      filterStateCount,
      filterSteps,
      filterStepCount,
      filterFunctions,
      filterFunctionCount,
      filterMatrices,
      filterMatrixCount,
      filterMatrixAvailable: binding.s2eAvailable && binding.filterMatrixAvailable,
      filterStepMatrices,
      filterStepMatrixCount,
      filterStepMatrixAvailable: binding.s2eAvailable && binding.filterStepMatrixAvailable,
      bgLayerInfo,
      bgLayerInfoCount,
      s2iAvailable: binding.s2iAvailable,
      itemInstanceRanges,
      itemInstanceRangeCount,
      itemInstanceRangeStride,
      bgGeometry,
      bgGeometryCount,
      bgGeometryAvailable: binding.bgGeometryAvailable,
      // Read conic words from a freshly constructed view over the current
      // `memory.buffer` (wasm memory growth detaches earlier buffers).
      bgConic,
      bgConicCount,
      bgConicAvailable: binding.bgConicAvailable,
      prepared,
    });
  }

  function runBuild(input, segments) {
    assertOpen();
    // M531: read the style kernel's per-node clip reference-box map ONCE per
    // render-plan build into a dense typed lookup (row index -> render refbox
    // kind, 0 = absent -> CSS default border-box). The style kernel rebuilds
    // the map at the start of every resolve and the pointer is only valid
    // until the next resolve, so it is read fresh here and never cached
    // across builds. Malformed maps fail closed.
    const styleRefboxMap = binding.styleRefboxMapAvailable ? readStyleRefboxMap() : null;
    const planEnv = {
      coreAbiVersion: binding.coreAbiVersion,
      handoffAvailable: binding.handoffAvailable,
      segments,
      ust1Cache: sideTablesUst1Cache,
      s2dAvailable: binding.s2dAvailable,
      s2eAvailable: binding.s2eAvailable,
      s2fAvailable: binding.s2fAvailable,
      clipRefboxAvailable: binding.clipRefboxAvailable,
      styleRefboxMap,
    };
    let prepared = null;
    if (input && input.reuseStagingSideTablesOnly === true && segments === null && stagingSideTableCache !== null) {
      prepared = tryReuseStageCacheForSideTables(input, planEnv, stagingSideTableCache);
    }
    if (prepared === null) {
      prepared = preparePlanInput(input, planEnv);
      stagingSideTableCache = recordStageCacheCandidate(input, prepared, segments);
    }
    const handle = ensureSession();
    let status = e.air_render_set_viewport(
      handle,
      prepared.viewport.width,
      prepared.viewport.height,
      prepared.viewport.dpr,
      prepared.viewport.scrollX,
      prepared.viewport.scrollY,
    ) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_viewport');

    // M388 S2f: stage the build-wide gradient context on abi-v6 cores. Every
    // build calls `air_render_set_context` (the session keeps the previous
    // context across builds, so a later build never observes stale values);
    // rootFontSize / maxGradientRepeatTiles are normalized with the JS
    // `normalizeRootFontSize` / `normalizeRepeatTileLimit` semantics at
    // staging time.
    if (binding.s2fAvailable) {
      status = e.air_render_set_context(
        handle,
        prepared.rootFontSize,
        prepared.maxGradientRepeatTiles,
      ) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_context');
    }

    const useSegments = prepared.segments !== null;
    if (useSegments && (prepared.runWords.length > 0 || prepared.glyphWords.length > 0)) {
      throw coreError(
        `render-plan segment build cannot align staged text runs/glyphs (${prepared.runWords.length} run words, ${prepared.glyphWords.length} glyph words) with layout LAYOUT_TREE_LINKS text_run_id row indices; text-in-segment is unsupported in this slice`,
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_SEGMENT,
        {
          stage: 'staging',
          feature: 'segment-text-runs',
          runWords: prepared.runWords.length,
          glyphWords: prepared.glyphWords.length,
        },
      );
    }
    if (useSegments) {
      const seg = prepared.segments;
      status = e.air_render_set_styles_from_segment(handle, seg.stylesSegmentId) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_styles_from_segment');
      status = e.air_render_set_tree_from_segments(handle, seg.nodesSegmentId, seg.childrenSegmentId) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_tree_from_segments');
      if (seg.sideTablesSegmentId !== null) {
        status = e.air_render_set_side_tables_from_segment(handle, seg.sideTablesSegmentId) >>> 0;
        if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_side_tables_from_segment');
      }
    } else {
      const treeBase = stagePairBase(prepared.nodeWords, prepared.childrenWords);
      const nodesPtr = prepared.nodeWords.length === 0 ? 0 : treeBase;
      const childrenPtr = prepared.childrenWords.length === 0
        ? 0
        : treeBase + prepared.nodeWords.length * 4;
      status = e.air_render_set_tree(handle, nodesPtr, prepared.nodeWords.length, childrenPtr, prepared.childrenWords.length) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_tree');
      const stylesPtr = stageSingle(prepared.styleWords);
      status = e.air_render_set_styles(handle, stylesPtr, prepared.styleWords.length) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_styles');
    }

    const textBase = stagePairBase(prepared.runWords, prepared.glyphWords);
    const runsPtr = prepared.runWords.length === 0 ? 0 : textBase;
    const glyphsPtr = prepared.glyphWords.length === 0
      ? 0
      : textBase + prepared.runWords.length * 4;
    status = e.air_render_set_text(handle, runsPtr, prepared.runWords.length, glyphsPtr, prepared.glyphWords.length) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_text');

    const sideTablesDoneBySegment = useSegments && prepared.segments.sideTablesSegmentId !== null;
    if (!sideTablesDoneBySegment) {
      const ust1Words = prepared.ust1Words !== null ? prepared.ust1Words : EMPTY_UST1_WORDS;
      const ust1Ptr = stageSingle(ust1Words);
      status = e.air_render_set_side_tables(handle, ust1Ptr, ust1Words.length) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_side_tables');
      // AD-baked: the legacy transform override must follow set_side_tables
      // (which clears it); segment builds fail closed before staging.
      if (prepared.legacyTransformsWords !== null) {
        const transformsPtr = stageSingle(prepared.legacyTransformsWords);
        status = e.air_render_set_transforms(handle, transformsPtr, prepared.legacyTransformsWords.length) >>> 0;
        if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_transforms');
      }
    }

    // M368 S2d: stage the resource input table on abi-v5 cores. Every build
    // calls `air_render_set_resources` (row_count 0 clears the session table
    // when the plan has no resources, so a later build never observes stale
    // rows from an earlier one).
    if (binding.s2dAvailable) {
      const resourceWords = prepared.resourceWords !== null ? prepared.resourceWords : EMPTY_STAGE_U32;
      const resourcesPtr = stageSingle(resourceWords);
      status = e.air_render_set_resources(handle, resourcesPtr, resourceWords.length / RESOURCE_STRIDE_U32) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_resources');
    }

    // M377 S2e: stage the per-node blend rows on abi-v4 cores. Every build
    // calls `air_render_set_blend` (row_count 0 clears stale session rows when
    // every node is normal/auto, so a later build never observes rows from an
    // earlier tree shape).
    if (binding.s2eAvailable) {
      const blendWords = prepared.blendWords !== null ? prepared.blendWords : EMPTY_STAGE_U32;
      const blendPtr = stageSingle(blendWords);
      status = e.air_render_set_blend(handle, blendPtr, blendWords.length / BLEND_STRIDE_U32) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_blend');
    }

    // M502 GEOM-1: stage the per-node clip reference-box rows on abi-v8 cores
    // (`air_render_set_clip_refbox`, stride 16 u32). Every build calls the
    // export (row_count 0 clears stale session rows when no node carries an
    // explicit geometry-box clip, so a later build never observes rows from an
    // earlier tree shape). Rows must align 1:1 with the staged node rows.
    if (binding.clipRefboxAvailable) {
      const clipRefboxWords = prepared.clipRefboxWords !== null ? prepared.clipRefboxWords : EMPTY_STAGE_U32;
      const clipRefboxPtr = stageSingle(clipRefboxWords);
      status = e.air_render_set_clip_refbox(
        handle,
        clipRefboxPtr,
        clipRefboxWords.length / CLIP_REFBOX_STRIDE_U32,
      ) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_clip_refbox');
    }

    status = e.air_render_build(handle) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'build');

    state.buildCount += 1;
    const result = readOutputs(handle, prepared);
    result.buildCount = state.buildCount;
    result.segmentBuild = useSegments;
    return result;
  }

  function buildPlan(input) {
    return runBuild(input, null);
  }

  function build(input) {
    if (isObjectLike(input) && isPlainRecord(input) && isPlainRecord(input.segments)) {
      return runBuild(input, input.segments);
    }
    return runBuild(input, null);
  }

  function invoke(input) {
    return build(input);
  }

  function buildFromSegments(input, segments) {
    if (!isPlainRecord(segments)) {
      throw coreError(
        'render-plan buildFromSegments requires a segments object { stylesSegmentId, nodesSegmentId, childrenSegmentId, sideTablesSegmentId? }',
        RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      );
    }
    return runBuild(input, segments);
  }

  function setStylesFromSegment(segmentId) {
    assertOpen();
    requireHandoff('set_styles_from_segment');
    const id = requireSegmentId(segmentId, 'stylesSegmentId');
    const handle = ensureSession();
    const status = e.air_render_set_styles_from_segment(handle, id) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_styles_from_segment');
    return Object.freeze({ ok: true, status: 0, segmentId: id });
  }

  function setSideTablesFromSegment(segmentId) {
    assertOpen();
    requireHandoff('set_side_tables_from_segment');
    const id = requireSegmentId(segmentId, 'sideTablesSegmentId');
    const handle = ensureSession();
    const status = e.air_render_set_side_tables_from_segment(handle, id) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_side_tables_from_segment');
    return Object.freeze({ ok: true, status: 0, segmentId: id });
  }

  function setTreeFromSegments(nodesSegmentId, childrenSegmentId) {
    assertOpen();
    requireHandoff('set_tree_from_segments');
    const nodesId = requireSegmentId(nodesSegmentId, 'nodesSegmentId');
    const childrenId = requireSegmentId(childrenSegmentId, 'childrenSegmentId');
    const handle = ensureSession();
    const status = e.air_render_set_tree_from_segments(handle, nodesId, childrenId) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_tree_from_segments');
    return Object.freeze({ ok: true, status: 0, nodesSegmentId: nodesId, childrenSegmentId: childrenId });
  }

  function tryBuild(input) {
    try {
      return { ok: true, result: build(input) };
    } catch (error) {
      if (error instanceof RenderPlanCoreError) return { ok: false, error };
      throw error;
    }
  }

  function hasCapability(bit) {
    if (typeof bit !== 'number' || !Number.isInteger(bit) || bit <= 0 || bit > 0xffffffff) return false;
    const masked = bit >>> 0;
    return (((binding.capabilities >>> 0) & masked) >>> 0) === masked;
  }

  function dispose() {
    if (state.disposed) return false;
    state.disposed = true;
    stagingSideTableCache = null;
    if (state.handle !== 0) {
      const freed = e.air_render_session_free(state.handle) >>> 0;
      state.handle = 0;
      return freed === 1;
    }
    return false;
  }

  function describe() {
    const info = {
      schema: RENDER_PLAN_CORE_SCHEMA,
      mode: 'core',
      namespace: 'render',
      abiVersion: binding.renderAbiVersion,
      coreAbiVersion: binding.coreAbiVersion,
      capabilities: binding.capabilities,
      handoffAvailable: binding.handoffAvailable,
      s2dAvailable: binding.s2dAvailable,
      s2eAvailable: binding.s2eAvailable,
      requiredExportCount: binding.requiredExportCount,
      disposed: state.disposed,
    };
    // M388 S2f: exposed as a non-enumerable own property so existing
    // exact-shape `{ ...describe() }` consumers keep their key set while
    // callers can still probe `describe().s2fAvailable`.
    Object.defineProperty(info, 's2fAvailable', { value: binding.s2fAvailable, enumerable: false });
    // M394 S2i: same non-enumerable convention for the abi-v7 range-table
    // feature detection.
    Object.defineProperty(info, 's2iAvailable', { value: binding.s2iAvailable, enumerable: false });
    // M502 GEOM-1: same non-enumerable convention for the abi-v8 clip refbox
    // staging feature detection.
    Object.defineProperty(info, 'clipRefboxAvailable', { value: binding.clipRefboxAvailable, enumerable: false });
    // M531: same non-enumerable convention for the style kernel clip refbox
    // map feature detection (`air_style_clip_refbox_map_ptr` / `_len`).
    Object.defineProperty(info, 'styleRefboxMapAvailable', { value: binding.styleRefboxMapAvailable, enumerable: false });
    // M431 COMP-1: same non-enumerable convention for the abi-v9 composed
    // filter-matrix table feature detection.
    Object.defineProperty(info, 'filterMatrixAvailable', { value: binding.filterMatrixAvailable, enumerable: false });
    // M452 GEOM-2: same non-enumerable convention for the abi-v10
    // background-layer geometry table feature detection.
    Object.defineProperty(info, 'bgGeometryAvailable', { value: binding.bgGeometryAvailable, enumerable: false });
    // M478 COMP-1a: same non-enumerable convention for the abi-v11 per-step
    // filter-matrix table feature detection.
    Object.defineProperty(info, 'filterStepMatrixAvailable', { value: binding.filterStepMatrixAvailable, enumerable: false });
    Object.defineProperty(info, 'bgConicAvailable', { value: binding.bgConicAvailable, enumerable: false });
    return Object.freeze(info);
  }

  const adapter = {
    get schema() { return RENDER_PLAN_CORE_SCHEMA; },
    get mode() { return 'core'; },
    get namespace() { return 'render'; },
    get abiVersion() { return binding.renderAbiVersion; },
    get coreAbiVersion() { return binding.coreAbiVersion; },
    get capabilities() { return binding.capabilities; },
    get exports() { return e; },
    get memory() { return memory; },
    get handoffAvailable() { return binding.handoffAvailable; },
    get s2dAvailable() { return binding.s2dAvailable; },
    get s2eAvailable() { return binding.s2eAvailable; },
    get s2fAvailable() { return binding.s2fAvailable; },
    get s2iAvailable() { return binding.s2iAvailable; },
    get clipRefboxAvailable() { return binding.clipRefboxAvailable; },
    get styleRefboxMapAvailable() { return binding.styleRefboxMapAvailable; },
    get filterMatrixAvailable() { return binding.filterMatrixAvailable; },
    get bgGeometryAvailable() { return binding.bgGeometryAvailable; },
    get filterStepMatrixAvailable() { return binding.filterStepMatrixAvailable; },
    get bgConicAvailable() { return binding.bgConicAvailable; },
    get requiredExports() { return binding.requiredExports; },
    get disposed() { return state.disposed; },
    get handle() { return state.handle; },
    get buildCount() { return state.buildCount; },
    hasCapability,
    describe,
    build,
    buildPlan,
    invoke,
    tryBuild,
    buildFromSegments,
    setStylesFromSegment,
    setSideTablesFromSegment,
    setTreeFromSegments,
    dispose,
  };
  Object.freeze(adapter);
  ADAPTER_INSTANCES.add(adapter);
  return adapter;
}

function requireSegmentId(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > 0xffffffff) {
    throw coreError(
      `render-plan segments.${label} must be a live segment id (u32 >= 1), got ${String(value)}`,
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { segment: label, value },
    );
  }
  return value >>> 0;
}

/**
 * Host-boot helper: resolve a render-plan core adapter from runtime `deps`
 * (at most one source): `renderPlanCore` (core binding `{ exports, memory }`
 * or an existing adapter), `unifiedCore` (core binding), `renderPlanKernel`
 * (an existing adapter; other kernel handles are rejected because the
 * staging adapter requires the unified-core binding), or
 * `renderPlanCoreResolver(source, deps)`.
 */
export function resolveRuntimeRenderPlanCore(deps) {
  if (!isObjectLike(deps)) return null;
  const readDep = (key) => {
    const res = readProp(deps, key);
    if (!res.ok) {
      throw coreError(
        `runtime deps.${key} getter threw: ${errorText(res.error)}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
        { key, cause: res.error },
      );
    }
    return res.value;
  };
  const keys = ['renderPlanCore', 'unifiedCore', 'renderPlanKernel'];
  const supplied = [];
  for (const key of keys) {
    const value = readDep(key);
    if (present(value)) supplied.push([key, value]);
  }
  const resolver = readDep('renderPlanCoreResolver');
  if (present(resolver) && typeof resolver !== 'function') {
    throw coreError(
      `runtime deps.renderPlanCoreResolver must be a function (source, deps) => adapter | null (received ${typeof resolver})`,
      RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
      { key: 'renderPlanCoreResolver', type: typeof resolver },
    );
  }
  if (supplied.length > 1) {
    throw coreError(
      `runtime deps combine multiple render-plan core sources (${supplied.map((entry) => entry[0]).join(', ')})`,
      RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
      { conflict: supplied.map((entry) => entry[0]) },
    );
  }
  if (supplied.length === 0) {
    if (typeof resolver !== 'function') return null;
    let resolved;
    try {
      resolved = resolver(undefined, deps);
    } catch (error) {
      if (error instanceof RenderPlanCoreError) throw error;
      throw coreError(`render-plan core resolver threw: ${errorText(error)}`, RENDER_PLAN_CORE_ERROR.INVALID_SOURCE, { cause: error });
    }
    if (resolved === null || resolved === undefined) return null;
    if (isRenderPlanCoreAdapter(resolved)) {
      if (resolved.disposed) throw coreError('render-plan core adapter has been disposed', RENDER_PLAN_CORE_ERROR.DISPOSED);
      return resolved;
    }
    return createRenderPlanCoreAdapter(resolved);
  }
  const [key, value] = supplied[0];
  if (isRenderPlanCoreAdapter(value)) {
    if (value.disposed) throw coreError('render-plan core adapter has been disposed', RENDER_PLAN_CORE_ERROR.DISPOSED);
    return value;
  }
  if (key === 'renderPlanCore' || key === 'unifiedCore') {
    if (typeof resolver === 'function') {
      let resolved;
      try {
        resolved = resolver({ [key]: value }, deps);
      } catch (error) {
        if (error instanceof RenderPlanCoreError) throw error;
        throw coreError(`render-plan core resolver threw: ${errorText(error)}`, RENDER_PLAN_CORE_ERROR.INVALID_SOURCE, { cause: error });
      }
      if (resolved === null || resolved === undefined) return null;
      if (isRenderPlanCoreAdapter(resolved)) return resolved;
      return createRenderPlanCoreAdapter(resolved);
    }
    return createRenderPlanCoreAdapter(value);
  }
  throw coreError(
    'runtime deps.renderPlanKernel is not a render-plan core adapter; render-plan kernel mode requires a core adapter from createRenderPlanCoreAdapter / resolveRuntimeRenderPlanCore (or deps.renderPlanCore / unifiedCore)',
    RENDER_PLAN_CORE_ERROR.INVALID_SOURCE,
    { source: key },
  );
}

// ---------------------------------------------------------------------------
// Plan input preparation (tree walk, pre-scan, row staging)
// ---------------------------------------------------------------------------

const ROLE_NAME_BY_CODE = Object.freeze({
  1: 'background',
  2: 'border',
  3: 'glyph',
  4: 'gradient',
  5: 'shadow',
  6: 'backdrop-blur',
  9: 'text-decoration',
  10: 'selection',
  7: 'filter',
  8: 'pseudo-content',
  11: 'group-open',
  12: 'group-close',
  13: 'background-image',
  14: 'image',
  15: 'svg',
});
const ROLE_GROUP_OPEN_CODE = 11;
const ROLE_GROUP_CLOSE_CODE = 12;
const DISPLAY_NONE = DISPLAY.NONE;
// StyleRecord v2 paint word 87 = computed `visibility` enum (0 visible,
// 1 hidden, 2 collapse). The kernel hides any non-zero code (M346 KG-vis);
// the adapter pre-scan / staging mirrors that so hidden nodes skip their own
// paint-only features while children keep walking (AD-vis parity).
const VISIBILITY_WORD = 87;
function rowIsHidden(row) {
  return Boolean(row) && typeof row.length === 'number' && (row[VISIBILITY_WORD] >>> 0) !== 0;
}

function isTextNodeNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 3) return true;
  const tagName = node.tagName;
  return tagName === '#TEXT' || tagName === '#TEXT_NODE';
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

function failPreScan(message, code, details) {
  throw coreError(message, code, { stage: 'pre-scan', ...details });
}

function failLegacyExtras(nodeId, field, value, extra = {}) {
  failPreScan(
    `render-plan core pre-scan: residual legacy field ${field} at node ${nodeId} has no render-kernel row slot`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
    { nodeId, field, value: value === undefined ? null : value, feature: field, ...extra },
  );
}

function failStyle(nodeId, reason, extra = {}) {
  failPreScan(
    `render-plan core pre-scan: unsupported style staging for node ${nodeId} (${reason})`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
    { nodeId, reason, feature: reason, ...extra },
  );
}

function failText(nodeId, reason, extra = {}) {
  failPreScan(
    `render-plan core pre-scan: unsupported text feature at node ${nodeId} (${reason})`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
    { nodeId, reason, feature: reason, ...extra },
  );
}

function failResource(nodeId, reason) {
  failPreScan(
    `render-plan core pre-scan: unsupported resource at node ${nodeId} (${reason})`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
    { nodeId, reason, feature: reason },
  );
}

function failBakedTransform(nodeId, detail = 'segment-build') {
  failPreScan(
    `render-plan core pre-scan: layout-baked transform (resolvedTransform) at node ${nodeId} is unsupported on the ${detail} path`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_BAKED_TRANSFORM,
    { nodeId, feature: 'baked-transform', detail },
  );
}

const TRANSFORM_FLAG_ORIGIN_PRESENT = 1;
const TRANSFORM_FLAG_BAKED_SHIFT = 2;
const UST1_ORIGIN_UNIT_UNRESOLVED = 6;

function normalizeResolvedTransformValue(value) {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return null;
  if (value.length !== 6) return null;
  const out = new Array(6);
  for (let i = 0; i < 6; i += 1) {
    const n = Number(value[i]);
    if (!Number.isFinite(n)) return null;
    out[i] = n;
  }
  return out;
}

function readResolvedTransform(rawLayout) {
  if (!rawLayout || typeof rawLayout !== 'object' || Array.isArray(rawLayout)) return null;
  return normalizeResolvedTransformValue(safeGet(rawLayout, 'resolvedTransform'));
}

function mapUst1OriginUnit(unit) {
  if (unit === 0) return 0;
  if (unit === 1) return 1;
  if (unit === 2) return 2;
  if (unit >= 3 && unit <= 9) return UST1_ORIGIN_UNIT_UNRESOLVED;
  return -1;
}

// Convert one decoded UST1 transforms row to the kernel's 20-word legacy
// transform layout, mirroring `side_tables.rs::resolve_ust1_transform` so the
// legacy override accepts/rejects the same rows (origin presence mismatch,
// originZ/perspective and unknown origin units fail closed pre-scan).
function convertUst1TransformRow(row, nodeId) {
  if (!row || typeof row !== 'object') failStyle(nodeId, 'transform-row-invalid');
  const matrix = Array.isArray(row.matrix) ? row.matrix : null;
  if (!matrix || matrix.length !== 6) failStyle(nodeId, 'transform-row-invalid');
  const m = new Array(6);
  for (let i = 0; i < 6; i += 1) {
    const v = Number(matrix[i]);
    if (!Number.isFinite(v)) failStyle(nodeId, 'transform-row-invalid');
    m[i] = v;
  }
  const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const originZUnit = row.originZ && typeof row.originZ === 'object' ? (row.originZ.unit >>> 0) : 0;
  const perspectiveUnit = row.perspective && typeof row.perspective === 'object' ? (row.perspective.unit >>> 0) : 0;
  if (originZUnit !== 0 || perspectiveUnit !== 0) failStyle(nodeId, 'transform-3d-unsupported');
  const ox = row.originX && typeof row.originX === 'object' ? row.originX : { unit: 0, value: 0 };
  const oy = row.originY && typeof row.originY === 'object' ? row.originY : { unit: 0, value: 0 };
  const xUnitRaw = Number(ox.unit) >>> 0;
  const yUnitRaw = Number(oy.unit) >>> 0;
  if ((xUnitRaw !== 0) !== (yUnitRaw !== 0)) failStyle(nodeId, 'transform-origin-invalid');
  let origin = null;
  if (xUnitRaw !== 0) {
    const xUnit = mapUst1OriginUnit(xUnitRaw);
    const yUnit = mapUst1OriginUnit(yUnitRaw);
    if (xUnit < 0 || yUnit < 0) failStyle(nodeId, 'transform-origin-invalid');
    const xValue = xUnit === 0 ? 0 : Number(ox.value);
    const yValue = yUnit === 0 ? 0 : Number(oy.value);
    if (!Number.isFinite(xValue) || !Number.isFinite(yValue)) failStyle(nodeId, 'transform-origin-invalid');
    origin = { xUnit, xValue, yUnit, yValue };
  }
  return {
    matrix: m,
    pctW: [pct(row.translatePercentX), pct(row.translatePercentCrossY)],
    pctH: [pct(row.translatePercentCrossX), pct(row.translatePercentY)],
    origin,
    bakedShift: null,
  };
}

function writeLegacyTransformRow(table, index, info) {
  const base = index * TRANSFORM_STRIDE_U32;
  for (let i = 0; i < 6; i += 1) table[base + i] = f32Bits(info.matrix[i]);
  table[base + 6] = f32Bits(info.pctW[0]);
  table[base + 7] = f32Bits(info.pctW[1]);
  table[base + 8] = f32Bits(info.pctH[0]);
  table[base + 9] = f32Bits(info.pctH[1]);
  let flags = 0;
  if (info.origin) {
    flags |= TRANSFORM_FLAG_ORIGIN_PRESENT;
    table[base + 11] = info.origin.xUnit >>> 0;
    table[base + 12] = f32Bits(info.origin.xValue);
    table[base + 13] = info.origin.yUnit >>> 0;
    table[base + 14] = f32Bits(info.origin.yValue);
  }
  if (info.bakedShift) {
    flags |= TRANSFORM_FLAG_BAKED_SHIFT;
    table[base + 15] = f32Bits(info.bakedShift[0]);
    table[base + 16] = f32Bits(info.bakedShift[1]);
  }
  table[base + 10] = flags >>> 0;
}

function coerceStyleWords(value) {
  if (value instanceof Uint32Array) {
    if (value.length !== STYLE_STRIDE_U32) return null;
    // Fresh view per call: callers only read `original` and compare it by
    // object identity (text-node `sharesParentRow` / `distinctOwn`), so a
    // view avoids the 512-byte copy while staying a distinct object.
    return value.subarray(0);
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length !== STYLE_STRIDE_U32) return null;
    const out = new Uint32Array(STYLE_STRIDE_U32);
    for (let i = 0; i < STYLE_STRIDE_U32; i += 1) {
      const n = Number(value[i]);
      if (!Number.isFinite(n)) return null;
      out[i] = n >>> 0;
    }
    return out;
  }
  return null;
}

const NORMALIZE_ROW_FOR_KERNEL_CACHE_MAX = 1024;
const NORMALIZE_ROW_COPY_SLAB_SLOTS = 8192;
let normalizeRowCopySlab = new ArrayBuffer(STYLE_STRIDE_U32 * 4 * NORMALIZE_ROW_COPY_SLAB_SLOTS);
let normalizeRowCopySlabSlot = 0;
const normalizeRowForKernelContentCache = new Map();
let normalizeRowForKernelContentCount = 0;
const normalizeRowForKernelIdentityCache = new WeakMap();

function allocNormalizeRowCopy(src) {
  let slot = normalizeRowCopySlabSlot;
  if (slot >= NORMALIZE_ROW_COPY_SLAB_SLOTS) {
    normalizeRowCopySlab = new ArrayBuffer(STYLE_STRIDE_U32 * 4 * NORMALIZE_ROW_COPY_SLAB_SLOTS);
    slot = 0;
  }
  normalizeRowCopySlabSlot = slot + 1;
  const out = new Uint32Array(normalizeRowCopySlab, slot * STYLE_STRIDE_U32 * 4, STYLE_STRIDE_U32);
  out.set(src);
  return out;
}

function styleRowWordsEqual128(words, snapshot) {
  for (let w = 0; w < STYLE_STRIDE_U32; w += 8) {
    if (
      words[w] !== snapshot[w]
      || words[w + 1] !== snapshot[w + 1]
      || words[w + 2] !== snapshot[w + 2]
      || words[w + 3] !== snapshot[w + 3]
      || words[w + 4] !== snapshot[w + 4]
      || words[w + 5] !== snapshot[w + 5]
      || words[w + 6] !== snapshot[w + 6]
      || words[w + 7] !== snapshot[w + 7]
    ) return false;
  }
  return true;
}

function hashStyleWords32(words) {
  let h = 0x811c9dc5;
  for (let i = 0; i < STYLE_STRIDE_U32; i += 4) {
    h = Math.imul(h ^ words[i], 0x01000193) >>> 0;
    h = Math.imul(h ^ words[i + 1], 0x01000193) >>> 0;
    h = Math.imul(h ^ words[i + 2], 0x01000193) >>> 0;
    h = Math.imul(h ^ words[i + 3], 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function normalizeStyleRowWordsValidated(words, nodeId) {
  const row = words.slice();
  const rev = row[0] >>> 0;
  if (rev > STYLE_RECORD_V2_SCHEMA_REV_V3) {
    failStyle(nodeId, 'schema-rev-unsupported', { schemaRev: rev });
  }
  if (rev === STYLE_RECORD_V2_SCHEMA_REV_V1) {
    try {
      decodeStyleRecordV2Strict(row);
    } catch (error) {
      failStyle(nodeId, 'rev1-payload-invalid', { schemaRev: rev, cause: error });
    }
  } else if (rev === STYLE_RECORD_V2_SCHEMA_REV_V2 || rev === STYLE_RECORD_V2_SCHEMA_REV_V3) {
    try {
      decodeStyleRecordV2Strict(row);
    } catch (error) {
      failStyle(nodeId, rev === STYLE_RECORD_V2_SCHEMA_REV_V3 ? 'rev3-payload-invalid' : 'rev2-payload-invalid', {
        schemaRev: rev,
        cause: error,
      });
    }
  }
  let stripped = 0;
  const hostWords = RENDER_PLAN_CORE_HOST_OWNED_WORDS;
  for (let i = 0, n = hostWords.length; i < n; i += 1) {
    const word = hostWords[i];
    if (word >= 0 && word < STYLE_STRIDE_U32 && row[word] !== 0) {
      row[word] = 0;
      stripped += 1;
    }
  }
  return { row, stripped };
}

function normalizeStyleRowForKernelUncached(rawRow, nodeId) {
  const original = coerceStyleWords(rawRow);
  if (original === null) {
    failStyle(nodeId, 'style-row-shape');
  }
  const { row, stripped } = normalizeStyleRowWordsValidated(original, nodeId);
  return { row, original, stripped, revDowngraded: false };
}

function findNormalizeRowContent(words) {
  const bucket = normalizeRowForKernelContentCache.get(hashStyleWords32(words));
  if (bucket === undefined) return undefined;
  for (let b = 0; b < bucket.length; b += 1) {
    const hit = bucket[b];
    if (styleRowWordsEqual128(words, hit.words)) return hit;
  }
  return undefined;
}

function memoizeNormalizeRowForKernel(rawRow, coreAbiVersion, nodeId) {
  if (rawRow instanceof Uint32Array && rawRow.length === STYLE_STRIDE_U32) {
    const byId = normalizeRowForKernelIdentityCache.get(rawRow);
    if (byId !== undefined && styleRowWordsEqual128(rawRow, byId.words)) {
      return {
        row: allocNormalizeRowCopy(byId.row),
        original: rawRow.subarray(0),
        stripped: byId.stripped,
        revDowngraded: false,
      };
    }
    const hit = findNormalizeRowContent(rawRow);
    if (hit !== undefined) {
      normalizeRowForKernelIdentityCache.set(rawRow, hit);
      return {
        row: allocNormalizeRowCopy(hit.row),
        original: rawRow.subarray(0),
        stripped: hit.stripped,
        revDowngraded: false,
      };
    }
    const original = rawRow.subarray(0);
    const { row, stripped } = normalizeStyleRowWordsValidated(original, nodeId);
    const template = { words: original.slice(), row: row.slice(), stripped };
    insertNormalizeRowContent(template);
    normalizeRowForKernelIdentityCache.set(rawRow, template);
    return { row, original, stripped, revDowngraded: false };
  }
  const words = coerceStyleWords(rawRow);
  if (words === null) {
    return normalizeStyleRowForKernelUncached(rawRow, nodeId);
  }
  const trackIdentity = rawRow !== null && typeof rawRow === 'object';
  if (trackIdentity) {
    const byId = normalizeRowForKernelIdentityCache.get(rawRow);
    if (byId !== undefined && styleRowWordsEqual128(words, byId.words)) {
      return {
        row: allocNormalizeRowCopy(byId.row),
        original: words,
        stripped: byId.stripped,
        revDowngraded: false,
      };
    }
  }
  const hit = findNormalizeRowContent(words);
  if (hit !== undefined) {
    if (trackIdentity) normalizeRowForKernelIdentityCache.set(rawRow, hit);
    return {
      row: allocNormalizeRowCopy(hit.row),
      original: words,
      stripped: hit.stripped,
      revDowngraded: false,
    };
  }
  const original = words;
  const { row, stripped } = normalizeStyleRowWordsValidated(original, nodeId);
  const template = { words: original.slice(), row: row.slice(), stripped };
  insertNormalizeRowContent(template);
  if (trackIdentity) {
    normalizeRowForKernelIdentityCache.set(rawRow, template);
  }
  return { row, original, stripped, revDowngraded: false };
}

function insertNormalizeRowContent(template) {
  if (normalizeRowForKernelContentCount >= NORMALIZE_ROW_FOR_KERNEL_CACHE_MAX) {
    normalizeRowForKernelContentCache.clear();
    normalizeRowForKernelContentCount = 0;
  }
  const h = hashStyleWords32(template.words);
  const bucket = normalizeRowForKernelContentCache.get(h);
  if (bucket !== undefined) {
    bucket.push(template);
  } else {
    normalizeRowForKernelContentCache.set(h, [template]);
  }
  normalizeRowForKernelContentCount += 1;
}

/**
 * Normalize one StyleRecord v2 row for kernel staging: validate the schema
 * rev, strip host-owned words 115/116/118 (never paint-relevant words
 * 108..114/117/119), and stage rev1, rev2 and rev3 rows unchanged after
 * `decodeStyleRecordV2Strict` validates the payload. S5-7b (M496): the kernel
 * staging path targets Core ABI 5 only; a non-ABI-5 coreAbiVersion still
 * stages the row unchanged (no rev0 downgrade path survives) and schema
 * rev > 3 fails closed. Bounded memo skips repeated strict decode and word
 * stripping for unchanged word content while returning fresh `row` and
 * `original` arrays on every call.
 */
export function normalizeStyleRowForKernel(rawRow, coreAbiVersion, nodeId = -1) {
  return memoizeNormalizeRowForKernel(rawRow, coreAbiVersion, nodeId);
}

// W3.5 S5: the kernel style resolver exposes its side tables as a decoded
// container carrying the 12 typed table arrays PLUS the decoded string pools
// (`resources` / `fontFamilies` / `keyframes` / `properties` / optional
// `gridLineNames`, 1-based arrays). `packUst1SideTables` validates a bare
// ASV2 container and rejects those extra pool fields, so wrap the decoded
// shape as `{ tables, stringPools }` (the accepted decoded-container form)
// before packing. JS resolver side tables (12 arrays, no pools) and existing
// UST1 words/docs pass through unchanged.
const SIDE_TABLE_STRING_POOL_KEYS = Object.freeze([
  'resources',
  'fontFamilies',
  'keyframes',
  'properties',
  'gridLineNames',
]);
function sideTablesUst1Input(input) {
  if (!isObjectLike(input) || Array.isArray(input) || ArrayBuffer.isView(input)) return input;
  if (input instanceof Uint32Array) return input;
  if (isObjectLike(readProp(input, 'tables').value)) return input;
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) {
    const value = readProp(input, kind).value;
    if (!Array.isArray(value)) return input;
    tables[kind] = value;
  }
  const stringPools = {};
  let hasPool = false;
  for (const key of SIDE_TABLE_STRING_POOL_KEYS) {
    const pool = readProp(input, key).value;
    if (Array.isArray(pool)) {
      // Kernel-decoded pools are 0-based (`pool[id - 1]`); asv2ToUst1's
      // `stringPools` are 1-based (`pool[id]`, index 0 ignored).
      stringPools[key] = [undefined, ...pool];
      hasPool = true;
    }
  }
  return hasPool ? { tables, stringPools } : input;
}

function isNonNormalBlendValue(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim().toLowerCase();
  return v !== '' && v !== 'normal' && v !== 'auto' && v !== 'initial' && v !== 'unset';
}

// ---------------------------------------------------------------------------
// M377 S2e blend / isolation staging helpers (kernel abi-v4 slice)
// ---------------------------------------------------------------------------

const MIX_BLEND_STYLE_KEYS = Object.freeze(['mixBlendMode', 'mix-blend-mode', 'mix_blend_mode']);
const ISOLATION_STYLE_KEYS = Object.freeze(['isolation']);

function failBlend(nodeId, field, value, reason, extra = {}) {
  failPreScan(
    `render-plan core pre-scan: unsupported ${field} keyword at node ${nodeId} (${reason})`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_BLEND,
    { nodeId, field, value: value === undefined ? null : value, reason, feature: field, ...extra },
  );
}

function blendTokenOf(raw) {
  if (raw === undefined || raw === null) return 'normal';
  if (typeof raw !== 'string') return null;
  const token = raw.trim().toLowerCase();
  return token === '' ? 'normal' : token;
}

function isolationTokenOf(raw) {
  if (raw === undefined || raw === null) return 'auto';
  if (typeof raw !== 'string') return null;
  const token = raw.trim().toLowerCase();
  return token === '' ? 'auto' : token;
}

function blendCodeForKeyword(keyword) {
  if (typeof keyword !== 'string') return null;
  const code = BLEND_CODE_BY_MODE[keyword];
  if (code === undefined) return null;
  try {
    if (classifyLayerBlendMode(keyword).supported !== true) return null;
  } catch (_blendClassifyError) {
    return null;
  }
  return code;
}

// M502 GEOM-1: per-node clip reference-box staging (`air_render_set_clip_refbox`,
// stride 16 u32). Every clipped element (clipShapes ref word 111 non-zero and a
// positive laid-out border box) gets the CSS reference box for its geometry-box
// keyword resolved against its laid-out border box:
//   - `padding-box` -> kind 2 (border box shrunk by border widths)
//   - `content-box` -> kind 3 (border box shrunk by border + padding widths)
//   - `fill-box`    -> kind 3: CSS Masking 1 used value on an HTML layout box is
//     the content box (the reference box the fill geometry would occupy)
//   - `stroke-box`  -> kind 1: CSS Masking 1 used value on an HTML layout box is
//     the border box (the stroke geometry's reference box)
//   - `border-box`, `margin-box` (approximated by the border box, matching the
//     existing JS oracle fallback), `view-box`, or no keyword -> kind 1
// Kind 0 is reserved for node rows without a staged clip (the kernel then
// falls back to the UST1 clip row's stored refBox); every staged clipped row
// uses kind 1/2/3 so the placeholder stored refBox is never used on abi-v8
// cores. The keyword is read per node from the exact 128-word StyleRecord v2
// instance (`getClipShapeRefBoxMeta(words)`, WeakMap-keyed) and falls back to
// the non-enumerable `clipPath.refBox` on normalized style / extras.
const CLIP_REFBOX_STYLE_KEYWORD_TO_KIND = Object.freeze({
  'border-box': CLIP_REFBOX_KIND.BORDER_BOX,
  'padding-box': CLIP_REFBOX_KIND.PADDING_BOX,
  'content-box': CLIP_REFBOX_KIND.CONTENT_BOX,
  'margin-box': CLIP_REFBOX_KIND.BORDER_BOX,
  'view-box': CLIP_REFBOX_KIND.BORDER_BOX,
  'fill-box': CLIP_REFBOX_KIND.CONTENT_BOX,
  'stroke-box': CLIP_REFBOX_KIND.BORDER_BOX,
});

function clipRefBoxKeywordOf(rec) {
  const fromWords = getClipShapeRefBoxMeta(rec && rec.styleSourceRow);
  if (typeof fromWords === 'string' && fromWords.length > 0) return fromWords.trim().toLowerCase();
  const normalized = rec && rec.normalized;
  if (normalized && normalized.clipPath && typeof normalized.clipPath === 'object') {
    const ref = normalized.clipPath.refBox;
    if (typeof ref === 'string' && ref.length > 0) return ref.trim().toLowerCase();
  }
  const extras = rec && rec.clipExtras;
  if (extras && extras.clipPath && typeof extras.clipPath === 'object') {
    const ref = extras.clipPath.refBox;
    if (typeof ref === 'string' && ref.length > 0) return ref.trim().toLowerCase();
  }
  return '';
}

function clipRefboxKindForRecord(rec, styleRefboxMap) {
  if (!rec || (rec.kind !== 0 && rec.kind !== 2)) return CLIP_REFBOX_KIND.NONE;
  if (!rec.stagedRow || (rec.stagedRow[111] >>> 0) === 0) return CLIP_REFBOX_KIND.NONE;
  if (!rec.rect || !(rec.rect.w > 0) || !(rec.rect.h > 0)) return CLIP_REFBOX_KIND.NONE;
  const keyword = clipRefBoxKeywordOf(rec);
  if (keyword !== '') {
    const kind = CLIP_REFBOX_STYLE_KEYWORD_TO_KIND[keyword];
    return kind === undefined ? CLIP_REFBOX_KIND.BORDER_BOX : kind;
  }
  // M531: no JS WeakMap keyword (kernel-resolved row, or a plain shape). When
  // the bound core carries the style kernel's per-node refbox map, look the
  // node's exact 0-based kernel row index up: an explicit geometry-box code
  // wins, and absence means the CSS default border-box (never "no clip").
  if (styleRefboxMap !== null && rec.styleSourceRow) {
    const rowIndex = getStyleCoreRowIndex(rec.styleSourceRow);
    if (rowIndex !== undefined) {
      const mapped = styleRefboxMap[rowIndex];
      if (mapped) return mapped;
    }
  }
  return CLIP_REFBOX_KIND.BORDER_BOX;
}

function clipRefboxPlanForRecord(rec, styleRefboxMap) {
  const kind = clipRefboxKindForRecord(rec, styleRefboxMap);
  if (kind === CLIP_REFBOX_KIND.NONE) return null;
  const rect = rec.rect;
  if (!(rect.w > 0) || !(rect.h > 0)) return null;
  const normalized = rec.normalized || {};
  const bw = Array.isArray(normalized.borderWidths) ? normalized.borderWidths : [0, 0, 0, 0];
  const pw = Array.isArray(normalized.paddingWidths) ? normalized.paddingWidths : [0, 0, 0, 0];
  const side = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  // Row layout: [kind, borderBox x,y,w,h, border t/r/b/l, padding t/r/b/l, reserved x3].
  return {
    kind,
    box: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
    border: [side(bw[0]), side(bw[1]), side(bw[2]), side(bw[3])],
    padding: [side(pw[0]), side(pw[1]), side(pw[2]), side(pw[3])],
  };
}

// Resolve the per-node-row `[blendCode, isolationCode]` pair for
// `air_render_set_blend` from the normalized style fields (the same
// `normalizeStyle` output the JS oracle validates through
// `resolveBlendIsolationForStyle`). Falls back to raw style / extras when the
// normalized record carries no blend fields. Unsupported keywords fail closed
// with STAGING_UNSUPPORTED_BLEND, mirroring the JS RenderContractError.
function resolveBlendPairForStaging({ nodeId, normalized, rawStyle, extras, pseudo = null }) {
  const extra = pseudo ? { pseudo } : {};
  const readFallback = (keys) => {
    const rawValue = readExtraField(rawStyle, keys);
    if (rawValue !== undefined) return rawValue;
    return readExtraField(extras, keys);
  };
  const rawMix = normalized && normalized.mixBlendMode !== undefined
    ? normalized.mixBlendMode
    : readFallback(MIX_BLEND_STYLE_KEYS);
  const mixToken = blendTokenOf(rawMix);
  const blendCode = mixToken === null ? null : blendCodeForKeyword(mixToken);
  if (blendCode === null) {
    failBlend(
      nodeId,
      'mix-blend-mode',
      rawMix,
      `unsupported mix-blend-mode keyword (supported: normal, ${LINEAR_BLEND_MODES.join(', ')}, plus-lighter)`,
      extra,
    );
  }
  const rawIso = normalized && normalized.isolation !== undefined
    ? normalized.isolation
    : readFallback(ISOLATION_STYLE_KEYS);
  const isoToken = isolationTokenOf(rawIso);
  if (isoToken !== 'auto' && isoToken !== 'isolate') {
    failBlend(nodeId, 'isolation', rawIso, 'unsupported isolation keyword (supported: auto, isolate)', extra);
  }
  return {
    mixBlendMode: mixToken,
    isolation: isoToken,
    blendCode: blendCode >>> 0,
    isolationCode: ISOLATION_CODE_BY_KEYWORD[isoToken] >>> 0,
  };
}

function hasDecorationDeclaration(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') {
    const v = value.replace(/!important/gi, '').trim().toLowerCase();
    return v !== '' && v !== 'none' && v !== 'initial' && v !== 'unset' && v !== 'inherit';
  }
  if (typeof value === 'object') {
    if (Array.isArray(value.lines) && value.lines.length > 0) return true;
    if (value.line !== undefined && value.line !== null && value.line !== 'none') return true;
    if (value.underline === true || value.overline === true || value.lineThrough === true || value['line-through'] === true) return true;
    for (const key of ['textDecorationLine', 'textDecoration', 'text-decoration-line']) {
      if (hasDecorationDeclaration(safeGet(value, key))) return true;
    }
    return false;
  }
  return false;
}

function hasShadowDeclaration(value) {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v !== '' && v !== 'none';
  }
  return typeof value === 'object';
}

function hasOutlineDeclaration(source) {
  if (!source || typeof source !== 'object') return false;
  const outline = safeGet(source, 'outline');
  if (hasDecorationDeclaration(outline)) return true;
  const width = safeGet(source, 'outlineWidth');
  if (typeof width === 'number' ? width > 0 : hasDecorationDeclaration(width)) return true;
  const style = safeGet(source, 'outlineStyle');
  if (typeof style === 'string' && style.trim().toLowerCase() !== 'none' && style.trim().toLowerCase() !== 'solid') return true;
  if (typeof style === 'string' && style.trim().toLowerCase() === 'solid' && hasOutlineDeclaration({ outline: safeGet(source, 'outlineColor') ?? 'solid' })) return true;
  return false;
}

function hasFormControlDeclaration(source) {
  if (!source || typeof source !== 'object') return false;
  if (present(safeGet(source, 'formControl'))) return true;
  if (present(safeGet(source, 'formControls'))) return true;
  for (const key of ['formControlKind', 'formControlMode', 'formFraction', 'accentColor', 'checked', 'indeterminate']) {
    if (present(safeGet(source, key))) return true;
  }
  return false;
}

function hasSelectionDeclaration(source) {
  if (!source || typeof source !== 'object') return false;
  return present(safeGet(source, 'selectionStyle'))
    || present(safeGet(source, 'selection_style'))
    || present(safeGet(source, '::selection'));
}

function readExtraField(extras, keys) {
  if (!extras || typeof extras !== 'object') return undefined;
  for (const key of keys) {
    const value = safeGet(extras, key);
    if (present(value)) return value;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// M368 S2d resource staging helpers (kernel abi-v5 slice)
// ---------------------------------------------------------------------------

const UST1_S2D_INFO_CACHE = new WeakMap();
// M467: identity cache for the baked-transform path's full UST1 decode
// (decodeOutputSideTables), keyed by the immutable packed words array.
const UST1_DECODED_TABLES_CACHE = new WeakMap();

function decodeUst1TablesCached(words) {
  if (UST1_DECODED_TABLES_CACHE.has(words)) return UST1_DECODED_TABLES_CACHE.get(words);
  const decoded = decodeOutputSideTables(words);
  UST1_DECODED_TABLES_CACHE.set(words, decoded);
  return decoded;
}

function exactIntAdapter(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  return fallback;
}

function positiveFiniteAdapter(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteOrAdapter(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Mirror of JS `normalizeUv` (render-plan-style.mjs): 4 finite numbers from an
// array/view or `{u0,v0,u1,v1}` object, else null.
function normalizeUvAdapter(raw) {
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
  for (let i = 0; i < 4; i += 1) {
    const v = Number(raw[i]);
    if (!Number.isFinite(v)) return null;
    out.push(v);
  }
  return out;
}

// Mirror of JS `normalizeResource` (render-plan-style.mjs): resolves the texture
// page / uvRect / natural-size fields a resource-map entry carries.
function normalizeResourceAdapter(raw, key) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const page = Math.trunc(raw);
    return { resourceId: key, textureRef: page, page, uvRect: null, src: typeof key === 'string' ? key : null };
  }
  if (typeof raw === 'string') {
    return { resourceId: key, textureRef: 0, page: 0, uvRect: null, src: raw };
  }
  if (!raw || typeof raw !== 'object') return null;
  const textureRef = raw.textureRef !== undefined ? raw.textureRef
    : (raw.page !== undefined ? raw.page
      : (raw.atlasPage !== undefined ? raw.atlasPage
        : (raw.texPage !== undefined ? raw.texPage
          : (raw.texture !== undefined ? raw.texture : null))));
  const src = raw.src !== undefined ? raw.src
    : (raw.href !== undefined ? raw.href : (typeof key === 'string' ? key : null));
  if (textureRef === null && src === null) return null;
  const page = raw.page !== undefined ? exactIntAdapter(raw.page, 0)
    : (typeof textureRef === 'number' ? exactIntAdapter(textureRef, 0) : 0);
  return {
    resourceId: key,
    textureRef: textureRef === null ? 0 : textureRef,
    page,
    uvRect: normalizeUvAdapter(raw.uvRect !== undefined ? raw.uvRect : (raw.uvs !== undefined ? raw.uvs : raw.uv)),
    src,
    width: finiteOrAdapter(raw.width, null),
    height: finiteOrAdapter(raw.height, null),
    naturalWidth: finiteOrAdapter(raw.naturalWidth, null),
    naturalHeight: finiteOrAdapter(raw.naturalHeight, null),
  };
}

// Mirror of JS `resolveResource` (render-plan-style.mjs): Map / array / plain
// object / `get()` / `bySrc` lookup + normalizeResource.
function resolveResourceAdapter(resourceMap, key) {
  if (!resourceMap || key === null || key === undefined) return null;
  if (key && typeof key === 'object') {
    const inner = key.resourceId !== undefined ? key.resourceId : (key.id !== undefined ? key.id : key.res);
    if (inner !== undefined) return resolveResourceAdapter(resourceMap, inner);
    return normalizeResourceAdapter(key, inner === undefined ? null : inner);
  }
  let raw;
  if (resourceMap instanceof Map) {
    if (resourceMap.has(key)) raw = resourceMap.get(key);
  } else if (Array.isArray(resourceMap) || ArrayBuffer.isView(resourceMap)) {
    if (typeof key === 'number' && Number.isInteger(key) && key >= 0) raw = resourceMap[key];
    else if (typeof key === 'string' && /^\d+$/.test(key)) raw = resourceMap[Number(key)];
  } else if (typeof resourceMap === 'object') {
    if (OWN.call(resourceMap, key)) raw = resourceMap[key];
    else if (typeof resourceMap.get === 'function') raw = resourceMap.get(key);
    else if (typeof key === 'string' && resourceMap.bySrc && OWN.call(resourceMap.bySrc, key)) raw = resourceMap.bySrc[key];
  }
  if (raw === undefined || raw === null) return null;
  return normalizeResourceAdapter(raw, key);
}

// Mirror of the retired JS `attributeOf` (retired render-plan.mjs monolith).
function attributeOfAdapter(node, name) {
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

// Mirror of the retired JS `svgTagLowerOf` / `isSvgNode` (M764, retired render-plan.mjs monolith).
function svgTagLowerAdapter(node) {
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}

function isSvgNodeAdapter(node) {
  if (!node || typeof node !== 'object') return false;
  if (svgTagLowerAdapter(node) !== 'svg') return false;
  if (node._svgNamespace === false) return false;
  const ns = node.namespaceURI;
  if (typeof ns === 'string' && ns && ns !== SVG_NS) return false;
  return true;
}

// Mirror of JS `resolveSvgResourceKey`: the bridge may return a key string or
// an entry `{ key }` / `{ src }`; thrown bridge errors resolve to null.
function svgKeyAdapter(svgResolver, node) {
  if (typeof svgResolver !== 'function' || !node || typeof node !== 'object') return null;
  let out;
  try {
    out = svgResolver(node);
  } catch (_svgBridgeError) {
    return null;
  }
  if (typeof out === 'string' && out !== '') return out;
  if (out && typeof out === 'object') {
    if (typeof out.key === 'string' && out.key !== '') return out.key;
    if (typeof out.src === 'string' && out.src !== '') return out.src;
  }
  return null;
}

// Mirror of JS `naturalSizeOf`: resource naturalWidth/width first, then the
// IMG host readback (node.naturalWidth / naturalHeight).
function naturalSizeOfAdapter(resource, node) {
  const fromResource = resource && typeof resource === 'object'
    ? [
      positiveFiniteAdapter(resource.naturalWidth) || positiveFiniteAdapter(resource.width),
      positiveFiniteAdapter(resource.naturalHeight) || positiveFiniteAdapter(resource.height),
    ]
    : [null, null];
  const fromNode = node && typeof node === 'object'
    ? [positiveFiniteAdapter(node.naturalWidth), positiveFiniteAdapter(node.naturalHeight)]
    : [null, null];
  const width = fromResource[0] !== null ? fromResource[0] : fromNode[0];
  const height = fromResource[1] !== null ? fromResource[1] : fromNode[1];
  if (width === null || height === null || !(width > 0) || !(height > 0)) return null;
  return { width, height };
}

function resourceNaturalSizeAdapter(resource) {
  if (!resource || typeof resource !== 'object') return [0, 0];
  const width = positiveFiniteAdapter(resource.naturalWidth) || positiveFiniteAdapter(resource.width);
  const height = positiveFiniteAdapter(resource.naturalHeight) || positiveFiniteAdapter(resource.height);
  if (width === null || height === null || !(width > 0) || !(height > 0)) return [0, 0];
  return [width, height];
}

function resourceWordU32(value) {
  return (Number.isFinite(value) ? value : 0) >>> 0;
}

// Encode `air_render_set_resources` rows (stride 16 u32, 1-based row ids).
function encodeS2dResourceWords(rows) {
  const words = new Uint32Array(rows.length * RESOURCE_STRIDE_U32);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const base = i * RESOURCE_STRIDE_U32;
    words[base] = row.resourceId >>> 0;
    words[base + 1] = (row.nodeId | 0) >>> 0;
    words[base + 2] = row.quadKind >>> 0;
    words[base + 3] = resourceWordU32(row.textureRef);
    words[base + 4] = resourceWordU32(row.page);
    if (row.uvRect) {
      words[base + 11] = RESOURCE_FLAG_UV_PRESENT;
      for (let k = 0; k < 4; k += 1) words[base + 5 + k] = f32Bits(row.uvRect[k]);
    }
    if (row.naturalWidth > 0 && row.naturalHeight > 0) {
      words[base + 9] = f32Bits(row.naturalWidth);
      words[base + 10] = f32Bits(row.naturalHeight);
    }
  }
  return words;
}

// Decode the staged non-canonical UST1 stream (same words staged through
// `air_render_set_side_tables`) into the StringId pool and the `images` /
// `backgroundLayers` side rows the S2d staging + mirror reconstruction need.
// Cached per words array identity (the adapter caches the words per tables
// object, so a resolver session decodes once).
function readUst1S2dInfo(words) {
  if (!(words instanceof Uint32Array) || words.length === 0) return null;
  if (UST1_S2D_INFO_CACHE.has(words)) return UST1_S2D_INFO_CACHE.get(words);
  let info = null;
  try {
    const decoded = decodeUst1TablesCached(words);
    const tables = decoded && decoded.tables ? decoded.tables : {};
    info = {
      strings: Array.isArray(decoded && decoded.strings) ? decoded.strings : [],
      images: Array.isArray(tables.images) ? tables.images : [],
      backgroundLayers: Array.isArray(tables.backgroundLayers) ? tables.backgroundLayers : [],
    };
  } catch (_ust1DecodeError) {
    info = null;
  }
  UST1_S2D_INFO_CACHE.set(words, info);
  return info;
}

// Decode the `air_render_image_item_*` descriptor table (stride 12 f32).
function decodeImageItemRows(imageItems) {
  if (!(imageItems instanceof Float32Array) || imageItems.length === 0) return [];
  const words = imageItems;
  const stride = IMAGE_ITEM_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    out[i] = {
      itemIndex: Math.round(words[base]),
      nodeId: Math.round(words[base + 1]),
      role: Math.round(words[base + 2]),
      resourceRow: Math.round(words[base + 3]),
      resourceId: Math.round(words[base + 4]),
      layerIndex: Math.round(words[base + 5]),
      layerCount: Math.round(words[base + 6]),
      objectFit: Math.round(words[base + 7]),
      flags: Math.round(words[base + 8]),
      pseudo: Math.round(words[base + 9]),
    };
  }
  return out;
}

// M388 S2f: decode the `air_render_bg_layer_info_*` descriptor table (stride
// 12 f32): one row per emitted backgroundLayers gradient item in item order.
function decodeBgLayerInfoRows(bgLayerInfo) {
  if (!(bgLayerInfo instanceof Float32Array) || bgLayerInfo.length === 0) return [];
  const words = bgLayerInfo;
  const stride = BG_LAYER_INFO_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    out[i] = {
      itemIndex: Math.round(words[base]),
      nodeId: Math.round(words[base + 1]),
      layerIndex: Math.round(words[base + 2]),
      layerCount: Math.round(words[base + 3]),
      paint: Math.round(words[base + 4]),
      repeat: Math.round(words[base + 5]),
      fallback: Math.round(words[base + 6]),
      tileIndex: Math.round(words[base + 7]),
      tileCount: Math.round(words[base + 8]),
      pseudo: Math.round(words[base + 9]),
      layerType: Math.round(words[base + 10]),
    };
  }
  return out;
}

// M452 GEOM-2: decode and validate the abi-v10 background-layer geometry
// table (stride 24 f32, one row per concrete tile or one summary row per
// layer with `tileCount = 0`). Fail-closed: every integer field, enum code,
// flag bit, rect and the per-layer row grouping (contiguous rows starting at
// `tileIndex = 0` with identical layer metadata, `tileCount` rows for a tile
// layer or exactly one summary row) is validated; any violation throws
// INVALID_OUTPUT_RANGE with `label: 'bgGeometry'`.
function decodeBgGeometryRows(words, rowCount) {
  if (rowCount === 0) return [];
  const expectedWords = rowCount * BG_GEOMETRY_STRIDE_FLOATS;
  if (!(words instanceof Float32Array) || words.length !== expectedWords) {
    throw coreError(
      `render-plan kernel bg-geometry table has ${words instanceof Float32Array ? words.length : 0} f32 word(s), expected ${expectedWords} for ${rowCount} row(s) x ${BG_GEOMETRY_STRIDE_FLOATS}`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'bgGeometry', rowCount, words: words instanceof Float32Array ? words.length : 0 },
    );
  }
  const out = new Array(rowCount);
  let group = null;
  const fail = (row, field, value, extra = {}) => {
    throw coreError(
      `render-plan kernel bg-geometry row ${row} has an invalid ${field} (${String(value)})`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'bgGeometry', row, field, value, ...extra },
    );
  };
  const closeGroup = (row) => {
    if (!group) return;
    const expected = group.tileCount > 0 ? group.tileCount : 1;
    if (group.observed !== expected) {
      throw coreError(
        `render-plan kernel bg-geometry layer group (node ${group.nodeId}, layer ${group.layerIndex}) has ${group.observed} row(s), expected ${expected}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
        { label: 'bgGeometry', row, nodeId: group.nodeId, layerIndex: group.layerIndex, observed: group.observed, expected },
      );
    }
    group = null;
  };
  for (let i = 0, base = 0; i < rowCount; i += 1, base += BG_GEOMETRY_STRIDE_FLOATS) {
    const nodeId = words[base];
    if (!Number.isInteger(nodeId)) fail(i, 'nodeId', nodeId);
    const layerIndex = words[base + 1];
    if (!Number.isInteger(layerIndex)) fail(i, 'layerIndex', layerIndex);
    const layerCount = words[base + 2];
    if (!Number.isInteger(layerCount)) fail(i, 'layerCount', layerCount);
    const tileIndex = words[base + 3];
    if (!Number.isInteger(tileIndex)) fail(i, 'tileIndex', tileIndex);
    const tileCount = words[base + 4];
    if (!Number.isInteger(tileCount)) fail(i, 'tileCount', tileCount);
    const layerKind = words[base + 5];
    if (!Number.isInteger(layerKind)) fail(i, 'layerKind', layerKind);
    const sizeKind = words[base + 6];
    if (!Number.isInteger(sizeKind)) fail(i, 'sizeKind', sizeKind);
    const repeatX = words[base + 7];
    if (!Number.isInteger(repeatX)) fail(i, 'repeatX', repeatX);
    const repeatY = words[base + 8];
    if (!Number.isInteger(repeatY)) fail(i, 'repeatY', repeatY);
    const clip = words[base + 9];
    if (!Number.isInteger(clip)) fail(i, 'clip', clip);
    const origin = words[base + 10];
    if (!Number.isInteger(origin)) fail(i, 'origin', origin);
    const flags = words[base + 11];
    if (!Number.isInteger(flags)) fail(i, 'flags', flags);
    if (layerIndex < 0 || layerCount < 1 || layerIndex >= layerCount) {
      fail(i, 'layerIndex', layerIndex, { layerCount });
    }
    if (tileIndex < 0 || tileCount < 0) fail(i, 'tileCount', tileCount, { tileIndex });
    if (BG_GEOMETRY_LAYER_KIND_BY_CODE[layerKind] === undefined) fail(i, 'layerKind', layerKind);
    if (BG_GEOMETRY_SIZE_KIND_BY_CODE[sizeKind] === undefined) fail(i, 'sizeKind', sizeKind);
    if (BG_GEOMETRY_REPEAT_BY_CODE[repeatX] === undefined) fail(i, 'repeatX', repeatX);
    if (BG_GEOMETRY_REPEAT_BY_CODE[repeatY] === undefined) fail(i, 'repeatY', repeatY);
    if (BG_GEOMETRY_CLIP_BY_CODE[clip] === undefined) fail(i, 'clip', clip);
    if (BG_GEOMETRY_ORIGIN_BY_CODE[origin] === undefined) fail(i, 'origin', origin);
    if ((flags & ~BG_GEOMETRY_FLAG_KNOWN_MASK) !== 0) fail(i, 'flags', flags, { reason: 'unknown-flag-bit' });
    const keepLegacy = (flags & BG_GEOMETRY_FLAG.KEEP_LEGACY) !== 0;
    const empty = (flags & BG_GEOMETRY_FLAG.EMPTY) !== 0;
    const tileBudget = (flags & BG_GEOMETRY_FLAG.TILE_BUDGET) !== 0;
    const clipText = (flags & BG_GEOMETRY_FLAG.CLIP_TEXT) !== 0;
    if (keepLegacy && empty) fail(i, 'flags', flags, { reason: 'keep-legacy-and-empty' });
    if (tileBudget && !keepLegacy) fail(i, 'flags', flags, { reason: 'tile-budget-without-keep-legacy' });
    if (clipText !== (clip === SIDE_V2_BG_CLIP.text)) {
      fail(i, 'flags', flags, { reason: 'clip-text-flag-mismatch', clip });
    }
    if (tileCount === 0) {
      if (tileIndex !== 0) fail(i, 'tileIndex', tileIndex, { tileCount });
      if (!keepLegacy && !empty) fail(i, 'flags', flags, { reason: 'summary-row-without-outcome' });
    } else {
      if (keepLegacy || empty || tileBudget) fail(i, 'flags', flags, { reason: 'tile-row-with-outcome-flag', tileCount });
      if (tileIndex >= tileCount) fail(i, 'tileIndex', tileIndex, { tileCount });
    }
    const t0 = words[base + 12];
    if (!Number.isFinite(t0)) fail(i, 'tileRect[0]', t0);
    const t1 = words[base + 13];
    if (!Number.isFinite(t1)) fail(i, 'tileRect[1]', t1);
    const t2 = words[base + 14];
    if (!Number.isFinite(t2)) fail(i, 'tileRect[2]', t2);
    const t3 = words[base + 15];
    if (!Number.isFinite(t3)) fail(i, 'tileRect[3]', t3);
    const tileRect = [t0, t1, t2, t3];
    const a0 = words[base + 16];
    if (!Number.isFinite(a0)) fail(i, 'areaRect[0]', a0);
    const a1 = words[base + 17];
    if (!Number.isFinite(a1)) fail(i, 'areaRect[1]', a1);
    const a2 = words[base + 18];
    if (!Number.isFinite(a2)) fail(i, 'areaRect[2]', a2);
    const a3 = words[base + 19];
    if (!Number.isFinite(a3)) fail(i, 'areaRect[3]', a3);
    const areaRect = [a0, a1, a2, a3];
    const im0 = words[base + 20];
    if (!Number.isFinite(im0)) fail(i, 'imageRect[0]', im0);
    const im1 = words[base + 21];
    if (!Number.isFinite(im1)) fail(i, 'imageRect[1]', im1);
    const im2 = words[base + 22];
    if (!Number.isFinite(im2)) fail(i, 'imageRect[2]', im2);
    const im3 = words[base + 23];
    if (!Number.isFinite(im3)) fail(i, 'imageRect[3]', im3);
    const imageRect = [im0, im1, im2, im3];
    if (tileCount === 0 && (tileRect[0] !== 0 || tileRect[1] !== 0 || tileRect[2] !== 0 || tileRect[3] !== 0)) {
      fail(i, 'tileRect', tileRect, { reason: 'summary-row-tile-rect-nonzero' });
    }
    if (tileIndex === 0) closeGroup(i);
    if (!group) {
      group = {
        nodeId,
        layerIndex,
        layerCount,
        tileCount,
        layerKind,
        sizeKind,
        repeatX,
        repeatY,
        clip,
        origin,
        flags,
        observed: 0,
      };
    } else {
      if (nodeId !== group.nodeId) fail(i, 'nodeId', nodeId, { expected: group.nodeId, reason: 'layer-group-metadata-mismatch' });
      if (layerIndex !== group.layerIndex) fail(i, 'layerIndex', layerIndex, { expected: group.layerIndex, reason: 'layer-group-metadata-mismatch' });
      if (layerCount !== group.layerCount) fail(i, 'layerCount', layerCount, { expected: group.layerCount, reason: 'layer-group-metadata-mismatch' });
      if (tileCount !== group.tileCount) fail(i, 'tileCount', tileCount, { expected: group.tileCount, reason: 'layer-group-metadata-mismatch' });
      if (layerKind !== group.layerKind) fail(i, 'layerKind', layerKind, { expected: group.layerKind, reason: 'layer-group-metadata-mismatch' });
      if (sizeKind !== group.sizeKind) fail(i, 'sizeKind', sizeKind, { expected: group.sizeKind, reason: 'layer-group-metadata-mismatch' });
      if (repeatX !== group.repeatX) fail(i, 'repeatX', repeatX, { expected: group.repeatX, reason: 'layer-group-metadata-mismatch' });
      if (repeatY !== group.repeatY) fail(i, 'repeatY', repeatY, { expected: group.repeatY, reason: 'layer-group-metadata-mismatch' });
      if (clip !== group.clip) fail(i, 'clip', clip, { expected: group.clip, reason: 'layer-group-metadata-mismatch' });
      if (origin !== group.origin) fail(i, 'origin', origin, { expected: group.origin, reason: 'layer-group-metadata-mismatch' });
      if (flags !== group.flags) fail(i, 'flags', flags, { expected: group.flags, reason: 'layer-group-metadata-mismatch' });
      if (tileIndex !== group.observed) {
        fail(i, 'tileIndex', tileIndex, { expected: group.observed, reason: 'layer-group-tile-index-gap' });
      }
    }
    group.observed += 1;
    out[i] = {
      nodeId,
      layerIndex,
      layerCount,
      tileIndex,
      tileCount,
      layerKind,
      layerKindName: BG_GEOMETRY_LAYER_KIND_BY_CODE[layerKind],
      sizeKind,
      sizeKindName: BG_GEOMETRY_SIZE_KIND_BY_CODE[sizeKind],
      repeatX,
      repeatY,
      repeatXName: BG_GEOMETRY_REPEAT_BY_CODE[repeatX],
      repeatYName: BG_GEOMETRY_REPEAT_BY_CODE[repeatY],
      clip,
      clipName: BG_GEOMETRY_CLIP_BY_CODE[clip],
      origin,
      originName: BG_GEOMETRY_ORIGIN_BY_CODE[origin],
      flags,
      keepLegacy,
      empty,
      tileBudget,
      clipText,
      tileRect,
      areaRect,
      imageRect,
    };
  }
  closeGroup(rowCount);
  return out;
}

function checkStyleSupport({ nodeId, normalized, rawStyle, extras, row, rawLayout, providerLayers, providerPseudoLayers, pseudo = null, descriptorLayers = null, allowResources = false, allowBlend = false, hidden = false, tables = null }) {
  // M268 S2c: `background-clip: text` accepts an explicit `textGradient`
  // object, the word 108 gradient side-table ref, or a backgroundLayers list
  // (word 114) of exactly one gradient layer; multi-layer / url / non-gradient
  // layer lists and undecodable gradient refs fail closed.
  // M315 S2b: pseudo elements fail closed through kernel feature 27 (pseudo
  // flag bit 7) instead of the element descriptor-row path.
  // AD-vis (M346 parity): a visibility-hidden node skips its own paint in both
  // the JS walker and the kernel (`visible = !visibility_hidden`), so the
  // paint-only pre-scan checks below are skipped for hidden nodes. Inherited
  // context channels (shadow word 109 / clipShapes 111 / textExtras 117) stay
  // fail-closed because the kernel resolves them regardless of visibility.
  if (!hidden && !pseudo && normalized.backgroundClip === 'text') {
    const row114 = row && typeof row.length === 'number' ? (row[114] >>> 0) : 0;
    if (row114 !== 0 || (Array.isArray(normalized.backgroundLayers) && normalized.backgroundLayers.length > 0)) {
      if (clipTextSingleGradientLayer(clipTextBackgroundLayersFor(normalized, row, tables)) === null) {
        failText(nodeId, 'background-clip-text-layers');
      }
    }
    const row108 = row && typeof row.length === 'number' ? (row[108] >>> 0) : 0;
    if (clipTextGradientSourceFor(normalized, row, tables) === null
      && ((normalized.gradRef !== null && normalized.gradRef !== undefined) || row108 !== 0)) {
      failText(nodeId, 'background-clip-text-gradient-ref');
    }
  }
  // 1. Residual legacy paint fields with no 128-word row slot (fail closed).
  // M377 S2e: on cores with the abi-v4 blend-row export surface the
  // mix-blend-mode / isolation keywords are validated and staged as blend
  // rows instead (see resolveBlendPairForStaging); without it they keep
  // failing closed here. A hidden element forms no group (JS `groupEmitted`
  // and kernel `group_emitted` both require `visible`), so the legacy blend /
  // isolation representability checks are inert for hidden nodes.
  const legacyExtra = pseudo ? { pseudo } : {};
  if (!allowBlend && !hidden) {
    if (isNonNormalBlendValue(normalized.mixBlendMode)) failLegacyExtras(nodeId, 'mix-blend-mode', normalized.mixBlendMode, legacyExtra);
    const extrasMix = readExtraField(extras, MIX_BLEND_STYLE_KEYS);
    if (isNonNormalBlendValue(extrasMix)) failLegacyExtras(nodeId, 'mix-blend-mode', extrasMix, legacyExtra);
    if (rawStyle && typeof rawStyle === 'object') {
      const rawMix = readExtraField(rawStyle, MIX_BLEND_STYLE_KEYS);
      if (isNonNormalBlendValue(rawMix)) failLegacyExtras(nodeId, 'mix-blend-mode', rawMix, legacyExtra);
    }
    const rawIso = rawStyle && typeof rawStyle === 'object' ? readExtraField(rawStyle, ISOLATION_STYLE_KEYS) : undefined;
    const extrasIso = readExtraField(extras, ISOLATION_STYLE_KEYS);
    if (normalized.isolation === 'isolate'
      || (typeof rawIso === 'string' && rawIso.trim().toLowerCase() === 'isolate')
      || (typeof extrasIso === 'string' && extrasIso.trim().toLowerCase() === 'isolate')) {
      failLegacyExtras(nodeId, 'isolation', 'isolate', legacyExtra);
    }
  }
  // M268 S2c: text decoration / selection / background-clip:text gradient fill
  // are staged as text metadata descriptors (see the staging contract in the
  // module header); only residual legacy paint fields without any kernel slot
  // (outline, native form-control declarations) keep failing closed here.
  if (!hidden) {
    if (hasOutlineDeclaration(rawStyle) || hasOutlineDeclaration(extras)) {
      failLegacyExtras(nodeId, 'outline', 'outline', legacyExtra);
    }
    // M296 S2i-0: native form-control primitives (M873) have no row channel or
    // production style carrier; any staged declaration fails closed instead of
    // being silently dropped.
    if (hasFormControlDeclaration(rawStyle) || hasFormControlDeclaration(extras)) {
      failLegacyExtras(nodeId, 'formControl', 'formControl', legacyExtra);
    }
  }

  // 2. Legacy paint channels present in the JS-oracle normalized style but
  //    absent from the staged row would be silently dropped by the kernel.
  //    Paint-only channels (transform 110 / gradient 108 / backgroundLayers
  //    114 / filters 112 / backdrop 113) are skipped for hidden nodes: the
  //    kernel resolves none of them when hidden (`if visible`), and the JS
  //    walker skips `paintBoxSurface`. Shadow (109) and textExtras (117) stay
  //    fail-closed because they inherit into children regardless.
  const rowRef = (word) => (row && typeof row.length === 'number' ? row[word] >>> 0 : 0);
  if (!hidden) {
    const transformDeclared = normalized.transformRef !== null
      || normalized.transformOrigin !== null
      || (normalized.transform !== null && normalized.transform !== undefined);
    if (transformDeclared && rowRef(110) === 0) failStyle(nodeId, 'transform-not-in-row', pseudo ? { pseudo } : undefined);
    if (normalized.gradRef !== null && rowRef(108) === 0) failStyle(nodeId, 'gradient-not-in-row', pseudo ? { pseudo } : undefined);
    if (pseudo && Array.isArray(providerPseudoLayers) && providerPseudoLayers.length > 0 && rowRef(114) === 0) {
      failStyle(nodeId, 'background-layers-not-in-row', { source: 'pseudo-provider', pseudo, layerCount: providerPseudoLayers.length });
    }
    if (pseudo && Array.isArray(descriptorLayers) && descriptorLayers.length > 0 && rowRef(114) === 0) {
      failStyle(nodeId, 'background-layers-not-in-row', { source: 'pseudo-descriptor', pseudo, layerCount: descriptorLayers.length });
    }
    if (normalized.backgroundLayers !== null && normalized.backgroundLayers !== undefined && rowRef(114) === 0) {
      failStyle(nodeId, 'background-layers-not-in-row', pseudo ? { pseudo } : undefined);
    }
    if (Array.isArray(providerLayers) && providerLayers.length > 0 && rowRef(114) === 0) {
      failStyle(nodeId, 'background-layers-not-in-row', { source: 'provider', layerCount: providerLayers.length });
    }
    if (Array.isArray(normalized.filter) && normalized.filter.length > 0 && rowRef(112) === 0) {
      failStyle(nodeId, 'filter-not-in-row', pseudo ? { pseudo } : undefined);
    }
    if (Array.isArray(normalized.backdropFilter) && normalized.backdropFilter.length > 0 && rowRef(113) === 0) {
      failStyle(nodeId, 'backdrop-filter-not-in-row', pseudo ? { pseudo } : undefined);
    }
    if (finiteOr(normalized.backdropBlur, 0) > 0 && rowRef(113) === 0) {
      failStyle(nodeId, 'backdrop-blur-not-in-row', pseudo ? { pseudo } : undefined);
    }
  }
  const shadowDeclared = normalized.shadowRef !== null
    || (Array.isArray(normalized.textShadowRef) && normalized.textShadowRef.length > 0);
  if (shadowDeclared && rowRef(109) === 0) failStyle(nodeId, 'shadow-not-in-row', pseudo ? { pseudo } : undefined);
  const textExtrasDeclared = (normalized.textStroke !== null && normalized.textStroke !== undefined)
    || (normalized.textFillColor !== null && normalized.textFillColor !== undefined);
  if (pseudo) {
    // Pseudo content text fill is only consumed by the JS pseudo path under
    // `background-clip: text`; without it a fill-only textExtras row is
    // neutralized at staging time and only declared stroke / consumed fill
    // require the side-table ref.
    const clipText = normalized.backgroundClip === 'text';
    const strokeDeclared = normalized.textStroke !== null && normalized.textStroke !== undefined;
    const fillDeclared = normalized.textFillColor !== null && normalized.textFillColor !== undefined;
    if (strokeDeclared && rowRef(117) === 0) {
      failStyle(nodeId, 'text-extras-not-in-row', { pseudo, source: 'stroke' });
    }
    if (fillDeclared && clipText && rowRef(117) === 0) {
      failStyle(nodeId, 'text-extras-not-in-row', { pseudo, source: 'fill' });
    }
  } else if (textExtrasDeclared && rowRef(117) === 0) failStyle(nodeId, 'text-extras-not-in-row', pseudo ? { pseudo } : undefined);
  if (!allowResources) {
    if (!hidden && normalized.bgImageResId !== null && normalized.bgImageResId !== undefined) {
      failResource(nodeId, 'background-image');
    }
  } else {
    // abi-v5 cores consume the word-119 `images` row only; a residual legacy
    // record-slot image ref with no row would be silently dropped by the
    // kernel while the JS oracle still resolves it through `sideTables`.
    // Hidden nodes resolve no images row in the kernel (`if visible`).
    const bgImageRef = normalized.bgImageResId;
    const legacyImageRef = bgImageRef !== null && bgImageRef !== undefined
      && !(typeof bgImageRef === 'number' && Number.isFinite(bgImageRef) && (bgImageRef >>> 0) === 0);
    if (!hidden && legacyImageRef && rowRef(119) === 0) {
      failStyle(nodeId, 'background-image-not-in-row', pseudo ? { pseudo } : undefined);
    }
  }
}

function checkNodeResources(node, nodeId, svgResolver) {
  const tagRaw = safeGet(node, 'tagName');
  const tag = typeof tagRaw === 'string' ? tagRaw.toUpperCase() : '';
  if (tag === 'IMG') failResource(nodeId, 'img');
  if (tag === 'SVG') failResource(nodeId, 'svg');
  if (typeof svgResolver === 'function') {
    let resolved = null;
    try {
      resolved = svgResolver(node);
    } catch (_svgResolverError) {
      resolved = null;
    }
    if (present(resolved)) failResource(nodeId, 'svg-resource');
  }
}

function rawRunList(raw) {
  if (!raw || typeof raw === 'string') return [];
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw.every((entry) => entry && typeof entry === 'object'
      && (entry.rect !== undefined || entry.x !== undefined || entry.uvs !== undefined || entry.glyphUvs !== undefined || entry.u0 !== undefined))) {
      return [{ glyphs: raw }];
    }
    return raw;
  }
  if (typeof raw === 'object') {
    if (Array.isArray(raw.runs)) return raw.runs;
    if (Array.isArray(raw.lines)) return raw.lines;
    return [raw];
  }
  return [];
}

function rawGlyphList(run) {
  if (!run || typeof run !== 'object') return [];
  if (Array.isArray(run.glyphs)) return run.glyphs;
  if (Array.isArray(run.lines)) {
    const out = [];
    for (const line of run.lines) {
      if (line && Array.isArray(line.glyphs)) {
        for (const glyph of line.glyphs) out.push(glyph);
      }
    }
    return out;
  }
  return [];
}

function checkRawRunFields(raw, nodeId) {
  const runs = rawRunList(raw);
  for (const run of runs) {
    if (!run || typeof run !== 'object') continue;
    if (hasShadowDeclaration(safeGet(run, 'textShadow')) || hasShadowDeclaration(safeGet(run, 'textShadows'))) {
      failText(nodeId, 'run-text-shadow');
    }
    if (present(safeGet(run, 'textFillColor'))) failText(nodeId, 'run-text-fill');
    if (present(safeGet(run, 'textStroke'))) failText(nodeId, 'run-text-stroke');
    if (present(safeGet(run, 'textGradient'))) failText(nodeId, 'text-gradient');
    for (const glyph of rawGlyphList(run)) {
      if (!glyph || typeof glyph !== 'object') continue;
      if (hasShadowDeclaration(safeGet(glyph, 'textShadow')) || hasShadowDeclaration(safeGet(glyph, 'textShadows'))) {
        failText(nodeId, 'glyph-text-shadow');
      }
      if (present(safeGet(glyph, 'textFillColor'))) failText(nodeId, 'glyph-text-fill');
      if (hasDecorationDeclaration(safeGet(glyph, 'textDecoration'))
        || hasDecorationDeclaration(safeGet(glyph, 'text-decoration'))) {
        failText(nodeId, 'glyph-text-decoration');
      }
      if (present(safeGet(glyph, 'textGradient'))) failText(nodeId, 'glyph-text-gradient');
    }
  }
}

function checkNormalizedRuns(runs, nodeId) {
  for (const run of runs) {
    if (run.textFillColor !== null && run.textFillColor !== undefined) failText(nodeId, 'run-text-fill');
    if (run.textStroke !== null && run.textStroke !== undefined) failText(nodeId, 'run-text-stroke');
    for (const glyph of run.glyphs) {
      if (glyph.textFillColor !== null && glyph.textFillColor !== undefined) failText(nodeId, 'glyph-text-fill');
      if (glyph.textDecoration !== undefined && glyph.textDecoration !== null) failText(nodeId, 'glyph-text-decoration');
    }
  }
}

function finiteTextureRef(value) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const EMPTY_RUN_META = Object.freeze({});
const DEFAULT_GLYPH_UVS = Object.freeze([0, 0, 1, 1]);

// Grow a module-internal staging buffer. Staging buffers are created per
// `preparePlanInput` call (never module-level), so concurrent/reentrant builds
// never share mutable state.
function ensureU32Capacity(buffer, needed) {
  if (needed <= buffer.length) return buffer;
  let cap = buffer.length === 0 ? 256 : buffer.length;
  while (cap < needed) cap *= 2;
  const next = new Uint32Array(cap);
  next.set(buffer);
  return next;
}

function stageTextRuns({ runs, nodeId, runStage, glyphStage, runsInfo, runMeta, nodeMetaInfo }) {
  let firstRunRow = 0xffffffff;
  const baseRunRow = runStage.count;
  let rw = runStage.words;
  let rc = runStage.count;
  let gw = glyphStage.words;
  let gc = glyphStage.count;
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    const meta = (runMeta && runMeta[i]) || EMPTY_RUN_META;
    const selectedFlags = Array.isArray(meta.selectedFlags) ? meta.selectedFlags : null;
    const glyphStart = gc;
    const glyphs = run.glyphs;
    for (let gi = 0; gi < glyphs.length; gi += 1) {
      const glyph = glyphs[gi];
      const gb = gc * GLYPH_STRIDE_U32;
      if (gb + GLYPH_STRIDE_U32 > gw.length) gw = ensureU32Capacity(gw, gb + GLYPH_STRIDE_U32);
      const r = glyph.rect;
      gw[gb] = f32Bits(r.x);
      gw[gb + 1] = f32Bits(r.y);
      gw[gb + 2] = f32Bits(r.w);
      gw[gb + 3] = f32Bits(r.h);
      const uvs = Array.isArray(glyph.uvs) && glyph.uvs.length >= 4 ? glyph.uvs : DEFAULT_GLYPH_UVS;
      gw[gb + 4] = f32Bits(uvs[0]);
      gw[gb + 5] = f32Bits(uvs[1]);
      gw[gb + 6] = f32Bits(uvs[2]);
      gw[gb + 7] = f32Bits(uvs[3]);
      const glyphColor = glyph.color;
      const hasGlyphColor = Array.isArray(glyphColor) && glyphColor.length >= 4;
      if (hasGlyphColor) {
        gw[gb + 8] = f32Bits(glyphColor[0]);
        gw[gb + 9] = f32Bits(glyphColor[1]);
        gw[gb + 10] = f32Bits(glyphColor[2]);
        gw[gb + 11] = f32Bits(glyphColor[3]);
      } else {
        gw[gb + 8] = 0;
        gw[gb + 9] = 0;
        gw[gb + 10] = 0;
        gw[gb + 11] = 0;
      }
      const glyphTex = finiteTextureRef(glyph.textureRef);
      const hasGlyphTex = glyphTex !== null;
      const selected = selectedFlags !== null && selectedFlags[gi] === true;
      gw[gb + 12] = ((hasGlyphColor ? 1 : 0) | (hasGlyphTex ? 2 : 0) | (selected ? 4 : 0)) >>> 0;
      gw[gb + 13] = f32Bits(hasGlyphTex ? glyphTex : 0);
      const stroke = glyph.textStroke;
      if (stroke && Array.isArray(stroke.color) && stroke.color.length >= 4) {
        gw[gb + 14] = f32Bits(finiteOr(stroke.width, 0));
        gw[gb + 15] = f32Bits(stroke.color[0]);
        gw[gb + 16] = f32Bits(stroke.color[1]);
        gw[gb + 17] = f32Bits(stroke.color[2]);
        gw[gb + 18] = f32Bits(stroke.color[3]);
      } else {
        gw[gb + 14] = 0;
        gw[gb + 15] = 0;
        gw[gb + 16] = 0;
        gw[gb + 17] = 0;
        gw[gb + 18] = 0;
      }
      gw[gb + 19] = 0;
      gc += 1;
    }
    const glyphCount = gc - glyphStart;
    const rb = rc * RUN_STRIDE_U32;
    if (rb + RUN_STRIDE_U32 > rw.length) rw = ensureU32Capacity(rw, rb + RUN_STRIDE_U32);
    const rr = run.rect;
    rw[rb] = f32Bits(rr.x);
    rw[rb + 1] = f32Bits(rr.y);
    rw[rb + 2] = f32Bits(rr.w);
    rw[rb + 3] = f32Bits(rr.h);
    rw[rb + 4] = glyphStart >>> 0;
    rw[rb + 5] = glyphCount >>> 0;
    const runColor = run.color;
    const hasRunColor = Array.isArray(runColor) && runColor.length >= 4;
    const runTex = finiteTextureRef(run.textureRef);
    const hasRunTex = runTex !== null;
    rw[rb + 6] = ((hasRunColor ? 1 : 0) | (hasRunTex ? 2 : 0) | 4) >>> 0;
    if (hasRunColor) {
      rw[rb + 7] = f32Bits(runColor[0]);
      rw[rb + 8] = f32Bits(runColor[1]);
      rw[rb + 9] = f32Bits(runColor[2]);
      rw[rb + 10] = f32Bits(runColor[3]);
    } else {
      rw[rb + 7] = 0;
      rw[rb + 8] = 0;
      rw[rb + 9] = 0;
      rw[rb + 10] = 0;
    }
    rw[rb + 11] = f32Bits(hasRunTex ? runTex : 0);
    rw[rb + 12] = i < runs.length - 1 ? (baseRunRow + i + 1) >>> 0 : 0xffffffff;
    rw[rb + 13] = (meta.decorationRef ?? 0) >>> 0;
    rw[rb + 14] = (meta.ellipsisRef ?? 0) >>> 0;
    rw[rb + 15] = 0;
    rc += 1;
    if (glyphCount > 0) {
      runsInfo.push({
        nodeId,
        text: run.text,
        rect: { x: rr.x, y: rr.y, w: rr.w, h: rr.h },
        glyphCount,
        meta: meta.info || null,
        nodeMeta: nodeMetaInfo || null,
        pseudoCode: meta.pseudoCode || 0,
        pseudo: meta.pseudo || null,
      });
    }
    if (i === 0) firstRunRow = baseRunRow;
  }
  runStage.words = rw;
  runStage.count = rc;
  glyphStage.words = gw;
  glyphStage.count = gc;
  return firstRunRow;
}

// ---------------------------------------------------------------------------
// M268 S2c text metadata staging helpers
// ---------------------------------------------------------------------------

const TEXT_DECORATION_LINES_LIST = TEXT_DECORATION_MODES.LINES;
const TEXT_DECORATION_STYLES_LIST = TEXT_DECORATION_MODES.STYLES;
const DECO_LINE_CODE_BY_NAME = Object.freeze({ underline: 1, overline: 2, 'line-through': 3 });
const DECO_STYLE_CODE_BY_NAME = Object.freeze({ solid: 0, double: 1, dotted: 2, dashed: 3, wavy: 4 });
const DECO_LINE_NAME_BY_CODE = Object.freeze({ 1: 'underline', 2: 'overline', 3: 'line-through' });
const DECO_STYLE_NAME_BY_CODE = Object.freeze({ 0: 'solid', 1: 'double', 2: 'dotted', 3: 'dashed', 4: 'wavy' });
const DEFAULT_SELECTION_BACKGROUND = Object.freeze([0.2, 0.45, 0.85, 0.45]);

function clamp01Number(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function stageColor4(value) {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length < 3) return null;
    const r = Number(value[0]);
    const g = Number(value[1]);
    const b = Number(value[2]);
    const a = value.length >= 4 ? Number(value[3]) : 1;
    if (![r, g, b, a].every(Number.isFinite)) return null;
    return [clamp01Number(r), clamp01Number(g), clamp01Number(b), clamp01Number(a)];
  }
  if (value && typeof value === 'object') {
    const r = value.r !== undefined ? value.r : value.R;
    const g = value.g !== undefined ? value.g : value.G;
    const b = value.b !== undefined ? value.b : value.B;
    const a = value.a !== undefined ? value.a : (value.A !== undefined ? value.A : (value.alpha !== undefined ? value.alpha : 1));
    if (![r, g, b, a].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    return [clamp01Number(r), clamp01Number(g), clamp01Number(b), clamp01Number(a)];
  }
  return null;
}

function emptyMetaRow(kind) {
  const row = new Uint32Array(TEXT_META_STRIDE_U32);
  row[0] = (TEXT_META_MAGIC | kind) >>> 0;
  return row;
}

function cloneSelectionRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const backgroundColor = record.backgroundColor !== undefined && record.backgroundColor !== null
    ? stageColor4(record.backgroundColor)
    : null;
  const color = record.color !== undefined && record.color !== null ? stageColor4(record.color) : null;
  if (!backgroundColor && !color) return null;
  return { backgroundColor, color };
}

function buildSelectionRow(record) {
  const row = emptyMetaRow(TEXT_META_KIND.SELECTION);
  let flags = 0;
  const bg = record && record.backgroundColor ? stageColor4(record.backgroundColor) : null;
  const fg = record && record.color ? stageColor4(record.color) : null;
  if (bg) flags |= 1;
  if (fg) flags |= 2;
  row[1] = flags >>> 0;
  if (bg) for (let i = 0; i < 4; i += 1) row[2 + i] = f32Bits(bg[i]);
  if (fg) for (let i = 0; i < 4; i += 1) row[6 + i] = f32Bits(fg[i]);
  return row;
}

function resolveDecorationMeta(record, baseColor) {
  if (!record || typeof record !== 'object' || !Array.isArray(record.lines) || record.lines.length === 0) return null;
  const color = record.color !== null && record.color !== undefined
    ? stageColor4(record.color)
    : (baseColor !== null && baseColor !== undefined ? stageColor4(baseColor) : null);
  const thickness = typeof record.thickness === 'number' && Number.isFinite(record.thickness) && record.thickness > 0
    ? record.thickness
    : null;
  const offset = typeof record.offset === 'number' && Number.isFinite(record.offset) ? record.offset : null;
  const style = typeof record.style === 'string' ? record.style : 'solid';
  return {
    record: { lines: record.lines.slice(), style, thickness, offset },
    color,
  };
}

function decorationLineStyleCodes(meta) {
  let lineCode = 0;
  let styleCode = 0;
  for (const line of meta.record.lines || []) {
    const code = DECO_LINE_CODE_BY_NAME[line];
    if (code) {
      lineCode = code;
      break;
    }
  }
  styleCode = DECO_STYLE_CODE_BY_NAME[meta.record.style] !== undefined ? DECO_STYLE_CODE_BY_NAME[meta.record.style] : 0;
  return { lineCode, styleCode };
}

function buildDecorationRow(meta) {
  const row = emptyMetaRow(TEXT_META_KIND.DECORATION);
  let lines = 0;
  for (const line of meta.record.lines || []) {
    const bit = TEXT_DECORATION_LINES_LIST.indexOf(line);
    if (bit >= 0) lines |= 1 << bit;
  }
  const styleName = TEXT_DECORATION_STYLES_LIST.includes(meta.record.style) ? meta.record.style : 'solid';
  const styleCode = DECO_STYLE_CODE_BY_NAME[styleName];
  let flags = (lines & 0xF) | ((styleCode & 0x7) << 4);
  if (meta.record.thickness !== null && meta.record.thickness !== undefined) flags |= 1 << 7;
  if (meta.record.offset !== null && meta.record.offset !== undefined) flags |= 1 << 8;
  const color = meta.color ? stageColor4(meta.color) : null;
  if (color) flags |= 1 << 9;
  row[1] = flags >>> 0;
  if (meta.record.thickness !== null && meta.record.thickness !== undefined) row[2] = f32Bits(meta.record.thickness);
  if (meta.record.offset !== null && meta.record.offset !== undefined) row[3] = f32Bits(meta.record.offset);
  if (color) for (let i = 0; i < 4; i += 1) row[4 + i] = f32Bits(color[i]);
  return row;
}

function buildTextPaintRow({ selectionRef = 0, gradientRef = 0 }) {
  const row = emptyMetaRow(TEXT_META_KIND.TEXT_PAINT);
  let flags = 0;
  if (selectionRef) flags |= 1;
  if (gradientRef) flags |= 2;
  row[1] = flags >>> 0;
  row[2] = selectionRef >>> 0;
  row[3] = gradientRef >>> 0;
  return row;
}

function resolveGradientStopOffsetsAdapter(entries) {
  const n = entries.length;
  if (n === 0) return [];
  const pos = entries.map((entry) => (typeof entry.offset === 'number' && Number.isFinite(entry.offset) ? entry.offset : null));
  if (n >= 2) {
    if (pos[0] === null) pos[0] = 0;
    if (pos[n - 1] === null) pos[n - 1] = 1;
  } else if (pos[0] === null) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i += 1) {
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
    if (end >= n || start < 0) break;
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k += 1) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = 0;
  const out = [];
  for (let k = 0; k < n; k += 1) {
    let offset = clamp01Number(pos[k] === null ? 0 : pos[k]);
    if (offset < prev) offset = prev;
    prev = offset;
    out.push(offset);
  }
  return out;
}

function fillRepeatingStopPositionsAdapter(entries) {
  const n = entries.length;
  if (n === 0) return [];
  const pos = entries.map((entry) => (typeof entry.offset === 'number' && Number.isFinite(entry.offset) ? entry.offset : null));
  if (n >= 2) {
    if (pos[0] === null) pos[0] = 0;
    if (pos[n - 1] === null) pos[n - 1] = 1;
  } else if (pos[0] === null) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i += 1) {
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
      for (let k = i; k < n; k += 1) pos[k] = fallback;
      break;
    }
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k += 1) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = null;
  for (let k = 0; k < n; k += 1) {
    let v = pos[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) v = prev === null ? 0 : prev;
    if (prev !== null && v < prev) v = prev;
    pos[k] = v;
    prev = v;
  }
  return pos;
}

function optionalFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readStopOffsetAdapter(stop) {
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

function parseRadialLengthAdapter(token) {
  if (typeof token !== 'string') return null;
  const t = token.trim().toLowerCase();
  if (!t) return null;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return { value, percent: match[2] === '%' };
}

function radialAxisOffsetAdapter(edge, offsetPx, size) {
  if (edge === 'right' || edge === 'bottom') return size / 2 - offsetPx;
  return offsetPx - size / 2;
}

function parseRadialPositionAdapter(parts, w, h) {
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
    const spec = parseRadialLengthAdapter(parts[edgeIndex + 1]);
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
    const spec = parseRadialLengthAdapter(token);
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
    cx = radialAxisOffsetAdapter(horizontal.edge, offsetPx, w);
  }
  if (vertical) {
    const offsetPx = vertical.percent ? (vertical.value / 100) * h : vertical.value;
    cy = radialAxisOffsetAdapter(vertical.edge, offsetPx, h);
  }
  return { cx, cy };
}

// Mirror of the retired JS `radialGeometryOf` (retired render-plan.mjs monolith): descriptor grammar
// (`circle|ellipse|closest-side|farthest-side|closest-corner|farthest-corner`
// + `<size>`s + `at <position>`) and explicit radius/rx/ry/center fields.
function radialGeometryOfAdapter(gradient, w, h) {
  const ww = Math.max(0, optionalFiniteNumber(w) === null ? 0 : w);
  const hh = Math.max(0, optionalFiniteNumber(h) === null ? 0 : h);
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
        const spec = parseRadialLengthAdapter(tok);
        if (spec) sizes.push(spec);
      }
    }
    if (sizes.length === 1) {
      const only = sizes[0];
      if (only.percent) {
        descriptorRx = (only.value / 100) * ww;
        descriptorRy = (only.value / 100) * hh;
      } else {
        descriptorRx = only.value;
        descriptorRy = only.value;
      }
    } else if (sizes.length >= 2) {
      const rxSpec = sizes[0];
      const rySpec = sizes[1];
      descriptorRx = rxSpec.percent ? (rxSpec.value / 100) * ww : rxSpec.value;
      descriptorRy = rySpec.percent ? (rySpec.value / 100) * hh : rySpec.value;
    }
    if (positionPart) {
      const position = parseRadialPositionAdapter(positionPart.split(/\s+/).filter(Boolean), ww, hh);
      if (centerX === null || centerX === undefined) centerX = position.cx;
      if (centerY === null || centerY === undefined) centerY = position.cy;
    }
  }
  const cx = centerX !== null && centerX !== undefined ? (optionalFiniteNumber(centerX) === null ? 0 : centerX) : 0;
  const cy = centerY !== null && centerY !== undefined ? (optionalFiniteNumber(centerY) === null ? 0 : centerY) : 0;
  const dxLeft = Math.max(0, ww / 2 + cx);
  const dxRight = Math.max(0, ww / 2 - cx);
  const dyTop = Math.max(0, hh / 2 + cy);
  const dyBottom = Math.max(0, hh / 2 - cy);
  let rx = gradient.rx;
  let ry = gradient.ry;
  if ((rx === null || rx === undefined) && (ry === null || ry === undefined)
    && gradient.radius !== null && gradient.radius !== undefined) {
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
        const corners = [
          Math.hypot(dxLeft, dyTop), Math.hypot(dxLeft, dyBottom),
          Math.hypot(dxRight, dyTop), Math.hypot(dxRight, dyBottom),
        ];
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
    rx: Math.max(optionalFiniteNumber(rx) === null ? 0 : rx, 0.0001),
    ry: Math.max(optionalFiniteNumber(ry) === null ? 0 : ry, 0.0001),
    cx,
    cy,
  };
}

function buildTextGradient(rawGradient, frame, nodeId) {
  if (!rawGradient || typeof rawGradient !== 'object') return null;
  const kindRaw = rawGradient.kind !== undefined ? rawGradient.kind
    : (rawGradient.type !== undefined ? rawGradient.type : rawGradient.gradientType);
  const kind = kindRaw === 'radial' ? 'radial' : 'linear';
  const stopsRaw = Array.isArray(rawGradient.stops) ? rawGradient.stops : [];
  if (stopsRaw.length === 0) return null;
  const entries = [];
  for (const stop of stopsRaw) {
    let offset = null;
    let colorRaw = null;
    if (Array.isArray(stop) && stop.length >= 2) {
      const rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
      offset = Number.isFinite(rawOffset) ? rawOffset : null;
      colorRaw = stop[1];
    } else if (stop && typeof stop === 'object') {
      offset = readStopOffsetAdapter(stop);
      colorRaw = stop.color;
      if (stop.length && typeof stop.length === 'object') failText(nodeId, 'text-gradient-stop-length');
    } else {
      continue;
    }
    entries.push({ offset, color: stageColor4(colorRaw) || [0, 0, 0, 1] });
  }
  if (entries.length === 0) return null;
  if (entries.length > TEXT_GRADIENT_MAX_STOPS) failText(nodeId, 'text-gradient-stops', { stops: entries.length });
  const rawAngle = rawGradient.angle !== null ? rawGradient.angle : rawGradient.angleDeg;
  let angle = optionalFiniteNumber(rawAngle);
  if (angle === null) angle = optionalFiniteNumber(rawGradient.angleDeg);
  if (angle === null) {
    if (rawGradient.direction !== undefined || rawGradient.from !== undefined) {
      failText(nodeId, 'text-gradient-direction');
    }
    angle = 180;
  }
  const descriptor = typeof rawGradient.descriptor === 'string' ? rawGradient.descriptor : null;
  const rawRadius = optionalFiniteNumber(rawGradient.radius);
  const radius = rawRadius !== null && rawRadius > 0 ? rawRadius : null;
  const rxRaw = optionalFiniteNumber(rawGradient.rx);
  const ryRaw = optionalFiniteNumber(rawGradient.ry);
  const centerXRaw = optionalFiniteNumber(rawGradient.centerX !== undefined ? rawGradient.centerX : rawGradient.cx);
  const centerYRaw = optionalFiniteNumber(rawGradient.centerY !== undefined ? rawGradient.centerY : rawGradient.cy);
  const repeating = rawGradient.repeating === true;
  const offsets = repeating
    ? fillRepeatingStopPositionsAdapter(entries)
    : resolveGradientStopOffsetsAdapter(entries);
  const stops = entries.map((entry, i) => ({ offset: offsets[i], color: entry.color.slice() }));
  // The kernel descriptor carries resolved radial geometry (rx/ry/cx/cy) so
  // the kernel radial_geometry_of reproduces JS radialGeometryOf(descriptor).
  let stageRadius = radius;
  let stageRx = rxRaw;
  let stageRy = ryRaw;
  let stageCx = centerXRaw;
  let stageCy = centerYRaw;
  if (kind === 'radial') {
    const geom = radialGeometryOfAdapter({
      descriptor,
      centerX: centerXRaw,
      centerY: centerYRaw,
      rx: rxRaw,
      ry: ryRaw,
      radius,
    }, frame[2], frame[3]);
    stageRadius = null;
    stageRx = geom.rx;
    stageRy = geom.ry;
    stageCx = geom.cx;
    stageCy = geom.cy;
  }
  const row = emptyMetaRow(TEXT_META_KIND.TEXT_GRADIENT);
  row[1] = ((repeating ? 1 : 0) | (kind === 'radial' ? 2 : 0)) >>> 0;
  row[2] = f32Bits(angle);
  row[3] = stageRadius === null ? f32Bits(NaN) : f32Bits(stageRadius);
  row[4] = stageRx === null ? f32Bits(NaN) : f32Bits(stageRx);
  row[5] = stageRy === null ? f32Bits(NaN) : f32Bits(stageRy);
  row[6] = stageCx === null ? f32Bits(NaN) : f32Bits(stageCx);
  row[7] = stageCy === null ? f32Bits(NaN) : f32Bits(stageCy);
  for (let i = 0; i < 4; i += 1) row[8 + i] = f32Bits(frame[i]);
  row[12] = stops.length >>> 0;
  row[13] = 0;
  for (let i = 0; i < stops.length; i += 1) {
    const base = 14 + i * 5;
    row[base] = f32Bits(stops[i].offset);
    for (let k = 0; k < 4; k += 1) row[base + 1 + k] = f32Bits(stops[i].color[k]);
  }
  const normalized = {
    kind,
    stops,
    angle,
    descriptor,
    radius,
    rx: rxRaw,
    ry: ryRaw,
    centerX: centerXRaw,
    centerY: centerYRaw,
    repeating,
  };
  return { row, normalized, frame: frame.slice() };
}

function glyphCodePointOfAdapter(glyph) {
  if (!glyph) return undefined;
  if (glyph.codePoint !== undefined && glyph.codePoint !== null) return glyph.codePoint;
  if (typeof glyph.char === 'string' && glyph.char.length > 0) return glyph.char.codePointAt(0);
  return undefined;
}

function glyphUvsValidAdapter(glyph) {
  return Boolean(glyph) && Array.isArray(glyph.uvs) && glyph.uvs.length === 4
    && glyph.uvs.every((v) => typeof v === 'number' && Number.isFinite(v));
}

function glyphTextureRefAdapter(glyph) {
  if (!glyph) return null;
  const value = glyph.textureRef;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeEllipsisStroke(stroke) {
  if (!stroke || typeof stroke !== 'object') return null;
  const width = Number(stroke.width);
  const color = stageColor4(stroke.color);
  if (!(Number.isFinite(width) && width > 0) || !color || !(color[3] > 0)) return null;
  return { width, color };
}

function probeEllipsisGlyphAdapter(provider, providerCtx, layoutRect) {
  if (typeof provider !== 'function') return null;
  try {
    const synthetic = {
      nodeId: -123456789,
      nodeType: 3,
      tagName: '#TEXT',
      textContent: '\u2026\u2026',
      childNodes: [],
    };
    const probeCtx = { ...providerCtx, node: synthetic };
    const raw = provider(synthetic, probeCtx);
    if (raw === null || raw === undefined) return null;
    const probeRuns = normalizeTextRuns(synthetic, raw, layoutRect);
    const glyphs = [];
    for (const probeRun of probeRuns) {
      if (probeRun && Array.isArray(probeRun.glyphs)) {
        for (const glyph of probeRun.glyphs) glyphs.push(glyph);
      }
    }
    if (glyphs.length < 2) return null;
    const first = glyphs[0];
    const second = glyphs[1];
    const advance = second.rect.x - first.rect.x;
    if (glyphCodePointOfAdapter(first) !== 0x2026) return null;
    if (!glyphUvsValidAdapter(first)) return null;
    const page = glyphTextureRefAdapter(first);
    if (page === null) return null;
    if (!(Number.isFinite(advance) && advance > 0) || !(first.rect.w > 0 && first.rect.h > 0)) return null;
    const originX = layoutRect && Number.isFinite(layoutRect.x) ? layoutRect.x : 0;
    const originY = layoutRect && Number.isFinite(layoutRect.y) ? layoutRect.y : 0;
    return {
      uvs: first.uvs.slice(),
      textureRef: page,
      color: first.color ? stageColor4(first.color) : null,
      fill: first.textFillColor ? stageColor4(first.textFillColor) : null,
      stroke: first.textStroke ? normalizeEllipsisStroke(first.textStroke) : null,
      yRel: first.rect.y - originY,
      w: first.rect.w,
      h: first.rect.h,
      advance,
    };
  } catch (_probeError) {
    return null;
  }
}

function buildEllipsisRow({ rightEdge, advance, already, yRel, w, h, uvs, textureRef, color, stroke, fill, pinned }) {
  const row = emptyMetaRow(TEXT_META_KIND.ELLIPSIS);
  let flags = 0;
  if (color) flags |= 1;
  if (stroke) flags |= 2;
  if (yRel !== null && yRel !== undefined) flags |= 4;
  if (fill) flags |= 8;
  if (already) flags |= 16;
  row[1] = flags >>> 0;
  row[2] = f32Bits(rightEdge);
  const validAdvance = typeof advance === 'number' && Number.isFinite(advance) && advance > 0;
  row[3] = validAdvance ? f32Bits(advance) : f32Bits(NaN);
  if (yRel !== null && yRel !== undefined) row[4] = f32Bits(yRel);
  row[5] = f32Bits(w);
  row[6] = f32Bits(h);
  for (let i = 0; i < 4; i += 1) row[7 + i] = f32Bits(uvs[i]);
  row[11] = f32Bits(textureRef);
  if (color) for (let i = 0; i < 4; i += 1) row[12 + i] = f32Bits(color[i]);
  if (stroke) {
    row[16] = f32Bits(stroke.width);
    for (let i = 0; i < 4; i += 1) row[17 + i] = f32Bits(stroke.color[i]);
  }
  if (fill) for (let i = 0; i < 4; i += 1) row[21 + i] = f32Bits(fill[i]);
  row[25] = pinned === null || pinned === undefined ? 0xffffffff : (pinned >>> 0);
  return row;
}

function resolveEllipsisDescriptorForRun(run, { edge, getProbe, ellipsisText }) {
  const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : [];
  if (glyphs.length === 0 || !Number.isFinite(edge)) return null;
  const EPS = 0.01;
  const len = glyphs.length;
  const anchor = glyphs[0].rect.x;
  const penOriginX = run.rect && Number.isFinite(run.rect.x) ? run.rect.x : anchor;
  const penOriginY = run.rect && Number.isFinite(run.rect.y) ? run.rect.y : glyphs[0].rect.y;
  const penRight = (count) => {
    if (count <= 0) return 0;
    if (count < len) return glyphs[count].rect.x - anchor;
    const last = glyphs[len - 1];
    return last.rect.x + last.rect.w - anchor;
  };
  const probeOrNull = () => (typeof getProbe === 'function' ? getProbe() : null);
  const lastIsEllipsis = glyphCodePointOfAdapter(glyphs[len - 1]) === 0x2026;
  // JS resolveEllipsisGlyph scan: backwards for any U+2026 (last one wins);
  // advance is the next glyph's cell delta, else the provider probe advance.
  let ellipsisInfo = null;
  if (lastIsEllipsis) {
    ellipsisInfo = { glyph: glyphs[len - 1], index: len - 1, advance: null };
  } else {
    for (let i = len - 1; i >= 0; i -= 1) {
      const glyph = glyphs[i];
      if (glyphCodePointOfAdapter(glyph) !== 0x2026) continue;
      let advance = null;
      if (i + 1 < len) {
        const delta = glyphs[i + 1].rect.x - glyph.rect.x;
        if (Number.isFinite(delta) && delta > 0) advance = delta;
      }
      ellipsisInfo = { glyph, index: i, advance };
      break;
    }
  }
  // JS already-present keep-run branch: ONLY when the LAST glyph is U+2026.
  if (lastIsEllipsis) {
    const g = glyphs[len - 1];
    let advance = ellipsisInfo.advance;
    if (advance === null) {
      const probe = probeOrNull();
      advance = probe ? probe.advance : null;
    }
    const existingAdvance = typeof advance === 'number' && Number.isFinite(advance) && advance > 0 ? advance : null;
    const base = {
      rightEdge: edge,
      already: true,
      yRel: g.rect.y - penOriginY,
      w: g.rect.w,
      h: g.rect.h,
      uvs: glyphUvsValidAdapter(g) ? g.uvs.slice() : [0, 0, 1, 1],
      textureRef: glyphTextureRefAdapter(g) !== null ? glyphTextureRefAdapter(g) : 0,
      color: g.color ? stageColor4(g.color) : null,
      stroke: g.textStroke ? normalizeEllipsisStroke(g.textStroke) : null,
      fill: g.textFillColor ? stageColor4(g.textFillColor) : null,
      pinned: null,
    };
    if (existingAdvance === null) return { ...base, advance: null };
    const penEnd = penOriginX + penRight(len - 1) + existingAdvance;
    if (penEnd <= edge + EPS) return { ...base, advance: existingAdvance };
    // fall through to normal truncation (descriptor from the same glyph).
  }
  let overflowIndex = -1;
  for (let i = 0; i < len; i += 1) {
    if (penOriginX + penRight(i + 1) > edge + EPS) {
      overflowIndex = i;
      break;
    }
  }
  if (overflowIndex < 0) return null;
  // JS ellipsisDescriptor(): validated U+2026 glyph descriptor (any position)
  // when the run contains U+2026; otherwise the provider probe descriptor.
  let descriptor = null;
  if (ellipsisInfo) {
    const g = ellipsisInfo.glyph;
    let advance = ellipsisInfo.advance;
    if (advance === null) {
      const probe = probeOrNull();
      advance = probe ? probe.advance : null;
    }
    const page = glyphTextureRefAdapter(g);
    const advanceOk = typeof advance === 'number' && Number.isFinite(advance) && advance > 0;
    if (glyphUvsValidAdapter(g) && page !== null && advanceOk && g.rect.w > 0 && g.rect.h > 0) {
      descriptor = {
        uvs: g.uvs.slice(),
        textureRef: page,
        color: g.color ? stageColor4(g.color) : null,
        fill: g.textFillColor ? stageColor4(g.textFillColor) : null,
        stroke: g.textStroke ? normalizeEllipsisStroke(g.textStroke) : null,
        yRel: g.rect.y - penOriginY,
        w: g.rect.w,
        h: g.rect.h,
        advance,
      };
    }
  } else {
    const probe = probeOrNull();
    if (probe) {
      descriptor = {
        uvs: probe.uvs,
        textureRef: probe.textureRef,
        color: probe.color,
        fill: probe.fill,
        stroke: probe.stroke,
        yRel: probe.yRel,
        w: probe.w,
        h: probe.h,
        advance: probe.advance,
      };
    }
  }
  if (!descriptor) {
    let legacyIndex = -1;
    for (let i = 0; i < len; i += 1) {
      const rect = glyphs[i].rect;
      if (rect.x + rect.w > edge + EPS) {
        legacyIndex = i;
        break;
      }
    }
    if (legacyIndex < 0) legacyIndex = overflowIndex;
    const legacyGlyph = glyphs[legacyIndex] || glyphs[len - 1];
    const runTexture = typeof run.textureRef === 'number' && Number.isFinite(run.textureRef) && run.textureRef >= 0
      ? run.textureRef
      : 0;
    descriptor = {
      uvs: glyphUvsValidAdapter(legacyGlyph) ? legacyGlyph.uvs.slice() : [0, 0, 1, 1],
      textureRef: glyphTextureRefAdapter(legacyGlyph) !== null ? glyphTextureRefAdapter(legacyGlyph) : runTexture,
      color: legacyGlyph.color ? stageColor4(legacyGlyph.color) : null,
      fill: legacyGlyph.textFillColor ? stageColor4(legacyGlyph.textFillColor) : null,
      stroke: legacyGlyph.textStroke ? normalizeEllipsisStroke(legacyGlyph.textStroke) : null,
      yRel: legacyGlyph.rect.y - penOriginY,
      w: legacyGlyph.rect.w,
      h: legacyGlyph.rect.h,
      advance: legacyGlyph.rect.w,
    };
  }
  const advance = descriptor.advance;
  if (!(typeof advance === 'number' && Number.isFinite(advance) && advance > 0)) return null;
  let pinned = null;
  if (typeof ellipsisText === 'string' && ellipsisText.length > 0) {
    const chars = Array.from(typeof run.text === 'string' ? run.text : '');
    const layoutChars = Array.from(ellipsisText);
    if (layoutChars[layoutChars.length - 1] === '\u2026') {
      const layoutPrefix = layoutChars.slice(0, -1);
      let matches = layoutPrefix.length <= len;
      for (let i = 0; matches && i < layoutPrefix.length; i += 1) {
        if (chars[i] !== layoutPrefix[i]) matches = false;
      }
      if (matches) {
        const fitsWith = (count) => penOriginX + penRight(count) + advance <= edge + EPS;
        if (fitsWith(layoutPrefix.length)) pinned = layoutPrefix.length;
      }
    }
  }
  return {
    rightEdge: edge,
    advance,
    already: false,
    yRel: descriptor.yRel,
    w: descriptor.w,
    h: descriptor.h,
    uvs: descriptor.uvs,
    textureRef: descriptor.textureRef,
    color: descriptor.color,
    stroke: descriptor.stroke,
    fill: descriptor.fill,
    pinned,
  };
}

function selectionRangeEndpointAdapter(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  if (value && typeof value === 'object') {
    const inner = value.offset !== undefined ? value.offset
      : (value.index !== undefined ? value.index : value.position);
    return selectionRangeEndpointAdapter(inner);
  }
  return null;
}

function selectionRangeFromValueAdapter(value) {
  try {
    if (!value || typeof value !== 'object') return null;
    let startRaw;
    let endRaw;
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      if (value.length < 2) return null;
      startRaw = value[0];
      endRaw = value[1];
    } else {
      startRaw = value.startOffset;
      if (startRaw === undefined) startRaw = value.start;
      if (startRaw === undefined) startRaw = value.from;
      if (startRaw === undefined) startRaw = value.begin;
      if (startRaw === undefined) startRaw = value.offsetStart;
      endRaw = value.endOffset;
      if (endRaw === undefined) endRaw = value.end;
      if (endRaw === undefined) endRaw = value.to;
      if (endRaw === undefined) endRaw = value.offsetEnd;
      if (startRaw === undefined || endRaw === undefined) return null;
    }
    let start = selectionRangeEndpointAdapter(startRaw);
    let end = selectionRangeEndpointAdapter(endRaw);
    if (start === null || end === null || start < 0 || end < 0) return null;
    if (end < start) {
      const swap = start;
      start = end;
      end = swap;
    }
    if (!(end > start)) return null;
    return { start, end };
  } catch (_e) {
    return null;
  }
}

const SELECTION_FLAG_KEYS = Object.freeze(['selected', 'isSelected', 'inSelection', 'highlighted', 'selectionActive']);

// Flag-only variant of `selectionInfoOfAdapter` for per-glyph scans: avoids the
// `{ flag, range }` object allocation on every glyph.
function selectionFlagOfAdapter(raw) {
  let flag;
  try {
    if (!raw || typeof raw !== 'object') return flag;
    for (let i = 0; i < SELECTION_FLAG_KEYS.length; i += 1) {
      const value = raw[SELECTION_FLAG_KEYS[i]];
      if (value === undefined || value === null) continue;
      if (value === true) { flag = true; break; }
      if (value === false) { flag = false; break; }
      if (typeof value === 'string') {
        const t = value.trim().toLowerCase();
        if (t === 'true') { flag = true; break; }
        if (t === 'false') { flag = false; break; }
      }
    }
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
    return flag;
  } catch (_e) {
    return flag;
  }
}

function selectionInfoOfAdapter(raw) {
  let flag;
  let range = null;
  try {
    if (!raw || typeof raw !== 'object') return { flag, range };
    for (let i = 0; i < SELECTION_FLAG_KEYS.length; i += 1) {
      const value = raw[SELECTION_FLAG_KEYS[i]];
      if (value === undefined || value === null) continue;
      if (value === true) { flag = true; break; }
      if (value === false) { flag = false; break; }
      if (typeof value === 'string') {
        const t = value.trim().toLowerCase();
        if (t === 'true') { flag = true; break; }
        if (t === 'false') { flag = false; break; }
      }
    }
    range = selectionRangeFromValueAdapter(raw.selectionRange !== undefined ? raw.selectionRange
      : (raw.selectedRange !== undefined ? raw.selectedRange : raw.selection));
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

function selectionFlagsForRunAdapter(run, node) {
  const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : [];
  const glyphCount = glyphs.length;
  let anyFlag = false;
  const flags = new Array(glyphCount);
  for (let i = 0; i < glyphCount; i += 1) {
    const flag = selectionFlagOfAdapter(glyphs[i]);
    if (flag !== undefined) anyFlag = true;
    flags[i] = flag === true;
  }
  if (anyFlag) return flags;
  let range = null;
  let wholeRun = false;
  try {
    const runInfo = selectionInfoOfAdapter(run);
    const runRanges = [];
    if (runInfo.range) runRanges.push(runInfo.range);
    if (run && Array.isArray(run.selectionRanges)) {
      for (let i = 0; i < run.selectionRanges.length; i += 1) {
        const parsed = selectionRangeFromValueAdapter(run.selectionRanges[i]);
        if (parsed) runRanges.push(parsed);
      }
    }
    if (runRanges.length > 0) {
      for (let i = 0; i < glyphCount; i += 1) flags[i] = false;
      for (let r = 0; r < runRanges.length; r += 1) {
        const one = runRanges[r];
        const end = Math.min(one.end, glyphCount);
        for (let i = Math.max(0, one.start); i < end; i += 1) flags[i] = true;
      }
      return flags;
    }
    if (runInfo.flag === true) wholeRun = true;
    else {
      const nodeInfo = selectionInfoOfAdapter(node);
      if (nodeInfo.range) range = nodeInfo.range;
      else if (nodeInfo.flag === true) wholeRun = true;
    }
  } catch (_e) {
    range = null;
    wholeRun = false;
  }
  if (wholeRun) {
    for (let i = 0; i < glyphCount; i += 1) flags[i] = true;
    return flags;
  }
  if (!range) {
    for (let i = 0; i < glyphCount; i += 1) flags[i] = false;
    return flags;
  }
  for (let i = 0; i < glyphCount; i += 1) flags[i] = i >= range.start && i < range.end;
  return flags;
}

function cloneGradientMirror(gradient) {
  if (!gradient || typeof gradient !== 'object') return null;
  return {
    kind: gradient.kind,
    stops: (gradient.stops || []).map((stop) => ({ offset: stop.offset, color: stop.color.slice() })),
    angle: gradient.angle,
    descriptor: gradient.descriptor === undefined ? null : gradient.descriptor,
    radius: gradient.radius === undefined ? null : gradient.radius,
    rx: gradient.rx === undefined ? null : gradient.rx,
    ry: gradient.ry === undefined ? null : gradient.ry,
    centerX: gradient.centerX === undefined ? null : gradient.centerX,
    centerY: gradient.centerY === undefined ? null : gradient.centerY,
    repeating: gradient.repeating === true,
  };
}

// ---------------------------------------------------------------------------
// M315 S2b pseudo element input normalization (mirrors render-plan-pseudo.mjs)
// ---------------------------------------------------------------------------

const PSEUDO_BEFORE = '::before';
const PSEUDO_AFTER = '::after';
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

function normalizePseudoElementName(value) {
  if (value === PSEUDO_BEFORE || value === PSEUDO_AFTER) return value;
  if (typeof value !== 'string') return null;
  let s = value.trim().toLowerCase();
  if (s.startsWith('::')) s = s.slice(2);
  else if (s.startsWith(':')) s = s.slice(1);
  return Object.prototype.hasOwnProperty.call(PSEUDO_NAME_BY_KEY, s) ? PSEUDO_NAME_BY_KEY[s] : null;
}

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

function decodeCssContentStringsAdapter(text) {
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

function normalizePseudoContentAdapter(content, text) {
  if (typeof text === 'string' && text.length > 0) return text;
  if (typeof content !== 'string') return '';
  const trimmed = content.trim();
  if (!trimmed) return '';
  if (PSEUDO_CONTENT_KEYWORDS.has(trimmed.toLowerCase())) return '';
  if (PSEUDO_UNRESOLVABLE_FUNCTION.test(pseudoContentOutsideQuotes(trimmed))) return '';
  const decoded = decodeCssContentStringsAdapter(content);
  return decoded !== null ? decoded : content;
}

function isPseudoOriginKey(value) {
  if (value && typeof value === 'object') return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isStyleV2WordsAdapter(value) {
  return value instanceof Uint32Array && value.length >= 128;
}

function clonePseudoExtraValue(value) {
  if (Array.isArray(value)) return value.map(clonePseudoExtraValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = clonePseudoExtraValue(value[key]);
    return out;
  }
  return value;
}

function normalizePseudoDescriptorAdapter(raw, fallbackOrigin, forcedPseudo, sequence) {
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
    content: normalizePseudoContentAdapter(raw.content, raw.text),
    runsRaw,
    order,
    sequence,
    boxExtras: raw.boxExtras !== undefined ? raw.boxExtras : null,
    backgroundLayers: Array.isArray(raw.backgroundLayers) ? clonePseudoExtraValue(raw.backgroundLayers) : null,
    descriptorStyleRecordV2: isStyleV2WordsAdapter(raw.styleRecordV2) ? raw.styleRecordV2 : undefined,
    descriptor: raw,
  };
}

function isPseudoDescriptorRecord(value) {
  const keys = Object.keys(value);
  for (const key of keys) {
    if (PSEUDO_DESCRIPTOR_KEYS.has(key)) return true;
  }
  return false;
}

// Mirrors `appendPseudoValue`: normalizes the accepted pseudoElements container
// shapes (descriptor, array/Set, Map, pseudo-keyed record) into descriptors.
function appendPseudoValueAdapter(value, fallbackOrigin, forcedPseudo, out, state, visiting) {
  if (value === null || value === undefined) return;
  if (typeof value !== 'object') return;
  if (Array.isArray(value) || value instanceof Set) {
    if (visiting.has(value)) return;
    visiting.add(value);
    try {
      for (const item of value) appendPseudoValueAdapter(item, fallbackOrigin, forcedPseudo, out, state, visiting);
    } finally {
      visiting.delete(value);
    }
    return;
  }
  if (value instanceof Map) {
    if (visiting.has(value)) return;
    visiting.add(value);
    try {
      for (const [key, inner] of value) {
        const keyOrigin = isPseudoOriginKey(key) ? key : fallbackOrigin;
        appendPseudoValueAdapter(inner, keyOrigin, forcedPseudo, out, state, visiting);
      }
    } finally {
      visiting.delete(value);
    }
    return;
  }
  if (visiting.has(value)) return;
  if (!isPseudoDescriptorRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return;
    const pairs = [];
    for (const key of keys) {
      const pseudo = normalizePseudoElementName(key);
      if (pseudo === null) continue;
      pairs.push([pseudo, value[key]]);
    }
    if (pairs.length === 0) return;
    visiting.add(value);
    try {
      for (const [pseudo, inner] of pairs) {
        appendPseudoValueAdapter(inner, fallbackOrigin, pseudo, out, state, visiting);
      }
    } finally {
      visiting.delete(value);
    }
    return;
  }
  const entry = normalizePseudoDescriptorAdapter(value, fallbackOrigin, forcedPseudo, state.sequence);
  if (!entry) return;
  state.sequence += 1;
  out.push(entry);
}

function registerPseudoEntriesAdapter(entries, bucketsByNode, bucketsByNodeId) {
  for (const entry of entries) {
    const origin = entry.originNode;
    let bucket = null;
    if (origin && typeof origin === 'object') {
      bucket = bucketsByNode.get(origin);
      if (!bucket) {
        bucket = { before: [], after: [] };
        bucketsByNode.set(origin, bucket);
      }
    } else if (typeof origin === 'number' && Number.isInteger(origin) && origin >= 0) {
      bucket = bucketsByNodeId.get(origin);
      if (!bucket) {
        bucket = { before: [], after: [] };
        bucketsByNodeId.set(origin, bucket);
      }
    } else {
      continue;
    }
    (entry.pseudo === PSEUDO_BEFORE ? bucket.before : bucket.after).push(entry);
  }
}

// Mirrors `collectResolverPseudoEntries`: walks the visited tree in JS paint
// order (z-sorted children, display:none subtrees and text nodes skipped),
// calls the resolver once per visited element and deduplicates descriptors per
// resolved origin + pseudo (first wins; object origin and matching integer
// nodeId count as the same origin).
function collectResolverPseudoEntriesAdapter(rootRec, resolverFn, bucketsByNode, bucketsByNodeId, state, nodesRef) {
  const seenById = new Map();
  const seenByObject = new Map();
  const nodeIdOfOrigin = (origin) => {
    if (origin && typeof origin === 'object') return nodeIdOf(origin);
    return -1;
  };
  function considerDescriptor(raw, visitNode, queriedId, fallbackOrigin, forcedPseudo) {
    let origin = raw.originNode === undefined && raw.origin === undefined
      ? fallbackOrigin
      : (raw.originNode !== undefined ? raw.originNode : raw.origin);
    if (!isPseudoOriginKey(origin)) return;
    if (origin === visitNode || (typeof origin === 'number' && queriedId >= 0 && origin === queriedId)) origin = visitNode;
    const pseudoRaw = raw.pseudo !== undefined
      ? raw.pseudo
      : (raw.pseudoElement !== undefined ? raw.pseudoElement : forcedPseudo);
    const pseudo = normalizePseudoElementName(pseudoRaw);
    if (pseudo === null) return;
    const mask = pseudo === PSEUDO_BEFORE ? 1 : 2;
    // Validate the descriptor before consuming the dedupe slot (JS checks the
    // seen mask first on the raw origin key; a descriptor that normalizes to
    // null does not mark the slot).
    let seenMap;
    let key;
    if (origin && typeof origin === 'object') {
      const id = nodeIdOfOrigin(origin);
      if (id >= 0) { seenMap = seenById; key = id; }
      else { seenMap = seenByObject; key = origin; }
    } else {
      seenMap = seenById;
      key = origin;
    }
    if ((seenMap.get(key) || 0) & mask) return;
    const entry = normalizePseudoDescriptorAdapter(raw, fallbackOrigin, forcedPseudo, state.sequence);
    if (!entry) return;
    seenMap.set(key, (seenMap.get(key) || 0) | mask);
    state.sequence += 1;
    if (entry.originNode === visitNode
      || (typeof entry.originNode === 'number' && queriedId >= 0 && entry.originNode === queriedId)) {
      entry.originNode = visitNode;
    }
    registerPseudoEntriesAdapter([entry], bucketsByNode, bucketsByNodeId);
  }
  function walkValue(value, visitNode, queriedId, fallbackOrigin, forcedPseudo, visiting) {
    if (value === null || value === undefined || typeof value !== 'object') return;
    if (visiting.has(value)) return;
    if (Array.isArray(value) || value instanceof Set) {
      visiting.add(value);
      try {
        for (const item of value) walkValue(item, visitNode, queriedId, fallbackOrigin, forcedPseudo, visiting);
      } finally {
        visiting.delete(value);
      }
      return;
    }
    if (value instanceof Map) {
      visiting.add(value);
      try {
        for (const [key, inner] of value) {
          if (isPseudoOriginKey(key)) walkValue(inner, visitNode, queriedId, key, forcedPseudo, visiting);
          else walkValue(inner, visitNode, queriedId, fallbackOrigin, forcedPseudo, visiting);
        }
      } finally {
        visiting.delete(value);
      }
      return;
    }
    if (isPseudoDescriptorRecord(value)) {
      considerDescriptor(value, visitNode, queriedId, fallbackOrigin, forcedPseudo);
      return;
    }
    const keys = Object.keys(value);
    if (keys.length === 0) return;
    visiting.add(value);
    try {
      for (const key of keys) {
        const pseudo = normalizePseudoElementName(key);
        if (pseudo === null) continue;
        walkValue(value[key], visitNode, queriedId, fallbackOrigin, pseudo, visiting);
      }
    } finally {
      visiting.delete(value);
    }
  }
  function classifyRecChildren(rec) {
    const negative = [];
    const zero = [];
    const positive = [];
    const children = rec.children || [];
    for (let order = 0; order < children.length; order += 1) {
      const childRec = nodesRef[children[order]];
      if (!childRec) continue;
      const zRaw = childRec.normalized ? childRec.normalized.zIndex : 0;
      const z = Number.isFinite(zRaw) ? zRaw : 0;
      const entry = { rec: childRec, order, z };
      if (z < 0) negative.push(entry);
      else if (z > 0) positive.push(entry);
      else zero.push(entry);
    }
    negative.sort((a, b) => (a.z - b.z) || (a.order - b.order));
    positive.sort((a, b) => (a.z - b.z) || (a.order - b.order));
    const ordered = [];
    for (const e of negative) ordered.push(e.rec);
    for (const e of zero) ordered.push(e.rec);
    for (const e of positive) ordered.push(e.rec);
    return ordered;
  }
  const stack = [rootRec];
  while (stack.length > 0) {
    const rec = stack.pop();
    if (!rec) continue;
    if (rec.kind !== 0) continue;
    if (rec.normalized && rec.normalized.display === DISPLAY_NONE) continue;
    let produced = null;
    try {
      produced = resolverFn(rec.node);
    } catch (error) {
      throw coreError(
        `render-plan core pseudo resolver threw for node ${rec.nodeId}: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
        { nodeId: rec.nodeId, cause: error },
      );
    }
    if (produced !== null && produced !== undefined) {
      walkValue(produced, rec.node, rec.nodeId, rec.node, null, new Set());
    }
    const ordered = classifyRecChildren(rec);
    for (let i = ordered.length - 1; i >= 0; i -= 1) stack.push(ordered[i]);
  }
}

function pseudoContentBoxRect(rect, style) {
  if (!rect) return rect;
  const borderWidths = Array.isArray(style.borderWidths) ? style.borderWidths : [0, 0, 0, 0];
  const padRaw = Array.isArray(style.paddingWidths) ? style.paddingWidths : [0, 0, 0, 0];
  const pad = [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(padRaw[i]), 0)));
  const insetX = finiteOr(Number(borderWidths[3]), 0) + pad[3];
  const insetY = finiteOr(Number(borderWidths[0]), 0) + pad[0];
  const w = rect.w - insetX - (finiteOr(Number(borderWidths[1]), 0) + pad[1]);
  const h = rect.h - insetY - (finiteOr(Number(borderWidths[2]), 0) + pad[2]);
  if (w <= 0 || h <= 0) return rect;
  if (insetX === 0 && insetY === 0) return rect;
  return { x: rect.x + insetX, y: rect.y + insetY, w, h };
}

function pseudoHasDecorationBars(normalized) {
  const deco = normalized ? normalized.textDecoration : null;
  if (!deco || typeof deco !== 'object') return false;
  const lines = Array.isArray(deco.lines) ? deco.lines : [];
  return lines.some((line) => line === 'underline' || line === 'overline' || line === 'line-through');
}

function layerListHasGradientAdapter(layers) {
  if (!Array.isArray(layers)) return false;
  for (const layer of layers) {
    if (layer && layer.type === 'gradient' && layer.gradient && typeof layer.gradient === 'object') return true;
  }
  return false;
}

function v2BackgroundLayersRowHasGradient(tables, ref) {
  if (!tables || typeof tables !== 'object') return false;
  const rows = tables.backgroundLayers;
  if (!Array.isArray(rows)) return false;
  const row = rows[(ref >>> 0) - 1];
  if (!row || !Array.isArray(row.layers)) return false;
  for (const layer of row.layers) {
    if (layer && (layer.kind >>> 0) === (SIDE_V2_BG_LAYER_KIND.gradient >>> 0)) return true;
  }
  return false;
}

// M268: `background-clip: text` gradient sources. The gradient side-table row
// (word 108, 1-based id; `gradRef` 0-based index; decoded `meta.gradient.raw`)
// decodes through the same `gradientFromV2Row` decoder the v2 normalizer uses;
// a backgroundLayers list (word 114) is representable only when it is exactly
// one gradient layer. Multi-layer / url / non-gradient lists and undecodable
// refs stay fail-closed at the caller.
function clipTextGradientFromRow(row, tables) {
  if (!row || typeof row.length !== 'number') return null;
  const ref = row[108] >>> 0;
  if (ref === 0 || !tables || !Array.isArray(tables.gradients)) return null;
  const decoded = gradientFromV2Row(tables.gradients[ref - 1]);
  return decoded === undefined ? null : decoded;
}

function clipTextSingleGradientLayer(layers) {
  if (!Array.isArray(layers) || layers.length !== 1) return null;
  const layer = layers[0];
  if (!layer || layer.type !== 'gradient' || !layer.gradient || typeof layer.gradient !== 'object') return null;
  return layer.gradient;
}

function clipTextBackgroundLayersFor(normalized, row, tables) {
  if (normalized && Array.isArray(normalized.backgroundLayers) && normalized.backgroundLayers.length > 0) {
    return normalized.backgroundLayers;
  }
  const meta = styleV2MetaOf(normalized);
  if (meta && meta.backgroundLayers && meta.backgroundLayers.available
    && Array.isArray(meta.backgroundLayers.layers) && meta.backgroundLayers.layers.length > 0) {
    return meta.backgroundLayers.layers;
  }
  const ref = row && typeof row.length === 'number' ? (row[114] >>> 0) : 0;
  if (ref === 0 || !tables || !Array.isArray(tables.backgroundLayers)) return null;
  const decoded = legacyBackgroundLayersFromV2Row(tables.backgroundLayers[ref - 1], tables);
  return Array.isArray(decoded) && decoded.length > 0 ? decoded : null;
}

function clipTextGradientSourceFor(normalized, row, tables) {
  if (normalized && normalized.textGradient && typeof normalized.textGradient === 'object') {
    return normalized.textGradient;
  }
  const meta = styleV2MetaOf(normalized);
  if (meta && meta.gradient && meta.gradient.available && meta.gradient.raw
    && typeof meta.gradient.raw === 'object') {
    return meta.gradient.raw;
  }
  const fromRow = clipTextGradientFromRow(row, tables);
  if (fromRow !== null) return fromRow;
  const gradRef = normalized ? normalized.gradRef : null;
  if (typeof gradRef === 'number' && Number.isFinite(gradRef) && gradRef >= 0
    && tables && Array.isArray(tables.gradients)) {
    const decoded = gradientFromV2Row(tables.gradients[gradRef]);
    if (decoded !== undefined) return decoded;
  }
  return clipTextSingleGradientLayer(clipTextBackgroundLayersFor(normalized, row, tables));
}

function pseudoPlaceholderCulledByClip(contentRect, clipRect, viewport) {
  if (!contentRect) return false;
  // Strict zero-area clip culling, aligned with Rust rect_intersects_clip (None encodes no clip).
  if (contentRect.w <= 0 || contentRect.h <= 0) return true;
  if (!clipRect) return false;
  if (clipRect.w <= 0 || clipRect.h <= 0) return true;
  const sx = contentRect.x - viewport.scrollX;
  const sy = contentRect.y - viewport.scrollY;
  const cx = clipRect.x - viewport.scrollX;
  const cy = clipRect.y - viewport.scrollY;
  const intersects = sx < cx + clipRect.w
    && sx + contentRect.w > cx
    && sy < cy + clipRect.h
    && sy + contentRect.h > cy;
  return !intersects;
}

function pseudoItemMetaKey(nodeId, pseudoCode, opacity, rect) {
  return `${nodeId}:${pseudoCode}:${f32Bits(opacity)}:${f32Bits(rect[0])}:${f32Bits(rect[1])}:${f32Bits(rect[2])}:${f32Bits(rect[3])}`;
}

function textShadowLayersEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const la = a[i];
    const lb = b[i];
    if (!la || !lb) return false;
    if (la.x !== lb.x || la.y !== lb.y || la.blur !== lb.blur) return false;
    if (!Array.isArray(la.color) || !Array.isArray(lb.color) || la.color.length !== lb.color.length) return false;
    for (let k = 0; k < la.color.length; k += 1) {
      if (la.color[k] !== lb.color[k]) return false;
    }
  }
  return true;
}

function hasAnimationSamplingInput(input) {
  const keyframesFn = typeof input.keyframesOf === 'function' || typeof input.getKeyframes === 'function';
  if (typeof input.animationStyleOf === 'function') return true;
  if (typeof input.transitionStyleOf === 'function' || typeof input.getTransitionStyle === 'function') return true;
  // M345 S2h-3: a transition registry alone is only an active sampling input
  // when the host also supplies a finite transition clock (mirrors the JS
  // plan walker's `transitionSamplingActive = registry && transitionTimeMs`).
  const transitionClockRaw = input.transitionTimeMs !== undefined ? input.transitionTimeMs : input.timeMs;
  if (present(input.transitionRegistry) && Number.isFinite(Number(transitionClockRaw))) return true;
  const timeRaw = input.animationTimeMs !== undefined ? input.animationTimeMs : input.timeMs;
  if (keyframesFn && Number.isFinite(Number(timeRaw))) return true;
  return false;
}

function hostMetaNumber(value, label, nodeId, field = 'hostSampledAnimation') {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw coreError(
      `hostSampledAnimation ${label} must be a finite number, got ${String(value)}`,
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field, meta: label, nodeId },
    );
  }
  return n;
}

function hostMetaCount(value, label, nodeId, field = 'hostSampledAnimation') {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw coreError(
      `hostSampledAnimation ${label} must be a non-negative integer, got ${String(value)}`,
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field, meta: label, nodeId },
    );
  }
  return n;
}

function normalizeHostAnimationMeta(raw, nodeId) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw)) {
    throw coreError(
      'hostSampledAnimation.animationMeta must be an object { count, runningCount, timeMs } or null',
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field: 'hostSampledAnimation.animationMeta', nodeId },
    );
  }
  const field = 'hostSampledAnimation.animationMeta';
  return Object.freeze({
    count: hostMetaCount(raw.count, 'animationMeta.count', nodeId, field),
    runningCount: hostMetaCount(raw.runningCount, 'animationMeta.runningCount', nodeId, field),
    timeMs: hostMetaNumber(raw.timeMs, 'animationMeta.timeMs', nodeId, field),
  });
}

function normalizeHostTransitionMeta(raw, nodeId) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw)) {
    throw coreError(
      'hostSampledAnimation.transitionMeta must be an object with transition counters or null',
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field: 'hostSampledAnimation.transitionMeta', nodeId },
    );
  }
  const field = 'hostSampledAnimation.transitionMeta';
  const meta = {
    count: hostMetaCount(raw.count, 'transitionMeta.count', nodeId, field),
    runningCount: hostMetaCount(raw.runningCount, 'transitionMeta.runningCount', nodeId, field),
    trackCount: hostMetaCount(raw.trackCount, 'transitionMeta.trackCount', nodeId, field),
    startedCount: hostMetaCount(raw.startedCount, 'transitionMeta.startedCount', nodeId, field),
    retargetedCount: hostMetaCount(raw.retargetedCount, 'transitionMeta.retargetedCount', nodeId, field),
    settledCount: hostMetaCount(raw.settledCount, 'transitionMeta.settledCount', nodeId, field),
    timeMs: hostMetaNumber(raw.timeMs, 'transitionMeta.timeMs', nodeId, field),
    originMs: hostMetaNumber(raw.originMs, 'transitionMeta.originMs', nodeId, field),
  };
  return Object.freeze(meta);
}

function normalizeHostSampledAnimation(raw, env) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw)) {
    throw coreError(
      'render-plan hostSampledAnimation input must be an object { active, rowOf, sideTables?, animationMeta?, transitionMeta?, stats? }',
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field: 'hostSampledAnimation' },
    );
  }
  const nodeId = Number.isInteger(env.nodeId) ? env.nodeId : -1;
  const activeRaw = raw.active;
  if (typeof activeRaw !== 'boolean') {
    throw coreError(
      `render-plan hostSampledAnimation.active must be a boolean, got ${String(activeRaw)}`,
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field: 'hostSampledAnimation.active' },
    );
  }
  const rowOf = raw.rowOf;
  if (rowOf !== undefined && rowOf !== null && typeof rowOf !== 'function') {
    throw coreError(
      'render-plan hostSampledAnimation.rowOf must be a function (node, pseudo) => row | null',
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field: 'hostSampledAnimation.rowOf' },
    );
  }
  if (activeRaw === true && typeof rowOf !== 'function') {
    throw coreError(
      'render-plan hostSampledAnimation.rowOf is required when active is true',
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field: 'hostSampledAnimation.rowOf' },
    );
  }
  let stats = null;
  if (raw.stats !== undefined && raw.stats !== null) {
    if (!isPlainRecord(raw.stats)) {
      throw coreError(
        'render-plan hostSampledAnimation.stats must be an object',
        RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
        { field: 'hostSampledAnimation.stats' },
      );
    }
    stats = Object.freeze({ ...raw.stats });
  }
  return {
    active: activeRaw,
    rowOf: typeof rowOf === 'function' ? rowOf : null,
    sideTables: raw.sideTables === undefined ? null : raw.sideTables,
    animationMeta: normalizeHostAnimationMeta(raw.animationMeta, nodeId),
    transitionMeta: normalizeHostTransitionMeta(raw.transitionMeta, nodeId),
    stats,
  };
}

function normalizeSegmentsInput(segments, env) {
  if (!isPlainRecord(segments)) {
    throw coreError(
      'render-plan segments input must be an object { stylesSegmentId, nodesSegmentId, childrenSegmentId, sideTablesSegmentId? }',
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
    );
  }
  if (env.coreAbiVersion !== RENDER_PLAN_CORE_CORE_ABI_VERSION_V5 || !env.handoffAvailable) {
    throw coreError(
      `render-plan handoff segments are unavailable (Core ABI ${env.coreAbiVersion}, handoffAvailable ${String(env.handoffAvailable)}; need ABI 5 / CAP_ARENA_HANDOFF 0x1000 and the segment consumer exports)`,
      RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
      {
        coreAbiVersion: env.coreAbiVersion,
        handoffAvailable: env.handoffAvailable,
        requiredCapability: CORE_HANDOFF_CAPABILITY,
      },
    );
  }
  const stylesSegmentId = requireSegmentId(segments.stylesSegmentId, 'stylesSegmentId');
  const nodesSegmentId = requireSegmentId(segments.nodesSegmentId, 'nodesSegmentId');
  const childrenSegmentId = requireSegmentId(segments.childrenSegmentId, 'childrenSegmentId');
  const sideRaw = segments.sideTablesSegmentId;
  const sideTablesSegmentId = sideRaw === undefined || sideRaw === null ? null : requireSegmentId(sideRaw, 'sideTablesSegmentId');
  return Object.freeze({ stylesSegmentId, nodesSegmentId, childrenSegmentId, sideTablesSegmentId });
}

function computePreparedUst1Words(tablesV2, hostSampledAnimation, env) {
  let ust1Words = null;
  let sampledSideTables = false;
  if (hostSampledAnimation !== null && hostSampledAnimation.sideTables !== null
    && !(ArrayBuffer.isView(hostSampledAnimation.sideTables) && hostSampledAnimation.sideTables.length === 0)) {
    const source = hostSampledAnimation.sideTables;
    const cache = env.ust1Cache;
    const cacheable = isObjectLike(source);
    if (cacheable && cache && typeof cache.get === 'function' && cache.has(source)) {
      ust1Words = cache.get(source);
    } else {
      try {
        ust1Words = packUst1SideTables(sideTablesUst1Input(source));
      } catch (error) {
        throw coreError(
          `render-plan core could not pack hostSampledAnimation.sideTables into UST1: ${errorText(error)}`,
          RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
          { cause: error, field: 'hostSampledAnimation.sideTables' },
        );
      }
      if (cacheable && cache && typeof cache.set === 'function') cache.set(source, ust1Words);
    }
    sampledSideTables = true;
  } else if (tablesV2 !== null) {
    const cache = env.ust1Cache;
    if (cache && typeof cache.get === 'function' && cache.has(tablesV2)) {
      ust1Words = cache.get(tablesV2);
    } else {
      try {
        ust1Words = packUst1SideTables(sideTablesUst1Input(tablesV2));
      } catch (error) {
        throw coreError(
          `render-plan core could not pack the StyleRecord v2 side tables into UST1: ${errorText(error)}`,
          RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
          { cause: error, field: 'styleRecordV2SideTables' },
        );
      }
      if (cache && typeof cache.set === 'function') cache.set(tablesV2, ust1Words);
    }
  }
  return { ust1Words, sampledSideTables };
}

// Side-table-only staging reuse for active CSS animation frames. When every input
// of the JS tree walk (DOM sequence, per-element raw style words and layout rect,
// and all hostSampledAnimation.rowOf outputs for null/::before/::after) matches the
// previous full build, the staged node/style/text/resource/blend/clip arrays are
// provably identical and only the UST1 side tables plus animation meta need to be
// refreshed. The wasm kernel still runs full staging + air_render_build and all
// matrix/plan math is computed by the kernel (never re-derived in JS). Any mismatch
// returns null so runBuild falls back to a full preparePlanInput walk.
const STAGE_ROW_OF_PSEUDOS = [null, '::before', '::after'];

function readStageRowOfTriple(rowOf, node) {
  const wordStride = STYLE_STRIDE_U32;
  const pseudos = STAGE_ROW_OF_PSEUDOS;
  let out = null;
  for (let p = 0; p < 3; p += 1) {
    let value;
    try {
      value = rowOf(node, pseudos[p]);
    } catch (_rowOfErr) {
      return false;
    }
    if (value === undefined || value === null) continue;
    const raw = isPlainRecord(value) ? value.row : value;
    if (raw === undefined || raw === null) continue;
    let copy;
    if (raw instanceof Uint32Array) {
      if (raw.length !== wordStride) return false;
      copy = new Uint32Array(wordStride);
      for (let w = 0; w < wordStride; w += 1) copy[w] = raw[w];
    } else if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length !== wordStride) return false;
      copy = new Uint32Array(wordStride);
      for (let w = 0; w < wordStride; w += 1) {
        const n = Number(raw[w]);
        if (!Number.isFinite(n)) return false;
        copy[w] = n >>> 0;
      }
    } else {
      return false;
    }
    if (out === null) out = [null, null, null];
    out[p] = copy;
  }
  return out;
}

function stageRowOfTripleEquals(cur, prev) {
  if (cur === null) return prev === null;
  if (prev === null || cur.length !== prev.length) return false;
  for (let p = 0; p < 3; p += 1) {
    const c = cur[p];
    const pr = prev[p];
    if (c === null || pr === null) {
      if (c !== pr) return false;
      continue;
    }
    for (let w = 0; w < STYLE_STRIDE_U32; w += 1) {
      if (c[w] !== pr[w]) return false;
    }
  }
  return true;
}

let snapScratchBusy = false;
const snapScratchState = {
  visited: [],
  kind: new Uint8Array(1024),
  rows: new Uint32Array(1024 * STYLE_STRIDE_U32),
  rects: new Float64Array(1024 * 5),
};

function snapshotStageTreeInputs(root, input, rowOf) {
  const wordStride = STYLE_STRIDE_U32;
  const reuseScratch = !snapScratchBusy;
  if (reuseScratch) snapScratchBusy = true;
  try {
    const visited = reuseScratch ? snapScratchState.visited : [];
    let visitedKind = reuseScratch ? snapScratchState.kind : new Uint8Array(1024);
    let kindCap = visitedKind.length;
    let elemRows = reuseScratch ? snapScratchState.rows : new Uint32Array(256 * wordStride);
    let elemRects = reuseScratch ? snapScratchState.rects : new Float64Array(256 * 5);
    let elemCap = elemRows.length / wordStride;
    const rowMap = new Map();
    const stack = [root];
    let top = 1;
    let vCount = 0;
    let elemCount = 0;
    let guard = 0;
    while (top > 0) {
      const node = stack[--top];
      if (!isObjectLike(node)) continue;
      guard += 1;
      if (guard > 200000) return null;
      if (vCount === kindCap) {
        kindCap *= 2;
        const grownKind = new Uint8Array(kindCap);
        grownKind.set(visitedKind);
        visitedKind = grownKind;
        if (reuseScratch) snapScratchState.kind = grownKind;
      }
      visited[vCount] = node;
      const triple = rowOf !== null ? readStageRowOfTriple(rowOf, node) : null;
      if (triple === false) return null;
      rowMap.set(node, triple);
      const isElem = node.nodeType === 1 || typeof node.nodeType !== 'number';
      visitedKind[vCount] = isElem ? 1 : 0;
      vCount += 1;
      if (isElem) {
        if (elemCount === elemCap) {
          elemCap *= 2;
          const grownRows = new Uint32Array(elemCap * wordStride);
          grownRows.set(elemRows);
          elemRows = grownRows;
          if (reuseScratch) snapScratchState.rows = grownRows;
          const grownRects = new Float64Array(elemCap * 5);
          grownRects.set(elemRects);
          elemRects = grownRects;
          if (reuseScratch) snapScratchState.rects = grownRects;
        }
        const rawRow = input.styleRecordV2Of(node, null);
        const rowBase = elemCount * wordStride;
        if (rawRow instanceof Uint32Array) {
          if (rawRow.length !== wordStride) return null;
          elemRows.set(rawRow, rowBase);
        } else if (Array.isArray(rawRow) || ArrayBuffer.isView(rawRow)) {
          if (rawRow.length !== wordStride) return null;
          for (let w = 0; w < wordStride; w += 1) {
            const n = Number(rawRow[w]);
            if (!Number.isFinite(n)) return null;
            elemRows[rowBase + w] = n >>> 0;
          }
        } else {
          return null;
        }
        let rawLayout = null;
        try { rawLayout = input.layoutOf(node); } catch (_layoutErr) { rawLayout = null; }
        const rectBase = elemCount * 5;
        let hasRect = false;
        let rx = 0;
        let ry = 0;
        let rw = 0;
        let rh = 0;
        if (rawLayout) {
          if (Array.isArray(rawLayout) || ArrayBuffer.isView(rawLayout)) {
            if (rawLayout.length >= 4) {
              const x = Number(rawLayout[0]);
              const y = Number(rawLayout[1]);
              const w = Number(rawLayout[2]);
              const h = Number(rawLayout[3]);
              if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)) {
                hasRect = true;
                rx = x; ry = y; rw = w; rh = h;
              }
            }
          } else if (typeof rawLayout === 'object') {
            const x = rawLayout.x !== undefined ? rawLayout.x : (rawLayout.left !== undefined ? rawLayout.left : rawLayout[0]);
            const y = rawLayout.y !== undefined ? rawLayout.y : (rawLayout.top !== undefined ? rawLayout.top : rawLayout[1]);
            const w = rawLayout.width !== undefined ? rawLayout.width : (rawLayout.w !== undefined ? rawLayout.w : rawLayout[2]);
            const h = rawLayout.height !== undefined ? rawLayout.height : (rawLayout.h !== undefined ? rawLayout.h : rawLayout[3]);
            if (typeof x === 'number' && typeof y === 'number' && typeof w === 'number' && typeof h === 'number'
              && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)) {
              hasRect = true;
              rx = x; ry = y; rw = w; rh = h;
            }
          }
        }
        if (hasRect) {
          elemRects[rectBase] = 1;
          elemRects[rectBase + 1] = rx;
          elemRects[rectBase + 2] = ry;
          elemRects[rectBase + 3] = rw;
          elemRects[rectBase + 4] = rh;
        } else {
          elemRects[rectBase] = 0;
          elemRects[rectBase + 1] = 0;
          elemRects[rectBase + 2] = 0;
          elemRects[rectBase + 3] = 0;
          elemRects[rectBase + 4] = 0;
        }
        elemCount += 1;
      }
      const kids = childrenOf(node);
      for (let i = kids.length - 1; i >= 0; i -= 1) stack[top++] = kids[i];
    }
    const wordLen = elemCount * wordStride;
    const outKind = visitedKind.slice(0, vCount);
    const outRows = elemRows.slice(0, wordLen);
    const outRects = elemRects.slice(0, elemCount * 5);
    const outVisited = visited.slice(0, vCount);
    return { visited: outVisited, visitedKind: outKind, rowMap, elemRows: outRows, elemRects: outRects };
  } finally {
    if (reuseScratch) {
      snapScratchState.visited.length = 0;
      snapScratchBusy = false;
    }
  }
}

function matchCoercedWordsInline(rawRow, snapRows, baseW) {
  const stride = STYLE_STRIDE_U32;
  if (ArrayBuffer.isView(rawRow) && rawRow instanceof Uint32Array) {
    for (let w = 0; w < stride; w += 8) {
      if (rawRow[w] !== snapRows[baseW + w]
        || rawRow[w + 1] !== snapRows[baseW + w + 1]
        || rawRow[w + 2] !== snapRows[baseW + w + 2]
        || rawRow[w + 3] !== snapRows[baseW + w + 3]
        || rawRow[w + 4] !== snapRows[baseW + w + 4]
        || rawRow[w + 5] !== snapRows[baseW + w + 5]
        || rawRow[w + 6] !== snapRows[baseW + w + 6]
        || rawRow[w + 7] !== snapRows[baseW + w + 7]) {
        return false;
      }
    }
    return true;
  }
  for (let w = 0; w < stride; w += 1) {
    const v = rawRow[w];
    if (typeof v === 'number' && v === (v >>> 0)) {
      if (v !== snapRows[baseW + w]) return false;
    } else {
      const n = Number(v);
      if ((Number.isFinite(n) ? (n >>> 0) : -1) !== snapRows[baseW + w]) return false;
    }
  }
  return true;
}

function matchStageRectInline(rawLayout, snapRects, baseR) {
  if (rawLayout !== null && typeof rawLayout === 'object') {
    if (Array.isArray(rawLayout)) {
      if (rawLayout.length >= 4) {
        const lx = Number(rawLayout[0]);
        const ly = Number(rawLayout[1]);
        const lw = Number(rawLayout[2]);
        const lh = Number(rawLayout[3]);
        if (Number.isFinite(lx) && Number.isFinite(ly) && Number.isFinite(lw) && Number.isFinite(lh)) {
          return snapRects[baseR] === 1 && snapRects[baseR + 1] === lx
            && snapRects[baseR + 2] === ly && snapRects[baseR + 3] === lw
            && snapRects[baseR + 4] === lh;
        }
      }
    } else if (ArrayBuffer.isView(rawLayout)) {
      if (rawLayout.length >= 4) {
        const lx = Number(rawLayout[0]);
        const ly = Number(rawLayout[1]);
        const lw = Number(rawLayout[2]);
        const lh = Number(rawLayout[3]);
        if (Number.isFinite(lx) && Number.isFinite(ly) && Number.isFinite(lw) && Number.isFinite(lh)) {
          return snapRects[baseR] === 1 && snapRects[baseR + 1] === lx
            && snapRects[baseR + 2] === ly && snapRects[baseR + 3] === lw
            && snapRects[baseR + 4] === lh;
        }
      }
      return snapRects[baseR] === 0;
    } else {
      const rx = rawLayout.x;
      const ry = rawLayout.y;
      if (typeof rx === 'number' && typeof ry === 'number' && Number.isFinite(rx) && Number.isFinite(ry)) {
        const rwField = rawLayout.width;
        const rhField = rawLayout.height;
        if (rwField !== undefined && rhField !== undefined) {
          if (typeof rwField === 'number' && typeof rhField === 'number'
            && Number.isFinite(rwField) && Number.isFinite(rhField)) {
            return snapRects[baseR] === 1 && snapRects[baseR + 1] === rx
              && snapRects[baseR + 2] === ry && snapRects[baseR + 3] === rwField
              && snapRects[baseR + 4] === rhField;
          }
        } else if (rwField === undefined && rhField === undefined) {
          const wField = rawLayout.w;
          const hField = rawLayout.h;
          if (typeof wField === 'number' && typeof hField === 'number'
            && Number.isFinite(wField) && Number.isFinite(hField)) {
            return snapRects[baseR] === 1 && snapRects[baseR + 1] === rx
              && snapRects[baseR + 2] === ry && snapRects[baseR + 3] === wField
              && snapRects[baseR + 4] === hField;
          }
        }
      }
    }
  }
  const rect = normalizeRect(rawLayout);
  if (rect === null || rect === undefined) return snapRects[baseR] === 0;
  return snapRects[baseR] === 1 && snapRects[baseR + 1] === rect.x
    && snapRects[baseR + 2] === rect.y && snapRects[baseR + 3] === rect.w
    && snapRects[baseR + 4] === rect.h;
}

function matchRowOfTripleInline(rowOf, node, prevTriple) {
  const hasPrev = prevTriple !== null && prevTriple !== undefined;
  const stride = STYLE_STRIDE_U32;
  for (let p = 0; p < 3; p += 1) {
    let value;
    try {
      value = rowOf(node, STAGE_ROW_OF_PSEUDOS[p]);
    } catch (_rowOfErr) {
      return false;
    }
    const prevRow = hasPrev ? prevTriple[p] : null;
    if (value === undefined || value === null) {
      if (prevRow !== null) return false;
      continue;
    }
    const raw = isPlainRecord(value) ? value.row : value;
    if (raw === undefined || raw === null) {
      if (prevRow !== null) return false;
      continue;
    }
    // Mirror `coerceStyleWords`: only 128-word arrays / typed-array views are
    // accepted by the full rebuild; anything else must fall back (fail-closed).
    if (prevRow === null || raw.length !== stride) return false;
    if (!Array.isArray(raw) && !ArrayBuffer.isView(raw)) return false;
    if (raw instanceof Uint32Array && ArrayBuffer.isView(prevRow) && prevRow instanceof Uint32Array) {
      for (let w = 0; w < stride; w += 8) {
        if (raw[w] !== prevRow[w]
          || raw[w + 1] !== prevRow[w + 1]
          || raw[w + 2] !== prevRow[w + 2]
          || raw[w + 3] !== prevRow[w + 3]
          || raw[w + 4] !== prevRow[w + 4]
          || raw[w + 5] !== prevRow[w + 5]
          || raw[w + 6] !== prevRow[w + 6]
          || raw[w + 7] !== prevRow[w + 7]) return false;
      }
      continue;
    }
    if (!matchCoercedWordsInline(raw, prevRow, 0)) return false;
  }
  return true;
}

function matchStageTreeInputs(root, input, rowOf, snap) {
  const stack = [root];
  let top = 1;
  let guard = 0;
  let vIdx = 0;
  let rowBase = 0;
  let rectBase = 0;
  const wordStride = STYLE_STRIDE_U32;
  const snapVisited = snap.visited;
  const snapVisitedLength = snapVisited.length;
  const snapVisitedKind = snap.visitedKind;
  const snapRowMap = snap.rowMap;
  const snapElemRows = snap.elemRows;
  const snapElemRects = snap.elemRects;
  const snapElemRectsLength = snapElemRects.length;
  const isU32SnapRows = snapElemRows instanceof Uint32Array;
  if (rowOf !== null) {
    while (top > 0) {
      const node = stack[--top];
      if (node === null || (typeof node !== 'object' && typeof node !== 'function')) continue;
      guard += 1;
      if (guard > 200000 || vIdx >= snapVisitedLength) return false;
      if (snapVisited[vIdx] !== node) return false;
      const nodeType = node.nodeType;
      const isElem = nodeType === 1 || typeof nodeType !== 'number';
      if ((isElem ? 1 : 0) !== snapVisitedKind[vIdx]) return false;
      vIdx += 1;
      if (!matchRowOfTripleInline(rowOf, node, snapRowMap.get(node))) return false;
      if (isElem) {
        const rawRow = input.styleRecordV2Of(node, null);
        if (rawRow === null || rawRow === undefined || typeof rawRow !== 'object' || rawRow.length !== wordStride) return false;
        if (!Array.isArray(rawRow) && !ArrayBuffer.isView(rawRow)) return false;
        if (isU32SnapRows && rawRow instanceof Uint32Array) {
          for (let w = 0; w < wordStride; w += 8) {
            if (rawRow[w] !== snapElemRows[rowBase + w]
              || rawRow[w + 1] !== snapElemRows[rowBase + w + 1]
              || rawRow[w + 2] !== snapElemRows[rowBase + w + 2]
              || rawRow[w + 3] !== snapElemRows[rowBase + w + 3]
              || rawRow[w + 4] !== snapElemRows[rowBase + w + 4]
              || rawRow[w + 5] !== snapElemRows[rowBase + w + 5]
              || rawRow[w + 6] !== snapElemRows[rowBase + w + 6]
              || rawRow[w + 7] !== snapElemRows[rowBase + w + 7]) return false;
          }
        } else if (!matchCoercedWordsInline(rawRow, snapElemRows, rowBase)) {
          return false;
        }
        let rawLayout = null;
        try { rawLayout = input.layoutOf(node); } catch (_layoutErr) { rawLayout = null; }
        if (!matchStageRectInline(rawLayout, snapElemRects, rectBase)) return false;
        rowBase += wordStride;
        rectBase += 5;
      }
      if (typeof node === 'object') {
        const childNodes = node.childNodes;
        const kids = Array.isArray(childNodes) ? childNodes : (Array.isArray(node.children) ? node.children : null);
        if (kids !== null) {
          for (let i = kids.length - 1; i >= 0; i -= 1) stack[top++] = kids[i];
        }
      }
    }
  } else {
    while (top > 0) {
      const node = stack[--top];
      if (node === null || (typeof node !== 'object' && typeof node !== 'function')) continue;
      guard += 1;
      if (guard > 200000 || vIdx >= snapVisitedLength) return false;
      if (snapVisited[vIdx] !== node) return false;
      const nodeType = node.nodeType;
      const isElem = nodeType === 1 || typeof nodeType !== 'number';
      if ((isElem ? 1 : 0) !== snapVisitedKind[vIdx]) return false;
      vIdx += 1;
      const prevT = snapRowMap.get(node);
      if (prevT !== null && prevT !== undefined) return false;
      if (isElem) {
        const rawRow = input.styleRecordV2Of(node, null);
        if (rawRow === null || rawRow === undefined || typeof rawRow !== 'object' || rawRow.length !== wordStride) return false;
        if (!Array.isArray(rawRow) && !ArrayBuffer.isView(rawRow)) return false;
        if (isU32SnapRows && rawRow instanceof Uint32Array) {
          for (let w = 0; w < wordStride; w += 8) {
            if (rawRow[w] !== snapElemRows[rowBase + w]
              || rawRow[w + 1] !== snapElemRows[rowBase + w + 1]
              || rawRow[w + 2] !== snapElemRows[rowBase + w + 2]
              || rawRow[w + 3] !== snapElemRows[rowBase + w + 3]
              || rawRow[w + 4] !== snapElemRows[rowBase + w + 4]
              || rawRow[w + 5] !== snapElemRows[rowBase + w + 5]
              || rawRow[w + 6] !== snapElemRows[rowBase + w + 6]
              || rawRow[w + 7] !== snapElemRows[rowBase + w + 7]) return false;
          }
        } else if (!matchCoercedWordsInline(rawRow, snapElemRows, rowBase)) {
          return false;
        }
        let rawLayout = null;
        try { rawLayout = input.layoutOf(node); } catch (_layoutErr) { rawLayout = null; }
        if (!matchStageRectInline(rawLayout, snapElemRects, rectBase)) return false;
        rowBase += wordStride;
        rectBase += 5;
      }
      if (typeof node === 'object') {
        const childNodes = node.childNodes;
        const kids = Array.isArray(childNodes) ? childNodes : (Array.isArray(node.children) ? node.children : null);
        if (kids !== null) {
          for (let i = kids.length - 1; i >= 0; i -= 1) stack[top++] = kids[i];
        }
      }
    }
  }
  return vIdx === snapVisitedLength && rectBase === snapElemRectsLength;
}

function stageViewportSame(a, b) {
  if (!a || !b) return a === b;
  return a.width === b.width && a.height === b.height && a.dpr === b.dpr
    && a.scrollX === b.scrollX && a.scrollY === b.scrollY;
}

function recordStageCacheCandidate(input, prepared, segments) {
  if (segments !== null || !isObjectLike(input) || !input.root || typeof input.root !== 'object') return null;
  if (typeof input.styleRecordV2Of !== 'function' || typeof input.layoutOf !== 'function') return null;
  if (typeof input.styleRecordV2SideTables === 'function') return null;
  const hs = input.hostSampledAnimation;
  if (!hs || hs.active !== true || typeof hs.rowOf !== 'function') return null;
  const snap = snapshotStageTreeInputs(input.root, input, hs.rowOf);
  if (snap === null) return null;
  const token = stagingReuseTokenOf(input);
  return {
    input,
    prepared,
    root: input.root,
    rowOf: hs.rowOf,
    visited: snap.visited,
    visitedKind: snap.visitedKind,
    rowMap: snap.rowMap,
    elemRows: snap.elemRows,
    elemRects: snap.elemRects,
    tokenProviderVersion: token !== null ? token.providerVersion : null,
    tokenNoOverrides: token !== null && token.noSampledOverrides === true
      && hs.stats !== null && typeof hs.stats === 'object' && hs.stats.overridesApplied === 0,
  };
}

// M900: the runtime-verified render-only staging credential. The runtime only
// issues `renderOnly: true` on a frame where `renderOnlyFrame` holds and
// `canReuseCachedPlan(..., allowActiveAnimation=true)` proved every non-rowOf
// plan input equals the last cached plan; `providerVersion` is the resolver /
// provider epoch token at that frame. A token is trusted only when it matches
// the credential recorded with the staging cache AND both frames reported
// zero sampled-row overrides, in which case every `rowOf` row equals its
// resolver row (unchanged under the versioned token) and the tree walk in
// `matchStageTreeInputs` is provably redundant. Calls without such a token
// keep the conservative `matchStageTreeInputs` validation.
const STAGING_REUSE_TOKEN_SCHEMA = 'air-runtime.render-plan-staging-token/1';

function stagingReuseTokenOf(input) {
  if (!input || typeof input !== 'object') return null;
  const token = input.stagingReuseToken;
  if (!isPlainRecord(token)) return null;
  if (token.schema !== STAGING_REUSE_TOKEN_SCHEMA) return null;
  if (typeof token.providerVersion !== 'string' || token.providerVersion.length === 0) return null;
  return token;
}

function tryReuseStageCacheForSideTables(input, planEnv, c) {
  const ci = c.input;
  const hs = input.hostSampledAnimation;
  if (!hs || hs.active !== true || typeof hs.rowOf !== 'function') return null;
  if (!input.viewport || !c.prepared || !c.prepared.viewport) return null;
  if (input.root !== c.root
    || input.styleOf !== ci.styleOf
    || input.textRunsProvider !== ci.textRunsProvider
    || input.resourceMap !== ci.resourceMap
    || input.styleRecordV2Of !== ci.styleRecordV2Of
    || input.styleRecordV2SideTables !== ci.styleRecordV2SideTables
    || input.sideTables !== ci.sideTables
    || input.boxExtrasOf !== ci.boxExtrasOf
    || input.backgroundLayersOf !== ci.backgroundLayersOf
    || input.pseudoBackgroundLayersOf !== ci.pseudoBackgroundLayersOf
    || input.pseudoBoxExtrasOf !== ci.pseudoBoxExtrasOf
    || input.pseudoElements !== ci.pseudoElements
    || input.rootFontSize !== ci.rootFontSize
    || input.maxGradientRepeatTiles !== ci.maxGradientRepeatTiles
    || input.keyframesOf !== ci.keyframesOf
    || input.animationStartMs !== ci.animationStartMs
    || input.transitionStartMs !== ci.transitionStartMs
    || input.animationStyleOf !== ci.animationStyleOf
    || input.transitionStyleOf !== ci.transitionStyleOf
    || input.transitionRegistry !== ci.transitionRegistry) {
    return null;
  }
  if (!stageViewportSame(input.viewport, ci.viewport)) return null;
  const token = stagingReuseTokenOf(input);
  const hsStats = hs.stats !== null && typeof hs.stats === 'object' ? hs.stats : null;
  // M900: a runtime-supplied credential (schema + versioned resolver/provider
  // epoch + `renderOnlyFrame` proof) is trusted only when it matches the
  // credential recorded with the staged cache. Because the runtime minted
  // `renderOnly: true` only on a frame where every non-rowOf plan input equals
  // the last cached build, the whole-tree `matchStageTreeInputs` walk is
  // redundant: with the credential present we never re-walk. Wholesale reuse
  // of the cached staging on this fast path is only legal when both the
  // recorded build and this frame had zero host-sampled row overrides (then
  // every `rowOf` row equals its resolver row, which the version token proved
  // unchanged).
  //
  // M937: the credential fast path is a subset of the baseline reuse. Whenever
  // the fast path cannot be proven safe (token missing, version or
  // `renderOnly` mismatch, or any sampled-row override on either frame) the
  // function falls back to the baseline `matchStageTreeInputs` whole-tree
  // validation instead of returning null: if the tree still matches the
  // recorded snapshot the staged plan is reused exactly as before the token.
  // Only a genuinely changed tree returns null and triggers a full rebuild.
  const tokenMatches = token !== null
    && token.renderOnly === true
    && typeof c.tokenProviderVersion === 'string'
    && token.providerVersion === c.tokenProviderVersion;
  const tokenFastPath = tokenMatches
    && token.noSampledOverrides === true
    && hsStats !== null
    && hsStats.overridesApplied === 0
    && c.tokenNoOverrides === true;
  if (!tokenFastPath) {
    if (!matchStageTreeInputs(input.root, input, hs.rowOf, c)) return null;
  }

  const tablesV2 = isObjectLike(input.styleRecordV2SideTables) ? input.styleRecordV2SideTables : null;
  const hsNorm = normalizeHostSampledAnimation(hs, { nodeId: -1 });
  const ust = computePreparedUst1Words(tablesV2, hsNorm, planEnv);
  return {
    ...c.prepared,
    ust1Words: ust.ust1Words,
    sampledSideTables: ust.sampledSideTables,
    animationMeta: hsNorm ? hsNorm.animationMeta : null,
    transitionMeta: hsNorm ? hsNorm.transitionMeta : null,
    hostSamplerStats: hsNorm ? hsNorm.stats : null,
    stats: {
      ...c.prepared.stats,
      sideTableWords: ust.ust1Words !== null ? ust.ust1Words.length : EMPTY_UST1_WORDS.length,
      hostSampledSideTables: ust.sampledSideTables ? 1 : 0,
      animationMetaPresent: hsNorm && hsNorm.animationMeta !== null ? 1 : 0,
      transitionMetaPresent: hsNorm && hsNorm.transitionMeta !== null ? 1 : 0,
    },
  };
}

export function preparePlanInput(input, env = {}) {
  if (!isObjectLike(input) || !isPlainRecord(input)) {
    throw coreError('render-plan core build input must be a plain object', RENDER_PLAN_CORE_ERROR.INVALID_INPUT);
  }
  if (!isObjectLike(input.root)) {
    throw coreError('render-plan core build input requires root', RENDER_PLAN_CORE_ERROR.INVALID_INPUT, { field: 'root' });
  }
  // W3.5 S5: v2-only staging. `styleOf` may be omitted or return null when a
  // StyleRecord v2 provider (`styleRecordV2Of` / `getStyleRecordV2`) supplies
  // the 128-word rows; staging normalizes from the v2 row + side tables alone
  // (`normalizeStyle(null, ..., { words, tables })`). With neither a styleOf
  // function nor a v2 provider the input still fails closed.
  const rawRowOf = typeof input.styleRecordV2Of === 'function'
    ? input.styleRecordV2Of
    : (typeof input.getStyleRecordV2 === 'function' ? input.getStyleRecordV2 : null);
  if (typeof input.styleOf !== 'function' && rawRowOf === null) {
    throw coreError(
      'render-plan core build input requires styleOf(node) or a StyleRecord v2 provider (styleRecordV2Of/getStyleRecordV2)',
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { field: 'styleOf' },
    );
  }
  if (present(input.viewport) && !isPlainRecord(input.viewport)) {
    throw coreError('render-plan core build viewport must be an object', RENDER_PLAN_CORE_ERROR.INVALID_VIEWPORT);
  }
  const viewport = normalizeViewport(input.viewport);
  // M388 S2f: build-wide gradient context normalized with the JS
  // `normalizeRootFontSize` / `normalizeRepeatTileLimit` semantics (root font
  // size finite and >= 0, default 16; tile budget finite and >= 1 floored and
  // clamped to 4096, default 512). Staged through `air_render_set_context` on
  // abi-v6 cores.
  const rootFontSizeRaw = input.rootFontSize;
  const rootFontSize = typeof rootFontSizeRaw === 'number' && Number.isFinite(rootFontSizeRaw) && rootFontSizeRaw >= 0
    ? rootFontSizeRaw
    : DEFAULT_ROOT_FONT_SIZE;
  const repeatTilesRaw = input.maxGradientRepeatTiles;
  const maxGradientRepeatTiles = typeof repeatTilesRaw === 'number' && Number.isFinite(repeatTilesRaw) && repeatTilesRaw >= 1
    ? Math.min(MAX_GRADIENT_REPEAT_TILES, Math.max(1, Math.floor(repeatTilesRaw)))
    : DEFAULT_MAX_GRADIENT_REPEAT_TILES;
  // M315 S2b: parse `input.pseudoElements` (descriptor array/Set, Map,
  // pseudo-keyed record, single descriptor or per-origin resolver function)
  // into descriptor entries; a resolver function is collected after the tree
  // walk in JS paint order.
  const pseudoBucketsByNode = new Map();
  const pseudoBucketsByNodeId = new Map();
  const pseudoParseState = { sequence: 0 };
  let pseudoResolverFn = null;
  const pseudoInputRaw = input.pseudoElements;
  if (typeof pseudoInputRaw === 'function') {
    pseudoResolverFn = pseudoInputRaw;
  } else if (pseudoInputRaw !== undefined && pseudoInputRaw !== null) {
    const initialPseudoEntries = [];
    appendPseudoValueAdapter(pseudoInputRaw, null, null, initialPseudoEntries, pseudoParseState, new Set());
    registerPseudoEntriesAdapter(initialPseudoEntries, pseudoBucketsByNode, pseudoBucketsByNodeId);
  }
  const hostSampledAnimation = normalizeHostSampledAnimation(input.hostSampledAnimation, { nodeId: -1 });
  const hostSamplingActive = hostSampledAnimation !== null && hostSampledAnimation.active === true;
  const animationSamplingActive = hostSampledAnimation === null ? hasAnimationSamplingInput(input) : false;
  let segments = env.segments === undefined ? null : env.segments;
  if (segments === null && present(input.segments)) segments = input.segments;
  const normalizedSegments = segments === null ? null : normalizeSegmentsInput(segments, env);

  const styleOf = typeof input.styleOf === 'function' ? input.styleOf : null;
  const layoutOf = typeof input.layoutOf === 'function' ? input.layoutOf : defaultLayoutOf;
  const extrasOf = typeof input.boxExtrasOf === 'function'
    ? input.boxExtrasOf
    : (typeof input.getBoxExtras === 'function' ? input.getBoxExtras : null);
  const rawTablesInput = input.styleRecordV2SideTables !== undefined
    ? input.styleRecordV2SideTables
    : (input.sideTablesV2 !== undefined ? input.sideTablesV2 : null);
  let tablesV2 = null;
  if (typeof rawTablesInput === 'function') {
    try {
      const value = rawTablesInput();
      if (isObjectLike(value)) tablesV2 = value;
    } catch (_sideTablesV2Error) {
      tablesV2 = null;
    }
  } else if (isObjectLike(rawTablesInput)) {
    tablesV2 = rawTablesInput;
  }
  const legacySideTables = isObjectLike(input.sideTables) ? input.sideTables : null;
  const backgroundLayersProvider = typeof input.backgroundLayersOf === 'function'
    ? input.backgroundLayersOf
    : (typeof input.getBackgroundLayers === 'function' ? input.getBackgroundLayers : null);
  const pseudoBackgroundLayersProvider = typeof input.pseudoBackgroundLayersOf === 'function'
    ? input.pseudoBackgroundLayersOf
    : (typeof input.getPseudoBackgroundLayers === 'function' ? input.getPseudoBackgroundLayers : null);
  const pseudoBoxExtrasProvider = typeof input.pseudoBoxExtrasOf === 'function'
    ? input.pseudoBoxExtrasOf
    : (typeof input.getPseudoBoxExtras === 'function' ? input.getPseudoBoxExtras : null);
  const providerLayerCache = new Map();
  const providerPseudoLayerCache = new Map();
  function readProviderBackgroundLayers(node) {
    if (!backgroundLayersProvider) return null;
    if (providerLayerCache.has(node)) return providerLayerCache.get(node);
    let value = null;
    try {
      const raw = backgroundLayersProvider(node);
      if (Array.isArray(raw) && raw.length > 0) value = raw;
    } catch (_providerLayersError) {
      value = null;
    }
    providerLayerCache.set(node, value);
    return value;
  }
  function readProviderPseudoBackgroundLayers(node, pseudo) {
    if (!pseudoBackgroundLayersProvider) return null;
    let byPseudo = providerPseudoLayerCache.get(node);
    if (!byPseudo) {
      byPseudo = new Map();
      providerPseudoLayerCache.set(node, byPseudo);
    }
    if (byPseudo.has(pseudo)) return byPseudo.get(pseudo);
    let value = null;
    try {
      const raw = pseudoBackgroundLayersProvider(node, pseudo);
      if (Array.isArray(raw) && raw.length > 0) value = raw;
    } catch (_providerPseudoLayersError) {
      value = null;
    }
    byPseudo.set(pseudo, value);
    return value;
  }
  function readPseudoBoxExtras(node, pseudo) {
    if (!pseudoBoxExtrasProvider) return null;
    try {
      const raw = pseudoBoxExtrasProvider(node, pseudo);
      return raw && typeof raw === 'object' ? raw : null;
    } catch (_pseudoBoxExtrasError) {
      return null;
    }
  }
  const textProvider = typeof input.textRunsProvider === 'function'
    ? input.textRunsProvider
    : (typeof input.fontGlyphsOf === 'function' ? input.fontGlyphsOf : null);
  let svgResolver = null;
  if (typeof input.svgResourceOf === 'function') svgResolver = input.svgResourceOf;
  else if (input.svgRegistry && typeof input.svgRegistry.get === 'function') svgResolver = (node) => input.svgRegistry.get(node);
  else if (typeof input.getSvgResource === 'function') svgResolver = input.getSvgResource;
  else if (input.resourceMap && typeof input.resourceMap.svgResourceOf === 'function') svgResolver = input.resourceMap.svgResourceOf;

  const nodes = [];
  const styleRows = [];
  const runStage = { words: new Uint32Array(0), count: 0 };
  const glyphStage = { words: new Uint32Array(0), count: 0 };
  const runsInfo = [];
  const nodeTextShadowMeta = new Map();
  const pseudoItemMeta = new Map();
  const pseudoTextShadowMeta = new Map();
  // M368 S2d: resource staging is only enabled when the bound core exposes
  // the abi-v5 export surface (adapter passes `s2dAvailable`); without it the
  // pre-scan keeps rejecting IMG/SVG/background-image resources.
  const s2dEnabled = env.s2dAvailable === true;
  // M377 S2e: blend-row staging + group/filter-state decode are only enabled
  // when the bound core exposes the abi-v4 export surface (`s2eAvailable`);
  // without it the mix-blend-mode / isolation pre-scan keeps failing closed.
  const s2eEnabled = env.s2eAvailable === true;
  // M388 S2f: the abi-v6 export surface (`s2fAvailable`) enables context
  // staging + bg-layer-info mirror decode; without it the kernel's feature
  // 19/22/23 fail-closed codes stay in force and no S2f export is called.
  const s2fEnabled = env.s2fAvailable === true;
  // M502 GEOM-1: the abi-v8 clip-refbox exports enable per-node reference-box
  // staging (`air_render_set_clip_refbox`); without them the kernel resolves
  // clip shapes against the UST1 clip row's stored refBox.
  const clipRefboxEnabled = env.clipRefboxAvailable === true;
  // M531: style kernel per-node clip reference-box map (`[nodeIndex, code]`
  // rows read from `air_style_clip_refbox_map_ptr` / `_len` once per build as
  // a dense Uint8Array lookup). Only consulted for kernel-resolved style rows
  // whose WeakMap keyword side channel is empty; absence from the map (0 or
  // out of range) is the CSS default border-box.
  const styleRefboxMap = env.styleRefboxMap instanceof Uint8Array ? env.styleRefboxMap : null;
  const resourceMapInput = input.resourceMap !== undefined && input.resourceMap !== null ? input.resourceMap : null;
  // nodeId -> { quadKind, resourceId, src, resource, natural, normalized, rect }
  const s2dNodeBindings = new Map();
  // M1439 parity: the synthetic "……" U+2026 provider probe is memoized per
  // font style per plan (same signature as the JS walker's ellipsisGlyphMemo).
  const ellipsisProbeMemo = new Map();
  const stats = {
    nodes: 0,
    styleRows: 0,
    runs: 0,
    glyphs: 0,
    strippedHostOwnedWords: 0,
    rev1DowngradedRows: 0,
    sideTableWords: 0,
    pseudoNodes: 0,
    hostSampledRows: 0,
    hostSampledSideTables: 0,
    animationMetaPresent: 0,
    transitionMetaPresent: 0,
    resourceRows: 0,
    blendRows: 0,
    blendNonDefaultRows: 0,
    v2OnlyRows: 0,
  };
  stats.bakedTransformRows = 0;
  stats.legacyTransformRows = 0;
  stats.legacyTransformOverride = 0;
  let guard = 0;

  function safeStyleOf(node) {
    if (styleOf === null) return null;
    try {
      const value = styleOf(node);
      return value === undefined ? null : value;
    } catch (_styleOfError) {
      return null;
    }
  }
  function readExtras(node) {
    if (!extrasOf) return undefined;
    try {
      return extrasOf(node);
    } catch (_extrasError) {
      return undefined;
    }
  }
  function readLayout(node) {
    try {
      return layoutOf(node);
    } catch (_layoutError) {
      return null;
    }
  }
  function readRow(node) {
    if (rawRowOf) {
      try {
        const row = rawRowOf(node, null);
        if (present(row)) return row;
      } catch (_rowError) {
        // fall through to node stamp
      }
    }
    const stamped = safeGet(node, 'styleRecordV2');
    return present(stamped) ? stamped : null;
  }
  function readPseudoRow(originNode, pseudo, entry) {
    if (entry && entry.descriptorStyleRecordV2 !== undefined) return entry.descriptorStyleRecordV2;
    if (rawRowOf) {
      try {
        const row = rawRowOf(originNode, pseudo);
        if (present(row)) return row;
      } catch (_pseudoRowError) {
        // fall through to descriptor/node stamp
      }
    }
    const descriptorRow = entry && entry.descriptor ? safeGet(entry.descriptor, 'styleRecordV2') : undefined;
    return isStyleV2WordsAdapter(descriptorRow) ? descriptorRow : null;
  }
  // M368 S2d: collect the node-bound resource row for an element (IMG
  // attributes.src or inline SVG bridge key). SVG wins when both predicates
  // hold, mirroring the JS oracle's `isSvgElementNode ? ... : isImageNode`
  // branch; unresolved resources stage no row (JS emits no quad).
  function collectS2dNodeBinding(node, nodeId, rect, normalized) {
    if (nodeId < 0) return;
    if (isSvgNodeAdapter(node)) {
      const key = svgKeyAdapter(svgResolver, node);
      if (key === null) return;
      const resource = resolveResourceAdapter(resourceMapInput, key);
      if (!resource) return;
      s2dNodeBindings.set(nodeId, {
        quadKind: RESOURCE_QUAD_KIND.SVG,
        resourceId: key,
        src: resource.src,
        resource,
        natural: null,
        rect,
        normalized,
      });
      return;
    }
    const tag = typeof node.tagName === 'string' ? node.tagName : '';
    const isImage = tag === 'IMG'
      || (Number.isInteger(node.flags) && (node.flags & NODE_FLAGS.IS_IMAGE) !== 0);
    if (!isImage) return;
    const src = attributeOfAdapter(node, 'src');
    if (src === null) return;
    const resource = resolveResourceAdapter(resourceMapInput, src);
    if (!resource) return;
    s2dNodeBindings.set(nodeId, {
      quadKind: RESOURCE_QUAD_KIND.IMG,
      resourceId: src,
      src: resource.src,
      resource,
      natural: naturalSizeOfAdapter(resource, node),
      rect,
      normalized,
    });
  }
  function failAnimationPreScan(message, details) {
    failPreScan(message, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION, details);
  }
  function readHostSampledRow(node, pseudo, nodeId) {
    if (!hostSamplingActive || hostSampledAnimation.rowOf === null) return null;
    let value;
    try {
      value = hostSampledAnimation.rowOf(node, pseudo);
    } catch (error) {
      if (error instanceof RenderPlanCoreError) throw error;
      throw coreError(
        `host animation sampler rowOf(${nodeId}${pseudo ? `, ${pseudo}` : ''}) threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
        { nodeId, field: 'hostSampledAnimation.rowOf', ...(pseudo ? { pseudo } : {}), cause: error },
      );
    }
    if (value === undefined || value === null) return null;
    const raw = isPlainRecord(value) ? value.row : value;
    if (raw === undefined || raw === null) return null;
    const words = coerceStyleWords(raw);
    if (words === null) {
      failAnimationPreScan(
        `host animation sampler returned a malformed sampled row for node ${nodeId}${pseudo ? ` pseudo ${pseudo}` : ''} (expected 128 finite u32 words)`,
        { nodeId, reason: 'sampled-row-invalid', feature: 'animations', ...(pseudo ? { pseudo } : {}) },
      );
    }
    return words;
  }
  const hostSamplingEnabled = hostSamplingActive && hostSampledAnimation !== null;
  function stageStyleRow(rawRow, nodeId, node, pseudo) {
    const resolverInfo = memoizeNormalizeRowForKernel(rawRow, env.coreAbiVersion, nodeId);
    let staged = resolverInfo;
    if (hostSamplingEnabled && node !== null && node !== undefined) {
      const sampledRaw = readHostSampledRow(node, pseudo, nodeId);
      if (sampledRaw !== null) {
        if ((sampledRaw[116] >>> 0) !== 0) {
          const pseudoSuffix = pseudo ? ` pseudo ${pseudo}` : '';
          failAnimationPreScan(
            `host-sampled style row for node ${nodeId}${pseudoSuffix} still carries animation/transition side rows (word 116); sampled rows must have word 116 zeroed`,
            { nodeId, reason: 'sampled-row-has-animations-ref', feature: 'animations', ...(pseudo ? { pseudo } : {}) },
          );
        }
        staged = memoizeNormalizeRowForKernel(sampledRaw, env.coreAbiVersion, nodeId);
        stats.hostSampledRows += 1;
      } else if ((resolverInfo.original[116] >>> 0) !== 0) {
        const pseudoSuffix = pseudo ? ` pseudo ${pseudo}` : '';
        failAnimationPreScan(
          `render-plan core staging requires host-sampled styles; node ${nodeId}${pseudoSuffix} carries animation/transition side rows (word 116) but the host sampler returned no row`,
          { nodeId, reason: 'no-host-sampled-row', feature: 'animations', ...(pseudo ? { pseudo } : {}) },
        );
      }
    }
    styleRows.push(staged.row);
    stats.strippedHostOwnedWords += staged.stripped;
    if (staged.revDowngraded) stats.rev1DowngradedRows += 1;
    return {
      index: styleRows.length - 1,
      row: staged.row,
      originalRow: resolverInfo.original,
      // M502: the exact caller-owned 128-word row instance (resolver-emitted
      // Uint32Array) so per-node WeakMap state (clip geometry-box keyword)
      // stays reachable after the kernel staging copy is sliced.
      sourceRow: rawRow instanceof Uint32Array ? rawRow : null,
    };
  }
  // W3.5 S5: a null raw style (styleOf omitted / returned null) or a raw
  // StyleRecord v2 row normalizes from the v2 row + side tables alone. On that
  // path a rejected row/ref must fail closed typed instead of silently
  // degrading to the default normalized style.
  function usesV2OnlyNormalization(rawStyle) {
    return rawStyle === null || rawStyle === undefined || isStyleV2WordsAdapter(rawStyle);
  }
  function safeNormalize(rawStyle, extras, v2Ctx, nodeId = -1, pseudo = null) {
    try {
      const style = normalizeStyle(v2Ctx && v2Ctx.words ? null : rawStyle, legacySideTables, extras, v2Ctx);
      return v2Ctx && v2Ctx.words ? mergeV2HostExtrasFields(style, extras, v2Ctx.words) : style;
    } catch (error) {
      if (usesV2OnlyNormalization(rawStyle) && v2Ctx && v2Ctx.words) {
        failStyle(nodeId, 'v2-normalize-failed', {
          ...(pseudo ? { pseudo } : {}),
          normalizeCode: error && typeof error.code === 'string' ? error.code : null,
          normalizeField: error && typeof error.field === 'string' ? error.field : null,
          cause: error,
        });
      }
      return normalizeStyle(null, legacySideTables, extras, undefined);
    }
  }
  function recordNodeTextShadowMeta(rec) {
    if (rec.nodeId < 0) return;
    if (nodeTextShadowMeta.has(rec.nodeId)) {
      nodeTextShadowMeta.set(rec.nodeId, null);
      return;
    }
    nodeTextShadowMeta.set(rec.nodeId, {
      opacity: rec.accumulatedOpacity,
      layers: rec.inheritedTextShadow,
    });
  }
  let walkChildrenMode = 0;
  let walkKids = null;
  function walk(node, parentRec, ancestors, ancLen) {
    guard += 1;
    if (guard > 200000) {
      throw coreError('render-plan core staging tree walk exceeded node guard', RENDER_PLAN_CORE_ERROR.INVALID_INPUT);
    }
    if (!isObjectLike(node)) return null;
    const nodeId = nodeIdOf(node);
    const rawStyle = safeStyleOf(node);
    const extras = readExtras(node);
    const rawLayout = readLayout(node);
    const rect = normalizeRect(rawLayout);
    const isText = isTextNodeNode(node);
    if (!isText) {
      // Non-element DOM nodes (comment 8, doctype 10, fragment 11, CDATA 4)
      // carry no StyleRecord v2 row and emit no paint items; walk any
      // children with the current ancestor context instead of failing closed.
      // Only an explicit non-element nodeType takes this path: fixtures without
      // a numeric nodeType keep the element contract.
      const nodeType = node.nodeType;
      if (typeof nodeType === 'number' && nodeType !== 1) {
        const kids = childrenOf(node);
        if (kids.length > 0) {
          walkKids = kids;
          walkChildrenMode = 1;
        }
        return null;
      }
      const rawRow = readRow(node);
      if (rawRow === null || rawRow === undefined) failStyle(nodeId, 'missing-style-record-v2');
      const styleInfo = stageStyleRow(rawRow, nodeId, node, null);
      // AD-vis (M346 parity): word 87 computed visibility from the staged row
      // (host-sampled rows included; the kernel decodes the staged row).
      // Hidden elements skip their own paint (JS `visible` gate / kernel
      // `visibility_hidden`) but still walk children, so pre-scan is gated per
      // node and the walk continues below.
      const hidden = rowIsHidden(styleInfo.row);
      const resolvedTransform = readResolvedTransform(rawLayout);
      if (animationSamplingActive && (styleInfo.originalRow[116] >>> 0) !== 0) {
        failPreScan(
          `render-plan core staging requires host-sampled styles; node ${nodeId} carries animation/transition side rows (word 116) with active sampling inputs`,
          RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
          { nodeId, feature: 'animations' },
        );
      }
      const normalized = safeNormalize(rawStyle, extras, { words: styleInfo.originalRow, tables: tablesV2 }, nodeId);
      if (usesV2OnlyNormalization(rawStyle)) stats.v2OnlyRows += 1;
      // A display:none or visibility-hidden node paints nothing; the JS walk
      // and the kernel both skip paint-only pre-scan/staging for it.
      const paintSkipped = hidden || normalized.display === DISPLAY_NONE;
      if (!paintSkipped && !s2dEnabled) checkNodeResources(node, nodeId, svgResolver);
      // Nodes that paint nothing never consult the backgroundLayers provider
      // (JS resolves it inside paintBoxSurface).
      const providerLayers = paintSkipped ? null : readProviderBackgroundLayers(node);
      checkStyleSupport({
        nodeId,
        normalized,
        rawStyle,
        extras,
        row: styleInfo.row,
        rawLayout,
        providerLayers,
        allowResources: s2dEnabled,
        allowBlend: s2eEnabled,
        hidden: paintSkipped,
        tables: tablesV2,
      });
      // M377 S2e: stage the per-node blend / isolation pair from the normalized
      // style (display:none elements skip validation like the JS walker, which
      // returns before resolveBlendIsolationForStyle). Hidden elements still
      // validate the keyword pair like JS `resolveBlendIsolationForStyle`
      // (called before the visibility early-return); the kernel emits no group
      // boundary for them (`group_emitted` requires `visible`).
      const blend = s2eEnabled && normalized.display !== DISPLAY_NONE
        ? resolveBlendPairForStaging({ nodeId, normalized, rawStyle, extras })
        : null;
      // AD-baked: a painted layout `resolvedTransform` needs a staged transform
      // row ref (word 110) so the adapter can append the resolved-matrix row.
      // Hidden elements ignore their transform like display:none (the JS walk
      // only consumes the matrix for own paint / group, both skipped).
      if (resolvedTransform !== null
        && normalized.display !== DISPLAY_NONE
        && !hidden
        && (styleInfo.row[110] >>> 0) === 0) {
        failStyle(nodeId, 'resolved-transform-without-row');
      }
      // M268 S2c element-level text paint inheritance context.
      let ownDecoration = null;
      if (normalized.textDecoration && typeof normalized.textDecoration === 'object'
        && Array.isArray(normalized.textDecoration.lines) && normalized.textDecoration.lines.length > 0) {
        ownDecoration = resolveDecorationMeta(normalized.textDecoration, normalized.color);
      }
      const inheritedDecoration = ownDecoration || (parentRec ? parentRec.inheritedDecoration : null);
      const ownSelection = normalized.selectionStyle ? cloneSelectionRecord(normalized.selectionStyle) : null;
      const inheritedSelection = ownSelection || (parentRec ? parentRec.inheritedSelection : null);
      // AD-vis: the JS walker publishes `activeTextGradient` only inside
      // `if (visible && rect ...)`, so a hidden element must not publish its
      // clipped-text gradient frame to descendants; children keep inheriting
      // the nearest visible ancestor's frame.
      let clipTextGradient = null;
      if (!paintSkipped && normalized.backgroundClip === 'text') {
        const row = styleInfo.originalRow;
        const row114 = row ? (row[114] >>> 0) : 0;
        if (row114 !== 0 || (Array.isArray(normalized.backgroundLayers) && normalized.backgroundLayers.length > 0)) {
          if (clipTextSingleGradientLayer(clipTextBackgroundLayersFor(normalized, row, tablesV2)) === null) {
            failText(nodeId, 'background-clip-text-layers');
          }
        }
        const gradientSource = clipTextGradientSourceFor(normalized, row, tablesV2);
        if (gradientSource === null) {
          if ((normalized.gradRef !== null && normalized.gradRef !== undefined)
            || (row && (row[108] >>> 0) !== 0)) {
            failText(nodeId, 'background-clip-text-gradient-ref');
          }
        } else if (rect && rect.w > 0 && rect.h > 0) {
          const frame = [rect.x, rect.y, rect.w, rect.h];
          const built = buildTextGradient(gradientSource, frame, nodeId);
          if (built) {
            styleRows.push(built.row);
            clipTextGradient = { ref: styleRows.length, normalized: built.normalized, frame: built.frame };
          }
        }
      }
      const inheritedTextGradient = clipTextGradient || (parentRec ? parentRec.inheritedTextGradient : null);
      const ownClips = (normalized.overflowX !== undefined && (normalized.overflowX >>> 0) !== 0)
        || (normalized.overflowY !== undefined && (normalized.overflowY >>> 0) !== 0);
      // Ancestor overflow clip in layout space (mirrors the JS walker's
      // `contentClipRect`: the padding box of an overflow-clipping element
      // intersected with the parent clip). Ellipsized text clamps its right
      // edge to this clip instead of failing closed.
      const hasClip = ownClips || (parentRec ? parentRec.hasClip === true : false);
      const parentClip = parentRec ? parentRec.clipRect : null;
      let clipRect = parentClip;
      if (ownClips && rect) {
        const bw = Array.isArray(normalized.borderWidths) ? normalized.borderWidths : [0, 0, 0, 0];
        const top = finiteOr(bw[0], 0);
        const right = finiteOr(bw[1], 0);
        const bottom = finiteOr(bw[2], 0);
        const left = finiteOr(bw[3], 0);
        const own = {
          x: rect.x + left,
          y: rect.y + top,
          w: Math.max(0, rect.w - left - right),
          h: Math.max(0, rect.h - top - bottom),
        };
        // A degenerate own clip (zero width/height) adds no clamp beyond the
        // parent clip; the kernel's own content clip still culls items.
        if (own.w > 0 && own.h > 0) {
          if (!parentClip) {
            clipRect = own;
          } else {
            const x = Math.max(own.x, parentClip.x);
            const y = Math.max(own.y, parentClip.y);
            const rightEdge = Math.min(own.x + own.w, parentClip.x + parentClip.w);
            const bottomEdge = Math.min(own.y + own.h, parentClip.y + parentClip.h);
            clipRect = { x, y, w: Math.max(0, rightEdge - x), h: Math.max(0, bottomEdge - y) };
          }
        }
      }
      // M296 S2i-0: f64 opacity accumulation + effective raw text-shadow layers
      // (mirrors the JS walker's ctx.opacity / inheritedTextShadow) so the
      // text-shadow table reattach can recompute layer alpha in f64 instead of
      // keeping the kernel table's f32-rounded alpha.
      const accumulatedOpacity = clamp01((parentRec ? parentRec.accumulatedOpacity : 1) * normalized.opacity);
      const ownTextShadow = Array.isArray(normalized.textShadowRef) && normalized.textShadowRef.length > 0
        ? normalized.textShadowRef
        : null;
      const inheritedTextShadow = ownTextShadow || (parentRec ? parentRec.inheritedTextShadow : null);
      const rec = {
        index: nodes.length,
        node,
        nodeId,
        kind: 0,
        parentIndex: parentRec ? parentRec.index : -1,
        resolvedTransform,
        styleRowIndex: styleInfo.index,
        stagedRow: styleInfo.row,
        originalRow: styleInfo.originalRow,
        runRow: 0xffffffff,
        rect,
        hasRect: rect !== null,
        children: [],
        normalized,
        rawStyle,
        inheritedDecoration,
        inheritedSelection,
        inheritedTextGradient,
        hasClip,
        clipRect,
        accumulatedOpacity,
        inheritedTextShadow,
        s2dProviderLayers: providerLayers,
        blend,
        hidden,
        clipExtras: extras,
        styleSourceRow: styleInfo.sourceRow,
      };
      nodes.push(rec);
      recordNodeTextShadowMeta(rec);
      if (s2dEnabled && normalized.display !== DISPLAY_NONE && !hidden) {
        collectS2dNodeBinding(node, nodeId, rect, normalized);
      }      if (normalized.display === DISPLAY_NONE) return rec;
      const kids = childrenOf(node);
      if (kids.length > 0) {
        walkKids = kids;
        walkChildrenMode = 2;
      }
      return rec;
    }
    // Text node.
    let styleInfo = null;
    let shared = false;
    const ownRawRow = readRow(node);
    if (ownRawRow !== null && ownRawRow !== undefined) {
      styleInfo = stageStyleRow(ownRawRow, nodeId, undefined, null);
    } else if (parentRec && (rawStyle === null || parentRec.rawStyle === rawStyle)) {
      styleInfo = { index: parentRec.styleRowIndex, row: parentRec.stagedRow, originalRow: parentRec.originalRow };
      shared = true;
    } else if (rawStyle !== null) {
      for (let i = ancLen - 1; i >= 0; i -= 1) {
        const ancestor = ancestors[i];
        if (ancestor.rawStyle === rawStyle) {
          styleInfo = { index: ancestor.styleRowIndex, row: ancestor.stagedRow, originalRow: ancestor.originalRow };
          shared = true;
          break;
        }
      }
    }
    if (styleInfo === null) failStyle(nodeId, 'missing-style-record-v2');
    // AD-vis (M346 parity): word 87 computed visibility. The JS walker
    // (`visitTextNode`) returns on a hidden text node before calling the text
    // provider; the kernel `visit_text_node` returns right after style decode
    // (and before side refs / run emission). Stage a bare text node with no
    // runs (`runRow` NONE) so neither provider nor pre-scan runs.
    const hidden = rowIsHidden(styleInfo.row);
    if (!hidden && !s2dEnabled) checkNodeResources(node, nodeId, svgResolver);
    const v2Ctx = styleInfo.originalRow ? { words: styleInfo.originalRow, tables: tablesV2 } : undefined;
    const ownNormalized = safeNormalize(rawStyle, extras, v2Ctx, nodeId);
    if (usesV2OnlyNormalization(rawStyle) && v2Ctx) stats.v2OnlyRows += 1;
    const parentRawStyle = parentRec ? parentRec.rawStyle : null;
    const parentStyle = parentRec ? parentRec.normalized : null;
    // W3.5 S5: in v2-only staging `rawStyle` is null, so the JS walker's raw
    // record identity check maps to the staged v2 row identity: a text node
    // that shares its parent's row inherits the parent normalized style, a
    // distinct own row normalizes from itself.
    const sharesParentRow = parentRec ? styleInfo.originalRow === parentRec.originalRow : false;
    const effectiveStyle = rawStyle !== null
      ? ((rawStyle === parentRawStyle && parentStyle) ? parentStyle : ownNormalized)
      : (sharesParentRow && parentStyle
        ? parentStyle
        : (ownNormalized || parentStyle || safeNormalize(null, extras, undefined, nodeId)));
    if (hidden) {
      const rec = {
        index: nodes.length,
        node,
        nodeId,
        kind: 1,
        parentIndex: parentRec ? parentRec.index : -1,
        styleRowIndex: styleInfo.index,
        stagedRow: styleInfo.row,
        originalRow: styleInfo.originalRow,
        runRow: 0xffffffff,
        rect,
        hasRect: rect !== null,
        children: [],
        normalized: effectiveStyle,
        rawStyle,
        sharedRow: shared,
        paintsText: false,
        textPaintRef: 0,
        accumulatedOpacity: clamp01(parentRec ? parentRec.accumulatedOpacity : 1),
        inheritedTextShadow: parentRec ? parentRec.inheritedTextShadow : null,
        hidden: true,
      };
      nodes.push(rec);
      return rec;
    }
    checkStyleSupport({
      nodeId,
      normalized: effectiveStyle,
      rawStyle,
      extras,
      row: styleInfo.row,
      rawLayout,
      allowResources: s2dEnabled,
      allowBlend: s2eEnabled,
    });
    let raw = null;
    const providerCtx = {
      node,
      style: effectiveStyle,
      rawStyle,
      rect,
      viewport: { width: viewport.width, height: viewport.height },
    };
    if (textProvider) {
      try {
        raw = textProvider(node, providerCtx);
      } catch (error) {
        throw coreError(
          `render-plan core text provider threw for node ${nodeId}: ${errorText(error)}`,
          RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
          { nodeId, cause: error },
        );
      }
    }
    checkRawRunFields(raw, nodeId);
    const runs = normalizeTextRuns(node, raw, rect);
    checkNormalizedRuns(runs, nodeId);
    // M268 S2c node-level text metadata (selection record + text gradient).
    const ownDecoration = (effectiveStyle.textDecoration && typeof effectiveStyle.textDecoration === 'object'
      && Array.isArray(effectiveStyle.textDecoration.lines) && effectiveStyle.textDecoration.lines.length > 0)
      ? resolveDecorationMeta(effectiveStyle.textDecoration, effectiveStyle.color)
      : null;
    const nodeDecoration = ownDecoration || (parentRec ? parentRec.inheritedDecoration : null);
    const ownSelection = effectiveStyle.selectionStyle ? cloneSelectionRecord(effectiveStyle.selectionStyle) : null;
    const nodeSelection = ownSelection || (parentRec ? parentRec.inheritedSelection : null);
    const nodeTextGradient = parentRec ? parentRec.inheritedTextGradient : null;
    let selectionRef = 0;
    if (nodeSelection) {
      styleRows.push(buildSelectionRow(nodeSelection));
      selectionRef = styleRows.length;
    }
    const gradientRef = nodeTextGradient ? nodeTextGradient.ref : 0;
    let textPaintRef = 0;
    if (selectionRef !== 0 || gradientRef !== 0) {
      styleRows.push(buildTextPaintRow({ selectionRef, gradientRef }));
      textPaintRef = styleRows.length;
    }
    // M268 S2c ellipsis layout contract: layout-flagged nowrap text node with
    // a content-width edge. A layout whose edge is clipped to an ancestor
    // overflow clip uses the clip's right edge (mirrors the JS walker).
    let ellipsisContext = null;
    if (rawLayout && typeof rawLayout === 'object' && !Array.isArray(rawLayout)
      && safeGet(rawLayout, 'ellipsis') === true && rect) {
      const whiteSpace = effectiveStyle.whiteSpace;
      const softWrap = whiteSpace === 'normal' || whiteSpace === 'pre-wrap' || whiteSpace === 'prewrap'
        || whiteSpace === 'pre-line' || whiteSpace === 'preline' || whiteSpace === 'break-spaces';
      if (!softWrap) {
        const rawContentW = safeGet(rawLayout, 'contentW');
        const rawContentX = safeGet(rawLayout, 'contentX');
        const contentW = typeof rawContentW === 'number' && Number.isFinite(rawContentW) && rawContentW >= 0 ? rawContentW : null;
        const contentX = typeof rawContentX === 'number' && Number.isFinite(rawContentX) ? rawContentX : null;
        let edge = contentW !== null ? (contentX !== null ? contentX : rect.x) + contentW : rect.x + rect.w;
        const ancestorClip = parentRec ? parentRec.clipRect : null;
        if (ancestorClip) edge = Math.min(edge, ancestorClip.x + ancestorClip.w);
        let ellipsisText = null;
        const rawEllipsisText = safeGet(rawLayout, 'ellipsisText');
        if (typeof rawEllipsisText === 'string') ellipsisText = rawEllipsisText;
        else {
          const linesRaw = safeGet(rawLayout, 'lines');
          if (Array.isArray(linesRaw) && linesRaw[0] && typeof linesRaw[0].text === 'string') {
            ellipsisText = linesRaw[0].text;
          }
        }
        let probeResolved = false;
        let probeMemo = null;
        const s = effectiveStyle;
        let family = '';
        if (Array.isArray(s.fontFamilyList) && s.fontFamilyList.length > 0) {
          let hasFamily = false;
          for (let i = 0; i < s.fontFamilyList.length; i += 1) {
            const name = s.fontFamilyList[i];
            if (typeof name !== 'string') continue;
            family = hasFamily ? `${family},${name}` : name;
            hasFamily = true;
          }
        } else if (typeof s.fontFamilyCss === 'string' && s.fontFamilyCss !== '') {
          family = s.fontFamilyCss;
        } else if (typeof s.fontFamily === 'string') {
          family = s.fontFamily;
        }
        const sizeNum = Number(s.fontSize);
        const weightNum = Number(s.fontWeight);
        const size = Number.isFinite(sizeNum) ? sizeNum : '';
        const weight = Number.isFinite(weightNum) ? weightNum : '';
        const fontStyle = typeof s.fontStyle === 'string' ? s.fontStyle : '';
        const spacingNum = Number(s.letterSpacing);
        const spacing = Number.isFinite(spacingNum) ? spacingNum : 0;
        const fontSig = `${family}|${size}|${weight}|${fontStyle}|${spacing}`;
        const getProbe = () => {
          if (!probeResolved) {
            probeResolved = true;
            if (ellipsisProbeMemo.has(fontSig)) {
              probeMemo = ellipsisProbeMemo.get(fontSig);
            } else {
              probeMemo = probeEllipsisGlyphAdapter(textProvider, providerCtx, rect);
              ellipsisProbeMemo.set(fontSig, probeMemo);
            }
          }
          return probeMemo;
        };
        ellipsisContext = { edge, ellipsisText, getProbe };
      }
    }
    const nodeMetaInfo = {
      selectionRecord: nodeSelection,
      textGradient: nodeTextGradient ? { normalized: nodeTextGradient.normalized, frame: nodeTextGradient.frame } : null,
      fontSize: effectiveStyle.fontSize,
      decorations: [],
      textPaintRef,
    };
    const runMeta = [];
    for (const run of runs) {
      const selectedFlags = selectionFlagsForRunAdapter(run, node);
      let decorationMeta = null;
      if (run.textDecoration !== undefined) {
        let rec = null;
        try {
          rec = normalizeTextDecoration(run.textDecoration, {
            fontSize: effectiveStyle.fontSize,
            rootFontSize: 16,
            currentColor: run.color || effectiveStyle.color,
          });
        } catch (_decoError) {
          rec = null;
        }
        if (rec) decorationMeta = resolveDecorationMeta(rec, run.color || effectiveStyle.color);
      } else if (nodeDecoration) {
        decorationMeta = nodeDecoration;
      }
      let decorationRef = 0;
      let decorationInfo = null;
      if (decorationMeta) {
        styleRows.push(buildDecorationRow(decorationMeta));
        decorationRef = styleRows.length;
        const codes = decorationLineStyleCodes(decorationMeta);
        decorationInfo = {
          record: decorationMeta.record,
          color: decorationMeta.color,
          lineCode: codes.lineCode,
          styleCode: codes.styleCode,
          thickness: decorationMeta.record.thickness,
          offset: decorationMeta.record.offset,
          fontSize: effectiveStyle.fontSize,
        };
        nodeMetaInfo.decorations.push(decorationInfo);
      }
      let ellipsisRef = 0;
      if (ellipsisContext) {
        const resolved = resolveEllipsisDescriptorForRun(run, ellipsisContext);
        if (resolved) {
          styleRows.push(buildEllipsisRow(resolved));
          ellipsisRef = styleRows.length;
        }
      }
      runMeta.push({
        decorationRef,
        ellipsisRef,
        selectedFlags,
        info: { decoration: decorationInfo, ellipsis: ellipsisRef !== 0 },
      });
    }
    const runRow = stageTextRuns({ runs, nodeId, runStage, glyphStage, runsInfo, runMeta, nodeMetaInfo });
    const paintsText = runs.some((run) => Array.isArray(run.glyphs) && run.glyphs.length > 0);
    const distinctOwn = rawStyle !== null
      ? rawStyle !== (parentRec ? parentRec.rawStyle : null)
      : (parentRec ? styleInfo.originalRow !== parentRec.originalRow : false);
    const accumulatedOpacity = clamp01(
      (parentRec ? parentRec.accumulatedOpacity : 1) * (distinctOwn ? effectiveStyle.opacity : 1),
    );
    const ownTextShadow = Array.isArray(effectiveStyle.textShadowRef) && effectiveStyle.textShadowRef.length > 0
      ? effectiveStyle.textShadowRef
      : null;
    const inheritedTextShadow = ownTextShadow || (parentRec ? parentRec.inheritedTextShadow : null);
    const rec = {
      index: nodes.length,
      node,
      nodeId,
      kind: 1,
      parentIndex: parentRec ? parentRec.index : -1,
      styleRowIndex: styleInfo.index,
      stagedRow: styleInfo.row,
      originalRow: styleInfo.originalRow,
      runRow,
      rect,
      hasRect: rect !== null,
      children: [],
      normalized: effectiveStyle,
      rawStyle,
      sharedRow: shared,
      paintsText,
      textPaintRef,
      accumulatedOpacity,
      inheritedTextShadow,
    };
    nodes.push(rec);
    recordNodeTextShadowMeta(rec);
    return rec;
  }

  const walkAncestors = [];
  const walkStackNode = [];
  const walkStackParent = [];
  const walkStackAncLen = [];
  function walkTree(root) {
    walkStackNode[0] = root;
    walkStackParent[0] = null;
    walkStackAncLen[0] = 0;
    let sp = 1;
    let curAncLen = 0;
    while (sp !== 0) {
      sp -= 1;
      const node = walkStackNode[sp];
      const parentRec = walkStackParent[sp];
      const ancLen = walkStackAncLen[sp];
      if (curAncLen !== ancLen) {
        walkAncestors.length = ancLen;
        curAncLen = ancLen;
      }
      walkChildrenMode = 0;
      const rec = walk(node, parentRec, walkAncestors, ancLen);
      if (rec !== null && parentRec !== null) parentRec.children.push(rec.index);
      const mode = walkChildrenMode;
      if (mode !== 0) {
        const kids = walkKids;
        walkKids = null;
        const childParent = mode === 2 ? rec : parentRec;
        let childAncLen = ancLen;
        if (mode === 2) {
          walkAncestors.push(rec);
          childAncLen = ancLen + 1;
          curAncLen = childAncLen;
        }
        const kidCount = kids.length;
        if (kidCount === 1) {
          walkStackNode[sp] = kids[0];
          walkStackParent[sp] = childParent;
          walkStackAncLen[sp] = childAncLen;
          sp += 1;
        } else if (kidCount > 1) {
          for (let i = kidCount - 1; i >= 0; i -= 1) {
            walkStackNode[sp] = kids[i];
            walkStackParent[sp] = childParent;
            walkStackAncLen[sp] = childAncLen;
            sp += 1;
          }
        }
      }
    }
    walkStackNode.length = 0;
    walkStackParent.length = 0;
    walkStackAncLen.length = 0;
    walkAncestors.length = 0;
  }

  walkTree(input.root);
  if (pseudoResolverFn !== null) {
    collectResolverPseudoEntriesAdapter(
      nodes[0],
      pseudoResolverFn,
      pseudoBucketsByNode,
      pseudoBucketsByNodeId,
      pseudoParseState,
      nodes,
    );
  }

  // M307: the render kernel models tree-inherited clip shapes (plan.rs
  // `WalkCtx.inherited_clip_shape` + `stamp_clip_shape`): every item emitted
  // in a clipped subtree inherits the nearest own-or-ancestor resolved shape
  // and is interned into the clip table with INSTANCE_FLAG_CLIP_PATH, so a
  // plain painted descendant is genuinely clipped by the ancestor shape.
  // Verified against the committed dist wasm: a clipped parent plus a painted
  // child emits child items with flags 128 and the parent's clip slot.
  // The inherited shape is own-wins and never intersected with an ancestor
  // shape, and a descendant's own word-111 clip row resolves against that
  // descendant's own box (plan.rs resolve_clip_shape reads the current node's
  // clip_context). A descendant carrying ANY clip ref (shared class,
  // identical declaration, clip-path: inherit) therefore replaces the
  // ancestor shape and paints outside it; fail closed for every painting
  // descendant with a non-zero clip ref. Text descendants share the parent
  // style row but get no clip-refbox row (clipRefboxKindForRecord returns NONE
  // for text), so the kernel resolves their row against the stored viewport
  // refbox instead of the parent polygon; fail closed for painting text
  // descendants as well. The gate runs after pseudo staging (see below) so
  // pseudo descendants (`::before` / `::after`, which the kernel walks as real
  // children of the origin) are covered by the same predicate.
  function stylePaintsItems(style) {
    if (!style || typeof style !== 'object') return false;
    if (Array.isArray(style.bgColor) && style.bgColor[3] > 0) return true;
    if (finiteOr(style.borderWidth, 0) > 0
      && (style.borderStyle >>> 0) !== 0
      && Array.isArray(style.borderColor)
      && style.borderColor[3] > 0) return true;
    if (style.shadowRef !== null && style.shadowRef !== undefined) return true;
    if (Array.isArray(style.textShadowRef) && style.textShadowRef.length > 0) return true;
    if (style.gradRef !== null && style.gradRef !== undefined) return true;
    if (Array.isArray(style.backgroundLayers) && style.backgroundLayers.length > 0) return true;
    if (Array.isArray(style.filter) && style.filter.length > 0) return true;
    if (Array.isArray(style.backdropFilter) && style.backdropFilter.length > 0) return true;
    if (finiteOr(style.backdropBlur, 0) > 0) return true;
    return false;
  }
  // W3.5 S5: the v2-only normalizer leaves `backgroundLayers` null even when
  // the staged row carries a backgroundLayers row (word 114) or images row
  // (word 119); consult the staged row refs so the clip-path descendant gate
  // keeps its teeth on v2-only inputs.
  function rowPaintsItems(row) {
    if (!row || typeof row.length !== 'number') return false;
    return (row[114] >>> 0) !== 0 || (row[119] >>> 0) !== 0;
  }
  function rowClipRef(row) {
    return row && typeof row.length === 'number' ? (row[111] >>> 0) : 0;
  }
  // Pseudo nodes (kind 2) are staged after this pass and attached to their
  // origin via `pseudoBefore` / `pseudoAfter` rather than `children`, so the
  // traversal below must include both.
  function recChildIndices(rec) {
    if (!rec.pseudoBefore && !rec.pseudoAfter) return rec.children;
    const list = [];
    if (rec.pseudoBefore) for (const pi of rec.pseudoBefore) list.push(pi);
    for (const ci of rec.children) list.push(ci);
    if (rec.pseudoAfter) for (const pi of rec.pseudoAfter) list.push(pi);
    return list;
  }
  function nodePaintsOwnItems(rec) {
    if (!rec) return false;
    // AD-vis (M346 parity): a hidden descendant (word 87 != 0) emits no paint
    // items of its own in either the JS walker or the kernel, so it does not
    // paint.
    if (rowIsHidden(rec.stagedRow || rec.originalRow)) return false;
    if (rec.kind === 1) return rec.paintsText === true;
    if (rec.kind === 2) {
      if (rec.hidden) return false;
      if (rec.normalized && rec.normalized.display === DISPLAY_NONE) return false;
      return rec.hasContent === true
        || rec.runRow !== 0xffffffff
        || stylePaintsItems(rec.normalized)
        || rowPaintsItems(rec.originalRow);
    }
    return stylePaintsItems(rec.normalized) || rowPaintsItems(rec.originalRow);
  }
  function subtreePaints(startRec) {
    const stack = [startRec.index];
    while (stack.length > 0) {
      const rec = nodes[stack.pop()];
      if (!rec) continue;
      if (nodePaintsOwnItems(rec)) return true;
      for (const childIndex of recChildIndices(rec)) stack.push(childIndex);
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // M315 S2b: stage pseudo element nodes (kernel node kind 2)
  // -------------------------------------------------------------------------
  function mergePseudoBucket(originRec, kind) {
    const lists = [];
    const bucket = pseudoBucketsByNode.get(originRec.node);
    if (bucket) lists.push(...bucket[kind]);
    if (originRec.nodeId >= 0) {
      const idBucket = pseudoBucketsByNodeId.get(originRec.nodeId);
      if (idBucket) lists.push(...idBucket[kind]);
    }
    if (lists.length === 0) return [];
    return lists.slice().sort((a, b) => (a.order - b.order) || (a.sequence - b.sequence));
  }

  function setPseudoTextShadowMeta(metaKey, meta) {
    if (!pseudoTextShadowMeta.has(metaKey)) {
      pseudoTextShadowMeta.set(metaKey, meta);
      return;
    }
    const existing = pseudoTextShadowMeta.get(metaKey);
    if (existing === null) return;
    // Duplicate same-origin+pseudo descriptors with conflicting shadow meta
    // cannot be disambiguated per item row; mark ambiguous so decode falls
    // back to the kernel table row instead of reattaching the wrong layers.
    if (existing.opacity === meta.opacity && textShadowLayersEqual(existing.layers, meta.layers)) return;
    pseudoTextShadowMeta.set(metaKey, null);
  }
  function appendPseudoItemMeta(metaKey, meta) {
    const list = pseudoItemMeta.get(metaKey);
    if (list) list.push(meta);
    else pseudoItemMeta.set(metaKey, [meta]);
  }

  function stagePseudo(originRec, entry) {
    const pseudo = entry.pseudo;
    const pseudoCode = pseudo === PSEUDO_BEFORE ? 1 : 2;
    const originNodeId = originRec.nodeId;
    const originNode = originRec.node;
    const rawRow = readPseudoRow(originNode, pseudo, entry);
    if (rawRow === null || rawRow === undefined) {
      failStyle(originNodeId, 'missing-style-record-v2', { pseudo });
    }
    const styleInfo = stageStyleRow(rawRow, originNodeId, originNode, pseudo);
    const v2Ctx = styleInfo.originalRow ? { words: styleInfo.originalRow, tables: tablesV2 } : undefined;
    // P2-1: display:none pseudo rows mirror JS visitPseudo / kernel
    // visit_pseudo — only the decoded style row matters; skip the fail-closed
    // pre-scan, extras/background providers, provider/run staging and
    // reattachment meta after normalization (checked without extras).
    const normalizedNoExtras = safeNormalize(entry.rawStyle, null, v2Ctx, originNodeId, pseudo);
    if (usesV2OnlyNormalization(entry.rawStyle) && v2Ctx) stats.v2OnlyRows += 1;
    if (normalizedNoExtras.display === DISPLAY_NONE) {
      const pseudoIndex = nodes.length;
      const rec = {
        index: pseudoIndex,
        node: null,
        nodeId: originNodeId,
        kind: 2,
        parentIndex: originRec.index,
        styleRowIndex: styleInfo.index,
        stagedRow: styleInfo.row,
        originalRow: styleInfo.originalRow,
        runRow: 0xffffffff,
        rect: entry.layoutBox,
        hasRect: entry.layoutBox !== null,
        extraClip: entry.clipRect,
        pseudoCode,
        pseudo,
        pseudoFlags: 0,
        hasContent: false,
        children: [],
        normalized: normalizedNoExtras,
        accumulatedOpacity: clamp01(originRec.accumulatedOpacity * normalizedNoExtras.opacity),
      };
      nodes.push(rec);
      stats.pseudoNodes += 1;
      return rec;
    }
    if (animationSamplingActive && (styleInfo.originalRow[116] >>> 0) !== 0) {
      failPreScan(
        `render-plan core staging requires host-sampled styles; pseudo ${pseudo} of node ${originNodeId} carries animation/transition side rows (word 116) with active sampling inputs`,
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
        { nodeId: originNodeId, pseudo, feature: 'animations' },
      );
    }
    // AD-vis (M346 parity): a visibility-hidden pseudo row returns in JS
    // `visitPseudo` (`if (!visible) return`) and in kernel `visit_pseudo`
    // (`if style.visibility_hidden { return Ok(()) }`) before pseudo subcase
    // flags, side refs, content runs and reattachment meta. Stage the bare
    // pseudo node row for kernel style decode only, mirroring the display:none
    // pseudo path above (P2-1).
    if (rowIsHidden(styleInfo.row)) {
      const pseudoIndex = nodes.length;
      const rec = {
        index: pseudoIndex,
        node: null,
        nodeId: originNodeId,
        kind: 2,
        parentIndex: originRec.index,
        styleRowIndex: styleInfo.index,
        stagedRow: styleInfo.row,
        originalRow: styleInfo.originalRow,
        runRow: 0xffffffff,
        rect: entry.layoutBox,
        hasRect: entry.layoutBox !== null,
        extraClip: entry.clipRect,
        pseudoCode,
        pseudo,
        pseudoFlags: 0,
        hasContent: false,
        children: [],
        normalized: normalizedNoExtras,
        accumulatedOpacity: clamp01(originRec.accumulatedOpacity * normalizedNoExtras.opacity),
        hidden: true,
      };
      nodes.push(rec);
      stats.pseudoNodes += 1;
      return rec;
    }
    const extras = entry.boxExtras !== undefined && entry.boxExtras !== null
      ? entry.boxExtras
      : readPseudoBoxExtras(originNode, pseudo);
    const normalizedBase = safeNormalize(entry.rawStyle, extras, v2Ctx, originNodeId, pseudo);
    const normalizedStyle = Array.isArray(entry.backgroundLayers)
      ? { ...normalizedBase, backgroundLayers: entry.backgroundLayers }
      : normalizedBase;
    const providerPseudoLayers = readProviderPseudoBackgroundLayers(originNode, pseudo);
    checkStyleSupport({
      nodeId: originNodeId,
      normalized: normalizedStyle,
      rawStyle: entry.rawStyle,
      extras,
      row: styleInfo.row,
      rawLayout: null,
      providerPseudoLayers,
      pseudo,
      descriptorLayers: entry.backgroundLayers,
      allowResources: s2dEnabled,
      allowBlend: s2eEnabled,
    });
    // M377 S2e: pseudo rows carry the pseudo's own blend / isolation pair
    // (display:none pseudo rows returned above and keep [0, 0]).
    const blend = s2eEnabled
      ? resolveBlendPairForStaging({
        nodeId: originNodeId,
        normalized: normalizedStyle,
        rawStyle: entry.rawStyle,
        extras,
        pseudo,
      })
      : null;
    // ABI pseudo contract (6): the kernel applies a textExtras (word 117) fill
    // to pseudo glyphs/placeholders unconditionally while the JS pseudo path
    // consumes style.textFillColor only under `background-clip: text`. A
    // fill-only row without clip:text is neutralized by dropping the staged
    // ref word; stroke+fill cannot be split and fails closed.
    const clipText = normalizedStyle.backgroundClip === 'text';
    const row117 = styleInfo.row[117] >>> 0;
    const fillDeclared = normalizedStyle.textFillColor !== null && normalizedStyle.textFillColor !== undefined;
    if (row117 !== 0 && fillDeclared && !clipText) {
      const strokeDeclared = normalizedStyle.textStroke !== null && normalizedStyle.textStroke !== undefined;
      if (strokeDeclared) {
        failText(originNodeId, 'pseudo-text-fill-stroke', { pseudo });
      }
      styleInfo.row[117] = 0;
    }
    let pseudoFlags = 0;
    if (pseudoHasDecorationBars(normalizedStyle)) pseudoFlags |= 32;
    if (cloneSelectionRecord(normalizedStyle.selectionStyle) !== null) pseudoFlags |= 64;
    // P1-1 residual: the kernel resolves the staged row words 108/114 (not the
    // JS normalized style), so the clip:text decision also consults those
    // words and the v2 backgroundLayers side row (gradient kind) the kernel
    // would paint.
    const row108 = styleInfo.row[108] >>> 0;
    const row114 = styleInfo.row[114] >>> 0;
    const row114Gradient = row114 !== 0 && v2BackgroundLayersRowHasGradient(tablesV2, row114);
    const gradientSource = Boolean(
      (normalizedStyle.textGradient && typeof normalizedStyle.textGradient === 'object')
      || (normalizedStyle.gradRef !== null && normalizedStyle.gradRef !== undefined)
      || layerListHasGradientAdapter(normalizedStyle.backgroundLayers)
      || layerListHasGradientAdapter(entry.backgroundLayers)
      || layerListHasGradientAdapter(providerPseudoLayers)
      || row108 !== 0
      || row114Gradient,
    );
    // P1-1: JS suppresses all background paint under background-clip:text
    // (background color, gradient layers, legacy gradient ref). Pseudo
    // contract 5/6: any gradient source fails closed via bit 7 / feature 27
    // regardless of a solid text fill; non-gradient background layers and a
    // non-transparent background color cannot be reproduced by the kernel
    // box path (JS emits a transparent border box) and fail closed here,
    // mirroring the element `background-clip-text-layers` decision.
    if (clipText) {
      if (gradientSource) {
        pseudoFlags |= 128;
      } else {
        const hasLayers = (Array.isArray(normalizedStyle.backgroundLayers) && normalizedStyle.backgroundLayers.length > 0)
          || (Array.isArray(entry.backgroundLayers) && entry.backgroundLayers.length > 0)
          || (Array.isArray(providerPseudoLayers) && providerPseudoLayers.length > 0)
          || row114 !== 0;
        if (hasLayers) {
          failText(originNodeId, 'background-clip-text-layers', { pseudo });
        }
        const bgColor = Array.isArray(normalizedStyle.bgColor) ? normalizedStyle.bgColor : null;
        // StyleRecord v2 paint word 92 = background-color alpha (staged row).
        const stagedBgAlpha = bitsToF32(styleInfo.row[92] >>> 0);
        if ((bgColor && bgColor[3] > 0) || stagedBgAlpha > 0) {
          failText(originNodeId, 'background-clip-text-background-color', { pseudo });
        }
      }
    }
    const baseRect = entry.layoutBox !== null ? entry.layoutBox : originRec.rect;
    const rectValid = Boolean(baseRect && baseRect.w > 0 && baseRect.h > 0);
    const content = entry.content;
    const hasContent = content !== '';
    const contentRect = rectValid ? pseudoContentBoxRect(baseRect, normalizedStyle) : null;
    let runRow = 0xffffffff;
    let runsHaveGlyphs = false;
    if (rectValid && (hasContent || entry.runsRaw !== null)) {
      const synthetic = {
        nodeId: originNodeId,
        nodeType: 3,
        tagName: '#TEXT',
        textContent: content,
        childNodes: [],
        pseudo,
        originNode,
      };
      let raw = entry.runsRaw;
      if ((raw === null || raw === undefined) && textProvider) {
        const providerCtx = {
          node: synthetic,
          style: normalizedStyle,
          rawStyle: entry.rawStyle,
          rect: contentRect,
          viewport: { width: viewport.width, height: viewport.height },
          pseudo,
          originNode,
          content,
          descriptor: entry.descriptor,
        };
        try {
          raw = textProvider(synthetic, providerCtx);
        } catch (error) {
          throw coreError(
            `render-plan core text provider threw for pseudo ${pseudo} of node ${originNodeId}: ${errorText(error)}`,
            RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
            { nodeId: originNodeId, pseudo, cause: error },
          );
        }
      }
      let runs = [];
      if (raw !== null && raw !== undefined) {
        checkRawRunFields(raw, originNodeId);
        runs = normalizeTextRuns(synthetic, raw, contentRect);
        checkNormalizedRuns(runs, originNodeId);
        if (runs.some((run) => run.glyphs.length > 0)) runsHaveGlyphs = true;
      }
      if (runs.length > 0) {
        const runMeta = [];
        for (const run of runs) {
          const selectedFlags = selectionFlagsForRunAdapter(run, synthetic);
          runMeta.push({
            decorationRef: 0,
            ellipsisRef: 0,
            selectedFlags,
            info: null,
            pseudoCode,
            pseudo,
          });
        }
        runRow = stageTextRuns({
          runs,
          nodeId: originNodeId,
          runStage,
          glyphStage,
          runsInfo,
          runMeta,
          nodeMetaInfo: null,
        });
      }
    }
    const pseudoIndex = nodes.length;
    const accumulatedOpacity = clamp01(originRec.accumulatedOpacity * normalizedStyle.opacity);
    const rec = {
      index: pseudoIndex,
      node: null,
      nodeId: originNodeId,
      kind: 2,
      parentIndex: originRec.index,
      styleRowIndex: styleInfo.index,
      stagedRow: styleInfo.row,
      originalRow: styleInfo.originalRow,
      runRow,
      rect: entry.layoutBox,
      hasRect: entry.layoutBox !== null,
      extraClip: entry.clipRect,
      pseudoCode,
      pseudo,
      pseudoFlags,
      hasContent,
      children: [],
      normalized: normalizedStyle,
      accumulatedOpacity,
      s2dProviderLayers: providerPseudoLayers,
      blend,
      clipExtras: extras,
      styleSourceRow: styleInfo.sourceRow,
    };
    nodes.push(rec);
    stats.pseudoNodes += 1;
    // P2-1: queue placeholder reattachment meta only for descriptors that
    // actually emit a placeholder (non-empty content, no run with paintable
    // glyphs, content box not culled by the descriptor clipRect); glyph-run or
    // clipped duplicate descriptors must not shift the FIFO for later ones.
    if (rectValid && hasContent && contentRect && !runsHaveGlyphs
      && !pseudoPlaceholderCulledByClip(contentRect, entry.clipRect, viewport)) {
      const screen = [
        contentRect.x - viewport.scrollX,
        contentRect.y - viewport.scrollY,
        contentRect.w,
        contentRect.h,
      ];
      appendPseudoItemMeta(pseudoItemMetaKey(originNodeId, pseudoCode, accumulatedOpacity, screen), {
        text: content,
        fontSize: normalizedStyle.fontSize,
        letterSpacing: normalizedStyle.letterSpacing,
      });
    }
    if (Array.isArray(normalizedStyle.textShadowRef) && normalizedStyle.textShadowRef.length > 0) {
      const metaKey = `${originNodeId}:${pseudoCode}:${f32Bits(accumulatedOpacity)}`;
      setPseudoTextShadowMeta(metaKey, {
        opacity: accumulatedOpacity,
        layers: normalizedStyle.textShadowRef,
      });
    }
    return rec;
  }

  const baseNodeCount = nodes.length;
  for (let i = 0; i < baseNodeCount; i += 1) {
    const originRec = nodes[i];
    if (!originRec || originRec.kind !== 0) continue;
    if (originRec.normalized && originRec.normalized.display === DISPLAY_NONE) continue;
    const beforeEntries = mergePseudoBucket(originRec, 'before');
    const afterEntries = mergePseudoBucket(originRec, 'after');
    if (beforeEntries.length === 0 && afterEntries.length === 0) continue;
    if (beforeEntries.length > 0) originRec.pseudoBefore = [];
    if (afterEntries.length > 0) originRec.pseudoAfter = [];
    for (const entry of beforeEntries) {
      const rec = stagePseudo(originRec, entry);
      originRec.pseudoBefore.push(rec.index);
    }
    for (const entry of afterEntries) {
      const rec = stagePseudo(originRec, entry);
      originRec.pseudoAfter.push(rec.index);
    }
  }

  // M307: run the clip-descendant gate AFTER pseudo staging so the traversal
  // sees pseudo children (kernel attaches them as real children of the origin
  // element) and subtreePaints counts painting pseudo descendants.
  for (const clipped of nodes) {
    if (clipped.kind !== 0 || !clipped.originalRow) continue;
    const clippedRef = rowClipRef(clipped.originalRow);
    if (clippedRef === 0) continue;
    const stack = [...recChildIndices(clipped)];
    while (stack.length > 0) {
      const idx = stack.pop();
      const descendant = nodes[idx];
      if (!descendant) continue;
      // The kernel's own-wins stamping replaces the ancestor shape whenever
      // the descendant resolves a clip shape of its own, and resolves a shared
      // style row at the descendant's own box (text nodes stage no refbox row,
      // so their shared row resolves at the viewport). Any painting descendant
      // (element, text, or pseudo) carrying a non-zero clip ref would drop the
      // ancestor clip; fail closed.
      const descendantRef = rowClipRef(descendant.originalRow) || rowClipRef(descendant.stagedRow);
      if (descendantRef !== 0 && subtreePaints(descendant)) {
        failStyle(clipped.nodeId, 'clip-path-descendants', {
          clippedNodeId: clipped.nodeId,
          descendantNodeId: descendant.nodeId,
          descendantKind: descendant.kind === 1 ? 'text' : (descendant.kind === 2 ? 'pseudo' : 'element'),
        });
      }
      for (const childIndex of recChildIndices(descendant)) stack.push(childIndex);
    }
  }

  // M377 S2e: encode the per-node-row `air_render_set_blend` table (stride
  // BLEND_STRIDE_U32 = 2 u32: `[blendCode, isolationCode]`, row index = tree
  // node row). Text rows stay `[0, 0]` (kernel ignores them); display:none
  // elements / pseudos carry no `blend` (JS walk returns before validation).
  // All-default plans stage an empty table so the build clears stale rows.
  let blendWords = null;
  if (s2eEnabled) {
    let nonDefault = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      const info = nodes[i].blend;
      if (!info) continue;
      if (info.blendCode !== 0 || info.isolationCode !== 0) nonDefault += 1;
    }
    if (nonDefault === 0) {
      blendWords = new Uint32Array(0);
    } else {
      blendWords = new Uint32Array(nodes.length * BLEND_STRIDE_U32);
      for (let i = 0; i < nodes.length; i += 1) {
        const info = nodes[i].blend;
        if (!info) continue;
        const base = i * BLEND_STRIDE_U32;
        blendWords[base] = info.blendCode >>> 0;
        blendWords[base + 1] = info.isolationCode >>> 0;
      }
      stats.blendRows = nodes.length;
    }
    stats.blendNonDefaultRows = nonDefault;
  }

  const nodeWords = new Uint32Array(nodes.length * NODE_STRIDE_U32);
  const childrenList = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const rec = nodes[i];
    if (rec.kind === 2) continue;
    const childStart = childrenList.length;
    if (rec.kind === 0) {
      if (rec.pseudoBefore) for (const pi of rec.pseudoBefore) childrenList.push(pi);
      for (const ci of rec.children) childrenList.push(ci);
      if (rec.pseudoAfter) for (const pi of rec.pseudoAfter) childrenList.push(pi);
    } else {
      for (const ci of rec.children) childrenList.push(ci);
    }
    rec.childStart = childStart;
    rec.childCount = childrenList.length - childStart;
  }
  const pseudoClipOffsets = new Map();
  for (let i = 0; i < nodes.length; i += 1) {
    const rec = nodes[i];
    if (rec.kind === 2 && rec.extraClip) {
      pseudoClipOffsets.set(i, childrenList.length);
      childrenList.push(
        f32Bits(rec.extraClip.x),
        f32Bits(rec.extraClip.y),
        f32Bits(rec.extraClip.w),
        f32Bits(rec.extraClip.h),
      );
    }
  }
  for (let i = 0; i < nodes.length; i += 1) {
    const rec = nodes[i];
    const base = i * NODE_STRIDE_U32;
    nodeWords[base] = rec.parentIndex < 0 ? 0xffffffff : rec.parentIndex >>> 0;
    nodeWords[base + 3] = rec.nodeId < 0 ? 0xffffffff : (rec.nodeId | 0) >>> 0;
    nodeWords[base + 4] = rec.styleRowIndex >>> 0;
    nodeWords[base + 5] = rec.runRow >>> 0;
    nodeWords[base + 6] = rec.kind >>> 0;
    if (rec.kind === 2) {
      if (rec.extraClip) {
        nodeWords[base + 1] = pseudoClipOffsets.get(i) >>> 0;
        nodeWords[base + 2] = 4;
      }
      nodeWords[base + 7] = ((rec.pseudoFlags
        | (rec.hasContent ? 8 : 0)
        | (rec.extraClip ? 16 : 0)
        | ((rec.pseudoCode & 0b11) << 1)
        | (rec.rect ? 1 : 0)) >>> 0);
    } else {
      nodeWords[base + 1] = (rec.childStart || 0) >>> 0;
      nodeWords[base + 2] = (rec.childCount || 0) >>> 0;
      nodeWords[base + 7] = ((rec.hasRect ? 1 : 0) | (((rec.textPaintRef || 0) >>> 0) << 8)) >>> 0;
    }
    if (rec.rect) {
      nodeWords[base + 8] = f32Bits(rec.rect.x);
      nodeWords[base + 9] = f32Bits(rec.rect.y);
      nodeWords[base + 10] = f32Bits(rec.rect.w);
      nodeWords[base + 11] = f32Bits(rec.rect.h);
    }
  }
  const childrenWords = Uint32Array.from(childrenList);
  const runWords = runStage.count === 0
    ? new Uint32Array(0)
    : runStage.words.slice(0, runStage.count * RUN_STRIDE_U32);
  const glyphWords = glyphStage.count === 0
    ? new Uint32Array(0)
    : glyphStage.words.slice(0, glyphStage.count * GLYPH_STRIDE_U32);

  const __ust1Pair = computePreparedUst1Words(tablesV2, hostSampledAnimation, env);
  const ust1Words = __ust1Pair.ust1Words;
  const sampledSideTables = __ust1Pair.sampledSideTables;
  if (sampledSideTables) stats.hostSampledSideTables = 1;
  // AD-baked percent-transform contract (M303 Gate B): elements whose layout
  // published a valid resolvedTransform get an appended resolved-matrix row in
  // a legacy stride-20 transform table staged through air_render_set_transforms
  // (the kernel's existing BAKED_SHIFT override). Frames without baked elements
  // keep the UST1 path untouched and never call set_transforms.
  // Allocated lazily so frames without baked elements (the common case) skip
  // the per-build array allocation.
  let bakedElements = null;
  for (let i = 0; i < nodes.length; i += 1) {
    const rec = nodes[i];
    if (rec.kind !== 0 || !rec.resolvedTransform) continue;
    if (rec.normalized && rec.normalized.display === DISPLAY_NONE) continue;
    // AD-vis (M346 parity): a hidden element skips its own transform in the
    // kernel (`transform = if visible`) and in the JS walk (matrix only feeds
    // own paint / group, both skipped), so it is never baked.
    if (rowIsHidden(rec.stagedRow || rec.originalRow)) continue;
    if (bakedElements === null) bakedElements = [];
    bakedElements.push(rec);
  }
  let legacyTransformsWords = null;
  if (bakedElements !== null) {
    if (normalizedSegments !== null) failBakedTransform(bakedElements[0].nodeId, 'segment-build');
    let decoded = null;
    if (ust1Words !== null) {
      try {
        decoded = decodeUst1TablesCached(ust1Words);
      } catch (error) {
        failStyle(bakedElements[0].nodeId, 'transform-table-invalid', { cause: error });
      }
    }
    const transformRows = decoded && decoded.tables && Array.isArray(decoded.tables.transforms)
      ? decoded.tables.transforms
      : null;
    if (transformRows === null) {
      failStyle(bakedElements[0].nodeId, 'resolved-transform-without-row', { detail: 'transform-table-missing' });
    }
    const refOwners = new Map();
    for (let i = 0; i < nodes.length; i += 1) {
      const rec = nodes[i];
      if (!rec.stagedRow) continue;
      const ref = rec.stagedRow[110] >>> 0;
      if (ref !== 0 && !refOwners.has(ref)) refOwners.set(ref, rec.nodeId);
    }
    const totalRows = transformRows.length + bakedElements.length;
    const table = new Uint32Array(totalRows * TRANSFORM_STRIDE_U32);
    const baseRows = new Array(transformRows.length);
    for (let i = 0; i < transformRows.length; i += 1) {
      const owner = refOwners.has(i + 1) ? refOwners.get(i + 1) : -1;
      const converted = convertUst1TransformRow(transformRows[i], owner);
      baseRows[i] = converted;
      writeLegacyTransformRow(table, i, converted);
    }
    let nextIndex = transformRows.length;
    for (let i = 0; i < bakedElements.length; i += 1) {
      const rec = bakedElements[i];
      const baseRef = rec.stagedRow[110] >>> 0;
      if (baseRef === 0 || baseRef > transformRows.length) {
        failStyle(rec.nodeId, 'resolved-transform-without-row', {
          detail: baseRef === 0 ? 'word-110-zero' : 'transform-row-out-of-range',
          transformRef: baseRef,
        });
      }
      const base = baseRows[baseRef - 1];
      const resolved = rec.resolvedTransform;
      const pureTranslation = resolved[0] === 1 && resolved[1] === 0 && resolved[2] === 0 && resolved[3] === 1;
      const hasShift = pureTranslation && (resolved[4] !== 0 || resolved[5] !== 0);
      const appended = {
        matrix: [resolved[0], resolved[1], resolved[2], resolved[3], resolved[4], resolved[5]],
        pctW: [0, 0],
        pctH: [0, 0],
        origin: base.origin,
        bakedShift: hasShift ? [resolved[4], resolved[5]] : null,
      };
      writeLegacyTransformRow(table, nextIndex, appended);
      nextIndex += 1;
      rec.stagedRow[110] = nextIndex; // 1-based id of the appended row
      stats.bakedTransformRows += 1;
    }
    legacyTransformsWords = table;
    stats.legacyTransformRows = totalRows;
    stats.legacyTransformOverride = 1;
  }
  const styleWords = new Uint32Array(styleRows.length * STYLE_STRIDE_U32);
  for (let i = 0; i < styleRows.length; i += 1) styleWords.set(styleRows[i], i * STYLE_STRIDE_U32);
  const animationMeta = hostSampledAnimation === null ? null : hostSampledAnimation.animationMeta;
  const transitionMeta = hostSampledAnimation === null ? null : hostSampledAnimation.transitionMeta;
  // M368 S2d: stage the `air_render_set_resources` rows + the adapter-side
  // metadata the output decode needs to reattach `resourceId` / `src`, IMG
  // object-fit extras and the `images` / `backgroundLayers` mirrors.
  let resourceWords = null;
  let s2d = null;
  if (s2dEnabled) {
    // Hot-path shortcut: a page without word-119 / word-114 rows and without
    // IMG/SVG bindings needs no resource table and no UST1 decode at all.
    let hasS2dInputs = s2dNodeBindings.size > 0;
    if (!hasS2dInputs) {
      for (const rec of nodes) {
        if (!rec || (rec.kind !== 0 && rec.kind !== 2)) continue;
        const row = rec.stagedRow;
        if (!row || typeof row.length !== 'number') continue;
        if ((row[119] >>> 0) !== 0 || (row[114] >>> 0) !== 0) {
          hasS2dInputs = true;
          break;
        }
      }
    }
    if (!hasS2dInputs) {
      resourceWords = new Uint32Array(0);
      s2d = {
        strings: [],
        styleRowsByStringId: new Map(),
        nodeBindings: s2dNodeBindings,
        nodeMirrorInfo: new Map(),
      };
    } else {
      const ust1Info = readUst1S2dInfo(ust1Words !== null ? ust1Words : EMPTY_UST1_WORDS);
    const strings = ust1Info ? ust1Info.strings : [];
    const imagesRows = ust1Info ? ust1Info.images : [];
    const bgLayersRows = ust1Info ? ust1Info.backgroundLayers : [];
    const styleStringIds = new Set();
    const nodeMirrorInfo = new Map();
    for (const rec of nodes) {
      if (!rec || (rec.kind !== 0 && rec.kind !== 2)) continue;
      const row = rec.stagedRow;
      if (!row || typeof row.length !== 'number') continue;
      const row119 = row[119] >>> 0;
      const row114 = row[114] >>> 0;
      const row108 = row[108] >>> 0;
      if (row119 !== 0) {
        const imagesRow = imagesRows[row119 - 1];
        if (imagesRow) {
          const imagesResourceId = imagesRow.resourceId >>> 0;
          if (imagesResourceId !== 0) styleStringIds.add(imagesResourceId);
        }
      }
      if (row114 !== 0) {
        const bgRow = bgLayersRows[row114 - 1];
        if (bgRow && Array.isArray(bgRow.layers)) {
          for (const layer of bgRow.layers) {
            if (!layer || (layer.kind >>> 0) !== SIDE_V2_BG_LAYER_KIND.image) continue;
            const imageRef = layer.imageRef >>> 0;
            if (imageRef === 0) continue;
            const imagesRow = imagesRows[imageRef - 1];
            if (!imagesRow) continue;
            const resourceId = imagesRow.resourceId >>> 0;
            if (resourceId !== 0) styleStringIds.add(resourceId);
          }
        }
      }
      // backgroundLayers mirror layer list: explicit/normalized layers win,
      // then the decoded v2 side row, then the provider list (JS
      // `backgroundLayersForStyle` precedence).
      let layers = Array.isArray(rec.normalized.backgroundLayers) && rec.normalized.backgroundLayers.length > 0
        ? rec.normalized.backgroundLayers
        : null;
      if (layers === null) {
        const meta = styleV2MetaOf(rec.normalized);
        if (meta && meta.backgroundLayers && meta.backgroundLayers.available
          && Array.isArray(meta.backgroundLayers.layers)) {
          layers = meta.backgroundLayers.layers;
        }
      }
      if (layers === null && row114 !== 0 && tablesV2 && Array.isArray(tablesV2.backgroundLayers)
        && tablesV2.backgroundLayers[row114 - 1]) {
        const decoded = legacyBackgroundLayersFromV2Row(tablesV2.backgroundLayers[row114 - 1], tablesV2);
        if (Array.isArray(decoded)) layers = decoded;
      }
      if (layers === null && Array.isArray(rec.s2dProviderLayers) && rec.s2dProviderLayers.length > 0) {
        layers = rec.s2dProviderLayers;
      }
      if (Array.isArray(layers) && layers.length > 0) {
        nodeMirrorInfo.set(`${rec.nodeId}:${rec.pseudoCode || 0}`, {
          nodeId: rec.nodeId,
          pseudoCode: rec.pseudoCode || 0,
          pseudo: rec.pseudo || null,
          layers,
          row108,
          row114,
          row119,
        });
      }
    }
    const resourceRows = [];
    const styleRowsByStringId = new Map();
    for (const stringId of styleStringIds) {
      const url = strings[stringId - 1];
      if (typeof url !== 'string' || url === '') continue;
      const resource = resolveResourceAdapter(resourceMapInput, url);
      styleRowsByStringId.set(stringId, { url, resource });
      if (!resource) continue;
      const natural = resourceNaturalSizeAdapter(resource);
      resourceRows.push({
        resourceId: stringId,
        nodeId: -1,
        quadKind: RESOURCE_QUAD_KIND.STYLE,
        textureRef: resource.textureRef,
        page: resource.page,
        uvRect: resource.uvRect,
        naturalWidth: natural[0],
        naturalHeight: natural[1],
      });
    }
    for (const [nodeId, binding] of s2dNodeBindings) {
      const resource = binding.resource;
      const natural = binding.quadKind === RESOURCE_QUAD_KIND.IMG && binding.natural
        ? binding.natural
        : null;
      resourceRows.push({
        resourceId: 0,
        nodeId,
        quadKind: binding.quadKind,
        textureRef: resource.textureRef,
        page: resource.page,
        uvRect: resource.uvRect,
        naturalWidth: natural ? natural.width : 0,
        naturalHeight: natural ? natural.height : 0,
      });
    }
    if (resourceRows.length > RENDER_PLAN_CORE_MAX_RESOURCES) {
      throw coreError(
        `render-plan S2d staging needs ${resourceRows.length} resource rows, above the ${RENDER_PLAN_CORE_MAX_RESOURCES}-row kernel cap`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { resourceRows: resourceRows.length, cap: RENDER_PLAN_CORE_MAX_RESOURCES },
      );
    }
      resourceWords = encodeS2dResourceWords(resourceRows);
      stats.resourceRows = resourceRows.length;
      s2d = {
        strings,
        styleRowsByStringId,
        nodeBindings: s2dNodeBindings,
        nodeMirrorInfo,
      };
    }
  }
  stats.animationMetaPresent = animationMeta === null ? 0 : 1;
  stats.transitionMetaPresent = transitionMeta === null ? 0 : 1;
  stats.nodes = nodes.length;
  stats.styleRows = styleRows.length;
  stats.runs = runStage.count;
  stats.glyphs = glyphStage.count;
  stats.sideTableWords = ust1Words !== null ? ust1Words.length : EMPTY_UST1_WORDS.length;
  stats.pseudoNodes = stats.pseudoNodes || 0;

  // M502 GEOM-1: stage per-node clip reference-box rows (`air_render_set_clip_refbox`,
  // stride 16 u32). Every clipped element or pseudo node (kind 0/2, word 111 > 0,
  // laid-out border box) gets kind 1 border-box / 2 padding-box / 3 content-box
  // plus the laid-out border box and border/padding insets (fill-box ->
  // content box, stroke-box -> border box used values; see
  // CLIP_REFBOX_STYLE_KEYWORD_TO_KIND). Pseudo records use the pseudo border box
  // (`rec.rect`) so the kernel never resolves their clip shape against the
  // placeholder viewport refBox. Node rows without a staged clip keep kind 0.
  // Every clipped row therefore uses kind 1/2/3 so the kernel never falls back
  // to the placeholder stored refBox.
  // M531: kernel-resolved style rows (no JS WeakMap keyword) take their kind
  // from the style kernel's per-node clip refbox map keyed by the row's exact
  // 0-based kernel index (see clipRefboxKindForRecord). The rows are rebuilt
  // fresh on every build (`nodeWords`/`styleWords` are new typed arrays per
  // build and every build calls `air_render_set_clip_refbox`, row_count 0
  // clearing the session table), so reused node indices never inherit an
  // earlier tree's box.
  const clipRefboxWords = (() => {
    if (!clipRefboxEnabled) return null;
    const hasAny = nodes.some((rec) => clipRefboxKindForRecord(rec, styleRefboxMap) !== 0);
    if (!hasAny) return null;
    const words = new Uint32Array(nodes.length * CLIP_REFBOX_STRIDE_U32);
    let stagedRows = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      const rec = nodes[i];
      const plan = clipRefboxPlanForRecord(rec, styleRefboxMap);
      if (plan === null) continue;
      const base = i * CLIP_REFBOX_STRIDE_U32;
      words[base] = plan.kind >>> 0;
      words[base + 1] = f32Bits(plan.box.x);
      words[base + 2] = f32Bits(plan.box.y);
      words[base + 3] = f32Bits(plan.box.w);
      words[base + 4] = f32Bits(plan.box.h);
      words[base + 5] = f32Bits(plan.border[0]);
      words[base + 6] = f32Bits(plan.border[1]);
      words[base + 7] = f32Bits(plan.border[2]);
      words[base + 8] = f32Bits(plan.border[3]);
      words[base + 9] = f32Bits(plan.padding[0]);
      words[base + 10] = f32Bits(plan.padding[1]);
      words[base + 11] = f32Bits(plan.padding[2]);
      words[base + 12] = f32Bits(plan.padding[3]);
      stagedRows += 1;
    }
    if (stagedRows === 0) return null;
    stats.clipRefboxRows = nodes.length;
    stats.clipRefboxStaged = stagedRows;
    return words;
  })();

  // M674: map nodeId:pseudoCode -> raw four-side border RGBA decoded from the
  // UST1 textExtras rows (fieldMask bit1). Only rows the style kernel emitted
  // with non-zero borderColors appear; older streams yield no map entries.
  let borderColorsByNode = null;
  if (ust1Words !== null) {
    let textExtrasRows = null;
    try {
      const decodedUst1 = decodeUst1TablesCached(ust1Words);
      textExtrasRows = decodedUst1 && decodedUst1.tables && Array.isArray(decodedUst1.tables.textExtras)
        ? decodedUst1.tables.textExtras
        : null;
    } catch (_e) {
      textExtrasRows = null;
    }
    if (textExtrasRows !== null) {
      for (const rec of nodes) {
        if (!rec || typeof rec !== 'object') continue;
        const row = rec.stagedRow;
        if (!row || typeof row.length !== 'number') continue;
        const ref = row[117] >>> 0;
        if (ref === 0 || ref > textExtrasRows.length) continue;
        const te = textExtrasRows[ref - 1];
        if (!te || !Array.isArray(te.borderColors) || te.borderColors.length < 4) continue;
        const key = rec.kind === 2 ? `${rec.nodeId}:${rec.pseudoCode >>> 0}` : `${rec.nodeId}:0`;
        if (borderColorsByNode === null) borderColorsByNode = new Map();
        borderColorsByNode.set(key, te.borderColors);
      }
    }
  }

  return {
    viewport,
    rootFontSize,
    maxGradientRepeatTiles,
    s2fEnabled,
    segments: normalizedSegments,
    nodeWords,
    childrenWords,
    styleWords,
    runWords,
    glyphWords,
    ust1Words,
    resourceWords,
    blendWords,
    clipRefboxWords,
    s2d,
    sampledSideTables,
    animationMeta,
    transitionMeta,
    legacyTransformsWords,
    hostSamplerStats: hostSampledAnimation === null ? null : hostSampledAnimation.stats,
    runsInfo,
    nodeTextShadowMeta,
    pseudoItemMeta,
    pseudoTextShadowMeta,
    borderColorsByNode,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Output decoding (count-gated) and runtime plan assembly
// ---------------------------------------------------------------------------

const ITEM_OFF = Object.freeze({
  KIND: 0,
  ROLE: 1,
  NODE_ID: 2,
  RECT: 3,
  RADIUS: 7,
  COLOR: 11,
  BORDER_COLOR: 15,
  BORDER_WIDTH: 19,
  CLIP_PRESENT: 20,
  CLIP_RECT: 21,
  TEXTURE_REF: 25,
  TEX_PAGE: 26,
  GLYPH_UVS_PRESENT: 27,
  GLYPH_UVS: 28,
  UV_RECT_PRESENT: 32,
  UV_RECT: 33,
  AUX_HANDLE: 37,
  FLAGS: 38,
  OPACITY: 39,
  EXTRA: 40,
  BORDER_WIDTHS_PRESENT: 44,
  BORDER_WIDTHS: 45,
  A_EXTRA_PRESENT: 49,
  A_EXTRA: 50,
  BORDER_STYLE_PRESENT: 54,
  BORDER_STYLE: 55,
  TEXT_STROKE_PRESENT: 56,
  TEXT_STROKE_WIDTH: 57,
  TEXT_STROKE_COLOR: 58,
  RADIUS_Y_PRESENT: 62,
  RADIUS_Y: 63,
  TEXTURE_REF_PRESENT: 67,
  PSEUDO: 68,
  PLACEHOLDER: 69,
  TEXT_META: 70,
  TEXT_META2: 71,
});

const BATCH_OFF = Object.freeze({
  FIRST_INSTANCE: 0,
  INSTANCE_COUNT: 1,
  KIND: 2,
  TEXTURE_PAGE: 3,
  HAS_GRADIENT: 4,
  HAS_CLIP_PATH: 5,
  BYTE_OFFSET: 6,
  BYTE_LENGTH: 7,
});

const CLIP_PATH_FLAG = 128;

function decodeItemRows(itemWords) {
  const words = itemWords;
  const stride = ITEM_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  const roles = ROLE_NAME_BY_CODE;
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    const roleCode = Math.round(words[base + 1]);
    const role = roles[roleCode] || `role-${roleCode}`;
    const item = {
      kind: words[base],
      role,
      roleCode,
      nodeId: words[base + 2],
      rect: [
        words[base + 3],
        words[base + 4],
        words[base + 5],
        words[base + 6],
      ],
      radius: [
        words[base + 7],
        words[base + 8],
        words[base + 9],
        words[base + 10],
      ],
      radiusY: words[base + 62]
        ? [
          words[base + 63],
          words[base + 64],
          words[base + 65],
          words[base + 66],
        ]
        : null,
      color: [
        words[base + 11],
        words[base + 12],
        words[base + 13],
        words[base + 14],
      ],
      borderColor: [
        words[base + 15],
        words[base + 16],
        words[base + 17],
        words[base + 18],
      ],
      borderWidth: words[base + 19],
      clipRect: words[base + 20]
        ? [
          words[base + 21],
          words[base + 22],
          words[base + 23],
          words[base + 24],
        ]
        : null,
      textureRef: words[base + 67]
        ? words[base + 25]
        : null,
      texOrAtlasPage: words[base + 26],
      glyphUvs: words[base + 27]
        ? [
          words[base + 28],
          words[base + 29],
          words[base + 30],
          words[base + 31],
        ]
        : null,
      uvRect: words[base + 32]
        ? [
          words[base + 33],
          words[base + 34],
          words[base + 35],
          words[base + 36],
        ]
        : null,
      auxHandle: words[base + 37],
      flags: words[base + 38],
      opacity: words[base + 39],
      extra: [
        words[base + 40],
        words[base + 41],
        words[base + 42],
        words[base + 43],
      ],
      borderWidths: words[base + 44]
        ? [
          words[base + 45],
          words[base + 46],
          words[base + 47],
          words[base + 48],
        ]
        : null,
      aExtra: words[base + 49]
        ? [
          words[base + 50],
          words[base + 51],
          words[base + 52],
          words[base + 53],
        ]
        : null,
      borderStyle: words[base + 54]
        ? words[base + 55]
        : null,
      textStroke: words[base + 56]
        ? {
          width: words[base + 57],
          color: [
            words[base + 58],
            words[base + 59],
            words[base + 60],
            words[base + 61],
          ],
        }
        : null,
      textMeta: Math.round(words[base + 70]),
      textMeta2: Math.round(words[base + 71]),
    };
    const pseudoCode = Math.round(words[base + 68]);
    if (pseudoCode === 1) item.pseudo = '::before';
    else if (pseudoCode === 2) item.pseudo = '::after';
    if (Math.round(words[base + 69]) !== 0) item.placeholder = true;
    out[i] = item;
  }
  return out;
}

function pseudoCodeOfItem(item) {
  if (!item) return 0;
  if (item.pseudo === '::before') return 1;
  if (item.pseudo === '::after') return 2;
  return 0;
}

function decodeItemMatrixRows(itemMatrixWords) {
  const words = itemMatrixWords;
  const stride = ITEM_MATRIX_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    out[i] = {
      matrix: [
        words[base],
        words[base + 1],
        words[base + 2],
        words[base + 3],
        words[base + 4],
        words[base + 5],
      ],
      origin: [words[base + 6], words[base + 7]],
    };
  }
  return out;
}

// M859: attach per-item matrix/origin directly from the source matrix words
// (fresh 6- and 2-element arrays per item, no matrixInfo.matrix.slice() second
// copy, and never sharing an array with itemMatrices[i]).
function applyItemMatrixRows(items, itemMatrixWords) {
  const itemCount = items.length;
  const words = itemMatrixWords;
  const matrixLen = words.length;
  if (matrixLen === 0) {
    for (let i = 0; i < itemCount; i += 1) {
      items[i].matrix = [1, 0, 0, 1, 0, 0];
    }
    return;
  }
  const stride = ITEM_MATRIX_STRIDE_FLOATS;
  const count = Math.floor(matrixLen / stride);
  const limit = itemCount < count ? itemCount : count;
  for (let i = 0, base = 0; i < limit; i += 1, base += stride) {
    const item = items[i];
    item.matrix = [
      words[base],
      words[base + 1],
      words[base + 2],
      words[base + 3],
      words[base + 4],
      words[base + 5],
    ];
    const ox = words[base + 6];
    const oy = words[base + 7];
    if (ox !== 0 || oy !== 0) item.originPx = [ox, oy];
  }
  for (let i = limit; i < itemCount; i += 1) {
    items[i].matrix = [1, 0, 0, 1, 0, 0];
  }
}

function remapDrawEntries(list, key, indexMap) {
  const remappedList = [];
  for (let i = 0, ln = list.length; i < ln; i += 1) {
    const entry = list[i];
    if (!entry || !Number.isInteger(entry[key])) {
      if (entry !== null) remappedList.push(entry);
      continue;
    }
    const mapped = indexMap[entry[key]];
    if (mapped >= 0) {
      const copy = { ...entry };
      copy[key] = mapped;
      remappedList.push(copy);
    }
  }
  return remappedList;
}

function decodeBatchRows(batchWords) {
  const words = batchWords;
  const stride = BATCH_STRIDE_U32;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    out[i] = {
      firstInstance: words[base],
      instanceCount: words[base + 1],
      kind: words[base + 2] | 0,
      texturePage: words[base + 3] | 0,
      hasGradient: words[base + 4] === 1,
      hasClipPath: words[base + 5] === 1,
      byteOffset: words[base + 6],
      byteLength: words[base + 7],
    };
  }
  return out;
}

function decodeClipShapeFromTable(table, slot) {
  if (!table || !Number.isInteger(slot) || slot < 0 || slot >= table.height) return null;
  const { data, width } = table;
  const rowBase = slot * width * 4;
  if (rowBase + 4 > data.length) return null;
  const kind = Math.round(data[rowBase]);
  const fillRule = Math.round(data[rowBase + 1]);
  const pointCount = Math.round(data[rowBase + 2]);
  if (kind === 1) {
    if (pointCount < 3) return null;
    const points = [];
    for (let i = 0; i < pointCount; i += 1) {
      const base = rowBase + (1 + i * 2) * 4;
      if (base + 1 >= data.length) return null;
      points.push([data[base], data[base + 1]]);
    }
    return { type: 'polygon', fillRule: fillRule === 1 ? 'evenodd' : 'nonzero', points };
  }
  if (kind === 2) {
    if (rowBase + 16 > data.length) return null;
    return {
      type: 'inset',
      rect: [data[rowBase + 4], data[rowBase + 5], data[rowBase + 6], data[rowBase + 7]],
      round: {
        horizontal: [data[rowBase + 8], data[rowBase + 9], data[rowBase + 10], data[rowBase + 11]],
        vertical: [data[rowBase + 12], data[rowBase + 13], data[rowBase + 14], data[rowBase + 15]],
      },
    };
  }
  if (kind === 3) {
    if (rowBase + 8 > data.length) return null;
    return { type: 'circle', center: [data[rowBase + 4], data[rowBase + 5]], radius: data[rowBase + 6] };
  }
  if (kind === 4) {
    if (rowBase + 8 > data.length) return null;
    return {
      type: 'ellipse',
      center: [data[rowBase + 4], data[rowBase + 5]],
      radiusX: data[rowBase + 6],
      radiusY: data[rowBase + 7],
    };
  }
  return null;
}

const EMPTY_GLYPH_CANDIDATES = Object.freeze([]);

function buildTextRunsMirror(items, runsInfo, viewport) {
  if (!Array.isArray(runsInfo) || runsInfo.length === 0) return [];
  // M859: index glyph items by numeric nodeId + pseudo code slots (0/1/2)
  // instead of allocating one `nodeId:pseudo` key string per glyph item.
  const glyphByNode = new Map();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind !== RENDER_KIND.GLYPH) continue;
    const p = item.pseudo;
    const pcode = p === '::before' ? 1 : (p === '::after' ? 2 : 0);
    let slots = glyphByNode.get(item.nodeId);
    if (slots === undefined) {
      slots = [undefined, undefined, undefined];
      glyphByNode.set(item.nodeId, slots);
    }
    let list = slots[pcode];
    if (list === undefined) {
      list = [];
      slots[pcode] = list;
    }
    list.push(i);
  }
  const used = new Set();
  const out = [];
  const scrollX = viewport.scrollX;
  const scrollY = viewport.scrollY;
  for (let r = 0; r < runsInfo.length; r += 1) {
    const info = runsInfo[r];
    const rect = info.rect;
    const x0 = rect.x - scrollX;
    const y0 = rect.y - scrollY;
    const w = rect.w;
    const h = rect.h;
    const screen = [x0, y0, w, h];
    const slots = glyphByNode.get(info.nodeId);
    const slot = slots !== undefined ? slots[info.pseudoCode || 0] : undefined;
    const candidates = slot !== undefined ? slot : EMPTY_GLYPH_CANDIDATES;
    const xMin = x0 - 0.5;
    const xMax = x0 + w + 0.5;
    const yMin = y0 - 0.5;
    const yMax = y0 + h + 0.5;
    let first = -1;
    for (let k = 0; k < candidates.length; k += 1) {
      const idx = candidates[k];
      if (used.has(idx)) continue;
      const cr = items[idx].rect;
      const cx = cr[0] + cr[2] * 0.5;
      const cy = cr[1] + cr[3] * 0.5;
      if (cx >= xMin && cx <= xMax && cy >= yMin && cy <= yMax) {
        first = idx;
        break;
      }
    }
    if (first < 0) continue;
    for (let k = 0; k < candidates.length; k += 1) {
      const idx = candidates[k];
      const cr = items[idx].rect;
      const cx = cr[0] + cr[2] * 0.5;
      const cy = cr[1] + cr[3] * 0.5;
      if (cx >= xMin && cx <= xMax && cy >= yMin && cy <= yMax) used.add(idx);
    }
    const entry = {
      text: info.text,
      rect: screen,
      glyphCount: info.glyphCount,
      source: 'air',
      instanceIndex: first,
      nodeId: info.nodeId,
    };
    if (info.pseudo) entry.pseudo = info.pseudo;
    if (info.meta && info.meta.ellipsis === true) {
      const ellipsisItems = [];
      for (let k = 0; k < candidates.length; k += 1) {
        const idx = candidates[k];
        const cr = items[idx].rect;
        const cx = cr[0] + cr[2] * 0.5;
        const cy = cr[1] + cr[3] * 0.5;
        if (cx >= xMin && cx <= xMax && cy >= yMin && cy <= yMax
          && (items[idx].textMeta & TEXT_META_ITEM.ELLIPSIS) !== 0) {
          ellipsisItems.push(idx);
        }
      }
      if (ellipsisItems.length > 0) {
        const chars = Array.from(typeof info.text === 'string' ? info.text : '');
        entry.text = chars.slice(0, Math.max(0, ellipsisItems.length - 1)).join('') + '\u2026';
        entry.glyphCount = ellipsisItems.length;
        entry.ellipsis = true;
      }
    }
    out.push(entry);
  }
  return out;
}

// ---------------------------------------------------------------------------
// M377 S2e: group table + filter-state descriptor decode (kernel abi-v4)
// ---------------------------------------------------------------------------

function decodeFilterStateRows(filterStateWords) {
  if (!(filterStateWords instanceof Float32Array) || filterStateWords.length === 0) return [];
  const words = filterStateWords;
  const stride = FILTER_STATE_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    out[i] = {
      itemIndex: Math.round(words[base]),
      stepCount: Math.round(words[base + 1]),
      functionCount: Math.round(words[base + 2]),
      blurPx: words[base + 3],
      alpha: words[base + 4],
      flags: Math.round(words[base + 5]),
    };
  }
  return out;
}

function decodeFilterStepRows(filterStepWords) {
  if (!(filterStepWords instanceof Float32Array) || filterStepWords.length === 0) return [];
  const words = filterStepWords;
  const stride = FILTER_STEP_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    out[i] = {
      itemIndex: Math.round(words[base]),
      stepIndex: Math.round(words[base + 1]),
      kind: Math.round(words[base + 2]),
      value: words[base + 3],
    };
  }
  return out;
}

function decodeFilterFunctionRows(filterFunctionWords) {
  if (!(filterFunctionWords instanceof Float32Array) || filterFunctionWords.length === 0) return [];
  const words = filterFunctionWords;
  const stride = FILTER_FUNCTION_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    out[i] = {
      itemIndex: Math.round(words[base]),
      functionIndex: Math.round(words[base + 1]),
      kind: Math.round(words[base + 2]),
      value: words[base + 3],
      offsetX: words[base + 4],
      offsetY: words[base + 5],
      blur: words[base + 6],
      r: words[base + 7],
      g: words[base + 8],
      b: words[base + 9],
      a: words[base + 10],
      resourceId: Math.round(words[base + 11]),
    };
  }
  return out;
}

// M431 COMP-1 phase 2: decode the abi-v9 composed filter-matrix table (one
// 20-f32 row per filter-state descriptor row):
// `[itemIndex, matrix 9, offset 3, alpha, blurPx, flags, reserved x4]`.
function decodeFilterMatrixRows(filterMatrixWords) {
  if (!(filterMatrixWords instanceof Float32Array) || filterMatrixWords.length === 0) return [];
  const words = filterMatrixWords;
  const stride = FILTER_MATRIX_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    const m = base + 1;
    out[i] = {
      itemIndex: Math.round(words[base]),
      matrix: [
        words[m],
        words[m + 1],
        words[m + 2],
        words[m + 3],
        words[m + 4],
        words[m + 5],
        words[m + 6],
        words[m + 7],
        words[m + 8],
      ],
      offset: [words[m + 9], words[m + 10], words[m + 11]],
      alpha: words[base + 13],
      blurPx: words[base + 14],
      flags: Math.round(words[base + 15]),
      reserved: [
        words[base + 16],
        words[base + 17],
        words[base + 18],
        words[base + 19],
      ],
    };
  }
  return out;
}

// M478 COMP-1a: decode the abi-v11 per-step filter-matrix table (one 16-f32
// row per filter-step descriptor row):
// `[itemIndex, stepIndex, matrix 9, offset 3, reserved x2]`.
function decodeFilterStepMatrixRows(filterStepMatrixWords) {
  if (!(filterStepMatrixWords instanceof Float32Array) || filterStepMatrixWords.length === 0) return [];
  const words = filterStepMatrixWords;
  const stride = FILTER_STEP_MATRIX_STRIDE_FLOATS;
  const count = Math.floor(words.length / stride);
  const out = new Array(count);
  for (let i = 0, base = 0; i < count; i += 1, base += stride) {
    const m = base + 2;
    out[i] = {
      itemIndex: Math.round(words[base]),
      stepIndex: Math.round(words[base + 1]),
      matrix: [
        words[m],
        words[m + 1],
        words[m + 2],
        words[m + 3],
        words[m + 4],
        words[m + 5],
        words[m + 6],
        words[m + 7],
        words[m + 8],
      ],
      offset: [
        words[m + 9],
        words[m + 10],
        words[m + 11],
      ],
      reserved: [
        words[base + 14],
        words[base + 15],
      ],
    };
  }
  return out;
}

// Rebuild the JS `item.filterState` descriptor from the kernel descriptor
// tables. The composed colour matrix / offset / alpha / blurPx come strictly
// from the kernel filter-matrix row (`matrixRow`) and per-step `steps`
// matrices strictly from the kernel per-step filter-matrix rows
// (`stepMatrixByKey`); a missing row fails closed with INVALID_OUTPUT_RANGE
// (or is rejected by the table count/itemIndex invariants before this call)
// rather than falling back to a JS matrix re-derive.
function compareFilterFunctionIndex(a, b) {
  return a.functionIndex - b.functionIndex;
}

function compareFilterStepIndex(a, b) {
  return a.stepIndex - b.stepIndex;
}

function reconstructFilterStateDescriptor(state, stepRows, functionRows, strings, itemIndex, matrixRow, stepMatrixByKey) {
  const fnCount = functionRows.length;
  let sortedFns = functionRows;
  if (fnCount > 1) {
    let ordered = true;
    for (let i = 1; i < fnCount; i += 1) {
      if (!(functionRows[i - 1].functionIndex <= functionRows[i].functionIndex)) { ordered = false; break; }
    }
    if (!ordered) {
      const copy = new Array(fnCount);
      for (let i = 0; i < fnCount; i += 1) copy[i] = functionRows[i];
      copy.sort(compareFilterFunctionIndex);
      sortedFns = copy;
    }
  }
  const kindNames = FILTER_KIND_NAME_BY_CODE;
  const functions = new Array(fnCount);
  const unsupported = [];
  for (let i = 0; i < fnCount; i += 1) {
    const row = sortedFns[i];
    const name = kindNames[row.kind];
    if (name === undefined) {
      throw coreError(
        `render-plan kernel filter function row has unknown kind ${row.kind} (item ${itemIndex})`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label: 'filterFunctions', kind: row.kind, itemIndex },
      );
    }
    if (name === 'drop-shadow') {
      functions[i] = {
        name,
        value: {
          type: 'drop-shadow',
          offsetX: row.offsetX,
          offsetY: row.offsetY,
          blur: row.blur,
          color: { r: row.r, g: row.g, b: row.b, a: row.a },
        },
      };
      if (unsupported.indexOf('drop-shadow') < 0) unsupported.push('drop-shadow');
    } else if (name === 'url') {
      const url = row.resourceId > 0 ? strings[row.resourceId - 1] : undefined;
      functions[i] = { name, value: url };
      if (unsupported.indexOf('url') < 0) unsupported.push('url');
    } else {
      functions[i] = { name, value: row.value };
    }
  }
  const stepCount = stepRows.length;
  let sortedSteps = stepRows;
  if (stepCount > 1) {
    let ordered = true;
    for (let i = 1; i < stepCount; i += 1) {
      if (!(stepRows[i - 1].stepIndex <= stepRows[i].stepIndex)) { ordered = false; break; }
    }
    if (!ordered) {
      const copy = new Array(stepCount);
      for (let i = 0; i < stepCount; i += 1) copy[i] = stepRows[i];
      copy.sort(compareFilterStepIndex);
      sortedSteps = copy;
    }
  }
  const steps = new Array(stepCount);
  let cachedStepItem;
  let hasCachedStepItem = false;
  let cachedByStep;
  for (let i = 0; i < stepCount; i += 1) {
    const row = sortedSteps[i];
    const name = kindNames[row.kind];
    if (name === undefined) {
      throw coreError(
        `render-plan kernel filter step row has unknown kind ${row.kind} (item ${itemIndex})`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label: 'filterSteps', kind: row.kind, itemIndex },
      );
    }
    if (!hasCachedStepItem || !Object.is(row.itemIndex, cachedStepItem)) {
      cachedStepItem = row.itemIndex;
      hasCachedStepItem = true;
      cachedByStep = stepMatrixByKey ? stepMatrixByKey.get(row.itemIndex) : undefined;
    }
    const byStep = cachedByStep;
    const stepMatrixRow = byStep !== undefined ? byStep.get(row.stepIndex) : undefined;
    if (!stepMatrixRow) {
      throw coreError(
        `render-plan kernel filter-step-matrix row is missing for item ${row.itemIndex} step ${row.stepIndex} (${name})`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
        { label: 'filterStepMatrices', itemIndex: row.itemIndex, stepIndex: row.stepIndex, stepKind: name },
      );
    }
    steps[i] = {
      name,
      value: row.value,
      matrix: stepMatrixRow.matrix,
      offset: stepMatrixRow.offset,
      alpha: 1,
    };
  }
  if (!matrixRow) {
    throw coreError(
      `render-plan kernel filter-matrix row is missing for filter item ${itemIndex}`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'filterMatrices', itemIndex },
    );
  }
  const alpha = matrixRow.alpha;
  const blurPx = matrixRow.blurPx;
  const flags = state.flags;
  const truncated = (flags & FILTER_STATE_FLAG.TRUNCATED) !== 0;
  const warnings = [];
  if (truncated) {
    if (unsupported.indexOf('chain>8') < 0) unsupported.push('chain>8');
    warnings.push('chain>8');
  }
  const matrix = matrixRow.matrix;
  const offset = matrixRow.offset;
  return {
    brightness: 1,
    grayscale: 0,
    contrast: 1,
    saturate: 1,
    sepia: 0,
    invert: 0,
    hueRotateDeg: 0,
    blurPx,
    opacity: 1,
    supported: (flags & FILTER_STATE_FLAG.SUPPORTED) !== 0,
    unsupported,
    functions,
    warnings,
    steps,
    clampEachStep: true,
    stepCount: steps.length,
    truncated,
    alpha,
    filterAlpha: alpha,
    hasColorOps: (flags & FILTER_STATE_FLAG.HAS_COLOR_OPS) !== 0,
    needsOffscreenPass: (flags & FILTER_STATE_FLAG.NEEDS_OFFSCREEN_PASS) !== 0,
    colorMatrix: matrix.slice(),
    colorOffset: offset.slice(),
    matrix: matrix.slice(),
    offset: offset.slice(),
  };
}

function bgConicNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Object.is(value, -0) ? 0 : value;
}

function formatBgConicNumber(value) {
  return String(Object.is(value, -0) ? 0 : value);
}

function decodeBgConicCenterAxis(words, base, label, recordIndex) {
  const unit = words[base];
  const value = words[base + 1];
  const pxTerm = words[base + 2];
  const reserved = words[base + 3];
  if (!Number.isInteger(unit) || unit < 0 || unit > 9 || unit === 7) {
    throw coreError(
      `render-plan kernel bg-conic record ${recordIndex} ${label} has invalid center unit ${String(unit)}`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'bgConic', record: recordIndex, field: `${label}.unit`, value: unit },
    );
  }
  if (bgConicNumber(value) === null || bgConicNumber(pxTerm) === null || reserved !== 0) {
    throw coreError(
      `render-plan kernel bg-conic record ${recordIndex} ${label} has malformed value/pxTerm/reserved words`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'bgConic', record: recordIndex, field: label },
    );
  }
  if (unit === 0) {
    return { token: { type: 'keyword', keyword: 'center' }, value: 0, unit: 0, pxTerm: 0, fallback: true };
  }
  if (unit === 8) {
    const pct = formatBgConicNumber(value);
    const inner = pxTerm === 0
      ? `${pct}%`
      : (pxTerm > 0 ? `${pct}% + ${formatBgConicNumber(pxTerm)}px` : `${pct}% - ${formatBgConicNumber(-pxTerm)}px`);
    return {
      token: { type: 'length', length: { value: 0, unit: 'calc', expression: `calc(${inner})` } },
      value,
      unit,
      pxTerm,
      fallback: false,
    };
  }
  const unitName = BG_CONIC_UNIT_NAME[unit];
  if (unitName === undefined) {
    throw coreError(
      `render-plan kernel bg-conic record ${recordIndex} ${label} has unsupported center unit ${unit}`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'bgConic', record: recordIndex, field: `${label}.unit`, value: unit },
    );
  }
  return { token: { type: 'length', length: { value, unit: unitName } }, value, unit, pxTerm, fallback: false };
}

function decodeBgConicRecords(words, headerCount) {
  if (headerCount === 0) return [];
  if (!(words instanceof Float32Array)) {
    throw coreError(
      'render-plan kernel bg-conic payload is not a Float32Array',
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'bgConic', headerCount },
    );
  }
  const fail = (record, field, value, message) => {
    throw coreError(
      `render-plan kernel bg-conic record ${record} invalid ${field} (${String(value)}): ${message}`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'bgConic', record, field, value },
    );
  };
  const records = new Array(headerCount);
  let cursor = 0;
  for (let i = 0; i < headerCount; i += 1) {
    if (cursor + BG_CONIC_STRIDE_FLOATS > words.length) {
      fail(i, 'headerBounds', cursor, `payload has ${words.length} floats`);
    }
    const base = cursor;
    const nodeId = words[base + BG_CONIC_OFF.NODE_ID];
    const layerIndex = words[base + BG_CONIC_OFF.LAYER_INDEX];
    const layerCount = words[base + BG_CONIC_OFF.LAYER_COUNT];
    const kind = words[base + BG_CONIC_OFF.KIND];
    const flags = words[base + BG_CONIC_OFF.FLAGS];
    const fromAngleRaw = words[base + BG_CONIC_OFF.FROM_ANGLE_DEG];
    const angleDegRaw = words[base + BG_CONIC_OFF.ANGLE_DEG];
    const stopCount = words[base + BG_CONIC_OFF.STOP_COUNT];
    if (bgConicNumber(nodeId) === null || !Number.isInteger(nodeId)) fail(i, 'nodeId', nodeId, 'expected finite integer');
    if (!Number.isInteger(layerIndex) || !Number.isInteger(layerCount) || layerCount < 1 || layerIndex < 0 || layerIndex >= layerCount) {
      fail(i, 'layerIndex', layerIndex, `layerIndex/layerCount ${layerIndex}/${layerCount} out of range`);
    }
    if (kind !== 3 && kind !== 6) fail(i, 'gradientKind', kind, 'expected 3 (conic) or 6 (repeating-conic)');
    if (!Number.isInteger(flags) || flags < 0 || (flags & ~BG_CONIC_FLAG_KNOWN_MASK) !== 0) {
      fail(i, 'flags', flags, 'unknown header flag bits');
    }
    if (bgConicNumber(fromAngleRaw) === null || bgConicNumber(angleDegRaw) === null) {
      fail(i, 'angle', fromAngleRaw, 'angle fields must be finite');
    }
    if (angleDegRaw < 0 || angleDegRaw > 360) {
      fail(i, 'angleDeg', angleDegRaw, 'angleDeg must be in [0, 360]');
    }
    const fromAngleNull = (flags & BG_CONIC_FLAG.FROM_ANGLE_NULL) !== 0;
    if (fromAngleNull && (fromAngleRaw !== 0 || angleDegRaw !== 0)) {
      fail(i, 'fromAngleDeg', fromAngleRaw, 'FROM_ANGLE_NULL requires zero angle words');
    }
    if ((flags & BG_CONIC_FLAG.REPEATING) !== 0 !== (kind === 6)) {
      fail(i, 'flags', flags, 'REPEATING flag disagrees with gradientKind');
    }
    if (!Number.isInteger(stopCount) || stopCount < 1 || stopCount > 65535) {
      fail(i, 'stopCount', stopCount, 'expected integer in [1, 65535]');
    }
    const cx = decodeBgConicCenterAxis(words, base + BG_CONIC_OFF.CENTER_X, 'centerX', i);
    const cy = decodeBgConicCenterAxis(words, base + BG_CONIC_OFF.CENTER_Y, 'centerY', i);
    if (cx.fallback !== ((flags & BG_CONIC_FLAG.CENTER_X_FALLBACK) !== 0)) {
      fail(i, 'flags', flags, 'CENTER_X_FALLBACK flag disagrees with centerX unit');
    }
    if (cy.fallback !== ((flags & BG_CONIC_FLAG.CENTER_Y_FALLBACK) !== 0)) {
      fail(i, 'flags', flags, 'CENTER_Y_FALLBACK flag disagrees with centerY unit');
    }
    cursor = base + BG_CONIC_STRIDE_FLOATS;
    const stopEnd = cursor + stopCount * BG_CONIC_STOP_STRIDE_FLOATS;
    if (stopEnd > words.length) {
      fail(i, 'stopsBounds', stopEnd, `payload has ${words.length} floats`);
    }
    const stops = new Array(stopCount);
    const paintStops = new Array(stopCount);
    for (let s = 0; s < stopCount; s += 1) {
      const sb = cursor + s * BG_CONIC_STOP_STRIDE_FLOATS;
      const offset = words[sb + BG_CONIC_STOP_OFF.OFFSET];
      const color = [
        words[sb + BG_CONIC_STOP_OFF.COLOR],
        words[sb + BG_CONIC_STOP_OFF.COLOR + 1],
        words[sb + BG_CONIC_STOP_OFF.COLOR + 2],
        words[sb + BG_CONIC_STOP_OFF.COLOR + 3],
      ];
      const stopFlags = words[sb + BG_CONIC_STOP_OFF.FLAGS];
      const unresolved = (stopFlags & BG_CONIC_STOP_FLAG.OFFSET_UNRESOLVED) !== 0;
      if (bgConicNumber(offset) === null) {
        fail(i, 'stopOffset', offset, `stop ${s} offset must be finite`);
      }
      if (!color.every((c) => typeof c === 'number' && Number.isFinite(c) && c >= 0 && c <= 1)) {
        fail(i, 'stopColor', color.join(','), `stop ${s} color channel outside [0, 1]`);
      }
      if (!Number.isInteger(stopFlags) || stopFlags < 0 || (stopFlags & ~BG_CONIC_STOP_FLAG_KNOWN_MASK) !== 0) {
        fail(i, 'stopFlags', stopFlags, `stop ${s} has unknown flag bits`);
      }
      if (words[sb + 6] !== 0 || words[sb + 7] !== 0) {
        fail(i, 'stopReserved', `${words[sb + 6]},${words[sb + 7]}`, `stop ${s} reserved words must be 0`);
      }
      stops[s] = { offset: unresolved ? null : offset, color };
      paintStops[s] = { offset, pos: offset, color };
    }
    const fromAngleDeg = fromAngleNull ? null : fromAngleRaw;
    const angleDeg = bgConicNumber(angleDegRaw % 360);
    const repeating = (flags & BG_CONIC_FLAG.REPEATING) !== 0;
    const center = { x: cx.token, y: cy.token };
    const procedural = {
      kind: 'conic',
      repeating,
      angleDeg,
      fromAngleDeg,
      center,
      stops,
    };
    records[i] = {
      nodeId: Math.round(nodeId),
      layerIndex,
      layerCount,
      kind,
      flags,
      gradientKind: kind,
      fromAngleDeg,
      angleDeg,
      repeating,
      centerX: cx,
      centerY: cy,
      centerXUnit: cx.unit,
      centerYUnit: cy.unit,
      centerXValue: cx.value,
      centerYValue: cy.value,
      centerXPxTerm: cx.pxTerm,
      centerYPxTerm: cy.pxTerm,
      center,
      stops,
      stopCount,
      procedural,
      paintStops,
    };
    cursor = stopEnd;
  }
  if (cursor !== words.length) {
    throw coreError(
      `render-plan kernel bg-conic payload has ${words.length - cursor} trailing float(s) after ${headerCount} header row(s)`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'bgConic', consumed: cursor, words: words.length, headerCount },
    );
  }
  return records;
}

// Fallback px resolution for a decoded center token when `item.extra` does
// not carry numeric kernel center slots; `conic_center_axis` in Rust mirrors
// these unit codes (0 center, 1 px, 2 %, 3 em, 4 rem, 5 vw, 6 vh, 8 linear
// calc, 9 ch).
function bgConicCenterAxisPx(axis, axisSize, axisUnitBasePx, remBasePx, viewportPx) {
  const size = Number.isFinite(axisSize) ? axisSize : 0;
  const fontPx = Number.isFinite(axisUnitBasePx) ? axisUnitBasePx : 16;
  const rootPx = Number.isFinite(remBasePx) ? remBasePx : 16;
  const vp = Number.isFinite(viewportPx) ? viewportPx : size;
  switch (axis.unit) {
    case 0: return size * 0.5;
    case 1: return axis.value;
    case 2: return (axis.value / 100) * size;
    case 3: return axis.value * fontPx;
    case 4: return axis.value * rootPx;
    case 5: return (axis.value / 100) * vp;
    case 6: return (axis.value / 100) * vp;
    case 8: return (axis.value / 100) * size + axis.pxTerm;
    case 9: return axis.value * 0.5 * fontPx;
    default: return size * 0.5;
  }
}

// Attach decoded kernel conic params to the kind-10 (`CONIC_GRAD`) plan items
// and the matching `plan.backgroundLayers[].layers[]` mirror entries.
// Conic header word 0 carries the origin nodeId (pseudo conic layers share
// the element's nodeId and carry no pseudo word). For any fixed
// `(nodeId, layerIndex, layerCount)` triple, conic headers and kind-10 items
// are both emitted once per painted surface that paints that layer (element
// box surface first, then `::before` / children / `::after` in walk order,
// ascending layerIndex in the header payload, `bg_layer_info` carrying each
// kind-10 item's layerIndex/layerCount/pseudo), so matching each kind-10 item
// in item order against the next unconsumed header of the same triple pairs
// element and pseudo surfaces without cross-assignment.
function attachBgConicToPlan(records, items, bgLayerInfoRecords, backgroundLayers, viewport, rootFontSize) {
  if (records.length === 0) return;

  const infoByItemIndex = new Map();
  for (const info of bgLayerInfoRecords || []) {
    if (!info || info.layerType !== BG_LAYER_TYPE_GRADIENT || typeof info.itemIndex !== 'number') continue;
    if (!infoByItemIndex.has(info.itemIndex)) infoByItemIndex.set(info.itemIndex, info);
  }

  const queues = new Map();
  for (const record of records) {
    const key = `${record.nodeId}:${record.layerIndex}:${record.layerCount}`;
    const queue = queues.get(key);
    if (queue) queue.push(record);
    else queues.set(key, [record]);
  }

  const proceduralByItemIndex = new Map();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || Math.round(item.kind) !== 10) continue;
    const info = infoByItemIndex.get(i);
    const layerIndex = info ? info.layerIndex : (Number.isInteger(item.layerIndex) ? item.layerIndex : 0);
    const layerCount = info ? info.layerCount : (Number.isInteger(item.layerCount) ? item.layerCount : 1);
    const key = `${Math.round(item.nodeId)}:${layerIndex}:${layerCount}`;
    const queue = queues.get(key);
    const record = queue && queue.length > 0 ? queue.shift() : null;
    if (!record) continue;
    attachBgConicRecordToItem(record, item, viewport, rootFontSize);
    proceduralByItemIndex.set(i, record.procedural);
  }

  for (const entry of backgroundLayers || []) {
    if (!entry || !Array.isArray(entry.layers)) continue;
    for (const layer of entry.layers) {
      if (!layer || typeof layer !== 'object') continue;
      if (Number.isInteger(layer.itemIndex) && proceduralByItemIndex.has(layer.itemIndex)) {
        layer.procedural = proceduralByItemIndex.get(layer.itemIndex);
      }
    }
  }
}

function attachBgConicRecordToItem(record, item, viewport, rootFontSize) {
  const rect = Array.isArray(item.rect) && item.rect.length >= 4 ? item.rect : [0, 0, 0, 0];
  const w = Number.isFinite(rect[2]) ? rect[2] : 0;
  const h = Number.isFinite(rect[3]) ? rect[3] : 0;
  const prevExtra = Array.isArray(item.extra) ? item.extra : [];
  const cx = Number.isFinite(prevExtra[1])
    ? prevExtra[1]
    : bgConicCenterAxisPx(record.centerX, w, 16, rootFontSize, viewport && viewport.width);
  const cy = Number.isFinite(prevExtra[2])
    ? prevExtra[2]
    : bgConicCenterAxisPx(record.centerY, h, 16, rootFontSize, viewport && viewport.height);
  const effectiveFrom = record.fromAngleDeg !== null ? record.fromAngleDeg : record.angleDeg;
  const opacity = Number.isFinite(item.opacity) ? item.opacity : 1;
  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  // `batch.mjs` `createInstanceFields` / `conicGradientGeometry` read
  // `gradient.kind` / `angleDeg` / `fromAngleDeg` / `center` / `stops` and
  // `extra` / `uvRect`; `renderer.mjs` `planItemHasConicGradient` keeps the
  // direct pre-packed path whenever `gradient.stopBase` is present. Stamp
  // the kernel's pre-interned stop range from `item.uvRect` so attaching
  // `gradient` never triggers a stop re-intern repack, and keep
  // `procedural.stops` verbatim from the kernel conic rows (`offset: null`
  // for `OFFSET_UNRESOLVED` length stops).
  const gradient = {
    kind: 'conic',
    type: 'conic',
    angleDeg: effectiveFrom,
    fromAngleDeg: effectiveFrom,
    center: { x: cx, y: cy },
    stops: record.paintStops.map((stop) => ({ offset: stop.offset, color: stop.color.slice() })),
    repeating: record.repeating,
  };
  if (Array.isArray(item.uvRect) && Number.isFinite(item.uvRect[0]) && Number.isFinite(item.uvRect[1])) {
    gradient.stopBase = item.uvRect[0];
    gradient.stopCount = record.stopCount;
  }
  item.procedural = record.procedural;
  item.gradient = gradient;
  if (record.repeating) {
    // GRADIENT_REPEAT = 8 (INSTANCE_FLAGS.GRADIENT_REPEAT in air-render/shaders).
    item.flags = (item.flags | 0) | 8;
  }
  item.extra = [
    Number.isFinite(prevExtra[0]) ? prevExtra[0] : effectiveFrom,
    cx,
    cy,
    Number.isFinite(prevExtra[3]) ? prevExtra[3] : 0,
  ];
  if (Array.isArray(item.uvRect) && item.uvRect.length >= 4) {
    item.uvRect = [item.uvRect[0], record.stopCount, item.uvRect[2], item.uvRect[3]];
  }
  const firstStop = record.stops[0];
  if (firstStop) {
    item.color = [
      firstStop.color[0],
      firstStop.color[1],
      firstStop.color[2],
      clamp01(firstStop.color[3] * opacity),
    ];
  }
}

// M674: attach per-side border colors decoded from the kernel UST1 textExtras
// rows (fieldMask bit1) onto non-uniform plan items. Alpha is premultiplied by
// the item opacity exactly like the kernel's single borderColor word
// (batch.mjs expandPerSideBorderSpecs drops opacity on the strips). Uniform or
// fully transparent sides stay on the single borderColor path.
function attachKernelBorderColors(out, items) {
  const prepared = out.prepared || null;
  const byNode = prepared && prepared.borderColorsByNode instanceof Map ? prepared.borderColorsByNode : null;
  if (byNode === null || byNode.size === 0) return;
  // M859: index the nodeId:pseudoCode map by numeric nodeId + pseudo slot so
  // the per-item probe allocates no key strings; non-numeric keys stay in a
  // string fallback map with the original lookup semantics.
  const numericByNode = new Map();
  const stringByNode = new Map();
  for (const [key, sides] of byNode) {
    const sep = key.lastIndexOf(':');
    const nodePart = sep < 0 ? key : key.slice(0, sep);
    const pcodePart = sep < 0 ? '' : key.slice(sep + 1);
    const pcode = pcodePart === '0' ? 0 : (pcodePart === '1' ? 1 : (pcodePart === '2' ? 2 : -1));
    const nodeNum = Number(nodePart);
    if (sep > 0 && pcode >= 0 && String(nodeNum) === nodePart) {
      let slots = numericByNode.get(nodeNum);
      if (slots === undefined) {
        slots = [undefined, undefined, undefined];
        numericByNode.set(nodeNum, slots);
      }
      slots[pcode] = sides;
    } else {
      stringByNode.set(key, sides);
    }
  }
  const hasStringKeys = stringByNode.size > 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    let sides;
    const slots = numericByNode.get(item.nodeId);
    const pcode = item.pseudo === '::before' ? 1 : (item.pseudo === '::after' ? 2 : 0);
    if (slots !== undefined) {
      sides = slots[pcode];
    }
    if (sides === undefined && hasStringKeys) {
      sides = stringByNode.get(`${item.nodeId}:${pcode}`);
    }
    if (!Array.isArray(sides) || sides.length < 4) continue;
    const rawOpacity = Number(item.opacity);
    const opacity = Number.isFinite(rawOpacity) ? clamp01(rawOpacity) : 1;
    // Unrolled side computation: scalar locals first, fresh side arrays only
    // when the four sides actually differ (the output keeps independent arrays).
    const s0 = sides[0];
    const s1 = sides[1];
    const s2 = sides[2];
    const s3 = sides[3];
    let r0 = 0; let g0 = 0; let b0 = 0; let a0 = 0;
    let r1 = 0; let g1 = 0; let b1 = 0; let a1 = 0;
    let r2 = 0; let g2 = 0; let b2 = 0; let a2 = 0;
    let r3 = 0; let g3 = 0; let b3 = 0; let a3 = 0;
    if (Array.isArray(s0)) {
      const a = Number.isFinite(Number(s0[3])) ? Number(s0[3]) : 0;
      if (a > 0) {
        const alpha = clamp01(a * opacity);
        if (alpha > 0) { r0 = Number(s0[0]) || 0; g0 = Number(s0[1]) || 0; b0 = Number(s0[2]) || 0; a0 = alpha; }
      }
    }
    if (Array.isArray(s1)) {
      const a = Number.isFinite(Number(s1[3])) ? Number(s1[3]) : 0;
      if (a > 0) {
        const alpha = clamp01(a * opacity);
        if (alpha > 0) { r1 = Number(s1[0]) || 0; g1 = Number(s1[1]) || 0; b1 = Number(s1[2]) || 0; a1 = alpha; }
      }
    }
    if (Array.isArray(s2)) {
      const a = Number.isFinite(Number(s2[3])) ? Number(s2[3]) : 0;
      if (a > 0) {
        const alpha = clamp01(a * opacity);
        if (alpha > 0) { r2 = Number(s2[0]) || 0; g2 = Number(s2[1]) || 0; b2 = Number(s2[2]) || 0; a2 = alpha; }
      }
    }
    if (Array.isArray(s3)) {
      const a = Number.isFinite(Number(s3[3])) ? Number(s3[3]) : 0;
      if (a > 0) {
        const alpha = clamp01(a * opacity);
        if (alpha > 0) { r3 = Number(s3[0]) || 0; g3 = Number(s3[1]) || 0; b3 = Number(s3[2]) || 0; a3 = alpha; }
      }
    }
    if (r1 === r0 && g1 === g0 && b1 === b0 && a1 === a0
      && r2 === r0 && g2 === g0 && b2 === b0 && a2 === a0
      && r3 === r0 && g3 === g0 && b3 === b0 && a3 === a0) continue;
    item.borderColors = [[r0, g0, b0, a0], [r1, g1, b1, a1], [r2, g2, b2, a2], [r3, g3, b3, a3]];
  }
}

const EMPTY_DECODE_ROWS = [];
const EMPTY_DECODE_F32 = new Float32Array(0);
const EMPTY_DECODE_U32 = new Uint32Array(0);
const EMPTY_DECODE_MAP = new Map();

function buildDecodeNodeMetaMap(runsInfo) {
  const nodeMetaMap = new Map();
  const runsInfoLen = Array.isArray(runsInfo) ? runsInfo.length : 0;
  for (let ri = 0; ri < runsInfoLen; ri += 1) {
    const info = runsInfo[ri];
    if (!info || !info.nodeMeta) continue;
    const nodeMeta = info.nodeMeta;
    const infoNodeId = info.nodeId;
    let entry = nodeMetaMap.get(infoNodeId);
    if (!entry) {
      entry = {
        selectionRecord: nodeMeta.selectionRecord || null,
        textGradient: nodeMeta.textGradient || null,
        decorations: [],
        fontSize: nodeMeta.fontSize || 16,
      };
      nodeMetaMap.set(infoNodeId, entry);
    }
    const decos = nodeMeta.decorations || EMPTY_DECODE_ROWS;
    const entryDecos = entry.decorations;
    for (let di = 0, dn = decos.length; di < dn; di += 1) {
      const deco = decos[di];
      const lineCode = deco.lineCode;
      const styleCode = deco.styleCode;
      let found = false;
      for (let ei = 0, en = entryDecos.length; ei < en; ei += 1) {
        const d = entryDecos[ei];
        if (d.lineCode === lineCode && d.styleCode === styleCode) { found = true; break; }
      }
      if (!found) entryDecos.push(deco);
    }
  }
  return nodeMetaMap;
}

function attachDecodeTextShadowItem(bases, itemIndex) {
  const ctx = this;
  const item = ctx.items[itemIndex];
  if (!item) return;
  const { textShadowMeta, pseudoTextShadowMeta, shadowWords } = ctx;
  let layers = null;
  const pcode = item.pseudo === "::before" ? 1 : (item.pseudo === "::after" ? 2 : 0);
  const meta = pcode !== 0
    ? (pseudoTextShadowMeta ? pseudoTextShadowMeta.get(`${item.nodeId}:${pcode}:${f32Bits(item.opacity)}`) : null)
    : (textShadowMeta ? textShadowMeta.get(item.nodeId) : null);
  if (meta && Array.isArray(meta.layers) && meta.layers.length > 0) {
    const metaLayers = meta.layers;
    const rebuilt = [];
    for (let li = 0, ln = metaLayers.length; li < ln; li += 1) {
      const raw = metaLayers[li];
      const alpha = clamp01(raw.color[3] * meta.opacity);
      if (!(alpha > 0)) continue;
      rebuilt.push({
        x: raw.x,
        y: raw.y,
        blur: raw.blur,
        color: [raw.color[0], raw.color[1], raw.color[2], alpha],
      });
    }
    if (rebuilt.length === bases.length) layers = rebuilt;
  }
  if (!layers) {
    const baseCount = bases.length;
    layers = new Array(baseCount);
    for (let bi = 0; bi < baseCount; bi += 1) {
      const base = bases[bi];
      layers[bi] = {
        x: shadowWords[base + 1],
        y: shadowWords[base + 2],
        blur: shadowWords[base + 3],
        color: [
          shadowWords[base + 4],
          shadowWords[base + 5],
          shadowWords[base + 6],
          shadowWords[base + 7],
        ],
      };
    }
  }
  if (Array.isArray(item.textShadow)) {
    for (let li = 0, ln = layers.length; li < ln; li += 1) item.textShadow.push(layers[li]);
  } else {
    item.textShadow = layers;
  }
}

function decodeKernelOutputs(out) {
  const prepared = out.prepared;
  const viewport = prepared.viewport;
  const itemWords = out.itemWords;
  const items = decodeItemRows(itemWords);
  attachKernelBorderColors(out, items);
  applyItemMatrixRows(items, out.itemMatrixWords);
  // Reattach text-shadow layers (stride 8: [itemIndex, x, y, blur, r, g, b, a]).
  // M296 S2i-0: the kernel table stores the layer alpha as f32 (rounded after
  // `clamp01(rawAlpha * opacity)`), which drifts by one f32 ulp from the JS
  // expander's f64 `scaledTextShadows` product at arbitrary opacity. Rebuild
  // the layers from the staged raw shadow row (x/y/blur/rgb f64) and recompute
  // alpha in f64 with the staged accumulated glyph opacity so reattached
  // layers match the JS plan oracle byte-for-byte. Fall back to the table row
  // whenever the raw layer sequence cannot be aligned 1:1 (invisible-layer
  // count mismatch, or unavailable/ambiguous staged meta).
  const rawTextShadowMeta = prepared ? prepared.nodeTextShadowMeta : null;
  const textShadowMeta = rawTextShadowMeta instanceof Map ? rawTextShadowMeta : null;
  const rawPseudoTextShadowMeta = prepared ? prepared.pseudoTextShadowMeta : null;
  const pseudoTextShadowMeta = rawPseudoTextShadowMeta instanceof Map ? rawPseudoTextShadowMeta : null;
  const pseudoItemMeta = prepared && prepared.pseudoItemMeta instanceof Map
    ? prepared.pseudoItemMeta
    : null;
  const shadowWords = out.textShadows;
  const textShadowCount = Math.floor(shadowWords.length / TEXT_SHADOW_STRIDE_FLOATS);
  if (textShadowCount > 0) {
    const nextRow = new Int32Array(textShadowCount);
    const headRow = new Map();
    for (let i = textShadowCount - 1, base = i * TEXT_SHADOW_STRIDE_FLOATS; i >= 0; i -= 1, base -= TEXT_SHADOW_STRIDE_FLOATS) {
      const itemIndex = Math.round(shadowWords[base]);
      const prevHead = headRow.get(itemIndex);
      nextRow[i] = prevHead === undefined ? -1 : prevHead;
      headRow.set(itemIndex, i);
    }
    const itemLen = items.length;
    for (let i = 0, base = 0; i < textShadowCount; i += 1, base += TEXT_SHADOW_STRIDE_FLOATS) {
      if (headRow.get(Math.round(shadowWords[base])) !== i) continue;
      const itemIndex = Math.round(shadowWords[base]);
      if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= itemLen) continue;
      const item = items[itemIndex];
      if (!item) continue;
      const pcode = item.pseudo === "::before" ? 1 : (item.pseudo === "::after" ? 2 : 0);
      const meta = pcode !== 0
        ? (pseudoTextShadowMeta ? pseudoTextShadowMeta.get(`${item.nodeId}:${pcode}:${f32Bits(item.opacity)}`) : null)
        : (textShadowMeta ? textShadowMeta.get(item.nodeId) : null);
      let layers = null;
      if (meta && Array.isArray(meta.layers) && meta.layers.length > 0) {
        const metaLayers = meta.layers;
        const rebuilt = [];
        for (let li = 0, ln = metaLayers.length; li < ln; li += 1) {
          const raw = metaLayers[li];
          const alpha = clamp01(raw.color[3] * meta.opacity);
          if (!(alpha > 0)) continue;
          rebuilt.push({
            x: raw.x,
            y: raw.y,
            blur: raw.blur,
            color: [raw.color[0], raw.color[1], raw.color[2], alpha],
          });
        }
        let matched = 0;
        for (let r = i; r !== -1; r = nextRow[r]) matched += 1;
        if (matched === rebuilt.length) layers = rebuilt;
      }
      if (!layers) {
        let count = 0;
        for (let r = i; r !== -1; r = nextRow[r]) count += 1;
        layers = new Array(count);
        let li = 0;
        for (let r = i; r !== -1; r = nextRow[r], li += 1) {
          const base = r * TEXT_SHADOW_STRIDE_FLOATS;
          layers[li] = {
            x: shadowWords[base + 1],
            y: shadowWords[base + 2],
            blur: shadowWords[base + 3],
            color: [
              shadowWords[base + 4],
              shadowWords[base + 5],
              shadowWords[base + 6],
              shadowWords[base + 7],
            ],
          };
        }
      }
      if (Array.isArray(item.textShadow)) {
        for (let li = 0, ln = layers.length; li < ln; li += 1) item.textShadow.push(layers[li]);
      } else {
        item.textShadow = layers;
      }
    }
  }
  // Composite items reattach resolvedClipPath decoded from the clip table.
  if (out.clipTable) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if ((item.flags & CLIP_PATH_FLAG) === 0) continue;
      const composite = item.kind === RENDER_KIND.BACKDROP_BLUR
        || item.role === 'filter'
        || item.role === 'backdrop-blur'
        || item.role === 'group-open'
        || item.role === 'group-close';
      if (!composite) continue;
      const shape = decodeClipShapeFromTable(out.clipTable, Math.round(item.auxHandle));
      if (shape) item.resolvedClipPath = shape;
    }
  }
  // M377 S2e: decode the group table + filter-state descriptor tables, attach
  // the marker / filter item metadata, and materialize plan.groups /
  // item.filterState / item.filter. The kernel owns the structural decisions
  // and supplies composed + per-step matrices from the filter-matrix and
  // filter-step-matrix tables; missing/malformed matrix rows fail closed.
  const groupWords = out.groups;
  const groupStride = GROUP_STRIDE_FLOATS;
  const groupCount = groupWords instanceof Float32Array ? Math.floor(groupWords.length / groupStride) : 0;
  const groups = new Array(groupCount);
  for (let gi = 0, gb = 0; gi < groupCount; gi += 1, gb += groupStride) {
    const rowGroupId = Math.round(groupWords[gb]);
    const rowNodeId = Math.round(groupWords[gb + 1]);
    const rowOpenItemIndex = Math.round(groupWords[gb + 2]);
    const rowCloseItemIndex = Math.round(groupWords[gb + 3]);
    const rowItemStart = Math.round(groupWords[gb + 4]);
    const rowItemEnd = Math.round(groupWords[gb + 5]);
    const rowOpacity = groupWords[gb + 6];
    const rowBlendCode = Math.round(groupWords[gb + 7]);
    const rowIsolationCode = Math.round(groupWords[gb + 8]);
    const rowIsolated = Math.round(groupWords[gb + 9]);
    const rowPseudoCode = Math.round(groupWords[gb + 10]);
    const openItem = items[rowOpenItemIndex];
    const closeItem = items[rowCloseItemIndex];
    if (!openItem || openItem.roleCode !== ROLE_GROUP_OPEN_CODE) {
      throw coreError(
        `render-plan kernel group table row ${rowGroupId} open marker index ${rowOpenItemIndex} is invalid`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label: 'groups', groupId: rowGroupId, openItemIndex: rowOpenItemIndex },
      );
    }
    if (!closeItem || closeItem.roleCode !== ROLE_GROUP_CLOSE_CODE) {
      throw coreError(
        `render-plan kernel group table row ${rowGroupId} close marker index ${rowCloseItemIndex} is invalid`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label: 'groups', groupId: rowGroupId, closeItemIndex: rowCloseItemIndex },
      );
    }
    const blendMode = BLEND_MODE_BY_CODE[rowBlendCode];
    if (blendMode === undefined) {
      throw coreError(
        `render-plan kernel group table row ${rowGroupId} has unknown blend code ${rowBlendCode}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label: 'groups', groupId: rowGroupId, blendCode: rowBlendCode },
      );
    }
    const isolation = ISOLATION_KEYWORD_BY_CODE[rowIsolationCode];
    if (isolation === undefined) {
      throw coreError(
        `render-plan kernel group table row ${rowGroupId} has unknown isolation code ${rowIsolationCode}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label: 'groups', groupId: rowGroupId, isolationCode: rowIsolationCode },
      );
    }
    const isolated = rowIsolated === 1;
    const descriptor = openItem.radiusY
      ? {
        groupId: rowGroupId,
        nodeId: rowNodeId,
        openItemIndex: rowOpenItemIndex,
        closeItemIndex: rowCloseItemIndex,
        itemStart: rowItemStart,
        itemEnd: rowItemEnd,
        bounds: openItem.rect.slice(),
        rect: openItem.rect.slice(),
        radius: openItem.radius.slice(),
        radiusY: openItem.radiusY.slice(),
        opacity: rowOpacity,
        blendMode,
        mixBlendMode: blendMode,
        isolation,
        isolated,
      }
      : {
        groupId: rowGroupId,
        nodeId: rowNodeId,
        openItemIndex: rowOpenItemIndex,
        closeItemIndex: rowCloseItemIndex,
        itemStart: rowItemStart,
        itemEnd: rowItemEnd,
        bounds: openItem.rect.slice(),
        rect: openItem.rect.slice(),
        radius: openItem.radius.slice(),
        opacity: rowOpacity,
        blendMode,
        mixBlendMode: blendMode,
        isolation,
        isolated,
      };
    if (rowPseudoCode === 1) descriptor.pseudo = '::before';
    else if (rowPseudoCode === 2) descriptor.pseudo = '::after';
    groups[gi] = descriptor;
    openItem.groupId = rowGroupId;
    openItem.groupBoundary = 'open';
    openItem.blendMode = blendMode;
    openItem.mixBlendMode = blendMode;
    openItem.isolation = isolation;
    openItem.isolated = isolated;
    openItem.itemStart = rowItemStart;
    openItem.itemEnd = rowItemEnd;
    closeItem.groupId = rowGroupId;
    closeItem.groupBoundary = 'close';
    closeItem.blendMode = blendMode;
    closeItem.mixBlendMode = blendMode;
    closeItem.isolation = isolation;
    closeItem.isolated = isolated;
  }

  const filterStates = decodeFilterStateRows(out.filterStates);
  const filterSteps = decodeFilterStepRows(out.filterSteps);
  const filterFunctions = decodeFilterFunctionRows(out.filterFunctions);
  // M431 COMP-1 phase 2: decode the abi-v9 composed filter-matrix table when
  // the bound core exposes the exports. Contract: one row per filter-state
  // row in the same order, with matching itemIndex / alpha / blurPx / flags
  // and zero reserved words; any violation fails closed.
  const filterMatrixAvailable = out.filterMatrixAvailable === true;
  const filterMatrices = filterMatrixAvailable ? decodeFilterMatrixRows(out.filterMatrices) : [];
  if (filterStates.length > 0 && !filterMatrixAvailable) {
    throw coreError(
      `render-plan kernel filter-state table has ${filterStates.length} row(s) but the filter-matrix table is unavailable`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'filterMatrices', stateCount: filterStates.length, matrixCount: 0 },
    );
  }
  if (filterMatrixAvailable) {
    if (filterMatrices.length !== filterStates.length) {
      throw coreError(
        `render-plan kernel filter-matrix table has ${filterMatrices.length} row(s) but the filter-state table has ${filterStates.length} row(s)`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
        { label: 'filterMatrices', matrixCount: filterMatrices.length, stateCount: filterStates.length },
      );
    }
    for (let i = 0, fn = filterStates.length; i < fn; i += 1) {
      const state = filterStates[i];
      const row = filterMatrices[i];
      if (row.itemIndex !== state.itemIndex) {
        throw coreError(
          `render-plan kernel filter-matrix row ${i} references item ${row.itemIndex} but filter-state row ${i} references item ${state.itemIndex}`,
          RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
          { label: 'filterMatrices', row: i, itemIndex: row.itemIndex, expectedItemIndex: state.itemIndex },
        );
      }
      if (row.flags !== state.flags || !Object.is(row.alpha, state.alpha) || !Object.is(row.blurPx, state.blurPx)) {
        throw coreError(
          `render-plan kernel filter-matrix row ${i} (item ${row.itemIndex}) disagrees with its filter-state row (alpha ${row.alpha}/${state.alpha}, blurPx ${row.blurPx}/${state.blurPx}, flags ${row.flags}/${state.flags})`,
          RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
          { label: 'filterMatrices', row: i, itemIndex: row.itemIndex },
        );
      }
      let finite = Number.isFinite(row.alpha) && Number.isFinite(row.blurPx);
      const rm = row.matrix;
      for (let k = 0; finite && k < rm.length; k += 1) {
        if (!Number.isFinite(rm[k])) finite = false;
      }
      const ro = row.offset;
      for (let k = 0; finite && k < ro.length; k += 1) {
        if (!Number.isFinite(ro[k])) finite = false;
      }
      const rr = row.reserved;
      for (let k = 0; finite && k < rr.length; k += 1) {
        if (rr[k] !== 0) finite = false;
      }
      if (!finite) {
        throw coreError(
          `render-plan kernel filter-matrix row ${i} (item ${row.itemIndex}) carries a non-finite matrix/offset/alpha/blurPx or non-zero reserved word`,
          RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
          { label: 'filterMatrices', row: i, itemIndex: row.itemIndex },
        );
      }
    }
  }
  const filterStepsByItem = new Map();
  for (let si = 0, sn = filterSteps.length; si < sn; si += 1) {
    const row = filterSteps[si];
    const list = filterStepsByItem.get(row.itemIndex);
    if (list) list.push(row);
    else filterStepsByItem.set(row.itemIndex, [row]);
  }
  // M478 COMP-1a: decode the abi-v11 per-step filter-matrix table when the
  // bound core exposes the exports. Contract: one row per filter-step row in
  // the same order with matching itemIndex / stepIndex, finite matrix /
  // offset and zero reserved words; any violation fails closed.
  const filterStepMatrixAvailable = out.filterStepMatrixAvailable === true;
  const filterStepMatrices = filterStepMatrixAvailable
    ? decodeFilterStepMatrixRows(out.filterStepMatrices)
    : [];
  let filterStepMatrixByKey = null;
  if (filterSteps.length > 0 && !filterStepMatrixAvailable) {
    throw coreError(
      `render-plan kernel filter-step table has ${filterSteps.length} row(s) but the filter-step-matrix table is unavailable`,
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      { label: 'filterStepMatrices', stepCount: filterSteps.length, matrixCount: 0 },
    );
  }
  if (filterStepMatrixAvailable) {
    if (filterStepMatrices.length !== filterSteps.length) {
      throw coreError(
        `render-plan kernel filter-step-matrix table has ${filterStepMatrices.length} row(s) but the filter-step table has ${filterSteps.length} row(s)`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
        { label: 'filterStepMatrices', matrixCount: filterStepMatrices.length, stepCount: filterSteps.length },
      );
    }
    for (let i = 0, sn = filterSteps.length; i < sn; i += 1) {
      const step = filterSteps[i];
      const row = filterStepMatrices[i];
      if (row.itemIndex !== step.itemIndex || row.stepIndex !== step.stepIndex) {
        throw coreError(
          `render-plan kernel filter-step-matrix row ${i} references item ${row.itemIndex} step ${row.stepIndex} but filter-step row ${i} references item ${step.itemIndex} step ${step.stepIndex}`,
          RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
          {
            label: 'filterStepMatrices',
            row: i,
            itemIndex: row.itemIndex,
            stepIndex: row.stepIndex,
            expectedItemIndex: step.itemIndex,
            expectedStepIndex: step.stepIndex,
          },
        );
      }
      let finite = true;
      const rm = row.matrix;
      for (let k = 0; k < rm.length; k += 1) {
        if (!Number.isFinite(rm[k])) { finite = false; break; }
      }
      const ro = row.offset;
      for (let k = 0; finite && k < ro.length; k += 1) {
        if (!Number.isFinite(ro[k])) finite = false;
      }
      const rr = row.reserved;
      for (let k = 0; finite && k < rr.length; k += 1) {
        if (rr[k] !== 0) finite = false;
      }
      if (!finite) {
        throw coreError(
          `render-plan kernel filter-step-matrix row ${i} (item ${row.itemIndex} step ${row.stepIndex}) carries a non-finite matrix/offset or non-zero reserved word`,
          RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
          { label: 'filterStepMatrices', row: i, itemIndex: row.itemIndex, stepIndex: row.stepIndex },
        );
      }
      if (filterStepMatrixByKey === null) filterStepMatrixByKey = new Map();
      let byStep = filterStepMatrixByKey.get(row.itemIndex);
      if (byStep === undefined) {
        byStep = new Map();
        filterStepMatrixByKey.set(row.itemIndex, byStep);
      }
      byStep.set(row.stepIndex, row);
    }
  }
  const filterFunctionsByItem = new Map();
  for (let fi = 0, fn = filterFunctions.length; fi < fn; fi += 1) {
    const row = filterFunctions[fi];
    const list = filterFunctionsByItem.get(row.itemIndex);
    if (list) list.push(row);
    else filterFunctionsByItem.set(row.itemIndex, [row]);
  }
  const preparedUst1 = prepared ? prepared.ust1Words : null;
  const filterUst1Info = filterStates.length > 0 && preparedUst1 !== null && preparedUst1 !== undefined
    ? readUst1S2dInfo(preparedUst1)
    : null;
  const filterStrings = filterUst1Info ? filterUst1Info.strings : EMPTY_DECODE_ROWS;
  for (let stateIndex = 0, fsn = filterStates.length; stateIndex < fsn; stateIndex += 1) {
    const state = filterStates[stateIndex];
    const item = items[state.itemIndex];
    if (!item || item.role !== 'filter') {
      throw coreError(
        `render-plan kernel filter state row references item ${state.itemIndex} which is not a filter item`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label: 'filterStates', itemIndex: state.itemIndex },
      );
    }
    const itemIndex = state.itemIndex;
    const descriptor = reconstructFilterStateDescriptor(
      state,
      filterStepsByItem.get(itemIndex) || EMPTY_DECODE_ROWS,
      filterFunctionsByItem.get(itemIndex) || EMPTY_DECODE_ROWS,
      filterStrings,
      itemIndex,
      filterMatrices[stateIndex] || null,
      filterStepMatrixByKey,
    );
    item.filterState = descriptor;
    item.filter = {
      blur: descriptor.blurPx !== undefined ? descriptor.blurPx : 0,
      blurPx: descriptor.blurPx !== undefined ? descriptor.blurPx : 0,
      steps: descriptor.steps,
      alpha: descriptor.alpha,
      filterAlpha: descriptor.filterAlpha !== undefined ? descriptor.filterAlpha : descriptor.alpha,
      clampEachStep: descriptor.clampEachStep,
      stepCount: descriptor.stepCount,
      needsOffscreenPass: descriptor.needsOffscreenPass,
      supported: descriptor.supported,
      unsupported: descriptor.unsupported,
      state: descriptor,
    };
  }
  // M268 S2c: reattach text decoration / selection / gradient / selected /
  // ellipsis metadata and materialize the textDecorations / selectionHighlights
  // mirrors from the staged descriptor info + item row word 70 bits.
  const runsInfo = prepared.runsInfo;
  let nodeMetaMap = null;
  const textDecorations = [];
  const selectionHighlights = [];
  for (let i = 0, itemCount = items.length; i < itemCount; i += 1) {
    const item = items[i];
    const metaBits = item.textMeta | 0;
    const roleCode = item.roleCode;
    if (roleCode === 3) {
      if ((metaBits & TEXT_META_ITEM.SELECTED) !== 0) item.selected = true;
      if ((metaBits & TEXT_META_ITEM.ELLIPSIS) !== 0) item.ellipsis = true;
      if ((metaBits & TEXT_META_ITEM.TEXT_GRADIENT) !== 0) {
        if (nodeMetaMap === null) nodeMetaMap = buildDecodeNodeMetaMap(runsInfo);
        const nm = nodeMetaMap.get(item.nodeId);
        if (nm && nm.textGradient) {
          const cloned = cloneGradientMirror(nm.textGradient.normalized);
          if (cloned) item.textGradient = cloned;
        }
      }
    } else if (roleCode === 9) {
      const lineCode = (metaBits >> TEXT_META_ITEM.DECO_LINE_SHIFT) & 0x7;
      const styleCode = (metaBits >> TEXT_META_ITEM.DECO_STYLE_SHIFT) & 0x7;
      const line = DECO_LINE_NAME_BY_CODE[lineCode] || 'underline';
      const style = DECO_STYLE_NAME_BY_CODE[styleCode] || 'solid';
      if (nodeMetaMap === null) nodeMetaMap = buildDecodeNodeMetaMap(runsInfo);
      const nm = nodeMetaMap.get(item.nodeId);
      let decoEntry = null;
      if (nm) {
        const decos = nm.decorations;
        for (let di = 0, dn = decos.length; di < dn; di += 1) {
          const d = decos[di];
          if (d.lineCode === lineCode && d.styleCode === styleCode) { decoEntry = d; break; }
        }
        if (decoEntry === null) decoEntry = decos[0] || null;
      }
      const fontSize = nm && nm.fontSize ? nm.fontSize : 16;
      const thickness = decoEntry && typeof decoEntry.thickness === 'number' && decoEntry.thickness > 0
        ? decoEntry.thickness
        : Math.max(1, fontSize * 0.05);
      const offset = decoEntry && typeof decoEntry.offset === 'number' ? decoEntry.offset : null;
      item.textDecoration = {
        line,
        style,
        color: item.color.slice(),
        thickness,
        offset,
      };
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: i,
        line,
        style,
        rect: item.rect.slice(),
        color: item.color.slice(),
        thickness,
      };
      if (item.pseudo) mirror.pseudo = item.pseudo;
      textDecorations.push(mirror);
    } else if (roleCode === 10) {
      if (nodeMetaMap === null) nodeMetaMap = buildDecodeNodeMetaMap(runsInfo);
      const nm = nodeMetaMap.get(item.nodeId);
      const record = item.pseudo
        ? { backgroundColor: DEFAULT_SELECTION_BACKGROUND.slice(), color: null }
        : (nm && nm.selectionRecord ? nm.selectionRecord : null);
      const foreground = record && record.color ? record.color.slice() : null;
      item.selectionStyle = record
        ? {
          backgroundColor: record.backgroundColor ? record.backgroundColor.slice() : null,
          color: foreground ? foreground.slice() : null,
        }
        : { backgroundColor: DEFAULT_SELECTION_BACKGROUND.slice(), color: null };
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: i,
        rect: item.rect.slice(),
        color: item.color.slice(),
        backgroundColor: item.color.slice(),
      };
      if (foreground) mirror.foregroundColor = foreground;
      if (item.pseudo) mirror.pseudo = item.pseudo;
      selectionHighlights.push(mirror);
    }
  }
  // Pseudo placeholder items carry the resolved content string (the 72-float
  // row has no string slot); reattach text / fontSize / letterSpacing so the
  // decoded item and box mirror match the JS plan shape. Duplicate same-origin
  // + pseudo descriptors with the same content-box rect consume their staged
  // descriptors in emission order (per-key cursor).
  const itemTotal = items.length;
  if (pseudoItemMeta !== null) {
    const pseudoItemMetaCursor = new Map();
    for (let i = 0; i < itemTotal; i += 1) {
      const item = items[i];
      if (item.kind !== RENDER_KIND.BOX || item.role !== 'pseudo-content') continue;
      item.placeholder = true;
      const key = pseudoItemMetaKey(item.nodeId, pseudoCodeOfItem(item), item.opacity, item.rect);
      const metaList = pseudoItemMeta.get(key);
      let meta = null;
      if (Array.isArray(metaList) && metaList.length > 0) {
        const cursor = pseudoItemMetaCursor.get(key) || 0;
        meta = metaList[Math.min(cursor, metaList.length - 1)];
        pseudoItemMetaCursor.set(key, cursor + 1);
      }
      if (meta) {
        item.text = meta.text;
        item.fontSize = meta.fontSize;
        item.letterSpacing = meta.letterSpacing;
      }
    }
  } else {
    for (let i = 0; i < itemTotal; i += 1) {
      const item = items[i];
      if (item.kind !== RENDER_KIND.BOX || item.role !== 'pseudo-content') continue;
      item.placeholder = true;
    }
  }
  const boxes = [];
  const backdropBlurs = [];
  const filters = [];
  const pageSet = new Set();
  let prevPage = -1;
  let hasPrevPage = false;
  for (let i = 0; i < itemTotal; i += 1) {
    const item = items[i];
    const page = item.texOrAtlasPage;
    const normalizedPage = Number.isFinite(page) ? Math.max(0, Math.trunc(page)) : 0;
    if (!hasPrevPage || normalizedPage !== prevPage) {
      pageSet.add(normalizedPage);
      prevPage = normalizedPage;
      hasPrevPage = true;
    }
    const kind = item.kind;
    const rc = item.roleCode;
    if (kind === RENDER_KIND.BOX && (rc === 1 || rc === 2 || rc === 8)) {
      const box = {
        nodeId: item.nodeId,
        itemIndex: i,
        role: item.role,
        rect: item.rect.slice(),
        radius: item.radius.slice(),
        color: item.color.slice(),
        borderColor: item.borderColor.slice(),
        borderWidth: item.borderWidth,
      };
      if (item.radiusY) box.radiusY = item.radiusY.slice();
      if (item.pseudo) box.pseudo = item.pseudo;
      if (item.role === 'pseudo-content') {
        box.placeholder = true;
        if (item.text !== undefined) box.text = item.text;
      }
      boxes.push(box);
    }
    if (kind === RENDER_KIND.BACKDROP_BLUR) {
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: i,
        bounds: item.rect.slice(),
        rect: item.rect.slice(),
        radius: item.radius.slice(),
        blur: item.extra[0],
        opacity: item.opacity,
      };
      if (item.radiusY) mirror.radiusY = item.radiusY.slice();
      if (item.resolvedClipPath) mirror.resolvedClipPath = item.resolvedClipPath;
      backdropBlurs.push(mirror);
    }
    if (rc === 7) {
      // M377 S2e: full JS mirror shape from the reattached filter state
      // descriptor; non-S2e cores keep the S2a fallback values (filterAlpha /
      // alpha 1, supported true, needsOffscreenPass = blur > 0).
      const state = item.filterState || null;
      const blurPx = item.extra[0];
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: i,
        bounds: item.rect.slice(),
        rect: item.rect.slice(),
        radius: item.radius.slice(),
        blur: blurPx,
        opacity: item.opacity,
        filterAlpha: state && state.filterAlpha !== undefined ? state.filterAlpha : 1,
        alpha: state ? state.alpha : 1,
        supported: state ? state.supported !== false : true,
        needsOffscreenPass: state ? Boolean(state.needsOffscreenPass) : blurPx > 0,
      };
      if (item.radiusY) mirror.radiusY = item.radiusY.slice();
      if (item.pseudo) mirror.pseudo = item.pseudo;
      filters.push(mirror);
    }
  }
  const textRuns = buildTextRunsMirror(items, runsInfo, viewport);
  // M368 S2d: reattach adapter-owned resourceId / src strings (and IMG
  // object-fit extras) onto the decoded TEXTURE_QUAD items, then materialize
  // the `images` / `backgroundLayers` mirrors. The kernel image-item
  // descriptor table (stride 12 f32) is item-ordered; resourceId is a UST1
  // StringId mapped through the staged string pool (node-bound IMG/SVG rows
  // carry resource_id 0 in the kernel and reattach from the staged node
  // binding map instead).
  const s2dInfo = prepared && prepared.s2d ? prepared.s2d : null;
  const imageItemsWords = out.imageItems;
  const imageRecords = decodeImageItemRows(imageItemsWords || EMPTY_DECODE_F32);
  const images = [];
  const backgroundLayers = [];
  if (imageRecords.length > 0) {
    const strings = s2dInfo ? s2dInfo.strings : [];
    for (let ri = 0, rn = imageRecords.length; ri < rn; ri += 1) {
      const record = imageRecords[ri];
      const item = items[record.itemIndex];
      if (!item) continue;
      let resourceId = null;
      let src = null;
      const binding = s2dInfo ? s2dInfo.nodeBindings.get(record.nodeId) : null;
      if (record.role === 14 || record.role === 15) {
        const bindingMatches = binding
          && ((record.role === 14 && binding.quadKind === RESOURCE_QUAD_KIND.IMG)
            || (record.role === 15 && binding.quadKind === RESOURCE_QUAD_KIND.SVG));
        if (bindingMatches) {
          resourceId = binding.resourceId;
          src = binding.src;
        } else if (record.resourceId !== 0) {
          resourceId = strings[record.resourceId - 1];
          src = resourceId;
        }
      } else if (record.resourceId !== 0) {
        resourceId = strings[record.resourceId - 1];
        const staged = s2dInfo ? s2dInfo.styleRowsByStringId.get(record.resourceId) : null;
        if ((record.flags & IMAGE_ITEM_FLAG.PLACEHOLDER) !== 0 || !staged || !staged.resource) {
          src = resourceId;
        } else {
          src = staged.resource.src;
        }
      }
      if (resourceId !== null) item.resourceId = resourceId;
      if (src !== null) item.src = src;
      let geometry = null;
      if (record.role === 14 && (record.flags & IMAGE_ITEM_FLAG.OBJECT_FIT_GEOMETRY) !== 0) {
        const fitName = OBJECT_FIT_NAME_BY_CODE[record.objectFit] || null;
        const objectPosition = binding && binding.normalized ? binding.normalized.objectPosition : null;
        let contentRect = null;
        if (binding && binding.rect) {
          const bw = Array.isArray(binding.normalized.borderWidths) ? binding.normalized.borderWidths : [0, 0, 0, 0];
          const r = binding.rect;
          contentRect = [
            r.x + bw[3] - viewport.scrollX,
            r.y + bw[0] - viewport.scrollY,
            Math.max(0, r.w - bw[3] - bw[1]),
            Math.max(0, r.h - bw[0] - bw[2]),
          ];
        }
        item.objectFit = fitName;
        item.objectPosition = objectPosition;
        if (contentRect !== null) item.contentRect = contentRect;
        geometry = { objectFit: fitName, objectPosition };
      }
      // JS `layerMeta` is null for single-layer lists; the kernel record
      // carries layerIndex / layerCount unconditionally for LAYER items.
      if ((record.flags & IMAGE_ITEM_FLAG.LAYER) !== 0 && record.layerCount > 1) {
        item.layerIndex = record.layerIndex;
        item.layerCount = record.layerCount;
      }
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: record.itemIndex,
        rect: item.rect.slice(),
        resourceId,
        textureRef: item.textureRef,
        src,
        uvRect: item.uvRect ? item.uvRect.slice() : [0, 0, 1, 1],
      };
      if (item.pseudo) mirror.pseudo = item.pseudo;
      if (geometry) {
        mirror.objectFit = geometry.objectFit;
        mirror.objectPosition = geometry.objectPosition;
      }
      images.push(mirror);
    }
  }
  // M388 S2f: background-layer info rows (abi-v6 cores) carry the JS mirror
  // metadata (paint / gradientRepeat / gradientFallback / tileIndex /
  // tileCount / layerIndex / layerCount) for every emitted backgroundLayers
  // gradient item. Attach the per-item metadata and group rows by
  // `nodeId:pseudoCode` for the mirror reconstruction below.
  const bgLayerInfoWords = out.bgLayerInfo;
  const bgLayerInfoRecords = decodeBgLayerInfoRows(bgLayerInfoWords || EMPTY_DECODE_F32);
  let bgLayerInfoByKey = null;
  for (let bi = 0, bn = bgLayerInfoRecords.length; bi < bn; bi += 1) {
    const record = bgLayerInfoRecords[bi];
    if (record.layerType !== BG_LAYER_TYPE_GRADIENT) continue;
    const item = items[record.itemIndex];
    if (!item) continue;
    const repeatName = BG_LAYER_REPEAT_BY_CODE[record.repeat];
    const fallbackName = BG_LAYER_FALLBACK_BY_CODE[record.fallback];
    if (repeatName !== undefined) item.gradientRepeat = repeatName;
    if (fallbackName !== undefined) item.gradientFallback = fallbackName;
    if (record.repeat === BG_LAYER_REPEAT_TILES) {
      item.tileIndex = record.tileIndex;
      item.tileCount = record.tileCount;
    }
    if (record.layerCount > 1) {
      item.layerIndex = record.layerIndex;
      item.layerCount = record.layerCount;
    }
    const key = `${record.nodeId}:${record.pseudo}`;
    if (bgLayerInfoByKey === null) bgLayerInfoByKey = new Map();
    let list = bgLayerInfoByKey.get(key);
    if (!list) {
      list = [];
      bgLayerInfoByKey.set(key, list);
    }
    list.push(record);
  }
  const bgLayerInfoMap = bgLayerInfoByKey || EMPTY_DECODE_MAP;
  const nodeMirrorInfo = s2dInfo && s2dInfo.nodeMirrorInfo instanceof Map ? s2dInfo.nodeMirrorInfo : null;
  if ((nodeMirrorInfo !== null && nodeMirrorInfo.size > 0) || bgLayerInfoByKey !== null) {
    const layerRecordsByKey = new Map();
    for (let ri = 0, rn = imageRecords.length; ri < rn; ri += 1) {
      const record = imageRecords[ri];
      if ((record.flags & IMAGE_ITEM_FLAG.LAYER) === 0) continue;
      const key = `${record.nodeId}:${record.pseudo}`;
      let list = layerRecordsByKey.get(key);
      if (!list) {
        list = [];
        layerRecordsByKey.set(key, list);
      }
      list.push(record);
    }
    const layerEntries = [];
    // M388 S2f: build a mirror entry from the kernel bg-layer-info rows
    // (gradient layers) plus the abi-v5 image-item rows (url layers), keeping
    // the JS `emitPreparedGradientLayer` mirror field set.
    const buildS2fMirrorEntry = (info, key, layerRecords) => {
      const infoRecords = bgLayerInfoMap.get(key) || EMPTY_DECODE_ROWS;
      const layers = Array.isArray(info.layers) ? info.layers : EMPTY_DECODE_ROWS;
      const recordsByLayer = new Map();
      for (const record of infoRecords) {
        let list = recordsByLayer.get(record.layerIndex);
        if (!list) {
          list = [];
          recordsByLayer.set(record.layerIndex, list);
        }
        list.push(record);
      }
      let layerCount = infoRecords.length > 0 ? infoRecords[0].layerCount : layers.length;
      if (layerCount < layers.length) layerCount = layers.length;
      const mirrorLayers = new Array(layerCount);
      let firstItemIndex = Infinity;
      for (let i = 0; i < layerCount; i += 1) {
        const records = recordsByLayer.get(i);
        if (records && records.length > 0) {
          const first = records[0];
          let minItem = first.itemIndex;
          for (const r of records) if (r.itemIndex < minItem) minItem = r.itemIndex;
          const mirror = {
            index: i,
            type: 'gradient',
            repeat: first.repeat !== 0,
            paint: BG_LAYER_PAINT_BY_CODE[first.paint] || 'single',
            itemIndex: minItem,
            itemCount: records.length,
          };
          const repeatName = BG_LAYER_REPEAT_BY_CODE[first.repeat];
          if (repeatName !== undefined) mirror.gradientRepeat = repeatName;
          const fallbackName = BG_LAYER_FALLBACK_BY_CODE[first.fallback];
          if (fallbackName !== undefined) mirror.gradientFallback = fallbackName;
          if (first.repeat === BG_LAYER_REPEAT_TILES) mirror.tileCount = first.tileCount;
          mirrorLayers[i] = mirror;
          if (minItem < firstItemIndex) firstItemIndex = minItem;
          continue;
        }
        const record = layerRecords.find((r) => r.layerIndex === i);
        if (record) {
          mirrorLayers[i] = {
            index: i,
            type: 'url',
            paint: 'image',
            itemIndex: record.itemIndex,
            itemCount: 1,
          };
          if (record.itemIndex < firstItemIndex) firstItemIndex = record.itemIndex;
          continue;
        }
        const layer = layers[i];
        if (layer && layer.type === 'gradient' && layer.gradient && typeof layer.gradient === 'object') {
          mirrorLayers[i] = {
            index: i,
            type: 'gradient',
            paint: 'metadata-only',
            reason: 'invalid-gradient',
          };
        } else if (layer && layer.type === 'url' && typeof layer.url === 'string') {
          mirrorLayers[i] = {
            index: i,
            type: 'url',
            paint: 'metadata-only',
            reason: 'resource-unresolved',
            url: layer.url,
          };
        } else {
          const type = layer && typeof layer.type === 'string' ? layer.type : 'invalid';
          mirrorLayers[i] = {
            index: i,
            type,
            paint: 'metadata-only',
            reason: type === 'invalid' ? 'invalid-layer' : 'unsupported-layer',
          };
        }
      }
      return {
        order: firstItemIndex,
        entry: info.pseudo
          ? { nodeId: info.nodeId, pseudo: info.pseudo, layerCount, layers: mirrorLayers }
          : { nodeId: info.nodeId, layerCount, layers: mirrorLayers },
      };
    };
    let gradientItemsByNode = null;
    if (nodeMirrorInfo !== null) nodeMirrorInfo.forEach((info, key) => {
      const layers = info.layers;
      const layerRecords = layerRecordsByKey.get(key) || EMPTY_DECODE_ROWS;
      if (bgLayerInfoMap.has(key)) {
        layerEntries.push(buildS2fMirrorEntry(info, key, layerRecords));
        return;
      }
      if (gradientItemsByNode === null) {
        gradientItemsByNode = new Map();
        for (let gi = 0, gn = items.length; gi < gn; gi += 1) {
          const gItem = items[gi];
          if (gItem.roleCode !== 4) continue;
          const nid = Math.round(gItem.nodeId);
          let slots = gradientItemsByNode.get(nid);
          if (slots === undefined) {
            slots = [];
            gradientItemsByNode.set(nid, slots);
          }
          slots.push(gi);
        }
      }
      const nodeIndices = gradientItemsByNode.get(info.nodeId);
      let gradientItemIndices = EMPTY_DECODE_ROWS;
      if (nodeIndices !== undefined) {
        const wantedPcode = info.pseudoCode;
        const matches = [];
        for (let k = 0, kn = nodeIndices.length; k < kn; k += 1) {
          const idx = nodeIndices[k];
          if (Math.round(items[idx].nodeId) === info.nodeId && pseudoCodeOfItem(items[idx]) === wantedPcode) matches.push(idx);
        }
        gradientItemIndices = matches;
      }
      // Kernel emits the layer list in reverse CSS order (last layer first);
      // collect the gradient layers in that same emission order.
      const gradientLayerIndices = [];
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        const layer = layers[i];
        if (layer && layer.type === 'gradient' && layer.gradient && typeof layer.gradient === 'object') {
          gradientLayerIndices.push(i);
        }
      }
      const layerPathTaken = layerRecords.length > 0
        || (gradientLayerIndices.length > 0 && gradientItemIndices.length > 0
          && (info.row108 === 0 || gradientItemIndices.length === gradientLayerIndices.length));
      if (!layerPathTaken) return;
      const gradientItemByIndex = new Map();
      if (gradientItemIndices.length === gradientLayerIndices.length) {
        for (let k = 0; k < gradientLayerIndices.length; k += 1) {
          gradientItemByIndex.set(gradientLayerIndices[k], gradientItemIndices[k]);
        }
      }
      const mirrorLayers = new Array(layers.length);
      let firstItemIndex = Infinity;
      for (let i = 0; i < layers.length; i += 1) {
        const layer = layers[i];
        if (layer && layer.type === 'gradient' && layer.gradient && typeof layer.gradient === 'object') {
          const itemIndex = gradientItemByIndex.get(i);
          if (itemIndex !== undefined) {
            mirrorLayers[i] = {
              index: i,
              type: 'gradient',
              repeat: layer.gradient.repeating === true,
              paint: 'single',
              itemIndex,
              itemCount: 1,
            };
            if (itemIndex < firstItemIndex) firstItemIndex = itemIndex;
            const gradientItem = items[itemIndex];
            if (gradientItem && layers.length > 1) {
              gradientItem.layerIndex = i;
              gradientItem.layerCount = layers.length;
            }
          } else {
            mirrorLayers[i] = {
              index: i,
              type: 'gradient',
              paint: 'metadata-only',
              reason: 'invalid-gradient',
            };
          }
          continue;
        }
        if (layer && layer.type === 'url' && typeof layer.url === 'string') {
          let record = null;
          for (let r = 0, rn = layerRecords.length; r < rn; r += 1) {
            if (layerRecords[r].layerIndex === i) { record = layerRecords[r]; break; }
          }
          if (record) {
            mirrorLayers[i] = {
              index: i,
              type: 'url',
              paint: 'image',
              itemIndex: record.itemIndex,
              itemCount: 1,
            };
            if (record.itemIndex < firstItemIndex) firstItemIndex = record.itemIndex;
          } else {
            mirrorLayers[i] = {
              index: i,
              type: 'url',
              paint: 'metadata-only',
              reason: 'resource-unresolved',
              url: layer.url,
            };
          }
          continue;
        }
        const type = layer && typeof layer.type === 'string' ? layer.type : 'invalid';
        mirrorLayers[i] = {
          index: i,
          type,
          paint: 'metadata-only',
          reason: type === 'invalid' ? 'invalid-layer' : 'unsupported-layer',
        };
      }
      layerEntries.push({
        order: firstItemIndex,
        entry: info.pseudo
          ? { nodeId: info.nodeId, pseudo: info.pseudo, layerCount: layers.length, layers: mirrorLayers }
          : { nodeId: info.nodeId, layerCount: layers.length, layers: mirrorLayers },
      });
    });
    // S2f info rows for a node/pseudo without a staged layer descriptor list
    // still materialize a mirror entry from the kernel table alone.
    for (const [key, infoRecords] of bgLayerInfoMap) {
      if (nodeMirrorInfo !== null && nodeMirrorInfo.has(key)) continue;
      const first = infoRecords[0];
      if (!first) continue;
      const pseudo = first.pseudo === 1 ? '::before' : (first.pseudo === 2 ? '::after' : null);
      layerEntries.push(buildS2fMirrorEntry(
        { nodeId: first.nodeId, pseudo, layers: [] },
        key,
        layerRecordsByKey.get(key) || EMPTY_DECODE_ROWS,
      ));
    }
    layerEntries.sort((a, b) => a.order - b.order);
    for (const entry of layerEntries) backgroundLayers.push(entry.entry);
  }
  // M452 GEOM-2: decode the abi-v10 background-layer geometry table when the
  // bound core exposes the exports (dist). Lower cores keep an empty
  // mirror and never call the abi-v10 exports; the JS
  // `applyBackgroundGeometryToPlan` re-derive path stays untouched there.
  const bgGeometryAvailable = out.bgGeometryAvailable === true;
  const bgGeometryCount = bgGeometryAvailable ? (out.bgGeometryCount >>> 0) : 0;
  const bgGeometryRows = bgGeometryAvailable
    ? decodeBgGeometryRows(out.bgGeometry, bgGeometryCount)
    : [];
  // M543 COMP-1b: decode the abi-v12 conic procedural-params table when the
  // bound core exposes the exports (dist) and attach kernel-computed
  // conic params onto plan items + backgroundLayers mirror layers. Cores
  // without the abi-v12 exports (or with `count === 0`) skip cleanly.
  const bgConicAvailable = out.bgConicAvailable === true;
  const bgConicCount = bgConicAvailable ? (out.bgConicCount >>> 0) : 0;
  const bgConicRecords = bgConicCount > 0
    ? decodeBgConicRecords(out.bgConic, bgConicCount)
    : [];
  if (bgConicRecords.length > 0) {
    attachBgConicToPlan(
      bgConicRecords,
      items,
      bgLayerInfoRecords,
      backgroundLayers,
      viewport,
      prepared ? prepared.rootFontSize : 16,
    );
  }
  const plan = {
    items,
    boxes,
    textRuns,
    images,
    backdropBlurs,
    filters,
    groups,
    backgroundLayers,
    bgGeometry: bgGeometryRows,
    backgroundClipText: [],
    textDecorations,
    selectionHighlights,
    itemCount: items.length,
    texturePages: Array.from(pageSet).sort((a, b) => a - b),
    gradTable: out.gradTable,
    clipTable: out.clipTable,
    viewport: {
      width: viewport.width,
      height: viewport.height,
      scrollX: viewport.scrollX,
      scrollY: viewport.scrollY,
      dpr: viewport.dpr,
    },
  };
  // M345 S2h-3: mirror the JS plan walker's non-enumerable frozen animation /
  // transition meta symbols (`render-plan-view.mjs` exports both) on the kernel plan when the
  // host sampler reported them; runtime plan reuse reads them to decide
  // whether a cached frame can be reused (runningCount / trackCount).
  const hostAnimationMeta = prepared ? prepared.animationMeta : null;
  if (hostAnimationMeta !== null && hostAnimationMeta !== undefined) {
    Object.defineProperty(plan, AIR_PLAN_ANIMATION_META, {
      value: hostAnimationMeta,
      enumerable: false,
    });
  }
  const hostTransitionMeta = prepared ? prepared.transitionMeta : null;
  if (hostTransitionMeta !== null && hostTransitionMeta !== undefined) {
    Object.defineProperty(plan, AIR_PLAN_TRANSITION_META, {
      value: hostTransitionMeta,
      enumerable: false,
    });
  }
  // M394 S2i Stage B: decode and validate the per-item instance-range table
  // on abi-v7 cores. Invariants (ABI v7): one row per item row, count >= 1,
  // start[0] = 0, start[i+1] = start[i] + count[i], sum(count) ==
  // instanceCount. Any violation fails closed with INVALID_OUTPUT_RANGE.
  const s2iAvailable = out.s2iAvailable === true;
  const itemInstanceRanges = s2iAvailable && out.itemInstanceRanges instanceof Uint32Array
    ? out.itemInstanceRanges
    : EMPTY_DECODE_U32;
  const itemInstanceRangeCount = s2iAvailable ? (out.itemInstanceRangeCount >>> 0) : 0;
  const itemInstanceRangeStride = s2iAvailable ? (out.itemInstanceRangeStride >>> 0) : 0;
  if (s2iAvailable) {
    if (itemInstanceRangeCount !== items.length) {
      throw coreError(
        `render-plan kernel instance-range table has ${itemInstanceRangeCount} row(s) but the item stream has ${items.length} item(s)`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
        { label: 'itemInstanceRanges', rangeCount: itemInstanceRangeCount, itemCount: items.length },
      );
    }
    if (itemInstanceRanges.length < itemInstanceRangeCount * ITEM_INSTANCE_RANGE_STRIDE_U32) {
      throw coreError(
        `render-plan kernel instance-range table has ${itemInstanceRanges.length} u32 word(s), short of ${itemInstanceRangeCount} row(s) x ${ITEM_INSTANCE_RANGE_STRIDE_U32}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
        { label: 'itemInstanceRanges', rangeCount: itemInstanceRangeCount, words: itemInstanceRanges.length },
      );
    }
    let expectedStart = 0;
    for (let i = 0, irBase = 0; i < itemInstanceRangeCount; i += 1, irBase += ITEM_INSTANCE_RANGE_STRIDE_U32) {
      const start = itemInstanceRanges[irBase] >>> 0;
      const count = itemInstanceRanges[irBase + 1] >>> 0;
      if (count < 1) {
        throw coreError(
          `render-plan kernel instance-range row ${i} has instance count ${count} (expected >= 1)`,
          RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
          { label: 'itemInstanceRanges', row: i, start, count },
        );
      }
      if (start !== expectedStart) {
        throw coreError(
          `render-plan kernel instance-range row ${i} starts at ${start}, expected contiguous start ${expectedStart}`,
          RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
          { label: 'itemInstanceRanges', row: i, start, expectedStart, count },
        );
      }
      expectedStart += count;
    }
    if (expectedStart !== out.instanceCount) {
      throw coreError(
        `render-plan kernel instance-range table sums to ${expectedStart} instance(s), but the instance stream has ${out.instanceCount}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
        { label: 'itemInstanceRanges', rangeSum: expectedStart, instanceCount: out.instanceCount },
      );
    }
  }
  const fullFloatLength = out.instanceCount * INSTANCE_STRIDE_FLOATS;
  const packed = {
    buffer: out.instances,
    instanceCount: out.instanceCount,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: fullFloatLength * 4,
    floatLength: fullFloatLength,
    gradTable: out.gradTable,
  };
  if (out.clipTable) packed.clipTable = out.clipTable;
  if (s2iAvailable) {
    packed.instanceStream = KERNEL_EXPANDED_INSTANCE_STREAM;
    packed.itemInstanceRanges = itemInstanceRanges;
    packed.itemInstanceRangeCount = itemInstanceRangeCount;
  }

  let identityDrawMap = out.drawItems.length === items.length;
  if (identityDrawMap) {
    for (let i = 0; i < out.drawItems.length; i += 1) {
      if (out.drawItems[i] !== i) {
        identityDrawMap = false;
        break;
      }
    }
  }
  let drawPlan = plan;
  let drawPacked = packed;
  if (!identityDrawMap) {
    const indexMap = new Int32Array(items.length).fill(-1);
    const drawItemsList = [];
    const drawSources = [];
    for (let d = 0; d < out.drawItems.length; d += 1) {
      const src = out.drawItems[d];
      if (src < 0 || src >= items.length) continue;
      indexMap[src] = drawItemsList.length;
      drawItemsList.push(items[src]);
      drawSources.push(src);
    }
    const remapList = (list, key) => remapDrawEntries(list, key, indexMap);
    const remappedBgLayers = [];
    for (let bi = 0, bn = backgroundLayers.length; bi < bn; bi += 1) {
      const entry = backgroundLayers[bi];
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) {
        if (entry !== null) remappedBgLayers.push(entry);
        continue;
      }
      const srcLayers = entry.layers;
      const layers = [];
      for (let li = 0, ln = srcLayers.length; li < ln; li += 1) {
        const layer = srcLayers[li];
        if (!layer || !Number.isInteger(layer.itemIndex)) {
          if (layer !== null) layers.push(layer);
          continue;
        }
        const mapped = indexMap[layer.itemIndex];
        if (mapped >= 0) layers.push({ ...layer, itemIndex: mapped });
      }
      if (srcLayers.length > 0 && layers.length === 0) continue;
      remappedBgLayers.push({ ...entry, layers });
    }
    const drawPageSet = new Set();
    for (let di = 0, dn = drawItemsList.length; di < dn; di += 1) {
      const page = drawItemsList[di].texOrAtlasPage;
      drawPageSet.add(Number.isFinite(page) ? Math.max(0, Math.trunc(page)) : 0);
    }
    drawPlan = {
      ...plan,
      items: drawItemsList,
      boxes: remapList(boxes, 'itemIndex'),
      textRuns: remapList(textRuns, 'instanceIndex'),
      images: remapList(images, 'itemIndex'),
      backgroundLayers: remappedBgLayers,
      textDecorations: remapList(textDecorations, 'itemIndex'),
      selectionHighlights: remapList(selectionHighlights, 'itemIndex'),
      itemCount: drawItemsList.length,
      texturePages: Array.from(drawPageSet).sort((a, b) => a - b),
    };
    let drawInstances = out.instances;
    let drawItemInstanceRanges = null;
    if (s2iAvailable) {
      // M394 S2i: the kernel-expanded stream is compacted for the draw view by
      // concatenating each draw item's instance range in draw-map order.
      let drawInstanceTotal = 0;
      for (const src of drawSources) {
        drawInstanceTotal += itemInstanceRanges[src * ITEM_INSTANCE_RANGE_STRIDE_U32 + 1] >>> 0;
      }
      drawInstances = new Float32Array(drawInstanceTotal * INSTANCE_STRIDE_FLOATS);
      // M853 A1b: draw-order per-item instance ranges for the compacted
      // drawPacked stream (contiguous starts, counts copied from the source
      // item rows, rows summing to drawPacked.instanceCount).
      drawItemInstanceRanges = new Uint32Array(drawSources.length * ITEM_INSTANCE_RANGE_STRIDE_U32);
      let drawCursor = 0;
      let drawRangeStart = 0;
      const srcInstances = out.instances;
      const instStride = INSTANCE_STRIDE_FLOATS;
      for (let d = 0, dn = drawSources.length; d < dn; d += 1) {
        const src = drawSources[d];
        const irb = src * ITEM_INSTANCE_RANGE_STRIDE_U32;
        const start = itemInstanceRanges[irb] >>> 0;
        const count = itemInstanceRanges[irb + 1] >>> 0;
        const drb = d * ITEM_INSTANCE_RANGE_STRIDE_U32;
        drawItemInstanceRanges[drb] = drawRangeStart;
        drawItemInstanceRanges[drb + 1] = count;
        drawRangeStart += count;
        drawInstances.set(
          srcInstances.subarray(start * instStride, (start + count) * instStride),
          drawCursor,
        );
        drawCursor += count * instStride;
      }
    } else if (out.instanceCount === items.length) {
      drawInstances = new Float32Array(drawItemsList.length * INSTANCE_STRIDE_FLOATS);
      const srcInstances = out.instances;
      const drawMapWords = out.drawItems;
      const instStride = INSTANCE_STRIDE_FLOATS;
      for (let d = 0, dn = drawItemsList.length; d < dn; d += 1) {
        const src = drawMapWords[d];
        drawInstances.set(
          srcInstances.subarray(src * instStride, (src + 1) * instStride),
          d * instStride,
        );
      }
    }
    drawPacked = {
      buffer: drawInstances,
      instanceCount: drawInstances.length / INSTANCE_STRIDE_FLOATS,
      strideFloats: INSTANCE_STRIDE_FLOATS,
      byteLength: drawInstances.length * 4,
      floatLength: drawInstances.length,
      gradTable: out.gradTable,
    };
    if (out.clipTable) drawPacked.clipTable = out.clipTable;
    if (s2iAvailable) {
      drawPacked.instanceStream = KERNEL_EXPANDED_INSTANCE_STREAM;
      if (drawItemInstanceRanges !== null) {
        drawPacked.itemInstanceRanges = drawItemInstanceRanges;
        drawPacked.itemInstanceRangeCount = drawSources.length;
      }
    }
  }
  const batches = decodeBatchRows(out.batchWords);
  packed.batches = batches;
  return {
    ok: true,
    status: RENDER_PLAN_CORE_STATUS.OK,
    mode: 'kernel',
    planVersion: out.planVersion,
    itemCount: out.itemCount,
    instanceCount: out.instanceCount,
    batchCount: out.batchCount,
    drawItemCount: drawPlan.items.length,
    items,
    itemWords: out.itemWords,
    itemMatrices: decodeItemMatrixRows(out.itemMatrixWords),
    itemMatrixWords: out.itemMatrixWords,
    instances: out.instances,
    batches,
    batchWords: out.batchWords,
    drawItems: out.drawItems,
    textShadows: out.textShadows,
    imageItems: imageRecords,
    imageItemCount: imageRecords.length,
    bgLayerInfoRows: bgLayerInfoRecords,
    bgLayerInfoCount: bgLayerInfoRecords.length,
    bgGeometryRows,
    bgGeometryCount: bgGeometryRows.length,
    bgConicRows: bgConicRecords,
    bgConicCount: bgConicRecords.length,
    groups,
    groupCount: groups.length,
    filterStates,
    filterSteps,
    filterFunctions,
    filterStateCount: filterStates.length,
    filterStepCount: filterSteps.length,
    filterFunctionCount: filterFunctions.length,
    filterMatrices,
    filterMatrixCount: filterMatrices.length,
    filterStepMatrices,
    filterStepMatrixCount: filterStepMatrices.length,
    gradTable: out.gradTable,
    clipTable: out.clipTable,
    itemInstanceRangeCount,
    itemInstanceRanges,
    itemInstanceRangeStride,
    plan,
    drawPlan,
    drawPacked,
    packed,
    viewport: plan.viewport,
    stats: out.prepared.stats,
    hostSamplerStats: out.prepared.hostSamplerStats || null,
    animationMeta: hostAnimationMeta || null,
    transitionMeta: hostTransitionMeta || null,
    unsupportedFeature: 0,
    unsupportedNode: -1,
    protocolError: '',
  };
}
