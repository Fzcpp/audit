# M735 — metro-dash main menu static rendering coverage audit (no Chrome)

Static read-only audit: `games/metro-dash` markup/CSS/JS/WebGL2 UI mapped
against the audit/air modules that would paint the main menu under AIR
web-boot. Zero game-source diff; this directory is the only deliverable.
Evidence labels: 【代码实证】 static code/probe this run, 【估算/推断】
reasoned from code shape, 【未证实待验】 needs a browser.

Game tree audited (main checkout, read-only):
`D:/Projects2027/lowpoly-game/games/metro-dash` @ `ae025f3`
(`chore: 启用 Typora 适配版开关 (metro-dash)`):
`index.html` 4,725 B, `styles.css` 13,304 B, `src/main.ts` 19,500 B,
`src/world.ts` 33,427 B, `src/runner.ts` 15,247 B, `src/visuals.ts` 10,648 B,
`src/audio.ts` 8,720 B, `src/config.ts` 468 B; seven GLBs under
`assets/models/generated/` (88 KB total); built `site/` present
(`game.js`, `styles.css`, `assets/`, `favicon.svg`). Worktree submodule is
uninitialized (`-ae025f3`) — reads above/through the main checkout only.

Focused test: `m735-metro-dash-static.test.mjs` (10 tests, one file, this
directory). Module source under audit: `audit/src/air-web-boot/boot.mjs`,
`audit/src/air-assembly/assembly.mjs`, `audit/src/air-runtime/runtime.mjs` +
`render-plan.mjs`, `audit/src/air-style/values.mjs`,
`audit/src/air-platform/browser-host.mjs`,
`audit/src/air-webhost/{scripts,modules}.mjs`.

## What the main menu is (static inventory)【代码实证】

- `index.html:13-59`: fixed `<canvas id="stage">`, `.vignette` (z-2,
  pointer-events none), `.hud` (z-12, opacity 0 in `state-ready`),
  `.powerups` (z-13, opacity 0 in ready), `#start-overlay` (z-20, `display:grid`,
  `place-items:center`, `overflow:auto`, double radial+linear dim,
  `backdrop-filter: blur(3px)`, `animation: overlay-in .28s ease both`) →
  `.panel.start-panel` (min(620px,100%), double gradient, `::before` orange
  rule, box-shadow pair) → eyebrow (mono 10px, dot span), `h1` (display font,
  `clamp(58px,9vw,88px)`, `line-height:.84`, `<br><em>` orange glow),
  `.lead`, `.keys` (flex wrap, `kbd` chips), `#start-btn.primary` (starts
  `disabled`, text 正在载入…), `.hint`, `.best-line`. Pause/over overlays start
  `hidden`; `hidden` is `display:none !important` (`styles.css:36`).
- `src/main.ts:40,114-120,127-163,219-235,607-608`: Three.js `WebGLRenderer`
  on `#stage` (`antialias:true, powerPreference:'high-performance'`, **no
  `preserveDrawingBuffer` key**), `EffectComposer` + `RenderPass` +
  `UnrealBloomPass` + `OutputPass` when `innerWidth>=560` (else direct
  `renderer.render`), seven `GLTFLoader.loadAsync` GLBs under top-level
  `await Promise.all`, then `startBtn.disabled=false` +
  `innerHTML='开始奔跑 <kbd>Enter</kbd>'`. `setState` writes
  `document.body.className = 'state-'+next` and toggles overlay `hidden`.
  Frame loop: self-re-registering `requestAnimationFrame`, calls
  `composer.render()` or `renderer.render(scene,camera)` every tick.
- CSS census (counted this run): `backdrop-filter:` ×7 (blur 12/8/10/7/3/8/10px
  at `styles.css:87,137,153,172,180,405,438`), `radial-gradient(` ×4,
  `linear-gradient(` ×7, `text-shadow:` ×2 (`:234,239` on `h1`/`h1 em`),
  `box-shadow:` ×8 (+2 transition names), `@keyframes` ×3 (`overlay-in`,
  `toast-in`, `record-pop`), `clamp(` ×5, `::before|::after` ×4 (incl. the
  empty `.stat-main strong::after{content:""}` — no paint), `:hover` ×4,
  `tabular-nums` ×3, `display:grid` ×4, `display:flex` ×7, `position:fixed`
  ×7, `env(` ×1 (`safe-area-inset-bottom`, touch-pad only), `url(` ×0,
  media queries ×3 (`pointer:coarse`, `max-width:700px`,
  `prefers-reduced-motion:reduce`). No `<img>`, no inline `<svg>`;
  `favicon.svg` is a `<link rel=icon>` only.

