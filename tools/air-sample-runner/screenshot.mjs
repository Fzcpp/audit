/**
 * Headless screenshot capture helpers for the air sample runner (M566).
 *
 * Background: the sample runner boots the original game page in headless Chrome through CDP
 * and captures a `Page.captureScreenshot` PNG after a presented frame. For `webgl2-3d` games
 * the screen canvas is a WebGL2 canvas owned by the boot WebGL2 context; with a
 * non-preserved drawing buffer the buffer is cleared after compositing and a CDP
 * screenshot taken on a later compositor frame can come back empty/blank. The runner pairs
 * this helper with two mitigations:
 *   1. `runner-page.mjs` / `browser-boot.mjs` force `preserveDrawingBuffer: true` on the
 *      boot `contextAttributes` unless disabled (`?preserve-drawing-buffer=0`), so the last
 *      drawn frame stays readable for compositor capture and `canvas.toDataURL`; the boot's
 *      own WebGL2 default is preserved since M609, so this override is a belt-and-braces
 *      guard for caller-supplied attributes that disable it.
 *   2. `captureSampleScreenshot` waits for two animation frames (a boot render tick and the
 *      following presented frame), retries `Page.captureScreenshot` after another presented
 *      frame when the response is empty or throws, and finally falls back to evaluating
 *      `toDataURL('image/png')` on the AIR screen canvas (`#air-canvas`, else the first
 *      canvas). Every path is fail-closed: empty bytes return `bytes: null` with the recorded
 *      attempt errors so the runner report still fails on a missing screenshot. Every error
 *      collected in `errors` (settle timeout, frame-wait, CDP capture attempt, fallback
 *      rescue) is retained on the result and hard-gates the sample report (M1412). The
 *      canvas-toDataURL rescue path additionally sets `fallback: true` on the result so the
 *      sample report can hard-gate on the fallback itself (M1512) even if a caller supplies
 *      a fallback capture with no error strings recorded.
 *
 * Pure Node 20 helper: the CDP client and session id are injected; no Chrome launch, no
 * timers beyond awaiting the injected CDP `Runtime.evaluate` / `Page.captureScreenshot`.
 *
 * Determinism gate (M738): captures of adaptive-quality games (boxhead-style
 * `renderScale` × auto-quality tier ladders) vary with headless frame times, so
 * `captureSampleScreenshot` can first run a `settleExpression` — an in-page poll
 * that resolves only once the stage backing size has been stable across
 * consecutive animation frames — and record the stage backing size it observed
 * (`stageBacking`) alongside the PNG bytes. An optional wall-clock settle
 * (`settleMs`, M938) additionally sleeps that long before the first capture
 * (the `--settle-ms` parity knob against the original capture tool's
 * post-load settle) and records the effective value as `settleMs` on every
 * result (0/absent preserves the legacy no-sleep path). The settle poll proceeds
 * best-effort when the expression fails or never stabilises, but the failure is
 * recorded in `errors` — and M1412 makes any non-empty `errors` array a hard gate
 * failure in the sample report (`pass = false` with `screenshot-errors`), even
 * when bytes were later captured (retry / canvas fallback rescue never rescues a
 * report that recorded capture errors). The default settle waits for a streak of
 * identical consecutive stage
 * backing reads (width/height/canvasId, `DEFAULT_STAGE_SETTLE_STABLE_READS`
 * by default, M808) over at most `DEFAULT_STAGE_SETTLE_MAX_POLLS` frames; two
 * equal reads could still sit inside one auto-quality evaluation window
 * before the next tier step resizes the backing (M715: tier adaptations are
 * driven by multi-frame averages and media-gate holds, not per-frame), so the
 * streak — not a single equal pair — is the capture gate. The stage canvas is
 * `#stage` (a game-owned renderer canvas on the real page) when present and
 * sized, else `#air-canvas`, else the largest visible canvas. Callers pin the
 * game's quality settings via the runner page (`?pin-render-scale` /
 * `?pin-auto-quality=0`) so the usual case settles after one clean streak.
 *
 * Step-driven checkpoints (M978): `--steps-file` `{type:'screenshot'}` steps must
 * NOT run the streak poll above — on a live-animated 3D canvas the poll budget
 * (60 rAFs) costs ~1s at best, and a stuck/slow compositor can stretch a single
 * checkpoint to the whole steps timeout (M972 measured 63.4s, holding a browser
 * slot fleet-wide). Step captures therefore pass `stepFastSettle: true` (with an
 * optional bounded `stepSettleMs` wall settle, default 50ms via
 * `--step-screenshot-settle-ms`): the settle-stability loop is bypassed, capture
 * proceeds once the stage backing dimensions are valid (a ≤2-poll read resolves
 * as soon as a sized canvas exists), after ≤2 rAFs. The default (non-step) path
 * is byte-for-byte the legacy streak settle — only step callers opt in.
 */

