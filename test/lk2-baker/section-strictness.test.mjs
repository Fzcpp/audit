import test from 'node:test';
import assert from 'node:assert/strict';

import { readVarint5, writeVarint5At } from '../../src/ir/bytes.mjs';
import { buildContainer, openContainer } from '../../src/ir/container.mjs';
import { ROOT_SENTINEL, validateLk2Header } from '../../src/ir/lk2-patch.mjs';
import {
  SEC_LK2_FRAME_DIR,
  SEC_LK2_TEMPLATES,
  SEC_LK2_VARINT5_SLOTS,
  compileAir1Package,
} from '../../tools/compiler/compile-templates.mjs';
import {
  compilePrebakedLk2Package,
  planTemplateBake,
  readbackPrebakedAir1,
} from '../../tools/lk2-baker/bake-lk2.mjs';
import {
  decodeLk2Sections,
  encodeLk2Sections,
  mergeLk2IntoAir1,
} from '../../tools/lk2-baker/lk2-sections.mjs';
import {
  buildSelfContainedDeltaTemplate,
} from '../../tools/lk2-baker/lk2-template-plan.mjs';
import {
  instantiateLk2TemplateForSession,
  parseSelfContainedDeltaTemplateLayout,
  patchTemplateTreeKeyInPlace,
} from '../../tools/lk2-baker/lk2-instantiate.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
const STYLE_A = { display: 'block', width: '120px', height: '40px' };
const STYLE_B = { display: 'flex', width: '40px', height: '10px' };

// Hand-written AIR1 construction: base package sections + three LK2 sections
// whose bytes are supplied literally by each adversarial case.
const baseContainer = openContainer(compileAir1Package({
  templates: [{ templateSourceId: 'a:1:1', variantKey: 'default', templateId: 1, slots: [{ name: 's', kind: 'state', byteOffset: 0, targetType: 'u32' }] }],
  drawPlan: [],
}));
const BASE_SECTIONS = baseContainer.sections.map((s) => ({
  sectionType: s.sectionType,
  flags: s.flags,
  elementStride: s.elementStride,
  elementCount: s.elementCount,
  bytes: baseContainer.viewU8(s.index).slice(),
}));

function makeTemplate(treeKey = 'ir:l2:_') {
  return buildSelfContainedDeltaTemplate({
    viewport: VIEWPORT,
    treeKey,
    frameId: 9,
    nodes: [
      { parentLocalIndex: null, order: 0, tag: 'div', style: STYLE_A, textBundle: EMPTY_TEXT },
      { parentLocalIndex: 0, order: 0, tag: 'span', style: STYLE_B, textBundle: { ...EMPTY_TEXT, text: 'hi' } },
      { parentLocalIndex: 0, order: 1, tag: 'b', style: STYLE_A, textBundle: EMPTY_TEXT },
    ],
  });
}

function rowsOf(tpl) {
  return tpl.slots.map((s) => [
    s.nodeIdOffset,
    s.localIndex,
    s.localParentIndex === null ? -1 : s.localParentIndex,
    s.localParentIndex === null ? -1 : s.parentIdOffset,
  ]);
}

function packRows(rows, Ctor) {
  const arr = new Ctor(Math.max(1, rows.length * 4));
  rows.forEach((row, i) => arr.set(row, i * 4));
  return new Uint8Array(arr.buffer, 0, rows.length * 16).slice();
}

function buildRawAir1({ tplBytes, dirRows, slotRows, tplStride = 1, dirStride = 16, slotStride = 16, dirBytes, extraSections = [] }) {
  const tpl = tplBytes.slice();
  const sections = [
    ...BASE_SECTIONS,
    { sectionType: SEC_LK2_TEMPLATES, flags: 0, elementStride: tplStride, elementCount: tpl.byteLength, bytes: tpl },
    { sectionType: SEC_LK2_FRAME_DIR, flags: 0, elementStride: dirStride, elementCount: dirRows.length, bytes: dirBytes || packRows(dirRows, Uint32Array) },
    { sectionType: SEC_LK2_VARINT5_SLOTS, flags: 0, elementStride: slotStride, elementCount: slotRows.length, bytes: packRows(slotRows, Int32Array) },
    ...extraSections,
  ].sort((a, b) => a.sectionType - b.sectionType);
  // adversarial 用例必须能造出目录/字节不一致的坏包给解码层拒绝，须显式放行 buildContainer 默认强校验；好包同样可经此路径构造
  return new Uint8Array(buildContainer({ allowInconsistentStrideCount: true, sections, schemaHash: baseContainer.schemaHash }));
}

