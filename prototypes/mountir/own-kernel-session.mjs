// mountIR own-kernel layout session (pure ESM, browser + Node, zero DOM / node:* dependencies).
// Connects a mountIR bundle + component instances to the real own Rust layout kernel via
// own-kernel-bridge.mjs.
//
// Authoritative model rule:
//   The bridge's incremental session model (bridge.getTreeModel(treeKey)) is the ONLY source of truth
//   for kernel node styles, positions, and non-L1 text. `this.tree` holds ONLY component/template
//   metadata maps (`compMeta`, `nodeMeta`) plus a synced read-only mirror of `nodes` for inspection.
//   - L1 text eligibility is evaluated LIVE on each updateSlot from the current bridge model node
//     style (width must be a concrete px length, whiteSpace must be 'nowrap', slot & meta isolation flags valid),
//     so switching width to 'auto' immediately routes to L2 kernel updateDelta, and restoring fixed px + nowrap
//     restores L1.
//   - Every text change (setTextByNodeKey, { nodes:[{text}] }, ops:SetText, L1/L2 updateSlot) keeps
//     runtime slot text (`record.slotText` + contentId) and `comp.textValues` and pool glyph AUX0 in sync.

import { MountIRKernelBridge } from './own-kernel-bridge.mjs';
import { createAuditKernelSessionSync } from '../../kernel/session.mjs';
import { createTextMeasurementProvider } from './font-metrics-provider.mjs';
import { computeTextSlotGeometry, computeProgressBox } from './draw-plan.mjs';
import { computeExpectedVecBoxes, compareLogicalBoxes } from './expected-boxes.mjs';
import { glyphSlotIndex } from './text-atlas.mjs';
import { normalizeBundle } from './template-compiler.mjs';
import { V_STRIDE } from './batch/instance-layout.mjs';

export const KERNEL_MODE_OWN_RUST = 'own-rust';

let GLOBAL_CONTROLLER_SEQ = 1;

function finite(v, fb = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fb;
}

function round6Ms(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0;
}

function perfNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** M270: empty controller mount sub-segment record (measurement only). */
export function emptyControllerMountSegments() {
  return {
    totalMs: 0,
    drawPlanMountMs: 0,
    expandComponentListMs: 0,
    bridgeLayoutFullMs: 0,
    mirrorSyncMs: 0,
    poolSyncMs: 0,
    applyKernelDrawListMs: 0,
    poolSyncExcludingApplyMs: 0,
    otherMs: 0,
    poolStatDrawItemCount: null,
    bridge: null,
  };
}

/** M270-R2: cached like the bridge estimator; the 2000-call loop runs once per process. */
let _controllerPerfNowOverheadMs = null;
export function estimateControllerPerfNowOverheadMs() {
  if (_controllerPerfNowOverheadMs !== null) return _controllerPerfNowOverheadMs;
  const n = 2000;
  const t0 = perfNow();
  for (let i = 0; i < n; i += 1) perfNow();
  const dt = perfNow() - t0;
  _controllerPerfNowOverheadMs = Number.isFinite(dt) && dt > 0 ? dt / n : 0;
  return _controllerPerfNowOverheadMs;
}

export function parseFixedPxWidth(rawWidth) {
  if (typeof rawWidth === 'number') {
    return Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : null;
  }
  if (typeof rawWidth !== 'string') return null;
  const s = rawWidth.trim();
  const len = s.length;
  if (len < 3 || s.charCodeAt(len - 2) !== 112 || s.charCodeAt(len - 1) !== 120) return null;
  let seenDot = false;
  for (let i = 0; i < len - 2; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 48 && code <= 57) continue;
    if (code === 46 && !seenDot && i > 0 && i < len - 3) { seenDot = true; continue; }
    return null;
  }
  const n = Number.parseFloat(s.slice(0, -2));
  return Number.isFinite(n) && n > 0 ? n : null;
}

const FIXED_WIDTH_CACHE = new Map();

function parseFixedPxWidthCached(rawWidth) {
  if (typeof rawWidth !== 'string') return parseFixedPxWidth(rawWidth);
  const cached = FIXED_WIDTH_CACHE.get(rawWidth);
  if (cached !== undefined) return cached;
  const parsed = parseFixedPxWidth(rawWidth);
  if (FIXED_WIDTH_CACHE.size < 4096) FIXED_WIDTH_CACHE.set(rawWidth, parsed);
  return parsed;
}

function styleHasExplicitFixedWidth(style) {
  if (!style || typeof style !== 'object') return false;
  return parseFixedPxWidthCached(style.width) !== null;
}

/**
 * Live L1 layout-isolation check from current kernel-model node style (no snapshot boolean dependency).
 */
export function isModelNodeStyleL1Eligible(style, meta, l1Enabled = true) {
  if (!l1Enabled || !meta || !meta.isText || meta.isolationEnabled === false) return false;
  if (styleHasExplicitFixedWidth(style) === false) return false;
  const ws = typeof style.whiteSpace === 'string' ? style.whiteSpace : String(style.whiteSpace || '');
  if (ws.length !== 6) return false;
  return (ws.charCodeAt(0) | 32) === 110
    && (ws.charCodeAt(1) | 32) === 111
    && (ws.charCodeAt(2) | 32) === 119
    && (ws.charCodeAt(3) | 32) === 114
    && (ws.charCodeAt(4) | 32) === 97
    && (ws.charCodeAt(5) | 32) === 112;
}

export function isTextNodeL1Eligible(compiledNode, textSlotDef, options = {}) {
  if (!textSlotDef || textSlotDef.type !== 'text') return false;
  if (compiledNode && compiledNode.prototypeTextBlock) return true;
  const layoutStyle = options.nodeLayoutStyle || {};
  const slotStyle = (layoutStyle.style || layoutStyle.textStyle || {});
  const isolatedFlag = layoutStyle.intrinsicWidthIsolation !== undefined
    ? layoutStyle.intrinsicWidthIsolation
    : (textSlotDef.intrinsicWidthIsolation !== false);
  if (!isolatedFlag || isolatedFlag === false) return false;
  if (layoutStyle.textWidthMode === 'auto' || layoutStyle.textWidthMode === 'intrinsic') return false;
  if (textSlotDef.layoutIsolation === false) return false;
  const fixedW = parseFixedPxWidth(slotStyle.width) || textSlotDef.fixedWidth || (compiledNode ? compiledNode.box[2] : 0);
  return Number.isFinite(fixedW) && fixedW > 0;
}

/**
 * Expands mountIR instancesData + compiled templates into a layout node tree for M71 kernel,
 * plus bookkeeping metadata per component and per logical node.
 */
const EMPTY_OVERRIDE = Object.freeze({});

