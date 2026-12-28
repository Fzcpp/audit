/**
 * Deterministic virtual-clock frame advance for `--steps-file` steps (M998).
 *
 * Motivation (M937 §3.3): games clamp `dt` at 50ms, while an AIR headless
 * SwiftShader page only presents ~5-6 rAF ticks per wall second — a 4.5s
 * wall `wait` advances only ~1.0s of game time, so target hops/scores/
 * countdown phases never line up with the Chrome reference. This module is
 * the pure-Node half of the fix: it resolves one sanitised `{ type:
 * 'advance' }` step into an exact simulation plan and renders the page-side
 * pump expression the runner sends over CDP. The page pump advances the
 * game's virtual clock (`boot.setVirtualTime`, which pins
 * `performance.now()` / `Date.now()` / timer deadlines / rAF timestamps on
 * one shared timeline — see `src/air-web-boot/platform.mjs`) by a fixed
 * `frameMs` per simulated frame, then drains the game's pending rAF queue
 * (`boot.frameQueue.drain(t)`) at that exact instant, flushes microtasks,
 * and only then evaluates the optional `until` predicate against the game
 * virtual document/window. Game loop `update(dt)` therefore sees exactly
 * `frameMs` per frame, independent of SwiftShader wall render speed. No
 * wall-clock sleep participates in simulation advancement: the only
 * wall-clock waits are bounded 0ms macrotask yields for CDP/GC/host
 * progress, batched once per `STEP_ADVANCE_YIELD_BATCH` frames (mirroring
 * M938's `GAME_AGE_PUMP_BATCH`) so microtask-only stretches between yields
 * cannot be interleaved by host rAF tasks.
 *
 * Host-loop & frozen-driver notes (M998 r2):
 * - The pump pauses the boot's own frame loop (`boot.stop()`) for the
 *   whole run and restarts it (`boot.start()`) afterwards, so host ticks
 *   can never interleave extra drains between simulated frames (extra
 *   ticks would duplicate timestamps and break the exact frame count).
 *   Boots without stop/start rely on the batched yields alone.
 * - The pump deliberately does not call `boot.render(...)` to present:
 *   a presenting render would drain the game's pending registration
 *   once more and break the exact count. The restarted host loop's next
 *   tick presents the pumped pose.
 * - KNOWN LIMITATION (needs a follow-up in browser-boot.mjs): the pump
 *   scrubs `boot.setVirtualTime` but cannot resync the M938 frozen
 *   driver's lattice — `frameIndex`/`timestampForIndex` and the shared
 *   controllable clock live runner-side and are not exposed on the page.
 *   After an advance, frozen host ticks therefore present at pre-advance
 *   lattice instants and the boot clock floors them at the pump-end
 *   instant (tick clamping): the presented phase holds at the pumped
 *   instant, but the driver needs catch-up ticks spanning the pumped
 *   span and its frame stats lag reality until then. The pump calls a
 *   `boot.resyncFrozenDriver(nowMs)` hook when one is exposed and
 *   records `driverResynced` evidence either way. Until that hook lands,
 *   do not trust frozen-lattice frame stats immediately after an advance.
 *
 * M1485 additions (frozen-clock post-steps parity):
 * - `planFrozenStepsTimeline({ seedMs, advanceMs, steps, virtualStepMs })`
 *   is the pure planner shared by `browser-boot.mjs`, `run-sample.mjs` and
 *   `tools/air-visual-diff/capture.mjs`; it returns the exact virtual
 *   instants the ORIGINAL capture reaches (`preStepsTargetVirtualMs`,
 *   `postStepsTargetVirtualMs`, `expectedTotalVirtualMs`, `perStepPumpsMs`).
 *   Zero-step cells keep preSteps === postSteps === seed + advanceMs; cells
 *   with steps start at the seed, pump each wait/click-settle/screenshot
 *   settle like the original, then pump advanceMs after the steps.
 * - `frozenStepPumpMs` / `frozenVirtualPumpDeltas` expose the per-step pump
 *   and the exact chunk sequence (16ms chunks plus final shorter remainder:
 *   900 -> 56 x 16 + 4) so totals are exact to 0ms.
 * - `resolveAdvancePlan` now carries `exactMsTarget` when `frames` derive
 *   from `ms`; the page pump clamps the final frame target to start + ms so
 *   an advance step's virtual total is exact instead of rounded up to the
 *   next full frame.
 *
 * All helpers here are pure string/number logic so they are unit-testable
 * in Node with mock page clocks — no Chrome needed.
 */