export const DEFAULT_SCREENSHOT_WAIT_EXPRESSION =
  'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))';

export const DEFAULT_SCREEN_CANVAS_ID = 'air-canvas';

// Stage canvas ids watched by the settle poll (M738 round 2): the game's own
// renderer canvas can live outside the virtual document — boxhead prepends a
// `renderer.domElement` with `id = 'stage'` to the real body — so `#stage` is
// preferred over the AIR host canvas `#air-canvas`, which only reflects the
// boot-time screen size and would settle instantly while the game's backing
// (renderScale × auto-quality tier) is still moving.
export const DEFAULT_STAGE_CANVAS_IDS = ['stage', 'air-canvas'];

// M808 stable-tier wait: frames the stage backing must read identically (same
// width/height AND canvasId) before capture may proceed, and the poll budget
// after which the settle reports unstable. M738 settled on a single equal
// pair (2 reads); an auto-quality tier step lands only after its frame-time
// average crosses a threshold (M715), so two equal reads can precede a resize
// by several frames and the capture still lands at the pre-step tier. The
// streak is the gate; both stay overridable per call via
// `buildStageSettleExpression` / `captureSampleScreenshot` options.
export const DEFAULT_STAGE_SETTLE_STABLE_READS = 5;
export const DEFAULT_STAGE_SETTLE_MAX_POLLS = 60;

/**
 * Build the in-page settle expression (M738, streak gate M808) for a chosen
 * stable-read streak and poll budget. Resolves with a JSON string
 * `{ ok, stable, polls, stageBacking }` once the stage backing read is
 * identical (width/height/canvasId) for `stableReads` consecutive animation
 * frames (or after the poll budget is exhausted, with `stable: false`). The
 * stage canvas is `#stage` (a game-owned renderer canvas on the real page)
 * when present and sized, else `#air-canvas`, else the largest visible
 * canvas — the AIR host canvas alone would settle instantly at boot size
 * while the game's own backing (renderScale × auto-quality tier) is still
 * moving. `stageBacking` is the last *read* `{ width, height, canvasId }`
 * (width/height null when no canvas exists; null backing never reports
 * stable and resets the streak), so the caller can record the size the
 * screenshot was taken at.
 */
