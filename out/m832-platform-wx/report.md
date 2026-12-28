# M832: Platform wx follow-ups wave20 (post-M803)

Branch `feat/platform-wx-follow-ups-wave20` (worktree `wt-832`). Scope
touched (only): `audit/src/platform/wx/wx-env.mjs`,
`audit/test/platform-wx/wx-env-m832-followups.test.mjs` (new, 10 tests),
and this report. Evidence is pure Node (no Chrome, no cargo, no npm
install) from the worktree `audit/` dir. Nothing here is a browser, wx
L3/L4 or milestone claim; the shim's own header keeps the
`L1-static-host-shim` evidence layer.

## What M803 left, and what this mission closes

M803 (`88573e3e`, merged) closed letterSpacing/wordSpacing metrics, real
`getStorageInfoSync().currentSize` + async `getStorageInfo`, and the
`createPattern(null)` guard (implemented/unsupported 44/76). Its report
listed follow-ups F1-F7. Re-deriving remaining gaps by probe after M803
(all 【代码实证】) gives the concrete in-scope set below.

| # | Gap (probe before the fix) | Fix (all in `wx-env.mjs`) |
|---|----------------------------|---------------------------|
| G1 (M803 F6) | FS manager sync write-side family all `undefined`: `appendFileSync`/`mkdirSync`/`rmdirSync`/`copyFileSync`/`renameSync`/`truncateSync`/`getFileInfoSync`/`saveFileSync` (feature-detecting or dual-written game code crashes at the shim boundary); async `copyFile`/`rename`/`truncate` likewise absent. | Shared cores (`appendBytesCore`/`copyEntryCore`/`renameEntryCore`/`truncateEntryCore`/`removeDirCore`/`saveEntryCore`) behind both async-callback and sync faces, mirroring existing guards: package-readonly (dst/old/new/temp), not-found, dir-exists, dir-not-empty (incl. async `rmdir` `recursive` opt-in; package children always refuse), invalid truncate offset. Sync failures throw `<api>:fail ...` with `errCode` (same shape as `readFileSync`/`writeFileSync`); async failures go through `fail`/`complete` and never throw synchronously. Runtime signatures follow the official wx forms (`copyFile{srcPath,destPath}`, `rename{oldPath,newPath}`, `truncate{filePath,length}`, sync positional args, `saveFileSync` returns savedFilePath, `truncateSync` default length 0 zero-extends). |
| G2 (M803 F6, stat shapes) | `statSync` returned `{size,isDirectory,isFile}` while async `stat` returned the full `{size,mode,isDirectory,isFile,lastAccessedTime,lastModifiedTime,creationTime}` — dual-path consumers reading `mode` on the sync path got `undefined`. | `statSync` now returns the identical shape/values as async `stat` (file `mode 0o100644`, dir `0o40755`, times 0 — shim zero values, not fabricated timestamps). No existing test pinned the narrower shape (grep-verified). |
| G3 (probe) | `ShimImage.decode` was `undefined` (browser-shaped image consumers crash); `canvas.transferControlToOffscreen` was `undefined`. | `Image.decode()` implemented against the existing completion state: already-complete resolves, no-src rejects, in-flight chains the current `onload`/`onerror` (both still fire, handlers restored afterwards), failure rejects with the load error. `transferControlToOffscreen()` exists and throws `WxShimUnsupportedError` explicitly (same fail-closed posture as `requestPointerLock`), since the shim has no offscreen/worker surface to transfer to. |

Explicitly not done, with reasons:

- **F1 (residual) `fontVariantNumeric`/`fontFeatureSettings` metrics**:
  unchanged from M803 — real shaping belongs to font-authority/IR, and
  fabricating per-feature widths in this static shim would be a false
  claim.
- **F2 `getContextAttributes` spec defaults**: unchanged; the echo-only
  contract is pinned by M726/M777 tests and no consumer reads defaults
  through this shim.
- **F3 (residual) `createPattern` non-null image shape validation**:
  unchanged; M777/M803 rationale preserved (no real consumer; false
  rejections worse than pass-through).
- **F5 `getImageData` blank buffer**: unchanged honest behavior; pixel
  readback belongs to the canvas-backend texture path.
- **F7 `getFileInfo.digest === ''`**: unchanged (now mirrored by
  `getFileInfoSync`); computing a digest only matters if a consumer
  compares it, and a fabricated digest would be worse than the honest
  empty value.
