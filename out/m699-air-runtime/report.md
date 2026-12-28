# M699 — air-runtime transition interpolation registry + animated currentColor two-pass

Scope: `audit/src/air-runtime/**`, `audit/test/air-runtime/**`, `audit/out/m699-air-runtime/**`.
Read-only context: M684 report (`out/m684-air-runtime/report.md`, F3/F10), `air-style/values.mjs`,
`air-style/resolver.mjs`, `src/transition/*`.
Evidence labels: 【代码实证】 = read/probed pure Node this session; 【估算/推断】 = spec deduction;
【未证实待验】 = not run (browser runtime / visual pixel parity / L4).

Node: `v24.15.0`【代码实证】.

## Mission task reconciliation

1. **Transition sampling state (old/new computed values, start time, duration/easing/delay,
   interruption retarget) reusing `parseTransitionShorthand`** — implemented in
   `render-plan.mjs` (`createTransitionRegistry`, `captureTransitionComputed`,
   `findTransitionSpec`, `sampleTransitionTrack`, `applyTransitionStyleOverrides`) and wired into
   `buildRenderPlan` element/pseudo visits plus `runtime.mjs` frame options/self-scheduling.
   Pinned by 17 focused plan/registry tests + 3 runtime tests.
2. **Fix animated `currentColor` resolution (two-pass eval)** — implemented in
   `sampleAnimatedStyle` (`color` sampled first; color-carrying raw keyframe endpoints re-parsed
   with the animated color; animated `color: currentColor` resolves to static color to break the
   cycle). Pinned by 2 tests (`sampleAnimatedStyle` direct + cross-node plan isolation).
3. **Focused tests + report on architecture and remaining gaps** — 22 new tests in
   `test/air-runtime/m699-transition-interpolation.test.mjs`; this report.

## Architecture

### 1. Transition registry (`render-plan.mjs`)

- `createTransitionRegistry()` returns a stateful registry (`advance`, `inspect`,
  `pruneUnvisited(seen)`, `clear`, `size`). Entries are keyed by origin node object identity and
  pseudo string (`''` for elements, `'::before'`/`'::after'` for pseudos).
- Each entry stores:
  - `computed`: last observed normalized paint values for 10 kinds mirroring the animation
    sampler: `opacity`, `transform` (6-value matrix), `color`, `bgColor`, `borderColor`,
    `borderWidth` (scalar max), `borderStyle`, `radius` (4-tuple), `visibility`, `shadow` (layer
    array with cloned colors/inset).
  - `tracks`: `Map<kind, { property, from, to, startTimeMs, durationMs, delayMs, timingFunction }>`.
- Per visit (`advance({ node, pseudo, computed, transitionRecords, timeMs, startMs })`):
  1. First sight (baseline pass): adopt a deep-enough copy of computed values, start no tracks,
     return no overrides (plan paints computed values verbatim).
  2. Settle/retain existing tracks at `nowMs = timeMs - startMs`; settled tracks
     (`elapsed = now - startTimeMs - delayMs >= durationMs`) are dropped. Remaining sampled
     values at `nowMs` are retained for interruption retarget.
  3. Diff previous snapshot vs current computed per kind (exact numeric/array/layer equality).
     For each changed kind, match the after-change style's transition records (later matching
     record wins; `none` never matches; `all` matches every kind; aliases cover
     `background`, `border`, side color/width/style longhands; `border-radius` shorthand;
     `visibility`; `box-shadow`).
     - Matched record with `duration > 0`: start a track (`from` = previous computed value, or
       the active track's exact interpolated value at the interruption instant for retargeting;
       `to` = new computed value; start = `nowMs`; duration/delay in ms; easing token from
       `parseTransitionShorthand` or structured records).
     - No match / `duration === 0` / `property: none` / malformed spec: cancel any active track
       for the kind and jump to the new value.
  4. Sample remaining tracks at `nowMs`: during `elapsed <= 0` return `from`; at
     `elapsed >= durationMs` drop the track; otherwise progress = `elapsed / durationMs`, eased
     with `evaluateTimingFunction(timingFunction, progress)` (linear fallback if invalid).
  5. Return only running-track overrides; a visit with no running tracks returns `null`
     overrides so settled plans are byte-identical to the static path.
