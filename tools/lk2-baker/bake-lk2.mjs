import { ByteWriter, asUint8Array } from '../../src/ir/bytes.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import { patchFrameAndViewport, patchNodeIds, validateLk2Header } from '../../src/ir/lk2-patch.mjs';
import { decodeLko2, LKO2_STATUS_OK } from '../../src/lk2/result.mjs';
import { Lk2Session } from '../../src/lk2/session.mjs';
import { compileFullFrame } from '../../src/lk2/frame.mjs';
import {
  DEFAULT_SCHEMA_HASH,
  SEC_LK2_FRAME_DIR,
  SEC_LK2_TEMPLATES,
  SEC_LK2_VARINT5_SLOTS,
  U32_NONE,
  compileAir1Package,
} from '../compiler/compile-templates.mjs';
import { DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER, buildFullPayloadForSkeleton, buildSelfContainedDeltaTemplate } from './lk2-template-plan.mjs';
import { parseSelfContainedDeltaTemplateLayout } from './lk2-instantiate.mjs';
import {
  CONTAINER_FLAG_HAS_LK2_BLOB,
  LK2_NO_PARENT_SLOT_I32,
  LK2_ROOT_LOCAL_PARENT_I32,
  decodeLk2Sections,
  encodeLk2Sections,
  instantiatePrebakedLk2Frame,
  mergeLk2IntoAir1,
} from './lk2-sections.mjs';

export * from './lk2-sections.mjs';
export * from './lk2-template-plan.mjs';
export * from './lk2-instantiate.mjs';

export const LK2_BAKER_VERSION = 'lk2-prebake-1';
export const BAKE_TARGET_TOLERANCE_PX = 0.01;
export const DEFAULT_BAKE_VIEWPORT = Object.freeze({ width: 390, height: 844, dpr: 1 });
export const DEFAULT_FULL_BASE_ID = 100000;

export const BAKED_NODE_FLAG_ROOT = 0x01;
export const BAKED_NODE_FLAG_HAS_PLACEHOLDER_TEXT = 0x02;
export const BAKED_NODE_FLAG_HAS_FRAGMENT_SLOT = 0x04;
export const BAKED_NODE_FLAG_IS_SVG_ROOT = 0x08;
export const BAKED_NODE_FLAG_HIDDEN_DISPLAY = 0x10;

