// Draw-plan builder: two-bucket / DFS-compatible ordering, pass-island stack (LIFO),
// barrier segmentation, and adjacent same-batchKey instanced batching. Pure JS; input is never mutated.
//
// Input normalization boundary:
// - renderGroupChain accepts string/number ids, or baseline scene.js-style
//   {kind:'opacity'|'mask', key, value} entries (primitive key -> "kind:key"; object key ->
//   stable WeakMap token). Callers translating scene.js items must map style.backdropFilter
//   blur(...) to passIsland {kind:'backdrop', id} or an explicit barrier item; groupChain
//   never inspects styles.
// - Numeric orderPath (or explicit dfsIndex/localOrder) is the caller-supplied DFS position:
//   within each positioned bucket items sort by that number directly, never re-phased by zClass.
// - passIsland ambiguity contract: a bare single-value passIsland (no renderGroupChain,
//   islandChain or parentPassIslandId) is a sibling segment switch - changing island id closes
//   the previous island and opens the next one flat (never nested). Declare real nesting via
//   renderGroupChain prefix chains, islandChain, or parentPassIslandId.
// - Explicit non-null passIsland/targetId always wins; renderGroupChain only supplies default
//   group-island context for items that omit passIsland.
// - Opt-in opts.reorderNonOverlapping (default off): after the canonical DFS sort, disjoint
//   same-segment items may be regrouped by identical packed batchKey words ONLY when their
//   paint rects provably do not overlap (positive-area interior intersection), no paint rect is
//   missing/invalid, and the segment has no barriers, islands, textPass or single items. Items
//   without a provable rect are pinned in place; overlapping items keep exact relative order.
//   Repainted order inside one batch follows the canonical sort, so pixel output is unchanged.
// - Opt-in opts.cullZeroArea (default off): drops non-barrier items whose normalized rect has
//   zero width or height (zero paint area). Items without rects stay; barriers pass through.
// - zIndex applies only to positioned items (CSS 2.1 §9.9.1): non-positioned items keep
//   tree paint order regardless of zIndex/zClass. String zClass 'positive'/'negative' are
//   the canonical +-1 classes (scene-builder maps them to zIndex 1/-1), so they order among
//   positioned siblings exactly like numeric zIndex 1/-1.
// - Hidden paint suppression: visible===false, visibility 'hidden'/'collapse',
//   opacity===0 and display 'none' all drop the item from the plan (counted in hiddenCount),
//   matching visibility.mjs cull reason 'hidden'. visibility:'visible' / opacity>0 items paint.

import {
  normalizeBatchKey,
  packBatchKey,
  unpackBatchKey,
  normalizePassIsland,
  canonicalizeStyleState,
} from './batch-key.mjs';

export const Z_CLASS = Object.freeze({
  NEGATIVE: 'negative',
  ZERO: 'zero',
  TEXT_PASS: 'textPass',
  POSITIVE: 'positive',
});

function failClosedTypeError(err, label) {
  if (err instanceof TypeError || err instanceof RangeError) return err;
  const detail = err && err.message ? err.message : (err === undefined ? 'undefined' : String(err));
  return new TypeError(`${label}: unreadable value (${detail})`);
}

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') throw new TypeError(`${label}: expected boolean, got ${typeof value}`);
  return value;
}

function requireU32(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${String(value)}`);
  }
  return value;
}

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return value;
}

function normalizeOrderPath(value, label, fallbackIndex = 0) {
  if (value === undefined || value === null) return Object.freeze([fallbackIndex]);
  if (typeof value === 'number') {
    requireFiniteNumber(value, label);
    return Object.freeze([value]);
  }
  if (!Array.isArray(value)) throw new TypeError(`${label}: orderPath must be an index or array of indices`);
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const part = value[i];
    if (typeof part !== 'number' || !Number.isInteger(part) || part < 0) {
      throw new RangeError(`${label}[${i}]: orderPath index must be a non-negative integer, got ${String(part)}`);
    }
    out.push(part);
  }
  return Object.freeze(out);
}

// A lone numeric zIndex is a CSS-literal value: CSS 2.1 §9.9.1 applies z-index only to
// positioned elements, so on a non-positioned item it is inert (tree order decides).
// Items carrying zClass (alone, or paired with the zIndex scene-builder derives from it)
// use zClass as the engine's resolved stacking-phase label (negative fills paint in the
// negative phase inside their host), so those keep their phase value untouched.
function effectiveZInfo(raw, label) {
  const info = normalizeZInfo(raw, label);
  if (raw.positioned === true) return info;
  const hasZIndex = raw.zIndex !== undefined && raw.zIndex !== null;
  const hasZClass = raw.zClass !== undefined && raw.zClass !== null;
  if (hasZIndex && !hasZClass) return { ...info, zValue: 0, zClass: 'zero' };
  return info;
}

function normalizeZInfo(raw, label) {
  const textPassFlag = raw.textPass === true || raw.textPassOnly === true || raw._textPassOnly === true;
  let zValue;
  let zClass;
  let zSource;
  if (raw.zIndex !== undefined && raw.zIndex !== null) {
    zValue = requireFiniteNumber(raw.zIndex, `${label}.zIndex`);
    zClass = zValue < 0 ? Z_CLASS.NEGATIVE : (zValue > 0 ? Z_CLASS.POSITIVE : Z_CLASS.ZERO);
    zSource = 'zIndex';
  } else if (typeof raw.zClass === 'number') {
    zValue = requireFiniteNumber(raw.zClass, `${label}.zClass`);
    zClass = zValue < 0 ? Z_CLASS.NEGATIVE : (zValue > 0 ? Z_CLASS.POSITIVE : Z_CLASS.ZERO);
    zSource = 'zClassNumeric';
  } else if (typeof raw.zClass === 'string') {
    const key = raw.zClass.trim().toLowerCase();
    if (key === 'negative' || key === 'neg' || key === 'negative-z' || key === '-1') {
      zValue = -1;
      zClass = Z_CLASS.NEGATIVE;
    } else if (key === 'zero' || key === 'normal' || key === 'flow' || key === '0') {
      zValue = 0;
      zClass = Z_CLASS.ZERO;
    } else if (key === 'positive' || key === 'pos' || key === 'positive-z' || key === '1') {
      zValue = 1;
      zClass = Z_CLASS.POSITIVE;
    } else if (key === 'textpass' || key === 'text-pass' || key === 'text_pass' || key === 'text-pass-only' || key === 'textpassonly') {
      zValue = 0;
      zClass = Z_CLASS.TEXT_PASS;
    } else {
      throw new RangeError(`${label}: unsupported zClass ${JSON.stringify(raw.zClass)}`);
    }
    zSource = 'zClassString';
  } else if (raw.zClass === undefined || raw.zClass === null) {
    zValue = 0;
    zClass = Z_CLASS.ZERO;
    zSource = 'default';
  } else {
    throw new TypeError(`${label}: unsupported zClass ${String(raw.zClass)}`);
  }
  const isTextPass = textPassFlag || zClass === Z_CLASS.TEXT_PASS;
  return { zValue, zClass, isTextPass, zSource };
}

const GROUP_KEY_OBJECT_TOKENS = new WeakMap();
let nextGroupKeyObjectToken = 1;

function groupKeyObjectToken(key) {
  if (!GROUP_KEY_OBJECT_TOKENS.has(key)) {
    GROUP_KEY_OBJECT_TOKENS.set(key, nextGroupKeyObjectToken);
    nextGroupKeyObjectToken += 1;
  }
  return GROUP_KEY_OBJECT_TOKENS.get(key);
}

function normalizeGroupToken(part, label) {
  if (typeof part === 'string') return part;
  if (typeof part === 'number' && Number.isFinite(part)) return part === 0 ? 0 : part;
  if (part && typeof part === 'object') {
    const kind = typeof part.kind === 'string' && part.kind.length > 0 ? part.kind : 'group';
    const key = part.key !== undefined ? part.key : part;
    if (typeof key === 'string') return `${kind}:${key}`;
    if (typeof key === 'number' && Number.isFinite(key)) return `${kind}:${key === 0 ? 0 : key}`;
    if (typeof key === 'boolean') return `${kind}:${String(key)}`;
    if ((typeof key === 'object' && key !== null) || typeof key === 'function') {
      return `${kind}:obj#${groupKeyObjectToken(key)}`;
    }
  }
  throw new TypeError(`${label}: group token must be string, finite number, or {kind,key} object, got ${typeof part}`);
}

