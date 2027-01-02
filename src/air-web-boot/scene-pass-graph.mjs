/**
 * Unified WebGL2 scene pass graph for air-web-boot (Phase D, blueprint §4).
 *
 * The single ordered pass list derives deterministically from the live document tree and the
 * render plan paint order. It replaces the retired root-prefix/veil/role heuristic splitter:
 *
 *   [root / below-canvas DOM pass] -> [Game3DNode | Game2DTextureNode] -> [overlay DOM pass]
 *
 * The game node is inserted at the main canvas element's DOM paint position, computed from the
 * document preorder rank (root element backgrounds and ancestors paint below the canvas; the
 * canvas's own and later subtrees paint above it). No colour/alpha/role guessing is involved:
 * an item is below the game node only when its node is an ancestor of the main canvas or
 * precedes the canvas in document order. Root `::after` and later pseudo content always paint
 * above the canvas.
 *
 * Also exports the pure plan-slicing helpers used by the boot wrapped drawPlan (sliced plan and
 * packed views with mirror remapping) and the packed-instance bounds helper used by cumulative
 * backdrop segment replays.
 */

import { INSTANCE_STRIDE_FLOATS } from '../air-contracts/instance-layout.mjs';
import { VNode } from '../air-vnode/nodes.mjs';
import { packRenderPlan } from '../air-runtime/render-plan-pack.mjs';

export { INSTANCE_STRIDE_FLOATS };

function nodeIdOf(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}

/**
 * Collect the document root element node ids (`documentElement` / `body`) for diagnostics and
 * deterministic pass construction.
 */
export function collectRootNodeIds(doc) {
  const ids = new Set();
  if (!doc || typeof doc !== 'object') return ids;
  const documentElementId = nodeIdOf(doc.documentElement);
  if (documentElementId >= 0) ids.add(documentElementId);
  const bodyId = nodeIdOf(doc.body);
  if (bodyId >= 0) ids.add(bodyId);
  return ids;
}

const WALK_GUARD_LIMIT = 200000;
const EMPTY_ORDER = Object.freeze([]);
const EMPTY_RANKS = new Map();
const walkOrderCache = new WeakMap();
const walkOrderStats = { builds: 0, hits: 0, nodeVisits: 0 };

/**
 * DFS preorder node order matching the original recursive/stack walkRank traversal, cached per
 * root element and validated against a flat snapshot of every node's `childNodes` array. The
 * preorder nodeId rank map is derived once here and reused by buildScenePassGraph until the
 * structural snapshot invalidates the entry.
 */
function buildWalkEntry(root) {
  const order = [];
  const kidsRefs = [];
  const lensList = [];
  const flatKids = [];
  const ranks = new Map();
  let rank = 0;
  const stack = [root];
  let top = 1;
  let guard = 0;
  while (top > 0 && guard < WALK_GUARD_LIMIT) {
    guard += 1;
    const node = stack[--top];
    if (!node || typeof node !== 'object') continue;
    order.push(node);
    const id = nodeIdOf(node);
    if (id >= 0 && !ranks.has(id)) {
      ranks.set(id, rank);
      rank += 1;
    }
    const rawKids = node.childNodes;
    const kids = Array.isArray(rawKids) ? rawKids : null;
    kidsRefs.push(kids);
    if (kids === null) {
      lensList.push(-1);
      continue;
    }
    const kidCount = kids.length;
    lensList.push(kidCount);
    for (let j = 0; j < kidCount; j += 1) flatKids.push(kids[j]);
    for (let i = kidCount - 1; i >= 0; i -= 1) stack[top++] = kids[i];
  }
  walkOrderStats.builds += 1;
  const rootKids = Array.isArray(root.childNodes) ? root.childNodes : null;
  return {
    order,
    kidsRefs,
    kidsLens: new Int32Array(lensList),
    flatKids,
    ranks,
    epoch: undefined,
    rootKids,
    rootKidsLength: rootKids ? rootKids.length : -1,
  };
}

