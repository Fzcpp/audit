# M684 — air-runtime animation composite + property coverage after M670

Scope: `audit/src/air-runtime/**`, `audit/test/air-runtime/**`, `audit/out/m684-air-runtime/**`.
Read-only: M670 report (`out/m670-air-runtime-anim2/report.md`), `air-style/values.mjs`, `transition/*`.
Baseline: `node --test test/air-runtime/*.test.mjs` → 293/293 pass, real exit 0 (Node v24.15.0)【代码实证】.
Evidence: 【代码实证】= read/probed pure Node this session; 【估算/推断】= spec deduction, no browser run.

## Verified already-covered (non-gaps)【代码实证】

- Sampler: `sampleAnimatedStyle` (`render-plan.mjs:1897`) + `evalProperty` (`:1982`) compose
  records in order, later in-effect wins per property; ended fill-none records drop out and
  the lower running record/sampled static value re-emerges (probe: a ended, b running → 0.2).
- Endpoint synthesis from lower chain before static (`:2022-2025`), eased discrete flips for
  border-style/shadow-inset/unparseable pairs (`:1725,1740,1760,1770`), steps jump-both at 0,
  negative delay, alternate-reverse, paused+negative-delay freeze — all probe-verified.
- M670 properties: opacity/transform/color/bgColor+`background` color/borderColor (1-4, side,
  `border` shorthand)/borderWidth(s)+keywords/borderStyle/box-shadow — pinned by
  `m670-animation-gaps.test.mjs` (22 tests) + `animation-sampling/play-state.test.mjs`.
- Runtime clean-frame drive: non-enumerable `AIR_PLAN_ANIMATION_META` (`render-plan.mjs:5689`)
  + `animState.active` gate (`runtime.mjs:1532`); paused-from-creation never self-schedules;
  mid-flight pause/resume offset preserved (`runtime.mjs:511-521`); dynamic
  `setKeyframes` picked up automatically while running, via `invalidateKeyframes()` when paused.

## Confirmed gaps

