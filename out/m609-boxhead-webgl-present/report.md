# M609 — boxhead WebGL2 present/screenshot zero-byte gap

## Input

`audit/out/m596-real-parity-run` (wt-596, HEAD `5facafc7`): boxhead AIR sample
`pass=false` sole failure `screenshot` (byteLength 0, 2/2 runs, ~26-34s each);
diagnostics `mode=webgl2-3d`, `renderedFrames=renderCalls=16` (22 on first run),
`presentedFrames=0`, `uploadedFrames=0`, 7 scripts executed, 0 errors;
`canvas2d` brick-breaker captured a 228,701-byte screenshot the same way;
original boxhead capture healthy (334,261 B). All evidence layers
`windowValid=false`, `perfClaim=false`; no performance claim is made here.

## Root cause

1. **Pre-hardening runner at M596 time (primary, now fixed upstream).** The
   wt-596 `run-sample.mjs` performs a single `Page.captureScreenshot` after one
   double-rAF wait: no retry, no `preserveDrawingBuffer` request anywhere in
   `browser-boot.mjs`/`runner-page.mjs`, no canvas `toDataURL` fallback. The
   screenshot.mjs hardening (M566, merged after the M596 branch base) and the
   runner `?preserve-drawing-buffer=1` default already exist on this base, so
   those paths were never exercised by the failing runs. Retrying this exact
   M596 command shape today would exercise the hardened path; this mission did
   not launch Chrome (pure Node scope).

2. **Boot-owned WebGL2 default was non-preserved (fixed here).** With the
   default `preserveDrawingBuffer: false`, the shared default framebuffer is
   cleared after compositing, so a CDP capture or `toDataURL` readback that
   lands after the compositor presents can read an empty buffer — exactly the
   webgl2-3d-only failure shape (canvas2d presents a texture quad onto the same
   canvas inside the AIR frame and survived the single capture).
   `BOOT_WEBGL2_CONTEXT_ATTRIBUTES` in `audit/src/air-web-boot/boot.mjs` now
   defaults `preserveDrawingBuffer: true`; explicit caller attributes still win
   (escape hatch pinned by test).

3. **Misleading counters (fixed here).** `presentedFrames`/`uploadedFrames`
   only increment on the canvas2d presenter path (`presentInsideFrame` /
   `uploadMainCanvas` early-return `reason:'mode'` otherwise), so webgl2-3d
   reported 0 by construction and pointed the M596 investigation at "never
   presented". Rendered webgl2-3d frames now count into `sharedGlFrames` and
   `sharedGlPresentedFrames` (presenter presents + shared-context frames), and
   the shared context is flushed once per rendered frame so queued commands
   submit before an immediate readback. A throwing flush records a `gl-flush`
   error and never fails the frame.

## Evidence labels

- Pre-hardening runner shape, counter construction, default attributes:
  【代码实证】 (wt-596 tree + this base read directly).
- "Cleared after compositing races the readback" as the byte-loss mechanism:
  【估算/推断】 — consistent with the deterministic 2/2 empty captures and the
  canvas2d pass; not dynamically reproduced in a browser in this mission.
- Post-fix real-Chrome boxhead capture: 【未证实待验】 — requires a slot-guarded
  `run-sample.mjs --game boxhead` rerun on the merged base (out of scope here).

## Fix files

- `audit/src/air-web-boot/boot.mjs` — preserved default, shared-GL accounting,
  per-frame flush, diagnostics fields, header/JSDoc notes.
- `audit/test/air-web-boot/m609-webgl2-present.test.mjs` (new, 5 tests) —
  default + override, flush counting, throwing-flush tolerance, canvas2d
  isolation.
- `audit/test/air-web-boot/pipeline.test.mjs`, `fix-round2.test.mjs` — updated
  exact frame-counter / default-attribute expectations for the new fields.

## Directed tests (pure Node, this worktree)

- `node --test test/air-web-boot/m609-webgl2-present.test.mjs` — 5/5 exit 0.
- `node --test test/air-web-boot/*.test.mjs` — 168/168 exit 0.
- `node --test test/air-sample-runner/*.test.mjs` — 110/110 exit 0.
- `node --test test/air-platform/*.test.mjs test/air-canvas-host/*.test.mjs`
  — 296/296 exit 0.

## Follow-up scope (not in this mission)

- Rerun the M596 boxhead command on the merged base with the hardened runner
  (slot + `.team` lock discipline) to confirm non-empty capture and record
  `sharedGlPresentedFrames` in the fresh report; if CDP still returns empty,
  the remaining suspects are SwiftShader compositor timing (`--use-angle=
  swiftshader` in `buildChromeArgs`) or the boot loop stopping after `ready`
  (`browser-boot.mjs` breaks at `minFrames`; the loop itself keeps running via
  `start()`), both outside `air-web-boot` scope.
- Consider surfacing `sharedGlPresentedFrames` in the sample runner report
  schema (tools scope) so future parity runs do not depend on the presenter
  counters alone.