export function expandComponentsToLayoutTree(componentsOrInstances, templatesByName, options = {}) {
  const viewport = options.viewport || { width: 390, height: 844, dpr: 1 };
  const rootKey = options.rootKey || '__mountir_root__';
  const l1ByDefault = options.l1ByDefault !== false;
  const layoutOverrides = options.layoutOverrides || {};

  const nodes = [];
  const compMeta = new Map();
  const nodeMeta = new Map();

  for (let ci = 0; ci < componentsOrInstances.length; ci += 1) {
    const item = componentsOrInstances[ci];
    const templateName = item.template || item.templateName || item.name;
    const compiled = item.compiled || (templatesByName && templatesByName[templateName]);
    if (!compiled) throw new Error(`expandComponentsToLayoutTree: unknown template '${templateName}'`);
    const compKey = String(item.key !== undefined ? item.key : `${templateName}#${ci}`);
    const ox = finite(item.x, 0);
    const oy = finite(item.y, 0);
    const compOverride = layoutOverrides[compKey] || EMPTY_OVERRIDE;
    const compStyle = {
      position: 'absolute',
      left: `${ox}px`,
      top: `${oy}px`,
      boxSizing: 'border-box',
      ...(compOverride.style || item.layoutStyle || EMPTY_OVERRIDE),
    };
    if (compStyle.width === undefined || compStyle.height === undefined) {
      let maxRight = 0;
      let maxBottom = 0;
      for (let i = 0; i < compiled.nodes.length; i += 1) {
        const box = compiled.nodes[i].box;
        const right = box[0] + box[2];
        const bottom = box[1] + box[3];
        if (right > maxRight) maxRight = right;
        if (bottom > maxBottom) maxBottom = bottom;
      }
      if (compStyle.width === undefined) compStyle.width = `${maxRight}px`;
      if (compStyle.height === undefined) compStyle.height = `${maxBottom}px`;
    }
    nodes.push({ key: compKey, parentKey: rootKey, order: ci, tag: 'section', style: compStyle, kindHint: 'component' });

    const cm = {
      key: compKey,
      templateName,
      compiled,
      originX: ox,
      originY: oy,
      kernelRootKey: compKey,
      childNodeKeys: [],
      slots: {},
    };

    for (let ni = 0; ni < compiled.nodes.length; ni += 1) {
      const node = compiled.nodes[ni];
      const nodeKey = `${compKey}::${node.id}`;
      const nOverride = (compOverride.nodes && compOverride.nodes[node.id]) || (layoutOverrides[nodeKey] || EMPTY_OVERRIDE);
      let textSlotDef = null;
      if (node.slots) {
        for (let si = 0; si < node.slots.length; si += 1) {
          if (node.slots[si].type === 'text') { textSlotDef = node.slots[si]; break; }
        }
      }
      const isText = node.kind === 'text';
      const nStyle = {};
      const positionOverride = nOverride.style && nOverride.style.position !== undefined ? nOverride.style.position : 'absolute';
      nStyle.position = positionOverride;
      if (positionOverride === 'absolute') {
        nStyle.left = `${node.box[0]}px`;
        nStyle.top = `${node.box[1]}px`;
      }

      let isolationEnabled = false;
      let l1Eligible = false;
      if (isText) {
        const slotOverrides = nOverride.slotOverrides;
        const slotDefForCheck = textSlotDef ? (slotOverrides ? { ...textSlotDef, ...slotOverrides } : textSlotDef) : null;
        isolationEnabled = l1ByDefault
          && nOverride.intrinsicWidthIsolation !== false
          && nOverride.textWidthMode !== 'auto'
          && nOverride.textWidthMode !== 'intrinsic'
          && isTextNodeL1Eligible(node, slotDefForCheck, { nodeLayoutStyle: { ...nOverride, intrinsicWidthIsolation: true } });

        nStyle.fontSize = `${node.fontSize || 16}px`;
        const lh = nOverride.lineHeight !== undefined ? nOverride.lineHeight : node.box[3];
        nStyle.lineHeight = `${lh}px`;
        nStyle.textAlign = node.align || 'center';
        if (isolationEnabled) {
          nStyle.width = `${node.box[2]}px`;
          nStyle.height = `${node.box[3]}px`;
          nStyle.whiteSpace = 'nowrap';
          nStyle.overflow = 'hidden';
        } else {
          if (nOverride.style && nOverride.style.width !== undefined) nStyle.width = nOverride.style.width;
          else if (nOverride.textWidthMode === 'fixed' || (nOverride.style && styleHasExplicitFixedWidth(nOverride.style))) {
            nStyle.width = (nOverride.style && nOverride.style.width) || `${node.box[2]}px`;
          }
          if (nOverride.style && nOverride.style.height !== undefined) nStyle.height = nOverride.style.height;
          if (nOverride.style && nOverride.style.whiteSpace) nStyle.whiteSpace = nOverride.style.whiteSpace;
          nStyle.flexShrink = nOverride.flexShrink !== undefined ? String(nOverride.flexShrink) : '0';
          nStyle.display = 'block';
        }
      } else {
        nStyle.width = `${node.box[2]}px`;
        nStyle.height = `${node.box[3]}px`;
        nStyle.flexShrink = '0';
      }

      const extraStyle = nOverride.style;
      if (extraStyle) {
        for (const k in extraStyle) {
          if (Object.prototype.hasOwnProperty.call(extraStyle, k) && extraStyle[k] !== undefined) nStyle[k] = extraStyle[k];
        }
      }

      const explicitFixedWidth = parseFixedPxWidthCached(nStyle.width);
      if (isText) {
        l1Eligible = isolationEnabled
          && explicitFixedWidth !== null
          && isModelNodeStyleL1Eligible(nStyle, { isText: true, isolationEnabled: true }, true);
      }

      const initText = textSlotDef
        ? (item.slots && item.slots[textSlotDef.name] !== undefined ? String(item.slots[textSlotDef.name]) : String(textSlotDef.initialValue !== undefined ? textSlotDef.initialValue : node.text || ''))
        : String(node.text || '');

      const entry = {
        key: nodeKey,
        parentKey: compKey,
        order: ni,
        tag: isText ? 'span' : 'div',
        style: nStyle,
        kindHint: isText ? 'text' : node.kind,
      };
      if (isText && initText.length > 0) entry.text = initText;
      nodes.push(entry);
      cm.childNodeKeys.push(nodeKey);

      nodeMeta.set(nodeKey, {
        nodeKey,
        compKey,
        nodeId: node.id,
        nodeIndex: ni,
        compiledNode: node,
        isText,
        isolationEnabled,
        l1Eligible,
        slotName: textSlotDef ? textSlotDef.name : null,
        fixedWidthPx: explicitFixedWidth,
      });
      if (textSlotDef) cm.slots[textSlotDef.name] = { slotName: textSlotDef.name, nodeKey, l1Eligible };
    }
    compMeta.set(compKey, cm);
  }

  const rootNode = {
    key: rootKey,
    parentKey: null,
    order: 0,
    tag: 'div',
    style: { position: 'relative', width: `${viewport.width}px`, height: `${viewport.height}px`, boxSizing: 'border-box', ...((options.rootStyle || {})) },
  };
  const allNodes = [rootNode, ...nodes];
  return { viewport: { ...viewport }, nodes: allNodes, rootKey, compMeta, nodeMeta };
}

function rectFromXywh(x, y, w, h) {
  return [x, y, x + w, y + h];
}

export class OwnRustKernelMountController {
  constructor({ bridge, bundle, runtime, drawPlan, glyphMetrics, viewport, options = {} }) {
    this.bridge = bridge;
    this.bundle = bundle;
    this.runtime = runtime;
    this.drawPlan = drawPlan;
    this.glyphMetrics = glyphMetrics;
    this.viewport = viewport || { width: 390, height: 844, dpr: 1 };
    this.options = options;
    this.l1Enabled = options.l1Enabled !== false;
    this.l1AdmissionMode = options.l1AdmissionMode || 'slot-isolation';
    this.textProvider = bridge.textProvider || options.textProvider || null;
    this.treeKey = options.treeKey || `mountir-page-${GLOBAL_CONTROLLER_SEQ++}`;
    this.tree = { viewport: { ...this.viewport }, rootKey: options.rootKey || '__mountir_root__', nodes: [], roots: [], nodesByKey: new Map(), compMeta: new Map(), nodeMeta: new Map() };
    this.compInstanceByKey = new Map();
    this._poolSyncPlanByComp = new WeakMap();
    this._poolSyncSkeletonByNodes = new WeakMap();
    this._poolSyncGlyphScratch = new Int32Array(64);
    this.lastKernelResult = null;
    this.lastPoolDirtyByteRanges = [];
    this.lastPoolFullRepack = false;
    this.lastMountSegments = null;
    this.lastApplyKernelDrawListMs = 0;
    this._disposed = false;
    this.logicalBoxOracleMode = false;
    this.state = {
      mountedOnce: false,
      l1AcceptedCount: 0,
      l1SkippedKernelCount: 0,
      l2TriggeredCount: 0,
      structureDeltaCount: 0,
      lastL1Reason: null,
      lastL2Reason: null,
    };
  }

  static async create({ kernelWasmBytes, exports: kernelExports, session, bundle, runtime, drawPlan, glyphMetrics, viewport, textProvider, textProviderOptions, fontBytes, fontShaperWasmBytes, baselineWasmBytes, ownsSession, options = {} }) {
    let tp = textProvider || null;
    if (!tp) {
      const tpOpts = textProviderOptions || (fontBytes && fontShaperWasmBytes ? { fontBytes, fontShaperWasmBytes } : null);
      if (tpOpts) tp = await createTextMeasurementProvider(tpOpts);
      else tp = createTextMeasurementProvider({ mode: 'synthetic' });
    }

    const normalized = (bundle && bundle.templates && Array.isArray(bundle.order)) ? bundle : normalizeBundle(bundle);
    const componentExpander = (list, expOpts) => {
      const expanded = expandComponentsToLayoutTree(list, normalized.templates, {
        viewport: (expOpts && expOpts.viewport) || viewport || { width: 390, height: 844, dpr: 1 },
        layoutOverrides: options.layoutOverrides,
        l1ByDefault: options.l1ByDefault !== false,
      });
      return { viewport: expanded.viewport, nodes: expanded.nodes };
    };

    const bridge = await MountIRKernelBridge.create({
      wasmBytes: kernelWasmBytes,
      exports: kernelExports,
      session,
      sessionOptions: options.sessionOptions,
      textProvider: tp,
      viewport: viewport || { width: 390, height: 844, dpr: 1 },
      baselineWasmBytes,
      componentExpander,
      ownsSession: ownsSession !== undefined ? ownsSession : (session ? false : true),
    });

    const ctrl = new OwnRustKernelMountController({
      bridge,
      bundle: normalized,
      runtime,
      drawPlan: drawPlan || null,
      glyphMetrics,
      viewport: viewport || { width: 390, height: 844, dpr: 1 },
      options: { ...options, textProvider: tp },
    });
    if (drawPlan) drawPlan.kernelController = ctrl;
    bridge.componentExpander = (list, expOpts) => {
      const expanded = expandComponentsToLayoutTree(list, ctrl.bundle.templates, {
        viewport: (expOpts && expOpts.viewport) || ctrl.viewport,
        layoutOverrides: ctrl.options.layoutOverrides,
        l1ByDefault: ctrl.options.l1ByDefault !== false,
      });
      return { viewport: expanded.viewport, nodes: expanded.nodes };
    };
    return ctrl;
  }

  /** Synchronous creation when kernel session/exports and textProvider are already available. */
  static createSync({ kernelSession, kernelExports, textProvider, bundle, runtime, drawPlan, glyphMetrics, viewport, ownsSession, options = {} }) {
    const tp = textProvider || createTextMeasurementProvider({ mode: 'synthetic' });
    const normalized = (bundle && bundle.templates && Array.isArray(bundle.order)) ? bundle : normalizeBundle(bundle);
    const session = kernelSession || createAuditKernelSessionSync(kernelExports);
    const effectiveOwnsSession = ownsSession !== undefined ? Boolean(ownsSession) : !kernelSession;
    const bridge = new MountIRKernelBridge({
      session,
      textProvider: tp,
      viewport: viewport || { width: 390, height: 844, dpr: 1 },
      ownsSession: effectiveOwnsSession,
    });
    const ctrl = new OwnRustKernelMountController({
      bridge,
      bundle: normalized,
      runtime,
      drawPlan: drawPlan || null,
      glyphMetrics,
      viewport: viewport || { width: 390, height: 844, dpr: 1 },
      options: { ...options, textProvider: tp },
    });
    if (drawPlan) drawPlan.kernelController = ctrl;
    bridge.componentExpander = (list, expOpts) => {
      const expanded = expandComponentsToLayoutTree(list, ctrl.bundle.templates, {
        viewport: (expOpts && expOpts.viewport) || ctrl.viewport,
        layoutOverrides: ctrl.options.layoutOverrides,
        l1ByDefault: ctrl.options.l1ByDefault !== false,
      });
      return { viewport: expanded.viewport, nodes: expanded.nodes };
    };
    return ctrl;
  }