export function buildStageSettleExpression(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawStreak = Number(opts.stableReads);
  const stableReads = Number.isInteger(rawStreak) && rawStreak >= 1
    ? rawStreak
    : DEFAULT_STAGE_SETTLE_STABLE_READS;
  const rawBudget = Number(opts.maxPolls);
  const maxPolls = Number.isInteger(rawBudget) && rawBudget >= stableReads
    ? rawBudget
    : DEFAULT_STAGE_SETTLE_MAX_POLLS;
  return [
  'new Promise((resolve) => {',
  '  let polls = 0;',
  '  let streak = 0;',
  '  let prev = null;',
  '  let last = { width: null, height: null, canvasId: null };',
  '  function pickCanvas() {',
  '    const ids = ["stage", "air-canvas"];',
  '    for (let i = 0; i < ids.length; i += 1) {',
  '      const c = document.getElementById(ids[i]);',
  '      if (c && typeof c.width === "number" && c.width > 0 && typeof c.height === "number" && c.height > 0) return c;',
  '    }',
  '    const all = document.querySelectorAll ? document.querySelectorAll("canvas") : [];',
  '    let best = null;',
  '    for (let i = 0; i < all.length; i += 1) {',
  '      const c = all[i];',
  '      if (!c || typeof c.width !== "number" || !(c.width > 0) || typeof c.height !== "number" || !(c.height > 0)) continue;',
  '      const r = typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : { width: c.clientWidth || 0, height: c.clientHeight || 0 };',
  '      if (!r || !(r.width > 0) || !(r.height > 0)) continue;',
  '      if (!best || c.width * c.height > best.width * best.height) best = c;',
  '    }',
  '    return best;',
  '  }',
  '  function readBacking() {',
  '    const c = pickCanvas();',
  '    const w = c && typeof c.width === "number" && c.width > 0 ? c.width : null;',
  '    const h = c && typeof c.height === "number" && c.height > 0 ? c.height : null;',
  '    return { width: w, height: h, canvasId: c && c.id ? String(c.id) : null };',
  '  }',
  '  function tick() {',
  '    polls += 1;',
  '    last = readBacking();',
  '    // Null backing never counts as stable (M738 round 2) and resets the',
  '    // streak (M808): identical no-canvas reads must not accumulate.',
  '    // A tier step changes width/height and can also swap which canvas is',
  '    // picked, so the streak requires width, height AND canvasId to agree.',
  '    const sized = last.width !== null && last.height !== null;',
  '    if (sized && prev !== null && last.width === prev.width && last.height === prev.height && last.canvasId === prev.canvasId) {',
  '      streak += 1;',
  '    } else if (sized) {',
  '      streak = 1;',
  '    } else {',
  '      streak = 0;',
  '    }',
  `    const stable = sized && streak >= ${stableReads};`,
  `    if (stable || polls >= ${maxPolls}) {`,
  '      resolve(JSON.stringify({ ok: true, stable, polls, stageBacking: last }));',
  '      return;',
  '    }',
  '    prev = last;',
  '    requestAnimationFrame(tick);',
  '  }',
  '  requestAnimationFrame(tick);',
  '})',
  ].join('\n');
}

export const DEFAULT_STAGE_SETTLE_EXPRESSION = buildStageSettleExpression();

// M978: step-checkpoint fast path. `stepSettleMs` is the optional wall settle
// applied before a step capture (bounded [0, 10000] by the runner CLI / step
// sanitiser); the in-page probe below polls the stage backing at most twice
// (2 rAFs) and resolves as soon as a sized canvas exists — it never waits for
// pixel/backing stability, so an animated canvas cannot stall a checkpoint.
export const STEP_SCREENSHOT_SETTLE_MAX_MS = 10000;
export const DEFAULT_STEP_SCREENSHOT_SETTLE_MS = 50;

/** Sanitize a step-screenshot wall settle (M978): finite [0, 10000] wins, junk -> null. */
export function sanitizeStepSettleMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > STEP_SCREENSHOT_SETTLE_MAX_MS) return null;
  return value;
}

/**
 * Build the fast step-settle probe (M978): reads the stage backing (`#stage`,
 * else `#air-canvas`, else the largest visible canvas — same picker as the
 * streak settle) on at most 2 animation frames and resolves
 * `{ ok:true, stable:true, polls, stageBacking }` immediately once a sized
 * canvas exists. Missing canvas after 2 polls still resolves (capture
 * proceeds; the CDP/canvas paths fail closed on their own). Never polls for
 * stability: strings are capped to 3000 bytes by the runner report path.
 */
export function buildFastStageSettleExpression() {
  return [
  'new Promise((resolve) => {',
  '  let polls = 0;',
  '  let last = { width: null, height: null, canvasId: null };',
  '  function pickCanvas() {',
  '    const ids = ["stage", "air-canvas"];',
  '    for (let i = 0; i < ids.length; i += 1) {',
  '      const c = document.getElementById(ids[i]);',
  '      if (c && typeof c.width === "number" && c.width > 0 && typeof c.height === "number" && c.height > 0) return c;',
  '    }',
  '    const all = document.querySelectorAll ? document.querySelectorAll("canvas") : [];',
  '    let best = null;',
  '    for (let i = 0; i < all.length; i += 1) {',
  '      const c = all[i];',
  '      if (!c || typeof c.width !== "number" || !(c.width > 0) || typeof c.height !== "number" || !(c.height > 0)) continue;',
  '      const r = typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : { width: c.clientWidth || 0, height: c.clientHeight || 0 };',
  '      if (!r || !(r.width > 0) || !(r.height > 0)) continue;',
  '      if (!best || c.width * c.height > best.width * best.height) best = c;',
  '    }',
  '    return best;',
  '  }',
  '  function tick() {',
  '    polls += 1;',
  '    const c = pickCanvas();',
  '    const w = c && typeof c.width === "number" && c.width > 0 ? c.width : null;',
  '    const h = c && typeof c.height === "number" && c.height > 0 ? c.height : null;',
  '    last = { width: w, height: h, canvasId: c && c.id ? String(c.id) : null };',
  '    if ((w !== null && h !== null) || polls >= 2) {',
  '      resolve(JSON.stringify({ ok: true, stable: w !== null && h !== null, polls, stageBacking: last }));',
  '      return;',
  '    }',
  '    requestAnimationFrame(tick);',
  '  }',
  '  requestAnimationFrame(tick);',
  '})',
  ].join('\n');
}

