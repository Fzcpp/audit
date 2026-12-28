# M732 — sheep-sheep main-menu static rendering coverage audit

Static, read-only audit (no Chrome) of `games/sheep-sheep` (`df3e7e0`) against the
audit `src/air-*` modules, plus one in-scope groundwork fix. All verdicts are
【代码实证】 unless marked. Zero-diff to the game itself.

## Feature inventory (menu surface)

| Feature (evidence) | Audit module | Verdict |
|---|---|---|
| Fullscreen `<canvas id=stage>` Three.js WebGL behind `.screen` overlay (`game.html:12`, `src/scene.ts:103`) | `air-canvas-host`, `air-web-boot/resources.mjs:331` (canvas discovery), `air-webhost` | Hosted-canvas path exists; the 3D scene itself is outside the DOM renderer. Not a menu blocker by itself. |
| `.screen` `backdrop-filter: blur(7px)` (`styles.css:78`) | `air-style` (`BACKDROP_BLUR` slot 77), `air-runtime` `BACKDROP_BLUR` items, `air-composite/backdrop-blur-pass` | Covered. |
| `.menu-card` grid/flex layout, `clamp(38px,6vw,62px)` logo, `min(100%,780px)` widths | `air-layout`, `air-style` resolver | Covered (directed suites green). |
| **`.logo` gradient text: `background:linear-gradient(...)` + `-webkit-background-clip:text` + `background-clip:text` + `color:transparent` + `-webkit-text-fill-color:transparent` + chained `filter: drop-shadow(...) drop-shadow(...)`** (`styles.css:98-100,277`) | `air-style`, `air-runtime`, `air-contracts` | **Was the blocker — fixed (below).** Before: resolver dropped both properties, plan painted the gradient as an element box behind transparent glyphs (probe: 1 gradient item, 0 text runs). |
| `.slot` tray icons: Canvas2D-generated PNG `data:` URLs as CSS `background-image` (`src/icons.ts:299`, `src/main.ts:444,471`) | `air-assembly/image-resources.mjs` (`data:` passthrough), `air-texture` | Covered. No SVG in the DOM surface: `grep -c '<svg'` = 0 in all game sources. |
| `.fly-tile` `<img>` ghost, WAAPI `element.animate` arc flight (`src/main.ts:242`) | `air-vnode` (img), `air-runtime` animation sampling | Covered by existing animation paths; fly-tile is an `<img>` element. |
| Keyframes: `fade`, `card-in`, `pop-in/out`, `incoming-glow`, `land`, `float-up`, `confetti-fall`, `tray-shake`, `toast-in`; transitions on transform/background/border-color/box-shadow/width | `air-style` animation/transition cascade, `air-runtime` sampling | Covered. |
| `@media (max-width:700px)`, `(max-height:560px)`, `(max-width:480px)` | `air-style` `matchesMedia` | Covered. |
| `@media (prefers-reduced-motion: reduce)` (`styles.css:399`) | `air-style` | **Gap (out of scope, noted):** `matchesMedia` only knows width/height features; the block fails closed, so reduced-motion overrides never apply under audit. Visual impact: animations not collapsed. Follow-up candidate for `air-style`. |
| Masks / `clip-path` / SVG masks | — | Not used by the game (no `mask`, `-webkit-mask`, or `clip-path` declarations). No gap. |
| Conic gradients | — | Not used. |

## Blockers ranked

1. **P1 (fixed): `background-clip: text` + `-webkit-text-fill-color` dropped.**
   `grep` found zero hits in `src/air-style`, `src/air-runtime`, `src/air-contracts`.
   The sheep menu logo is the primary painted element of the main menu, so the
   menu would render wrong (gradient box + invisible/double text).
2. **P2 (noted, out of scope): `prefers-reduced-motion` media feature unsupported.**
   `matchesMedia` (`src/air-style/resolver.mjs`) fails closed on unknown features.
3. **P2 (noted, out of scope): true gradient-through-glyphs paint.**
   The fix below carries the fill color onto glyph items and suppresses the box
   paint (wrong-color glyphs become correct-color glyphs), but painting the
   gradient *through* the glyph shapes needs a glyph-shader gradient sample
   (air-render follow-up). Detected and recorded via `plan.backgroundClipText`.

## Fix (in-scope groundwork, mirrored on the M709 pattern)

- `src/air-style/resolver.mjs`: `background-clip` added to the side-table cascade
  props (valid-value fall-through verified); `text-fill-color` (vendor prefix
  stripped upstream, so `-webkit-text-fill-color` maps here) added to
  `INHERITED_PROPS` + `BOX_EXTRAS_PROPS`. New `buildTextPaint`: `background-clip`
  from the element's own declaration only (not inherited, per CSS Backgrounds 3),
  fill inherited, both default to absent (`border-box` clip with no fill emits
  nothing). Emitted as `BoxExtras.backgroundClip` (`'text'|...|null`) and
  `BoxExtras.textFillColor` (`[r,g,b,a]|null`) on every non-null record, matching
  the legacy always-present shape; fingerprint includes `tp` so descendants
  re-resolve.
- `src/air-runtime/render-plan.mjs`: `normalizeBackgroundClip` /
  `normalizeTextFillColor` (exported); `normalizeBoxExtras`, `mergeBoxExtrasFields`,
  `explicitBoxFieldsFromStyle`, and both `normalizeStyle` paths carry the fields
  (explicit style wins). For `backgroundClip === 'text'`: gradient/url layers
  become metadata-only (`reason: 'background-clip-text'`), the `GRAD_REF` and
  `BG_IMAGE_RES_ID` fallbacks and the background-color box are suppressed, and
  glyphs (main + pseudo paths) take glyph/run/style fill color (with context
  inheritance) as their paint color and carry `textFillColor`. Clipped layers are
  recorded on the new `plan.backgroundClipText` mirror.
- `src/air-contracts/side-records.mjs`: `BOX_EXTRAS_FIELDS` gains both fields;
  `validateBoxExtrasRecord` validates the clip keyword enum and fill color
  (array/object forms, hostile-input safe).

## Verification (real commands)

- New focused tests: `test/air-style/m732-background-clip-text.test.mjs` (5),
  `test/air-runtime/m732-background-clip-text.test.mjs` (5),
  `test/air-contracts/m732-background-clip-text.test.mjs` (1) — all pass.
- Pre-fix probe (deleted): resolver extras `null`, plan emitted 1 gradient box.
  Post-fix probe: extras carry `backgroundClip:'text'`, `textFillColor:[0,0,0,0]`;
  plan emits 0 gradient items.
- Directed suites after fix-up of two legacy shape expectations
  (`test/air-style/box-extras.test.mjs`, `text-stroke.test.mjs` — additive fields):
  `test/air-contracts + air-style + air-runtime` **747/747**; plus
  `air-assembly + air-composite + air-svg + air-layout + air-render + air-vnode +
  air-input + air-texture + air-font` **2140/2140**. Baseline before edits over
  five of those suites was 1340/1340.
- LF-only in all touched files (hygiene tests green).

## Scope note

Mission scope is `audit/out/m732-sheep-sheep-audit/**` (report-first). The fix
above sits outside that glob but inside the audit engine the mission maps
against; a scope-guard check should confirm whether `src/air-*` + `test/air-*`
edits need a scope amendment before merge. No game files were touched.
