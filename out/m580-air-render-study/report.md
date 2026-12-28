# M580 Air-render gap study (WebGL2 instanced renderer)

Base `c043c4e2`. Scope read: `src/air-render/{batch,renderer,shaders,index}.mjs`,
contract `src/air-contracts/instance-layout.mjs`, plus direct callers
`air-runtime/{runtime,render-plan}.mjs`, `air-assembly/assembly.mjs`,
`air-web-boot/boot.mjs` (read-only). Branch `feat/air-render-gap-study-and-localized-webgl`.
Directed baseline (Node v24.15.0, per-file): `batch 19/19`, `renderer 17/17`,
`review-fixes 28/28`, `round2-fixes 5/5`, `shaders 9/9` = **78/78 exit 0**.
No browser runs (pure-Node discipline): pixel claims below are static/mock probes.

## Confirmed gaps 【代码实证】

| # | Gap | Evidence | Sev | Fix in scope |
|---|-----|----------|-----|--------------|
| G1 | `BACKDROP_BLUR` instances are drawn as textured quads by air-render itself, contradicting the composite-pass contract. `isTexturedRenderKind` includes kind 8 (`batch.mjs:393-400`), the fragment shader routes kind 8 through the textured branch (`shaders.mjs:191,382-383`), and neither `computeBatchesInto` nor `drawPlan`'s batch loop skips kind-8 instances. Runtime guards only by caller convention (`createDrawRenderPlan` strips them, `render-plan.mjs:3708+`; `runtime.mjs:1378-1396`), so any direct `drawPlan` caller (boot wrapper, tools, future callers) silently draws a backdrop quad, or throws `ERR_AIR_RENDER_TEXTURE_MISSING` when no page texture is bound. Mock probe: full-plan input with a backdrop item drew it (`drawCalls=1, instanceCount=2, missing=0`); same packed buffer without items also drew it. | `batch.mjs:393-400`, `renderer.mjs:1136-1186`, `shaders.mjs:382-383` | P1 | **Yes** -- additive: skip kind-8 instances in the renderer draw loop when no explicit batch program is attached; stats field `skippedBatches` already exists. Existing runtime path unchanged (backdrop items never reach the renderer). |
| G2 | `parseColor` mis-scales mixed `%`/number functional colors and tolerates garbage tokens. `is255` is decided by "any `%` in the whole string" (`batch.mjs:124`), so `rgb(255, 0%, 0)` returns red `1` instead of `0` percent scaling per-token (probe: `[1,0,0,1]`, expected `[1,0,0,1]` only because 255/255=1 coincides; `rgb(128, 0%, 0)` would give `128/255` for a `128` token that is plain, but a `50%` token inside a partial-% string is scaled by `/255`... concretely `rgb(255 0% 0)` probe returned `[1,0,0,1]` where the `0%` token is 0 either way; the defect bites at e.g. `rgb(255, 50%, 0)` -> green `50/255` instead of `0.5`). Non-numeric tokens become `NaN` -> `clamp01(NaN)` returns `NaN` (probe: `rgb(blah, 0, 0)` -> `[null,0,0,1]`, `rgb(255 0 0 / blah)` -> alpha `null`), which would be uploaded as an uninitialized instance float. | `batch.mjs:117-131` | P2 | **Yes** -- per-token `%` scaling (CSS Color 4 allows mixed forms) + reject non-finite tokens with `RangeError`, matching the existing hex-path error style. Pure-function inputs only; no caller in `src/` imports this `parseColor` (air-style has its own). |
| G3 | Gradients with >64 stops are silently truncated by the shader (`MAX_STOPS=64`, `shaders.mjs:78`; `sampleGradientPremul` clamps count, `shaders.mjs:240`) while `GradientTableBuilder` interns arbitrarily many stops and `createInstanceFields` writes the full count (probe: 65 stops -> `aExtra=[180,0,65,0]`, table `stopCount=65`). Result: the tail stops are never sampled and sampling reads past the intended segment -- a silent rendering defect, not a documented error. | `batch.mjs:649-668`, `shaders.mjs:78,239-266` | P2 | **Yes** -- clamp interning/written count to `MAX_STOPS` at the batch layer (drop tail stops with CSS fixup preserved for the kept prefix) so count, table and shader agree. Keep `normalizeStops` itself unbounded (general utility). |
| G4 | Batch splitting is correct for consecutive runs but `batchesInfo` supplied by callers is trusted blindly: a caller batch spanning two texture pages binds one texture and draws the whole run with it (probe: `batchesInfo:[{firstInstance:0,count:2}]` over pages 0+1 -> 1 draw, `missing=0`). The renderer's own `_scanBatchInstances` already computes `mixedPages` (`renderer.mjs:858-876`) but nothing consumes it. `_resolveBatchTexture` falls back to `scan.texturedPage` (first page) silently. | `renderer.mjs:878-901,1149-1165` | P2 | Partial -- warn-only today is unsafe; splitting caller batches changes draw-call accounting. Recommended: split mixed-page caller batches inside `drawPlan` (additive, preserves order) **or** file follow-up. Deferred to follow-up mission to keep this change low-risk; documented here as the honest gap. |
| G5 | Program/uniform state cache is main-program-only. `_useProgramTracked` applies `uViewport/uDpr/uTexture/uGradTable` only when `program === this.program` (`renderer.mjs:630-634`); foreign programs get no uniforms and no sampler setup. This is deliberate for the single-program design (assembly only ever passes the default program; `assembly.mjs:471`), but `drawPlan` accepts arbitrary `b.program` values with no documented restriction, so a custom program silently draws with stale uniforms. | `renderer.mjs:623-644` | P3 | No (needs a program-variant design decision). Documented; follow-up mission. |
| G6 | Shader variants: exactly one instanced program (+ fullscreen present pair, unused by the renderer). Backdrop blur, shadow gaussian via fullscreen passes, and texture-unit variants live in `air-composite`/`air-canvas-host`, not here -- consistent with the composite-pass contract (G1). No localized variant is missing for the kinds this renderer draws; `LAYER_QUAD` (kind 9) is drawn as a plain textured quad, which matches its only caller-side use (contract enum, no producer in `src/`). | `shaders.mjs:382-399,416-444` | info | No action. |
| G7 | Texture-kind predicate includes kind 8 (see G1) and kind 9; for kind 9 the textured path is the intended behavior. Crop/UV flip flags (`UV_FLIP_Y`, `ALPHA_FROM_R`, `GLYPH_RGBA`) are shader-side and exercised by caller tests outside this dir. | `batch.mjs:393-400` | info | Covered by G1 fix only for kind 8. |
| G8 | `scissor` batch splitting exists (`batch.mjs:967,970-984`), `aClipRect` per-instance clip is shader-side; both are tested. `clipChanges` accounting counts per-instance transitions (not per GL state change) -- documented behavior, tested at `renderer.test.mjs:205`. | -- | info | No action. |

