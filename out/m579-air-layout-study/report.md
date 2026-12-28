# M579 air-layout gap study

Scope read (read-only): `audit/src/air-layout/{index,engine,js-layout}.mjs`
(3,9xx lines) + `audit/test/air-layout/*` (319 pre-existing tests).
Evidence: Node probes P1-P12/Q1-Q6/R1-R12 (`probe.mjs`, `probe2.mjs` in this
dir) before/after each fix, plus the directed suites. No browser/cargo run.

## Confirmed gaps (fixed, localized)

| # | Gap | Before -> after | Fix location | Sev | In scope |
|---|---|---|---|---|---|
| F1 | Non-replaced inline `width` leaked into shrink-to-fit intrinsic size: `inline-block{span{width:999}}` sized 999/800 (P1), inline `%` width likewise; `min/max-width` clamped inline boxes (P4/P5/R12). CSS2 10.3.1: width/min/max do not apply. | 999/flagged -> 50 | `preferredBorderWCore` + `minContentBorderWCore` (skip specW + final clamp for INLINE), `computeInlineItemBorderW`, `layoutElement` width clamp (guarded by `ignoreBoxProps`) | medium | yes |
| F2 | Intrinsic inline sum ran across block boundaries: text-run/block/text gave 120 (spec 60), ib/block/ib gave 130 (spec 70), min-content grid track 120 (P2/P2b/P10). | sum -> widest run | both cores: flush `inlineSum` into `maxBlock` + reset at each `block` token | medium | yes |
| F3 | Percentage widths resolved against the containing block during intrinsic sizing: `50%` block child inside shrink-to-fit gave 400 (P3). CSS Sizing 5.2 cyclic % = auto (already the grid-item rule). | 400 -> 100 | both cores: `pctWidth` treated as auto for specW only; placement resolution unchanged | medium | yes |
| F4 | Inline vertical margin/padding affected line height/placement: marginTop 30 pushed box + inflated line to 67 (P8/R4), paddingTop 30+25 inflated to 67 (P9/R3). CSS2 9.4.2/8.3: no effect on line box (paint only). | 67/offset -> content 12/0 | `layoutInlineRun` (mt/mb=0 for INLINE), `layoutElement` contentY=y/auto-height/contentH/paddingBox (guarded by `ignoreBoxProps`) | medium | yes |

Round 2 review fixes (both in `js-layout.mjs`, localization preserved):

| # | Review finding | Fix | Regression tests |
|---|---|---|---|
| R1 | F1 `intrinsicInline` guard was not context-gated: flex/grid items and abs boxes with `display:inline` lost width/min/max in intrinsic contributions (grid tracks collapsed 100/80 -> 30/30 while placement stayed 100, overlap; inline-flex width 150 -> 30). | `preferredBorderW`/`minContentBorderW` take an explicit `blockified` flag (part of cache keys); `intrinsicInline = display===INLINE && !blockified`. Passed `blockified=true` from flex branches (layoutFlex row/col, intrinsic flex branches), grid contributions/placement (gridIntrinsicContentWCore, layoutGrid), abs/placed fallbacks in layoutElement; block-flow inlines keep F1 rules. | 5 tests: definite `auto/max-content/min-content` 2-track grid 100/80 no overlap; shrink-to-fit grid w50; inline-flex 150; inline-flex column 150; min-content flex in grid 150 |
| R2 | F4 kept `E.borT` in inline `contentY` and shrank `paddingBox` height by `borT+borB`: borderTop pushed children/line box down and overlapped following siblings/lines. | For `ignoreBoxProps` (`mode:inline` non-replaced inline): `contentY = y` (padding+border both visual overflow), auto `borderH = autoContentH`, `contentH = borderH`, `paddingBox = [x+borL, y, w-borL-borR, h]` (no vertical border offset/shrink); horizontal padding/border still offset content and count in width. | 3 tests: borderTop 10 + following block (no overlap, span.h=20); wrapped text with borderTop 20 (lines at y 0/20/40, h=60); borderTop/borderBottom + vertical padding (visual overflow only) |

All four plus round 2 are additive/localized: `ignoreWidth` callers, flex/grid/abs
placement and every exported signature are unchanged. Blockified contexts
(flex/grid items, abs/fixed) explicitly honor width/min/max in both intrinsic
contributions and placement (R1 tests verified against the pre-fix tip).

## Checked, already correct (no change)

| Area | Evidence |
|---|---|
| Percent height, indefinite container -> auto (P6, Q4, flex col) | correct |
| Percent height definite chain root 50% -> child 50% (Q1/R1: 100 -> 50), px definite (R2) | correct (modern definiteness) |
| Percent min-height indefinite in column flex (P11) | correct |
| Flex gaps: gapX between items, gapY between wrapped lines (P12) | correct |
| Grid gaps + percent item width vs area (R9), grid pct intrinsics (existing tests) | correct |
| Inline-block vertical margins (Q2/R5: 27, y=10), inline horizontal margins (Q3) | correct |
| Text-run wrapping: host multi-line anchoring, tall inline-block push-down, fallback wrap, nowrap/pre (existing suite) | correct |

## Not localized / follow-up missions (no code)

| Gap | Why not here | Sev |
|---|---|---|
| `LayoutBox` is still a single border-box; multi-fragment inline boxes, `vertical-align` beyond flow-top, baseline alignment, and margin collapsing remain engine-level approximations (documented in header). | engine scope | medium |
| Min-content of text = measured full width (no soft-wrap opportunities); intrinsic text sizing needs break-opportunity data from the host measurer. | API | low |

## Directed tests

- New: `audit/test/air-layout/m579-inline-intrinsic.test.mjs` - 27 tests
  (18 F1-F4 pins/guards/perf + 9 round-2 blockified/vertical-border
  regressions). 27/27 pass on fixed src, exit 0.
- Full dir: `node --test test/air-layout/*.test.mjs` - 319 pre-existing +
  27 new = 346 tests, all pass, exit 0 (baseline before fix: 319/319).
- Mutation (OS temp copy, worktree untouched): reverting `js-layout.mjs` to
  pre-fix tip `10586200` turns 8/9 round-2 tests red (all except the abs
  min-width guard), exit 1; reverting to baseline `c043c4e2` turns 14/27
  tests red, exit 1.

Honest gaps: horizontal padding still counts in inline `w`; vertical
padding/border paint overflow is not modeled (excluded from box height and
paddingBox vertical extent); blockification is implemented for sizing of
flex/grid/abs items, not as a general display-computation pass.
