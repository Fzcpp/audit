import {
  ByteReader,
  asUint8Array,
  decodeUtf8,
  encodeUtf8,
  readVarint5,
  writeVarint5At,
} from '../../src/ir/bytes.mjs';
import {
  LK2_OPCODES,
  ROOT_SENTINEL,
  patchNodeIds,
  STYLE_FIELD_KEYS,
  STYLE_TYPED_MARKER,
  validateLk2Header,
} from '../../src/ir/lk2-patch.mjs';
import { decodeLk2Sections } from './lk2-sections.mjs';
import { DEFAULT_TEMPLATE_TREE_KEY_BYTE_LENGTH } from './lk2-template-plan.mjs';

function readUtf8Str(r) {
  return decodeUtf8(r.raw(r.varint()));
}

function skipTagged(r) {
  const tag = r.u8();
  if (tag === 0) return null;
  if (tag === 1) return readUtf8Str(r);
  if (tag === 2) return r.f64();
  if (tag === 3) {
    const b = r.u8();
    if (b !== 0 && b !== 1) throw new Error(`invalid bool tag byte ${b}`);
    return b === 1;
  }
  throw new Error(`unknown TaggedValue tag ${tag}`);
}

function skipFontMetrics(r) {
  if (!r.u8()) return null;
  const out = { ascent: r.f32(), descent: r.f32(), strutAscent: r.f32(), normalLineHeight: r.u8() ? r.f32() : null, lineAscent: r.f32(), lineBoxHeight: r.f32() };
  out.primaryNormalLineHeight = null;
  out.primaryLineAscent = null;
  return out;
}

function skipFirstLineText(r) {
  if (!r.u8()) return null;
  const out = {
    width: r.f32(), ascent: r.f32(), descent: r.f32(),
    normalLineHeight: r.u8() ? r.f32() : null,
    trimWidth: r.u8() ? r.f32() : null,
    strutAscent: r.f32(), lineAscent: r.f32(), lineBoxHeight: r.f32(), naturalLineHeight: null, advances: null,
  };
  out.naturalLineHeight = r.u8() ? r.f32() : null;
  if (r.u8()) {
    const n = r.varint();
    const arr = [];
    for (let i = 0; i < n; i += 1) arr.push(r.f32());
    out.advances = arr;
  }
  return out;
}

function skipOptF32Array(r) {
  if (!r.u8()) return null;
  const n = r.varint();
  const arr = [];
  for (let i = 0; i < n; i += 1) arr.push(r.f32());
  return arr;
}

function readStyleRecord(r) {
  const marker = r.u8();
  if (marker !== STYLE_TYPED_MARKER) throw new Error(`bad typed style marker 0x${marker.toString(16)}`);
  const rev = r.u8();
  r.u32();
  const out = {};
  const knownCount = r.varint();
  for (let i = 0; i < knownCount; i += 1) {
    const idx = r.varint();
    out[STYLE_FIELD_KEYS[idx]] = skipTagged(r);
  }
  const extraCount = r.varint();
  for (let i = 0; i < extraCount; i += 1) {
    const k = readUtf8Str(r);
    out[k] = skipTagged(r);
  }
  void rev;
  return out;
}

