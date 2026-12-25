import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ByteWriter, readVarint5 } from '../../src/ir/bytes.mjs';
import { buildContainer, openContainer } from '../../src/ir/container.mjs';
import { ROOT_SENTINEL, validateLk2Header } from '../../src/ir/lk2-patch.mjs';
import { encodeStyleRecord, encodeTextBundle, normalizeStyle } from '../../src/lk2/frame.mjs';
import {
  SEC_LK2_FRAME_DIR,
  SEC_LK2_TEMPLATES,
  SEC_LK2_VARINT5_SLOTS,
  compileAir1Package,
} from '../../tools/compiler/compile-templates.mjs';
import { planTemplateBake } from '../../tools/lk2-baker/bake-lk2.mjs';
import {
  decodeLk2Sections,
  encodeLk2Sections,
  instantiatePrebakedLk2Frame,
  mergeLk2IntoAir1,
} from '../../tools/lk2-baker/lk2-sections.mjs';
import { buildSelfContainedDeltaTemplate } from '../../tools/lk2-baker/lk2-template-plan.mjs';
import {
  buildLk2SessionDeltaPayload,
  instantiateLk2TemplateForSession,
  parseSelfContainedDeltaTemplateLayout,
  patchTemplateTreeKeyInPlace,
} from '../../tools/lk2-baker/lk2-instantiate.mjs';
import { REMOTE_STAGING_SRC_FILES } from '../../tools/lk2-baker/cli.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
const STYLE_A = { display: 'block', width: '120px', height: '40px' };
const STYLE_B = { display: 'flex', width: '40px', height: '10px' };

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

