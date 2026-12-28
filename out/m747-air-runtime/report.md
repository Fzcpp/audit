# M747 — runtime animation delays, fill, and overlay fade origin

Scope: `audit/src/air-runtime/**`, `audit/test/air-runtime/**`,
`audit/out/m747-air-runtime/**`. Base: `tower-base-20261224` @ `ae19a764`.

## Context (from M731 / M735 audits)

- M731 P1 (clash-royale menu): `.menu-btn { opacity: 0; animation: slideIn .45s
  forwards }` with `.menu-btn:nth-child(n) { animation-delay: .05s*n }`.
  Entry relies on staggered delays + `fill: forwards`; before each delay the
  static `opacity: 0` must paint, after finishing the end state must hold.
- M735 B3 (metro-dash): `overlay-in .28s ease both` on `#start-overlay` /
  pause / over / toast elements. The runtime sampled every animation from the
  boot origin (`animationStartMs` default 0), so overlays shown later measured
  elapsed from page load — already in `after`/end state — instead of from
  their own creation/shown instant.

## What was already correct (pinned, not changed)

- The air-style sampler (`sampleAnimationProgress`) already implements
  delay / iteration / direction / fill correctly, including the M641 float-dust
  boundary snaps. Probes this run: staggered `slideIn` at 30/60/100/200/500/600ms
  gate per-delay with `forwards` holding opacity 1.
- `StyleResolver` already folds `nth-child` `animation-delay` longhands into
  each button's animation record (`delay` 0.05/0.1/0.15, `fillMode: 'forwards'`).
- The runtime pause tracker already provided the per-(node,pseudo) hook
  (`animationPauseEntryOf` → `recordElapsedMs[]`) the sampler consumes.

Conclusion: the missing piece was purely the **origin** — one global boot clock
for every element. No sampler or resolver change was needed.

## Changes

### `audit/src/air-runtime/runtime.mjs`