  _expandComponentList(list, vp) {
    const expanded = expandComponentsToLayoutTree(list, this.bundle.templates, {
      viewport: vp,
      layoutOverrides: this.options.layoutOverrides,
      l1ByDefault: this.options.l1ByDefault !== false,
    });
    this.tree.viewport = expanded.viewport;
    this.tree.rootKey = expanded.rootKey;
    this.tree.compMeta = expanded.compMeta;
    this.tree.nodeMeta = expanded.nodeMeta;
    this.tree.nodes = expanded.nodes;
    return { viewport: expanded.viewport, nodes: expanded.nodes };
  }

  _bridgeModel() {
    const m = typeof this.bridge.getTreeModelRef === 'function'
      ? this.bridge.getTreeModelRef(this.treeKey)
      : this.bridge.getTreeModel(this.treeKey);
    return m;
  }

  _syncLocalMirrorFromBridge() {
    const model = this._bridgeModel();
    if (!model) return;
    this.tree.viewport = model.viewport;
    this.tree.nodesByKey = model.byKey;
    this.tree.nodes = model.nodes;
    this.tree.roots = model.roots;
    for (const [key, meta] of this.tree.nodeMeta) {
      const mn = model.byKey.get(key);
      if (mn && meta.isText) {
        meta.l1Eligible = isModelNodeStyleL1Eligible(mn.style, meta, this.l1Enabled);
        meta.fixedWidthPx = parseFixedPxWidthCached(mn.style.width);
      }
    }
  }

  /**
   * Snapshot of current tree for inspection. Derived from the authoritative bridge model,
   * with slot text values synced (never overwrites non-slot model text with stale defaults).
   */
  buildCurrentLayoutTree() {
    const model = this._bridgeModel();
    if (!model) {
      const items = this.drawPlan.components.map((comp) => ({
        template: comp.templateName,
        key: comp.key,
        x: comp.placement.x,
        y: comp.placement.y,
        slots: Object.fromEntries(comp.textValues),
      }));
      const expanded = expandComponentsToLayoutTree(items, this.bundle.templates, { viewport: this.viewport });
      return { viewport: expanded.viewport, nodes: expanded.nodes };
    }
    const nodes = model.nodes.map((n) => {
      const meta = this.tree.nodeMeta.get(n.key);
      if (!meta || !meta.isText || !meta.slotName) return n;
      const comp = this.drawPlan.handlesByKey.get(meta.compKey);
      const curText = comp && comp.textValues.get(meta.slotName);
      if (typeof curText !== 'string' || n.text === curText) return n;
      const c = { ...n, style: { ...n.style }, text: curText };
      if (c.textBundle && c.textBundle.text !== curText) c.textBundle = undefined;
      return c;
    });
    return { viewport: model.viewport, nodes };
  }

  attachTo({ bundle, runtime, drawPlan, glyphMetrics, viewport }) {
    if (bundle) this.bundle = bundle;
    if (runtime) this.runtime = runtime;
    if (glyphMetrics) this.glyphMetrics = glyphMetrics;
    if (viewport) this.viewport = viewport;
    if (drawPlan) {
      this.drawPlan = drawPlan;
      drawPlan.kernelController = this;
    }
    this.compInstanceByKey.clear();
    this._poolSyncPlanByComp = new WeakMap();
    this._poolSyncSkeletonByNodes = new WeakMap();
    this.lastKernelResult = null;
    return this;
  }

  mount(instancesData, mountOptions = {}) {
    this._assertNotDisposed();
    const seg = emptyControllerMountSegments();
    const tStart = perfNow();
    const vp = mountOptions.width && mountOptions.height
      ? { width: mountOptions.width, height: mountOptions.height, dpr: mountOptions.dpr || 1 }
      : this.viewport;
    this.viewport = vp;
    // If mounting on a bridge whose session already had this controller's previous tree, dispose it first.
    if (this.bridge.hasTree(this.treeKey)) {
      this.bridge.dispose(this.treeKey);
    }
    const tDraw0 = perfNow();
    const mounted = this.drawPlan.mount(instancesData, { deferPoolPacking: true });
    seg.drawPlanMountMs = round6Ms(perfNow() - tDraw0);
    for (const item of instancesData) {
      const key = String(item.key !== undefined ? item.key : `${item.template || item.templateName || item.name}#0`);
      const comp = this.drawPlan.handlesByKey.get(key);
      if (comp) {
        this.compInstanceByKey.set(key, item);
        for (const sd of comp.compiled.slots) {
          if (sd.type === 'text' && !comp.textValues.has(sd.name)) comp.textValues.set(sd.name, String(sd.initialValue || ''));
        }
      }
    }
    const tExpand0 = perfNow();
    const expandedLayout = this._expandComponentList(instancesData, vp);
    seg.expandComponentListMs = round6Ms(perfNow() - tExpand0);

    const tBridge0 = perfNow();
    const res = this.bridge.layoutFull(this.treeKey, expandedLayout, { viewport: vp });
    seg.bridgeLayoutFullMs = round6Ms(perfNow() - tBridge0);
    // M270-R3: copy the bridge segment at source. getTreeModel() backfills cloneMs into the
    // live res.timingSegments object; aliasing it here would let a later clone rewrite this
    // controller's lastMountSegments bridge record (and the mountTiming snapshot derived
    // from it) after mount() returns.
    const bridgeSegments = res && res.timingSegments ? res.timingSegments : (this.bridge.lastLayoutFullSegments || null);
    seg.bridge = bridgeSegments ? { ...bridgeSegments } : null;
    this.lastKernelResult = res;
    this.state.mountedOnce = true;
    const tMirror0 = perfNow();
    this._syncLocalMirrorFromBridge();
    seg.mirrorSyncMs = round6Ms(perfNow() - tMirror0);
    const tPool0 = perfNow();
    const poolSyncResult = this._syncPoolFromKernel(res, { fullUpload: true });
    seg.poolSyncMs = round6Ms(perfNow() - tPool0);
    seg.totalMs = round6Ms(perfNow() - tStart);
    seg.applyKernelDrawListMs = typeof this.lastApplyKernelDrawListMs === 'number' ? this.lastApplyKernelDrawListMs : 0;
    seg.poolSyncExcludingApplyMs = Math.max(0, round6Ms(seg.poolSyncMs - seg.applyKernelDrawListMs));
    seg.otherMs = Math.max(0, round6Ms(seg.totalMs - seg.drawPlanMountMs - seg.expandComponentListMs - seg.bridgeLayoutFullMs - seg.mirrorSyncMs - seg.poolSyncMs));
    seg.poolStatDrawItemCount = poolSyncResult && typeof poolSyncResult.drawItemCount === 'number' ? poolSyncResult.drawItemCount : null;
    this.lastMountSegments = seg;
    return mounted;
  }

  _nodeEntryInTree(nodeKey) {
    const model = this._bridgeModel();
    return model && model.byKey ? model.byKey.get(nodeKey) || null : null;
  }

  _internContentId(text) {
    let contentId = this.runtime.contentIntern.get(text);
    if (contentId === undefined) {
      contentId = this.runtime.nextContentId;
      this.runtime.nextContentId += 1;
      this.runtime.contentIntern.set(text, contentId);
    }
    return contentId;
  }

  _writeRuntimeSlotText(comp, slotName, text, options = {}) {
    const rtTpl = this.runtime.registry.get(comp.templateId);
    const rtSlot = rtTpl.slotMap.get(slotName);
    if (!rtSlot) return false;
    const record = this.runtime.store._requireRecord(comp.handle);
    const prevText = record.slotText[rtSlot.index];
    if (prevText === text && record.views.u32[rtSlot.contentFieldIndex] !== undefined) {
      comp.textValues.set(slotName, text);
      return false;
    }
    const contentId = this._internContentId(text);
    record.views.u32[rtSlot.contentFieldIndex] = contentId;
    record.slotText[rtSlot.index] = text;
    comp.textValues.set(slotName, text);
    const u32Base = rtTpl.regions.u32.base + rtSlot.contentFieldOffset;
    record.dirty.addFieldRange(u32Base, u32Base + 4);
    if (options.recordMetrics !== false) this.runtime.metrics.recordSlotWrite(1);
    return true;
  }

  _capturePoolDirtySnapshot() {
    const ranges = [];
    const offsets = this.drawPlan.dirtyOffsets;
    const lengths = this.drawPlan.dirtyLengths;
    for (let i = 0; i < this.drawPlan.dirtyCount; i += 1) {
      ranges.push({ start: offsets[i], end: offsets[i] + lengths[i] });
    }
    this.lastPoolDirtyByteRanges = ranges;
    this.lastPoolFullRepack = Boolean(this.drawPlan.pool.fullRepack);
  }

