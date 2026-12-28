# M861 — Air texture follow-ups wave21 (after M829/M800)

Base: `dd5cc2f0` tree (tower snapshot). Scope: `audit/src/air-texture/**`,
`audit/test/air-texture/**`, `audit/out/m861-texture/**`.
M829 (`5627071c`) guarded `createTexture`/`getTextureHandle` reads and
target-switch tracking; M800 (`af609302`) guarded the restore throw, the
throwing `release` getter, and the registry descriptor snapshot. This
mission re-audited the same surface with runtime probes (temporary scripts
under `out/m861-texture/`, deleted before commit) targeting the paths those
waves did not reach: constructor option reads, identity lookups keyed by
caller-supplied ids, error-message formatting of unstringifiable values,
and optional-method reads on the injected GL/doc. Fixed gaps:

## Gaps fixed 【代码实证】

1. **Texture-manager identity lookups leaked a throwing `texId` getter.**
   `resolveRecord` read `texIdOrKey.texId` unguarded (twice), so
   `has`/`release`/`acquire`/`bindTexture`/`getTextureHandle`/
   `getTextureInfo`/`updateSubTexture` propagated the getter error raw
   instead of resolving unknown, and flip-flopping getters resolved
   inconsistently between the check and the read. `acquire`'s
   create-options classification read the same getters unguarded. Fix
   (`texture-manager.mjs`): single guarded read in `resolveRecord`
   (unreadable resolves unknown); `acquire` classification guarded the
   same way. `requireRecord`/key-mismatch messages format via a
   non-throwing `describeValue`, so an unstringifiable id surfaces the
   documented unknown-texture error, not the `toString` throw.
2. **Texture-manager constructor leaked throwing options/GL getters.**
   `options.gl`, `gl.<method>`, a GL constant getter, and
   `options.maxTextureBytes` all escaped raw instead of the documented
   `TypeError`/`RangeError`. Fix: guarded reads via `readOption` +
   unreadable sentinel; constant getters degrade to the fallback
   constants. Its optional GL methods (`getParameter`/`activeTexture`/
   `pixelStorei`/`deleteTexture`) are now read via `glMethod`, so a
   throwing getter degrades exactly like a missing method (unit-0 direct
   run, structured `ERR_AIR_TEXTURE_NO_ACTIVE_TEXTURE` on non-zero
   units, fallback bind tracking) instead of escaping every operation.
3. **Uploader/registry/glyph constructors leaked throwing option getters.**
   `options.textureManager`/`startPage`/`maxEntries`/`maxTextureBytes`/
   `filter`/`wrap`/`gl` (uploader), `options.textureManager`/
   `decodeImageBytes` (registry), and `width`/`height`/`format`/
   `padding`/`gap` (glyph page) escaped raw. Fix: guarded reads with the
   documented validation errors; an unreadable uploader `gl` degrades to
   "no gl" so the first upload records the missing-manager failure per
   src (M750 contract), and an unreadable registry `decodeImageBytes`
   degrades to "not provided" so loads record the documented TypeError.
4. **Uploader keyed reads threw on unstringifiable src/page values.**
   `get`/`has`/`getEntry`/`getError`/`release`/`getTextureHandle`
   stringified the key unguarded, and `releasePage`/`updateImageTexture`
   stringified the page inside `unknownPageError`, so a hostile
   `toString` escaped instead of the documented results (false/undefined/
   null, structured `ERR_AIR_TEXTURE_IMAGE_UNKNOWN_PAGE`). Fix: `srcKey`/
   `describeValue` non-throwing formatting at every keyed read and error
   constructor. Registry `load()` of an unregistered unstringifiable id
   now rejects asynchronously instead of throwing synchronously, and
   glyph-page `requirePositiveInt`/`requireNonNegInt` format the same way.
5. **Uploader DIMS recording leaked coercion/getter throws.**
   `positiveIntOrNull`'s `Number(value)` and `invalidDimsError`'s
   width/height reads re-threw hostile getters/coercions, so an
   uncoercible dimension recorded the raw throw instead of the structured
   `ERR_AIR_TEXTURE_IMAGE_DIMS`. Fix: `Number()` coercion guarded to null
   (invalid dims), error reads guarded via `safeRead`. A width getter
   that throws during normalization still records the getter's own error
   per src (M750 contract) — now without the error path re-throwing it.
6. **Uploader doc subscription leaked a throwing `onDirtyBatch` getter.**
   `typeof doc.onDirtyBatch` sat outside the best-effort try, so
   construction/`attachDoc` threw raw and wedged the uploader. Fix:
   guarded read; the doc simply stays unsubscribed (existing best-effort
   subscribe contract). The two `getDecodedImageFor` reads are likewise
   guarded (`safeRead`) so resolution never escapes raw through that
   getter while `upload()`'s recording try still owns genuine doc throws.

