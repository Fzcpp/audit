# M726: Platform wx remaining follow-ups from M708

Branch `feat/platform-wx-remaining-follow-ups-from-m7` (worktree `wt-726`,
base `tower-base-20261224`). Scope touched (only): `audit/src/platform/wx/wx-env.mjs`,
new `audit/test/platform-wx/wx-env-canvas-followups.test.mjs` (5 tests), and
this report. Evidence is pure Node (no Chrome, no cargo, no npm install) from
the worktree `audit/` dir. Nothing here is a browser, wx L3/L4 or milestone
claim; the shim's own header keeps the `L1-static-host-shim` evidence layer.

## What M708 left, and what this mission closes

M708 (commits `84639b1b` + `6324cd7e`) closed M694 follow-up F1: `roundRect`/
`ellipse`/`createConicGradient` plus a real `save`/`restore` state stack
(including the extra font/spacing/smoothing keys and non-finite transform/dash
guards added in `6324cd7e`). M708 shipped no `out/` report, so this mission
re-derived the remaining gaps from the code: the rest of the 2d host surface
that `src/air-canvas-host/canvas-backend.mjs` already enumerates in
`NON_PAINTING_CONTEXT_METHODS` (`:77-85`) was still missing on the wx shim, and
the shim's `font`/`fontSize` pair did not behave like a real 2d context.

| # | Gap (all 【代码实证】 by probe before the fix) | Fix (all in `wx-env.mjs`) |
|---|------------------------------------------------|---------------------------|
| G1 | `arcTo`, `createPattern`, `createImageData`, `isPointInPath`, `isPointInStroke`, `getContextAttributes` were `undefined` on the 2d context — any caller invoking them crashed (`... is not a function`) instead of getting shim semantics. | `arcTo` joins the existing noop path methods. `createPattern(image, repetition)` returns `{ image, repetition, setTransform }` (default `'repeat'`). `isPointInPath`/`isPointInStroke` honestly return `false` (a static shim has no path pixels to hit-test; it must not fabricate hits). `getContextAttributes()` returns a copy of the first-creation attrs (see G4). |
| G2 | `ctx.font = '20px serif'` did not move `measureText`: the shim kept two independent fields (`font` string, `fontSize` number), and `measureText` read only `fontSize` (default 16). A game setting only `font` measured at 16px forever. Invalid font strings were stored verbatim. | `font`/`fontSize` are now accessors over one pair of backing fields. Writing a font with a positive `<size>px` syncs the parsed size into `fontSize` (and thus `measureText`, same 0.6em approximation); writing an invalid/non-string/zero-size font or a non-positive/non-finite `fontSize` is ignored, mirroring browser semantics. Direct `fontSize` writes still only change the metric size, never the `font` string. `STATE_KEYS` order puts `font` before `fontSize` so `restore()` reproduces an explicit `fontSize` that differs from the font-derived one (pinned by test). |
| G3 | `createImageData` missing entirely, so the `getImageData` round-trip (`putImageData(createImageData(...))`, canvas-host encode paths) had no allocation API. | `createImageData(w, h)` returns a zeroed `{ data: Uint8ClampedArray, width, height, colorSpace: 'srgb' }`; the `createImageData(imageData)` overload copies pixels into a fresh buffer (no shared backing). Non-positive/missing dimensions fail closed with `WX_SHIM_INVALID_IMAGE_DATA`, matching the existing `putImageData` guard. `getImageData` now shares the same blank-buffer factory (behavior unchanged). |
| G4 | `canvas.getContext('2d', attrs)` silently dropped `attrs`; there was no way to read back what a context was created with (host-attrs merging code paths look for `getContextAttributes`). | `ShimCanvas.getContext(type, attrs)` remembers the first-creation attrs (plain-object copy; later calls with different attrs still return the same context, as before). `getContextAttributes()` returns a fresh copy each call. Setting `canvas.width`/`height` clears the remembered attrs together with the existing context discard. |
| G5 | `fontVariantNumeric` / `fontFeatureSettings` absent from the 2d state (the rest of the M708 font-state set was present) — `'fontVariantNumeric' in ctx` was `false`, so feature-detecting callers silently skipped the variant. | Both default to `'normal'` and join the `save`/`restore` `STATE_KEYS`. (Metric effect on `measureText` stays nil — documented approximation unchanged; this is state-surface parity, not shaping.) |

Out of scope and unchanged: the 89-API unsupported surface and its counts
(asserted untouched by the existing suite), `WX_ENV_IMPLEMENTED_APIS`, the
`measureText` 0.6em approximation itself, `toDataURL` placeholder, and every
other `src/platform/wx/` module.

## Verification (real exit codes from worktree `audit/`)

- Baseline before edits: `node --test test/platform-wx/wx-env.test.mjs` ->
  **27 pass / 0 fail, exit 0** (M708 tests green on the base).
- After edits: `node --test test/platform-wx/*.test.mjs` -> **216 pass /
  0 fail, exit 0** (211 baseline + 5 new M726 tests; the 27 wx-env tests inside
  are unchanged and still green).
- Caller regression: `node --test test/air-canvas-host/*.test.mjs` ->
  **240 pass / 0 fail, exit 0**; the other wx-env consumers
  (`test/m3/check-l4`, `test/m3/l4-probe`, `test/wx-evidence-prep/*`) ->
  **48 pass / 0 fail, exit 0**.
- Mutation teeth (each applied, run, restored byte-identical via `cmp`):
  - Mutation A (font setter stops syncing `fontSize`): 1 of 5 M726 tests red,
    exit 1.
  - Mutation B (remove `isPointInPath`/`isPointInStroke`/
    `getContextAttributes`/`createPattern`): 2 of 5 M726 tests red, exit 1.
  - (An earlier mutation attempt via a GBK-decoding python heredoc failed to
    apply and is discarded; the UTF-8 runs above are the recorded teeth.)
- Hygiene: `src/platform/wx/` still has zero `node:` imports; LF only (0 CR)
  in both touched files; `git diff --check` clean; full `npm test` not run
  (directed suites above cover the touched module and its known consumers;
  【未证实待验】 for the whole-repo suite at this tip).

## Follow-ups worth a new mission (not done here)

- F1: `measureText` still ignores the actual font family/size string beyond
  the parsed px size, and `letterSpacing`/`wordSpacing`/`fontVariantNumeric`
  have no metric effect — the documented 0.6em approximation. Real shaping is
  the font-authority/IR path, not this shim.
- F2: `getContextAttributes` only echoes caller-supplied attrs (no defaults
  like `alpha: true` materialized); if a consumer needs spec defaults, add
  them explicitly rather than reading browser behavior into the shim.
- F3: `createPattern` accepts any image argument without validating it is a
  canvas/image (static shim cannot decode); a stricter shape check can ride
  along with F1 if a real consumer appears.
