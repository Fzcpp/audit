# M685 — air-style CSS value coverage and runtime color gaps

Base: `4942ef20` (worktree wt-685, branch `feat/air-style-css-value-coverage-and-runtime`).
Method: read `values.mjs`/`resolver.mjs`, existing tests and callers; probed each
form with pure Node before/after probes; no browser, Chrome, or cargo used.
All verdicts are 【代码实证】 (direct code read + Node probe) unless marked otherwise.

## Confirmed gaps (before fix)

| # | Gap | Location (before) | Severity | Fixable in M685 scope |
|---|-----|-------------------|----------|-----------------------|
| G1 | `hsl()/hsla()` return null; cascades to color, background, gradients, shadows, shorthand | `values.mjs:186-204` dispatch (only hex/rgb/named) | high | yes — fixed |
| G2 | `oklch()/oklab()` return null (M590 followup) | same dispatch | high | yes — fixed |
| G3 | `lab()/lch()` return null | same dispatch | medium | yes — fixed |
| G4 | `hwb()` return null | same dispatch | medium | yes — fixed |
| G5 | `color(display-p3 ...)` return null; `color(srgb ...)` unsupported | same dispatch | low | partial: `srgb` fixed, wide-gamut spaces stay null (gamut mapping is a shader decision) |
| G6 | `conic-gradient` parses but is never consumed for paint | `values.mjs:1665` returns conic; `resolver.mjs:2241` excludes it from `GRAD_REF`; frozen GRAD_REF/shader has no conic kind | medium | no render fix in scope; metadata consumption already complete — follow-up below |
| G7 | `filter` adjustment + `hue-rotate()` reject `calc()` args | `values.mjs` `parseFilterList` (adjust branch required bare number/%) | medium | yes — fixed (unitless calc only; see limits) |
| G8 | `transform` scale/matrix reject `calc()` factors; rotate/skew reject `calc()` angles | `resolver.mjs` `parseScaleFactor`/`parseAngleDegrees` call sites | medium | yes — fixed (unitless calc only; `calc(45deg)` stays null) |
| G9 | `backdrop-filter: blur(calc(...))` slot extraction truncates at nested `)` | `resolver.mjs` blur regex `blur\(([^)]+)\)` | medium | yes — fixed (balanced scan) |
| G10 | `calc()`/`var()` inside a color (e.g. `oklch(calc(0.5) ...)`) | `parseColor` has no var/calc resolution | low | no — kept null by design; resolver resolves `var()` before `parseColor`, calc-in-color needs a context-aware color API (out of scope) |
| G11 | `field-mapper` already parses `hsl` (`values.mjs:458`, throws on others); `air-render/batch` throws on all new forms | outside scope | medium | no — filed as follow-up scope |

Probes before fix: `parseColor('hsl…')/('oklch…')/('lab…')/('hwb…')` all `null`;
`parseGradient('linear-gradient(hsl… )')` null; `expandShorthand('border','…hsl…')` null;
`parseFilterList('brightness(calc(0.5+0.5))')` null; `parseTransform('scale(calc(2))')` null;
resolver-level: `color: var(--c)` with `--c:hsl(…)` fell back to inherited black,
`filter: brightness(calc(…))` extras `[]`, gradient with hsl stop `getBackgroundLayers` null.

## Fixes landed (all inside `audit/src/air-style/**`)

- `values.mjs`: `parseHslColor` (272), `parseHwbColor` (285),
  `srgbFromOklab` (312), `srgbFromLab` (322), `parseOklabColor` (340),
  `parseOklchColor` (354), `parseLabColor` (370), `parseLchColor` (384),
  `parseSrgbColorFunction` (400); dispatch added in `parseColor` (432).
  Both comma and space/slash forms where CSS defines them; `none` components
  take initial values (0, alpha 1); Lab/LCH and OKLab/OKLCH convert to sRGB
  and clamp out-of-gamut channels via the existing `rgba()` helper.
