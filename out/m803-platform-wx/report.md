# M803: Platform wx follow-ups wave19 (post-M777)

Branch `feat/platform-wx-follow-ups-wave19` (worktree `wt-803`). Scope
touched (only): `audit/src/platform/wx/wx-env.mjs`,
`audit/test/platform-wx/wx-env-m803-followups.test.mjs` (new, 7 tests),
count pins in `wx-env.test.mjs` / `wx-env-m777-followups.test.mjs` /
`wx-wasm-loader.test.mjs` (43 -> 44 implemented), one pre-existing
assertion updated in `wx-env-canvas-followups.test.mjs` (M726-era
`createPattern(null)` expectation, now spec `null`), and this report.
Evidence is pure Node (no Chrome, no cargo, no npm install) from the
worktree `audit/` dir. Nothing here is a browser, wx L3/L4 or milestone
claim; the shim's own header keeps the `L1-static-host-shim` evidence
layer.

## What M777 left, and what this mission closes

M777 (`6a68b277`-lineage, merged) closed the post-M726 2d surface:
`getImageData`/`putImageData` fail-closed guards, canvas-level
`getContextAttributes`/`toBlob`, the Storage + `off*` surface (43/76),
and gradient/pattern validation. Its report listed follow-ups F1-F5 and
carried M726 F1-F3. Re-deriving remaining gaps by probe after M777
(all 【代码实证】) gives the concrete in-scope set below.

| # | Gap (probe before the fix) | Fix (all in `wx-env.mjs`) |
|---|----------------------------|---------------------------|
| G1 (M777 F1, partial) | `ctx.letterSpacing='2px'`/`wordSpacing='3px'` were plain fields: `measureText` ignored them entirely (width at 16px*0.6 regardless). M726/M777 both carried this as "no metric effect". `fontVariantNumeric` likewise metric-nil. | `letterSpacing`/`wordSpacing` are now accessors over a numeric px layer (string `'Npx'` or finite number; invalid/non-finite/non-px writes ignored, old value kept — browser形態). `measureText` adds `letterSpacing * charCount + wordSpacing * spaceCount` on top of the unchanged 0.6em base (empty text charged 0; negative spacing narrows). Save/restore round-trips via the existing `STATE_KEYS` (now accessor-backed). `fontVariantNumeric`/`fontFeatureSettings` stay metric-nil deliberately: `tabular-nums` width effects need real shaping (font-authority/IR path), and fabricating per-feature metrics in this static shim would be a false claim — documented, not implemented. |
| G2 (M777 F4) | `getStorageInfoSync().currentSize` was hard-coded `0` even with 2 keys holding ~2 KB each; `wx.getStorageInfo` (async) did not exist at all. | `currentSize` computed for real: sum over entries of UTF-8 bytes of key + JSON-serialized value, reported in KiB (`ceil(bytes/1024)`, empty store 0). `limitSize` stays 10240 KiB. New async `wx.getStorageInfo` via the existing `callbackApi` (success/complete with `errMsg:'getStorageInfo:ok'`, same payload shape). Implemented 43 -> 44, unsupported stays 76. |
| G3 (M777 F3, narrowed) | `ctx.createPattern(null,'repeat')` returned a fake pattern `{image:null,...}`; browsers return `null` for a null/invalid image source. M777 G5 had already narrowed repetition validation; the image check was the remaining false-positive. | `createPattern` returns `null` for `null`/`undefined` image (in addition to the existing bad-repetition `null`). Non-null image shapes still pass through unvalidated — the static shim cannot decode, and a stricter shape check without a real consumer risks false rejections (M777 F3 rationale preserved for the non-null case). |

Explicitly not done, with reasons:

- **F2 (spec-default `getContextAttributes`)**: materializing defaults
  (`alpha:true` etc.) on the 2d read-back would change the M726/M777
  pinned echo-only contract; no consumer reads defaults through this
  shim. Left as-is.
- **F5 (`getImageData` blank buffer)**: unchanged honest behavior for a
  static shim; pixel readback belongs to the canvas-backend texture
  path, not this module.
