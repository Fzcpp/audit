# M795 — Air canvas host follow-ups after M753/M776

Scope: `audit/src/air-canvas-host/**`, `audit/test/air-canvas-host/**`,
`audit/out/m795-air-canvas-host/**`. Evidence is pure Node (no browser /
WeChat claim) from this worktree; line refs are post-fix lines on this branch.

## What M753/M776 already fixed (read, not redone)

M753 (`5766116b` + `5b60bfa8`): no-arg/native `markDirty` resolves the primary
entry (keyed-only presenters included), upload results are accepted selectors,
null selectors take the no-arg path and never match a zero-size entry, and the
explicit-id miss guard holds for every naming field in precedence order
`key > id > entryId > handle/texId`. M776 (`5a2a4a16`, report in
`out/m776-air-canvas-host/`): `getTextureInfo(selector)` / `drawReady(selector)`
resolve the selected entry (unmatched ⇒ not-ready shape / `false`, never the
primary), `{ texture }` is accepted like `{ handle }` with the same miss guard,
`dispose(null)` is a no-op, and primitive readbacks match only by strict
equality with a live texId/handle. Baseline before edits:
`node --test "test/air-canvas-host/*.test.mjs"` → **268 pass / 0 fail**.

## Concrete remaining gaps found by probing (before-fix probes in `probe.mjs`/`probe2.mjs`)

Two-entry presenter (A primary 10×10, B 20×20; manager path where texIds are
numbers 1/2) plus a two-record backend:

