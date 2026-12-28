# M629 — air-render stroke quality + shader followup gaps: research + fixes

Scope: `audit/src/air-render/**`, `audit/test/air-render/**`, `audit/out/m629-air-render/**`.
Labels: [C] code read, [T] Node run this mission (Node v24.15.0, no Chrome/cargo/install).
Sources: M613 report (`audit/out/m613-text-stroke/report.md`), M613 r2 review
(N1/N3/N4 non-blocking notes), M598 report + tests, current `batch.mjs`/`shaders.mjs`/`renderer.mjs`.

## Confirmed gaps (all reproduced by probe before fixing) [C][T]

| # | Gap | Location | Sev | In-scope fix |
|---|-----|----------|-----|--------------|
| S1 | Alpha-0 stroke color still sets `GLYPH_STROKE` (flags=64, border `(1,0,0,0)`), while air-font `normalizeTextStrokeInput` drops alpha<=0 (`glyph-atlas.mjs:192`). Shader math hides it, but packed instances diverge from the font layer and waste the glyph path. | `batch.mjs` stroke block (~:867 pre-fix) | P2 | **Fixed**: `parseColor` result with `a<=0` stays legacy-clean (no flag, zeroed slots). |
| S2 | Flat `strokeWidth: 0` (or NaN/Infinity/negative) suppresses a valid `textStroke` box: `pick('strokeWidth')` wins, `finiteOr` yields 0, box never consulted (M613 review N3). | `batch.mjs` width pick | P2 | **Fixed**: flat width wins only when finite and >0; otherwise box width. |
| S3 | Huge width unclamped: `width:1e9` passes through; `1e308` becomes `Infinity` in Float32. Air-font normalize also accepts `1e9` (N4). | `batch.mjs` stroke block; `glyph-atlas.mjs:171` | P2 | **Fixed (render side)**: clamp width+sdfRadius to exported `MAX_TEXT_STROKE_WIDTH_PX=1024` in `createInstanceFields`. Font-layer clamp stays out of scope (follow-up F-a). |
| S4 | Hostile `textStroke.width/color/sdfRadius` getters throw out of `createInstanceFields` (probe: `THROW boom`), unlike air-font normalize which never throws. | `batch.mjs` `tsBox` reads | P2 | **Fixed**: box reads wrapped; degradation = absent/default stroke. |
| G1 | Gradient repeat dropped on the explicit-`aExtra` path: `gradient:{repeating:true}` + pre-packed `aExtra` produced flags=0 (probe), so `fract()` never ran. The canonical kind branches set the flag; the guard `if (explicitAExtra)` short-circuits them. `gradient.repeat` alias (single word) is also ignored everywhere. | `batch.mjs:700` explicit branch; shader `fract` at `shaders.mjs:352,378` | P1 | **Fixed (repeating)**: explicit path honors `repeating===true` (spec or gradient) and sets `GRADIENT_REPEAT`, slots unchanged. `repeat` alias: no-fix, see below. |
| B1 | Batch-split edge: foreign-program mixed-page batch starting with BACKDROP_BLUR (page 1) then textured pages 0,1 — split loop joins the backdrop to the page-0 run, so its first draw samples page 0. | `renderer.mjs:1339-1342` split inner loop | P2 | **No code change** (documented below): semantics pinned by new test. |
| B2 | `splitBatches` counts textured page transitions only; backdrop-only transitions are uncounted (probe: 2 draws, `splitBatches=1`). | `renderer.mjs:1259-1271` count pass | P3 | **No code change**: stat definition kept stable (locked by M598 tests). |
| B3 | Batcher's own `computeBatchesInto` never emits mixed-page batches (textureKey guard, `batch.mjs:1027-1041`); only caller-supplied `batchesInfo` reaches `drawPlan` splitting. | `batch.mjs` + `renderer.mjs:1256` | — | Verified, no gap. |

## Nested stroke width (mission phrase) [C]

