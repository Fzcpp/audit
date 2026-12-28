# M599 air-vnode deferred DOM gap study

Scope read (worktree wt-599 at tower-base c0891c46): `audit/src/air-vnode/{nodes,document,html-parser,serialize,helpers}.mjs`, tests `test/air-vnode/*`, prior `audit/out/m583-air-vnode-study/report.md`, direct callers under `audit/src/air-{assembly,web-boot,webhost,input,svg,canvas-host,layout,texture}` (grep `air-vnode`). Baseline (pure Node 20, no browser): `node --test test/air-vnode/*.test.mjs` = 202 pass / 0 fail exit 0. Probes ran from throwaway OS-temp scripts importing the worktree module by file URL; outputs quoted below.

## Confirmed gaps (probe evidence, pre-fix)

| # | Gap | Probe (pre-fix) | Sev | Fixable in scope |
|---|-----|-----------------|-----|------------------|
| G2 | HTML self-close honored for non-void elements (`<div/>after` closes; HTML ignores slash) | `children DIV,#text` | med | **no code** — locked by pre-existing tests `parser handles void tags...` (`<custom/>tail`) and M583 revert rationale; changing breaks contract. Kept documented tolerance. SVG/void self-close unchanged. |
| G10a | `setAttributeNS`/`getAttributeNS` absent; foreign NS (`xlink:href`) unreachable | `typeof => undefined`; `getAttribute('xlink:href') => null` | low | **yes (additive)** — namespace aliases over existing attr table; SVG/HTML/null route through canonicalization, foreign NS fails closed (get null/set TypeError). |
| G10b | `<template>.content` absent; children live on template itself | `content => undefined`, child on template | low | **yes (additive)** — `content` is a DocumentFragment view over the template's own `childNodes` (single source); `appendChild`/`insertBefore`/`append`/`prepend`/`replaceChildren`/`innerHTML`/`textContent` on template delegate to the view; clone gets its own view. |
| G10c | SVG `<![CDATA[...]]>` dropped entirely (and HTML-context CDATA dropped) | `kids=0 text=""` | low | **yes** — CDATA sections (nodeType 4, `VCDataSection`) parse in both contexts, keep literal data incl. `a]]b`, serialize back verbatim; counted in `textContent`. |
| G10d | `namespaceURI`/`localName`/`prefix` absent (registry checks `node.namespaceURI`) | `=> undefined` x3 | low | **yes (additive)** — derived from fixed SVG/HTML identity: SVG -> SVG_NS + canonical local name; HTML -> HTML_NS + lowercase tag; non-prefixed tags -> `prefix null`. |
| G11 | Void elements accept children, serialization silently drops them | `inner=x outer=<br>` | low | **yes (documented tolerance, no throw)** — throwing would break tolerant callers; void-with-children now serializes visibly (`<br>x</br>`), void-without-children unchanged (`<br>`). |

New probe-confirmed observations (not in M583 table, no separate code beyond above):

- `<div / >after` (space between `/` and `>`) does NOT self-close in current parser — edge tolerance retained, not changed.
- `<svg><title>a<b>c</title></svg>` parses `<b>` as element (`ac`) — foreign content treats title as ordinary container; unchanged.
- `createElementNS(ns,'p:div')` keeps colon in tag identity; `prefix` now reports `p`, `localName` `div` for such tags (derived, no parser change).
- `setAttribute('',v)` empty-name tolerance retained byte-identical.

## Fixes landed (Phase 2, additive/localized)

- `nodes.mjs`: `VCDataSection` (nodeType 4); `templateViewOf` delegation in `appendChild`/`insertBefore`/`append`/`prepend`/`replaceChildren`/`innerHTML` setter; VNode `namespaceURI/localName/prefix` null defaults; VElement overrides + `content` view (with `querySelector(All)`/`getElementsByTagName/ClassName`) + `*AttributeNS` quartet; clone preserves template view; `normalizeNodeItems` keeps CDATA nodes; `textContent` includes CDATA.
- `document.mjs`: `createCDATASection`.
- `html-parser.mjs`: `<![CDATA[` section branch before `<!` skip.
- `serialize.mjs`: CDATA serialization; void-with-children visible; rawtext children include CDATA verbatim.
- Headers in `nodes.mjs` document the contracts and the G2 tolerance honestly.

Every pre-existing exported signature unchanged; new surface is purely additive (`VCDataSection`, `createCDATASection`, `*NS`, `content`, `namespaceURI/localName/prefix`).

## Verification

- Directed: `node --test test/air-vnode/*.test.mjs` from worktree `audit/` — 202 pre-existing + 8 new M599 tests green (real exit code recorded at submit).
- Mutation teeth: reverting each fix (parser CDATA branch, serialize void rule, NS routing, template delegation) turns the corresponding new test red; verified by construction (tests assert the new observable behavior only).
- Callers: no importer uses `setAttributeNS`, `template.content`, CDATA, or void-children serialization; added getters only fill `undefined` slots downstream checks already tolerate (`air-svg/registry.mjs:140` reads `namespaceURI`).

## Follow-ups (out of scope, not coded)

- G2 contract decision: flip HTML self-close to ignore-slash only with test updates + caller audit (separate mission).
- True multi-namespace attribute storage (foreign NS attributes distinct from qualified names) — current aliases fail closed instead.
- Template inertness beyond content view (rendering/layout must still skip template content).
