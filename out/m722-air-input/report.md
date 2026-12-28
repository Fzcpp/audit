# M722 air-input remaining follow-ups from M698/M687

Scope: `audit/src/air-input/**`, `audit/test/air-input/**`, this report.
Baseline before this mission: `node --test test/air-input/*.test.mjs` =
217 pass / 0 fail, exit 0 (M698 tip `bdebbe84`).

M698 closed the modality latch (M687 G1). Remaining documented boundary in
`bridge.mjs` header was: bridge-external programmatic `node.focus()/blur()`
emit only non-bubbling `focus`/`blur` with `relatedTarget === undefined`,
bridge never synthesizes `focusin`/`focusout` pairs for them. Live probes
(`out/m722-air-input/probe*.mjs`, gitignored, not committed) re-tested that
boundary plus adjacent keyboard/summary edges; three localized defects
fixed, two pinned as correct, one residual documented.

## Fixed (localized, additive)

### FD-1 — External focus()/blur() now synthesize bubbling pairs (medium)
- Gap: air-vnode `focus()`/`blur()` dispatch only non-bubbling bodies with
  undefined `relatedTarget`; delegated `focusin`/`focusout` listeners (the
  documented P0 `mouseenter`/`focus` delegation pattern) never fired for
  programmatic focus changes, and switches produced no blur on the previous
  owner at all.
- Fix (`bridge.mjs`): the always-on doc-capture observer now tracks
  `lastExternalFocusOwner` and, in the capture phase before the body reaches
  its target, stamps `relatedTarget` (blur→current `activeElement`
  excluding body/null; focus→previous owner, null when previous is body or
  no change). On an owned external switch it first dispatches the previous
  owner's non-bubbling `blur` + bubbling `focusout`
  (`dispatchExternalBlurBody`/`dispatchExternalFocusPair`, depth-guarded at
  8 like bridge-driven pairs), then lets the target `focus`/`focusin` pair
  complete after dispatch. Owned `blur()` gets its `focusout` pair.
  Repeat `focus()` on the already-focused element and `blur()` on a
  non-owner emit only their bodies (no pair), matching the bridge-driven
  same-element rule. Bridge-driven dispatches (`syntheticFocusPairDepth>0`)
  only sync the tracker; `focusElement`/`blurActiveElement` sync it after
  completion so later external calls reconcile against the real owner.
  Stats: external completions increment `focusChanges`/`blurChanges` like
  bridge-driven ones. Tests: `m581-gaps` M722 x1 (5 sub-cases) + updated M581
  boundary expectations, `m722-gaps` E1/E2/E3.
- Residual (documented, not fixed): an ancestor capture listener registered
  after bridge creation that calls `stopPropagation()` runs *after* the doc
  observer (same-node registration order), so the synthesized pair is
  already dispatched while the body is swallowed — a dangling pair, unlike
  browsers where body and pair share one focusing-steps dispatch. Pinned in
  `m581-gaps`. Nested re-entrant `focus()` inside a `blur` handler also
  resolves its body `relatedTarget` to null (outer owner sync reads the
  post-dispatch owner); pinned in E1.

### FD-2 — Space activates on keyup; Enter/Space division of labor (medium)
- Gap: bridge synthesized the keyboard click on **keydown** for both Enter
  and Space on every activatable element. Browsers: Space activates
  button/role=button/checkbox/radio on **keyup** (keydown only arms the
  press), Enter activates links/buttons/summary on keydown and never
  toggles checkbox/radio; Space never activates links. Scripts observing
  keydown saw clicks a phase early, checkboxes toggled on keydown, and
  links \"clicked\" by Space.
