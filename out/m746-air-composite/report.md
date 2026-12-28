# M746 — composite backdrop blur over live canvas

Scope: `audit/src/air-composite/**`, `audit/test/air-composite/**`,
`audit/out/m746-air-composite/**`. Pending review/merge; no push/PR (Tower flow).

## Origin

- M731 P0 (clash-royale): `backdrop-filter: blur(5–10px)` on menu/profile/modals
  over live canvas — blur needs the canvas in the backdrop snapshot.
- M733 P1 (crossy-road): shop/tutorial/records/boot-error/pause/over scrims
  (`blur(4–5px)`); blur must run after the game's clearing pass and the panel's
  translucent background in `webgl2-3d`.
- M735 B1 (metro-dash, P1): `blur(3px)` start overlay + 7–12px HUD chips never
  blur on the web-boot path — three links: (1) boot stats-only composite hook
  shadows the assembly default pipeline, (2) assembly builds its default
  pipeline only when `options.composite` is absent, (3) runtime composites
  after `drawPlan` over the shared default framebuffer.

## What was already correct (verified, no change needed)【代码实证】

- `blur.mjs runBackdropPass` snapshots each item from the caller's current
  DRAW framebuffer at apply time (default framebuffer = live canvas) and
  snapshots sequentially per item, so later scrims see earlier scrims'
  composited result. Items are never re-sorted.
- `backdrop-blur-pass.mjs` + `composite-pipeline.mjs` wire plan
  `BACKDROP_BLUR` items through snapshot → blur chain → rounded composite;
  `sourceTexture` already opts out to a pre-captured backdrop.
- Baseline `node --test test/air-composite/*.test.mjs`: 202/202 exit 0
  before this mission's changes.

## Concrete in-scope gaps fixed

1. **No frame-ordering flush before the live snapshot.** The snapshot copy
   read the drawing buffer with no submission barrier after the game pass
   that painted the live canvas this tick. `blur.mjs` now issues
   `gl.flush()` (via `callIf`, no-op on mocks without it) immediately before
   the snapshot copy, and records `snapshotFlushed: true`.
2. **No provenance reporting.** `runBackdropPass` result now carries
   `liveCanvas` / `snapshotFlushed` / `snapshotSource`
   (`'live-canvas'` vs `'sourceTexture'`). The pass aggregates
   `liveCanvas` / `liveCanvasItems` / `flushedSnapshots` / `snapshotSources`
   and mirrors per-item fields (custom executors that report their own
   provenance win; absent fields fall back to pass mode). The pipeline
   surfaces the same four fields on success and failure results.
3. **No named contract.** `BACKDROP_LIVE_CANVAS_CONTRACT` (frozen, exported
   from `index.mjs`) documents: default snapshot source is the live canvas,
   `sourceTexture` is the explicit opt-out, flush-before-snapshot,
   sequential-per-item snapshots, and the host ordering obligation
   (pass must run after the live canvas content is drawn).

Files changed (in scope):

- `audit/src/air-composite/blur.mjs` — pre-snapshot `gl.flush()`, provenance fields.
- `audit/src/air-composite/backdrop-blur-pass.mjs` — `BACKDROP_LIVE_CANVAS_CONTRACT`, per-item + aggregate reporting.
- `audit/src/air-composite/composite-pipeline.mjs` — surface reporting on success/failure results.
- `audit/src/air-composite/index.mjs` — export the contract constant.
- `audit/test/air-composite/m746-live-canvas.test.mjs` — new, 9 tests.

## Focused tests (9/9)

`node --test test/air-composite/m746-live-canvas.test.mjs` → 9/9 exit 0:

- contract constant frozen + re-exported from index;
- scrim over live default framebuffer: snapshot reads `null` (default),
  flush precedes copy in the GL stream, provenance fields set;
- bound-FBO current DRAW target: same ordering, bindings restored;
- three sequential scrims (3px/7px/12px): per-item flush→copy pairs in
  order, no stale grab;
- `sourceTexture` opt-out: no copy, no flush, `liveCanvas: false`;
- pipeline surfacing over two scrims;
- custom-executor provenance mirroring + fallback;
- direct `runBackdropPass` provenance;
- mutation-negative control proving the flush pin is load-bearing.

## Full directed suite

`node --test test/air-composite/*.test.mjs` → **211/211 pass, exit 0**
(202 baseline + 9 new). No existing test modified.

## Out of scope — filed as findings, not fixed here

M735 B1 links 1–3 live outside `air-composite` and cannot be fixed within
this mission's scope:

1. `air-web-boot/boot.mjs` always passes a stats-only `compositeHook` to the
   assembly, shadowing the default pipeline (M735 B1 link 1).
2. `air-assembly/assembly.mjs` builds the default pipeline only when
   `options.composite` is absent (M735 B1 link 2) — boot must delegate
   instead of shadowing.
3. `air-runtime/runtime.mjs` composites after `drawPlan`; in `webgl2-3d`
   shared-buffer mode the overlay quad is already painted over the 3D scene,
   so a post-draw snapshot captures scene+panel, not the scene behind the
   scrim (M735 B1 link 3). Fix direction (per M735): run the backdrop pass
   between the game pass and the overlay draw.

Until those land, menu scrims on the web-boot path still will not blur —
this mission makes the air-composite side correct, ordered, and
assertable, and pins it with tests. Browser pixel confirmation remains
【未证实待验】 (no Chrome run in this mission).
