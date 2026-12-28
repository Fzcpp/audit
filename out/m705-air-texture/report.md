# M705 air-texture remaining gaps from M692 report

Scope audited (read-only except `src/air-texture/**`, `test/air-texture/**`, `out/m705-air-texture/**`):
5 sources (`texture-manager`, `glyph-page`, `image-registry`, `image-resource-uploader`, `index`),
15 test files before M705 (plus `m705-gaps.test.mjs` added here), callers in
`src/air-font/glyph-atlas.mjs`, `src/air-assembly/texture-pipeline.mjs`,
`src/air-canvas-host/texture-presenter.mjs`, `src/air-web-boot/boot.mjs` (comments only).
Inputs: M692 report `audit/out/m692-air-texture/report.md` (G1-G9) and M676 report
`audit/out/m676-air-texture/report.md` (F1-F9). Baseline: pure Node v24.15.0, no Chrome/cargo/npm install.

## M692 gap ledger — status after M705 (all 【代码实证】 unless noted)

| ID | Gap | Status after M705 |
|---|---|---|
| G1 | `air-font/glyph-atlas.mjs` O(pages x glyphs) LRU victim scan | Out of scope (`src/air-font/**`) — documented follow-up (see below) |
| G2 | `glyph-atlas.mjs` `clearDynamicPage` O(stale x aliases/placements) | Out of scope (`src/air-font/**`) — documented follow-up |
| G3 | `glyph-atlas.mjs` linear codePoint lookup; `hasGlyph` perturbs LRU | Out of scope (`src/air-font/**`) — documented follow-up |
| G4 | `image-registry` had no stats API | Closed in M692; M705 closes the G4 follow-up: falsy thrown failures now record a truthy Error so `states.error`, `getStats().errorCodes`, `getError()` and `loadErrors` reconcile (see below) |
| G5 | `texture-manager` has no per-format or refcount histogram; pinned `getStats`/`getCumulativeStats` shapes | **Closed in M705** with additive `getFormatStats()` (pinned methods untouched) |
| G6 | `glyph-page.blit` invisible in `getStats()` | Closed in M692 (`blits`/`blitBytes`); unchanged and re-verified by M692 tests |
| G7 | `image-resource-uploader.allocatePage` lowest-free scan | Reviewed: bounded by `maxEntries` (default 256), `pageToSrc` kept in sync by publish/unpublish; no change (M692 no-code decision stands) |
| G8 | `air-assembly/texture-pipeline.mjs` `createImageTexture` page collision ignores mismatched src/dims/content | Out of scope (`src/air-assembly/**`) — documented follow-up |
| G9 | `image-registry` unbounded distinct resourceIds, failed entries retained until re-register/release | No-code: explicit lifecycle by design; growth/errors now observable via `getStats()`; no production callers |

M676 F7 (opt-in automatic eviction) and F8 (handle-based defrag) remain cross-module no-code
decisions documented in `out/m676-air-texture/report.md`; M705 does not change the explicit
entry lifecycle, `maxEntries` fail-closed cap, or the `{x,y}` glyph-page API.

## What M705 changed

### 1. G4 follow-up — `image-registry.mjs` error-state/stats reconciliation

A decoder or texture creation path that threw a falsy value (`throw null`, `undefined`, `''`,
`0`, `false`) previously left the entry in `state: 'error'` with `entry.error` falsy:

- `getError(id)` returned the falsy thrown value (indistinguishable from "no error").
- `getStats().errorCodes` skipped the entry while `states.error` counted it, so the live
  breakdown did not reconcile with the state count.

Fix (checkpoint `e591c381`, on this branch): `startLoad` catch now stores
`entry.error = err ? err : new Error('image-registry.load: decoder or texture creation threw a falsy value')`
and `getStats()` derives error-code buckets from `entry.state === 'error'` (reading
`entry.error.code` defensively; non-string/empty codes map to `UNKNOWN`). No change to
`registerResource`/`load`/`release`/`releaseAll` signatures or promise-caching semantics.
Header comment updated to state the invariant.

