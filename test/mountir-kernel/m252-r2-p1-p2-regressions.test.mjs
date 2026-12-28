import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as rendererMod from '../../prototypes/mountir/renderer.mjs';
import * as mountirMod from '../../prototypes/mountir/mountir.mjs';
import { V_STRIDE } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { PARAM_TEXELS_PER_ROW } from '../../prototypes/mountir/batch/param-table.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import * as bootManifest from '../../tools/mountir/boot-prewarm-manifest.mjs';
import { buildMountirMeasurementBundle } from '../../tools/mountir/mountir-bundle.mjs';
import { buildMarkdownReport } from '../../tools/mountir/render-report.mjs';
import * as runMountir from '../../tools/mountir/run-mountir.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROTOTYPE_DIR = path.join(AUDIT_DIR, 'prototypes', 'mountir');
const FIXED_GENERATED_AT = '2026-12-25T12:00:00.000Z';
const GPU_TEXT = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function validBootEvidence(overrides = {}) {
  return {
    kernelMode: 'own-rust',
    documentAvailable: true,
    webglPipelineCreated: true,
    mountIRCallCountAtBoot: 0,
    targetMountTreeCallsAtBoot: 0,
    targetUpdateDeltaCallsAtBoot: 0,
    targetAuditStepCallsAtBoot: 0,
    targetAuditStepFullCallsAtBoot: 0,
    targetStyleTextEncodeCallsAtBoot: 0,
    styleTextEncodeProbe: 'own-kernel-session._cacheStats',
    styleTextEncodeCountersAtBoot: { styleRecordEncodes: 0, textBundleEncodes: 0, tagEncodes: 0 },
    targetTemplatesCompiledAtBoot: false,
    targetDrawPlanConstructedAtBoot: false,
    targetInstancePoolAllocatedAtBoot: false,
    enginePlaceholderDrawPlanOnly: true,
    glyphAtlasBuiltAtBoot: false,
    glyphAtlasDeferredToFirstMountIR: true,
    glTargetDataUploadsAtBoot: 0,
    glBufferSubDataCallsAtBoot: 0,
    glTexImage2DFromCanvasCallsAtBoot: 0,
    glBufferDataCallsAtBoot: 1,
    glBufferDataBytesAtBoot: 32,
    glInstanceBufferAllocatedAtBoot: false,
    glInstanceBufferBytesAtBoot: 0,
    glTexImage2DCallsAtBoot: 2,
    glTexImage2DBytesAtBoot: 20,
    glTexImage2DLargeCallsAtBoot: 0,
    glParamTextureAllocatedAtBoot: false,
    wasmKernelCompiledInPageBoot: true,
    wasmCompileInstantiateStageMs: 1.5,
    wasmInstantiateCallsAtBoot: 1,
    wasmInstantiateCallsTotalSeenByProbe: 1,
    kernelBundleAtBootIsEnginePlaceholder: true,
    kernelCountersBeforeFirstMount: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0, auditStepFullCalls: 0 },
    moduleLoadStageMeasured: true,
    moduleLoadStartSource: 'index-inline-pre-module-script',
    ...overrides,
  };
}

function makeBootRecord(overrides = {}) {
  const { evidence, ...rest } = overrides;
  return bootManifest.createBootPrewarmRecord({
    kernelMode: 'own-rust',
    bootPrewarmMs: 123.5,
    stageTimingsMs: {
      'module-load': 12.5,
      'module-graph-load': 4.5,
      'font-shaper-open': 18.25,
      'engine-init': 2.5,
      'webgl-context-shader-compile-link': 24.75,
      'wasm-compile-instantiate': 31.5,
    },
    performed: [
      'module-load',
      'wasm-compile',
      'wasm-instantiate',
      'font-shaper-open',
      'webgl-context-shader-compile-link',
      'gl-pipeline-static-resources',
      'engine-init',
    ],
    evidence: validBootEvidence(evidence || {}),
    ...rest,
  });
}

