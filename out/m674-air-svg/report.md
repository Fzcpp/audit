# M674 air-svg followups: paint fallback, use/href, percent, text

Scope: research-first + localized fix inside audit/src/air-svg/**,
audit/test/air-svg/**, this report under audit/out/m674-air-svg/.
Pure Node probes only (no Chrome/cargo/npm install; Node v24.15.0).
Baseline directed suite: 181/181 pass, exit 0 (node --test
test/air-svg/*.test.mjs). Prior reports: out/m634-air-svg/report.md,
out/m646-air-svg/report.md, out/m665-air-svg/report.md (predecessor).
Callers (read-only verified): sole production registry caller is
src/air-web-boot/boot.mjs:1442 with live style bridge
src/air-web-boot/images.mjs:474; direct serializeSvgNode/raster-cache
consumers pass optional resolveStyle.

## Confirmed gaps, severity, fixable in scope

| # | Area | Gap (evidence) | Severity | Fixable |
|---|------|----------------|----------|---------|
| P1 | paint server fallback (`fill`/`stroke` with `url(...) <fallback>`) | **Fixed this round.** 【代码实证】 Pre-fix `isSafeUrlAttrValue` (serialize.mjs:1014), `analyzeCssTokens` (:1036) and `sanitizeCssDeclarationValue` (:1087) rejected any non-fragment/non-data:image `url(...)` by returning null for the **entire** declaration. Authored `fill="url(https://ext/a.svg#g) #ff8800"` (or inline style / `resolveStyle` / `<style>` rule) lost both URL and fallback color, rendering initial black (or leaving an older paint like `fill="red"` in the resolveStyle case). `<style>` with `.cls{fill:url(https://ext/g) #ff8800}` was dropped whole, losing sibling rules too. Per SVG paint syntax `<paint> = <url> <color>? \| none`, when `<url>` is unusable the trailing fallback color is used. | Medium where icons/illustrations pair external paint servers with fallback colors; silent wrong fill or dropped class rules | **Yes — fixed this round** |
| P1b | paint fallback scope boundary (documented residuals) | 【代码实证】 `filter="url(https://ext/f.svg)"`, `marker-*`, `clip-path` are not paint servers and have no `<color>` fallback in SVG — dropping them is correct. Local `url(#missing) red` stays verbatim (browser resolves missing fragment then uses `red`; cross-subtree dangling is U1). `url( /*c*/ https://x )` (spaces inside unquoted `url()`) is a CSS Syntax `<bad-url-token>` that browsers also discard, so fail-closed drop is spec-correct. | Low (spec-aligned) | No code change |
| U1 | `use`/`href` cross-subtree target | 【代码实证】 Stands from M634/M646/M665: `<use href="#extIcon">` with `#extIcon` in a sibling sprite `<svg>` serializes verbatim as a dangling fragment (standalone `<img>` cannot reach another DOM subtree). Internal `#refs`, `xlink:href` (`xmlns:xlink` emitted when used), `<textPath href="#p">` and `<use>` on `<symbol>` serialize intact (probed); external `icons.svg#i` hrefs are stripped fail-closed. | Medium where SVG sprite `<use>` is used; silent empty glyph | No: needs target lookup scope + clone into `<defs>` + ID collision renaming (incl. `url(#id)`/`href="#id"` inside clone) + shadow paint spec. Cross-cutting design. |
| U2 | `<use>` shadow `currentColor` | 【代码实证】 Stands from M646 (`m646-font-residuals.test.mjs:57` pins document-order bake). Extra finding: with any `StyleResolver`, `normalizeResolved` for StyleRecord always emits `color` (serialize.mjs:1563) and the override loop writes `color="rgb(0, 0, 0)"` onto `<defs>` and `<path>` (probe output `<defs color="rgb(0, 0, 0)"><path ... fill="rgb(0, 0, 0)" color="rgb(0, 0, 0)"/>` even with zero rules), overriding `<use color="blue">` inheritance via :2038/:2060. | Medium where one target is reused at several colors | No: needs shadow-tree paint spec + revisiting StyleRecord `color` emission breadth + browser truth-check. |
| V1 | percent lengths / viewBox | 【代码实证】 Healthy per M600 G4 / M615 F1 decisions, re-probed. Root opts width/height bake px strings and drop conflicting inline width/height when opt or authored attr exists (`applyRootDim` serialize.mjs:1933, root filter :2088); authored `width="100%"` without opts stays verbatim (byte-identity tests pin this); string opts `width: '50%'` allowed by `normalizeDimOption` (:2127). Nested `<svg>`/`<rect>`/`<circle>`/gradient `%` preserved verbatim. Raster sizing `parseAttrSize` (raster-cache.mjs:112, registry.mjs:204) accepts unitless/`px` only: root `width="100%"` + viewBox falls back to viewBox size (40x20) and one-sided opts scale by viewBox ratio (`width:80` -> `80x40`); percent-only root without viewBox fails closed `BAD_DIMENSIONS` in raster-cache/registry instead of guessing px, while direct `serializeSvgNode` keeps `%`. | Low (documented decisions; production passes measured size or viewBox) | No code change (decisions stand) |
| T1 | `<text>` markup / attributes | 【代码实证】 Healthy for markup: `text`/`tspan`/`textPath`/`tref` allowlisted (:100); `textLength`/`lengthAdjust`/`startOffset`/`dx`/`dy`/`rotate`/`xml:space`/`font-size="..."` preserved; `currentColor` fill/stroke baked; local `textPath` `href`/`xlink:href` kept, external dropped with children kept; `%` font-size/lengths kept; `<style>` `@font-face` data:font URLs kept (M634/M646). | - | No code change |
| T2 | non-paint text/stroke stylesheet props (`font-family`/`font-size`/`font-weight`/`font-style`/`letter-spacing`/`text-anchor`/`stroke-dasharray`) from external stylesheets | 【代码实证】 Reproduced via production `createLiveSvgStyleBridge`: external `.lbl{font-family:MyFont;font-size:18px;stroke-dasharray:4 2;text-anchor:middle}` is present in `entry.effective`, but `PRESENTATION_PROPS` (serialize.mjs:131), `normalizeResolved` (:1560) and `readResolverCascaded` (:1741) only carry fill/stroke/color/opacity*/stop/flood/lighting/stroke-width, so external rules for these props never reach standalone output (inline `style` and `<svg><style>` do). Non-localized blockers: (a) `air-style` `INHERITED_PROPS` (resolver.mjs:277) omits `fill`/`stroke`/`stroke-dasharray` inheritance, and `entry.effective` **omits SVG presentation attributes** (probe: `<g font-size="12" fill="red">` gets `font-size` `20px` inherited from host `div` and no `fill`, because `collectInlineDeclarations` resolver.mjs:793 reads only `style`); baking `effective['font-size']` would emit `font-size="20px"` on `<text>` and clobber authored `font-size="12"` on `<g>`/element. (b) class-rule vs presentation-attribute cascade, `<use>` shadow tree and `em`/`%` user-unit context are not modeled for these props in `air-style`. | Medium where external stylesheets style SVG text fonts/dashes; inline/`<svg><style>` unaffected | No: needs SVG-aware computed-style/presentation-attr cascade in `air-style`/bridge, beyond localized `air-svg` patch. |

