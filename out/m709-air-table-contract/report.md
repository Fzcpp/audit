# M709 — Air table display contract, resolver & UA defaults (+ M685 G6 conic consumption guard)

Base: `3eaf5b6a` (worktree wt-709, branch `feat/air-table-display-contract-resolver-and`).
Method: source read + pure Node tests only; no browser/Chrome/cargo run. All verdicts below are 【代码实证】 unless marked otherwise.

Step A from M686 report (contract + resolver + engine degradation). Float/clear (step B) and `layoutTable` (step C) are not attempted here.

## Mission task mapping

| Task | Result | Key files |
|---|---|---|
| Add table-* DISPLAY enum values keeping 80-word stride and lockstep tests | Done — DISPLAY 9..18 appended after CONTENTS (8); STYLE_U32 still 80 words / 320B, DISPLAY stays word 0 | `src/air-contracts/style-contract.mjs:29-44`, `test/air-contracts/contracts.test.mjs:402` |
| Add resolver display mapping and UA defaults for table/tr/td/caption etc. | Done — all 10 CSS table display keywords map to the new enum values; UA defaults cover table, caption, colgroup, col, thead, tbody, tfoot, tr, td, th | `src/air-style/resolver.mjs:345-365`, `src/air-style/resolver.mjs:486-498`, `test/air-style/m709-table-display.test.mjs` |
| Engine maps table display to documented block degradation until layoutTable; lockstep tests + follow-up scope | Done — explicit `normalizeDisplayValue` maps every table-* value (9..18) to BLOCK; resolver→layout lockstep covered; layoutTable scope reported below | `src/air-layout/js-layout.mjs:250-258`, `src/air-layout/js-layout.mjs:845-849`, `test/air-layout/m709-table-display-degradation.test.mjs`, `test/air-assembly/m709-table-display-assembly.test.mjs` |
| If time permits, address M685 G6 conic-gradient resolver consumption documented as remaining | Done within scope — resolver metadata stays complete; air-assembly now adapts resolver layer lists so conic layers are metadata-only and never coerced into a linear paint | `src/air-assembly/background-layers-adapter.mjs`, `src/air-assembly/assembly.mjs:769-778`, `test/air-style/m709-conic-gradient-consumption.test.mjs`, `test/air-assembly/m709-conic-gradient-paint.test.mjs` |

## 1. Contract: table-* DISPLAY values (80-word stride unchanged)

- `DISPLAY` now has 19 frozen contiguous values (0..18):
  `TABLE: 9, INLINE_TABLE: 10, TABLE_ROW_GROUP: 11, TABLE_HEADER_GROUP: 12, TABLE_FOOTER_GROUP: 13, TABLE_ROW: 14, TABLE_CELL: 15, TABLE_COLUMN_GROUP: 16, TABLE_COLUMN: 17, TABLE_CAPTION: 18`.
- Values are stored in the existing `STYLE_U32.DISPLAY` (word 0) u32 slot; `STYLE_STRIDE_U32=80`, `STYLE_RECORD_BYTES=320`, no new slots or binary layout change.
- `validateAllContracts` already enforces contiguous enums from zero and the 80-field `STYLE_U32` map, so the extended enum passes unchanged.
- Lockstep tests pin the exact 0..18 values, unique/contiguous coverage, 320B record, and `writeStyleU32/readStyleU32` round-trip.

## 2. Resolver: display map + HTML UA defaults

- `ENUM_SLOTS.display` accepts all 10 CSS strings: `table`, `inline-table`, `table-row-group`, `table-header-group`, `table-footer-group`, `table-row`, `table-cell`, `table-column-group`, `table-column`, `table-caption` (case/whitespace normalized like other enums).
- `UA_DEFAULT_RULES` adds tag-only UA defaults: `table→table`, `caption→table-caption`, `colgroup→table-column-group`, `col→table-column`, `thead→table-header-group`, `tbody→table-row-group`, `tfoot→table-footer-group`, `tr→table-row`, `td, th→table-cell` (`th` keeps its existing bold UA rule).
- Cascade semantics verified: UA table defaults rank below every author declaration (even `*`) and inline style; `display: initial/unset` resets to BLOCK; `uaDefaults:false` leaves BLOCK; table display is not inherited but `display:inherit` copies it; no grid/flex side record is created for plain table displays.

## 3. Engine: documented BLOCK degradation

