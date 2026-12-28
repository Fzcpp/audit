# M833 — Air contracts follow-ups wave20

Method: read M804 (shallow BoxExtras value validators) and M775
(resolvedClipPath/clipBox declarations + clip validators) reports, sources
and tests; probed real producer outputs in pure Node (resolver
`parseTransformOrigin`/`getBoxExtras`, air-runtime
`normalizeTransformOriginRecord`/`normalizeBoxExtras`, assembly
`resolveClipPathForBox`/`attachResolvedClipPath`). Baseline before edits:
`node --test test/air-contracts/*.test.mjs` (6 files) → 86/86 pass. No Chrome
run; pixel / wx outcomes are 【未证实待验】.

## Gaps found and fixed

### G1 — token-form `transformOrigin` axes were value-unchecked (air-contracts)

`validateBoxExtrasTransformOriginInner` accepted any non-empty string for
x/y (and any string for z). Probed pre-fix, strict validation accepted all
of: `{x:'bogus',y:'junk',z:'nope'}`, `{x:'10deg',y:'20px'}`,
`{x:'calc(garbage)',y:'50%'}`, `{x:'calc(100%-10px)',y:'50%'}`,
`{x:'50%',y:'50%',z:'center'}`, `{x:'top',y:'left'}` — shapes no producer
channel emits. The two real channels were probed end to end:

- resolver `parseTransformOrigin` folds keywords to `0%`/`50%`/`100%`,
  keeps length tokens verbatim (incl. case, e.g. `10PX`), and rejects
  calc tokens without spaced `+`/`-` (`hasSpacedCalcOps`);
- air-runtime `normalizeTransformOriginRecord` keeps keyword strings
  verbatim on the string channel (`'left top'` → `{x:'left',y:'top'}`),
  fills a missing axis with `'50%'` on both channels, and passes numeric
  pixels through from objects — but its string splitter does not validate
  tokens, so `'bogus junk'` also reaches a record (consumer falls back).

Fix (`src/air-contracts/side-records.mjs`): token axes now mirror the union
of both channels — length token (number + `px|%|em|rem|vw|vh` or bare `0`,
unit case-insensitive, no exponent part, matching producer
`parseLength` for non-math tokens; or `calc()/clamp()/min()/max()` with the
local interval math checker plus the resolver's spaced-calc-ops rule,
mirrored for length-result expressions only — see the round-2 note below)
or same-axis keyword (x: `left|right|center`, y: `top|bottom|center`,
case-insensitive; center on both axes), no padding. `z` must be a length
token or null. Two axes must be the same form: any string axis routes to
the token branch and the other axis must be a valid token too (mixed
token/pixel rejected, as before). Pixel form still routes to
`validateTransformOriginInner` unchanged; `validateTransformOriginRecord`
stays pixel-only. Bare non-zero number strings (`'10'`) reject, matching
producer `parseLength`.

Round 2 (review rev-m833-r1 F1/F2):

- F1 (pixel+z hybrid): the normalize channel also emits
  `{x:10,y:20,z:'5px'}` / `{x:10,y:20,z:null}` (numeric pixels pass through,
  string/null `z` kept verbatim; `{z:5}` normalizes away to null), which the
  round-1 contract rejected with pixel axes mislabelled as bad tokens. The
  hybrid now validates on a dedicated branch: both pixel axes finite (the
  `validateTransformOriginInner` rule) plus `z` a length token or null, with
  strict closure against `['x','y','z']`; a bad `z` errors at `z` only.
  Token/pixel axis mixes still reject. `validateTransformOriginRecord`
  stays pixel-only (`{x,y}`).
- F2 (unitless calc): the resolver's `checkMathExpressionValid` has no kind
  gate, so `parseTransformOrigin('calc(100) 50%')`, `clamp(1,2,3)` and
  `calc(1 + 2)` reach records verbatim. The contract keeps rejecting them
  (option (a) from the review): bare numbers are invalid CSS
  length-percentages and consumer `resolveOriginAxisPx` falls back to the
  default origin for them. The header, JSDoc and test comments now claim
  parity only up to length-result math tokens, and the unitless forms are
  pinned in the rejection matrix (x/y and `z`, both modes).

### G2 — resolved polygon points / circle+ellipse centers not closed in strict mode (air-contracts)

`validateResolvedClipPoint` never called `checkUnknownFields`, so strict
validation accepted `{type:'polygon',points:[{x:0,y:0,bogus:1},...]}` and
`{type:'circle',center:{x:5,y:5,bogus:1},radius:10}` while the sibling
resolved inset `rect` rejected undeclared fields strictly. Fix: the point
validator takes `strict` and closes point/center shapes against
`['x','y']` in strict mode (symbolic clipPath points/positions already
close the same way); non-strict tolerance unchanged.

## Non-gaps checked (probed, no change)

