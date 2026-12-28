# M693 — Air composite remaining gaps from M677 report

Scope (worktree `wt-693` only): `audit/src/air-composite/**`, `audit/test/air-composite/**`,
`audit/out/m693-air-composite/**`. Prior report read: M677 (`audit/out/m677-air-composite/report.md`,
commit `5b0fa6ef`; fixes `ec91b6cc`). Callers read-only (grep over `src/` callers of
`createLayerCompositor`/`clearIdle`/`blendEquationSeparate`). Pure Node only (no Chrome, cargo,
npm install). Baseline pre-fix: `node --test "test/air-composite/*.test.mjs"` = **174/174 pass, exit 0**.
Line numbers below are post-fix unless marked pre-fix. All four named areas were probed with the
mock GL (`test/air-composite/helpers.mjs`) before any edit.

## Confirmed gaps and dispositions

| # | Area | Gap (pre-fix location) | Sev | Fix in scope | Disposition |
|---|------|------------------------|-----|--------------|-------------|
| G1 | Blend mode shader hooks | `group-layer.mjs` uploaded blend factors/equations only via `blendFuncSeparate`/`blendEquationSeparate` (composite `:688-700`, interior `:885-891` pre-fix). On a context lacking those entry points (partial mocks, some wrapper GLs), the requested mode/hook was silently dropped and the draw inherited stale caller blend state. Probe: with `blendEquationSeparate` removed and caller state preset to `FUNC_SUBTRACT`, the composite draw kept `[FUNC_SUBTRACT, undefined]`; with `blendFuncSeparate` removed, hook factors never landed (`[9,9,9,9]` survived). | Medium (silent wrong blend equation/factors, same family as M677 G3) | Yes | FIXED: `applyBlendFuncSeparate`/`applyBlendEquationSeparate` (`group-layer.mjs:337-353`) prefer the Separate forms and fall back to `blendFunc`/`blendEquation` (core in every real WebGL context). When RGB/alpha channels differ, the fallback applies the RGB channel only (alpha unchanged) instead of failing the draw. Wired at composite (`:716-721`) and interior (`:908-909`); full-GL behaviour unchanged. |
| G2 | Blend mode shader hooks | `classifyLayerBlendMode` unknown-name branch (`group-layer.mjs:211-217` pre-fix) returned `supported: hasHook` with `reason: null`, so ANY hook satisfied ANY mode string, including typos (`bogus-mode` + hook accepted with `blendMode:'hook'`, probe-confirmed). The hook escape hatch is only documented for known CSS modes. | Low–Medium (typo silently accepted as custom blend) | Yes | FIXED: unknown names now always `supported: false` (`group-layer.mjs:217`); known CSS separable/non-separable modes (`UNSUPPORTED_CSS_BLEND_MODES`) keep the hook path (`:209`). JSDoc updated (`:161-168`). Numeric modes unchanged (NaN already unsupported). |
| G3 | FBO lifecycle | `fbo-pool.mjs` `clearIdle` lacked `assertNotDisposed`: after `dispose()` it silently succeeded while `acquire`/`resize` threw `pool has been disposed` (probe-confirmed). Also `release`/`withTarget` after dispose report `unknown or foreign FBO handle` (handles are forgotten by `destroySlot`), which is misleading but fail-closed. | Low (inconsistent lifecycle refusal) | Yes (clearIdle); release/withTarget message — see notes | FIXED: `clearIdle` asserts not-disposed (`fbo-pool.mjs:443`) like its siblings; existing pinned test (`fbo-pool.test.mjs:259`) refactored expectation unchanged (dispose still refuses acquire/resize). `dispose()` stays idempotent. The `release`/`withTarget` wording is left as-is: changing the forgotten-handle message would need a disposed-handle tombstone set (lifecycle design), out of localized scope. |
| G4 | Group opacity isolation (lifecycle half) | `createLayerCompositor` had no `dispose()` (probe: `typeof comp.dispose === 'undefined'`), so abandoning a compositor with open groups leaked pooled FBOs (`poolInUse=1`, `leaked=1`) until a caller remembered `unwind()`. The opacity math itself is isolated by construction (own `u_opacity` per group + whole-FBO composite at the parent; nested opacity-0 parent correctly hides children, probe-confirmed) — no fix needed there. | Medium (FBO leak on abandoned compositor) | Yes (additive `dispose`) | FIXED (additive, backward compatible): `dispose()` (`group-layer.mjs:1020-1024`) sets `disposed`, calls `unwind('dispose')` (releases every open FBO, restores root saved GL state), is idempotent, and `beginGroup` rejects after disposal (`:769`). Caller-owned `fboPool` is never disposed here. `getStats()` gains a `disposed` field (`:1057`) and the handle gains a `disposed` getter. `endGroup`/`unwind` stay callable after disposal (no-op on empty stack). This closes the M650/M677 `createLayerCompositor.dispose()` follow-up for the compositor itself; cache-key policy (F-C) stays open below. |

