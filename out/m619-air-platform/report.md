# M619 Air Platform wx Shim Capability Parity Study

Scope: `audit/src/air-platform/**` (7 modules) read against the wx host surface
in `audit/src/platform/wx/**` (`wx-env.mjs`, `wx-wasm-loader.mjs`, `wx-entry.mjs`,
`wx-mount-renderer.mjs`) and the `AirHostPlatform` contract
(`src/air-contracts/platform-contract.mjs:7-41`). Baseline directed tests:
`node --test test/air-platform/*.test.mjs` 137/137 exit 0 (before fixes).
Evidence layer for all fixes below: L1 (pure Node mocks); no L3/L4 claim.

Finding shape: air-platform is the *consumer* of host capabilities while
`platform/wx` is the *producer*. Most wx gaps are therefore fixed on the
consumer side (browser-host fallbacks) inside M619 scope; producer-side
changes in `wx-env.mjs`/`wx-wasm-loader.mjs` would be out of scope.

## Confirmed gaps

| # | Gap | Location | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| P1 | `requestFrame`/`cancelFrame` require env/window rAF; wx-only envs (only `wx.requestAnimationFrame`, as in `wx-env.mjs:1064`) throw unavailable | `browser-host.mjs:275-298` (pre-fix) | Medium | Yes — fixed: wx rAF/cAF fallback after env/window |
| P2 | `getViewport` reads only `window.innerWidth/innerHeight/devicePixelRatio`; wx envs throw info via `wx.getWindowInfo()` (`wx-env.mjs:968`) / `getSystemInfoSync()` and return zeros | `browser-host.mjs:259-266` (pre-fix) | Medium | Yes — fixed: falls back per-axis, dpr from `pixelRatio` only when no browser dpr exists |
| P3 | `fetchBytes` requires `env.fetch`; wx has no fetch global and loads package bytes via `wx.getFileSystemManager().readFileSync` (the unit `wx-env.mjs:505` implements) | `browser-host.mjs:369-371` (pre-fix) | Medium | Yes — fixed: readFileSync fallback, same fail-fast messages |
| P4 | `decodeImage` requires `env.createImageBitmap` (absent on wx); wx decodes via `wx.createImage()` (`wx-env.mjs:1002`, async `src`/`onload`) | `browser-host.mjs:338-340` (pre-fix) | Medium | Yes — fixed for URL inputs; binary inputs still fail fast (no src to set) |
| P5 | `onResize` requires ResizeObserver or window resize events; wx uses `wx.onWindowResize` (`wx-env.mjs:1083`) with `offWindowResize` (`wx-env.mjs:127` lists it unsupported, real hosts provide it) | `browser-host.mjs:451-483` (pre-fix) | Medium | Yes — fixed: wx subscribe + `offWindowResize` best-effort unsubscribe, payload-or-requery viewport |
| P6 | Glyph rasterizer wx fallback calls `wx.createCanvas()`, whose FIRST call returns the screen canvas — standalone use before GL init rasterizes onto the screen canvas | `browser-glyph-rasterizer.mjs:89-90` (pre-fix); hazard noted in M591 report | Medium | Yes — fixed: prefer `wx.createOffscreenCanvas({width,height})` (`wx-env.mjs:998`), keep `createCanvas` as last resort |
| P7 | `now()` falls back to `Date.now()` when `env.performance` is absent; wx `performance.now` exists on real hosts but `wx-env` exposes no performance surface — a monotonic clock is not injectable through `env.wx` | `browser-host.mjs:268-273` | Low | No — `Date.now()` fallback is contract-sufficient for non-timing consumers; inject `env.performance` from the host adapter instead of sniffing `wx.*` clock APIs |
| P8 | WebGL context attributes: browser defaults (`alpha/premultipliedAlpha/antialias:false/depth:false/stencil:true/desynchronized/powerPreference`) vs wx renderer attrs (`alpha:false/depth:false/stencil:false/premultipliedAlpha:false`, `wx-mount-renderer.mjs:234-241`). `wx-env` ShimCanvas `getContext(type)` ignores attrs entirely and returns a minimal stub | `browser-host.mjs:32-40`; `wx-env.mjs:304-320` | Low | No (producer side) — attribute *semantics* on real wx hardware cannot be validated by a Node shim ignoring them; consumer already passes validated attrs through. Follow-up in `platform/wx` scope if attr recording is wanted |
| P9 | wasm loader parity: no wasm loading anywhere in `air-platform` (browser path passes `shaperWasmBytes` to assembly, `air-web-boot/boot.mjs:500`); wx path lives in `wx-wasm-loader.mjs` (`instantiateWxWasm`: WXWebAssembly path instantiate + `arrayBuffer()` byte fallback, `ok`-agnostic per docs/07 §4) — complete and correctly placed | grep: zero hits in `src/air-platform/` | Info | No (by design — M591 G8 confirmed, unchanged) |
| P10 | `wx-env` itself lacks `wx.fetch` and `wx.onWindowResize` off-handler: `WX_ENV_UNSUPPORTED_APIS` (`wx-env.mjs:72-162`) contains neither `fetch` (not a wx API at all — real wx games use fs/`wx.request`) nor `offWindowResize` (listed at `:127`) | `wx-env.mjs:72` (whole list) | Low | No (producer side, out of scope) — file it as a `platform/wx` follow-up; consumer fallbacks above work against real-host shapes and the shim's implemented surface |

