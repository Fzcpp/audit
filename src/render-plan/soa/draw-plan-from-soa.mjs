// Kernel boxesSoA -> render-plan draw items -> buildDrawPlan / createSceneBuilder -> order-IB.
// Pure JS, browser-safe: no Node built-ins, no host globals, no WebGL calls.
//
// Both 'pool' and 'scene-builder' bridge modes build draw items with the SAME normalization,
// apply the SAME viewport culling on real SoA rects, and call the SAME order.mjs buildDrawPlan
// + order-ib buildOrderIb functions with per-family strides (resolveInstanceStride) and one
// persistent NumericClipInterner per bridge. In 'scene-builder' mode a real SceneBuilder is
// also maintained (components keyed by stable nodeKey, slots recycled via a free list so scene
// slots stay stable while a node lives and are reused after removal), and frame.plan / frame.ib
// are set to that authoritative shared result.

import { buildDrawPlan } from '../order.mjs';
import {
  buildOrderIb,
  buildPackedSubmissions,
  diffOrderIndex,
  resolveInstanceStride,
  resolveSlotSpan,
  VEC_STRIDE,
  TEX_STRIDE,
  DEFAULT_SLOT_SPAN,
} from '../order-ib.mjs';
import { cullItemsByViewport } from '../visibility.mjs';
import {
  normalizeBatchKey,
  normalizePassIsland,
  blendModeName,
  programFamilyName,
} from '../batch-key.mjs';
import {
  createNumericClipInterner,
  createSceneBuilder,
} from '../../scene-assembler/scene-builder.mjs';
import { buildUploadBatches, mergeByteRanges } from '../../scene-assembler/dirty-upload.mjs';
import {
  readKernelSoa,
  resolveSoaMapping,
  resolveInstanceFamily,
  resolvePrimMode,
  resolveSpecProgramFamilyInput,
  resolveSpecBlendMode,
  computeSoaFieldPatches,
  PRIM_KIND_TO_MODE,
  requireNonNegativeInt,
  requirePositiveInt,
} from './instance-mapping.mjs';

const PRIMITIVE_KIND_BY_PRIM_MODE = Object.freeze({
  0: 'rect',
  1: 'ring',
  2: 'gradient',
  3: 'dashRing',
});

export { resolveInstanceStride, resolveSlotSpan, VEC_STRIDE, TEX_STRIDE, DEFAULT_SLOT_SPAN };

function safeDescribeDrawValue(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value.slice(0, 64));
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    return typeof value;
  } catch {
    return typeof value;
  }
}

function requireDrawOptionsObject(options, label) {
  if (options === undefined || options === null) return {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${label}: expected an options object, got ${safeDescribeDrawValue(options)}`);
  }
  return options;
}

function readDrawOption(options, key, label) {
  try {
    return options[key];
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw err;
    throw new RangeError(`${label}: failed to read field ${key}`);
  }
}

function requireFiniteDrawNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite number, got ${safeDescribeDrawValue(value)}`);
  }
  return value === 0 ? 0 : value;
}

function requireByteOffsetDraw(value, label) {
  const v = requireNonNegativeInt(value, label);
  if (v % 4 !== 0) {
    throw new RangeError(`${label}: expected 4-byte aligned non-negative integer, got ${safeDescribeDrawValue(value)}`);
  }
  return v;
}

function requireDrawOverflowPolicy(rawPolicy) {
  if (rawPolicy === undefined || rawPolicy === null) return 'count';
  if (rawPolicy === 'count' || rawPolicy === 'grow') return rawPolicy;
  throw new RangeError(`overflowPolicy must be 'count' or 'grow', got ${safeDescribeDrawValue(rawPolicy)}`);
}

function resolveDrawCapacitySlots(options) {
  const cap = readDrawOption(options, 'capacitySlots', 'options');
  const poolCap = readDrawOption(options, 'poolSlotCapacity', 'options');
  const hasCap = cap !== undefined && cap !== null;
  const hasPool = poolCap !== undefined && poolCap !== null;
  if (hasCap && hasPool) {
    const a = requirePositiveInt(cap, 'options.capacitySlots');
    const b = requirePositiveInt(poolCap, 'options.poolSlotCapacity');
    if (a !== b) throw new RangeError(`capacitySlots (${a}) and poolSlotCapacity (${b}) disagree`);
    return a;
  }
  if (hasCap) return requirePositiveInt(cap, 'options.capacitySlots');
  if (hasPool) return requirePositiveInt(poolCap, 'options.poolSlotCapacity');
  return null;
}

function resolveDrawSlotSpanOptions(options) {
  const slotSpan = readDrawOption(options, 'slotSpan', 'options');
  const poolByteOffset = readDrawOption(options, 'poolByteOffset', 'options');
  const packedBaseByteOffset = readDrawOption(options, 'packedBaseByteOffset', 'options');
  const gpuByteOffset = readDrawOption(options, 'gpuByteOffset', 'options');
  return {
    slotSpan: slotSpan === undefined ? undefined : requirePositiveInt(slotSpan, 'options.slotSpan'),
    poolByteOffset: poolByteOffset === undefined ? undefined : requireByteOffsetDraw(poolByteOffset, 'options.poolByteOffset'),
    packedBaseByteOffset: packedBaseByteOffset === undefined ? undefined : requireByteOffsetDraw(packedBaseByteOffset, 'options.packedBaseByteOffset'),
    gpuByteOffset: gpuByteOffset === undefined ? undefined : requireByteOffsetDraw(gpuByteOffset, 'options.gpuByteOffset'),
  };
}

function requireDrawSpecStride(spec, label) {
  let raw;
  try {
    raw = spec.stride;
  } catch {
    throw new RangeError('spec.stride: failed to read stride');
  }
  if (raw === undefined || raw === null) return undefined;
  return requirePositiveInt(raw, 'spec.stride');
}

function readSpecFieldForDraw(spec, key, label) {
  try {
    return spec[key];
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw err;
    throw new RangeError(`${label}.${key}: failed to read field`);
  }
}

function primitiveKindOf(spec, familyKind = 'vec') {
  if (spec.primitiveKind !== undefined) {
    if (spec.primitiveKind === null) {
      // Fall through to primKind/primMode resolution below; the pool field-patch
      // path treats a null primitiveKind the same way, so the draw item must agree.
    } else {
      resolvePrimMode(spec);
      return String(spec.primitiveKind);
    }
  }
  if (spec.primKind !== undefined && typeof spec.primKind === 'string') {
    const lower = spec.primKind.toLowerCase();
    if (lower === 'fill' || lower === 'rect' || lower === 'border' || lower === 'ring'
      || lower === 'gradient' || lower === 'dash' || lower === 'dashring') {
      return spec.primKind;
    }
    if (lower === 'glyph' || lower === 'text') return 'glyph';
    if (lower === 'image' || lower === 'texture') return 'image';
    if (familyKind === 'tex') return 'image';
  }
  if (familyKind === 'tex' && (spec.primMode === undefined || spec.primMode === null)) return 'image';
  return PRIMITIVE_KIND_BY_PRIM_MODE[resolvePrimMode(spec)] || 'rect';
}

