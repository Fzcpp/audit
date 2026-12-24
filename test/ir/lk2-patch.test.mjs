import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ByteReader, ByteWriter, encodeUtf8, readVarint, readVarint5 } from '../../src/ir/bytes.mjs';
import {
  FLAG_DISABLE_TEMPLATE,
  FLAG_TYPED_STYLE,
  FLAG_WARM_TEMPLATE,
  LK2_HEADER_FIXED_SIZE,
  LK2_HEADER_OFFSETS,
  LK2_KIND_DELTA,
  LK2_KIND_FULL,
  LK2_MAGIC,
  LK2_OPCODES,
  LK2_VERSION,
  ROOT_SENTINEL,
  STYLE_FIELD_COUNT,
  STYLE_FIELD_KEYS,
  STYLE_SCHEMA_REV,
  STYLE_TYPED_MARKER,
  isValidLk2Header,
  isValidTypedStyleRecord,
  patchFrameAndViewport,
  patchNodeIds,
  validateLk2Header,
  validateTypedStyleRecord,
} from '../../src/ir/lk2-patch.mjs';
import {
  AUDIT_DIR,
  buildLk2InsertTemplate,
  hasGamesMarker,
  hasTyporaMarker,
  isFile,
  mainRepoRoot,
  resolveGamesRoot,
  resolveTyporaRoot,
} from './helpers.mjs';

function assertIndexOrder(source, tokens, label) {
  let lastPos = -1;
  for (const token of tokens) {
    const pos = source.indexOf(token);
    assert.ok(pos > lastPos, `${label}: expected '${token}' after position ${lastPos} (got ${pos})`);
    lastPos = pos;
  }
}

function extractBetween(text, startToken, endToken) {
  const start = text.indexOf(startToken);
  assert.ok(start >= 0, `missing ${startToken}`);
  const end = text.indexOf(endToken, start);
  assert.ok(end > start, `missing ${endToken} after ${startToken}`);
  return text.slice(start, end);
}

