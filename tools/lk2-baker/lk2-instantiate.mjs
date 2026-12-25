import {
  ByteReader,
  asUint8Array,
  decodeUtf8,
  encodeUtf8,
  writeVarint5At,
} from '../../src/ir/bytes.mjs';
import {
  ROOT_SENTINEL,
  patchFrameAndViewport,
  patchNodeIds,
  validateLk2Header,
} from '../../src/ir/lk2-patch.mjs';
import { normalizeViewport } from '../../src/lk2/frame.mjs';
import { decodeLk2Sections } from './lk2-sections.mjs';
import {
  assertFrameSlotsMatchLayout,
  parseSelfContainedDeltaTemplateLayout,
} from './lk2-delta-layout.mjs';
import { DEFAULT_TEMPLATE_TREE_KEY_BYTE_LENGTH } from './lk2-template-plan.mjs';

export { parseSelfContainedDeltaTemplateLayout };

function assertTreeKeyMetaMatchesLayout(meta, authoritative, label) {
  if (!meta || !Number.isInteger(meta.byteOffset) || !Number.isInteger(meta.byteLength)) {
    throw new TypeError(`${label}: treeKeyMeta with integer byteOffset/byteLength is required`);
  }
  if (meta.byteLength <= 0) {
    throw new RangeError(`${label}: treeKeyMeta.byteLength must be > 0, got ${meta.byteLength}`);
  }
  if (authoritative && (meta.byteOffset !== authoritative.byteOffset || meta.byteLength !== authoritative.byteLength
    || (meta.lengthPrefixOffset !== undefined && authoritative.lengthPrefixOffset !== undefined && meta.lengthPrefixOffset !== authoritative.lengthPrefixOffset))) {
    throw new Error(`${label}: treeKeyMeta { byteOffset: ${meta.byteOffset}, byteLength: ${meta.byteLength}, lengthPrefixOffset: ${meta.lengthPrefixOffset} } does not match parsed LK2 header tree_key at { byteOffset: ${authoritative.byteOffset}, byteLength: ${authoritative.byteLength}, lengthPrefixOffset: ${authoritative.lengthPrefixOffset} }`);
  }
}

export function resolveTreeKeySlotMeta(layout, options = {}) {
  if (options.treeKeyMeta !== undefined && options.treeKeyMeta !== null) {
    assertTreeKeyMetaMatchesLayout(options.treeKeyMeta, layout.treeKeyMeta, 'resolveTreeKeySlotMeta');
    return {
      lengthPrefixOffset: options.treeKeyMeta.lengthPrefixOffset !== undefined ? options.treeKeyMeta.lengthPrefixOffset : layout.treeKeyMeta.lengthPrefixOffset,
      byteOffset: options.treeKeyMeta.byteOffset,
      byteLength: options.treeKeyMeta.byteLength,
      value: layout.treeKeyMeta.value,
    };
  }
  return layout.treeKeyMeta;
}

function assertU32Range(value, count, label) {
  if (!Number.isInteger(count) || count < 0) throw new RangeError(`${label}: count must be a non-negative integer`);
  if (count === 0) return;
  const last = value + count - 1;
  if (!Number.isSafeInteger(last) || last < 1 || last >= ROOT_SENTINEL) {
    throw new RangeError(`${label}: rebased id range [${value}, ${last}] hits ROOT_SENTINEL 0xFFFFFFFF or overflow`);
  }
}

function assertRebaseRanges(layout, { styleIdBase, textIdBase, nodeIdBase }) {
  assertU32Range(styleIdBase, layout.styleDefinitions.length, 'styleIdBase');
  assertU32Range(textIdBase, layout.textDefinitions.length, 'textIdBase');
  assertU32Range(nodeIdBase, layout.slots.length, 'nodeIdBase');
}

