# M583 air-vnode gap study: VirtualDocument / vnode DOM semantics

Scope read: `audit/src/air-vnode/{nodes,document,query,events,html-parser,serialize,style,helpers,html-builder,index}.mjs` + 9 test files. Baseline: `node --test test/air-vnode/*.test.mjs` = 187 pass / 0 fail (exit 0). Probes were run from throwaway OS-temp scripts (Node, no browser; not committed) — the probe outputs are quoted in the table below.

## Surfaces mapped

- **innerHTML/parsing** (`nodes.mjs` innerHTML/innerText/outerHTML/insertAdjacentHTML, `html-parser.mjs`): doctype/PI skip, comments, quoted/unquoted/boolean attrs, void tags, rawtext (`script`,`style`) vs RCDATA (`textarea`,`title`), SVG context + `foreignObject`, misnested/stray/EOF tolerance. No HTML5 implicit-close rules (documented simplification, after `<p>` nests).
- **class/style/attribute sync** (`nodes.mjs` `_setAttrRaw`/`_removeAttrRaw`, `style.mjs`): `_attrs` is single source; `classList`/`className`/`style`/`dataset` all reflect into it; `attributes` is a Map view forwarding writes to `setAttribute`.
- **image loading cache** (`nodes.mjs` `requestImageLoad` + `document.mjs`): doc-level `_imageCache`/`_imageInflight`, in-flight dedup, seq-guard against stale results, failure clears loaded state so same-src re-set retries, `getDecodedImage`/`getDecodedImageFor`/`setDecodedImage` API.
- **events** (`events.mjs`): full capture/at-target/bubble, passive `preventDefault` suppression, `once` removed before callback, `signal` abort unbind, handler-property interleaving, defaultView host delivery.
- **query selectors** (`query.mjs`): tag/`#id`/`.class`/`[attr op]`/`*`, combinators, `:not(simple)`, structural + many state pseudos; `SelectorSyntaxError` on bad syntax, valid-but-unimplemented returns no-match. Document-level single-`#id` `querySelector` uses the id index fast path.

## Confirmed gaps (probe evidence)

| # | Gap | Probe | Sev | Fixable in scope |
|---|-----|-------|-----|------------------|
| G1 | Duplicate attributes: last wins; HTML spec / browsers keep FIRST (`<span id=a id=b>` -> `id=b` here, `a` in browsers) | `dup-attr id => b` | med | **yes** |
| G2 | Self-closing `/>` honored for non-void HTML (`<div/>after` closes immediately; HTML ignores the slash on non-void/foreign HTML elements) | `selfclose-div` children `DIV,#text` | med | no — fix attempted, then reverted: pre-existing test `parser handles void tags, self-closing and comments` locks the tolerant behaviour (`<custom/>tail`), and the mission requires pre-existing tests/semantics unchanged. Retained as deliberate tolerance; revisit only with a contract decision + test update |
| G3 | `style` cssText split on `;` breaks `url(data:...;base64,...)` values (loses everything after first inner `;` per declaration) | `bg=url(data:image/png` | med | **yes** (top-level split respecting parens/quotes) |
| G4 | `attributes` Map view is case-sensitive raw key lookup; `getAttribute('ID')` normalizes to lowercase, so `attrs.get('ID')` misses while `attrs.get('id')` hits | `attrs.get(ID) => undefined` | low | **yes** (canonicalize key in view get/has/delete/set) |
| G5 | `setProperty` priority `'IMPORTANT'` (uppercase) ignored; browsers normalize case-insensitively | `prio=` empty | low | **yes** |
| G6 | Numeric character refs: `&#0;` yields U+0000 (spec: U+FFFD), surrogate `&#xD800;` yields lone surrogate (spec: U+FFFD); noncharacter/CR-as-literal also unhandled | `"\u0000\ud800..."` | low | **yes** (map 0/surrogate/>0x10FFFF to U+FFFD) |
| G7 | Common structural pseudos unimplemented, silently no-match: `:first-of-type`, `:last-of-type`, `:nth-of-type`, `:nth-last-of-type`, `:only-of-type`, `:empty`, `:root`, `:scope` | all `undefined`/`0` | med | **yes** for `-of-type`, `:empty`, `:root`, `:scope` (scoped-element only); `:has`/`:is` stay unsupported |
| G8 | `VEvent.composedPath()` missing (returns `undefined`); `getElementsByTagName`/`getElementsByClassName` return static arrays, not live lists | `composedPath => undefined`, live-list stays 1 | low | path: **yes** (capture path during dispatch); live lists: no (array contract used by callers) |
| G9 | `cloneNode` of a loaded `img` drops natural size/complete/decoded state (clone reports incomplete 0x0; spec clones constructed state incl. current src + natural dims) | `cloneComplete=false cloneNat=0x0` | low | **yes** (copy image surface fields) |
| G10 | `setAttributeNS`/`getAttributeNS` absent; `<template>.content` absent; SVG `<![CDATA[...]]>` dropped entirely | `undefined` x3 | low | no (namespace/template model is larger; CDATA only matters for well-formed XHTML input; follow-up mission proposed) |
| G11 | `<br>` can hold children; serialization silently drops them (`outer=<br>` while `inner=x`) | `void-children` | low | document only (void-child rejection is a breaking-behaviour risk for tolerant callers) |

Severity key: med = divergent behaviour likely hit by compiled-game DOM; low = edge/tooling surface.

## Fix decision (Phase 2)

Implement G1, G3–G7 + G8 path + G9, all additive/localized inside `audit/src/air-vnode/**`: parser dup-attr first-wins, style top-level `;` split + priority case-fold, attributes-view key canonicalization, entity U+FFFD mapping, `-of-type`/`:empty`/`:root`/`:scope` pseudos, `composedPath`, img clone surface copy. G2 attempted then reverted (see table); G10/G11 documented as follow-up scope, no code. Every existing exported signature unchanged.

## Callers (read-only check)

Actual importers of `air-vnode` (grep over `audit/src` for `air-vnode`, re-verified): `air-assembly/assembly.mjs` (html-builder), `air-canvas-host` (comment only — canvasBackend hook contract), `air-input/{bridge,hit-test}.mjs` (events / tree walk), `air-layout/js-layout.mjs` (comment only), `air-svg/{registry,serialize}.mjs` (helpers), `air-texture/image-resource-uploader.mjs` (comment only), `air-web-boot/{boot,doc-sync,resources}.mjs` (html-builder / nodes / serialize), `air-webhost/{events,host,media,scripts}.mjs` (event system). `dom-bridge`, `air-style/selector.mjs`, `ir-loader/load-template.mjs`, `reconcile*` and `template-matcher/selector.mjs` contain no `air-vnode` reference and do not import this module. None of the importers depend on duplicated-attribute last-wins, HTML `/>` closing, or static query lists in a way these fixes would break; `-of-type` support only turns current no-matches into correct matches. Downstream suites run after the fixes: `air-canvas-host`, `air-input`, `air-layout`, `air-svg`, `air-texture`, `air-web-boot`, `air-webhost`.
