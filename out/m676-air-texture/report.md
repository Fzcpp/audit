# M676 air-texture followups from M661 metrics report

Scope audited (read-only except `src/air-texture/**`, `test/air-texture/**`): 5 source files, 13 test files,
callers in `src/air-font/glyph-atlas.mjs`, `src/air-assembly/texture-pipeline.mjs`, `src/air-canvas-host/texture-presenter.mjs`,
`src/air-runtime/runtime.mjs`, `src/air-vnode/{document,nodes}.mjs`, `src/air-web-boot/boot.mjs`.
M661 inputs: commit `970b7367` and its worktree report `wt-661/audit/out/m661-air-texture/report.md` plus R1 review
(`review-feat-air-texture-atlas-page-eviction-and-defr-m661-rev-r1-r1.md`, status clean).
Baseline (worktree `wt-676`, pure Node v24.15.0, no Chrome/cargo/npm install): `node --test test/air-texture/*.test.mjs`
= 161/161 pass, exit 0 (【代码实证】). Note `node --test test/air-texture/` (directory arg) fails on Node v24 Windows with
MODULE_NOT_FOUND (exit 1) — pass file globs; `node --test test/air-texture/**` = 162/162 pass (includes `helpers.mjs`).

## Four M661 followup areas — current state (code evidence)

1. Page eviction policy correctness 【代码实证】
   - `glyph-page.mjs` is a single row-band shelf page (`penX/penY/rowHeight` 59-61, `alloc` 66-94 returns `null` when full).
     Zero production callers (grep `src/`+`tools/`: only `index.mjs:2` re-export and comments).
   - Real multi-page glyph LRU eviction is `src/air-font/glyph-atlas.mjs` (OUT OF SCOPE): `overflowPolicy 'evict-lru'` (555-568)
     picks the non-preset page with minimum per-glyph `pageOldestUse` (572-578) and clears the whole page (`clearDynamicPage` 580-598).
     `pageOldestUse` scans all `glyphs` per candidate page -> O(pages x glyphs) per eviction; `clearDynamicPage` also does
     `staleKeys.includes(target)` per alias (591-593, O(stale x aliases)) and `placements.indexOf` + `splice` per stale glyph
     (588-589, O(stale x placements)). `lookupRecord` fallback scans all `glyphs` by `codePoint` (661-665, O(glyphs) per miss),
     and `hasGlyph` bumps `lastUsed` (676-680) so read-only existence checks perturb LRU order.
   - Image pages (`image-resource-uploader.mjs`): explicit lifecycle only (header 65-81, pinned by `image-resource-uploader-r1/r3`
     tests); `maxEntries` fails closed with `ERR_AIR_TEXTURE_IMAGE_CAP` (405-412, pinned by `image-resource-uploader.test.mjs:483`).
     `syncFromDoc` prunes `fromDoc` entries missing from cache (663-667); explicit entries are pinned (670-675, r3:121-164).
   - Texture manager (`texture-manager.mjs`): `maxTextureBytes` checked before `gl.createTexture` (419-424, pinned by
     `texture-manager.test.mjs:276-285`); refcounted release (`release` 529-538). No automatic eviction (by design).

2. Metrics API completeness 【代码实证】
   - `texture-manager.getStats()` exact keys pinned by `texture-manager.test.mjs:25-27` and `atlas-eviction-metrics.test.mjs:108-110`.
   - `texture-manager.getCumulativeStats()` exact object pinned by `atlas-eviction-metrics.test.mjs:74-84` (`assert.deepEqual` on
     the whole returned object). So NO new field can be added to either `getStats()` or `getCumulativeStats()` without breaking
     pre-existing tests (M661 review note said only `getStats()` was pinned; `getCumulativeStats()` is also exact-shape pinned).
     Cumulative stats also omit current live `totalTextureBytes`, `textures`, and `maxTextureBytes` budget headroom.
   - Uploader `getStats()` has `entries/pages/startPage/maxEntries/errors/uploads/releases/dedupeHits/disposed` (840-852; field-wise
     asserts in tests, key set NOT pinned). Missing: byte totals (`byteLength = width*height*4` of live entries, cumulative
     uploaded bytes), error-by-code breakdown (`errors` map at 202/325-327 keyed only by src, code only inside `err.code`),
     and `maxTextureBytes` of an internally built texture manager (`ensureTextureManager` line 221 calls
     `createTextureManager({ gl })` WITHOUT forwarding `options.maxTextureBytes`, unlike `texture-pipeline.mjs:142-145`).
   - `image-registry` has no stats/eviction policy (state per id via `getState`); failed entries cache their rejected promise
     permanently until re-registered (175-178, pinned by `image-registry.test.mjs:119-136`).

