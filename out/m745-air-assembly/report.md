# M745 — assembly backdrop and clip-path wiring

Base: `tower-base-20261224` (worktree wt-745, branch
`feat/assembly-backdrop-and-clip-path-wiring`).
Scope: `audit/src/air-assembly/**`, `audit/test/air-assembly/**`,
`audit/out/m745-air-assembly/**` (plus the two air-runtime seams the
assembly wiring needs: `render-plan.mjs` item/normalize passthrough and
`runtime.mjs` readBoxExtras attachment — both additive and
byte-identical when no clip-path is present).
Method: pure-Node directed tests (mock GL), no Chrome run; pixel and
wx outcomes are 【未证实待验】.

## Mission task mapping

| Task | Result |
|---|---|
| Implement/fix concrete in-scope gaps with focused tests | Clip-path calc consumption gap fixed at the assembly boundary (`src/air-assembly/clip-path.mjs` + runtime attach + render-plan passthrough, pinned by `test/air-assembly/m745-clip-path-wiring.test.mjs` 13/13); `options.compositeOptions` passthrough added so hosts can tune the default composite pipeline (custom layers / fboPool / blur) without replacing it |
| Run directed module tests and write brief report in scope | `node --test "test/air-assembly/*.test.mjs" "test/air-runtime/*.test.mjs" "test/air-composite/*.test.mjs"` → **826/826 pass / 0 fail / exit 0** (after LF normalization; see Verification). This report is the brief. |

## 1. What was broken (M731/M733 evidence)

- M731 ranked `clip-path: polygon(...)` cut corners P0 for clash-royale
  (25 uses): `parseClipPath` keeps `calc()` coordinates symbolic
  (`{ unit: 'calc', expression }`) and the open question was whether the
  render batcher evaluates calc-bearing polygons per box. 【代码实证】
  It does not: the assembled plan carried the symbolic record as
  `clipPath` metadata only, `air-render`/`batch.mjs` only consume the
  rectangular `clipRect` scissor, so cut corners painted as the full
  border box (probe: 100×40 box, `polygon(0 0,100% 0,100% calc(100% - 14px),…)`
  → item `clipRect: null`, no resolved geometry anywhere).
- M733 P1: modal `backdrop-filter` scrims need the composite pass to run
  after the game's 3D pass and after the panel's own translucent
  background; crossy-road `.menu-panel::after` repeating-gradient pseudo
  strip with `border-radius` + `opacity: .9` was the fidelity watch item.

## 2. Fix: clip-path resolution at the assembly boundary

New `src/air-assembly/clip-path.mjs` (exported from `index.mjs`):

- `resolveClipPathForBox(clipPath, box, { fontSize, rootFontSize, viewport })`
  resolves every length carrier — `polygon` points, `inset` offsets +
  `round` radii, `circle`/`ellipse` radii + `at` position — to absolute
  layout px. `%` resolves x→width / y→height; `em`→element font size,
  `rem`→root font size, `vw`/`vh`→viewport; `calc()`/`clamp()`/`min()`/
  `max()` forward their `expression` into air-style `resolveLength`
  (the first implementation dropped it and every calc case failed
  closed — caught by probe, fixed, pinned). Circle percentage radii use
  the CSS diagonal formula `sqrt(w²+h²)/sqrt(2)`; `closest-side` /
  `farthest-side` / `closest-corner` / `farthest-corner` resolve from
  the positioned center (ellipse per axis). All-or-nothing: any
  unresolvable coordinate or invalid box → `null`. Never throws.
- `attachResolvedClipPath(extras, box, ctx)` returns a copy carrying
  `resolvedClipPath` + `clipBox` beside the untouched symbolic
  `clipPath`; unchanged (by reference) when no clip or unresolvable.
  Never mutates, never throws (hostile getters included).

