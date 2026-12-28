# M798 air-vnode follow-ups wave19 (from M768/M751 reports)

Scope read (wt-798, base tower-base-20261224): audit/src/air-vnode/{nodes,query,index}.mjs,
test/air-vnode/*.test.mjs incl. m751/m768 gap reports,
out/m751-air-vnode/report.md + out/m768-air-vnode/report.md.
Baseline (pure Node, no Chrome/cargo): `node --test test/air-vnode/*.test.mjs` before fixes = 320 pass / 0 fail.
Evidence tags: [code] static, [probe] executed pre/post-fix, [spec] WHATWG DOM/HTML + Selectors L4.

This wave probed the documented follow-up surfaces left by M751/M768 and the
simplified/query stubs still in `src/air-vnode`, reproduced each gap with a
pre-fix probe, and fixed the concrete in-scope ones with focused tests.
Deliberately not fixed (documented below): HTMLOptionsCollection
append-at-length/foreign-before tolerance, the week valueAsNumber/Date
approximation, background shorthand expansion, and select.add before checks.

## Confirmed gaps (pre-fix probes) and disposition

| # | Gap (file) | Probe evidence | Sev | Fix |
|---|---|---|---|---|
| F1 | `compareDocumentPosition` simplified stub [code+probe]: sibling order and disconnected trees returned 0. | `x.compare(y)=0`, `y.compare(x)=0`, disconnected `0` (expected 4/2 and 37/35). Consumer `tools/browser-adapter/runtime/overlay.mjs:1429` already masks `& 4`. | med | YES (`nodes.mjs`): full DOM bitmask — self 1, ancestor CONTAINS\|PRECEDING (10), descendant CONTAINED_BY\|FOLLOWING (20), same-tree via `compareTreeOrder` FOLLOWING (4)/PRECEDING (2), cross-tree DISCONNECTED\|IMPLEMENTATION_SPECIFIC\|side (side by monotonic nodeId creation order; spec leaves that bit implementation-defined). Garbage operands keep legacy 0. |
| F2 | Radio-group exclusivity absent [code+probe]: `r2.checked=true` left `r1` checked; attribute path same. M723 tests encoded "vnode does not enforce radio exclusivity". | `r1.checked=true` after `r2.checked=true`; `grp.value` read first checked member. | med | YES (`nodes.mjs`): `enforceRadioGroupExclusivity` on IDL `checked=true` and on the undirtied `checked` content-attribute path — same tree root + same non-empty `name` + same `formOwnerOf` (incl. external `form=`). Siblings get `_checked=false` + `_checkedDirty=true` (no attribute rewrite). Unnamed / ownerless / checkbox members untouched. M723 assertions updated to the new contract. |
| F3 | `input.indeterminate` undefined; `:indeterminate` only `_pseudo`-forced [code+probe]. | `cb.indeterminate === undefined`; air-input bridge already writes `target.indeterminate` defensively (`bridge.mjs:1799`). | med | YES (`nodes.mjs` + `query.mjs`): `_indeterminate` state on input; getter true only for checkbox/radio, false for other input types, undefined for non-input; setter ignored for non-checkable. `:indeterminate` derives from the IDL (`_pseudo` still forces). Clone copies state; form `reset()` clears it. `checked=true` does not clear it (browser parity). |
| F4 | `HTMLElement.tabIndex` undefined (header note said unmodelled) [code+probe]. | `div.tabIndex`, `a[href].tabIndex`, `button.tabIndex` all `undefined`; setter stored an expando. | med | YES (`nodes.mjs`): prototype accessor — integer `tabindex` attribute wins, else naturally-focusable 0 (`a/area[href]`, button/input≠hidden/select/textarea/iframe/object, first `summary` of `details`, `audio/video[controls]`, contenteditable=true chain), else -1. Setter truncates to long and writes the attribute; non-finite ignored. SVG elements keep `undefined`. |
| F5 | Relational selectors parsed as unsupported [code+probe]: `:is/:where/:has/:not(list/complex)/:nth-*(of S)` all returned null/[]. | `div:is(.x)=null`, `div:has(span)=null`, `:nth-child(1 of div)=[]`, `div:not(.y,.z)=[]`. | med | YES (`query.mjs`): `:is/:where/:matches` selector lists (complex members allowed, nesting via recursion), `:not(list/complex)`, `:has(<rel>)` with `>`/`+`/`~`/descendant anchoring (multi-level chains like `:has(> p > span)` included), `:nth-*(An+B of S)` of-filters composed with of-type. Empty list members etc. throw `SelectorSyntaxError`. Unknown pseudos / pseudo-elements keep the null/[] contract. |
| F6 | State pseudos `:valid/:invalid/:in-range/:out-of-range/:default/:placeholder-shown` unimplemented (only `_pseudo` forcing) [code+probe]. | number `5` with `min=10`: validity ranged under, but `:out-of-range=false`; `:placeholder-shown=false` on empty placeholder input; select `:invalid=false` despite required+empty. | low | YES (`query.mjs`): `:valid/:invalid` from `willValidate`+`validity.valid` (barred → neither); `:in-range/:out-of-range` for number/range with a comparable min/max and non-empty numeric value (Selectors L4: no constraint → neither); `:default` (checked-attribute checkbox/radio, `selected` option, first submit button/input in its form); `:placeholder-shown` (placeholder present + empty value). `_pseudo` injection still forces. |

Not fixed (documented, need a consumer/spec decision before changing):
HTMLOptionsCollection `options[length]=el` / `options[99]=el` append-at-length
(M751 documented vnode choice) and `select.add(el, foreignBefore)` tolerance
(M751 deferred to avoid breaking verified callers); week `valueAsNumber`
returns NaN and week/month `valueAsDate` setter is a no-op (M689 approximation);
`background` shorthand stays opaque (low-value for the layout/style consumers
probed — longhands remain directly settable); radio groups with no form owner
do not group (owner-required rule above; ownerless grouping per spec tree-root
would need its own probe-backed mission).

## Fixes landed (additive/localized, in scope)

- F1/F2/F3/F4 (`nodes.mjs`): `compareDocumentPosition` rewrite (imports
  `compareTreeOrder` from helpers); `enforceRadioGroupExclusivity` +
  `isNaturallyFocusable` helpers; `indeterminate`/`tabIndex` prototype
  accessors; `_indeterminate` init/clone/reset wiring; header notes updated
  (tabIndex note, fieldset-inheritance stale note).
- F5/F6 (`query.mjs`): parse `:is/:where/:matches/:not` lists into complex
  groups, `:has` relative selectors, `splitNthOfClause` for `of S`;
  matching via `matchesAnyGroup` recursion, `:has` anchor chains
  (`matchesHasRelative`/`matchesHasChainFromAnchor`), `nthOfMatches` of-filter;
  `:valid/:invalid/:in-range/:out-of-range/:indeterminate/:default/
  :placeholder-shown` branches (+`isDefaultElement`/`isDefaultButton`).
  `hasTopLevelCombinator` removed (dead after :not expansion).
- `index.mjs` + `query.mjs` headers updated to the expanded selector scope.

## Tests

- New `audit/test/air-vnode/m798-gap-fixes.test.mjs` (12 tests): :is/:where/
  :matches lists+complex+nesting+syntax errors; :not lists/complex; :has
  >, +, ~, descendant, multi-level chains, lists, syntax errors;
  nth-of filters (child/last/of-type, complex of, malformed of);
  :valid/:invalid incl. barred; :in-range/:out-of-range incl. unconstrained/
  empty; :indeterminate IDL + :default + :placeholder-shown;
  compareDocumentPosition bitmask incl. disconnected side bits;
  radio exclusivity (IDL, attribute, cross-form, form=, unnamed, checkbox,
  RadioNodeList end-to-end); tabIndex matrix incl. summary/SVG/setter;
  indeterminate clone/reset.
- Updated pre-existing assertions encoding superseded contracts (with comments):
  `query-and-events.test.mjs` + `review-round1.test.mjs` (:is/:where/:has now
  match; unknown-pseudo/pseudo-element null contracts kept);
  `m723-gap-fixes.test.mjs` (radio exclusivity + RadioNodeList setter now
  unchecks others).

Mutation teeth: reverting `enforceRadioGroupExclusivity` turns F2 + the updated
M723 tests red; reverting the of-filter turns F5 nth tests red; making
`:has` child-candidates direct-only turns `:has(> p > span)` red (caught in
round 1 and fixed); reverting the bitmask side bits turns F1 disconnected
assertions red; removing the `tabIndex`/`indeterminate` accessors turns F3/F4 red.

## Verification (pure Node, this worktree)

- Directed: `node --test test/air-vnode/*.test.mjs` — **332 pass / 0 fail exit 0**
  (320 baseline + 12 new).
- Neighbours: air-webhost 267/267, air-input 250/250, air-style 377/377,
  air-layout 452/452, air-canvas-host 268/268, air-sample-runner 166/166,
  air-render 190/190, air-web-boot 287/287 — all exit 0.
- Hygiene: `test/air-vnode/hygiene.test.mjs` 5/5 (no `node:` imports / DOM
  globals in runtime sources). No Chrome/cargo used. Full `npm test` not run
  (directed module suites per mission scope; the touched surface is air-vnode
  query/nodes, covered above plus neighbours).
- Scope hygiene: only `audit/src/air-vnode/{nodes,query,index}.mjs`,
  `audit/test/air-vnode/{m798-gap-fixes (new),m723-gap-fixes,query-and-events,review-round1}.test.mjs`,
  `audit/out/m798-air-vnode/report.md` touched; LF kept.
