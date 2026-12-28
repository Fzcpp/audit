# M687 air-input remaining gaps from M671 report

Scope: `audit/src/air-input/**`, `audit/test/air-input/**`, this report.
M671 shipped in `f25fb0c0` (tests `m671-gaps.test.mjs`, no standalone report)
on top of M662 (`out/m662-air-input/report.md`). Baseline before this mission:
`node --test test/air-input/*.test.mjs` = 195 pass / 0 fail, exit 0.
Live probe (`out/m687-air-input/probe.mjs`, gitignored, not committed) re-tested
all four named areas plus adjacent edges; four localized defects fixed, the
rest pinned as correct or deferred with evidence.

## Fixed (localized, additive)

### FD-1 — Pointer re-press kept a stale keyboard focus ring (medium)
- Gap: `focus.mjs`/`bridge.mjs focusElement` early-returned when the target
  was already `activeElement`, only ever *promoting* on keyboard modality.
  Tab-focus a button, then pointer-press it: `:focus-visible` stayed set,
  contradicting the modality model (pointer focus on a button shows no ring).
- Fix: `bridge.mjs:1258 focusElement` same-element path now reconciles the
  ring against the *current* channel modality in both directions (M687
  pointer demotion, M671 keyboard promotion preserved); focus events are
  not re-dispatched. Text-like controls keep the ring under pointer modality.
- In-scope: yes. Tests: `m687-gaps` FV-A (demotion, text-like keep, no
  duplicate `focus` event, Tab restore).

### FD-2 — Activation keys never promoted keyboard modality (low-medium)
- Gap: `bridge.mjs:2422 handleKey` promoted modality only in the fall-through
  branch; the `isActivationKey` branch (Enter/Space) consumed Space/Enter on a
  pointer-focused button without ever showing `:focus-visible`, unlike
  browsers and unlike plain keys like `a` (M671 FV-3).
- Fix: activation branch calls `promoteKeyboardModality(active)` before the
  synthetic click, for activatable and non-activatable focusables alike.
- In-scope: yes. Tests: `m687-gaps` FV-B x2 (Space+button click still fires,
  Enter on plain tabindex div promotes, no click).

### FD-3 — StyleRecord per-axis overflow missed computed-value conversion (low)
- Gap: string overflow (`"clip auto"`, `overflow-y:auto`) already converted
  per CSS Overflow 3, but StyleRecord slots are read per-axis in
  `bridge.mjs:1120 overflowAxesOf`, so `x=auto, y=visible` never scrolled y
  (probe: scrollTop 0, expected 80). Same for `clip` on one axis.
- Fix: apply the Overflow-3 conversion (visible→auto, clip→hidden when the
  other axis is neither) to enum-derived kinds too; both-visible stays put.
- In-scope: yes. Tests: `m687-gaps` SV-E x2 (visible→auto, clip→hidden,
  both-visible no-op).

### FD-4 — Label-forwarded click lost trigger coordinates (low)
- Gap: `bridge.mjs:1545` label activation forwarded a synthetic click at
  hardcoded `(0,0)` with no `pointerId`, while the original click carried the
  real press position; handlers reading `e.x/e.y` on the control saw 0,0.
- Fix: forwarded click mirrors the triggering click's `x/y/pointerId/
  pointerType`; keyboard-triggered forwards keep 0/0 (no pointer fields).
- In-scope: yes. Tests: `m687-gaps` LB-G exact `[10,12,t,1,false]` tuple.

## Verified correct — pinned, no code change

- Radio arrows: Ctrl/Alt/Meta+Arrow do not move selection; Arrow keyup never
  navigates; plain arrows wrap/skip disabled (M671 RK-1). Pinned in
  `m687-gaps` RK-pin. Probe C.
- Radio checkedness: Space/click on an already-checked radio still fires
  input/change (M671 RK-2 behavior, retained); a `change` listener that
  unchecks its own radio is not overridden by the bridge (listener wins,
  focus stays on the navigated member). Probe D — documented, no fix.
- Label/legend: nested label inside label activates via the nearest label;
  label in a span inside the first legend activates; label in the *second*
  legend of a disabled fieldset does not (`isDisabledForInteraction` true);
  `for=` to a non-labelable element yields no control and no wrapped
  fallback. Probes H/I/J/K; pinned LB-pin x2.

## Deferred — NOT fixed (evidence, needs follow-up scope)

### G1 — Global modality latch (low) — no
Modality is still "last bridge focus channel" plus same-element/keydown
reconciliation (FD-1/FD-2). A true document-level latch (any keydown shows
rings, any mousedown hides them, including external `focus()`) needs host
wiring (BrowserHost key/pointer streams) outside this scope. External
programmatic `focus()` still never synthesizes `:focus-visible` (M662 G2).

### G2 — Viewport-level scrollIntoView (low) — no
`scrollIntoViewForFocus` scrolls scrollable ancestors and honors an
element `scrollIntoView` hook, but has no writable document/viewport scroll
model in air-vnode, so page-level scrolling remains a no-op (M662 FD-6 note,
unchanged). Needs an air-vnode/host scroll model.

## Verification

- Directed: `node --test test/air-input/*.test.mjs` = 204 pass / 0 fail,
  exit 0 (195 baseline + 9 new `m687-gaps`). Probe re-run clean after fixes
  (A/B demotion+promotion, E conversion, G coordinates all flipped).
- Mutation teeth: disabling FD-1 reconcile, FD-2 promotion call, FD-3
  conversion block, or FD-4 coordinate forwarding each turns its m687 test
  red (exit 1); restored, final suite green.
- Perf/compat: same-element reconcile is O(1) pseudo sync; overflow
  conversion is 4 comparisons per ancestor read; no new tree walks, no
  signature changes, keyboard forwards unchanged.
- Hygiene: LF endings, zero `node:` imports in src (hygiene suite green),
  only scope files touched.

## Self-review

1. Mission mapped: focus-visible (FD-1/FD-2/G1), scrollIntoView (FD-3/G2),
   radio arrows (RK-pin + probe D), label/legend (FD-4/LB-pin) — each with
   file:line evidence above.
2. Edge matrix: Tab→pointer re-press, text-like re-press, Space/Enter
   promotion, activatable vs plain, StyleRecord visible/clip conversion,
   both-visible, forwarded coords, modified/keyup arrows, legend nesting,
   for= non-labelable.
3. Anti-quadratic: no added walks; per-ancestor O(1) overflow check.
4. Backward compat: no API/signature changes; keyboard label forwards and
   both-visible containers unchanged.
5. Mutation teeth: four one-line/multi-line disables each go red (above).
6. Header/JSDoc: bridge focus-ring header updated (M687 note).
7. Hygiene: scope-only diff; Conventional Commit with Refs: M687.
