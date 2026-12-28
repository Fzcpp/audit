# M673 air-vnode follow-ups from M664 report

Scope read (wt-673, base tower-base-20261224): audit/src/air-vnode/{style,nodes,helpers,query,html-parser,serialize}.mjs,
all test/air-vnode/*.test.mjs (M583/M599/M614/M633/M649/M664 gap-fixes + review-round1-3), read-only callers
(air-style/resolver.mjs collectInlineDeclarations + values.mjs expandShorthand, air-layout/js-layout.mjs,
air-input/focus.mjs, dom-bridge, air-assembly). Baseline (pure Node, no Chrome/cargo/npm install):
`node --test test/air-vnode/*.test.mjs` before fixes = 247 pass / 0 fail (exit 0). Evidence tags:
[code] static, [probe] executed, [spec] HTML Living Standard / CSSOM / CSS Backgrounds 3, [WPT] web-platform-tests,
[Blink] chromium html_select_element.cc / html_option_element.cc.

## Confirmed remaining M664 gaps (pre-fix probes)

| # | Gap (file:line) | Probe evidence | Sev | Fixable in scope |
|---|---|---|---|---|
| G1 | `data` value reflection missing [code+probe]: value get/set (nodes.mjs:1524-1545) and _setAttrRaw/_removeAttrRaw (1333-1339,1366-1368) omit `data`; `<data>` value is string reflection of `value` attr [spec: HTMLDataElement]. | `<data value=0.6>`: `.value` undefined, `.value=0.8` no-op, attr stays `0.6` | low | YES additive/localized in nodes.mjs (`installGenericReflection` string attr reflection, `''` when absent, setter writes attr; no `_value` state). |
| G2 | `meter`/`progress` value + range IDLs missing [code+probe]: all `.value` undefined (M664 gated value to form controls without meter/progress); min/max/low/high/optimum/position undefined. Spec: meter `value`/`min`/`max`/`low`/`high`/`optimum` are `double` with `ReflectSetter` on write and *gauge-clamped* values on read; progress `value` is `double` (0 when indeterminate, clamped 0..max on read), `max` is `ReflectPositive` + `ReflectDefault=1.0` (read: positive parsed or 1; setter ignores <=0), `position` is readonly (`value/max`, `-1` when no `value` attr) [spec + WPT meter.html, progress.html, progress-max-setting.html, progress.window.js]. | `<meter value=0.6>` `.value` undefined; `<progress max=100 value=25>` `.value`/`.position` undefined; `pr.max = 0` currently no-op on missing prop | med | YES additive/localized: tag-gated surface in nodes.mjs (HTML float parse helper + WebIDL `double` ToNumber w/ TypeError on NaN/±Infinity); setters reflect to content attribute (ReflectSetter / ReflectPositive), getters compute clamped gauge/progress values. |
| G3 | `output` value/defaultValue/type missing [code+probe]: `.value` undefined. Spec: `value` = descendant text content; `value=` sets `defaultValue` override to current default then replaces children text; `defaultValue` = override ?? textContent, setter replaces text if override null else sets override; `type` returns `'output'`; `value` attr is NOT used [spec + WPT output.html]. | `<output value=0.6>` `.value` undefined; `out.value='x'` ignored; `out.defaultValue` undefined | med | YES additive/localized: `_outputDefaultOverride` (string|null, initially null; cloned by cloneNode) + own value/defaultValue/type in tag-gated surface, plus override inheritance on child-text mutations (see Edge decisions). Note `type` must be tag-gated so div.type stays undefined (M664 R1 contract). |
| G4 | `border-radius` `/` slash shorthand rejected [code+probe]: style.mjs:122 rejects any `/` token, contradicting CSS grammar `<length-percentage>{1,4} [ / <length-percentage>{1,4} ]?` and leaving longhands `''`. Also `style.borderTopLeftRadius = '10px 15px'` must round-trip and synthesize `10px 15px` [spec: CSSOM 6.7.2 omit redundant components; WPT css-borders/parsing/border-radius-{shorthand,valid,invalid,computed}.html]. | `style.borderRadius='10px / 20px'` -> `borderTopLeftRadius=''`, `borderRadius=''` | med | YES localized in style.mjs: split on top-level `/` (0 or 1 slash, never inside `()`, `var()`, strings, or escapes; 1-4 tokens each side); expand each corner to `[h, v]` collapsed to `h` when `h===v`; longhand normalize 1-2 top-level tokens (`h v` -> `h` if `v===h`); synthesis collapses h-quad and v-quad independently, emits `H` when every `v_i === h_i`, else `H / V` (matches WPT `1px 2% 2% / 1px 2% 3px` and `10px / 10px` -> `10px`). Reject empty side, >4 tokens per side, multiple `/`, and bare `/` attached without whitespace like `1px/2px`? — handle attached `/` too (CSS allows `1px/2px` token stream delim `/`). |
| G5 | `style` `in` trap inconsistent with `get`/`ownKeys`/`getOwnPropertyDescriptor` [code+probe]: style.mjs Proxy has no `has` trap, so `Reflect.has` falls back to target: `'marginTop' in style` is `false` while `style.marginTop === '10px'` and `'marginTop'` is in `Object.keys`; `'margin' in style` is `false` while `style.margin` synthesizes `'10px 20px'` and `Object.getOwnPropertyDescriptor(style,'margin')` exists; `'0' in style` is `false` while `style[0] === 'margin-top'`. Meanwhile `'setProperty' in style` is `true` while `style.setProperty` lookup order is shadowed by `_entries` if a CSS prop shares its name. Also `Object.assign({}, style)` / spread ignore synthesized shorthands because `ownKeys` omits them. | `marginTop in s` false (get `'10px'`, keys true); `margin in s` false (get `'10px 20px'`, desc true); `0 in s` false (get `'margin-top'`) | low-med | YES localized in style.mjs: add `has(target, prop)` matching `get`/`getOwnPropertyDescriptor` for entries, synthesized shorthands, numeric indices `< _entries.length`, `cssText`, and properties on target (incl. `length`, methods, `_entries`). Document intentional deviation: unset CSS props return `''` from `get` but are `false` in `has` (like ordinary objects: missing property !== `undefined`). Keep `ownKeys`/`ownKeys` order unchanged to preserve pre-existing tests (`Object.keys` returns longhand camel names only, locked by m664 tests + resolver caller); record partial-shorthand `ownKeys` mismatch as deferred no-code. |
| G6 | `select`/`option` basics missing [code+probe]: `select.value` currently reads `value` content attribute (wrong: spec derives from first selected option's value, setter selects first option with matching value and sets its dirtiness); `selectedIndex`, `options`, `selectedOptions`, `multiple`, `size`, `type` undefined on select; `option.selected`, `defaultSelected`, `text`, `label`, `index`, `multiple` undefined. Current parser implies closes `option`/`optgroup` (html-parser.mjs:36-66), so basic markup works. | `<select><option value=a>A</option><option value=b selected>B</option></select>` -> `select.value=''`; `opt0.text` undefined, `opt0.selected` undefined; `select.value='b'` leaves options' selectedness untouched | med | YES localized in nodes.mjs: option selectedness + dirtiness model (`_selected`, `_selectedDirty`, default from `selected` attr), option IDLs (`value` with fallback to HTML-aware text content [spec: strip/collapse ASCII whitespace, skip `script`/SVG `script`, read `label` attr or fallback], `text`, `defaultSelected`, `selected`, `label`, `index`), select IDLs (`options` live-cached NodeList, `selectedOptions` live-cached NodeList, `length`, `multiple`, `size`, `type` = `'select-one'`/`'select-multiple'`, `selectedIndex`, `value`, `item()`, `namedItem()`), and select selectedness reset + ancestor-select hooks on attribute/child changes. `form.reset()` does not exist in air-vnode (grep zero) so form-reset hook is out of scope. |

## Edge decisions / non-goals (documented scope boundaries)

1. `border-radius` negative lengths and non-length keywords: M664's style.mjs explicitly validates shorthand token *count*
   only (longhand grammar stays unchecked, report L101/L100 deferred). For slash values we enforce structure
   (1-4 tokens per axis, at most one top-level `/`, no empty side) and preserve token strings verbatim (`calc()`/`var()`
   survive). Numeric negative check is NOT added (consistent with M664 longhand grammar deferral; note `air-style` resolves
   radii to single float px slots so two-value longhands are a CSSOM surface here — see #2).
2. Downstream `air-style` impact: `resolver.mjs` reads `style.cssText` + `Object.keys(style)` into longhands; for
   `border-radius: 10px / 20px` cssText now emits `border-top-left-radius: 10px 20px` etc. `air-style`'s
   `FLOAT_PX_SLOTS` maps each `border-*-radius` longhand via `parseLength` (single length-percentage only, resolver.mjs:2295-2307),
   so `10px 20px` fails `parseLength` and leaves that corner at 0 radius; single-value `border-radius` is unaffected (same
   expansion as before). Fix belongs to `air-style` (elliptical radius slots/model), which is OUT OF SCOPE for M673 —
   filed via tower.finding. The CSSOM behavior in `style.mjs` follows CSSOM + WPT serialization.
3. `option.text` vs VElement `.text` guard: nodes.mjs:23 says generic VElement does not expose `.text` to avoid text-node
   sniffing, and review-round2.test.mjs:11 asserts `VElement.prototype` has no `text` and a `div` has no `.text`.
   Fix: install `text` via `Object.defineProperty` on `option` instances ONLY (same pattern as img `src` and input
   `type`); `div.text` and `VElement.prototype.text` remain `undefined` (review-round2 passes unmodified).
   All text sniffers in src check `nodeType === 1` or `nodeType === 3` first (js-layout.mjs:277, fragment-pipeline
   dom-adapter.mjs:19), and `option` already has children/textContent.
4. `select` selectedness reconciliation [spec + WPT + Blink cross-checked]:
   - Parser / DOM insertion / attribute `selected` mutation (`selected` attr set/removed on clean option) -> run the spec
     selectedness setting algorithm: for non-`multiple` select, if multiple options are selected keep the LAST in tree
     order (WPT `inserted-or-removed.html`, `option-selectedness-script-mutation.html`), else if none selected and
     display size is 1 and an enabled option exists, select the first enabled option (skipping disabled options and
     options inside a disabled `optgroup`).
   - Explicit selection setters (`opt.selected = v`, `sel.selectedIndex = i`, `sel.value = v`) set dirtiness on the
     target option(s) (spec + WPT `select-setter-dirtiness.html` — note Blink's no-op selectedness optimization skips
     dirtying when value unchanged only in Blink's binding layer, spec/WPT require setter dirtiness; we follow spec/WPT)
     and for `opt.selected = true` in a single-select immediately deselect all other options (Blink
     `OptionSelectionStateChanged` `kDeselectOtherOptionsFlag` + WPT `select-ask-for-reset.html` backward loop).
   - `opt.selected = false` or removing `selected` attr on a clean selected option in a single-select with display size 1
     re-selects the first enabled option via the selectedness setting algorithm (spec step 6 + WPT
     `option-selectedness-script-mutation.html` + `selected-index.html`).
   - `sel.value = v` and `sel.selectedIndex = i` deselect all options first, then select the first matching option (or
     none, leaving `selectedIndex === -1` even when display size is 1 — spec explicitly permits this, WPT
     `selected-index.html` locks it) and mark that matched option dirty.
   - Removing options from a select re-runs the selectedness setting algorithm (reset on removal); `multiple` toggle
     from true to false keeps first selected and deselects later ones, then runs the setting algorithm; `size` change
     runs the setting algorithm (spec `select` attribute change steps + WPT `select-attribute-change-reset.html`).
   - Option list (`list of options` [spec: get the list of options]): tree-order walk skipping `select` subtrees,
     `hr`, `datalist`, `selectedcontent` subtrees, and nested `optgroup` inside another `optgroup` (double-nested
     optgroup's option children excluded per spec's nested-optgroup rule; options inside a single `optgroup` ARE included
     — verified in WPT `select-value.html` and `inserted-or-removed.html`). `option.index` is position in this list, `0` when not in a select's option list.
5. Select/option serialization: dirty selectedness is IDL state and never writes `selected` attribute (verified by WPT
   `option-selectedness-script-mutation.html`: `opt.selected=true` leaves `hasAttribute('selected')` false), matching
   M664's input dirty model. `select.value` setter does not write a `value` attribute on `select` (and `select` `.value`
   no longer reads a `value` attribute on `select` itself). `option.defaultValue` stays undefined (spec has none).
6. `style` `has` trap details: symbol keys delegate to `Reflect.has(target, prop)` (so `Symbol.iterator` etc. behave
   naturally on target). `_`-prefixed internals still hit target via `prop in target`, matching `getOwnPropertyDescriptor`.
   Numeric keys `'0'..'9'` with canonical integer string form (`String(Number(prop)) === prop` or `/^(0|[1-9]\d*)$/`) return
   `Number(prop) < target._entries.length` to agree with `style['0']` (which returns `''` out of range, not `undefined`).

## Fixes landed (Phase 2, additive/localized, in scope)

- G1 `data` (nodes.mjs installGenericReflection): string attribute reflection for `<data>.value` only ('' when absent; setter writes the attribute; no `_value` state).
- G2 `meter`/`progress` (nodes.mjs installMeterSurface/installProgressSurface + HTML float parsing helpers): tag-gated numeric surfaces. Setters convert via WebIDL double (Number; NaN/±Infinity throw TypeError without writing) and reflect String(n) to the content attribute (ReflectSetter; progress.max is ReflectPositive: writes only when >0, read falls back to 1). Getters compute clamped values (meter: min<=max collapse, value/low/high/optimum clamped with low<=high preserved; progress: 0 when indeterminate (its spec stored default), clamped 0..max, position = -1 indeterminate else value/max; meter.position and progress.min/low/high/optimum stay undefined).
- G3 `output` (nodes.mjs installOutputSurface + `_outputDefaultOverride` state): value = override ?? textContent; value setter captures current defaultValue into the override then replaces child text; defaultValue setter writes text while override is null else the override; type = 'output' (tag-gated, div.type stays undefined); the `value` attribute is ignored; clones copy the override.
- G4 `border-radius` slash (style.mjs): top-level slash splitting (paren/quote/escape aware; one slash max; attached `1px/2px` splits), 1-4 tokens per axis, per-corner `h`/`h v` normalization (equal collapses), shorthand synthesis with independent H/V shortest collapse (omits `/ V` when all v_i === h_i), radius longhands reject >2 tokens. Empty side / >4 per side / double slash = whole-write no-op. Non-radius shorthands keep M664 behavior (a bare `/` token is an ordinary token there; token-count validation only).
- G5 `style` has trap (style.mjs): 'in' now agrees with get/descriptor for entries, synthesizable shorthands, canonical numeric indices < length, cssText, and target members (methods, length, _entries); symbols delegate to Reflect.has. Unset CSS props: get '' but 'in' false. ownKeys unchanged (longhand names only). Also fixed a latent prototype-shadowing crash: shorthand lookups now go through an own-property guard (`toString`/`constructor` as property names no longer resolve to Object.prototype members).
- G6 `select`/`option` (nodes.mjs installSelectSurface/installOptionSurface + selectedness helpers): option (value with text fallback, text HTML-normalized skipping script/selectedcontent, label with text fallback, defaultSelected, selected dirtiness, index, type 'option'); select (options/selectedOptions fresh NodeLists, length get/set append+trim, multiple/size/type, selectedIndex, value derived from first selected option, item/namedItem). Hooks: insertion/removal under a select (incl. via optgroup), clean-option `selected` attribute changes, `multiple`/`size` attribute changes and IDL toggles all run the selectedness setting algorithm; explicit setters dirty the matched option. `select` is removed from the generic value path (its own surface owns select.value; the select value attribute is ignored).

Header comments in style.mjs/nodes.mjs updated to state the new contracts. Every pre-existing exported signature is unchanged; the only narrowing changes are the spec-correct ones (select.value no longer reads a select value attribute; radius longhands reject >2 tokens; div/meter/progress cross-gating keeps non-applicable IDLs undefined).

## Deferred (no code, needs own missions)

- `form.reset()` selectedness restoration (no form.reset exists in air-vnode today) and radio-group checkedness exclusivity.
- Input-type value sanitization + valueAsNumber, tabIndex (carried from M664).
- Elliptical radius in air-style resolver (`parseLength` single-value slots) — out of scope, noted in Edge decisions #2; filed via tower.finding.
- `option.text` setter replaces content via textContent (spec replaces child text; markup children inside option are not expected in practice).
- Live (mutating) `options`/`selectedOptions` collections (current: fresh snapshot per read, matching querySelectorAll semantics in this codebase).

## Self-review

1. Mission mapped: report (this file) + localized fixes with focused tests (m673-gap-fixes.test.mjs, 13 tests) + deferred items documented above; no pre-existing test updated.
2. Edge matrix in tests: radius 1-4 tokens per axis, attached slash, var()/paren slash guard, empty-side/double-slash/>4 rejection, longhand 2-token round-trip and 3-token rejection; meter defaults/clamps/min>max/NaN+Inf throws/invalid attr fallback/low>high; progress indeterminate/ReflectPositive/position; output override capture, child-edit isolation, clone, attr ignored; select auto-select (size 1 vs >1, disabled option, disabled optgroup), multiple defaults + toggle, value/selectedIndex writes incl. -1 and unknown, removal reselect, dirtiness vs attribute, length append/trim, option text whitespace/script-skip/label fallback; style has (entries, shorthand, numeric, cssText, methods, partial shorthand, prototype names).
3. Anti-quadratic: radius expansion is O(tokens) per write preserving M664 linear guard; select walks are O(options) per read/write and the perf test appends 300 options then selects the last one (<2s like prior suites; whole file ~30ms here).
4. Backward compat: air-vnode 260/260, air-style 327/327, air-input 179/179 (see Verification); style surface for non-radius props byte-identical; resolver reads cssText so elliptical radii arrive as two-token longhands it does not yet model (documented, out of scope).
5. Mutation teeth: reverting slash splitting turns G4 tests red (longhands ''); reverting the has trap turns G5 'in' asserts red; reverting meter/progress clamps turns G2 reads red; reverting the dirty model turns the mutation tests red (attribute-driven flips); reverting optgroup inclusion turns the disabled-optgroup defaults test red.
6. Headers accurate: style.mjs/nodes.mjs comments state the slash grammar, has-trap rules, gauge clamps, output model and selectedness model; helpers.mjs unchanged.
7. Hygiene: only scope files touched (src/air-vnode style.mjs+nodes.mjs, test/air-vnode new file, out report); LF; src zero node: imports (verified by grep).

## Verification

- Directed (this worktree, pure Node 20): `node --test test/air-vnode/*.test.mjs` — 260 pass / 0 fail exit 0; `node --test test/air-style/*.test.mjs` — 327 pass / 0 fail exit 0; `node --test test/air-input/*.test.mjs` — 179 pass / 0 fail exit 0. No Chrome/cargo/npm install used.