## Coverage map: menu feature → audit module → status

| Menu feature | Audit path | Status |
|---|---|---|
| Fixed canvas + `webgl2-3d` shared buffer, per-tick overlay redraw | `air-web-boot/boot.mjs` mode resolution, `markOverlayDirty('webgl2-3d-overlay')`, `clear:false` injection | Covered【代码实证】(M609/M669 fixes present; this run 9/9 in m609+m669 suites) |
| `preserveDrawingBuffer` (game requests none) | boot `BOOT_WEBGL2_CONTEXT_ATTRIBUTES` default `true`; `filterRequestedContextAttributes` keeps only boolean/powerPreference keys; owned host recreated via `tryRecreateHostForContextAttributes` before first shared-GL use | Covered【代码实证】— metro-dash's `{antialias,powerPreference}` request does not clear the preserved default. Note `air-platform/browser-host.mjs` `WEBGL2_CONTEXT_ATTRIBUTES` itself omits `preserveDrawingBuffer` (→WebGL false), so the boot default is load-bearing; both pinned in the focused test |
| Media gate (GLB loads) | `boot.mjs` `refreshMediaResources` + `evaluateMediaGate` before drain (M669/M683); gate holds queued rAF, reports `pendingGameCallbacks` | Covered for its purpose【代码实证】; metro-dash has zero document media, so the gate should be empty — GLBs load via game-module `fetch`, not document images. Gate timeout fail-open exists (M701) |
| Top-level `await Promise.all` (7 GLBs) before enabling start | `air-webhost/scripts.mjs` + `modules.mjs`: top-level await → async wrapper; host awaits evaluator result before dependents/lifecycle | Covered【代码实证】(documented contract + dotted-regex pin). Risk is evaluator-side (vm/`ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING` class), not host-side — see B4 |
| `styles.css?v=3`, `game.js?v=25` query strings | `air-web-boot/resources.mjs` `collectCssSources` resolves via `resolveUrl(href, base)`; script load via `loadScriptBytes` | Covered【代码实证】at collection; server must serve with query ignored (static servers do). No code strips the query — correct |
| Radial gradients with size+position (`120% 90% at 50% 38%`, `90% 80% at …`, `82% 78% at …`, `90% 80% at 16% 0%`) | `air-style/values.mjs` `parseGradient` → descriptor string; `air-runtime/render-plan.mjs` `radialGeometryOf` (sizes ≥2 → `descriptorRx/Ry` = % of w/h; `parseRadialPosition` edges/offsets) | Covered【代码实证】probe: vignette descriptor/stops parse exactly; geometry path supports two-value % sizes |
| Linear gradients (`180deg`, `155deg`, `135deg`, `90deg`, `180deg`…) | `parseGradient` angle via `parseAngleDegrees`/`parseDirectionDegrees`; shader linear path | Covered【代码实证】probe: 180°/155° + stop counts exact |
| `text-shadow` on `h1`/`h1 em` (blur 46px/34px) | `air-runtime/render-plan.mjs` M700 `textShadowRef` normalization (spread/inset rejected, % lengths rejected); `air-render` glyph shadow expansion | Covered for static menu【代码实证】(parser + emission exist; pixel fidelity【未证实待验】) |
| `backdrop-filter: blur(3px)` on `#start-overlay` (and 12/8/10px on HUD chips) | `air-style` `parseFilterList` → `render-plan.mjs` `backdropBlurFromFilterChain` → `RENDER_KIND.BACKDROP_BLUR` item → `air-composite/backdrop-blur-pass.mjs` via assembly default pipeline | **Blocked in web-boot path — see B1**【代码实证】 |
| `overlay-in .28s` opacity fade | `air-style` `sampleAnimationProgress` (spec `duration` in seconds; fill `both`); assembly origin `animationStartMs` default 0; boot forwards no `animationStartMs` | Mechanically covered, timing-sensitive — see B3【代码实证】probe: progress 0 at t=0, 1 at ≥280ms |
| `body.state-*` class swaps (HUD/powerups/touch-pad opacity/display) | live-doc sync (`syncLiveDocument`) after each drain; style resolver re-resolves on class change | Covered【代码实证】(boot render order: sync → drain → sync). `flashNearMiss` adds/removes `near-miss` via `classList` + timeout — same path |
| Flex/grid menu layout, `clamp()` lengths, `vw`/`%`/`env()` | `air-style` resolver + `values.mjs` math evaluator (`calc/clamp/min/max`, `vw/vh`); `env(safe-area-*)` | Covered except `env()` — see B5【代码实证】for clamp; `env()` has no resolver hit |
| `:hover`/`:active`/`:focus-visible`, transitions | `air-input` + `air-runtime` transition sampling; hover is input-driven | Covered【代码实证】statically; hover pixels【未证实待验】(no pointer in this audit) |
| Fonts: Segoe UI/PingFang/YaHei/Bahnschrift/DIN/Arial Black/Cascadia/Consolas stacks, `tabular-nums` | `air-font`/`font-authority` + shaper; `font-variant-numeric` side record | Covered【代码实证】statically; glyph pixels on this host【未证实待验】 |
| Pseudo `::before` (panel rule, eyebrow dot is a real span) | `air-assembly/pseudo-elements.mjs` + layout pseudo boxes | Covered【代码实证】statically |
| Audio (`Sfx`, WebAudio), keyboard/pointer/swipe input | `air-audio` shim (optional, `cfg.audioSpec`); `air-input` bridge | Covered for menu (no audio until start; `M` toggles)【代码实证】 |

