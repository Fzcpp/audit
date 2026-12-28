# M829 — Air texture follow-ups wave20 (after M800/M774)

Base: `89962edc` (tower snapshot). Scope: `audit/src/air-texture/**`,
`audit/test/air-texture/**`, `audit/out/m829-air-texture/**`.
M800 (`af609302`) already guarded the active-unit restore throw, the
throwing `textureManager.release` getter, and the registry descriptor
snapshot (see `out/m800-air-texture/REPORT.md`,
`test/air-texture/m800-followups.test.mjs`); M774 (`fddab0ff`) unaccounted
before host deletes and recorded sync/resolution failures. This mission
re-audited the same surface with runtime probes (temporary scripts under
`out/m829-air-texture/`, deleted before commit) and fixed the residual
concrete gaps below.

## Gaps fixed 【代码实证】

1. **Uploader/registry `createTexture` getter throws escaped the
   fail-closed recording contracts.** The validation-time and call-time
   reads of `textureManager.createTexture` were unguarded: a manager whose
   getter throws at construction leaked the raw getter error instead of
   the documented `TypeError`, and a getter flipped to throw after
   construction propagated out of `upload()`/`syncFromDoc`/
   `updateImageTexture` **unrecorded** (`getError(src)` empty, previously
   published entry still live) — bypassing the M750 per-src recording and
   fail-closed unpublishing that a throwing `createTexture` call gets.
   In the registry `load()`, the flipped getter settled
   unrecorded-looking (state `error` but the caller-visible rejection
   masked how it was reached). Fix (`image-resource-uploader.mjs`,
   `image-registry.mjs`): guarded method reads; on a failed read the
   unguarded re-read happens **inside** the existing try so the getter's
   own error is what records/fails closed; constructors keep the
   documented `TypeError`. A non-function read fails with the same
   documentation error.
2. **Uploader `getTextureHandle` throwing getter escaped the documented
   null degradation.** The `typeof textureManager.getTextureHandle` check
   sat outside the try, so a throwing getter propagated instead of
   returning the `null` every other handle failure returns. Fix: read via
   the existing `safeManagerRead` guard, call in the guarded try.
3. **Texture manager `withActiveUnit` target-switch throw left stale
   known-active tracking.** The switch `gl.activeTexture(targetEnum)`
   ran unguarded before the tracking assignment: a throw propagated
   correctly (fn never ran, no bind/upload recorded — confirmed by
   probe), but a stale non-null `lastKnownActiveEnum` survived, letting a
   later restore target a unit GL may not be on. Fix
   (`texture-manager.mjs`): the switch is guarded; on throw the tracking
   is dropped (`null`, next call re-queries GL) and the switch error
   propagates verbatim. Also documented (comment only) that a throwing
   `gl.createTexture` already propagates with no accounting to roll back.

## Probed and deliberately unchanged

- `updateSubTexture`-getter flip on an existing pixel entry: the existing
  `safeManagerRead` already routes to the create path and re-uploads
  cleanly (probe: entry kept, fresh texId, no error recorded). Covered by
  reasoning; no change.
- First-`activeTexture`-throws for create/bind/update: no phantom
  accounting, handles rolled back, retry after healing succeeds (probe).
  The tracking-drop half of this is gap 3 above.
- `getParameter` throwing: `readActiveTextureEnum` already swallows and
  binds/unbinds correctly via fallback tracking (probe). No change.
- `destroyAll` with a falsy delete throw: sweep completes, first failure
  (the falsy value) rethrows (probe). No change.
- Hostile `createTexture` options getters (`key`/`width`/`__raw`):
  propagate before any GL handle exists, no accounting recorded (probe).
  No change.

## Tests

New `test/air-texture/m829-followups.test.mjs` (7 tests):

- uploader flipped `createTexture` getter: fresh-src recording,
  re-upload fail-closed unpublish, `updateImageTexture` force path,
  recovery after healing;
- `syncFromDoc` records the flipped getter under the missing src while
  the deduped published entry keeps serving;
- `getTextureHandle` degrades to `null` on a throwing getter (src and
  page forms);
- both constructors reject a throwing `createTexture` getter with the
  documented `TypeError`;
- registry flipped getter settles as a recorded load error (state
  `error`, `getError` identity, `errorCodes`), entry loadable after
  re-register + healing;
- texture-manager target-switch throw for bind/create/update records
  nothing (bind cache, handle rollback, upload counters) and recovers;
- throwing `gl.createTexture` propagates with no phantom accounting.

Mutation check 【代码实证】: with `src/air-texture` restored to base, the
constructor and `getTextureHandle` tests fail; the remaining five pin
behavior the base already produced through its unguarded reads on those
paths (recorded here honestly rather than claiming all-red). With fixes,
all 7 pass.

Directed module run 【代码实证】: `node --test "test/air-texture/*.test.mjs"`
in `audit/` — **218 tests / 218 pass / 0 fail / exit 0** (20 files;
211 pre-existing + 7 new). `grep "from 'node:" src/air-texture/` — no
matches (runtime modules stay host-agnostic; `hygiene.test.mjs` enforces
LF + import rules inside the directed run).

## Open follow-ups

- None in scope. No hard-gate numbers were touched; no browser/L4 claim
  is made for these pure-Node fixes 【未证实待验】 beyond the directed
  suite above.
