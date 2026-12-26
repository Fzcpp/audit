/**
 * AIR1 runtime assembly factory (host-agnostic, pure JS).
 *
 * Wires the merged AIR1 modules into a runnable frame loop:
 *   VirtualDocument (air-vnode `buildDocumentFromHtml`)
 *     -> CSS rule collection/parsing + StyleResolver (air-style)
 *     -> layout engine (air-layout `createLayoutEngine`)
 *     -> font engine (air-font shaper + metrics provider + glyph atlas + layout/quads)
 *     -> texture upload pipeline (air-texture `createTextureManager`) + external bindings
 *     -> WebGL2 renderer (air-render `createWebGL2Renderer`)
 *     -> air-runtime `createAirRuntime` orchestrator.
 *
 * All host access is injected through `options.platform`, which must implement the 13-method
 * `AirHostPlatform` contract (air-contracts/platform-contract.mjs):
 *   getScreenCanvas, getWebGL2Context, getViewport, now, requestFrame, cancelFrame, loadFont,
 *   rasterizeGlyph, decodeImage, fetchBytes, onInput, onResize, createDocumentShim.
 * `options.platform` may also expose `publishDiagnostics(snapshot)` (used by default when no
 * explicit `publishDiagnostics` option is given).
 *
 * Font registration (when `options.fontBytes` is provided):
 *   - the face bytes are opened in the wasm shaper synchronously for metrics, AND registered with
 *     the host glyph rasterizer through `platform.loadFont(family, fontBytes)` (async);
 *   - runtime frames are held while registration is pending, so glyphs are never rasterized from
 *     an unloaded family; `handle.ready` (alias `handle.fontReady`, `handle.loadFonts()`) resolves
 *     to `{ ok, loaded, family, error }` once registration settles:
 *       `const handle = createAir1RuntimeAssembly({...}); await handle.ready; handle.renderFrame();`
 *   - `handle.renderFrame()` returns `{ rendered: false, reason: 'font-pending', pending: true }`
 *     while registration is pending;
 *   - when `platform.loadFont` rejects, `handle.fontState === 'failed'`, `handle.fontError` carries
 *     an `AirAssemblyError(FONT_LOAD_FAILED)`, and frames fail closed with diagnostics recording the
 *     error instead of drawing substituted glyphs with the metrics of the custom face.
 *   - unknown CSS font families are measured with the registered face and rasterized under that
 *     same family so metrics and glyph shapes cannot diverge.
 *
 * Viewport / frame loop:
 *   - `platform.onResize` is subscribed (unsubscribed on `dispose()`) and the live viewport is also
 *     compared on frame entry; a change invalidates styles and marks the runtime dirty so layout and
 *     renderer size track the new viewport;
 *   - `handle.renderFrame(timestamp?)` first flushes pending document dirty batches (so imperative
 *     rendering after DOM/style/text mutations renders the new state) and then delegates to the
 *     runtime frame.
 *
 * Optional `options.composite` is passed straight to air-runtime (`{ composite(ctx) | present(ctx) }`);
 * no composite module is imported here.
 *
 * Returned handle:
 *   { doc, root, runtime, styleResolver, layoutEngine, fontEngine, shaper, atlas, renderer,
 *     textureManager, platform, env, viewport, init, ready, fontReady, loadFonts, fontState,
 *     fontError, renderFrame(timestamp?), flushDirty(), diagnostics(), getStats(), getViewport(),
 *     dispose() }
 *
 * Fail-closed: invalid options/platform, missing or invalid shaper wasm, missing WebGL2 context,
 * or renderer/texture construction failures throw an AirAssemblyError with a stable `code`.
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { buildDocumentFromHtml } from '../air-vnode/html-builder.mjs';
import { StyleResolver } from '../air-style/resolver.mjs';
import { createLayoutEngine } from '../air-layout/engine.mjs';
import { createWebGL2Renderer } from '../air-render/renderer.mjs';
import { createAirRuntime } from '../air-runtime/runtime.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError, airAssemblyError, errorMessage } from './errors.mjs';
import { createPlatformView, normalizeViewportLoose, resolveViewportOption } from './platform-view.mjs';
import { BASE_HIDE_RULES, collectStyleTexts, compileCssTextsToRules } from './css-text.mjs';
import { createAssemblyFontEngine, toBytes } from './font-engine.mjs';
import { createAssemblyTexturePipeline } from './texture-pipeline.mjs';

export const AIR1_ASSEMBLY_VERSION = 'air-assembly/1';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameViewport(a, b) {
  return Boolean(a && b)
    && a.width === b.width
    && a.height === b.height
    && a.dpr === b.dpr;
}

function normalizeHtml(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: options.html must be a string, got ${typeof value}`,
    );
  }
  return value;
}

function normalizeCssTexts(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.cssTexts must be an array of CSS strings',
    );
  }
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAir1RuntimeAssembly: options.cssTexts[${i}] must be a string`,
      );
    }
    out.push(value[i]);
  }
  return out;
}

function normalizeComposite(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value) || (typeof value.composite !== 'function' && typeof value.present !== 'function')) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.composite must be an object with composite(ctx) or present(ctx)',
    );
  }
  return value;
}

function cloneRule(rule) {
  return {
    selector: rule.selector,
    declarations: rule.declarations.map((d) => ({ prop: d.prop, value: d.value, important: d.important })),
    media: rule.media,
    order: rule.order,
  };
}

/**
 * Create the AIR1 runtime assembly.
 * @param {object} options
 * @param {string} [options.html]
 * @param {string[]} [options.cssTexts]
 * @param {string} [options.baseUrl]
 * @param {{width:number,height:number,dpr?:number}|Function} [options.viewport]
 * @param {object} options.platform AirHostPlatform implementation
 * @param {Uint8Array|ArrayBuffer} [options.shaperWasmBytes] audit_font_shaper.wasm bytes
 * @param {object} [options.shaper] prebuilt font shaper instead of wasm bytes
 * @param {Uint8Array|ArrayBuffer} [options.fontBytes] optional face bytes opened in the shaper and
 *   registered through `platform.loadFont(family, bytes)` (await `handle.ready`)
 * @param {string} [options.fontFamily] default family (default 'font')
 * @param {function} [options.loadFont] override for `platform.loadFont(family, bytes)`
 * @param {boolean} [options.rasterizeMissingGlyphs] default true
 * @param {object} [options.composite] optional composite hook object
 * @param {object} [options.resourceMap] image resource table passed to render plan
 * @param {object} [options.externalTextures] extra page -> GL handle bindings
 */