## Ranked blockers (menu static rendering)

### B1 — P1: backdrop blur never runs on the web-boot path (composite shadowing)【代码实证】

Root cause, three links, all read this run:

1. `air-web-boot/boot.mjs` always passes `composite: compositeHook` to the
   assembly (`assemblyOptions.composite = compositeHook`, ~:3760). The hook
   only increments `stats.compositeCalls`, records `boot.lastComposite`, and
   forwards to a user composite if one was configured; otherwise it returns
   `undefined` and the backdrop work is dropped.
2. `air-assembly/assembly.mjs` builds its default
   `createCompositePipeline({gl, viewport})` **only when `options.composite`
   is absent** (`if (composite) runtimeComposite = composite; else …`). Boot
   always supplies one, so the default pipeline (the only caller of
   `air-composite/backdrop-blur-pass.mjs`) is never constructed on this path.
3. Even if both were fixed, `air-runtime/runtime.mjs` composites **after**
   `renderer.drawPlan` (draw at ~:1740s, `phase='composite'` after). In
   `webgl2-3d` shared-buffer mode the AIR1 overlay quad is already painted
   over the 3D scene by then, so a backdrop snapshot would capture
   scene+panel, not the scene behind the panel. CSS `backdrop-filter`
   semantics (blur what is behind the element, before its own background)
   cannot be reconstructed post-draw from the shared default framebuffer.

Menu impact: `#start-overlay` `blur(3px)` and `.overlay` `blur(7px)` simply do
not blur the 3D scene behind the dim gradient; HUD/stat/icon/toast chips lose
their 8–12px frosted blur (their translucent backgrounds still paint). Pure
helpers are correct (probe: `blur(3px)→3`, `blur(12px)→12`), and the
composite pipeline itself is tested standalone — the wiring, not the blur
math, is broken. Fix direction: in `webgl2-3d`, run the backdrop pass
between the game pass and the overlay draw (boot-level ordering), and let
boot delegate to the assembly-owned pipeline instead of shadowing it with a
stats-only hook.【代码实证】

### B2 — P2: menu is destructible by the media/first-frame race if capture lands early【估算/推断】

M669 fixed the boxhead shape (game pass clears shared buffer on a gated tick,
overlay never redraws). Metro-dash differs: zero document media, so the
media gate should never engage, and `webgl2-3d` marks the overlay dirty every
presented tick. But the *first* presented frame still depends on the game
module's top-level await completing (7 GLB fetches + Three.js compile) before
`boot.start()` can produce `minFrames` rendered frames
(`tools/air-sample-runner/browser-boot.mjs`, default 3; timeout fails ready).
A capture taken before that settle shows either the 3D scene alone or a
half-loaded menu — the M654 boxhead lesson, with a different trigger
(module-await vs media-pending). No code defect pinned; ranked P2 because the
menu overlay itself is not at risk once frames present.【估算/推断】
Needs a timed Chrome capture to confirm/retire.【未证实待验】

### B3 — P2: `overlay-in` fade origin is boot time, not element-creation time【代码实证】

`sampleAnimationProgress` is correct in isolation (probe: 0→0, 280ms→1,
fill-both holds end). But assembly `animationStartMs` defaults to 0 and boot
forwards no override, so every CSS animation's elapsed clock starts at the
first assembly tick — for metro-dash that is effectively page load, which is
also when `#start-overlay` exists, so the 280ms fade lands correctly *for the
initial menu*. The risk is later overlays: `pause-overlay`/`over-overlay`/
`toast`/`new-record` animations would also measure from t=0 (already
`after`/end state) instead of from their `hidden`→shown transition, so
`record-pop`/`toast-in` entry motion would be skipped/stale. Menu-only audit:
initial fade OK; pause/over/toast entry animations suspect.【代码实证】

