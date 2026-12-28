# M610 — air-web-boot boot image page pool integration study

Mission: wire air-web-boot `bootTexturePages` image upload allocation to the air-texture
M576 page release/reuse pool (`createImageResourceUploader` `releasePage` /
`updateImageTexture`); replace the monotonic boot page allocator with a pool while
keeping image/texture cache semantics, dedupe, pruning on img src change and dispose;
measure 500-img churn page stability.

Scope of this mission: `audit/src/air-web-boot/**`, `audit/test/air-web-boot/**`,
`audit/out/m610-air-web-boot-pages/**`. Pure Node tests only; no Chrome launched.

## 1. Current boot allocator (before M610) 【代码实证】

`audit/src/air-web-boot/boot.mjs`:

- `bootTexturePageNext` (init `0`) + `bootTexturePages: Set<number>` (line ~631).
- `allocateBootTexturePage()` (line ~1463): lazy-inits the counter to
  `IMAGE_PAGE_BASE + 0x10000` (65536 + 65536 = 131072), then scans forward up to
  0x10000 candidates, skipping pages already in `bootTexturePages` or bound in the
  assembly texture pipeline (`pipeline.getTexture(page) !== null`). Returns `0` on
  exhaustion. The counter only moves forward: pages are **never returned**.
- `prepareResourceForRuntime(resource, key)` (line ~1488): called for every synced
  SVG/doc-image resource before insertion into the runtime resource map. Early-returns
  `true` when the resource already carries `textureRef`/`page` (dedupe: a resource is
  uploaded once), validates dimensions, allocates a page, calls
  `pipeline.createImageTexture({ page, width, height, source, src, filter, wrap })`,
  stamps `resource.textureRef = resource.page = page`, adds the page to
  `bootTexturePages`, counts `textureUploadsTotal`. Failures are recorded once per
  resource object (`textureFailedResources` WeakSet) and the resource is skipped
  (fail-closed, no page-0 quad).
