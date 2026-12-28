# M683 — air-web-boot followups after M669 (shared-GL overlay / present)

Scope only: `audit/src/air-web-boot/**`, `audit/test/air-web-boot/**`,
`audit/out/m683-air-web-boot/**`. Pure Node 20 (no Chrome/cargo/npm install).
Labels: 【代码实证】 read in source + reproduced in Node; 【推断】 code-read only.
Line refs are this worktree tip (`4942ef20`, post-M680 merge `e1ceb014`
+ post-M669 merge `87556e5f`). Baseline (HEAD, before fix):
`node --test test/air-web-boot/*.test.mjs` = 206 pass / 8 fail, exit 1.

## Headline [T]: M669 gate is defeated by a leftover pre-gate drain (M680 merge)

M669 (`bdcbcefe`) moved the game-rAF drain behind the media gate so a gated
`webgl2-3d` tick cannot clear the shared default framebuffer with no overlay
redraw (boxhead menu missing, M654 tol24 0.4565). M680 (`e1ceb014`, branched
before M669 landed) re-added an early drain for its D3 dispose-in-rAF guard
(`git show e1ceb014` hunk: `drain = gameFrameQueue.drain(ts)` at try entry,
before `syncLiveDocument()`/`refreshMediaResources()`). The serialized merge
kept BOTH drains. Current `render()` (`boot.mjs:2803` and `:2846`) therefore:

1. drains + invokes held callbacks at `:2803` (before the gate at `:2811`),
2. resets `drain = {invoked:0}` at `:2817` on the gated path, masking (1),
3. drains again at `:2846` on presented ticks — but the queue was already
   emptied by (1), so a self-re-registering callback fires TWICE per tick
   (once pre-gate, once the re-registered entry at `:2846`).

Reproduced: synthesized events show `tick1@16,tick2@16` before one assembly
frame and `tick3@32,tick4@32` before the next; all 8 baseline failures are
this symptom (`m669-*:4`, `pipeline:2`, `fix-regressions P1-1/P1-2:2`).
【代码实证】 Severity high (reopens M669 root cause + doubles game cadence).
Fixable in scope: YES — delete the `:2803` drain, keep the `:2804-2808`
disposed check as `if (disposed) return aborted(drainInvoked=0)`, keep the
post-gate drain at `:2846`. D3 dispose-in-callback stays covered: dispose
during the post-gate drain is caught at `:2850` (and `:2896`/catch).

## Confirmed gaps & disposition