function safePrimModeForItem(spec, familyKind) {
  if (spec.primMode !== undefined && spec.primMode !== null) return spec.primMode;
  if (familyKind === 'tex') {
    if (spec.primKind === undefined || spec.primKind === null) return 0;
    const key = typeof spec.primKind === 'string' ? spec.primKind.toLowerCase() : '';
    if (key === 'glyph' || key === 'text' || key === 'image' || key === 'texture') return 0;
    if (Object.prototype.hasOwnProperty.call(PRIM_KIND_TO_MODE, key)) return PRIM_KIND_TO_MODE[key];
    return 0;
  }
  return resolvePrimMode(spec);
}

function familyOptionsOf(options = {}) {
  return {
    programFamily: options.programFamily,
    defaultProgramFamily: options.defaultProgramFamily,
  };
}

function normalizeIslandForInput(rawPassIsland) {
  const island = normalizePassIsland(rawPassIsland);
  if (!island) return undefined;
  return { kind: island.kind, id: island.slot };
}

function normalizeBarrierForInput(spec) {
  if (spec.barrier === undefined || spec.barrier === null || spec.barrier === false) return undefined;
  if (spec.barrier === true) return true;
  if (typeof spec.barrier === 'string') return spec.barrier.length > 0 ? spec.barrier : true;
  if (typeof spec.barrier === 'object') return spec.barrier;
  return Boolean(spec.barrier);
}

function buildNormalizedBatchInput(spec, options, clipInterner) {
  const input = spec.batchKeyFields && typeof spec.batchKeyFields === 'object'
    ? { ...spec.batchKeyFields }
    : {};

  const topKeys = [
    'programFamily', 'programKind', 'samplerMode', 'blendMode', 'blendState',
    'textureSet', 'texBinding', 'auxTexId', 'passIsland', 'targetId',
    'clipSetId', 'scissorId', 'fragVariant', 'flags',
  ];
  for (const key of topKeys) {
    if (spec[key] !== undefined && input[key] === undefined) input[key] = spec[key];
  }

  // Force canonical program family from the single resolver so spec.batchKeyFields.programFamily /
  // programKind can never diverge from the pool instance record layout.
  const canonicalFamily = resolveSpecProgramFamilyInput(spec, familyOptionsOf(options));
  input.programFamily = canonicalFamily;
  delete input.programKind;

  const resolvedBlend = resolveSpecBlendMode(spec, familyOptionsOf(options));
  delete input.blendMode;
  delete input.blendState;
  if (typeof resolvedBlend === 'number') input.blendState = resolvedBlend;
  else input.blendMode = resolvedBlend;

  const clipChain = spec.clipChain !== undefined ? spec.clipChain : spec.clips;
  if (input.clipSetId === undefined) {
    if (clipChain !== undefined && clipChain !== null && clipInterner) {
      input.clipSetId = clipInterner.internClipSet(clipChain);
    } else {
      input.clipSetId = 0;
    }
  }

  return normalizeBatchKey(input);
}

function normalizedKeyToBatchWords(normalizedKey) {
  const word0 = (
    normalizedKey.programKind
    | (normalizedKey.samplerMode << 3)
    | (normalizedKey.targetId << 6)
    | (normalizedKey.blendState << 12)
    | (normalizedKey.scissorId << 14)
    | (normalizedKey.fragVariant << 22)
  ) >>> 0;
  const word1 = normalizedKey.clipSetId >>> 0;
  const word2 = (normalizedKey.texBinding | (normalizedKey.auxTexId << 16)) >>> 0;
  return [word0, word1, word2];
}

function buildDrawItemForEntry(soa, entry, normalizedKey, idAllocator, options) {
  const i = entry.soaIndex;
  const spec = entry.spec;
  const key = normalizedKey;
  const programFamily = programFamilyName(key.programKind);
  const family = resolveInstanceFamily(programFamily);
  const defaultId = `soa:${typeof entry.nodeKey}:${String(entry.nodeKey)}`;
  const rawId = readSpecFieldForDraw(spec, 'id', 'spec');
  const id = idAllocator(rawId !== undefined ? rawId : defaultId);
  const primMode = safePrimModeForItem(spec, family);

  const item = {
    id,
    slotId: entry.slotId,
    instanceSlot: entry.slotIndexInPool,
    slotIndexInPool: entry.slotIndexInPool,
    nodeKey: entry.nodeKey,
    nodeId: entry.nodeId,
    soaIndex: i,
    primitiveKind: primitiveKindOf(spec, family),
    primMode,
    programFamily,
    blendMode: blendModeName(key.blendState),
    textureSet: [key.texBinding, key.auxTexId],
    samplerMode: key.samplerMode,
    scissorId: key.scissorId,
    fragVariant: key.fragVariant,
    clipSetId: key.clipSetId,
    targetId: key.targetId,
    positioned: spec.positioned !== undefined
      ? Boolean(spec.positioned)
      : (spec.isOutOfFlow !== undefined ? Boolean(spec.isOutOfFlow) : false),
    subOrder: spec.subOrder !== undefined ? spec.subOrder : (spec.localOrder !== undefined ? spec.localOrder : i),
    visible: spec.visible !== false,
    stride: family === 'vec' ? VEC_STRIDE : TEX_STRIDE,
  };

  const rawOpacity = readSpecFieldForDraw(spec, 'opacity', 'spec');
  if (rawOpacity !== undefined) item.opacity = requireFiniteDrawNumber(rawOpacity, 'spec.opacity');
  const rawSubFlags = readSpecFieldForDraw(spec, 'subFlags', 'spec');
  if (rawSubFlags !== undefined) item.subFlags = requireNonNegativeInt(rawSubFlags, 'spec.subFlags');

  const barrier = normalizeBarrierForInput(spec);
  if (barrier !== undefined) {
    item.barrier = barrier;
    if (spec.barrierKind !== undefined) item.barrierKind = spec.barrierKind;
  } else {
    if (spec.passIsland !== undefined && spec.passIsland !== null) {
      item.passIsland = normalizeIslandForInput(spec.passIsland);
    }
    if (spec.renderGroupChain !== undefined) item.renderGroupChain = spec.renderGroupChain;
    if (spec.dfsIndex !== undefined) item.dfsIndex = spec.dfsIndex;
    if (spec.localOrder !== undefined) item.localOrder = spec.localOrder;
    item.orderPath = spec.orderPath !== undefined ? spec.orderPath : [i];
    if (spec.zIndex !== undefined && spec.zIndex !== null) item.zIndex = spec.zIndex;
    if (spec.zClass !== undefined && spec.zClass !== null) item.zClass = spec.zClass;
    if (spec.textPass === true) item.textPass = true;
    if (spec.hostId !== undefined) item.hostId = spec.hostId;
    if (spec.hostPath !== undefined) item.hostPath = spec.hostPath;
    if (spec.single !== undefined) item.single = Boolean(spec.single);
    if (spec.unbatchable !== undefined) item.unbatchable = Boolean(spec.unbatchable);
  }

  const extraFields = readSpecFieldForDraw(spec, 'extraItemFields', 'spec');
  if (extraFields && typeof extraFields === 'object') {
    for (const k of Object.keys(extraFields)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (!(k in item) && extraFields[k] !== undefined) item[k] = extraFields[k];
    }
  }

  const x = soa.x(i);
  const y = soa.y(i);
  const w = soa.w(i);
  const h = soa.h(i);
  const cx = soa.contentX(i);
  const cy = soa.contentY(i);
  item.rect = Object.freeze([x, y, w, h]);
  item.width = w;
  item.height = h;
  item.contentRect = Object.freeze([cx, cy, soa.contentW(i), soa.contentH(i)]);
  item.baselineY = soa.baselineY(i);
  item.lineCount = soa.lineCount(i);
  return item;
}