function goodAir1() {
  const t = makeTemplate();
  return { t, air1: buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, t.bytes.byteLength, 0, 3]], slotRows: rowsOf(t) }) };
}

test('adversarial decode: sparse / duplicated / negative localIndex and orphan parent must throw with section name', () => {
  const t = makeTemplate();
  const withSlots = (slotRows) => buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, t.bytes.byteLength, 0, 3]], slotRows });

  // Sparse indices 0,2,3: slotCount (3) no longer equals the node index space.
  const sparse = rowsOf(t);
  sparse[1][1] = 2;
  sparse[2][1] = 3;
  assert.throws(() => decodeLk2Sections(withSlots(sparse)), /SEC_LK2_VARINT5_SLOTS.*dense 0\.\.2/);

  // Parent pointing into the gap left by sparse indices.
  const orphanParent = rowsOf(t);
  orphanParent[1][1] = 2;
  orphanParent[2][1] = 3;
  orphanParent[1][2] = 1;
  assert.throws(() => decodeLk2Sections(withSlots(orphanParent)), /SEC_LK2_VARINT5_SLOTS.*dense/);

  // Duplicate localIndex.
  const dup = rowsOf(t);
  dup[2][1] = dup[1][1];
  assert.throws(() => decodeLk2Sections(withSlots(dup)), /dense|duplicate/);

  // Self-parent (localParentIndex == localIndex).
  const selfParent = rowsOf(t);
  selfParent[1][2] = 1;
  assert.throws(() => decodeLk2Sections(withSlots(selfParent)), /localParentIndex 1 invalid.*< localIndex 1/);

  // Parent index beyond the frame entirely.
  const farParent = rowsOf(t);
  farParent[2][2] = 99;
  assert.throws(() => decodeLk2Sections(withSlots(farParent)), /localParentIndex 99 invalid/);

  // Negative localIndex.
  const negative = rowsOf(t);
  negative[1][1] = -2;
  assert.throws(() => decodeLk2Sections(withSlots(negative)), /SEC_LK2_VARINT5_SLOTS row 1\) localIndex -2/);
});

test('adversarial decode: frame byte ranges must densely cover SEC_LK2_TEMPLATES (gap, trailing, overlap, empty, zero frames)', () => {
  const t = makeTemplate();
  const L = t.bytes.byteLength;
  const rows = rowsOf(t);

  // Gap between two frames.
  const gapTpl = new Uint8Array(L * 2 + 7);
  gapTpl.set(t.bytes, 0);
  gapTpl.set(t.bytes, L + 7);
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: gapTpl, dirRows: [[0, L, 0, 3], [L + 7, L, 3, 3]], slotRows: [...rows, ...rows] })),
    /SEC_LK2_FRAME_DIR frames must densely cover SEC_LK2_TEMPLATES.*frame 1 starts at/,
  );

  // Trailing uncovered bytes after the last frame.
  const trailingTpl = new Uint8Array(L + 7);
  trailingTpl.set(t.bytes, 0);
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: trailingTpl, dirRows: [[0, L, 0, 3]], slotRows: rows })),
    /SEC_LK2_TEMPLATES byteLength is \d+ \(uncovered trailing bytes\)/,
  );

  // Overlapping second frame.
  const overlapTpl = new Uint8Array(L * 2);
  overlapTpl.set(t.bytes, 0);
  overlapTpl.set(t.bytes, L);
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: overlapTpl, dirRows: [[0, L, 0, 3], [10, L - 10, 3, 3]], slotRows: [...rows, ...rows] })),
    /densely cover|overlapping frame|bad magic/,
  );

  // Zero-length frame entry.
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: new Uint8Array(0), dirRows: [[0, 0, 0, 0]], slotRows: [] })),
    /SEC_LK2_FRAME_DIR lk2ByteLength 0/,
  );

  // Empty frame directory with junk template bytes.
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: Uint8Array.of(1, 2, 3, 4, 5), dirRows: [], slotRows: [] })),
    /SEC_LK2_FRAME_DIR elementCount 0/,
  );
});

