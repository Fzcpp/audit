# M770 — Air style follow-ups after color-mix and clip-path (M739)

Base: snapshot `1e3ff38a` on `tower-base-20261224` (`70e98261`); M739 landed as
`c09b79a8` + `52b7ac40`. Method: read M739 tests + `values.mjs` color-mix/clip-path
paths, probed candidate forms with pure Node before/after probes; no browser.
All verdicts are 【代码实证】unless marked otherwise.

## Mission task mapping

| Task | Result |
|---|---|
| Implement/fix concrete in-scope gaps with focused tests | 3 fixes in `audit/src/air-style/values.mjs` + 4 focused tests in `test/air-style/m770-color-mix-clip-followups.test.mjs` (below) |
| Run directed module tests and write brief report in scope | air-style 377/377, smoke 6/6, air-assembly 273/273 exit 0; this report |

Round-2 fixes (review r1 P2 ×3, commit on top of `88680f20`): bare-`center`
pairing in 3-value clip positions, percentage-dimension check for
color-mix math percentages, uppercase-exponent percent literals — see
"Round-2 (P2 fixes)" below.

## Fixes landed (all inside `audit/src/air-style/**`)

1. **color-mix percentage accepts math percentages** — `parseColorMix` side
   percentages previously required a literal `<number>%` token
   (`isNumberToken`, which also lacked exponent notation), so
   `color-mix(in srgb, red calc(30%), blue)`, `calc(15% * 2)`,
   `clamp(10%, 30%, 90%)`, `min(...)` and `3e1%` all returned null in every
   color context (color/background/border/shadow/filter/gradient stop).
   New `parseColorMixPercentToken`: literal percentages via the
   exponent-aware numeric grammar already used by hsl/lab percent parsing,
   and `calc()/clamp()/min()/max()` evaluated with `percentBase: 100`
   requiring a `px` (length) result — a bare-number result (`calc(30)`) is a
   `<number>`, not a `<percentage>`, and stays null; negatives stay null.
   Round-2 tightens this further (P2-2/P2-3 below): only percentage-dimensioned
   math is accepted, and uppercase-exponent literals work like hsl.
   `var()` inside the math still resolves upstream in the cascade (resolver
   `resolveVars` runs before `parseColor`), and direct `parseColor` calls
   with `var()` stay null as before.
2. **clip-path `<position>` accepts 3/4-value edge-offset forms** —
   `parseClipPosition` previously accepted only 1–2 tokens, so valid CSS
   positions (`circle(20px at right 10px bottom 20px)`, `at left 10px top`,
   `at top 10% left`) returned null and the whole declaration was dropped.
   Extended positions now parse to `{ type: 'offset', keyword, offset }`
   items (either pair order; `center` takes no offset; duplicate axes and
   trailing bare edges stay null), and `resolveClipPath` resolves them
   against the offset axis (`right/bottom` subtract from the axis size,
   offset percentages use that axis base). Legacy 1–2 token shapes are
   unchanged. Note: `air-assembly` has its own clip resolver
   (`clip-path.mjs`, out of scope) which fails closed to null on the new
   item type — safe, but consuming offset positions there is a follow-up.
3. **`inset() round` without `/` resolves vertical radii** — (round-1; round-2
   P2 fixes appended below)
   `resolveClipPath` returned `round.vertical: null` for the single-radius
   form, leaving consumers to guess (copying horizontal px is wrong for
   percentages: `inset(0 round 10%)` on 200×100 is horizontal 20 / vertical
   10). The resolved shape now always carries both axes: single-list
   vertical radii reuse the same length items resolved against the height
   axis, and corner-overlap scaling applies to both. The symbolic
   `parseClipPath` shape is unchanged (`vertical: null` still pinned by
   `box-extras.test.mjs`), and explicit slash forms resolve identically.

## Investigated and deliberately not changed

- `ellipse(closest-corner ...)` acceptance: an early probe suggested CSS
  Shapes restricts ellipse radii to side keywords, but the existing
  regression suite (`m539-review-regressions.test.mjs` P2-4) deliberately
  pins corner-keyword acceptance for both circle and ellipse. Changing it
  would contradict a recorded ruling for no game-visible gain; reverted
  before commit, no test kept. Whether corner radii on ellipse are
  spec-valid is left as 【未证实待验】against the pinned suite ruling.
- `relative color` syntax (`rgb(from red ...)`), `color(display-p3 ...)`,
  and `calc()` inside rgb/hsl channels: still null by design (M685 G10/G5
  follow-ups; need context-aware color entry / gamut policy, out of scope).

## Round-2 (review r1 P2 fixes, on top of `88680f20`)

- **P2-1 — bare `center` as the free axis in 3-value positions**:
  `parseClipPosition` previously assigned the first `center` unconditionally
  to x, so `circle(20px at center left 10px)` collided and returned null.
  A bare `center` is now deferred until both edge items are assigned, then
  fills whichever axis is still free (`center left 10px` → x from the pair,
  y center; `center top 10px` → x center, y from the pair; `center center`
  → both center). Two bare centers plus an edge, or a center plus a full
  x/y pair, still return null. Probed: (10, 50) / (100, 10) / (100, 50)
  on a 200×100 box.
- **P2-2 — percentage-dimension check for color-mix math**: `evaluateCalc`
  maps every unit onto kind `len`, so `calc(30px)`, `calc(1em)` and mixed
  `calc(30% + 5px)` were accepted as percentages. New
  `hasOnlyPercentageMathTerms` gate requires every numeric term to be `%`
  or unitless with at least one `%` term before evaluation; pure-length and
  mixed results now return null. Genuine percentage math (`calc(30%)`,
  `calc(15% * 2)`, clamp/min of percentages) is unchanged.
- **P2-3 — uppercase exponent literals**: `NUMERIC_TOKEN_RE` now carries
  the `i` flag, matching the hsl percent path: `3E+1%` → 30%, `1E2%` → full
  mix. Lowercase behavior is unchanged.
- Regression assertions added to the existing 4 focused tests (no new files):
  px-typed/mixed rejections, uppercase-exponent acceptance, bare-center
  pairings and their null guards. Directed suite re-run below.

## Verification (real exit codes)

- New focused tests: `node --test test/air-style/m770-color-mix-clip-followups.test.mjs`
  → 4/4 pass exit 0 (color-mix math percentages + rejections, 3/4-value
  positions + malformed forms, inset round vertical resolution).
- Directed suite: `node --test "test/air-style/*.test.mjs"` → **377/377 pass
  exit 0** (373 baseline + 4 new). One intermediate run failed 1 test: the
  ellipse corner-keyword probe above contradicted the pinned P2-4 ruling;
  the change was reverted and the suite is green.
- `node --test test/smoke.test.mjs` → 6/6 exit 0.
- Adjacent consumer: `node --test test/air-assembly/*.test.mjs` → 273/273
  exit 0 (assembly clip resolution unaffected; new offset items fail safe).
- Hygiene: LF-only; 0 `node:` imports added in `src/air-style/`.
- Round-2 re-run (on the P2-fix commit): air-style 377/377, smoke 6/6,
  air-assembly 273/273, all exit 0 (same counts — assertions were added
  inside the existing 4 tests).

## Follow-ups (out of scope, for findings/owners)

- `air-assembly/clip-path.mjs`: consume `{ type: 'offset' }` position items
  (currently fail-closed null) and mirror the single-list vertical-radius
  resolution if its consumers need resolved px vertical radii.
- `calc()` components inside colors (M685 G10) and wide-gamut `color()`
  spaces (M685 G5): unchanged, need a context-aware color entry point.
