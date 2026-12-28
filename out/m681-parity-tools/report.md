# M681 research: Air parity tools followups from M666 report

Baseline: worktree `wt-681` HEAD `76c760dc` (includes M666 `f847a646`), pure Node
`v24.15.0`, no Chrome, no cargo, no npm install. Directed baseline from `audit/`:
`node --test test/air-visual-diff/*.test.mjs test/air-gate/*.test.mjs`
→ **311 pass / 0 fail / 0 skipped, exit 0**.

Note on M666 deliverables: M666's research report existed only in
`wt-666/audit/out/m666-air-parity-tools/report.md` — `audit/.gitignore:3` ignores
`out/` and M666 commit `f847a646` carries only 4 code/test files. M681 force-adds
its single `report.md` path explicitly, matching M654 (`8f60f05a`) and M657
(`89c8ac57`). M666 review (`review-feat-air-gate-and-visual-diff-unified-parity-m666-rev-r1-r1.md`)
closed clean with two non-blocking notes: (1) malformed `--thresholds` JSON exits
1 with stack trace instead of usage exit 2; (2) per-cell `find` in `runParityReport`
matrix rebuild is O(n^2). Probes below confirmed both plus deeper defects.

Evidence: every finding below is 【代码实证】 — verified by reading code and running
pure Node probes in this worktree (capture paths exercised with injected fakes).

## Architecture mapped

- Parity cell/summary/CLI: `evaluateParityCell` (`tools/air-visual-diff/parity.mjs:152`),
  `buildParitySummary` (`:283`), `runParityReport` (`:502`), `buildParityFromMatrixResult`
  (`:579`), `parseParityArgs`/`formatParityHelp`/main (`:604-734`).
- Matrix fold & CLI: `runVisualDiffMatrix` parity fold (`tools/air-visual-diff/matrix.mjs:743-788`),
  `buildMatrixSummary` (`:425`), `sortMatrixCells` (`:205`), `parseMatrixArgs`/`formatMatrixHelp` (`:812-932`).
- Upstream gates: `evaluateSampleGate` (`tools/air-gate/sample-gate.mjs:774`),
  `resolveSampleGateThresholds` (`:298`), `exitCodeForSampleGateReport` (`:1229`);
  visual thresholds `report.mjs:34,113,156`; compare `compare.mjs:183-291,297-363,496-784`.

## Confirmed gaps

