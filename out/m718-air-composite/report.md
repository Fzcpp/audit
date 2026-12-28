# M718 — Air composite remaining follow-ups from M706

Scope (worktree `wt-718` only): `audit/src/air-composite/**`, `audit/test/air-composite/**`,
`audit/out/m718-air-composite/**`. Prior reports read: M706 (`audit/out/m706-air-composite/report.md`,
fixes `9a771e2f`-lineage; directed suite 194/194 at entry), M693
(`audit/out/m693-air-composite/report.md`). Caller read-only: `src/air-assembly/assembly.mjs`
imports `createCompositePipeline` only. Pure Node only (no Chrome, cargo, npm install). Baseline
pre-fix: `node --test "test/air-composite/*.test.mjs"` = **194/194 pass, exit 0**. Every gap below
was reproduced with the mock GL (`test/air-composite/helpers.mjs`) before editing; line numbers are
post-fix unless marked pre-fix. Fixes committed as `47463614`
(`fix(air-composite): fail closed on non-finite radii/tint/origins and filter steps (Refs: M718)`).

## Confirmed gaps and dispositions

| # | Area | Gap (pre-fix location) | Sev | Fix in scope | Disposition |
|---|------|------------------------|-----|--------------|-------------|
| G1 | Blur/group-layer radii | `normalizeRadii` (`blur.mjs:201` pre-fix) coerced every corner with `Number(v) \|\| 0`, so `normalizeRadii(NaN/Infinity, …)` and `beginGroup({radii: NaN})` / `clipPath:{radii:NaN}` silently produced square corners `[0,0,0,0]` instead of failing. The backdrop pass's own `parseRadii` was already strict, so the same typo behaved differently per entry point. | Low–Medium (silent wrong mask) | Yes | FIXED: shared `norm` now throws `RangeError` on present non-finite values (`blur.mjs:201-206`); `undefined`/`null` corners still default to 0 and finite negatives still clamp to 0. `beginGroup` radii/clipPath radii inherit the strictness (rejected before any FBO is held). |
| G2 | Blur tint alpha (M706 follow-up #4) | `normalizeTintColor` (`blur.mjs:242-248` pre-fix) defaulted a **present** non-finite alpha to 1 (`Number.isFinite(a) ? a : 1`) while non-finite RGB channels became 0: probe `[255,0,0,NaN] → [1,0,0,1]` rendered a fully opaque tint from garbage input. M706 left this as a permissive-contract follow-up. | Low–Medium (silent opaque tint) | Yes | FIXED: present non-finite alpha throws `RangeError` (`blur.mjs:242-250`); a missing/`null` alpha still defaults to 1, hex alpha unchanged. RGB non-finite→0 behaviour is unchanged (documented below). |
| G3 | Backdrop origins | `targetOriginX/Y` were forwarded with a bare `Number(...)` (`backdrop-blur-pass.mjs:1331-1332` pre-fix) and consumed uncoerced in `runBackdropPass` (`blur.mjs:1317-1318` pre-fix): `targetOriginX: NaN` produced `compositeViewport [NaN,240,50,50]` and an INVALID_VALUE viewport at GL while `apply` still reported `ok:true`. The ctx-level forwarding was also missing: `composite()` and pipeline rawCtx dropped the origins (only callOpts worked). | Medium (wrong composite placement / false success) | Yes | FIXED: finite validation in both layers (`backdrop-blur-pass.mjs` structured `INVALID_OPTIONS` before any blur call; `blur.mjs` `RangeError`), plus ctx forwarding in `composite()` (`backdrop-blur-pass.mjs:1418-1420`) and pipeline rawCtx (`composite-pipeline.mjs:676-678`, `BACKDROP_FORWARD_KEYS` already carried callOpts). Finite origins shift the composite viewport exactly as before (probe `[15,96,…]`/`[5,246,…]`). |
| G4 | Backdrop source bounds | `runBackdropPass` honoured `sourceBounds` only for plain arrays (`blur.mjs:1166` pre-fix `Array.isArray`): a typed array was silently ignored (full-viewport snapshot bounds), and a short/wrong-type value was silently ignored instead of failing — unlike `sourceWidth: NaN`, which already threw. | Low–Medium (silent full-viewport snapshot) | Yes | FIXED: any present `sourceBounds` must be an array/typed-array with ≥4 entries (`blur.mjs:1178-1189`), then the existing finite check applies; typed arrays now clip identically to plain arrays. `null`/`undefined` keep the viewport-bounds default. |
| G5 | Backdrop target viewport | `runBackdropPass` target viewport branch (`blur.mjs:1314` pre-fix) required `length >= 4`, so the object form `{x,y,width,height}` (the form M706 G5 normalized in the wrapper) silently fell back to `[0,0,viewportW,viewportH]`, and `[NaN,0,200,150]` produced a NaN `compositeViewport`. | Medium (composite at wrong offset) | Yes | FIXED: array/typed-array and object forms both resolve to `[x,y,w,h]` with defaults (missing x/y → 0, missing w/h → plan viewport) and a finite check (`blur.mjs` target-viewport branch); short arrays throw `RangeError`, non-object scalars `TypeError`. Array-form placement is byte-identical to before. |
| G6 | FBO factories (M706 noted gap) | `createFboPool(null)` / `createLayerCompositor(null)` threw a raw destructure `TypeError` ("Cannot destructure property 'gl'…") instead of naming the missing options object. `computeBucket(NaN, 10)` returned `{width: NaN}` while `acquire` rejects the same input. | Low (misleading diagnostics) | Yes | FIXED: both factories throw `TypeError('…: options object is required')` (`fbo-pool.mjs:54-56`, `group-layer.mjs:478-480`); `computeBucket` validates positive-finite dims like `acquire` (`fbo-pool.mjs:506-512`). Numeric inputs behave as before. |
| G7 | Filters step validation | `composeFilterMatrices` never checked step matrix/offset/alpha finiteness (probe: NaN matrix → all-NaN composition, `alpha: NaN` → `alpha: NaN` result), and `buildFilterMatrix`'s descriptor path reset every step `alpha` to 1, so `composeFilterMatrices(descriptor.steps)` disagreed with the input steps' alphas. M706 G11 fixed only the descriptor-level alpha/matrix/offset. | Medium (NaN composition / lost step alpha) | Yes | FIXED: shared `finiteStepArray` validates matrix (9) and offset (3) entries and per-step alpha in `composeFilterMatrices`, `buildFilterMatrix` steps and `applyFilterMatrix` steps (`filters.mjs`); per-step alpha is now preserved through the descriptor round-trip. `applyFilterMatrix` still applies the **descriptor** alpha once (stepwise contract: step alphas are 1), so no double-apply. |
| G8 | Filters apply input (M706 follow-up #4) | `applyFilterMatrix` propagated non-finite rgb/matrix/offset into shader-ready output: probe identity + `[NaN,0.5,0.5]` → `[NaN,NaN,NaN]` (serialised `[null,null,null]`) because `clamp01` leaves NaN untouched; only the final alpha was checked. | Medium (NaN pixels downstream) | Yes | FIXED: rgb channels (incl. 4th alpha), explicit/meta offset and matrix entries are finite-checked before application (`filters.mjs` apply head + per-branch `finiteStepArray`); finite out-of-range channels keep the documented clamp/premultiply behaviour. |

## Investigated — no code change (documented decisions / out-of-scope designs)

- **M693 follow-up #1 straight-alpha `premultiplied:false` + `opacity < 1` double-scale**:
  fragment contract change in `blur.mjs` `GROUP_LAYER_FRAGMENT` + uniform routing; untouched.
- **M693 follow-up #3 opacity-0 backdrop items still run the full blur chain**: output is
  correct (`k<=0` discard); skipping early would alter `appliedCount`/`skippedCount`
  accounting — perf-only follow-up, untouched.
- **M650 F-A/F-B/F-C** (interior stencil ownership, shader CSS blend modes, backdrop
  cache/lifecycle policy): design missions, untouched.
- **`normalizeTintColor` non-finite RGB channels → 0**: kept. Unlike alpha there is no
  "opaque by default" surprise — a garbage channel degrades to black channel-wise, and no
  caller-facing milestone scheduled strict RGB validation; recorded here as the remaining
  permissive edge of G2.
- **`multiplyAffine2D` / `computeBackdropComposite` non-finite inputs**: pure math helpers
  whose direct callers (`normalizeMatrix2D`, plan validation) already fail closed before
  use; making the helpers throw would change their documented pure-math contract for no
  reachable caller gain — untouched.
- **`buildFilterState` `opacity` option `NaN` → alpha 0** (`Number(opts.opacity) || 0`):
  an options-level fold, not a shader input; left as-is.
- **`withTarget` viewport `{x: null}` → 0**: `Number(null) === 0` coercion in the already
  M706-validated path; finite result, no GL error — untouched.
- **Pipeline layer `name: ''` / `order: '2'`**: accepted today (empty name is a valid
  string; order coerces and is finite-checked). No silent wrong behaviour — untouched.
- **`buildSeparableKernel(-3)` → `[1]`, unbounded Kawase `levels`**: pinned by existing
  tests — unchanged.

## Verification (pure Node, worktree `audit/`)

- New tests: `test/air-composite/m718-gaps.test.mjs` — **8 tests** (G1 radii incl.
  `beginGroup`/`clipPath` rejection with zero pool leaks; G2 tint alpha; G3 origin
  fail-closed at pass + direct executor, finite-origin placement, `composite()`/pipeline
  ctx forwarding; G4 typed-array `sourceBounds` + malformed rejection; G5 object/array
  `targetViewport` placement + NaN/short rejection; G6 factory null-options +
  `computeBucket` validation; G7 step finiteness + per-step-alpha round-trip; G8
  `applyFilterMatrix` rgb/matrix/offset finiteness with clamp regression).
- Directed suite: `node --test "test/air-composite/*.test.mjs"` = **202/202 pass, exit 0**
  (194 pre-existing + 8 new). Interim full-suite run after the source edits (before the new
  test file) also passed 194/194.
- External caller regression: `node --test "test/air-assembly/*.test.mjs"` =
  **249/249 pass, exit 0**; `node --test "test/air-runtime/*.test.mjs"` =
  **331/331 pass, exit 0**.
- Test-authoring slips caught and fixed during development (expectations corrected, source
  untouched): `computeBucket('100', …)` string coercion (the wrapper does not coerce —
  `Number.isFinite('100')` is false, matching `acquire`); descriptor-alpha output carries
  the appended alpha channel; typed `sourceBounds [0,0,100,100]` clips because the blur
  window (54×54 at y offset) extends past the bounds' bottom edge in window coordinates.
- Hygiene: zero `node:` imports added to `src/air-composite/` (hygiene test passes), LF
  endings preserved, `git diff --check` clean, no new loops over items/passes (O(1)
  validation/forwarding; `finiteStepArray` is a fixed 9/3-element map), signatures backward
  compatible (stricter validation + additive forwarding + preserved step alpha only).
- Real WebGL2 pixel behaviour of the origin/targetViewport/sourceBounds paths remains
  【未证实待验】 (no browser launched per mission rules; mock-GL draw records only).

## Follow-up scopes (not in M718)

1. `premultiplied:false` + `opacity < 1` fragment contract (M693 follow-up #1).
2. Opacity-0 backdrop items early skip without changing result accounting (M693 follow-up #3).
3. M650 F-A/F-B/F-C design missions (interior stencil contract, shader CSS blend modes,
   backdrop cache/lifecycle policy).
4. `normalizeTintColor` non-finite RGB channel strictness if a caller-facing validation
   milestone is scheduled.
