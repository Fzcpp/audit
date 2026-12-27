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
 *      attempt errors so the runner report still fails on a missing screenshot.
 *
 * Pure Node 20 helper: the CDP client and session id are injected; no Chrome launch, no
 * timers beyond awaiting the injected CDP `Runtime.evaluate` / `Page.captureScreenshot`.
 *
 * Determinism gate (M738): captures of adaptive-quality games (boxhead-style
 * `renderScale` × auto-quality tier ladders) vary with headless frame times, so
 * `captureSampleScreenshot` can first run a `settleExpression` — an in-page poll
 * that resolves only once the stage backing size has been stable across
 * consecutive animation frames — and record the stage backing size it observed
 * (`stageBacking`) alongside the PNG bytes. The settle poll is best-effort: a
 * failing/absent expression is recorded in `errors` and capture proceeds, as
 * before. The default settle waits for two identical consecutive stage
 * backing reads (width/height) over at most ~30 frames; the stage canvas is
 * `#stage` (a game-owned renderer canvas on the real page) when present and
 * sized, else `#air-canvas`, else the largest visible canvas. Callers pin the
 * game's quality settings via the runner page (`?pin-render-scale` /
 * `?pin-auto-quality=0`) so the usual case settles on the first pair of reads.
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

/**
 * In-page settle expression (M738): resolves with a JSON string
 * `{ ok, stable, polls, stageBacking }` once the stage canvas backing size is
 * identical across two consecutive animation frames (or after the poll budget
 * is exhausted, with `stable: false`). The stage canvas is `#stage` (a
 * game-owned renderer canvas on the real page) when present and sized, else
 * `#air-canvas`, else the largest visible canvas — the AIR host canvas alone
 * would settle instantly at boot size while the game's own backing
 * (renderScale × auto-quality tier) is still moving. `stageBacking` is the
 * last *read* `{ width, height, canvasId }` (width/height null when no canvas
 * exists; null backing never reports stable), so the caller can record the
 * size the screenshot was taken at.
 */
export const DEFAULT_STAGE_SETTLE_EXPRESSION = [
  'new Promise((resolve) => {',
  '  let polls = 0;',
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
  '    // Null backing never counts as stable (M738 round 2): two consecutive',
  '    // no-canvas reads must not resolve as a settled capture.',
  '    const stable = prev !== null && last.width !== null && last.height !== null',
  '      && last.width === prev.width && last.height === prev.height;',
  '    if (stable || polls >= 30) {',
  '      resolve(JSON.stringify({ ok: true, stable, polls, stageBacking: last }));',
  '      return;',
  '    }',
  '    prev = last;',
  '    requestAnimationFrame(tick);',
  '  }',
  '  requestAnimationFrame(tick);',
  '})',
].join('\n');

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
 * `via` is `'cdp'` for `Page.captureScreenshot`, `'canvas-toDataURL'` for the canvas fallback,
 * or null with `bytes: null` when every path failed/returned empty data.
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
 *                      default `DEFAULT_STAGE_SETTLE_EXPRESSION`
 *
 * Resolves `{ bytes, via, attempts, errors, stageBacking, settle }` where
 * `stageBacking` is the settle poll's last read backing size
 * (`{ width: null, height: null, canvasId: null }` when the settle never ran
 * or found no canvas) and `settle` is `{ stable, polls }`
 * (`stable: null` when skipped/failed).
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
  const settleExpression = opts.settleExpression === false
    ? null
    : (typeof opts.settleExpression === 'string' && opts.settleExpression.length > 0
      ? opts.settleExpression
      : DEFAULT_STAGE_SETTLE_EXPRESSION);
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
        if (bytes) return { bytes, via: 'cdp', attempts, errors, stageBacking, settle };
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
          if (bytes) return { bytes, via: 'canvas-toDataURL', attempts, errors, stageBacking, settle };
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

  return { bytes: null, via: null, attempts, errors, stageBacking, settle };
}
