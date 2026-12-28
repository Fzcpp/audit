# M626 - air-web-boot follow-up gaps after M566/M609/M610

Scope: `audit/src/air-web-boot/**`, `audit/test/air-web-boot/**`,
`audit/out/m626-air-web-boot/**`. Pure Node tests only; no Chrome launched.
Evidence: 【代码实证】 = read in source / executed tests; 【推断】 = reasoned.

## Baseline (pre-fix) and result (post-fix)

All line numbers are `audit/src/air-web-boot/boot.mjs` unless named otherwise.

- Pre-fix base: `node --test test/air-web-boot/*.test.mjs` 174/175 pass,
  exit 1. The one failure is the m566-r2 P2-2 frame-budget assertion
  (avg < 25 ms, real-assembly 24-svg + 300-rule page) which passes
  standalone (9/9, 945 ms) and fails only under full-suite CPU
  contention - a timing flake in the test, pre-existing on this base,
  unrelated to these gaps.
- Pre-fix m609 + m610 files alone: 12/12 pass, exit 0.
- Post-fix: full suite 180/180 pass, exit 0 (the P2-2 timing assertion
  passed this run; if it flakes under load, rerun the file standalone).
- Mutation teeth: new m626 tests against pre-fix boot.mjs: 0/5 pass,
  exit 1. Against fixed boot.mjs: 5/5 pass, exit 0.

## A. Present/upload counters accuracy

### A1. `presentCalls` counts throwing draws as calls (low) - FIXED

【代码实证】 `presentInsideFrame` (boot.mjs:2258) and `presentGameCanvas`
(boot.mjs:2314) do `stats.presentCalls += 1; stats.presentedFrames += 1;`
immediately after `presenter.draw(...)` returns. The real presenter
(`air-canvas-host/texture-presenter.mjs` `draw()`) throws
`TEXTURE_NOT_READY` / `DRAW_FAILED` / `DRAW_TARGET_UNSUPPORTED` when the
draw fails, so a throwing draw increments neither counter here - but the
throw propagates out of `presentWithIsolation` into `presentError` and
`render()` then fails the frame. That part is honest. The dishonest part:
`presentCalls` is incremented only on success too, so `presentCalls`
double-counts as a success counter and there is no failure counter; the
`presentErrors` stat only counts hook throws caught in
`presentWithIsolation` (`stats.presentErrors += 1`). A draw that throws
inside `presentInsideFrame` is recorded as a frame error but neither
`presentCalls` nor `presentErrors` moves. Fix (localized): increment
`presentCalls` before the draw attempt and `presentErrors` on a throw,
keep `presentedFrames` success-only. Backward compatible: existing tests
assert `presentedFrames` and success-path totals only.

### A2. `uploadedFrames` counts presenter-reported uploads only (by design)

【代码实证】 `uploadMainCanvas` (boot.mjs:2218) increments
`stats.uploadCalls` on every call and `stats.uploadedFrames` only when
`result.uploaded === true`. The presenter itself distinguishes
`skippedUnchanged` (see `texture-presenter.mjs` getStats). Boot has no
`uploadSkipped` counter, so `uploadCalls - uploadedFrames` mixes
"no canvas / mode" early returns (not counted in uploadCalls either -
the count happens after those guards) with presenter skips. Acceptable:
guards are before the increment, so the delta is exactly presenter
non-upload results. No change; noted for completeness. Severity: none.

### A3. `reused` counts pops, not verified hand-outs... actually verified (none)

【代码实证】 `allocateBootTexturePage` (boot.mjs:1504) increments
`bootTexturePageReusesTotal` only after the free-stack pop passes the
live/retired checks and the `bootPipelineTextureBound` probe. A page
probed as re-bound is retired without counting. Correct. The subtle
case: pages pushed back after a failed `createImageTexture`
(boot.mjs:1647) were popped (counted as reuse) but never handed out -
so `reused` can overcount by the failed-upload count. Minor diagnostic
drift, bounded by failure count. Fix: count at successful stamp time
instead. Low risk, included below since it is one line moved.

### A4. `textures.failed` counts first-failure only (by design, asymmetric)

【代码实证】 `textureFailedResources` (WeakSet, boot.mjs:654) makes each
resource count one failure ever; `textureUploadsTotal` (boot.mjs:1659)
counts every successful upload including re-uploads of a released
resource. So `uploaded - failed` is not a page count and was never
claimed to be. `pages` is the live count. Honest as documented
(header boot.mjs:160). No change.

## B. Page pool interaction with sync guards

