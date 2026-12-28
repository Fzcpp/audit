# M717 — air-web-boot remaining follow-ups after M683/M701/M711

Scope only: `audit/src/air-web-boot/**`, `audit/test/air-web-boot/**`,
`audit/out/m717-air-web-boot/**`. Pure Node 24.15.0 (no Chrome/cargo/npm install).
Labels: 【代码实证】 read in source + reproduced in Node; 【推断】 code-read only.
Base: merged tip `48459b56` (M711 `60a66d69` included). M701 closed M683 R4/R6;
this mission closes the concrete residuals of those two policies plus one SVG-registry
diagnostics defect found while reading the M701 paths.

## G1 — media-gate episode keyed to the pending set (source swap, no zero gap)

Pre-fix gap: `evaluateMediaGate` (M701) latched `mediaGateTimedOut` until the pending
count returned to zero. When the stuck source settles and a different never-settling
source is already pending in the same turn (the common `<img src>` swap — vnode starts
the new load while the old one is still in flight, then the old fetch resolves), no tick
ever observes zero, so the new source inherited the old episode's fail-open latch and
rendered immediately with no budget of its own. 【代码实证】(reproduced: new source's first
tick returned `rendered: true` with no `images-pending`).

Fix (`boot.mjs`): the episode is keyed to the pending-set identity
(`pendingMediaSignature()`: sorted `doc:<id>:<src>:<url>` + `svg:<key>` parts from the
same loader/registry state the snapshot exposes). If every source the episode started
with has settled and a different source is pending, the budget and latch restart at
that tick; if any episode source is still pending, the whole-gate elapsed budget
continues measured from the episode's first pending tick — a later joiner shares the
episode's remaining elapsed budget by design (it gets no fresh budget; M701 semantics
for staggered joins preserved). A companion test
pins that media settling before any tick never opens an episode.

## G2 — resize flush cap counted (`resize.flushCapped`)

Pre-fix gap: `flushPendingResize` stops at `MAX_DEFERRED_RESIZE_PASSES = 8` with the
queued target still pending; the cap was silent — applied viewport, diagnostics and
counters all looked finished while the final size sat unapplied. 【代码实证】

Fix (`boot.mjs`): `stats.resizeFlushCapped` increments once per capped flush;
`getDiagnostics().resize` gains `flushCapped` (additive; the five M701 deep-equal
assertions gained `flushCapped: 0`). The pending target stays visible in
`resize.pending`; the next presented frame / host resize re-applies it.

## G3 — STALE/CAP SVG ensure rejections are not decode failures

Pre-fix gap: `ensureSvgResources` recorded every ensure rejection in
`svg.lastError`, and counted `svgFailedTotal` whenever the still-registered entry's
status was `error`. A `SvgRegistryError` with code `STALE` (entry invalidated/removed
while decoding — the key no longer exists, so the else-branch latched the dead key in
`svgEnsureRejected`) therefore polluted diagnostics: `svg.lastError` showed "entry
was invalidated while decoding" next to `error: 0` / `failedTotal: 0`, and the stale
envelope could mask a later real failure in the same slot. 【代码实证】(reproduced by
mutating an in-flight-decoding `<svg>` mid-flight).

Fix (`boot.mjs`): rejections with `err.code === 'STALE' || err.code === 'CAP_EXCEEDED'`
skip `lastSvgError`/`svgFailedTotal`/`svgEnsureRejected` and just re-run
`ensureSvgResources()` so the replacement entry (registered by the invalidating
refresh) decodes. Real decode failures of still-registered entries keep the M566/M701
accounting byte-for-byte.

R2 (review P2-1, scan-overflow half): at the registry default cap (256) a scan-overflow
node is never registered, so its `CAP_EXCEEDED` stays in `registry.lastErrors`/scan errors
and never reaches boot's ensure (empirically verified by review sim). Boot now forwards
`options.svgOptions.maxEntries` (validated positive integer) to the registry, and the R2
test drives a cap-1 boot (first svg pending) so the second svg's overflow is pinned
end-to-end: registration refused at scan, no decode starts, no ensure() rejection occurs,
`svg.lastError`/`failedTotal`/`error` stay clean, `entries=1`, and the CAP surfaces in
`registry.lastErrors`.

