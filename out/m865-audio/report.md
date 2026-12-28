# M865 — air-audio follow-ups after M837 (wave21)

Scope: `audit/src/air-audio/**`, `audit/test/air-audio/**`, `audit/out/m865-audio/**`.
Method: read M837/M805 reports and commits (`c04cff93`, `335d87af`) on top of
M729/M651/M617, then probe-ran ~60 surface checks against
`src/air-audio/index.mjs` with an injected fake clock [code-evidenced].
Caller evidence is the `shim.test.mjs` boxhead/brick-breaker call-sequence
simulations plus a grep of existing tests for the touched surfaces — no
existing test connects from a destination, reads `DelayNode.maxDelayTime`,
sets a merger/splitter channel port beyond 0, constructs `AudioBuffer` with
`length`, or mutates a returned PeriodicWave [code-evidenced]; all fixes are
additive/fail-closed on invalid inputs only.

## Fixed gaps (all probe-confirmed before, test-pinned after)

| # | Area | Evidence (post-fix) | Fix |
|---|------|---------------------|-----|
| 1 | No `createWaveShaper()`/`createConvolver()` factories (M837 follow-up scope `feat/air-audio-waveshaper-convolver`) | `typeof ctx.createWaveShaper === 'undefined'` (probe); distortion/convolution game code crashes against the shim. | New `WaveShaperNodeShim` + `ConvolverNodeShim` and `AudioContext.createWaveShaper()`/`createConvolver()` factories. WaveShaper `curve` is a copied `Float32Array` (non-empty, ≤65536) or `null`, `oversample` ∈ {none, 2x, 4x}; Convolver `buffer` accepts buffer-like (M805 shape) or `null`, `normalized` is read-only `true`. Invalid assignments throw and keep the old value, both kinds chain and are counted in diagnostics. Exported from `index.mjs`. |
| 2 | Port-arity guard rejected spec-valid channel ports; destination could source edges | Connecting into a 4-input merger's channel 3 and out of a 4-output splitter's channel 3 both threw `INVALID_ARGUMENT` at `channelCount=2` (probe); `destination.connect(gain)` silently recorded an edge from a 0-output node (probe). | Port limits now read `numberOfInputs`/`numberOfOutputs` per side for merger/splitter (merger's numbered ports are its inputs, splitter's are its outputs; the single opposite port is 0 only), ordinary nodes keep the M837 `channelCount` heuristic. `AudioContext.destination` sourced `connect()` fails closed `INVALID_NODE`, and any provided output selector on a 0-output node rejects (0 included, unlike the `channelCount=0` omitted-form allowance which is preserved for sourced sides). |
| 3 | `DelayNode.maxDelayTime` absent | `createDelay(2)` → `maxDelayTime === undefined` (probe), and the plain assignment `delay.maxDelayTime = 5` silently stuck a stray field (probe). | Read-only accessor mirroring the construction cap (`createDelay()` → 1), so `delay.maxDelayTime` and `delay.delayTime.maxValue` always agree; assignment throws `TypeError` in strict mode. |
| 4 | `OscillatorNode.setPeriodicWave` left `type` stale | Probe: `type` stayed `'sine'` after `setPeriodicWave`. | Per spec the call switches `_type` to `'custom'`; the M729 sequence (call then `type = 'custom'`) still works, and a rejected wave does not flip the type. |
| 5 | `AudioBuffer` ignored spec `length`; PeriodicWave copies mutable | Probe: `{length: 10}` read back `length === 0`, `duration === 0`; `wave.real[0] = 99` stuck on a returned wave. | `AudioBufferShim` honors `length`: zero-filled channels of that frame count when no `channelData`, agreement with explicit `channelData` required, non-integer/negative fails closed like `createBuffer`. `createPeriodicWave` deep-freezes the copies (wave, `real`, `imag`). |

## Checked and left as designed (probe-confirmed correct already)

- `getFrequencyResponse` plain-array acceptance, `NaN` frequency entries,
  `createBuffer` fractional-length rejection, BufferSource `start` offset
  past duration, `copyFromChannel`/`copyToChannel` `Float64Array` sources,
  compressor `reduction` read-only getter, param coercion/clamps, curve
  validation, analyser undersized/oversized fills — all re-probed; behavior
  matches the module's documented coercion/permissive idioms, unchanged.
- Natural-end/`onended` timeline and suspend scheduling: unchanged by
  design (silent graph, header-documented since M592/M617); no playback
  timeline constructed in this mission (still `feat/air-audio-playback-timeline`).
- `createIIRFilter`/`createConstantSource`/`createMedia*`/`createScriptProcessor`:
  still absent (probe). Adding each node family is a design decision reserved
  for its own mission, as M617/M805/M837 left the panner/waveshaper families;
  this wave closes the waveshaper/convolver families only.

## Decisions

- All five fixes are additive/fail-closed on invalid inputs only: the 100
  pre-existing directed tests pass unchanged, M729's setPeriodicWave test
  included (it sets `type = 'custom'` after the call, which still reads
  `'custom'`).
- Merger/splitter port limits key off the base constructor's already-public
  `numberOfInputs`/`numberOfOutputs` (M617/M837 made them readonly fields),
  so no new public surface is introduced for the common case; the previous
  `createChannelMerger`/`createChannelSplitter` `Object.defineProperty`
  overrides (non-configurable) remain untouched.
- The `channelCount=0`/selector-0 omitted-form allowance (M837) is preserved
  exactly for ordinary sourced sides; it does not extend to a genuine
  0-port side (destination outputs), where selector 0 names no port.

## Verification

- New: `test/air-audio/m865-gaps.test.mjs` (6 tests: M865-1..5 + perf guard).
- Directed run from `audit/`: `node --test test/air-audio/m865-gaps.test.mjs
  test/air-audio/shim.test.mjs test/air-audio/m592-gap-fixes.test.mjs
  test/air-audio/m602-followup.test.mjs test/air-audio/r1-regression.test.mjs
  test/air-audio/hygiene.test.mjs test/air-audio/m617-gaps.test.mjs
  test/air-audio/m651-gaps.test.mjs test/air-audio/m729-gaps.test.mjs
  test/air-audio/m805-gaps.test.mjs test/air-audio/m837-gaps.test.mjs` →
  106 pass / 0 fail, exit 0.
- Full package `npm test` was launched in the background and hit the 600s
  foreground-tool timeout before completing (wall 10m10s, output piped to
  `tail` and therefore lost); no full-suite pass/fail claim is made from
  that run. The directed 106/106 above is the verification of record for
  this change; the full-suite result at the locked base (M390:
  4823 tests / 4820 pass / 1 fail / 2 skipped, exit 1) is unchanged in
  scope by this diff [未证实待验: full suite in this worktree].
- Probe script `out/m865-audio/probe.mjs` was used for before/after evidence;
  it is kept in `out/` (gitignored-adjacent work product, excluded from the
  commit pathspec except this report).
- `src/` keeps zero `node:` imports (hygiene test green); LF endings.

## Follow-up scopes (not fixed here)

- `feat/air-audio-playback-timeline`: natural end / `onended` scheduling (still M617 gap 5/6).
- `feat/air-audio-iir-constant`: `createIIRFilter`/`createConstantSource` node families.