function normalizeLocalParent(value, label) {
  if (value === null || value === undefined || value === -1 || value === U32_NONE) return null;
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${label}: invalid parentLocalIndex ${String(value)}`);
  return value;
}

export function bfsOrderNodes(nodesInput) {
  if (!Array.isArray(nodesInput) || nodesInput.length === 0) throw new TypeError('bfsOrderNodes: expected non-empty array');
  const n = nodesInput.length;
  const children = Array.from({ length: n }, () => []);
  const roots = [];
  for (let i = 0; i < n; i += 1) {
    const p = normalizeLocalParent(nodesInput[i].parentLocalIndex, `nodes[${i}]`);
    if (p === null) roots.push(i);
    else {
      if (p >= i) throw new RangeError(`bfsOrderNodes: node ${i} parent ${p} must precede child`);
      children[p].push(i);
    }
  }
  const orderedOriginalIndices = [];
  const queue = roots.slice();
  for (let q = 0; q < queue.length; q += 1) {
    const cur = queue[q];
    orderedOriginalIndices.push(cur);
    for (const kid of children[cur]) queue.push(kid);
  }
  if (orderedOriginalIndices.length !== n) throw new Error('bfsOrderNodes: cycle or unreachable node');

  const newIndexOfOriginal = new Int32Array(n).fill(-1);
  orderedOriginalIndices.forEach((orig, idx) => { newIndexOfOriginal[orig] = idx; });

  const ordered = orderedOriginalIndices.map((orig, newIdx) => {
    const src = nodesInput[orig];
    const pOrig = normalizeLocalParent(src.parentLocalIndex, `nodes[${orig}]`);
    return {
      ...src,
      originalIndex: orig,
      parentLocalIndex: pOrig === null ? null : newIndexOfOriginal[pOrig],
      newIndex: newIdx,
    };
  });

  for (let i = 0; i < n; i += 1) {
    let start = -1;
    let count = 0;
    for (let j = 0; j < n; j += 1) {
      if (ordered[j].parentLocalIndex === i) {
        if (start === -1) start = j;
        count += 1;
      }
    }
    if (count > 0) {
      for (let k = start; k < start + count; k += 1) {
        if (ordered[k].parentLocalIndex !== i) throw new Error('bfsOrderNodes: non-contiguous children after BFS');
      }
      ordered[i].childStartIndex = start;
      ordered[i].childCount = count;
    } else {
      ordered[i].childStartIndex = i;
      ordered[i].childCount = 0;
    }
  }

  return { orderedNodes: ordered, newIndexOfOriginal };
}

export function planTemplateBake(templateInput, options = {}) {
  if (!templateInput || typeof templateInput !== 'object') throw new TypeError('planTemplateBake: template descriptor required');
  const nodesInput = templateInput.nodes;
  if (!Array.isArray(nodesInput) || nodesInput.length === 0) {
    throw new TypeError('planTemplateBake: template must provide non-empty nodes array');
  }
  const viewport = options.viewport || templateInput.viewport || DEFAULT_BAKE_VIEWPORT;
  const gameId = options.gameId || templateInput.gameId || '';
  const frameIndex = options.frameIndex !== undefined ? options.frameIndex : (templateInput.frameIndex || 0);
  const treeKey = options.treeKey || templateInput.treeKey || DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER;
  const treeKeyByteLength = options.treeKeyByteLength || undefined;
  const layouts = templateInput.layouts || options.layouts || null;

  const { orderedNodes } = bfsOrderNodes(nodesInput);
  const siblingOrderCounter = new Map();
  for (const n of orderedNodes) {
    const pKey = n.parentLocalIndex === null ? -1 : n.parentLocalIndex;
    const count = siblingOrderCounter.get(pKey) || 0;
    n.siblingOrder = count;
    siblingOrderCounter.set(pKey, count + 1);
  }

  const lk2Nodes = orderedNodes.map((n, i) => {
    const rec = layouts ? layouts[n.originalIndex] : n;
    const tag = String(n.tag || (rec && rec.tag) || 'div');
    const staticClasses = Array.isArray(n.staticClasses) ? n.staticClasses.slice()
      : (typeof n.staticClasses === 'string' && n.staticClasses ? n.staticClasses.split(/\s+/) : []);
    const style = (rec && rec.style) || n.style || {};
    const textBundle = (rec && rec.textBundle) || n.textBundle || undefined;
    let flags = n.parentLocalIndex === null ? BAKED_NODE_FLAG_ROOT : 0;
    if (tag === 'svg' || n.isSvgRoot) flags |= BAKED_NODE_FLAG_IS_SVG_ROOT;
    if (String(style.display || 'block') === 'none' || (rec && rec.hiddenByAncestor)) flags |= BAKED_NODE_FLAG_HIDDEN_DISPLAY;
    if (rec && rec.hasFragmentSlot) flags |= BAKED_NODE_FLAG_HAS_FRAGMENT_SLOT;
    if (rec && rec.hasPlaceholderText) flags |= BAKED_NODE_FLAG_HAS_PLACEHOLDER_TEXT;
    return {
      localIndex: i,
      originalIndex: n.originalIndex,
      parentLocalIndex: n.parentLocalIndex,
      tag,
      staticClasses,
      childStartIndex: n.childStartIndex,
      childCount: n.childCount,
      order: n.siblingOrder,
      style,
      textBundle,
      text: (rec && rec.text) || n.text || '',
      bakedFlags: flags,
      flags,
      nodeFlags: 0,
      hasPlaceholderText: Boolean(rec && rec.hasPlaceholderText),
      hasFragmentSlot: Boolean(rec && rec.hasFragmentSlot),
      hiddenByAncestor: Boolean(rec && rec.hiddenByAncestor),
      display: String(style.display || 'block'),
      ...(rec && rec.intrinsic ? { intrinsic: rec.intrinsic } : {}),
    };
  });

  const prebake = buildSelfContainedDeltaTemplate({
    nodes: lk2Nodes.map((n) => ({
      parentLocalIndex: n.parentLocalIndex,
      tag: n.tag,
      order: n.order,
      style: n.style,
      textBundle: n.textBundle,
      colSpan: n.colSpan,
      rowSpan: n.rowSpan,
      intrinsic: n.intrinsic,
    })),
    viewport,
    treeKey,
    ...(treeKeyByteLength ? { treeKeyByteLength } : {}),
    frameId: 1,
    styleIdBase: 1,
    textIdBase: 1,
  });

  const nodeIdBase = options.nodeIdBase === undefined ? DEFAULT_FULL_BASE_ID + frameIndex * 1024 : options.nodeIdBase;
  const slots = prebake.slots.map((s, i) => ({
    localIndex: i,
    nodeIdOffset: s.nodeIdOffset,
    localParentIndex: s.localParentIndex,
    parentIdOffset: s.localParentIndex === null ? LK2_NO_PARENT_SLOT_I32 : s.parentIdOffset,
    sourceParentIdOffset: s.parentIdOffset,
    isRoot: s.localParentIndex === null,
  }));

  const layoutMeta = {
    treeKeyMeta: prebake.treeKeyMeta,
    styleDefinitions: prebake.styleDefinitions,
    textDefinitions: prebake.textDefinitions,
    nodeStyleRefSlots: prebake.nodeStyleRefSlots,
    nodeTextRefSlots: prebake.nodeTextRefSlots,
    rootParentSlotOffsets: prebake.rootParentSlotOffsets,
    nodeOrderOffsets: parseSelfContainedDeltaTemplateLayout(prebake.bytes).nodeOrderOffsets,
  };

  const { componentSlots, nodeSlotRanges } = buildComponentSlotsFromDetails({
    slotDetails: templateInput.slotDetails || options.slotDetails || [],
    slotCounts: templateInput.slotCounts || null,
    orderedNodes,
    pathToOwnerBfs: templateInput.pathToOwnerBfs || options.pathToOwnerBfs || null,
  });
  for (let i = 0; i < lk2Nodes.length; i += 1) {
    lk2Nodes[i].firstSlotLocalIdx = nodeSlotRanges[i].firstSlotLocalIdx;
    lk2Nodes[i].slotLocalCount = nodeSlotRanges[i].slotLocalCount;
  }

  const frameDescriptor = {
    frameIndex,
    templateSourceId: templateInput.templateSourceId || '',
    variantKey: templateInput.variantKey || 'default',
    gameId,
    treeKey,
    treeKeyByteLength: prebake.treeKeyMeta.byteLength,
    viewport: { width: prebake.viewport.width, height: prebake.viewport.height, dpr: prebake.viewport.dpr },
    nodeCount: lk2Nodes.length,
    nodeIdBaseHint: nodeIdBase,
    bytes: prebake.bytes,
    slots,
    layoutMeta,
    componentSlots,
    nodes: lk2Nodes,
  };

  return {
    frame: frameDescriptor,
    prebake,
    nodes: lk2Nodes,
    orderedNodes,
    componentSlots,
  };
}

const M0A_SLOT_TYPE_META = Object.freeze({
  TextSlot: Object.freeze({ code: 1, kind: 'text', targetType: 'f32', bpe: 4 }),
  AttrSlot: Object.freeze({ code: 2, kind: 'state', targetType: 'u32', bpe: 4 }),
  ClassSlot: Object.freeze({ code: 3, kind: 'state', targetType: 'u32', bpe: 4 }),
  StyleSlot: Object.freeze({ code: 4, kind: 'progress', targetType: 'f32', bpe: 4 }),
  FragmentSlot: Object.freeze({ code: 5, kind: 'visibility', targetType: 'u16', bpe: 2 }),
});

const SLOT_CONTEXT_CODES = Object.freeze({ text: 1, 'attr-class': 2, 'attr-style': 3, fragment: 4, 'attr-src': 5, 'attr-other': 6 });

function buildComponentSlotsFromDetails(input) {
  const orderedNodes = input.orderedNodes || [];
  const nodeCount = orderedNodes.length;
  const perNodeRaw = Array.from({ length: nodeCount }, () => []);
  const details = Array.isArray(input.slotDetails) ? input.slotDetails : [];

  details.forEach((d, idx) => {
    let owner = null;
    if (d && d.path) {
      if (input.pathToOwnerBfs && input.pathToOwnerBfs.has(d.path)) owner = input.pathToOwnerBfs.get(d.path);
      else if (d.ownerNodeLocalIndex !== undefined && d.ownerNodeLocalIndex !== null) owner = d.ownerNodeLocalIndex;
    } else if (d && d.ownerNodeLocalIndex !== undefined && d.ownerNodeLocalIndex !== null) {
      owner = d.ownerNodeLocalIndex;
    }
    if (owner === null || !Number.isInteger(owner) || owner < 0 || owner >= nodeCount) {
      owner = idx % Math.max(1, nodeCount);
    }
    perNodeRaw[owner].push({ detail: d || {}, ordinalInNode: perNodeRaw[owner].length, globalDetailIndex: idx });
  });

  // Ensure total slot count matches slotDetails (or M0a slotCounts total if slotDetails absent).
  if (details.length === 0 && input.slotCounts) {
    const order = ['TextSlot', 'AttrSlot', 'ClassSlot', 'StyleSlot', 'FragmentSlot'];
    let ordinal = 0;
    for (const k of order) {
      const cnt = input.slotCounts[k] || 0;
      for (let j = 0; j < cnt; j += 1) {
        const owner = nodeCount > 0 ? ordinal % nodeCount : 0;
        perNodeRaw[owner].push({ detail: { type: k, exprIndex: j, context: 'attr-other', attrName: null, path: null }, ordinalInNode: perNodeRaw[owner].length, globalDetailIndex: ordinal });
        ordinal += 1;
      }
    }
  }

  const componentSlots = [];
  const nodeSlotRanges = Array.from({ length: nodeCount }, () => ({ firstSlotLocalIdx: 0, slotLocalCount: 0 }));
  const cursors = { f32: 0, u32: 0, u16: 0 };
  for (let owner = 0; owner < nodeCount; owner += 1) {
    const list = perNodeRaw[owner];
    nodeSlotRanges[owner].firstSlotLocalIdx = componentSlots.length;
    nodeSlotRanges[owner].slotLocalCount = list.length;
    for (const item of list) {
      const d = item.detail;
      let meta = M0A_SLOT_TYPE_META[d.type] || M0A_SLOT_TYPE_META.AttrSlot;
      if (d.type === 'AttrSlot' && d.attrName === 'src') {
        meta = { code: 2, kind: 'image', targetType: 'u32', bpe: 4 };
      }
      const viewKey = meta.targetType === 'f32' ? 'f32' : meta.targetType === 'u16' ? 'u16' : 'u32';
      const byteOffset = cursors[viewKey];
      cursors[viewKey] += meta.bpe;
      const name = `${d.type || 'Slot'}_n${owner}_${item.ordinalInNode}_e${Number.isInteger(d.exprIndex) ? d.exprIndex : 0}`;
      componentSlots.push({
        name,
        kind: meta.kind,
        targetType: meta.targetType,
        byteOffset,
        ownerNodeLocalIndex: owner,
        capacity: 1,
        flags: 0,
        param0: meta.code,
        param1: Number.isInteger(d.exprIndex) ? d.exprIndex : 0,
        param2: SLOT_CONTEXT_CODES[d.context] || 0,
      });
    }
  }
  return { componentSlots, nodeSlotRanges };
}

export function bakeFramesToLk2Sections(plans) {
  if (!Array.isArray(plans) || plans.length === 0) throw new TypeError('bakeFramesToLk2Sections: expected non-empty plans array');
  const lk2Frames = plans.map((p) => {
    const f = p.frame || p;
    return { bytes: f.bytes, slots: f.slots };
  });
  return encodeLk2Sections(lk2Frames);
}

export function buildAir1InputForPlans(plans, options = {}) {
  const templates = plans.map((p, i) => {
    const f = p.frame || p;
    const nodes = (p.nodes || f.nodes || []).map((n, ni) => ({
      parentLocalIndex: n.parentLocalIndex,
      tag: n.tag,
      staticClasses: n.staticClasses || [],
      childStartIndex: n.childStartIndex !== undefined ? n.childStartIndex : ni,
      childCount: n.childCount !== undefined ? n.childCount : 0,
      firstSlotLocalIdx: n.firstSlotLocalIdx !== undefined ? n.firstSlotLocalIdx : 0,
      slotLocalCount: n.slotLocalCount !== undefined ? n.slotLocalCount : 0,
      // IR SEC_NODES nodeFlags uses compiler-defined bit0 = NODE_FLAG_PLACEHOLDER; never set custom LK2 flags here.
      nodeFlags: 0,
    }));
    const templateId = options.templateIdStart !== undefined
      ? assertSafeU32(options.templateIdStart + i, 'templateIdStart')
      : (options.templateIds && options.templateIds[i] !== undefined ? options.templateIds[i] : 0x100000 + i);
    const slots = Array.isArray(f.componentSlots) ? f.componentSlots : (Array.isArray(p.componentSlots) ? p.componentSlots : []);
    return {
      templateSourceId: f.templateSourceId || `template:${i}`,
      variantKey: f.variantKey || 'default',
      templateId,
      nodeCount: nodes.length,
      nodes,
      slots,
      drawPlan: [],
    };
  });
  return {
    templates,
    drawPlan: [],
    allowEmpty: false,
    schemaHash: options.schemaHash,
    engineHash: options.engineHash,
    fontProfileHash: options.fontProfileHash,
    hashes: options.hashes,
    stringsExtra: options.stringsExtra,
  };
}

function assertSafeU32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`${label}: expected u32, got ${String(value)}`);
  return value;
}

export function compilePrebakedLk2Package(plans, options = {}) {
  if (!Array.isArray(plans) || plans.length === 0) throw new TypeError('compilePrebakedLk2Package: expected non-empty plans');
  const lk2 = bakeFramesToLk2Sections(plans);
  const baseInput = options.baseAir1Input || buildAir1InputForPlans(plans, options);
  if (options.baseAir1) {
    const merged = mergeLk2IntoAir1(options.baseAir1, lk2, options);
    return { air1: merged, baseAir1: asUint8Array(options.baseAir1), lk2, mergedFromExistingBase: true };
  }
  const baseAir1 = compileAir1Package(baseInput);
  const merged = mergeLk2IntoAir1(baseAir1, lk2, options);
  return { air1: merged, baseAir1, lk2, baseInput, mergedFromExistingBase: false };
}

export function readbackPrebakedAir1(air1, options = {}) {
  const bytes = asUint8Array(air1);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const container = openContainer(copy.buffer);
  const expectedSchemaHash = options.expectedSchemaHash !== undefined ? options.expectedSchemaHash : DEFAULT_SCHEMA_HASH;

  const result = {
    magic: container.magic,
    formatVersion: container.formatVersion,
    flags: container.flags,
    schemaHash: container.schemaHash,
    engineHash: container.engineHash,
    fontProfileHash: container.fontProfileHash,
    sectionCount: container.sectionCount,
    byteLength: bytes.byteLength,
    sectionTypes: container.sections.map((s) => s.sectionType),
    hasAllLk2Sections: false,
    strideChecks: {},
    lk2: null,
    schemaHashMatches: container.schemaHash === expectedSchemaHash,
    hasLk2BlobFlag: (container.flags & CONTAINER_FLAG_HAS_LK2_BLOB) !== 0,
  };

  const tplSec = container.sectionByType(SEC_LK2_TEMPLATES);
  const dirSec = container.sectionByType(SEC_LK2_FRAME_DIR);
  const slotSec = container.sectionByType(SEC_LK2_VARINT5_SLOTS);
  result.hasAllLk2Sections = Boolean(tplSec && dirSec && slotSec);
  result.strideChecks = {
    SEC_LK2_TEMPLATES: tplSec ? { expected: 1, actual: tplSec.elementStride, ok: tplSec.elementStride === 1 } : null,
    SEC_LK2_FRAME_DIR: dirSec ? { expected: 16, actual: dirSec.elementStride, ok: dirSec.elementStride === 16 } : null,
    SEC_LK2_VARINT5_SLOTS: slotSec ? { expected: 16, actual: slotSec.elementStride, ok: slotSec.elementStride === 16 } : null,
  };

  if (!result.hasAllLk2Sections) return result;
  result.lk2 = decodeLk2Sections(container, options);

  const templatesBytes = container.viewU8(tplSec.index);
  const dirU32 = container.viewU32(dirSec.index);
  const slotsI32 = container.viewI32(slotSec.index);

  result.lk2DirRecords = [];
  for (let i = 0; i < dirSec.elementCount; i += 1) {
    const base = i * 4;
    result.lk2DirRecords.push({
      lk2ByteOffsetInSection: dirU32[base],
      lk2ByteLength: dirU32[base + 1],
      firstSlotIndex: dirU32[base + 2],
      slotCount: dirU32[base + 3],
    });
  }
  result.lk2SlotRecords = [];
  for (let i = 0; i < slotsI32.length; i += 4) {
    result.lk2SlotRecords.push({
      nodeIdOffset: slotsI32[i],
      localIndex: slotsI32[i + 1],
      localParentIndex: slotsI32[i + 2],
      parentIdOffset: slotsI32[i + 3],
    });
  }
  result.templatesBytesLength = templatesBytes.byteLength;
  result.templatesByteLengthMatchesDirEnd = result.lk2.frameCount === 0
    ? templatesBytes.byteLength === 0
    : result.lk2DirRecords[result.lk2.frameCount - 1].lk2ByteOffsetInSection + result.lk2DirRecords[result.lk2.frameCount - 1].lk2ByteLength === templatesBytes.byteLength;
  return result;
}

export function instantiatePrebakedFrameFromSections(source, frameIndex, options = {}) {
  return instantiatePrebakedLk2Frame(source, frameIndex, options);
}

// Pure wasm frame transport for LK2 bytes (alloc -> copy -> patch in wasm memory -> kernel_step -> decode LKO2).
export function stepLk2FrameInWasm(exportsObj, frameBytes, options = {}) {
  if (!exportsObj || typeof exportsObj.alloc !== 'function' || typeof exportsObj.kernel_step !== 'function' || typeof exportsObj.result_ptr !== 'function' || !exportsObj.memory) {
    throw new TypeError('stepLk2FrameInWasm: exportsObj must expose alloc, kernel_step, result_ptr and memory');
  }
  const bytes = asUint8Array(frameBytes);
  const len = bytes.byteLength;
  const ptr = exportsObj.alloc(len);
  const view = new Uint8Array(exportsObj.memory.buffer, ptr, len);
  view.set(bytes);
  const outLen = exportsObj.kernel_step(ptr, len);
  if (!Number.isInteger(outLen) || outLen < 0) throw new Error(`stepLk2FrameInWasm: kernel_step returned invalid length ${outLen}`);
  const resultPtr = exportsObj.result_ptr();
  const outBytes = new Uint8Array(exportsObj.memory.buffer, resultPtr, outLen).slice();
  const decoded = decodeLko2(outBytes, { allowNonZeroStatus: true, ...(options.decodeOptions || {}) });
  return decoded;
}

export function createEmptyFullFrameBytes(treeKey, viewport) {
  const w = new ByteWriter(64);
  w.u8(0x4c).u8(0x4b).u8(0x32).u8(0x00);
  w.u16(2);
  w.u8(0);
  w.u8(0x04);
  w.u32(1);
  w.f32(viewport.width);
  w.f32(viewport.height);
  w.f32(viewport.dpr);
  w.utf8(treeKey);
  w.varint(0);
  w.varint(0);
  w.varint(0);
  w.varint(0);
  return w.finish().slice();
}

export function compareLayoutBoxes(prebakedDecoded, runtimeDecoded, nodeBasePrebaked, nodeBaseRuntime, nodeCount, tolerancePx = BAKE_TARGET_TOLERANCE_PX) {
  const mapA = new Map();
  const mapB = new Map();
  for (const b of prebakedDecoded.boxes || []) mapA.set(b.id - nodeBasePrebaked, b);
  for (const b of runtimeDecoded.boxes || []) mapB.set(b.id - nodeBaseRuntime, b);

  const comparisons = [];
  let maxRectDelta = 0;
  let maxContentDelta = 0;
  let comparedBoxCount = 0;
  let missingCount = 0;

  for (let i = 0; i < nodeCount; i += 1) {
    const a = mapA.get(i);
    const b = mapB.get(i);
    if (!a && !b) continue;
    if (!a || !b) {
      missingCount += 1;
      comparisons.push({ localIndex: i, presentInPrebaked: Boolean(a), presentInRuntime: Boolean(b), maxDelta: Infinity });
      continue;
    }
    let rectDelta = 0;
    let contentDelta = 0;
    for (let k = 0; k < 4; k += 1) {
      rectDelta = Math.max(rectDelta, Math.abs(a.rect[k] - b.rect[k]));
      contentDelta = Math.max(contentDelta, Math.abs(a.content[k] - b.content[k]));
    }
    maxRectDelta = Math.max(maxRectDelta, rectDelta);
    maxContentDelta = Math.max(maxContentDelta, contentDelta);
    comparedBoxCount += 1;
    comparisons.push({ localIndex: i, rectDelta, contentDelta, rectA: a.rect, rectB: b.rect });
  }

  return {
    comparedBoxCount,
    missingCount,
    maxRectDelta,
    maxContentDelta,
    maxDelta: Math.max(maxRectDelta, maxContentDelta),
    tolerancePx,
    pass: missingCount === 0 && maxRectDelta <= tolerancePx && maxContentDelta <= tolerancePx,
    comparisons,
  };
}

export function boxesByLocalIndexFromSoa(soa, nodeBaseId, localIndexToId) {
  const out = new Map();
  for (let slot = 0; slot < soa.boxIds.length; slot += 1) {
    const id = soa.boxIds[slot];
    if (!id) continue;
    out.set(id - nodeBaseId, {
      id,
      rect: Array.from(soa.boxRect.subarray(slot * 4, slot * 4 + 4)),
      content: Array.from(soa.boxContent.subarray(slot * 4, slot * 4 + 4)),
      localIndex: localIndexToId ? localIndexToId.get(id) ?? (id - nodeBaseId) : id - nodeBaseId,
    });
  }
  return out;
}


function snapshotSoaBoxes(soa) {
  const list = [];
  for (let slot = 0; slot < soa.boxIds.length; slot += 1) {
    if (!soa.boxIds[slot]) continue;
    list.push({
      id: soa.boxIds[slot],
      rect: Array.from(soa.boxRect.subarray(slot * 4, slot * 4 + 4)),
      content: Array.from(soa.boxContent.subarray(slot * 4, slot * 4 + 4)),
    });
  }
  return list;
}

function sessionSoaToLocalBoxes(soaList, fullNodes) {
  const map = new Map();
  const idToLocal = new Map(fullNodes.map((n, i) => [n.id, i]));
  for (const b of soaList) {
    const li = idToLocal.has(b.id) ? idToLocal.get(b.id) : -1;
    if (li >= 0) map.set(li, { id: b.id, localIndex: li, rect: b.rect, content: b.content });
  }
  return map;
}

function decodedToLocalBoxes(decoded, nodeBase, fullNodes) {
  const map = new Map();
  if (!decoded || !decoded.boxes) return map;
  const idToLocal = fullNodes ? new Map(fullNodes.map((n, i) => [n.id, i])) : null;
  for (const b of decoded.boxes) {
    const li = idToLocal && idToLocal.has(b.id) ? idToLocal.get(b.id) : b.id - nodeBase;
    map.set(li, { id: b.id, localIndex: li, rect: b.rect, content: b.content });
  }
  return map;
}

function compareLocalBoxMaps(mapA, mapB, nodeCount, tolerancePx) {
  let maxRectDelta = 0;
  let maxContentDelta = 0;
  let comparedBoxCount = 0;
  let missingCount = 0;
  const mismatches = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const a = mapA.get(i);
    const b = mapB.get(i);
    if (!a && !b) continue;
    if (!a || !b) {
      missingCount += 1;
      mismatches.push({ localIndex: i, missing: !a ? 'prebaked' : 'runtime' });
      continue;
    }
    let rd = 0;
    let cd = 0;
    for (let k = 0; k < 4; k += 1) {
      rd = Math.max(rd, Math.abs(a.rect[k] - b.rect[k]));
      cd = Math.max(cd, Math.abs(a.content[k] - b.content[k]));
    }
    maxRectDelta = Math.max(maxRectDelta, rd);
    maxContentDelta = Math.max(maxContentDelta, cd);
    comparedBoxCount += 1;
    if (rd > tolerancePx || cd > tolerancePx) {
      mismatches.push({ localIndex: i, rectDelta: rd, contentDelta: cd, rectA: a.rect, rectB: b.rect });
    }
  }
  return {
    comparedBoxCount,
    missingCount,
    maxRectDelta,
    maxContentDelta,
    maxDelta: Math.max(maxRectDelta, maxContentDelta),
    tolerancePx,
    pass: missingCount === 0 && maxRectDelta <= tolerancePx && maxContentDelta <= tolerancePx,
    mismatches: mismatches.slice(0, 5),
  };
}

function mapToArray(map, limit) {
  const out = [];
  for (const b of map.values()) {
    out.push({ localIndex: b.localIndex, rect: b.rect.map((v) => Math.round(v * 1000) / 1000) });
    if (out.length >= limit) break;
  }
  return out;
}

export function instantiateWasmExportsSync(wasmBytes) {
  const module = new WebAssembly.Module(wasmBytes);
  return new WebAssembly.Instance(module, {}).exports;
}

export function runPrebakedVsRuntimeComparison(plans, wasmBytes, options = {}) {
  const tolerancePx = options.tolerancePx === undefined ? BAKE_TARGET_TOLERANCE_PX : options.tolerancePx;
  const perFrame = [];
  let passCount = 0;
  let failCount = 0;

  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i];
    const f = plan.frame;
    const sourceFrameBytes = options.prebakedFrameOverride && options.prebakedFrameOverride[i]
      ? options.prebakedFrameOverride[i].bytes
      : f.bytes;
    const frameHeader = validateLk2Header(sourceFrameBytes);
    const vp = {
      width: frameHeader.viewport.width,
      height: frameHeader.viewport.height,
      dpr: frameHeader.viewport.dpr,
    };
    const treeKeyPre = frameHeader.treeKey;
    const treeKeyRt = `${treeKeyPre}:rt`;

    const capacity = options.capacity || 8192;
    const preApi = instantiateWasmExportsSync(wasmBytes);
    const rtSessionApi = instantiateWasmExportsSync(wasmBytes);
    const rtWireApi = instantiateWasmExportsSync(wasmBytes);
    const rtSession = new Lk2Session(rtSessionApi, {
      capacity,
      lineCapacity: options.lineCapacity || 32768,
      poolSize: 1,
      treeKeys: [treeKeyRt],
    });

    const initPre = stepLk2FrameInWasm(preApi, createEmptyFullFrameBytes(treeKeyPre, vp));

    const nodeBasePre = (options.nodeBasePrebaked || 2001) + i * 128;
    const nodeBaseRt = (options.nodeBaseRuntime || 1) + i * 128;

    let preBytes;
    if (options.prebakedFrameOverride && options.prebakedFrameOverride[i]) {
      preBytes = new Uint8Array(options.prebakedFrameOverride[i].bytes.byteLength);
      preBytes.set(options.prebakedFrameOverride[i].bytes);
    } else {
      preBytes = new Uint8Array(f.bytes.byteLength);
      preBytes.set(f.bytes);
    }
    const slotsForPatch = options.prebakedFrameOverride && options.prebakedFrameOverride[i]
      ? options.prebakedFrameOverride[i].slots
      : f.slots;

    const desc = slotsForPatch.map((s) => ({
      localIndex: s.localIndex,
      nodeIdOffset: s.nodeIdOffset,
      localParentIndex: s.localParentIndex,
      ...(s.parentIdOffset !== null && s.parentIdOffset !== undefined && s.parentIdOffset >= 0 ? { parentIdOffset: s.parentIdOffset } : {}),
    }));
    patchNodeIds(preBytes, nodeBasePre, desc);
    patchFrameAndViewport(preBytes, 1000 + i, vp.width, vp.height, vp.dpr);

    let preDecoded = null;
    let preError = null;
    try {
      preDecoded = stepLk2FrameInWasm(preApi, preBytes);
    } catch (err) {
      preError = String(err && err.message ? err.message : err);
    }

    const fullPayload = buildFullPayloadForSkeleton({
      nodes: plan.nodes.map((n) => ({
        parentLocalIndex: n.parentLocalIndex,
        tag: n.tag,
        order: n.order,
        style: n.style,
        textBundle: n.textBundle,
        ...(n.intrinsic ? { intrinsic: n.intrinsic } : {}),
      })),
      viewport: vp,
      treeKey: treeKeyRt,
      nodeBaseId: nodeBaseRt,
    });

    let rtSent = null;
    let rtError = null;
    try {
      rtSent = rtSession.sendFull({ ...fullPayload, roots: undefined });
    } catch (err) {
      rtError = String(err && err.message ? err.message : err);
    }

    let rtWireDecoded = null;
    let rtWireError = null;
    try {
      rtWireDecoded = stepLk2FrameInWasm(rtWireApi, compileFullFrame({ ...fullPayload, frameId: 2000 + i }).bytes);
    } catch (err) {
      rtWireError = String(err && err.message ? err.message : err);
    }

    const preMap = decodedToLocalBoxes(preDecoded, nodeBasePre, null);
    const rtSessionMap = rtSent ? sessionSoaToLocalBoxes(snapshotSoaBoxes(rtSession.soa), fullPayload.nodes) : new Map();
    const rtWireMap = decodedToLocalBoxes(rtWireDecoded, nodeBaseRt, fullPayload.nodes);

    const cmpSession = compareLocalBoxMaps(preMap, rtSessionMap, plan.nodes.length, tolerancePx);
    const cmpWire = rtWireDecoded ? compareLocalBoxMaps(preMap, rtWireMap, plan.nodes.length, tolerancePx) : { pass: false, maxDelta: null };

    const passed = Boolean(preDecoded && preDecoded.status === LKO2_STATUS_OK && cmpSession.pass && cmpWire.pass);
    if (passed) passCount += 1;
    else failCount += 1;

    perFrame.push({
      frameIndex: f.frameIndex !== undefined ? f.frameIndex : i,
      gameId: f.gameId || plan.gameId || '',
      templateSourceId: f.templateSourceId || plan.templateSourceId || '',
      variantKey: f.variantKey || 'default',
      treeKey: treeKeyPre,
      nodeCount: plan.nodes.length,
      frameByteLength: f.bytes.byteLength,
      slotCount: f.slots.length,
      initStatus: initPre.status,
      prebakedStatus: preDecoded ? preDecoded.status : null,
      prebakedError: preError,
      prebakedBoxCount: preDecoded ? preDecoded.boxCount : 0,
      runtimeSessionStatus: rtSent ? rtSent.status : null,
      runtimeSessionError: rtError,
      runtimeSessionBoxCount: rtSent ? rtSent.boxCount : 0,
      maxRectDelta: cmpSession.maxRectDelta,
      maxContentDelta: cmpSession.maxContentDelta,
      maxDelta: cmpSession.maxDelta,
      comparedBoxCount: cmpSession.comparedBoxCount,
      missingCount: cmpSession.missingCount,
      mismatches: cmpSession.mismatches,
      rawFullCrossCheck: cmpWire ? { pass: cmpWire.pass, maxDelta: cmpWire.maxDelta, error: rtWireError } : null,
      tolerancePx,
      pass: passed,
      boxSamples: mapToArray(preMap, 2),
    });
  }

  return {
    pass: failCount === 0,
    tolerancePx,
    totalFrames: plans.length,
    passCount,
    failCount,
    maxDeltaOverall: perFrame.reduce((m, r) => Math.max(m, Number.isFinite(r.maxDelta) ? r.maxDelta : 0), 0),
    frames: perFrame,
  };
}

export function verifyPrebakedAir1InWasm(plans, air1Bytes, wasmBytes, options = {}) {
  const readback = readbackPrebakedAir1(air1Bytes);
  if (!readback.hasAllLk2Sections || readback.lk2.frameCount !== plans.length) {
    throw new Error(`verifyPrebakedAir1InWasm: expected ${plans.length} LK2 frame entries in .air1, got ${readback.lk2 ? readback.lk2.frameCount : 'missing'}`);
  }
  const overrides = readback.lk2.frames.map((f) => ({ bytes: f.bytes, slots: f.slots }));
  return runPrebakedVsRuntimeComparison(plans, wasmBytes, { ...options, prebakedFrameOverride: overrides });
}
