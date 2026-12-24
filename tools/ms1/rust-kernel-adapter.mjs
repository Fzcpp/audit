import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { findTyporaWasmPath } from './pipeline.mjs';

export const MS1_ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_DIR = path.resolve(MS1_ADAPTER_DIR, '..', '..');

export const OWN_KERNEL_WASM_REL = 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm';
export const OWN_KERNEL_SESSION_REL = 'kernel/session.mjs';

export function detectOwnRustKernel(options = {}) {
  const auditDir = path.resolve(options.auditDir || DEFAULT_AUDIT_DIR);
  const wasmPath = path.resolve(options.wasmPath || path.join(auditDir, OWN_KERNEL_WASM_REL));
  const sessionPath = path.resolve(options.sessionPath || path.join(auditDir, OWN_KERNEL_SESSION_REL));
  const wasmExists = fs.existsSync(wasmPath) && fs.statSync(wasmPath).isFile();
  const sessionExists = fs.existsSync(sessionPath) && fs.statSync(sessionPath).isFile();
  return {
    auditDir,
    wasmPath,
    sessionPath,
    wasmExists,
    sessionExists,
    merged: wasmExists && sessionExists,
  };
}

export function toOwnKernelDescriptor(scenario) {
  return {
    viewport: scenario.viewport,
    nodes: scenario.nodes.map((n, index) => {
      const id = n.id !== undefined ? n.id : index + 1;
      const node = {
        key: `k${id}`,
        id,
        parentKey: n.parentId === null || n.parentId === undefined ? (n.parentKey ?? null) : `k${n.parentId}`,
        order: n.order !== undefined ? n.order : index,
        tag: n.tag || 'div',
        style: n.style || {},
      };
      if (n.text !== undefined) node.text = n.text;
      if (n.advances !== undefined) node.advances = n.advances;
      if (n.textBundle !== undefined) node.textBundle = n.textBundle;
      return node;
    }),
  };
}