test('LK2 constants and offsets match read-only typora-wt-audit c8b2f04 protocol sources', (t) => {
  let typoraRoot;
  try {
    typoraRoot = resolveTyporaRoot();
  } catch {
    t.skip('external sibling typora-wt-audit/games not present in this checkout');
    return;
  }
  const v2rs = readFileSync(path.join(typoraRoot, 'layout-kernel', 'src', 'v2.rs'), 'utf8');

  assert.ok(v2rs.includes('const MAGIC_IN: &[u8; 4] = b"LK2\\0";'));
  assert.ok(v2rs.includes('const VERSION: u16 = 2;'));
  assert.ok(v2rs.includes('const ROOT_SENTINEL: u32 = 0xFFFF_FFFF;'));
  assert.ok(v2rs.includes('pub const STYLE_SCHEMA_REV: u8 = 2;'));
  assert.ok(v2rs.includes('const STYLE_TYPED_MARKER: u8 = 0xFF;'));
  assert.ok(v2rs.includes('magic "LK2\\0"(4) | version u16=2 | kind u8(0=Full,1=Delta) | flags u8(0x01 warm,0x02 disable_template,0x04 typed_style)'));
  assert.ok(v2rs.includes('frame_id u32 | viewport {width f32, height f32, dpr f32} | tree_key str'));
  assert.ok(v2rs.includes('NodeRecord: node_id varint, parent_id varint(0xFFFF_FFFF=root), order varint, style_id varint, text_ref varint'));

  assertIndexOrder(v2rs.slice(v2rs.indexOf('//!   Header:')), [
    'magic "LK2\\0"(4)', 'version u16=2', 'kind u8', 'flags u8', 'frame_id u32', 'viewport {width f32, height f32, dpr f32}', 'tree_key str',
  ], 'header protocol comment');

  const parseHeaderSrc = extractBetween(v2rs, 'fn parse_header', 'Ok((kind, flags, viewport, tree_key))');
  assertIndexOrder(parseHeaderSrc, [
    'if magic != MAGIC_IN', 'read_u16le(r)?', 'let kind = match r.u8()?', 'let flags = r.u8()?', '*frame_id = r.u32le()?',
    'width: r.f32le()?', 'height: r.f32le()?', 'dpr: r.f32le()?', 'let tree_key = r.string_ref()?;',
  ], 'parse_header');
  assert.equal(LK2_MAGIC, 'LK2\0');
  assert.equal(LK2_VERSION, 2);
  assert.equal(ROOT_SENTINEL, 0xffffffff);
  assert.equal(STYLE_SCHEMA_REV, 2);
  assert.equal(STYLE_TYPED_MARKER, 0xff);
  assert.equal(LK2_HEADER_FIXED_SIZE, 24);
  assert.deepEqual(
    { magic: LK2_HEADER_OFFSETS.magic, version: LK2_HEADER_OFFSETS.version, kind: LK2_HEADER_OFFSETS.kind, flags: LK2_HEADER_OFFSETS.flags, frameId: LK2_HEADER_OFFSETS.frameId, w: LK2_HEADER_OFFSETS.viewportWidth, h: LK2_HEADER_OFFSETS.viewportHeight, dpr: LK2_HEADER_OFFSETS.viewportDpr, treeKey: LK2_HEADER_OFFSETS.treeKey },
    { magic: 0, version: 4, kind: 6, flags: 7, frameId: 8, w: 12, h: 16, dpr: 20, treeKey: 24 },
  );
  // 4(magic) + 2(version) + 1(kind) + 1(flags) = 8，frame_id 占 8..11，viewport 3*f32 占 12..23，tree_key 从 24 开始
  assert.equal(LK2_HEADER_OFFSETS.frameId, 4 + 2 + 1 + 1);
  assert.equal(LK2_HEADER_OFFSETS.viewportWidth, LK2_HEADER_OFFSETS.frameId + 4);
  assert.equal(LK2_HEADER_OFFSETS.viewportHeight, LK2_HEADER_OFFSETS.viewportWidth + 4);
  assert.equal(LK2_HEADER_OFFSETS.viewportDpr, LK2_HEADER_OFFSETS.viewportHeight + 4);
  assert.equal(LK2_HEADER_OFFSETS.treeKey, LK2_HEADER_OFFSETS.viewportDpr + 4);
  assert.equal(FLAG_WARM_TEMPLATE, 1);
  assert.equal(FLAG_DISABLE_TEMPLATE, 2);
  assert.equal(FLAG_TYPED_STYLE, 4);

  const styleTypedSrc = extractBetween(v2rs, 'fn decode_style_typed', 'fn decode_style(');
  assertIndexOrder(styleTypedSrc, [
    'STYLE_TYPED_MARKER', 'STYLE_SCHEMA_REV', 'wire_font_metrics_id = r.u32le()?', 'field_count = r.count()?',
    'field_count > STYLE_FIELD_COUNT', 'index <= last', 'let value = decode_style_value', 'extra_count = r.count()?',
    'style_field_index(&key).is_some()', 'seen_extra.insert(key.clone())', 'wire_font_metrics_id == 0 && style.is_empty()',
  ], 'decode_style_typed');

  const taggedValueSrc = extractBetween(v2rs, 'fn decode_style_value(r: &mut Reader)', 'fn decode_style_value_arena');
  assertIndexOrder(taggedValueSrc, ['0 =>', '1 =>', 'r.string_ref()', '2 =>', 'r.u64le()', 'is_finite()', '3 =>', 'r.bool_()?'], 'TaggedValue order');

  const nodeRecordSrc = extractBetween(v2rs, 'fn decode_node_record', 'fn style_key_mask');
  assertIndexOrder(nodeRecordSrc, [
    'let id = r.varint()?', 'let parent_raw = r.varint()?', 'let order = r.varint()?', 'let style_id = r.varint()?',
    'let text_ref = r.varint()?', 'let tag = r.string()?', 'let col_span = r.varint()?', 'let row_span = r.varint()?', 'let flags = r.u8()?',
  ], 'decode_node_record');

  assert.equal(STYLE_FIELD_COUNT, 90);
  assert.equal(STYLE_FIELD_KEYS.length, 90);

  // 与 Rust style_fields! 宏字段表逐项核对（顺序即 field_index）
  const compiledStyleRs = readFileSync(path.join(typoraRoot, 'layout-kernel', 'src', 'layout', 'compiled_style.rs'), 'utf8');
  const macroBody = extractBetween(compiledStyleRs, 'style_fields! {', '\n}');
  const rustKeys = Array.from(macroBody.matchAll(/=>\s*"([^"]+)"/g), (m) => m[1]);
  assert.equal(rustKeys.length, 90);
  assert.deepEqual(Array.from(STYLE_FIELD_KEYS), rustKeys);

  // 与 JS STYLE_FIELD_KEYS 常量核对
  const wasmKernelJs = readFileSync(path.join(typoraRoot, 'src', 'layout', 'wasm-kernel.js'), 'utf8');
  const keysMatch = /export const STYLE_FIELD_KEYS = Object\.freeze\((\[[^\]]+\])\)/.exec(wasmKernelJs);
  assert.ok(keysMatch);
  assert.deepEqual(Array.from(STYLE_FIELD_KEYS), JSON.parse(keysMatch[1]));
  assert.equal(STYLE_FIELD_KEYS.indexOf('writingMode'), -1, 'writingMode is an extra (non-known) field in schema rev 2');
});

