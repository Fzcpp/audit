# M694: Air canvas host remaining gaps after M675

Scope touched: `audit/src/air-canvas-host/{canvas-backend,texture-presenter}.mjs`,
`audit/test/air-canvas-host/m694-remaining-gaps.test.mjs` (new, 6 tests), this report.
Evidence is pure Node (no Chrome, no cargo, no npm install) from the worktree `audit/`
dir. Line refs are post-fix lines on this branch.

## Baseline and re-verification

- Baseline before edits: `node --test test/air-canvas-host/*.test.mjs` -> **222 pass / 0 fail,
  exit 0**. M675 already proved the base wrapping paths (gradients, shadow/composite,
  roundRect/ellipse, transform stack) forward cleanly; M645 already proved shared-owner
  fan-out, release/dispose unregistration, and resolver order. This mission probed the
  four named areas for what those reports left open: failure paths, disposal edges,
  mixed call styles, and readback counters.

## Confirmed gaps, fixes, and documented no-code decisions

| # | Gap | Evidence (post-fix lines) | Severity | Disposition |
|---|-----|---------------------------|----------|-------------|
| K1 | **Throwing paints bumped dirty before the host call.** `registerWrappedOwner` called `owner.onMutate()` before `Reflect.apply`, so a host paint that threw (e.g. tainted `drawImage`) advanced the version although nothing was painted; a resolver that threw (e.g. FACTORY_FAILED during source mint) also bumped and never reached the host. Probe: 3 throwing paints -> delta 3. | `canvas-backend.mjs:133-158` (bump now after the call, `:151-155`) | medium (presenter re-uploads phantom frames; version lies about pixels) | **yes — fixed** (defer bump until `Reflect.apply` returns; resolver failure propagates before any bump) |
| K2 | **Readback counter counted failed fallback encodes.** `tryEncodeViaRealBacking` incremented `toDataURLFallbackEncodes` before `encodeCanvas.toDataURL(...)`; when the encode threw, the catch returned null (caller raised TO_DATA_URL_UNSUPPORTED) but the stat had already counted a successful encode. | `canvas-backend.mjs:909-911` | low (observability only) | **yes — fixed** (increment after the encode returns) |
| K3 | **Presenter leaked DISPOSED from a dead backend.** `runUpload` calls `syncBackendSize` (`texture-presenter.mjs:804`) then `resolveBacking`/`resolveDirtyVersion` on the injected backend; after `backend.dispose()` every one rejects DISPOSED synchronously, so an explicit host-canvas upload crashed instead of degrading. | `texture-presenter.mjs:731-759` (callBackend), `:804-817`, `:824-836` | medium (teardown-order crash in boot/worker shutdown) | **yes — fixed** (DISPOSED-only fall-through at all three sites; non-DISPOSED failures still propagate, pinned by test) |
| K4 | **Virtual-element uploads cannot survive backend disposal.** After K3, `upload(el, { backend })` on a disposed backend still fails BACKING_UNAVAILABLE: the backend is the only mint/cache path (`getOrCreateHostCanvas`/`getContext` both reject). No presenter-side cache lookup exists. | probe P3 (post-fix): BACKING_UNAVAILABLE; `texture-presenter.mjs:731-759` | low (dispose-then-upload of a virtual element is a caller bug; the error is now structured, not a leak) | **no code — documented**; explicit host-canvas uploads work (no backend resolution needed). Follow-up F3 below if this shape appears in boot. |
| K5 | **Mixed call styles mint duplicate presenter entries.** `upload(hostCanvas)` and `upload(element, { backend })` for the same backing create two entries/textures (probe P9/P9b: 2 textures, second reason 'created'), because `findOrCreateEntry` keys element-style by element identity and canvas-style by canvas identity with no cross-lookup. | `texture-presenter.mjs:1018-1056` | low-medium (double GPU memory + stale primary if styles are mixed per frame; single-style callers unaffected) | **no code — documented decision**: merging entries risks breaking element-targeted `markDirty`/`dispose` semantics (both match by `entry.element === target || entry.canvas === target`); canonicalizing on the backing canvas is a behavior change needing its own mission. Follow-up F2. |
| K6 | Hosts lacking `roundRect`/`ellipse`/`createConicGradient` surface `undefined` on the wrapper (M657 G2 / M675 K3, still open in `audit/src/platform/wx/wx-env.mjs`). | `canvas-backend.mjs:128-129`; pinned by `m657-real-canvas2d.test.mjs:222-226` | medium (wx fallback only) | **no — out of scope** (platform/wx), follow-up F1 unchanged |

## Fixes implemented (all inside `audit/src/air-canvas-host/**`)

- K1 `canvas-backend.mjs` `registerWrappedOwner` (`:133-158`): source resolution still
  runs first and still propagates resolver throws; the dirty fan-out now runs after
  `Reflect.apply` returns, so throwing paints/resolvers never bump. Successful-call
  semantics unchanged (one bump per paint, shared-owner fan-out intact).
- K2 `canvas-backend.mjs` `tryEncodeViaRealBacking` (`:909-911`): `encoded` captured,
  counter incremented, value returned.
- K3 `texture-presenter.mjs`: `syncBackendSize` (`:804-817`), `resolveBacking`
  backend chain (`:731-759`), and `resolveDirtyVersion` (`:824-836`) each swallow
  only `ERR_AIR_CANVAS_DISPOSED` and fall through to the next signal; all other
  errors propagate unchanged. Signatures backward compatible.

## Verification (real exit codes from worktree `audit/`)

- After edits: `node --test test/air-canvas-host/*.test.mjs` -> **228 pass / 0 fail,
  exit 0** (222 baseline + 6 new in `m694-remaining-gaps.test.mjs`).
- Caller regression: `node --test test/air-web-boot/canvas-input.test.mjs
  test/air-web-boot/real-assembly.test.mjs` -> **15 pass / 0 fail, exit 0**.
- Mutation teeth (each applied, run, restored byte-identical via `cmp`):
  - K1 revert (bump before apply) turned the new wrapping tests red (`MUT1_EXIT=1`).
  - K2 revert (counter before encode) turned the readback test red (`MUT2_EXIT=1`);
    the test mints a 2d context first so the copy branch actually reaches encode.
  - K3 revert (unguarded syncElement) turned the presenter test red (`MUT3_EXIT=1`).
- Post-fix probes: throwing paints delta 0; resolver throw delta 0, host never called;
  failed encode counter 0; disposed-backend element upload now structured
  BACKING_UNAVAILABLE; explicit host-canvas upload succeeds.
- Hygiene: `git status` shows only the three scope paths (plus this report); zero
  `node:` imports in `src/air-canvas-host/`; LF only (0 CR).

## Follow-ups (out of scope, propose new missions)

- F1 (platform/wx, `audit/src/platform/wx/**`): add `roundRect`/`ellipse`/
  `createConicGradient` plus a real `save`/`restore` stack to `defaultCreateContext`
  (M657 F1 / M675 F1, still open).
- F2 (presenter, `audit/src/air-canvas-host/**`): canonicalize entry identity on the
  resolved backing canvas so `upload(host)` and `upload(el, { backend })` share one
  texture; audit `markDirty`/`dispose` element+canvas matching before landing.
- F3 (presenter/boot): decide whether a disposed backend should keep a last-known
  element->canvas cache so virtual-element uploads survive disposal, or keep the
  structured BACKING_UNAVAILABLE (K4).
