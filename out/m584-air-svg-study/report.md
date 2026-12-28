# M584 air-svg gap study and localized raster fixes

Scope studied read-only plus fixes inside `audit/src/air-svg/**` and
`audit/test/air-svg/**`. Baseline directed suite before fixes: 144/144
pass, exit 0 (`node --test test/air-svg/*.test.mjs`). No browser, cargo,
or npm install was used; all probes were pure Node against the worktree.

## Confirmed gaps, severity, and disposition

| # | Area | Gap (evidence) | Severity | Fixable in scope |
|---|------|----------------|----------|------------------|
| G1 | Serialization: CSS `url(data:image/*)` dropped while `href`/`src` data URLs kept. `serialize.mjs` `isSafeDataImageUrl` allowed attr values, but `sanitizeCssDeclarationValue`, `isSafeAttrValue`, `serializeStyleElement` required `#fragment` for CSS urls, and the unquoted-url scanner stopped at `;`, truncating `;base64` payloads | Medium: silent paint/background loss for inline SVG patterns | Yes — fixed |
| G2 | Raster cache invalidation: `raster-cache.mjs` `markDirty` only matched the exact svg node object. `markDirty(rect)` and `markDirty(hostAncestor)` returned 0 and left stale entries (probed: size stayed 1) | Medium: stale raster after subtree/host mutation when caller dirties a wrapper or descendant instead of the svg root | Yes — fixed |
| G3 | viewBox sizing / scaling: one-sided explicit size fell back to the raw other dimension. `rasterize(svg24x12,{width:48})` decoded 48x12; registry `ensure({width:48})` reported 48x12. Aspect-distorting letterbox surprises for callers expecting proportional scaling | Medium: wrong logical size and stretched/letterboxed bitmap | Yes — fixed |
| G4 | Serialization: relative authored sizes (`width="100%"`, `2em`, `10vw`) are preserved verbatim by `serializeSvgNode`. As a standalone `<img src=data:...>` payload they have no intrinsic size. Raster/registry correctly fail closed or fall back to viewBox, but direct `svgToDataUrl` consumers get a sizeless payload | Low: documented behavior; raster path always bakes px sizes | No code fix: changing authored output would break existing byte-identity tests; raster/registry already bake device px |
| G5 | Background SVG layers: element CSS `background-image: url(...)` is owned by `air-runtime/render-plan.mjs` `resolveBackgroundImage` and `air-style`, outside this scope. `air-svg` only serializes inline `<svg>` subtrees (plus `url(#fragment)` / now `url(data:image/*)` inside them). No direct callers of `air-svg` exist outside its own tests today (`grep` over `audit/src`) | Low / boundary fact | No: needs a separate render-plan mission if background layering is wanted |
| G6 | Registry invalidation via dirty batches and `refresh()` signatures already covers descendant, ancestor, addition, and removal cases; probed style/viewBox/width mutations bump version correctly | — (healthy) | No fix needed |
| G7 | Raster cache has no size bound of its own (registry caps entries at 256 by default). 300 distinct sizes held 300 entries; perf probe showed linear behavior | Low: only reachable by direct cache users with unbounded size churn | No: adding a bound changes eviction semantics; deferred to follow-up if needed |

## Fixes landed (all inside scope, signatures unchanged)

- G1 `serialize.mjs`: CSS url tokens may carry safe `data:image/*`
  references (same predicate as href/src) in inline declarations, paint
  attributes, generic attributes, and `<style>` elements; the quoted and
  unquoted url scanner accepts `;` inside the token (base64 payloads),
  and structural-character checks mask url tokens so payload `;`/`{}`/`=`
  chars do not false-positive. External, relative-path, and
  `data:text/*` urls stay dropped (fail-closed tests retained).
- G2 `raster-cache.mjs`: `markDirty(node)` now also matches registered
  svg ancestors of the node (via `parentNode`) and registered svg
  descendants of the node (via `childNodes` walk), dropping each affected
  entry once and returning the entry count. Exact-node callers see the
  same counts as before; `null`/primitive/detached inputs stay no-ops.
  `markDirty(node, { exact: true })` (also `markDirtyExact(node)`) drops
  only the exact node's entries. The registry's internal
  invalidate/remove/clear paths use exact drops: their own bookkeeping
  already visits every affected svg (ancestors, descendants, removals)
  individually, so a walking drop would stale in-flight decodes of nested
  svgs whose own subtree did not change. The public
  `registry.markDirty()` still invalidates all registered svgs it touches.
- G3 `raster-cache.mjs` + `registry.mjs`: when exactly one dimension is
  explicit, the other scales by the viewBox aspect, falling back to the
  authored width/height pair aspect (captured from the width/height
  attributes before the missing dimension is filled from options or
  viewBox). The scaled dimension rounds to an integer logical size in
  both modules, so registry entry/resource sizes match the raster cache.
  Two-sided and no-option sizing are byte-identical to before.

## Out-of-scope root cause filed for follow-up

Real-vnode inline styles still truncate `;base64` data URLs before
serialization: `src/air-vnode/style.mjs` `parseCssText` splits on every
`;` without paren awareness, so `style="fill: url(data:image/png;base64,...)"`
is stored truncated. That file is outside M584 scope; the serializer
itself now handles intact declarations correctly (duck-typed nodes).
Proposed follow-up mission: paren-aware `;` splitting in
`air-vnode/style.mjs` `parseCssText` plus a regression test there.

## Verification

- Directed suite after fixes: 158 tests / 158 pass / 0 fail, exit 0.
  Round 1: 154/154. Round 2 (review fixes below): 158/158.
- New tests in `test/air-svg/m584-gaps.test.mjs` (14 tests) cover G1
  keep/drop matrix across inline style, paint attr, and style element;
  G3 both directions, authored-pair fallback via one-sided options,
  integer rounding of scaled dims, two-sided/no-option unchanged; G2
  descendant, ancestor, in-flight STALE, exact-node mode, null/primitive/
  detached no-ops, idempotent clear; nested-svg registry in-flight
  protection; 1200-size linear perf guard.
- Mutation teeth (OS-temp copies via reverted hunks, files restored
  byte-identical): deleting the authored-pair fallback in raster-cache
  or in registry, restoring walking markDirty in the registry internals,
  dropping the exact flag, or removing the rounding each turned exactly
  the matching new test(s) red (exit 1).

## Round 2 (review r1 fixes)

- P2-1: `raster-cache.mjs` captured authoredW/authoredH after filling
  missing dims from attrs, making the no-viewBox authored-pair fallback
  unreachable (1:1 ratio); the test passed both dims explicitly and
  skipped the branch. Fixed capture order; test now passes one-sided
  options ({width:64} -> 64x32, {height:48} -> 96x48) for both modules.
- P2-2: the registry's shared raster cache was dirtied with the widened
  walking markDirty, so an outer-only change staled an in-flight nested
  decode (STALE, entry lost from resourceMap). Registry internals now
  drop by exact node; external markDirty keeps ancestor/descendant
  semantics. G2 wording above corrected accordingly.
- P3: scaled logical sizes in both modules now round to integers
  (e.g. viewBox 0 0 24 10 with {width:50} -> height 21, matching the
  raster decode). G3 wording above corrected accordingly.
