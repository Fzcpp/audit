# M623 — Air composite clip-path stencil / ping-pong / blending prototype

Scope studied read-only: `audit/src/air-composite/` (7 modules) + direct tests,
plus the M585 study (`audit/out/m585-air-composite-study/report.md`, F1–F4).
Baseline before changes: `node --test test/air-composite/*.test.mjs` =
146 pass / 0 fail, exit 0 (Node v24.15.0 shell). Evidence labels:
【代码实证】static line-level proof,【估算/推断】reasoned impact,
【未证实待验】needs a real GL/browser run (not done here; pure Node only).

## Confirmed gaps (all verified in current code, not just inherited text)

| # | M585 ref | Gap (file:line) | Sev | Fixable in scope |
|---|----------|-----------------|-----|------------------|
| G1 | F2/G4 | `GROUP_LAYER_FRAGMENT` (`blur.mjs:638-651`) has no rounded-rect SDF and no `u_radius`; `entry.radii` is carried (`group-layer.mjs:696`) and exposed in `params` (`:538`) but never uploaded, so per-group rounded clipping is silently absent for the default program【代码实证】. The backdrop composite already implements the exact SDF (`blur.mjs:583-612`) with `normalizeRadii` clamping to half the smaller dimension (`:199-219`). | Medium (missing feature) | Yes — additive shader + uniform |
| G2 | F2/G4 (stencil half) | No stencil clip-path: `drawCompositeQuad` disables `STENCIL_TEST` unconditionally (`group-layer.mjs:564`), `beginGroup` disables it before clear (`:710`). True stencil needs the host to rasterize interior draws into the layer FBO under stencil state the compositor must not trample — an ownership contract, not a local patch【代码实证】 | Medium | No — document via `params.clipPath` + `opts.clipPath`/`opts.stencil*` passthrough seam; interior-stencil wiring is a follow-up mission |
| G3 | F1/G1 | `runBackdropPass` acquires snapshot + one handle per pass into `acquiredHandles` and releases all only in `finally` (`blur.mjs:1000-1008`, `1167-1205`, `1271-1280`). Levels=2 default: 6 concurrent handles (1 snapshot + 5 chain)【代码实证】. Ping-pong only needs prev+next live. `result.passes[].target` and `result.snapshot.texture` publicly alias the handles【代码实证】. | Medium (peak footprint) | Yes, opt-in: `earlyRelease:true` releases the previous handle after each pass consumes it; default keeps the full set valid until return (byte-identical). Peak 6 → 2 measured by mock-GL test【代码实证】 |
| G4 | G3 | CSS separable/non-separable blends honestly rejected (`group-layer.mjs:124-197`, throw at `:623-630`) — fixed-function WebGL2 cannot express them【代码实证】. Programmable blending requires a fullscreen shader pass over the group FBO (new program + dual-FBO readback), which changes composite semantics for `straight-alpha`/`premult-over` too. | Info (documented limit) | Partial: `opts.blend` hook ({factors, equation}) lets callers supply fixed-function-compatible custom factors today; shader-based modes stay a follow-up needing a composite-program contract decision |
| G5 | F3 (M585 remnant) | `COLOR_CLEAR_VALUE` is now restored by `blur.mjs` and `group-layer.mjs` snapshots, but `backdrop-blur-pass.mjs:187-241` and `composite-pipeline.mjs:174-228` snapshots never capture it; `runBackdropPass` sets clearColor to transparent (`blur.mjs:1117`), so the host clear color leaks through those two wrappers【代码实证】. | Low–Medium (host-visible leak) | Yes — mirror the existing snapshot pattern (additive) |
| G6 | G2/F4 | No backdrop-content invalidation cache: every composite re-snapshots and re-blurs (`backdrop-blur-pass.mjs:1223-1318` region). Correct but static backdrops pay full cost per frame【代码实证】【估算/推断】 | Low–Medium (perf) | No — cache keyed on target content is a design change; left as follow-up |
| G7 | G7/F4 | `clearIdle()`/`resize()` (`fbo-pool.mjs:434-441`) have no module caller; idle slots reclaimed only on `dispose()` (`:443-455`)【代码实证】 | Low | No — lifecycle policy decision; left as follow-up |

## Prototype implemented (in scope, additive, defaults unchanged)

- F2 rounded coverage: `GROUP_LAYER_FRAGMENT` gains `u_radius` (vec4) + `u_layerSizePx`
  uniforms and the same roundedBoxSdf/cornerRadiusFor logic as
  `BACKDROP_COMPOSITE_FRAGMENT`; `drawCompositeQuad` uploads normalized radii
  clamped to half the content size via existing `normalizeRadii` (imported from
  `blur.mjs`). Zero radii → coverage factor exactly 1.0, output unchanged.
  Custom caller programs without `u_radius` are unaffected (location lookup
  returns null, skipped). `params` gains `radii` (already present), `clipPath`
  (normalized record or null), and `stencil` (opts passthrough or null) so a
  future interior-stencil wiring has one documented seam.
- F1 ping-pong: `runBackdropPass({ earlyRelease })` (default false). When true,
  after each pass consumes `working`, the previously consumed pool handle is
  released immediately; only prev/next stay live (snapshot is the first
  `working` buffer, so peak is 2 at levels=2). `result.acquired`/
  `result.released`/`result.peakInUse` report the truth; default path identical.
- F3 clear color: `COLOR_CLEAR_VALUE` captured/restored in
  `backdrop-blur-pass.mjs` and `composite-pipeline.mjs` snapshots, mirroring
  `blur.mjs:824-827`/`876-878`. No-op when getParameter is unavailable.
- G4 hook seam: `beginGroup({ blend: { factors:[sRGB,dRGB,sA,dA], equation } })`
  accepts caller-supplied fixed-function blend factors (numeric enums or
  symbolic names resolved against the GL context), validated before any FBO
  acquire; unsupported CSS modes still throw the same structured error unless
  a valid hook supplies a fixed-function plan. `classifyLayerBlendMode` gains
  an additive optional `hasProgrammableHook` flag input.

New tests: `audit/test/air-composite/clip-path-prototype.test.mjs` (mock GL).
Real-GL pixel behavior of the new SDF branch remains【未证实待验】.

## Proposed follow-up missions (not done here)

- F-A (G2): interior stencil wiring — compositor enables `STENCIL_TEST` inside
  the group FBO when `opts.clipPath` is set, host draws with stencil ops,
  composite tests `NOTEQUAL 0`; needs host-draw ownership contract + pool FBOs
  with stencil attachments audited (`fbo-pool` needDepth path).
- F-B (G4): shader-based programmable blending — dedicated composite program
  sampled over the group FBO for multiply/screen/overlay; classify flips to
  supported only behind that program.
- F-C (G6/G7): backdrop invalidation cache + `clearIdle` policy hook.
