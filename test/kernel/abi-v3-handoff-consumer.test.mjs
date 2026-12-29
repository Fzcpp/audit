// M242: core ABI v3 layout handoff consumer slice S5-2a contract.
//
// Checks that can run against the default (feature-off) checkout:
//   - `abi-v3 = ["abi-v2"]` is declared default-off in Cargo.toml and the
//     committed default dist stays the v1 artifact (34 air_layout_* / 37 exports);
//   - v2_abi.rs gates the 2 consumer exports + error base 44 mapping + Handoff
//     error variant behind `#[cfg(feature = "abi-v3")]` and calls
//     audit_arena::handoff::resolve for STYLE_ROWS / STYLE_UST1 with borrowed
//     &[u32] slices (no intermediate Vec), rejecting canonical UST1 and AIRS;
//   - core_embed.rs cfg splits 34 / 40 / 44 (M242 + M247 completed the full
//     core ABI v3 layout surface of 44 exports: 40 v2 + 2 consumers + 2
//     producers) and the abi-v3 EXPORTS table lists all four handoff names sorted;
//   - the Rust integration test `tests/abi_v3_handoff.rs` is cfg(abi-v3) gated
//     and covers corpus parity + the negative matrix.
//
// When an abi-v3 wasm artifact is available (env AUDIT_LAYOUT_ABI_V3_WASM or
// out/abi-v3-layout/audit_layout_kernel.wasm, built with
// `cargo build --release --target wasm32-unknown-unknown --features abi-v3`),
// an additional wasm-level test pins the 44 function / 47 export surface and
// the invalid-handle / invalid-id status codes; it skips cleanly on a checkout
// without Rust.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CRATE_DIR = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel');
const DIST_WASM = path.join(CRATE_DIR, 'dist', 'audit_layout_kernel.wasm');
const VS_WASM = path.join(AUDIT_DIR, 'out', 'abi-v3-layout', 'audit_layout_kernel.wasm');

const V3_EXPORTS = Object.freeze([
  'air_layout_set_side_tables_ust1_from_segment',
  'air_layout_set_tree_from_segments',
  'air_layout_publish_segments',
  'air_layout_segment_id',
]);

const V2_EXPORTS_COUNT = 40;
const V3_EXPORTS_COUNT = 44;

function readCrateFile(rel) {
  return readFileSync(path.join(CRATE_DIR, rel), 'utf8').replace(/\r\n?/g, '\n');
}

test('M242 abi-v3 Cargo feature is implied-v2, default-off; default dist stays v1 34/37', () => {
  const cargoToml = readCrateFile('Cargo.toml');
  assert.match(cargoToml, /\[features\]\n/);
  assert.match(cargoToml, /^default = \[\]$/m);
  assert.match(cargoToml, /^abi-v2 = \[\]$/m);
  assert.match(cargoToml, /^abi-v3 = \["abi-v2"\]$/m);

  const module = new WebAssembly.Module(readFileSync(DIST_WASM));
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  assert.equal(airLayout.length, 34, 'default dist keeps 34 air_layout_* exports');
  assert.equal(names.length, 37, '34 air_layout_* + memory + __data_end + __heap_base');
  for (const name of V3_EXPORTS) {
    assert.equal(airLayout.includes(name), false, `${name} must not be in the default dist`);
  }
});

