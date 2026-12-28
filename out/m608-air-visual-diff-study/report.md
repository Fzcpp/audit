# M608 Air visual-diff matrix runner and parity report enhancements

Base `c0891c46`. Scope read: `tools/air-visual-diff/{capture,compare,diff,report}.mjs`,
tests `test/air-visual-diff/{capture,cli,compare,diff,fixtures,m577-real-chrome-capture,report}.test.mjs`,
direct caller `tools/air-gate/sample-gate.mjs` (read-only).
Branch `feat/air-visual-diff-matrix-runner-and-parity`.
Directed baseline (worktree audit dir, Node, no Chrome):
`node --test test/air-visual-diff/*.test.mjs` pre-change 90/90 exit 0
【代码实证】 (6 files excluding the new matrix test).
No browser runs (pure-Node discipline): pixel behaviour below is existing
compare/diff evidence only; no new L3/L4 claim.

## Confirmed gaps 【代码实证】

| # | Gap | Evidence | Sev | Fix in scope |
|---|-----|----------|-----|--------------|
| G1 | No multi-game / multi-viewport matrix entry point exists. `compare.mjs` parses exactly one `--game` and one `--width/--height/--dpr` (`parseCompareArgs`, `runVisualDiffCompare` single `gameId` + single viewport) and writes one cell under `out/air-visual-diff/<game>/`. Parity sweeps across games/viewports require shell loops with no aggregated deterministic summary and no fail-closed matrix verdict. | `compare.mjs:310,324-326`, `resolveCompareOutputPaths:182-207` | P1 | **Yes** -- additive new module `tools/air-visual-diff/matrix.mjs` orchestrating the unmodified `runVisualDiffCompare` per cell. |
| G2 | The AIR sample runner's default report path is per-game only (`out/air-sample-runner/<game>/report.json`, `resolveCompareOutputPaths:194-196`). Two viewports of the same game in capture mode would collide/overwrite (proven by first matrix test run: `assertComparePathsAllowed` collision refusal). | `compare.mjs:194-196,251-253` | P1 | **Yes** -- matrix resolves each capture cell's runner report to `<cell>/air-sample-report.json` (`resolveMatrixOutputPaths`) and forwards it with every compare call as `airRunnerReportPath` (`runVisualDiffMatrix`), which `compare.mjs` turns into the AIR capture's `reportPath`; a caller-supplied override is honored and shared multi-cell use is refused by the collision guard; single-cell default behaviour unchanged. Regression-covered: the redirect reaches both `runCompareFn` and `captureAirFn` distinctly per cell. |
| G3 | Summary aggregation is per-cell only: `buildVisualDiffReport` emits `summary.identical/diffPixels/diffRatio/inkMass` for one capture; nothing rolls cells into totals (`totalDiffPixels`, worst cell, pass/fail counts) or a matrix-level HTML table. | `report.mjs:147-165` | P2 | **Yes** -- pure `buildMatrixSummary`/`buildMatrixHtmlReport` fold in `matrix.mjs`; per-cell schema untouched. |
| G4 | Offline parity sweeps have no batch input shape: `--original/--air` accept exactly one pair (`compare.mjs:574-577` refuses half-pairs and cannot express many pairs). | `compare.mjs:315-316,574-577` | P2 | **Yes** -- `--pairs`/`--pairs-file` JSON map keyed `<gameId>|<WxH@dpr>`; missing key fails closed per cell; unknown/duplicate keys are usage refusals. |
| G5 | Parallel execution would break slot discipline: capture holds one `.team/slots/` slot per compare run (`capture.mjs` header + `acquireBrowserSlot` reuse). A matrix must therefore run cells sequentially. | `capture.mjs:19-21` | info | Documented + implemented sequential; no concurrency added. |

## What is already solid (no gap)

- Per-cell compare is fail-closed end to end: capture faults, timeouts,
  page/console errors and runner faults never reach the diff
  (`evaluateOriginalCapture`/`evaluateAirCapture`, `compare.mjs:424-526`);
  stale screenshots are removed pre-capture (`compare.mjs:597-603`).
- Output guards refuse `reports/`, non-`out/` paths, collisions and input
  aliasing (symlink/junction/8.3/hardlink/case) before any capture
  (`assertComparePathsAllowed:237-287`, `capture.mjs:248-253`).