  // M287: per-component sync plan cache. A plan captures only mount-invariant facts
  // (node order/slot-def identity, binding objects, meta slot names, template rect
  // field indexes); every rect/text/progress value is read live on each sync, so a
  // structural patch that mounts new components simply builds fresh plans.
  // M322: the template-invariant skeleton (per-node slotDef scan + rect field
  // indexes) is built once per compiled.nodes array identity and shared by every
  // instance of that template; only the per-instance fields (nodeKey prefix,
  // binding object, meta slot name) are resolved per component. No boot/template
  // prewarm: the skeleton is built lazily on first sync of each template.
  _poolSyncSkeletonFor(comp) {
    const compiledNodes = comp.compiled.nodes;
    let skeleton = this._poolSyncSkeletonByNodes.get(compiledNodes);
    if (skeleton && skeleton.templateId === comp.templateId) return skeleton;
    const nodeCount = compiledNodes.length;
    const slotDefs = new Array(nodeCount);
    const slotNames = new Array(nodeCount);
    for (let ni = 0; ni < nodeCount; ni += 1) {
      const n = compiledNodes[ni];
      let slotDef = null;
      if (n.slots) {
        const wanted = n.kind === 'progress' ? 'progress' : 'text';
        for (let si = 0; si < n.slots.length; si += 1) {
          if (n.slots[si].type === wanted) { slotDef = n.slots[si]; break; }
        }
      }
      slotDefs[ni] = slotDef;
      slotNames[ni] = slotDef ? slotDef.name : null;
    }
    const rectIdx = this._resolvePoolSyncRectIdx(comp);
    skeleton = { compiledNodes, templateId: comp.templateId, slotDefs, slotNames, rectIdx };
    this._poolSyncSkeletonByNodes.set(compiledNodes, skeleton);
    return skeleton;
  }

  // Resolves the conventional rect.x0/y0/x1/y1 f32 field indexes for one
  // component handle, or null on any shape mismatch / stale handle (the
  // caller then falls back to per-field writeField). Extracted verbatim
  // from the pre-M322 per-component plan build.
  _resolvePoolSyncRectIdx(comp) {
    try {
      const record = this.runtime.store._requireRecord(comp.handle);
      const fieldMap = record.template.fieldMap;
      const fx0 = fieldMap.get('rect.x0');
      const fy0 = fieldMap.get('rect.y0');
      const fx1 = fieldMap.get('rect.x1');
      const fy1 = fieldMap.get('rect.y1');
      if (record.template === (this.runtime.registry.get(comp.templateId))
        && fx0 && fy0 && fx1 && fy1
        && fx0.type === 'f32' && fy0.type === 'f32' && fx1.type === 'f32' && fy1.type === 'f32'
        && Number.isInteger(fx0.index) && Number.isInteger(fy0.index)
        && Number.isInteger(fx1.index) && Number.isInteger(fy1.index)) {
        return [fx0.index, fy0.index, fx1.index, fy1.index];
      }
    } catch { /* fall through to null */ }
    return null;
  }

  _poolSyncPlanFor(comp) {
    const cached = this._poolSyncPlanByComp.get(comp);
    const compiledNodes = comp.compiled.nodes;
    if (cached && cached.compiledNodes === compiledNodes && cached.bindings === comp.bindings && cached.drawPlan === this.drawPlan) return cached;
    const skeleton = this._poolSyncSkeletonFor(comp);
    const compKey = comp.key;
    const nodeMeta = this.tree.nodeMeta;
    const bindings = comp.bindings;
    const steps = new Array(compiledNodes.length);
    for (let ni = 0; ni < compiledNodes.length; ni += 1) {
      const n = compiledNodes[ni];
      const slotDef = skeleton.slotDefs[ni];
      const nodeKey = `${compKey}::${n.id}`;
      // M445: nodes without a slotDef do not consult nodeMeta. Their
      // meta.slotName is null for every real compiled node, and metaSlotName
      // is only consumed by text steps, which always carry a slotDef.
      let metaSlotName = null;
      if (slotDef !== null) {
        const meta = nodeMeta.get(nodeKey);
        if (meta && meta.slotName) metaSlotName = meta.slotName;
      }
      steps[ni] = {
        node: n,
        nodeId: n.id,
        nodeKey,
        kind: n.kind,
        slotDef,
        slotName: skeleton.slotNames[ni],
        binding: slotDef ? bindings.get(slotDef.name) : undefined,
        metaSlotName,
      };
    }
    // A null skeleton rectIdx (shape mismatch or a stale first handle) keeps
    // the pre-M322 per-component resolution, so one bad handle cannot poison
    // healthy same-template instances; non-null indexes are template facts.
    // M322-R2: a skeleton resolved for a different templateId (only possible
    // when two templates alias one compiled.nodes array), or a handle mounted
    // from a different template than comp.templateId, must not donate its
    // rectIdx either — resolve per component, like base (which yields null
    // for a mismatched handle). The handle check reads the frozen handle's
    // own templateId, so the healthy fast path pays no _requireRecord call.
    let reuseSkeletonRect = skeleton.rectIdx !== null && skeleton.templateId === comp.templateId;
    if (reuseSkeletonRect) {
      try {
        reuseSkeletonRect = Boolean(comp.handle) && comp.handle.templateId === comp.templateId;
      } catch { reuseSkeletonRect = false; }
    }
    const rectIdx = reuseSkeletonRect ? skeleton.rectIdx : this._resolvePoolSyncRectIdx(comp);
    const plan = { compiledNodes, bindings: comp.bindings, drawPlan: this.drawPlan, steps, rectIdx };
    this._poolSyncPlanByComp.set(comp, plan);
    return plan;
  }

  // M287 fast path: write the four conventional rect fields directly, byte-equivalent
  // to writeField (Math.fround normalize + one addFieldRange per CHANGED field,
  // same blockOffset ranges). Falls back to writeField on any shape mismatch or
  // non-finite value so error semantics stay identical to the old path.
  _writeCompRectFast(plan, comp, x0, y0, x1, y1) {
    const idx = plan.rectIdx;
    if (!idx) return false;
    if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return false;
    const v0 = Math.fround(x0);
    const v1 = Math.fround(y0);
    const v2 = Math.fround(x1);
    const v3 = Math.fround(y1);
    if (!Number.isFinite(v0) || !Number.isFinite(v1) || !Number.isFinite(v2) || !Number.isFinite(v3)) return false;
    const record = this.runtime.store._requireRecord(comp.handle);
    // M322-R2: the cached indexes belong to the handle's own template; a
    // mismatched handle (only reachable by hand-pairing one template's
    // compiled nodes with another instance's handle) falls back to
    // writeField, which resolves fields on the handle's record — base parity.
    if (record.templateId !== comp.templateId) return false;
    const view = record.views.f32;
    const base = record.template.regions.f32.base;
    const dirty = record.dirty;
    if (!Object.is(view[idx[0]], v0)) { view[idx[0]] = v0; dirty.addFieldRange(base + idx[0] * 4, base + idx[0] * 4 + 4); }
    if (!Object.is(view[idx[1]], v1)) { view[idx[1]] = v1; dirty.addFieldRange(base + idx[1] * 4, base + idx[1] * 4 + 4); }
    if (!Object.is(view[idx[2]], v2)) { view[idx[2]] = v2; dirty.addFieldRange(base + idx[2] * 4, base + idx[2] * 4 + 4); }
    if (!Object.is(view[idx[3]], v3)) { view[idx[3]] = v3; dirty.addFieldRange(base + idx[3] * 4, base + idx[3] * 4 + 4); }
    return true;
  }