function walkEntryMatches(entry) {
  const order = entry.order;
  const kidsRefs = entry.kidsRefs;
  const kidsLens = entry.kidsLens;
  const flatKids = entry.flatKids;
  const length = order.length;
  if (kidsLens.length !== length) return false;
  let k = 0;
  for (let i = 0; i < length; i += 1) {
    const node = order[i];
    if (node === null || typeof node !== 'object') return false;
    const expected = kidsRefs[i];
    const rawKids = node.childNodes;
    if (expected === null) {
      if (Array.isArray(rawKids)) return false;
      continue;
    }
    const kidCount = kidsLens[i];
    if (rawKids !== expected || rawKids.length !== kidCount) return false;
    if (kidCount === 0) continue;
    for (let j = 0; j < kidCount; j += 1) {
      if (rawKids[j] !== flatKids[k + j]) return false;
    }
    k += kidCount;
  }
  return true;
}

/**
 * O(1) topology epoch for genuine VNode roots (excluding Document nodes). `VNode._childListEpoch`
 * advances on every `linkChild`/`unlinkChild` and every `DIRTY.CHILD_LIST` `_enqueueDirty`
 * (covering all DOM insert/remove/replace/innerHTML/textContent/adopt paths). Root-level
 * `childNodes` reference + length are also checked so direct array writes on the root itself
 * (e.g. `root.childNodes.push`) never serve a stale root child list. Document roots (`nodeType
 * === 9`) and plain JS mock trees (not `instanceof VNode`) never use epoch and always run
 * walkEntryMatches.
 */
function vnodeEpochOf(root) {
  if (!(root instanceof VNode)) return -1;
  // VirtualDocument.textContent rewrites `doc.childNodes` directly via _recordDirty
  // (not _enqueueDirty), so Document roots always stay on the full structural check.
  if (root.nodeType === 9) return -1;
  const epoch = VNode._childListEpoch;
  return typeof epoch === 'number' ? epoch : -1;
}

function collectWalkEntry(root) {
  if (!root || typeof root !== 'object') return null;
  const epoch = vnodeEpochOf(root);
  let entry = walkOrderCache.get(root);
  if (entry) {
    let hit = false;
    if (epoch >= 0) {
      if (entry.epoch === epoch
        && root.childNodes === entry.rootKids
        && (entry.rootKids === null || entry.rootKids.length === entry.rootKidsLength)) {
        hit = true;
      } else if (walkEntryMatches(entry)) {
        entry.epoch = epoch;
        entry.rootKids = Array.isArray(root.childNodes) ? root.childNodes : null;
        entry.rootKidsLength = entry.rootKids ? entry.rootKids.length : -1;
        hit = true;
      }
    } else if (walkEntryMatches(entry)) {
      hit = true;
    }
    if (hit) {
      walkOrderStats.hits += 1;
      walkOrderStats.nodeVisits += entry.order.length;
      return entry;
    }
  }
  entry = buildWalkEntry(root);
  if (epoch >= 0) entry.epoch = epoch;
  walkOrderCache.set(root, entry);
  walkOrderStats.nodeVisits += entry.order.length;
  return entry;
}

function collectWalkOrder(root) {
  if (!root || typeof root !== 'object') return EMPTY_ORDER;
  const entry = collectWalkEntry(root);
  return entry ? entry.order : EMPTY_ORDER;
}

export function walkRank(root, visit) {
  if (!root || typeof root !== 'object') return;
  if (typeof visit !== 'function') return;
  const order = collectWalkOrder(root);
  for (let i = 0; i < order.length; i += 1) visit(order[i]);
}

export function scenePassWalkOrder(root) {
  return collectWalkOrder(root);
}

export function scenePassWalkStats() {
  return { ...walkOrderStats };
}