- **wx-level API counts unchanged (44/76)**: the new surface is on the
  FS manager / Image / canvas objects, not new `wx.*` APIs, so
  `WX_ENV_IMPLEMENTED_APIS`/`WX_ENV_UNSUPPORTED_APIS` and every count
  pin stay untouched (verified by the M832 surface test).

Note on consumer evidence (honest bound): grep over `src/`/`tools/`/`test/`
found no in-repo consumer calling the new sync names through the shim
(only `node:fs` hits in Node-side tools; the shim's FS consumers use
`readFileSync`/`writeFileSync`/`appendFile`/`stat`). M803's F6 said
"implement if/when a consumer appears"; this mission implements the
family anyway because it is the same minimal-surface completeness M777
(Storage + off*) and M803 (async getStorageInfo) applied, and the M832
tests pin the behaviors directly. Flagged here as 【代码实证】 scope
rationale, not consumer demand.

## Verification (real exit codes from worktree `audit/`)

- Baseline before edits: `node --test test/platform-wx/*.test.mjs` ->
  **232 pass / 0 fail, exit 0**.
- After edits: `node --test test/platform-wx/*.test.mjs` ->
  **242 pass / 0 fail, exit 0** (232 baseline + 10 new M832 tests; no
  count-pin changes needed).
- Mutation teeth (applied, run, restored byte-identical via `cmp`):
  disable the `copyEntryCore` destination package guard -> the M832
  copyFile test goes red (9 pass / 1 fail), exit 1; file restored.

## Round-2 fix (review `rev-m832-r1` p2-3items, `fix-then-merge`)

The round-1 review probed three residual defects in the FS surface; all are
guard/signature fixes in the same shared cores (all 【代码实证】 by direct
probe before/after):

