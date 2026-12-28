# M721 air-texture remaining follow-ups from M705

Scope audited (read-only except `src/air-texture/**`, `test/air-texture/**`, `out/m721-air-texture/**`):
5 sources (`texture-manager`, `glyph-page`, `image-registry`, `image-resource-uploader`, `index`),
15 test files before M721 (plus `m721-gaps.test.mjs` added here), and read-only checks of the
cross-scope callers noted by M692/M705. Inputs: M705 report `audit/out/m705-air-texture/report.md`
(G1-G9 ledger, G4/G5 closed there) and M692 report `audit/out/m692-air-texture/report.md`.
Baseline: pure Node v24.15.0, no Chrome/cargo/npm install. Directed baseline before M721 edits
was re-verified green as part of the post-change run below (187 tests at M705 + 4 new here = 191).

## M692/M705 ledger — status after M721 (all 【代码实证】 unless noted)

| ID | Gap | Status after M721 |
|---|---|---|
| G1 | `air-font/glyph-atlas.mjs` O(pages x glyphs) LRU victim scan | Out of scope (`src/air-font/**`) — re-checked read-only this run (`clearDynamicPage` now `:619`, `lookupRecord` `:697`, `hasGlyph` `:725`); still a follow-up owned there |
| G2 | `glyph-atlas.mjs` `clearDynamicPage` O(stale x aliases/placements) | Out of scope — same |
| G3 | `glyph-atlas.mjs` linear codePoint lookup; `hasGlyph` perturbs LRU | Out of scope — same (header still promises has/get parity, not neutrality) |
| G4 | `image-registry` stats/error reconciliation | M705 closed falsy-throw normalization. **M721 hardens two residual edges**: throwing `.code` getter no longer crashes `getStats()`; stale mid-flight settles are marked (`ERR_AIR_TEXTURE_STALE_LOAD` + `stale:true`) and stay out of live error state/codes while counting cumulatively |
| G5 | `texture-manager` per-format/refcount histogram | Closed in M705 (`getFormatStats()`); unchanged, re-verified by the directed suite |
| G6 | `glyph-page.blit` invisible in `getStats()` | Closed in M692; probe this run confirms `failedAllocs` is already reported, so nothing to add |
| G7 | `image-resource-uploader.allocatePage` lowest-free scan | Reviewed again: bounded by `maxEntries`, `pageToSrc` kept in sync by publish/unpublish; no change (M692/M705 no-code stands) |
| G8 | `air-assembly/texture-pipeline.mjs` `createImageTexture` page collision ignores mismatched spec | Out of scope (`src/air-assembly/**`) — re-checked read-only: still `texture-pipeline.mjs:382-383` returns the existing entry for the page without comparing src/dims/content; follow-up owned there |
| G9 | `image-registry` unbounded distinct resourceIds, failed entries retained | No-code stands (explicit lifecycle; growth observable via `getStats()`); no production callers found |

M676 F7 (opt-in automatic eviction) and F8 (handle-based defrag) remain cross-module no-code
decisions; M721 changes no entry lifecycle, cap, pinned stats shape, or `{x,y}` glyph-page API.

## What M721 changed

### 1. Defensive error-code reads (registry + uploader)

Both `getStats()` implementations read `err.code` per recorded error. A decoder/manager that
throws an Error with a throwing own `.code` getter made `getStats()` itself throw (probe:
`code getter boom` out of both modules), which also broke the dirty-batch best-effort sync path's
assumption that stats reads are safe. Both modules now funnel code reads through a local
`safeErrorCode(err)` (try/catch → `'UNKNOWN'`), matching their existing non-string/empty-code
mapping.

### 2. Uploader falsy-throw normalization (symmetry with M705 registry fix)

`image-resource-uploader.recordError` stored the manager's thrown value verbatim. A falsy throw
from `createTexture`/`updateSubTexture` (e.g. `throw null`) therefore left
`getError(src) === null` — indistinguishable from "no error recorded" — while `errors.size`
counted it, and the caller saw the falsy value instead of an Error.
`recordError` now wraps falsy throws in
`new Error('createImageResourceUploader: texture operation threw a falsy value')`, records that,
and throws it, so `getError(src)`, the caller-visible throw, and `errorCodes` reconcile exactly
like the M705 registry path. Truthy thrown values (including non-Error strings) are recorded and
propagated unchanged — pinned by the existing suites and the new tests.