test('external read-only path resolution works from worktree and respects CLI/env/marker priorities', (t) => {
  assert.ok(path.isAbsolute(mainRepoRoot()));

  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'audit-ir-empty-'));
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'audit-ir-fixtures-'));
  try {
    // 负例：真临时空目录缺 marker 必须报错（绝不写仓库目录）
    assert.throws(() => resolveTyporaRoot({ env: { AUDIT_TYPORA_ROOT: emptyDir } }), /marker/i);
    assert.throws(() => resolveTyporaRoot({ cliPath: emptyDir, env: {} }), /marker/i);
    assert.throws(() => resolveGamesRoot({ env: { AUDIT_GAMES_ROOT: emptyDir }, gameId: 'sheep-sheep' }), /marker|lowpoly\.json/i);
    assert.throws(() => resolveGamesRoot({ env: {}, cliPath: emptyDir, gameId: 'sheep-sheep' }), /marker|lowpoly\.json/i);

    // CLI 显式参数 > 环境变量（临时 fixture marker 验证，不依赖外部目录）
    const fixtureTyporaCli = path.join(fixtureRoot, 'typora-cli');
    const fixtureTyporaEnv = path.join(fixtureRoot, 'typora-env');
    for (const root of [fixtureTyporaCli, fixtureTyporaEnv]) {
      mkdirSync(path.join(root, 'layout-kernel', 'src'), { recursive: true });
      writeFileSync(path.join(root, 'layout-kernel', 'src', 'v2.rs'), '// marker fixture\n');
    }
    assert.equal(
      resolveTyporaRoot({ cliPath: fixtureTyporaCli, env: { AUDIT_TYPORA_ROOT: fixtureTyporaEnv } }),
      path.resolve(fixtureTyporaCli),
    );
    assert.equal(resolveTyporaRoot({ env: { AUDIT_TYPORA_ROOT: fixtureTyporaEnv } }), path.resolve(fixtureTyporaEnv));

    const fixtureGamesCli = path.join(fixtureRoot, 'games-cli');
    const fixtureGamesEnv = path.join(fixtureRoot, 'games-env');
    for (const root of [fixtureGamesCli, fixtureGamesEnv]) {
      mkdirSync(path.join(root, 'sheep-sheep'), { recursive: true });
      writeFileSync(path.join(root, 'sheep-sheep', 'lowpoly.json'), '{"id":"sheep-sheep"}\n');
    }
    assert.equal(
      resolveGamesRoot({ cliPath: fixtureGamesCli, env: { AUDIT_GAMES_ROOT: fixtureGamesEnv }, gameId: 'sheep-sheep' }),
      path.resolve(fixtureGamesCli),
    );
    assert.equal(
      resolveGamesRoot({ env: { AUDIT_GAMES_ROOT: fixtureGamesEnv }, gameId: 'sheep-sheep' }),
      path.resolve(fixtureGamesEnv),
    );

    // 外部集成断言：实测默认解析（兄弟目录优先，缺失时回退 mainRepoRoot 旁侧）
    let typoraRoot = null;
    let gamesRoot = null;
    try {
      typoraRoot = resolveTyporaRoot({ env: {} });
      gamesRoot = resolveGamesRoot({ env: {}, gameId: 'sheep-sheep' });
    } catch {
      typoraRoot = null;
      gamesRoot = null;
    }

    if (!typoraRoot || !gamesRoot) {
      t.skip('external sibling typora-wt-audit/games not present in this checkout');
      return;
    }

    const mainRoot = mainRepoRoot();
    const siblingTypora = path.resolve(AUDIT_DIR, '..', 'typora-wt-audit');
    const siblingGames = path.resolve(AUDIT_DIR, '..', 'games');
    const fallbackTypora = path.resolve(mainRoot, 'typora-wt-audit');
    const fallbackGames = path.resolve(mainRoot, 'games');

    const typoraMarker = path.join(typoraRoot, 'layout-kernel', 'src', 'v2.rs');
    assertPathInside(typoraRoot, typoraMarker);
    assert.ok(hasTyporaMarker(typoraRoot), `typo marker must exist under ${typoraRoot}`);
    assert.ok(isFile(typoraMarker));
    assert.ok(readFileSync(typoraMarker, 'utf8').includes('fn parse_header'));
    assert.ok(isSameOrInside(typoraRoot, siblingTypora) || isSameOrInside(typoraRoot, fallbackTypora));

    const gamesMarker = path.join(gamesRoot, 'sheep-sheep', 'lowpoly.json');
    assertPathInside(gamesRoot, gamesMarker);
    assert.ok(hasGamesMarker(gamesRoot, 'sheep-sheep'), `games marker must exist under ${gamesRoot}`);
    assert.ok(isFile(gamesMarker));
    assert.ok(readFileSync(gamesMarker, 'utf8').length > 0);
    assert.ok(isSameOrInside(gamesRoot, siblingGames) || isSameOrInside(gamesRoot, fallbackGames));

    // 兄弟目录存在时优先等于旁侧兄弟路径
    if (hasTyporaMarker(siblingTypora)) {
      assert.equal(typoraRoot, path.resolve(AUDIT_DIR, '..', 'typora-wt-audit'));
    }
    if (hasGamesMarker(siblingGames, 'sheep-sheep')) {
      assert.equal(gamesRoot, path.resolve(AUDIT_DIR, '..', 'games'));
    }

    // 外部根存在时同样核对 CLI/env 指向有效外部根的优先级
    assert.equal(resolveTyporaRoot({ cliPath: typoraRoot, env: { AUDIT_TYPORA_ROOT: emptyDir } }), typoraRoot);
    assert.equal(resolveTyporaRoot({ env: { AUDIT_TYPORA_ROOT: typoraRoot } }), typoraRoot);
    assert.equal(resolveGamesRoot({ cliPath: gamesRoot, env: { AUDIT_GAMES_ROOT: emptyDir }, gameId: 'sheep-sheep' }), gamesRoot);
    assert.equal(resolveGamesRoot({ env: { AUDIT_GAMES_ROOT: gamesRoot }, gameId: 'sheep-sheep' }), gamesRoot);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

function isSameOrInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function assertPathInside(parent, child) {
  assert.ok(isSameOrInside(child, parent) && path.resolve(child) !== path.resolve(parent), `expected ${child} inside ${parent}`);
}

test('patchFrameAndViewport overwrites exact fixed offsets and validateLk2Header reads real header fields', () => {
  const { bytes } = buildLk2InsertTemplate({ frameId: 7, width: 100, height: 200, dpr: 1, treeKey: 'tree-测试' });
  const beforeTreeKeyBytes = bytes.slice(LK2_HEADER_FIXED_SIZE);

  patchFrameAndViewport(bytes, 0x12345678, 800.5, 600.25, 2);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getUint32(8, true), 0x12345678);
  assert.equal(dv.getFloat32(12, true), 800.5);
  assert.equal(dv.getFloat32(16, true), 600.25);
  assert.equal(dv.getFloat32(20, true), 2);
  assert.deepEqual(bytes.slice(LK2_HEADER_FIXED_SIZE), beforeTreeKeyBytes, 'tree_key and body bytes untouched');

  const header = validateLk2Header(bytes);
  assert.equal(header.magic, LK2_MAGIC);
  assert.equal(header.version, 2);
  assert.equal(header.kind, LK2_KIND_DELTA);
  assert.equal(header.flags, FLAG_TYPED_STYLE);
  assert.equal(header.typedStyle, true);
  assert.equal(header.frameId, 0x12345678);
  assert.equal(header.width, 800.5);
  assert.equal(header.height, 600.25);
  assert.equal(header.dpr, 2);
  assert.deepEqual(header.viewport, { width: 800.5, height: 600.25, dpr: 2, w: 800.5, h: 600.25 });
  assert.equal(header.treeKey, 'tree-测试');
  assert.equal(header.bodyOffset, LK2_HEADER_FIXED_SIZE + encodeUtf8('tree-测试').byteLength + 1);
  assert.ok(isValidLk2Header(bytes));

  // ArrayBuffer 输入与非零起始偏移也按容器视图处理
  const ab = new ArrayBuffer(bytes.byteLength + 16);
  new Uint8Array(ab).set(bytes, 16);
  const offsetView = new Uint8Array(ab, 16, bytes.byteLength);
  patchFrameAndViewport(offsetView, 42, 1024, 768, 1.5);
  const h2 = validateLk2Header(ab, 16);
  assert.equal(h2.frameId, 42);
  assert.equal(h2.width, 1024);
  assert.equal(h2.height, 768);
  assert.equal(h2.dpr, 1.5);
});

