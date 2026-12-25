import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTORY_ENTRY_SIZE,
  FIXED_HEADER_SIZE,
  HEADER_OFFSETS,
  buildContainer,
  openContainer,
} from '../../src/ir/container.mjs';
import {
  SEC_SLOTS,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STRINGS,
  SEC_TEMPLATE_EXT,
  SEC_TEMPLATES,
  buildTemplatePackage,
  isValidPackage,
  openTemplateDescriptors,
  openTemplatePackage,
  validatePackage,
} from '../../src/ir-loader/index.mjs';

function fixture() {
  return buildTemplatePackage({
    schemaHash: 0x11223344,
    strings: ['s0', 's1'],
    templates: [
      {
        templateKeyU32: 101, templateId: 10, nodeCount: 2,
        defaultBytes: { f32: [1, 2, 3, 4], u32: [10, 20], u16: [1, 2], u8: [1, 2] },
        slots: [
          { name: 'A', type: 'text', targetType: 'f32', byteOffset: 0 },
          { name: 'B', type: 'progress', targetType: 'u32', byteOffset: 0 },
        ],
        states: [
          { stateId: 1, patches: [[0, 'f32', 2.5]] },
          { stateId: 2, patches: [[4, 'f32', 5.5], [0, 'u32', 99]] },
        ],
      },
      {
        templateKeyU32: 202, templateId: 20, nodeCount: 1,
        defaultBytes: { f32: [3, 4], u32: [7] },
        slots: [{ name: 'C', type: 'image', targetType: 'u32', byteOffset: 0 }],
        states: [{ stateId: 1, patches: [[0, 'f32', 8.25]] }],
      },
    ],
  });
}

function cloneBytes(bytes) { return new Uint8Array(bytes).slice(); }
function viewOf(bytes) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }

function dirInfo(bytes, sectionType) {
  const dv = viewOf(bytes);
  const n = dv.getUint16(HEADER_OFFSETS.sectionCount, true);
  for (let i = 0; i < n; i += 1) {
    const pos = FIXED_HEADER_SIZE + i * DIRECTORY_ENTRY_SIZE;
    if (dv.getUint16(pos, true) === sectionType) {
      return {
        dirPos: pos,
        byteOffset: dv.getUint32(pos + 12, true),
        byteLength: dv.getUint32(pos + 16, true),
        elementCount: dv.getUint32(pos + 8, true),
      };
    }
  }
  throw new Error(`sectionType ${sectionType} not found`);
}

function rebuildWithMutation(bytes, mutate) {
  const c = openContainer(bytes);
  const sections = c.sections.map((s) => ({
    sectionType: s.sectionType,
    flags: s.flags,
    elementStride: s.elementStride,
    elementCount: s.elementCount,
    bytes: new Uint8Array(c.viewU8(s.index)),
  }));
  mutate(sections);
  return new Uint8Array(buildContainer({
    schemaHash: c.schemaHash, engineHash: c.engineHash, fontProfileHash: c.fontProfileHash, flags: c.flags, sections,
  }));
}

function assertRejectedEverywhere(bad, pattern, label) {
  assert.throws(() => validatePackage(bad), pattern, `${label}: validatePackage`);
  assert.throws(() => openTemplatePackage(bad), pattern, `${label}: openTemplatePackage`);
  assert.throws(() => openTemplateDescriptors(bad), pattern, `${label}: openTemplateDescriptors`);
  assert.equal(isValidPackage(bad), false, `${label}: isValidPackage`);
}

