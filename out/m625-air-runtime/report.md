# M625 — air-runtime consume text stroke, pseudo glyph positioning fix

Labels: [C] code read, [T] Node 20 test run.
Baseline air-runtime suite: `node --test "test/air-runtime/*.test.mjs"` →
237/237 pass, exit 0 [T].

## Confirmed gaps

| # | Gap | Evidence | Sev | Fix in scope |
|---|-----|----------|-----|--------------|
| G1 | `textStroke` dropped at the runtime boundary. `normalizeBoxExtras` (render-plan.mjs:1224) returns 8 fields + backgroundLayers, no `textStroke`; `mergeBoxExtrasFields` (:1272), `explicitBoxFieldsFromStyle` (:1313), `defaultNormalizedStyle` (:640) and `normalizeStyleRecord` (:687) likewise. Resolver emits it (air-style resolver.mjs:1650,1753); contract pins it (air-contracts side-records.mjs:58 flags the drop). | render-plan.mjs:1224 | P1 | **Yes** |
| G2 | No consumer downstream of the drop. `normalizeGlyph` (:2613) keeps only rect/uvs/textureRef/color; `normalizeTextRuns` drops run stroke; both GLYPH emit sites (pseudo :4380, text node :4527) emit `flags: 0, extra: ZERO4`, no `textStroke` field. `renderPlanItemToInstanceFields` (:4656) copies `item.extra`/`flags` verbatim, so even a complete item would pack flag 0 without encoder logic here. Runtime `emitGlyphQuadsForLines` (runtime.mjs:1026) never passes `textStroke` to the atlas emitter, so quads never expand. | render-plan.mjs:2613,4380,4527,4656; runtime.mjs:1026 | P1 | **Yes** |
| G3 | Pseudo glyphs anchored at border box. `visitPseudo` passes `rect = layoutBox ?? originRect` (border-box) as provider rect/fallback (:4474,4344-4361); the M514 runtime bridge lays out lines from `ctx.rect.x/y` (runtime.mjs:1029) and `textRunsFromLayoutLines` offsets by the fallback rect (:2675). Padding/border are ignored → glyphs at border origin. M573 review repro: paddingLeft 30 + borderLeft 5, contentX 35 → painted x=-2,10 instead of 33,45. Layout boxes carry `contentX/Y/W/H` + absolute `lines` (air-layout js-layout.mjs:146-147), but `normalizeRect` (:492) discards them and descriptors carry only x/y/w/h. | render-plan.mjs:4474,4344 | P2 | **Yes** |
| G4 | Placeholder pseudo box also spans the border box (:4427-4462). Same mis-anchor class as G3; a bordered/padded pseudo with no glyph provider paints its text placeholder over the border. | render-plan.mjs:4427 | P3 | **Yes** (same helper as G3) |
| — | air-render side already complete: GLYPH_STROKE flag (shaders.mjs:49), batch encoder (batch.mjs:847-877), atlas expansion (glyph-atlas.mjs:1035-1066), font-engine forwards options verbatim (font-engine.mjs:704-710). Quality is SDF-approximate (M613 F2: stroke-aware rasterizer out of scope). | — | info | No action |

## Fix plan (all inside `audit/src/air-runtime/**`)

1. **G1/G2 stroke wiring.** Add a pure `normalizeTextStrokeRecord` (mirrors
   air-font's never-throws normalizer; accepts resolver `{width, color:{r,g,b,a}}`,
   runtime `{width, color:[r,g,b,a]}`, `{widthPx}` alias; rejects non-object,
   non-finite/≤0 width, unparseable or fully transparent color). Carry it on
   `normalizeBoxExtras` → `mergeBoxExtrasFields` → normalized style
   (`style.textStroke`, null when absent), from explicit style fields and from
   extras (explicit wins). Thread onto GLYPH items at both emit sites as an
   item `textStroke` field (opacity premultiplied into its alpha), sourced:
   per-glyph quad stroke > run stroke > style stroke. `normalizeGlyph` and
   `normalizeTextRuns` preserve it. The stroke is attached directly at the
   GLYPH emit sites, not via the shared `extrasItemFields` spread (which also
   paints box items); for text nodes the style source is own stroke, else the
   nearest ancestor stroke carried through the walk context (`inheritedTextStroke`),
   mirroring resolver inheritance. In `renderPlanItemToInstanceFields`, a GLYPH item with a valid
   `textStroke` encodes flag 64 + `aExtra=[width, 1.5, 0, 0]` +
   `aBorderColor=strokeColor`, exactly like air-render batch.mjs. Runtime
   `emitGlyphQuadsForLines` passes `ctx.style.textStroke` into emit options so
   atlas quads expand. All additive: absent stroke ⇒ byte-identical items and
   packed instances.
2. **G3/G4 pseudo anchoring.** Add `contentBoxRect(rect, style)` = border
   box inset by borderWidths + padding (new normalized `paddingWidths` from
   StyleRecord PT/PL/PR/PB and plain padding fields), falling back to the
   border box when insets exceed the box. `emitPseudoContent` hands the
   provider the content rect and passes it as the `normalizeTextRuns`
   fallback, so M514 `lines` results anchor at the content origin (and
   `textRunsFromLayoutLines` uses it as origin). Placeholder rect becomes the
   content rect. Box-surface paint (background/border/shadow) keeps the
   border box. Zero-padding pseudos are unchanged.
3. **Runtime `layoutOptionsFor`** (runtime.mjs:906): the width used for line
   breaking already prefers the containing content width; with the content
   rect as provider rect, `nodeWidth` is the content width too. Text nodes
   are unaffected (their rects come from layout, already content-box).

## Follow-up scopes (not done here)

- F1 `air-assembly`: `createPseudoElementsFromLayout` drops `contentX/Y/W/H` and
  `lines` from layout boxes; threading them through descriptors would let the
  plan anchor at true line boxes instead of the inset approximation.
- F2 `air-platform`: stroke-aware rasterizer cells for crisp parity (M613 F2).
- F3 `air-contracts`: note the runtime consumer in side-records.mjs:58.

## Verification

- New `test/air-runtime/text-stroke-pseudo-anchor.test.mjs`: normalize/merge
  matrix (absent, valid, hostile, explicit-over-extras), GLYPH item + packed
  flag/extra/color teeth, runtime atlas expansion end-to-end, pseudo
  content-anchor with padding+border (incl. the M573 numbers), zero-padding
  invariance, overflow-inset fallback. Mutation teeth: removing the
  `textStroke` carry or the content-rect inset turns the new tests red.
- Directed: `node --test "test/air-runtime/*.test.mjs"` must stay green.
