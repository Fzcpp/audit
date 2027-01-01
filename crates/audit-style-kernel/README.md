# audit-style-kernel (PoC, Slice 1 + Slice 2 value families — prototype, not wired to the runtime)

Standalone Rust prototype for the ADR-030 / M8-survey style kernel slice:

- native **APR1 v1** decode (mirrors `tools/air-compiler/precompiled-rules.mjs`),
- **bucket-indexed selector matching** (rightmost-compound bucket index; full
  APR1 selector AST: type/universal/id/class/attr operators with `i` flag,
  `:not/:is/:where`, `:has` relative chains, `:nth-child/-last-child/-of-type/
  -last-of-type` with `of`, structural pseudos, state pseudos via per-node
  state bits, descendant/child/adjacent/general-sibling combinators, media
  bounds objects + dimension/pointer/hover/any-pointer/any-hover/
  prefers-reduced-motion/aspect-ratio media strings with the JS
  `matchesMedia` value grammars and defaults (M248)),
- **cascade**: UA default rules + `[hidden]`, author rules (specificity/order),
  `!important`, inline declarations, custom properties + `var()` fallback,
  longhand expansion for `margin/padding/inset/border-width/border-radius/
  border/border-<side>/overflow/flex/gap/text-stroke/background/animation/
  transition`, CSS-wide keywords, inherited property propagation.
  CSS grid tracks: `grid-template-columns/rows` and `grid-auto-columns/rows`
  (non-`none` track lists), `grid-auto-flow`, grid-line placements
  (`grid-column-start/end`, `grid-row-start/end`, `grid-column/row/area`
  shorthands) and `grid-template` shorthand are ported from the JS resolver
  (M236) and emitted as `gridTracks` side rows. Known safe-area `env()`
  expressions resolve from the AST1 header safe-area insets, unknown env
  names resolve through their fallback; unresolvable env (unknown name
  without a fallback) reports the typed row error `2`.
- **pseudo-element rules (M200)**: selector lists split into element complexes
  and pseudo-element complexes (`::before`, `::after`, legacy `:before`,
  `::first-line`, `::first-letter`, `::marker`, `::placeholder`, `::selection`,
  `::part(foo)`, ...), normalized with the JS `normalizePseudoElement` rules.
  Pseudo-element complexes are bucket-indexed per normalized pseudo name and
  never match as element selectors; `KIND_PSEUDO` AST1 nodes attached to an
  originating element match those rules against the origin (JS
  `matchPseudoElementSelector` semantics: normalized name equality, best
  specificity per rule, media filtered), cascade only the pseudo declarations
  (no UA defaults, no inline declarations) and inherit from the origin
  element's computed entry, then emit a normal 128-word StyleRecord v2 row +
  side rows. A pseudo node whose pseudo-element rules never match stays
  unresolved (zeroed row, error `0`, matching JS `resolvePseudo` returning
  null); a pseudo node whose origin element row failed closed fails closed
  with the same row error.
- **Media/state context in the AST1 header (M248)**: header flag bit3
  (`TREE_FLAG_MEDIA_CONTEXT = 1 << 3`) appends a 32-byte media-context block
  (6 LE u32 words + 1 LE f64) after the flags word (after the bit2 safe-area
  block when both are set): pointer / hover / any-pointer / any-hover /
  prefers-reduced-motion / global pseudo-state bits / aspect ratio. Clear bit3
  keeps the pre-M248 byte layout and `MediaEnv::from_tree` falls back to the
  JS `normalizeViewport` defaults (`pointer: fine`, `hover: hover`, `any-*`
  mirroring the primary values, `no-preference`, aspect ratio derived from
  `viewport_width / viewport_height` when height > 0 else fail-closed null).
  Media string matching mirrors JS `matchesMedia` (`MEDIA_*_RE` value
  grammars: unsigned decimal with optional immediately-following `px` for
  width/height, strict `reduce|no-preference`, `coarse|fine|none` /
  `hover|none` keywords, `aspect-ratio` / `min-aspect-ratio` /
  `max-aspect-ratio` with ratio `a/b` or decimal values and the
  `1e-9 * max(1, |target|)` equality tolerance); unknown features and invalid
  values fail closed (false), bare `(aspect-ratio)` is false like JS. The
  CSS media string name is `prefers-reduced-motion`; JS `matchesMedia` has no
  `prefer-reduced-motion` alias so `(prefer-reduced-motion: ...)` fails closed
  too (the test encoder accepts the `preferReducedMotion` /
  `prefer-reduced-motion` input spellings). Pseudo-state inputs: the effective
  state bits of a node are its per-node `pseudo_state_bits` OR the header
  `global_pseudo_state_bits` (known mask `0xff`: hover, active, focus,
  focus-visible, focus-within, disabled, checked, enabled), consumed by every
  matching path (`:has`, combinators, `:not/:is/:where`, `:nth-* of`,
  disabled/enabled/checked); unknown state pseudo names (`:visited`,
  `:bogus`) are rejected at APR1 decode (error 7) and never match, mirroring
  JS `parseSelectorList` throwing. Invalid enum words / unknown global
  pseudo-state bits / unknown header flag bits fail closed at AST1 decode with
  `TREE_ERR_BAD_FLAG` (7); non-finite or negative aspect ratios fail with
  `TREE_ERR_LIMIT` (4); truncated blocks fail with `TREE_ERR_TRUNCATED` (3).
  No new ABI export: the surface stays 15 `air_style_*` / 18 exports (abi-v3
  17 / 20), ABI version 1.
- **Content / counters (M252)**: `content` declaration values are parsed with
  a Rust port of JS `parseCssContent` (`none` / `normal`, adjacent CSS string
  literals with hex/quote/backslash escapes and line continuations,
  `attr()` / `counter()` / `counters()` / `url()` functions and the four
  quote keywords as `unsupported` in first-encounter order; malformed values
  fail closed so the cascade drops the declaration like JS
  `isValidSideTableValue`). `counter-reset` / `counter-set` /
  `counter-increment` use a Rust port of JS `parseCounterList` (integer value
  validation, `none` -> empty op list, CSS-wide keywords rejected). Counter
  resolution mirrors JS `_resolveCounterText` + `resolveCounterContentText`:
  walk the origin element's ancestor path from the topmost element ancestor
  in document DFS order, applying each visited element's element ops followed
  by its same-name pseudo ops for every visited element except the origin
  itself (the JS behavior), with per-name counter instance stacks
  (`reset` pushes an instance; `set` / `increment` create an empty-stack
  instance at `def[0]` — 0 for reset/set, 1 for increment — then mutate the
  top). `counter(name, style?)` formats the top value;
  `counters(name, sep, style?)` joins every instance with the CSS string
  separator; styles are `decimal`, `decimal-leading-zero`,
  `lower/upper-roman`, `lower/upper-latin`, `lower/upper-alpha` with JS
  `Number#toString` integer formatting. Missing counters keep the original
  `unsupported` ContentInfo (no fabricated 0). The `content-info` cargo
  feature (default off) exposes per-node ContentInfo rows as an `SCT1` v1
  table via three cfg-gated exports (18 `air_style_*` / 21 wasm exports with
  `content-info` alone, 20 / 23 combined with `abi-v3`; default 15 / 18 and
  abi-v3 17 / 20 unchanged, ABI version 1).
- **Kernel-side facade gap closure (M272, existing outputs only, no new
  exports)**: the existing StyleRecord v2 contract slots the JS emitter left
  unset are now emitted from the kernel's computed entry / effective
  declaration map:
  - word 65/66 `order`: kind 1 (integer) + i32 value (plain decimal truncated
    toward zero, i32 range; matches layout-options `normalizeFlexOrderBypass`);
  - word 70 `alignContent`: `V2_ALIGNMENT` keyword code for the
    layout-options `ALIGN_CONTENT_KEYWORDS` set;
  - word 73/74 `aspectRatio`: kind 1 (ratio) + f32 ratio for the layout
    bridge `parseAspectRatio` grammar (`a / b`, decimal, `auto && <ratio>`;
    `auto`, CSS-wide and invalid values stay unset; an f32-overflowing ratio
    fails the row closed with error 1);
  - word 85 `verticalAlign`: keyword codes 1..8 (`V2_VERTICAL_ALIGN`,
    identical to layout `TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS` / JS
    `STYLE_V2_ENUM.verticalAlign`); numeric `vertical-align` keeps the rev1
    unit/value words 122/123 and leaves word 85 unset (keywords leave rev1
    122/123 zero, matching M117);
  - gridStyle alignment keywords map onto `V2_ALIGNMENT`; `first baseline` and
    `last baseline` are emitted as the append-only codes 23 and 24, and
    `align-items` word 68 carries the effective `align-items` keyword (so
    baseline codes are representable there too); a keyword outside
    `V2_ALIGNMENT` still keeps the fail-closed row error 1.
  Auto-margin flags were already representable: margin unit words
  19/21/23/25 carry `U2_AUTO` and now have an explicit JS `getMarginAuto`
  parity matrix (shorthand, inherit, initial, var(), !important, invalid and
  pseudo inheritance). Existing UST1 side rows remain the data source for the
  structured getters (`gridTracks`, `backgroundLayers`, `shadows`,
  `animations`, `textExtras`, `images`, `clipShapes`, `filters`,
  `backdropFilters`, `transforms`); the M272 suite reconstructs getGridStyle /
  getBackgroundLayers / getStyleShadows / getAnimationStyle / getTextStyle /
  getFlexStyle / aspect-ratio / vertical-align and the representable
  computedBox subset from kernel rows + record words and compares them with
  the JS resolver/layout-options getters. The kernel also follows the M255
  word-119/images policy (emit the images row only for a single image url, a
  non-default `object-fit`, or a non-default `object-position`).
- **Extras-only fail-closed + facade getters (M309, existing outputs only, no
  new exports)**: declarations that have no 128-word record slot or UST1 side
  row now raise the typed row error `2` (`NODE_ERR_UNSUPPORTED`, zeroed row,
  fail-closed) when a valid non-default effective value is present, instead
  of being silently dropped:
  - `mix-blend-mode` other than `normal` (valid keywords mirror JS
    `MIX_BLEND_MODE_KEYWORDS`; invalid values are dropped with error `0` like
    JS);
  - `isolation: isolate` (valid keywords `auto` / `isolate`);
  - `text-decoration` other than `none` (`none`, `underline`, `line-through`,
    `underline line-through` in either order; duplicates/unknown tokens drop
    like JS `isValidTextDecoration`);
  - `outline` declarations with a visible value (`outline` other than `none`,
    `outline-style` other than `none`/`hidden`, `outline-width` other than
    `0`/`0px`; `outline: none` stays error `0`);
  - `::selection` `KIND_PSEUDO` rows whose pseudo rules match (other pseudo
    rows such as `::before` still resolve);
  - `background-clip: text` (solid text fill or gradient text) and an explicit
    `text-gradient` declaration;
  - percentage `border-radius` (including `calc()` with a `%` term): the
    kernel cannot represent box-relative percentages in the px radius words.
  The kernel-resolver facade exposes getters over the existing M272 outputs
  (no wire/schema change, `STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS` shrinks
  to `getBoxExtras` / `getTableSpan` / `getCalcLengths` /
  `getMathLengthDecomps` / `getSideTables` / `setRules`): `getMarginAuto`
  (margin unit words `U2_AUTO`), `getGridStyle` (gridTracks row + record
  words), `getBackgroundLayers` (backgroundLayers row + gradient/image/
  resource rows), `getStyleShadows` (shadows row), `getAnimationStyle`
  (animations row), `getFlexStyle` / `getAlignSelf` / `getAlignContent` /
  `getFlexOrder` (words 65-70), `getAspectRatio` (words 73/74), `getTextStyle`
  (record/paint words + textExtras row), and the reconstructable
  `getComputedBox` subset. Documented residuals: `getTextStyle().wordSpacing`
  and `getComputedBox` `animation` / `transition` / `backgroundClip` have no
  existing slot and are omitted; gradient descriptors are a canonical
  reconstruction from parsed geometry (not verbatim authored text); the
  `getStyleShadows().shadowRef` is the 1-based v2 side-table ref (`0xffffffff`
  when none) while the JS getter returns its 0-based v1 handle; the facade
  `align-items` word inherits the legacy `stretch` default ambiguity.
- **StyleRecord v2 128-word emission** (identical word layout to the former
  JS emitter `src/air-contracts/style-record-v2.mjs` + the paint/font words
  86..107 and side refs 108..119 that the legacy
  `src/air-style/style-record-v2-emit.mjs` used to produce; that legacy JS
  emitter is retired and deleted, and emission now happens in the Rust style
  kernel via `air_style_resolve`) and
  **typed side tables** (raw row shapes, canonical dedup, 1-based ids):
  implemented: `gradients` (linear / repeating-linear / radial / repeating-
  radial / conic / repeating-conic), `shadows` (box/text/combined),
  `transforms` (translate/scale/rotate/rotate3d/rotateX/Y/Z/skew/skewX/skewY/
  matrix/matrix3d with 2D projection), `clipShapes` (polygon/inset/circle/
  ellipse), `filters`, `backdropFilters`, `backgroundLayers` (gradient / url
  layers, size/position incl. 3/4-value edge+offset positions/repeat/clip/
  origin/attachment), `animations` (animation + transition entries with
  keyframes/property string ids), `textExtras`, `tableStyles`, `images`.
  `gridTracks` (M236): `axis` 1 columns / 2 rows / 3 both, `tracks` +
  `columnTracks`/`rowTracks`, and the UST1 extension fields `autoFlow`
  (row|column|dense bits), four placement `GridLine` records, `flags`
  (explicit) and `autoColumns`/`autoRows` track lists. Named grid lines intern
  into the fifth UST1 string-pool category `gridLineNames` (appended after
  `properties`, matching the JS UST1 translator).
- **StyleRecord v2 schema rev 1 (opt-in, M141)**: when the AST1 header flag
  bit1 (`TREE_FLAG_SCHEMA_REV1 = 1 << 1`) is set, emitted records carry
  word 0 = 1 and the rev1 extension words from M112 (contract mirrored by
  `src/air-contracts/style-record-v2.mjs` M136 `decodeStyleRecordV2Strict`):
  - word 120 `displayOverride`: raw display keyword as `SIDE_DISPLAY_*`
    (0 unset, 1..21; e.g. `table-row` = 14, `table-cell` = 21) so
    table-internal displays degraded to `block` in layout word 1 survive;
  - word 121 `textOverflow`: 0 unset, 1 `clip`, 2 `ellipsis`
    (case-insensitive exact keyword; any other value stays 0);
  - words 122/123 `verticalAlign` unit/value: numeric only, unit 0 none,
    1 px, 2 %, 3 em, 4 rem, 5 vw, 6 vh, word 123 = f32 bits (0 when unit 0);
    grammar mirrors M117 `sideVerticalAlignPayload` (plain zero -> px 0;
    `ch`, `calc()` and keywords stay 0/0);
  - word 124 `fontChainId`: 0 placeholder until the font chain registry lands;
  - word 125 `transformPctFlags`: translate percentage bits derived from the
    transforms side row (bits 0/1 = x/y, mask `0xf`; scale percentage flags
    stay unset like M117 field 19);
  - words 126/127 reserved zero.
  Words 1..119 (layout fields, paint/font words, side refs) are identical to
  the rev0 record. With flag bit1 clear (default) the 128-word record is
  byte-identical to the pre-rev1 emitter (word 0 = 0, words 120..127 zero),
  so existing rev0 consumers and the committed `crates/audit-core` link keep
  their exact output. `rev1::validate_style_record` (`src/rev1.rs`) strictly
  validates both revs with the M136 error vocabulary
  (`ReservedWordNonZero`, `UnsupportedSchemaRev`, `InvalidEnum`,
  `InvalidUnit`, `UnitValueMismatch`, `NonFiniteF32`,
  `FontChainOutOfRange`, `InvalidTransformPctFlags`,
  `TransformPctFlagsMismatch`). The emitter runs this validator as a release
  fail-closed self-check before returning a record (an invalid record fails
  the row with error 1 and rolls back interned side rows).
- **Slice 2 value families** (parity against `src/air-style/values.mjs` +
  the former legacy `style-record-v2-emit.mjs`, now retired and deleted;
  emission now happens in the Rust style kernel via `air_style_resolve`):
  - color functions: `hsl()/hsla()/hwb()/lab()/lch()/oklab()/oklch()/color()`
    (`srgb`, `srgb-linear`, `display-p3`) and `color-mix()` (interpolation
    spaces `srgb`, `srgb-linear`, `lab`, `lch`, `oklab`, `oklch`, `hsl`,
    `hwb`; `shorter/longer/increasing/decreasing hue`; nested `color-mix()`;
    `currentcolor`; `calc()`/`clamp()` percentage arguments; alpha), in every
    color-bearing declaration (color, background/border/outline/shadow/filter/
    text-fill/text-stroke/gradient stops) including the `background` shorthand;
  - `radial-gradient()` / `conic-gradient()` families (shape/size/extent
    keywords, explicit radii lengths, `at <position>` centers, `from <angle>`
    conic start, repeating forms) in `background*` declarations, the
    `background` shorthand and gradient side rows;
  - angle units `deg`/`rad`/`grad`/`turn` (JS `parseAngleDegrees` number
    syntax, no exponent) in transform angles, gradient angles/stops and
    `filter: hue-rotate()`; vendor-prefixed gradient functions
    (`-webkit-/-moz-/-ms-linear|radial|conic-gradient(`) parse like the JS
    `GRADIENT_FUNCTION_START_RE`/`parseGradient`;
  - `background` shorthand expansion mirroring JS `expandBackground`:
    comma-separated layers of color / image (`url()`, gradient) / position /
    `size` after `/` / repeat / attachment / origin+clip box keywords,
    color-only final layer, `var()` substituted before expansion, malformed
    values dropped identically on both sides (`background: bogus`,
    `background: red, blue`, `10px / cover`, double `/`);
  - `rotate`/`rotate3d`/`rotateX`/`rotateY`/`rotateZ`/`skew`/`skewX`/`skewY`
    transform functions (exact 2D projection, incl. `matrix3d`);
  - 3/4-value `background-position` edge+offset forms (`left 10px top`,
    `right 10% bottom 20px`), including percentage `calc()` offsets represented
    on axis kind 3 (`edgeOffset`) with `pxTerm` (linear unit);
  - percentage-affine `calc()` lengths (`calc(10% + 2px)` etc.) carry unit
    `linear` + `pxTerm` on the length row like JS `calcLengthOrLinear`, in
    gradient centers / explicit radii / stop offsets, `background-size`
    axes, `transform-origin`, clip-shape lengths and background-position
    axis rows (axis kind 2/3). Whether a `%` expression is representable is
    decided by a port of the JS symbolic `decomposeAffinePercentCalc`
    (piecewise-affine segments in the percentage base), so same-kind
    percentage `min()`/`max()`/`clamp()` stay affine
    (`calc(min(10%, 100%) + 2px)` → linear 10 + pxTerm 2) while piecewise
    mixed-unit forms fail closed with error `1` exactly like the JS emitter;
  - `animation`/`transition` declarations and their longhands → `animations`
    side table (effect/duration/delay/easing/cubic-bezier/steps/iteration/
    direction/fill/play-state).