export function resetScenePassWalkStats() {
  walkOrderStats.builds = 0;
  walkOrderStats.hits = 0;
  walkOrderStats.nodeVisits = 0;
}

const ancestorIdScratch = new Array(1024);

/** Fill the module scratch with the main canvas ancestor ids; returns the used count (no alloc). */
function fillAncestorIds(node) {
  let count = 0;
  let cur = node && typeof node === 'object' ? node.parentNode : null;
  let guard = 0;
  while (cur && typeof cur === 'object' && guard < 1024) {
    const id = nodeIdOf(cur);
    if (id >= 0) ancestorIdScratch[count++] = id;
    cur = cur.parentNode;
    guard += 1;
  }
  return count;
}

function ancestorIdsContain(count, nodeId) {
  for (let i = 0; i < count; i += 1) {
    if (ancestorIdScratch[i] === nodeId) return true;
  }
  return false;
}

/**
 * Build the deterministic ordered scene pass graph for one render tick.
 *
 * @param {object} input
 * @param {object|null} input.doc      live VirtualDocument (single tree)
 * @param {object|null} input.plan     renderer draw input carrying `items`
 * @param {object|null} input.mainCanvas main game canvas element (or null)
 * @param {'3d'|'2d'|'none'} input.gameKind game node kind inserted into the graph
 * @returns {{ passKind: '3d'|'2d'|'none', insertionIndex: number, total: number,
 *             rootIds: Set<number>, passes: object[] }}
 */
export function buildScenePassGraph(input = {}) {
  const doc = input.doc && typeof input.doc === 'object' ? input.doc : null;
  const plan = input.plan && typeof input.plan === 'object' ? input.plan : null;
  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  const total = items.length;
  const mainCanvas = input.mainCanvas && typeof input.mainCanvas === 'object' ? input.mainCanvas : null;
  const gameKind = input.gameKind === '3d' || input.gameKind === '2d' ? input.gameKind : 'none';
  let insertionIndex = 0;
  if (mainCanvas && total > 0 && gameKind !== 'none') {
    const documentElementId = doc ? nodeIdOf(doc.documentElement) : -1;
    const bodyId = doc ? nodeIdOf(doc.body) : -1;
    let ranks = null;
    if (doc && doc.documentElement) {
      const walkEntry = collectWalkEntry(doc.documentElement);
      ranks = walkEntry ? walkEntry.ranks : null;
    }
    if (!ranks) ranks = EMPTY_RANKS;
    const canvasId = nodeIdOf(mainCanvas);
    const canvasRank = canvasId >= 0 ? ranks.get(canvasId) : undefined;
    const ancestorCount = fillAncestorIds(mainCanvas);
    let count = 0;
    while (count < total) {
      const item = items[count];
      if (!item || typeof item !== 'object') break;
      const pseudo = item.pseudo;
      if (pseudo !== undefined && pseudo !== null && pseudo !== '::before') break;
      const nodeId = Number.isInteger(item.nodeId) ? item.nodeId : nodeIdOf(item);
      if (!Number.isInteger(nodeId)) break;
      if ((documentElementId >= 0 && nodeId === documentElementId)
        || (bodyId >= 0 && nodeId === bodyId)) {
        count += 1;
        continue;
      }
      if (ancestorCount > 0 && ancestorIdsContain(ancestorCount, nodeId)) {
        count += 1;
        continue;
      }
      const itemRank = ranks.get(nodeId);
      if (itemRank === undefined || canvasRank === undefined || itemRank >= canvasRank) break;
      count += 1;
    }
    insertionIndex = count;
  }
  const passes = [];
  if (gameKind === 'none') {
    passes.push({ kind: 'game', label: 'GameDrain', start: 0, end: 0 });
  }
  if (insertionIndex > 0) {
    passes.push({ kind: 'dom', label: 'root-background', start: 0, end: insertionIndex });
  }
  if (gameKind !== 'none') {
    passes.push({
      kind: gameKind === '3d' ? 'game3d' : 'game2d',
      label: gameKind === '3d' ? 'Game3DNode' : 'Game2DTextureNode',
      start: insertionIndex,
      end: insertionIndex,
    });
  }
  if (insertionIndex < total) {
    passes.push({ kind: 'dom', label: 'overlay', start: insertionIndex, end: total });
  }
  return { passKind: gameKind, insertionIndex, total, rootIds: collectRootNodeIds(doc), passes };
}

