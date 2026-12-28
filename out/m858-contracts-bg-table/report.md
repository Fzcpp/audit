# M858 — Air contracts side-record table and background fields

Method: read `audit/AGENTS.md`, M819 (typography/shadow BoxExtras
declarations) and M833 (origin/clip strictness) side-records + reports,
M709 table-display contract report (the landed table subset; the M823
survey report itself is not in this tree — `audit/out/` has only
`m709-air-table-contract/` — so the M709 follow-up list §5 "Borders &
spacing / Caption & ordering" is the table design source), and probed
real producer outputs in pure Node. No Chrome run; pixel/wx outcomes
are 【未证实待验】.

## Probe evidence (pre-fix) 【代码实证】

- `StyleResolver` with `tableLayout/borderCollapse/borderSpacing/
  captionSide/emptyCells/backgroundSize/backgroundPosition` declarations
  → `getBoxExtras(node) === null`; with `backgroundImage` →
  `getBackgroundLayers` returns `[{type:'url',url:'a.png'}]`. The resolver
  emits none of the seven through BoxExtras; `expandBackground`
  (values.mjs:1541) drops position/size tokens with the comment
  "repeat / position / size / attachment / box keywords are ignored".
- The real producer of these strings is air-vnode: `style-grammar.mjs`
  registers `borderSpacing` (1–2 non-negative length tokens, no `%`),
  `tableLayout` (`auto|fixed`), `borderCollapse` (`collapse|separate`),
  `emptyCells` (`show|hide`), `captionSide` (`top|bottom`),
  `backgroundSize` (per-layer, `cover|contain` alone) and
  `backgroundPosition` (per-layer 1–4 tokens); `createStyleDeclaration`
  stores author values verbatim (`background-size: cover`,
  `background-position: right 10px bottom 20px`, `border-spacing: 2px 4px`
  all round-trip). `isValidLonghandValue` also passes dynamic values
  (`calc(...)`) through.
- Pre-fix contract: strict validation already accepted any garbage in
  the seven fields (undeclared fields only error under `strict`, and
  then as unknown-field errors, with no value-domain check).

## Gaps found and fixed (air-contracts only)

### G1 — table style side table was undeclared and value-unchecked

Added `TABLE_LAYOUT_KEYWORDS` (`auto|fixed`),
`BORDER_COLLAPSE_KEYWORDS` (`separate|collapse`),
`CAPTION_SIDE_KEYWORDS` (`top|bottom` — the M709/M823 subset; the
field-mapper also knows `left|right|block-start|…`, deliberately not
mirrored), `EMPTY_CELLS_KEYWORDS` (`show|hide`),
`TABLE_STYLE_FIELDS`, `TABLE_STYLE_DEFAULT`
(`auto/separate/0px/top/show`, all strict-valid), and
`validateTableStyleRecord` (strict closes the shape, mirroring
`validateGridStyleRecord`). `borderSpacing` mirrors the grammar:
1–2 non-negative length tokens, no percentage (including inside calc),
no `auto`, bare `0` accepted, calc validity + provably-negative via the
local interval checker.

### G2 — background size/position tokens were undeclared and unchecked

Added `BACKGROUND_SIZE_KEYWORDS` (`auto|cover|contain`),
`BACKGROUND_POSITION_KEYWORDS` (`left|right|top|bottom|center`),
`BACKGROUND_TOKEN_FIELDS`, `validateBackgroundSizeRecord` and
`validateBackgroundPositionRecord`. Size: per-layer 1 token
(keyword canonical lowercase, or length/percent/calc) or 2
`auto`/length tokens; `cover`/`contain` never combine or lowercase-fold
(`COVER` rejects — canonical records are lowercase; the vnode store
keeps author case, so mixed-case author strings validate at the vnode
grammar layer, not as BoxExtras records). Position: per-layer 1–4
keyword/length-percent tokens (covers the CSS 4-value edge+offset
form `right 10px bottom 20px`). Both split on top-level commas with
paren/quote awareness, reuse `splitObjectPositionTokens` and the
existing object-position length-token grammar, and cap value length /
layer count (8192 / 4096) with hostile-input fail-closed behavior
(throwing getters → structured errors, never throws).

### Wiring

- `BOX_EXTRAS_FIELDS` appends the seven fields (additive; existing
  order preserved) and `validateBoxExtrasInner` checks them in both
  modes (null/absent = undeclared, matching the M804/M819 pattern);
  `normalizeBoxExtras` currently drops all seven — pinned by test.
- `validateSideRecordContracts` requires the seven declarations and
  adds canonical self-checks for the table/background shape and the
  three new validators, with injected-validator mutation teeth.

## Non-gaps checked (probed, no change)

- Real resolver records: table/background declarations resolve to
  `getBoxExtras === null` and the `backgroundLayers` side channel;
  strict validation of those real outputs stays green (pinned).
- `backgroundLayers` layer validation (M724) unchanged; conic metadata
  still validates as metadata.
- `parseObjectPosition` rejects 3–4 token forms (it is the 1–2 token
  object-position grammar) — background-position's 4-value form is
  validated by the new token list, not by that parser, matching the
  vnode grammar.
- Out-of-scope consumers (air-layout `layoutTable`, air-style resolver
  emission, air-runtime `normalizeBoxExtras` retention) deliberately
  untouched: the mission scope is `air-contracts` only. Fielding the
  seven through `getBoxExtras`/`normalizeBoxExtras` is the follow-up
  that makes the contract load-bearing for layout; until then the
  contract validates the author-stored strings at the declared slots.

## Verification (real commands)

- New focused tests `test/air-contracts/m858-table-background-side-records.test.mjs`
  (10 tests): keyword tables/defaults, BOX_EXTRAS_FIELDS declaration,
  table keyword matrices, borderSpacing matrix, backgroundSize matrix,
  backgroundPosition matrix, tableStyle record closure + hostile shapes,
  CSSStyleDeclaration producer parity, resolver/normalizer channel
  parity, mutation teeth.
- Directed: `node --test test/air-contracts/*.test.mjs` → 110/110 pass
  (100 pre-existing + 10 new), exit 0.
- Consumer check: `node --test test/air-style/*.test.mjs
  test/air-runtime/*.test.mjs` → 800/800 pass, exit 0.
- Mutation teeth: canonical checks + declaration requirements in
  `validateSideRecordContracts` turn red when a field or validator is
  dropped (pinned in the new test via overrides/injection).
- Hygiene: LF-only in touched files; 0 `node:` imports in
  `side-records.mjs`/`validate.mjs`. Full suite not run
  (directed-module mission).

## Remaining (out of scope)

- Resolver emission of the seven fields through `getBoxExtras`
  (air-style) and retention in `normalizeBoxExtras` (air-runtime), then
  `layoutTable` consumption (air-layout) with border-collapse/separate
  geometry and caption placement per the M709/M823 design.
- `captionSide` logical values (`block-start`, `inline-start`, …) and
  `border-spacing` percentage/calc-with-% forms if the producer grammar
  widens; the contract mirrors the current vnode grammar.
- `backgroundPositionX/Y` as separate BoxExtras slots (the combined
  `backgroundPosition` slot covers the token list; X/Y single-axis
  values validate under the same token grammar).

## Files changed

- `audit/src/air-contracts/side-records.mjs` — keyword tables, defaults,
  table/background validators, BoxExtras wiring, header notes.
- `audit/src/air-contracts/validate.mjs` — required declarations +
  canonical self-checks + validator registry.
- `audit/test/air-contracts/m858-table-background-side-records.test.mjs` (new).
- `audit/out/m858-contracts-bg-table/report.md` (this report).
