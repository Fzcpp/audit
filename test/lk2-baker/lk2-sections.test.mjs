import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readVarint5, writeVarint5At } from '../../src/ir/bytes.mjs';
import { buildContainer, openContainer } from '../../src/ir/container.mjs';
import { ROOT_SENTINEL, patchNodeIds } from '../../src/ir/lk2-patch.mjs';
import {
  SEC_LK2_FRAME_DIR,
  SEC_LK2_TEMPLATES,
  SEC_LK2_VARINT5_SLOTS,
  U32_NONE,
  compileAir1Package,
} from '../../tools/compiler/compile-templates.mjs';
import {
  LK2_SECTION_SCHEMAS,
  decodeKernelVarint,
  decodeLk2Sections,
  decodeVarint5Slot,
  encodeLk2Sections,
  encodeVarint5Slot,
  instantiatePrebakedLk2Frame,
  mergeLk2IntoAir1,
} from '../../tools/lk2-baker/lk2-sections.mjs';
import { buildSelfContainedDeltaTemplate } from '../../tools/lk2-baker/lk2-template-plan.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BAKER_DIR = path.join(AUDIT_ROOT, 'tools', 'lk2-baker');

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const SAMPLE_STYLE = { display: 'block', width: '120px', height: '40px' };
const SAMPLE_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function makeSampleTemplateFrame(treeKey = 't:sample') {
  return buildSelfContainedDeltaTemplate({
    viewport: VIEWPORT,
    treeKey,
    frameId: 3,
    nodes: [
      { parentLocalIndex: null, order: 0, tag: 'div', style: SAMPLE_STYLE, textBundle: SAMPLE_TEXT },
      { parentLocalIndex: 0, order: 0, tag: 'span', style: { display: 'block', width: '40px', height: '10px' }, textBundle: SAMPLE_TEXT },
      { parentLocalIndex: 0, order: 1, tag: 'b', style: SAMPLE_STYLE, textBundle: SAMPLE_TEXT },
    ],
  });
}

test('varint5 round-trips all required boundaries and matches 5-byte LEB128 byte layout', () => {
  const boundaries = [0, 1, 127, 128, 255, 16383, 16384, 65535, 65536, 2 ** 20, 2 ** 21 - 1, 2 ** 21, 2 ** 28 - 1, 2 ** 28, 0xfffffff, 0xffffffff];
  for (const v of boundaries) {
    const enc = encodeVarint5Slot(v);
    assert.equal(enc.byteLength, 5, `encoded length must be exactly 5 bytes for ${v}`);
    assert.equal(decodeVarint5Slot(enc, 0), v);
    assert.equal(readVarint5(enc, 0), v);
    const kernel = decodeKernelVarint(enc, 0);
    assert.equal(kernel.value, v, `v2.rs Reader::varint semantics value for ${v}`);
    assert.equal(kernel.nextOffset, 5, `5-byte padded slot advances reader by 5 bytes for ${v}`);
    assert.equal(kernel.bytesRead, 5);

    // Every non-last byte has continuation bit set, 5th byte has no continuation bit and <= 0x0F.
    for (let i = 0; i < 4; i += 1) assert.equal(enc[i] & 0x80, 0x80, `byte ${i} continuation bit`);
    assert.equal(enc[4] & 0x80, 0, '5th byte continuation clear');
    assert.ok(enc[4] <= 0x0f, '5th byte <= 0x0F');

    const buf = new Uint8Array(16).fill(0x5a);
    writeVarint5At(buf, 3, v);
    assert.deepEqual(buf.subarray(3, 8), enc);
    assert.equal(buf[2], 0x5a);
    assert.equal(buf[8], 0x5a);
  }

  assert.deepEqual(Array.from(encodeVarint5Slot(0)), [0x80, 0x80, 0x80, 0x80, 0x00]);
  assert.deepEqual(Array.from(encodeVarint5Slot(1)), [0x81, 0x80, 0x80, 0x80, 0x00]);
  assert.deepEqual(Array.from(encodeVarint5Slot(127)), [0xff, 0x80, 0x80, 0x80, 0x00]);
  assert.deepEqual(Array.from(encodeVarint5Slot(128)), [0x80, 0x81, 0x80, 0x80, 0x00]);
  assert.deepEqual(Array.from(encodeVarint5Slot(65535)), [0xff, 0xff, 0x83, 0x80, 0x00]);
  assert.deepEqual(Array.from(encodeVarint5Slot(2 ** 20)), [0x80, 0x80, 0xc0, 0x80, 0x00]);
});

