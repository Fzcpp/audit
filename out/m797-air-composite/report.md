# M797 — Air composite follow-ups wave19 (from M769/M765/M746)

Scope (worktree `wt-797` only): `audit/src/air-composite/**`, `audit/test/air-composite/**`,
`audit/out/m797-air-composite/**`. Prior context read: M746 live-canvas report
(`audit/out/m746-air-composite/report.md`, fix `1f516d3c`), M718 remaining-gaps report,
M769 backdrop-mask commits (`1a45fe7e` feat polygon/shape masks, `24087e0f` scroll-shifted
masks / elliptical inset corners / per-item oversize degrade), M765 segment-aware
snapshot/present commits (`a89b68b6`, `68b392ce`). Baseline at entry:
`node --test test/air-composite/*.test.mjs` = **235/235 pass, exit 0**. Pure Node only
(mock GL, no Chrome). Every gap below was reproduced with a probe before editing.

## Confirmed gaps and dispositions

| # | Area | Gap (pre-fix) | Sev | Disposition |
|---|------|---------------|-----|-------------|
| G1 | Scroll forwarding (M769 P2-1 remainder) | `maskOffsetFromSources` reads scroll from call opts / plan viewport, but `createBackdropBlurPass.composite(ctx)` never merged `ctx.scrollX/scrollY` (or `maskOffsetX/Y`), and `createCompositePipeline` neither forwarded per-call scroll (`BACKDROP_FORWARD_KEYS` lacked the keys) nor copied ctx scroll into the backdrop ctx. Probe: `pass.composite({scrollX:30, scrollY:40, plan})`, `pipe.composite(ctx scroll)`, `pipe.composite(plan, {scrollX})` and the segment form all left the resolved polygon at layout coords `[[40,60],[140,60],[40,140]]` instead of the screen frame `[[10,20],[110,20],[10,100]]`; only `plan.viewport.scrollX` (or direct `pass.apply` call opts) shifted it. | Medium (mask painted offset by exactly the scroll amount on the pipeline/ctx paths) | FIXED: `composite()` merges the four keys from ctx (`backdrop-blur-pass.mjs`); pipeline adds them to `BACKDROP_FORWARD_KEYS` and copies rawCtx fields into `backdropCtx` (`composite-pipeline.mjs`), which also covers `snapshot().present(ctx, opts)` via `runBackdrop`. Non-finite scroll now fails closed through the existing `maskOffsetFromSources` check. |
| G2 | Algorithm-name parity | `blur.mjs resolvePlanAlgorithm` trims + lowercases, but `backdrop-blur-pass.mjs normalizeAlgorithm` only lowercased: `createBackdropBlurPass({algorithm:' GAUSSIAN '})` and per-item `' kawase'` threw `INVALID_ALGORITHM` while `backdropFilterPassPlan`/`runBackdropPass` accepted the same strings. | Low (same input, different verdict per entry point) | FIXED: `.trim()` added in `normalizeAlgorithm`; unknown names still fail closed at both layers. |
| G3 | Zero-radius circle mask | `computeBackdropMaskCoverage({type:'circle', radius:0}, center)` returned **0.5** (the AA band midpoint at distance 0) and the shader computed `length(p-c) - 0`, so the exact center pixel painted half-coverage — inconsistent with the zero-radius ellipse, which M769 already made paint nothing (`return 1e9`). | Low (single-pixel wrong paint at the center) | FIXED: JS `maskSignedDistance` returns `1e9` for `radius <= 0` and `BACKDROP_COMPOSITE_FRAGMENT` guards `u_maskData.z <= 0.0` the same way; positive radii unchanged, normalized record shape unchanged. |
| G4 | `normalizeRadii` dimensions | Width/height entered `Math.min(width, height) / 2` uncoerced, so `normalizeRadii(5, NaN, 10)` returned `[NaN, NaN, NaN, NaN]` silently (M718 G1 hardened the radius values but not the dims). | Low (NaN radii downstream) | FIXED: non-finite width/height throw `RangeError` before normalization; finite (incl. zero) dims unchanged. |
| G5 | Reference composite opacity | `computeBackdropComposite` docstring specifies `k = clamp01(coverage) * opacity` and the shader path clamps opacity before upload (`runBackdropPass`), but the JS reference used raw `(Number(opacity) \|\| 0)`: `opacity: 2` returned `[2,0,0,2]` (probe) instead of `[1,0,0,1]`. | Low (reference disagrees with shader for out-of-range opacity) | FIXED: opacity is `clamp01`-ed in the reference, with explicit `undefined` keeping the documented default of 1. |

## Investigated — no code change

- **`normalizeTintColor` non-finite RGB → 0 per channel**: kept, per the M718 G2
  disposition (alpha fails closed since M718; a garbage RGB channel degrades
  channel-wise with no "opaque by default" surprise). Pinned by a regression test
  so the permissive edge stays deliberate.
- **Flat polygon point arrays** (`points: [x0, y0, x1, y1, ...]`): rejected with
  `TypeError` by `normalizeBackdropMask` — the documented input is an array of
  `{x,y}` / `[x,y]` points; no caller emits the flat form. Left as-is.
- **Inset zero-size rects** (`width: 0`): coverage 0.5 at the degenerate edge is
  the same SDF behaviour as the rounded-rect path; not a distinct defect.
- **M718/M706 follow-ups 1–3** (`premultiplied:false` fragment contract,
  opacity-0 early skip, M650 design missions): unchanged design/perf scopes,
  not concrete correctness gaps for this wave.
- **M746/M765 out-of-scope links** (air-web-boot hook shadowing, air-runtime
  post-draw composite ordering): unchanged; M765 already landed the segment
  snapshot/present wiring in `air-runtime`, and this mission's G1 keeps the
  pipeline side of that ordering mask-correct under scroll.

## Verification (pure Node, worktree `audit/`)

- New tests: `test/air-composite/m797-gaps.test.mjs` — **8 tests** (G1 ctx/call-opts/
  segment/snapshot-present scroll forwarding + non-finite fail-closed; G2 trim parity
  incl. unknown-name rejection; G3 zero-circle JS + shader guard; G4 radii dims;
  G5 opacity clamp; tint regression pin).
- Mutation check: with the three source files stashed back to the pre-fix tree, the
  new file goes **1 pass / 7 fail** (only the tint regression pin passes, by design);
  restored afterwards and re-verified green.
- Directed suite: `node --test "test/air-composite/*.test.mjs"` = **243/243 pass,
  exit 0** (235 baseline + 8 new).
- External caller regression: `node --test "test/air-runtime/*.test.mjs"` =
  **382/382 pass, exit 0**; `node --test "test/air-assembly/*.test.mjs"` =
  **278/278 pass, exit 0**.
- Hygiene: `git diff --check` clean, LF endings verified (0 CRLF in touched files),
  zero `node:` imports added to `src/air-composite/` (hygiene test passes), no new
  loops over items/passes (O(1) forwarding/validation only), signatures backward
  compatible (stricter validation + additive forwarding only).
- Real WebGL2 pixel behaviour of the scroll-shifted masks remains【未证实待验】
  (no browser launched per mission rules; mock-GL uniform/draw records only).