### B1. Uploaded-but-uninserted resources leak their page (medium) - FIXED

【代码实证】 `prepareResourceForRuntime` (boot.mjs:1606) uploads and
stamps the resource, then callers call `insertOwnedResource`
(boot.mjs:1456). `insertOwnedResource` returns `false` without retaining
the key when: the key is already present and not boot-owned (caller /
assembly entry wins), the owned kind mismatches (svg vs doc), or
`resourceTargetSetIfAbsent` loses a race. In all three cases the
resource keeps `textureRef`/`page`, is added to `bootTexturePages` /
`bootTexturePageOwners`, but has refcount 0 in `bootResourceKeyRefs` -
no prune loop will ever release it (prunes iterate owned keys), so the
page and its GL texture leak for the boot lifetime. The doc path
guards the descriptor-collision case before upload (boot.mjs:1869,
m866 r3 fix), but the ranking race (assembly inserting the same key
between prepare and insert) and kind mismatch remain reachable.
Fix (localized): in `insertOwnedResource`, when insertion fails after
the resource already owns a boot page that is not referenced by any
other synced key, release it via the existing `releaseBootTexturePage`
path. Guard with the refcount map: only release when
`bootResourceKeyRefs` has no entry for the resource (zero synced keys),
so a resource legitimately shared under other keys is untouched.

### B2. Reserved-page guard vs sync: `bootTexturePageRetired` in allocate (none)

【代码实证】 `allocateBootTexturePage` skips retired pages both in the
free-stack probe (boot.mjs:1508) and the fresh scan (boot.mjs:1520).
`prepareResourceForRuntime` early-returns stamped resources
(boot.mjs:1608) - including a resource whose page was retired while its
stamp could not be cleared (frozen resource, boot.mjs:1567). That is
the intended fail-closed behavior (stamp still points at a live
texture). No gap.

### B3. Failed upload pushes the page to the free stack without re-probe (low)

【推断】 boot.mjs:1647 pushes the allocated page back to
`bootTexturePageFree` on `createImageTexture` throw. If the pipeline
half-registered the page before throwing, the next allocation re-probes
with `bootPipelineTextureBound` (boot.mjs:1509) and retires it - safe.
Only cost is a wasted probe. No change.

## C. Img cache invalidation

### C1. `docImageResourceCache` never invalidated while boot lives (low)

【代码实证】 `docImageResourceCache` (boot.mjs:614) is keyed by raw src
with `{ entry, resource }` and validated by entry identity in
`docResourceFor` (boot.mjs:1447): a new decoded entry for the same src
(vnode reload after base change writes a fresh entry object into
`doc._imageCache`, `air-vnode/nodes.mjs:342`) correctly misses and
builds a new resource. But entries for srcs that left the DOM stay in
the map forever (append-only, like `doc._imageCache` itself). Memory
only; the page pool releases the texture correctly on prune
(boot.mjs:1838, 1897). Under 500-img churn with distinct srcs the map
grows by one small object per distinct src - same growth class as the
vnode cache it mirrors. Bounded fix available (delete cache entries
whose src is absent from liveDocImageSrcs during sync) but it changes
the documented "returning src reuses the cached resource" behavior
(boot.mjs:146) for a memory-only gain. Decision: NO code change;
recorded as follow-up (see Follow-ups). Severity: low.

### C2. Base-change staleness handled (none)

【代码实证】 `invalidateMediaBaseUrlCache` + predicted-keep pre-prune
(boot.mjs:1823) + doc/doc-alias kind transitions in
`insertOwnedResource` (boot.mjs:1467) cover `<base href>` rewrites;
pinned by m566 r1/r2/r3 tests. The header JSDoc (boot.mjs:146-147)
still says "the same src returning later reuses the cached resource /
texture page" - after M610 a pruned page is released, so a returning
src reuses the cached *resource object* but re-uploads (possibly onto
the reused pooled page). Stale comment; wording fix included below.

## D. SVG registry refresh triggers

### D1. DPR-only resize does not re-rasterize SVG (low, mostly out of scope)