test('varint5 encoding rule rejects negative offsets and non-u32 values (u32 wire type)', () => {
  for (const bad of [-1, -5, -0x80000000, 0x100000000, 1.5, NaN, Infinity, '12', null, undefined]) {
    assert.throws(() => encodeVarint5Slot(bad), RangeError);
  }
  assert.throws(() => decodeVarint5Slot(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x10), 0), /overflow/);
  assert.throws(() => decodeVarint5Slot(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80), 0), /unterminated|overflow/);
  assert.throws(() => decodeVarint5Slot(Uint8Array.of(1, 2, 3), 0), RangeError);
  assert.throws(() => decodeVarint5Slot(Uint8Array.of(1, 2, 3, 4, 5), -1), RangeError);

  // Kernel Reader::varint accepts non-shortest termination early (v2.rs allows early byte & 0x80 == 0).
  assert.deepEqual(decodeKernelVarint(Uint8Array.of(0xac, 0x02, 0x00, 0x00), 0), { value: 300, nextOffset: 2, bytesRead: 2 });
});

test('LK2 section schemas match docs/02 §8.4 and compiler exported SEC_* constants', () => {
  assert.equal(SEC_LK2_TEMPLATES, 0x0011);
  assert.equal(SEC_LK2_FRAME_DIR, 0x0012);
  assert.equal(SEC_LK2_VARINT5_SLOTS, 0x0013);

  assert.equal(LK2_SECTION_SCHEMAS.SEC_LK2_TEMPLATES.type ?? LK2_SECTION_SCHEMAS.SEC_LK2_TEMPLATES.sectionType, SEC_LK2_TEMPLATES);
  assert.equal(LK2_SECTION_SCHEMAS.SEC_LK2_TEMPLATES.elementStride, 1);
  assert.equal(LK2_SECTION_SCHEMAS.SEC_LK2_TEMPLATES.view, 'viewU8');

  assert.equal(LK2_SECTION_SCHEMAS.SEC_LK2_FRAME_DIR.elementStride, 16);
  assert.equal(LK2_SECTION_SCHEMAS.SEC_LK2_FRAME_DIR.view, 'viewU32');
  assert.deepEqual(LK2_SECTION_SCHEMAS.SEC_LK2_FRAME_DIR.fields, ['lk2ByteOffsetInSection', 'lk2ByteLength', 'firstSlotIndex', 'slotCount']);

  assert.equal(LK2_SECTION_SCHEMAS.SEC_LK2_VARINT5_SLOTS.elementStride, 16);
  assert.equal(LK2_SECTION_SCHEMAS.SEC_LK2_VARINT5_SLOTS.view, 'viewI32');
  assert.deepEqual(LK2_SECTION_SCHEMAS.SEC_LK2_VARINT5_SLOTS.fields, ['nodeIdOffset', 'localIndex', 'localParentIndex', 'parentIdOffset']);
});

