# M605 air-layout blockification / baseline / abs-static / intrinsic study

Scope read (read-only): `audit/src/air-layout/{index,engine,js-layout}.mjs`
(4,216 lines) + `audit/test/air-layout/*` (346 tests) + M579 report
`audit/out/m579-air-layout-study/report.md`. Evidence: Node probes
`probe.mjs`/`probe2.mjs` in this dir (temp, removed before commit), directed
suites before/after each fix. No browser/cargo run. Baseline: 346/346 exit 0.

## Verdict per deferred item

| Item (M579 wording) | Finding | Sev | Fix in M605 |
|---|---|---|---|
| Blockification of `display:inline` in flex/grid/abs (full) | Already complete since M579 R1/R2: intrinsic `blockified` flag + placement honor width/min/max/height/min-height/padding in flex row/col, grid, abs (B1-B10, B-extra* probes all correct). Remaining edges: `display:contents` has no engine support at all (treated as inline-level box, no flattening) — engine-level, not blockification. | low (contents: medium) | No code (contents deferred, see below) |
| `inline-block` baseline alignment | No `vertical-align` slot exists in the frozen 80-word StyleRecord (`style-contract.mjs:126-207`); engine top-aligns every line item (`layoutInlineRun` js-layout.mjs:1592). No baseline/ascent data in `measureTextRun` contract either. Flex/grid `baseline` → flex-start/start is documented (js-layout.mjs:120,2416). | medium | No code — needs side-table contract + measurer baseline output (out of scope) |
| Abs-pos static position | Confirmed wrong in every context (A1-A8 probes): with an auto inset the box lands at the containing block's padding-box origin + margin, ignoring flow position. `layoutElement` js-layout.mjs:3532-3537; registration carries no static position (js-layout.mjs:1550-1566). | medium | Fixed (block flow) |
| Remaining intrinsic sizing gaps | Three confirmed: (I-a) cyclic % `min/max-width` resolve against the outer CB during intrinsic sizing; (I-b) text min-content = full measured width (no soft-wrap opportunities); (I-c) flex `min-width:auto` ignored (items shrink below content). | medium | I-a + I-b fixed; I-c deferred (see below) |

## Fixed in M605 (localized, additive)

| # | Gap | Before -> after | Fix location (`js-layout.mjs`) |
|---|---|---|---|
| G1 | Cyclic % min/max-width in intrinsic sizing: child `min-width:50%` inside shrink-to-fit inline-block sized 400 at CB 800 (probe I6d); `max-width:10%` clamped content 100 to 8 (I6b/I6c). CSS Sizing §5.2: cyclic % min-width acts as 0, % max-width as none, during intrinsic sizing. Placement against a definite CB unchanged (I6e). | 400/8 -> 20/100 | `clampWidthConstraint` gains `intrinsicPct` flag (921); both intrinsic cores pass it (1440/1503/3150/3216). Height clamps untouched. |
| G2 | Text min-content ignores soft-wrap opportunities: grid `min-content` track for `aa bb cc` = 80 (full width) instead of 20 (widest word); CJK 4 chars = 40 instead of 10 (I1/I2). `minContentBorderWCore` returned `measureText(...).width` (3134). | 80/40 -> 20/10 | New `measureTextMinContent` (after 1293): soft-wrap allowed → widest fallback token (words/CJK chars/hard-split pieces, reusing `fallbackTokenizeLine`); nowrap/pre → full width. Wired at 3134, text branches of both cores (1455/1467/1493/3166/3182/3206), grid text contribs (3058/3266). |
| G3 | Abs-pos static position ignored in block flow: abs box after a 30px sibling at origin (0,0) instead of flow position (A1/A3/A-extra2). With padding, spec static x = parent content-left; engine used CB (padding-box) origin. | (0,0) -> flow pos | `registerOutOfFlow` (1550) records `flowX/flowY` (parent content origin + cursor incl. pending inline run advance); `layoutBlock` passes them (1707). `layoutElement` (3532-3537): auto inset → `flowX/flowY + margin` when present, else old CB-origin fallback (byte-identical). Abs width avail subtracts the used static offset (3485). |

Flex/grid containers keep the old origin fallback deliberately: their
static-position rules differ (flex container alignment / grid area) and
need their own probes; recorded as follow-up F3 below.

## Checked, already correct (no change)

| Area | Evidence |
|---|---|
| Blockified inline width/min/max/%/basis in flex row+col, grid auto/min/max tracks, abs (B1-B10) | correct (M579 R1/R2 held) |
| Blockified inline height/min-height/paddingTop in flex/grid (B-extra*) | correct |
| Inline vertical margin ignored, horizontal margin kept (M579 F4) | correct |
| Flex/grid gaps, % height definiteness, % min-height indefinite (M579) | correct |

## Not localized / follow-up missions (no code)

| # | Gap | Why not here | Sev |
|---|---|---|---|
| F1 | `vertical-align: baseline` (and middle/top/bottom/sub/super) for inline-level boxes; flex/grid `align-items: baseline` real alignment | No vertical-align slot in frozen StyleRecord and no baseline field in the `measureTextRun` contract; needs side-table (cf. `side-records.mjs`) + measurer ascent/baseline output + line-box rework in `layoutInlineRun`. | medium |
| F2 | `display:contents` flattening (children participate as if wrapper absent) | Engine has no contents handling (`getFlowChildren` js-layout.mjs:523 never flattens); needs pseudo/injection-style child splicing across block/flex/grid/intrinsic paths. | medium |
| F3 | Abs-pos static position in flex/grid containers; fixed static position | Flex static pos follows container align/justify; grid static pos is the grid area; fixed is viewport-relative flow. Needs dedicated probes + per-container registration. | low |
| F4 | Flex `min-width:auto` content-based minimum (items shrink below min-content: content 120 in 50px flex → 50) | Changes shrink semantics for every flex item; needs min-content base + `min-width:auto` vs explicit-0 distinction in `resolveFlexMain`. | medium |
| F5 | Multi-fragment inline boxes, margin collapsing (M579 leftovers) | Engine-level `LayoutBox` shape change. | medium |

## Directed tests

- New: `audit/test/air-layout/m605-deferred-gaps.test.mjs` — G1/G2/G3 pins,
  blockified/baseline guards, edges (undefined/null/empty/nowrap/pre),
  perf guard. Full dir: `node --test test/air-layout/*.test.mjs`.
- Mutation: reverting `js-layout.mjs` to the pre-fix tip turns the new
  G1/G2/G3 tests red (recorded in the commit/test run).

Honest gaps: text min-content counts tokens by the host measurer's
per-piece widths (no kerning across pieces); hard-split long words keep
full-token width as their minimum; abs static position is block-flow
only; `display:contents` and `vertical-align` remain unimplemented.