3. Defrag prototype 【代码实证】
   - Neither `glyph-page.mjs` nor `air-font/glyph-atlas.mjs` tracks per-glyph rectangles or supports per-rect free; recovery is
     whole-page `clear()` / `clearDynamicPage()`. UV stability for live glyphs rules out in-place compaction: moving a glyph
     changes its `(x,y)` UV rect already baked into emitted quads (`emitGlyphQuads` reads `u0/v0/u1/v1` from live records only
     when quads are rebuilt). Shelf row-tail waste is inherent (row height = tallest glyph in band).
   - `glyph-page.mjs` `blit` (96-137) accepts any in-page destination rect without checking overlap with allocated rects or
     recording blits; `allocated`/`allocatedPixels` in `getStats` count only `alloc()` calls.

4. Texture-manager integration 【代码实证】
   - Production assembly uses `src/air-assembly/texture-pipeline.mjs` (`createAssemblyTexturePipeline`, wraps `createTextureManager`,
     wired to `air-runtime` `deps.textureManager.sync` at `air-runtime/runtime.mjs:1504-1509`), NOT `createImageResourceUploader`.
   - `createImageResourceUploader` and `createImageRegistry` have zero production callers under `src/` and `tools/` (grep: only
     self-references and comments in `air-web-boot/boot.mjs:176,688`). `createGlyphPageAllocator` likewise only re-exported.
   - `texture-pipeline.mjs` `createImageTexture` is idempotent per `page` (382-383: returns existing `imageEntries.get(page)`
     without comparing `src`, `width`, `height`, `filter`, `wrap`, `data` or `source`) — out-of-scope file, follow-up item.
     Changing its signature/semantics touches `src/air-assembly/**` and pinned assembly tests (`assembly-images.test.mjs:718`).

## Confirmed gaps (file:line, severity, fixable in scope)

| ID | Gap (evidence tag: all 【代码实证】) | Severity | Fixable in scope |
|---|---|---|---|
| F1 | `image-resource-uploader.mjs:368-374, 537-587` node-local explicit entry flips to `fromDoc` when doc later resolves src (incl. dedupe branch 370-371), losing explicit-pin protection; also `uploadFor` on a previously doc-sourced img after cache eviction falls into `_decodedImage` branch (566-570) and flips it to `explicit`, escaping cache-eviction pruning (`syncFromDoc` 664). Verified by Node probes P1, P2, E1. | medium-high (violates header 65-74 + r3:166-190 / r1:108-133 pinning semantics) | Yes — localized origin classification in `resolveDecodedInput` / dedupe |
| F2 | `image-resource-uploader.mjs:722-750` `updateImageTexture(page, decodedOverride)` with explicit override keeps `entry.fromDoc` (line 750) even though `upload(src, decoded)` marks explicit override pinned (540); subsequent no-override update resolves doc -> fails `ERR_AIR_TEXTURE_IMAGE_MISSING` and drops entry. Verified by Node probe P3. | medium | Yes — explicit override in `updateImageTexture` is origin `'explicit'` (same contract as `upload(src, decoded)`) |
| F3 | `image-resource-uploader.mjs:221` lazy `createTextureManager({ gl })` drops caller `options.maxTextureBytes`, so a `gl`-only uploader ignores byte budget and diverges from `texture-pipeline.mjs:144`. | medium | Yes — pass `maxTextureBytes` through when provided (validated by `createTextureManager`); expose additive `maxTextureBytes` in `getStats` |
| F4 | `image-resource-uploader.mjs:840-852` `getStats()` lacks live/cumulative pixel-byte accounting and error-code breakdown (M661 G6 left half-done); `getEntry` (800-812) lacks byte size. | low-med | Yes — additive `bytes`, `uploadBytes`, `errorCodes` in `getStats` and `byteLength` in `getEntry` |
| F5 | `texture-manager.mjs:651-663` lacks current budget headroom view; both `getStats` and `getCumulativeStats` are exact-shape pinned by tests (lines 25-27 and 74-84). | low | Yes — additive method `getBudgetStats()` without touching pinned shapes |
| F6 | `air-font/glyph-atlas.mjs:561, 572-598` O(pages x glyphs) victim scan, O(stale x aliases) `includes`, O(stale x placements) `indexOf/splice`; `hasGlyph` touches `lastUsed` (679); `lookupRecord` linear `codePoint` scan (663-665). | medium perf (hot path on miss/evict) | No (`src/air-font/**` out of scope) — tower.finding filed |
| F7 | Automatic background LRU/TTL eviction in uploader / texture-manager changes explicit lifecycle contract (header 65-78) and pinned `maxEntries` cap tests (`image-resource-uploader.test.mjs:495`, `image-page-release.test.mjs:470`). | high if changed silently | No — documented no-code decision; needs caller wiring in `air-assembly`/`air-runtime` and explicit opt-in contract |
| F8 | Free-rect reuse / compaction defrag in `glyph-page.mjs` / `glyph-atlas.mjs` breaks UV stability of live quads and requires new placement-handle API (`alloc` returns `{x,y}` today, 93; callers pass `{x,y}` to `blit`). | medium | No — new API/contract, follow-up scope; local no-code decision for defrag prototype |
| F9 | `air-assembly/texture-pipeline.mjs:382-383` `createImageTexture` returns existing page entry ignoring mismatched `src`/dimensions/content (confirmed by Node probe: 4x4 A then 16x16 B on page 70000 returns same entry width 4). | medium | No (`src/air-assembly/**` out of scope) — tower.finding filed |

