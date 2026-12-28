# M658 — air-layout: inline-block baseline / table displays / float-clear gaps

Scope researched: `audit/src/air-layout/{js-layout,engine,index}.mjs`,
contract `audit/src/air-contracts/style-contract.mjs`, resolver display map
`audit/src/air-style/resolver.mjs:339-350`, existing tests
`audit/test/air-layout/*` (374 tests green at base). Line refs are to the
pre-fix `js-layout.mjs` unless marked M658.

## Confirmed gaps

| # | Gap | Evidence (pre-fix) | Severity | Fixable in M658 scope? |
|---|-----|--------------------|----------|------------------------|
| G1 | No vertical-align / baseline alignment for inline-level boxes. Every inline item is placed at the current line top (`y = itemBaseY + mt`); line height is the max item bottom. A short inline-block beside tall text sticks to the top instead of the baseline; `middle`/`bottom` impossible to express. | `js-layout.mjs:1702` (`const y = itemBaseY + mt`), element branch `:1735-1747`; `readStyleSnapshot` `:804-846` has no vertical-align field; `DISPLAY`/`STYLE_U32` in contract have no such slot (80-word ABI frozen, `style-contract.mjs:4-19`). M605 guard pins the gap: `m605-deferred-gaps.test.mjs:337` "inline-block line placement stays top-aligned (no vertical-align slot)". | Medium — visible whenever mixed-height inline content appears; the default CSS value is `baseline`, so the old top alignment is wrong for the common case. | Yes, localized: opt-in side channel (hook + style string fields, like `getMarginAuto`/`getFlexBasis`), undeclared = zero shift (M605 guard intact), an explicitly declared `baseline` aligns the item bottom to the line baseline (review fix round 2), applied per line in `layoutInlineRun` only. Flex/grid items and out-of-flow boxes unaffected. |
| G2 | Table display types do not exist. `DISPLAY` enum is `NONE..CONTENTS` (0..8) only; `table`, `table-row`, `table-cell`, `table-caption`, `inline-table` etc. have no value in the contract or the resolver map (`resolver.mjs:340-350`). Any out-of-range numeric display silently fell through `isBlockLevelDisplay` (`js-layout.mjs:216-218`) into the inline-level token path, producing a shallow inline box instead of a block container. | `style-contract.mjs:27-30`; `js-layout.mjs:1448` (block only if BLOCK/FLEX/GRID); probe: `display:99` box laid out inline-level pre-fix. | Medium if table markup reaches the engine; Low today because the resolver drops unknown display strings before they reach a record. | Partially: snapshot normalization (unknown -> BLOCK) landed in M658. A real table algorithm (row/cell distribution, borders, caption) needs contract slots or a side-table channel — out of scope, follow-up below. |
| G3 | float / clear basics absent. No FLOAT/CLEAR slots in `STYLE_U32`; engine never reads `float`/`clear` style fields; a floated box stays in normal flow at full width and following content does not wrap around it. | Contract `STYLE_U32` `:126-207` has no float/clear; grep `float`/`clear` in `src/air-layout` finds only unrelated words; `layoutBlock` `:1753+` has no float band logic. | Medium for legacy CSS that still uses floats; Low for flex/grid-first content. | No — needs contract/side-table slots plus line-shortening in `layoutInlineRun` and block-flow band tracking. Documented stub + follow-up scope below. |
| G4 | `display: contents` (8) is treated as an ordinary inline-level box with its own width/height honored like inline-block. CSS `contents` should generate no box and promote children. | `isBlockLevelDisplay` excludes CONTENTS -> inline token (`:1452-1456`); probe pre-fix: contents box got `w=100,h=10` at `y=0`. | Low. | No (behavior change would break recorded boxes); M658 only pins current behavior with a regression test. |
| G5 | Baseline is approximated by line-box bottoms; `measureTextRun` returns no baseline offset, so true font-baseline alignment (`sub`/`super`/lengths) cannot be computed exactly. | `measureRunRaw`/`normalizeMeasured` (`:1007-1031`) carry only width/height/lines. | Low (approximation is exact when all text items share the tallest line box). | No — needs a measure-contract extension (`baseline` field) owned outside air-layout scope. |

