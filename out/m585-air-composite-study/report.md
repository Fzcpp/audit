# M585 — Air composite gap study and localized pipeline fixes

Scope studied: `audit/src/air-composite/` (7 modules, ~5.7k lines) plus direct
tests in `audit/test/air-composite/`. No source outside the module imports it
(verified by grep over `audit/src/` — only `index.mjs` re-exports). Baseline
before any change: `node --test test/air-composite/*.test.mjs` = 142/142,
exit 0 (Node v24.15.0 shell; suite is Node-20-safe). Evidence labels:
【代码实证】static line-level proof,【估算/推断】reasoned impact,
【未证实待验】needs a real GL/browser run.

## Confirmed gaps

| # | Area | Gap (file:line) | Sev | Fix in scope |
|---|------|-----------------|-----|--------------|
| G1 | FBO pool reuse | `runBackdropPass` acquires snapshot + one handle per chain pass and releases everything only in the `finally` (`blur.mjs:994-999`, `1158-1196`, `1262-1272`). Ping-pong only needs the previous and next buffers live at once. Baseline (levels=2): 6 concurrent handles, peak 6【代码实证】. Lists 1200+ handles in `passes[].target` and exposes `result.snapshot.texture` publicly, so early-releasing intermediate handles would return texture objects whose contents get overwritten by later passes — an observable contract change【代码实证】. | Medium (peak footprint, not correctness) | No — needs contract decision; propose follow-up (below) |
| G2 | Backdrop blur pass | No content-change invalidation: every composite re-snapshots and re-blurs `backdrop-blur-pass.mjs:1223-1318`; items are processed strictly in plan order with sequential live-target snapshots. Correct, but static backdrops pay full cost every frame【代码实证】【估算/推断】cost. | Low–Medium (perf) | No — caching keyed on target content is a design change |
| G3 | Multi-layer blend/opacity | CSS separable/non-separable modes (multiply, screen, overlay, ...) are honestly rejected as `unsupported` (`group-layer.mjs:123-197`, `614-621`) because WebGL2 fixed-function blending cannot express them. Implemented modes are pinned by tests: `straight-alpha` composite stays premult-over on purpose (`group-layer.test.mjs:435-446`)【代码实证】. | Info (documented limit) | No — programmable blending is out of scope |
| G4 | Clip-path stencil | No stencil clip-path integration exists: composite/`drawCompositeQuad` unconditionally disables `STENCIL_TEST` (`group-layer.mjs:555`), `beginGroup` disables it before clear (`:701`), and `runBackdropPass` disables it for every pass (`blur.mjs:1012`). `radii` is carried on entries (`group-layer.mjs:687`) and in `params` (`:529`) but the default `GROUP_LAYER_FRAGMENT` (`blur.mjs:637-650`) has no rounded-rect SDF, so per-group rounded clipping is silently absent for the default program【代码实证】. | Medium (missing feature, not a regression) | No — shader + stencil-state design needed |
| G5 | GL state restore | All four snapshot/restore pairs save the `SCISSOR_TEST` enable bit but never the scissor box (`blur.mjs:823-835`/`851-889`, `group-layer.mjs:256-268`/`284-323`, `backdrop-blur-pass.mjs:209-235`/`242-283`, `composite-pipeline.mjs:196-222`/`225-266`). Any layer/caller that calls `gl.scissor()` inside a pass leaks a wrong clip box to the host with the enable bit restored — the next host draw is clipped to the wrong rect【代码实证】. Only `blur.mjs` also restores `COLOR_CLEAR_VALUE` (`:819-822`, `867-869`); the other three toggle `clearColor` during clears (`group-layer.mjs:702-705`) without restoring it【代码实证】. | Medium (host-visible state leak) | YES — localized, additive (this mission) |
| G6 | GL state restore (minor) | `CULL_FACE` is snapshot-restored only by `group-layer.mjs` (`:258`, `:304`); `blur.mjs` never touches culling (its fullscreen passes are cull-invariant with default CCW front face) and the other two do not snapshot it【代码实证】. | Low | No — not changed by this module |
| G7 | FBO pool reuse (minor) | `clearIdle()`/`resize()` exist (`fbo-pool.mjs:407-441`) but no caller in the module invokes them; idle slots are only reclaimed on `dispose()` (`:443-455`)【代码实证】. | Low | No — lifecycle policy decision |

## Fix implemented in this mission (G5, scissor box only)

- Every GL snapshot/restore pair in the four files now also captures
  `SCISSOR_BOX` (0x0c10, with fallback enum) and re-applies it with
  `gl.scissor()` during restore, next to viewport restoration.
- Backward compatible: no exported signature or result shape changes;
  `gl.scissor()` is only called when the query returned a 4-vector and the
  method exists (mock and minimal GLs without `getParameter` unaffected).
  When callers never touch the scissor box, restore re-applies the same box
  that was already in effect — output state is byte-identical【代码实证】.
- `COLOR_CLEAR_VALUE` restoration in the other three files is deliberately
  NOT bundled: it touches clear semantics and deserves its own reviewed
  change (follow-up F3 below), keeping this diff to one state component.

New tests (`audit/test/air-composite/scissor-restore.test.mjs`, 4 tests):
group-layer begin/end and unwind restore the caller box; blur
`runBackdropPass` restores it even when a caller scissor was active during
the snapshot clear; composite-pipeline layer mutation is rolled back on
success and on layer failure. Mutation check: reverting the four restore
edits turns all 4 new tests red while the 142 pre-existing tests stay green.

## Proposed follow-up missions (not done here)

- F1 (G1): ping-pong early release in `runBackdropPass` — release the
  previous pass handle after the next pass consumes it; keep
  `passes[].target`/`snapshot.texture` valid by documenting that targets
  alias reused pool slots, or snapshot-copy final textures. Needs a
  contract decision + peakInUse assertion (target: 6 -> 3 at levels=2).
- F2 (G4): rounded-rect SDF coverage in `GROUP_LAYER_FRAGMENT` driven by
  `entry.radii` (uniform `u_radius`), mirroring `BACKDROP_COMPOSITE_FRAGMENT`
  (`blur.mjs:582-612`); stencil clip-path remains a separate design.
- F3 (G5 remnant): restore `COLOR_CLEAR_VALUE` in `group-layer.mjs`,
  `backdrop-blur-pass.mjs`, `composite-pipeline.mjs` snapshots, mirroring
  `blur.mjs:819-822`.
- F4 (G2/G7): backdrop-content invalidation cache and idle-pool reclamation
  policy (`clearIdle` hook on pipeline dispose/idle frames).

## Verification

- `cd audit && node --test test/air-composite/*.test.mjs` — see mission
  report for final counts and real exit code.
- Only `audit/src/air-composite/**`, `audit/test/air-composite/**` and this
  study directory are touched. No browser, cargo, or npm install was used;
  pixel-level GL behavior on real WebGL2 remains【未证实待验】.
