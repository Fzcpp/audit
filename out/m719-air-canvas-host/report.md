# M719: Air canvas host remaining follow-ups after M707

Branch `feat/air-canvas-host-remaining-follow-ups-fro` (worktree `wt-719`, base
`tower-base-20261224`). Scope touched: `audit/src/air-canvas-host/texture-presenter.mjs`,
`audit/test/air-canvas-host/m719-selector-canonicalization.test.mjs` (new in round 1,
11 tests after round 2), and this report. `canvas-backend.mjs` / `errors.mjs` /
`index.mjs` are byte-identical to base (audited below). Evidence is pure Node (no
Chrome, no cargo, no npm install) from the worktree `audit/` dir; line refs are
post-edit lines on this branch. Follows up the M694 report (K1–K6) and M707 report
(F2/F3 closed there, F1 left open). Round 2 (below) closes the round-1 review P2-1
by aligning behavior to the header contract (option b).

## What M707 left open (re-read of the latest module reports)

- M707 closed M694 F2 (canonical entry identity on the resolved backing canvas) and F3
  (disposed-backend last-known cache, DISPOSED-only gating) in `texture-presenter.mjs`,
  and updated the one M694 test that pinned the old K4 expectation.
- M694 K1/K2/K3 were already fixed in M694; K4 was superseded by M707 F3; K5 was closed
  by M707 F2; K6/F1 (wx shim `roundRect`/`ellipse`/`createConicGradient` + real
  save/restore stack) is **cross-scope** (`audit/src/platform/wx/**`) — rechecked below,
  no in-scope code needed.
- Baseline before edits: `node --test test/air-canvas-host/*.test.mjs` -> **240 pass /
  0 fail, exit 0**.

## Concrete remaining in-scope gap found by probing (fixed)

M707 canonicalized *upload* identity, but the readback / dirty / dispose selectors in
`texture-presenter.mjs` spoke three different vocabularies:

1. **`getTextureHandle(el)` / `getTextureHandle(host)` / `getTextureId(el|host)` fell
   back to the primary texture for every non-primary entry.** `resolveEntryFromArg`
   only understood live-entry / `{ id }` / `{ key }` / `key:*` shapes, and
   `getTextureHandle` then fell through to `resolvePrimaryEntry()` for anything else.
   Probe (two uploaded elements A-primary / B): `getTextureHandle(elB)` and
   `getTextureHandle(hostB)` both returned A's handle; an unrelated element also
   returned A's handle; `getTextureHandle(handleB)` returned A's handle while
   `getTextureId(handleB)` correctly returned B's texId. 【代码实证】
2. **`markDirty({ id })` / `markDirty({ key })` / `markDirty('ui')` always returned
   `false`** even though the same spellings worked for `getTextureHandle` — `markDirty`
   only matched entry objects and element/canvas identities. 【代码实证】
3. **`dispose({ id })` / `dispose({ key })` returned `false`** for the same reason, and
   **`dispose(element|canvas)` released only the first matching entry**: a keyed entry
   and an unkeyed entry legitimately sharing one element/backing survived each other
   (first call released one, the sibling texture stayed alive). 【代码实证】

### Fix (`texture-presenter.mjs`, additive, no-arg behavior unchanged)

- `resolveEntryFromArg` (`:1254-1282`) additionally resolves element / backing-canvas
  identities via the existing `lookupEntryByElement` / `lookupEntryByCanvas`, with an
  explicit-id/key-miss guard so `{ id }` / `{ key }` misses never degrade into identity
  matches, plus `{ __raw }` canvas unwrapping to mirror the upload path.
- New `resolveEntriesFromArg` (`:1287-1309`) returns *every* entry a selector names:
  identity selectors match all entries carrying that element/canvas; id/key/handle
  selectors match at most one.
- `getTextureHandle` / `getTextureId` (`:1311-1344`): explicit selectors that match
  nothing now return `null` (never the primary texture); live handle / texId selectors
  resolve through the same per-entry loop `getTextureId` already had. No-argument
  calls still return the primary entry exactly as before.
- `markDirty` (`:2182-2196`) resolves through `resolveEntriesFromArg`, so live entry,
  `{ id }`, `{ key }`, key-string, element and host-canvas spellings all hit;
  `markDirty()` with no argument still dirties the primary entry.
- `dispose(target)` (`:2208-2232`) releases **every** entry the selector resolves to
  (identity case) and accepts `{ id }` / `{ key }` / key-string / handle shapes;
  `dispose()` with no target still disposes the whole presenter. Header contract at
  `:106-128` updated to state the unified selector vocabulary. 【代码实证】