| Probe | Before | Contract violated |
| --- | --- | --- |
| `buildQuadInstance({ entryId: B, useTexIdAsPage: true })[21]` (and `{ handle }` / `{ texture }` / `{ canvas }` / upload-result spellings) | `1` (primary A's page) | quad page ignored every non-primary selector; the M776 "same vocabulary" claim stopped at the readbacks |
| `buildQuadInstance({ entryId: 99999, useTexIdAsPage: true })[21]` | `1` | unmatched selector borrowed the primary page instead of paging 0 |
| `draw({ drawFn, handle: rB })` (upload result) | drawFn got the result object verbatim + primary-A info (`width 10`) | handle/info belonged to different entries |
| `draw({ drawFn, handle: rB.handle })` | B's handle + A's info (`width 10`) | same mismatch on the renderer paths (`compositeLayer` got `width 10`, A's texId) |
| `draw({ drawFn, handle: <stale texture> })` | stale handle passed through and "drawn" | a texture no entry owns must be `TEXTURE_NOT_READY`, like an unready primary |
| backend `markDirty({ __raw: hostB })` / `({ canvas: hostB })`, `getDirtyVersion({ __raw })`, `getHostCanvas({ __raw })`, `syncElement({ __raw })`, `release({ __raw })` | `false` / `null` / `undefined` record | wrappers the presenter/upload paths already unwrap resolved nothing on the backend surfaces |
| backend `syncElement(hostC)` after `elC` width 30→60 | `true` but host stayed 30 | sync read dimensions off the backing itself (no-op) instead of the record element's attributes |

Verified not gaps (left alone): bare numeric `entryId` stays unmatched
(ambiguity, M776 decision); `{ glTexture }` / `{ textureHandle }` stay
built-in-draw override spellings; `getTextureHandle({ entryId: '', canvas })`
already defers to identity ('' can never name an entry); backend
`getContext(host)` / `toDataURL(host)` aliasing already worked via the
`records` host alias (M707 pin) and still does.

## Fixes

### `texture-presenter.mjs`

- **G1 `buildQuadInstance` / `getQuadInstance` page resolution** — new
  `resolveQuadEntry(opts)`: an explicit `opts.texId` still wins outright;
  otherwise selector spellings on the options object (`{ entryId }` /
  `{ id }` / `{ key }` / `{ handle }` / `{ texture }` / element-or-canvas
  fields, `{ entry }` / `{ result }` objects, an upload-result-shaped field
  set) resolve through `resolveReadbackEntry` with the guarded precedence
  (stale `entryId` decides over a live `handle` field; stale `{ texture,
  canvas }` hybrids resolve nothing). No selector keeps the primary entry;
  an explicit unmatched selector resolves to null ⇒ page 0. One deliberate
  vocabulary extension rides along: the resolver's identity fallback now also
  unwraps a carried `canvasEl` field (the upload-path spelling), guarded the
  same way (`{ key: '', canvasEl }` still resolves nothing — `''` key is an
  explicit naming field here, matching `hasExplicitIdOrKey`).
- **G2 legacy `draw({ handle })`** — a selector-shaped `opts.handle`
  (upload result, `{ entryId }` / `{ texture }` / live entry, live handle or
  texId) resolves to its owning entry: drawFn receives that entry's live
  handle and `buildTextureInfoForEntry(entry)` info, and the
  `drawTextureQuad` / `compositeLayer` targets receive the same resolved
  handle/width/texId. A stale selector (disposed upload result, unknown
  `entryId`, stale handle/texId — new `entriesHasLiveHandle` guard) fails
  `TEXTURE_NOT_READY` before any target runs, exactly like an unready
  primary. A bare live handle no entry owns keeps the legacy pass-through
  (explicit override, info stays primary's) — no production caller passes
  `handle` (boot never does), so that escape hatch is preserved deliberately.

### `canvas-backend.mjs`

- **G3 shared `lookupRecord(input)`** — element, minted host canvas,
  `{ __raw }` of either, and `{ canvas }` / `{ element }` wrappers (one level
  of `__raw` unwrap inside) all resolve the same record. Used by
  `getHostCanvas`, `getRawContext2D`, `getDirtyVersion`, `markDirty`,
  `release`, `toDataURL` (record/webgl2 branch), and `syncElement`, which now
  syncs from `rec.element` attributes so host/wrapper aliases behave exactly
  like `syncElement(element)`; `toDataURL` sizing likewise reads the record
  element when the input was an alias. Direct element/host hits win first —
  the wrapper loop only runs on a direct miss, so existing behavior is
  unchanged for every currently-tested spelling.

Header contracts updated in both files. No API signature changes; no-arg and
primary paths are byte-for-byte the old behavior (all 268 pre-existing tests
pass unchanged).

## Tests

New `test/air-canvas-host/m795-selector-followups.test.mjs` (8 tests): G1 page
resolution across every spelling + unmatched-never-primary + explicit
`texId`/`texturePage`/`aParams` precedence (real `air-texture` manager);
G2 selector-handle resolution across drawFn/drawTextureQuad/compositeLayer +
stale/disposed `TEXTURE_NOT_READY`; G3 backend wrapper aliases across
getHostCanvas/getDirtyVersion/markDirty/release, host-alias `syncElement`
sizing, and wrapper `toDataURL` parity.

Directed runs (this worktree, Node v24.15.0):

- `node --test test/air-canvas-host/m795-selector-followups.test.mjs` →
  **8 pass / 0 fail**.
- `node --test "test/air-canvas-host/*.test.mjs"` → **276 pass / 0 fail, exit 0**
  (268 baseline + 8 new; glob form required on this Node/Windows setup, as in M776).
- Caller regression: `node --test test/air-web-boot/canvas-input.test.mjs
  test/air-web-boot/real-assembly.test.mjs test/air-web-boot/hygiene.test.mjs`
  → **18 pass / 0 fail, exit 0**.
- Mutation teeth (each applied, run, restored byte-identical via `cmp`):
  - A (quad page falls back to primary on unmatched selector): 7 pass / 1 fail, exit 1.
  - B (legacy draw-handle resolution disabled → pass-through + primary info): 5 pass / 3 fail, exit 1.
  - C (backend `lookupRecord` direct-only): 5 pass / 3 fail, exit 1.
  Restored tree re-run: 8/8 pass, exit 0.
- Hygiene: `git diff --check` clean; LF only (0 CR) in touched files; zero
  `node:` imports in `src/air-canvas-host/`; probe scripts under
  `out/m795-air-canvas-host/` are not committed.

## Follow-ups left open (deliberate / out of scope)

- Bare numeric `entryId` selectors remain unmatched by design (ambiguity);
  `{ entryId }` / `{ id }` / upload results are the spellings (M776).
- `{ glTexture }` / `{ textureHandle }` remain built-in-draw override
  spellings, not readback/quad selectors (M776); a bare live handle passed
  to legacy `draw({ handle })` remains an explicit override pass-through.
- `buildQuadInstance` with a `{ canvasEl }` + explicit empty-string `key`
  hybrid resolves nothing (explicit-key guard) — consistent with
  `hasExplicitIdOrKey`; only null/absent keys defer to identity.
- Cross-scope items from M719 unchanged: boot `maxCanvasSize` wiring
  (`air-web-boot`), real-WebGL2 `r8` device verification, raw-context
  raw-escape interception.