export function patchTemplateTreeKeyInPlace(bytesInput, poolTreeKey, treeKeyMeta) {
  const bytes = asUint8Array(bytesInput);
  if (typeof poolTreeKey !== 'string' || poolTreeKey.length === 0) {
    throw new TypeError('poolTreeKey must be a non-empty string');
  }
  const keyBytes = encodeUtf8(poolTreeKey);
  if (decodeUtf8(keyBytes) !== poolTreeKey) {
    throw new RangeError('poolTreeKey is not well-formed UTF-8 text (lone surrogate or unpaired code unit); refusing in-place tree_key overwrite');
  }
  assertTreeKeyMetaMatchesLayout(treeKeyMeta, null, 'patchTemplateTreeKeyInPlace');
  if (treeKeyMeta.byteOffset < 0 || treeKeyMeta.byteOffset + treeKeyMeta.byteLength > bytes.byteLength) {
    throw new RangeError(`patchTemplateTreeKeyInPlace: tree_key slot [${treeKeyMeta.byteOffset}, ${treeKeyMeta.byteOffset + treeKeyMeta.byteLength}) out of bounds for frame byteLength ${bytes.byteLength}`);
  }
  if (treeKeyMeta.lengthPrefixOffset !== undefined) {
    if (!Number.isInteger(treeKeyMeta.lengthPrefixOffset) || treeKeyMeta.lengthPrefixOffset < 0 || treeKeyMeta.lengthPrefixOffset >= treeKeyMeta.byteOffset) {
      throw new RangeError(`patchTemplateTreeKeyInPlace: lengthPrefixOffset ${treeKeyMeta.lengthPrefixOffset} must be an integer in [0, byteOffset ${treeKeyMeta.byteOffset})`);
    }
    const prefix = new ByteReader(bytes);
    prefix.seek(treeKeyMeta.lengthPrefixOffset);
    const declaredLength = prefix.varint();
    if (declaredLength !== treeKeyMeta.byteLength || prefix.offset !== treeKeyMeta.byteOffset) {
      throw new RangeError(`patchTemplateTreeKeyInPlace: length prefix at offset ${treeKeyMeta.lengthPrefixOffset} declares ${declaredLength} byte(s) ending at ${prefix.offset}, but treeKeyMeta is { byteOffset: ${treeKeyMeta.byteOffset}, byteLength: ${treeKeyMeta.byteLength} }`);
    }
  }
  const header = validateLk2Header(bytes);
  const headerKeyReader = new ByteReader(bytes);
  headerKeyReader.seek(24);
  headerKeyReader.varint();
  const headerKeyOffset = headerKeyReader.offset;
  const headerKeyLength = encodeUtf8(header.treeKey).byteLength;
  if (headerKeyOffset !== treeKeyMeta.byteOffset || headerKeyLength !== treeKeyMeta.byteLength) {
    throw new RangeError(`patchTemplateTreeKeyInPlace: treeKeyMeta { byteOffset: ${treeKeyMeta.byteOffset}, byteLength: ${treeKeyMeta.byteLength} } does not match parsed LK2 header tree_key at { byteOffset: ${headerKeyOffset}, byteLength: ${headerKeyLength} }`);
  }
  if (keyBytes.byteLength !== treeKeyMeta.byteLength) {
    throw new RangeError(`poolTreeKey UTF-8 byte length ${keyBytes.byteLength} != fixed template tree_key slot byte length ${treeKeyMeta.byteLength} (use an equal-length pool key such as ir:l2:0 or pad pool naming consistently)`);
  }
  bytes.set(keyBytes, treeKeyMeta.byteOffset);
  return bytes;
}

