# M706 — Air composite remaining gaps from M693

Scope (worktree `wt-706` only): `audit/src/air-composite/**`, `audit/test/air-composite/**`,
`audit/out/m706-air-composite/**`. Prior reports read: M693 (`audit/out/m693-air-composite/report.md`,
commit `9a771e2f`; fixes `9a771e2f`), M677 (`audit/out/m677-air-composite/report.md`, commit
`5b0fa6ef`; fixes `ec91b6cc`). Callers read-only (`grep` over `src/` callers of air-composite:
`air-assembly/assembly.mjs` imports `createCompositePipeline` only). Pure Node only (no Chrome,
cargo, npm install). Baseline pre-fix: `node --test "test/air-composite/*.test.mjs"` = **179/179
pass, exit 0** (same as M693). Line numbers below are post-fix unless marked pre-fix. Every gap
was reproduced with the mock GL (`test/air-composite/helpers.mjs`) before editing.

## Confirmed gaps and dispositions

| # | Area | Gap (pre-fix location) | Sev | Fix in scope | Disposition |
|---|------|------------------------|-----|--------------|-------------|
| G1 | Blend state restore (M693 G1 follow-up) | M693 added `blendFunc`/`blendEquation` apply fallbacks (`group-layer.mjs:337-353`), but all four snapshot/restore helpers still restored blend state only when `blendFuncSeparate`/`blendEquationSeparate` exist (`group-layer.mjs:447-452`, `blur.mjs:934-939`, `backdrop-blur-pass.mjs:282-294`, `composite-pipeline.mjs:264-276` pre-fix). Probe: with `blendFuncSeparate` removed and caller blend `[9,9,9,9]`, `beginGroup`/`endGroup` left `[1,771,1,771]`; with `blendEquationSeparate` removed and caller `FUNC_SUBTRACT`, `endGroup` left `FUNC_ADD`. A pipeline layer writing `gl.blendFunc` on a partial context leaked `[770,771,770,771]` after success/failure. | Medium (caller blend state leaked) | Yes | FIXED: every restore path falls back to `gl.blendFunc(rgbSrc, rgbDst)` / `gl.blendEquation(rgbEq)` when the Separate entry point is missing, mirroring the apply fallback (RGB channel only when alpha differs). Post-fix: `group-layer.mjs:447-466`, `blur.mjs:944-963`, `backdrop-blur-pass.mjs:282-300`, `composite-pipeline.mjs:265-284`. Full-GL behaviour unchanged. Round 2 (apply half, rev2-m706-r1 P2): `runBackdropPass` composite also failed to establish blend equation/factors (`blur.mjs` composite setup pre-fix) — it inherited a caller `FUNC_SUBTRACT` equation on full GL and caller factors on partial contexts; now forces `FUNC_ADD` via `blendEquationSeparate` with `blendEquation` fallback and premult-over factors via `blendFuncSeparate` with `blendFunc` fallback before the composite draw. |
| G2 | Object rect bounds | `group-layer.mjs:560-561` used `bounds.x !== undefined ? bounds.x : bounds.left || 0` (and top): `{left: NaN, top: NaN, width: 10, height: 10}` silently became `x=0,y=0` and acquired an FBO (`rect {0,0,10,10}` probe) instead of failing finite validation. `blur.mjs:190-191` `normalizeRect` had the same `rect.left || 0` / `rect.top || 0` coercion, so `backdropFilterPassPlan({rect:{left:NaN,...}})` silently placed the backdrop at the origin. | Low–Medium (silent layout shift) | Yes | FIXED: undefined-aware fallbacks (`bounds.left !== undefined ? bounds.left : 0`, same for top; `normalizeRect` likewise) so NaN reaches the existing finite checks. Post-fix `group-layer.mjs:573-574` (throws `RangeError` before acquire), `blur.mjs:190-191` (`normalizeRect` returns NaN like `{x:NaN}`; `backdropFilterPassPlan` throws `RangeError`). `undefined` left/top still defaults to 0. |
| G3 | Filters hue-rotate parsing | `filters.mjs` `parseAngleDegrees` string branch (pre-fix `:747-754`) converted `Number(m[1])` without a finite check; `filterMatrixFor('hue-rotate', '1e309deg')` returned an all-NaN matrix, and `parseCssFilter('hue-rotate(1e309deg)')` recorded `hueRotateDeg=Infinity` in `functions` with `supported:true`/`unsupported:[]` (numeric amount tokens already rejected overflow). | Medium (NaN transform / false-valid CSS input) | Yes | FIXED: string angle path rejects non-finite values with `RangeError` (`filters.mjs:759`), matching the numeric branch (`:752`). `parseCssFilter` now records `hue-rotate` unsupported + warning; `buildFilterState` keeps other functions (`brightness`) while reporting unsupported. Valid `1e2deg` / `0.5turn` unchanged. |
| G4 | Backdrop blur executor contract | `backdrop-blur-pass.mjs:1313-1315` pre-fix `invokeBlur` accepted a Promise/thenable result: probe `blur: async () => ({passCount:1})` returned `ok:true, appliedCount:1`, GL state restored before the async work, and a rejecting thenable escaped as an unhandled rejection. Pipeline layers already failed closed on thenables (`composite-pipeline.mjs:634-649`). | Medium (false applied count / unhandled rejection) | Yes | FIXED: thenable blur results are observed (`Promise.resolve(...).catch(() => {})` best-effort) and rejected as structured `PASS_FAILED` ("must be synchronous") before counting applied (`backdrop-blur-pass.mjs:1339-1355`). Sync/`null`/`false` semantics unchanged (`false` still PASS_FAILED, `null` tolerated). |
| G5 | Backdrop targetViewport forwarding | `backdrop-blur-pass.mjs:1304-1305` pre-fix passed `Array.from(tv).slice(0, 4)` to the blur executor for any truthy `targetViewport`. For the documented object form `{x,y,width,height}`, `Array.from` yields `[]`; `blur.mjs` then ignored it and fell back to `[0,0,viewportWidth,viewportHeight]`. Probe: `targetViewport:{x:5,y:6,width:200,height:150}` produced `compositeViewport [10,90,50,50]` instead of `[15,96,50,50]`. | Medium (composite drawn at wrong target offset) | Yes | FIXED: forward the already-resolved `vpInfo.viewport.slice()` when a target framebuffer is used (`backdrop-blur-pass.mjs:1329`); array, typed-array and object forms now share the same normalized `[x,y,w,h]`. Probe/test now yields `compositeViewport [15,96,50,50]` and matching draw viewport. |
| G6 | Backdrop source bounds forwarding | `blur.mjs` `runBackdropPass` accepts `sourceBounds`/`sourceWidth`/`sourceHeight` (`:1144-1153`), but `createBackdropBlurPass.apply` never copied them into `passOpts` (pre-fix `:1276-1308`) and `composite(ctx)` / `composite-pipeline.mjs` dropped them (`BACKDROP_FORWARD_KEYS` pre-fix `:146-150`, `runBackdrop` rawCtx copy pre-fix `:666-669`). Probe: custom blur executor saw all three `undefined` via pass, `composite()` and pipeline. | Low–Medium (pre-captured source clipping options unreachable through wrappers) | Yes | FIXED: `apply` forwards from `callOpts` else plan input (`backdrop-blur-pass.mjs:1321-1326`), `composite(ctx)` merges ctx fields (`:1418-1420`), pipeline adds the keys to `BACKDROP_FORWARD_KEYS` (`composite-pipeline.mjs:150`) and copies rawCtx fields into `backdropCtx` (`:676-678`). Default `runBackdropPass` validation/behaviour unchanged. |
| G7 | FBO `withTarget` viewport | `fbo-pool.mjs:381-392` pre-fix passed raw viewport values to `gl.viewport`: negative width/height emitted a GL `INVALID_VALUE` (mock error probe), non-finite/string values reached GL uncoerced, arrays without 4 entries were silently ignored. | Low–Medium (invalid GL call / unvalidated state) | Yes | FIXED: `withTarget` coerces numbers and validates finite `x/y`, non-negative `width/height`, array length >= 4, array/typed-array/object forms before any `bindFramebuffer` (`fbo-pool.mjs:383-410`); invalid input throws `RangeError`/`TypeError` with zero GL errors and untouched bindings. Default/no-viewport and object partial fields preserved. |
| G8 | FBO disposed lifecycle wording (M693 follow-up #2) | After `dispose()`, handles are forgotten (`destroySlot` deletes them), so `release(handle)` / `withTarget(handle, fn)` reported `unknown or foreign FBO handle` although the real cause is the disposed pool (`fbo-pool.mjs:349-373` pre-fix). | Low (misleading lifecycle error) | Yes | FIXED: after argument type checks, `release` (`fbo-pool.mjs:353`) and `withTarget` (`:372`) throw `fboPool.<m>: pool has been disposed` when the pool is disposed; live pools keep the foreign-handle wording. |
| G9 | Direct blur helpers algorithm validation | `backdropFilterPassPlan` (`blur.mjs:343` pre-fix) and `runBackdropPass` (`:992` pre-fix) mapped any non-`'gaussian'` algorithm to `'kawase'`, silently running the wrong chain for typos, while `createBackdropBlurPass` rejects `INVALID_ALGORITHM` and `computeRegionFromItem` throws. Probe: `runBackdropPass({algorithm:'bogus-algo'})` ran the Kawase chain. | Low (silent wrong blur chain) | Yes | FIXED: shared `resolvePlanAlgorithm` (`blur.mjs:281-287`) accepts `kawase`/`dual-kawase`/`dualkawase`/`gaussian` (case-insensitive, trimmed), empty/undefined defaults to kawase, and throws `RangeError` otherwise; wired at `backdropFilterPassPlan` (`:353`) and `runBackdropPass` (`:1014`) before any GL work. |
| G10 | Backdrop region helper viewport dims | `computeBackdropBlurRegion` (`backdrop-blur-pass.mjs:851-852` pre-fix) coerced `viewportWidth`/`viewportHeight` with `Number(...)` and only clamped when `> 0`; NaN/negative/non-numeric silently disabled clamping (probe: region unclamped, no error), unlike `resolveTargetViewport`'s `INVALID_VIEWPORT`. | Low (silent missing clipping) | Yes | FIXED: `parseViewportDimension` (`backdrop-blur-pass.mjs:856-871`) rejects non-finite/negative dims with structured `BackdropBlurPassError` `INVALID_VIEWPORT`; omitted/null stay 0, zero dims keep no-clamp semantics, numeric strings coerce. |
| G11 | Filter descriptor / options edges | `buildFilterMatrix` step-descriptor branch (`filters.mjs:346-361` pre-fix) validated only matrix length: `alpha: NaN/'opaque'` returned a descriptor with NaN alpha (while matrix-object path rejects via `descriptorFromMatrix`), and non-finite matrix/offset entries flowed into `composed`. `buildFilterState('brightness(2)', null)` threw raw `TypeError` on `options.opacity` while other options-readers tolerate null. | Low (inconsistent input validation) | Yes | FIXED: step-descriptor path validates each matrix entry finite, offsets via existing `normalizeFilterOffset` (finite, 3 entries), and `alpha` finite (`filters.mjs:348-372`); valid descriptor round-trip still works. `buildFilterState` normalizes non-object options to `{}` (`:189-190`, uses `opts` at `:197`, `:223`). |
| G12 | Pipeline layer `phase: null` | `normalizeLayerEntry` (`composite-pipeline.mjs:323` pre-fix) defaulted `phase` only on `undefined`; `phase: null` threw `INVALID_LAYER` even though nullable `name`/`order`/`opacity`/`needDepth` default by convention (`name: null`, `order: null` already default). | Low (nullable-field inconsistency) | Yes | FIXED: `phase: null` now defaults to `'after-blur'` (`composite-pipeline.mjs:329`); unknown strings (`'sideways'`, `'backdrop-blur'`) still throw `INVALID_LAYER`. |

## Investigated — no code change (documented decisions / out-of-scope designs)

- **M693 follow-up #1 straight-alpha `premultiplied:false` + `opacity < 1` double-scale**:
  fragment contract change in `blur.mjs` `GROUP_LAYER_FRAGMENT` + uniform routing; untouched.
- **M693 follow-up #3 opacity-0 backdrop items still run the full blur chain**: output is
  correct (`k<=0` discard); skipping early would alter `appliedCount`/`skippedCount`
  accounting — perf-only follow-up, untouched.
- **M693 follow-up #4 / M650 F-A/F-B/F-C** (interior stencil ownership, shader CSS blend
  modes, backdrop cache/lifecycle policy): design missions, untouched.
