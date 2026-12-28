# M863: Platform wx follow-ups wave21 (post-M832/M803)

Branch `feat/platform-wx-follow-ups-wave21` (worktree `wt-863`). Scope
touched (only): `audit/src/platform/wx/wx-env.mjs`,
`audit/test/platform-wx/wx-env-m863-followups.test.mjs` (new),
`audit/test/platform-wx/wx-env-m832-round3.test.mjs` (one readdir pin,
see G1), and this report. Evidence is pure Node (no Chrome, no cargo,
no npm install) from the worktree `audit/` dir. Nothing here is a
browser, wx L3/L4 or milestone claim; the shim's header keeps the
`L1-static-host-shim` evidence layer.

M832 (wave20, three review rounds) closed the FS write-side family,
`statSync` shape parity and `Image.decode`; M803 (wave19) closed
spacing metrics, storage `currentSize` and `createPattern(null)`.
Re-deriving remaining concrete in-scope gaps by probe after M832
(all 【代码实证】) gives the set below. Every row was probed red
against the pre-fix `wx-env.mjs` first, then pinned green.

| # | Gap (probe before the fix) | Fix (all in `wx-env.mjs`) |
|---|----------------------------|---------------------------|
| G1 | packageOnly tree (packageFiles declared, no seeded bytes) had NO directory topology: `statSync`/`accessSync` denied the package file's own parents and `readdirSync` denied its directory, while the file itself was reachable. | Constructor seeds parent dirs for every declared package file (`_addParentDirs`), so traversal, stat and readdir agree with file reachability. The M832-r3 round3 readdir pin was updated to the new topology (`['audit-smoke', 'manual']`). |
| G2 | M832-r2/r3 guarded package files and copy/rename destinations, but plain `writeFile`/`appendFile` of a NEW path inside the package directory succeeded and stayed readable/writable in the read-only namespace. | `isPackageSubtree(p)` refusal (`WX_SHIM_PACKAGE_READONLY`) on `writeFile`/`writeFileSync` (new) and `appendBytesCore` (covers `appendFile`/`appendFileSync`), mirroring the copy/rename destination guards. Refused files never land. |
| G3 | `writeFile`/`appendFile`/`truncate` on an existing DIRECTORY silently turned it into a file (append kept it readable as text). | `WX_SHIM_IS_DIRECTORY` refusal on write/append/truncate when the target is an existing directory (all faces); directory left intact. |
| G4 | Non-recursive `mkdir` auto-created every missing parent (Node-style recursive default); real wx fails when the parent does not exist. | Non-recursive `mkdir`/`mkdirSync` require an existing parent (`WX_SHIM_DIR_NOT_FOUND`), creating nothing on failure; `recursive:true` (boolean `{recursive:true}` on sync faces, per M832-r1) still synthesizes the chain. |
| G5 | `Image.decode()` after a settled FAILURE hung forever: it only waited for a future `onload`/`onerror` that would never fire again. | `ShimImage` tracks the settled load outcome (`_loadState`/`_loadError`, token-superseded loads dropped); post-failure `decode()` rejects immediately with the load error. In-flight `decode()` chaining (M832) unchanged. |
| G6 | `createImageData(ImageData)` accepted any `Uint8ClampedArray` with positive integer dims even when `data.length !== width*height*4`, while `putImageData` (M777 G2) rejects the same shape. | Copy form rejects mismatched lengths with `WX_SHIM_INVALID_IMAGE_DATA`, same code as `putImageData`. |
| G7 | `setLineDash` accepted negative segments; Chrome treats a negative segment as a whole-call no-op, so `getLineDash()` readback returned a shape no browser produces. | Whole call ignored when any segment is negative (previous dash kept). |
| G8 (fix-pass) | `mkdir`/`mkdirSync` created directories inside the package subtree on both faces, materializing writable topology in the read-only namespace. | `isPackageSubtree(p)` refusal (`WX_SHIM_PACKAGE_READONLY`) pre-mutation on both `mkdir` faces, recursive form included. Sibling dirs under a package ancestor stay creatable. |
| G9 (fix-pass) | `normalizePath` kept `a//b`, `a/./b`, `a/../a/b` and trailing-slash spellings as distinct keys, so every package guard (exact membership + subtree prefix) was bypassable by respelling: `writeFileSync('games//audit-smoke/game.js')` overwrote the package slot under a second key, `appendFileSync('games/./...')` appended to dual-seeded bytes, `unlinkSync('games//...')` deleted the seeded entry. | Lexical collapse in `normalizePath` (redundant separators, `.` segments, `..` resolved and clamped at the root; leading `/` and `scheme://` pins preserved; empty input still `''` so `WX_SHIM_INVALID_PATH` behavior is unchanged). All spellings now hit the same slot and the same guard. |
| G10 (fix-pass) | Cross-kind confusion on remaining faces: `unlink`/`readFile`/`getFileInfo` on an existing DIRECTORY reported `WX_SHIM_FILE_NOT_FOUND` (as if missing) on both faces; `truncate`/`saveFile` of a brand-new path inside the package subtree reported `FILE_NOT_FOUND` instead of the package refusal the write/append faces give. | Directory targets refuse `WX_SHIM_IS_DIRECTORY` (unlink/readFile/getFileInfo/saveFile, both faces); new package-subtree targets refuse `WX_SHIM_PACKAGE_READONLY` (truncate core, save core). Missing-path behavior unchanged. |