- Per-(originNode, pseudo) creation tracking in the animation state
  (`creationByNode` / `signatureByNode`, capped at 4096 origins like the pause
  tracker, cleared when an element's records vanish).
- `resolveAnimationOriginFor`: first sighting after the first successfully
  built frame pins creation at that frame's elapsed instant; elements sighted
  during the first build keep creation 0 (boot origin), preserving pre-M747
  semantics for boot-time trees (e.g. a tree first rendered at t=500 still
  reads 500ms elapsed — M639/M670 suites stay green unchanged).
- Restart semantics: a changed record signature (name/duration/delay/timing/
  iteration/direction/fill) re-pins creation at the change frame, matching CSS
  animation replacement; the pause track itself is re-seeded from the new local
  origin by `advancePauseStateFor` (frozen when the new records are `paused`),
  so it is not dropped here — dropping it on the creation frame made a
  late-created **paused-at-first-sight** element re-seed as already-running on
  its next frame and jump to its end state on resume (round-1 review p2,
  probes C4/C6; fixed in round 2). On the re-pin path any pre-existing pause
  track is zeroed in place (`resumeOffsetMs = 0`, `frozenElapsed = 0`, entry
  kept so `wasPaused` re-derives from the new records below): a stale
  `resumeOffsetMs` from an earlier pause->resume history otherwise leaked into
  the restarted animation (running sampled `localElapsed + staleOffset`,
  paused froze at `local 0 + staleOffset`) — round-2 review p2, probes P2/P3/P4;
  fixed in round 3. A pure `playState` flip is a pause/resume, not a restart:
  origin and freeze/resume continuity are kept (in local elapsed units).
- Explicit creation timestamps win over sighting: finite
  `animationCreatedAtMs` / `createdAtMs` / `animationStartAtMs` on the node,
  the (normalized) style, or a structured record. Non-numeric candidates
  (`null`/`''`/booleans) are rejected so absent fields cannot pin creation 0.
- Pause/resume arithmetic now runs entirely in per-element local elapsed;
  running records always override with the local elapsed (previously `null`
  meant "use the boot clock", which would leak the global origin back in).
- `hasBuiltAnimationFrame` flips only after a frame builds successfully.
- Header contract updated to document the per-element origin.

### `audit/src/air-runtime/render-plan.mjs`

- `sampledStyleFor`: when a visit has neither shorthand nor structured records
  but a pause tracker is installed, still notify it (removal signal) so the
  runtime clears that element's origin/pause state; re-adding an animation
  later then starts fresh. No sampling change when records exist.
- `normalizeStyle` (plain-style branch): carry `animationCreatedAtMs` /
  `createdAtMs` / `animationStartAtMs` through normalization so the runtime
  tracker can read them off the effective style. Absent fields add nothing.

### `audit/test/air-runtime/m747-animation-origin-delay-fill.test.mjs` (new, 12 tests)

1. Pure sampler stagger: delays gate each `.menu-btn` entry; `forwards` holds.
2. Resolver end-to-end: nth-child delays (0.05/0.1/0.15) reach the plan;
   opacities `[0,0,0]` at 30ms, staggered at 200ms, `[1,1,1]` at 600/5000ms.
3. Boot overlay unchanged: boot-time fade reads 0 / 0.5 / 1 at 0/140/280ms.
4. Late overlay: shown at t=5000 starts at its own t=0 (0 → 0.5 → 1 over 280ms).
5. Explicit `animationCreatedAtMs` wins over first sighting.
6. Signature change (duration) restarts; playState flip freezes/resumes.
7. Removal clears origin; re-adding starts fresh.
8. Late element with delay + `both`: backwards fill holds the first keyframe
   during its own delay window; forwards holds after.
9. Late element created already-`paused` (shorthand keyword) resumes its held
   fade on resume instead of jumping to the end (round-1 p2, probe C4).
10. Same shape via the `animationPlayState` longhand (probe C6).
11. Restart after a pause/resume history: running -> paused -> resumed ->
    duration change restarts at 0, then 0.25 at +1000ms of the new 4s loop
    (round-2 p2, probe P4 shape).
12. Duration change while paused after a pause/resume history: restarted
    animation holds local 0 while paused, then runs the new fade from 0 on
    resume (round-2 p2, probe P2 shape).

## Verification (pure Node, this worktree)

- `node --test test/air-runtime/m747-animation-origin-delay-fill.test.mjs` —
  **12/12 pass, exit 0** (round 2 added the C4/C6 paused-resume cases; round 3
  added the P2/P4 restart-after-history cases — both fail at the round-2 tip
  `a46e2c49` and pass after the re-pin zeroing fix).
- `node --test "test/air-runtime/*.test.mjs"` — **363/363 pass, exit 0**
  (includes the pre-existing M639/M655/M670/M684/M699/M700 suites unchanged).
- `node --test "test/air-style/*.test.mjs"` — **360/360 pass, exit 0**.
- `node --test test/smoke.test.mjs` — **6/6 pass, exit 0**.
- No Chrome, no cargo, no wasm touched; `package.json` untouched.

## Known boundaries (honest)

- Pure-plan callers (`buildRenderPlan` without the runtime tracker) keep the
  single-origin clock: per-element origins are a runtime (`animationAutoPlay`)
  behavior. Direct pure-plan tests that need staggered timing pass
  `animationTimeMs` per build, as before.
- Creation instant = first frame that sights the records (or an explicit
  timestamp). A node created and shown between frames therefore starts at the
  next built frame — sub-frame creation timing is not observable in this
  virtual-clock design. [代码实证]
- `display: none` subtrees are skipped by the plan walk, so a hidden overlay
  does not accumulate origin state while hidden; it pins on the first visible
  frame, which matches the shown-transition semantics M735 B3 asks for.
  [代码实证]
- Browser pixel parity for the clash/metro menus remains 【未证实待验】 —
  no Chrome run in this mission; the change is verified at the virtual-clock
  sampling level only.
