# M650 — Air composite followups: blend hooks, opacity isolation, backdrop chain, error-path cleanup

Scope (worktree wt-650 only): `audit/src/air-composite/**` (7 modules), `audit/test/air-composite/**`,
callers read-only (`air-assembly/assembly.mjs`, `air-runtime/render-plan.mjs`, `air-render/`), prior
M623/M638 reports. Baseline before changes: `node --test test/air-composite/*.test.mjs` = 158 pass /
0 fail, exit 0 (M638 count). Pure Node 20, no browser/cargo/npm install. Probes in `probe.mjs` (mock GL,
kept as evidence, not a test file). Evidence: 【代码实证】static/probe proof, 【未证实待验】needs real GL.

## Context from M638 (already fixed, verified in current code)

M638 fixed G1–G6 (`ceb6cc58`): unwind drains all groups, blend hook honoured under `blendMode:'none'`,
hook enum fallbacks incl. `CONSTANT_*`/`MIN`/`MAX`, `earlyRelease` forwarded by wrapper + pipeline,
`createProgram` cleanup on compile/link failure, `premultiplied:null` defaults to `true`. Left open:
F-A interior stencil clip-path, F-B shader programmable blending for CSS separable modes, F-C backdrop
invalidation cache + `clearIdle` policy, F-D blend-telemetry. M650 re-audits those four mission areas
in current code; items below marked FIXED are M650's own localized fixes (additive, defaults unchanged).

| # | Area | Finding (file:line) | Sev | Fixable | Outcome |
|---|------|---------------------|-----|---------------|---------|
| R1 | Group opacity isolation edge | `beginGroup` opacity: `opacity === undefined ? 1 : Number(opacity)` then clamp (`group-layer.mjs:733-737`). `opacity:null` -> `Number(null)=0` -> whole group silently skipped (`endGroup` skip path `:910-926`), unlike sibling `premultiplied:null` (fixed M638 G6 to default) and `classifyLayerBlendMode(null)` (default premult-over). Probe P1: entry.opacity=0, params.skipped=true 【代码实证】 | Medium (silent invisible group) | Yes | FIXED in M650: `null` means default 1, matching `undefined`; explicit `0`/`false` unchanged (`Boolean`/`Number` semantics preserved for non-null) |
| R2 | Blend hook wiring | `blendMode:'multiply'` + valid hook: `classify...({hasProgrammableHook:true})` returns `supported:true` but `mode:'unsupported'` (`group-layer.mjs:198-205`); `entry.blendMode`/`params.blendMode` stay `'unsupported'` while hook factors/equation DO reach GL (`:674-684`). Probe P2: draw factors `[1,0,1,0]`, eq SUBTRACT, but `params.blendMode='unsupported'` 【代码实证】. Renderer consumers keying on `blendMode` misread the group as unsupported | Low–Medium (misleading metadata) | Yes | FIXED in M650: when a hook rescues an otherwise-unsupported CSS mode, `blendMode` reports `'hook'` (`cssBlendMode` keeps the requested CSS name, `requestedBlendMode` unchanged). Supported modes keep their name (M638 test pins `none`+hook -> `'none'`). `classifyLayerBlendMode` untouched (pinned by clip-path-prototype test) |
| R3 | Blend hook wiring (by design) | CSS separable modes (multiply/screen/...) still cannot be expressed by fixed-function blending; hook supplies caller-chosen factors, not true CSS math. `beginGroup` without hook still throws structured `ERR_UNSUPPORTED_BLEND_MODE` (`group-layer.mjs:741-747`, test-pinned) 【代码实证】 | Info | No (M623 F-B) | NO CODE: needs composite-program contract decision (shader pass over group FBO). Follow-up scope below |
| R4 | Backdrop chain | Factory-level `earlyRelease` is NOT forwarded: `createCompositePipeline` forwards only `algorithm/levels/dpr/scale/blurScale/tintColor` (+ `fboPool/blur/viewport`) to the internal pass (`composite-pipeline.mjs:450-452`), while `BACKDROP_FORWARD_KEYS` (`:146-150`, per-call) does include `earlyRelease`. Probe P4: factory `earlyRelease:true` -> item `earlyRelease=false`; per-call -> `true` 【代码实证】 | Low (perf option dead at factory) | Yes | FIXED in M650: factory `earlyRelease` forwarded like the other backdrop passthroughs (still default false) |
| R5 | Backdrop chain | No backdrop-content invalidation cache: every composite re-snapshots + re-blurs (`backdrop-blur-pass.mjs` apply loop). Correct; static backdrops pay full cost per frame. M623 G6 / M638 F-C 【代码实证】【估算/推断】 | Low–Medium (perf) | No | NO CODE: cache keying on target content is a design change. Follow-up scope below |
| R6 | Resource cleanup on error paths | Verified sound, no code: `fbo-pool.createSlot` failure deletes fb/tex/rb and leaves counters at 0, retry works (probe P5); `beginGroup` rollback on acquire failure restores GL state, stack depth 0, inUse 0 (P6); hook validation order correct (invalid hook throws before unsupported-mode check, P7); `endGroup` release+restore on draw/renderer errors 【代码实证】 | — | — | NO CODE (already correct) |
| R7 | Layer lifecycle | `group-layer` has no `dispose()`: if the owner dies with open groups, FBOs stay acquired until pool dispose; `unwind()` exists but nothing forces it. `clearIdle()`/`resize()` (`fbo-pool.mjs:407-441`) still have no module caller (M638 F-C). `createLayerCompositor` options with no `dispose` symmetry vs pipeline/backdrop pass which both have `dispose()` 【代码实证】 | Low (leak on abandon) | Partial | NO CODE in M650 (API-surface decision: dispose-semantics vs unwind-semantics); documented as follow-up. Adding an optional `dispose()` that unwinds would be backward compatible but changes lifecycle contract — deferred to F-C scope |
| R8 | Group opacity isolation edge | `params` for opacity-0 groups (`group-layer.mjs:913-924`) lacks `blendHook`/`filter`/`radii`/`clipPath`/`stencil` fields that the drawn path exposes (`:610-642`); probe P8: `params.blendHook === undefined` 【代码实证】 | Low (shape inconsistency) | Yes | FIXED in M650: skipped-params gain the same passthrough fields (`blendHook` normalized or null, `filter`, `radii`, `clipPath`, `stencil`) so renderer/record consumers see one shape |
| R9 | Blend hook wiring | `normalizeBlendHook` resolves `CONSTANT_COLOR`/`MIN`/`MAX` etc. via fallbacks on enum-less contexts (probe P9); `equationSeparate` honoured at draw (P3). No `blendFuncSeparate`/`blendEquationSeparate` absence telemetry (M638 F-D): minimal mocks silently skip hook application 【代码实证】 | Info/Low | No | NO CODE: compat-preserving silence is deliberate; telemetry is an observability decision (F-D) |

