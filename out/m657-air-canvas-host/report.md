# M657: Air canvas host real Canvas2D game rendering coverage (brick-breaker)

Scope read: `audit/src/air-canvas-host/{canvas-backend,texture-presenter,errors,index}.mjs`
(`canvas-backend.mjs` 1096 lines), tests in `audit/test/air-canvas-host/` (baseline
**206 pass / 0 fail / exit 0**, `node --test test/air-canvas-host/*.test.mjs` from `audit/`),
callers `audit/src/air-web-boot/boot.mjs` and `audit/src/air-vnode/nodes.mjs` (read-only),
prior reports `audit/out/m601-air-canvas-host-study/`, `m616-air-canvas-host/`,
`m635-air-canvas-host/`. Real game source read-only: `games/brick-breaker/src/visuals.ts`
+ `main.ts`. No Chrome, no cargo, no npm install; evidence is pure-Node probes over a
stateful recording fake (save/restore stack actually restores properties) plus code reads.
Line refs below are this branch's `canvas-backend.mjs` unless named.

## Real brick-breaker Canvas2D usage (measured, grep over src/)

- `createLinearGradient`: 11 sites (visuals.ts 10, main.ts 1); `createRadialGradient`: 8
  (visuals.ts). Glow effects are radial gradients, never shadow state.
- `roundRect`: 5 sites (visuals.ts:51,72,581,588,632) — always `beginPath(); roundRect(...);
  fill()` (capsule also `stroke()`), radius scalar.
- `globalAlpha`: ~30 writes, always paired with `save()/restore()` (~66 calls) or reset to 1.
- `fillStyle` assigned gradient objects (~19) and `withAlpha()` rgba strings.
- Transforms inside save blocks: `translate/rotate/scale` (ball stretch, capsule rotation).
- **Zero hits in brick src**: `shadowBlur/shadowColor`, `ellipse`, `globalCompositeOperation`.

## Architecture verdict (confirmed by probe, no host-wrapping break)

`registerWrappedOwner` (`canvas-backend.mjs:115-166`) is a forwarding Proxy over the real
injected host context: property get/set forwards verbatim (:158-161, no dirty bump),
method calls forward via `Reflect.apply` (:153); the wrapper only (a) bumps dirty for
methods not in `NON_PAINTING_CONTEXT_METHODS` (:77-84, paint check :132-136) and
(b) resolves `args[0]` for `SOURCE_FIRST_METHODS` = drawImage/createPattern/putImageData
(:92, :137-152). Probes over a stateful fake confirmed the exact brick sequences:

- Brick body sequence (`save; globalAlpha=0.9; g=createLinearGradient; g.addColorStop x2;
  fillStyle=g; beginPath; roundRect; fill; restore`): dirty delta **1** (only `fill`
  paints), gradient stops preserved on the returned object, after `restore` raw
  `fillStyle`/`globalAlpha` are back to pre-save values. State lives on the raw host
  context, so the host's own stack semantics apply untouched.
- Shadow/composite sequence (not used by brick, asked in mission):
  `save; shadowBlur=12; shadowColor; globalCompositeOperation='multiply'; fillRect;
  restore` -> dirty delta 1, all three restored by the host (`0 / rgba(0,0,0,0) /
  source-over`). Property writes forward without dirtying (also locked by M616 test).
- Radial glow + `arc` + `translate/rotate/scale` inside `save/restore` (drawBalls):
  transforms and path construction are non-painting (:81-83); only `fill`/`stroke` bump.
- `ellipse` forwards and is non-painting (dirty delta 0, probe); `roundRect` likewise
  (:83). `typeof wrapped.roundRect/ellipse === 'function'` when the host provides them.
- Unbalanced `restore()` through the wrapper: no throw (host no-op, spec-correct).

Prior missions already locked the rest: gradient/pattern identity forwarding and
cross-context `fillStyle` (M616), `getContextAttributes`/`isContextLost` non-painting
(M635 G1), shared-wrapper dirty fan-out (M635 G2, header :56-68), presenter upload
semantics unchanged. Re-verified here: baseline 206/206 exit 0 before any change.

## Confirmed gaps

