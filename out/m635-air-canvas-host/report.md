# M635: Air canvas host rendering API gaps (gradient/pattern, ImageData, shadow/filter, drawImage, transforms)

Scope read: `audit/src/air-canvas-host/{canvas-backend,texture-presenter,errors,index}.mjs`
(1028 + 2108 + 43 + 13 lines), tests in `audit/test/air-canvas-host/` (baseline
181 pass / 0 fail / exit 0, pure Node), prior reports `audit/out/m582-air-canvas-host-study/`,
`m601-air-canvas-host-study/`, `m616-air-canvas-host/`. No Chrome, no cargo, no npm install
(per mission constraints); all evidence below is pure-Node probes over recording fakes.

## Architecture (confirmed, no gap)

`wrap2dContext` (`canvas-backend.mjs:97-130`) is a forwarding Proxy over the real injected
host context: every property get/set and method call reaches the host verbatim
(`Reflect.apply` on the target, :112-118). The wrapper only (a) bumps the dirty version for
methods not in `NON_PAINTING_CONTEXT_METHODS` (:64-70) and (b) unwraps `args[0]` for
`SOURCE_FIRST_METHODS` = {drawImage, createPattern, putImageData} (:78, :114-116).
`texture-presenter.mjs` uploads the backing canvas to a WebGL2 texture via
`texStorage2D` + 7-arg source `texSubImage2D` (:504, :519, :581-589) with
`UNPACK_FLIP_Y_WEBGL=false`, `PREMULTIPLY_ALPHA=false`, `ALIGNMENT=1` (:456-462).

## Per-area findings

| Area | Verdict | Evidence |
|------|---------|----------|
| Gradient/pattern uploads | Clean | `createLinearGradient`/`Radial`/`Conic`/`createPattern` forward by identity (non-painting, :66); cross-context gradient assigned to `fillStyle` reaches the second host context unchanged; wrapped pattern source unwraps to raw (probe: arg0 identity). Pattern `setTransform` is called by game code on the returned host object — nothing for the proxy to intercept. |
| ImageData color space | Clean (passthrough) | `createImageData(w,h,{colorSpace})` and `getImageData(x,y,w,h,{colorSpace})` settings objects forward untouched (probe: settings arg received verbatim, non-painting). `putImageData` wrapped-ImageData unwrap + dirty-rect preservation is the M616 fix (:78), re-verified with the 7-arg dirty-rect form. Conversion between color spaces is the host context's job; the presenter uploads the canvas element itself, never raw ImageData, so no presenter-side color-space handling is needed. |
| Shadow/filter passthrough | Clean | `shadowBlur/shadowColor/shadowOffsetX/Y`, `filter`, `globalCompositeOperation`, `globalAlpha` writes forward to the raw context and do not dirty (M616 test :131-147, re-verified). Painting after setting them bumps once per paint call. |
| drawImage source rect forms | Clean | 3-arg, 5-arg (source rect) and 9-arg forms all forward with `args[0]` resolved (VElement -> host canvas, `{__raw}` -> raw object) and every numeric argument preserved (probe: 9-arg identity + `[1..8]` intact). |
| Transform stack | Clean | `save/restore/translate/rotate/scale/transform/setTransform/resetTransform` are non-painting (:67); `getTransform` is non-painting; sequence forwarding verified by probe. |
| Presenter upload format | Clean | `rgba8` default; `r8` uses R8+RED+ALIGNMENT=1 (:295-297). Built-in shader uniform `uPremultiply` at :1816 reads `premultiplyAlpha || formatName==='r8' ? 0 : 1`, which parses as `(premultiplyAlpha || isR8) ? 0 : 1` (`||` binds tighter than `?:`) — correct: caller-premultiplied uploads and r8 never double-premultiply. Existing tests lock all four combinations. |

## Confirmed gaps

| # | Gap | Evidence | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | `getContextAttributes` (and `isContextLost`) are missing from `NON_PAINTING_CONTEXT_METHODS` (`canvas-backend.mjs:64-70`), so these read-only queries bump the dirty version and force a needless presenter re-upload of an unchanged canvas. Same defect class M616 fixed for `createImageData`; two more read-only members of the current spec method list were never added. | probe: bump true for `getContextAttributes`; code read of :64-70 | low | yes — fixed |
| G2 | `WRAPPED_CONTEXTS` caches one wrapper per raw context module-wide (:80, :99), bound to the first backend's `onMutate`/`resolveDrawSource`. If two backends wrap the same raw context (shared host canvas adopted by both, or a host returning a singleton context), the second backend receives the first backend's wrapper: painting through it bumps only the first backend's record (probe: A bump true, B bump false, in both directions). The second backend's presenter then serves a stale texture until its own version moves by other means. | probe, code :99-118 | medium | yes — fixed (dirty dispatch only; see below) |

Not gaps: host contexts lacking newer methods (`roundRect`, `createConicGradient`)
surface a plain TypeError — synthesizing stubs belongs to the platform shim layer
(M616 G4, unchanged). `wrapContexts:false` raw passthrough remains a documented
opt-out (M582). Source *resolution* for a shared wrapper stays with the first
backend that wrapped the context (its `resolveDrawSource`); only dirty dispatch
is shared — a second backend sharing one raw context is already sharing the
pixels, so cross-backend source minting through the shared wrapper is out of
scope for this fix and recorded as F1.

## Fixes implemented (all in `canvas-backend.mjs`, additive)

- G1: `'getContextAttributes'` and `'isContextLost'` added to
  `NON_PAINTING_CONTEXT_METHODS`.
- G2: `WRAPPED_CONTEXTS` now stores `{ wrapped, owners: Set<onMutate> }`.
  Re-wrapping an already-wrapped raw context registers the caller's callback
  in the same set and returns the same wrapper; the bound method dispatcher
  fires every registered callback on a painting call. Single-backend behavior
  is byte-identical (one owner).

Not changed: `texture-presenter.mjs`, `errors.mjs`, `index.mjs`. No signature,
export, or semantics changes for existing callers.

## Verification

- New tests: `test/air-canvas-host/rendering-fidelity.test.mjs` (G1, G2,
  9-arg/3-arg drawImage forms, settings passthrough, transform stack,
  shadow/filter paint bump, linear perf guard over shared-context paints).
- Directed: `node --test test/air-canvas-host/*.test.mjs` from `audit/`
  (command + real exit code in the completion report).

## Follow-ups (out of scope, propose new missions)

- F1 (follow-up scope `audit/src/air-canvas-host/**`): share `resolveDrawSource`
  across backends wrapping one raw context, or document first-wrapper-wins for
  source resolution in the module header if the current behavior is accepted.
- F2 (platform/wx shim): `createConicGradient`/`ellipse`/`roundRect` stubs for
  `wx-env.mjs` default 2d context (M616 F1, still open).
- F3 (presenter, needs real-GL verification): confirm RED-format
  `texSubImage2D` with a DOM canvas source is accepted by real WebGL2
  implementations (mock accepts it; spec source-conversion tables should be
  checked on a real device before relying on `format:'r8'` with canvas sources).