export const DEFAULT_FAST_STAGE_SETTLE_EXPRESSION = buildFastStageSettleExpression();

/** Parse a settle-expression result value into `{ stable, polls, stageBacking }` or null. */
export function parseStageSettleResult(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const backing = parsed.stageBacking && typeof parsed.stageBacking === 'object' ? parsed.stageBacking : null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  return {
    // A null backing can never be a settled stage (M738 round 2), even if a
    // caller-supplied expression claims otherwise.
    stable: parsed.stable === true && num(backing && backing.width) !== null && num(backing && backing.height) !== null,
    polls: typeof parsed.polls === 'number' && Number.isFinite(parsed.polls) ? parsed.polls : null,
    stageBacking: backing
      ? {
        width: num(backing.width),
        height: num(backing.height),
        canvasId: typeof backing.canvasId === 'string' && backing.canvasId.length > 0
          ? backing.canvasId
          : null,
      }
      : { width: null, height: null, canvasId: null },
  };
}

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

function errorMessageOf(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

function base64ToBytes(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  try {
    const bytes = new Uint8Array(Buffer.from(text, 'base64'));
    return bytes.byteLength > 0 ? bytes : null;
  } catch {
    return null;
  }
}

/** Decode a `data:image/png;base64,...` URL into PNG bytes; null when absent/empty. */
export function decodePngDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) return null;
  return base64ToBytes(dataUrl.slice(PNG_DATA_URL_PREFIX.length));
}

/**
 * Build the in-page expression that reads the AIR screen canvas as a PNG data URL. Returns a
 * JSON string `{ ok, dataUrl?, error? }` so the result survives `returnByValue`.
 */
export function buildCanvasDataUrlExpression(canvasId = DEFAULT_SCREEN_CANVAS_ID) {
  const id = typeof canvasId === 'string' && canvasId.length > 0 ? canvasId : DEFAULT_SCREEN_CANVAS_ID;
  return [
    'JSON.stringify((() => {',
    `  const c = document.getElementById(${JSON.stringify(id)}) || (document.querySelector ? document.querySelector('canvas') : null);`,
    '  if (!c || typeof c.toDataURL !== "function") return { ok: false, error: "no-canvas" };',
    '  try {',
    '    const dataUrl = c.toDataURL("image/png");',
    '    return { ok: true, dataUrl: typeof dataUrl === "string" ? dataUrl : "" };',
    '  } catch (e) {',
    '    return { ok: false, error: String(e && e.message ? e.message : e) };',
    '  }',
    '})())',
  ].join('\n');
}

