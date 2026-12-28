# M730 — Fruit Ninja main-menu / gameplay-HUD static rendering coverage audit

Static, pure-Node audit (no Chrome): the real `games/fruit-ninja` markup
(`index.html`, 176 lines), stylesheet (`styles.css`, 880 lines) and DOM wiring
(`src/main.ts`) were run through the current AIR stack in this worktree —
`air-vnode` (`buildDocumentFromHtml`) → `air-assembly/css-text`
(`compileCssTextsToRules`) → `air-style` (`StyleResolver`) → `air-layout`
(JS engine) → `air-runtime` render plan → mock-GL instanced draws — at
1280×800 and 390×700. The probes are kept next to this report
(`probe*.mjs`, scratch evidence, not committed as tests; see §6). Nothing in
the game sources was changed; nothing here is a Chrome/wx pixel claim.

## 1. What renders correctly today 【代码实证】

- **Parse is clean.** 141 elements in body; CSS compiles to 187 rules + 9
  `@keyframes` with `skippedRules=0`, `skippedSelectors=[]`, `parseErrors=[]`.
  All 9 keyframes (`fade-up`, `screen-in`, `panel-in`, `combo-in`, `toast-in`,
  `mark-pulse`, `timer-pulse`, `life-lost`, `record-pulse`) register.
- **Main menu paints.** Initial frame at 1280×800: `rendered=true`,
  238 instances, 16 boxes, 36 text runs, 196 glyphs. The eyebrow, both title
  words (`水果` / `忍者`, 108px), `FRUIT NINJA · 一刀两断`, the lead lines, all
  three mode cards (glyph box, name, sub-line, `最高 0`), the mode-mark dots,
  `开始斩击` + `Enter` kbd, the three control hints, the career line and the
  footer links all appear as boxes/text runs at sane positions.
- **Gameplay HUD paints** after the same mutations `main.ts` performs
  (`syncHud`, `src/main.ts:308-385`): unhiding `#hud`/`#timer-wrap`, building
  the 3 life diamonds via `replaceChildren(createElement('span'))`, toggling
  `.lost`, building a `.buff` chip (`createElement` + `className` + `append`),
  setting score/timer text. Result: HUD blocks, mode chip, score `42`,
  `最高 0`, three 17×17 life boxes, timer `60`+`秒`, freeze chip `❄ 3s`, both
  38×38 icon buttons; combo banner (`3 连斩` / `+30`) and toast (`炸弹！`,
  `.is-bad`) likewise. Dynamic DOM (`textContent`, `classList`, `hidden`,
  `replaceChildren`, created nodes) flows into the next frame correctly.
- **Animations resolve.** `screen-in` (`.screen`), `combo-in`, `toast-in`,
  `fade-up` (`.brand`, `.start-actions`), `mark-pulse` (pressed card),
  `timer-pulse` (`.timer.is-low`), `life-lost` (`.just-lost`) all produce
  animation records; score `bump` transition, lives transitions, button/card
  transitions resolve as transition records. `font-variant-numeric:
  tabular-nums` reaches score/timer/result runs.
- **Mobile media queries apply.** At 390×700 the ≤640px rules fire: mode
  cards stack 1-column, `.controls`/`.foot-note` hide, title shrinks.
- **Canvas-under-UI split exists by design.** `#stage` is a Canvas2D game
  surface (`src/game.ts:437`, `getContext('2d', {alpha:false})`); AIR uploads
  it as a texture under the DOM overlay (same mechanism that paints
  brick-breaker's title in AIR). The game-side canvas art itself (fruits,
  blade, background in `src/*.ts`) is out of DOM-rendering scope.

## 2. Blockers, ranked (main menu first, then HUD)

### B1 — `.title-slash` collapses to zero height; its `::after` highlight covers the viewport 【代码实证】