- `normalizeDisplayValue` in `air-layout/js-layout.mjs` explicitly maps every table-* value (9..18) to `BLOCK`; pre-existing 0..8 values (including `CONTENTS`) are returned unchanged; unknown/non-integer/NaN values still normalize to `BLOCK` as before. `LAYOUT_SPEC.tableDisplayDegradation` and the `displays` entry record the degradation.
- Lockstep tests pin: all 10 values produce geometry byte-identical to `display:block`; table/table-row/table-cell structures stack as nested blocks (no row grouping/column distribution); `inline-table` degrades to block-level flow (starts on its own block line, no inline placement); table displays ignore grid props and never call `options.getGridStyle`; resolver→layout on HTML table markup yields table-* records and block-flow geometry; assembly renders `table/tr/td` markup with cells stacked and the following block below them.
- Pre-M709 behavior was the same geometry (table tags fell through to the default BLOCK display), so existing layout fixtures remain compatible.

## 4. M685 G6 follow-up: conic-gradient resolver consumption

Finding (pre-fix probe, 【代码实证】): `StyleResolver#getBackgroundLayers` correctly returns conic metadata (`gradient.type:'conic'`) and keeps `GRAD_REF=AUX_NONE`, but `air-runtime/render-plan` consumes any layer list entry with `type:'gradient'` and normalizes any non-radial kind to linear. Before this mission a resolver-backed `conic-gradient(red, blue)` probe produced a `LINEAR_GRAD` render-plan item (`kind:'linear', angle:180`) — i.e. conic metadata was silently painted as a linear gradient (M685 G6 "never consumed for paint" was actually mis-consumed as linear).

In-scope fix:
- New `air-assembly/background-layers-adapter.mjs`: conic gradient layers are rewritten to `{ type:'conic-gradient', gradient:<original metadata> }` (unsupported paint marker); other layers pass through unchanged; non-conic lists return the original array reference; input list is never mutated; indexes/order preserved for mixed lists.
- `assembly.mjs` installs adapted element and pseudo-element `backgroundLayersOf` / `pseudoBackgroundLayersOf` providers for the runtime. Render-plan records the marker as `metadata-only` / `reason:'unsupported-layer'`; conic-only backgrounds emit no gradient item (background-color/border boxes still paint); mixed conic+linear/radial lists paint only the paintable layers in order; pseudo-element conic layers are also guarded.
- Resolver API and metadata are unchanged (m604 metadata tests still pass); `GRAD_REF` remains `AUX_NONE` for conic and conic never enters the gradient side table; dirty linear↔conic transitions are pinned.
- Remaining (out of scope): true conic paint requires a conic kind in the frozen gradient record/shader (`air-runtime/render-plan` `normalizeGradient`/`normalizeLayerGradient` and the WebGL2 shader, owned by air-runtime/air-render). Direct render-plan consumers that bypass air-assembly still need the same adapter or native conic support.

## Verification (real commands / exit codes)

- Baseline before edits: `cd audit && node --test "test/air-contracts/*.test.mjs" "test/air-style/*.test.mjs" "test/air-layout/*.test.mjs" "test/air-assembly/*.test.mjs"` → **1069 tests / 1069 pass / 0 fail / exit 0**.
- Final directed suites (same command, includes all new M709 tests): **1090 tests / 1090 pass / 0 fail / exit 0** (`duration_ms` 14129.7; +21 new tests: contracts 1, air-style 9, air-layout 5, air-assembly 6).
- New focused runs: `test/air-style/m709-conic-gradient-consumption.test.mjs` + `test/air-assembly/m709-conic-gradient-paint.test.mjs` + `test/air-assembly/m709-table-display-assembly.test.mjs` → **9/9 pass / exit 0** (one intermediate failure on a wrong side-table accumulation assertion was corrected to match the existing persistent side-table behavior; rerun green).
- Out-of-scope consumers of the changed modules (17 test files importing `air-style/resolver`, `air-layout/js-layout|engine`, `air-assembly/assembly`, `air-contracts/style-contract` outside the four directed suites): **340 tests / 340 pass / 0 fail / exit 0**.
- Full suite: `cd audit && node --test` (no pipe masking exit code) → **10098 tests / 10074 pass / 18 fail / 6 skipped / exit 1** (`duration_ms` 280718.0, Node v24.15.0). None of the 18 failures are in the four directed suites (`test/air-contracts`, `test/air-style`, `test/air-layout`, `test/air-assembly`) and none of the failing files imports a module changed by M709:
  - 2 load-sensitive timing-budget tests (`test/air-input/m618-gaps.test.mjs`, `test/air-web-boot/m566-r2-review-fixes.test.mjs`) pass in isolation (re-run of just those two files → **18/18 pass / exit 0**).
  - 16 deterministic out-of-scope failures reproduced in isolation in untouched modules: aot-bundler/compiler m0a manifest `sourceReportSha256` mismatch (`aot-bundle.test.mjs`, `from-m0a.test.mjs`, `intrinsic-width-proof.test.mjs`), m2 seek/staging (`m310-clash-phase-random-dice-selectors.test.mjs`, `m361-remote-worker-pageerror.test.mjs` ×2), and mountir/mountir-kernel report snapshot tests (`m252*`, `m270`, `review-r4`, `m300`, `m336` ×3, `mountir-cli-report` ×2; 4-file isolated rerun → 28/34 pass / 6 fail / exit 1).
  - `git diff HEAD` contains zero changes in those modules; these full-suite failures are pre-existing/environment baseline drift outside M709 scope and are not fixed here.