## Fixes implemented (M650, additive/localized, defaults unchanged)

- `group-layer.mjs`: `opacity:null` defaults to 1 (symmetric with `premultiplied:null`); `blendMode` is
  `'hook'` only when a caller hook rescues an unsupported CSS mode (CSS name preserved in `cssBlendMode`); opacity-0
  skipped-params carry `blendHook/filter/radii/clipPath/stencil` like the drawn path.
- `composite-pipeline.mjs`: factory `earlyRelease` forwarded to the internal backdrop pass.

New tests: `audit/test/air-composite/m650-followups.test.mjs` (mock GL): null-opacity default over
plain + hooked groups; hooked `multiply` reports `blendMode:'hook'` with `cssBlendMode:'multiply'`
and hook factors on the draw; opacity-0 params shape parity; factory `earlyRelease` reaches the item
(`peakInUse` lower than default path). All red before fixes, green after. Real-GL pixel behavior of
hook blends remains 【未证实待验】.

## Proposed follow-up missions (not done here)

- F-A: interior stencil clip-path wiring (M623) — host-draw ownership contract, pool FBOs with
  stencil attachments audited.
- F-B: shader-based programmable blending for CSS separable modes (M623) — composite-program contract
  decision; `classify` flips only behind it (R3).
- F-C: backdrop invalidation cache (R5) + `clearIdle`/`resize` lifecycle policy + optional
  `createLayerCompositor.dispose()` unwind semantics (R7).
- F-D: blend-absence telemetry for contexts lacking `blendFuncSeparate` (R9).

## Verification

- `cd audit && node --test test/air-composite/*.test.mjs` — see tower report for the final count/exit.
- Only `audit/src/air-composite/**`, `audit/test/air-composite/**`, `audit/out/m650-air-composite/**`
  touched. `src/` keeps zero `node:` imports (hygiene test green), LF endings.
