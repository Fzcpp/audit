# M655 - air-runtime animation transitions and play-state gaps

Scope: `audit/src/air-runtime/**`, `audit/test/air-runtime/**`,
`audit/out/m655-air-runtime-anim/**`. Read-only: `air-style/values.mjs`,
`air-style/resolver.mjs`, `transition/easing.mjs`, `air-web-boot`,
`air-assembly`. Prior: `out/m639-air-runtime-animation/report.md` (G1-G8,
F1-F4), `out/m640-air-web-boot-animation/report.md`, M612/M641 reports.
Baseline [T]: `node --test test/air-runtime/*.test.mjs` = 260/260 exit 0
(Node v24.15.0, worktree tip `c3efd2cc`). All probes pure Node [C].

## Current wiring (no gap)

- M639 sampling is live: `sampleAnimatedStyle` (`render-plan.mjs:1458`)
  parses `style.animation` via `parseAnimationShorthand`, resolves frames
  through `keyframesOf`/`getKeyframes` (function/Map/array/object,
  case-insensitive, `render-plan.mjs:1294`), samples progress via
  upstream `sampleAnimationProgress` (delay incl. negative, iteration,
  direction, fill; M641 boundary snap), eases the segment-local fraction,
  and `buildRenderPlan` applies sampled opacity/transform/colors at the
  element/pseudo visit (`sampledStyleFor`, `render-plan.mjs:3669,4942,5054`)
  so descendants inherit through ctx. Runtime forwards the frame
  `timestamp` as `animationTimeMs` (`runtime.mjs:1471-1472`, origin
  `deps.animationStartMs` default 0). No clock/keyframes => byte-identical
  static plans (pinned by M639 tests).
- Iteration edges verified correct [T probes]: exact rollover
  (`2s x2` at 2000ms = 0 normal / 1 alternate), fractional counts
  (`1.5` forwards holds 0.5), zero-duration forwards, negative delay,
  exact end with fill-none => null. `sampleAnimationProgress` itself
  never reads `playState` (values.mjs:3702+ has no branch).

## Confirmed gaps

| # | Gap | Evidence (wt-655 tree) | Sev | Fix here |
|---|-----|------------------------|-----|----------|
| G1 | `paused` advances as running. Shorthand/longhand parsers keep `playState` (`values.mjs:3127,3282,3387`), the serializer round-trips it, but neither `sampleAnimationProgress` nor `sampleAnimatedStyle` reads it. Probe: `fade 2s linear paused` at 1000ms => opacity 0.5 (frozen origin would be 0). Self-hiding: `animation-play-state` also never reaches `style.animation` (verbatim shorthand only; longhand-only play-state stays in BoxExtras, render-plan.mjs:1620). | render-plan.mjs:1508-1520 (no playState branch); probe above | P1 | **Yes, origin-freeze** |
| G2 | Per-keyframe `animation-timing-function` ignored. `parseKeyframes` preserves it (`values.mjs:3026+`), but `keyframeStopsFor` keeps only the property value (render-plan.mjs:1345) and one `easeLocal` from `spec.timingFunction` eases every segment (render-plan.mjs:1521-1529). Probe: seg-local `ease-in` at 0% with global `linear` => 0.5 at 500ms (CSS: ~0.315). Inverse also wrong: a keyframe block without the property still constrains the following segment. | render-plan.mjs:1345-1359,1411-1433 | P2 | **Yes** |
| G3 | Easing overshoot clamped; `steps(jump-*)` unreachable at segment start. `easeLocal` clamps to [0,1] (render-plan.mjs:1524), so `cubic-bezier(0.2,1.6,0.4,1)` (>1, brick-breaker inventory) saturates tx at 100 from t=300ms (probe) instead of overshooting to ~111. `interpolateAnimatedStops` short-circuits `progress <= first.offset` (render-plan.mjs:1414), so `steps(2, jump-start)` at t=0 yields 0, not the engine's 0.5 (values evaluateTimingFunction probe). Opacity/color final clamp01 stays correct. | render-plan.mjs:1414,1524 | P2 | **Yes** |
| G4 | CSS transitions are metadata only. `style.transition` is carried verbatim (render-plan.mjs:712,790,1621,1676,1828) and never sampled; runtime keeps no prior-style snapshot or transition registry (`lastPlan` only, runtime.mjs:1177). Upstream parsers exist (`parseTransitionShorthand` values.mjs:3315; `src/transition/timeline.mjs` TransitionController, color-tween TransitionManager) but need from/to change tracking + start times. | grep `transition` in runtime = header only | P2 | **No** (stateful, follow-up F1) |
| G5 | Play-state/keyframe composite modes (`composite: add/accumulate`, `animation-composition`) unmodeled. `parseKeyframes` preserves `composite` (probe), sampler has no branch; multiple animations always replace later-wins per property (render-plan.mjs:1507 loop). Default replace is correct CSS; only authored `add` diverges. | render-plan.mjs:1507-1596 | P3 | **No** (documented limit) |
| G6 | Running animations need an external per-frame dirty drive. Runtime clean shortcut (runtime.mjs:1358-1359) returns `clean` until dirty/render-only marks arrive; boot dom-ui virtual mode marks STYLE on tick change (M640), but direct runtime callers must `handleDirty`/`markRenderOnlyDirty` per frame (M639 test does). Sampling itself is stateless, so no clock state to fix here. | runtime.mjs:1358; boot.mjs:2741-2759 | P3 | **No** (caller contract, documented) |

