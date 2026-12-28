# M837 — air-audio follow-ups after M805 (wave20)

Scope: `audit/src/air-audio/**`, `audit/test/air-audio/**`, `audit/out/m837-air-audio/**`.
Method: read M805 report/commit (5 gaps + perf guard, 94/94) on top of M729/M651/M617, then
probe-ran the surface against `src/air-audio/index.mjs` with an injected fake clock [code-evidenced].
Caller evidence is the `shim.test.mjs` boxhead/brick-breaker call-sequence simulations plus a grep of the
game `audio.ts` files (no game calls `createPanner`, `setPosition`, or multi-argument `connect`)
[code-evidenced] — all fixes are additive/fail-closed on invalid inputs only.

## Fixed gaps (all probe-confirmed before, test-pinned after)

| # | Area | Evidence (post-fix) | Fix |
|---|------|---------------------|-----|
| 1 | No `createPanner()` factory (M617 gap 7, deferred by M729/M805) | `typeof ctx.createPanner === 'undefined'` (probe); 3D-positional game code (`source.setPosition`-style APIs, three.js `PositionalAudio`) crashes against the shim. | New `PannerNodeShim` + `AudioContext.createPanner()`: `panningModel`/`distanceModel` validated enums (equalpower/HRTF, linear/inverse/exponential), finite `refDistance>0`/`maxDistance>0`/`rolloffFactor>=0`/`coneInnerAngle`/`coneOuterAngle ∈ [0,360]`/`coneOuterGain ∈ [0,1]` fields, spec-default `position*`/`orientation*` AudioParams (orientationX=1), kind `'panner'`, chainable in the graph. Exported from `index.mjs`. |
| 2 | Legacy `setPosition`/`setOrientation` missing | `ctx.listener.setPosition === undefined` (probe); panner had no legacy setters either. Older WebAudio game code calls these instead of writing params. | Both `PannerNodeShim` and the `AudioListener` shim gain legacy setters writing their params (listener `setOrientation` writes forwardX/Y/Z only, `up*` untouched); non-finite coordinates throw `INVALID_ARGUMENT` and write nothing. |
| 3 | Port counts absent | `numberOfInputs`/`numberOfOutputs` were `undefined` on every node except merger/splitter (probe); `destination.numberOfChannels` was `undefined`. | Every node exposes `numberOfInputs`/`numberOfOutputs` (sources 0-in, destination 0-out, merger/splitter keep their element counts); `destination.numberOfChannels` is a read-only accessor mirroring `maxChannelCount` (2). |
| 4 | `connect`/`disconnect` port arity | `gain.connect(other, 7, 0)` recorded an edge (probe). M805 validated selector shape but not range. | Provided selectors must be below the node's `channelCount` on their side (output: source, input: node destination or param owner side), else `INVALID_ARGUMENT` before any edge is recorded. `channelCount=0` accepts index 0 (the omitted-selector form the M805 perf guard exercises) and rejects >= 1. |
| 5 | Analyser float `get*Data` oversized fill | 4096-length float array on a 2048 fftSize had entry 3000 overwritten (probe; byte variants already subarray-copied). | `getFloatFrequencyData`/`getFloatTimeDomainData` now fill only `frequencyBinCount`/`fftSize` entries; oversized tails keep their values, exact-size arrays still fill fully. |

## Checked and left as designed (probe-confirmed correct already)

- `createDelay('x')`/`createDelay(0)`, oscillator type enum case-sensitivity, `createBuffer` validation,
  `getFrequencyResponse` plain-array acceptance, BufferSource `start` offset past duration, past-time
  `start(0)`, `latencyHint` ignoring — all re-probed; behavior matches the module's documented
  coercion/permissive idioms, unchanged.
- Natural-end/`onended` timeline and suspend scheduling: unchanged by design (silent graph,
  header-documented since M592/M617); no playback timeline constructed in this mission.
- No `createWaveShaper`/`createConvolver`/`createMedia*` factories: still absent (probe). Adding each
  node family is a design decision reserved for its own mission, as M617/M805 left `createPanner`;
  this wave closes the panner family only.

## Decisions

- All five fixes are additive/fail-closed on invalid inputs only: the 94 pre-existing directed tests
  pass unchanged except M805's perf guard, which now documents the `channelCount=0` + selector-0 form.
- Panner numeric fields validate at assignment and keep the old value on failure, mirroring the
  M651/M729 analyser accessor pattern. Params stay unbounded doubles (no clamping), matching the
  listener params' existing behavior.
- `destination.numberOfChannels` mirrors `maxChannelCount` rather than `channelCount` so games that
  size assets for the device output get the hardware count.

## Verification

- New: `test/air-audio/m837-gaps.test.mjs` (6 tests: M837-1..5 + perf guard).
- Directed run from `audit/`: `node --test test/air-audio/shim.test.mjs test/air-audio/m592-gap-fixes.test.mjs test/air-audio/m602-followup.test.mjs test/air-audio/r1-regression.test.mjs test/air-audio/hygiene.test.mjs test/air-audio/m617-gaps.test.mjs test/air-audio/m651-gaps.test.mjs test/air-audio/m729-gaps.test.mjs test/air-audio/m805-gaps.test.mjs test/air-audio/m837-gaps.test.mjs` → 100 pass / 0 fail, exit 0.
- Probe scripts were used for before/after evidence and deleted before commit (not part of the deliverable).
- `src/` keeps zero `node:` imports (hygiene test green); LF endings.

## Follow-up scopes (not fixed here)

- `feat/air-audio-playback-timeline`: natural end / `onended` scheduling (still M617 gap 5/6).
- `feat/air-audio-waveshaper-convolver`: `createWaveShaper`/`createConvolver` node families.
