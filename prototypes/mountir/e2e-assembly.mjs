// Pure Node / browser-safe end-to-end assembly verification for mountIR (no browser, no node:*).
// Wires the four M1 core pieces into ONE flow instead of separate pure-Node simulations:
//   1) own audit_layout_kernel.wasm via kernelMode 'own-rust' (mandatory check path)
//   2) FontShaper text provider (or injected/synthetic provider when no font bytes are supplied)
//   3) M95 src/render-plan/soa KernelSoaRenderBridge: kernel boxesSoA -> instance pool -> draw plan -> GPU upload
//   4) M98 src/fragment-pipeline: textOnly markup writes (L1 fixed-frame / L2 wrap) routed into the mountIR controller
// Evidence level is pure-Node WebAssembly assembly verification: this module never launches a browser and
// never claims browser windowValid or formal M1 milestone gates (see E2E_EVIDENCE_LEVEL).

import { createMountIRPageApi } from './mountir.mjs';
import { normalizeAir1Bundle, decodeAir1WithM27 } from './air1-loader-adapter.mjs';
import { createSyntheticAdvanceTable, createTextMeasurementProvider } from './font-metrics-provider.mjs';
import { glyphSlotIndex } from './text-atlas.mjs';
import { V_FLOATS, V_OFFSETS, V_STRIDE } from './batch/instance-layout.mjs';
import { createKernelSoaRenderBridge } from '../../src/render-plan/soa/index.mjs';
import { createFragmentPipeline, createDomAdapter } from '../../src/fragment-pipeline/index.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';

export const E2E_ASSEMBLY_SCHEMA = 'audit-mountir-e2e-assembly/1';

export const E2E_EVIDENCE_LEVEL = Object.freeze({
  mode: 'pure-node-webassembly',
  browserLaunched: false,
  browserWindowValid: false,
  formalM1MilestoneGate: false,
  label: 'pure-Node WebAssembly assembly check (own kernel + FontShaper/provider + M95 SoA render bridge + M98 fragment pipeline); NOT a browser windowValid or M1 milestone gate',
});

export const E2E_REMAINING_BROWSER_GAPS = Object.freeze([
  'Chrome windowValid=true cold mount peak frameMs <= 20ms with row.t / wallToSettled / syncMs',
  'Chrome windowValid=true fixed-width HUD L1 kernel_step/audit_step=0, measureText=0, un-instrumented per-slot JS <= 0.05ms',
  'Chrome DOM getBoundingClientRect box diff <= 0.5px (onlyReference=0 / onlyAdapted=0)',
  'vsChrome / irVsOld full-scene pixel gates with tierCounts proving L1/L2 routing',
  'GL four-tier draw-call gates and backdrop scroll drawMs <= 2.2/1.0ms',
]);

export const E2E_PALETTE = Object.freeze([
  Object.freeze([0.2, 0.4, 0.62, 1]),
  Object.freeze([0.82, 0.36, 0.28, 1]),
  Object.freeze([0.28, 0.68, 0.44, 1]),
  Object.freeze([0.64, 0.42, 0.78, 1]),
]);

const TOL_PX = 0.05;

function toBytes(value, label) {
  if (value === undefined || value === null) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError(`runMountIRE2EAssembly: ${label} must be a Uint8Array, ArrayBuffer or ArrayBufferView`);
}

function captureThrow(fn) {
  try {
    return { threw: false, value: fn() };
  } catch (error) {
    return { threw: true, message: error && error.message ? String(error.message) : String(error), name: error && error.name ? String(error.name) : 'Error' };
  }
}

async function captureReject(promiseFactory) {
  try {
    const value = await promiseFactory();
    return { threw: false, value };
  } catch (error) {
    return { threw: true, message: error && error.message ? String(error.message) : String(error), name: error && error.name ? String(error.name) : 'Error' };
  }
}

function snapshotKernelSoa(soa) {
  const count = soa.boxCount;
  const sliceF32 = (column) => {
    const out = new Float32Array(count);
    for (let i = 0; i < count; i += 1) out[i] = Number(column[i]);
    return out;
  };
  const sliceU32 = (column) => {
    const out = new Uint32Array(count);
    for (let i = 0; i < count; i += 1) out[i] = Number(column[i]) >>> 0;
    return out;
  };
  return {
    boxCount: count,
    nodeKeys: Array.from({ length: count }, (_, i) => soa.nodeKeys[i]),
    nodeIds: sliceU32(soa.nodeIds),
    x: sliceF32(soa.x),
    y: sliceF32(soa.y),
    w: sliceF32(soa.w),
    h: sliceF32(soa.h),
    contentX: sliceF32(soa.contentX),
    contentY: sliceF32(soa.contentY),
    contentW: sliceF32(soa.contentW),
    contentH: sliceF32(soa.contentH),
    baselineY: sliceF32(soa.baselineY),
    flags: sliceU32(soa.flags),
    lineCount: sliceU32(soa.lineCount),
  };
}

function kernelSoaRows(soa) {
  const rows = [];
  for (let i = 0; i < soa.boxCount; i += 1) {
    rows.push({
      nodeKey: String(soa.nodeKeys[i]),
      x: Number(soa.x[i]),
      y: Number(soa.y[i]),
      w: Number(soa.w[i]),
      h: Number(soa.h[i]),
      lineCount: Number(soa.lineCount ? soa.lineCount[i] : 0),
    });
  }
  return rows;
}

function expectedGlyphCodes(text, maxChars) {
  const out = [];
  const str = String(text);
  for (let i = 0, cursor = 0; i < maxChars; i += 1) {
    while (cursor < str.length && glyphSlotIndex(str.charCodeAt(cursor)) < 0) cursor += 1;
    if (cursor >= str.length) out.push(-1);
    else { out.push(glyphSlotIndex(str.charCodeAt(cursor))); cursor += 1; }
  }
  return out;
}

function poolGlyphCodes(drawPlan, compKey, nodeId) {
  const comp = drawPlan.handlesByKey.get(compKey);
  if (!comp) return [];
  const parts = (comp.nodeParts.get(nodeId) || []).filter((p) => p.kindLabel === 'glyph');
  return parts.map((p) => drawPlan.pool.slotF32[p.poolSlot * V_FLOATS + V_OFFSETS.AUX0 / 4]);
}

function byteView(data, srcOffset = 0, length) {
  if (typeof data === 'number') return new Uint8Array(data);
  if (data instanceof ArrayBuffer) {
    return length !== undefined ? new Uint8Array(data, srcOffset, length) : new Uint8Array(data, srcOffset);
  }
  if (ArrayBuffer.isView(data)) {
    if (srcOffset === 0 && length === undefined) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const bpe = data.BYTES_PER_ELEMENT || 1;
    const start = data.byteOffset + srcOffset * bpe;
    const byteLength = length !== undefined ? length * bpe : data.byteLength - srcOffset * bpe;
    return new Uint8Array(data.buffer, start, byteLength);
  }
  throw new TypeError('byteView: unsupported data source');
}

// Minimal deterministic in-memory WebGL2 mock for M65 gpu-uploader (createBuffer/bindBuffer/bufferData/bufferSubData).
export function createMemoryMockGL() {
  const ARRAY_BUFFER = 0x8892;
  const ELEMENT_ARRAY_BUFFER = 0x8893;
  const bound = new Map();
  let nextId = 1;
  const subDataEvents = [];
  return {
    ARRAY_BUFFER,
    ELEMENT_ARRAY_BUFFER,
    DYNAMIC_DRAW: 0x88E8,
    STATIC_DRAW: 0x88E4,
    TRIANGLE_STRIP: 0x0005,
    subDataEvents,
    createBuffer() { return { id: nextId++, gpuBytes: new Uint8Array(0) }; },
    bindBuffer(target, buffer) { bound.set(target, buffer); },
    bufferData(target, dataOrSize) {
      const buffer = bound.get(target);
      if (!buffer) throw new Error('mock gl.bufferData: no bound buffer');
      const bytes = typeof dataOrSize === 'number' ? new Uint8Array(dataOrSize) : byteView(dataOrSize);
      buffer.gpuBytes = new Uint8Array(bytes);
    },
    bufferSubData(target, dstByteOffset, data, srcOffset, length) {
      const buffer = bound.get(target);
      if (!buffer) throw new Error('mock gl.bufferSubData: no bound buffer');
      const view = byteView(data, srcOffset, length);
      if (dstByteOffset < 0 || dstByteOffset + view.byteLength > buffer.gpuBytes.byteLength) {
        throw new RangeError(`mock gl.bufferSubData [${dstByteOffset}, ${dstByteOffset + view.byteLength}) outside buffer ${buffer.gpuBytes.byteLength}`);
      }
      buffer.gpuBytes.set(view, dstByteOffset);
      subDataEvents.push({ target, byteOffset: dstByteOffset, byteLength: view.byteLength, buffer });
    },
  };
}

