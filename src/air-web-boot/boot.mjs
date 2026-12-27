/**
 * air-web-boot: original game page bootstrap on VirtualDocument + air-webhost.
 *
 * `createAirGameBoot({ env, host?, baseUrl, fetchBytes?, fetchText?, shaperWasmBytes?, viewport?, options? })`
 * returns a boot handle with async `init()` / `start()`, synchronous idempotent `dispose()`,
 * and frame orchestration `render(timestamp)` / `frame(timestamp)`.
 *
 * Boot sequence (`init()`):
 *   1. Resolve the host platform (`options.host` or air-platform BrowserHost over `env`).
 *   2. Fetch the game HTML from `baseUrl` (or use `options.html`) and build the live
 *      VirtualDocument with air-vnode `buildDocumentFromHtml`.
 *   3. Attach the air-canvas-host 2D/WebGL2 canvas backend to the document (`doc.setCanvasBackend`)
 *      so game scripts calling `canvas.getContext('2d')` receive host-canvas backed contexts and
 *      `canvas.getContext('webgl2')` receives the shared WebGL2 context (passthrough).
 *   4. Attach the layout feedback provider (`doc._layoutProvider`) backed by AIR1 runtime layout
 *      boxes once the assembly lays out (viewport root fallback before that).
 *   5. Create air-webhost `createAirWebHost({ doc, env, platform, viewport, baseUrl })` so the
 *      game sees virtual window/document globals, timers, location/history and DOM events.
 *   6. Prefetch the initial document's external `<link rel="stylesheet">` texts with the injected
 *      loader before game scripts run (browser parity: pending stylesheets block scripts and the
 *      initial layout needs the page CSS). The cache is keyed by resolved URL; scripts still run
 *      before the final CSS list is collected so script-added/mutated styles participate.
 *   7. Run scripts through webhost `runScripts`: classic inline/external scripts in document
 *      order, then deferred module scripts, then DOMContentLoaded on the document and load on
 *      the window. External scripts are fetched relative to the document base with the injected
 *      loader. Script failures are recorded; by default (`scriptErrors: 'throw'`) init fails
 *      closed with SCRIPT_LOAD_FAILED / SCRIPT_ERROR (`allowScriptErrors: true` / `'record'`
 *      keeps the boot alive with errors recorded).
 *   7b. Collect `<style>` texts and `<link rel="stylesheet">` sheets in document order after
 *      scripts (reusing the prefetched texts for unchanged external URLs, fetching new ones) and
 *      feed the combined list to the assembly.
 *   8. Resolve the pipeline mode: explicit `options.mode` (`dom-ui`, `canvas2d`, `webgl2-3d`)
 *      or `'auto'` detection from the canvas backend (webgl2 passthrough -> webgl2-3d, any
 *      canvas / 2D context -> canvas2d, otherwise dom-ui).
 *   9. Create the air-input bridge over `doc` connected to `platform.onInput` (hit testing via
 *      the layout feedback provider).
 *  10. Create the AIR1 runtime assembly (`createAir1RuntimeAssembly`) for the page DOM UI using
 *      the live document's serialized HTML (script mutations included, `<style>` elements
 *      removed because their texts are passed in order via `cssTexts`), plus fonts/shaper and a
 *      composite hook. Font/image/layout options (`fontFaces`, `fontFamilies`, `fontBytes`,
 *      `fontFamily`, `images`, `decodeImage`, `layoutOptions`, `resourceMap`, ...) are validated
 *      by the factory and forwarded verbatim; explicit host options (`contextAttributes`,
 *      `canvas`, `gl`) are validated and forwarded to host creation. For `canvas2d` also create
 *      the air-canvas-host texture presenter.
 *  10b. Optional WebAudio shim: `options.audio` / `options.installAudio` (boolean or shim options
 *      object, `false`/`enabled:false` opts out) creates `air-audio` `createAudioShim()` and
 *      installs its `AudioContext` / `webkitAudioContext` globals on the webhost virtual window
 *      before game scripts run; `dispose()` closes contexts and uninstalls the globals.
 *  14b. Initial layout + resize notification (canvas2d / webgl2-3d, `options.notifyResizeOnInit`
 *      not `false`): run the layout engine once over the assembly document so the layout
 *      feedback provider reports real boxes, then dispatch a `resize` event on the virtual
 *      window (listeners + `onresize`). Scripts that sized their canvas from `clientWidth`
 *      before the assembly existed re-size it to the viewport here; `boot.initialLayout` /
 *      diagnostics `initialLayout` record `{ mode, layoutRan, resizeNotified }`.
 *
 * Pipeline modes (frame ordering in `render(timestamp)`):
 *   - dom-ui: drain queued game rAF/timers -> `assembly.renderFrame(timestamp)`. The AIR1
 *     assembly is the UI renderer for the original DOM page (renderer clears to background).
 *   - canvas2d: drain queued game rAF/timers -> presenter upload of the main game canvas
 *     (dirty-version driven) -> `assembly.renderFrame(timestamp)`. Inside the assembly frame the
 *     renderer `drawPlan` is wrapped: when the draw view carries render-plan items, the plan is
 *     split at the leading root (`html`/`body`) element prefix so the root page background is
 *     drawn first, the game canvas texture is presented over it, and the remaining DOM UI items
 *     draw on top (matching the original `<canvas>` child paint order); a root-only plan draws
 *     its root prefix, presents, and skips the empty suffix; without a root prefix the texture
 *     presents right after the clear, before the UI draw. The draw hook is
 *     `options.present(ctx)`, `options.drawGameTexture` via `presenter.draw({ drawFn, ... })`, a
 *     renderer `drawTextureQuad`/`compositeLayer`, or the presenter's built-in GL textured-quad
 *     draw `presenter.draw(presentCtx)` when the presenter exposes built-in draw capability
 *     (`drawBuiltIn`/`drawQuad`/`present`) and a shared GL context exists; without any of these
 *     (no presenter, no GL, not ready, or a custom presenter without built-in draw) the present
 *     step is reported as skipped in frame diagnostics. Renderers without a `drawPlan` method
 *     fall back to presenting inside the wrapped `beginFrame` after the clear.
 *   - webgl2-3d: game and AIR1 share the host WebGL2 context (`getSharedWebGLContext()` /
 *     `canvasBackend` passthrough). The shared native context's texture-source upload methods
 *     (`texImage2D` / `texSubImage2D` / `texImage3D` / `texSubImage3D`) are wrapped so virtual
 *     canvas sources (`VElement`) are swapped for their canvas-backend host backing canvas;
 *     `start()`/`render()` drive the assembly overlay with `clear: false` injected into
 *     `renderer.beginFrame` (unless `options.clearOnWebGL2: true`), so the game's 3D frame is
 *     preserved under the DOM UI overlay.
 *
 * VirtualDocument vs assembly document: the running game scripts keep mutating the webhost
 * `doc` after init while `createAir1RuntimeAssembly` renders its own VirtualDocument built
 * from the serialized snapshot. `doc-sync.mjs` pairs live nodes with assembly nodes and
 * mirrors every live dirty batch (attributes, classes, inline style, pseudo states, text and
 * child-list changes, including newly created subtrees) onto the assembly document before
 * rendering, forwarding dirty records to `runtime.handleDirty` (plus the parent record when
 * a class/attribute/pseudo change can affect sibling selectors). Resolved StyleRecords are
 * copied back onto live nodes (`styleRecord`) so air-input hit testing sees CSS
 * pointer-events / z-index / visibility rules, the style resolver receives live `:hover` /
 * `:focus` / `:active` pseudo states for every lookup (including per-text-node `resolveNode`
 * calls), and the input bridge's style lookup recomputes changed live nodes on demand so
 * between-render inline `display:none` / `pointer-events:none` mutations mask hit testing
 * immediately. Layout boxes are answered from the AIR1 runtime's own `runtime.getLayoutBox` /
 * `runtime.layoutBoxes` query (resolved through the doc-sync live->assembly node pairing) when
 * the runtime provides it, falling back to the per-pass layout result snapshot paired
 * structurally with the assembly document.
 *
 * Viewport and resize: explicit plain-object viewports are passed to the assembly as a live
 * getter so runtime, renderer and layout track `boot.viewport`; on host resize the screen
 * canvas is resized, stale layout boxes are invalidated, and one synchronous assembly layout
 * pass runs before `webhost.resize()` fires game resize listeners so they observe fresh
 * geometry. At init, canvas pipeline modes run one direct layout pass and notify the virtual
 * window of a resize (step 14b) so game scripts that sized their canvases before the assembly
 * existed re-read the real viewport-sized layout boxes.
 *
 * Host canvas and WebGL2 context: `applyScreenCanvasSizing()` sizes the host screen canvas
 * backing store to `round(viewport.width * dpr)` x `round(viewport.height * dpr)` and pins
 * its CSS box to `viewport.width` x `viewport.height` px at init and on host resize. An owned
 * host is created with 3D-appropriate default WebGL2 context attributes (`depth: true`,
 * `antialias: true`) unless explicitly overridden; game `canvas.getContext('webgl2', attrs)`
 * requests are merged with `options.contextAttributes` and, before the shared context is
 * created, applied by recreating the owned host with the same screen canvas. Explicit host
 * options (`contextAttributes` / `canvas` / `gl`) are forwarded to `createBrowserHost(env, options)`.
 *
 * Shared-context presentation: `webgl2-3d` frames request a render-only redraw
 * (`runtime.markRenderOnlyDirty(reason)`, M547) so the AIR1 DOM UI overlay is rebuilt and
 * redrawn over the game's 3D pass each presented frame without re-running style resolution or
 * layout; `canvas2d` frames do the same whenever the game rAF ran or a new canvas texture
 * uploaded. When the assembly runtime does not expose `markRenderOnlyDirty()`, the previous
 * STYLE-only root dirty mark (`runtime.handleDirty` with `DIRTY.STYLE` and no mask widening) is
 * used as the fallback. Inside the wrapped drawPlan the canvas2d present hook runs between the
 * root-prefix draw and the remaining UI draw; its GL state changes are isolated by invalidating
 * the renderer's per-frame state caches so the next drawPlan re-applies
 * viewport/blend/caps/VAO/program/uniforms/textures (and endFrame restores the pre-frame
 * context snapshot). Host font registration + shared-context `texImage*` source unwrapping are
 * recorded in diagnostics (`glSourceUnwrap`).
 *
 * Pure JS: zero Node imports, no ambient host globals (window/document/fetch/globalThis are
 * reached only through the injected env/options/deps), no eval / Function constructor.
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { DIRTY } from '../air-contracts/vnode-contract.mjs';
import { buildDocumentFromHtml } from '../air-vnode/html-builder.mjs';
import { createAirWebHost } from '../air-webhost/index.mjs';
import { defaultBaseHref } from '../air-webhost/url.mjs';
import { createBrowserHost } from '../air-platform/browser-host.mjs';
import { createCanvasBackend } from '../air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter } from '../air-canvas-host/texture-presenter.mjs';
import { createAirInputBridge } from '../air-input/bridge.mjs';
import { createAir1RuntimeAssembly } from '../air-assembly/assembly.mjs';
import { normalizeImageDescriptors } from '../air-assembly/image-resources.mjs';
import { createAudioShim } from '../air-audio/index.mjs';
import {
  AIR_WEB_BOOT_VERSION,
  AIR_WEB_BOOT_ERROR as CODES,
  airWebBootError,
  errorMessage,
  isAirWebBootError,
} from './errors.mjs';
import {
  createResourceLoader,
  collectCssSources,
  collectScriptEntries,
  buildAssemblyHtml,
  detectCanvasMode,
  findMainCanvas,
  isNodeConnected,
  isObjectLike,
} from './resources.mjs';
import { createLayoutFeedback } from './layout.mjs';
import { createDocumentSync } from './doc-sync.mjs';
import { installGlSourceUnwrap } from './gl-sources.mjs';
import { collectRootNodeIds, planPresentSplit, sliceDrawPlanView } from './present-split.mjs';
import {
  createFrameQueue,
  createBootPlatform,
  createFrameLoop,
  normalizeViewportInput,
  readPlatformViewport,
  resolveInitialViewport,
  DEFAULT_BOOT_VIEWPORT,
} from './platform.mjs';

export const AIR_WEB_BOOT_MODES = Object.freeze(['auto', 'dom-ui', 'canvas2d', 'webgl2-3d']);

const QUIET_REQUEST_FRAME = () => 0;
const QUIET_CANCEL_FRAME = () => {};
const MAX_RECORDED_ERRORS = 100;

// Default WebGL2 attributes for an owned host: 3D games render to the default framebuffer
// (Three.js `renderer.render`), which needs a depth buffer, and request antialiasing. Game
// `canvas.getContext('webgl2', attrs)` requests and explicit `options.contextAttributes`
// override these before the shared context is created.
const BOOT_WEBGL2_CONTEXT_ATTRIBUTES = Object.freeze({
  depth: true,
  antialias: true,
});
const WEBGL2_BOOLEAN_ATTRIBUTE_KEYS = Object.freeze([
  'alpha', 'depth', 'stencil', 'antialias', 'premultipliedAlpha',
  'preserveDrawingBuffer', 'failIfMajorPerformanceCaveat', 'desynchronized',
]);
const WEBGL2_POWER_PREFERENCES = Object.freeze(['default', 'low-power', 'high-performance']);

function filterRequestedContextAttributes(attrs) {
  if (!attrs || typeof attrs !== 'object') return null;
  const out = {};
  let count = 0;
  for (let i = 0; i < WEBGL2_BOOLEAN_ATTRIBUTE_KEYS.length; i += 1) {
    const key = WEBGL2_BOOLEAN_ATTRIBUTE_KEYS[i];
    if (typeof attrs[key] === 'boolean') {
      out[key] = attrs[key];
      count += 1;
    }
  }
  if (typeof attrs.powerPreference === 'string' && WEBGL2_POWER_PREFERENCES.includes(attrs.powerPreference)) {
    out.powerPreference = attrs.powerPreference;
    count += 1;
  }
  return count > 0 ? out : null;
}

function normalizeClearColorValue(value) {
  if (!value || typeof value !== 'object') return null;
  let channels = null;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length < 3) return null;
    channels = [Number(value[0]), Number(value[1]), Number(value[2]), value[3] === undefined ? 1 : Number(value[3])];
  } else {
    channels = [Number(value.r), Number(value.g), Number(value.b), value.a === undefined ? 1 : Number(value.a)];
  }
  for (const channel of channels) {
    if (!Number.isFinite(channel)) return null;
  }
  return channels;
}

function validateFactoryInput(input) {
  if (!isObjectLike(input) || Array.isArray(input)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options object is required');
  }
  const env = input.env;
  if (!isObjectLike(env) || Array.isArray(env)) {
    throw airWebBootError(
      CODES.ENV_REQUIRED,
      'createAirGameBoot: env (injected host environment object) is required',
      { received: env === null ? 'null' : typeof env },
    );
  }
  const opts = input.options;
  if (opts !== undefined && opts !== null && (!isObjectLike(opts) || Array.isArray(opts))) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.options must be an object');
  }
  const options = opts && typeof opts === 'object' ? opts : {};
  const deps = isObjectLike(options.deps) && !Array.isArray(options.deps) ? options.deps : {};

  let host = null;
  if (input.host !== undefined && input.host !== null) {
    const check = (() => {
      try {
        return validatePlatform(input.host);
      } catch (err) {
        return { ok: false, missing: [], error: err };
      }
    })();
    if (!check.ok) {
      throw airWebBootError(
        CODES.HOST_INVALID,
        `createAirGameBoot: injected host platform is invalid${check.missing && check.missing.length ? ` (missing: ${check.missing.join(', ')})` : ''}`,
        { missing: check.missing || [] },
      );
    }
    host = input.host;
  }

  const validateFn = (name, value) => {
    if (value === undefined || value === null) return;
    if (typeof value !== 'function') {
      throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: ${name} must be a function`);
    }
  };
  validateFn('fetchBytes', input.fetchBytes);
  validateFn('fetchText', input.fetchText);
  validateFn('fetchBytes', options.fetchBytes);
  validateFn('fetchText', options.fetchText);
  validateFn('evaluator', options.evaluator);
  validateFn('evaluator', deps.evaluate);
  validateFn('present', options.present);
  validateFn('drawGameTexture', options.drawGameTexture);
  validateFn('findMainCanvas', options.findMainCanvas);
  validateFn('getStyleOf', options.getStyleOf);
  validateFn('decodeImage', options.decodeImage);
  if (options.hostOptions !== undefined && options.hostOptions !== null
    && (!isObjectLike(options.hostOptions) || Array.isArray(options.hostOptions))) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.hostOptions must be an object');
  }
  if (options.getLayoutOf !== undefined && options.getLayoutOf !== null) {
    if (typeof options.getLayoutOf !== 'function' && typeof options.getLayoutOf !== 'object') {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.getLayoutOf must be a function or layout provider object');
    }
  }

  const isPlainObjectOption = (value) => isObjectLike(value) && typeof value !== 'function' && !Array.isArray(value);
  if (options.fontFaces !== undefined && options.fontFaces !== null) {
    if (!Array.isArray(options.fontFaces)) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.fontFaces must be an array of face descriptors');
    }
    for (let i = 0; i < options.fontFaces.length; i += 1) {
      if (!isPlainObjectOption(options.fontFaces[i])) {
        throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.fontFaces[${i}] must be a face descriptor object`);
      }
    }
  }
  if (options.fontFamilies !== undefined && options.fontFamilies !== null) {
    const chain = Array.isArray(options.fontFamilies) ? options.fontFamilies : [options.fontFamilies];
    for (let i = 0; i < chain.length; i += 1) {
      const entry = chain[i];
      const isNameList = Array.isArray(entry) && entry.every((name) => typeof name === 'string');
      if (typeof entry !== 'string' && !isNameList && !isPlainObjectOption(entry)) {
        throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.fontFamilies[${i}] must be a family name, name list or descriptor object`);
      }
    }
  }
  if (options.images !== undefined && options.images !== null) {
    try {
      normalizeImageDescriptors(options.images);
    } catch (err) {
      throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.images is invalid: ${errorMessage(err)}`, { cause: err });
    }
  }
  if (options.layoutOptions !== undefined && options.layoutOptions !== null && !isPlainObjectOption(options.layoutOptions)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.layoutOptions must be an object');
  }
  if (options.resourceMap !== undefined && options.resourceMap !== null && typeof options.resourceMap !== 'object') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.resourceMap must be a Map, array or object');
  }
  if (options.contextAttributes !== undefined && options.contextAttributes !== null && !isPlainObjectOption(options.contextAttributes)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.contextAttributes must be an object');
  }
  if (options.canvas !== undefined && options.canvas !== null && (typeof options.canvas !== 'object' || Array.isArray(options.canvas))) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.canvas must be a canvas-like object');
  }
  if (options.gl !== undefined && options.gl !== null && typeof options.gl !== 'object') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.gl must be a WebGL2 context object');
  }
  for (const key of ['audio', 'installAudio']) {
    const value = options[key];
    if (value !== undefined && value !== null && typeof value !== 'boolean'
      && (!isObjectLike(value) || Array.isArray(value) || typeof value === 'function')) {
      throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.${key} must be a boolean or options object`);
    }
  }
  let audioSpec = null;
  const audioRaw = options.audio !== undefined && options.audio !== null
    ? options.audio
    : (options.installAudio !== undefined && options.installAudio !== null ? options.installAudio : null);
  if (audioRaw === true) {
    audioSpec = {};
  } else if (isObjectLike(audioRaw) && !Array.isArray(audioRaw) && typeof audioRaw !== 'function') {
    if (audioRaw.enabled !== false && audioRaw.install !== false) {
      audioSpec = { ...audioRaw };
      delete audioSpec.enabled;
      delete audioSpec.install;
    }
  }

  const rawMode = options.mode !== undefined ? options.mode : (input.mode !== undefined ? input.mode : 'auto');
  if (typeof rawMode !== 'string' || !AIR_WEB_BOOT_MODES.includes(rawMode)) {
    throw airWebBootError(
      CODES.MODE_INVALID,
      `createAirGameBoot: unsupported mode "${String(rawMode)}" (expected one of ${AIR_WEB_BOOT_MODES.join(', ')})`,
      { mode: rawMode },
    );
  }

  const baseUrl = input.baseUrl !== undefined ? input.baseUrl : options.baseUrl;
  if (baseUrl !== undefined && baseUrl !== null && typeof baseUrl !== 'string') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: baseUrl must be a string');
  }

  const html = options.html !== undefined ? options.html : input.html;
  if (html !== undefined && html !== null && typeof html !== 'string') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.html must be a string');
  }

  const viewportOption = input.viewport !== undefined ? input.viewport : options.viewport;
  if (viewportOption !== undefined && viewportOption !== null && typeof viewportOption !== 'function') {
    if (!normalizeViewportInput(viewportOption)) {
      throw airWebBootError(CODES.VIEWPORT_INVALID, 'createAirGameBoot: viewport must have positive finite width/height and dpr');
    }
  }

  const cssTexts = options.cssTexts;
  if (cssTexts !== undefined && cssTexts !== null) {
    if (!Array.isArray(cssTexts)) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.cssTexts must be an array of CSS strings');
    }
    for (let i = 0; i < cssTexts.length; i += 1) {
      if (typeof cssTexts[i] !== 'string') {
        throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.cssTexts[${i}] must be a string`);
      }
    }
  }

  const composite = options.composite;
  if (composite !== undefined && composite !== null) {
    if (!isObjectLike(composite) || (typeof composite.composite !== 'function' && typeof composite.present !== 'function')) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.composite must expose composite(ctx) or present(ctx)');
    }
  }

  const scriptErrors = options.scriptErrors;
  if (scriptErrors !== undefined && scriptErrors !== null && !['throw', 'fail', 'record'].includes(scriptErrors)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.scriptErrors must be "throw" or "record"');
  }

  const shaperWasmBytes = input.shaperWasmBytes !== undefined ? input.shaperWasmBytes : options.shaperWasmBytes;
  if (shaperWasmBytes !== undefined && shaperWasmBytes !== null) {
    const bytesLike = shaperWasmBytes instanceof ArrayBuffer
      || ArrayBuffer.isView(shaperWasmBytes)
      || Array.isArray(shaperWasmBytes);
    if (!bytesLike) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: shaperWasmBytes must be Uint8Array/ArrayBuffer bytes');
    }
  }

  for (const key of ['clickThresholdPx', 'clickIntervalMs']) {
    if (options[key] !== undefined && options[key] !== null) {
      if (typeof options[key] !== 'number' || !Number.isFinite(options[key]) || options[key] < 0) {
        throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.${key} must be a non-negative finite number`);
      }
    }
  }
  if (options.clearColor !== undefined && options.clearColor !== null) {
    if (!normalizeClearColorValue(options.clearColor)) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.clearColor must be [r,g,b,a] (0..1 numbers) or {r,g,b,a}');
    }
  }

  return {
    env,
    host,
    options,
    deps,
    mode: rawMode,
    baseUrl: typeof baseUrl === 'string' ? baseUrl : null,
    html: typeof html === 'string' ? html : null,
    viewportOption: viewportOption === undefined ? null : viewportOption,
    viewportExplicit: viewportOption !== undefined && viewportOption !== null,
    fetchBytes: input.fetchBytes || options.fetchBytes || deps.fetchBytes || null,
    fetchText: input.fetchText || options.fetchText || deps.fetchText || null,
    shaperWasmBytes: shaperWasmBytes !== undefined ? shaperWasmBytes : null,
    composite: composite || null,
    cssTexts: Array.isArray(cssTexts) ? cssTexts.slice() : [],
    scriptErrorsMode: scriptErrors === 'record' || options.allowScriptErrors === true ? 'record' : 'throw',
    audioSpec,
  };
}

export function createAirGameBoot(input = {}) {
  const cfg = validateFactoryInput(input);
  const { env, options, deps } = cfg;

  // ---- boot state ----
  let state = 'created';
  let initPromise = null;
  let started = false;
  let disposed = false;

  let host = cfg.host;
  let ownsHost = false;
  let loader = null;
  let doc = null;
  let webhost = null;
  let backend = null;
  let presenter = null;
  let inputBridge = null;
  let handle = null;
  let layoutFeedback = null;
  let docSync = null;
  let bootPlatform = null;
  let gameFrameQueue = null;
  let loop = null;
  let resizeUnsubscribe = null;
  let mainCanvas = null;
  let rendererHookRecord = null;
  let audioShim = null;
  let audioInstall = null;
  let audioDisposed = false;
  let audioFinalStats = null;
  let presentError = null;
  let presentSuspended = 0;
  let sharedGlState = { attempted: false, gl: null, error: null };
  let glSourceUnwrap = null;
  let initialLayoutInfo = null;
  let hostCreationOptions = null;
  let hostFactory = null;
  let viewport = { ...DEFAULT_BOOT_VIEWPORT };
  let resolvedMode = cfg.mode === 'auto' ? null : cfg.mode;
  let detectedMode = null;
  let baseUrlResolved = null;
  let cssSources = [];
  let cssTexts = [];
  let scriptSummary = null;
  let layoutStatsSnapshot = null;
  let teardownErrors = [];
  let hostDisposed = false;

  let renderCalls = 0;
  let renderedFrames = 0;
  const stats = {
    uploadCalls: 0,
    uploadedFrames: 0,
    presentCalls: 0,
    presentedFrames: 0,
    presentSkipped: 0,
    presentErrors: 0,
    compositeCalls: 0,
    loopTicks: 0,
    modeSwitches: 0,
  };

  const boot = {
    version: AIR_WEB_BOOT_VERSION,
    platform: null,
    ownsHost: false,
    doc: null,
    window: null,
    webhost: null,
    inputBridge: null,
    canvasBackend: null,
    presenter: null,
    runtimeHandle: null,
    documentSync: null,
    layout: null,
    frameQueue: null,
    audio: null,
    audioInstalled: false,
    screenCanvas: null,
    screenCanvasSize: null,
    html: null,
    baseUrl: null,
    mode: resolvedMode,
    detectedMode: null,
    noClearMode: false,
    clearColor: null,
    viewport: { ...viewport },
    started: false,
    disposed: false,
    state: 'created',
    errors: [],
    teardownErrors: [],
    scriptSummary: null,
    scriptElements: [],
    cssSources: [],
    cssTexts: [],
    assemblyHtmlInfo: null,
    lastFrame: null,
    lastComposite: null,
    initError: null,
    gl: null,
    glSourceUnwrap: null,
    initialLayout: null,
  };

  function pushError(entry) {
    const record = { phase: entry && entry.phase ? entry.phase : 'boot', message: entry && entry.message ? String(entry.message) : String(entry), code: entry && entry.code ? entry.code : null, timestamp: entry && entry.timestamp !== undefined ? entry.timestamp : null };
    boot.errors.push(record);
    if (boot.errors.length > MAX_RECORDED_ERRORS) boot.errors.shift();
    return record;
  }

  function nowMs() {
    if (typeof deps.now === 'function') {
      try {
        const v = deps.now();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    }
    if (host && typeof host.now === 'function') {
      try {
        const v = host.now();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    }
    if (env && env.performance && typeof env.performance.now === 'function') {
      try {
        const v = env.performance.now();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    }
    return 0;
  }

  function checkDisposed(stage) {
    if (disposed) {
      throw airWebBootError(CODES.DISPOSED, `air-web-boot: ${stage} aborted because the boot instance was disposed`);
    }
  }

  function readLiveViewport() {
    const live = readPlatformViewport(host, viewport);
    if (live) viewport = { width: live.width, height: live.height, dpr: live.dpr };
    return { ...viewport };
  }

  function explicitContextAttributes() {
    const nested = isObjectLike(options.hostOptions) && !Array.isArray(options.hostOptions) ? options.hostOptions : null;
    if (options.contextAttributes !== undefined) {
      return isObjectLike(options.contextAttributes) && !Array.isArray(options.contextAttributes)
        ? options.contextAttributes : null;
    }
    if (nested && nested.contextAttributes !== undefined) {
      return isObjectLike(nested.contextAttributes) && !Array.isArray(nested.contextAttributes)
        ? nested.contextAttributes : null;
    }
    return null;
  }

  function mergeRequestedContextAttributes(requested) {
    const merged = { ...BOOT_WEBGL2_CONTEXT_ATTRIBUTES, ...(requested || {}) };
    const explicit = explicitContextAttributes();
    if (explicit) {
      for (const key of Object.keys(explicit)) merged[key] = explicit[key];
    }
    return merged;
  }

  function hostCurrentContextAttributes() {
    if (host && typeof host.getContextAttributes === 'function') {
      try {
        const attrs = host.getContextAttributes();
        if (attrs && typeof attrs === 'object') return attrs;
      } catch {
        // Fall through to the creation-time options.
      }
    }
    return hostCreationOptions && isObjectLike(hostCreationOptions.contextAttributes)
      ? hostCreationOptions.contextAttributes
      : null;
  }

  function canRecreateOwnedHost() {
    return ownsHost && !disposed && !cfg.host && !handle && !inputBridge && !resizeUnsubscribe && !presenter
      && typeof deps.getSharedWebGL2 !== 'function' && typeof options.getSharedWebGL2 !== 'function'
      && !!host && typeof host.getWebGL2Context === 'function'
      && !(hostCreationOptions && hostCreationOptions.gl !== undefined);
  }

  // Recreate the owned BrowserHost with merged context attributes before the shared WebGL2
  // context exists (game scripts run before the assembly/renderer/input subscribe to the
  // host). The existing screen canvas is reused through `options.canvas`.
  function tryRecreateHostForContextAttributes(requested) {
    if (!requested || !canRecreateOwnedHost()) return false;
    const desired = mergeRequestedContextAttributes(requested);
    const current = hostCurrentContextAttributes();
    let same = !!current;
    if (same) {
      for (const key of Object.keys(desired)) {
        if (current[key] !== desired[key]) {
          same = false;
          break;
        }
      }
    }
    if (same) return false;
    const nextOptions = { ...(hostCreationOptions || {}), contextAttributes: desired };
    if (nextOptions.canvas === undefined && boot.screenCanvas) nextOptions.canvas = boot.screenCanvas;
    let nextHost = null;
    try {
      nextHost = hostFactory ? hostFactory(env, nextOptions) : createBrowserHost(env, nextOptions);
    } catch {
      return false;
    }
    if (!nextHost || typeof nextHost !== 'object') return false;
    let check;
    try {
      check = validatePlatform(nextHost);
    } catch {
      check = { ok: false };
    }
    if (!check || !check.ok) return false;
    host = nextHost;
    hostCreationOptions = nextOptions;
    boot.platform = host;
    boot.ownsHost = true;
    sharedGlState = { attempted: false, gl: null, error: null };
    applyScreenCanvasSizing();
    return true;
  }

  function getSharedGL(requestAttrs) {
    if (sharedGlState.attempted) {
      if (sharedGlState.error) throw sharedGlState.error;
      return sharedGlState.gl;
    }
    sharedGlState.attempted = true;
    try {
      let gl = null;
      if (typeof deps.getSharedWebGL2 === 'function') gl = deps.getSharedWebGL2(host);
      else if (typeof options.getSharedWebGL2 === 'function') gl = options.getSharedWebGL2(host);
      else {
        const requested = filterRequestedContextAttributes(requestAttrs);
        if (requested) tryRecreateHostForContextAttributes(requested);
        if (!host || typeof host.getWebGL2Context !== 'function') {
          throw new Error('WebGL2 context is unavailable from the host platform');
        }
        gl = host.getWebGL2Context();
      }
      if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
        throw new Error('WebGL2 context is unavailable from the host platform');
      }
      if (backend && typeof backend.getHostCanvas === 'function') {
        try {
          glSourceUnwrap = installGlSourceUnwrap(gl, backend);
          boot.glSourceUnwrap = glSourceUnwrap;
        } catch (err) {
          pushError({ phase: 'gl-source-unwrap', message: errorMessage(err) });
        }
      }
      sharedGlState.gl = gl;
      return gl;
    } catch (err) {
      sharedGlState.error = err;
      throw err;
    }
  }

  function resolveEvaluator() {
    const candidate = typeof options.evaluator === 'function'
      ? options.evaluator
      : (typeof deps.evaluate === 'function'
        ? deps.evaluate
        : (typeof env.evaluateScript === 'function' ? (code, win, meta) => env.evaluateScript(code, win, meta) : null));
    return candidate;
  }

  function restoreRendererHooks() {
    if (!rendererHookRecord) return;
    const record = rendererHookRecord;
    rendererHookRecord = null;
    try {
      if (record.wrappedBegin && record.renderer && record.renderer.beginFrame === record.wrappedBegin) {
        record.renderer.beginFrame = record.originalBegin;
      }
    } catch {
      // Best-effort restore.
    }
    try {
      if (record.wrappedDrawPlan && record.renderer && record.renderer.drawPlan === record.wrappedDrawPlan) {
        record.renderer.drawPlan = record.originalDrawPlan;
      }
    } catch {
      // Best-effort restore.
    }
  }

  function resolveHostOptions() {
    const out = {};
    const nested = isObjectLike(options.hostOptions) && !Array.isArray(options.hostOptions) ? options.hostOptions : null;
    if (nested) {
      for (const key of ['contextAttributes', 'canvas', 'gl']) {
        if (nested[key] !== undefined) out[key] = nested[key];
      }
    }
    if (options.contextAttributes !== undefined) out.contextAttributes = options.contextAttributes;
    if (options.canvas !== undefined) out.canvas = options.canvas;
    else if (options.screenCanvas !== undefined) out.canvas = options.screenCanvas;
    if (options.gl !== undefined) out.gl = options.gl;
    if (out.gl === undefined && out.contextAttributes === undefined) {
      // Owned host: default to 3D-appropriate WebGL2 context attributes so games rendering
      // to the default framebuffer keep depth testing/antialiasing unless overridden.
      out.contextAttributes = { ...BOOT_WEBGL2_CONTEXT_ATTRIBUTES };
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  function applyScreenCanvasSizing() {
    if (!host || typeof host.getScreenCanvas !== 'function') return null;
    let canvas;
    try {
      canvas = host.getScreenCanvas();
    } catch (err) {
      pushError({ phase: 'canvas-size', message: errorMessage(err) });
      return null;
    }
    if (!canvas || typeof canvas !== 'object') return null;
    boot.screenCanvas = canvas;
    const vp = viewport;
    const dpr = typeof vp.dpr === 'number' && Number.isFinite(vp.dpr) && vp.dpr > 0 ? vp.dpr : 1;
    const width = Math.max(1, Math.round(vp.width * dpr));
    const height = Math.max(1, Math.round(vp.height * dpr));
    try {
      if (canvas.width !== width) canvas.width = width;
    } catch (err) {
      pushError({ phase: 'canvas-size', message: errorMessage(err) });
    }
    try {
      if (canvas.height !== height) canvas.height = height;
    } catch (err) {
      pushError({ phase: 'canvas-size', message: errorMessage(err) });
    }
    const cssWidth = `${vp.width}px`;
    const cssHeight = `${vp.height}px`;
    let cssApplied = false;
    try {
      let style = canvas.style;
      if (!style || typeof style !== 'object') {
        style = {};
        try { canvas.style = style; } catch { /* read-only style host */ }
      }
      if (style && typeof style === 'object') {
        if (style.width !== cssWidth) style.width = cssWidth;
        if (style.height !== cssHeight) style.height = cssHeight;
        if (style.position !== 'fixed') style.position = 'fixed';
        if (style.left !== '0px') style.left = '0px';
        if (style.top !== '0px') style.top = '0px';
        cssApplied = true;
      }
    } catch (err) {
      pushError({ phase: 'canvas-size', message: errorMessage(err) });
    }
    const info = { width, height, cssWidth, cssHeight, dpr, cssApplied };
    boot.screenCanvasSize = info;
    return info;
  }

  function resetRendererFrameCaches(renderer) {
    if (!renderer || typeof renderer !== 'object') return false;
    try {
      if ('_vaoBoundThisFrame' in renderer) renderer._vaoBoundThisFrame = false;
      if ('_stateReadyThisFrame' in renderer) renderer._stateReadyThisFrame = false;
      if ('_frameProgram' in renderer) renderer._frameProgram = null;
      if ('_frameTexture' in renderer) renderer._frameTexture = null;
      if ('_frameGradTexture' in renderer) renderer._frameGradTexture = null;
      if ('_samplersProgram' in renderer) renderer._samplersProgram = null;
      if ('_uniformsDirty' in renderer) renderer._uniformsDirty = true;
      if ('_scissorOn' in renderer) renderer._scissorOn = false;
      return true;
    } catch {
      return false;
    }
  }

  function markAssemblyDirtyRecords(records) {
    if (!records || records.length === 0) return;
    const runtime = handle && handle.runtime;
    if (!runtime || typeof runtime.handleDirty !== 'function') return;
    try {
      runtime.handleDirty(records);
    } catch (err) {
      pushError({ phase: 'dirty-mark', message: errorMessage(err) });
    }
  }

  // Force a runtime frame without invalidating the whole style tree: a STYLE-only mask
  // makes StyleResolver.resolveDirty recompute only the root entry while still marking
  // styleDirty/layoutDirty for the runtime; a null mask would invalidate every element
  // and descendant on every presented frame.
  function markRootDirty(mask = DIRTY.STYLE) {
    if (!handle || !handle.root) return;
    markAssemblyDirtyRecords([{ node: handle.root, mask }]);
  }

  // M547 render-only invalidation for overlay redraw frames: ask the runtime for a render-plan
  // rebuild + redraw without style resolution or layout; a runtime without markRenderOnlyDirty
  // (or rejecting the request) keeps the previous STYLE-only root dirty mark as the fallback.
  function markOverlayDirty(reason) {
    const runtime = handle && handle.runtime;
    if (runtime && typeof runtime.markRenderOnlyDirty === 'function') {
      try {
        const result = runtime.markRenderOnlyDirty(reason);
        if (result && result.accepted === true) return { renderOnly: true, result };
      } catch (err) {
        pushError({ phase: 'dirty-mark', message: errorMessage(err) });
      }
    }
    markRootDirty();
    return { renderOnly: false, result: null };
  }

  function syncLiveDocument() {
    if (!docSync || disposed) return null;
    let result = null;
    try {
      result = docSync.flushLiveDirty();
    } catch (err) {
      pushError({ phase: 'doc-sync', message: errorMessage(err) });
      return null;
    }
    if (result && result.records && result.records.length > 0) markAssemblyDirtyRecords(result.records);
    return result;
  }

  function ensurePresenter() {
    if (presenter) return presenter;
    let gl;
    try {
      gl = getSharedGL();
    } catch (err) {
      throw airWebBootError(CODES.WEBGL2_UNAVAILABLE, `air-web-boot: shared WebGL2 context unavailable for canvas2d presenter: ${errorMessage(err)}`, { cause: err });
    }
    const createPresenterFn = typeof deps.createPresenter === 'function' ? deps.createPresenter : createCanvasTexturePresenter;
    let created;
    try {
      created = createPresenterFn({ gl, backend, format: options.presenterFormat || 'rgba8' });
    } catch (err) {
      throw airWebBootError(CODES.PRESENTER_FAILED, `air-web-boot: canvas texture presenter creation failed: ${errorMessage(err)}`, { cause: err });
    }
    if (!created || typeof created.upload !== 'function') {
      if (created && typeof created.dispose === 'function') {
        try { created.dispose(); } catch { /* best effort */ }
      }
      throw airWebBootError(CODES.PRESENTER_FAILED, 'air-web-boot: canvas texture presenter is missing upload()');
    }
    presenter = created;
    boot.presenter = created;
    boot.gl = gl;
    return created;
  }

  function syncAutoMode() {
    if (cfg.mode !== 'auto' || disposed) return false;
    const nextDetected = detectCanvasMode(doc, backend);
    detectedMode = nextDetected;
    boot.detectedMode = nextDetected;
    if (nextDetected === resolvedMode) return false;
    resolvedMode = nextDetected;
    boot.mode = resolvedMode;
    if (resolvedMode === 'canvas2d') {
      ensurePresenter();
    } else if (presenter) {
      const oldPresenter = presenter;
      presenter = null;
      boot.presenter = null;
      try {
        if (typeof oldPresenter.dispose === 'function') oldPresenter.dispose();
      } catch (err) {
        pushError({ phase: 'mode-switch', message: errorMessage(err) });
      }
    }
    installRendererHooks();
    markRootDirty();
    stats.modeSwitches += 1;
    return true;
  }

  function installRendererHooks() {
    restoreRendererHooks();
    const clearColor = normalizeClearColorValue(options.clearColor);
    boot.clearColor = clearColor;
    const noClear = resolvedMode === 'webgl2-3d' && options.clearOnWebGL2 !== true;
    const needsPresent = resolvedMode === 'canvas2d';
    boot.noClearMode = noClear;
    const renderer = handle && handle.renderer;
    if (!renderer || typeof renderer.beginFrame !== 'function') return;
    if (!clearColor && !noClear && !needsPresent) return;
    rendererHookRecord = {
      renderer,
      originalBegin: renderer.beginFrame,
      wrappedBegin: null,
      originalDrawPlan: typeof renderer.drawPlan === 'function' ? renderer.drawPlan : null,
      wrappedDrawPlan: null,
    };

    // Present the game canvas texture and isolate the renderer's per-frame GL state caches. The
    // presenter may bind its own program/VAO/uniforms; resetting the caches makes the next
    // drawPlan re-apply viewport/blend/caps/VAO/program/uniforms/textures (endFrame restores the
    // pre-frame context snapshot).
    function presentWithIsolation(timestamp) {
      try {
        presentInsideFrame(timestamp);
      } catch (err) {
        presentError = err;
        stats.presentErrors += 1;
      } finally {
        resetRendererFrameCaches(renderer);
      }
    }

    const original = renderer.beginFrame;
    const wrapped = function beginFrameWithBootPipeline(frameOptions) {
      const frameInput = frameOptions && typeof frameOptions === 'object' ? frameOptions : {};
      const merged = { ...frameInput };
      if (noClear) merged.clear = false;
      if (clearColor) merged.color = clearColor;
      return original.call(this, merged);
    };
    renderer.beginFrame = wrapped;
    rendererHookRecord.wrappedBegin = wrapped;

    if (!needsPresent) return;
    const originalDrawPlan = rendererHookRecord.originalDrawPlan;
    if (typeof originalDrawPlan !== 'function') {
      // Renderer without drawPlan: fall back to presenting right after the clear.
      const fallbackWrapped = function beginFrameWithBootPresent(frameOptions) {
        const frameInput = frameOptions && typeof frameOptions === 'object' ? frameOptions : {};
        const merged = { ...frameInput };
        if (noClear) merged.clear = false;
        if (clearColor) merged.color = clearColor;
        const out = original.call(this, merged);
        if (presentSuspended === 0) presentWithIsolation(frameInput.timestamp);
        return out;
      };
      renderer.beginFrame = fallbackWrapped;
      rendererHookRecord.wrappedBegin = fallbackWrapped;
      return;
    }
    // Paint order: root html/body backgrounds -> game canvas texture -> remaining DOM UI.
    // Rendering the game texture under the whole plan lets the opaque body background cover it;
    // split the draw at the root-element prefix so the canvas shows above the page backdrop and
    // beneath the UI overlay (matching the original <canvas> child paint order). A root-only
    // plan (`prefix === total`) still draws its root prefix before present and skips the empty
    // suffix; only a plan without a root prefix presents before the whole plan.
    const wrappedDrawPlan = function drawPlanWithBootPresent(planArg, packedArg, ctxArg) {
      if (presentSuspended !== 0) return originalDrawPlan.call(this, planArg, packedArg, ctxArg);
      let timestamp;
      if (ctxArg && typeof ctxArg === 'object' && typeof ctxArg.timestamp === 'number' && Number.isFinite(ctxArg.timestamp)) {
        timestamp = ctxArg.timestamp;
      } else if (planArg && typeof planArg === 'object' && typeof planArg.timestamp === 'number' && Number.isFinite(planArg.timestamp)) {
        timestamp = planArg.timestamp;
      }
      const rootIds = collectRootNodeIds(handle ? handle.doc : null);
      const split = rootIds.size > 0 ? planPresentSplit(planArg, rootIds) : null;
      if (split) {
        const prefix = sliceDrawPlanView(planArg, packedArg, 0, split.prefix);
        const prefixResult = originalDrawPlan.call(this, prefix.plan, prefix.packed, ctxArg);
        presentWithIsolation(timestamp);
        if (split.prefix >= split.total) return prefixResult;
        const suffix = sliceDrawPlanView(planArg, packedArg, split.prefix, split.total);
        return originalDrawPlan.call(this, suffix.plan, suffix.packed, ctxArg);
      }
      presentWithIsolation(timestamp);
      return originalDrawPlan.call(this, planArg, packedArg, ctxArg);
    };
    renderer.drawPlan = wrappedDrawPlan;
    rendererHookRecord.wrappedDrawPlan = wrappedDrawPlan;
  }

  function resolveMainCanvas() {
    if (mainCanvas && isNodeConnected(mainCanvas, doc)) return mainCanvas;
    mainCanvas = doc ? findMainCanvas(doc, options) : null;
    return mainCanvas;
  }

  function summarizeUpload(result) {
    if (!result || typeof result !== 'object') return null;
    let texId = null;
    if (typeof result.texId === 'string' || typeof result.texId === 'number') texId = result.texId;
    let error = null;
    if (result.error) {
      error = typeof result.error === 'string'
        ? result.error
        : (typeof result.error.message === 'string' ? result.error.message : String(result.error));
    }
    return {
      ok: result.ok !== false,
      uploaded: result.uploaded === true,
      skipped: result.skipped === true,
      reason: result.reason !== undefined ? result.reason : null,
      width: typeof result.width === 'number' ? result.width : null,
      height: typeof result.height === 'number' ? result.height : null,
      texId,
      error,
    };
  }

  function uploadMainCanvas() {
    if (disposed) return { uploaded: false, reason: 'disposed' };
    if (resolvedMode !== 'canvas2d' || !presenter) return { uploaded: false, reason: 'mode' };
    const canvas = resolveMainCanvas();
    if (!canvas) return { uploaded: false, reason: 'no-canvas' };
    stats.uploadCalls += 1;
    const result = presenter.upload(canvas, { backend });
    if (result && result.uploaded === true) stats.uploadedFrames += 1;
    return result || { uploaded: false };
  }

  function buildPresentContext(timestamp) {
    let info = null;
    try {
      info = typeof presenter.getTextureInfo === 'function' ? presenter.getTextureInfo() : null;
    } catch {
      info = null;
    }
    return {
      presenter,
      handle,
      renderer: handle ? handle.renderer : null,
      gl: sharedGlState.gl,
      backend,
      doc,
      mode: resolvedMode,
      timestamp: typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : null,
      viewport: { ...viewport },
      info,
      frameIndex: renderCalls,
    };
  }

  function presenterHasBuiltInDraw() {
    if (!presenter || typeof presenter.draw !== 'function') return false;
    return typeof presenter.drawBuiltIn === 'function'
      || typeof presenter.drawQuad === 'function'
      || typeof presenter.present === 'function';
  }

  function presentInsideFrame(timestamp) {
    if (disposed) return { presented: false, reason: 'disposed' };
    if (resolvedMode !== 'canvas2d' || !presenter) return { presented: false, reason: 'mode' };
    const ctx = buildPresentContext(timestamp);
    const hook = typeof options.present === 'function'
      ? options.present
      : (typeof deps.present === 'function' ? deps.present : null);
    const info = ctx.info;
    if (hook) {
      const result = hook(ctx);
      stats.presentCalls += 1;
      stats.presentedFrames += 1;
      return { presented: true, via: 'hook', result };
    }
    const ready = info ? info.ready === true : Boolean(typeof presenter.drawReady === 'function' && presenter.drawReady());
    const drawFn = typeof options.drawGameTexture === 'function'
      ? options.drawGameTexture
      : (typeof deps.drawGameTexture === 'function' ? deps.drawGameTexture : null);
    if (drawFn && ready) {
      const result = presenter.draw({
        drawFn,
        renderer: handle ? handle.renderer : null,
        rect: options.presentRect,
        uvRect: options.presentUvRect,
        timestamp,
      });
      stats.presentCalls += 1;
      stats.presentedFrames += 1;
      return { presented: true, via: 'drawFn', result };
    }
    const renderer = handle ? handle.renderer : null;
    if (ready && renderer && (typeof renderer.drawTextureQuad === 'function' || typeof renderer.compositeLayer === 'function')) {
      const result = presenter.draw({
        renderer,
        rect: options.presentRect,
        uvRect: options.presentUvRect,
      });
      stats.presentCalls += 1;
      stats.presentedFrames += 1;
      return { presented: true, via: 'renderer', result };
    }
    // Default built-in presenter draw path (M546): `presenter.draw(presentCtx)` draws the
    // uploaded game canvas as a WebGL2 textured quad. Only presenters exposing built-in draw
    // entry points (drawBuiltIn/drawQuad/present) with a shared GL context take this path;
    // custom presenters without built-in draw and frames without presenter/GL keep the
    // presentSkipped accounting below.
    if (ready && ctx.gl && presenterHasBuiltInDraw()) {
      const result = presenter.draw(ctx);
      stats.presentCalls += 1;
      stats.presentedFrames += 1;
      return { presented: true, via: 'builtIn', result };
    }
    stats.presentSkipped += 1;
    return { presented: false, reason: ready ? 'no-present-hook' : 'not-ready' };
  }

  function presentGameCanvas(drawOptions) {
    if (disposed) throw airWebBootError(CODES.DISPOSED, 'air-web-boot: presentGameCanvas called after dispose');
    if (resolvedMode !== 'canvas2d' || !presenter) {
      return { presented: false, reason: 'mode' };
    }
    const extra = drawOptions && typeof drawOptions === 'object' ? drawOptions : {};
    const info = typeof presenter.getTextureInfo === 'function' ? presenter.getTextureInfo() : null;
    const ready = info ? info.ready === true : Boolean(typeof presenter.drawReady === 'function' && presenter.drawReady());
    if (!ready) return { presented: false, reason: 'not-ready' };
    const drawFn = typeof extra.drawFn === 'function'
      ? extra.drawFn
      : (typeof options.drawGameTexture === 'function' ? options.drawGameTexture : null);
    const renderer = handle ? handle.renderer : null;
    if (drawFn) {
      const result = presenter.draw({ drawFn, renderer, rect: extra.rect || options.presentRect, uvRect: extra.uvRect || options.presentUvRect, timestamp: extra.timestamp });
      stats.presentCalls += 1;
      stats.presentedFrames += 1;
      return { presented: true, via: 'drawFn', result };
    }
    if (renderer && (typeof renderer.drawTextureQuad === 'function' || typeof renderer.compositeLayer === 'function')) {
      const result = presenter.draw({ renderer, rect: extra.rect || options.presentRect, uvRect: extra.uvRect || options.presentUvRect });
      stats.presentCalls += 1;
      stats.presentedFrames += 1;
      return { presented: true, via: 'renderer', result };
    }
    return { presented: false, reason: 'no-present-hook' };
  }

  function currentAssemblyViewport() {
    if (handle && typeof handle.getViewport === 'function') {
      try {
        const parsed = normalizeViewportInput(handle.getViewport());
        if (parsed) return parsed;
      } catch {
        // Fall back to the cached boot viewport.
      }
    }
    return { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
  }

  // Input hit-testing style source: flushes pending live mutations into the assembly mirror
  // and recomputes the queried node's StyleRecord on demand while the change is still
  // unrendered (e.g. inline display:none / pointer-events:none set by a click handler).
  function bootStyleOf(liveNode) {
    if (!liveNode || typeof liveNode !== 'object') return null;
    const fallback = () => {
      if (liveNode.styleRecord !== undefined && liveNode.styleRecord !== null) return liveNode.styleRecord;
      if (liveNode.style && typeof liveNode.style === 'object') return liveNode.style;
      return null;
    };
    if (disposed || !docSync || liveNode.nodeType !== 1) return fallback();
    if (!doc || typeof doc.hasPendingDirty !== 'function' || doc.hasPendingDirty()) syncLiveDocument();
    const resolver = handle && handle.styleResolver ? handle.styleResolver : null;
    try {
      const record = docSync.refreshLiveStyle(liveNode, resolver, { viewport: currentAssemblyViewport() });
      if (record !== null && record !== undefined) return record;
    } catch {
      // Fall through to the cached style record.
    }
    return fallback();
  }

  // Run a synchronous assembly layout pass for the new viewport (before game resize
  // listeners read geometry) with the canvas2d present hook suspended so the resize
  // listeners observe fresh clientWidth/clientHeight and layout boxes.
  function refreshLayoutForResize() {
    if (!handle || disposed) return;
    if (layoutFeedback && typeof layoutFeedback.invalidateBoxes === 'function') {
      try {
        layoutFeedback.invalidateBoxes();
      } catch {
        // Best-effort box invalidation; runtime layout still overwrites the snapshot.
      }
    }
    syncLiveDocument();
    markRootDirty();
    if (typeof handle.renderFrame !== 'function') return;
    presentSuspended += 1;
    try {
      const result = handle.renderFrame(nowMs());
      if (result && result.rendered === true && docSync && typeof docSync.markStylesResolved === 'function') {
        docSync.markStylesResolved();
      }
    } catch (err) {
      pushError({ phase: 'resize-layout', message: errorMessage(err) });
    } finally {
      presentSuspended -= 1;
    }
  }

  // Initial layout pass for canvas pipeline modes (M558): scripts running during init see
  // `canvas.clientWidth === 0` because the AIR1 assembly only lays out on the first rendered
  // frame, so a top-level `resize()` sizes the game canvas backing to 1x1. Run the layout
  // engine once directly (style resolution + layout boxes captured by the layout feedback
  // provider, no runtime frame / GL work) so the immediate resize notification below lets the
  // game's resize handler observe the real viewport-sized layout boxes and size its canvas.
  function runInitialLayout() {
    if (!handle || disposed) return false;
    if (handle.imageState === 'pending' || handle.imageState === 'failed') return false;
    if (handle.fontState === 'pending' || handle.fontState === 'failed') return false;
    const engine = handle.layoutEngine;
    if (!engine || typeof engine.layoutTree !== 'function') return false;
    const vp = currentAssemblyViewport();
    const timestamp = nowMs();
    const resolver = handle.styleResolver && typeof handle.styleResolver === 'object' ? handle.styleResolver : null;
    const resolveOptions = { viewport: vp, timestamp };
    const styleCache = new Map();
    const resolveResolverRecord = (node) => {
      if (!resolver || typeof resolver.resolveNode !== 'function') return null;
      try {
        const record = resolver.resolveNode(node, resolveOptions);
        return record === undefined ? null : record;
      } catch {
        return null;
      }
    };
    const getStyleRecord = (node) => {
      if (!node || typeof node !== 'object') return null;
      if (styleCache.has(node)) return styleCache.get(node);
      let record = resolveResolverRecord(node);
      if ((record === null || record === undefined) && node.styleRecord !== undefined && node.styleRecord !== null) {
        record = node.styleRecord;
      }
      if (record === null || record === undefined) {
        let parent = node.parentNode && typeof node.parentNode === 'object' ? node.parentNode : null;
        let guard = 0;
        while (parent && guard < 64) {
          if (parent.nodeType === 1) {
            record = resolveResolverRecord(parent);
            if ((record === null || record === undefined) && parent.styleRecord !== undefined && parent.styleRecord !== null) {
              record = parent.styleRecord;
            }
            break;
          }
          parent = parent.parentNode && typeof parent.parentNode === 'object' ? parent.parentNode : null;
          guard += 1;
        }
      }
      const out = record === undefined ? null : record;
      styleCache.set(node, out);
      return out;
    };
    const fontEngine = handle && handle.fontEngine && typeof handle.fontEngine === 'object' ? handle.fontEngine : null;
    const measureTextRun = (input) => {
      const inp = input && typeof input === 'object' ? input : {};
      const text = typeof inp.text === 'string' ? inp.text : '';
      const style = inp.style && typeof inp.style === 'object' ? inp.style : {};
      if (fontEngine && typeof fontEngine.measureText === 'function') {
        try {
          const measured = fontEngine.measureText(text, style, inp);
          if (measured && typeof measured === 'object') {
            const width = Number.isFinite(measured.width) ? Math.max(0, measured.width) : 0;
            const height = Number.isFinite(measured.height) ? Math.max(0, measured.height) : 0;
            const lines = Array.isArray(measured.lines) ? measured.lines : null;
            return lines ? { width, height, lines } : { width, height };
          }
        } catch {
          // Fall through to the deterministic size-based estimate.
        }
      }
      const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
      return { width: text.length * fontSize * 0.5, height: fontSize * 1.2 };
    };
    if (layoutFeedback && typeof layoutFeedback.invalidateBoxes === 'function') {
      try {
        layoutFeedback.invalidateBoxes();
      } catch {
        // Fresh capture below still replaces the snapshot.
      }
    }
    syncLiveDocument();
    const rootNode = handle.root || (handle.doc && handle.doc.documentElement) || null;
    if (!rootNode) return false;
    try {
      const result = engine.layoutTree(rootNode, {
        viewport: { width: vp.width, height: vp.height, dpr: vp.dpr },
        timestamp,
        getStyleRecord,
        measureTextRun,
      });
      return !!(result && result.nodes);
    } catch (err) {
      pushError({ phase: 'initial-layout', message: errorMessage(err) });
      return false;
    }
  }

  // Notify the virtual window of a resize after the initial layout so game resize listeners run
  // with fresh layout boxes (webhost.resize() no-ops when the viewport value is unchanged, so
  // dispatch the event directly on the virtual window / onresize handler like host resize does).
  function notifyInitialResize() {
    if (options.notifyResizeOnInit === false) return false;
    const win = webhost && webhost.window && typeof webhost.window === 'object' ? webhost.window : null;
    if (!win) return false;
    let event = null;
    if (typeof win.Event === 'function') {
      try {
        event = new win.Event('resize', { bubbles: false, cancelable: false });
      } catch {
        event = null;
      }
    }
    if (!event || typeof event !== 'object' || event.type !== 'resize') {
      event = {
        type: 'resize',
        bubbles: false,
        cancelable: false,
        defaultPrevented: false,
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {},
      };
    }
    if (typeof win.dispatchEvent === 'function') {
      try {
        win.dispatchEvent(event);
      } catch (err) {
        pushError({ phase: 'initial-resize', message: errorMessage(err) });
      }
    }
    if (typeof win.onresize === 'function') {
      try {
        win.onresize.call(win, event);
      } catch (err) {
        pushError({ phase: 'initial-resize', message: errorMessage(err) });
      }
    }
    return true;
  }

  function render(timestamp) {
    if (disposed) {
      throw airWebBootError(CODES.DISPOSED, 'air-web-boot: render() called after dispose');
    }
    if (state !== 'ready') {
      throw airWebBootError(CODES.NOT_INITIALIZED, `air-web-boot: render() requires a successful init() first (state=${state})`);
    }
    const ts = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : nowMs();
    renderCalls += 1;
    const frameIndex = renderCalls;
    const drain = gameFrameQueue ? gameFrameQueue.drain(ts) : { invoked: 0, errors: 0 };
    let uploadResult = null;
    try {
      syncLiveDocument();
      if (cfg.mode === 'auto') syncAutoMode();
      if (resolvedMode === 'canvas2d') uploadResult = uploadMainCanvas();
      const uploaded = !!(uploadResult && uploadResult.uploaded === true);
      const gameRan = drain.invoked > 0;
      if (resolvedMode === 'canvas2d' && (uploaded || gameRan)) {
        // A newly uploaded game canvas frame (or any game rAF tick in canvas2d mode) must be
        // presented even when the DOM UI is unchanged; the runtime render-only request
        // bypasses the clean-frame shortcut without re-running style resolution or layout.
        markOverlayDirty('canvas2d-present');
      } else if (resolvedMode === 'webgl2-3d') {
        // Shared WebGL2-3D canvas: the game redraws its 3D pass every frame while the AIR1 UI
        // overlay lives in the same buffer, so the UI pass is re-rendered on every presented
        // frame instead of short-circuiting on `reason: "clean"`.
        markOverlayDirty('webgl2-3d-overlay');
      }
      presentError = null;
      let assemblyResult;
      try {
        assemblyResult = handle.renderFrame(ts);
      } catch (err) {
        throw airWebBootError(CODES.FRAME_FAILED, `air-web-boot: assembly renderFrame threw: ${errorMessage(err)}`, { cause: err });
      }
      if (presentError) {
        const err = presentError;
        presentError = null;
        throw err;
      }
      const rendered = !!(assemblyResult && assemblyResult.rendered === true);
      if (rendered) {
        renderedFrames += 1;
        if (docSync && typeof docSync.markStylesResolved === 'function') docSync.markStylesResolved();
      } else if (assemblyResult && assemblyResult.error) {
        pushError({ phase: 'assembly-frame', message: String(assemblyResult.error), code: assemblyResult.code || null, timestamp: ts });
      }
      const result = {
        rendered,
        frameIndex,
        timestamp: ts,
        mode: resolvedMode,
        drainedCallbacks: drain.invoked,
        uploaded: !!(uploadResult && uploadResult.uploaded === true),
        upload: summarizeUpload(uploadResult),
        assembly: assemblyResult,
      };
      boot.lastFrame = result;
      return result;
    } catch (err) {
      const wrapped = isAirWebBootError(err)
        ? err
        : airWebBootError(CODES.FRAME_FAILED, `air-web-boot: frame failed: ${errorMessage(err)}`, { cause: err });
      pushError({ phase: 'frame', message: wrapped.message, code: wrapped.code, timestamp: ts });
      const failure = {
        rendered: false,
        frameIndex,
        timestamp: ts,
        mode: resolvedMode,
        drainedCallbacks: drain.invoked,
        uploaded: !!(uploadResult && uploadResult.uploaded === true),
        upload: summarizeUpload(uploadResult),
        error: wrapped.message,
        code: wrapped.code,
      };
      boot.lastFrame = failure;
      if (options.throwOnFrameError === true) throw wrapped;
      return failure;
    }
  }

  function frame(timestamp) {
    return render(timestamp);
  }

  function cleanupResources() {
    const errors = [];
    const attempt = (label, fn) => {
      if (typeof fn !== 'function') return;
      try {
        fn();
      } catch (err) {
        errors.push({ label, message: errorMessage(err) });
      }
    };
    if (loop) {
      const activeLoop = loop;
      loop = null;
      attempt('loop', () => activeLoop.stop());
    }
    if (typeof resizeUnsubscribe === 'function') {
      const off = resizeUnsubscribe;
      resizeUnsubscribe = null;
      attempt('resize', off);
    }
    if (inputBridge) {
      const bridge = inputBridge;
      inputBridge = null;
      attempt('inputBridge', () => { if (typeof bridge.dispose === 'function') bridge.dispose(); });
    }
    if (audioShim) {
      const shim = audioShim;
      const installHandle = audioInstall;
      audioShim = null;
      audioInstall = null;
      boot.audioInstalled = false;
      boot.audio = null;
      if (typeof shim.diagnostics === 'function') {
        try { audioFinalStats = shim.diagnostics(); } catch { audioFinalStats = null; }
      }
      attempt('audio', () => {
        if (typeof shim.dispose === 'function') shim.dispose();
        else if (installHandle && typeof installHandle.uninstall === 'function') installHandle.uninstall();
      });
      audioDisposed = true;
    }
    if (webhost) {
      const wh = webhost;
      webhost = null;
      attempt('webhost', () => { if (typeof wh.dispose === 'function') wh.dispose(); });
    }
    if (layoutFeedback) {
      const layout = layoutFeedback;
      layoutFeedback = null;
      try {
        layoutStatsSnapshot = layout.getStats();
      } catch {
        layoutStatsSnapshot = null;
      }
      attempt('layout', () => layout.detach());
    }
    attempt('rendererHooks', restoreRendererHooks);
    if (presenter) {
      const pr = presenter;
      presenter = null;
      attempt('presenter', () => { if (typeof pr.dispose === 'function') pr.dispose(); });
    }
    if (docSync) {
      const ds = docSync;
      docSync = null;
      attempt('documentSync', () => { if (typeof ds.dispose === 'function') ds.dispose(); });
    }
    if (handle) {
      const h = handle;
      handle = null;
      attempt('assembly', () => { if (typeof h.dispose === 'function') h.dispose(); });
    }
    if (backend) {
      const b = backend;
      backend = null;
      attempt('canvasBackend', () => { if (typeof b.dispose === 'function') b.dispose(); });
    }
    if (bootPlatform) bootPlatform = null;
    if (gameFrameQueue) {
      const q = gameFrameQueue;
      attempt('frameQueue', () => q.clear());
    }
    if (ownsHost && host && !hostDisposed) {
      hostDisposed = true;
      const owned = host;
      attempt('host', () => {
        if (typeof owned.dispose === 'function') owned.dispose();
        else if (typeof owned.close === 'function') owned.close();
      });
    }
    return errors;
  }

  async function runInit() {
    // 1. Host platform
    if (cfg.host) {
      host = cfg.host;
      ownsHost = false;
    } else {
      const hostOptions = resolveHostOptions();
      hostFactory = typeof deps.createBrowserHost === 'function' ? deps.createBrowserHost : createBrowserHost;
      hostCreationOptions = hostOptions ? { ...hostOptions } : null;
      try {
        host = hostOptions ? hostFactory(env, hostOptions) : hostFactory(env);
      } catch (err) {
        throw airWebBootError(CODES.HOST_FAILED, `air-web-boot: browser host creation failed: ${errorMessage(err)}`, { cause: err });
      }
      ownsHost = true;
    }
    const hostCheck = validatePlatform(host);
    if (!hostCheck.ok) {
      throw airWebBootError(CODES.HOST_INVALID, `air-web-boot: host platform missing required method(s): ${(hostCheck.missing || []).join(', ')}`, { missing: hostCheck.missing || [] });
    }
    boot.platform = host;
    boot.ownsHost = ownsHost;

    // 2. Viewport
    const vpResolved = resolveInitialViewport(cfg.viewportExplicit ? cfg.viewportOption : null, host);
    if (!vpResolved.ok) {
      throw airWebBootError(CODES.VIEWPORT_INVALID, `air-web-boot: ${vpResolved.reason}`);
    }
    viewport = { ...vpResolved.viewport };
    boot.viewport = { ...viewport };
    applyScreenCanvasSizing();

    // 3. Resource loader + HTML
    loader = createResourceLoader({
      env,
      fetchText: cfg.fetchText,
      fetchBytes: cfg.fetchBytes,
      loadScriptBytes: deps.loadScriptBytes,
    });
    const rawBase = typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim() !== '' ? cfg.baseUrl : null;
    if (cfg.html === null && !rawBase) {
      throw airWebBootError(CODES.HTML_MISSING, 'air-web-boot: baseUrl or options.html is required to obtain the game HTML', { baseUrl: null });
    }
    const envHref = env && env.location && typeof env.location.href === 'string' && env.location.href.length > 0 ? env.location.href : null;
    baseUrlResolved = rawBase || envHref || defaultBaseHref();
    let htmlText;
    if (cfg.html !== null) {
      htmlText = cfg.html;
    } else {
      try {
        htmlText = await loader.fetchText(rawBase);
      } catch (err) {
        if (isAirWebBootError(err)) throw err;
        throw airWebBootError(CODES.HTML_FETCH_FAILED, `air-web-boot: failed to fetch game HTML from ${rawBase}: ${errorMessage(err)}`, { url: rawBase, cause: err });
      }
      checkDisposed('html');
    }
    if (typeof htmlText !== 'string' || htmlText.trim() === '') {
      throw airWebBootError(CODES.HTML_MISSING, `air-web-boot: game HTML is empty${rawBase ? ` (${rawBase})` : ''}`, { url: rawBase });
    }
    boot.html = htmlText;
    boot.baseUrl = baseUrlResolved;

    // 4. VirtualDocument + canvas backend
    doc = buildDocumentFromHtml(htmlText);
    boot.doc = doc;

    const backendOptions = { env };
    const createHostCanvasFn = typeof options.createHostCanvas === 'function'
      ? options.createHostCanvas
      : (typeof deps.createHostCanvas === 'function' ? deps.createHostCanvas : null);
    if (createHostCanvasFn) backendOptions.createHostCanvas = createHostCanvasFn;
    backendOptions.getWebGL2 = (element, attrs) => {
      if (typeof deps.getCanvasWebGL2 === 'function') return deps.getCanvasWebGL2(element, attrs, host);
      if (typeof options.getCanvasWebGL2 === 'function') return options.getCanvasWebGL2(element, attrs);
      try {
        return getSharedGL(attrs);
      } catch {
        return null;
      }
    };
    if (options.strictCanvasErrors === true) backendOptions.strictErrors = true;
    const createBackendFn = typeof deps.createCanvasBackend === 'function' ? deps.createCanvasBackend : createCanvasBackend;
    try {
      backend = createBackendFn(backendOptions);
    } catch (err) {
      throw airWebBootError(CODES.CANVAS_BACKEND_FAILED, `air-web-boot: canvas backend creation failed: ${errorMessage(err)}`, { cause: err });
    }
    if (!backend || typeof backend.getContext !== 'function') {
      throw airWebBootError(CODES.CANVAS_BACKEND_FAILED, 'air-web-boot: canvas backend is missing getContext()');
    }
    doc.setCanvasBackend(backend);
    boot.canvasBackend = backend;

    // 5. Layout feedback provider
    layoutFeedback = createLayoutFeedback({
      doc,
      getViewport: () => readLiveViewport(),
      fallback: options.getLayoutOf || deps.getLayoutOf || options.layoutProvider || null,
      resolveNode: (node) => (docSync ? docSync.resolveAssemblyNode(node) : null),
      getPairedCount: () => (docSync ? docSync.pairedCount() : 0),
    });
    layoutFeedback.attach();
    boot.layout = layoutFeedback;

    // 6. Boot platform wrapper + frame queue
    gameFrameQueue = createFrameQueue();
    bootPlatform = createBootPlatform(() => host, gameFrameQueue);
    boot.frameQueue = gameFrameQueue;

    // 7. Virtual webhost
    const evaluator = resolveEvaluator();
    const webhostOptions = {
      doc,
      env,
      platform: bootPlatform,
      viewport: { ...viewport },
      baseUrl: baseUrlResolved,
      loadBytes: (url, meta) => loader.loadScriptBytes(url, meta),
    };
    if (evaluator) {
      webhostOptions.evaluator = function bootScriptEvaluator(code, win, meta) {
        return evaluator.apply(this, arguments);
      };
    }
    if (typeof options.onPostMessage === 'function') webhostOptions.onPostMessage = options.onPostMessage;
    else if (typeof deps.onPostMessage === 'function') webhostOptions.onPostMessage = deps.onPostMessage;
    if (typeof options.onClose === 'function') webhostOptions.onClose = options.onClose;
    const createWebHostFn = typeof deps.createWebHost === 'function' ? deps.createWebHost : createAirWebHost;
    try {
      webhost = createWebHostFn(webhostOptions);
    } catch (err) {
      throw airWebBootError(CODES.WEBHOST_FAILED, `air-web-boot: virtual webhost creation failed: ${errorMessage(err)}`, { cause: err });
    }
    if (!webhost || typeof webhost.runScripts !== 'function') {
      throw airWebBootError(CODES.WEBHOST_FAILED, 'air-web-boot: virtual webhost is missing runScripts()');
    }
    boot.webhost = webhost;
    boot.window = webhost.window;

    // 7b. Optional WebAudio shim installed on the virtual window before game scripts execute
    if (cfg.audioSpec) {
      const createShimFn = typeof deps.createAudioShim === 'function' ? deps.createAudioShim : createAudioShim;
      const shimOptions = { env, ...cfg.audioSpec };
      if (shimOptions.env === undefined || shimOptions.env === null) shimOptions.env = env;
      let createdShim = null;
      try {
        createdShim = createShimFn(shimOptions);
      } catch (err) {
        throw airWebBootError(CODES.AUDIO_FAILED, `air-web-boot: audio shim creation failed: ${errorMessage(err)}`, { cause: err });
      }
      if (!createdShim || typeof createdShim.installOn !== 'function') {
        if (createdShim && typeof createdShim.dispose === 'function') {
          try { createdShim.dispose(); } catch { /* best effort */ }
        }
        throw airWebBootError(CODES.AUDIO_FAILED, 'air-web-boot: audio shim is missing installOn()');
      }
      try {
        audioInstall = createdShim.installOn(webhost.window);
      } catch (err) {
        try {
          if (typeof createdShim.dispose === 'function') createdShim.dispose();
        } catch { /* best effort */ }
        throw airWebBootError(CODES.AUDIO_FAILED, `air-web-boot: audio shim install failed: ${errorMessage(err)}`, { cause: err });
      }
      audioShim = createdShim;
      boot.audio = createdShim;
      boot.audioInstalled = true;
    }

    // 7c. External stylesheet prefetch: in a real browser pending stylesheets block script
    //     execution, and the initial layout pass must see the page CSS. Fetch external
    //     stylesheets already present in the initial document before running game scripts;
    //     the post-script collection below reuses this cache for unchanged URLs and still
    //     fetches script-added/mutated styles in document order.
    const prefetchedCss = new Map();
    for (const source of collectCssSources(doc, baseUrlResolved)) {
      if (source.kind !== 'external' || !source.url || prefetchedCss.has(source.url)) continue;
      try {
        const text = await loader.fetchText(source.url);
        checkDisposed('css-prefetch');
        prefetchedCss.set(source.url, { ok: true, text });
      } catch (err) {
        if (isAirWebBootError(err)) throw err;
        prefetchedCss.set(source.url, { ok: false, error: err });
      }
    }
    checkDisposed('css-prefetch');

    // 8. Script execution (classic inline/external then deferred module, then lifecycle events)
    const scriptErrorsMode = cfg.scriptErrorsMode;
    try {
      scriptSummary = await webhost.runScripts({
        stopOnError: scriptErrorsMode !== 'record',
        loadBytes: (url, meta) => loader.loadScriptBytes(url, meta),
      });
    } catch (err) {
      if (err && err.code === 'AIR_WEB_BOOT_DISPOSED') throw err;
      if (err && err.code === 'MODULE_IMPORT_EXPORT_UNSUPPORTED') {
        throw airWebBootError(CODES.SCRIPT_ERROR, `air-web-boot: ${errorMessage(err)}`, { cause: err, scriptCode: err.code });
      }
      if (err && typeof err.message === 'string' && err.message.includes('requires an injected evaluator')) {
        throw airWebBootError(CODES.EVALUATOR_REQUIRED, 'air-web-boot: game scripts require an injected evaluator (options.evaluator / env.evaluateScript)', { cause: err });
      }
      throw airWebBootError(CODES.SCRIPT_ERROR, `air-web-boot: script execution failed: ${errorMessage(err)}`, { cause: err });
    }
    checkDisposed('scripts');
    boot.scriptSummary = scriptSummary;
    for (const rec of (webhost.errors || [])) {
      pushError({
        phase: typeof rec.phase === 'string' ? rec.phase : 'script',
        message: rec.message !== undefined ? rec.message : String(rec.error || ''),
        code: rec.code !== undefined ? rec.code : null,
      });
    }
    if (scriptSummary && scriptSummary.failed > 0 && scriptErrorsMode !== 'record') {
      const failed = (scriptSummary.entries || []).filter((entry) => entry.status === 'failed');
      const first = failed[0] || null;
      const firstError = first && first.error ? first.error : null;
      const loadFailure = firstError && (firstError.phase === 'load' || firstError.code === 'SCRIPT_LOAD_ERROR');
      const code = loadFailure ? CODES.SCRIPT_LOAD_FAILED : CODES.SCRIPT_ERROR;
      throw airWebBootError(
        code,
        `air-web-boot: ${scriptSummary.failed} script(s) failed${firstError && firstError.message ? `: ${firstError.message}` : ''}`,
        {
          failed: scriptSummary.failed,
          entries: failed.map((entry) => ({
            index: entry.index,
            kind: entry.kind,
            type: entry.type,
            status: entry.status,
            src: entry.src,
            error: entry.error ? {
              phase: entry.error.phase || 'evaluate',
              message: entry.error.message || '',
              code: entry.error.code || null,
            } : null,
          })),
        },
      );
    }

    // 9. CSS sources (inline styles + external stylesheet links, in document order, after
    //    scripts so script-added style/link elements participate in the cascade)
    const rawCssSources = collectCssSources(doc, baseUrlResolved);
    cssSources = [];
    cssTexts = [];
    for (const source of rawCssSources) {
      if (source.kind === 'inline') {
        cssSources.push({ kind: 'inline', index: source.index, media: source.media, length: source.text.length });
        if (source.text.trim() !== '') cssTexts.push(source.text);
        continue;
      }
      let text;
      const cachedCss = prefetchedCss.get(source.url);
      if (cachedCss && cachedCss.ok) {
        text = cachedCss.text;
      } else if (cachedCss && !cachedCss.ok) {
        const cause = cachedCss.error;
        throw airWebBootError(CODES.CSS_LOAD_FAILED, `air-web-boot: failed to load stylesheet ${source.url}: ${errorMessage(cause)}`, { url: source.url, href: source.href, cause });
      } else {
        try {
          text = await loader.fetchText(source.url);
        } catch (err) {
          if (isAirWebBootError(err)) throw err;
          throw airWebBootError(CODES.CSS_LOAD_FAILED, `air-web-boot: failed to load stylesheet ${source.url}: ${errorMessage(err)}`, { url: source.url, href: source.href, cause: err });
        }
        checkDisposed('css');
      }
      cssSources.push({ kind: 'external', index: source.index, href: source.href, url: source.url, media: source.media, length: text.length, prefetched: Boolean(cachedCss && cachedCss.ok) });
      if (text.trim() !== '') cssTexts.push(text);
    }
    for (const extra of cfg.cssTexts) {
      if (extra.trim() !== '') cssTexts.push(extra);
    }
    boot.cssSources = cssSources.map((s) => ({ ...s }));
    boot.cssTexts = cssTexts.slice();
    boot.scriptElements = collectScriptEntries(doc);

    // 10. Mode resolution
    detectedMode = detectCanvasMode(doc, backend);
    resolvedMode = cfg.mode === 'auto' ? detectedMode : cfg.mode;
    boot.detectedMode = detectedMode;
    boot.mode = resolvedMode;

    // 11. Input bridge
    const ibExtra = isObjectLike(options.inputBridge) && !Array.isArray(options.inputBridge) ? options.inputBridge : {};
    const inputBridgeOptions = {
      doc,
      platform: bootPlatform,
      getViewport: () => readLiveViewport(),
      getLayoutOf: (node) => layoutFeedback.getRect(node),
      now: () => nowMs(),
    };
    for (const key of ['clickThresholdPx', 'clickIntervalMs', 'compatMouse', 'viewportToDocument']) {
      if (ibExtra[key] !== undefined) inputBridgeOptions[key] = ibExtra[key];
      if (options[key] !== undefined) inputBridgeOptions[key] = options[key];
    }
    const inputStyleOf = typeof options.getStyleOf === 'function'
      ? options.getStyleOf
      : (typeof deps.getStyleOf === 'function'
        ? deps.getStyleOf
        : (typeof ibExtra.getStyleOf === 'function' ? ibExtra.getStyleOf : null));
    inputBridgeOptions.getStyleOf = inputStyleOf || bootStyleOf;
    const createBridgeFn = typeof deps.createInputBridge === 'function' ? deps.createInputBridge : createAirInputBridge;
    try {
      inputBridge = createBridgeFn(inputBridgeOptions);
    } catch (err) {
      throw airWebBootError(CODES.INPUT_BRIDGE_FAILED, `air-web-boot: input bridge creation failed: ${errorMessage(err)}`, { cause: err });
    }
    if (!inputBridge || typeof inputBridge.handleInput !== 'function') {
      throw airWebBootError(CODES.INPUT_BRIDGE_FAILED, 'air-web-boot: input bridge is missing handleInput()');
    }
    boot.inputBridge = inputBridge;
    if (options.connectInput !== false && typeof inputBridge.connect === 'function') {
      try {
        inputBridge.connect();
      } catch (err) {
        throw airWebBootError(CODES.INPUT_BRIDGE_FAILED, `air-web-boot: input bridge connect() failed: ${errorMessage(err)}`, { cause: err });
      }
    }

    // 12. AIR1 runtime assembly
    const createAssemblyFn = typeof deps.createAssembly === 'function' ? deps.createAssembly : createAir1RuntimeAssembly;
    const usingRealAssembly = createAssemblyFn === createAir1RuntimeAssembly;
    if (usingRealAssembly && !cfg.shaperWasmBytes && !options.shaper) {
      throw airWebBootError(CODES.SHAPER_REQUIRED, 'air-web-boot: shaperWasmBytes (audit_font_shaper.wasm) or options.shaper is required for the AIR1 runtime assembly', {});
    }
    const assemblyHtmlInfo = buildAssemblyHtml(doc, htmlText);
    boot.assemblyHtmlInfo = {
      strippedStyles: assemblyHtmlInfo.strippedStyles,
      fallback: assemblyHtmlInfo.fallback,
      length: assemblyHtmlInfo.html.length,
    };
    const userComposite = cfg.composite;
    const compositeHook = {
      composite(ctx) {
        stats.compositeCalls += 1;
        boot.lastComposite = ctx || null;
        if (userComposite) {
          if (typeof userComposite.composite === 'function') return userComposite.composite(ctx);
          if (typeof userComposite.present === 'function') return userComposite.present(ctx);
        }
        return undefined;
      },
    };
    const assemblyOptions = {
      platform: bootPlatform,
      html: assemblyHtmlInfo.html,
      cssTexts: cssTexts.slice(),
      baseUrl: baseUrlResolved,
      composite: compositeHook,
      env,
      requestFrame: QUIET_REQUEST_FRAME,
      cancelFrame: QUIET_CANCEL_FRAME,
    };
    if (cfg.viewportExplicit) {
      // Plain object viewports stay live across host resizes: air-assembly's
      // resolveViewportOption re-invokes function viewports on every read, so the runtime,
      // renderer and AIR1 layout follow boot.viewport instead of freezing the initial box.
      assemblyOptions.viewport = typeof cfg.viewportOption === 'function'
        ? cfg.viewportOption
        : () => ({ ...viewport });
    }
    if (cfg.shaperWasmBytes) assemblyOptions.shaperWasmBytes = cfg.shaperWasmBytes;
    for (const key of [
      'shaper', 'fontBytes', 'fontFaces', 'fontFamilies', 'fontFamily', 'loadFont',
      'rasterizeGlyph', 'rasterizeMissingGlyphs', 'images', 'decodeImage',
      'resourceMap', 'externalTextures', 'layoutOptions', 'resolverOptions', 'rendererOptions',
      'atlasOptions', 'metricsProvider', 'passThroughUnknownFamily', 'defaultFontSizePx',
      'defaultFontWeight', 'defaultFontStyle', 'faceIndex', 'bootPrewarmMs', 'packOptions',
      'maxTextureBytes', 'publishDiagnostics',
    ]) {
      if (options[key] !== undefined) assemblyOptions[key] = options[key];
    }
    if (typeof options.now === 'function') assemblyOptions.now = options.now;
    let created;
    try {
      created = await createAssemblyFn(assemblyOptions);
    } catch (err) {
      if (isAirWebBootError(err)) throw err;
      const code = err && err.code === 'AIR_ASSEMBLY_SHAPER_REQUIRED' ? CODES.SHAPER_REQUIRED : CODES.ASSEMBLY_FAILED;
      throw airWebBootError(code, `air-web-boot: AIR1 runtime assembly creation failed: ${errorMessage(err)}`, { cause: err, assemblyCode: err && err.code ? err.code : null });
    }
    // Track the handle before the disposed check so a dispose racing the awaited factory
    // still tears the created assembly down during cleanup.
    if (created && (typeof created === 'object' || typeof created === 'function')) {
      handle = created;
      boot.runtimeHandle = created;
    }
    checkDisposed('assembly');
    if (!created || typeof created.renderFrame !== 'function') {
      throw airWebBootError(CODES.ASSEMBLY_FAILED, 'air-web-boot: AIR1 runtime assembly handle is missing renderFrame()');
    }
    try {
      layoutFeedback.attachAssembly(handle);
    } catch (err) {
      pushError({ phase: 'layout-attach', message: errorMessage(err) });
    }
    // 12b. Mirror the live webhost document into the assembly's VirtualDocument and wire
    //      resolved pseudo states / style records back to the live nodes.
    if (handle.doc && typeof handle.doc === 'object') {
      try {
        docSync = createDocumentSync({ liveDoc: doc, assemblyDoc: handle.doc });
        boot.documentSync = docSync;
        docSync.pairAll();
        docSync.syncWholeTree();
        if (handle.styleResolver && typeof handle.styleResolver === 'object') {
          docSync.attachResolver(handle.styleResolver);
        }
      } catch (err) {
        throw airWebBootError(CODES.ASSEMBLY_FAILED, `air-web-boot: live document synchronization failed: ${errorMessage(err)}`, { cause: err });
      }
    }
    if (handle.ready && typeof handle.ready.then === 'function') {
      let readyResult;
      try {
        readyResult = await handle.ready;
      } catch (err) {
        throw airWebBootError(CODES.ASSEMBLY_FAILED, `air-web-boot: assembly ready rejected: ${errorMessage(err)}`, { cause: err });
      }
      checkDisposed('assembly-ready');
      if (readyResult && readyResult.ok === false && !readyResult.disposed) {
        const reason = readyResult.error && readyResult.error.message ? readyResult.error.message : 'font registration failed';
        throw airWebBootError(CODES.ASSEMBLY_FAILED, `air-web-boot: assembly failed to become ready: ${reason}`, { cause: readyResult.error || null });
      }
    }

    // 13. Presenter (canvas2d) and shared context exposure
    if (resolvedMode === 'canvas2d') {
      ensurePresenter();
    } else {
      try {
        boot.gl = getSharedGL();
      } catch {
        boot.gl = null;
      }
    }

    // 14. Renderer hooks (presentation inside the cleared frame for canvas2d, no-clear for webgl2)
    installRendererHooks();

    // 14b. Initial layout + resize notification for canvas pipeline modes (M558): scripts that
    //      ran before the assembly existed sized their canvases from clientWidth=0 (1x1 backing)
    //      and only re-size from a window resize event. Lay out once, then notify resize while
    //      layout boxes report the real viewport so the game canvas matches the viewport.
    if ((resolvedMode === 'canvas2d' || resolvedMode === 'webgl2-3d') && options.notifyResizeOnInit !== false) {
      const layoutRan = runInitialLayout();
      checkDisposed('initial-layout');
      const resizeNotified = notifyInitialResize();
      initialLayoutInfo = {
        mode: resolvedMode,
        layoutRan,
        resizeNotified,
      };
      boot.initialLayout = { ...initialLayoutInfo };
      checkDisposed('initial-resize');
    } else {
      initialLayoutInfo = {
        mode: resolvedMode,
        layoutRan: false,
        resizeNotified: false,
      };
      boot.initialLayout = { ...initialLayoutInfo };
    }

    // 15. Host resize feedback -> virtual window resize event + cached viewport
    if (typeof host.onResize === 'function') {
      try {
        const off = host.onResize((pushedViewport) => {
          if (disposed) return;
          const next = normalizeViewportInput(pushedViewport) || readPlatformViewport(host, viewport);
          viewport = { width: next.width, height: next.height, dpr: next.dpr };
          boot.viewport = { ...viewport };
          applyScreenCanvasSizing();
          refreshLayoutForResize();
          if (disposed) return;
          if (webhost && typeof webhost.resize === 'function') {
            try {
              webhost.resize(viewport);
            } catch (err) {
              pushError({ phase: 'resize', message: errorMessage(err) });
            }
          }
        });
        if (disposed) {
          if (typeof off === 'function') {
            try {
              off();
            } catch {
              // Best-effort unsubscribe after a synchronous dispose during subscription.
            }
          }
          checkDisposed('resize');
        }
        if (typeof off === 'function') resizeUnsubscribe = off;
      } catch (err) {
        if (isAirWebBootError(err) && err.code === CODES.DISPOSED) throw err;
        pushError({ phase: 'resize-subscribe', message: errorMessage(err) });
      }
    }

    checkDisposed('final');
    state = 'ready';
    boot.state = state;
    return boot;
  }

  function init() {
    if (disposed) {
      return Promise.reject(airWebBootError(CODES.DISPOSED, 'air-web-boot: init() called after dispose()'));
    }
    if (initPromise) return initPromise;
    state = 'initializing';
    boot.state = state;
    initPromise = (async () => {
      try {
        const result = await runInit();
        if (disposed) {
          throw airWebBootError(CODES.DISPOSED, 'air-web-boot: init aborted because the boot instance was disposed');
        }
        state = 'ready';
        boot.state = state;
        return result;
      } catch (err) {
        const wrapped = isAirWebBootError(err)
          ? err
          : airWebBootError(CODES.BOOT_FAILED, `air-web-boot: init failed: ${errorMessage(err)}`, { cause: err });
        const finalError = disposed && wrapped.code !== CODES.DISPOSED
          ? airWebBootError(CODES.DISPOSED, 'air-web-boot: init aborted because the boot instance was disposed', { cause: wrapped })
          : wrapped;
        boot.initError = finalError;
        pushError({ phase: 'init', message: finalError.message, code: finalError.code });
        const errors = cleanupResources();
        for (const e of errors) teardownErrors.push(e);
        if (teardownErrors.length > 0) boot.teardownErrors = teardownErrors.slice();
        state = disposed ? 'disposed' : 'failed';
        boot.state = state;
        throw finalError;
      }
    })();
    return initPromise;
  }

  async function start() {
    if (disposed) throw airWebBootError(CODES.DISPOSED, 'air-web-boot: start() called after dispose()');
    await init();
    if (disposed) throw airWebBootError(CODES.DISPOSED, 'air-web-boot: start() aborted after dispose()');
    if (started) return boot;
    if (!gameFrameQueue) gameFrameQueue = boot.frameQueue || createFrameQueue();
    loop = createFrameLoop(host, deps, (timestamp) => {
      if (disposed) return;
      stats.loopTicks += 1;
      if (loop) stats.loopTicks = loop.getStats().ticks;
      render(typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : nowMs());
    }, (err) => {
      if (isAirWebBootError(err) && err.code === CODES.DISPOSED) return;
      pushError({ phase: 'loop', message: errorMessage(err) });
    });
    try {
      loop.start();
    } catch (err) {
      loop = null;
      throw airWebBootError(CODES.FRAME_FAILED, `air-web-boot: failed to attach frame loop: ${errorMessage(err)}`, { cause: err });
    }
    started = true;
    boot.started = true;
    return boot;
  }

  function stop() {
    if (!started) return false;
    started = false;
    boot.started = false;
    if (loop) {
      try {
        loop.stop();
      } catch {
        // ignore
      }
    }
    return true;
  }

  function dispose() {
    if (disposed) {
      return { disposed: true, alreadyDisposed: true, errors: teardownErrors.slice(), teardownErrors: teardownErrors.slice() };
    }
    disposed = true;
    boot.disposed = true;
    started = false;
    boot.started = false;
    if (loop) {
      try {
        loop.stop();
      } catch {
        // ignore stop failures
      }
    }
    const errors = cleanupResources();
    for (const e of errors) teardownErrors.push(e);
    boot.teardownErrors = teardownErrors.slice();
    state = 'disposed';
    boot.state = state;
    return { disposed: true, alreadyDisposed: false, errors: [], teardownErrors: teardownErrors.slice() };
  }

  function safeCall(fn, fallback) {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  function audioDiagnostics() {
    if (!cfg.audioSpec) {
      return {
        enabled: false, installed: false, disposed: false,
        contextCount: 0, nodeCount: 0, bufferCount: 0, edgeCount: 0,
      };
    }
    let snap = audioFinalStats;
    if (audioShim && typeof audioShim.diagnostics === 'function') {
      try { snap = audioShim.diagnostics(); } catch { snap = audioFinalStats; }
    }
    return {
      enabled: true,
      installed: audioShim !== null && boot.audioInstalled === true,
      disposed: audioDisposed || Boolean(snap && snap.disposed === true),
      contextCount: snap && typeof snap.contextCount === 'number' ? snap.contextCount : 0,
      nodeCount: snap && typeof snap.nodeCount === 'number' ? snap.nodeCount : 0,
      bufferCount: snap && typeof snap.bufferCount === 'number' ? snap.bufferCount : 0,
      edgeCount: snap && typeof snap.edgeCount === 'number' ? snap.edgeCount : 0,
    };
  }

  function getDiagnostics() {
    const activeHandle = boot.runtimeHandle;
    const activeBackend = boot.canvasBackend;
    const activePresenter = boot.presenter;
    const activeBridge = boot.inputBridge;
    const activeLayout = boot.layout;
    const activeQueue = boot.frameQueue;
    return {
      version: AIR_WEB_BOOT_VERSION,
      state,
      started,
      disposed,
      mode: boot.mode || null,
      detectedMode,
      noClearMode: boot.noClearMode === true,
      clearColor: boot.clearColor ? boot.clearColor.slice() : null,
      ownsHost,
      baseUrl: boot.baseUrl || null,
      viewport: { ...viewport },
      html: { loaded: typeof boot.html === 'string', length: typeof boot.html === 'string' ? boot.html.length : 0 },
      css: { sources: cssSources.map((s) => ({ ...s })), textCount: cssTexts.length },
      scripts: scriptSummary ? {
        executed: scriptSummary.executed,
        failed: scriptSummary.failed,
        skipped: scriptSummary.skipped,
        stopped: scriptSummary.stopped,
        entries: (scriptSummary.entries || []).map((entry) => ({
          index: entry.index,
          kind: entry.kind,
          type: entry.type,
          scriptType: entry.scriptType,
          status: entry.status,
          src: entry.src,
        })),
      } : null,
      frames: {
        renderCalls,
        renderedFrames,
        uploadCalls: stats.uploadCalls,
        uploadedFrames: stats.uploadedFrames,
        presentCalls: stats.presentCalls,
        presentedFrames: stats.presentedFrames,
        presentSkipped: stats.presentSkipped,
        presentErrors: stats.presentErrors,
        compositeCalls: stats.compositeCalls,
        loopTicks: loop ? safeCall(() => loop.getStats().ticks, stats.loopTicks) : stats.loopTicks,
      },
      frameQueue: activeQueue ? safeCall(() => activeQueue.getStats(), null) : null,
      layout: activeLayout ? safeCall(() => activeLayout.getStats(), layoutStatsSnapshot) : layoutStatsSnapshot,
      canvas: activeBackend ? safeCall(() => activeBackend.getStats(), null) : (boot.canvasBackend ? safeCall(() => boot.canvasBackend.getStats(), null) : null),
      presenter: activePresenter && typeof activePresenter.getStats === 'function'
        ? safeCall(() => activePresenter.getStats(), null)
        : (boot.presenter && typeof boot.presenter.getStats === 'function' ? safeCall(() => boot.presenter.getStats(), null) : null),
      audio: audioDiagnostics(),
      input: activeBridge && typeof activeBridge.getState === 'function'
        ? safeCall(() => {
          const stateSnap = activeBridge.getState();
          return { connected: stateSnap.connected, disposed: stateSnap.disposed, stats: stateSnap.stats };
        }, null)
        : (boot.inputBridge && typeof boot.inputBridge.getState === 'function'
          ? safeCall(() => {
            const stateSnap = boot.inputBridge.getState();
            return { connected: stateSnap.connected, disposed: stateSnap.disposed, stats: stateSnap.stats };
          }, null)
          : null),
      assembly: activeHandle ? {
        version: activeHandle.version !== undefined ? activeHandle.version : null,
        fontState: activeHandle.fontState !== undefined ? activeHandle.fontState : null,
        stats: typeof activeHandle.getStats === 'function' ? safeCall(() => activeHandle.getStats(), null) : null,
        diagnostics: typeof activeHandle.diagnostics === 'function' ? safeCall(() => activeHandle.diagnostics(), null) : null,
      } : (boot.runtimeHandle ? {
        version: boot.runtimeHandle.version !== undefined ? boot.runtimeHandle.version : null,
        fontState: boot.runtimeHandle.fontState !== undefined ? boot.runtimeHandle.fontState : null,
        stats: typeof boot.runtimeHandle.getStats === 'function' ? safeCall(() => boot.runtimeHandle.getStats(), null) : null,
        diagnostics: typeof boot.runtimeHandle.diagnostics === 'function' ? safeCall(() => boot.runtimeHandle.diagnostics(), null) : null,
      } : null),
      errors: boot.errors.slice(),
      teardownErrors: teardownErrors.slice(),
      documentSync: boot.documentSync && typeof boot.documentSync.getStats === 'function'
        ? safeCall(() => boot.documentSync.getStats(), null)
        : null,
      screenCanvas: boot.screenCanvasSize ? { ...boot.screenCanvasSize } : null,
      modeSwitches: stats.modeSwitches,
      initialLayout: initialLayoutInfo ? { ...initialLayoutInfo } : null,
      glSourceUnwrap: glSourceUnwrap ? {
        installed: glSourceUnwrap.installed === true,
        methods: Array.isArray(glSourceUnwrap.methods) ? glSourceUnwrap.methods.slice() : [],
        stats: glSourceUnwrap.stats ? { ...glSourceUnwrap.stats } : null,
      } : null,
      lastFrame: boot.lastFrame ? { ...boot.lastFrame } : null,
    };
  }

  boot.init = init;
  boot.start = start;
  boot.stop = stop;
  boot.dispose = dispose;
  boot.render = render;
  boot.frame = frame;
  boot.getDiagnostics = getDiagnostics;
  boot.uploadMainCanvas = uploadMainCanvas;
  boot.presentGameCanvas = presentGameCanvas;
  boot.getMainCanvas = resolveMainCanvas;
  boot.getSharedWebGLContext = () => getSharedGL();
  boot.getViewport = () => readLiveViewport();
  boot.getErrors = () => boot.errors.slice();

  return boot;
}

export default createAirGameBoot;