## Fixes applied (P1-P6, consumer-side, additive only)

All in `src/air-platform/browser-host.mjs` except P6
(`browser-glyph-rasterizer.mjs`). Every fallback is gated on the primary
browser capability being absent, so browser behavior and all exported
signatures are byte-identical when the capability exists:

- `resolveWxApi`/`resolveWxReadFileSync` helpers; `wxImageSrc` strips leading
  slashes for `wx.createImage` package-relative paths.
- `getViewport`: per-axis fallback to `wx.getWindowInfo()` then
  `wx.getSystemInfoSync()`; `pixelRatio` feeds dpr only when no browser dpr
  field exists; throwing info APIs degrade to zeros, never NaN.
- `requestFrame`/`cancelFrame`: `wx.requestAnimationFrame` /
  `wx.cancelAnimationFrame` after env/window, still fail-fast otherwise.
- `fetchBytes`: no `env.fetch` ⇒ `wx.getFileSystemManager().readFileSync(url)`;
  fs errors rethrow as `fetch failed for <url>: <msg>`.
- `decodeImage`: no `createImageBitmap`/`decodeImage` hook and URL input ⇒
  `wx.createImage()` with `onload`/`onerror` wired before `src` assignment;
  `onerror` and invalid sizes reject via the existing `normalizeDecoded` path.
- `onResize`: after ResizeObserver and window-resize, subscribe
  `wx.onWindowResize`; payloads with finite `windowWidth/windowHeight` map
  directly, others re-query `getViewport()`; unsubscribe calls
  `wx.offWindowResize` best-effort behind the active guard.
- Glyph rasterizer: `wx.createOffscreenCanvas({width, height})` before
  `wx.createCanvas()` in the wx branch only.

## Verification

- Directed: `node --test test/air-platform/*.test.mjs` **148/148 exit 0**
  (137 pre-existing + 11 new in `test/air-platform/wx-capability-parity.test.mjs`).
- Adjacent wx dirs: `wx-env` + `wx-wasm-loader` + `wx-entry` tests **43/43 exit 0**.
- Mutation teeth: stashing the two src files turns 8/11 new tests red
  (exit 1); the 3 green ones pin preserved behavior (browser rAF/viewport
  precedence, `createCanvas` last-resort fallback). Restored ⇒ 148/148.
- Edge matrix: throwing info API ⇒ `{0,0,1}`; fs throw ⇒ wrapped fetch error;
  image `onerror` ⇒ reject; binary `decodeImage` without bitmap ⇒ fail-fast;
  both browser+wx present ⇒ browser wins; unsubscribe idempotent; 1000-resize
  linear guard included.
- Backward compat: no signature changes; `WEBGL2_CONTEXT_ATTRIBUTES` JSON
  unchanged; strict `res.ok === false` rule untouched (M591 regression guard).
- Hygiene: LF endings, zero `node:` imports in `src/air-platform`
  (pre-existing `air-contracts` import only), changes confined to scope.

## Proposed follow-up missions (not localized / producer side)

- F1 (P10): `platform/wx` — record/validate WebGL context attributes on
  ShimCanvas `getContext(type, attrs)` and add `offWindowResize` to the
  implemented surface so `__audit_listApis` advertises it.
- F2 (P7): host-adapter level — document that wx embeddings inject
  `env.performance` (from `wx` timing or host clock) rather than relying on
  the `Date.now()` fallback for timing-sensitive consumers.
- F3 (P4): `platform/wx` — `wx.createImage` subpackage-relative path
  resolution (`RET_NOT_EXISTS`, docs/07 §6.3) needs a resolver seam shared
  with the image bridge; consumer here passes package-relative paths only.
