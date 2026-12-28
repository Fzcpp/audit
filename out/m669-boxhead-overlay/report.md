# M669 — boxhead AIR screenshot misses the menu overlay

M654 evidence (`audit/out/m654-parity-recheck/report.md:83-95`): the boxhead AIR
frame is a non-empty real 3D scene (player right, zombies mid-left, floorboards)
with **no menu overlay** (`BOX HEAD`, 开始游戏… absent), while the original shows
the full menu over a dimmed scene. The AIR scene is also brighter/flatter (menu
dim layer missing). Visual diff tol24 0.4565, inkMass 0.1444. This mission is
pure Node 20 (no Chrome/cargo/npm install); evidence below is code-level plus
synthetic-boot probes. Real-Chrome re-verification is a follow-up (see Gaps).

## Page facts (boxhead)

- `#menu` is `position:fixed; inset:0; z-index:20`; `html.in-game #menu{display:none}`
  (`games/boxhead/ui/game.css:260-261`). It is hidden only after `bh:ready` adds
  `in-game` (`games/boxhead/ui/core.js:543-545`). With no `?mode=` param the demo
  boots the menu scene (`ensureStage`) and never adds `in-game`
  (`games/boxhead/src/demo/gameDemo.ts:467-485`), so the menu overlay is the
  expected topmost paint.
- The game canvas is a virtual `<canvas id="stage">` (`gameDemo.ts:56-67`,
  `document.body.prepend`), WebGL2 via Three.js. The frame loop re-registers
  rAF first, then `renderer.render(menuScene, menuCamera)` or
  `composer.render()` (`gameDemo.ts:397-421`). Three.js `autoClear` defaults to
  true, so every game pass clears the default framebuffer
  (`games/boxhead/demo/game-demo.js:16506-16509`).
- `.screen.active` carries `animation: screen-in 0.28s` opacity fade
  (`game.css:264`, `@keyframes screen-in :1043`). Sampled in isolation, the
  animation sampler returns opacity 0 at t=start and 1 after 280ms for any
  origin (start 0 / 100000 / epoch) 【代码实证，Node probe】 — the fade is not the
  steady-state cause; it only matters inside the first 280ms.

## Shared-GL present path — what is correct

- Mode resolution `webgl2-3d` (any WebGL2 passthrough) shares the host context;
  the renderer injects `clear:false` into `beginFrame` unless
  `options.clearOnWebGL2:true` (`audit/src/air-web-boot/boot.mjs`, `noClearMode`).
- `air-render` disables `DEPTH_TEST`/`CULL_FACE`/`SCISSOR_TEST`/`STENCIL_TEST`
  and enables premultiplied blending in `_applyRenderState`
  (`audit/src/air-render/renderer.mjs:624-639`), applied every `beginFrame`
  (`:840`). Depth state left by the game pass cannot hide the overlay
  【代码实证】.
- On presented frames the boot drains queued game rAF, then marks the overlay
  dirty (`webgl2-3d-overlay`) and calls `handle.renderFrame(ts)`; a rendered
  frame increments `sharedGlFrames` and flushes once. `canvas2d` additionally
  uploads + presents the game texture under the UI (root-prefix split,
  `present-split.mjs`) — which is why brick-breaker's DOM title paints in AIR.
- Virtual-window rAF routes through the boot frame queue
  (`createBootPlatform.requestFrame` → `gameFrameQueue`,
  `audit/src/air-web-boot/platform.mjs:388`; webhost timer service prefers
  `platform.requestFrame`, `audit/src/air-webhost/timers.mjs:330-332`), so the
  game loop is boot-ordered, not free-running on host rAF 【代码实证】.

## Root cause: media-gated ticks drained the game but never redrew the overlay

Pre-fix `render()` order was: `tickClock` → drain game queue → sync document →
auto-mode sync → `refreshMediaResources` → media gate (`images-pending` return)
→ `handle.renderFrame`. While any document image / SVG ensure was pending,
every tick (1) ran the game's rAF — in `webgl2-3d` a clearing Three.js pass on
the shared default framebuffer — and (2) returned without the AIR1 overlay
redraw that normally follows the game pass in the same tick. Any capture
landing in that window (runner screenshot waits for presented frames, but the
compositor buffer holds the last drawn state) shows the bare 3D scene: the
menu overlay, its dim layer, and the `screen-in` fade all absent. Boxhead
loads document images (portraits/fallbacks), so the gate is open during early
menu frames; M654's "brighter/flatter scene" matches a buffer whose last
writer was the un-dimmed game pass 【代码实证：boot order + game clear semantics;
估算/推断：capture landing inside the gate window in the M654 run】.

