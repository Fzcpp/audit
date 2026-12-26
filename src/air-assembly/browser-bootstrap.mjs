/**
 * Browser bootstrap helper for the AIR1 runtime assembly.
 *
 * Wraps the merged air-platform browser host shell (`createBrowserHost(env)`) so callers get a
 * ready-to-run assembly handle without this module ever touching ambient host globals: the host
 * environment (`env`) and/or a prebuilt host are injected.
 *
 * When `fontBytes` is supplied the face is opened in the shaper for metrics and registered with the
 * browser host through `platform.loadFont(family, bytes)` (which creates a `FontFace` and adds it to
 * `env.realDocument.fonts`). Registration is async: `browserBootstrapAir1` returns the handle
 * synchronously, so await `handle.ready` before driving frames when text is involved:
 *
 * @example
 * const handle = browserBootstrapAir1({
 *   env: injectedEnv,                                     // or host: prebuiltBrowserHost
 *   html: '<div style="width:120px;height:40px;background:#f00"></div>',
 *   cssTexts: ['.card { width: 200px; height: 80px; background: #08f; }'],
 *   viewport: { width: 1000, height: 900, dpr: 2 },      // optional: pins platform.getViewport()
 *   shaperWasmBytes,                                      // Uint8Array of audit_font_shaper.wasm
 *   fontBytes, fontFamily: 'TestSans',                    // optional: face opened + loaded via host loadFont
 *   fetchBytes: async (url) => injectedBytes(url),        // optional: replaces host fetchBytes
 *   composite: undefined,                                 // optional composite hook object
 * });
 * await handle.ready;                                     // font registered (or handle.fontError set)
 * // The browser host frame callback drives rendering; diagnostics are published through the
 * // host's publishDiagnostics hook (read back with host.readDiagnostics()).
 *
 * If `platform.loadFont` rejects, `handle.fontState === 'failed'`, `handle.fontError` carries the
 * structured AirAssemblyError(FONT_LOAD_FAILED), and frames fail closed instead of rasterizing
 * glyphs from an unloaded family.
 *
 * `browserBootstrapAir1` accepts every `createAir1RuntimeAssembly` option plus:
 *   - `env`: injected host environment object handed to createBrowserHost(env)
 *   - `host`: prebuilt host platform (bypasses createBrowserHost)
 *   - `fetchBytes`: injected loader replacing host.fetchBytes
 *   - `rasterizeGlyph`, `loadFont`: injected overrides for the host hooks
 *
 * Missing env/host throws AirAssemblyError(BROWSER_ENV_REQUIRED); a host missing contract methods
 * throws AirAssemblyError(PLATFORM_INVALID).
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { createBrowserHost } from '../air-platform/browser-host.mjs';
import { createAir1RuntimeAssembly } from './assembly.mjs';
import { createPlatformView, resolveViewportOption } from './platform-view.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';

/**
 * @param {object} options
 * @returns {object} assembly handle (see createAir1RuntimeAssembly) with extra `host` field
 */
export function browserBootstrapAir1(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'browserBootstrapAir1: options object is required',
    );
  }
  const env = options.env !== undefined && options.env !== null ? options.env : null;
  let host = options.host !== undefined && options.host !== null ? options.host : null;
  if (!host) {
    if (!env || typeof env !== 'object') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.BROWSER_ENV_REQUIRED,
        'browserBootstrapAir1: options.env (injected host environment) or options.host (prebuilt browser host) is required',
      );
    }
    try {
      host = createBrowserHost(env);
    } catch (err) {
      if (err && err.name === 'AirAssemblyError') throw err;
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.BROWSER_HOST_FAILED,
        `browserBootstrapAir1: browser host shell creation failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
  const hostCheck = validatePlatform(host);
  if (!hostCheck.ok) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      `browserBootstrapAir1: host platform missing required method(s): ${hostCheck.missing.join(', ')}`,
      { missing: hostCheck.missing },
    );
  }
  if (options.viewport !== undefined) {
    // Validate eagerly so invalid viewport options fail before allocating any resources.
    resolveViewportOption(host, options.viewport);
  }
  const overrides = {};
  if (typeof options.fetchBytes === 'function') {
    overrides.fetchBytes = (url) => options.fetchBytes(url);
  }
  if (typeof options.rasterizeGlyph === 'function') {
    overrides.rasterizeGlyph = (codePoint, font) => options.rasterizeGlyph(codePoint, font);
  }
  if (typeof options.loadFont === 'function') {
    overrides.loadFont = (family, bytes) => options.loadFont(family, bytes);
  }
  const platform = createPlatformView(host, overrides);
  const assembly = createAir1RuntimeAssembly({
    ...options,
    env,
    platform,
    viewport: options.viewport,
  });
  assembly.host = host;
  return assembly;
}

export default browserBootstrapAir1;