【代码实证】 `noteMediaViewportChanged` (boot.mjs:1985) fires
`svgRefreshNeeded = true` on width/height/dpr key change, so boot does
refresh the registry. But `reconcile()` (`air-svg/registry.mjs`)
re-registers only on signature change, and the default variant spec
uses the registry's fixed `defaultDpr` (registry created without a
`dpr` option, boot.mjs:1338) - so a DPR-only change refreshes but
produces the same `@<dpr>` variant key and no re-decode. This matches
the m566 r4 review note ("DPR-only host resize caused 0 decodes...
worth a follow-up check"). A correct fix needs the registry to accept
a live dpr (air-svg scope) or boot to recreate the registry on dpr
change (heavy: drops all entries). Not localized in air-web-boot;
filed as a finding. Severity: low (slight raster softness at dpr > 1
after a resize; initial dpr is honored by the platform default).

### D2. `recordsAffectSvgResources` structural gate (none)

【代码实证】 boot.mjs:1744-1755: structural records trigger refresh
only when a registered svg is detached; subtree/style/link records
always do. New svg insertion arrives as a child-list record on a
subtree containing an svg (`subtreeHasSvgOrStyle`), so registration
works. Pinned by m566 tests. No gap found.

## E. Dispose cleanup

### E1. Post-dispose diagnostics serve the pre-dispose snapshot (low) - FIXED

【代码实证】 `cleanupResources` (boot.mjs:2670) calls
`releaseAllBootTexturePages()` then clears the pool (boot.mjs:2751),
but `lastMediaSnapshot` was captured before that (boot.mjs:2738) and
never rebuilt. `getDiagnostics` (boot.mjs:3553) returns
`lastMediaSnapshot` when `mediaDisposed`, so after dispose
`imageResources.textures.pages` still reports the pre-dispose live
count instead of 0, and `poolFree`/`poolRetired`/`reused` are stale.
Fix (localized): rebuild the snapshot after the pool teardown (guard
the loader-stats read - loader is disposed by then but still
referenceable; simplest is to capture a fresh `buildMediaSnapshot()`
after line 2757 while `docImageLoader` is nulled only later... order:
pool cleared at 2751-2757, loader nulled at 2758. Rebuild between
2757 and 2758, assigning `lastMediaSnapshot` /
`boot.imageResources`).

### E2. Dispose does not clear `docImageResourceCache` (low) - FIXED (with E1)

【代码实证】 `cleanupResources` clears `ownedResourceKinds`,
`syncedResources`, `svgEnsureRejected` (boot.mjs:2743-2749) but not
`docImageResourceCache` (boot.mjs:614) nor `bootResourceKeyRefs`
(cleared inside `releaseAllBootTexturePages`, boot.mjs:1599 - that one
is fine). A disposed boot is terminal (`init()` rejects after dispose),
so nothing can resurrect the cache; it is purely retained memory until
the boot object is GC'd. Clearing it is one line and makes dispose
complete. Included.

### E3. Frozen-resource dispose edge (none)

【代码实证】 `releaseAllBootTexturePages` (boot.mjs:1595) iterates a
copy of owners; a frozen stamp retires the page and keeps the binding,
then `handle.dispose()` destroys all pipeline textures right after
(boot.mjs:2777). Correct order. No gap.

## Fix decision (Phase 2)

Localized, backward-compatible fixes in `boot.mjs` only:

1. A1: `presentCalls` increments before the draw; throws increment
   `presentErrors`. `presentedFrames` stays success-only.
2. A3: `bootTexturePageReusesTotal` increments when a reused page is
   successfully stamped (moved from pop time to prepare-success time,
   only for pages that came from the free stack).
3. B1: `insertOwnedResource` failure after a successful upload releases
   the page when the resource has zero synced keys.
4. C2: header comment corrected for M610 release/re-upload semantics.
5. E1+E2: dispose rebuilds the media snapshot after pool teardown and
   clears `docImageResourceCache`.

Not fixed (documented):
- C1 cache retention - memory-only, mirrors vnode cache; needs a
  product decision on the reuse contract. Follow-up scope:
  air-web-boot prune of `docImageResourceCache` against
  `liveDocImageSrcs` (one-line loop, but changes returning-src
  re-upload behavior; needs its own mission + test).
- D1 live-dpr SVG variants - needs air-svg registry support
  (`dpr` as a function option or refresh-time spec override).
  Filed via tower.finding.
- M610 follow-up (already filed): `createAssemblyTexturePipeline`
  lacks per-page release; reuse stays retire-only with the real
  assembly. Air-assembly scope.

## Focused tests

New `test/air-web-boot/m626-followup-gaps.test.mjs` (5 tests):
presentCalls/presentErrors on a throwing present hook and on a throwing
presentGameCanvas draw; reused counting with a failed upload on a pooled
page; B1 leak release on a lost insert race; post-dispose snapshot zeros
with loader stats preserved. Run from `audit/`:
`node --test test/air-web-boot/*.test.mjs` (exit code is the suite
verdict; the pre-existing P2-2 timing flake may fail under load - rerun
that file standalone to confirm).