test('M242 v2_abi.rs gates the 2 exports, error base 44 and Handoff mapping under abi-v3', () => {
  const v2Abi = readCrateFile('src/v2_abi.rs');

  const setTreeSig = new RegExp(
    '#\\[cfg\\(feature = "abi-v3"\\)\\]\\n#\\[no_mangle\\]\\n(?:#\\[[^\\n]*\\]\\n)*pub extern "C" fn air_layout_set_tree_from_segments\\(\\s*' +
      'handle: u32,\\s*header_ptr: \\*const V2AbiHeader,\\s*parent_index: \\*const i32,\\s*style_id: \\*const u32,\\s*' +
      'flags: \\*const u32,\\s*text_run_id: \\*const u32,\\s*intrinsic_w: \\*const f32,\\s*intrinsic_h: \\*const f32,\\s*' +
      'col_span: \\*const u16,\\s*row_span: \\*const u16,\\s*external_node_id: \\*const u32,\\s*style_segment_id: u32,?\\s*\\) -> u32',
  );
  assert.match(v2Abi, setTreeSig, 'air_layout_set_tree_from_segments signature is frozen');

  const sideSig = new RegExp(
    '#\\[cfg\\(feature = "abi-v3"\\)\\]\\n#\\[no_mangle\\]\\n(?:#\\[[^\\n]*\\]\\n)*pub extern "C" fn air_layout_set_side_tables_ust1_from_segment\\(\\s*' +
      'handle: u32,\\s*segment_id: u32,?\\s*\\) -> u32',
  );
  assert.match(v2Abi, sideSig, 'air_layout_set_side_tables_ust1_from_segment signature is frozen');

  assert.match(v2Abi, /#\[cfg\(feature = "abi-v3"\)\]\npub const V2_ABI_ERR_HANDOFF_BASE: u32 = 44;/);
  assert.match(v2Abi, /#\[cfg\(feature = "abi-v3"\)\]\npub const V2_ABI_ERR_HANDOFF_MAX: u32 = V2_ABI_ERR_HANDOFF_BASE \+ 10;/);
  assert.equal(44 + 10, 54, 'codes 0..=10 map to 44..=54');
  assert.match(
    v2Abi,
    /#\[cfg\(feature = "abi-v3"\)\]\n\s*Handoff\(audit_arena::handoff::SegmentError\),/,
  );
  assert.match(
    v2Abi,
    /#\[cfg\(feature = "abi-v3"\)\]\n\s*V2AbiError::Handoff\(error\) => V2_ABI_ERR_HANDOFF_BASE \+ error\.code\(\),/,
  );
  // Pre-existing error constants stay before the handoff base.
  assert.match(v2Abi, /pub const V2_ABI_ERR_ARENA_POINTER: u32 = 43;/);

  // STYLE_ROWS consumer: resolve(kind=STYLE_ROWS), checked style_count*512,
  // borrowed &[u32] slice passed to set_tree_flat_styles_borrowed (no Vec).
  assert.match(v2Abi, /fn borrow_style_rows_segment<'a>\(\s*style_count: u32,\s*segment_id: u32,\s*\) -> Result<&'a \[u32\], V2AbiError>/);
  assert.match(v2Abi, /audit_arena::handoff::KIND_STYLE_ROWS/);
  assert.match(v2Abi, /\.checked_mul\(TYPED_STYLE_STRIDE_WORDS\)/);
  assert.match(v2Abi, /\.and_then\(\|words\| words\.checked_mul\(4\)\)/);
  assert.match(v2Abi, /SetTreeStyleRows::Segment\(segment_id\) => \{\s*borrow_style_rows_segment\(header\.style_count, segment_id\)\?\s*\}/);
  assert.match(v2Abi, /set_tree_flat_styles_borrowed\(header, columns, flat_styles\)\?/);
  assert.match(v2Abi, /let bytes = audit_arena::handoff::resolve\(segment_id, kind, expected_len, align\)\s*\.map_err\(V2AbiError::Handoff\)\?;/);

  // STYLE_UST1 consumer: kind STYLE_UST1, len%4, align 4, non-canonical UST1
  // only (AIRS / canonical rejected before set_side_tables_words).
  assert.match(v2Abi, /audit_arena::handoff::KIND_STYLE_UST1/);
  assert.match(v2Abi, /if desc\.len % 4 != 0 \{/);
  assert.match(v2Abi, /audit_ust1::UST1_MAGIC/);
  assert.match(v2Abi, /audit_ust1::FLAG_CANONICAL_SORTED_ROWS/);
  assert.match(v2Abi, /audit_ust1::UST1_HEADER_WORDS/);
  assert.match(v2Abi, /slot\.session\.set_side_tables_words\(words\)/);
});

test('M242/M247 core_embed cfg splits 34 / 40 / 44 and lists the 4 abi-v3 exports sorted', () => {
  const coreEmbed = readCrateFile('src/core_embed.rs');

  assert.match(coreEmbed, /#\[cfg\(not\(feature = "abi-v2"\)\)\]\npub const EXPORT_COUNT: usize = 34;/);
  assert.match(
    coreEmbed,
    /#\[cfg\(all\(feature = "abi-v2", not\(feature = "abi-v3"\)\)\)\]\npub const EXPORT_COUNT: usize = 40;/,
  );
  assert.match(coreEmbed, /#\[cfg\(feature = "abi-v3"\)\]\npub const EXPORT_COUNT: usize = 44;/);
  // No bare abi-v2 table survives the v3 split (it would also compile for abi-v3).
  assert.equal(coreEmbed.includes('#[cfg(feature = "abi-v2")]\npub const EXPORTS'), false);
  assert.equal(coreEmbed.includes('#[cfg(feature = "abi-v2")]\nfn export_symbol_table'), false);

  const v3Start = coreEmbed.indexOf('#[cfg(feature = "abi-v3")]\npub const EXPORTS');
  assert.notEqual(v3Start, -1, 'abi-v3 EXPORTS table exists');
  const v3End = coreEmbed.indexOf('];', v3Start);
  const v3Table = coreEmbed.slice(v3Start, v3End);
  const v3Names = [...v3Table.matchAll(/"(air_layout_[a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.equal(v3Names.length, V3_EXPORTS_COUNT, 'abi-v3 table lists 44 exports');
  assert.equal(new Set(v3Names).size, V3_EXPORTS_COUNT, 'abi-v3 exports unique');
  assert.deepEqual(v3Names, [...v3Names].sort(), 'abi-v3 exports sorted');
  for (const name of V3_EXPORTS) {
    assert.ok(v3Names.includes(name), `${name} listed in abi-v3 EXPORTS`);
  }
  assert.ok(v3Names.includes('air_layout_set_text_options'), 'abi-v3 keeps abi-v2 exports');

  const v2Start = coreEmbed.indexOf(
    '#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]\npub const EXPORTS',
  );
  assert.notEqual(v2Start, -1, 'abi-v2 EXPORTS table keeps the not(abi-v3) split');
  const v2Table = coreEmbed.slice(v2Start, coreEmbed.indexOf('];', v2Start));
  const v2Names = [...v2Table.matchAll(/"(air_layout_[a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.equal(v2Names.length, V2_EXPORTS_COUNT, 'abi-v2 table stays 40 exports');
  for (const name of V3_EXPORTS) {
    assert.equal(v2Names.includes(name), false, `${name} must not be in the abi-v2 table`);
  }

  const v3SymbolsStart = coreEmbed.indexOf('#[cfg(feature = "abi-v3")]\nfn export_symbol_table');
  assert.notEqual(v3SymbolsStart, -1);
  const v3Symbols = coreEmbed.slice(v3SymbolsStart, coreEmbed.indexOf('\n}', v3SymbolsStart));
  for (const name of V3_EXPORTS) {
    assert.ok(
      v3Symbols.includes(`crate::v2_abi::${name} as *const ()`),
      `${name} retained in abi-v3 export_symbol_table`,
    );
  }
});

test('M242 Rust integration test is abi-v3 gated and covers the negative matrix', () => {
  const testSource = readCrateFile('tests/abi_v3_handoff.rs').replace(/\r\n?/g, '\n');
  assert.match(testSource, /^\/\/! M242[\s\S]*^#!\[cfg\(feature = "abi-v3"\)\]$/m);
  for (const needle of [
    'air_layout_set_tree_from_segments',
    'air_layout_set_side_tables_ust1_from_segment',
    'SegmentError::KindMismatch',
    'SegmentError::LenMismatch',
    'SegmentError::Misaligned',
    'SegmentError::StaleGeneration',
    'SegmentError::StaleEpoch',
    'canonical',
    'AIRS-to-segment',
    'set_tree_from_segments_matches_staged_path_on_corpus',
    'side_tables_ust1_from_segment_matches_staged_path',
  ]) {
    assert.ok(testSource.includes(needle), `integration test covers ${needle}`);
  }
  // Source-level state-hash atomicity unit test in v2_abi.rs.
  const v2Abi = readCrateFile('src/v2_abi.rs');
  assert.match(v2Abi, /#\[cfg\(feature = "abi-v3"\)\]\n\s*mod abi_v3_handoff_tests \{/);
  assert.ok(v2Abi.includes('m242_handoff_failures_leave_session_state_and_output_digest_bit_identical'));
});

test('M242/M247 abi-v3 wasm surface (optional artifact) exposes 44 functions / 47 exports', async (t) => {
  const wasmPath = process.env.AUDIT_LAYOUT_ABI_V3_WASM || VS_WASM;
  if (!existsSync(wasmPath)) {
    t.skip('abi-v3 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features abi-v3');
    return;
  }
  const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
  const api = instance.exports;
  const names = Object.keys(api);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  assert.equal(airLayout.length, V3_EXPORTS_COUNT, '44 air_layout_* function exports');
  assert.equal(names.length, 47, '44 functions + memory + __data_end + __heap_base');
  for (const name of V3_EXPORTS) {
    assert.equal(typeof api[name], 'function', `${name} exported`);
  }

  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0);
  // Invalid id (0) → 44 + InvalidId(1) = 45, atomically.
  assert.equal(api.air_layout_set_side_tables_ust1_from_segment(handle, 0), 45);
  assert.equal(api.air_layout_set_side_tables_ust1_from_segment(0, 0), 32);
  // set_tree_from_segments: null header → NULL_POINTER (29) when handle valid;
  // invalid handle → 32 before pointer validation.
  const nullHeader = api.air_layout_set_tree_from_segments(handle, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  assert.equal(nullHeader, 29);
  const badHandle = api.air_layout_set_tree_from_segments(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  assert.equal(badHandle, 32);
  api.air_layout_session_free(handle);
});
