# M638 — Air composite blend hook and layer-gap follow-up

Scope studied read-only (then fixed only where localized): `audit/src/air-composite/`
(7 modules), direct tests, callers in `audit/src/air-assembly/`, and prior studies
M585 (`audit/out/m585-air-composite-study/report.md`) and M623
(`audit/out/m623-air-composite/report.md`). Baseline before changes:
`node --test test/air-composite/*.test.mjs` = 152 pass / 0 fail, exit 0.
After fixes: 158 pass / 0 fail, exit 0 (152 pre-existing + 6 new; pure Node 20,
no browser/cargo/npm install). Evidence: 【代码实证】static/test proof,
【未证实待验】needs real GL.

## Confirmed gaps, disposition

| # | Area | Gap (pre-fix file:line) | Sev | Outcome |
|---|------|--------------------------|-----|---------|
| G1 | Resource cleanup on error paths | `group-layer.mjs` `unwind()` threw on the first `fboPool.release` failure (`:951-959` pre-fix), stranding every outer group on the stack and leaking their FBOs; the comment said "keep unwinding" but the code threw immediately | High (leak + stuck stack) | FIXED: unwind now drains the whole stack, records the first failure, restores the root saved state, then rethrows with `cause`. Success path unchanged (same return array) |
| G2 | Blend hook wiring (`beginGroup` opts.blend) | `drawCompositeQuad` disabled `BLEND` whenever `blendMode === 'none'` (`group-layer.mjs:653-657` pre-fix), silently ignoring a caller-supplied hook's factors/equation — the hook was accepted by `classifyLayerBlendMode`/`beginGroup` but never reached GL. Renderer-hook path (`renderer.compositeLayer`) already received `blendHook` in `params` | Medium (silent wrong blend) | FIXED: `none` disables blending only when no hook is present; with a hook, blending stays enabled and hook factors/equation apply. Renderer params now pinned by test |
| G3 | Blend hook enum resolution | `GL_FALLBACK` (`group-layer.mjs:3-39`) lacked `SRC_COLOR`, `ONE_MINUS_SRC_COLOR`, `DST_ALPHA`, `ONE_MINUS_DST_ALPHA`, `DST_COLOR`, `ONE_MINUS_DST_COLOR`, `SRC_ALPHA_SATURATE`, `CONSTANT_*`, `FUNC_SUBTRACT`, `FUNC_REVERSE_SUBTRACT`, `MIN`, `MAX`, so symbolic factors failed on contexts without those enum properties (mock included) even though they are standard WebGL2 constants | Medium (hook unusable for those factors) | FIXED: added the standard fallback values (additive constants only) |
| G4 | Backdrop-blur chain | `runBackdropPass({ earlyRelease })` (M623 F1) was unreachable through the wrappers: `backdrop-blur-pass.mjs` never forwarded it into `passOpts`, and `composite-pipeline.mjs` `BACKDROP_FORWARD_KEYS` omitted it. Multi-item chains themselves released fully (verified) | Low–Medium (perf option dead) | FIXED: `apply(..., { earlyRelease })` forwards per item; pipeline forwards the key. Default false = byte-identical behavior |
| G5 | Resource cleanup on error paths | `blur.mjs` `createProgram` deleted shaders only after a successful link; a fragment compile failure leaked the compiled vertex shader, and any compile/link failure leaked the partial program (`blur.mjs:731-751` pre-fix; `compileShader` deletes only its own shader on failure) | Low (GL object leak per failed program) | FIXED: try/catch deletes any created shaders and the partial program; success path identical (shaders deleted after link, refs nulled) |
| G6 | Group opacity isolation edge | `opts.premultiplied: null` was coerced by `Boolean(null)` to `false`, silently flipping interior accumulation to straight-alpha (`group-layer.mjs:745` pre-fix), unlike the sibling `opts.opacity` handling which treats null as default | Low (surprising semantics) | FIXED: null now means default `true`, matching `undefined`; explicit `false` unchanged |
| G7 | Layer ordering / stencil / blend modes | CSS separable blend modes honestly rejected (`group-layer.mjs` classify, structured `ERR_UNSUPPORTED_BLEND_MODE`); no stencil clip-path interior wiring (M623 F-A); no backdrop invalidation cache (M623 G6); `clearIdle()`/`resize()` have no module caller (pool lifecycle policy). `composite-pipeline` phase order is fixed `before-blur -> backdrop-blur -> after-blur -> present` with stable in-phase ordering | Info | NO CODE: documented limits needing contract decisions; follow-up scopes below |

Already sound (verified, no change): `endGroup` release+restore on draw/renderer
errors; `beginGroup` rollback (prefix validation, FBO acquire, `onBeginGroup`
throw) restores stack/FBO/GL state; every snapshot pair restores scissor box,
clear color, caps (incl. `CULL_FACE` in group-layer) and blend state; opacity 0
skips the draw without leaking; `runBackdropPass` releases all handles in
`finally` with correct counters; nested group transforms compose once per level.

## Fixes implemented (all additive/localized, defaults unchanged)

- `group-layer.mjs`: GL fallback constants for hook factors/equations; hook-aware
  `none` composite branch; `premultiplied: null` defaults to `true`;
  `unwind()` drains the full stack before rethrowing the first release failure.
- `blur.mjs`: `createProgram` cleans up shaders+program on any compile/link
  failure.
- `backdrop-blur-pass.mjs`: forwards `callOpts.earlyRelease` (boolean) into each
  item's `runBackdropPass` options.
- `composite-pipeline.mjs`: adds `earlyRelease` to `BACKDROP_FORWARD_KEYS`.

New tests: `audit/test/air-composite/blend-layer-gaps.test.mjs` (6 tests, mock GL):
unwind drain under injected release failure; hook honoured under `none` (direct
GL + renderer params); symbolic fallbacks on an enum-less context; null
premultiplied default; wrapper `earlyRelease` forwarding over a 2-item chain
(peak 2, balanced counters, zero pool leak); shader/program cleanup on fragment
compile failure. All 6 were red before the fixes and green after (mutation
teeth verified by construction: each asserts the exact pre-fix failure mode).
Real-GL pixel behavior of hook blends remains 【未证实待验】.

## Proposed follow-up missions (not done here)

- F-A: interior stencil clip-path wiring (M623) — host-draw ownership contract,
  pool FBOs with stencil attachments audited.
- F-B: shader-based programmable blending for CSS separable modes (M623) —
  requires a composite-program contract decision; classify flips only behind it.
- F-C: backdrop-content invalidation cache + `clearIdle` lifecycle policy hook.
- F-D: consider `blendFuncSeparate`/`blendEquationSeparate` absence telemetry —
  minimal mocks silently skip hook application; no change made (compat).

## Verification

- `cd audit && node --test test/air-composite/*.test.mjs` — 158 pass / 0 fail,
  exit 0. Only `audit/src/air-composite/**`, `audit/test/air-composite/**` and
  this report touched. No `node:` imports added to `src/` (hygiene test green).