  _syncPoolFromKernel(kernelResult, options = {}) {
    if (!this.drawPlan) return null;
    const rects = kernelResult.rects;
    const drawItems = new Array(512);
    let drawItemCount = 0;
    const glyphMetrics = this.glyphMetrics;
    let fontSize = 0;
    let cellW = 0;
    let cellH = 0;
    let metricsRead = false;
    const modelByKey = kernelResult.model && kernelResult.model.byKey ? kernelResult.model.byKey : null;
    const components = this.drawPlan.components;
    const compItemCounts = new Int32Array(components.length);
    let scratch = this._poolSyncGlyphScratch;

    for (let ci = 0; ci < components.length; ci += 1) {
      const comp = components[ci];
      const compKey = comp.key;
      const cm = this.tree.compMeta.get(compKey);
      if (!cm) continue;
      const rootBoxEntry = rects.get(compKey);
      if (!rootBoxEntry) continue;
      const itemStart = drawItemCount;
      const compScreenX = rootBoxEntry.x;
      const compScreenY = rootBoxEntry.y;
      comp.placement.x = compScreenX;
      comp.placement.y = compScreenY;
      const plan = this._poolSyncPlanFor(comp);
      if (!this._writeCompRectFast(plan, comp, compScreenX, compScreenY, compScreenX + rootBoxEntry.w, compScreenY + rootBoxEntry.h)) {
        const store = this.runtime.store;
        store.writeField(comp.handle, 'rect.x0', compScreenX);
        store.writeField(comp.handle, 'rect.y0', compScreenY);
        store.writeField(comp.handle, 'rect.x1', compScreenX + rootBoxEntry.w);
        store.writeField(comp.handle, 'rect.y1', compScreenY + rootBoxEntry.h);
      }

      const bindings = comp.bindings;
      const textValues = comp.textValues;
      const progressValues = comp.progressValues;
      const steps = plan.steps;
      for (let ni = 0; ni < steps.length; ni += 1) {
        const step = steps[ni];
        const b = rects.get(step.nodeKey);
        if (!b) continue;
        const n = step.node;
        const localX = b.x - compScreenX;
        const localY = b.y - compScreenY;
        const bw = b.w;
        const bh = b.h;
        const kind = step.kind;
        // M445: only slot-bearing drawItems (progress/text) carry a kernelBox;
        // vector items keep the uniform key with null instead of allocating a
        // per-node box that no consumer reads (211 -> 61 boxes on the preset scene).
        const localBox = kind === 'progress' || kind === 'text' ? [localX, localY, bw, bh] : null;

        if (kind === 'progress') {
          const slotDef = step.slotDef;
          if (slotDef) {
            const progressBinding = step.binding || bindings.get(slotDef.name);
            if (progressBinding) progressBinding.kernelBox = localBox;
          }
          const prog = progressValues && slotDef && progressValues.has(slotDef.name) ? progressValues.get(slotDef.name) : n.initialProgress;
          const trackR = [localX, localY, localX + bw, localY + bh];
          const fillLocal = computeProgressBox(n, prog, localBox);
          const opacity = n.opacity;
          if (drawItemCount + 2 > drawItems.length) drawItems.length = drawItems.length * 2 + 2;
          // M287: uniform field set/order (quadIndex/glyphIndex/active present but
          // undefined for non-glyph items) so every drawItem shares one hidden class;
          // applyKernelDrawList only reads kindLabel/localRect/node/opacity fields.
          drawItems[drawItemCount++] = { compKey, nodeId: step.nodeId, node: n, kindLabel: 'track', kind: 'track', quadIndex: undefined, glyphIndex: undefined, active: undefined, localRect: trackR, rect: trackR, opacity, baseOpacity: opacity, kernelBox: localBox };
          drawItems[drawItemCount++] = { compKey, nodeId: step.nodeId, node: n, kindLabel: 'fill', kind: 'fill', quadIndex: undefined, glyphIndex: undefined, active: undefined, localRect: fillLocal, rect: fillLocal, opacity, baseOpacity: opacity, kernelBox: localBox };
        } else if (kind === 'text') {
          const slotDef = step.slotDef;
          let binding = step.binding;
          if (binding === undefined && slotDef) binding = bindings.get(slotDef.name);
          if (binding) binding.kernelBox = localBox;
          if (n.prototypeTextBlock) {
            const r = [localX, localY, localX + bw, localY + bh];
            const dimmed = n.opacity * 0.55;
            if (drawItemCount + 1 > drawItems.length) drawItems.length = drawItems.length * 2 + 2;
            drawItems[drawItemCount++] = { compKey, nodeId: step.nodeId, node: n, kindLabel: 'prototypeTextBlock', kind: undefined, quadIndex: undefined, glyphIndex: undefined, active: undefined, localRect: r, rect: r, opacity: dimmed, baseOpacity: dimmed, kernelBox: localBox };
          } else {
            // M287: computeTextSlotGeometry scalars inlined (arithmetic copied verbatim
            // from draw-plan.mjs; the Int32Array xs table is unused by this consumer).
            // Metrics are read lazily on the first glyph node so a scene without
            // prototype-excluded text keeps the old evaluation order (no read at all).
            if (!metricsRead) {
              metricsRead = true;
              fontSize = glyphMetrics.fontSize;
              cellW = glyphMetrics.cellW;
              cellH = glyphMetrics.cellH;
            }
            const maxChars = n.maxChars || 1;
            const scale = n.fontSize / fontSize;
            const quadW = Math.round(cellW * scale);
            const quadH = Math.round(cellH * scale);
            const requestedStepX = Math.round(n.charAdvance !== undefined ? n.charAdvance : (n.advanceEm || 0.6) * n.fontSize);
            const stepX = Math.max(requestedStepX, quadW);
            let baseX;
            if (n.align === 'right') baseX = localX + bw - (stepX * (maxChars - 1) + quadW);
            else if (n.align === 'center') baseX = localX + (bw - (stepX * (maxChars - 1) + quadW)) / 2;
            else baseX = localX;
            baseX = Math.round(baseX);
            const startY = Math.round(localY + (bh - quadH) / 2);
            // M445: single textValues.get instead of has+get. `resolved` keeps
            // the old has+get branch semantics when a key is stored as
            // undefined (present key skips the metadata fallback; missing key
            // falls through to it), so lookups stay byte-equivalent.
            let curText;
            let resolved = false;
            if (binding && slotDef) {
              curText = textValues.get(slotDef.name);
              resolved = curText !== undefined || textValues.has(slotDef.name);
            }
            if (!resolved && slotDef) {
              const metaSlotName = step.metaSlotName;
              if (!metaSlotName) {
                const meta = this.tree.nodeMeta.get(step.nodeKey);
                if (meta && meta.slotName) curText = textValues.get(meta.slotName);
              } else {
                curText = textValues.get(metaSlotName);
              }
            }
            if (curText === undefined && modelByKey) {
              const modelNode = modelByKey.get(step.nodeKey);
              if (modelNode && modelNode.text !== undefined) curText = modelNode.text;
            }
            if (curText === undefined) curText = n.text;
            const str = typeof curText === 'string' ? curText : String(curText || '');
            if (maxChars > scratch.length) {
              scratch = new Int32Array(Math.max(64, maxChars));
              this._poolSyncGlyphScratch = scratch;
            }
            let codesLen = 0;
            for (let i = 0; i < str.length && codesLen < maxChars; i += 1) {
              const gi = glyphSlotIndex(str.charCodeAt(i));
              if (gi >= 0) scratch[codesLen++] = gi;
            }
            const opacity = n.opacity;
            if (drawItemCount + maxChars > drawItems.length) drawItems.length = Math.max(drawItems.length * 2 + 2, drawItemCount + maxChars);
            for (let q = 0; q < maxChars; q += 1) {
              const gx = baseX + q * stepX;
              const active = q < codesLen;
              const quadRect = [gx, startY, gx + quadW, startY + quadH];
              drawItems[drawItemCount++] = {
                compKey,
                nodeId: step.nodeId,
                node: n,
                kindLabel: 'glyph',
                kind: 'glyph',
                quadIndex: q,
                glyphIndex: active ? scratch[q] : -1,
                active,
                localRect: quadRect,
                rect: quadRect,
                opacity,
                baseOpacity: opacity,
                kernelBox: localBox,
              };
            }
          }
        } else {
          const r = [localX, localY, localX + bw, localY + bh];
          const label = kind === 'ring' ? 'ring' : (kind === 'gradient' ? 'gradient' : 'rect');
          if (drawItemCount + 1 > drawItems.length) drawItems.length = drawItems.length * 2 + 2;
          drawItems[drawItemCount++] = { compKey, nodeId: step.nodeId, node: n, kindLabel: label, kind, quadIndex: undefined, glyphIndex: undefined, active: undefined, localRect: r, rect: r, opacity: n.opacity, baseOpacity: n.opacity, kernelBox: null };
        }
      }
      compItemCounts[ci] = drawItemCount - itemStart;
    }

    drawItems.length = drawItemCount;
    const tApply0 = perfNow();
    const stats = this.drawPlan.applyKernelDrawList(drawItems, options, compItemCounts);
    const applyMs = round6Ms(perfNow() - tApply0);
    this.lastApplyKernelDrawListMs = applyMs;
    this._capturePoolDirtySnapshot();
    return { stats, drawItemCount, applyKernelDrawListMs: applyMs };
  }

  _resolveComp(handleOrKey) {
    return this.drawPlan._resolveComponent(handleOrKey);
  }

  _admissionForTextUpdate(comp, binding, value) {
    const nodeKey = `${comp.key}::${binding.node.id}`;
    const meta = this.tree.nodeMeta.get(nodeKey);
    const modelNode = this._nodeEntryInTree(nodeKey);
    const style = (modelNode && modelNode.style) || {};
    const fixedW = binding.node.box[2];
    const fontSize = parseFloat(style.fontSize) > 0 ? parseFloat(style.fontSize) : (binding.node.fontSize || 20);

    if (!this.l1Enabled) {
      return { allowed: false, tier: 2, reason: 'l1-disabled', fixedW, naturalWidth: NaN };
    }
    const rtTpl = this.runtime.registry.get(comp.templateId);
    const rtSlot = rtTpl.slotMap.get(binding.name);
    if (!rtSlot || rtSlot.intrinsicWidthIsolation !== true) {
      if (meta) meta.l1Eligible = false;
      return { allowed: false, tier: 2, reason: 'intrinsic-width-not-isolated', fixedW, naturalWidth: NaN };
    }
    if (!meta || meta.isolationEnabled === false) {
      if (meta) meta.l1Eligible = false;
      return { allowed: false, tier: 2, reason: 'intrinsic-width-not-isolated', fixedW, naturalWidth: NaN };
    }

    // LIVE style check against the authoritative bridge model (never a mount-time snapshot boolean):
    // width must be a concrete px length (no 'auto', undefined, %, etc.) and whiteSpace must be 'nowrap'.
    const fixedPx = parseFixedPxWidthCached(style.width);
    if (fixedPx === null) {
      meta.l1Eligible = false;
      return { allowed: false, tier: 2, reason: 'kernel-node-width-not-fixed', fixedW, naturalWidth: NaN };
    }
    if (String(style.whiteSpace || '').toLowerCase() !== 'nowrap') {
      meta.l1Eligible = false;
      return { allowed: false, tier: 2, reason: 'kernel-node-white-space-not-nowrap', fixedW, naturalWidth: NaN };
    }
    meta.l1Eligible = true;

    const lineHeightPx = parseFloat(style.height) > 0 ? parseFloat(style.height) : binding.node.box[3];
    if (this.textProvider && typeof this.textProvider.measureForSlot === 'function') {
      const m = this.textProvider.measureForSlot(value, {
        fontSize,
        lineHeight: lineHeightPx,
        fixedWidth: fixedPx,
        intrinsicWidthIsolation: true,
        whiteSpace: 'nowrap',
        textAlign: style.textAlign || binding.node.align || 'left',
      });
      const layoutSafe = m.tier === 1 && m.lineCount <= 1;
      return {
        allowed: layoutSafe,
        tier: layoutSafe ? 1 : 2,
        reason: layoutSafe ? 'ok' : (m.lineCount > 1 ? 'text-wraps-lines' : m.reason),
        naturalWidth: m.naturalWidth,
        penWidth: m.penWidth,
        advances: m.advances,
        fontMetrics: m.fontMetrics,
        textMetrics: m.textMetrics,
        fixedW: fixedPx,
        measured: m,
      };
    }

    let sum = 0;
    for (const ch of value) sum += this.textProvider ? this.textProvider.advanceFor(ch.codePointAt(0)) : (glyphSlotIndex(ch.charCodeAt(0)) >= 0 ? fontSize * 0.6 : fontSize);
    return { allowed: true, tier: 1, reason: 'ok', naturalWidth: sum, fixedW: fixedPx };
  }