- **M677 follow-up #1 / M693 note non-zero viewport origin in `computeRegionFromItem`**:
  kept as page-frame clamping semantics per M693 investigation; not changed.
- **`normalizeTintColor` non-finite alpha defaults to 1**, **`applyFilterMatrix` non-finite
  rgb propagates NaN**: existing permissive input contracts not covered by M677/M693;
  left as-is (no silent wrong tint introduced; callers own numeric inputs).
- **Factory option guards** (`createFboPool(null)` / `createLayerCompositor(null)` still
  raw-destructure TypeErrors): no caller passes null and structured factory errors were not
  the gap family here; left unchanged to keep diff localized.
- **`buildSeparableKernel(-3)` -> `[1]`**, **`unbounded Kawase levels`**: pinned by existing
  `blur.test.mjs:191-199` and anti-quadratic tests — unchanged.

## Verification (pure Node, worktree `audit/`)

- New tests: `test/air-composite/m706-gaps.test.mjs` — **15 tests** (G1 blend restore in
  group layer + pipeline layer/custom blur; G1 apply half in `runBackdropPass` composite:
  FUNC_ADD equation establishment + `blendFunc`/`blendEquation` fallbacks, round 2;
  G2 NaN left/top; G3 hue-rotate overflow;
  G4 thenable blur executor incl. rejection observation; G5 object/array targetViewport
  composite placement; G6 source bounds forwarding through apply/composite/pipeline;
  G7 withTarget viewport validation/coercion; G8 disposed release/withTarget wording;
  G9 invalid algorithm rejection; G10 region viewport dims; G11 descriptor alpha/matrix/offset
  + null options; G12 pipeline phase null).
