# M804 — Air contracts follow-ups wave19 (shallow BoxExtras fields)

Method: read M775 (`fix(air-contracts): declare resolvedClipPath/clipBox +
clip validators`) and M752 (animation/transition list+envelope validators)
reports, sources and tests; probed real producer outputs in pure Node
(resolver `getBoxExtras`, `normalizeBoxExtras`, `parseFilterList`,
`parseFontVariantNumeric`, `parseObjectPosition`). Baseline before edits:
`node --test test/air-contracts/*.test.mjs` → 79/79 pass. No Chrome run;
pixel / wx outcomes are 【未证实待验】.

## Gap found and fixed

### G1 — five shallow BoxExtras fields were value-unchecked (air-contracts)

`objectFit`, `objectPosition`, `filter`, `backdropFilter` and
`fontVariantNumeric` were declared in `BOX_EXTRAS_FIELDS` but
`validateBoxExtrasRecord` never validated their values. The M752/M775
reports explicitly deferred them ("still value-unchecked; deep validation
belongs with their consumers"). Probed pre-fix, strict validation accepted
all of: `{objectFit:'potato'|42|'COVER'|'scaledown'}`,
`{objectPosition:42|'bogus-token here'|'left right'|''}`,
`{filter:'blur(2px)'|[{type:'blur',value:-5}]|[{type:'bogus'}]|[{type:'grayscale',value:7}]}`,
`{backdropFilter:[{type:'blur'}]}`,
`{fontVariantNumeric:'tabular-nums'|['bogus']|[42]|['normal','tabular-nums']|['lining-nums','oldstyle-nums']|[]}`.
The producer can never emit those shapes: the resolver normalizes
object-fit to its keyword set (invalid → `'fill'`), canonicalizes
object-position via `parseObjectPosition` (invalid →
`'50% 50%'`), emits parsed filter chains via `parseFilterList`
(invalid → `[]`), and emits validated font-variant-numeric arrays via
`parseFontVariantNumeric` (invalid → `['normal']`);
`normalizeBoxExtras` further maps invalid object-fit → null, non-array
filter chains → `[]`, and string-only font-variant elements.

Fix (`src/air-contracts/side-records.mjs` + `validate.mjs`): new exported
validators `validateObjectFitRecord`, `validateObjectPositionRecord`,
`validateFilterFunctionRecord`, `validateFilterChainRecord`,
`validateFontVariantNumericRecord` (barrel-reachable via `index.mjs`
export-star, hostile-input safe, never throw), plus frozen keyword tables
`OBJECT_FIT_KEYWORDS` / `FONT_VARIANT_NUMERIC_KEYWORDS`. `validateBoxExtrasInner`
runs them alongside the sibling fields (null/absent passes, matching the
normalize null forms). Value-domain checks are mode-independent (like
fontStyle/backgroundClip); strict additionally closes filter /
drop-shadow entry shapes (unknown entry fields, drop-shadow color
channels — mirroring textStroke.color). Semantics pinned from the
producers: objectFit exact lowercase keywords (render-plan `scaledown`
alias and case/space padding are not BoxExtras output shapes);
objectPosition exactly two canonical components with axis rules
(single-component and vertical-first inputs are pre-normalization and
reject; length tokens keep producer case, math tokens are checked with
the local interval checker, validity only); filter entries
blur/hue-rotate/adjustments with finite values, blur + adjustments
non-negative, clamped types (`grayscale|invert|opacity|sepia`) within
[0,1] as the producer clamps, `url` non-empty, drop-shadow
offsetX/offsetY finite + blur non-negative + full `{r,g,b,a}` color;
fontVariantNumeric unique lowercase keywords, `normal` alone, and the
three conflicting pairs rejected. The self-check required list gains all
five fields with declaration-drop teeth, plus canonical-shape checks for
the new validators and a combined BoxExtras canonical shape.

## Non-gaps checked (probed, no change)

- Real `getBoxExtras` → `normalizeBoxExtras` outputs strict-validate
  across object-fit (valid + invalid-declaration), object-position
  (keywords, swapped axes, calc), filter (adjustments, url, drop-shadow,
  hue-rotate), backdrop blur chains, and font-variant-numeric
  (multi-token, conflict-fallback, uppercase CSS input) — all green
  pre- and post-fix.
- `normalizeStyle`'s whitespace-trim tolerance for font-variant elements
  is a downstream consumer leniency over `cloneExtraValue` passthrough;
  the contract pins the producer output shape (`[' tabular-nums ']`
  rejects), consistent with the fontStyle/backgroundClip precedents.

## Verification (real commands)

- New focused tests `test/air-contracts/m804-shallow-box-extras.test.mjs`
  (7 tests): keyword tables, objectFit/objectPosition/filter/
  fontVariantNumeric acceptance+rejection matrices (incl. real
  `parseFilterList` / `parseObjectPosition` parity and hostile inputs),
  real resolver+normalize strict pin, declaration-drop + injected-validator
  self-check teeth, barrel reachability.
- Directed: `node --test "test/air-contracts/*.test.mjs"` → **86/86 pass /
  exit 0** (79 baseline + 7 new).
- Consumer check (out of scope, read-only): `node --test
  "test/air-style/*.test.mjs" "test/air-runtime/*.test.mjs"
  "test/air-assembly/*.test.mjs"` → **1037/1037 pass / exit 0**.
- Mutation teeth verified: disabling the shallow check call turns the M804
  suite red (restore → 7/7 green); stripping the five declarations from
  the self-check required list turns it red (restore → 7/7 green).
- Round-2 fix (review `rev-m804-r1` P1): `validateObjectPositionInner`'s
  blanket `includes('  ')` guard rejected genuine `parseObjectPosition`
  output with double spaces inside math tokens
  (`calc(100%  -  10px) 50%`, `clamp(1px,  2px, 3px) top`,
  `calc(100% - 10px) calc(50%  +  5px)`), since the producer keeps math
  tokens verbatim while splitting only at depth 0. The guard is now
  depth-aware (`hasDoubleWhitespaceAtDepthZero`): whitespace inside parens
  passes, while pre-normalization depth-0 double-space separators
  (`'left  top'`, padded forms) and the two-component splitter check still
  reject. Parity cases added to both the `parseObjectPosition` acceptance
  matrix and the real resolver end-to-end matrix in
  `m804-shallow-box-extras.test.mjs`. Re-verified:
  `node --test test/air-contracts/*.test.mjs` → **86/86 pass / exit 0**.
- Hygiene: `git diff --check` clean; LF-only; 0 `node:` imports in touched browser-safe sources (hygiene gate in `contracts.test.mjs` passes). Full suite not run (directed-module mission).

## Remaining (out of scope)

- M775 follow-ups unchanged: paint consumption of `resolvedClipPath`
  (tessellation/stencil in air-render), descendant clip propagation,
  live-canvas backdrop snapshot field test, pixel checks vs Chrome.
- `objectPosition` calc-token validity uses the local interval checker
  (mirrors the grid/clip precedent); keyword/length token case handling
  follows the producer verbatim rule.
- Cross-field pairing (e.g. resolved ⊆ symbolic clip) stays with
  render-plan cleanup, as documented in the side-records header.

## Files changed

- `audit/src/air-contracts/side-records.mjs` — keyword tables, five
  shallow validators + exports, BoxExtras wiring, header/JSDoc notes.
- `audit/src/air-contracts/validate.mjs` — required-field list gains the
  five fields; canonical checks for the new validators.
- `audit/test/air-contracts/m804-shallow-box-extras.test.mjs` (new).
- `audit/out/m804-air-contracts/report.md` (this report; probe scratch
  script under the same dir is not committed).