test('encodeLk2Sections + decodeLk2Sections round-trip strides, alignments, slot records and varint5 boundaries', () => {
  const t1 = makeSampleTemplateFrame('t:1');
  const t2 = buildSelfContainedDeltaTemplate({
    viewport: VIEWPORT,
    treeKey: 't:2',
    frameId: 5,
    nodes: [{ parentLocalIndex: null, order: 0, tag: 'section', style: { display: 'flex', width: '33px' }, textBundle: SAMPLE_TEXT }],
  });
  const toRows = (tpl) => tpl.slots.map((s) => ({
    localIndex: s.localIndex,
    nodeIdOffset: s.nodeIdOffset,
    localParentIndex: s.localParentIndex,
    parentIdOffset: s.localParentIndex === null ? -1 : s.parentIdOffset,
    isRoot: s.localParentIndex === null,
  }));

  const encoded = encodeLk2Sections([
    { bytes: t1.bytes, slots: toRows(t1) },
    { bytes: t2.bytes, slots: toRows(t2) },
  ]);

  assert.equal(encoded.frameCount, 2);
  assert.equal(encoded.totalSlotCount, 4);
  assert.deepEqual(encoded.frameDirRows[0], [0, t1.bytes.byteLength, 0, 3]);
  assert.deepEqual(encoded.frameDirRows[1], [t1.bytes.byteLength, t2.bytes.byteLength, 3, 1]);
  assert.equal(encoded.templatesBytes.byteLength, t1.bytes.byteLength + t2.bytes.byteLength);

  const baseAb = compileAir1Package({
    templates: [{
      templateSourceId: 'src/test.ts:1:1',
      variantKey: 'default',
      templateId: 11,
      nodes: [{ parentLocalIndex: null, tag: 'div', staticClasses: ['x'] }],
      slots: [{ name: 's0', kind: 'state', targetType: 'u32', byteOffset: 0 }],
    }],
    drawPlan: [],
  });
  const merged = mergeLk2IntoAir1(baseAb, encoded);
  const container = openContainer(new Uint8Array(merged));

  assert.equal(container.magic, 'AIR1');
  assert.equal(container.flags & 0x02, 0x02);
  assert.equal(container.schemaHash >>> 0, openContainer(baseAb).schemaHash >>> 0);

  const tplSec = container.sectionByType(SEC_LK2_TEMPLATES);
  const dirSec = container.sectionByType(SEC_LK2_FRAME_DIR);
  const slotSec = container.sectionByType(SEC_LK2_VARINT5_SLOTS);
  assert.ok(tplSec && dirSec && slotSec);

  assert.equal(tplSec.elementStride, 1);
  assert.equal(dirSec.elementStride, 16);
  assert.equal(slotSec.elementStride, 16);
  assert.equal(dirSec.byteLength % 4, 0);
  assert.equal(slotSec.byteLength % 4, 0);
  assert.equal(dirSec.byteOffset % 4, 0);
  assert.equal(slotSec.byteOffset % 4, 0);
  assert.equal(tplSec.byteOffset % 4, 0);
  assert.equal(dirSec.byteLength, dirSec.elementCount * 16);
  assert.equal(slotSec.byteLength, slotSec.elementCount * 16);

  const u32 = container.viewU32(dirSec.index);
  assert.equal(u32.length, 8);
  assert.deepEqual(Array.from(u32), [0, t1.bytes.byteLength, 0, 3, t1.bytes.byteLength, t2.bytes.byteLength, 3, 1]);
  const i32 = container.viewI32(slotSec.index);
  assert.equal(i32.length, 16);
  assert.equal(i32[2], -1);
  assert.equal(i32[3], -1);
  assert.equal(i32[6], 0);
  assert.ok(i32[7] >= 0);

  const decoded = decodeLk2Sections(container);
  assert.equal(decoded.frameCount, 2);
  assert.deepEqual(decoded.frames[1].bytes, t2.bytes);
  assert.deepEqual(decoded.frames[0].slots.map((s) => [s.nodeIdOffset, s.localIndex, s.localParentIndex, s.parentIdOffset]),
    encoded.slotRows.slice(0, 3));
  assert.deepEqual(decoded.frames[1].slots.map((s) => [s.nodeIdOffset, s.localIndex, s.localParentIndex, s.parentIdOffset]),
    encoded.slotRows.slice(3, 4));

  const viaPatchNodeIds = instantiatePrebakedLk2Frame(decoded, 0, { nodeBaseId: 500, frameId: 99, viewport: VIEWPORT });
  const viaDirectWrite = new Uint8Array(decoded.frames[0].bytes);
  for (let si = 0; si < decoded.frames[0].slotCount; si += 1) {
    const rowBase = (decoded.frames[0].firstSlotIndex + si) * 4;
    const nodeOff = i32[rowBase];
    const localIdx = i32[rowBase + 1];
    writeVarint5At(viaDirectWrite, nodeOff, 500 + localIdx);
    const parentOff = i32[rowBase + 3];
    const localParent = i32[rowBase + 2];
    if (parentOff !== -1) writeVarint5At(viaDirectWrite, parentOff, localParent === -1 ? ROOT_SENTINEL : 500 + localParent);
  }
  viaDirectWrite.set(viaPatchNodeIds.subarray(8, 12), 8);
  assert.deepEqual(viaDirectWrite, viaPatchNodeIds, 'patchNodeIds and direct writes from SEC_LK2_VARINT5_SLOTS viewI32 are byte-identical');
});

