// M243: build an audit-m1-measurement-bundle/1 JSON from run-mountir.mjs browser results.
// Pure JS (no node:* imports, no IO) so both Node tools and tests can use it.
//
// Honesty contract:
//   - Only measured fields are populated from real runner output (coldMount / hudL1 /
//     environment / evidenceLayers / disclosure.tierCounts / disclosure.dprReadback).
//   - Sections the prototype does not measure (box Chrome DOM oracle, vsChrome, irVsOld,
//     glDraw, scroll backdrop/gpuMs) are emitted as explicit null, never synthesized.
//   - windowValid / exclusiveWindow / chromeLockHeld / formalWindow are strictly false and the
//     windowDeclaration names the run as a non-exclusive reference window (非正式窗). The M237
//     producer (tools/m1/formal-gate-producer.mjs) therefore rejects this bundle for formal M1
//     purposes by design; that rejection is the honest outcome for this reference window.

import {
  buildBootPrewarmDisclosure,
  readBootPrewarmRecordFromResults,
  assertBootPrewarmBoundary,
  assertBootPrewarmResultsCoverage,
} from './boot-prewarm-manifest.mjs';
import { buildM1ScrollSection, evaluateM1GlArm, summarizeM1GlArmError } from './m1-gl-scroll-arms.mjs';

export const MOUNTIR_MEASUREMENT_BUNDLE_SCHEMA_VERSION = 'audit-m1-measurement-bundle/1';
export const MOUNTIR_MEASUREMENT_BUNDLE_KIND = 'audit-m1-measurement-bundle';
export const MOUNTIR_REFERENCE_WINDOW_DECLARATION = '非独占参考窗（未持本机 .team/chrome.lock，非 M1 正式干净窗）；非正式达标窗，windowValid=false，不构成 M1 正式门报告。';

const DPR_KEYS = Object.freeze(['1', '2']);
const TIER_KEYS = Object.freeze(['l1', 'l2', 'l3', 'patchSlots', 'kernelSteps', 'measureTextCalls', 'pinnedComponents', 'circuitOpened', 'fullTreeScans']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireObject(value, label) {
  if (!isPlainObject(value)) throw new Error(`buildMountirMeasurementBundle: ${label} must be an object`);
  return value;
}

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`buildMountirMeasurementBundle: ${label} must be a finite number (got ${String(value)})`);
  }
  return value;
}

function requireNonNegativeNumber(value, label) {
  requireFiniteNumber(value, label);
  if (value < 0) throw new Error(`buildMountirMeasurementBundle: ${label} must be >= 0 (got ${value})`);
  return value;
}

function requireNonNegativeInteger(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`buildMountirMeasurementBundle: ${label} must be a non-negative integer (got ${String(value)})`);
  }
  return value;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`buildMountirMeasurementBundle: ${label} must be a non-empty string (got ${String(value)})`);
  }
  return value;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

export function medianOf(values) {
  const arr = values.slice().sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

// M300: optional measured count. Missing/malformed records null (never fabricated, never
// throws) so legacy results without texSubImage2DCalls still build; a measured value
// (including a true zero) must be a non-negative integer or the field fails closed to null.
function optionalNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function requireNumberArray(value, label) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`buildMountirMeasurementBundle: ${label} must be a non-empty number array (got ${JSON.stringify(value)})`);
  }
  return value.map((item, idx) => requireNonNegativeNumber(item, `${label}[${idx}]`));
}

