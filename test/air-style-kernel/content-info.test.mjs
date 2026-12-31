/**
 * M252 `content-info` feature: CSS `content` / counter-stack resolution on the
 * Rust style kernel (`SCT1` content-table wire format and the
 * `air_style_content_*` export surface of the unified core
 * `crates/audit-core/dist-v5/audit_core.wasm`, ABI 5).
 *
 * Expected rows are CSS-spec literals (`content` grammar, counter scope and
 * `::before`/`::after` origin semantics), not a JS resolver oracle.
 *
 * The retired standalone `dist-content` / `dist-content-v3` / `dist-v3`
 * artifacts are gone (ADR-033); the unified core is the only committed
 * wasm that carries the style content-info surface.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el, textNode } from '../air-style/helpers.mjs';
import {
  encodeTree,
  pseudoNodeIndices,
  treeNodeCount,
} from './tree-encode.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);

const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_PATH));
const CORE_MODULE = new WebAssembly.Module(CORE_BYTES);

const STATUS_OK = 0;
const SCT1_MAGIC = 'SCT1';
const SCT1_VERSION = 1;
const SCT1_HEADER_BYTES = 24;
const SCT1_ROW_BYTES = 16;
const KIND_NAMES = [null, 'string', 'none', 'normal', 'unsupported'];
const UNSUPPORTED_CODES = [
  null, 'attr', 'counter', 'counters', 'url',
  'open-quote', 'close-quote', 'no-open-quote', 'no-close-quote',
];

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

/** Test-side `SCT1` v1 decoder mirror of `crates/audit-style-kernel/src/content.rs`. */
function decodeSct1(bytes) {
  assert.ok(bytes.length >= SCT1_HEADER_BYTES, 'SCT1 header');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let magic = '';
  for (let i = 0; i < 4; i += 1) magic += String.fromCharCode(bytes[i]);
  assert.equal(magic, SCT1_MAGIC);
  const version = dv.getUint32(4, true);
  assert.equal(version, SCT1_VERSION);
  const nodeCount = dv.getUint32(8, true);
  const stringCount = dv.getUint32(12, true);
  const poolBytes = dv.getUint32(16, true);
  const flags = dv.getUint32(20, true);
  assert.equal(flags, 0, 'reserved SCT1 flags must be 0');
  let offset = SCT1_HEADER_BYTES;
  const poolEnd = offset + poolBytes;
  assert.ok(poolEnd <= bytes.length, 'SCT1 pool bounds');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const pool = [''];
  for (let i = 0; i < stringCount; i += 1) {
    assert.ok(offset + 4 <= poolEnd, 'SCT1 string length');
    const len = dv.getUint32(offset, true);
    offset += 4;
    assert.ok(offset + len <= poolEnd, 'SCT1 string bounds');
    pool.push(decoder.decode(bytes.subarray(offset, offset + len)));
    offset += len;
  }
  assert.equal(offset, poolEnd, 'SCT1 pool length must match header');
  assert.equal(poolEnd + nodeCount * SCT1_ROW_BYTES, bytes.length, 'SCT1 row section length');
  const lookup = (id) => {
    assert.ok(id < pool.length, `SCT1 string id ${id} out of range`);
    return pool[id];
  };
  const rows = [];
  let pos = poolEnd;
  for (let i = 0; i < nodeCount; i += 1) {
    const kind = dv.getUint32(pos, true);
    const rawId = dv.getUint32(pos + 4, true);
    const textId = dv.getUint32(pos + 8, true);
    let codes = dv.getUint32(pos + 12, true);
    pos += SCT1_ROW_BYTES;
    assert.ok(kind >= 0 && kind <= 4, `SCT1 row kind ${kind}`);
    const unsupported = [];
    while (codes !== 0) {
      const code = codes & 0xf;
      assert.ok(code !== 0 && code < UNSUPPORTED_CODES.length, `SCT1 unsupported code ${code}`);
      unsupported.push(UNSUPPORTED_CODES[code]);
      codes >>>= 4;
    }
    rows.push({ kind, raw: lookup(rawId), text: lookup(textId), unsupported });
  }
  return { version, flags, nodeCount, rows };
}