export function toLk2FullPayload(treeKey, scenario, textBundleFallback) {
  const styles = new Map();
  const texts = new Map();
  const nodes = [];
  const emptyText = textBundleFallback || { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
  let nextTextId = 2;
  for (const n of scenario.nodes) {
    const id = n.id;
    styles.set(id, n.style || {});
    let textId = 1;
    if (n.textBundle) {
      textId = nextTextId++;
      texts.set(textId, n.textBundle);
    }
    if (!texts.has(1)) texts.set(1, emptyText);
    nodes.push({
      id,
      parentId: n.parentId === undefined ? (n.parentKey || null) : n.parentId,
      order: n.order || 0,
      styleId: id,
      textRef: textId,
      tag: n.tag || 'div',
    });
  }
  return {
    treeKey,
    viewport: scenario.viewport,
    flags: 0x06,
    styles: Array.from(styles, ([id, style]) => ({ id, style })),
    texts: Array.from(texts, ([id, bundle]) => ({ id, bundle })),
    nodes,
  };
}

export function extractOwnBoxesMap(result) {
  const map = new Map();
  if (!result || !result.boxesSoA) return map;
  const soa = result.boxesSoA;
  if (soa.nodeKeys && soa.x && soa.y && soa.w && soa.h) {
    const count = result.boxCount ?? soa.boxCount ?? soa.nodeKeys.length;
    for (let i = 0; i < count; i += 1) {
      const rawKey = String(soa.nodeKeys[i]);
      const id = rawKey.startsWith('k') && /^\d+$/.test(rawKey.slice(1)) ? Number(rawKey.slice(1)) : rawKey;
      map.set(id, [Number(soa.x[i]), Number(soa.y[i]), Number(soa.w[i]), Number(soa.h[i])]);
    }
    return map;
  }
  if (ArrayBuffer.isView(soa) && soa.BYTES_PER_ELEMENT === 4) {
    const count = result.boxCount ?? Math.floor(soa.length / 4);
    for (let i = 0; i < count; i += 1) {
      map.set(i + 1, [Number(soa[i * 4]), Number(soa[i * 4 + 1]), Number(soa[i * 4 + 2]), Number(soa[i * 4 + 3])]);
    }
  }
  return map;
}

export function extractBaselineBoxesMap(lk2Session, fullSummary) {
  const map = new Map();
  if (fullSummary && fullSummary.boxes && Array.isArray(fullSummary.boxes)) {
    for (const b of fullSummary.boxes) {
      if (b && b.id !== undefined) map.set(Number(b.id), [Number(b.x ?? b.rect?.[0] ?? 0), Number(b.y ?? b.rect?.[1] ?? 0), Number(b.w ?? b.rect?.[2] ?? 0), Number(b.h ?? b.rect?.[3] ?? 0)]);
    }
    if (map.size > 0) return map;
  }
  const soa = lk2Session && lk2Session.soa;
  if (!soa || !soa.boxRect || !soa.boxIds) return map;
  const len = soa.boxIds.length;
  for (let slot = 0; slot < len; slot += 1) {
    if (soa.boxDirtyStamp && soa.boxDirtyStamp[slot] !== soa.frameStamp) continue;
    const id = Number(soa.boxIds[slot]);
    if (id === 0) continue;
    map.set(id, Array.from(soa.boxRect.slice(slot * 4, slot * 4 + 4)));
  }
  return map;
}

export function maxRectDiff(mapA, mapB) {
  let maxErr = 0;
  let missingId = null;
  for (const [id, rectA] of mapA) {
    const rectB = mapB.get(id);
    if (!rectB) {
      missingId = id;
      return { maxErr: Infinity, missingId };
    }
    for (let j = 0; j < 4; j += 1) {
      const err = Math.abs(Number(rectA[j]) - Number(rectB[j]));
      if (err > maxErr) maxErr = err;
    }
  }
  return { maxErr, missingId };
}

export function buildOwnKernelScenarios() {
  return [
    {
      name: 'block-nesting-padding-margin',
      kind: 'block',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'block', width: '400px', height: '260px', padding: '10px', margin: '15px', borderTopWidth: '2px', borderLeftWidth: '2px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { display: 'block', width: '50%', height: '40px', marginBottom: '10px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { display: 'block', width: '120px', height: '30px', marginLeft: '8px' } },
      ],
    },
    {
      name: 'flex-row-justify-align-gap',
      kind: 'flex',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'flex', width: '500px', height: '120px', columnGap: '12px', justifyContent: 'space-between', alignItems: 'center', padding: '5px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { width: '80px', height: '30px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { width: '100px', height: '60px' } },
        { id: 4, parentId: 1, order: 2, tag: 'div', style: { width: '60px', height: '40px' } },
      ],
    },
    {
      name: 'grid-two-columns-span',
      kind: 'grid',
      viewport: { width: 600, height: 400, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'grid', width: '400px', gridTemplateColumns: '100px 200px', rowGap: '8px', columnGap: '12px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { height: '30px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { height: '30px' } },
        { id: 4, parentId: 1, order: 2, tag: 'div', style: { gridColumn: 'span 2', height: '20px' } },
      ],
    },
  ];
}

function resolveFactoryAndMethods(mod) {
  const factory = typeof mod.createAuditKernelSession === 'function'
    ? mod.createAuditKernelSession
    : (typeof mod.createKernelSession === 'function'
      ? mod.createKernelSession
      : (typeof mod.createSession === 'function'
        ? mod.createSession
        : (typeof mod.createAuditKernelSessionSync === 'function'
          ? mod.createAuditKernelSessionSync
          : (typeof mod.default === 'function' ? mod.default : null))));
  if (typeof factory !== 'function') {
    throw new TypeError('Own kernel session.mjs: no known session factory export found (createAuditKernelSession/createKernelSession/createSession/default)');
  }
  const statusOk = typeof mod.AUDIT_STATUS_OK === 'number' ? mod.AUDIT_STATUS_OK : 0;
  const statusResync = typeof mod.AUDIT_STATUS_RESYNC === 'number' ? mod.AUDIT_STATUS_RESYNC : 1;
  const statusProtocolError = typeof mod.AUDIT_STATUS_PROTOCOL_ERROR === 'number' ? mod.AUDIT_STATUS_PROTOCOL_ERROR : 2;
  return { factory, statusOk, statusResync, statusProtocolError, factoryName: factory.name || 'default' };
}

