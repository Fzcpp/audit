# M731 — Clash Royale main-menu static rendering coverage audit (zero-diff)

Base: `48459b56` (worktree wt-731, branch `feat/clash-royale-main-menu-static-rendering`).
Method: static read-only source inspection only — no Chrome/browser run, no build.
Game sources read in the main checkout (`D:/Projects2027/lowpoly-game/games/clash-royale`,
worktree submodules uninitialized — same precedent as M612); audit modules read in
`wt-731/audit/src`. All verdicts are 【代码实证】unless marked otherwise.
Scope of this mission: `audit/out/m731-clash-royale-audit/**` only — game code untouched, zero diff there.

## Mission task mapping

| Task | Result |
|---|---|
| Read latest module report and fix concrete remaining in-scope gaps with focused tests | Latest comparable prior: M612 (animation capture) + M0a report (clash 11 templates). In-scope "gaps" here are documentation/test gaps, not airmodule bugs — this report + `coverage.test.mjs` is the deliverable; engine fixes are filed as findings (out of scope) |
| Run directed module test suite and write brief report in scope | `node --test out/m731-clash-royale-audit/coverage.test.mjs` (new) + existing directed suites for the mapped modules; see Verification |

## 1. What the main menu actually is (static inventory)

Entry: `games/clash-royale/game.html` (377 lines, game sha `e75e363e` per M0a).
Main menu = `#screen-title` (`game.html:32-109`), live behind `#loading` (21-29) over a
full-viewport WebGL `<canvas id="stage">` (`game.html:18`). Menu structure:

- `.title-shell` centering grid containing `.brand` (crown inline SVG + `h1.brand-title`),
  `.lobby-badge` (avatar ♛ + player level/arena spans), `nav.main-menu` (#main-menu, 53-85:
  one `.battle-cta` + `.deck-preview` + `.title-actions` with 3 small buttons), and
  `aside.title-aside` (arena plate + `.profile-card` stat rows, 87-103); `.title-foot` footer.
- Static element census (grep): div 81, span 43, b 32, button 31, p 27, i 20, h1/h2 16,
  kbd 8, section 6, article 6, svg 3 (3× `path`, 3× `circle`, 1× `linearGradient`, 2× `rect`).
- Dynamic fill (main.ts): title-deck preview slots (`main.ts:199-212`, `createElement('span')`
  + innerHTML `<img><i>`), `hidden` toggling between screens (`main.ts:222-223` body classes
  `in-battle`/`menu-open`), deck/collection/hand innerHTML rebuilds (`main.ts:250,277,511,527`),
  crown rows innerHTML (`main.ts:624,641`), class toggles (`is-selected`/`is-disabled`/`placing`).

## 2. Feature inventory → audit module map (ranked by menu impact)

Menu-relevant counts from `ui/game.css` (1618 lines; grep [`代码实证`]):
flex 53, grid 29, absolute 25, polygon clip-path 25, backdrop-filter blur 10, radial/linear
gradients 64, box-shadow 27, filter 24, transitions 16, `@keyframes` 9, `@media` 7,
aspect-ratio 6, `var(--)` 242, `overflow` 15, `position: sticky` 1, object-fit 3.
Zero: `@container`, `mask`, conic-gradient, table display, `writing-mode` (menu-relevant subset).