function rowToInfo(row) {
  if (row.kind === 0) return null;
  return {
    kind: KIND_NAMES[row.kind],
    raw: row.raw,
    text: row.text,
    unsupported: row.unsupported,
  };
}

function stageInput(ex, bytes) {
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  assert.notEqual(ptr, 0, 'air_style_input_ensure returned 0');
  if (bytes.length > 0) new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

/** AST1 header with zero nodes (valid: empty records/content output). */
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

function runContentKernel(module, rulesBytes, treeBytes) {
  const ex = new WebAssembly.Instance(module, {}).exports;
  const session = ex.air_style_session_new();
  assert.notEqual(session, 0);
  try {
    const rulesPtr = stageInput(ex, rulesBytes);
    const rulesStatus = ex.air_style_register_rules(session, rulesPtr, rulesBytes.length);
    const treePtr = stageInput(ex, treeBytes);
    const treeStatus = ex.air_style_set_tree(session, treePtr, treeBytes.length);
    let status = 0;
    if (rulesStatus === 0 && treeStatus === 0) status = ex.air_style_resolve(session);
    const count = ex.air_style_content_count(session) >>> 0;
    const len = ex.air_style_content_len(session) >>> 0;
    const ptr = ex.air_style_content_ptr(session) >>> 0;
    let bytes = new Uint8Array(0);
    if (ptr !== 0 && len > 0) bytes = new Uint8Array(ex.memory.buffer, ptr, len).slice();
    return { status, rulesStatus, treeStatus, count, len, ptr, bytes, nodeCount: ex.air_style_node_count(session) >>> 0 };
  } finally {
    ex.air_style_session_free(session);
  }
}

// Literal row constructors for the expected SCT1 tables.
const strRow = (raw, text) => ({ kind: 'string', raw, text, unsupported: [] });
const noneRow = () => ({ kind: 'none', raw: 'none', text: '', unsupported: [] });
const normalRow = () => ({ kind: 'normal', raw: 'normal', text: '', unsupported: [] });
const unsupportedRow = (raw, codes) => ({ kind: 'unsupported', raw, text: '', unsupported: codes });
const nulls = (n) => new Array(n).fill(null);

function assertContentParity(rules, root, expected) {
  const rulesBytes = rulesToApr1(rules);
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const run = runContentKernel(CORE_MODULE, rulesBytes, treeBytes);
  assert.equal(run.rulesStatus, 0);
  assert.equal(run.treeStatus, 0);
  assert.equal(run.status, STATUS_OK);
  assert.equal(run.count, treeNodeCount(root), 'content_count aligns with node_count');
  assert.equal(run.nodeCount, treeNodeCount(root));
  assert.equal(run.len, run.bytes.length);
  assert.notEqual(run.ptr, 0);
  const decoded = decodeSct1(run.bytes);
  assert.equal(decoded.nodeCount, treeNodeCount(root));
  assert.equal(decoded.rows.length, expected.length, 'expected table covers every tree node');
  for (let i = 0; i < expected.length; i += 1) {
    assert.deepEqual(rowToInfo(decoded.rows[i]), expected[i], `content row ${i}`);
  }
  return { run, decoded, expected };
}

test('M252 content-info surface: unified core dist-v5 links air_style_content_* with style ABI 1 and 0 imports', () => {
  assert.ok(CORE_BYTES.length > 0, 'dist-v5 must exist');
  assert.deepEqual(Array.from(CORE_BYTES.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  assert.ok(CORE_BYTES.length < 4 * 1024 * 1024, 'dist-v5 size budget');
  assert.deepEqual(WebAssembly.Module.imports(CORE_MODULE), []);

  const namesOf = (module) => WebAssembly.Module.exports(module).map((e) => e.name);
  const contentNames = ['air_style_content_count', 'air_style_content_ptr', 'air_style_content_len'];
  const coreNames = namesOf(CORE_MODULE);
  for (const name of contentNames) assert.ok(coreNames.includes(name), name);
  for (const name of [
    'air_style_session_new',
    'air_style_register_rules',
    'air_style_set_tree',
    'air_style_resolve',
    'air_style_node_count',
    'air_style_publish_segments',
    'air_style_segment_id',
  ]) {
    assert.ok(coreNames.includes(name), `dist-v5 must export ${name}`);
  }
  const ex = new WebAssembly.Instance(CORE_MODULE, {}).exports;
  assert.equal(ex.air_core_abi_version(), 5);
  assert.equal(ex.air_style_abi_version(), 1);

  // The content-info Cargo features stay default-off (standalone profiles are
  // retired; the unified core links them explicitly).
  const cargoToml = readFileSync(
    new URL('../../crates/audit-style-kernel/Cargo.toml', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  assert.ok(cargoToml.includes('default = []'));
  assert.ok(cargoToml.includes('abi-v3 = []'));
  assert.ok(cargoToml.includes('content-info = []'));
});

test('M252 content string forms parity: keywords, strings, escapes, unsupported functions and quote keywords', () => {
  const raws = [
    'none',
    'normal',
    '""',
    '"LOCKED"',
    "'a' \"b\"",
    '"\\2022 LOCKED"',
    '"line1\\\nline2"',
    '"attr(data-x) counter(item)"',
    'attr(data-label)',
    'url(badge.png)',
    'counter(item)',
    'counters(item, ".")',
    'open-quote',
    'no-close-quote',
    '"PREFIX " attr(data-x)',
    '"x" attr(data-y) attr(data-z) counter(item)',
    'counters(item, ")")',
    'banana',
    '"a" / "b"',
    'none extra',
  ];
  const rules = raws.map((content, i) => ({
    selector: `.u${i}::before`,
    declarations: { content },
  }));
  // Element-level content declarations too (parse-only ContentInfo rows).
  rules.push({ selector: '.e0', declarations: { content: '"ELEM"' } });
  rules.push({ selector: '.e1', declarations: { content: 'attr(data-e)' } });
  const nodes = raws.map((_, i) => {
    const node = el('div', { className: `u${i}` });
    node.__pseudoElements = ['::before'];
    return node;
  });
  const e0 = el('div', { className: 'e0', children: [textNode('label')] });
  const e1 = el('div', { className: 'e1' });
  e1.__pseudoElements = ['::before']; // unmatched pseudo -> absent
  const root = doc([...nodes, e0, e1]);

  // Node layout: 0 doc, 1..20 u0..u19 elements, 21 e0, 22 e0 text, 23 e1,
  // 24..43 u0..u19 ::before pseudo rows, 44 e1::before (unmatched).
  const expected = [
    ...nulls(21),
    strRow('"ELEM"', 'ELEM'),
    null,
    unsupportedRow('attr(data-e)', ['attr']),
    noneRow(),
    normalRow(),
    strRow('""', ''),
    strRow('"LOCKED"', 'LOCKED'),
    strRow("'a' \"b\"", 'ab'),
    strRow('"\\2022 LOCKED"', '\u2022LOCKED'),
    strRow('"line1\\\nline2"', 'line1line2'),
    strRow('"attr(data-x) counter(item)"', 'attr(data-x) counter(item)'),
    unsupportedRow('attr(data-label)', ['attr']),
    unsupportedRow('url(badge.png)', ['url']),
    unsupportedRow('counter(item)', ['counter']),
    unsupportedRow('counters(item, ".")', ['counters']),
    unsupportedRow('open-quote', ['open-quote']),
    unsupportedRow('no-close-quote', ['no-close-quote']),
    unsupportedRow('"PREFIX " attr(data-x)', ['attr']),
    unsupportedRow('"x" attr(data-y) attr(data-z) counter(item)', ['attr', 'counter']),
    unsupportedRow('counters(item, ")")', ['counters']),
    // Invalid/unsupported-at-parse forms are dropped by the cascade -> absent.
    null,
    null,
    null,
    null,
  ];
  const { decoded } = assertContentParity(rules, root, expected);
  const kinds = new Set(decoded.rows.map((row) => row.kind));
  assert.ok(kinds.has(0), 'absent rows present');
  assert.ok(kinds.has(1), 'string rows present');
  assert.ok(kinds.has(2), 'none rows present');
  assert.ok(kinds.has(3), 'normal rows present');
  assert.ok(kinds.has(4), 'unsupported rows present');
});

test('M252 counter parity: sibling increments, reset values/styles, counter-set, nested counters, pseudo ops and missing counters', () => {
  // M898 crossy shape: ancestor reset + sibling increments -> 1, 2, 3.
  const listRules = [
    { selector: '.score-list', declarations: { 'counter-reset': 'rank' } },
    { selector: '.score-list li', declarations: { 'counter-increment': 'rank' } },
    { selector: '.score-list li::before', declarations: { content: 'counter(rank)' } },
  ];
  const lis = Array.from({ length: 3 }, () => {
    const li = el('li');
    li.__pseudoElements = ['::before'];
    return li;
  });
  assertContentParity(listRules, doc([el('ul', { className: 'score-list', children: lis })]), [
    ...nulls(5),
    strRow('counter(rank)', '1'),
    strRow('counter(rank)', '2'),
    strRow('counter(rank)', '3'),
  ]);

  // Reset value 5 + decimal-leading-zero -> [06], [07].
  const styleRules = [
    { selector: '.score-list', declarations: { 'counter-reset': 'rank 5' } },
    { selector: '.score-list li', declarations: { 'counter-increment': 'rank' } },
    { selector: '.score-list li::before', declarations: { content: '"[" counter(rank, decimal-leading-zero) "]"' } },
  ];
  const lis2 = Array.from({ length: 2 }, () => {
    const li = el('li');
    li.__pseudoElements = ['::before'];
    return li;
  });
  assertContentParity(styleRules, doc([el('ul', { className: 'score-list', children: lis2 })]), [
    ...nulls(4),
    strRow('"[" counter(rank, decimal-leading-zero) "]"', '[06]'),
    strRow('"[" counter(rank, decimal-leading-zero) "]"', '[07]'),
  ]);

  // counter-set 10 + negative increments -3 -> 7, 4.
  const setRules = [
    { selector: '.score-list', declarations: { 'counter-reset': 'rank', 'counter-set': 'rank 10' } },
    { selector: '.score-list li', declarations: { 'counter-increment': 'rank -3' } },
    { selector: '.score-list li::before', declarations: { content: 'counter(rank)' } },
  ];
  const lis3 = Array.from({ length: 2 }, () => {
    const li = el('li');
    li.__pseudoElements = ['::before'];
    return li;
  });
  assertContentParity(setRules, doc([el('ul', { className: 'score-list', children: lis3 })]), [
    ...nulls(4),
    strRow('counter(rank)', '7'),
    strRow('counter(rank)', '4'),
  ]);

  // Nested lists with upper-roman counters() -> I, I.I, I.II.
  const nestedRules = [
    { selector: '.list', declarations: { 'counter-reset': 'item' } },
    { selector: '.item', declarations: { 'counter-increment': 'item' } },
    { selector: '.item::before', declarations: { content: 'counters(item, ".", upper-roman)' } },
  ];
  const innerItem = (cls) => {
    const li = el('li', { className: cls });
    li.__pseudoElements = ['::before'];
    return li;
  };
  const nested = doc([
    el('ul', {
      className: 'list',
      children: [
        innerItem('item'),
        el('ul', { className: 'list', children: [innerItem('item'), innerItem('item')] }),
      ],
    }),
  ]);
  assertContentParity(nestedRules, nested, [
    ...nulls(6),
    strRow('counters(item, ".", upper-roman)', 'I'),
    strRow('counters(item, ".", upper-roman)', 'I.I'),
    strRow('counters(item, ".", upper-roman)', 'I.II'),
  ]);

  // Pseudo ops of previous siblings apply; origin pseudo ops are skipped.
  const pseudoOpRules = [
    { selector: '.list', declarations: { 'counter-reset': 'x' } },
    { selector: '.item::after', declarations: { 'counter-increment': 'x' } },
    { selector: '.item::after', declarations: { content: 'counter(x)' } },
  ];
  const pseudoOpItems = Array.from({ length: 3 }, () => {
    const li = el('li', { className: 'item' });
    li.__pseudoElements = ['::after'];
    return li;
  });
  const pseudoOp = assertContentParity(
    pseudoOpRules,
    doc([el('ul', { className: 'list', children: pseudoOpItems })]),
    [
      ...nulls(5),
      strRow('counter(x)', '0'),
      strRow('counter(x)', '1'),
      strRow('counter(x)', '2'),
    ],
  );
  const pseudoTexts = pseudoOp.expected.filter(Boolean).map((info) => info.text);
  assert.deepEqual(pseudoTexts, ['0', '1', '2']);

  // Missing counter stays unsupported; increment without reset starts at 2.
  const missingRules = [
    { selector: '.x::before', declarations: { content: 'counter(missing)' } },
    { selector: '.y::before', declarations: { content: 'counter(rank)' } },
    { selector: '.y', declarations: { 'counter-increment': 'rank' } },
  ];
  const x = el('div', { className: 'x' });
  x.__pseudoElements = ['::before'];
  const y = el('div', { className: 'y' });
  y.__pseudoElements = ['::before'];
  const missingRoot = doc([x, y]);
  const missing = assertContentParity(missingRules, missingRoot, [
    ...nulls(3),
    unsupportedRow('counter(missing)', ['counter']),
    strRow('counter(rank)', '2'),
  ]);
  const xPseudo = pseudoNodeIndices(missingRoot).find((p) => p.node === x);
  assert.ok(xPseudo);
  assert.equal(missing.expected[xPseudo.index].kind, 'unsupported');
  assert.deepEqual(missing.expected[xPseudo.index].unsupported, ['counter']);
  const yPseudo = pseudoNodeIndices(missingRoot).find((p) => p.node === y);
  assert.equal(missing.expected[yPseudo.index].kind, 'string');
  assert.equal(missing.expected[yPseudo.index].text, '2');
});

test('M252 content cascade parity: inherit/initial/unset/revert, var() and invalid declaration drop', () => {
  const rules = [
    { selector: '.p', declarations: { content: '"PARENT"' } },
    { selector: '.p::before', declarations: { content: 'inherit' } },
    { selector: '.empty::before', declarations: { content: 'inherit' } },
    { selector: '.init::before', declarations: { content: '"x"' } },
    { selector: '.init::before', declarations: { content: 'initial' } },
    { selector: '.unset::before', declarations: { content: '"x"' } },
    { selector: '.unset::before', declarations: { content: 'unset' } },
    { selector: '.revert::before', declarations: { content: '"x"' } },
    { selector: '.revert::before', declarations: { content: 'revert' } },
    { selector: '.inh2', declarations: { content: 'none' } },
    { selector: '.inh2::before', declarations: { content: 'inherit' } },
    { selector: '.h', declarations: { '--label': '"LOCKED"', '--icon': '"\\2022"' } },
    { selector: '.h::before', declarations: { content: 'var(--icon) " " var(--label)' } },
    { selector: '.fb::before', declarations: { content: 'var(--missing, "FALLBACK")' } },
    { selector: '.miss::before', declarations: { content: 'var(--missing)' } },
    { selector: '.own', declarations: { '--label': 'ORIGIN' } },
    { selector: '.own::before', declarations: { '--label': '"PSEUDO"', content: 'var(--label)' } },
    { selector: '.bad::before', declarations: { content: '"good"' } },
    { selector: '.bad::before', declarations: { content: 'banana' } },
    { selector: '.bad2::before', declarations: { content: '"good"' } },
    { selector: '.bad2::before', declarations: { content: 'attr(' } },
    { selector: '.bad3::before', declarations: { content: '"good"' } },
    { selector: '.bad3::before', declarations: { content: 'attr(data-x)' } },
  ];
  const classes = [
    'p', 'empty', 'init', 'unset', 'revert', 'inh2', 'h', 'fb', 'miss', 'own',
    'bad', 'bad2', 'bad3',
  ];
  const nodes = classes.map((cls) => {
    const node = el('div', { className: cls });
    node.__pseudoElements = ['::before'];
    return node;
  });
  const root = doc(nodes);
  // Node layout: 0 doc, 1..13 classes elements, 14..26 ::before pseudos.
  const expected = [
    null,
    strRow('"PARENT"', 'PARENT'),
    ...nulls(4),
    noneRow(),
    ...nulls(7),
    // pseudo rows in class order:
    strRow('"PARENT"', 'PARENT'), // .p::before inherit
    null, // .empty::before inherit (no parent content)
    null, // .init::before initial
    null, // .unset::before unset
    null, // .revert::before revert
    noneRow(), // .inh2::before inherit of none
    strRow('"\\2022" " " "LOCKED"', '\u2022 LOCKED'),
    strRow('"FALLBACK"', 'FALLBACK'),
    null, // .miss::before unresolved var()
    strRow('"PSEUDO"', 'PSEUDO'),
    strRow('"good"', 'good'),
    strRow('"good"', 'good'),
    unsupportedRow('attr(data-x)', ['attr']),
  ];
  const { expected: rows } = assertContentParity(rules, root, expected);
  const pseudoIndices = pseudoNodeIndices(root).map((p) => p.index);
  const byClass = new Map(classes.map((cls, i) => [cls, rows[pseudoIndices[i]]]));
  assert.equal(byClass.get('p').text, 'PARENT');
  assert.equal(byClass.get('empty'), null);
  assert.equal(byClass.get('init'), null);
  assert.equal(byClass.get('unset'), null);
  assert.equal(byClass.get('revert'), null);
  assert.equal(byClass.get('inh2').kind, 'none');
  assert.equal(byClass.get('h').text, '\u2022 LOCKED');
  assert.equal(byClass.get('fb').text, 'FALLBACK');
  assert.equal(byClass.get('miss'), null);
  assert.equal(byClass.get('own').text, 'PSEUDO');
  assert.equal(byClass.get('bad').text, 'good');
  assert.equal(byClass.get('bad2').text, 'good');
  assert.equal(byClass.get('bad3').kind, 'unsupported');
  assert.deepEqual(byClass.get('bad3').unsupported, ['attr']);
});

test('M252 content ABI fail-closed and atomicity: bad handles, pre-resolve, failed mutations, zero-node trees, determinism', () => {
  const ex = new WebAssembly.Instance(CORE_MODULE, {}).exports;
  const rules = rulesToApr1([
    { selector: '.item', declarations: { 'counter-reset': 'rank 2' } },
    { selector: '.item', declarations: { 'counter-increment': 'rank' } },
    { selector: '.item::before', declarations: { content: 'counter(rank)' } },
  ]);
  const item = el('div', { className: 'item' });
  item.__pseudoElements = ['::before'];
  const tree = encodeTree(doc([item]), { viewport: VIEWPORT });

  // Bad handles report zeros.
  assert.equal(ex.air_style_content_count(0), 0);
  assert.equal(ex.air_style_content_len(0), 0);
  assert.equal(ex.air_style_content_ptr(0), 0);
  assert.equal(ex.air_style_content_count(999), 0);

  const session = ex.air_style_session_new();
  assert.notEqual(session, 0);
  assert.equal(ex.air_style_content_count(session), 0, 'before resolve');
  assert.equal(ex.air_style_content_len(session), 0);
  assert.equal(ex.air_style_content_ptr(session), 0);
  const rulesPtr = stageInput(ex, rules);
  assert.equal(ex.air_style_register_rules(session, rulesPtr, rules.length), STATUS_OK);
  const treePtr = stageInput(ex, tree);
  assert.equal(ex.air_style_set_tree(session, treePtr, tree.length), STATUS_OK);
  assert.equal(ex.air_style_content_len(session), 0, 'still pre-resolve');
  assert.equal(ex.air_style_resolve(session), STATUS_OK);

  const count = ex.air_style_content_count(session) >>> 0;
  const len = ex.air_style_content_len(session) >>> 0;
  const ptr = ex.air_style_content_ptr(session) >>> 0;
  assert.equal(count, 3);
  assert.notEqual(ptr, 0);
  const bytes = new Uint8Array(ex.memory.buffer, ptr, len).slice();
  const decoded = decodeSct1(bytes);
  assert.equal(rowToInfo(decoded.rows[2]).text, '3');

  // Failed mutation keeps the previous content bytes (atomic).
  const badTree = tree.slice();
  badTree[0] = 0x58; // 'X'
  const badPtr = stageInput(ex, badTree);
  assert.equal(ex.air_style_set_tree(session, badPtr, badTree.length), 101);
  assert.equal(ex.air_style_content_count(session) >>> 0, count);
  assert.equal(ex.air_style_content_len(session) >>> 0, len);
  const bytesAfter = new Uint8Array(ex.memory.buffer, ex.air_style_content_ptr(session) >>> 0, len).slice();
  assert.deepEqual(Array.from(bytesAfter), Array.from(bytes));

  // Resolve twice produces identical bytes (deterministic, pointer may move).
  assert.equal(ex.air_style_resolve(session), STATUS_OK);
  const len2 = ex.air_style_content_len(session) >>> 0;
  assert.equal(len2, len);
  const bytes2 = new Uint8Array(ex.memory.buffer, ex.air_style_content_ptr(session) >>> 0, len2).slice();
  assert.deepEqual(Array.from(bytes2), Array.from(bytes));

  ex.air_style_session_free(session);
  assert.equal(ex.air_style_content_count(session), 0);
  assert.equal(ex.air_style_content_len(session), 0);
  assert.equal(ex.air_style_content_ptr(session), 0);

  // Zero-node tree: 24-byte header, zero rows.
  const emptySession = ex.air_style_session_new();
  const emptyTree = emptyTreeBytes();
  const emptyRulesPtr = stageInput(ex, rules);
  assert.equal(ex.air_style_register_rules(emptySession, emptyRulesPtr, rules.length), STATUS_OK);
  const emptyTreePtr = stageInput(ex, emptyTree);
  assert.equal(ex.air_style_set_tree(emptySession, emptyTreePtr, emptyTree.length), STATUS_OK);
  assert.equal(ex.air_style_resolve(emptySession), STATUS_OK);
  assert.equal(ex.air_style_content_count(emptySession), 0);
  const emptyLen = ex.air_style_content_len(emptySession) >>> 0;
  assert.equal(emptyLen, SCT1_HEADER_BYTES);
  const emptyBytes = new Uint8Array(ex.memory.buffer, ex.air_style_content_ptr(emptySession) >>> 0, emptyLen).slice();
  const emptyDecoded = decodeSct1(emptyBytes);
  assert.equal(emptyDecoded.nodeCount, 0);
  assert.equal(emptyDecoded.rows.length, 0);
  ex.air_style_session_free(emptySession);
});