## Fix decision (Phase 2, localized + additive)

All inside `render-plan.mjs` `sampleAnimatedStyle` (no signature change;
`runtime.mjs` untouched except header docs):

1. **G1 origin-freeze:** a record with `playState === 'paused'` (case-
   insensitive) samples at `elapsedMs = 0` (delay still applies via the
   upstream sampler: fill-backwards shows the directed start, fill-none
   before a positive delay yields nothing). Rationale: this layer has no
   pause instant or play-state-change tracking; freezing at the origin is
   the only honest stateless model, and it is exact for animations paused
   from creation. Resuming later needs runtime state (follow-up F1/G6).
2. **G2 per-keyframe timing:** `keyframeStopsFor` also collects the
   block's `animation-timing-function` (last declaration wins per offset,
   mirroring property cascade; synthesized endpoints carry none).
   `interpolateAnimatedStops` gains an optional per-segment easing: the
   starting keyframe's timing (if valid) eases that segment, else the
   animation-level function. Invalid keyframe timing falls back to the
   animation-level one. CSS-correct: timing on the `to` keyframe is inert.
3. **G3 easing range:** remove the [0,1] clamp in `easeLocal` (finite
   guard kept) so bezier overshoot/undershoot reaches transform/colors;
   opacity already clamp01s its mix and colors clamp01 their channels.
   `interpolateAnimatedStops` evaluates the segment easing at the first
   stop too (`progress <= first.offset` routes through the easing at
   local 0 instead of returning the raw value), which makes
   `steps(jump-start/jump-both)` correct at t=0 while linear/ease still
   return the authored value (their f(0)=0). At the last stop the authored
   value still wins (every timing function is 1 at local 1).
4. **Tests:** new `test/air-runtime/animation-play-state.test.mjs` —
   paused freeze (delay/fill matrix, mixed running+paused records,
   pseudo + plan + runtime end-to-end), per-keyframe timing (first-seg,
   second-seg, block-without-property, invalid fallback, timing on `to`),
   overshoot (transform >100 then settle, opacity clamped), steps
   jump-start at t=0, and no-paused byte-identity vs legacy plan.

Backward compat: running animations without per-keyframe timing keep
identical values except G3's intended corrections (overshoot, steps
start). `sampleAnimationProgress` (air-style) is not edited: paused
handling lives in the consumer that owns the origin, matching M639's
layering. G4/G5/G6 stay follow-ups (F1 transitions in runtime state,
F2 composite modes in air-style sampler, F3 structured records).

## Verification

- Baseline [T]: 260/260 exit 0 (above). Post-fix [T]: see tower.complete
  report (new file + full `test/air-runtime/*.test.mjs`, real exit codes).
- Mutation teeth: freezing removal (paused advances), per-keyframe
  lookup removal, clamp restore, and short-circuit restore each turn the
  corresponding new tests red.
