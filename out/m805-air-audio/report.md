# M805 — air-audio follow-ups after M729 (wave19)

Scope: `audit/src/air-audio/**`, `audit/test/air-audio/**`, `audit/out/m805-air-audio/**`.
Method: read M729 commit `4664ec6e` (fix + `m729-gaps.test.mjs`, 5 gaps + perf guard) on top of the
pre-existing 8-file / 88-test directed suite (all green at base, re-verified before editing), then
probe-ran ~70 surface checks against `src/air-audio/index.mjs` with an injected fake clock [code-evidenced].
Game submodules are not initialized in this worktree, so caller evidence is the `shim.test.mjs`
boxhead/brick-breaker call-sequence simulations [code-evidenced] — no game calls the probed
invalid shapes in those sequences (verified: no game code in the worktree calls `copyFromChannel`,
any analyser `get*Data`, `channelCount`, or multi-argument `connect`).

## Fixed gaps (all probe-confirmed before, test-pinned after)

| # | Area | Evidence (post-fix) | Fix |
|---|------|---------------------|-----|
| 1 | `AudioBufferShim` channelData integrity | `channelData.length !== numberOfChannels` and mismatched channel lengths accepted; `length`/`duration` read channel 0 only while other channels read back (probe Q1–Q3); plain JS arrays accepted as channels (Q4). | Constructor fails closed `INVALID_ARGUMENT` on count mismatch, unequal lengths, or non-typed-array (incl. `DataView`) entries; explicit channelData normalized to a private `Float32Array` copy so host mutation cannot alias the buffer. |
| 2 | `AudioNode` channel shape | `channelCount = 0/NaN/huge`, `channelCountMode = 'bogus'/'MAX'`, `channelInterpretation = 'bogus'` mutated plain fields verbatim (probe P31/P32/Q26–Q29); `destination.maxChannelCount = 99` stuck (P28). | Validated accessors: `channelCount` integer 0..32, `channelCountMode` ∈ {max, clamped-max, explicit}, `channelInterpretation` ∈ {speakers, discrete}; invalid assignments throw `INVALID_ARGUMENT` and keep the old value. `maxChannelCount` is getter-only (assignment throws `TypeError` in strict mode), matching the spec. |
| 3 | `connect`/`disconnect` port selectors | `connect(b, -1)`, `connect(b, NaN)`, `connect(b, 0, -1)` recorded edges silently (probe Q18/Q19/Q21); `disconnect(b, -1)` also accepted (Q22). Selectors were `void`-discarded. | Provided selectors must be non-negative integers (`INVALID_ARGUMENT` otherwise); omitted/valid selectors unchanged. Edge remains single per (source, destination) pair, as before. |
| 4 | AnalyserNode `get*Data` typed-array contract | Plain arrays leaked a raw `TypeError: arr.set is not a function` in the byte variants (Q10/P15) and were silently accepted by the float fills (Q9); wrong-typed arrays (Float32Array→byte, Uint8Array→float) silently converted (Q11/Q12). | Float variants require `Float32Array`, byte variants require `Uint8Array`; wrong types throw structured `INVALID_ARGUMENT`. `null`/`undefined` stays a no-op for backward compatibility (games probing with no argument); correct types keep filling silence bins (-100 / 0 / 128). |
| 5 | `BufferSource.buffer` assignment | Plain field: `src.buffer = { x: 1 }` and `new Uint8Array(4)` stored verbatim, rejected only later at `start()` (probe P7/P8). | Validated accessor: non-null non-buffer-like assignments throw `INVALID_STATE` at the assignment — the same code `start()` used — and keep the old value. `null` clears the slot. Existing `M592-G3`/`M602-F4b` tests updated to assert the earlier rejection point (same code, same one-shot lifecycle). |

## Checked and left as designed (probe-confirmed correct already)

- `copyFromChannel`/`copyToChannel` offsets, partial-tail copies, truncation, plain-array rejection (M729) — re-probed clean.
- Compressor spec ranges, channel merger/splitter counts, delay dedicated class, `getFrequencyResponse` equal lengths, periodic-wave equal non-empty (M617/M651/M729) — re-probed clean.
- Param automation coercion (`value = "0.5"`), negative-time/negative-rate clamps and rejections, `exponentialRampToValueAtTime(0)`, curve validation, `cancelAndHoldAtTime(-1)`, `setTargetAtTime` negative timeConstant — all behave per spec surface.
- `createBuffer` length/channel validation (fractional rejected; `"8"` coerces, matching `Number()` idiom used across the module).
- No `createPanner`/`createWaveShaper` factory: still absent (probe P29/P30). Adding a node family is a design decision, not a localized fix; left as the M617 follow-up (`feat/air-audio-panner-analyser`) rather than inventing surface here.
- Natural-end/`onended` timeline and suspend scheduling: unchanged by design (silent graph, header-documented since M592/M617); no playback timeline constructed in this mission.

## Decisions

- All five fixes are additive/fail-closed on invalid inputs only: valid game sequences in `shim.test.mjs` (boxhead decode→bus chain, brick-breaker compressor chain) and all 88 pre-existing directed tests pass unchanged except the two buffer-assignment tests, which now assert rejection at assignment instead of at `start()`.
- String selectors (`connect(b, "0")`) still coerce via `Number()` like the rest of the module's surface; only negative/non-integer/NaN selectors reject.
- Analyser `null`/`undefined` no-op kept deliberately: the pre-existing float variants already no-oped on falsy args, and game code that probes `getByteFrequencyData()` with no argument should not newly crash.

## Verification

- New: `test/air-audio/m805-gaps.test.mjs` (6 tests: M805-1..5 + perf guard).
- Directed run from `audit/`: `node --test test/air-audio/shim.test.mjs test/air-audio/m592-gap-fixes.test.mjs test/air-audio/m602-followup.test.mjs test/air-audio/r1-regression.test.mjs test/air-audio/hygiene.test.mjs test/air-audio/m617-gaps.test.mjs test/air-audio/m651-gaps.test.mjs test/air-audio/m729-gaps.test.mjs test/air-audio/m805-gaps.test.mjs` → 94 pass / 0 fail, exit 0.
- Probe script `audit/out/m805-probe.mjs` was used for before/after evidence and deleted before commit (not part of the deliverable).
- `src/` keeps zero `node:` imports (hygiene test green); LF endings.

## Follow-up scopes (not fixed here)

- `feat/air-audio-panner-analyser`: `createPanner` node family (still M617 gap 7).
- `feat/air-audio-playback-timeline`: natural end / `onended` scheduling (still M617 gap 5/6).