function makeTemplate(nodes, options = {}) {
  return buildSelfContainedDeltaTemplate({
    viewport: options.viewport || VIEWPORT,
    treeKey: options.treeKey || 'ir:l2:_',
    frameId: options.frameId !== undefined ? options.frameId : 9,
    nodes: nodes || [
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

function plainRows(tpl) {
  return tpl.slots.map((s) => ({
    localIndex: s.localIndex,
    nodeIdOffset: s.nodeIdOffset,
    localParentIndex: s.localParentIndex,
    parentIdOffset: s.localParentIndex === null ? -1 : s.parentIdOffset,
  }));
}

function packRows(rows, Ctor) {
  const arr = new Ctor(Math.max(1, rows.length * 4));
  rows.forEach((row, i) => arr.set(row, i * 4));
  return new Uint8Array(arr.buffer, 0, rows.length * 16).slice();
}

function buildRawAir1({ tplBytes, dirRows, slotRows }) {
  const sections = [
    ...BASE_SECTIONS,
    { sectionType: SEC_LK2_TEMPLATES, flags: 0, elementStride: 1, elementCount: tplBytes.byteLength, bytes: tplBytes.slice() },
    { sectionType: SEC_LK2_FRAME_DIR, flags: 0, elementStride: 16, elementCount: dirRows.length, bytes: packRows(dirRows, Uint32Array) },
    { sectionType: SEC_LK2_VARINT5_SLOTS, flags: 0, elementStride: 16, elementCount: slotRows.length, bytes: packRows(slotRows, Int32Array) },
  ].sort((a, b) => a.sectionType - b.sectionType);
  return new Uint8Array(buildContainer({ allowInconsistentStrideCount: true, sections, schemaHash: baseContainer.schemaHash }));
}

function goodAir1For(t) {
  return buildRawAir1({
    tplBytes: t.bytes,
    dirRows: [[0, t.bytes.byteLength, 0, t.slots.length]],
    slotRows: rowsOf(t),
  });
}

function findPayloadOffset(t, layout) {
  const ranges = [];
  for (const s of t.slots) {
    ranges.push([s.nodeIdOffset, s.nodeIdOffset + 5]);
    if (s.parentIdOffset !== null && s.parentIdOffset !== undefined && s.parentIdOffset >= 0) ranges.push([s.parentIdOffset, s.parentIdOffset + 5]);
  }
  for (const off of layout.rootParentSlotOffsets) ranges.push([off, off + 5]);
  const def = layout.textDefinitions[0];
  for (let off = def.byteOffset + 6; off + 5 <= t.bytes.byteLength; off += 1) {
    if (!ranges.some(([a, b]) => off < b && off + 5 > a)) return off;
  }
  throw new Error('test fixture: no free payload offset');
}

function writeTaggedValue(w, tag, value) {
  if (tag === 'null') w.u8(0);
  else if (tag === 'string') { w.u8(1); w.utf8(value); }
  else if (tag === 'number') { w.u8(2); w.f64(value); }
  else if (tag === 'bool') { w.u8(3); w.u8(value ? 1 : 0); }
  else throw new Error(`bad test tag ${tag}`);
}

function buildStyleRecord({ rev = 2, fontMetricsId = 123, knownFields = [], extras = [] } = {}) {
  const w = new ByteWriter(64);
  w.u8(0xff); w.u8(rev); w.u32(fontMetricsId);
  w.varint(knownFields.length);
  for (const f of knownFields) { w.varint(f.index); writeTaggedValue(w, f.tag, f.value); }
  w.varint(extras.length);
  for (const e of extras) { w.utf8(e.key); writeTaggedValue(w, e.tag, e.value); }
  return w.finish().slice();
}

function buildCustomFrame(options = {}) {
  const {
    refShort = false,
    styleRefShort = refShort,
    textRefShort = refShort,
    nodeIdShort = false,
    parentShort = false,
    styleDefShort = false,
    textDefShort = false,
    styleRecord = encodeStyleRecord(normalizeStyle(STYLE_A)),
    textRecord = encodeTextBundle(EMPTY_TEXT),
    extraStyleDefs = 0,
    extraTextDefs = 0,
    nodes = [
      { nodeId: 1, parentRaw: ROOT_SENTINEL, order: 0, styleRef: 1, textRef: 1, tag: 'div' },
      { nodeId: 2, parentRaw: 1, order: 0, styleRef: 1, textRef: 1, tag: 'span' },
    ],
  } = options;
  const w = new ByteWriter(256);
  for (const b of [0x4c, 0x4b, 0x32, 0x00]) w.u8(b);
  w.u16(2); w.u8(1); w.u8(0x04); w.u32(1); w.f32(800); w.f32(600); w.f32(1); w.utf8('ir:l2:_');
  const body = new ByteWriter(1024);
  body.varint((1 + extraStyleDefs) + (1 + extraTextDefs) + nodes.length);
  for (let d = 0; d < 1 + extraStyleDefs; d += 1) {
    body.u8(0x09);
    if (styleDefShort) body.varint(1 + d); else body.varint5(1 + d);
    body.raw(styleRecord);
  }
  for (let d = 0; d < 1 + extraTextDefs; d += 1) {
    body.u8(0x0a);
    if (textDefShort) body.varint(1 + d); else body.varint5(1 + d);
    body.raw(textRecord);
  }
  for (const n of nodes) {
    body.u8(0x02);
    if (nodeIdShort) body.varint(n.nodeId); else body.varint5(n.nodeId);
    if (parentShort) body.varint(n.parentRaw); else body.varint5(n.parentRaw);
    body.varint(n.order || 0);
    if (styleRefShort) body.varint(n.styleRef); else body.varint5(n.styleRef);
    if (textRefShort) body.varint(n.textRef); else body.varint5(n.textRef);
    body.utf8(n.tag);
    body.varint(1);
    body.varint(1);
    body.u8(0);
  }
  const bodyBytes = body.finish().slice();
  const out = new Uint8Array(w.length + bodyBytes.length);
  out.set(w.finish(), 0);
  out.set(bodyBytes, w.length);
  return out;
}

test('recheck: inline firstLine text bundles parse with canonical field order across optional variants', () => {
  const firstLines = [
    { width: 5, ascent: 7, descent: 1, normalLineHeight: null, trimWidth: null, strutAscent: 7, naturalLineHeight: null, lineAscent: 7, lineBoxHeight: 9, advances: null },
    { width: 6, ascent: 8, descent: 2, normalLineHeight: 10, trimWidth: 5, strutAscent: 8, naturalLineHeight: 12, lineAscent: 8, lineBoxHeight: 10, advances: [5] },
    { width: 7, ascent: 9, descent: 2, normalLineHeight: 11, trimWidth: 6, strutAscent: 9, naturalLineHeight: 13, lineAscent: 9, lineBoxHeight: 11, advances: [5, 6, 7] },
  ];
  const t = buildSelfContainedDeltaTemplate({
    viewport: VIEWPORT,
    treeKey: 'ir:l2:_',
    frameId: 1,
    nodes: [{
      parentLocalIndex: null,
      order: 0,
      tag: 'div',
      style: STYLE_A,
      textBundle: {
        text: 'abcdef',
        inline: firstLines.map((firstLine, i) => ({
          kind: 'text',
          width: 20 + i,
          ascent: 8,
          descent: 2,
          normalLineHeight: 10,
          trimWidth: 9,
          strutAscent: 8,
          text: 'abc',
          textOffset: i,
          advances: [3, 4, 3],
          lineAscent: 8,
          lineBoxHeight: 10,
          advanceOnly: false,
          naturalLineHeight: 12,
          firstLine,
        })),
        textMetrics: { width: 30, ascent: 8, descent: 2, normalLineHeight: 10, xHeight: 5, strutAscent: 8, lineAscent: 8, lineBoxHeight: 10 },
        fontMetrics: { ascent: 8, descent: 2, strutAscent: 8, normalLineHeight: 10, lineAscent: 8, lineBoxHeight: 10 },
        metricsRev: 7,
      },
    }],
  });

  const layout = parseSelfContainedDeltaTemplateLayout(t.bytes);
  assert.equal(layout.nodeCount, 1);
  assert.equal(layout.nodes[0].textBundle.inline.length, 3);
  for (let i = 0; i < firstLines.length; i += 1) {
    assert.deepEqual(layout.nodes[0].textBundle.inline[i].firstLine, firstLines[i]);
  }
  const rebased = instantiateLk2TemplateForSession({ frames: [{ bytes: t.bytes, slots: t.slots }] }, 0, { poolTreeKey: 'ir:l2:0', nodeIdBase: 500 });
  const layout2 = parseSelfContainedDeltaTemplateLayout(rebased);
  for (let i = 0; i < firstLines.length; i += 1) {
    assert.deepEqual(layout2.nodes[0].textBundle.inline[i].firstLine, firstLines[i]);
  }
});

test('recheck: parser rejects non-fixed varint5 slots instead of corrupting payload on rebase', () => {
  const good = buildCustomFrame();
  const goodLayout = parseSelfContainedDeltaTemplateLayout(good);
  assert.equal(goodLayout.nodeCount, 2);
  assert.equal(goodLayout.styleCount, 1);
  assert.equal(goodLayout.textCount, 1);

  const cases = [
    ['style reference', { styleRefShort: true }],
    ['text reference', { textRefShort: true }],
    ['node id', { nodeIdShort: true }],
    ['parent id', { parentShort: true }],
    ['style definition id', { styleDefShort: true }],
    ['text definition id', { textDefShort: true }],
  ];
  for (const [label, opts] of cases) {
    const bytes = buildCustomFrame(opts);
    assert.throws(
      () => parseSelfContainedDeltaTemplateLayout(bytes),
      /5-byte fixed varint5/,
      `${label} encoded as a short varint must be rejected`,
    );
  }
});

test('recheck: decode + instantiatePrebaked + encode cross-check directory slot offsets against parsed frame bytes', () => {
  const t = makeTemplate();
  const layout = parseSelfContainedDeltaTemplateLayout(t.bytes);
  const payloadOffset = findPayloadOffset(t, layout);
  const goodRows = rowsOf(t);
  const decoded = decodeLk2Sections(goodAir1For(t));
  assert.equal(decoded.frames[0].slotCount, 3);

  const forgedParentRows = goodRows.map((r) => r.slice());
  forgedParentRows[1][3] = payloadOffset;
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, t.bytes.byteLength, 0, t.slots.length]], slotRows: forgedParentRows })),
    new RegExp(`SEC_LK2_VARINT5_SLOTS row 1 parentIdOffset ${payloadOffset} disagrees with parsed frame offset ${t.slots[1].parentIdOffset}`),
  );

  const forgedNodeRows = goodRows.map((r) => r.slice());
  forgedNodeRows[1][0] = payloadOffset;
  assert.throws(
    () => decodeLk2Sections(buildRawAir1({ tplBytes: t.bytes, dirRows: [[0, t.bytes.byteLength, 0, t.slots.length]], slotRows: forgedNodeRows })),
    new RegExp(`SEC_LK2_VARINT5_SLOTS nodeIdOffset ${payloadOffset} disagrees with parsed frame offset ${t.slots[1].nodeIdOffset}`),
  );

  const forgedDecoded = {
    ...decoded,
    frames: decoded.frames.map((f) => ({ ...f, slots: f.slots.map((s) => ({ ...s })) })),
  };
  forgedDecoded.frames[0].slots[1].parentIdOffset = payloadOffset;
  assert.throws(
    () => instantiatePrebakedLk2Frame(forgedDecoded, 0, { nodeBaseId: 500, frameId: 3, viewport: VIEWPORT }),
    new RegExp(`parentIdOffset ${payloadOffset} disagrees with parsed frame offset ${t.slots[1].parentIdOffset}`),
  );
  const forgedDecodedNode = {
    ...decoded,
    frames: decoded.frames.map((f) => ({ ...f, slots: f.slots.map((s) => ({ ...s })) })),
  };
  forgedDecodedNode.frames[0].slots[1].nodeIdOffset = payloadOffset;
  assert.throws(
    () => instantiatePrebakedLk2Frame(forgedDecodedNode, 0, { nodeBaseId: 500 }),
    new RegExp(`nodeIdOffset ${payloadOffset} disagrees with parsed frame offset ${t.slots[1].nodeIdOffset}`),
  );

  const forgedEncode = plainRows(t);
  forgedEncode[1].parentIdOffset = payloadOffset;
  assert.throws(
    () => encodeLk2Sections([{ bytes: t.bytes, slots: forgedEncode }]),
    new RegExp(`parentIdOffset ${payloadOffset} disagrees with parsed frame offset ${t.slots[1].parentIdOffset}`),
  );
  assert.doesNotThrow(() => encodeLk2Sections([{ bytes: t.bytes, slots: plainRows(t) }]));

  const goodOut = instantiatePrebakedLk2Frame(decoded, 0, { nodeBaseId: 500, frameId: 3, viewport: VIEWPORT });
  assert.equal(validateLk2Header(goodOut).frameId, 3);
});

