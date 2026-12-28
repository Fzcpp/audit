# M598 Air-render gap study 2: text-stroke, G4 mixed pages, G5 foreign programs

Base `tower-base-20261224` @ `c0891c46`. Scope read (read-only where noted):
`src/air-render/{batch,renderer,shaders,index}.mjs`, contracts
`src/air-contracts/{instance-layout,side-records}.mjs`, direct callers
`air-runtime/render-plan.mjs`, `air-assembly/assembly.mjs`,
`air-web-boot/boot.mjs`, prior study `out/m580-air-render-study/report.md`.
Directed baseline (Node pure, per mission): **96/96 exit 0** across
`batch/renderer/shaders/m580-fixes/review-fixes/round2-fixes`.
No browser/Cargo/npm-install runs: pixel claims are static/mock-GL probes.

## Confirmed gaps 【代码实证】

| # | Gap | Evidence | Sev | Fix in scope |
|---|-----|----------|-----|--------------|
| T1 | `-webkit-text-stroke` outline titles (brick-breaker `.title-outline`) have no render path. Style layer resolves `{width, color:{r,g,b,a}}` correctly (`air-style/resolver.mjs:1476,2114`; tests `test/air-style/text-stroke.test.mjs`), shape contract pinned (`air-contracts/side-records.mjs:65-74,258-316`), but the consumer drops it: `normalizeBoxExtras` (`air-runtime/render-plan.mjs:1161-1178`) has no `textStroke` field (contract itself flags this, `side-records.mjs:50-51`). No stroke handling anywhere in `air-render` (zero `stroke` hits; shader glyph branch `shaders.mjs:382-399` only multiplies tint) and none in `air-font`/`font-authority`. Correct fix is font-atlas baking (stroked stencil baked per docs/04:661), which needs a stroke-aware rasterizer + atlas keying outside `air-render` scope. | `render-plan.mjs:1161`, `shaders.mjs:382`, `side-records.mjs:50` | P2 | **No** — follow-up scope below |
| G4 | Caller-supplied `batchesInfo` spanning two texture pages binds one texture and draws the run with it. `_scanBatchInstances` computes `mixedPages` (`renderer.mjs:866-890`) but nothing consumes it; `_resolveBatchTexture` falls back to first page (`renderer.mjs:903-927`). Batcher's own output never mixes pages (`batch.mjs:989-1003` textureKey merge guard), so only direct `drawPlan` callers (boot wrapper, tools) can hit it. M580 deferred it (report G4). | `renderer.mjs:871,886,916` | P2 | **Yes** — split mixed-page caller batches per contiguous page run inside `drawPlan` (see Fixes) |
| G5 | Foreign (non-main) programs get no uniforms/sampler setup: `_useProgramTracked` applies `uViewport/uDpr/uTexture/uGradTable` only when `program === this.program` (`renderer.mjs:631-652`); `drawPlan` accepts arbitrary `b.program` with no documented restriction, so a custom program silently draws with stale uniforms. Assembly only passes the default program (`assembly.mjs`, no `program` hits), so the runtime path is unaffected. M580 deferred it (report G5). | `renderer.mjs:631-652` | P3 | **Yes (bounded)** — best-effort per-program setup of the four standard uniforms via `getUniformLocation` cache, skipping null locations; main-program path unchanged |
| G6 | Shader variants still exactly one instanced program + unused fullscreen pair; backdrop handled by composite pass. No change since M580. | `shaders.mjs:382-444` | info | No action |

## What is already solid (no gap)

- Batch merge keys (program, texture page/handle, gradTable, scissor) preserve
  paint order and never merge non-adjacent pages (`batch.test.mjs`,
  `batch.mjs:989-1003`).
- Zero `node:` imports in `src/air-render` (`shaders.test.mjs` enforces it);
  shared-context save/restore, grad-table LRU (8 textures), idempotent
  dispose are P2-tested (`review-fixes`/`round2-fixes`).
- G1/G2/G3 fixes from M580 intact (`m580-fixes.test.mjs` 17 tests).

## Fixes implemented by this mission (localized, additive)

1. **G4** — `drawPlan` splits a `mixedPages` caller batch into contiguous
   single-page runs (paint order preserved), resolving/binding each run's
   page texture in turn; a mixed batch that also contains `BACKDROP_BLUR`
   instances under the default program splits the same way, with backdrop
   instances ending the current run and skipped between runs (review
   round 2, P2-1). New stat `splitBatches` counts page transitions; frames
   that never mix pages keep identical draw sequences and the stat stays
   0. Explicit `b.texture` / `b.texturePage` still opt out of splitting.
2. **G5** — `_useProgramTracked` now sets the four standard uniforms on
   foreign programs too (locations resolved lazily per program id and
   cached in a `WeakMap`; missing locations are skipped, never thrown).
   Main-program behavior, switch counting and sampler caching unchanged.

## Proposed follow-up mission scope (not done here)

- **T1 text-stroke** (multi-module): (a) `air-runtime`: carry `textStroke`
  through `normalizeBoxExtras`/`mergeBoxExtrasFields`; (b) `air-font`:
  stroke-aware glyph baking keyed by `(fontKeyId, ch, bucket, strokeWidth,
  strokeColor)` per docs/04:661 (stencil/dual-layer cells only when stroke
  color differs from fill); (c) pixel-gate the outlined title against
  Chrome. Renderer-side SDF dilation is not viable: the 40-float instance
  contract has no free slot without an ABI change.
- Browser pixel re-verification of G4/G5 (mock GL proves call sequences,
  not pixels); no L3/L4 claim.

## Verification

- Directed: `node --test test/air-render/*.test.mjs` (counts in mission
  report). New tests in `test/air-render/m598-fixes.test.mjs` cover G4/G5
  plus edge matrix (null/undefined batch/program, empty runs, 2000+
  instance anti-quadratic guard, dispose idempotence).
- Mutation teeth: reverting each fix turns its new tests red (verified by
  stash-and-rerun during development).
