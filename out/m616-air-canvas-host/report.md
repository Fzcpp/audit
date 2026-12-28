# M616: Air canvas host 2D API completeness audit

Scope read: `audit/src/air-canvas-host/{canvas-backend,errors,index,textures}.mjs`
(`canvas-backend.mjs` 1025 lines pre-fix, `texture-presenter.mjs` 2108 lines),
all tests in `audit/test/air-canvas-host/` (baseline 172 pass / 0 fail / exit 0),
callers `audit/src/air-web-boot/boot.mjs:210,2709-2723` (backend creation) and
`audit/src/platform/wx/wx-env.mjs:796-838` (wx 2d shim shapes), plus
`audit/out/m601-air-canvas-host-study/report.md`.
Line refs are pre-fix `canvas-backend.mjs` unless named.

## Architecture (confirmed, no gap)

The backend is a thin dirty-tracking proxy, not a reimplementation:
`wrap2dContext` (`canvas-backend.mjs:92-127`) forwards every property get/set
and method call to the real injected host context (`Reflect.apply` on the
target). `measureText`, transforms, `createLinearGradient` /
`createRadialGradient` / `createConicGradient`, `clip`, `fillStyle` gradients
and patterns, shadow/composite/filter state are therefore as complete as the
host context itself; the wrapper only decides two things per call — whether
it bumps the dirty version (`NON_PAINTING_CONTEXT_METHODS`, :64-70) and
whether a canvas/image argument is unwrapped first (`SOURCE_FIRST_METHODS` /
`SOURCE_LAST_METHODS`, :72-73). Probes with a recording fake host confirmed:
property writes (`fillStyle`, `globalAlpha`, `shadowBlur/Color/OffsetX`,
`globalCompositeOperation`, `filter`, `lineWidth`, `direction`) forward
verbatim and do not bump dirty; the non-painting set does not bump;
`drawImage`/`createPattern` resolve a VElement source to its host canvas;
cross-context gradients forward by identity. Errors are structured
(`errors.mjs`, codes frozen).

## Confirmed gaps

| # | Gap | Evidence | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | `putImageData` unwraps the wrong argument. It is in `SOURCE_LAST_METHODS` (:73, applied :111-113), so only the last argument is unwrapped — but the `ImageData` is argument 0 (`putImageData(imagedata, dx, dy, dirtyX, dirtyY, dirtyW, dirtyH)`). A wx-style `{ __raw }` wrapped ImageData reached the real context still wrapped (probe A: arg0 is wrapper, not raw); strict hosts reject it. Correct per HTML spec the last args are dirty-rect numbers, so the last-arg unwrap was a no-op for plain calls, which is why it went unnoticed. | probe, code | medium | yes — fixed |
| G2 | `createImageData` missing from `NON_PAING_CONTEXT_METHODS` (:64-70): allocating an ImageData bumped the dirty version (probe C: spurious true), forcing a needless presenter re-upload of an unchanged canvas. Same class as `getImageData`, which is correctly listed. | probe, code | low | yes — fixed |
| G3 | Presenter dirty can miss a bare property-only change if a game mutates state and repaints with no painting call in between — spec-correct: nothing painted, nothing to upload. Not a gap. | probe B | info | no |
| G4 | Hosts whose 2d context lacks newer methods (e.g. `roundRect`, `createConicGradient` on old wx shim, `wx-env.mjs:796-838` has no conic/ellipse/roundRect): the wrapper returns `undefined` for the missing member and the game throws a plain TypeError, with no backend diagnostic. Faking/stubbing host capabilities belongs to the platform shim layer, not this proxy; synthesizing methods here would silently diverge pixels. | code, wx-env read | low | no (documented) |
| G5 | `wrapContexts:false` returns the raw context: no unwrapping and no dirty tracking at all (header caveat :41-42). Documented opt-out. | M582/M601 | info | no |

## Fixes implemented (all in `canvas-backend.mjs`, additive)

- G1: `putImageData` moved from `SOURCE_LAST_METHODS` to
  `SOURCE_FIRST_METHODS`; its first argument now goes through the same
  `resolveDrawSource` used by `drawImage`/`createPattern`. Plain `ImageData`
  objects pass through by identity (the resolver returns non-canvas-like
  objects unchanged, and a `{ __raw }` wrapper unwraps to the raw object);
  dirty-rect arguments are never touched. `SOURCE_LAST_METHODS` removed.
- G2: `'createImageData'` added to `NON_PAINTING_CONTEXT_METHODS`.

Not changed (documented above): presenter, errors, index, boot wiring.

## Verification

- New tests: `test/air-canvas-host/api-completeness.test.mjs` (9 tests):
  wrapped/plain `putImageData` arg identity + dirty-rect preservation,
  painting bump retained, `createImageData` non-bumping, the full
  non-painting set, painting ops, property forwarding (shadow/composite/
  filter), cross-context gradient/pattern resolution, 1200-iteration
  linear perf guard.
- Directed: `node --test test/air-canvas-host/*.test.mjs` from `audit/`:
  181 pass / 0 fail / exit 0 (172 pre-existing + 9 new).
- Mutation teeth: reverting G1 (putImageData back to last-arg) fails the
  wrapped-arg test; removing `createImageData` from the set fails the
  no-bump test.

## Follow-ups (out of scope, propose new missions)

- F1 (platform/wx shim): add `createConicGradient`, `ellipse`, `roundRect`,
  `resetTransform` no-op/gradient stubs to `wx-env.mjs` default 2d context so
  games probing `typeof ctx.roundRect` get a function under wx.
- F2 (boot): pass an opt-in `maxCanvasSize` derived from GL
  `MAX_TEXTURE_SIZE` when creating the backend in `boot.mjs` (M601 deferred).
