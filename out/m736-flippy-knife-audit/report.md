# M736 — flippy-knife main-menu static rendering coverage audit

Scope: `audit/out/m736-flippy-knife-audit/**` only. Static read-only audit
(no Chrome, no cargo, no game build): `games/flippy-knife` markup/CSS/JS/canvas
UI mapped against the audit modules present on this base
(`tower-base-20261224` merge `48459b56`; `audit/src/` 32+ dirs incl.
`air-assembly`, `air-style`, `air-layout`, `air-runtime`, `air-render`,
`air-web-boot`, `air-webhost`, `air-canvas-host`, `air-composite`, `air-font`,
`air-input`, `air-svg`, `air-audio`). Evidence: `probe.mjs` +
`probe-output.json` in this dir (pure Node, exit 0) plus directed suites
below. Line refs are on this worktree tip unless marked 【代码实证】
(read in source + reproduced in Node) / 【估算/推断】 (code-read only) /
【未证实待验】 (needs a browser run).

## What the main menu is (static shape)

- Entry `game.html` (149 lines): `<canvas id="stage">` (Three.js WebGL2),
  `.vignette` / `.grain` overlays, `#float-layer`, HUD (`#hud` hidden),
  `#mode-bar` (hidden), `#toast`, and five `.screen` sections: loading
  (visible), start / shop / pause / over (all `hidden`). The start screen is
  the main menu: brand block (`.game-title` with `.title-outline` +
  `.title-slash` + `.title-solid`), `#mode-grid` (filled by JS), start row
  (`#start-btn` + `#knife-pick`), `.controls`, `.start-foot`.
- `styles.css` (372 lines): CSS custom properties under `:root`, grid/flex
  layout, `clamp()` title sizing, gradients, shadows, transforms,
  transitions, two `@keyframes`, four media blocks (760px, max-height 620px,
  480px vertical). Screen visibility is driven by the game's own
  `[hidden] { display: none !important }` (styles.css:27) toggled from
  `src/main.ts` `showScreen()`.
