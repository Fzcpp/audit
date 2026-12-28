# M631 — Air compiler remaining M597 gaps: residual audit + localized fixes

Scope: `tools/air-compiler/` (producer), `test/air-compiler/`. Method: read M597
report (`out/m597-air-compiler-study/report.md`), read current sources, then
probed every area named in the mission with throwaway Node scripts. Baseline
before fixes: 86/86 air-compiler tests pass (exit 0).

## Headline: most M597 gaps were already fixed by M597 itself

M597 (already merged at HEAD) implemented: `:is/:where/:has`, nth-of-type +
`of S`, `:lang/:dir`, identifier escapes, namespaces, MQ4 range media,
`@supports`/`@container` condition threading in `css-extract.mjs`,
oklch/oklab/lab/lch/color(srgb) conversion, and modern length units.
All verified working by probe (e.g. `svg|a`, `:is(div > .a, #b)`,
`li:nth-child(2n of .x)`, `(600px <= width <= 900px)`, `oklch(0.5 0 0)`).
The items below are residual bugs found by probing edges M597 did not cover.

## Confirmed residual gaps and fixes (all in `selector-compile.mjs`)

| # | Gap (evidence) | Severity | Fix |
|---|----------------|----------|-----|
| R1 | Percent color channels scaled 100x too small: `parseOkLabChannel` percentScale is `pct/100*scale`, but oklab a/b and oklch chroma passed `0.004` (should be `0.4` for 100%=0.4), Lab a/b passed `1.25` (100% = 125), LCH chroma `1.5` (100% = 150). Probe: `oklab(50% 10% -10%)` came out gray (99,99,99). | H (wrong color) | Scales corrected to 0.4 / 125 / 150 with comments; numeric forms unchanged. |
| R2 | Descending MQ4 chains rejected: `(900px >= width >= 600px)` -> unsupported, because the chained-bound helper only knew the ascending case. | M (rule dropped fail-closed) | Left-bound kind now derives from the flipped operator both ways; same-direction chains still unsupported. |
| R3 | Escape-first identifiers rejected: `.\:`, `.\&a`, `.\000026a`, `.-\31 a` threw `expected class name`, although CSS Syntax says an escape always starts a valid identifier. Lone `-` (raw `.-` or escaped `.\-`) correctly still fails. | M (rule dropped) | Removed the decoded-code-point start/leading-dash guards; newline-terminating escapes and lone `-` still rejected; serializer round-trips (`.\&a`, `.-\31 a`). |
| R4 | Container units missing: `10cqw`/`10cqh`/`10cqmin` -> `other`. | L (degraded) | Added `cqw/cqh/cqi/cqb/cqmin/cqmax` to `LENGTH_RE`; values preserved with unit like other modern units. |
| R5 | `none` color channels unsupported: `rgb(none 0 0)`, `oklch(0.5 0 none)`, `lab(50% none 0)` -> `other`. | L (degraded) | `none` -> 0 in channel/hue/percent/oklab/lab/lch/color(srgb) channels; alpha `none` deliberately stays `other` (missing-alpha rules are ambiguous; fail-closed, documented). |

## Checked and deliberately not changed (not localized / out of scope)

- `:not()` combinator/complex arguments and nested functional pseudos: modern
  Selectors 4 allows complex selectors in `:not()`, but supporting them changes
  the AST shape (`simple-selector-list` of compounds) and specificity/matching
  contract — a design change, not a localized fix. Currently fails closed.
- `:nth-*` specificity with `of S`: spec (Selectors 4) gives the pseudo-class
  weight plus the most specific complex selector in `S`; current code counts
  only the pseudo-class (e.g. `2n of #x` -> [0,1,1]). This is pinned by an
  existing M597 test and the brief methodology says when in-tree evidence
  conflicts with the brief, the brief wins only for the task goal, not for a
  spec reading I could not verify against a browser in this no-Chrome scope.
  Recorded as follow-up F1 below rather than silently flipping pinned tests.
- `color-mix()`, relative colors (`oklch(from ...)`), `color(display-p3 ...)`,
  scientific-notation lengths (`1e2px`): not localized (need mixing context /
  origin color / wider gamut), stay `other` with raw preserved.
- Media: non-px operands (`37.5em`), `not`, comma-OR with differing bounds,
  `calc()` in media: bounds model has px-only fields; extractor already fails
  closed (drops with `unsupportedMediaDetails`) instead of applying wrongly.
  Folding em needs a font-size context the compiler lacks.
- `calc()/var()/min()/clamp()` declarations: by design `other` at compile
  time; runtime air-style evaluator owns them (M597 decision, unchanged).
- Runtime matching (`src/air-style/selector.mjs` nth parser at line ~216 has
  no `of S`, no `:is/:has` etc.): out of scope (air-style mission). Compiler
  emits canonical keys; `rule-adapter.mjs` already skips runtime-unsupported
  selectors instead of throwing.
- `:lang(*)` wildcard: rejected by ident reader; niche, left as-is.

## Verification

- New `test/air-compiler/m631-residual-gaps.test.mjs` (5 tests): escape-first
  idents incl. serialize round-trip, descending MQ4 chains, percent-scale
  oracles (percent form deep-equals numeric form), `none` matrix, container
  units. Mutation teeth: the descending-chain test failed before the bound
  fix and passes after; percent tests fail if scales revert.
- Full directed suite: `node --test test/air-compiler/*.test.mjs` ->
  91 pass / 0 fail, exit 0 (86 pre-existing + 5 new).
- Hygiene: `selector-compile.mjs` keeps zero `node:` imports; new test file
  uses `node:test`/`node:assert` only (tests may import node builtins).

## Follow-ups for separate missions

- F1: `:nth-*` `of S` specificity (add max-of-S) in compiler + runtime, with
  browser-verified expectations.
- F2: `:not()` complex-selector arguments (AST + specificity + matcher).
- F3: Runtime `air-style` matching/evaluation for compiler-emitted forms
  (`:is/:has/:nth-of/of-S`, namespaces, supports/container conditions).
- F4: Media em/rem operands and comma-OR union representation.
