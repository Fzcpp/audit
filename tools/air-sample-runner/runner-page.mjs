/**
 * Generated runner page for the air sample runner (M553).
 *
 * `renderRunnerPage({ gameId, gameDir, baseUrl, query })` returns the minimal HTML document
 * served at `/runner` by `serve-sample.mjs`. The page itself contains no visible UI: it loads
 * the browser boot module as an ES module, which imports `/src/air-web-boot/index.mjs`
 * (`createAirGameBoot`) and boots the sample game (default `games/<id>/site`) into the virtual
 * document. The only real DOM node the boot creates is the single AIR screen canvas
 * (`#air-canvas`), which is the zero-DOM evidence baseline the Node runner checks.
 *
 * Query parameters (all optional):
 *   ?game=<id>            sample game id served under `/game/<id>/` (default from the server);
 *                         any valid id is served from the configured games root
 *                         (`games/<id>/site`; directory requests resolve index.html, the
 *                         lowpoly.json entry, or game.html)
 *   ?v=<cache-bust>       forwarded cache-bust stamp (cosmetic; server serves no-store anyway)
 *   ?width=&height=&dpr=  runner viewport (default 1000x900 dpr 1)
 *   ?min-frames=<n>       rendered frames required for `window.__airSample.ready`
 *   ?timeout-ms=<ms>      boot frame wait budget
 *   ?script-errors=<mode> `throw` (default, fail-closed) or `record` (still fails closed on
 *                         failed-script/boot-error diagnostics)
 *   ?shaper=<url>         FontShaper wasm URL override
 *   ?fonts=0              disable the server-provided system font manifest for this page
 *   ?preserve-drawing-buffer=0  disable the M566 `preserveDrawingBuffer: true` context override
 *                         (default enabled so the runner screenshot can read webgl2-3d frames)
 *   ?pin-render-scale=<n>  pin a game's own render-scale setting before its scripts run
 *                         (M738 determinism: boxhead-style games read `renderScale` from
 *                         persisted settings / `localStorage` and multiply it into the
 *                         renderer pixel ratio, so an unpinned profile captures at
 *                         whatever scale a previous run left behind). Values above the
 *                         game's offered ladder (0.5/0.75/1) are refused and fall back to
 *                         1 (native). Omit to leave game settings untouched.
 *   ?pin-auto-quality=0    disable a game's frame-time-driven auto-quality tier ladder
 *                         before its scripts run (M738: the tier adapts to headless
 *                         frame times, so identical runs capture at different scales).
 *                         `1`/`true` leaves the ladder enabled; default enabled.
 *   ?hold-clock=1          forward the M763 opt-in held clock
 *                         (`holdClockWhileMediaGated: true`) into the boot so the
 *                         game-visible clock freezes while the media gate holds
 *                         frames (M812). `0`/`false`/`off` (and omit) leave it off.
 *   ?audio=0               opt out of the runner's default WebAudio shim install
 *                         (M812, M736-B3 follow-up: default installs the air-audio
 *                         shim before game scripts run). `1`/`true` (and omit)
 *                         install the shim.
 *
 * When the sample server runs with `--system-fonts` (opt-in local font parity), the runner
 * config carries `fontsManifestUrl: '/fonts/manifest'` so `browser-boot.mjs` loads the served
 * system font faces and passes them as `fontFaces` into `createAirGameBoot`.
 *
 * Pure Node (no browser access): `node:test` unit tests assert the page contract without a
 * browser. The page script is generated from a template literal; user-controlled values are
 * escaped before interpolation.
 */

export const DEFAULT_RUNNER_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
export const DEFAULT_RUNNER_GAME_ID = 'brick-breaker';
export const RUNNER_BOOT_MODULE_PATH = '/tools/air-sample-runner/browser-boot.mjs';