export const STEP_ADVANCE_DEFAULT_FRAME_MS = 16.6666667;
export const STEP_ADVANCE_DEFAULT_MAX_FRAMES = 600;
export const STEP_ADVANCE_MAX_FRAMES_CAP = 216000; // 1 hour of simulated ms at 60fps
export const STEP_ADVANCE_MAX_MS_CAP = 3600000; // one hour, mirrors FROZEN_CLOCK_MAX_MS
export const STEP_ADVANCE_MIN_FRAME_MS = 1;
export const STEP_ADVANCE_MAX_FRAME_MS = 1000;
// Macrotask yields are batched: once per this many simulated frames
// (mirrors M938 GAME_AGE_PUMP_BATCH=12 in browser-boot.mjs).
// Between yields the pump is microtask-only, so no host rAF task can
// interleave; a per-frame 0ms yield would also cost ~20ms wall per frame
// on Windows timer granularity (600 frames = ~12s).
export const STEP_ADVANCE_YIELD_BATCH = 12;

// M1485: frozen-clock steps timeline parity planner constants. These mirror
// the ORIGINAL capture (`tools/air-visual-diff/capture.mjs`) step pumps:
//   - wait/click settle: `__advanceVirtual` chunks of `virtualStepMs`
//     (default 16ms) with the final chunk shortened to the exact remainder
//     (e.g. wait 900 -> 56 x 16 + 4; total virtual ms exact to 0ms);
//   - click settle: only pumped when `step.settleMs > 0` (default 0);
//   - screenshot checkpoints: original pumps the effective settle
//     (per-step settleMs or --step-screenshot-settle-ms, default 50ms,
//     clamped <= 200ms) BEFORE capturing;
//   - post-steps: `advanceMs` pumped in the same 16ms+remainder chunks;
//   - final `__advanceVirtual(0)` rAF flush at the unchanged final instant.
// The planner is pure (no node: imports) so browser-boot/run-sample/tests
// can share it.
export const STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS = 16;
export const STEP_TIMELINE_WAIT_MAX_MS = 120000;
export const STEP_TIMELINE_CLICK_SETTLE_MAX_MS = 30000;
export const STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS = 200;
export const STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS = 50;
export const STEP_TIMELINE_MAX_STEPS = 500;
// Seed/advance are each capped at one hour (STEP_ADVANCE_MAX_MS_CAP); a
// combined absolute virtual target can legitimately reach two hours.
export const STEP_TIMELINE_MAX_VIRTUAL_MS = STEP_ADVANCE_MAX_MS_CAP * 2;

function timelineFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return null;
  }
  return Number.isFinite(n) ? n : null;
}

function timelineStepObject(stepLike) {
  if (!stepLike || typeof stepLike !== 'object') return null;
  // Accept both raw steps and `sanitizeSteps` entries `{ ok, step }`.
  if (stepLike.ok === true && stepLike.step && typeof stepLike.step === 'object') return stepLike.step;
  if ('step' in stepLike && stepLike.ok !== true) return null;
  return stepLike;
}

function timelineStepNumber(step, key) {
  let raw;
  try { raw = step[key]; } catch { return null; }
  return timelineFiniteNumber(raw);
}