| Rank | Feature (menu evidence) | Audit module | Status |
|---|---|---|---|
| P0 | Fixed full-viewport canvas behind DOM (`game.html:18`, `#stage`) + Three.js WebGL2 scene (bloom postprocess) visible through the menu | `air-canvas-host`, `air-webhost`, `air-render` | DOM menu overlays live WebGL2; host-canvas compositing is the menu's defining risk — canvas is a sibling, not embedded DOM clip |
| P0 | `clip-path: polygon(...)` cut corners on nearly every menu surface (`game.css:109,257,314,403,552,606,632,765,786,830,946,997,1041`…) | `air-style` (values/resolver), `air-assembly`, `air-render` | Parser supports polygon incl. `calc()` coords as symbolic lengths (below); render-batch consumption of calc-bearing polygons is the open question |
| P0 | `backdrop-filter: blur(5–10px)` on menu/profile/modals (`game.css:256,312,340,605,758,822,945,1042`) over the live canvas | `air-composite` (`backdropFilterPassPlan`), `air-assembly` | Blur-over-live-canvas needs the canvas in the backdrop snapshot; static-only path can blur a stale/blank capture |
| P1 | Grid: `.title-shell` two-column menu grid, deck grid; flex rows everywhere | `air-layout` (js-layout grid) | Engine documents approximations: no named lines/areas/subgrid, `repeat(auto-fit)`≈1 iteration — menu uses plain fr/px tracks, so impact is low unless `auto-fit` appears |
| P1 | Animations: `float 3.4s infinite` crown, `slideIn .45s … forwards` menu entries with nth-child delays (`game.css:212,260-266,296`), `var(--ease)` timing | `air-style`/`air-assembly` animation side-record, `transition` | M612 phase-1 capture research applies: shorthand+longhand+media-nested keyframes; menu relies on fill `forwards` + staggered `nth-child` delays |
| P1 | `@media` breakpoints 980px/720px/720px-height (`game.css:866,874,899`) restack the title shell | `air-style` resolver `matchesMedia` | Supported in resolver; layout must re-run on viewport change (wx `onWindowResize` path in `air-platform`) |
| P1 | Inline SVG icons with `<linearGradient id="gold">` + stops (`game.html:37`), crown circles | `air-svg` | Static SVG subset; gradient + shapes are the known raster risk |
| P2 | `aspect-ratio: 3/4` card art (`game.css:378,432,1058,1155`) | `air-layout` | **Handled (M813)** — JS-side bypass channel: `options.getAspectRatio(node)` or style string fields `aspectRatio`/`aspect-ratio` (`LAYOUT_SPEC.aspectRatioVia`); applies when width or height is auto, on the content box, then min/max clamps; declared ratio wins over replaced intrinsic ratio. Rust kernel still lacks the slot (`WASM_MIGRATION_GAPS` `aspect-ratio-and-replaced-intrinsic`) 【代码实证】 |
| P2 | `position: sticky` deck head (`game.css:395`) | `air-layout` / scroll | **Phase A handled (M845)** — sticky boxes lay out in flow at their static position (insets never shift `LayoutBox`, no scroll input to `layoutTree`); `result.sticky` side-band `Map<node, meta>` carries static border/margin box, resolved px insets (null = auto/unresolved), clamp CB = parent content box, inset-resolution CB, subtree record range (`LAYOUT_SPEC.stickyVia`, `engine.layoutSticky()`). Scroll-time displacement is the scroll layer / Phase B (M822 §5), not layout 【代码实证】 |
| P2 | `text-overflow: ellipsis` (`game.css:490`) + single-line truncation | `air-vnode` (grammar `textOverflow: clip\|ellipsis`, `style-grammar.mjs:421`), `field-mapper:1142` | Grammar/field exist; actual ellipsis truncation in text pipeline is a render-plan question |
| P2 | `filter: drop-shadow/brightness/grayscale` (`game.css:124,153,212,477,529,814,1013`) | `air-style` values parsers (`drop-shadow`, `brightness`…) | Parsed; paint support per-function varies (drop-shadow on SVG/img is the menu-visible case) |
| P2 | `object-fit: contain` on card `<img>` (`game.css:477,1065,1229`) | `air-assembly` (M544 IMG sizing) | Wired via resolver extras → assembly; containment math is the risk, low menu impact (icons centered) |
| P3 | `overflow: hidden/auto` screens & panels (`game.css:191` title `overflow:hidden`) | `air-layout` overflow, `scroll-controller` | Title screen clips; deck/help panels scroll — scroll arm protocol is the wx-side risk, not layout |
| — | Table displays, `@container`, `mask`, conic-gradient | n/a | **Absent from menu CSS** (grep 0) — M709 table contract and conic guard are not needed for this screen; no action |

## 3. WebGL2 / canvas / runtime surfaces behind the menu

- `src/game/arena.ts:74` — `new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' })`; postprocessing imports `EffectComposer`/`RenderPass`/`UnrealBloomPass`/`OutputPass` (`arena.ts:2-5`). The menu therefore renders over a live bloom-composited 3D scene — any DOM-to-wx port must keep the canvas host + composer path (`air-canvas-host`/`air-webhost`), not a static backdrop.
- Offscreen 2D canvas texture baking: `arena.ts:124-127,165-168,203-206,270-273,1221-1224` (`createElement('canvas')` + `getContext('2d')`) generate textures at runtime — canvas-host texture path, not DOM.
- Main loop: `requestAnimationFrame(frame)` (`main.ts:979,982`); resize via `canvas.clientWidth/innerWidth` fallback (`arena.ts:1266-1267`) and raycast against `getBoundingClientRect()` (`arena.ts:1405`) — viewport/host sizing sensitivity mirrors the typora `viewport-adapt` concerns.
- Input: PointerEvents (`pointerdown/move/up/cancel`, `main.ts:544-580`; `game.ts:426,434`), keyboard 1–4/Esc/P, `localStorage` deck/settings persistence (`main.ts:40-61`), WebAudio synth (`audio.ts:3,23`). All outside static rendering, listed for completeness — input/audio modules map but are not menu-render blockers.

## 4. Ranked rendering blockers for a static (DOM→wx) port of the menu

