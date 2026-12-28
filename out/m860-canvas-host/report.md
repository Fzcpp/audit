# M860 — Air canvas host follow-ups after M795

Scope: `audit/src/air-canvas-host/**`, `audit/test/air-canvas-host/**`,
`audit/out/m860-canvas-host/**`. Evidence is pure Node (no browser /
WeChat claim) from this worktree; line refs are post-fix lines on this branch.

## What M795 already fixed (read, not redone)

M795 (`out/m795-air-canvas-host/report.md`): `buildQuadInstance` /
`getQuadInstance` resolve their texture page from selector spellings
(unmatched ⇒ page 0), legacy `draw({ handle })` resolves a selector-shaped
handle to its owning entry info (stale ⇒ `TEXTURE_NOT_READY`), and backend
record lookups accept `{ __raw }` / `{ canvas }` / `{ element }` aliases with
`syncElement` reading the record element. Baseline before edits:
`node --test "test/air-canvas-host/*.test.mjs"` → **276 pass / 0 fail**.

## Concrete remaining gaps found by probing (before-fix probes in `probe*.mjs`)

Two-entry presenter (A primary 10×10, B 20×20) plus a one-record backend:

| Probe | Before | Contract violated |
| --- | --- | --- |
| backend `getContext({ canvasEl: el })` / `({ element })` / `({ __raw: host })` / `({ hostCanvas })` / `({ source })` / `({ backing })` / `({ mainCanvas })` | new context each time; tracked records 1→8, backings 1→8 | one canvas forked into parallel records/contexts per spelling; `getContext` never canonicalized (M795 unified only the read-only lookups) |
| backend `getContext({ canvasEl: el }, 'webgl2')` after a direct webgl2 call | second passthrough on a second record | same fork on the webgl2 path |
| backend `getHostCanvas({ canvasEl })` / `getDirtyVersion({ source })` / `markDirty({ mainCanvas })` … | `null` / mismatch / `false` | `lookupRecord` knew only `{ canvas }` / `{ element }` |
| presenter `markDirty({ canvasEl: cB })` / `dispose({ canvasEl: cB })` | `false` / `false` (B still ready) | readbacks resolved `{ canvasEl }` (M795 quad path) but `resolveEntriesFromArg` did not |
| presenter `{ mainCanvas }` / `{ source }` / `{ hostCanvas }` / `{ backing }` / `{ elementOrCanvas }` / `{ canvasElement }` on readbacks/markDirty/dispose | not-ready / `false` everywhere | backing spellings the upload + built-in draw paths accept resolved nowhere on the selector surfaces |
| presenter `{ entry: rB }` / `{ result: rB }` on readbacks/markDirty/dispose | not-ready / `false` | only the quad resolver special-cased them (M795); every other surface missed them |
| legacy `draw({ drawFn, handle: { entry: rB } })` / `{ result: rB }` | `TEXTURE_NOT_READY` | wrapper handles naming a live entry were rejected instead of resolved |
| `getTextureInfo({ handle: rB })` (upload result carried as the `handle` field) | not-ready shape | `draw({ handle: rB })` worked but the same nested shape failed on readbacks — the field carrying a selector value was compared by identity only |
| `drawBuiltIn({ entryId: rB.entryId })` / `({ texId })` / `({ handle: rB })` / `({ texture })` | drew primary A (`width 10`) | built-in draw ignored entry selectors entirely |
| `drawBuiltIn({ entryId: 99999 })` | drew primary A | an unmatched selector must never borrow the primary texture |
| `draw({ drawFn, handle: rB })` where drawFn calls `opts.drawBuiltIn({})` | drawFn got B, built-in bound A | the M546 bridge forwarded rect/uvRect/viewport/opacity but dropped the outer draw's entry selection |

Verified not gaps (left alone): `drawBuiltIn({ textureHandle })` /
`({ glTexture })` raw-handle overrides (documented); explicit backing wins
over a conflicting selector; present-context `handle` (boot assembly handle)
never treated as a texture selector; backend `getContext({ entry })` /
`({ result })` / `({ target })` stay unrecognized (upload-result wrappers
name presenter entries, not backend records — no production spelling);
`syncElement` on a never-minted record stays `false` without minting.

## Fixes

### `canvas-backend.mjs`