test('adversarial-1: SEC_STRINGS trailing bytes beyond pool structure are rejected', () => {
  const clean = fixture();
  const badZeros = rebuildWithMutation(clean, (secs) => {
    const s = secs.find((x) => x.sectionType === SEC_STRINGS);
    const nb = new Uint8Array(s.bytes.byteLength + 4);
    nb.set(s.bytes);
    s.bytes = nb;
  });
  assertRejectedEverywhere(badZeros, /SEC_STRINGS byteLength.*pool/i, 'strings trailing zeros');

  const badGarbage = rebuildWithMutation(clean, (secs) => {
    const s = secs.find((x) => x.sectionType === SEC_STRINGS);
    const nb = new Uint8Array(s.bytes.byteLength + 7);
    nb.set(s.bytes);
    nb.fill(0xee, s.bytes.byteLength);
    s.bytes = nb;
  });
  assertRejectedEverywhere(badGarbage, /SEC_STRINGS byteLength.*pool/i, 'strings trailing garbage');

  // 区段字节长被目录篡改变短（池结构字节被截）同样必须拒绝
  const shortDir = cloneBytes(clean);
  const s = dirInfo(shortDir, SEC_STRINGS);
  viewOf(shortDir).setUint32(s.dirPos + 16, s.byteLength - 4, true);
  assertRejectedEverywhere(shortDir, /SEC_STRINGS|out of bounds|corrupt/i, 'strings section shortened');

  // 对照组：未篡改包仍合法打开
  assert.equal(validatePackage(clean).valid, true);
});

test('adversarial-2: decoded state entries are frozen; cannot pollute frozen ops through alias', () => {
  const bytes = buildTemplatePackage({
    templates: [{
      templateKeyU32: 1,
      defaultBytes: { f32: [1, 2, 3, 4] },
      states: [{ stateId: 9, patches: [[0, 'f32', 2.5], [4, 'f32', 3.5]] }],
    }],
  });
  const tpl = openTemplatePackage(bytes);
  const st = tpl.states[0];
  assert.equal(st.ops.length, 1);
  assert.equal(st.ops[0].patches, st.entries, 'ops patches alias entries by design');
  assert.equal(st.patches, st.entries);
  assert.ok(Object.isFrozen(st.entries), 'entries array must be frozen');
  assert.ok(Object.isFrozen(st.entries[0]), 'each entry tuple must be frozen');
  assert.ok(Object.isFrozen(st.ops));
  assert.ok(Object.isFrozen(st.ops[0]));
  assert.throws(() => st.entries.push([0, 1, 999]), TypeError);
  assert.equal(st.entries.length, 2);
  assert.equal(st.ops[0].patches.length, 2);
  assert.throws(() => { st.entries[0][2] = 999; }, TypeError);
  assert.equal(st.entries[0][2], 2.5);
});

