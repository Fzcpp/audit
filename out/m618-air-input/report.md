# M618 air-input pointer/wheel/touch accumulation gaps

Scope: `audit/src/air-input/**` only. Baseline `node --test test/air-input/*.test.mjs`
= 141 pass / 0 fail (Node 20). Research re-probed every M581 open item live;
three localized fixes landed, three items stay deferred with evidence below.

## Fixed (localized, additive)

### F-G6 — Multi-rect targets hit any fragment
- Gap: a provider returning rect lists (M581 probe P2) normalized to no-hit.
  `safeBox` called `normalizeLayoutBox(raw)` on arrays and returned null.
- Fix: `hit-test.mjs:313 safeBoxes` normalizes arrays / DOMRectList-likes
  (cap 64, deduped by identity, invalid entries skipped) and
  `pointInBoxes` (:393) hits when any fragment contains the point.
  `defaultGetLayoutOf` (:183) now consults `_layoutRects()` first and
  returns lists with >1 item (single/empty lists keep the old paths).
  clipRect and transform-origin stay computed from the first fragment
  (later fragments only donate a clipRect when the first has none).
- Severity: low-medium. In-scope: yes. Tests: m618-gaps G6 x3 + perf guard.

### F-G3 — transform-origin reaches records via boxExtras
- Gap: M581 G3 said records always default to 50% 50%. Re-check shows the
  resolver now emits `extras.transformOrigin` (tokens) at
  `air-style/resolver.mjs:1751`, and `side-records.mjs:481` validates the
  resolved-pixel shape. Nothing consumed either shape.
- Fix: `transform.mjs:634 readOriginField` also reads nested
  `style.boxExtras.transformOrigin` (empty strings no longer shadow it,
  `:616 isUsableOrigin`); `hit-test.mjs:260,454` accepts `boxExtrasOf` /
  `getBoxExtras` callbacks (style inline origin still wins, throwing
  providers isolated); `bridge.mjs` forwards `boxExtrasOf`. Boot wiring
  (`air-web-boot` passing `resolver.getBoxExtras`) stays out of scope.
- Severity: medium. In-scope: yes (consumer side). Tests: m618-gaps G3 x2.

### F-G5 — contextmenu synthesized on right-button down
- Gap: M581 G5 — right `pointerdown` produced no `contextmenu`.
- Fix: `bridge.mjs:1135,1403` dispatch bubbles/cancelable `contextmenu`
  (button 2) after un-prevented right `pointerdown`/`mousedown`
  (mouse/pen only; touch excluded), and `:1589 handleContextMenu` accepts
  direct `contextmenu` input. `BRIDGE_INPUT_TYPES` gains `contextmenu`;
  `stats.contextmenu` counts dispatches without touching the main-event
  return value. BrowserHost does not forward native `contextmenu`
  (`air-platform/browser-host.mjs:155` subscribes pointer*/wheel only) —
  platform follow-up, documented in code header.
- Severity: low. In-scope: yes. Tests: m618-gaps G5 x3.

## Confirmed gaps — NOT fixed (evidence)

### G1 — Ancestor transform accumulation (high, cross-module) — no
Probe: parent `translate(100,0)` box(0,0,200,200), child
`translate(0,50)` box(10,10,40,50). Hit at accumulated (150,75) returns
`parent`; un-accumulated (35,75) returns `child`. Accumulated child
region is (110..150, 60..110), so half-open edge at 150 belongs to
parent — expected CSS hit is child for (149,75). Current model is
documented single-node (`hit-test.mjs` header). Paint side agrees with
the gap: `air-runtime/render-plan.mjs:3575 visit` derives only
`localMatrix` per node and `renderPlanItemToInstanceFields` writes
`aMatLoc2 = [tx, ty, 0, 0]` (origin slots zero), while the shader
(`air-render/shaders.mjs:134`) expects a real origin. Fixing hit-test
alone would diverge hit from paint. Needs joint render-plan + batch +
hit-test accumulation mission. Follow-up scope: air-runtime, air-render.

### G2 — Boot never wires side tables (medium, out of scope) — no
`air-web-boot/boot.mjs` builds bridge options without
`sideTables`/`getSideTables`/`boxExtrasOf` (grep: zero hits). M581 F1
doc hook `doc._transformSideTables` exists. Follow-up: air-web-boot.

### G4 — Wheel never scrolls (medium, out of scope) — no
Probe: `wheel` deltaY=100 over a node leaves `scrollTop` at 0, fires no
`scroll` event (bridge only dispatches `wheel`, `bridge.mjs handleWheel`).
A local fix is unsafe: `air-vnode/nodes.mjs:1486` reports
`scrollWidth/Height === clientWidth/Height` (no content metrics), so
max-scroll is unknowable in-module; overflow enums exist
(`air-contracts/style-contract.mjs:37 OVERFLOW`) but paint/hit geometry
is document-space with no scroll-offset model wired
(`scroll-controller` is standalone). Needs layout + scroll mission.

### G7 — Shadow DOM retargeting (info, N/A) — no
No `attachShadow`/`shadowRoot` anywhere in `air-vnode` (grep: zero
hits); `events.mjs composedPath` is plain-tree. Nothing to retarget
until shadow support exists. Pointer capture was re-verified by the
existing pointer suite (all green) — no gap found.

## Verification

- Directed: `node --test test/air-input/*.test.mjs` = 150 pass / 0 fail.
- Mutation teeth: disabling each fix (multi-rect list return, nested
  origin read, right-button gate) turns m618-gaps red (exit 1); restored.
- Perf: 1200 nodes x 3 fragments hit sweep stays linear (asserted <5s;
  observed ~1.7s under full-suite load, same order as M581 guard).
- Hygiene: LF endings, zero `node:` imports in src (hygiene suite green).

## Self-review

1. Mission mapped: G6/G3/G5 fixed with tests; G1/G2/G4/G7 documented
   no-code with file:line evidence and follow-up scopes.
2. Edge matrix: null/empty/invalid lists, DOMRectList-like, clip gate,
   half-open edges, throwing providers, empty-string origin, left/touch/
   prevented right-down, direct contextmenu, unknown types ignored.
3. Anti-quadratic: 64-fragment cap + identity dedupe; 1200x3 guard test.
4. Backward compat: single-rect, no-origin, and non-right inputs return
   byte-identical results; new options are opt-in callbacks.
5. Mutation teeth: three one-line disables each go red (see above).
6. Headers/JSDoc updated in bridge.mjs, hit-test.mjs, transform.mjs.
7. Hygiene: only scope files touched; Conventional Commit with Refs: M618.
