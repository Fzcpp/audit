// M271: layout kernel text gaps contract (soft-hyphen line-end replacement,
// text-align justify expansion, ellipsis provider-glyph metric authority).
// Runs against the committed default (feature-off) artifact: the export
// surface stays frozen at 34 air_layout_* / 37 exports (abi-v2 40 / abi-v3 44)
// and the new semantics ride existing outputs/inputs only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CRATE_DIR = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel');
const DIST_WASM = path.join(CRATE_DIR, 'dist', 'audit_layout_kernel.wasm');

function readCrateFile(rel) {
  return readFileSync(path.join(CRATE_DIR, rel), 'utf8').replace(/\r\n?/g, '\n');
}

test('M271 default dist keeps the frozen 34 air_layout_* / 37 export surface and zero imports', () => {
  const module = new WebAssembly.Module(readFileSync(DIST_WASM));
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  assert.equal(airLayout.length, 34, 'default dist keeps 34 air_layout_* exports');
  assert.equal(names.length, 37, '34 air_layout_* + memory + __data_end + __heap_base');
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'zero wasm imports');
  for (const added of ['air_layout_glyphs_ptr', 'air_layout_set_text_options', 'air_layout_publish_segments']) {
    assert.equal(airLayout.includes(added), false, `${added} stays out of the default artifact`);
  }
  const cargoToml = readCrateFile('Cargo.toml');
  assert.match(cargoToml, /^default = \[\]$/m);
  assert.match(cargoToml, /^abi-v2 = \[\]$/m);
  assert.match(cargoToml, /^abi-v3 = \["abi-v2"\]$/m);
});

test('M271 source encodes the three text gaps via existing outputs/inputs (no new exports)', () => {
  const v2Abi = readCrateFile('src/v2_abi.rs');
  const richOutput = readCrateFile('src/layout/rich_output.rs');
  const textRs = readCrateFile('src/layout/text.rs');
  const compiledStyle = readCrateFile('src/layout/compiled_style.rs');
  const fontBridge = readCrateFile('src/layout/font_run_bridge.rs');

  // No new abi-v3 air_layout_* exports were declared: the abi-v3 surface stays
  // 44 functions (34 + 6 + 4) once the independent sticky-v1 / hooks-v1 /
  // math-expr-v1 feature slices are excluded.
  const exportDecls = [...v2Abi.matchAll(/((?:#\[[^\]]*\]\n)+)pub extern "C" fn (air_layout_[a-z0-9_]+)/g)];
  const baseExports = exportDecls
    .filter((m) => !/feature = "(?:sticky-v1|hooks-v1|math-expr-v1)"/.test(m[1]))
    .map((m) => m[2]);
  const unique = new Set(baseExports);
  assert.equal(unique.size, 44, 'abi-v3 surface stays 44 air_layout_* functions (34 + 6 + 4)');

  // Line/glyph flag contract.
  assert.match(richOutput, /pub const LINE_FLAG_JUSTIFY: u32 = 1 << 3;/);
  assert.match(richOutput, /pub const LINE_FLAG_SOFT_HYPHEN: u32 = 1 << 4;/);
  assert.match(v2Abi, /pub const V2_ABI_LINE_FLAG_JUSTIFY: u32 = LINE_FLAG_JUSTIFY;/);
  assert.match(v2Abi, /pub const V2_ABI_LINE_FLAG_SOFT_HYPHEN: u32 = LINE_FLAG_SOFT_HYPHEN;/);
  assert.match(v2Abi, /pub const V2_ABI_GLYPH_FLAG_SOFT_HYPHEN: u32 = 1 << 7;/);
  assert.match(v2Abi, /pub const V2_ABI_GLYPH_OFF_JUSTIFY_EXTRA: usize = V2_ABI_GLYPH_OFF_RESERVED0;/);

  // UAX #14 BA break after soft hyphen + justify alignment class.
  assert.match(textRs, /if prev == '\\u\{ad\}' \{ return true; \}/);
  assert.match(compiledStyle, /"justify" => 3/);

  // Provider-measured hyphen advance rides V2TextInput (internal), not the wasm ABI.
  assert.match(fontBridge, /soft_hyphen_advance/);
  assert.match(v2Abi, /fn soft_hyphen_advance_for_chain\(/);
});