test('validateLk2Header rejects invalid magic/version/kind/flags/bounds and strict UTF-8 tree_key', () => {
  const base = buildLk2InsertTemplate({ nodeCount: 1 }).bytes;
  const badHeader = (mutate) => {
    const b = base.slice();
    mutate(b, new DataView(b.buffer));
    return b;
  };
  assert.throws(() => validateLk2Header(new Uint8Array(23)), /out of bounds/i);
  assert.throws(() => validateLk2Header(badHeader((b) => { b[3] = 0x31; })), /magic/i);
  assert.throws(() => validateLk2Header(badHeader((b, dv) => dv.setUint16(4, 1, true))), /version/i);
  assert.throws(() => validateLk2Header(badHeader((b) => { b[6] = 2; })), /kind/i);
  assert.throws(() => validateLk2Header(badHeader((b) => { b[7] = 0x08; })), /flag/i);
  assert.equal(isValidLk2Header(badHeader((b) => { b[7] = 0xff; })), false);

  // 全部合法 flags 组合均可通过
  for (let f = 0; f <= 7; f += 1) {
    const h = validateLk2Header(badHeader((b) => { b[7] = f; }));
    assert.equal(h.flags, f);
  }

  // 截断 tree_key：varint 声明长度 8 但帧内只剩 3 字节
  assert.equal(base[24], 8, 'fixture tree_key length prefix');
  const truncatedTreeKey = base.slice(0, 25 + 3);
  assert.throws(() => validateLk2Header(truncatedTreeKey), /out of bounds/i);

  // 非法 UTF-8 字节（C0 AF 过长编码）必须被拒绝，而不是宽松替换
  const invalidUtf8 = base.slice(0, 27);
  invalidUtf8[24] = 2;
  invalidUtf8[25] = 0xc0;
  invalidUtf8[26] = 0xaf;
  assert.equal(isValidLk2Header(invalidUtf8), false);
});

function decodeInsertRecordsAfterSlots(frame, headerBodyOffset, count) {
  // 校验 ops_count 之后每个 InsertNode 剩余 NodeRecord 字段都能按 v2.rs 顺序完整解出
  const reader = new ByteReader(frame, headerBodyOffset, frame.byteLength - headerBodyOffset);
  assert.equal(reader.varint(), count);
  const records = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(reader.u8(), LK2_OPCODES.INSERT_NODE);
    const id = reader.varint5();
    const parentRaw = reader.varint5();
    const order = reader.varint();
    const styleId = reader.varint();
    const textRef = reader.varint();
    const tag = reader.utf8();
    const colSpan = reader.varint();
    const rowSpan = reader.varint();
    const flags = reader.u8();
    records.push({ id, parentRaw, parent: parentRaw === ROOT_SENTINEL ? null : parentRaw, order, styleId, textRef, tag, colSpan, rowSpan, flags });
  }
  assert.equal(reader.remaining(), 0);
  return records;
}