  _updateL1VisualOnly(comp, binding, value, admission) {
    const handle = comp.handle;
    const rtSlot = this.runtime.registry.get(comp.templateId).slotMap.get(binding.name);
    const record = this.runtime.store._requireRecord(handle);
    const views = record.views;

    const contentId = this._internContentId(value);
    const prevText = record.slotText[rtSlot.index];
    const isSame = prevText === value;
    views.u32[rtSlot.contentFieldIndex] = contentId;
    if (admission.naturalWidth !== undefined && Number.isFinite(admission.naturalWidth)) {
      binding.lastInkAdvanceWidth = Math.fround(admission.naturalWidth);
    }
    record.slotText[rtSlot.index] = value;
    comp.textValues.set(binding.name, value);

    if (!isSame) {
      const rtTpl = this.runtime.registry.get(comp.templateId);
      const f32Base = rtTpl.regions.f32.base + rtSlot.fieldOffset;
      const u32Base = rtTpl.regions.u32.base + rtSlot.contentFieldOffset;
      record.dirty.addFieldRange(f32Base, f32Base + 4);
      record.dirty.addFieldRange(u32Base, u32Base + 4);
      this.runtime.metrics.recordSlotWrite(2);
    }
    this.runtime.tierController.recordTier(handle, 1, 0);

    binding.kernelBox = binding.kernelBox || binding.node.box.slice();
    binding.geometry = typeof this.drawPlan._sharedTextGeometry === 'function'
      ? this.drawPlan._sharedTextGeometry(comp.compiled, binding.node, this.glyphMetrics, binding.kernelBox)
      : computeTextSlotGeometry(binding.node, this.glyphMetrics, binding.kernelBox);
    const beforeDirtyCount = this.drawPlan.dirtyCount;
    const glyphChanged = binding.prototypeTextBlock ? false : this.drawPlan._writeTextBinding(handle, comp, binding, value, true);
    if (binding.prototypeTextBlock) this.drawPlan.stats.prototypeTextBlockUpdates += 1;
    void glyphChanged;
    this._capturePoolDirtySnapshotFrom(beforeDirtyCount);

    return {
      tier: 1,
      reason: isSame ? 'same-value' : 'ok',
      reasonCode: 0,
      changed: !isSame,
      runtimeChanged: !isSame,
      kernelRoute: 'L1-local-only',
      kernelCalled: false,
      width: views.f32[rtSlot.fieldIndex],
      naturalWidth: admission.naturalWidth !== undefined ? Math.fround(admission.naturalWidth) : null,
      contentId,
      writes: isSame ? 0 : 2,
      kernelSteps: 0,
      measureTextCalls: 0,
      pinnedL3: this.runtime.tierController.isPinned(handle),
    };
  }

  _capturePoolDirtySnapshotFrom(fromIndex) {
    const ranges = [];
    const offsets = this.drawPlan.dirtyOffsets;
    const lengths = this.drawPlan.dirtyLengths;
    for (let i = Math.max(0, fromIndex || 0); i < this.drawPlan.dirtyCount; i += 1) {
      ranges.push({ start: offsets[i], end: offsets[i] + lengths[i] });
    }
    this.lastPoolDirtyByteRanges = ranges;
    this.lastPoolFullRepack = Boolean(this.drawPlan.pool.fullRepack);
  }

  updateSlot(handleOrKey, slotName, value, options = {}) {
    this._assertNotDisposed();
    const comp = this._resolveComp(handleOrKey);
    const binding = comp.bindings.get(slotName);
    if (!binding) throw new Error(`updateSlot: unknown slot '${slotName}' on component '${comp.key}'`);

    if (binding.type !== 'text') {
      const r = this.drawPlan.updateSlot(comp.handle, slotName, value, { ...options, __directSlotWrite: true });
      if (binding.type === 'progress' && r.tier === 1) comp.progressValues.set(slotName, value);
      this._capturePoolDirtySnapshotFrom(0);
      return { ...r, kernelCalled: false, kernelRoute: 'L1-non-text-slot' };
    }

    if (typeof value !== 'string') throw new TypeError(`updateSlot: text slot '${slotName}' expects string, got ${typeof value}`);
    if (this.runtime.tierController.isPinned(comp.handle)) {
      this.runtime.tierController.recordBlocked(comp.handle);
      return { tier: 3, reason: 'circuit-open', reasonCode: 10, changed: false, kernelCalled: false, kernelSteps: 0, pinnedL3: true };
    }

    const admission = this._admissionForTextUpdate(comp, binding, value);
    if (admission.allowed) {
      this.state.l1AcceptedCount += 1;
      this.state.l1SkippedKernelCount += 1;
      this.state.lastL1Reason = admission.reason;
      return this._updateL1VisualOnly(comp, binding, value, admission);
    }

    // L2 path: real kernel updateDelta for this text node's text on its current (non-fixed) model style.
    this.state.l2TriggeredCount += 1;
    this.state.lastL2Reason = admission.reason;
    const nodeKey = `${comp.key}::${binding.node.id}`;

    const countersBefore = this.bridge.snapshotCounters();
    const kRes = this.bridge.layoutDelta(this.treeKey, { nodes: [{ key: nodeKey, text: value }] });
    const countersDelta = this.bridge.counterDelta(countersBefore);
    this.lastKernelResult = kRes;

    this._writeRuntimeSlotText(comp, slotName, value, { recordMetrics: false });
    this.runtime.tierController.recordTier(comp.handle, 2, 1);
    this._syncLocalMirrorFromBridge();
    if (kRes) this._syncPoolFromKernel(kRes);

    return {
      tier: 2,
      reason: admission.reason,
      reasonCode: 1,
      changed: true,
      kernelRoute: 'L2-kernel-updateDelta',
      kernelCalled: Boolean(kRes),
      kernelUpdateDeltaDelta: countersDelta.updateDeltaCalls,
      kernelAuditStepDelta: countersDelta.auditStepCalls,
      kernelResultKind: kRes ? kRes.kind : null,
      kernelResyncRecovered: kRes ? kRes.resyncRecovered : false,
      kernelSteps: countersDelta.auditStepCalls,
      measureTextCalls: 0,
      contentId: this._internContentId(value),
      pinnedL3: this.runtime.tierController.isPinned(comp.handle),
      dirtyByteRanges: this.lastPoolDirtyByteRanges.map((r) => ({ ...r })),
    };
  }

  /**
   * Collects `{ key, text }` entries for runtime slots whose latest text differs from bridge model
   * (pending L1 writes not yet sent to the kernel), skipping explicitly text-patched and removed keys.
   */
  _collectPendingL1NodeEntries(explicitTextKeys, removedKeysSet) {
    const out = [];
    const modelBefore = this._bridgeModel();
    if (!modelBefore) return out;
    for (const [nodeKey, meta] of this.tree.nodeMeta) {
      if (!meta.slotName || !meta.isText) continue;
      if ((explicitTextKeys && explicitTextKeys.has(nodeKey)) || (removedKeysSet && removedKeysSet.has(nodeKey))) continue;
      const comp = this.drawPlan.handlesByKey.get(meta.compKey);
      if (!comp || !comp.textValues.has(meta.slotName)) continue;
      const curText = String(comp.textValues.get(meta.slotName));
      const modelNode = modelBefore.byKey.get(nodeKey);
      if (!modelNode) continue;
      const modelText = modelNode.text !== undefined && modelNode.text !== null
        ? String(modelNode.text)
        : (modelNode.textBundle && modelNode.textBundle.text !== undefined ? String(modelNode.textBundle.text) : '');
      if (curText === modelText) continue;
      out.push({ key: nodeKey, text: curText });
    }
    return out;
  }