No runtime wiring: `StyleResolver` / `resolver.mjs` / `selector.mjs` are
untouched; the legacy `style-record-v2-emit.mjs` JS emitter is retired and
deleted, with emission now in the Rust style kernel via `air_style_resolve`.
Nothing here is wired into `src/air-assembly` or the WX engine bundle.

## Out-of-slice (fail-closed typed row errors, never silent defaults)

Per-node error codes returned by `air_style_errors_ptr` (also `NodeError`):

- `0` OK
- `1` non-representable in the rev-0 128-word schema (e.g. an `aspect-ratio`
  whose numeric ratio overflows f32, unresolved
  percentage `calc()` flex-basis decomposition, mixed-unit or piecewise
  `min()`/`max()`/`clamp()` percentage math that JS
  `decomposeAffinePercentCalc` cannot reduce to one affine row (e.g.
  `background-size: clamp(100px, 50%, 300px)`,
  `calc(1px + clamp(10%, 5px, 20%))`, in all length-row contexts), non-finite
  values, invalid
  `background-repeat`/`background-origin`/`background-attachment` keywords
  that the JS emitter rejects with a `RangeError` — including a `background`
  shorthand box keyword `text` that lands on the origin list — and linear
  percentage lengths in rows whose rev-0 unit table rejects `linear`, such as
  table `border-spacing`)
- `2` unsupported feature (the kernel reports the typed row error instead of
  silently diverging):
  - extras-only declarations with no 128-word record or UST1 side-table slot
    (M309): `mix-blend-mode` other than `normal`, `isolation: isolate`,
    `text-decoration` other than `none`, visible `outline` declarations,
    `::selection` pseudo rows, `background-clip: text` / `text-gradient`, and
    percentage `border-radius` (including `calc()` with `%`);
  - unresolvable `env()` in a non-custom declaration value: an unknown env
    name without a fallback (`env(no-such-var)`), a nested fallback that is
    itself unresolvable (`env(a, env(no-such-var))`), a malformed call
    (unterminated `env(`) or an unusable (negative/non-finite) viewport —
    including values produced by `var()` substitution from custom properties.
    Known safe-area names (`safe-area-inset-top/right/bottom/left`, camelCase
    and underscore spellings accepted) and unknown names with a resolvable
    fallback resolve exactly like JS (fallback substitution is bounded to 8
    rounds). An unreferenced custom property holding `env()` stays error `0`,
    matching the JS resolver. M236: `env()` is resolved in the same contexts
    as JS — resolve-time unit slots/margins/padding/border/radius,
    letter-spacing, font-size, line-height, flex-basis, filters, shadows,
    transforms, row/column-gap (calc form) — using the tree safe-area insets;
    emit-time side-table evaluations (clip-path, object-position, gradient
    center/stop, background-position/size, grid track calc) mirror the JS
    emitter's viewport, which drops safe-area insets (0px). Bare `env()` in
    places the JS parser rejects (shadows, transform, clip-path,
    object-position, background shorthand, grid track lists, gap shorthand,
    colors) is dropped on both sides with error `0`.

Rows with an error keep the previous zeroed record (no partial/silent data).
If an emit-time error happens after a node already interned side-table rows
(e.g. a gradient followed by an invalid `background-repeat`), the rows are
rolled back so the side-table stream contains no orphan rows or string pool
entries.

### Parity-safe invalid values (no row error)

These values are invalid for the JS resolver too, so the kernel follows the
same drop/default behavior with error `0` (and they are exercised in the parity
corpus):

- `caption-side` keywords outside `top/bottom/left/right` (e.g. `top-outside`);
- unknown CSS length units (e.g. `width: 2rch`); both sides support only
  `px/em/rem/ch/%/vw/vh`, unitless zero and `calc()`;
- 3/4-value `object-position` (`left 10px top`, `left 10px top 20px`): JS
  `parseObjectPosition` accepts at most 2 tokens, so the declaration is
  dropped and the default `50% 50%` applies on both sides;
- invalid `object-fit`, `clip-path` and malformed `animation`/`transition`
  values dropped by the JS side-table filters (e.g. `animation: spin 1s 2s 3s`,
  `animation: spin 1s steps(1, jump-none)`, `transition: opacity 1s 2s 3s`);
- malformed `background` shorthand values dropped by JS `expandBackground`
  too (`background: bogus`, `background: red, blue`, `background: 10px /
  cover`, double `/`), so both sides keep the default background with error
  `0`; `background` shorthand values whose longhand side rows the JS emitter
  rejects with a `RangeError` (`background: url(a.png) text`, origin `text`)
  report typed error `1` on both sides;
- other invalid length/color values dropped by the JS side-table filters;
- M272 gap declarations that the layout bridge normalizers reject stay
  unset with error `0`: `order` with exponent syntax or outside the i32
  range, `align-content` outside the layout-options keyword set, `aspect-ratio`
  `auto`/`a / 0`/negative/bogus, `vertical-align` `ch`/`calc()`/bogus (keyword
  `vertical-align` maps to word 85; numeric stays on rev1 words 122/123).
  GridStyle alignment keywords `first baseline` / `last baseline` map onto
  the append-only `V2_ALIGNMENT` codes 23/24 (and `align-items` word 68
  carries the effective `align-items` keyword); any other keyword outside
  `V2_ALIGNMENT` still fails closed with row error `1`;
- M309 extras-only invalid values are dropped like JS (error `0`):
  `mix-blend-mode` / `isolation` outside their keyword sets,
  `text-decoration` with unknown/duplicate tokens, and a comma-separated
  `background-clip` list (the JS validator accepts only a single keyword, so
  both sides drop it); `mix-blend-mode: normal`, `isolation: auto`,
  `text-decoration: none`, `outline: none`, `outline-width: 0px` and px/
  non-percentage `border-radius` stay error `0`;
- invalid grid track/line/auto-flow values that JS drops (`subgrid`,
  `grid-template-columns: bogus`, `grid-auto-flow: bogus`,
  `grid-column-start: 0`, auto-only `repeat(...)`/`[name]` in
  `grid-auto-*`, malformed `repeat()`/`minmax()`/`fit-content()` bodies):
  template tracks fall back to `[]`, auto tracks to `[auto]`, lines to `auto`,
  auto-flow to `row`, and an invalid declaration is filtered out — error `0`
  on both sides. `env()` inside a grid track list is not a JS grid math
  function, so bare/fallback `env()` track lists fall back to `[]`; a
  `calc()` track with `env()` resolves at emit time with the emitter's
  zero-inset viewport, matching JS.

### Facade getters and remaining gaps (M272 + M309)

No new exports were added (default 15/18, abi-v3 17/20, content-info 18/21 /
20/23 unchanged; ABI version 1). Kernel outputs now cover: margin auto
(margin unit words `U2_AUTO`), vertical-align keyword (word 85) and numeric
(rev1 words 122/123), flexStyle (alignSelf word 69 / alignContent word 70 /
order words 65-66), aspect-ratio (words 73-74), getGridStyle for
template-track grids (gridTracks row + record words), getBackgroundLayers
(parsed gradient/url geometry), getStyleShadows, getAnimationStyle,
getTextStyle fields and the computedBox subset backed by existing rows/record
words. M309 exposes these through `src/air-style/kernel-resolver.mjs` facade
getters and fails closed on extras-only declarations (see the M309 bullet
above). Still not representable in the existing outputs (facade/contract
follow-ups):

- `getCalcLengths` / `getMathLengthDecomps`: the kernel folds `calc()` into
  the PCT/PX slots (and margin fold) like the JS resolver, but the
  decomposition expression / affine branch payload has no existing record or
  UST1 side-table slot (facade keeps `UNSUPPORTED_METHOD` stubs).
- `getTextStyle().wordSpacing`: no record word or textExtras field exists;
  the facade omits the field (the JS layout-options adapter keeps its own
  computation where effective declarations are available).
- `getComputedBox` subset: `animation` / `transition` composed shorthand
  strings and `backgroundClip` for solid text fill with no background layers
  (per-layer clip codes exist in backgroundLayers rows) are omitted; the
  facade returns the representable fields (objectFit/objectPosition/clipPath/
  filter/backdropFilter/fontVariantNumeric/fontStyle/whiteSpace/wordBreak/
  overflowWrap/transformOrigin/textStroke/textFillColor/boxShadow/textShadow/
  backgroundLayers + derived `relevant`). The M240 box residuals
  `textDecoration`, `selectionStyle`, `mixBlendMode`, `isolation` and
  percentage `radiusRaw` / `background-clip:text` now fail the row closed with
  error `2` instead of silently dropping.
- `getGridStyle` for track-less grid declarations (`grid-auto-flow` etc.
  without template tracks): the gridTracks row schema requires at least one
  track, so autoFlow/placement/autoColumns/autoRows are only carried when a
  template track list exists; the alignItems default also stays ambiguous
  between legacy `stretch` and gridStyle `normal` (same as the JS emitter).
- `getBackgroundLayers` cannot distinguish `background-image: none` (JS `[]`)
  from an undeclared property (JS `null`) because both keep word 114 / row ref
  0; gradient rows carry parsed geometry, not raw descriptor text, so radial/
  conic descriptors and percentage-`calc()` length expressions are canonical
  reconstructions (track percentage-calc lengths reconstruct a canonical
  `calc(...)` expression too).
- `getBoxExtras` still has no v2 record: the facade keeps its
  `UNSUPPORTED_METHOD` stub and the view omits it. `getTableSpan` is host DOM
  data; `getSideTables` is the retired v1 table surface; `setRules` is
  construction-time (create a new resolver); keyframes remain a host sidecar.
- gridStyle alignment keywords `first baseline` and `last baseline` are
  emitted as the append-only `V2_ALIGNMENT` codes 23 and 24 (`align-items`
  word 68 also carries baseline codes from the effective declaration); a
  keyword outside `V2_ALIGNMENT` still fails closed with row error 1. The JS layout-options
  vertical-align bypass also omits `sub` / `super` while kernel word 85
  carries all 8 layout keywords.
- JS consumer follow-ups (historical): the legacy
  `src/air-style/style-record-v2-emit.mjs` emitter (now retired and deleted;
  emission now happens in the Rust style kernel via `air_style_resolve`) left
  words 65/66/70/73/74/85 unset, and the former `audit-core` dists (v1/v2/v3,
  retired and deleted; the sole current artifact is the ABI 5
  `crates/audit-core/dist/audit_core.wasm`) embedded the pre-M272 style kernel
  and needed a rebuild (owned by the core-rebuild mission, not M309).
  Out-of-scope parity tests that compare standalone kernel records against
  the un-updated JS emitter or the pre-M272 unified core
  (`test/air-kernel-bridge/style-kernel-bridge.test.mjs`,
  `test/air-kernel-core/style-unified-core-sst1.test.mjs`) turned red on the
  new gap words / fail-closed extras until that follow-up landed.
  `test/air-assembly/m260-style-kernel-mode.test.mjs` still pins the old
  omitted facade-view getters (`getMarginAuto` / `getGridStyle` /
  `getBackgroundLayers` / ...) and is expected to flip to
  `typeof view[name] === 'function'` once its owner updates it.

### Known numeric jitter (documented)

- `oklch()`/`oklab()` → sRGB conversion can differ by 1 f64 ULP between Rust
  `f64::powf` and JS `**` (e.g. `oklch(0.6 0.1 200)` blue channel
  `0.5948090920886631` vs `0.5948090920886632`). The 128-word records (f32
  payload) match; side rows are compared with exact `deepEqual`, so the parity
  corpus keeps `oklch()`/`oklab()` colors in record-only slots (color,
  background-color, border-color) and does not put them in gradient stop /
  shadow color rows.

## ABI (wasm32-unknown-unknown, 0 imports, ~693 KB default / ~700 KB abi-v3 / ~719 KB content-info / ~725 KB abi-v3+content-info)
Exports (`air_style_*` namespace):

- `air_style_abi_version() -> 1`
- `air_style_session_new() -> handle` / `air_style_session_free(handle)`
- `air_style_input_ensure(len) -> ptr` (shared input scratch staged in the
  `audit-arena` singleton's Style slot, 64-byte aligned; resets only the Style
  slot cursor, so repeated staging stays at the slot base instead of growing
  without bound; returns `0` fail-closed when `len` exceeds the 64 MiB arena
  cap or allocation fails, leaving the arena unchanged; write bytes at `ptr`
  then pass `(ptr, len)`; always re-read `memory.buffer`)
- `air_style_input_ptr() -> ptr` (current Style slot base pointer without
  resizing; equals the pointer returned by a successful
  `air_style_input_ensure`, including `air_style_input_ensure(0)`; callers must
  gate writes on a non-zero `air_style_input_ensure` result)
- `air_style_register_rules(handle, ptr, len) -> status` (0 OK, 1..9 APR1
  error codes matching JS `decodePrecompiledRules` acceptance; 6/7 map to
  `TypeError`, the rest to `RangeError`; 10 bad handle, 11 out-of-bounds,
  12 misaligned; M212 zero-copy input: the blob is borrowed directly from the
  shared `audit-arena` Style slot window and decoded in place without copying
  into an owned `Vec`; for `len > 0`, `[ptr, ptr + len)` must lie inside the
  live Style slot window, validated fail-closed with typed
  `audit_arena::ArenaError` semantics — null pointer, pointers outside the
  slot (including other namespace slots or unrelated linear-memory addresses),
  stale pointers from before an arena relocation, spans crossing the slot end
  and oversized lengths return 11 (`ArenaError::Bounds`), while an in-window
  pointer that is not 4-byte aligned returns 12
  (`ArenaError::Misaligned`); a bad handle is reported before pointer
  validation; a zero-length input is accepted at any pointer, never
  dereferenced, and decoded as an empty (truncated) APR1 blob; atomic: on
  error previous rules stay)
- `air_style_set_tree(handle, ptr, len) -> status` (0 OK, `100 + tree_err`
  with tree errors 1..8 (`101` magic, `102` version, `103` truncated, `104`
  limit, `105` bad parent/leaf violation, `106` bad kind, `107` bad flag,
  `108` bad pseudo name; M248 adds AST1 header flag bit3 media-context block
  whose invalid enum words / unknown global pseudo-state bits / unknown
  header flag bits report 107, non-finite or negative aspect ratio reports
  104 and a truncated block reports 103), 10 bad handle, 11/12 pointer
  validation as above, same atomicity)
- `air_style_resolve(handle) -> status` (0 OK; 20 rules missing, 21 tree
  missing)
- `air_style_node_count(handle)`, `air_style_styles_ptr(handle)` (node_count *
  128 u32 words, one row per AST1 node; text/document/comment nodes are zero
  rows, pseudo rows are emitted for `KIND_PSEUDO` nodes and stay zeroed when
  no pseudo-element rule matches), `air_style_errors_ptr(handle)` (node_count
  u32 row errors), `air_style_recomputed_count(handle)` (rows successfully
  emitted: element rows + resolved pseudo rows; unresolved/errored rows are
  excluded)
- `air_style_side_bytes_ptr/len(handle)` (non-canonical UST1 v1 side-table
  stream incl. the merged string pool; legacy SST1 v2 dumps stay decodable
  through `decode_side_tables` and the JS bridge for migration),
  `air_style_side_row_count(handle, kind 0..11)`

### Content-info exports (`content-info` feature, default off, M252)

Cargo feature `content-info = []` (default features stay empty; not part of
`abi-v3`) adds three `#[cfg(feature = "content-info")]` exports. Export
counts per feature combination (all 0 imports, ABI version 1). The former
per-feature standalone `dist*/` artifact directories named in this table are
retired and deleted from the repo; the sole committed artifact is the ABI 5
`crates/audit-core/dist/audit_core.wasm`:

| features | `air_style_*` functions | wasm exports | artifact |
| --- | --- | --- | --- |
| default | 15 | 18 | `dist/audit_style_kernel.wasm` |
| `abi-v3` | 17 | 20 | `dist-v3/audit_style_kernel.wasm` |
| `content-info` | 18 | 21 | `dist-content/audit_style_kernel.wasm` |
| `abi-v3,content-info` | 20 | 23 | `dist-content-v3/audit_style_kernel.wasm` |

- `air_style_content_count(handle) -> u32`: number of `SCT1` content rows
  (aligned with `air_style_node_count` / `records` rows; `0` before resolve
  or for a bad handle).
- `air_style_content_ptr(handle) -> u32`: pointer to the session-owned
  `SCT1` v1 content table (`0` before resolve or bad handle; valid until the
  next mutating call, same lifetime as the other output pointers).
- `air_style_content_len(handle) -> u32`: byte length of the `SCT1` table
  (`0` before resolve or bad handle). `resolve` fails closed with status
  `30` (`STATUS_SIDE_ENCODE_FAILED`) if the table cannot be encoded; the
  previous output, side bytes and content bytes stay untouched (atomic).

Row semantics (one row per AST1 node index, absent when the node has no
effective `content` declaration):

- element rows carry the parse-only `contentInfo` (`{kind, raw, text,
  unsupported}`) of JS `computeElementEntry` (no counter resolution; e.g.
  `content: counter(x)` stays `unsupported` with `text: ""`);
- resolved `KIND_PSEUDO` rows carry the JS `getPseudoContent` result:
  `counter()` / `counters()` content is resolved to `kind: "string"` with the
  resolved `text` and `unsupported: []` when the only unsupported names are
  `counter` / `counters` and every referenced counter is in scope; otherwise
  the original `unsupported` record is kept (missing counter / mixed
  `attr()` etc. -> `text: ""`); unmatched pseudo nodes and nodes without
  `content` are absent (`kind` 0).

`SCT1` v1 wire format (little-endian):

| offset | type | field |
| --- | --- | --- |
| +0 | `[u8;4]` | magic `SCT1` |
| +4 | u32 | version `1` |
| +8 | u32 | node_count |
| +12 | u32 | string_count |
| +16 | u32 | pool_bytes (sum of `4 + len` over pool entries) |
| +20 | u32 | flags (`0`; unknown bits fail closed) |
| +24 | pool | `string_count` × (`u32 byte_len` + UTF-8 bytes), ids 1-based in encounter order (row order, raw then text, non-empty strings only; id 0 = empty string) |
| +24+pool_bytes | rows | `node_count` × 16 bytes: `kind` u32 (`0` absent, `1` string, `2` none, `3` normal, `4` unsupported), `raw_id` u32, `text_id` u32, `unsupported_codes` u32 |

`unsupported_codes` packs up to 8 unique unsupported names in encounter
order, 4 bits each, lowest nibble first (`0` terminates): 1 `attr`,
2 `counter`, 3 `counters`, 4 `url`, 5 `open-quote`, 6 `close-quote`,
7 `no-open-quote`, 8 `no-close-quote`. A zero-node tree still emits the
24-byte header. The format is feature-local (no change to UST1 / SST1 / the
StyleRecord v2 layout).

Recommended path for a later Core ABI profile revision (out of scope here):
keep `content-info` default-off in the standalone crate; a future Core ABI v3
profile can either enable it as a named profile feature (export counts then
follow the M237 plan for 172 functions / 175 exports) or fold ContentInfo
into a later canonical UST1 table revision (13th table) once `audit-ust1` and
the JS codec can accept the additive table — the current `SCT1` stream is
deliberately separate so both frozen standalone surfaces and the UST1 wire
contract stay untouched.

JS / consumer follow-ups (no `src/` edits in M252):

- `src/air-kernel-bridge/style-kernel-bridge.mjs` needs an `SCT1` decoder
  (magic-dispatch alongside UST1/SST1) and accessors exposing the per-node
  ContentInfo rows (with absence as `null`);