test('patchNodeIds writes nodeBaseId+localIndex and mapped parents into 5-byte slots preserving LK2 records', () => {
  const tpl = buildLk2InsertTemplate({ nodeCount: 4, parentPlaceholder: ROOT_SENTINEL });
  const bytes = tpl.bytes;
  const slots = [
    { nodeIdOffset: tpl.nodeIdOffsets[0], parentIdOffset: tpl.parentIdOffsets[0], localIndex: 0, localParentIndex: null },
    { nodeIdOffset: tpl.nodeIdOffsets[1], parentIdOffset: tpl.parentIdOffsets[1], localIndex: 1, localParentIndex: 0 },
    { nodeIdOffset: tpl.nodeIdOffsets[2], parentIdOffset: tpl.parentIdOffsets[2], localIndex: 2, localParentIndex: 0 },
    { nodeIdOffset: tpl.nodeIdOffsets[3], parentIdOffset: tpl.parentIdOffsets[3], localIndex: 3, localParentIndex: 2 },
  ];
  const nodeIdSet = new Set(tpl.nodeIdOffsets);
  const slotRanges = [];
  for (let i = 0; i < slots.length; i += 1) {
    slotRanges.push([slots[i].nodeIdOffset, slots[i].nodeIdOffset + 5]);
    slotRanges.push([slots[i].parentIdOffset, slots[i].parentIdOffset + 5]);
  }

  const before = bytes.slice();
  const ret = patchNodeIds(bytes, 1000, slots);
  assert.equal(ret, bytes);

  for (let i = 0; i < bytes.length; i += 1) {
    const inSlot = slotRanges.some(([s, e]) => i >= s && i < e);
    if (!inSlot) assert.equal(bytes[i], before[i], `byte ${i} outside patched slots must stay identical`);
  }

  for (let i = 0; i < slots.length; i += 1) {
    assert.equal(readVarint5(bytes, slots[i].nodeIdOffset), 1000 + i);
    assert.equal(readVarint(bytes, slots[i].nodeIdOffset).nextOffset - slots[i].nodeIdOffset, 5, 'slot encoded as 5-byte LEB128');
    for (let b = 0; b < 4; b += 1) assert.equal(bytes[slots[i].nodeIdOffset + b] & 0x80, 0x80);
  }

  const records = decodeInsertRecordsAfterSlots(bytes, tpl.bodyStart, 4);
  assert.deepEqual(records.map((r) => r.id), [1000, 1001, 1002, 1003]);
  assert.deepEqual(records.map((r) => r.parentRaw), [ROOT_SENTINEL, 1000, 1000, 1002]);
  assert.deepEqual(records.map((r) => r.parent), [null, 1000, 1000, 1002]);
  assert.deepEqual(records.map((r) => r.order), [0, 1, 2, 3]);
  for (const r of records) {
    assert.equal(r.styleId, 1);
    assert.equal(r.textRef, 1);
    assert.equal(r.tag, 'div');
    assert.equal(r.colSpan, 1);
    assert.equal(r.rowSpan, 1);
    assert.equal(r.flags, 0);
  }
  assert.ok(nodeIdSet.size === 4);

  // 高位 u32 值跨 5 字节 LEB128 边界同样可逆且不碰 sentinel
  const tpl2 = buildLk2InsertTemplate({ nodeCount: 2, parentPlaceholder: 0 });
  patchNodeIds(tpl2.bytes, 0x0ffffff0, [
    { nodeIdOffset: tpl2.nodeIdOffsets[0], parentIdOffset: tpl2.parentIdOffsets[0], localIndex: 0x100, localParentIndex: null },
    { nodeIdOffset: tpl2.nodeIdOffsets[1], parentIdOffset: tpl2.parentIdOffsets[1], localIndex: 0x180, localParentIndex: 0x100 },
  ]);
  assert.equal(readVarint5(tpl2.bytes, tpl2.nodeIdOffsets[0]), 0x100000f0);
  assert.equal(readVarint5(tpl2.bytes, tpl2.nodeIdOffsets[1]), 0x10000170);
  assert.equal(readVarint5(tpl2.bytes, tpl2.parentIdOffsets[1]), 0x100000f0);
});

