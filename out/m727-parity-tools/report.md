# M727 follow-ups after M695 (visual-diff / gate tools)

Baseline: `tower-base-20261224` `48459b56` (includes M695 fix `9eea33b8`).
Pure Node `node --test`, no Chrome/cargo. Directed baseline from `audit/`:
`test/air-visual-diff/*.test.mjs test/air-gate/*.test.mjs` **335/335 exit 0**
before changes. M714 is a real-Chrome recheck survey (no code changes);
its ranked gaps live in layout/runtime/boot scopes, so this mission fixes
the remaining in-scope tool gaps found by fresh pure-Node probes in the
same four themes as M695. Evidence: 【代码实证】unless noted.

## Confirmed gaps fixed

| # | Area | Gap (reproduced) | Fix |
|---|------|------------------|-----|
| H1 | CLI numerics (compare/matrix) | `--tile-size 0/1.5`, `--top-regions -1`, `--max-hotspot-tiles 1.5`, `--timeout-ms abc/0`, `--settle-ms -1`, `--min-frames 0`, `--width abc/800.5` parsed silently (`Number('')===0` for `--flag=` too); downstream validators used bare names (`tileSize`, `width`) so parse errors were invisible until run. | `consumePositiveIntNumber`/`consumeNonNegativeIntNumber` in `compare.mjs` + `matrix.mjs` mirror downstream labels (`width`, `tileSize`, `timeoutMs`…); empty-string guard; hotspot budget integer-gated. |
| H2 | CLI (sample-gate) | `parseSampleGateArgs` accepted `>1` positional (second silently dropped), positional+`--out-dir` (silent), `--out`+`--report` (last-wins), and `NaN` numerics (`--max-diff-pixels abc`, `--tolerance 300`, `--width abc`) — the only parser without M695 G1–G3 treatment. | Same numeric helpers + tolerance `[0,255]`; refuse `>1` positional, positional/`--out-dir` conflict, `--out`/`--report` conflict; help lines added. |
| H3 | Exit cross-check (parity) | `exitCodeForParityReport` returned 0 for: `thresholds` array/`{}`/null-valued/tolerance 300/hotspot 1.5, missing `thresholdsUniform`, non-array `reasons` (summary+cell), missing/null `visual`, check `reasons` nonempty, cell `ok:false`, wrong/missing `schemaVersion`. | Require plain-object 6-key finite ladder (tolerance ≤255, integer hotspot), `thresholdsUniform===true`, `schemaVersion`, array-empty reasons, `cell.ok`, present `visual`, check reasons empty. |
| H4 | Exit cross-check (sample-gate) | `exitCodeForSampleGateReport` returned 0 for wrong schema, nonempty top `reasons`, missing/invalid `thresholds`, extra unknown failing checks. | Require `SAMPLE_GATE_SCHEMA`, array-empty `reasons`, finite 6-key ladder, no extra check keys. |
| H5 | Exit cross-check (browser-gate) | `exitCodeForReport({ok:true,gates:[{id:'a',pass:true}]})` returned 0 (pinned in test); duplicates, unknown ids, missing canonical gates, wrong schema also returned 0. | Require `BROWSER_GATE_SCHEMA`, exact `BROWSER_GATE_IDS` set, no duplicates/extras. Test fixture updated to canonical shape. |
| H6 | Report formats (HTML headers) | Matrix/parity HTML `<p>` headers used `String(...)` and leaked `undefined`/`NaN` for junk summaries (MD used `n/a`); visual HTML/MD already safe. | Route header counts through `formatMatrixNumber`/`formatNum` (`n/a`). |
| H7 | Baseline parse | `parseBaseline` kept string stats verbatim (`"diffPixels":"9"`) and `serializeBaseline` re-echoed junk; `compareToBaseline` then silently mismatched. | Refuse non-integer/string/negative stats (`diffPixels`/`hotspotTiles` integer ≥0, ratios finite ≥0; `null` allowed). |

## Checked and holding (no code change)

- M695 G1–G7/G9/G10 fixes + `sortMatrixCells` guards hold; matrix fold
  determinism and HTML sorting hold.
- Fractional `maxDiffPixels`/`tolerance` in resolvers (M695 G8 deliberate
  no-code decision) unchanged: fail-closed direction only.
- M714 gaps (boxhead zero-height clip, stage viewport, SVG plan,
  `shapeDiagnosticsSummary` omission) are out of scope here
  (layout/runtime/boot/sample-runner); no tool-string changes needed.
- Real builder outputs stay green under tightened exit checks
  (`evaluateParityCell`/`evaluateSampleGate`/`runBrowserGate` shapes
  verified); only forged/hand-made summaries flip to exit 1.

## Directed tests

From `audit/`: `node --test test/air-visual-diff/*.test.mjs test/air-gate/*.test.mjs`
— **342/342 pass, 0 fail, exit 0** (baseline 335 + 7 new `m727-followups`
tests; two existing fixtures updated to canonical shapes/messages).
No Chrome launched; nothing written to `reports/`.