Synthetic proof (stub assembly, fake GL, deferred image fetch), pre-fix:
gated `render(16)` → `events ["game-rAF@16","game-clear"]`,
`drainedCallbacks 1`, queue empty; after settle the held follow-up frame shows
the assembly drawing over an already-cleared buffer with no game pass
(`drainedCallbacks 0`) 【代码实证，Node probe】.

Ruled out with probes: render-plan emission for `#menu`-style fixed/z-index
subtrees (boxes+text present at t=16..5000 in `webgl2-3d` synthetic boots),
`html.in-game` hiding (no `mode` param → class never added), depth testing
(renderer disables it), z-order (plan order handles the fixed overlay).

## Fix (localized, `audit/src/air-web-boot/boot.mjs` only)

`render(timestamp)` now checks the media gate **before** draining the game
frame queue, in all modes:

1. Sync live document + refresh media resources (no drain yet).
2. If media pending: count `mediaGatedFrames`, return
   `{rendered:false, pending:true, reason:'images-pending', drainedCallbacks:0}`
   with queued game callbacks untouched.
3. Otherwise: media-ready dirty mark → drain game queue → auto-mode sync →
   re-sync live document → upload (canvas2d) → overlay dirty mark → assembly
   frame. Auto-mode detection stays after the drain (callbacks that create the
   first canvas/context still switch the pipeline for the same tick, preserving
   the pre-M669 live-switch contract pinned by `fix-regressions.test.mjs`), and
   the extra `syncLiveDocument()` mirrors drain-time DOM mutations into the
   same presented frame.

Net effect: a clearing shared-context game pass is always followed by the
AIR1 overlay redraw in the same tick; gated ticks leave the shared buffer
untouched (previous presented frame stays readable). Backward compat: settled
media cadence is unchanged (self-re-registering loops still tick once per
presented frame); `drainedCallbacks` is 0 on gated frames (previously it
could be >0 on ticks that presented nothing); frame-failure results keep
reporting the drain count (`drain` hoisted to function scope).

No changes to `air-assembly`, `air-runtime`, or `air-render` were needed;
`audit/src/air-assembly/**` was audited and left untouched.

## Tests (`audit/test/air-web-boot/m669-media-gated-present.test.mjs`, 4 tests)

1. `webgl2-3d` gated tick: game rAF held (no clear), `drainedCallbacks 0`,
   callback still queued; on settle it runs once before the overlay pass.
2. Multiple gated ticks: chain does not advance while gated; held callback
   runs exactly once on the gate-opening frame; re-registered callback waits
   for the next tick.
3. `dom-ui` gated tick: same hold semantics before the first presented frame.
4. Settled media: self-re-registering loop keeps per-tick cadence; no gated
   frames counted.

Mutation teeth: with the `boot.mjs` fix stashed, the suite fails
(`drainedCallbacks 1` vs expected 0, exit 1); with the fix, 4/4 exit 0
【代码实证】.

## Directed tests (pure Node 20, from `audit/`)

- `node --test test/air-web-boot/m669-media-gated-present.test.mjs` — 4/4 exit 0.
- `node --test test/air-web-boot/*.test.mjs` — 199/199 exit 0 (includes the
  auto-mode live-switch and P1-1 doc-sync regressions caught during
  development and folded into the fix ordering).
- `node --test test/air-assembly/*.test.mjs` — 243/243 exit 0.
- `node --test test/smoke.test.mjs` — 6/6 exit 0.

Hygiene: touched files LF-only; `src/air-web-boot/*.mjs` zero `node:` imports;
no new dependencies; change is O(1) per tick (one pending-count read already
performed pre-fix). Evidence labels: boot order, queue routing, renderer
state, synthetic-boot outcomes 【代码实证】; "M654 capture landed inside the
gate window" 【估算/推断】; post-fix Chrome parity 【未证实待验】.

## Gaps / follow-ups

- Re-run the M654 boxhead command shape on the merged base (slot + `.team`
  lock discipline, real Chrome) to confirm the menu overlay (dim layer +
  `BOX HEAD` + 开始游戏 button) appears in the AIR screenshot and tol24 drops
  materially from 0.4565. Out of scope here (pure Node only).
- If the overlay still misses after the gate fix, the next suspects are the
  first-280ms `screen-in` sampling window (origin = global clock start, not
  class-activation time) and screenshot timing vs `minFrames` — both need
  timed Chrome captures to separate, as M654 already noted.
- `windowValid=false`, `perfClaim=false` throughout; no performance claim is
  made. The `audit/out/` tree is gitignored; this report is the committed
  deliverable under scope.
