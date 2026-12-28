# M679: Air layout follow-ups from M658 report

Scope: `audit/src/air-layout/**`, `audit/test/air-layout/**`, `audit/out/m679-air-layout/**`.
Evidence: pure Node probes (`node` v24.15.0 on host; code uses Node 20 syntax only), read-only
callers in `air-style`, `air-contracts`, `air-assembly`, `air-web-boot`, `air-font`, plus CSS
scans of `games/*`. No Chrome, no cargo, no npm install. All findings are static-code or pure-Node
probed facts (`【代码实证】`); no browser dynamic re-run. Line refs are to
`audit/src/air-layout/js-layout.mjs` post-fix unless marked `pre-fix` (`HEAD` `76c760dc`).

## M658 baseline already verified

M658 (`848713b7` + `cec0684f`, both ancestors of `HEAD` `76c760dc`) landed `getVerticalAlign`
hook + style-field channels and unknown `DISPLAY` -> `BLOCK` normalization in `readStyleSnapshot`
(`js-layout.mjs:832-839`, `:1705-1765`). Pre-fix baseline on this branch: `node --test
test/air-layout/*.test.mjs` = 402/402 pass, exit 0 (`【代码实证】`). Pins that block certain
changes: M605 guard (`m605-deferred-gaps.test.mjs:337-345`, undeclared `vertical-align` stays
top-aligned) and M658 pins (`m658-vertical-align-display.test.mjs:318-336` pin `CONTENTS` as
inline-level with `w=100` honored and `float` string fields ignored).

## Confirmed gaps — vertical-align baseline multi-line / text-top edges

| # | Gap (pre-M679 state) | Evidence / location | Severity | Fixable in M679 scope? |
|---|----------------------|---------------------|----------|------------------------|
| V1 | `text-top` after a multi-line text used the multi-line text's **first-line** `top` (`top: y` at pre-fix `:1862`), pulling an item on the tail line back to `y = 0` on top of line 1. Probe: width 45, `text('abcdefghij')` (3 lines y=0/20/40) + 20x10 box with `va='text-top'` placed box at `(20,0)` overlapping line 1 (`[0,0,40,20]`). Element `va='top'` had the same pull to line 1 (`rowTop = lineItems[0].lineTop`, pre-fix `:1776`) after `itemBaseY` had advanced to the tail row (`40`). | `js-layout.mjs:1794-1806`, text `lineItems` entry `:1878-1890` (pre-fix `:1765-1788`, `:1858-1866`) | High when `va` is declared (overlaps earlier wrapped lines); none in undeclared path (`dy = 0`). | **Yes — fixed**: text `lineItems` entry records `top = placedLast.y` and `multiLine`; `textTop` uses those tops (fallback `currentRowTop = itemBaseY`); `top` aligns to `currentRowTop`. Single-line cases unchanged (`itemBaseY == rowTop`). |
| V2 | `vertical-align` on a **multi-line text item itself** shifted its whole `lines` array as one monolithic box (`shiftRecords` over `startIdx..endIdx`), e.g. `va='bottom'` moved all wrapped lines down by 60px while `cursorX`/`itemBaseY` stayed at the old tail, putting line 1 at `y = 60` beside/over the tail sibling's line. | `finishLine` loop `js-layout.mjs:1798-1811`, `createTextBox` `:1391-1420`, single-line-only M658 pins `m658-vertical-align-display.test.mjs:196-222` | Medium when multi-line text has an explicit `va` and a taller sibling. | **Yes, localized guard — fixed**: multi-line text entries (`li.multiLine`) are not shifted as a single box, keeping their wrapped-line order intact. Per-fragment text alignment needs multi-fragment inline boxes (F1 below). All M658 single-line text-shift tests stay green. |
| V3 | Empty / whitespace-only `verticalAlign` strings on `record`, `node.style`, `pseudoVerticalAlign`, `node.verticalAlign`, or empty `cssText` declarations (`vertical-align: ;` or `vertical-align: !important`) set `value = ''` and **shadowed all later channels including `getVerticalAlign`**, then normalized to `null` (undeclared). Probe: `node.style.verticalAlign = ''` + hook `'baseline'` gave `y = 0` instead of `10`. String `node.style` (`'vertical-align: middle'`) and `!important` on `verticalAlign` fields / hook returns were also ignored. | `verticalAlignOf` / `normalizeVerticalAlignValue` `js-layout.mjs:1692-1765` (pre-fix `:1688-1747`); contrast `marginAutoOf` (`:660-705`, `:788-818`) which supports string `node.style` and skips empty values | Medium (`style.verticalAlign = ''` is how JS clears an inline style; it would silently disable an engine-level hook). | **Yes — fixed**: `cleanVerticalAlignString` strips `!important` and rejects empty results per channel so fall-through continues; string `node.style` supported; last non-empty `cssText` declaration wins; `!important` stripped uniformly in `normalizeVerticalAlignValue`. Undeclared still maps to `null` (M605 guard intact). |
| V4 | `top` uses `li.top` (border-box top) without subtracting `marginTop` (`dy = currentRowTop - li.top`), so `va='top'` with `marginTop: 6` puts margin-box top at `-6` above the line top; `middle` centers `top..marginBottom` (matches M658 margin-box pin `y = 2` for `mt=4, mb=6, h=10`). | `js-layout.mjs:1803-1805`, M658 test `:239-253` | Low. | **No (kept)** — changing `top` margin-box math is not needed for multi-line edges and risks divergence with M658's `middle` margin-box convention; documented. |
| V5 | No real font baseline: `baseline` = max text bottom (`textBottom`), no-text fallback = first item bottom. A 50px inline-block with `va='baseline'` beside 20px text moves to `y = -10` (`dy = 20 - 50`); after a 40px block sibling (`y = 0..40`) and inline text (`y = 40..60`) it lands at `y = 10`, overlapping the preceding block by 30px (probed M4). Also `text-top` equals line-box top (`currentRowTop` / `li.top`), not font ascent top. | `finishLine` `baseline` (`js-layout.mjs:1792`); `normalizeMeasured` (`:1040-1064`) carries only `width/height/lines`; `air-assembly/font-engine.mjs:699-703` drops `layoutText`'s `baselineY` (`air-font/text-layout.mjs:15`) | Medium for `baseline` keyword (approximation explicitly pinned by M658 tests `:32-80`), Low for undeclared (M605 guard). | **No** — changing baseline to non-bottom breaks M658 pins. True fix needs `measureTextRun` baseline pass-through (`baselineY`) and cross-container baseline rules; see I2/F2. |

