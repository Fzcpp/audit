# M637 air-input remaining gaps after M618

Scope: `audit/src/air-input/**`, `audit/test/air-input/**`,
`audit/out/m637-air-input/**` only. Baseline before this mission:
`node --test test/air-input/*.test.mjs` = 150 pass / 0 fail (Node v24).
Each named area was re-probed live (throwaway Node scripts, since removed);
four localized fixes landed, wheel scaling is additive-only, M618 open
items G1/G2/G4/G7 remain deferred (see bottom). Round 2 (review
fix-then-merge, five P2 items) is detailed at the bottom; directed suite
is now 171 pass / 0 fail.
## Confirmed gaps — fixed (localized, additive)

### Pointer capture — implicit touch capture was missing (medium) — yes
- Probe: touch `pointerdown` on A, then `pointermove`/`pointerup` over B dispatched to B with no capture (`hasPointerCapture` false). Spec (Pointer Events) implicitly captures touch pointers to the down target.
- Fix: `bridge.mjs` `implicitCaptureTarget` + `effectiveCaptureTarget`
  route move/up/cancel for touch presses to the down target when no
  explicit capture is active; `hasPointerCapture` reports implicit
  capture; `stats.implicitCaptures` counts implicit engagements.
  Explicit capture still overrides; up/cancel ends it silently (no
  synthetic got/lost events). Mouse/pen presses are never implicitly
  captured. Mouse hover chain is untouched; touch hover now follows the
  implicit target.

### Touch sequences — batched changedTouches dropped touches (medium) — yes
- Probe: two active touches (31 on A, 32 on B); one `touchend` carrying
  both in `changedTouches` ended only touch 31, leaving 32 stuck active.
- Fix: `bridge.mjs` `readChangedTouches` expands multi-touch
  `touchstart/move/end/cancel` events into per-touch pointer dispatches
  (cap 16 per event); aggregate return is false when any sub-dispatch
  reports prevented. Single-touch events without `changedTouches` keep
  the exact old path.

