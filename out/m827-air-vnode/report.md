# M827 air-vnode follow-ups wave20 (from M798/M751 reports)

Scope read (wt-827, base tower-base-20261224): audit/src/air-vnode/*.mjs,
test/air-vnode/*.test.mjs incl. m751/m798 gap reports,
out/m751-air-vnode/report.md + out/m798-air-vnode/report.md.
Baseline (pure Node, no Chrome/cargo): `node --test test/air-vnode/*.test.mjs`
before fixes = 332 pass / 0 fail.
Evidence tags: [code] static, [probe] executed pre/post-fix, [spec] WHATWG
HTML/DOM + Selectors L4 + CSS Backgrounds 3.

This wave probed the documented follow-up surfaces left by M751/M798 and the
simplified stubs still in `src/air-vnode`, reproduced each gap with a pre-fix
probe (`out/m827-air-vnode/probe.mjs`, gitignored scratch not committed), and
fixed the concrete in-scope ones with focused tests.

## Confirmed gaps (pre-fix probes) and disposition

| # | Gap (file) | Probe evidence | Sev | Fix |
|---|---|---|---|---|
| F1 | Radio-group exclusivity required a form owner [code+probe]: ownerless `b.checked=true` left `a` checked; detached pairs likewise. M798 report deferred ownerless grouping to "its own probe-backed mission". | `a.checked=true` after `b.checked=true` (spec: same tree root + same name + null owner still forms a group). | med | YES (`nodes.mjs` `enforceRadioGroupExclusivity`): owner key = `formOwnerOf(el) ?? null`; same-root scan now groups ownerless members, form-owned members of the same name stay separate; unnamed/checkbox still skipped. Superseded comment in m798 test updated. |
| F2 | Week `valueAsNumber`/`valueAsDate` always NaN/null; month/week `valueAsDate` setters were silent no-ops [code+probe]: `2020-W53` read null, `month.valueAsDate=Date` left value unchanged. | week valueAsNumber=null (expected 1609113600000, ISO Monday 2020-12-28 UTC). | med-low | YES (`nodes.mjs`): `isoWeekMondayMs` (Jan-4-anchored W01 Monday) + `isoWeekStringFromMs` (Thursday-anchored ISO year/week); `parseDateValueMs` week branch; setters accept month (`YYYY-MM`) and week (`YYYY-Www`) via UTC fields. Invalid/non-Date writes still ignored. |
| F3 | Leap second rejected [probe]: `time=12:00:60` sanitized to '' (HTML valid time string allows :60; browsers keep the string, parse 60→59). | time `12:00:60` → '' pre-fix. | low | YES (`nodes.mjs`): `isValidTimeString` seconds ≤60; `parseDateValueMs` folds 60→59 for time/datetime-local numeric results (string kept verbatim). |
| F4 | `<object>` missing from disableable set [probe]: `object[disabled].matches(':disabled')=false`. | object :disabled=false (spec: object is disableable). | low | YES (`query.mjs` `DISABLEABLE_TAGS` += `object`). |
| F5 | `:lang()`/`:dir()`/`:link`/`:any-link`/`:local-link` unimplemented (parsed unsupported → always null/false) [code+probe]. | `p:lang(en)=false`, `lnk:link=false`, `b:dir(rtl)=false`. | low | YES (`query.mjs`): parse `:lang(arg)` (ident or string, empty → SelectorSyntaxError) and `:dir(ltr\|rtl)` (other → syntax error); matching walks nearest `xml:lang`/`lang` ancestor (case-insensitive prefix) and `dir` chain (auto: first strong char, simplified); `:link`/`:any-link` = a/area/link with href present (unvisited口径; `:visited` stays `_pseudo`-forced only), `:local-link` additionally requires fragment/relative href. Also added to STATE_PSEUDOS (argument-bearing forms now validated like other state pseudos). |
| F6 | `background` shorthand stored opaque [code+probe]: after `background: url(...) … / cover #00f`, all 9 longhands read ''; only the raw shorthand string round-tripped. M798 deferred it. | backgroundColor/Image/Position/Size/Repeat all ''. | med | YES (`style.mjs` + `style-grammar.mjs`): `background` registered in SHORTHAND_LONGHANDS (9 longhands); `expandBackgroundValue` splits top-level commas into layers (color only in the final layer), classifies image/position[/size]/repeat/attachment/origin/clip/color tokens (glued `pos/size` and spaced `/` forms; 1–4 token positions incl. offset forms; initials filled: transparent / 0% 0% / auto / repeat / scroll / border-box / none); `_synthesizeShorthand` re-composes per layer with short-list repetition and initial-component elision; `cssText` serializes as one `background: …` entry when all 9 longhands are present at one priority (entries stay longhands for length/item). Grammars registered for backgroundImage/Position(X/Y)/Size/Repeat/Attachment/Origin/Clip (initial values covered by the m697 INITIAL_VALUES table, extended). Invalid declarations drop wholesale, preserving prior entries (same contract as border/gap). |

Probed correct, no change (evidence kept in probe output): option selectedness
in a `size=2` select with optgroup children already `-1` and drops to `0` at
`size=1` (G5); invalid calendar month/day, hour 24, week W00 already sanitize
to '' (G6); `stepMismatch` already flags (G8); HTMLOptionsCollection
append-at-length / `select.add` foreign-before tolerance and range clamping
remain the documented vnode choices from M751/M798 and were left untouched.

Not fixed (documented): `:visited` stays `_pseudo`-forced (browsing history is
not modelled); `:dir(auto)` uses a simplified first-strong-character heuristic
(Unicode bidi classes not modelled); `background` multi-layer values with
`var()` keep the existing dynamic pass-through (expanded tokens are not
per-token validated, consistent with border/gap).

## Fixes landed (additive/localized, in scope)

- F1/F2/F3 (`nodes.mjs`): ownerless grouping (owner key null-normalized);
  `isoWeekMondayMs`/`isoWeekStringFromMs`; week branch in
  `parseDateValueMs`; month/week in the `valueAsDate` setter; leap-second
  `:60` in `isValidTimeString` + 60→59 fold; header notes updated.
- F4/F5 (`query.mjs`): `object` in DISABLEABLE_TAGS; `:lang`/`:dir` parse +
  match branches; `:link`/`:any-link`/`:local-link` in STATE_PSEUDOS + match
  branches; header notes updated.
- F6 (`style.mjs`): background in SHORTHAND_LONGHANDS; `splitTopLevelCommas`,
  `isBgPositionToken`, `expandBackgroundValue`; background branch in
  `_synthesizeShorthand` and in `serializeEntries` (cssText shorthand display);
  header notes updated. (`style-grammar.mjs`): background longhand grammars.
- Tests: new `m827-gap-fixes.test.mjs` (8 tests); m697 INITIAL_VALUES extended
  with the 9 background longhand initials; m798 stale ownerless comment updated.

## Tests

- New `audit/test/air-vnode/m827-gap-fixes.test.mjs` (8 tests): ownerless
  grouping (in-document, detached holder, attribute path, cross-owner
  isolation); week valueAsNumber/valueAsDate + month/week setters (+ invalid
  writes ignored); leap-second matrix; :lang/:dir (prefix, nearest-wins,
  syntax errors); :link/:any-link/:local-link matrix (+ syntax error);
  object disableable; background expand/synthesize (layered, glued/spaced
  slash, 4-token offsets, boxes, invalid-drop, clearing, partial-edit);
  background multi-layer + non-final-color rejection + attribute/cssText paths.
- Mutation teeth: reverting the owner-key null-normalization turns F1 red;
  removing the week branch turns F2 red; tightening seconds back to ≤59 turns
  F3 red; removing `object` from DISABLEABLE_TAGS turns F4 red; removing the
  lang/dir/link branches turns F5 red; removing the background registration /
  synthesis turns F6 red (longhands read '').

## Verification (pure Node, this worktree)

- Directed: `node --test test/air-vnode/*.test.mjs` — **340 pass / 0 fail exit 0**
  (332 baseline + 8 new).
- Neighbours: air-style 399/399, air-layout 488/488, air-canvas-host 276/276,
  air-sample-runner 190/190, air-render 205/205 exit 0; air-input 259/261 and
  air-web-boot 301/302 show single wall-clock perf-guard failures
  (`m618` 1200-node hit-test budget; `m566` timer-frame <25ms budget) and
  air-webhost 273/273 on re-run — each isolated re-run and the stash A/B
  (changes stashed → same m566 failure at 48.88ms/67.90ms on base) show these
  are pre-existing timing noise on this host, not M827 regressions. A
  `serializeEntries` fast gate (skip background synthesis attempt when no
  `backgroundImage` entry exists) keeps the hot path at one `some()` scan.
- Hygiene: `test/air-vnode/hygiene.test.mjs` green within the 340 (no `node:`
  imports in runtime sources). No Chrome/cargo used. Full `npm test` not run
  (directed module suites per mission scope; touched surface is air-vnode
  nodes/query/style, covered above plus neighbours).
- Scope hygiene: only `audit/src/air-vnode/{nodes,query,style,style-grammar}.mjs`,
  `audit/test/air-vnode/{m827-gap-fixes (new),m697-gap-fixes,m798-gap-fixes}.test.mjs`,
  `audit/out/m827-air-vnode/report.md` touched; probe scratch under
  `audit/out/m827-air-vnode/` left uncommitted (out/ is gitignored); LF kept.
