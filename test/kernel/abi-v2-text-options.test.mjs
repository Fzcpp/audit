// M205: abi-v2 layout text outputs contract checks that can run against the
// default (feature-off) checkout:
//   - `abi-v2` Cargo feature exists and is default off;
//   - the committed v1 dist artifact stays 34 air_layout_* / 37 exports with
//     none of the 6 additive CAP_TEXT exports;
//   - the source declares the +6 exports / LayoutGlyphRow 64B / FCH1 constants
//     behind `#[cfg(feature = "abi-v2")]`;
//   - the JS layoutText parity corpus fixture matches a fresh JS computation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIT_DIR,
  FIXTURE_DIR,
  PARITY_CORPUS_PATH,
  PARITY_FONT_PATH,
  buildParityCorpus,
} from './text-layout-parity-corpus.mjs';
import { decodeFontAsset } from '../../src/air-font/font-asset.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CRATE_DIR = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel');
// M131: layout is linked into the unified core; the standalone layout dist is
// retired. The unified core links abi-v3 + text-layout-v1 + sticky-v1 +
// math-expr-v1, so the abi-v2 additive exports are present (not feature-off).
const DIST_WASM = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

const ADDITIVE_EXPORTS = Object.freeze([
  'air_layout_glyphs_count',
  'air_layout_glyphs_ptr',
  'air_layout_glyphs_stride',
  'air_layout_set_text_options',
  'air_layout_text_out_len',
  'air_layout_text_out_ptr',
]);

