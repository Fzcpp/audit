/**
 * M245 / core ABI v3 slice S5-1: style kernel handoff producer.
 *
 * Exercises the `abi-v3` feature artifact
 * `crates/audit-style-kernel/dist-v3/audit_style_kernel.wasm`
 * (17 `air_style_*` functions / 20 module exports) while the committed
 * default dist keeps 15 / 18 (see hygiene.test.mjs). Each test instantiates a
 * fresh wasm instance so the thread-local handoff registry starts empty.
 *
 * Covered: publish-before-resolve (22), bad handle (10), id monotonicity and
 * kind scoping, same-generation replacement, resolve/register_rules/set_tree/
 * session_free invalidation, zero-node tree null/zero STYLE_ROWS publish,
 * and 64-entry table-full fail-closed (31 + 7 = 38).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree } from './tree-encode.mjs';

const STATUS_OK = 0;
const STATUS_BAD_HANDLE = 10;
const STATUS_OUTPUT_NOT_RESOLVED = 22;
const STATUS_TABLE_FULL = 38; // 31 + SegmentError::TableFullOrOom (7)
const VIEWPORT = { width: 1000, height: 800 };

const V3_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-v3/audit_style_kernel.wasm', import.meta.url),
);
const V3_BYTES = new Uint8Array(readFileSync(V3_WASM_PATH));
const V3_MODULE = new WebAssembly.Module(V3_BYTES);

function freshV3() {
  return new WebAssembly.Instance(V3_MODULE, {}).exports;
}

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function greenRules() {
  return rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00', width: '10px' } }]);
}

function redRules() {
  return rulesToApr1([{ selector: '.ok', declarations: { color: '#ff0000', width: '10px' } }]);
}

function singleNodeTree() {
  return encodeTree(doc([el('div', { className: 'ok' })]), { viewport: VIEWPORT });
}

/** AST1 header with zero nodes (valid: empty records output). */
function emptyTreeBytes() {
  const buf = new ArrayBuffer(40);
  const u8 = new Uint8Array(buf);
  u8.set([0x41, 0x53, 0x54, 0x31], 0);
  const dv = new DataView(buf);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, 0, true);
  dv.setFloat64(12, 1000, true);
  dv.setFloat64(20, 800, true);
  dv.setFloat64(28, 16, true);
  dv.setUint32(36, 0, true);
  return u8;
}

function stageInput(ex, bytes) {
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  assert.notEqual(ptr, 0, 'air_style_input_ensure returned 0');
  if (bytes.length > 0) {
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  }
  return ptr;
}

function resolveSession(ex, handle, rules, tree) {
  const rulesPtr = stageInput(ex, rules);
  assert.equal(ex.air_style_register_rules(handle, rulesPtr, rules.length), STATUS_OK);
  const treePtr = stageInput(ex, tree);
  assert.equal(ex.air_style_set_tree(handle, treePtr, tree.length), STATUS_OK);
  assert.equal(ex.air_style_resolve(handle), STATUS_OK);
}