- `src/air-assembly/layout-options.mjs` `pseudoContentFor` / `pseudo-elements.mjs`
  can consume kernel content rows instead of `StyleResolver#getPseudoContent`
  once the bridge exposes them (the M235 cutover gap);
- `src/air-style/resolver.mjs` / `values.mjs` remain the JS parity reference
  until then; no production AST1 encoder change is needed (pseudo nodes are
  already encoded as `KIND_PSEUDO` trailing nodes);
- unified `audit-core` dists (v1/v2/v3) embed the pre-M252 style kernel and
  need their next rebuild to pick up the always-on `content` / `counter-*`
  cascade validation (valid-input records/side bytes unchanged) and, if
  desired, the default-off `content-info` feature.

### Selector parser exports (`selector-parse` feature, default off, M392)

Cargo feature `selector-parse = []` (default features stay empty; not part of
`abi-v3` / `content-info`) adds the VNODE-1a selector parser slice from the
M357 survey: a Rust port of both runtime selector parsers —
`src/air-style/selector.mjs` `parseSelectorList` (style dialect, dialect `0`)
and `src/air-vnode/query.mjs` `parseSelectorGroup` / `parseComplexSelector` /
`parseCompound` / `parseAttrSelector` / `parseNth` (query dialect, dialect
`1`) — implemented in `src/selector_parse.rs` (always compiled for Rust
callers and tests; the `air_style_selector_*` wasm exports are
`#[cfg(feature = "selector-parse")]`). The JS oracle parsers stay untouched
(no runtime wiring in this slice; the default JS resolver / query paths keep
their parsers until the core profile flip).

Export counts per feature combination (all 0 imports, ABI version 1; the new
selector exports use the existing `air_style_*` namespace, no new capability
bit; the former standalone `dist*/` artifact directories named in this table
are retired and deleted, with the ABI 5 `crates/audit-core/dist/audit_core.wasm`
the sole committed artifact):

| features | `air_style_*` functions | wasm exports | artifact |
| --- | --- | --- | --- |
| default | 15 | 18 | `dist/audit_style_kernel.wasm` |
| `abi-v3` | 17 | 20 | `dist-v3/audit_style_kernel.wasm` |
| `content-info` | 18 | 21 | `dist-content/audit_style_kernel.wasm` |
| `abi-v3,content-info` | 20 | 23 | `dist-content-v3/audit_style_kernel.wasm` |
| `selector-parse` | 23 | 26 | `dist-selector/audit_style_kernel.wasm` |
| `abi-v3,content-info,selector-parse` | 28 | 31 | (not committed; build on demand) |
| `values-parse` | 26 | 29 | `dist-values-parse/audit_style_kernel.wasm` |
| `inline-parse` | 26 | 29 | `dist-inline-parse/audit_style_kernel.wasm` |
| `clip-geometry-box` | 18 | 21 | `dist-clip-geometry-box/audit_style_kernel.wasm` |
| `values-parse-ext` | 59 | 62 | (not committed; build on demand) |
| `inline-parse-ext` | 29 | 32 | (not committed; build on demand) |
| `values-parse-ext,inline-parse-ext` | 73 | 76 | `dist-values-ext/audit_style_kernel.wasm` |

Exports (stateless, thread-local last-program / last-error slot; the input
selector text is borrowed from the shared `audit-arena` Style slot window
exactly like `air_style_register_rules`, `len == 0` accepted at any pointer,
status `11` out-of-bounds / `12` misaligned on bad spans):

- `air_style_selector_abi_version() -> 1`
- `air_style_selector_parse(ptr, len, dialect) -> status`: `0` ok; `1..=9`
  parse error categories (`1` generic syntax, `2` limit — nesting depth > 64
  or complex chain > 256 parts, `3` unsupported pseudo (style), `4`
  unterminated bracket/paren/string, `5` dangling escape, `6` invalid
  `:nth-*()` argument, `7` invalid attribute selector, `8` empty selector /
  missing argument, `9` invalid UTF-8 or unknown dialect); `11`/`12` pointer
  validation as above. On success the CSP1 program replaces the thread-local
  program buffer and the error slot is cleared; on failure the program buffer
  is cleared fail-closed (no stale program can be read) and the error slot
  stores code / position / message. `dialect`: `0` style, `1` query.
- `air_style_selector_program_ptr() -> u32` (CSP1 program bytes; `0` when no
  successful parse is stored; valid until the next selector parse)
- `air_style_selector_program_len() -> u32`
- `air_style_selector_error_code() -> u32` (`0` after a successful parse)
- `air_style_selector_error_position() -> u32` (UTF-16 code-unit offset
  matching the JS `SelectorError.position`; `0xffffffff` when the JS error
  carries no position — all query-dialect errors — or after success)
- `air_style_selector_error_message_ptr() -> u32` / `_len() -> u32`
  (UTF-16LE message text, byte length = units * 2; `0`/`0` when empty). The
  message matches the JS oracle message text verbatim (e.g.
  `Unsupported pseudo-class ':unknown'`, `Dangling combinator '>'`,
  `invalid :nth-child() argument "foo"`).

CSP1 program layout (little-endian, deterministic by construction; strings
are UTF-16 code units so JS string semantics — including lone surrogates
produced by query-dialect hex escapes — round-trip exactly):

```text
header  : "CSP1" | u32 version=1 | u32 dialect (0 style, 1 query) |
          u32 flags=0 | u32 selector_count
string  : u32 utf16_unit_count | unit_count * u16 LE
optstr  : u8 present (0/1) | [string]
spec    : u32[3]  (id, classAttrPseudo, type)
```

Style payload (after the header): `text:string`, `spec`, then each complex
selector: `spec`, `pseudoElement:optstr`, `u32 part_count`, `part_count *
compound`, `u32 combinator_count`, `combinator_count * u8` (`0 ' ' 1 '>' 2
'+' 3 '~'`). Compound: `spec`, `pseudoElement:optstr`, `u32 simple_count`,
`simple_count * simple`. Simple: `u8 kind` (`1 type, 2 universal, 3 id,
4 class, 5 attr, 6 pseudo`) + `spec` + payload: type/id/class = `name:string`;
attr = `name:string, u8 op (0 none, 1 '=', 2 '~=', 3 '|=', 4 '^=', 5 '$=',
6 '*='), value:optstr, u8 ci`; pseudo = `name:string, u8 variant`: `0` simple
(no payload), `1` selectors (`u32 count`, complexes), `2` has (`u32 count`,
each `u8 anchor (0 ' ' 1 '>' 2 '+' 3 '~')` + complex), `3` nth (`f64 a, f64
b, arg:string, of:u8 present [+ u32 count, complexes]`).

Query payload (after the header): `u32 selector_count`, then each complex
selector (the `parseComplexSelector` array): `u32 part_count`, each part `u8
combinator (0 null, 1 ' ', 2 '>', 3 '+', 4 '~')` + compound. Compound:
`tag:optstr, id:optstr, u32 class_count, classes, u32 attr_count, attrs
(name:string, u8 op, value:optstr, u8 ci), u32 pseudo_count, pseudos, u8
unsupported`. Pseudo: `name:string, u8 variant`: `0` plain, `1` groups (`u32
count`, complexes), `2` has (`u32 count`, each `u8 combinator (1..4)` +
complex), `3` arg (`string`), `4` nth (`f64 a, f64 b`), `5` nth-of (`f64 a,
f64 b, u32 count`, complexes).

Parity / limits (all verified by Rust unit + integration tests and the JS
parity suites `test/air-style/selector-parse-rust-parity.test.mjs` /
`test/air-vnode/query-selector-parse-rust-parity.test.mjs` against the JS
oracles, including differential fuzz):

- Style dialect: namespaces (`ns|E`, `*|E`, `|E`), legacy pseudo-elements,
  `::pseudo(args)` normalization, user-action pseudo-classes after a
  pseudo-element, `:not/:is/:where` (specificity = inner list max, `:where`
  zero), `:has` relative anchors, `:nth-*(An+B of S)` (safe-integer check,
  `of` list specificity), specificity triples, `MAX_SELECTOR_DEPTH = 64`,
  `MAX_COMPLEX_PARTS = 256`, `SelectorError` message + UTF-16 position parity
  (nested selector lists carry the inner text as `.selector`, same as JS).
- Query dialect: 26 state pseudos, structural pseudos, `:lang()/:dir()`,
  `:is/:where/:matches/:not` complex groups, `:has` relative lists,
  `:nth-*(of S)`, pseudo-elements and unknown pseudos set `unsupported = true`
  without throwing, attribute names keep case, query escapes preserve lone
  surrogates (`\d800`) and map 0 / > 0x10ffff to U+FFFD exactly like
  `query.mjs` `readCssEscape`, `SelectorSyntaxError` message parity (no
  positions, like JS).
- UTF-8 ABI boundary: raw input bytes are UTF-8, so a lone surrogate cannot
  appear in the raw input (only through an escape sequence inside the text);
  Rust unit tests exercise the internal `&[u16]` API with lone surrogates.
- Out of scope for this slice (M357 survey §9): the VNODE-1b vnode query
  matcher / VQ1 snapshot, inline-style parsing (PARSE-1), linking the
  selector parser into `audit-core` (a future default-off `abi-v4` profile +
  `CAP_SELECTOR`), JS-side adapter wiring, and retiring the JS parser bodies.

### Values parse exports (`values-parse` feature, default off, M489)

Cargo feature `values-parse = []` (default features stay empty; not part of
`abi-v3` / `content-info` / `selector-parse`) adds a bounded C ABI over the
existing internal Rust value parsers in `src/values.rs` (`parse_length`,
`parse_color`, `parse_filter_list`, `parse_transform`), implemented in
`src/values_parse.rs` (`air_style_value_*` wasm exports are
`#[cfg(feature = "values-parse")]`; the module itself is only compiled with
the feature). The JS oracle `src/air-style/values.mjs` stays untouched (no
runtime wiring in this slice; the next PARSE-1d wave consumes these exports
from render-plan / anim / layout consumers).

Export counts (all 0 imports, ABI version 1; new exports use the existing
`air_style_*` namespace, no new capability bit): `values-parse` alone is
**26 `air_style_*` functions / 29 module exports**
(`dist-values-parse/audit_style_kernel.wasm`); the existing committed dists
stay frozen (default 15 / 18, abi-v3 17 / 20, content-info 18 / 21,
abi-v3+content-info 20 / 23, selector-parse 23 / 26, selector-query 28 / 31).

Input/status contract (stateless, thread-local last-result slot; input text
is UTF-8 borrowed from the shared `audit-arena` Style slot window exactly
like `air_style_selector_parse`; `len == 0` is accepted at any pointer and
reports `1` empty input; status `11` out-of-bounds / `12` misaligned on bad
spans):

| status | meaning |
| --- | --- |
| `0` | ok |
| `1` | empty input (whitespace-only or `len == 0`) |
| `2` | parser rejected the value (`VALUE_ERR_INVALID`) |
| `3` | input is not valid UTF-8 (`VALUE_ERR_BAD_INPUT`) |
| `4` | bounded limit exceeded or numeric field not representable as finite f32 (`VALUE_ERR_LIMIT`) |
| `11` | out-of-bounds span |
| `12` | misaligned pointer |

On success the fixed-stride record buffer and the auxiliary UTF-8 text
buffer replace the previous result and the error slot is cleared; on any
failure both buffers are cleared fail-closed (no stale record can be read)
and the error slot stores the status. Result pointers stay valid until the
next `air_style_value_parse_*` call (they point into persistent wasm-owned
thread-local `Vec`s; no caller pointer is ever wrapped in a `Vec` or freed).

Exports:

- `air_style_value_abi_version() -> 1`
- `air_style_value_parse_length(ptr, len) -> status`: one 16-byte record
  `[unit, value f32, exprOff, exprLen]`; unit codes `0 px, 1 em, 2 rem, 3 ch,
  4 %, 5 vw, 6 vh, 7 auto, 8 none, 9 calc`; for `calc()` the expression text
  is copied into the text buffer and `exprOff`/`exprLen` index it
  (`exprOff = 0xffffffff` / `exprLen = 0` for every other unit).
- `air_style_value_parse_color(ptr, len, has_current, r, g, b, a) -> status`:
  one 16-byte record `[r, g, b, a]` as f32; `has_current != 0` supplies the
  `currentcolor` / `color-mix()` current color from the f32 arguments.
- `air_style_value_parse_filter(ptr, len, cur_r, cur_g, cur_b, cur_a,
  parent_font_size, root_font_size, viewport_w, viewport_h) -> status`: one
  44-byte record per step `[kind, value, offsetX, offsetY, blur, color r,
  color g, color b, color a, urlOff, urlLen]` (f32 fields as f32 bits; kind
  uses the `contract::FILTER_KIND_*` codes `1 blur, 2 brightness, 3 contrast,
  4 grayscale, 5 invert, 6 opacity, 7 saturate, 8 sepia, 9 hue-rotate,
  10 url, 11 drop-shadow`); `url()` text is copied into the text buffer
  (`urlOff = 0xffffffff` / `urlLen = 0` for non-url steps); `none` yields 0
  records (ok); capped at 1024 steps.
- `air_style_value_parse_transform(ptr, len, parent_font_size,
  root_font_size, viewport_w, viewport_h) -> status`: one 48-byte record
  `[m0..m5, pctW0, pctW1, pctH0, pctH1, hasPercent, reserved]` (f32 fields
  as f32 bits; `pctW`/`pctH` are the percent-unit translation coefficient
  vectors matching JS `parseTransform`: `tx += (pctW[0]*W + pctH[0]*H)/100`,
  `ty += (pctW[1]*W + pctH[1]*H)/100`; `none` and malformed input fail
  closed with status 2).
- `air_style_value_result_ptr() -> u32` (`0` when empty)
- `air_style_value_result_count() -> u32` (record count; `0` after failure)
- `air_style_value_result_stride() -> u32` (record byte stride `16` length /
  color, `44` filter step, `48` transform; `0` after failure)
- `air_style_value_text_ptr() -> u32` / `air_style_value_text_len() -> u32`
  (auxiliary UTF-8 text buffer for `calc()` expressions and filter `url()`
  strings; `0`/`0` when empty; capped at 4 MiB per call)
- `air_style_value_error_code() -> u32` (`0` after success)

Limits: `MAX_FILTER_STEPS = 1024`, `MAX_TEXT_BYTES = 4 MiB`; any numeric
field that parses in f64 but overflows f32 fails closed with status `4`.
Rust callers/tests use the pointer/usize analogues
`values_parse_length_arena`, `values_parse_color_arena`,
`values_parse_filter_arena`, `values_parse_transform_arena` and the
`values_parse::abi_state` accessors. Tests:
`crates/audit-style-kernel/tests/values_parse.rs` (Rust, `--features
values-parse`) and `test/air-style-kernel/values-parse-abi.test.mjs`
(self-contained Node suite over the committed `dist-values-parse` wasm, no
cargo needed).

### Inline parse exports (`inline-parse` feature, default off, M501)

