# M695 research: air parity tools remaining gaps after M681

Baseline: `tower-base-20261224` `4942ef20` (includes M681 fix `324442f7`),
pure Node `node --test` targeted sets, no Chrome/cargo/npm install.
Directed baseline from `audit/`: parity+followups+report+followups+cli+
matrix+compare 91/91 exit 0. M681 closed F1–F12 (report
`out/m681-parity-tools/report.md`). This report maps residuals in the same
four themes. Every gap below was reproduced with a pure-Node probe in this
worktree. Evidence label: 【代码实证】unless noted.

## Confirmed gaps

| # | Area | Gap (reproduced) | Evidence (`audit/` relative) | Sev | Fix in scope |
|---|------|------------------|------------------------------|-----|--------------|
| G1 | CLI docs/help + positional | `parseMatrixArgs` accepts >1 positional, silently using only the first (compare/parity refuse). Help says "first positional only". Probe: `['out/a','out/b']` → `outDir='out/a'`. | `tools/air-visual-diff/matrix.mjs:903-912,938` cf `compare.mjs:362-371`, `parity.mjs:1027-1034` | P2 | Yes — refuse >1 positional in `parseMatrixArgs` (mirror compare) + test |
| G2 | CLI alias conflicts (silent) | Matrix `--game` + `--games`: `buildMatrixPlan` prefers `opts.games` when present (`opts.games !== undefined ? opts.games : opts.gameId`), discarding `--game`; `--viewports` + `--viewport` last-wins. Compare `--report` + `--out` last-wins. Probes confirmed all three. No help text mentions these aliases/conflicts. | `matrix.mjs:255,921-922`; `matrix.mjs:858-860`; `compare.mjs:324-325` | P2 | Yes — refuse conflicting alias pairs in parsers (exit-2 class) + help lines; no signature change |
| G3 | CLI numeric validation | `consumeNumber()` yields `NaN` for garbage (`--max-diff-pixels abc`, `--tolerance abc`); matrix/compare pass NaN thresholds/tolerance downstream: report ladder fails closed but CLI exit is 1 (report written) instead of usage exit 2, and echoes `NaN`. Width/tileSize NaN is caught later at run-time validation (exit 2), threshold NaN is not. Help advertises ranges (`[0,255]`, defaults) that parsers never enforce. | `matrix.mjs:855,873-880`; `compare.mjs:314,328-332,339`; `report.mjs:127-139` (problems → reason, exit 1) | P2 | Yes — validate numbers at parse time (finite; thresholds >=0; tolerance [0,255] where help states it) throwing usage errors; keep message substrings used by CLI exit-2 regexes |
| G4 | Deterministic summary — matrix fold | `buildMatrixSummary` sorts rows with `compareCells` (game,width,height,dpr,label) but no stable-serialization tie-break, and `compareCells` dereferences `a.viewport.width` unguarded. Probes: (a) two rows tying on all 5 keys with different diffPixels permute with input order (`[1,9]` vs `[9,1]` cells order; `worstCell` stable only via key compare); (b) two cells without `viewport` throw `TypeError: Cannot read properties of undefined (reading 'width')`. Contrast `sortMatrixCells` which guards missing viewports and tie-breaks by `stableStringify`. M681 F9 fixed parity fold + `sortMatrixCells` but not this fold. | `matrix.mjs:198-206,478` cf `:215-247` | P1 | Yes — sort summary rows with `sortMatrixCells` semantics (guard + canonical tie-break); viewport-less rows sort once, never throw |
| G5 | Deterministic summary — matrix HTML | `buildMatrixHtmlReport` renders `s.cells` in stored order (not sorted) and omits `hotspotTiles` column + `totalHotspotTiles` that Markdown emits. Probe: reversed-input summaries → different HTML bytes; MD deterministic. Parity HTML (M681) sorts; matrix HTML does not. | `matrix.mjs:618-655` cf `:576-616`, `parity.mjs:653-700` | P2 | Yes — sort cells in HTML builder; add hotspotTiles column + totalHotspotTiles text; colspan parity with MD columns |
| G6 | Deterministic summary — parity exit cross-check | `exitCodeForParityReport` returns 0 for forged green summaries with: summary `thresholds` missing, `thresholdsUniform:false`, summary `reasons:['boom']`, cell `reasons:['boom']`, `sample.checks` containing a failing check while `sample.pass:true`, `visual.thresholdPass:false`. (Missing/non-array `summary.failedChecks` and `sample.failedChecks==undefined` already handled correctly.) Real `buildParitySummary` output always satisfies the stricter checks, so tightening is safe. | `parity.mjs:707-721` | P2 | Yes — require summary `thresholds` plain object, `thresholdsUniform!==false`, empty `reasons` arrays (summary+cell), every `sample.checks[id].pass===true`+reasonCount 0 when present, `visual.thresholdPass!==false` when boolean |
| G7 | Threshold ladder edges — parity cell config | `tileSize:0/-1` and `topRegions:-1` silently fall back via `positiveIntOr`/`nonNegIntOr` with no reason (probe: no `tileSize`/`topRegions` reason), while fractional/string values do produce reasons. `Number.isInteger(0)` then forwards the fallback 128/0 to the sample gate, so legs agree but the invalid config is invisible in output. Sample gate itself validates `tileSize<=0` (`got 0` reason). | `parity.mjs:121-127,296-315` cf `sample-gate.mjs` tileSize check | P2 | Yes — treat non-positive tileSize / negative topRegions like fractional: push `tileSize must be a positive integer…` / `topRegions must be a non-negative integer…` reason, do not forward |
| G8 | Threshold ladder edges — fractional pixel budgets | Fractional `maxDiffPixels`/`maxChannelDiff`/`tolerance` accepted silently by both resolvers (`resolveSampleGateThresholds`, `resolveVisualDiffThresholds`); only `maxHotspotTiles` is integer-gated. `evaluatePixelGate` compares integer pixel counts against fractional limits (2 > 1.5 fails) — deterministic but undocumented; tolerance 4.5 vs integer channel deltas likewise. No false-green: fractional limits only ever tighten vs floor. | `sample-gate.mjs:328-340`; `report.mjs:127-139`; `png-diff.mjs:403-416` | P3 | No code change (document in help/JSDoc only) — tightening to integer-only would be a breaking resolver change for existing JSON inputs; the fail-closed direction is safe. Recorded as deliberate no-code decision |
| G9 | Report formats — visual HTML | `buildVisualDiffHtmlReport` never renders thresholds/thresholdVerdict (probe: no `threshold` substring) although MD prints `## Threshold verdict: pass/fail (hotspotTiles … / max …)` and JSON carries `thresholds`+`thresholdVerdict`. `formatNumber`/`formatRatio` leak `NaN`/`undefined` for non-finite diff stats (probe MD `| diffRatio | NaN |`); parity/matrix formatters use `n/a`. | `report.mjs:87-95,366-493` cf `:530-533`; `parity.mjs:153-155`; `matrix.mjs:567-573` | P2 | Yes — render threshold line in HTML summary when verdict present; `n/a` for non-finite in `formatNumber`/`formatRatio` (additive, MD cells change only for junk stats) |
| G10 | Report formats — parity pre-evaluated thresholds | `normalizePreEvaluatedRow` copies partial `thresholds` verbatim (probe: `{maxDiffPixels:5}` stays 1-key): summary echoes partial ladder, `thresholdsUniform:true` for single partial cell, and mixed partial-vs-full reports `uniform:false` though resolved ladders may be equal. M681 F11 resolved evidence-cell ladders; pre-evaluated rows (accepted API input) bypass resolution. | `parity.mjs:526,571-580` | P2 | Yes — resolve pre-evaluated `thresholds` via `resolveSampleGateThresholds({thresholds})` in normalizer (6-key echo, nulls preserved for junk); uniform compares resolved keys |
| G11 | Report formats — matrix HTML nulls | (Checked, holds) Null diffRatio/inkMass render `n/a` in both matrix HTML and MD; no `undefined`/`NaN` leak found. Kept as regression pin in new tests rather than a fix. | `matrix.mjs:621-633` | — | Test only |

