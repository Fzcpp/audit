# M701 — air-web-boot followups after M683 (media-gate timeout, resize reentry)

Scope only: `audit/src/air-web-boot/**`, `audit/test/air-web-boot/**`,
`audit/out/m701-air-web-boot/**`. Pure Node 24.15.0 (no Chrome/cargo/npm install).
Labels: 【代码实证】 read in source + reproduced in Node; 【推断】 code-read only.
Line refs are pre-fix M683 tip (`dd47d4a0`, audit subtree; worktree base `3eaf5b6a`).

## R4 — media-gate timeout policy + per-source age diagnostics

Pre-fix gap (M683 report R4): `render()` gated every frame on
`currentMediaPending() > 0` (`boot.mjs:2821`) with no time bound. A fetch/decode
(`images.mjs:318-357`) or SVG ensure (`boot.mjs:1527-1542`) promise that never
settles starved the game rAF queue forever and grew `mediaGatedFrames` without
bound. 【代码实证】

Policy decision (implemented in `boot.mjs` / `images.mjs`):

- **Budget**: whole-gate elapsed budget measured on the boot clock
  (`nowMs()`), `options.mediaGateTimeoutMs`, default
  `DEFAULT_MEDIA_GATE_TIMEOUT_MS = 5000` ms (exported from `boot.mjs` +
  `index.mjs`). `0` fails open on the first pending tick; `Infinity` disables
  the timeout (diagnostics report `timeoutMs: null`). Any other negative /
  `NaN` / non-number value is rejected with `AIR_WEB_BOOT_INVALID_OPTIONS`.
- **Episode**: the budget starts on the first tick that observes pending media
  (`gate.pendingSince`) and is reset only when pending media drops to zero, so
  a new pending episode (e.g. a later `<img src>` change or SVG re-decode) gets
  a fresh budget instead of inheriting an old one.
- **Fail-open semantics**: once `elapsedMs >= timeoutMs`, `timedOut` latches for
  the rest of that episode; `render()` proceeds down the normal presented path
  (game rAF queue drains, upload/present/overlay frame runs) and marks the frame
  `mediaGateTimedOut: true`. Fail-open frames are counted in
  `stats.mediaGateFailOpenFrames`, not as `mediaGatedFrames`; each episode
  increments `stats.mediaGateTimeouts` once. When the stuck source finally
  settles, the existing `mediaReadyDirty` path redraws and the gate state resets.
- **Per-source age diagnostics**: `buildMediaSnapshot()` now stamps one
  snapshot clock reading (`nowMs()`) and exposes:
  - `imageResources.gate = { timeoutMs, pendingSince, elapsedMs, timedOut,
    oldestPendingAgeMs, timeouts, failOpenFrames }`
  - `imageResources.docImages.pendingSources = [{ id, src, url, startedAt,
    ageMs }]` (from new loader `getPendingEntries()`, entries removed on resolve
    and on reject)
  - `imageResources.svg.pendingSources = [{ key, startedAt, ageMs }]`
    (`svgEnsureStartedAt` stamped when `ensure()` launches, cleared on settle)
  The document image loader accepts an injected `now` option (boot passes
  `() => nowMs()`; standalone default is 0) and keeps `getPending()` /
  `getStats()` unchanged.

## R6 — resize-during-frame reentry guard + resize coalescing

Pre-fix gap (M683 report R6): `refreshLayoutForResize()` (`boot.mjs:2594-2620`)
ran `handle.renderFrame(nowMs())` synchronously without checking the `rendering`
guard, so a resize fired from a present hook or a held rAF callback nested a
second assembly frame inside the outer one (same corruption class M680 D3 fixed
for reentrant `render()`). 【代码实证】

Coalescing decision (implemented in `boot.mjs`):

- A host resize observed while `rendering` (frame in flight) or during a deferred
  flush is **queued, not applied**: no `handle.renderFrame`, no viewport/screen
  canvas commit, no virtual resize dispatch mid-frame. Latest viewport wins;
  intermediate sizes are dropped; a resize that returns to the currently applied
  viewport cancels the pending target.