// Shared viewport culling on real SoA item rects. Used identically by pool and scene-builder modes.
function applySharedViewportCulling(items, options = {}) {
  const viewport = options.viewport !== undefined ? options.viewport
    : (options.viewportRect !== undefined ? options.viewportRect : null);
  const doCull = viewport !== null && viewport !== undefined && options.cull === true;
  if (!doCull) {
    const hiddenCount = items.reduce((acc, it) => acc + (it.visible === false ? 1 : 0), 0);
    return {
      itemsForPlan: items,
      culledCount: hiddenCount,
      hiddenCount,
      culledOutsideViewportCount: 0,
    };
  }
  const cullResult = cullItemsByViewport(items, viewport, {
    cullMargin: options.cullMargin !== undefined ? options.cullMargin : 0,
  });
  const outsideIds = new Set();
  let outsideViewportCount = 0;
  let hiddenCount = 0;
  for (const entry of cullResult.culled) {
    if (entry.reason === 'hidden') hiddenCount += 1;
    else {
      outsideIds.add(entry.id);
      outsideViewportCount += 1;
    }
  }
  const itemsForPlan = items.filter((it) => !outsideIds.has(it.id));
  return {
    itemsForPlan,
    culledCount: hiddenCount + outsideViewportCount,
    hiddenCount,
    culledOutsideViewportCount: outsideViewportCount,
  };
}

function buildDrawSubmissionsList(plan, ib, gpuByteOffset, packedBaseByteOffset) {
  const submissions = [];
  const draws = [];
  const runsByCommandIndex = new Map();
  for (const run of ib.runs || []) runsByCommandIndex.set(run.commandIndex, run);

  for (let ci = 0; ci < plan.commands.length; ci += 1) {
    const cmd = plan.commands[ci];
    if (cmd.kind === 'barrier') {
      submissions.push({
        kind: 'barrier',
        barrierKind: cmd.barrierKind,
        passIslandKind: cmd.passIslandKind,
        passIslandId: cmd.passIslandId,
        targetId: cmd.targetId,
        count: 0,
      });
      continue;
    }
    const run = runsByCommandIndex.get(ci);
    const runStride = run ? run.runStride : resolveInstanceStride(cmd.programFamily || 'vec-a');
    const runByteStart = run ? run.byteStart : 0;
    const byteOffset = gpuByteOffset + (runByteStart - packedBaseByteOffset);
    const sub = {
      kind: cmd.kind,
      mode: 'TRIANGLE_STRIP',
      primitive: 5,
      firstVertex: 0,
      vertexCount: 4,
      count: cmd.count,
      instanceCount: cmd.count,
      firstInstance: run ? run.firstInstance : 0,
      stride: runStride,
      runStride,
      byteOffset,
      byteStart: byteOffset,
      byteEnd: byteOffset + runStride * cmd.count,
      byteLength: runStride * cmd.count,
      batchKeyWords: cmd.batchKeyWords,
      programFamily: cmd.programFamily,
      blendMode: cmd.blendMode,
      textureSet: cmd.textureSet,
      clipSetId: cmd.clipSetId,
      scissorId: cmd.scissorId,
      passIslandId: cmd.passIslandId,
    };
    submissions.push(sub);
    draws.push(sub);
  }
  return { all: submissions, draws };
}

function summarizeBatchGroups(plan) {
  const groups = [];
  const byKey = new Map();
  for (const cmd of plan.commands) {
    if (cmd.kind === 'barrier') continue;
    const words = cmd.batchKeyWords || [0, 0, 0];
    const keyStr = `${words[0] >>> 0}:${words[1] >>> 0}:${words[2] >>> 0}`;
    let g = byKey.get(keyStr);
    if (!g) {
      g = {
        key: keyStr,
        batchKeyWords: [words[0], words[1], words[2]],
        programFamily: cmd.programFamily,
        drawCalls: 0,
        instanceCount: 0,
        counts: [],
      };
      byKey.set(keyStr, g);
      groups.push(g);
    }
    g.drawCalls += 1;
    g.instanceCount += cmd.count;
    g.counts.push(cmd.count);
  }
  return groups;
}