/**
 * Capture a PNG screenshot through CDP. Resolves `{ bytes, via, attempts, errors }`:
 * `via` is `'cdp'` for `Page.captureScreenshot`, `'canvas-toDataURL'` for the canvas fallback
 * (which also sets `fallback: true`; `fallback` is `false` on every other path), or null
 * with `bytes: null` when every path failed/returned empty data.
 *
 * Options:
 *   format             'png' (default) forwarded to Page.captureScreenshot
 *   maxAttempts        CDP screenshot attempts (default 2, >= 1)
 *   waitFrames         wait for two rAFs before the first attempt and between retries (default true)
 *   canvasFallback     evaluate the AIR canvas toDataURL fallback when CDP capture fails (default true)
 *   canvasId           preferred canvas id for the fallback (default 'air-canvas')
 *   waitExpression     custom rAF wait expression
 *   settleExpression   in-page gate-settle expression run before the first capture and
 *                      recorded (M738); pass `false` to skip, a string to override,
 *                      default built from `settleStableReads` / `settleMaxPolls`
 *   settleStableReads  consecutive identical backing reads required to settle
 *                      (M808; default `DEFAULT_STAGE_SETTLE_STABLE_READS`)
 *   settleMaxPolls     settle poll budget before reporting unstable
 *                      (M808; default `DEFAULT_STAGE_SETTLE_MAX_POLLS`)
 *   settleMs           wall-clock ms to sleep before the first capture
 *                      (M938; default 0 = no sleep, legacy behavior). Junk
 *                      (negative/NaN/non-numeric) sanitises to 0. `sleep`
 *                      injects the delay (defaults to `setTimeout`).
 *   stepFastSettle     M978 step-checkpoint fast path (default false — legacy
 *                      streak settle). When true, the streak stability poll is
 *                      bypassed for a ≤2-poll valid-backing probe (animated
 *                      canvases cannot stall a step checkpoint for ~60s);
 *                      `settleExpression: false` still skips entirely and an
 *                      explicit `settleExpression` string still wins.
 *   stepSettleMs       M978 optional wall settle for step captures (bounded
 *                      [0, 10000], default 0 here; the runner CLI defaults it
 *                      to `DEFAULT_STEP_SCREENSHOT_SETTLE_MS`. Junk/out-of-
 *                      range sanitises to 0). Slept before the fast probe.
 *
 * Resolves `{ bytes, via, fallback, attempts, errors, stageBacking, settle, settleMs, stepSettleMs }` where
 * `stageBacking` is the settle poll's last read backing size
 * (`{ width: null, height: null, canvasId: null }` when the settle never ran
 * or found no canvas), `settle` is `{ stable, polls }`
 * (`stable: null` when skipped/failed), `settleMs` is the effective wall
 * settle slept (M938), and `stepSettleMs` is the effective step wall settle
 * (M978; 0 on the legacy path).
 */