## Probed and deliberately unchanged

- `createTexture`/`updateSubTexture` option getters (key/width/data/…):
  hostile getters propagate before any GL handle exists, no accounting
  recorded (M829 probe). Unchanged.
- `gl.createTexture`/`texStorage2D`/… call throws (not getter throws):
  propagate with rollback accounting already pinned by M829/M800.
  Unchanged.
- Glyph `alloc`/`blit` size/data getters: propagate before any cursor or
  pixel mutation (probe: counters/pixels untouched). Unchanged apart
  from non-throwing message formatting.
- Uploader `getDecodedImageFor` *call* throws during img resolution:
  already recorded under the known src by `upload()`'s catch (M750);
  only the getter *read* placement changed.

## Tests

New `test/air-texture/m861-followups.test.mjs` (10 tests):

- texture-manager: throwing/flip-flopping `texId` getter resolves unknown
  (single-read pinned), `acquire` classification guarded;
- texture-manager constructor: throwing `options.gl`/`gl.createTexture`/
  `maxTextureBytes` getters fail with documented errors, throwing GL
  constant getter degrades to the fallback;
- texture-manager optional GL getters (`getParameter`/`activeTexture`/
  `pixelStorei`) degrade like missing methods;
- texture-manager error formatting survives unstringifiable values;
- uploader keyed reads (`get`/`has`/`getEntry`/`release`/
  `getTextureHandle`) and page errors survive hostile src/page values;
- uploader constructor: throwing option getters fail documented, throwing
  `gl` getter records the missing-manager failure per src on upload;
- uploader `onDirtyBatch` throwing getter: ctor/`attachDoc` tolerate,
  uploads still work;
- uploader structured DIMS for uncoercible dimensions, getter-error
  recording for a throwing width getter during normalization;
- registry: throwing `textureManager` getter fails documented, throwing
  `decodeImageBytes` getter degrades to loads recording the required-
  decoder error, `load()` of an unstringifiable id rejects async;
- glyph-page: throwing width/format getters fail documented, alloc with
  an unstringifiable width throws RangeError without moving the cursor.

Mutation check 【代码实证】: with `src/air-texture` restored to base
(`git show HEAD:audit/src/air-texture/*`), all 10 new tests fail; with
fixes, all 10 pass.

Directed module run 【代码实证】: `node --test "test/air-texture/*.test.mjs"`
in `audit/` — **228 tests / 228 pass / 0 fail / exit 0** (21 files;
218 pre-existing + 10 new). `grep "from 'node:" src/air-texture/` — no
matches (runtime modules stay host-agnostic; `hygiene.test.mjs` enforces
LF + import rules inside the directed run).

## Review round 2 (P2 follow-up)

Round-1 review (rev-m861-1-auto, P2, merge) pinned residual coercion leaks
the round-1 tests did not reach: a *returned* hostile value (throwing
`toString`/`valueOf`/`Symbol.toPrimitive`) passed as a typed option threw
raw from `Number(...)`/`String(...).toLowerCase()`, and flip-flopping
`pixelStorei`/`deleteTexture` getters escaped after the typeof check
re-read them. Fixed:

- `safeNumber` (NaN on coercion throw) for
  `createTextureManager` `maxTextureBytes`, uploader `startPage`/
  `maxEntries`/`maxTextureBytes`;
- `safeLowerString` (null → unsupported-value rejection) for uploader
  `filter`/`wrap`, glyph-page `format`, and texture-manager
  `createTexture` `format`/`filter`/`wrap` (with `describeValue` in the
  messages);
- `normalizeUnpackState` caches `pixelStorei` once and calls it via
  `.call(gl, ...)` (mirroring `activeTexture`); `destroyRecord` and the
  create-failure rollback do the same for `deleteTexture`, and
  `readActiveTextureEnum` for `getParameter`.

Pinned by 3 new tests in `m861-followups.test.mjs` (13 total there).
Mutation check: with `src/air-texture` stashed back to the round-1 tip,
the new tests fail (`deleteTexture flip boom` etc.); with fixes, all
pass. Directed run: `node --test "test/air-texture/*.test.mjs"` —
**231 pass / 0 fail / exit 0** (228 previous + 3 new).

## Open follow-ups

- None in scope. No hard-gate numbers were touched; no browser/L4 claim
  is made for these pure-Node fixes 【未证实待验】 beyond the directed
  suite above.