test('patchNodeIds enforces base id, strict Insert order, parent-before-child and no unfilled sentinel writes atomically', () => {
  assert.throws(() => patchNodeIds(buildLk2InsertTemplate().bytes, 0, []), /nodeBaseId/);
  assert.throws(() => patchNodeIds(buildLk2InsertTemplate().bytes, -1, []), /nodeBaseId/);
  assert.throws(() => patchNodeIds(buildLk2InsertTemplate().bytes, 1.5, []), /nodeBaseId/);
  assert.throws(() => patchNodeIds(buildLk2InsertTemplate().bytes, ROOT_SENTINEL, []), /nodeBaseId/);

  // 非严格递增 localIndex / id 顺序错误
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 3 });
    const [n0, n1, n2] = tpl.nodeIdOffsets;
    const [p0, p1, p2] = tpl.parentIdOffsets;
    assert.throws(() => patchNodeIds(tpl.bytes, 10, [
      { nodeIdOffset: n0, parentIdOffset: p0, localIndex: 0, localParentIndex: null },
      { nodeIdOffset: n1, parentIdOffset: p1, localIndex: 2, localParentIndex: 0 },
      { nodeIdOffset: n2, parentIdOffset: p2, localIndex: 2, localParentIndex: 0 },
    ]), /strictly increasing/i);
  }

  // parent 不先于子出现（含自引用）
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 2 });
    const [n0, n1] = tpl.nodeIdOffsets;
    const [p0, p1] = tpl.parentIdOffsets;
    const before = tpl.bytes.slice();
    assert.throws(() => patchNodeIds(tpl.bytes, 10, [
      { nodeIdOffset: n0, parentIdOffset: p0, localIndex: 0, localParentIndex: 1 },
      { nodeIdOffset: n1, parentIdOffset: p1, localIndex: 1, localParentIndex: 0 },
    ]), /parent must appear before child/i);
    assert.deepEqual(tpl.bytes, before);

    assert.throws(() => patchNodeIds(tpl.bytes, 10, [
      { nodeIdOffset: n0, parentIdOffset: p0, localIndex: 1, localParentIndex: 1 },
    ]), /parent must appear before child/i);
  }

  // localParentIndex 为未填 sentinel 或缺失但给了 parentIdOffset -> 拒绝
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 2 });
    const [n0] = tpl.nodeIdOffsets;
    const [p0] = tpl.parentIdOffsets;
    assert.throws(() => patchNodeIds(tpl.bytes, 10, [{ nodeIdOffset: n0, parentIdOffset: p0, localIndex: 0, localParentIndex: ROOT_SENTINEL }]), /sentinel/i);
    assert.throws(() => patchNodeIds(tpl.bytes, 10, [{ nodeIdOffset: n0, parentIdOffset: p0, localIndex: 0 }]), /unresolved localParentIndex/i);
    assert.throws(() => patchNodeIds(tpl.bytes, 10, [{ nodeIdOffset: n0, parentIdOffset: p0, localIndex: 0, localParentIndex: undefined }]), /unresolved localParentIndex/i);
  }

  // nodeId 计算结果撞到 0xFFFFFFFF sentinel 必须拒绝且不写入
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 2 });
    const before = tpl.bytes.slice();
    assert.throws(() => patchNodeIds(tpl.bytes, 0xfffffffe, [
      { nodeIdOffset: tpl.nodeIdOffsets[0], localIndex: 1 },
    ]), /sentinel/i);
    assert.deepEqual(tpl.bytes, before);
  }

  // 槽位越界与槽位重叠全部在写入前拦截
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 2 });
    const before = tpl.bytes.slice();
    assert.throws(() => patchNodeIds(tpl.bytes, 10, [{ nodeIdOffset: tpl.bytes.length - 4, localIndex: 0 }]), /out of bounds/i);
    assert.throws(() => patchNodeIds(tpl.bytes, 10, [{ nodeIdOffset: -2, localIndex: 0 }]), /out of bounds/i);
    assert.throws(() => patchNodeIds(tpl.bytes, 10, [
      { nodeIdOffset: tpl.nodeIdOffsets[0], parentIdOffset: tpl.parentIdOffsets[0], localIndex: 0, localParentIndex: null },
      { nodeIdOffset: tpl.parentIdOffsets[0] + 2, localIndex: 1 },
    ]), /overlapping 5-byte slots/i);
    assert.deepEqual(tpl.bytes, before);
  }

  // 未提供 parentIdOffset 的纯 nodeId 槽位表允许只补 nodeId，父字节保持不动
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 2 });
    const parentBefore = tpl.bytes.slice(tpl.parentIdOffsets[0], tpl.parentIdOffsets[0] + 5);
    patchNodeIds(tpl.bytes, 500, [{ nodeIdOffset: tpl.nodeIdOffsets[0], localIndex: 0 }]);
    assert.equal(readVarint5(tpl.bytes, tpl.nodeIdOffsets[0]), 500);
    assert.deepEqual(tpl.bytes.slice(tpl.parentIdOffsets[0], tpl.parentIdOffsets[0] + 5), parentBefore);

    // 显式 isRoot 即使没有 localParentIndex 字段也可写 ROOT_SENTINEL
    patchNodeIds(tpl.bytes, 500, [{ nodeIdOffset: tpl.nodeIdOffsets[1], parentIdOffset: tpl.parentIdOffsets[1], localIndex: 1, isRoot: true }]);
    assert.equal(readVarint5(tpl.bytes, tpl.parentIdOffsets[1]), ROOT_SENTINEL);
  }

  // 描述对象 map 与 nodeIdSlot/parentIdSlot 别名兼容
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 2 });
    patchNodeIds(tpl.bytes, 900, {
      first: { nodeIdSlot: tpl.nodeIdOffsets[0], parentIdSlot: tpl.parentIdOffsets[0], localIndex: 0, localParentIndex: null },
      second: { nodeIdSlot: tpl.nodeIdOffsets[1], parentIdSlot: tpl.parentIdOffsets[1], localIndex: 1, localParentIndex: 0 },
    });
    assert.equal(readVarint5(tpl.bytes, tpl.nodeIdOffsets[0]), 900);
    assert.equal(readVarint5(tpl.bytes, tpl.nodeIdOffsets[1]), 901);
    assert.equal(readVarint5(tpl.bytes, tpl.parentIdOffsets[1]), 900);
  }
});

function buildTaggedValue(writer, tag, value) {
  writer.u8(tag);
  if (tag === 1) writer.utf8(value);
  else if (tag === 2) writer.f64(value);
  else if (tag === 3) writer.u8(value ? 1 : 0);
}