`styles.css:363-378`: the slash is an empty `<span>` with explicit
`width: clamp(42px,6vw,76px)` / `height: clamp(9px,1.1vw,14px)`, skewed.
In AIR layout its box is `[0, 230.4, 1280, 0]` — full-width, zero-height —
and no painted run lands between `水果` (ends x≈588) and `忍者` (starts
x=692) at the title row; CSS expects a ~76×14 skewed bar centred near
x≈602–678. Its `::after` (`position:absolute; inset:2px 3px`, the white
sheen gradient) lays out as `[3, 2, 1274, 796]` — effectively the whole
viewport — instead of inset within the slash.

Minimal repro (probe7/probe8, same shapes): a flex-centred `h1` with text
spans + an empty sized span lays the text out correctly (centred runs), but
the empty span gets `w=800, h=0`; an absolutely-positioned `::after` with
`inset:2px 3px` inside a `position:relative` 50×10 host gets
`[3,2,794,596]`. Two compounding causes, both in `air-layout`:

- an empty element with definite `width`/`height` inside a flex row is
  stretched to the container width and collapsed to height 0 (its definite
  cross size is not honoured; `align-items:center` region
  `js-layout.mjs:2427-2428`); and
- absolutely-positioned containing-block resolution
  (`js-layout.mjs:3771-3802`) measures against the viewport-sized
  containing block rather than the relative host's box, so `inset` values
  resolve against 1280×800.

(History note, kept in the game source at `styles.css:85-87`: the full-screen
`.vignette`/`.grain` layers were already deleted from the game for exactly
this class of cost — a viewport-sized pseudo or decoration is expensive in
the wx composite layer even when it paints "correctly".)

Module pointers: `audit/src/air-layout/js-layout.mjs` (flex cross-axis
sizing ~`:2128-2430`; absolute inset resolution `:3771-3860`); pseudo
injection itself is fine (`air-assembly/layout-options.mjs` hooks +
`air-layout` `getFlowChildren` `:569-590` — 6 pseudo boxes are produced).

### B2 — `box-shadow` / `text-shadow` resolve but never paint 【代码实证】

The resolver interns shadows into its side table
(`air-style/resolver.mjs:2258-2281`, `parseShadowList`), and `air-runtime`
render-plan carries shadow fields (`render-plan.mjs:443-482, 2195-2302`), and
`air-render/batch.mjs:737-882` encodes shadow flags — but `getBoxExtras`
never exposes the shadow table (extras keys are only `objectFit`,
`objectPosition`, `clipPath`, `filter`, `backdropFilter`,
`fontVariantNumeric`, `fontStyle`, `animation`, `transition`, `textStroke`),
and no shadow instance is emitted for the heavily shadowed menu/HUD:
`.btn-primary` (`0 14px 38px …`), `.hud-block`, `.eyebrow i` glow,
`.title-solid` drop shadow, `.combo-banner strong` glow, `.toast`, panels,
`.btn` hover glows. The same gap covers `text-shadow` on `.title-outline`
(`0 0 38px …`, `styles.css:360`), `.title-solid`, combo strong, result score.

Module pointers: `audit/src/air-style/resolver.mjs` (`buildBoxExtras`
`:1825-1900` omits shadows; shadow intern at `:2271-2281`),
`audit/src/air-runtime/render-plan.mjs` (shadow extraction needs the
side-table entry), `audit/src/air-render/batch.mjs:737+` (encoder ready).

### B3 — Inline SVG icons in HUD buttons paint nothing 【代码实证】

`#sound-btn` / `#pause-btn` (`index.html:36-47`) contain inline `<svg>` with
`<path>` children (4 paths total). With HUD visible, both buttons paint as
38×38 boxes with **zero icon runs** inside them — the speaker/pause glyphs
are absent. The minimal repro (probe7c: grid-centred button + 19×19 svg +
stroked path) likewise produces no runs and the button/svg boxes collapse
(`[0,0,800,0]`). The `.is-muted` sound-wave/sound-off opacity swap
(`styles.css:214-216`) is therefore moot until the paths paint.