- `values.mjs`: `evaluateFilterMathArgument` (2841) — filter adjustment and
  `hue-rotate()` accept unitless `calc()/clamp()/min()/max()` results
  (negatives still rejected; clamped set still clamps to ≤1; percent literals
  unchanged). `blur()`/`drop-shadow()` already accepted calc lengths with a
  length context and stay as-is.
- `resolver.mjs`: `parseScaleFactor(raw, ctx)` (1011),
  `parseTransformAngle` (1030), `parseTransformNumber` (1043); wired into
  scale/scale3d/scaleZ, rotate/rotate3d, skew, matrix/matrix3d (1219).
  Percent scale factors (`scale(150%)`) now also work in 3d forms.
  Angle-unit calc (`calc(45deg)`) stays null: `evaluateCalc` has no angle
  unit, so a unitless result is read as degrees.
- `resolver.mjs`: backdrop blur slot (2404) scans balanced parentheses, so
  `blur(calc(2px + 3px))` writes `5` instead of truncating.

## Verification (real exit codes)

- Baseline before fix: `node --test "test/air-style/*.test.mjs"` → 327/327 exit 0.
- Mid-fix: 326/327 exit 1 — sole failure was the stale pin
  `values.test.mjs:52` asserting `hsl(...) === null`; updated to the new shape.
- Final: 339/339 exit 0 (327 pre-existing + 12 new in
  `test/air-style/m685-value-coverage.test.mjs`, incl. resolver-level
  var()+hsl, calc(var()) width, var()/calc() transform, filter var/calc,
  backdrop calc slot, gradient/border shorthand, invalid-hsl inheritance,
  and a 500-iteration repetition check).
- Mutation teeth: disabling the hsl dispatch turned 5/12 new tests red
  (exit 1); restored → 12/12 exit 0.
- Adjacent suites: `test/air-canvas-host` + `test/field-mapper` → 263/263 exit 0.
- Hygiene: LF-only in touched files; 0 `node:` imports in `src/air-style/`.

## Explicitly not fixed here (follow-up scopes)

1. Conic paint: needs a conic kind in the frozen gradient record/shader
   (`GRAD_REF` interning at `resolver.mjs` ~2270). Metadata path is complete
   and tested (`m604-gaps.test.mjs:107-176`); rendering belongs to the
   render/field-mapper owner scopes, not air-style.
2. Angle-bearing `calc()` (`calc(45deg)`, `calc(1turn/4)`) for
   `hue-rotate`/transforms: requires an angle unit in `evaluateCalc`
   (shared by lengths); separate scoped change with negative tests.
3. `calc()`/`var()` components inside colors: needs a context-aware color
   entry point; `var()` is already resolved by the resolver cascade before
   `parseColor`, so only calc-in-color remains.
4. Wide-gamut `color()` spaces (`display-p3`, `rec2020`, …): needs a gamut
   policy in the render layer (clamp vs map); `color(srgb …)` now parses.
5. `air-render/batch.mjs` `parseColor` throws on hsl/lab/oklch/hwb/color():
   align it with the new air-style parser in its owner scope.
6. `color-mix()` remains gradient-stop-only (`parseColor` null, pinned by
   `m604-gaps.test.mjs:99`); promoting it into `parseColor` is additive and
   safe but was left out to keep this diff minimal — candidate follow-up.

## Self-review

- Mission mapping: G1–G5, G7–G9 fixed with tests; G6/G10/G11 documented with
  follow-up scopes above; report + directed tests + scoped commit complete.
- Edge matrix covered: comma/space/slash, alpha forms, negative/turn/rad
  hues, `none` components, gray hwb, white/black lab+oklab anchors, red
  anchors in all spaces, malformed inputs returning null, invalid-hsl
  inheritance, calc negatives and wrong-unit rejections.
- Anti-quadratic: all new parsers are single-pass over their token; the
  1200-node linear test in `m604` still passes; repetition probe added.
- Backward compat: every newly accepted form previously returned null;
  signatures unchanged (`parseColor`, `parseFilterList`, `parseTransform`
  shapes identical); the one pinned-null assertion was updated deliberately.
- Header/JSDoc: `parseColor`, `parseFilterList`, `parseTransform` docs
  updated to state the new accepted forms and their limits.
