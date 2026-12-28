# M707: Air canvas host upload canonicalization and disposal cache

Branch `feat/air-canvas-host-upload-canonicalization` (worktree `wt-707`, base
`tower-base-20261224`). Scope touched: `audit/src/air-canvas-host/texture-presenter.mjs`,
`audit/test/air-canvas-host/m694-remaining-gaps.test.mjs` (one stale expectation updated),
`audit/test/air-canvas-host/m707-upload-canonicalization.test.mjs` (new, 12 tests after the
round-2 P2-1 fix), and
this report. `canvas-backend.mjs` is byte-identical to base (audited below, no change
needed). Evidence is pure Node (no Chrome, no cargo, no npm install) from the worktree
`audit/` dir; line refs are post-edit lines on this branch. Follows up M694 report F2/F3.
Nothing here is a browser, wx or milestone-gate claim.

## Decisions and implementation

### F2 — canonical entry identity on the resolved backing canvas 【代码实证】

M694 K5 showed `upload(el, { backend })` and `upload(hostCanvas)` minted two presenter
entries/textures for one backing. Root cause: `findOrCreateEntry` keyed element-style
uploads by `entry.element` only and canvas-style uploads by `entry.canvas` only; a host
canvas passed directly resolves as an element (HTMLCanvasElement / fake host carry
`tagName: 'CANVAS'`), so the second upload never matched the first entry.

- `findOrCreateEntry` (`texture-presenter.mjs:1107-1159`) resolves non-keyed uploads by
  element identity first, then by resolved backing canvas (`lookupEntryByCanvas`), so
  `upload(el, { backend })`, `upload(hostCanvas)`, and `{ canvas }` / `{ source }` /
  `{ canvasEl }` descriptors that resolve to the same canvas share one entry, one texture
  and one `entryId`. Explicit `opts.key` keeps its own `key:*` entry namespace.
- `entry.elements` (Set, lazily created) records every element identity that resolved to
  the entry; `rememberEntryIdentity` (`:665-672`) adds identities without dropping earlier
  ones, and `entry.element` keeps the first representative identity.
- `lookupEntryByElement` (`:647-653`) and `lookupEntryByCanvas` (`:655-663`) match the
  identity sets; `entryMatchesTarget` (`:674-678`) backs `markDirty` (`:2115-2131`) and
  per-entry `dispose` (`:2145-2160`), so `markDirty(el)`/`dispose(el)` and
  `markDirty(host)`/`dispose(host)` match either way regardless of which call style
  created the entry, including two elements sharing one backing canvas (both live in
  `entry.elements`). `dispose` still releases the shared GPU texture once via
  `disposeEntry`.
- Backend audit (`canvas-backend.mjs`, unchanged): `ensureHostCanvas` registers the minted
  host in `records` (`:558`), so `markDirty(host)` (`:996`) and `release(host)` (`:1016`)
  already match the element record; pinned by a new focused test.

### F3 — disposed-backend last-known cache (decision: implement) 【代码实证】

Chosen: keep a presenter-side last-known backing cache and degrade disposed-backend
uploads, instead of retaining K4's BACKING_UNAVAILABLE for previously resolved elements.
The one M694 test that pinned K4's failure expectation was updated to the new decision.

- `lastKnownBacking` (WeakMap element -> canvas, plus canvas -> canvas) is recorded on each
  successful backing resolution (`texture-presenter.mjs:983-984`);
  `lastKnownBackendElement` (WeakMap backend -> element) is recorded whenever an upload
  resolves an element through a backend object (`:970`).
- `resolveBacking` tracks whether any backend call rejected with
  `ERR_AIR_CANVAS_DISPOSED` (`:775-801`); only in that case, and only when the element has
  a cached canvas, it returns the cached backing (`:801-804`). A live backend that returns
  null, or a non-DISPOSED error from any resolver, behaves exactly as before (cache never
  consulted; the error propagates; pinned by test).
- `resolveBackendPrimaryElement` (`:927-954`) swallows only DISPOSED from
  `getPrimaryElement()` / `getCanvasElements()` and returns `{ element, disposed }`;
  `upload(backend)` and `upload({ backend })` fall back to
  `lastKnownBackendElement` **only when `disposed` is true** (`:963-985`), and
  `uploadAll(disposedBackend)` reuses that element inside its DISPOSED catch
  (`:2197-2221`). This also closes the residual DISPOSED leak noted in the M694 review
  (backend-as-target shapes). Round-2 fix (rev2-m707-r1 P2-1): a live-but-empty
  backend (e.g. after `backend.release(el)`) no longer resurrects its record through
  the cache — the shorthand fails with structured
  `ERR_AIR_CANVAS_BACKING_UNAVAILABLE`, matching the never-used case, while the
  explicit `upload(el, { backend })` shape may still re-mint through the live backend.