Module pointers: `audit/src/air-svg/*` (path rasterisation/paint emission),
`audit/src/air-runtime/render-plan.mjs` (svg item emission),
`audit/src/air-layout/js-layout.mjs` (svg replaced-size handling in grid/flex).

### B4 — `-webkit-text-stroke` title outline: side channel present, glyph paint unverified ⚠ partial

`.title-outline` (`color:transparent` + `-webkit-text-stroke: 2px
rgba(243,234,216,.74)`, `styles.css:357-361`) resolves correctly
(`textStroke: {width:2, color:{…a:0.74}}` in extras; resolver
`buildTextStroke` `:1748-1767`, glyph atlas `normalizeTextStroke`
`air-font/glyph-atlas.mjs:120-183`, shader bit `air-render/shaders.mjs:49`).
The `水果` run is emitted at the right rect. Whether the hollow-outline
glyphs actually paint (vs solid or invisible) cannot be settled from mock-GL
instance counts — it needs a real-Chrome pixel check, the same follow-up
class as M669's. Ranked below B1–B3 because the geometry and side channel
are already correct.

### B5 — Hover / focus-visible states have no AIR-visible delta 【代码实证 (static)】

Menu cards and buttons rely on `:hover` lifts (`translateY(-3px)`,
`styles.css:428-432, 518, 524-527`) and `:focus-visible` gold outlines
(`styles.css:52-56`); none of these states were exercised by the static
probes (no pointer simulation), and `getPseudoContent(card, ':hover')`
answers null through the resolver path used here. `.mode-card:hover` also
swaps the whole background gradient. This only matters for pointer-driven
parity checks; initial-frame rendering is unaffected.

Module pointers: `audit/src/air-input/*` (hover/focus state), `audit/src/air-vnode`
(pseudo-class state), `audit/src/air-style/resolver.mjs` (state-aware
matching).

### B6 — `env(safe-area-inset-*)` padding resolves to 0 in the Node probes 【估算/推断】

`.hud`, `.screen` use `padding-top: max(16px, env(safe-area-inset-top))`
(`styles.css:102, 305-306`). The probes ran without a safe-area source, so
the `max()` fell back to the plain lengths — correct on desktop, unverified
for notched wx devices. Module pointer: `audit/src/air-style/values.mjs`
(`env()` resolution), `audit/src/air-platform/*` (wx safe-area source).

### B7 — `text-overflow: ellipsis` on mode sub-lines 【未证实待验】

`.mode-copy small` truncates with ellipsis (`styles.css:464-472`). At the
tested widths the strings fit, so truncation behaviour is unobserved.
Module pointer: `audit/src/air-layout/js-layout.mjs` (line breaking),
`audit/src/air-font/*` (ellipsis glyph).

## 3. Animation inventory (menu + HUD)

| Animation | Trigger (game) | AIR status 【代码实证】 |
|---|---|---|
| `screen-in .3s` | every `.screen` mounts | resolves on `#screen-start` |
| `fade-up .62s` / `.7s .12s` | `.brand`, `.start-actions` entrance | resolves |
| `panel-in .32s` | pause/over panels | resolves (records present) |
| `combo-in .28s` | `#combo-banner` unhide | resolves; banner paints |
| `toast-in .22s` | `#toast` unhide | resolves; toast paints |
| `mark-pulse 2.2s ∞` | pressed mode card | resolves on pressed card |
| `timer-pulse .75s ∞` | `.timer.is-low` (≤10s) | class-driven; record follows class |
| `life-lost .45s` | `.just-lost` life diamond | resolves after class add |
| `record-pulse 1.8s ∞` | `#record-badge` | resolves when shown |
| score `bump` (transition + `void offsetWidth` restart, `main.ts:318-322`) | score increase | transition resolves; restart via reflow read is a no-op in vnode but the class toggle itself repaints |