function buildTypedStyle({ fontMetricsId = 0x11223344, known = [], extras = [] } = {}) {
  const writer = new ByteWriter(128);
  writer.u8(STYLE_TYPED_MARKER).u8(STYLE_SCHEMA_REV).u32(fontMetricsId);
  writer.varint(known.length);
  for (const [index, tag, value] of known) {
    writer.varint(index);
    buildTaggedValue(writer, tag, value);
  }
  writer.varint(extras.length);
  for (const [key, tag, value] of extras) {
    writer.utf8(key);
    buildTaggedValue(writer, tag, value);
  }
  return writer.finish().slice();
}

test('validateTypedStyleRecord follows v2.rs typed layout, field order, TaggedValue tags and embedded offsets', () => {
  const idxDisplay = STYLE_FIELD_KEYS.indexOf('display');
  const idxBoxSizing = STYLE_FIELD_KEYS.indexOf('boxSizing');
  const idxFontSize = STYLE_FIELD_KEYS.indexOf('fontSize');
  const idxOpacity = STYLE_FIELD_KEYS.indexOf('opacity');
  assert.deepEqual([idxDisplay, idxBoxSizing, idxFontSize, idxOpacity], [0, 2, 69, 87]);

  const record = buildTypedStyle({
    fontMetricsId: 0x01020304,
    known: [
      [idxDisplay, 1, 'block'],
      [idxBoxSizing, 0, null],
      [idxFontSize, 2, 15.25],
      [idxOpacity, 3, true],
    ],
    extras: [
      ['customProp', 1, '值🐑'],
      ['writingMode', 2, 2.5],
      ['nullableExtra', 0, null],
      ['flagExtra', 3, false],
    ],
  });

  const embedded = new Uint8Array(record.byteLength + 20).fill(0xee);
  embedded.set(record, 13); // 非 4 对齐起始偏移（记录内只有字节/varint/f64le，无需 4 对齐）
  const parsed = validateTypedStyleRecord(embedded, 13);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.marker, 0xff);
  assert.equal(parsed.schemaRev, 2);
  assert.equal(parsed.fontMetricsId, 0x01020304);
  assert.equal(parsed.fieldCount, 4);
  assert.deepEqual(parsed.fields.map((f) => f.key), ['display', 'boxSizing', 'fontSize', 'opacity']);
  assert.deepEqual(parsed.fields.map((f) => f.value), ['block', null, 15.25, true]);
  assert.equal(parsed.extraCount, 4);
  assert.deepEqual(parsed.extras.map((e) => e.key), ['customProp', 'writingMode', 'nullableExtra', 'flagExtra']);
  assert.deepEqual(parsed.extras.map((e) => e.value), ['值🐑', 2.5, null, false]);
  assert.equal(parsed.isEmpty, false);
  assert.equal(parsed.byteLength, record.byteLength);
  assert.equal(parsed.nextOffset, 13 + record.byteLength);
  assert.ok(isValidTypedStyleRecord(record));
  assert.equal(isValidTypedStyleRecord(record, 0, { expectedFontMetricsId: 0x01020304 }), true);
  assert.equal(isValidTypedStyleRecord(record, 0, { expectedFontMetricsId: 0x99999999 }), false);

  // Rust v2.rs:2429-2436 测试同款空样式：wire font_metrics_id=0 仅允许真正空样式
  const rustEmptyStyle = Uint8Array.of(0xff, 0x02, 0, 0, 0, 0, 0, 0);
  const emptyParsed = validateTypedStyleRecord(rustEmptyStyle);
  assert.equal(emptyParsed.isEmpty, true);
  assert.equal(emptyParsed.fontMetricsId, 0);

  // Rust v2.rs:2438-2446 测试同款非空 font_metrics_id=0：extra key 'writingMode' 在 90 字段外
  const nonemptyZeroWriter = new ByteWriter(32);
  nonemptyZeroWriter.u8(0xff).u8(2).u32(0).varint(0).varint(1).utf8('writingMode').u8(1).utf8('vertical-rl');
  assert.throws(() => validateTypedStyleRecord(nonemptyZeroWriter.finish()), /font_metrics_id 0/);
});