export function instantiateLk2TemplateForSession(source, templateIndex, options = {}) {
  const resolved = resolveTemplateEntry(source, templateIndex);
  const layout = resolved.layout;
  const poolTreeKey = options.poolTreeKey || layout.treeKey;
  const nodeIdBase = options.nodeIdBase !== undefined ? options.nodeIdBase : 1;
  const styleIdBase = options.styleIdBase !== undefined ? options.styleIdBase : layout.styleDefinitions.length > 0 ? 1 : 1;
  const textIdBase = options.textIdBase !== undefined ? options.textIdBase : 1;
  const frameId = options.frameId !== undefined ? options.frameId : 1;
  const targetParentNodeId = options.targetParentNodeId !== undefined ? options.targetParentNodeId : -1;
  const rootOrderStart = options.rootOrderStart !== undefined ? options.rootOrderStart : 0;

  if (!Number.isInteger(nodeIdBase) || nodeIdBase < 1 || nodeIdBase > 0xffffffff) throw new RangeError(`nodeIdBase must be integer in [1, 4294967295], got ${String(nodeIdBase)}`);
  if (!Number.isInteger(styleIdBase) || styleIdBase < 1) throw new RangeError('styleIdBase must be integer >= 1');
  if (!Number.isInteger(textIdBase) || textIdBase < 1) throw new RangeError('textIdBase must be integer >= 1');
  assertRebaseRanges(layout, { styleIdBase, textIdBase, nodeIdBase });
  if (!Number.isInteger(frameId) || frameId < 0 || frameId > 0xffffffff) throw new RangeError(`frameId must be a u32 integer, got ${String(frameId)}`);
  if (!Number.isInteger(rootOrderStart) || rootOrderStart < 0 || rootOrderStart > 0x7f) throw new RangeError(`rootOrderStart must be an integer in [0, 127], got ${String(options.rootOrderStart)}`);
  const hasExternalParent = targetParentNodeId !== null && targetParentNodeId !== undefined && targetParentNodeId !== -1 && targetParentNodeId !== ROOT_SENTINEL;
  if (hasExternalParent) {
    if (!Number.isInteger(targetParentNodeId) || targetParentNodeId < 1 || targetParentNodeId >= ROOT_SENTINEL) {
      throw new RangeError(`targetParentNodeId must be a positive NodeId or -1/null for top-level roots, got ${String(targetParentNodeId)}`);
    }
    if (layout.slots.length > 0) {
      const lastNodeId = nodeIdBase + layout.slots.length - 1;
      if (targetParentNodeId >= nodeIdBase && targetParentNodeId <= lastNodeId) {
        throw new RangeError(`targetParentNodeId ${targetParentNodeId} collides with the template's rebased node id range [${nodeIdBase}, ${lastNodeId}]`);
      }
    }
  }

  const bytes = new Uint8Array(resolved.bytes.byteLength);
  bytes.set(resolved.bytes);

  // 1) Fixed-length pool tree_key patch (zero memmove, length prefix untouched).
  const tkMeta = resolveTreeKeySlotMeta(layout, options);
  patchTemplateTreeKeyInPlace(bytes, poolTreeKey, tkMeta);

  // 2) Node IDs via patchNodeIds (5-byte varint slots; localParentIndex preserves hierarchy).
  const patchDesc = layout.slots.map((s, i) => ({
    localIndex: s.localIndex !== undefined ? s.localIndex : i,
    nodeIdOffset: s.nodeIdOffset,
    localParentIndex: s.localParentIndex === null || s.localParentIndex === undefined ? null : s.localParentIndex,
    ...(s.parentIdOffset !== null && s.parentIdOffset !== undefined && s.parentIdOffset >= 0 ? { parentIdOffset: s.parentIdOffset } : {}),
  }));
  patchNodeIds(bytes, nodeIdBase, patchDesc);

  // 3) External targetParentNodeId for roots (write ROOT_SENTINEL or targetParentNodeId into root parent slot).
  for (const rootOffset of layout.rootParentSlotOffsets) {
    writeVarint5At(bytes, rootOffset, hasExternalParent ? targetParentNodeId : ROOT_SENTINEL);
  }

  // 4) Style ID remapping across BOTH UpsertStyle definitions AND InsertNode style_id references.
  for (const def of layout.styleDefinitions) {
    writeVarint5At(bytes, def.byteOffset, styleIdBase + def.styleOrdinal);
  }
  for (const ref of layout.nodeStyleRefSlots) {
    writeVarint5At(bytes, ref.byteOffset, styleIdBase + ref.styleOrdinal);
  }

  // 5) Text ID remapping across BOTH UpsertText definitions AND InsertNode text_ref references.
  for (const def of layout.textDefinitions) {
    writeVarint5At(bytes, def.byteOffset, textIdBase + def.textOrdinal);
  }
  for (const ref of layout.nodeTextRefSlots) {
    writeVarint5At(bytes, ref.byteOffset, textIdBase + ref.textOrdinal);
  }

  // 6) Root sibling order normalization (rootOrderStart + rootIdx; in-place slots are fixed 1-byte varints).
  let rootIdx = 0;
  for (let i = 0; i < layout.slots.length; i += 1) {
    if (!layout.slots[i].placeholderIsRoot) continue;
    const ordOff = layout.nodeOrderOffsets && layout.nodeOrderOffsets[i];
    if (!Number.isInteger(ordOff) || ordOff < 0 || ordOff >= bytes.byteLength) {
      throw new Error(`root ${i} order slot offset ${String(ordOff)} is invalid`);
    }
    if (bytes[ordOff] >= 0x80) {
      throw new RangeError(`root ${i} order at byte offset ${ordOff} is a multi-byte varint; in-place root order renumbering requires a 1-byte slot`);
    }
    const nextOrder = rootOrderStart + rootIdx;
    if (nextOrder > 0x7f) {
      throw new RangeError(`root order ${nextOrder} (rootOrderStart ${rootOrderStart} + root index ${rootIdx}) cannot be encoded in the fixed 1-byte order varint slot`);
    }
    bytes[ordOff] = nextOrder;
    rootIdx += 1;
  }

  validateLk2Header(bytes);
  if (options.viewport) {
    const viewport = normalizeViewport(options.viewport);
    patchFrameAndViewport(bytes, frameId, viewport.width, viewport.height, viewport.dpr);
  } else {
    patchHeaderFrameId(bytes, frameId);
  }
  return bytes;
}

