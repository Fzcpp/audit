import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTORY_ENTRY_SIZE,
  FIXED_HEADER_SIZE,
  HEADER_OFFSETS,
  getString,
} from '../../src/ir/container.mjs';
import {
  SEC_SLOTS,
  SEC_SLOT_META_EXT,
  SEC_STATE_META_EXT,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_TEMPLATE_EXT,
  buildTemplatePackage,
  isValidPackage,
  openTemplatePackage,
  validatePackage,
} from '../../src/ir-loader/index.mjs';

function buildCleanPackage(extra = {}) {
  return buildTemplatePackage({
    schemaHash: 0x11223344,
    engineHash: 0x55667788,
    templates: [
      {
        templateKeyU32: 101,
        nodeCount: 4,
        defaultBytes: {
          f32: [1, 2, 3, 4, 5, 6, 7, 8],
          u32: [10, 20, 30, 40],
          u16: [1, 2, 3, 4],
          u8: [1, 2, 3, 4],
        },
        slots: [
          { name: '标题A', type: 'text', targetType: 'u32', byteOffset: 0 },
          { name: '比例B', type: 'progress', targetType: 'f32', byteOffset: 4, min: 0, max: 1 },
        ],
        states: [
          { stateId: 1, patches: [[0, 'f32', 2.5], [4, 'u32', 99]] },
          { stateId: 2, patches: [[4, 'f32', 5.5]] },
        ],
      },
      {
        templateKeyU32: 202,
        nodeCount: 2,
        defaultBytes: { f32: [3, 4, 5, 6], u32: [7, 8] },
        slots: [{ name: '图标C', type: 'image', targetType: 'u32', byteOffset: 0 }],
        states: [{ stateId: 1, patches: [[0, 'f32', 8.25]] }],
      },
    ],
    ...extra,
  });
}

function dirInfo(bytes, sectionType) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sectionCount = dv.getUint16(HEADER_OFFSETS.sectionCount, true);
  for (let i = 0; i < sectionCount; i += 1) {
    const pos = FIXED_HEADER_SIZE + i * DIRECTORY_ENTRY_SIZE;
    if (dv.getUint16(pos, true) === sectionType) {
      return {
        dirPos: pos,
        byteOffset: dv.getUint32(pos + 12, true),
        byteLength: dv.getUint32(pos + 16, true),
        elementStride: dv.getUint32(pos + 4, true),
        elementCount: dv.getUint32(pos + 8, true),
      };
    }
  }
  throw new Error(`sectionType ${sectionType} not found in test package`);
}

function cloneBytes(bytes) {
  return new Uint8Array(bytes).slice();
}

function assertRejectedEverywhere(bad, pattern, label) {
  assert.throws(() => validatePackage(bad), pattern, `${label}: validatePackage should reject`);
  assert.throws(() => openTemplatePackage(bad), pattern, `${label}: openTemplatePackage should reject`);
  assert.throws(() => openTemplatePackage(bad, { templateIndex: 1 }), pattern, `${label}: openTemplatePackage(1) should reject`);
  assert.equal(isValidPackage(bad), false, `${label}: isValidPackage should be false`);
}

