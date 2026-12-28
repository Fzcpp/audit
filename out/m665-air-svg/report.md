# M665 air-svg: text elements, paint servers, use/href, viewBox/percent

Scope: research-first + localized fix inside audit/src/air-svg/**,
audit/test/air-svg/**, this report under audit/out/m665-air-svg/.
Pure Node probes only (no Chrome/cargo/npm install). Baseline
directed suite: 174/174 pass, exit 0
(node --test test/air-svg/*.test.mjs). Prior: m584/m600/m615/m634/
m646 surveys (out/m646-air-svg/report.md is the direct predecessor).
Sole production caller: src/air-web-boot/boot.mjs registry +
images.mjs style bridge (always passes a resolver object), verified
by grep this round; direct serializeSvgNode consumers unaffected by
the fix below (see Backward compatibility).

## Confirmed gaps, severity, fixable in scope

| # | Area | Gap (evidence) | Severity | Fixable |
|---|------|----------------|----------|---------|
| P1 | gradient/filter paint via stylesheet | Resolver-carried paint stopped at fill/stroke/color/opacity*. PRESENTATION_PROPS (serialize.mjs:123, pre-fix) omitted stop-color/flood-color/lighting-color although CSS_PRESENTATION_ATTRS (:129) and BAKE_PROPS (:136) already carry them, so authored attributes baked currentColor but stylesheet rules for the same props silently vanished. Probe R4 pre-fix: .st{stop-color:currentColor} on <stop> emitted no stop-color at all; R1/R5 fill:url(#g) from class rules worked, masking the hole. | Medium: class-styled gradient stops and filter primitives rasterize with initial paint (stop transparent-black, flood transparent) in standalone output | Yes - fixed this round |
| T1 | svg <text> elements | Healthy. Probes: text/tspan/textPath (href and xlink:href) serialize; textLength/lengthAdjust/side/xml:space/font-size %/em preserved; external textPath href dropped, children kept (correct fail-closed); stylesheet class fill on <text> reaches output (R3); raster of text-bearing svg with embedded @font-face data URLs healthy since M646 F1. Non-paint stylesheet text props (font-family/weight) do not reach standalone output (R6) - they were never in the resolver paint contract; font resolution outside this module. | - (R6 Low, documented) | No code change |
| C1 | gradient/pattern paint (authored) | Healthy. Probes: linearGradient href chain, pattern tiles, radialGradient % geometry, stop-color currentColor (attr + style, incl. own-color stop), fill=url() with fallback color, style fill url() all preserved/baked; external urls dropped fail-closed (whole attr/declaration, siblings survive). | - | No fix needed |
| U1 | use/href external target | Stands from M634/M646: <use href="#extIcon"> with target in a sibling sprite stays dangling in standalone markup; external file hrefs correctly dropped; internal #refs + xlink:href healthy (probes U1/U2/U4). Also: textPath href="data:image/..." survives verbatim (A2) - useless reference but inert (browsers ignore non-fragment textPath hrefs); href="#" (B2) survives, also inert. | Medium where sprite pattern used; A2/B2 Low/inert | No: cross-subtree inlining (clone into defs, id collisions, shadow paint) is a new mission; A2 tightening is cosmetic-only |
| U2 | use shadow currentColor | Stands from M646: defs content bakes currentColor in document order; per-instance color never reaches shadow content (pinned by m646-font-residuals.test.mjs:57). Instances with own fill/url correct. | Medium where one target is reused at several colors; silent wrong color | No: needs shadow-tree paint spec + browser truth-check |
| V1 | viewBox / percent lengths | Healthy per M600/M615 decisions, re-probed: root opts bake px and drop conflicting inline % (serialize.mjs:1846); authored width="100%" without opts stays verbatim (byte-identity decision, F1); percent opts without viewBox pass through (F3); nested svg/use/rect/%-geometry preserved verbatim (correct percentages); viewBox commas/tabs/negative origins parse (G1/G2/V4); 3-part or zero-width viewBox degrades to sizeless, no throw (G3/G4). Raster: percent-only root falls back to viewBox size (R1/R2/R5); one-sided explicit scales by viewBox/aspect (m584 tests). em-unit root dims ignored by raster sizing, fall back to viewBox (R3) - acceptable, no px mapping exists in scope. | Low (documented decisions stand) | No code change |

## Fix landed (P1 only, additive, signatures unchanged)

serialize.mjs PRESENTATION_PROPS (+1 line): added stop-color,
flood-color, lighting-color. This single list feeds
normalizeResolved (plain-object/Map/function resolveStyle),
readResolverCascaded (StyleResolver class rules), the
serializeElement override loop (sanitizeCssPaintValue gate +
bakeCurrentColor already cover the three props via BAKE_PROPS),
and resolvedStyleSignature (registry invalidation). No signature
or option changes; reset handling (RESET_CAPABLE_PROPS) untouched,
so stylesheet initial/unset/inherit for these props behaves as
before (authored/inline value stands). Unsafe resolver values
(external url(...)) are dropped by the existing paint sanitizer.

## Verification

- Directed suite after fix: node --test test/air-svg/*.test.mjs
  in audit/, 181/181 pass, exit 0 (baseline 174/174 + 7 new in
  test/air-svg/m665-paint-server.test.mjs).
- New tests pin: stylesheet stop-color (plain value and
  currentColor bake), flood-color on feFlood, lighting-color on
  feDiffuseLighting, plain-object stop-color + unsafe-value drop,
  signature sensitivity (registry invalidation), authored
  stop-color untouched without resolver.
- Mutation teeth: deleting the PRESENTATION_PROPS line turned
  the new suite red (assertion failures, incl. signature match);
  restored file green, exit 0. Probe scripts removed after use.
- Hygiene: LF endings, zero node: imports in src/air-svg
  (hygiene test green), scope-only diff (1 src line + 1 test file
  + this report).

## Follow-ups (out of scope, no code change)

- U1: inline cross-subtree <use> targets into <defs> with
  collision handling - new mission, needs shadow-paint spec.
- U2: per-instance shadow paint for reused targets; decide with
  browser evidence (bake-per-instance vs keep currentColor).
- T1/R6: non-paint text stylesheet props (font-family/weight/size
  cascades) in standalone output - font pipeline owns this.
- S1 (carried): opt-in host-ancestor color walk for no-resolver
  callers; document resolver requirement at direct call sites.