export async function captureSampleScreenshot(cdp, sessionId, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!cdp || typeof cdp.send !== 'function') {
    throw new TypeError('captureSampleScreenshot requires a CDP client with send()');
  }
  const format = typeof opts.format === 'string' && opts.format.length > 0 ? opts.format : 'png';
  const rawAttempts = Number(opts.maxAttempts);
  const maxAttempts = Number.isInteger(rawAttempts) && rawAttempts >= 1 ? rawAttempts : 2;
  const waitFrames = opts.waitFrames !== false;
  const canvasFallback = opts.canvasFallback !== false;
  const canvasId = typeof opts.canvasId === 'string' && opts.canvasId.length > 0 ? opts.canvasId : DEFAULT_SCREEN_CANVAS_ID;
  const waitExpression = typeof opts.waitExpression === 'string' && opts.waitExpression.length > 0
    ? opts.waitExpression
    : DEFAULT_SCREENSHOT_WAIT_EXPRESSION;
  // M978: step checkpoints opt into the fast settle (≤2-poll valid-backing
  // probe, no stability wait); every other caller keeps the legacy streak
  // poll byte-for-byte. An explicit `settleExpression: false` / string still
  // wins over the flag so existing call-site overrides keep working.
  const stepFastSettle = opts.stepFastSettle === true;
  const settleExpression = opts.settleExpression === false
    ? null
    : (typeof opts.settleExpression === 'string' && opts.settleExpression.length > 0
      ? opts.settleExpression
      : (stepFastSettle
        ? buildFastStageSettleExpression()
        : buildStageSettleExpression({
          stableReads: opts.settleStableReads,
          maxPolls: opts.settleMaxPolls,
        })));
  // M938: wall-clock settle before the first capture (`--settle-ms` parity
  // with the original capture tool). Junk sanitises to 0 (legacy no-sleep);
  // the effective value rides on every result shape below. Hostile values
  // (Symbol, throwing valueOf) degrade to 0 instead of throwing.
  let rawSettleMs = Number.NaN;
  try { rawSettleMs = Number(opts.settleMs); } catch { rawSettleMs = Number.NaN; }
  const settleMs = Number.isFinite(rawSettleMs) && rawSettleMs > 0 ? rawSettleMs : 0;
  const settleSleep = typeof opts.sleep === 'function'
    ? opts.sleep
    : ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  // M978: bounded step wall settle (only consulted on the step fast path;
  // the legacy `settleMs` sleep above is unchanged for main captures).
  let rawStepSettleMs = Number.NaN;
  try { rawStepSettleMs = Number(opts.stepSettleMs); } catch { rawStepSettleMs = Number.NaN; }
  const stepSettleMs = stepFastSettle
    && Number.isFinite(rawStepSettleMs) && rawStepSettleMs > 0 && rawStepSettleMs <= STEP_SCREENSHOT_SETTLE_MAX_MS
    ? rawStepSettleMs
    : 0;
  const errors = [];
  let attempts = 0;
  let stageBacking = { width: null, height: null, canvasId: null };
  let settle = { stable: null, polls: null };

  async function runStageSettle() {
    if (!settleExpression) return;
    try {
      const res = await cdp.send('Runtime.evaluate', {
        expression: settleExpression,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      const raw = res && res.result && typeof res.result.value === 'string' ? res.result.value : null;
      const parsed = parseStageSettleResult(raw);
      if (parsed) {
        stageBacking = parsed.stageBacking;
        settle = { stable: parsed.stable, polls: parsed.polls };
        if (!parsed.stable) errors.push('stage settle did not stabilize within poll budget');
      } else {
        errors.push('stage settle returned no parseable result');
      }
    } catch (err) {
      errors.push(`stage settle failed: ${errorMessageOf(err)}`);
    }
  }

  async function waitPresentedFrame() {
    if (!waitFrames) return;
    try {
      await cdp.send('Runtime.evaluate', {
        expression: waitExpression,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
    } catch (err) {
      errors.push(`frame-wait: ${errorMessageOf(err)}`);
    }
  }

  if (settleMs > 0) {
    try {
      await settleSleep(settleMs);
    } catch (err) {
      errors.push(`settle sleep failed: ${errorMessageOf(err)}`);
    }
  }
  if (stepSettleMs > 0) {
    try {
      await settleSleep(stepSettleMs);
    } catch (err) {
      errors.push(`step settle sleep failed: ${errorMessageOf(err)}`);
    }
  }
  await runStageSettle();
  await waitPresentedFrame();
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts = attempt;
    try {
      const shotRes = await cdp.send('Page.captureScreenshot', {
        format,
        fromSurface: true,
        captureBeyondViewport: false,
      }, sessionId);
      const data = shotRes && typeof shotRes.data === 'string' ? shotRes.data : '';
      if (data) {
        const bytes = base64ToBytes(data);
        if (bytes) return { bytes, via: 'cdp', fallback: false, attempts, errors, stageBacking, settle, settleMs, stepSettleMs };
        errors.push('cdp capture returned undecodable base64');
      } else {
        errors.push('cdp capture returned no data');
      }
    } catch (err) {
      errors.push(`cdp capture failed: ${errorMessageOf(err)}`);
    }
    if (attempt < maxAttempts) await waitPresentedFrame();
  }

  if (canvasFallback) {
    await waitPresentedFrame();
    try {
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: buildCanvasDataUrlExpression(canvasId),
        returnByValue: true,
      }, sessionId);
      const raw = evalRes && evalRes.result && typeof evalRes.result.value === 'string'
        ? evalRes.result.value
        : null;
      if (raw) {
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
        if (parsed && parsed.ok === true) {
          const bytes = decodePngDataUrl(parsed.dataUrl);
          if (bytes) return { bytes, via: 'canvas-toDataURL', fallback: true, attempts, errors, stageBacking, settle, settleMs, stepSettleMs };
          errors.push('canvas toDataURL did not return non-empty PNG bytes');
        } else {
          errors.push(`canvas toDataURL unavailable${parsed && parsed.error ? `: ${parsed.error}` : ''}`);
        }
      } else {
        errors.push('canvas toDataURL evaluate returned no value');
      }
    } catch (err) {
      errors.push(`canvas toDataURL failed: ${errorMessageOf(err)}`);
    }
  }

  return { bytes: null, via: null, fallback: false, attempts, errors, stageBacking, settle, settleMs, stepSettleMs };
}
