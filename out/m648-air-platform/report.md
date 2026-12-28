# M648 Air Platform wx Host Capability Followups (M632 residue)

Scope: `audit/src/air-platform/**` against the wx host surface
(`src/platform/wx/**`) and `AirHostPlatform`
(`src/air-contracts/platform-contract.mjs`, 13 methods). Prior:
`audit/out/m632-air-platform/report.md` (G1-G10; G1-G4/G6/G7/G9 fixed
consumer-side; G5/G8/G10 producer-side). Baseline before M648:
`node --test test/air-platform/*.test.mjs` = 156/156 exit 0
(Node v24.15.0, this worktree). Evidence: L1 pure-Node mocks; no L3/L4
claim. Line refs post-fix unless named; files:
`browser-host.mjs` (host), `browser-glyph-rasterizer.mjs` (glyph).

## Confirmed gaps

| # | Gap | Location | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| H1 | String `errCode` dropped: M632's suffix accepted only finite numbers, but the wx shim's own `fsError` (platform/wx `wx-env.mjs:270`) uses string codes (`WX_SHIM_*`), and its sync `readFileSync` throws `Error`+string `errCode` (`:509`). The wrapped message silently lost the code. | host `wrapFetchError` | Low | Yes — fixed: finite-number or non-empty-string codes suffix as ` (errCode <code>)`, skipped when the described message already contains the code text; `.cause` preserved |
| H2 | `env.decodeImage` hook leg unwrapped: a rejecting injected hook propagated raw, unlike every other decode leg M632 wrapped. Callers could not rely on one shape. | host `decodeImage` hook branch | Medium | Yes — fixed: wrapped as `BrowserHost: decodeImage env.decodeImage failed for <url\|binary input>: <msg>` with `.cause`; success/zero-size paths unchanged |
| H3 | Nullish fetch resolutions bypass wrapping: `env.fetch` resolving `null`/`undefined` produced bare un-caused errors in both `fetchBytes` and the `decodeImage` URL leg. | host `fetchBytes`, `decodeImage` URL leg | Low | Yes — fixed: routed through `wrapFetchError`/`wrapDecodeError` with cause string `env.fetch resolved without a response`; all pinned message texts byte-identical |
| H4 | Glyph rasterizer wx order (M632 G10 residue): `env.createCanvas()` tried before `wx.createOffscreenCanvas()`; on wx hosts that factory IS the screen-canvas factory, so glyphs could rasterize onto (and resize) the screen canvas. M632 deferred for lack of a discriminator; `ShimCanvas` now self-reports (`kind`/`_isScreen`, `wx-env.mjs:290`). | glyph `createOffscreenCanvas:88` | Medium | Yes — fixed conservatively: a screen-reporting result (`kind === 'screen'` or `_isScreen === true`) is discarded for `wx.createOffscreenCanvas({width,height})` when available; unreported results keep legacy order (browser injections unchanged); screen-only hosts keep the legacy leg |
| H5 | Binary-input wx decode strands (M632 G5/F2 residue): without `createImageBitmap`/`env.decodeImage` a `Uint8Array` input fail-fasts; no byte-to-Image seam exists. Message already names the tried backends. Shim `data:` images resolve 1x1 without decoding (`wx-env.mjs:896`), so a data-URI seam would fake sizes — the consumer cannot fix this honestly. | host `:514-522` | Medium | No (producer side `platform/wx`) — documented; fail-fast stays. Proposed scope F1 below |
| H6 | `createDocumentShim()` with no factory still throws `TypeError` (M632 G8/F1 residue): contract promises `() => object` (`platform-contract.mjs:22`) and engine core never calls it; the real `VirtualDocument` factory lives in `src/air-vnode/document.mjs:569` (`createDocument`/`createVirtualDocument`) — importing it from air-platform inverts the layering (air-vnode consumes host capabilities). Zero producer callers in `src/` (only tests inject factories). | host `createDocumentShim:769` | Medium | No (producer side) — error text now names both recovery paths (arg factory / `env.createDocument`); wiring is an `air-vnode`/`air-assembly` decision. Proposed scope F2 below |
| H7 | Frame-id set grows monotonically: `requestFrame` passes the caller's callback unwrapped (identity pinned `browser-host.test.mjs:118`), so fired ids cannot be pruned without breaking that contract; ids accumulate until cancel/dispose. | host `requestFrame:392` | Low | No (contract-pinned) — documented in header; growth is O(frames), dispose/cancel release. A prune needs a settled contract change (wrapper callback) — proposal F3 |

Non-gaps re-verified (unchanged from M632): `ok === false` strictness,
positive-size decode, RO fallthrough + rethrow, canvas-only `onInput`,
`dispose()` semantics/idempotency, wx rAF/viewport/fs/image legs,
`now()` fallback, zero `node:` imports in `src/air-platform/**`.

## Fixes applied (H1-H4, H6 text — additive, no signature changes)

All in `src/air-platform/browser-host.mjs` +
`browser-glyph-rasterizer.mjs`; `fetchBytes`/`decodeImage` return types,
`onInput`/`onResize` unsubscribe shapes, `dispose()` result, and all
previously pinned message texts are unchanged.

- H1: `wrapFetchError` accepts string codes; duplicate-text guard.
- H2/H3: hook-leg try/catch + nullish-`res` routed through the existing
  wrappers (cause = the sentinel string for the nullish case).
- H4: screen-report discard in the glyph `env.createCanvas` leg only.
- H6: `createDocumentShim` TypeError names both injection paths.

## Verification

- Directed: `node --test test/air-platform/*.test.mjs` = 162/162
  exit 0 (156 pre-existing + 6 new in
  `wx-error-shape-followup.test.mjs`), Node v24.15.0.
- Adjacent: `test/air-assembly` (failures/render/images) +
  `test/air-web-boot` (resize-skip/image-resources/pipeline/
  real-assembly) = 17/17 exit 0.
- Mutation teeth: `git stash` of `src/air-platform/**` turns the 6 new
  tests red (exit 1); restore returns to 6/6 green.
- Edge matrix: string/numeric/empty/null `errCode`; shim Error+code
  shape; nullish fetch in both methods; hook rejection (URL + binary,
  `Error` and `{errMsg,errCode}` shapes); screen-report via `kind` and
  via `_isScreen`; unreported canvas kept; screen-only host legacy leg;
  screen canvas dimensions untouched after discard.
- Backward compat: browser-branch messages byte-identical;
  `PLATFORM_METHODS` consumers unaffected (`dispose` stays additive);
  rAF callback identity preserved (no wrapper introduced).

## Proposed follow-ups (producer side, not localized here)

- F1 (H5): `platform/wx` — honest byte-input image seam (temp-file path
  via `wx.env.USER_DATA_PATH` or a registered-bytes registry the shim
  decodes sizes from); consumer stays fail-fast until it exists.
- F2 (H6): `air-vnode`/`air-assembly` — provide/inject a
  `createDocument` factory (arg or `env.createDocument`) so a no-arg
  `createDocumentShim()` returns a real virtual document on wx hosts.
  Removing the TypeError requires that producer; a consumer-side
  dependency on air-vnode would invert layering.
- F3 (H7): contract decision — wrap rAF callbacks to prune fired ids
  (breaks the identity pin; needs air-contracts + test updates in one
  scoped mission), or accept documented O(frames) growth.