- **FS sync-surface gaps found by probe** (`appendFileSync`/`mkdirSync`/
  `rmdirSync`/`copyFileSync`/`renameSync`/`truncate*`/`getFileInfoSync`/
  `saveFileSync` all `undefined` on the FS manager): no in-repo consumer
  calls them through the shim (grep over `src/`/`tools/`/`test/` shows
  only `node:fs` hits in Node-side tools; the shim's FS consumers use
  `readFileSync`/`writeFileSync`/`appendFile`/`stat`/`statSync`). Adding
  uncalled surface would be speculative; filed as a follow-up below
  rather than implemented blind.
- **`statSync` shape**: returns `{size,isDirectory,isFile}` without the
  `mode`/`lastAccessedTime`/`lastModifiedTime`/`creationTime` fields the
  async `stat` returns. No consumer reads them; aligning the shapes is
  a possible later cleanup, not a crash risk today.
- **`getFileInfo` digest**: `digest:''` (no real digest computed).
  Real wx returns a digest algorithm-dependent string; fabricating one
  in a static shim would be worse than the honest empty value.

## Verification (real exit codes from worktree `audit/`)

- Baseline before edits: `node --test test/platform-wx/*.test.mjs` ->
  **225 pass / 0 fail, exit 0**.
- After edits: `node --test test/platform-wx/*.test.mjs` ->
  **232 pass / 0 fail, exit 0** (225 baseline + 7 new M803 tests; the
  four count-pin sites updated 43 -> 44, and the one M726-era
  `createPattern(null)` assertion updated to the spec `null`).
- Consumer regression: `test/air-canvas-host/*.test.mjs` +
  `test/wx-evidence-prep/*.test.mjs` + `test/m3/*.test.mjs` ->
  **368 pass / 0 fail, exit 0**.
- Mutation teeth (each applied, run, restored byte-identical via `cmp`):
  - Disable the G1 spacing term in `measureText`: 2 of 7 M803 tests red
    (F1 metric + F1 save/restore), exit 1.
  - Remove the G3 null-image guard + force `currentSize` back to 0:
    M803 F3/F4 tests red (assertion `actual 0, expected 2`), exit 1.
  - Restored file is byte-identical (`cmp` clean) and the M803 suite is
    7/7 green again.
- Hygiene: `src/platform/wx/` still has zero `node:` imports (no
  `from 'node:`/`import('node:` matches; the single `node:` grep hit is
  the pre-existing comment text), no `TextEncoder`/`TextDecoder` added
  (UTF-8 length reuses the shim's own `stringToBytes`); LF only (0 CR)
  in all touched files; `git diff --check` clean; full `npm test` not
  run (directed suites above cover the touched module and its known
  consumers; 【未证实待验】 for the whole-repo suite at this tip).

## Follow-ups worth a new mission (not done here)

- F1 (residual): `fontVariantNumeric`/`fontFeatureSettings` still have
  no metric effect on `measureText`; real shaping is font-authority/IR.
- F2 (carried): `getContextAttributes` echoes caller attrs only (no
  spec defaults materialized).
- F3 (residual): `createPattern` still accepts any non-null image
  argument without shape validation; add a check only when a real
  consumer needs it.
- F5 (carried): `getImageData` always returns a blank buffer (no pixel
  readback); tracked with the canvas-backend texture path.
- F6 (new, from M803 probe): FS manager lacks the sync write-side family
  (`appendFileSync`, `mkdirSync`, `rmdirSync`, `copyFileSync`,
  `renameSync`, `truncateSync`, `getFileInfoSync`, `saveFileSync`) and
  `statSync`/`stat` shapes differ (sync lacks `mode`/times). No in-repo
  consumer today; implement if/when a consumer appears, mirroring the
  existing async guards (package-readonly, dir-exists/not-empty) and
  aligning sync/async `stat` shapes in the same change.
- F7 (new, from M803 probe): `getFileInfo.digest` is `''`; compute a
  real digest only if a consumer compares it.
