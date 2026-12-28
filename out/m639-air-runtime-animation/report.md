# M639 — air-runtime animation sampling wiring into render plan

Baseline: `node --test test/air-runtime/*.test.mjs` = 246/246 exit 0 (pre-change) [T].
Upstream pieces verified in-tree: M612 sampler/parsers, M628 structured BoxExtras +
`getAnimationStyle`, css-text keyframes capture + assembly `setKeyframes` [C].

## Confirmed gaps

| # | Gap | Evidence (wt-639 tree) | Sev | Fix in scope |
|---|-----|------------------------|-----|--------------|
| G1 | Render plan never samples animation. `buildRenderPlan` carries `style.animation`/`style.transition` verbatim strings (from BoxExtras) but the paint walk only reads `style.opacity`/`style.transform`/colors. No virtual clock, no keyframes lookup, no per-frame application. | render-plan.mjs:692-693 carry; consumers at :4582-4583 (pseudo), :4687-4689 (element) read only opacity/transform; grep `sampleAnimation` in air-runtime = 0 hits | P1 | **Yes** |
| G2 | No keyframes channel into the plan. `resolver.getKeyframes(name)` exists (resolver.mjs:2560) and resolves cases case-insensitively, but neither `buildRenderPlan` nor `createAirRuntime` accepts a keyframes provider. `getAnimationStyle` (resolver.mjs:2809) likewise never imported by air-runtime. | render-plan.mjs imports :307-328 (air-contracts + air-font-stack only); runtime.mjs build call :1437-1453 has no keyframes/animation field | P1 | **Yes** |
| G3 | Frame timestamp never reaches the plan. `renderFrame(timestamp)` (runtime.mjs:1336) threads `timestamp` into style/layout/text phases but `buildRenderPlan` input has no time field, so even a sampled animation could not advance per frame. | runtime.mjs:1367,1408 vs :1437-1453 | P1 | **Yes** |
| G4 | Paint surface hardcodes static style fields. `paintBoxSurface` reads `style.bgColor`/colors directly (:3997) and `visit` composes `opacity = clamp01(ctx.opacity * style.opacity)` (:4687) / `localMatrix` (:4689) from the static style; animated values have no injection point without touching these. Text descendants share the parent opacity/matrix through `ctx` (glyphs use `IDENTITY_MATRIX` :4646 with ctx opacity :4653), so a parent-local opacity/transform override propagates correctly if applied at the element visit. | render-plan.mjs:3956-3998, 4685-4722 | P2 | **Yes** (apply at visit, before surface + child ctx) |
| G5 | Transition is out of reach locally. `transition` needs from/to computed values + change tracking (previous style / start time); neither exists in air-runtime, and CSS Transitions semantics (after-change style, reversing) is a stateful system. | runtime.mjs keeps only lastPlan/lastPacked (no prior-style snapshot) | P2 | **No** — follow-up scope (needs runtime state design) |
| G6 | Keyframe value interpolation surface is narrow. `parseKeyframes` yields verbatim declaration strings (values.mjs:3026-3122); opacity/transform/colors need parsing + interpolation. air-style already exports `parseColor` (values.mjs:186), `parseTransform` (resolver.mjs:1180), `sampleAnimationProgress` + `evaluateTimingFunction` (values.mjs:3655,3698). Colors must interpolate premultiplied (shader/gradient convention in render-plan mixGradientStorageColors :1804). | values.mjs:186,3014-3122,3655-3746; resolver.mjs:1180 | P2 | **Yes** (reuse parsers; mismatch = discrete flip at 0.5 per CSS) |
| G7 | Per-property keyframe easing (`animation-timing-function` inside a keyframe block) and composite modes (`add`/`accumulate`) are not modeled by the M612 sampler (one timing function per animation record). | values.mjs:3698-3746 (single spec.timingFunction) | P3 | **No** — documented limit; applies the animation-level timing function to each segment-local fraction (CSS Animations per-segment easing) |
| G8 | Animation start time is undefined in this layer. CSS animations start at the element's style-recalc time; air-runtime has no per-node start registry. A virtual-clock input (`animationTimeMs` / frame timestamp) with default start = plan origin (t=0) is the only honest local model. | render-plan.mjs:3190 (no clock input); runtime.mjs:1336 (timestamp exists but unused for styles) | P2 | **Yes** (documented: elapsed = timeMs - startMs, startMs defaults 0) |
| — | Everything upstream is already correct for this wiring: M628 cascade produces canonical shorthand strings in BoxExtras (resolver.mjs:118-133) and structured records via `getAnimationStyle`; M612 parsers accept exactly those strings; css-text captures `@keyframes` (css-text.mjs:371) and assembly feeds `setKeyframes` (assembly.mjs:470-471). | — | info | No action |

