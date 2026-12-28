# M615 air-svg conformance and rendering gaps

Scope read-only + fixes inside audit/src/air-svg/**, audit/test/air-svg/**,
this report under audit/out/undefined/. Pure Node probes only (no browser,
cargo, npm install). Baseline directed suite: 162/162 pass, exit 0
(node --test test/air-svg/*.test.mjs in worktree audit/). Prior surveys:
out/m584-air-svg-study/report.md, out/m600-air-svg-study/report.md.
Sole production caller: src/air-web-boot/boot.mjs (registry over the live
document; decode adapter + live style bridge in src/air-web-boot/images.mjs).

## Confirmed gaps, severity, fixable in scope

| # | Area | Gap (evidence) | Severity | Fixable |
|---|------|----------------|----------|---------|
| F1 | Root size: inline style width/height | serialize.mjs applyRootDim (line 1677) bakes pixel/viewBox-derived width/height ATTRIBUTES, but serializeElement keeps root inline width/height declarations (finalInlineDecls, line 1789-1797; style attr emitted line 1840). In standalone SVG the CSS width/height wins over the presentation attributes, so the baked size is silently ignored: probe style="width:10px" viewBox 0 0 24 24 + opts 24x24 emits width="24" style="width: 10px"; style="width:100%" + opts 100x100 emits style="width: 100%" (no intrinsic size as image). Raster decode still requests the baked size, so the bitmap is cropped/scaled by the browser instead. Same hole for px/em/% and !important. | Medium: CSS-sized icons (common pattern style="width:100%") rasterize at the wrong size through the boot path | Yes - fixed |
| C1 | Gradients/patterns/clip/mask | Healthy. Probe: linearGradient stop-color=currentColor baked; pattern tile fill baked; clipPath/mask ids + clip-path/mask/filter=url(#..) preserved; camelCase clipPath/clipPathUnits/patternUnits preserved; percent gradient/pattern geometry preserved verbatim (correct for objectBoundingBox). stop-color/flood-color in BAKE_PROPS (line 129). | - | No fix needed |
| C2 | Text elements | Healthy. text/tspan/textPath serialize with href sanitization (external textPath href dropped, children kept); xml:space preserved; whitespace preserved; font-size/style kept, currentColor fill baked. | - | No fix needed |
| C3 | viewBox / percent sizes (attributes) | Healthy and pinned by M600 test (m584-gaps line 413): width="100%"/2em/10vw serialize verbatim; raster falls back to viewBox; no-viewBox percent fails closed BAD_DIMENSIONS unless explicit px given; explicit px overrides attrs (P1 probe). Percent WITHOUT viewBox and explicit px stays sizeless for direct svgToDataUrl consumers (M600 G4, documented, byte-identity tests forbid rewriting). | Low (direct consumers only) | No: documented decision stands |
| C4 | Style inheritance / currentColor | Healthy. Inline-style color on ancestor inherits to child currentColor (probe G4b); resolved ancestor color/fill reach descendants (G4c/Q6/P10); stop-color currentColor uses stop's own color then inherited (P7/P7b/Q7); <style> currentColor resolves against emitted root color attr when color opt given (Q1). var() paints kept verbatim (custom props travel with the subtree; fallback currentColor baked). context-fill/context-stroke/inherit kept verbatim for the standalone renderer. | - | No fix needed |
| C5 | Resource registry completeness | Healthy. Probe: percent size derives from viewBox (24x24 pending); zero size registers error BAD_DIMENSIONS entry (auto key); em falls back to viewBox. Dirty/refresh/signature coverage per M584 G6 + M600 N1. Registry has no width/height style read, but raster+serializer derive from attrs/viewBox/explicit opts, consistent after F1. | - | No fix needed |

## Fix landed (F1 only, additive, signatures unchanged)

serialize.mjs serializeElement, isRoot branch: after applyRootDim, drop
winning width/height declarations from finalInlineDecls when ctx.width/
ctx.height (explicit options) OR an existing root width/height ATTRIBUTE
already determines the standalone size. Rationale: presentation attributes
yield to inline CSS, so any root inline width/height that disagrees with
the emitted attribute size is a silent override. When neither an option
nor an attribute size exists (derived viewBox size only, or no size at
all), authored style width/height is kept: it is the only size signal
(e.g. style="width:100%" with no viewBox and no opts must not lose its
size). Only the winning declaration matters (winningInlineDecl); losing
duplicates stay harmless. Non-root elements (nested svg, rect) untouched:
their CSS sizes are relative to the standalone viewport and correct.

Edge matrix: px/%/em/important style sizes with opts (dropped); style
size with authored attr size, no opts (dropped); style size only, no
opts/attrs, viewBox present (kept); style size only, no viewBox (kept);
one-sided opt + opposite style dim (only the opted dim dropped, other
kept); non-width/height root decls untouched; nested svg untouched.

## Verification

- Directed suite after fix: node --test test/air-svg/*.test.mjs, real exit
  code recorded in tower.complete report (expected 162 + new F1 tests).
- New tests in test/air-svg/m615-root-size.test.mjs pin each matrix cell.
- Mutation teeth: reverting the isRoot filter turns the F1 tests red.
- Hygiene: LF endings, zero node: imports in src, scope-only diff.

## Follow-ups (out of scope, no code change)

- Direct svgToDataUrl consumers with percent/no-viewBox roots get a
  sizeless payload (M600 G4): document at call sites or add a
  size-requiring wrapper in a future mission; serializer byte-identity
  tests forbid rewriting authored attributes.
- Background SVG layers remain owned by air-runtime/render-plan (M584 G5).