test('recheck: encodeLk2Sections rejects empty frame bytes and root encodeRootParentSlot payloads', () => {
  assert.throws(
    () => encodeLk2Sections([{ bytes: new Uint8Array(0), slots: [] }]),
    /empty LK2 bytes/,
  );

  const single = makeTemplate([{ parentLocalIndex: null, order: 0, tag: 'div', style: STYLE_A, textBundle: EMPTY_TEXT }]);
  const nodeIdOffset = single.slots[0].nodeIdOffset;
  const parentOffset = single.treeKeyMeta.byteOffset + single.treeKeyMeta.byteLength + 8;
  assert.ok(parentOffset >= 32 && parentOffset + 5 <= single.bytes.byteLength);
  assert.ok(parentOffset + 5 <= nodeIdOffset || parentOffset >= nodeIdOffset + 5);
  assert.throws(
    () => encodeLk2Sections([{
      bytes: single.bytes,
      slots: [{ localIndex: 0, nodeIdOffset, localParentIndex: -1, parentIdOffset: parentOffset, encodeRootParentSlot: true }],
    }]),
    new RegExp(`root slot parentIdOffset ${parentOffset} must be -1`),
  );
});

test('recheck: mergeLk2IntoAir1 rejects duplicate or missing LK2 section triples', () => {
  const t = makeTemplate();
  const encoded = encodeLk2Sections([{ bytes: t.bytes, slots: plainRows(t) }]);
  const base = openContainer(compileAir1Package({
    templates: [{ templateSourceId: 'a:1:1', variantKey: 'default', templateId: 1, slots: [{ name: 's', kind: 'state', byteOffset: 0, targetType: 'u32' }] }],
    drawPlan: [],
  }));

  assert.throws(
    () => mergeLk2IntoAir1(base.bytes, [encoded.sections[0], encoded.sections[1]]),
    /encodeLk2Sections output/,
  );
  assert.throws(
    () => mergeLk2IntoAir1(base.bytes, [encoded.sections[0], encoded.sections[0], encoded.sections[1]]),
    /duplicate LK2 section|missing required LK2 section/,
  );
  assert.throws(
    () => mergeLk2IntoAir1(base.bytes, [encoded.sections[0], encoded.sections[1], { ...encoded.sections[2], sectionType: 0x0014 }]),
    /unexpected sectionType/,
  );
  const merged = mergeLk2IntoAir1(base.bytes, encoded);
  assert.equal(decodeLk2Sections(merged).frameCount, 1);
});