## Confirmed gaps — float / clear (research-first)

| # | Gap | Evidence / location | Severity | Fixable in M679 scope? |
|---|-----|---------------------|----------|------------------------|
| FL1 | `float` / `clear` completely unimplemented: no `FLOAT`/`CLEAR` slots in 80-word `STYLE_U32`; `resolver.mjs` keeps `float`/`clear` in internal `entry.effective` (probed `effective.get('float') === 'left'`) but exposes **no public accessor** (`StyleResolver` public getters: `getFlexBasis`, `getMarginAuto`, `getGridStyle`, `getBackgroundLayers`, `getAnimationStyle`, `getBoxExtras`, `getPseudoContent` — none for float/clear). `air-layout` checks `position` only (`blockFlowTokens:1449-1492` special-cases `ABSOLUTE`/`FIXED` and `isBlockLevelDisplay`; `layoutBlock:1927-2024` has no float band; `layoutInlineRun` measures text once against full `ctx.width` at `:1824`). | `style-contract.mjs:27-30, 126-207`; `resolver.mjs:340-350, 2700-2850`; `js-layout.mjs:1449-1492, 1824, 1927-2024` | Medium for legacy CSS; **Low for audited game corpus**: 0 `float:`/`clear:` declarations across all 10 `games/*` CSS/HTML/JS/TS sources. | **No** — real float needs (1) resolver side getter + `side-records` schema, (2) `air-assembly/layout-options.mjs` hook adapter (only `getGridStyle`/`getFlexBasis`/`getMarginAuto`/pseudo hooks are forwarded today), and (3) `layoutBlock` float bands + `layoutInlineRun` position-dependent line shortening (measure cache is keyed only by `maxWidth`, `:1036-1038`) + `clear` push + BFC containment. A partial opt-in float without those would violate CSS invariants and break the M658 stub pin (`m658-vertical-align-display.test.mjs:328-336`). |

## Confirmed gaps — unknown display continuation