Keyframes sampling itself (opacity/transform at time t) is not re-verified
here; that is `air-runtime` sampler territory already covered by M669's
probes. Steady-state frames (animations complete) are what the counts above
describe.

## 4. DOM / CSS feature checklist

Covered and painting: flex (row, centred title row, HUD space-between),
grid (mode cards 3-col → 1-col ≤640px, glyph 2-row span, result grid),
block flow, `clamp()` lengths, gradients (linear/radial backgrounds on
screens, cards, buttons, HUD blocks), borders + radii, `gap`, transforms on
`.title-slash` are *parsed* (see B1 for the box), `rotate(45deg)` life
diamonds (17×17 boxes paint; rotation is paint-side), `skewX/rotate` on the
slash (B1), `tabular-nums`, `letter-spacing`, `text-indent` (`.title-en`),
custom properties/`var()`, `[hidden]` + `display:none !important`, attribute
selector `[aria-pressed="true"]`, pseudo-elements `::before`/`::after`
(6 boxes produced; geometry wrong per B1 for the absolute case),
`prefers-reduced-motion` block parsed (not toggled in probes),
`env()` (B6), `text-overflow` (B7), CSS transitions on class changes,
dynamic `createElement`/`replaceChildren`/`className`/`textContent`/
`classList` mutations, `offsetWidth` reflow read (harmless no-op).

Not painting / unverified: `box-shadow` + `text-shadow` (B2), inline SVG
paths (B3), text-stroke glyph fill (B4), `:hover`/`:focus-visible` deltas
(B5), safe-area env (B6), ellipsis truncation (B7). `backdrop-filter` is
deliberately unused by the game (comments at `styles.css:116-117, 288, 607`)
— no gap. `filter` likewise unused on menu/HUD paths.

## 5. Verdict

The main menu and HUD are **structurally covered**: markup parses, styles
resolve, layout produces the right boxes/text for everything except the
empty-span slash (B1), and dynamic HUD updates flow through. The visible
defects, in fix order, are B1 (slash + absolute pseudo containing block),
B2 (shadows), B3 (SVG icons). B4–B7 need browser/device evidence and are
recorded as follow-ups, not Node-fixable here. No performance claim is made
(`windowValid=false` throughout); frame counts above are mock-GL instance
accounting, not timings.

## 6. Method, tests, scope

- Probes (this dir, scratch — reproduce with `node out/m730-fruit-ninja-audit/probe4.mjs` etc. from `audit/`):
  - `probe.mjs` — vnode/style/export surface recon;
  - `probe2.mjs` — computed-style records for menu/HUD selectors;
  - `probe3.mjs` — first assembly layout attempt;
  - `probe4.mjs` — full `renderedRuns` inventory: menu, mutated HUD, toast, mobile viewport;
  - `probe5.mjs` / `probe6.mjs` — decoded instances, layout boxes, pseudo boxes, HUD svg check;
  - `probe7.mjs` — minimal repros (flex slash, icon-button svg, primary button);
  - `probe8.mjs` — pseudo containing-block repro (direct vs wrapped layout hooks).
- Directed existing suites re-run for this audit: see the commit message /
  `tower.complete` report (air-style, air-layout, air-assembly box-extras +
  animation-integration, air-runtime render-plan). These audit missions are
  `out/`-only by scope (`audit/out/m730-fruit-ninja-audit/**`); the B1–B3
  fixes belong to the owning modules and are filed as findings, not patched
  here — patching `air-layout`/`air-style`/`air-svg` from an `out/` scope
  would violate the worktree scope guard.
- Evidence labels: §1/§2 B1–B3, B5 counts and boxes 【代码实证】 (Node probes
  quoted above); B6 parity on real notched devices 【估算/推断】; B4 glyph
  fill and B7 truncation 【未证实待验】 pending a Chrome capture.
