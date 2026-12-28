# M643 — air-render shader followups: gradient repeat, composite blend, batch split, stroke mask

Scope: `audit/src/air-render/**`, `audit/test/air-render/**`, `audit/out/m643-air-render/**`.
Labels: [C] code read, [T] Node probe/test run this mission (no Chrome/cargo/install).
Prior: M629 report (`audit/out/m629-air-render/report.md`), M638 composite report.

## Confirmed gaps

| # | Gap | Location | Sev | Fix in scope |
|---|-----|----------|-----|--------------|
| R1 | Trailing pure-backdrop run in foreign-program split batch draws with stale page bind. Probe E2: `[tq0, tq1, bd0]` draws `[1,1,1]`, binds `[0,1]` only — trailing backdrop (page 0) samples page-1 texture. Probe E5 (skip policy, backdrop page missing): draws `[3]`, `missingTextures=0` — missing page never checked. Root: run scan at `renderer.mjs:1349-1361` builds `runScan` over the whole run; `_resolveBatchTexture` picks first non-backdrop textured page (`:974`), backdrop page only used when no textured page exists. Also outer-loop `j===i` advance (`:1350-1355`) can walk past a run-start backdrop. | `renderer.mjs:1328-1377`, `_resolveBatchTexture :973-976` | P2 | **Fixed**: run loop breaks on foreign backdrop page change in both directions (new run or trailing run); backdrop-only runs resolve via backdrop page with missing fail-closed. See B1. |
| R2 | Glyph+shadow+stroke spec silently destroys shadow encoding. Probe A: flags=65 (`OUTER_SHADOW|GLYPH_STROKE`), `aExtra=[2,1.5,0,0]` — shadow blur/spread/offset gone; shader shadow branch wins (`shaders.mjs:297`) so glyph renders as shadow; vertex expand uses stroke slots as blur (`:145-146`). Same overwrite duplicated in `air-runtime/render-plan.mjs:4812` (out of scope, noted). One instance slot can encode only one of {shadow, stroke} — `aExtra`/`aBorderColor` shared. | `batch.mjs:907-909` stroke block vs `:716-731` shadow branch; `shaders.mjs:297,402` | P2 | **Partial (no silent corruption)**: stroke block now refuses to set `GLYPH_STROKE` when shadow flag already set (shadow wins, legacy-clean stroke slots), documented + tested. True shadow+stroke needs two instances / new flag+slots: follow-up F1, out of scope. |
| R3 | `gradient.repeat` single-word alias ignored everywhere (flags=0). Producers emit `repeating` (`render-plan.mjs:1975,2237`); `repeat:` in `render-plan.mjs:3484` is an internal mirror field, not input. M629 already rejected alias. Re-confirmed no caller. | `batch.mjs:711-714,756,779` | P3 | No code (documented decision, unchanged from M629 F-c). |
| R4 | Raw `flags` numeric sanitizes permissively: `255->127`, `64.6->65`, `true->0`, `'8'->8` (`sanitizeInstanceFlags` `finiteOr` accepts numeric strings/booleans-via-number). Object flags throw (good, `batch.mjs:463`). No producer passes strings/booleans. Tightening would break `aParams` round-trip paths that feed raw floats. | `batch.mjs:461-468,599` | P3 | No code: mask `0x7f` enforced, shader masks per-bit; strictness change risks compat for no observed caller. Documented. |
| B1 | (fix for R1) Batch split edge matrix now: leading backdrop joins following run (M629 pin, unchanged); middle backdrop same-page joins run (probe E3 first transition draws `[1,2,1]` — correct); trailing backdrop same-page joins run (E1 `[1,2]` correct); trailing/middle backdrop different-page starts own run bound to backdrop page (E2/E3). `splitBatches` counts textured transitions only (M629 B2, definition kept). | `renderer.mjs` split loop | — | Fixed + pinned by tests. |

## Gradient repeat explicit shader path [C][T]

Shader complete: `FLAG_GRADIENT_REPEAT` (8) -> `t = fract(t)` in LINEAR
(`shaders.mjs:352`) and RADIAL (`:378`), else `clamp`. JS sets flag in canonical
linear (`batch.mjs:756`), radial (`:779`) and explicit-`aExtra` (`:711-714`,
M629 fix) branches, gated on gradient kinds only. Probe B4: `repeating:true` on
BOX leaves flags=0 (correct — shader ignores bit outside gradient branches...
except vertex shadow expand reads only shadow bits, fine). `flags` raw path
(`:599`) preserves bit 3 through sanitize (`255->127` keeps 8). Air-runtime
fallback items at `render-plan.mjs:3504-3563` set the flag directly with
`fract` semantics; single-item repeat only when stops lie in `[0,1]` with
period>=1 (`:3519`), else scaled/tiled or fallback — all outside this scope and
verified unaffected (air-render tests do not import runtime; no shared state).