test('expected schemaHash/engineHash binding rejects mismatches when header is non-zero, allows unbound header 0', () => {
  const bytes = buildCleanPackage();
  // 匹配时正常打开
  const t = openTemplatePackage(bytes, { expected: { schemaHash: 0x11223344, engineHash: 0x55667788 } });
  assert.equal(t.schemaHash, 0x11223344);
  assert.equal(t.engineHash, 0x55667788);
  assert.equal(t.sourceBuffer, bytes.buffer);

  assert.throws(
    () => openTemplatePackage(bytes, { expected: { schemaHash: 0x11223345 } }),
    /schemaHash.*mismatch/i,
  );
  assert.throws(
    () => openTemplatePackage(bytes, { expected: { schemaHash: 0x11223344, engineHash: 0x99999999 } }),
    /engineHash.*mismatch/i,
  );
  assert.throws(
    () => openTemplatePackage(bytes.buffer, { expected: { engineHash: 1 } }),
    /engineHash.*mismatch/i,
  );
  assert.throws(
    () => validatePackage(bytes, { expected: { schemaHash: 0x77777777 } }),
    /schemaHash.*mismatch/i,
  );

  // header 为 0 表示未绑定该哈希：按任务契约“若容器 header 非 0 且与期望不符抛错”允许打开
  const unbound = buildCleanPackage({ schemaHash: 0, engineHash: 0 });
  assert.doesNotThrow(() => openTemplatePackage(unbound, { expected: { schemaHash: 0x11223344, engineHash: 0x55667788 } }));

  // 篡改头部 schemaHash 字段为不符的非 0 值 → 拒绝
  const tampered = cloneBytes(bytes);
  new DataView(tampered.buffer).setUint32(HEADER_OFFSETS.schemaHash, 0xfeedface, true);
  assert.throws(() => openTemplatePackage(tampered, { expected: { schemaHash: 0x11223344 } }), /schemaHash.*mismatch/i);
  assert.throws(() => validatePackage(tampered, { expected: { schemaHash: 0x11223344 } }), /schemaHash.*mismatch/i);

  // 篡改头部 engineHash 字段 → 拒绝
  const tamperedEngine = cloneBytes(bytes);
  new DataView(tamperedEngine.buffer).setUint32(HEADER_OFFSETS.engineHash, 0x01010101, true);
  assert.throws(() => openTemplatePackage(tamperedEngine, { expected: { engineHash: 0x55667788 } }), /engineHash.*mismatch/i);

  // 不带 expected 时不做哈希绑定（仅结构校验）
  assert.doesNotThrow(() => openTemplatePackage(tamperedEngine));

  // 默认 build 写入 EXPECTED_SCHEMA_HASH 时可用运行时 EXPECTED_SCHEMA_HASH 做默认校验
});

test('validatePackage performs full precheck without mutating input bytes', () => {
  const bytes = buildCleanPackage();
  const snapshot = new Uint8Array(bytes).slice();
  const report = validatePackage(bytes);
  assert.equal(report.valid, true);
  assert.equal(report.templateCount, 2);
  assert.equal(report.slotCount, 3);
  assert.equal(report.stateCount, 3);
  assert.equal(report.schemaHash, 0x11223344);
  assert.equal(report.engineHash, 0x55667788);
  assert.deepEqual(bytes, snapshot, 'validatePackage must not mutate package bytes');

  const t0 = openTemplatePackage(bytes, { templateIndex: 0 });
  assert.equal(t0.slots[0].name, '标题A');
  assert.equal(getString(t0.stringPool, t0.slots[0].nameStringIdx), '标题A');
});