/**
 * M1485: virtual-clock pump contributed by one step in the ORIGINAL capture
 * sequence. Returns an exact non-negative ms count (0 for steps that never
 * advance the original frozen clock):
 *   wait       -> clamped ms (microtask-only)
 *   click      -> settleMs when > 0 (default 0 = no pump)
 *   screenshot -> effective settle (per-step settleMs or the context
 *                 screenshotSettleMs default 50ms, clamped <= 200ms)
 *   advance    -> AIR-only extension: nominal planned pump (exact ms target
 *                 when frames derive from ms, else frames * frameMs)
 *   other      -> 0
 * `options.screenshotSettleMs` overrides the screenshot context settle.
 */
export function frozenStepPumpMs(stepLike, options = {}) {
  const step = timelineStepObject(stepLike);
  if (!step) return 0;
  let type = '';
  try { type = typeof step.type === 'string' ? step.type.trim().toLowerCase() : ''; } catch { type = ''; }
  const opts = options && typeof options === 'object' ? options : {};
  if (type === 'wait') {
    const ms = timelineStepNumber(step, 'ms');
    return ms !== null && ms > 0 ? Math.min(Math.trunc(ms), STEP_TIMELINE_WAIT_MAX_MS) : 0;
  }
  if (type === 'click') {
    const ms = timelineStepNumber(step, 'settleMs');
    return ms !== null && ms > 0 ? Math.min(Math.trunc(ms), STEP_TIMELINE_CLICK_SETTLE_MAX_MS) : 0;
  }
  if (type === 'screenshot') {
    const rawCtx = timelineFiniteNumber(opts.screenshotSettleMs);
    const ctxSettle = rawCtx !== null && rawCtx >= 0
      ? Math.min(Math.trunc(rawCtx), STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS)
      : STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS;
    const rawPerStep = timelineStepNumber(step, 'settleMs');
    const effective = rawPerStep !== null
      ? Math.min(Math.max(Math.trunc(rawPerStep), 0), STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS)
      : ctxSettle;
    return effective > 0 ? effective : 0;
  }
  if (type === 'advance') {
    // Mirrors the staged plan fields run-sample hands to the advance pump.
    const planInput = {
      frames: step.frames,
      frameMs: step.frameMs,
      stepMs: step.stepMs,
      ms: step.ms,
      simTime: step.simTime,
      maxFrames: step.maxFrames,
      until: step.until,
    };
    const plan = resolveAdvancePlan(planInput);
    if (plan.frames <= 0) return 0;
    if (plan.exactMsTarget !== null && plan.exactMsTarget > 0) return plan.exactMsTarget;
    return plan.frames * plan.frameMs;
  }
  return 0;
}

/**
 * M1485: split `totalMs` into the exact pump chunk sequence the original
 * frozen clock uses (`--virtual-step-ms`, default 16ms): full chunks plus a
 * final shorter remainder (900 -> [16 x 56, 4]). Returns `[]` for <= 0.
 */
export function frozenVirtualPumpDeltas(totalMs, stepMs = STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS) {
  const rawTotal = timelineFiniteNumber(totalMs);
  const total = rawTotal !== null && rawTotal > 0 ? Math.trunc(rawTotal) : 0;
  const rawStep = timelineFiniteNumber(stepMs);
  const step = rawStep !== null && rawStep > 0 ? rawStep : STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS;
  const deltas = [];
  let remaining = total;
  let guard = 0;
  while (remaining > 1e-9 && guard < 1000000) {
    const delta = Math.min(step, remaining);
    deltas.push(delta);
    remaining -= delta;
    guard += 1;
  }
  return deltas;
}