## Fix plan (all inside `audit/src/air-runtime/**`, additive/backward compatible)

1. **Sampling core** (new pure helpers in render-plan.mjs, exported):
   `sampleAnimatedStyle({ style, keyframesOf, timeMs, startMs?, viewport?, rootFontSize? })`
   parses `style.animation` via air-style `parseAnimationShorthand`, resolves frames
   through the injected `keyframesOf(name)` provider (Map/array/function/object),
   and for each active record uses `sampleAnimationProgress(spec, elapsedMs)` for the
   directed progress plus `evaluateTimingFunction(spec.timingFunction, local)` on the
   segment-local fraction from air-style/values.
   Returns null when nothing applies (no animation, unknown name, malformed,
   fill-none outside phase) so callers keep the static style byte-identically.
   Animated properties: `opacity` (number, clamped), `transform` (matrix via
   air-style `parseTransform`, composed per CSS: animated value replaces the
   static transform — the standard single-animation case), `color` /
   `background-color` / `border-color` (premultiplied interpolation via
   air-style `parseColor`). Multiple animations compose per CSS (later records
   win per property). Missing endpoints fall back to the static style value
   (CSS from/to synthesis for the properties this plan paints; the transform synthesis
   value resolves the static matrix from an explicit `staticTransform` input, the inline
   `style.transform`, or a side-table `transformRef` via `sideTables`). Segment easing:
   animation-level timing applied to the segment-local fraction (G7 limit).
2. **Plan wiring**: `buildRenderPlan` accepts optional `keyframesOf` (alias
   `getKeyframes`) and `animationTimeMs` (alias `timeMs`). When present, each
   element/pseudo visit replaces `opacity`/`localMatrix`/colors with sampled
   values before `paintBoxSurface` and child-ctx propagation, so descendants,
   shadows, gradients and backdrop-blur inherit the sampled opacity/matrix
   through the existing `ctx` channels. Absent clock or keyframes ⇒ existing
   path untouched (byte-identical plans/packed instances).
3. **Runtime wiring**: `createAirRuntime` accepts `deps.keyframesOf` /
   `deps.getKeyframes` or `styleResolver.getKeyframes`, forwards
   `animationTimeMs = timestamp` (falling back to `now()`) into
   `buildRenderPlan`. `deps.animationStartMs` (default 0) pins the virtual
   clock origin. Pseudo elements sample via their own style + the same clock.
4. **Tests**: new `test/air-runtime/animation-sampling.test.mjs` covering
   delay/fill-backwards, active interpolation (opacity midpoint, transform
   translate, premultiplied color), forwards fill, reverse/alternate
   direction, infinite iteration, unknown/malformed keyframes fallthrough,
   no-clock byte-identity (deep-equal plan + packed buffer vs legacy), runtime
   end-to-end (timestamp advances the sampled value), pseudo sampling, and
   child opacity inheritance. Mutation teeth: removing the sampling call or
   the clock forward turns these red.

## Follow-up scopes (not done here)

- F1 `air-runtime` (stateful): CSS transitions — requires prior-style snapshots
  + per-node transition start registry in `runtime.mjs`.
- F2 `air-style`: per-keyframe `animation-timing-function` + composite modes
  in `sampleAnimationProgress` (sampler currently one timing per record).
- F3 `air-assembly`: expose `getAnimationStyle` records to the runtime boot
  layer so structured records (not just shorthand strings) can feed the plan.
- F4 Layout-affecting animated properties (width/height/top/...) need layout
  re-runs per frame; this wiring covers paint-only properties only, matching
  the render-plan surface (opacity/transform/colors).