Wiring: `air-runtime` `readBoxExtras` (and the new
`readPseudoBoxExtras` wrapper around `deps.pseudoBoxExtrasOf`) attaches
resolution per frame using this frame's adopted layout (`layoutOfFn` /
adopted `layoutResult.pseudos` map), frame viewport, element font size
(plain `fontSize` or style-record slot) and resolver `getRootFontSize`.
`render-plan` normalizes `resolvedClipPath`/`clipBox` through
`normalizeBoxExtras` / `explicitBoxFieldsFromStyle` /
`mergeBoxExtrasFields` (dropped when the symbolic clip is absent — no
orphan geometry) and clones them onto items in `emitItem` +
`extrasItemFields`, exactly like the symbolic `clipPath`. Plain items
gain no new fields (byte-identical legacy shapes, pinned).

Integration evidence (100×40 element at origin):
`polygon(0 0,100% 0,100% calc(100% - 14px),calc(100% - 14px) 100%,0 100%)`
→ points `(0,0) (100,0) (100,26) (86,40) (0,40)`, `clipBox {0,0,100,40}`,
symbolic calc preserved, `clipRect` still `null`. Pseudo `::before`
100×30 diamond → `(50,0) (100,15) (50,30) (0,15)` against the pseudo box.

## 3. Backdrop-filter / composite ordering (M733 P1)

Verified covered at assembly level, no ordering change needed:

- Runtime frame flow is draw → composite (`runtime.mjs` phase
  `composite` after `drawPlan`/`endFrame`), with the full logical plan
  (`plan.items` incl. `BACKDROP_BLUR`, `plan.backdropBlurs`, full
  `packed`) handed to `deps.composite`; `air-render` never draws
  `BACKDROP_BLUR` instances (`createDrawRenderPlan` excludes them).
  The element's own translucent background paints in the draw pass
  before composite, matching browser backdrop semantics. 【代码实证】
- A probe with a translucent panel + `backdrop-filter: blur(5px)` and a
  repeating-gradient `::after` strip (`opacity: .9`) confirms: strip
  tiles carry `opacity ≈ 0.9`, the default pipeline applies the blur
  (`applied: true`), and the draw view excludes backdrop items.
  Pinned in the M745 suite.
- Air-composite prefers the per-frame ctx viewport and falls back to
  the factory viewport; the runtime reads the live platform viewport
  every frame, so unpinned resize already tracks. Pinned viewport
  (`options.viewport`) keeps ctx viewport identical across a platform
  resize (pinned in suite). The factory viewport is a cold-start
  fallback only — it never overrides a live ctx viewport.

New: `options.compositeOptions` (assembly) forwards
`fboPool`/`blur`/`layers`/`throwOnError`/`errorMode`/`earlyRelease`/
`algorithm`/`levels`/`dpr`/`scale`/`blurScale`/`tintColor` to the
default pipeline so hosts can register custom composite layers
(e.g. a `present`-phase pass after the 3D frame) or inject an FBO pool
without replacing the pipeline. `gl`/`viewport` stay assembly-owned;
ignored when an explicit `options.composite` is supplied; non-object
values fail closed with `AIR_ASSEMBLY_INVALID_OPTIONS`. Pinned
(present-phase layer runs after the backdrop step, `backdropResult`
present).

## 4. Pseudo background layers (M733 P1 watch item)

Probe-confirmed covered: `deps.pseudoBackgroundLayersOf` wiring paints
the repeating strip as tiled gradient items (px stops resolve:
`transparent 0 26px, #fff 26px 44px, transparent 44px 70px` over a solid
layer → 2 tiles on a 120px box), pseudo `opacity: .9` scales gradient
items, and `overflow: hidden` on a rounded panel supplies the
`clipRect` scissor. The M574 rounded-corner fallback
(`gradientFallback: 'rounded-corners'`, single box-shaped item) only
engages when the *pseudo's own* style has `radius > 0`; the panel's
radius + overflow reaches the strip as a rectangular scissor, so
corner pixels remain the expected delta vs Chrome (unchanged, 【未证实待验】
until a pixel compare runs). Conic pseudo layers stay metadata-only
via the M709/M724 adapter (probe: conic `::before` emits no paint item).

## 5. Documented follow-ups (out of scope, not blockers for assembly)