## Phase 2 fixes landed (M676, additive / contract-preserving)

1. F1 `image-resource-uploader.mjs` origin stability: `resolveDecodedInput` keeps an existing explicit (`!fromDoc`)
   entry explicit across `upload(img)`/`uploadFor(img)` re-uploads (using `img._decodedImage` or retained `lastDecoded`),
   instead of silently overwriting it with a newly cached doc entry or flipping `fromDoc` in dedupe. Explicit
   `upload(src, decoded)` override for a non-cached entry, or string `upload(src)` resolving a doc entry, still
   explicitly chooses that origin as before. An already doc-sourced entry re-uploaded from a stale `img._decodedImage`
   after cache eviction keeps `origin: 'doc'`, so it still prunes in `syncFromDoc` (contract: doc-sourced entries prune
   after cache eviction). `syncFromDoc` prune loop now requires the doc to expose an enumerable cache or
   `getDecodedImage(src)` — a `getDecodedImageFor`-only doc can no longer mass-drop all `fromDoc` entries on every sync
   and dirty batch (header already promised this for explicit uploads; now also true for doc/node-resolved ones).
2. F2 `updateImageTexture(page, decodedOverride)` with a non-null explicit override uses `origin = 'explicit'`
   (same rule as `upload(src, decoded)` at line 540); no-override refresh keeps `entry.fromDoc`.
3. F3 `maxTextureBytes` option validated (`>= 0`, non-NaN) and forwarded to `createTextureManager` when built lazily
   from `options.gl`; exposed in `getStats().maxTextureBytes` (or `null` when not supplied / manager injected).
4. F4 `getStats()` additive fields `bytes` (live `w*h*4`), `uploadBytes` (cumulative bytes of successful creates and
   in-place `updateSubTexture` calls; failed uploads never counted), `errorCodes` (plain object mapping error `code` or
   `'UNKNOWN'` to count, kept in sync with `errors` map clear paths). `getEntry()` additive `byteLength`. Published
   `resource` frozen shape untouched (`image-resource-uploader.test.mjs:101` exact keys still pass).
5. F5 `texture-manager.getBudgetStats()` returns `{ textures, totalTextureBytes, maxTextureBytes, remainingTextureBytes,
   peakTextureBytes, budgetRejections }` (`remainingTextureBytes = Infinity` when unbounded). `getStats()` and
   `getCumulativeStats()` untouched and re-pinned by tests.

Evidence: pure Node unit tests only 【代码实证】. No Chrome, no cargo, no npm install, no browser perf claims.
Follow-up scopes outside M676: `src/air-font/**` (F6, finding filed), `src/air-assembly/texture-pipeline.mjs` (F9,
finding filed), and an explicit opt-in eviction + handle-based defrag design spanning `air-texture`, `air-font`,
`air-assembly`, `air-runtime` (F7/F8).

## Defrag prototype evaluation (no-code decision)

A per-rect free-list or compaction defrag inside `glyph-page.mjs` cannot be dropped in locally and safely:
`alloc()` returns `{ x, y }` with no token (line 93), `blit()` takes `{ x, y }` independently (96-103), and callers cache UV
rects derived from `{x, y}` (`glyph-atlas.mjs` `u0..v1` on records/quads, 422-424). Moving or recycling a rect without a
generation-checked handle creates ABA reuse (old UV samples a new glyph's pixels). Designing a handle-based allocator +
explicit remap/defrag API would change signatures and is out of localized-fix bounds (F8). Documented as follow-up scope.

## Scope & hygiene constraints verified

- Pinned shapes that must NOT change: `texture-manager.getStats()` keys, `texture-manager.getCumulativeStats()` exact object,
  uploader published `resource` keys (`image-resource-uploader.test.mjs:101`), `maxEntries` fail-closed default, `getStats().pages` array.
- `src/air-texture/**` must keep zero `node:` imports, no DOM globals, LF endings (`hygiene.test.mjs:18-32`).