There is no nested-width concept in the pipeline: `buildTextStroke`
(`air-style/resolver.mjs:1649`) resolves width once (own declaration else the
parent's already-resolved width — no additive nesting), and
`normalizeTextStroke` (`glyph-atlas.mjs:171`) passes it through unclamped.
The actionable nested case is the spec-shape nesting fixed above: flat
`strokeWidth` vs `textStroke{width}` box (S2), plus the `fields.textStroke`
inner-spec fallback (`batch.mjs` `tsInner`, unchanged). The font-side
unclamped width (S3/F-a) and the unguarded per-glyph `g.textStroke` read
(`glyph-atlas.mjs:1022`, M613 review note) are air-font/air-runtime follow-ups.

## Gradient repeat flags in shader [C]

Shader side is complete: `FLAG_GRADIENT_REPEAT` (8) feeds `t = fract(t)` in
both LINEAR (`shaders.mjs:352`) and RADIAL (`:378`) branches, else `clamp`.
`createInstanceFields` sets it in the canonical branches (`:742,:765`) and now
on the explicit-`aExtra` path (G1). The `repeat` single-word alias is used by
no producer (air-runtime emits `repeating`, `render-plan.mjs:1912,2174`; its
fallback items at `:3404` deliberately carry the flag with `fract` semantics,
documented). Adding an alias would change accepted spec surface for no caller;
rejected. Air-runtime repeating-gradient tiling/scaled/fallback logic lives
outside this scope and its tests stay green (45/45, below).

## Batch split edge cases [C][T]

M598 G4 splitting (contiguous same-page runs, explicit texture/page opt-out,
skip-policy per-run counting, backdrop termination) is covered by
`m598-fixes.test.mjs` (15 tests). Remaining edges probed this mission:

- B1 (foreign leading backdrop): probe before and after = 2 draws `[2,1]`,
  binds `[tex0,tex1]`, `splitBatches=1`, `skippedInstances=0`. The page-1
  backdrop sampling page 0 is the documented foreign-program contract
  (backdrop draws with the run texture). Changing it would break the M580
  foreign-backdrop semantics; pinned by test, no code change.
- B2: count definition above; stats shape locked by M598 byte-compat test.
- Empty/null batches, zero counts, out-of-range batch ranges: existing guards
  (`renderer.mjs:1222-1231`) + M598 edge test; re-verified green.

## Fixes landed (localized, backward compatible)

`src/air-render/batch.mjs` only (plus header JSDoc):

1. `MAX_TEXT_STROKE_WIDTH_PX = 1024` exported; stroke width and sdfRadius
   clamp to it (finite in Float32 by construction).
2. Alpha<=0 stroke color => legacy-clean (mirrors air-font).
3. Flat width precedence: only finite-positive flat width overrides the box.
4. Hostile-getter-safe stroke reads.
5. Explicit-`aExtra` gradient path honors `repeating` declarations.

Compatibility: valid stroke specs (width in (0,1024], alpha>0) produce
identical fields; no-stroke specs untouched; stride/flags/shader unchanged.
Tests: new `test/air-render/m629-followups.test.mjs` (7 tests: alpha matrix,
precedence matrix, clamp, hostile getters, repeat explicit linear/radial/flat,
foreign-split pin, 4000-instance linear perf guard). Mutation teeth: removing
the alpha check, the flat-validity check, the clamp, or the explicit-repeat
assignment each turns its test red (values asserted exactly).

## Verification [T]

From worktree `audit/` dir, real exit codes:

- `node --test test/air-render/m629-followups.test.mjs` → 7/7 exit 0.
- `node --test "test/air-render/*.test.mjs"` → **126/126 exit 0** (119 prior + 7 new).
- `node --test test/air-font/m613-text-stroke.test.mjs` → 6/6 exit 0 (compat).
- `node --test test/air-runtime/render-plan-background-layers.test.mjs test/air-runtime/render-plan-repeating-period.test.mjs` → 45/45 exit 0 (repeat producers unaffected).
- Note: bare `node --test test/air-render/` fails on this host (directory arg
  treated as module); the glob form above is the working invocation.

## Follow-ups (outside scope, not fixed here)

- F-a (air-font, low): clamp width in `normalizeTextStrokeInput` and guard the
  per-glyph `g.textStroke` read (`glyph-atlas.mjs:171,1022`) so quad expansion
  matches the render-side 1024 cap end-to-end.
- F-b (wiring, medium, unchanged from M613 F1): air-runtime must carry
  `textStroke` through `normalizeBoxExtras` into GLYPH specs, or production
  pages never reach this code.
- F-c (optional, low): `gradient.repeat` alias if a caller ever emits it;
  today no producer does.