function makeOwnRustResults({ withBootPrewarm = true, withNewRunnerMarker = true } = {}) {
  const dprEvidence = {};
  const hudBurst = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    const samples = d === 1 ? [4.25, 0.31, 0.28, 0.33] : [6.5, 0.52, 0.47, 0.5];
    const slotSamples = d === 1 ? [0.012, 0.015, 0.011, 0.014] : [0.021, 0.024, 0.02, 0.022];
    const mountTiming = { syncTotalMs: d === 1 ? 22.5 : 18.8, bootPrewarmIncludedInSyncMs: false };
    if (withNewRunnerMarker) mountTiming.timingStart = 'mountIR-invocation';
    dprEvidence[dpr] = {
      dpr: d,
      coldMount: {
        peakFrameMsWindow: Math.max(...samples),
        frameMsSamplesWithFirstFrame: samples,
        rowT: d === 1 ? 31.5 : 44.25,
        wallToSettled: d === 1 ? 210.5 : 290.25,
        coldSyncMs: d === 1 ? 22.4 : 18.75,
        mountTiming,
        kernelPathEvidence: {
          wasmInstantiateCallsDuringMountIR: 0,
          measureTextCallsDuringMountIR: d === 1 ? 95 : 95,
          measureTextCallsDuringMountIRExcludingGlyphAtlasBake: 0,
          glyphAtlasBakedThisMount: true,
          glyphAtlasBakeMeasureTextCallsDuringMountIR: 95,
          ownKernel: { kernelBoxCount: 211, kernelCounters: { mountTreeCalls: 1 } },
        },
      },
      viewportActual: {
        innerWidth: 390,
        innerHeight: 844,
        devicePixelRatio: d,
        canvasCssWidth: 390,
        canvasCssHeight: 844,
        canvasBackingWidth: 390 * d,
        canvasBackingHeight: 844 * d,
        crossOriginIsolated: false,
      },
      gpuInfo: {
        vendor: 'Google Inc. (Google)',
        renderer: 'WebKit WebGL',
        unmaskedVendor: 'Google Inc. (Google)',
        unmaskedRenderer: GPU_TEXT,
        version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      },
      kernelModeLive: 'own-rust',
      ownRustBoot: {
        kernelMode: 'own-rust',
        kernelWasmUrl: '/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
        fontShaperWasmUrl: '/crates/audit-font-shaper/dist/audit_font_shaper.wasm',
        fontSource: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        textProviderKind: 'font-shaper-rs',
      },
      bootPrewarm: withBootPrewarm ? makeBootRecord({ bootPrewarmMs: d === 1 ? 412.5 : 368.25 }) : undefined,
      pageErrors: [],
    };
    if (!withBootPrewarm) delete dprEvidence[dpr].bootPrewarm;
    hudBurst[dpr] = {
      dpr: d,
      iterations: 600,
      kernelPathEvidence: {
        wasmInstantiateCallsTotal: 1,
        wasmInstantiateStreamingCallsTotal: 0,
        kernelStepWrappedCallsTotal: 0,
        canvasMeasureTextCallsTotalDuringScenario: 0,
        atlasBuildMeasureTextCallsOnceAtInit: 95,
        runtimeMetricsDelta: { l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0 },
      },
      batchAmortizedK100: {
        runs: slotSamples.map((v, idx) => ({ repetition: idx, K: 100, totalMs: v * 100, amortizedPerSlotMs: v })),
        amortizedMsStats: { mean: slotSamples.reduce((a, b) => a + b, 0) / slotSamples.length, max: Math.max(...slotSamples) },
      },
      burst600TierCountsDelta: {
        l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0, pinnedComponents: 0, circuitOpened: 0, fullTreeScans: 0,
      },
      ownKernelEvidence: {
        kernelLoaded: true,
        source: 'own-kernel-controller counters (MountIRKernelBridge.snapshotCounters)',
        countersBefore600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
        countersAfter600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
        deltaDuring600Burst: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0 },
        totalCallsDuring600Burst: 0,
        maxPerFrameCallsDelta: 0,
        deltaDuringBatchK100: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
        deltaDuringCalibrationK1000: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
      },
      pageBoot: {
        kernelModeLive: 'own-rust',
        ownRustBoot: { textProviderKind: 'font-shaper-rs' },
      },
      pageErrors: [],
    };
  }
  const results = {
    schema: 'audit-m35-mountir-results/v2',
    generatedAt: FIXED_GENERATED_AT,
    kernelMode: 'own-rust',
    windowDeclaration: '腾讯云 Linux (audit-tencent) 非独占参考窗实测（远端一次只开 1 个 Chromium，不占用本机 Windows chrome.lock / slots）；非正式达标窗。',
    browserVersion: '140.0.7339.16',
    chromeExecutable: 'playwright-default',
    environment: {
      platform: 'linux',
      release: '6.8.0-45-generic',
      node: 'v22.14.0',
      host: 'VM-0-15-ubuntu',
      remoteLinux: true,
      browserLockWrapper: 'audit-with-browser-lock',
      executionHost: 'audit-tencent',
    },
    slot: { lockScope: 'remote audit-with-browser-lock (flock /tmp/audit-remote-browser.lock); local Windows .team/slots and chrome.lock untouched' },
    ownRust: {
      kernelMode: 'own-rust',
      kernelWasm: { path: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', bytes: 677514, sha256: 'f'.repeat(64) },
      fontShaperWasm: { path: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm', bytes: 120527, sha256: 'e'.repeat(64) },
      font: { path: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bytes: 759720, sha256: 'd'.repeat(64), source: 'os-system-font (read-only, not committed)' },
      textProviderKind: 'font-shaper-rs',
    },
    dprEvidence,
    hudBurst,
  };
  if (withBootPrewarm) results.bootPrewarm = bootManifest.buildResultsBootPrewarmSummary(results);
  return results;
}

function createMockGl() {
  const log = {
    bufferData: [],
    bufferSubData: [],
    texImage2D: [],
    texSubImage2D: [],
    attribsEnabled: [],
    attribDivisors: [],
    vertexAttribPointers: [],
    drawArraysInstanced: [],
  };
  let nextId = 1;
  const gl = {
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8, FLOAT: 0x1406,
    TRIANGLE_STRIP: 0x0005, DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, STENCIL_TEST: 0x0b90, BLEND: 0x0be2,
    SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303, ONE: 1, COLOR_BUFFER_BIT: 0x4000,
    TEXTURE0: 0x84c0, TEXTURE1: 0x84c1, TEXTURE_2D: 0x0de1, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    NEAREST: 0x2600, LINEAR: 0x2601, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803, CLAMP_TO_EDGE: 0x812f,
    UNPACK_ALIGNMENT: 0x0cf5, RGBA32F: 0x8814, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241, UNPACK_FLIP_Y_WEBGL: 0x9240, SCISSOR_TEST: 0x0c11,
    ACTIVE_TEXTURE: 0x84e0, TEXTURE_BINDING_2D: 0x8069, VENDOR: 0x1f00, RENDERER: 0x1f01, VERSION: 0x1f02, SHADING_LANGUAGE_VERSION: 0x8b8c,
    createShader: () => ({ id: nextId++ }),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    createProgram: () => ({ id: nextId++ }),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    createBuffer: () => ({ id: nextId++ }),
    bindBuffer() {},
    bufferData(target, dataOrSize, usage) {
      const bytes = typeof dataOrSize === 'number'
        ? dataOrSize
        : (dataOrSize && typeof dataOrSize.byteLength === 'number' ? dataOrSize.byteLength : 0);
      log.bufferData.push({ target, bytes, usage, isSize: typeof dataOrSize === 'number' });
    },
    bufferSubData(target, offset, data, srcOffset, length) {
      log.bufferSubData.push({ target, offset, length: length !== undefined ? length : (data && data.byteLength) || 0 });
    },
    createVertexArray: () => ({ id: nextId++ }),
    bindVertexArray() {},
    enableVertexAttribArray(loc) { log.attribsEnabled.push(loc); },
    vertexAttribPointer(loc, size, type, normalized, stride, offset) { log.vertexAttribPointers.push({ loc, size, stride, offset }); },
    vertexAttribDivisor(loc, divisor) { log.attribDivisors.push({ loc, divisor }); },
    createTexture: () => ({ id: nextId++ }),
    activeTexture() {},
    bindTexture() {},
    texParameteri() {},
    pixelStorei() {},
    texImage2D(...args) { log.texImage2D.push(args.slice()); },
    texSubImage2D(...args) { log.texSubImage2D.push(args.slice()); },
    getUniformLocation: () => ({ id: nextId++ }),
    useProgram() {},
    uniform1f() {},
    uniform1i() {},
    uniform2f() {},
    uniform4f() {},
    getExtension: () => null,
    getParameter: () => '',
    viewport() {},
    disable() {},
    enable() {},
    blendFuncSeparate() {},
    colorMask() {},
    clearColor() {},
    clear() {},
    scissor() {},
    drawArraysInstanced(mode, first, count, instances) { log.drawArraysInstanced.push({ mode, first, count, instances }); },
    drawArrays() {},
    drawElements() {},
    drawElementsInstanced() {},
    readPixels() {},
    finish() {},
    bindFramebuffer() {},
  };
  return { gl, log };
}

test('M252-R2 P1-1: renderer boots with context/program/VAO shell/quad VBO/1x1 blank textures only; GPU instance buffer + instance VAO attributes + param table texture deferred to ensureInstanceBuffer/ensureParamTexture', () => {
  assert.equal(typeof rendererMod.createMountRenderer, 'function');
  const { gl, log } = createMockGl();
  const canvas = { style: {}, width: 0, height: 0, getContext(kind) { return kind === 'webgl2' ? gl : null; } };
  const drawPlanHost = { drawPlan: mountirMod.createEnginePlaceholderDrawPlan() };
  const renderer = rendererMod.createMountRenderer({
    canvas,
    cssWidth: 390,
    cssHeight: 844,
    drawPlanHost,
    glyphCanvas: null,
    dpr: 1,
  });

  // Boot GPU buffer allocation: ONLY the 32-byte static quad VBO. No instance buffer of capacity*V_STRIDE.
  assert.equal(log.bufferData.length, 1, 'boot must issue exactly one bufferData (static quad VBO)');
  assert.equal(log.bufferData[0].bytes, 32);
  assert.equal(log.bufferData[0].isSize, false);
  assert.deepEqual(log.attribsEnabled, [0], 'boot VAO shell only enables quad attribute 0; instance attribute setup is deferred');
  assert.deepEqual(log.attribDivisors, [{ loc: 0, divisor: 0 }], 'no per-instance divisor attributes at boot');
  assert.equal(log.vertexAttribPointers.length, 1, 'only quad vertexAttribPointer at boot');
  // Boot textures: 1x1 blank glyph + 1x1 blank param placeholder (no 32-row param table, no canvas glyph atlas).
  assert.equal(log.texImage2D.length, 2, 'boot uploads only 1x1 blank placeholder textures');
  for (const call of log.texImage2D) {
    const width = call[3];
    const height = call[4];
    assert.equal(width, 1);
    assert.equal(height, 1);
  }
  assert.equal(renderer.state.instanceBufferAllocated, false, 'renderer state reports no instance buffer at boot');
  assert.equal(renderer.state.instanceBufferBytes, 0);
  assert.equal(renderer.state.paramTextureAllocated, false, '32-row param table texture is not allocated at boot');

  // Placeholder renderFrame (0 segments) must still work without an instance buffer.
  const placeholderFrame = renderer.renderFrame('boot-placeholder');
  assert.equal(placeholderFrame.drawCallsTotal, 0);
  assert.equal(log.bufferSubData.length, 0);

  // Instance buffer + VAO instance attributes are allocated inside the timed mountIR via ensureInstanceBuffer.
  assert.equal(typeof renderer.ensureInstanceBuffer, 'function');
  const capacity = 16384;
  const alloc = renderer.ensureInstanceBuffer(capacity);
  assert.equal(alloc.bytes, capacity * V_STRIDE);
  assert.equal(log.bufferData.length, 2, 'ensureInstanceBuffer performs the capacity bufferData');
  assert.equal(log.bufferData[1].bytes, capacity * V_STRIDE);
  assert.equal(log.bufferData[1].isSize, true);
  assert.equal(log.bufferData[1].usage, gl.DYNAMIC_DRAW);
  assert.equal(renderer.state.instanceBufferAllocated, true);
  assert.equal(renderer.state.instanceBufferBytes, capacity * V_STRIDE);
  assert.ok(log.attribDivisors.filter((d) => d.divisor === 1).length >= 4, 'instance attributes get divisor 1 after ensureInstanceBuffer');
  assert.ok(log.vertexAttribPointers.some((p) => p.loc !== 0 && p.stride === V_STRIDE), 'instance attribute pointers use V_STRIDE');

  // Re-allocating the same capacity is a no-op; growing reallocates.
  renderer.ensureInstanceBuffer(capacity);
  assert.equal(log.bufferData.length, 2);
  renderer.ensureInstanceBuffer(capacity * 2);
  assert.equal(log.bufferData.length, 3);
  assert.equal(log.bufferData[2].bytes, capacity * 2 * V_STRIDE);

  // Param table texture (32 rows) is allocated by ensureParamTexture (inside first mountIR).
  assert.equal(typeof renderer.ensureParamTexture, 'function');
  renderer.ensureParamTexture();
  assert.equal(log.texImage2D.length, 3);
  const paramCall = log.texImage2D[2];
  assert.equal(paramCall[3], PARAM_TEXELS_PER_ROW);
  assert.equal(paramCall[4], 32);
  assert.equal(renderer.state.paramTextureAllocated, true);
  assert.equal(renderer.state.paramTextureRows, 32);
  renderer.updateParamRows(new Float32Array(PARAM_TEXELS_PER_ROW * 4));
  assert.equal(log.texSubImage2D.length, 1);

  // A plan with draw segments/upload ranges refuses to render without an allocated instance buffer.
  const { gl: gl2, log: log2 } = createMockGl();
  const canvas2 = { style: {}, width: 0, height: 0, getContext(kind) { return kind === 'webgl2' ? gl2 : null; } };
  const host2 = { drawPlan: mountirMod.createEnginePlaceholderDrawPlan() };
  const renderer2 = rendererMod.createMountRenderer({ canvas: canvas2, cssWidth: 390, cssHeight: 844, drawPlanHost: host2, glyphCanvas: null, dpr: 1 });
  host2.drawPlan = {
    pool: { slotF32: new Float32Array(52) },
    flushUploads: () => [{ byteOffset: 0, byteLength: 16 }],
    getDrawSegments: () => [{ scissorId: 0, firstInstance: 0, count: 1 }],
  };
  assert.throws(() => renderer2.renderFrame('no-instance-buffer'), /instance buffer not allocated/i);
  assert.equal(log2.bufferSubData.length, 0);
  renderer2.ensureInstanceBuffer(1);
  log2.bufferSubData.length = 0;
  const realFrame = renderer2.renderFrame('with-instance-buffer');
  assert.equal(realFrame.drawCallsTotal, 1);
  assert.equal(log2.bufferSubData.length, 1);
  assert.equal(realFrame.bufferSubDataBytes, 16);

  // Static: renderer boot constructor never calls bufferData with drawPlan.pool.capacity.
  const rendererSrc = fs.readFileSync(path.join(PROTOTYPE_DIR, 'renderer.mjs'), 'utf8');
  assert.equal(rendererSrc.includes('drawPlan.pool.capacity * V_STRIDE'), false, 'boot constructor must not allocate instance buffer from placeholder drawPlan capacity');
  assert.ok(rendererSrc.includes('function ensureInstanceBuffer('));
  assert.ok(rendererSrc.includes('function ensureParamTexture('));
});

test('M252-R2 P1-1: manifest allows only engine-static boot GL resources and explicitly forbids GPU instance buffer / param table preallocation; evidence reports boot glBufferData/glInstanceBuffer truthfully', () => {
  const allowed = bootManifest.ENGINE_BOOT_PREWARM_ALLOWED;
  const glAllowed = allowed.find((item) => item.id === 'gl-pipeline-static-resources');
  assert.ok(glAllowed);
  assert.equal(/engine-sized empty instance buffer/i.test(glAllowed.label), false, 'manifest must not classify an engine-sized instance buffer as allowed');
  assert.equal(/instance buffer/i.test(glAllowed.label), false, 'boot allowed GL resources list must not include an instance buffer');
  assert.match(glAllowed.label, /1x1 blank/i);
  const forbidden = bootManifest.ENGINE_BOOT_PREWARM_FORBIDDEN;
  const poolForbidden = forbidden.find((item) => item.id === 'instance-pool-target-instances');
  assert.match(poolForbidden.label, /GPU instance buffer/i);
  assert.match(poolForbidden.label, /createBuffer\/bufferData/i);
  assert.match(poolForbidden.label, /first mountIR/i);
  const glUploadForbidden = forbidden.find((item) => item.id === 'gl-buffer-upload-target-data');
  assert.match(glUploadForbidden.label, /param table/i);
  assert.equal(bootManifest.BOOT_PREWARM_MAX_GL_BUFFER_DATA_BYTES, 32, 'boot GL bufferData cap = static quad VBO (8 f32 = 32B)');

  // Evidence must disqualify GPU instance buffer / target-sized texture allocation at boot.
  const plan = mountirMod.createEnginePlaceholderDrawPlan();
  assert.equal(plan.pool.slotF32, null);
  assert.equal(plan.pool.capacity, 0, 'placeholder plan carries no target instance pool capacity');

  // Full valid record passes; any forbidden GPU buffer/param-table preallocation fails closed.
  const good = makeBootRecord();
  assert.deepEqual(bootManifest.findBootPrewarmBoundaryViolations(good), []);
  assert.equal(good.evidenceComplete, true);
  const withGpuPool = makeBootRecord({ evidence: { glBufferDataBytesAtBoot: 16384 * V_STRIDE, glInstanceBufferBytesAtBoot: 16384 * V_STRIDE, glInstanceBufferAllocatedAtBoot: true, targetInstancePoolAllocatedAtBoot: true } });
  const vGpuPool = bootManifest.findBootPrewarmBoundaryViolations(withGpuPool);
  assert.ok(vGpuPool.some((v) => /glBufferDataBytesAtBoot|instance buffer|instance pool/i.test(v)));
  assert.ok(vGpuPool.some((v) => /glInstanceBufferBytesAtBoot/.test(v)));
  assert.ok(vGpuPool.some((v) => /glInstanceBufferAllocatedAtBoot/.test(v)));
  assert.ok(vGpuPool.some((v) => /targetInstancePoolAllocatedAtBoot/.test(v)));

  const withLargeTex = makeBootRecord({ evidence: { glTexImage2DLargeCallsAtBoot: 1, glTexImage2DBytesAtBoot: 16384 } });
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(withLargeTex).some((v) => /glTexImage2DLargeCallsAtBoot/.test(v)));

  // own-rust headless boot record: evidence truthfully 0/false with real style/text probe (no hardcoded 0) and no module-load claim without a measured stage.
  const page = mountirMod.createMountIRPageApi({ kernelMode: 'prototype' });
  const bp = page.bootPrewarm;
  assert.deepEqual(bp.boundaryViolations, []);
  assert.equal(bp.evidence.glBufferDataCallsAtBoot, 0, 'headless Node boot issues no GL bufferData');
  assert.equal(bp.evidence.glBufferDataBytesAtBoot, 0);
  assert.equal(bp.evidence.glInstanceBufferAllocatedAtBoot, false);
  assert.equal(bp.evidence.glInstanceBufferBytesAtBoot, 0);
  assert.equal(bp.evidence.glTexImage2DCallsAtBoot, 0);
  assert.equal(bp.evidence.glTexImage2DLargeCallsAtBoot, 0);
  assert.equal(bp.evidence.targetInstancePoolAllocatedAtBoot, false);
  assert.equal(bp.evidence.glParamTextureAllocatedAtBoot, false);
  assert.equal(bp.evidence.moduleLoadStageMeasured, false, 'Node API call has no module-load stage');
  assert.equal(bp.performed.includes('module-load'), false, 'module-load must not be claimed without a measured stage');
  assert.equal(bp.evidence.moduleLoadStartSource, 'not-measured');
  assert.equal(bp.evidence.styleTextEncodeProbe, 'not-applicable:prototype-no-kernel-session');
  assert.equal(bp.evidence.targetStyleTextEncodeCallsAtBoot, 0);

  // Own-rust boot records the real kernel session style/text encode counters; mounting later proves the probe is live.
  const ownRustPage = mountirMod.createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
  });
  // Synchronous boot record is finalized before ready in own-rust async mode; wait for the finalized record.
  return ownRustPage.ready.then(() => {
    const ownBp = ownRustPage.bootPrewarm;
    assert.deepEqual(ownBp.boundaryViolations, []);
    assert.equal(ownBp.evidence.styleTextEncodeProbe, 'own-kernel-session._cacheStats');
    assert.equal(ownBp.evidence.targetStyleTextEncodeCallsAtBoot, 0);
    assert.deepEqual(ownBp.evidence.styleTextEncodeCountersAtBoot, { styleRecordEncodes: 0, textBundleEncodes: 0, tagEncodes: 0 });
    const session = ownRustPage.ownKernelController.bridge.session;
    ownRustPage.mountIR(createFullSceneBundle(), fullSceneInstances());
    const cs = session._cacheStats;
    const afterMountTotal = cs.styleRecordEncodes + cs.textBundleEncodes + cs.tagEncodes;
    assert.ok(afterMountTotal > 0, `style/text encode counters must be live (got ${afterMountTotal} after mount)`);
    assert.equal(ownBp.evidence.targetStyleTextEncodeCallsAtBoot, 0, 'boot evidence remains the boot-time snapshot');
  });
});

