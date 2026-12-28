# M675: Air canvas host fixes from M657 report

Scope touched: `audit/test/air-canvas-host/{helpers.mjs,m675-canvas-gaps.test.mjs}` and this
report only. `audit/src/air-canvas-host/**` is byte-identical to HEAD.
Evidence is pure Node (no Chrome, no cargo, no npm install) from the worktree `audit/`
dir (Node v24.15.0 on host; syntax/APIs are Node 20 compatible). Line refs for
`canvas-backend.mjs` are identical to M657 (file unchanged on this branch); `helpers.mjs`
refs below are post-fix lines (pre-fix refs noted where they shifted).

## Why M657 already resolved the src-side questions

M657 (`audit/out/m657-air-canvas-host/report.md`, commits `3e007fed` + `89c8ac57`, both in
this branch's history) already probed real brick-breaker Canvas2D sequences through the
wrapper and reached a tests-only conclusion: no host-wrapping defect exists in
`canvas-backend.mjs`. Its G1 (shared fake missing roundRect/ellipse/gradients/shadow/composite)
was already fixed in `helpers.mjs:400-491` and `m657-real-canvas2d.test.mjs` (11 tests).
Its G2 (host lacking `roundRect`/`ellipse`/`createConicGradient` throws `TypeError` through
the wrapper) was explicitly deferred as out of scope to the wx platform shim
(`audit/src/platform/wx/wx-env.mjs:790-834` — `defaultCreateContext` still has none of those
three, plus `transform`/`arcTo`/`bezierCurveTo`/`quadraticCurveTo`, and `save`/`restore`
at `:820-822` are no-ops with no state stack). That file is outside M675's scope.

## Re-verification of M657-named areas on this checkout (probes + code read)

`registerWrappedOwner` (`canvas-backend.mjs:115-166`) forwards non-function gets verbatim
(`:128-129`) and sets verbatim (`:158-161`, no dirty bump); method calls run
`Reflect.apply(target[prop], target, args)` (`:153`) so host state and the host's own
save/restore/transform stacks stay authoritative. Dirty bumps happen only for methods not
in `NON_PAINTING_CONTEXT_METHODS` (`:77-84`, check `:132-136`).

- Gradients: `createLinearGradient` / `createRadialGradient` / `createConicGradient` are
  non-painting (`:80`); returned gradient objects pass back untouched, `addColorStop`
  records stops, assigning gradient to `fillStyle` only sets host state.
- Shadow & composite: `shadowBlur/shadowColor/shadowOffsetX/shadowOffsetY` and
  `globalCompositeOperation` are plain properties -> forwarded set/get with zero dirty bump;
  save/restore restoration is the host's (`m657-real-canvas2d.test.mjs:180-198` and new
  stateful probes in `m675-canvas-gaps.test.mjs` confirm round-trip + unbalanced restore).
- `roundRect` & `ellipse`: listed non-painting (`:82-83`), args forwarded verbatim, no
  painting until `fill`/`stroke` (`m657-real-canvas2d.test.mjs:200-210`).
- Transform stack: `save/restore/translate/rotate/scale/transform/setTransform/resetTransform`
  and `getTransform` are all non-painting (`:78,81`), verified by probe (dirty delta 0 across
  the full stack sequence, +1 on subsequent `fill`) and `rendering-fidelity.test.mjs:152-167`.

## Confirmed gaps in M675 scope

| # | Gap | Evidence (file:line) | Severity | Fixable in scope |
|---|-----|----------------------|----------|------------------|
| K1 | **Shared fake misclassifies non-painting ops as painting.** Pre-fix `helpers.mjs:400` `NON_PAINTING` omitted `arc`, `rect`, `scale`, `rotate`, `setTransform`, `clip` even though all six are stubbed on the fake (`:417-422` pre-fix) and all six are non-painting in `canvas-backend.mjs:81-83`. Calling any of them through `createFakeHostCanvasFactory()` inflated fake `ctx.paintVersion` (`:442-444` post-fix), skewing the `paintVersion` field encoded in fake `toDataURL` (`:380-384`). | pre-fix `helpers.mjs:400,417-422,429-431` vs `canvas-backend.mjs:81-83`; reproduced: `arc`/`rect`/`scale`/`rotate`/`setTransform`/`clip` each bumped `paintVersion` before fix | low-medium (test-infra fidelity: tests using shared fake `paintVersion`/`toDataURL` for brick-like transform/arc/rect sequences observe phantom paints) | **yes — fixed** (tests-only, additive) |
| K2 | **Shared fake lacks transform-stack/curve/query members and common stroke defaults.** Pre-fix fake had no `transform`, `resetTransform`, `getTransform`, `bezierCurveTo`, `quadraticCurveTo`, `arcTo`, `setLineDash`/`getLineDash`, and no `lineWidth`/`lineCap`/`lineJoin`, so brick-style `transform(...)` or `getTransform()` on the default factory threw `TypeError` (reproduced on this checkout). | pre-fix `helpers.mjs:401-435`; probe `typeof raw.transform === 'undefined'` before fix | low-medium (test-infra completeness, same class as M657 G1) | **yes — fixed** (tests-only, additive) |
| K3 | Host contexts lacking `roundRect`/`ellipse`/`createConicGradient` (`wx-env.mjs:793-834` default shim) surface `undefined` on the wrapper (`canvas-backend.mjs:128-129`), so brick's unguarded `roundRect` throws `TypeError`. Same for `wx-env.mjs:820` `save`/`restore` being stateless no-ops when a host really uses that fallback context. | `canvas-backend.mjs:128-129`; `audit/src/platform/wx/wx-env.mjs:793-834`; `m657-real-canvas2d.test.mjs:222-226` pins wrapper pass-through | medium (wx fallback shim only; zero brick hits on real browser contexts) | **no — out of scope** (`audit/src/platform/wx/**` is outside M675 scope; follow-up F1) |
| K4 | `shadowBlur`/`shadowColor`/`globalCompositeOperation`/`ellipse` have zero call sites in brick-breaker src and pass through cleanly on real contexts (G3 in M657). | M657 report lines 22, 59; probes above | info | n/a (no defect) |