test('decodeLk2Sections rejects bad strides, out-of-range frames, overlapping slots and orphan slot rows', () => {
  const t = makeSampleTemplateFrame('t:neg');
  const baseAb = compileAir1Package({
    templates: [{ templateSourceId: 'a:1:1', variantKey: 'default', templateId: 1, slots: [{ name: 's', kind: 'state', byteOffset: 0, targetType: 'u32' }] }],
    drawPlan: [],
  });
  const baseContainer = openContainer(baseAb);
  const baseSections = baseContainer.sections.map((s) => ({
    sectionType: s.sectionType,
    flags: s.flags,
    elementStride: s.elementStride,
    elementCount: s.elementCount,
    bytes: baseContainer.viewU8(s.index).slice(),
  }));

  const buildWith = (mutate) => {
    const enc = encodeLk2Sections([{ bytes: t.bytes, slots: t.slots.map((s) => ({
      localIndex: s.localIndex,
      nodeIdOffset: s.nodeIdOffset,
      localParentIndex: s.localParentIndex,
      parentIdOffset: s.localParentIndex === null ? -1 : s.parentIdOffset,
    })) }]);
    const rows = {
      tplBytes: enc.templatesBytes.slice(),
      dirRows: enc.frameDirRows.map((r) => r.slice()),
      slotRows: enc.slotRows.map((r) => r.slice()),
      dirStride: 16,
      slotStride: 16,
      tplStride: 1,
    };
    mutate(rows);
    const dirU32 = new Uint32Array(Math.max(1, rows.dirRows.length * 4));
    rows.dirRows.forEach((r, i) => dirU32.set(r, i * 4));
    const slotI32 = new Int32Array(Math.max(1, rows.slotRows.length * 4));
    rows.slotRows.forEach((r, i) => slotI32.set(r, i * 4));
    const extra = [
      { sectionType: SEC_LK2_TEMPLATES, flags: 0, elementStride: rows.tplStride, elementCount: rows.tplBytes.byteLength, bytes: rows.tplBytes },
      { sectionType: SEC_LK2_FRAME_DIR, flags: 0, elementStride: rows.dirStride, elementCount: rows.dirRows.length, bytes: new Uint8Array(dirU32.buffer, 0, rows.dirRows.length * 16).slice() },
      { sectionType: SEC_LK2_VARINT5_SLOTS, flags: 0, elementStride: rows.slotStride, elementCount: rows.slotRows.length, bytes: new Uint8Array(slotI32.buffer, 0, rows.slotRows.length * 16).slice() },
    ];
    const all = [...baseSections, ...extra].sort((a, b) => a.sectionType - b.sectionType);
    // 本用例专门构造 stride 与目录/字节不一致的坏包喂给 decodeLk2Sections 拒绝层，须显式放行 buildContainer 默认强校验
    return new Uint8Array(buildContainer({ allowInconsistentStrideCount: true, sections: all, schemaHash: baseContainer.schemaHash })).buffer;
  };

  assert.throws(() => decodeLk2Sections(buildWith((r) => { r.dirStride = 32; })), /stride/);
  assert.throws(() => decodeLk2Sections(buildWith((r) => { r.slotStride = 8; })), /stride/);
  assert.throws(() => decodeLk2Sections(buildWith((r) => { r.dirRows[0][0] = r.tplBytes.byteLength - 10; })), /exceeds SEC_LK2_TEMPLATES/);
  assert.throws(() => decodeLk2Sections(buildWith((r) => { r.dirRows[0][3] = 99; })), /slot range/);
  assert.throws(() => decodeLk2Sections(buildWith((r) => { r.slotRows[1][0] = r.slotRows[0][0]; })), /overlapping 5-byte slots/);
  assert.throws(() => decodeLk2Sections(buildWith((r) => { r.dirRows[0][2] = 1; r.dirRows[0][3] = 3; })), /slot range|unreferenced|out of bounds/);
  assert.throws(() => decodeLk2Sections(buildWith((r) => { r.dirRows[0][3] = 2; })), /unreferenced/);
  assert.throws(() => decodeLk2Sections(buildWith((r) => { r.slotRows[1][2] = 2; })), /localParentIndex/);
});