test('adversarial-3: duplicate templateId/templateKeyU32 are rejected by builder and loader', () => {
  // builder 拒绝：无 variantKey 的同 templateId 双行是真冲突（同身份不同实现）
  assert.throws(() => buildTemplatePackage({
    templates: [
      { templateKeyU32: 1, templateId: 5, defaultBytes: { f32: [1] } },
      { templateKeyU32: 2, templateId: 5, defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateId/i);
  // 既成合法形态：同 templateId + variantKey 区分的变体行必须放行（runtime-adapter dup 用例依赖）
  const variantBytes = buildTemplatePackage({
    templates: [
      { templateKeyU32: 1, templateId: 5, defaultBytes: { f32: [1] } },
      { templateKeyU32: 2, templateId: 5, variantKey: 'other', defaultBytes: { f32: [2] } },
    ],
  });
  const variantDs = openTemplateDescriptors(variantBytes);
  assert.equal(variantDs.length, 2);
  assert.equal(variantDs[1].variantKey, 'other');
  assert.throws(() => buildTemplatePackage({
    templates: [
      { templateKeyU32: 777, templateId: 1, defaultBytes: { f32: [1] } },
      { templateKeyU32: 777, templateId: 2, defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateKeyU32/i);

  // loader 拒绝二进制篡改出的重复值
  const clean = fixture();
  const dupId = cloneBytes(clean);
  const ext = dirInfo(dupId, SEC_TEMPLATE_EXT);
  viewOf(dupId).setUint32(ext.byteOffset + 48 + 4, 10, true); // 模板 1 templateId 20 -> 10
  assertRejectedEverywhere(dupId, /duplicate templateId/i, 'loader duplicate templateId');

  const dupKey = cloneBytes(clean);
  viewOf(dupKey).setUint32(ext.byteOffset + 48, 101, true); // 模板 1 templateKeyU32 202 -> 101
  assertRejectedEverywhere(dupKey, /duplicate templateKeyU32/i, 'loader duplicate templateKeyU32');

  // loader 同样放行带 variantKey 的同 templateId 变体行（篡改模板 1 的 variantKey 为合法字符串下标）
  const variantOk = cloneBytes(clean);
  const dvw = viewOf(variantOk);
  dvw.setUint32(ext.byteOffset + 48 + 4, 10, true); // templateId 20 -> 10（与模板 0 相同）
  dvw.setUint32(dirInfo(variantOk, SEC_TEMPLATES).byteOffset + 32 + 4, 0, true); // variantKeyStrIdx -> 合法串 's0'
  assert.equal(validatePackage(variantOk).valid, true, 'same templateId with variantKey stays a legitimate variant row');
});

test('adversarial-4: conflicting open selectors are rejected instead of silently winning', () => {
  const bytes = fixture();
  assert.equal(openTemplatePackage(bytes, { templateIndex: 1 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateId: 20 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateKeyU32: 202 }).templateIndex, 1);
  assert.throws(() => openTemplatePackage(bytes, { templateIndex: 1, templateId: 10 }), /conflicting template selector/i);
  assert.throws(() => openTemplatePackage(bytes, { templateId: 10, templateKeyU32: 202 }), /conflicting template selector/i);
  assert.throws(() => openTemplatePackage(bytes, { templateIndex: 0, templateKeyU32: 202 }), /conflicting template selector/i);
  // 一致的多选择器允许
  assert.equal(openTemplatePackage(bytes, { templateIndex: 1, templateId: 20, templateKeyU32: 202 }).templateIndex, 1);
});

test('adversarial-6: builder omitted-id/key default paths do not collide with explicit ids (P2-1/P2-2)', () => {
  // P2-2：变体行省略 templateKeyU32 时默认键不再等于 templateId（变体豁免放行），且键值互相区分
  const variantBytes = buildTemplatePackage({
    templates: [
      { templateId: 5, defaultBytes: { f32: [1] } },
      { templateId: 5, variantKey: 'other', defaultBytes: { f32: [2] } },
      { templateId: 5, variantKey: 'third', defaultBytes: { f32: [3] } },
    ],
  });
  const vds = openTemplateDescriptors(variantBytes);
  assert.equal(vds.length, 3);
  assert.deepEqual(vds.map((d) => d.templateId), [5, 5, 5]);
  assert.deepEqual(vds.map((d) => d.variantKey), [null, 'other', 'third']);
  assert.equal(new Set(vds.map((d) => d.templateKeyU32)).size, 3, 'omitted variant keys must be mutually distinct');
  // 基础行（省略键）保持默认键 == templateId 的既成派生
  assert.equal(vds[0].templateKeyU32, 5);

  // P2-1：第一行显式 id=1、第二行省略 templateId（默认取下标 1）——字节中两行 templateId 同为 1
  // 是真身份冲突：builder 必须在写出前诚实拒绝，且报错须点名省略行是默认下标撞号（R1 前为无信息
  // 的通用 duplicate 报错；R1 后误拒面在于省略形态无回归）。任一侧去重放松都会让同 id 双行落盘，
  // 违反 loader 字节层去重，故此处不放行、只补默认来源的报错与回归固化。
  assert.throws(() => buildTemplatePackage({
    templates: [
      { templateId: 1, defaultBytes: { f32: [1] } },
      { defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateId 1.*omits templateId.*defaults to 1/i);

  // 对称形态：第一行省略（默认 0）、第二行显式 id=0——显式行撞默认行，builder 同样当场拒绝
  assert.throws(() => buildTemplatePackage({
    templates: [
      { defaultBytes: { f32: [1] } },
      { templateId: 0, defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateId 0/i);

  // 省略 templateId 但显式 templateKeyU32 区分、且显式 id 不撞默认下标时全行放行（省略形态合法面）
  const omittedOk = buildTemplatePackage({
    templates: [
      { templateKeyU32: 101, defaultBytes: { f32: [1] } },
      { templateKeyU32: 202, defaultBytes: { f32: [2] } },
    ],
  });
  assert.deepEqual(openTemplateDescriptors(omittedOk).map((d) => d.templateId), [0, 1]);

  // 既有真冲突仍拒绝：builder 默认键豁免不放宽显式键双拒与 loader 双拒
  assert.throws(() => buildTemplatePackage({
    templates: [
      { templateKeyU32: 9, templateId: 5, defaultBytes: { f32: [1] } },
      { templateKeyU32: 9, templateId: 5, variantKey: 'other', defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateKeyU32/i);
  assert.throws(() => buildTemplatePackage({
    templates: [
      { templateKeyU32: 1, templateId: 5, defaultBytes: { f32: [1] } },
      { templateKeyU32: 2, templateId: 5, defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateId/i);
});

test('adversarial-7: null selectors are uniformly treated as unset (P2-3)', () => {
  const bytes = fixture();
  assert.equal(openTemplatePackage(bytes, { templateId: null }).templateIndex, 0);
  assert.equal(openTemplatePackage(bytes, { templateKeyU32: null }).templateIndex, 0);
  assert.equal(openTemplatePackage(bytes, { templateIndex: null }).templateIndex, 0);
  assert.equal(openTemplatePackage(bytes, { templateId: null, templateIndex: 1 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateKeyU32: null, templateId: 20 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateIndex: null, templateId: null, templateKeyU32: null }).templateIndex, 0);
  // 统一 null 语义不放宽其余拒绝：冲突多选择器与未命中仍抛错
  assert.throws(() => openTemplatePackage(bytes, { templateIndex: 1, templateId: 10 }), /conflicting template selector/i);
  assert.throws(() => openTemplatePackage(bytes, { templateId: 999 }), /templateId 999 not found/i);
  assert.throws(() => openTemplatePackage(bytes, { templateKeyU32: 999 }), /templateKeyU32 999 not found/i);
});

test('adversarial-5: accepted-state matrix (documented tolerance stays accepted, structure stays rejected)', () => {
  const clean = fixture();
  // 已登记宽容面：未知/未消费区段、状态 ops 范围重叠、未达区段尾部垃圾、EnvBind 未校验均为既成口径
  const overlap = cloneBytes(clean);
  const dir = dirInfo(overlap, SEC_STATE_PATCH_DIR);
  const dv = viewOf(overlap);
  dv.setUint32(dir.byteOffset + 16, dv.getUint32(dir.byteOffset, true), true);
  dv.setUint32(dir.byteOffset + 20, 1, true);
  assert.equal(validatePackage(overlap).valid, true, 'overlapping state ops ranges stay tolerated (patch reuse alias)');

  const trailingOps = rebuildWithMutation(clean, (secs) => {
    const s = secs.find((x) => x.sectionType === SEC_STATE_PATCH_OPS);
    const nb = new Uint8Array(s.bytes.byteLength + 16);
    nb.set(s.bytes);
    nb.fill(0xff, s.bytes.byteLength);
    s.elementCount += 1;
    s.bytes = nb;
  });
  assert.equal(validatePackage(trailingOps).valid, true, 'unreachable trailing ops bytes stay tolerated');

  // 结构面：全长度截断扫描无一长度被接受（诚实拒绝），且合法包完整长度仍通过
  const c = openContainer(clean);
  assert.ok(Math.max(...c.sections.map((s) => s.byteOffset + s.byteLength)) <= clean.byteLength);
  assert.equal(validatePackage(clean.slice(0, clean.byteLength)).valid, true);
  for (let len = 0; len < clean.byteLength; len += 1) {
    assert.equal(isValidPackage(clean.slice(0, len)), false, `truncated length ${len} must be rejected`);
  }

  // 结构面：非对齐子视图输入仍拒绝（字节级偏移非 4 对齐）
  const padded = new Uint8Array(clean.byteLength + 16).fill(0x5a);
  padded.set(clean, 2);
  assert.equal(isValidPackage(padded.subarray(2, 2 + clean.byteLength)), false);

  // 入口类型错误诚实拒绝
  assert.throws(() => validatePackage(null), /Uint8Array or ArrayBuffer/i);
  assert.equal(isValidPackage('AIR1'), false);
  assert.equal(isValidPackage(undefined), false);
});

test('adversarial-8 (M187): template identity is order-independent; identical (templateId, variantKey, variantOf) rows are rejected', () => {
  // 变体行在前、基础行在后必须与正序同样合法（行序不得改变合法性结论）
  const variantFirst = buildTemplatePackage({
    templates: [
      { templateKeyU32: 2, templateId: 5, variantKey: 'other', defaultBytes: { f32: [2] } },
      { templateKeyU32: 1, templateId: 5, defaultBytes: { f32: [1] } },
    ],
  });
  const vf = openTemplateDescriptors(variantFirst);
  assert.equal(vf.length, 2);
  assert.deepEqual(vf.map((d) => [d.templateId, d.variantKey]), [[5, 'other'], [5, null]]);

  // 同 templateId + 同 variantKey 的两行是同一身份的不同实现：builder 与 loader 都必须拒绝
  assert.throws(() => buildTemplatePackage({
    templates: [
      { templateKeyU32: 1, templateId: 5, variantKey: 'x', defaultBytes: { f32: [1] } },
      { templateKeyU32: 2, templateId: 5, variantKey: 'x', defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateId/i);
  const tampered = cloneBytes(variantFirst);
  const ext = dirInfo(tampered, SEC_TEMPLATE_EXT);
  const tplDir = dirInfo(tampered, SEC_TEMPLATES);
  // 模板[1]（基础行）改成与模板[0]完全相同的 variantKeyStrIdx：两行同 id 同 variantKey
  viewOf(tampered).setUint32(tplDir.byteOffset + 32 + 4, viewOf(tampered).getUint32(tplDir.byteOffset + 4, true), true);
  assert.equal(ext.elementCount, 2);
  assertRejectedEverywhere(tampered, /duplicate templateId/i, 'loader identical variant identity');

  // 真重复（两行同 id 且都非变体）仍然拒绝（不放宽既有硬门）
  assert.throws(() => buildTemplatePackage({
    templates: [
      { templateKeyU32: 1, templateId: 5, defaultBytes: { f32: [1] } },
      { templateKeyU32: 2, templateId: 5, defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateId/i);
});

test('adversarial-9 (M187): selecting by templateId that matches multiple variant rows is ambiguous and rejected', () => {
  const bytes = buildTemplatePackage({
    templates: [
      { templateKeyU32: 1, templateId: 5, defaultBytes: { f32: [1] } },
      { templateKeyU32: 2, templateId: 5, variantKey: 'other', defaultBytes: { f32: [2] } },
    ],
  });
  // 单一 templateId 命中多行时不得静默取首行；须用 templateIndex/templateKeyU32 或与之组合消歧
  assert.throws(() => openTemplatePackage(bytes, { templateId: 5 }), /ambiguous/i);
  assert.equal(openTemplatePackage(bytes, { templateId: 5, templateIndex: 1 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateId: 5, templateKeyU32: 2 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateId: 5, templateIndex: 0 }).templateIndex, 0);
  // 唯一 templateId 仍正常命中
  assert.equal(openTemplatePackage(bytes, { templateId: 5, templateIndex: 0 }).templateKeyU32, 1);
  const unique = fixture();
  assert.equal(openTemplatePackage(unique, { templateId: 20 }).templateIndex, 1);

  // P1-1（round1 复查）：templateId 多命中时 templateKeyU32 的行必须属于 id 命中集合，
  // 跨行 key 不得静默送错行（key 行 templateId≠所请求 id 时抛 conflicting）
  const three = buildTemplatePackage({
    templates: [
      { templateKeyU32: 1, templateId: 5, defaultBytes: { f32: [1] } },
      { templateKeyU32: 2, templateId: 5, variantKey: 'other', defaultBytes: { f32: [2] } },
      { templateKeyU32: 3, templateId: 6, defaultBytes: { f32: [3] } },
    ],
  });
  assert.throws(() => openTemplatePackage(three, { templateId: 5, templateKeyU32: 3 }), /conflicting/i);
  assert.equal(openTemplatePackage(three, { templateId: 6, templateKeyU32: 3 }).templateIndex, 2);
  assert.equal(openTemplatePackage(three, { templateId: 5, templateKeyU32: 2 }).templateIndex, 1);
});

test('adversarial-10 (M187): builder never emits a package its own loader rejects (default-key collision)', () => {
  // 第二行省略 templateKeyU32，其默认键等于 templateId(7)，与首行显式键 7 碰撞：
  // builder 必须在写出前诚实拒绝并点名默认键来源，而不是产出 loader 拒绝的包
  assert.throws(() => buildTemplatePackage({
    templates: [
      { templateKeyU32: 7, templateId: 9, defaultBytes: { f32: [1] } },
      { templateId: 7, defaultBytes: { f32: [2] } },
    ],
  }), /duplicate templateKeyU32 7/i);
  // validate:false 是显式逃生口，仍允许产出（调用方自担）；但默认路径必须拒绝
  const escaped = buildTemplatePackage({
    validate: false,
    templates: [
      { templateKeyU32: 7, templateId: 9, defaultBytes: { f32: [1] } },
      { templateId: 7, defaultBytes: { f32: [2] } },
    ],
  });
  assert.equal(isValidPackage(escaped), false, 'validate:false escape hatch still emits the invalid package by design');
  // 无碰撞的省略键形态仍然合法（不误伤既成默认派生）
  const ok = buildTemplatePackage({
    templates: [
      { templateId: 7, defaultBytes: { f32: [1] } },
      { templateKeyU32: 8, templateId: 9, defaultBytes: { f32: [2] } },
    ],
  });
  assert.equal(validatePackage(ok).valid, true);
});

test('adversarial-11 (M187): compensating-strengthened acceptance matrix (documented tolerance vs strictness)', () => {
  const clean = fixture();
  // 已登记宽容面保持接受：尾部未达字节、未知区段重复、模板标志位透传、variantOf 前向/自引用行下标
  const trailing = new Uint8Array(clean.byteLength + 8);
  trailing.set(clean);
  trailing.fill(0xee, clean.byteLength);
  assert.equal(isValidPackage(trailing), true, 'trailing bytes beyond last section stay tolerated (container contract)');

  // 未知区段（0x0100）重复两份：未知区段不消费，重复不改变结论（与已知布局区段重复拒绝相对照）
  const withDupUnknown = rebuildWithMutation(clean, (secs) => {
    secs.push({ sectionType: 0x0100, flags: 0, elementStride: 4, elementCount: 1, bytes: Uint8Array.of(1, 2, 3, 4) });
    secs.push({ sectionType: 0x0100, flags: 0, elementStride: 4, elementCount: 1, bytes: Uint8Array.of(5, 6, 7, 8) });
  });
  assert.equal(isValidPackage(withDupUnknown), true, 'duplicate unknown sections stay tolerated');

  // 已知可选布局区段重复（SEC_DRAW_PLAN）仍拒绝——与未知区段宽容相对照，锁住分区边界
  const withDraw = buildTemplatePackage({
    templates: [{ templateKeyU32: 1, defaultBytes: { f32: [1] } }],
    drawPlan: [[0, 0, 0, 0]],
  });
  const dupDraw = rebuildWithMutation(withDraw, (secs) => {
    const dp = secs.find((s) => s.sectionType === 0x0006);
    secs.push({ ...dp, bytes: new Uint8Array(dp.bytes) });
  });
  assert.equal(isValidPackage(dupDraw), false, 'duplicate SEC_DRAW_PLAN (layout-checked) must stay rejected');

  // 截断诚实性补强：合法包截掉尾部任意 1..8 字节（对齐填充区内）同样拒绝，不因「只少了填充」放行
  for (const cut of [1, 2, 3, 4, 5, 8]) {
    assert.equal(isValidPackage(clean.slice(0, clean.byteLength - cut)), false, `truncated by ${cut}B must be rejected`);
  }
  // 重复打开确定性：同一包两次 open 的描述符深相等（默认池数值与选择器结果一致）
  const a = openTemplatePackage(clean, { templateIndex: 1 });
  const b = openTemplatePackage(clean, { templateIndex: 1 });
  assert.deepEqual(
    { id: a.templateId, key: a.templateKeyU32, slots: a.slots.map((s) => s.name), f32: Array.from(a.defaultBytes.f32) },
    { id: b.templateId, key: b.templateKeyU32, slots: b.slots.map((s) => s.name), f32: Array.from(b.defaultBytes.f32) },
  );
  // 选择器类型严格性：字符串/布尔选择器不得被隐式数值转换后命中
  assert.throws(() => openTemplatePackage(clean, { templateId: '10' }), /not found/i);
  assert.throws(() => openTemplatePackage(clean, { templateIndex: '1' }), /out of range/i);
});
