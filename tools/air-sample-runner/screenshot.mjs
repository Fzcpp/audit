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
 */

export const DEFAULT_SCREENSHOT_WAIT_EXPRESSION =
  'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))';

export const DEFAULT_SCREEN_CANVAS_ID = 'air-canvas';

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
  const errors = [];
  let attempts = 0;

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
        if (bytes) return { bytes, via: 'cdp', attempts, errors };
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
          if (bytes) return { bytes, via: 'canvas-toDataURL', attempts, errors };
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

  return { bytes: null, via: null, attempts, errors };
}