test('M245 abi-v3 dist artifact: 0 imports, 17 air_style_* functions / 20 exports, default-off feature', () => {
  assert.ok(V3_BYTES.length > 0, `${V3_WASM_PATH} must exist and be non-empty`);
  assert.deepEqual(Array.from(V3_BYTES.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  assert.deepEqual(WebAssembly.Module.imports(V3_MODULE), [], 'wasm32 abi-v3 build must have 0 imports');
  const exportNames = WebAssembly.Module.exports(V3_MODULE).map((e) => e.name);
  const required = [
    'memory',
    'air_style_abi_version',
    'air_style_session_new',
    'air_style_session_free',
    'air_style_input_ensure',
    'air_style_input_ptr',
    'air_style_register_rules',
    'air_style_set_tree',
    'air_style_resolve',
    'air_style_node_count',
    'air_style_styles_ptr',
    'air_style_errors_ptr',
    'air_style_recomputed_count',
    'air_style_side_bytes_ptr',
    'air_style_side_bytes_len',
    'air_style_side_row_count',
    'air_style_publish_segments',
    'air_style_segment_id',
  ];
  for (const name of required) {
    assert.ok(exportNames.includes(name), `dist-v3 wasm exports must include ${name}`);
  }
  for (const name of exportNames) {
    assert.ok(
      name === 'memory' || name === '__data_end' || name === '__heap_base' || name.startsWith('air_style_'),
      `unexpected dist-v3 wasm export ${name}`,
    );
  }
  assert.equal(exportNames.filter((name) => name.startsWith('air_style_')).length, 17);
  assert.equal(exportNames.length, 20);
  assert.equal(freshV3().air_style_abi_version(), 1);
  assert.ok(V3_BYTES.length < 2 * 1024 * 1024, `abi-v3 wasm size budget (actual ${V3_BYTES.length} B)`);

  const cargoToml = readFileSync(
    new URL('../../crates/audit-style-kernel/Cargo.toml', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  assert.ok(cargoToml.includes('[features]'), 'Cargo.toml must declare [features]');
  assert.ok(cargoToml.includes('default = []'), 'default features stay empty');
  assert.ok(cargoToml.includes('abi-v3 = []'), 'abi-v3 feature is default-off');
});

test('M245 abi-v3: publish requires a resolved output; ids are 1-based monotonic and kind-scoped', () => {
  const ex = freshV3();
  const rules = greenRules();
  const tree = singleNodeTree();

  const h = ex.air_style_session_new();
  assert.notEqual(h, 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OUTPUT_NOT_RESOLVED);
  assert.equal(ex.air_style_segment_id(h, 1), 0);
  assert.equal(ex.air_style_segment_id(h, 2), 0);

  // Bad handles report 10 before not-resolved.
  assert.equal(ex.air_style_publish_segments(0), STATUS_BAD_HANDLE);
  assert.equal(ex.air_style_publish_segments(h + 99), STATUS_BAD_HANDLE);
  assert.equal(ex.air_style_segment_id(0, 1), 0);
  assert.equal(ex.air_style_segment_id(h + 99, 1), 0);

  resolveSession(ex, h, rules, tree);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const rowsId = ex.air_style_segment_id(h, 1) >>> 0;
  const ust1Id = ex.air_style_segment_id(h, 2) >>> 0;
  assert.ok(rowsId > 0, 'STYLE_ROWS id is published');
  assert.ok(ust1Id > rowsId, 'STYLE_UST1 is published after STYLE_ROWS with a monotonic id');
  for (const kind of [0, 3, 4, 12, 0xffffffff]) {
    assert.equal(ex.air_style_segment_id(h, kind), 0, `unknown kind ${kind} returns 0`);
  }

  ex.air_style_session_free(h);
  assert.equal(ex.air_style_segment_id(h, 1), 0);
  assert.equal(ex.air_style_segment_id(h, 2), 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_BAD_HANDLE);
});

test('M245 abi-v3: same-generation publish replaces segments; resolve stales them and bumps generation', () => {
  const ex = freshV3();
  const rules = greenRules();
  const tree = singleNodeTree();
  const h = ex.air_style_session_new();
  resolveSession(ex, h, rules, tree);

  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const a1 = ex.air_style_segment_id(h, 1) >>> 0;
  const a2 = ex.air_style_segment_id(h, 2) >>> 0;
  assert.ok(a1 > 0 && a2 > a1);

  // Same generation, no resolve: both kinds are replaced by fresh ids.
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const b1 = ex.air_style_segment_id(h, 1) >>> 0;
  const b2 = ex.air_style_segment_id(h, 2) >>> 0;
  assert.ok(b1 > a2, 'replacement rows id is fresh');
  assert.ok(b2 > b1, 'replacement ust1 id is fresh');

  // Re-resolve invalidates at entry and bumps output_generation.
  assert.equal(ex.air_style_resolve(h), STATUS_OK);
  assert.equal(ex.air_style_segment_id(h, 1), 0);
  assert.equal(ex.air_style_segment_id(h, 2), 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const c1 = ex.air_style_segment_id(h, 1) >>> 0;
  const c2 = ex.air_style_segment_id(h, 2) >>> 0;
  assert.ok(c1 > b2, 'post-resolve rows id is fresh');
  assert.ok(c2 > c1);
  ex.air_style_session_free(h);
});

test('M245 abi-v3: register_rules and set_tree invalidate published segments at entry', () => {
  const ex = freshV3();
  const rules = greenRules();
  const tree = singleNodeTree();
  const h = ex.air_style_session_new();
  resolveSession(ex, h, rules, tree);

  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const live1 = ex.air_style_segment_id(h, 1) >>> 0;
  assert.ok(live1 > 0);
  // Valid register_rules invalidates; output stays resolved (publish still 0).
  let ptr = stageInput(ex, redRules());
  assert.equal(ex.air_style_register_rules(h, ptr, redRules().length), STATUS_OK);
  assert.equal(ex.air_style_segment_id(h, 1), 0);
  assert.equal(ex.air_style_segment_id(h, 2), 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const live2 = ex.air_style_segment_id(h, 1) >>> 0;
  assert.ok(live2 > live1);

  // Failed register_rules still invalidates (hook at entry, fail-closed).
  const bad = Uint8Array.from([0x58, 0x58, 0x58, 0x58]);
  ptr = stageInput(ex, bad);
  assert.notEqual(ex.air_style_register_rules(h, ptr, bad.length), STATUS_OK);
  assert.equal(ex.air_style_segment_id(h, 1), 0);
  assert.equal(ex.air_style_segment_id(h, 2), 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const live3 = ex.air_style_segment_id(h, 1) >>> 0;
  assert.ok(live3 > live2);

  // Valid set_tree invalidates.
  ptr = stageInput(ex, tree);
  assert.equal(ex.air_style_set_tree(h, ptr, tree.length), STATUS_OK);
  assert.equal(ex.air_style_segment_id(h, 1), 0);
  assert.equal(ex.air_style_segment_id(h, 2), 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const live4 = ex.air_style_segment_id(h, 1) >>> 0;
  assert.ok(live4 > live3);

  // Failed set_tree still invalidates.
  const badTree = tree.slice();
  badTree[0] = 0x58;
  ptr = stageInput(ex, badTree);
  assert.notEqual(ex.air_style_set_tree(h, ptr, badTree.length), STATUS_OK);
  assert.equal(ex.air_style_segment_id(h, 1), 0);
  assert.equal(ex.air_style_segment_id(h, 2), 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  assert.ok((ex.air_style_segment_id(h, 1) >>> 0) > live4);
  ex.air_style_session_free(h);
});

test('M245 abi-v3: invalidation is scoped to the owner session', () => {
  const ex = freshV3();
  const rules = greenRules();
  const tree = singleNodeTree();
  const h1 = ex.air_style_session_new();
  const h2 = ex.air_style_session_new();
  resolveSession(ex, h1, rules, tree);
  resolveSession(ex, h2, rules, tree);
  assert.equal(ex.air_style_publish_segments(h1), STATUS_OK);
  assert.equal(ex.air_style_publish_segments(h2), STATUS_OK);
  const h1Rows = ex.air_style_segment_id(h1, 1) >>> 0;
  const h2Rows = ex.air_style_segment_id(h2, 1) >>> 0;
  const h2Ust1 = ex.air_style_segment_id(h2, 2) >>> 0;
  assert.ok(h1Rows > 0 && h2Rows > h1Rows && h2Ust1 > h2Rows);

  ex.air_style_register_rules(h1, stageInput(ex, redRules()), redRules().length);
  assert.equal(ex.air_style_segment_id(h1, 1), 0);
  assert.equal(ex.air_style_segment_id(h2, 1), h2Rows);
  assert.equal(ex.air_style_segment_id(h2, 2), h2Ust1);

  ex.air_style_session_free(h1);
  assert.equal(ex.air_style_segment_id(h2, 1), h2Rows);
  ex.air_style_session_free(h2);
  assert.equal(ex.air_style_segment_id(h2, 1), 0);
});

test('M245 abi-v3: zero-node tree publishes STYLE_ROWS with null pointer / zero length', () => {
  const ex = freshV3();
  const h = ex.air_style_session_new();
  resolveSession(ex, h, greenRules(), emptyTreeBytes());
  assert.equal(ex.air_style_node_count(h), 0);
  assert.equal(ex.air_style_styles_ptr(h), 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  const rowsId = ex.air_style_segment_id(h, 1) >>> 0;
  const ust1Id = ex.air_style_segment_id(h, 2) >>> 0;
  assert.ok(rowsId > 0, 'empty STYLE_ROWS still publishes null ptr + len 0');
  assert.ok(ust1Id > rowsId);
  const sideLen = ex.air_style_side_bytes_len(h) >>> 0;
  assert.ok(sideLen > 0, 'empty side tables still encode a UST1 header stream');
  assert.equal(sideLen % 4, 0);
  assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
  assert.ok((ex.air_style_segment_id(h, 1) >>> 0) > ust1Id);
  ex.air_style_session_free(h);
});

test('M245 abi-v3: 64-entry handoff table fails closed with status 38 and keeps prior live segments', () => {
  const ex = freshV3();
  const rules = greenRules();
  const tree = singleNodeTree();

  // 32 sessions x 2 kinds = 64 live segments (table capacity).
  const sessions = [];
  for (let i = 0; i < 32; i += 1) {
    const h = ex.air_style_session_new();
    resolveSession(ex, h, rules, tree);
    assert.equal(ex.air_style_publish_segments(h), STATUS_OK);
    assert.ok(ex.air_style_segment_id(h, 1) > 0);
    assert.ok(ex.air_style_segment_id(h, 2) > 0);
    sessions.push(h);
  }
  const ids = sessions.map((h) => [ex.air_style_segment_id(h, 1), ex.air_style_segment_id(h, 2)]);

  // 33rd session: STYLE_ROWS publish hits the full table -> 31 + 7 = 38.
  const h33 = ex.air_style_session_new();
  resolveSession(ex, h33, rules, tree);
  assert.equal(ex.air_style_publish_segments(h33), STATUS_TABLE_FULL);
  assert.equal(ex.air_style_segment_id(h33, 1), 0);
  assert.equal(ex.air_style_segment_id(h33, 2), 0);

  // No live entry was evicted.
  for (let i = 0; i < sessions.length; i += 1) {
    assert.equal(ex.air_style_segment_id(sessions[i], 1), ids[i][0]);
    assert.equal(ex.air_style_segment_id(sessions[i], 2), ids[i][1]);
  }

  // Freeing one session stales its two segments (tombstones reclaimed on the
  // next publish); the retry now succeeds with fresh ids.
  ex.air_style_session_free(sessions[0]);
  assert.equal(ex.air_style_segment_id(sessions[0], 1), 0);
  assert.equal(ex.air_style_publish_segments(h33), STATUS_OK);
  const retryRows = ex.air_style_segment_id(h33, 1) >>> 0;
  const retryUst1 = ex.air_style_segment_id(h33, 2) >>> 0;
  assert.ok(retryRows > ids[31][1]);
  assert.ok(retryUst1 > retryRows);
  assert.equal(ex.air_style_segment_id(sessions[1], 1), ids[1][0]);
  assert.equal(ex.air_style_segment_id(sessions[1], 2), ids[1][1]);

  for (const h of sessions.slice(1)) ex.air_style_session_free(h);
  ex.air_style_session_free(h33);
});