export function createAir1RuntimeAssembly(options = {}) {
  if (!isPlainObject(options)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options object is required',
    );
  }
  const platform = options.platform;
  if (platform === undefined || platform === null) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_REQUIRED,
      'createAir1RuntimeAssembly: options.platform is required (AirHostPlatform contract)',
    );
  }
  if (typeof platform !== 'object' && typeof platform !== 'function') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      'createAir1RuntimeAssembly: options.platform must be an object implementing the AirHostPlatform contract',
    );
  }
  const platformCheck = validatePlatform(platform);
  if (!platformCheck.ok) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      `createAir1RuntimeAssembly: platform missing required method(s): ${platformCheck.missing.join(', ')}`,
      { missing: platformCheck.missing },
    );
  }

  const html = normalizeHtml(options.html);
  const cssTexts = normalizeCssTexts(options.cssTexts);
  const composite = normalizeComposite(options.composite);
  const baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl : null;
  const hasFontBytes = options.fontBytes !== undefined && options.fontBytes !== null;
  const viewportPinned = options.viewport !== undefined && options.viewport !== null;

  // Validate/resolve viewport once, and route live reads through the same option when provided.
  const initialViewport = resolveViewportOption(platform, options.viewport);

  let doc = null;
  let styleResolver = null;
  let layoutEngine = null;
  let fontEngine = null;
  let texturePipeline = null;
  let renderer = null;
  let runtime = null;
  let disposed = false;
  let cssStats = null;
  let effectivePlatform = platform;
  let initResult = null;

  // Host font registration state. `pending` holds runtime frames; `failed` fails frames closed.
  let fontState = hasFontBytes ? 'pending' : 'none';
  let fontError = null;
  function assertFontReadyForFrame() {
    if (fontState === 'failed') {
      throw fontError || airAssemblyError(AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED, 'host font registration failed');
    }
    if (fontState === 'pending') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.FONT_NOT_READY,
        'createAir1RuntimeAssembly: host font registration is still pending',
      );
    }
  }

  try {
    doc = buildDocumentFromHtml(html);
    const root = doc.documentElement || doc.body || doc;

    const cssSources = collectStyleTexts(doc, cssTexts);
    const compiled = compileCssTextsToRules(cssSources);
    cssStats = {
      sourceCount: cssSources.length,
      ruleCount: compiled.stats.ruleCount,
      skippedRules: compiled.stats.skippedRules,
      skippedSelectors: compiled.stats.skippedSelectors,
      parseErrors: compiled.stats.parseErrors,
    };

    styleResolver = new StyleResolver({
      defaultFontSize: isPlainObject(options.resolverOptions) && Number(options.resolverOptions.defaultFontSize) > 0
        ? Number(options.resolverOptions.defaultFontSize)
        : 16,
    });
    const resolverRules = [
      ...BASE_HIDE_RULES.map(cloneRule),
      ...compiled.rules,
    ];
    try {
      styleResolver.setRules(resolverRules);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
        `createAir1RuntimeAssembly: style rules rejected by resolver: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    layoutEngine = createLayoutEngine(isPlainObject(options.layoutOptions) ? options.layoutOptions : {});

    fontEngine = createAssemblyFontEngine({
      shaperWasmBytes: options.shaperWasmBytes,
      shaper: options.shaper,
      fontBytes: options.fontBytes,
      fontFamily: options.fontFamily,
      defaultFontSizePx: options.defaultFontSizePx,
      defaultFontWeight: options.defaultFontWeight,
      defaultFontStyle: options.defaultFontStyle,
      faceIndex: options.faceIndex,
      metricsProvider: options.metricsProvider,
      atlasOptions: options.atlasOptions,
      atlas: options.atlas,
      passThroughUnknownFamily: options.passThroughUnknownFamily === true,
      fontGate: assertFontReadyForFrame,
    });
    const fontBytesView = hasFontBytes ? toBytes(options.fontBytes) : null;

    const platformOverrides = {};
    if (options.viewport !== undefined) {
      platformOverrides.getViewport = () => resolveViewportOption(platform, options.viewport);
    }
    if (options.rasterizeMissingGlyphs === false) {
      platformOverrides.rasterizeGlyph = () => null;
    }
    if (typeof options.loadFont === 'function') {
      platformOverrides.loadFont = (family, bytes) => options.loadFont(family, bytes);
    }
    if (typeof options.rasterizeGlyph === 'function') {
      platformOverrides.rasterizeGlyph = (codePoint, font) => options.rasterizeGlyph(
        codePoint,
        fontEngine.faceOpened ? fontEngine.resolveRasterFont(font) : font,
      );
    } else if (fontEngine.faceOpened && options.rasterizeMissingGlyphs !== false) {
      platformOverrides.rasterizeGlyph = (codePoint, font) => platform.rasterizeGlyph(
        codePoint,
        fontEngine.resolveRasterFont(font),
      );
    }
    if (typeof options.fetchBytes === 'function') {
      platformOverrides.fetchBytes = (url) => options.fetchBytes(url);
    }
    effectivePlatform = createPlatformView(platform, platformOverrides);

    let gl;
    try {
      gl = effectivePlatform.getWebGL2Context();
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
        `createAir1RuntimeAssembly: WebGL2 context unavailable: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
        'createAir1RuntimeAssembly: getWebGL2Context() returned no context (WebGL2 required: no fallback)',
      );
    }

    texturePipeline = createAssemblyTexturePipeline({
      gl,
      atlas: fontEngine.atlas,
      maxTextureBytes: options.maxTextureBytes,
      externalTextures: options.externalTextures,
    });

    try {
      renderer = createWebGL2Renderer({
        gl,
        width: initialViewport.width,
        height: initialViewport.height,
        dpr: initialViewport.dpr,
        ...(isPlainObject(options.rendererOptions) ? options.rendererOptions : {}),
      });
    } catch (err) {
      if (err instanceof AirAssemblyError) throw err;
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RENDERER_FAILED,
        `createAir1RuntimeAssembly: WebGL2 renderer construction failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    let publishDiagnostics;
    if (typeof options.publishDiagnostics === 'function') {
      publishDiagnostics = options.publishDiagnostics;
    } else if (typeof effectivePlatform.publishDiagnostics === 'function') {
      publishDiagnostics = (snapshot) => effectivePlatform.publishDiagnostics(snapshot);
    }

    // Font registration gate: while the host font is pending, runtime frame requests are held so
    // no frame can rasterize glyphs from an unloaded family. Once registration settles the held
    // requests are released onto the host frame loop.
    const baseRequestFrame = typeof options.requestFrame === 'function'
      ? options.requestFrame
      : (cb) => effectivePlatform.requestFrame(cb);
    const baseCancelFrame = typeof options.cancelFrame === 'function'
      ? options.cancelFrame
      : (handle) => effectivePlatform.cancelFrame(handle);
    let frameGateHeld = fontState === 'pending';
    let gateSeq = 1;
    const heldFrames = new Map();
    const releasedFrames = new Map();

    function gateRequestFrame(cb) {
      if (frameGateHeld) {
        const id = `air-font-hold-${gateSeq}`;
        gateSeq += 1;
        heldFrames.set(id, cb);
        return id;
      }
      return baseRequestFrame(cb);
    }

    function gateCancelFrame(id) {
      if (heldFrames.delete(id)) return;
      if (releasedFrames.has(id)) {
        const real = releasedFrames.get(id);
        releasedFrames.delete(id);
        try {
          baseCancelFrame(real);
        } catch (_cancelError) {
          // Best-effort cancel; the host may already have fired the callback.
        }
        return;
      }
      return baseCancelFrame(id);
    }

    function releaseFrameGate() {
      if (!frameGateHeld) return;
      frameGateHeld = false;
      const pendingFrames = Array.from(heldFrames.entries());
      heldFrames.clear();
      for (const [id, cb] of pendingFrames) {
        let fired = false;
        try {
          const real = baseRequestFrame((ts) => {
            fired = true;
            releasedFrames.delete(id);
            cb(ts);
          });
          if (!fired) releasedFrames.set(id, real);
        } catch (_requestError) {
          // Host frame request failed; imperative handle.renderFrame still works.
        }
      }
    }

    // Runtime-facing layout engine wrapper: fails frames closed when host font registration failed.
    const runtimeLayoutEngine = Object.create(layoutEngine);
    runtimeLayoutEngine.layoutTree = (rootNode, ctx) => {
      assertFontReadyForFrame();
      return layoutEngine.layoutTree(rootNode, ctx);
    };

    const deps = {
      styleResolver,
      layoutEngine: runtimeLayoutEngine,
      fontEngine,
      renderer,
      textureManager: texturePipeline,
      platform: effectivePlatform,
      viewport: initialViewport,
      bootPrewarmMs: options.bootPrewarmMs,
      packOptions: options.packOptions,
      metricsProvider: fontEngine.metricsProvider,
    };
    if (publishDiagnostics) deps.publishDiagnostics = publishDiagnostics;
    if (composite) deps.composite = composite;
    if (options.resourceMap !== undefined) deps.resourceMap = options.resourceMap;
    if (typeof options.now === 'function') deps.now = options.now;
    if (hasFontBytes) {
      deps.requestFrame = gateRequestFrame;
      deps.cancelFrame = gateCancelFrame;
    } else {
      if (typeof options.requestFrame === 'function') deps.requestFrame = options.requestFrame;
      if (typeof options.cancelFrame === 'function') deps.cancelFrame = options.cancelFrame;
    }
    if (isPlainObject(options.scheduler)) deps.scheduler = options.scheduler;

    try {
      runtime = createAirRuntime(deps);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
        `createAir1RuntimeAssembly: air runtime construction failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    if (typeof doc.setPlatform === 'function') doc.setPlatform(effectivePlatform);
    try {
      initResult = runtime.init({ root, doc });
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
        `createAir1RuntimeAssembly: air runtime init failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    const viewportNow = () => {
      try {
        return resolveViewportOption(platform, options.viewport);
      } catch (_viewportError) {
        return { ...initialViewport };
      }
    };

    let lastKnownViewport = { ...initialViewport };
    function applyViewportChange(pushed) {
      if (disposed) return false;
      let next;
      try {
        next = viewportNow();
      } catch (_viewportError) {
        return false;
      }
      if (!viewportPinned && pushed && typeof pushed === 'object') {
        const candidate = normalizeViewportLoose(pushed, next);
        if (!sameViewport(candidate, next) && sameViewport(next, lastKnownViewport)) next = candidate;
      }
      if (sameViewport(next, lastKnownViewport)) return false;
      lastKnownViewport = next;
      try {
        styleResolver.invalidateAll();
      } catch (_invalidateError) {
        // Best-effort style invalidation; layout dirty below still re-runs layout.
      }
      try {
        runtime.handleDirty([{ node: root, mask: null }]);
      } catch (_dirtyError) {
        // Best-effort dirty marking; the viewport comparison repeats on frame entry.
      }
      return true;
    }

    let unsubscribeResize = null;
    if (typeof effectivePlatform.onResize === 'function') {
      try {
        const off = effectivePlatform.onResize((pushedViewport) => {
          if (disposed) return;
          applyViewportChange(pushedViewport);
        });
        if (typeof off === 'function') unsubscribeResize = off;
      } catch (_resizeSubscribeError) {
        unsubscribeResize = null;
      }
    }

    let readyPromise;
    if (hasFontBytes && fontBytesView) {
      const familyToLoad = fontEngine.family;
      readyPromise = (async () => {
        try {
          const loaded = await effectivePlatform.loadFont(familyToLoad, fontBytesView);
          if (disposed) {
            return { ok: false, loaded: false, family: familyToLoad, error: null, disposed: true };
          }
          fontState = 'loaded';
          releaseFrameGate();
          try {
            styleResolver.invalidateAll();
          } catch (_invalidateError) {
            // Best-effort style invalidation.
          }
          try {
            runtime.handleDirty([{ node: root, mask: null }]);
          } catch (_dirtyError) {
            // Runtime is already dirty from init (no frame rendered while pending).
          }
          return {
            ok: true,
            loaded: true,
            family: familyToLoad,
            face: loaded && typeof loaded === 'object' && loaded.family !== undefined ? loaded.family : familyToLoad,
            error: null,
          };
        } catch (err) {
          if (disposed) {
            return { ok: false, loaded: false, family: familyToLoad, error: null, disposed: true };
          }
          fontState = 'failed';
          fontError = airAssemblyError(
            AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED,
            `createAir1RuntimeAssembly: platform.loadFont("${familyToLoad}") failed: ${errorMessage(err)}`,
            { cause: err },
          );
          releaseFrameGate();
          return { ok: false, loaded: false, family: familyToLoad, error: fontError };
        }
      })();
    } else {
      readyPromise = Promise.resolve({ ok: true, loaded: false, family: fontEngine.family, error: null });
    }

    function renderFrame(timestamp) {
      if (disposed) return { rendered: false, reason: 'disposed' };
      if (typeof doc.flushDirtyBatch === 'function' && doc.dirtyPendingCount > 0) {
        doc.flushDirtyBatch();
      }
      applyViewportChange(null);
      if (fontState === 'pending') {
        return { rendered: false, reason: 'font-pending', pending: true };
      }
      return runtime.renderFrame(timestamp);
    }

    function flushDirty() {
      if (disposed) return [];
      return typeof doc.flushDirtyBatch === 'function' ? doc.flushDirtyBatch() : [];
    }

    function diagnostics() {
      return runtime.getDiagnostics();
    }

    function getStats() {
      const runtimeStats = typeof runtime.getStats === 'function' ? runtime.getStats() : {};
      let rendererStats = null;
      try {
        rendererStats = typeof renderer.getStats === 'function' ? { ...renderer.getStats() } : null;
      } catch (_rendererStatsError) {
        rendererStats = null;
      }
      const fontStats = fontEngine.getStats();
      return {
        ...runtimeStats,
        assembler: AIR1_ASSEMBLY_VERSION,
        disposed,
        viewport: viewportNow(),
        css: cssStats ? { ...cssStats } : null,
        font: {
          ...fontStats,
          state: fontState,
          loadError: fontError ? { code: fontError.code, message: fontError.message } : null,
        },
        textures: texturePipeline.getStats(),
        renderer: rendererStats,
      };
    }

    function dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      if (typeof unsubscribeResize === 'function') {
        try {
          unsubscribeResize();
        } catch (_unsubscribeError) {
          // Best-effort teardown.
        }
        unsubscribeResize = null;
      }
      try {
        if (runtime && typeof runtime.stop === 'function') runtime.stop();
      } catch (_stopError) {
        // Best-effort teardown.
      }
      heldFrames.clear();
      for (const real of Array.from(releasedFrames.values())) {
        try {
          baseCancelFrame(real);
        } catch (_cancelError) {
          // Best-effort teardown.
        }
      }
      releasedFrames.clear();
      try {
        if (doc && typeof doc.setPlatform === 'function') doc.setPlatform(null);
      } catch (_platformError) {
        // Best-effort teardown.
      }
      try {
        if (renderer && typeof renderer.dispose === 'function') renderer.dispose();
      } catch (_rendererError) {
        // Best-effort teardown.
      }
      try {
        if (texturePipeline && typeof texturePipeline.dispose === 'function') texturePipeline.dispose();
      } catch (_textureError) {
        // Best-effort teardown.
      }
      try {
        if (fontEngine && typeof fontEngine.dispose === 'function') fontEngine.dispose();
      } catch (_fontError) {
        // Best-effort teardown.
      }
      return { disposed: true, alreadyDisposed: false };
    }

    const handle = {
      version: AIR1_ASSEMBLY_VERSION,
      doc,
      root,
      runtime,
      styleResolver,
      layoutEngine,
      fontEngine,
      shaper: fontEngine.shaper,
      atlas: fontEngine.atlas,
      renderer,
      textureManager: texturePipeline,
      platform: effectivePlatform,
      env: options.env !== undefined ? options.env : null,
      baseUrl,
      viewport: { ...initialViewport },
      init: initResult,
      ready: readyPromise,
      fontReady: readyPromise,
      loadFonts: () => readyPromise,
      get fontState() {
        return fontState;
      },
      get fontError() {
        return fontError;
      },
      renderFrame,
      flushDirty,
      diagnostics,
      getStats,
      getViewport: viewportNow,
      dispose,
    };
    return handle;
  } catch (err) {
    try {
      if (runtime && typeof runtime.stop === 'function') runtime.stop();
    } catch (_stopError) {
      // Best-effort rollback.
    }
    try {
      if (renderer && typeof renderer.dispose === 'function') renderer.dispose();
    } catch (_rendererError) {
      // Best-effort rollback.
    }
    try {
      if (texturePipeline && typeof texturePipeline.dispose === 'function') texturePipeline.dispose();
    } catch (_textureError) {
      // Best-effort rollback.
    }
    try {
      if (fontEngine && typeof fontEngine.dispose === 'function') fontEngine.dispose();
    } catch (_fontError) {
      // Best-effort rollback.
    }
    if (err instanceof AirAssemblyError) throw err;
    if (err && err.name === 'AirAssemblyError' && typeof err.code === 'string') throw err;
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
      `createAir1RuntimeAssembly: unexpected failure: ${errorMessage(err)}`,
      { cause: err },
    );
  }
}

export default createAir1RuntimeAssembly;