function readTextBundle(r) {
  const text = readUtf8Str(r);
  let inline = null;
  if (r.u8()) {
    const n = r.varint();
    inline = [];
    for (let i = 0; i < n; i += 1) {
      const kind = r.u8();
      if (kind === 1) {
        inline.push({ kind: 'element', nodeId: r.varint() });
      } else if (kind === 0) {
        inline.push({
          kind: 'text',
          width: r.f32(), ascent: r.f32(), descent: r.f32(),
          normalLineHeight: r.u8() ? r.f32() : null,
          trimWidth: r.u8() ? r.f32() : null,
          strutAscent: r.f32(),
          text: r.u8() ? readUtf8Str(r) : null,
          textOffset: r.u8() ? r.varint() : null,
          advances: skipOptF32Array(r),
          lineAscent: r.f32(), lineBoxHeight: r.f32(),
          advanceOnly: r.u8() === 1,
          naturalLineHeight: r.u8() ? r.f32() : null,
          firstLine: skipFirstLineText(r),
        });
      } else {
        throw new Error(`bad inline kind ${kind}`);
      }
    }
  }
  let textMetrics = null;
  if (r.u8()) {
    textMetrics = {
      width: r.f32(), ascent: r.f32(), descent: r.f32(),
      normalLineHeight: r.u8() ? r.f32() : null,
      xHeight: r.f32(), strutAscent: r.f32(), lineAscent: r.f32(), lineBoxHeight: r.f32(),
    };
  }
  let fontMetrics = null;
  if (r.u8()) {
    fontMetrics = {
      ascent: r.f32(), descent: r.f32(), strutAscent: r.f32(),
      normalLineHeight: r.u8() ? r.f32() : null,
      lineAscent: r.f32(), lineBoxHeight: r.f32(),
      primaryNormalLineHeight: r.u8() ? r.f32() : null,
      primaryLineAscent: r.u8() ? r.f32() : null,
    };
  }
  const metricsRev = r.u32();
  return { text, inline, textMetrics, fontMetrics, metricsRev };
}