## What M658 landed (localized, backward compatible)

1. **vertical-align side channel** (`js-layout.mjs`): `options.getVerticalAlign(node)`
   (engine-level default + per-call override, mirroring `getMarginAuto`), plus
   string fields on style records / `node.style` (`verticalAlign`,
   `vertical-align`, cssText `vertical-align:`) and `node.verticalAlign` /
   pseudo-descriptor `verticalAlign`. Values: `baseline`, `top`, `middle`,
   `bottom`, `text-top`, `text-bottom`; lengths/percentage/`sub`/`super`/
   unknown strings fall back to declared baseline, non-strings and empty
   strings count as undeclared. Resolution is per line inside
   `layoutInlineRun`: items are first laid out at the line top exactly as
   before, then finished lines shift each item's own record range
   (`shiftRecords` gained an optional end index) by the alignment delta.
   Baseline = tallest text bottom (first item bottom when no text).
   Undeclared (`null`) always shifts 0, so pre-M658 geometry is preserved
   byte-for-byte (all pre-existing tests pass unchanged, including the M605
   guard); an explicitly declared `baseline` applies
   `dy = baseline - marginBottom` and is distinct from undeclared (review
   fix round 2: the first M658 pass conflated the two and `baseline` was a
   no-op).
   Margins participate: `middle` centers the margin box; non-replaced inline
   vertical margins stay zeroed per M579. Text items align only on multi-item
   lines. Nested inline containers resolve alignment recursively; the outer
   line sees the child margin-box height (no baseline penetration — see G5).
2. **Unknown display normalization** (`readStyleSnapshot`): integer values
   outside `0..8` (incl. negative/fractional) become `BLOCK`, so future
   table-* enum extensions degrade to deterministic block flow instead of
   inline-level tokenization. `CONTENTS` behavior unchanged.
3. **Engine plumbing** (`engine.mjs`): `getVerticalAlign` forwarded from
   `createLayoutEngine`/`createWasmLayoutAdapter`; `LAYOUT_SPEC` gained
   `verticalAlignVia` and the `UNKNOWN-as-BLOCK` display note.

Tests: `test/air-layout/m658-vertical-align-display.test.mjs` (28 tests):
undeclared zero-shift, explicit-baseline alignment (hook/margins/both
item orders/no-text fallback/node+style channels/wrapped lines/text item/
subtree), top/middle/bottom/text-top/text-bottom, unknown-string fallback
to declared baseline vs non-string undeclared, hook vs node-field vs
style-field channels, text-item shifting both orders (range-shift
regression), multi-item independence, margin-box centering, wrap-per-line,
nested inline recursion, subtree shifting, unknown-display block flow
(99/-1/1.5/12345), CONTENTS pin, float stub pin.
Mutation check: zeroing the `middle` delta fails 5 of the 20 original tests.

## Follow-up scopes (not landed here)

- **Table algorithm**: needs `DISPLAY` contract values (table/inline-table/
  table-row/table-cell/table-caption) in `air-contracts` (80-word ABI is
  frozen — a side-table channel like grid/flex-basis is the compatible
  route), resolver map entries, then row/cell track distribution in
  `js-layout.mjs`. Until then unknown values safely degrade to BLOCK (G2).
- **Float/clear**: needs float/clear slots or a side channel, float band
  tracking in `layoutBlock`, line-width shortening in `layoutInlineRun`,
  and BFC containment rules. Larger than a localized fix (G3).
- **True baselines**: extend the `measureTextRun` result contract with a
  baseline offset so G1 can honor `sub`/`super`/lengths and cross-container
  baseline penetration (G5). Owner: air-contracts + text measurement.

## Verification

- `node --test "test/air-layout/*.test.mjs"` from `audit/`: 402/402 pass
  (374 pre-existing + 28 new), exit 0 (after review fix round 2).
- Mutation teeth: `middle` delta zeroed -> 5 M658 tests fail; restored -> green.
- Hygiene: changes only in `audit/src/air-layout/**`,
  `audit/test/air-layout/**`, `audit/out/m658-air-layout/**`; no `node:`
  imports in `src/air-layout`; LF line endings.
