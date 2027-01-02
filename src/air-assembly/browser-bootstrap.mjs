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
 *   unifiedCore,                                          // unified core binding (layout/style/font/render)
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
 * throws AirAssemblyError(PLATFORM_INVALID). A supplied-but-invalid env (non-object, hostile
 * getter, revoked proxy) throws AirAssemblyError(INVALID_OPTIONS) with the original failure kept
 * as `cause`; so does any hostile options read, including getters nested inside option values
 * (e.g. a throwing `cssTexts` element), which fail closed at the bootstrap boundary instead of
 * escaping as a bare engine error.
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { createBrowserHost } from '../air-platform/browser-host.mjs';
import { createAir1RuntimeAssembly } from './assembly.mjs';
import { createPlatformView, resolveViewportOption } from './platform-view.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError, airAssemblyError, errorMessage } from './errors.mjs';

function isUsableEnv(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  // Probe the env once so a revoked proxy (every trap throws) fails closed
  // at this boundary as INVALID_OPTIONS instead of surfacing later as an
  // unrelated host-context failure deep inside assembly construction.
  try {
    Array.isArray(value);
    return true;
  } catch (err) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'browserBootstrapAir1: options.env must be an injected host environment object',
      { cause: err },
    );
  }
}

function optionsObjectError(cause) {
  return airAssemblyError(
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    'browserBootstrapAir1: options object is required',
    cause === undefined ? undefined : { cause },
  );
}

/**
 * @param {object} options
 * @returns {object} assembly handle (see createAir1RuntimeAssembly) with extra `host` field
 */
export function browserBootstrapAir1(options = {}) {
  let optionsIsArray = false;
  try {
    optionsIsArray = Array.isArray(options);
  } catch (err) {
    throw optionsObjectError(err);
  }
  if (!options || typeof options !== 'object' || optionsIsArray) {
    throw optionsObjectError();
  }
  // Snapshot every field this wrapper owns exactly once, before any of them is
  // consumed: a hostile getter must fail closed as a structured
  // INVALID_OPTIONS at this boundary, with the original failure preserved as
  // `cause`, instead of escaping as a bare engine error part-way through
  // bootstrap. The remaining options are forwarded through one rest spread
  // over a wrapper-owned shallow copy, so each caller-visible field is read
  // exactly once and never re-read from the caller's object.
  let restOptions;
  let ownedEnv;
  let ownedHost;
  let ownedViewport;
  let ownedFetchBytes;
  let ownedRasterizeGlyph;
  let ownedLoadFont;
  try {
    ownedEnv = options.env;
    ownedHost = options.host;
    ownedViewport = options.viewport;
    ownedFetchBytes = options.fetchBytes;
    ownedRasterizeGlyph = options.rasterizeGlyph;
    ownedLoadFont = options.loadFont;
    restOptions = {};
    for (const key of Reflect.ownKeys(options)) {
      if (
        key === 'env' || key === 'host' || key === 'viewport' ||
        key === 'fetchBytes' || key === 'rasterizeGlyph' || key === 'loadFont'
      ) {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(options, key);
      if (!descriptor || !descriptor.enumerable) continue;
      Object.defineProperty(restOptions, key, {
        value: options[key],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  } catch (err) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `browserBootstrapAir1: options could not be read: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  const envSupplied = ownedEnv !== undefined && ownedEnv !== null;
  const env = envSupplied ? ownedEnv : null;
  if (envSupplied && !isUsableEnv(env)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'browserBootstrapAir1: options.env must be an injected host environment object',
      { cause: new TypeError(`options.env must be an object or function, got ${typeof env}`) },
    );
  }
  const hostSupplied = ownedHost !== undefined && ownedHost !== null;
  let host = hostSupplied ? ownedHost : null;
  let assemblyOptions;
  try {
    if (!hostSupplied) {
      if (!envSupplied) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.BROWSER_ENV_REQUIRED,
          'browserBootstrapAir1: options.env (injected host environment) or options.host (prebuilt browser host) is required',
        );
      }
      try {
        host = createBrowserHost(env);
      } catch (err) {
        if (err instanceof AirAssemblyError) throw err;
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
    if (ownedViewport !== undefined) {
      // Validate eagerly so invalid viewport options fail before allocating any resources.
      resolveViewportOption(host, ownedViewport);
    }
    const overrides = {};
    if (typeof ownedFetchBytes === 'function') {
      overrides.fetchBytes = (url) => ownedFetchBytes(url);
    }
    if (typeof ownedRasterizeGlyph === 'function') {
      overrides.rasterizeGlyph = (codePoint, font) => ownedRasterizeGlyph(codePoint, font);
    }
    if (typeof ownedLoadFont === 'function') {
      overrides.loadFont = (family, bytes) => ownedLoadFont(family, bytes);
    }
    const platform = createPlatformView(host, overrides);
    assemblyOptions = {
      ...restOptions,
      env,
      platform,
      viewport: ownedViewport,
      fetchBytes: ownedFetchBytes,
      rasterizeGlyph: ownedRasterizeGlyph,
      loadFont: ownedLoadFont,
    };
  } catch (err) {
    if (err instanceof AirAssemblyError) throw err;
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `browserBootstrapAir1: options could not be read: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  let assembly;
  try {
    assembly = createAir1RuntimeAssembly(assemblyOptions);
  } catch (err) {
    if (err instanceof AirAssemblyError) throw err;
    if (err && err.name === 'AirAssemblyError' && typeof err.code === 'string' && typeof err.errorCode === 'string') throw err;
    if (err && err.name === 'AirAssemblyError' && typeof err.code === 'string') {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `browserBootstrapAir1: options could not be read: ${errorMessage(err)}`, { cause: err });
    }
    // Any other engine failure escaping createAir1RuntimeAssembly at this
    // boundary is an unreadable option value the assembly reads directly
    // (e.g. a throwing cssTexts element): the assembly owns no catch-all for
    // raw getter errors, so the bootstrap fails it closed as a structured
    // options error with the original failure preserved as `cause`.
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `browserBootstrapAir1: options could not be read: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  assembly.host = host;
  return assembly;
}

export default browserBootstrapAir1;