test('recheck: rootOrderStart must be a valid single-byte root order base and never wraps or skips', () => {
  const t = makeTemplate([
    { parentLocalIndex: null, order: 0, tag: 'div', style: STYLE_A, textBundle: EMPTY_TEXT },
    { parentLocalIndex: null, order: 1, tag: 'section', style: STYLE_B, textBundle: EMPTY_TEXT },
  ]);
  const src = { frames: [{ bytes: t.bytes, slots: t.slots }] };
  for (const bad of [-1, 1.5, NaN, 128, 200]) {
    assert.throws(
      () => instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', rootOrderStart: bad }),
      /rootOrderStart must be an integer in \[0, 127\]/,
      `rootOrderStart ${String(bad)} must be rejected`,
    );
  }
  assert.throws(
    () => instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', rootOrderStart: 127 }),
    /root order 128/,
  );
  const ok = instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', rootOrderStart: 5 });
  const layoutOk = parseSelfContainedDeltaTemplateLayout(ok);
  assert.deepEqual(layoutOk.nodeOrderOffsets.slice(0, 2).map((off) => ok[off]), [5, 6]);

  const single = makeTemplate([{ parentLocalIndex: null, order: 0, tag: 'div', style: STYLE_A, textBundle: EMPTY_TEXT }]);
  const ok127 = instantiateLk2TemplateForSession({ frames: [{ bytes: single.bytes, slots: single.slots }] }, 0, { poolTreeKey: 'ir:l2:0', rootOrderStart: 127 });
  assert.equal(parseSelfContainedDeltaTemplateLayout(ok127).nodeOrderOffsets.map((off) => ok127[off])[0], 127);
});