| # | Area | Confirmed gap (all reproduced) | Evidence (`audit/` relative) | Sev | In scope |
|---|------|--------------------------------|------------------------------|-----|----------|
| F1 | Unified pipeline — false-green visual leg | Supplied `visualReport` is trusted on `pass === true` alone (`parity.mjs:206`): schema, `ok`, non-empty `reasons`, and whether its diff passes the cell's parity ladder are ignored. `buildVisualDiffReport` without thresholds yields `pass:true, thresholds:null` even with 1 diff pixel (`report.mjs:114,316`), and compare passes `thresholds` only when `opts.thresholds` is set (`compare.mjs:746`). So `matrix --parity` with `--tolerance 4` (or no `opts.thresholds`) trusts compare's `pass:true` on the visual leg instead of parity's resolved ladder. `visualReport` with `schema:'bogus/9'` also yields `visualPass:true` (reproduced). | `parity.mjs:159-162,206`; `compare.mjs:746`; `report.mjs:113-114,316` | P1 | Yes — verify `schema`, `ok`/`reasons` consistency, and evaluate resolved parity pixel ladder on the visual leg from bytes/diff when available (never turn `visualReport.pass===false` green) |
| F2 | Unified pipeline — broken matrix join | `runParityReport` looks up rows via `(r.label \|\| '') === (cell.label \|\| '')` (`:518`), but `normalizeParityCellInput` sets `cell.label = null` when omitted (`:461`) while `evaluateParityCell` derives `row.label = '8x8@1'` (`:154-156`). Default inputs never match: `matrix.pass=false`, cell `pass:false`, `reasons:[]` while `summary.pass=true` and exit code 0 (reproduced). Lookup is also O(n^2) (reviewer note 2). | `parity.mjs:461,516-535` | P1 | Yes — canonicalize label at input normalization; O(1) Map keyed by cell index/canonical identity |
| F3 | Unified pipeline — embedded matrix semantics | `runParityReport`'s returned `matrix` rebuilds a pixel-only matrix (`report.pass = row.visualPass`, `reasons` filtered to `visual:`), so a sample-only failure yields `matrix.pass:true` alongside `summary.pass:false`. That matches `buildMatrixSummary` being pixel-only, but callers can mistake `result.matrix.pass` for the unified verdict (JSDoc at `:495-497` just says "rebuilt `air-visual-diff-matrix/1` summary"). | `parity.mjs:495-497,523-534` | P2 | Yes — clarify JSDoc + help that `result.matrix` is the visual-only matrix rebuild; unified verdict is `summary` |
| F4 | Unified pipeline — identity & duplicates | (a) Two different viewports `'1000x900@1'` and `'800x600@1'` without explicit `label` collide on key `` `${gameId}\|` `` and throw `duplicate parity cell` (reproduced). (b) `{viewport:'8x8@1'}` (label null) and `{viewport:'8x8@1', label:'8x8@1'}` pass duplicate check yet produce identical `(gameId, label)` rows (reproduced). (c) Direct `evaluateParityCell` with string `viewport:'8x8@1'` yields `label:null, viewport:'8x8@1'` (reproduced). | `parity.mjs:154-156,446-473,485-490` | P1 | Yes — canonical label from normalized viewport when omitted; duplicate key on `(gameId, canonical label)` |
| F5 | Unified pipeline — path guard gaps | `runParityReport` checks only string canonical equality among its 3 outputs (`:555-562`); unlike `compare.mjs:216-230` it does not check inode/hardlink identity between outputs, nor protect the input file (`--input-file` / `--input @file`) from being overwritten by `--report`/`--out-dir` (path or hardlink alias). `opts.gameId` passed to guard is undefined for multi-game inputs so `protectedVisualDiffInputDirs` defaults protection to `brick-breaker` only, though `gameDir`/`gamesRoot` dirs are still protected. | `parity.mjs:541-562`; cf. `compare.mjs:216-230,279-289` | P2 | Yes — pass input file path into `runParityReport` options (`inputFilePath`) for overwrite/hardlink guard; add `sameExistingFile` inode check across targets |
| F6 | Unified pipeline — gameId validation | `normalizeParityCellInput` accepts any non-blank string `gameId` (e.g. `'../bad'`) without `validateGameId` (`:448`), so invalid ids reach `evaluateParityCell`/`worstCell` instead of exit-2 usage refusal. | `parity.mjs:448-460` (cf. `validateGameId` `serve-sample.mjs:241`) | P3 | Yes — validate via `validateGameId`, wrap as `UsageConfigError` |
| F7 | CLI docs/help & exit codes | (a) Help advertises `--input <json\|@file>` (`:647`) but main treats `options.input` literally (`:681`): `--input @file.json` exits 2 on JSON parse (reproduced). (b) Bare `JSON.parse(options.thresholdsJson)` at `:702` throws `SyntaxError` → exit **1** + stack trace instead of documented 2 (reproduced; reviewer note 1). (c) Unreadable `--input-file` (`fs.readFileSync` ENOENT `:679`) exits **1** + stack trace instead of 2 (reproduced; cf. `sample-gate.mjs:133`). (d) `--input` + `--input-file` both given silently prefers file (`:678`) instead of usage refusal; >1 positional silently ignores extras (`:638-641`). (e) Help omits `--game-dir`, `--games-root` (parsed at `:627-628`), omits that only `--thresholds` JSON (not scalar `--tolerance` etc.) sets thresholds, and doesn't state that default ladder is strict-zero while `visualReport` from compare may have `thresholds:null`. (f) `matrix.mjs` `--parity-report` etc. without `--parity` are accepted then silently ignored (`matrix.mjs:841-844` vs `:307,325,749`). (g) `matrix.mjs` help omits that `--parity` with `--pairs`/`--no-air` fails every cell closed (reproduced offline: fails 5 runner-backed checks, exit 1). | `parity.mjs:621-657,678-703,724-728`; `matrix.mjs:841-844,901-904` | P1 (help) / P2 (exit codes) | Yes — implement `@file` (strip `@`, read; failure → `UsageConfigError` exit 2); wrap `--thresholds` parse and `--input-file` read in `UsageConfigError`; refuse `--input`+`--input-file` together and >1 positional; complete both help texts; refuse `--parity-*` paths without `--parity` |
| F8 | CLI consistency — compare positional | `parseCompareArgs` leaves `positional` unparsed into `options.outDir` and never refuses `out/b` + `--out-dir out/a`; `resolveCompareOutputPaths` silently prefers `opts.outDir` (`compare.mjs:186-189`) — both `matrix.mjs:879-884` and `parity.mjs:638-641` refuse this. `formatCompareHelp` at `:376` also omits the positional alias. (`matrix.mjs:809-810` JSDoc claim that `--original`/`--air` throw was checked and holds via unknown-argument throw.) | `compare.mjs:186-189,360-362,376` | P3 | Yes — refuse positional + `--out-dir` in `parseCompareArgs` and document positional alias in `formatCompareHelp` |
| F9 | Deterministic summaries — tie order & throws | (a) `sortMatrixCells` breaks ties only by `label` (`matrix.mjs:222-224`); tied pre-evaluated rows via `buildParitySummary` (accepted at `parity.mjs:287`) produce order-dependent `cells`, `reasons`, `worstCell`: `buildParitySummary([r1,r2])` ≠ `[r2,r1]` (reproduced). (b) Pre-evaluated failed row without `reasons` throws `TypeError: row.reasons is not iterable` at `:304` (reproduced). (c) `buildParitySummary` `reasons` dedup uses `reasons.includes(r)` inside loop (`:305`) → O(n^2) when many failed rows share messages. (d) `buildParityHtmlReport` renders `s.cells` unsorted (`:380`) whereas Markdown sorts (`:346`). (e) `summarizeSampleGateReport` `failedChecks` (`:131-133`) trusts upstream list order (not sorted) and filters to `SAMPLE_GATE_CHECK_IDS` — an inconsistent upstream `failedChecks:['bogus']` with all checks `pass:false` yields `failedChecks:[]` and `pass:false`, and `reasons` can be empty for failed summary. | `matrix.mjs:205-226`; `parity.mjs:131-140,287-307,332-335,380` | P2 | Yes — canonical tie-break by stable serialization of row; default `reasons` array safely; `Set` dedup (preserving first-seen sorted order); sort cells in HTML; normalize `failedChecks` deterministically from checks when inconsistent and sort |
| F10 | Deterministic summaries — exit-code & gate cross-checks | `exitCodeForParityReport` (`:416-427`) returns 0 for `cellCount:99` on a 1-cell passing summary, and for `cells[0].sample.failedChecks = undefined` (both reproduced). `summarizeSampleGateReport` passes when `g.pass/ok` true and `exitCodeForSampleGateReport(g)===0`; `exitCodeForSampleGateReport` (`sample-gate.mjs:1229-1238`) checks `Array.isArray(check.reasons)` but NOT `check.reasons.length === 0`, so a tampered gate report with `checks.sample = {id:'sample',pass:true,reasons:['boom']}`, `pass:true, ok:true, failedChecks:[]` returns exit 0 (static proof at `:1235`; `evaluateSampleGate` itself always sets `pass = reasons.length === 0` at `:717`, so real reports are unaffected and tightening cannot break valid gates). `exitCodeForParityReport` also never checks `summary.failedChecks` is empty array or per-cell `sample.pass`/`sample.checks[id].pass`. | `parity.mjs:416-427`; `sample-gate.mjs:717,1229-1238` | P2 | Yes — require `cellCount === cells.length`, `failedChecks` empty array, per-cell `sample.pass === true`, `sample.failedChecks` array length 0, and `check.pass === true` for every check; tighten `exitCodeForSampleGateReport` to require `check.reasons.length === 0` |
| F11 | Threshold ladder reporting | (a) Summary `thresholds` (`:309-311`) echoes raw partial `{ ...opts.thresholds }` (e.g. `{"maxDiffPixels":5}` missing other keys) instead of the resolved ladder cells actually applied, and when cells have different thresholds silently reports `sorted[0].thresholds` with no mixed-indicator (reproduced). (b) Row `thresholds` (`:270`) falls back to raw `DEFAULT_SAMPLE_GATE_THRESHOLDS` when gate threw, ignoring resolved partial overrides. (c) Row `visual` (`:260-269`) carries only `schema/identical/diffPixels`; omits `diffRatio`, `inkMass`, `maxChannelDiff`, `hotspotTiles`, `tolerance`, and threshold-ladder verdict (`pass`/`checked`), so Markdown/HTML (`:357-364,380-387`) show `diffPixels` with zero threshold numbers, zero `diffRatio`/`inkMass`/`hotspotTiles`, and never print the thresholds section at all in `.md` or `.html` (`thresholds` only in JSON). (d) `row.sample.checks` (`:126-129`) drops `status` (`skipped` vs `evaluated` for visual leg indistinguishable) and drops reason text (only `reasonCount` kept, though failed reasons are lifted into `row.reasons`). (e) `normalizeParityCellInput` drops `pixelThresholds` (`sample-gate.mjs:303` supports it) and `requireVisual`, and `evaluateParityCell` rebuild tolerance (`:165-167`) ignores `pixelThresholds.tolerance` and `opts.tolerance` vs `input.tolerance` precedence mismatches between rebuild and `evaluateSampleGate` (rebuild uses `c.thresholds.tolerance ?? c.tolerance`, sample gate resolves `input.thresholds.tolerance` then `input.tolerance` then `opts.tolerance` — `c.tolerance` is passed as `opts.tolerance` to sample gate so `opts.tolerance` wins in sample gate while rebuild used `c.thresholds.tolerance`! Reproduced mismatch path when both given and differ). | `parity.mjs:165-176,219-236,260-270,309-311,357-364,380-388,446-473` | P2 | Yes — resolve summary `thresholds` via `resolveSampleGateThresholds` (resolved 6-key object) + `thresholdsUniform` boolean; unify one resolved cell ladder used by BOTH visual rebuild and sample gate (`resolveSampleGateThresholds` once, pass resolved `thresholds` to both so tolerance/tileSize/topRegions cannot diverge); add additive `diffRatio/inkMass/maxChannelDiff/hotspotTiles/tolerance/hotspotMax` to `row.visual`, `status` to `row.sample.checks[id]`, render a Thresholds line + per-cell hotspot/ratio/tolerance columns in Markdown/HTML |
| F12 | Threshold/mask pipeline parity | `matrix --parity` accepts `maskRegions` (forwarded to compare's pixel diff so visual passes with diffPixels=0 on masked diff) but `evaluateSampleGate` has no mask support and computes unmasked diff (`sample-gate.mjs:1112`), failing the sample visual leg on masked pixels — while `buildParityFromMatrixResult` drops `opts.maskRegions` silently. Parity never surfaces why the two legs disagree on masks. | `matrix.mjs:674,746-755`; `parity.mjs:219-236,594-599`; `sample-gate.mjs:1112-1116` | P2 | Yes — do NOT relax sample gate; surface explicit parity reason when `maskRegions` non-empty (`sample gate visual check evaluates unmasked pixels; parity masks not supported`) so the failure is self-explanatory |

## Deliberately deferred (not localized / policy decision)

- `baseline.mjs` parity entries (M666 follow-up): new baseline schema surface; defer to a
  dedicated mission owning baseline compatibility.
- Single-sourcing `DEFAULT_VISUAL_DIFF_THRESHOLDS` by importing `sample-gate.mjs` into
  `report.mjs`: keep existing values + pin test (`parity.test.mjs:98-100`); avoids new
  cross-directory import in `report.mjs`.
- Making sample gate accept `maskRegions` or pass masked pixels: would relax pixel gate
  semantics — rejected (hard constraint: thresholds never relaxed).
- Offline `--pairs` + `matrix --parity` failing runner-backed checks: intentional
  fail-closed behavior, fixed in docs/help only (F7g).

## Phase 2 scope & compatibility plan

Files to touch (all inside scope):
- `audit/tools/air-visual-diff/parity.mjs` — F1–F7, F9–F12 fixes; update header/JSDoc.
- `audit/tools/air-visual-diff/matrix.mjs` — F7f/F7g help & flag refusal, F9 tie-break
  canonical serialization fallback in `sortMatrixCells` only for exact key ties,
  pass `maskRegions` flag context so F12 reason is emitted.
- `audit/tools/air-visual-diff/compare.mjs` — F8 positional conflict refusal + help line.
- `audit/tools/air-gate/sample-gate.mjs` — F10 `exitCodeForSampleGateReport` requiring
  `check.reasons.length === 0` (real gate reports always satisfy this: `makeCheck` sets
  `pass: reasons.length === 0` at `:717`).
- `audit/test/air-visual-diff/parity-followups.test.mjs` — new focused test file with
  mutation teeth (each fix has a test that fails if the fix is reverted) and anti-quadratic
  check on `buildParitySummary`.

Backward compatibility notes checked against existing `parity.test.mjs`:
- `LOOSE` has `tolerance:0` and all 6 keys; `identicalCell` omits thresholds (strict zero).
  Unifying resolved ladder via `resolveSampleGateThresholds({ thresholds: c.thresholds }, { tolerance: c.tolerance, tileSize: c.tileSize, topRegions: c.topRegions })` must keep `c.tolerance` semantics:
  in existing `evaluateParityCell`, `c.thresholds` is passed both as input `thresholds` and
  `options.thresholds`, and `c.tolerance` as `options.tolerance` — sample gate applies
  `opts.tolerance` last (`sample-gate.mjs:326`), so `c.tolerance` already wins for sample gate.
  Using `resolveSampleGateThresholds(c, { tolerance: c.tolerance })` (input `c` includes
  `c.thresholds`, `c.pixelThresholds`, `c.tolerance`, and scalar top-level keys) gives one
  resolved ladder for both legs; pass resolved `{ ...resolved.thresholds }` plus resolved
  tileSize/topRegions to `computeVisualDiff` and to `evaluateSampleGate` so they never
  disagree on tolerance. Existing `parity.test.mjs` passes `tolerance` only in `LOOSE` (0),
  so its expectations remain green.
- `row.sample.checks` keys stay `pass`/`reasonCount` with additive `status`.
- `row.thresholds` remains a plain 6-key object of numbers (`null` on invalid input values).
- `summary.thresholds` becomes resolved 6-key object: existing tests never assert partial
  `summary.thresholds` (verified by grep). `worstCell` format `${gameId}|${label}` unchanged.
- `matrix.mjs` `sortMatrixCells` canonical tie-break only applies when `(gameId, w, h, dpr, label)`
  all tie — never changes ordering of distinct matrix cells (preserves `matrix.test.mjs`).
