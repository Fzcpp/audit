# M612 Phase 1 research: animation keyframes capture and timing model

Scope read-only: `audit/src/air-assembly/**`, `audit/src/air-style/**`, callers in
`audit/src/air-contracts/side-records.mjs` + `audit/src/transition/**` (evidence only),
tests in both test dirs, and brick-boxhead CSS in the main checkout
(`games/brick-breaker/styles.css`, `games/boxhead/ui/game.css`; worktree submodules are
uninitialized, so inventory used the initialized main checkout read-only)【代码实证】.

## Inventory: brick-breaker and boxhead

- brick-breaker `styles.css`: 7 `@keyframes` (fade-up, panel-in, banner-in, toast-in,
  combo-pulse, star-pop, badge-pop; lines 911-936) using from/to, `12%, 78%` lists,
  opacity/transform/box-shadow. Usages (grep, 15 hits): `animation` shorthands with
  `.2s-.7s`, `cubic-bezier(.2,.7,.2,1)`, overshoot `cubic-bezier(.2,1.6,.4,1)`, fill
  `both`, `infinite alternate`; `transition` lists. Reduced motion at :975-977 uses
  longhands `animation-duration`, `animation-iteration-count`, `transition-duration`.
- boxhead `ui/game.css`: 16 `@keyframes` (lines 1043-1093): screen-in, rise, toast-in,
  pop, flash (value `var(--accent)`), blink, load, low-hp (`0%, 100%`), pop-up, hit-a/b,
  banner, banner-still, pop-still, hit-still, low-still. Usages (~28 hits): timing via
  `var(--ease)`, `steps(2) 5` count, direction/fill keywords, delays in transitions
  (`visibility 0s 0.25s`), and `@media (prefers-reduced-motion: reduce)` (:1070-1082)
  overriding animations with longhands + still variants nested inside the media block;
  the still `@keyframes` themselves sit outside any media block【代码实证】.
- Both games rely on shorthand + longhand override + media-nested keyframes rules.
  Any capture must therefore handle @keyframes inside @media and preserve order
  (later same-name block wins)【代码实证】.

## Confirmed gaps

| # | Gap | Evidence (file:line) | Sev | Fix in scope |
|---|-----|----------------------|-----|--------------|
| G1 | css-text parseBlock skips every non-@media at-rule (counted in skippedRules); @keyframes never reach the resolver | `src/air-assembly/css-text.mjs:344-365` (skip at :363) | high | yes |
| G2 | Assembly compiles rules and calls `setRules` but never `setKeyframes`; `getKeyframes` always null through assembly | `src/air-assembly/assembly.mjs:449,468` (no setKeyframes call anywhere in src) | high | yes |
| G3 | `parseCssTextToRules`/`compileCssTextsToRules` return no keyframes channel; stats have no keyframes count | `src/air-assembly/css-text.mjs:231-241,467-476` | medium | yes (additive field) |
| G4 | @keyframes inside @media: parseBlock recurses into media for rules only; keyframes nested there are equally skipped | `src/air-assembly/css-text.mjs:348-364` | medium | yes |
| G5 | `animation`/`transition` stored verbatim only; validator accepts any non-empty string (`return true`) | `src/air-style/resolver.mjs:1517,1746`; shape doc :118-119 | medium | partial (parsers yes; resolver swap needs care) |
| G6 | Animation/transition longhands (animation-name/duration/..., transition-property/...) absent from BOX_EXTRAS_PROPS and side-table props; whole reduced-motion blocks are inert | `src/air-style/resolver.mjs:1377-1388,1395-1417`; grep 0 hits in src/air-style+air-assembly | medium | no (resolver cascade redesign) |
| G7 | No shorthand expansion for animation/transition; `expandShorthand` returns null for both, SHORTHAND_PROPS lacks them | `src/air-style/values.mjs:1204-1229,1231-1255` | medium | yes (additive pure parsers) |
| G8 | No pure-function animation sampling API (delay/iteration/direction/fill/virtual clock) in air-style; easing engine exists only in `src/transition/easing.mjs` (parseEasing/isEasingToken/resolveEasing, cubic-bezier+steps) | grep: 0 sample/easing exports in air-style; `src/transition/easing.mjs:344,391,401` | medium | partial (sampler yes; reuse transition easing, do not duplicate) |
| G9 | Contract side-records already freeze animation/transition field shapes + timing keywords (name/duration/delay/timingFunction/iterationCount/direction/fillMode/playState; property/duration/delay/timingFunction) | `src/air-contracts/side-records.mjs:67-91,116-119` | info | n/a (target shapes for parsers) |
| G10 | Keyframes parser prerequisites already solid: parseKeyframes (from/to/pct lists, vendor prefixes, duplicate offsets kept), resolver set/getKeyframes with lowercase name normalization; covered by m604 tests | `src/air-style/values.mjs:3017-3113`; `resolver.mjs:2361-2452`; `test/air-style/m604-gaps.test.mjs:253-294` | info | n/a |

## Phase 2 decision (localized, additive, backward compatible)

Implement in scope only:
1. css-text: capture `@keyframes` blocks (top-level and inside @media) into an additive
   `keyframes` array on parse/compile results (`{name, frames}` via existing
   `parseKeyframes` semantics), keep `skippedRules` behavior for malformed blocks,
   add `stats.keyframesCount`. Rules output unchanged【代码实证】.
2. assembly: after `setRules`, call `styleResolver.setKeyframes(compiled.keyframes)`
   and expose the count in css stats. No signature change for existing callers【代码实证】.
3. values.mjs: pure parsers `parseAnimationShorthand`, `parseTransitionShorthand`,
   `parseAnimationLonghands`, `parseTransitionLonghands` returning G9-shaped records
   (times in ms, timingFunction canonical string, iterationCount number|'infinite'),
   plus `evaluateTimingFunction(spec, progress)` delegating to `transition/easing.mjs`
   keywords/cubic-bezier/steps, and `sampleAnimationProgress(spec, elapsedMs)` pure
   virtual-clock sampler (delay, duration, iteration, direction, fill; returns
   {phase, progress, iteration} or null). No resolver BoxExtras change yet【代码实证】.

Defer (follow-up scopes): G6 resolver longhand cascade + BoxExtras structured fields
(replaces verbatim strings at resolver.mjs:1746; needs cascade-order tests), and
render-plan consumption of sampled values (air-runtime scope). G5 validator tightening
must wait for G6 so invalid-shorthand fallthrough stays behavior-identical.

## Verification baseline

- Pre-change: `node --test test/air-style/values.test.mjs test/air-style/m604-gaps.test.mjs test/air-style/box-extras.test.mjs` = 47/47 exit 0【代码实证】.
- Post-change directed run recorded in tower.complete report with real exit codes.