const GAME_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function escapeJsString(value) {
  return JSON.stringify(String(value))
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// M738: the render scales games actually offer (boxhead video settings ladder
// 0.5/0.75/1; the game multiplies the pick into `min(devicePixelRatio, 2)`).
// A pin above the ladder top would upscale past native resolution and is
// refused as a query error rather than silently accepted.
export const PINNABLE_RENDER_SCALES = Object.freeze([0.5, 0.75, 1]);

function parsePinRenderScale(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const snapped = PINNABLE_RENDER_SCALES.find((s) => Math.abs(s - n) < 1e-9);
  return snapped === undefined ? null : snapped;
}

function parsePinAutoQualityDisabled(raw) {
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no' || v === 'disable' || v === 'disabled';
}

// M812: opt-in held clock (`?hold-clock=1`) and audio shim opt-out
// (`?audio=0`). Both are explicit-value opt-ins/opt-outs only: a bare flag
// such as `?hold-clock` (boolean true from a query parser) does not enable,
// and `?audio=off` does not disable — only the documented string values act.
function parseHoldClockEnabled(raw) {
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

function parseAudioDisabled(raw) {
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no' || v === 'disable' || v === 'disabled';
}

/**
 * Resolve the runner page configuration from the server options + query parameters.
 * `options`: `{ gameId, gameDir, baseUrl, query }` (query values are already decoded strings).
 */
export function resolveRunnerConfig(options = {}) {
  const query = options.query && typeof options.query === 'object' ? options.query : {};
  const rawGame = typeof query.game === 'string' && query.game.length > 0 ? query.game : null;
  const gameId = rawGame || (typeof options.gameId === 'string' && options.gameId.length > 0 ? options.gameId : DEFAULT_RUNNER_GAME_ID);
  if (!GAME_ID_PATTERN.test(gameId)) {
    throw new TypeError(`runner game id must match ${GAME_ID_PATTERN}, got ${JSON.stringify(gameId)}`);
  }
  const baseOrigin = typeof options.baseUrl === 'string' && options.baseUrl.trim() !== ''
    ? options.baseUrl.replace(/\/+$/, '')
    : '';
  const gameBaseUrl = `${baseOrigin}/game/${gameId}/`;
  const viewport = {
    width: positiveInt(query.width, DEFAULT_RUNNER_VIEWPORT.width),
    height: positiveInt(query.height, DEFAULT_RUNNER_VIEWPORT.height),
    dpr: positiveNumber(query.dpr, DEFAULT_RUNNER_VIEWPORT.dpr),
  };
  const rawScriptErrors = typeof query['script-errors'] === 'string' ? query['script-errors'] : '';
  const scriptErrors = rawScriptErrors === 'record' || rawScriptErrors === 'throw' ? rawScriptErrors : 'throw';
  const rawFonts = typeof query.fonts === 'string' ? query.fonts.trim().toLowerCase() : '';
  const fontsDisabled = rawFonts === '0' || rawFonts === 'off' || rawFonts === 'false' || rawFonts === 'no';
  const fontsManifestUrl = !fontsDisabled
    && typeof options.fontsManifestUrl === 'string'
    && options.fontsManifestUrl.length > 0
    ? options.fontsManifestUrl
    : null;
  // M566: the runner captures screenshots, so boot-owned WebGL2 contexts keep their last
  // frame readable unless the query explicitly disables it.
  const rawPreserve = typeof query['preserve-drawing-buffer'] === 'string'
    ? query['preserve-drawing-buffer'].trim().toLowerCase()
    : '';
  const preserveDrawingBuffer = !(rawPreserve === '0' || rawPreserve === 'false'
    || rawPreserve === 'off' || rawPreserve === 'no');
  const pinRenderScale = parsePinRenderScale(query['pin-render-scale']);
  const pinAutoQuality = parsePinAutoQualityDisabled(query['pin-auto-quality']) ? false : null;
  // M812: held clock is opt-in (default off, mirroring the boot's own default);
  // audio installs by default (M736-B3) and only an explicit opt-out disables.
  const holdClockWhileMediaGated = parseHoldClockEnabled(query['hold-clock']);
  const audio = parseAudioDisabled(query.audio) ? false : true;
  return {
    gameId,
    gameBaseUrl,
    baseOrigin,
    viewport,
    minFrames: positiveInt(query['min-frames'], 3),
    timeoutMs: positiveInt(query['timeout-ms'], 15000),
    scriptErrors,
    shaperUrl: typeof query.shaper === 'string' && query.shaper.length > 0 ? query.shaper : null,
    fontsManifestUrl,
    preserveDrawingBuffer,
    pinRenderScale,
    pinAutoQuality,
    holdClockWhileMediaGated,
    audio,
    cacheBust: typeof query.v === 'string' && query.v.length > 0 ? query.v : null,
    gameDir: typeof options.gameDir === 'string' && options.gameDir.length > 0 ? options.gameDir : null,
  };
}

/**
 * Render the runner page HTML. Deterministic for a given config (tests pin the contract).
 */
export function renderRunnerPage(options = {}) {
  const cfg = resolveRunnerConfig(options);
  const title = `AIR sample runner · ${cfg.gameId}`;
  const configJson = JSON.stringify({
    baseUrl: cfg.gameBaseUrl,
    viewport: cfg.viewport,
    minFrames: cfg.minFrames,
    timeoutMs: cfg.timeoutMs,
    scriptErrors: cfg.scriptErrors,
    ...(cfg.shaperUrl ? { shaperUrl: cfg.shaperUrl } : {}),
    ...(cfg.fontsManifestUrl ? { fontsManifestUrl: cfg.fontsManifestUrl } : {}),
    preserveDrawingBuffer: cfg.preserveDrawingBuffer,
    ...(cfg.pinRenderScale !== null ? { pinRenderScale: cfg.pinRenderScale } : {}),
    ...(cfg.pinAutoQuality !== null ? { pinAutoQuality: cfg.pinAutoQuality } : {}),
    // M812: always carry the resolved hold-clock/audio request so an
    // off-by-default run still records `holdClockWhileMediaGated: false` and
    // the audio default is explicit in the page config.
    holdClockWhileMediaGated: cfg.holdClockWhileMediaGated,
    audio: cfg.audio,
  });
  const lines = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>html,body{margin:0;padding:0;background:#05080f;overflow:hidden}</style>',
    '</head>',
    '<body>',
    `<script type="importmap">{"imports":{"/src/air-web-boot/index.mjs":"/src/air-web-boot/index.mjs","/tools/air-sample-runner/browser-boot.mjs":"${RUNNER_BOOT_MODULE_PATH}"}}</script>`,
    '<script type="module">',
    'const __airSampleConfig = ' + configJson.replaceAll('<', '\\u003c') + ';',
    `import { bootSampleInPage } from ${escapeJsString(RUNNER_BOOT_MODULE_PATH)};`,
    'try {',
    '  await bootSampleInPage(__airSampleConfig);',
    '} catch (err) {',
    '  const sample = globalThis.__airSample || {};',
    '  if (!sample.error) sample.error = { name: err && err.name ? String(err.name) : "Error", code: err && err.code ? String(err.code) : null, message: err && err.message ? String(err.message) : String(err) };',
    '  globalThis.__airSample = sample;',
    '}',
    '</script>',
    '</body>',
    '</html>',
    '',
  ];
  return lines.join('\n');
}

export default renderRunnerPage;