test('recheck: instantiate frameId/viewport validation rejects coercion and non-finite values', () => {
  const t = makeTemplate();
  const src = { frames: [{ bytes: t.bytes, slots: t.slots }] };
  for (const bad of [-1, 1.5, NaN, null, 0x100000000, '3']) {
    assert.throws(
      () => instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', frameId: bad }),
      /frameId must be a u32 integer/,
      `frameId ${String(bad)} must be rejected`,
    );
  }
  for (const badViewport of [
    { width: NaN, height: 1, dpr: 1 },
    { width: Infinity, height: 1, dpr: 1 },
    { width: 1, height: 1, dpr: 0 },
    { width: 1, height: 1 },
    { width: -1, height: 1, dpr: 1 },
    { width: 1e39, height: 1, dpr: 1 },
  ]) {
    assert.throws(
      () => instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', viewport: badViewport }),
      /viewport/,
      `viewport ${JSON.stringify(badViewport)} must be rejected`,
    );
  }
  const ok = instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', frameId: 0, viewport: { width: 320, height: 240, dpr: 2 } });
  const header = validateLk2Header(ok);
  assert.equal(header.frameId, 0);
  assert.deepEqual(header.viewport, { width: 320, height: 240, dpr: 2, w: 320, h: 240 });

  const decoded = decodeLk2Sections(goodAir1For(t));
  for (const bad of [-5, null, 1.5, 0x100000000]) {
    assert.throws(
      () => instantiatePrebakedLk2Frame(decoded, 0, { nodeBaseId: 100, frameId: bad }),
      /frameId must be a u32 integer/,
    );
  }
  const out0 = instantiatePrebakedLk2Frame(decoded, 0, { nodeBaseId: 100, frameId: 0 });
  assert.equal(validateLk2Header(out0).frameId, 0);
  for (const badViewport of [{ width: NaN, height: 1, dpr: 1 }, { width: 1, height: 1, dpr: 0 }]) {
    assert.throws(
      () => instantiatePrebakedLk2Frame(decoded, 0, { nodeBaseId: 100, viewport: badViewport }),
      /viewport/,
    );
  }
});