test('M252-R2 P1-1: mountIR allocates GPU instance buffer inside the timed call (not at boot) and reports it in mountTiming', () => {
  const page = mountirMod.createMountIRPageApi({ kernelMode: 'prototype', headless: true });
  assert.equal(page.renderer.instanceBufferCapacity, undefined, 'headless stub has no instance buffer capacity at boot');
  assert.equal(page.renderer.paramTextureAllocated, false);
  const res = page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }), { capacity: 2048 });
  assert.equal(page.renderer.instanceBufferCapacity, 2048);
  assert.equal(page.renderer.paramTextureAllocated, true);
  const mt = res.info.mountTiming;
  assert.equal(mt.gpuInstanceBufferAllocatedThisMount, true);
  assert.equal(mt.gpuInstanceBufferCapacity, 2048);
  assert.equal(mt.gpuInstanceBufferBytes, 2048 * V_STRIDE);
  assert.equal(mt.gpuInstanceBufferAllocationDeferredFromBoot, true);
  assert.equal(typeof mt.gpuInstanceBufferAllocMs, 'number');
  assert.ok(mt.gpuInstanceBufferAllocMs >= 0);

  const src = fs.readFileSync(path.join(PROTOTYPE_DIR, 'mountir.mjs'), 'utf8');
  const ensureIdx = src.indexOf('renderer.ensureInstanceBuffer(drawPlan.pool.capacity)');
  const mountFnIdx = src.indexOf('function mountIR(');
  const planNewIdx = src.indexOf('new MountDrawPlan({');
  assert.ok(mountFnIdx > 0 && planNewIdx > mountFnIdx, 'MountDrawPlan is constructed inside mountIR');
  assert.ok(ensureIdx > planNewIdx, 'ensureInstanceBuffer is called inside mountIR after MountDrawPlan construction');
  assert.equal((src.match(/ensureInstanceBuffer\(/g) || []).length, 2, 'single ensureInstanceBuffer call site (+ typeof guard)');
});

