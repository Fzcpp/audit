# M646 air-svg followups: embedded fonts and text elements

Scope: research read-only + fix inside audit/src/air-svg/**,
audit/test/air-svg/**, this report under audit/out/m646-air-svg/.
Pure Node probes only (no Chrome/cargo/npm install). Baseline directed
suite: 170/170 pass, exit 0 (node --test test/air-svg/*.test.mjs).
Prior: m600/m615 surveys and m634 report (out/*-air-svg*/report.md).
Sole production caller: src/air-web-boot/boot.mjs:1340 registry with
the live-doc style bridge from src/air-web-boot/images.mjs (always
passes a resolver object), verified by grep this round.

## Confirmed gaps, severity, fixable in scope

| # | Area | Gap (evidence) | Severity | Fixable |
|---|------|----------------|----------|---------|
| F1 | font-face data urls | M634 fix (serialize.mjs:991 isSafeDataFontUrl, :1655 style gate) accepted only ;-parameter and bare-end forms. Bare non-base64 data URLs (data:font/woff2,<data>, data:application/font-woff2,<data>, percent-encoded TTF, uppercase DATA:) dropped the whole <style>, sibling rules included. Probe F-e/F-f/F-h/F-i showed <style> gone; base64, charset and +/= payloads (F-a/F-b/F-d) already kept. | Medium: text-bearing inline SVGs with bare embedded fonts rasterize in fallback font and lose sibling rules | Yes - fixed this round |
| F2 | font-face edge forms | data:font/svg kept (benign: SVG glyph font, no script path); empty data payload data:font/woff2;base64, kept (pre-existing prefix match, harmless empty font). Script-smuggled charset=javascript:... still drops the element (F-k). | Low (benign forms) | No code change (pinned in tests) |
| T1 | svg <text> raster | Markup healthy: text/tspan/textPath serialize, currentColor fill baked, xml:space kept, external textPath href dropped with children kept, font-size % kept (probes F-l/F-m). Only the F1 embedded-font path broke text raster. | - | Fixed via F1 |
| C1 | gradient/pattern paint | Healthy. Probes: gradient href chain, pattern tile currentColor (attr and style), stop-color currentColor, fill fallback url(#a) red, gradientTransform/patternUnits camelCase, flood-color currentColor baked (BAKE_PROPS serialize.mjs:135). External gradient href dropped fail-closed (G-e). | - | No fix needed |
| C2 | clipPath/mask | Healthy. Probes: clipPath content currentColor baked, mask content currentColor baked, clip-path/mask/filter url(#..) attributes preserved. | - | No fix needed |
| U1 | use/href external target | <use href="#extIcon"> with target in a sibling sprite stays a dangling reference (M634 U1 stands). External file hrefs correctly dropped (probe U-f keeps nothing); internal #refs and xlink:href healthy. | Medium where sprite pattern used; silent empty glyph | No: cross-subtree inlining (clone into <defs>, id collisions, shadow paint) is a new mission |
| U2 | use shadow currentColor | Defs content bakes currentColor in document order (serializeElement inherits effectiveColor down the tree): one target used by instances with different colors renders all instances in the first color; the use-instance color never reaches the shadow path (probes U-a/U-c/U-g). Instances with own fill/url paint are correct (U-b/U-h). Nested use chains serialize fine (U-d). | Medium where one target is reused at several colors; silent wrong color | No: needs a shadow-tree paint spec plus browser truth-check before choosing bake-per-instance vs keep currentColor; behavior pinned by test |
| P1 | percent lengths | Healthy per M600 G4 / M615 F1 decisions: root opts bake px (probes P-a/P-b, no-viewBox root gets explicit px), authored width="100%" style filtered only when an opt/attr size exists; nested svg, use and rect % preserved verbatim (correct percentages). No-viewBox percent without opts stays sizeless for direct consumers (documented). | Low (documented) | No code change (decisions stand) |
| S1 | host-ancestor color | Without a resolver, host parent div color/style is ignored and currentColor bakes #000000 (probes S1-a/S1-d; rootEffectiveColor serialize.mjs:1566 returns ""). Boot path always supplies the resolver bridge, so production is unaffected; the opts.color seed works (S1-c). M634 S1 stands: walking ancestors without a resolver risks wrong bakes when a resolver returns null for the root. | Low: direct consumers only | No: needs its own design; follow-up mission |

## Fix landed (F1 only, additive, signatures unchanged)

serialize.mjs isSafeDataFontUrl: added the bare comma form
(data:<font subtype>,<payload> and application/font-* / x-font-*
equivalents) beside the existing ;-parameter and end-of-string forms.
Same structural-character rejection as before. The allowance stays
<style>-only: inline styles, paint attributes, href/src and
resource functions still reject data:font (pinned by test), and
external/relative/data:text/script sources, @import, expression and
javascript: checks are untouched. Module header already states the
<style>-only allowance (M634), so no header change needed.

## Verification

- Directed suite after fix: node --test test/air-svg/*.test.mjs,
  174/174 pass, exit 0 (baseline 170/170 + 4 new in
  test/air-svg/m646-font-residuals.test.mjs).
- New tests pin: bare known-family forms kept (woff2/ttf,
  application/font-*, x-font-*, uppercase, quoted, multi-src with a
  kept sibling rule); script-smuggled/empty-subtype/@import forms
  dropped; bare data:font rejected outside <style>; U2
  document-order bake pinned as current behavior.
- Mutation teeth: removing isSafeDataFontUrl from
  isSafeStyleUrlTarget turned the new keep-test red (exit 1);
  restored file green (exit 0). Probe script removed after use.
- Hygiene: LF endings, zero node: imports in src/air-svg (hygiene
  test green), scope-only diff.

## Follow-ups (out of scope, no code change)

- U1: inline cross-subtree <use> targets into <defs> with collision
  handling - new mission, needs shadow-paint spec.
- U2: per-instance shadow paint for reused targets; decide with
  browser evidence whether to bake per instance or pass
  currentColor through live.
- S1: opt-in host-ancestor color walk for no-resolver callers, or
  document the resolver requirement at direct call sites.
- Background SVG layers remain owned by air-runtime/render-plan
  (M584 G5 / M600 G5 boundary unchanged).