| # | Defect (probe before) | Fix (`wx-env.mjs`) |
|---|-----------------------|--------------------|
| P2-1 | `mkdirSync`/`rmdirSync` read only `{recursive:true}`; the official boolean second argument was dropped (`mkdirSync(p,true)` on an existing dir threw `DIR_EXISTS`; `rmdirSync(p,true)` on a non-empty dir false-failed `DIR_NOT_EMPTY`). | Shared `isRecursiveOpt` accepts `v === true` or `{recursive:true}` (sync object form kept as shim relaxation); both sync faces use it, so sync/async agree. |
| P2-2 | `renameEntryCore` silently succeeded for: dir into own subtree (`d` -> `d/nested`, source consumed), rename under a package subtree (`x` -> `games/audit-smoke/sub`), and cross-kind overwrites (file->existing-dir, dir->existing-file). | New guards before any mutation: package-subtree destination (`isPackageSubtree`: package file itself, its ancestor dirs, or anything under a package file's directory) -> `PACKAGE_READONLY`; `newP` under `oldP/` -> `INVALID_ARGUMENT`; file->dir -> `IS_DIRECTORY`, dir->file -> `NOT_DIRECTORY`; source existence checked up front (same error as before). |
| P2-3 | `copyEntryCore` overwrote a destination directory with file bytes and failed to reject a directory source (probe: `copyFile(srcDir, dst)` actually threw `FILE_NOT_FOUND` because `_lookup` follows files only — the review's "undefined-bytes file" reading did not reproduce; the dst-dir overwrite did). | Reject `src` is a directory and `dst` is an existing directory (`IS_DIRECTORY`) on both faces; package-subtree destination also refused. |

Tests: `audit/test/platform-wx/wx-env-m832-round2.test.mjs` (new, 4 tests):
boolean-recursive mkdir/rmdir incl. existing-dir+`true` no-throw; rename
self-nest/package-subtree/file<->dir on both faces with source-survival
assertions; copy dst-dir/src-dir on both faces; plus an over-rejection guard
(same-kind file/dir renames and file-onto-file copy still succeed).

Verification (round 2, real exit codes from worktree `audit/`):

- Directed suite after fixes: `node --test test/platform-wx/*.test.mjs` ->
  **246 pass / 0 fail, exit 0** (242 + 4 new; wx-level counts unchanged 44/76).
- Mutation teeth: disabling the rename self-nest guard turns the round-2
  rename test red (3 pass / 1 fail, exit 1); file restored byte-identical
  (`cmp` clean).
- Hygiene: zero `node:` imports kept; LF only; full `npm test` not run
  (directed suite covers the touched module; whole-repo suite at this tip
  remains 【未证实待验】).
- Hygiene: `src/platform/wx/` still has zero `node:` imports, no
  `TextEncoder`/`TextDecoder` added; LF only in touched files;
  `git diff --check` clean; full `npm test` not run (directed suite
  above covers the touched module; 【未证实待验】 for the whole-repo
  suite at this tip).

## Round-3 fix (review `rev-m832-r2` p2-1items, residual mirror of r1 P2-2)

`renameEntryCore` guarded the package-subtree DESTINATION but not a
package-containing SOURCE tree. Both reviewer probes reproduced before the
fix (all 【代码实证】):

- (a) dual-seeded (`files` + `packageFiles` both carry
  `games/audit-smoke/game.js`): `renameSync('games/audit-smoke','elsewhere')`
  succeeded, the seeded bytes moved to `elsewhere/game.js`, and a subsequent
  `writeFileSync('elsewhere/game.js', ...)` SUCCEEDED — the package asset
  became writable once moved outside the package namespace.
- (b) packageOnly: after `mkdirSync('games/manual')`,
  `renameSync('games','moved')` succeeded and
  `writeFileSync('moved/audit-smoke/game.js', ...)` succeeded at the new path
  (package lookup at the new path is lost, `FILE_NOT_FOUND`).

Fix (`wx-env.mjs`, `renameEntryCore`, pre-mutation): reject when any package
file lies under `oldP/` (`pk.startsWith(oldP + '/')`) with
`WX_SHIM_PACKAGE_READONLY` ("cannot rename directory containing package
file ..."), mirroring the destination guard and the existing
`removeDirCore` package-child refusal. It sits next to the exact-path
`_packageFiles.has(oldP)` guard, so both async (fail callback) and sync
(`renameSync:fail ...` throw) faces route through the same core.

Honest bound (not claimed otherwise): this closes the ancestor-rename escape
only. The shim namespace is flat path-keyed (`writeFileSync` checks exact
`_packageFiles` membership), so unrelated collisions at paths that merely
textually coincide are out of scope here; no namespace redesign was attempted.

Tests: `audit/test/platform-wx/wx-env-m832-round3.test.mjs` (new, 2 tests):
dual-seeded parent-dir rename (async + sync) and higher-ancestor `games`
rename refused with package bytes/path survival (nothing at `elsewhere/...`
or `moved/...`, `PKGBYTES` intact, original path still read-only);
packageOnly `games` -> `moved` and `games/audit-smoke` -> `elsewhere` refused
(async + sync), package path survives in place and stays read-only.

Verification (round 3, real exit codes from worktree `audit/`):

- Probe `out/m832-platform-wx/probe-r3.mjs` (temporary, not committed):
  pre-fix both cons succeeded+overwrite; post-fix both renames
  `WX_SHIM_PACKAGE_READONLY`, `elsewhere/game.js` `FILE_NOT_FOUND`,
  dual bytes `PKGBYTES` intact, original path still read-only.
- Directed suite after fix: `node --test test/platform-wx/*.test.mjs` ->
  **248 pass / 0 fail, exit 0** (246 + 2 new; wx-level counts unchanged
  44/76, re-verified by the M777/M803/M832 surface pins in the same run).
- Mutation teeth: disabling the new source-ancestor guard
  (`false && ...`) turns BOTH round-3 tests red (0 pass / 2 fail, exit 1);
  file restored byte-identical (`cmp` clean); full directed suite re-run
  after restore -> 248/248 exit 0.
- Hygiene: zero `node:` imports kept; LF only; `git diff --check` clean;
  full `npm test` not run (directed suite covers the touched module;
  whole-repo suite at this tip remains 【未证实待验】).

## Follow-ups worth a new mission (not done here)

- F1 (residual, carried): `fontVariantNumeric`/`fontFeatureSettings`
  still metric-nil in `measureText`; real shaping is font-authority/IR.
- F2 (carried): `getContextAttributes` echoes caller attrs only (no spec
  defaults materialized).
- F3 (residual, carried): `createPattern` still accepts any non-null
  image argument without shape validation.
- F5 (carried): `getImageData` always returns a blank buffer (no pixel
  readback); tracked with the canvas-backend texture path.
- F7 (carried): `getFileInfo`/`getFileInfoSync` `digest` is `''`; compute
  a real digest only if a consumer compares it.
