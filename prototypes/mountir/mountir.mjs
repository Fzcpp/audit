// Page-level explicit mountIR API for M35 prototype (pure ESM in browser).
// Exposes:
//   window.mountIR(templateSpecOrAir1, instancesData, options?) -> MountResult
//   window.updateSlot(handleOrKey, slotName, value) -> update result
// plus window.__mountIR harness helpers for cold-mount / L1 burst / scroll / box checks.

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  normalizeBundle,
  isAir1Source,
} from './template-compiler.mjs';
import { normalizeAir1Bundle, decodeAir1WithM27 } from './air1-loader-adapter.mjs';
import { compareLogicalBoxes as compareBoxesOracle } from './expected-boxes.mjs';
import { MountDrawPlan } from './draw-plan.mjs';
import { createMountRenderer, byteLengthOf as glDataByteLength } from './renderer.mjs';
import { V_STRIDE } from './batch/instance-layout.mjs';
import {
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_FACE_IDENTITY,
  ATLAS_GLYPH_COUNT,
  bakeGlyphsIntoAtlas,
  buildGlyphAtlas,
  collectTextFontSizes,
  collectTextGlyphCodePoints,
  collectUsedGlyphCodePoints,
  createFallbackGlyphMetrics,
  emptyGlyphAtlasBuildSegments,
  glyphCellOrigin,
  glyphSlotIndex,
  inspectAtlasFaceAdvanceSource,
  resolveNativeGlyphPlan,
  WEBGL2_MIN_MAX_TEXTURE_SIZE,
} from './text-atlas.mjs';
import { computeExpectedVecBoxes, compareLogicalBoxes } from './expected-boxes.mjs';
import { OwnRustKernelMountController, emptyControllerMountSegments, estimateControllerPerfNowOverheadMs } from './own-kernel-session.mjs';
import { estimatePerfNowOverheadMsPerCall } from './own-kernel-bridge.mjs';
import {
  ENGINE_BOOT_PREWARM_ALLOWED_IDS,
  createBootPrewarmRecord,
  STYLE_TEXT_ENCODE_PROBE_OWN_KERNEL,
  STYLE_TEXT_ENCODE_PROBE_PROTOTYPE_NA,
  MODULE_LOAD_START_SOURCE_INLINE,
  MODULE_LOAD_START_SOURCE_FALLBACK,
  MODULE_LOAD_START_SOURCE_NOT_MEASURED,
} from '../../tools/mountir/boot-prewarm-manifest.mjs';
import {
  PROTOTYPE_VIEWPORT,
  DECK_VIEWPORT,
  DECK_SCROLL_TRAVEL_PX,
  createDeckBundle,
  createHudBundle,
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from './presets.mjs';

const PRESETS = Object.freeze({
  deck: createDeckBundle,
  hud: createHudBundle,
  full: createFullSceneBundle,
});

function round6(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v;
}

// M252 engine-level boot prewarm boundary:
// - Allowed at boot: wasm compile/instantiate, FontShaper/font open, WebGL2 context + shader
//   program compile/link + static GL pipeline resources, module load, core engine init.
// - Forbidden at boot (fail-closed): target template compile, mountTree/audit_step for measured
//   templates, style/text encode of target templates, MountDrawPlan/pool for target instances,
//   glyph atlas rasterization, and any target data upload into GL buffers/textures.
export const ENGINE_INSTANCE_BUFFER_CAPACITY = 16384;
export const ENGINE_PLACEHOLDER_BUNDLE_ID = 'mountir-engine-placeholder-no-target-templates';

export function createEnginePlaceholderBundle() {
  return {
    format: 'mountir-bundle/1',
    bundleId: ENGINE_PLACEHOLDER_BUNDLE_ID,
    order: [],
    templates: {},
    paramRows: { rows: [] },
  };
}

// Inert engine-only stand-in handed to createMountRenderer at boot so the WebGL pipeline can be
// built without compiling the measured target bundle, registering target templates or allocating
// the 16384x52 target instance pool (pool.slotF32 stays null until the timed mountIR call). The
// placeholder carries no pool capacity: the GPU instance buffer is allocated inside mountIR.
export function createEnginePlaceholderDrawPlan() {
  return {
    enginePlaceholder: true,
    targetBundleCompiled: false,
    bundleId: ENGINE_PLACEHOLDER_BUNDLE_ID,
    components: [],
    handlesByKey: new Map(),
    drawSegments: [],
    pool: { capacity: 0, slotCount: 0, slotF32: null },
    flushUploads() { return []; },
    getDrawSegments() { return []; },
  };
}

function captureRendererGlyphTexture(gl) {
  if (!gl) return null;
  try {
    gl.activeTexture(gl.TEXTURE1);
    const tex = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.activeTexture(gl.TEXTURE0);
    return tex || null;
  } catch {
    return null;
  }
}

function uploadGlyphAtlasToRenderer(renderer, glyphTexture, glyphCanvas) {
  const gl = renderer && renderer.gl;
  if (!gl || !glyphTexture || !glyphCanvas) return false;
  try {
    const prevActive = gl.getParameter(gl.ACTIVE_TEXTURE);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, glyphTexture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, glyphCanvas);
    // M318-R1: the atlas height is dynamic (base 512x432 .. 512x2160), so the
    // shader's u_atlasRect must be derived from the uploaded canvas, not a constant.
    if (typeof renderer.setGlyphAtlasRect === 'function') {
      renderer.setGlyphAtlasRect(glyphCanvas.width, glyphCanvas.height);
    }
    gl.activeTexture(prevActive);
    return true;
  } catch {
    return false;
  }
}

// M279: the lazy-bake sub-upload scratch canvas is created once per page API and reused
// across bakes (only the per-cell clearRect/drawable transfer runs per bake). Creating a
// fresh canvas + 2D context per lazy bake paid canvas allocation for no pixel benefit.
let glyphCellScratch = null;

function uploadGlyphCellsToRenderer(renderer, glyphTexture, glyphCanvas, slotIndices) {
  const gl = renderer && renderer.gl;
  if (!gl || !glyphTexture || !glyphCanvas || !Array.isArray(slotIndices) || slotIndices.length === 0) return false;
  if (typeof document === 'undefined') return false;
  let prevActive;
  try {
    // texSubImage2D has no source-rectangle overload for canvas sources, so each baked cell is
    // copied into a scratch canvas and sub-uploaded at its atlas cell offset.
    if (!glyphCellScratch) {
      const scratch = document.createElement('canvas');
      scratch.width = ATLAS_CELL_W;
      scratch.height = ATLAS_CELL_H;
      const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
      if (!scratchCtx || typeof scratchCtx.drawImage !== 'function') return false;
      glyphCellScratch = { canvas: scratch, ctx: scratchCtx };
    }
    const sctx = glyphCellScratch.ctx;
    prevActive = gl.getParameter(gl.ACTIVE_TEXTURE);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, glyphTexture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    for (const slotIndex of slotIndices) {
      const origin = glyphCellOrigin(slotIndex);
      sctx.clearRect(0, 0, ATLAS_CELL_W, ATLAS_CELL_H);
      sctx.drawImage(glyphCanvas, origin.x, origin.y, ATLAS_CELL_W, ATLAS_CELL_H, 0, 0, ATLAS_CELL_W, ATLAS_CELL_H);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, origin.x, origin.y, gl.RGBA, gl.UNSIGNED_BYTE, glyphCellScratch.canvas);
    }
    return true;
  } catch {
    return false;
  } finally {
    // Restore the caller's active texture unit on success AND failure alike; a sub-upload
    // that died mid-loop must not strand the GL state on TEXTURE1.
    if (prevActive !== undefined) {
      try { gl.activeTexture(prevActive); } catch { /* GL already unusable; nothing left to restore into */ }
    }
  }
}

function summarizeStats(values) {
  const arr = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (arr.length === 0) return { n: 0, mean: null, p50: null, p95: null, p99: null, min: null, max: null };
  const pct = (p) => arr[Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1))];
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  return { n: arr.length, mean: round6(mean), p50: round6(pct(50)), p95: round6(pct(95)), p99: round6(pct(99)), min: round6(arr[0]), max: round6(arr[arr.length - 1]) };
}

export function installMeasureTextCounter() {
  if (typeof CanvasRenderingContext2D === 'undefined') {
    return { count: 0, totalCount: 0, supported: false, snapshot: () => 0 };
  }
  if (window.__mountIRMeasureTextProbe) return window.__mountIRMeasureTextProbe;
  const proto = CanvasRenderingContext2D.prototype;
  const original = proto.measureText;
  const probe = {
    supported: true,
    count: 0,
    totalCount: 0,
    snapshot() { return this.count; },
    reset() { this.count = 0; },
  };
  Object.defineProperty(proto, 'measureText', {
    configurable: true,
    writable: true,
    value: function (...args) {
      probe.count += 1;
      probe.totalCount += 1;
      return original.apply(this, args);
    },
  });
  window.__mountIRMeasureTextProbe = probe;
  return probe;
}

function resolvePresetInput(input) {
  if (typeof input === 'string' && PRESETS[input]) return PRESETS[input]();
  if (input && typeof input === 'object' && typeof input.preset === 'string' && PRESETS[input.preset]) {
    return PRESETS[input.preset]();
  }
  return input;
}

function createHeadlessFrameStub(width, height) {
  let planRef = null;
  const stub = {
    cssWidth: width,
    cssHeight: height,
    gpuInfo: { renderer: 'headless-no-webgl2', vendor: 'node-or-non-dom' },
    contextAttributes: null,
    headless: true,
    state: { lastFrame: null, firstFrame: null, frameHistory: [], segmentFboRebuilds: 0, segmentTextureRebuilds: 0 },
    paramTextureAllocated: false,
    setPlan(plan) { planRef = plan; },
    setViewportAndUniforms(w, h) { stub.cssWidth = w; stub.cssHeight = h; },
    ensureInstanceBuffer(capacity) {
      const requested = Math.floor(Number(capacity));
      if (!Number.isFinite(requested) || requested <= 0) throw new RangeError(`ensureInstanceBuffer: capacity must be a positive integer, got ${capacity}`);
      if (!stub.instanceBufferCapacity || requested > stub.instanceBufferCapacity) {
        stub.instanceBufferCapacity = requested;
        stub.instanceBufferBytes = requested * V_STRIDE;
      }
      return { capacity: stub.instanceBufferCapacity, bytes: stub.instanceBufferBytes };
    },
    ensureParamTexture() {
      stub.paramTextureAllocated = true;
      return { rows: 32, bytes: null };
    },
    updateParamRows() {},
    renderFrame(reason = 'frame') {
      const drawn = planRef ? planRef.pool.slotCount : 0;
      const f = { reason, frameMs: 0, drawMs: 0, uploadMs: 0, gpuMs: null, drawCallsTotal: drawn > 0 ? 1 : 0, instancesDrawn: drawn, bufferSubDataCalls: 0, bufferSubDataBytes: 0, headless: true };
      stub.state.lastFrame = f;
      stub.state.frameHistory.push(f);
      return f;
    },
    dispose() {},
  };
  return stub;
}