test('adversarial decode: truncated frame, header-overlapping slots, root parent slot, double-referenced rows', () => {
  const t = makeTemplate();
  const L = t.bytes.byteLength;
  const rows = rowsOf(t);

  // Truncated frame bytes: last node slot now falls outside the frame.
  const truncated = t.bytes.slice(0, L - 30);
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: truncated, dirRows: [[0, truncated.byteLength, 0, 3]], slotRows: rows })),
    /SEC_LK2_VARINT5_SLOTS row 2\) nodeIdOffset \d+ out of bounds/,
  );

  // nodeIdOffset pointing into the LK2 header.
  const headerNode = rows.map((r) => r.slice());
  headerNode[1][0] = 10;
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, L, 0, 3]], slotRows: headerNode })),
    /nodeIdOffset 10 overlaps LK2 header/,
  );

  // parentIdOffset pointing into the tree_key bytes of the header.
  const headerParent = rows.map((r) => r.slice());
  headerParent[1][3] = 25;
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, L, 0, 3]], slotRows: headerParent })),
    /parentIdOffset 25 overlaps LK2 header/,
  );

  // Two slot rows sharing one 5-byte interval.
  const colliding = rows.map((r) => r.slice());
  colliding[1][0] = colliding[0][0];
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, L, 0, 3]], slotRows: colliding })),
    /overlapping 5-byte slots/,
  );

  // Root row carrying a parentIdOffset.
  const rootParent = rows.map((r) => r.slice());
  rootParent[0][3] = rootParent[0][0];
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, L, 0, 3]], slotRows: rootParent })),
    /root localParentIndex -1 requires parentIdOffset -1/,
  );

  // Non-root row with parentIdOffset -1: must be rejected on decode, never
  // partially accepted (instantiation would silently skip the parent patch).
  const nonRootNoParent = rows.map((r) => r.slice());
  nonRootNoParent[1][3] = -1;
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, L, 0, 3]], slotRows: nonRootNoParent })),
    /SEC_LK2_VARINT5_SLOTS row 1\) non-root localParentIndex 0 requires parentIdOffset >= 0, got -1 \(parentIdOffset -1 invalid for non-root\)/,
  );

  // Same slot row claimed by two frames.
  const twiceTpl = new Uint8Array(L * 2);
  twiceTpl.set(t.bytes, 0);
  twiceTpl.set(t.bytes, L);
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: twiceTpl, dirRows: [[0, L, 0, 3], [L, L, 0, 3]], slotRows: rows })),
    /SEC_LK2_VARINT5_SLOTS row \d+ is unreferenced or referenced multiple times/,
  );

  // Unreferenced trailing slot row.
  const extraRow = [...rows, [rows[2][0], 3, 0, rows[2][3]]];
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, L, 0, 3]], slotRows: extraRow })),
    /unreferenced or referenced multiple times/,
  );
});

test('adversarial decode: truncated section body, duplicate section, bad-magic frame under validateHeaders:false', () => {
  const t = makeTemplate();
  const L = t.bytes.byteLength;
  const rows = rowsOf(t);

  // FRAME_DIR declares 1 element but ships only 12 of 16 bytes.
  const shortDir = packRows([[0, L, 0, 3]], Uint32Array).slice(0, 12);
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, L, 0, 3]], slotRows: rows, dirBytes: shortDir })),
    /SEC_LK2_FRAME_DIR byteLength 12 != elementCount \* 16/,
  );

  // Duplicate FRAME_DIR section.
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({
      tplBytes: t.bytes,
      dirRows: [[0, L, 0, 3]],
      slotRows: rows,
      extraSections: [{ sectionType: SEC_LK2_FRAME_DIR, flags: 0, elementStride: 16, elementCount: 1, bytes: packRows([[0, L, 0, 3]], Uint32Array) }],
    })),
    /duplicate SEC_LK2_FRAME_DIR/,
  );

  // Bad magic must stay an error even when header validation is opted out.
  const badMagic = t.bytes.slice();
  badMagic[0] = 0x58;
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: badMagic, dirRows: [[0, L, 0, 3]], slotRows: rows }), { validateHeaders: false }),
    /truncated LK2 header.*bad magic/,
  );
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: badMagic, dirRows: [[0, L, 0, 3]], slotRows: rows })),
    /bad magic/,
  );
});