// Parse offsets of tree_key, style_id/text_id slots and node_id/parent_id 5-byte slots directly from a prebaked Delta frame.
export function parseSelfContainedDeltaTemplateLayout(frameBytesInput) {
  const frameBytes = asUint8Array(frameBytesInput);
  const header = validateLk2Header(frameBytes);
  const treeKeyByteLength = encodeUtf8(header.treeKey).byteLength;
  const hr = new ByteReader(frameBytes);
  hr.seek(24);
  hr.varint();
  const treeKeyByteOffsetExact = hr.offset;
  const r = new ByteReader(frameBytes);
  r.seek(header.bodyOffset);

  const opCount = r.varint();
  const styleDefinitions = [];
  const textDefinitions = [];
  const nodeStyleRefSlots = [];
  const nodeTextRefSlots = [];
  const rootParentSlotOffsets = [];
  const nodeSlots = [];
  const stylesByLocalId = new Map();
  const textsByLocalId = new Map();
  const records = [];

  for (let opIndex = 0; opIndex < opCount; opIndex += 1) {
    const op = r.u8();
    if (op === LK2_OPCODES.UPSERT_STYLE) {
      const byteOffset = r.offset;
      const localStyleId = readVarint5(frameBytes, byteOffset);
      r.offset = byteOffset + 5;
      if (stylesByLocalId.has(localStyleId)) {
        throw new Error(`parseSelfContainedDeltaTemplateLayout: duplicate UpsertStyle definition slot for style_id ${localStyleId} at byte offset ${byteOffset}`);
      }
      const style = readStyleRecord(r);
      stylesByLocalId.set(localStyleId, style);
      styleDefinitions.push({
        styleOrdinal: styleDefinitions.length,
        localStyleId,
        byteOffset,
        varintSlotBytes: 5,
        style,
      });
    } else if (op === LK2_OPCODES.UPSERT_TEXT) {
      const byteOffset = r.offset;
      const localTextId = readVarint5(frameBytes, byteOffset);
      r.offset = byteOffset + 5;
      if (textsByLocalId.has(localTextId)) {
        throw new Error(`parseSelfContainedDeltaTemplateLayout: duplicate UpsertText definition slot for text_id ${localTextId} at byte offset ${byteOffset}`);
      }
      const bundle = readTextBundle(r);
      textsByLocalId.set(localTextId, bundle);
      textDefinitions.push({
        textOrdinal: textDefinitions.length,
        localTextId,
        byteOffset,
        varintSlotBytes: 5,
        bundle,
      });
    } else if (op === LK2_OPCODES.INSERT_NODE) {
      const nodeIdOffset = r.offset;
      const nodeId = readVarint5(frameBytes, nodeIdOffset);
      r.offset = nodeIdOffset + 5;
      const parentSlotOffset = r.offset;
      const parentRaw = readVarint5(frameBytes, parentSlotOffset);
      r.offset = parentSlotOffset + 5;
      const orderByteOffset = r.offset;
      const order = r.varint();
      const styleIdBodyOffset = r.offset;
      const localStyleRef = r.varint();
      const textRefBodyOffset = r.offset;
      const localTextRef = r.varint();
      const tag = readUtf8Str(r);
      const colSpan = r.varint();
      const rowSpan = r.varint();
      const flags = r.u8();
      let intrinsic = null;
      if (flags & 0x01) intrinsic = [r.f32(), r.f32()];
      if (flags & 0x02) throw new Error('self-contained Delta template must not contain first_line node payload');

      const isPlaceholderRoot = parentRaw === ROOT_SENTINEL;
      const localIndex = nodeSlots.length;
      const slot = {
        localIndex,
        nodeIdOffset,
        parentIdOffset: parentSlotOffset,
        sourceParentIdOffset: parentSlotOffset,
        localParentIndex: null,
        isRoot: isPlaceholderRoot,
        placeholderIsRoot: isPlaceholderRoot,
      };
      if (isPlaceholderRoot) {
        rootParentSlotOffsets.push(parentSlotOffset);
      } else {
        slot._parentIdPlaceholder = parentRaw;
      }
      nodeSlots.push(slot);
      nodeStyleRefSlots.push({ localIndex, localStyleId: localStyleRef, byteOffset: styleIdBodyOffset, varintSlotBytes: 5 });
      nodeTextRefSlots.push({ localIndex, localTextId: localTextRef, byteOffset: textRefBodyOffset, varintSlotBytes: 5 });
      records.push({ localIndex, order, orderByteOffset, styleId: localStyleRef, textRef: localTextRef, tag, colSpan, rowSpan, intrinsic, isRoot: isPlaceholderRoot, nodeIdPlaceholder: nodeId, parentRaw, flags });
    } else {
      throw new Error(`parseSelfContainedDeltaTemplateLayout: unsupported opcode 0x${Number(op).toString(16)} at ${r.offset - 1}`);
    }
  }
  if (r.remaining() !== 0) {
    throw new Error(`parseSelfContainedDeltaTemplateLayout: trailing ${r.remaining()} byte(s) after Delta ops`);
  }

  const indexByPlaceholderId = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const placeholderId = records[i].nodeIdPlaceholder;
    if (indexByPlaceholderId.has(placeholderId)) {
      throw new Error(`parseSelfContainedDeltaTemplateLayout: duplicate InsertNode id ${placeholderId} at node ${i} (first defined at node ${indexByPlaceholderId.get(placeholderId)})`);
    }
    indexByPlaceholderId.set(placeholderId, i);
  }
  for (let i = 0; i < nodeSlots.length; i += 1) {
    const s = nodeSlots[i];
    if (!s.placeholderIsRoot) {
      const placeholder = s._parentIdPlaceholder;
      const pIdx = indexByPlaceholderId.get(placeholder);
      if (pIdx === undefined) {
        // An instantiated frame's root parent slot holds the external host id
        // instead of ROOT_SENTINEL, so that placeholder never resolves locally.
        // Record it explicitly: the slot is a rootParentSlotOffset and the slot
        // is marked isRoot so re-instantiation rewrites it deterministically.
        records[i].externalParentId = placeholder;
        s.externalParentId = placeholder;
        s.localParentIndex = null;
        s.isRoot = true;
        s.placeholderIsRoot = true;
        rootParentSlotOffsets.push(s.parentIdOffset);
      } else if (pIdx >= i) {
        throw new Error(`parseSelfContainedDeltaTemplateLayout: node ${i} parent placeholder ${placeholder} resolves to node ${pIdx} which does not precede it (localParentIndex must be < ${i})`);
      } else {
        s.localParentIndex = pIdx;
      }
    }
    delete s._parentIdPlaceholder;
  }

  // Map local styleId/textRef ordinals (0..N-1 in definition order).
  const styleOrdByLocalId = new Map(styleDefinitions.map((d, idx) => { d.styleOrdinal = idx; return [d.localStyleId, idx]; }));
  const textOrdByLocalId = new Map(textDefinitions.map((d, idx) => { d.textOrdinal = idx; return [d.localTextId, idx]; }));
  for (const ref of nodeStyleRefSlots) ref.styleOrdinal = styleOrdByLocalId.get(ref.localStyleId) ?? -1;
  for (const ref of nodeTextRefSlots) ref.textOrdinal = textOrdByLocalId.get(ref.localTextId) ?? -1;

  const nodes = records.map((rec, i) => {
    const parentIdx = nodeSlots[i].localParentIndex;
    const styleOrd = nodeStyleRefSlots[i].styleOrdinal;
    const textOrd = nodeTextRefSlots[i].textOrdinal;
    if (styleOrd < 0 || textOrd < 0) throw new Error(`node ${i} references unknown local style/text slot`);
    return {
      localIndex: i,
      parentLocalIndex: parentIdx === undefined ? null : parentIdx,
      order: rec.order,
      tag: rec.tag,
      colSpan: rec.colSpan,
      rowSpan: rec.rowSpan,
      ...(rec.intrinsic ? { intrinsic: rec.intrinsic } : {}),
      style: stylesByLocalId.get(styleDefinitions[styleOrd].localStyleId),
      textBundle: textsByLocalId.get(textDefinitions[textOrd].localTextId),
    };
  });

  return {
    treeKeyMeta: {
      lengthPrefixOffset: 24,
      byteOffset: treeKeyByteOffsetExact,
      byteLength: treeKeyByteLength,
      value: header.treeKey,
    },
    headerByteLength: header.bodyOffset,
    styleDefinitions: styleDefinitions.map((d) => ({
      styleOrdinal: d.styleOrdinal, localStyleId: d.localStyleId, byteOffset: d.byteOffset, varintSlotBytes: 5,
    })),
    textDefinitions: textDefinitions.map((d) => ({
      textOrdinal: d.textOrdinal, localTextId: d.localTextId, byteOffset: d.byteOffset, varintSlotBytes: 5,
    })),
    nodeStyleRefSlots: nodeStyleRefSlots.map((d) => ({
      localIndex: d.localIndex, styleOrdinal: d.styleOrdinal, byteOffset: d.byteOffset, varintSlotBytes: 5,
    })),
    nodeTextRefSlots: nodeTextRefSlots.map((d) => ({
      localIndex: d.localIndex, textOrdinal: d.textOrdinal, byteOffset: d.byteOffset, varintSlotBytes: 5,
    })),
    rootParentSlotOffsets: rootParentSlotOffsets.slice(),
    nodeOrderOffsets: records.map((r) => r.orderByteOffset),
    slots: nodeSlots,
    nodes,
    styleCount: styleDefinitions.length,
    textCount: textDefinitions.length,
    nodeCount: nodeSlots.length,
    viewport: header.viewport,
    treeKey: header.treeKey,
    frameId: header.frameId,
    flags: header.flags,
  };
}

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

  if (!Number.isInteger(styleIdBase) || styleIdBase < 1) throw new RangeError('styleIdBase must be integer >= 1');
  if (!Number.isInteger(textIdBase) || textIdBase < 1) throw new RangeError('textIdBase must be integer >= 1');
  assertRebaseRanges(layout, { styleIdBase, textIdBase, nodeIdBase });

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
  const hasExternalParent = targetParentNodeId !== null && targetParentNodeId !== undefined && targetParentNodeId !== -1 && targetParentNodeId !== ROOT_SENTINEL;
  if (hasExternalParent && (!Number.isInteger(targetParentNodeId) || targetParentNodeId < 1 || targetParentNodeId >= ROOT_SENTINEL)) {
    throw new RangeError(`targetParentNodeId must be a positive NodeId or -1/null for top-level roots, got ${String(targetParentNodeId)}`);
  }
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

  // 6) Root sibling order normalization (rootOrderStart + rootIdx; order is a 1-byte varint for small sibling indices).
  let rootIdx = 0;
  for (let i = 0; i < layout.slots.length; i += 1) {
    if (layout.slots[i].placeholderIsRoot && layout.nodeOrderOffsets && Number.isInteger(layout.nodeOrderOffsets[i])) {
      const nextOrder = (options.rootOrderStart !== undefined ? options.rootOrderStart : 0) + rootIdx;
      const ordOff = layout.nodeOrderOffsets[i];
      if (nextOrder < 0x80 && bytes[ordOff] < 0x80) bytes[ordOff] = nextOrder;
      rootIdx += 1;
    }
  }

  validateLk2Header(bytes);
  patchHeaderFrameId(bytes, frameId);
  if (options.viewport) patchViewportF32(bytes, options.viewport);
  return bytes;
}