test('M205 abi-v2 Cargo feature is declared default-off; unified core links the abi-v2 exports', () => {
  const cargoToml = readFileSync(path.join(CRATE_DIR, 'Cargo.toml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(cargoToml, /\[features\]\n/);
  assert.match(cargoToml, /^default = \[\]$/m);
  assert.match(cargoToml, /^abi-v2 = \[\]$/m);

  const module = new WebAssembly.Module(readFileSync(DIST_WASM));
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'unified core has zero wasm imports');
  assert.ok(airLayout.length >= 34, 'unified core carries the base air_layout_* surface');
  for (const name of ADDITIVE_EXPORTS) {
    assert.equal(airLayout.includes(name), true, `${name} must be linked into the unified core`);
  }
});

test('M205 abi-v2 source gates the +6 exports, LayoutGlyphRow 64B and FCH1 constants', () => {
  const v2Abi = readFileSync(path.join(CRATE_DIR, 'src', 'v2_abi.rs'), 'utf8').replace(/\r\n/g, '\n');
  const coreEmbed = readFileSync(path.join(CRATE_DIR, 'src', 'core_embed.rs'), 'utf8').replace(/\r\n/g, '\n');
  for (const name of ADDITIVE_EXPORTS) {
    const fnPattern = new RegExp(
      `#\\[cfg\\(feature = "abi-v2"\\)\\]\\n#\\[no_mangle\\]\\npub extern "C" fn ${name}\\b`,
    );
    assert.match(v2Abi, fnPattern, `${name} must be a cfg(feature = "abi-v2") export`);
    assert.ok(coreEmbed.includes(`${name},`), `${name} must be listed in the abi-v2 core_embed table`);
  }
  assert.match(v2Abi, /pub const V2_TEXT_OPT_RUST_PIPELINE: u32 = 1 << 0;/);
  assert.match(v2Abi, /pub const V2_TEXT_OPT_EMIT_GLYPHS: u32 = 1 << 1;/);
  assert.match(v2Abi, /pub const V2_ABI_GLYPH_STRIDE_BYTES: usize = 64;/);
  assert.match(v2Abi, /pub const V2_ABI_GLYPH_STRIDE_WORDS: usize = 16;/);
  assert.match(v2Abi, /pub const V2_ABI_GLYPH_FLAG_HIDDEN: u32 = 1 << 0;/);
  assert.match(v2Abi, /pub const V2_ABI_GLYPH_FLAG_MISSING: u32 = 1 << 6;/);
  assert.match(v2Abi, /pub const V2_ABI_FCH1_MAGIC: \[u8; 4\] = \*b"FCH1";/);
  assert.match(v2Abi, /pub const V2_ABI_FCH1_VERSION: u32 = 1;/);
  assert.match(v2Abi, /pub const V2_ABI_ERR_INVALID_TEXT_OPTIONS: u32 = 41;/);
  assert.match(v2Abi, /pub const V2_ABI_ERR_FONT_CHAIN_DECODE: u32 = 42;/);
  for (let offset = 0; offset <= 60; offset += 4) {
    assert.ok(v2Abi.includes(`= ${offset};`), `glyph offset ${offset} must be declared`);
  }
  // M242 cfg split: the 40-function v2 table is compiled only for
  // all(abi-v2, not(abi-v3)); abi-v3 (implies abi-v2) has its own table.
  const abiV2Start = coreEmbed.indexOf(
    '#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), not(feature = "sticky-v1"), not(feature = "hooks-v1")))]\n// abi-v2\ndefine_exports!(40, [',
  );
  assert.ok(abiV2Start >= 0, 'abi-v2 define_exports!(40, [...]) table must exist');
  const abiV2Table = coreEmbed.slice(abiV2Start, coreEmbed.indexOf(']);', abiV2Start));
  for (const name of ADDITIVE_EXPORTS) {
    assert.ok(abiV2Table.includes(`${name},`), `${name} must be in the abi-v2 EXPORTS table`);
  }
});

test('M205 text-layout parity corpus matches fresh JS layoutText output', () => {
  assert.ok(existsSync(PARITY_FONT_PATH), 'pipeline FAF1 fixture must exist');
  assert.ok(existsSync(PARITY_CORPUS_PATH), 'parity corpus fixture must exist');
  const stored = JSON.parse(readFileSync(PARITY_CORPUS_PATH, 'utf8'));
  const fresh = buildParityCorpus();
  assert.deepEqual(stored, fresh, 'committed parity corpus must match current JS layoutText');
  assert.equal(fresh.cases.length, 12);
  assert.equal(fresh.cases[0].expected.textOut, 'AV');
  const tabular = fresh.cases.find((entry) => entry.name === 'tabular_nums_digits');
  assert.ok(tabular, 'tabular-nums case present');
  assert.ok(tabular.expected.lines[0].clusters.filter((cluster) => cluster.tabular).length >= 5);
});

test('M205 FCH1 fixture embeds two valid FAF1 faces (primary + fallback)', () => {
  const chainPath = path.join(FIXTURE_DIR, 'font_chain_fch1.bin');
  const bytes = readFileSync(chainPath);
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'FCH1');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getUint32(4, true), 1);
  assert.equal(dv.getUint32(8, true), 2);
  const off0 = dv.getUint32(12, true);
  const len0 = dv.getUint32(16, true);
  const off1 = dv.getUint32(20, true);
  const len1 = dv.getUint32(24, true);
  assert.equal(off0 % 4, 0);
  assert.equal(off1 % 4, 0);
  assert.ok(off0 >= 28 && off0 + len0 <= bytes.byteLength);
  assert.ok(off1 >= off0 + len0 && off1 + len1 <= bytes.byteLength);
  const face0 = decodeFontAsset(bytes.subarray(off0, off0 + len0));
  const face1 = decodeFontAsset(bytes.subarray(off1, off1 + len1));
  const separateFace0 = decodeFontAsset(readFileSync(PARITY_FONT_PATH));
  assert.equal(face0.faceIndex, 0);
  assert.equal(face1.faceIndex, 1);
  assert.deepEqual(face0.codePoints, separateFace0.codePoints);
  assert.deepEqual(face0.advances, separateFace0.advances);
  assert.equal(face1.codePoints.includes(0x4e2d), true);

  // Every non-hidden cluster code point used by the parity corpus is covered by face0.
  const corpus = buildParityCorpus();
  for (const entry of corpus.cases) {
    for (const line of entry.expected.lines) {
      for (const cluster of line.clusters) {
        if (cluster.hidden) continue;
        assert.equal(
          face0.codePoints.includes(cluster.codePoint),
          true,
          `${entry.name}: U+${cluster.codePoint.toString(16)} must be in face0 fixture`,
        );
      }
    }
  }
});