test('adversarial parse: duplicate Upsert definition slots, undefined refs, duplicate/self/forward node parents', () => {
  const t = makeTemplate();
  const parseWith = (mutate) => {
    const bytes = t.bytes.slice();
    mutate(bytes);
    return parseSelfContainedDeltaTemplateLayout(bytes);
  };

  // Second UpsertStyle reuses the first definition's id (same id, different content).
  assert.throws(
    () => parseWith((b) => writeVarint5At(b, t.styleDefinitions[1].byteOffset, readVarint5(t.bytes, t.styleDefinitions[0].byteOffset))),
    /duplicate UpsertStyle definition slot for style_id 1 at byte offset/,
  );

  // Second UpsertText reuses the first definition's id.
  assert.throws(
    () => parseWith((b) => writeVarint5At(b, t.textDefinitions[1].byteOffset, readVarint5(t.bytes, t.textDefinitions[0].byteOffset))),
    /duplicate UpsertText definition slot for text_id 1 at byte offset/,
  );

  // InsertNode references a style id that was never defined.
  assert.throws(
    () => parseWith((b) => writeVarint5At(b, t.nodeStyleRefSlots[0].byteOffset, 99)),
    /node 0 references unknown local style\/text slot/,
  );

  // InsertNode references a text id that was never defined.
  assert.throws(
    () => parseWith((b) => writeVarint5At(b, t.nodeTextRefSlots[1].byteOffset, 99)),
    /node 1 references unknown local style\/text slot/,
  );

  // Duplicate InsertNode id.
  assert.throws(
    () => parseWith((b) => writeVarint5At(b, t.slots[2].nodeIdOffset, readVarint5(t.bytes, t.slots[0].nodeIdOffset))),
    /duplicate InsertNode id 1 at node 2/,
  );

  // Self-parent: node 1's parent placeholder equals its own id.
  assert.throws(
    () => parseWith((b) => writeVarint5At(b, t.slots[1].parentIdOffset, readVarint5(t.bytes, t.slots[1].nodeIdOffset))),
    /node 1 parent placeholder \d+ resolves to node 1 which does not precede it/,
  );

  // Forward parent: node 1 points at node 2's id.
  assert.throws(
    () => parseWith((b) => writeVarint5At(b, t.slots[1].parentIdOffset, readVarint5(t.bytes, t.slots[2].nodeIdOffset))),
    /does not precede it/,
  );

  // opCount tampering in both directions.
  const opCountOffset = t.treeKeyMeta.byteOffset + t.treeKeyMeta.byteLength;
  assert.throws(() => parseWith((b) => { b[opCountOffset] += 1; }), /out of bounds/);
  assert.throws(() => parseWith((b) => { b[opCountOffset] -= 1; }), /trailing \d+ byte\(s\) after Delta ops/);
});