1. **Live-canvas backdrop compositing** — menu blur/clip surfaces sit over an animated WebGL2 + bloom canvas (`game.html:18`, `game.css:256` backdrop-filter, `arena.ts:74`). If the wx host replays the canvas as a static snapshot (or omits it), every glass panel changes. 【代码实证 for sources; runtime impact 未证实待验 — no Chrome run per mission】
2. **Polygon clip-path with mixed px/%/`calc()` coordinates** — 25 uses, all menu surfaces. `parseClipPath` (`src/air-style/values.mjs:2660ff`) accepts polygon points and keeps `calc()` as `{unit:'calc', expression}` symbolic lengths; whether the render batcher evaluates calc-bearing clip polygons per-box (vs px/% only) is the concrete check. Test below pins the parse side.
3. **`@keyframes` staggered entry + `forwards` fill** (`game.css:260-266,296`, `float` infinite) — capture must preserve shorthand+`var()` timing and nth-child delays (M612 findings); a snapshot-at-t0 port shows the menu mid-slide-in.
4. **Grid approximation envelope** — menu grids are plain tracks today, but `repeat(auto-fit,minmax(...))` in the deck collection would silently become 1 column under the documented approximation (`js-layout.mjs:132`). Currently not used in menu CSS (grep) — watch item, not a present blocker.
5. ~~**`aspect-ratio` unsupported in layout**~~ — **Resolved by M813** (JS-side bypass; see §2 P2 row). Remaining gap is Rust-kernel parity (`WASM_MIGRATION_GAPS`), not JS layout.
6. ~~**`position: sticky` unsupported in layout**~~ — **Phase A resolved by M845** (see §2 P2 row): static in-flow layout + side-band metadata. Remaining gap is scroll-time displacement (Phase B / scroll layer, M822 §5), so the deck head still needs the host scroll layer to actually stick.

## 5. What is NOT a blocker (evidence-checked absences)

- No tables, `@container`, masks, conic gradients, `writing-mode`, or `line-clamp` in the full stylesheet — modules for those are irrelevant to this screen.
- No `<table>/<form>/<input>` in `game.html`; controls are `<button>` + ARIA tabs/switches.
- Menu entry does not depend on network assets at first paint beyond `ui/game.css?v=25`, the favicon data-URI SVG, and `demo/game.js?v=32`; card icons are runtime `<img>` (`main.ts:212`).

## 6. Verification (real commands)

- New focused test (this dir): `node --test out/m731-clash-royale-audit/coverage.test.mjs` —
  pins parse-level facts the report relies on: game polygon+`calc()` clip-paths parse in
  `air-style`, resolver accepts the menu's grey-box palette values, `matchesMedia` covers the
  980/720 breakpoints, and — since M813/M845 — positive pins that `aspect-ratio`
  (`aspectRatioDeclOf`/`getAspectRatio`/`aspectRatioVia`) and sticky Phase A
  (`buildStickyMeta`/`stickyVia`/`layoutSticky`) are handled in `air-layout`.
- New focused test (original M731 run): `node --test out/m731-clash-royale-audit/coverage.test.mjs` → **6/6 pass / exit 0** (`duration_ms` 118.0; one initial ENOENT from a wrong relative `src/` anchor in the test itself was fixed and rerun green). **M845 pin-flip rerun (wt-845): see mission M845 report for the fresh exit code.**
- Directed existing suites for mapped modules (run from `audit/`):
  `node --test "test/air-style/*.test.mjs" "test/air-layout/*.test.mjs"` → **775/775 pass / 0 fail / exit 0** (`duration_ms` 1163.4).
- Zero game diff: `git diff --stat` in this worktree touches only `audit/out/m731-clash-royale-audit/**`.

## Follow-ups (filed, out of scope)

- `aspect-ratio` + `position: sticky` layout support in `air-layout` (finding filed).
- Runtime (Chrome/wx) confirmation of blockers 1–3 — explicitly 未证实待验 in this static audit.

## M745 follow-up (2026-12-27 — assembly clip-path consumption)

The `clip-path: polygon(...)` cut corners are carried into the assembled
render plan only as `clipPath` metadata on the clipped element's own
items; calc-bearing coordinates stay symbolic
(`{ unit: 'calc', expression }`) and `air-render` has no clip-path
consumer, so painted pixels are the full border box (not a cut).
M745 adds `resolveClipPathForBox` to `audit/src/air-assembly`
(`clip-path.mjs`): it resolves every clip-length carrier (`polygon`
points, `inset` offsets + `round`, `circle`/`ellipse` radii +
position) against the element's laid-out border box and the element
font sizes (`%` x-axis against width, y-axis against height,
`em`/`rem` font sizes, `vw`/`vh` viewport), failing closed to `null`
when any coordinate cannot be resolved. air-assembly attaches
`resolvedClipPath` + `clipBox` metadata beside the untouched symbolic
`clipPath`, but does not change scissor/cull behavior: a polygon clip
that does not cover the box is not a rectangle, so intersecting the
scissor with the polygon bounds would still paint the cut corners.
Consuming `resolvedClipPath` (tessellation / stencil / shader point-in-
polygon, descendant propagation, `inset()` + `round` as an SDF clip)
is a render-plan / air-render follow-up outside the air-assembly
scope; backdrop-filter/composite ordering and pseudo background-layer
wiring are already covered at assembly level (see
`audit/out/m745-air-assembly/report.md`) and their remaining gaps are
documented there.