| # | Area | Gap (file:line) + probe evidence | Sev | Fix in scope? |
|---|------|----------------------------------|-----|---------------|
| F1 | Clean-frame × `animation-composite`/`add` | Zero-duration `infinite` never drives: `hasRunningRecord` (`render-plan.mjs:4061`) requires `durMs>0` for the running branch and `localMs<0` is false after delay, so meta `runningCount=0`; runtime stays `clean` forever. Direct sampler correctly returns null (upstream `sampleAtLocal` `values.mjs:3753`: 0-duration never active; forwards fill would apply). Probe: runtime `z 0s linear infinite` → shadow opacity stuck 0.3, `renderFrame(100)` = clean. Edge is narrow (0s+infinite is degenerate) but the gate divergence (sampler null vs meta false) is only in this corner. | P3 | **Yes, localized**: treat `durMs===0 && infinite && localMs>=0` as time-dependent in `hasRunningRecord` only — no sampler/value change, one extra render-only rebuild per explicit `renderFrame` call, settles never (matches infinite semantics). Pinned by test. |
| F2 | Multiple-animation compositing (`animation-composition: add/accumulate`) | No support anywhere: zero `composition` hits in `air-style`/`air-runtime` (grep【代码实证】). `evalProperty` (`:2046`) replaces `under` per record (CSS default `replace`); `add` (transforms/colors sum) and `accumulate` (iterations stack) are unparsed upstream (`parseAnimationShorthand` has no composition field) and unapplied here. Probe: two translateX animations → later wins (5→50), additive would be 55. | P2 | **No** — needs upstream `air-style` parsing (in/out of scope decision + spec model for opacity>1 clamping, color premul sum). File tower finding with proposed record shape. |
| F3 | `transition` interpolation | `transition` string is carried verbatim (`render-plan.mjs:2095,2150,2302`) and never sampled: zero sampling code paths reference it (grep【代码实证】). Pure `buildRenderPlan` cannot transition (no before-change state); runtime has no transition registry (previous computed value + start time + `parseTransitionShorthand` from `air-style/values.mjs:3328`, or reuse in-scope-adjacent `src/transition/timeline.mjs` — outside this mission scope to import-check). Needs dirty-batch old-value capture in `runtime.mjs` + interruption/retarget rules. | P1 | **No** — architectural (stateful registry + style-change capture), not a localized sampler branch. Follow-up mission scoped for runtime-only design first. |
| F4 | Animated `border-radius` | Keyframes ignored: `evalProperty` kinds (`:2057-2070`) have no radius; probe `border-radius:0→20px` → null. Paint model exists: `style.radius` 4-tuple (`:785-790`, `:2270`) flows to every item. Percent radii need box-relative base (not in sampler ctx: only viewport/fontSize). | P2 | **Yes, localized (lengths only)**: add `radius` kind via `extractBorderRadiusDecl` (1-4 TRBL tokens, `/` elliptical rejected), `parseAnimatedLengthPx` with existing `lengthCtx`, synth from `normalizeRadius(style.radius/borderRadius)`, uniform 4-tuple output; apply in `sampledStyleFor`. Percent/`/` forms fail closed to static (documented). Export additive `radius?` key only when animated. |
| F5 | Animated `visibility` (discrete) | Keyframes ignored; probe → null. Model exists: `VISIBILITY` enum (`style-contract.mjs:61`: visible0/hidden1/collapse2), `VISIBILITY_BY_NAME` (`render-plan.mjs:436`), gated at `:5499,5536`. CSS interpolation is special: any `visible` endpoint keeps visible for the whole segment (flip only at the ends), unlike border-style 0.5 flip. | P2 | **Yes, localized**: add `visibility` kind with discrete interpolator: parse via name map (invalid→null); if either endpoint visible → visible (except exact end states handled by sampler progress); else flip at eased 0.5. Synth endpoint from static `style.visibility` (enum or name). Apply `visibility`+`visibilityExplicit=true` in `sampledStyleFor`. Risk: hiding a subtree via animation must also cull descendants — existing `ctx.visible` propagation does this when sampled style is used for the visit; pinned by plan test. |
| F6 | Animated `text-shadow` | Keyframes ignored; probe → null. Paint path: `normalizeShadows` accepts grouped `textShadow` (`:2431`) but no glyph-item emission consumes animated text shadows today (grep: no `textShadow` paint emission【代码实证】) — sampler-only change would have zero visual effect. | P2 | **No visual fix in scope** — needs glyph shadow instancing in paint (out of localized scope). Sampler could return `textShadowRef` additively for future paint, but shipping dead values risks false coverage claims. Follow-up with paint mission. |
| F7 | Animated `background-image` (gradient interpolation) | Keyframes ignored; probe → null. Correct per M670 G9: needs gradient-table stop interpolation + layer-count matching. | P2 | **No** — separate gradient-interpolation design (cf. M670 out-of-scope #5). |
| F8 | Animated `outline` | Keyframes ignored; no outline paint model in render-plan (grep: 0 hits【代码实证】). | P3 | **No** — no consumer; needs paint model first. |
| F9 | `border-width` asymmetry collapse | Probe `0px 0px → 10px 20px` at 50% → uniform 5 (top token only, `extractBorderWidthDecl:1490`). Documented single-color/scalar model from M670 G7; per-side widths would need 4 independent kinds + paint `extra` slot change. Same for `border-color` per-side (single-color model, `:1461`). | P3 | **No** — model change, not localized. Documented limitation stands. |
| F10 | `currentColor` uses static `color`, not animated `color` | Probe: record animates color red→blue + border-color currentColor both ends → border stays red `render-plan.mjs:1924-1926` freezes `currentColor` from static style; CSS resolves currentColor against the animated color at that instant. | P3 | **No (defer)** — fix requires two-pass eval (color first, then re-eval color-typed kinds with animated currentColor) touching every kind's parse; localized-risk medium. Note as follow-up below F4/F5 pattern. |
| F11 | Clean-frame: `@keyframes` appear after first frame | Probe: provider initially missing frames → meta absent → `clean` forever until `invalidateKeyframes()` (which works: render-only rebuild, then auto-advance). M670 G5 accepted this (no watcher possible without polling); documented in runtime header (`runtime.mjs:56-58`). | P3 | **No** — by design; `invalidateKeyframes()` is the contract. No change. |
| F12 | Shadow `%` lengths silently resolve against viewport width | Probe `10%` offsetX → 0.8 (percentBase=viewport.width `render-plan.mjs:1923`). CSS forbids % in box-shadow (invalid → whole declaration invalid). Accepting it produces wrong-but-visible shadows instead of dropping the layer pair. | P3 | **Yes, tiny**: in `parseAnimatedShadowLayers` string path, reject `%`-length tokens before `parseShadowList` (return null → discrete/static behavior). Verify `parseShadowList` token shape first in focused test. |

## Fix decision (Phase 2)

Localized + low-risk, backward-compatible, additive-keys-only: **F1, F4, F5, F12**.
Everything else: no-code + follow-up scopes above (F2/F3 need design missions; F6/F7/F8
need paint consumers; F9/F10 model changes; F11 accepted contract).

Backward compat: `sampleAnimatedStyle` gains `radius?`/`visibility?` keys only when those
properties animate (same rule as M670 `borderWidth?`); no-clock/no-keyframes plans stay
byte-identical (pinned). Anti-quadratic: new kinds reuse per-plan `stopsMemo` (`:1972`)
keyed by frames array — O(1) extra per node, no new provider calls.

## Verification

- New tests `test/air-runtime/m684-animation-composite-prop.test.mjs`: 8/8 pass, exit 0.
- Full directed suite `node --test test/air-runtime/*.test.mjs`: **301/301 pass, exit 0**
  (293 baseline + 8 new; Node v24.15.0).【代码实证】
- Mutation teeth: visibility test pins visible-throughout (a 0.5-flip implementation fails at
  t=750); radius % test pins fail-closed (viewport-base resolution would return non-null);
  F1 test pins infinite-drives vs finite-settles contrast. Removing any fix turns its test red.
- Hygiene: only scope dirs touched; `src/` zero `node:` imports; LF endings; additive keys only.
