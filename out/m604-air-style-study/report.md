# M604 — air-style color & transform gap study (G2/G4/G6)

Scope: `audit/src/air-style/**`, `audit/test/air-style/**`, this report.
Method: code read of resolver/values + consumers (air-input, air-contracts,
air-render, air-runtime, air-assembly) read-only, plus Node probes on base
behavior. No M578 report file exists under `audit/out/` in this worktree
(grep for `578` empty); the surviving M578 artifact is
`test/air-style/m578-font-style-transform.test.mjs`, which pins the pre-M604
transform contract (rotateX/translate3d/matrix3d/perspective all null).

## Headline

All three gaps confirmed. Localized, backward-compatible fixes were
feasible in scope for the parsing/metadata layer of each gap; the true 3D
rendering, shader, and keyframe-consumption layers need follow-up missions
outside this scope (listed below).

## G2 — @keyframes capture prerequisites

| # | Gap | Evidence | Sev | Fixable in scope |
|---|-----|----------|-----|------------------|
| G2a | `parseKeyframes` missing; `@keyframes` CSS text cannot be captured | probes: `typeof parseKeyframes === 'undefined'`; css-text skips at-rules (`air-assembly/css-text.mjs` @-branch, skippedRules++) | Med | Yes — added |
| G2b | No resolver registry to hold captured frames | `side-records.mjs:48-49` honest-gap note: animation delivers verbatim string only | Med | Yes — added |
| G2c | Animation runtime never consumes keyframes | `render-plan.mjs` carries `animation` string only; no timeline consumer in scope | Med structs | No — follow-up |

Fixes: `values.mjs` `parseKeyframes(text)` parses one or more
`@keyframes <name> { sel { decls } }` blocks (vendor prefixes ok) into
`[{ name, frames: [{ offset, declarations }] }]` with kebab-case string
declarations, `from`/`to`/percent offsets, duplicate offsets kept in order,
comments stripped; malformed input returns null.
`StyleResolver.setKeyframes(blocks)` accepts structured blocks or CSS text
(each invalid entry skipped, later same-name block wins, empty clears) and
`getKeyframes(name)` reads frames case-insensitively, null when absent or
malformed. Existing `animation`/`transition` verbatim strings unchanged.

## G4 — true 3D transforms & transform-origin matrix

| # | Gap | Evidence | Sev | Fixable in scope |
|---|-----|----------|-----|------------------|
| G4a | `parseTransformOrigin` missing in air-style; resolver never surfaces origin | exports probe undefined; BoxExtras had no origin field; contract reserves the slot (`side-records.mjs`, `TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD`) | Med | Yes — added |
| G4b | 3D functions all-null, incl. exactly representable projections | `parseTransform` probes: rotateX(0)/translate3d/scale3d/rotate3d-Z/matrix3d-plane all null pre-fix | Med | Yes — added |
| G4c | Function-name scan rejects digits (`translate3d`, `matrix3d`) | `/^([a-zA-Z]+)\(/` in `parseTransform` | Low | Yes — fixed |
| G4d | Non-representable 3D (rotateX(45deg), perspective, full matrix3d) | frozen 80-word record + 6-float matrix slot; shader path is 2D | High structs | No — follow-up |

Fixes: `parseTransformOrigin(text)` returns normalized `{ x, y, z }`
verbatim tokens (keywords to %; lone-axis centering; z only as a length;
angle/unknown/conflicting tokens null). `transformOrigin` joins
`BOX_EXTRAS_PROPS` in the cascade (validator wired; `inherit` copies the
parent record, `initial`/`unset` reset) and appears in BoxExtras only when
effective, so absent-origin output is byte-identical. `parseTransform`
accepts exact 2D projections: rotateX/rotateY/rotate3d at full turns,
rotate3d about Z, translate3d/scale3d by x/y, matrix3d (column-major) with
vanishing off-plane terms and bottom row `[0,0,0,1]`; `perspective()` and
all true-3D values stay null.

## G6 — conic-gradient / calc stops / color-mix parsing

| # | Gap | Evidence | Sev | Fixable in scope |
|---|-----|----------|-----|------------------|
| G6a | `conic-gradient` unparsed (regex + layer gate linear/radial only) | probes: `parseGradient('conic-gradient(...)') === null`; `expandShorthand('background', conic)` null | Med | Yes — added |
| G6b | `calc()`/`min()`/`max()`/`clamp()` stops rejected | probe null; `checkMathExpression` (zero-base syntax check) existed but unused here | Med | Yes — added |
| G6c | `color-mix()` stops rejected; `parseColor` null | probe null; tokenizers already keep nested fns intact | Med | Yes — added (stops only) |
| G6d | Conic/calcc stops have no render path | GRAD_REF slot + shader `sampleGradientPremul(t)` are linear-1D only; runtime `normalizeGradient` coerces unknown kinds to linear | Med structs | No — follow-up |

Fixes: `parseGradient` accepts conic (incl. `repeating-`): returns
`{ type: 'conic', angle, descriptor, stops }` where `angle` is the `from`
angle in degrees, `descriptor` is the `at ...` text, and angle stops
normalize to 0..1 fractions. Calc-family stops keep `position: null` plus
`length: { value: 0, unit: 'calc', expression }` (same convention as
lengths) after a `checkMathExpression` syntax check. `color-mix(in srgb,
...)` resolves in sRGB inside gradient stops only (`parseColor` unchanged,
still null for color-mix). Resolver keeps length/calc stops and every conic
gradient out of `GRAD_REF` (metadata in `backgroundLayers` side table).

Explicitly untouched: lenient `parseFloat` channel parsing in `parseColor`
(`rgb(12abc,...)` accepted) — pinned behavior, drive-by tightening deferred.

## Verification

- `node --test test/air-style/*.test.mjs` from `audit/`: **294/294 pass,
  exit 0** (282 baseline + 12 new in `m604-gaps.test.mjs`). One M578
  assertion updated: `translate3d` now projects (see G4b).
- `test/air-render/*.test.mjs`: 96/96 pass. `test/air-contracts/*.test.mjs`:
  58/59; the single failure (`boxExtras.fontStyle is not a declared field`,
  strict mode) reproduces on unmodified base (stash-checked) — pre-existing,
  out of scope.
- Mutation teeth: removing the conic GRAD_REF guard turns the resolver test
  red (exit 1); removing `conic` from the gradient regex turns 3 tests red.
- Byte-identity probes: plain linear/radial/CRT gradients, lenient rgb,
  and 2D transforms serialize identically to base outputs.

## Follow-up scopes proposed

1. **Keyframes consumption** (air-runtime / air-animation): timeline engine
   reading `getKeyframes` + verbatim `animation`; decide structured
   animation record bridging (`ANIMATION_DEFAULT` exists in contracts).
2. **Conic render kind** (air-render / air-runtime): shader kind + runtime
   `normalizeGradient` conic branch; GRAD_REF slot reuse decision.
3. **calc-stop resolution** (air-style resolver): evaluate calc stop
   expressions against viewport/font context into fractional positions.
4. **True 3D** (contracts + kernel): matrix16 record/side table and
   perspective handling; stride-80 ABI implications.
5. **Contract slot** (air-contracts): add `fontStyle`/`transformOrigin` to
   `BOX_EXTRAS_FIELDS` so strict validation passes (pre-existing failure).
