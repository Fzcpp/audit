# M692 air-texture remaining gaps from M676 report

Scope audited (read-only except `src/air-texture/**`, `test/air-texture/**`, `out/m692-air-texture/**`):
5 sources (`texture-manager`, `glyph-page`, `image-registry`, `image-resource-uploader`, `index`),
15 test files, callers in `src/air-font/glyph-atlas.mjs`, `src/air-assembly/texture-pipeline.mjs`,
`src/air-web-boot/boot.mjs` (comments only). M676 report: `audit/out/m676-air-texture/report.md`
(F1-F9). Baseline (worktree wt-692, pure Node v24.15.0, no Chrome/cargo/npm install):
`node --test test/air-texture/*.test.mjs` = 173/173 pass, exit 0 【代码实证】.

## What M676 already closed (verified in current source)

- F1 origin stability, F2 `updateImageTexture` explicit pin, F3 `maxTextureBytes` forwarding,
  F4 uploader byte/error metrics, F5 `texture-manager.getBudgetStats()` — all landed
  (`image-resource-uploader.mjs:248-251,426-433,461-497,798-801,892-917`;
  `texture-manager.mjs:667-678`) and pinned by `m676-followups.test.mjs` + `atlas-eviction-metrics.test.mjs`.
  No regression found; probes P1-P4 below do not re-report them.

## Remaining gaps after M676 (all 【代码实证】 unless noted)

### 1. Eviction policy correctness — glyph atlas (out of scope, no-code here)

| ID | Gap | Severity | Fixable in scope |
|---|---|---|---|
| G1 | `air-font/glyph-atlas.mjs:555-567,572-578` LRU victim scan is O(pages x glyphs): `pageOldestUse` rescans all glyphs per candidate page on every eviction. | medium perf | No — `src/air-font/**` outside scope; needs per-page oldest-use index |
| G2 | `glyph-atlas.mjs:580-598` `clearDynamicPage`: `staleKeys.includes` per alias O(stale x aliases), `placements.indexOf+splice` per glyph O(stale x placements). | medium perf | No — same scope; needs Set + placement map |
| G3 | `glyph-atlas.mjs:663-665,676-681` `lookupRecord` linear codePoint scan per miss; `hasGlyph` bumps `lastUsed` so read-only checks perturb LRU order (header 9-37 promises has/get parity, not neutrality). | low-med | No — same scope; needs codePoint index + non-touching probe |

In-scope half: uploader/texture-manager have NO automatic eviction by design (explicit lifecycle,
`image-resource-uploader.mjs:72-93` header; `maxEntries` fail-closed 434-441). Adding LRU/TTL eviction
would break that contract and pinned cap tests — documented no-code (M676 F7 stands).

### 2. Defrag prototype — no-code decision (unchanged from M676 F8)

`glyph-page.mjs:66-94` shelf `alloc` returns bare `{x,y}` (93), `blit` takes independent `{x,y}`
(96-137), no per-rect free list, no token/generation. Callers bake UVs from `{x,y}`; compaction or
rect reuse would ABA-corrupt live quads. A safe defrag needs a handle-based API (breaking change,
multi-module) — out of localized bounds. Confirmed by probe P2: `blit` silently overwrites an
allocated rect and `getStats` is blind to it (see G6 fix below for the metrics half only).

### 3. Metrics completeness — two localized gaps FIXED additively in M692

| ID | Gap | Severity | Fixable in scope |
|---|---|---|---|
| G4 | `image-registry.mjs` (whole file) has NO stats API: no live/cumulative counts, no per-state breakdown, no error-code counts. Probe P1: `typeof reg.getStats === 'undefined'`. Failed loads cache the rejected promise forever (175-178, pinned `image-registry.test.mjs:119-136`), invisible without metrics. | low-med | Yes — additive `getStats()` (no existing shape to break); done in M692 |
| G5 | `texture-manager.mjs:640-678` `getStats`/`getCumulativeStats` key sets are exact-shape pinned (`texture-manager.test.mjs:25-27`, `atlas-eviction-metrics.test.mjs:74-84,108-110`); M676 `getBudgetStats()` closed the headroom half. Remaining: no per-format or refcount histogram — would need a new additive method, deferred (no caller need demonstrated). | low | Deferred — no pinned-shape-safe caller demand |
| G6 | `glyph-page.mjs:96-137,156-174` `blit` is invisible in `getStats()`: `allocated`/`allocatedPixels` count only `alloc()` (header 153-155 admits occupancy under-reports). Probe P2: overwrite blit leaves stats identical. | low | Yes — additive `blits`/`blitBytes` counters; done in M692 |

Fixed shapes: `image-registry.getStats()` returns `{ resources, states: {registered,loading,ready,error},
loads, loadErrors, releases, errorCodes }` (counts live states by scan; `loads` counts `startLoad`
calls incl. retries after `registerResource`, `loadErrors` counts settled rejections, `errorCodes`
groups `entry.error.code` or `'UNKNOWN'`). `glyph-page.getStats()` gains `blits` (successful blits
only) and `blitBytes` (sum `w*h*channels`); failed/throwing blits never counted; `clear()` resets both.

### 4. Page pool interactions — bounded, no-code except confirmation

| ID | Finding | Severity | Fixable in scope |
|---|---|---|---|
| G7 | `image-resource-uploader.mjs:289-293` `allocatePage` lowest-free scan is O(live pages) per new entry, bounded by `maxEntries` (default 256) — acceptable, but worst case O(n^2) fill under churn. Probe P3 confirms reuse: freed 65536/65539 -> next upload reuses 65536, `stats.pages` stays sorted/bounded. | low | No change — bounded by cap; free-list would add state for no measured need |
| G8 | `air-assembly/texture-pipeline.mjs:382-383` `createImageTexture` returns existing entry for a page without comparing src/dims/content (M676 F9, re-verified at current lines 382-383). Uploader side is correct (fingerprint dedupe 397-403, page reuse pinned `atlas-eviction-metrics.test.mjs:149-178`). | medium | No — `src/air-assembly/**` outside scope; follow-up owned there |
| G9 | `image-registry.mjs:84-121` unbounded distinct resourceIds (no cap, no eviction); failed entries retained until re-register/release. Zero production callers (`src/`+`tools/` grep: only self + `boot.mjs:184,702` comments). | low | No-code — dead-simple explicit lifecycle matches uploader contract; G4 stats now make growth observable |

## Phase 2 fixes landed (M692, additive / contract-preserving)

1. G4 `image-registry.mjs`: additive `getStats()` + internal `loadCount`/`loadErrorCount` counters
   (incremented in `startLoad` run()/catch paths only; cached-promise replays via `load()` 175-177
   do not double count). No signature or behavior change; `getState`/`getError`/`has` untouched.
2. G6 `glyph-page.mjs`: additive `blits`/`blitBytes` in `getStats()`; incremented only after a blit
   fully writes (after the copy loop, line ~136); `clear()`/`reset()` zero them. `alloc` return
   `{x,y}`, `blit` validation, pixel layout all unchanged.

Evidence: pure Node unit tests only 【代码实证】 (`m692-gaps.test.mjs`, 9 tests). No Chrome/cargo/npm.
Directed run: `node --test test/air-texture/*.test.mjs` expected 182/182 exit 0.

## Follow-up scopes (outside M692)

- `src/air-font/**`: G1/G2/G3 (per-page oldest index, Set-based clear, codePoint index, neutral `hasGlyph`).
- `src/air-assembly/**`: G8 (`createImageTexture` page-collision spec check).
- Cross-module design only if ever needed: opt-in eviction (F7/G7) and handle-based defrag (F8/G2-half).