// Reads instance records consecutively from the GPU ARRAY_BUFFER backing store per draw submission
// (matching WebGL2 drawArraysInstanced with per-run vertexAttribPointer offset/stride) and maps
// rect [x0,y0,x1,y1] through a_mat_linear + a_mat_t into screen rect [x,y,w,h].
export function readDrawnRectanglesFromGpu(gpuBytes, drawSubmissions) {
  const out = [];
  for (const draw of drawSubmissions || []) {
    if (!draw || draw.kind === 'barrier') continue;
    const count = draw.count !== undefined ? draw.count : (draw.instanceCount || 0);
    const stride = draw.stride || draw.runStride || V_STRIDE;
    for (let i = 0; i < count; i += 1) {
      const baseByte = draw.byteOffset + i * stride;
      if (baseByte < 0 || baseByte + stride > gpuBytes.byteLength) {
        throw new RangeError(`draw read [${baseByte}, ${baseByte + stride}) outside GPU buffer ${gpuBytes.byteLength}`);
      }
      const view = new DataView(gpuBytes.buffer, gpuBytes.byteOffset + baseByte, stride);
      const f = (off) => view.getFloat32(off, true);
      const x0 = f(0);
      const y0 = f(4);
      const x1 = f(8);
      const y1 = f(12);
      const m0 = f(16);
      const m1 = f(20);
      const m2 = f(24);
      const m3 = f(28);
      const cx = f(32);
      const cy = f(36);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [px, py] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
        const qx = m0 * px + m2 * py + cx;
        const qy = m1 * px + m3 * py + cy;
        if (qx < minX) minX = qx;
        if (qy < minY) minY = qy;
        if (qx > maxX) maxX = qx;
        if (qy > maxY) maxY = qy;
      }
      out.push([minX, minY, maxX - minX, maxY - minY]);
    }
  }
  return out;
}

function createSoaRenderBridgeHarness({ capacitySlots = 64 } = {}) {
  const gl = createMemoryMockGL();
  const bridge = createKernelSoaRenderBridge({ gl, mode: 'pool', capacitySlots, slotSpan: 256, maxMergeGapBytes: 0, uploaderMergeGapBytes: 0 });
  let prevSlotByKey = new Map();

  function sync(soaSnapshot) {
    const rows = kernelSoaRows(soaSnapshot);
    const leafRows = rows.filter((row) => row.nodeKey.includes('::'));
    const mapping = {};
    for (let i = 0; i < leafRows.length; i += 1) {
      mapping[leafRows[i].nodeKey] = { colorRgba: E2E_PALETTE[i % E2E_PALETTE.length], primKind: 'fill', positioned: true };
    }
    const write = bridge.update(soaSnapshot, mapping);
    const frame = bridge.commitFrame();
    const gpu = bridge.syncGpu();
    const drawnRects = readDrawnRectanglesFromGpu(bridge.uploader.buffer.gpuBytes, gpu.drawSubmissions);

    const leafByKey = new Map(leafRows.map((row) => [row.nodeKey, row]));
    let planCompared = 0;
    let planRectMaxDiffPx = 0;
    for (const item of frame.drawItems || []) {
      const row = leafByKey.get(item.nodeKey);
      if (!row) continue;
      const rect = item.rect || [item.x, item.y, item.w, item.h];
      planRectMaxDiffPx = Math.max(
        planRectMaxDiffPx,
        Math.abs(rect[0] - row.x),
        Math.abs(rect[1] - row.y),
        Math.abs(rect[2] - row.w),
        Math.abs(rect[3] - row.h),
      );
      planCompared += 1;
    }

    const unmatched = leafRows.map((row) => ({ x: row.x, y: row.y, w: row.w, h: row.h, used: false }));
    let gpuMatchedCount = 0;
    let gpuRectMaxDiffPx = 0;
    for (const drawn of drawnRects) {
      let best = null;
      let bestDiff = Infinity;
      for (const candidate of unmatched) {
        if (candidate.used) continue;
        const diff = Math.max(
          Math.abs(drawn[0] - candidate.x),
          Math.abs(drawn[1] - candidate.y),
          Math.abs(drawn[2] - candidate.w),
          Math.abs(drawn[3] - candidate.h),
        );
        if (diff < bestDiff) { bestDiff = diff; best = candidate; }
      }
      if (best && bestDiff <= 0.001) {
        best.used = true;
        gpuMatchedCount += 1;
        gpuRectMaxDiffPx = Math.max(gpuRectMaxDiffPx, bestDiff);
      }
    }

    const curSlotByKey = new Map();
    let stableSlots = true;
    let stableSlotsChecked = 0;
    for (const row of leafRows) {
      const slot = bridge.getPoolSlotForKey(row.nodeKey);
      curSlotByKey.set(row.nodeKey, slot);
      if (prevSlotByKey.has(row.nodeKey)) {
        stableSlotsChecked += 1;
        if (prevSlotByKey.get(row.nodeKey) !== slot) stableSlots = false;
      }
    }
    prevSlotByKey = curSlotByKey;

    const ok = write.mappedCount === leafRows.length
      && write.overflowCount === 0
      && write.writtenBoxes === leafRows.length
      && (frame.drawItems || []).length === leafRows.length
      && planCompared === leafRows.length
      && planRectMaxDiffPx <= 0.001
      && drawnRects.length === leafRows.length
      && gpuMatchedCount === leafRows.length
      && gpuRectMaxDiffPx <= 0.001
      && stableSlots;

    return {
      ok,
      rowCount: rows.length,
      leafCount: leafRows.length,
      mappedCount: write.mappedCount,
      writtenBoxes: write.writtenBoxes,
      overflowCount: write.overflowCount,
      changedBoxes: write.changedBoxes,
      dirtyBytes: write.dirtyBytes,
      drawCalls: frame.drawCalls,
      planItemCount: (frame.drawItems || []).length,
      planCompared,
      planRectMaxDiffPx,
      gpuDrawSubmissions: gpu.drawSubmissions.length,
      gpuDrawnCount: drawnRects.length,
      gpuMatchedCount,
      gpuRectMaxDiffPx,
      gpuUploadBytes: gpu.uploadBytes,
      stableSlots,
      stableSlotsChecked,
      slotSpan: frame.slotSpan,
    };
  }

  return { bridge, gl, sync };
}