test('adversarial instantiate: slot-directory cross-checks and rebase overflow must throw', () => {
  const t = makeTemplate();

  // Directory claims fewer slots than the frame actually inserts.
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: rowsOf(t).slice(0, 1).map((r) => ({ nodeIdOffset: r[0], localIndex: r[1], localParentIndex: r[2], parentIdOffset: r[3] })) }] }, 0, { poolTreeKey: 'ir:l2:0' }),
    /slot count 1 does not match parsed InsertNode count 3/,
  );

  // Directory nodeIdOffset disagrees with the parsed frame offset.
  const lyingSlots = rowsOf(t).map((r) => ({ nodeIdOffset: r[0], localIndex: r[1], localParentIndex: r[2], parentIdOffset: r[3] }));
  lyingSlots[1].nodeIdOffset += 1;
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: lyingSlots }] }, 0, { poolTreeKey: 'ir:l2:0' }),
    /SEC_LK2_VARINT5_SLOTS nodeIdOffset \d+ disagrees with parsed frame offset/,
  );

  // Directory parentIdOffset forged to point at text-payload bytes (neither a
  // real slot nor overlapping any slot interval): the directory must be
  // cross-checked against the offsets parsed from the frame bytes.
  const lyingParentOffset = rowsOf(t).map((r) => ({ nodeIdOffset: r[0], localIndex: r[1], localParentIndex: r[2], parentIdOffset: r[3] }));
  const realParentOffset = t.slots[1].parentIdOffset;
  const textPayloadOffset = t.textDefinitions[0].byteOffset + 40;
  assert.ok(textPayloadOffset + 5 <= t.bytes.byteLength);
  assert.notEqual(textPayloadOffset, realParentOffset);
  lyingParentOffset[1].parentIdOffset = textPayloadOffset;
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: lyingParentOffset }] }, 0, { poolTreeKey: 'ir:l2:0' }),
    new RegExp(`SEC_LK2_VARINT5_SLOTS.*parentIdOffset ${textPayloadOffset} disagrees with parsed frame offset ${realParentOffset} \\(nodeIdOffset ${t.slots[1].nodeIdOffset}\\)`),
  );

  // Forged localParentIndex: node 2's directory row claims parent 1 while the
  // frame bytes say parent 0 (identical parentIdOffset, wrong topology).
  const lyingParentIndex = rowsOf(t).map((r) => ({ nodeIdOffset: r[0], localIndex: r[1], localParentIndex: r[2], parentIdOffset: r[3] }));
  lyingParentIndex[2].localParentIndex = 1;
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: lyingParentIndex }] }, 0, { poolTreeKey: 'ir:l2:0' }),
    /localParentIndex 1 disagrees with parsed frame parent index 0/,
  );

  // Forged localIndex: the sorted directory row no longer matches the parsed
  // node at that position.
  const lyingLocalIndex = rowsOf(t).map((r) => ({ nodeIdOffset: r[0], localIndex: r[1], localParentIndex: r[2], parentIdOffset: r[3] }));
  lyingLocalIndex[1].localIndex = 3;
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: lyingLocalIndex }] }, 0, { poolTreeKey: 'ir:l2:0' }),
    /localIndex 2 disagrees with parsed frame localIndex 1/,
  );

  // Rebasing two styles onto the sentinel boundary.
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: t.slots }] }, 0, { poolTreeKey: 'ir:l2:0', styleIdBase: ROOT_SENTINEL - 1 }),
    /styleIdBase: rebased id range .* hits ROOT_SENTINEL/,
  );
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: t.slots }] }, 0, { poolTreeKey: 'ir:l2:0', textIdBase: ROOT_SENTINEL - 1 }),
    /textIdBase: rebased id range .* hits ROOT_SENTINEL/,
  );
});