- `computeVisualDiff` is deterministic (sorted top regions with full
  tie-break chain, `diff.mjs:339-350`) and masked-diff accounting is
  honest (`diff.mjs:187-200`); `stableStringify` pins byte-stable JSON
  (`report.mjs:30-43`).
- `tools/air-gate/sample-gate.mjs:150-162` is the only external caller and
  imports `computeVisualDiff`/capture/compare helpers; signatures unchanged.

## Implemented (additive, inside scope only)

1. New `tools/air-visual-diff/matrix.mjs` (no existing file modified):
   - `normalizeGameList`/`normalizeViewportList`/`normalizeViewportSpec` --
     validated games + viewports (object, `WxH[@dpr]` string, `[w,h,dpr?]`
     array); empty/duplicate/malformed input is `UsageConfigError` (exit 2).
   - `buildMatrixPlan` -- cartesian product sorted by (gameId,width,height,dpr).
   - `resolveMatrixOutputPaths`/`assertMatrixPathsAllowed` -- per-cell dirs
     `<outDir>/<gameId>/<WxH@dpr>/` + `matrix-report.json/html`; every target
     pre-flight guarded, collisions refused before capture.
   - G2 fix: capture cells resolve + forward the per-cell runner report
     (`airRunnerReportPath` -> compare -> AIR capture `reportPath`).
   - `parseMatrixPairs` -- offline mode; key normalization, unknown-cell and
     duplicate-after-normalization refusals, missing pair fails closed.
   - `buildMatrixSummary`/`buildMatrixHtmlReport` -- deterministic
     `air-visual-diff-matrix/1` summary: sorted cells, order-independent
     totals, `worstCell` ranking, `windowValid:false`, `perfClaim:false`.
   - `runVisualDiffMatrix(options, deps)` -- injectable `deps.runCompareFn`
     (default real compare); cells sequential; per-cell failures recorded,
     run continues; `UsageConfigError` rethrown fail-closed. Shared flags
     (tolerance/tile/mask/no-air/timeouts/fonts/...) forwarded per cell.
   - CLI `matrix.mjs --games a,b --viewports 1000x900@1,800x600@1`
     exit 0 all-pass / 1 any-cell-fail / 2 usage refusal.
2. New `test/air-visual-diff/matrix.test.mjs` (12 tests, hermetic fakes,
   no Chrome): validation edges, plan ordering, pairs parsing, summary
   determinism (reversed-input byte identity), capture-mode injection with
   byte-identical re-run, one-cell-failure continuation, offline
   missing-pair fail-closed, usage refusals writing nothing, the G2
   regression (per-cell runner-report override reaches `runCompareFn` and
   `captureAirFn` distinctly; `--url` forwarded; positional/`--out-dir`
   conflict refused), and a 1500-cell linear-time guard.

## Parity / honesty note

The matrix verdict inherits the single-cell semantics exactly:
`pass` means the pipeline completed cleanly per cell, `identical` states
whether pixels matched; reports stay `windowValid=false`/`perfClaim=false`.
No Chrome was launched in this mission, so no new pixel-parity evidence is
claimed【未证实待验】 for real-game captures -- the runner is verified
hermetically plus through the existing offline/capture test corpus.

## Proposed follow-up mission scope (not done here)

- FU1: run one real multi-game/multi-viewport capture sweep in a browser
  window (slot discipline, `--system-fonts`) and record the matrix summary
  as parity evidence; keep out of pure-Node gates.
- FU2: optional `--jobs N` bounded concurrency once per-cell slot/lock
  accounting supports parallel cells (today sequential by design, G5).
- FU3: threshold verdicts (max diffRatio/inkMass budgets per game) if a
  parity gate needs numeric budgets -- must reuse existing gate numbers,
  zero relaxation of any hard gate.

## Verification

- `node --test test/air-visual-diff/*.test.mjs` (worktree `audit/`):
  **102/102 pass, exit 0** (90 pre-existing + 12 matrix tests).
- Mutation teeth: dropping the per-cell `airRunnerReportPath` override
  from the compare call turns the G2 regression test red (override
  `undefined` at `runCompareFn`/`captureAirFn`); removing the missing-pair
  fail-closed branch turns the offline matrix test red.
- `git diff --stat` confined to `audit/tools/air-visual-diff/matrix.mjs`,
  `audit/test/air-visual-diff/matrix.test.mjs`,
  `audit/out/m608-air-visual-diff-study/report.md`.