### B4 — P3: EffectComposer/bloom + top-level await are host-covered but evaluator-sensitive【估算/推断】

Composer passes render into render targets and present via a fullscreen quad
on the shared context; boot's `clear:false` + per-frame overlay redraw (M609
flush + `sharedGlPresentedFrames`) already handles the boxhead composer shape,
and metro-dash's composer is the same Three.js pattern. Residual risk is in
the *evaluator* executing the bundled `game.js` module graph (three/addons
imports are already bundled by esbuild into one file, so the webhost module
graph sees a single entry — good) and in top-level-await rejection surfacing
as a script error (fail-closed, correct). No static defect found; listed so a
browser rerun checks `composer` frames specifically instead of assuming
`renderer.render` parity.【估算/推断】

### B5 — P3: `env(safe-area-inset-bottom)` unresolved (touch-pad only, off-menu)【代码实证】

`.touch-pad { bottom: max(18px, env(safe-area-inset-bottom)) }`
(`styles.css:390`) is the game's only `env()`. No `safe-area-inset` handling
exists in `audit/src/` (grep: only test fixtures). The touch-pad is hidden in
`state-ready`, so the main menu is unaffected; gameplay touch controls would
fall back to 18px (or dropped declaration, resolver-dependent). Recorded for
completeness; out of menu scope.【代码实证】

## No-defect confirmations (checked, cleared)

- **Preserved buffer**: metro-dash requests no `preserveDrawingBuffer`; boot
  defaults it `true` and merges game attrs over defaults (pinned). The
  browser-host default omits the key — if boot's recreate path is bypassed
  (injected `gl`/`canvas` host, `getSharedWebGL2` dep), preservation becomes
  the caller's responsibility. Documented in B1-adjacent risk, not a menu
  blocker on the owned-host path.【代码实证】
- **Query-string assets**: `styles.css?v=3` / `game.js?v=25` are resolved as
  URLs by `collectCssSources`/`loadScriptBytes`; no stripping needed.【代码实证】
- **Gradients/text-shadow/clamp/tabular/::before**: parsers and emission paths
  exist and probe correctly on the game's actual strings (focused test).【代码实证】
- **Zero-diff honored for the game**: no file under `games/metro-dash` was
  written; all reads via the main checkout. Audit `src/` unchanged — the only
  new files are in this `out/` directory (gitignored upstream; force-added
  like M609/M669 deliverables).

## Verification (this run, pure Node 20, no Chrome)

- `node --test out/m735-metro-dash-audit/m735-metro-dash-static.test.mjs` —
  **10/10 pass, exit 0** (2 inventory tests read the real game tree; 3 pure
  probes over real CSS strings; 5 module-contract pins). Duration ~260 ms.
- Directed module suites (from `audit/`, this run): focused file +
  `m609` + `m669` + `assembly-composite-default` + `backdrop-blur-pass` —
  **66/66 pass, exit 0**. Full directories: `air-assembly` 249/249,
  `air-runtime` 331/331, `air-style` 350/350, `air-composite` 194/194,
  `air-platform` 162/162, all exit 0. `air-web-boot` full glob: 237/238 —
  the single red is the wall-clock budget tooth
  `m566 r2 P2-2` (2,192 ms under parallel load) which passes 9/9 isolated
  (1,290 ms); pre-existing flake shape, unrelated to this zero-diff audit
  (no `src/`/`test/` files changed).
- No Chrome launched, no `cargo`, no `npm install`; lock/slot state untouched.

## Follow-ups (outside this scope)

1. Wire the backdrop pass into the web-boot `webgl2-3d` ordering (B1) — boot
   must not shadow the assembly pipeline, and the pass must snapshot before
   the overlay draw. Add a boot-level test with a `backdrop-blur` item
   asserting the pipeline runs (currently only assembly-level tests cover the
   default pipeline, which is why the shadowing went unnoticed).
2. Timed real-Chrome metro-dash capture (slot discipline): confirm menu
   overlay + dim + `开始奔跑` label + `overlay-in` end state, and composer
   (`sharedGlPresentedFrames>0`) on the merged base (B2/B4).【未证实待验】
3. Per-element animation origin (B3) when pause/over/toast parity is audited.
4. `env(safe-area-*)` resolver support (B5) if gameplay touch parity is in scope.