  /**
   * Structural / style / text patch on the mounted tree. Every branch routes through the real
   * kernel bridge (`layoutDelta` / `updateDelta`) and keeps bridge model, runtime slot text,
   * drawPlan glyph pool and Clean Full oracle in one authoritative state.
   */
  applyLayoutPatch(patch, options = {}) {
    this._assertNotDisposed();
    if (!this.lastKernelResult) throw new Error('applyLayoutPatch called before mount');

    // High-level component additions: patch bridge model with ONLY the new subtrees
    // (existing nodes and their styles/text overrides are untouched), and extend metadata maps.
    if (patch && Array.isArray(patch.addComponents) && patch.addComponents.length > 0) {
      const expandedNew = expandComponentsToLayoutTree(patch.addComponents, this.bundle.templates, {
        viewport: this.viewport,
        layoutOverrides: this.options.layoutOverrides,
        l1ByDefault: this.options.l1ByDefault !== false,
      });
      const newNodes = [];
      for (const n of expandedNew.nodes) {
        if (n.key === expandedNew.rootKey) continue;
        if (n.key === '__mountir_root__') continue;
        if (n.key === this.tree.rootKey) continue;
        if (n.parentKey === expandedNew.rootKey) newNodes.push({ ...n, parentKey: this.tree.rootKey });
        else newNodes.push(n);
      }
      for (const pending of this._collectPendingL1NodeEntries(null, null)) newNodes.push(pending);

      const countersBefore = this.bridge.snapshotCounters();
      const res = this.bridge.layoutDelta(this.treeKey, { nodes: newNodes });
      const countersDelta = this.bridge.counterDelta(countersBefore);

      // Merge metadata for added components only (never overwrite existing components' nodeMeta).
      for (const [ck, cm] of expandedNew.compMeta) {
        this.tree.compMeta.set(ck, cm);
      }
      for (const [nk, meta] of expandedNew.nodeMeta) {
        this.tree.nodeMeta.set(nk, meta);
      }

      for (const item of patch.addComponents) {
        const key = String(item.key);
        const mounted = this.drawPlan.mount([item]);
        const comp = mounted[0].component;
        comp.index = this.drawPlan.components.length - 1;
        for (const sd of comp.compiled.slots) {
          if (sd.type === 'text') {
            const v = comp.textValues.has(sd.name) ? comp.textValues.get(sd.name) : String(sd.initialValue || '');
            comp.textValues.set(sd.name, v);
            this._writeRuntimeSlotText(comp, sd.name, v, { recordMetrics: false });
          }
        }
        this.compInstanceByKey.set(key, item);
      }

      this.lastKernelResult = res;
      this._syncLocalMirrorFromBridge();
      this._syncPoolFromKernel(res);
      this.state.structureDeltaCount += 1;
      return {
        ok: res.ok,
        tier: 2,
        structural: true,
        kernelCalled: true,
        kernelUpdateDeltaDelta: countersDelta.updateDeltaCalls,
        kernelMountTreeDelta: countersDelta.mountTreeCalls,
        kernelAuditStepDelta: countersDelta.auditStepCalls,
        kernelKind: res.kind,
        result: res,
        dirtyByteRanges: this.lastPoolDirtyByteRanges.map((r) => ({ ...r })),
      };
    }

    if (patch && Array.isArray(patch.removeComponents) && patch.removeComponents.length > 0) {
      const keysToRemove = patch.removeComponents.map(String);
      const removeSet = new Set(keysToRemove);
      const model = this._bridgeModel();
      const removeNodeKeys = [];
      for (const n of model.nodes) {
        if (removeSet.has(n.key)) { removeNodeKeys.push(n.key); continue; }
        let pk = n.parentKey;
        while (pk !== null && pk !== undefined) {
          if (removeSet.has(pk)) { removeNodeKeys.push(n.key); break; }
          const pn = model.byKey.get(pk);
          pk = pn ? pn.parentKey : null;
        }
      }

      const removedSubtreeSet = new Set(removeNodeKeys);
      const kernelRemovePatch = { remove: removeNodeKeys };
      const pendingForKeep = this._collectPendingL1NodeEntries(null, removedSubtreeSet);
      if (pendingForKeep.length > 0) kernelRemovePatch.nodes = pendingForKeep;

      const countersBefore = this.bridge.snapshotCounters();
      const res = this.bridge.layoutDelta(this.treeKey, kernelRemovePatch);
      const countersDelta = this.bridge.counterDelta(countersBefore);

      for (const comp of this.drawPlan.components.filter((c) => removeSet.has(c.key))) {
        try { this.runtime.unmountInstance(comp.handle); } catch { /* already unmounted */ }
        this.drawPlan.handlesByKey.delete(comp.key);
        this.drawPlan.handlesBySlotId.delete(comp.handle.slotId);
        this.compInstanceByKey.delete(comp.key);
      }
      this.drawPlan.components = this.drawPlan.components.filter((c) => !removeSet.has(c.key));
      this.drawPlan.components.forEach((c, i) => { c.index = i; });
      for (const k of keysToRemove) {
        this.tree.compMeta.delete(k);
      }
      for (const nk of Array.from(this.tree.nodeMeta.keys())) {
        const meta = this.tree.nodeMeta.get(nk);
        if (removeSet.has(nk) || (meta && removeSet.has(meta.compKey))) this.tree.nodeMeta.delete(nk);
      }

      this.lastKernelResult = res;
      this._syncLocalMirrorFromBridge();
      this._syncPoolFromKernel(res);
      this.state.structureDeltaCount += 1;
      return {
        ok: res.ok,
        tier: 2,
        structural: true,
        kernelCalled: true,
        kernelUpdateDeltaDelta: countersDelta.updateDeltaCalls,
        kernelMountTreeDelta: countersDelta.mountTreeCalls,
        kernelAuditStepDelta: countersDelta.auditStepCalls,
        kernelKind: res.kind,
        result: res,
        dirtyByteRanges: this.lastPoolDirtyByteRanges.map((r) => ({ ...r })),
      };
    }

    // Unified node/style/text patch -> one bridge.layoutDelta call on the authoritative model.
    const nodesList = [];
    const opsList = [];
    const removeList = [];
    let viewportPatch = null;
    const explicitTextKeys = new Set();

    const collectExplicitNodeText = (n) => {
      if (!n || typeof n !== 'object' || n.key === undefined || n.key === null) return;
      if (n.text !== undefined || n.textBundle !== undefined || n.bundle !== undefined) {
        explicitTextKeys.add(n.key);
      }
    };
    const collectExplicitOpText = (op) => {
      if (!op || typeof op !== 'object') return;
      const name = String(op.op || op.type || '').toLowerCase().replace(/_/g, '');
      if (name === 'settext' || name === 'settextbundle') {
        const key = op.key !== undefined ? op.key : (op.id !== undefined ? op.id : op.nodeId);
        if (key !== undefined && key !== null) explicitTextKeys.add(key);
      }
    };

    if (Array.isArray(patch)) {
      for (const n of patch) { nodesList.push(n); collectExplicitNodeText(n); }
    } else if (patch && typeof patch === 'object') {
      if (Array.isArray(patch.nodes)) {
        for (const n of patch.nodes) { nodesList.push(n); collectExplicitNodeText(n); }
      }
      if (Array.isArray(patch.ops)) {
        for (const op of patch.ops) { opsList.push(op); collectExplicitOpText(op); }
      }
      if (Array.isArray(patch.remove)) removeList.push(...patch.remove);
      if (Array.isArray(patch.removeKeys)) removeList.push(...patch.removeKeys);
      if (patch.viewport) viewportPatch = patch.viewport;

      if (Array.isArray(patch.setNodeStyles)) {
        for (const s of patch.setNodeStyles) {
          const key = s.nodeKey || (s.componentKey !== undefined && s.nodeId ? `${s.componentKey}::${s.nodeId}` : s.componentKey);
          nodesList.push({ key, style: s.style || {} });
        }
      }
      if (Array.isArray(patch.setTextByNodeKey)) {
        for (const t of patch.setTextByNodeKey) {
          const key = t.nodeKey || (t.componentKey !== undefined ? `${t.componentKey}::${t.nodeId}` : t.key);
          explicitTextKeys.add(key);
          nodesList.push({ key, text: String(t.text) });
        }
      }
    }

    // Merge pending-L1 runtime slot text (newer than bridge model text and NOT explicitly overridden
    // by this patch) into kernelPatch.nodes so it rides inside the SINGLE updateDelta this call already
    // performs — together with any style changes / ops:SetStyle applied after patch.nodes.
    // This keeps model, comp.textValues, record.slotText, contentId and pool glyph AUX0 identical
    // and never adds extra updateDelta / audit_step calls.
    const removingSet = new Set(removeList.map((r) => (r && typeof r === 'object' ? (r.key !== undefined ? r.key : r.id) : r)));
    for (const pending of this._collectPendingL1NodeEntries(explicitTextKeys, removingSet)) {
      const existingIdx = nodesList.findIndex((n) => n && typeof n === 'object' && n.key === pending.key);
      if (existingIdx >= 0) {
        const merged = { ...nodesList[existingIdx], text: pending.text };
        delete merged.textBundle;
        delete merged.bundle;
        nodesList[existingIdx] = merged;
      } else {
        nodesList.push(pending);
      }
    }

    const kernelPatch = {};
    if (nodesList.length > 0) kernelPatch.nodes = nodesList;
    if (opsList.length > 0) kernelPatch.ops = opsList;
    if (removeList.length > 0) kernelPatch.remove = removeList;
    if (viewportPatch) Object.assign(kernelPatch, viewportPatch, { viewport: viewportPatch });
    if (patch && typeof patch === 'object' && patch.forceFull === true) kernelPatch.forceFull = true;

    const countersBefore = this.bridge.snapshotCounters();
    const res = this.bridge.layoutDelta(this.treeKey, kernelPatch, options);
    const countersDelta = this.bridge.counterDelta(countersBefore);
    this.lastKernelResult = res;

    // Write back from model ONLY for slots whose text THIS patch explicitly changed,
    // and only when different from the already-current runtime text (no spurious contentId / dirty writes).
    // Never overwrite untouched L1 slots from model text.
    if (res.ok) {
      for (const nodeKey of explicitTextKeys) {
        const meta = this.tree.nodeMeta.get(nodeKey);
        if (!meta || !meta.slotName || !meta.isText) continue;
        const comp = this.drawPlan.handlesByKey.get(meta.compKey);
        if (!comp) continue;
        const modelNode = res.model.byKey.get(nodeKey);
        if (!modelNode) continue;
        let nextText;
        if (modelNode.text !== undefined && modelNode.text !== null) nextText = String(modelNode.text);
        else if (modelNode.textBundle && modelNode.textBundle.text !== undefined) nextText = String(modelNode.textBundle.text);
        if (typeof nextText === 'string' && comp.textValues.get(meta.slotName) !== nextText) {
          this._writeRuntimeSlotText(comp, meta.slotName, nextText, { recordMetrics: false });
        }
      }
    }

    this._syncLocalMirrorFromBridge();
    if (options.syncPool !== false) this._syncPoolFromKernel(res);
    this.state.l2TriggeredCount += 1;
    let structuralKind = 'l2';
    if (res.kind !== 'delta' || countersDelta.updateDeltaCalls === 0) structuralKind = 'full-fallback';
    return {
      ok: res.ok,
      tier: 2,
      structural: true,
      kernelCalled: true,
      kernelUpdateDeltaDelta: countersDelta.updateDeltaCalls,
      kernelMountTreeDelta: countersDelta.mountTreeCalls,
      kernelAuditStepDelta: countersDelta.auditStepCalls,
      kernelKind: res.kind,
      kernelResyncRecovered: res.resyncRecovered,
      pathKind: structuralKind,
      result: res,
      dirtyByteRanges: this.lastPoolDirtyByteRanges.map((r) => ({ ...r })),
      fullRepack: this.lastPoolFullRepack,
    };
  }