- Directed suite: `node --test "test/air-composite/*.test.mjs"` = **194/194 pass, exit 0**
  (179 pre-existing + 15 new).
- External caller regression: `node --test "test/air-assembly/*.test.mjs"` = **243/243 pass,
  exit 0**; `node --test "test/air-runtime/*.test.mjs"` = **301/301 pass, exit 0**.
- Mutation checks (each reverted edit turns `m706-gaps` red, exit 1; sources restored
  byte-identically, `git diff --check` clean): 14 mutations — group-layer blend restore
  fallback, group-layer left/top NaN (both axes), normalizeRect left NaN, hue-rotate finite
  check, thenable fail-closed, targetViewport normalization, apply source forwarding,
  region viewport dim guard, withTarget viewport validation, disposed release wording,
  algorithm rejection, descriptor alpha finite check, buildFilterState null options,
  pipeline phase-null default. All 14 red.
- Hygiene: zero `node:` imports added to `src/air-composite/` (hygiene test passes), LF
  endings preserved, no new loops over items/passes (O(1) validation/forwarding additions),
  signatures backward compatible (stricter validation + additive forwarding only).
- Real WebGL2 pixel behaviour of the restored blend/targetViewport/sourceBounds paths
  remains【未证实待验】 (no browser launched per mission rules; mock-GL draw records only).

## Follow-up scopes (not in M706)

1. `premultiplied:false` + `opacity < 1` fragment contract (M693 follow-up #1).
2. Opacity-0 backdrop items early skip without changing result accounting (M693 follow-up #3).
3. M650 F-A/F-B/F-C design missions (interior stencil contract, shader CSS blend modes,
   backdrop cache/lifecycle policy).
4. `normalizeTintColor` alpha / `applyFilterMatrix` rgb non-finite input strictness if a
   caller-facing validation milestone is scheduled.
