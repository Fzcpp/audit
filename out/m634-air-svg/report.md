# M634 air-svg remaining conformance gaps

Scope: research read-only + fix inside audit/src/air-svg/**,
audit/test/air-svg/**, this report under audit/out/m634-air-svg/.
Pure Node probes only (no Chrome/cargo/npm install). Baseline directed
suite: 167/167 pass, exit 0 (node --test test/air-svg/*.test.mjs).
Prior surveys: m584, m600, m615 (out/*-air-svg*/report.md). Sole
production caller: src/air-web-boot/boot.mjs registry + images.mjs
style bridge (always passes a resolver object).

## Confirmed gaps, severity, fixable in scope

| # | Area | Gap (evidence) | Severity | Fixable |
|---|------|----------------|----------|---------|
| F1 | svg <text> raster / embedded fonts | serializeStyleElement (serialize.mjs:1624) rejects any <style> url() that is not #fragment or data:image/*. An @font-face src:url(data:font/woff2;...) or data:application/font-woff2 therefore drops the ENTIRE <style> element, including sibling class rules (probe: mixed style with .a{fill:red} loses the class rule too). Standalone <img> payload then has no embedded font and no class styles. local()/data:image @font-face survive, so the hole is exactly the standard embedded-font form. | Medium: text-bearing inline SVGs with embedded fonts rasterize in fallback font, and lose all sibling style rules | Yes - fixed |
| U1 | use/href to target outside subtree | <use href="#extIcon"> whose symbol lives in a sibling sprite <svg> is serialized verbatim as a dangling reference (probe: sibling-sprite output keeps href, target absent). Standalone raster renders nothing for that use. External file hrefs (icons.svg#i) are correctly stripped; internal #refs and xlink:href are healthy. | Medium where sprite pattern used; silent empty glyph | No: fix needs cross-subtree target inlining (clone target subtree into <defs>, id collisions, shadow-tree paint inheritance) - not localized; follow-up mission |
| S1 | Style inheritance from host ancestors | Without a resolveStyle, serializeSvgNode starts inheritedColor at DEFAULT_COLOR (#000000, serialize.mjs:1976 area) and rootEffectiveColor returns "" when the svg root itself declares no color, so a host parent div style="color:..." is ignored (probe: fill baked #000000 instead of parent color). No-resolver direct callers only; the boot path always supplies the live-doc resolver bridge, which resolves host ancestors. Existing tests pin in-subtree inheritance only. | Low: direct svgToDataUrl/serializeSvgNode consumers without resolver get black currentColor | No: walking host ancestors without a resolver risks baking wrong values when a resolver exists but returns null for the root; needs its own design + tests; follow-up mission |
| C1 | Gradient/pattern paint | Healthy. Probe: linearGradient href inheritance, stop-color currentColor (attr and style), pattern width/height %, patternUnits/patternTransform, gradientTransform all preserved; fill=url(#..) in attr and style preserved. | - | No fix needed |
| C2 | clipPath/mask | Healthy. Probe: clipPath/clipPathUnits camelCase, mask/filter/clip-path url(#..) attributes and inline style preserved, quoted url() preserved. | - | No fix needed |
| C3 | Percent lengths | Healthy. Root style width/height % dropped when explicit size baked (M615 fix verified live); authored width="100%" attrs verbatim (documented M600 G4, byte-identity tests forbid rewriting); nested svg % preserved; rect/gradient/pattern % preserved verbatim (correct percentages). | Low (documented) | No code change (M600 decision stands) |
| C4 | Text elements (markup) | Healthy. Probe: text/tspan/textPath serialize, xml:space preserved, external textPath href dropped with children kept, font-size % in style preserved, currentColor fill baked. Only the embedded-font path (F1) was broken. | - | Fixed via F1 |
| C5 | Style-sheet inheritance (in-subtree) | Healthy. Probe: ancestor g color attr and inline color inherit to child currentColor; stop currentColor resolves against stop own color then inherited; <style> class rules survive when no unsafe url present. | - | No fix needed |

## Fix landed (F1 only, additive, signatures unchanged)

serialize.mjs: added isSafeDataFontUrl (data:font/* and
data:application/font-* / x-font-*, same structural-character rejection
as isSafeDataImageUrl) and isSafeStyleUrlTarget (fragment OR
data:image OR data:font). serializeStyleElement url gate now accepts
data:font targets; every other validator is untouched: href/src
attributes, inline styles and paint attributes still reject
data:font (probe + test pinned), external/http(s)/protocol-relative/
relative urls, data:text/* and script data: still drop the whole
<style>, @import/expression/javascript/behavior checks unchanged.
Module header paragraph updated to state the <style>-only allowance.

Edge matrix (tests in test/air-svg/m634-font-face.test.mjs): woff2/
woff/ttf/otf, font/ and application/font- + x-font-, quoted/unquoted/
uppercase DATA:, multi-src with format() hints, font-face alongside
class rules (kept); external, relative, data:text/html,
data:application/javascript, font-face + @import, font-face +
external class url (all dropped); inline-style/paint-attr/image-href
data:font (still rejected).

## Verification

- Directed suite after fix: node --test test/air-svg/*.test.mjs,
  170/170 pass, exit 0 (baseline 167/167 + 3 new).
- Mutation teeth: replacing isSafeStyleUrlTarget with
  isSafeDataImageUrl in the <style> gate turned the new keep-test red
  (exit 1); restored file green (exit 0). Probes removed after use.
- Hygiene: LF endings, zero node: imports in src (existing hygiene
  test green), scope-only diff.

## Follow-ups (out of scope, no code change)

- U1: inline cross-subtree <use> targets (clone into <defs> with
  collision handling) - new mission, needs spec for shadow paint.
- S1: opt-in host-ancestor color walk for no-resolver callers, or
  document resolver requirement at direct call sites.
- Background SVG layers remain owned by air-runtime/render-plan
  (M584 G5 / M600 G5 boundary unchanged).