  translateComponent(handleOrKey, absoluteOffsetX, absoluteOffsetY, guard) {
    const res = this.drawPlan.translateComponent(handleOrKey, absoluteOffsetX, absoluteOffsetY, guard);
    if (res && res.tier === 1) {
      const comp = this._resolveComp(handleOrKey);
      const g0 = this.runtime.store.getG0State(comp.handle);
      comp.placement.offsetX = g0.offsetX;
      comp.placement.offsetY = g0.offsetY;
    }
    return res;
  }

  setComponentOrigin(handleOrKey, originX, originY) {
    const comp = this._resolveComp(handleOrKey);
    const dx = originX - (comp.placement.x || 0);
    const dy = originY - (comp.placement.y || 0);
    if (dx === 0 && dy === 0) return { ok: true, kernelCalled: false };
    return this.applyLayoutPatch({ setNodeStyles: [{ componentKey: comp.key, nodeId: null, style: { left: `${originX}px`, top: `${originY}px` } }] });
  }

  setL1Enabled(enabled) {
    this.l1Enabled = Boolean(enabled);
    this._syncLocalMirrorFromBridge();
  }

  getKernelCounters() {
    return this.bridge.snapshotCounters();
  }

  kernelCounterDelta(before) {
    return this.bridge.counterDelta(before);
  }

  getKernelBoxes() {
    return this.drawPlan.getLogicalBoxes();
  }

  /**
   * Clean Full oracle is the bridge's CURRENT authoritative incremental model
   * (`bridge.getTreeModel(treeKey)` — the exact input the incremental kernel is solving).
   * L1 slot text (which never alters fixed-width box rects) is overlaid onto the model copy
   * for text parity, then `mountTree` is run fresh on a separate session treeKey and disposed.
   */
  computeKernelBoxReport() {
    const actual = this.drawPlan.getLogicalBoxes();
    const refModel = this._bridgeModel();
    if (!refModel) {
      return { ok: false, kernelVsCleanFull: { ok: false, maxAbsDiffPx: Infinity }, drawPlanVsKernel: { ok: false, maxAbsDiffPx: Infinity } };
    }
    const model = typeof this.bridge.getTreeModel === 'function' ? this.bridge.getTreeModel(this.treeKey) : refModel;
    // getTreeModel returns an isolated clone; safe to overlay current L1 text values for text parity.
    for (const [nodeKey, meta] of this.tree.nodeMeta) {
      if (!meta.isText || !meta.slotName) continue;
      const mn = model.byKey.get(nodeKey);
      if (!mn) continue;
      const comp = this.drawPlan.handlesByKey.get(meta.compKey);
      if (!comp) continue;
      const curText = comp.textValues.get(meta.slotName);
      if (typeof curText === 'string' && mn.text !== curText) {
        mn.text = curText;
        mn.textBundle = undefined;
      }
    }
    const clean = this.bridge.cleanFull(this.treeKey, model, { viewport: model.viewport });
    const currentRects = this.lastKernelResult ? this.lastKernelResult.rects : new Map();
    let maxErr = 0;
    let compared = 0;
    let missingInClean = 0;
    let extraInClean = 0;
    for (const [k, v] of currentRects) {
      const c = clean.rects.get(k);
      if (!c) { missingInClean += 1; maxErr = Infinity; continue; }
      compared += 1;
      for (let i = 0; i < 4; i += 1) maxErr = Math.max(maxErr, Math.abs(v.rect[i] - c.rect[i]));
    }
    for (const k of clean.rects.keys()) if (!currentRects.has(k)) extraInClean += 1;
    const missing = missingInClean + extraInClean;

    let drawPlanKernelMaxErr = 0;
    let comparedDrawItems = 0;
    const actualByPoolSlot = new Map();
    for (const b of actual) {
      const comp = this.drawPlan.components[b.componentIndex];
      if (comp) actualByPoolSlot.set(`${comp.key}#${b.poolSlot}`, b);
    }
    for (const comp of this.drawPlan.components) {
      const rootB = currentRects.get(comp.key);
      if (!rootB) continue;
      const tx = comp.placement.x + comp.placement.offsetX;
      const ty = comp.placement.y + comp.placement.offsetY;
      const kernelNodesById = new Map();
      for (const n of comp.compiled.nodes) {
        const b = currentRects.get(`${comp.key}::${n.id}`);
        if (b) kernelNodesById.set(n.id, [b.x - rootB.x + tx, b.y - rootB.y + ty, b.w, b.h]);
      }
      for (const s of comp.poolSlots) {
        const part = findPartByPoolSlot(comp, s);
        if (!part || part.kindLabel === 'glyph') continue;
        const kb = kernelNodesById.get(part.node.id);
        if (!kb) continue;
        const logical = actualByPoolSlot.get(`${comp.key}#${s}`);
        if (!logical) continue;
        let targetRect = kb;
        if (part.kindLabel === 'fill' && part.node.kind === 'progress') {
          const slotDef = part.node.slots.find((sl) => sl.type === 'progress');
          const p = slotDef && comp.progressValues && comp.progressValues.has(slotDef.name) ? comp.progressValues.get(slotDef.name) : part.node.initialProgress;
          targetRect = [kb[0], kb[1], kb[2] * Math.fround(p), kb[3]];
        }
        comparedDrawItems += 1;
        drawPlanKernelMaxErr = Math.max(
          drawPlanKernelMaxErr,
          Math.abs(logical.rect[0] - targetRect[0]),
          Math.abs(logical.rect[1] - targetRect[1]),
          Math.abs((logical.rect[2] - logical.rect[0]) - targetRect[2]),
          Math.abs((logical.rect[3] - logical.rect[1]) - targetRect[3]),
        );
      }
    }
    const okClean = missing === 0 && maxErr <= 0.05;
    const okDraw = drawPlanKernelMaxErr <= 0.05;
    return {
      ok: okClean && okDraw,
      kernelVsCleanFull: { ok: okClean, maxAbsDiffPx: maxErr, comparedBoxes: compared, missingBoxes: missing },
      drawPlanVsKernel: { ok: okDraw, maxAbsDiffPx: drawPlanKernelMaxErr, comparedVectorBoxes: comparedDrawItems },
    };
  }

  analyzeLogicalVsKernelBoxes(instancesData, tolerancePx = 0.01) {
    const expected = [];
    for (const comp of this.drawPlan.components) {
      const logicalValues = {};
      for (const sd of comp.compiled.slots) {
        if (comp.textValues.has(sd.name)) logicalValues[sd.name] = comp.textValues.get(sd.name);
        else if (sd.type === 'progress' && comp.progressValues && comp.progressValues.has(sd.name)) logicalValues[sd.name] = comp.progressValues.get(sd.name);
        else if (sd.initialValue !== undefined) logicalValues[sd.name] = sd.initialValue;
      }
      expected.push(...computeExpectedVecBoxes(comp.compiled, {
        key: comp.key,
        x: comp.placement.x,
        y: comp.placement.y,
        offsetX: comp.placement.offsetX || 0,
        offsetY: comp.placement.offsetY || 0,
      }, logicalValues, this.glyphMetrics));
    }
    const logicalCmp = compareLogicalBoxes(this.drawPlan.getLogicalBoxes(), expected, tolerancePx);
    const kernelNodes = [];
    for (const [k, v] of this.lastKernelResult ? this.lastKernelResult.rects : []) {
      kernelNodes.push({ key: k, rect: v.rect.slice(), contentRect: v.contentRect.slice(), lineCount: v.lineCount });
    }
    return {
      logicalVsExpected: { ok: logicalCmp.ok, maxAbsDiffPx: logicalCmp.maxAbsDiffPx, mismatchCount: logicalCmp.mismatchCount },
      kernelNodeCount: kernelNodes.length,
      kernelNodes,
    };
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this.bridge && !this.bridge._disposed) this.bridge.disposeAll();
    if (this.drawPlan && this.drawPlan.kernelController === this) this.drawPlan.kernelController = null;
    this.compInstanceByKey.clear();
  }

  _assertNotDisposed() {
    if (this._disposed || (this.bridge && this.bridge._disposed)) throw new Error('OwnRustKernelMountController is disposed');
  }
}

function findPartByPoolSlot(comp, poolSlot) {
  for (const parts of comp.nodeParts.values()) {
    for (const p of parts) if (p.poolSlot === poolSlot) return p;
  }
  return null;
}

export { compareLogicalBoxes };
