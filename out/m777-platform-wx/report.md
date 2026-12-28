# M777: Platform wx follow-ups after canvas context (post-M726)

Branch `feat/platform-wx-follow-ups-after-canvas-cont` (worktree `wt-777`,
base `tower-base-20261224` + snapshot `22f857c`). Scope touched (only):
`audit/src/platform/wx/wx-env.mjs`, `audit/test/platform-wx/wx-env-m777-followups.test.mjs`
(new, 9 tests), count pins in `wx-env.test.mjs` / `wx-wasm-loader.test.mjs`,
and this report. Evidence is pure Node (no Chrome, no cargo, no npm install)
from the worktree `audit/` dir. Nothing here is a browser, wx L3/L4 or
milestone claim; the shim's own header keeps the `L1-static-host-shim`
evidence layer.

## What M726 left, and what this mission closes

M726 (`6a68b277`) closed the post-M708 2d surface: `arcTo`/`createPattern`/
`createImageData`/`isPointIn*`/`getContextAttributes`, font->fontSize sync,
`fontVariantNumeric`/`fontFeatureSettings` state, first-creation attrs.
Its report listed three follow-ups (F1 measureText shaping, F2 spec-default
attrs, F3 createPattern shape check) and explicitly left the 89-API
unsupported surface untouched. Re-deriving remaining gaps by probe after
M726 (all 【代码实证】) gives the concrete in-scope set below.

| # | Gap (probe before the fix) | Fix (all in `wx-env.mjs`) |
|---|----------------------------|---------------------------|
| G1 | `ctx.getImageData(0,0,0,5)` silently returned a 0-width buffer (`Math.max(0,...)`); browsers throw `IndexSizeError` for non-positive sw/sh. | `getImageData` validates finite, trunc-positive sw/sh and throws `WX_SHIM_INVALID_IMAGE_DATA` (fail-closed, same code as `createImageData`/`putImageData`); fractional sizes still truncate. |
| G2 | `ctx.putImageData({data: Uint8ClampedArray(4), width:2, height:2})` was accepted (`ok`) — only the type was checked, so short buffers silently "succeeded". | `putImageData` additionally requires integer positive dimensions and `data.length === width*height*4`, else `WX_SHIM_INVALID_IMAGE_DATA`. |
| G3 | `canvas.getContextAttributes` and `canvas.toBlob` were `undefined` on `ShimCanvas` (only the 2d *context* had `getContextAttributes`); feature-detecting callers crash. | `ShimCanvas.getContextAttributes()` (2d -> first-creation attrs copy; webgl/none -> `{}`) and `ShimCanvas.toBlob(cb, mime)` returning the same 1x1-transparent-PNG placeholder as `toDataURL` (98 B actual bytes; `TypeError` for a non-function callback, `WX_SHIM_UNSUPPORTED_MIME` otherwise). WebGL contexts also expose `getContextAttributes() -> {}`. |
| G4 | `wx.getStorageSync` and the whole `off*` family were in the **unsupported** list and threw `WX_SHIM_UNSUPPORTED_API` — any game persisting a score or unregistering a touch handler crashed at the shim boundary instead of degrading. | New implemented surface (43 total): sync Storage (`get/set/remove/clearStorageSync`, `getStorageInfoSync`; missing key -> `''`, deep JSON-clone in/out, non-serializable values fail-closed), async Storage (`get/set/remove/clearStorage` sharing the same store via the existing `callbackApi`), and `offTouchStart/Move/End/Cancel`, `offWindowResize`, `offShow`, `offHide` (specific-handler removal; whole-class when no arg — documented relaxation; unknown handler no-op). `__audit_getState()` gains `storageKeys`. Unsupported list drops 10 entries + gains none net (89 -> 76 after also moving `getStorageInfoSync`/`removeStorage`/`clearStorage` in; implemented 27 -> 43). |
| G5 | `createPattern(c,'bogus')` stored `repetition:'bogus'`; `createConicGradient(NaN,0,0)` and `addColorStop(2,'red')` silently succeeded — browsers throw `TypeError` / return `null`. | Gradient factories validate finite coordinates (`TypeError`); `addColorStop` validates offset in [0,1] and a present color (`TypeError`) and records stops; `createPattern` returns `null` for repetitions outside `repeat/repeat-x/repeat-y/no-repeat`. |

Out of scope and unchanged: M726 F1 (`measureText` 0.6em approximation —
real shaping is the font-authority/IR path), M726 F2/F3 (spec-default attrs
materialization; `createPattern` image shape validation — no real consumer
appeared, and a false-positive rejection would be worse than the current
pass-through), `toDataURL` placeholder bytes, and every other
`src/platform/wx/` module. `wx.request` et al. stay fail-closed.

## Verification (real exit codes from worktree `audit/`)

- Baseline before edits: `node --test test/platform-wx/*.test.mjs` ->
  **216 pass / 0 fail, exit 0**.
- After edits: `node --test test/platform-wx/*.test.mjs` ->
  **225 pass / 0 fail, exit 0** (216 baseline + 9 new M777 tests; the two
  count-pin tests updated 27/89 -> 43/76 with the surface move).
- Consumer regression: `test/air-canvas-host/*.test.mjs` +
  `test/wx-evidence-prep/*.test.mjs` + `test/m3/*.test.mjs` ->
  **360 pass / 0 fail, exit 0**.
- Mutation teeth (each applied, run, restored byte-identical via `cmp`):
  - Disable the G1 `getImageData` guard: 1 of 9 M777 tests red, exit 1.
  - Add `'bogus'` to pattern repetitions + drop `getStorageSync`:
    4 of 9 M777 tests red, exit 1.
- Hygiene: `src/platform/wx/` still has zero `node:` imports; LF only
  (0 CR) in all touched files; `git diff --check` clean; full `npm test`
  not run (directed suites above cover the touched module and its known
  consumers; 【未证实待验】 for the whole-repo suite at this tip).

## Follow-ups worth a new mission (not done here)

- F1 (carried from M726): `measureText` ignores family/size beyond parsed
  px; `letterSpacing`/`wordSpacing`/`fontVariantNumeric` have no metric
  effect. Real shaping is font-authority/IR, not this shim.
- F2 (carried from M726): `getContextAttributes` echoes caller attrs only
  (no spec defaults materialized on either the 2d or the new canvas-level
  read-back).
- F3 (carried from M726, narrowed by G5): `createPattern` still accepts any
  image argument without shape validation; add a check only when a real
  consumer needs it.
- F4 (new): `Storage` quota reporting is a stub (`currentSize: 0`,
  `limitSize: 10240`); compute real byte usage if a consumer reads it.
- F5 (new): `getImageData` always returns a blank buffer (no pixel readback
  from painted content) — honest for a static shim, but consumers that
  round-trip pixels through it get zeros; tracked with the canvas-backend
  texture path, not this shim.