Explicitly not done, with reasons (carried from M803 F1-F7 / M832):

- `fontVariantNumeric` metrics, spec-default context attributes, blank
  `getImageData`, `getFileInfo.digest === ''`: unchanged for the M832
  reasons (no fabrication in a static shim; no in-repo consumer reads
  fabricated values).
- wx-level API counts unchanged (44 implemented / 76 unsupported): the
  new/changed surface is on the FS manager / Image / 2d-context objects,
  not new `wx.*` APIs (pinned by the existing contract test, green).

| G11 (round-2, rev-m863-b4yi P2-1) | `normalizePath` preserved a leading `/` and any `scheme://` pin as distinct keys, so `/games/audit-smoke/game.js`, `wxfile://games/...` (and even `https://...`) wrote/appended parallel writable slots beside the canonical package key; `wxfile://games/.../evil.js` created new files and `wxfile://games/audit-smoke/sub` materialized directories inside the read-only namespace (the `/…` mkdir spelling was refused only incidentally by the G4 parent check, not by the package guard). | Single canonical key space in `normalizePath`: a leading `/` is stripped, a leading `scheme://` pin is dropped, and `..` clamps at the root (leading `../` respellings included), so `/games/...`, `wxfile://games/...` and `games/...` are one slot and every guard (write/append/unlink/truncate/copy/rename/mkdir, both faces) fires identically with read-back consistent. `saveFile` re-stamps the configured user-data pin on its result string, so `wx.env.USER_DATA_PATH` consumers keep the `wxfile://usr/...` shape. `isPackageSubtree` also stops treating the root key `''` as a package ancestor via the prefix arms. |
| G12 (round-2, rev-m863-b4yi P2-2) | The G4 non-recursive parent check broke the shim's canonical flow: `mkdirSync(wx.env.USER_DATA_PATH + '/sub')` failed `WX_SHIM_DIR_NOT_FOUND` because `wxfile://usr` is never seeded in `_dirs` (likewise `/usr/sub`, relative `usr/sub`, and custom `userDataPath` roots; base tip OK, wave21 tip regressed). | The configured user-data root and its parent chain are seeded as directories at construction (canonical keys), and `rmdir` re-seeds them if the root chain itself is removed, so the canonical flow succeeds non-recursively under every spelling on both faces. |

Round-2 deltas above; G1–G10 unchanged. Tests: three new cases in
`wx-env-m863-followups.test.mjs` (absolute/scheme/`../` guard refusals +
read-back consistency, mkdir aliases + USER_DATA_PATH root on both faces,
ordinary one-slot sharing). Probe evidence ran from the gitignored
`audit/out/m863-platform-wx/probe-r2.mjs` (pre-fix red on every arm,
post-fix green; not committed, same pattern as `probe.mjs`).

| G13 (round-3, rev-m863-r2 P2-1) | The round-2 root arm split the current-directory key by spelling: `normalizePath('.')` -> `''` (early return) while `normalizePath('..')` -> `'.'` and `'/'`/`'wxfile://'` -> `''`, with `_dirs` seeded `'.'` only — so `statSync('.')`/`accessSync('.')` threw `WX_SHIM_FILE_NOT_FOUND` while `'..'` succeeded (inverted vs base), `writeFileSync('..')` flipped OK->`IS_DIRECTORY`, and `readdirSync('.')` could list a spurious `''` entry. | ONE canonical root key `'.'` in `normalizePath` for every root/empty spelling (`''`, `'.'`, `'..'`, `'/'`, `'wxfile://'`, empty-joined clamp); the comment and the `isPackageSubtree`/`removeDirCore` root arms aligned to `'.'`, and `readdir`'s existing `|| '.'` fold is now a no-op safety net. The root is permanent like the seeded user-data root: `renameEntryCore`/`removeDirCore` refuse to move/remove `'.'` (`WX_SHIM_IS_DIRECTORY`), so no root spelling can be stranded. All root faces agree (`stat`/`access` directory, `write`/`append`/`truncate`/`readFile`/`unlink`/`getFileInfo`/`saveFile`/`copy`-onto/`rename`-onto `IS_DIRECTORY`, `mkdir` `DIR_EXISTS`), `readdirSync('.')` lists only real children (no `''`), and every round-2 package guard stays green. |