function makeUniqueIdAllocator() {
  const usedIds = new Set();
  return (rawId) => {
    let candidate;
    if (typeof rawId === 'string') {
      candidate = rawId;
    } else if (typeof rawId === 'number') {
      if (!Number.isFinite(rawId)) {
        throw new RangeError(`spec.id: expected finite number id, got ${safeDescribeDrawValue(rawId)}`);
      }
      candidate = rawId === 0 ? 0 : rawId;
    } else if (rawId !== null && (typeof rawId === 'object' || typeof rawId === 'function')) {
      // Deprecated coercion path: plain objects with a safe toString still
      // stringify, but symbols/BigInt/throwing coercion fail closed.
      try {
        candidate = String(rawId);
      } catch {
        throw new RangeError(`spec.id: unsupported value ${safeDescribeDrawValue(rawId)}`);
      }
    } else {
      throw new RangeError(`spec.id: unsupported value ${safeDescribeDrawValue(rawId)}`);
    }
    const base = candidate;
    let suffix = 1;
    while (usedIds.has(candidate)) {
      candidate = `${String(base)}#${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidate);
    return candidate;
  };
}

// Core shared assembly: SoA + mapping + resolved (soaIndex, slotIndexInPool, slotId) entries
// -> cull -> buildDrawPlan -> buildOrderIb. Identical for pool and scene-builder modes.
function assembleSharedPlan(soa, entries, meta, options) {
  const opts = requireDrawOptionsObject(options, 'options');
  const byteOpts = resolveDrawSlotSpanOptions(opts);
  let clipInternerRaw;
  try {
    clipInternerRaw = opts.clipInterner;
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw err;
    throw new RangeError('options.clipInterner: failed to read clipInterner');
  }
  const clipInterner = clipInternerRaw || createNumericClipInterner();
  const familyOpts = familyOptionsOf(opts);
  const idAllocator = makeUniqueIdAllocator();
  const items = [];
  const slotIdToPoolIndex = new Map();
  const slotMeta = new Map();
  let maxStride = 0;

  for (const entry of entries) {
    const familyInput = resolveSpecProgramFamilyInput(entry.spec, familyOpts);
    const explicitStride = requireDrawSpecStride(entry.spec, 'spec');
    const stride = explicitStride !== undefined ? explicitStride : resolveInstanceStride(familyInput);
    if (stride > maxStride) maxStride = stride;

    const normalizedKey = buildNormalizedBatchInput(entry.spec, options, clipInterner);
    const drawItem = buildDrawItemForEntry(soa, entry, normalizedKey, idAllocator, options);
    items.push(drawItem);
    slotIdToPoolIndex.set(entry.slotId, entry.slotIndexInPool);
    slotMeta.set(drawItem.id, {
      nodeKey: entry.nodeKey,
      nodeId: entry.nodeId,
      soaIndex: entry.soaIndex,
      slotId: entry.slotId,
      slotIndexInPool: entry.slotIndexInPool,
      programFamily: drawItem.programFamily,
    });
  }

  const cull = applySharedViewportCulling(items, options);
  const plan = buildDrawPlan(cull.itemsForPlan, { clipInterner });

  const requestedSlotSpan = byteOpts.slotSpan !== undefined ? byteOpts.slotSpan : DEFAULT_SLOT_SPAN;
  const ibSlotSpan = resolveSlotSpan(maxStride, { slotSpan: requestedSlotSpan });
  const ibOpts = {
    slotSpan: ibSlotSpan,
    baseByteOffset: byteOpts.poolByteOffset !== undefined ? byteOpts.poolByteOffset : 0,
    packedBaseByteOffset: byteOpts.packedBaseByteOffset !== undefined ? byteOpts.packedBaseByteOffset : 0,
    poolSlotIndexResolver: readDrawOption(opts, 'poolSlotIndexResolver', 'options') || ((slotId) => {
      const mapped = slotIdToPoolIndex.get(slotId);
      return mapped !== undefined ? mapped : slotId;
    }),
  };
  const ib = buildOrderIb(plan, ibOpts);

  const stats = {
    ...plan.stats,
    drawCalls: plan.stats.drawCalls,
    instancedDrawCalls: plan.stats.instancedDrawCalls,
    instanceCount: plan.stats.instanceCount,
    hiddenCount: plan.stats.hiddenCount,
    culledCount: cull.culledCount,
    culledOutsideViewportCount: cull.culledOutsideViewportCount,
    mappedCount: items.length,
    unmappedCount: meta.unmappedCount || 0,
    overflowCount: meta.overflowCount || 0,
    commandCounts: plan.commands.filter((c) => c.kind !== 'barrier').map((c) => c.count),
  };

  const slotIndexInPoolByNodeKey = new Map();
  for (const entry of entries) slotIndexInPoolByNodeKey.set(entry.nodeKey, entry.slotIndexInPool);

  return {
    plan,
    drawPlan: plan,
    drawItems: items,
    items: cull.itemsForPlan,
    commands: plan.commands,
    orderIndex: ib.orderIndex,
    ib,
    orderIb: ib,
    slotRange: ib.slotRange,
    slotByteRanges: ib.slotRange,
    slotToPack: ib.slotToPack,
    packToSlot: ib.packToSlot,
    runs: ib.runs,
    slotIdToPoolIndex,
    slotIndexInPoolByNodeKey,
    slotMap: slotIndexInPoolByNodeKey,
    slotSpan: ib.slotSpan,
    poolByteOffset: ib.poolBaseByteOffset,
    poolByteLength: ib.poolByteLength,
    batchGroups: summarizeBatchGroups(plan),
    drawSubmissions: buildDrawSubmissionsList(plan, ib, byteOpts.gpuByteOffset !== undefined ? byteOpts.gpuByteOffset : (byteOpts.poolByteOffset || 0), ibOpts.packedBaseByteOffset),
    clipInterner,
    stats,
    drawCalls: plan.stats.drawCalls,
    instanceCount: plan.stats.instanceCount,
    culledCount: cull.culledCount,
    unmappedCount: meta.unmappedCount || 0,
    overflowCount: meta.overflowCount || 0,
  };
}

// Columns metadata actually applied to a read: an explicit options.columns always wins; otherwise
// mirror the source-level `columns` map readKernelSoa accepts (plain SoA or { boxesSoA } wrapper).
function sourceColumnsMap(source) {
  try {
    if (!source || typeof source !== 'object') return undefined;
    const direct = source.columns;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
    const nested = source.boxesSoA;
    if (nested && typeof nested === 'object') {
      const inner = nested.columns;
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function buildDrawPlanFromSoa(boxesSoA, mapping, options = {}) {
  const opts = requireDrawOptionsObject(options, 'buildDrawPlanFromSoa: options');
  const normalizedSoaOpt = readDrawOption(opts, 'normalizedSoa', 'options');
  const columnsOpt = readDrawOption(opts, 'columns', 'options');
  const soa = normalizedSoaOpt || readKernelSoa(boxesSoA, { columns: columnsOpt });
  const capacitySlots = resolveDrawCapacitySlots(opts);
  const overflowPolicy = requireDrawOverflowPolicy(readDrawOption(opts, 'overflowPolicy', 'options'));

  const resolved = resolveSoaMapping(boxesSoA, mapping, {
    ...opts,
    normalizedSoa: soa,
    capacitySlots: overflowPolicy === 'grow' ? null : capacitySlots,
  });

  const keptEntries = [];
  const overflowKeys = [];
  let overflowCount = 0;
  for (const entry of resolved.entries) {
    if (entry.overflow || !Number.isInteger(entry.slotIndexInPool) || entry.slotIndexInPool < 0) {
      overflowCount += 1;
      overflowKeys.push(entry.nodeKey);
      continue;
    }
    if (capacitySlots !== null && overflowPolicy !== 'grow' && entry.slotIndexInPool >= capacitySlots) {
      overflowCount += 1;
      overflowKeys.push(entry.nodeKey);
      continue;
    }
    keptEntries.push(entry);
  }

  const assembled = assembleSharedPlan(soa, keptEntries, {
    unmappedCount: resolved.unmappedCount,
    overflowCount,
  }, opts);

  assembled.slotReassignments = resolved.slotReassignments;
  assembled.slotConflicts = resolved.slotConflicts;
  assembled.overflowKeys = overflowKeys;
  assembled.getPoolSlotForKey = (k) => (assembled.slotMap.has(k) ? assembled.slotMap.get(k) : null);
  assembled.columns = columnsOpt !== undefined ? columnsOpt : sourceColumnsMap(boxesSoA);
  return assembled;
}

export function buildPackedUploadsFromSoa(drawPlanResult, dirtyRangesBySlot, options = {}) {
  let ib;
  try {
    if (!drawPlanResult || typeof drawPlanResult !== 'object') {
      throw new TypeError('buildPackedUploadsFromSoa: expected result from buildDrawPlanFromSoa with ib');
    }
    ib = drawPlanResult.ib;
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) throw err;
    throw new TypeError('buildPackedUploadsFromSoa: expected result from buildDrawPlanFromSoa with ib');
  }
  if (!ib) {
    throw new TypeError('buildPackedUploadsFromSoa: expected result from buildDrawPlanFromSoa with ib');
  }
  const opts = requireDrawOptionsObject(options, 'buildPackedUploadsFromSoa: options');
  return buildPackedSubmissions(ib, dirtyRangesBySlot, { ...opts });
}

export { diffOrderIndex };

// ---------------------------------------------------------------------------
// SceneBuilder adapter with stable node slots and free-list slot recycling.

function stableComponentIdForKey(nodeKey) {
  return `soa-comp:${typeof nodeKey}:${String(nodeKey)}`;
}

// Length-escaped, type-tagged identity for a (nodeKey, occurrence) pair. Injective over the
// pair and never equal to a raw nodeKey, so duplicate-row keys cannot alias a real nodeKey.
function encodeSoaStateKey(nodeKey, occurrence) {
  const text = String(nodeKey);
  return `soa-state:${typeof nodeKey}:${text.length}:${text}#${occurrence}`;
}

function createSceneState() {
  return {
    nodeSlots: new Map(),
    freeSlots: [],
    highWater: 0,
    compIdByNodeKey: new Map(),
  };
}

function registerGenericTemplate(builder, templateCache, programFamily, stride) {
  const family = resolveInstanceFamily(programFamily);
  const key = `sb-generic:${family}:${stride}`;
  const cached = templateCache.get(key);
  if (cached) return cached;
  const templateId = `soa-tpl-${templateCache.size + 1}`;
  builder.registerTemplateDrawItems(templateId, [{
    localRect: [0, 0, 1, 1],
    primitiveKind: family === 'vec' ? 'rect' : 'image',
    programFamily,
    blendMode: family === 'vec' ? 'straight-alpha' : 'premult-over',
    textureSet: 0,
    subOrder: 0,
    stride,
  }]);
  const entry = { templateId };
  templateCache.set(key, entry);
  return entry;
}

function writePatchesToScenePool(builder, slotIdxInSpan, slotSpan, stride, patches) {
  const poolBytes = builder.poolBytes;
  const slotByteBase = slotIdxInSpan * slotSpan;
  for (const patch of patches) {
    if (patch.byteOffset < 0 || patch.byteOffset + patch.values.length * 4 > stride) continue;
    const tmp = new Float32Array(patch.values.length);
    for (let j = 0; j < patch.values.length; j += 1) tmp[j] = patch.values[j];
    const tmpBytes = new Uint8Array(tmp.buffer);
    const start = slotByteBase + patch.byteOffset;
    if (start + tmpBytes.length > poolBytes.byteLength) continue;
    poolBytes.set(tmpBytes, start);
  }
}

function zeroSceneSlotIfNonZero(builder, slotIdxInSpan, slotSpan, strideBytes) {
  const poolBytes = builder.poolBytes;
  const start = slotIdxInSpan * slotSpan;
  let hasNonZero = false;
  for (let i = 0; i < strideBytes; i += 1) {
    if (poolBytes[start + i] !== 0) {
      hasNonZero = true;
      break;
    }
  }
  if (hasNonZero) {
    poolBytes.fill(0, start, start + strideBytes);
    builder.uploadTracker.markInstanceFieldDirty(slotIdxInSpan, 0, strideBytes);
  }
}

function addComponentAtSceneSlot(builder, componentId, templateId, sceneSlot, nodeKey, spec) {
  const targetSlotId = builder.firstSlotId + sceneSlot;
  const prevNext = builder._nextSlotId;
  builder._nextSlotId = targetSlotId;
  try {
    builder.addComponent({
      componentId,
      templateId,
      originX: 0,
      originY: 0,
      visible: spec.visible !== false,
      zIndex: 0,
    });
  } finally {
    builder._nextSlotId = Math.max(builder._nextSlotId, prevNext, builder.firstSlotId + sceneSlot + 1);
  }
  const comp = builder.components.get(componentId);
  comp._soaNodeKey = nodeKey;
}

function isValidSceneState(state) {
  try {
    return Boolean(state)
      && typeof state === 'object'
      && state.nodeSlots instanceof Map
      && Array.isArray(state.freeSlots)
      && typeof state.highWater === 'number'
      && Number.isFinite(state.highWater)
      && state.compIdByNodeKey instanceof Map;
  } catch {
    return false;
  }
}

export function commitSceneBuilderFromSoa(boxesSoA, mapping, builderOrOptions = {}, maybeOptions = {}) {
  let builderGiven = false;
  try {
    builderGiven = Boolean(builderOrOptions && typeof builderOrOptions === 'object' && typeof builderOrOptions.commitFrame === 'function');
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw err;
    throw new TypeError('commitSceneBuilderFromSoa: builderOrOptions must be a SceneBuilder or an options object');
  }
  const builderOpts = builderGiven ? {} : requireDrawOptionsObject(builderOrOptions, 'commitSceneBuilderFromSoa: builderOrOptions');
  const options = requireDrawOptionsObject(maybeOptions, 'commitSceneBuilderFromSoa: options');
  const poolBaseOptRaw = readDrawOption(options, 'poolByteOffset', 'options');
  const poolBaseOpt = poolBaseOptRaw !== undefined && poolBaseOptRaw !== null
    ? requireByteOffsetDraw(poolBaseOptRaw, 'options.poolByteOffset')
    : readDrawOption(builderOpts, 'poolByteOffset', 'builderOrOptions');
  // The 3-argument commitSceneBuilderFromSoa(soa, mapping, options) form must forward its
  // columns map like the 4-argument builder form; otherwise a custom-stride raw layout falls
  // back to the kernel stride-12 default columns and reads rect fields from the wrong columns.
  const columnsOptRaw = readDrawOption(options, 'columns', 'options');
  const columnsOpt = columnsOptRaw !== undefined
    ? columnsOptRaw
    : (builderGiven ? undefined : readDrawOption(builderOpts, 'columns', 'builderOrOptions'));
  const builder = builderGiven
    ? builderOrOptions
    : createSceneBuilder({
      mixedStrides: true,
      ...(poolBaseOpt !== undefined ? { baseByteOffset: poolBaseOpt } : {}),
      ...builderOpts,
      ...(poolBaseOpt !== undefined ? { baseByteOffset: poolBaseOpt } : {}),
    });
  const templateCacheRaw = readDrawOption(options, 'templateCache', 'options');
  const templateCache = templateCacheRaw instanceof Map ? templateCacheRaw : new Map();
  const sceneStateRaw = readDrawOption(options, 'sceneState', 'options');
  if (sceneStateRaw !== undefined && sceneStateRaw !== null && !isValidSceneState(sceneStateRaw)) {
    throw new TypeError('commitSceneBuilderFromSoa: options.sceneState must be a scene state created by commitSceneBuilderFromSoa');
  }
  const state = sceneStateRaw || createSceneState();
  const familyOpts = familyOptionsOf(options);
  const defaultProgramFamily = familyOpts.defaultProgramFamily || 'vec-a';
  const capacitySlots = resolveDrawCapacitySlots(options);
  const overflowPolicy = requireDrawOverflowPolicy(readDrawOption(options, 'overflowPolicy', 'options'));
  const normalizedSoaOpt = readDrawOption(options, 'normalizedSoa', 'options');
  const soa = normalizedSoaOpt || readKernelSoa(boxesSoA, { columns: columnsOpt });
  const mapUnmappedRaw = readDrawOption(options, 'mapUnmapped', 'options');
  const mapUnmapped = mapUnmappedRaw !== undefined ? Boolean(mapUnmappedRaw) : mapping == null;

  const mappingLookup = (nodeKey, nodeId) => {
    if (mapping == null) return undefined;
    if (typeof mapping === 'function') {
      const r = mapping(nodeKey);
      return r !== undefined ? r : mapping(nodeId);
    }
    if (mapping instanceof Map) {
      if (mapping.has(nodeKey)) return mapping.get(nodeKey);
      if (mapping.has(String(nodeKey))) return mapping.get(String(nodeKey));
      return mapping.get(nodeId);
    }
    if (Array.isArray(mapping)) {
      for (const e of mapping) {
        if (!e || typeof e !== 'object') continue;
        const k = e.nodeKey !== undefined ? e.nodeKey : e.key;
        if (k === nodeKey || String(k) === String(nodeKey)) return e;
      }
      return undefined;
    }
    if (typeof mapping === 'object') {
      if (Object.prototype.hasOwnProperty.call(mapping, nodeKey)) return mapping[nodeKey];
      const sk = String(nodeKey);
      if (Object.prototype.hasOwnProperty.call(mapping, sk)) return mapping[sk];
      if (Object.prototype.hasOwnProperty.call(mapping, nodeId)) return mapping[nodeId];
    }
    return undefined;
  };

  const allCandidates = [];
  let unmappedCount = 0;
  for (let i = 0; i < soa.boxCount; i += 1) {
    const nodeKey = soa.nodeKeys[i];
    let spec = mappingLookup(nodeKey, soa.nodeIds[i]);
    if (spec === false || (spec == null && !mapUnmapped)) {
      unmappedCount += 1;
      continue;
    }
    if (typeof spec === 'number') spec = { instanceSlot: spec };
    allCandidates.push({ soaIndex: i, nodeKey, nodeId: soa.nodeIds[i], spec: spec || {} });
  }

  const aliveCandidates = capacitySlots !== null ? allCandidates.slice(0, capacitySlots) : allCandidates;
  const overflowCount = allCandidates.length - aliveCandidates.length;
  const overflowKeys = allCandidates.slice(aliveCandidates.length).map((c) => c.nodeKey);

  // Duplicate nodeKey rows must never alias onto one SceneBuilder component/slot: every row gets
  // a stable per-occurrence state identity that cannot collide with any raw nodeKey.
  const nodeKeyOccurrences = new Map();
  for (const candidate of aliveCandidates) {
    const key = candidate.nodeKey;
    const occurrence = nodeKeyOccurrences.get(key) || 0;
    nodeKeyOccurrences.set(key, occurrence + 1);
    candidate.stateKey = encodeSoaStateKey(key, occurrence);
  }
  const aliveKeySet = new Set(aliveCandidates.map((c) => c.stateKey));

  // Spec strides wider than the upload tracker's byte width cannot be reported dirty (the delta
  // scan itself is bounded by the tracker stride), so reject them loudly instead of truncating.
  const trackableStrideBytes = builder.uploadTracker.strideBytes;
  for (const candidate of aliveCandidates) {
    const explicitStride = requireDrawSpecStride(candidate.spec, 'spec');
    const specStride = explicitStride !== undefined
      ? explicitStride
      : resolveInstanceStride(resolveSpecProgramFamilyInput(candidate.spec, familyOpts));
    if (specStride > trackableStrideBytes) {
      throw new RangeError(
        `commitSceneBuilderFromSoa: instance stride ${specStride} for nodeKey ${String(candidate.nodeKey)} exceeds SceneBuilder upload strideBytes ${trackableStrideBytes}`,
      );
    }
  }

  // Pending dirty ranges of slots about to be removed/recycled: SceneBuilder's removeComponent
  // clears slot dirty, but bytes the previous occupant changed and the GPU has not received yet
  // must stay dirty across the hand-off (pool-mode dirty accumulates until consume).
  const pendingDirtyBySlot = new Map();
  const capturePendingSlotDirty = (slotIdx) => {
    const ranges = builder.uploadTracker.getDirtyRanges(slotIdx);
    if (ranges.length === 0) return;
    const existing = pendingDirtyBySlot.get(slotIdx);
    if (existing) existing.push(...ranges);
    else pendingDirtyBySlot.set(slotIdx, ranges);
  };

  // Recycle slots of nodes no longer alive (removed from mapping/SoA or exceeding capacity).
  for (const [stateKey, sceneSlot] of Array.from(state.nodeSlots.entries())) {
    if (!aliveKeySet.has(stateKey)) {
      const compId = state.compIdByNodeKey.get(stateKey) || stableComponentIdForKey(stateKey);
      capturePendingSlotDirty(sceneSlot);
      if (builder.components.has(compId)) builder.removeComponent(compId);
      state.nodeSlots.delete(stateKey);
      state.compIdByNodeKey.delete(stateKey);
      state.freeSlots.push(sceneSlot);
    }
  }
  // Also clean any SoA components present in builder but missing from state tracking.
  for (const comp of Array.from(builder.components.values())) {
    if (comp._soaNodeKey !== undefined && !aliveKeySet.has(comp._soaNodeKey)) {
      const slotIdx = comp.items.length > 0 ? comp.items[0].slotId - builder.firstSlotId : 0;
      capturePendingSlotDirty(slotIdx);
      builder.removeComponent(comp.componentId);
      if (!state.freeSlots.includes(slotIdx) && !Array.from(state.nodeSlots.values()).includes(slotIdx)) {
        state.freeSlots.push(slotIdx);
      }
    }
  }
  state.freeSlots.sort((a, b) => a - b);

  const slotSpan = builder._poolSpan();
  const freedSlotsThisFrame = new Set(state.freeSlots);

  // Snapshot each alive slot's previous bytes before any template/patch write this frame so the
  // dirty tracker reports the exact byte delta against what the pool/GPU held before the frame.
  const scanStrideBytes = Math.min(slotSpan, trackableStrideBytes);
  const baselineScanLength = scanStrideBytes - (scanStrideBytes % 4);
  const slotBaselines = new Map();
  const captureBaseline = (slotIdx) => {
    if (slotBaselines.has(slotIdx)) return;
    const base = slotIdx * slotSpan;
    const bytes = builder.poolBytes;
    if (baselineScanLength > 0 && base + baselineScanLength <= bytes.byteLength) {
      slotBaselines.set(slotIdx, bytes.slice(base, base + baselineScanLength));
    } else {
      slotBaselines.set(slotIdx, new Uint8Array(Math.max(0, baselineScanLength)));
    }
  };

  // Assign scene slots to alive nodes, reusing existing slots for live nodes and free-list slots for new ones.
  const entries = [];
  for (const candidate of aliveCandidates) {
    const { nodeKey, spec, soaIndex, stateKey } = candidate;
    let sceneSlot = state.nodeSlots.get(stateKey);
    const existingCompId = state.compIdByNodeKey.get(stateKey);

    if (sceneSlot !== undefined && existingCompId && builder.components.has(existingCompId)) {
      // Live node keeps its slot identity; update metadata in place (never touches slot numbers).
      captureBaseline(sceneSlot);
      builder.updateComponent(existingCompId, { visible: spec.visible !== false });
    } else {
      if (sceneSlot === undefined) {
        if (state.freeSlots.length > 0) sceneSlot = state.freeSlots.shift();
        else {
          sceneSlot = state.highWater;
          state.highWater += 1;
        }
      }
      freedSlotsThisFrame.delete(sceneSlot);
      captureBaseline(sceneSlot);
      const componentId = stableComponentIdForKey(stateKey);
      const programFamily = resolveSpecProgramFamilyInput(spec, familyOpts);
      const explicitStride = requireDrawSpecStride(spec, 'spec');
      const stride = explicitStride !== undefined ? explicitStride : resolveInstanceStride(programFamily);
      const tpl = registerGenericTemplate(builder, templateCache, programFamily, stride);
      addComponentAtSceneSlot(builder, componentId, tpl.templateId, sceneSlot, stateKey, spec);
      state.nodeSlots.set(stateKey, sceneSlot);
      state.compIdByNodeKey.set(stateKey, componentId);
      if (sceneSlot + 1 > state.highWater) state.highWater = sceneSlot + 1;
      // Ensure _poolSlotCount covers the allocated slot span.
      builder._poolSlotCount = Math.max(builder._poolSlotCount, sceneSlot + 1);
      builder._ensurePoolCapacity();
    }

    const compId = state.compIdByNodeKey.get(stateKey);
    const comp = builder.components.get(compId);
    const slotId = comp.items[0].slotId;
    // Use sceneSlot (pool index in span) as the pool addressing index; slotId is builder's slotId.
    entries.push({
      soaIndex,
      nodeKey,
      nodeId: soa.nodeIds[soaIndex] !== undefined ? soa.nodeIds[soaIndex] : soa.nodeIds[0],
      spec,
      slotId,
      slotIndexInPool: sceneSlot,
    });
  }

  // Zero freed pool slots that are not re-occupied this frame, then write active nodes' instance bytes.
  for (const slotIdx of freedSlotsThisFrame) {
    zeroSceneSlotIfNonZero(builder, slotIdx, slotSpan, scanStrideBytes);
  }

  const slotIdToSceneSlot = new Map();
  const slotMap = new Map();
  const slotIdByNodeKey = new Map();
  for (const entry of entries) {
    slotIdToSceneSlot.set(entry.slotId, entry.slotIndexInPool);
    slotMap.set(entry.nodeKey, entry.slotIndexInPool);
    slotIdByNodeKey.set(entry.nodeKey, entry.slotId);
  }

  // Authoritative shared draw plan + order-ib. poolSlotIndexResolver maps slotId -> scene pool slot index
  // so ib.slotRange slotByteOffsetInPool points into SceneBuilder's pool (base + sceneSlot * slotSpan).
  const assembled = assembleSharedPlan(soa, entries, {
    unmappedCount,
    overflowCount,
  }, {
    ...options,
    defaultProgramFamily,
    poolByteOffset: builder.baseByteOffset,
    poolSlotIndexResolver: (slotId) => slotIdToSceneSlot.get(slotId) ?? 0,
  });
  assembled.poolByteLength = builder._poolSlotCount * slotSpan;

  // Run SceneBuilder's own commitFrame on the maintained components (for callers inspecting SceneBuilder),
  // then write authoritative per-slot instance bytes into SceneBuilder's pool; dirty ranges are derived
  // below from the exact byte delta against the pre-frame slot baselines.
  builder.commitFrame(null, { cull: false });

  const mergeGapRaw = readDrawOption(options, 'maxMergeGapBytes', 'options');
  const mergeGap = mergeGapRaw !== undefined ? requireNonNegativeInt(mergeGapRaw, 'options.maxMergeGapBytes') : 0;
  for (const entry of entries) {
    const patchExplicitStride = requireDrawSpecStride(entry.spec, 'spec');
    const specStride = patchExplicitStride !== undefined ? patchExplicitStride : resolveInstanceStride(resolveSpecProgramFamilyInput(entry.spec, familyOpts));
    if (specStride > slotSpan) {
      throw new RangeError(`SceneBuilder pool slotSpan ${slotSpan} is smaller than instance stride ${specStride}`);
    }
    const isBarrier = normalizeBarrierForInput(entry.spec) !== undefined;
    if (!isBarrier) {
      const patches = computeSoaFieldPatches(soa, entry.soaIndex, entry.spec, {
        stride: specStride,
        programFamily: familyOpts.programFamily,
        defaultProgramFamily,
      });
      writePatchesToScenePool(builder, entry.slotIndexInPool, slotSpan, specStride, patches);
    }
  }

  // Mark dirty byte ranges from the exact per-slot delta against the pre-frame baseline:
  // this covers template default writes inside addComponent, recycled-slot leftovers and
  // builder.commitFrame's silent origin sync, and never marks unchanged bytes.
  for (const entry of entries) {
    const baseline = slotBaselines.get(entry.slotIndexInPool);
    const scanLength = baseline ? baseline.length : baselineScanLength;
    if (scanLength <= 0) continue;
    const slotByteBase = entry.slotIndexInPool * slotSpan;
    const poolBytes = builder.poolBytes;
    if (slotByteBase + scanLength > poolBytes.byteLength) continue;
    const baselineBytes = baseline || new Uint8Array(scanLength);
    const intervals = [];
    for (let off = 0; off < scanLength; off += 4) {
      if (poolBytes[slotByteBase + off] !== baselineBytes[off]
        || poolBytes[slotByteBase + off + 1] !== baselineBytes[off + 1]
        || poolBytes[slotByteBase + off + 2] !== baselineBytes[off + 2]
        || poolBytes[slotByteBase + off + 3] !== baselineBytes[off + 3]) {
        intervals.push([off, off + 4]);
      }
    }
    const merged = mergeByteRanges(intervals, mergeGap);
    for (const [s, e] of merged) {
      builder.uploadTracker.markInstanceFieldDirty(entry.slotIndexInPool, s, e - s);
    }
  }

  // Re-apply pending dirty ranges captured from removed/recycled slots after the delta pass so
  // un-uploaded bytes of a prior occupant stay dirty until the consumer uploads them.
  for (const [slotIdx, ranges] of pendingDirtyBySlot) {
    for (const [s, e] of ranges) {
      builder.uploadTracker.markInstanceFieldDirty(slotIdx, s, e - s);
    }
  }

  // Override builder's internal frame objects with the authoritative shared plan/ib so bridge-level
  // callers and direct SceneBuilder inspectors both see consistent draw order and metadata.
  builder._lastOrderIndex = assembled.orderIndex;
  builder._lastIbResult = assembled.ib;

  const dirtyBySlot = builder.uploadTracker.getDirtyRangesBySlot();
  const uploadMergeGap = readDrawOption(options, 'maxMergeGapBytes', 'options') !== undefined ? mergeGap : builder.maxMergeGapBytes;
  const poolByteIntervals = [];
  for (const [slotIdx, ranges] of dirtyBySlot) {
    const base = builder.baseByteOffset + slotIdx * slotSpan;
    for (const [s, e] of ranges) poolByteIntervals.push([base + s, base + e]);
  }
  const poolByteRanges = mergeByteRanges(poolByteIntervals, uploadMergeGap);
  const uploadBatches = buildUploadBatches(dirtyBySlot, {
    strideBytes: builder.slotStride,
    slotSpan,
    poolBaseByteOffset: builder.baseByteOffset,
    maxMergeGapBytes: uploadMergeGap,
    poolByteLength: slotSpan * Math.max(1, builder._poolSlotCount),
  });

  const result = {
    ...assembled,
    builder,
    frame: assembled,
    stats: {
      ...assembled.stats,
      totalSlotCount: aliveCandidates.length,
      allocatedSlotCount: aliveCandidates.length,
      poolByteLength: builder._poolSlotCount * slotSpan,
      slotSpan,
      slotStride: builder.slotStride,
      hiddenCount: assembled.plan.stats.hiddenCount,
      culledCount: assembled.stats.culledCount,
      culledOutsideViewportCount: assembled.stats.culledOutsideViewportCount,
    },
    poolBytes: builder.getPoolBytes(),
    poolF32: builder.poolF32,
    slotSpan,
    poolByteOffset: builder.baseByteOffset,
    poolSlotCount: aliveCandidates.length,
    overflowCount,
    overflowKeys: overflowPolicy === 'grow' ? [] : overflowKeys,
    unmappedCount,
    allocatedSlotCount: aliveCandidates.length,
    allocatedSlotHighWater: state.highWater,
    poolSlotSpanCount: builder._poolSlotCount,
    slotMap,
    slotIdByNodeKey,
    slotIdToSceneSlot,
    columns: columnsOpt !== undefined ? columnsOpt : sourceColumnsMap(boxesSoA),
    getPoolSlotForKey: (key) => (slotMap.has(key) ? slotMap.get(key) : null),
    consumeUploads: (consumeOptions) => builder.consumeUploads(consumeOptions),
    consumeUploadsBatches: () => builder.consumeUploads({ maxMergeGapBytes: uploadMergeGap }),
  };
  result.frame = result;
  return result;
}

export function soaColumnSnapshot(soaInput, options = {}) {
  const opts = requireDrawOptionsObject(options, 'soaColumnSnapshot: options');
  const soa = readKernelSoa(soaInput, { columns: readDrawOption(opts, 'columns', 'options') });
  const rows = new Array(soa.boxCount);
  for (let i = 0; i < soa.boxCount; i += 1) {
    rows[i] = {
      nodeKey: soa.nodeKeys[i],
      nodeId: soa.nodeIds[i],
      x: soa.x(i),
      y: soa.y(i),
      w: soa.w(i),
      h: soa.h(i),
      contentX: soa.contentX(i),
      contentY: soa.contentY(i),
      contentW: soa.contentW(i),
      contentH: soa.contentH(i),
      baselineY: soa.baselineY(i),
      flags: soa.flags(i),
      lineCount: soa.lineCount(i),
      rect: [soa.x(i), soa.y(i), soa.w(i), soa.h(i)],
    };
  }
  return rows;
}
