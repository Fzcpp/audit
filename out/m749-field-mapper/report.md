# M749 — Field-mapper `color-mix()` and modern-color parity (R1 P0)

Context: M734 R1 (`audit/out/m734-random-dice-audit/report.md`) found
`color-mix(in srgb, …)` resolved only inside air-style gradient stops, so
29 random-dice declarations (menu button borders/hover, die-logo
box-shadow, panel borders) lost their color. M734's fix recommendation
item 1 asks for `color-mix()` in the shared parseColor entry points
(air-style, air-render batch, field-mapper). This mission's scope is the
field-mapper slice only: `audit/src/field-mapper/**` +
`audit/test/field-mapper/**`.

## Change (【代码实证】)

`audit/src/field-mapper/values.mjs`:

- Added `parseColorMix(args, context, label)` and a `color-mix` branch in
  `parseColor`. Accepted form: `color-mix(in srgb|srgb-linear, A [P%],
  B [P%])` (either side may carry its percentage, before or after the
  color). Blend math mirrors air-style `parseColorMix`
  (`src/air-style/values.mjs:1714`): missing percentages default to
  50/50 or the 100% remainder, weights renormalize to their sum, result
  alpha is multiplied by `min(1, sum/100)`, channels are
  premultiplied-alpha unpremultiplied. Operands recurse through
  `parseColor`, so nested `color-mix()`, `var()` operands (resolved via
  `resolveCssVars` with the caller's ctx), `currentColor` (string or
  array ctx), and every modern form (hsl/lab/oklch/hwb/color(srgb)/hex/
  named) work inside a mix.
- Malformed input keeps the field-mapper throwing contract
  (`RangeError`; `Error` for unresolved var/currentColor): unsupported
  interpolation space, missing `in`/comma, != 2 colors, empty side,
  negative or zero-sum percentages, duplicated percentage/color on a
  side, unknown operand color.

## Parity findings (【代码实证】, direct Node probes + tests)

- Before: field-mapper threw `RangeError: unsupported or invalid CSS
  color` for every `color-mix()` form; the remaining modern forms
  (rgb/rgba space+comma, hsl/hsla incl. `none`, hwb, lab/lch,
  oklab/oklch, `color(srgb …)` incl. `none`) already matched air-style
  channel-for-channel (M700 + M725 pinned). No other modern-color gap
  found in scope: `color(display-p3 …)`/`color(srgb-linear …)` reject in
  both parsers; relative `rgb(from …)` and `light-dark()` reject in both.
- After: all 19 oracle cases match air-style's gradient-stop computation
  exactly (eps 1e-9), including the M734 menu colors
  `#2ee6ff 42% / #232a55`, premultiplied-alpha mixes with `rgba()` and
  `transparent`, sums over 100%, and mixed-case input.
- Deliberate divergences from the air-style gradient path (documented in
  the test header): `in srgb-linear` resolves here (air-style gradient
  returns null); nested `color-mix()` resolves here (air-style splits
  stop tokens naively and returns null).

## Verification (this worktree tip, Node v24.15.0)

- `node --test test/field-mapper/m749-color-mix-parity.test.mjs` — 7/7 pass.
- `node --test test/field-mapper/*.test.mjs` — 56/56 pass, exit 0
  (includes M725 parity suite and gradient-params).
- Direct consumers: `test/air-render/m700-color-and-text-shadow.test.mjs`
  + `test/air-style/m734-random-dice-colormix.test.mjs` — 13/14 pass; the
  one failure (`M700 field-mapper parseColor: hsl/lab/oklch family…`,
  asserts `hsl(none none none)` throws) pre-dates this change: M725 made
  field-mapper accept hsl `none` at initial values, and the M700 test's
  divergence note was never updated. Verified pre-existing by stashing
  this change and re-running (same failure, exit 1). The test file is
  outside this mission's scope; filed as a finding for its owner.
- `test/transition/*.test.mjs` and the rest of `test/air-render/*` pass
  (same combined run; only the pre-existing M700 assertion above fails).

## Follow-ups (out of scope, for tower to route)

1. air-style `parseColor` still returns null for `color-mix()` (M734 R1
   P0 primary site; `parseShadowList` drops color-mix shadow layers).
   Sister mission in `audit/src/air-style/**` scope.
2. air-render `batch.mjs` `parseColor` has no `color-mix()` branch
   either (README/m700 parity set). Sister mission in
   `audit/src/air-render/**` scope.
3. `test/air-render/m700-color-and-text-shadow.test.mjs:79` stale
   divergence assertion (see above) — owner `test/air-render/**`.
4. M734 R2 `background-clip:text` channel remains unimplemented
   (separate P1, air-style + render-plan scope).

No Chrome/browser run (pure Node parseColor contract, matching M700/M725
evidence layer); no performance claim.
