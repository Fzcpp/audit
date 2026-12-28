# M622 — air-sample-runner present diagnostics accuracy (research report)

Base: tower-base-20261224 @ wt-622 (`c07d7a6a`). Pure Node static research;
no Chrome launched, no browser-dynamic reproduction in this mission.
Evidence labels per audit `AGENTS.md` §1. All `run-sample.mjs` line refs are
`audit/tools/air-sample-runner/run-sample.mjs` unless prefixed otherwise.

## Background: what M609 changed (boot side, out of this scope)

- M609 (`0b9a6c4e`): rendered `webgl2-3d` frames now count into
  `frames.sharedGlFrames` and `frames.sharedGlPresentedFrames`
  (= presenter presents + shared-context frames), shared context flushed once
  per rendered frame; boot-owned WebGL2 default became
  `preserveDrawingBuffer: true`. Header note `audit/src/air-web-boot/boot.mjs:198`.
- Counters live at `boot.mjs:3335-3344` (`renderCalls`, `renderedFrames`,
  `uploadCalls`, `uploadedFrames`, `presentCalls`, `presentedFrames`,
  `sharedGlFrames`, `sharedGlPresentedFrames`, `presentSkipped`,
  `presentErrors`). By construction `uploadedFrames`/`presentedFrames` stay 0
  in `webgl2-3d`: `uploadMainCanvas` early-returns `reason:'mode'`
  (`boot.mjs:2063`) and `presentInsideFrame` same (`boot.mjs:2102`).
- M609 report (`audit/out/m609-boxhead-webgl-present/report.md`, follow-up):
  "Consider surfacing `sharedGlPresentedFrames` in the sample runner report
  schema (tools scope) so future parity runs do not depend on the presenter
  counters alone." 【代码实证】

## Confirmed gaps

| # | Sev | Gap | Evidence | Fixable in scope |
|---|-----|-----|----------|------------------|
| G1 | high | Runner report drops M609 split counters; `webgl2-3d` still reads `presentedFrames=0`/`uploadedFrames=0` | `shapeDiagnosticsSummary` copies only `renderedFrames/renderCalls/uploadedFrames/presentedFrames` (`run-sample.mjs:454-457`); zero `sharedGl` refs in `tools/air-sample-runner/` + `test/air-sample-runner/` (grep) | Yes — additive fields |
| G2 | med | Present failures invisible in report: `presentErrors` (cumulative throw count, `boot.mjs:1967`) and `presentSkipped` (`boot.mjs:2152`) never copied; assertion attribution impossible from `report.json` alone | `run-sample.mjs:454-457` (above); persistent present throw rethrows as frame error (`boot.mjs:2447-2451`) so `diagnostics.errors` usually also fails the report (`run-sample.mjs:537-541`) — but a transient/logged-only path cannot be confirmed without a browser run | Record-only now; fail-gate needs browser evidence (follow-up) |
| G3 | med | Viewport/DPR CLI silently falls back on junk: `--width abc`, `0`, `-5`, `100.7`, `--dpr 0` become defaults with exit 0, no warning | `parseSampleArgs` does bare `Number(next())` with no validation (`run-sample.mjs:242-246`); downstream `positiveInt/positiveNumber` fallbacks (`run-sample.mjs:95-103`); contrast `--script-errors` which throws (`run-sample.mjs:247-254`) | Yes — throw usage error at parse (exit-2 path already exists, `run-sample.mjs:1147-1151`) |
| G4 | low | Stale header wording: screenshot helper still describes "the default `preserveDrawingBuffer: false`" for boot-owned contexts, superseded by M609 boot default | `screenshot.mjs:5-12`; M609 default at `boot.mjs` `BOOT_WEBGL2_CONTEXT_ATTRIBUTES`; runner override still forces true via `browser-boot.mjs:1033-1037` + `runner-page.mjs:24,101` | Yes — doc tweak |
| G5 | low-info | Counter snapshot timing: report frames are re-read by the late poll AFTER screenshot waits, so counters are "at late poll", not "at capture instant" | poll→probe→screenshot→late-poll merge (`run-sample.mjs:903-946`, diagnostics replaced at `:936`); screenshot wait is double-rAF (`screenshot.mjs:24-25`), CDP `fromSurface:true` (`screenshot.mjs:119-123`) | No code change (documented behaviour; late poll intentionally catches post-ready errors) |

## Accuracy note (presented vs real capture)

`presentedFrames`/`sharedGlPresentedFrames` are boot-side draw counts, not
compositor or CDP confirmation. The real-capture evidence in the report is
`screenshot.present` + `byteLength` + `via`/`attempts`/`errors`
(`run-sample.mjs:583-612`), gated fail-closed. Surfacing the shared-GL split
(G1) makes a `webgl2-3d` PASS interpretable (rendered > 0, shared presents
> 0, screenshot bytes > 0) instead of the misleading all-zero presenter pair
that drove the M596 investigation. 【代码实证】

## Localized fix plan (this mission, runner scope only)

1. **G1/G2 record**: `shapeDiagnosticsSummary` additionally copies
   `uploadCalls`, `presentCalls`, `sharedGlFrames`, `sharedGlPresentedFrames`,
   `presentSkipped`, `presentErrors` from `diagnostics.frames`; finite-number
   guard, absent → `null` (never fabricated, pre-M609 boots stay honest).
   `presentSkipped`/`presentErrors` are recorded, not gated (G2 rationale).
2. **G3**: validate `--width/--height/--timeout-ms/--min-frames` as positive
   integers and `--dpr` as a positive finite number inside `parseSampleArgs`;
   throw (usage error → exit 2). Runner-page query parsing stays lenient
   (URL-facing defaults, `runner-page.mjs` `positiveInt/positiveNumber`).
3. **G4**: one-line header corrections in `screenshot.mjs` and the
   `run-sample.mjs` header (mention shared-GL counters in report).
4. Tests: new `test/air-sample-runner/m622-present-diagnostics.test.mjs`
   covering canvas2d + webgl2-3d shapes, absent-field nulls, junk CLI values,
   and fractional-dpr acceptance; all pre-existing runner tests stay green.

## Not fixed here (follow-up scopes)

- Fail-closed gate on `presentErrors > 0` in `buildSampleReport`: needs a
  slot-guarded real-Chrome run to confirm no passing sample carries tolerated
  presentErrors (out of scope: no Chrome in this mission).
- Rerun M596 boxhead shape on merged base to confirm non-empty capture with
  new fields visible (M609 follow-up, needs `.team` slot discipline).
- `browser-boot.mjs` ready condition uses `renderedFrames >= minFrames`
  (`browser-boot.mjs:962,1080`); a presented-frames ready floor would be a
  boot/browser-boot behaviour change beyond additive reporting — not attempted.

## Directed tests

- Baseline (pre-fix): `node --test test/air-sample-runner/run-sample.test.mjs
  test/air-sample-runner/m566-screenshot-capture.test.mjs` → 43/43 exit 0.
- Post-fix: full `test/air-sample-runner/` dir + new m622 file (see commit).
