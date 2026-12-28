# M640 - air-web-boot virtual clock / animation tick / present / dispose

Scope: `audit/src/air-web-boot/**`, `audit/test/air-web-boot/**`,
`audit/out/m640-air-web-boot-animation/**`. Read-only: `air-runtime`,
`air-assembly`, `air-style`, `air-webhost`, `air-contracts` (not edited).
Pure Node only; no Chrome, no cargo. Line refs are this worktree unless named.
Evidence: [C] code read, [T] test run. Baseline [T]:
`node --test test/air-web-boot/*.test.mjs` = 180/180, exit 0.

## Current wiring (no gap)

- Per-frame timestamp: `boot.render(ts)` uses the caller's finite `ts` else
  `nowMs()` (deps.now -> host.now -> env.performance.now -> 0,
  `boot.mjs:731-757,2594`), drains game rAF/timers, uploads, then
  `handle.renderFrame(ts)` (`boot.mjs:2597,2644`). `start()` forwards the
  host rAF timestamp the same way (`boot.mjs:3432-3436`). Assembly passes
  `timestamp` to runtime; runtime forwards it to style/layout/text/upload/
  draw/composite (`assembly.mjs:1007-1019`; `runtime.mjs:1367,1381-1510`).
  air-style resolver never reads `timestamp` [C: grep 0 hits], so CSS
  `@keyframes` are captured/exposed but never sampled by time: realtime
  CSS-animation playback is air-runtime/render-plan scope, not boot.
- Present timing: canvas2d presents inside the wrapped `drawPlan` via
  `presentWithIsolation(timestamp)` (`boot.mjs:2147-2156,2192-2212`);
  `presentCalls` counts attempts, `presentedFrames` successes only (M626).
  Screenshot readback is preserved by default `preserveDrawingBuffer:true`
  (`boot.mjs:287-291`). No boot screenshot API exists (grep 0); a caller
  reads the shared canvas after `render()` returns, so a presented frame
  is the stored `boot.lastFrame` - no extra tick is needed or invented.
- Dispose: loop stop, resize unsub, input/audio/webhost/layout/hooks,
  presenter, docSync, media/pool, assembly, backend, frame-queue clear,
  owned host (`boot.mjs:2713-2858,3466-3487`); post-dispose `render`,
  `presentGameCanvas`, `start` fail closed. `stop()` stops only the loop;
  manual `render()` after `stop()` still works (intended, tests pin it).

## Confirmed gaps

| # | Gap | Evidence (file:line) | Sev | Fix in scope |
|---|-----|----------------------|-----|--------------|
| G1 | No boot virtual clock: repeated `render(ts)` with the same/non-finite ts, `render()` with no clock source (always 0), and out-of-order ts all hand the same stale/rewinding value to rAF drains, assembly frames and present hooks. Screenshot/present timing therefore cannot be scrubbed deterministically, and `sampleAnimationProgress(spec, elapsedMs)` (`air-style/values.mjs:3698`) has no boot-owned elapsed source to feed. | `boot.mjs:731-757,2594,3436` (no clock state anywhere; grep `virtualClock/setVirtualTime` 0 hits in boot+tests) | high | **Yes** |
| G2 | Clock incoherence inside one tick: `render(ts)` drains rAF at `ts` but the webhost timer queue compares deadlines with its own `now()` (`air-webhost/timers.mjs:38-40,128-139`; webhost resolves `options.clock`/platform/env at `host.mjs:108-120,137`). With a frozen/fake host clock the frame timestamp advances while timers stay stuck (or vice versa). Boot already forwards `options.now` to the assembly (`boot.mjs:3241`) but never pins the webhost clock to the frame time. | `boot.mjs:2597` vs `timers.mjs:132`; `host.mjs:108-137` | high | **Yes** (pin webhost clock when boot owns time) |
| G3 | Idle dom-ui frames freeze running CSS animations: in `dom-ui` mode with no game rAF and no dirty records, `render()` still calls the assembly but runtime returns `{reason:'clean'}` (`runtime.mjs:1339-1341`) without re-resolving style at the new timestamp, so time-based styling cannot advance. canvas2d/webgl2-3d already force `markOverlayDirty` per frame (`boot.mjs:2630-2640`); dom-ui has no equivalent. | `boot.mjs:2627-2644`; `runtime.mjs:1339` | medium | **Yes, virtual mode only** (STYLE root mark when the pinned instant advanced; live mode keeps the clean shortcut because its clock advances on every query) |
| G4 | `createFrameQueue` has no dispose and `bootPlatform.now` is coupled to the raw host: a disposed boot's `bootPlatform` (handed to assembly/webhost) keeps delegating `now()` to the host, and queued rAF callbacks are only dropped by `q.clear()` inside cleanup (`boot.mjs:2844-2848`, no `dispose`/`disposed` on the queue, `platform.mjs:107-167`). After dispose a stale rAF registration silently queues forever on the retained queue object. | `platform.mjs:107-167,175-209`; `boot.mjs:2845-2848` | medium | **Yes** (dispose flag + `boot.now()` fail-closed surface) |
| G5 | `boot.stop()` leaves the clock running conceptually: `render()` timestamps and rAF drains keep working after stop with no record of the last tick time in diagnostics, so a screenshot harness cannot tell which virtual instant `boot.lastFrame` was presented at beyond `lastFrame.timestamp`. Minor: `lastFrame.timestamp` already records it. | `boot.mjs:3452-3464,2675-2685` | low | **Yes** (expose `clock` snapshot incl. last tick) |

## Coordinate API with air-runtime (read only)