test('validateTypedStyleRecord matches Rust rejection rules for indices, extras, tags, bools, f64, UTF-8 and counts', () => {
  const mutate = (bytes, fn) => {
    const copy = bytes.slice();
    fn(copy, new DataView(copy.buffer, copy.byteOffset, copy.byteLength));
    return copy;
  };

  const simpleKnown = buildTypedStyle({ known: [[2, 1, 'block']], extras: [['--x', 2, 1.5]] });
  assert.throws(() => validateTypedStyleRecord(mutate(simpleKnown, (b) => { b[0] = 0xfe; })), /marker/i);
  assert.throws(() => validateTypedStyleRecord(mutate(simpleKnown, (b) => { b[1] = 1; })), /schema_rev/i);
  assert.equal(isValidTypedStyleRecord(mutate(simpleKnown, (b) => { b[0] = 0; })), false);

  // field_count > STYLE_FIELD_COUNT（同时填充足够占位字节确保先命中 STYLE_FIELD_COUNT 检查）
  {
    const w = new ByteWriter(256);
    w.u8(0xff).u8(2).u32(123).varint(91);
    for (let i = 0; i < 95; i += 1) w.u8(0);
    assert.throws(() => validateTypedStyleRecord(w.finish()), /STYLE_FIELD_COUNT/i);
  }

  // field_count 超出剩余字节（Rust count() 防巨量分配检查）
  assert.throws(() => validateTypedStyleRecord(Uint8Array.of(0xff, 2, 1, 0, 0, 0, 20)), /remaining bytes/i);

  // field_index >= 90
  assert.throws(() => validateTypedStyleRecord(buildTypedStyle({ fontMetricsId: 5, known: [[90, 0, null]] })), /field index 90/i);
  // field_index 重复与倒序
  assert.throws(() => validateTypedStyleRecord(buildTypedStyle({ fontMetricsId: 5, known: [[3, 0, null], [3, 1, 'x']] })), /not strictly ascending/i);
  assert.throws(() => validateTypedStyleRecord(buildTypedStyle({ fontMetricsId: 5, known: [[10, 0, null], [2, 1, 'x']] })), /not strictly ascending/i);

  // extra key 与已知字段冲突、重复 extra key
  assert.throws(() => validateTypedStyleRecord(buildTypedStyle({ fontMetricsId: 5, extras: [['display', 1, 'none']] })), /known typed field/i);
  assert.throws(() => validateTypedStyleRecord(buildTypedStyle({ fontMetricsId: 5, extras: [['foo', 0, null], ['foo', 1, 'y']] })), /duplicate extra key/i);

  // 未知 tag、非有限 f64、非法 bool 字节、非法 UTF-8 字符串、截断 f64
  assert.throws(() => validateTypedStyleRecord(buildTypedStyle({ fontMetricsId: 5, known: [[0, 4, null]] })), /unknown tag 4/i);

  const nanWriter = new ByteWriter(32);
  nanWriter.u8(0xff).u8(2).u32(5).varint(1).varint(0).u8(2).f64(NaN).varint(0);
  assert.throws(() => validateTypedStyleRecord(nanWriter.finish()), /non-finite f64/i);

  const cleanInf = new ByteWriter(32);
  cleanInf.u8(0xff).u8(2).u32(5).varint(0).varint(1).utf8('k').u8(2).f64(Infinity);
  assert.throws(() => validateTypedStyleRecord(cleanInf.finish()), /non-finite f64/i);

  const badBool = new ByteWriter(32);
  badBool.u8(0xff).u8(2).u32(5).varint(1).varint(0).u8(3).u8(2).varint(0);
  assert.throws(() => validateTypedStyleRecord(badBool.finish()), /invalid bool byte 2/i);

  const badStrUtf8 = new ByteWriter(32);
  badStrUtf8.u8(0xff).u8(2).u32(5).varint(1).varint(0).u8(1).varint(2).u8(0xc0).u8(0xaf).varint(0);
  assert.throws(() => validateTypedStyleRecord(badStrUtf8.finish()), /UTF-8/i);

  assert.throws(() => validateTypedStyleRecord(Uint8Array.of(0xff, 2, 1, 0, 0, 0, 1, 0, 2, 0x00, 0x00)), /out of bounds/i);

  // varint 第 5 字节溢出位（0x10）拒绝
  assert.throws(() => validateTypedStyleRecord(Uint8Array.of(0xff, 2, 1, 0, 0, 0, 0x80, 0x80, 0x80, 0x80, 0x10)), /overflow/i);
});

test('typed StyleRecord validator composes with real LK2 Full frame style table offsets', () => {
  const styleA = buildTypedStyle({ fontMetricsId: 777, known: [[STYLE_FIELD_KEYS.indexOf('width'), 1, '100px']] });
  const styleB = buildTypedStyle({ fontMetricsId: 0, known: [], extras: [] });

  const writer = new ByteWriter(256);
  writer.fixedAscii(LK2_MAGIC, 4).u16(2).u8(LK2_KIND_FULL).u8(FLAG_TYPED_STYLE).u32(9);
  writer.f32(360).f32(640).f32(3);
  writer.utf8('game:sheet');
  // Full body: root_count + root_ids; style_count + (style_id, StyleRecord)*; text_count...
  writer.varint(1).varint(42); // root_count=1, root_id=42
  writer.varint(2);
  writer.varint(11); // style_id 11
  writer.raw(styleA);
  writer.varint(12); // style_id 12
  writer.raw(styleB);
  writer.varint(0); // text_count=0
  writer.varint(0); // node_count=0

  const frame = writer.finish().slice();
  const header = validateLk2Header(frame);
  const r = new ByteReader(frame, header.bodyOffset, frame.byteLength - header.bodyOffset);
  assert.equal(r.varint(), 1);
  assert.equal(r.varint(), 42);
  assert.equal(r.varint(), 2);
  assert.equal(r.varint(), 11);
  const styleAOffset = header.bodyOffset + r.offset;
  const parsedA = validateTypedStyleRecord(frame, styleAOffset);
  assert.equal(parsedA.fields[0].key, 'width');
  assert.equal(parsedA.fields[0].value, '100px');
  assert.equal(styleAOffset + parsedA.byteLength, parsedA.nextOffset);
  r.offset = parsedA.nextOffset - header.bodyOffset;
  assert.equal(r.varint(), 12);
  const parsedB = validateTypedStyleRecord(frame, header.bodyOffset + r.offset);
  assert.equal(parsedB.isEmpty, true);
  r.offset = parsedB.nextOffset - header.bodyOffset;
  assert.equal(r.varint(), 0);
  assert.equal(r.varint(), 0);
  assert.equal(r.remaining(), 0);
});