test('tampering header magic/version/sizes/alignment/overlap is rejected with clear errors', () => {
  const clean = buildCleanPackage();

  const tooShort = clean.slice(0, 12);
  assertRejectedEverywhere(tooShort, /too small/i, 'short header');

  const badMagic = cloneBytes(clean);
  badMagic[0] = 0x58;
  assertRejectedEverywhere(badMagic, /magic/i, 'bad magic');

  const badVer = cloneBytes(clean);
  new DataView(badVer.buffer).setUint16(HEADER_OFFSETS.formatVersion, 2, true);
  assertRejectedEverywhere(badVer, /formatVersion/i, 'bad formatVersion');

  const badHeaderAlign = cloneBytes(clean);
  new DataView(badHeaderAlign.buffer).setUint16(HEADER_OFFSETS.headerSize, 29, true);
  assertRejectedEverywhere(badHeaderAlign, /headerSize.*aligned|headerSize/i, 'unaligned headerSize');

  const badHeaderSmall = cloneBytes(clean);
  new DataView(badHeaderSmall.buffer).setUint16(HEADER_OFFSETS.headerSize, 24, true);
  assertRejectedEverywhere(badHeaderSmall, /headerSize/i, 'headerSize < 28');

  const badSectionCount = cloneBytes(clean);
  new DataView(badSectionCount.buffer).setUint16(HEADER_OFFSETS.sectionCount, 5000, true);
  assertRejectedEverywhere(badSectionCount, /directory|headerSize/i, 'directory exceeds headerSize');

  const badReserved = cloneBytes(clean);
  new DataView(badReserved.buffer).setUint16(HEADER_OFFSETS.reserved, 1, true);
  assertRejectedEverywhere(badReserved, /reserved/i, 'non-zero header reserved');

  const tpl = dirInfo(clean, SEC_TEMPLATES);

  const badSecOff = cloneBytes(clean);
  new DataView(badSecOff.buffer).setUint32(tpl.dirPos + 12, clean.byteLength + 1024, true);
  assertRejectedEverywhere(badSecOff, /exceeds byteLength/i, 'section byteOffset out of file');

  const badSecLen = cloneBytes(clean);
  new DataView(badSecLen.buffer).setUint32(tpl.dirPos + 16, 0xfffffff0, true);
  assertRejectedEverywhere(badSecLen, /exceeds byteLength/i, 'section byteLength out of file');

  const badSecAlign = cloneBytes(clean);
  new DataView(badSecAlign.buffer).setUint32(tpl.dirPos + 12, tpl.byteOffset + 2, true);
  assertRejectedEverywhere(badSecAlign, /4-byte aligned/i, 'section byteOffset not 4-byte aligned');

  const badOverlap = cloneBytes(clean);
  const sSec = dirInfo(clean, SEC_SLOTS);
  new DataView(badOverlap.buffer).setUint32(sSec.dirPos + 12, tpl.byteOffset + 4, true);
  assertRejectedEverywhere(badOverlap, /overlapping sections/i, 'overlapping sections');

  const badStride = cloneBytes(clean);
  new DataView(badStride.buffer).setUint32(tpl.dirPos + 4, 28, true);
  assertRejectedEverywhere(badStride, /elementStride.*expected/i, 'wrong elementStride');

  const dupType = cloneBytes(clean);
  new DataView(dupType.buffer).setUint16(sSec.dirPos, SEC_TEMPLATES, true);
  assertRejectedEverywhere(dupType, /duplicate sectionType/i, 'duplicate sectionType');
});

