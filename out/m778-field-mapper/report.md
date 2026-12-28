# M778 — Field-mapper follow-ups after color-mix (M749)

Context: M749 (`audit/out/m749-field-mapper/report.md`) landed
`color-mix(in srgb|srgb-linear, …)` in field-mapper `parseColor`. Its header
recorded two deliberate divergences from the air-style oracle. Since then
M739 (`test/air-style/m739-color-mix-clip-path.test.mjs`,
`src/air-style/values.mjs` `parseColorMix`) superseded both: air-style now
linearises `in srgb-linear` and caps nesting at `COLOR_MIX_MAX_DEPTH = 10`.
Probing field-mapper against that oracle (this session, pure Node) found
four concrete in-scope gaps; all are fixed here. Scope:
`audit/src/field-mapper/**` + `audit/test/field-mapper/**` only.

## Fixes (【代码实证】)

1. **`in srgb-linear` now linearises** (`values.mjs` `parseColorMix`).
   Before: gamma-space blend (`red,blue -> [0.5,0,0.5,1]`). After:
   decode to linear-light sRGB, premultiplied blend, re-encode
   (`[0.735357,0,0.735357,1]`), matching air-style channel-for-channel
   (eps 1e-9), premultiplied-alpha cases included. Legacy spellings
   `in srgb linear` / `in srgb gamma` accepted identically to air-style
   (unknown modifiers still reject). The M749 test that pinned the gamma
   values was updated to the linear truth.
2. **Nesting cap** (`depth <= COLOR_MIX_MAX_DEPTH` on entry, threaded
   through `parseColor`'s new internal third parameter). Before: unbounded
   recursion — depth 500 resolved. After: depths 0..10 entry levels resolve
   (an 11-level nest, depths 0..10, matches air-style exactly); 12+ rejects
   with `RangeError` where air-style returns null.
3. **`currentColor` accepts `{r,g,b,a?}` objects** (`values.mjs`
   `parseColor`). Before: `TypeError` for the air-style/gradient-resolver
   object shape (also inside mixes and via `var()`). After: channels
   convert clamped, alpha defaults to 1 when absent, non-finite present
   channels reject with `RangeError`; string/array ctx forms unchanged.
4. **`box-shadow` transformValue returns structured layers**
   (`vec-layout.mjs`). Before: top-level words lowercased, px numbers
   regex-filtered to `[ox,oy,blur,spread]` — layer colors dropped,
   `rgba()` components silently skipped, multi-layer input collapsed to
   the first 4 numbers, `var()` shadows threw. After: one
   `{offsetX,offsetY,blur,spread,color,inset}` entry per comma layer
   (top-level tokenizing), lengths via `parseLengthPx`, colors via
   `parseColor` (color-mix incl. srgb-linear, modern hsl/lab/oklch,
   `var()` operands, ctx currentColor in string/array/object shapes;
   missing color -> currentColor, opaque black without ctx, mirroring
   air-style `parseShadowList`). `none` keeps the legacy `0` sentinel;
   malformed layers (length count, two colors, unknown color, duplicate
   `inset`, empty layer) throw. No in-repo consumer reads the old numeric
   shape (`shadowWriter` receives the parsed value opaquely;
   `compileStyleDelta` defers it), so the change is contained.

Probed and deliberately left as-is: `color(display-p3 …)` /
`color(srgb-linear …)`, relative colors `rgb(from …)`, `light-dark()`
reject in both parsers; field-mapper still accepts rgb alpha `none`
(CSS Color 4, M725-pinned divergence); gradient stop positions still
reject `var()`/`calc()` (needs ctx base plumbing, not a color gap).

## Verification (Node v24.15.0, this worktree)

- `node --test test/field-mapper/*.test.mjs` — **64/64 pass, exit 0**
  (56 before + 8 new `m778-color-mix-followups.test.mjs` tests; the
  updated M749 srgb-linear test included).
- Neighbours untouched by scope but sharing the oracle/consumers:
  `test/air-style/m739-color-mix-clip-path.test.mjs` +
  `test/air-render/m700-color-and-text-shadow.test.mjs` +
  `test/transition/*.test.mjs` — 83/83 pass;
  `test/air-render/*.test.mjs` — 182/182 pass, exit 0.
- Mutation teeth seen while developing: relaxing the nesting cap
  (`<= 10` -> `<= 11`) turned the new depth test red at 12 levels before
  the boundary was pinned to the oracle.

## Follow-ups (out of scope, for tower to route)

1. air-render `batch.mjs` `parseColor` still has no `color-mix()` branch
   (M749 follow-up 2, unchanged).
2. Gradient stop positions with `var()`/`calc()` need a percent/px base in
   ctx (field-mapper `gradient-params.mjs` `parseStopPositionToken`);
   separate mission if wanted.
3. `box-shadow` paint consumption (shadow sub-instances / param rows)
   remains the render-plan/air-render side; here only the parse contract
   changed. A `opts.shadowWriter` in-repo adopter would pin the layer
   shape end-to-end.

No Chrome/browser run (pure Node parse contracts, matching M725/M739/M749
evidence layer); no performance claim.