### Hit test stacking contexts — z-index leaked across contexts (medium) — yes
- Probes: (a) `opacity:0.5` parent with child `z-index:999` beat a
  positioned sibling `z-index:2` (spec: sibling wins — the child is
  isolated by the parent's stacking context); (b) same leak through a
  `translate()` parent; (c) explicit `position:static; z-index:5` beat a
  later positioned sibling (spec: z-index ignored on static non-flex).
- Fix: `hit-test.mjs` `readStyleInfo` now also returns `effectiveZ` and
  `stackingContext` (non-zero effective z, `opacity<1`, non-identity
  `transform`, or `isolation:isolate`); `visit` keys context subtrees
  under the context node (`baseKey`) so descendant z no longer crosses
  context boundaries. Explicit `static` zeroes z-index except flex/grid
  items (`isFlexItem`/`isGridItem` or flex/grid display). Backward
  compat: styles without a `position` field keep legacy z behavior, and
  StyleRecord z ranks unchanged (default STATIC slot never ignored it).
  Trap found during verification: an empty-string `opacity` from the
  air-vnode style stub reads as `Number('')===0`, which briefly turned
  every element into a context; fixed by requiring a non-empty string.

### Keyboard focus traversal — inert/fieldset/radio/tabindex=-1 (medium) — yes
- Probes: `<div inert><button>` still tabbable; `disabled fieldset`
  descendants still tabbable (including the first-`legend` subtree
  exception being absent); a 3-radio group contributed 3 tab stops
  (spec: 1); Tab from a `tabindex="-1"` focused element wrapped to the
  first/last stop instead of the DOM-order neighbour.
- Fix: `focus.mjs` — `inert` (self or ancestor) makes elements
  unfocusable and prunes the subtree from `collectTabOrder`;
  `disabled fieldset` disables form-control descendants except those in
  the first `legend` subtree (checked in `isFocusableElement`,
  `isActivatableElement`, and the tab-order walk); radio groups keep a
  single stop (checked member wins, else first; positive-tabindex
  members are unaffected); `nextTabTarget` derives DOM-order neighbours
  for out-of-list focusable currents using one `buildDomIndex` map
  (O(depth) once, no per-node rescan). Legacy behaviour for
  non-element/detached currents (first/last) is preserved.
## Confirmed — documented, no code change

### Wheel delta scaling (low) — additive helper only
- Probe: `deltaMode:2` (page) and `deltaMode:1` (line) reached handlers
  raw; bridge passed them through unscaled. The bridge dispatch itself
  is spec-correct (raw deltas + mode), so no dispatch change was made.
  Added `normalizeWheelDeltas` in `geometry.mjs` (line ×16, page
  ×viewport, pixel passthrough, invalid → 0) for consumers that need
  logical px. Actual scrolling remains M618 G4 (no scroll model in
  air-vnode: `scrollWidth===clientWidth`), out of scope here.
## Still deferred from M618 (re-verified, unchanged)

- G1 ancestor transform accumulation (high, cross-module air-runtime/
  air-render) — hit vs paint divergence risk; needs joint mission.
- G2 boot wiring of side tables (`air-web-boot`) — out of scope.
- G4 wheel never scrolls — needs layout + scroll model.
- G7 shadow DOM retargeting — no shadow support exists yet.
## Verification

- Directed: `node --test test/air-input/*.test.mjs` = 163 pass / 0 fail,
  exit 0 (150 pre-existing + 13 new in `m637-gaps.test.mjs`; three
  pre-existing expectations updated with inline rationale comments:
  `readStyleInfo` shape in geometry, multi-touch hover under implicit
  capture in pointer, Tab-from-negative-tabindex in state).
- Mutation teeth: disabling implicit capture turns 1 new test red;
  disabling `changedTouches` expansion turns 2 new tests red; both
  restored to green. The empty-opacity trap above was caught red by the
  pre-existing hit-test suite before the fix.
- Hygiene: LF endings on all touched files; zero `node:` imports in
  `src/air-input/`; only scope files touched (4 src, 4 test incl. 1 new).
## Self-review

1. Mission mapped: capture (implicit touch), stacking contexts,
   wheel scaling (helper + documented passthrough), touch sequences
   (batch expansion), focus traversal (inert/fieldset/radio/tabindex=-1)
   each probed, fixed or documented above with file-level evidence.
2. Edge matrix covered: explicit-over-implicit override, mouse never
   implicit, detached down target, multi-touch hover fallback, batch
   cap and single-touch fallback, prevented sub-dispatch aggregation,
   opacity/transform/isolation contexts, identity/none non-contexts,
   explicit-static vs missing-position vs flex-item z, StyleRecord z,
   inert self/ancestor, fieldset legend exception, radio checked/none/
   mixed stops, tabindex=-1 at both ends, invalid wheel inputs.
3. Anti-quadratic: `buildDomIndex` computed once per `nextTabTarget`
   call; changedTouches capped at 16; hit-test stays single-pass
   (existing 1200-node guards green).
4. Backward compat: no signature changes; `readStyleInfo` gains fields
   (geometry test updated); implicit capture only affects touch
   move/up/cancel targeting; explicit capture semantics unchanged.
5. Mutation teeth: two one-line disables each go red (see above).
6. Headers/JSDoc updated in bridge.mjs, hit-test.mjs, focus.mjs,
   geometry.mjs; stale multi-touch/Tab comments in tests updated.
7. Hygiene: scope-only diff, LF, zero `node:` imports, Conventional
   Commit with Refs: M637.

## Round 2 — review fix-then-merge (five P2 items)

### P2-1 Explicit release must not resurrect implicit capture — fixed, pinned
- Spec decision: after `setPointerCapture` + `releasePointerCapture` on a
  touch press, remaining move/up/cancel use bare hit-testing (no fallback
  to the implicit down target) and `hasPointerCapture` is false; the
  next move over B therefore targets B, not A (probe pin below).
- Fix: `bridge.mjs` `state.implicitSuppressed` set. Explicit release
  (including detached/preempted releases via `releaseCaptureInternal`)
  suppresses implicit capture for the rest of that press; releasing a
  purely implicit capture also ends it (silently, no notice).
  `setPointerCapture` clears suppression, so re-capture within the press
  still works; down/up/cancel and teardown clear per-press state.
- Tests: set+B+release → post-release move over B (not A),
  `hasPointerCapture` false, single `lostpointercapture` for B;
  implicit-only release then re-capture within the same press.

### P2-2 Single-entry changedTouches was ignored — fixed, pinned
- Fix: `handleTouch` expands batches of length >= 1 (was > 1); each
  entry's identifier/coords win over top-level fields. Cap 16 and the
  false-if-any-prevented aggregation are unchanged.
- Test: touchend top-level 31 @10 with one entry {32 @210} ends only 32
  (`pointerup:B:32` at x=210); 31 stays active and ends on its plain
  touchend.

### P2-3 First-legend exception disagreed between paths — unified, pinned
- Fix: one shared predicate (`isInsideFieldsetFirstLegend` against the
  disabled fieldset's own first LEGEND child, evaluated per disabled
  fieldset) drives `isFocusableElement`, `isActivatableElement`, and
  the `collectTabOrder` walk. DomIndex now counts every element exactly
  once (buildDomIndex parity): inert/hidden/display:none subtrees are
  pruned from candidacy but still advance the counter.
- Probes pinned: (a) deep in outer disabled fieldset's first legend
  across an inner enabled fieldset → focusable/tab in both paths;
  (b) second-legend button → unfocusable/excluded in both paths;
  inner disabled fieldset inside outer first legend → blocked in both;
  tabindex=-1 neighbours across inert/hidden subtrees stay correct.

### P2-4 Radio positive-tabindex members escaped single-stop — fixed, pinned
- Fix: the single-stop election now runs over merged final order
  (sorted positives then zeros) at entry level; checked wins, else
  first member in final order; positive tabindex only orders that stop.
- Probes pinned: r1+r2(tabindex=3,checked)+r3 → [r2];
  r1(tabindex=2)+r2(checked) → [r2]; both-positive unchecked pair →
  first in order; positive checked stop ordered before a zero tail stop.

### P2-5 Static z-index on real flex/grid items dropped — fixed by parent resolution, pinned
- Fix: `visit` resolves the parent's display (`parentIsFlexGrid` in ctx,
  object and StyleRecord parents) and `resolveEffectiveZ` restores the
  static item's z (forming its context) only when the parent is a
  flex/grid container. Synthetic `isFlexItem`/`isGridItem` flags and the
  own-display rule keep working; single-sample `readStyleInfo` semantics
  are unchanged (no parent context → static still zeroes), so the
  geometry shape pin is untouched.
- Documented, pinned by test: StyleRecord `TRANSFORM_REF` (any non-0 /
  non-0xffffffff) and object-form transforms always form a stacking
  context without identity resolution — the record-path test shows a
  sibling z=2 beating a child z=999 under a ref-bearing parent.

### Round-2 verification
- Directed: `node --test test/air-input/*.test.mjs` = 171 pass / 0 fail,
  exit 0 (163 round-1 + 8 new; m637-gaps alone 21/21). No pre-existing
  expectation was changed in round 2 (the hidden-subtree prune semantics
  that briefly regressed during the domIndex rewrite were restored in
  code, not in tests).
- Mutation teeth (each applied, run red with exit 1, restored):
  implicit-suppression gate (2 tests), touch gate `>=1`→`>1` (1 test),
  first-legend predicate → false (2 tests), positive-radio election
  excluded (1 test), parent-flex resolution disabled (2 tests).
- Hygiene: LF on touched files; zero `node:` imports in src/air-input;
  `git diff --check` clean; scope-only files (bridge/focus/hit-test +
  m637-gaps tests + this report).