- Real `parseTransformOrigin` → `getBoxExtras` outputs strict-validate
  across keywords, `%`, lengths, calc/clamp/min (incl. uppercase `CALC(`),
  single-token center fills, and 3-token `z` lengths — all green pre- and
  post-fix (post-fix acceptance matrix pinned in the new test).
- `normalizeTransformOriginRecord` keyword/pixel outputs (string and
  object channels, missing-axis `'50%'` fill) all strict-validate
  post-fix; only its unvalidated split garbage (`'bogus junk'`) rejects,
  which is the intended contract behavior (consumer default fallback).
  (Round 2: the object channel's pixel+z hybrid now validates too — F1.)
- Over-inset resolved rects: `resolveClipPathForBox('inset(60px)')` on a
  100×40 box emits `{x:60,y:60,w:-20,h:-80}` verbatim (offsets unclamped).
  The contract correctly requires only finite rect numbers there — no
  `w/h > 0` rule was added (`clipBox` keeps its `>0` rule as the resolve
  target box). The air-style oracle `resolveClipPath` returns the symbolic
  offset shape (not the assembly rect shape) and is not a
  `resolvedClipPath` producer; no contract change needed for it.
- `textGradient` (M791): deliberately undeclared in `BOX_EXTRAS_FIELDS`;
  `normalizeBoxExtras` omits it (M791-R2) and the M791 test suite pins that
  strict validation still rejects it. Declaring it would undo the R2 fix
  and would require inventing a gradient-record contract for a field no
  producer emits into BoxExtras — left as is.
- `fontStyle` in `normalizeStyle` (raw passthrough, e.g. `'oblique 10deg'`
  and `'bogus'` survive): that is the normalized-style channel, not a
  BoxExtras record; the BoxExtras `fontStyle` contract (resolver
  keywords only) is unaffected. Out of scope to normalize there.
- M804 shallow validators re-probed: `calc(100%-10px)` object-position is
  producer-canonical (checkMathExpression does not require spaced `calc`
  ops there) and stays accepted — intentionally different from the
  transform-origin spaced rule, which mirrors `parseTransformOrigin`.

## Verification (real commands)

- New focused tests `test/air-contracts/m833-origin-clip-strictness.test.mjs`
  (5 tests): resolver acceptance matrix (28 forms incl. real
  `getBoxExtras` parity), normalize-channel acceptance + garbage rejection,
  token rejection matrix (incl. mixed forms, keyword z, wrong axes,
  unspaced calc, hostile getter), strict point/center closure, over-inset
  rect legality.
- Directed: `node --test` over all 7 `test/air-contracts/*.test.mjs` files
  → **91/91 pass / exit 0** (86 baseline + 5 new).
- Consumer check (out of scope, read-only): `test/air-style` +
  `test/air-runtime` + `test/air-assembly` + `test/air-input` +
  `test/air-render` → **1549 tests / 1548 pass / 1 fail / exit 1**; the
  single red is the wall-clock perf guard `M618 G6: perf guard - 1200
  nodes x 3 fragments stay near-linear` (6643ms under parallel load);
  isolated rerun of `test/air-input/m618-gaps.test.mjs` → **9/9 pass /
  exit 0** (guard 2332ms). No consumer regression from the contract change.
- Mutation teeth verified: reverting the axis check to non-empty-string
  turns the M833 suite red (restore → 5/5 green); disabling the
  point/center `checkUnknownFields` turns the closure test red
  (restore → 5/5 green). Round-2 mutation: disabling the pixel+z hybrid
  branch turns the M833 suite red (`{x:10,y:20,z:'5px'}` acceptance fails);
  restore → 5/5 green, directed suite 91/91 exit 0.
- Round-2 verification (2026-12-28, fresh run on the round-2 tip): directed
  suite re-run below; consumer check not re-run (round-1 result stands —
  the round-2 diff only widens acceptance for the pixel+z hybrid and
  documents/keeps the unitless-calc rejection).
- Hygiene: LF-only in touched files; 0 `node:` imports in
  `side-records.mjs` (browser-safe source; the hygiene gate in
  `contracts.test.mjs` passes). Full suite not run (directed-module
  mission).

## Remaining (out of scope)

- M775/M804 follow-ups unchanged: paint consumption details in air-render,
  descendant clip propagation, live-canvas backdrop snapshot field test,
  pixel checks vs Chrome.
- `textGradient` gradient-record contract: only worth adding if a producer
  starts emitting it into BoxExtras (M791-R2 deliberately keeps it out).
- `normalizeTransformOriginRecord` string-split garbage tolerance is a
  runtime-consumer leniency; the contract pins the valid token grammar.
- Cross-field pairing (resolved ⊆ symbolic clip) stays with render-plan
  cleanup, as documented in the side-records header.

## Files changed

- `audit/src/air-contracts/side-records.mjs` — token-axis validators +
  spaced-calc mirror, token-branch routing (any string/z axis), strict
  point/center closure, header/JSDoc notes.
- `audit/test/air-contracts/m833-origin-clip-strictness.test.mjs` (new).
- `audit/out/m833-air-contracts/report.md` (this report).