| # | Gap | Evidence / location | Severity | Fixable in M679 scope? |
|---|-----|---------------------|----------|------------------------|
| D1 | Unknown numeric `DISPLAY` in non-`Uint32Array` `u32` arrays (fractional, negative, >8, `NaN`, `Infinity`, strings) normalizes to `BLOCK` in `readStyleSnapshot` (`:832-839`). All consumers go through `getSnapshot` (0 raw `u32[DISPLAY]` reads in `src/air-layout`): `blockFlowTokens`, `preferredBorderWCore`, flex/grid item builders (`:2147`, `:3044`), `layoutElement:3708`. Unknown display inside flex/grid becomes a block-level item; unknown display on `::before` pseudo `StyleRecord` also becomes block-level (probed: `display: 99` pseudo flushes host inline run and stacks at `y = 10`). | `js-layout.mjs:832-839, 1449-1492, 2147, 3044, 3708` | Low (deterministic, safe). | **Already handled by M658; pinned by M679 tests** for plain-array `u32` slots and verified by probes on pseudo/flex paths. |
| D2 | **End-to-end resolver gap**: `air-style/resolver.mjs:340-350` maps only `none..contents` (`0..8`); `table`, `inline-table`, `table-row`, `table-cell` and unknown strings skip `ENUM_SLOTS` writes (`resolver.mjs:2177-2184`), leaving fresh `createStyleRecord()`'s default `DISPLAY.BLOCK` (1) (probed: `display: table` -> `u32[0] === 1`, `table-cell` -> 1). So through `StyleResolver` real `display: inline-table` / `table-cell` never produces an unknown numeric code — they already become `BLOCK` at the resolver. `display` strings on `node.style` are also not read by `js-layout` (numeric slot only). | `resolver.mjs:340-350, 1932, 2177-2184`; `js-layout.mjs:835-837` | Medium for table markup; **Low in game corpus**: 0 `display: table*` declarations across `games/*`. | **No (in `air-style`/`air-contracts`, outside scope)** — air-layout's unknown -> `BLOCK` is a sound second line of defense. |
| D3 | `DISPLAY.CONTENTS` (8) is preserved and treated as an inline-level token (`isBlockLevelDisplay:239` excludes it) with its own `LayoutBox` and `width` honored. | `js-layout.mjs:239-241, 1449-1492`; pinned by `m658-vertical-align-display.test.mjs:318-326` and `LAYOUT_SPEC.displays` (`:206`, `'CONTENTS-as-inline-level'`) | Medium vs CSS spec; Low current impact. | **No** — explicitly pinned by M658 tests and `LAYOUT_SPEC`; flattening changes `LayoutBox` output contract (F4). |
| D4 | M658's `display: 1.5` test passes via `>>> 0` truncation, not via the `Number.isInteger` guard: `helpers.mjs:155` calls `writeStyleU32` (`style-contract.mjs:375` `value >>> 0`), so `1.5 >>> 0 = 1 = DISPLAY.BLOCK`, and `NaN >>> 0 = 0 = DISPLAY.NONE`. Real `Uint32Array` slots can never hold non-integers or `NaN`. | `style-contract.mjs:370-376`, `helpers.mjs:155`, `m658-vertical-align-display.test.mjs:308-316` | Low (outcome for `1.5` is still `BLOCK`). | **No code needed** (outcome identical); documented for test-accuracy honesty. |

## Cross-module integration gaps (out of M679 scope — highest real impact)

| # | Gap | Evidence | Owner scope |
|---|-----|----------|-------------|
| I1 | **`getVerticalAlign` is never wired into the resolver/assembly pipeline.** `air-assembly/layout-options.mjs` (`createResolverLayoutHooks` `:230-370`, `buildLayoutCallContext` `:397-425`) forwards `getGridStyle`, `getRootFontSize`, `getFlexBasis`, `getMarginAuto`, pseudo hooks — not `getVerticalAlign` — and `StyleResolver` has no `getVerticalAlign` accessor (`vertical-align` sits only in private `entry.effective`; `getBoxExtras` `:1759-1835` does not include it). `air-web-boot/boot.mjs:2636-2641` passes only `getStyleRecord` + `measureTextRun` to `engine.layoutTree`. So in a real mount, `vertical-align: middle` from `games/fruit-ninja/styles.css:71` or `games/sheep-sheep/styles.css:48,103` never reaches `js-layout` and stays top-aligned. Game CSS scan found 5 `vertical-align` declarations in 4 games: `clash-royale` `.28em` (em length, M658 falls back to baseline), `fruit-ninja` `middle`, `random-dice` `-2px` (length), `sheep-sheep` `middle` x2. | `layout-options.mjs:230-425`, `resolver.mjs:1759-1835, 2700-2850`, `boot.mjs:2636-2641`; game CSS scan | Follow-up spanning `air-style` (`getVerticalAlign(node, pseudoOrOpts)` returning computed string, resolving `em`/`px` lengths to numeric offset or px) + `air-assembly` (`layout-options.mjs` adapter + `assembly.mjs` default hooks) + optional `air-contracts` shape validator. |