function readDprEvidence(results) {
  const dprEvidence = requireObject(results.dprEvidence, 'results.dprEvidence');
  const hudBurst = requireObject(results.hudBurst, 'results.hudBurst');
  const kernelMode = typeof results.kernelMode === 'string' && results.kernelMode.length > 0 ? results.kernelMode : 'prototype';
  const perDpr = {};
  for (const dpr of DPR_KEYS) {
    const ev = requireObject(dprEvidence[dpr], `results.dprEvidence[${dpr}]`);
    const cold = requireObject(ev.coldMount, `results.dprEvidence[${dpr}].coldMount`);
    const vp = requireObject(ev.viewportActual, `results.dprEvidence[${dpr}].viewportActual`);
    const gpu = requireObject(ev.gpuInfo, `results.dprEvidence[${dpr}].gpuInfo`);
    const samples = requireNumberArray(cold.frameMsSamplesWithFirstFrame, `results.dprEvidence[${dpr}].coldMount.frameMsSamplesWithFirstFrame`);
    const peakFrameMsWindow = requireNonNegativeNumber(cold.peakFrameMsWindow, `results.dprEvidence[${dpr}].coldMount.peakFrameMsWindow`);
    const rowT = requireNonNegativeNumber(cold.rowT, `results.dprEvidence[${dpr}].coldMount.rowT`);
    const wallToSettled = requireNonNegativeNumber(cold.wallToSettled, `results.dprEvidence[${dpr}].coldMount.wallToSettled`);
    const syncMs = requireNonNegativeNumber(cold.coldSyncMs, `results.dprEvidence[${dpr}].coldMount.coldSyncMs`);
    // M252 engine-level boot prewarm (optional for legacy M35/M243 results; fail-closed if present
    // but malformed or if its evidence shows any target/component-level prewarm at boot).
    const bootPrewarmRecord = readBootPrewarmRecordFromResults(results, dpr);
    if (bootPrewarmRecord) {
      assertBootPrewarmBoundary(bootPrewarmRecord, `results.dprEvidence[${dpr}].bootPrewarm`);
      requireNonNegativeNumber(bootPrewarmRecord.bootPrewarmMs, `results.dprEvidence[${dpr}].bootPrewarm.bootPrewarmMs`);
    }
    const devicePixelRatio = requireFiniteNumber(vp.devicePixelRatio, `results.dprEvidence[${dpr}].viewportActual.devicePixelRatio`);
    if (Math.abs(devicePixelRatio - Number(dpr)) > 1e-6) {
      throw new Error(`buildMountirMeasurementBundle: DPR${dpr} readback mismatch: devicePixelRatio=${devicePixelRatio}`);
    }
    const canvasCssWidth = requireNonNegativeNumber(vp.canvasCssWidth, `results.dprEvidence[${dpr}].viewportActual.canvasCssWidth`);
    const canvasCssHeight = requireNonNegativeNumber(vp.canvasCssHeight, `results.dprEvidence[${dpr}].viewportActual.canvasCssHeight`);
    const canvasBackingWidth = requireNonNegativeNumber(vp.canvasBackingWidth, `results.dprEvidence[${dpr}].viewportActual.canvasBackingWidth`);
    const canvasBackingHeight = requireNonNegativeNumber(vp.canvasBackingHeight, `results.dprEvidence[${dpr}].viewportActual.canvasBackingHeight`);
    if (canvasCssWidth <= 0 || canvasBackingWidth <= 0) {
      throw new Error(`buildMountirMeasurementBundle: DPR${dpr} canvas backing store dimensions missing`);
    }
    const innerWidth = requireNonNegativeNumber(vp.innerWidth !== undefined ? vp.innerWidth : canvasCssWidth, `results.dprEvidence[${dpr}].viewportActual.innerWidth`);
    const innerHeight = requireNonNegativeNumber(vp.innerHeight !== undefined ? vp.innerHeight : canvasCssHeight, `results.dprEvidence[${dpr}].viewportActual.innerHeight`);
    const renderScale = round6(canvasBackingWidth / canvasCssWidth);
    const unmaskedRenderer = typeof gpu.unmaskedRenderer === 'string' && gpu.unmaskedRenderer.length > 0
      ? gpu.unmaskedRenderer
      : (typeof gpu.renderer === 'string' && gpu.renderer.length > 0 ? gpu.renderer : null);
    if (!unmaskedRenderer) {
      throw new Error(`buildMountirMeasurementBundle: results.dprEvidence[${dpr}].gpuInfo lacks unmaskedRenderer/renderer`);
    }

    const hub = requireObject(hudBurst[dpr], `results.hudBurst[${dpr}]`);
    const kernelPath = requireObject(hub.kernelPathEvidence, `results.hudBurst[${dpr}].kernelPathEvidence`);
    const measureText = requireNonNegativeInteger(kernelPath.canvasMeasureTextCallsTotalDuringScenario, `results.hudBurst[${dpr}].kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario`);
    const batch = requireObject(hub.batchAmortizedK100, `results.hudBurst[${dpr}].batchAmortizedK100`);
    if (!Array.isArray(batch.runs) || batch.runs.length === 0) {
      throw new Error(`buildMountirMeasurementBundle: results.hudBurst[${dpr}].batchAmortizedK100.runs must be a non-empty array`);
    }
    const slotSamples = batch.runs.map((run, idx) => requireNonNegativeNumber(
      run && run.amortizedPerSlotMs,
      `results.hudBurst[${dpr}].batchAmortizedK100.runs[${idx}].amortizedPerSlotMs`,
    ));
    const tierDeltaRaw = requireObject(hub.burst600TierCountsDelta, `results.hudBurst[${dpr}].burst600TierCountsDelta`);
    const tierDelta = {};
    for (const key of TIER_KEYS) {
      tierDelta[key] = requireNonNegativeInteger(tierDeltaRaw[key], `results.hudBurst[${dpr}].burst600TierCountsDelta.${key}`);
    }

    let kernelStep;
    let kernelEvidence;
    if (kernelMode === 'own-rust') {
      const boot = hub.pageBoot;
      if (!isPlainObject(boot) || boot.kernelModeLive !== 'own-rust') {
        throw new Error(`buildMountirMeasurementBundle: results.hudBurst[${dpr}].pageBoot.kernelModeLive must be 'own-rust' for kernelMode own-rust`);
      }
      const own = requireObject(hub.ownKernelEvidence, `results.hudBurst[${dpr}].ownKernelEvidence`);
      if (own.kernelLoaded !== true) {
        throw new Error(`buildMountirMeasurementBundle: results.hudBurst[${dpr}].ownKernelEvidence.kernelLoaded must be true for kernelMode own-rust`);
      }
      kernelStep = requireNonNegativeInteger(own.totalCallsDuring600Burst, `results.hudBurst[${dpr}].ownKernelEvidence.totalCallsDuring600Burst`);
      kernelEvidence = {
        source: 'own-kernel-controller counters during 600-update HUD L1 burst (updateDelta + audit_step + mountTree)',
        kernelLoaded: true,
        totalCallsDuring600Burst: kernelStep,
        maxPerFrameCallsDelta: requireNonNegativeInteger(own.maxPerFrameCallsDelta, `results.hudBurst[${dpr}].ownKernelEvidence.maxPerFrameCallsDelta`),
        deltaDuring600Burst: own.deltaDuring600Burst || null,
        deltaDuringBatchK100: own.deltaDuringBatchK100 || null,
        deltaDuringCalibrationK1000: own.deltaDuringCalibrationK1000 || null,
        textProviderKind: (boot.ownRustBoot && boot.ownRustBoot.textProviderKind) || null,
      };
    } else {
      kernelStep = requireNonNegativeInteger(kernelPath.kernelStepWrappedCallsTotal, `results.hudBurst[${dpr}].kernelPathEvidence.kernelStepWrappedCallsTotal`);
      const instantiations = (kernelPath.wasmInstantiateCallsTotal || 0) + (kernelPath.wasmInstantiateStreamingCallsTotal || 0);
      kernelEvidence = {
        source: 'kernel_step wrapper probe (prototype page instantiates no layout kernel wasm)',
        kernelLoaded: instantiations > 0,
        wasmInstantiateCallsTotal: kernelPath.wasmInstantiateCallsTotal || 0,
        wasmInstantiateStreamingCallsTotal: kernelPath.wasmInstantiateStreamingCallsTotal || 0,
      };
    }

    // M300: real-AIR1 scenario keys (optional; legacy results have neither).
    const air1Clash = isPlainObject(results.realAir1) && isPlainObject(results.realAir1[dpr]) && isPlainObject(results.realAir1[dpr].clashRoyaleAir1)
      ? results.realAir1[dpr].clashRoyaleAir1
      : null;

    perDpr[dpr] = {
      cold: {
        samples,
        peakFrameMsWindow,
        rowT,
        wallToSettled,
        syncMs,
        mountTiming: cold.mountTiming || null,
        kernelPathEvidence: isPlainObject(cold.kernelPathEvidence) ? cold.kernelPathEvidence : null,
        // M300 (measured window delta; null on legacy results / unavailable probe).
        texSubImage2DCalls: optionalNonNegativeInteger(ev.texSubImage2DCalls),
        glyphAtlasLazyBakeMeasureTextCallsTotal: cold.kernelPathEvidence ? optionalNonNegativeInteger(cold.kernelPathEvidence.glyphAtlasLazyBakeMeasureTextCallsTotal) : null,
        // M300-R2: page API glyphAtlasState.lazyBakedGlyphCount total read after the cold window
        // (results.dprEvidence[<dpr>].glyphAtlasLazyBakedGlyphCount). Some pre-R2 results carry it
        // only inside coldMount.kernelPathEvidence (the page's own snapshot); accept that too.
        // Missing/malformed records null (fail-closed), never fabricated or derived.
        glyphAtlasLazyBakedGlyphCount: optionalNonNegativeInteger(ev.glyphAtlasLazyBakedGlyphCount ?? (cold.kernelPathEvidence ? cold.kernelPathEvidence.glyphAtlasLazyBakedGlyphCount : undefined)),
      },
      hudBurstTexSubImage2DCalls: optionalNonNegativeInteger(hub.texSubImage2DCalls),
      scrollTexSubImage2DCalls: isPlainObject(results.scroll) && isPlainObject(results.scroll[dpr]) ? optionalNonNegativeInteger(results.scroll[dpr].texSubImage2DCalls) : null,
      realAir1: air1Clash ? {
        texSubImage2DCalls: optionalNonNegativeInteger(air1Clash.texSubImage2DCalls),
        glyphAtlasLazyBakeMeasureTextCallsDelta: optionalNonNegativeInteger(air1Clash.glyphAtlasLazyBakeMeasureTextCallsDelta),
        glyphAtlasLazyBakeMeasureTextCallsTotal: optionalNonNegativeInteger(air1Clash.glyphAtlasLazyBakeMeasureTextCallsTotal),
        // M300-R2: lazily baked glyph count for the AIR1 window (runner delta; or total on pre-R2
        // results that recorded only the total). Fail-closed null when absent/malformed.
        glyphAtlasLazyBakedGlyphCount: optionalNonNegativeInteger(air1Clash.glyphAtlasLazyBakedGlyphCount ?? air1Clash.glyphAtlasLazyBakedGlyphCountTotal),
        glyphAtlasLazyBakedGlyphCountTotal: optionalNonNegativeInteger(air1Clash.glyphAtlasLazyBakedGlyphCountTotal),
        glyphAtlasAccountingConsistent: air1Clash.glyphAtlasAccountingConsistent === true ? true : (air1Clash.glyphAtlasAccountingConsistent === false ? false : null),
      } : null,
      viewportActual: {
        devicePixelRatio,
        renderScale,
        canvasCssWidth,
        canvasCssHeight,
        canvasBackingWidth,
        canvasBackingHeight,
        innerWidth,
        innerHeight,
      },
      gpu: {
        vendor: typeof gpu.vendor === 'string' ? gpu.vendor : null,
        unmaskedVendor: typeof gpu.unmaskedVendor === 'string' ? gpu.unmaskedVendor : null,
        renderer: typeof gpu.renderer === 'string' ? gpu.renderer : null,
        unmaskedRenderer,
        version: typeof gpu.version === 'string' ? gpu.version : null,
      },
      kernelStep,
      measureText,
      slotSamples,
      tierDelta,
      kernelEvidence,
      pageBoot: hub.pageBoot,
      bootPrewarm: bootPrewarmRecord,
      pageErrorsCount: Array.isArray(ev.pageErrors) ? ev.pageErrors.length : null,
    };
  }
  return { kernelMode, perDpr };
}

/**
 * Build the audit-m1-measurement-bundle/1 JSON from a completed run-mountir results object.
 * Fail-closed: missing/malformed measured inputs throw instead of emitting placeholder numbers.
 * @param {object} results run-mountir results JSON (own-rust or prototype page run)
 * @param {object} [options]
 * @returns {object} measurement bundle (non-formal reference window, unmeasured sections null)
 */
