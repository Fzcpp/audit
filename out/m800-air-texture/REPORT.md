# M800 — Air texture follow-ups wave19 (after M774/M750)

Base: `d63132be` (tower snapshot). Scope: `audit/src/air-texture/**`,
`audit/test/air-texture/**`, `audit/out/m800-air-texture/**`.
M774 (`fddab0ff`, `e3c48992`) already unaccounted before host deletes,
swept `destroyAll`, kept create-failure errors over rollback deletes,
recorded `syncFromDoc` missing-manager failures per cached src, recorded
unkeyable img-resolution throws under `''`, and made registry replacement
install-then-release (see `out/m774-air-texture/REPORT.md`,
`test/air-texture/m774-followups.test.mjs`, 207 tests green at base,
re-verified this run). M750 (`79f92675`, `2ae49f6c`) recorded resolution /
normalization / manager failures per-src and failed closed over published
entries (11 tests). This mission re-audited the same surface with runtime
probes (temporary scripts under `out/m800-air-texture/`, deleted before
commit) and fixed the residual concrete gaps below; one probed candidate
was confirmed a non-issue and pinned by reasoning in the report only.

## Gaps fixed 【代码实证】

1. **Texture manager `withActiveUnit` restore threw over the operation
   result.** The `finally` restore `gl.activeTexture(restoreEnum)`
   propagated over `fn()`: a failing bind/upload surfaced as
   `restore boom` instead of the real `bind boom` (create-failure
   rollback still deleted the handle, but the caller saw the wrong error),
   and a successful bind became a caller-visible throw even though the
   bind was already recorded. Fix (`texture-manager.mjs`): capture the
   operation outcome first; a throwing restore drops the known-active
   tracking (`lastKnownActiveEnum = null`, so the next call re-queries
   GL), returns the recorded result when the operation succeeded, and
   rethrows the operation's own error when it failed.
2. **Registry/uploader wedged on a throwing `textureManager.release`
   getter.** `image-registry` read `textureManager.release` unguarded in
   both release paths: explicit `release()` threw the getter error
   (falsy throws included) — indistinguishable from a host release
   failure but with no retry: the entry stayed `ready` with a texId whose
   release could never be read, and the M750 retry contract could not be
   exercised. `image-resource-uploader.releaseTex` evaluated
   `typeof textureManager.release` outside its try, so a throwing getter
   escaped `release()`/`releaseAll()`/`dispose()` and left entries live
   (probe: `uploader.release` threw, `has` stayed true, `releases` 0).
   Fix (`image-resource-uploader.mjs`): the `.release` read moved inside
   the best-effort guard, restoring the documented drop-regardless
   lifecycle. Registry `release()`/replacement keep propagating (M750/M774
   contracts unchanged): the getter throw surfaces exactly like a
   throwing release call, so the entry stays retryable / the replacement
   stays installed; best-effort settle paths already swallowed it.
3. **Registry `registerResource` displaced the entry before reading the
   new descriptor.** `prev.generation += 1; prev.texId = null` ran
   before the entry literal read `descriptor.*` a second time, so a
   descriptor whose `mime`/`width`/`format`/`filter`/`wrap` getter threw
   left the old entry with `texId === null` but `state === 'ready'`
   (probe: `state: ready, texId: null`), and a throwing `bytes`/`source`
   getter left the old ready texture registered under a descriptor that
   never installed. Fix (`image-registry.mjs`): snapshot all eight
   descriptor fields before touching the existing entry; hostile getters
   now fail the re-registration with the live entry untouched.

## Probed and deliberately unchanged

- **Replacement create under an exact byte budget** (uploader same-size
  re-upload at `maxTextureBytes`): create-before-release is required by
  the fail-closed contract (a failed re-allocation must not unpublish a
  still-valid texture — M750), and the keyed-dedup `createTexture` path
  at the texture-manager level already returns the existing texture
  without a second budget charge. No change.
- Registry explicit `release()` propagating host throws (entry
  retryable, M750) and uploader best-effort `releaseTex` (entry drops,
  M774) contracts are preserved; only the getter-read placement changed.
- `syncFromDoc` per-src isolation, falsy-throw normalization, and
  stale-settle marking from M750/M721 are unchanged and re-verified by
  the directed suite.

## Tests

New `test/air-texture/m800-followups.test.mjs` (4 tests):
- active-unit restore throw never masks a bind/create failure (handle
  still rolled back);
- restore throw after a successful bind keeps the recorded bind and
  returns normally; next bind re-queries and completes;
- throwing `textureManager.release` getter: registry `release()` /
  replacement keep the M750/M774 contracts, best-effort settle keeps the
  stale code, uploader `release`/`releaseAll` drop entries;
- registry re-register snapshots all descriptor fields: every throwing
  getter (`mime`/`bytes`/`source`/`width`/`height`/`format`/`filter`/
  `wrap`) leaves the ready entry untouched.

Mutation check 【代码实证】: with `src/air-texture` restored to base, all
4 new tests fail; with fixes, all 4 pass.

Directed module run 【代码实证】: `node --test "test/air-texture/*.test.mjs"`
in `audit/` — **211 tests / 211 pass / 0 fail / exit 0** (19 files,
includes the pre-existing M774/M750 suites). `grep "from 'node:" src/air-texture/`
— no matches (runtime modules stay host-agnostic; `hygiene.test.mjs`
enforces LF + import rules inside the directed run).

## Open follow-ups

- None in scope. No hard-gate numbers were touched; no browser/L4 claim
  is made for these pure-Node fixes 【未证实待验】 beyond the directed
  suite above. Cross-scope items from M705/M721 (air-font G1–G3,
  air-assembly G8) remain owned by their modules and were not modified.
