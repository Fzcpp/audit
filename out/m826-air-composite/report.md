# M826 — Air composite follow-ups wave20 (from M797/M769/M765/M746)

Scope (worktree `wt-826` only): `audit/src/air-composite/**`, `audit/test/air-composite/**`,
`audit/out/m826-air-composite/**`. Prior reports read: M797 (`ecc0755c`, wave19:
scroll forwarding, algorithm trim, zero-circle, radii dims, opacity clamp),
M769 (`1a45fe7e`/`24087e0f`: polygon/shape masks, scroll-shifted masks, elliptical
inset corners, per-item oversize degrade), M765 (`a89b68b6`/`68b392ce`: segment-aware
snapshot/present, legacy composite surface), M746 (`1f516d3c`: live-canvas snapshot
flush/provenance). Baseline at entry: `node --test test/air-composite/*.test.mjs`
= **243/243 pass, exit 0**. Pure Node only (mock GL, no Chrome). Every gap below
was reproduced with a probe before editing.

## Confirmed gaps and dispositions

| # | Area | Gap (pre-fix) | Sev | Disposition |
|---|------|---------------|-----|-------------|
| G1 | Ctx blur-control forwarding (M769/M797 scroll lineage) | `pass.composite(ctx)` merged scroll/viewport/source keys from ctx but never `tintColor`/`earlyRelease`/`levels`/`algorithm`; `createCompositePipeline` forwarded them only via per-call opts (`BACKDROP_FORWARD_KEYS`). Probe: `composite({ctx tint [255,0,0,0.5], earlyRelease:true, levels:5, algorithm:'gaussian'})` reached the executor as `[0,0,0,0]`/`false`/`2`/`'kawase'` on both layers, while `apply(..., {call tint})` and pipeline per-call opts worked. Same family as the M797 G1 scroll gap, for the remaining ctx fields. | Medium (ctx hosts silently lose tint/early-release/chain choice) | FIXED: `composite()` merges the four keys from ctx (`backdrop-blur-pass.mjs`, explicit call opts keep precedence); pipeline `runBackdrop` copies rawCtx fields into `backdropCtx` only when the call opt is absent (`composite-pipeline.mjs`). |
| G2 | Snapshot present ctx forwarding | `snapshot().present(ctx, opts)` merged only viewport/backdropItems/backdropBlurs/phase from the present ctx, so ctx-level `tintColor`/`levels`/`algorithm`/`targetViewport`/origins/`sourceBounds`/`scroll*`/`clipRect` never reached `apply()`. Probe: present-ctx tint/levels/algorithm arrived as defaults while present-opts values worked. | Low–Medium (segment present tint/chain silently defaulted) | FIXED: `presentSegment` merges those keys from `presentCtx` when the present-opt is absent (`backdrop-blur-pass.mjs`); `earlyRelease` stays forced `false` so the snapshot texture outlives the present pass. |
| G3 | Filter opacity option (M718 follow-up, deferred twice) | `buildFilterState` folded the `opacity` option with `clamp01(Number(x) \|\| 0)`: `opacity: NaN`/`null`/`'garbage'` all produced `alpha: 0` (silently blanked filter) while `filterMatrixFor`/descriptor/step alpha already failed closed. M718 explicitly deferred this options-level fold. Probe: `buildFilterState('brightness(2)', {opacity: NaN}).alpha === 0`. | Medium (garbage opacity blanks the filter instead of failing) | FIXED: missing (`undefined`/`null`) opacity defaults to 1; present non-finite/non-numeric throws `RangeError` (`filters.mjs`); finite out-of-range still clamps. |
| G4 | Public matrix helper | `multiplyColorMatrices` read entries unvalidated: NaN/short/null inputs returned an all-NaN (or crashed with an opaque destructure read) matrix instead of the structured `TypeError`/`RangeError` every sibling (`composeFilterMatrices`, `applyFilterMatrix`, `buildFilterMatrix`) already raises via `finiteStepArray`. | Low (NaN matrix downstream / opaque crash) | FIXED: both operands validated with the shared `finiteStepArray(…, 9, …)` before multiplying (`filters.mjs`); finite behaviour byte-identical. |
| G5 | Reference composite null/non-finite parity (M797 G5 remainder) | `computeBackdropComposite` used `(Number(x) \|\| 0)` per channel: explicit `opacity: null` composited at 0 (default is 1), and NaN bg/tint/coverage channels silently became 0 while the shader path (and `runBackdropPass` opacity check) treat present non-finite as a caller bug. Probe: `opacity:null → [0,0,0,0]`, `bg:[NaN,…] → [0,0,0,1]`. | Low (reference disagrees with shader for null/garbage) | FIXED: missing (`undefined`/`null`) coverage/opacity default to 1, missing tint/bg channels default to 0 (documented), present non-finite throws `RangeError` (`blur.mjs`). Finite behaviour unchanged. |
| G6 | `runBackdropPass` null opacity | Explicit `opacity: null` passed the `!== undefined` check, `Number(null) === 0` is finite, so the composite uploaded `u_opacity = 0` — a silent blank instead of the documented default 1 that `computeBackdropComposite` (post-G5), `itemOpacity`, and `beginGroup` all use. | Low (null blanks the backdrop) | FIXED: `undefined`/`null` keep the default of 1 (`blur.mjs`); present non-finite still throws. |