function readValidInstanceRanges(rangesSource, itemTotal, declaredInstances, bufferInstanceCapacity) {
  if (!rangesSource) return null;
  const ranges = (ArrayBuffer.isView(rangesSource.table) || Array.isArray(rangesSource.table))
    ? rangesSource.table : null;
  if (!ranges || itemTotal < 0 || ranges.length < itemTotal * 2) return null;
  const rows = rangesSource.count !== undefined ? rangesSource.count : Math.floor(ranges.length / 2);
  if (!Number.isInteger(rows) || rows < itemTotal) return null;
  if (!Number.isInteger(declaredInstances) || declaredInstances < 0) return null;
  if (declaredInstances * INSTANCE_STRIDE_FLOATS > bufferInstanceCapacity * INSTANCE_STRIDE_FLOATS) return null;
  let expected = 0;
  for (let i = 0; i < itemTotal; i += 1) {
    const st = Number(ranges[i * 2]);
    const ct = Number(ranges[i * 2 + 1]);
    if (!Number.isInteger(st) || st !== expected || !Number.isInteger(ct) || ct < 1) return null;
    expected += ct;
  }
  if (expected !== declaredInstances) return null;
  return ranges;
}

/**
 * Count the instances actually packed into a draw input's buffer (or, for cumulative
 * item-prefix buffers without an instance-range table, the buffered item prefix that
 * boot.mjs passes back as the item `viewEnd` of `sliceDrawPlanView(start, viewEnd)`).
 */
export function bufferedInstanceCount(planArg) {
  if (!planArg || typeof planArg !== 'object') return 0;
  const items = Array.isArray(planArg.items) ? planArg.items : null;
  const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
  if (!items || !instances) return 0;
  const total = items.length;
  if (total === 0) return 0;
  const capacity = Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
  const declared = planArg.count !== undefined ? planArg.count : planArg.instanceCount;
  const raw = Number.isInteger(declared) && declared >= 0 ? declared : capacity;
  if (!Number.isInteger(raw) || raw <= 0 || capacity <= 0) return 0;
  const packedSource = planArg.packed && typeof planArg.packed === 'object' ? planArg.packed : null;
  const rangesSource = planArg.itemInstanceRanges
    ? { table: planArg.itemInstanceRanges, count: planArg.itemInstanceRangeCount }
    : (packedSource && packedSource.itemInstanceRanges
      ? { table: packedSource.itemInstanceRanges, count: packedSource.itemInstanceRangeCount }
      : null);
  if (rangesSource && readValidInstanceRanges(rangesSource, total, raw, capacity)) return raw;
  return Math.min(total, raw, capacity);
}

function withoutPrecomputedBatches(source) {
  const copy = { ...source };
  delete copy.batches;
  delete copy.batchesInfo;
  return copy;
}

function remapIndex(index, start, count) {
  return Number.isInteger(index) && index >= start && index < start + count ? index - start : -1;
}

function compareAscending(a, b) {
  return a - b;
}

function sliceMirrorEntries(entries, start, end) {
  if (!Array.isArray(entries)) return entries;
  const count = end - start;
  const out = [];
  const entryCount = entries.length;
  for (let i = 0; i < entryCount; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object' || !Number.isInteger(entry.itemIndex)) continue;
    const mapped = remapIndex(entry.itemIndex, start, count);
    if (mapped < 0) continue;
    out.push(mapped === entry.itemIndex ? entry : { ...entry, itemIndex: mapped });
  }
  return out;
}

