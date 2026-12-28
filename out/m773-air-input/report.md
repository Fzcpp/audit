# M773 air-input follow-ups after M743 hover states

Scope: `audit/src/air-input/**`, `audit/test/air-input/**`, this report.
Baseline before this mission: `node --test test/air-input/*.test.mjs` =
242 pass / 0 fail, exit 0 (M743 tip `d5a17de0`, hover boundary events +
compatMouse/suppressed gating).

M743 closed the missing hover boundary events and the `:focus-visible`
warm-up gap. Live probes against the M743 tip found three concrete
remaining gaps in the hover/boundary bookkeeping; all fixed localized in
`bridge.mjs`, pinned by `test/air-input/m773-gaps.test.mjs` (8 tests).

## Fixed

### G1 — Explicit `mouseup` now reconciles hover at the release point (medium)
- Gap: `handlePointerUp` recomputes hover from the release hit (and syncs
  boundaries), but `handleMouseUp` never touched hover. A
  `mousedown` on b1 followed by `mouseup` directly over b2 (no intervening
  `mousemove`) left `:hover` and the dispatched boundary chain on b1 until
  the next move — the explicit-mouse twin of the pointer path the codebase
  already documents ("pointerup over another element recomputes hover").
- Fix (`bridge.mjs handleMouseUp`): after the press record is deleted,
  mirror pointerup — `mouseHoverChain` from the release hit,
  `applyEffectiveHover()`, `syncHoverBoundary({channel:'mouse', ...})`,
  then `recomputeActiveChain()` and the click plan (unchanged). Ordering
  mirrors pointerup handler order (`mouseup` → boundaries →
  `mouseup`-compat n/a → click); during a touch hijack
  `applyEffectiveHover` still shows the touch chain and the boundary sync
  stays silent (restore lands on touchup, see G2/G1-during-touch test).
- Tests: G1 (cross-element mouseup), G1-off (mouseup over empty space
  clears with leaves), G1-during-touch.

### G2 — Touch-hijack restore diffs against the touch chain (medium)
- Gap: while a touch is down, the visible `:hover` chain is the touch
  chain and `syncHoverBoundary` closes the mouse boundary chain out with
  leaves (against null) without remembering the touch chain. On touchup
  the mouse chain was restored by diffing from an empty previous chain,
  so (a) no leaves were dispatched and `relatedTarget` was null even
  though the visible target changed b2→b1, and (b) when touch and mouse
  were over the *same* element the restore dispatched nothing at all
  (same-target early return), leaving mouse observers permanently
  "outside" an element that `:hover` showed as hovered.
- Fix (`bridge.mjs syncHoverBoundary` + `touchHoverChain`): while a touch
  hijack is active, remember the visible chain in `touchHoverChain`.
  When the hijack ends and the boundary chain is empty, diff the restore
  against that remembered chain — leaves/relatedTarget now name the touch
  target when it differs from the restored mouse target. When the
  restored target equals the touch target, diff from an empty previous
  chain instead (observers already received leaves at touchdown; enters
  must re-fire against null). Restoring to an empty chain dispatches
  nothing (the touch chain was never announced). The remembered chain is
  cleared on every non-hijack sync and in `clearTransient`.
- Touch itself still dispatches no boundary events; the touchdown
  close-out and the touchup restore are both synthesized on the
  mouse/pointer boundary channels with the touchup event's info.
- Tests: G2 (different-target restore, relatedTarget = touch target),
  G2-same (same-target re-enter), G2-touch-only (pins zero boundary
  events for a touch-only session), G2-nested (shared ancestors stay;
  leaves walk b2→ov bottom-up).

### G3 — Disconnect during a touch hijack: no duplicate leaves, fresh reconnect (low)
- Gap (consequence of G2 bookkeeping): the remembered hijack chain must
  not survive `disconnect`/`dispose`; `clearTransient` now clears
  `touchHoverChain` alongside the other transient state. Leaves were
  already sent at touchdown, so disconnect dispatches nothing, and a
  reconnected move enters fresh with null relatedTarget.
- Tests: G3.

## Verified correct — pinned, no code change

- Touch-only sessions dispatch zero boundary events end-to-end
  (G2-touch-only above; extends M743 H6).
- Pointer `pointerup` capture-release ordering (pointerup →
  lostpointercapture → leaves/enters) was probed and already matches the
  documented order; no change.
- `pointerleave`/`mouseout` `preventDefault` is inert (cancelable=false)
  and does not block hover recomputation; already correct.
- The air-vnode `matches(':focus-visible')` activeElement fallback for a
  pointer-focused button (bridge correctly leaves no ring pseudo) is
  documented in M743 F1 and lives in `air-vnode/query.mjs` — outside
  M773 scope, left as noted follow-up rather than patched here.

## Verification

- Directed: `node --test test/air-input/*.test.mjs` = 250 pass / 0 fail,
  exit 0 (242 baseline + 8 new `m773-gaps` tests).
  `test/smoke.test.mjs` 6/6 exit 0.
- Mutation teeth (spot-checked): neutering the touch-chain remember
  turned G2/G2-same/G2-nested red (5 pass / 3 fail on `m773-gaps`);
  neutering the mouseup hover reconcile turned G1/G1-off red; restored,
  final suite green (250/250, m773 8/8).
- Perf/compat: restore diff is O(chain) like every other boundary sync;
  the remembered chain is one array assignment per hijacked sync; no new
  tree walks, no signature changes. `mouseup` hover reconcile is a single
  hit-chain rebuild on the explicit channel only.
- Hygiene: LF endings, zero `node:` imports in src (hygiene suite
  green), `git diff --stat` limited to `audit/src/air-input/bridge.mjs`
  (+42/−3) plus the new test file and this report (under
  `audit/out/m773-air-input/`, gitignored like prior mission reports).

## Self-review

1. Mission mapped: "Read M743 report/tests; fix concrete remaining
   in-scope air-input gaps with focused tests" — G1 explicit-mouseup
   hover parity, G2 touch-hijack boundary restore, G3 lifecycle during
   hijack; focus-visible matches fallback explicitly left to air-vnode
   scope (documented, not silently dropped).
2. Edge matrix: cross-element/empty/same-target mouseup; touch hijack
   different/same/nested/restore-to-empty; touch-only session; explicit
   mouseup during hijack; disconnect+reconnect during hijack.
3. Anti-quadratic: no added tree walks (chain arrays only).
4. Backward compat: pre-M773 event streams are unchanged except the two
   gap closures (mouseup now moves hover like pointerup; touchup restore
   now emits the missing leaves/enters). Existing 242 tests untouched
   and green.
5. Mutation teeth: both fixes went red under targeted mutation.
6. Header/JSDoc: bridge hover section updated (M773 notes on explicit
  mouseup reconcile and touch-hijack restore); `syncHoverBoundary`
   comment updated.
7. Hygiene: scope-only diff; Conventional Commit with Refs: M773.
