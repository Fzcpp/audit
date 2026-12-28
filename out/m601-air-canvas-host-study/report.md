# M601: Air canvas host deferred gap study and localized fixes

Scope read: `audit/src/air-canvas-host/{canvas-backend,texture-presenter,errors,index}.mjs`
(971 + 2108 + 43 + 13 lines), all tests in `audit/test/air-canvas-host/`, direct
callers `audit/src/air-web-boot/boot.mjs` (backend creation ~:1671, presenter
upload :1084-1093) and `audit/src/air-vnode/nodes.mjs` (canvas surface :456-499,
dimension reflection :210-229). Baseline directed run before any change:
159 pass / 0 fail / exit 0 (`node --test test/air-canvas-host/*.test.mjs`,
from `audit/`; note `node --test test/air-canvas-host/` on Windows reports the
directory itself as one failing pseudo-test).

Line references are for this branch's `canvas-backend.mjs` unless named otherwise.

## Already-covered behavior (no gap, re-verified)

- M582 G1/G2/G3/G7 fixes are in place and regression-tested:
  `getDirtyVersion` sync-on-read (`canvas-backend.mjs:841-854`), adopted-canvas
  tracked-dims compare in `syncHostCanvasSize` (`:469-514`), opt-in
  `adoptHostCanvasElement` (`:408`, detection `:187-199`), `zeroClampedSyncs`
  stat, `wrapContexts:false` header caveat (`:41-42`).
- Presenter resize path: `syncBackendSize` (`texture-presenter.mjs:793-797`)
  calls `backend.syncElement` before resolving the backing, and upload forces
  reallocation on size change (`:922-948`). Zero-size releases GPU storage
  (`:891-905`); oversize throws `SIZE_EXCEEDED` (`:907-917`, cap from
  `options.maxSize` or GL `MAX_TEXTURE_SIZE` at `:999-1003`).
- Boot caller creates the backend without any cap option and uploads via
  `presenter.upload(canvas, { backend })` (`boot.mjs:1671-1681`, `:1084-1093`),
  so backend-side changes must stay default-off backward compatible.

## Confirmed gaps (pure-Node probes, this worktree)

| # | Gap | Evidence | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G4 | `readDimension` (`canvas-backend.mjs:137-162`) parses attributes with `Number()`: `"1e3"`->1000, `"0x20"`->32, `"3.5e1"`->35, `"  "`->0 clamped to 1. The air-vnode reflection (`nodes.mjs:210-218`) instead takes leading digits (`42px`->42, `1e3`->1, `0x20`->0), so the element's own `width` getter and the backend disagree on the same attribute. HTML unsigned-long parsing is also leading-digits-then-fallback. Deferred by M582 pending a contract decision. | probes, code | low-medium | yes |
| G8 | No backend size cap: a 100000x100000 attribute syncs unchecked (`canvas-backend.mjs:469-514`); only the presenter guards the GL path. Backend-only consumers can request absurd allocations. Deferred by M582 pending a cap policy decision. | probe, code | low | yes (opt-in cap) |
| R1 | `getDirtyVersion` throws `SIZE_SYNC_FAILED` when the tracked backing's width setter throws (frozen host canvas): the sync-on-read at `:848-850` propagates. A read-only version query must never throw for a sync failure; `syncElement` keeps the structured throw. | probe, code | low-medium | yes |
| G5 | Backing size follows attributes/properties only, never CSS layout size. Contract-correct (HTML canvas). | M582 probe C | info | no |
| G6 | Presenter `upload` propagates a disposed backend's `DISPOSED` from `syncElement` verbatim. Acceptable fail-closed; cosmetic only. | M582 probe S | low | no (documented) |

## Fixes implemented (all in `canvas-backend.mjs`, default-off compatible)

- G4: attribute parsing now mirrors the air-vnode unsigned-long reflection:
  leading ASCII whitespace skipped, leading digit run parsed, everything else
  (no leading digit) falls through to the property read, then the 300/150
  default. `42.9` still floors to 42 (digit run `42`), `42px` now reads 42
  (matching the element getter instead of 300), `1e3` reads 1, `0x20` reads 0
  (clamped to a 1px backing, counted in `zeroClampedSyncs`). Property reads
  keep the existing numeric coercion (finite, >= 0, floored), so canonical
  numeric properties from real host canvases are unchanged. Canonical integer
  attributes (the only shape boot/games write) parse identically before and
  after.
- G8: new opt-in `options.maxCanvasSize` (positive finite number; invalid
  values throw `INVALID_OPTIONS` at creation). When set, `ensureHostCanvas`
  throws the existing structured `SIZE_EXCEEDED` before minting/adopting when
  the requested size exceeds the cap on either axis, and `syncHostCanvasSize`
  throws it when a later resize exceeds the cap (previous size and dirty
  version untouched). Default unset: no cap, behavior byte-identical.
- R1: `getDirtyVersion`'s sync-on-read is wrapped; a sync failure (e.g. a
  throwing backing setter) returns the last known version instead of throwing.
  `syncElement` and `getContext` keep their structured `SIZE_SYNC_FAILED`.

Not changed: `texture-presenter.mjs`, `errors.mjs`, `index.mjs` (the cap reuses
the existing `SIZE_EXCEEDED` code; no new export). Boot is not wired to pass
`maxCanvasSize` (out of scope); a follow-up can pass the GL-derived cap there.

## Verification

- New tests: `test/air-canvas-host/m601-deferred-gaps.test.mjs` (G4 parsing
  matrix incl. vnode-reflection agreement, G8 cap on create/resize/adopt paths,
  R1 frozen-backing readback, edge matrix for null/undefined/empty/duplicate,
  1500-element perf guard with cap enabled).
- Directed: `node --test test/air-canvas-host/*.test.mjs` from `audit/`.
