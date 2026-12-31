// M389 TEXT-1: optional wasm-level parity test for the `text-layout-v1` slice.
//
// Runs against a feature-built layout kernel wasm (env AUDIT_LAYOUT_TEXT_V1_WASM
// or out/text-layout-v1/audit_layout_kernel.wasm, built with
// `cargo build --release --offline --locked --target wasm32-unknown-unknown
// --features text-layout-v1`); M131 retired the standalone layout dist, so when
// no feature-built artifact is present the parity matrix runs against the
// committed unified core (`crates/audit-core/dist-v5/audit_core.wasm`), which
// links the 5 additive `air_layout_text_*` exports.
// Every corpus case (grapheme clusters, break opportunities, kinsoku intervals,
// letter-spacing / word-spacing / tabular-nums advances + metrics) is compared
// against the same committed JS-oracle JSON the Rust tests embed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIT_DIR,
  readCommittedCorpus,
  readCommittedFontBytes,
} from './text-layout-v1-corpus.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const OUT_WASM = path.join(AUDIT_DIR, 'out', 'text-layout-v1', 'audit_layout_kernel.wasm');
const UNIFIED_CORE_WASM = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

const TEXT_LAYOUT_EXPORTS = Object.freeze([
  'air_layout_text_abi_version',
  'air_layout_text_break_opportunities',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
]);

const FONT_ID = 7;
const OPT_APPLY_KERNING = 1 << 0;
const OPT_CLUSTER_LETTER_SPACING = 1 << 1;
const OPT_TABULAR_NUMERIC = 1 << 2;

// typed StyleRecord v2 word 80 WHITE_SPACE codes (0 = unset sentinel -> Normal,
// 1 normal / 2 nowrap / 3 pre / 4 pre-wrap / 5 pre-line / 6 break-spaces -> PreWrap).
const WHITE_SPACE_CODES = { normal: 1, nowrap: 2, pre: 3, 'pre-wrap': 4, 'pre-line': 5 };

function whiteSpaceCode(name, corpus) {
  assert.deepEqual(corpus.whiteSpaceCodes, {
    normal: 1,
    nowrap: 2,
    pre: 3,
    'pre-wrap': 4,
    'pre-line': 5,
    'break-spaces': 6,
  }, 'corpus whiteSpaceCodes must match the StyleRecord v2 word-80 enum');
  const code = WHITE_SPACE_CODES[name];
  assert.notEqual(code, undefined, `unknown whiteSpace ${name}`);
  assert.equal(corpus.whiteSpaceCodes[name], code, `corpus code for ${name}`);
  return code;
}

// Bump allocator over the shared Layout slot staged through the public host API.
// One `reset(totalBytes)` per ABI call keeps the slot from relocating between
// staging and the call (stage_ensure grows/relocates the slot).
class Arena {
  constructor(api) {
    this.api = api;
    this.base = 0;
    this.cursor = 0;
    this.capacity = 0;
  }

  reset(bytes) {
    this.base = this.api.air_layout_input_ensure_capacity(bytes) >>> 0;
    assert.notEqual(this.base, 0, 'air_layout_input_ensure_capacity returned 0');
    this.capacity = this.api.air_layout_input_capacity() >>> 0;
    assert.ok(this.capacity >= bytes, `capacity ${this.capacity} < requested ${bytes}`);
    this.cursor = 0;
  }

  alloc(bytes, align = 4) {
    const a = Math.max(1, align);
    this.cursor = Math.ceil(this.cursor / a) * a;
    assert.ok(this.cursor + bytes <= this.capacity, `arena overflow ${this.cursor} + ${bytes} > ${this.capacity}`);
    const ptr = this.base + this.cursor;
    this.cursor += Math.max(bytes, 1);
    return ptr;
  }

  putBytes(bytes) {
    const ptr = this.alloc(bytes.length, 1);
    new Uint8Array(this.api.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  putU32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setUint32(ptr + i * 4, values[i], true);
    return ptr;
  }

  putF32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setFloat32(ptr + i * 4, values[i], true);
    return ptr;
  }