R3 (review2 P2-1/P2-2/P2-3/P2-4/P2-5): the handler-skip half is now exercised directly —
with the scan-overflow test still pinning forwarding, a new test stubs the live registry's
`ensure()` to reject `CAP_EXCEEDED`-coded on the mutation-created pending entry and asserts
`lastError`/`failedTotal`/`error` stay clean while the handler retry decodes. Removing
`CAP_EXCEEDED` from the handler skip reddens exactly that test (`lastError` becomes the CAP
message), verified by mutation then byte-identical restore. The svgOptions matrix gains
`maxEntries: Infinity` (rejected), `svgOptions: []`/non-object (rejected), and
`maxEntries: null`/undefined/absent (pinned to the registry default 256). Test comments in
the scan-overflow test now state "registration refused at scan; no decode, no ensure
rejection". The G2 test name drops the leftover M701 "R6" label (now `m717: ...`).
Follow-up (P2-5, pre-existing, scope-out for M717): boot `svgDiagnostics` is load-side only
(`lastError`/`failedTotal`/`error`/`entries`); a scan-overflow CAP is visible only via
`boot.svgRegistry.lastErrors`, so a diagnostics-only consumer sees a silently-missing svg
(`entries=1`, no CAP in boot output). Backlog: surface `registry.lastErrors` count/code into
boot svgDiagnostics when `svgOptions.maxEntries` lands in a production caller. Not fixed here.

## Files changed

- `audit/src/air-web-boot/boot.mjs` — G1 signature/episode reset in
  `evaluateMediaGate` (+ `pendingMediaSignature`, `signatureHasTimedOutSource`,
  `mediaGatePendingSignature` state); G2 `resizeFlushCapped` counter + diagnostics;
  G3 STALE/CAP skip in the SVG ensure rejection handler; module header updated.
  R2: `options.svgOptions.maxEntries` forwarded (+validated) to the registry; G1
  staggered-join comment corrected to remaining-budget wording.
- `audit/test/air-web-boot/m717-media-gate-resize-svg.test.mjs` — 8 focused tests
  (G1 swap + settle-before-tick, G2 cap, G3 stale-mid-decode, R2 CAP-over-boot scan
  overflow + `svgOptions.maxEntries` validation, R3 CAP handler-skip + svgOptions
  edge validation).
- `audit/test/air-web-boot/m701-media-gate-resize.test.mjs` — five additive-fields
  deep-equals gain `flushCapped: 0` (only non-new-file edit).
- `audit/out/m717-air-web-boot/report.md` — this report (under the gitignored `out/`
  tree like the M683/M701 reports; added explicitly because scope names it).

## Verification [T]

- New file: **8/8 pass, exit 0** (R1: 4/4; R2 adds the CAP-over-boot scan-overflow and
  `svgOptions.maxEntries`-validation tests; R3 adds the CAP handler-skip and svgOptions
  edge-validation tests).
- Mutation teeth (each reverted in isolation → exactly its focused test red, restored
  → green, `cmp` byte-identical restore verified): G3 skip disabled (STALE test red,
  "STALE rejection is not recorded as a decode failure"); removing `CAP_EXCEEDED` alone
  from the handler skip (R3 handler test red, `lastError` = CAP message; R2 scan-overflow
  test stays green as documented); G1 `episodeStale` forced false (swap test red); G2
  counter increment removed (cap test red).
- Directed suites: `m701` + `m683` + `m669` + `m566` + `m680` + `m711` + `m717` =
  **72/72 pass, exit 0**.
- Full module suite `node --test test/air-web-boot/*.test.mjs`: R1 **242/242 pass,
  exit 0**; R2 **244/244 pass, exit 0** (242 + 2 new R2 tests). (Pre-existing
  wall-clock-sensitive `m566 r2 P2-2` frame-budget test may flake under host load —
  known M683/M701 flake, not this diff; G1 adds an O(pending) signature build only on
  ticks with pending media.)
- `test/smoke.test.mjs` **6/6**, `test/air-svg/*.test.mjs` **216/216**, both exit 0
  (air-svg untouched; confirms no registry-behavior regression from the boot-side skip).
- Hygiene [T]: `git diff --check` clean; all touched files LF-only (0 CR bytes);
  zero `node:` imports in `src/air-web-boot/*.mjs`; no `package.json` change;
  scope paths only. One transient `audit/probe717.mjs` scratch file from diagnosis
  was deleted before commit (never tracked).

## Limits / follow-ups

- Pure Node stub-assembly evidence only; no real-Chrome re-run. The M654 boxhead
  shape post-M669/M701/M711 and real ResizeObserver behavior of the deferred flush
  remain **【未证实待验】** (unchanged from M701).
- The G1 whole-gate budget stays elapsed-based from the episode's first pending
  tick: a second source joining an ongoing episode shares the episode's remaining
  elapsed budget by design (no fresh budget, no extension); per-source budgets would
  need a diagnostics/policy decision beyond this mission.
- No perf claim (`windowValid=false`, `perfClaim=false`).
