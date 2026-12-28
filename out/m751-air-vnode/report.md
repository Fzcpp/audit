# M751 air-vnode follow-ups from form and style gaps

Scope read (wt-751, base tower-base-20261224): audit/src/air-vnode/{nodes,style,style-grammar,query,helpers}.mjs,
test/air-vnode/*.test.mjs incl. m689/m697/m723 gap-fixes, out/m723-air-vnode/report.md (the M723
"Not fixed" list named fieldset/legend disabled inheritance, badInput modelling,
options.selectedIndex and indexed assignment as the open follow-ups).
Baseline (pure Node, no Chrome/cargo/npm install): `node --test test/air-vnode/*.test.mjs` before fixes = 294 pass / 0 fail.
Evidence tags: [code] static, [probe] executed pre/post-fix, [spec] HTML Living Standard
(fieldset disabled / constraint validation / HTMLFormControlsCollection / HTMLOptionsCollection /
label element / CSS Backgrounds & Borders border+gap shorthands).

## Confirmed gaps (pre-fix probes) and disposition

| # | Gap (file) | Probe evidence | Sev | Fix |
|---|---|---|---|---|
| F1 | fieldset/legend disabled inheritance missing [code+probe]: `.disabled` reflected only the own attribute everywhere; `:disabled`/`willValidate` ignored ancestor `<fieldset disabled>` (M723 deferred). | `inFs.disabled=false`, `willValidate=true`, `:disabled=false`; form.checkValidity stayed false after filling the free control (barred controls still blocked). | med | YES: `isAncestorFieldsetDisabled` (helpers.mjs, first-legend-child exempt) shared by query.mjs `:disabled`/`:enabled` and nodes.mjs willValidate. `.disabled` IDL stays own-attribute only [spec] (browsers likewise); inheritance surfaces via matching/validation. Option-in-disabled-optgroup `:disabled` added at the same time [spec] (optionEffectivelyDisabled already consulted it for selectedness). |
| F2 | `validity.badInput` always false [code+probe]: number/date-family entries that sanitize away were indistinguishable from genuinely empty values. | `number=abc`, `date=2021-02-29`, `week=2021-W53` (52-week year) all read value '' with badInput=false, valid=true. | med | YES: computeValidity derives badInput for number/range + date/month/week/time/datetime-local when the raw entry (dirty `_value`, else `value` attribute, else `_value` — same source order as the value getter) is non-empty while the sanitized value is ''. Live through the M723 stable ValidityState. Color (total '#000000' fallback) and non-sanitized types never flag. |
| F3 | Form IDL reflections missing [code+probe]: readOnly/required/maxLength/minLength/size/rows/cols/wrap/button.type+form*/form action/method/et al. all read undefined. | INPUT.readOnly/maxLength etc. undefined despite attributes present; button.type undefined; form.method/action undefined. | med | YES (installGenericReflection): boolean readOnly/required/autofocus/formNoValidate; signed-long maxLength/minLength (-1 default, TypeError on non-finite write); unsigned size (20)/rows (2)/cols (20); string placeholder/pattern/autocomplete/list/accept/dirName/alt(label htmlFor/optgroup label); enumerated button.type (submit fallback) and button.formMethod (invalid writes ignored); form action/method/enctype/target/acceptCharset/autocomplete/name/rel. option.disabled stays single-sourced on the prototype accessor. |
| F4 | `<form>` named getter + fieldset.elements + label surfaces missing [code+probe]: `form.username` undefined (only elements.namedItem worked); fieldset.elements undefined; input.labels/label.control undefined. | Probes: form.username undefined while namedItem('username') worked; labels/control undefined in all shapes. | med | YES: per-form get/has proxy (built-ins first via `prop in target`, else namedItem-rule lookup — unique→element, multi→stable RadioNodeList, miss→undefined; traps compare against the proxy itself since tree parentNode holds the proxy). fieldset.elements: stable live descendant listed collection (no namedItem). labels: labelable-only (input≠hidden/textarea/select/button) full-tree scan filtered by labeledControlOf (for=→first-id-match if labelable else null; else first labelable descendant). |
| F5 | HTMLOptionsCollection indexed assignment + selectedIndex missing [code+probe] (M723 round-1 follow-up): `opts[0]=el` was a silent no-op; `opts.selectedIndex` undefined. | `opts[0]=c` left values unchanged; `opts.selectedIndex` undefined. | med | YES: options-only legacy indexed setter (option replaces at position incl. optgroup children and moves; null deletes; non-option throws TypeError; out-of-range ignored) + selectedIndex forwarding to select. selectedOptions remains read-only. One M697 assertion updated (see below). |
| F6 | `:required`/`:optional` matched every element [code+probe]; `:read-only`/`:read-write` matched nothing. air-vnode query scope only (air-style selector.mjs throws on :required — different surface, out of scope). | `:required` → [b, c, div#d]; `:optional` → [HTML, HEAD, BODY, ...]; `:read-only` → []. | low | YES (query.mjs): :required/:optional candidate-scoped (input≠hidden/submit/reset/button/image, textarea, select) with pseudo-injection still forcing a match, mirroring :checked/:disabled. :read-only/:read-write per Selectors L4 §12.1.2 user-alterability (M751 r2 fix for review P2-1: see r2 section below). |
| F7 | Style `border`/`gap` shorthands stored opaque [code+probe]: `style.borderTopWidth`/`rowGap` read '' after `border:`/`gap:` writes; cssText kept shorthand entries (length/item counted shorthand, not longhands). | `border: 1px solid red` → borderTopWidth=''; `gap: 10px` → rowGap=''. | med | YES (style.mjs): gap (row/column pair, overflow-shaped) and border + border-top/right/bottom/left (width/style/color ≤1 each, defaults medium/none/currentcolor) expand on write (wholesale invalid-drop, priority carried) and synthesize on read only when all sides agree at one priority (initial components elided; all-initial → 'none'). removeProperty/delete clear the longhands. |

Not fixed (documented): air-style selector.mjs `:required` etc. (separate engine surface);
`select.add(el, nonOptionRef)` still appends instead of TypeError (M721-era tolerance,
kept to avoid breaking verified callers); options index append-at-length ignored
(vnode choice, tested/documented); detailed badInput modelling for range beyond
sanitization (range clamping of numeric values was already absent and untouched).

Also fixed en route: labels filter called `labelForElement(lab) === this`
(missing el argument) — corrected to the two-arg form with the el guard.

## Fixes landed (additive/localized, in scope)

- F1 (helpers.mjs + nodes.mjs + query.mjs): `isAncestorFieldsetDisabled` (first
  legend element-child exempt, nested fieldsets re-checked per ancestor);
  willValidate uses own-attr OR ancestor; query isDisabled adds optgroup ancestry.
- F2 (nodes.mjs): badInput derivation inside computeValidity (single source).
- F3/F4 (nodes.mjs): reflection block in installGenericReflection; form proxy in
  the VElement constructor (form only); `formNamedItem`, `fieldsetElementsOf` +
  `createLiveFieldsetElements`, `labeledControlOf`/`labelForElement`; prototype
  `labels`/`control` getters; fieldset branch in `elements`/`length`.
- F5 (nodes.mjs): selectedIndex + indexed setter in createLiveOptionCollection.
- F6 (query.mjs): candidate-scoped :required/:optional; :read-only/:read-write
  per user-alterability (r2 below).
- F7 (style.mjs): SHORTHAND_LONGHANDS gains gap + border family;
  expandBorderValue + gap branch in expandShorthandValue; synthesis branches in
  _synthesizeShorthand; header comment updated. No style-grammar change needed
  (border width/style/color and gap longhands already registered).

## Tests

- New audit/test/air-vnode/m751-gap-fixes.test.mjs (10 tests): fieldset inheritance
  matrix (legend exempt/second-legend/nested/toggle/form validity); badInput matrix
  (7 types × setter/attribute, calendar/float edges, required interplay, live held
  state); reflections (values, defaults, setters, undefined surfaces); form named
  getter (id/name/RadioNodeList identity, built-in precedence, misses, liveness,
  clone); fieldset.elements (identity, liveness, no namedItem); labels/control
  (wrap/for/multi/missing/hidden, live append); options indexed assignment +
  selectedIndex (replace/move/null/TypeError/out-of-range, selectedOptions ro);
  border/gap style (expand/synthesize/defaults/functional color/invalid-drop/
  cssText+attr/removeProperty/gap arity+clearing); state-pseudo scoping; perf guard.
- Updated pre-existing assertions encoding superseded contracts (with comments):
  m697-gap-fixes options test (index write now replaces; downstream snapshot
  expectations follow the replaced 'e' option).

Mutation teeth: reverting isAncestorFieldsetDisabled turns F1 tests red
(:disabled misses); reverting the badInput branch turns F2 red; removing the
form proxy turns F4 red (form.username undefined); removing the indexed setter
turns F5 red (and the updated m697 assertion); removing border/gap expansion
turns F7 red (borderTopWidth '').

## Verification (pure Node, this worktree)

- Directed: `node --test test/air-vnode/*.test.mjs` — **304 pass / 0 fail exit 0**
  (294 baseline + 10 new).
- Neighbours: air-input 228/228, air-style 360/360, air-layout 431/431,
  air-web-boot 246/246, air-canvas-host 251/251, air-webhost 254/254,
  air-sample-runner 126/126, air-render 171/172.
- The single air-render failure (`m700-color-and-text-shadow` parseColor RangeError
  expectation) reproduces identically with this mission's changes stashed —
  pre-existing on the base, not an M751 regression. No Chrome/cargo used.
  Full `npm test` not run (directed module suites per mission scope).
- Hygiene: only scope files touched (audit/src/air-vnode/{helpers,nodes,query,style}.mjs,
  audit/test/air-vnode/{m751-gap-fixes.test.mjs (new), m697-gap-fixes.test.mjs (contract update)},
  audit/out/m751-air-vnode/report.md); LF kept; src stays free of node: imports
  (hygiene test green within the 304).

## Round-2 fix (review P2-1): :read-write over-matched muted controls

Review rev-m751-r1 P2-1 [probe]: checkbox, submit and disabled inputs all reported
`matches(':read-write')=true` — the F6 branch excluded only hidden/readonly.
Spec basis [spec]: Selectors L4 §12.1.2 — ":read-write matches if user-alterable
(non-disabled non-readonly input, contenteditable=true); otherwise :read-only",
corroborated by MDN ":read-only matches anything :read-write doesn't"
(incl. checkbox/radio where readonly has no effect). Fix in query.mjs
`matchesPseudo` read-only/read-write branch:

- `:read-write` candidates: textarea and input whose effective type
  (nodes `inputEffectiveType`口径, invalid→text) is not in
  hidden/checkbox/radio/file/submit/image/reset/button, not `readonly`, and not
  effectively disabled (`isDisabled` incl. fieldset inheritance); plus
  contenteditable=true elements (attribute/inherited state resolved up the
  ancestor chain; `false` closes, explicit `true` re-opens inside a false host;
  disabled fieldset does not mute contenteditable per spec).
- `:read-only` is the exact complement for every other element (disabled
  controls, checkbox/submit family, readonly candidates, plain elements).
- `_pseudo` injection still forces a match on the named side and the two
  pseudos stay mutually exclusive (injected read-write never also read-only).

Test (m751 state-pseudo test, expanded): checkbox/radio/file/image/reset/button/
submit/hidden inputs, disabled input+textarea, readonly input, select, button,
div, plain p and contenteditable=false p all assert `:read-write=false,
:read-only=true`; editable text inputs, textarea and contenteditable=true assert
the converse; contenteditable inheritance matrix (child inherits true, nested
false closes, true re-opens within false, inside disabled fieldset stays
editable) and _pseudo force/mutual-exclusion. Post-fix probe:
chk/sub/dis rw=false ro=true; txt/ce rw=true ro=false. Directed suite:
**304/304 exit 0** (`node --test test/air-vnode/*.test.mjs`, incl. the updated
:optional expectation — checkable/file inputs are validation candidates).