function normalizeGroupChain(value, label) {
  if (value === undefined || value === null) return Object.freeze([]);
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (let i = 0; i < list.length; i += 1) out.push(normalizeGroupToken(list[i], `${label}[${i}]`));
  return Object.freeze(out);
}

function normalizeId(value, label) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value;
  throw new TypeError(`${label}: item id must be string or finite number, got ${typeof value}`);
}

function compareIds(a, b) {
  const ta = typeof a;
  const tb = typeof b;
  if (ta === tb) {
    if (ta === 'number') {
      const diff = a - b;
      return diff === 0 ? 0 : diff;
    }
    return a < b ? -1 : (a > b ? 1 : 0);
  }
  return ta === 'number' ? -1 : 1;
}

function samePath(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function pathKey(path) {
  return JSON.stringify(path);
}

function samePackedWords(a, b) {
  return a.word0 === b.word0 && a.word1 === b.word1 && a.word2 === b.word2;
}

function groupTokenPrefix(tokens, count) {
  return pathKey(tokens.slice(0, count));
}

function islandKey(island) {
  if (!island) return 'none';
  return `i${island.kindCode}:${island.slot}`;
}

function makeFrame(island, groupToken, groupChain) {
  if (!island) throw new RangeError('makeFrame: pass island frame must resolve to a non-null island');
  return Object.freeze({
    key: `${groupToken !== null ? `t${groupToken}` : 'n'}@${islandKey(island)}`,
    island,
    groupToken: groupToken || null,
    groupChain: groupChain ? Object.freeze(groupChain.slice()) : null,
  });
}

function buildGroupIslandMap(entries) {
  const prefixes = new Set();
  const explicitCandidates = new Map();
  for (const entry of entries) {
    if (entry.explicitBarrier !== null) continue;
    if (!entry.groupChain || entry.groupChain.length === 0) continue;
    const standaloneBackdrop = entry.explicitPassIsland && entry.explicitPassIsland.kind === 'backdrop'
      && !(entry.islandChain && entry.islandChain.length > 0);
    if (standaloneBackdrop) continue;
    for (let k = 1; k <= entry.groupChain.length; k += 1) prefixes.add(groupTokenPrefix(entry.groupChain, k));
    const explicit = entry.islandChain && entry.islandChain.length > 0
      ? entry.islandChain[entry.islandChain.length - 1]
      : entry.explicitPassIsland;
    if (explicit) {
      const fullKey = groupTokenPrefix(entry.groupChain, entry.groupChain.length);
      let list = explicitCandidates.get(fullKey);
      if (!list) {
        list = [];
        explicitCandidates.set(fullKey, list);
      }
      list.push({ entry, island: explicit });
    }
  }
  const map = new Map();
  for (const [key, list] of explicitCandidates) {
    list.sort((a, b) => {
      const idCmp = compareIds(a.entry.id, b.entry.id);
      if (idCmp !== 0) return idCmp;
      return a.entry.subOrder - b.entry.subOrder;
    });
    map.set(key, list[0].island);
  }
  const usedSlots = new Set();
  for (const island of map.values()) usedSlots.add(island.slot);
  let nextSlot = 1;
  const missing = Array.from(prefixes).filter((key) => !map.has(key)).sort();
  for (const key of missing) {
    while (nextSlot <= 63 && usedSlots.has(nextSlot)) nextSlot += 1;
    if (nextSlot > 63) throw new RangeError('renderGroupChain: cannot allocate synthetic pass island slot (>63 group prefixes)');
    const slot = nextSlot;
    usedSlots.add(slot);
    nextSlot += 1;
    map.set(key, Object.freeze({
      kindCode: 1,
      kind: 'group',
      slot,
      targetId: slot,
      passIslandId: 64 + slot,
    }));
  }
  return map;
}

function buildTargetFrames(entry, stack, groupIslandMap) {
  const tokens = entry.groupChain;
  if (entry.passIsland && entry.passIsland.kind === 'backdrop'
    && !(entry.islandChain && entry.islandChain.length > 0)) {
    return [makeFrame(entry.passIsland, null, null)];
  }
  if (entry.islandChain && entry.islandChain.length > 0) {
    return entry.islandChain.map((island, idx) => {
      const token = idx < tokens.length ? groupTokenPrefix(tokens, idx + 1) : null;
      const chain = idx < tokens.length ? tokens.slice(0, idx + 1) : null;
      return makeFrame(island, token, chain);
    });
  }
  if (tokens.length > 0) {
    const frames = [];
    for (let k = 1; k <= tokens.length; k += 1) {
      const prefixKey = groupTokenPrefix(tokens, k);
      const isLast = k === tokens.length;
      const island = (isLast && entry.passIsland) ? entry.passIsland : groupIslandMap.get(prefixKey);
      if (!island) throw new RangeError(`renderGroupChain: unresolved group island for prefix ${prefixKey}`);
      frames.push(makeFrame(island, prefixKey, tokens.slice(0, k)));
    }
    return frames;
  }
  if (entry.passIsland) {
    const selfFrame = makeFrame(entry.passIsland, null, null);
    if (entry.parentPassIslandId !== null && stack && stack.length > 0) {
      const selfId = islandKey(entry.passIsland);
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].island && islandKey(stack[i].island) === selfId) return stack.slice(0, i + 1);
      }
      const parentIdx = stack.findIndex((frame) => frame.island
        && (frame.island.passIslandId === entry.parentPassIslandId || frame.island.targetId === entry.parentPassIslandId));
      if (parentIdx >= 0) return [...stack.slice(0, parentIdx + 1), selfFrame];
    }
    // Single-value passIsland without an explicit nesting signal is a sibling segment:
    // switching 1 -> 2 -> 3 closes the previous island and opens the next one flat.
    return [selfFrame];
  }
  return [];
}