function patchHeaderFrameId(bytes, frameId) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  dv.setUint32(8, frameId, true);
}

function patchViewportF32(bytes, viewport) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  dv.setFloat32(12, viewport.width, true);
  dv.setFloat32(16, viewport.height, true);
  dv.setFloat32(20, viewport.dpr, true);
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
    const byLocalIndex = slotsFromDir.slice().sort((a, b) => a.localIndex - b.localIndex);
    for (let i = 0; i < layout.slots.length; i += 1) {
      const fromDir = byLocalIndex[i];
      const parsed = layout.slots[i];
      const dirRowLabel = fromDir.globalSlotIndex !== undefined ? `SEC_LK2_VARINT5_SLOTS row ${fromDir.globalSlotIndex}` : `SEC_LK2_VARINT5_SLOTS localIndex ${i}`;
      if (fromDir.localIndex !== parsed.localIndex) {
        throw new Error(`${dirRowLabel} localIndex ${fromDir.localIndex} disagrees with parsed frame localIndex ${parsed.localIndex} (nodeIdOffset ${parsed.nodeIdOffset})`);
      }
      if (fromDir.nodeIdOffset !== parsed.nodeIdOffset) {
        throw new Error(`SEC_LK2_VARINT5_SLOTS nodeIdOffset ${fromDir.nodeIdOffset} disagrees with parsed frame offset ${parsed.nodeIdOffset}`);
      }
      const dirParentIndex = fromDir.localParentIndex === -1 || fromDir.localParentIndex === null || fromDir.localParentIndex === undefined ? null : fromDir.localParentIndex;
      const parsedParentIndex = parsed.localParentIndex === undefined ? null : parsed.localParentIndex;
      if (dirParentIndex !== parsedParentIndex) {
        throw new Error(`${dirRowLabel} localParentIndex ${fromDir.localParentIndex} disagrees with parsed frame parent index ${parsedParentIndex} at nodeIdOffset ${parsed.nodeIdOffset} (SEC_LK2_VARINT5_SLOTS vs frame bytes)`);
      }
      if (dirParentIndex === null) {
        const dirParentOffset = fromDir.parentIdOffset === undefined ? null : fromDir.parentIdOffset;
        if (dirParentOffset !== null && dirParentOffset !== -1 && dirParentOffset !== parsed.parentIdOffset) {
          throw new Error(`${dirRowLabel} root parentIdOffset ${dirParentOffset} disagrees with parsed frame offset ${parsed.parentIdOffset} (nodeIdOffset ${parsed.nodeIdOffset})`);
        }
      } else if (fromDir.parentIdOffset !== parsed.parentIdOffset) {
        throw new Error(`${dirRowLabel} parentIdOffset ${fromDir.parentIdOffset} disagrees with parsed frame offset ${parsed.parentIdOffset} (nodeIdOffset ${parsed.nodeIdOffset})`);
      }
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

  const styles = layout.styleDefinitions.map((d, ord) => ({
    id: styleIdBase + ord,
    style: layout.nodes.find((n) => layout.nodeStyleRefSlots[n.localIndex].styleOrdinal === ord).style,
  }));
  const texts = layout.textDefinitions.map((d, ord) => ({
    id: textIdBase + ord,
    bundle: layout.nodes.find((n) => layout.nodeTextRefSlots[n.localIndex].textOrdinal === ord).textBundle,
  }));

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