export function buildMountirMeasurementBundle(results, options = {}) {
  requireObject(results, 'results');
  const browserVersion = requireNonEmptyString(results.browserVersion, 'results.browserVersion');
  // Fail-closed (M252-R2 P2-1): new-runner results (timingStart=mountIR-invocation) must carry a
  // boot prewarm record per DPR; legacy results (no timingStart) still build with measured=false.
  assertBootPrewarmResultsCoverage(results);
  const { kernelMode, perDpr } = readDprEvidence(results);
  // M336: glDraw (battleNoBackdrop via gl-counter-init uiPass wrapper + m1-evidence-adapter) and
  // scroll (measured no-backdrop deck scroll + honest not-measured backdrop split) arms. Legacy
  // results without the arm record / scroll stats stay explicit null sections.
  const glArmRaw = (() => {
    try { return Object.prototype.hasOwnProperty.call(results, 'm1GlArm') ? results.m1GlArm : undefined; } catch { return undefined; }
  })();
  // M336-R2 P2-2: the runner records collection failure on results.m1GlArmError (stack string)
  // instead of results.m1GlArm. Surface it honestly instead of the legacy "not wired" wording.
  const glArmErrorRaw = (() => {
    try { return Object.prototype.hasOwnProperty.call(results, 'm1GlArmError') ? results.m1GlArmError : undefined; } catch { return undefined; }
  })();
  const glArmErrorSummary = glArmErrorRaw === undefined ? null : summarizeM1GlArmError(glArmErrorRaw);
  const glArmErrorPresent = glArmErrorRaw !== undefined;
  const glDrawSection = evaluateM1GlArm(glArmRaw).section;
  const scrollRaw = (() => { try { return results.scroll; } catch { return undefined; } })();
  const scrollSection = buildM1ScrollSection(scrollRaw);
  const glDrawMeasured = glDrawSection !== null;
  const scrollMeasured = scrollSection !== null;

  const allFrameSamples = [...perDpr['1'].cold.samples, ...perDpr['2'].cold.samples];
  const rawPeakMax = Math.max(...allFrameSamples);
  const reportedPeakMax = Math.max(perDpr['1'].cold.peakFrameMsWindow, perDpr['2'].cold.peakFrameMsWindow);
  // Conservative mapping: rAF frameMs samples cover first-frame submit/render only, not the synchronous
  // mountIR solve (coldSyncMs). frameMs.max includes syncMs so the M1 cold-mount gate can never pass on a
  // low render-only peak while the cold synchronous mount is far above 20ms.
  const rawRenderOnlyMax = round6(Math.max(rawPeakMax, reportedPeakMax));
  const syncMsMax = round6(Math.max(perDpr['1'].cold.syncMs, perDpr['2'].cold.syncMs));
  const frameMsMax = round6(Math.max(rawRenderOnlyMax, syncMsMax));
  const syncMsSamples = [perDpr['1'].cold.syncMs, perDpr['2'].cold.syncMs].map(round6);
  // M252 disclosure: engine-level boot prewarm is reported separately and never added to the
  // cold-mount gate value; coldMount.frameMs.max stays conservative max(raw rAF samples, peak, syncMs).
  const bootPrewarmDisclosure = buildBootPrewarmDisclosure({
    perDpr: { 1: perDpr['1'].bootPrewarm, 2: perDpr['2'].bootPrewarm },
  });

  const coldPerDpr = {};
  for (const dpr of DPR_KEYS) {
    const c = perDpr[dpr].cold;
    const renderOnlyMax = Math.max(c.peakFrameMsWindow, ...c.samples);
    const kp = c.kernelPathEvidence;
    const measureTextDuringMountIR = kp ? {
      raw: typeof kp.measureTextCallsDuringMountIR === 'number' ? kp.measureTextCallsDuringMountIR : null,
      excludingGlyphAtlasBake: typeof kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake === 'number' ? kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake : null,
      glyphAtlasBake: typeof kp.glyphAtlasBakeMeasureTextCallsDuringMountIR === 'number' ? kp.glyphAtlasBakeMeasureTextCallsDuringMountIR : null,
      glyphAtlasBuiltThisMount: kp.glyphAtlasBakedThisMount === true,
    } : null;
    coldPerDpr[dpr] = {
      frameMs: {
        peak: round6(c.peakFrameMsWindow),
        maxSample: round6(Math.max(...c.samples)),
        samples: c.samples.map(round6),
        conservativeMax: round6(Math.max(renderOnlyMax, c.syncMs)),
      },
      rowT: round6(c.rowT),
      wallToSettled: round6(c.wallToSettled),
      syncMs: round6(c.syncMs),
      bootPrewarmMs: perDpr[dpr].bootPrewarm ? round6(perDpr[dpr].bootPrewarm.bootPrewarmMs) : null,
      mountTiming: c.mountTiming,
      subSegments: (c.mountTiming && c.mountTiming.subSegmentsMs) || null,
      measureTextDuringMountIR,
      // M300: GL texSubImage2D sub-uploads during the cold-mount scenario window
      // (non-negative integer when measured incl. true zero; null on legacy results).
      texSubImage2DCalls: c.texSubImage2DCalls,
      texSubImage2DCallsSource: c.texSubImage2DCalls === null ? null : 'WebGL2 prototype probe delta around runColdMountScenario (results.dprEvidence texSubImage2DCalls)',
      glyphAtlasLazyBakeMeasureTextCallsTotal: c.glyphAtlasLazyBakeMeasureTextCallsTotal,
      glyphAtlasLazyBakedGlyphCount: c.glyphAtlasLazyBakedGlyphCount,
      hudBurstTexSubImage2DCalls: perDpr[dpr].hudBurstTexSubImage2DCalls,
      scrollTexSubImage2DCalls: perDpr[dpr].scrollTexSubImage2DCalls,
      realAir1: perDpr[dpr].realAir1,
    };
  }
  // The M1 gate reads coldMount.frameMs.max and cross-checks it against samples, so the conservative
  // cold-mount peak sample set = raw rAF render samples + cold syncMs samples (raw rAF samples stay in
  // rawRenderOnlySamples). A low render-only rAF peak can therefore never pass the <=20ms cold-mount gate.
  const coldMount = {
    frameMs: {
      max: frameMsMax,
      rawRenderOnlyMax,
      samples: [...allFrameSamples.map(round6), ...syncMsSamples],
      rawRenderOnlySamples: allFrameSamples.map(round6),
    },
    rowT: round6(Math.max(perDpr['1'].cold.rowT, perDpr['2'].cold.rowT)),
    wallToSettled: round6(Math.max(perDpr['1'].cold.wallToSettled, perDpr['2'].cold.wallToSettled)),
    syncMs: syncMsMax,
    perDpr: coldPerDpr,
    definitions: {
      frameMs: 'conservative cold-mount peak for the M1 cold-mount gate: max(raw mountIR rAF frameMs samples, reported per-DPR peak, cold syncMs max over DPR1/DPR2); samples = raw rAF frameMs samples + cold syncMs samples; rAF-only frameMs excludes the synchronous mountIR solve, so it is never used alone; non-exclusive reference window',
      rawRenderOnlyMax: 'raw render-only peak across first-frame submit + rAF window (max of raw samples and reported per-DPR peak), kept for transparency; NOT the cold-mount gate value',
      rawRenderOnlySamples: 'raw mountIR rAF frameMs samples only (first-frame submit + rAF window), excluding cold syncMs; kept for transparency',
      samples: 'conservative cold-mount frameMs sample set = raw rAF frameMs samples + cold syncMs samples (DPR1, DPR2)',
      texSubImage2DCalls: 'GL texSubImage2D sub-upload calls during the runner scenario window (WebGL2 prototype probe installed before page scripts; renderers own totals.texSubImage2DCalls is closure-private so the runner wraps the prototype like the measureText probe). Includes param-texture sub-uploads and glyph-cell sub-uploads on the shared context; glyph-atlas boot texImage2D is outside the window. null when the probe was unavailable or in legacy results (never fabricated); a measured value (incl. true zero) is a non-negative integer',
      glyphAtlasLazyBakeMeasureTextCallsTotal: 'kernelPathEvidence.glyphAtlasLazyBakeMeasureTextCallsTotal (lazy bake measureText total at cold-mount snapshot; null on legacy results). glyphAtlasLazyBakedGlyphCount is window.__mountIR.glyphAtlasState.lazyBakedGlyphCount (cumulative lazily baked glyph count, read after the scenario window; AIR1 records the window delta plus total). Missing or malformed readings record null (fail-closed); it is never derived from measureText counts',
      rowT: 'tTrigger before mountIR -> performance.now() at end of rAF callback carrying peak frameMs (includes rAF alignment), max over DPR1/DPR2',
      wallToSettled: 'performance.now() - tTrigger at checkpoint after >=4 stable rAF frames with 0 bufferSubData uploads, confirmed by gl.finish() once, max over DPR1/DPR2',
      syncMs: 'coldSyncMs (mountIR synchronous wall time including first-frame submit), max over DPR1/DPR2; authoritative cold-mount <=20ms comparison',
      bootPrewarm: 'engine-level boot prewarm (ES module graph load + engine byte fetch, wasm compile/instantiate, FontShaper/font open, WebGL2 context + shader compile/link, VAO shell + static quad VBO + 1x1 blank placeholder textures, engine init) completes before any mountIR call and is disclosed separately as disclosure.bootPrewarm.bootPrewarmMs; it is NOT counted toward the 20ms cold-mount gate; coldSyncMs starts at the real mountIR invocation and frameMs.max remains conservative max(raw frameMs samples, reported peak, syncMs max); the GPU instance buffer (ensureInstanceBuffer), 32-row param table texture (ensureParamTexture) and glyph-atlas rasterization are forbidden at boot and built inside the timed first mountIR (included in syncMs)',
    },
  };

  const allSlotSamples = [...perDpr['1'].slotSamples, ...perDpr['2'].slotSamples];
  const hudPerDpr = {};
  for (const dpr of DPR_KEYS) {
    const p = perDpr[dpr];
    hudPerDpr[dpr] = {
      kernelStep: p.kernelStep,
      measureText: p.measureText,
      slotJsMs: {
        median: round6(medianOf(p.slotSamples)),
        max: round6(Math.max(...p.slotSamples)),
        samples: p.slotSamples.map(round6),
      },
      kernelEvidence: p.kernelEvidence,
      pageBoot: p.pageBoot || null,
    };
  }
  const kernelStepMax = Math.max(perDpr['1'].kernelStep, perDpr['2'].kernelStep);
  const measureTextMax = Math.max(perDpr['1'].measureText, perDpr['2'].measureText);
  const kernelLoaded = kernelMode === 'own-rust'
    || perDpr['1'].kernelEvidence.kernelLoaded === true
    || perDpr['2'].kernelEvidence.kernelLoaded === true;
  const textProviderKind = (results.ownRust && results.ownRust.textProviderKind)
    || (perDpr['1'].pageBoot && perDpr['1'].pageBoot.ownRustBoot && perDpr['1'].pageBoot.ownRustBoot.textProviderKind)
    || null;
  const hudL1 = {
    kernelStep: kernelStepMax,
    measureText: measureTextMax,
    slotJsMs: {
      median: round6(medianOf(allSlotSamples)),
      max: round6(Math.max(...allSlotSamples)),
      samples: allSlotSamples.map(round6),
    },
    kernelMode,
    kernelLoaded,
    kernelEvidenceSource: kernelMode === 'own-rust'
      ? 'own-kernel-controller counters (max over DPR1/DPR2 600-update burst)'
      : 'kernel_step wrapper probe (prototype page: no layout kernel loaded)',
    slotJsMsDefinition: 'K=100 synchronous batch amortized per-slot JS wall time (batch total / 100), 7 repetitions per DPR; all DPR1+DPR2 samples listed',
    perDpr: hudPerDpr,
  };

  const sumTier = {};
  for (const key of TIER_KEYS) {
    sumTier[key] = perDpr['1'].tierDelta[key] + perDpr['2'].tierDelta[key];
  }
  const tierCounts = {
    slotPatch: sumTier.l1,
    componentLocal: sumTier.l2,
    domFallback: sumTier.l3,
    pinnedL3: sumTier.pinnedComponents,
  };

  const dprReadback = {};
  for (const dpr of DPR_KEYS) {
    const vp = perDpr[dpr].viewportActual;
    dprReadback[dpr] = {
      devicePixelRatio: vp.devicePixelRatio,
      renderScale: vp.renderScale,
      canvasCssWidth: vp.canvasCssWidth,
      canvasCssHeight: vp.canvasCssHeight,
      canvasBackingWidth: vp.canvasBackingWidth,
      canvasBackingHeight: vp.canvasBackingHeight,
      innerWidth: vp.innerWidth,
      innerHeight: vp.innerHeight,
      renderScaleDerivation: 'canvasBackingWidth / canvasCssWidth',
    };
  }

  const ownRust = results.ownRust && typeof results.ownRust === 'object' ? results.ownRust : null;
  const envInfo = results.environment && typeof results.environment === 'object' ? results.environment : {};
  const gpu = perDpr['1'].gpu;
  const environment = {
    chrome: {
      version: browserVersion,
      headless: true,
      executable: results.chromeExecutable || null,
    },
    gpu: {
      vendor: gpu.vendor,
      unmaskedVendor: gpu.unmaskedVendor,
      renderer: gpu.renderer,
      unmaskedRenderer: gpu.unmaskedRenderer,
      version: gpu.version,
    },
    viewport: {
      width: perDpr['1'].viewportActual.innerWidth,
      height: perDpr['1'].viewportActual.innerHeight,
    },
    dprs: [1, 2],
    platform: envInfo.platform || null,
    release: envInfo.release || null,
    node: envInfo.node || null,
    host: envInfo.host || null,
    kernelMode,
    kernelWasm: ownRust ? (ownRust.kernelWasm || null) : null,
    fontShaperWasm: ownRust ? (ownRust.fontShaperWasm || null) : null,
    font: ownRust ? (ownRust.font || null) : null,
    textProviderKind,
    referenceWindow: {
      mode: envInfo.remoteLinux ? 'remote-linux-non-exclusive-reference' : 'local-non-exclusive-reference',
      chromeLockHeld: false,
      exclusiveWindow: false,
      windowValid: false,
      formalWindow: false,
      slotLockScope: results.slot && results.slot.lockScope ? results.slot.lockScope : null,
      browserLockWrapper: envInfo.browserLockWrapper || null,
      hostLabel: envInfo.executionHost || null,
    },
  };

  const dprText = DPR_KEYS.map((dpr) => {
    const c = perDpr[dpr].cold;
    const vp = perDpr[dpr].viewportActual;
    return `DPR${dpr}: syncMs=${round6(c.syncMs)}ms, rowT=${round6(c.rowT)}ms, wallToSettled=${round6(c.wallToSettled)}ms, peakFrameMs=${round6(c.peakFrameMsWindow)}ms, devicePixelRatio=${vp.devicePixelRatio}, renderScale=${vp.renderScale}`;
  }).join('; ');
  const hudText = DPR_KEYS.map((dpr) => `DPR${dpr}: kernelStep=${perDpr[dpr].kernelStep}, measureText=${perDpr[dpr].measureText}, slotJsMs(K=100) median=${round6(medianOf(perDpr[dpr].slotSamples))}ms max=${round6(Math.max(...perDpr[dpr].slotSamples))}ms`).join('; ');
  const tierText = DPR_KEYS.map((dpr) => `DPR${dpr}: l1=${perDpr[dpr].tierDelta.l1}, l2=${perDpr[dpr].tierDelta.l2}, l3=${perDpr[dpr].tierDelta.l3}, pinnedComponents=${perDpr[dpr].tierDelta.pinnedComponents}, patchSlots=${perDpr[dpr].tierDelta.patchSlots}`).join('; ');

  const measured = [
    `[报告实测·非独占参考窗] coldMount (mountIR 1 deckShell + 22 cardTile + 1 battleHud + 5 handCard, 2 warmup rAF): ${dprText}`,
    `[报告实测·非独占参考窗] HUD L1 burst 600 updates/DPR (timer + elixirValue per rAF): ${hudText}`,
    `[报告实测·非独占参考窗] 600-burst tierCounts delta: ${tierText}`,
    `[报告实测·非独占参考窗] Chromium ${browserVersion} headless; GPU unmaskedRenderer=${gpu.unmaskedRenderer}`,
  ];
  if (kernelMode === 'own-rust') {
    measured.push(
      `[报告实测] 浏览器页面 kernelMode 实测为 own-rust（pageBoot.kernelModeLive='own-rust'，共 ${DPR_KEYS.length} 个 DPR 页面），自有内核 wasm 已实际加载并参与 HUD burst 计数`,
    );
    if (ownRust && ownRust.kernelWasm) {
      measured.push(`[代码实证] own kernel wasm path=${ownRust.kernelWasm.path} bytes=${ownRust.kernelWasm.bytes} sha256=${ownRust.kernelWasm.sha256}`);
    }
    if (ownRust && ownRust.fontShaperWasm) {
      measured.push(`[代码实证] FontShaper wasm path=${ownRust.fontShaperWasm.path} bytes=${ownRust.fontShaperWasm.bytes} sha256=${ownRust.fontShaperWasm.sha256}`);
    }
    if (ownRust && ownRust.font) {
      measured.push(`[报告实测] 字体来源=${ownRust.font.path} bytes=${ownRust.font.bytes} sha256=${ownRust.font.sha256}（OS 系统字体，只读引用，未入库）`);
    }
    measured.push(`[报告实测] textProviderKind=${textProviderKind || 'unknown'}`);
  } else {
    measured.push('[代码实证] prototype 页面未加载布局内核 wasm（kernel_step wrapper 0 次调用不代表 own kernel 路径）');
  }
  if (bootPrewarmDisclosure.measured) {
    const bootEvs = DPR_KEYS
      .map((dpr) => bootPrewarmDisclosure.perDpr[dpr] && bootPrewarmDisclosure.perDpr[dpr].evidence)
      .filter(Boolean);
    const targetCallsAtBoot = bootEvs.reduce((sum, e) => sum
      + (e.targetMountTreeCallsAtBoot || 0)
      + (e.targetUpdateDeltaCallsAtBoot || 0)
      + (e.targetAuditStepCallsAtBoot || 0)
      + (e.targetStyleTextEncodeCallsAtBoot || 0)
      + (e.glTargetDataUploadsAtBoot || 0), 0);
    const forbiddenFlagsAtBoot = bootEvs.some((e) => e.targetTemplatesCompiledAtBoot === true
      || e.targetDrawPlanConstructedAtBoot === true
      || e.targetInstancePoolAllocatedAtBoot === true
      || e.glyphAtlasBuiltAtBoot === true
      || e.glInstanceBufferAllocatedAtBoot === true
      || e.glParamTextureAllocatedAtBoot === true);
    const bootGl = bootEvs.reduce((acc, e) => ({
      bufferDataCalls: Math.max(acc.bufferDataCalls, e.glBufferDataCallsAtBoot || 0),
      bufferDataBytes: Math.max(acc.bufferDataBytes, e.glBufferDataBytesAtBoot || 0),
      instanceBufferBytes: Math.max(acc.instanceBufferBytes, e.glInstanceBufferBytesAtBoot || 0),
      largeTexCalls: Math.max(acc.largeTexCalls, e.glTexImage2DLargeCallsAtBoot || 0),
    }), { bufferDataCalls: 0, bufferDataBytes: 0, instanceBufferBytes: 0, largeTexCalls: 0 });
    measured.push(
      `[报告实测·非独占参考窗] engine-level boot prewarm（单列披露，不计入 20ms 冷挂载门；计时从 mountIR 调用开始）: DPR1=${bootPrewarmDisclosure.bootPrewarmMsPerDpr[1]}ms, DPR2=${bootPrewarmDisclosure.bootPrewarmMsPerDpr[2]}ms, performed=[${bootPrewarmDisclosure.performed.join(', ')}]; forbiddenPerformed=${bootPrewarmDisclosure.forbiddenPerformed.length}, targetCallsAtBoot=${targetCallsAtBoot}, forbiddenFlagsAtBoot=${forbiddenFlagsAtBoot}, glBufferDataCallsAtBoot=${bootGl.bufferDataCalls}, glBufferDataBytesAtBoot=${bootGl.bufferDataBytes}, glInstanceBufferBytesAtBoot=${bootGl.instanceBufferBytes}, glTexImage2DLargeCallsAtBoot=${bootGl.largeTexCalls}`,
    );
  }
  // M300: disclose texSubImage2D sub-upload counts + lazy-bake counters when measured (both DPRs
  // non-null); legacy results without the keys keep the unverified note instead.
  const texSubMeasured = DPR_KEYS.map((dpr) => coldPerDpr[dpr].texSubImage2DCalls).every((v) => v !== null);
  const air1TexMeasured = DPR_KEYS.map((dpr) => coldPerDpr[dpr].realAir1 && coldPerDpr[dpr].realAir1.texSubImage2DCalls).every((v) => typeof v === 'number');
  if (texSubMeasured) {
    measured.push(
      `[报告实测·非独占参考窗] GL texSubImage2D 子上传次数（WebGL2 原型探针窗口增量）: coldMount DPR1=${coldPerDpr['1'].texSubImage2DCalls}, DPR2=${coldPerDpr['2'].texSubImage2DCalls}; hudBurst DPR1=${coldPerDpr['1'].hudBurstTexSubImage2DCalls}, DPR2=${coldPerDpr['2'].hudBurstTexSubImage2DCalls}; scroll DPR1=${coldPerDpr['1'].scrollTexSubImage2DCalls}, DPR2=${coldPerDpr['2'].scrollTexSubImage2DCalls}${air1TexMeasured ? `; real-AIR1 DPR1=${coldPerDpr['1'].realAir1.texSubImage2DCalls}, DPR2=${coldPerDpr['2'].realAir1.texSubImage2DCalls}` : ''}（含 param 纹理与字形格子上传，共享同一 GL context 计数；逐格字形子上传次数为代码路径+本窗口计数）`,
    );
  }
  const lazyMeasured = DPR_KEYS.map((dpr) => coldPerDpr[dpr].realAir1 && coldPerDpr[dpr].realAir1.glyphAtlasLazyBakeMeasureTextCallsTotal).every((v) => typeof v === 'number');
  if (lazyMeasured) {
    measured.push(
      `[报告实测·非独占参考窗] glyph atlas 懒烘计数（real-AIR1 场景）: lazyBakeMeasureTextCallsTotal DPR1=${coldPerDpr['1'].realAir1.glyphAtlasLazyBakeMeasureTextCallsTotal}, DPR2=${coldPerDpr['2'].realAir1.glyphAtlasLazyBakeMeasureTextCallsTotal}; delta DPR1=${coldPerDpr['1'].realAir1.glyphAtlasLazyBakeMeasureTextCallsDelta}, DPR2=${coldPerDpr['2'].realAir1.glyphAtlasLazyBakeMeasureTextCallsDelta}; accountingConsistent DPR1=${coldPerDpr['1'].realAir1.glyphAtlasAccountingConsistent}, DPR2=${coldPerDpr['2'].realAir1.glyphAtlasAccountingConsistent}；懒烘字形数 glyphAtlasLazyBakedGlyphCount（页面 API window.__mountIR.glyphAtlasState.lazyBakedGlyphCount 窗口增量，缺失记 null 不反推）DPR1=${coldPerDpr['1'].realAir1.glyphAtlasLazyBakedGlyphCount === null ? 'n/a' : coldPerDpr['1'].realAir1.glyphAtlasLazyBakedGlyphCount}, DPR2=${coldPerDpr['2'].realAir1.glyphAtlasLazyBakedGlyphCount === null ? 'n/a' : coldPerDpr['2'].realAir1.glyphAtlasLazyBakedGlyphCount}`,
    );
  }
  const coldMt1 = coldPerDpr['1'].measureTextDuringMountIR;
  if (coldMt1 && coldMt1.excludingGlyphAtlasBake !== null) {
    measured.push(
      `[报告实测] cold mount measureText excluding one-time glyph atlas bake: DPR1=${coldMt1.excludingGlyphAtlasBake} (raw=${coldMt1.raw}, glyph atlas bake=${coldMt1.glyphAtlasBake}, glyphAtlasBuiltThisMount=${coldMt1.glyphAtlasBuiltThisMount}); DPR2 excluding=${coldPerDpr['2'].measureTextDuringMountIR ? coldPerDpr['2'].measureTextDuringMountIR.excludingGlyphAtlasBake : 'n/a'} — the ASCII glyph atlas is built lazily inside the timed first mountIR and its bake measureText calls are excluded from the runtime text-measurement count`,
    );
  }
  const estimatedOrInference = [
    '[估算/推断] slotJsMs 为 K=100 同步连续更新批摊销单槽 JS 墙钟（批总耗时 ÷ 100，7 次重复/DPR）；非隔离页面 performance.now() 量化约 0.1ms，读数含量化噪声',
    '[估算/推断] tierCounts 映射：slotPatch←runtime Metrics.tierCounts.l1、componentLocal←l2、domFallback←l3（mountIR 原型无 DOM 适配器，l3 为 circuit fallback）、pinnedL3←pinnedComponents；数值为 DPR1+DPR2 600-burst delta 之和，逐 DPR 原始值见 disclosure.tierCountsSemantics.rawPerDpr',
    '[估算/推断] engine-level boot prewarm（wasm compile/instantiate、FontShaper/font open、WebGL2 context+shader compile/link、module load、engine init）单列为 bootPrewarmMs，不计入 20ms 冷挂载门；冷挂载门仍以 syncMs 与保守 coldMount.frameMs.max=max(raw rAF 样本, peak, syncMs) 为准',
  ];
  const unmeasuredSectionNames = ['box', 'vsChrome', 'irVsOld'];
  const unmeasuredSuffixParts = ['无 Chrome DOM getBoundingClientRect 盒对拍', '无官方 Chrome golden', '无旧管线臂'];
  if (!glDrawMeasured) {
    unmeasuredSectionNames.push('glDraw');
    unmeasuredSuffixParts.push(glArmErrorPresent
      ? `gl arm 采集失败（gl arm collection failed: ${glArmErrorSummary || 'unknown error'}）`
      : '无 M1 GL 包装器四档 draw 场景');
  }
  if (!scrollMeasured) {
    unmeasuredSectionNames.push('scroll');
    unmeasuredSuffixParts.push('无 backdrop + gpuMs 场景');
  }
  const unverified = [
    '[未证实待验] M1 正式窗（windowValid=true / exclusiveWindow=true）未取得：本轮为非独占参考窗，未持 .team/chrome.lock，未走 M1 干净窗协议；本 bundle 不构成正式门报告',
    `[未证实待验] coldMount.frameMs.max 采用保守口径 max(raw rAF frameMs 样本, syncMs)：本轮 raw render-only 峰 ${rawRenderOnlyMax}ms，syncMs ${syncMsMax}ms；rAF frameMs 只覆盖首帧提交/渲染、不含同步 mountIR 求解，M1 冷挂载 ≤20ms 门须以 syncMs 口径为准`,
    `[未证实待验] ${unmeasuredSectionNames.join(' / ')} 未测量，字段诚实为 null：${unmeasuredSuffixParts.join('、')}`,
    '[未证实待验] M1 靶子组件公开交互用例与 M2 真游戏接入未覆盖',
  ];
  if (glDrawMeasured) {
    const glM = glDrawSection.measured && glDrawSection.measured.battleNoBackdrop ? glDrawSection.measured.battleNoBackdrop : null;
    const fmtGl = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : 'n/a');
    // M336-R2 P2-1: the arm record exists but battleNoBackdrop fail-closed to null (missing
    // DPR / invalid snapshot / adapter rejection). Such an arm must not be described as
    // measured; keep it in unverified with the honest fail-closed reason instead.
    const glMHasValue = glM !== null && typeof glM.value === 'number' && Number.isFinite(glM.value);
    if (glMHasValue) {
      measured.push(
        `[报告实测·非独占参考窗] M336 GL draw 归属计数（gl-counter-init uiPass instance wrapper + m1-evidence-adapter；${glM.mountirScene}）：battleNoBackdrop=${fmtGl(glM.value)}（DPR1=${fmtGl(glM.perDprValues['1'])}, DPR2=${fmtGl(glM.perDprValues['2'])}; threshold=${glM.threshold}; basis=${glM.valueBasis}）；battleTwoBackdrops/scrollPrebakedBackdrop/scrollLiveBackdrop 未测量（原型渲染器无 backdrop 通路，诚实 null/not-measured）`,
      );
      estimatedOrInference.push('[估算/推断] M336 glDraw.battleNoBackdrop 取自 mountIR 原型页 battleHud×1+handCard×5 单 UI pass 场景的 max(mean, median) glDrawCallsUi（DPR1/DPR2 保守 max；adapter 强制 windowValid=false / chromeLockHeld=false / realGameRun=false，非真游戏正式门结论）；overhead 采样为 OFF/ON 页面逐帧 renderer drawMs（单页非隔离基准，含 rAF/合成噪声，仅作非正式参考，不单独归因包装器成本）');
    } else {
      unverified.push(
        `[未证实待验] M336 gl arm 已采集但 battleNoBackdrop fail-closed 为 null（DPR 缺失/快照无效/被 adapter 拒绝；DPR1=${fmtGl(glM && glM.perDprValues ? glM.perDprValues['1'] : null)}, DPR2=${fmtGl(glM && glM.perDprValues ? glM.perDprValues['2'] : null)}；数值为 n/a，不写成已测出）`,
      );
    }
    if (glDrawSection.scrollNoBackdrop && typeof glDrawSection.scrollNoBackdrop.value === 'number') {
      const sn = glDrawSection.scrollNoBackdrop;
      const sn1 = sn.perDpr && sn.perDpr['1'] ? sn.perDpr['1'].value : null;
      const sn2 = sn.perDpr && sn.perDpr['2'] ? sn.perDpr['2'].value : null;
      measured.push(
        `[报告实测·非独占参考窗] M336 卡组滚动（无 backdrop，非门披露）：glDrawCallsUi value=${fmtGl(sn.value)}（DPR1=${fmtGl(sn1)}, DPR2=${fmtGl(sn2)}；${sn.valueBasis}）；formalGate=false`,
      );
    }
    unverified.push('[未证实待验] M336 glDraw 四档硬门（≤40/≤120/≤45/≤100）未在真游戏正式窗测量：mountir 原型页 realGameRun=false、windowValid=false，仅 battleNoBackdrop（battleHud 场景）可测；battleTwoBackdrops/scrollPrebakedBackdrop/scrollLiveBackdrop 因原型渲染器无 backdrop 通路为 not-measured（诚实 null）');
  }
  if (scrollMeasured) {
    const mn = scrollSection.measuredNoBackdrop;
    const fmtSc = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : 'n/a');
    measured.push(
      `[报告实测·非独占参考窗] M336 卡组滚动（无 backdrop，backdropMode=none）：drawMsMean=${fmtSc(mn.drawMsMean)}ms（DPR1=${fmtSc(mn.perDpr['1'] && mn.perDpr['1'].drawMsMean)}, DPR2=${fmtSc(mn.perDpr['2'] && mn.perDpr['2'].drawMsMean)}）, gpuMs=${fmtSc(scrollSection.gpuMs)}, frameIntervalP95=${fmtSc(scrollSection.frameIntervalP95)}ms；liveBackdrop/prebakedBackdrop drawMsMean 未测量（原型无 backdrop，诚实 null/not-measured）`,
    );
    estimatedOrInference.push('[估算/推断] M336 scroll.gpuMs / frameIntervalP95 / measuredNoBackdrop.drawMsMean 取自无 backdrop（backdropMode=none）卡组滚动场景的 DPR1/DPR2 保守 max；live/prebaked backdrop 分档 drawMsMean 不可测为 null，不代表 0');
    unverified.push('[未证实待验] M336 scroll live/prebaked backdrop 分档 drawMsMean 未测量（mountir 原型滚动无 backdrop 渲染）；measuredNoBackdrop 仅为无 backdrop 卡组滚动的非正式参考值');
  }
  if (kernelMode === 'own-rust' && textProviderKind && !/font-shaper/.test(String(textProviderKind))) {
    unverified.push('[未证实待验] FontShaper 未运行：页面 textProviderKind 非 unified core fs_* font-shaper namespace（缺少系统字体或 shaper 字节时回退 synthetic advances）');
  }
  if (kernelMode !== 'own-rust') {
    unverified.push('[未证实待验] 非 own-rust 模式：kernelStep=0 不能作为 own kernel L1 路径证据');
  }
  if (!bootPrewarmDisclosure.measured) {
    unverified.push('[未证实待验] 本 bundle 未记录 engine-level boot prewarm（旧结果兼容，disclosure.bootPrewarm.measured=false）；bootPrewarmMs 未测，仍不计入 20ms 冷挂载门');
  }
  if (!texSubMeasured) {
    unverified.push('[未证实待验] texSubImage2D 逐次计数未落盘（旧结果兼容，coldMount.perDpr[].texSubImage2DCalls=null）；GL 子上传次数为【代码实证】、逐次计数【未证实待验】，不得以耗时反推次数');
  }
  const pageErrorCounts = DPR_KEYS.map((dpr) => perDpr[dpr].pageErrorsCount).filter((v) => typeof v === 'number');
  if (pageErrorCounts.some((n) => n > 0)) {
    unverified.push('[未证实待验] 页面运行期间记录到 pageErrors > 0，见 results.dprEvidence[*].pageErrors');
  }

  const disclosure = {
    tierCounts,
    tierCountsSemantics: {
      slotPatch: 'runtime tierCounts.l1 delta during 600-update HUD L1 burst (DPR1+DPR2 sum)',
      componentLocal: 'runtime tierCounts.l2 delta during 600-update HUD L1 burst (DPR1+DPR2 sum)',
      domFallback: 'runtime tierCounts.l3 delta (mountIR prototype L3 circuit fallback; no DOM adapter)',
      pinnedL3: 'runtime tierCounts.pinnedComponents delta during 600-update burst (DPR1+DPR2 sum)',
      rawPerDpr: {
        1: perDpr['1'].tierDelta,
        2: perDpr['2'].tierDelta,
      },
    },
    dprReadback,
    golden: null,
    glCounting: glDrawSection
      ? {
        source: glDrawSection.counting.source,
        threeExcluded: glDrawSection.counting.threeExcluded === true,
        method: glDrawSection.counting.method,
      }
      : null,
    kernelMode,
    kernelLoaded,
    textProviderKind,
    kernelEvidence: {
      1: perDpr['1'].kernelEvidence,
      2: perDpr['2'].kernelEvidence,
    },
    bootPrewarm: bootPrewarmDisclosure,
    window: {
      windowValid: false,
      exclusiveWindow: false,
      chromeLockHeld: false,
      formalWindow: false,
      formalM1MilestoneGate: false,
      declaration: options.windowDeclaration || results.windowDeclaration || MOUNTIR_REFERENCE_WINDOW_DECLARATION,
    },
  };

  const windowDeclaration = options.windowDeclaration
    || results.windowDeclaration
    || MOUNTIR_REFERENCE_WINDOW_DECLARATION;

  return {
    schemaVersion: MOUNTIR_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    kind: MOUNTIR_MEASUREMENT_BUNDLE_KIND,
    generatedAt: typeof results.generatedAt === 'string' && results.generatedAt.length > 0 ? results.generatedAt : new Date().toISOString(),
    producedBy: 'tools/mountir/run-mountir.mjs (M243, browser reference-window measurement bundle)',
    kernelMode,
    windowDeclaration,
    windowValid: false,
    exclusiveWindow: false,
    chromeLockHeld: false,
    formalWindow: false,
    formalM1MilestoneGate: false,
    environment,
    evidenceLayers: {
      measured,
      estimatedOrInference,
      unverified,
    },
    disclosure,
    coldMount,
    hudL1,
    box: null,
    vsChrome: null,
    irVsOld: null,
    glDraw: glDrawSection,
    // M336-R2 P2-2: runner-side gl arm collection failure summary (first error line only).
    // Key present only when results carried m1GlArmError, so legacy bundles keep the old shape.
    ...(glArmErrorPresent ? { glArmError: glArmErrorSummary } : {}),
    scroll: scrollSection,
    unmeasuredSections: buildUnmeasuredSections(glDrawSection, scrollSection, glArmErrorSummary, glArmErrorPresent),
  };
}

