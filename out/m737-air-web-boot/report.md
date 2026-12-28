# M737 — web boot backdrop blur / SVG plan / boot clock (scope: `audit/src/air-web-boot/**`, `audit/test/air-web-boot/**`)

All three gaps fixed in `boot.mjs` with focused tests in
`test/air-web-boot/m737-web-boot-gaps.test.mjs` (9 tests). Pure Node, stub
assembly + mock GL; no Chrome launched. Evidence labels per AGENTS.md.

## G1 — always-on composite hook suppressed the default backdrop-blur pipeline (M733/M735/M736 B1)【代码实证】

Root cause (verified in source): boot always passed
`composite: compositeHook` (stats-only no-op) to the assembly, and
`air-assembly/assembly.mjs:619-624` builds its default
`createCompositePipeline` only when `options.composite` is absent — so the
only `BACKDROP_BLUR` consumer was never constructed on the web-boot path.

Fix: boot now owns a default air-composite pipeline.
- Lazy creation on first composite call via read-only peek at
  `sharedGlState.gl` (shared GL is normally created after assembly creation
  at step 13 / game `getContext('webgl2')`; the hook must never initialize a
  context — `getSharedGL()` throws when WebGL2 is unavailable).
- Only forwards when `collectBackdropBlurItems(plan).length > 0` (the pass's
  own predicate) — stub `{boxes}` plans and plain plans no-op silently
  instead of throwing `INVALID_PLAN` into `boot.errors` every frame.
- Explicit user `options.composite` (composite or present alias) still wins
  verbatim; no pipeline is built for it. `compositeCalls`/`lastComposite`
  diagnostics shape kept; new `frames.compositeBackdropRuns` counter and
  `boot.compositePipeline` handle; disposed in `cleanupResources` before the
  assembly. Construction/forward failures are fail-soft (`composite-default`
  error record + no-op), never failing init/frames.
- Naming note: the counter counts forwards carrying ≥1 backdrop item, which
  is exactly when the pipeline does real work (plain plans no-op inside the
  pipeline anyway).

Residual (out of scope, noted in code): air-runtime composites AFTER
`drawPlan` (M548), so in `webgl2-3d` the pass snapshots post-overlay.
Reordering before the overlay draw is an air-runtime change → finding.

## G2 — SVG `renderPlanSupported:false`【代码实证】

Verified, kept false BY DESIGN (now documented at the flag):
- M711 decode fix is live (m711 suite 9/9): Blob `createImageBitmap`
  rejection falls back to `<img>` rasterize, so boxhead inline SVGs decode
  instead of erroring 14/14 (M715 re-confirmed the pre-fix errors on the old
  base).
- Boot decodes inline `<svg>` into raster `resourceMap` entries (M566), but
  `air-runtime/render-plan.mjs` emits image quads only for `<img>` /
  `IS_IMAGE` nodes and CSS backgrounds; `<svg>` reaches the plan via the
  air-svg vector path (out of boot scope). Flipping the flag without that
  emission would falsely claim SVG quads paint. Flag stays `false`;
  consumers must keep gating on it. New G2 test pins flag + decode-ready +
  registry resourceMap presence through boot (stub assembly has no
  textureManager, so upload-to-page stays pinned by m566 real-assembly).

## G3 — boot clock across held media-gate ticks (M715)【代码实证】

M715 attribution: confined boxhead capture = media-gate holds vs game
`autoQuality` (tier scales `[1, 0.85, 0.72, 0.6]`) timing race. Mechanism:
gated ticks advance the boot clock by host deltas without presenting; the
held rAF then drains at the presented instant, so the game's
`frameAvg`/`dt` absorbs the whole hold span and can downgrade tiers.

Fix (observability + explicit semantics; clock values unchanged — live
pass-through and virtual scrub semantics preserved, rAF timestamps still the
host instants, pinned by m669 which still passes):
- Each gated tick folds its span into `gate.heldTicks` / `heldMsLast` /
  `heldMsTotal` diagnostics and carries `mediaGateHeldMs` on the gated
  result.
- The FIRST presented frame after a hold (settle or fail-open) carries
  `mediaGateHeldTicks` + `mediaGateHeldMs`, then resets — steady presented
  frames carry neither field. A game adaptation loop can subtract the hold
  from its observed delta instead of downgrading over a boot hold.
- Episode close (settle / stale-swap restart, M717) clears the anchor;
  totals persist in diagnostics.

## Verification (this run, pure Node, `audit/`)

- `node --test test/air-web-boot/m737-web-boot-gaps.test.mjs` → 9/9 exit 0.
- `node --test test/air-web-boot/*.test.mjs` → 254/255 pass; single red is
  the pre-existing wall-clock tooth `m566 r2 P2-2` (budget), reproduced
  identically with this change stashed (3290ms pre-change vs 3046ms /
  2387ms post-change under load) — unrelated to this diff.
- Directed neighbors: `m728-diagnostics-evidence` + `assembly-composite-default`
  → 16/16 exit 0 (`renderPlanSupported:false` shape preserved).
- `node --check` clean on `boot.mjs` + new test.
- No Chrome, no cargo, no npm install. Scope diff: `boot.mjs`,
  `hygiene.test.mjs` (allowlist `../air-composite/`), `pipeline.test.mjs` +
  `m701-media-gate-resize.test.mjs` (new diagnostic fields), new
  `m737-web-boot-gaps.test.mjs`, this report.

## Follow-ups (outside scope)

1. air-runtime composite ordering in `webgl2-3d` (snapshot before overlay
   draw) — see G1 residual. Filed as finding.
2. Render-plan SVG emission (air-runtime/air-svg) before flipping
   `renderPlanSupported`. Filed as finding.
3. Optional: boot-side autoQuality compensation helper if a game wants the
   hold subtracted automatically (today it is reported, not applied).