export function createMountIRPageApi(options = {}) {
  const bootPhaseStartPerfNow = performance.now();
  const tEngineInitStart = bootPhaseStartPerfNow;
  installMeasureTextCounter();
  const kernelMode = options.kernelMode || 'prototype';
  const isOwnRust = kernelMode === 'own-rust';
  const hasDom = typeof document !== 'undefined' && typeof window !== 'undefined';
  const cssWidth = options.width || PROTOTYPE_VIEWPORT.width;
  const cssHeight = options.height || PROTOTYPE_VIEWPORT.height;

  let currentCanvas = options.canvas || (hasDom ? document.getElementById('gl') : null);
  if (!currentCanvas && hasDom) {
    currentCanvas = document.createElement('canvas');
    currentCanvas.id = 'gl';
    document.body.appendChild(currentCanvas);
  }

  // M252 boot prewarm boundary: glyph atlas rasterization is component/font-atlas work forbidden at
  // boot; it is deferred into the timed first mountIR call. Node/headless keeps pure fallback
  // metrics only (no canvas rasterization exists there).
  const glyphAtlasState = {
    built: false,
    builtAt: null,
    canvas: null,
    ctx: null,
    metrics: null,
    buildMs: 0,
    buildSegments: null,
    lastLazyBakeSegments: null,
    bakeMeasureTextCalls: 0,
    initialBakeMeasureTextCalls: 0,
    initialSubsetGlyphCount: null,
    subsetBake: false,
    bakedGlyphCount: 0,
    lazyBakeMeasureTextCalls: 0,
    lazyBakedGlyphCount: 0,
    lastLazyBake: null,
    pendingUploadSlots: [],
    uploadedToRenderer: false,
    uploadMs: 0,
    nativePlan: null,
    maxTextureSize: null,
    atlasAdvanceSource: null,
  };
  // M262-R2: a caller-supplied glyphMetrics table may omit bakedSlots (the pre-M262 shape).
  // Normalize it on adoption so lazy-bake bookkeeping (which keys off bakedSlots) works instead
  // of silently re-measuring every glyph on every update.
  // M270-R2: precompute the 2000-call timer-overhead estimate here in createMountIRPageApi
  // (page boot / prewarm window), never inside mountIR: buildMountSubSegments runs after
  // syncTotalMs is fixed but before mountIR returns, so a first-call loop there would land
  // in the runner's coldSyncMs. Deps are cached after one boot-time measurement, so mounts
  // only read the cached number. Prototype mode does not pay the loop at all.
  let subSegmentTimerOverheadMs = 0;
  if (isOwnRust) {
    const bridgeOverhead = estimatePerfNowOverheadMsPerCall();
    const controllerOverhead = estimateControllerPerfNowOverheadMs();
    subSegmentTimerOverheadMs = Math.max(
      Number.isFinite(bridgeOverhead) ? bridgeOverhead : 0,
      Number.isFinite(controllerOverhead) ? controllerOverhead : 0,
    );
  }
  // M270: assemble mountTiming.subSegmentsMs from controller + bridge + atlas
  // sub-segment records (measurement only; flat fields above stay authoritative).
  function buildMountSubSegments(controller, glyphAtlasThisMount) {
    const controllerSeg = (controller && controller.lastMountSegments) || emptyControllerMountSegments();
    // M270-R2/R3: shallow-copy the bridge segment and the controller segment at snapshot
    // time. The controller already copies bridge segments at source (own-kernel-session
    // mount), and getTreeModel() backfills cloneMs into res.timingSegments on the live
    // bridge result object; the copies here keep mountTiming, controller.bridge and the
    // top-level bridge identical and untouched by any later clone.
    const bridgeSeg = controllerSeg.bridge ? { ...controllerSeg.bridge } : null;
    const controllerBridgeSeg = controllerSeg.bridge ? { ...bridgeSeg } : null;
    const controllerSnap = { ...controllerSeg, bridge: controllerBridgeSeg };
    // M270-R3: supplemental lazy bakes also report builtNow=true, so initial-built must be
    // checked first-class: an initial-built flag selects buildSegments, otherwise a
    // supplemental measure count selects lastLazyBakeSegments. Always snapshot-copy the
    // selected atlas record so overwriting totalMs below cannot mutate the shared segments
    // object already returned in an earlier mount's snapshot.
    const atlasSource = glyphAtlasThisMount && glyphAtlasThisMount.initialBuilt
      ? (glyphAtlasState.buildSegments || emptyGlyphAtlasBuildSegments())
      : (glyphAtlasThisMount && glyphAtlasThisMount.supplementalBakeMeasureTextCalls > 0
        ? (glyphAtlasState.lastLazyBakeSegments || emptyGlyphAtlasBuildSegments())
        : emptyGlyphAtlasBuildSegments());
    const atlasSeg = { ...atlasSource };
    if (glyphAtlasThisMount && glyphAtlasThisMount.buildMs) {
      atlasSeg.totalMs = round6(glyphAtlasThisMount.buildMs);
    }
    return {
      source: 'mountir.m270-sub-segments',
      timer: 'performance.now()',
      overheadMsPerCall: round6(subSegmentTimerOverheadMs),
      overheadNote: 'estimated once per page at createMountIRPageApi (outside the mountIR timing window) by a 2000-call performance.now() loop; sub-segment values include this overhead per timed boundary and are not subtracted',
      controller: controllerSnap,
      bridge: bridgeSeg,
      glyphAtlas: atlasSeg,
    };
  }

  function normalizeGlyphMetrics(metrics) {
    if (!metrics || typeof metrics !== 'object') return metrics;
    if (!metrics.bakedSlots || typeof metrics.bakedSlots.length !== 'number' || metrics.bakedSlots.length !== ATLAS_GLYPH_COUNT) {
      metrics.bakedSlots = new Uint8Array(ATLAS_GLYPH_COUNT);
    }
    if (!metrics.advances || typeof metrics.advances.length !== 'number' || metrics.advances.length !== ATLAS_GLYPH_COUNT) {
      metrics.advances = new Float64Array(ATLAS_GLYPH_COUNT);
    }
    return metrics;
  }
  let glyphMetrics = null;
  if (options.glyphMetrics) {
    glyphMetrics = normalizeGlyphMetrics(options.glyphMetrics);
    glyphAtlasState.metrics = glyphMetrics;
  } else if (!hasDom) {
    glyphMetrics = createFallbackGlyphMetrics();
    glyphAtlasState.metrics = glyphMetrics;
  }
  const measureTextProbe = hasDom ? window.__mountIRMeasureTextProbe : null;

  // Explicit engine-level boot prewarm phase (M252). The phase ends when the page API is ready
  // (sync for prototype, after engine wasm instantiate/session for own-rust); bootPrewarmMs is
  // disclosed separately and never counted toward the M1 cold-mount <=20ms gate.
  const bootPrewarmStartedAtPerfNow = (typeof options.bootPrewarmStartedAt === 'number'
    && Number.isFinite(options.bootPrewarmStartedAt)
    && options.bootPrewarmStartedAt <= bootPhaseStartPerfNow)
    ? options.bootPrewarmStartedAt
    : bootPhaseStartPerfNow;
  const bootPrewarmStages = {};
  if (options.bootPrewarmStages && typeof options.bootPrewarmStages === 'object') {
    for (const [stageId, ms] of Object.entries(options.bootPrewarmStages)) {
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) bootPrewarmStages[stageId] = round6(ms);
    }
  }
  const moduleLoadStageMeasured = typeof bootPrewarmStages['module-load'] === 'number';
  const moduleLoadStartSource = typeof options.moduleLoadStartSource === 'string' && options.moduleLoadStartSource
    ? options.moduleLoadStartSource
    : (moduleLoadStageMeasured ? MODULE_LOAD_START_SOURCE_FALLBACK : MODULE_LOAD_START_SOURCE_NOT_MEASURED);
  let bootPrewarmPhaseActive = true;
  let bootPrewarmFinalized = false;
  let bootPrewarmRecord = null;
  let bootTargetTemplateCompileCalls = 0;
  let bootKernelWasmCompiledInPageBoot = false;
  let bootWasmInstantiateBaseline = 0;
  let bootGlUploadEvidence = {
    texImage2DFromCanvasCalls: 0,
    texImage2DCalls: 0,
    texImage2DBytes: 0,
    texImage2DLargeCalls: 0,
    bufferSubDataCalls: 0,
    bufferDataCalls: 0,
    bufferDataBytes: 0,
    createBufferCalls: 0,
  };
  function readStyleTextEncodeStatsFromSession(session) {
    const cs = session && session._cacheStats;
    if (!cs || typeof cs !== 'object') return null;
    return {
      styleRecordEncodes: typeof cs.styleRecordEncodes === 'number' ? cs.styleRecordEncodes : 0,
      textBundleEncodes: typeof cs.textBundleEncodes === 'number' ? cs.textBundleEncodes : 0,
      tagEncodes: typeof cs.tagEncodes === 'number' ? cs.tagEncodes : 0,
    };
  }
  function readStyleTextEncodeStats(ctrl) {
    return readStyleTextEncodeStatsFromSession(ctrl && ctrl.bridge ? ctrl.bridge.session : null);
  }
  let bootStyleTextEncodeBaseline = readStyleTextEncodeStats(options.ownKernelController || null)
    || readStyleTextEncodeStatsFromSession(options.kernelSession || null);

  // Kernel/wasm interception for proof that L1 path never touches WebAssembly.
  const kernelTracker = {
    wasmInstantiateCalls: 0,
    wasmInstantiateStreamingCalls: 0,
    wasmModuleCalls: 0,
    kernelStepCalls: 0,
    wasmExportsSeen: 0,
  };
  if (hasDom && !window.__mountIRKernelProbe) {
    if (typeof WebAssembly !== 'undefined') {
      const origInstantiate = WebAssembly.instantiate;
      const origStreaming = WebAssembly.instantiateStreaming;
      const origModule = WebAssembly.Module;
      function wrapInstanceWithKernelProbe(inst) {
        if (!inst || !inst.exports) return inst;
        kernelTracker.wasmExportsSeen += 1;
        const exp = inst.exports;
        if (typeof exp.kernel_step !== 'function') return inst;
        const origStep = exp.kernel_step;
        const facadeExports = {};
        for (const k of Object.keys(exp)) {
          if (k === 'kernel_step') {
            facadeExports[k] = function (...a) {
              kernelTracker.kernelStepCalls += 1;
              return origStep.apply(this, a);
            };
          } else {
            Object.defineProperty(facadeExports, k, { enumerable: true, get: () => exp[k] });
          }
        }
        return Object.create(Object.getPrototypeOf(inst), {
          exports: { get: () => facadeExports, enumerable: true },
        });
      }
      WebAssembly.instantiate = function (...args) {
        kernelTracker.wasmInstantiateCalls += 1;
        return origInstantiate.apply(this, args).then((res) => {
          if (res && res.instance) return { module: res.module, instance: wrapInstanceWithKernelProbe(res.instance) };
          return wrapInstanceWithKernelProbe(res);
        });
      };
      if (origStreaming) {
        WebAssembly.instantiateStreaming = function (...args) {
          kernelTracker.wasmInstantiateStreamingCalls += 1;
          return origStreaming.apply(this, args).then((res) => {
            if (res && res.instance) return { module: res.module, instance: wrapInstanceWithKernelProbe(res.instance) };
            return wrapInstanceWithKernelProbe(res);
          });
        };
      }
      window.__mountIRKernelProbe = kernelTracker;
    }
  }
  const activeKernelProbe = (hasDom && window.__mountIRKernelProbe) || kernelTracker;
  bootWasmInstantiateBaseline = activeKernelProbe.wasmInstantiateCalls + activeKernelProbe.wasmInstantiateStreamingCalls;

  const apiState = {
    canvas: currentCanvas,
    current: null,
    currentInput: null,
    currentInstancesData: null,
    currentOptions: null,
    runtime: null,
    drawPlan: null,
    renderer: null,
    handlesByKey: {},
    mountCallCount: 0,
    updateCallCount: 0,
    rafLoopRunning: false,
    rafFrames: [],
    continuousRafActive: false,
    prototypeBuildMeasureTextCalls: glyphMetrics ? (glyphMetrics.measureTextCallsAtBuild || 0) : 0,
    pageOriginNote: isOwnRust
      ? 'mountIR own-rust kernel mode — layout boxes solved by own audit_layout_kernel.wasm via createAuditKernelSession'
      : 'mountIR prototype only — no typora boot, no kernel wasm instantiated by mountIR',
    kernelMode,
    ownKernelController: null,
    ownKernelDisposed: false,
  };

  // M463: atlas advanceSource wiring with face-match fallback. The candidate source is
  // verified once at boot (M252 allows font-shaper/font open at boot; this reads only the
  // FontShaper face metadata + 48px advances, never canvas measureText) against the atlas
  // face fingerprint. Only a verified wrapper that declares ATLAS_FACE_IDENTITY is passed
  // to buildGlyphAtlas; a missing face metadata block, wrong face (e.g. the default Arial
  // layout provider) or any ASCII advance mismatch leaves the default canvas measureText
  // path byte-identical (advanceSource is not attached to the metrics table at all).
  const atlasAdvanceSourceState = {
    resolved: false,
    origin: null,
    status: 'unresolved',
    reason: null,
    kind: null,
    source: null,
  };
  glyphAtlasState.atlasAdvanceSource = atlasAdvanceSourceState;
  function resolveAtlasAdvanceSourceForBoot() {
    if (atlasAdvanceSourceState.resolved) return atlasAdvanceSourceState;
    atlasAdvanceSourceState.resolved = true;
    let candidate = null;
    let origin = null;
    if (options.atlasAdvanceSource !== undefined) {
      candidate = options.atlasAdvanceSource;
      origin = 'options.atlasAdvanceSource';
    } else if (options.textProvider !== undefined) {
      candidate = options.textProvider;
      origin = 'options.textProvider';
    } else {
      const controller = apiState.ownKernelController || options.ownKernelController || null;
      if (controller && controller.textProvider) {
        candidate = controller.textProvider;
        origin = 'ownKernelController.textProvider';
      }
    }
    if (candidate === null || candidate === undefined) {
      atlasAdvanceSourceState.status = 'absent';
      atlasAdvanceSourceState.reason = 'no-provider';
      return atlasAdvanceSourceState;
    }
    atlasAdvanceSourceState.origin = origin;
    const inspected = inspectAtlasFaceAdvanceSource(candidate);
    if (inspected.matched) {
      atlasAdvanceSourceState.status = 'matched';
      atlasAdvanceSourceState.reason = 'matched';
      atlasAdvanceSourceState.kind = inspected.source.sourceKind || null;
      atlasAdvanceSourceState.source = inspected.source;
    } else {
      atlasAdvanceSourceState.status = 'rejected';
      atlasAdvanceSourceState.reason = inspected.reason || 'face-mismatch';
    }
    return atlasAdvanceSourceState;
  }
  if (options.atlasAdvanceSource !== undefined || options.textProvider !== undefined) {
    resolveAtlasAdvanceSourceForBoot();
  }

  // M328-R2: the inventory template manifest is rebuilt per mount from the
  // (possibly caller-mutated) bundle -- no per-bundle cache. normalizeBundle
  // returns caller-owned mutable objects and the raw-spec cold-mount path
  // normalizes a fresh bundle every mount, so an identity cache would both
  // serve stale rows for a reused-and-mutated bundle and always miss on the
  // cold path. Rebuilding matches the pre-M328 observable contract exactly.
  //
  // M328: lazy input-trajectory snapshot. At mount time only placement
  // scalars and slot values are copied (see captureInputTrajectory); the
  // trajectory object tree is built on the first read (and cached). A new
  // mount replaces the pending capture, dropping the previous mount's
  // unbuilt trajectory with it -- lifecycle/rollback clean by construction.
  // pendingTrajectory/cachedTrajectory use sentinel wrappers instead of
  // truthiness so a caller direct-write of ANY value (including falsy
  // null/0/''/false) round-trips exactly like the old data property, and a
  // failed capture never leaves the previous mount's trajectory exposed:
  // mountIR resets both to the empty sentinel before capturing, matching the
  // old eager `apiState.lastInputTrajectory = {}` pre-write.
  const NO_TRAJECTORY = { empty: true };
  let pendingTrajectory = NO_TRAJECTORY;
  let cachedTrajectory = NO_TRAJECTORY;

  // M328: capture the caller-owned input trajectory inputs exactly as the
  // eager mountIR tail read them (never read from runtime.store): candidate-key
  // pairing is first-match-wins (the same item the old Array#find returned).
  // The instance scan is LAZY/INCREMENTAL rather than a full pre-index: a
  // cursor advances through instancesData only while the current mounted
  // component's key has no match yet, so a candidate-key getter that throws
  // on a LATER instance leaves the earlier components' captures already
  // pushed -- exactly the old eager loop, which wrote each entry into the
  // fresh {} before scanning for the next one. Candidates already scanned
  // are memoized in firstSeenByCandidateKey, so the cursor never re-reads a
  // getter; in the common case (instances listed in mounted order) this is
  // one pass with no Map pre-build and no rescan.
  function captureInputTrajectory(mountedList, instancesData, capture, onEntry) {
    const firstSeenByCandidateKey = new Map();
    let scanIdx = 0;
    function findCandidate(targetKey) {
      if (firstSeenByCandidateKey.has(targetKey)) return firstSeenByCandidateKey.get(targetKey);
      while (scanIdx < instancesData.length) {
        const idx = scanIdx;
        scanIdx += 1;
        const it = instancesData[idx];
        const candidateKey = it.key !== undefined ? String(it.key) : `${it.template || it.templateName || it.name}#${idx}`;
        if (!firstSeenByCandidateKey.has(candidateKey)) firstSeenByCandidateKey.set(candidateKey, it);
        if (candidateKey === targetKey) return it;
      }
      return undefined;
    }
    for (let mi = 0; mi < mountedList.length; mi += 1) {
      const comp = mountedList[mi].component;
      const item = findCandidate(comp.key);
      const defaultVals = {};
      const itemSlots = item && item.slots ? item.slots : null;
      const slots = comp.compiled.slots;
      for (let si = 0; si < slots.length; si += 1) {
        const sd = slots[si];
        if (itemSlots && Object.prototype.hasOwnProperty.call(itemSlots, sd.name)) defaultVals[sd.name] = itemSlots[sd.name];
        else if (sd.initialValue !== undefined) defaultVals[sd.name] = sd.initialValue;
      }
      // M328-R4: on the caller-owned route base's assignment evaluated its
      // LHS (the public trajectory getter) BEFORE the RHS placement reads
      // (`trajectory[key] = {placement: {x: item.x...}}`), while the slot
      // values above are already captured. Read the target at that exact
      // point so getter-vs-placement interleaving matches base.
      const entryTarget = onEntry ? apiState.lastInputTrajectory : undefined;
      const entry = {
        key: comp.key,
        x: item && item.x !== undefined ? item.x : 0,
        y: item && item.y !== undefined ? item.y : 0,
        offsetX: item && item.offsetX ? item.offsetX : 0,
        offsetY: item && item.offsetY ? item.offsetY : 0,
        logicalValues: defaultVals,
      };
      capture.push(entry);
      if (onEntry) onEntry(entry, entryTarget);
    }
  }

  function buildInputTrajectory(capture) {
    const trajectory = {};
    for (let i = 0; i < capture.length; i += 1) {
      const e = capture[i];
      trajectory[e.key] = {
        placement: { key: e.key, x: e.x, y: e.y, offsetX: e.offsetX, offsetY: e.offsetY },
        logicalValues: e.logicalValues,
      };
    }
    return trajectory;
  }

  function ensureInputTrajectory() {
    if (cachedTrajectory !== NO_TRAJECTORY) return cachedTrajectory.value;
    if (pendingTrajectory === NO_TRAJECTORY) return null;
    cachedTrajectory = { value: buildInputTrajectory(pendingTrajectory) };
    pendingTrajectory = NO_TRAJECTORY;
    return cachedTrajectory.value;
  }

  // Raw read behind the enumerable lastInputTrajectory accessor: returns the
  // built/captured trajectory, or the exact value a caller direct-write left
  // behind (any type, falsy included). The mountIR tail resetting both slots
  // to NO_TRAJECTORY is what makes a capture failure read back as {} (the
  // old eager pre-write) instead of undefined or the previous mount's tree.
  // M328-R3: the trajectory accessor's get function is kept so mount-time
  // reinstall checks and snapshot reads can recognize OUR accessor by
  // identity (`ownDesc.get === trajectoryGetter`). A caller who deletes the
  // property and writes a data value, defineProperty-overwrites it, or
  // installs their own accessor must be honored exactly like the old data
  // property: snapshot reads fall back to the public property, and a
  // getter-only caller accessor makes the mount-time assignment throw
  // TypeError just as base `apiState.lastInputTrajectory = {}` did.
  let trajectoryGetter = null;
  let trajectorySetter = null;

  function readLastInputTrajectory() {
    // M328-R4: self-disarm when the setter half is no longer ours. A caller
    // defineProperty({set}) over our accessor merges {get: ours, set: caller};
    // base's data property merges to {get: undefined, set: caller}, so the
    // retained getter must read back undefined instead of leaking the closed
    // capture. (isOwnTrajectoryAccessor already excludes the merged form for
    // snapshot/remount routing; this makes the RAW read match too.)
    const ownDesc = Object.getOwnPropertyDescriptor(apiState, 'lastInputTrajectory');
    if (!ownDesc || ownDesc.set !== trajectorySetter) return undefined;
    if (cachedTrajectory !== NO_TRAJECTORY) return cachedTrajectory.value;
    if (pendingTrajectory !== NO_TRAJECTORY) return ensureInputTrajectory();
    return {};
  }

  function isOwnTrajectoryAccessor() {
    // M328-R4: BOTH halves must still be ours. A caller defineProperty({set})
    // merged over our accessor keeps our getter but swaps the setter; base's
    // data property merged to {get: undefined, set: caller} instead, so the
    // merged form must not count as ours (raw reads undefined, snapshot {}).
    if (trajectoryGetter === null || trajectorySetter === null) return false;
    const ownDesc = Object.getOwnPropertyDescriptor(apiState, 'lastInputTrajectory');
    return Boolean(ownDesc && ownDesc.get === trajectoryGetter && ownDesc.set === trajectorySetter);
  }

  function syncGlyphAtlasStateCounters() {
    const baked = glyphMetrics && glyphMetrics.bakedSlots
      ? Array.from(glyphMetrics.bakedSlots).reduce((sum, v) => sum + (v ? 1 : 0), 0)
      : 0;
    glyphAtlasState.bakedGlyphCount = baked;
    // M252-R2 P2-2 / M262: atlasBuildMeasureTextCallsOnceAtInit tracks the one-time initial
    // subset bake of the first timed mountIR; later lazy bakes are disclosed separately.
    apiState.prototypeBuildMeasureTextCalls = glyphAtlasState.initialBakeMeasureTextCalls
      || (glyphMetrics && glyphMetrics.measureTextCallsAtBuild)
      || 0;
  }

  function bakeMissingGlyphsNow(codePoints, rendererForUpload) {
    if (!hasDom || !glyphAtlasState.built || !glyphAtlasState.ctx || !glyphMetrics) {
      return { bakedNow: false, bakedSlots: [], pageCells: [], bakeMeasureTextCalls: 0, buildMs: 0 };
    }
    const missing = [];
    for (const cp of codePoints) {
      const slotIndex = glyphSlotIndex(cp);
      if (slotIndex >= 0 && !(glyphMetrics.bakedSlots && glyphMetrics.bakedSlots[slotIndex])) missing.push(cp);
    }
    if (missing.length === 0) {
      // M262-R2: nothing new to bake, but retry any pending GL sub-upload (a previous flush may
      // have failed transiently); otherwise the pending cells would wait for the next new glyph.
      flushPendingGlyphUploads(rendererForUpload || apiState.renderer);
      return { bakedNow: false, bakedSlots: [], pageCells: [], bakeMeasureTextCalls: 0, buildMs: 0 };
    }
    const measureBefore = measureTextProbe ? measureTextProbe.count : 0;
    const t0 = performance.now();
    const lazySeg = emptyGlyphAtlasBuildSegments();
    const { bakedSlots, pageCells = [], measureTextCalls, advanceSourceCalls = 0 } = bakeGlyphsIntoAtlas(glyphAtlasState.ctx, glyphMetrics, missing, lazySeg);
    const buildMs = round6(performance.now() - t0);
    lazySeg.totalMs = buildMs;
    glyphAtlasState.lastLazyBakeSegments = lazySeg;
    const probeDelta = measureTextProbe ? measureTextProbe.count - measureBefore : measureTextCalls;
    glyphAtlasState.bakeMeasureTextCalls += probeDelta;
    glyphAtlasState.lazyBakeMeasureTextCalls += probeDelta;
    // M318-R1: bakedSlots is the logical base-slot list (one entry per glyph);
    // native page cells are tracked separately for the GL sub-upload queue so the
    // disclosed lazyBakedGlyphCount stays a glyph count at every DPR.
    glyphAtlasState.lazyBakedGlyphCount += bakedSlots.length;
    glyphAtlasState.lastLazyBake = {
      at: 'incremental-glyph-bake',
      codePoints: missing.slice(),
      bakedSlots: bakedSlots.slice(),
      pageCells: pageCells.slice(),
      measureTextCalls: probeDelta,
      advanceSourceCalls,
      buildMs,
    };
    for (const slotIndex of bakedSlots) {
      if (!glyphAtlasState.pendingUploadSlots.includes(slotIndex)) glyphAtlasState.pendingUploadSlots.push(slotIndex);
    }
    for (const cellIndex of pageCells) {
      if (!glyphAtlasState.pendingUploadSlots.includes(cellIndex)) glyphAtlasState.pendingUploadSlots.push(cellIndex);
    }
    syncGlyphAtlasStateCounters();
    if (rendererForUpload && (bakedSlots.length > 0 || pageCells.length > 0)) flushPendingGlyphUploads(rendererForUpload);
    return { bakedNow: bakedSlots.length > 0, bakedSlots, pageCells, bakeMeasureTextCalls: probeDelta, advanceSourceCalls, buildMs };
  }

  function flushPendingGlyphUploads(renderer) {
    if (!glyphAtlasState.pendingUploadSlots.length || !renderer || renderer.headless) return false;
    const gl = renderer.gl;
    if (!gl || !sharedGlyphTexture) return false;
    const slots = glyphAtlasState.pendingUploadSlots.slice();
    const ok = uploadGlyphCellsToRenderer(renderer, sharedGlyphTexture, glyphAtlasState.canvas, slots);
    if (ok) glyphAtlasState.pendingUploadSlots = [];
    return ok;
  }

  function ensureGlyphAtlasForMount(bundle, instancesData) {
    const atlasAdvance = resolveAtlasAdvanceSourceForBoot();
    if (!hasDom) {
      return { builtNow: false, initialBuilt: false, buildMs: 0, bakeMeasureTextCalls: 0, subsetGlyphCount: null, supplementalBakeMeasureTextCalls: 0, advanceSourceCalls: 0 };
    }
    const usedCodePoints = collectUsedGlyphCodePoints(bundle, instancesData);
    if (!glyphAtlasState.built) {
      const measureBeforeBake = measureTextProbe ? measureTextProbe.count : 0;
      const tAtlas0 = performance.now();
      // M318-R1: resolve the native page plan (with the live WebGL2 MAX_TEXTURE_SIZE
      // clamp) before allocating the atlas so its height follows the actual plan:
      // base-only 512x432 when no native page applies (DPR1/odd DPR/fallback), or
      // base + pageCount rows on even DPRs. No 6x canvas/clear/upload on DPR1.
      // A live renderer whose limit is unreadable falls back to the WebGL2
      // guaranteed minimum (2048 => at most 3 native pages, 1728px); headless /
      // no-GL pages upload nothing and keep the unclamped plan for tests.
      const dprForPlan = (typeof window !== 'undefined' && window && typeof window.devicePixelRatio === 'number' && Number.isFinite(window.devicePixelRatio))
        ? window.devicePixelRatio
        : 1;
      const hasLiveRenderer = Boolean(sharedGpuRenderer && !sharedGpuRenderer.headless);
      const rendererLimit = hasLiveRenderer && typeof sharedGpuRenderer.maxTextureSize === 'number' && sharedGpuRenderer.maxTextureSize > 0
        ? sharedGpuRenderer.maxTextureSize
        : null;
      const maxTextureSize = rendererLimit !== null ? rendererLimit : (hasLiveRenderer ? WEBGL2_MIN_MAX_TEXTURE_SIZE : null);
      const nativePlan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr: dprForPlan, maxTextureSize });
      // M463: pass advanceSource only when the boot candidate matched the atlas face
      // fingerprint; otherwise buildGlyphAtlas receives the exact pre-M463 options.
      const atlasBuildOptions = { nativePlan };
      if (atlasAdvance.status === 'matched' && atlasAdvance.source) {
        atlasBuildOptions.advanceSource = atlasAdvance.source;
        atlasBuildOptions.advanceSourceFaceIdentity = ATLAS_FACE_IDENTITY;
      }
      const built = buildGlyphAtlas(usedCodePoints, atlasBuildOptions);
      glyphAtlasState.nativePlan = nativePlan;
      glyphAtlasState.maxTextureSize = maxTextureSize;
      glyphAtlasState.canvas = built.canvas;
      glyphAtlasState.ctx = built.ctx || null;
      glyphAtlasState.built = true;
      glyphAtlasState.builtAt = 'first-mountIR';
      glyphAtlasState.subsetBake = true;
      glyphAtlasState.initialSubsetGlyphCount = usedCodePoints.size;
      if (!glyphMetrics) glyphMetrics = normalizeGlyphMetrics(options.glyphMetrics || built.metrics);
      else if (glyphMetrics !== built.metrics && built.metrics.bakedSlots) {
        // Caller-supplied metrics table: the subset bake above rasterized into built.metrics, so
        // mirror its baked cells (and advances) into the supplied table or first updates would
        // re-measure glyphs that are already in the atlas canvas.
        for (let slot = 0; slot < ATLAS_GLYPH_COUNT; slot += 1) {
          if (built.metrics.bakedSlots[slot]) {
            glyphMetrics.bakedSlots[slot] = 1;
            if (glyphMetrics.advances && built.metrics.advances) glyphMetrics.advances[slot] = built.metrics.advances[slot];
          }
        }
        if (built.metrics.precomputedNativePlan && !glyphMetrics.precomputedNativePlan) {
          glyphMetrics.precomputedNativePlan = built.metrics.precomputedNativePlan;
        }
        // M463: keep the verified advance source (and its face contract) on caller-supplied
        // metrics so lazy bakes reuse the same guarded source instead of falling back.
        if (built.metrics.advanceSource && glyphMetrics.advanceSource === undefined) {
          glyphMetrics.advanceSource = built.metrics.advanceSource;
        }
        if (built.metrics.advanceSourceFaceIdentity !== undefined && glyphMetrics.advanceSourceFaceIdentity === undefined) {
          glyphMetrics.advanceSourceFaceIdentity = built.metrics.advanceSourceFaceIdentity;
        }
        if (built.metrics.advanceSourceCallsAtBuild) {
          glyphMetrics.advanceSourceCallsAtBuild = (glyphMetrics.advanceSourceCallsAtBuild || 0) + built.metrics.advanceSourceCallsAtBuild;
        }
      }
      glyphAtlasState.metrics = glyphMetrics;
      glyphAtlasState.buildMs = round6(performance.now() - tAtlas0);
      glyphAtlasState.buildSegments = built.segments || emptyGlyphAtlasBuildSegments();
      glyphAtlasState.buildSegments.totalMs = glyphAtlasState.buildMs;
      glyphAtlasState.bakeMeasureTextCalls = measureTextProbe ? measureTextProbe.count - measureBeforeBake : (built.measureTextCalls || 0);
      glyphAtlasState.initialBakeMeasureTextCalls = glyphAtlasState.bakeMeasureTextCalls;
      syncGlyphAtlasStateCounters();
      return {
        builtNow: true,
        initialBuilt: true,
        buildMs: glyphAtlasState.buildMs,
        bakeMeasureTextCalls: glyphAtlasState.bakeMeasureTextCalls,
        subsetGlyphCount: usedCodePoints.size,
        supplementalBakeMeasureTextCalls: 0,
        advanceSourceCalls: (built.metrics && built.metrics.advanceSourceCallsAtBuild) || 0,
      };
    }
    // Subsequent mounts: bake only glyphs this mount uses that are not yet in the atlas.
    const supplemental = bakeMissingGlyphsNow(usedCodePoints);
    return {
      builtNow: supplemental.bakedNow,
      initialBuilt: false,
      buildMs: supplemental.buildMs,
      bakeMeasureTextCalls: supplemental.bakeMeasureTextCalls,
      subsetGlyphCount: usedCodePoints.size,
      supplementalBakeMeasureTextCalls: supplemental.bakeMeasureTextCalls,
      advanceSourceCalls: supplemental.advanceSourceCalls || 0,
    };
  }

  function normalizeBundleForBootAwareness(input) {
    if (bootPrewarmPhaseActive) bootTargetTemplateCompileCalls += 1;
    return normalizeBundle(input);
  }

  function captureBootPrewarmEvidence() {
    const counters = apiState.ownKernelController ? apiState.ownKernelController.getKernelCounters() : null;
    const instantiateTotal = activeKernelProbe.wasmInstantiateCalls + activeKernelProbe.wasmInstantiateStreamingCalls;
    const webglCreated = Boolean(sharedGpuRenderer && !sharedGpuRenderer.headless);
    const rendererState = sharedGpuRenderer && sharedGpuRenderer.state ? sharedGpuRenderer.state : null;
    const placeholderPlan = drawPlanHost.drawPlan && drawPlanHost.drawPlan.enginePlaceholder ? drawPlanHost.drawPlan : null;
    const glInstanceBufferAllocated = Boolean(rendererState && rendererState.instanceBufferAllocated);
    const glInstanceBufferBytes = rendererState && typeof rendererState.instanceBufferBytes === 'number' ? rendererState.instanceBufferBytes : 0;
    const glParamTextureAllocated = Boolean(rendererState && rendererState.paramTextureAllocated);
    const glTargetDataUploads = bootGlUploadEvidence.bufferSubDataCalls + bootGlUploadEvidence.texImage2DLargeCalls;
    // Real style/text encode probe (M252-R2 P2-1): own-rust reads the audit kernel session's
    // _cacheStats (styleRecordEncodes + textBundleEncodes + tagEncodes) delta over the boot window;
    // prototype has no kernel session/encoder, which is recorded as an explicit not-applicable probe.
    const styleCtrl = apiState.ownKernelController || options.ownKernelController || null;
    const kernelBundleAtBootIsEnginePlaceholder = styleCtrl && styleCtrl.bundle
      ? styleCtrl.bundle.bundleId === ENGINE_PLACEHOLDER_BUNDLE_ID
      : !isOwnRust;
    const styleTextNow = readStyleTextEncodeStats(styleCtrl);
    let targetStyleTextEncodeCallsAtBoot = null;
    let styleTextEncodeProbe = '';
    let styleTextEncodeCountersAtBoot = null;
    if (styleTextNow) {
      const base = bootStyleTextEncodeBaseline || { styleRecordEncodes: 0, textBundleEncodes: 0, tagEncodes: 0 };
      styleTextEncodeCountersAtBoot = {
        styleRecordEncodes: Math.max(0, styleTextNow.styleRecordEncodes - base.styleRecordEncodes),
        textBundleEncodes: Math.max(0, styleTextNow.textBundleEncodes - base.textBundleEncodes),
        tagEncodes: Math.max(0, styleTextNow.tagEncodes - base.tagEncodes),
      };
      targetStyleTextEncodeCallsAtBoot = styleTextEncodeCountersAtBoot.styleRecordEncodes
        + styleTextEncodeCountersAtBoot.textBundleEncodes
        + styleTextEncodeCountersAtBoot.tagEncodes;
      styleTextEncodeProbe = STYLE_TEXT_ENCODE_PROBE_OWN_KERNEL;
    } else if (!isOwnRust) {
      targetStyleTextEncodeCallsAtBoot = 0;
      styleTextEncodeProbe = STYLE_TEXT_ENCODE_PROBE_PROTOTYPE_NA;
      styleTextEncodeCountersAtBoot = null;
    }
    return {
      kernelMode,
      documentAvailable: hasDom,
      webglPipelineCreated: webglCreated,
      mountIRCallCountAtBoot: apiState.mountCallCount,
      targetMountTreeCallsAtBoot: counters ? (counters.mountTreeCalls || 0) : 0,
      targetUpdateDeltaCallsAtBoot: counters ? (counters.updateDeltaCalls || 0) : 0,
      targetAuditStepCallsAtBoot: counters ? (counters.auditStepCalls || 0) : 0,
      targetAuditStepFullCallsAtBoot: counters ? (counters.auditStepFullCalls || 0) : 0,
      targetStyleTextEncodeCallsAtBoot,
      styleTextEncodeProbe,
      styleTextEncodeCountersAtBoot,
      targetTemplatesCompiledAtBoot: bootTargetTemplateCompileCalls > 0,
      targetDrawPlanConstructedAtBoot: Boolean(apiState.drawPlan),
      targetInstancePoolAllocatedAtBoot: Boolean(placeholderPlan && placeholderPlan.pool && placeholderPlan.pool.slotF32)
        || Boolean(apiState.drawPlan)
        || glInstanceBufferAllocated
        || glInstanceBufferBytes > 0,
      enginePlaceholderDrawPlanOnly: Boolean(placeholderPlan) && !apiState.drawPlan,
      glyphAtlasBuiltAtBoot: glyphAtlasState.built,
      glyphAtlasDeferredToFirstMountIR: hasDom && !glyphAtlasState.built,
      glTargetDataUploadsAtBoot: glTargetDataUploads,
      glBufferSubDataCallsAtBoot: bootGlUploadEvidence.bufferSubDataCalls,
      glTexImage2DFromCanvasCallsAtBoot: bootGlUploadEvidence.texImage2DFromCanvasCalls,
      glBufferDataCallsAtBoot: bootGlUploadEvidence.bufferDataCalls,
      glBufferDataBytesAtBoot: bootGlUploadEvidence.bufferDataBytes,
      glTexImage2DCallsAtBoot: bootGlUploadEvidence.texImage2DCalls,
      glTexImage2DBytesAtBoot: bootGlUploadEvidence.texImage2DBytes,
      glTexImage2DLargeCallsAtBoot: bootGlUploadEvidence.texImage2DLargeCalls,
      glInstanceBufferAllocatedAtBoot: glInstanceBufferAllocated,
      glInstanceBufferBytesAtBoot: glInstanceBufferBytes,
      glParamTextureAllocatedAtBoot: glParamTextureAllocated,
      wasmKernelCompiledInPageBoot: bootKernelWasmCompiledInPageBoot,
      wasmCompileInstantiateStageMs: typeof bootPrewarmStages['wasm-compile-instantiate'] === 'number'
        ? round6(bootPrewarmStages['wasm-compile-instantiate'])
        : null,
      wasmInstantiateCallsAtBoot: Math.max(0, instantiateTotal - bootWasmInstantiateBaseline),
      wasmInstantiateCallsTotalSeenByProbe: instantiateTotal,
      kernelBundleAtBootIsEnginePlaceholder,
      kernelCountersBeforeFirstMount: counters ? { ...counters } : null,
      moduleLoadStageMeasured,
      moduleLoadStartSource,
    };
  }

  function deriveBootPrewarmPerformed(evidence) {
    const performed = ['engine-init'];
    if (evidence.moduleLoadStageMeasured === true) performed.push('module-load');
    if (evidence.wasmKernelCompiledInPageBoot || evidence.wasmInstantiateCallsAtBoot > 0) performed.push('wasm-compile', 'wasm-instantiate');
    if (typeof bootPrewarmStages['font-shaper-open'] === 'number') performed.push('font-shaper-open');
    if (evidence.webglPipelineCreated) performed.push('webgl-context-shader-compile-link', 'gl-pipeline-static-resources');
    return ENGINE_BOOT_PREWARM_ALLOWED_IDS.filter((id) => performed.includes(id));
  }

  function finalizeBootPrewarm() {
    if (bootPrewarmFinalized) return bootPrewarmRecord;
    const endedAtPerfNow = performance.now();
    bootPrewarmPhaseActive = false;
    const evidence = captureBootPrewarmEvidence();
    bootPrewarmRecord = createBootPrewarmRecord({
      kernelMode,
      bootPrewarmMs: endedAtPerfNow - bootPrewarmStartedAtPerfNow,
      startedAtPerfNow: bootPrewarmStartedAtPerfNow,
      endedAtPerfNow,
      stageTimingsMs: bootPrewarmStages,
      performed: deriveBootPrewarmPerformed(evidence),
      evidence,
    });
    bootPrewarmFinalized = true;
    return bootPrewarmRecord;
  }

  function syncCssViewport(width, height, dpr) {
    const targetDpr = dpr || (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1;
    if (currentCanvas && currentCanvas.style) {
      currentCanvas.style.width = `${width}px`;
      currentCanvas.style.height = `${height}px`;
      currentCanvas.width = Math.round(width * targetDpr);
      currentCanvas.height = Math.round(height * targetDpr);
    }
    return { cssWidth: width, cssHeight: height, dpr: targetDpr, backingWidth: currentCanvas ? currentCanvas.width : Math.round(width * targetDpr), backingHeight: currentCanvas ? currentCanvas.height : Math.round(height * targetDpr) };
  }

  let sharedGpuRenderer = null;
  let sharedGpuInitMs = 0;
  let sharedGlyphTexture = null;
  const drawPlanHost = { drawPlan: null };

  function canUseWebGLRenderer() {
    if (options.headless === true) return false;
    if (!currentCanvas || typeof currentCanvas.getContext !== 'function') return false;
    if (!hasDom && options.allowNonDomCanvas !== true) return false;
    return true;
  }

  function ensureGpuPipeline(width, height, dpr) {
    if (!canUseWebGLRenderer()) {
      if (!sharedGpuRenderer || !sharedGpuRenderer.headless) {
        sharedGpuRenderer = createHeadlessFrameStub(width, height);
        apiState.sharedGpuRenderer = sharedGpuRenderer;
        apiState.renderer = sharedGpuRenderer;
      } else {
        sharedGpuRenderer.setViewportAndUniforms(width, height);
      }
      if (drawPlanHost.drawPlan) sharedGpuRenderer.setPlan(drawPlanHost.drawPlan);
      return sharedGpuRenderer;
    }
    if (!sharedGpuRenderer || sharedGpuRenderer.headless) {
      const initStart = performance.now();
      // Engine-level boot prewarm only: inert placeholder plan (no target bundle compile, no
      // target templates registered, no 16384x52 pool allocation, no target GL uploads).
      drawPlanHost.drawPlan = createEnginePlaceholderDrawPlan();
      const bootGlProbe = {
        texImage2DFromCanvasCalls: 0,
        texImage2DCalls: 0,
        texImage2DBytes: 0,
        texImage2DLargeCalls: 0,
        bufferSubDataCalls: 0,
        bufferDataCalls: 0,
        bufferDataBytes: 0,
        createBufferCalls: 0,
      };
      // 1x1 blank placeholder textures are at most 16 bytes (RGBA32F); anything larger is target-sized.
      const BOOT_BLANK_TEXEL_MAX_BYTES = 16;
      let bootGlProbeActive = true;
      let restoreGetContext = null;
      if (currentCanvas && typeof currentCanvas.getContext === 'function') {
        const origGetContext = currentCanvas.getContext;
        const hadOwnGetContext = Object.prototype.hasOwnProperty.call(currentCanvas, 'getContext');
        currentCanvas.getContext = function patchedBootGetContext(...args) {
          const ctx = origGetContext.apply(this, args);
          if (ctx && args[0] === 'webgl2' && !ctx.__mountIRBootUploadProbe) {
            ctx.__mountIRBootUploadProbe = true;
            const origCreateBuffer = ctx.createBuffer;
            if (typeof origCreateBuffer === 'function') {
              ctx.createBuffer = function patchedBootCreateBuffer(...cArgs) {
                if (bootGlProbeActive) bootGlProbe.createBufferCalls += 1;
                return origCreateBuffer.apply(this, cArgs);
              };
            }
            const origBufferData = ctx.bufferData;
            if (typeof origBufferData === 'function') {
              ctx.bufferData = function patchedBootBufferData(...dArgs) {
                if (bootGlProbeActive) {
                  bootGlProbe.bufferDataCalls += 1;
                  bootGlProbe.bufferDataBytes += glDataByteLength(dArgs[1], 0, undefined);
                }
                return origBufferData.apply(this, dArgs);
              };
            }
            const origTexImage2D = ctx.texImage2D;
            if (typeof origTexImage2D === 'function') {
              ctx.texImage2D = function patchedBootTexImage2D(...tArgs) {
                if (bootGlProbeActive) {
                  bootGlProbe.texImage2DCalls += 1;
                  const source = tArgs[tArgs.length - 1];
                  if (source && typeof source === 'object' && typeof source.getContext === 'function') {
                    bootGlProbe.texImage2DFromCanvasCalls += 1;
                    bootGlProbe.texImage2DLargeCalls += 1;
                  } else if (source && typeof source === 'object') {
                    const bytes = glDataByteLength(source, 0, undefined);
                    bootGlProbe.texImage2DBytes += bytes;
                    if (bytes > BOOT_BLANK_TEXEL_MAX_BYTES) bootGlProbe.texImage2DLargeCalls += 1;
                  }
                }
                return origTexImage2D.apply(this, tArgs);
              };
            }
            const origBufferSubData = ctx.bufferSubData;
            if (typeof origBufferSubData === 'function') {
              ctx.bufferSubData = function patchedBootBufferSubData(...bArgs) {
                if (bootGlProbeActive) bootGlProbe.bufferSubDataCalls += 1;
                return origBufferSubData.apply(this, bArgs);
              };
            }
          }
          return ctx;
        };
        restoreGetContext = () => {
          bootGlProbeActive = false;
          if (hadOwnGetContext) currentCanvas.getContext = origGetContext;
          else delete currentCanvas.getContext;
        };
      }
      try {
        sharedGpuRenderer = createMountRenderer({
          canvas: currentCanvas,
          cssWidth: width,
          cssHeight: height,
          drawPlanHost,
          glyphCanvas: null,
          dpr,
        });
      } finally {
        bootGlProbeActive = false;
        if (restoreGetContext) restoreGetContext();
      }
      bootGlUploadEvidence = bootGlProbe;
      sharedGlyphTexture = captureRendererGlyphTexture(sharedGpuRenderer.gl);
      sharedGpuInitMs = performance.now() - initStart;
      apiState.sharedGpuRenderer = sharedGpuRenderer;
      apiState.renderer = sharedGpuRenderer;
      apiState.sharedGpuInitMs = sharedGpuInitMs;
      return sharedGpuRenderer;
    }
    sharedGpuRenderer.setViewportAndUniforms(width, height, dpr);
    return sharedGpuRenderer;
  }

  function mountIR(templateSpecOrAir1, instancesData = [], mountOptions = {}) {
    if (!instancesData || !Array.isArray(instancesData)) {
      if (templateSpecOrAir1 && typeof templateSpecOrAir1 === 'object' && Array.isArray(templateSpecOrAir1.instances) && (!instancesData || instancesData.length === 0)) {
        instancesData = templateSpecOrAir1.instances;
      }
    }
    if (!Array.isArray(instancesData)) throw new TypeError('mountIR(templateSpecOrAir1, instancesData): instancesData must be an array');

    const t0 = performance.now();
    const kernelBefore = activeKernelProbe.wasmInstantiateCalls + activeKernelProbe.wasmInstantiateStreamingCalls;
    const measureBefore = measureTextProbe ? measureTextProbe.count : 0;

    let normalizedInput = templateSpecOrAir1;
    if (normalizedInput && normalizedInput.preset) normalizedInput = PRESETS[normalizedInput.preset]();

    let bundle;
    if (isAir1Source(normalizedInput)) {
      if (bootPrewarmPhaseActive) bootTargetTemplateCompileCalls += 1;
      bundle = normalizeAir1Bundle(normalizedInput, mountOptions.air1Options || {});
    } else {
      normalizedInput = resolvePresetInput(normalizedInput);
      bundle = (normalizedInput && normalizedInput.templates && normalizedInput.order && normalizedInput.templates[normalizedInput.order[0]] && normalizedInput.templates[normalizedInput.order[0]].descriptor && normalizedInput.paramRows)
        ? normalizedInput
        : normalizeBundleForBootAwareness(normalizedInput);
    }
    const tAfterNormalize = performance.now();

    // Glyph atlas rasterization is forbidden at boot (M252); the first mount bakes only the
    // glyph subset this mount actually uses (M262) inside the timed mountIR call and discloses
    // it via glyphAtlasBakeMeasureTextCallsDuringMountIR. Later mounts bake only their missing
    // glyphs. Either way it is part of runtimeAndTemplatePrepMs / syncTotalMs (never prewarmed).
    const glyphAtlasThisMount = ensureGlyphAtlasForMount(bundle, instancesData);

    const runtime = createRuntime({
      advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
      metricsRev: 0,
      rootPx: 16,
    });

    const drawPlan = new MountDrawPlan({
      bundle,
      runtime,
      glyphMetrics,
      capacity: mountOptions.capacity || 16384,
      kernelController: null,
    });

    let ownController = null;
    if (isOwnRust) {
      ownController = mountOptions.ownKernelController || apiState.ownKernelController || null;
      if (!ownController) {
        if (apiState.ownKernelDisposed) {
          throw new Error("kernelMode 'own-rust': own kernel controller is disposed; create a new mountIR page API instance");
        }
        throw new Error("kernelMode 'own-rust': own kernel session is not ready yet; pass kernelSession/kernelExports (sync) or await harness.ready / call await harness.mountIRAsync(...)");
      }
      if (ownController._disposed || (ownController.bridge && ownController.bridge._disposed)) {
        throw new Error("kernelMode 'own-rust': own kernel controller is disposed; create a new mountIR page API instance");
      }
      ownController.attachTo({ bundle, runtime, drawPlan, glyphMetrics, viewport: { width: mountOptions.width || cssWidth, height: mountOptions.height || cssHeight, dpr: mountOptions.dpr || 1 } });
    }

    const tBeforeMount = performance.now();
    const mounted = isOwnRust ? ownController.mount(instancesData, mountOptions) : drawPlan.mount(instancesData);
    const tAfterMount = performance.now();

    const dpr = mountOptions.dpr || (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1;
    const tBeforeGpu = performance.now();
    const renderer = ensureGpuPipeline(mountOptions.width || cssWidth, mountOptions.height || cssHeight, dpr);
    drawPlanHost.drawPlan = drawPlan;
    if (renderer.headless && typeof renderer.setPlan === 'function') renderer.setPlan(drawPlan);
    drawPlan._needsInitialFullUpload = true;
    // M252 §2.4.1: target-capacity GPU instance buffer + per-instance VAO attributes and the
    // 32-row param table texture are allocated here, inside the timed mountIR call (never at boot).
    let gpuInstanceBufferAllocMs = 0;
    let gpuInstanceBufferAlloc = null;
    if (typeof renderer.ensureInstanceBuffer === 'function') {
      const tInstanceBuf0 = performance.now();
      gpuInstanceBufferAlloc = renderer.ensureInstanceBuffer(drawPlan.pool.capacity);
      gpuInstanceBufferAllocMs = round6(performance.now() - tInstanceBuf0);
    }
    let gpuParamTextureAlloc = null;
    if (typeof renderer.ensureParamTexture === 'function') {
      gpuParamTextureAlloc = renderer.ensureParamTexture();
    }
    const paramRowList = (bundle.paramRows && Array.isArray(bundle.paramRows.rows)) ? bundle.paramRows.rows : [];
    if (paramRowList.length > 0) {
      const paramFloat32 = new Float32Array(paramRowList.length * 128);
      for (let i = 0; i < paramRowList.length; i += 1) paramFloat32.set(paramRowList[i], i * 128);
      renderer.updateParamRows(paramFloat32);
    }
    // Deferred glyph atlas upload happens inside the timed mountIR call (boot only created a 1x1
    // blank glyph texture; atlas content is never prewarmed at boot). A subsequent mount that
    // lazily baked new glyph cells sub-uploads only those pending cells.
    let glyphAtlasUploadMsThisMount = 0;
    if (glyphAtlasState.built && glyphAtlasState.canvas && !renderer.headless && !glyphAtlasState.uploadedToRenderer) {
      const tGlyphUpload0 = performance.now();
      const uploaded = uploadGlyphAtlasToRenderer(renderer, sharedGlyphTexture, glyphAtlasState.canvas);
      if (uploaded) {
        glyphAtlasState.uploadedToRenderer = true;
        glyphAtlasState.pendingUploadSlots = [];
        glyphAtlasUploadMsThisMount = round6(performance.now() - tGlyphUpload0);
        glyphAtlasState.uploadMs = glyphAtlasUploadMsThisMount;
      }
    } else if (glyphAtlasState.pendingUploadSlots.length > 0) {
      const tGlyphUpload0 = performance.now();
      const uploaded = flushPendingGlyphUploads(renderer);
      if (uploaded) {
        glyphAtlasUploadMsThisMount = round6(performance.now() - tGlyphUpload0);
        glyphAtlasState.uploadMs = glyphAtlasUploadMsThisMount;
      }
    }

    const tAfterRendererInit = performance.now();
    const firstFrameSync = renderer.renderFrame('cold-mount-sync-first-frame', { syncGpu: false });
    const tAfterFirstFrame = performance.now();
    drawPlan.clearRuntimeDirtyForAll();

    // M328: one fused pass collects handles, per-template counts, part-kind
    // tallies and the inventory template manifest. Semantics are unchanged:
    // same keys in the same insertion order, same values, same caps.
    const handlesByKey = {};
    const handleRecords = [];
    const componentCountsByTemplate = {};
    let logicalNodes = 0;
    let prototypeTextBlocks = 0;
    let glyphInstances = 0;
    let vectorInstances = 0;
    for (let mi = 0; mi < mounted.length; mi += 1) {
      const m = mounted[mi];
      const comp = m.component;
      handlesByKey[comp.key] = m.handle;
      if (handleRecords.length < 50) {
        handleRecords.push({
          key: comp.key,
          slotId: m.handle.slotId,
          templateName: comp.templateName,
          poolInstanceCount: comp.poolSlots.length,
        });
      }
      componentCountsByTemplate[comp.templateName] = (componentCountsByTemplate[comp.templateName] || 0) + 1;
      logicalNodes += comp.compiled.nodes.length;
      for (const parts of comp.nodeParts.values()) {
        for (let pi = 0; pi < parts.length; pi += 1) {
          const kindLabel = parts[pi].kindLabel;
          if (kindLabel === 'glyph') glyphInstances += 1;
          else vectorInstances += 1;
          if (kindLabel === 'prototypeTextBlock') prototypeTextBlocks += 1;
        }
      }
    }
    // M328-R2: rebuilt per mount from the live bundle (see the cache-removal
    // note at the NO_TRAJECTORY sentinel). Fresh row objects per mount keep the old
    // mutation-isolation contract: mutating a returned inventory cannot
    // pollute a later mount, and a caller-mutated reused bundle is honored.
    const templateManifestRows = bundle.order.map((name) => ({
      name,
      templateId: bundle.templates[name].templateId,
      componentShapeKey: bundle.templates[name].componentShapeKey,
      skeletonElementCount: bundle.templates[name].runtimeTemplate.skeletonElementCount,
    }));

    apiState.runtime = runtime;
    apiState.drawPlan = drawPlan;
    apiState.ownKernelController = ownController;
    apiState.renderer = renderer;
    apiState.handlesByKey = handlesByKey;
    apiState.currentInput = templateSpecOrAir1;
    apiState.currentInstancesData = instancesData;
    apiState.currentOptions = mountOptions;
    apiState.mountCallCount += 1;
    // M328: caller-owned input trajectory capture for independent oracle
    // checks (never read from runtime.store). Placement scalars and slot
    // values are copied at mount time exactly as the eager tail did; only
    // the trajectory object-tree wrapping is deferred to first read through
    // the enumerable lastInputTrajectory accessor (installed on first mount
    // so the pre-mount apiState shape is unchanged).
    // M328-R2: both slots are reset to NO_TRAJECTORY BEFORE capture, so if
    // captureInputTrajectory throws mid-tail (e.g. a caller level getter
    // that fails on its second read) the raw property and the snapshot read
    // back the partial/empty capture -- exactly the old eager loop, which
    // pre-wrote {} and filled it in place -- instead of the previous
    // mount's stale trajectory or undefined. The accessor is reinstalled
    // unless the OWN property already is our accessor (pre-mount data
    // property or a caller-deleted property both get replaced, mirroring
    // the old unconditional data-property assignment).
    // M328-R3: reinstall unless the own property is still OUR accessor
    // (identified by getter identity). A caller data property must be
    // replaced; a caller accessor (get+set) must keep serving reads/writes
    // through the caller's functions, so the capture lands via assignment --
    // which also reproduces base's TypeError on a getter-only accessor.
    // Reset the closure slots FIRST: on our own accessor the raw read must
    // never expose the previous mount's trajectory mid-capture, and on a
    // caller accessor the assignment below must not matter (the reset is
    // the closure's own state). Base's eager `= {}` pre-write happens at
    // the same point for the caller-owned branches.
    cachedTrajectory = NO_TRAJECTORY;
    let useCallerOwnedRoute = false;
    if (!isOwnTrajectoryAccessor()) {
      if (trajectoryGetter === null) {
        trajectoryGetter = () => readLastInputTrajectory();
        // M328-R5: symmetric self-disarm (the getter disarms in
        // readLastInputTrajectory when the setter half is replaced). A
        // caller defineProperty({get}) over our accessor keeps OUR setter
        // ({get: caller, set: ours}); base's data property merges to
        // {get: caller, set: undefined} and writes throw its only-a-getter
        // TypeError. Writing through the retained setter while the getter
        // half is no longer ours must throw the same message instead of
        // silently caching the value -- including the non-configurable
        // merge, where the strip below cannot run and this check is the
        // only barrier before caller-owned capture would write entries
        // into the getter's returned object.
        trajectorySetter = (v) => {
          const ownDesc = Object.getOwnPropertyDescriptor(apiState, 'lastInputTrajectory');
          if (!ownDesc || ownDesc.get !== trajectoryGetter) {
            throw new TypeError("Cannot set property lastInputTrajectory of #<Object> which has only a getter");
          }
          cachedTrajectory = { value: v };
          pendingTrajectory = NO_TRAJECTORY;
        };
      }
      // M328-R4: an own property counts as caller-owned when it is not our
      // untouched accessor -- a data descriptor ('value' in desc) or an
      // accessor descriptor ('get'/'set' in desc), including setter-only
      // forms all three typeof-get sniffed checks missed. `in` also catches
      // {get: undefined} merges, not just `typeof get === 'function'`.
      const existingTrajDesc = Object.getOwnPropertyDescriptor(apiState, 'lastInputTrajectory');
      const callerOwned = Boolean(existingTrajDesc && ('value' in existingTrajDesc || 'get' in existingTrajDesc || 'set' in existingTrajDesc));
      if (callerOwned) {
        useCallerOwnedRoute = true;
        // Retained-ours strips (base data property has no get/set to merge):
        // DPP({get}) over our accessor keeps OUR setter -- undefined and let
        // the assignment hit a true getter-only descriptor with base's exact
        // TypeError. DPP({set}) over our accessor keeps OUR getter -- restore
        // {get: undefined, set: caller} so reads/snapshot match base before
        // the same assignment path. Only when configurable allows the strip;
        // a non-configurable merged accessor is left as-is (the strip itself
        // would throw Cannot redefine instead) and the assignment below
        // reaches our setter, which self-disarms with base's only-a-getter
        // TypeError (M328-R5). Strips preserve the merged enumerable flag.
        if (existingTrajDesc.configurable && existingTrajDesc.set === trajectorySetter && existingTrajDesc.get !== trajectoryGetter) {
          Object.defineProperty(apiState, 'lastInputTrajectory', {
            configurable: true, enumerable: existingTrajDesc.enumerable,
            get: existingTrajDesc.get, set: undefined,
          });
        } else if (existingTrajDesc.configurable && existingTrajDesc.get === trajectoryGetter && existingTrajDesc.set !== trajectorySetter) {
          Object.defineProperty(apiState, 'lastInputTrajectory', {
            configurable: true, enumerable: existingTrajDesc.enumerable,
            get: undefined, set: existingTrajDesc.set,
          });
        }
        // Base eager assignment `apiState.lastInputTrajectory = {}`: writable
        // data properties succeed in place (non-configurable writable too,
        // enumerable/writable flags preserved); accessor setters are called;
        // getter-only / read-only / non-extensible failures surface with
        // base's exact messages. Our retained setter (merged case) is gone
        // by the strips above when configurable, and self-disarms (M328-R5)
        // with the same only-a-getter TypeError when it is not, so no
        // closure state is disturbed here. (A present descriptor always has
        // 'value' or 'get'/'set', so callerOwned above already covers every
        // own-property form; the else install branch is the no-own-property
        // case only.)
        apiState.lastInputTrajectory = {};
      } else {
        // No own property (first mount / caller `delete`): try the plain
        // assignment first so a non-extensible apiState fails with base's
        // "Cannot add property" message instead of defineProperty's
        // "Cannot define property", then install our accessor over the fresh
        // data property. A setter on the prototype chain (if any) has run
        // and is made whole by the accessor install + the reset above.
        apiState.lastInputTrajectory = {};
        Object.defineProperty(apiState, 'lastInputTrajectory', {
          configurable: true,
          enumerable: true,
          get: trajectoryGetter,
          set: trajectorySetter,
        });
      }
    }
    // Publish the live (initially empty) capture BEFORE filling it: if the
    // capture throws mid-tail the already-pushed entries stay exposed --
    // exactly the old eager loop, which wrote each entry into the fresh {}
    // as it went and left the partial entries behind on failure.
    pendingTrajectory = [];
    // M328-R3: while the own property is caller-owned (their accessor, or a
    // non-configurable data property we could not replace), route each
    // capture entry through the public property exactly as base wrote into
    // the fresh {} -- entry by entry, interleaved with the slot reads, so
    // partial writes and getter observation order match base. On our own
    // accessor the raw read already builds from pendingTrajectory.
    // M328-R4: trust the install decision over a fresh identity re-check.
    // A caller accessor/meta-merged descriptor (e.g. ours stripped to
    // {get: undefined, set: caller}) does not pass isOwnTrajectoryAccessor,
    // and a caller getter fired during capture could redefine the property
    // mid-loop -- the route chosen at install time stays authoritative,
    // exactly like base kept writing into its {} binding for the whole loop.
    if (!useCallerOwnedRoute) {
      captureInputTrajectory(mounted, instancesData, pendingTrajectory);
    } else {
      captureInputTrajectory(mounted, instancesData, pendingTrajectory, (entry, entryTarget) => {
        entryTarget[entry.key] = {
          placement: { key: entry.key, x: entry.x, y: entry.y, offsetX: entry.offsetX, offsetY: entry.offsetY },
          logicalValues: entry.logicalValues,
        };
      });
    }
    renderer.state.lastFrame = null;
    renderer.state.firstFrame = null;
    renderer.state.frameHistory.length = 0;
    apiState.current = {
      mountedAt: new Date().toISOString(),
      mountTiming: {
        timingStart: 'mountIR-invocation',
        coldTemplateState: 'fresh-normalizeBundle-inside-mountIR (no boot-time target template compile/cache)',
        syncTotalMs: round6(tAfterFirstFrame - t0),
        normalizeMs: round6(tAfterNormalize - t0),
        runtimeAndTemplatePrepMs: round6(tBeforeMount - tAfterNormalize),
        mountInstancesMs: round6(tAfterMount - tBeforeMount),
        subSegmentsMs: buildMountSubSegments(ownController, glyphAtlasThisMount),
        gpuParamUploadMs: round6(tAfterRendererInit - tBeforeGpu),
        glyphAtlasBuildMs: round6(glyphAtlasThisMount.buildMs),
        glyphAtlasUploadMs: glyphAtlasUploadMsThisMount,
        glyphAtlasBuiltThisMount: glyphAtlasThisMount.builtNow,
        glyphAtlasSubsetGlyphCountThisMount: glyphAtlasThisMount.subsetGlyphCount !== undefined ? glyphAtlasThisMount.subsetGlyphCount : null,
        glyphAtlasSupplementalBakeMeasureTextCallsThisMount: glyphAtlasThisMount.supplementalBakeMeasureTextCalls || 0,
        glyphAtlasAdvanceSourceStatus: atlasAdvanceSourceState.status,
        glyphAtlasAdvanceSourceCallsThisMount: glyphAtlasThisMount.advanceSourceCalls || 0,
        glyphAtlasBakedGlyphCountTotal: glyphAtlasState.bakedGlyphCount || 0,
        gpuInstanceBufferAllocMs,
        gpuInstanceBufferAllocatedThisMount: Boolean(gpuInstanceBufferAlloc),
        gpuInstanceBufferCapacity: gpuInstanceBufferAlloc ? gpuInstanceBufferAlloc.capacity : null,
        gpuInstanceBufferBytes: gpuInstanceBufferAlloc ? gpuInstanceBufferAlloc.bytes : null,
        gpuInstanceBufferAllocationDeferredFromBoot: true,
        gpuParamTextureAllocatedThisMount: Boolean(gpuParamTextureAlloc),
        gpuParamTextureRows: gpuParamTextureAlloc ? gpuParamTextureAlloc.rows : null,
        firstFrameSubmitMs: round6(tAfterFirstFrame - tAfterRendererInit),
        firstFrameSubmitMsInRenderer: firstFrameSync.frameMs,
        sharedGpuPipelineInitMsOnceAtPageBoot: round6(sharedGpuInitMs),
        bootPrewarmMs: bootPrewarmRecord && typeof bootPrewarmRecord.bootPrewarmMs === 'number' ? bootPrewarmRecord.bootPrewarmMs : null,
        bootPrewarmIncludedInSyncMs: false,
        gpuPipelinePreInitialized: true,
        note: 'Engine-level boot prewarm (WebGL2 context + program/VAO shell/static quad VBO/1x1 blank param+glyph textures) initialized once per page before any mountIR call and disclosed separately as bootPrewarmMs (NOT counted in the 20ms cold-mount gate). mountIR timing starts at this invocation with cold template state: it compiles target template slots, builds drawPlan/pool, mounts instances (own-kernel mount/audit_step), allocates the target-capacity GPU instance buffer + instance VAO attributes + 32-row param table texture (ensureInstanceBuffer/ensureParamTexture), builds/upload the glyph atlas on first mount, uploads instance VBO/params and submits 1 real first frame without hidden gl.finish.'
      },
      firstFrame: firstFrameSync,
      componentCountsByTemplate,
      inventory: {
        componentCount: mounted.length,
        logicalNodes,
        vecInstanceCount: drawPlan.pool.slotCount,
        packedSlotCount: drawPlan.pool.order.length,
        vectorInstances,
        glyphInstances,
        prototypeTextBlocks,
        drawSegmentsInitial: drawPlan.drawSegments.length,
        templateCount: bundle.order.length,
        templates: templateManifestRows,
      },
      kernelPathEvidence: {
        wasmInstantiateCallsDuringMountIR: activeKernelProbe.wasmInstantiateCalls + activeKernelProbe.wasmInstantiateStreamingCalls - kernelBefore,
        measureTextCallsDuringMountIR: measureTextProbe ? measureTextProbe.count - measureBefore : null,
        measureTextCallsDuringMountIRExcludingGlyphAtlasBake: measureTextProbe
          ? (measureTextProbe.count - measureBefore) - glyphAtlasThisMount.bakeMeasureTextCalls
          : null,
        glyphAtlasBakedThisMount: glyphAtlasThisMount.builtNow,
        glyphAtlasBuildMsThisMount: round6(glyphAtlasThisMount.buildMs),
        glyphAtlasBakeMeasureTextCallsDuringMountIR: glyphAtlasThisMount.bakeMeasureTextCalls,
        glyphAtlasMeasureTextCallsBakeTotal: glyphAtlasState.bakeMeasureTextCalls,
        glyphAtlasSubsetBake: glyphAtlasState.subsetBake === true,
        glyphAtlasInitialSubsetGlyphCount: glyphAtlasState.initialSubsetGlyphCount,
        glyphAtlasInitialBakeMeasureTextCalls: glyphAtlasState.initialBakeMeasureTextCalls,
        glyphAtlasSubsetGlyphCountThisMount: glyphAtlasThisMount.subsetGlyphCount !== undefined ? glyphAtlasThisMount.subsetGlyphCount : null,
        glyphAtlasSupplementalBakeMeasureTextCallsThisMount: glyphAtlasThisMount.supplementalBakeMeasureTextCalls || 0,
        glyphAtlasLazyBakeMeasureTextCallsTotal: glyphAtlasState.lazyBakeMeasureTextCalls,
        glyphAtlasLazyBakedGlyphCountTotal: glyphAtlasState.lazyBakedGlyphCount,
        glyphAtlasBakedGlyphCountTotal: glyphAtlasState.bakedGlyphCount || 0,
        glyphAtlasWidth: glyphAtlasState.canvas ? glyphAtlasState.canvas.width : null,
        glyphAtlasHeight: glyphAtlasState.canvas ? glyphAtlasState.canvas.height : null,
        glyphAtlasNativePageCount: glyphAtlasState.nativePlan && glyphAtlasState.nativePlan.ok ? Math.max(0, glyphAtlasState.nativePlan.maxPageIndex || 0) : 0,
        glyphAtlasMaxTextureSize: glyphAtlasState.maxTextureSize,
        glyphAtlasNativePlanClampedByMaxTextureSize: Boolean(glyphAtlasState.nativePlan && glyphAtlasState.nativePlan.clampedByMaxTextureSize),
        glyphAtlasNativePlanDisabledReason: glyphAtlasState.nativePlan && glyphAtlasState.nativePlan.disabledReason ? glyphAtlasState.nativePlan.disabledReason : null,
        glyphAtlasAdvanceSourceStatus: atlasAdvanceSourceState.status,
        glyphAtlasAdvanceSourceOrigin: atlasAdvanceSourceState.origin,
        glyphAtlasAdvanceSourceKind: atlasAdvanceSourceState.kind,
        glyphAtlasAdvanceSourceReason: atlasAdvanceSourceState.reason,
        glyphAtlasAdvanceSourceCallsTotal: (glyphMetrics && glyphMetrics.advanceSourceCallsAtBuild) || 0,
        glyphAtlasTotalGlyphCount: ATLAS_GLYPH_COUNT,
        runtimeMetricsAfterMount: runtime.snapshotMetrics(),
        kernelMode,
        ownKernel: ownController ? {
          treeKey: ownController.treeKey,
          kernelBoxCount: ownController.lastKernelResult ? ownController.lastKernelResult.boxCount : 0,
          kernelStatus: ownController.lastKernelResult ? ownController.lastKernelResult.status : null,
          kernelCounters: ownController.getKernelCounters(),
        } : null,
      },
      handlesByKey: Object.keys(handlesByKey),
      handleRecords,
      glInfo: renderer.gpuInfo,
      contextAttributes: renderer.contextAttributes,
      resolvedFromAir1: isAir1Source(templateSpecOrAir1),
      kernelMode,
      viewport: { cssWidth: renderer.cssWidth, cssHeight: renderer.cssHeight, dpr, backingWidth: currentCanvas ? currentCanvas.width : Math.round(renderer.cssWidth * dpr), backingHeight: currentCanvas ? currentCanvas.height : Math.round(renderer.cssHeight * dpr) },
    };

    return {
      ok: true,
      handleCount: mounted.length,
      handlesByKey,
      handles: mounted.map((m) => m.handle),
      info: apiState.current,
    };
  }
  function bakeGlyphsForTextValue(value) {
    if (typeof value !== 'string' || !value) return { bakedNow: false, bakedSlots: [], pageCells: [], bakeMeasureTextCalls: 0 };
    return bakeMissingGlyphsNow(collectTextGlyphCodePoints(value), apiState.renderer);
  }

  function collectPatchTextCodePoints(patch) {
    const used = new Set();
    const addText = (value) => {
      if (typeof value !== 'string' || !value) return;
      for (const cp of collectTextGlyphCodePoints(value)) used.add(cp);
    };
    const addBundleText = (bundle) => {
      if (bundle && typeof bundle === 'object' && typeof bundle.text === 'string') addText(bundle.text);
    };
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      addText(node.text);
      // own-kernel-session/bridge accept three text carriers on a node: text, textBundle, bundle.
      addBundleText(node.textBundle);
      addBundleText(node.bundle);
      if (Array.isArray(node.children)) for (const child of node.children) visit(child);
    };
    if (Array.isArray(patch)) {
      // Array-form patch: applyLayoutPatch([{ key, text }]) — same node shapes as patch.nodes.
      for (const node of patch) visit(node);
    } else if (patch && typeof patch === 'object') {
      if (Array.isArray(patch.nodes)) for (const node of patch.nodes) visit(node);
      if (Array.isArray(patch.setTextByNodeKey)) {
        for (const entry of patch.setTextByNodeKey) {
          if (entry && typeof entry === 'object') {
            addText(entry.text !== undefined && entry.text !== null ? String(entry.text) : undefined);
            addBundleText(entry.textBundle);
            addBundleText(entry.bundle);
          }
        }
      }
      if (Array.isArray(patch.addComponents)) {
        for (const comp of patch.addComponents) {
          if (comp && typeof comp === 'object' && comp.slots && typeof comp.slots === 'object') {
            for (const v of Object.values(comp.slots)) addText(v);
          }
          if (comp && Array.isArray(comp.nodes)) for (const node of comp.nodes) visit(node);
        }
      }
      if (Array.isArray(patch.ops)) {
        for (const op of patch.ops) {
          if (!op || typeof op !== 'object') continue;
          addText(op.text);
          addText(op.value);
          addBundleText(op.textBundle);
          addBundleText(op.bundle);
          // InsertNode carries its node under record/node (own-kernel-bridge upsert path).
          visit(op.record);
          visit(op.node);
        }
      }
    }
    return used;
  }

  function updateSlot(handleOrKey, slotName, value) {
    if (!apiState.drawPlan) throw new Error('updateSlot called before mountIR');
    // M262-R2: disposed own-rust check first, so a disposed controller refuses before any lazy bake
    // spends measureText calls on a write that will never happen.
    if (isOwnRust) {
      if (apiState.ownKernelDisposed || !apiState.ownKernelController) {
        throw new Error('updateSlot: own-rust kernel controller is disposed; refusing silent prototype draw-plan fallback');
      }
      if (apiState.ownKernelController._disposed) {
        throw new Error('updateSlot: own-rust kernel controller is disposed; refusing silent prototype draw-plan fallback');
      }
    }
    // M262: a text value containing a glyph not yet baked lazily bakes exactly those cells
    // (one measureText each, honestly counted) and sub-uploads them before the slot write, so
    // already-baked L1 updates keep measureText=0 and no blank cell is ever sampled.
    const lazyBake = typeof value === 'string' ? bakeGlyphsForTextValue(value) : { bakedNow: false, bakedSlots: [], pageCells: [], bakeMeasureTextCalls: 0 };
    apiState.updateCallCount += 1;
    const key = typeof handleOrKey === 'string' ? handleOrKey : `slotId:${handleOrKey && handleOrKey.slotId}`;
    let resolved = handleOrKey;
    if (typeof resolved === 'string' && apiState.handlesByKey[resolved]) resolved = apiState.handlesByKey[resolved];
    else if (resolved && resolved.__handleKey && apiState.handlesByKey[resolved.__handleKey]) resolved = apiState.handlesByKey[resolved.__handleKey];
    void key;
    const result = apiState.drawPlan.updateSlot(resolved, slotName, value);
    if (result && typeof result === 'object' && lazyBake.bakedNow) {
      result.glyphAtlasLazyBakeMeasureTextCalls = lazyBake.bakeMeasureTextCalls;
      result.glyphAtlasLazyBakedSlots = lazyBake.bakedSlots.slice();
      if (lazyBake.pageCells && lazyBake.pageCells.length > 0) {
        result.glyphAtlasLazyBakedPageCells = lazyBake.pageCells.slice();
      }
    }
    return result;
  }

  function resolveHandle(handleOrKey) {
    if (typeof handleOrKey === 'string' && apiState.handlesByKey[handleOrKey]) return apiState.handlesByKey[handleOrKey];
    return handleOrKey;
  }

  function runNextRafFrame(reason) {
    return new Promise((resolve) => {
      requestAnimationFrame((ts) => {
        const f = apiState.renderer.renderFrame(reason, { syncGpu: false, rafTimestamp: ts });
        resolve(f);
      });
    });
  }

  async function runColdMountScenario(scenarioOptions = {}) {
    // Freeze component set: 1 deckShell + 22 cardTile + 1 battleHud + 5 handCard
    const deckBundle = createDeckBundle();
    const hudBundle = createHudBundle();
    const fullBundle = createFullSceneBundle();
    void deckBundle;
    void hudBundle;

    const shellInst = buildDeckShellInstances();
    const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
    // Place 22 cards in scrollable list starting inside deck viewport (row height 132).
    cardInst.forEach((c, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      c.x = 22 + col * 122;
      c.y = DECK_VIEWPORT.y + 8 + row * 136;
      c.slots = { level: String(10 + (i % 5)), progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100, selected: i === 2 };
    });
    const hudInst = buildHudInstances({ handCount: 5 });
    // Offset hand cards into bottom area (already y=654), HUD occupies top 84px + bottom elixir.
    const instances = [...shellInst, ...cardInst, ...hudInst];

    // Wake compositor with 2 warmup rAF frames before cold component mount so headless SwiftShader
    // compositor startup latency (~2s first frame) is NOT conflated with component mount latency.
    for (let w = 0; w < 2; w += 1) {
      await new Promise((resolve) => requestAnimationFrame((ts) => {
        apiState.renderer.renderFrame("pre-cold-compositor-warmup", { syncGpu: false, rafTimestamp: ts });
        resolve();
      }));
    }
    // Cold mount: component instances are fresh (newly created runtime + drawPlan + instances),
    // mounted synchronously in one JS task after compositor warmup. fullBundle is the raw template
    // spec (not compiled at boot); normalize/template compile happens inside the timed mountIR call.
    // Engine-level boot prewarm already completed before tTrigger and is disclosed separately.
    const bootPrewarmAtColdMount = bootPrewarmRecord;
    const tTrigger = performance.now();
    const mountRes = mountIR(fullBundle, instances, { dpr: window.devicePixelRatio || 1 });
    const tAfterMountSync = performance.now();

    // rAF frame window after mount: measure engine frameMs (renderer loop inside rAF)
    // + row.t to first rAF callback frame + wallToSettled per docs/06 §2.3.
    const rafWindowFrames = scenarioOptions.rafWindowFrames || 24;
    const frameSamples = [];
    let firstValidRafPerf = null;
    const rafCallbackEndTimes = [];
    let stableStreak = 0;
    let settledWallMs = null;
    let prevSignature = '';
    let peakFrameMs = 0;
    let glFinishFrame = null;

    await new Promise((resolve) => {
      function tick(ts) {
        const cbStart = performance.now();
        const f = apiState.renderer.renderFrame('cold-mount-raf-window', { syncGpu: false, rafTimestamp: ts });
        const cbEnd = performance.now();
        rafCallbackEndTimes.push(cbEnd);
        frameSamples.push({
          rafIntervalMs: f.rafIntervalMs,
          frameMs: f.frameMs,
          drawMs: f.drawMs,
          drawCallsTotal: f.drawCallsTotal,
          bufferSubDataCalls: f.bufferSubDataCalls,
          bufferSubDataBytes: f.bufferSubDataBytes,
          callbackJsMs: round6(cbEnd - cbStart),
        });
        if (f.frameMs > peakFrameMs) peakFrameMs = f.frameMs;
        if (firstValidRafPerf === null) {
          firstValidRafPerf = cbEnd;
        }
        const sig = `${f.instancesDrawn}|${f.bufferSubDataBytes}|${f.drawCallsTotal}`;
        if (sig === prevSignature && f.bufferSubDataCalls === 0) stableStreak += 1;
        else stableStreak = 1;
        prevSignature = sig;
        // wallToSettled: business state mounted + >=3 stable rAF frames with 0 new uploads;
        // measured once by a separate terminal checkpoint with gl.finish().
        if (settledWallMs === null && stableStreak >= 4 && frameSamples.length >= 4) {
          const g0 = apiState.renderer.renderFrame('cold-mount-settled-checkpoint', { syncGpu: true, rafTimestamp: ts });
          settledWallMs = performance.now() - tTrigger;
          glFinishFrame = g0;
          resolve();
          return;
        }
        if (frameSamples.length >= rafWindowFrames) {
          const g0 = apiState.renderer.renderFrame('cold-mount-settled-checkpoint', { syncGpu: true, rafTimestamp: ts });
          settledWallMs = performance.now() - tTrigger;
          glFinishFrame = g0;
          resolve();
          return;
        }
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });

    const rafIntervals = frameSamples.map((s) => s.rafIntervalMs).filter((v) => typeof v === 'number');
    const coldFrameSamples = [mountRes.info.firstFrame.frameMs, ...frameSamples.map((s) => s.frameMs)];
    // row.t per docs/06 §3 trap 8: t0 before trigger to observed rAF callback (peak frame time).
    let peakIdx = 0;
    for (let i = 1; i < frameSamples.length; i += 1) {
      if (frameSamples[i].frameMs > frameSamples[peakIdx].frameMs) peakIdx = i;
    }
    const rowT = round6((rafCallbackEndTimes[peakIdx] !== undefined ? rafCallbackEndTimes[peakIdx] : tAfterMountSync) - tTrigger);

    const drawSegments = apiState.drawPlan.getDrawSegments();
    const drawCallsPerFrame = drawSegments.length;
    return {
      scenario: 'm1-cold-mount-prototype',
      preMountCompositorWarmupRafFrames: 2,
      templateBundleId: fullBundle.bundleId,
      inventory: mountRes.info.inventory,
      mountTiming: mountRes.info.mountTiming,
      templateState: 'cold-fresh',
      coldTemplateStateDefinition: 'target template bundle is normalized/compiled inside this mountIR call (no boot-time target template compile/cache)',
      coldSyncMs: round6(tAfterMountSync - tTrigger),
      coldSyncMsDefinition: 'performance.now() taken immediately before window.mountIR(fullBundle, instances) invocation (tTrigger) to immediately after it returns (tAfterMountSync); includes target template normalize/compile, runtime+drawPlan+pool construction, own-kernel mountTree/audit_step, drawPlan mount, first-mount glyph atlas build/upload, GPU param upload and synchronous first-frame submit; excludes engine-level boot prewarm (bootPrewarmMs, disclosed separately, NOT counted in the 20ms cold-mount gate)',
      bootPrewarm: bootPrewarmAtColdMount,
      bootPrewarmIncludedInSyncMs: false,
      firstFrameMsAfterMount: mountRes.info.firstFrame.frameMs,
      firstFrameSubmitMsMeasured: mountRes.info.mountTiming.firstFrameSubmitMs,
      peakFrameMsWindow: Math.max(mountRes.info.firstFrame.frameMs, peakFrameMs),
      peakFrameMsRafOnly: peakFrameMs,
      frameMsSamplesWithFirstFrame: coldFrameSamples.map((v) => round6(v)),
      frameMsSamplesRafOnly: frameSamples.map((s) => round6(s.frameMs)),
      frameMsStatsRafWindow: summarizeStats(frameSamples.map((s) => s.frameMs)),
      drawMsStatsRafWindow: summarizeStats(frameSamples.map((s) => s.drawMs)),
      frameIntervalStatsMs: summarizeStats(rafIntervals),
      longFramesGt25ms: rafIntervals.filter((v) => v > 25).length,
      longFramesGt40ms: rafIntervals.filter((v) => v > 40).length,
      rowT,
      rowTDefinition: 'tTrigger before mountIR -> performance.now() at end of rAF callback carrying peak frameMs (includes rAF alignment)',
      rowTToFirstRafCallbackMs: firstValidRafPerf !== null ? round6(firstValidRafPerf - tTrigger) : null,
      wallToSettled: settledWallMs,
      wallToSettledDefinition: 'performance.now() - tTrigger at checkpoint after >=4 consecutive rAF frames with 0 bufferSubData uploads and matching instance/draw signature, confirmed by gl.finish() once (docs/06 §2.3)',
      settledGlFinishFrameMs: glFinishFrame ? glFinishFrame.frameMs : null,
      drawCallsPerSteadyFrame: drawCallsPerFrame,
      expectedDrawCallsPerSteadyFrame: drawSegments.length,
      steadyFrame: frameSamples[frameSamples.length - 1] || null,
      steadyGlFinishFrame: glFinishFrame,
      drawSegments: drawSegments.map((s) => ({ scissorId: s.scissorId, firstInstance: s.firstInstance, count: s.count })),
      kernelPathEvidence: mountRes.info.kernelPathEvidence,
      handlesSample: {
        shell: mountRes.handlesByKey.shell ? mountRes.handlesByKey.shell.slotId : null,
        hud: mountRes.handlesByKey.hud ? mountRes.handlesByKey.hud.slotId : null,
        card0: mountRes.handlesByKey['card-0'] ? mountRes.handlesByKey['card-0'].slotId : null,
      },
    };
  }

  async function runHudL1BurstScenario(burstOptions = {}) {
    const N = burstOptions.iterations || 600;
    const K = burstOptions.batchSize || 100;
    const repetitions = burstOptions.repetitions || 7;
    const hudBundle = createHudBundle();
    const hudInst = buildHudInstances({ handCount: 5 });
    // Use a battle HUD prototype where timer/elixir slots are L1 numeric text slots.
    const mountRes = mountIR(hudBundle, hudInst, { dpr: window.devicePixelRatio || 1 });
    // M262: the burst drives timer/elixir slots directly through drawPlan.updateSlot, bypassing
    // the page-level lazy bake. Pre-bake the burst character pool (digits + colon) here — after
    // mount, before the measured window — so the burst itself stays at measureText=0 with every
    // sampled cell already rasterized. Any bake performed is counted in glyphAtlasState.
    bakeMissingGlyphsNow(collectTextGlyphCodePoints('0123456789:'), apiState.renderer);
    await runNextRafFrame('hud-burst-warmup');
    await runNextRafFrame('hud-burst-warmup');

    const hudHandle = mountRes.handlesByKey.hud;
    const runtime = apiState.runtime;
    const drawPlan = apiState.drawPlan;
    const probe = window.__mountIRMeasureTextProbe;

    // Ensure COOP/COEP header status recorded from response headers (runner captures via CDP or fetch HEAD).
    const crossOriginIsolatedFlag = typeof crossOriginIsolated !== 'undefined' ? crossOriginIsolated : false;

    // Probe performance.now() resolution by spinning for smallest positive delta.
    let minPositiveDelta = Infinity;
    let prevT = performance.now();
    for (let i = 0; i < 200000; i += 1) {
      const t = performance.now();
      const d = t - prevT;
      if (d > 0 && d < minPositiveDelta) minPositiveDelta = d;
      if (t !== prevT) prevT = t;
    }

    const metricsBeforeBurst = runtime.snapshotMetrics();
    const kernelBefore = activeKernelProbe.kernelStepCalls;
    const measureBefore = probe ? probe.count : 0;
    const lazyBakeMeasureTextCallsBeforeBurst = glyphAtlasState.lazyBakeMeasureTextCalls;
    const perFrameBurst = [];
    // Own-rust kernel evidence (M243): when kernelMode is 'own-rust' the page actually loads the own
    // audit_layout_kernel.wasm, which exports audit_step (not kernel_step), so the wrapper probe above
    // cannot see its calls. Capture real own-kernel controller counters around the 600 L1 burst instead.
    const ownCtrl = apiState.ownKernelController || null;
    const ownKernelCallSum = (c) => (c ? (c.updateDeltaCalls || 0) + (c.auditStepCalls || 0) + (c.mountTreeCalls || 0) : null);
    const ownKernelBefore = ownCtrl ? ownCtrl.getKernelCounters() : null;

    // Continuous 600 updates: one update per rAF (mission primary trajectory: 每次 rAF 一次).
    // Use a 5-character string pool ('10:00' style fixed length or '0:59' -> fixed maxChars=4 for timer).
    const formatTimer = (totalSeconds) => {
      const s = ((Math.floor(totalSeconds) % 60) + 60) % 60;
      const m = Math.floor(totalSeconds / 60);
      return `${m}:${s < 10 ? `0${s}` : s}`;
    };

    for (let i = 0; i < N; i += 1) {
      const frame = await new Promise((resolve) => {
        requestAnimationFrame((ts) => {
          const mBefore = probe ? probe.count : 0;
          const kBefore = activeKernelProbe.kernelStepCalls;
          const kOwnBefore = ownCtrl ? ownKernelCallSum(ownCtrl.getKernelCounters()) : null;
          const fBefore = runtime.snapshotMetrics().tierCounts;
          const text = formatTimer(120 - (i % 120));
          const elixir = (i % 11);
          const u0 = performance.now();
          const r1 = drawPlan.updateSlot(hudHandle, 'timer', text);
          const r2 = drawPlan.updateSlot(hudHandle, 'elixirValue', String(elixir));
          const u1 = performance.now();
          const kOwnAfter = ownCtrl ? ownKernelCallSum(ownCtrl.getKernelCounters()) : null;
          const fAfter = runtime.snapshotMetrics().tierCounts;
          const f = apiState.renderer.renderFrame('hud-l1-burst-raf', { syncGpu: false, rafTimestamp: ts });
          resolve({
            i,
            tier1Timer: r1.tier === 1,
            tier1Elixir: r2.tier === 1,
            tier: r1.tier,
            ownKernelCallsDelta: ownCtrl ? kOwnAfter - kOwnBefore : null,
            kernelDelta: activeKernelProbe.kernelStepCalls - kBefore,
            measureTextDelta: (probe ? probe.count : 0) - mBefore,
            cascadeVisitedNodesDelta: (fAfter.cascadeVisitedNodes || 0) - (fBefore.cascadeVisitedNodes || 0),
            kernelStepsMetricsDelta: fAfter.kernelSteps - fBefore.kernelSteps,
            twoSlotUpdateCpuMs: round6(u1 - u0),
            frameMs: f.frameMs,
            drawMs: f.drawMs,
            drawCallsTotal: f.drawCallsTotal,
            bufferSubDataCalls: f.bufferSubDataCalls,
            bufferSubDataBytes: f.bufferSubDataBytes,
            instancesDrawn: f.instancesDrawn,
          });
        });
      });
      perFrameBurst.push(frame);
    }

    const metricsAfterBurstLoop = runtime.snapshotMetrics();
    const ownKernelAfter600 = ownCtrl ? ownCtrl.getKernelCounters() : null;
    const burst600TierCountsDelta = {};
    for (const key of ['l1', 'l2', 'l3', 'patchSlots', 'kernelSteps', 'measureTextCalls', 'pinnedComponents', 'circuitOpened', 'fullTreeScans']) {
      burst600TierCountsDelta[key] = (metricsAfterBurstLoop.tierCounts[key] || 0) - (metricsBeforeBurst.tierCounts[key] || 0);
    }

    // Batch amortized timing: K=100 synchronous consecutive updates inside one synchronous task.
    const ownKernelBeforeBatchK100 = ownCtrl ? ownCtrl.getKernelCounters() : null;
    const batchRuns = [];
    const timerTexts = ['2:00', '1:59', '1:58', '1:57', '1:56', '1:55', '1:54', '1:53'];
    for (let r = 0; r < repetitions; r += 1) {
      await new Promise((res) => requestAnimationFrame(res));
      const mBefore = probe ? probe.count : 0;
      const kBefore = activeKernelProbe.kernelStepCalls;
      const start = performance.now();
      for (let k = 0; k < K; k += 1) {
        // Alternate distinct string values so every update changes glyph content (no same-value skip).
        drawPlan.updateSlot(hudHandle, 'timer', timerTexts[(k + r) % timerTexts.length]);
      }
      const end = performance.now();
      const totalMs = end - start;
      batchRuns.push({
        repetition: r,
        K,
        totalMs: round6(totalMs),
        amortizedPerSlotMs: totalMs / K,
        measureTextDelta: (probe ? probe.count : 0) - mBefore,
        kernelStepDelta: activeKernelProbe.kernelStepCalls - kBefore,
      });
    }

    const ownKernelAfterBatchK100 = ownCtrl ? ownCtrl.getKernelCounters() : null;

    // Extended calibration batch K=1000: amortizes 0.1ms timer quantum to <0.0001ms per slot.
    const batchK1000Runs = [];
    const K_LONG = 1000;
    for (let r = 0; r < 5; r += 1) {
      await new Promise((res) => requestAnimationFrame(res));
      const start = performance.now();
      for (let k = 0; k < K_LONG; k += 1) {
        drawPlan.updateSlot(hudHandle, "timer", timerTexts[(k + r) % timerTexts.length]);
      }
      const end = performance.now();
      const totalMs = end - start;
      batchK1000Runs.push({ repetition: r, K: K_LONG, totalMs: round6(totalMs), amortizedPerSlotMs: totalMs / K_LONG });
    }

    const ownKernelAfterCalibrationK1000 = ownCtrl ? ownCtrl.getKernelCounters() : null;

    // A/B comparison: generic src/runtime slot wrappers path (options.genericRuntimePath=true).
    const genericBatchRuns = [];
    for (let r = 0; r < repetitions; r += 1) {
      drawPlan.clearRuntimeDirtyForAll();
      const start = performance.now();
      for (let k = 0; k < K; k += 1) {
        drawPlan.updateSlot(hudHandle, 'timer', timerTexts[(k + r) % timerTexts.length], { genericRuntimePath: true });
      }
      const end = performance.now();
      genericBatchRuns.push({ repetition: r, K, totalMs: round6(end - start), amortizedPerSlotMs: (end - start) / K });
    }
    drawPlan.clearRuntimeDirtyForAll();
    // Control calibration: pure Float32Array write of same byte size to compare overhead baseline.
    const controlRuns = [];
    const targetArr = new Float32Array(64);
    for (let r = 0; r < repetitions; r += 1) {
      const start = performance.now();
      for (let k = 0; k < K; k += 1) {
        targetArr[k & 63] = (k + r) * 0.5;
      }
      const end = performance.now();
      controlRuns.push({ totalMs: round6(end - start), amortizedPerWriteMs: (end - start) / K });
    }

    const afterBurst = runtime.snapshotMetrics();
    const tierDist = { l1: 0, other: 0 };
    for (const f of perFrameBurst) {
      if (f.tier === 1) tierDist.l1 += 1;
      else tierDist.other += 1;
    }
    const ownKernelEvidence = ownCtrl ? {
      kernelLoaded: true,
      source: 'own-kernel-controller counters (MountIRKernelBridge.snapshotCounters)',
      countersBefore600Burst: { ...ownKernelBefore },
      countersAfter600Burst: { ...ownKernelAfter600 },
      deltaDuring600Burst: ownCtrl.kernelCounterDelta(ownKernelBefore),
      totalCallsDuring600Burst: ownKernelCallSum(ownKernelAfter600) - ownKernelCallSum(ownKernelBefore),
      maxPerFrameCallsDelta: Math.max(0, ...perFrameBurst.map((f) => f.ownKernelCallsDelta || 0)),
      deltaDuringBatchK100: ownKernelAfterBatchK100 ? ownCtrl.kernelCounterDelta(ownKernelBeforeBatchK100) : null,
      deltaDuringCalibrationK1000: ownKernelAfterCalibrationK1000 ? ownCtrl.kernelCounterDelta(ownKernelAfterBatchK100) : null,
    } : null;

    return {
      scenario: 'm1-hud-l1-slot-burst',
      iterations: N,
      batchSizeK: K,
      batchRepetitions: repetitions,
      burst600TierCountsDelta,
      ownKernelEvidence,
      kernelModeAtPage: apiState.kernelMode,
      timerPrecision: {
        crossOriginIsolated: crossOriginIsolatedFlag,
        measuredMinPositiveDeltaMs: minPositiveDelta,
        note: crossOriginIsolatedFlag
          ? 'COOP/COEP crossOriginIsolated=true; batch amortized K=100 timing used to avoid single-sample quantization noise'
          : 'COOP/COEP crossOriginIsolated=false; performance.now() clamped (typically 0.1ms / 5us depending on browser); single-sample values are quantized, so judgement uses K=100 batch total/K across multiple repetitions',
      },
      burst600PerRaf: {
        slotsUpdatedTotal: perFrameBurst.length * 2,
        timerUpdates: perFrameBurst.length,
        elixirUpdates: perFrameBurst.length,
        tierDistributionPerTimerUpdate: tierDist,
        allTier1: tierDist.other === 0,
        kernelStepTotalDelta: perFrameBurst.reduce((a, f) => a + f.kernelDelta, 0),
        kernelStepsMetricsTotalDelta: perFrameBurst.reduce((a, f) => a + f.kernelStepsMetricsDelta, 0),
        measureTextTotalDelta: perFrameBurst.reduce((a, f) => a + f.measureTextDelta, 0),
        cascadeVisitedTotalDelta: perFrameBurst.reduce((a, f) => a + f.cascadeVisitedNodesDelta, 0),
        maxPerFrameKernelDelta: Math.max(...perFrameBurst.map((f) => f.kernelDelta)),
        maxPerFrameMeasureTextDelta: Math.max(...perFrameBurst.map((f) => f.measureTextDelta)),
        twoSlotUpdateCpuStatsMs: summarizeStats(perFrameBurst.map((f) => f.twoSlotUpdateCpuMs)),
        engineFrameMsStats: summarizeStats(perFrameBurst.map((f) => f.frameMs)),
        engineDrawMsStats: summarizeStats(perFrameBurst.map((f) => f.drawMs)),
        drawCallsStats: summarizeStats(perFrameBurst.map((f) => f.drawCallsTotal)),
        bufferSubDataCallsStats: summarizeStats(perFrameBurst.map((f) => f.bufferSubDataCalls)),
        bufferSubDataBytesStats: summarizeStats(perFrameBurst.map((f) => f.bufferSubDataBytes)),
        instancesDrawnStats: summarizeStats(perFrameBurst.map((f) => f.instancesDrawn)),
        first5Frames: perFrameBurst.slice(0, 5),
        last5Frames: perFrameBurst.slice(-5),
      },
      batchAmortizedK100: {
        runs: batchRuns,
        amortizedMsStats: summarizeStats(batchRuns.map((b) => b.amortizedPerSlotMs)),
        minTotalMs: Math.min(...batchRuns.map((b) => b.totalMs)),
        maxTotalMs: Math.max(...batchRuns.map((b) => b.totalMs)),
        meanTotalMs: round6(batchRuns.reduce((a, b) => a + b.totalMs, 0) / batchRuns.length),
        kernelStepTotalDelta: batchRuns.reduce((a, b) => a + b.kernelStepDelta, 0),
        measureTextTotalDelta: batchRuns.reduce((a, b) => a + b.measureTextDelta, 0),
        judgementThresholdMsPerSlot: 0.05,
        passUnder0_05ms: Math.max(...batchRuns.map((b) => b.amortizedPerSlotMs)) <= 0.05,
        meanPassUnder0_05ms: (batchRuns.reduce((a, b) => a + b.amortizedPerSlotMs, 0) / batchRuns.length) <= 0.05,
      },
      calibrationK1000: {
        runs: batchK1000Runs,
        amortizedMsStats: summarizeStats(batchK1000Runs.map((b) => b.amortizedPerSlotMs)),
        minTotalMs: Math.min(...batchK1000Runs.map((b) => b.totalMs)),
        meanTotalMs: round6(batchK1000Runs.reduce((a, b) => a + b.totalMs, 0) / batchK1000Runs.length),
        note: "K=1000 同步连续更新总墙钟 ÷ 1000（5 次重复），把 0.1ms 时钟量化摊薄到每槽 <0.0001ms",
      },
      genericRuntimeWrapperK100: {
        runs: genericBatchRuns,
        amortizedMsStats: summarizeStats(genericBatchRuns.map((b) => b.amortizedPerSlotMs)),
        note: '同一 MountDrawPlan 上 options.genericRuntimePath=true（走 src/runtime updateTextSlot + InstanceStore.writeSlotOps + DirtyTracker.snapshot）的 K=100 对照组',
      },
      float32ControlK100: {
        runs: controlRuns,
        amortizedMeanMs: round6(controlRuns.reduce((a, b) => a + b.amortizedPerWriteMs, 0) / controlRuns.length),
      },
      kernelPathEvidence: {
        wasmInstantiateStreamingCallsTotal: activeKernelProbe.wasmInstantiateStreamingCalls,
        wasmInstantiateCallsTotal: activeKernelProbe.wasmInstantiateCalls,
        kernelStepWrappedCallsTotal: activeKernelProbe.kernelStepCalls - kernelBefore,
        canvasMeasureTextCallsTotalDuringScenario: (probe ? probe.count : 0) - measureBefore,
        atlasBuildMeasureTextCallsOnceAtInit: apiState.prototypeBuildMeasureTextCalls,
        atlasBuildMeasureTextCallsOnceAtInitNote: 'M252/M262: ASCII glyph atlas is built lazily inside the first timed mountIR as a subset bake of the glyphs that mount actually uses (later glyphs bake incrementally); this is the one-time initial subset bake measureText count (excluded from measureTextCallsDuringMountIRExcludingGlyphAtlasBake)',
        glyphAtlasSubsetBake: glyphAtlasState.subsetBake === true,
        glyphAtlasInitialSubsetGlyphCount: glyphAtlasState.initialSubsetGlyphCount,
        glyphAtlasLazyBakeMeasureTextCallsDuringScenario: glyphAtlasState.lazyBakeMeasureTextCalls - lazyBakeMeasureTextCallsBeforeBurst,
        glyphAtlasBakeMeasureTextCallsTotal: glyphAtlasState.bakeMeasureTextCalls,
        glyphAtlasBakedGlyphCountTotal: glyphAtlasState.bakedGlyphCount || 0,
        runtimeMetricsDelta: {
          slotWrites: afterBurst.slotWrites - metricsBeforeBurst.slotWrites,
          patchSlots: afterBurst.tierCounts.patchSlots - metricsBeforeBurst.tierCounts.patchSlots,
          l1: afterBurst.tierCounts.l1 - metricsBeforeBurst.tierCounts.l1,
          l2: afterBurst.tierCounts.l2 - metricsBeforeBurst.tierCounts.l2,
          l3: afterBurst.tierCounts.l3 - metricsBeforeBurst.tierCounts.l3,
          kernelSteps: afterBurst.tierCounts.kernelSteps - metricsBeforeBurst.tierCounts.kernelSteps,
          measureTextCalls: afterBurst.tierCounts.measureTextCalls - metricsBeforeBurst.tierCounts.measureTextCalls,
        },
      },
      componentCount: mountRes.info.inventory.componentCount,
      vecInstanceCount: mountRes.info.inventory.vecInstanceCount,
      infoMountTiming: mountRes.info.mountTiming,
    };
  }

  function rectsIntersect(a, b) {
    return a[0] < b[0] + b[2] && a[0] + (a[2] - a[0]) > b[0] && a[1] < b[1] + b[3] && a[3] > b[1];
  }

  async function runScrollScenario(scrollOptions = {}) {
    const framesCount = scrollOptions.frames || 30;
    const travelPx = scrollOptions.travelPx || DECK_SCROLL_TRAVEL_PX;
    const viewportRect = [DECK_VIEWPORT.x, DECK_VIEWPORT.y, DECK_VIEWPORT.width, DECK_VIEWPORT.height];
    const bundle = normalizeBundle(createDeckBundle());
    const instances = [
      ...buildDeckShellInstances(),
      ...buildDeckCardInstances({ count: 22, selectedIndex: 2 }),
    ];
    // Normalize base positions explicitly so the independent trajectory state is 100% caller-owned.
    instances.forEach((inst, idx) => {
      if (inst.template === 'cardTile') {
        const ci = Number(inst.key.split('-')[1]);
        inst.x = 22 + (ci % 3) * 122;
        inst.y = DECK_VIEWPORT.y + 8 + Math.floor(ci / 3) * 136;
      }
    });
    const mountRes = mountIR(bundle, instances, { dpr: window.devicePixelRatio || 1 });
    for (let i = 0; i < 3; i += 1) await runNextRafFrame('scroll-warmup');

    // Independent caller-owned oracle state — built ONLY from input instances[] and our own input values.
    const independentInputs = {};
    for (const inst of instances) {
      const compiled = bundle.templates[inst.template];
      const defaultVals = {};
      for (const s of compiled.slots) {
        if (inst.slots && Object.prototype.hasOwnProperty.call(inst.slots, s.name)) defaultVals[s.name] = inst.slots[s.name];
        else if (s.initialValue !== undefined) defaultVals[s.name] = s.initialValue;
      }
      independentInputs[inst.key] = {
        placement: { key: inst.key, x: inst.x, y: inst.y, offsetX: 0, offsetY: 0 },
        logicalValues: defaultVals,
        baseX: inst.x,
        baseY: inst.y,
      };
    }

    const drawPlan = apiState.drawPlan;
    const probe = window.__mountIRMeasureTextProbe;
    const runtime = apiState.runtime;
    const metricsBefore = runtime.snapshotMetrics();
    const measureBefore = probe ? probe.count : 0;
    const kernelBefore = activeKernelProbe.kernelStepCalls;
    const ownScrollCtrl = apiState.ownKernelController || null;
    const ownScrollKernelBefore = ownScrollCtrl ? ownScrollCtrl.getKernelCounters() : null;
    const fboBefore = apiState.renderer.state.segmentFboRebuilds;
    const texRebuildBefore = apiState.renderer.state.segmentTextureRebuilds;

    const frames = [];
    let maxOracleAbsDiffAcross30Frames = 0;
    let maxScreenYFormulaErrorPx = 0;
    let minVisibleCardsAcross30Frames = Infinity;
    let allFrameOraclesOk = true;
    const guard = {
      metricsRev: runtime.g0Defaults.metricsRev,
      rootPx: runtime.g0Defaults.rootPx,
      widthChanged: false,
      advancesChanged: false,
    };

    for (let fIdx = 0; fIdx < framesCount; fIdx += 1) {
      const result = await new Promise((resolve) => {
        requestAnimationFrame((ts) => {
          const progress = fIdx / (framesCount - 1);
          const nextScrollTop = Math.round(travelPx * Math.sin(Math.PI * progress) * 1000) / 1000;

          const u0 = performance.now();
          // updateGeometryOffset sets ABSOLUTE G0 offset — pass target absolute offset (0, -nextScrollTop).
          for (let i = 0; i < 22; i += 1) {
            drawPlan.translateComponent(`card-${i}`, 0, -nextScrollTop, guard);
            independentInputs[`card-${i}`].placement.offsetX = 0;
            independentInputs[`card-${i}`].placement.offsetY = Math.fround(-nextScrollTop);
          }
          const u1 = performance.now();

          const mBefore = probe ? probe.count : 0;
          const kBefore = activeKernelProbe.kernelStepCalls;
          const f = apiState.renderer.renderFrame('deck-scroll-geometry-offset', { syncGpu: false, rafTimestamp: ts });

          // Independent box oracle verification per frame
          const oracle = verifyLogicalBoxesIndependent(independentInputs, 0.01);
          if (!oracle.ok) allFrameOraclesOk = false;
          if (oracle.maxAbsDiffPx > maxOracleAbsDiffAcross30Frames) maxOracleAbsDiffAcross30Frames = oracle.maxAbsDiffPx;

          // Independent screen-Y assertion (never reads g0): find card body boxes and compare top-left y to baseY - scrollTop.
          const actualBoxes = drawPlan.getLogicalBoxes();
          let visibleActual = 0;
          let visibleExpected = 0;
          let minY = Infinity;
          let maxY = -Infinity;
          for (let i = 0; i < 22; i += 1) {
            const baseY = independentInputs[`card-${i}`].baseY;
            const expectedTopY = baseY - nextScrollTop;
            const expectedCardRect = [independentInputs[`card-${i}`].baseX, expectedTopY, 108, 138];
            const expIntersects = rectsIntersect([expectedCardRect[0], expectedCardRect[1], expectedCardRect[2] - expectedCardRect[0], expectedCardRect[3] - expectedCardRect[1]], viewportRect);
            if (expIntersects) visibleExpected += 1;
          }
          for (const b of actualBoxes) {
            if (b.componentKey.startsWith('card-') && b.primMode === 2) {
              const topY = b.rect[1];
              const expectedTopY = independentInputs[b.componentKey].baseY - nextScrollTop;
              const err = Math.abs(topY - expectedTopY);
              if (err > maxScreenYFormulaErrorPx) maxScreenYFormulaErrorPx = err;
              if (topY < minY) minY = topY;
              if (topY > maxY) maxY = topY;
              const cardW = b.rect[2] - b.rect[0];
              const cardH = b.rect[3] - b.rect[1];
              if (rectsIntersect([b.rect[0], b.rect[1], cardW, cardH], viewportRect)) visibleActual += 1;
            }
          }
          if (visibleActual < minVisibleCardsAcross30Frames) minVisibleCardsAcross30Frames = visibleActual;

          resolve({
            frameIndex: fIdx,
            scrollTop: nextScrollTop,
            originUpdateMs: round6(u1 - u0),
            frameMs: f.frameMs,
            drawMs: f.drawMs,
            uploadMs: f.uploadMs,
            gpuMs: f.gpuMs,
            rafIntervalMs: f.rafIntervalMs,
            drawCallsTotal: f.drawCallsTotal,
            instancesDrawn: f.instancesDrawn,
            useProgram: f.useProgram,
            programSwitches: f.programSwitches,
            bindFramebuffer: f.bindFramebuffer,
            bufferSubDataCalls: f.bufferSubDataCalls,
            bufferSubDataBytes: f.bufferSubDataBytes,
            measureTextDelta: (probe ? probe.count : 0) - mBefore,
            kernelDelta: activeKernelProbe.kernelStepCalls - kBefore,
            visibleCardsActual: visibleActual,
            visibleCardsExpected: visibleExpected,
            cardTopYMin: round6(minY),
            cardTopYMax: round6(maxY),
            oracleOk: oracle.ok,
            oracleMaxAbsDiffPx: oracle.maxAbsDiffPx,
          });
        });
      });
      frames.push(result);
    }

    const finalGlFrame = apiState.renderer.renderFrame('scroll-settled-glFinish', { syncGpu: true });
    const fboAfter = apiState.renderer.state.segmentFboRebuilds;
    const texRebuildAfter = apiState.renderer.state.segmentTextureRebuilds;
    const metricsAfter = runtime.snapshotMetrics();
    const drawSegments = drawPlan.getDrawSegments();

    // Final settle position check: last frame scrollTop is 0 (sin(pi)=0) -> cards must return to baseY (<0.05px).
    const finalScrollTop = frames[frames.length - 1].scrollTop;
    let maxFinalReturnToBaseYErrPx = 0;
    for (const b of drawPlan.getLogicalBoxes()) {
      if (b.componentKey.startsWith('card-') && b.primMode === 2) {
        const expectedTop = independentInputs[b.componentKey].baseY - finalScrollTop;
        const err = Math.abs(b.rect[1] - expectedTop);
        if (err > maxFinalReturnToBaseYErrPx) maxFinalReturnToBaseYErrPx = err;
      }
    }

    return {
      scenario: 'm1-deck-scroll-origin-offset',
      framesCount,
      travelPx,
      viewportRect,
      scrollTopStart: frames[0] ? frames[0].scrollTop : 0,
      scrollTopMax: Math.max(...frames.map((f) => f.scrollTop)),
      scrollTopEnd: finalScrollTop,
      drawMsStats: summarizeStats(frames.map((f) => f.drawMs)),
      frameMsStats: summarizeStats(frames.map((f) => f.frameMs)),
      uploadMsStats: summarizeStats(frames.map((f) => f.uploadMs)),
      originUpdateMsStats: summarizeStats(frames.map((f) => f.originUpdateMs)),
      gpuMsStats: summarizeStats(frames.map((f) => f.gpuMs).filter((v) => v !== null)),
      frameIntervalStatsMs: summarizeStats(frames.map((f) => f.rafIntervalMs).filter((v) => v !== null)),
      finalGlFinishGpuMs: finalGlFrame.gpuMs,
      glFinishFrameMs: finalGlFrame.frameMs,
      drawCallsPerFrameStats: summarizeStats(frames.map((f) => f.drawCallsTotal)),
      instancesDrawnPerFrameStats: summarizeStats(frames.map((f) => f.instancesDrawn)),
      drawSegmentsCount: drawSegments.length,
      independentPositionChecks: {
        oracleReadsG0State: false,
        oracleReadsRuntimeSlotValues: false,
        allFrameOraclesOk,
        maxOracleAbsDiffAcross30Frames,
        maxScreenYFormulaErrorPx,
        maxFinalReturnToBaseYErrPx,
        minVisibleCardsActualAcross30Frames: minVisibleCardsAcross30Frames,
        visibleCardsEndActual: frames[frames.length - 1].visibleCardsActual,
        visibleCardsEndExpected: frames[frames.length - 1].visibleCardsExpected,
        visibleAtMidpointActual: frames[Math.floor(framesCount / 2)].visibleCardsActual,
        visibleAtMidpointExpected: frames[Math.floor(framesCount / 2)].visibleCardsExpected,
        checksPass: allFrameOraclesOk
          && maxOracleAbsDiffAcross30Frames <= 0.01
          && maxScreenYFormulaErrorPx < 0.05
          && maxFinalReturnToBaseYErrPx < 0.05
          && minVisibleCardsAcross30Frames >= 5
          && frames[frames.length - 1].visibleCardsActual >= 5,
      },
      bufferSubData: {
        totalCalls: frames.reduce((a, f) => a + f.bufferSubDataCalls, 0),
        totalBytes: frames.reduce((a, f) => a + f.bufferSubDataBytes, 0),
        meanCallsPerFrame: round6(frames.reduce((a, f) => a + f.bufferSubDataCalls, 0) / frames.length),
        meanBytesPerFrame: round6(frames.reduce((a, f) => a + f.bufferSubDataBytes, 0) / frames.length),
        maxCallsPerFrame: Math.max(...frames.map((f) => f.bufferSubDataCalls)),
        maxBytesPerFrame: Math.max(...frames.map((f) => f.bufferSubDataBytes)),
        wholeInstanceBufferBytes: drawPlan.pool.slotCount * 208,
      },
      noSegmentFboRasterEvidence: {
        segmentFboRebuildsBefore: fboBefore,
        segmentFboRebuildsAfter: fboAfter,
        segmentTextureRebuildsBefore: texRebuildBefore,
        segmentTextureRebuildsAfter: texRebuildAfter,
        bindFramebufferCallsDuring30Frames: frames.reduce((a, f) => a + f.bindFramebuffer, 0),
        clearCallsPerFrame: frames[0] ? 1 : 0,
        contextAttributes: apiState.renderer.contextAttributes,
      },
      kernelAndMeasureEvidence: {
        kernelStepDelta: activeKernelProbe.kernelStepCalls - kernelBefore,
        measureTextDelta: (probe ? probe.count : 0) - measureBefore,
        ownKernelLoaded: Boolean(ownScrollCtrl),
        ownKernelDelta: ownScrollCtrl ? ownScrollCtrl.kernelCounterDelta(ownScrollKernelBefore) : null,
        runtimeTierCountsDelta: {
          l1: metricsAfter.tierCounts.l1 - metricsBefore.tierCounts.l1,
          l2: metricsAfter.tierCounts.l2 - metricsBefore.tierCounts.l2,
          l3: metricsAfter.tierCounts.l3 - metricsBefore.tierCounts.l3,
          kernelSteps: metricsAfter.tierCounts.kernelSteps - metricsBefore.tierCounts.kernelSteps,
        },
      },
      frames: frames.map((f) => ({
        frameIndex: f.frameIndex,
        scrollTop: f.scrollTop,
        drawMs: f.drawMs,
        frameMs: f.frameMs,
        rafIntervalMs: f.rafIntervalMs,
        drawCallsTotal: f.drawCallsTotal,
        instancesDrawn: f.instancesDrawn,
        bufferSubDataCalls: f.bufferSubDataCalls,
        bufferSubDataBytes: f.bufferSubDataBytes,
        visibleCardsActual: f.visibleCardsActual,
        cardTopYMin: f.cardTopYMin,
        cardTopYMax: f.cardTopYMax,
      })),
      inventory: mountRes.info.inventory,
    };
  }

  function getIndependentTrajectorySnapshot() {
    // Deep copy of caller input trajectory snapshot (maintained by caller/test on updates).
    const out = {};
    // R2: when pending/cached hold a value, ensureInputTrajectory() IS the
    // current source (a caller direct-write of a falsy value must snapshot
    // as {} like base `|| {}`; a caller `delete` of the own property must
    // not resurrect the dead closure capture). Only when neither slot holds
    // a value (pre-mount, after a caller delete cleared the property) fall
    // back to the public property read, which is undefined there.
    const source = isOwnTrajectoryAccessor()
      && (cachedTrajectory !== NO_TRAJECTORY || pendingTrajectory !== NO_TRAJECTORY)
      ? (ensureInputTrajectory() || {})
      : (apiState.lastInputTrajectory || {});
    for (const [k, v] of Object.entries(source)) out[k] = { placement: { ...v.placement }, logicalValues: { ...v.logicalValues } };
    return out;
  }

  function verifyLogicalBoxesIndependent(independentInputs, tolerancePx = 0.01) {
    const drawPlan = apiState.drawPlan;
    if (!drawPlan) throw new Error('verifyLogicalBoxes before mountIR');
    if (!independentInputs || typeof independentInputs !== 'object') {
      throw new TypeError('verifyLogicalBoxesIndependent requires an independent input trajectory map (never reads g0/store)');
    }
    const actual = drawPlan.getLogicalBoxes();
    const expected = [];
    for (const comp of drawPlan.components) {
      const entry = independentInputs[comp.key];
      if (!entry) throw new Error(`missing independent oracle input for component '${comp.key}'`);
      expected.push(...computeExpectedVecBoxes(comp.compiled, entry.placement, entry.logicalValues, glyphMetrics));
    }
    return compareLogicalBoxes(actual, expected, tolerancePx);
  }

  function runBoxNegativeControl(perturbationPx = 1) {
    const actual = apiState.drawPlan.getLogicalBoxes();
    const cleanExpected = actual.map((b) => ({ ...b, rect: b.rect.slice() }));
    const cleanActual = actual.map((b) => ({ ...b, rect: b.rect.slice() }));
    const perturbedActual = actual.map((b, i) => ({ ...b, rect: i === 0 ? [b.rect[0] + perturbationPx, b.rect[1], b.rect[2], b.rect[3]] : b.rect.slice() }));
    const cleanResult = compareBoxesOracle(cleanActual, cleanExpected, 0.01);
    const negativeResult = compareBoxesOracle(perturbedActual, cleanExpected, 0.01);
    return {
      perturbationPx,
      cleanResultOk: cleanResult.ok,
      oracleReturnedOk: negativeResult.ok,
      oracleMaxAbsDiffPx: negativeResult.maxAbsDiffPx,
      mismatchCount: negativeResult.mismatchCount,
      rejectedProperly: cleanResult.ok === true && negativeResult.ok === false && negativeResult.maxAbsDiffPx >= perturbationPx - 1e-9,
    };
  }

  // Expose synchronous batch helper that bypasses string->handle lookup overhead inside hot loop,
  // while still calling the exact public drawPlan.updateSlot entry.


  // Explicit engine-level boot prewarm phase (M252): engine init + WebGL pipeline only.
  // Target template compile, MountDrawPlan/pool, glyph atlas and target GL uploads are forbidden
  // here and happen inside the timed mountIR call.
  const tBeforeBootGpu = performance.now();
  bootPrewarmStages['engine-init'] = round6(tBeforeBootGpu - tEngineInitStart);
  const tGpuBoot0 = performance.now();
  ensureGpuPipeline(cssWidth, cssHeight, (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1);
  const pageColdGpuPipelineInitMs = performance.now() - tGpuBoot0;
  if (sharedGpuRenderer && !sharedGpuRenderer.headless) {
    bootPrewarmStages['webgl-context-shader-compile-link'] = round6(pageColdGpuPipelineInitMs);
  }

  async function runKernelStepWrapperTeethCheck() {
    const wasmBytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
      0x03, 0x02, 0x01, 0x00,
      0x07, 0x0f, 0x01, 0x0b, 0x6b, 0x65, 0x72, 0x6e, 0x65, 0x6c, 0x5f, 0x73, 0x74, 0x65, 0x70, 0x00, 0x00,
      0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x00, 0x0b,
    ]);
    const before = activeKernelProbe.kernelStepCalls;
    const instBefore = activeKernelProbe.wasmInstantiateCalls + activeKernelProbe.wasmInstantiateStreamingCalls;
    const result = await WebAssembly.instantiate(wasmBytes);
    const inst = result.instance || result;
    const fn = inst.exports.kernel_step;
    if (typeof fn !== 'function') return { ok: false, reason: 'export kernel_step missing on synthetic module' };
    const ret = fn();
    const afterCallDelta = activeKernelProbe.kernelStepCalls - before;
    return {
      ok: afterCallDelta === 1 && ret === 0,
      wasmInstantiateDeltaDuringTeeth: activeKernelProbe.wasmInstantiateCalls + activeKernelProbe.wasmInstantiateStreamingCalls - instBefore,
      kernelStepWrappedCallDelta: afterCallDelta,
      returnedValue: ret,
      wasmByteLength: wasmBytes.byteLength,
      note: isOwnRust
        ? 'Synthetic standalone wasm module exporting kernel_step loaded via WebAssembly.instantiate AFTER measurement windows; this page runs kernelMode=own-rust (own layout kernel wasm is loaded at boot and exports audit_step, not kernel_step), so the kernel_step wrapper counts 0 own-kernel calls; own-kernel activity is evidenced by hudBurst[*].ownKernelEvidence controller counters.'
        : 'Synthetic standalone wasm module exporting kernel_step loaded via WebAssembly.instantiate AFTER prototype measurement; prototype L1/cold/scroll windows themselves loaded 0 wasm modules.',
    };
  }

  if (hasDom) {
    window.mountIR = mountIR;
    window.updateSlot = updateSlot;
  }

  let readyPromise;
  let asyncKernelBootPending = false;
  if (isOwnRust && !options.ownKernelController && !options.kernelSession && !options.kernelExports) {
    asyncKernelBootPending = true;
    const tpOpts = options.textProviderOptions || (options.fontBytes && options.fontShaperWasmBytes
      ? { fontBytes: options.fontBytes, fontShaperWasmBytes: options.fontShaperWasmBytes }
      : { mode: 'synthetic' });
    const tKernelBoot0 = performance.now();
    readyPromise = OwnRustKernelMountController.create({
      kernelWasmBytes: options.kernelWasmBytes,
      exports: options.kernelExports,
      session: options.kernelSession,
      // Boot only binds engine wasm/session; target bundle is compiled inside the timed mountIR.
      bundle: createEnginePlaceholderBundle(),
      runtime: createRuntime(),
      drawPlan: null,
      glyphMetrics,
      viewport: { width: cssWidth, height: cssHeight, dpr: 1 },
      fontBytes: options.fontBytes,
      fontShaperWasmBytes: options.fontShaperWasmBytes,
      baselineWasmBytes: options.baselineWasmBytes,
      textProvider: options.textProvider,
      textProviderOptions: options.textProvider ? undefined : tpOpts,
      ownsSession: options.ownsSession,
      options: options.ownKernelOptions || {},
    }).then((ctrl) => {
      apiState.ownKernelController = ctrl;
      resolveAtlasAdvanceSourceForBoot();
      if (!bootStyleTextEncodeBaseline) bootStyleTextEncodeBaseline = { styleRecordEncodes: 0, textBundleEncodes: 0, tagEncodes: 0 };
      bootKernelWasmCompiledInPageBoot = true;
      bootPrewarmStages['wasm-compile-instantiate'] = round6(performance.now() - tKernelBoot0);
      finalizeBootPrewarm();
      return ctrl;
    });
  } else if (isOwnRust && !options.ownKernelController) {
    const tKernelBoot0 = performance.now();
    const ctrl = OwnRustKernelMountController.createSync({
      kernelSession: options.kernelSession,
      kernelExports: options.kernelExports,
      textProvider: options.textProvider,
      bundle: createEnginePlaceholderBundle(),
      runtime: createRuntime(),
      drawPlan: null,
      glyphMetrics,
      viewport: { width: cssWidth, height: cssHeight, dpr: 1 },
      ownsSession: options.ownsSession,
      options: options.ownKernelOptions || {},
    });
    apiState.ownKernelController = ctrl;
    resolveAtlasAdvanceSourceForBoot();
    if (!bootStyleTextEncodeBaseline) bootStyleTextEncodeBaseline = { styleRecordEncodes: 0, textBundleEncodes: 0, tagEncodes: 0 };
    bootPrewarmStages['engine-session-bind'] = round6(performance.now() - tKernelBoot0);
    readyPromise = Promise.resolve(ctrl);
  } else {
    readyPromise = Promise.resolve(options.ownKernelController || null);
  }
  if (!asyncKernelBootPending) finalizeBootPrewarm();

  async function mountIRAsync(templateSpecOrAir1, instancesData = [], mountOptions = {}) {
    await readyPromise;
    return mountIR(templateSpecOrAir1, instancesData, mountOptions);
  }

  function applyLayoutPatch(patch, patchOptions) {
    if (!apiState.ownKernelController) {
      if (apiState.ownKernelDisposed) throw new Error('applyLayoutPatch: own kernel controller is disposed');
      throw new Error('applyLayoutPatch requires kernelMode "own-rust" and mounted scene');
    }
    // M262: bake any glyph cells introduced by this patch (new text / added components) first.
    bakeMissingGlyphsNow(collectPatchTextCodePoints(patch), apiState.renderer);
    return apiState.ownKernelController.applyLayoutPatch(patch, patchOptions);
  }

  const harness = {
    get state() { return apiState; },
    get drawPlan() { return apiState.drawPlan; },
    get runtime() { return apiState.runtime; },
    get renderer() { return apiState.renderer; },
    get kernelMode() { return kernelMode; },
    get bootPrewarm() { return bootPrewarmRecord; },
    get glyphAtlasState() { return { ...glyphAtlasState }; },
    ensureGlyphsForText: (text) => bakeGlyphsForTextValue(text),
    ready: readyPromise,
    mountIR,
    mountIRAsync,
    applyLayoutPatch,
    get ownKernelController() { return apiState.ownKernelController; },
    getKernelCounters: () => (apiState.ownKernelController ? apiState.ownKernelController.getKernelCounters() : null),
    kernelCounterDelta: (before) => (apiState.ownKernelController ? apiState.ownKernelController.kernelCounterDelta(before) : null),
    computeKernelBoxReport: () => (apiState.ownKernelController ? apiState.ownKernelController.computeKernelBoxReport() : null),
    setL1Enabled: (flag) => { if (apiState.ownKernelController) apiState.ownKernelController.setL1Enabled(flag); },
    dispose: () => {
      if (apiState.ownKernelController) {
        apiState.ownKernelController.dispose();
        apiState.ownKernelController = null;
        apiState.ownKernelDisposed = true;
      }
    },
    updateSlot: (handleOrKey, slotName, value) => updateSlot(resolveHandle(handleOrKey), slotName, value),
    resolveHandle,
    runColdMountScenario,
    runHudL1BurstScenario,
    runScrollScenario,
    runNextRafFrame,
    getIndependentTrajectorySnapshot,
    verifyLogicalBoxes: verifyLogicalBoxesIndependent,
    verifyLogicalBoxesIndependent,
    runBoxNegativeControl,
    runKernelStepWrapperTeethCheck,
    renderFrame: (reason, opts) => apiState.renderer.renderFrame(reason || 'manual', opts || {}),
    normalizeAir1Bundle,
    decodeAir1Meta(bytes) {
      const d = decodeAir1WithM27(bytes);
      return { byteLength: d.byteLength, magic: d.magic, sections: d.sections, templateCount: d.descriptors.length, totalSlotCount: d.descriptors.reduce((a, x) => a + x.slotCount, 0) };
    },
    measureTextProbe,
    kernelProbe: activeKernelProbe,
    presets: {
      deck: createDeckBundle,
      hud: createHudBundle,
      full: createFullSceneBundle,
      deckShellInstances: buildDeckShellInstances,
      deckCardInstances: buildDeckCardInstances,
      hudInstances: buildHudInstances,
    },
    createFallbackGlyphMetrics,
    viewport: { width: cssWidth, height: cssHeight },
    pageColdGpuPipelineInitMs,
  };
  if (hasDom) window.__mountIR = harness;
  return harness;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.__mountIRPageBootstrap = () => createMountIRPageApi();
}
