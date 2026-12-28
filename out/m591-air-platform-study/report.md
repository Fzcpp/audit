# M591 Air Platform Gap Study

Scope: `audit/src/air-platform/**` (7 modules, 1706 lines) + direct callers
(`air-assembly/browser-bootstrap.mjs`, `air-web-boot/boot.mjs`,
`air-canvas-host/canvas-backend.mjs`, `platform/wx/*`) read-only.
Baseline directed tests: 118/118 exit 0 (before fixes).

## Confirmed gaps

| # | Gap | Location | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | `isPlainObject` rejects cross-realm plain objects (vm/iframe `{}` proto is other realm `Object.prototype`); `options`/`contextAttributes` throw TypeError | `browser-host.mjs:50-54` (pre-fix) | Medium | Yes — fixed |
| G2 | `getScreenCanvas` requires `env.document.createElement`; `env.realDocument`-only and wx-style `env.createCanvas()`/`env.wx.createCanvas()` envs fail | `browser-host.mjs:166-180` (pre-fix) | Medium | Yes — fixed |
| G3 | `getContext('webgl2')` throwing is not cached; every retry re-calls host (breaks single-instance, error object differs) | `browser-host.mjs:194` (pre-fix) | Low | Yes — fixed |
| G4 | `fetchBytes` rejects wx-style fetch lacking `ok` (non-standard Response without an `ok` field — but still providing `arrayBuffer()`) | `browser-host.mjs:322` (pre-fix, `res.ok === false` only) | Medium | Yes — fixed (r1) |
| G5 | Glyph rasterizer requires `env.realDocument` only; `env.document`-only envs (browser-host shape) fail rasterize + loadFont | `browser-glyph-rasterizer.mjs:72,96` (pre-fix) | Medium | Yes — fixed |
| G6 | Glyph rasterizer has no `env.createCanvas`/`env.wx.createCanvas` fallback (wx offscreen path) | `browser-glyph-rasterizer.mjs:68-83` (pre-fix) | Low | Yes — fixed |
| G7 | Script loader requires `env.document` only; `env.realDocument`-only envs fail | `browser-script-loader.mjs:72` (pre-fix) | Low | Yes — fixed |
| G8 | No wasm loading in air-platform at all; wx wasm path lives in `platform/wx/wx-wasm-loader.mjs` (path instantiate + arrayBuffer byte fallback, `instantiateWxWasm`) — complete, out of scope | grep: zero hits in `src/air-platform/` | Info | No (correct place exists) |
| G9 | No browser/wx capability detection in air-platform; wx detection lives in `platform/wx/wx-entry.mjs` probes + `wx-env.mjs` shim; air-platform is browser-only by design (fail-fast WebGL2) | grep: zero hits | Info | No (by design) |
| G10 | `getContext` accepts any non-null context (no WebGL2 duck-check); contract says fail-fast on non-WebGL2 | `browser-host.mjs:194-200` | Low | No — duck-check risks rejecting valid mocks/wrappers; needs contract decision |
| G11 | No `webglcontextlost`/`webglcontextrestored` handling; lost context stays cached forever | `browser-host.mjs:182-201` | Medium | No — lifecycle policy (restore vs fail) is a caller/contract decision, not localized |
| G12 | `WEBGL2_CONTEXT_ATTRIBUTES` defaults omit `preserveDrawingBuffer`/`failIfMajorPerformanceCaveat` (keys are accepted as overrides); game 3D path overrides via `air-web-boot/boot.mjs:187-191` (`depth/antialias:true`) | `browser-host.mjs:23-31` | Info | No — intentional; defaults are UI-pass oriented, byte-identical preserved |

## Fixes applied (G1-G7, additive only)

- `browser-host.mjs`: `isPlainObject` accepts one-level proto chains (cross-realm
  plain objects) while still rejecting class instances/Date/Map/Set/arrays;
  `resolveHostDocument` (`document` -> `realDocument`) + `resolveHostCreateCanvas`
  (`env.createCanvas` -> `env.wx.createCanvas`) fallbacks in `getScreenCanvas`;
  `getContext` throws cached in `glError`; `fetchBytes` tolerates missing
  `ok` (`res.ok === undefined` only). `res.ok === false` always fails fast —
  the round-1 attempt to also return bytes when `ok === false` + `arrayBuffer`
  existed was a regression (every real WHATWG 404/500 Response also exposes
  `arrayBuffer()`, so error-page HTML was returned as valid bytes) and was
  reverted. `decodeImage` keeps the same strict `ok === false` failure.
- `browser-glyph-rasterizer.mjs`: `resolveRealDocument()` (`realDocument` ->
  `document`, realDocument first = existing behavior preserved) for canvas +
  `fonts.add`; `env.createCanvas`/`env.wx.createCanvas` canvas fallbacks.
- `browser-script-loader.mjs`: `env.document` -> `env.realDocument` fallback.

## Verification

- Directed: `node --test test/air-platform/*.test.mjs` exit 0
  (118 pre-existing + new M591 tests in `browser-host-capability.test.mjs`,
  `canvas-fallback.test.mjs`; exact counts in the r1 delivery report).
- Adjacent callers: `test/air-assembly` + `test/air-web-boot` 286/286 exit 0.
- Mutation teeth: reverting `browser-host.mjs` to the pre-fix base turns the
  new G1-G3/G5-G7 tests red; restoring the r1 fix (strict `ok === false`)
  turns the realistic 404/500 rejection tests red if the round-1 relaxation
  is re-applied.
- Edge matrix: undefined/null/empty-string/number/bool/array/object/null-proto
  attrs; Date/Map/Set options throw; class instances throw; `__proto__` key
  rejected; symbol keys ignored. Default attrs JSON byte-identical.
- Perf guard: 1000x `fetchBytes` linear test included.
- Note (non-blocking): the glyph rasterizer wx fallback uses
  `wx.createCanvas()`, whose FIRST call returns the on-screen canvas
  (`platform/wx/wx-env.mjs`). Callers currently take the screen canvas via
  `getWebGL2Context()` first, so offscreen rasterization stays isolated;
  a standalone rasterizer used before GL init would need care.
- Hygiene: LF endings, zero `node:` imports in `src/`, no drive-letter literals
  in tests, no browser/cargo/npm-install used.

## Proposed follow-up missions (not localized)

- F1 (G11): contextlost policy — decide restore vs fail-fast, then wire
  `webglcontextlost`/`restored` listeners in browser-host + tests.
- F2 (G10): WebGL2 duck-check contract — agree minimum surface (e.g.
  `drawingBufferWidth` + `getParameter`) before adding validation.
- F3 (G9): if a unified browser/wx capability probe is wanted, design it in
  `platform/wx` alongside existing probes; do not fork detection into air-platform.