test('M252-R2 P2-1: manifest boundary validation is fail-closed for missing evidence keys, missing forbidden/gate, wrong types and fabricated defaults', () => {
  const record = makeBootRecord();
  assert.deepEqual(bootManifest.findBootPrewarmBoundaryViolations(record), []);

  // Missing evidence keys are violations, not silently treated as 0/false.
  for (const key of [
    'mountIRCallCountAtBoot',
    'targetMountTreeCallsAtBoot',
    'targetUpdateDeltaCallsAtBoot',
    'targetAuditStepCallsAtBoot',
    'targetStyleTextEncodeCallsAtBoot',
    'glTargetDataUploadsAtBoot',
    'glBufferDataCallsAtBoot',
    'glBufferDataBytesAtBoot',
    'glInstanceBufferBytesAtBoot',
    'targetTemplatesCompiledAtBoot',
    'targetDrawPlanConstructedAtBoot',
    'targetInstancePoolAllocatedAtBoot',
    'glyphAtlasBuiltAtBoot',
    'glInstanceBufferAllocatedAtBoot',
    'glParamTextureAllocatedAtBoot',
    'styleTextEncodeProbe',
    'moduleLoadStageMeasured',
  ]) {
    const missing = structuredClone(record);
    delete missing.evidence[key];
    const violations = bootManifest.findBootPrewarmBoundaryViolations(missing);
    assert.ok(violations.some((v) => v.includes(key)), `missing evidence.${key} must be a violation (got: ${violations.join('; ')})`);
  }

  // Wrong types fail closed.
  for (const [key, badValue] of [
    ['mountIRCallCountAtBoot', '0'],
    ['targetMountTreeCallsAtBoot', -1],
    ['targetTemplatesCompiledAtBoot', 'false'],
    ['glBufferDataBytesAtBoot', Number.NaN],
    ['wasmInstantiateCallsAtBoot', '1'],
  ]) {
    const bad = structuredClone(record);
    bad.evidence[key] = badValue;
    assert.ok(bootManifest.findBootPrewarmBoundaryViolations(bad).some((v) => v.includes(key)), `invalid type for evidence.${key} must be a violation`);
  }

  // Missing / incomplete forbidden manifest, missing gate, incomplete gate.
  const noForbidden = structuredClone(record);
  delete noForbidden.forbidden;
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(noForbidden).some((v) => /forbidden manifest missing/.test(v)));
  const shortForbidden = structuredClone(record);
  shortForbidden.forbidden = shortForbidden.forbidden.slice(0, 3);
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(shortForbidden).some((v) => /forbidden manifest incomplete/.test(v)));
  const noGate = structuredClone(record);
  delete noGate.gate;
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(noGate).some((v) => /gate/.test(v)));
  const badGate = structuredClone(record);
  badGate.gate = { includedIn20msGate: false };
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(badGate).some((v) => /gate/.test(v)));
  const gateCounted = structuredClone(record);
  gateCounted.gate.includedIn20msGate = true;
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(gateCounted).some((v) => /includedIn20msGate/.test(v)));

  // Small adversarial record shape from the review: schema + bootPrewarmMs + empty evidence.
  const emptyEvidence = { schema: bootManifest.MOUNTIR_BOOT_PREWARM_SCHEMA, bootPrewarmMs: 10, evidence: {} };
  const emptyViolations = bootManifest.findBootPrewarmBoundaryViolations(emptyEvidence);
  assert.ok(emptyViolations.length >= 5, `empty evidence record must produce violations (got ${emptyViolations.length})`);
  assert.throws(() => bootManifest.assertBootPrewarmBoundary(emptyEvidence), /boot prewarm boundary violated/);
  assert.throws(() => bootManifest.buildBootPrewarmDisclosure({ perDpr: { 1: emptyEvidence, 2: null } }), /boot prewarm boundary violated/);

  // createBootPrewarmRecord must not fabricate missing zero/false evidence.
  const fabricated = bootManifest.createBootPrewarmRecord({ kernelMode: 'own-rust', bootPrewarmMs: 10 });
  assert.equal(fabricated.evidence.mountIRCallCountAtBoot, undefined, 'missing evidence keys must stay undefined');
  assert.equal(fabricated.evidence.targetTemplatesCompiledAtBoot, undefined);
  assert.equal(fabricated.evidenceComplete, false);
  assert.ok(fabricated.boundaryViolations.length > 0);

  // Missing bootPrewarmMs on a record fails as a boundary violation too.
  const noMs = structuredClone(record);
  noMs.bootPrewarmMs = null;
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(noMs).some((v) => /bootPrewarmMs must be a finite number/.test(v)));

  // styleTextEncodeProbe must match the kernel mode and counters must be consistent.
  const badProbe = makeBootRecord({ evidence: { styleTextEncodeProbe: 'not-applicable:prototype-no-kernel-session' } });
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(badProbe).some((v) => /styleTextEncodeProbe/.test(v)));
  const inconsistentCounters = makeBootRecord({ evidence: { styleTextEncodeCountersAtBoot: { styleRecordEncodes: 1, textBundleEncodes: 0, tagEncodes: 0 } } });
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(inconsistentCounters).some((v) => /styleTextEncodeCountersAtBoot|targetStyleTextEncodeCallsAtBoot/.test(v)));
});