  putOptions(options) {
    const ptr = this.alloc(32, 4);
    const view = new DataView(this.api.memory.buffer);
    view.setFloat32(ptr + 0, options.fontSizePx, true);
    view.setFloat32(ptr + 4, options.letterSpacing, true);
    view.setFloat32(ptr + 8, options.wordSpacing, true);
    view.setFloat32(ptr + 12, options.lineHeightPx, true);
    view.setUint32(ptr + 16, options.whiteSpace, true);
    view.setUint32(ptr + 20, options.textTransform, true);
    view.setUint32(ptr + 24, options.tabSize, true);
    view.setUint32(ptr + 28, options.flags, true);
    return ptr;
  }

  putMetrics() {
    const ptr = this.alloc(32, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < 8; i += 1) view.setUint32(ptr + i * 4, 0, true);
    return ptr;
  }

  u32At(ptr) {
    return new DataView(this.api.memory.buffer).getUint32(ptr, true);
  }

  f32At(ptr, index = 0) {
    return new DataView(this.api.memory.buffer).getFloat32(ptr + index * 4, true);
  }

  u32List(ptr, count) {
    const view = new DataView(this.api.memory.buffer);
    const out = [];
    for (let i = 0; i < count; i += 1) out.push(view.getUint32(ptr + i * 4, true));
    return out;
  }

  f32List(ptr, count) {
    const view = new DataView(this.api.memory.buffer);
    const out = [];
    for (let i = 0; i < count; i += 1) out.push(view.getFloat32(ptr + i * 4, true));
    return out;
  }
}

function approxEqual(actual, expected, eps, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

async function loadFeatureApi() {
  const requested = process.env.AUDIT_LAYOUT_TEXT_V1_WASM || OUT_WASM;
  const unifiedCore = !existsSync(requested);
  const wasmPath = unifiedCore ? UNIFIED_CORE_WASM : requested;
  if (!existsSync(wasmPath)) return null;
  const bytes = readFileSync(wasmPath);
  const module = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'text-layout-v1 wasm must have 0 imports');
  const instance = await WebAssembly.instantiate(module, {});
  return { api: instance.exports, wasmPath, unifiedCore };
}

test('M389 text-layout-v1 wasm surface exposes the 5 additive exports', async (t) => {
  const loaded = await loadFeatureApi();
  if (!loaded) {
    t.skip('text-layout-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features text-layout-v1');
    return;
  }
  const { api, unifiedCore } = loaded;
  const names = Object.keys(api);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  if (unifiedCore) {
    // The unified core links text-layout-v1 alongside the rest of the layout
    // and kernel namespaces (54 air_layout_* / 298 exports, 0 linker globals).
    assert.ok(airLayout.length >= 54, 'unified core links 54 air_layout_* exports');
    assert.ok(names.length >= 298, 'unified core exports at least 298 names');
  } else {
    assert.equal(airLayout.length, 45, '45 air_layout_* = 40 abi-v2 + 5 text-layout-v1');
    assert.equal(names.length, 48, '45 functions + memory + __data_end + __heap_base');
  }
  for (const name of TEXT_LAYOUT_EXPORTS) {
    assert.equal(typeof api[name], 'function', `${name} exported`);
  }
  assert.equal(api.air_layout_text_abi_version(), 1);
});