| # | Gap | Evidence | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | **Shared test fake cannot express brick sequences.** `helpers.mjs:398-454` fake 2D context has no `roundRect`, `ellipse`, `createRadialGradient`, `shadow*`, or `globalCompositeOperation`, and its `save/restore` are stateless no-ops (only op-logging). So the default factory path (`createFakeHostCanvasFactory`, used by most backend tests) has zero coverage of the exact real-game call shapes this mission names; per-file recording fakes (M616/M635) cover fragments, never a full brick sequence end-to-end (gradient -> save/alpha -> roundRect -> fill -> restore with state actually restored). | code read helpers.mjs:400-454; probe needed a custom stateful fake | medium (test-infra) | yes — fixed (tests only) |
| G2 | Host contexts lacking `roundRect` (older wx shim; `audit/src/platform/` grep: no `roundRect`/`ellipse`/`createConicGradient` there either): wrapper `get` returns `undefined` (:128-129), game throws plain `TypeError: ctx.roundRect is not a function` (probe). Same class M616 G4 documented and declined: synthesizing path methods in the proxy would silently diverge pixels; capability belongs to the platform shim layer. Brick (5 unguarded `roundRect` calls) is the concrete victim shape. | probe, code :128-129, M616 G4 | medium (wx only) | no — out of scope (platform/wx shim), follow-up F1 |
| G3 | `shadowBlur/shadowColor/globalCompositeOperation/ellipse` have zero brick usage, so no real-game pressure; host support is already pass-through (probes above). No gap for brick; recorded so the mission's named APIs are accounted for. | grep zero hits; probes | info | n/a |

## Decision: tests-only localized fix (no src change)

No host-wrapping semantics break was found in `canvas-backend.mjs`: every brick-named
API forwards by identity, dirty classification matches Canvas2D paint semantics
(path/state construction never paints; `fill`/`stroke`/`fillRect` do), and save/restore
state restoration is delegated to the raw host context exactly as in a browser. Changing
`NON_PAINTING_CONTEXT_METHODS`, the proxy, or the presenter would be churn without a
defect. The one in-scope, low-risk, localized defect is G1: the shared test fake cannot
run real-game sequences, so regressions in exactly these shapes would pass undetected.

Fix (tests only, `audit/test/air-canvas-host/`):
- Extend `helpers.mjs` fake context with `roundRect`, `ellipse`, `createRadialGradient`,
  `createConicGradient` (gradient objects recording `addColorStop`), and shadow/composite
  properties — additive, no signature change; existing tests keep passing because the
  fake only gains members. `save/restore` stay op-logging (stateful-stack assertions live
  in the new test's own fake, mirroring M616's per-file recorder precedent) to avoid
  perturbing shared-fake consumers.
- New `m657-real-canvas2d.test.mjs`: brick-sequence tests over a stateful recording fake
  (linear-gradient body with `roundRect`+`fill`+`restore` state restoration, radial glow
  with `arc`, ball trail `globalAlpha` strokes, capsule `translate/rotate`+`roundRect`+
  `fill`/`stroke`+`fillText`), shadow/composite save-restore round-trip, `ellipse`
  non-painting classification, missing-`roundRect` host throws (pins current G2
  behavior so a future shim fix is a conscious test change), unbalanced-restore no-throw,
  plus a linear perf guard (brick-like loop, 1000 iterations).

Not changed: `canvas-backend.mjs`, `texture-presenter.mjs`, `errors.mjs`, `index.mjs`
(header/JSDoc already accurate: non-painting set :77-84, shared-owner note :56-68).

## Verification

- Baseline directed: `node --test test/air-canvas-host/*.test.mjs` from `audit/`:
  206 pass / 0 fail / exit 0 (before changes).
- After changes: same command re-run -> **217 pass / 0 fail / exit 0** (206 + 11 new).
  Mutation teeth verified: removing `'roundRect'` from `NON_PAINTING_CONTEXT_METHODS`
  (`canvas-backend.mjs:83`) turned 4 of the 11 new tests red; restored byte-identical
  (`git diff audit/src/` empty afterwards).
- Self-review: mission items mapped (report + localized fix with focused tests);
  edge matrix (empty path, unbalanced restore, missing host method, null-ish calls via
  existing suites); anti-quadratic: perf guard loop is O(n) with a wall-clock bound,
  no nested scans added (no src change at all); backward compat: tests-only, fake is
  additive; hygiene: scope-only paths, LF, zero `node:` imports in src (unchanged).

## Follow-ups (out of scope, propose new missions)

- F1 (platform/wx, `audit/src/platform/wx/**`): add `roundRect`/`ellipse`/
  `createConicGradient` to the default wx 2d context shim (M616 F1, still open) so
  brick-breaker's 5 unguarded `roundRect` calls work under wx; consider a path-accurate
  polygon approximation for `roundRect` rather than a no-op.
- F2 (boot): none for this mission.