function buildUnmeasuredSections(glDrawSection, scrollSection, glArmErrorSummary = null, glArmErrorPresent = false) {
  const unmeasuredSections = {
    box: 'Chrome DOM getBoundingClientRect oracle not implemented in mountIR prototype (independent formula self-consistency checks stay in results.dprEvidence)',
    vsChrome: 'no official-Chrome golden collected; paint/blob/ink/inkMass not measured',
    irVsOld: 'old-pipeline arm not wired into the browser runner',
  };
  if (!glDrawSection) {
    unmeasuredSections.glDraw = glArmErrorPresent
      ? `gl arm collection failed: ${glArmErrorSummary || 'unknown error'} (runner recorded results.m1GlArmError; glDraw stays null, honest failure not "not wired")`
      : 'M101 GL counter wrapper and four-tier backdrop scenarios not wired into mountIR prototype';
  }
  if (!scrollSection) {
    unmeasuredSections.scroll = 'backdrop live/prebaked scroll drawMs + gpuMs + frameIntervalP95 not measured in this bundle';
  }
  return unmeasuredSections;
}

export function summarizeMountSubSegments(subSegments) {
  if (!subSegments || typeof subSegments !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const ctrl = subSegments.controller || null;
  const bridge = subSegments.bridge || null;
  const atlas = subSegments.glyphAtlas || null;
  const f = (v) => { const n = num(v); return n === null ? 'n/a' : `${n}ms`; };
  const parts = [];
  if (ctrl) {
    parts.push(`mount total=${f(ctrl.totalMs)} drawPlan=${f(ctrl.drawPlanMountMs)} expand=${f(ctrl.expandComponentListMs)} bridge=${f(ctrl.bridgeLayoutFullMs)} mirror=${f(ctrl.mirrorSyncMs)} poolSync=${f(ctrl.poolSyncMs)}(apply=${f(ctrl.applyKernelDrawListMs)})`);
  }
  if (bridge) {
    parts.push(`bridge total=${f(bridge.totalMs)} toLayout=${f(bridge.toLayoutModelMs)} describe=${f(bridge.describeMs)} mountTree=${f(bridge.mountTreeMs)}(buildModel=${f(bridge.buildModelMs)} canonicalFull=${f(bridge.runCanonicalFullMs)}[records=${f(bridge.buildFullRecordsMs)} styleBuf=${f(bridge.writeStyleBufferMs)} writeBufs=${f(bridge.writeBuffersToWasmMs)} audit_step=${f(bridge.auditStepMs)} sessionOther(residual)=${f(bridge.sessionOtherMs)}] commit(residual:_commitModel+_makeResult+untimed-rest)=${f(bridge.commitMs)}) wrap(_wrapResult:SoA->Map)=${f(bridge.wrapMs)} clone=${f(bridge.cloneMs)}`);
  }
  if (atlas) {
    parts.push(`atlas total=${f(atlas.totalMs)} canvasInit=${f(atlas.canvasInitMs)} ctx=${f(atlas.contextInitMs)} bake=${f(atlas.bakeMs)}(measureText=${f(atlas.measureTextMs)} fillText=${f(atlas.fillTextMs)}) getImageDataMs=${f(atlas.getImageDataMs)}(bake-path-never-reads-pixels,always-0) glyphs=${atlas.glyphCount ?? 'n/a'}`);
  }
  if (typeof subSegments.overheadMsPerCall === 'number') {
    parts.push(`timerOverhead=${subSegments.overheadMsPerCall}ms/call`);
  }
  return parts.length > 0 ? parts.join('； ') : null;
}

export function renderMeasurementBundleMarkdown(bundle) {
  const L = [];
  L.push('# M243 · mountIR own-rust 浏览器测量 bundle（非正式参考窗）');
  L.push('');
  L.push(`- generatedAt: \`${bundle.generatedAt}\``);
  L.push(`- schemaVersion: \`${bundle.schemaVersion}\`（可被 M237 producer 读取；非正式窗声明使其被 fail-closed 拒绝）`);
  L.push(`- kernelMode: \`${bundle.kernelMode}\``);
  L.push(`- 窗口声明：${bundle.windowDeclaration}`);
  L.push(`- windowValid=\`${bundle.windowValid}\`、exclusiveWindow=\`${bundle.exclusiveWindow}\`、chromeLockHeld=\`${bundle.chromeLockHeld}\`、formalWindow=\`${bundle.formalWindow}\``);
  L.push('');
  L.push('## 已测量段（非独占参考窗，非正式达标窗）');
  L.push('');
  L.push('| 段 | 值 |');
  L.push('| --- | --- |');
  L.push(`| coldMount.frameMs.max / samples | ${bundle.coldMount.frameMs.max} ms（保守口径=max(raw render-only ${bundle.coldMount.frameMs.rawRenderOnlyMax}ms, syncMs ${bundle.coldMount.syncMs}ms)；samples=raw rAF + syncMs）/ [${bundle.coldMount.frameMs.samples.map((v) => v.toFixed(4)).join(', ')}] |`);
  L.push(`| coldMount.rowT / wallToSettled / syncMs | ${bundle.coldMount.rowT} / ${bundle.coldMount.wallToSettled} / ${bundle.coldMount.syncMs} ms |`);
  L.push(`| hudL1.kernelStep / measureText | ${bundle.hudL1.kernelStep} / ${bundle.hudL1.measureText}（kernelMode=${bundle.hudL1.kernelMode}, kernelLoaded=${bundle.hudL1.kernelLoaded}） |`);
  L.push(`| hudL1.slotJsMs median / max / samples | ${bundle.hudL1.slotJsMs.median} / ${bundle.hudL1.slotJsMs.max} / n=${bundle.hudL1.slotJsMs.samples.length} |`);
  L.push(`| disclosure.tierCounts | slotPatch=${bundle.disclosure.tierCounts.slotPatch}, componentLocal=${bundle.disclosure.tierCounts.componentLocal}, domFallback=${bundle.disclosure.tierCounts.domFallback}, pinnedL3=${bundle.disclosure.tierCounts.pinnedL3} |`);
  for (const dpr of ['1', '2']) {
    const sub = bundle.coldMount && bundle.coldMount.perDpr && bundle.coldMount.perDpr[dpr] ? bundle.coldMount.perDpr[dpr].subSegments : null;
    const summary = summarizeMountSubSegments(sub);
    if (summary) L.push(`| coldMount.perDpr.${dpr}.subSegments (M270) | ${summary} |`);
  }
  // M300: texSubImage2D / lazy-bake disclosure rows only when measured (legacy bundles omit;
  // the JSON fields are still present as null). Never render a fabricated number.
  for (const dpr of ['1', '2']) {
    const per = bundle.coldMount && bundle.coldMount.perDpr ? bundle.coldMount.perDpr[dpr] : null;
    if (!per) continue;
    const f = (v) => (typeof v === 'number' ? String(v) : 'n/a');
    if (typeof per.texSubImage2DCalls === 'number' || typeof per.hudBurstTexSubImage2DCalls === 'number' || typeof per.scrollTexSubImage2DCalls === 'number') {
      L.push(`| coldMount.perDpr.${dpr}.texSubImage2DCalls (M300) | cold=${f(per.texSubImage2DCalls)}, hudBurst=${f(per.hudBurstTexSubImage2DCalls)}, scroll=${f(per.scrollTexSubImage2DCalls)}, realAir1=${per.realAir1 ? f(per.realAir1.texSubImage2DCalls) : 'n/a'} |`);
    }
    if (typeof per.glyphAtlasLazyBakeMeasureTextCallsTotal === 'number' || typeof per.glyphAtlasLazyBakedGlyphCount === 'number' || (per.realAir1 && (typeof per.realAir1.glyphAtlasLazyBakeMeasureTextCallsTotal === 'number' || typeof per.realAir1.glyphAtlasLazyBakedGlyphCount === 'number'))) {
      const air1 = per.realAir1 || {};
      L.push(`| coldMount.perDpr.${dpr}.glyphAtlasLazy (M300) | coldTotal=${f(per.glyphAtlasLazyBakeMeasureTextCallsTotal)}, coldLazyBakedGlyphCount=${f(per.glyphAtlasLazyBakedGlyphCount)}, air1LazyTotal=${f(air1.glyphAtlasLazyBakeMeasureTextCallsTotal)}, air1LazyDelta=${f(air1.glyphAtlasLazyBakeMeasureTextCallsDelta)}, air1LazyBakedGlyphCount=${f(air1.glyphAtlasLazyBakedGlyphCount)}, accountingConsistent=${air1.glyphAtlasAccountingConsistent === null || air1.glyphAtlasAccountingConsistent === undefined ? 'n/a' : air1.glyphAtlasAccountingConsistent} |`);
    }
  }
  const d1 = bundle.disclosure.dprReadback['1'];
  const d2 = bundle.disclosure.dprReadback['2'];
  L.push(`| disclosure.dprReadback | DPR1 dpr=${d1.devicePixelRatio} scale=${d1.renderScale} backing=${d1.canvasBackingWidth}x${d1.canvasBackingHeight}; DPR2 dpr=${d2.devicePixelRatio} scale=${d2.renderScale} backing=${d2.canvasBackingWidth}x${d2.canvasBackingHeight} |`);
  // M336: glDraw / scroll arm rows render only when the arm sections exist (legacy bundles keep
  // the pre-M336 markdown shape, with both sections listed under 未测量段 above).
  if (bundle.glDraw) {
    const g = bundle.glDraw;
    const m = g.measured && g.measured.battleNoBackdrop ? g.measured.battleNoBackdrop : null;
    const fv = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : 'n/a');
    L.push(`| glDraw.battleNoBackdrop (M336) | ${fv(g.battleNoBackdrop)}（DPR1=${fv(m && m.perDprValues['1'])}, DPR2=${fv(m && m.perDprValues['2'])}; threshold=${m ? m.threshold : 'n/a'}; ${m ? m.valueBasis : ''}） |`);
    const nmKeys = Object.keys(g.notMeasured || {});
    L.push(`| glDraw 未测量档 (M336) | ${nmKeys.length > 0 ? nmKeys.map((k) => `${k}=null（not-measured：${g.notMeasured[k].code}）`).join('; ') : 'n/a'} |`);
    L.push(`| disclosure.glCounting (M336) | source=${g.counting.source}; threeExcluded=${g.counting.threeExcluded}; method=${g.counting.method} |`);
    const st = g.adapterStatus && g.adapterStatus.perDpr ? [g.adapterStatus.perDpr['1'], g.adapterStatus.perDpr['2']] : [null, null];
    L.push(`| glDraw adapterStatus (M336) | DPR1=${st[0] ? `${st[0].gateStatus}/pass=${st[0].pass}/formalWindow=${st[0].formalWindow}/realGameRun=${st[0].realGameRun}` : 'n/a'}; DPR2=${st[1] ? `${st[1].gateStatus}/pass=${st[1].pass}/formalWindow=${st[1].formalWindow}/realGameRun=${st[1].realGameRun}` : 'n/a'}（reference window：windowValid=false、chromeLockHeld=false、realGameRun=false） |`);
    if (g.scrollNoBackdrop) {
      const sn = g.scrollNoBackdrop;
      const s1v = sn.perDpr && sn.perDpr['1'] ? sn.perDpr['1'].value : null;
      const s2v = sn.perDpr && sn.perDpr['2'] ? sn.perDpr['2'].value : null;
      L.push(`| glDraw.scrollNoBackdrop (M336，非门披露) | formalGate=false；glDrawCallsUi value=${fv(sn.value)}（DPR1=${fv(s1v)}, DPR2=${fv(s2v)}；${sn.valueBasis}） |`);
    }
  }
  // M336-R2 P2-2: collection-failure row renders only when the runner recorded m1GlArmError.
  if (Object.prototype.hasOwnProperty.call(bundle, 'glArmError')) {
    L.push(`| glDraw 采集失败 (M336-R2) | gl arm collection failed: ${bundle.glArmError || 'unknown error'}（results.m1GlArmError 首行；glDraw=null，诚实失败） |`);
  }
  if (bundle.scroll) {
    const sc = bundle.scroll;
    const fv = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : 'n/a');
    const mn = sc.measuredNoBackdrop || {};
    L.push(`| scroll.measuredNoBackdrop（无 backdrop 卡组滚动，M336） | drawMsMean=${fv(mn.drawMsMean)}ms（DPR1=${fv(mn.perDpr && mn.perDpr['1'] && mn.perDpr['1'].drawMsMean)}, DPR2=${fv(mn.perDpr && mn.perDpr['2'] && mn.perDpr['2'].drawMsMean)}）; gpuMs=${fv(sc.gpuMs)}; frameIntervalP95=${fv(sc.frameIntervalP95)}ms |`);
    L.push(`| scroll.liveBackdrop / prebakedBackdrop drawMsMean (M336) | liveBackdrop=${fv(sc.liveBackdrop && sc.liveBackdrop.drawMsMean)}（${sc.liveBackdrop ? sc.liveBackdrop.notMeasuredCode : 'n/a'}）; prebakedBackdrop=${fv(sc.prebakedBackdrop && sc.prebakedBackdrop.drawMsMean)}（${sc.prebakedBackdrop ? sc.prebakedBackdrop.notMeasuredCode : 'n/a'}） |`);
  }
  const bp = bundle.disclosure && bundle.disclosure.bootPrewarm;
  const fmtBootMs = (v) => (v === null || v === undefined ? 'n/a（旧结果未记录）' : `${v} ms`);
  if (bp) {
    L.push(`| disclosure.bootPrewarm | includedIn20msGate=${bp.includedIn20msGate}（不计入 20ms 冷挂载门）, excludedFrom20msGate=${bp.excludedFrom20msGate}, measured=${bp.measured}, bootPrewarmMs=${fmtBootMs(bp.bootPrewarmMs)}（DPR1=${fmtBootMs(bp.bootPrewarmMsPerDpr['1'])} / DPR2=${fmtBootMs(bp.bootPrewarmMsPerDpr['2'])}） |`);
  }
  L.push('');
  if (bp) {
    L.push('## 引擎级 boot prewarm 披露（单列，不计入 20ms 冷挂载门）');
    L.push('');
    L.push(`- 口径：${bp.boundary}`);
    L.push(`- \`includedIn20msGate=${bp.includedIn20msGate}\`、\`excludedFrom20msGate=${bp.excludedFrom20msGate}\`、冷挂载计时起点 \`${bp.coldMountGateTimingStart}\`；\`coldMount.frameMs\` 仍为保守 max：${bp.coldMountFrameMsRule}`);
    L.push(`- allowed（引擎级 boot 预热允许项）：${bp.allowed.join(', ')}`);
    L.push(`- forbidden（boot 严禁的被测模板/组件级预热）：${bp.forbidden.join(', ')}`);
    if (bp.measured) {
      L.push(`- performed：${bp.performed.join(', ')}；measured bootPrewarmMs=${bp.bootPrewarmMs} ms（DPR1=${bp.bootPrewarmMsPerDpr['1']} / DPR2=${bp.bootPrewarmMsPerDpr['2']}）`);
      const ev1 = (bp.perDpr['1'] && bp.perDpr['1'].evidence) || {};
      L.push(`- boot GL 证据（DPR1）：glBufferDataCallsAtBoot=${ev1.glBufferDataCallsAtBoot}、glBufferDataBytesAtBoot=${ev1.glBufferDataBytesAtBoot}B（仅静态 quad VBO）、glInstanceBufferAllocatedAtBoot=${ev1.glInstanceBufferAllocatedAtBoot}、glInstanceBufferBytesAtBoot=${ev1.glInstanceBufferBytesAtBoot}B、glParamTextureAllocatedAtBoot=${ev1.glParamTextureAllocatedAtBoot}、glTexImage2DLargeCallsAtBoot=${ev1.glTexImage2DLargeCallsAtBoot}；GPU 实例缓冲与 32 行 param table 纹理在计时内首个 mountIR 分配`);
      L.push(`- style/text encode 探针（DPR1）：${ev1.styleTextEncodeProbe}，boot 期调用=${ev1.targetStyleTextEncodeCallsAtBoot}；moduleLoadStageMeasured=${ev1.moduleLoadStageMeasured}（start=${ev1.moduleLoadStartSource}）；evidenceComplete=${bp.perDpr['1'] ? bp.perDpr['1'].evidenceComplete : 'n/a'}`);
    } else {
      L.push('- measured=false：本 bundle 来自未记录 boot prewarm 的旧结果，未编造 bootPrewarmMs');
    }
    L.push('');
  }
  L.push('## 未测量段（诚实 null，不造数）');
  L.push('');
  for (const [name, reason] of Object.entries(bundle.unmeasuredSections)) {
    L.push(`- \`${name}\` = null：${reason}`);
  }
  L.push('');
  const partialNotMeasured = [];
  if (bundle.glDraw) {
    for (const [key, entry] of Object.entries(bundle.glDraw.notMeasured || {})) {
      partialNotMeasured.push(`\`glDraw.${key}\` = null（not-measured：${entry.code}）：${entry.reason}`);
    }
  }
  if (bundle.scroll) {
    for (const [key, entry] of Object.entries(bundle.scroll.notMeasured || {})) {
      partialNotMeasured.push(`\`scroll.${key}.drawMsMean\` = null（not-measured：${entry.code}）：${entry.reason}`);
    }
  }
  if (partialNotMeasured.length > 0) {
    L.push('## 部分可测臂的诚实 not-measured 字段（M336）');
    L.push('');
    for (const line of partialNotMeasured) L.push(`- ${line}`);
    L.push('');
  }
  L.push('## 证据分层');
  L.push('');
  for (const item of bundle.evidenceLayers.measured) L.push(`- 【measured】${item}`);
  for (const item of bundle.evidenceLayers.estimatedOrInference) L.push(`- 【estimatedOrInference】${item}`);
  for (const item of bundle.evidenceLayers.unverified) L.push(`- 【unverified】${item}`);
  L.push('');
  return L.join('\n');
}
