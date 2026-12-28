# M617 — air-audio remaining WebAudio gaps (research + localized fixes)

Scope: `audit/src/air-audio/**`, `audit/test/air-audio/**`, `audit/out/undefined/**`.
Method: read `audio.mjs`/`index.mjs`/`errors.mjs`, the 5 pre-existing test files
(73 tests green at base), and probe runs with an injected fake clock [code-evidenced].
Game submodules are not initialized in this worktree, so caller evidence is the
`shim.test.mjs` boxhead/brick-breaker call-sequence simulations [code-evidenced].

## Confirmed gaps

| # | Area | Evidence (post-fix lines) | Severity | Fixed here |
|---|------|---------------------------|----------|------------|
| 1 | BufferSource `loopStart`/`loopEnd` were plain fields: `-5`, `NaN`, inverted ranges accepted silently (probe). Now clamped to `[0, buffer.duration]`, non-finite throws `INVALID_ARGUMENT`, inverted range while looping throws and keeps old value. | `audio.mjs:641-676` | Medium | Yes (M617-3) |
| 2 | Compressor params had no ranges: `ratio=100`, `attack=-1`, `threshold=+10` recorded verbatim (probe), diverging from real clamping. Now spec ranges (threshold -100..0, knee 0..40, ratio 1..20, attack/release 0..1). | `audio.mjs:789` ctor | Medium | Yes (M617-2) |
| 3 | `setValueCurveAtTime` accepted empty curve, zero duration, `NaN` entries (probe). Now all three `INVALID_ARGUMENT`. | `audio.mjs:348-364` | Low | Yes (M617-4) |
| 4 | `createChannelMerger`/`createChannelSplitter` counts private-only (`numberOfInputs` read `undefined`, probe). Public readonly `numberOfInputs`/`numberOfOutputs` added; private fields kept for compat. | `audio.mjs:1105-1145` | Low | Yes (M617-1) |
| 5 | Source `onended` timing: `stop(when)` fires on next microtask regardless of `when` (probe: `stop(100)` at `currentTime=0`); buffer sources never end naturally (`start(0,0,0.1)` on 1s buffer never fired; offset past duration accepted). Silent graph has no playback timeline to schedule against. | `audio.mjs:590-600,736-746` | Medium | No — needs timeline |
| 6 | Suspend/resume coherence: `start()` accepted while `suspended` (probe); scheduled `onended` fires while suspended; past/non-negative automation times recorded verbatim (out-of-order ramps kept in call order). Clock freeze/rebase itself is coherent (double suspend/resume idempotent, resume continues from frozen time). | `audio.mjs:545,678,975-1000` | Low | No — autoplay permissive by design (header) |
| 7 | No `createPanner` (3D) factory; only `createStereoPanner`. `createDelay` reuses a gain node with `_kind` overwritten (`kind='delay'`, not a dedicated class). | `audio.mjs:1015-1030` area | Low | No — needs new node family decision |
| 8 | `AnalyserNode.fftSize` is a plain field (probe: `9999` accepted, `frequencyBinCount` stale at 1024). Spec requires power-of-two 32..32768 and derived bin count. | `audio.mjs:1075+` area | Low | No — localized but needs getter/setter + buffer realloc design |
| 9 | `playbackRate`/`detune` on BufferSource: params exist, automation recorded, negative rate clamps to min 0 via param clamp (probe). No effective-rate computation (e.g. natural-end uses rate) because there is no playback timeline. | `audio.mjs:612-617` | Low | No — bound to gap 5 |
| 10 | Gain automation scheduling: `value` setter and ramps update `_value` immediately at call time, not at scheduled time; sink receives events with times so a host sink can mirror. Documented silent-graph semantics, unchanged. | `audio.mjs:228-363` | Low | No — by design (header:25-28) |

## Decisions

- Fixed 1-4: additive/localized, backward compatible (valid game sequences in
  `shim.test.mjs` unchanged; compressor test values -16/22/7/0.004/0.22 are all
  in-range; no caller sets loop points before assigning a buffer in tests).
- Loop clamp uses buffer duration at assignment time; assigning `loopEnd`
  before `buffer` clamps to 0, matching the "no buffer yet" spec cap of 0.
- Did not touch `onended`/natural-end/suspend scheduling: fixing them needs a
  playback timeline driven by `currentTime`, which changes stop/start
  semantics for every existing game-sequence test. Follow-up scope below.

## Follow-up scopes (not fixed here)

- `feat/air-audio-playback-timeline`: schedule natural end from
  start+offset+duration/playbackRate, defer `onended` until `currentTime`
  reaches stop time, gate end events while suspended.
- `feat/air-audio-panner-analyser`: `createPanner` node family; `fftSize`
  validated setter with `frequencyBinCount` derivation.

## Verification

- New: `test/air-audio/m617-gaps.test.mjs` (5 tests: M617-1..4 + perf guard).
- Directed run from `audit/`: `node --test test/air-audio/shim.test.mjs
  test/air-audio/m592-gap-fixes.test.mjs test/air-audio/m602-followup.test.mjs
  test/air-audio/r1-regression.test.mjs test/air-audio/hygiene.test.mjs
  test/air-audio/m617-gaps.test.mjs` -> 78 pass / 0 fail, exit 0.
- `src/` keeps zero `node:` imports (hygiene test green); LF endings.