test('M252-R2 P2-1: new-runner results missing bootPrewarm fail closed in bundle and post checks; legacy post-process results still skip', () => {
  assert.equal(typeof bootManifest.resultsRequireBootPrewarm, 'function');
  const newRunner = makeOwnRustResults({ withBootPrewarm: false, withNewRunnerMarker: true });
  assert.equal(bootManifest.resultsRequireBootPrewarm(newRunner), true);
  assert.throws(() => buildMountirMeasurementBundle(newRunner), /bootPrewarm|new-runner/i);
  assert.throws(() => bootManifest.assertBootPrewarmResultsCoverage(newRunner), /bootPrewarm/i);

  const legacy = makeOwnRustResults({ withBootPrewarm: false, withNewRunnerMarker: false });
  assert.equal(bootManifest.resultsRequireBootPrewarm(legacy), false);
  const legacyBundle = buildMountirMeasurementBundle(legacy);
  assert.equal(legacyBundle.disclosure.bootPrewarm.measured, false);
  assert.equal(bootManifest.assertBootPrewarmResultsCoverage(legacy), false);

  // Post checks: new runner without bootPrewarm yields failing checks; legacy yields none.
  assert.equal(typeof runMountir.evaluateBootPrewarmPostChecks, 'function');
  const newChecks = runMountir.evaluateBootPrewarmPostChecks(newRunner);
  assert.ok(newChecks.some((c) => /bootPrewarm/.test(c.name) && c.pass === false), 'new runner missing bootPrewarm must emit a failing check');
  const legacyChecks = runMountir.evaluateBootPrewarmPostChecks(legacy);
  assert.deepEqual(legacyChecks, [], 'legacy results skip boot prewarm checks');

  const valid = makeOwnRustResults({ withBootPrewarm: true });
  const validChecks = runMountir.evaluateBootPrewarmPostChecks(valid);
  assert.ok(validChecks.length >= 3);
  assert.equal(validChecks.every((c) => c.pass === true), true, `expected all bootPrewarm checks pass: ${JSON.stringify(validChecks.filter((c) => !c.pass))}`);

  // Tampered record with empty boundaryViolations must still fail post checks (recompute from evidence).
  const tampered = makeOwnRustResults({ withBootPrewarm: false });
  const badRec = makeBootRecord({ evidence: { targetMountTreeCallsAtBoot: 1 } });
  badRec.boundaryViolations = [];
  tampered.dprEvidence['1'].bootPrewarm = makeBootRecord();
  tampered.dprEvidence['2'].bootPrewarm = makeBootRecord();
  tampered.bootPrewarm = bootManifest.buildResultsBootPrewarmSummary(structuredClone(tampered));
  tampered.dprEvidence['1'].bootPrewarm = badRec;
  const tamperedChecks = runMountir.evaluateBootPrewarmPostChecks(tampered);
  assert.ok(tamperedChecks.some((c) => /dpr1\.bootPrewarmNoTargetComponentLevelPrewarm/.test(c.name) && c.pass === false));
});

