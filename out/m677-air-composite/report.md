# M677 — Air composite followups from M667 report

Scope (worktree `wt-677` only): `audit/src/air-composite/**`, `audit/test/air-composite/**`,
`audit/out/m677-air-composite/**`. Callers read-only (`air-runtime/runtime.mjs`,
`air-runtime/render-plan.mjs`, `air-assembly/assembly.mjs`). Prior reports read:
M585, M623, M638, M650, and M667 (`wt-667/audit/out/m667-air-composite/report.md`, commit `9800fbee`).
Pure Node only (no Chrome, cargo, or npm install). Baseline pre-fix: `node --test "test/air-composite/*.test.mjs"`
= **167/167 pass, exit 0**. Line numbers below are pre-fix unless marked post-fix.

## Confirmed gaps and dispositions

| # | Area | Gap (pre-fix `file:line`) | Sev | Fix in scope | Disposition |
|---|------|---------------------------|-----|--------------|-------------|
| G1 | FBO pool | `fbo-pool.mjs:191-193,206`: `gl.createFramebuffer()` returning `null` (WebGL context-loss spec return) was accepted; pool bound `null` (default framebuffer), ran `framebufferTexture2D` with no FBO bound (`INVALID_OPERATION` in mock), skipped nothing, and returned a pool handle whose `framebuffer` is `null` with `allocated=1`. `gl.createTexture()` returning `null` failed later via incompleteness rather than at creation. Probe confirmed `ACQUIRED { fb: null }`. | High (silent wrong-target rendering on context loss) | Yes | FIXED: fail closed immediately on falsy `framebuffer`/`texture` inside the existing `try`; catch deletes partials, restores bindings/viewport, leaves `allocated=0`, `inUse=0`, and keeps pool usable (post-fix `fbo-pool.mjs:192-195`). |
| G2 | FBO pool | `fbo-pool.mjs:213-228` (+ `:303-340`, `:498-502`): `acquire({ needDepth: true })` silently returned a slot with no depth/stencil attachment when `createRenderbuffer()` returned `null` (context loss) or `renderbufferStorage` was absent, yet reported `handle.depthStencil === true` and billed 8 B/px (`depthStencil` flag true, 0 renderbuffers attached). `beginGroup` defaults `needDepth` to true (`group-layer.mjs:785`), so context loss also silently stripped group depth buffers. | Medium (false depth attachment / clear-mask lie) | Yes | FIXED: when `withDepthStencil` is requested, require `createRenderbuffer`/`renderbufferStorage`/`framebufferRenderbuffer`, throw on falsy `renderbuffer`, and attach unconditionally inside `try` so partials roll back. `needDepth: false` path unchanged (post-fix `fbo-pool.mjs:215-234`). |
| G3 | Blend hook | `group-layer.mjs:275-287` + `:684-686`: `blend.equationSeparate: [undefined, 'FUNC_SUBTRACT']` passed `resolveBlendEquation` (which returns `null` for null/undefined); `drawCompositeQuad` only checked `equation !== null`, so it skipped `blendEquationSeparate` entirely and left caller's stale RGB equation on both RGB and alpha — silently dropping the requested alpha equation. Probe: `equationSeparate:['FUNC_ADD', null]` similarly dropped RGB equation. | Medium (silently wrong blend equation) | Yes | FIXED: `normalizeBlendHook` rejects null/undefined `equationSeparate` entries with `TypeError` before any FBO acquire; valid split pairs upload both equations (post-fix `group-layer.mjs:283-285`). |
| G4 | Backdrop tint / blur | `backdrop-blur-pass.mjs:990-992,1236-1238`: wrapper used `Array.from(tintColor).slice(0, 4)` instead of `normalizeTintColor`, so hex strings (`'#ff000080'`) became `['#','f','f','0']` -> `u_tintColor=[NaN,NaN,NaN,0]` and `{r,g,b,a}` became `[]` -> black opaque, silently corrupting composite tint. Also `blur.mjs:221-257` `normalizeTintColor` accepted invalid hex lengths (5/7 digits -> garbage bytes) and non-finite `Number(...)` edge, and `runBackdropPass` (`blur.mjs:1309`) passed unvalidated `Number(options.opacity)` (NaN/overflow) to `u_opacity`. | Medium (NaN uniforms / silent wrong tint) | Yes | FIXED: wrapper validates via `parseTintColor` -> `normalizeTintColor` (factory throws structured `INVALID_OPTIONS`; per-call honors `throwOnError:false` before any draw). `normalizeTintColor` hex regex restricted to 3/4/6/8 digits, non-hex strings throw, numeric RGB non-finite guarded. `runBackdropPass` validates `opacity` finite (throws `RangeError` before any FBO acquire) and clamps to `[0,1]`, default 1 unchanged (post-fix `blur.mjs:199-269,1006-1014`; `backdrop-blur-pass.mjs:431-444,993-995,1239-1241`). |
| G5 | Group layer cleanup / metadata | `group-layer.mjs:649-662,920-944`: opacity-0 skip branch built an ad-hoc `compositeParams` missing 17 keys of drawn params (`framebuffer`, `uvRect`, `localMatrix`, `quadMatrix`, `matrix3`, `layerWidth/Height`, `contentWidth/Height`, `layerSize`, `frameSize`, `rect`, `placementRect`, `viewport`, `drawViewport`, `layerViewport`) — M650 R8 only patched 5 passthrough fields. Direct-GL `drawCompositeQuad` also had a separate `entry.opacity <= 0` skip that omitted `params.skipped`, while `endGroup` never incremented `compositeDraws` and renderer `compositeLayer` was still invoked for opacity 0. Inconsistent params shape for record/metadata consumers. | Low–Medium (incomplete params shape / inconsistent counters) | Yes | FIXED: single `buildCompositeParams(entry)` for both paths; opacity-0 returns full params plus `skipped: true`, increments `skippedDraws` once, skips GL draw and renderer draw hooks (`compositeDraws` counts actual draws), and `onEndGroup` still fires. Drawn params unchanged (post-fix `group-layer.mjs:599-662,943`). |
| G6 | Group layer input edges | `group-layer.mjs:845-851` (M667 GAP-C remnant): `clearColor` was validated only after `fboPool.acquire` and only inside `opts.clear !== false`, and passed raw elements to `gl.clearColor` (numeric strings like `'0.5'` reached GL uncoerced; `clearColor:false` bypassed via OR-default). `group-layer.mjs:785`: `needDepth: null` coerced via `Boolean(null)` to `false`, unlike `opacity`/`premultiplied` null-default convention fixed in M638/M650. | Low | Yes | FIXED: `clearColor` validated and numeric-coerced before `snapshotState`/`acquire` (`undefined`/`null` default transparent, `clear:false` still ignores valid value, invalid always fails closed with zero FBO acquires). `needDepth: null` defaults to `true` like `undefined` (post-fix `group-layer.mjs:782-796,813`). |
| G7 | Backdrop blur radii (M667 GAP-F follow-up) | `backdrop-blur-pass.mjs:385-396` + `blur.mjs:206-209`: `parseRadii` len-1/2/3 used `Number(v) OR 0 coercion`, silently turning `[NaN,5]` into `[0,5,0,5]` while len-4 and scalar threw `INVALID_ITEM`. Separately `normalizeRadii` in `blur.mjs` ignored CSS 2-value `[a,b]` and 3-value `[a,b,c]` arrays (returned `[0,0,0,0]` or wrong fallback), affecting `backdropFilterPassPlan` and `group-layer` `radii`/`clipPath.radii`. | Low (inconsistent validation; CSS shorthand gap) | Yes | FIXED (resolves M667 follow-up #1): `parseRadii` validates every element of len 1..4 finite -> `INVALID_ITEM`, then delegates CSS 1/2/3/4 expansion to `normalizeRadii` (scaling preserved). `normalizeRadii` expands CSS 1/2/3/4 arrays (`[a]` -> `[a,a,a,a]`, `[a,b]` -> `[a,b,a,b]`, `[a,b,c]` -> `[a,b,c,b]`); numeric len-4 and 0-coercion for non-finite entries preserved (post-fix `backdrop-blur-pass.mjs:367-392`; `blur.mjs:199-228`). |

## Investigated — no code change (documented decisions / out-of-scope designs)

- **CSS separable/non-separable blend modes (multiply, screen, ...)** (`group-layer.mjs:202-217`):
  honestly reported unsupported without a hook; WebGL2 fixed-function blending cannot express them.
  Needs shader-based programmable compositing (M623 F-B) — a composite-program contract change, NO.
- **Interior stencil clip-path wiring** (`group-layer.mjs:668` disables `STENCIL_TEST` in composite):
  needs host interior-draw stencil ownership contract and pool stencil-attachment policy (M623 F-A) — NO.
- **Backdrop-content invalidation cache + `clearIdle` lifecycle hook + `createLayerCompositor.dispose()`**
  (M650 R5/R7/F-C): lifecycle/cache-key design decisions, not localized bug fixes — NO.
- **Unbounded Kawase `levels`** (`blur.mjs:107-170`): intentional, pinned by
  `clip-path-prototype.test.mjs:181` anti-quadratic test (`levels: 600`, `peakInUse===2` with `earlyRelease`).
  Kept unchanged — NO.
- **Unbounded `levels` / negative-offset viewport origin clamping**: `computeRegionFromItem` intersects
  `region` with `[0, 0, vpW, vpH]` even when a non-zero `viewport.x/y` is supplied
  (`backdrop-blur-pass.mjs:803`). Changing origin semantics would alter `targetViewport`/window-page
  mapping contracts (`blur.mjs:1111-1116`) — recorded as follow-up, not touched here.
- **Disposed backdrop pass with `throwOnError:false`** (`backdrop-blur-pass.mjs:1075`): fail-closed
  disposal pinned by M667 GAP-E test — unchanged.
- **`group-layer` numeric `blendMode` 0 maps to `straight-alpha`** (`group-layer.mjs:173-180`): pinned
  legacy enum convention, not touched.

## Verification (pure Node, worktree `audit/`)

- New tests: `test/air-composite/m677-followups.test.mjs` — **7 tests**, all **7 red before fixes** and
  green after. Targeted mutation reverts of each fix group (10 mutations: fbo create-null, fbo rb null,
  equationSeparate nulls, needDepth null, clearColor TypeError-vs-RangeError, opacity-0 skip/counters,
  tint hex throw, wrapper tint parse, radii 2-value expansion, parseRadii short finite check) each turn
  the new suite red (exit 1); sources restored byte-identically.
- Directed suite: `node --test test/air-composite/*.test.mjs` and `node --test "test/air-composite/*.test.mjs"`
  both **174/174 pass, exit 0** (167 pre-existing + 7 new).
- External caller regression check: `node --test test/air-assembly/*.test.mjs` **243/243 pass, exit 0**.
- Anti-quadratic / perf: no loops added over items or passes; `parseRadii` checks ≤4 elements; `unwind`/
  `createSlot` complexity unchanged; pool reuse after failure verified.
- Hygiene: zero `node:` imports added to `src/`, zero DOM globals/eval, LF endings, header comment for
  `backdrop-blur-pass` `tintColor` updated; signatures backward compatible.
- Real WebGL2 pixel behavior of tint/hook/radii changes remains【未证实待验】 (no browser launched per mission rules).

## Follow-up scopes (not in M677)

1. Non-zero viewport origin (`viewport.x/y`) handling in `computeRegionFromItem` clamping.
2. M650 F-A/F-B/F-C design missions (interior stencil contract, shader CSS blend modes, cache/lifecycle policy).