- LF-only in all touched/new files (`git diff --check` clean; Node scan for `\r` found none); air-style and air-assembly hygiene tests pass (0 `node:` imports in browser-safe sources, no DOM globals/dynamic code).

## Follow-up scope — step C: `layoutTable` (after contract/resolver now land)

Suggested mission scope: `audit/src/air-layout/**` + tests (plus resolver/assembly only if new side-table accessors are needed). Not attempted here:

1. **Anonymous box fixup (CSS2 §17.2.1):** table-cell/row/column parents and wrappers; generate anonymous table/row/row-group/cell boxes around misparented content; handle `caption` ordering and `display:contents` interaction.
2. **Table wrapper + width:** block-level table wrapper sizing (shrink-to-fit / width auto), `inline-table` inline-level participation (now currently degraded to block).
3. **Column auto-layout (§17.5.2):** compute min-content/max-content per cell, distribute table width across columns iteratively with `width`, `min-width`, `max-width`, percentage columns; `fixed` table layout via `table-layout: fixed` and first-row cells.
4. **Row heights and cell alignment:** row height = max cell; rowspan/colspan distribution and crossing spans; cell `vertical-align` (top/middle/bottom/baseline) within cell boxes; cell padding/border-box sizing.
5. **Borders & spacing:** separate vs `border-collapse: collapse` model, `border-spacing`, half-border collapse policy, `empty-cells` visibility.
6. **Caption & ordering:** `table-caption` box placement (top/bottom), multiple captions; column/column-group boxes (`table-column`, `table-column-group`) with no box generation but styling hooks.
7. **Interactions/tests:** cell margins in collapse model, nested tables, overflow/clipRect on wrappers, intrinsic-size paths (`preferredBorderWCore`/min-content), grid/flex parents containing tables; directed tests replacing the table degradation pins selectively while preserving non-table-block behavior.

Float/clear (step B: `getFloatClear` side channel, float token/blockification, band tracking, per-line widths, clear push-down, intrinsics) remains a separate mission per M686 report and was not touched.

## Files changed

- `audit/src/air-contracts/style-contract.mjs` — DISPLAY 9..18 table-* enum + docs.
- `audit/src/air-style/resolver.mjs` — table display enum map, table UA defaults, conic metadata note.
- `audit/src/air-layout/js-layout.mjs` — explicit table-* → BLOCK normalization + LAYOUT_SPEC/docs.
- `audit/src/air-assembly/background-layers-adapter.mjs` (new) — conic paint-safety layer adapter.
- `audit/src/air-assembly/assembly.mjs`, `audit/src/air-assembly/index.mjs` — wire/export the adapter for element + pseudo background layers.
- `audit/test/air-contracts/contracts.test.mjs` — table DISPLAY lockstep test.
- `audit/test/air-style/m709-table-display.test.mjs` (new), `audit/test/air-style/m709-conic-gradient-consumption.test.mjs` (new).
- `audit/test/air-layout/helpers.mjs`, `audit/test/air-layout/m658-vertical-align-display.test.mjs` (comment), `audit/test/air-layout/m709-table-display-degradation.test.mjs` (new).
- `audit/test/air-assembly/m709-conic-gradient-paint.test.mjs` (new), `audit/test/air-assembly/m709-table-display-assembly.test.mjs` (new).
- `audit/out/m709-air-table-contract/report.md` (this report; `audit/.gitignore` ignores `out/`, added explicitly like prior tracked `out/m*` reports).
