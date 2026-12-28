# M866 — Air runtime runtime/scheduler follow-ups (from M765/M747)

Scope (worktree `wt-866` only): `audit/src/air-runtime/runtime.mjs`,
`audit/src/air-runtime/scheduler.mjs`, `audit/test/air-runtime/m866-*.test.mjs`,
`audit/out/m866-runtime-sched/**`. Prior context read: M747 report
(`audit/out/m747-air-runtime/report.md`), M765 segment commits
(`9c24ca12`/`a89b68b6`/`68b392ce`) and `m765-composite-order.test.mjs`,
M797/M826 composite reports (their runtime-side links were explicitly left
to this wave). `render-plan.mjs` untouched (owned by M850/M851). Pure Node
only (no Chrome, no cargo, no wasm).

## Confirmed gaps and dispositions

| # | Area | Gap (pre-fix, probe-reproduced) | Sev | Disposition |
|---|------|---------------|-----|-------------|
| G1 | Legacy composite result (M765 lineage) | Non-segmented path called `compositePresentFn(ctx)` and ignored the return value. A pipeline-style `{ ok: false, error, code }` result rendered as success, while the segmented path already failed the frame on `ok === false`. Probe: frame returned `rendered: true` with a failing composite result. | Medium (composite stage failures invisible on the legacy path) | FIXED: post-draw present checks `ok === false` and throws `result.error` (or a synthesized `Error` carrying `code`), failing the frame fail-closed at phase `composite`. Classic void hooks (undefined) and `{ ok: true }` unchanged. |
| G2 | Scheduler falsy handle | Investigated and **rejected as a non-gap**: probe showed a host returning handle `0` is kept verbatim (`markDirty` stores any non-`undefined` handle) and reaches `cancelFrame` correctly; `undefined` handles are normalised to `null` and never passed to `cancelFrame` (documented behaviour). Regression-pinned anyway (`M866 G2`). | — | No code change; pinned by test. |
| G3 | Scheduler throwing `cancelFrame` | `cancelCurrent()` called `cancelFrame(handle)` unguarded: pending was already cleared, but the throw escaped `stop()`/`takePending()`, so callers (incl. runtime teardown) never completed. Probe: both threw `host cancel failed` after clearing pending. | Low–Medium (teardown wedges on a broken host cancel) | FIXED: `cancelFrame` wrapped in try/catch (best-effort cancellation; pending already cleared). `stop()`/`takePending()` return normally. |
| G4 | Segmented present ordering (M765) | Verified correct and pinned: snapshot → present runs before the trailing subtree segment draws, and a present `{ ok: false }` fails the frame at phase `composite` with no draw after the failed present. Pre-fix probe already passed both orderings. | — | No code change; two ordering pins added. |
| G5 | Runtime `stop()` remount | `stop()` reset animation state and unsubscribed but left `mounted = true` / `root` set, so a second `init()` threw `already initialized` and `getStats().mounted` stayed `true`. | Low (lifecycle) | FIXED: `stop()` fully unmounts (`mounted = false`, `root = null`, clears full/style/layout/render-only dirty state and `dirtyNodes`), so the runtime can be re-initialised cleanly. |

## Verification (pure Node, this worktree `audit/`)

- New tests: `test/air-runtime/m866-runtime-scheduler-gaps.test.mjs` — **10 tests**
  (G1 ×4: failure-with-error, failure-without-error, ok:true, classic void;
  G2 ×1 falsy-handle pin; G3 ×2 throwing-cancel stop/takePending;
  G4 ×2 segmented present ordering + failure skips subtree draw;
  G5 ×1 stop→remount). Pre-fix run: **5 pass / 5 fail** (G1 ×2, G3 ×2, G5 ×1
  fail; G2/G4 pins + G1 success cases pass by design). Post-fix: **10/10 pass**.
- Directed suite: `node --test "test/air-runtime/*.test.mjs"` =
  **403/403 pass, exit 0** (393 baseline at entry in this tree + 10 new).
  `node --test test/smoke.test.mjs` = **6/6 pass, exit 0**.
- Caller regression: `test/air-composite/*.test.mjs` +
  `test/air-web-boot/*.test.mjs` = 566/567 pass, exit 1 — the single failure
  is the pre-existing wall-clock flake
  `m566-r2-review-fixes.test.mjs` P2-2 "timer-only dirty frames … frame
  budget" (also recorded by M826 round-2; reproduced identically with this
  branch's runtime/scheduler changes stashed **[代码实证]** — not attributable
  to M866; that suite does not import the touched code paths' new behaviour).
- Hygiene: `git diff --check` clean on touched files; LF endings; zero
  `node:` imports added to `src/air-runtime/`; no new loops (O(1) checks);
  signatures backward compatible (stricter fail-closed on explicit
  `{ ok: false }` results + additive unmount state). `package.json` untouched.
- No milestone hard-gate claim: pure-Node virtual-clock/count evidence only;
  real WebGL2 pixel behaviour of the composite fail-closed path remains
  【未证实待验】 (no browser launched per mission rules).

## Notes / boundaries

- The worktree also carries unstaged edits to
  `src/air-runtime/render-plan.mjs` (+303/−3) and
  `test/air-runtime/render-plan-pseudo-elements.test.mjs` (+10) that are
  **not part of M866** (render-plan is owned by M850/M851 per the mission
  context). They were left untouched and are excluded from the M866 commit.
- During verification a `git stash push/pop` mutation check over the two
  touched source files dropped the stash without applying; the three fixes
  were re-applied verbatim by edit and re-verified green (403/403) before
  commit. No other files were affected.