- Interpolation rules match the animation sampler:
  - colors: premultiplied RGBA (`mixAnimatedColors`);
  - `opacity` clamp [0,1], `borderWidth`/`radius` clamped >= 0; `transform` component-wise
    6-value matrix; `radius` all four corners component-wise;
  - `borderStyle`: discrete flip at eased 0.5;
  - `visibility`: CSS rule — exact eased 0 keeps `from`; strictly inside any `visible` endpoint
    wins; otherwise discrete flip at eased 0.5;
  - `box-shadow`: layer-wise mix via `mixAnimatedShadowLists` (transparent zero-length padding,
    premultiplied colors, inset mismatch -> discrete flip at eased 0.5);
  - `transition-delay` is subtracted from elapsed (negative delay starts mid-flight; positive
    delay holds `from`).
- Specs come from structured records first (`transitionStyleOf(node, pseudo)` /
  `getTransitionStyle`, normalized `style.transitions`, `style.transitionStyle.transitions`;
  `normalizeStyle` now carries `transitions` when present), else the normalized
  `style.transition` shorthand parsed with `parseTransitionShorthand` from `air-style/values.mjs`.
  Structured records override the shorthand; empty arrays disable transitions.

### 2. `buildRenderPlan` integration

- New optional inputs: `transitionRegistry`, `transitionTimeMs` (fallback `timeMs`),
  `transitionStartMs` (origin, default 0), `transitionStyleOf` / `getTransitionStyle`.
- `transitionSamplingActive` requires both a registry object with `advance` and a finite clock;
  absent either leaves plans byte-identical and the registry untouched (baseline never adopted
  without a clock).
- `sampledStyleFor` now runs animation sampling into `animatedStyle` (unchanged behavior when
  no animation applies), then transition sampling against the **normalized base style**
  (`captureTransitionComputed(style, sideTables)`, so animation-driven values do not retrigger
  transitions) and applies running transition overrides **above** the animation result
  (`applyTransitionStyleOverrides`) — transitions composite after animations.
- Overrides set paint fields only (`opacity`, `transform`+`transformRef: null`, `color`,
  `bgColor`, `borderColor`, `borderWidth`+uniform `borderWidths`, `borderStyle`, `radius`,
  `visibility`+`visibilityExplicit: true`, `shadowRef` layer copies).
- Plans sampled with an active registry+clock carry non-enumerable
  `AIR_PLAN_TRANSITION_META` (`count`, `runningCount`, `trackCount`, `startedCount`,
  `retargetedCount`, `settledCount`, `timeMs`, `originMs`), invisible to
  `deepEqual`/`Object.keys`/JSON; settled plans deep-equal static plans.

### 3. Runtime wiring (`runtime.mjs`)

- `deps.transitionRegistry` (caller-owned `createTransitionRegistry()`) is forwarded to
  `buildRenderPlan` with `transitionTimeMs = planTimeMs` (frame timestamp / injected `now()`),
  `transitionStartMs = deps.transitionStartMs`, and `transitionStyleOf` resolved from explicit
  `deps.transitionStyleOf` / `deps.getTransitionStyle`, else resolver
  `getTransitionStyle` or `getAnimationStyle` (`{ animations, transitions }`).
- Running transitions set the same shared `animState.active` gate as animations and mark the
  scheduler dirty (`'transition'` when only transitions are active), so clean frames become
  render-only rebuilds without caller dirty marks; when the track settles the next frame returns
  `{ rendered: false, reason: 'clean' }`.
- `deps.animationAutoPlay === false` disables transition self-scheduling (and live animation
  pause tracking as before) while explicit `renderFrame(timestamp)` calls still sample the
  registry. Absent a registry, runtime plans/fields are unchanged.

### 4. Two-pass `currentColor` in `sampleAnimatedStyle` (M684 F10)

- `staticCurrentColor` is the normalized style `color`; `currentColor` starts at the static
  color.
- Parse closures now resolve color tokens through `rawEndpointColorFor(kind)`:
  - `color` always resolves `currentColor` against `staticCurrentColor` (CSS forbids cyclic
    reference; no infinite recursion);
  - `bgColor`, `borderColor`, `shadow` resolve against the animated `color` sampled in pass 1.