test('M389 text-layout-v1 wasm parity vs JS oracle corpus', async (t) => {
  const loaded = await loadFeatureApi();
  if (!loaded) {
    t.skip('text-layout-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features text-layout-v1');
    return;
  }
  const { api } = loaded;
  const corpus = readCommittedCorpus();
  const fontBytes = readCommittedFontBytes();
  const arena = new Arena(api);

  // Session + fixture font registration.
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0, 'session_new');
  arena.reset(fontBytes.length + 64);
  const fontPtr = arena.putBytes(fontBytes);
  assert.equal(
    api.air_layout_register_font_asset(handle, FONT_ID, fontPtr, fontBytes.length),
    0,
    'register_fixture_font',
  );

  // 1) Grapheme cluster boundaries.
  for (const entry of corpus.graphemeCases) {
    const bytes = new TextEncoder().encode(entry.text);
    const outCap = Math.max(8, entry.boundaries.length + 4);
    arena.reset(bytes.length + outCap * 4 + 64);
    const textPtr = bytes.length > 0 ? arena.putBytes(bytes) : 0;
    const outPtr = arena.putU32(new Array(outCap).fill(0));
    const countPtr = arena.alloc(4, 4);
    const status = api.air_layout_text_cluster_boundaries(textPtr, bytes.length, outPtr, outCap, countPtr);
    assert.equal(status, 0, `cluster boundaries ${JSON.stringify(entry.text)}`);
    assert.equal(arena.u32At(countPtr), entry.boundaries.length);
    assert.deepEqual(arena.u32List(outPtr, entry.boundaries.length), entry.boundaries);
  }
  // Query mode + truncation for cluster boundaries.
  {
    const bytes = new TextEncoder().encode('中文日本');
    arena.reset(bytes.length + 64);
    const textPtr = arena.putBytes(bytes);
    const countPtr = arena.alloc(4, 4);
    assert.equal(api.air_layout_text_cluster_boundaries(textPtr, bytes.length, 0, 0, countPtr), 0);
    assert.equal(arena.u32At(countPtr), 5, 'query mode reports total count');
    const truncPtr = arena.putU32([0, 0]);
    const countPtr2 = arena.alloc(4, 4);
    assert.equal(api.air_layout_text_cluster_boundaries(textPtr, bytes.length, truncPtr, 2, countPtr2), 0);
    assert.equal(arena.u32At(countPtr2), 5, 'truncated call still reports total');
    assert.deepEqual(arena.u32List(truncPtr, 2), [0, 1]);
  }

  // 2) Sequence-level break opportunities.
  for (const entry of corpus.breakCases) {
    const bytes = new TextEncoder().encode(entry.normalizedText);
    const outCap = Math.max(8, entry.opportunities.length + 4);
    arena.reset(bytes.length + outCap * 4 + 64);
    const textPtr = bytes.length > 0 ? arena.putBytes(bytes) : 0;
    const outPtr = arena.putU32(new Array(outCap).fill(0));
    const countPtr = arena.alloc(4, 4);
    const status = api.air_layout_text_break_opportunities(
      handle,
      FONT_ID,
      textPtr,
      bytes.length,
      entry.preserveSpaces ? 1 : 0,
      outPtr,
      outCap,
      countPtr,
    );
    assert.equal(status, 0, `break opportunities ${entry.name}`);
    assert.equal(arena.u32At(countPtr), entry.opportunities.length, `break count ${entry.name}`);
    assert.deepEqual(
      arena.u32List(outPtr, entry.opportunities.length),
      entry.opportunities,
      `break case ${entry.name}`,
    );
  }

  // 3) Kinsoku prohibit tables (kind 0 start / 1 end).
  for (const [kind, key] of [[0, 'start'], [1, 'end']]) {
    const expectedWords = corpus.kinsoku[key].flatMap((pair) => [pair[0], pair[1]]);
    arena.reset(expectedWords.length * 4 + 64);
    const outPtr = arena.putU32(new Array(expectedWords.length).fill(0));
    const countPtr = arena.alloc(4, 4);
    assert.equal(
      api.air_layout_text_kinsoku_intervals(handle, FONT_ID, kind, outPtr, expectedWords.length, countPtr),
      0,
      `kinsoku kind ${kind}`,
    );
    assert.equal(arena.u32At(countPtr), corpus.kinsoku[key].length, `kinsoku interval count ${key}`);
    assert.deepEqual(arena.u32List(outPtr, expectedWords.length), expectedWords, `kinsoku words ${key}`);
  }

  // 4) Letter-spacing / word-spacing / tabular-nums advances + metrics.
  for (const entry of corpus.measureCases) {
    const input = entry.input;
    const expected = entry.expected;
    const bytes = new TextEncoder().encode(input.text);
    const advancesCap = expected.advances.length + 4;
    arena.reset(bytes.length + advancesCap * 4 + 128);
    const textPtr = arena.putBytes(bytes);
    const flags = OPT_APPLY_KERNING
      | OPT_CLUSTER_LETTER_SPACING
      | (input.tabularNumeric ? OPT_TABULAR_NUMERIC : 0);
    const optionsPtr = arena.putOptions({
      fontSizePx: corpus.fontSizePx,
      letterSpacing: input.letterSpacing,
      wordSpacing: input.wordSpacing,
      lineHeightPx: corpus.lineHeightPx,
      whiteSpace: whiteSpaceCode(input.whiteSpace, corpus),
      textTransform: 0,
      tabSize: 8,
      flags,
    });
    const advancesPtr = arena.putF32(new Array(advancesCap).fill(0));
    const countPtr = arena.alloc(4, 4);
    const metricsPtr = arena.putMetrics();
    const status = api.air_layout_text_measure(
      handle,
      FONT_ID,
      textPtr,
      bytes.length,
      optionsPtr,
      advancesPtr,
      advancesCap,
      countPtr,
      metricsPtr,
    );
    assert.equal(status, 0, `measure ${entry.name}`);
    assert.equal(arena.u32At(countPtr), expected.advances.length, `measure count ${entry.name}`);
    const gotAdvances = arena.f32List(advancesPtr, expected.advances.length);
    for (let i = 0; i < expected.advances.length; i += 1) {
      approxEqual(gotAdvances[i], expected.advances[i], 1e-4, `measure ${entry.name}: advance[${i}]`);
    }
    approxEqual(arena.f32At(metricsPtr, 0), expected.ascent, 1e-4, `measure ${entry.name}: ascent`);
    approxEqual(arena.f32At(metricsPtr, 1), expected.descent, 1e-4, `measure ${entry.name}: descent`);
    approxEqual(arena.f32At(metricsPtr, 2), expected.normalLineHeight, 1e-4, `measure ${entry.name}: normalLineHeight`);
    approxEqual(arena.f32At(metricsPtr, 3), expected.lineAscent, 1e-4, `measure ${entry.name}: lineAscent`);
    approxEqual(arena.f32At(metricsPtr, 4), expected.lineBoxHeight, 1e-4, `measure ${entry.name}: lineBoxHeight`);
    approxEqual(arena.f32At(metricsPtr, 5), 7, 1e-4, `measure ${entry.name}: xHeight`);
  }

  // 5) Negative matrix: status codes and atomic output.
  {
    const bytes = new TextEncoder().encode('AV');
    arena.reset(256);
    const textPtr = arena.putBytes(bytes);
    const optionsPtr = arena.putOptions({
      fontSizePx: 16,
      letterSpacing: 0,
      wordSpacing: 0,
      lineHeightPx: 17,
      whiteSpace: 0,
      textTransform: 0,
      tabSize: 8,
      flags: OPT_APPLY_KERNING | OPT_CLUSTER_LETTER_SPACING,
    });
    const advancesPtr = arena.putF32([7.5, 7.5, 7.5, 7.5]);
    const countPtr = arena.alloc(4, 4);
    const metricsPtr = arena.putMetrics();
    new DataView(api.memory.buffer).setUint32(countPtr, 0xdeadbeef, true);
    assert.equal(
      api.air_layout_text_measure(0, FONT_ID, textPtr, bytes.length, optionsPtr, advancesPtr, 4, countPtr, metricsPtr),
      32,
      'invalid handle',
    );
    assert.equal(
      api.air_layout_text_measure(handle, 4242, textPtr, bytes.length, optionsPtr, advancesPtr, 4, countPtr, metricsPtr),
      23,
      'missing font asset',
    );
    assert.equal(
      api.air_layout_text_measure(handle, 0xffffffff, textPtr, bytes.length, optionsPtr, advancesPtr, 4, countPtr, metricsPtr),
      22,
      'invalid font asset id',
    );
    assert.equal(arena.u32At(countPtr), 0xdeadbeef, 'failed calls leave out_count untouched');
    assert.deepEqual(arena.f32List(advancesPtr, 4), [7.5, 7.5, 7.5, 7.5], 'failed calls leave advances untouched');
    assert.equal(
      api.air_layout_text_break_opportunities(handle, FONT_ID, textPtr, bytes.length, 2, 0, 0, countPtr),
      36,
      'invalid preserve_spaces',
    );
    assert.equal(
      api.air_layout_text_kinsoku_intervals(handle, FONT_ID, 2, 0, 0, countPtr),
      36,
      'invalid kinsoku kind',
    );
    assert.equal(
      api.air_layout_text_measure(handle, FONT_ID, 0, 2, optionsPtr, advancesPtr, 4, countPtr, metricsPtr),
      29,
      'null text pointer',
    );
  }

  api.air_layout_session_free(handle);
});