## Fix landed (P1 only, additive, signatures unchanged)

`src/air-svg/serialize.mjs` only (+242/-5). Exports and options unchanged.

1. `recoverPaintServerFallback(raw)` (serialize.mjs:1124): runs only after normal
   sanitization (`sanitizeCssPaintValue` / `sanitizeCssDeclarationValue`) returns
   null. Decodes escapes and strips CSS comments first (`decodeCssForScan`), then
   requires: exactly one well-formed `url(...)` token (`scanCssUrls`), no leading
   tokens before `url(`, no `;`/`{}` outside masked URLs, no `@import` / `expression(`
   / `javascript:`/`vbscript:`/`livescript:` schemes; the URL is NOT a safe fragment
   or `data:image/*` (local paint servers are never rewritten); and the trimmed
   trailing text (excluding optional `!important`) passes `isValidPaintFallbackToken`
   (:1107): `none`/`currentColor`, hex `#rgb/#rgba/#rrggbb/#rrggbbaa`, CSS identifier
   colors (excluding `inherit`/`initial`/`unset`/`revert`/`revert-layer`), or one
   balanced function from `PAINT_FALLBACK_FN_NAMES` (rgb/rgba/hsl/hsla/hwb/lab/lch/
   oklab/oklch/color/color-mix/var), also passing `analyzeCssTokens` (no stray
   quotes, extra URLs or escapes). Two-URL lists (`url(ext) url(#g)`) are rejected.
