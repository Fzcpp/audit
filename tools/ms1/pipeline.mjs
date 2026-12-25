import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseHtmlTemplate, instantiateAotTemplate } from '../aot-bundler/html-template-parser.mjs';
import { compileAir1Package } from '../compiler/compile-templates.mjs';
import { validateAir1Bytes } from '../../src/package-validator/validate-bundle.mjs';
import {
  openTemplateDescriptors,
  openTemplatePackage,
  materializeStateOps,
} from '../../src/ir-loader/index.mjs';
import { compileStyleDelta, VEC_FIELDS } from '../../src/field-mapper/index.mjs';
import {
  buildIdempotentStatePatches,
  buildAir1CompilerInput,
  applyBakedPatchToBlock,
  normalizeInstanceBlock,
  blocksByteIdentical,
} from '../state-baker/state-patch-core.mjs';
import { createTransitionManager } from '../../src/transition/color-tween.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { createLk2LayoutBridge } from '../../src/layout-l2/bridge.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';
import { parseTemplate, parseHtml } from '../../src/reconcile/skeleton.mjs';
import { treeFingerprint } from '../../src/reconcile/snapshot.mjs';
import { classifyFragmentUpdate, extractFragmentSkeleton } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { createCommitQueue, mergeCommitDescriptors } from '../../src/reconcile-ir/commit-coalescer.mjs';
import {
  makeInnerHTMLInterceptor,
  coalesceSameFrameWrites,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { createSceneBuilder, VEC_OFFSETS } from '../../src/scene-assembler/scene-builder.mjs';
import { createInstanceBufferUploader, instrumentGL } from '../../src/gpu-uploader/index.mjs';
import { evaluateM1Gates, M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import { batchAmortizedDurationMs, measureBatchLoop } from '../../src/perf-gate/latency-stats.mjs';
import { GlyphAtlasTable } from '../../src/text-pack/glyph-atlas-index.mjs';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { createScrollCoordinator } from '../../src/scroll-controller/index.mjs';
import { createSyncReadGuard } from '../../src/event-geometry/sync-read-guard.mjs';
import { applySlotOps } from '../../src/ir/slots.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { absoluteRect, relativeRect, setOffset } from '../../src/runtime/geometry.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createRecordingGL } from './mock-gl.mjs';
import { resolveTyporaRoot } from '../m0/paths.mjs';

export const MS1_TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_DIR = path.resolve(MS1_TOOL_DIR, '..', '..');

const CARD_ITEM_HTML = '<li class="${cls}" data-key="${id}"><span class="cost">${cost}</span><span class="name">${name}</span></li>';
const CARD_KNOWN_TEMPLATES = [{ templateId: 'hand-row', html: CARD_ITEM_HTML, key: 'id' }];
const TEXT_PACKER_SLOT_BYTES = 8 * 128;

export function createDigitAtlasProvider() {
  const table = new GlyphAtlasTable({ capacity: 128, atlasWidth: 256, atlasHeight: 256 });
  const advances = new Map();
  const chars = '0123456789:/';
  for (let i = 0; i < chars.length; i += 1) {
    const cp = chars.codePointAt(i);
    advances.set(cp, 10);
    table.register({
      fontKeyId: 1,
      codePoint: cp,
      sizeBucketPx: 0,
      u0: (i * 20) / 256,
      v0: 0,
      spanU: 16 / 256,
      spanV: 22 / 256,
      widthPx: 16,
      heightPx: 22,
      bearingX: -1,
      bearingY: -16,
      advance: 10,
      texWidth: 256,
      texHeight: 256,
    });
  }
  table.registerAdvances(1, advances);
  return table;
}

export function findTyporaWasmPath(options = {}) {
  if (options.auditDir === null || (typeof options.auditDir === 'string' && options.auditDir.trim() === '')) {
    throw new TypeError('findTyporaWasmPath: auditDir must be a non-empty path when provided');
  }
  const auditDir = path.resolve(options.auditDir || DEFAULT_AUDIT_DIR);
  const candidates = [];
  const pushRoot = (root) => {
    if (root && !candidates.includes(root)) candidates.push(path.resolve(root));
  };
  if (options.typoraRoot) pushRoot(path.resolve(options.typoraRoot));
  try {
    pushRoot(resolveTyporaRoot(options.typoraRoot || undefined, { auditDir }));
  } catch {
    // Fall through to additional filesystem probes (e.g. non-git archive checkout).
  }
  if (process.env.AUDIT_TYPORA_ROOT) pushRoot(path.resolve(process.env.AUDIT_TYPORA_ROOT));
  pushRoot(path.resolve(auditDir, "..", "typora-wt-audit"));
  let cursor = auditDir;
  for (let i = 0; i < 10; i += 1) {
    pushRoot(path.join(cursor, "typora-wt-audit"));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const root of candidates) {
    const wasmPath = path.join(root, "layout-kernel", "dist", "layout_kernel.wasm");
    if (fs.existsSync(wasmPath) && fs.statSync(wasmPath).isFile()) return wasmPath;
  }
  return null;
}

export function loadAndValidateAir1Package(filePath, label) {
  if (!fs.existsSync(filePath)) return { label, present: false, pathLabel: label, ok: false };
  const nodeBuf = fs.readFileSync(filePath);
  const bytes = new Uint8Array(nodeBuf.buffer, nodeBuf.byteOffset, nodeBuf.byteLength).slice();
  const validation = validateAir1Bytes(bytes);
  let descriptors = [];
  let openPackage = null;
  let loaderError = null;
  try {
    descriptors = openTemplateDescriptors(bytes);
    openPackage = openTemplatePackage(bytes, { templateIndex: 0 });
  } catch (err) {
    loaderError = err && err.message ? err.message : String(err);
  }
  return {
    label,
    present: true,
    ok: validation.ok === true && descriptors.length > 0 && openPackage !== null && loaderError === null,
    byteLength: bytes.byteLength,
    validationOk: validation.ok,
    validationErrors: validation.errors.map((e) => (typeof e === 'string' ? e : `${e.code}: ${e.message}`)),
    validationWarningCount: validation.warnings.length,
    validationWarnings: validation.warnings.slice(0, 5),
    schemaHashHex: validation.info && validation.info.schemaHashHex,
    templateCount: validation.info ? validation.info.templateCount : descriptors.length,
    slotCount: validation.info ? validation.info.slotCount : 0,
    descriptorCount: descriptors.length,
    firstPackageTemplateId: openPackage ? openPackage.templateId : null,
    firstPackageSlotCount: openPackage ? openPackage.slots.length : 0,
    loaderError,
    descriptors,
  };
}

export function buildCardStateBakerSpec() {
  const makeFields = (opacity, ty) => ({
    color: 'rgb(255, 170, 40)',
    opacity: String(opacity),
    transform: `matrix(1, 0, 0, 1, 0, ${ty})`,
  });
  const base = makeFields(1, 0);
  const variants = [
    { stateKey: 'normal', stateId: 0, fields: { ...base } },
    { stateKey: 'selected', stateId: 1, fields: makeFields(1, -6) },
    { stateKey: 'disabled', stateId: 2, fields: makeFields(0.45, 0) },
    { stateKey: 'selected-disabled', stateId: 3, fields: makeFields(0.45, -6) },
  ];
  return { base, variants };
}

export function buildIdempotentCardStates(customStateDefs) {
  const stateSpec = buildCardStateBakerSpec();
  const defaultCustomByKey = { normal: [2, 0], selected: [2, 1], disabled: [2, 0], 'selected-disabled': [2, 1] };
  const stateEntries = (customStateDefs || stateSpec.variants).map((st) => {
    const fallback = defaultCustomByKey[st.stateKey] || [2, 0];
    return {
      ...st,
      fields: {
        rarityCode: fallback[0],
        selectedFlag: fallback[1],
        ...(st.fields || {}),
      },
    };
  });
  const baseFields = {
    ...stateSpec.base,
    rarityCode: 2,
    selectedFlag: 0,
  };
  const defaultInstanceBlock = {
    f32: new Float32Array(128),
    u32: new Uint32Array(32),
    u16: new Uint16Array(32),
    u8: new Uint8Array(64),
  };
  return buildIdempotentStatePatches(baseFields, stateEntries, {
    defaultInstanceBlock,
    mutableFieldNames: ['color', 'opacity', 'transform', 'rarityCode', 'selectedFlag'],
    fieldDescriptors: [
      { key: 'rarityCode', css: ['rarity-code'], byteOffset: 0, valueType: 2, pool: 'u32', dirty: 'FIELD' },
      { key: 'selectedFlag', css: ['selected-flag'], byteOffset: 0, valueType: 5, pool: 'u8', dirty: 'FIELD' },
    ],
  });
}

export function applyM50PatchViaM14(block, patchOrEntries) {
  if (!patchOrEntries || (!Array.isArray(patchOrEntries) && !Array.isArray(patchOrEntries.entries))) {
    throw new TypeError('applyM50PatchViaM14: patchOrEntries must be an entries array or a patch object with entries');
  }
  const norm = normalizeInstanceBlock(block);
  const entries = Array.isArray(patchOrEntries) ? patchOrEntries : patchOrEntries.entries;
  const mapped = entries.map((e) => [
    e.byteOffset !== undefined ? e.byteOffset : e.slotByteOffsetInPool,
    e.valueType !== undefined ? e.valueType : 1,
    e.value,
  ]);
  applySlotOps(
    { f32: norm.f32, u32: norm.u32, u16: norm.u16, u8: norm.u8 },
    [{ op: 4, instanceByteOffset: 0, baseByteOffset: 0, patches: mapped }],
    [],
  );
  return norm;
}

export function createVirtualDomFactory(state = { attributeWrites: 0, textWrites: 0, nodeCreations: 0 }) {
  const factory = (spec = {}) => {
    state.nodeCreations += 1;
    const isText = spec.nodeType === 3 || spec.tag === '#text';
    const classes = spec.class ? String(spec.class).split(/\s+/).filter(Boolean) : [];
    const n = {
      tagName: isText ? '#text' : String(spec.tag || spec.tagName || 'div').toUpperCase(),
      nodeType: isText ? 3 : 1,
      _children: [],
      attrs: {},
      style: { _values: { ...(spec.style || {}) } },
      _classes: new Set(classes),
      _text: isText ? String(spec.text || '') : '',
      parentElement: null,
      parentNode: null,
      setAttribute(k, v) {
        state.attributeWrites += 1;
        this.attrs[k] = String(v);
        if (k === 'class') this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
      },
      removeAttribute(k) {
        state.attributeWrites += 1;
        delete this.attrs[k];
      },
      markDirty() {},
    };
    for (const [k, v] of Object.entries(spec.attrs || {})) {
      if (k !== 'class' && k !== 'id' && k !== 'style') n.attrs[k] = String(v);
    }
    return n;
  };
  return { factory, state };
}

function serializeDomNode(node) {
  if (!node) return '';
  if (node.nodeType === 3 || node.tagName === '#text') return node._text || '';
  const tag = String(node.tagName || 'div').toLowerCase();
  let attrs = '';
  const classes = node._classes instanceof Set ? Array.from(node._classes) : [];
  if (classes.length) attrs += ` class="${classes.join(' ')}"`;
  for (const k of Object.keys(node.attrs || {}).sort()) {
    attrs += ` ${k}="${String(node.attrs[k]).replace(/"/g, '&quot;')}"`;
  }
  const kids = (node._children || []).map(serializeDomNode).join('');
  return `<${tag}${attrs}>${kids}</${tag}>`;
}

function committedHtmlSnapshotForHost(host) {
  return (host._children || []).map(serializeDomNode).join('');
}

function defaultCardItems() {
  const names = ['骑士', '火球', '圣骑', '飞龙', '法师'];
  const costs = ['3', '4', '6', '5', '4'];
  const rarities = ['common', 'rare', 'common', 'epic', 'common'];
  return [0, 1, 2, 3, 4].map((i) => ({
    id: `card-${i}`,
    cls: `card rarity-${rarities[i]}`,
    cost: costs[i],
    name: names[i],
    rarity: rarities[i],
    selected: false,
  }));
}

export async function createMs1Pipeline(options = {}) {
  if (options.auditDir === null || (typeof options.auditDir === 'string' && options.auditDir.trim() === '')) {
    throw new TypeError('createMs1Pipeline: auditDir must be a non-empty path when provided');
  }
  const auditDir = path.resolve(options.auditDir || DEFAULT_AUDIT_DIR);
  const gl = options.gl || createRecordingGL();
  const instrumentedGl = options.instrumentGl === false ? gl : instrumentGL(gl);

  const air1Packages = {
    compiledIr: loadAndValidateAir1Package(
      options.compiledAir1Path || path.join(auditDir, 'reports', 'compiled-ir', 'bin', 'clash-royale.air1'),
      'reports/compiled-ir/bin/clash-royale.air1',
    ),
    lk2Prebake: loadAndValidateAir1Package(
      options.lk2Air1Path || path.join(auditDir, 'reports', 'lk2-prebake', 'bin', 'clash-royale.air1'),
      'reports/lk2-prebake/bin/clash-royale.air1',
    ),
  };

  const cardAotTemplate = parseHtmlTemplate(CARD_ITEM_HTML);
  const fragTemplate = parseTemplate({
    key: 'ms1-hand-frag',
    html: '${cards}',
    fragments: { cards: { itemTemplate: CARD_ITEM_HTML, key: 'id' } },
  });

  let reconcileCallsGlobal = 0;
  let plannerCalls = 0;
  let lastPlanOps = [];
  let inBridgeCommit = false;
  const countedPlanReconcile = (oldTree, template, slotData, opts) => {
    plannerCalls += 1;
    const r = planReconcile(oldTree, template, slotData, opts);
    if (inBridgeCommit) {
      reconcileCallsGlobal += 1;
      lastPlanOps = r.ops || [];
    }
    return r;
  };

  const stateSpec = buildCardStateBakerSpec();
  const bakedStates = buildIdempotentCardStates();

  const compilerInput = buildAir1CompilerInput(bakedStates, {
    templateSourceId: 'ms1/clash-royale-card-state',
    slots: [{ name: 'statePatchSlot', kind: 'state', byteOffset: 64, targetType: 'u32' }],
  });
  const compiledCardAir1Bytes = new Uint8Array(compileAir1Package(compilerInput));
  const compiledCardValidation = validateAir1Bytes(compiledCardAir1Bytes);
  const compiledCardDescriptors = openTemplateDescriptors(compiledCardAir1Bytes);
  const compiledCardPackage = openTemplatePackage(compiledCardAir1Bytes, { templateIndex: 0 });

  let lk2Session = options.lk2Session || null;
  let kernelStepCalls = 0;
  if (!lk2Session && options.useRealWasm !== false) {
    const wasmPath = options.lk2WasmPath || findTyporaWasmPath({ ...options, auditDir });
    if (wasmPath) {
      lk2Session = await createLk2SessionFromWasm(new Uint8Array(fs.readFileSync(wasmPath)), {
        capacity: 4096,
        poolSize: 24,
        treeKeys: Array.from({ length: 24 }, (_, i) => `ms1:l2:${i}`),
      });
    }
  }
  if (lk2Session && typeof lk2Session.sendDelta === 'function' && options.wrapKernelCounts !== false) {
    const origSendDelta = lk2Session.sendDelta.bind(lk2Session);
    const origSendFull = lk2Session.sendFull.bind(lk2Session);
    lk2Session.sendDelta = (...args) => {
      kernelStepCalls += 1;
      return origSendDelta(...args);
    };
    lk2Session.sendFull = (...args) => {
      kernelStepCalls += 1;
      return origSendFull(...args);
    };
  }

  const fixedTextBundle = (text, advance = 9, lineHeight = 20, metricsRev = 1) => {
    const chars = Array.from(text || '');
    const advances = chars.map(() => advance);
    const width = advance * chars.length;
    return {
      text: text || '',
      inline: [{ kind: 'text', width, ascent: lineHeight - 5, descent: 5, strutAscent: lineHeight - 5, lineAscent: lineHeight - 5, lineBoxHeight: lineHeight, text: text || '', textOffset: 0, advances, normalLineHeight: lineHeight, naturalLineHeight: lineHeight, trimWidth: width, advanceOnly: false }],
      textMetrics: { width, ascent: lineHeight - 5, descent: 5, normalLineHeight: lineHeight, xHeight: 7, strutAscent: lineHeight - 5, lineAscent: lineHeight - 5, lineBoxHeight: lineHeight },
      fontMetrics: { ascent: lineHeight - 5, descent: 5, strutAscent: lineHeight - 5, normalLineHeight: lineHeight, lineAscent: lineHeight - 5, lineBoxHeight: lineHeight, primaryNormalLineHeight: lineHeight, primaryLineAscent: lineHeight - 5 },
      metricsRev,
    };
  };
  const fontMetricsProvider = (text, ctx) => {
    const b = fixedTextBundle(text, 9, 20, (ctx && ctx.metricsRev) || 1);
    return { width: b.textMetrics.width, advances: b.inline[0].advances, textMetrics: b.textMetrics, fontMetrics: b.fontMetrics };
  };

  const l2Mode = lk2Session ? 'real-lk2' : 'fallback-stub';
  const l2Bridge = lk2Session
    ? createLk2LayoutBridge({
        lk2Session,
        fontMetricsProvider,
        treeKeyPool: lk2Session.poolKeys.slice(),
        strictErrors: false,
      })
    : null;
  const l2Scheduler = l2Bridge
    ? l2Bridge.createScheduler()
    : createLayoutScheduler({
        session: {
          sendDelta() { kernelStepCalls += 1; return { status: 0, boxesSoA: new Float32Array(256) }; },
          sendFull() { kernelStepCalls += 1; return { status: 0, boxesSoA: new Float32Array(256) }; },
        },
      });
  l2Scheduler.setViewport(640, 900, 16);

  const listOrigin = { x: 20, y: 420 };
  const cardIds = ['card-0', 'card-1', 'card-2', 'card-3', 'card-4'];
  const cardInstanceIds = cardIds.map((_, i) => `hand-card-inst-${i}`);
  const scrollInstanceIds = cardIds.map((_, i) => `scroll-card-inst-${i}`);

  for (let i = 0; i < cardInstanceIds.length; i += 1) {
    const tpl = {
      templateId: `ms1-hand-card-l2-${i}`,
      nodes: [{ tag: 'div', style: { display: 'block', width: '120px', height: '160px' } }],
      slots: [{ name: 'cardWidth', type: 'style', targetLocalIndex: 0, prop: 'width' }],
    };
    const ox = listOrigin.x + i * 128;
    const oy = listOrigin.y;
    if (l2Bridge) {
      l2Bridge.mount(cardInstanceIds[i], tpl, { originX: ox, originY: oy, cbW: 640, cbH: 900 });
    } else {
      l2Scheduler.registerInstance({
        instanceId: cardInstanceIds[i],
        templateId: tpl.templateId,
        relativeRects: [0, 0, 120, 160],
        originX: ox,
        originY: oy,
        width: 120,
        height: 160,
        cbW: 640,
        cbH: 900,
      });
    }
  }
  l2Scheduler.setViewport(640, 900, 16);
  l2Scheduler.flush('ms1-card-mount-init');

  let scrollBridge = null;
  let scrollScheduler = l2Scheduler;
  if (lk2Session) {
    scrollBridge = createLk2LayoutBridge({
      lk2Session,
      fontMetricsProvider,
      treeKeyPool: lk2Session.poolKeys.slice(8, 16),
      strictErrors: false,
    });
    scrollScheduler = scrollBridge.createScheduler();
    for (let i = 0; i < scrollInstanceIds.length; i += 1) {
      scrollBridge.mount(scrollInstanceIds[i], {
        templateId: `ms1-scroll-card-${i}`,
        nodes: [{ tag: 'div', style: { display: 'block', width: '120px', height: '160px' } }],
        slots: [{ name: 'cardWidth', type: 'style', targetLocalIndex: 0, prop: 'width' }],
      }, { originX: listOrigin.x, originY: listOrigin.y + i * 96, cbW: 640, cbH: 900 });
    }
  } else {
    scrollScheduler = createLayoutScheduler({
      session: {
        sendDelta() { kernelStepCalls += 1; return { status: 0, boxesSoA: new Float32Array(256) }; },
        sendFull() { kernelStepCalls += 1; return { status: 0, boxesSoA: new Float32Array(256) }; },
      },
    });
    for (let i = 0; i < scrollInstanceIds.length; i += 1) {
      scrollScheduler.registerInstance({
        instanceId: scrollInstanceIds[i],
        templateId: 'ms1-scroll-card',
        relativeRects: [0, 0, 120, 160],
        originX: listOrigin.x,
        originY: listOrigin.y + i * 96,
        width: 120,
        height: 160,
        cbW: 640,
        cbH: 900,
      });
    }
  }
  scrollScheduler.setViewport(640, 900, 16);
  scrollScheduler.flush('ms1-scroll-init');

  const g0RectRuntime = createRuntime({
    templates: [{
      templateId: 'ms1.g0-rect',
      componentShapeKey: 'shape:ms1-g0-rect',
      skeletonElementCount: 0,
      fields: [
        { name: 'rect.x0', type: 'f32', default: 0, byteOffset: 0 },
        { name: 'rect.y0', type: 'f32', default: 0, byteOffset: 4 },
        { name: 'rect.x1', type: 'f32', default: 120, byteOffset: 8 },
        { name: 'rect.y1', type: 'f32', default: 160, byteOffset: 12 },
      ],
      slots: [],
    }],
  });
  const scrollHandles = [];
  for (let i = 0; i < scrollInstanceIds.length; i += 1) {
    const r = scrollScheduler.getRect(scrollInstanceIds[i]);
    scrollHandles.push(g0RectRuntime.mountInstance('ms1.g0-rect', {
      'rect.x0': r.x,
      'rect.y0': r.y,
      'rect.x1': r.x + r.w,
      'rect.y1': r.y + r.h,
    }));
  }

  const scrollCoord = createScrollCoordinator({
    containerId: 'hand-list-scroll',
    viewportRect: { x: listOrigin.x, y: listOrigin.y, w: 640, h: 180 },
    contentSize: { w: 640, h: 600 },
    overflowY: 'scroll',
  });
  for (let i = 0; i < cardIds.length; i += 1) {
    scrollCoord.registerChild(`scroll-${cardIds[i]}`, {
      localX: 0,
      localY: i * 96,
      width: 120,
      height: 160,
      instanceId: scrollInstanceIds[i],
      scheduler: scrollScheduler,
      handle: scrollHandles[i],
    });
  }
  scrollCoord.commit();

  const pendingTargetsByHost = new Map();
  let pendingCommitQueue = null;
  const syncReadGuard = createSyncReadGuard({
    scheduler: scrollScheduler,
    hasPendingWrites: (target) => Boolean(target && target.hostId && pendingCommitQueue && pendingCommitQueue.hasPending(target.hostId)),
  });

  const runtime = createRuntime({
    templates: [{
      templateId: 'ms1.hud-l1',
      componentShapeKey: 'shape:ms1-hud-l1',
      skeletonElementCount: 2,
      fields: [
        { name: 'textWidth', type: 'f32', default: 40, byteOffset: 0 },
        { name: 'elixirWidth', type: 'f32', default: 10, byteOffset: 4 },
        { name: 'content', type: 'u32', default: 0, byteOffset: 8 },
        { name: 'elixirContent', type: 'u32', default: 0, byteOffset: 12 },
        { name: 'visibleFlag', type: 'u16', default: 1, byteOffset: 16 },
      ],
      slots: [
        { name: 'timerText', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
        { name: 'elixirText', type: 'text', fieldName: 'elixirWidth', intrinsicWidthIsolation: true },
      ],
    }],
    advanceProvider: (text) => Array.from(text).length * 10,
  });
  const timerHandle = runtime.mountInstance('ms1.hud-l1', { textWidth: 40, elixirWidth: 10 });
  const elixirHandle = timerHandle;
  runtime.clearDirty(timerHandle);

  const sceneBuilder = createSceneBuilder({ slotSpan: 256, cull: false });
  sceneBuilder.registerTemplateDrawItems('hud-panel', [
    {
      localRect: [0, 0, 80, 24],
      primitiveKind: 'rect',
      programFamily: 'vec-a',
      subOrder: 0,
      fieldBindings: [
        { slotName: 'timerText', kind: 'textWidth', fieldByteOffset: VEC_OFFSETS.RECT + 8, trackWidth: 80 },
      ],
    },
  ]);
  sceneBuilder.registerTemplateDrawItems('hand-card-draw', [
    {
      localRect: [0, 0, 120, 160],
      primitiveKind: 'rect',
      programFamily: 'vec-a',
      subOrder: 0,
      fieldBindings: [
        { slotName: 'tintColor', kind: 'color', fieldByteOffset: VEC_OFFSETS.COLOR },
        { slotName: 'cardOpacity', kind: 'opacity', fieldByteOffset: VEC_OFFSETS.OPACITY },
      ],
    },
  ]);
  sceneBuilder.addComponent({ componentId: 'hud-timer-comp', templateId: 'hud-panel', originX: 280, originY: 16, visible: true });
  for (let i = 0; i < cardIds.length; i += 1) {
    sceneBuilder.addComponent({
      componentId: cardIds[i],
      templateId: 'hand-card-draw',
      originX: listOrigin.x + i * 128,
      originY: listOrigin.y,
      zIndex: 0,
      visible: true,
      initialSlots: { tintColor: [1, 0.66, 0.16, 1], cardOpacity: 1 },
    });
  }
  sceneBuilder.commitFrame([0, 0, 640, 900]);
  sceneBuilder.consumeUploads();

  const poolByteLength = sceneBuilder.getPoolByteLength();
  const poolSpan = sceneBuilder._poolSpan();
  const textPoolByteOffset = poolByteLength;
  const totalGpuPoolByteLength = poolByteLength + TEXT_PACKER_SLOT_BYTES * 2 + 512;
  const uploader = createInstanceBufferUploader(instrumentedGl, {
    capacityInstances: Math.ceil(totalGpuPoolByteLength / 208) + 16,
    strideBytes: 208,
    mergeGapBytes: 0,
  });
  const initialPool = sceneBuilder.getPoolBytes();
  uploader.writeBytes(0, initialPool, initialPool.byteLength);
  const initUpload = uploader.flushUploads();
  uploader.clearDirty();

  const timerTextPoolF32 = new Float32Array(Math.max(1, TEXT_PACKER_SLOT_BYTES * 2 / 4));
  const timerTextPacker = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 80,
    fixedHeightPx: 28,
    maxGlyphs: 8,
    target: { f32: timerTextPoolF32, poolByteOffset: 0 },
    glyphProvider: createDigitAtlasProvider(),
    fontKeyId: 1,
    fontSizePx: 20,
    lineHeightPx: 24,
    align: 'left',
    x: 0,
    y: 0,
    color: [1, 1, 1, 1],
  });
  const elixirTextPoolF32 = new Float32Array(Math.max(1, TEXT_PACKER_SLOT_BYTES * 2 / 4));
  const elixirTextPacker = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 30,
    fixedHeightPx: 28,
    maxGlyphs: 8,
    target: { f32: elixirTextPoolF32, poolByteOffset: 0 },
    glyphProvider: createDigitAtlasProvider(),
    fontKeyId: 1,
    fontSizePx: 20,
    lineHeightPx: 24,
    align: 'left',
    x: 0,
    y: 0,
    color: [1, 1, 1, 1],
  });
  let stats = null;
  timerTextPacker.update('2:00');
  elixirTextPacker.update('4');
  uploader.clearDirty();

  const cardStateById = new Map(cardIds.map((id) => [id, 'normal']));
  const cardBlockById = new Map(cardIds.map((id) => [id, applyBakedPatchToBlock(bakedStates.defaultInstanceBlock, bakedStates.patches[0])]));

  const transitionF32 = new Float32Array(16);
  transitionF32.set([1, 0.66, 0.16, 1], 0);
  const transitionManager = createTransitionManager();
  let transitionNowMs = 0;

  stats = {
    l1Writes: 0,
    layoutDeltaCalls: 0,
    kernelSteps: 0,
    layoutFlushes: 0,
    domCommitCalls: 0,
    reconcileCalls: 0,
    drawCalls: 0,
    instancedDrawCommands: 0,
    bufferSubDataCalls: 0,
    uploadedBytes: 0,
    slotPatchTextWrites: 0,
    slotPatchStateWrites: 0,
    pureTextShortCircuitCommits: 0,
    stateChangeCommits: 0,
    innerHtmlWrites: 0,
    coalescedCommitsSaved: 0,
    fallbackL3Count: 0,
    noopCount: 0,
    attributeWrites: 0,
    textNodeWrites: 0,
  };

  function zeroFrameStats() {
    return {
      l1Writes: 0,
      layoutDeltaCalls: 0,
      kernelSteps: 0,
      layoutFlushes: 0,
      domCommitCalls: 0,
      reconcileCalls: 0,
      drawCalls: 0,
      instancedDrawCommands: 0,
      bufferSubDataCalls: 0,
      uploadedBytes: 0,
    };
  }

  let frameStats = zeroFrameStats();
  const committedHtmlByHost = new Map();
  const lastWrittenHtmlByHost = new Map();
  const committedItemsByHost = new Map();
  const writeInnerHTMLByHost = new Map();
  const hostElementsById = new Map();
  const fragmentLog = [];
  const l1Log = [];
  const scrollLog = [];
  const geometryReadLog = [];
  const stateChangeLog = [];
  const domState = { attributeWrites: 0, textWrites: 0, nodeCreations: 0 };

  const domCoalescer = coalesceSameFrameWrites((host, html) => {
    if (host && typeof host === 'object') host.lastCommittedHtml = html;
    return html;
  });

  const hostSlotDataParser = makeSlotDataParser();

  function getOrCreateDomHost(hostId) {
    if (!hostElementsById.has(hostId)) {
      hostElementsById.set(hostId, createVirtualDomFactory(domState).factory({ tag: 'div', nodeType: 1 }));
    }
    return hostElementsById.get(hostId);
  }

  function executeDomBridgeCommit(hostId, targetItems, targetHtml, sourceLabel = 'fragment') {
    const host = getOrCreateDomHost(hostId);
    if (!writeInnerHTMLByHost.has(hostId)) {
      writeInnerHTMLByHost.set(hostId, makeInnerHTMLInterceptor({
        templateRegistry: { lookup: () => fragTemplate },
        reconcileFn: countedPlanReconcile,
        contextFingerprintOf: () => `ctx-${hostId}`,
        reconcileWorksOnVirtual: true,
        nodeFactory: createVirtualDomFactory(domState).factory,
        adapter: {
          markDirtyAggregate() {},
          recordStructure() {},
          recordTextOnly() {},
        },
      }));
    }
    const writeInnerHTML = writeInnerHTMLByHost.get(hostId);
    lastPlanOps = [];
    inBridgeCommit = true;
    let res;
    try {
      res = writeInnerHTML(host, {
        skeleton: fragTemplate.componentShapeKey,
        slotData: { cards: targetItems },
      });
    } finally {
      inBridgeCommit = false;
    }
    const bridgePlanOps = lastPlanOps.slice();
    stats.domCommitCalls += 1;
    frameStats.domCommitCalls += 1;
    stats.reconcileCalls += 1;
    frameStats.reconcileCalls += 1;

    committedItemsByHost.set(hostId, targetItems.map((x) => ({ ...x })));
    committedHtmlByHost.set(hostId, targetHtml);
    lastWrittenHtmlByHost.set(hostId, targetHtml);
    pendingCommitQueue.setCommittedHtml(hostId, targetHtml);

    const opCounts = {};
    for (const o of bridgePlanOps) {
      const k = o && o.op ? o.op : 'other';
      opCounts[k] = (opCounts[k] || 0) + 1;
    }
    const hasStructural = (opCounts.insertBefore || 0) > 0 || (opCounts.remove || 0) > 0 || (opCounts.moveBefore || 0) > 0 || res.fullRebuildApplied === true;
    const hasClassChange = (opCounts.updateClass || 0) > 0 || (opCounts.updateAttr || 0) > 0;
    const hasStateChange = hasStructural || hasClassChange;
    const domOpCount = bridgePlanOps.filter((o) => o && o.op !== 'reuse' && o.op !== 'noop').length;
    stats.attributeWrites = domState.attributeWrites;
    stats.textNodeWrites = domState.textWrites;

    if (hasClassChange) stats.slotPatchStateWrites += (opCounts.updateClass || 0) + (opCounts.updateAttr || 0);
    if ((opCounts.updateText || 0) > 0) {
      stats.slotPatchTextWrites += opCounts.updateText;
      if (!hasStateChange) stats.pureTextShortCircuitCommits += 1;
    }
    if (hasStateChange) stats.stateChangeCommits += 1;

    const entry = {
      hostId,
      sourceLabel,
      bridgeHandled: res.handled === true,
      structureChanged: res.structureChanged === true,
      fullRebuildApplied: res.fullRebuildApplied === true,
      hasStateChange,
      pureTextOnly: !hasStateChange && (opCounts.updateText || 0) > 0,
      opCounts,
      domOpCount,
      textWrites: opCounts.updateText || 0,
      stateWrites: (opCounts.updateClass || 0) + (opCounts.updateAttr || 0),
      domCommitCalls: stats.domCommitCalls,
    };
    fragmentLog.push(entry);
    return entry;
  }

  function applySlotPatchToHostDom(host, baseHtml, slotUpdates) {
    const parsedRoot = parseHtml(baseHtml || '');
    const byId = new Map();
    const collectParsed = (n) => {
      if (!n) return;
      if (n.id) byId.set(n.id, n);
      for (const c of n.children || []) collectParsed(c);
    };
    collectParsed(parsedRoot);

    const domByPath = new Map();
    const walkDom = (dn, path) => {
      const tag = dn.nodeType === 3 || dn.tagName === '#text' ? '#text' : String(dn.tagName || '').toLowerCase();
      const siblings = dn.parentElement
        ? (dn.parentElement._children || []).filter((c) => (c.nodeType === 3 || c.tagName === '#text' ? '#text' : String(c.tagName || '').toLowerCase()) === tag)
        : (host._children || []).filter((c) => (c.nodeType === 3 || c.tagName === '#text' ? '#text' : String(c.tagName || '').toLowerCase()) === tag);
      const idx = Math.max(0, siblings.indexOf(dn));
      const nextPath = `${path}/${tag}[${idx}]`;
      domByPath.set(nextPath, dn);
      for (const c of dn._children || []) walkDom(c, nextPath);
    };
    for (const c of host._children || []) walkDom(c, '');

    const sk = extractFragmentSkeleton(baseHtml || '');
    const metaByIdx = new Map(sk.slots.map((sItem) => [sItem.slotIndex, sItem]));
    let textWrites = 0;
    let stateAttrWrites = 0;
    for (const u of slotUpdates || []) {
      const meta = metaByIdx.get(u.slotIndex) || sk.slots[u.slotIndex];
      if (!meta) continue;
      const node = byId.get(meta.nodeId);
      const domTarget = domByPath.get(meta.path);
      if (!node || !domTarget) continue;
      if (u.kind === 'text') {
        const nextVal = String(u.value);
        if (node.type === 'text') {
          node.text = nextVal;
          domTarget._text = nextVal;
          domTarget.textContent = nextVal;
          textWrites += 1;
          domState.textWrites += 1;
        }
      } else if (u.kind === 'class') {
        const nextTokens = String(u.value || '').split(/\s+/).filter(Boolean);
        node.classes = nextTokens;
        const prevSet = domTarget._classes instanceof Set ? domTarget._classes : new Set();
        const nextSet = new Set(nextTokens);
        const same = prevSet.size === nextSet.size && Array.from(nextSet).every((c) => prevSet.has(c));
        if (!same) {
          domTarget._classes = nextSet;
          if (domTarget.attrs) delete domTarget.attrs.class;
          stateAttrWrites += 1;
          domState.attributeWrites += 1;
        }
      } else if (u.kind === 'attr' && u.attrName) {
        node.attrs = { ...(node.attrs || {}), [u.attrName]: String(u.value) };
        if (!domTarget.attrs) domTarget.attrs = {};
        if (domTarget.attrs[u.attrName] !== String(u.value)) {
          domTarget.attrs[u.attrName] = String(u.value);
          stateAttrWrites += 1;
          domState.attributeWrites += 1;
        }
      } else if (u.kind === 'style') {
        stateAttrWrites += 1;
      }
    }
    const htmlOut = (parsedRoot.children || []).map((n) => serializeParsedNode(n)).join('');
    return { textWrites, stateAttrWrites, domOpCount: textWrites + stateAttrWrites, htmlOut };
  }

  function serializeParsedNode(n) {
    if (!n) return '';
    if (n.type === 'text') return escapeHtmlTextLocal(n.text || '');
    const tag = n.tag;
    const attrs = { ...(n.attrs || {}) };
    if (n.classes && n.classes.length) attrs.class = n.classes.join(' ');
    const aStr = Object.keys(attrs).sort().map((k) => ` ${k}="${escapeAttrLocal(String(attrs[k]))}"`).join('');
    return `<${tag}${aStr}>${(n.children || []).map(serializeParsedNode).join('')}</${tag}>`;
  }

  function escapeHtmlTextLocal(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function escapeAttrLocal(s) {
    return escapeHtmlTextLocal(s).replace(/"/g, '&quot;');
  }

  function commitFragmentToHost(hostId, descriptor, targetHtml) {
    const host = getOrCreateDomHost(hostId);
    const previousCommittedHtml = committedHtmlByHost.has(hostId) ? committedHtmlByHost.get(hostId) : '';

    if (descriptor && descriptor.action === 'patch-slots') {
      const r = applySlotPatchToHostDom(host, previousCommittedHtml || descriptor.baseHtml || '', descriptor.slotUpdates || []);
      const resolvedHtml = typeof targetHtml === 'string' ? targetHtml : r.htmlOut;
      committedHtmlByHost.set(hostId, resolvedHtml);
      committedItemsByHost.set(hostId, hostSlotDataParser(resolvedHtml));
      lastWrittenHtmlByHost.set(hostId, resolvedHtml);
      pendingCommitQueue.setCommittedHtml(hostId, resolvedHtml);
      stats.domCommitCalls += 1;
      frameStats.domCommitCalls += 1;
      stats.attributeWrites = domState.attributeWrites;
      stats.textNodeWrites = domState.textWrites;
      stats.slotPatchTextWrites += r.textWrites;
      stats.slotPatchStateWrites += r.stateAttrWrites;
      const hasStateChange = r.stateAttrWrites > 0;
      if (hasStateChange) stats.stateChangeCommits += 1;
      else if (r.textWrites > 0 || r.domOpCount === 0) stats.pureTextShortCircuitCommits += 1;

      const fpMatch = treeFingerprint(parseHtml(resolvedHtml)) === treeFingerprint(parseHtml(api.getVirtualDomHtml(hostId)));
      const entry = {
        hostId,
        path: 'slot-patch',
        action: 'patch-slots',
        slotUpdateCount: (descriptor.slotUpdates || []).length,
        textWrites: r.textWrites,
        stateWrites: r.stateAttrWrites,
        domOpCount: r.domOpCount,
        pureTextOnly: !hasStateChange,
        hasStateChange,
        fingerprintMatchesTarget: fpMatch,
        layoutDeltaCallsTriggered: 0,
        domCommitCalls: stats.domCommitCalls,
      };
      fragmentLog.push(entry);
      return entry;
    }

    return executeDomBridgeCommit(hostId, hostSlotDataParser(targetHtml), targetHtml, (descriptor && descriptor.action) || 'html');
  }

  pendingCommitQueue = createCommitQueue({
    flushFn: (hostId, mergedDescriptor) => {
      const pendingTarget = pendingTargetsByHost.get(hostId);
      pendingTargetsByHost.delete(hostId);
      const targetHtml = pendingTarget ? pendingTarget.html : (mergedDescriptor && (mergedDescriptor.newHtml || mergedDescriptor.html || mergedDescriptor.finalHtml));
      const committedBase = committedHtmlByHost.get(hostId) || '';
      const effectiveDescriptor = mergedDescriptor && mergedDescriptor.action === 'composed'
        ? classifyFragmentUpdate({
            templateId: 'hand-list',
            fragmentSlotName: 'cards',
            oldHtml: committedBase,
            newHtml: String(targetHtml || ''),
            knownTemplates: CARD_KNOWN_TEMPLATES,
            planReconcile,
          })
        : mergedDescriptor;
      const entry = commitFragmentToHost(hostId, effectiveDescriptor, targetHtml);
      entry.mergedActionFromQueue = mergedDescriptor ? mergedDescriptor.action : null;
    },
  });

  function classifyForHost(hostId, newHtml, templateId = 'hand-list', fragmentSlotName = 'cards', baseOverride) {
    const baseHtml = baseOverride !== undefined
      ? baseOverride
      : (lastWrittenHtmlByHost.has(hostId) ? lastWrittenHtmlByHost.get(hostId) : '');
    return classifyFragmentUpdate({
      templateId,
      fragmentSlotName,
      oldHtml: baseHtml,
      newHtml,
      knownTemplates: CARD_KNOWN_TEMPLATES,
      planReconcile: planReconcile,
    });
  }

  function itemsToHtml(items) {
    return items.map((c) => instantiateAotTemplate(cardAotTemplate, {
      cls: c.cls,
      id: c.id,
      cost: String(c.cost),
      name: c.name,
    }, { format: 'html' })).join('');
  }

  function renderCardHtml(card) {
    return itemsToHtml([card]);
  }

  function buildHandHtml(options2 = {}) {
    const base = defaultCardItems().map((c) => ({ ...c }));
    if (Array.isArray(options2.cards)) {
      for (let i = 0; i < options2.cards.length && i < base.length; i += 1) Object.assign(base[i], options2.cards[i]);
    }
    if (options2.selectedIndex !== undefined && options2.selectedIndex !== null) {
      const idx = options2.selectedIndex;
      if (!Number.isInteger(idx) || idx < 0 || idx >= base.length) {
        throw new RangeError(`buildHandHtml: selectedIndex ${idx} out of range (0..${base.length - 1})`);
      }
      base[idx].selected = true;
      base[idx].cls = `${base[idx].cls} is-selected`;
      if (options2.selectedLabelSuffix) base[idx].name = `${base[idx].name}${options2.selectedLabelSuffix}`;
      if (options2.rarityForSelected) {
        base[idx].rarity = options2.rarityForSelected;
        base[idx].cls = `card rarity-${options2.rarityForSelected} is-selected`;
      }
    }
    if (options2.nameSuffixes) {
      for (const [k, suffix] of Object.entries(options2.nameSuffixes)) {
        const idx = Number(k);
        if (base[idx]) base[idx].name = `${defaultCardItems()[idx].name}${suffix}`;
      }
    }
    return itemsToHtml(base);
  }

  function buildHandItems(options2 = {}) {
    const html = buildHandHtml(options2);
    return hostSlotDataParser(html);
  }

  function applyCardStateFieldsOnly(componentId, stateKey, rarityOverride) {
    const patchIdx = bakedStates.patches.findIndex((p) => p.stateKey === stateKey);
    if (patchIdx < 0) {
      throw new Error(`applyCardStateFieldsOnly: unknown stateKey ${String(stateKey)} (known: ${bakedStates.patches.map((p) => p.stateKey).join(', ')})`);
    }
    const patch = bakedStates.patches[patchIdx];
    const nextBlock = applyM50PatchViaM14(bakedStates.defaultInstanceBlock, patch);
    cardBlockById.set(componentId, nextBlock);
    cardStateById.set(componentId, stateKey);

    const rarityColors = {
      common: 'rgb(160, 200, 255)',
      rare: 'rgb(255, 170, 40)',
      epic: 'rgb(190, 110, 255)',
      legendary: 'rgb(255, 220, 80)',
    };
    const fields = stateSpec.variants[patchIdx].fields;
    const targetColor = rarityOverride && rarityColors[rarityOverride] ? rarityColors[rarityOverride] : fields.color;
    const m49 = compileStyleDelta({
      color: targetColor,
      opacity: fields.opacity,
      transform: fields.transform,
    }, { strict: true });
    const m49TargetF32 = new Float32Array(104);
    applySlotOps({ f32: m49TargetF32 }, m49.ops, []);

    sceneBuilder.updateSlot(componentId, 'tintColor', Array.from(m49TargetF32.subarray(48 / 4, 64 / 4)));
    sceneBuilder.updateSlot(componentId, 'cardOpacity', m49TargetF32[40 / 4]);

    const templateState = compiledCardPackage.states[patchIdx] || compiledCardPackage.states[0];
    if (templateState) {
      const ops = materializeStateOps(templateState, 0);
      applySlotOps({ f32: new Float32Array(160), u32: new Uint32Array(64), u16: new Uint16Array(64), u8: new Uint8Array(128) }, ops, []);
    }
    return { patchIdx, m49Ops: m49.ops.length, m49DirtyClassMask: m49.dirtyClassMask, nextBlock };
  }

  function uploadTextPackerRanges(packer, poolF32, gpuBaseByteOffset, flushNow = false) {
    const last = packer.lastResult || packer._lastResult || null;
    const dirty = packer.dirtyRanges && packer.dirtyRanges.length ? packer.dirtyRanges : (last ? last.dirtyRanges : []);
    let bytesWritten = 0;
    const ranges = dirty || [];
    const poolBytes = new Uint8Array(poolF32.buffer, poolF32.byteOffset, poolF32.byteLength);
    for (const [s, e] of ranges) {
      const cs = Math.max(0, s);
      const ce = Math.min(poolBytes.byteLength, e);
      if (ce > cs) {
        uploader.writeBytes(gpuBaseByteOffset + cs, poolBytes.subarray(cs, ce), ce - cs);
        bytesWritten += ce - cs;
      }
    }
    const flushed = flushNow ? uploader.flushUploads() : { calls: 0, bytesUploaded: 0 };
    stats.bufferSubDataCalls += flushed.calls;
    stats.uploadedBytes += flushed.bytesUploaded;
    frameStats.bufferSubDataCalls += flushed.calls;
    frameStats.uploadedBytes += flushed.bytesUploaded;
    return { requestedBytes: bytesWritten, calls: flushed.calls, bytesUploaded: flushed.bytesUploaded, dirtyRanges: ranges.map((r) => [r[0], r[1]]) };
  }

  function uploadSceneDirtyBatches() {
    const dirtyMap = sceneBuilder.uploadTracker.getDirtyRangesBySlot();
    const poolBytes = sceneBuilder.getPoolBytes();
    let bytesRequested = 0;
    for (const [slotIdx, ranges] of dirtyMap.entries()) {
      const base = slotIdx * poolSpan + sceneBuilder.baseByteOffset;
      for (const [start, end] of ranges) {
        const s = base + start;
        const e = Math.min(base + end, sceneBuilder.baseByteOffset + poolBytes.byteLength);
        if (e > s) {
          uploader.writeBytes(s, poolBytes.subarray(s, e), e - s);
          bytesRequested += e - s;
        }
      }
    }
    sceneBuilder.uploadTracker.clear();
    const flushed = uploader.flushUploads();
    stats.bufferSubDataCalls += flushed.calls;
    stats.uploadedBytes += flushed.bytesUploaded;
    frameStats.bufferSubDataCalls += flushed.calls;
    frameStats.uploadedBytes += flushed.bytesUploaded;
    return { bytesRequested, ...flushed };
  }

  function setHudText(target, text, options2 = {}) {
    const knownTargets = new Set(['timer', 'timerText', 'elixir', 'elixirText']);
    if (!knownTargets.has(target)) {
      throw new Error(`set-hud-text: unknown target ${String(target)} (known: ${[...knownTargets].join(', ')})`);
    }
    const isElixir = target === 'elixir' || target === 'elixirText';
    const slotName = isElixir ? 'elixirText' : 'timerText';
    const handle = isElixir ? elixirHandle : timerHandle;
    const res = runtime.updateTextSlot(handle, slotName, String(text));
    let packRes = null;
    let uploadInfo = { calls: 0, bytesUploaded: 0, requestedBytes: 0 };
    if (res.tier === 1) {
      stats.l1Writes += 1;
      frameStats.l1Writes += 1;
      const packer = isElixir ? elixirTextPacker : timerTextPacker;
      const poolF32 = isElixir ? elixirTextPoolF32 : timerTextPoolF32;
      const baseOffset = isElixir ? textPoolByteOffset + TEXT_PACKER_SLOT_BYTES : textPoolByteOffset;
      packRes = packer.update(String(text));
      const numericVal = isElixir ? (Number(text) || 0) / 10 : res.width;
      sceneBuilder.updateSlot('hud-timer-comp', 'timerText', numericVal);
      if (packRes.changed && packRes.dirtyRanges.length > 0) {
        uploadInfo = uploadTextPackerRanges(packer, poolF32, baseOffset);
      }
    }
    const entry = {
      target: slotName,
      text: String(text),
      tier: res.tier,
      changed: res.changed,
      glyphChanged: packRes ? packRes.changed : false,
      needsLayout: packRes ? packRes.needsLayout : false,
      uploadedBytes: uploadInfo.bytesUploaded,
      dirtyRanges: packRes ? packRes.dirtyRanges.map((r) => [r[0], r[1]]) : [],
      m20DirtyRanges: res.dirtyRanges || [],
    };
    if (options2.recordLog !== false) l1Log.push(entry);
    return options2.detailed === false ? res : { runtime: res, pack: packRes, upload: uploadInfo };
  }

  function drawFrameWithGl() {
    sceneBuilder.commitFrame([0, 0, 640, 900]);
    uploadSceneDirtyBatches();
    const plan = sceneBuilder._lastResult ? sceneBuilder._lastResult.plan : { commands: [] };
    const commands = plan.commands.filter((c) => c.kind !== 'barrier');
    instrumentedGl.enterScope('ui-ir');
    for (const cmd of commands) {
      const count = cmd.count || 1;
      instrumentedGl.drawArraysInstanced(instrumentedGl.TRIANGLE_STRIP, 0, 4, count);
    }
    instrumentedGl.exitScope();
    const glStats = instrumentedGl.getFrameStats ? instrumentedGl.getFrameStats() : { uiDrawCalls: commands.length };
    const drawCalls = commands.length;
    const instancedDrawCommands = commands.filter((c) => c.kind === 'instanced').length;
    stats.drawCalls += drawCalls;
    stats.instancedDrawCommands += instancedDrawCommands;
    frameStats.drawCalls += drawCalls;
    frameStats.instancedDrawCommands += instancedDrawCommands;
    return { drawCalls, instancedDrawCommands, glUiDrawCalls: glStats.uiDrawCalls, commands: commands.length };
  }

  const api = {
    options,
    auditDir,
    gl,
    instrumentedGl,
    air1Packages,
    cardAotTemplate,
    bakedStates,
    stateSpec,
    compiledCardAir1: {
      byteLength: compiledCardAir1Bytes.byteLength,
      validationOk: compiledCardValidation.ok,
      descriptorCount: compiledCardDescriptors.length,
      stateCount: compiledCardPackage.states.length,
      package: compiledCardPackage,
    },
    l2Mode,
    l2Bridge,
    l2Scheduler,
    runtime,
    timerHandle,
    sceneBuilder,
    uploader,
    initUpload,
    poolByteLength,
    poolSpan,
    totalGpuPoolByteLength,
    textPoolByteOffset,
    textPacker: timerTextPacker,
    elixirTextPacker,
    transitionManager,
    transitionF32,
    cardInstanceIds,
    scrollHandles,
    syncReadGuard,
    scrollCoord,
    scrollScheduler,
    scrollBridge,
    scrollInstanceIds,
    listOrigin,
    stats,
    fragmentLog,
    l1Log,
    scrollLog,
    geometryReadLog,
    stateChangeLog,
    committedHtmlByHost,
    M1_THRESHOLDS,
    evaluateM1Gates,
    batchAmortizedDurationMs,
    measureBatchLoop,
    mergeCommitDescriptors,
    classifyFragmentUpdate,
    buildHandHtml,
    buildHandItems,
    itemsToHtml,
    renderCardHtml,
    applyM50PatchViaM14,
    applyCardStateFieldsOnly,
    absoluteRect,
    relativeRect,
    setOffset,
    extractFragmentSkeleton,
    treeFingerprint,
    zeroFrameStats,

    get commitQueue() {
      return pendingCommitQueue;
    },
    get domCoalescer() {
      return domCoalescer;
    },
    get domState() {
      return { ...domState };
    },
    get frameStats() {
      return { ...frameStats };
    },
    get plannerCalls() {
      return plannerCalls;
    },
    get kernelStepCount() {
      return kernelStepCalls;
    },

    resetFrameStats() {
      frameStats = zeroFrameStats();
      return frameStats;
    },

    snapshotCounters() {
      return {
        l2Mode,
        domCommitCalls: stats.domCommitCalls,
        reconcileCalls: stats.reconcileCalls,
        layoutDeltaCalls: stats.layoutDeltaCalls,
        kernelSteps: stats.kernelSteps,
        layoutFlushes: stats.layoutFlushes,
        bufferSubDataCalls: stats.bufferSubDataCalls,
        uploadedBytes: stats.uploadedBytes,
        l1Writes: stats.l1Writes,
        guardSyncFlushCount: syncReadGuard.syncFlushCount,
        syncFlushCount: syncReadGuard.syncFlushCount,
        schedulerSyncFlushCount: l2Scheduler.metrics.syncFlushCount || 0,
        coordinatorSyncFlushCount: scrollCoord.syncFlushCount,
        drawCalls: stats.drawCalls,
        plannerCalls,
        reconcileCallsGlobal,
        kernelStepCount: kernelStepCalls,
        bridgeKernelDeltaCalls: l2Bridge ? l2Bridge.metrics.kernelDeltaCalls : 0,
        bridgeDeltaRequests: l2Bridge ? l2Bridge.metrics.deltaRequests : 0,
        schedulerKernelDeltaCalls: l2Scheduler.metrics.kernelDeltaCalls || 0,
        scrollSchedulerKernelDeltaCalls: scrollScheduler.metrics.kernelDeltaCalls || 0,
        scrollSchedulerFlushCalls: scrollScheduler.flushCalls || 0,
        scrollBridgeKernelDeltaCalls: scrollBridge ? scrollBridge.metrics.kernelDeltaCalls : 0,
        flushCountByHost: { ...pendingCommitQueue.flushCountByHost },
        domState: { ...domState },
      };
    },

    classifyForHost,

    applyWrite(op) {
      if (!op || typeof op !== 'object') throw new TypeError('applyWrite(op): op must be an object');
      const type = op.type;
      if (type === 'set-hud-text') {
        const target = op.target !== undefined && op.target !== null ? op.target : (op.slot !== undefined && op.slot !== null ? op.slot : 'timer');
        const text = op.text !== undefined ? op.text : op.value;
        return { op: type, result: setHudText(target, text, op) };
      }
      if (type === 'set-card-state') {
        let cardId = op.cardId || op.componentId || null;
        if (!cardId) {
          const idx = op.index !== undefined && op.index !== null ? op.index : 0;
          if (!Number.isInteger(idx) || idx < 0 || idx >= cardIds.length) {
            throw new RangeError(`set-card-state: index ${idx} out of range (0..${cardIds.length - 1})`);
          }
          cardId = cardIds[idx];
        }
        if (!cardIds.includes(cardId)) {
          throw new Error(`set-card-state: unknown cardId ${String(cardId)} (known: ${cardIds.join(', ')})`);
        }
        const stateKey = op.stateKey || op.state
          || (op.isDisabled && op.isSelected ? 'selected-disabled'
            : op.isDisabled ? 'disabled'
              : op.isSelected ? 'selected' : 'normal');
        const info = applyCardStateFieldsOnly(cardId, stateKey, op.rarity);
        const idx = cardIds.indexOf(cardId);
        const instId = cardInstanceIds[idx];
        let l2Delta = null;
        if (l2Bridge && instId) {
          const nextWidth = stateKey.includes('selected') ? '132px' : '120px';
          const res = l2Bridge.applyDelta(instId, [{ name: 'cardWidth', value: nextWidth }]);
          l2Delta = { kind: res.kind || null, ok: res.ok === true, kernelSteps: res.kernelSteps || 0 };
        }
        const entry = { cardId, stateKey, rarity: op.rarity || null, patchIndex: info.patchIdx, m49Ops: info.m49Ops, m49DirtyClassMask: info.m49DirtyClassMask, l2Delta };
        stateChangeLog.push(entry);
        return { op: type, ...entry };
      }
      if (type === 'innerHTML') {
        const hostId = op.hostId || 'hand-list';
        const html = String(op.html !== undefined ? op.html : '');
        stats.innerHtmlWrites += 1;
        const lastCommitted = lastWrittenHtmlByHost.get(hostId);
        if (lastCommitted === html) {
          stats.noopCount += 1;
          return { op: type, hostId, action: 'noop', reason: 'same-as-last-committed-html', enqueued: false, slotUpdateCount: 0, slotKinds: [] };
        }
        const descriptor = classifyForHost(hostId, html, op.templateId, op.fragmentSlotName);
        const out = {
          op: type,
          hostId,
          action: descriptor.action,
          reason: descriptor.reason || null,
          slotUpdateCount: descriptor.slotUpdates ? descriptor.slotUpdates.length : 0,
          slotKinds: descriptor.slotUpdates ? descriptor.slotUpdates.map((u) => u.kind) : [],
          enqueued: false,
        };
        if (descriptor.action === 'noop') {
          stats.noopCount += 1;
          return out;
        }
        if (descriptor.action === 'fallback-l3') stats.fallbackL3Count += 1;
        const items = hostSlotDataParser(html);
        lastWrittenHtmlByHost.set(hostId, html);
        pendingTargetsByHost.set(hostId, { items, html, sourceLabel: descriptor.action });
        pendingCommitQueue.enqueue(hostId, { ...descriptor, newHtml: html, html });
        domCoalescer.write({ id: hostId }, html);
        out.enqueued = true;
        out.pendingCountForHost = pendingCommitQueue.getPendingCount(hostId);
        return out;
      }
      if (type === 'scroll') {
        if (op.scrollTop !== undefined) scrollCoord.scrollTop = Number(op.scrollTop);
        else if (op.dy !== undefined) scrollCoord.scrollTop = scrollCoord.scrollTop + Number(op.dy);
        const beforeKernel = kernelStepCalls;
        const beforeScrollKernelDelta = scrollScheduler.metrics.kernelDeltaCalls || 0;
        if (op.flush !== false) scrollCoord.flushOrigin();
        const entry = {
          scrollTop: scrollCoord.scrollTop,
          kernelDeltaCalls: (scrollScheduler.metrics.kernelDeltaCalls || 0) - beforeScrollKernelDelta,
          kernelSteps: kernelStepCalls - beforeKernel,
        };
        scrollLog.push(entry);
        return { op: type, ...entry };
      }
      if (type === 'geometry-read') {
        const cardIdx = op.index !== undefined && op.index !== null ? op.index : 0;
        if (!Number.isInteger(cardIdx) || cardIdx < 0 || cardIdx >= scrollInstanceIds.length) {
          throw new RangeError(`geometry-read: index ${cardIdx} out of range (0..${scrollInstanceIds.length - 1})`);
        }
        const instanceId = op.instanceId || scrollInstanceIds[cardIdx];
        const prop = op.prop || op.api || 'getBoundingClientRect';
        const targetKey = op.target || `scroll-${cardIds[cardIdx]}`;

        const beforeGuardSync = syncReadGuard.syncFlushCount;
        const beforeSchedSync = l2Scheduler.metrics.syncFlushCount || 0;
        const beforeSchedKernelDelta = scrollScheduler.metrics.kernelDeltaCalls || 0;
        const beforeKernel = kernelStepCalls;
        const beforeDomCommit = stats.domCommitCalls;

        if (pendingCommitQueue.hasPending('hand-list')) pendingCommitQueue.flush('hand-list');
        domCoalescer.barrier(`geometry:${prop}`, { id: 'hand-list' });

        let value;
        if (prop === 'getBoundingClientRect') value = syncReadGuard.getBoundingClientRect({ instanceId });
        else if (typeof syncReadGuard[prop] === 'function') value = syncReadGuard[prop]({ instanceId });
        else value = syncReadGuard.getBoundingClientRect({ instanceId });

        if (typeof value === 'number') {
          const schedRect = scrollScheduler.getRect(instanceId, 0);
          const abs = absoluteRect(scrollHandles[cardIdx]);
          let expectedValue;
          if (prop === 'offsetWidth' || prop === 'clientWidth') expectedValue = schedRect.w;
          else if (prop === 'offsetHeight' || prop === 'clientHeight') expectedValue = schedRect.h;
          else if (prop === 'offsetLeft') expectedValue = schedRect.x;
          else if (prop === 'offsetTop') expectedValue = schedRect.y;
          else expectedValue = Number(value);
          const errorPx = Math.abs(Number(value) - Number(expectedValue));
          const guardSyncDelta = syncReadGuard.syncFlushCount - beforeGuardSync;
          const layoutDeltaFromGuard = (scrollScheduler.metrics.kernelDeltaCalls || 0) - beforeSchedKernelDelta;
          stats.layoutDeltaCalls += layoutDeltaFromGuard;
          frameStats.layoutDeltaCalls += layoutDeltaFromGuard;
          stats.kernelSteps += Math.max(0, kernelStepCalls - beforeKernel);
          frameStats.kernelSteps += Math.max(0, kernelStepCalls - beforeKernel);
          if (guardSyncDelta > 0) {
            stats.layoutFlushes += 1;
            frameStats.layoutFlushes += 1;
          }
          const entry = {
            op: type,
            prop,
            valueKind: 'number',
            value,
            expectedValue,
            errorPx,
            maxErrorPx: Number.isFinite(errorPx) ? errorPx : 0,
            rect: { x: schedRect.x, y: schedRect.y, w: schedRect.w, h: schedRect.h },
            absoluteRect: abs,
            scrollTop: scrollCoord.scrollTop,
            guardFlushed: guardSyncDelta > 0,
            guardSyncFlushDelta: guardSyncDelta,
            guardSyncFlushCount: syncReadGuard.syncFlushCount,
            schedulerSyncFlushDelta: (scrollScheduler.metrics.syncFlushCount || 0) - beforeSchedSync,
            layoutDeltaCallsDuringRead: layoutDeltaFromGuard,
            kernelStepsDuringRead: kernelStepCalls - beforeKernel,
            domCommitsTriggeredByPendingFlush: stats.domCommitCalls - beforeDomCommit,
          };
          geometryReadLog.push(entry);
          return entry;
        }
        const abs = absoluteRect(scrollHandles[cardIdx]);
        const rel = relativeRect(scrollHandles[cardIdx]);
        const childRect = scrollCoord.model.readChildRect(targetKey);
        const childRecord = scrollCoord.model._children.get(targetKey);
        const expectedScreenY = listOrigin.y + (childRecord ? childRecord.localY - scrollCoord.scrollTop : 0);
        const expectedScreenX = listOrigin.x + (childRecord ? childRecord.localX : 0);
        const errors = {
          guardVsAbsoluteRectX: Math.abs(value.x - abs.x0),
          guardVsAbsoluteRectY: Math.abs(value.y - abs.y0),
          absoluteRectVsFormulaX: Math.abs(abs.x0 - expectedScreenX),
          absoluteRectVsFormulaY: Math.abs(abs.y0 - expectedScreenY),
          absoluteRectVsChildModelY: Math.abs(abs.y0 - childRect.y),
        };
        const maxErrorPx = Math.max(...Object.values(errors));
        const guardSyncDelta = syncReadGuard.syncFlushCount - beforeGuardSync;
        const layoutDeltaFromGuard = (scrollScheduler.metrics.kernelDeltaCalls || 0) - beforeSchedKernelDelta;
        stats.layoutDeltaCalls += layoutDeltaFromGuard;
        frameStats.layoutDeltaCalls += layoutDeltaFromGuard;
        stats.kernelSteps += Math.max(0, kernelStepCalls - beforeKernel);
        frameStats.kernelSteps += Math.max(0, kernelStepCalls - beforeKernel);
        if (guardSyncDelta > 0) {
          stats.layoutFlushes += 1;
          frameStats.layoutFlushes += 1;
        }

        const entry = {
          op: type,
          prop,
          instanceId,
          targetKey,
          rect: { x: value.x, y: value.y, w: value.w ?? value.width, h: value.h ?? value.height },
          absoluteRect: abs,
          relativeRect: rel,
          childModelRect: childRect,
          expectedScreenX,
          expectedScreenY,
          scrollTop: scrollCoord.scrollTop,
          errors,
          maxErrorPx,
          guardFlushed: guardSyncDelta > 0,
          guardSyncFlushDelta: guardSyncDelta,
          guardSyncFlushCount: syncReadGuard.syncFlushCount,
          schedulerSyncFlushDelta: (scrollScheduler.metrics.syncFlushCount || 0) - beforeSchedSync,
          layoutDeltaCallsDuringRead: layoutDeltaFromGuard,
          kernelStepsDuringRead: kernelStepCalls - beforeKernel,
          domCommitsTriggeredByPendingFlush: stats.domCommitCalls - beforeDomCommit,
        };
        geometryReadLog.push(entry);
        return entry;
      }
      if (type === 'flush-layout') {
        return { op: type, ...syncLayoutFlushNow(op.reason || 'explicit') };
      }
      throw new Error(`applyWrite: unsupported op type ${String(type)}`);
    },

    flushFrame(frameOptions = {}) {
      const beforeDom = stats.domCommitCalls;
      const beforeReconcile = stats.reconcileCalls;
      const beforeLayoutDelta = stats.layoutDeltaCalls;
      const beforeKernel = stats.kernelSteps;
      const beforeFlush = stats.layoutFlushes;
      const beforeSub = stats.bufferSubDataCalls;
      const beforeBytes = stats.uploadedBytes;
      const beforeL1 = stats.l1Writes;
      const beforeDraws = stats.drawCalls;
      const beforeInstanced = stats.instancedDrawCommands;

      const commitResult = pendingCommitQueue.flush();
      domCoalescer.flush();
      stats.coalescedCommitsSaved += commitResult.coalescedCount || 0;

      if (frameOptions.flushLayout === true) syncLayoutFlushNow(frameOptions.reason || 'frame-flush');

      const drawInfo = frameOptions.draw === false ? { drawCalls: 0, instancedDrawCommands: 0 } : drawFrameWithGl();

      return {
        l1Writes: stats.l1Writes - beforeL1,
        layoutDeltaCalls: stats.layoutDeltaCalls - beforeLayoutDelta,
        kernelSteps: stats.kernelSteps - beforeKernel,
        layoutFlushes: stats.layoutFlushes - beforeFlush,
        domCommitCalls: stats.domCommitCalls - beforeDom,
        reconcileCalls: stats.reconcileCalls - beforeReconcile,
        drawCalls: stats.drawCalls - beforeDraws,
        bufferSubDataCalls: stats.bufferSubDataCalls - beforeSub,
        uploadedBytes: stats.uploadedBytes - beforeBytes,
        instancedDrawCommands: stats.instancedDrawCommands - beforeInstanced,
        coalescer: { flushedCount: commitResult.flushedCount, coalescedCount: commitResult.coalescedCount },
        cumulative: api.snapshotCounters(),
      };
    },

    commitUnmergedSequence(htmlWrites, hostId = 'hand-list') {
      if (!Array.isArray(htmlWrites)) throw new TypeError('commitUnmergedSequence: htmlWrites must be an array');
      const perWrite = [];
      const domCommitsBefore = stats.domCommitCalls;
      let totalDomOps = 0;
      let totalAttributeWrites = 0;
      let totalTextWrites = 0;
      for (let i = 0; i < htmlWrites.length; i += 1) {
        const html = htmlWrites[i];
        const committedNow = committedHtmlByHost.get(hostId) || '';
        if (committedNow === html) {
          perWrite.push({ index: i, action: 'noop', domOpCount: 0, textWrites: 0, stateWrites: 0, slotUpdateCount: 0, kinds: [] });
          continue;
        }
        const d = classifyForHost(hostId, html);
        const entry = commitFragmentToHost(hostId, d, html);
        const domOpCount = entry.domOpCount || 0;
        totalDomOps += domOpCount;
        totalAttributeWrites += entry.stateWrites || 0;
        totalTextWrites += entry.textWrites || 0;
        perWrite.push({
          index: i,
          action: d.action,
          path: entry.path || 'reconcile-bridge',
          domOpCount,
          textWrites: entry.textWrites || 0,
          stateWrites: entry.stateWrites || 0,
          slotUpdateCount: d.slotUpdates ? d.slotUpdates.length : 0,
          kinds: d.slotUpdates ? d.slotUpdates.map((u) => u.kind) : [],
        });
      }
      return {
        writes: htmlWrites.length,
        nonNoopWrites: perWrite.filter((item) => item.action !== 'noop').length,
        commits: stats.domCommitCalls - domCommitsBefore,
        totalDomOps,
        totalAttributeWrites,
        totalTextWrites,
        perWrite,
      };
    },
    clearPendingCommits() {
      pendingTargetsByHost.clear();
      pendingCommitQueue.clear();
      domCoalescer.flush();
    },

    getCommittedHtml(hostId = 'hand-list') {
      return committedHtmlByHost.get(hostId) || '';
    },

    getVirtualDomHtml(hostId = 'hand-list') {
      return (hostElementsById.get(hostId)?._children || []).map(serializeDomNode).join('');
    },

    fingerprintDom(hostId = 'hand-list') {
      const html = api.getVirtualDomHtml(hostId);
      return treeFingerprint(parseTemplate(html, { allowHtmlFragment: true }), { includeKey: false });
    },

    startCardColorTransition(cardIndex, targetColorRgba, durationMs = 120) {
      const laneOffset = (cardIndex % 3) * 4;
      const current = Array.from(transitionF32.subarray(laneOffset, laneOffset + 4));
      transitionManager.startProperty(
        transitionF32,
        laneOffset,
        current,
        targetColorRgba,
        { duration: durationMs, easing: 'linear', premul: true },
        transitionNowMs,
        { fromCurrent: true },
      );
      return transitionNowMs;
    },

    advanceTransitionsTo(targetTimeMs) {
      transitionNowMs = targetTimeMs;
      const dirty = transitionManager.tick(transitionNowMs);
      return { nowMs: transitionNowMs, dirtyCount: transitionManager.dirtyCount || 0, dirtyRanges: Array.from(dirty || []).slice(0, (transitionManager.dirtyCount || 0) * 2) };
    },

    currentCardColorTransition() {
      return Array.from(transitionF32.subarray(0, 4));
    },

    runM1PerfGateSnapshot(extra = {}) {
      const report = {
        milestone: 'M1',
        windowValid: true,
        exclusiveWindow: true,
        capabilities: { textRendering: false },
        frameMs: 20,
        kernelStep: 0,
        measureText: 0,
        hudL1: { slotJsMs: 0.05 },
        maxBoxDelta: 0,
        vsChrome: { paint: 0, blob: 0, inkMass: 0, ink: 0 },
        irVsOld: { deltaGt4: 0, maxDelta: 0 },
        glDraw: {
          battleNoBackdrop: drawFrameWithGl().drawCalls,
          battleTwoBackdrops: drawFrameWithGl().drawCalls,
          scrollPrebakedBackdrop: drawFrameWithGl().drawCalls,
          scrollLiveBackdrop: drawFrameWithGl().drawCalls,
        },
        scroll: { liveBackdrop: { drawMsMean: 0 }, prebakedBackdrop: { drawMsMean: 0 } },
        ...extra,
      };
      const only = extra.hudL1Only === false ? undefined : ['hud-l1-kernel-step', 'hud-l1-measure-text', 'hud-l1-slot-js-ms'];
      const opts = only ? { only } : {};
      const result = evaluateM1Gates(report, opts);
      return {
        overallPass: result.overallPass,
        gateSubsetPass: result.gateSubsetPass,
        partial: result.partial,
        passedCount: result.passedCount,
        failedCount: result.failedCount,
        note: 'M68 evaluateM1Gates 子集评估：windowValid/exclusiveWindow 设为 true 仅用于让门规则引擎按数值容差裁决本管线 Node 侧数据流子集，不代表 MS1 正式干净浏览器窗已达标（正式 windowValid 见闸 5）',
        gates: (result.gates || []).map((g) => ({
          gateId: g.gateId,
          status: g.status,
          pass: g.status === 'pass',
          value: g.value ?? g.actual ?? null,
          threshold: g.threshold ?? null,
          reason: g.reason || null,
        })),
      };
    },
  };

  function syncLayoutFlushNow(reason) {
    const beforeBridgeDelta = l2Bridge ? l2Bridge.metrics.deltaKernelCalls : 0;
    const beforeKernel = kernelStepCalls;
    l2Scheduler.flush(reason);
    const layoutDeltaCalls = l2Bridge ? l2Bridge.metrics.deltaKernelCalls - beforeBridgeDelta : 0;
    const kernelSteps = kernelStepCalls - beforeKernel;
    stats.layoutDeltaCalls += layoutDeltaCalls;
    frameStats.layoutDeltaCalls += layoutDeltaCalls;
    stats.kernelSteps += kernelSteps;
    frameStats.kernelSteps += kernelSteps;
    stats.layoutFlushes += 1;
    frameStats.layoutFlushes += 1;
    return { layoutDeltaCalls, kernelSteps };
  }

  return api;
}

function makeSlotDataParser() {
  return (html) => {
    const root = parseHtml(String(html || ''));
    const items = [];
    const textOf = (n) => (n && n.children ? n.children.filter((c) => c.type === 'text').map((c) => c.text || '').join('') : '');
    const walk = (n) => {
      if (n.tag === 'li') {
        const spans = (n.children || []).filter((c) => c.tag === 'span');
        items.push({
          id: String((n.attrs && n.attrs['data-key']) || `card-${items.length}`),
          cls: (n.classes || []).join(' '),
          cost: textOf(spans[0]),
          name: textOf(spans[1]),
        });
      }
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return items;
  };
}

export { mergeCommitDescriptors, VEC_FIELDS, absoluteRect, applySlotOps, parseSlotDataHelper as parseFragmentCardItems };
function parseSlotDataHelper(html) {
  return makeSlotDataParser()(html);
}
export default createMs1Pipeline;