test('tree_key in-place overwrite: length, UTF-8 well-formedness, forged meta and bounds all fail without mutating bytes', () => {
  const t = makeTemplate();
  const original = t.bytes.slice();

  const expectUnchangedThrow = (fn, pattern) => {
    const bytes = t.bytes.slice();
    assert.throws(() => fn(bytes), pattern);
    assert.deepEqual(bytes, original, 'rejected patch must not modify any frame byte');
  };

  // Longer / shorter pool keys.
  expectUnchangedThrow((b) => patchTemplateTreeKeyInPlace(b, 'ir:l2:00', t.treeKeyMeta), /byte length 8 != fixed template tree_key slot byte length 7/);
  expectUnchangedThrow((b) => patchTemplateTreeKeyInPlace(b, 't:0', t.treeKeyMeta), /byte length 3 != fixed template tree_key slot byte length 7/);

  // Non-ASCII key whose UTF-8 length (8) differs from the 7-byte slot.
  expectUnchangedThrow((b) => patchTemplateTreeKeyInPlace(b, 'éééé', t.treeKeyMeta), /byte length 8 != fixed template tree_key slot byte length 7/);

  // Lone surrogate whose UTF-8 encoding happens to be exactly 7 bytes
  // (U+FFFD = 3 bytes + 'abcd' = 4 bytes): must be refused, not silently rewritten.
  expectUnchangedThrow((b) => patchTemplateTreeKeyInPlace(b, '\uD800abcd', t.treeKeyMeta), /not well-formed UTF-8/);

  // Forged meta: offset shifted by one relative to the length prefix.
  expectUnchangedThrow(
    (b) => patchTemplateTreeKeyInPlace(b, 'ir:l2:0', { lengthPrefixOffset: 24, byteOffset: t.treeKeyMeta.byteOffset + 1, byteLength: 7 }),
    /length prefix at offset 24 declares 7 byte\(s\)/,
  );

  // Forged meta: claimed slot length contradicts the length prefix.
  expectUnchangedThrow(
    (b) => patchTemplateTreeKeyInPlace(b, 'ir:l2:000', { lengthPrefixOffset: 24, byteOffset: t.treeKeyMeta.byteOffset, byteLength: 8 }),
    /length prefix at offset 24 declares 7 byte\(s\)/,
  );

  // Meta pointing outside the frame.
  expectUnchangedThrow(
    (b) => patchTemplateTreeKeyInPlace(b, 'ir:l2:0', { byteOffset: b.byteLength - 3, byteLength: 7 }),
    /out of bounds for frame byteLength/,
  );

  // Forged meta handed to the instantiator via options.
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: t.slots }] }, 0, { poolTreeKey: 'ir:l2:0', treeKeyMeta: { byteOffset: 100, byteLength: 7 } }),
    /does not match parsed LK2 header tree_key/,
  );

  // Forged preset layout meta.
  assert.throws(
    () => instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: t.slots, layout: { treeKeyMeta: { byteOffset: 100, byteLength: 7 } } }] }, 0, { poolTreeKey: 'ir:l2:0' }),
    /does not match parsed LK2 header tree_key/,
  );

  // Equal-byte-length non-ASCII key is legitimate: 4-byte emoji + 'abc' = 7 bytes.
  const exotic = t.bytes.slice();
  patchTemplateTreeKeyInPlace(exotic, '😀abc', t.treeKeyMeta);
  assert.equal(exotic.byteLength, original.byteLength);
  assert.equal(validateLk2Header(exotic).treeKey, '😀abc');
});

test('tree_key baking: malformed or empty keys rejected; pool keys ir:l2:0..7 patch field-exactly', () => {
  const node = { parentLocalIndex: null, style: STYLE_A, textBundle: EMPTY_TEXT };

  assert.throws(
    () => buildSelfContainedDeltaTemplate({ viewport: VIEWPORT, treeKey: '\uD800abcd', frameId: 1, treeKeyByteLength: 7, nodes: [node] }),
    /not well-formed UTF-8/,
  );
  assert.throws(
    () => buildSelfContainedDeltaTemplate({ viewport: VIEWPORT, treeKey: '', frameId: 1, nodes: [node] }),
    /non-empty/,
  );
  assert.throws(
    () => buildSelfContainedDeltaTemplate({ viewport: VIEWPORT, treeKey: 42, frameId: 1, nodes: [node] }),
    /treeKey must be a string/,
  );

  const t = makeTemplate();
  for (let i = 0; i <= 7; i += 1) {
    const poolKey = `ir:l2:${i}`;
    const patched = t.bytes.slice();
    patchTemplateTreeKeyInPlace(patched, poolKey, t.treeKeyMeta);
    assert.equal(patched.byteLength, t.bytes.byteLength);
    assert.equal(patched[t.treeKeyMeta.lengthPrefixOffset], 7, 'length prefix byte unchanged');
    assert.equal(validateLk2Header(patched).treeKey, poolKey);
    // Every byte outside the 7-byte slot must be identical.
    const expected = t.bytes.slice();
    expected.set(new TextEncoder().encode(poolKey), t.treeKeyMeta.byteOffset);
    assert.deepEqual(patched, expected);
  }
});

