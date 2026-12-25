import {
  ByteReader,
  asUint8Array,
  decodeUtf8,
  encodeUtf8,
  readVarint5,
} from '../../src/ir/bytes.mjs';
import {
  LK2_OPCODES,
  ROOT_SENTINEL,
  STYLE_FIELD_COUNT,
  STYLE_FIELD_KEYS,
  STYLE_SCHEMA_REV,
  STYLE_TYPED_MARKER,
  validateLk2Header,
} from '../../src/ir/lk2-patch.mjs';

const STYLE_FIELD_KEY_SET = new Set(STYLE_FIELD_KEYS);

function readUtf8Str(r) {
  const len = r.varint();
  const slice = r.raw(len);
  const text = decodeUtf8(slice);
  const roundTrip = encodeUtf8(text);
  if (roundTrip.byteLength !== slice.byteLength) throw new Error('invalid UTF-8 string in template payload');
  for (let i = 0; i < slice.byteLength; i += 1) {
    if (roundTrip[i] !== slice[i]) throw new Error('invalid UTF-8 string in template payload');
  }
  return text;
}

function skipTagged(r) {
  const tag = r.u8();
  if (tag === 0) return null;
  if (tag === 1) return readUtf8Str(r);
  if (tag === 2) {
    const value = r.f64();
    if (!Number.isFinite(value)) throw new Error(`invalid non-finite numeric style value ${value}`);
    return value;
  }
  if (tag === 3) {
    const b = r.u8();
    if (b !== 0 && b !== 1) throw new Error(`invalid bool tag byte ${b}`);
    return b === 1;
  }
  throw new Error(`unknown TaggedValue tag ${tag}`);
}

function skipFirstLineText(r) {
  if (!r.u8()) return null;
  const out = {
    width: r.f32(), ascent: r.f32(), descent: r.f32(),
    normalLineHeight: r.u8() ? r.f32() : null,
    trimWidth: r.u8() ? r.f32() : null,
    strutAscent: r.f32(),
    naturalLineHeight: r.u8() ? r.f32() : null,
    lineAscent: r.f32(),
    lineBoxHeight: r.f32(),
    advances: null,
  };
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
  if (rev !== STYLE_SCHEMA_REV) throw new Error(`unsupported typed style schema_rev ${rev} (expected ${STYLE_SCHEMA_REV})`);
  const fontMetricsId = r.u32();
  const out = {};
  const knownCount = r.varint();
  if (knownCount > STYLE_FIELD_COUNT) throw new Error(`typed style field_count ${knownCount} exceeds ${STYLE_FIELD_COUNT}`);
  let lastIdx = -1;
  for (let i = 0; i < knownCount; i += 1) {
    const idx = r.varint();
    if (idx >= STYLE_FIELD_COUNT) throw new Error(`typed style field index ${idx} out of range [0, ${STYLE_FIELD_COUNT})`);
    if (idx <= lastIdx) throw new Error(`typed style field index ${idx} not strictly ascending after ${lastIdx}`);
    lastIdx = idx;
    out[STYLE_FIELD_KEYS[idx]] = skipTagged(r);
  }
  const extraCount = r.varint();
  const seenExtra = new Set();
  for (let i = 0; i < extraCount; i += 1) {
    const k = readUtf8Str(r);
    if (STYLE_FIELD_KEY_SET.has(k)) throw new Error(`typed style extra key '${k}' is a known typed field`);
    if (seenExtra.has(k)) throw new Error(`typed style duplicate extra key '${k}'`);
    seenExtra.add(k);
    out[k] = skipTagged(r);
  }
  const isEmpty = knownCount === 0 && extraCount === 0;
  if (!isEmpty && fontMetricsId === 0) throw new Error('typed style non-empty record has font_metrics_id 0');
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

function isFixedVarint5At(bytes, byteOffset) {
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset + 5 > bytes.byteLength) return false;
  return (bytes[byteOffset] & 0x80) !== 0
    && (bytes[byteOffset + 1] & 0x80) !== 0
    && (bytes[byteOffset + 2] & 0x80) !== 0
    && (bytes[byteOffset + 3] & 0x80) !== 0
    && bytes[byteOffset + 4] <= 0x0f;
}

function readFixedVarint5Slot(bytes, byteOffset, label) {
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset + 5 > bytes.byteLength) {
    throw new RangeError(`${label}: varint5 slot at byte offset ${byteOffset} out of bounds for frame byteLength ${bytes.byteLength}`);
  }
  if (!isFixedVarint5At(bytes, byteOffset)) {
    throw new Error(`${label}: expected a 5-byte fixed varint5 slot at byte offset ${byteOffset}`);
  }
  return readVarint5(bytes, byteOffset);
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
      const localStyleId = readFixedVarint5Slot(frameBytes, byteOffset, 'parseSelfContainedDeltaTemplateLayout: UpsertStyle style_id');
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
      const localTextId = readFixedVarint5Slot(frameBytes, byteOffset, 'parseSelfContainedDeltaTemplateLayout: UpsertText text_id');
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
      const nodeId = readFixedVarint5Slot(frameBytes, nodeIdOffset, 'parseSelfContainedDeltaTemplateLayout: InsertNode node_id');
      r.offset = nodeIdOffset + 5;
      const parentSlotOffset = r.offset;
      const parentRaw = readFixedVarint5Slot(frameBytes, parentSlotOffset, 'parseSelfContainedDeltaTemplateLayout: InsertNode parent_id');
      r.offset = parentSlotOffset + 5;
      const orderByteOffset = r.offset;
      const order = r.varint();
      const styleIdBodyOffset = r.offset;
      const localStyleRef = readFixedVarint5Slot(frameBytes, styleIdBodyOffset, 'parseSelfContainedDeltaTemplateLayout: InsertNode style_id ref');
      r.offset = styleIdBodyOffset + 5;
      const textRefBodyOffset = r.offset;
      const localTextRef = readFixedVarint5Slot(frameBytes, textRefBodyOffset, 'parseSelfContainedDeltaTemplateLayout: InsertNode text_ref ref');
      r.offset = textRefBodyOffset + 5;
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
      styleOrdinal: d.styleOrdinal, localStyleId: d.localStyleId, byteOffset: d.byteOffset, varintSlotBytes: 5, style: d.style,
    })),
    textDefinitions: textDefinitions.map((d) => ({
      textOrdinal: d.textOrdinal, localTextId: d.localTextId, byteOffset: d.byteOffset, varintSlotBytes: 5, bundle: d.bundle,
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

export function assertFrameSlotsMatchLayout(slots, layout) {
  if (!Array.isArray(slots)) throw new TypeError('SEC_LK2_VARINT5_SLOTS slots must be an array');
  if (slots.length !== layout.slots.length) {
    throw new Error(`SEC_LK2_VARINT5_SLOTS slot count ${slots.length} does not match parsed InsertNode count ${layout.slots.length} (slotCount must equal node count)`);
  }
  const byLocalIndex = slots.slice().sort((a, b) => a.localIndex - b.localIndex);
  for (let i = 0; i < layout.slots.length; i += 1) {
    const fromDir = byLocalIndex[i];
    if (!fromDir || typeof fromDir !== 'object') throw new TypeError(`SEC_LK2_VARINT5_SLOTS slot row ${i} must be an object`);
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
  }
}