| ID | Gap | Evidence (file:line) | Sev | Fix in scope |
|----|-----|----------------------|-----|--------------|
| R1 | Duplicate pre-gate drain defeats M669 + double-invokes rAF (above) | `boot.mjs:2803,2817,2846`; `git show e1ceb014/bdcbcefe` | high | **Yes** (remove `:2803`; disposed pre-gate check kept) |
| R2 | `body::before` paints BELOW the presented canvas: `present-split.mjs:58` excludes ALL root pseudos from the prefix, so `::before` (origin's first child, below `<canvas>`) lands in the suffix above the game texture. Conservative but wrong for `::before`; correct only for `::after`. | `present-split.mjs:47-61`; `render-plan.mjs:299-302` (`::before` first child, `::after` last) | low | **Yes, small**: prefix admits `pseudo === '::before'` root items, still stops at `::after`/others. Edge matrix: before-only, after-only, before+after, pseudo-first (prefix 0 → present-first, unchanged). |
| R3 | Present timestamp inconsistency: `presentGameCanvas` renderer branch (`boot.mjs:2540`) omits `timestamp` while drawFn branch (`:2528`) passes `extra.timestamp` verbatim (null if absent); `buildPresentContext:2436` passes through. M680 P1 fixed the in-frame path only. | `boot.mjs:2421-2440,2509-2549` | low | **Yes**: fallback `extra.timestamp ?? lastRenderTimestamp ?? nowMs()` in both branches; builtIn path already gets ctx.timestamp. |
| R4 | Media gate has NO timeout: a never-settling fetch/decode (`images.mjs:318-357` increments `pending`, decrements only on settle) or never-settling SVG ensure (`boot.mjs:1527-1542`) gates every frame forever (`boot.mjs:2811`); no age/count bound, no diagnostics age field. Queued rAF starves; `mediaGatedFrames` grows unbounded. | `boot.mjs:2067-2072,2811-2835`; `images.mjs:311-358` | medium | **No-code here**: a timeout policy (budget ms vs gated-frame count, fail-open vs fail-closed, per-image vs whole-gate) is a product/behavior decision affecting loader+svg+assembly gates together; needs its own mission. Diagnostics-only age counter is possible but would be half a policy. |
| R5 | Diagnostics clarity: gated result (`boot.mjs:2821-2833`) carries `media` snapshot but no `pendingGameCallbacks` (queue depth), so a held rAF chain is invisible without `frameQueue.getStats()`; `getDiagnostics().frames` (`:3873-3886`) has no `mediaGatedFrames` (only inside `imageResources.gatedFrames:2127`). | `boot.mjs:2821-2833,3873-3886,2127` | low | **Yes, additive**: add `pendingGameCallbacks` to gated result + `mediaGatedFrames` to `frames.*`. Purely additive fields; no signature change. |
| R6 | `refreshLayoutForResize` (`boot.mjs:2600-2613`) increments `presentSuspended` around `handle.renderFrame` but does NOT set the `rendering` reentry guard: a resize fired from inside a present hook (or rAF) nests a second `beginFrame/drawPlan` inside the outer frame — the exact D3 corruption M680 fixed for `render()`. | `boot.mjs:633,2588-2614,2777-2794` | medium | **Follow-up scope**: guard needs a skip-vs-queue decision (layout now vs next frame) + resize coalescing; not a one-line additive change without behavior risk. Documented, no code. |

## Reviewed, deliberately unchanged

- Present-split `prefix === total` (canvas2d root-only plan) and
  `prefix === 0 → present-first` (`present-split.mjs:71-83`): pinned by
  M558/M609/M680 tests; unchanged except R2 prefix-membership.
- SVG ensure rejection path (`boot.mjs:1533-1540`): non-`error`-status entries
  land in `svgEnsureRejected` and stop gating; `error`-status entries clear
  `svgEnsurePromises` too (`:1534`), so the gate cannot wedge on SVG reject —
  only on never-settling promises (R4). No change.
- `createFrameQueue.drain` dispose-mid-drain (M680 Q1) and clock pinning
  (M680 C1/C2): retained; R1 fix does not touch `platform.mjs`.
- Anti-quadratic: R1/R2/R3/R5 are O(1) per tick / O(prefix) already-bounded;
  no new walks. `present-split` prefix scan already stops at first non-root.

## Phase 2 fix applied (in scope, signatures unchanged)

- `boot.mjs` R1: removed pre-gate drain at `:2803`; pre-gate `disposed`
  check now reports `drainedCallbacks: 0` (nothing ran yet). Post-gate
  drain `:2846` is the single drain; D3 checks at `:2850/:2896` retained.
- `boot.mjs` R3: `presentGameCanvas` drawFn + renderer branches resolve
  `timestamp = extra.timestamp (finite) ?? lastRenderTimestamp ?? nowMs()`;
  renderer branch now passes it (was omitted).
- `boot.mjs` R5: gated result gains `pendingGameCallbacks`;
  `getDiagnostics().frames.mediaGatedFrames` mirrors the snapshot field.
- `present-split.mjs` R2: `rootBackgroundPrefixCount` admits root items
  whose `pseudo` is null/undefined or `'::before'`; stops at `'::after'`
  or any other pseudo. Header JSDoc updated to match.

## Verification [T]

- Baseline (HEAD `4942ef20`): 206 pass / 8 fail, exit 1 (214 tests; all 8
  failures are the R1 double-drain symptom).
- New tests `test/air-web-boot/m683-followups.test.mjs`: 5/5 pass, exit 0
  (R1 gate-hold + single drain + dispose-in-rAF, R2 unit + boot-level
  before/after order, R3 timestamp fallback on both branches, R5 fields).
- Post-fix `node --test test/air-web-boot/*.test.mjs`: 219/219 pass,
  fail 0, exit 0. Only test edits beyond the new file: M680 P2 `::before`
  assertion superseded by R2 (0 → 2), pipeline `frames` deep-equal gains
  `mediaGatedFrames: 0` for the additive R5 field.
- `node --test test/smoke.test.mjs`: 6/6 pass, exit 0.
- Mutation teeth [T] (each reverted in isolation → focused tests red,
  restored → green): R1 pre-gate drain restored (fail 1, exit 1);
  R2 `::before` excluded again (fail 3 across m683+m680, exit 1);
  R3 both branches back to `extra.timestamp` (fail 1, exit 1);
  R5 `pendingGameCallbacks` hardcoded (fail 1, exit 1).
- One wall-clock flake observed during verification (`m566 r2 P2-2` frame
  budget, 34.25ms > 25ms under load): isolated reruns 9/9 x3 and full-suite
  rerun 219/219 exit 0 — pre-existing host-load sensitivity, not this diff
  (no per-frame work added; R1 removes one drain call).
- Hygiene [T]: LF-only in all touched files; zero `node:` imports in
  `src/air-web-boot/*.mjs` (grep); `git diff --check` clean; scope-only
  pathspec commit.

## Follow-ups (out of scope, for Chief to schedule)

- R4 media-gate timeout policy (budget + fail-open semantics + per-source
  age in diagnostics) — needs loader/SVG/assembly gate coordination.
- R6 resize-during-frame reentry guard + resize coalescing decision.
- Real-Chrome re-run of M654 boxhead shape post-R1 (slot/lock discipline,
  pure-Node missions cannot cover it) — M669 report gap, still open.
- `windowValid=false`, `perfClaim=false` throughout; no perf claim made.
