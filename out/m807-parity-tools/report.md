# M807 follow-ups after M727 (visual-diff / gate tools)

Baseline: `tower-base-20261224` `d63132be` (includes M727 `a45dad25`).
Pure Node `node --test`, no Chrome/cargo. Directed baseline from `audit/`:
`test/air-visual-diff/*.test.mjs test/air-gate/*.test.mjs` (includes the
new `m807-followups` file) — **347/347 exit 0** after changes
(M727 baseline 342 + 5 new M807 tests). Every gap below was reproduced
with a pure-Node probe in this worktree before fixing. 【代码实证】unless noted.

## Confirmed gaps fixed

| # | Area | Gap (reproduced) | Fix |
|---|------|------------------|-----|
| W1 | CLI numerics (capture) | `parseCaptureArgs` was the only visual-diff parser without M695 G3 / M727 H1 treatment: `--width abc/0/800.5`, `--dpr -1/0`, `--timeout-ms abc/0`, `--settle-ms -1` parsed silently (`Number(next())` with no validation); downstream `positiveInt`/`positiveNumber` then silently fell back to defaults, so a typo'd viewport/timing never surfaced. `--width=` (empty inline) fell through to consuming the *next* argv token (`--height 900` → `width=NaN`, `900` became a positional). | Mirror compare/matrix helpers in `capture.mjs`: `width`/`height`/`timeoutMs` positive-integer, `settleMs` non-negative-integer, `dpr` finite `>0` (fractional DPR like 1.5 stays valid); empty `--flag=` is `missing value`; help advertises ranges. |
| W2 | CLI positional/alias (capture) | `parseCaptureArgs` accepted `>1` positional (main used only `[0]`, silently dropping the rest), positional + `--out` (positional silently ignored), and repeated `--out` (last-wins) — matrix/compare/parity all refuse these. | Refuse `>1` positional, positional+`--out`, and repeated `--out` in `parseCaptureArgs`; help line added. |
| W3 | Exit cross-check (browser-gate) | `exitCodeForReport` returned 0 for forged greens: a gate with `pass:true` but nonempty `reasons`, missing/non-array `reasons`, `status:'skipped'` with empty reasons, unknown `status`, or a top-level `pass:false` alongside `ok:true` + passing gates. Real `makeGate` sets `pass` from reasons (`pass = reasons.length===0` for evaluated gates; skipped gates carry their skip reason), so tightening cannot break real reports. | Require `reasons` array on every gate; evaluated/missing-status gates must have empty reasons, `skipped` gates must carry a nonempty skip reason, unknown status refused; top-level `pass` (when present) must be `true`. |
| W4 | Exit cross-check (sample-gate) | `exitCodeForSampleGateReport` returned 0 for: `thresholds` carrying an extra unknown key, and a check with `status:'failed'` (or any unknown status) flipped to `pass:true` with empty reasons. Real checks always set `status:'evaluated'` (or `'skipped'` for the visual leg with empty reasons). | Refuse unknown threshold keys (exact 6-key ladder, mirroring parity H3); refuse `status:'failed'`/unknown status on any check; `skipped` with empty reasons stays green (real visual leg). |

## Checked and holding (no code change)

- M727 H1–H7 + M695 G1–G10 fixes hold (342 prior tests green unmodified).
- Compare/matrix/parity/sample-gate parsers already refuse empty inline,
  bad numerics, `>1` positional and alias conflicts (probed) — capture was
  the sole outlier, now aligned.
- `evaluateDiagnosticsGate`/`evaluateRenderRunGate`/`evaluatePixelGate`/
  `strictRecallPass` fail closed on null/NaN/missing inputs (probed) — no
  forged-green path found.
- `exitCodeForParityReport` (M727 H3) already refuses the browser/sample
  forged shapes probed here; only browser-gate (W3) and sample-gate (W4)
  had the residual `reasons`/`status`/extra-key holes.
- Repeated scalar flags (`--out-dir` twice, `--game` twice) in
  compare/matrix/parity/sample parsers remain last-wins — consistent
  across all five parsers, treated as accepted CLI convention rather than
  a silent-alias hazard (the hazard cases are the documented alias pairs,
  which all refuse). Recorded as a deliberate no-code decision.

## Directed tests

From `audit/`: `node --test test/air-visual-diff/*.test.mjs test/air-gate/*.test.mjs`
— **347/347 pass, 0 fail, exit 0** (342 prior + 5 new `m807-followups`
tests; no existing test modified). No Chrome launched; nothing written
to `reports/`.
