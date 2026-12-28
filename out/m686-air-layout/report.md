# M686 air-layout float/clear basics + table display research (no-code verdict)

Scope read (read-only): `audit/src/air-layout/{index,engine,js-layout}.mjs` (engine 226 lines; js-layout 4,314), contract `audit/src/air-contracts/style-contract.mjs`, resolver display map `audit/src/air-style/resolver.mjs:340-350`, assembly hooks `audit/src/air-assembly/layout-options.mjs`, tests `audit/test/air-layout/*` (420 tests), prior studies M605 (`out/m605-air-layout-study/report.md`) and M658 (`out/m658-air-layout/report.md`). Evidence: `probe.mjs` in this dir (Node-only, imports test helpers). No browser/cargo run. Line refs = current tree (js-layout 4,314 lines).

## Verdict per item

| Item | Finding | Sev | Fixable in M686 scope? |
|---|---|---|---|
| float basics (placement + line shortening) | Full gap. No FLOAT slot in frozen 80-word `STYLE_U32` (`style-contract.mjs:126-207`); engine never reads `float`/`clear` fields (stub documented `js-layout.mjs:92-93`); `blockFlowTokens` (`js-layout.mjs:1449`) has no float token; `layoutBlock` (`:1941`) no band tracking; `layoutInlineRun` (`:1767`) no per-line width input. Probe P1: `float:left` 100x50 stays in flow, next block y=50 (CSS: overlaps band, y=0). P2: text beside float runs full width (w=300, x=0) instead of shortening. P5: float on inline-block ignored. | medium | NO — see below |
| clear (both/left/right) | Full gap, same root cause. Probe P3: `clear:left` block after 50px float lands y=50 only because float occupies flow; needs push to max cleared-side float bottom. No slot, no band state. | medium (with float) | NO — depends on float machinery |
| table displays (table/row/cell/caption/inline-table...) | No enum values: `DISPLAY` = NONE..CONTENTS 0..8 (`style-contract.mjs:27-30`); resolver map (`resolver.mjs:340-350`) has no table-* strings, so table markup never yields a record today. M658 safe degradation: out-of-range display → BLOCK (`js-layout.mjs:835-839`). Probe P4: display:99 cells stack as blocks (y=0/y=10, w=100) — no row grouping, column distribution, caption. | medium if markup reaches engine; low today | NO — contract enum + resolver out of scope, plus new algorithm |

## Why neither item is a localized in-scope fix

### Float/clear: five coupled stages, two outside scope

1. **Value channel (wiring out of scope).** No record slot, so values need a side channel. Established pattern (`getVerticalAlign` M658, `getFlexBasis`, `getMarginAuto`): hook in js-layout + engine forwarding + resolver accessor + `air-assembly/layout-options.mjs` forwarding — 3 extra modules outside `audit/src/air-layout/**`. A hook-only channel inside air-layout is dead code for every real caller until resolver/assembly land; M658 G2 partial is the cautionary precedent.
2. **Tokenization + blockification.** `blockFlowTokens` needs a `float` token kind; float computes display to block-level (CSS2 §9.7), interacting with the inline width-ignore (`ignoreBoxProps`, `js-layout.mjs:3736`) that would mis-size a floated inline.
3. **Band tracking + placement.** Same-side floats stack, wrap below a full band, interact across formatting contexts. `layoutBlock` cursor model (`:1941-2107`) has no band state; `layoutElement` flow-block width fills CB (`:3722`) and needs a shrink-to-fit float path.
4. **Line shortening coupled to host measurer.** `layoutInlineRun` passes one `ctx.width` to `measureTextRun` as `maxWidth`/`availableWidth`. Shortened lines need per-line widths — a contract-visible change to what the host wraps against, not a local tweak. Fallback wrapper also assumes one width per run.
5. **Height/clearance + intrinsics.** Float containment only under BFC (CSS2 §9.5); `clear` reads band bottoms. Intrinsic paths (`preferredBorderWCore` `:1511`) consume `blockFlowTokens` and need float-aware contributions to stay consistent.

Verdict: medium-sized feature (est. 300-500 lines engine+resolver+assembly+tests), not localized. A partial implementation (placement without shortening or vice versa) yields wrong-but-plausible geometry no current test can catch, since every expected geometry assumes in-flow floats.

### Table: contract-first feature

1. **Enum + resolver (out of scope).** `DISPLAY` 9+ values belong in `audit/src/air-contracts/style-contract.mjs` (appending values keeps 80-word stride, but contract + lockstep tests are another scope); resolver map + UA defaults (`<table>/<tr>/<td>`) also resolver-side.
2. **Algorithm.** Anonymous-box fixup (CSS2 §17.2.1), auto column distribution (§17.5.2, iterative), row height = max cell, colspan/rowspan distribution, caption, border model (`collapse`/`separate`, `border-spacing`, `empty-cells`). Nearest machinery is grid tracks (`layoutGrid` `:3547`) but table auto-layout semantics differ (content minima, span distribution order) — est. 400-700 lines.
3. **Interactions.** Cell margin/border collapse, cell `vertical-align`, % widths vs indefinite table width during auto layout — each needs probes.

Verdict: table display is contract-first and multi-mission. First step: enum + resolver mapping keeping unknown→BLOCK for unlaid values; then `layoutTable` beside `layoutFlex`/`layoutGrid` as its own mission.

## Already correct (verified, no change)

| Area | Evidence |
|---|---|
| Unknown display (incl. future table-* numerics) → deterministic block flow | `js-layout.mjs:835-839`; m658 tests 99/-1/1.5/12345 |
| `display:contents` (8) pinned inline-level behavior | m658 CONTENTS pin |
| float/clear fields ignored without side effects (documented stub) | `js-layout.mjs:92-93`; m658 stub pin; probes P1/P3/P5 |
| Baseline health | `node --test "test/air-layout/**/*.test.mjs"` → 420/420 exit 0 (# grep count 420 pass / 0 fail also recorded); zero src changes this mission |

## Recommended follow-up scopes (in order)

1. **A (contract+resolver):** table-* `DISPLAY` values + resolver map + UA defaults; engine keeps unknown→BLOCK or maps table/row/cell→BLOCK documented. Scope: `audit/src/air-contracts/**`, `audit/src/air-style/**` + tests.
2. **B (float/clear):** `getFloatClear` side channel mirroring `getVerticalAlign`; float token + blockification; band tracking; per-line widths into `layoutInlineRun`/`measureTextRun`; clear push-down; intrinsics. Spans air-layout+air-style+air-assembly; needs own research on the measurer contract.
3. **C (table algorithm):** `layoutTable` in js-layout (anonymous fixup, auto columns, row heights, caption, spans, border-spacing subset), gated on A.

## Directed tests

- Baseline (unchanged src): `node --test "test/air-layout/**/*.test.mjs"` → 420/420 exit 0, run before and after (zero src diff).
- Probes: `audit/out/m686-air-layout/probe.mjs` (P1-P5; P2 = 52x10px text in 300px container).