/**
 * M1485: deterministic frozen-clock timeline planner matching the ORIGINAL
 * capture sequence exactly.
 *
 * Original sequence (capture.mjs executeOriginalSteps + post-steps advance):
 *   1. page loads at virtual `seedMs` (frozen init script pins vnow = seed);
 *   2. scripted steps run AT `seedMs` — a click before any wait occurs at
 *      exactly `seedMs`; each wait pumps its ms in virtualStepMs chunks with
 *      an exact final remainder; each click settleMs > 0 pumps its ms; each
 *      screenshot step pumps its effective settle before capturing;
 *   3. after steps, `advanceMs` is pumped in the same chunks;
 *   4. a final zero-delta rAF flush runs at the unchanged final instant.
 *
 * Example numbers (seed 1000, advanceMs 2000, virtualStepMs 16):
 *   brick-breaker level-select `[click, wait 900]`:
 *     click at 1000 -> wait pumps 900 (56 x 16 + 4) -> vnow 1900 ->
 *     post advance 2000 (125 x 16) -> final virtual 3900.
 *   random-dice difficulty `[wait 2000, click, wait 1200]`:
 *     wait 2000 -> click at 3000 -> wait 1200 -> vnow 4200 ->
 *     post advance 2000 -> final virtual 6200.
 *   zero-step menu cell `[]`: steps never run; final = seed + advanceMs.
 *
 * Returned targets:
 *   - steps EMPTY: `preStepsTargetVirtualMs` === `postStepsTargetVirtualMs`
 *     === `expectedTotalVirtualMs` = seedMs + advanceMs. AIR pumps to this
 *     instant in boot readiness and has zero post-steps delta (identical to
 *     the pre-M1485 single readiness pump, now exact instead of lattice
 *     rounded).
 *   - steps NON-EMPTY: `preStepsTargetVirtualMs` = seedMs (steps begin at
 *     the seed instant, like the original), `perStepPumpsMs[i]` is step i's
 *     pump, and `postStepsTargetVirtualMs` = `expectedTotalVirtualMs` =
 *     seedMs + sum(perStepPumpsMs) + advanceMs.
 *
 * Never throws on hostile input. `virtualStepMs` is echoed in the chunk
 * sequence only; totals are independent of it.
 */
export function planFrozenStepsTimeline(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const read = (key) => {
    try { return src[key]; } catch { return undefined; }
  };
  const seedNum = timelineFiniteNumber(read('seedMs') ?? read('frozenClockMs'));
  const seedMs = seedNum !== null && seedNum >= 0 ? Math.min(seedNum, STEP_ADVANCE_MAX_MS_CAP) : 0;
  const advanceNum = timelineFiniteNumber(read('advanceMs'));
  const advanceMs = advanceNum !== null && advanceNum >= 0 ? Math.min(advanceNum, STEP_ADVANCE_MAX_MS_CAP) : 0;
  const stepNum = timelineFiniteNumber(read('virtualStepMs') ?? read('stepMs'));
  const virtualStepMs = stepNum !== null && stepNum > 0 ? stepNum : STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS;
  const screenshotNum = timelineFiniteNumber(read('screenshotSettleMs'));
  const screenshotSettleMs = screenshotNum !== null && screenshotNum >= 0
    ? Math.min(Math.trunc(screenshotNum), STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS)
    : STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS;
  const rawSteps = read('steps');
  const steps = Array.isArray(rawSteps) ? rawSteps : [];
  const perStepPumpsMs = [];
  let pumpsTotal = 0;
  const limit = Math.min(steps.length, STEP_TIMELINE_MAX_STEPS);
  for (let i = 0; i < limit; i += 1) {
    const pump = frozenStepPumpMs(steps[i], { screenshotSettleMs });
    perStepPumpsMs.push(pump);
    pumpsTotal += pump;
  }
  const expectedTotalVirtualMs = seedMs + pumpsTotal + advanceMs;
  const hasSteps = perStepPumpsMs.length > 0;
  const preStepsTargetVirtualMs = hasSteps ? seedMs : expectedTotalVirtualMs;
  const postStepsTargetVirtualMs = expectedTotalVirtualMs;
  return {
    preStepsTargetVirtualMs,
    postStepsTargetVirtualMs,
    expectedTotalVirtualMs,
    perStepPumpsMs,
  };
}