Runtime already accepts the contract boot needs: `renderFrame(timestamp?)`
(`runtime.mjs:1336`), `deps.now` for phase timing (`runtime.mjs:733-737`),
assembly forwards `options.now` (`assembly.mjs:767`), and boot forwards
`options.now` (`boot.mjs:3241`). No signature change is required: boot
passes its virtual `now` as `options.now` when the caller did not supply
one, and passes the tick timestamp to `renderFrame` as today. Sampling
itself (`sampleAnimationProgress`, keyframe interpolation) stays in
air-style/air-runtime; boot only guarantees one monotonic virtual instant
per tick shared by rAF args, webhost timers, assembly, present hooks and
the input bridge (which already reads `now: () => nowMs()`, `boot.mjs:3158`).

## Fix decision (Phase 2, localized + additive)

1. `platform.mjs`: add pure `createBootClock({ now, startTime })` - monotonic
   virtual clock: `now()` (last tick or seeded), `tick(ts?)` (uses finite
   ts, else source `now()`, never moves backwards, returns
   `{timestamp, advanced, deltaMs}`), `setTime(ts)` (explicit scrub to a
   finite non-negative instant; backwards allowed only via this API so
   screenshot harnesses can rewind deliberately), `getStats()`, `dispose()`
   (idempotent; post-dispose `tick`/`setTime` throw, `now()` stays readable
   for diagnostics). Backwards-compatible: no existing export changes shape.
2. `boot.mjs`: own one clock per boot. Live mode is a pure pass-through
   (source chain incl. 0 fallback); only `render()` ticks (internal layout/
   resize passes read, never tick, so host-clock readings cannot poison a
   later explicit `render(16)`). Virtual mode pins `now()`, ticks and
   `setTime` scrubs; the webhost gets `options.clock={now:clock.now}` (a caller
   `options.clock` still wins) and the assembly gets `options.now=clock.now`.
   New surface (all additive): `boot.now()`, `boot.setVirtualTime(ts)`,
   `boot.getVirtualTime()`, diagnostics `clock` stats. dom-ui virtual ticks
   that advanced mark STYLE root dirty (G3); live mode unchanged. Dispose:
   dispose clock + frame queue, fail `setVirtualTime` closed.
3. Tests: new `test/air-web-boot/m640-virtual-clock.test.mjs` (clock unit
   matrix + boot integration with the stub assembly/presenter helpers).

Not fixed here (follow-up scopes): G3's actual animation sampling in
render-plan (air-runtime), `createFrameLoop` host-rAF jitter (platform),
screenshot capture API itself (host/compositor scope).

## Verification

- Baseline [T]: 180/180 exit 0. Post-fix [T]: m640 file 10/10 exit 0;
  full `test/air-web-boot/*.test.mjs` 190/190 exit 0 (one earlier full run
  flaked only the pre-existing m566-r2 P2-2 wall-clock budget; standalone
  9/9 exit 0). Mutation teeth: removing the clamp/pin/dispose turns the
  new m640 tests red (verified during development: 7 legacy tests went
  red when init-time ticks poisoned explicit timestamps, then green).

## Review r1 fixes (885f392a -> fix-then-merge, P2 x2)

P2-1 (G3 mark unproven + rewind scrub unmarked): the G3 gate in
`boot.mjs` (dom-ui virtual branch) now marks STYLE root dirty on any
changed tick instant (`ts !== lastVirtualStyleTick`), not only strict
forward moves, so a deliberate `setVirtualTime` rewind re-resolves style
at the rewound instant before the assembly frame instead of hitting the
runtime clean shortcut; identical-instant idle frames stay clean. The
m640 virtual-boot test now attaches a recording `runtime.handleDirty`
(plus `styleResolver`, the stub's missing production shape) and asserts
delivery: exactly one record, root node, STYLE-only mask, snapshotted
inside `onRenderFrame` (mark-before-frame ordering), for forward ticks
and the 1040->900 rewind scrub, and zero records on the identical tick.

P2-2 (live-mode clock contract divergences in `createBootClock`):
(a) post-dispose `now()` is frozen at the instant captured by
`dispose()` (last tick, else one final source read, else seed/0) in both
modes - live reads no longer follow a moving source after teardown, and
`getStats().timestamp` freezes with them; (b) live `setTime` fails closed
("setVirtualTime requires a virtual boot clock"): it no longer half-pins
(nothing to pin - reads stay pass-through) while arming the tick floor,
so a rejected scrub neither counts (`scrubs` stays 0) nor poisons the
next explicit tick; virtual clocks scrub as before; (c) any finite tick
timestamp (including negatives) is honored verbatim as the tick
candidate, restoring the pre-M640 `render(ts)` pass-through
(`typeof number && Number.isFinite`); the monotonic clamp still applies
against an established tick instant, and the seed alone never floors the
first explicit tick. Source readings likewise accept any finite value.
Each case is pinned by new unit tests (`r1 P2-2a/b/c`) plus a live-boot
integration test (`setVirtualTime` rejection + `render(-16)` pass-through)
and the post-dispose diagnostics timestamp assertion.

Post-r1 [T]: m640 file 14/14 exit 0; full `test/air-web-boot/*.test.mjs`
194/194 exit 0 (190 prior + 4 new r1 cases). Mutation teeth [T]:
disabling the G3 mark turns the virtual-boot test red (0 delivered where
1 asserted); reverting the gate to strict-forward (`ts >`) reddens only
the rewind-scrub assertion; removing the dispose freeze turns the
P2-2a test red. All mutations restored, suite re-verified green.
