# M636 Air visual-diff pipeline and reporting followups

Base `54fea890` (branch tip at mission start). Scope read (read-only):
`tools/air-visual-diff/{capture,compare,diff,matrix,report}.mjs`,
tests `test/air-visual-diff/*.test.mjs`, external caller
`tools/air-gate/sample-gate.mjs` + gate `tools/air-gate/png-diff.mjs`,
prior study `out/m608-air-visual-diff-study/report.md`.
Baseline: `node --test test/air-visual-diff/*.test.mjs` (audit dir)
102/102 exit 0 pre-change. No Chrome, no cargo, no npm install.

## Confirmed gaps (pre-change) and disposition

| # | Gap | Evidence (pre-change) | Sev | Fix in scope |
|---|-----|------------------------|-----|--------------|
| G1 | No threshold ladder: `buildVisualDiffReport` `pass` meant only "pipeline clean"; numeric budgets existed only in the sample gate (`DEFAULT_SAMPLE_GATE_THRESHOLDS` all-zero + `evaluatePixelGate`). | `report.mjs:147-165`, `171` (`pass: reasons.length === 0`); `sample-gate.mjs:178-185` | P1 | **Yes, done** -- opt-in ladder in `report.mjs` mirroring sample-gate keys/defaults, reusing `evaluatePixelGate`; no thresholds supplied = `thresholds:null`, `thresholdVerdict:null`, pass semantics unchanged. |
| G2 | No cross-cell top-region aggregation: matrix summary kept counts only; per-cell `topRegions` never rolled up. | `matrix.mjs:375-439` (pre-change) | P2 | **Yes, done** -- `aggregateTopRegions` (`diff.mjs:475`) + `aggregatedTopRegions`/`totalHotspotTiles` in summary. |
| G3 | No Markdown summary: JSON + HTML only; PR/ledger consumers had no stable `.md` rollup. | `report.mjs` (HTML only), `matrix.mjs` (JSON/HTML only) | P2 | **Yes, done** -- `buildVisualDiffMarkdownReport` (`report.mjs:501`), `buildMatrixMarkdownReport` (`matrix.mjs:536`); written as `report.md` / `matrix-report.md` behind the same path guards. |
| G4 | No baseline storage helpers: accepted reports could not be frozen/compared without ad-hoc scripts; no guarded write path. | no `baseline.mjs`; writes only via compare/matrix guards | P2 | **Yes, done** -- new `baseline.mjs` (`air-visual-diff-baseline/1`): build/serialize/parse/write/read/compare; writes reuse `assertVisualDiffPathAllowed` + matrix/per-cell alias refusal. |
| G5 | Deterministic ordering hole: cell comparator lacked a label tie-break; equal (game,W,H,dpr) rows kept sort-input order. | `matrix.mjs:188-193` (pre-change) | P3 | **Yes, done** -- `compareCells` gains label tie-break; exported `sortMatrixCells` copy-sorts (game,W,H,dpr,label), used by the Markdown builder. |

Solid as-is (no gap): per-cell fail-closed compare, output/collision/
alias guards, deterministic `topRegions` tie-break in `diff.mjs`,
byte-stable `stableStringify`, sequential matrix (slot discipline).

## Implemented (additive, inside scope only)

1. `tools/air-visual-diff/diff.mjs` -- `countHotspotTiles` (malformed-safe),
   `aggregateTopRegions(cells, limit=100)` sorted diffPixels desc,
   maxChannelDiff desc, inkMass desc, then (gameId,label,row,column,index).
2. `tools/air-visual-diff/report.mjs` -- `VISUAL_DIFF_THRESHOLD_KEYS`,
   `DEFAULT_VISUAL_DIFF_THRESHOLDS` (all-zero, sample-gate parity),
   `resolveVisualDiffThresholds` (unknown/invalid = fail-closed problems,
   sanitized echo), `evaluateVisualDiffThresholds` (pixel gate via
   air-gate `evaluatePixelGate` + hotspot budget + tolerance agreement).
   Report gains `summary.hotspotTiles`, `thresholds`, `thresholdVerdict`;
   ladder reasons fold into `reasons`/`pass` only when thresholds given.
   `buildVisualDiffMarkdownReport` (pipe/newline-escaped cells).