test('recheck: planTemplateBake preserves normalized viewport aliases in frame descriptor', () => {
  const plan = planTemplateBake({
    templateSourceId: 'fixture/viewport-alias:1:1',
    gameId: 'fixture',
    frameIndex: 0,
    viewport: { w: 390, h: 844, dpr: 1 },
    nodes: [{ parentLocalIndex: null, tag: 'div' }],
    layouts: [{ style: STYLE_A, textBundle: EMPTY_TEXT, text: '' }],
  }, {});
  assert.deepEqual(plan.frame.viewport, { width: 390, height: 844, dpr: 1 });
  assert.deepEqual(plan.prebake.viewport, { width: 390, height: 844, dpr: 1 });
});

test('recheck: targetParentNodeId colliding with rebased node id range is rejected', () => {
  const t = makeTemplate();
  const src = { frames: [{ bytes: t.bytes, slots: t.slots }] };
  assert.throws(
    () => instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', targetParentNodeId: 1 }),
    /targetParentNodeId 1 collides with the template's rebased node id range \[1, 3\]/,
  );
  assert.throws(
    () => instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', nodeIdBase: 500, targetParentNodeId: 500 }),
    /collides.*\[500, 502\]/,
  );
  assert.throws(
    () => instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', nodeIdBase: 500, targetParentNodeId: 502 }),
    /collides.*\[500, 502\]/,
  );
  const ok = instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', nodeIdBase: 500, targetParentNodeId: 1 });
  const layoutOk = parseSelfContainedDeltaTemplateLayout(ok);
  assert.deepEqual(layoutOk.rootParentSlotOffsets.map((off) => readVarint5(ok, off)), [1]);
  assert.equal(readVarint5(ok, layoutOk.slots[0].nodeIdOffset), 500);

  const sentinel = instantiateLk2TemplateForSession(src, 0, { poolTreeKey: 'ir:l2:0', nodeIdBase: 500, targetParentNodeId: ROOT_SENTINEL });
  const layoutSentinel = parseSelfContainedDeltaTemplateLayout(sentinel);
  assert.deepEqual(layoutSentinel.rootParentSlotOffsets.map((off) => readVarint5(sentinel, off)), [ROOT_SENTINEL]);

  assert.throws(
    () => buildLk2SessionDeltaPayload(src, 0, { poolTreeKey: 'ir:l2:0', targetParentNodeId: 1 }),
    /collides.*\[1, 3\]/,
  );
  const payloadOk = buildLk2SessionDeltaPayload(src, 0, { poolTreeKey: 'ir:l2:0', nodeIdBase: 500, targetParentNodeId: 1 });
  assert.equal(payloadOk.payload.ops.find((op) => op.op === 'InsertNode').record.parentId, 1);
});

test('recheck: unused style/text definitions remain usable in session payload builder', () => {
  const frame = buildCustomFrame({ extraStyleDefs: 1, extraTextDefs: 1 });
  const layout = parseSelfContainedDeltaTemplateLayout(frame);
  assert.equal(layout.styleCount, 2);
  assert.equal(layout.textCount, 2);
  const { payload, meta } = buildLk2SessionDeltaPayload({ frames: [{ bytes: frame, slots: layout.slots }] }, 0, { poolTreeKey: 'ir:l2:0' });
  assert.deepEqual(payload.ops.filter((op) => op.op === 'UpsertStyle').map((op) => op.styleId), [1, 2]);
  assert.deepEqual(payload.ops.filter((op) => op.op === 'UpsertText').map((op) => op.textId), [1, 2]);
  const inserts = payload.ops.filter((op) => op.op === 'InsertNode');
  assert.deepEqual(inserts.map((op) => [op.record.styleId, op.record.textRef]), [[1, 1], [1, 1]]);
  assert.equal(meta.styleCount, 2);
  assert.equal(meta.textCount, 2);
});

