# DOMP0FUZZ (`tools/air-dom-stress-fuzz/`)

Deterministic randomized DOM / CSS / event differential fuzzer comparing the original Chrome DOM against `audit`'s `VirtualDocument` via `tools/browser-adapter/build-game-adapter.mjs`.

## How the two arms execute the exact same script

- Fixture: `fixture/index.html` + external `fixture/app.js` + `fixture/styles.css` + `fixture/lowpoly.json`.
- Original arm: `/orig/` serves `fixture/` directly in Chrome.
- Audit arm: `buildGameAdapter` builds `fixture/` once per run into `<out>/adapter-build/`, serving `<out>/adapter-build/` at `/audit/` (`/audit/fuzzsite/index.html` is the AIR1 adapter host page and `/audit/__engine/` is the shared engine bundle).
- `app.js` is a plain page script with zero `node:` imports and no `TextEncoder`/`TextDecoder`. It attaches `__fuzzReset`, `__fuzzLoadSteps`, `__fuzzRunRange`, `__fuzzCollect`, `__fuzzRunBatches` and `__fuzzPing` to `document.defaultView || window`.
  - In the original arm, that is the real page `window`.
  - In the audit arm, the webhost evaluator shadows `window` and `document` with the VirtualDocument's virtual window, so `__fuzz*` live on that virtual `window`.
- Bridge to CDP without modifying `src/` or `build-game-adapter`:
  - `harness.mjs` injects a pre-document script into the real page that wraps `console.info` and records the second argument to `window.__domFuzzTarget` when `arguments[0] === '__DOMFUZZ_BIND__'`.
  - `app.js` ends `reset()` with `console.info('__DOMFUZZ_BIND__', document.defaultView || window)`.
  - The webhost console proxy forwards raw arguments to the real page `console.info`, so `window.__domFuzzTarget` becomes the virtual `window` in the audit arm and the real `window` in the original arm.
  - CDP `Runtime.callFunctionOn` invokes `this.__fuzzReset()`, `this.__fuzzLoadSteps(json)`, `this.__fuzzRunBatches(batch)` on that object handle, identically on both arms.

## Running

```sh
node --max-old-space-size=1536 tools/air-dom-stress-fuzz/run-fuzz.mjs --seeds 1,2,3 --steps 120 --batch 15 --out out/dom-fuzz --shrink-max-evals 12 --max-ms 220000
```

- `--out` is mandatory; missing `--out` or any path targeting a `reports` directory (case-insensitive after `.`/`..` normalization) is refused with exit code 2 and writes nothing.
- Browser discipline: one headless Chrome instance, one `acquireBrowserSlot` from `tools/air-demo/run-headless.mjs` (slot 1, `chrome.lock` refused), sequential execution of orig and audit on two page targets, `taskkill /F /T` process-tree cleanup, HTTP server close and slot rename release in `finally`, temporary Chrome profile removal. Summary carries `windowValid: false` and `windowValidReasons: ["development-slot-window-no-chrome-lock"]`.
- Outputs under `--out`: `summary.json`, `mismatches/seed-<S>-original.json`, `mismatches/seed-<S>-minimized.json`, `adapter-build/`.
- Exit codes: `0` = all seeds `ok:true` and no arm errors; `1` = differential failures / arm errors / abort; `2` = usage refusal.

## Comparator (`compare.mjs`)

- Box tolerance: `0.5px` default (never relaxed). Non-finite / null rect components are counted in `unmeasured`, never coerced to 0; `maxBoxDeltaPx` is `null` when no valid box sample exists.
- Computed style: 16 keys (`display`, `position`, `color`, `background-color`, `font-size`, `line-height`, `margin-top`, `margin-left`, `padding-top`, `padding-left`, `border-top-width`, `border-top-style`, `opacity`, `transform`, `flex-direction`, `z-index`), compared after trim + lowercase + whitespace collapse. Keys are kebab-case because native `CSSStyleDeclaration.getPropertyValue` ignores camelCase names.
- Structure (`parentFuzzId`, `tag`, `childElementCount`), `ownText`, `domOrderIds` (sibling-order sensitive), exact per-batch event log order, node presence (`missing-node`), `skippedSteps` presence, and `errors` (execution exceptions — never treated as consistency, even if identical on both arms).
- Fail-closed on missing sides, missing/empty `batches`, or mismatched batch counts (`unmeasuredTotal > 0`).
- `shrinkFailingSequence(steps, predicate, { maxEvals = 30 })`: pure synchronous deterministic ddmin, returns `{ minimizedSteps, evalsUsed, verified, note }` where `minimizedSteps` is the last verified reproducing subsequence.

## Findings notes

- Inline style writes use `el.style.setProperty(kebabProp, value)` (`''` clears); native CSSOM requires kebab-case names for `setProperty`/`getPropertyValue` and audit's Rust inline kernel accepts the same names.
- Computed width/height are intentionally not among the 16 style keys because native Chrome resolves `getComputedStyle(el).width` to used px while audit's computed-style shim reports `auto` for unset width; geometry is compared through `getBoundingClientRect`.
- Baseline (0-step) comparison is recorded in `summary.json` and baseline mismatch signatures are excluded from the shrink failure predicate so shrink finds steps that introduce *new* divergences.