function sliceTextRunMirror(runs, start, end) {
  if (!Array.isArray(runs)) return runs;
  const count = end - start;
  const out = [];
  const runCount = runs.length;
  for (let i = 0; i < runCount; i += 1) {
    const run = runs[i];
    if (!run || typeof run !== 'object' || !Number.isInteger(run.instanceIndex)) continue;
    const mapped = remapIndex(run.instanceIndex, start, count);
    if (mapped < 0) continue;
    out.push(mapped === run.instanceIndex ? run : { ...run, instanceIndex: mapped });
  }
  return out;
}

function sliceBackgroundLayersMirror(entries, start, end) {
  if (!Array.isArray(entries)) return entries;
  const count = end - start;
  const out = [];
  const entryCount = entries.length;
  for (let i = 0; i < entryCount; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    const layers = [];
    if (Array.isArray(entry.layers)) {
      const sourceLayers = entry.layers;
      const layerCount = sourceLayers.length;
      for (let j = 0; j < layerCount; j += 1) {
        const layer = sourceLayers[j];
        if (!layer || typeof layer !== 'object' || !Number.isInteger(layer.itemIndex)) continue;
        const mapped = remapIndex(layer.itemIndex, start, count);
        if (mapped >= 0) layers.push(mapped === layer.itemIndex ? layer : { ...layer, itemIndex: mapped });
      }
    }
    if (layers.length === 0) continue;
    const mappedEntry = { ...entry, layers };
    if (Number.isInteger(entry.itemIndex)) {
      const mapped = remapIndex(entry.itemIndex, start, count);
      if (mapped >= 0) mappedEntry.itemIndex = mapped;
      else delete mappedEntry.itemIndex;
    }
    out.push(mappedEntry);
  }
  return out;
}

/**
 * Slice a renderer draw view to `items[start..end)` while keeping plan/packed mirrors aligned
 * (0-based slice indices) and dropping full-plan precomputed batch descriptors.
 */