## Investigated — no code change (documented decisions / out-of-scope designs)

- **CSS separable/non-separable blend modes without a hook** (`group-layer.mjs:143-159,202-210`):
  still honestly reported unsupported (`ERR_UNSUPPORTED_BLEND_MODE`); WebGL2 fixed-function
  blending cannot express them. Needs shader programmable compositing (M623 F-B) — NO.
- **Group shader opacity scaling** (`blur.mjs` `GROUP_LAYER_FRAGMENT`, `src.rgb` scaled by
  `u_opacity` then fixed-function blended): correct for the default premult-over accumulation
  (content stored premultiplied, T-1). The `straight-alpha`/`premultiplied:false` combination
  with `opacity < 1` double-scales colour (straight RGB × opacity, then × SRC_ALPHA again at
  composite), but `premultiplied:false` groups are documented to normalize to premultiplied
  layer-FBO contents (pinned `group-layer.test.mjs:435` "composite stays premult-over"), and
  fixing it needs a per-group fragment contract change — recorded as follow-up, NO.
- **Backdrop chain viewport origin** (`backdrop-blur-pass.mjs:803-806`, M677 follow-up #1):
  investigated and **left unchanged**. `region` is in page coordinates; the clamp box
  `[0, 0, vpW, vpH]` is the page frame, and the GL window origin is applied separately by
  `blur.mjs` snapshot mapping (`windowX = vx + pageX`). Probes: item at page `[190,..]` with
  viewport `[100,50,200,150]` clamps identically to `[0,0,200,150]`; `apply` with origin
  `1000,1000` still composites. Dropping `vx/vy` here is correct page-frame semantics, not a bug.
- **Backdrop opacity-0 items still run the full blur chain** (probe: 6 draws, `appliedCount=1`):
  the composite fragment discards at `k<=0`, so output is correct; skipping early would change
  result accounting (`appliedCount`/`skippedCount`) for callers — perf-only follow-up, NO.
- **Interior stencil clip-path wiring** (`group-layer.mjs` composite disables `STENCIL_TEST`):
  needs host interior-draw stencil ownership + pool stencil policy (M623 F-A) — NO.
- **Backdrop-content invalidation cache + pass-level `clearIdle` lifecycle hook** (M650 R5/R7/F-C):
  cache-key/lifecycle design, not a localized fix — NO.
- **Unbounded Kawase `levels`** (`blur.mjs`): intentional, pinned by anti-quadratic test — NO.

## Verification (pure Node, worktree `audit/`)

- New tests: `test/air-composite/m693-gaps.test.mjs` — **5 tests** (G1 equation fallback,
  G1 factor fallback incl. interior, G2 unknown-vs-known classification + `beginGroup` rejection
  before acquire, G3 clearIdle-after-dispose refusal, G4 dispose unwinds/rejects/keeps pool alive).
- Directed suite: `node --test "test/air-composite/*.test.mjs"` = **179/179 pass, exit 0**
  (174 pre-existing + 5 new). Two test-authoring slips were caught and fixed during development
  (clearIdle expectation order; mock GL lacks a `FUNC_REVERSE_SUBTRACT` constant).
- Mutation checks (each turns `m693-gaps` red, exit 1; sources restored byte-identically):
  drop `blendEquation` fallback body; revert unknown-mode branch to `supported: hasHook`;
  remove `assertNotDisposed('clearIdle')`; remove the disposed-`beginGroup` guard.
- Anti-quadratic: no new loops over items/passes; fallback helpers are O(1) calls;
  `dispose` reuses the existing O(open-groups) `unwind`.
- Hygiene: zero `node:` imports in `src/air-composite/` (grep-verified), LF endings,
  `git diff --check` clean, signatures backward compatible (additive `dispose`/`disposed` only).
- Real WebGL2 pixel behaviour of the fallback paths remains【未证实待验】 (no browser launched
  per mission rules; mock-GL draw records only).

## Follow-up scopes (not in M693)

1. `premultiplied:false` + `opacity < 1` fragment contract (straight-RGB double-scale) — programme-level change in `blur.mjs` group shader + `group-layer` uniform routing.
2. FBO `release`/`withTarget` disposed-handle tombstone wording (distinguish "pool disposed" from "foreign handle").
3. Opacity-0 backdrop items: skip the blur chain early without changing result accounting.
4. M650 F-A/F-B/F-C design missions (interior stencil contract, shader CSS blend modes, backdrop cache/lifecycle policy).