// Builds the AIR1-backed page + instances used by the assembly run.
function buildAir1PageInputs(options, kernelBytes, textProvider) {
  const air1Bytes = toBytes(options.air1Bytes, 'air1Bytes');
  if (!air1Bytes) throw new TypeError('runMountIRE2EAssembly: air1Bytes is required (template loading AIR1 is part of the mandatory check path)');
  const decoded = decodeAir1WithM27(air1Bytes);
  if (!decoded.descriptors || decoded.descriptors.length === 0) throw new Error('runMountIRE2EAssembly: AIR1 package contains zero templates');
  const templateCount = decoded.descriptors.length;
  let templateIndices = Array.isArray(options.air1TemplateIndices) && options.air1TemplateIndices.length > 0
    ? options.air1TemplateIndices.slice()
    : (templateCount > 1 ? [0, 1] : [0]);
  for (const idx of templateIndices) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= templateCount) {
      throw new RangeError(`runMountIRE2EAssembly: air1TemplateIndices entry ${String(idx)} out of range 0..${templateCount - 1}`);
    }
  }
  const bundle = normalizeAir1Bundle(air1Bytes, { templateIndices });
  const templateNames = bundle.order.slice();
  const xPositions = [10, 290, 560];
  const instances = templateNames.map((name, i) => ({
    template: name,
    key: `air-${i}`,
    x: xPositions[i % xPositions.length],
    y: 20,
  }));
  return { air1Bytes, decoded, bundle, templateIndices, templateNames, instances };
}