- Pruning (`syncMediaResourceMap`, line ~1665): boot-owned `svg` keys the registry
  dropped and boot-owned `doc`/`doc-alias` keys whose `<img src>` left the live
  document are deleted from the runtime map and from `ownedResourceKinds` /
  `syncedResources`. **The texture page is not released**: `bootTexturePages` keeps
  growing for the boot lifetime, and `docImageResourceCache` keeps the stamped
  resource so a returning src reuses its page without re-upload (by design, header
  doc line ~146 "the same src returning later reuses the cached resource / texture
  page").
- Dispose (line ~2594): resets `bootTexturePageNext = 0`, clears `bootTexturePages`.
  No per-page pipeline release (the assembly handle is disposed right after, which
  destroys all pipeline textures).
- Diagnostics (`buildMediaSnapshot`, line ~1814): `imageResources.textures.pages`
  is `bootTexturePages.size` — i.e. **cumulative pages ever allocated** (until
  dispose), not live pages.

Consequence under churn (img src churn, galleries/carousels swapping hundreds of
images): the page id space consumed grows monotonically; each distinct cache entry
that becomes a distinct resource object burns one fresh page id forever, and the
assembly pipeline keeps every uploaded GL texture alive (`imageEntries` in
`texture-pipeline.mjs` is append-only until `destroyAll()`).

## 2. M576/M591 air-texture pool API 【代码实证】

`audit/src/air-texture/image-resource-uploader.mjs` (`createImageResourceUploader`):

- `allocatePage()` (internal, line ~248): **lowest-free page** from `startPage`
  over live entry pages. Bounded by `maxEntries` (default 256 live entries);
  replacing an entry's texture keeps its page.
- `releasePage(page)` / alias `releaseImageTexture(page)` (line ~689): frees the
  owning entry's texture (through its texture manager) and returns the page to the
  pool. Malformed page (non-integer / below `startPage`) fails closed with
  `ERR_AIR_TEXTURE_IMAGE_UNKNOWN_PAGE`; a valid but unowned page is an idempotent
  `false`; post-dispose shape rules preserved.
- `updateImageTexture(page[, decoded])` (line ~706): force re-upload for the src
  owning the page, same page (same texture when the manager supports
  `updateSubTexture` and dimensions match); explicit entries retain their last
  decoded input; doc-sourced entries resolve through the doc cache and fail closed
  with `ERR_AIR_TEXTURE_IMAGE_MISSING`.
- Identity/dedupe: fingerprint short-circuit (entry ref, image ref, data ref,
  dims, version); uploads are per-src over a `textureManager`
  (`createTexture`/`release`/`updateSubTexture`), default `startPage = 65536`
  (`IMAGE_PAGE_BASE`), cap `maxEntries` default 256 with
  `ERR_AIR_TEXTURE_IMAGE_CAP` fail-closed.

## 3. Why boot cannot adopt the uploader wholesale 【代码实证】

1. **Page-space collision.** The uploader default `startPage` is 65536, the same
   space the assembly image loader already uses for `options.images` descriptors
   (`IMAGE_PAGE_BASE + index`, `air-assembly/image-resources.mjs` line ~400).
   Boot deliberately allocates at `IMAGE_PAGE_BASE + 0x10000` to stay clear of
   descriptor pages. The uploader accepts `startPage` override, so this alone is
   not fatal — but it must be set explicitly.
2. **Registry bypass.** Boot uploads go through the assembly texture pipeline
   (`handle.textureManager.createImageTexture`), which registers the page in its
   own `imageEntries` map; the renderer resolves pages via
   `pipeline.getTexture(page)` → glyph entries → image entries → external.
   The uploader uploads through a raw `createTextureManager`
   (`createTexture`/`release`); a page allocated by the uploader would not exist
   in `imageEntries`, so `getTexture(page)` would miss and the quad would be
   unbindable. Feeding the uploader `pipeline.manager` does not fix this: the
   pipeline still never learns the page→texId binding.
3. **No per-page release on the pipeline.** `createAssemblyTexturePipeline`
   exposes `createImageTexture`, `getTexture`, `sync`, `destroyAll`, `dispose` —
   **no `releaseImageTexture(page)` / `releasePage(page)`**. Worse,
   `createImageTexture` returns the *existing* entry when the page is already
   registered (line ~382: `if (existing) return existing;`), so naively reusing a
   released page id would bind the **stale** texture of the previous image.
   Any reuse pool must therefore verify pipeline-side release before handing a
   page out again.
4. **Shape mismatch.** Boot resources are mutable objects stamped in place and
   published under raw-src + resolved-URL alias keys, with caller/descriptor
   precedence, `doc`/`doc-alias` kind transitions on `<base>` changes, and SVG
   registry entry re-ensure (`syncSvgEntryTexture`). The uploader publishes
   frozen per-src snapshots from a doc cache and caps live entries at 256 —
   below a 500-img churn working set by construction.

Conclusion: integration = port the M576 pool *semantics* (bounded reuse,
release-on-prune, fail-closed release) into boot's allocator, and call a
pipeline `releaseImageTexture(page)` / `releasePage(page)` **when the injected
pipeline provides one**, verifying via `getTexture` that the binding is gone
before the page becomes reusable. With today's pipeline (no release), released
boot pages are **retired, never reused** — behavior identical to the monotonic
allocator for that pipeline, only bookkeeping changes. When the pipeline gains
per-page release (filed as a finding, out of this mission's scope), reuse
activates with no boot change. Direct uploader adoption is rejected for reasons
1–4; this is the documented localized-integration decision.

## 4. Design (implemented in Phase 2)

State (replacing `bootTexturePageNext` + `bootTexturePages` semantics):

- `bootTexturePages` — now the set of **live** boot-owned pages (diagnostics
  `textures.pages` becomes the live count; see §6 compat note).
- `bootTexturePageOwners: Map<page, resource>` — ownership for release checks.
- `bootTexturePageFree: number[]` — stack of verified-free pages (pipeline
  binding confirmed gone). Allocation pops from here first (O(1)).
- `bootTexturePageRetired: Set<page>` — released pages the pipeline still binds
  (or whose stamp could not be cleared); never reused.
- `bootResourceKeyRefs: Map<resource, count>` — number of synced runtime keys
  referencing each resource, so a page is released only when its last key goes
  away (raw + resolved alias keys share one resource).
- `bootTexturePageNext` — fresh-page high-water only; exhaustion and
  `getTexture` probing preserved from the old allocator.
- `bootTexturePageReusesTotal` — diagnostics counter.

`allocateBootTexturePage()`:
1. Pop free pages; re-probe `pipeline.getTexture(page)` — if bound again by
   someone else, retire it and continue. Return the first verified-free page.
2. Otherwise fresh pages from the high-water counter with the existing
   live-set + `getTexture` probing (guard 0x10000, `0` on exhaustion).

`releaseBootTexturePage(resource)` (mirrors uploader `releasePage` shape):
1. Page must be boot-owned by this exact resource (`owners` check); else no-op.
2. Remove from live set/owners. Clear the resource stamp
   (`textureRef`/`page` → `null`) **before** any pipeline release; if the stamp
   cannot be cleared (frozen resource), retire the page and do not release the
   pipeline binding — the stale stamp then still points at a live texture.
   Clearing the stamp is what makes a returning src re-upload instead of
   resurrecting a freed binding (fail-closed, uploader-style).
3. If the pipeline exposes `releaseImageTexture` or `releasePage`: call it
   (best-effort try/catch). Reuse is allowed only when the call did not return
   `false` **and** `getTexture(page)` afterwards returns null (or the pipeline
   has no `getTexture` to contradict it). Otherwise retire.

Release triggers (pruning on img src change / dispose, preserved semantics):
- Doc prune loop: key removed → decrement key refcount; at zero, release page.
- SVG prune loop: same.
- `insertOwnedResource` replacement (same key, new resource object — cache entry
  swapped, `<base>` transition): old resource refcount decremented after the new
  binding lands.
- Dispose media teardown: release every live boot page (best-effort, before the
  assembly handle is disposed), then clear all pool state and reset the
  high-water counter (existing dispose behavior).

Preserved semantics:
- Dedupe: stamped resources early-return in `prepareResourceForRuntime`; the
  doc-image cache (`docImageResourceCache`) still returns the same resource
  object for the same cache entry — after a release its stamp is cleared, so a
  returning src re-uploads (possibly onto the same pooled page) instead of
  binding a freed page. Upload failure still records once per resource and
  skips the resource; a failed allocation taken from the free stack is pushed
  back (the pipeline never registered it).
- Descriptor precedence / alias keys / caller-map wins: untouched.
- Anti-quadratic: allocation O(1) amortized from the free stack (fresh probing
  bounded by the existing 0x10000 guard; each collision advances the high-water
  permanently, so total probing is linear in pages ever minted). Release O(1)
  via the refcount map. No per-frame scans added; prune loops already iterate
  owned keys.

## 5. Churn measurement (Phase 2 tests)

500-img churn test (stub assembly with a recording pipeline that implements
`releaseImageTexture` + `getTexture`, mirroring the real pipeline's
return-existing-entry behavior): 500 images synced, then all srcs churned to a
new batch, twice. Assertions: live boot pages ≤ 500, fresh-page high-water
bounded (≤ 500 + small slack — reused pages must not mint new ids), no two live
resources share a page, pipeline registry size bounded by the live count.
A second test with a pipeline **without** release proves the retire path: churned
pages are never reused (new images get fresh pages, never the stale binding).

## 6. Backward compatibility

- Page ids for the first allocations are unchanged (`IMAGE_PAGE_BASE + 0x10000`,
  +1, …) — existing tests pinning exact pages (`m566-image-resources` hero/svg
  pages) still pass.
- Diagnostics `imageResources.textures.pages` changes from cumulative-ever to
  live count. Additive fields `poolFree`, `poolRetired`, `reused`, `highWater`
  are added inside `textures`. The only existing assertion on `pages`
  (`pages == 2` with two live uploads) still holds. Dispose still resets all
  counters/state (snapshot after dispose is built from the last media snapshot).
- Pipelines without `createImageTexture` (stub assemblies): unchanged
  (prepare early-returns, no allocation).
- Zero `node:` imports added; boot stays pure JS. Hygiene test file list is
  unchanged (no new src files).

## 7. Out-of-scope follow-ups (tower.finding)

- `createAssemblyTexturePipeline` has no per-page image release, so with the
  real assembly the pool can only retire pages (safe but unbounded GL texture
  accumulation in `imageEntries` under churn). Adding
  `releaseImageTexture(page)` to the pipeline (delete `imageEntries` entry +
  `manager.release(texId)`) would activate boot reuse end-to-end. That file is
  outside M610 scope (`air-assembly/**`).
- `createImageResourceUploader` default `maxEntries` (256) and frozen-snapshot
  resourceMap remain unsuitable for direct boot adoption (see §3).