test('cross-reference tampering on slots, templates, strings, statePatch ops and lengths is rejected', () => {
  const clean = buildCleanPackage();
  const tpl = dirInfo(clean, SEC_TEMPLATES);
  const tplExt = dirInfo(clean, SEC_TEMPLATE_EXT);
  const slots = dirInfo(clean, SEC_SLOTS);
  const slotExt = dirInfo(clean, SEC_SLOT_META_EXT);
  const sdir = dirInfo(clean, SEC_STATE_PATCH_DIR);
  const sops = dirInfo(clean, SEC_STATE_PATCH_OPS);
  const strings = dirInfo(clean, SEC_STRINGS);
  const smeta = dirInfo(clean, SEC_STATE_META_EXT);
  const tpl0 = tpl.byteOffset;
  const tplExt0 = tplExt.byteOffset;
  const slot0 = slots.byteOffset;
  const slotExt0 = slotExt.byteOffset;
  const sdir0 = sdir.byteOffset;
  const sops0 = sops.byteOffset;
  const strings0 = strings.byteOffset;

  const cases = [];

  // 模板槽位区间越界
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(tpl0 + 24, 999, true); // firstSlotIndex
    new DataView(b.buffer).setUint32(tpl0 + 20, 10, true); // slotCount
    cases.push([b, /slot range.*out of bounds/i, 'template slotStart out of range']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(tpl0 + 20, 0xffffff00, true); // slotCount 超大
    cases.push([b, /slot range.*out of bounds/i, 'template slotCount out of range']);
  }

  // 模板 statePatch 区间越界
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(tplExt0 + 8, 0xfffff000, true); // statePatchStart
    cases.push([b, /statePatch range.*out of bounds/i, 'template statePatchStart out of range']);
  }

  // 槽位 byteOffset 越界（超出实例默认池）
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(slot0 + 8, 0x7ffffffc, true); // fieldByteOffsetInInstanceBlock
    cases.push([b, /byteOffset.*out of bounds/i, 'slot byteOffset out of pool']);
  }

  // 槽位 byteOffset 对齐错误（f32 targetType 非 4 对齐）
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(slot0 + 8, 2, true);
    cases.push([b, /not 4-byte aligned/i, 'slot byteOffset misaligned']);
  }

  // 模板 1 的 f32 默认块只有 16B（[3,4,5,6]），令其槽位 byteOffset 超过该模板块长度（但仍在全局池内不行 -> 设超模板默认块长度 12）
  {
    const b = cloneBytes(clean);
    // 模板 1 的槽位是全局 slot 2，targetType=u32；先改 targetType=f32，再改 byteOffset=20 (> 模板 1 f32 块 16B)
    const slot2 = slot0 + 2 * 32;
    const slotExt2 = slotExt0 + 2 * 20;
    new DataView(b.buffer).setUint32(slotExt2 + 4, 1, true); // targetTypeEnum = F32
    new DataView(b.buffer).setUint32(slot2 + 8, 20, true); // byteOffset=20 超模板 1 块长 16，且全局 u32 池 16B
    cases.push([b, /byteOffset.*out of bounds/i, 'template 1 slot byteOffset exceeds default block']);
  }

  // 字符串索引越界（槽位 nameStrIdx）
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(slotExt0, 0x00ffffff, true);
    cases.push([b, /string index.*out of range/i, 'slot nameStrIdx out of range']);
  }

  // 字符串索引越界（模板 templateSourceStrIdx）
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(tpl0, 0xffffffff, true);
    cases.push([b, /string index.*out of range/i, 'template templateSourceStrIdx out of range']);
  }

  // 非法 slotKind / targetType / flags
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(slot0, 99, true);
    cases.push([b, /slotKind/i, 'invalid slotKind']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(slotExt0 + 4, 99, true);
    cases.push([b, /targetType/i, 'invalid targetType']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(slot0 + 16, 0x80000000, true);
    cases.push([b, /slotFlags/i, 'unknown slotFlags']);
  }

  // statePatch ops 字节区间越界 / 对齐错误
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(sdir0, sops.byteLength + 16, true); // entryByteOffsetInPatchOps
    cases.push([b, /ops byte range.*out of bounds/i, 'statePatch ops offset out of bounds']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(sdir0 + 4, 0x7fffffff, true); // entryCount 超大
    cases.push([b, /ops byte range.*out of bounds/i, 'statePatch ops count out of bounds']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(sdir0, 4, true); // 偏移 4 落在 entry 中间（合法 4 对齐但内容非法）或者 set 2 非 4 对齐
    new DataView(b.buffer).setUint32(sdir0, 2, true);
    cases.push([b, /not 4-byte aligned/i, 'statePatch ops offset misaligned']);
  }

  // statePatch entry 内容非法：valueType 非法、NaN、高位保留字节非 0、目标偏移越界
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(sops0 + 4, 77, true); // valueType
    cases.push([b, /valueType/i, 'invalid patch valueType']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(sops0 + 8, 0x7fc00000, true); // f32 NaN
    cases.push([b, /NaN/i, 'NaN patch f32 value']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(sops0 + 12, 1, true); // entry 第 4 个 u32 保留字非 0
    cases.push([b, /reserved high value bytes/i, 'nonzero reserved entry word']);
  }
  {
    const b = cloneBytes(clean);
    // state 0 第二条 entry 是 u32 @4，篡改其 slotByteOffsetInPool 超出模板 u32 块长度 16B
    new DataView(b.buffer).setUint32(sops0 + 16 + 0, 0x100000, true);
    cases.push([b, /out of bounds/i, 'patch entry target offset out of template block']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(sdir0 + 8, 0x40, true); // dirtyClassMask 未知位
    cases.push([b, /dirtyClassMask/i, 'invalid dirtyClassMask']);
  }

  // 字符串池损坏
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(strings0 + 8, 1, true); // pool header reserved != 0
    cases.push([b, /reserved/i, 'string pool reserved nonzero']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(strings0 + 16, 0x7fffffff, true); // offsets[1] 超 unitCount
    cases.push([b, /offsets/i, 'string pool offset corrupt']);
  }

  // state meta 保留字段非 0、同模板重复 stateId
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(smeta.byteOffset + 4, 123, true);
    cases.push([b, /reserved field must be 0/i, 'state meta reserved nonzero']);
  }
  {
    const b = cloneBytes(clean);
    // 模板 0 有两个 state（id 1 与 2），把第二个 stateId 改成 1 → 重复
    new DataView(b.buffer).setUint32(smeta.byteOffset + 8, 1, true);
    cases.push([b, /duplicate stateId/i, 'duplicate stateId within template']);
  }

  // variantOfTemplateId 越界
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(tpl0 + 8, 77, true);
    cases.push([b, /variantOfTemplateId.*out of range/i, 'variantOfTemplateId out of range']);
  }

  // 默认块区间越出全局实例池
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(tplExt0 + 16, 0xfffff000, true); // f32ByteOffset
    cases.push([b, /out of bounds/i, 'default block byteOffset out of pool']);
  }

  // 模板/扩展区段记录数不一致（破坏 1:1 对应关系）
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(slotExt.dirPos + 8, slotExt.elementCount - 1, true);
    // 同时 byteLength 调成匹配新 count，使其先通过 stride 长度检查再触发跨表计数不一致
    new DataView(b.buffer).setUint32(slotExt.dirPos + 16, (slotExt.elementCount - 1) * 20, true);
    cases.push([b, /SEC_SLOT_META_EXT elementCount/i, 'slot meta ext count mismatch']);
  }
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(tplExt.dirPos + 8, tplExt.elementCount - 1, true);
    new DataView(b.buffer).setUint32(tplExt.dirPos + 16, (tplExt.elementCount - 1) * 48, true);
    cases.push([b, /SEC_TEMPLATE_EXT elementCount/i, 'template ext count mismatch']);
  }
  // 模板引用的字符串池长度被篡改（修改 encodeStringPool 池头 unitCount 使越界）
  {
    const b = cloneBytes(clean);
    new DataView(b.buffer).setUint32(strings0 + 4, 0x00ffffff, true); // unitCount 巨大 -> 总字节超 section
    cases.push([b, /out of bounds|corrupt offsets/i, 'string pool unitCount exceeds section bytes']);
  }
  // 槽位 min > max 篡改
  {
    const b = cloneBytes(clean);
    const s1Ext = slotExt0 + 1 * 20; // 槽位 1 有 min=0 max=1（HAS_MIN|HAS_MAX）
    new DataView(b.buffer).setUint32(s1Ext + 12, 0x40000000, true); // minBits = 2.0f
    new DataView(b.buffer).setUint32(s1Ext + 16, 0x3f800000, true); // maxBits = 1.0f
    cases.push([b, /min .*exceeds max/i, 'slot min greater than max']);
  }

  assert.ok(cases.length >= 28, `expected comprehensive tamper matrix, got ${cases.length}`);
  for (const [bad, pattern, label] of cases) {
    assertRejectedEverywhere(bad, pattern, label);
  }
});