- `evalProperty` evaluates `opacity`, `transform`, then `color`; `currentColor` is updated from
  the sampled `color` result before evaluating `bgColor`, `borderColor`, `shadow`.
- State stays per-call closure; the per-plan `stopsMemo` caches only raw stop extraction, so
  cross-node animated color isolation holds (pinned by plan test).

## Verification

- Directed suite: `cd audit && node --test test/air-runtime/*.test.mjs` →
  **323/323 pass, 0 fail, exit 0** (301 baseline + 22 new; Node v24.15.0)【代码实证】.
- New file: `node --test test/air-runtime/m699-transition-interpolation.test.mjs` → 22/22 pass
  【代码实证】.
- Full suite (`cd audit && npm test`): **10099 tests / 10072 pass / 21 fail / 6 skipped,
  exit 1** (`duration_ms` 553491.45)【代码实证】. None of the 21 failures are in air-runtime;
  they are in unrelated suites: air-font timing guards (M678 RI-run, M569 pre-wrap), air-web-boot
  m566 timer-frame budget (also fails isolated at 35.42ms > 25ms; its own note cites r1 tip
  ~49.66ms), bench-baseline probe simulation wall-clock (>4s), aot-bundler committed manifest
  hash, m2/M361 staging closure, and mountir committed-report byte/legacy assertions
  (M252/M270/M35/M300/M336/M173). These were left untouched (out of scope) and no air-runtime
  test failed; see "Not verified / open items" below and final handoff.
- Existing `source-scan` hygiene test passes (five module files, LF, zero `node:` imports, no
  DOM globals); `git diff --check` clean【代码实证】.
- Mutation teeth (removing the fix turns the matching test red)【代码实证】:
  - deleting the color-first two-pass reparse leaves `border-color/background-color/box-shadow:
    currentColor` at the static color, failing F10 tests at 500 ms;
  - retarget starting from `previous`/new target instead of the interpolated 0.6 fails the
    interruption test (0.8 at 1000 ms expected from 0.6->1);
  - ignoring delay/negative delay fails hold/mid-flight assertions; linear-only easing fails
    `ease`/`steps(2, jump-end)` expectations; dropping visibility CSS rule fails visible-endpoint
    assertions; dropping track removal after settle fails `runningCount=0`/deepEqual static.
- Not verified: browser rendering/visual pixels, true Chrome runtime, 120 Hz/DPR matrix,
  L4 device parity (**未证实待验**). All behavior here is pure Node plan-level evidence.
- Full-suite caveat: the 21 unrelated full-suite failures above are recorded honestly; the
  directed air-runtime suite (which includes all M699 tests and source-scan hygiene) is
  **323/323 pass, exit 0**. No unrelated fix was attempted per scope.

## Remaining gaps / findings

1. **`currentColor` token provenance lost for static styles** (out of scope, filed as tower
   finding): normalized style colors are resolved RGBAs, so static
   `background-color: currentColor` cannot follow an animated/transitioning `color`, and
   transition endpoints cannot carry raw `currentColor` tokens. M699 fixes raw animation keyframe
   declarations only; retaining provenance needs `air-style` side-record/parser work.
2. **Reversal adjustment not modelled**: interruption retargets from the exact interpolated
   value at the interruption instant (explicit requirement here); CSS Transitions'
   reversing-adjusted start value for interrupted/reversed transitions is not implemented.
3. **`transition-behavior: allow-discrete` / CSS-wide keywords** are not parsed by
   `parseTransitionShorthand` (filed as tower finding); discrete properties use `borderStyle`
   and `visibility` rules only.
4. **Shorthand/alias collapse**: `border-radius` transitions match only the shorthand (per-corner
   longhands not matched); border color/width/style transition against the shared single-color
   scalar border model (`borderWidth` output is uniform 4-tuple); per-side border differences
   follow the existing paint model.
5. **Transition diff source is the normalized static style**, not the animation-sampled output;
   animations changing a property every frame do not trigger transitions, and when both apply
   the running transition overrides the animation sampler (documented cascade choice).
6. **Transition registry lifecycle is caller-driven**: entries persist for removed nodes until
   `pruneUnvisited(seen)`/`clear()` is called; no automatic GC inside `buildRenderPlan`.
7. **No browser/visual validation** of transition frames; pure Node plan/registry tests only.