function patchHeaderFrameId(bytes, frameId) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  dv.setUint32(8, frameId, true);
}

function resolveTemplateEntry(source, templateIndex) {
  let frameBytes;
  let slotsFromDir = null;
  let presetLayout = null;

  if (source && Array.isArray(source.frames)) {
    const f = source.frames[templateIndex];
    if (!f) throw new RangeError(`templateIndex ${templateIndex} out of range [0, ${source.frames.length})`);
    frameBytes = asUint8Array(f.bytes);
    slotsFromDir = Array.isArray(f.slots) ? f.slots : null;
    presetLayout = f.layout || null;
  } else if (source && source.frames === undefined && Array.isArray(source.lk2Frames)) {
    const f = source.lk2Frames[templateIndex];
    if (!f) throw new RangeError(`templateIndex ${templateIndex} out of range`);
    frameBytes = asUint8Array(f.bytes);
    slotsFromDir = Array.isArray(f.slots) ? f.slots : null;
    presetLayout = f.layout || null;
  } else {
    const decoded = decodeLk2Sections(source);
    const f = decoded.frames[templateIndex];
    if (!f) throw new RangeError(`templateIndex ${templateIndex} out of range [0, ${decoded.frames.length})`);
    frameBytes = asUint8Array(f.bytes);
    slotsFromDir = f.slots;
  }

  const layout = parseSelfContainedDeltaTemplateLayout(frameBytes);
  if (presetLayout && presetLayout.treeKeyMeta !== undefined && presetLayout.treeKeyMeta !== null) {
    assertTreeKeyMetaMatchesLayout(presetLayout.treeKeyMeta, layout.treeKeyMeta, 'resolveTemplateEntry presetLayout');
  }
  if (slotsFromDir && slotsFromDir.length !== layout.slots.length) {
    throw new Error(`SEC_LK2_VARINT5_SLOTS slot count ${slotsFromDir.length} does not match parsed InsertNode count ${layout.slots.length} (slotCount must equal node count)`);
  }
  if (slotsFromDir && slotsFromDir.length === layout.slots.length) {
    // Cross-check and prefer authoritative SEC_LK2_VARINT5_SLOTS (0x0013) descriptors.
    assertFrameSlotsMatchLayout(slotsFromDir, layout);
    const byLocalIndex = slotsFromDir.slice().sort((a, b) => a.localIndex - b.localIndex);
    for (let i = 0; i < layout.slots.length; i += 1) {
      const fromDir = byLocalIndex[i];
      const dirParentIndex = fromDir.localParentIndex === -1 || fromDir.localParentIndex === null || fromDir.localParentIndex === undefined ? null : fromDir.localParentIndex;
      layout.slots[i].nodeIdOffset = fromDir.nodeIdOffset;
      layout.slots[i].localParentIndex = dirParentIndex;
      layout.slots[i].parentIdOffset = fromDir.parentIdOffset;
      layout.slots[i].isRoot = dirParentIndex === null;
    }
    for (let i = 0; i < layout.slots.length; i += 1) {
      layout.nodes[i].parentLocalIndex = layout.slots[i].localParentIndex;
    }
  }
  return { bytes: frameBytes, layout, headerByteLength: layout.headerByteLength };
}