## Deferred follow-up scopes (summary for Chief)

- **I1 wiring (highest value, cross-module)**: add `StyleResolver#getVerticalAlign` + `air-assembly` adapter
  forwarding to `layoutTree` (honoring explicit user hooks per `layout-options.mjs` precedence).
  Until then M658/M679 `vertical-align` only fires for direct `layoutTree` hook callers or raw
  `node.style` / `node.verticalAlign` test objects.
- **F1 (multi-fragment inline boxes)** — M605 F5 + V2 root: a text run wrapping across lines should align per
  line fragment rather than as one box. Needs fragment-level layout records, engine-level.
- **F2 (true font baselines + `sub`/`super`/em/px offsets)** — pass `baselineY` from `air-font/text-layout.mjs:15`
  through `air-assembly/font-engine.mjs:699-703` into `measureTextRun` (`lines[].baseline` or `baseline`),
  consume optional baseline in `normalizeMeasured`, and carry numeric offset from I1 channel. Gate behind
  opt-in capability or deliberate contract bump so M658 bottom-baseline pins are updated intentionally.
- **F3 (float/clear)** — resolver `getFloatClear` + assembly hook + `layoutBlock` float bands +
  position-aware inline line-shortening (extend measure cache key beyond scalar `maxWidth`) + `clear` +
  BFC containment. Large, standalone mission; low game-corpus urgency (0 uses).
- **F4 (`display: contents` flattening)** — coordinated unpin of `m658-vertical-align-display.test.mjs:318-326`
  and `LAYOUT_SPEC.displays`; splice children into parent block/flex/grid/intrinsic contexts without a
  wrapper `LayoutBox`.
- **Table algorithm** — `table*` enum/side-table values + row/cell/caption track distribution; 0 game-corpus uses.

## Verification & mutation teeth (M679)

- Baseline (before changes): `node --test test/air-layout/*.test.mjs` -> 402 pass / 0 fail, exit 0.
- After changes: `node --test test/air-layout/*.test.mjs` -> 419 pass / 0 fail (402 + 17 new), exit 0.
  Exact mission command `node --test test/air-layout/**` (bash expands `**` to `*` without
  `globstar`) -> 420 pass / 0 fail (includes `helpers.mjs`), exit 0. Note: bare directory form
  `node --test test/air-layout/` fails with `MODULE_NOT_FOUND` on Node v24.15.0 Windows (exit 1),
  unrelated to code.
- New file: `test/air-layout/m679-vertical-align-followups.test.mjs` (17 tests): channel
  precedence (empty/whitespace/`!important`-only shadowing, camelCase->kebab fallback, cssText ->
  `getPropertyValue` -> node -> hook, string `node.style`, last cssText decl, `!important` strip),
  M605 undeclared zero-offset pin, `top`/`text-top` after multi-line text, multi-line text `va`
  non-monolithic guard, pushed-lines non-overlap with `va` declared, margin-box `middle` pin,
  pseudo `verticalAlign` descriptor/hook, non-typed `u32` unknown display normalization, float stub pin.
- Mutation checks (real exit codes): reverting `js-layout.mjs` to `HEAD` -> new file fails
  (7 pass / 10 fail, exit 1). Targeted single-line mutations on post-fix code all fail (exit 1):
  `middle` delta = 0 (7 fail), remove `li.multiLine` skip (2 fail), `currentRowTop`->`rowTop` (1 fail),
  `hasText` without `!important` strip (1 fail).
- Header/JSDoc updated to match behavior: `js-layout.mjs:75-90` and inline comments in
  `layoutInlineRun`, plus stale `engine.mjs:166` JSDoc corrected ("未声明按 baseline" -> "未声明/空串偏移为 0").
- Hygiene: only `src/air-layout/{js-layout,engine}.mjs`, `test/air-layout/m679-vertical-align-followups.test.mjs`,
  `out/m679-air-layout/report.md` touched; no `node:` imports in `src/air-layout`; LF endings.
