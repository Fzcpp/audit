# M632 Air Platform wx Shim Followup Gaps

Scope: `audit/src/air-platform/**` read against the wx host surface in
`audit/src/platform/wx/**` and the `AirHostPlatform` contract
(`src/air-contracts/platform-contract.mjs`, 13 methods). Prior survey:
`audit/out/m619-air-platform/report.md` (P1-P6 fixed consumer-side;
P7/P8/P10 producer-side, F1-F3 follow-ups).
Baseline: `node --test` over the 10 `test/air-platform/*.test.mjs`
files = 148/148 exit 0 (Node v24.15.0, this worktree).
Evidence layer: L1 (pure Node mocks) for every fix; no L3/L4 claim.
All line refs are `src/air-platform/browser-host.mjs` unless named.

## Confirmed gaps

| # | Gap | Location | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | wx fs error text loss: `readFileSync` throws plain `{errMsg,errCode}` objects on real wx (and the shim's own `fsError`, `wx-env.mjs:270`), but the catch reads only `err.message` -> `"[object Object]"`. The `errCode` is dropped too. | `:479-480` | Medium | Yes — fixed: message from `message`/`errMsg`/`String(err)`, `errCode` appended when present and not already in the text; cause preserved |
| G2 | Transport rejection passes raw: `env.fetch` rejecting (real `TypeError: Failed to fetch`) or `res.arrayBuffer()` rejecting propagates unwrapped, unlike the fs path which already wraps as `fetch failed for <url>: <msg>`. Callers cannot rely on one shape. | `:488`,`:494` | Medium | Yes — fixed: both wrapped as `BrowserHost: fetch failed for <url>: <msg>` with `.cause`; non-`Error` rejections stringified, never rethrown raw |
| G3 | `decodeImage(url)` fetch leg is unwrapped for the same reason, and the `createImageBitmap` leg leaks host errors verbatim; shapes differ from the `ok===false` branch right above. | `:447`,`:462` | Medium | Yes — fixed: fetch/blob/arrayBuffer legs wrapped as `decodeImage fetch failed for <url>: <msg>`; bitmap leg wrapped as `decodeImage createImageBitmap failed for <input>: <msg>`; `cause` preserved |
| G4 | Zero-size decode accepted: `normalizeDecoded` accepts any finite width/height, so a wx image that fires `onload` with 0x0 (e.g. empty/broken src, `wx-env` ShimImage leaves 0/0), or a bitmap decoder returning 0-size, resolves as success and uploads a degenerate texture downstream. | `:369-383` | Medium | Yes — fixed: width/height must be `> 0`; message now `decoded image has no positive numeric width/height` (no test pinned the old text) |
| G5 | wx binary decode strands: URL path fixed in M619, but binary input without `createImageBitmap` still fail-fasts even when `wx.createImage` exists (a byte fallback needs a URL/data-URI seam, which is a producer-side `platform/wx` concern, M619 F3). | `:434-441` | Low | No (producer side) — message now names the tried wx backend; the decode itself stays fail-fast by design. Real fix belongs to `platform/wx` (F3) |
| G6 | ResizeObserver co-existence: `onResize` picks exactly one backend by first match. A broken/hostile `ResizeObserver` whose constructor or `observe()` throws aborts subscription instead of trying window-resize, then `wx.onWindowResize`. Boot code (`air-web-boot/boot.mjs:3314`) already carries a fallthrough comment for this shape. | `:571-583` | Low | Yes — fixed: constructor/`observe` throw falls through to the next backend; if all fail, the original RO error is rethrown (no silent swallow). If the RO callback fires synchronously during `observe()` and the consumer throws, that now also falls through — acceptable, RO callbacks must not throw |
| G7 | `onInput` throws on window-less wx envs even though the canvas leg could subscribe alone; keyboard goes through `env.window` only. wx has no keyboard events, so a wx `onInput` should degrade to canvas-only instead of failing outright. | `:531-534` | Medium | Yes — fixed: canvas-only subscription when `env.window.addEventListener` is absent/non-function; unsubscribe tolerates absent `removeEventListener` (already guarded). Browser shape unchanged |
| G8 | Document shim completeness: `createDocumentShim` only forwards an injected `env.createDocument` factory; with neither arg nor env factory it throws `TypeError`. No producer exists in `src/` (grep: zero `.createDocumentShim(` callers; the real `VirtualDocument` lives in `src/air-vnode/document.mjs:559`, out of scope and a would-be import cycle). The contract (`platform-contract.mjs:22`) promises `() => object`. | `:631-639` | Medium | No (producer side) — wiring the air-vnode factory is an `air-vnode`/`air-assembly` scope decision, not localized here. Documented; `createDocumentShim` keeps its fail-fast and the host reference it passes is unchanged. Follow-up scope proposed below |
| G9 | Disposal: the host has no `dispose()`; subscriptions can only be dropped one-by-one by callers. `air-web-boot/boot.mjs:2793-2799` already probes `host.dispose()`/`host.close()` best-effort on teardown, so an additive method is picked up for free; `air-assembly` dispose (`assembly.mjs:1061`) never touches the host. Glyph cache/font registrations have no release either. | `:659-676` (host object) | Medium | Yes — fixed additively: `host.dispose()` cancels frame ids handed out by `requestFrame`, unsubscribes every live `onInput`/`onResize` subscription, clears the glyph rasterizer cache, and is idempotent (`{disposed, alreadyDisposed}`). NOT a contract method: `PLATFORM_METHODS` consumers unaffected; post-dispose calls fail fast with a clear error on the subscription/frame paths |
| G10 | Glyph rasterizer wx order: `env.createCanvas()` is tried before `wx.createOffscreenCanvas()` (`browser-glyph-rasterizer.mjs:88-93`), and `env.createCanvas` on a wx host IS the screen-canvas factory (first call returns the screen canvas). M619 fixed the wx-namespace order but not the `env.createCanvas` leg. | `browser-glyph-rasterizer.mjs:88` | Low | No — reordering changes behavior for browser envs that legitimately inject `env.createCanvas`; the safe reorder needs a screen-vs-offscreen discriminator on the producer side (`platform/wx`). Documented as follow-up |

