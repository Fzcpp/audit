# M831 — Field-mapper follow-ups wave20 (calc surfaces)

Context: M802 (`audit/out/m802-field-mapper/report.md` round 2) closed the
per-term calc base gate and color-mix/gradient/box-shadow calc paths, and
listed as follow-up 2 the numeric surfaces that still threw on calc():
`opacity: calc(50%)` had "no air-style parseOpacity oracle", plus
transform/quad surfaces out of that mission's focused scope. Probing
air-style this wave found the oracle M802 missed, in
`src/air-style/resolver.mjs` (not `values.mjs`):
`parseNumberOrPercent` evaluates `calc()/clamp()/min()/max()` for opacity
and accepts only a `'number'`-kind result, `parseScaleFactor` does the
same for transform scale (plus bare percentages), `resolveLineHeight`
accepts number-kind (scales by font size) and length-kind calc results,
and flex-grow/flex-shrink calc() evaluates there too. Scope:
`audit/src/field-mapper/**` + `audit/test/field-mapper/**` only.

## Fixes (【代码实证】)

1. **`parseOpacity` calc()** (`values.mjs`). Number-kind math evaluates
   and clamps like the bare path (`calc(1 / 2)` → 0.5, `clamp(...)`,
   var()-inside-calc, caller `resolveCalc`). Percentage/length math
   rejects through the M802 per-term gate: `calc(50%)` without a base
   names `ctx.percentBasePx`; with a base it rejects as non-numeric,
   matching air-style's null (`res.unit !== 'number'`).
2. **border-radius calc() `%` base** (`vec-layout.mjs`
   `parseCornerRadiiPairs`). A math token mixing `%` with px terms now
   resolves against the axis box size (X → width, Y → height), exactly
   like a bare `N%` token; before it threw `ctx.percentBasePx` even
   with `boxWidthPx`/`boxHeightPx` supplied. Negative results throw.
3. **flex-grow / flex-shrink / order calc()** (`vec-layout.mjs`). The
   var/calc branch of `layoutKeywordTransform` evaluates number-kind
   math for these three unitless properties (air-style resolver parity);
   length results (`calc(2px)`, `calc(50%)` with a base) reject. All
   other layout props keep the length path untouched.
4. **line-height calc()** (`vec-layout.mjs` font-length descriptor).
   Number-kind scales by `ctx.fontSizePx` (default 16, same as the
   bare-number path); length-kind is absolute with `%` against
   `percentBasePx` (defaulting to the font size, mirroring air-style's
   `percentBase: fontSize`). em/rem/vw/vh terms without their base throw
   the named ctx error; negative number-kind floors at 0.
5. **transform numeric args** (`vec-layout.mjs` `parseTransformMatrix` /
   `independentTransformMatrix`). `scale()/scaleX()/scaleY()/scale3d()/
   scaleZ()/matrix()` accept calc() numbers via a shared
   `mathNumberValue`, bare percentage scale factors (`scale(150%)`), and
   percentage-dimensioned scale math (`scale(calc(50% * 3))` → 1.5,
   evaluated at percentBase 100 then divided, per air-style
   `parseScaleFactor`). `rotate()` / independent `rotate` accept angle
   math (`calc(45deg * 2)`, `calc(1turn / 4)`): angle literals are
   rewritten to unitless degrees and evaluated; a calc() with no angle
   literal (`calc(90)`) or a length term (`calc(90deg + 10px)`) rejects.
   `hasOnlyPercentageMathTerms` is now exported (index re-export) for
   the scale guard. The transform text is no longer lowercased before
   function scanning, so var() case is preserved; bare forms regress.

Probed and deliberately left as-is: gradient angle `calc(90deg)`
(rejects in both parsers, M802-pinned), z-index calc (air-style resolver
branch is integer-regex only), font-weight calc (air-style
`resolveFontWeight` has no calc branch), bare-number calc on length
surfaces (`calc(30)` translate/column-width still throw via
`parseLengthPx`), mixed `% + number` scale math (`calc(150% + 0.5)`
rejects as non-numeric).

## Verification (Node v24.15.0, this worktree)

- `node --test test/field-mapper/*.test.mjs` — **86/86 pass, exit 0**
  (79 before + 7 new `m831-calc-surfaces.test.mjs` tests).
- Neighbours sharing the oracle/consumers:
  `test/air-style/m739-color-mix-clip-path.test.mjs` +
  `test/air-style/m770-color-mix-clip-followups.test.mjs` +
  `test/air-render/m700-color-and-text-shadow.test.mjs` +
  `test/transition/*.test.mjs` + `test/browser-adapter/*.test.mjs` —
  **124/124 pass**; `test/air-render/*.test.mjs` — **205/205 pass**.

## Follow-ups (out of scope, for tower to route)

1. air-render `batch.mjs` `parseColor` still has no `color-mix()` branch
   (M749 follow-up 2 / M778 follow-up 1 / M802 follow-up 1, unchanged).
2. `box-shadow` paint consumption (shadow sub-instances / param rows)
   remains the render-plan/air-render side; here only the parse contract
   changed (M802 follow-up 3, unchanged).

No Chrome/browser run (pure Node parse contracts, matching
M725/M739/M749/M770/M778/M802 evidence layer); no performance claim.

## Round-2 fix (review rev-m831-r1, P2-1)

`parseTransformMatrix` (src/field-mapper/vec-layout.mjs) now enforces
single-argument arity on the M831-newly-introduced scaleX/scaleY/scaleZ
and rotate arms (throwing `RangeError: transform: <fn>() expects 1 arg`)
and, per the reviewer's optional note, on translateX/translateY in the
same parser. Previously extra args were silently dropped
(`scaleX(2,3)`, `rotate(90deg, 99)`) and `scaleZ()` with no argument
silently became identity. Pinned by a new test in
test/field-mapper/m831-calc-surfaces.test.mjs (malformed forms throw;
single-arg forms unchanged; end-to-end compileStyleDelta throws).
Verification: `test/field-mapper/*.test.mjs` 87/87 pass; neighbours
(air-style m739+m770, air-render m700, transition, browser-adapter)
126/126 pass; `test/air-render/*.test.mjs` 205/205 pass — all exit 0.
