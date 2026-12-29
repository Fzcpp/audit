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
 *   ?core=<url>           unified `audit_core.wasm` URL override (default root-served
 *                         `/crates/audit-core/dist/audit_core.wasm` + `.wasm.br` fallback)
 *   ?shaper=<url>         LEGACY-only standalone FontShaper wasm URL override (explicit opt-in
 *                         to the legacy standalone layout/shaper path; ignored when a core
 *                         override is also given)
 *   ?legacy-wasm=1        LEGACY-only opt-in: boot the standalone layout/shaper wasm path
 *                         instead of the default unified core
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
 *   ?embedded=0            present the virtual game window as standalone (M816,
 *                         M796 gap #4): the webhost always installs an embedded
 *                         parent/top proxy, so iframe-detecting games render their
 *                         hub-exit affordances (boxhead「返回游戏厅」label swap,
 *                         fruit-ninja footer exit button) that a standalone Chrome
 *                         original never shows. `0`/`false`/`off` (and the
 *                         alias `?standalone=1`) patch the virtual window's
 *                         parent/top to itself before boot so those affordances
 *                         stay hidden, matching the standalone original. Default
 *                         (and omit) keeps the embedded presentation.
 *   ?preset=<json>         storage preset JSON (M921 scripted steps): `{"localStorage":{...},"sessionStorage":{...}}`
 *                         seeded into the virtual window before game scripts run (values are
 *                         strings; numbers/booleans String()-convert). Junk JSON is recorded
 *                         as an empty preset, never a page error.
 *   ?frozen-clock=<ms>     frozen-clock capture (M816, M796 gap #5): pin the
 *                         boot virtual clock at `<ms>` (non-negative finite,
 *                         forwarded as `virtualTime`) so canvas-phase animations
 *                         capture at a fixed phase instead of wherever the wall
 *                         clock lands. `1`/`true` pin at 0; omitted leaves the
 *                         live clock untouched. Junk values are refused at the
 *                         page layer (recorded as null, never snapped to 0
 *                         silently for a malformed number).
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

// M816 (M796 gap #4): embedded presentation is the runner default (the webhost
// always installs an embedded parent/top proxy). Only an explicit opt-out
// (`?embedded=0`) — or its alias `?standalone=1` — requests the standalone
// presentation that matches a top-level Chrome original. Mirror of the audio
// explicit-value opt-out: junk never disables.
function parseEmbeddedDisabled(raw) {
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no' || v === 'disable' || v === 'disabled';
}

function parseStandaloneEnabled(raw) {
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

// M183: explicit legacy standalone layout/shaper opt-in only; junk never
// enables it and the default boot path stays on the unified core.
function parseLegacyWasmEnabled(raw) {
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

// M816 (M796 gap #5): frozen-clock capture pins the boot virtual clock.
// `?frozen-clock=<ms>` forwards the ms seed; `1`/`true`/`on`/`yes` pin at 0.
// Returns `{ frozenClockMs }` with null when unset/junk — a bare
// `?frozen-clock` flag (boolean true from a query parser) does not pin, and
// a malformed number is recorded null rather than silently snapped to 0.
const FROZEN_CLOCK_TRUE_VALUES = new Set(['1', 'true', 'on', 'yes']);
const FROZEN_CLOCK_MAX_MS = 3600000;

function parseFrozenClockMs(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (v === '') return null;
  if (FROZEN_CLOCK_TRUE_VALUES.has(v.toLowerCase())) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > FROZEN_CLOCK_MAX_MS) return null;
  return n;
}

// Last-resort sanitiser for a frozen-clock value arriving as a JSON number
// (report/options layer): finite non-negative within the same cap survives,
// anything else is null (never fabricated).
function sanitizeFrozenClockMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > FROZEN_CLOCK_MAX_MS) return null;
  return value;
}

// M921: storage preset query (`?preset=<json>`). Junk JSON / non-object
// shapes sanitise to an empty preset — the preset is runner evidence, and a
// malformed query must never break the page boot. Mirrors the browser-boot
// sanitiser caps (64 entries, 256-char keys, 20000-char values).
function parseStoragePresetQuery(raw) {
  const empty = { localStorage: {}, sessionStorage: {} };
  if (typeof raw !== 'string' || raw.trim() === '') return empty;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
  for (const storeName of ['localStorage', 'sessionStorage']) {
    const src = parsed[storeName];
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    let count = 0;
    for (const key of Object.keys(src)) {
      if (count >= 64) break;
      if (key.length === 0 || key.length > 256) continue;
      let v = src[key];
      if (typeof v === 'string') {
        // verbatim
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        v = String(v);
      } else if (typeof v === 'boolean') {
        v = String(v);
      } else {
        continue;
      }
      empty[storeName][key] = v.length > 20000 ? v.slice(0, 20000) : v;
      count += 1;
    }
  }
  return empty;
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
  // M816 (M796 gap #4): embedded presentation is the default; `?embedded=0`
  // (or the alias `?standalone=1`) requests standalone. Programmatic callers
  // may pass `options.embedded === false` / `options.standalone === true`.
  const embedded = !(parseEmbeddedDisabled(query.embedded)
    || parseStandaloneEnabled(query.standalone)
    || options.embedded === false
    || options.standalone === true);
  // M816 (M796 gap #5): frozen-clock pin. Query wins; programmatic callers
  // may pass a numeric `options.frozenClockMs` (sanitised, junk -> null).
  const frozenClockMs = parseFrozenClockMs(query['frozen-clock'])
    ?? sanitizeFrozenClockMs(options.frozenClockMs);
  // M921: storage preset (`?preset=<json>`) wins over the programmatic
  // `options.storagePreset` request; both sanitise to the same capped shape.
  const storagePreset = parseStoragePresetQuery(query.preset);
  const presetStore = storagePreset.localStorage;
  const presetSession = storagePreset.sessionStorage;
  if (Object.keys(presetStore).length === 0 && Object.keys(presetSession).length === 0
    && options.storagePreset && typeof options.storagePreset === 'object') {
    for (const storeName of ['localStorage', 'sessionStorage']) {
      const src = options.storagePreset[storeName];
      if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
      let count = 0;
      for (const key of Object.keys(src)) {
        if (count >= 64) break;
        if (key.length === 0 || key.length > 256) continue;
        let v = src[key];
        if (typeof v === 'string') {
          // verbatim
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          v = String(v);
        } else if (typeof v === 'boolean') {
          v = String(v);
        } else {
          continue;
        }
        storagePreset[storeName][key] = v.length > 20000 ? v.slice(0, 20000) : v;
        count += 1;
      }
    }
  }
  // M183: default unified-core boot. Explicit `?core=` picks a core URL;
  // `?shaper=` / `?legacy-wasm=1` opt into the legacy standalone path.
  const coreQuery = typeof query.core === 'string' && query.core.trim().length > 0 ? query.core.trim() : null;
  const coreWasmUrl = coreQuery
    || (typeof options.coreWasmUrl === 'string' && options.coreWasmUrl.trim().length > 0 ? options.coreWasmUrl.trim() : null);
  const legacyWasm = parseLegacyWasmEnabled(query['legacy-wasm']) || options.legacyWasm === true;
  return {
    gameId,
    gameBaseUrl,
    baseOrigin,
    viewport,
    minFrames: positiveInt(query['min-frames'], 3),
    timeoutMs: positiveInt(query['timeout-ms'], 15000),
    scriptErrors,
    coreWasmUrl,
    legacyWasm,
    shaperUrl: typeof query.shaper === 'string' && query.shaper.length > 0 ? query.shaper : null,
    fontsManifestUrl,
    preserveDrawingBuffer,
    pinRenderScale,
    pinAutoQuality,
    holdClockWhileMediaGated,
    audio,
    embedded,
    frozenClockMs,
    storagePreset,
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
    ...(cfg.coreWasmUrl ? { coreWasmUrl: cfg.coreWasmUrl } : {}),
    ...(cfg.legacyWasm ? { legacyWasm: true } : {}),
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
    // M816 (M796 gaps #4/#5): always carry the resolved embedded presentation
    // so the default is explicit in the page config; the frozen-clock pin is
    // carried only when requested (its absence means the live clock).
    embedded: cfg.embedded,
    ...(cfg.frozenClockMs !== null ? { frozenClockMs: cfg.frozenClockMs } : {}),
    // M921: storage preset carried only when non-empty (absence = no seeding).
    ...(cfg.storagePreset
      && (Object.keys(cfg.storagePreset.localStorage).length > 0
        || Object.keys(cfg.storagePreset.sessionStorage).length > 0)
      ? { storagePreset: cfg.storagePreset }
      : {}),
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