export function sliceDrawPlanView(planArg, packedArg, start, end) {
  const items = planArg.items.slice(start, end);
  const itemCount = items.length;
  const stride = INSTANCE_STRIDE_FLOATS;
  const packedSource = packedArg && typeof packedArg === 'object' ? packedArg : null;
  const planPackedSource = planArg.packed && typeof planArg.packed === 'object' ? planArg.packed : null;
  const sourcePlanInstances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
  const sourcePackedBuffer = packedSource && ArrayBuffer.isView(packedSource.buffer)
    ? packedSource.buffer : null;
  const rangesSource = planArg.itemInstanceRanges
    ? { table: planArg.itemInstanceRanges, count: planArg.itemInstanceRangeCount }
    : (packedSource && packedSource.itemInstanceRanges
      ? { table: packedSource.itemInstanceRanges, count: packedSource.itemInstanceRangeCount }
      : (planPackedSource && planPackedSource.itemInstanceRanges
        ? { table: planPackedSource.itemInstanceRanges, count: planPackedSource.itemInstanceRangeCount }
        : null));
  const declaredPackedInstances = packedSource && Number.isInteger(packedSource.instanceCount)
    ? packedSource.instanceCount
    : (Number.isInteger(planArg.count) ? planArg.count
      : (Number.isInteger(planArg.instanceCount) ? planArg.instanceCount
        : (sourcePlanInstances ? Math.floor(sourcePlanInstances.length / stride) : -1)));
  const sourceBuffer = sourcePlanInstances || sourcePackedBuffer;
  const sourceCapacity = sourceBuffer ? Math.floor(sourceBuffer.length / stride) : 0;
  const ranges = sourceBuffer
    ? readValidInstanceRanges(rangesSource, planArg.items.length, declaredPackedInstances, sourceCapacity)
    : null;

  let instances;
  let packedBuffer;
  let instanceCount = itemCount;
  let slicedRanges = null;
  let repacked = null;
  if (ranges) {
    const instStart = start < planArg.items.length ? Number(ranges[start * 2]) : declaredPackedInstances;
    const lastRow = Math.min(end, planArg.items.length);
    const instEnd = lastRow > start ? Number(ranges[(lastRow - 1) * 2]) + Number(ranges[(lastRow - 1) * 2 + 1]) : instStart;
    instances = sourceBuffer.subarray(instStart * stride, instEnd * stride);
    instanceCount = instEnd - instStart;
    packedBuffer = sourcePackedBuffer
      ? (instStart === 0 && instEnd * stride === sourcePackedBuffer.length
        ? sourcePackedBuffer : sourcePackedBuffer.subarray(instStart * stride, instEnd * stride))
      : instances;
    slicedRanges = new Uint32Array(itemCount * 2);
    let cursor = 0;
    for (let i = 0; i < itemCount; i += 1) {
      const ct = Number(ranges[(start + i) * 2 + 1]);
      slicedRanges[i * 2] = cursor;
      slicedRanges[i * 2 + 1] = ct;
      cursor += ct;
    }
  } else {
    const packedCount = sourcePackedBuffer ? Math.floor(sourcePackedBuffer.length / stride) : -1;
    const planCount = sourcePlanInstances ? Math.floor(sourcePlanInstances.length / stride) : -1;
    const oneToOne = planArg.items.length === 0
      || ((declaredPackedInstances < 0 || declaredPackedInstances === planArg.items.length)
        && (packedCount < 0 || packedCount === planArg.items.length || packedCount >= planArg.items.length)
        && (planCount < 0 || planCount === planArg.items.length)
        && !(declaredPackedInstances > planArg.items.length));
    if (oneToOne && sourcePlanInstances && end * stride <= sourcePlanInstances.length) {
      instances = sourcePlanInstances.subarray(start * stride, end * stride);
      instanceCount = itemCount;
      packedBuffer = packedSource && sourcePackedBuffer && sourcePackedBuffer.length >= end * stride
        ? (start === 0 && end * stride === sourcePackedBuffer.length
          ? sourcePackedBuffer : sourcePackedBuffer.subarray(start * stride, end * stride))
        : instances;
    } else {
      repacked = packRenderPlan(withoutPrecomputedBatches({ ...planArg, items }), { clipTable: planArg.clipTable });
      instances = repacked.buffer;
      instanceCount = repacked.instanceCount;
      packedBuffer = repacked.buffer;
    }
  }

  const packed = packedSource
    ? {
      ...withoutPrecomputedBatches(packedSource),
      buffer: packedBuffer,
      instanceCount,
      strideFloats: stride,
      floatLength: instanceCount * stride,
      byteLength: instanceCount * stride * 4,
    }
    : (repacked || packedSource);
  const plan = {
    ...withoutPrecomputedBatches(planArg),
    items,
    itemCount,
    instances,
    count: instanceCount,
    instanceCount,
    packed: packedSource ? packed : (repacked || planArg.packed),
  };
  if (ranges || slicedRanges) {
    plan.itemInstanceRanges = slicedRanges;
    plan.itemInstanceRangeCount = itemCount;
    if (packed && typeof packed === 'object') {
      packed.itemInstanceRanges = slicedRanges;
      packed.itemInstanceRangeCount = itemCount;
    }
    const streamTag = (packedSource && packedSource.instanceStream) || planArg.instanceStream;
    if (streamTag !== undefined) {
      plan.instanceStream = streamTag;
      if (packed && typeof packed === 'object') packed.instanceStream = streamTag;
    }
  } else {
    delete plan.itemInstanceRanges;
    delete plan.itemInstanceRangeCount;
    delete plan.instanceStream;
    if (packed && typeof packed === 'object') {
      delete packed.itemInstanceRanges;
      delete packed.itemInstanceRangeCount;
      delete packed.instanceStream;
    }
  }
  if (repacked) {
    if (repacked.clipTable !== undefined) {
      plan.clipTable = repacked.clipTable;
      if (packed && typeof packed === 'object') packed.clipTable = repacked.clipTable;
    }
    if (repacked.gradTable !== undefined && plan.gradTable === undefined) plan.gradTable = repacked.gradTable;
  }
  const sourcePackedInstances = sourcePackedBuffer
    ? Math.floor(sourcePackedBuffer.length / stride)
    : -1;
  if (slicedRanges) {
    const meta = [];
    const sourceMeta = Array.isArray(planArg.meta) ? planArg.meta : null;
    const totalItems = planArg.items.length;
    const itemAligned = sourceMeta !== null && (
      (sourceMeta.length >= totalItems && sourceMeta.length < declaredPackedInstances)
      || (sourceMeta.length === totalItems && declaredPackedInstances > totalItems)
    );
    if (sourceMeta !== null && !itemAligned && sourceMeta.length >= declaredPackedInstances) {
      const metaStart = start < totalItems ? Number(ranges[start * 2]) : declaredPackedInstances;
      const lastRow = Math.min(end, totalItems);
      const metaEnd = lastRow > start
        ? Number(ranges[(lastRow - 1) * 2]) + Number(ranges[(lastRow - 1) * 2 + 1])
        : metaStart;
      for (let k = metaStart; k < metaEnd; k += 1) {
        meta.push(sourceMeta[k] === undefined && itemCount > 0 ? items[0] : sourceMeta[k]);
      }
    } else {
      for (let i = 0; i < itemCount; i += 1) {
        const srcIndex = start + i;
        const owner = sourceMeta !== null && srcIndex < sourceMeta.length && sourceMeta[srcIndex] !== undefined
          ? sourceMeta[srcIndex]
          : items[i];
        const ct = slicedRanges[i * 2 + 1];
        for (let j = 0; j < ct; j += 1) meta.push(owner);
      }
    }
    plan.meta = meta;
    if (packed && typeof packed === 'object') packed.meta = meta;
  } else {
    const metaAligned = Array.isArray(planArg.meta) && (
      planArg.meta.length === planArg.items.length
      || (sourcePackedInstances >= 0 && planArg.meta.length === sourcePackedInstances)
    );
    if (metaAligned) {
      plan.meta = planArg.meta.slice(start, end);
    } else {
      delete plan.meta;
    }
    if (packed && Array.isArray(packed.meta)) {
      if (metaAligned) packed.meta = plan.meta;
      else delete packed.meta;
    }
  }
  if ('boxes' in planArg) plan.boxes = sliceMirrorEntries(planArg.boxes, start, end);
  if ('images' in planArg) plan.images = sliceMirrorEntries(planArg.images, start, end);
  if ('backdropBlurs' in planArg) plan.backdropBlurs = sliceMirrorEntries(planArg.backdropBlurs, start, end);
  if ('textRuns' in planArg) plan.textRuns = sliceTextRunMirror(planArg.textRuns, start, end);
  if ('backgroundLayers' in planArg) plan.backgroundLayers = sliceBackgroundLayersMirror(planArg.backgroundLayers, start, end);
  if (Array.isArray(planArg.texturePages)) {
    const pages = [];
    const sourceItems = planArg.items;
    for (let i = start; i < end; i += 1) {
      const it = sourceItems[i];
      if (it && Number.isFinite(it.texOrAtlasPage)) pages.push(Math.max(0, Math.trunc(it.texOrAtlasPage)));
    }
    pages.sort(compareAscending);
    let unique = 0;
    for (let i = 0; i < pages.length; i += 1) {
      if (i === 0 || pages[i] !== pages[unique - 1]) {
        pages[unique] = pages[i];
        unique += 1;
      }
    }
    pages.length = unique;
    plan.texturePages = pages;
  }
  return { plan, packed };
}