### 3. Registry stale-settle marking (`ERR_AIR_TEXTURE_STALE_LOAD`)

A load invalidated mid-flight (release / re-register / `releaseAll`) settles by throwing a plain
Error ("released or replaced while loading") that is indistinguishable from a real decode/create
failure except by entry-identity inspection. It counted in cumulative `loadErrors` (M692 pinned)
but a caller catching it could not tell "this resource died" from "the image is corrupt".
The stale error now carries `code = 'ERR_AIR_TEXTURE_STALE_LOAD'` and `stale = true`. Live-state
accounting is unchanged: the captured entry is gone or replaced, so the settle still only counts
in `loads`/`loadErrors` and never enters `states.error`, `errorCodes`, or the replacement entry's
`error` slot (all re-pinned here for both the re-register and `releaseAll` paths).

No signature, key-set, or lifecycle change: `load()` still rejects with the same message text,
cached genuine failures still replay the identical error object, and
`getStats()`/`getBudgetStats()`/`getFormatStats()` shapes are untouched.

Pinned by `test/air-texture/m721-gaps.test.mjs` (4 tests):
- registry: throwing `.code` getter → recorded as-is, `getStats()` survives, `UNKNOWN`, sums reconcile.
- registry: stale re-register + `releaseAll` settles → coded/marked, replacement stays `ready`,
  `loadErrors` cumulative only, `errorCodes === {}`, textures recycled.
- uploader: falsy manager throws on both the in-place-update and fresh-create paths → caller and
  `getError` share one normalized `Error`, `errors`/`errorCodes` reconcile.
- uploader: throwing `.code` getter → recorded as-is, `getStats()` survives, `UNKNOWN`.

## Verification (pure Node, no Chrome/cargo/npm install)

- Directed: `node --test test/air-texture/*.test.mjs` in `audit/` → **191/191 pass, 0 fail, exit 0**
  (187 at M705 + 4 new in `m721-gaps.test.mjs`). The new file was also run standalone first
  (4/4 pass) before the full directed suite.
- Temporary probe script (run before/after, deleted before commit) confirmed: uploader
  `getError === null` on falsy throw before → normalized `Error` after; both `getStats()` calls
  threw `code getter boom` before → `UNKNOWN` after; stale settles carried no code before →
  `ERR_AIR_TEXTURE_STALE_LOAD`/`stale:true` after, with live stats unchanged.
- Hygiene: `hygiene.test.mjs` (run inside the directed suite) still enforces zero `node:` imports
  in `src/air-texture/**`, no DOM globals/eval/require, and allowed test imports only; all
  edited/new files are LF.
- Mutation sanity (by inspection): reverting the `recordError` wrap makes the falsy-throw test
  fail (`getError` returns `null`); reverting `safeErrorCode` makes both getter tests throw;
  dropping the stale code/stale flag fails the stale test's code/marking assertions.

## Probed and deliberately not changed

- Registry/uploader truthy non-Error throws (e.g. `throw 'ERR_BROKEN'`): recorded and propagated
  unchanged, bucketed as `UNKNOWN`. Preserving the thrown value keeps the pinned
  `assert.rejects(..., err => err === boom)` identity contract; only falsy values (already
  normalized in the registry since M705) could be indistinguishable from "no error".
- `texture-manager` GL throws propagating falsy/non-Error values verbatim: the manager records no
  per-texture error state, so there is no reconciliation invariant to restore; wrapping would
  only hide the host GL failure.
- `glyph-page` `alloc` returning `null`: already counted (`failedAllocs` in `getStats()`),
  confirmed by probe.

## Cross-scope follow-ups (not modified here)

- `src/air-font/**`: G1/G2/G3 (per-page oldest-use index, Set-based `clearDynamicPage`,
  codePoint index for `lookupRecord`, neutral `hasGlyph` probe).
- `src/air-assembly/**`: G8 `texture-pipeline.mjs:382-383` `createImageTexture` should compare
  src/dimensions/filter/wrap/content (or fail closed) before returning an existing page entry.
- Cross-module design only if a caller needs it: F7 opt-in eviction and F8 handle/token-based
  glyph-page allocator for safe defrag.

Evidence layers: every behavior above is 【代码实证】 from pure-Node unit tests on this tree.
No browser/Chrome verification was run; runtime/GPU/WX behavior is 【未证实待验】 and not claimed.