test('encode-side strictness: dense indices, header overlap, slot overlap, root parent slot, empty frames', () => {
  const t = makeTemplate();
  const encodeWith = (slots) => encodeLk2Sections([{ bytes: t.bytes, slots }]);
  const plain = () => t.slots.map((s) => ({
    localIndex: s.localIndex,
    nodeIdOffset: s.nodeIdOffset,
    localParentIndex: s.localParentIndex,
    parentIdOffset: s.localParentIndex === null ? -1 : s.parentIdOffset,
  }));

  const sparse = plain();
  sparse[2].localIndex = 3;
  assert.throws(() => encodeWith(sparse), /dense 0\.\.2/);

  const headerSlot = plain();
  headerSlot[1].nodeIdOffset = 10;
  assert.throws(() => encodeWith(headerSlot), /nodeIdOffset 10 overlaps LK2 header/);

  const colliding = plain();
  colliding[1].nodeIdOffset = colliding[0].nodeIdOffset;
  assert.throws(() => encodeWith(colliding), /overlapping 5-byte slots/);

  const rootParent = plain();
  rootParent[0].parentIdOffset = rootParent[0].nodeIdOffset;
  assert.throws(() => encodeWith(rootParent), /root slot parentIdOffset .* must be -1/);

  // Non-root slot without a parentIdOffset (explicit -1 and missing alike)
  // must be rejected on encode instead of silently writing -1.
  const missingParent = plain();
  missingParent[1].parentIdOffset = -1;
  assert.throws(() => encodeWith(missingParent), /slots\[1\]: non-root slot \(localIndex 1, localParentIndex 0\) requires an explicit parentIdOffset >= 0, got -1/);

  const absentParent = plain();
  delete absentParent[1].parentIdOffset;
  assert.throws(() => encodeWith(absentParent), /requires an explicit parentIdOffset >= 0, got null/);

  assert.throws(() => encodeLk2Sections([]), /non-empty array \(got 0 frames\)/);
});

test('round-trip: plan -> bake -> merge -> decode -> rebase is field-exact for definitions and references', () => {
  const t1 = makeTemplate();
  const t2 = buildSelfContainedDeltaTemplate({
    viewport: VIEWPORT,
    treeKey: 'ir:l2:_',
    frameId: 4,
    nodes: [
      { parentLocalIndex: null, order: 0, tag: 'section', style: { display: 'grid', width: '10px' }, textBundle: { ...EMPTY_TEXT, text: 'x' } },
      { parentLocalIndex: 0, order: 0, tag: 'p', style: { display: 'grid', width: '10px' }, textBundle: EMPTY_TEXT },
    ],
  });

  const encoded = encodeLk2Sections([
    { bytes: t1.bytes, slots: t1.slots.map((s) => ({ localIndex: s.localIndex, nodeIdOffset: s.nodeIdOffset, localParentIndex: s.localParentIndex, parentIdOffset: s.localParentIndex === null ? -1 : s.parentIdOffset })) },
    { bytes: t2.bytes, slots: t2.slots.map((s) => ({ localIndex: s.localIndex, nodeIdOffset: s.nodeIdOffset, localParentIndex: s.localParentIndex, parentIdOffset: s.localParentIndex === null ? -1 : s.parentIdOffset })) },
  ]);
  const merged = mergeLk2IntoAir1(baseContainer.bytes, encoded);
  const decoded = decodeLk2Sections(merged);

  assert.equal(decoded.frameCount, 2);
  assert.deepEqual(decoded.frames[0].bytes, t1.bytes);
  assert.deepEqual(decoded.frames[1].bytes, t2.bytes);
  assert.deepEqual(
    decoded.frames[0].slots.map((s) => [s.nodeIdOffset, s.localIndex, s.localParentIndex, s.parentIdOffset]),
    encoded.slotRows.slice(0, 3),
  );
  assert.deepEqual(
    decoded.frames[1].slots.map((s) => [s.nodeIdOffset, s.localIndex, s.localParentIndex, s.parentIdOffset]),
    encoded.slotRows.slice(3),
  );

  // Definition/reference dedup in the plan is preserved through the round trip:
  // nodes 0 and 2 share STYLE_A content, so exactly two style definitions exist
  // and references map [0, 1, 0] onto them.
  const layoutOrig = parseSelfContainedDeltaTemplateLayout(decoded.frames[0].bytes);
  assert.equal(layoutOrig.styleCount, 2);
  assert.equal(layoutOrig.textCount, 2);
  assert.deepEqual(layoutOrig.nodeStyleRefSlots.map((r) => r.styleOrdinal), [0, 1, 0]);
  assert.deepEqual(layoutOrig.nodes.map((n) => n.parentLocalIndex), [null, 0, 0]);
  assert.deepEqual(layoutOrig.nodes[0].style, STYLE_A);
  assert.deepEqual(layoutOrig.nodes[1].style, STYLE_B);
  assert.deepEqual(layoutOrig.nodes[2].style, STYLE_A);

  // Rebase: every definition slot and every reference slot must agree after patching.
  const rebased = instantiateLk2TemplateForSession(decoded, 0, {
    poolTreeKey: 'ir:l2:5',
    nodeIdBase: 5000,
    styleIdBase: 700,
    textIdBase: 900,
    frameId: 42,
  });
  const layoutRebased = parseSelfContainedDeltaTemplateLayout(rebased);
  assert.equal(validateLk2Header(rebased).treeKey, 'ir:l2:5');
  assert.deepEqual(layoutRebased.styleDefinitions.map((d) => d.localStyleId), [700, 701]);
  assert.deepEqual(layoutRebased.textDefinitions.map((d) => d.localTextId), [900, 901]);
  assert.deepEqual(layoutRebased.nodeStyleRefSlots.map((r) => r.styleOrdinal), [0, 1, 0]);
  assert.deepEqual(layoutRebased.slots.map((s) => readVarint5(rebased, s.nodeIdOffset)), [5000, 5001, 5002]);
  assert.deepEqual(layoutRebased.nodes.map((n) => n.parentLocalIndex), [null, 0, 0]);
  assert.deepEqual(layoutRebased.nodes[0].style, layoutOrig.nodes[0].style);
  assert.deepEqual(layoutRebased.nodes[1].style, layoutOrig.nodes[1].style);
  assert.deepEqual(layoutRebased.nodes[1].textBundle, layoutOrig.nodes[1].textBundle);

  // Re-instantiating an already-rebased frame must keep ordinals stable
  // (definition order, not absolute ids, drives the mapping).
  const rebasedTwice = instantiateLk2TemplateForSession(
    { frames: [{ bytes: rebased, slots: layoutRebased.slots }] },
    0,
    { poolTreeKey: 'ir:l2:6', nodeIdBase: 8000, styleIdBase: 300, textIdBase: 400, frameId: 43 },
  );
  const layoutTwice = parseSelfContainedDeltaTemplateLayout(rebasedTwice);
  assert.deepEqual(layoutTwice.styleDefinitions.map((d) => d.localStyleId), [300, 301]);
  assert.deepEqual(layoutTwice.nodeStyleRefSlots.map((r) => r.styleOrdinal), [0, 1, 0]);
  assert.deepEqual(layoutTwice.nodes[0].style, layoutOrig.nodes[0].style);
});

