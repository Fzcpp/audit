# M641 research: air-assembly css-text keyframes and animation followups

Scope read-only research: `src/air-assembly/css-text.mjs`, `assembly.mjs`,
`src/air-style/values.mjs`, `resolver.mjs`; prior `out/m612-animation-phase1/report.md`,
M612 commits `8fa5cc50`/`f96d8d73`, M628 commits `2f3bd422`/`3085da2a`/`3baacf96`;
tests in `test/air-assembly/` + `test/air-style/`. All probes are pure Node, no browser.

## Status of the five deferred items

| # | Item | Status at base | Evidence |
|---|------|----------------|----------|
| 1 | @supports-nested keyframes | GAP: whole `@supports` block skipped, rules + keyframes + nested `@media` all dropped | `css-text.mjs:352-387` (only `media` recurses; `supports` hits `skippedRules` at :386). Probe: `@supports (display:grid){ @keyframes pop{...} .a{color:red} }` -> rules [], keyframes [], skipped 1 |
| 2 | Vendor prefix capture completeness | PARTIAL: `-webkit-`/`-moz-`/`-ms-` captured; `-o-` missing in 3 places | `css-text.mjs:371` list lacks `-o-keyframes`; `values.mjs:3034` regex lacks `o`; `resolver.mjs:635` `normalizePropertyName` lacks `o` for `-o-animation*`/`-o-transition*` props. Probes: `@-o-keyframes` skipped/null; `-o-animation` -> null while `-moz-`/`-ms-`/`-webkit-` resolve |
| 3 | Animation/transition longhand validator tightening | DONE by M628, two residual edges | Validators at `resolver.mjs:1540-1543` delegate to `parseAnimationLonghands`/`parseTransitionLonghands` (`values.mjs:3359-3415`). Residual: unitless `0` time rejected (CSS `<time>` requires a unit, so correct); quoted `animation-name:"pop"` rejected (correct per CSS string name, rare). `var()`/undefined-var left in cascade item 4 |
| 4 | Cascade edge cases | One confirmed edge: undefined-`var()` longhand silently keeps shorthand value | `resolver.mjs:2373-2396`: any longhand declaration nulls `animationRaw`, then `buildAnimationStyle` falls back to shorthand-expanded longhands. Probe: `{animation:'pop 1s','animation-duration':'var(--d)'}` (no `--d`) -> duration 1 (Chrome: guaranteed-invalid -> initial 0). Defined var works correctly (`--d:2s` -> 2). Invalid literal longhand (`bogus`) also keeps 1; Chrome parse-time invalid drops the declaration (keeps 1) — that sub-case is correct |
| 5 | Sampled value rounding | GAP: float overshoot at phase boundaries | `values.mjs:3718-3744`: `delay*1000`/`duration*1000` computed in float. Brute force: 1463 of 200000 millisecond-step durations have `d*1000 > round(d*1000)` (e.g. 2.007s -> 2007.0000000000002). Probe: `sampleAnimationProgress({duration:2.007,fillMode:'forwards'},2007)` -> `active` progress 0.9999999999999999 instead of `after`/1. Same for delay: 731 cases stay `before` at exact delay ms |

## Item notes

- Item 1 severity medium: `@supports`-gated keyframes/rules are common in modern CSS
  (feature-gated animations). Fix is localized and additive: recurse into `@supports`
  like `@media` but keep `parentMedia` unchanged (no media semantics). Nested
  `@media`/`@supports` in either order then work via existing recursion. Empty query
  stays skipped+counted. This also captures plain `@supports` rules (previously dropped).
- Item 2 severity low (legacy `-o-` rarely authored today) but fix is one-token in
  three regex/list spots, zero risk to existing `-webkit-`/`-moz-`/`-ms-` behaviour.
  Note `parseKeyframes` already accepts `-ms-`; adding `o` completes the set.
- Item 3: no change. The validators already reject negative durations, zero/negative
  iteration, bad timing tokens, second names. Unitless-0 and quoted-name rejection
  match CSS grammar; loosening would diverge from Chrome.
- Item 4 severity low-medium: only the guaranteed-invalid var() case diverges.
  Fixing needs cascade-aware plumbing (distinguish "longhand present but var-invalid"
  from "longhand absent") through `buildAnimationStyle` — touches `resolver.mjs`
  composition at :2393-2396 and the shorthand-raw nulling logic. Not clearly localized
  enough for this pass; deferred with a concrete recipe below.
- Item 5 severity low: boundary-only, self-corrects 1ms later; matters for tests that
  sample at exact end-of-animation and for fill-forwards consumers. Fix is localized
  in `sampleAnimationProgress` only: epsilon-snap `localMs` comparisons and progress.
  Must preserve strictly-before semantics (299.999ms of 300ms stays `active`/0.999...).

## Fixable in scope in this pass

- Item 1 YES: `css-text.mjs` @supports recursion (+ header JSDoc line 14 update).
- Item 2 YES: add `o` to `values.mjs:3034`, `css-text.mjs:371`, `resolver.mjs:635`.
- Item 5 YES: rounding guard inside `sampleAnimationProgress` (`values.mjs:3698+`).
- Item 4 NO (deferred): needs `buildAnimationStyle` signature change to receive
  per-longhand invalid flags; follow-up scope `audit/src/air-style/resolver.mjs`
  cascade composition + `animation-cascade.test.mjs` cases.
- Item 3 NO-OP: documented above; no code change.

## Baseline

- Pre-change directed: `node --test test/air-style/animation-cascade.test.mjs
  test/air-style/m612-animation-timing.test.mjs test/air-assembly/m612-keyframes-capture.test.mjs
  test/air-style/values.test.mjs` = 49/49 exit 0【代码实证】.