- **G1 `getContext` canonicalization** — `getContext` resolves its target
  through `canonicalizeContextElement` (direct record hit → record element;
  `__raw` / backing-field wrappers unwrap to the inner element/host) for
  both the 2d and webgl2 paths, so every spelling of one canvas shares one
  record, one backing and one context. An unknown wrapped element
  canonicalizes to the element itself (same factory-mint behavior as the
  direct spelling). Cache-hit accounting now sees alias hits too.
- **G1 `lookupRecord` field unification** — one `WRAPPER_FIELDS` list
  (`canvas` / `element` / `canvasEl` / `mainCanvas` / `elementOrCanvas` /
  `canvasElement` / `source` / `hostCanvas` / `backing`) replaces the
  two-field loop; used by `getHostCanvas`, `getRawContext2D`,
  `getDirtyVersion`, `markDirty`, `release`, `toDataURL` and `syncElement`
  exactly as before (direct hits still win first).

### `texture-presenter.mjs`

- **G2 shared wrapper vocabulary** — `SELECTOR_WRAPPER_FIELDS` /
  `selectorWrapperCandidates` / `selectorWrapperGuarded`: one list
  (`canvasEl` / `element` / `canvas` / `mainCanvas` / `elementOrCanvas` /
  `canvasElement` / `source` / `hostCanvas` / `backing` / `entry` /
  `result`) drives `resolveEntryFromArg` (identity branch + late guarded
  branch), `resolveEntriesFromArg` (wrapper candidates + `{ __raw }`
  chains + single-entry fallback for `{ entry }` / `{ result }`), and
  `resolveQuadEntry` (special-cased `{ entry }` / `{ result }` / `{ canvasEl }`
  handling deleted; the guarded resolver now covers them). Wrapped values
  carrying their own naming fields keep their precedence — a stale wrapped
  `entryId`/`handle` resolves nothing and never leaks the outer identity.
  A cycle guard (`_seen` set threaded through the resolvers) makes
  mutually-wrapping selector objects answer not-ready/false instead of
  recursing forever, while a self-wrapping object that also carries a real
  identity still resolves it.
- **G2 nested selector fields** — a `handle`/`texId` field carrying a
  selector value (an upload result passed as `handle`, a `{ entryId }`
  wrapper) resolves through that value's own guarded precedence in
  `resolveEntryFromArg`, so `{ handle: rB }` matches `rB` on every surface.
- **G3 legacy `draw({ handle })`** — wrapper-shaped handles now resolve
  through the shared resolver (G2) to their entry's live handle/info on the
  drawFn / `drawTextureQuad` / `compositeLayer` targets; stale wrappers
  still fail `TEXTURE_NOT_READY`; a bare foreign live handle keeps the
  documented pass-through.
- **G4 built-in draw selectors** — `runBuiltInDraw` resolves
  `entryId` / `id` / `key` / `handle` / `texture` / `texId` / `{ entry }` /
  `{ result }` through `resolveBuiltInSelectorEntry` (guarded vocabulary;
  a present-context draw — own `presenter` key — is exempt so the boot
  assembly `handle` is never a selector). A resolved selector binds its
  entry (no backing upload runs); an explicit unmatched selector is
  `TEXTURE_NOT_READY`, never the primary. `textureHandle` / `glTexture`
  stay outright overrides and win over selectors; an explicit backing
  wins over a conflicting selector. A `''` key defers to a later naming
  field (`{ key: '', entryId }` reaches its entryId) while `{ key: '' }`
  alone stays an unmatched explicit selector.
- **G4 drawFn bridge forwarding** — `opts.drawBuiltIn` now forwards the
  outer draw's entry selection (`handle` plus `entryId` / `id` / `key` /
  `texture` / `texId` / `entry` / `result`) when the inner call carries no
  entry selection of its own; an inner `textureHandle` / `glTexture` /
  explicit selector still wins.

Header contracts updated in both files. No API signature changes; no-arg,
primary, present-context and explicit-backing paths are unchanged (all 276
pre-existing tests pass unchanged).

## Tests

New `test/air-canvas-host/m860-selector-followups.test.mjs` (13 tests; the
built-in-draw quad-GL fixture is copied verbatim from
`texture-presenter-built-in-gl.test.mjs` — that file's helper is not
exported): G1 alias contexts + unknown-wrap canonicalization + webgl2
passthrough sharing + full-field record lookups; G2 every backing-field
wrapper across readback/markDirty/dispose, `{ entry }` / `{ result }`
everywhere, stale-inner guards, mutually-wrapping selectors; G3
wrapper-handle legacy draws; G4 built-in selector binding, stale-selector
not-ready, override/backing precedence, bridge forwarding.