Non-gaps re-verified (unchanged from M619, no action): `res.ok===false`
strictness (M591 regression guard), viewport per-axis wx fallback,
wx rAF/cAF, wx `onWindowResize` payload mapping, `document` ->
`realDocument` -> `createCanvas` screen-canvas chain, wasm loading
absence (producer-owned), `now()` `Date.now()` fallback (M619 P7).

## Fixes applied (G1-G4, G6, G7, G9 — consumer-side, additive)

All in `src/air-platform/browser-host.mjs`; no signature changes:
`fetchBytes`/`decodeImage` still return `Promise<Uint8Array>` /
`Promise<{image,width,height}>`, `onInput`/`onResize` still return
unsubscribe functions, `createDocumentShim` untouched.

- G1/G2: one `describeError(err)` helper (`message` -> `errMsg` ->
  `String`) and one `wrapFetchError(url, err)` producing
  `BrowserHost: fetch failed for <url>: <msg>` (+ ` (errCode N)` for
  wx fs shapes) with `.cause`. Applied to the fs catch (replacing the
  `err.message`-only read), the `env.fetch` await, and `arrayBuffer()`.
- G3: `wrapDecodeError` for the URL fetch leg
  (`decodeImage fetch failed for <url>: <msg>`), the blob/arrayBuffer
  awaits, and the `createImageBitmap` await
  (`decodeImage createImageBitmap failed ...`). The `ok===false`
  message text is unchanged.
- G4: `normalizeDecoded` requires `width > 0 && height > 0` in both
  branches; zero/negative sizes reject.
- G6: RO construction/observe failures fall through to window-resize,
  then wx; the first RO error is rethrown only if every backend fails.
- G7: `onInput` subscribes canvas-only when the window leg is absent.
- G9: subscription/frame registries on the host closure;
  `host.dispose()` releases them, clears the glyph cache, and blocks
  new `onInput`/`onResize`/`requestFrame` with `BrowserHost has been disposed`.
  `cancelFrame` after dispose is a no-op (teardown races).

## Verification

- Directed: `node --test test/air-platform/*.test.mjs` = 156/156
  exit 0 (148 pre-existing + 8 new in `wx-shim-followup.test.mjs`),
  Node v24.15.0. (Directory glob, not the bare directory path.)
- Adjacent: `test/air-assembly` failures/render/images + `test/air-web-boot`
  resize-skip/image-resources/pipeline/real-assembly = 104/104 exit 0.
- Mutation teeth: restoring `browser-host.mjs` to HEAD turns all 8 new
  tests red (exit 1); restoring the fix returns to 8/8 green.
- Edge matrix: `{errMsg,errCode}` throw; `errCode` null/non-numeric;
  non-Error fetch rejection; `arrayBuffer()` rejection; zero-size
  decode on both bitmap and wx-image legs; RO ctor throw + RO observe
  throw + all-backends-fail rethrow; window-less `onInput`;
  dispose idempotency, dispose-unsubscribes-all, post-dispose fail-fast.
- Backward compat: browser-branch messages byte-identical
  (`ok===false` texts, `requires env.fetch` texts);
  `WEBGL2_CONTEXT_ATTRIBUTES` untouched; no `node:` imports added.

## Proposed follow-ups (not localized / producer side)

- F1 (G8): `air-vnode`/`air-assembly` — provide a `createDocument`
  factory seam (or inject `env.createDocument`) so `createDocumentShim()`
  with no argument returns a real virtual document on wx hosts.
- F2 (G5): `platform/wx` — byte-input image decode seam (data-URI or
  temp-file path) shared with the image bridge; consumer stays fail-fast.
- F3 (G10): `platform/wx` — tag offscreen canvases so the glyph
  rasterizer can prefer them over `env.createCanvas()` safely.
