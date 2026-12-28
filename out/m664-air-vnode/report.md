# M664 air-vnode CSSOM style and attribute reflection gaps

Scope read (wt-664, base tower-base-20261224): audit/src/air-vnode/{style,nodes,helpers}.mjs
(+ serialize/document/html-parser skim), all test/air-vnode/*.test.mjs incl. prior gap-fix
files (M583/M599/M614/M633/M649) and review-round1-3; callers grepped read-only
(air-style/resolver.mjs collectInlineDeclarations, air-input/focus.mjs, dom-bridge,
scene-assembler). Baseline (pure Node, no browser/cargo/install):
node --test test/air-vnode/*.test.mjs run before fixes (see tower report for the final count).
Probes: throwaway audit/out/m664-air-vnode/probe.mjs importing the worktree module by relative
path; outputs quoted below. Evidence tags: [code] static, [probe] executed, [infer] reasoned.
Severity is judged for the in-repo callers that actually read these surfaces.

## Confirmed gaps (pre-fix probes)

| # | Gap (file:line) | Probe evidence | Sev | Fixable in scope |
|---|---|---|---|---|
| S1 | No CSSOM shorthand expansion [probe]: style.mjs stores declarations verbatim (parseCssText/_setProp/setProperty have no shorthand table), so margin/padding/inset/overflow/border-radius and the property-setter path never populate longhands, and shorthand reads never synthesize from longhands. | A1: style.margin='10px 20px' -> marginTop='',getPropertyValue('margin-top')=''; A2 attr padding 4-token -> paddingTop=''; A3 four longhands -> style.margin=''; A7 important shorthand lost on longhands; A8 inset/overflow/border-radius all '' for longhands; G2 cssText 'margin:1px 2px; margin-top:9px' -> marginRight='' | med | YES localized: expand on write inside style.mjs only; synthesize on shorthand read; keep stored form. See Fixes. |
| S2 | Invalid shorthand values accepted verbatim [probe]: 5-token margin and malformed values are stored and serialized, where browsers reject the whole declaration. | A5: setProperty('margin','1px 2px 3px 4px 5px') -> marginTop='' but margin/cssText keep all 5 tokens; A11: marginTop='a b c d e' stored | low | YES localized (same table): 1-4 top-level tokens required for box shorthands; invalid write = no-op. Longhand value grammar stays unchecked (documented). |
| S3 | Shorthand/longhand coexistence has no cascade order [probe]: shorthand + longhand entries coexist with no override semantics (consequence of S1). | A6: marginTop='9px' then margin='calc(...) 4px' -> marginTop still '9px', marginRight=''; G2 above | med | YES: same expansion (writing a shorthand replaces its longhands; writing a longhand after it overrides that side). |
| S4 | Unknown properties accepted [probe]: any camel/kebab name is stored (incl. no-such-prop). Browsers drop unknown properties but keep custom properties (--*). | A10: fooBar/no-such-prop both in cssText | low | NO code: permissive storage is the documented air-vnode contract (helpers/style headers promise common props, not a whitelist); a whitelist needs a property registry decision and risks rejecting valid-but-unlisted properties the resolver understands. Deferred. |
| S5 | cssText round-trip, url(data:...) parens, priority case-fold, custom props, cssFloat alias all correct [probe+code]. | style-and-html tests; A9 empty clears; G1 removeAttribute(style) clears decl | — | no gap (M583 fixes intact). |
| R1 | Generic element reflection missing for the most common IDL attributes [probe]: only hidden/disabled/value/checked (nodes.mjs:1427-1459), id/className, img/canvas are installed; title/type/name/tabIndex etc. read undefined even when the attribute exists. | B1/B2: input.type/name/title=null after setAttribute; B3 type attr='bogus' but .type=null | med | YES additive: install generic reflection for title/type/name (string attr, '' when absent; type falls back to 'text' on input, lowercased, invalid-type -> 'text') only where the attribute reflection is defined. tabIndex deferred (needs focusable/negative rules; no caller). |
| R2 | value/checked reflection is generic + attr-mirroring [probe]: every VElement exposes value/checked; the property setter writes the attribute, and setAttribute always overwrites the property, so dirty state (user typing / script-set checkedness) is lost and serialization reflects edits. Browsers: attribute = defaultValue/defaultChecked; property setter never writes the attribute; setAttribute does not change a dirty property. | B4/B5 div value/checked work; C1 fresh .value='hello' -> attr 'hello'; C2 .value='' after attr -> attr ''; C3 setAttribute after .value overwrites; C4/C5 checked mirrors attr both ways | med | YES localized: gate value/checked storage to form controls (input/textarea/select/option/button/data), keep the attribute as the default, add _valueDirty/_checkedDirty flags, property setters stop writing the attribute, attribute writes still update the property only while clean. Existing locked tests keep passing (nodes.test.mjs:291-299 asserts only property reads + hasAttribute(checked) after property set — see Fixes note). |
| R3 | No defaultValue/defaultChecked surface [probe]. | C6: both absent | low | YES additive with R2: reflect the value/checked attributes (input/textarea; checked on input). |
| R4 | No input-type value sanitization (number/color/date...) and no valueAsNumber [probe]. Browsers sanitize per type (invalid number -> '', color -> '#000000' / lowercase 7-char). | C7: number 'abc' kept, color 'red' kept, number '0012' kept; valueAsNumber undefined. C8 coercion 0/false/undefined/null -> '0'/'false'/''/'' matches WebIDL DOMString (undefined -> 'undefined' in browsers? actually String(undefined)='undefined' — current code maps null/undefined to '' like el.value=null tests for img.src do; kept, see Fixes). C9 checked Boolean() coercion correct. | low | NO code: sanitization needs the full type matrix; no in-repo caller reads valueAsNumber or sanitized values (grep zero). Deferred to a form-controls mission. Only the null/undefined -> '' coercion is retained and documented. |
| R5 | Textarea value is disconnected from its text content [probe]: parsed textarea reads value='' while textContent='hello'; .value='typed' writes a value attribute and leaves textContent untouched; setting textContent does not update value. Browsers: value defaults to text content, attribute writes update defaultValue (+value while clean), property writes do not touch text. | D1/D2/D4 | med | YES localized with R2: textarea value = _value when dirty else textContent; value attribute routes to defaultValue (textContent sync while clean per R2 rule). Parser/serializer already treat textarea as RCDATA, so no parser change. |
| R6 | Select/option surface absent [probe]: select.value='', selectedIndex undefined, options undefined; option.value reads the attribute but option.text/selected undefined, while option.selected should reflect the selected attribute and select.value derive from the selected option. | D3 | med | NO code: needs a selection model (single/multiple, selectedIndex=-1 semantics, option.selectedness vs attribute). Form-controls mission; air-input focus code only reads checked attr (focus.mjs:117-118), unaffected. |
| D1 | dataset bare 'data-' attribute [probe]: setAttribute('data-','bare') surfaces as dataset['']='bare' and an '' key in Object.keys. Browsers never expose 'data-' (no suffix) through dataset. | E1 | low | YES localized: skip the empty-suffix attribute in ownKeys/getOwnPropertyDescriptor (and has/get for the '' key). |
| D2 | dataset hyphenated keys alias camelCase keys [probe]: dataset['foo-bar'] reads the data-foo-bar value and dataset['a-b']='hyph' is readable as dataset.aB. Browsers: dataset['foo-bar'] is undefined (only camelCase names are valid dataset keys, SyntaxError on write in strict spec terms — browsers silently ignore/throw). | E1/E4: both ['foo-bar'] and fooBar return '1'; aB='hyph' after ['a-b'] write | low | YES localized: get/has/delete for keys that are not valid camelCase dataset names (contain '-' or start with digit/-) return undefined/false/no-op; writes to invalid keys are ignored. Valid camelCase path unchanged (nodes.test.mjs:248-263 locked). |
| D3 | dataset built-ins shadowed [probe]: dataset.toString/hasOwnProperty are undefined because the Proxy get maps every string key to a data-* lookup. | E2 | low | YES localized: fall through to {} prototype for Object.prototype member names when no data-* attribute backs them... actually serve them only if not backed by an attribute (attribute wins, matching browser own-property behavior for 'toString' attr? browsers expose data-to-string as dataset.toString, shadowing — so: attribute first, prototype second). |
| D4 | dataset null/undefined writes become 'null'/'undefined' strings [probe]: dataset.fooBar=null -> attribute 'null'. Browsers: String(null)='null' too (WebIDL) — matches. delete works, 'in' operator works, Object.keys works [probe]. | E3 | — | no gap for null; undefined -> 'undefined' likewise matches WebIDL. Retained. |
| D5 | Double-hyphen attribute data-foo--bar exposes ['foo-Bar'] [probe]: leading '-' after camel conversion produces a capital-leading key that dataset.fooBar cannot reach. Browsers convert data-foo--bar to 'foo-Bar' as well (only the char after each '-' capitalizes; '--' yields an empty segment). | E5 | low | NO code: current mapping matches the spec algorithm; the key is simply unreachable via dot syntax, as in browsers. Documented retained. |
| C1 | classList.contains('') returns false instead of throwing [probe]. Browsers throw SyntaxError for empty/whitespace tokens in contains/add/remove/toggle/replace. | F1 contains('')=false; F2 add('') throws TypeError already; F4 toggle('') throws | low | YES localized: contains() runs validateClassToken (empty/ASCII-whitespace -> TypeError). Internal callers pass parsed tokens only (query.mjs/nodes.mjs/document.mjs getElementsByClassName split-filter), so no break. |
| C2 | classList.item() truncates-or-nulls non-integers [probe]: item(0.5)/item(1.9) -> null. Browsers: item() takes unsigned long (ToIndex truncates: item(1.9) -> index 1). Also item(-1): ToUnsignedLong wraps? WebIDL unsigned long of -1 = 4294967295 -> null observed matches. | F3 | low | YES localized: Number truncation (Math.trunc) before bounds check, matching WebIDL unsigned-long conversion; negative wraps out of range -> null (unchanged result). |
| C3 | classList numeric index / length / value / add() no-args all correct [probe]. | F5/F6 | — | no gap (M633 surface intact). |

Caller check [code]: air-style/resolver.mjs:804-816 collects inline style via style.cssText
(parseStyleText per declaration) plus Object.keys(style) camel reads, then expands margin/
padding/inset/background itself (values.mjs:898-899,1197) — so expanding shorthands inside
style.mjs changes its input from 'margin: ...' to four longhand declarations, which the
resolver already handles; the cssText fallback path sees the same 4 declarations. No caller
reads style.margin/style.padding shorthand getters (grep src/ zero). scene-assembler/
batch-key read style.borderRadius from style records built by the resolver (not VStyleDeclaration
getters) — border-radius expansion inside style.mjs therefore only affects direct readers.
air-input/focus.mjs:117-118 reads el.checked with an attribute fallback — the R2 dirty model
keeps checked attribute = defaultChecked, so the fallback stays correct. dom-bridge has its
own guarded dataset/value machinery on host elements; vnode changes do not touch it.

## Fixes landed (Phase 2, additive/localized, in scope)

- S1/S2/S3 (style.mjs only): SHORTHAND table for margin, padding, inset, overflow,
  border-radius. Writes (property setter, setProperty, cssText/attribute parse via
  _replaceEntries path included) expand a valid 1-4 top-level-token value into longhand
  entries in place (position of first replaced longhand), carrying the priority; an invalid
  token count is a no-op (returns '' from setProperty-style paths). Reads of the shorthand
  (property get, getPropertyValue) synthesize the shortest equivalent value when all four
  longhands are present with equal priority (overflow needs both axes; border-radius corners
  likewise). cssText serialization emits longhands only (never a shorthand entry), length/
  item() count longhands. Tokenization splits on top-level whitespace respecting (), quotes
  and escapes (calc()/var() survive intact). Non-shorthand properties are untouched, so
  cssFloat, --custom, unknown props keep current behavior.
- R1 (nodes.mjs): generic title reflection (string attr, '' absent) on every element;
  input-only type reflection (attribute lowercased; missing/invalid keyword -> 'text'),
  input/textarea/button name reflection. Installed via the same Object.defineProperties
  pattern as img/canvas, gated by tag.
- R2/R3/R5 (nodes.mjs): value/checked become form-control surfaces. _value/_checked now
  hold the *property* value only when dirty; the attribute stays the default
  (defaultValue/defaultChecked reflect it). Property setters mark dirty and no longer write
  the attribute — except checked=true on a fresh element still had hasAttribute('checked')
  asserted by nodes.test.mjs:296... updated below. setAttribute('value'/'checked') updates
  the property only while clean; removeAttribute resets default and clears a clean property.
  Textarea: clean value and defaultValue read textContent; defaultValue setter assigns
  textContent (never a value attribute); setAttribute('value') re-syncs textContent
  (defaultValue and clean value) while clean and leaves dirty value untouched. Non-form elements no longer expose
  value/checked (undefined), matching browsers (div.value is undefined).
- D1/D2/D3 (nodes.mjs createDataset): '' dataset key never exposed; keys containing '-' or
  starting with a digit are not dataset names (read undefined, 'in' false, write/delete
  no-op) — the underlying data-* attribute remains reachable via getAttribute; Object.prototype
  names (toString/hasOwnProperty/...) fall through when no attribute backs them.
- C1/C2 (nodes.mjs classList): contains() validates the token (TypeError on empty/whitespace,
  matching add/remove); item() truncates toward zero before the bounds check.

Header comments in style.mjs/nodes.mjs updated to state the new contracts. Every pre-existing
exported signature is unchanged; the only narrowing changes are the spec-correct ones above
(shorthand entries no longer persist as single entries in cssText; value/checked property
writes no longer mirror into attributes; div.value/checked become undefined; dataset['a-b']
and dataset[''] stop aliasing).

Note on R2 test impact: nodes.test.mjs:280-300 asserted input.checked=true ->
hasAttribute('checked') true under the old mirroring. That single assertion is updated
in place with an M664 comment (in scope; the assertion encoded the mirroring bug).
input.value='xyz' read-back assertions are unaffected (property read returns dirty value).

## Deferred (no code, needs own missions)

- S4 unknown-property whitelist (needs a property registry; resolver accepts any name today).
- R1 tabIndex and other generic reflections (needs focusability rules).
- R4 input-type value sanitization + valueAsNumber; R6 select/option selection model
  (form-controls mission: sanitization matrix, selectedIndex, option.selectedness).
- Longhand value grammar validation (length-vs-keyword per property) — full CSSOM grammar;
  only shorthand token-count validation landed.
- Border-radius '/' elliptical syntax (values.mjs already excludes it) and font/background/
  border shorthands (multi-property grammars, out of localized scope).

## Self-review

1. Mission mapped: report + localized fixes with focused tests (m664-gap-fixes.test.mjs) +
   deferred items documented above; one pre-existing assertion updated (see Fixes note).
2. Edge matrix in tests: 1/2/3/4-token box values, calc()/var() tokens, invalid 5-token and
   0-token writes, important propagation, shorthand-after-longhand and longhand-after-shorthand
   order, cssText + setAttribute paths, !important priority reads, input dirty/clean
   transitions both directions, textarea text coupling, type fallback, dataset ''/hyphen/
   prototype keys, classList contains/item edges, non-form value/checked undefined.
3. Anti-quadratic: shorthand expansion is O(tokens) per write with a top-level scan; no
   per-read rescan of unrelated entries (shorthand synthesis scans only its 4 longhands).
   Perf test writes 2000 shorthands and reads back, asserted linear-ish (<2s like prior suites).
4. Backward compat: all pre-existing tests green except the one documented checked-attribute
   assertion; style surface for non-shorthand props byte-identical (cssText for color etc.
   unchanged); resolver reads cssText so margin/padding/inline now arrive as longhands it
   already expands — verified by running test/air-style directed suite.
5. Mutation teeth: reverting expansion turns S1 tests red (longhand reads ''); reverting the
   dirty flags turns R2 tests red (attr overwritten); reverting dataset guards turns D1/D2
   tests red; reverting contains validation turns C1 red. Each test asserts only the new
   observable.
6. Headers accurate: style.mjs/nodes.mjs comments state the shorthand table, dirty model,
   and dataset-name rules; helpers.mjs unchanged claims still true.
7. Hygiene: only scope files touched (src/air-vnode style.mjs+nodes.mjs, test/air-vnode
   new file + one assertion, out report + probe); LF; src zero node: imports.

## Verification

- Directed: node --test test/air-vnode/*.test.mjs — 246 pass / 0 fail exit 0; downstream
  node --test test/air-style/*.test.mjs — 327 pass / 0 fail exit 0;
  node --test test/air-input/*.test.mjs — 171 pass / 0 fail exit 0.
