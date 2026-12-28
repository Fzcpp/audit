# M788 — Paint resolved clip-path polygons in air-render

## Problem (M782/M784)

`air-render` painted the full border box (only the rectangular `aClipRect` /
scissor applied) and ignored the concrete `resolvedClipPath` / `clipBox`
geometry produced by M745 (`air-assembly/clip-path.mjs`). Descendant
instances were likewise unclipped, so `clip-path: polygon(...)` cut corners
painted as full boxes.

## What shipped (scope: `audit/src/air-render/**`, `audit/test/air-render/**`)

- **Shape support**: `polygon` (winding + even-odd), `inset` (rect +
  elliptical `round` radii with corner-overlap clamp), `circle`, `ellipse`
  in absolute layout px — the exact record shapes validated by
  `air-contracts/side-records.mjs` and resolved by `air-assembly`.
- **Data path** (`batch.mjs`): `ClipShapeTableBuilder` interns shapes into
  RGBA32F rows (129 texels/row, `CLIP_TABLE_WIDTH`); row 0 = header
  `[kind, fillRule, pointCount, 0]`; polygon vertices at texels `1+2i`;
  inset rect/radii and circle/ellipse params at texels 1–3. Pack-time
  interning in `writeRenderInstance` / `writeInstanceWithTextShadow` /
  `groupInstances` / `RenderBatcher` / renderer `_repackLegacyPlanItems`
  sets `auxHandle := row` and flag bit 7 `CLIP_PATH (128)`; the known mask
  grows `0x7f -> 0xff`. Invalid / unsupported / over-bound (>64 points)
  shapes fail closed to rect-only paint — never a prefix-clipped polygon.
  Bare `CLIP_PATH` bits with no valid shape and no slot are cleared in
  `createInstanceFields` (M660 stroke-reconcile pattern); no-clip packing
  is byte-identical (pinned by test).
- **Shader** (`shaders.mjs`): new texture unit 2 (`TEXTURE_UNIT_CLIP`),
  `uClipScroll` uniform + `vLayoutPos` / `vClipSlot` varyings so layout-
  frame shapes test against screen fragments under scroll; `clipShapeCoverage`
  mirrors the CPU reference (`clipShapeCoveragePx`) and `clipCov` multiplies
  every emissive tail (outer/inset shadow, BOX, LINEAR_GRAD, RADIAL_GRAD,
  glyph-stroke, textured) with an early discard outside the shape. The
  rectangular `aClipRect` clip still applies first (intersection).
- **Renderer** (`renderer.mjs`): binds the clip texture per clipped batch
  (default 1×129 seed when no table supplied, mirroring gradTable),
  `lastFrame.clippedInstances` counts clipped instances drawn, context
  snapshot/restore covers unit 2, foreign programs receive
  `uClipTable`/`uClipScroll`, scroll accepted via `beginFrame`/`drawPlan`
  options (`clipScroll{X,Y}` / `scroll{X,Y}` / `viewport.scroll{X,Y}`),
  `dispose` releases clip textures.
- **Descendant propagation**: specs carrying an inherited clip slot
  (`clipSlot` / `clipHandle`, set by the plan walker) pack with flag +
  auxHandle pointing at the ancestor's interned row; shadow copies made by
  `expandShadowSpecs` inherit it too. Clips are per-instance shader state,
  so clipped and plain instances still merge into one draw batch.
- **R2 (rev-m788-r1 P2-1)**: the renderer legacy-plan repack now threads
  the nearest ancestor resolved shape onto plain descendants (paint
  order = tree pre-order; an item's own shape replaces the inherited
  one, disjoint-from-clip-rect siblings pop the frame, explicit slots
  and symbolic-only signals are never stamped). Owner+descendant plans
  clip both instances on the repack path. The walker-level stamp in
  `air-runtime/render-plan.mjs` and the `packRenderPlan` clipTable route
  stay follow-ups (outside the air-render scope): today propagation
  happens when the plan goes through the renderer repack.
- **R2 (P2-2)**: valid-but-degenerate shapes (negative-size `inset`,
  zero-radius `circle`/`ellipse`) normalize to an always-empty shape
  (coverage 0 everywhere, one shared empty row) instead of null, so
  they paint nothing rather than falling back to the full box. The
  GLSL circle branch guards `radius <= 0` identically.

## Verification

- New `test/air-render/m788-clip-paint.test.mjs` (12 tests): flag seam,
  normalization + fail-closed, CPU coverage probe points (polygon
  winding/even-odd, circle rim, ellipse, inset corner cut), fields
  reconciliation, batcher interning + descendant slot sharing,
  byte-identical no-clip regression, renderer unit-2 binding + stats,
  legacy-plan repack, scroll uniform, shader seam text pins.
- Directed suite: `node --test test/air-render/*.test.mjs` → **205/205 pass**
  (202 pre-existing incl. 3 updated pins: known-mask `0xff` in
  m643/review-fixes, glyph-stroke tail `* clipCov` in m668; +3 R2 tests:
  P2-2 degenerate-empty normalization, P2-1 repack descendant clip with
  disjoint-sibling rail, nearest-shape replacement).
- Mock-GL only: GLSL is pinned textually + via the CPU reference; no real
  GPU pixel evidence is claimed 【未证实待验】 for on-device rasterization.

## Complex-mask follow-ups (documented, out of scope here)

1. **Multi-clip intersection**: one slot per instance today; nested
   ancestor clips need a `clipChains` table (or stencil scissor fallback).
   The rect `aClipRect` intersection already covers the rectangular part.
2. **Over-bound polygons** (>64 points): dropped fail-closed. Follow-up is
   CPU-side simplification or a larger table width with a loop-bound bump.
3. **`url()` / `path()` / `mask-image` / `mask-mode`**: parser returns null
   upstream (`parseClipPath`); CSS masks paint through `air-composite`
   (backdrop-blur mask records, M769) — layering a mask over clip-path
   needs a composite-pass decision, not air-render.
4. **Prepacked raw instances** (Float32Array specs with `CLIP_PATH` set):
   pass through byte-identically; packer-side table validation for raw
   buffers is a follow-up (currently caller-owned).
5. **Rotated/transformed clip geometry**: shapes resolve in layout frame;
   instances under non-translation transforms sample the shape at their
   layout position (consistent with `aClipRect` screen-frame behavior for
   axis-aligned cases). Transform-aware re-resolution belongs to the
   render-plan walk (M745 follow-up), not the shader.
6. **GradTable-style LRU uploads for clip tables beyond 8 resident data
   arrays** share the gradTable eviction shape; a dedicated byte budget
   can follow once real pages exist.
7. **Walker-level inheritance + `packRenderPlan` route** (P2-1 full
   closure): thread the nearest ancestor shape through
   `air-runtime/render-plan.mjs` `visit()` ctx into descendant items
   (mirror `inheritedTextStroke`), route `packRenderPlan` through
   `ClipShapeTableBuilder` returning `clipTable` (mirror `gradTable`),
   and forward it in `runtime.mjs` `buildDrawInput`. Until then
   propagation is delivered on the renderer-repack path only, and the
   repack sweep approximates ancestry from paint order + clip-rect
   overlap (nearest own shape wins; explicit slots untouched).