// Build normalized payload objects directly consumable by Lk2Session.sendDelta (Lk2Session maintains highWater & shadow tree).
export function buildLk2SessionDeltaPayload(source, templateIndex, options = {}) {
  const resolved = resolveTemplateEntry(source, templateIndex);
  const layout = resolved.layout;
  const poolTreeKey = options.poolTreeKey || layout.treeKey;
  const nodeIdBase = options.nodeIdBase !== undefined ? options.nodeIdBase : 1;
  const styleIdBase = options.styleIdBase !== undefined ? options.styleIdBase : 1;
  const textIdBase = options.textIdBase !== undefined ? options.textIdBase : 1;
  const frameId = options.frameId !== undefined ? options.frameId : 1;
  const targetParentNodeId = options.targetParentNodeId !== undefined ? options.targetParentNodeId : -1;
  const viewport = options.viewport || layout.viewport;
  const hasExternalParent = targetParentNodeId !== null && targetParentNodeId !== undefined && targetParentNodeId !== -1 && targetParentNodeId !== ROOT_SENTINEL;
  if (hasExternalParent) {
    if (!Number.isInteger(targetParentNodeId) || targetParentNodeId < 1 || targetParentNodeId >= ROOT_SENTINEL) {
      throw new RangeError(`targetParentNodeId must be a positive NodeId or -1/null for top-level roots, got ${String(targetParentNodeId)}`);
    }
    if (layout.slots.length > 0) {
      const lastNodeId = nodeIdBase + layout.slots.length - 1;
      if (targetParentNodeId >= nodeIdBase && targetParentNodeId <= lastNodeId) {
        throw new RangeError(`targetParentNodeId ${targetParentNodeId} collides with the template's rebased node id range [${nodeIdBase}, ${lastNodeId}]`);
      }
    }
  }
  if (options.rootOrderStart !== undefined && (!Number.isInteger(options.rootOrderStart) || options.rootOrderStart < 0 || options.rootOrderStart > 0xffffffff)) {
    throw new RangeError(`rootOrderStart must be a u32 integer, got ${String(options.rootOrderStart)}`);
  }

  const styles = layout.styleDefinitions.map((d, ord) => ({ id: styleIdBase + ord, style: d.style }));
  const texts = layout.textDefinitions.map((d, ord) => ({ id: textIdBase + ord, bundle: d.bundle }));

  const childrenOrderByParent = new Map();
  let rootOrderCounter = 0;
  const startRootOrder = options.rootOrderStart !== undefined
    ? options.rootOrderStart
    : (hasExternalParent ? 0 : computeNextRootOrderFromSession(options.session));

  const ops = [];
  for (const def of layout.styleDefinitions) {
    ops.push({ op: 'UpsertStyle', styleId: styleIdBase + def.styleOrdinal, style: styles[def.styleOrdinal].style });
  }
  for (const def of layout.textDefinitions) {
    ops.push({ op: 'UpsertText', textId: textIdBase + def.textOrdinal, bundle: texts[def.textOrdinal].bundle });
  }
  for (const n of layout.nodes) {
    const parentId = n.parentLocalIndex === null || n.parentLocalIndex === undefined
      ? (hasExternalParent ? targetParentNodeId : null)
      : nodeIdBase + n.parentLocalIndex;
    let order;
    if (parentId === null) {
      order = startRootOrder + rootOrderCounter;
      rootOrderCounter += 1;
    } else {
      const count = childrenOrderByParent.get(parentId) || 0;
      order = count;
      childrenOrderByParent.set(parentId, count + 1);
    }
    ops.push({
      op: 'InsertNode',
      record: {
        id: nodeIdBase + n.localIndex,
        parentId,
        order,
        styleId: styleIdBase + layout.nodeStyleRefSlots[n.localIndex].styleOrdinal,
        textRef: textIdBase + layout.nodeTextRefSlots[n.localIndex].textOrdinal,
        tag: n.tag,
        colSpan: n.colSpan,
        rowSpan: n.rowSpan,
        ...(n.intrinsic ? { intrinsic: n.intrinsic } : {}),
      },
    });
  }

  return {
    payload: { treeKey: poolTreeKey, frameId, viewport, ops },
    meta: {
      treeKey: poolTreeKey,
      nodeIdBase,
      styleIdBase,
      textIdBase,
      nodeCount: layout.nodes.length,
      styleCount: layout.styleDefinitions.length,
      textCount: layout.textDefinitions.length,
      hasExternalParent,
      targetParentNodeId: hasExternalParent ? targetParentNodeId : null,
      rootOrderStart: startRootOrder,
      mappedNodeIds: layout.nodes.map((n) => nodeIdBase + n.localIndex),
    },
  };
}