// Pre-P2-2 legacy results carry only the raw measureText count: no
// measureTextCallsDuringMountIRExcludingGlyphAtlasBake and no
// glyphAtlasBakeMeasureTextCallsDuringMountIR on the cold-mount kernelPathEvidence.
function stripLegacyMeasureTextBakeFields(results) {
  const legacy = structuredClone(results);
  for (const dpr of ['1', '2']) {
    const kp = legacy.dprEvidence[dpr].coldMount.kernelPathEvidence;
    delete kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake;
    delete kp.glyphAtlasBakeMeasureTextCallsDuringMountIR;
  }
  return legacy;
}

test('M252-R2 P2-2: deferred glyph atlas updates probe counts; report shows measureText excluding one-time atlas bake with raw/bake note', () => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  class FakeCanvasRenderingContext2D {
    constructor() {
      this.font = '';
      this.fillStyle = '';
      this.textBaseline = '';
      this.textAlign = '';
    }
    measureText(ch) { void ch; return { width: 10 }; }
    fillText() {}
    clearRect() {}
  }
  const ctx2d = new FakeCanvasRenderingContext2D();
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    getContext(kind) { return kind === '2d' ? ctx2d : null; },
  });
  globalThis.CanvasRenderingContext2D = FakeCanvasRenderingContext2D;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = 1;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  delete globalThis.__mountIRMeasureTextProbe;
  try {
    const page = mountirMod.createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: makeCanvas() });
    assert.equal(page.state.prototypeBuildMeasureTextCalls, 0, 'DOM atlas is deferred: no bake measureText at boot');
    assert.equal(page.glyphAtlasState.built, false);
    const bp = page.bootPrewarm;
    assert.deepEqual(bp.boundaryViolations, []);
    assert.equal(bp.evidence.glyphAtlasBuiltAtBoot, false);
    assert.equal(bp.evidence.glyphAtlasDeferredToFirstMountIR, true);

    const res = page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
    const kp = res.info.kernelPathEvidence;
    assert.equal(page.glyphAtlasState.built, true);
    assert.equal(page.glyphAtlasState.builtAt, 'first-mountIR');
    assert.ok(page.glyphAtlasState.bakeMeasureTextCalls > 0);
    assert.equal(page.state.prototypeBuildMeasureTextCalls, page.glyphAtlasState.bakeMeasureTextCalls, 'atlasBuildMeasureTextCallsOnceAtInit is populated after lazy atlas build');
    // M262: the first mount bakes only the glyph subset it actually uses. The HUD preset uses
    // exactly '0','1','2','3','5',':' (6 glyphs) — assert that exact subset count, not ~95.
    assert.equal(page.glyphAtlasState.initialSubsetGlyphCount, 6, `HUD subset bake should cover exactly 6 glyphs, got ${page.glyphAtlasState.initialSubsetGlyphCount}`);
    assert.equal(page.state.prototypeBuildMeasureTextCalls, 6, `HUD subset bake should measure exactly 6 glyphs, got ${page.state.prototypeBuildMeasureTextCalls}`);
    assert.equal(page.glyphAtlasState.bakedGlyphCount, 6);
    assert.equal(kp.measureTextCallsDuringMountIR, page.glyphAtlasState.bakeMeasureTextCalls);
    assert.equal(kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake, 0, 'HUD mount itself measures 0 text beyond the one-time atlas bake');
    assert.equal(kp.glyphAtlasBakeMeasureTextCallsDuringMountIR, page.glyphAtlasState.bakeMeasureTextCalls);
    assert.equal(kp.glyphAtlasBakedThisMount, true);

    // Report: legacy fixture (raw-only measureText fields) keeps the old raw-only row
    // byte-identical; current committed results render the excluding-bake + raw/bake row.
    const committed = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'mountir-results.json'), 'utf8'));
    const legacyResults = stripLegacyMeasureTextBakeFields(committed);
    const legacyKp1 = legacyResults.dprEvidence['1'].coldMount.kernelPathEvidence;
    const legacyKp2 = legacyResults.dprEvidence['2'].coldMount.kernelPathEvidence;
    assert.equal(legacyKp1.measureTextCallsDuringMountIRExcludingGlyphAtlasBake, undefined, 'legacy fixture has no excluding-bake measureText (DPR1)');
    assert.equal(legacyKp2.measureTextCallsDuringMountIRExcludingGlyphAtlasBake, undefined, 'legacy fixture has no excluding-bake measureText (DPR2)');
    assert.equal(legacyKp1.glyphAtlasBakeMeasureTextCallsDuringMountIR, undefined, 'legacy fixture has no atlas-bake measureText (DPR1)');
    assert.equal(legacyKp2.glyphAtlasBakeMeasureTextCallsDuringMountIR, undefined, 'legacy fixture has no atlas-bake measureText (DPR2)');
    assert.equal(typeof legacyKp1.measureTextCallsDuringMountIR, 'number');
    assert.equal(typeof legacyKp2.measureTextCallsDuringMountIR, 'number');
    const legacyMd = buildMarkdownReport(legacyResults);
    assert.ok(legacyMd.includes(`| 冷挂载 \`measureText\` / wasm 实例化增量 | ${legacyKp1.measureTextCallsDuringMountIR} / ${legacyKp1.wasmInstantiateCallsDuringMountIR} | ${legacyKp2.measureTextCallsDuringMountIR} / ${legacyKp2.wasmInstantiateCallsDuringMountIR} |`), 'legacy report keeps the raw-only measureText row from the legacy fixture fields');
    assert.equal(legacyMd.includes('冷挂载 `measureText`（排除一次性 glyph atlas bake'), false, 'legacy report must not inject the excluding-bake measureText row');

    // Current committed results carry the excluding-bake fields: the renderer must show them
    // with the committed raw/bake counts and match the on-disk report byte-for-byte.
    const kp1 = committed.dprEvidence['1'].coldMount.kernelPathEvidence;
    const kp2 = committed.dprEvidence['2'].coldMount.kernelPathEvidence;
    assert.equal(kp1.measureTextCallsDuringMountIRExcludingGlyphAtlasBake, 0, 'committed DPR1 excluding-bake measureText');
    assert.equal(kp1.glyphAtlasBakeMeasureTextCallsDuringMountIR, 11, 'committed DPR1 atlas-bake measureText');
    assert.equal(kp1.measureTextCallsDuringMountIR, 11, 'committed DPR1 raw measureText');
    assert.equal(kp2.measureTextCallsDuringMountIRExcludingGlyphAtlasBake, 0, 'committed DPR2 excluding-bake measureText');
    assert.equal(kp2.glyphAtlasBakeMeasureTextCallsDuringMountIR, 11, 'committed DPR2 atlas-bake measureText');
    assert.equal(kp2.measureTextCallsDuringMountIR, 11, 'committed DPR2 raw measureText');
    const currentMd = buildMarkdownReport(structuredClone(committed));
    const onDiskMd = fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'MOUNTIR-PROTOTYPE-REPORT.md'), 'utf8').replace(/\r\n?/g, '\n');
    assert.equal(currentMd, onDiskMd, 'committed results render byte-identical to the on-disk report');
    assert.ok(
      currentMd.includes(`| 冷挂载 \`measureText\`（排除一次性 glyph atlas bake；raw/bake 见括号）/ wasm 实例化增量 | ${kp1.measureTextCallsDuringMountIRExcludingGlyphAtlasBake}（raw=${kp1.measureTextCallsDuringMountIR}，其中一次性 glyph atlas bake=${kp1.glyphAtlasBakeMeasureTextCallsDuringMountIR}） / ${kp1.wasmInstantiateCallsDuringMountIR} | ${kp2.measureTextCallsDuringMountIRExcludingGlyphAtlasBake}（raw=${kp2.measureTextCallsDuringMountIR}，其中一次性 glyph atlas bake=${kp2.glyphAtlasBakeMeasureTextCallsDuringMountIR}） / ${kp2.wasmInstantiateCallsDuringMountIR} |`),
      'committed report renders the excluding-bake measureText row with committed raw/bake values',
    );
    assert.notEqual(legacyMd, currentMd, 'excluding-bake measureText row is conditional on the committed fields');
    const withExcluding = structuredClone(committed);
    withExcluding.dprEvidence['1'].coldMount.kernelPathEvidence.measureTextCallsDuringMountIR = 95;
    withExcluding.dprEvidence['1'].coldMount.kernelPathEvidence.measureTextCallsDuringMountIRExcludingGlyphAtlasBake = 0;
    withExcluding.dprEvidence['1'].coldMount.kernelPathEvidence.glyphAtlasBakeMeasureTextCallsDuringMountIR = 95;
    withExcluding.dprEvidence['2'].coldMount.kernelPathEvidence.measureTextCallsDuringMountIR = 95;
    withExcluding.dprEvidence['2'].coldMount.kernelPathEvidence.measureTextCallsDuringMountIRExcludingGlyphAtlasBake = 0;
    withExcluding.dprEvidence['2'].coldMount.kernelPathEvidence.glyphAtlasBakeMeasureTextCallsDuringMountIR = 95;
    withExcluding.dprEvidence['1'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 380.5 });
    withExcluding.dprEvidence['2'].bootPrewarm = makeBootRecord({ bootPrewarmMs: 355.25 });
    withExcluding.bootPrewarm = bootManifest.buildResultsBootPrewarmSummary(withExcluding);
    const newMd = buildMarkdownReport(withExcluding);
    assert.ok(newMd.includes('冷挂载 `measureText`（排除一次性 glyph atlas bake'), 'new report row names excluding-bake measureText');
    assert.ok(newMd.includes('raw=95'), 'new report row discloses raw measureText');
    assert.ok(newMd.includes('glyph atlas bake=95'), 'new report row discloses atlas bake measureText');
    assert.ok(newMd.includes('排除一次性 glyph atlas bake 后为 0'), 'boot section discloses excluding-bake cold mount measureText');

    // Bundle disclosure carries the excluding-bake measureText and live style/text probe evidence.
    const results = makeOwnRustResults({ withBootPrewarm: true });
    const bundle = buildMountirMeasurementBundle(results);
    const mt = bundle.coldMount.perDpr['1'].measureTextDuringMountIR;
    assert.ok(mt, 'bundle exposes per-DPR cold mount measureText breakdown');
    assert.equal(mt.raw, 95);
    assert.equal(mt.excludingGlyphAtlasBake, 0);
    assert.equal(mt.glyphAtlasBake, 95);
    assert.ok(bundle.evidenceLayers.measured.some((line) => /measureText/.test(line) && /excluding one-time glyph atlas bake/i.test(line)));
    assert.ok(bundle.evidenceLayers.measured.some((line) => /glBufferDataCallsAtBoot=1/.test(line) && /glBufferDataBytesAtBoot=32/.test(line) && /glInstanceBufferBytesAtBoot=0/.test(line)));
  } finally {
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
    if (prev.CanvasRenderingContext2D === undefined) delete globalThis.CanvasRenderingContext2D; else globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe; else globalThis.__mountIRMeasureTextProbe = prev.probe;
  }
});