Round-3 delta above; G1–G12 unchanged. Tests: one new case in
`wx-env-m863-followups.test.mjs` (`all root spellings share one directory
key`) pinning stat/access agreement for `'.'`/`'..'`/`'/'`/`'wxfile://'`
(sync + async), write refusal as directory, rename/rmdir permanence, and
the `''`-free readdir. Probe (base-vs-tip arms from the review) re-run
green inline before the fix was committed.

| G14 (round-4, rev-m863-1r9l P2-1) | `renameEntryCore` refused the root as a directory SOURCE but not as the DESTINATION: `renameSync('mydir', '.')` succeeded as a merge onto the root, stranding every child on unreachable `'./...'` keys (`readdirSync('.')` listed them, every read/stat/access spelling threw `WX_SHIM_FILE_NOT_FOUND`, source dir gone). Files were already refused onto `'.'`; only the dir-source arm was open. | `newP === '.'` destination refusal (`WX_SHIM_IS_DIRECTORY`, pre-mutation, after the exists-no-op consumed `oldP === newP` ordinary self-renames) in `renameEntryCore`, mirroring the file-onto-directory arm. Source tree and root listing stay intact/readable under every root spelling (`'.'`, `'..'`, `'/'`, `'wxfile://'`); async face names the same code. Self-rename `'.' -> '.'` remains pinned as `WX_SHIM_IS_DIRECTORY` (root guard fires before the no-op arm). |

Round-4 delta above; G1–G13 unchanged. Tests: one new case in
`wx-env-m863-followups.test.mjs` (dir/file rename onto root refuses,
source readable, root listing unchanged, ordinary dir rename unaffected)
plus the pinned `'.' -> '.'` throw in the round-3 case. Probe re-run
green inline before committing.

## Verification (real exit codes from worktree `audit/`)

- Fix-pass delta: `node --test test/platform-wx/wx-env-m863-followups.test.mjs`
  -> 10 pass / 0 fail, exit 0 (7 wave21 tests + 3 fix-pass tests).
- Round-2 delta (this fix): same file -> 13 pass / 0 fail, exit 0
  (+3 rev-m863-b4yi P2-1/P2-2 pins). After a conflict-free manual rebase
  onto `tower-base-20261224` (`5d24c10f`; `tower.rebase` is not exposed in
  this runtime's tower API), the full directed suites were re-run at the
  rebased tip `10f870f8` per AGENTS discipline (pre-rebase numbers are
  void): `node --test test/platform-wx/*.test.mjs` -> 261 pass / 0 fail,
  exit 0; `test/air-platform/*.test.mjs` -> 162 pass / 0 fail, exit 0.
- Directed module suite (the tower instruction's
  `test/platform/*.test.mjs` does not exist at this tip — same finding
  as rev-m832-r1; the module suite is `test/platform-wx/` plus the
  adjacent `test/air-platform/` wasm-loader suite):
  `node --test test/platform-wx/*.test.mjs test/air-platform/*.test.mjs`
  -> 420 pass / 0 fail, exit 0 (417 at the pre-fix-pass tip + 3 new).
- Round-3 delta (this fix): `node --test
  test/platform-wx/wx-env-m863-followups.test.mjs` -> 14 pass / 0 fail,
  exit 0 (+1 rev-m863-r2 root-key pin; wx contract still 44/76).
  `node --test test/platform-wx/*.test.mjs` -> 262 pass / 0 fail, exit 0;
  `node --test test/air-platform/*.test.mjs` -> 162 pass / 0 fail,
  exit 0 (424 total) at pre-rebase tip `552e5b38` + round-3 delta.
  These numbers are void after the rebase onto the current
  `tower-base-20261224` and are re-run at the rebased tip before
  completion (see the completing commit message).
- Round-4 delta (this fix): `node --test
  test/platform-wx/wx-env-m863-followups.test.mjs` -> 15 pass / 0 fail,
  exit 0 (+1 rev-m863-1r9l rename-onto-root pin; `'.' -> '.'` pinned in
  the round-3 case). After a conflict-free manual rebase of all 5 branch
  commits onto the current `tower-base-20261224` (`70c6edd1`;
  `tower.rebase` is not exposed in this runtime's tower API), the
  directed suites were re-run at the rebased tip per AGENTS discipline
  (pre-rebase numbers void): `node --test test/platform-wx/*.test.mjs`
  -> 263 pass / 0 fail, exit 0; `node --test
  test/air-platform/*.test.mjs` -> 170 pass / 0 fail, exit 0 (433 total;
  air-platform grew 162 -> 170 on the new base).
- Full `npm test` not run (directed module evidence only, L1-static;
  same bound as M832/M803).