Cargo feature `inline-parse = []` (default features stay empty; not part of
`abi-v3` / `content-info` / `selector-parse` / `values-parse`) adds a bounded
C ABI port of the inline CSSOM declaration parser and shorthand expansion
semantics from `src/air-vnode/style.mjs` (`parseCssText` + `_applyCssText`
merge, `_setProp` / `_expandForWrite`, `SHORTHAND_LONGHANDS`,
`expandShorthandValue`, `expandBackgroundValue`, `serializeEntries` same-value
comparison) plus the per-property longhand grammar registry from
`src/air-vnode/style-grammar.mjs` (`LONGHAND_GRAMMAR_PROPERTIES`,
`isValidLonghandValue`, `isDynamicDeclarationValue`). Implementation:
`src/inline.rs` + `src/inline_grammar.rs`; the `air_style_inline_*` wasm
exports are `#[cfg(feature = "inline-parse")]` in `abi.rs` (appended
end-of-file so every existing profile's source layout stays byte-stable) and
the `core_embed.rs` export-surface table / `init` / `force_link` entries are
cfg-gated the same way. The JS oracle files stay untouched (no runtime wiring
in this slice; the follow-up mission wires the JS adapter). The existing six
committed dists are unchanged.

Export counts (all 0 imports, ABI version 1; new exports use the existing
`air_style_*` namespace, no new capability bit): `inline-parse` alone is
**26 `air_style_*` functions / 29 module exports**
(`dist-inline-parse/audit_style_kernel.wasm`); default stays 15 / 18 and the
other committed dists stay frozen (abi-v3 17 / 20, content-info 18 / 21,
abi-v3+content-info 20 / 23, selector-parse 23 / 26, selector-query 28 / 31,
values-parse 26 / 29). `cargo check` in `crates/audit-core` with default
features and with `--features abi-v5` both pass with this feature off (the
dependent core crate links the default style-kernel surface unchanged).

Input/status contract (stateless, thread-local entry list + last-result
buffers; every input string is UTF-8 borrowed from the shared `audit-arena`
Style slot window exactly like `air_style_selector_parse`; `len == 0` is
accepted at any pointer and reports `1` empty input for `parse_css_text`;
status `11` out-of-bounds / `12` misaligned on bad spans; input bytes that are
not valid UTF-8 report `3`):

| status | meaning |
| --- | --- |
| `0` | ok |
| `1` | `parse_css_text`: empty input (whitespace-only or `len == 0`) |
| `2` | `set_property`: declaration rejected by grammar / shorthand expansion (entries unchanged) |
| `3` | input is not valid UTF-8 (`INLINE_ERR_BAD_INPUT`) |
| `4` | bounded limit exceeded (`INLINE_ERR_LIMIT`) |
| `5` | `set_property`: valid declaration with no change (same value/priority, clear of an absent property, ...) |
| `11` | out-of-bounds span |
| `12` | misaligned pointer |

Limits (`src/inline.rs`): `MAX_INPUT_BYTES = 1 MiB` per call,
`MAX_ENTRIES = 4096`, `MAX_POOL_BYTES = 4 MiB`, `MAX_PAREN_DEPTH = 256`,
`MAX_DECLARATIONS = 8192`, `MAX_SHORTHAND_TOKENS = 1024`. Exceeding any of
them fails closed with status `4` and clears the output buffers.

Fail-closed behavior: `parse_css_text` on `1` / `3` / `4` / `11` / `12`
clears the entry list, entry records and string pool (entry count `0`, entry
pointer `0`, stride `0`, pool pointer/length `0`) and stores the status in the
error slot. `set_property` on `2` / `5` leaves the entries untouched (the
declaration is ignored / a no-op); on `3` / `4` / `11` / `12` it clears the
output fail-closed. `validate_longhand` and `is_dynamic` never touch the entry
buffers; they return `1` / `0` or a typed input status (`3` / `4` / `11` /
`12`) and store it in the error slot.

Output buffers (persistent wasm-owned thread-local `Vec`s; no caller pointer
is ever wrapped in a `Vec` or freed; pointers stay valid until the next inline
call — rebuild typed views after any call that may grow memory):

- Entry records: `air_style_inline_entry_ptr()` returns a 4-byte-aligned
  pointer to little-endian `u32` words; `air_style_inline_entry_stride_u32()`
  is `8` words (32 bytes) per entry after any successful call (or a
  no-change `set_property`), `0` before any call or after a fail-closed clear;
  `air_style_inline_entry_count()` is the entry count. Word layout per entry:
  `[nameOff, nameLen, valueOff, valueLen, prioOff, prioLen, flags, reserved=0]`.
  `flags` bit 0 (`1`) = priority is `important`; bit 1 (`2`) = custom property
  (`--` name, case-sensitive).
- String pool: `air_style_inline_text_pool_ptr()` / `_len()` return the
  deterministic **UTF-8** byte pool (`0` / `0` when empty). `nameOff`/`nameLen`,
  `valueOff`/`valueLen` and `prioOff`/`prioLen` are UTF-8 **byte** offsets and
  lengths into this pool, appended in entry order (name, then value, then
  non-empty priority per entry). Empty strings report offset `0` / length `0`
  (empty priority in particular is always `0` / `0`). Names are the
  canonical camelCase storage keys (`canonicalStyleName` rules: `--custom`
  case-sensitive, standard names ASCII case-insensitive, vendor camel
  canonicalization to `Webkit*`, `cssFloat`/`css-float` -> `float`).

Exports:

- `air_style_inline_abi_version() -> 1`
- `air_style_inline_parse_css_text(ptr, len) -> status`: port of JS
  `parseCssText` + `_applyCssText` merge. Strips `/* ... */` comments outside
  quotes/escapes (unclosed comment eats the tail), splits top-level `;`
  respecting quotes / escapes / `()`, takes the first top-level `:`, drops
  empty names / names containing whitespace / empty values, splits a trailing
  top-level `!important` (ASCII case-insensitive, JS-whitespace padded; only
  the last top-level `!` counts), canonicalizes the name, then either expands
  a shorthand (`margin`/`padding`/`inset`/`borderWidth`/`borderStyle`/
  `borderColor` box 1-4 tokens; `overflow`/`gap` 1-2 tokens; `borderRadius`
  optional single top-level `/` with 1-2 token corner normalization;
  `border` + `borderTop/Right/Bottom/Left` width/style/color triple with
  `medium`/`none`/`currentcolor` defaults; `background` comma layers with 9
  longhands, 1-4 token position, glued `pos/size` and spaced `pos / size`
  slash, last-layer color) or validates a longhand via the grammar registry.
  Dynamic / CSS-wide shorthand values pass through without per-longhand
  validation. Later declarations override earlier ones at the first-seen
  index; invalid declarations are dropped.
- `air_style_inline_set_property(name_ptr, name_len, value_ptr, value_len,
  prio_ptr, prio_len) -> status`: port of `_setProp` / `_expandForWrite`.
  Whitespace-only value clears the property; corner radius longhands
  normalize 1-2 tokens (3+ tokens invalid); an empty shorthand value clears
  all of its longhands; dynamic / CSS-wide shorthand values pass through;
  shorthands are placed at the first replaced longhand index (or appended);
  invalid values are ignored with unchanged entries (`2`); same value /
  priority (or clearing an absent property, or a shorthand whose serialized
  output is unchanged) reports `5`; otherwise `0` with the entries replaced.
- `air_style_inline_validate_longhand(name_ptr, name_len, value_ptr,
  value_len) -> 1 | 0 | status`: mirror of `isValidLonghandValue` over the
  ported `style-grammar.mjs` registry (all 130 `LONGHAND_GRAMMAR_PROPERTIES`,
  including modern length units `svw`/`lvh`/`dvh`/`cqw`/...; empty value,
  CSS-wide keywords, dynamic function pass-through and unregistered
  properties are valid).
- `air_style_inline_is_dynamic(ptr, len) -> 1 | 0 | status`: mirror of
  `isDynamicDeclarationValue` (CSS-wide keyword or leading `var(`/`env(`/
  `calc(`/`clamp(`/`min(`/`max(`/`attr(`/`fit-content(` call, optional leading
  `-`, ASCII case-insensitive).
- `air_style_inline_entry_count() -> u32`
- `air_style_inline_entry_stride_u32() -> u32` (`8` words after a successful
  call; `0` before any call / after fail-closed clear)
- `air_style_inline_entry_ptr() -> u32` (`0` when empty)
- `air_style_inline_text_pool_ptr() -> u32` / `air_style_inline_text_pool_len()
  -> u32` (UTF-8 string pool; `0` / `0` when empty)
- `air_style_inline_error_code() -> u32` (`0` after a successful call)

Rust callers/tests use the pointer/usize analogues
`inline_parse_css_text_arena`, `inline_set_property_arena`,
`inline_validate_longhand_arena`, `inline_is_dynamic_arena` and the
`inline::abi_state` accessors. Tests: `crates/audit-style-kernel/src/inline.rs`
/ `inline_grammar.rs` unit tests plus
`test/air-style-kernel/inline-parse-abi.test.mjs` (self-contained Node suite
over the committed `dist-inline-parse` wasm, no cargo needed; the JS oracle
`style.mjs` / `style-grammar.mjs` is imported in the test only and drives a
>= 80-case generated + hand-written differential corpus).

### Extended values parse + inline serialization (`values-parse-ext` / `inline-parse-ext`, default off, M537)

Cargo features `values-parse-ext = ["values-parse"]` and
`inline-parse-ext = ["inline-parse"]` (default features stay empty; existing
feature definitions are byte-identical) add 12 new wasm exports for high-value
CSS parsers whose logic already existed in `src/values.rs` / `src/inline.rs`
but had no wasm export surface, so JS callers can drop the JS
`values.mjs` / `serializeEntries` re-implementations (ADR-030 heavy Rust,
light JS). Implementation: `src/values_ext.rs` + `src/inline_ext.rs` +
cfg-gated `src/abi.rs` arms appended end-of-file; the JS oracle files and the
JS adapter (`src/air-style/value-core-adapter.mjs`) are untouched (follow-up
mission wires them).

**Full contract: `crates/audit-style-kernel/ABI.md`** (exact word offsets,
unit/keyword/timing codes, strides, status codes and string buffer lifetime
for every export). Summary:

`values-parse-ext` (+33 exports: the 9 `air_style_value_parse_*` records plus
the 24 M142 VALABI value-kernel exports; shares the
`values-parse` input staging, result buffer `air_style_value_result_ptr/
count/stride`, text buffer `air_style_value_text_ptr/len` and
`air_style_value_error_code`; status codes `0` ok / `1` empty / `2` invalid
CSS / `3` bad UTF-8 / `4` limit / `11` OOB / `12` misaligned):

| export | stride (bytes = words) | record |
| --- | --- | --- |
| `air_style_value_parse_shadow_list` | 40 = 10 | offsetX/Y, blur, spread, rgba f32 x4, inset flag, 0 |
| `air_style_value_parse_font_style` | 16 = 4 | kind (1 normal / 2 italic / 3 oblique), hasAngle, angleDegrees f32, 0 |
| `air_style_value_parse_gradient` | 1184 = 296 | 8 header words + 32 stop slots x 9 (color rgba f32 x4, pos kind, fraction/len f32, unit, calc off/len); max 32 stops |
| `air_style_value_parse_object_position` | 48 = 12 | x kind/kw/val/unit/text off/len + y kind/kw/val/unit/text off/len |
| `air_style_value_parse_background_position` | 48 = 12 per layer | same position record per comma layer; canonical text at offset 0 |
| `air_style_value_parse_background_size` | 48 = 12 per layer | layer kind (cover/contain/explicit), width kind/val/unit, height kind/val/unit, layer text off/len, 0,0,0 |
| `air_style_value_parse_clip_path` | 2496 = 624 | 16-word header + 12 ClipLength (4 words) + 6 ClipValue (8 words) + 64 points x 8 words; geometry-box codes 1..5 match M514/M519; max 64 vertices |
| `air_style_value_parse_animation_shorthand` | 64 = 16 per record | name off/len, duration/delay f32, timing off/len, iter kind/count, direction off/len, fill off/len, play-state off/len, timing kind, 0 |
| `air_style_value_parse_transition_shorthand` | 48 = 12 per record | property off/len, duration/delay f32, timing off/len, timing kind, reserved x5 |
| `air_style_value_evaluate_calc` | 16 = 4 | R16_F64: flags (bit0 is_length), 0, value f64 lo/hi |
| `air_style_value_resolve_length` | 16 = 4 | R16_F64: flags=1, 0, resolved px f64 lo/hi |
| `air_style_value_resolve_vars` | 16 = 4 | R16_STR: resolved string off/len |
| `air_style_value_expand_shorthand` | 16 = 4 per longhand | R16_STR [keyOff, keyLen, valOff, valLen] |
| `air_style_value_decompose_affine_percent_calc` | 24 = 6 | R24_DECOMP: 1, 0, pct f64, px f64 |
| `air_style_value_parse_background_image_layers` | 1200 = 300 per layer | kind (1 url / 2 gradient), urlOff, urlLen, 0 + inline gradient record |
| `air_style_value_parse_keyframes` | 24 = 6 tagged | block/frame/decl tagged stream |
| `air_style_value_resolve_clip_path` | 24 = 6 tagged | header/scalar/point tagged stream |
| `air_style_value_serialize_animation_shorthand` | 16 = 4 | R16_STR canonical shorthand |
| `air_style_value_serialize_transition_shorthand` | 16 = 4 | R16_STR canonical shorthand |
| `air_style_value_evaluate_timing_function` | 16 = 4 | R16_F64 evaluated progress |
| `air_style_value_sample_animation_progress` | 32 = 8 | R32_SAMPLE: flags, phaseCode, 0, progress f64, iteration f64, 0 |
| `air_style_value_is_valid_mix_blend_mode` | 16 = 4 | R16_BOOL |
| `air_style_value_is_valid_isolation` | 16 = 4 | R16_BOOL |
| `air_style_value_is_valid_text_decoration` | 16 = 4 | R16_BOOL |
| `air_style_value_normalize_grid_line` | 16 = 4 | R16_STR |
| `air_style_value_parse_alignment_keyword` | 16 = 4 | R16_STR |
| `air_style_value_parse_animation_longhands` | 64 = 16 per record | ANIMATION records (same layout as the shorthand record) |
| `air_style_value_parse_transition_longhands` | 48 = 12 per record | TRANSITION records |
| `air_style_value_parse_flex_basis` | 16 = 4 | kind, unit, value f64 lo/hi (calc expression in trailing text) |
| `air_style_value_parse_font_variant_numeric` | 16 = 4 per token | R16_STR token off/len |
| `air_style_value_parse_css_content` | 32 = 8 | R32_CONTENT rec0 + one 32B record per unsupported name |
| `air_style_value_parse_grid_auto_flow` | 16 = 4 | R16_STR |
| `air_style_value_parse_grid_track_list` | 32 = 8 per record | preorder tagged track stream (10 kinds), max 1024 records |

`inline-parse-ext` (+3 exports): `air_style_inline_serialize_entries() ->
status` serializes the current thread-local inline entry list with
`inline::serialize_entries` (including the 9-longhand `background` shorthand
synthesis) into the thread-local UTF-8 result buffer; result accessors
`air_style_inline_serialize_result_ptr()` / `air_style_inline_serialize_result_len()`
(`0` / `0` = empty string `''`; valid until the next inline call). No
`air_style_inline_set_entries` export: `_replaceEntries` is implemented in JS
as `air_style_inline_parse_css_text(0, 0)` + one
`air_style_inline_set_property` per entry (shorthand expansion and longhand
validation stay in the kernel) followed by `serialize_entries` for the
same-value check.

Export counts (all 0 imports, ABI version 1): `values-parse-ext` alone 59 /
62, `inline-parse-ext` alone 29 / 32, both together **73 / 76**
(`dist-values-ext/audit_style_kernel.wasm`). `core_embed::
ABI_FUNCTION_EXPORT_COUNT` adds `+33` / `+3`; `tests/core_embed.rs` and
`tests/clip_geometry_box.rs` count formulas were extended additively (M537
scope extensions approved by the tower). Default and every pre-existing
committed dist stay byte-unchanged.

Tests: `crates/audit-style-kernel/tests/values_ext.rs` (41 integration
tests: every new export on valid inputs, statuses 1/2/4/11/12, limit caps,
string arena decode, fail-closed buffer reset, thread-local isolation) plus
the M142 VALABI port unit tests in `src/values.rs` (`valabi_tests`).

M142 VALABI also adds the 24 `air_style_value_*` exports to the unified core
(`crates/audit-core/dist`): style namespace 77 -> 101, functions
297 -> 321, exports 298 -> 322 (0 globals, 0 imports, caps 0x7ffffffe).
The JS bridge is `src/air-style/value-core-adapter.mjs` (24 new camelCase
methods; `VALUE_CORE_FUNCTION_EXPORTS` stays 11 and
`VALUE_CORE_REQUIRED_EXPORTS` stays 13, new exports are feature-detected).

### Clip geometry-box parsing (`clip-geometry-box` feature, default off, M514/M519)

Cargo feature `clip-geometry-box = []` (default features stay empty; not part
of `abi-v3` / `content-info` / `selector-parse` / `values-parse` /
`inline-parse`) extends the Rust CSS `clip-path` parser so the cascade accepts
the seven CSS `<geometry-box>` keywords: `border-box`, `padding-box`,
`content-box`, `margin-box`, `fill-box`, `stroke-box`, `view-box`. Accepted
forms (all basic shapes: `polygon()` / `inset()` / `circle()` / `ellipse()`):

- prefix: `padding-box inset(0)`
- suffix: `inset(0) padding-box`
- bare keyword: `padding-box` -> `inset(0)` on that box

With the feature off, `values::parse_clip_path` is untouched and every
geometry-box string still fails closed (feature-off release wasm is
byte-identical to the pre-M514 default dist). With the feature on:

- `values::parse_clip_path_with_box(text) -> Option<(ClipShape, u32)>` trims
  the declaration, detects a leading or trailing geometry-box keyword (or a
  bare keyword) and delegates the remaining shape text to the existing
  `parse_clip_path`, so the basic-shape grammar is shared verbatim. It
  returns `(shape, 0)` for plain shapes without a geometry-box keyword and
  `None` for invalid / unknown input without panicking. Keyword -> reference
  box code mapping: `border-box` / `margin-box` / `view-box` -> `1`,
  `padding-box` -> `2`, `content-box` -> `3`, `fill-box` -> `4`,
  `stroke-box` -> `5` (matching the render kernel `air_render_set_clip_refbox`
  row kinds; `margin-box` / `view-box` follow the JS oracle border-box
  fallback).
- The cascade validator (`is_valid_side_value("clip-path", ...)`) and
  `resolve_node` use `parse_clip_path_with_box`, so valid geometry-box clips
  emit a normal canonical UST1 `clipShapes` row (frozen field set: no new or
  overloaded fields; `kind` stays the basic-shape kind, `refBoxX/Y/W/H` stay
  the stored fallback rect) and set StyleRecord v2 word 111. Unknown
  geometry-box keywords fail validation and the declaration is dropped
  (word 111 stays `0`, no row error), matching the JS resolver drop path.
- Reference-box kind side channel: the UST1 `clipShapes` row field set has no
  reference-box kind field, so the explicit keyword rides a separate
  thread-local packed map of `[nodeIndex, code, ...]` u32 pairs rebuilt at the
  start of every `resolve_all` build (`src/clip_geometry_box.rs`, M519).
  `nodeIndex` is the 0-based node row index: the exact index used for the
  StyleRecord rows (`air_style_styles_ptr` / `air_style_node_count`), the error
  rows and `entries[node_index]` in `cascade::resolve_all` (node 0 is the
  document root, element rows start at 1); `code` is `1..5` as above. Every
  node with an explicit geometry-box keyword records its own code, so sibling
  nodes with different boxes that intern to the same canonical UST1
  `clipShapes` row (e.g. `padding-box inset(0)` and `border-box inset(0)`,
  identical shape fields) keep distinct per-node codes. Nodes with zero code
  (plain shapes without a geometry-box keyword, dropped unknown boxes,
  unresolved rows) carry no entry; a later resolve clears stale entries, and
  the map shrinks cleanly when nodes are removed or switch to plain shapes.
  The JS wiring step translates `4` (fill-box) -> `3` and `5` (stroke-box) ->
  `1` before staging rows through `air_render_set_clip_refbox` (the render
  kernel computes border/padding/content boxes only).
- Raw wasm ABI (3 cfg-gated `air_style_clip_*` exports in `abi.rs`, appended
  end-of-file; `core_embed.rs` default arms untouched, so the default /
  abi-v3 / content-info / selector / values-parse / inline-parse profiles stay
  byte-stable):

| export | signature | behavior |
| --- | --- | --- |
| `air_style_clip_parse_box_kind` | `(ptr: u32, len: u32) -> i32` | Parser probe over staged UTF-8 declaration bytes: `1..5` when an explicit geometry-box keyword was present and the shape parsed, `0` for a valid plain shape without a geometry-box keyword, `-1` for an invalid declaration, or the typed input status (`3` invalid UTF-8, `11` out-of-bounds, `12` misaligned). |
| `air_style_clip_refbox_map_ptr` | `() -> u32` | Pointer to the packed `[nodeIndex, code, ...]` refbox map rebuilt by the last resolve (`0` when empty; valid until the next resolve). |
| `air_style_clip_refbox_map_len` | `() -> u32` | Number of `u32` words in the packed refbox map (`0` when empty; always even when non-zero). |

Export counts (all 0 imports, ABI version 1; existing `air_style_*` namespace,
no new capability bit): `clip-geometry-box` alone is **18 `air_style_*`
functions / 21 module exports** (`dist-clip-geometry-box/audit_style_kernel.wasm`
= 15 default + `air_style_clip_parse_box_kind`, `air_style_clip_refbox_map_ptr`,
`air_style_clip_refbox_map_len`); default stays 15 / 18 and all other
committed dists stay frozen. `core_embed.rs` registers only the 2 production
map-table exports (`air_style_clip_refbox_map_len`, `air_style_clip_refbox_map_ptr`)
under `#[cfg(feature = "clip-geometry-box")]` (count arithmetic `+2`, sorted
name list, `force_link` arm), so the embed surface is 17 functions with the
feature on and stays 15 with it off; the test-helper probe
`air_style_clip_parse_box_kind` stays out of `ABI_FUNCTION_EXPORTS`. `cargo
check` in `crates/audit-core` with default features and with `--features abi-v5`
both pass with this feature off.

Tests: `crates/audit-style-kernel/tests/clip_geometry_box.rs` (13 integration
tests: all 7 geometry boxes in prefix/suffix/bare positions, shape forms and
case-insensitivity, plain-shape parity with feature-off `parse_clip_path`,
invalid/unknown/hostile inputs fail closed without panicking, cascade
clipShapes rows + word 111, per-node refbox map codes for identical shapes,
sequential resolves / node removal, ptr/len word count and empty semantics,
`core_embed` export registration, raw ABI probe) and
`test/air-style-kernel/clip-geometry-box-rust.test.mjs` (self-contained Node
suite over the committed `dist-clip-geometry-box` wasm, no cargo needed).

### Handoff producer exports (`abi-v3` feature, default off, M245)

Cargo feature `abi-v3 = []` (default features stay empty) adds two
`#[cfg(feature = "abi-v3")]` exports: the standalone `abi-v3` dist has **17
`air_style_*` functions / 20 module exports** (`memory`, `__data_end`,
`__heap_base` + 17), while the default dist stays **15 / 18** and the core
`abi-v2` profile (156 functions / 159 exports) is untouched. `ABI_VERSION`
stays `1` in both profiles. ABI status vocabulary is extended with `22`
([`STATUS_OUTPUT_NOT_RESOLVED`]), `23`
([`STATUS_OUTPUT_GENERATION_OVERFLOW`]) and the handoff error base `31`
([`STATUS_HANDOFF_ERROR_BASE`]).

- `air_style_publish_segments(handle) -> u32`: publishes the session-owned
  outputs into the thread-local `audit_arena::handoff` registry as
  `STYLE_ROWS` (kind 1, the `records` slice: `node_count * 512` bytes, rows
  capped at 131 072, align 4) and `STYLE_UST1` (kind 2, the non-canonical UST1
  side stream: `len % 4 == 0`, align 4), owned by `(slot = ArenaSlot::Style,
  owner_ns = OWNER_NS_STYLE (1), owner_handle = handle, owner_generation =
  KernelSession::output_generation)`. Status: `0` ok; `10` bad handle; `22`
  output not resolved (`resolve` never succeeded); `31 + SegmentError::code()`
  (`31..=41`) for a handoff rejection. `STYLE_ROWS` is published first, then
  `STYLE_UST1`; empty buffers publish a null pointer with length `0` (the
  handoff registry rejects a non-null pointer with length 0). Publishing again
  at the same `output_generation` replaces the prior segment of the same kind
  (fresh monotonic id, prior id stale with `STALE_GENERATION`); a new
  `resolve` bumps `output_generation` and stales every prior live segment of
  the owner. `KernelSession::side_bytes` is now a 4-byte-aligned `Vec<u32>`
  word backing (`air_style_side_bytes_ptr/len` still expose the identical
  byte sequence, `len = words * 4`; `resolve` fails closed with status 30 if
  the encoder ever produced a non-multiple-of-4 length).
- `air_style_segment_id(handle, kind) -> u32`: current live segment id for
  kind `1` (`STYLE_ROWS`) or `2` (`STYLE_UST1`); `0` when nothing was
  published, the stored id is stale (invalidated / superseded / freed) or
  released, the kind is unknown, or the handle is invalid. Ids come from the
  shared handoff registry (1-based, strictly monotonic, never reused) and are
  unique within the calling thread's registry.
- Generation: `KernelSession::output_generation` starts at `0`, increments by
  one per successful `resolve` via `checked_add(1)`, and fails closed with
  status `23` when it would wrap `u32` (previous output, side bytes and
  generation stay untouched). Failed resolves keep the previous generation and
  output.
- Invalidation hooks: `register_rules`, `set_tree`, `resolve` and
  `session_free` invalidate every live segment of the owner at entry
  (`audit_arena::handoff::invalidate_owner(ArenaSlot::Style, handle)`) and
  clear the cached ids, **including when the mutation then fails** (a failed
  decode/resolve leaves the output unchanged but the old segments stale,
  fail-closed). Invalidation is scoped to the owner handle; other sessions'
  segments stay live. Read-only exports (`styles_ptr`, `side_bytes_ptr`,
  `node_count`, `segment_id`, ...) never invalidate.
- Atomicity: this base has `handoff::publish` + `invalidate_owner` only (M241
  `publish_batch` was in flight when this slice landed; do not depend on it
  here). If the first publish (`STYLE_ROWS`) fails, the registry is unchanged
  (handoff `publish` is all-or-nothing) and the old segments stay live. If the
  second publish (`STYLE_UST1`) fails, the producer clears the cached ids and
  calls `invalidate_owner(ArenaSlot::Style, handle)` before returning the
  error, so the already-published rows segment is stale too — no partially
  published pair is ever observable as live. Once rebased onto the base that
  includes M241, a follow-up can switch to `publish_batch` for batch
  atomicity without changing the observable contract.

Handoff error mapping (`status = 31 + code`):

| `SegmentError` | code | status |
| --- | --- | --- |
| `Ok` (never returned as `Err`) | 0 | 31 |
| `InvalidId` | 1 | 32 |
| `KindMismatch` | 2 | 33 |
| `LenMismatch` | 3 | 34 |
| `Misaligned` | 4 | 35 |
| `StaleGeneration` | 5 | 36 |
| `StaleEpoch` | 6 | 37 |
| `TableFullOrOom` | 7 | 38 |
| `InvalidOwner` | 8 | 39 |
| `InvalidArgument` (also rows > 131 072 or length overflow) | 9 | 40 |
| `Unsupported` | 10 | 41 |

The ABI version stays `1`: rev1 emission is opt-in through the AST1 tree
flag and the default rev0 record output plus the 18-export surface are
unchanged, so no ABI bump is needed for this slice. M272 (kernel-side facade
gap closure: order / align-content / aspect-ratio / vertical-align keyword
words + M255 word-119 images policy) also adds no export and keeps ABI version
`1`; the standalone surfaces stay 15 `air_style_*` / 18 wasm exports default
and 17 / 20 with `abi-v3` (content-info builds 18 / 21 and 20 / 23). M236
(gridTracks +
env()) adds no export either: gridTracks rows ride the existing side-table
stream and `W_GRID_TRACKS_REF`, env() reads the existing tree input plus the
opt-in header flag bit2, so the unconditional export surface stays exactly
15 `air_style_*` functions / 18 wasm exports (survey M237 constraint) and
core v2 pins / wx allowed-export lists are untouched. M245 keeps that default
surface unchanged as well and gates its two handoff-producer exports behind
the default-off `abi-v3` feature (17 functions / 20 exports only in the
`dist-v3` artifact). M248 (media/state context) adds no export either: the
media inputs and global pseudo-state bitmask ride the opt-in AST1 header flag
bit3 block and aspect-ratio / strict media matching ride the existing
`air_style_resolve` output, so the surface stays exactly 15 `air_style_*`
functions / 18 wasm exports (abi-v3 17 / 20) and ABI version 1. M252 keeps
the default and `abi-v3` surfaces frozen as well: the always-on `content` /
`counter-*` cascade validation ports JS `parseCssContent` / `parseCounterList`
and drops malformed declarations exactly like JS (`isValidSideTableValue`),
leaving valid-input records/side bytes unchanged, while the new ContentInfo
rows ride three cfg-gated exports behind the separate default-off
`content-info` feature (18 / 21 alone, 20 / 23 combined with `abi-v3`; see
`dist-content` / `dist-content-v3`). The unified `audit-core` dist embeds the
pre-M248 style kernel (and therefore pre-M252 validation) and needs its next
rebuild to pick up M236 gridTracks/env(), M245 handoff, M248 media/state
context and M252 content validation support (out of scope here). M182 switched the
`air_style_side_bytes_ptr/len` payload from the prototype SST1 v2 dump to the
non-canonical UST1 v1 stream while keeping the 15-function ABI and 18-export
surface identical. The JS bridge magic-dispatches both formats, so a stale
`audit-core` dist that still emits SST1 v2 stays readable until its next
rebuild. M212 made the raw input ABI zero-copy and fail-closed against the
shared `audit-arena` Style slot window (status 11 out-of-window/stale/
oversized, 12 misaligned; `len == 0` unchanged at any pointer); the 15-function
ABI, 18-export surface, ABI version and valid-input output bytes are
unchanged; the unified `audit-core` dist was rebuilt by M224 against the
current style/layout/render kernels (including M212 zero-copy input and the
M224 renumbered audit-ust1 gridTracks mask).

Pointers are valid until the next mutating call. Published handoff segments
borrow the session's `records` (`Vec<[u32; 128]>`, align 4) and `side_bytes`
(`Vec<u32>`, align 4) buffers zero-copy; they stay live only until the next
`register_rules` / `set_tree` / `resolve` / `session_free` on the same owner,
which invalidates them at entry. Consumers must copy the borrowed slice once
inside their call (handoff borrow contract) and never retain it across
producer mutation.

All ABI state lives in thread-local state in `src/abi.rs`: session handles in
a crate-local `RefCell` table and the shared input scratch in the `audit-arena`
thread-local singleton's Style slot; there are no mutable static globals. On
the single-threaded `wasm32-unknown-unknown` target this matches the previous
process-wide semantics, while native threads get isolated state. The Style
slot is shared with the other namespace crates through `audit-arena` once
linked into `audit-core`, so `air_style_input_ensure` relocates the slot when
the shared arena grows.

### Embedding (`core_embed`, rlib + cdylib)

`Cargo.toml` builds both `cdylib` (standalone `dist/audit_style_kernel.wasm`)
and `rlib` (linkable into `crates/audit-core`). `audit_style_kernel::core_embed`
is the safe embedding surface:

- `init()` — idempotent; touches the thread-local state holder and calls
  `force_link()`.
- `force_link()` — references all `air_style_*` exports so the linker keeps
  them in the embedding cdylib: 15 functions in the default profile, 17 with
  `abi-v3` (adding `air_style_publish_segments`, `air_style_segment_id`),
  18 with `content-info` (adding `air_style_content_count`,
  `air_style_content_ptr`, `air_style_content_len`) and 20 with both;
  `ABI_FUNCTION_EXPORTS` lists their names as the matching `[&str; 15]` /
  `[&str; 17]` / `[&str; 18]` / `[&str; 20]` via `cfg` feature combinations;
  with `clip-geometry-box` (M519) +2 (`air_style_clip_refbox_map_len`,
  `air_style_clip_refbox_map_ptr`) and with `values-parse` / `inline-parse` +11
  each, all under `cfg` so the default embed surface stays 15 functions.
- `abi_version()`, `session_new()`, `session_free(handle)`,
  `register_rules(handle, bytes)`, `set_tree(handle, bytes)`, `resolve(handle)`,
  `node_count`, `recomputed_count`, `side_bytes_len`, `side_row_count`, plus
  owned copies via `records`, `errors` and `side_bytes` — same status codes as
  the ABI without raw pointers. Both slice setters decode the borrowed slice
  in place (no owned `Vec<u8>` input copy). `side_bytes` copies the byte
  sequence out of the aligned `Vec<u32>` word backing. Under `abi-v3`,
  `publish_segments(handle)` and `segment_id(handle, kind)` mirror the two
  handoff-producer exports; under `content-info`, `content_count(handle)`,
  `content_len(handle)` and `content_bytes(handle)` mirror the three
  content-info exports (owned `SCT1` copy); status constants
  `STATUS_OUTPUT_NOT_RESOLVED` (22),
  `STATUS_OUTPUT_GENERATION_OVERFLOW` (23) and `STATUS_HANDOFF_ERROR_BASE`
  (31) are re-exported from `core_embed`.
- M212 typed zero-copy raw-pointer entries live in `crate::abi`:
  `register_rules_arena(handle, ptr, len)` / `set_tree_arena(handle, ptr, len)`
  validate `[ptr, ptr + len)` against the shared `audit-arena` Style slot
  window fail-closed (`validate_style_input_span`, `STYLE_INPUT_ALIGN = 4`)
  and return `StyleInputError::Arena(audit_arena::ArenaError)` semantics
  (`Bounds` -> status 11, `Misaligned`/`InvalidAlignment` -> status 12
  `STATUS_INPUT_MISALIGNED`); they are the pointer/usize analogues of the
  `air_style_register_rules` / `air_style_set_tree` exports.
- `KernelSession` is re-exported as the fully session-owned reentrant API for
  Rust callers (no handle indirection or global state).

Linking adds no `#[no_mangle]` statics and no extra wasm exports: the
standalone default module keeps exactly 18 exports (`memory`, 15
`air_style_*`, `__data_end`, `__heap_base`) and 0 imports; the `abi-v3`
standalone build keeps 0 imports and 20 exports (`memory`, 17
`air_style_*`, `__data_end`, `__heap_base`). The M252 `content-info` build
keeps 0 imports and 21 exports (18 `air_style_*`), and `abi-v3,content-info`
keeps 0 imports and 23 exports (20 `air_style_*`).

### AST1 tree snapshot (input, `src/tree.rs` documented)

Header `AST1`, version 1, node_count, viewport w/h f64, defaultFontSize f64,
flags (bit0 UA defaults, bit1 `TREE_FLAG_SCHEMA_REV1` opts into StyleRecord
v2 schema rev 1 emission; bit1 clear keeps rev0; bit2
`TREE_FLAG_SAFE_AREA_INSETS` appends four f64 safe-area insets
`top, right, bottom, left` after the flags word, feeding
`env(safe-area-inset-*)`; bit2 clear keeps the pre-M236 byte layout and
defaults all insets to 0 — backward compatible with the existing version 1
header; bit3 `TREE_FLAG_MEDIA_CONTEXT` (M248) appends the 32-byte
media-context block described below after the flags word, after the bit2
block when both are set; any unknown flag bit fails closed with
`TREE_ERR_BAD_FLAG` (7)), then per node: parent i32
(-1 root), kind u8
(0 element / 1 text / 2 document / 3 comment / 4 pseudo element), flags u32 (bit0 disabled,
bit1 checked, bit2 non-empty text), pseudo_state_bits u32 (hover=1, active=2,
focus=4, focus-visible=8, focus-within=16, disabled=32, checked=64, enabled=128),
tag/id/class strings, attributes, inline declarations. Strings are u32 UTF-16
code-unit length + LE u16 units. Nodes are parent-before-child, node 0 root.

Header bit3 media-context block (M248, 32 bytes = 6 LE u32 words + 1 LE f64,
no alignment padding):

| offset | type | field | encoding |
|---|---|---|---|
| +0 | u32 | pointer | 0 unset (-> `fine`), 1 `fine`, 2 `coarse`, 3 `none` |
| +4 | u32 | hover | 0 unset (-> `hover`), 1 `hover`, 2 `none` |
| +8 | u32 | any_pointer | 0 unset (mirrors pointer), 1 `fine`, 2 `coarse`, 3 `none` |
| +12 | u32 | any_hover | 0 unset (mirrors hover), 1 `hover`, 2 `none` |
| +16 | u32 | prefers_reduced_motion | 0 `no-preference`, 1 `reduce` |
| +20 | u32 | global_pseudo_state_bits | known mask `0xff` (the eight state bits above); OR-ed into every node's `pseudo_state_bits` |
| +24 | f64 | aspect_ratio | 0 = unset (derive `w/h` when h > 0); finite > 0 explicit override |

Out-of-range enum codes, unknown `global_pseudo_state_bits`, and unknown
header flag bits fail closed with `TREE_ERR_BAD_FLAG` (7 -> ABI status 107);
non-finite or negative aspect ratios fail with `TREE_ERR_LIMIT` (4 -> 104);
a truncated block fails with `TREE_ERR_TRUNCATED` (3 -> 103). Clear bit3
keeps the pre-M248 layout with every field unset (JS-equal defaults). The
test encoder (`test/air-style-kernel/tree-encode.mjs`) exposes `media` and
`pseudoStates` / `globalPseudoStates` options for the block.

`KIND_PSEUDO` (4, M200) nodes carry one trailing pseudo-name string after the
standard node payload (e.g. `::before`, `::after`, `:BEFORE`, `::part(foo)`),
normalized on decode with the JS `normalizePseudoElement` rules. Their parent
must be an element (the originating element) and pseudo nodes are leaves: a
pseudo node without an element parent or any node parented to a pseudo node is
rejected with `TREE_ERR_BAD_PARENT` (5), a malformed pseudo name with
`TREE_ERR_BAD_PSEUDO` (8). Pseudo nodes never enter the element child lists
(`children` / `child_elements`) so structural selectors, `:empty` and `:has`
are unaffected. Trees without kind-4 nodes keep the exact pre-existing byte
layout, and the test encoder (`test/air-style-kernel/tree-encode.mjs`) appends
pseudo nodes for element nodes carrying a `__pseudoElements` string array.

### UST1 side-table payload (`src/ust1.rs`, live) and legacy SST1 (`src/side_tables.rs`)

The live `air_style_side_bytes_ptr/len` payload is a **non-canonical UST1 v1**
stream (`crates/audit-ust1`, linked with `default-features = false` so its
test-harness `ust1_*` wasm ABI is not re-exported): `UST1` magic, version 1,
schemaRev 1, styleSchemaRev 1, flags bit0 clear (rows stay in insertion order
so 1-based row ids align with the StyleRecord v2 side-table ref words), bit1
set when the string pool is non-empty, 12 canonical table entries (canonical
extension masks `gridTracks` 0x07 base + 0x08 autoColumns / 0x10 autoRows
payload bits -> 0x07 / 0x0f / 0x1f, `textExtras` 0x01) and the FNV-1a
checksum. Row numbers are rounded f64 -> f32 (finite only, `-0.0` normalized
to `+0.0`). The five 1-based string intern pools (`resources`,
`fontFamilies`, `keyframes`, `properties`, `gridLineNames` — M236) are merged
into one deduplicated UTF-8 string pool in that fixed category order (first
occurrence keeps its id) and every row string reference is remapped to the
merged pool (gridTracks track `nameIds[]` across tracks/columnTracks/
rowTracks/autoColumns/autoRows and the four placement `GridLine.name`
fields). `KernelSession::resolve`
returns status `30` (`STATUS_SIDE_ENCODE_FAILED`, atomic: previous output and
bytes stay) if conversion or UST1 validation fails (non-finite/overflowing
row values, unknown refs, invalid rows).

Legacy `SST1` version 2 (`src/side_tables.rs`) stays as the migration
serializer/decoder: `SST1`, version 2, 12 tables in `SIDE_TABLE_KIND` order
followed by the string intern pools; each row encodes the raw JS emitter row
fields in binary order (f64 for numbers). `gridTracks` rows (M236) encode
`axis`, `tracks`/`columnTracks`/`rowTracks` track-node trees (kind, unit,
value, optional pxTerm, countKind, count, optional min/max/fitValue, child
tracks, nameIds), `autoFlow`, four `GridLine` records, `flags`,
`autoColumns` and `autoRows`. Its trailer after `images` carries `u32` pool
count 4 and, in fixed order `resources`, `fontFamilies`, `keyframes`,
`properties`, `u32` entry count + per entry `u32` UTF-16 code-unit length + LE
`u16` units (same string encoding as AST1); when named grid lines exist an
optional fifth `gridLineNames` pool is appended and the pool count is 5 (old
4-pool dumps keep their exact byte layout and stay decodable).
`decode_side_tables` fails closed on any other version, bad magic, wrong
table/pool counts (accepts only 4 or 5), invalid boolean flags, non-UTF16
bounds, truncation and trailing bytes.

`src/air-kernel-bridge/style-kernel-bridge.mjs` `decodeSideTables` magic-
dispatches: `UST1` streams go through `decodeUst1SideTables` (built on the JS
`decodeUst1` codec; rejects canonical streams and non-empty `gridTracks`,
reconstructs the four category pools fail-closed from the row references —
a StringId may be shared by several categories (the single deduplicated pool
maps to each category pool's claimed ids sorted ascending, local 1-based),
while unreferenced StringIds and out-of-range refs throw
`STYLE_KERNEL_UST1_INVALID` — and remaps row string ids back to per-category
1-based ids); `SST1` v2 dumps stay decodable through the legacy decoder. Both
paths map to the raw JS emitter row shapes (`shadows` always carries
`boxLayers`/`textLayers`, `transforms` always carries the translate-percent
cross fields, `textExtras` omits `flexBasis*` when kind 0 and rejects non-zero
`fontChainId`). The result exposes the decoded pools on `result.sideTables`
as `resources` / `fontFamilies` / `keyframes` / `properties` arrays alongside
the 12 row tables, and `sideRowCounts` cross-checks `air_style_side_row_count`
against the decoded rows fail-closed. The Node harness
(`test/air-style-kernel/wasm.mjs`) mirrors the same decoding independently for
parity tests. The same bridge accepts a unified-core `{ exports, memory }`
binding/loader shape (`styleKernelCore` / `core` / `unifiedCore`,
`styleKernelExports` / `coreExports` / `exports`, instances, and
`memory`/`sharedMemory`/`wasmMemory` aliases, including
`loadBytes`/`loadWasmBytes` returning such a binding) in addition to standalone
wasm bytes/modules; conflicting bindings/memories and invalid memories fail
closed with typed errors. The ABI export surface is unchanged (15
`air_style_*` functions, 18 module exports, 0 imports).

## Build / test

```bash
cd crates/audit-style-kernel
CARGO_TARGET_DIR=target cargo test --offline --locked            # Rust unit tests (default)
CARGO_TARGET_DIR=target cargo test --offline --locked --features abi-v3   # + handoff producer
CARGO_TARGET_DIR=target cargo test --offline --locked --features content-info   # + content-info
CARGO_TARGET_DIR=target cargo test --offline --locked --features abi-v3,content-info   # both
CARGO_TARGET_DIR=target cargo test --offline --locked --features selector-parse   # + selector parser (M392)
CARGO_TARGET_DIR=target cargo test --offline --locked --features values-parse   # + values parse ABI (M489)
CARGO_TARGET_DIR=target cargo test --offline --locked --features inline-parse   # + inline parse ABI (M501)
CARGO_TARGET_DIR=target cargo test --offline --locked --features clip-geometry-box   # + clip geometry-box parse (M514)
CARGO_TARGET_DIR=target cargo test --offline --locked --features abi-v3,content-info,selector-parse   # all
CARGO_TARGET_DIR=target cargo build --release --offline --locked --target wasm32-unknown-unknown
# Dev-only standalone check: the raw artifact stays at
# target/wasm32-unknown-unknown/release/audit_style_kernel.wasm (or copy it to a
# temporary dev-only output path of your choice). The former per-feature
# standalone `dist/` and `dist-vN/` directories are retired and deleted; the
# sole committed unified core artifact is `crates/audit-core/dist/audit_core.wasm`,
# built by `node crates/audit-core/scripts/build-wasm.mjs`.
CARGO_TARGET_DIR=target cargo build --release --offline --locked --features abi-v3 --target wasm32-unknown-unknown
CARGO_TARGET_DIR=target cargo build --release --offline --locked --features content-info --target wasm32-unknown-unknown
CARGO_TARGET_DIR=target cargo build --release --offline --locked --features abi-v3,content-info --target wasm32-unknown-unknown
CARGO_TARGET_DIR=target cargo build --release --offline --locked --features selector-parse --target wasm32-unknown-unknown
CARGO_TARGET_DIR=target cargo build --release --offline --locked --features values-parse --target wasm32-unknown-unknown
CARGO_TARGET_DIR=target cargo build --release --offline --locked --features inline-parse --target wasm32-unknown-unknown
CARGO_TARGET_DIR=target cargo build --release --offline --locked --features clip-geometry-box --target wasm32-unknown-unknown
CARGO_TARGET_DIR=target cargo build --release --offline --locked --features values-parse-ext,inline-parse-ext --target wasm32-unknown-unknown
cd ../..
node --test test/air-style-kernel/*.test.mjs
node --test test/air-style/selector-parse-rust-parity.test.mjs test/air-vnode/query-selector-parse-rust-parity.test.mjs
```

(Note: Node 24's `node --test` takes file/glob arguments; pass
`test/air-style-kernel/*.test.mjs` instead of the bare directory.)

## Verification status

- `cargo test --offline --locked`: 80 unit (66 + 8 M252 content parser /
  counter-list / counter-formatting / SCT1 unit tests + 4 M272 gap-value
  parser / word-emission / grid-alignment fail-closed / images-policy tests
  + 2 M309 extras-only fail-closed / `::selection` tests)
  + 7 `arena_input_zero_copy` integration + 9 `core_embed` integration = 96
  passed / 0 failed (APR1 decode, values
  incl. `grad` angles / prefixed gradients / `background` shorthand expansion
  and affine percentage-calc decomposition, selector incl. per-node
  `:has`/complex state pseudos and pseudo-element buckets/cascade (M200),
  M248 header media-context decoding / `MediaEnv::from_tree` defaults /
  aspect-ratio + strict JS media value grammar parity / global pseudo-state
  bits union and `:visited` APR1 rejection, cascade incl. M236 env()
  safe-area/fallback resolution + fail-closed
  unresolvable env() and grid style, `KIND_PSEUDO` rows, emit, side-table
  interning/serialization/snapshot rollback; SST1 v2 roundtrip across all 12
  tables + string pools (four legacy pools, optional fifth `gridLineNames`
  pool) incl. non-BMP UTF-16 strings and a M236 gridTracks row (nested track
  nodes, extension fields, line names), deterministic bytes, a 10-row
  `tableStyles` roundtrip regression pinning the 46-byte per-row minimum (the
  decoder previously overstated it as 50 and rejected >= 7 rows), rollback of
  all pools after mid-emit error, and fail-closed decode rejects for legacy
  v1/unknown version, bad magic/table count/pool count (4 or 5 only), invalid
  boolean flag, truncation and trailing bytes;
  `abi::tests` (M212) covers the borrowed slice aliasing the Style slot
  without copying, `len == 0` at any pointer, typed `StyleInputError`/
  `ArenaError` mapping (Bounds/Misaligned/InvalidAlignment) and raw-u32
  null/low-pointer rejection; integration `tests/arena_input_zero_copy.rs`
  covers arena-borrowed rules/tree decode matching the slice APIs byte for
  byte, arena layout untouched by register/set_tree, in-window 4-byte-aligned
  offsets accepted, out-of-slot / heap / null / cross-namespace-slot pointers
  (Font/Layout/Render) rejected with status 11, misaligned in-window pointers
  rejected with status 12, oversized/end-crossing spans rejected with 11,
  truncated blobs reaching typed decode errors (APR1 1, AST1 103), stale
  pointers after Style-slot or cross-slot relocation rejected while the
  relocated slot works, zero-length inputs at any pointer and bad-handle
  precedence, with session state atomic on every failure; integration
  `tests/core_embed.rs` covers rlib linkage via `core_embed`
  init/force-link, full handle pipeline statuses, SST1 v2 decode of side bytes,
  fail-closed atomic rejection, multi-session and cross-thread
  isolation, session-owned `KernelSession` API, raw-ABI handle/input edges, and
  a source guard against mutable static globals).
- `cargo test --offline --locked --features abi-v3`: 81 unit (80 + the M245
  `abi::abi_v3_tests::publish_with_fully_empty_output_uses_null_pointer_zero_length`
  unit) + 9 `abi_v3_handoff` integration + 7 `arena_input_zero_copy` + 9
  `core_embed` = 106 passed / 0 failed. `tests/abi_v3_handoff.rs` (M245)
  covers publish-after-resolve (STYLE_ROWS len `node_count*512`, STYLE_UST1
  len = side byte length, align 4, owner `(Style, OWNER_NS_STYLE, handle,
  generation)`, byte-identical `handoff::resolve` round-trip), id semantics
  and monotonicity, unknown kinds/bad handles, publish-before-resolve (22),
  invalidation at entry of `register_rules` / `set_tree` / `resolve` /
  `session_free` including failed decodes, owner scoping, same-generation
  replacement, generation bump on resolve (owner_generation 1 -> 2),
  `handoff::validate` kind/length/alignment rejections and `31 + code`
  mapping (`31..=41`), misaligned publish rejected without state change,
  64-entry table-full (38) and partial-failure fail-closed (STYLE_ROWS
  succeeds, STYLE_UST1 hits the limit -> owner segments invalidated, status
  38, prior owners intact, cached ids cleared), zero-node tree null/0
  STYLE_ROWS publish, and `resolve` generation wrap fail-closed (status 23,
  output/side bytes/generation unchanged; `u32::MAX - 1` lands on
  `u32::MAX`).
- `cargo test --offline --locked --features content-info`: 80 unit + 10
  `content_info` integration + 7 `arena_input_zero_copy` + 9 `core_embed` =
  106 passed / 0 failed. `tests/content_info.rs` (M252) covers sibling
  increment + reset resolution (`1,2,3`), reset value / decimal-leading-zero
  style / mixed string (`[06]`/`[07]`), counter-set + negative increments
  (`7`/`4`), nested `counters()` instances (`1`, `1.1`, `1.2`), previous
  sibling pseudo ops applied while the origin's own pseudo ops are skipped
  (`0,1,2`), `content` keywords (`none`/`normal`/empty/`inherit`/`initial`/
  `unset`), escaped strings, unsupported `attr`/mixed forms, missing-counter
  fail-closed, invalid `content` / `counter-reset` declaration drop (JS
  parity), errored rows (unresolvable `env()` -> error 2) keeping absent
  content rows, content ABI statuses/pointers/atomicity (bad handle,
  pre-resolve, failed `set_tree` keeps previous bytes, re-resolve replaces,
  zero-node 24-byte header, freed session), and the 18/20-function export
  array per feature combination.
- `cargo test --offline --locked --features abi-v3,content-info`: 81 unit + 9
  `abi_v3_handoff` + 10 `content_info` + 7 `arena_input_zero_copy` + 9
  `core_embed` = 116 passed / 0 failed.
- `node --test test/air-style-kernel/*.test.mjs`: 79 tests / 79 passed / 0
  failed on the M309 rebuild (77 prior + 2 new in
  `extras-failclose.test.mjs`: extras-only declarations fail closed with row
  error 2 while invalid values drop with error 0, and `::selection` pseudo
  rows fail closed while `::before` resolves; M309 also moved the corpus
  `.card` 50% radius and `.c-fill` `background-clip: text` fixtures out of
  the error-0 parity corpus and updated `pseudo.test.mjs` to expect the
  `::selection` row error). M272 r1 rebuild: 77 tests / 77 passed (72 prior
  tests incl. M272 reconciliation of
  the stale `ust1-payload` gridTracks rejection expectation + 5 new: 4 in
  `facade-gap-closure.test.mjs`, 1 M272 contract cross-check in
  `hygiene.test.mjs`); the M255 images-policy catch-up plus the reconciled
  stale expectation restored all 8 base failures (6 M255 word-119/images
  parity across M15/M141/M236/M200, 1 M182 live kernel/bridge images row,
  1 stale gridTracks rejection expectation):
  - M309 facade/fail-closed suites: `node --test
    test/air-style/kernel-resolver*.test.mjs`: 33 tests / 33 passed / 0
    failed (M309 adds facade getter parity over M272 outputs in
    `kernel-resolver.test.mjs`, extras-only `NODE_UNSUPPORTED` mapping in
    `kernel-resolver-negative.test.mjs`, and updates the unsupported-method
    list in `kernel-resolver-view.test.mjs`; full scoped run
    `test/air-style-kernel/*.test.mjs` + `test/air-style/kernel-resolver*.test.mjs`
    = 112/112 pass);
  - M272 `facade-gap-closure.test.mjs` (4 tests): gap words (order 65/66,
    align-content 70, aspect-ratio 73/74, vertical-align keyword 85) matched
    against the JS layout-bridge oracle + full-record JS-emitter parity with
    the gap-word oracle overlay (flexStyle / alignSelf / alignContent /
    flexOrder / aspectRatio / verticalAlign reconstruction); rev0/rev1
    identity and invalid/non-representable fail-closed matrix (f32-overflow
    aspect ratio error 1, out-of-i32 order unset, first/last baseline grid
    alignment codes 23/24); auto-margin parity vs JS `getMarginAuto`
    across shorthand/inherit/initial/var()/!important/invalid + pseudo
    inheritance; structured getter reconstruction from existing side rows
    (shadows, animations, background layers, text style, grid style,
    computedBox representable subset) with documented residuals
    (wordSpacing, track-less gridStyle, backgroundClip, background-image none
    vs undeclared);
  - M212 `arena-zero-copy-input.test.mjs`: arena-borrowed rules/tree resolve
    byte-identically to `runKernel` and stay independent of later slot writes;
    out-of-slot pointers (heap records/errors, null, below slot base, beyond
    memory, `0xfffffff0` overflow span) return 11 atomically; misaligned
    in-window offsets 1..3 return 12 for both rules and tree while offset 4 is
    accepted; oversized spans (10 MiB / `0xffffffff`) return 11 and truncated
    blobs return decoder errors 1 / 103 atomically; stale pre-relocation
    pointers return 11 and the 1 MiB relocated Style slot accepts fresh input;
    zero-length inputs stay accepted at any pointer (`1` / `103`) and bad
    handle precedes pointer validation;
    every single-byte mutation (accept/reject parity with JS; error kind
    parity on structural corruptions);
  - corpus parity: 128-word StyleRecord v2 rows for every element node +
    decoded v2 views + raw side tables (11 implemented tables, all non-empty:
    gradients with kinds 1..6, shadows, transforms incl. rotate/skew/grad
    matrices, clipShapes incl. `pxTerm`, filters, backdropFilters,
    backgroundLayers incl. edge-offset position axes, linear `pxTerm` offsets
    and `background-size` pxTerm rows from same-kind percentage
    `min()`/`max()`/`clamp()` calc, animations with animation + transition
    entries, textExtras, tableStyles, images) deep-equal to JS
    `StyleResolver` + the former legacy `style-record-v2-emit.mjs` (retired
    and deleted; emission now in the Rust style kernel via `air_style_resolve`)
    on the supported corpus
    nodes; the corpus includes color functions (`hsl/hsla/hwb/lab/lch/oklab/
    oklch/color(srgb|srgb-linear|display-p3)/color-mix` incl. nested,
    `currentcolor`, `calc`/`clamp`, gradients/shadows/borders/fill), radial
    and conic gradients (default/circle/at/ellipse/size keywords/explicit
    radii/repeating/conic from/at/repeating), `grad` angles
    (`rotate(100grad)`, `rotate3d(...,100grad)`, `skew(100grad, 200grad)`,
    `linear-gradient(100grad,...)`, `conic-gradient(from 100grad,...)`,
    `hue-rotate(100grad)`), the `background` shorthand (plain color, hsl color,
    radial/conic gradients, multi-layer with edge+offset position / size /
    repeat / box keywords, `var()`-expanded shorthand, invalid shapes), 3/4-
    value `background-position` forms, percentage-calc `pxTerm` rows
    (gradient center/stop, `background-size`, `transform-origin`, `clip-path`),
    rotate/skew/matrix3d transforms, animation/transition shorthands +
    longhands + invalid values, `.anchor:has(.child:hover)`,
    `.hover-host:hover .hover-guest`, and parity-safe invalid values
    `.bad-unit` / `.table-bad` / `.objfit-bad` / `.objpos-bad` / `.clip-bad`
    / `.obj-pos3` / `.obj-pos4` / `.bg-sh-bad` / `.bg-sh-two-colors`; M236
    resolves the former fail-closed `env()` corpus nodes (`.env-calc`,
    `.env-fallback`, `.env-filter`, `.env-var`) identically to JS with error
    `0` (desktop default insets -> `padding-left: calc(10px + env(...))` =
    10px, fallback 12px, `var()`-expanded fallback 12px, `filter:
    blur(env(...))` filter row blur 0px) and they take part in the full
    record/side-table comparison; the main parity corpus keeps `gridTracks`
    empty so the out-of-scope JS bridge decoder (which still rejects
    gridTracks rows) can decode the live stream — grid/env coverage lives in
    `grid-env.test.mjs`;
  - M141 rev1 parity (`rev1.test.mjs` + the rev1 case in `parity.test.mjs`,
    corpus adds display/text-overflow/vertical-align/transform rev1 nodes):
    default rev0 tree output stays byte-identical to JS rev0; the opt-in
    `schemaRev: 1` tree emits word 0 = 1, keeps words 1..119 identical to the
    rev0 record/JS emitter, leaves 126/127 zero, sets `fontChainId` 0, and
    matches the JS-resolved `displayOverride` (all 19 raw displays incl.
    table internals -> 14..21), `textOverflow`, numeric `verticalAlign`
    unit/value and transform-row-derived `transformPctFlags` per node; the
    side-table dump is byte-identical between rev0/rev1 trees; rev1
    determinism; strict rev0/rev1 validation negatives (rev0 nonzero
    120..127, unsupported rev, reserved 126/127, invalid display/text-overflow/
    unit, unit-0 nonzero value, non-finite f32, fontChainId out of registry
    range, transform flags out of mask/mismatch) and boundary accepts;
  - mutation teeth: one flipped word in the expected record and one rule
    declaration change are detected;
  - determinism: repeated runs/fresh sessions produce identical bytes;
  - UST1 v1 payload: corpus decode exposes all 12 tables plus the 4 non-empty
    string pools (`resources` / `fontFamilies` / `keyframes` / `properties`)
    matching the JS emitter interner order; decoded rows equal the M141 corpus
    golden after f32 projection and wasm bytes are byte-identical to JS
    `encodeUst1` for the same rows + merged pool; header carries magic `UST1`,
    version 1, schemaRev 1, non-canonical flags and 12 tables; mid-emit error
    rolls back pools with no orphan ids and keeps prior 1-based ids; negative
    matrix covers canonical streams, unreferenced string ids, non-empty
    `gridTracks`, fontChainId/flexBasis edge cases, malformed streams,
    out-of-range StringIds, legacy SST1 dispatch and the bridge row-count
    cross-check; shared StringIds across categories (colliding keyframe /
    transition-property / font-family names) roundtrip and match the JS
    resolver through the live bridge;
  - hygiene: wasm 0 imports, unchanged export surface (15 `air_style_*`
    functions, 18 module exports incl. `air_style_input_ptr`), JS ↔
    `contract.rs` word/unit/enum/ref cross-check plus slice-2 enum cross-check
    (gradient kind/shape/size, axis kind, animation
    easing/steps/iteration/direction/fill/play state), Rust ↔ JS SST1
    version/pool-count constant cross-check, M141 rev1 constant
    cross-check (words 120..127, SIDE_DISPLAY 1..21, textOverflow,
    verticalAlign units, transform pct mask, AST1 rev1 flag bit, ABI stays 1),
    and M236 grid constant cross-check (SIDE_V2_GRID_AXIS/TRACK_KIND/
    REPEAT_KIND/AUTO_FLOW/FLAG/LINE_KIND vs `contract.rs`, AST1
    `TREE_FLAG_SAFE_AREA_INSETS` bit2, 15 `air_style_*` / 18 wasm exports
    unchanged);
  - fail-closed negatives: unresolvable `env()` without a fallback
    (`env(no-such-var)` across pad/width/filter/shadow/`var()`-resolved/
    `calc()`/nested forms) reports error 2 + zeroed rows while supported
    siblings still resolve; M236 grid track families resolve with error 0
    (invalid grid values fall back like JS with error 0); an unreferenced
    custom property holding `env()` and parity-safe invalid values stay
    error 0; mixed-unit/piecewise
    `min()`/`max()`/`clamp()` percentage calc (`background-size:
    clamp(100px, 50%, 300px)`, `calc(1px + clamp(10%, 5px, 20%))`,
    `calc(clamp(10%, 5px, 20%) - 1px)`) reports error 1 + zeroed rows in
    every length-row context while same-kind percentage forms still resolve
    with the affine `linear` + `pxTerm` row (JS `decomposeAffinePercentCalc`
    parity); mid-emit error
    (`background-repeat: bogus` after a gradient row was interned; error 1,
    JS emitter throws RangeError) rolls back interned side rows (no SST1
    orphans); ABI out-of-bounds ptr/len returns status 11 (no wasm trap),
    `air_style_input_ptr` matches `air_style_input_ensure`, repeated input
    staging stays at the 64-byte-aligned `audit-arena` Style slot base, and an
    over-cap staging request (`64 MiB + 1`) returns 0 fail-closed without
    changing the arena layout or wasm memory; invalid APR1/tree rejected
    atomically.
  - M141 rev1 (in addition to the preceding): `rev1::tests` cover rev0
    reserved-zero rejection for every word 120..127, rev1 field decoding,
    unsupported rev, reserved 126/127, invalid displayOverride/textOverflow/
    verticalAlign unit, unit-0-nonzero-value mismatch, non-finite f32,
    fontChainId registry bounds, transformPctFlags mask and expected-flag
    mismatch, transform flag derivation, expected flags via transform ref,
    and the 21-value display code table; `cascade::tests::
    rev1_tree_emits_rev1_words_and_keeps_layout_words` verifies the AST1
    `TREE_FLAG_SCHEMA_REV1` opt-in emits words 120..125, keeps words 1..119
    identical to rev0, keeps rev0 words 120..127 zero, and every emitted rev1
    record validates; `tree::tests::
    schema_rev_header_flag_defaults_to_rev0_and_opts_into_rev1` covers the
    header flag.
  - M200 pseudo-element parity (`pseudo.test.mjs` + Rust `selector`/`cascade`/
    `tree` tests): AST1 `KIND_PSEUDO` nodes (parent element + normalized
    pseudo name; legacy `:before`, uppercase `::BEFORE`, `::part(foo)`) resolve
    pseudo-element rules for `::before`/`::after`/`::first-line`/`::first-letter`/
    `::marker`/`::placeholder`/`::selection`/`::part(foo)` with JS
    `resolvePseudo` parity for 128-word records (rev0 projection and opt-in
    rev1 words 120..125) and typed side tables (gradient, box-shadow,
    background layers, font-family pool rows), covering mixed element+pseudo
    selector lists, higher-specificity overrides, `!important`, user-action
    pseudo-classes after the pseudo-element (`::before:hover`), media-bounded
    pseudo rules, descendant-combinator origins, inherited text/font
    properties, custom properties + `var()`, origin inline declarations not
    applied to pseudo rows, `:empty` unaffected by pseudo nodes, unresolved
    pseudo rows (no matching rule: zeroed row, error 0), `env()` in pseudo
    rules and failed-origin inheritance (error 2 + zeroed rows), malformed
    pseudo names rejected at tree decode (`treeStatus` 108 =
    `100 + TREE_ERR_BAD_PSEUDO`), and pseudo-free trees keeping the
    pre-existing AST1 byte layout.
- M236 gridTracks + env() (`grid-env.test.mjs` + Rust tests + updated
  parity/negative/pseudo/hygiene fixtures):
  - grid parity corpus (17 grid nodes: columns/rows/both axes, auto tracks,
    auto-flow column dense, named/int/span/span-named placements, line-name
    brackets, repeat integer + auto-fill, fit-content/minmax/min-content/
    max-content/auto, calc `%`+px linear and px/em lengths, grid-column/row/
    area/template shorthands, inline-grid, env inside grid calc/bare, invalid
    subgrid/auto-flow/line values, CSS-initial defaults) matches JS 128-word
    records and f32-projected side tables; `gridLineNames` pool order
    `['header','col-a','col-b','col-c','row-a','row-b','main','b','d','a','c']`;
    UST1 bytes equal JS `encodeUst1` for the same 5-category merged pool;
    field mask 0x07 (base) / 0x1f (autoColumns+autoRows payload) verified via
    `decodeUst1` directory and a dedicated field-mask test;
  - env parity with AST1 safe-area insets `[top 47,right 5,bottom 34,left 2]`
    (29 nodes: unit slots, calc `%`+env, margins/padding/border/radius,
    letter-spacing, font-size/line-height/flex-basis, filters incl. bare env
    and calc env, shadows, transform, row/column-gap calc, var()-expanded env,
    camelCase env name, nested fallback, clip-path/object-position/gradient
    center/background-position/background-size emit-time zero-inset
    evaluation, JS-dropped bare env in color/gap/shadow, unreferenced custom
    env): records + side tables deep-equal JS; background-size percentage calc
    with env reports error 1 like the JS emitter RangeError;
  - AST1 header flag bit2 layout test: four f64 insets at byte offset 40..72,
    flag bit at offset 36, +32-byte size delta vs legacy header, legacy header
    defaults to 0px;
  - unknown env without a fallback (`env(no-such-var)`, `var()`-expanded,
    `calc(10px + env(no-such-var))`, nested `env(a, env(no-such-var))`,
    filter/shadow) reports error 2 + zeroed row; unreferenced custom property
    stays error 0; Rust `values::tests::env_length_resolution_matches_js_semantics`
    covers camelCase/underscore names, nested fallbacks, 0x0 usable viewport,
    negative viewport fail-closed and quoted-string skipping;
    `side_tables`/`ust1` tests round-trip gridTracks rows (nested nodes,
    extension fields, 0x1f mask) through SST1 (poolCount 5) and UST1;
  - JS follow-ups left out of scope (src/ is read-only for M236):
    `src/air-kernel-bridge/style-kernel-bridge.mjs` `decodeUst1SideTables`
    still rejects non-empty `gridTracks` and reconstructs only 4 string-pool
    categories (needs gridTracks mapping + 5th `gridLineNames` category);
    its legacy `decodeSst1SideTables` accepts pool count 4 only (needs
    optional 5); the production JS AST1 encoder must pass `safeAreaInsets`
    from viewport-env as `TREE_FLAG_SAFE_AREA_INSETS` + 4 f64 (only
    `test/air-style-kernel/tree-encode.mjs` supports it today); `audit-core`
    dist rebuilds (v1/v2) embed the pre-M236 style kernel and need their next
    rebuild to pick up gridTracks rows and env() resolution.
  - M245 `abi-v3-handoff.test.mjs` (7 tests): `dist-v3` artifact is 0
    imports / 17 `air_style_*` functions / 20 exports, `Cargo.toml` declares
    default-off `abi-v3 = []`; publish-before-resolve returns 22 and bad
    handle 10; publish returns 0 with monotonic kind-scoped ids (1
    STYLE_ROWS, 2 STYLE_UST1; unknown kinds / bad handles / freed session
    return 0); same-generation publish replaces ids and `resolve` stales them;
    valid and failed `register_rules` / `set_tree` invalidate at entry;
    invalidation is scoped to the owner session; zero-node tree publishes
    empty STYLE_ROWS (null ptr / len 0; the handoff registry rejects a
    non-null pointer with len 0, so status 0 proves null was passed); 32
    sessions x 2 kinds fill the 64-entry table, the 33rd publish returns
    38 without evicting live entries, and freeing one session lets the retry
    reclaim the two stale tombstones with fresh ids.
  - M248 `media-context.test.mjs` (7 tests): AST1 bit3 block layout/aliases/
    combined bit2+bit3 ordering (+32 bytes, legacy bytes unchanged, encoder
    RangeError negatives for 27 invalid media/pseudo inputs); media string
    parity vs JS `matchesMedia` over 62 media strings x 8 header contexts
    (default, coarse/none/fine/hover/reduce + 16/9, explicit 1.25, none/bool
    hover, pointerCoarse // any-* overrides, zero-height, zero-height +
    explicit ratio, aspectRatio 0 derives) plus known negatives; aspect-ratio
    derived/explicit/tolerance/fail-closed matrix; pseudo-state per-node +
    global union parity vs JS `StyleResolver` + emitter across three state
    scenarios (`:has`, `:is`, `:not`, `:focus-visible`, button/input
    disabled/checked/enabled); unknown `:visited`/`:bogus` rejection matching
    JS `parseSelectorList` throwing (APR1 `rulesStatus` 7 via pool patch);
    AST1 decoder fail-closed statuses 103/104/107 for invalid enum words,
    unknown pseudo-state bits, NaN/±Inf/negative aspect ratios, unknown
    header flag bits and truncated media blocks. Rust `tree::tests::
    media_context_header_flag_roundtrips_and_fails_closed`, `selector::tests::
    media_env_from_tree_reads_media_context_and_applies_js_defaults`,
    `selector::tests::media_string_matching_mirrors_js_matches_media`,
    `selector::tests::global_pseudo_state_bits_union_with_node_bits_and_unknown_pseudos_fail_closed`
    cover the same matrix natively.
  - M248 JS follow-ups left out of scope (`src/` is read-only for M248): the
    production JS AST1 encoder must emit the bit3 media-context block from the
    viewport-env / EnvState media state (`pointer`, `hover`, `anyPointer`,
    `anyHover`, `prefersReducedMotion`, `aspectRatio`) and pass global
    pseudo-states when present; `src/air-kernel-bridge/style-kernel-bridge.mjs`
    PoC `encodeTree` currently emits neither option (only
    `test/air-style-kernel/tree-encode.mjs` supports `media` / `pseudoStates`);
    `audit-core` dist rebuilds (v1/v2/v3) embed the pre-M248 style kernel and
    need their next rebuild to pick up media/state context support.
  - M252 `content-info.test.mjs` (5 tests): artifact export surfaces are
    frozen per feature combination (default dist 15 / 18 and `dist-v3` 17 / 20
    contain no `air_style_content_*`; `dist-content` 18 / 21 adds
    `air_style_content_count/ptr/len`; `dist-content-v3` 20 / 23 adds both
    content and handoff sets; 0 imports, ABI version 1, `Cargo.toml`
    `content-info = []` default off); content string-form parity over 20
    values (keywords, empty/adjacent literals, hex escapes, line
    continuation, quoted literals, `attr`/`url`/`counter`/`counters` and quote
    keywords, mixed unsupported, malformed values dropped) plus element
    parse-only rows and text-node absence; counter parity (M898 sibling
    increments, reset value + `decimal-leading-zero` + mixed strings,
    `counter-set` + negative increments, nested `counters()` with
    `upper-roman`, previous-sibling pseudo ops with origin pseudo ops skipped
    `0,1,2`, missing counter stays `unsupported`, increment without reset `2`);
    cascade parity (`inherit`/`initial`/`unset`/`revert`, `var()` custom
    properties + fallback + missing, invalid declaration drop `"good"` wins);
    ABI fail-closed/atomicity (bad handle, pre-resolve zeros, failed
    `set_tree` 101 keeps previous bytes, double resolve byte-identical,
    freed session zeros, zero-node tree 24-byte header, deterministic SCT1
    decode). Test-side `SCT1` decoder mirrors `src/content.rs`; JS expected
    rows come from `StyleResolver#getPseudoContent` and entry `contentInfo`
    compared row-for-row with exact deep equality.
  - M252 JS follow-ups left out of scope (`src/` is read-only for M252):
    `src/air-kernel-bridge/style-kernel-bridge.mjs` needs an `SCT1` decoder +
    content-row accessors; `src/air-assembly/layout-options.mjs` /
    `pseudo-elements.mjs` can switch `pseudoContentFor` to kernel rows once
    exposed; `audit-core` dist rebuilds pick up the always-on content/counter
    validation (and optionally the default-off `content-info` feature).
- wasm artifact: `dist/audit_style_kernel.wasm` (M369 W3.5 S4b rebuild:
  StyleRecord v2 schema rev 2 words 126/127 extras-only slots + opt-in AST1
  `TREE_FLAG_SCHEMA_REV2`; 701,849 B, sha256
  `2d789f57d8e9829870fe55308f29cdc73417a581425e60586cc35bc5b6d749b9`; M309
  provenance: extras-only fail-closed; 696,542 B, sha256
  `59f9cfee54c06378eb5954fb0a3fdc0c117a9e3f285aa8f637b20c57cb75ed98`;
  M272 r1 provenance: 693,110 B, sha256
  `3e63d10fa40db1029d865f968ca5d8700ee7cd51dc6b15172cbc2a3b54a506f7`;
  M272 r0 provenance: 693,035 B, sha256
  `246008b5dc7959aabdbf293159e3d7acaec5aa30686fe4a030fbc2be32261f6e`;
  M252 provenance: 687,690 B, sha256
  `bfe4e4102267efd3e7a33eebe7244ba0b26f50ddb90c02c1bb3fda98efb28487`;
  M248 provenance: 677,972 B, sha256
  `311a3014383d6e1c6eddee23ba6ec7e6adb4ae750b395002f916af9f4232daf3`;
  M245 provenance: 675,245 B, sha256
  `d2666cc364a6dbd6d882a25b5d664a680be6fe2e5742f477f5f38d54c3620eb1`; M236 provenance: 674,783 B, sha256
  `3e7a69e13b07dd4a8e346c2e25d90458b58723e54d1459020debf335cb8fc2ec`;
  M224 provenance: 622,398 B, sha256
  `fbf2a51aad8370811ba52ea9ab1a2dbfd01257b0d2bdeac7c8ab50eb2962d26f`;
  M212 provenance: 622,688 B, sha256
  `8a281d034cfddd15c8055a1a658f9e8aa2304b158cabcf1a9f6d157032c1b343`;
  M200 provenance: 621,429 B, sha256
  `97cb3e47036dec0b7f7d23223a0209bb2e3b97cdb9a5f4a11fe80a272ed519df`;
  M182 provenance: 615,803 B, sha256
  `bcdc24bacbdecda756e1a162d76074116522672a15ac9ebed69ef8d28a90fd6e`),
  0 imports, 18 exports (`memory`, 15 `air_style_*`, `__data_end`,
  `__heap_base`, no `ust1_*` exports because `audit-ust1` is linked with
  `default-features = false`); an offline rebuild in two clean temp
  `CARGO_TARGET_DIR`s is byte-identical (M309: two clean temp target dirs
  produced the identical 696,542 B artifact / sha256
  `59f9cfee54c06378eb5954fb0a3fdc0c117a9e3f285aa8f637b20c57cb75ed98`;
  M272 r1: identical 693,110 B artifact / sha256
  `3e63d10fa40db1029d865f968ca5d8700ee7cd51dc6b15172cbc2a3b54a506f7`).
- `abi-v3` wasm artifact: `dist-v3/audit_style_kernel.wasm` (M369 feature
  build, `--features abi-v3`): 708,460 B, sha256
  `0d22de8f02dc0332a705bdaa6d693574de6b1b5c602c48a783c90c3361f4249c`;
  M309 provenance: 703,153 B, sha256
  `220611d0c386d96c555d7495e0be58cfc963e7591777b66a98c76cc9b8d6c26e`, 0
  imports, 20 exports (`memory`, 17 `air_style_*`, `__data_end`,
  `__heap_base`); a clean temp `CARGO_TARGET_DIR` rebuild is byte-identical;
  M272 r1 provenance: 699,721 B, sha256
  `3d14d96582e6aa860ad20186826b4b16efe75e219501f2ae3a06e9c15a116859`;
  M272 r0 provenance: 699,646 B / sha256
  `686c66723ab9d0816993d3ab27362d7e41862a8a471aab8a2033b6d36fa30657`;
  M252 provenance: 694,301 B / sha256
  `e65693b5a661f7ae7a817be96b7a433a869ebf88dd8b1aabb668748cf3274979`;
  M248 provenance: 684,583 B / sha256
  `fa60dad24c1fbf109adb1185db78b59fc5434dccaa5eba31471963972ad1455c`;
  M245 provenance: 681,776 B / sha256
  `a16a51ca427535221b780b791f62b068a35d22d8d8562ad6e537d1b948f81207`. The
  default dist and core `abi-v2` export counts are unchanged (15 / 18
  standalone; core v2 stays 156 functions / 159 exports because
  `audit-style-kernel/abi-v3` is not enabled by core `abi-v2`).
- `content-info` wasm artifact: `dist-content/audit_style_kernel.wasm`
  (`--features content-info`, M369): 727,353 B, sha256
  `a1ac0d0ced3a93a38fdc2ffca5b64e929b9f22465529f77a474b8e9fc909bc93`;
  M309 provenance: 722,038 B, sha256
  `da58a3c162d59c101030f35efd6f5347604d5304c7349f6850b4a1ceddda60c5`, 0
  imports, 21 exports (`memory`, 18 `air_style_*` = 15 default +
  `air_style_content_count` / `air_style_content_ptr` /
  `air_style_content_len`, `__data_end`, `__heap_base`); a clean temp
  `CARGO_TARGET_DIR` rebuild is byte-identical; M272 r1 provenance: 718,614 B,
  sha256 `893e471ca8625f191596c0208705fac0db49032b0f60ab0106981fb47023c7c0`;
  M272 r0 provenance: 718,539 B
  / sha256 `29999e5303cd28c3399b7629e548694b31d4f1e9a72282b67d8ce9c327400e6c`;
  M252 provenance: 713,194 B /
  sha256 `4f94d1a4344e50e5379ee93b525394c907d99e9c1397b2f29b72c4389f539ce8`.
- `abi-v3 + content-info` wasm artifact:
  `dist-content-v3/audit_style_kernel.wasm` (`--features abi-v3,content-info`,
  M369): 733,954 B, sha256
  `692afdfd700b71a754ae3f97da14eeb4b0608e7530255bf65026ad000375457a`;
  M309 provenance: 728,647 B, sha256
  `4b18601fec8f5a369e62ae33429ac91975bebab50d9e42903065144b37bb9638`, 0
  imports, 23 exports (`memory`, 20 `air_style_*`, `__data_end`,
  `__heap_base`); a clean temp `CARGO_TARGET_DIR` rebuild is byte-identical;
  M272 r1 provenance: 725,215 B, sha256
  `795438c738ee48acf5a99908aa47d6d905c5e72cfbace941ab36a5b648d8e65a`;
  M272 r0 provenance: 725,140 B / sha256
  `22591c0d7563ebbdee1fe1c7d745d4f7deda5a8a5d58f3f0191d1f449e78b876`;
  M252 provenance: 719,794 B / sha256
  `0df5a40cfb87d698cf19111edd88e984840bc53edb39e7a5413fc2f723b1a797`.
  M309 provenance notes: extras-only fail-closed changes only error paths
  (previously silently dropped declarations now report row error 2 and keep
  zeroed rows); valid-input records/side bytes, the export surface and ABI
  version 1 stay unchanged. M272 provenance notes: gap-word emission changes record words 65/66, 70,
  73/74, 85 and the M255 word-119/images policy; side bytes are unchanged
  by the gap words (verified rev0/rev1 identity) and the export surface /
  ABI version 1 stay frozen. M252 adds the always-on `content` / `counter` validation and SCT1 content-info feature;
  `content` / `counter-reset` / `counter-set` / `counter-increment` cascade
  validation is unconditional (ports JS `parseCssContent` / `parseCounterList`
  and drops malformed declarations like JS `isValidSideTableValue`); valid
  records/side bytes are unchanged. M248 adds the AST1 bit3 media-context + global pseudo-state block, JS
  `matchesMedia`-grammar media matching (incl. aspect-ratio) and header
  media inputs without adding or removing any export; M212 adds the
  Style-slot window/alignment validation and typed
  `StyleInputError` borrow path (+1,259 B) with the export surface and
  valid-input bytes unchanged; M141 added the rev1 words/validator
  logic and the opt-in tree flag; M182 switches the side-table payload to
  UST1 v1 while keeping the 15-function ABI and 18-export surface unchanged
  (ABI version stays 1). `audit-ust1`'s standalone default-feature wasm
  (`crates/audit-ust1/dist/audit_ust1.wasm`, M224: 216,960 B, sha256
  `6b6d59ab7876c462625466ba78d96791b2e26d0b877bd74e0f9cbc4917642d7c`;
  M182 provenance: 215,871 B, sha256
  `d61b4308d20e700081cd23bdb86e6ecb39fceec70f55b4a7ac5ad1ece67d4abb`) keeps
  its 11 `ust1_*` exports for the M168 parity harness; the M182 feature gate
  changed its bytes while preserving size/exports/imports.
- M392 wasm artifacts (VNODE-1a selector parser slice; all rebuilt in the
  same commit because adding `src/selector_parse.rs` shifts the wasm string
  pool layout even with the feature off, and the embedded absolute source
  paths moved from the M369 `wt-369` worktree to `wt-392`; valid-input
  records/side bytes and every export surface are unchanged, and every
  artifact was rebuilt twice in clean temp `CARGO_TARGET_DIR`s with
  byte-identical results):
  - `dist/audit_style_kernel.wasm`: 701,849 B, sha256
    `e495302af2d977b58120ad8248e03c49f70eaf35f88e91987a611d256c4adfbd`
    (default features, 0 imports, 15 `air_style_*` / 18 exports; M369
    provenance was 701,849 B / `2d789f57…b6d749b9`).
  - `dist-v3/audit_style_kernel.wasm`: 708,460 B, sha256
    `8f68c7b5435dd3a33a89e8da73fa783e00ed6f6130166ee544648d62dc957b60`
    (`--features abi-v3`, 17 / 20; M369 provenance 708,460 B /
    `0d22de8f…1f4249c`).
  - `dist-content/audit_style_kernel.wasm`: 727,345 B, sha256
    `68d17d6cebb959e6920506a619dbd9575a93e77ef1027941e809b112ac81c738`
    (`--features content-info`, 18 / 21; M369 provenance 727,353 B /
    `a1ac0d0c…09bc93`; the −8 B is the string-pool re-layout, not a code
    change).
  - `dist-content-v3/audit_style_kernel.wasm`: 733,954 B, sha256
    `4d4b403a50d653163cf2379ac841b8943205476ca6503d56ea14ef54572cb31c`
    (`--features abi-v3,content-info`, 20 / 23; M369 provenance 733,954 B /
    `692afdfd…375457a`).
  - `dist-selector/audit_style_kernel.wasm` (new, M392):
    `--features selector-parse`, 768,942 B, sha256
    `da73d94d2fd7d279bf4f6f907aefeab6b81d12946aa8b06c9e6a896b621f5e33`,
    0 imports, 26 exports (`memory`, 23 `air_style_*` = 15 default + 8
    `air_style_selector_*`, `__data_end`, `__heap_base`), ABI version 1.
  - Core rebuild needed (out of scope, reported): `crates/audit-core` dists
    embed the pre-M392 style kernel and need their next rebuild to pick up
    the new style-kernel bytes (no behavior change); linking the selector
    exports into the unified core requires a future default-off `abi-v4`
    profile + `CAP_SELECTOR` per M357 survey §4/§9 S4.
- M441 wasm artifacts (StyleRecord v2 schema rev 3, `background-clip: text` slot;
  AST1 header `TREE_FLAG_SCHEMA_REV3 = 1 << 5`, word 0 = 3, word 126 bit 20
  `EXTRAS_BACKGROUND_CLIP_TEXT`, rev3 known mask `0x1fffff`; rev0/rev1/rev2
  rows stay byte-identical and keep failing `background-clip: text` closed;
  all six profiles rebuilt in the same commit, +508 B each, export surfaces
  unchanged, 0 imports, deterministic clean-target rebuild verified):
  - `dist/audit_style_kernel.wasm`: 702,357 B, sha256
    `8d9c5a21ddd725e2db651679a1a522f185d0a52bc21d3fd185b4d9f78eced810`
    (default, 15 `air_style_*` / 18 exports).
  - `dist-v3/audit_style_kernel.wasm`: 708,968 B, sha256
    `27dc3da8b9a2644ded41e7d737171d3460df5c693ce1469b5cdbc70867a6100b`
    (`--features abi-v3`, 17 / 20).
  - `dist-content/audit_style_kernel.wasm`: 727,853 B, sha256
    `8db555676725ec43114c6e3594c81ac78170f90e194727bbaa515424975506d0`
    (`--features content-info`, 18 / 21).
  - `dist-content-v3/audit_style_kernel.wasm`: 734,462 B, sha256
    `f1afb4ac2a06733d096ba39a8235a9c76a3bcda3f68ee9012179356ce98b148d`
    (`--features abi-v3,content-info`, 20 / 23).
  - `dist-selector/audit_style_kernel.wasm`: 769,450 B, sha256
    `06537abbfab36b04d4a2940461b9dba9eb1366e5311713a32b2d2228e987e4b1`
    (`--features selector-parse`, 23 / 26).
  - `dist-selector-query/audit_style_kernel.wasm`: 804,376 B, sha256
    `0acb519ad0372e68597cb20673aa6f1ac3fd5fbc99bf105a5954fba3bf7f881a`
    (`--features selector-query`, 28 / 31).
  - Follow-ups (out of M441 scope, reported): unified `audit-core` dists embed
    the pre-M441 style kernel; JS emit rev3 (legacy `style-record-v2-emit.mjs`,
    now retired and deleted; emission now in the Rust style kernel via
    `air_style_resolve`), `render-plan-core.mjs` rev3 staging gate, render
    kernel rev3 decode and the runtime normalizer rev3 bit 20 are separate
    slices.
- `node --test test/air-kernel-bridge/style-kernel-bridge.test.mjs`: 29
  passed / 3 failed at M182 — the 3 out-of-scope failures still assert the
  pre-M182 SST1 v2 header/f64 side rows on the standalone wasm bytes and need
  a migration to the UST1 payload; the legacy SST1 decoder itself is covered
  by `test/air-style-kernel/ust1-payload.test.mjs`. The unified-core SST1 test
  (`test/air-kernel-core/style-unified-core-sst1.test.mjs`) still expects the
  stale committed `audit-core` dist to emit SST1; `audit-core` dist was not
  rebuilt in M182 (out of scope) and the committed dist remains decodable
  through the legacy SST1 path.
- M272 out-of-scope parity impact (reported, unchanged files): the standalone
  kernel now emits the gap words and fails closed on unsupported gridStyle
  alignment keywords (restored in M272 r1), so tests comparing standalone
  records against the un-updated JS emitter or the pre-M272 unified core
  diverge:
  `test/air-kernel-bridge/style-kernel-bridge.test.mjs` 3 M67 parity tests
  (already red at base on the M255 word-119 images row; now the first
  mismatch is word 85 on `<div.rv1-valign-keyword>`), `test/air-style/
  kernel-resolver.test.mjs` 2 tests (same word + old keyword-undefined gap
  assertion), and `test/air-kernel-core/style-unified-core-sst1.test.mjs` 1
  test (embedded `audit-core` dist predates M272; resolved by the next core
  rebuild). `test/air-assembly/m260-style-kernel-mode.test.mjs` (13/13) and
  `test/air-style/kernel-resolver-{view,content,negative}.test.mjs` still
  pass; all 77 `test/air-style-kernel` tests pass.
  M309 update: the standalone kernel adds extras-only fail-closed and the
  facade view now exposes the implemented getters, so
  `test/air-assembly/m260-style-kernel-mode.test.mjs` (out-of-scope file)
  now fails its old view-omission assertions (`getComputedBox` /
  `getMarginAuto` / `getGridStyle` / `getBackgroundLayers` are exposed);
  its `valign-kw` row-parity assertion also mismatches at word 85 because the
  in-scope test compares kernel rows against the raw JS emitter without the
  M272 gap-word overlay (pre-existing on the M272 r1 base). All 79
  `test/air-style-kernel` tests and 33 `test/air-style/kernel-resolver*`
  tests pass on M309.
- M489 wasm artifacts (PARSE-1d values parse ABI slice): adding the
  default-off `values-parse` feature and `src/values_parse.rs` does not shift
  the existing default/abi-v3/content-info/selector dists (append-only
  feature-gated source changes, so every existing profile rebuilds to the
  same bytes as the pre-M489 source at the same worktree; the six committed
  dists are unchanged in this commit, i.e. the worktree path provenance of
  the previous M479 rebuild stays as committed). New artifact:
  - `dist-values-parse/audit_style_kernel.wasm` (new, M489):
    `--features values-parse`, 714,671 B, sha256
    `bd9a12ebc69da55a59c90f38e34eda011c3394ceedb4e59a8bb03abfcd49d100`,
    0 imports, 29 exports (`memory`, 26 `air_style_*` = 15 default + 11
    `air_style_value_*`, `__data_end`, `__heap_base`), ABI version 1.
    Built in the M489 `wt-489` worktree (embedded source paths carry
    `wt-489`); a rebuild from another worktree path differs only in those
    embedded path strings and Cargo metadata.
  - Core rebuild needed (out of scope, reported): `crates/audit-core` dists
    do not link `values-parse`; wiring the values ABI into the unified core
    is a future default-off profile/capability bit.

- M501 wasm artifacts (PARSE-1c inline CSSOM parse + shorthand ABI slice):
  adding the default-off `inline-parse` feature plus `src/inline.rs` /
  `src/inline_grammar.rs` does not shift the existing default/abi-v3/
  content-info/selector/values-parse dists (append-only feature-gated source
  changes; the six committed dists are unchanged in this commit). New
  artifact:
  - `dist-inline-parse/audit_style_kernel.wasm` (new, M501):
    `--features inline-parse`, 800,630 B, sha256
    `9e53116aeae4e6a8739843443040352b9db66c6f7fca91df8ecc424bea2e8ff8`,
    0 imports, 29 exports (`memory`, 26 `air_style_*` = 15 default + 11
    `air_style_inline_*`, `__data_end`, `__heap_base`), ABI version 1.
    Built in the M501 `wt-501` worktree (embedded source paths carry
    `wt-501`); a rebuild from another worktree path differs only in those
    embedded path strings and Cargo metadata.
  - Core rebuild not needed for this slice (out of scope, reported):
    `crates/audit-core` does not enable `inline-parse`; `cargo check` with
    default features and with `--features abi-v5` both pass unchanged.
    Wiring the inline parse ABI into the unified core is a future default-off
    profile/capability bit.

- M514 wasm artifact (CSS `clip-path` `<geometry-box>` parsing slice):
  adding the default-off `clip-geometry-box` feature plus
  `src/clip_geometry_box.rs` / cfg-gated `values.rs` / `cascade.rs` / `abi.rs`
  additions does not shift any existing committed dist (all default / abi-v3 /
  content-info / content-v3 / selector / selector-query / values-parse /
  inline-parse dists are unchanged in this commit; the feature-off release
  rebuild is byte-identical to the pre-M514 default artifact: 706,401 B,
  0 differing bytes). New artifact:
  - `dist-clip-geometry-box/audit_style_kernel.wasm` (new, M514):
    `--features clip-geometry-box`, 711,386 B, sha256
    `1e15a286b6ce3f4d52c39328d054c596f3b09f836bd59337f4d7d168ad8a7bcb`,
    0 imports, 21 exports (`memory`, 18 `air_style_*` = 15 default + 3
    `air_style_clip_*`, `__data_end`, `__heap_base`), ABI version 1.
    Built in the M514 `wt-514` worktree (embedded source paths carry
    `wt-514`); a rebuild from another worktree path differs only in those
    embedded path strings and Cargo metadata.
  - Core rebuild not needed for this slice (out of scope, reported):
    `crates/audit-core` does not enable `clip-geometry-box`; `cargo check`
    with default features and with `--features abi-v5` both pass unchanged.
    Wiring the reference-box map into the JS render-plan-core staging
    (`air_render_set_clip_refbox`) is the follow-up JS wiring step.

- M519 wasm artifact (per-node clip reference-box map + `core_embed`
  registration): the refbox side map is now keyed by `[nodeIndex, code]`
  (0-based StyleRecord row index, node 0 = document root) instead of
  `[rowId, code]`, so every node with an explicit geometry-box records its own
  code even when siblings with different boxes share one canonical UST1
  `clipShapes` row. `core_embed.rs` registers only the 2 production map
  exports (`air_style_clip_refbox_map_len`, `air_style_clip_refbox_map_ptr`)
  under `#[cfg(feature = "clip-geometry-box")]` (+2 count arithmetic, sorted
  name list, `force_link` arm); `abi.rs` is unchanged (standalone profile
  stays 18 `air_style_*` / 21 exports). No other committed dist shifts (all
  default / abi-v3 / content-info / content-v3 / selector / selector-query /
  values-parse / inline-parse dists are unchanged; the feature-off release
  rebuild is byte-identical to the committed default artifact: 706,401 B,
  sha256 `86b6717b371d8276e6483b51cd1d587854b35807fe000e6696a9c23c26258db3`,
  0 differing bytes). Updated artifact:
  - `dist-clip-geometry-box/audit_style_kernel.wasm` (M519 rebuild):
    `--features clip-geometry-box`, 711,069 B, sha256
    `da63b6d448e37f5b44e56d06de77d394734cac6b03ad5f2b7af2b8702452932c`,
    0 imports, 21 exports (`memory`, 18 `air_style_*` = 15 default + 3
    `air_style_clip_*`, `__data_end`, `__heap_base`), ABI version 1.
    Built in the M519 `wt-519` worktree (embedded source paths carry
    `wt-519`); a rebuild from another worktree path differs only in those
    embedded path strings and Cargo metadata.
  - Core rebuild not needed for this slice (out of scope, reported):
    `crates/audit-core` does not enable `clip-geometry-box`; `cargo check`
    with default features and with `--features abi-v5` both pass unchanged.
    Wiring the per-node map into the JS render-plan-core staging
    (`air_render_set_clip_refbox`, translating code 4->3 / 5->1) is the
    follow-up JS wiring step.

## Review round-2 rework notes (M40 r3)

- P2-1 fixed: percentage `calc()`/`min()`/`max()`/`clamp()` representability
  is now decided by a Rust port of JS `decomposeAffinePercentCalc` (symbolic
  piecewise-affine segments in the percentage base) instead of the previous
  three-point numeric probe. The probe misclassified mixed-unit
  `min()/max()/clamp()` (`clamp(100px, 50%, 300px)`,
  `calc(1px + clamp(10%, 5px, 20%))`, `calc(clamp(10%, 5px, 20%) - 1px)`) as
  affine and emitted a fabricated row with error `0`, while JS
  `decomposeAffinePercentCalc` returns `null` and `calcLengthOrLinear` throws
  `RangeError` (error `1`). These now fail closed as error `1` in all nine
  probed length-row contexts (background-size x/y, background-position axis,
  gradient center/stop/radius, transform-origin, clip inset, background
  shorthand size), and same-kind percentage `min()/max()/clamp()` remains
  supported: `calc(min(10%, 100%) + 2px)` → linear 10 + pxTerm 2,
  `calc(max(10%, 50%) + 2px)` → linear 50 + pxTerm 2,
  `calc(clamp(10%, 20%, 30%) + 1px)` → linear 20 + pxTerm 1. Corpus adds the
  same-kind forms (incl. a gradient center), `negative.test.mjs` adds the
  mixed-unit error-1 cases across contexts, and a Rust unit test covers the
  decomposition itself. A 153-combination differential probe (17 expressions
  × 9 contexts) plus a 600-case random expression fuzz against the JS
  emitter report zero error/row/side-table mismatches (one pre-existing
  non-percentage `calc(0 * 0.5)` gradient-stop divergence exists on the base
  slice and is unrelated to this change).

## Review round-1 rework notes (M40 r2)

- P1-1 fixed: `parse_angle_degrees` checks `grad` before `rad` (previously
  `100grad` parsed as `100g` and returned `None`, silently dropping angles) and
  matches the JS `parseAngleDegrees` number syntax (no exponent); corpus
  covers `rotate(100grad)`, `rotate3d(...,100grad)`, `skew(100grad,200grad)`,
  `linear-gradient(100grad,...)`, `conic-gradient(from 100grad,...)`,
  `hue-rotate(100grad)` with explicit parity spot checks. Vendor-prefixed
  gradient names (`-webkit-/-moz-/-ms-`) now strip the prefix like JS.
- P1-2 fixed: the `background` shorthand is implemented (port of JS
  `expandBackground`) instead of being silently ignored; the previously
  fail-closed `background: hsl(...)` / `background: radial-gradient(...)` /
  `background: conic-gradient(...)` declarations now expand into the same
  longhands/rows as JS with error `0`, and `env()` inside `background` stays
  fail-closed error `2` (negative test).
- P2-1 documented: 1-ULP oklch→sRGB jitter on side-row colors (see Known
  numeric jitter).
- P2-2 resolved: `SideLength` rows now carry an optional `pxTerm` (SST1
  serializes a presence flag), so percentage-affine `calc()` lengths in
  gradient centers/radii/stops, `background-size`, `transform-origin` and
  clip-shape rows match JS `calcLengthOrLinear` instead of failing closed
  with error `1` or dropping the px term. Differential probes across ~140
  grad-angle / background-shorthand / pxTerm inputs against the JS oracle
  report zero record/side-table mismatches.

- M537 wasm artifact (extended values parse + inline serialization ABI
  slice): adding the default-off `values-parse-ext = ["values-parse"]` /
  `inline-parse-ext = ["inline-parse"]` features plus `src/values_ext.rs`,
  `src/inline_ext.rs` and cfg-gated `src/abi.rs` / `src/core_embed.rs`
  additions does not shift any existing committed dist (all pre-existing
  `dist*` directories show zero git diff; the new source is append-only and
  feature-gated). New artifact:
  - `dist-values-ext/audit_style_kernel.wasm` (new, M537):
    `--features values-parse-ext,inline-parse-ext`, 837,486 B, sha256
    `be3e598d5eb299ea0be2185cb52f1a555e7ce58b2cc220131775bea9dff594f9`,
    0 imports, 52 exports (`memory`, 49 `air_style_*` = 15 default + 11
    `air_style_value_*` + 11 `air_style_inline_*` + 9
    `air_style_value_parse_*` + 3 `air_style_inline_serialize_*`,
    `__data_end`, `__heap_base`), ABI version 1. Built in the M537 `wt-537`
    worktree from the rebased source (embedded source paths carry `wt-537`);
    a rebuild from another worktree path differs only in those embedded path
    strings and Cargo metadata.
  - Core rebuild not needed for this slice (out of scope, reported):
    `crates/audit-core` does not enable either feature; wiring the JS
    value-core-adapter / inline-core-adapter to the new exports is the
    follow-up JS adapter mission.

Honest limits: this is a Node/wasm parity slice only — no browser Chrome
profiling, no WX L3/L4 run, no incremental dirty/expansion semantics, no
performance claims, and no runtime wiring. The corpus is a synthetic subset,
not real-game CSS; unsupported features listed above fail closed with typed
row errors, and parity-safe invalid values follow JS drop/default handling.