## Composite blend shader flags [C]

No per-instance blend flag exists in air-render by design: fragment always
outputs premultiplied alpha and `renderer.mjs:633` sets
`blendFunc(ONE, ONE_MINUS_SRC_ALPHA)` for every batch (default or foreign
program — foreign programs get uniforms only, `renderer.mjs:690`). CSS blend
modes are never emitted as flags by `air-runtime/render-plan.mjs` (grep: zero
`blend` hits); they are classified/rejected in `air-composite/group-layer.mjs`
(`classifyLayerBlendMode :163`, structured `ERR_UNSUPPORTED_BLEND_MODE`) and the
group-layer blend hook is GL-state, not instance flags (M638 G2/G3 fixed hook
wiring there). Adding a blend bit to `aParams.w` (mask already full at `0x7f`)
would require a spare bit + shader branch + renderer state switch per batch —
not localized. Disposition: **no code**, documented contract. Follow-up F2.

## Stroke flag mask widening interactions [C][T]

Mask `INSTANCE_FLAGS_KNOWN_MASK = 0x7f` (`shaders.mjs:82`), bits 0..6 all
assigned (bit6 `GLYPH_STROKE`=64, M613). `sanitizeInstanceFlags` ANDs with mask
so any future bit 7+ is dropped at pack time — widening the mask without shader
support would let dead bits through. Interactions verified:
- Raw `flags: GLYPH_STROKE` on BOX passes sanitize (probe D flags=64) but shader
  stroke branch is `kind == GLYPH && ...` (`shaders.mjs:402`) so inert; batch
  stroke block is GLYPH-gated (`batch.mjs:869`). Harmless dead bit.
- `GLYPH_STROKE` combined with shadow bits is the R2 hazard (fixed to
  shadow-wins at pack time in `batch.mjs`; raw-pump path via `writeInstance`
  with pre-packed fields bypasses `createInstanceFields` — shader still picks
  shadow first, documented limit, F1).
- M629 alpha/clamp/getter guards intact (re-verified by test suite).
- `air-runtime/render-plan.mjs:353` mirrors mask without `GLYPH_RGBA` (32) —
  runtime-side divergence, out of scope, noted as F3 (low: runtime never sets
  bit5 itself; the renderer's GLYPH default-R8 check reads the raw bit).

## Batch split edge cases [C][T]

`computeBatchesInto` itself never merges across texture-page keys
(`batch.mjs:1064-1068` textureKey guard — M629 B3 re-verified); splitting is
only in `drawPlan` for caller-supplied mixed-page batches (M598 G4). Edges:
empty/null batches skipped (`renderer.mjs:1222`), out-of-range batch ranges
throw (`:1229-1231`), missing page fail-closed/skip per policy. New R1 edges
above. `splitBatches` stat counts textured page transitions in the count pass
(`:1260-1271`) — backdrop-only transitions uncounted (M629 B2, kept).

## Fixes landed (localized, backward compatible)

1. `renderer.mjs` split loop: foreign backdrop page change breaks the current
   run in both directions — symmetric with the existing textured-page break —
   so a trailing/middle backdrop run resolves and binds its own page (or fails
   closed / counts missing under skip policy). Runs with no page change are
   byte-identical (same draw list, same binds); M598/M629 pins stay green.
2. `batch.mjs` stroke block: never overwrites shadow-encoded slots. When the
   final flags already carry a shadow bit, the stroke contribution is skipped
   (shadow wins; previously produced garbage hybrid). Valid stroke-only and
   shadow-only specs unchanged.

Tests: new `test/air-render/m643-followups.test.mjs` (trailing-backdrop bind +
missing-page fail-closed + skip-policy; shadow+stroke shadow-wins matrix;
repeat-alias pin; mask pin). Mutation teeth: reverting (1) fails the
trailing-backdrop tests; reverting (2) fails the shadow-wins test.

## Verification [T]

From worktree `audit/` dir: `node --test test/air-render/*.test.mjs` (real exit
code in commit message). No Chrome/cargo/npm install. Pure JS only, zero
`node:` imports added to `src/` (hygiene test green).

## Follow-ups (outside scope)

- F1 (medium): true text-shadow + text-stroke composition — needs runtime to
  emit two instances or a new flag/slot contract spanning `air-runtime`
  (`render-plan.mjs:4812` has the same overwrite), `air-font` quad expansion,
  and shader. Until then shadow-wins is the documented pack-time behavior.
- F2 (medium): programmable CSS blend modes — composite-program contract
  (M638 F-B); air-render per-instance blend bit would need spare-bit policy.
- F3 (low): `air-runtime` INSTANCE_FLAGS mirror lacks `GLYPH_RGBA` (32);
  add for parity when runtime next touches that table.
- F4 (low): air-font stroke width clamp / guarded per-glyph read (M629 F-a,
  unchanged).