## Investigated — no code change

- **`premultiplied:false` + `opacity < 1` double-scale** (M693 follow-up #1, carried
  through M706/M718): the group fragment scales premultiplied-stored RGB by
  `u_opacity`, and `premultiplied:false` groups are documented/pinned to normalize
  to premultiplied layer-FBO contents with premult-over composite
  (`group-layer.test.mjs` "composite stays premult-over"). Fixing it needs a
  per-group fragment contract change — programme-level, left as the standing
  follow-up, unchanged.
- **Opacity-0 backdrop items still run the full blur chain** (M693 follow-up #3):
  output is correct (`k<=0` discard); skipping early would alter
  `appliedCount`/`skippedCount` accounting — perf-only, untouched.
- **M650 F-A/F-B/F-C** (interior stencil ownership, shader CSS blend modes,
  backdrop cache/lifecycle policy): design missions, untouched.
- ~~**`applyFilterMatrix` explicit `alpha: null` → 0**~~ **CLOSED in round 2**
  (review finding #3): explicit `undefined`/`null` now both mean "no explicit
  alpha" in `readMetaAlpha`; descriptor `alpha: null` is missing (-> 1) on the
  `buildFilterMatrix` stepwise path and both `descriptorFromMatrix` meta paths.
  See the round-2 section below.
- **`multiplyAffine2D` non-finite/short inputs**: pure math helper whose callers
  (`beginGroup` via `normalizeMatrix2D`) already fail closed; same disposition
  as M718. Untouched.
- **`normalizeTintColor` non-finite RGB → 0**, **flat polygon point arrays**,
  **inset zero-size rects**: dispositions carried from M797, unchanged.

## Verification (pure Node, worktree `audit/`)

- New tests: `test/air-composite/m826-gaps.test.mjs` — **7 tests** (G1 pass +
  pipeline ctx forwarding with call-opt precedence; G2 snapshot-present ctx
  forwarding with `earlyRelease` forced off; G3 filter opacity option; G4
  `multiplyColorMatrices` validation; G5 reference-composite null defaults +
  non-finite rejection; G6 `runBackdropPass` null opacity).
- Mutation check: with the four source files stashed back to the pre-fix tree,
  the new file fails (ctx-forwarding assertions see `[0,0,0,0]`/`false`/`2`,
  null-opacity assertions see `0` instead of `1`); restored afterwards and
  re-verified green.
- Directed suite: `node --test "test/air-composite/*.test.mjs"` =
  **250/250 pass, exit 0** (243 baseline + 7 new).
- External caller regression: `node --test "test/air-runtime/*.test.mjs"
  "test/air-assembly/*.test.mjs"` = **684/684 pass, exit 0**.
- Hygiene: `git diff --check` clean, LF endings verified (0 CR in touched
  files), zero `node:` imports in `src/air-composite/` (hygiene test passes),
  no new loops over items/passes (O(1) forwarding/validation only), signatures
  backward compatible (additive forwarding + stricter validation only).
- Real WebGL2 pixel behaviour of the ctx-forwarded tint/chain remains
  【未证实待验】 (no browser launched per mission rules; mock-GL uniform/draw
  records only).

## Round 2 — rev-m826-r1 p2-4items (fix-then-merge follow-up)

The r1 review found four small residuals against the round-1 contracts; all
four were probe-reproduced on the round-1 tip (`605832f8`) before editing and
are fixed below. `test/air-composite/m826-r2-review.test.mjs` adds **5 tests**
(one per finding; #1 split filters/blur). Mutation check: with the three
source files stashed back to the round-1 tip, all 5 new tests fail; restored,
the directed suite is green again.

| # | Finding | Fix |
|---|---------|-----|
| #1 | G3/G5 "present garbage fails closed" was overstated: `Number('')`/`Number([])`/`Number([0.5])`/`Number(true)` are finite, so `buildFilterState(..., {opacity: ''})` → alpha 0 (the silent-blank defect G3 meant to close) and `computeBackdropComposite` accepted `coverage: true` / string channels like `bg: ['1',…]`. | `strictFiniteNumber` gates before every finiteness check in the touched helpers. filters.mjs: genuine numbers and trimmed strictly-numeric strings pass (the pinned `offsets: ['0','0','1']` behaviour in `filters.test.mjs` stays green); `''`/whitespace/booleans/arrays/objects → NaN → `RangeError`. Applied to the `buildFilterState` opacity option, descriptor/step alpha reads, matrix/offset entries (`finiteStepArray`, `descriptorFromMatrix`, stepwise clone, `normalizeFilterOffset`), `finiteNumber` (hence `filterMatrixFor`), and `applyFilterMatrix` rgb/offset/alpha channels. blur.mjs: numbers-only variant (no string acceptance, keeps the module free of a filters dependency) applied to `computeBackdropComposite` channels/coverage/opacity and `runBackdropPass` opacity. |
| #2 | `bg: null` / `tintColor: null` still crashed opaquely (`Cannot read properties of null (reading '0')`) — destructuring defaults cover only `undefined`, and G5's "missing (undefined/null)… default" wording read as covering it. | Null (and undefined) bg/tintColor arrays resolve to the zero arrays `[0,0,0,0]` via `safeBg`/`safeTintColor` in `computeBackdropComposite`; test-pinned (`bg:null → [0,0,0,0]`, `tintColor:null` leaves bg untouched). |
| #3 | Descriptor-level `alpha: null` folded to 0 in `descriptorFromMatrix` and the `buildFilterMatrix` stepwise path (`!== undefined ? Number(...) : 1`), contradicting G3's "fails closed like descriptor/step alpha validation elsewhere"; only `applyFilterMatrix` explicit alpha:null was documented as deferred. | Both descriptor reads now use the step-level `!== undefined && !== null` rule (null → missing → 1). The deferred `applyFilterMatrix` explicit-alpha:null remainder is closed as well: `readMetaAlpha` treats explicit `undefined`/`null` identically ("no explicit alpha", descriptor alpha applies, else 1), and its result passes through `strictFiniteNumber` — `applyFilterMatrix(I, [1,1,1], undefined, null)` → `[1,1,1]` instead of `[0,0,0,0]`. |
| #4 | `clip` alias not mirrored at the ctx layer: `apply()` accepts `clipRect ?? clip`, but `composite(ctx)` and `presentSegment` only copied `ctx.clipRect` (probe: ctx `clip: [0,0,10,10]` left the region unclipped). | Both merge sites now also copy `ctx.clip` / `presentCtx.clip` when neither `clipRect` nor `clip` is present in opts; precedence call opts (either key) > ctx clipRect > ctx clip. Region-probe pinned: ctx `clip: [0,0,20,20]` now yields region `[10,10,10,10]` exactly like `clipRect`. |

### Round-2 verification (pure Node, worktree `wt-826/audit/`)

- New tests: `test/air-composite/m826-r2-review.test.mjs` — **5 tests**,
  all fail on the round-1 tip (mutation check above) and pass after the fix.
- Directed suite: `node --test test/air-composite/*.test.mjs` =
  **255/255 pass, exit 0** (250 round-1 + 5 new).
- Caller regression: `test/air-runtime` + `test/air-assembly` =
  **684/684 pass, exit 0** (unchanged count).
- `test/air-web-boot`: 301/302, exit 1 — the same pre-existing wall-clock
  flake the r1 review recorded (`m566 timer-dirty frame avg`, host load; the
  suite does not import the touched blur/filter helpers). Not attributable to
  this branch; not re-run to chase green.
- Hygiene: `git diff --check` clean; 0 CR bytes in touched files; zero
  `node:` imports in `src/air-composite/`; O(1) guards only (no new loops).
- Real WebGL2 pixel behaviour remains 【未证实待验】 (mock-GL region/uniform
  records only); no milestone hard-gate claim is made.

Standing follow-ups unchanged: `premultiplied:false` + `opacity<1` fragment
contract (M693 #1), opacity-0 early skip (M693 #3), M650 F-A/F-B/F-C designs.
The explicit-`applyFilterMatrix`-alpha:null deferral is closed (finding #3).
