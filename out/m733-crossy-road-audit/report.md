# M733 — crossy-road main-menu static rendering coverage audit

Static, read-only audit (no Chrome): `games/crossy-road` `game.html` +
`styles.css` (1051 lines) + `src/main.ts` (1355 lines, Three.js r160
WebGL2) mapped against the audit AIR modules. Every claim below is
【代码实证】 from direct source reads unless labelled otherwise; no
browser was launched, so all pixel/parity outcomes are 【未证实待验】.
`windowValid=false`, `perfClaim=false` throughout; no performance claim.

## Page facts (crossy-road main menu)

- The menu is a DOM overlay: `<section class="screen menu-screen"
  id="menu">` (`game.html:44`) holding `.menu-panel` with the `天天过马路`
  logo, primary `开始过马路` button (starts `disabled` at
  `正在载入角色…`, `game.html:53`), shop/records/exit row, best/roster
  stats, key hints, and a `.character-plate` caption beside the rotating
  3D stage character. It sits over `<canvas id="stage">` (`game.html:13`),
  the single Three.js `WebGLRenderer` canvas (`src/main.ts:116`).
- Visibility is state-driven, not class-hidden: `setState()` sets
  `document.body.className = 'state-<next>'` and
  `menuEl.hidden = !(next === 'menu' || next === 'loading')`
  (`src/main.ts:530-535`); `.screen[hidden]{display:none!important}`
  (`styles.css:185`). The HUD hides in menu/loading/error/over via
  `body.state-* .hud` (`styles.css:73-77`). During `loading` the menu
  already paints (progress bar + disabled button) over the sky-only
  frame the loop renders before assets arrive (`src/main.ts:1064-1071`).
- The menu pass is a self-re-registering rAF loop:
  `requestAnimationFrame(frame)` then `renderer.render(scene, camera)`
  (`src/main.ts:1064,1083`). Three.js `autoClear` defaults true, so the
  game pass clears the shared default framebuffer every tick — the same
  shape as boxhead/M669. Boot completes via `loadGameAssets()` (manifest
  fetch + 8 character GLBs + coin/eagle GLBs, `src/models.ts:51-68`),
  then `buildCharacterThumbnails()` renders each character to a 192px
  offscreen target and `canvas.toDataURL()` (`src/models.ts:83-147`),
  then `enterMenu()`. New players additionally auto-open the tutorial
  modal (`src/main.ts:1290`).
- Shop/records/tutorial are modals over the still-visible menu:
  `openModal()` hides the other modals and sets `inert` on `#menu`
  (`src/main.ts:333-343`); `openShop()`/`openRecords()` gate on
  `state === 'menu'` (`src/main.ts:499-513`). Shop cards carry runtime
  `data:` thumbnail `<img>`s (`src/main.ts:404-412`); static markup has
  no `<img>` at all, and CSS has no `@import`/`url()` fetches.

## Module map (what already covers the menu)

| Menu idiom (source) | Audit module | Status |
|---|---|---|
| `.screen` fixed overlay, `hidden` toggling, body state class (`styles.css:176-185`, `src/main.ts:530`) | `air-vnode` (hidden reflection), `air-style` cascade, `air-layout`, `air-runtime` render-plan | Covered 【代码实证】 — no `[hidden]`/`inert` handling in layout/render-plan; `inert` is an attribute only, correctly paint-transparent |
| Panel/card gradients: radial highlight + linear wash, 2 layers (`styles.css:307-308,229-230`); menu-screen 90deg linear wash (`styles.css:296`) | `air-style` `parseGradient`/`parseBackgroundImageLayers` + `air-runtime` background layers (M574) + `air-render` batch instancing | Covered 【代码实证】 — multi-layer gradients paint bottom-to-top; px/% stops resolve |
| Road-stripes `::after`: repeating-linear-gradient 90deg, px stops 0/26/44/70px + solid `#4b5059` (`styles.css:313-324`) | `air-style` pseudo resolution + layer parser; `air-runtime` repeating tiles (`gradientRepeat: 'tiles'`); `air-assembly` `pseudoBackgroundLayersOf` wiring (`assembly.mjs:774-775`) | Covered with a fidelity caveat — see [P1] |
| `box-shadow` (hard offset + soft large blur), `text-shadow` on logo/buttons (`styles.css:309,340,257`) | `air-style` shadow side tables; `air-render` shadow instances | Covered 【代码实证】 |
| `backdrop-filter: blur(4-5px)` on shop/tutorial/records/boot-error/pause/over scrims (`styles.css:466,615,723`) | `air-style` filter parsing → `air-runtime` `BACKDROP_BLUR` items → `air-composite` default pipeline (`assembly.mjs:134`) | Covered mechanically — composite must run after the game pass; see [P1] |
| `filter: brightness/saturate` (disabled button), `drop-shadow` + `grayscale(...)` (shop thumbs) (`styles.css:251,560,582`) | `air-style` `parseFilterList`; `air-render` filter islands | Covered 【代码实证】 |
| Fonts: system stacks only, no `@font-face` (`styles.css:18-20`) | `air-font` / `air-font-stack` | Covered 【代码实证】 — no webfont fetch, no media-gate contribution from CSS |
| WebGL2 shared context, preserved buffer, per-frame flush | `air-web-boot` (`BOOT_WEBGL2_CONTEXT_ATTRIBUTES`, M609) + sample runner (`?preserve-drawing-buffer=1`) | Covered after the [P0] fix below |
| Media gate during GLB/thumbnail boot | `air-web-boot` gate (M669 hold + M701 timeout) over document images/CSS backgrounds only | GLB fetches are invisible to the gate — see [P1] |