test('unknown extra sections (future or M37 compiler sections) are tolerated while known sections stay strict', async () => {
  const { buildContainer, buildStringsSection } = await import('../../src/ir/container.mjs');
  const {
    SEC_ENV_BIND,
    SEC_MEDIA_VARIANTS,
    SEC_LK2_TEMPLATES,
    SEC_VAR_INDEX_DIR,
  } = await import('../../src/ir-loader/format.mjs');

  const clean = buildCleanPackage();
  const c = (await import('../../src/ir/container.mjs')).openContainer(clean);
  const existing = c.sections.map((s) => ({
    sectionType: s.sectionType,
    flags: s.flags,
    elementStride: s.elementStride,
    elementCount: s.elementCount,
    bytes: c.viewU8(s.index),
  }));
  // 追加未知未来扩展 0x0100、M37 常见 ENV_BIND(0x0001)/MEDIA_VARIANTS(0x000D)/VAR_INDEX_DIR(0x000A) 等本加载器不消费的区段
  const withExtras = buildContainer({
    schemaHash: c.schemaHash,
    engineHash: c.engineHash,
    sections: [
      ...existing,
      { sectionType: 0x0100, elementStride: 7, elementCount: 3, bytes: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21) },
      { sectionType: SEC_ENV_BIND, elementStride: 8, elementCount: 2, bytes: new Uint32Array(4) },
      { sectionType: SEC_MEDIA_VARIANTS, elementStride: 24, elementCount: 2, bytes: new Uint32Array(12) },
      { sectionType: SEC_VAR_INDEX_DIR, elementStride: 16, elementCount: 1, bytes: new Uint32Array(4) },
      // 不透明字节区段按 SEC_LK2_TEMPLATES 规范以 stride=1、count=byteLength 表达（buildContainer 默认强校验乘积一致）
      { sectionType: SEC_LK2_TEMPLATES, elementStride: 1, elementCount: 5, bytes: Uint8Array.of(1, 2, 3, 4, 5) },
    ],
  });

  assert.equal(validatePackage(withExtras).valid, true);
  const tpl = openTemplatePackage(withExtras, { templateIndex: 0 });
  assert.equal(tpl.templateKeyU32, 101);
  assert.equal(tpl.slots[0].name, '标题A');

  // 已识别必需区段即使改名成未知区段（即缺失必需区段）也严格拒绝
  const missingTpl = buildContainer([
    ...existing.filter((s) => s.sectionType !== SEC_TEMPLATES),
  ]);
  assert.throws(() => validatePackage(missingTpl), /missing required section SEC_TEMPLATES/i);
  assert.throws(() => openTemplatePackage(missingTpl), /missing required section SEC_TEMPLATES/i);
});