## Localized fix implemented (tests-only)

- `audit/test/air-canvas-host/helpers.mjs` (`createFake2DContext`):
  - `NON_PAINTING` (`:402-410`) now mirrors `NON_PAINTING_CONTEXT_METHODS` in
    `canvas-backend.mjs:77-84`, fixing K1 (`arc`, `rect`, `scale`, `rotate`, `setTransform`,
    `clip` no longer advance `paintVersion`).
  - Added missing method stubs (`transform`, `resetTransform`, `bezierCurveTo`,
    `quadraticCurveTo`, `arcTo`, `setLineDash` in the recording loop `:429-446`; `getTransform`,
    `getLineDash`, `isPointInPath`, `isPointInStroke` alongside `getImageData` `:466-478`),
    and default props `lineWidth: 1`, `lineCap: 'butt'`, `lineJoin: 'miter'` (`:415-417`).
  - `save`/`restore` remain op-logging (unchanged M657 decision so shared-fake consumers
    are not perturbed; stateful stack assertions live in per-test fakes). Signatures and
    existing keys are unchanged; additions only. `paintVersion` consumers in this repo:
    only fake `toDataURL` (`helpers.mjs:382`), and all pre-existing tests stay green.
- `audit/test/air-canvas-host/m675-canvas-gaps.test.mjs` (5 tests):
  1. Shared-fake non-painting classification for all path/clip/transform ops, including
     `paintVersion` field inside fake `toDataURL`, and `stroke` still painting.
  2. Presence/defaults of new shared-fake members (`getTransform`, `getLineDash`, etc.).
  3. Stateful host transform-stack + shadow/composite/gradient/roundRect/ellipse save-restore
     round-trip (dirty bumps only on `fill`/`stroke`).
  4. 32-level deep `save`/`restore` nesting + unbalanced `restore` (host no-op, no throw, no bump).
  5. Perf guard: 2000 save/transform/roundRect/ellipse/fill/restore cycles < 3000ms (linear).

## Verification (real exit codes from worktree `audit/`)

- Baseline before edits: `node --test test/air-canvas-host/*.test.mjs` -> **217 pass / 0 fail,
  exit 0**. `node --test "test/air-canvas-host/**/*.test.mjs"` -> **217 pass / 0 fail, exit 0**.
- After edits: `node --test test/air-canvas-host/*.test.mjs` and
  `node --test "test/air-canvas-host/**/*.test.mjs"` -> **222 pass / 0 fail, exit 0** (217 + 5).
- Note on `node --test test/air-canvas-host/**` (mission text form): when `**` is expanded by
  bash `globstar` or passed unexpanded to Node's globber on Windows, it matches the directory
  `test/air-canvas-host` itself. Node executes explicit non-glob directory arguments as test
  files, which fails with `MODULE_NOT_FOUND ...\test\air-canvas-host` (218 pass / 1 fail,
  **exit 1**). All 218 real tests in that invocation pass; using `*.test.mjs` or quoted
  `"test/air-canvas-host/**/*.test.mjs"` gives exit 0 with zero source hacks.
- Mutation teeth:
  - Removing `clip`/`roundRect`/`scale` from fake `NON_PAINTING` turned new test 1 red
    (`MUT_HELPERS_EXIT=1`); `helpers.mjs` restored and `cmp` byte-identical.
  - Removing `transform`/`setTransform`/`resetTransform`/`roundRect` from
    `NON_PAINTING_CONTEXT_METHODS` in `canvas-backend.mjs` turned new test 3 red
    (`MUT_BACKEND_EXIT=1`); file restored and `cmp` byte-identical (`git diff src/` empty).

## Follow-ups (out of scope)

- F1 (platform/wx, `audit/src/platform/wx/wx-env.mjs`): add `roundRect`, `ellipse`,
  `createConicGradient` (and `transform`/`arcTo`/`bezierCurveTo`/`quadraticCurveTo`) plus a real
  `save`/`restore` state stack to `defaultCreateContext` (M657 F1 / M616 F1 still open).