function isHardBarrierEntry(entry) {
  if (entry.explicitBarrier !== null || entry.liveBarrier || entry.canvasBarrier) return true;
  if (entry.passIsland && entry.passIsland.kind === 'backdrop') return true;
  if (entry.islandChain && entry.islandChain.some((island) => island.kind === 'backdrop')) return true;
  return false;
}

function packEntryBatchKey(raw, index, island, clipSetId) {
  const key = normalizeBatchKey({
    programFamily: raw.programFamily,
    programKind: raw.programKind,
    samplerMode: raw.samplerMode,
    blendMode: raw.blendMode,
    blendState: raw.blendState,
    textureSet: raw.textureSet,
    texBinding: raw.texBinding,
    auxTexId: raw.auxTexId,
    passIsland: island !== null ? island : raw.passIsland,
    targetId: raw.targetId,
    clipSetId,
    scissorId: raw.scissorId,
    fragVariant: raw.fragVariant,
    flags: raw.flags,
    reserved: raw.reserved,
    reserved0: raw.reserved0,
    reserved2: raw.reserved2,
  });
  if (!Number.isInteger(key.clipSetId) || key.clipSetId < 0 || key.clipSetId > 0xffffffff) {
    throw new RangeError(`items[${index}].clipSetId: invalid resolved clipSetId`);
  }
  return { key, packed: packBatchKey(key) };
}

function normalizeEntry(raw, index, ctx) {
  if (!raw || typeof raw !== 'object') throw new TypeError(`buildDrawPlan: items[${index}] must be an object`);
  const id = normalizeId(raw.id, `items[${index}].id`);

  let explicitBarrier = null;
  if (raw.barrier !== undefined && raw.barrier !== null && raw.barrier !== false) {
    if (raw.barrier === true) {
      explicitBarrier = typeof raw.barrierKind === 'string' && raw.barrierKind.length > 0 ? raw.barrierKind : 'barrier';
    } else if (typeof raw.barrier === 'string' && raw.barrier.length > 0) {
      explicitBarrier = typeof raw.barrierKind === 'string' && raw.barrierKind.length > 0 ? raw.barrierKind : raw.barrier;
    } else if (typeof raw.barrier === 'object' && typeof raw.barrier.kind === 'string' && raw.barrier.kind.length > 0) {
      explicitBarrier = raw.barrier.kind;
    } else {
      throw new TypeError(`items[${index}].barrier: expected boolean or non-empty string`);
    }
  }

  const positioned = raw.positioned === undefined ? false : requireBoolean(raw.positioned, `items[${index}].positioned`);
  const numericOrderPath = typeof raw.orderPath === 'number'
    ? requireFiniteNumber(raw.orderPath, `items[${index}].orderPath`) : null;
  const orderPath = normalizeOrderPath(raw.orderPath, `items[${index}].orderPath`, index);
  const zInfo = effectiveZInfo(raw, `items[${index}]`);
  const subOrder = raw.subOrder === undefined ? 0 : requireFiniteNumber(raw.subOrder, `items[${index}].subOrder`);
  const groupChain = normalizeGroupChain(raw.renderGroupChain, `items[${index}].renderGroupChain`);
  const passIsland = normalizePassIsland(raw.passIsland);

  let islandChain = null;
  if (raw.islandChain !== undefined && raw.islandChain !== null) {
    if (!Array.isArray(raw.islandChain)) throw new TypeError(`items[${index}].islandChain: expected array`);
    islandChain = [];
    for (let k = 0; k < raw.islandChain.length; k += 1) {
      if (!Object.prototype.hasOwnProperty.call(raw.islandChain, k)) {
        throw new TypeError(`items[${index}].islandChain[${k}]: island must not be null`);
      }
      const isl = raw.islandChain[k];
      let normalized;
      try {
        normalized = normalizePassIsland(isl);
      } catch (err) {
        throw failClosedTypeError(err, `items[${index}].islandChain[${k}]`);
      }
      if (!normalized) throw new TypeError(`items[${index}].islandChain[${k}]: island must not be null`);
      islandChain.push(normalized);
    }
  }
  const effectiveIsland = passIsland
    || (islandChain && islandChain.length > 0 ? islandChain[islandChain.length - 1] : null);

  let parentPassIslandId = null;
  if (raw.parentPassIslandId !== undefined && raw.parentPassIslandId !== null) {
    parentPassIslandId = requireU32(raw.parentPassIslandId, `items[${index}].parentPassIslandId`);
  } else if (raw.passIsland && typeof raw.passIsland === 'object' && raw.passIsland.parentPassIslandId !== undefined && raw.passIsland.parentPassIslandId !== null) {
    parentPassIslandId = requireU32(raw.passIsland.parentPassIslandId, `items[${index}].passIsland.parentPassIslandId`);
  }

  let hostId = null;
  if (raw.hostId !== undefined && raw.hostId !== null) hostId = normalizeId(raw.hostId, `items[${index}].hostId`);
  let hostPath = null;
  if (raw.hostPath !== undefined && raw.hostPath !== null) {
    hostPath = normalizeOrderPath(raw.hostPath, `items[${index}].hostPath`, index);
  }

  let explicitSeq = null;
  if (raw.dfsIndex !== undefined && raw.dfsIndex !== null) {
    explicitSeq = requireFiniteNumber(raw.dfsIndex, `items[${index}].dfsIndex`);
  } else if (raw.localOrder !== undefined && raw.localOrder !== null) {
    explicitSeq = requireFiniteNumber(raw.localOrder, `items[${index}].localOrder`);
  }

  let slotId;
  if (raw.slotId !== undefined && raw.slotId !== null) {
    let slotValue;
    try {
      slotValue = raw.slotId;
    } catch (err) {
      throw failClosedTypeError(err, `items[${index}].slotId`);
    }
    slotId = requireU32(slotValue, `items[${index}].slotId`);
  } else if (!explicitBarrier) {
    throw new TypeError(`items[${index}].slotId: required for drawable items`);
  }

  const liveBarrier = raw.liveBarrier === undefined ? false : requireBoolean(raw.liveBarrier, `items[${index}].liveBarrier`);
  const canvasBarrier = raw.canvasBarrier === undefined ? false : requireBoolean(raw.canvasBarrier, `items[${index}].canvasBarrier`);
  if (liveBarrier && canvasBarrier) throw new RangeError(`items[${index}]: liveBarrier and canvasBarrier are mutually exclusive`);

  const base = {
    raw,
    inputIndex: index,
    id,
    slotId,
    positioned,
    orderPath,
    effectivePath: orderPath,
    zValue: zInfo.zValue,
    zClass: zInfo.zClass,
    zSource: zInfo.zSource,
    isTextPass: zInfo.isTextPass,
    subOrder,
    groupChain,
    groupToken: groupChain.length > 0 ? pathKey(groupChain) : null,
    passIsland: effectiveIsland,
    explicitPassIsland: passIsland,
    islandChain,
    hostId,
    hostPath,
    parentPassIslandId,
    explicitSeq,
    sequenceOrder: explicitSeq !== null ? explicitSeq : numericOrderPath,
    explicitBarrier,
    liveBarrier,
    canvasBarrier,
  };

  if (explicitBarrier) return base;

  let single = false;
  if (raw.single !== undefined) single = requireBoolean(raw.single, `items[${index}].single`);
  if (raw.instanced === false) single = true;
  if (raw.unbatchable === true) single = true;
  if (raw.drawKind === 'single') single = true;
  if (liveBarrier || canvasBarrier) single = true;

  // canonicalizeStyleState resolves clipChain -> clipSetId through the interner and then
  // normalizes every alias spelling to identical packed words, so precomputed-id and
  // chain-form items with equal state merge into one batch.
  const canonical = canonicalizeStyleState(raw, { clipInterner: ctx.clipInterner || undefined });
  const clipSetId = canonical.clipSetId;
  const { key, packed } = packEntryBatchKey(raw, index, effectiveIsland, clipSetId);

  let primitiveKind = 'unknown';
  if (raw.primitiveKind !== undefined && raw.primitiveKind !== null) {
    if (typeof raw.primitiveKind !== 'string') throw new TypeError(`items[${index}].primitiveKind: expected string`);
    primitiveKind = raw.primitiveKind;
  }
  let primMode = 0;
  if (raw.primMode !== undefined && raw.primMode !== null) {
    primMode = requireU32(raw.primMode, `items[${index}].primMode`);
    if (primMode > 255) throw new RangeError(`items[${index}].primMode: must be <= 255`);
  }

  return {
    ...base,
    single,
    key,
    packed,
    resolvedClipSetId: clipSetId,
    primitiveKind,
    primMode,
  };
}