test('bake-lk2.mjs transitive import closure is browser-safe (0 node:* imports, LF-only, no dynamic code)', () => {
  const files = readdirSync(BAKER_DIR).filter((f) => f.endsWith('.mjs')).sort();
  assert.ok(files.includes('bake-lk2.mjs'));
  for (const name of files) {
    const raw = readFileSync(path.join(BAKER_DIR, name), 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must use LF only`);
  }

  const entry = path.join(BAKER_DIR, 'bake-lk2.mjs');
  const visited = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);
    const src = readFileSync(cur, 'utf8');
    assert.equal(/from\s+['"]node:/.test(src) || /import\(\s*['"]node:/.test(src) || /require\(\s*['"]node:/.test(src), false, `transitive runtime file ${path.relative(AUDIT_ROOT, cur)} must not import node:*`);
    assert.equal(src.includes('eval('), false);
    assert.equal(src.includes(['new ', 'Function'].join('')), false);
    const importRe = /(?:import|export)\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const spec = m[1];
      assert.equal(spec.startsWith('node:'), false);
      if (spec.startsWith('.')) queue.push(path.resolve(path.dirname(cur), spec));
    }
  }
  assert.ok(visited.size >= 10, `expected substantive runtime closure, got ${visited.size} files`);
  assert.ok(visited.has(path.join(AUDIT_ROOT, 'tools', 'lk2-baker', 'lk2-instantiate.mjs')));

  // Offline-only Node tool explicitly marked as such at file head.
  const offlineToolHead = readFileSync(path.join(BAKER_DIR, 'style-resolver.mjs'), 'utf8').split('\n')[0];
  assert.ok(offlineToolHead.includes('离线 Node 工具，不进入浏览器运行时'));
});

test('committed prebaked reports and .air1 binaries exist and decode consistently', () => {
  const reportDir = path.join(AUDIT_ROOT, 'reports', 'lk2-prebake');
  const manifest = JSON.parse(readFileSync(path.join(reportDir, 'manifest.json'), 'utf8').replace(/\r\n?/g, '\n'));
  assert.equal(manifest.pass, true);
  assert.equal(manifest.totals.templateCount, 45);
  assert.ok(manifest.binaries.length >= 5);
  for (const b of manifest.binaries) {
    const bytes = readFileSync(path.join(reportDir, b.file));
    assert.equal(statSync(path.join(reportDir, b.file)).size, b.byteLength);
    const c = openContainer(new Uint8Array(bytes));
    const dec = decodeLk2Sections(c);
    assert.equal(dec.frameCount, b.lk2FrameCount);
    assert.equal(dec.totalSlotCount, b.lk2SlotRowCount);
    assert.equal(b.pass, true);
  }
  assert.equal(U32_NONE, 0xffffffff);
});