- `dist/game.js` (esbuild bundle, 1,061,151 B): a single classic script —
  zero top-level `import`/`export`, zero `import.meta` 【代码实证 probe】.
  Three.js r160 is bundled in; `WebGLRenderer({ canvas, antialias: true,
  powerPreference: 'high-performance' })` (scene.ts:85) plus GLTFLoader for
  eight knife GLBs (28–30 KB each, 0 images / 0 textures — no embedded-image
  decode path is exercised 【代码实证 probe glbHasImages】).
  `fetch` loads `manifest.json` + GLBs via `THREE.LoadingManager` /
  `loadAsync` — plain `fetch().arrayBuffer()`, no `XMLHttpRequest`, no
  `URL.createObjectURL` on this path (the one `createObjectURL` in the bundle
  is Three's embedded-image branch, unreachable here).

## Coverage matrix (main menu)

| Surface | Audit module | Verdict | Evidence |
|---|---|---|---|
| CSS compile (180 rules, 2 keyframes, 0 skipped/parse errors) | `air-assembly/css-text.mjs` | covered | 【代码实证 probe】 |
| `[hidden]` screen switching with game CSS present | `air-style/resolver` | covered | probe: all 7 hidden nodes resolve `DISPLAY.NONE`, loading resolves `GRID` |
| `clamp(50px, 9vw, 92px)` title size | `air-style/values.mjs` | covered | probe: 92px at 1280px viewport |
| `-webkit-text-stroke: 2px` outline title | `air-style` → `air-font`/`air-render` (GLYPH_STROKE) | covered | probe extras: `textStroke {width:2, color:#ffcb63}` |
| `backdrop-filter: blur(5px)` on `.screen` | `air-composite` (default pipeline) | **blocked through web-boot** (B1) | probe extras expose `backdropFilter [{blur,5}]`; boot wiring §B1 |
| `.grain` repeating-linear-gradient (45°, px stops) + `mix-blend-mode: overlay` | `air-style` gradient parse; `air-runtime` repeating paint | **degraded** (B2) | probe parses `repeating:true, angle:45` with length stops; resolver header: pixel-length repeating stays metadata-only; no `mix-blend-mode` anywhere in `src/` |
| `color-mix()` box-shadow (shop icon only, `.knife-card-icon`) | `air-style/values.mjs` gradient-stop parser | covered for gradient stops; shop-icon shadow is a `box-shadow` declaration | shop is not the main menu; noted for completeness |
| Dynamic DOM (`renderModes`/`renderShop` innerHTML, classList, dataset, inline style) | `air-webhost` + `air-web-boot` doc-sync | covered (mechanism) | boot header: live mutations mirrored to the assembly doc incl. newly created subtrees |
| Three.js WebGL2 3D scene behind the menu | `air-web-boot` `webgl2-3d` shared-context mode | covered (mechanism) | M609 preserved-buffer default + flush; boot attrs `{depth, antialias, preserveDrawingBuffer:true}` |
| GLB fetch (`manifest.json` + 8 × `.glb`) | `air-webhost`/`browser-boot` base-resolving `fetch`; `serve-sample` MIME | covered | probe bundle scan; serve-sample `.glb` → `model/gltf-binary` |
| Entry resolution for `game.html`-only sites | `serve-sample.resolveGameEntryPath` | covered | names flippy-knife explicitly |
| Menu → HUD flow selectors | `tools/m2/local-dual-run.mjs`, `tools/visual-regression/flow-cases.mjs` | covered (registered) | `READY_SELECTORS`/`SCREEN_SELECTORS` + flow case `#start-btn` exist |
| WebAudio (`AudioKit`, gesture-gated) | `air-audio` shim via boot `options.audio` | **not installed by the sample runner** (B3) | §B3 |
| Loading screen `@keyframes flip` + progress bar | `air-style` keyframes + `air-runtime` sampler | covered (mechanism) | 2 keyframes captured by CSS compile |

## Ranked blockers

### B1 (P1, main-menu blocker) — boot's always-on composite hook suppresses the default backdrop-blur pipeline

`.screen` carries `backdrop-filter: blur(5px)` (styles.css:121), which the
resolver correctly surfaces as a `BACKDROP_BLUR` plan item
(`air-runtime/render-plan.mjs`, `style.backdropBlur > 0`). The default
composite pipeline that consumes those items lives in
`air-assembly/assembly.mjs`: it is created **only when no explicit
`options.composite` is given** (assembly.mjs:616-624). But `air-web-boot`
always passes its own hook: `composite: compositeHook` (boot.mjs:3777),
whose `composite(ctx)` merely counts `compositeCalls`, records
`boot.lastComposite`, forwards to a user composite if present, and otherwise
`return undefined` (boot.mjs:3760-3770) 【代码实证】. Consequence: through
the web-boot/sample-runner path the assembly never builds the default
pipeline, `BACKDROP_BLUR` items are handed to a no-op hook, and the start
screen's backdrop blur over the Three.js scene does not paint. This is a
wiring gap, not a CSS-support gap — the assembly-level pipeline is tested
(`test/air-assembly/assembly-composite-default.test.mjs`,
`assembly-box-extras.test.mjs`) but no boot-level test pins the delegation.
Fix direction (out of this mission's scope): when no user composite is set,
delegate to a default `createCompositePipeline` instead of returning
`undefined`, or stop passing the hook unconditionally. Filed via
`tower.finding`; 【未证实待验】 in a real browser (blur is a GL FBO pass).

### B2 (P2, cosmetic) — `.grain` overlay paints nothing in AIR

Two stacked causes, both 【代码实证】:
1. `repeating-linear-gradient(45deg, #fff 0 1px, transparent 1px 4px)` uses
   px length stops. `air-style` parses it (`repeating: true, angle: 45`) but
   the resolver header states pixel/length-stop repeating gradients stay
   metadata-only because fractional stop slots cannot encode them
   (resolver.mjs, background-layers note). The angled-repeating fallback in
   `air-runtime/render-plan.mjs` (paint `fallback`, `gradientFallback:
   'angled-repeating'`) applies to fractional-stop input; length stops are
   excluded earlier (`length-stop-unresolved` / metadata-only).
2. `mix-blend-mode: overlay` (styles.css:37) has no consumer anywhere in
   `src/` (grep: zero hits).
Net effect: the 4.5%-opacity film grain is absent in the AIR render; layout
and text are unaffected. Ranked below B1 because it is a decorative overlay
with no legibility impact.

### B3 (P2, audio-only) — sample runner never installs the WebAudio shim

`AudioKit.unlockAudio()` constructs `window.AudioContext` on first gesture
(main.ts via audio.ts:27-28). `air-web-boot` can install the `air-audio`
shim, but only when `options.audio` / `options.installAudio` is set
(boot.mjs validation + install step). `tools/air-sample-runner/browser-boot.mjs`
builds `bootOptions` from caller `bootOptions` plus runner-owned
`evaluator`/`mode`/`scriptErrors` and never sets `audio` (probe:
`sampleBootSetsAudio: false`, `sampleBootForwardsBootOptions: true`)
【代码实证】. The ambient-page fallback does not rescue bare
`window.AudioContext` inside the virtual window the way it rescues `fetch`:
the evaluator shadow list contains `Audio` (the element constructor) but not
`AudioContext`, and `AudioContext` is not in the virtual-only list either —
it resolves only if the virtual window provides it
【估算/推断】 from `evaluateGameScript`'s resolution rules. Practical
effect: no crash (AudioKit swallows construction failure in `catch`), but
silent audio in sample runs unless a caller passes `bootOptions.audio`.
Fix direction: default `audio: true` in `bootSampleInPage` (tools scope).
Filed via `tower.finding`.

### B4 (P3, robustness) — `[hidden]` works only because the game ships its own rule

Without the game's stylesheet, a bare `hidden` div resolves `DISPLAY.BLOCK`
in the resolver (probe `hiddenWithoutGameCss: {a: BLOCK, b: BLOCK}`):
`BASE_HIDE_RULES` hides only non-rendered tags
(`head, style, script, meta, link, title, base, noscript, template`), and
there is no UA `[hidden] { display:none }` rule in `src/`. Flippy Knife is
safe today (styles.css:27 carries the rule, and `compileCssTextsToRules`
feeds it to the resolver — probe shows all screens resolving correctly).
Any game relying on the UA default alone would paint every screen at once.
Filed via `tower.finding` as a hardening item for `air-assembly`.

## Checked, no gap found

- Bundle shape: single classic script, no ESM import/export/`import.meta`;
  the module-transform path in `air-webhost/modules.mjs` is not needed but
  also not harmful. `type="module"` on the game script tag defers correctly
  per `air-webhost/scripts.mjs`.
- `fetch` base resolution: GLB/manifest URLs are relative
  (`assets/models/generated/…`); `browser-boot` re-anchors relative fetches
  at the game base URL, and `serve-sample` maps `/game/<id>/…` with the
  correct `.glb` MIME and the `game.html` entry fallback for this game.
- `localStorage` save (`flippy-knife:save:v1`) resolves to the virtual
  storage; failure paths in `util.ts` already degrade to in-memory defaults.
- Pointer/keyboard wiring (`pointerdown/move/up/cancel`, `keydown` Enter/1-4/
  Space/Esc/R/M) targets the virtual canvas + window; hit-testing for menu
  buttons goes through the layout-feedback provider. Static verdict:
  mechanism covered by `air-input` + boot wiring; interactive correctness is
  【未证实待验】 without a browser run (out of scope here).
- Existing registry coverage: `src/opt-in/config.mjs` lists `flippy-knife`;
  M2/visual-regression selector tables already include its screens and flow.

## Directed tests (pure Node, this worktree)

- `node out/m736-flippy-knife-audit/probe.mjs <flippy>` — exit 0; JSON in
  `probe-output.json`.
- `node --test test/air-assembly/*.test.mjs test/air-style/*.test.mjs test/air-web-boot/*.test.mjs test/air-sample-runner/*.test.mjs test/air-composite/*.test.mjs`
  — **1151/1151 pass, exit 0** (no source change in this mission; confirms
  the covered mechanisms above are green on this base).
- Note: `node --test test/<dir>/` (directory form) fails on this Node
  version (treats the directory as a test file); the `*.test.mjs` glob form
  above is the working invocation.

## Follow-ups for the owning modules (not in this scope)

1. B1: boot composite delegation → `air-web-boot` (add a boot-level test that
   a `backdrop-filter` plan reaches a real default pipeline, or forwards to
   the user composite only).
2. B3: `audio: true` default in `bootSampleInPage` → `air-sample-runner`.
3. B4: UA `[hidden]` base rule in `air-assembly` `BASE_HIDE_RULES`.
4. B2: length-stop repeating gradients + `mix-blend-mode` → `air-style` /
   `air-runtime` paint roadmap (cosmetic; lowest priority).
5. Browser confirmation still owed: one slot-guarded
   `run-sample.mjs --game flippy-knife` run to verify the menu paints
   (start screen visible, 3D scene behind, zero page errors) after B1/B3
   land. 【未证实待验】