function compareNodeDescriptor(a, b) {
  const ta = a.isTextPass ? 1 : 0;
  const tb = b.isTextPass ? 1 : 0;
  if (ta !== tb) return ta - tb;
  const na = a.zValue < 0 ? 1 : 0;
  const nb = b.zValue < 0 ? 1 : 0;
  if (na !== nb) return na - nb;
  const za = a.zValue === 0 ? 0 : 1;
  const zb = b.zValue === 0 ? 0 : 1;
  if (za !== zb) return za - zb;
  if (a.zValue !== b.zValue) return a.zValue - b.zValue;
  if (a.subOrder !== b.subOrder) return a.subOrder - b.subOrder;
  return compareIds(a.id, b.id);
}

function chooseNodeDescriptor(entries) {
  let best = null;
  for (const candidate of entries) {
    if (!best || compareNodeDescriptor(candidate, best) < 0) best = candidate;
  }
  return best;
}

function compareOrderPaths(a, b) {
  const count = Math.min(a.length, b.length);
  for (let i = 0; i < count; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function fallbackTextPassPath(entry, entries) {
  let candidatePath = entry.orderPath;
  let resolved = null;
  while (true) {
    const bucket = entries.filter((e) => e !== entry && e.explicitBarrier === null
      && !e.isTextPass && samePath(e.orderPath, candidatePath));
    if (bucket.some((e) => e.zValue >= 0 || (entry.zValue !== 0 && e.zValue === entry.zValue))) {
      resolved = candidatePath;
      break;
    }
    if (candidatePath.length === 0) break;
    candidatePath = candidatePath.slice(0, -1);
  }
  return resolved || entry.orderPath;
}

// Follows the hostId chain to its terminal so chained textPass hosts resolve to the
// ultimate host path regardless of input order. Cycles resolve to the
// lexicographically smallest orderPath in the cycle, keeping the result
// permutation-invariant.
function resolveTextPassEffectivePath(entry, entries, byId) {
  if (entry.hostPath) return entry.hostPath;
  if (entry.hostId === null) return fallbackTextPassPath(entry, entries);
  const chain = [entry];
  const seen = new Set([entry]);
  let cur = entry;
  while (cur.hostId !== null && !cur.hostPath) {
    const host = byId.get(`${typeof cur.hostId}:${String(cur.hostId)}`);
    if (!host) break;
    if (seen.has(host)) {
      const cycle = chain.slice(chain.indexOf(host));
      let best = cycle[0].orderPath;
      for (const member of cycle) {
        if (compareOrderPaths(member.orderPath, best) < 0) best = member.orderPath;
      }
      return best;
    }
    chain.push(host);
    seen.add(host);
    cur = host;
    if (!cur.isTextPass) break;
  }
  if (cur.hostPath) return cur.hostPath;
  if (!cur.isTextPass) return cur.orderPath;
  return fallbackTextPassPath(cur, entries);
}

function prepareSortMetadata(entries) {
  const nodeBuckets = new Map();
  const byId = new Map();
  for (const entry of entries) {
    byId.set(`${typeof entry.id}:${String(entry.id)}`, entry);
    entry.effectivePath = entry.orderPath;
  }

  // Resolve textPass effective path: textPass belongs to its host node even when
  // its orderPath is the host path or collides with a negative-z child path.
  // Host chains resolve transitively so the outcome never depends on input order.
  for (const entry of entries) {
    if (!entry.isTextPass) continue;
    entry.effectivePath = resolveTextPassEffectivePath(entry, entries, byId);
  }

  for (const entry of entries) {
    if (entry.explicitBarrier !== null) continue;
    const key = pathKey(entry.effectivePath);
    let list = nodeBuckets.get(key);
    if (!list) {
      list = [];
      nodeBuckets.set(key, list);
    }
    list.push(entry);
  }
  const nodeDescriptors = new Map();
  for (const [key, list] of nodeBuckets) nodeDescriptors.set(key, chooseNodeDescriptor(list));

  // Hosts that own a textPass item or a negative-z child keep DFS sibling index order
  // (so host -> negative children -> textPass -> next sibling stays intact even with
  // numeric zIndex); ordinary same-phase siblings compare numeric zIndex/zClass.
  const specialNodePaths = new Set();
  for (const entry of entries) {
    if (entry.explicitBarrier !== null) continue;
    if (entry.isTextPass) specialNodePaths.add(pathKey(entry.effectivePath));
  }
  for (const entry of entries) {
    if (entry.explicitBarrier !== null || entry.isTextPass) continue;
    if (entry.zValue < 0 && entry.effectivePath.length > 0) {
      const parentKey = pathKey(entry.effectivePath.slice(0, -1));
      if (nodeDescriptors.has(parentKey)) specialNodePaths.add(parentKey);
    }
  }

  for (const entry of entries) {
    const path = entry.effectivePath;
    const sortKey = [];
    for (let depth = 0; depth < path.length; depth += 1) {
      const prefix = path.slice(0, depth + 1);
      const prefixKey = pathKey(prefix);
      const desc = nodeDescriptors.get(prefixKey) || null;
      const phase = entryBranchPhase(desc);
      let zKey = 0;
      if (phase === 1) zKey = desc ? desc.zValue : 0;
      else if (phase === 4 && desc && !specialNodePaths.has(prefixKey)
        && (desc.zSource === 'zIndex' || desc.zSource === 'zClassNumeric' || desc.zSource === 'zClassString')) zKey = desc.zValue;
      sortKey.push(phase, zKey, prefix[depth]);
    }
    sortKey.push(entry.isTextPass ? 2 : 0);
    sortKey.push(roleRankAtSamePath(entry));
    sortKey.push(entry.subOrder);
    entry.sortKey = sortKey;
  }
  return { nodeDescriptors, byId };
}

function entryBranchPhase(desc) {
  if (!desc) return 3;
  if (desc.zValue < 0) return 1;
  if (desc.zValue > 0) return 4;
  return desc.positioned ? 4 : 3;
}

function roleRankAtSamePath(entry) {
  if (entry.isTextPass) return 2;
  if (entry.zValue < 0) return 1;
  return 0;
}

function compareSortKeys(a, b) {
  const count = Math.min(a.length, b.length);
  for (let i = 0; i < count; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

// Ordering priority:
// 1) positioned two-bucket partition;
// 2) explicit dfsIndex / numeric orderPath (sequenceOrder) when every item supplies it;
// 3) array orderPath tree key: node phase (negativeZ=1/flow=3/normalZ=4, textPass wrapped
//    inside its host node), numeric zIndex/zClass among ordinary same-phase siblings,
//    then DFS child index; subOrder/id final tie-breaks.
function makeComparator(useSequence) {
  return (a, b) => {
    if (a.positioned !== b.positioned) return a.positioned ? 1 : -1;
    if (useSequence) {
      if (a.sequenceOrder !== b.sequenceOrder) return a.sequenceOrder - b.sequenceOrder;
    } else {
      const keyCmp = compareSortKeys(a.sortKey, b.sortKey);
      if (keyCmp !== 0) return keyCmp;
    }
    if (a.subOrder !== b.subOrder) return a.subOrder - b.subOrder;
    return compareIds(a.id, b.id);
  };
}

export function compareDrawItems(a, b) {
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') {
    throw new TypeError('compareDrawItems: expected two item objects');
  }
  const make = (raw, index) => {
    const id = raw.id !== undefined ? normalizeId(raw.id, `compareDrawItems[${index}].id`) : 0;
    const positioned = raw.positioned === undefined ? false : requireBoolean(raw.positioned, `compareDrawItems[${index}].positioned`);
    const orderPath = normalizeOrderPath(raw.orderPath, `compareDrawItems[${index}].orderPath`, 0);
    const zInfo = effectiveZInfo(raw, `compareDrawItems[${index}]`);
    const subOrder = raw.subOrder === undefined ? 0 : requireFiniteNumber(raw.subOrder, `compareDrawItems[${index}].subOrder`);
    const explicitSeq = raw.dfsIndex !== undefined ? requireFiniteNumber(raw.dfsIndex, 'dfsIndex')
      : (raw.localOrder !== undefined ? requireFiniteNumber(raw.localOrder, 'localOrder') : null);
    const numericPath = typeof raw.orderPath === 'number' ? requireFiniteNumber(raw.orderPath, 'orderPath') : null;
    const hostPath = raw.hostPath !== undefined && raw.hostPath !== null
      ? normalizeOrderPath(raw.hostPath, `compareDrawItems[${index}].hostPath`, 0) : null;
    const hostId = raw.hostId !== undefined && raw.hostId !== null
      ? normalizeId(raw.hostId, `compareDrawItems[${index}].hostId`) : null;
    return {
      raw,
      inputIndex: index,
      id,
      positioned,
      orderPath,
      effectivePath: orderPath,
      zValue: zInfo.zValue,
      zClass: zInfo.zClass,
      zSource: zInfo.zSource,
      isTextPass: zInfo.isTextPass,
      subOrder,
      explicitBarrier: null,
      explicitSeq,
      sequenceOrder: explicitSeq !== null ? explicitSeq : numericPath,
      hostPath,
      hostId,
    };
  };
  const ea = make(a, 0);
  const eb = make(b, 1);
  const entries = [ea, eb];
  prepareSortMetadata(entries);
  const useSequence = ea.sequenceOrder !== null && eb.sequenceOrder !== null;
  return makeComparator(useSequence)(ea, eb);
}

function frameBarrier(kind, frame) {
  const cmd = {
    kind: 'barrier',
    barrierKind: kind,
    passIslandId: frame.island ? frame.island.passIslandId : 0,
    targetId: frame.island ? frame.island.targetId : 0,
    count: 0,
    instanceIndices: new Uint32Array(0),
  };
  if (frame.island) cmd.passIslandKind = frame.island.kind;
  else if (frame.groupChain) cmd.passIslandKind = 'group';
  if (frame.groupChain) cmd.groupChain = frame.groupChain.slice();
  if (frame.groupToken) cmd.groupToken = frame.groupToken;
  return cmd;
}

function explicitBarrierCommand(barrierKind, island, extra) {
  const cmd = {
    kind: 'barrier',
    barrierKind,
    passIslandId: island ? island.passIslandId : 0,
    targetId: island ? island.targetId : 0,
    count: 0,
    instanceIndices: new Uint32Array(0),
  };
  if (island) cmd.passIslandKind = island.kind;
  if (extra) {
    if (extra.itemId !== undefined) cmd.itemId = extra.itemId;
    if (extra.slotId !== undefined) cmd.slotId = extra.slotId;
  }
  return cmd;
}

function cloneSnapshotValue(value, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const entry of value) out.push(cloneSnapshotValue(entry, seen));
    return out;
  }
  if (ArrayBuffer.isView(value)) return Array.from(value);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  seen.set(value, out);
  for (const k of Object.keys(value)) {
    Object.defineProperty(out, k, {
      value: cloneSnapshotValue(value[k], seen),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function snapshotItem(raw) {
  const out = {};
  for (const k of Object.keys(raw)) {
    Object.defineProperty(out, k, {
      value: cloneSnapshotValue(raw[k]),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function buildDrawCommand(kind, entries, packed, island, arrayMode) {
  const keyInfo = unpackBatchKey(packed);
  const slots = new Array(entries.length);
  let firstPrimMode = entries[0].primMode;
  let mixedPrimMode = false;
  for (let i = 0; i < entries.length; i += 1) {
    slots[i] = entries[i].slotId;
    if (entries[i].primMode !== firstPrimMode) mixedPrimMode = true;
  }
  const instanceIndices = arrayMode ? slots : new Uint32Array(slots);
  return {
    kind,
    batchKey: keyInfo,
    batchKeyWords: [packed.word0, packed.word1, packed.word2],
    programFamily: keyInfo.programFamily,
    primMode: mixedPrimMode ? null : firstPrimMode,
    blendMode: keyInfo.blendMode,
    textureSet: [keyInfo.texBinding, keyInfo.auxTexId],
    clipSetId: keyInfo.clipSetId,
    scissorId: keyInfo.scissorId,
    passIslandId: island ? island.passIslandId : 0,
    count: entries.length,
    instanceIndices,
    items: entries.map((entry) => snapshotItem(entry.raw)),
  };
}

function safeReadFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// Provable paint rect [x0, y0, x1, y1] for reorder/zero-area decisions. Returns null for
// missing/invalid/non-finite rects; callers pin or keep such items. Prefers item.rect, then
// item.geometry, then {x, y, width, height} from the item itself. Never throws: hostile
// getters and cycles fail closed to null.
function tryEntryPaintRect(raw) {
  try {
    if (!raw || typeof raw !== 'object') return null;
    const candidate = raw.rect !== undefined && raw.rect !== null ? raw.rect
      : (raw.geometry !== undefined && raw.geometry !== null ? raw.geometry : raw);
    if (Array.isArray(candidate) || ArrayBuffer.isView(candidate)) {
      if (candidate.length !== 4) return null;
      const x = safeReadFinite(candidate[0]);
      const y = safeReadFinite(candidate[1]);
      const w = safeReadFinite(candidate[2]);
      const h = safeReadFinite(candidate[3]);
      if (x === null || y === null || w === null || h === null) return null;
      return [Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)];
    }
    if (candidate && typeof candidate === 'object') {
      if (candidate.x0 !== undefined || candidate.x1 !== undefined
        || candidate.y0 !== undefined || candidate.y1 !== undefined) {
        const x0 = safeReadFinite(candidate.x0);
        const y0 = safeReadFinite(candidate.y0);
        const x1 = safeReadFinite(candidate.x1);
        const y1 = safeReadFinite(candidate.y1);
        if (x0 === null || y0 === null || x1 === null || y1 === null) return null;
        return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
      }
      const x = safeReadFinite(candidate.x !== undefined ? candidate.x : candidate.left);
      const y = safeReadFinite(candidate.y !== undefined ? candidate.y : candidate.top);
      const w = safeReadFinite(candidate.width !== undefined ? candidate.width : candidate.w);
      const h = safeReadFinite(candidate.height !== undefined ? candidate.height : candidate.h);
      if (x === null || y === null || w === null || h === null) return null;
      return [Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)];
    }
  } catch {
    return null;
  }
  return null;
}

// Positive-area interior intersection only: edge- or corner-touching rects are disjoint.
function rectsOverlapPositive(a, b) {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

// Regroups entries by identical packed words within this segment (callers guarantee the
// segment has no barriers/islands/textPass/singles and all entries are batchable).
// Each entry, in segment order, is inserted immediately after the last already-placed
// entry sharing its packed words, but only when it can cross every entry it jumps over:
// both rects must be provable and disjoint under positive-area overlap. Entries without
// provable rects act as pins, zero-area rects never overlap, and any inverted pair is
// checked exactly once (when the later-in-segment entry is inserted), so overlapping
// pairs always keep their segment relative order. The result depends only on the
// segment's sorted order, never on input array order.
function reorderSegmentByBatchKey(segment) {
  const keyOf = (entry) => `${entry.packed.word0}:${entry.packed.word1}:${entry.packed.word2}`;
  const canCross = (moving, crossed) => {
    const rm = moving.paintRect || null;
    const rc = crossed.paintRect || null;
    if (!rm || !rc) return false;
    return !rectsOverlapPositive(rm, rc);
  };
  const out = [];
  for (const entry of segment) {
    const key = keyOf(entry);
    let insertAt = out.length;
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (keyOf(out[i]) === key) {
        insertAt = i + 1;
        break;
      }
    }
    let blocked = false;
    for (let i = insertAt; i < out.length; i += 1) {
      if (!canCross(entry, out[i])) {
        blocked = true;
        break;
      }
    }
    if (blocked) out.push(entry);
    else out.splice(insertAt, 0, entry);
  }
  return out;
}

function isReorderEligible(entry) {
  return entry.explicitBarrier === null
    && !entry.liveBarrier
    && !entry.canvasBarrier
    && !entry.isTextPass
    && !entry.single
    && !entry.passIsland
    && entry.groupChain.length === 0
    && !(entry.islandChain && entry.islandChain.length > 0);
}

// Hidden paint suppression shared with visibility.mjs ('hidden' reason):
// visible===false, visibility 'hidden'/'collapse', opacity===0, display 'none'.
// Reads fail closed as TypeError (hostile getters never leak raw coercion errors).
function isItemHiddenForPaint(raw, index) {
  let visibleValue;
  let visibilityValue;
  let opacityValue;
  let displayValue;
  try {
    visibleValue = raw.visible;
    visibilityValue = raw.visibility;
    opacityValue = raw.opacity;
    displayValue = raw.display;
  } catch (err) {
    throw failClosedTypeError(err, `items[${index}]`);
  }
  if (visibleValue !== undefined) requireBoolean(visibleValue, `items[${index}].visible`);
  if (visibleValue === false) return true;
  if (typeof visibilityValue === 'string') {
    const v = visibilityValue.trim().toLowerCase();
    if (v === 'hidden' || v === 'collapse') return true;
  }
  if (typeof opacityValue === 'number' && Number.isFinite(opacityValue) && opacityValue === 0) return true;
  if (typeof displayValue === 'string' && displayValue.trim().toLowerCase() === 'none') return true;
  return false;
}

export function buildDrawPlan(items, opts = {}) {
  if (!Array.isArray(items)) throw new TypeError('buildDrawPlan: items must be an array');
  if (!opts || typeof opts !== 'object') throw new TypeError('buildDrawPlan: opts must be an object');
  let arrayMode;
  let clipInterner;
  let reorderNonOverlapping;
  let cullZeroArea;
  try {
    arrayMode = opts.instanceIndices === 'array' || opts.typedArrays === false;
    clipInterner = opts.clipInterner;
    if (clipInterner !== undefined && (!clipInterner || typeof clipInterner.internClipSet !== 'function')) {
      throw new TypeError('buildDrawPlan: opts.clipInterner must provide internClipSet(clips)');
    }
    reorderNonOverlapping = opts.reorderNonOverlapping === true;
    cullZeroArea = opts.cullZeroArea === true;
  } catch (err) {
    throw failClosedTypeError(err, 'buildDrawPlan: opts');
  }

  const entries = [];
  let hiddenCount = 0;
  let culledZeroAreaCount = 0;
  const seenIds = new Map();
  const seenSlots = new Map();
  for (let i = 0; i < items.length; i += 1) {
    let raw;
    try {
      raw = items[i];
    } catch (err) {
      throw failClosedTypeError(err, `buildDrawPlan: items[${i}]`);
    }
    if (!raw || typeof raw !== 'object') throw new TypeError(`buildDrawPlan: items[${i}] must be an object`);
    if (isItemHiddenForPaint(raw, i)) {
      hiddenCount += 1;
      continue;
    }
    const paintRect = tryEntryPaintRect(raw);
    const isBarrierLike = (raw.barrier !== undefined && raw.barrier !== null && raw.barrier !== false)
      || raw.liveBarrier === true || raw.canvasBarrier === true;
    if (!isBarrierLike && cullZeroArea && paintRect && (paintRect[2] - paintRect[0] === 0 || paintRect[3] - paintRect[1] === 0)) {
      culledZeroAreaCount += 1;
      continue;
    }
    let entry;
    try {
      entry = normalizeEntry(raw, i, { clipInterner });
    } catch (err) {
      throw failClosedTypeError(err, `items[${i}]`);
    }
    entry.paintRect = paintRect;
    const idKey = `${typeof entry.id}:${String(entry.id)}`;
    if (seenIds.has(idKey)) throw new RangeError(`buildDrawPlan: duplicate item id ${JSON.stringify(entry.id)}`);
    seenIds.set(idKey, entry.id);
    if (!entry.explicitBarrier && entry.slotId !== undefined) {
      if (seenSlots.has(entry.slotId)) {
        throw new RangeError(`buildDrawPlan: duplicate slotId ${entry.slotId} (items ${JSON.stringify(seenSlots.get(entry.slotId))} and ${JSON.stringify(entry.id)})`);
      }
      seenSlots.set(entry.slotId, entry.id);
    }
    entries.push(entry);
  }

  prepareSortMetadata(entries);
  const useSequence = entries.length > 0 && entries.every((entry) => entry.sequenceOrder !== null && entry.sequenceOrder !== undefined);
  entries.sort(makeComparator(useSequence));
  if (reorderNonOverlapping) {
    for (let i = 0; i < entries.length; i += 1) entries[i].reorderFromIndex = i;
    const reordered = [];
    let segment = [];
    const flushSegment = () => {
      if (segment.length > 0) reordered.push(...reorderSegmentByBatchKey(segment));
      segment = [];
    };
    for (const entry of entries) {
      if (!isReorderEligible(entry)) {
        flushSegment();
        reordered.push(entry);
        continue;
      }
      segment.push(entry);
    }
    flushSegment();
    entries.length = 0;
    entries.push(...reordered);
  }
  const groupIslandMap = buildGroupIslandMap(entries);
  for (const entry of entries) {
    if (entry.explicitBarrier !== null || entry.groupChain.length === 0) continue;
    if (entry.passIsland && entry.passIsland.kind === 'backdrop' && !(entry.islandChain && entry.islandChain.length > 0)) continue;
    if (entry.explicitPassIsland) continue;
    const resolvedIsland = groupIslandMap.get(groupTokenPrefix(entry.groupChain, entry.groupChain.length));
    if (!resolvedIsland) continue;
    let effectiveIsland = resolvedIsland;
    const rawTarget = entry.raw.targetId;
    if (rawTarget !== undefined && rawTarget !== null && rawTarget !== resolvedIsland.targetId) {
      if (rawTarget >= 1 && rawTarget <= 63) {
        effectiveIsland = Object.freeze({
          kindCode: resolvedIsland.kindCode,
          kind: resolvedIsland.kind,
          slot: rawTarget,
          targetId: rawTarget,
          passIslandId: resolvedIsland.kindCode * 64 + rawTarget,
        });
      } else if (rawTarget === 0) {
        effectiveIsland = null;
      }
    }
    entry.passIsland = effectiveIsland;
    const repacked = packEntryBatchKey(entry.raw, entry.inputIndex, effectiveIsland, entry.resolvedClipSetId);
    entry.key = repacked.key;
    entry.packed = repacked.packed;
  }

  const commands = [];
  let openRun = null;
  let islandStack = [];
  let stateRecordsEmitted = 0;
  let stateRecordsCoalesced = 0;
  let lastEmittedStateKey = null;

  const flushRun = () => {
    if (!openRun) return;
    commands.push(buildDrawCommand('instanced', openRun.entries, openRun.packed, openRun.island, arrayMode));
    openRun = null;
  };

  // State records stand in for GPU program/blend/clip/scissor re-emission between draw
  // commands; identical consecutive (clipSetId, scissorId) state coalesces into the
  // previous record instead of emitting a redundant one.
  const emitStateRecord = (entry) => {
    const stateKey = `${entry.packed.word1}:${entry.key.scissorId}`;
    if (stateKey === lastEmittedStateKey) {
      stateRecordsCoalesced += 1;
      return;
    }
    lastEmittedStateKey = stateKey;
    stateRecordsEmitted += 1;
  };

  const closeFrame = (frame) => {
    flushRun();
    commands.push(frameBarrier('pass-island-close', frame));
    lastEmittedStateKey = null;
  };

  const closeAllFrames = () => {
    while (islandStack.length > 0) closeFrame(islandStack.pop());
  };

  const openFramesTo = (frames) => {
    let common = 0;
    while (common < islandStack.length && common < frames.length && islandStack[common].key === frames[common].key) {
      common += 1;
    }
    while (islandStack.length > common) closeFrame(islandStack.pop());
    for (let i = common; i < frames.length; i += 1) {
      flushRun();
      commands.push(frameBarrier('pass-island-open', frames[i]));
      lastEmittedStateKey = null;
      islandStack.push(frames[i]);
    }
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const hard = isHardBarrierEntry(entry);

    if (hard) {
      flushRun();
      closeAllFrames();
      if (entry.explicitBarrier !== null) {
        const extra = { itemId: entry.id };
        if (entry.slotId !== undefined) extra.slotId = entry.slotId;
        commands.push(explicitBarrierCommand(entry.explicitBarrier, entry.passIsland, extra));
        // Any hard barrier (pass-island open/close included) invalidates the coalesced
        // clip/scissor state, so the next draw must re-emit its state record.
        lastEmittedStateKey = null;
        continue;
      }
      if (entry.liveBarrier || entry.canvasBarrier) {
        // Canvas/live barriers intentionally reset the GPU clip/scissor state, so they
        // always break the open run and force the next state record to re-emit.
        const kind = entry.liveBarrier ? 'live' : 'canvas';
        commands.push(buildDrawCommand(kind, [entry], entry.packed, entry.passIsland, arrayMode));
        lastEmittedStateKey = null;
        continue;
      }
      const frames = buildTargetFrames(entry, islandStack, groupIslandMap);
      openFramesTo(frames);
    } else {
      const frames = buildTargetFrames(entry, islandStack, groupIslandMap);
      openFramesTo(frames);
    }

    if (entry.single) {
      flushRun();
      emitStateRecord(entry);
      commands.push(buildDrawCommand('single', [entry], entry.packed, entry.passIsland, arrayMode));
      continue;
    }
    const topFrameKey = islandStack.length > 0 ? islandStack[islandStack.length - 1].key : '';
    const textPassKey = entry.isTextPass ? pathKey(entry.effectivePath) : '';
    // Clip/scissor coalescing: identical consecutive clipSetId + scissorId (already part of
    // the packed words) keep the open run alive, so unchanged clip state neither splits the
    // batch nor re-emits a state record; any clip/scissor change flushes via word mismatch.
    if (
      openRun
      && openRun.topFrameKey === topFrameKey
      && openRun.isTextPass === entry.isTextPass
      && openRun.textPassKey === textPassKey
      && openRun.packed.word1 === entry.packed.word1
      && openRun.key.scissorId === entry.key.scissorId
      && samePackedWords(openRun.packed, entry.packed)
    ) {
      openRun.entries.push(entry);
    } else {
      flushRun();
      emitStateRecord(entry);
      openRun = {
        entries: [entry],
        packed: entry.packed,
        key: entry.key,
        island: entry.passIsland,
        topFrameKey,
        isTextPass: entry.isTextPass,
        textPassKey,
      };
    }
  }
  flushRun();
  closeAllFrames();
  flushRun();

  // drawCalls counts every draw command (instanced/single/canvas/live);
  // batches counts batch segments (instanced + single); barrierCount strictly
  // counts barrier commands (kind === 'barrier'); canvas/live are reported separately.
  const stats = {
    drawCalls: 0,
    instancedDrawCalls: 0,
    instanceCount: 0,
    batches: 0,
    barrierCount: 0,
    singleDrawCalls: 0,
    canvasDrawCalls: 0,
    liveDrawCalls: 0,
    canvasBarrierCount: 0,
    liveBarrierCount: 0,
    hiddenCount,
  };
  for (const cmd of commands) {
    if (cmd.kind === 'barrier') {
      stats.barrierCount += 1;
    } else if (cmd.kind === 'canvas') {
      stats.drawCalls += 1;
      stats.canvasDrawCalls += 1;
      stats.canvasBarrierCount += 1;
      stats.instanceCount += cmd.count;
    } else if (cmd.kind === 'live') {
      stats.drawCalls += 1;
      stats.liveDrawCalls += 1;
      stats.liveBarrierCount += 1;
      stats.instanceCount += cmd.count;
    } else if (cmd.kind === 'single') {
      stats.drawCalls += 1;
      stats.singleDrawCalls += 1;
      stats.instanceCount += cmd.count;
      stats.batches += 1;
    } else {
      stats.drawCalls += 1;
      stats.instancedDrawCalls += 1;
      stats.instanceCount += cmd.count;
      stats.batches += 1;
    }
  }

  return {
    commands,
    barrierCount: stats.barrierCount,
    stats,
    stateRecordsEmitted,
    stateRecordsCoalesced,
    culledZeroAreaCount,
  };
}

export function planItemIds(plan) {
  if (!plan || typeof plan !== 'object') throw new TypeError('planItemIds: plan must be an object');
  let commands;
  try {
    commands = plan.commands;
  } catch (err) {
    throw failClosedTypeError(err, 'planItemIds: plan.commands');
  }
  if (!Array.isArray(commands)) throw new TypeError('planItemIds: plan.commands must be an array');
  const out = [];
  for (let c = 0; c < commands.length; c += 1) {
    let cmd;
    try {
      cmd = commands[c];
    } catch (err) {
      throw failClosedTypeError(err, `planItemIds: commands[${c}]`);
    }
    if (!cmd || typeof cmd !== 'object') throw new TypeError(`planItemIds: commands[${c}] must be an object`);
    let items;
    try {
      items = cmd.items;
    } catch (err) {
      throw failClosedTypeError(err, `planItemIds: commands[${c}].items`);
    }
    if (items === undefined || items === null) continue;
    if (!Array.isArray(items)) throw new TypeError(`planItemIds: commands[${c}].items must be an array`);
    for (let k = 0; k < items.length; k += 1) {
      let item;
      let id;
      try {
        item = items[k];
        id = item && typeof item === 'object' ? item.id : undefined;
      } catch (err) {
        throw failClosedTypeError(err, `planItemIds: commands[${c}].items[${k}].id`);
      }
      if (!item || typeof item !== 'object') {
        throw new TypeError(`planItemIds: commands[${c}].items[${k}] must be an object`);
      }
      out.push(normalizeId(id, `planItemIds: commands[${c}].items[${k}].id`));
    }
  }
  return out;
}