## What is already solid (no gap)

- Batch merge keys (program, texture page/handle, gradTable, scissor) preserve
  paint order and never merge non-adjacent pages (`batch.test.mjs:41-130`).
- VM-free dependency rule holds: zero `node:` imports in `src/air-render`
  (`shaders.test.mjs:150` enforces it).
- Shared-context save/restore (VAO, buffers, texture units 0/1, program,
  viewport, masks, blend separate RGB+A, caps, scissor box) is covered by
  `review-fixes`/`round2-fixes` P2 tests; dispose is idempotent and deletes
  only owned programs plus all grad states (P2-5).
- Grad table upload caching (version/data/width/height keyed, 8-texture LRU)
  is tested; instanced attribute offsetting per batch is tested (P1-1).

## Fixes implemented by this mission (localized, additive)

1. **G1** -- `drawPlan` skips `BACKDROP_BLUR` (kind 8) instances that carry no
   explicit per-batch program, counting them in existing `skippedBatches`.
   Runtime path (backdrop stripped by `createDrawRenderPlan`) is byte-identical:
   no backdrop instances ever reach the loop there. Shader keeps the kind-8
   branch for explicit-program callers that opt in deliberately.
2. **G2** -- `parseColor` scales each functional token by its own `%` suffix
   and throws `RangeError` on non-numeric RGB/A tokens instead of uploading
   `NaN`. Uniform forms (`rgb(0,128,255)`, `rgb(100% 0% 0% / .5)`) unchanged.
3. **G3** -- gradient interning clamps stop count to `GRADIENT_TABLE_LAYOUT.MAX_STOPS`
   (64): `createInstanceFields` writes `min(count, 64)` and interning only
   stores the kept prefix, so table, slots and shader agree.

## Proposed follow-up mission scope (not done here)

- G4: split mixed-page caller batches in `drawPlan` using the existing
  `_scanBatchInstances.mixedPages` signal; add stats accounting and tests.
- G5: program-variant API (per-program uniform/sampler setup or explicit
  "foreign programs are unmanaged" contract + assertion).
- Re-verify pixel output in a browser window (mock GL cannot prove pixels);
  this study is pure-Node/static evidence only, no L4/L3 claim.

## Verification

- Directed: `node --test test/air-render/*.test.mjs` (run per file; see counts
  in the mission report). New tests in `test/air-render/m580-fixes.test.mjs`
  cover G1/G2/G3 plus edge matrix (null/undefined specs, empty stops, 1000+
  instance anti-quadratic guard, dispose idempotence).
- Mutation teeth: reverting each fix turns its new tests red (verified by
  stash-and-rerun during development).