- Fix (`bridge.mjs handleKey`): Space keydown (non-repeat, unprevented,
  activatable-for-Space) arms `spacePressPending`; Space keyup (non-repeat,
  unprevented, focus unmoved, still activatable) synthesizes the click.
  Keydown/keyup `preventDefault`, focus drift, and repeat keydowns suppress
  or deduplicate correctly. Enter keeps keydown activation via
  `isActivatableForKey(el, false)` (excludes checkbox/radio); Space uses
  `isActivatableForKey(el, true)` (button/summary/role=button/checkbox/
  radio, excludes links). Existing keydown modality promotion (M687/M698)
  unchanged. Tests: `m722-gaps` K1/K2/K3; updated `state` Enter/Space test,
  `m671-gaps` RK-2, `m687-gaps` FV-B to the keyup timing.

### FD-3 — summary activation toggles parent details `open` (low-medium)
- Gap: clicking a summary dispatched `click` but never toggled the parent
  `details` `open` attribute (air-vnode has no `open` reflection), so
  disclosure widgets stayed shut under the pointer/keyboard bridge.
- Fix (`bridge.mjs dispatchClickWithDefaultAction`): after an unprevented
  click whose target is the `details` parent's **first** element-child
  summary (newly exported `firstSummaryChildOf` from `focus.mjs`, same
  predicate as the focusability rule), toggle the parent's `open`
  attribute (`''` ↔ removed), in the same atomic segment as checkbox
  pre-toggle. `preventDefault` rolls into the existing canceled-activation
  return (no toggle); second/orphan summaries dispatch `click` without
  toggling. Tests: `m722-gaps` D1/D2/D3 (pointer + Enter/Space keyboard).

## Verified correct — pinned, no code change

- Tab keydown `preventDefault` blocks the Tab move (`m722-gaps` P1;
  probe F). Enter/Space `preventDefault` suppression and repeat-keydown
  non-activation were already pinned in `state.test.mjs` and still hold.

## Verification

- Directed: `node --test test/air-input/*.test.mjs` = 228 pass / 0 fail,
  exit 0 (217 baseline + 11 new: `m722-gaps` E1–E3/K1–K3/D1–D3/P1 x10 +
  `m581-gaps` M722 x1; three pre-existing Space-timing assertions migrated
  to keyup, M581 external-boundary expectations superseded by FD-1).
  `test/smoke.test.mjs` 6/6 exit 0.
- Mutation teeth (spot-checked during development): disabling the FD-1
  pair dispatch, the FD-2 keyup gate, or the FD-3 toggle each turned its
  focused test red; restored, final suite green (228/228).
- Perf/compat: external-pair synthesis is O(1) stamps + at most one extra
  dispatch per external focus change; Space pending is a single slot;
  summary toggle is a direct-children scan of the parent (bounded by
  `firstSummaryChildOf`). No signature changes; `firstSummaryChildOf`
  addition to the `focus.mjs` export surface is additive (re-exported via
  `index.mjs` star export).
- Hygiene: LF endings, zero `node:` imports in src (hygiene suite green),
  only scope files touched (plus this report under `out/m722-air-input/`).

## Self-review

1. Mission mapped: M698/M687 leftovers — external focus pairs (FD-1, the
   `bridge.mjs` documented boundary), keyboard activation details (FD-2),
   summary/details activation (FD-3), Tab-preventDefault pinned (P1).
2. Edge matrix: fresh/owned/stray/repeat external calls, chained switches,
   re-entrant focus in blur handler, detached previous owner, pair
   `preventDefault` inertness, ancestor-capture residual; Space
   down/up/prevented/drifted/repeated; Enter on checkbox/radio/link/button;
   summary first/second/orphan/prevented/keyboard.
3. Anti-quadratic: no added tree walks (parent-children scan only).
4. Backward compat: bridge-driven focus/tab/keyboard paths unchanged except
   Space click timing (deliberate browser alignment; tests migrated) and
   stats now counting external pair completions.
5. Mutation teeth: FD-1/FD-2/FD-3 disables each went red during development.
6. Header/JSDoc: bridge focus + keyboard sections updated (M722 notes);
   `focus.mjs` export note added.
7. Hygiene: scope-only diff; Conventional Commit with Refs: M722.