/**
 * Sanitise one numeric field for an `advance` step: finite numbers only;
 * anything else (junk, strings, throwing coercions) yields `null`.
 */
export function sanitizeAdvanceNumber(value) {
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return null;
  }
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve a raw `advance` step request into an exact, bounded plan:
 * `{ frames, frameMs, ms, maxFrames, until }`.
 *
 * - `frameMs`: explicit `frameMs` (or its `stepMs` alias, matching the
 *   frozen driver's `stepMs` name), clamped to [1, 1000]; junk/absent
 *   falls back to `STEP_ADVANCE_DEFAULT_FRAME_MS` (16.6666667 ≈ 60fps).
 * - `frames`: explicit `frames` wins (truncated, >= 0); otherwise derived
 *   from `ms` (or its `simTime` alias) as `ceil(ms / frameMs)`; otherwise 0.
 * - `maxFrames`: explicit cap (truncated, >= 1); defaults to 600 when an
 *   `until` predicate is present (the predicate, not the nominal frame
 *   count, bounds the run) and to `frames` itself otherwise; always also
 *   capped at `STEP_ADVANCE_MAX_FRAMES_CAP`. The effective budget is
 *   `min(frames, maxFrames)` when a predicate is set and `frames > 0`,
 *   `maxFrames` when a predicate is set and `frames === 0` (an `until`
 *   with no nominal duration runs until the predicate fires or the cap
 *   binds), and `frames` otherwise.
 * - `until`: string predicate expression (bounded by the caller to
 *   `STEP_EVAL_MAX_CHARS`); non-strings/empty sanitise to `null`.
 *
 * Never throws on hostile input.
 */
export function resolveAdvancePlan(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const read = (key) => {
    try { return src[key]; } catch { return undefined; }
  };

  let frameMs = sanitizeAdvanceNumber(read('frameMs') ?? read('stepMs'));
  if (frameMs === null || frameMs < STEP_ADVANCE_MIN_FRAME_MS) {
    frameMs = STEP_ADVANCE_DEFAULT_FRAME_MS;
  } else if (frameMs > STEP_ADVANCE_MAX_FRAME_MS) {
    frameMs = STEP_ADVANCE_MAX_FRAME_MS;
  }

  const rawMs = sanitizeAdvanceNumber(read('ms') ?? read('simTime'));
  const ms = rawMs !== null && rawMs >= 0 ? Math.min(rawMs, STEP_ADVANCE_MAX_MS_CAP) : null;

  const framesNum = sanitizeAdvanceNumber(read('frames'));
  let frames;
  let exactMsTarget = null;
  if (framesNum !== null && framesNum >= 0) {
    frames = Math.trunc(framesNum);
  } else if (ms !== null && ms > 0) {
    frames = Math.ceil(ms / frameMs);
    // M1485: when frames are derived from `ms`, the LAST simulated frame
    // targets `startNowMs + ms` exactly instead of overshooting to
    // `ceil(ms / frameMs) * frameMs` (e.g. ms 900 at frameMs 16 = 57 frames
    // where the final frame advances only the 4ms remainder; simNowMs lands
    // on start + 900 with 0ms error, mirroring capture.mjs __advanceVirtual).
    exactMsTarget = ms;
  } else {
    frames = 0;
  }
  frames = Math.min(frames, STEP_ADVANCE_MAX_FRAMES_CAP);

  const hasUntil = typeof read('until') === 'string' && read('until').length > 0;
  const maxNum = sanitizeAdvanceNumber(read('maxFrames'));
  let maxFrames;
  if (maxNum !== null && maxNum >= 1) {
    maxFrames = Math.trunc(maxNum);
  } else if (hasUntil) {
    maxFrames = STEP_ADVANCE_DEFAULT_MAX_FRAMES;
  } else {
    maxFrames = frames;
  }
  maxFrames = Math.min(Math.max(maxFrames, 1), STEP_ADVANCE_MAX_FRAMES_CAP);

  const untilRaw = read('until');
  const until = typeof untilRaw === 'string' && untilRaw.length > 0 ? untilRaw : null;

  return { frames, frameMs, ms, maxFrames, until, exactMsTarget };
}

/**
 * Page-side expression for one `advance` step (M998). Staged inputs live on
 * `window.__airSampleStepAdvance` (plan object) and
 * `window.__airSampleStepAdvanceUntil` (predicate source string, may be
 * null) so arbitrary user expressions never need quoting into generated
 * code — same staging doctrine as the M978 eval wrapper.
 *
 * The pump, per simulated frame:
 *   1. read the game-visible start instant (`boot.now()`, falling back to
 *      the virtual clock's current instant),
 *   2. `target = start + (i+1) * frameMs` (absolute, so float drift never
 *      compounds across frames),
 *   3. `boot.setVirtualTime(target)` — scrubs the pinned boot clock, hence
 *      `performance.now()`, virtual `Date.now()` and timer deadlines all
 *      read `target` immediately,
 *   4. `boot.frameQueue.drain(target)` — invokes the game's pending rAF
 *      callbacks with the exact sim timestamp (each game loop re-registers
 *      for the next frame, exactly like a host tick; the drain snapshot
 *      semantics guarantee one game tick per simulated frame),
 *   5. `await Promise.resolve()` — flush microtasks queued by the drain,
 *   6. evaluate `until` (when set) in the game-document binding and stop
 *      early when truthy,
 *   7. every `yieldBatch` frames, `await` one bounded 0ms macrotask yield
 *      (CDP/GC/host progress only; never advances game time). Microtask
 *      stretches between yields cannot be interleaved by host rAF tasks.
 *
 * Around the loop the pump pauses the boot frame loop (`boot.stop()`) so host
 * ticks cannot interleave extra drains, and restarts it (`boot.start()`)
 * ONLY when this pump actually stopped a running loop (M1485 P1-2: a boot
 * loop already paused by `executeRunnerSteps` via `__airSamplePauseFrozen`
 * stays stopped; `loopWasStarted` records whether the loop was running before
 * `boot.stop()`). It calls `boot.resyncFrozenDriver(finalNowMs)` when exposed
 * (see the module-level frozen-driver limitation note; `driverResynced`
 * records the outcome). The pump deliberately never calls `boot.render(...)`:
 * a presenting render would drain the pending registration once more and
 * break the exact count — the restarted loop's next tick presents the pumped
 * pose.
 *
 * `until` verdicts are SYNC only (M998 r2): a thenable verdict is an
 * `untilError`, never awaited — awaiting real timers would stop at a
 * wall-clock-dependent frame and a never-settling predicate would hang
 * the step to the CDP timeout. When the boot clock is live (no
 * `setVirtualTime` — `boot.now()` follows wall time), the expression
 * records `scrubbed:false` and still drains the frame queue at the target
 * instant so the frame count stays exact; game `performance.now()` reads
 * then follow the host clock (the step merely pumps frames).
 * Fake/minimal boots without `frameQueue`/`setVirtualTime` degrade the
 * same way instead of throwing.
 *
 * Returns (via CDP `returnByValue`, no JSON.stringify — the IIFE is async):
 * `{ ok, framesRun, simNowMs, startNowMs, frameMs, untilMet, scrubbed,
 *    drainedFrames, loopPaused, loopRestarted, loopWasStarted, driverResynced,
 *    yields, untilError }`. Page exceptions degrade to `ok:false` records,
 * never a throw across the CDP boundary.
 */
export const STEP_ADVANCE_EXPRESSION = [
  '(async () => {',
  '  const plan = window.__airSampleStepAdvance || {};',
  '  const untilSrc = window.__airSampleStepAdvanceUntil || null;',
  '  const frameMs = Number(plan.frameMs) > 0 ? Number(plan.frameMs) : 16.6666667;',
  '  const exactMs = Number(plan.exactMs) > 0 ? Number(plan.exactMs) : null;',
  '  const budget = Number(plan.budget) >= 0 ? Math.trunc(Number(plan.budget)) : 0;',
  '  const yieldBatch = Number(plan.yieldBatch) >= 1 ? Math.trunc(Number(plan.yieldBatch)) : 12;',
  '  const boot = window.__airSampleBoot || null;',
  '  const gameWindow = boot && boot.window && typeof boot.window === "object" ? boot.window : null;',
  '  let doc = null;',
  '  if (gameWindow && gameWindow.document) doc = gameWindow.document;',
  '  if (!doc && boot && boot.webhost && boot.webhost.document) doc = boot.webhost.document;',
  '  if (!doc && boot && boot.webhost && boot.webhost.window && boot.webhost.window.document) doc = boot.webhost.window.document;',
  '  if (!doc) doc = window.document;',
  '  const win = gameWindow;',
  '  function readNow() {',
  '    try {',
  '      if (boot && typeof boot.now === "function") {',
  '        const v = boot.now();',
  '        if (typeof v === "number" && Number.isFinite(v)) return v;',
  '      }',
  '    } catch (e) { /* fall through */ }',
  '    try {',
  '      if (win && win.performance && typeof win.performance.now === "function") return win.performance.now();',
  '    } catch (e) { /* fall through */ }',
  '    return 0;',
  '  }',
  '  const startNowMs = readNow();',
  '  let untilFn = null;',
  '  if (typeof untilSrc === "string" && untilSrc.length > 0) {',
  '    try {',
  '      untilFn = new Function("boot", "document", "gameWindow", "win", "return (" + untilSrc + "\\n);");',
  '    } catch (e) {',
  '      return { ok: false, framesRun: 0, simNowMs: startNowMs, startNowMs, frameMs, untilMet: false, scrubbed: false, drainedFrames: 0, untilError: String(e && e.message ? e.message : e) };',
  '    }',
  '  }',
  '  let framesRun = 0;',
  '  let untilMet = false;',
  '  let untilError = null;',
  '  let scrubbed = false;',
  '  let drainedFrames = 0;',
  '  let loopPaused = false;',
  '  let loopRestarted = false;',
  '  let loopWasStarted = false;',
  '  let driverResynced = false;',
  '  let yields = 0;',
  '  // Pause the boot host loop for the whole pump: a host tick firing on a',
  '  // yield would drain the same frame queue and consume the game pending',
  '  // registration, silently breaking the exact frame count (M998 r1 P1-1).',
  '  // M1485 P1-2: record whether this pump actually stopped a RUNNING loop.',
  '  // When executeRunnerSteps already paused the loop for frozen steps, boot',
  '  // is stopped (boot.started === false and boot.stop() returns false); the',
  '  // pump must then leave it stopped and finish() must NOT call boot.start(),',
  '  // otherwise a live host rAF registration drifts the frozen clock past the',
  '  // post-steps target. Minimal/fake boots without a started flag keep the',
  '  // legacy stop()/start() behaviour.',
  '  try {',
  '    if (boot && typeof boot.stop === "function") {',
  '      try {',
  '        const startedBefore = boot.started === true;',
  '        let stopResult;',
  '        try { stopResult = boot.stop(); } catch (e) { stopResult = undefined; }',
  '        const alreadyStopped = startedBefore === false && stopResult === false;',
  '        loopWasStarted = !alreadyStopped;',
  '        loopPaused = loopWasStarted;',
  '      } catch (e) { loopPaused = false; loopWasStarted = false; }',
  '    }',
  '  } catch (e) { /* hostile boot: batched yields still bound interleave */ }',
  '  function finish(extra) {',
  '    // Restart the paused host loop exactly once, on every exit path, so',
  '    // the next host tick can present the pumped pose — but ONLY when this',
  '    // pump was the one that stopped a running loop (M1485 P1-2). Never',
  '    // render here: a presenting render would drain the pending registration',
  '    // again.',
  '    let restarted = loopRestarted;',
  '    if (loopWasStarted && loopPaused && !restarted && boot && typeof boot.start === "function") {',
  '      try { boot.start(); restarted = true; } catch (e) { restarted = false; }',
  '    }',
  '    let resynced = driverResynced;',
  '    if (!resynced && boot && typeof boot.resyncFrozenDriver === "function") {',
  '      try { boot.resyncFrozenDriver(readNow()); resynced = true; } catch (e) { resynced = false; }',
  '    }',
  '    const base = { ok: false, framesRun, simNowMs: readNow(), startNowMs, frameMs, untilMet, scrubbed, drainedFrames, loopPaused, loopRestarted: restarted, loopWasStarted, driverResynced: resynced, yields, untilError };',
  '    return Object.assign(base, extra || {});',
  '  }',
  '  try {',
  '    for (let i = 0; i < budget; i += 1) {',
  '      // M1485: when the frame budget was derived from `ms`, clamp the last',
  '      // frame to startNowMs + exactMs so the total virtual advance is exact',
  '      // (e.g. 900ms at 16ms/frame = 56 x 16 + 4, simNowMs +900 exactly).',
  '      const target = exactMs !== null',
  '        ? startNowMs + Math.min((i + 1) * frameMs, exactMs)',
  '        : startNowMs + (i + 1) * frameMs;',
  '      if (boot && typeof boot.setVirtualTime === "function") {',
  '        try { boot.setVirtualTime(target); scrubbed = true; } catch (e) { scrubbed = false; }',
  '      }',
  '      if (boot && boot.frameQueue && typeof boot.frameQueue.drain === "function") {',
  '        try {',
  '          const res = boot.frameQueue.drain(target);',
  '          const n = res && typeof res.invoked === "number" ? res.invoked : (res && typeof res.drained === "number" ? res.drained : 0);',
  '          drainedFrames += Math.max(0, n);',
  '        } catch (e) { /* queue implementations absorb callback errors */ }',
  '      }',
  '      framesRun = i + 1;',
  '      await Promise.resolve();',
  '      if (untilFn) {',
  '        let verdict;',
  '        try { verdict = untilFn(boot, doc, gameWindow, win); }',
  '        catch (e) {',
  '          untilError = String(e && e.message ? e.message : e);',
  '          break;',
  '        }',
  '        // Sync verdicts only (M998 r1 P2): awaiting a thenable would stop',
  '        // at a wall-clock-dependent frame, and a never-settling predicate',
  '        // would hang the step until the CDP timeout. A thenable verdict',
  '        // is reported as an untilError instead of being awaited.',
  '        if (verdict && typeof verdict.then === "function") {',
  '          untilError = "until predicate returned a promise; advance until verdicts must be synchronous";',
  '          break;',
  '        }',
  '        if (verdict) { untilMet = true; break; }',
  '      }',
  '      // Batched bounded 0ms macrotask yield (M938 GAME_AGE_PUMP_BATCH',
  '      // precedent): one yield per yieldBatch frames lets CDP/GC and the',
  '      // host compositor make progress, while microtask-only stretches',
  '      // between yields cannot be interleaved by host rAF tasks and do',
  '      // not pay the ~20ms/frame Windows timer cost. Never advances game',
  '      // time (the virtual clock only moves via scrub + drain above).',
  '      if ((i + 1) % yieldBatch === 0 && i + 1 < budget) {',
  '        yields += 1;',
  '        await new Promise((resolve) => { setTimeout(resolve, 0); });',
  '      }',
  '    }',
  '  } catch (e) {',
  '    return finish({ ok: false, error: String(e && e.message ? e.message : e) });',
  '  }',
  '  return finish({ ok: untilError === null });',
  '})()',
].join('\n');