Audited, no change needed (probed, all already correct): rebind-after-dispose cache
freshness (M707 F3 cache tracks the newest backing after release/re-mint and after a
new backend mints a different host for the same element); live-but-empty
`upload({ backend })` descriptor (structured `BACKING_UNAVAILABLE`, already gated by
the M707 round-2 fix — pinned here indirectly via the directed suite);
`uploadAll(disposedBackend)` with several elements (reuses only the last-seen element —
documented M707 behavior, left as-is); canvas-backend `markDirty(host)` / `release(host)`
/ `getContext(host)` aliasing (already pinned by the M707 backend-identity test);
zero-size canonical round-trip through the host spelling. The mock-GL `GL_REQUIRED`
seen while probing built-in `draw({ canvasEl: host })` was test-double incompleteness
(the shared mock lacks shader methods), not a presenter defect.

## Round 2: review P2-1 (header overclaimed selector unification) — closed by aligning behavior (option b)

Round-1 review (`rev-m719-r1`, verdict fix-then-merge, P2-1) found the header
contract overstated unification in two places, both re-probed before editing:

1. `markDirty(handleB)` / `markDirty(texIdB)` returned `false` for a live
   non-primary entry while `dispose(handleB)` and `getTextureHandle(handleB)`
   resolved it — the same vocabulary-drift class this mission exists to close,
   surviving on the markDirty surface. 【代码实证】
2. `getTextureHandle({ id: null, element: elB })` returned `null` and
   `markDirty({ id: null, element: elB })` returned `false` even though the
   element identity names a live entry: the identity fallback was gated on
   `id === undefined && key === undefined`, so an explicit null suppressed
   identity matching. The same held for `{ key: null, canvas }`. 【代码实证】

Fix (option b — align code to the documented contract, preserving the
explicit-miss guard the reviewer verified):

- New `hasExplicitIdOrKey` helper: a null/undefined `id`/`key` counts as
  absent, as does an empty-string `id` (real elements carry `id === ''` with
  no id; entry ids are numbers >= 1, so `''` can never name an entry). Only a
  non-null, non-empty-string explicit `id`/`key` shadows identity matching.
  `resolveEntryFromArg`'s late-binding guard now uses it, and the identity
  fallback also unwraps a carried `element`/`canvas` (so plain
  `{ element }` / `{ canvas }` wrappers and `{ id: null, element }` /
  `{ key: null, canvas }` hybrids resolve by the identity they carry; wrappers
  carrying their own explicit id/key are still guarded).
- `resolveEntriesFromArg` (used by both `markDirty` and `dispose`) now also
  resolves a live handle/texId selector — non-object selectors via the same
  per-entry loop `getTextureHandle`/`dispose` already had, object selectors
  via a final fallback loop. `markDirty(handle)` / `markDirty(texId)` return
  `true` and force re-upload of the owning entry (built-in GL path, where
  texId === handle, and textureManager path, where texId is a distinct
  number; a stale texId still returns `false`).
- Header contract (`:113-125`) rewritten to state the now-true contract
  explicitly: handle/texId selectors apply to readback, markDirty and dispose
  alike; null/undefined `id`/`key` counts as absent while a non-null explicit
  miss never falls through. 【代码实证】

Explicit-id-miss protection preserved and pinned in the new test:
`getTextureHandle({ id: 99999, element: elB }) === null`,
`markDirty({ id: 99999, element: elB }) === false`,
`dispose({ id: 99999, element: elB }) === false` with B's handle not deleted.

One probe nuance recorded honestly: a spread copy `{ ...el, id: '' }` does
*not* resolve by identity in this implementation (`getHandle` returns null),
because spreading the virtual element drops its getter-based properties and
the copy is a different object identity — that is correct identity semantics,
not a selector miss. The empty-string-`id` rule above therefore only matters
for objects that *are* the registered element, and real elements register by
identity. No test pins the spread-copy shape; the pinned contract is the
reviewer's `{ id: null, element }` / `{ key: null, canvas }` hybrid and the
plain `{ element }` / `{ canvas }` wrappers.

## Cross-scope items (documented, not fixed here)

