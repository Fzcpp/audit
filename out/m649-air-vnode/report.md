# M649 air-vnode follow-ups: tables, entities, collections, serialization

Scope read (wt-649, base tower-base-20261224): audit/src/air-vnode (10 files),
all 13 test files under audit/test/air-vnode/, M633 + M614 reports
(audit/out/m633-air-vnode/report.md, audit/out/m614-air-vnode/report.md).
Baseline pure Node (no browser/chrome, no cargo, no install):
`node --test test/air-vnode/*.test.mjs` = 227 pass / 0 fail exit 0.
Evidence: [code] static, [probe] executed (throwaway script, deleted after use).

## Confirmed gaps (pre-fix probes)

| # | Gap (file:line) | Probe evidence | Sev | Fixable in scope |
|---|---|---|---|---|
| T1 | Table foster parenting absent (html-parser.mjs append/top only): stray text/elements inside table/tbody/tr stay inside. | `<table>hello<tr>` keeps text inside table; `<table><div>` too | med | NO: parser rewrite with spec foster algorithm; high regression risk; zero <table> tests/callers. Own mission. |
| T2 | Implied end tags absent (html-parser.mjs header "known simplification"): `<p>one<p>two`, `<li>`, `<td>`, `<option>`, `<dt>`-`<dd>` nest. | `[probe] p/li/td/option/dt-dd nested` | med | YES localized (done): rival-start closeImplied with per-rule scope barriers + repeat scan; see below. |
| E1 | Named entities beyond the M633 core (24) stay literal: `&Tab;`, `&euro;`, `&alpha;`, `&eacute;`, `&colon;`, ... [probe]; legacy no-semicolon forms beyond 13 names (`&eacute`, `&frac12`, `&notit;`). serialize.mjs NAMED/LEGACY tables. | `&Tab;x` literal pre-fix | med | YES localized (done): +279 semicolon names (Latin-1 incl. all legacy twins, Greek/math core, ASCII punctuation, `&Tab;`/`&NewLine;`) + full 106-name legacy set; multi-cp names stay literal. |
| E2 | Bogus refs (`&unknown;`, `&#;`), NUL/surrogate FFFD, C1 remap already correct [probe+code]. | M633-verified, re-probed | — | no gap. |
| C1 | `document.forms/images/links/anchors/embeds/plugins/applets/scripts` absent (`typeof undefined` x8) [probe]. | probe | low | YES additive (done): static Array getters via makeNodeList (id/name namedItem free). |
| C2 | `form.elements` / `form.length` absent [probe]. | probe | low | YES additive (done): listed controls (button/fieldset/input/object/output/select/textarea) owned by nearest ancestor form; `form=` attr association not modelled. |
| C3 | `classList.supports()` absent [probe]; M633 deferred. | probe | low | YES additive (done): `forced-colors` only, else false, never throws. |
| S1 | NBSP serializes as raw U+00A0 byte, not `&nbsp;` [probe]: `a&nbsp;b` parses to U+00A0 but innerHTML emits the raw byte. Browsers emit `&nbsp;`. serialize.mjs escapeText/escapeAttr. | probe | low | YES localized (done): both escapers map U+00A0 -> `&nbsp;`; round trip byte-stable. |
| S2 | Other serialization normalization OK [probe]: `<`/`>`/`&` in text, `&`/`"` in attrs, void/close-tag emission, RCDATA escaping all match prior contract. | probe | — | no gap. |

## Fixes landed (Phase 2, additive/localized, in scope)

- T2 html-parser.mjs: IMPLIED_CLOSE_ON rivals (li, dt/dd, option/optgroup,
  td/th, tr, thead/tbody/tfoot) + P_CLOSING block set closing an open `<p>`;
  per-rule scope barriers (list-item/table/button scopes approximated via
  nearest-barrier ancestor); repeat scan so one start closes cell+row /
  row+section; `template` always stops the scan; HTML context only (SVG
  subtrees unchanged, foreignObject HTML again). Foster parenting (T1)
  deliberately unchanged: stray table content still stays in place.
- E1 serialize.mjs: entityTable() builds null-prototype frozen tables from
  code points; semicolon set 24 -> 303 names (core 24 + 156 symbol/Greek/
  Latin/ASCII + 123 remaining Latin-1/alias incl. every legacy twin);
  legacy no-semicolon set 13 -> 106 (full HTML table), longest-first
  pre-sorted; in-attribute guard unchanged (now covers the wider set).
  Multi-code-point names and the remaining ~1900 names stay literal.
- S1 serialize.mjs: escapeText/escapeAttr append `.replace(/\u00a0/g,'&nbsp;')`.
- C1 document.mjs: `_elementsByTagList` + forms/images/embeds/plugins/
  applets/scripts getters; links = a/area with href; anchors = a with name.
- C2 nodes.mjs: `formElementsOf` walk (nearest-owner-form) + `elements` /
  `length` getters on form only (undefined elsewhere, matching probe).
- C3 nodes.mjs: classList.supports (forced-colors only).

## Deferred (no code, needs own missions)

- T1 foster parenting: full spec algorithm + corpus; interacts with T2
  barriers; zero current callers/tests (grep).
- Live HTMLCollection for getElementsBy*/children (M583 G8, M614 N1, M633
  N1): breaking Array contract; needs caller migration audit.
- Remaining named entities (~1900 incl. multi-code-point): table-only
  extension when a caller needs them; each name is data, not logic.
- `<a>`/`<button>` adoption-agency implied closes, `form=` association,
  RadioNodeList for repeated control names in form.elements.namedItem.

## Self-review

1. Mission mapped: tables (T2 done, T1 deferred with reason), entities
   (E1 done), collections (C1-C3 done), serialization (S1 done, S2 verified).
2. Edge matrix in tests (m649-gap-fixes.test.mjs, 9 tests): nested lists,
   button scope, foreignObject, cell+row repeat close, already-closed
   idempotence, unknown/multi-cp entities literal, in-attribute guard on
   the wider legacy set, NBSP text+attr round trip, non-form elements
   undefined, supports null/empty, supports whitespace-trim.
3. Anti-quadratic: implied-close scan is stack-depth bounded per start tag
   (5k li/assert <2s); entity decode remains one linear indexOf pass over
   longer tables (longest-first legacy list pre-sorted once at load).
4. Backward compat: 227 pre-existing tests green unchanged; entity additions
   only widen decoding (previously-literal strings now decode — spec);
   NBSP emission changes bytes only for documents already containing U+00A0
   (re-parse identical); collections are new getters; `elements`/`length`
   return undefined off-form (no existing surface altered).
5. Mutation teeth (spot-checked, restored green): alpha cp flip, NBSP
   emitter break, li-rival swap each turn exactly their assertions red.
6. Headers accurate: html-parser.mjs header now describes implied closes;
   serialize.mjs comments state table sizes/boundaries; nodes/document
   comments state the new surface. M633 report lines remain as history.
7. Hygiene: only scope paths touched (src/air-vnode 4 files, test/air-vnode
   1 new file, this report); LF; src zero node: imports (hygiene green).

## Verification (directed, real exit codes)

- `node --test test/air-vnode/*.test.mjs` — 236 pass / 0 fail exit 0
  (227 pre-existing + 9 new M649).
- Consumers re-run green exit 0: air-input + air-web-boot + air-layout
  (704), air-svg + air-webhost + air-assembly + air-style + air-texture
  (1053) — no regression from parser/entity/serializer changes.
