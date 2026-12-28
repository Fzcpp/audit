# M776 — Air canvas host follow-ups after presenter (M753)

Scope: `audit/src/air-canvas-host/**`, `audit/test/air-canvas-host/**`,
`audit/out/m776-air-canvas-host/**`. Base: M753 tip `5b60bfa8` already on this
branch (verified `git merge-base --is-ancestor`). All evidence below is
【代码实证】 from the probe + directed runs on this worktree; no browser /
WeChat claim is made.

## What M753 already fixed (read, not redone)

`5766116b` + `5b60bfa8`: no-arg/native `markDirty` resolves the primary entry
(keyed-only presenters included), upload results (`{entryId, texId, handle}`)
are accepted selectors, null selectors take the no-arg path and never match a
zero-size (`texId: null`) entry, and the M719 explicit-id miss guard is
restored for every naming field in precedence order
`key > id > entryId > handle/texId`. The 9 M753 tests still pass unchanged.

## Concrete remaining gaps found by probing (before-fix probe)

Two-entry presenter (A primary 10×10, B 20×20), probed in `probe.mjs`:

| Probe | Before | Contract violated |
| --- | --- | --- |
| `getTextureInfo(rB)` / `(rB.handle)` / `({entryId})` / `(canvasB)` | always A (`width 10`) | info readback ignored its selector entirely |
| `getTextureInfo(99999).ready` | `true` (primary leaks) | unmatched selector must not fall back to primary (M719/M753 contract) |
| `drawReady(rA-result)` after disposing A | `true` (sibling B readiness) | explicit selector answered for the wrong entry |
| `getTextureHandle({texture: rB.texture})`, `markDirty({texture})` | `null` / `false` | upload results carry the handle as `texture` too, but only `handle` was accepted |
| `dispose(null)` | `true`, whole presenter disposed, later `markDirty()` threw `DISPOSED` | explicit null tore down everything, unlike every other surface where null is the no-arg primary path |
| primitive readbacks (`0/false/''/'1'`) | `null`/`false` (already safe) | — kept as regression pins; the stored-handle truthiness check was the fragile part |

Not gaps (verified, left alone): bare numeric `entryId` stays unmatched (it
is ambiguous with texId/handle/key numbers; `{entryId}`/`entryId` fields are
the entry-id spellings), `dispose(undefined)` still disposes (indistinguishable
from `dispose()`), `{glTexture}` stays unmatched (built-in-draw override
spelling, not a readback selector), legacy `draw({handle})` pass-through is
unchanged (boot never passes `handle` there), rebuilt `getTextureHandle(old
Result)` resolving by entryId to the new handle is correct.

## Fixes (`src/air-canvas-host/texture-presenter.mjs` only)

- **G1 `getTextureInfo(selector)`** — new optional selector argument resolved
  through the same guarded vocabulary as `getTextureHandle`/`getTextureId`
  (new `resolveReadbackEntry` helper shared by all three). No-arg/null keeps
  the exact primary-entry behavior (all existing callers, incl.
  `air-web-boot`, unaffected); an explicit unmatched selector returns the
  not-ready shape (`ready:false, handle/texId:null, width/height:0`) instead
  of leaking the primary entry.
- **G2 `drawReady(selector)`** — optional selector forwarded to
  `getTextureInfo(selector)`; unmatched/disposed ⇒ `false`.
- **G3 `{ texture }` selector** — treated like `{ handle }` in
  `resolveEntryFromArg` (after `handle`/`texId`, before identity) and in
  `resolveEntriesFromArg`, with the same M753 miss guard: a stale
  `{texture, canvas}` hybrid resolves nothing and dirties/releases nothing;
  `null` defers to identity; a live `texture` wins over a carried identity.
- **G4 `dispose(null)`** — explicit `null` returns `false` (unmatched
  selector) and never disposes the presenter; only the no-argument form
  (or explicit `undefined`, indistinguishable) disposes everything.
- **G5 primitive readbacks** — `getTextureHandle`/`getTextureId` now share
  `resolveReadbackEntry`: object selectors go through the guarded resolver;
  a primitive matches only by strict equality with a live (non-null) texId
  or live/stored handle. A manager resize re-mint makes the old texId/handle
  stale — verified they resolve nothing while `{entryId}` still reaches the
  live handle.

Header contract comment updated to describe the unified selector vocabulary
(including `getTextureInfo`/`drawReady` selectors and the `dispose(null)`
rule). No other source file touched; `canvas-backend.mjs` unchanged.

## Tests

New `test/air-canvas-host/m776-presenter-selector-followups.test.mjs`
(8 tests): G1 info across every selector shape + no primary leak on misses;
G1/G2 disposed-primary follow-through; G3 `{texture}` across
readback/markDirty/dispose + stale-hybrid guards; G4 `dispose(null)` no-op
then no-arg teardown; G5 primitive strictness + textureManager re-mint
staleness (real `air-texture` manager).

Directed runs (this worktree, Node v24.15.0):

- `node --test "test/air-canvas-host/*.test.mjs"` → **268 pass / 0 fail**
  (260 pre-existing + 8 new; the glob form is required — a bare directory
  argument fails with `MODULE_NOT_FOUND` on this Node/Windows setup, which
  is a runner quirk, not a test failure).
- Consumer check `node --test "test/air-web-boot/*.test.mjs"` →
  254 pass / 1 fail. The single failure
  (`m566-r2-review-fixes.test.mjs` timer-dirty frame budget, avg 42.46ms vs
  25ms wall-clock budget) **reproduces identically with M776 stashed**
  (`git stash --keep-index`), i.e. pre-existing machine-load flake outside
  this scope — not caused by this change.

## Follow-ups left open (out of scope / deliberate)

- Bare numeric entryId selectors remain unmatched by design (ambiguity);
  `{entryId}` / `{id}` / upload results are the spellings.
- `{glTexture}` / `{textureHandle}` are built-in-draw override spellings,
  not readback selectors; intentionally not added to the readback vocabulary.
- Legacy `draw({handle: <uploadResult>})` still passes the value through
  verbatim to drawFn/renderer; no production caller does this (boot passes
  no `handle`), so it was left as-is rather than inventing new semantics.