- **F1 recheck — closed upstream, no in-scope action.** `audit/src/platform/wx/wx-env.mjs`
  `defaultCreateContext` now defines `roundRect` / `ellipse` in its no-op method list
  (`:919`), `createConicGradient` (`:934`), and a real `save`/`restore` state stack with
  transform + line-dash snapshots (`:840-879`). A new focused test
  (`m719-...test.mjs`, last test) pins all three plus stack restoration through
  `wx.createCanvas().getContext('2d')` so the M694 K6 note cannot silently regress.
  Whether those no-op path methods are *pixel-accurate* (polygon approximation of
  `roundRect`) remains a platform/wx concern outside this scope.
- **Boot `maxCanvasSize` wiring (M601/M616 F2)** — `audit/src/air-web-boot/boot.mjs`
  still creates the backend without a cap (grep: no `maxCanvasSize` in `air-web-boot`).
  Cross-scope (boot), unchanged here; the opt-in backend cap itself exists and is tested.
- **Real-WebGL2 `r8` verification (M635 F3 / M645 F2)** — still needs a real device;
  pure-Node mocks cannot settle it. Unchanged.
- **Raw-context raw-escape stale texture (M645 F1)** — painting via `__raw` /
  `wrapContexts:false` still advances no dirty version by design; host-side interception
  belongs outside this module. Unchanged.

## Verification (real exit codes from worktree `audit/`)

- Baseline before edits: `node --test test/air-canvas-host/*.test.mjs` -> **240 pass /
  0 fail, exit 0**.
- After edits (round 1): `node --test test/air-canvas-host/*.test.mjs` -> **248 pass /
  0 fail, exit 0** (240 baseline + 8 new in `m719-selector-canonicalization.test.mjs`).
- After round-2 P2-1 fix: directed suite -> **251 pass / 0 fail, exit 0** (240
  baseline + 11 focused tests); focused file standalone 11/11 exit 0. The three
  round-2 tests pin: markDirty live handle/texId on the built-in GL path,
  markDirty numeric texId/handle on the textureManager path (plus stale-texId
  `false`), and null-hybrid / plain-wrapper identity resolution with the
  explicit-`{id:99999}` guard intact.
- Caller regression: `node --test test/air-web-boot/canvas-input.test.mjs
  test/air-web-boot/real-assembly.test.mjs test/air-web-boot/hygiene.test.mjs` ->
  **18 pass / 0 fail, exit 0**.
- Mutation teeth (each applied to `texture-presenter.mjs`, run, restored byte-identical
  via `cmp`):
  - A (restore primary fallback for unmatched `getTextureHandle` selectors): the
    unmatched-selector test turns red (returns primary handle instead of `null`), exit 1.
  - B (dispose releases only the first identity-matched entry): both
    release-every-entry tests turn red (6 pass / 2 fail), exit 1.
  - C (markDirty identity-only, dropping id/key resolution): the `{ id }`/`{ key }`
    markDirty test turns red (7 pass / 1 fail), exit 1.
  - D (round 2 — remove the handle/texId fallback loops from
    `resolveEntriesFromArg`): both round-2 markDirty handle/texId tests turn red
    (9 pass / 2 fail), exit 1; restored byte-identical via `cmp`, focused file
    green again (11/11).
  - F (round 2 — restore the original `id === undefined && key === undefined`
    late-binding guard): the null-hybrid test turns red (10 pass / 1 fail),
    exit 1; restored byte-identical, directed suite green (251/251).
  - Note: an intermediate mutation E (requiring `key !== ''` in addition to
    null-absent) stayed green (11/11) — it weakens a case no caller shape
    exercises (empty-string key), so it was discarded as not load-bearing;
    mutations D and F above are the teeth for the load-bearing behavior.
- Hygiene: `git diff --check` clean; LF only (0 CR) in touched files; zero `node:`
  imports in `src/air-canvas-host/`; diff confined to mission scope plus this report
  (probe scripts under `audit/out/m719-air-canvas-host/` are not committed).
- Full suite (`node --test` from `audit/`) was **not** re-run for this localized
  presenter-selector change; evidence is the directed module suite plus the three
  `air-web-boot` caller files above. 【未证实待验】 for full-suite / browser / wx runtime.

## Files changed

- `audit/src/air-canvas-host/texture-presenter.mjs`
- `audit/test/air-canvas-host/m719-selector-canonicalization.test.mjs`
- `audit/out/m719-air-canvas-host/report.md`

## Follow-ups

- No remaining in-scope canvas-host gaps known after this mission; F1 above is closed
  upstream and pinned by test.
- Cross-scope: boot `maxCanvasSize` wiring, real-WebGL2 `r8` device check, and the
  raw-escape interception note (see Cross-scope items).
