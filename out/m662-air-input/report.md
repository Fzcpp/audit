# M662 air-input post-M637 pointer/keyboard edge gaps

Scope: `audit/src/air-input/**` only. Baseline `node --test test/air-input/*.test.mjs`
= 171 pass / 0 fail (Node 20). Research re-probed all four named areas live
(`out/m662-air-input/probe.mjs`, throwaway, not committed); six localized fixes
landed, three items stay deferred with evidence below.

## Fixed (localized, additive)

### FD-1 — Hidden ancestor blocks focus at node level (low-medium)
- Gap: `isFocusableElement` checked only the node's own `hidden` attr, so a
  button under `<div hidden>` reported focusable while `collectTabOrder`
  (subtree prune) excluded it — predicate/collect disagreement.
- Fix: `focus.mjs isInsideHidden` (ancestor walk, guarded) used by
  `isFocusableElement`/`isActivatableElement`. Probe A now false/[ok].
- In-scope: yes. Tests: m662-gaps FD-1 x2.

### FD-2 — `input[type=hidden][tabindex]` barred (low)
- Gap: `tabindex` branch admitted type=hidden inputs into focus + tab order.
- Fix: `focus.mjs` early-bar in `isFocusableElement`/`tabIndexOf`
  (`tabIndexOf` now always -1) and a `barred` gate in `collectTabOrder`.
- In-scope: yes. Tests: m662-gaps FD-2.

### FD-3 — `disabled` only for disableable elements (low)
- Gap: `div[disabled][tabindex="0"]` was unfocusable; browsers ignore
  `disabled` off form controls (air-vnode DISABLEABLE_TAGS agrees).
- Fix: `focus.mjs isDisableableElement` (button/input/select/textarea/
  optgroup/option/fieldset) gates `isDisabledElement`. Fieldset-descendant
  semantics unchanged (only form controls barred there, as before).
- In-scope: yes. Tests: m662-gaps FD-3.

### FD-4 — Radio groups are form-scoped (low)
- Gap: same-`name` radios across different `<form>`s collapsed to one stop.
- Fix: `focus.mjs radioGroupKey` = (owner-id, name); owner resolved via
  explicit `el.form` (nodeType-1 only), else `form=` attr id lookup, else
  ancestor form, else document group (null, legacy). Owner ids via WeakMap
  (string keys — object keys never matched, caught by test). air-vnode has
  no `form` relation (probe: `i.form === undefined`), hence the ancestor/
  attr approximation; no-owner radios keep legacy single-group behavior.
- In-scope: yes. Tests: m662-gaps FD-4 (cross-form, in-form, form= attr).

### FD-5 — Only first `summary` in `details` is focusable (low)
- Gap: every `summary` child entered tab order; spec allows only the first.
- Fix: `focus.mjs isFocusableSummary` — details-children beyond the first
  are barred in natural-focus/tabIndexOf/predicates/collect; orphan
  summaries (non-details parent) keep legacy focusable behavior.
- In-scope: yes. Tests: m662-gaps FD-5.

### FD-6 — Focus-ring pseudos + scroll-into-view on bridge focus (medium)
- Gap: bridge set only `:focus`; `:focus-visible`/`:focus-within` never
  synced (query-side `:focus-visible` fell back to activeElement, so
  `:focus-visible` matched pointer-focused buttons — wrong ring semantics),
  and Tab focus never scrolled anything into view; `scrollIntoView` does
  not exist on air-vnode nodes (probe G: undefined).
- Fix: `bridge.mjs` — modality-aware `shouldShowFocusVisible` (Tab=keyboard
  shows; pointer hides except text-like input/textarea/select/contenteditable),
  `:focus-within` ancestor-chain sync, same setPseudoState channel + same
  observer reconcile as `:focus` (blur/dispose clear all), and
  `scrollIntoViewForFocus`: nearest scrollable ancestor (overflow
  auto/scroll/hidden via style enum/string; content extent derived from
  layout rects only — air-vnode scrollWidth≡clientWidth, nothing forged),
  minimal scroll clamped to [0,max], node's own `scrollIntoView` hook used
  when a host provides one, `options.preventScroll:true` opts out.
  Viewport-level scroll skipped (no writable doc scroll model in air-vnode).
- In-scope: yes (consumer side). Tests: m662-gaps FD-6 x3 (modality, text-like
  + blur clear, minimal-scroll numbers, preventScroll).

## Confirmed gaps — NOT fixed (evidence)

### G1 — Pointer capture on detached node stays "held" until next input (info) — no
Probe H + existing test (`pointer.test.mjs` detach case, green): after the
capture node is removed, `hasPointerCapture` still reports true; the next
pointer event lazily releases (lostpointercapture on doc, then bare hit).
This matches the documented lazy model and the locked test; eager release
would need a mutation hook in air-vnode (out of scope).

### G2 — External `node.focus()` ring semantics (low, documented) — no
`nodes.mjs:1600 focus()` sets only `activeElement` + non-bubbling focus.
Bridge observer reconciles `:focus` (existing) and clears stale rings, but
never synthesizes `:focus-visible`/`:focus-within` for external focus —
modalities are unknowable there. Follow-up needs air-vnode focus plumbing.

### G3 — Global modality model (low) — no
Bridge modality = last bridge-driven focus channel (Tab vs press). A full
keyboard/pointer modality latch (e.g. keydown then mouse focus) is a
follow-up if host wiring (BrowserHost key/pointer streams) lands.

## Verification

- Directed: `node --test test/air-input/*.test.mjs` = 179 pass / 0 fail, exit 0
  (171 baseline + 8 new m662-gaps). Probe re-run clean after fixes.
- Mutation teeth: disabling each of FD-1/FD-2/FD-4/FD-6-visible/FD-6-scroll
  turns its m662 test red (exit 1, 7 pass/1 fail each); restored.
- Perf: ancestor walks are guard-capped linear; radio owner resolution is
  per-member with WeakMap ids (no rescans); scroll extent reads direct
  children only. No quadratic paths added.
- Hygiene: LF endings, zero `node:` imports in src (hygiene suite green).

## Self-review

1. Mission mapped: scroll-into-view (FD-6), focus ring (FD-6), tab-order
   disabled/hidden edges (FD-1..FD-5), pointer capture edges (G1 verified
   correct-as-documented) — each with file:line evidence above.
2. Edge matrix: hidden grandparent, type=hidden ±tabindex, div/input/select
   disabled, cross-form/in-form/form= radios, second/orphan summary, Tab vs
   pointer modality, text-like pointer ring, blur clearing, preventScroll,
   no-layout no-op, detach lazy release.
3. Anti-quadratic: capped walks, per-member linear radio keys, children-only
   scroll extent.
4. Backward compat: no-owner radios, orphan summaries, no-overflow/no-rect
   trees return identical results; new option `preventScroll` opt-in only.
5. Mutation teeth: five one-line disables each go red (see above).
6. Headers/JSDoc updated in focus.mjs and bridge.mjs (M662 summaries).
7. Hygiene: only scope files touched; Conventional Commit with Refs: M662.