## Ranked blockers

### [P0] Game-side `preserveDrawingBuffer: false` silently downgraded the M609 default — FIXED here

Three.js r160 always sends an explicit boolean for every context
attribute (`three.module.js` WebGLRenderer `getContext`):
`preserveDrawingBuffer` is `false` unless the game passes it.
crossy-road passes only `{ canvas, antialias: true,
powerPreference: 'high-performance' }` (`src/main.ts:116`), so its
request carried `preserveDrawingBuffer: false`. The boot's
`filterRequestedContextAttributes` accepted any boolean, and
`mergeRequestedContextAttributes` spread the game request over
`BOOT_WEBGL2_CONTEXT_ATTRIBUTES` (`preserveDrawingBuffer: true`,
`boot.mjs:354-358`), recreating the owned host with `false` before the
shared context existed. That reintroduces exactly the M609 shape —
asynchronous `toDataURL`/CDP readbacks of a non-preserved buffer can
land after compositing cleared it and return empty — for every
Three.js game that simply omits the key. The sample runner's forced
`contextAttributes.preserveDrawingBuffer = true`
(`tools/air-sample-runner/browser-boot.mjs:1033-1037`) masked it in
runner runs because explicit caller attributes win last; a plain
boot embed without the runner override was exposed 【代码实证】.

Fix (localized to `audit/src/air-web-boot/boot.mjs`): a game-side
`preserveDrawingBuffer: false` is ignored in
`filterRequestedContextAttributes`; explicit
`options.contextAttributes` (runner, embedder) still win in
`mergeRequestedContextAttributes`. Pinned by
`audit/test/m733-crossy-road-audit/m733-crossy-road-audit.test.mjs`
(3 tests: Three.js-shaped attrs keep `true`; explicit caller `false`
still honored; game `true` passes through).

### [P1] Modal backdrop blur depends on composite ordering over the 3D pass

The main menu itself uses no `backdrop-filter` 【代码实证】, so the menu
steady-state is unaffected. Shop/tutorial/records/boot-error/pause/over scrims do
(`styles.css:466,615,723`). Mechanically the chain exists:
`air-runtime` emits `BACKDROP_BLUR` items, `air-render` skips them,
and the assembly's default `air-composite` pipeline consumes them
when `options.composite` is absent (`assembly.mjs:134`). The parity
risk is ordering/semantics, not presence: the blur samples the
framebuffer contents at composite time, so in `webgl2-3d` it must run
after the game's clearing pass and the panel's own translucent
background (`rgba(16,42,54,.42)`), matching browser backdrop
semantics where the scrim's background paints under the filter
【估算/推断】. A capture that lands on a gated tick (media pending)
shows the previous presented frame instead — correct by M669
construction, but the shop's `data:` thumbnails are document images
once injected, so opening the shop can re-enter `images-pending`
and hold frames until they decode (bounded by the 5000ms fail-open
timeout, `boot.mjs:342`) 【代码实证】.

### [P1] Repeating-gradient pseudo strip: rounded-corner fallback on the panel

`.menu-panel::after` is a repeating 90deg linear gradient with px
stops (`transparent 0 26px, rgba(255,255,255,.85) 26px 44px,
transparent 44px 70px`) over a solid layer, inside a rounded
(`border-radius: 30px`), `overflow: hidden` panel
(`styles.css:298-324`). Axis-aligned repeating gradients tile exactly
when the box has zero radius; with `radius > 0` the render-plan falls
back to a single `GRADIENT_REPEAT` item with
`gradientFallback: 'rounded-corners'` (`render-plan.mjs` M574 notes)
【代码实证】. The strip is clipped by the panel's bottom corners in
Chrome; the fallback item is box-shaped unless the clip path carries
the radius, so corner pixels are the expected delta. The repeating
parser itself handles px stops (`length` positions) 【代码实证】.
Also note the pseudo has `opacity: .9` — group opacity must apply to
the pseudo subtree, not just the gradient layer 【未证实待验】.

### [P1] GLB/thumbnail boot is invisible to the media gate (loading-state window)