- After dispose the cached backing uploads through the existing M694 K3 path: syncElement
  and getDirtyVersion rejections are swallowed and dirty falls back to `always` (a dead
  backend cannot report versions), so each upload re-uploads the last-known canvas without
  reallocating storage (same entry, same handle).
- Never-resolved elements/backends still fail with structured
  `ERR_AIR_CANVAS_BACKING_UNAVAILABLE` (not a leaked DISPOSED) on a fresh presenter.

## Verification (real exit codes from worktree `audit/`)

- Baseline before edits: `node --test test/air-canvas-host/*.test.mjs` -> **228 pass /
  0 fail, exit 0**.
- After the round-1 edits: `node --test test/air-canvas-host/*.test.mjs` -> **239 pass /
  0 fail, exit 0** (228 baseline + 11 new). After the round-2 P2-1 fix:
  `node --test test/air-canvas-host/*.test.mjs` -> **240 pass / 0 fail, exit 0**
  (12 tests in `m707-upload-canonicalization.test.mjs`); focused file 12/12 exit 0.
  Round-2 mutation teeth: dropping the `primary.disposed` gate in `runUpload` turns
  exactly the new live-empty test red (11 pass / 1 fail, exit 1; `Missing expected
  exception`), then restored byte-identical via `cmp`. Caller regression (round 2):
  `air-web-boot` canvas-input + real-assembly + hygiene -> **18 pass / 0 fail,
  exit 0**.
- Caller regression: `node --test test/air-web-boot/canvas-input.test.mjs
  test/air-web-boot/real-assembly.test.mjs test/air-web-boot/hygiene.test.mjs` -> **18
  pass / 0 fail, exit 0**. `test/air-vnode/*.test.mjs test/air-texture/*.test.mjs` -> 454
  pass / 0 fail, exit 0 in an isolated run.
- Mutation teeth (each applied to `texture-presenter.mjs`, run, restored byte-identical
  via `cmp`):
  - Mutation A (disable canonical canvas lookup in `findOrCreateEntry`): 6 of the F2
    tests turn red, exit 1.
  - Mutation B (disable the disposed-backend cache fallback in `resolveBacking`): 3 F3
    tests (including the updated M694 test) turn red, exit 1.
  - Mutation C (ignore `entry.elements` in `entryMatchesTarget`): 3 markDirty/dispose
    identity tests turn red, exit 1.
- Environment note: `test/air-web-boot/m566-r2-review-fixes.test.mjs` "timer-only dirty
  frames ... frame budget" is a wall-clock threshold test (avg < 25ms) that fails on the
  unmodified baseline on this loaded host too (base 96.45ms; patched 141.88ms) and is not
  caused by this change.
- Full suite (`node --test` from `audit/`, 2026-12-27, host under heavy parallel load): **10088
  tests / 10060 pass / 22 fail / 6 skipped, exit 1** (duration 576,755ms). **Zero failures
  are in `test/air-canvas-host/`** (all 239 pass in the same run). The 22 failures are
  pre-existing on `tower-base-20261224`: committed-artifact/report-freshness mismatches
  (compiler `from-m0a`/`intrinsic-width-proof`, `aot-bundler`, `m2` M361 staging,
  `air-webhost`, `mountir` M300/cli-report, `mountir-kernel` M252/M270/R4/M336) and
  wall-clock/load flakes (`air-vnode` P2-6, `air-web-boot` m566, `css-state-compiler` R1,
  `kernel` R3, `bench-baseline`, `m2` M310). Representative failing files from every family
  were rerun with the base `texture-presenter.mjs` checked out and failed identically
  (deterministic families 8/8 fail; timing files pass isolated or fail on the base file
  too), confirming this change did not introduce them.
- Hygiene: `git diff --check` clean; LF only (0 CR) in the touched files; zero `node:`
  imports in `src/air-canvas-host/`; all edits under the mission scope.

## Files changed

- `audit/src/air-canvas-host/texture-presenter.mjs`
- `audit/test/air-canvas-host/m694-remaining-gaps.test.mjs`
- `audit/test/air-canvas-host/m707-upload-canonicalization.test.mjs`
- `audit/out/m707-air-canvas-host/report.md`

## Follow-ups

- F1 (platform/wx, `audit/src/platform/wx/**`) remains a separate mission (not touched).
- F2 and F3 from the M694 report are closed here.