export async function runMountIRE2EAssembly(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('runMountIRE2EAssembly: options must be an object');
  }
  if (options.kernelMode !== undefined && options.kernelMode !== 'own-rust') {
    throw new Error(`runMountIRE2EAssembly: kernelMode must be 'own-rust' (own kernel is the mandatory check path), got '${String(options.kernelMode)}'`);
  }
  const kernelBytes = toBytes(options.ownKernelWasmBytes !== undefined ? options.ownKernelWasmBytes : options.kernelWasmBytes, 'ownKernelWasmBytes');
  if (!kernelBytes || kernelBytes.byteLength === 0) {
    throw new TypeError('runMountIRE2EAssembly: ownKernelWasmBytes is required (audit_layout_kernel.wasm must be supplied)');
  }
  const baselineBytes = toBytes(options.baselineWasmBytes, 'baselineWasmBytes');

  let textProvider = options.textProvider || null;
  let textProviderSource = 'injected';
  if (!textProvider) {
    const fontBytes = toBytes(options.fontBytes, 'fontBytes');
    const fontShaperWasmBytes = toBytes(options.fontShaperWasmBytes, 'fontShaperWasmBytes');
    if ((fontBytes && !fontShaperWasmBytes) || (!fontBytes && fontShaperWasmBytes)) {
      throw new TypeError('runMountIRE2EAssembly: fontBytes and fontShaperWasmBytes must be supplied together (refusing silent synthetic fallback for a partial FontShaper request)');
    }
    if (fontBytes && fontShaperWasmBytes) {
      textProvider = await createTextMeasurementProvider({ fontBytes, fontShaperWasmBytes, fontSizePx: options.fontSizePx || 24 });
      textProviderSource = 'font-shaper-rs';
    } else {
      textProvider = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, spaceAdvance: 6 });
      textProviderSource = 'synthetic-advance-table';
    }
  }
  if (typeof textProvider.measureForSlot !== 'function' || typeof textProvider.textBundle !== 'function') {
    throw new TypeError('runMountIRE2EAssembly: textProvider must implement measureForSlot() and textBundle()');
  }
  const fontProviderKind = textProvider.kind || 'injected';

  const inputs = buildAir1PageInputs(options, kernelBytes, textProvider);
  const { air1Bytes, bundle, templateIndices, templateNames, instances } = inputs;

  const report = {
    schema: E2E_ASSEMBLY_SCHEMA,
    mode: E2E_EVIDENCE_LEVEL.mode,
    kernelMode: 'own-rust',
    browserLaunched: false,
    evidence: E2E_EVIDENCE_LEVEL,
    remainingBrowserGates: E2E_REMAINING_BROWSER_GAPS.slice(),
    inputs: {
      ownKernelWasmBytes: kernelBytes.byteLength,
      fontProviderKind,
      fontProviderSource: textProviderSource,
      baselinePresent: Boolean(baselineBytes),
      air1ByteLength: air1Bytes.byteLength,
      air1TemplateCount: templateNames.length,
      air1TemplateNames: templateNames,
    },
    fontShaper: {},
    air1TemplateLoad: {},
    kernelSoaBridge: {},
    fragmentPipeline: {},
    slotPatchAndStructure: {},
    disposeSessionFallback: {},
    invalidInputs: {},
    baseline: {},
    pass: false,
  };

  if (fontProviderKind === 'font-shaper-rs') {
    const shaped = textProvider.shapeText('2:00', { fontSize: 18 });
    report.fontShaper = {
      active: true,
      providerKind: fontProviderKind,
      probeText: '2:00',
      probeAdvanceCount: shaped.advances.length,
      probeWidth: shaped.width,
      ok: Array.isArray(shaped.advances) && shaped.advances.length === 4 && Number.isFinite(shaped.width) && shaped.width > 0,
    };
  } else {
    report.fontShaper = {
      active: false,
      providerKind: fontProviderKind,
      note: 'synthetic or injected text provider in use (FontShaper wasm/font bytes not supplied on this host); self-contained checks still run',
      ok: true,
    };
  }

  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: kernelBytes,
    textProvider,
    baselineWasmBytes: baselineBytes || undefined,
    width: options.viewportWidth || 800,
    height: options.viewportHeight || 900,
  });
  await page.ready;
  const mountRes = page.mountIR(air1Bytes, instances, { air1Options: { templateIndices } });
  const ctrl = page.ownKernelController;
  const bridge = ctrl.bridge;
  const session = bridge.session;
  const sessionExports = session.exports;
  const sessionCount = typeof sessionExports.audit_session_count === 'function'
    ? () => sessionExports.audit_session_count() >>> 0
    : null;

  const baselineComparisons = [];
  const compareBaseline = async (label) => {
    if (!baselineBytes) {
      baselineComparisons.push({ label, skipped: true, reason: 'external baseline LK2 layout_kernel.wasm not provided (optional oracle)' });
      return null;
    }
    const lk = await bridge.compareOwnFullWithLk2(ctrl.lastKernelResult);
    const entry = {
      label,
      skipped: false,
      ok: lk.ok,
      maxAbsDiffPx: lk.maxAbsDiffPx,
      contentMaxAbsDiffPx: lk.contentMaxAbsDiffPx,
      lk2OwnedKeysAfterRelease: lk.lk2OwnedKeysAfterRelease,
    };
    baselineComparisons.push(entry);
    return entry;
  };

  // ---- Stage 1: AIR1 template load through own-rust kernel ----
  {
    const ownEvidence = mountRes.info.kernelPathEvidence.ownKernel;
    const boxReport = page.computeKernelBoxReport();
    const sessionCountAfterMount = sessionCount ? sessionCount() : null;
    const sessionCountAfterCleanFull = sessionCount ? sessionCount() : null;
    const tplSummary = templateNames.map((name) => ({
      name,
      nodeCount: bundle.templates[name].nodes.length,
      slotCount: bundle.templates[name].slots.length,
    }));
    report.air1TemplateLoad = {
      ok: mountRes.ok === true
        && page.kernelMode === 'own-rust'
        && String(page.state.pageOriginNote).includes('own audit_layout_kernel.wasm')
        && mountRes.info.resolvedFromAir1 === true
        && Boolean(ownEvidence)
        && ownEvidence.kernelStatus === 0
        && ownEvidence.kernelBoxCount > 0
        && ownEvidence.kernelCounters.mountTreeCalls >= 1
        && ownEvidence.kernelCounters.auditStepFullCalls >= 1
        && boxReport.ok === true
        && boxReport.kernelVsCleanFull.maxAbsDiffPx <= TOL_PX
        && boxReport.drawPlanVsKernel.maxAbsDiffPx <= TOL_PX
        && (sessionCount === null || sessionCountAfterMount === 1)
        && (sessionCount === null || sessionCountAfterCleanFull === 1),
      templateCount: templateNames.length,
      templates: tplSummary,
      instanceKeys: instances.map((item) => item.key),
      air1Meta: {
        byteLength: bundle.air1Meta.byteLength,
        templateCountTotal: bundle.air1Meta.templateCountTotal,
        totalSlotsAcrossPackage: bundle.air1Meta.totalSlotsAcrossPackage,
        loader: bundle.air1Meta.loader,
      },
      kernelMode: page.kernelMode,
      resolvedFromAir1: mountRes.info.resolvedFromAir1 === true,
      kernelBoxCount: ownEvidence ? ownEvidence.kernelBoxCount : 0,
      kernelStatus: ownEvidence ? ownEvidence.kernelStatus : null,
      mountTreeCalls: ownEvidence ? ownEvidence.kernelCounters.mountTreeCalls : 0,
      auditStepFullCalls: ownEvidence ? ownEvidence.kernelCounters.auditStepFullCalls : 0,
      kernelVsCleanFullMaxErrPx: boxReport.kernelVsCleanFull.maxAbsDiffPx,
      drawPlanVsKernelMaxErrPx: boxReport.drawPlanVsKernel.maxAbsDiffPx,
      sessionCountAfterMount,
      sessionCountAfterCleanFull,
    };
  }
  await compareBaseline('air1-initial-mount');

  // ---- Stage 2: kernel boxesSoA -> M95 SoA render bridge ----
  const soaHarness = createSoaRenderBridgeHarness({ capacitySlots: 64 });
  let soaSnapshotInitial = snapshotKernelSoa(ctrl.lastKernelResult.boxesSoA);
  const soaInitial = soaHarness.sync(soaSnapshotInitial);
  report.kernelSoaBridge = {
    initial: soaInitial,
    afterL1: null,
    afterL2: null,
    afterProgress: null,
    afterStructuralAdd: null,
    afterStructuralRemove: null,
  };

  // ---- Stage 3: M98 fragment pipeline wired into the mountIR own-rust controller ----
  const primaryTemplateName = templateNames[0];
  const primaryTemplate = bundle.templates[primaryTemplateName];
  const primaryCompKey = 'air-0';
  const primaryComp = page.drawPlan.handlesByKey.get(primaryCompKey);
  const l1Slot = primaryTemplate.slots.find((s) => s.type === 'text');
  if (!l1Slot) throw new Error('runMountIRE2EAssembly: AIR1 template 0 exposes no text slot to exercise slot patching');
  const l1NodeKey = `${primaryCompKey}::${l1Slot.nodeId}`;
  const l1NodeCompiled = primaryTemplate.nodes.find((n) => n.id === l1Slot.nodeId);
  const l1InitialText = String(l1Slot.initialValue !== undefined ? l1Slot.initialValue : (l1NodeCompiled && l1NodeCompiled.text) || '0');
  const l1Text = options.l1Text !== undefined ? String(options.l1Text) : (l1InitialText === '12' ? '34' : '12');
  const l2Text = options.l2Text !== undefined ? String(options.l2Text) : 'wrap these words now please keep wrapping';
  const maxChars = (l1NodeCompiled && l1NodeCompiled.maxChars) || l1Slot.maxChars || 4;
  const fixedWidthPx = (() => {
    const modelNode = ctrl._nodeEntryInTree(l1NodeKey);
    const fromStyle = modelNode && modelNode.style && typeof modelNode.style.width === 'string' ? Number.parseFloat(modelNode.style.width) : NaN;
    if (Number.isFinite(fromStyle) && fromStyle > 0) return fromStyle;
    const fromSlot = Number(l1Slot.fixedWidth);
    if (Number.isFinite(fromSlot) && fromSlot > 0) return fromSlot;
    return l1NodeCompiled && l1NodeCompiled.box ? l1NodeCompiled.box[2] : 260;
  })();
  const l2WidthPx = Math.max(60, Math.min(160, Math.round(fixedWidthPx / 2)));
  const providerAdmission = textProvider.measureForSlot(l1Text, {
    fontSize: 18,
    lineHeight: 30,
    fixedWidth: fixedWidthPx,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  });

  {
    const dom = createDomAdapter();
    const root = dom.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: dom, runtime: page.runtime });
    const executorCalls = [];
    pipe.registerFragmentHost('air-l1', {
      rootNode: root,
      htmlInitial: l1InitialText,
      runtime: page.runtime,
      slots: {
        [l1Slot.name]: {
          slotName: l1Slot.name,
          handle: primaryComp.handle,
          runtime: page.runtime,
          isFixedFrame: true,
          fixedFrameWidth: fixedWidthPx,
          updateTextSlot: (rt, handle, slotName, text) => {
            const result = ctrl.updateSlot(handle, slotName, text);
            executorCalls.push({ slotName, text, tier: result.tier, kernelCalled: result.kernelCalled });
            return result;
          },
        },
      },
    });
    const countersBefore = ctrl.getKernelCounters();
    const decision = pipe.writeHtml('air-l1', l1Text);
    const delta = ctrl.kernelCounterDelta(countersBefore);
    const hostStats = pipe.getHostStats('air-l1');
    const modelNodeAfter = ctrl._nodeEntryInTree(l1NodeKey);
    const expectedCodes = expectedGlyphCodes(l1Text, maxChars);
    const actualCodes = poolGlyphCodes(page.drawPlan, primaryCompKey, l1Slot.nodeId);
    const boxReport = page.computeKernelBoxReport();
    const soaSnapshotAfterL1 = snapshotKernelSoa(ctrl.lastKernelResult.boxesSoA);
    const soaAfterL1 = soaHarness.sync(soaSnapshotAfterL1);
    report.kernelSoaBridge.afterL1 = soaAfterL1;
    const modelTextBeforeFlush = modelNodeAfter && modelNodeAfter.text !== undefined ? String(modelNodeAfter.text) : '';
    report.fragmentPipeline.l1 = {
      route: decision.route,
      tier: decision.tier,
      executorCalls: executorCalls.length,
      executorTier: executorCalls[0] ? executorCalls[0].tier : null,
      kernelUpdateDeltaDelta: delta.updateDeltaCalls,
      kernelAuditStepDelta: delta.auditStepCalls,
      kernelMountTreeDelta: delta.mountTreeCalls,
      compTextMatches: primaryComp.textValues.get(l1Slot.name) === l1Text,
      drawPlanGlyphCodesMatch: actualCodes.length === expectedCodes.length && actualCodes.every((v, i) => v === expectedCodes[i]),
      glyphCodes: actualCodes,
      expectedGlyphCodes: expectedCodes,
      domText: dom.getText(root),
      pipelineStats: {
        textOnlyL1Count: hostStats.textOnlyL1Count,
        l2DeltaTriggers: hostStats.l2DeltaTriggers,
        innerHtmlFullWrites: hostStats.innerHtmlFullWrites,
        kernelStepCalls: hostStats.kernelStepCalls,
      },
      providerAdmissionTier: providerAdmission.tier,
      modelTextBeforeFlush,
      pendingL1TextForKernel: modelTextBeforeFlush === l1InitialText,
      m95DirtyBytesAfterL1: soaAfterL1.dirtyBytes,
      m95ChangedBoxesAfterL1: soaAfterL1.changedBoxes,
      kernelVsCleanFullMaxErrPx: boxReport.kernelVsCleanFull.maxAbsDiffPx,
      drawPlanVsKernelMaxErrPx: boxReport.drawPlanVsKernel.maxAbsDiffPx,
      ok: decision.route === 'textOnly-l1'
        && decision.tier === 1
        && executorCalls.length === 1
        && executorCalls[0].tier === 1
        && delta.updateDeltaCalls === 0
        && delta.auditStepCalls === 0
        && delta.mountTreeCalls === 0
        && primaryComp.textValues.get(l1Slot.name) === l1Text
        && actualCodes.length === expectedCodes.length
        && actualCodes.every((v, i) => v === expectedCodes[i])
        && dom.getText(root) === l1Text
        && hostStats.textOnlyL1Count === 1
        && hostStats.l2DeltaTriggers === 0
        && hostStats.innerHtmlFullWrites === 0
        && providerAdmission.tier === 1
        && modelTextBeforeFlush === l1InitialText
        && soaAfterL1.ok === true
        && soaAfterL1.dirtyBytes === 0
        && soaAfterL1.changedBoxes === 0
        && boxReport.ok === true,
    };
  }

  // Style patch switches the L1 text node to a wrapping box; pending L1 text must flush into the kernel model.
  const wrapStylePatch = page.applyLayoutPatch({
    nodes: [{ key: l1NodeKey, style: { width: `${l2WidthPx}px`, height: 'auto', whiteSpace: 'normal', overflow: 'visible' } }],
  });
  const modelNodeAfterStylePatch = ctrl._nodeEntryInTree(l1NodeKey);
  const modelTextAfterStylePatch = modelNodeAfterStylePatch && modelNodeAfterStylePatch.text !== undefined ? String(modelNodeAfterStylePatch.text) : '';
  const boxBeforeL2 = ctrl.lastKernelResult.rects.get(l1NodeKey);

  {
    const dom = createDomAdapter();
    const root = dom.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: dom, runtime: page.runtime });
    const l2Callbacks = [];
    const l2ResultHolder = { result: null };
    pipe.registerFragmentHost('air-l2', {
      rootNode: root,
      htmlInitial: l1Text,
      runtime: page.runtime,
      slots: {
        [l1Slot.name]: {
          slotName: l1Slot.name,
          handle: primaryComp.handle,
          runtime: page.runtime,
          isFixedFrame: false,
        },
      },
      onL2TextUpdate: (hostId, slotInfo, newText) => {
        const result = ctrl.updateSlot(primaryComp.handle, slotInfo.slotName, newText);
        l2ResultHolder.result = result;
        l2Callbacks.push({
          hostId,
          slotName: slotInfo.slotName,
          newText,
          tier: result.tier,
          kernelResultKind: result.kernelResultKind || null,
          kernelUpdateDeltaDelta: result.kernelUpdateDeltaDelta || 0,
          kernelAuditStepDelta: result.kernelAuditStepDelta || 0,
        });
      },
    });
    const countersBefore = ctrl.getKernelCounters();
    const decision = pipe.writeHtml('air-l2', l2Text);
    const delta = ctrl.kernelCounterDelta(countersBefore);
    const hostStats = pipe.getHostStats('air-l2');
    const modelNodeAfter = ctrl._nodeEntryInTree(l1NodeKey);
    const modelTextAfter = modelNodeAfter && modelNodeAfter.text !== undefined ? String(modelNodeAfter.text) : '';
    const boxAfterL2 = ctrl.lastKernelResult.rects.get(l1NodeKey);
    const boxReport = page.computeKernelBoxReport();
    const soaAfterL2 = soaHarness.sync(snapshotKernelSoa(ctrl.lastKernelResult.boxesSoA));
    report.kernelSoaBridge.afterL2 = soaAfterL2;
    const baselineL2 = await compareBaseline('after-m98-l2-wrap');
    report.fragmentPipeline.l2 = {
      stylePatchKernelKind: wrapStylePatch.kernelKind,
      stylePatchKernelUpdateDeltaDelta: wrapStylePatch.kernelUpdateDeltaDelta,
      modelTextAfterStylePatch,
      pendingL1FlushedIntoModel: modelTextAfterStylePatch === l1Text,
      route: decision.route,
      tier: decision.tier,
      l2CallbackCount: l2Callbacks.length,
      l2Callback: l2Callbacks[0] || null,
      kernelUpdateDeltaDelta: delta.updateDeltaCalls,
      kernelAuditStepDelta: delta.auditStepCalls,
      kernelResultKind: l2ResultHolder.result ? l2ResultHolder.result.kernelResultKind : null,
      boxBeforeL2: boxBeforeL2 ? boxBeforeL2.rect.slice() : null,
      boxAfterL2: boxAfterL2 ? boxAfterL2.rect.slice() : null,
      boxHeightBeforePx: boxBeforeL2 ? boxBeforeL2.h : null,
      boxHeightAfterPx: boxAfterL2 ? boxAfterL2.h : null,
      boxHeightGrew: Boolean(boxBeforeL2 && boxAfterL2 && boxAfterL2.h > boxBeforeL2.h),
      lineCountAfterL2: boxAfterL2 ? boxAfterL2.lineCount : null,
      compTextMatches: primaryComp.textValues.get(l1Slot.name) === l2Text,
      modelTextMatches: modelTextAfter === l2Text,
      domText: dom.getText(root),
      pipelineStats: {
        textOnlyL2Count: hostStats.textOnlyL2Count,
        l2DeltaTriggers: hostStats.l2DeltaTriggers,
        planReconcileCalls: hostStats.planReconcileCalls,
        innerHtmlFullWrites: hostStats.innerHtmlFullWrites,
      },
      m95ChangedBoxesAfterL2: soaAfterL2.changedBoxes,
      m95DirtyBytesAfterL2: soaAfterL2.dirtyBytes,
      m95GpuUploadBytesAfterL2: soaAfterL2.gpuUploadBytes,
      kernelVsCleanFullMaxErrPx: boxReport.kernelVsCleanFull.maxAbsDiffPx,
      drawPlanVsKernelMaxErrPx: boxReport.drawPlanVsKernel.maxAbsDiffPx,
      baselineOk: baselineL2 ? baselineL2.ok : null,
      ok: wrapStylePatch.ok === true
        && wrapStylePatch.kernelKind === 'delta'
        && modelTextAfterStylePatch === l1Text
        && decision.route === 'textOnly-l2'
        && decision.tier === 2
        && l2Callbacks.length === 1
        && l2Callbacks[0].tier === 2
        && l2Callbacks[0].kernelResultKind === 'delta'
        && delta.updateDeltaCalls === 1
        && delta.auditStepCalls === 1
        && Boolean(boxBeforeL2 && boxAfterL2 && boxAfterL2.h > boxBeforeL2.h)
        && primaryComp.textValues.get(l1Slot.name) === l2Text
        && modelTextAfter === l2Text
        && dom.getText(root) === l2Text
        && hostStats.textOnlyL2Count === 1
        && hostStats.innerHtmlFullWrites === 0
        && soaAfterL2.ok === true
        && soaAfterL2.changedBoxes > 0
        && soaAfterL2.dirtyBytes > 0
        && soaAfterL2.gpuUploadBytes > 0
        && boxReport.ok === true
        && (!baselineL2 || (baselineL2.ok && baselineL2.maxAbsDiffPx <= TOL_PX)),
    };
  }
  report.fragmentPipeline.ok = Boolean(report.fragmentPipeline.l1 && report.fragmentPipeline.l1.ok && report.fragmentPipeline.l2 && report.fragmentPipeline.l2.ok);

  // ---- Stage 4: progress slot, translate, structural add/remove through own kernel + M95 ----
  {
    const progressRef = (() => {
      for (let i = 0; i < templateNames.length; i += 1) {
        const tpl = bundle.templates[templateNames[i]];
        const slot = tpl.slots.find((s) => s.type === 'progress');
        if (slot) return { compKey: `air-${i}`, slot, node: tpl.nodes.find((n) => n.id === slot.nodeId) };
      }
      return null;
    })();
    let progress = { applicable: false, ok: true };
    if (progressRef) {
      const compKey = progressRef.compKey;
      const comp = page.drawPlan.handlesByKey.get(compKey);
      const nodeKey = `${compKey}::${progressRef.slot.nodeId}`;
      const beforeRect = ctrl.lastKernelResult.rects.get(nodeKey).rect.slice();
      const templateBox = progressRef.node && progressRef.node.box ? progressRef.node.box : beforeRect;
      const patchedWidth = Math.round(templateBox[2] + 44);
      const patchedLeft = Math.round(templateBox[0] + 26);
      const expectedKernelX = beforeRect[0] - templateBox[0] + patchedLeft;
      const stylePatch = page.applyLayoutPatch({ nodes: [{ key: nodeKey, style: { width: `${patchedWidth}px`, left: `${patchedLeft}px` } }] });
      const reportAfterPatch = page.computeKernelBoxReport();
      const progressValue = 0.85;
      const updateRes = page.updateSlot(compKey, progressRef.slot.name, progressValue);
      const reportAfterUpdate = page.computeKernelBoxReport();
      const kernelRect = ctrl.lastKernelResult.rects.get(nodeKey);
      const parts = comp.nodeParts.get(progressRef.slot.nodeId) || [];
      const fillPart = parts.find((p) => p.kindLabel === 'fill');
      const logicalBoxes = page.drawPlan.getLogicalBoxes(compKey);
      const logicalFill = fillPart ? logicalBoxes.find((b) => b.poolSlot === fillPart.poolSlot) : null;
      const expectedWidth = kernelRect.w * Math.fround(progressValue);
      const fillRectMaxErr = logicalFill
        ? Math.max(
          Math.abs(logicalFill.rect[0] - kernelRect.x),
          Math.abs(logicalFill.rect[1] - kernelRect.y),
          Math.abs((logicalFill.rect[2] - logicalFill.rect[0]) - expectedWidth),
          Math.abs((logicalFill.rect[3] - logicalFill.rect[1]) - kernelRect.h),
        )
        : Infinity;
      const soaAfterProgress = soaHarness.sync(snapshotKernelSoa(ctrl.lastKernelResult.boxesSoA));
      report.kernelSoaBridge.afterProgress = soaAfterProgress;
      const baselineProgress = await compareBaseline('after-progress-style-patch-and-slot-update');
      progress = {
        applicable: true,
        compKey,
        slotName: progressRef.slot.name,
        nodeKey,
        stylePatchKernelKind: stylePatch.kernelKind,
        boxBeforePatch: beforeRect,
        expectedKernelXAfterPatch: expectedKernelX,
        patchedWidth,
        patchedLeft,
        reportOkAfterStylePatch: reportAfterPatch.ok === true,
        reportOkAfterProgressUpdate: reportAfterUpdate.ok === true,
        updateTier: updateRes.tier,
        updateKernelCalled: updateRes.kernelCalled === true,
        progressValueStored: comp.progressValues.get(progressRef.slot.name),
        kernelRectAfter: [kernelRect.x, kernelRect.y, kernelRect.w, kernelRect.h],
        logicalFillRect: logicalFill ? logicalFill.rect.slice() : null,
        expectedFillWidthPx: expectedWidth,
        fillRectMaxErrPx: fillRectMaxErr,
        kernelVsCleanFullMaxErrPx: reportAfterUpdate.kernelVsCleanFull.maxAbsDiffPx,
        drawPlanVsKernelMaxErrPx: reportAfterUpdate.drawPlanVsKernel.maxAbsDiffPx,
        m95OkAfterProgress: soaAfterProgress.ok,
        m95ChangedBoxesAfterProgress: soaAfterProgress.changedBoxes,
        baselineOk: baselineProgress ? baselineProgress.ok : null,
        ok: stylePatch.ok === true
          && stylePatch.kernelKind === 'delta'
          && reportAfterPatch.ok === true
          && reportAfterUpdate.ok === true
          && updateRes.tier === 1
          && updateRes.kernelCalled === false
          && Math.abs(kernelRect.w - patchedWidth) <= TOL_PX
          && Math.abs(kernelRect.x - expectedKernelX) <= TOL_PX
          && fillRectMaxErr <= TOL_PX
          && soaAfterProgress.ok === true
          && soaAfterProgress.changedBoxes > 0
          && (!baselineProgress || (baselineProgress.ok && baselineProgress.maxAbsDiffPx <= TOL_PX)),
      };
    }
    report.slotPatchAndStructure.progress = progress;

    // translateComponent must keep drawPlanVsKernel consistent and survive a following kernel repack.
    const translateCompKey = templateNames.length > 1 ? 'air-1' : 'air-0';
    const translateComp = page.drawPlan.handlesByKey.get(translateCompKey);
    const translateNode = translateComp.compiled.nodes.find((n) => n.kind !== 'text' && n.kind !== 'progress') || translateComp.compiled.nodes[0];
    const translateNodeKey = `${translateCompKey}::${translateNode.id}`;
    const beforeTranslatePart = (() => {
      const parts = translateComp.nodeParts.get(translateNode.id) || [];
      const part = parts.find((p) => p.kindLabel !== 'glyph') || parts[0];
      return part ? { slot: part.poolSlot, rect: page.drawPlan.getLogicalBoxes(translateCompKey).find((b) => b.poolSlot === part.poolSlot).rect.slice() } : null;
    })();
    const translateRes = ctrl.translateComponent(translateCompKey, 0, -24);
    const placementOffsetYAfterTranslate = translateComp.placement.offsetY;
    const reportAfterTranslate = page.computeKernelBoxReport();
    const afterTranslatePart = beforeTranslatePart
      ? page.drawPlan.getLogicalBoxes(translateCompKey).find((b) => b.poolSlot === beforeTranslatePart.slot).rect.slice()
      : null;
    const logicalShiftPx = beforeTranslatePart && afterTranslatePart ? afterTranslatePart[1] - beforeTranslatePart.rect[1] : null;
    const unrelatedPatchLeft = Math.round(translateNode.box[0] + 6);
    const postTranslatePatch = page.applyLayoutPatch({ nodes: [{ key: translateNodeKey, style: { left: `${unrelatedPatchLeft}px` } }] });
    const placementOffsetYAfterPatch = translateComp.placement.offsetY;
    const reportAfterTranslatePatch = page.computeKernelBoxReport();
    const kernelAfterTranslatePatch = ctrl.lastKernelResult.rects.get(translateNodeKey);
    const partAfterTranslatePatch = beforeTranslatePart
      ? page.drawPlan.getLogicalBoxes(translateCompKey).find((b) => b.poolSlot === beforeTranslatePart.slot).rect.slice()
      : null;
    const expectedShiftedRect = kernelAfterTranslatePatch
      ? [kernelAfterTranslatePatch.x, kernelAfterTranslatePatch.y - 24, kernelAfterTranslatePatch.x + kernelAfterTranslatePatch.w, kernelAfterTranslatePatch.y + kernelAfterTranslatePatch.h - 24]
      : null;
    const translateRectMaxErr = partAfterTranslatePatch && expectedShiftedRect
      ? Math.max(...expectedShiftedRect.map((v, i) => Math.abs(v - partAfterTranslatePatch[i])))
      : Infinity;
    const translateBackRes = ctrl.translateComponent(translateCompKey, 0, 0);
    const placementOffsetYAfterBack = translateComp.placement.offsetY;
    const reportAfterTranslateBack = page.computeKernelBoxReport();
    const baselineTranslate = await compareBaseline('after-translate-and-unrelated-patch');
    report.slotPatchAndStructure.translate = {
      compKey: translateCompKey,
      offsetY: -24,
      translateTier: translateRes.tier,
      reportOkAfterTranslate: reportAfterTranslate.ok === true,
      placementOffsetYAfterTranslate,
      logicalShiftPx,
      reportOkAfterTranslateAndPatch: reportAfterTranslatePatch.ok === true,
      placementOffsetYAfterPatch,
      rectMaxErrAfterTranslateAndPatchPx: translateRectMaxErr,
      translateBackTier: translateBackRes.tier,
      reportOkAfterTranslateBack: reportAfterTranslateBack.ok === true,
      placementOffsetYAfterBack,
      baselineOk: baselineTranslate ? baselineTranslate.ok : null,
      ok: translateRes.tier === 1
        && translateBackRes.tier === 1
        && reportAfterTranslate.ok === true
        && reportAfterTranslatePatch.ok === true
        && reportAfterTranslateBack.ok === true
        && Math.abs(placementOffsetYAfterTranslate - (-24)) <= 1e-6
        && Math.abs(placementOffsetYAfterPatch - (-24)) <= 1e-6
        && Math.abs(placementOffsetYAfterBack) <= 1e-6
        && Boolean(beforeTranslatePart) && Boolean(afterTranslatePart)
        && logicalShiftPx !== null && Math.abs(logicalShiftPx - (-24)) <= TOL_PX
        && postTranslatePatch.ok === true
        && translateRectMaxErr <= TOL_PX
        && (!baselineTranslate || (baselineTranslate.ok && baselineTranslate.maxAbsDiffPx <= TOL_PX)),
    };

    // Structural add/remove of an AIR1 template through the own kernel + M95 pool.
    const addTemplateName = templateNames.length > 1 ? templateNames[templateNames.length - 1] : templateNames[0];
    const countKeys = (mar) => Array.from(mar.rects.keys()).length;
    const leafCount = (mar) => Array.from(mar.rects.keys()).filter((k) => String(k).includes('::')).length;
    const rectCountBeforeAdd = countKeys(ctrl.lastKernelResult);
    const leafCountBeforeAdd = leafCount(ctrl.lastKernelResult);
    const addRes = page.applyLayoutPatch({
      addComponents: [{ template: addTemplateName, key: 'air-added', x: 20, y: 380 }],
    });
    const reportAfterAdd = page.computeKernelBoxReport();
    const rectCountAfterAdd = countKeys(ctrl.lastKernelResult);
    const leafCountAfterAdd = leafCount(ctrl.lastKernelResult);
    const soaAfterAdd = soaHarness.sync(snapshotKernelSoa(ctrl.lastKernelResult.boxesSoA));
    report.kernelSoaBridge.afterStructuralAdd = soaAfterAdd;
    const baselineAdd = await compareBaseline('after-structural-add');
    const removeRes = page.applyLayoutPatch({ removeComponents: ['air-added'] });
    const reportAfterRemove = page.computeKernelBoxReport();
    const soaAfterRemove = soaHarness.sync(snapshotKernelSoa(ctrl.lastKernelResult.boxesSoA));
    report.kernelSoaBridge.afterStructuralRemove = soaAfterRemove;
    const baselineRemove = await compareBaseline('after-structural-remove');
    const addTemplate = bundle.templates[addTemplateName];
    const addedNodeCount = addTemplate.nodes.length;
    report.slotPatchAndStructure.addRemove = {
      addTemplateName,
      addedNodeCount,
      addKernelKind: addRes.kernelKind,
      addKernelUpdateDeltaDelta: addRes.kernelUpdateDeltaDelta,
      reportOkAfterAdd: reportAfterAdd.ok === true,
      rectCountBeforeAdd,
      rectCountAfterAdd,
      leafCountBeforeAdd,
      leafCountAfterAdd,
      m95OkAfterAdd: soaAfterAdd.ok,
      m95LeafCountAfterAdd: soaAfterAdd.leafCount,
      removeKernelKind: removeRes.kernelKind,
      reportOkAfterRemove: reportAfterRemove.ok === true,
      m95OkAfterRemove: soaAfterRemove.ok,
      m95LeafCountAfterRemove: soaAfterRemove.leafCount,
      baselineAddOk: baselineAdd ? baselineAdd.ok : null,
      baselineRemoveOk: baselineRemove ? baselineRemove.ok : null,
      ok: addRes.ok === true
        && addRes.kernelKind === 'delta'
        && addRes.kernelUpdateDeltaDelta === 1
        && reportAfterAdd.ok === true
        && rectCountAfterAdd === rectCountBeforeAdd + addedNodeCount + 1
        && leafCountAfterAdd === leafCountBeforeAdd + addedNodeCount
        && soaAfterAdd.ok === true
        && soaAfterAdd.leafCount === leafCountAfterAdd
        && removeRes.ok === true
        && removeRes.kernelKind === 'delta'
        && reportAfterRemove.ok === true
        && soaAfterRemove.ok === true
        && soaAfterRemove.leafCount === leafCountBeforeAdd
        && (!baselineAdd || (baselineAdd.ok && baselineAdd.maxAbsDiffPx <= TOL_PX))
        && (!baselineRemove || (baselineRemove.ok && baselineRemove.maxAbsDiffPx <= TOL_PX)),
    };
    report.slotPatchAndStructure.ok = Boolean(progress.ok && report.slotPatchAndStructure.translate.ok && report.slotPatchAndStructure.addRemove.ok);
    report.kernelSoaBridge.ok = Boolean(
      report.kernelSoaBridge.initial && report.kernelSoaBridge.initial.ok
      && report.kernelSoaBridge.afterL1 && report.kernelSoaBridge.afterL1.ok
      && report.kernelSoaBridge.afterL2 && report.kernelSoaBridge.afterL2.ok
      && report.kernelSoaBridge.afterProgress && report.kernelSoaBridge.afterProgress.ok
      && report.kernelSoaBridge.afterStructuralAdd && report.kernelSoaBridge.afterStructuralAdd.ok
      && report.kernelSoaBridge.afterStructuralRemove && report.kernelSoaBridge.afterStructuralRemove.ok,
    );
  }

  // ---- Stage 5: error inputs honestly rejected, state intact ----
  {
    const cases = {};
    const checkThrow = (name, fn, pattern) => {
      const res = captureThrow(fn);
      const messageOk = typeof res.message === 'string' && res.message.length > 0 && (!pattern || pattern.test(res.message));
      const entry = { threw: res.threw, message: res.message || null, messageOk };
      cases[name] = entry;
      return entry;
    };

    const shortAir1 = air1Bytes.subarray(0, Math.min(16, air1Bytes.byteLength));
    checkThrow('truncatedAir1Throws', () => normalizeAir1Bundle(shortAir1), /too small|header|AIR1|magic|truncat/i);
    const zeroAir1 = new Uint8Array(Math.max(32, Math.min(64, air1Bytes.byteLength)));
    checkThrow('wrongMagicAir1Throws', () => normalizeAir1Bundle(zeroAir1), /AIR1|magic|invalid|descriptor|too small/i);

    const missingReady = await captureReject(() => {
      const p = createMountIRPageApi({ kernelMode: 'own-rust', textProvider });
      return p.ready;
    });
    cases.missingKernelWasmRejects = { threw: missingReady.threw, message: missingReady.message || null, messageOk: /wasmBytes|wasm|required/i.test(missingReady.message || '') };

    const badReady = await captureReject(() => {
      const p = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: new Uint8Array([0, 1, 2, 3]), textProvider });
      return p.ready;
    });
    cases.invalidKernelWasmRejects = { threw: badReady.threw, message: badReady.message || null, messageOk: /WebAssembly|magic|compile/i.test(badReady.message || '') };

    // Unknown template mount must throw without corrupting the main page.
    const unknownMount = await (async () => {
      const throwaway = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: kernelBytes, textProvider, width: 800, height: 900 });
      await throwaway.ready;
      const res = captureThrow(() => throwaway.mountIR(air1Bytes, [{ template: '__m211_missing_template__', key: 'bad' }], { air1Options: { templateIndices } }));
      throwaway.dispose();
      return res;
    })();
    cases.unknownTemplateMountThrows = { threw: unknownMount.threw, message: unknownMount.message || null, messageOk: /unknown template/i.test(unknownMount.message || '') };

    const stateBefore = {
      text: primaryComp.textValues.get(l1Slot.name),
      rects: JSON.stringify(Array.from(ctrl.lastKernelResult.rects.entries()).map(([k, v]) => [k, v.rect])),
    };
    const stateStillIntact = () => {
      const rep = page.computeKernelBoxReport();
      return rep.ok === true
        && primaryComp.textValues.get(l1Slot.name) === stateBefore.text
        && JSON.stringify(Array.from(ctrl.lastKernelResult.rects.entries()).map(([k, v]) => [k, v.rect])) === stateBefore.rects;
    };

    const unknownComponent = checkThrow('unknownComponentThrows', () => page.updateSlot('__missing_component__', l1Slot.name, '1'), /unknown component/i);
    const unknownSlot = checkThrow('unknownSlotThrows', () => page.updateSlot(primaryCompKey, '__missing_slot__', '1'), /unknown slot/i);
    const badTextType = checkThrow('badTextTypeThrows', () => page.updateSlot(primaryCompKey, l1Slot.name, 42), /expects string|must be a string/i);
    const progressCase = (() => {
      const tpl = bundle.templates[primaryTemplateName];
      const slot = tpl.slots.find((s) => s.type === 'progress');
      if (!slot) return null;
      return checkThrow('badProgressValueThrows', () => page.updateSlot(primaryCompKey, slot.name, 1.5), /within \[0, 1\]|finite number/i);
    })();
    const badPatchOp = checkThrow('unsupportedPatchOpThrows', () => page.applyLayoutPatch({ ops: [{ op: 'M211BogusOp', key: l1NodeKey }] }), /unsupported op/i);
    const unknownTreeKey = checkThrow('unknownTreeKeyThrows', () => bridge.layoutDelta('__m211_missing_tree__', { nodes: [] }), /not mounted/i);
    const stateIntact = stateStillIntact();

    report.invalidInputs = {
      cases,
      progressCase,
      stateIntactAfterErrors: stateIntact,
      ok: Object.values(cases).every((c) => c.threw === true && c.messageOk === true)
        && unknownComponent.threw && unknownComponent.messageOk
        && unknownSlot.threw && unknownSlot.messageOk
        && badTextType.threw && badTextType.messageOk
        && (!progressCase || (progressCase.threw && progressCase.messageOk))
        && badPatchOp.threw && badPatchOp.messageOk
        && unknownTreeKey.threw && unknownTreeKey.messageOk
        && stateIntact === true,
    };
    report.invalidInputs.ok = Boolean(report.invalidInputs.ok);
  }

  // ---- Stage 6: dispose -> audit_session_count falls back to 0, no leaks, honest post-dispose rejection ----
  {
    const sessionCountBeforeDispose = sessionCount ? sessionCount() : null;
    const freeBefore = bridge.snapshotCounters().auditSessionFreeCalls;
    page.dispose();
    const freeAfter = bridge.snapshotCounters().auditSessionFreeCalls;
    const sessionCountAfterDispose = sessionCount ? sessionCount() : null;
    const postDisposeUpdate = captureThrow(() => page.updateSlot(primaryCompKey, l1Slot.name, '99'));
    const postDisposePatch = captureThrow(() => page.applyLayoutPatch({ nodes: [] }));
    const postDisposeMount = captureThrow(() => page.mountIR(air1Bytes, instances, { air1Options: { templateIndices } }));
    const postDisposeCtrlUpdate = captureThrow(() => ctrl.updateSlot(primaryCompKey, l1Slot.name, '99'));

    const shared = await createAuditKernelSession(kernelBytes);
    const sharedCount = () => shared.exports.audit_session_count() >>> 0;
    const sharedSeries = [];
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const sharedPage = createMountIRPageApi({
        kernelMode: 'own-rust',
        kernelSession: shared,
        textProvider,
        width: 800,
        height: 900,
      });
      await sharedPage.ready;
      const sMount = sharedPage.mountIR(air1Bytes, instances, { air1Options: { templateIndices } });
      const sCtrl = sharedPage.ownKernelController;
      const sReport = sharedPage.computeKernelBoxReport();
      if (cycle === 0) {
        sharedPage.applyLayoutPatch({ nodes: [{ key: l1NodeKey, style: { width: `${l2WidthPx}px` } }] });
        sharedPage.updateSlot(primaryCompKey, l1Slot.name, '77');
      }
      const countMounted = sharedCount();
      sharedPage.dispose();
      const countDisposed = sharedCount();
      sharedSeries.push({
        cycle,
        mountOk: sMount.ok === true,
        reportOk: sReport.ok === true,
        countMounted,
        countDisposed,
        sharedTreesAfterDispose: shared._trees.size,
        sharedStillAlive: shared._disposed !== true,
        controllerDisposed: sCtrl._disposed === true,
      });
    }
    const sharedDisposedBeforeCleanup = shared._disposed === true;
    shared.disposeAll();
    const sharedCountAfterDisposeAll = sharedCount();

    report.disposeSessionFallback = {
      sessionCountBeforeDispose,
      sessionCountAfterDispose,
      auditSessionFreeCallsDelta: freeAfter - freeBefore,
      sessionDisposed: session._disposed === true,
      sessionTreesAfterDispose: session._trees.size,
      bridgeDisposed: bridge._disposed === true,
      bridgeTreesAfterDispose: bridge._trees.size,
      bridgeOwnedTreeKeysAfterDispose: bridge._ownedTreeKeys.size,
      controllerDisposed: ctrl._disposed === true,
      hasMountedTreeAfterDispose: ctrl.bridge.hasTree(ctrl.treeKey),
      postDisposeUpdateThrows: postDisposeUpdate.threw === true && /disposed/i.test(postDisposeUpdate.message || ''),
      postDisposePatchThrows: postDisposePatch.threw === true && /disposed|mounted scene/i.test(postDisposePatch.message || ''),
      postDisposeMountThrows: postDisposeMount.threw === true && /disposed/i.test(postDisposeMount.message || ''),
      postDisposeControllerUpdateThrows: postDisposeCtrlUpdate.threw === true && /disposed/i.test(postDisposeCtrlUpdate.message || ''),
      sharedSessionCycles: sharedSeries,
      sharedDisposedBeforeCleanup,
      sharedCountAfterDisposeAll,
      ok: (sessionCount === null || sessionCountBeforeDispose === 1)
        && (sessionCount === null || sessionCountAfterDispose === 0)
        && freeAfter - freeBefore >= 1
        && session._disposed === true
        && session._trees.size === 0
        && bridge._disposed === true
        && bridge._trees.size === 0
        && bridge._ownedTreeKeys.size === 0
        && ctrl._disposed === true
        && ctrl.bridge.hasTree(ctrl.treeKey) === false
        && postDisposeUpdate.threw === true
        && postDisposePatch.threw === true
        && postDisposeMount.threw === true
        && postDisposeCtrlUpdate.threw === true
        && sharedSeries.every((c) => c.mountOk && c.reportOk && c.countMounted === 1 && c.countDisposed === 0 && c.sharedTreesAfterDispose === 0 && c.sharedStillAlive && c.controllerDisposed)
        && sharedDisposedBeforeCleanup === false
        && sharedCountAfterDisposeAll === 0,
    };
  }

  // ---- Baseline oracle summary (optional external LK2 wasm; skipped when absent) ----
  {
    const checks = baselineComparisons.filter((c) => !c.skipped);
    report.baseline = {
      present: Boolean(baselineBytes),
      skipped: !baselineBytes,
      skipReason: baselineBytes ? null : 'external baseline LK2 layout_kernel.wasm not provided (optional oracle); all self-contained assertions ran without skip',
      comparisons: baselineComparisons,
      maxAbsDiffPx: checks.length ? Math.max(...checks.map((c) => c.maxAbsDiffPx)) : null,
      contentMaxAbsDiffPx: checks.length ? Math.max(...checks.map((c) => c.contentMaxAbsDiffPx)) : null,
      allOk: checks.every((c) => c.ok === true && c.maxAbsDiffPx <= TOL_PX && c.contentMaxAbsDiffPx <= TOL_PX && c.lk2OwnedKeysAfterRelease === 0),
    };
    report.baseline.ok = !report.baseline.present || report.baseline.allOk === true;
  }

  report.stages = {
    air1TemplateLoad: report.air1TemplateLoad.ok === true,
    kernelSoaBridge: report.kernelSoaBridge.ok === true,
    fragmentPipeline: report.fragmentPipeline.ok === true,
    slotPatchAndStructure: report.slotPatchAndStructure.ok === true,
    disposeSessionFallback: report.disposeSessionFallback.ok === true,
    invalidInputs: report.invalidInputs.ok === true,
    fontShaper: report.fontShaper.ok === true,
    baseline: report.baseline.ok === true,
  };

  report.pass = Object.values(report.stages).every((v) => v === true);
  return report;
}