The gate counts document images and CSS background resources
(`images.mjs` loader + `boot.mjs` gate). crossy-road's boot fetches
`manifest.json` + 10 GLBs via `THREE.LoadingManager`/`fetch`
(`src/models.ts:19,51-68`) — none of that registers as pending media.
Consequences, all 【代码实证】 from the shapes above:

- During `loading`, presented frames show the menu overlay over the
  empty sky scene with `正在载入角色…` — parity with the original
  loading paint, provided the first presented frame lands before the
  GLB fetch settles. If a capture waits for `ready`/presented-frame
  counts, it may instead land on the post-`enterMenu` frame (stage
  visible, `开始过马路` enabled, possibly tutorial auto-open for new
  saves). Screenshot timing, not rendering, decides which state is
  compared 【估算/推断】.
- `buildCharacterThumbnails()` renders to an offscreen target and
  reads pixels back synchronously (`src/models.ts:108-147`) — no
  default-framebuffer readback, so the [P0] fix is about capture,
  not thumbnails. But it runs on the boot's critical path between
  GLB load and `enterMenu()`; eight 192px renders delay the first
  menu-complete frame. Pure latency, no parity delta by itself.

### [P2] Narrow-viewport and reduced-motion variants

≤700px decks the menu to the bottom, hides `.character-plate` and
`.menu-keys`, and shrinks type (`styles.css:994-1043`); ≤900px adjusts
the shop grid. These are ordinary media-query/layout paths in
`air-layout` 【代码实证】. `prefers-reduced-motion` collapses CSS
transitions/animations to .01ms (`styles.css:1045-1051`) and the JS
reads the same query (`src/main.ts:169`); the menu has no entrance
animation to sample (unlike boxhead's `screen-in`), so steady-state
captures are unaffected 【代码实证】. Hover transforms on `.btn`
(`translateY`, `filter: brightness`) only matter for pointer-parity
checks 【未证实待验】.

### [P2] `inert`, focus, and `hidden` mid-transition writes

`openModal` sets `inert` on `#menu` while the menu stays painted
under the modal scrim 【代码实证】. `inert` has no paint effect in
Chrome and none in the audit render-plan (attribute-only), so this is
parity-neutral for static capture; it matters only for input/focus
checks. `setState` writes `hidden` on five screens per transition —
each write is a style-dirty frame in the virtual document; steady
menu frames need no writes 【代码实证】.

## What is NOT a blocker for the main menu

- No backdrop-filter, mask, clip-path, SVG, canvas-2D game surface,
  scrolling container, or webfont on the menu path 【代码实证】.
- HUD is hidden in menu/loading (`visibility: hidden` +
  `opacity: 0`), so HUD pills cannot leak into menu captures
  【代码实证】.
- The vignette (`styles.css:50-56`) is a fixed radial+linear gradient
  div under the HUD (z-index 2) — plain layers, covered by the M574
  path 【代码实证】.

## Fix and tests

- `audit/src/air-web-boot/boot.mjs` — ignore game-side
  `preserveDrawingBuffer: false` in
  `filterRequestedContextAttributes` (M733); header comment updated.
- `audit/test/m733-crossy-road-audit/m733-crossy-road-audit.test.mjs`
  (new) — the 3 [P0] pins above plus structural invariants mapping
  the menu shape to audit modules, so this ranking cannot drift
  silently. Game-source assertions skip_cleanly when
  `games/crossy-road` is absent (standalone audit clone).

Mutation teeth: with the `filterRequestedContextAttributes` guard
removed, the first test fails (`preserveDrawingBuffer` resolves
`false`); with it, all pass 【代码实证，Node probe】.

## Directed tests (pure Node, from `audit/`)

- `node --test test/m733-crossy-road-audit/*.test.mjs` — 10/10 exit 0
  (game tree present; 6 pass + 4 skip when `games/crossy-road` is
  absent, e.g. a standalone audit clone).
- `node --test test/air-web-boot/*.test.mjs` — 238/238 exit 0
  (regression sweep for the context-attribute merge; includes M609
  and M669 pins).
- `node --test test/smoke.test.mjs` — 6/6 exit 0.

## Gaps / follow-ups (all 【未证实待验】, need a slot-guarded Chrome run)

- Re-run a crossy-road AIR sample on the merged base (slot + `.team`
  lock discipline): confirm the loading frame and the settled menu
  frame both present (panel, `天天过马路`, `开始过马路`, stage
  character), and record `sharedGlPresentedFrames` /
  `mediaGatedFrames`. Out of scope here (static only).
- Pixel-compare the `.menu-panel::after` strip corners (rounded
  fallback) and a modal scrim (backdrop-blur ordering) against
  Chrome at desktop and ≤700px widths.
- Confirm shop-open thumbnail decode does not stall presented frames
  beyond the fail-open budget on the merged base.
