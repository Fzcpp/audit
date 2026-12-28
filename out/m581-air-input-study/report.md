# M581 air-input gap study — research report

Scope reviewed: `audit/src/air-input/**` (bridge, hit-test, transform, geometry,
focus) plus read-only callers (`air-web-boot/boot.mjs`, `air-web-boot/layout.mjs`,
`air-web-boot/doc-sync.mjs`, `air-vnode/events.mjs`, `air-vnode/nodes.mjs`,
`air-runtime/render-plan.mjs`, `air-style/resolver.mjs`, `air-platform/browser-host.mjs`).
Baseline directed tests: `node --test test/air-input/*.test.mjs` = 130 pass / 0 fail.

## Fixed in this mission (localized, additive)

### F1 — Doc-level transform side-table fallback (geometry bridge)
- Gap: places that resolve `TRANSFORM_REF` need side tables, but
  `hitTestDocument` / the bridge only read tables from explicit options.
  Probe P3 confirmed `doc._transformSideTables` was ignored.
- Fix: when no explicit tables are supplied, read `doc._transformSideTables`
  (object or function returning one, in both `hitTestDocument` and the
  bridge's `resolveSideTables`). Explicit options keep priority; throwing
  providers stay isolated. Explicit `sideTables: null` (or a getter returning
  null) means "no override", so the doc fallback still applies — it does not
  mean "disable tables"; submit an explicit identity table to disable.
  Files: `hit-test.mjs`, `bridge.mjs`. Review round 2 aligned
  `hitTestDocument` to the bridge's function-form handling.
- Severity: medium (boot wiring gap). In-scope: yes. Tests: m581-gaps ×4.

### F2 — Zero `getBoundingClientRect()` stub falls through to layout provider
- Gap: `defaultGetLayoutOf` returned the node's zero-area gBCR stub before
  consulting `doc._layoutProvider`, so a stubbed node could never hit even
  when the provider had a real box (probe P8).
- Fix: a zero-area gBCR result now falls through to the provider; a real
  provider box wins, otherwise the zero box is returned unchanged.
  `_layoutRect()` (air-vnode geometry entry) still short-circuits first.
  File: `hit-test.mjs` (`defaultGetLayoutOf`). Narrowness note (review
  round 1): the probe checks `width === 0 && height === 0`, so a zero-area
  stub with `width=0, height=50` does not fall through. That is harmless for
  the canonical air-vnode `zeroRect()` stub (both axes zero); a
  one-axis-zero stub stays unhittable by design.
- Severity: low-medium. In-scope: yes. Tests: zero-stub fallthrough + inert case.

### F3 — `focusout`/`focusin` bubbling pairs for bridge-driven focus changes
- Gap: bridge focus changes emitted only non-bubbling `blur`/`focus`
  (`bridge.mjs` `dispatchFocusEvent`), so ancestor `focusin`/`focusout`
  delegation (and `:focus-within`-adjacent listeners) never fired for
  pointer/Tab focus moves.
- Fix (scoped after review round 1, P1-1/P1-2): every bridge-driven focus
  change emits its bubbling pair immediately after the non-bubbling event
  (`blur → focusout`, `focus → focusin`, same `relatedTarget`, focusout
  suppressed if a re-entrant handler already moved focus back, pair depth
  capped). External programmatic `node.focus()/blur()` are deliberately
  out of scope: the first attempt synthesized pairs via a doc-capture
  pending queue flushed from a target once-listener, which review round 1
  showed misses focusout on external switches, fires phantom pairs on
  no-op `focus()/blur()`, strands pairs when propagation is stopped (they
  then fire late on unrelated input), and inverts pairs under re-entrant
  redirects. That machinery was removed; the doc capture observer now only
  reconciles `:focus` pseudo state for external changes (baseline
  behavior), so stopped propagation can no longer strand or delay pair
  delivery. Giving external calls proper bubbling pairs needs tracking of
  real `activeElement` transitions and is recorded as a follow-up below.
  Files: `bridge.mjs` (focus section + header contract).
- Severity: medium (event delegation correctness). In-scope: bridge-driven
  changes only. Tests: pointer/Tab order, re-entrancy, preventDefault
  inertness, external-boundary no-phantom/no-stale regression.

## Confirmed gaps — NOT fixed (not localized / unsafe alone)

### G1 — Ancestor transform accumulation in hit testing (high, cross-module)
Probes P1/P1b: parent `translate(100,0)` with child `translate(0,50)` —
accumulated child region `(150,75)` misses (returns null), child hits at
un-accumulated `(25,75)`. Current model transforms only each node's own box
(documented in `hit-test.mjs`). The renderer (`render-plan.mjs` `visit`)
likewise keeps per-node local matrices with no ancestor accumulation and no
`transformOrigin` handling, so changing hit-test alone would diverge hit
geometry from paint geometry. Fix requires a joint renderer + hit-test
accumulation change plus layout-box origin reconciliation (layout is
`transformMode: 'none'`). Follow-up mission, out of this scope.

### G2 — Boot never wires transform side tables into the bridge (medium, out of scope)
`air-web-boot/boot.mjs:1876-1892` builds bridge options without
`sideTables`/`getSideTables`, although the resolver keeps a live
`transforms` table (`air-style/resolver.mjs` `sideTablesView`,
`air-assembly/assembly.mjs:579` `deps.getSideTables`). F1 provides the
doc-level hook; boot (outside scope) should attach
`doc._transformSideTables = () => resolverSideTablesView(...)` or pass
`getSideTables`. Until then boot hit-testing still ignores CSS transforms.

### G3 — `transform-origin` never reaches StyleRecords (medium, out of scope)
Resolver has no `transform-origin` handling; `TRANSFORM_REF` records carry
no origin field, so `readStyleTransform` always defaults to 50% 50% for
record-based styles. Object styles (tests) work; CSS-origin fidelity needs
resolver + contract changes outside this scope.

### G4 — Wheel never scrolls; no scroll containers in input path (medium, out of scope)
Probe P6: `wheel` over a scroller leaves `scrollTop` unchanged and fires no
`scroll` events (bridge only dispatches `wheel`). A standalone
`scroll-controller` module exists but nothing in `air-input`/`air-web-boot`
wires it. Needs a scroll-model decision (who owns offsets: layout boxes are
document-space) — follow-up mission.

### G5 — `contextmenu` never synthesized (low, deferred)
Probe P7: right-button `pointerdown` produces no `contextmenu`. Browsers
fire it on right-button down (context-dependent timing/platform). Additive
candidate, but timing semantics need a product decision; left out to keep
this mission's diff to verified gaps.

### G6 — Multi-rect (`getClientRects`) hit testing (low, deferred)
Probe P2: a provider returning an array of rects is normalized as a
non-rect, so later fragment rects never hit. air-vnode exposes
`_layoutRects()` but hit-test consumes a single box. Needs a multi-box
containment + clip rule decision (fragment union vs first rect).

### G8 — External `node.focus()/blur()` get no bubbling `focusin`/`focusout` (medium, follow-up)
air-vnode `focus()` sets `activeElement` and dispatches only non-bubbling
`focus`; `blur()` likewise. The bridge reconciles `:focus` pseudo for such
calls (doc capture observer, attached once the bridge has focused something)
but synthesizes no bubbling pair, and a fresh bridge that never focused
anything observes nothing. Review round 1 (P1-1/P1-2) showed a queue-based
synthesis cannot be made correct locally: non-bubbling events never reach
document bubble listeners, ancestor capture `stopPropagation()` or target
`stopImmediatePropagation()` strands queued pairs until unrelated input,
and no-op `focus()/blur()` calls would need real `activeElement`
transition tracking to avoid phantom pairs. Follow-up mission: track
previous vs new `activeElement` (persistent capture observer from bridge
construction, or wrap node `focus`/`blur`), synthesize
`blur`/`focusout` on the previous owner and `focus`/`focusin` on the new
one with correct `relatedTarget`, flush synchronously after the
non-bubbling dispatch in a re-entrancy-safe way, and add regression tests
for fresh-bridge focus→blur, external switch without manual blur, no-op
calls, capture/target stop scenarios, and blur-handler redirects.

### G7 — No shadow-DOM retargeting (info, N/A today)
No `composedPath`/retargeting and no shadow roots in air-vnode dispatch
(`events.mjs` `dispatchTo`); target propagation is plain capture → target →
bubble (verified by pointer tests). Nothing to fix until shadow support exists.

## Notes
- Target propagation / capture-bubble order, pointer capture, click
  synthesis, touch→pointer mapping, hover/active/focus pseudo sync, and
  Tab order were verified against existing tests (all green before and
  after this mission) — no gaps found there within the stated model.
- All fixes are additive: explicit options keep priority, zero-area and
  no-table paths return byte-identical results when the feature is unused.
  The bridge-driven pair emission, the doc side-table fallback (object and
  function forms), and the zero-rect fallthrough each have tests that go
  red if the corresponding fix is reverted; the external-focus boundary
  tests pin the documented no-synthesis behavior (no phantom pairs on
  no-op calls, no stale pair after stopped propagation).