2. Substituted in the same CSS carrier to preserve cascade specificity:
   - presentation attribute: `buildAttrMap` (:1337) writes the recovered fallback
     into the `fill`/`stroke` attribute entry (inline style still overrides it);
   - inline `style`: `sanitizeStyleDecls` (:1483) recovers `fill`/`stroke` values
     and preserves `d.important` (`!important`) plus sibling declarations;
   - `resolveStyle` values: `serializeElement` override loop (:2030) uses
     `sanitizePaintServerValue` for `fill`/`stroke`, emitting a presentation
     attribute override as resolved values already do, with `bakeCurrentColor`
     (:2038) still baking a `currentColor` fallback to the element's color;
   - `<style>` rules: `rewriteStylePaintFallbacks` (:1151), called in
     `serializeStyleElement` (:1881), scans CSS tokens left-to-right tracking
     `{}`/`()` depth, strings and comments, rewriting only `fill:`/`stroke:`
     declaration values inside rule bodies that carry a valid fallback, keeping
     `!important` and rule specificity. All existing `<style>` safety gates run
     AFTER the rewrite and still drop `<style>` for `@import`, `expression`,
     script schemes, `behavior`, any remaining unsafe/malformed `url()` or
     external `image-set()`/`image()`/`src()` functions.

Backward compatibility: public API/signatures untouched; when authored/resolved
values carry no external-URL-plus-fallback patterns, output is byte-identical (all
181 pre-existing tests pass unchanged, including local `url(#g) #ff8800` verbatim
and bare external `url()` drop tests).

## Edge matrix (test/air-svg/m674-paint-fallback.test.mjs, 10 tests)

- Recovered forms: https/relative/protocol-relative/quoted URLs + hex/rgb()/rgba()/
  hsl()/named/`none`/`transparent`/`currentColor`/`var(--c, red)` fallbacks;
  `currentcolor`/`None` casing; `!important` in inline style and `<style>`;
  `<style>` inside `@media` braces; `resolveStyle` Map and `StyleResolver` rules
  overriding authored `fill`/`stroke`.
- Byte-preserved local paint servers: `url(#g) #ff8800`, `url('#g') ...`,
  `url(data:image/png;base64,...) ...` across attribute, inline style and `<style>`.
- Fail-closed drops: bare external `url()`, two URLs, `inherit`/`initial`, bad hex
  (`#ff8800zz`), `red extra`, `expression(alert(1))`, `javascript:`, unclosed `url(`,
  `linear-gradient(...)` fallback, bad-url tokens with spaces inside unquoted `url()`.
- Non-paint properties: `filter`, `background-image`, `cursor` with external URL
  still dropped whole; `@import` in `<style>` still drops the whole `<style>`.

## Anti-quadratic / complexity check

`recoverPaintServerFallback` runs only on the rare already-rejected `fill`/`stroke`
strings; `scanCssUrls`, `analyzeCssTokens` and `findMatchingParen` are linear per
value (inner paren check is linear over one token, never rescanning the whole input).
`rewriteStylePaintFallbacks` is a single left-to-right walk (`i` strictly advances;
declaration scan jumps `i` to `valueEnd`; edits spliced once via slice concat).
Stress test with 2,000 external-URL rules plus a 40-deep nested `var()` fallback
passes quickly (<200ms) with every rule and fallback preserved.

## Verification (real exit codes, run in worktree audit/)

- Baseline before edits: `node --test test/air-svg/*.test.mjs` -> 181/181 pass, exit 0.
- Focused new tests: `node --test test/air-svg/m674-paint-fallback.test.mjs` -> 10/10 pass, exit 0.
- Directed module suite after fix: `node --test test/air-svg/*.test.mjs` -> 191/191 pass, 0 fail, exit 0.
- Cross-module pure-Node callers: `node --test test/air-web-boot/*image*.test.mjs
  test/air-web-boot/*svg*.test.mjs` (only m566-image-resources matches) -> 25/25 pass, exit 0.
- Mutation teeth (in-memory `data:` URL module mutants, source never edited):
  disabling attr recovery failed only the attr probe; disabling inline recovery
  failed only the inline probe; disabling `<style>` rewrite failed only `<style>`;
  disabling resolver recovery failed only resolver. All 4 mutants caught.
- End-to-end `createSvgRasterCache.rasterize` (fake `decodeImage`): decoded SVG data
  URL carried `fill: #ff8800` (from `<style>` class rule) and `stroke="#123456"`
  (from presentation attr) and zero `ext.test` URLs.
- Evidence boundary: pure Node serialization and fake-decoder checks only
  【代码实证】; standalone `<img>` raster pixels were not dynamically verified in
  Chrome this round (【未证实待验】 browser raster visual check).

## Follow-ups (out of scope, no code change)

- U1: cross-subtree `<use>` inlining into `<defs>` (scoped target lookup, ID
  collision rewriting, shadow paint spec, browser truth-check) — own mission.
- U2: `<use>` per-instance `currentColor`, coupled with StyleRecord `color`
  emission on `<defs>`/children.
- T2: stylesheet non-paint text/stroke props — needs SVG-aware presentation
  attribute + rule + inheritance cascade in `air-style` before baking is safe.