- The queued viewport is flushed in `render()`'s `finally` after the active frame
  completes: commit `viewport`/`boot.viewport` + `applyScreenCanvasSizing()`, one
  synchronous layout pass (`refreshLayoutForResize`, present hook suspended), then
  one `webhost.resize()` dispatch. Resizes between frames keep the pre-existing
  synchronous path (M561 behavior preserved). A resize emitted from inside the
  flush dispatch is coalesced into another pass, bounded by
  `MAX_DEFERRED_RESIZE_PASSES = 8`; `rendering` stays true during the flush so a
  reentrant `render()` from a resize listener returns `reason:
  'render-in-progress'`.
- `dispose()`/failed-init cleanup clears the queued resize before teardown.
- Diagnostics: `getDiagnostics().resize = { pending, deferred, coalesced, applied }`.

## Files changed

- `audit/src/air-web-boot/boot.mjs` — R4 policy/state/snapshot/diagnostics; R6
  guard/queue/flush/diagnostics; module header updated.
- `audit/src/air-web-boot/images.mjs` — loader `now` option,
  `getPendingEntries()`, per-load `startedAt`, header updated.
- `audit/src/air-web-boot/index.mjs` — export `DEFAULT_MEDIA_GATE_TIMEOUT_MS`.
- `audit/test/air-web-boot/m701-media-gate-resize.test.mjs` — 10 focused tests.
- `audit/out/m701-air-web-boot/report.md` — this report.

## Verification [T]

- New file `node --test audit/test/air-web-boot/m701-media-gate-resize.test.mjs`:
  **10/10 pass, exit 0** (5 R4 + 5 R6).
- Directed suites re-run post-change:
  - `m669-media-gated-present.test.mjs` **4/4**
  - `m680-followups.test.mjs` **15/15**
  - `m683-followups.test.mjs` **5/5**
  - `hygiene.test.mjs` **3/3**
  - `test/smoke.test.mjs` **6/6**
- Full `node --test audit/test/air-web-boot/*.test.mjs`: **229 tests, 228
  pass, 1 fail**. The single failure is the pre-existing wall-clock-sensitive
  `m566 r2 P2-2` frame-budget test (avg 25ms threshold); at the same moment the
  host reported CPU 100% / 59 node processes (other tower workers), and the
  baseline with this diff stashed failed the same test identically (74.14 /
  160.32 ms per frame). At session start the untouched baseline passed
  219/219 once and failed the same test once (35.81 ms). Not caused by this
  diff: no per-frame work was added on the non-pending, non-resize path.
- Additional focused run of `m701` after mutating source back to baseline
  semantics (reverted immediately, `cmp` verified byte-identical restore):
  - R4 fail-open disabled (`gated: true` always): 3/5 R4 tests red.
  - R4 doc `ageMs` forced to 0: 3/5 R4 tests red.
  - R6 reentry guards removed (host handler + `refreshLayoutForResize`): 5/5
    R6 tests red (nested `renderFrame` observed, mid-frame commit/dispatch).
  - R6 latest-wins coalescing disabled (first pending target kept): coalescing
    test red.
- Hygiene [T]: `git diff --check` clean; LF-only in touched files; zero `node:`
  imports in `src/air-web-boot/*.mjs`; no `package.json` change; scope paths only.

## Limits / follow-ups

- Pure Node stub-assembly evidence only; no real-Chrome re-run. The M654 boxhead
  shape post-M683 R1 and the real-browser ResizeObserver behavior of the R6
  deferred flush remain **【未证实待验】**.
- No perf claim (`windowValid=false`, `perfClaim=false`); the default 5000ms
  budget is a policy choice, not a measured optimum.
- `audit/out/m701-air-web-boot/report.md` is under the ignored `out/` tree like
  the M683 report and is added explicitly because the mission scope names it.