test('round-trip through planTemplateBake + compilePrebakedLk2Package stays field-exact', () => {
  const plan = planTemplateBake({
    templateSourceId: 'fixture/strict:1:1',
    variantKey: 'default',
    gameId: 'fixture',
    frameIndex: 0,
    nodes: [
      { parentLocalIndex: null, tag: 'div', staticClasses: ['a'] },
      { parentLocalIndex: 0, tag: 'span', staticClasses: ['b'] },
    ],
    layouts: [
      { style: STYLE_A, textBundle: EMPTY_TEXT, text: '' },
      { style: STYLE_B, textBundle: { ...EMPTY_TEXT, text: 'label' }, text: 'label' },
    ],
  }, { viewport: VIEWPORT, gameId: 'fixture', frameIndex: 0 });

  const compiled = compilePrebakedLk2Package([plan]);
  const rb = readbackPrebakedAir1(compiled.air1);
  assert.equal(rb.lk2.frameCount, 1);
  assert.deepEqual(rb.lk2.frames[0].bytes, plan.frame.bytes);
  assert.deepEqual(
    rb.lk2.frames[0].slots.map((s) => [s.nodeIdOffset, s.localIndex, s.localParentIndex, s.parentIdOffset]),
    plan.frame.slots.map((s) => [s.nodeIdOffset, s.localIndex, s.localParentIndex === null ? -1 : s.localParentIndex, s.parentIdOffset]),
  );

  const { air1: _ignored, ..._rest } = compiled;
  void _ignored;
  void _rest;
  void goodAir1;
});