test('buildTemplatePackage rejects invalid logical inputs before producing bad packages', () => {
  assert.throws(() => buildTemplatePackage({ templates: [{ slots: [{ name: 'a', targetType: 'f32', byteOffset: 3 }] }] }), /aligned/i);
  assert.throws(() => buildTemplatePackage({ templates: [{ slots: [{ name: 'a', targetType: 'f64', byteOffset: 0 }] }] }), /targetType/i);
  assert.throws(() => buildTemplatePackage({ templates: [{ slots: [{ name: 'a', type: 'unknownKind' }] }] }), /slot kind|type/i);
  assert.throws(() => buildTemplatePackage({ templates: [{ states: [{ stateId: 1, patches: [[0, 'f32', NaN]] }] }] }), /NaN/i);
  assert.throws(() => buildTemplatePackage({ templates: [{ states: [{ stateId: 1, patches: [[0, 'u8', 300]] }] }] }), /out of range/i);
  assert.throws(() => buildTemplatePackage({ templates: [{ states: [{ stateId: 1, patches: [[2, 'u32', 1]] }] }] }), /aligned/i);
  assert.throws(() => buildTemplatePackage({ templates: [{ states: [{ stateId: 1, patches: [[0, 'badType', 1]] }] }] }), /valueType/i);
  assert.throws(() => buildTemplatePackage({ templates: [{ slots: [{ name: 'a', min: 10, max: 1 }] }] }), /min .*max/i);
  assert.throws(() => buildTemplatePackage({ strings: [123] }), /string/i);
});
