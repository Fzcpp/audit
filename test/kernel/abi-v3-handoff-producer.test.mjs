// M247: core ABI v3 layout handoff producer slice S5-2b contract.
//
// Checks that can run against the default (feature-off) checkout:
//   - `abi-v3 = ["abi-v2"]` is declared default-off in Cargo.toml;
//   - v2_abi.rs gates `air_layout_publish_segments` / `air_layout_segment_id`
//     behind `#[cfg(feature = "abi-v3")]`, publishes 9 layout kinds atomically
//     through `audit_arena::handoff::publish_batch` (SegmentSpec, owner
//     ArenaSlot::Layout + OWNER_NS_LAYOUT + handle + output_generation) with
//     per-kind alignments, null/0 empty buffers, 44 + SegmentError codes, and
//     invalidation hooks on every mutating export;
//   - sticky / pseudo tables are Vec<u32> (4-byte aligned) and
//     output_generation + LAYOUT_TREE_LINKS/LAYOUT_CHILDREN are built from the
//     base V2Session columns/CSR (node count mismatch fails closed);
//   - core_embed.rs cfg splits 34 / 40 / 44 and lists both producer exports;
//   - the Rust integration test `tests/abi_v3_handoff_producer.rs` is
//     cfg(abi-v3) gated and covers parity + the negative matrix.
//
// M131: the committed layout dist is retired and layout is linked into the
// unified core (`crates/audit-core/dist-v5/audit_core.wasm`), which carries
// the producer exports; the wasm-level lifecycle test below runs against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CRATE_DIR = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel');
const DIST_WASM = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const VS_WASM = path.join(AUDIT_DIR, 'out', 'abi-v3-layout', 'audit_layout_kernel.wasm');

const PRODUCER_EXPORTS = Object.freeze([
  'air_layout_publish_segments',
  'air_layout_segment_id',
]);
const V3_EXPORTS_COUNT = 44;
const V2_EXPORTS_COUNT = 40;
const V3_WASM_EXPORTS_COUNT = 47;
const LAYOUT_KINDS = Object.freeze([3, 4, 5, 6, 8, 9, 10, 11, 12]);

function readCrateFile(rel) {
  return readFileSync(path.join(CRATE_DIR, rel), 'utf8').replace(/\r\n?/g, '\n');
}

function coreEmbedTable(label, count) {
  const coreEmbed = readCrateFile('src/core_embed.rs');
  const marker = `// ${label}\ndefine_exports!(${count}, [`;
  const start = coreEmbed.indexOf(marker);
  assert.notEqual(start, -1, `${label} define_exports!(${count}, [...]) table must exist`);
  const open = coreEmbed.indexOf('[', start);
  const end = coreEmbed.indexOf(']);', open);
  assert.notEqual(end, -1, `${label} define_exports! table must close`);
  return [...coreEmbed.slice(open, end).matchAll(/(air_layout_[a-z0-9_]+)/g)].map((m) => m[1]);
}

test('M247 abi-v3 producer feature is default-off; unified core exposes the producer exports', () => {
  const cargoToml = readCrateFile('Cargo.toml');
  assert.match(cargoToml, /^default = \[\]$/m);
  assert.match(cargoToml, /^abi-v2 = \[\]$/m);
  assert.match(cargoToml, /^abi-v3 = \["abi-v2"\]$/m);

  const module = new WebAssembly.Module(readFileSync(DIST_WASM));
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'unified core has zero wasm imports');
  assert.ok(airLayout.length >= 34, 'unified core carries the base air_layout_* surface');
  for (const name of PRODUCER_EXPORTS) {
    assert.equal(airLayout.includes(name), true, `${name} must be linked into the unified core`);
  }
});