## Checked and holding (no gap)

- M681 F1/F2/F4/F5/F7 parity CLI: `@file`, thresholds-JSON exit 2,
  input-file exit 2, mutual-exclusion refusals, canonical label, duplicate
  keys, input-overwrite guard — all present and tested
  (`parity-followups.test.mjs`).
- `sortMatrixCells` canonical tie-break + missing-viewport guard hold;
  parity fold determinism (reversed input → identical `stableStringify`)
  holds per existing tests.
- `exitCodeForSampleGateReport` requires `reasons.length===0`,
  `failedChecks` array, per-check `id` match (M681 F10 landed).
- Parity Markdown/HTML thresholds line + hotspot/ratio/tolerance columns
  landed (M681 F11); matrix Markdown has hotspot columns (HTML gap is G5).
- Aggregated top-regions ordering is deterministic under input reversal
  (probe) — no fix needed.

## Deferred (not localized / policy)

- Fractional pixel-budget thresholds (G8): document-only decision above.
- `baseline.mjs` parity entries: unchanged from M681 deferral — new
  baseline schema surface, dedicated mission.
- Single-sourcing `DEFAULT_VISUAL_DIFF_THRESHOLDS` vs sample-gate defaults:
  unchanged M681 deferral (values pinned by test).

## Phase 2 plan (all inside M695 scope)

- `tools/air-visual-diff/matrix.mjs` — G1 positional refusal, G2 alias
  conflicts (`--game`/`--games`, `--viewports`/`--viewport`), G3 numeric
  parse validation, G4 summary sort via guarded canonical order, G5 HTML
  sort + hotspot columns; help text for all.
- `tools/air-visual-diff/compare.mjs` — G2 `--report`/`--out` conflict,
  G3 numeric parse validation; help lines.
- `tools/air-visual-diff/parity.mjs` — G6 exit cross-check tightening,
  G7 tileSize/topRegions reason parity, G10 pre-evaluated threshold
  resolution; header/JSDoc touch where behavior text changes.
- `tools/air-visual-diff/report.mjs` — G9 HTML threshold line + `n/a`
  formatting for non-finite stats.
- `test/air-visual-diff/parity-tools-followups.test.mjs` — new focused
  tests, one mutation-tooth test per fix (reverting the fix turns it red),
  plus G11 regression pins and a reversed-input determinism pin for the
  matrix HTML/summary folds.

Backward compatibility: all changes are additive or tighten previously
silent/undefined behavior (extra positional ignored, alias last-wins,
NaN exit 1, HTML column addition, `n/a` for junk stats). No exported
signature changes; existing suites must stay green unmodified.