function computeNextRootOrderFromSession(session) {
  if (!session) return 0;
  const key = session.activeTreeKey || session.treeKey;
  if (!key || !Array.isArray(session.poolKeys) || !session._slots) return 0;
  const slot = session._slots.get(key);
  if (!slot || !slot.tree || !Array.isArray(slot.tree.roots)) return 0;
  return slot.tree.roots.length;
}

// High-level session integration: calls lk2Session.sendDelta(payload) directly so Lk2Session updates highWater and shadow tree.
export function mountPrebakedTemplateOnLk2Session(lk2Session, source, templateIndex, options = {}) {
  if (!lk2Session || typeof lk2Session.sendDelta !== 'function' || typeof lk2Session.sendFull !== 'function') {
    throw new TypeError('mountPrebakedTemplateOnLk2Session: lk2Session must be an Lk2Session instance');
  }
  const poolTreeKey = options.poolTreeKey || lk2Session.activeTreeKey;
  if (!poolTreeKey) throw new Error('mountPrebakedTemplateOnLk2Session: no poolTreeKey specified and session has no activeTreeKey');
  if (lk2Session.selectTreeKey) {
    try {
      lk2Session.selectTreeKey(poolTreeKey);
    } catch {
      lk2Session.acquireTreeKey(poolTreeKey);
    }
  }

  const slot = lk2Session._slots && lk2Session._slots.get(poolTreeKey);
  const needsInitialBaseline = !slot || slot.tree === null || slot.wasmState !== 'live';
  const results = [];
  if (needsInitialBaseline) {
    const initVp = options.viewport || resolveTemplateEntry(source, templateIndex).layout.viewport;
    const init = lk2Session.sendFull({
      treeKey: poolTreeKey,
      viewport: initVp,
      roots: [],
      styles: [],
      texts: [],
      nodes: [],
    });
    results.push(init);
  }

  const next = computeNextSessionIds(lk2Session, poolTreeKey, source, templateIndex, options);
  const { payload, meta } = buildLk2SessionDeltaPayload(source, templateIndex, {
    ...options,
    poolTreeKey,
    session: lk2Session,
    nodeIdBase: options.nodeIdBase !== undefined ? options.nodeIdBase : next.nodeIdBase,
    styleIdBase: options.styleIdBase !== undefined ? options.styleIdBase : next.styleIdBase,
    textIdBase: options.textIdBase !== undefined ? options.textIdBase : next.textIdBase,
  });
  const sent = lk2Session.sendDelta(payload);
  return { ok: sent.status === 0, status: sent.status, result: sent, payload, meta, attempts: results };
}

function computeNextSessionIds(lk2Session, treeKey, source, templateIndex, options) {
  const slot = lk2Session._slots && lk2Session._slots.get(treeKey);
  const nodeIds = slot && slot.tree && slot.tree.nodes ? Array.from(slot.tree.nodes.keys()) : [];
  const maxNode = nodeIds.reduce((m, v) => Math.max(m, v), 0);
  const styleIds = slot && slot.tree && slot.tree.styles ? Array.from(slot.tree.styles.keys()) : [];
  const maxStyle = styleIds.reduce((m, v) => Math.max(m, v), 0);
  const textIds = slot && slot.tree && slot.tree.texts ? Array.from(slot.tree.texts.keys()) : [];
  const maxText = textIds.reduce((m, v) => Math.max(m, v), 0);
  const layout = resolveTemplateEntry(source, templateIndex).layout;
  const highWater = slot && Number.isInteger(slot.highWater) ? slot.highWater : 0;
  return {
    nodeIdBase: Math.max(highWater + 1, maxNode + 1, 1),
    styleIdBase: Math.max(maxStyle + 1, 1),
    textIdBase: Math.max(maxText + 1, 1),
    nodeCount: layout.nodeCount,
  };
}

export { DEFAULT_TEMPLATE_TREE_KEY_BYTE_LENGTH };