test('M252-R2 P2-3: module-load stage covers the ES module graph (pre-module inline start) and is only claimed in performed when measured', () => {
  // Node API call without a module stage: no module-load claim.
  const pageNoStages = mountirMod.createMountIRPageApi({ kernelMode: 'prototype' });
  assert.equal(pageNoStages.bootPrewarm.performed.includes('module-load'), false);
  assert.equal(pageNoStages.bootPrewarm.evidence.moduleLoadStageMeasured, false);
  assert.equal(pageNoStages.bootPrewarm.evidence.moduleLoadStartSource, 'not-measured');
  assert.equal(Number.isFinite(pageNoStages.bootPrewarm.stageTimingsMs['module-load']), false);

  // With an early start + measured module stages (as index.html passes): module-load is claimed and disclosed.
  const earlyStart = performance.now() - 250;
  const pageWithStages = mountirMod.createMountIRPageApi({
    kernelMode: 'prototype',
    bootPrewarmStartedAt: earlyStart,
    bootPrewarmStages: { 'module-graph-load': 40, 'module-byte-fetch': 60, 'module-load': 100 },
    moduleLoadStartSource: 'index-inline-pre-module-script',
  });
  const bp = pageWithStages.bootPrewarm;
  assert.equal(bp.performed.includes('module-load'), true);
  assert.equal(bp.evidence.moduleLoadStageMeasured, true);
  assert.equal(bp.evidence.moduleLoadStartSource, 'index-inline-pre-module-script');
  assert.equal(bp.stageTimingsMs['module-load'], 100);
  assert.equal(bp.stageTimingsMs['module-graph-load'], 40);
  assert.ok(bp.bootPrewarmMs >= 250, `bootPrewarmMs=${bp.bootPrewarmMs} must include the early inline-script start`);
  assert.deepEqual(bp.boundaryViolations, []);

  // Fail closed: performed claims module-load while evidence says the stage was not measured.
  const badClaim = makeBootRecord({ performed: ['module-load', 'engine-init'], evidence: { moduleLoadStageMeasured: false } });
  assert.ok(bootManifest.findBootPrewarmBoundaryViolations(badClaim).some((v) => /module-load/.test(v)));

  // index.html: inline pre-module script records start before the module script; module-load measured from it.
  const html = fs.readFileSync(path.join(PROTOTYPE_DIR, 'index.html'), 'utf8');
  const inlineIdx = html.indexOf('window.__mountIRBootPrewarmStartedAt = performance.now();');
  const moduleIdx = html.indexOf('<script type="module">');
  assert.ok(inlineIdx > 0, 'index.html must record boot prewarm start in an inline script');
  assert.ok(moduleIdx > 0 && inlineIdx < moduleIdx, 'inline start script must precede the module script so ES module graph load is covered');
  assert.ok(html.includes('module-graph-load'), 'index.html records module graph load stage');
  assert.match(html, /const bootPrewarmEarlyStartedAt = \(typeof window\.__mountIRBootPrewarmStartedAt === 'number'/);
  assert.ok(html.includes('const bootPrewarmStartedAt = bootPrewarmEarlyStartedAt;'));
  assert.ok(html.includes('moduleLoadStartSource: bootPrewarmModuleLoadStartSource'));
  assert.ok(html.includes("bootPrewarmStages['module-load'] = tAfterModuleFetch - bootPrewarmStartedAt"));
  assert.ok(html.includes("import.meta.url") || html.includes('resolveSameOriginUrl'));

  // mountir.mjs derives module-load from measured stages, never unconditionally.
  const src = fs.readFileSync(path.join(PROTOTYPE_DIR, 'mountir.mjs'), 'utf8');
  assert.equal(src.includes("const performed = ['module-load', 'engine-init'];"), false, 'performed must not unconditionally include module-load');
  assert.ok(src.includes("typeof bootPrewarmStages['module-load'] === 'number'"));
});