test('recheck: typed style record parsing rejects out-of-range/unsorted indices, bad revision, non-finite values and duplicate extras', () => {
  const parseWithStyle = (record) => parseSelfContainedDeltaTemplateLayout(buildCustomFrame({ styleRecord: record }));
  assert.throws(
    () => parseWithStyle(buildStyleRecord({ knownFields: [{ index: 999, tag: 'null', value: null }] })),
    /typed style field index 999 out of range/,
  );
  assert.throws(
    () => parseWithStyle(buildStyleRecord({ rev: 3, knownFields: [{ index: 3, tag: 'null', value: null }] })),
    /schema_rev 3/,
  );
  assert.throws(
    () => parseWithStyle(buildStyleRecord({ knownFields: [{ index: 3, tag: 'number', value: NaN }] })),
    /non-finite/,
  );
  assert.throws(
    () => parseWithStyle(buildStyleRecord({ knownFields: [{ index: 3, tag: 'null', value: null }, { index: 2, tag: 'null', value: null }] })),
    /not strictly ascending/,
  );
  assert.throws(
    () => parseWithStyle(buildStyleRecord({ extras: [{ key: 'foo', tag: 'null', value: null }, { key: 'foo', tag: 'null', value: null }] })),
    /duplicate extra key/,
  );
});

test('recheck: tree_key patch without lengthPrefixOffset cannot overwrite payload bytes', () => {
  const t = makeTemplate();
  const layout = parseSelfContainedDeltaTemplateLayout(t.bytes);
  const payloadOffset = layout.textDefinitions[0].byteOffset + 40;
  assert.ok(payloadOffset + 7 <= t.bytes.byteLength);
  assert.notEqual(payloadOffset, t.treeKeyMeta.byteOffset);

  const bytes = t.bytes.slice();
  const original = t.bytes.slice();
  assert.throws(
    () => patchTemplateTreeKeyInPlace(bytes, 'ir:l2:0', { byteOffset: payloadOffset, byteLength: 7 }),
    /does not match parsed LK2 header tree_key/,
  );
  assert.deepEqual(bytes, original);

  const okBytes = t.bytes.slice();
  patchTemplateTreeKeyInPlace(okBytes, 'ir:l2:0', { byteOffset: t.treeKeyMeta.byteOffset, byteLength: t.treeKeyMeta.byteLength });
  assert.equal(validateLk2Header(okBytes).treeKey, 'ir:l2:0');
});

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// 合并基线 66530ce 已存在的 staging 缺口：intrinsic-width-proof.mjs 含 `node:` 文本（对象键/注释），
// 无法通过 staging 的 node: 守卫，属独立的既有基线问题，不在 M205 引入范围内。
const BASELINE_REMOTE_STAGING_GAPS = [
  'tools/compiler/intrinsic-width-proof.mjs',
  'tools/css-state-compiler/selector-ast.mjs',
  'tools/css-state-compiler/state-conditions.mjs',
];

function relativeImportClosure(entryRel) {
  const visited = new Set();
  const queue = [entryRel];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);
    const src = readFileSync(path.join(AUDIT_ROOT, cur), 'utf8');
    const importRe = /(?:import|export)\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const spec = m[1];
      if (spec.startsWith('.')) queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(cur), spec)));
    }
  }
  return visited;
}

test('recheck: remote verification staging list covers bake-lk2.mjs transitive import closure', () => {
  const staged = new Set(REMOTE_STAGING_SRC_FILES);
  assert.equal(staged.size, REMOTE_STAGING_SRC_FILES.length, 'staging list must not contain duplicates');

  for (const rel of staged) {
    const raw = readFileSync(path.join(AUDIT_ROOT, rel), 'utf8');
    assert.equal(raw.includes('\r'), false, `staged source ${rel} must be LF only`);
    assert.equal(raw.includes('node:'), false, `staged source ${rel} must pass the CLI node: guard`);
  }

  const closure = relativeImportClosure('tools/lk2-baker/bake-lk2.mjs');
  assert.ok(closure.has('tools/lk2-baker/lk2-delta-layout.mjs'), 'shared delta layout module must be part of the runtime closure');
  assert.ok(staged.has('tools/lk2-baker/lk2-delta-layout.mjs'), 'staging list must include the shared delta layout module');

  const missing = [...closure].filter((rel) => !staged.has(rel)).sort();
  assert.deepEqual(missing, [...BASELINE_REMOTE_STAGING_GAPS].sort(), 'staging list must cover the bake-lk2.mjs relative import closure except documented pre-existing baseline gaps');
});