1. **Consume `resolvedClipPath` in paint** (air-render / render-plan):
   tessellate polygon / stencil / shader point-in-polygon so cut
   corners actually cut. Until then `clipPath`/`resolvedClipPath` are
   metadata and the full border box paints (scissor unchanged by
   design — polygon bounds are not a rectangle). `inset()` + `round`
   could map to an SDF clip; `circle`/`ellipse` likewise.
2. **Descendant propagation**: a clipped parent does not clip its
   children today (probe-pinned: child item has neither
   `resolvedClipPath` nor a scissor). CSS clips the whole subtree;
   needs render-plan walk propagation (functionally intersections of
   ancestor clips) — air-runtime/render-plan scope.
3. **Live-canvas backdrop snapshot**: backdrop blur samples whatever
   is in the default framebuffer at composite time. In `webgl2-3d`
   embeds the game's clearing pass must have run in the same frame
   before composite (assembly/runtime already order draw→composite,
   but a game pass on a separate rAF loop is host scheduling — field
   test on the merged base, slot-guarded Chrome run). 【未证实待验】
4. **Pixel checks**: crossy-road strip corners + a modal scrim vs
   Chrome at desktop and ≤700px; clash-royale menu corners after a
   paint consumer lands (follow-up 1).

## Verification (real commands)

- New suite: `node --test test/air-assembly/m745-clip-path-wiring.test.mjs`
  → **13/13 pass / exit 0** (6 unit + 7 integration; includes mutation
  teeth notes in the file header).
- Directed sweep: `node --test "test/air-assembly/*.test.mjs"
  "test/air-runtime/*.test.mjs" "test/air-composite/*.test.mjs"` →
  **826/826 pass / 0 fail / exit 0**. First run failed
  `test/air-runtime/source-scan.test.mjs` (render-plan.mjs CRLF after
  the python edit); LF-normalized and rerun green. No `package.json`
  change (node --test auto-discovery).
- Probes (throwaway `node --input-type=module` scripts, not committed):
  calc/clamp/em/rem/vw/vh resolution matrix, pseudo clip, inset/round,
  circle/ellipse keywords, parent-clip descendant gap, backdrop order,
  pinned-viewport resize — outputs quoted above.

## Files changed

- `audit/src/air-assembly/clip-path.mjs` (new) — resolution + attach.
- `audit/src/air-assembly/assembly.mjs` — `options.compositeOptions`
  (normalize + forward), viewport fallback note.
- `audit/src/air-assembly/index.mjs` — export clip-path.mjs.
- `audit/src/air-runtime/runtime.mjs` — attach resolution in
  `readBoxExtras` / new `readPseudoBoxExtras`, adopted pseudo-box map,
  frame viewport plumbing (additive; byte-identical without clip-path).
- `audit/src/air-runtime/render-plan.mjs` — `resolvedClipPath`/`clipBox`
  through normalize/merge/emit/extras fields (additive).
- `audit/test/air-assembly/m745-clip-path-wiring.test.mjs` (new).
- `audit/out/m731-clash-royale-audit/report.md` — M745 follow-up note.
- `audit/out/m745-air-assembly/report.md` (this file).

## Round-2 fix (review P2-1)

Ellipse `closest-corner`/`farthest-corner` radii now resolve per axis so the
ellipse passes through the chosen (Euclidean closest/farthest) corner:
`rx = sqrt(2)*|dx|`, `ry = sqrt(2)*|dy|` for the corner components, matching
the typora oracle. Off-center pin (100×40 box, center 25% 50%):
`closest-corner` → `radiusX = 35.355, radiusY = 28.284` (was 32.016/32.016);
`farthest-corner` → `radiusX = 106.066, radiusY = 28.284` (was 77.621/77.621).
Circle corner radii unchanged (Euclidean center-to-corner distance).

Verification (round 2): `node --test test/air-assembly/m745-clip-path-wiring.test.mjs`
→ 13/13 exit 0; `node --test "test/air-assembly/*.test.mjs"` → 273/273
exit 0; full sweep `air-assembly + air-runtime + air-composite` → 826/826
exit 0.