// Real-session integration check used by CLI report and tests (runs on caller-supplied Lk2Session + real wasm).
export function verifyLk2SessionPoolInstantiation(lk2Session, source, planIndexA, planIndexB, planIndexC, options = {}) {
  const poolTreeKey = options.poolTreeKey || lk2Session.poolKeys[0];
  try {
    lk2Session.selectTreeKey(poolTreeKey);
  } catch {
    lk2Session.acquireTreeKey(poolTreeKey);
  }

  // 1) Baseline tree with style_id=1 and text_id=1 via Lk2Session.sendFull.
  const vp = options.viewport || { width: 390, height: 844, dpr: 1 };
  const baseSent = lk2Session.sendFull({
    treeKey: poolTreeKey,
    viewport: vp,
    roots: [1],
    styles: [
      { id: 1, style: { display: 'block', width: '300px', height: '50px' } },
      { id: 2, style: { display: 'block', width: '80px', height: '30px' } },
    ],
    texts: [{ id: 1, bundle: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 } }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'span' },
    ],
  });
  const readRectOf = (soa, id) => {
    const slot = soa.idToSlot ? soa.idToSlot[id] - 1 : -1;
    if (slot < 0) return null;
    return Array.from(soa.boxRect.subarray(slot * 4, slot * 4 + 4));
  };
  const baselineNode1Before = readRectOf(lk2Session.soa, 1);
  const baselineNode2Before = readRectOf(lk2Session.soa, 2);

  // 2) Mount two different templates via normal Lk2Session.sendDelta API path (mountPrebakedTemplateOnLk2Session).
  const m1 = mountPrebakedTemplateOnLk2Session(lk2Session, source, planIndexA, { poolTreeKey });
  const m2 = mountPrebakedTemplateOnLk2Session(lk2Session, source, planIndexB, { poolTreeKey });
  const baselineNode1AfterTwo = readRectOf(lk2Session.soa, 1);
  const baselineNode2AfterTwo = readRectOf(lk2Session.soa, 2);

  // 3) Mount a third template under external parent node 2 (a baseline container node).
  const m3 = mountPrebakedTemplateOnLk2Session(lk2Session, source, planIndexC, { poolTreeKey, targetParentNodeId: 2 });
  const stateAfter = lk2Session._slots.get(poolTreeKey);
  const parentLinksCorrect = m3.meta.mappedNodeIds.every((id, idx) => {
    const n = stateAfter.tree.nodes.get(id);
    return idx === 0 ? n.parentId === 2 : true;
  });

  // 4) Follow-up normal Lk2Session.sendDelta on same tree (proves highWater & shadow state are synced).
  const nextNewId = (m3.meta.mappedNodeIds[m3.meta.mappedNodeIds.length - 1] || 10) + 1;
  const nextStyleId = Math.max(10000, m3.meta.styleIdBase + m3.meta.styleCount + 10);
  const follow = lk2Session.sendDelta({
    ops: [
      { op: 'UpsertStyle', styleId: nextStyleId, style: { display: 'block', width: '66px', height: '22px' } },
      { op: 'InsertNode', record: { id: nextNewId, parentId: 1, order: 99, styleId: nextStyleId, textRef: 1, tag: 'em' } },
    ],
  });

  const maxRectDiff = (a, b) => (a && b ? Math.max(...a.map((v, i) => Math.abs(v - b[i]))) : Infinity);
  const baselinePreserved = maxRectDiff(baselineNode1Before, baselineNode1AfterTwo) <= 0.01
    && maxRectDiff(baselineNode2Before, baselineNode2AfterTwo) <= 0.01
    && baselineNode1Before !== null && baselineNode2Before !== null;

  const pass = baseSent.status === 0
    && m1.status === 0
    && m2.status === 0
    && m3.status === 0
    && follow.status === 0
    && baselinePreserved
    && parentLinksCorrect
    && m1.meta.styleIdBase > 1
    && m2.meta.nodeIdBase > m1.meta.mappedNodeIds[m1.meta.mappedNodeIds.length - 1];

  return {
    poolTreeKey,
    baselineFullStatus: baseSent.status,
    mount1: { status: m1.status, ...m1.meta },
    mount2: { status: m2.status, ...m2.meta },
    mountUnderExternalParent: { status: m3.status, ...m3.meta, parentLinksCorrect },
    followUpSendDelta: { status: follow.status, newNodeId: nextNewId },
    finalHighWater: stateAfter.highWater,
    baselineNodeBoxesPreserved: baselinePreserved,
    baselineNode1Rect: baselineNode1Before,
    baselineNode2Rect: baselineNode2Before,
    pass,
  };
}