3. `tools/air-visual-diff/matrix.mjs` -- `sortMatrixCells`,
   `buildMatrixMarkdownReport`; summary gains per-cell `hotspotTiles`/
   `topRegionCount` (label derived from viewport when absent),
   `totalHotspotTiles`, `aggregatedTopRegions`; `markdownPath`
   (`matrix-report.md`) resolved, collision-claimed, written; thresholds
   forwarded to every cell; CLI `--markdown`, `--max-diff-pixels`,
   `--max-diff-ratio`, `--max-channel-diff`, `--max-ink-mass`,
   `--max-hotspot-tiles`.
4. `tools/air-visual-diff/compare.mjs` -- `markdownPath` (`report.md`)
   in resolve/guard/write/return/CLI summary; threshold flags as in
   matrix; ladder tolerance aligned to `--tolerance` (`{tolerance, ...opts.thresholds}`
   spread order: explicit tolerance option wins, matching sample-gate).
5. `tools/air-visual-diff/baseline.mjs` (new) -- `baselineCellKey`,
   `buildBaseline` (reports/cells/matrix summary flattening), deterministic
   `serializeBaseline`/`parseBaseline`, guarded `writeBaseline`/`readBaseline`,
   `compareToBaseline` (`match`/`drift`/`missing`, fail-closed).
6. `test/air-visual-diff/report-followups.test.mjs` (new, 11 tests) --
   ladder edges (opt-in, strict/loose, tolerance mismatch, unknown keys),
   Markdown determinism/escaping, hotspot tolerance, aggregation order
   invariance, matrix Markdown + threshold forwarding, args parsing,
   baseline round-trip/drift/missing/guards, identical-image strict pass.

Backward compat: all pre-existing signatures keep meaning; new report
fields are additive (`deepEqual` on whole reports in the corpus unaffected
except `summary` gains `hotspotTiles` -- verified by the green suite);
`runVisualDiffMatrix` return gains `markdown`; compare return gains
`markdown` + `outPaths.markdownPath`. No gate numbers relaxed: defaults
are the sample gate's all-zero budgets; pixel checks reuse
`evaluatePixelGate` verbatim.

## Verification

- `node --test test/air-visual-diff/*.test.mjs` (worktree audit dir):
  **113/113 pass, exit 0** (102 pre-existing + 11 new).
- Mutation teeth: disabling threshold-reason folding in
  `buildVisualDiffReport` (`if (false && thresholdVerdict)`) turns the
  followups suite red (matrix threshold-forwarding assertion 0 !== 1);
  restored file re-verified 11/11.
- `node --check` clean on all `tools/air-visual-diff/*.mjs`; imports are
  relative + `node:` builtins only (src rule: zero bare `node:` additions
  beyond existing style in `report.mjs`/`baseline.mjs` -- both use
  `node:fs`/`node:path`/`node:crypto` only).

## Self-review

1. Mission mapped: G1 ladder, G2 aggregation, G3 Markdown, G4 baseline,
   G5 ordering -- each landed with focused tests; report under
   `out/m636-air-visual-diff/` (this file); directed tests green.
2. Edge matrix: null/empty diff, malformed tiles, unknown threshold keys,
   NaN-ish values, empty matrix, missing baseline entry, drift, identical
   images, escaped markdown cells -- all covered; empty current-vs-baseline
   fails closed (`pass:false`, zero cells inspected).
3. Anti-quadratic: aggregation is collect+sort (O(n log n) over regions);
   `compareToBaseline`/`buildBaseline` use Map lookups; existing
   1500-cell linear guard still green.
4. Backward compat: opt-in thresholds; additive JSON/Markdown fields;
   single-cell/matrix default outputs unchanged plus new `.md` siblings.
5. Mutation teeth: see Verification (threshold folding mutation red).
6. Header/JSDoc: module headers updated for new exports; `compare.mjs`
   header Outputs paragraph not extended -- follow-up nit only.
7. Hygiene: diff confined to scope dirs; LF (Edit tool); no build outputs
   staged; `capture.mjs` untouched.

## Follow-ups (not done here)

- FU1: run one real multi-game capture sweep with thresholds recorded as
  parity evidence (browser window, slot discipline; pure-Node gate stays).
- FU2: promote baselines to a checked-in fixture once a real sweep lands;
  keep `out/` baselines local until then.
- FU3: `--jobs N` bounded concurrency once per-cell slot/lock accounting
  supports it (sequential by design, per M608 G5).