test('M247 v2_abi.rs gates the 2 producer exports, publish_batch, per-kind align and tree links', () => {
  const v2Abi = readCrateFile('src/v2_abi.rs');

  const publishSig = new RegExp(
    '#\\[cfg\\(feature = "abi-v3"\\)\\]\\n#\\[no_mangle\\]\\n(?:#\\[[^\\n]*\\]\\n)*pub extern "C" fn air_layout_publish_segments\\(\\s*handle: u32,?\\s*\\) -> u32',
  );
  assert.match(v2Abi, publishSig, 'air_layout_publish_segments signature is frozen');
  const segmentIdSig = new RegExp(
    '#\\[cfg\\(feature = "abi-v3"\\)\\]\\n#\\[no_mangle\\]\\n(?:#\\[[^\\n]*\\]\\n)*pub extern "C" fn air_layout_segment_id\\(\\s*handle: u32,\\s*kind: u32,?\\s*\\) -> u32',
  );
  assert.match(v2Abi, segmentIdSig, 'air_layout_segment_id signature is frozen');

  // Atomic multi-kind publish via publish_batch with the Layout owner identity.
  assert.match(v2Abi, /audit_arena::handoff::publish_batch\(&specs\)/);
  assert.match(v2Abi, /use audit_arena::handoff::SegmentSpec;/);
  assert.match(v2Abi, /audit_arena::ArenaSlot::Layout/);
  assert.match(v2Abi, /audit_arena::handoff::OWNER_NS_LAYOUT/);
  assert.match(v2Abi, /audit_arena::handoff::invalidate_owner\(audit_arena::ArenaSlot::Layout, handle\)/);

  // Per-kind alignment constants (M237: ROWS 8, LINES 4, STICKY 4, PSEUDO 4,
  // CLIP_WORDS 4, GLYPHS 8, TEXT_OUT 1, TREE_LINKS 4, CHILDREN 4).
  for (const [name, value] of [
    ['V2_ABI_SEGMENT_ALIGN_ROWS', 8],
    ['V2_ABI_SEGMENT_ALIGN_LINES', 4],
    ['V2_ABI_SEGMENT_ALIGN_GLYPHS', 8],
    ['V2_ABI_SEGMENT_ALIGN_TEXT_OUT', 1],
    ['V2_ABI_SEGMENT_ALIGN_STICKY', 4],
    ['V2_ABI_SEGMENT_ALIGN_PSEUDO', 4],
    ['V2_ABI_SEGMENT_ALIGN_CLIP_WORDS', 4],
    ['V2_ABI_SEGMENT_ALIGN_TREE_LINKS', 4],
    ['V2_ABI_SEGMENT_ALIGN_CHILDREN', 4],
  ]) {
    assert.match(
      v2Abi,
      new RegExp(`#\\[cfg\\(feature = "abi-v3"\\)\\]\\npub const ${name}: u32 = ${value};`),
      `${name} must be ${value}`,
    );
  }
  // Tree links: 12 u32 = 48 B node rows; 9-kind publish order.
  assert.match(v2Abi, /pub const V2_ABI_TREE_LINK_STRIDE_WORDS: usize = 12;/);
  assert.match(v2Abi, /pub const V2_ABI_TREE_LINK_STRIDE_BYTES: usize = V2_ABI_TREE_LINK_STRIDE_WORDS \* 4;/);
  const kindsStart = v2Abi.indexOf('pub const LAYOUT_SEGMENT_KINDS: [u32; 9] = [');
  assert.notEqual(kindsStart, -1, 'LAYOUT_SEGMENT_KINDS table exists');
  const kindsBlock = v2Abi.slice(kindsStart, v2Abi.indexOf('];', kindsStart));
  const kindNames = [...kindsBlock.matchAll(/KIND_LAYOUT_[A-Z_]+/g)].map((m) => m[0]);
  assert.deepEqual(kindNames, [
    'KIND_LAYOUT_ROWS',
    'KIND_LAYOUT_LINES',
    'KIND_LAYOUT_GLYPHS',
    'KIND_LAYOUT_TEXT_OUT',
    'KIND_LAYOUT_STICKY',
    'KIND_LAYOUT_PSEUDO',
    'KIND_LAYOUT_CLIP_WORDS',
    'KIND_LAYOUT_TREE_LINKS',
    'KIND_LAYOUT_CHILDREN',
  ]);
  // Empty buffers publish null ptr + len 0.
  assert.match(v2Abi, /fn segment_ptr<T>\(slice: &\[T\]\) -> \*const u8 \{\s*if slice\.is_empty\(\) \{\s*std::ptr::null\(\)/);
  // Status 33 before output; 44 + LenMismatch on node count mismatch.
  assert.match(v2Abi, /if !session\.has_output\(\) \{\s*return Err\(V2AbiError::SessionNotReady\);\s*\}/);
  assert.match(v2Abi, /if session\.output_rows\(\)\.len\(\) != session\.node_count\(\) \{\s*return Err\(V2AbiError::Handoff\(\s*audit_arena::handoff::SegmentError::LenMismatch,\s*\)\);\s*\}/);

  // Aligned sticky/pseudo word buffers + output_generation.
  assert.match(v2Abi, /sticky_words: Vec<u32>,/);
  assert.match(v2Abi, /pseudo_words: Vec<u32>,/);
  assert.match(v2Abi, /fn pack_sticky_row_words\(rows: &\[StickyOutputRow\]\) -> Vec<u32>/);
  assert.match(v2Abi, /fn pack_pseudo_row_words\(rows: &\[PseudoRowMeta\]\) -> Vec<u32>/);
  assert.match(v2Abi, /#\[cfg\(feature = "abi-v3"\)\]\n\s*output_generation: u32,/);
  assert.match(v2Abi, /self\.output_generation = self\.output_generation\.saturating_add\(1\);/);
  assert.match(v2Abi, /fn rebuild_tree_link_outputs\(&mut self\)/);
  // 12 mutating handle exports + session_free hook the invalidation helper.
  const hookCount = (v2Abi.match(/invalidate_session_segments\(handle, &mut slot\.session\);/g) || []).length;
  assert.ok(hookCount >= 12, `expected >= 12 invalidation hooks, found ${hookCount}`);
});

test('M247 core_embed cfg splits 34 / 40 / 44 and lists both producer exports sorted', () => {
  const coreEmbed = readCrateFile('src/core_embed.rs');
  // M591 refactored the export tables into `define_exports!(N, [...])` arms
  // (one per feature combination); the default/abi-v2/abi-v3 arms keep the
  // 34 / 40 / 44 counts.
  assert.match(coreEmbed, /\/\/ default\ndefine_exports!\(34, \[/);
  assert.match(coreEmbed, /\/\/ abi-v2\ndefine_exports!\(40, \[/);
  assert.match(coreEmbed, /\/\/ abi-v3\ndefine_exports!\(44, \[/);

  const v3Names = coreEmbedTable('abi-v3', V3_EXPORTS_COUNT);
  assert.equal(v3Names.length, V3_EXPORTS_COUNT, 'abi-v3 table lists 44 exports');
  assert.equal(new Set(v3Names).size, V3_EXPORTS_COUNT, 'abi-v3 exports unique');
  assert.deepEqual(v3Names, [...v3Names].sort(), 'abi-v3 exports sorted');
  for (const name of PRODUCER_EXPORTS) {
    assert.ok(v3Names.includes(name), `${name} listed in abi-v3 EXPORTS`);
  }
  // The macro maps every table ident to `crate::v2_abi::$name`; only the five
  // `air_layout_text_*` idents have a dedicated `export_sym!` arm.
  assert.match(coreEmbed, /\(\$name:ident\) => \{ crate::v2_abi::\$name \};/);

  const v2Names = coreEmbedTable('abi-v2', V2_EXPORTS_COUNT);
  for (const name of PRODUCER_EXPORTS) {
    assert.equal(v2Names.includes(name), false, `${name} must not be in the abi-v2 table`);
  }
});

test('M247 Rust integration test is abi-v3 gated and covers parity + negatives', () => {
  const testSource = readCrateFile('tests/abi_v3_handoff_producer.rs');
  assert.match(testSource, /^\/\/! M247[\s\S]*^#!\[cfg\(feature = "abi-v3"\)\]$/m);
  for (const needle of [
    'air_layout_publish_segments',
    'air_layout_segment_id',
    'KIND_LAYOUT_ROWS',
    'KIND_LAYOUT_TREE_LINKS',
    'KIND_LAYOUT_CHILDREN',
    'SegmentError::TableFullOrOom',
    'SegmentError::LenMismatch',
    'SegmentError::StaleGeneration',
    'SegmentError::KindMismatch',
    'SegmentError::Misaligned',
    'ERR_SESSION_NOT_READY',
    'ERR_INVALID_HANDLE',
    'relayout_viewport',
    'apply_delta',
    'set_tree_from_segments',
    'set_side_tables_ust1_from_segment',
    'set_clip_shapes',
    'set_pseudo_specs',
    'set_text_options',
    'register_font_asset',
    'stage_text_run',
    'session_free',
    'pseudo expansion',
    'parity hash',
    'fnv1a64',
  ]) {
    assert.ok(testSource.includes(needle), `integration test covers ${needle}`);
  }
  // Source-level generation / tree-link unit tests in v2_abi.rs.
  const v2Abi = readCrateFile('src/v2_abi.rs');
  assert.match(v2Abi, /#\[cfg\(feature = "abi-v3"\)\]\n\s*mod abi_v3_handoff_producer_tests \{/);
  for (const name of [
    'm247_output_generation_bumps_per_successful_relayout_and_survives_failures',
    'm247_tree_link_words_match_columns_csr_and_output_rects',
    'm247_sticky_and_pseudo_words_are_4_byte_aligned_le_bytes',
  ]) {
    assert.ok(v2Abi.includes(name), `unit test ${name} present`);
  }
});

// ---------------------------------------------------------------------------
// Optional wasm runtime surface
// ---------------------------------------------------------------------------

const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const ERR_OK = 0;
const ERR_INVALID_HANDLE = 32;
const ERR_SESSION_NOT_READY = 33;

function makeArena(api) {
  let pos = 0;
  const view = () => new DataView(api.memory.buffer);
  return {
    reserve(bytes) {
      const base = api.air_layout_input_ensure_capacity(bytes + 64);
      assert.notEqual(base, 0);
      assert.equal(base % 4, 0);
      pos = base;
    },
    alloc(bytes) {
      pos = (pos + 3) & ~3;
      const ptr = pos;
      pos += bytes;
      return ptr;
    },
    zero(ptr, bytes) {
      new Uint8Array(api.memory.buffer, ptr, bytes).fill(0);
    },
    u32(ptr, value) {
      view().setUint32(ptr, value >>> 0, true);
    },
    i32(ptr, value) {
      view().setInt32(ptr, value | 0, true);
    },
    f32(ptr, value) {
      view().setFloat32(ptr, value, true);
    },
    u16(ptr, value) {
      view().setUint16(ptr, value, true);
    },
  };
}

function writeHeader(arena, ptr, opts) {
  const { nodeCount, styleCount, textRunCount = 0 } = opts;
  arena.u32(ptr, 2); // abi_version
  arena.u32(ptr + 4, HEADER_FULL);
  arena.f32(ptr + 8, 300);
  arena.f32(ptr + 12, 200);
  arena.f32(ptr + 16, 16);
  arena.u32(ptr + 20, nodeCount);
  arena.u32(ptr + 24, styleCount);
  arena.u32(ptr + 28, textRunCount);
  arena.u32(ptr + 32, FONT_ASSET_NONE);
  arena.f32(ptr + 36, 0);
  arena.f32(ptr + 40, 0);
  arena.f32(ptr + 44, 1);
}

function writeBlockStyle(arena, ptr, width, height) {
  arena.zero(ptr, 512);
  arena.u32(ptr + 1 * 4, 2); // display = block
  arena.u32(ptr + 7 * 4, 1); // width unit = px
  arena.f32(ptr + 8 * 4, width);
  arena.u32(ptr + 9 * 4, 1); // height unit = px
  arena.f32(ptr + 10 * 4, height);
}

function segmentIds(api, handle) {
  return LAYOUT_KINDS.map((kind) => api.air_layout_segment_id(handle, kind));
}

test('M247 abi-v3 wasm surface (optional artifact) exposes 44 functions / 47 exports', async (t) => {
  const wasmPath = process.env.AUDIT_LAYOUT_ABI_V3_WASM || VS_WASM;
  if (!existsSync(wasmPath)) {
    t.skip('abi-v3 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features abi-v3');
    return;
  }
  const bytes = readFileSync(wasmPath);
  const module = new WebAssembly.Module(bytes);
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  assert.equal(airLayout.length, V3_EXPORTS_COUNT, '44 air_layout_* function exports');
  assert.equal(names.length, V3_WASM_EXPORTS_COUNT, '44 functions + memory + __data_end + __heap_base');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const api = instance.exports;
  for (const name of PRODUCER_EXPORTS) {
    assert.equal(typeof api[name], 'function', `${name} exported`);
  }

  // Status codes before any output / bad handle.
  const fresh = api.air_layout_session_new();
  assert.notEqual(fresh, 0);
  assert.equal(api.air_layout_publish_segments(fresh), ERR_SESSION_NOT_READY);
  assert.deepEqual(segmentIds(api, fresh), LAYOUT_KINDS.map(() => 0));
  assert.equal(api.air_layout_publish_segments(0), ERR_INVALID_HANDLE);
  assert.equal(api.air_layout_publish_segments(9999), ERR_INVALID_HANDLE);
  for (const kind of [0, 1, 2, 7, 13, 0xffffffff]) {
    assert.equal(api.air_layout_segment_id(fresh, kind), 0, `unknown kind ${kind}`);
  }
  assert.equal(api.air_layout_segment_id(0, 3), 0);
  api.air_layout_session_free(fresh);

  // Minimal 1-node block session through the Layout slot arena.
  const arena = makeArena(api);
  arena.reserve(2048);
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: 1, styleCount: 1 });
  const parent = arena.alloc(4);
  arena.i32(parent, -1);
  const styleId = arena.alloc(4);
  arena.u32(styleId, 0);
  const flags = arena.alloc(4);
  arena.u32(flags, 0);
  const textRunId = arena.alloc(4);
  arena.u32(textRunId, NONE_TEXT_RUN);
  const intrinsicW = arena.alloc(4);
  arena.f32(intrinsicW, 0);
  const intrinsicH = arena.alloc(4);
  arena.f32(intrinsicH, 0);
  const colSpan = arena.alloc(2);
  arena.u16(colSpan, 1);
  const rowSpan = arena.alloc(2);
  arena.u16(rowSpan, 1);
  const externalId = arena.alloc(4);
  arena.u32(externalId, 7);
  const styleTable = arena.alloc(512);
  writeBlockStyle(arena, styleTable, 120, 40);

  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0);
  assert.equal(
    api.air_layout_set_tree(
      handle,
      header,
      parent,
      styleId,
      flags,
      textRunId,
      intrinsicW,
      intrinsicH,
      colSpan,
      rowSpan,
      externalId,
      styleTable,
    ),
    ERR_OK,
  );
  // Tree committed but not laid out yet: still no output.
  assert.equal(api.air_layout_publish_segments(handle), ERR_SESSION_NOT_READY);
  assert.equal(api.air_layout_relayout(handle, header, 0, 0), ERR_OK);
  assert.deepEqual(segmentIds(api, handle), LAYOUT_KINDS.map(() => 0));

  assert.equal(api.air_layout_publish_segments(handle), ERR_OK);
  const first = segmentIds(api, handle);
  for (let i = 0; i < LAYOUT_KINDS.length; i += 1) {
    assert.ok(first[i] > 0, `kind ${LAYOUT_KINDS[i]} live id`);
    if (i > 0) assert.equal(first[i], first[i - 1] + 1, 'consecutive ids in publish order');
  }
  assert.equal(api.air_layout_segment_id(handle, 7), 0, 'FONT_ADVANCES not owned');
  assert.equal(api.air_layout_segment_id(handle, 0), 0);

  // Same-generation republish replaces all 9 segments atomically.
  assert.equal(api.air_layout_publish_segments(handle), ERR_OK);
  const second = segmentIds(api, handle);
  assert.ok(second[0] > first[8], 'republished ids are monotonic');
  for (let i = 1; i < second.length; i += 1) {
    assert.equal(second[i], second[i - 1] + 1);
  }

  // relayout_viewport invalidates cached ids and bumps generation.
  assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 300, 200, 0, 0, 1), ERR_OK);
  assert.deepEqual(segmentIds(api, handle), LAYOUT_KINDS.map(() => 0));
  assert.equal(api.air_layout_publish_segments(handle), ERR_OK);
  const third = segmentIds(api, handle);
  assert.ok(third[0] > second[8]);

  // set_tree invalidates and clears output: publish -> 33.
  assert.equal(
    api.air_layout_set_tree(
      handle,
      header,
      parent,
      styleId,
      flags,
      textRunId,
      intrinsicW,
      intrinsicH,
      colSpan,
      rowSpan,
      externalId,
      styleTable,
    ),
    ERR_OK,
  );
  assert.deepEqual(segmentIds(api, handle), LAYOUT_KINDS.map(() => 0));
  assert.equal(api.air_layout_publish_segments(handle), ERR_SESSION_NOT_READY);

  api.air_layout_session_free(handle);
  assert.equal(api.air_layout_segment_id(handle, 3), 0);
  assert.equal(api.air_layout_publish_segments(handle), ERR_INVALID_HANDLE);
});
