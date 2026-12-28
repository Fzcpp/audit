# M774 — Air texture follow-ups after M750 fail-closed uploads

Base: `197e56c4` (tower snapshot). Scope: `audit/src/air-texture/**`,
`audit/test/air-texture/**`, `audit/out/m774-air-texture/**`.
M750 (`79f92675`, `2ae49f6c`) already recorded uploader resolution/
normalization/manager failures per-src, failed closed over published
entries, normalized registry falsy settles, and made stale settles and
`releaseAll` survive throwing host releases (see
`test/air-texture/m750-gaps.test.mjs`, 11 tests). This mission re-audited
the same surface with runtime probes for the gaps M750 left open and
fixed five concrete ones.

## Gaps fixed 【代码实证】

1. **Texture manager `release` lost accounting on a throwing
   `gl.deleteTexture`.** `destroyRecord` deleted the GL texture before
   unaccounting, so a host throw left `byId`/`byHandle`/`byKey` entries
   removed but `texturesReleasedTotal`/`totalTextureBytes`/bind caches
   stale (probe: `textures:1`, `totalTextureBytes:32`,
   `released:0` after one of two textures was "released").
   Fix (`texture-manager.mjs`): unaccount (maps, counters, bind caches)
   before the host delete; the throw still surfaces from `release()`,
   the record is gone, a second `release()` is a clean `false`.
2. **`destroyAll` aborted mid-sweep on the first throwing delete.**
   Remaining records stayed live while the throwing one was half-removed.
   Fix: sweep every record (each unaccounted before its delete), clear
   bind caches, then rethrow the first failure.
3. **Create-failure rollback delete masked the upload error.**
   `createTexture`'s catch called `gl.deleteTexture(handle)` unguarded, so
   a throwing delete replaced the original upload failure. Fix:
   best-effort rollback delete; the original error propagates.
4. **Uploader `syncFromDoc` missing-manager gate recorded nothing.**
   With cached srcs but no manager/`gl`, `ensureTextureManager()` threw
   before the per-src loop, so `getError(src)`/`errorCodes` under-reported
   (while `upload(src)` alone recorded the same failure). Fix: record the
   failure under every cached src, then rethrow.
5. **Uploader img-resolution throw with no trustworthy src vanished.**
   `upload(img)` where `srcOfImg` itself throws (hostile `src`/`_attrs`
   getter) propagated unrecorded because no src could be keyed. Fix:
   record under the empty src (the same key the empty-src `SRC` error
   uses), observable via `getError('')`/`getStats()`, cleared by
   `release('')`.
6. **Registry `registerResource` replacement kept the old entry on a
   throwing displaced release.** The previous texture's release ran before
   installing the new entry, so a throw left the old `ready` texture
   registered under the new descriptor (its `load()` would return the
   stale texId). Fix (`image-registry.mjs`): capture the displaced texId,
   bump the previous generation (in-flight loads settle stale), install
   the new entry, then release — the throw still surfaces, the new entry
   stays installed and loadable.

## Tests

New `test/air-texture/m774-followups.test.mjs` (5 tests, one per fix
group; mutation-verified: with `src/air-texture` stashed back to base,
all 5 fail; with fixes, all 5 pass):

- texture-manager release unaccounts before a throwing delete (+
  `destroyAll` sweep);
- create failure keeps the original error when rollback delete throws;
- `syncFromDoc` records missing-manager under every cached src;
- img-resolution throw with no trustworthy src records under `''`;
- registry re-register replaces the entry even when the displaced
  release throws.

Directed module run 【代码实证】: `node --test "test/air-texture/*.test.mjs"`
in `audit/` — **207 tests / 207 pass / 0 fail / exit 0** (18 files,
Node v24.15.0; includes the pre-existing M750 suite and all earlier
air-texture suites). `grep "from 'node:" src/air-texture/` — no matches
(runtime modules stay host-agnostic).

## Deliberately unchanged

- Registry explicit `release()` still propagates host throws and keeps
  the entry retryable (M750 contract pinned by
  `m750-gaps.test.mjs`); only the settle/replacement paths were hardened.
- Uploader `releaseTex` stays best-effort (entry drops regardless).
- `upload('')` empty-src recording under `''` (pre-existing) is kept;
  the M774 path reuses that key for unkeyable resolution throws.

## Open follow-ups

- None in scope. No hard-gate numbers were touched; no browser/L4 claim
  is made for these pure-Node fixes 【未证实待验】 beyond the directed
  suite above.