Directed runs (this worktree, Node v24.15.0):

- `node --test test/air-canvas-host/m860-selector-followups.test.mjs` →
  **13 pass / 0 fail**.
- `node --test "test/air-canvas-host/*.test.mjs"` → **289 pass / 0 fail,
  exit 0** (276 baseline + 13 new; the first full run caught CRLF in the
  spliced test file via the hygiene LF pin — normalized to LF, re-run green).
- Caller regression: `node --test test/air-web-boot/canvas-input.test.mjs
  test/air-web-boot/real-assembly.test.mjs test/air-web-boot/hygiene.test.mjs`
  → **18 pass / 0 fail, exit 0**.
- Mutation teeth (each applied, run against the M860 file, restored
  byte-identical via `cmp`):
  - A (backend `getContext` canonicalization disabled): 10 pass / 3 fail.
  - B (presenter `resolveEntriesFromArg` wrapper candidates emptied):
    13 pass / 0 fail — `resolveEntryFromArg`'s identity branch still
    resolves the single-entry cases, so B is not a load-bearing mutation
    for the new tests (the multi-entry identity semantics are pinned by
    the pre-existing M719 tests, which pass either way here).
  - C (drawFn bridge forwarding disabled): 12 pass / 1 fail.
  - D (built-in selector binding disabled): 11 pass / 2 fail.
  Restored tree re-run: M860 file + hygiene **16/16 pass, exit 0**.
- Hygiene: `git diff --check` clean; LF only (0 CR) in touched files; zero
  `node:` imports in `src/air-canvas-host/`; probe scripts under
  `out/m860-canvas-host/` are not committed.

## M860 round-2 fix (review rev-auto-m860-m8by p2, fix-then-merge)

Posterior fix only in `canvas-backend.mjs` canonicalization, pinned by two new
tests in `m860-selector-followups.test.mjs` (15 tests in that file, 291 module
tests total, all green; air-web-boot caller regression 18/18 green):

- **Mutual wrappers**: `canonicalizeContextElement` now threads a visited set
  (`_seen`), mirroring the presenter `resolveEntryFromArg` guard. A revisited
  node resolves `null`; wrapper-shaped inputs whose fields all dead-end
  (`{ a.canvasEl = b; b.canvasEl = a }`, self-wrapping, `__raw` mutual
  cycles) therefore reach `getOrCreateRecord` as `null` and throw the
  structured `ERR_AIR_CANVAS_INVALID_ELEMENT` (`TypeError`) — never a
  `RangeError` — with no record or backing minted. Bare objects (no
  object-valued backing field) are still the element itself.
- **Multi-field hybrids**: the first-field positional pick
  (`unwrapWrapperElement`) is replaced by `canonicalizeContextObject`, which
  canonicalizes every backing field in `WRAPPER_FIELDS` order and prefers a
  resolution that hits a tracked record (or a tracked `__raw` target),
  falling back to the first unwrapped element only when no field hits a
  record. `{ canvas: <dead>, canvasEl: el }` (el tracked) now returns el's
  cached context with `trackedElements` unchanged — no forked record.

Verified read-only before the fix: `backend.getContext(a, '2d')` on mutually
wrapping `a`/`b` threw `RangeError: Maximum call stack size exceeded`, and
`backend.getContext({ canvas: {}, canvasEl: el }, '2d')` forked a record.
After: mutual/self/`__raw`-cycle inputs throw `ERR_AIR_CANVAS_INVALID_ELEMENT`
and hybrids return the cached context (identity asserted in tests).

## Follow-ups left open (deliberate / out of scope)

- Backend `{ entry }` / `{ result }` / `{ target }` wrappers stay
  unrecognized on `getContext` (and the record lookups): those spellings
  name presenter entries, and no backend caller produces them.
- A raw foreign live handle passed to legacy `draw({ handle })` remains an
  explicit-override pass-through with primary info (M776/M795 decision);
  built-in `textureHandle` / `glTexture` likewise stay outright overrides.
- Selector + explicit-backing conflicts bind the backing entry (documented
  built-in contract); the selector is not an error there.
- Bare numeric `entryId` selectors remain unmatched by design (ambiguity);
  `{ entryId }` / `{ id }` / upload results are the spellings (M776).
- Cross-scope items from M719 unchanged: boot `maxCanvasSize` wiring
  (`air-web-boot`), real-WebGL2 `r8` device verification, raw-context
  raw-escape interception.
