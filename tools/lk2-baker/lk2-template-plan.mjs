import { ByteReader, ByteWriter, asUint8Array, decodeUtf8, encodeUtf8, readVarint5, writeVarint5At } from '../../src/ir/bytes.mjs';
import {
  LK2_KIND_DELTA,
  LK2_MAGIC_BYTES,
  LK2_OPCODES,
  LK2_VERSION,
  ROOT_SENTINEL,
  STYLE_FIELD_KEYS,
  STYLE_SCHEMA_REV,
  STYLE_TYPED_MARKER,
} from '../../src/ir/lk2-patch.mjs';
import {
  LK2_DEFAULT_FLAGS,
  encodeStyleRecord,
  encodeTextBundle,
  normalizeStyle,
  normalizeTextBundle,
  normalizeViewport,
  styleContentKey,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';
import { VARINT_SLOT_BYTES } from './lk2-sections.mjs';

export const EMPTY_TEXT_BUNDLE = Object.freeze({
  text: '',
  inline: null,
  textMetrics: null,
  fontMetrics: null,
  metricsRev: 0,
});

function assertU32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${String(value)}`);
  }
  return value;
}

export const DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER = 'ir:l2:_';
export const DEFAULT_TEMPLATE_TREE_KEY_BYTE_LENGTH = 7;

export function buildSelfContainedDeltaTemplate(options = {}) {
  const viewport = normalizeViewport(options.viewport);
  const rawTreeKey = options.treeKey !== undefined ? options.treeKey : DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER;
  if (rawTreeKey !== undefined && rawTreeKey !== null && typeof rawTreeKey !== 'string') {
    throw new TypeError(`treeKey must be a string, got ${typeof rawTreeKey}`);
  }
  if (rawTreeKey === '') {
    throw new RangeError('treeKey must be a non-empty string');
  }
  const treeKey = typeof rawTreeKey === 'string' && rawTreeKey.length > 0 ? rawTreeKey : DEFAULT_TEMPLATE_TREE_KEY_PLACEHOLDER;
  const treeKeyBytes = encodeUtf8(treeKey);
  if (decodeUtf8(treeKeyBytes) !== treeKey) {
    throw new RangeError('treeKey is not well-formed UTF-8 text (lone surrogate or unpaired code unit); refusing to bake it into the fixed-length header slot');
  }
  const expectedTreeKeyByteLength = options.treeKeyByteLength !== undefined ? options.treeKeyByteLength : treeKeyBytes.byteLength;
  if (treeKeyBytes.byteLength !== expectedTreeKeyByteLength) {
    throw new RangeError(`treeKey UTF-8 byte length ${treeKeyBytes.byteLength} != expected fixed slot length ${expectedTreeKeyByteLength}`);
  }
  const frameId = options.frameId === undefined ? 1 : assertU32(options.frameId, 'frameId');
  const flags = options.flags === undefined ? LK2_DEFAULT_FLAGS : options.flags;
  const styleIdBase = options.styleIdBase === undefined ? 1 : assertU32(options.styleIdBase, 'styleIdBase');
  if (styleIdBase < 1) throw new RangeError('styleIdBase must be >= 1');
  const textIdBase = options.textIdBase === undefined ? 1 : assertU32(options.textIdBase, 'textIdBase');
  if (textIdBase < 1) throw new RangeError('textIdBase must be >= 1');
  const nodes = options.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) throw new TypeError('buildSelfContainedDeltaTemplate: nodes must be a non-empty array');

  const normalizedNodes = nodes.map((n, i) => {
    if (!n || typeof n !== 'object') throw new TypeError(`nodes[${i}] must be an object`);
    const parentLocalRaw = n.parentLocalIndex !== undefined ? n.parentLocalIndex : null;
    const parentLocalIndex = parentLocalRaw === null || parentLocalRaw === -1 ? null : parentLocalRaw;
    if (parentLocalIndex !== null) {
      if (!Number.isInteger(parentLocalIndex) || parentLocalIndex < 0 || parentLocalIndex >= i) {
        throw new RangeError(`nodes[${i}].parentLocalIndex must be null or integer in [0, ${i - 1}], got ${String(parentLocalIndex)}`);
      }
    }
    const tag = String(n.tag || 'div');
    const styleInput = n.style !== undefined ? n.style : (n.styles ? n.styles[n.styleIndex] : {});
    const style = normalizeStyle(styleInput || {});
    const textInput = n.textBundle !== undefined ? n.textBundle : EMPTY_TEXT_BUNDLE;
    const textBundle = normalizeTextBundle(textInput || EMPTY_TEXT_BUNDLE);
    const order = n.order !== undefined ? assertU32(n.order, `nodes[${i}].order`) : 0;
    const colSpan = n.colSpan === undefined ? 1 : assertU32(n.colSpan, `nodes[${i}].colSpan`);
    const rowSpan = n.rowSpan === undefined ? 1 : assertU32(n.rowSpan, `nodes[${i}].rowSpan`);
    return { index: i, parentLocalIndex, tag, style, textBundle, order, colSpan, rowSpan, intrinsic: n.intrinsic || null };
  });

  const localStyleOrdByKey = new Map();
  const uniqueStyles = [];
  const localTextOrdByKey = new Map();
  const uniqueTexts = [];

  for (const n of normalizedNodes) {
    const sk = styleContentKey(n.style);
    if (!localStyleOrdByKey.has(sk)) {
      localStyleOrdByKey.set(sk, uniqueStyles.length);
      uniqueStyles.push(n.style);
    }
    n.styleOrdinal = localStyleOrdByKey.get(sk);

    const tkKey = textBundleContentKey(n.textBundle);
    if (!localTextOrdByKey.has(tkKey)) {
      localTextOrdByKey.set(tkKey, uniqueTexts.length);
      uniqueTexts.push(n.textBundle);
    }
    n.textOrdinal = localTextOrdByKey.get(tkKey);
  }

  let rootOrder = 0;
  for (const n of normalizedNodes) {
    if (n.parentLocalIndex === null) n.rootOrder = rootOrder++;
  }

  const headerWriter = new ByteWriter(64 + treeKeyBytes.byteLength);
  for (const b of LK2_MAGIC_BYTES) headerWriter.u8(b);
  headerWriter.u16(LK2_VERSION);
  headerWriter.u8(LK2_KIND_DELTA);
  headerWriter.u8(flags);
  headerWriter.u32(frameId);
  headerWriter.f32(viewport.width);
  headerWriter.f32(viewport.height);
  headerWriter.f32(viewport.dpr);
  headerWriter.utf8(treeKey);
  const headerBytes = headerWriter.finish().slice();

  const body = new ByteWriter(1024 + normalizedNodes.length * 48 + uniqueStyles.length * 256);
  body.varint(uniqueStyles.length + uniqueTexts.length + normalizedNodes.length);

  const styleDefinitions = [];
  const textDefinitions = [];
  for (let i = 0; i < uniqueStyles.length; i += 1) {
    body.u8(LK2_OPCODES.UPSERT_STYLE);
    const byteOffsetInBody = body.length;
    body.varint5(styleIdBase + i);
    styleDefinitions.push({ styleOrdinal: i, localStyleId: styleIdBase + i, byteOffsetInBody, varintSlotBytes: 5 });
    body.raw(encodeStyleRecord(uniqueStyles[i]));
  }
  for (let i = 0; i < uniqueTexts.length; i += 1) {
    body.u8(LK2_OPCODES.UPSERT_TEXT);
    const byteOffsetInBody = body.length;
    body.varint5(textIdBase + i);
    textDefinitions.push({ textOrdinal: i, localTextId: textIdBase + i, byteOffsetInBody, varintSlotBytes: 5 });
    body.raw(encodeTextBundle(uniqueTexts[i]));
  }

  const slots = [];
  const nodeStyleRefSlots = [];
  const nodeTextRefSlots = [];
  const rootParentSlotOffsets = [];
  for (const n of normalizedNodes) {
    body.u8(LK2_OPCODES.INSERT_NODE);
    const nodeIdOffset = body.length;
    body.varint5(n.index + 1);

    const parentSlotOffset = body.length;
    if (n.parentLocalIndex === null) {
      body.varint5(ROOT_SENTINEL);
      rootParentSlotOffsets.push(parentSlotOffset);
    } else {
      body.varint5(n.parentLocalIndex + 1);
    }

    body.varint(n.parentLocalIndex === null ? n.rootOrder : n.order);
    const styleIdBodyOffset = body.length;
    body.varint5(styleIdBase + n.styleOrdinal);
    const textRefBodyOffset = body.length;
    body.varint5(textIdBase + n.textOrdinal);
    body.utf8(n.tag);
    body.varint(n.colSpan);
    body.varint(n.rowSpan);

    if (n.intrinsic) {
      body.u8(0x01);
      body.f32(n.intrinsic[0]);
      body.f32(n.intrinsic[1]);
    } else {
      body.u8(0);
    }

    nodeStyleRefSlots.push({ localIndex: n.index, styleOrdinal: n.styleOrdinal, byteOffsetInBody: styleIdBodyOffset, varintSlotBytes: 5 });
    nodeTextRefSlots.push({ localIndex: n.index, textOrdinal: n.textOrdinal, byteOffsetInBody: textRefBodyOffset, varintSlotBytes: 5 });

    slots.push({
      localIndex: n.index,
      nodeIdOffset,
      parentSlotOffset,
      parentIdOffset: n.parentLocalIndex === null ? null : parentSlotOffset,
      localParentIndex: n.parentLocalIndex,
      isRoot: n.parentLocalIndex === null,
      styleId: styleIdBase + n.styleOrdinal,
      textRef: textIdBase + n.textOrdinal,
    });
  }

  const bodyBytes = body.finish().slice();
  const frameBytes = new Uint8Array(headerBytes.byteLength + bodyBytes.byteLength);
  frameBytes.set(headerBytes, 0);
  frameBytes.set(bodyBytes, headerBytes.byteLength);
  const headerByteLength = headerBytes.byteLength;

  const absSlots = slots.map((s) => ({
    ...s,
    nodeIdOffset: s.nodeIdOffset + headerByteLength,
    parentIdOffset: s.parentIdOffset === null ? null : s.parentIdOffset + headerByteLength,
    parentSlotOffset: s.parentSlotOffset + headerByteLength,
  }));

  for (const s of absSlots) {
    const off = s.parentSlotOffset;
    writeVarint5At(frameBytes, off, s.localParentIndex === null ? ROOT_SENTINEL : s.localParentIndex + 1);
    writeVarint5At(frameBytes, s.nodeIdOffset, s.localIndex + 1);
  }

  const absOffset = (o) => o + headerByteLength;
  const absByteSlots = (list) => list.map((d) => ({ ...d, byteOffset: absOffset(d.byteOffsetInBody) }));

  return {
    bytes: frameBytes,
    slots: absSlots,
    headerByteLength,
    treeKeyMeta: {
      lengthPrefixOffset: 24,
      byteOffset: 24 + varintByteLengthOf(treeKeyBytes.byteLength),
      byteLength: treeKeyBytes.byteLength,
      value: treeKey,
    },
    styleDefinitions: absByteSlots(styleDefinitions),
    textDefinitions: absByteSlots(textDefinitions),
    nodeStyleRefSlots: absByteSlots(nodeStyleRefSlots),
    nodeTextRefSlots: absByteSlots(nodeTextRefSlots),
    rootParentSlotOffsets: rootParentSlotOffsets.map(absOffset),
    styleOrdinals: normalizedNodes.map((n) => n.styleOrdinal),
    textOrdinals: normalizedNodes.map((n) => n.textOrdinal),
    frameId,
    flags,
    viewport,
    treeKey,
    styleCount: uniqueStyles.length,
    textCount: uniqueTexts.length,
    nodeCount: normalizedNodes.length,
    styleIds: normalizedNodes.map((n) => styleIdBase + n.styleOrdinal),
    textRefs: normalizedNodes.map((n) => textIdBase + n.textOrdinal),
  };
}

function varintByteLengthOf(value) {
  let v = value >>> 0;
  let len = 1;
  while (v >= 0x80) { v = v >>> 7; len += 1; }
  return len;
}

export function buildFullPayloadForSkeleton(options = {}) {
  const viewport = normalizeViewport(options.viewport);
  const treeKey = options.treeKey || 'ir:lk2:runtime';
  const nodes = options.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) throw new TypeError('buildFullPayloadForSkeleton: nodes must be a non-empty array');
  const nodeBaseId = options.nodeBaseId === undefined ? 1 : options.nodeBaseId;
  const styleIdBase = options.styleIdBase === undefined ? 1 : options.styleIdBase;
  const textIdBase = options.textIdBase === undefined ? 1 : options.textIdBase;

  const stylesByKey = new Map();
  const textsByKey = new Map();
  let nextStyle = styleIdBase;
  let nextText = textIdBase;
  const fullNodes = [];
  let rootIdx = 0;

  nodes.forEach((n, i) => {
    const style = normalizeStyle(n.style || {});
    const sk = styleContentKey(style);
    if (!stylesByKey.has(sk)) stylesByKey.set(sk, { id: nextStyle++, style });
    const textBundle = normalizeTextBundle(n.textBundle || EMPTY_TEXT_BUNDLE);
    const tk = textBundleContentKey(textBundle);
    if (!textsByKey.has(tk)) textsByKey.set(tk, { id: nextText++, bundle: textBundle });
    const parentId = n.parentLocalIndex === null || n.parentLocalIndex === undefined || n.parentLocalIndex === -1
      ? null
      : nodeBaseId + n.parentLocalIndex;
    let order = n.order === undefined ? 0 : n.order;
    if (parentId === null) { order = rootIdx; rootIdx += 1; }
    fullNodes.push({
      id: nodeBaseId + i,
      parentId,
      order,
      styleId: stylesByKey.get(sk).id,
      textRef: textsByKey.get(tk).id,
      tag: n.tag || 'div',
      colSpan: n.colSpan === undefined ? 1 : n.colSpan,
      rowSpan: n.rowSpan === undefined ? 1 : n.rowSpan,
      ...(n.intrinsic ? { intrinsic: n.intrinsic } : {}),
    });
  });

  return {
    viewport,
    treeKey,
    roots: fullNodes.filter((n) => n.parentId === null).map((n) => n.id),
    styles: Array.from(stylesByKey.values()).map((s) => ({ id: s.id, style: s.style })),
    texts: Array.from(textsByKey.values()).map((t) => ({ id: t.id, bundle: t.bundle })),
    nodes: fullNodes,
  };
}

export function assertVarint5BytesAt(bytesInput, byteOffset, expectedValue) {
  const bytes = asUint8Array(bytesInput);
  if (byteOffset < 0 || byteOffset + VARINT_SLOT_BYTES > bytes.byteLength) throw new RangeError('slot out of bounds');
  const decoded = readVarint5(bytes, byteOffset);
  if (decoded !== expectedValue) {
    throw new Error(`varint5 at ${byteOffset} decoded ${decoded}, expected ${expectedValue}`);
  }
  return true;
}