function pickMethod(obj, names) {
  for (const n of names) if (obj && typeof obj[n] === 'function') return { name: n, fn: obj[n].bind(obj) };
  return null;
}

export async function createOwnRustKernelAdapter(options = {}) {
  const detection = detectOwnRustKernel(options);
  if (!detection.merged) {
    return {
      merged: false,
      detection,
      skipReason: 'M71 own Rust kernel not merged yet in this checkout',
    };
  }

  const mod = await import(pathToFileURL(detection.sessionPath).href);
  const { factory, statusOk, statusResync, statusProtocolError, factoryName } = resolveFactoryAndMethods(mod);
  const wasmBytes = fs.readFileSync(detection.wasmPath);
  const rawSession = await factory(wasmBytes, options.sessionOptions || {});

  const mountMethod = pickMethod(rawSession, ['mountTree', 'sendFull', 'layoutFull', 'fullLayout']);
  const deltaMethod = pickMethod(rawSession, ['updateDelta', 'sendDelta', 'layoutDelta', 'applyDelta']);
  if (!mountMethod || !deltaMethod) {
    throw new TypeError(`Own kernel session instance lacks mountTree/updateDelta top-level methods (got mount=${mountMethod?.name}, delta=${deltaMethod?.name})`);
  }

  const stats = {
    mountCalls: 0,
    deltaCalls: 0,
    resyncFullRebuilds: 0,
    disposeCalls: 0,
    nonOkStatuses: 0,
  };

  const isNeedsFull = (res) => {
    if (!res || typeof res !== 'object') return false;
    if (res.needsFull === true || res.status === statusResync || res.status === statusProtocolError) return true;
    if (typeof res.status === 'number' && res.status !== statusOk) return true;
    return false;
  };

  const callMount = (treeKey, descriptor) => {
    stats.mountCalls += 1;
    return mountMethod.fn(treeKey, descriptor);
  };

  const adapter = {
    merged: true,
    rawSession,
    sessionModulePath: detection.sessionPath,
    wasmPath: detection.wasmPath,
    factoryName,
    mountMethodName: mountMethod.name,
    deltaMethodName: deltaMethod.name,
    stats,
    detection,

    mountTree(treeKey, descriptor) {
      return callMount(treeKey, descriptor);
    },

    updateDelta(treeKey, patch, baseDescriptor) {
      stats.deltaCalls += 1;
      const res = deltaMethod.fn(treeKey, patch);
      if (isNeedsFull(res)) {
        stats.nonOkStatuses += 1;
        const rebuildDescriptor = baseDescriptor || (patch && patch.fullDescriptor) || null;
        if (rebuildDescriptor) {
          stats.resyncFullRebuilds += 1;
          return { result: callMount(treeKey, rebuildDescriptor), recoveredViaFull: true };
        }
        return { result: res, recoveredViaFull: false, needsBaseDescriptorForRecovery: true };
      }
      return { result: res, recoveredViaFull: false };
    },

    dispose(treeKey) {
      const disposeFn = pickMethod(rawSession, ['dispose', 'destroyTree', 'disposeTree']);
      if (disposeFn) {
        stats.disposeCalls += 1;
        return disposeFn.fn(treeKey);
      }
      return undefined;
    },

    disposeAll() {
      const disposeAllFn = pickMethod(rawSession, ['disposeAll', 'dispose', 'destroy']);
      if (disposeAllFn) return disposeAllFn.fn();
      return undefined;
    },
  };
  void statusResync;
  void statusProtocolError;
  return adapter;
}

export async function createBaselineLk2SessionForComparison(options = {}) {
  const wasmPath = findTyporaWasmPath(options);
  if (!wasmPath || !fs.existsSync(wasmPath)) return null;
  const bytes = new Uint8Array(fs.readFileSync(wasmPath));
  const poolSize = options.poolSize || 8;
  const session = await createLk2SessionFromWasm(bytes, {
    capacity: options.capacity || 256,
    poolSize,
    treeKeys: options.treeKeys || Array.from({ length: poolSize }, (_, i) => `baseline-ms1:${i}`),
  });
  return { session, wasmPath };
}