Pinned by `test/air-texture/m705-gaps.test.mjs` (first 3 tests):
- all five falsy throws → `state: 'error'`, `getError()` returns an `Error`, `states.error === 5`,
  `errorCodes === { UNKNOWN: 5 }`, `loadErrors === 5`, cached rejection replay does not recount
  and returns the same normalized error object.
- numeric/empty `.code` → `UNKNOWN`, `'ERR_CORRUPT'` preserved; release drops the live bucket but
  cumulative `loadErrors` stays.
- overlapping re-register: the replacement entry stays `ready` with its own texture when the
  stale in-flight load later fails; the stale texture is released (`tm.getStats().textures === 1`),
  `states.error === 0`, `errorCodes === {}`, `loads === 2`, `loadErrors === 1`, `releases === 0`
  (internal recycle is not an explicit resource release).

### 2. G5 — `texture-manager.mjs` additive `getFormatStats()`

New additive method on the texture-manager facade (existing `getStats()`,
`getCumulativeStats()` and `getBudgetStats()` key sets are unchanged and re-asserted):

```js
getFormatStats() -> {
  textures,            // live texture count
  totalTextureBytes,   // live bytes (same total as getBudgetStats)
  formats: {           // fixed FORMAT_SPECS order
    rgba8:   { textures, bytes },
    r8:      { textures, bytes },
    rgba32f: { textures, bytes },
  },
  refCounts: { '<n>': count },  // histogram of live refCount values
}
```

Every call returns fresh objects, so callers cannot mutate manager state through the result.
Pinned by `test/air-texture/m705-gaps.test.mjs` (last 2 tests):
- empty shape and pinned shapes of `getStats()` / `getCumulativeStats()` / `getBudgetStats()`.
- mixed formats + key dedupe + `acquire`: per-format counts/bytes (48/4/64 B), refcount histogram
  `{1:1, 2:2}`; `updateSubTexture` leaves footprint unchanged; partial `release` moves histogram
  without removing the texture; final release / key release drop the format bucket; budget
  rejection never appears; `destroyAll()` resets to the empty shape.

## Verification (pure Node, no Chrome/cargo/npm install)

- Directed: `node --test test/air-texture/*.test.mjs` → **187/187 pass, 0 fail, exit 0**
  (182 before M705 + 5 new in `m705-gaps.test.mjs`).
- Full-suite attempt: `npm test` in `audit/` on this worktree ran 11m01s under heavy parallel
  host load and its captured tail showed an unrelated wall-clock failure in
  `test/wx-ir-audit/acorn-ast-checker.test.mjs:430` (`src scan took 11364ms (< 10000ms)`);
  the final summary counts were truncated by the `tail -25` pipe, and an isolated rerun
  likewise hit host-load wall-clock slowness. No all-green full-suite claim is made here;
  no air-texture test failed, and the directed air-texture suite above is the evidence for
  this change. No Chrome/cargo/npm install/network was used.
- Hygiene: all edited/new files LF (`hygiene.test.mjs` also enforces zero `node:` imports in
  `src/air-texture/**`, no DOM globals/eval/require, and allowed test imports only).

## Cross-scope follow-ups (not modified here)

- `src/air-font/**` (M704 active on air-font): G1 per-page oldest-use index instead of
  `pageOldestUse` rescan; G2 Set-based `clearDynamicPage` with placement map instead of
  `includes`/`indexOf`+`splice`; G3 codePoint index for `lookupRecord` + non-touching
  `hasGlyph` probe. No changes made to `glyph-atlas.mjs`.
- `src/air-assembly/**`: G8/F9 `texture-pipeline.mjs` `createImageTexture` should compare
  src/dimensions/filter/wrap/content (or fail closed) before returning an existing page entry.
  Uploader side already fingerprints/dedupes correctly.
- Cross-module design only if a caller needs it: F7 opt-in eviction (uploader/texture-manager
  are explicit-lifecycle by design; cap is fail-closed) and F8 handle/token-based glyph-page
  allocator for safe defrag (current `alloc` returns bare `{x,y}` baked into UVs).

Evidence layers: every behavior above is 【代码实证】 from pure-Node unit tests on this tree.
No browser/Chrome verification was run; runtime/GPU/WX behavior is 【未证实待验】 and not claimed.
