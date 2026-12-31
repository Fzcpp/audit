/**
 * M264 `SCT1` content-table decoder + bridge content-info accessors.
 *
 * Covers the strict fail-closed wire decoder (`decodeSct1ContentTable`) with
 * synthetic valid/malformed tables (header/pool/rows/UTF-8/nibble codes), the
 * optional `air_style_content_*` export inspection and
 * `readStyleKernelContentTable` pointer/length/count checks with synthetic
 * export wrappers around the committed unified core `dist-v5` style surface,
 * and the real unified core content-info parity against the JS resolver
 * element `contentInfo` rows.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  STYLE_KERNEL_CONTENT_EXPORTS,
  STYLE_KERNEL_CONTENT_KIND,
  STYLE_KERNEL_CONTENT_KIND_NAMES,
  STYLE_KERNEL_CONTENT_UNSUPPORTED_CODE_NAMES,
  STYLE_KERNEL_ERROR,
  STYLE_KERNEL_SCT1_HEADER_BYTES,
  STYLE_KERNEL_SCT1_MAGIC,
  STYLE_KERNEL_SCT1_ROW_BYTES,
  STYLE_KERNEL_SCT1_VERSION,
  StyleKernelError,
  createStyleKernelBridge,
  decodeSct1ContentTable,
  encodeTree,
  inspectStyleKernelContentExports,
  readStyleKernelContentTable,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  decodePrecompiledRules,
  encodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el, textNode } from '../air-style/helpers.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const KIND_CODES = Object.freeze({ string: 1, none: 2, normal: 3, unsupported: 4 });
const UNSUPPORTED_CODES = Object.freeze({
  attr: 1,
  counter: 2,
  counters: 3,
  url: 4,
  'open-quote': 5,
  'close-quote': 6,
  'no-open-quote': 7,
  'no-close-quote': 8,
});

// ---------------------------------------------------------------------------
// Synthetic SCT1 encoders (mirror crates/audit-style-kernel/src/content.rs)
// ---------------------------------------------------------------------------

function encodeSct1(table) {
  const rows = table.rows || [];
  const pool = [];
  const index = new Map();
  const intern = (value) => {
    if (value === '') return 0;
    if (index.has(value)) return index.get(value);
    pool.push(value);
    index.set(value, pool.length);
    return pool.length;
  };
  const records = [];
  for (const row of rows) {
    if (row === null || row === undefined) {
      records.push([0, 0, 0, 0]);
      continue;
    }
    const rawId = intern(row.raw);
    const textId = intern(row.text);
    let codes = 0;
    let shift = 0;
    for (const name of row.unsupported || []) {
      if (shift >= 32) break;
      const code = UNSUPPORTED_CODES[name];
      if (code === undefined) throw new Error(`unknown unsupported name ${name}`);
      codes |= code << shift;
      shift += 4;
    }
    records.push([KIND_CODES[row.kind], rawId, textId, codes]);
  }
  const strings = pool.map((value) => new TextEncoder().encode(value));
  return encodeRawSct1({
    strings,
    records,
    version: table.version === undefined ? STYLE_KERNEL_SCT1_VERSION : table.version,
    flags: table.flags === undefined ? 0 : table.flags,
    magic: table.magic === undefined ? STYLE_KERNEL_SCT1_MAGIC : table.magic,
  });
}

function encodeRawSct1({ strings, records, version = 1, flags = 0, magic = STYLE_KERNEL_SCT1_MAGIC, poolBytesOverride = null, stringCountOverride = null }) {
  let poolBytes = 0;
  for (const bytes of strings) poolBytes += 4 + bytes.length;
  if (poolBytesOverride !== null) poolBytes = poolBytesOverride;
  const stringCount = stringCountOverride !== null ? stringCountOverride : strings.length;
  const poolSize = strings.reduce((sum, b) => sum + 4 + b.length, 0);
  const out = new Uint8Array(
    STYLE_KERNEL_SCT1_HEADER_BYTES + poolSize + records.length * STYLE_KERNEL_SCT1_ROW_BYTES,
  );
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 4; i += 1) out[i] = magic.charCodeAt(i) & 0xff;
  dv.setUint32(4, version, true);
  dv.setUint32(8, records.length, true);
  dv.setUint32(12, stringCount, true);
  dv.setUint32(16, poolBytes, true);
  dv.setUint32(20, flags, true);
  let offset = STYLE_KERNEL_SCT1_HEADER_BYTES;
  if (poolBytesOverride === null) {
    for (const bytes of strings) {
      dv.setUint32(offset, bytes.length, true);
      offset += 4;
      out.set(bytes, offset);
      offset += bytes.length;
    }
    for (const [kind, rawId, textId, codes] of records) {
      dv.setUint32(offset, kind, true);
      dv.setUint32(offset + 4, rawId, true);
      dv.setUint32(offset + 8, textId, true);
      dv.setUint32(offset + 12, codes, true);
      offset += STYLE_KERNEL_SCT1_ROW_BYTES;
    }
  }
  return out;
}

function hasCode(code, reason) {
  return (err) => {
    if (!(err instanceof StyleKernelError)) return false;
    if (err.code !== code) return false;
    if (reason !== undefined && err.details.reason !== reason) return false;
    return true;
  };
}

// ---------------------------------------------------------------------------
// 1. Decoder: valid tables
// ---------------------------------------------------------------------------

test('M264 SCT1 decoder: valid header, pool dedupe, all row kinds and unsupported nibbles', () => {
  assert.equal(STYLE_KERNEL_SCT1_MAGIC, 'SCT1');
  assert.equal(STYLE_KERNEL_SCT1_VERSION, 1);
  assert.equal(STYLE_KERNEL_SCT1_HEADER_BYTES, 24);
  assert.equal(STYLE_KERNEL_SCT1_ROW_BYTES, 16);
  assert.deepEqual(STYLE_KERNEL_CONTENT_KIND, { ABSENT: 0, STRING: 1, NONE: 2, NORMAL: 3, UNSUPPORTED: 4 });
  assert.equal(STYLE_KERNEL_CONTENT_KIND_NAMES[1], 'string');
  assert.equal(STYLE_KERNEL_CONTENT_KIND_NAMES[4], 'unsupported');
  assert.deepEqual([...STYLE_KERNEL_CONTENT_EXPORTS], [
    'air_style_content_count',
    'air_style_content_ptr',
    'air_style_content_len',
  ]);
  assert.equal(STYLE_KERNEL_CONTENT_UNSUPPORTED_CODE_NAMES[1], 'attr');
  assert.equal(STYLE_KERNEL_CONTENT_UNSUPPORTED_CODE_NAMES[8], 'no-close-quote');

  const rows = [
    { kind: 'string', raw: '"LOCKED"', text: 'LOCKED', unsupported: [] },
    { kind: 'string', raw: '"\\2022 • 😀"', text: '\u2022 \ud83d\ude00', unsupported: [] },
    null,
    { kind: 'none', raw: 'none', text: '', unsupported: [] },
    { kind: 'normal', raw: 'NoRmAl', text: '', unsupported: [] },
    {
      kind: 'unsupported',
      raw: '"x" attr(a) counter(i) counters(i, ".") url(u) open-quote close-quote no-open-quote no-close-quote',
      text: '',
      unsupported: [
        'attr', 'counter', 'counters', 'url',
        'open-quote', 'close-quote', 'no-open-quote', 'no-close-quote',
      ],
    },
    // Repeated raw/text values must dedupe to the same 1-based pool ids.
    { kind: 'string', raw: '"LOCKED"', text: 'LOCKED', unsupported: [] },
    // Empty raw and text use string id 0 (empty string).
    { kind: 'string', raw: '', text: '', unsupported: [] },
  ];
  const bytes = encodeSct1({ rows });
  const decoded = decodeSct1ContentTable(bytes);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.flags, 0);
  assert.equal(decoded.nodeCount, rows.length);
  assert.equal(decoded.rows.length, rows.length);
  assert.equal(decoded.stringCount > 0, true);
  assert.deepEqual(decoded.rows.slice(0, 6), rows.slice(0, 6));
  assert.deepEqual(decoded.rows[6], { kind: 'string', raw: '"LOCKED"', text: 'LOCKED', unsupported: [] });
  assert.deepEqual(decoded.rows[7], { kind: 'string', raw: '', text: '', unsupported: [] });

  // ArrayBuffer and offset views decode identically.
  assert.deepEqual(decodeSct1ContentTable(bytes.buffer.slice(0)).rows, decoded.rows);
  const padded = new Uint8Array(bytes.length + 8);
  padded.set(bytes, 4);
  assert.deepEqual(decodeSct1ContentTable(new DataView(padded.buffer, 4, bytes.length)).rows, decoded.rows);

  // Zero-node tree: the 24-byte header alone is a valid table.
  const empty = encodeSct1({ rows: [] });
  assert.equal(empty.length, STYLE_KERNEL_SCT1_HEADER_BYTES);
  const emptyDecoded = decodeSct1ContentTable(empty);
  assert.equal(emptyDecoded.nodeCount, 0);
  assert.deepEqual(emptyDecoded.rows, []);

  // Non-byte input fails closed with INVALID_BYTES.
  assert.throws(
    () => decodeSct1ContentTable('SCT1'),
    (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.INVALID_BYTES,
  );
});

// ---------------------------------------------------------------------------
// 2. Decoder: malformed header / pool / rows / UTF-8
// ---------------------------------------------------------------------------

test('M264 SCT1 decoder: malformed header fails closed', () => {
  const valid = encodeSct1({ rows: [{ kind: 'string', raw: '"a"', text: 'a', unsupported: [] }] });
  assert.throws(() => decodeSct1ContentTable(valid.slice(0, 23)), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'truncated-header'));
  const badMagic = valid.slice();
  badMagic[0] = 0x58;
  assert.throws(() => decodeSct1ContentTable(badMagic), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'bad-magic'));
  const badVersion = valid.slice();
  new DataView(badVersion.buffer).setUint32(4, 2, true);
  assert.throws(() => decodeSct1ContentTable(badVersion), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'bad-version'));
  const badFlags = valid.slice();
  new DataView(badFlags.buffer).setUint32(20, 1, true);
  assert.throws(() => decodeSct1ContentTable(badFlags), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'unknown-flags'));
  const highFlags = valid.slice();
  new DataView(highFlags.buffer).setUint32(20, 0x80000000, true);
  assert.throws(() => decodeSct1ContentTable(highFlags), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'unknown-flags'));
});

test('M264 SCT1 decoder: malformed pool (truncation, mismatch, string count) fails closed', () => {
  const valid = encodeSct1({ rows: [{ kind: 'string', raw: '"ab"', text: 'ab', unsupported: [] }] });

  // pool_bytes points past the buffer.
  const bigPool = valid.slice();
  new DataView(bigPool.buffer).setUint32(16, 0xffff, true);
  assert.throws(() => decodeSct1ContentTable(bigPool), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'truncated-pool'));

  // pool_bytes cuts the last string entry short (stringCount fits poolBytes/4).
  const shortPool = valid.slice();
  new DataView(shortPool.buffer).setUint32(16, 13, true);
  assert.throws(() => decodeSct1ContentTable(shortPool), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'truncated-pool-entry'));

  // string_count smaller than the entries inside pool_bytes -> pool length mismatch.
  const poolMismatch = valid.slice();
  new DataView(poolMismatch.buffer).setUint32(12, 0, true);
  assert.throws(() => decodeSct1ContentTable(poolMismatch), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'pool-length'));

  // string_count too large for pool_bytes (each entry needs >= 4 bytes).
  const tooManyStrings = valid.slice();
  new DataView(tooManyStrings.buffer).setUint32(12, 64, true);
  assert.throws(() => decodeSct1ContentTable(tooManyStrings), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'string-count'));

  // A string length that exceeds the pool section.
  const badEntryLen = valid.slice();
  new DataView(badEntryLen.buffer).setUint32(STYLE_KERNEL_SCT1_HEADER_BYTES, 200, true);
  assert.throws(() => decodeSct1ContentTable(badEntryLen), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'truncated-pool-entry'));
});

test('M264 SCT1 decoder: malformed rows (length, kind, ids, nibble codes) fail closed', () => {
  const valid = encodeSct1({
    rows: [
      { kind: 'string', raw: '"a"', text: 'a', unsupported: [] },
      { kind: 'unsupported', raw: 'attr(x)', text: '', unsupported: ['attr', 'counter'] },
      null,
    ],
  });
  assert.throws(() => decodeSct1ContentTable(valid.slice(0, valid.length - 1)), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'row-bytes'));
  const trailing = new Uint8Array(valid.length + 1);
  trailing.set(valid, 0);
  assert.throws(() => decodeSct1ContentTable(trailing), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'row-bytes'));

  const rowStart = STYLE_KERNEL_SCT1_HEADER_BYTES + new DataView(valid.buffer).getUint32(16, true);

  const badKind = valid.slice();
  new DataView(badKind.buffer).setUint32(rowStart, 5, true);
  assert.throws(() => decodeSct1ContentTable(badKind), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'row-kind'));

  const badRawId = valid.slice();
  new DataView(badRawId.buffer).setUint32(rowStart + 4, 99, true);
  assert.throws(() => decodeSct1ContentTable(badRawId), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'string-id'));

  const badTextId = valid.slice();
  new DataView(badTextId.buffer).setUint32(rowStart + 8, 99, true);
  assert.throws(() => decodeSct1ContentTable(badTextId), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'string-id'));

  // Absent rows still validate raw/text ids (mirrors the Rust decoder).
  const absentRow = STYLE_KERNEL_SCT1_HEADER_BYTES
    + new DataView(valid.buffer).getUint32(16, true)
    + 2 * STYLE_KERNEL_SCT1_ROW_BYTES;
  const absentBadId = valid.slice();
  new DataView(absentBadId.buffer).setUint32(absentRow + 4, 7, true);
  assert.throws(() => decodeSct1ContentTable(absentBadId), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'string-id'));

  // Unknown nibble code 9.
  const badCode = valid.slice();
  new DataView(badCode.buffer).setUint32(rowStart + STYLE_KERNEL_SCT1_ROW_BYTES + 12, 0x9, true);
  assert.throws(() => decodeSct1ContentTable(badCode), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'unsupported-code'));

  // A zero nibble before the word ends (0x1021: codes 1, 2, 0, 1).
  const gapCode = valid.slice();
  new DataView(gapCode.buffer).setUint32(rowStart + STYLE_KERNEL_SCT1_ROW_BYTES + 12, 0x1021, true);
  assert.throws(() => decodeSct1ContentTable(gapCode), hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, 'unsupported-code'));
});

test('M264 SCT1 decoder: strict UTF-8 strings (valid multibyte, invalid sequences, no BOM strip)', () => {
  const decodeWithStringBytes = (stringBytes) => decodeSct1ContentTable(encodeRawSct1({
    strings: [Uint8Array.from(stringBytes)],
    records: [[1, 1, 0, 0]],
  }));

  // Valid 2/3/4-byte sequences and BOM bytes (kept as U+FEFF, like Rust str::from_utf8).
  assert.equal(decodeWithStringBytes([0xc3, 0xa9]).rows[0].raw, '\u00e9');
  assert.equal(decodeWithStringBytes([0xe2, 0x82, 0xac]).rows[0].raw, '\u20ac');
  assert.equal(decodeWithStringBytes([0xf0, 0x9f, 0x98, 0x80]).rows[0].raw, '\ud83d\ude00');
  assert.equal(decodeWithStringBytes([0xef, 0xbb, 0xbf, 0x41]).rows[0].raw, '\ufeffA');

  const bad = [
    [[0x80], 'utf8-lead'],
    [[0xc0, 0xaf], 'utf8-lead'],
    [[0xc1, 0xbf], 'utf8-lead'],
    [[0xff], 'utf8-lead'],
    [[0xe0, 0x80, 0xaf], 'utf8-overlong'],
    [[0xf0, 0x80, 0x80, 0xaf], 'utf8-overlong'],
    [[0xed, 0xa0, 0x80], 'utf8-surrogate'],
    [[0xed, 0xbf, 0xbf], 'utf8-surrogate'],
    [[0xf4, 0x90, 0x80, 0x80], 'utf8-range'],
    [[0xe2, 0x82], 'utf8-truncated'],
    [[0xf0, 0x9f, 0x98], 'utf8-truncated'],
    [[0xe2, 0x28, 0xa1], 'utf8-continuation'],
  ];
  for (const [stringBytes, reason] of bad) {
    assert.throws(
      () => decodeWithStringBytes(stringBytes),
      hasCode(STYLE_KERNEL_ERROR.SCT1_INVALID, reason),
      `expected ${reason} for ${stringBytes.map((b) => b.toString(16)).join(' ')}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Content export inspection + synthetic session wiring
// ---------------------------------------------------------------------------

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
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

async function loadCoreExports() {
  const bytes = new Uint8Array(readFileSync(CORE_WASM_PATH));
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports;
}

function styleSurfaceOf(coreExports, { includeContent = true } = {}) {
  const surface = {};
  for (const key of Object.keys(coreExports)) {
    if (key === 'air_core_abi_version' || key === 'air_core_capabilities') continue;
    if (!includeContent && STYLE_KERNEL_CONTENT_EXPORTS.includes(key)) continue;
    surface[key] = coreExports[key];
  }
  return surface;
}

async function loadNoContentExports() {
  return styleSurfaceOf(await loadCoreExports(), { includeContent: false });
}

/**
 * Wrap the real unified core style-surface exports with synthetic content-info
 * exports. Content bytes are staged lazily into a freshly grown memory page at
 * pointer-read time so kernel input staging cannot clobber them.
 */
function makeContentWrapper(baseExports, spec = {}) {
  const wrapper = {};
  for (const key of Object.keys(baseExports)) wrapper[key] = baseExports[key];
  const memory = baseExports.memory;
  const bytes = spec.bytes || new Uint8Array(0);
  let stagedPtr = 0;
  const stage = () => {
    if (stagedPtr === 0) {
      memory.grow(1);
      const buffer = memory.buffer;
      stagedPtr = buffer.byteLength - bytes.length - 8;
      if (bytes.length > 0) new Uint8Array(buffer, stagedPtr, bytes.length).set(bytes);
    }
    return stagedPtr;
  };
  const resolveValue = (value, fallback) => {
    if (value === undefined) return fallback();
    return typeof value === 'function' ? value(stage) : value;
  };
  wrapper.air_style_content_count = () => resolveValue(spec.count, () => 0);
  wrapper.air_style_content_ptr = () => resolveValue(spec.ptr, () => stage());
  wrapper.air_style_content_len = () => resolveValue(spec.len, () => bytes.length);
  if (spec.partial) {
    for (const name of STYLE_KERNEL_CONTENT_EXPORTS) delete wrapper[name];
    for (const [name, value] of Object.entries(spec.partial.set || {})) wrapper[name] = value;
  }
  return wrapper;
}

test('M264 content exports: absent -> available false / undefined; partial or non-callable -> MISSING_EXPORT', async () => {
  const baseExports = await loadNoContentExports();
  const absent = inspectStyleKernelContentExports(baseExports);
  assert.equal(absent.available, false);
  assert.equal(readStyleKernelContentTable(baseExports, 1), undefined);
  const defaultBridge = createStyleKernelBridge({ wasmExports: baseExports });
  assert.equal(defaultBridge.contentInfoAvailable, false);
  assert.equal(defaultBridge.createSession().contentInfoAvailable, false);

  for (const partial of [
    { set: { air_style_content_count: () => 0 } },
    { set: { air_style_content_count: () => 0, air_style_content_ptr: () => 0 } },
    { set: { air_style_content_count: () => 0, air_style_content_ptr: () => 0, air_style_content_len: 42 } },
  ]) {
    const wrapper = makeContentWrapper(baseExports, { partial });
    assert.throws(
      () => inspectStyleKernelContentExports(wrapper),
      (err) => err instanceof StyleKernelError
        && err.code === STYLE_KERNEL_ERROR.MISSING_EXPORT
        && err.details.partial === true
        && err.details.exportGroup === 'content-info',
    );
    assert.throws(
      () => createStyleKernelBridge({ wasmExports: wrapper }),
      (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.MISSING_EXPORT,
    );
  }
});

test('M264 readStyleKernelContentTable: synthetic pointer/length/count/bounds anomalies fail closed', async () => {
  const baseExports = await loadNoContentExports();
  const rows = [
    null,
    { kind: 'string', raw: '"HELLO"', text: 'HELLO', unsupported: [] },
    { kind: 'unsupported', raw: 'attr(x)', text: '', unsupported: ['attr'] },
  ];
  const sct1 = encodeSct1({ rows });

  // Valid synthetic wrapper decodes rows through a live session readOutputs().
  const wrapper = makeContentWrapper(baseExports, { bytes: sct1, count: 3 });
  assert.equal(inspectStyleKernelContentExports(wrapper).available, true);
  const direct = readStyleKernelContentTable(wrapper, 1);
  assert.deepEqual(direct.rows, rows);
  assert.equal(direct.nodeCount, 3);
  assert.equal(direct.version, 1);
  assert.equal(direct.flags, 0);
  assert.deepEqual(Array.from(direct.bytes), Array.from(sct1));

  const bridgeExports = await loadNoContentExports();
  const bridge = createStyleKernelBridge({ wasmExports: makeContentWrapper(bridgeExports, { bytes: sct1, count: 3 }) });
  assert.equal(bridge.contentInfoAvailable, true);
  assert.equal(bridge.createSession().contentInfoAvailable, true);
  const root = doc([el('div', { className: 'e0' }), el('div', { className: 'e1' })]);
  const rulesBytes = rulesToApr1([
    { selector: '.e0', declarations: { content: '"ELEM"' } },
    { selector: '.e1', declarations: { content: 'none' } },
  ]);
  const treeBytes = encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 });
  // doc + 2 divs = 3 nodes; synthetic SCT1 rows (3) decode through readOutputs().
  const out = bridge.resolve(rulesBytes, treeBytes, { allowNodeErrors: true });
  assert.deepEqual(out.contentRows, rows);
  assert.deepEqual(out.contentTable.rows, rows);
  assert.equal(out.contentTable.nodeCount, 3);
  assert.equal(out.contentBytes.length, sct1.length);

  // Anomalies on the synthetic export surface fail closed.
  const lenZero = makeContentWrapper(baseExports, { bytes: sct1, count: 3, len: 0 });
  assert.throws(() => readStyleKernelContentTable(lenZero, 1), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  const ptrZero = makeContentWrapper(baseExports, { bytes: sct1, count: 3, ptr: 0 });
  assert.throws(() => readStyleKernelContentTable(ptrZero, 1), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  const outOfBounds = makeContentWrapper(baseExports, { bytes: sct1, count: 3, ptr: 0xfffffff0 });
  assert.throws(() => readStyleKernelContentTable(outOfBounds, 1), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  const countMismatch = makeContentWrapper(baseExports, { bytes: sct1, count: 2 });
  assert.throws(
    () => readStyleKernelContentTable(countMismatch, 1),
    (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION,
  );
  const badBytes = makeContentWrapper(baseExports, { bytes: new Uint8Array([1, 2, 3, 4]), count: 0 });
  assert.throws(
    () => readStyleKernelContentTable(badBytes, 1),
    (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.SCT1_INVALID,
  );
  const nonInteger = makeContentWrapper(baseExports, { bytes: sct1, count: () => 'nope' });
  assert.throws(
    () => readStyleKernelContentTable(nonInteger, 1),
    (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION,
  );

  // Session readOutputs validates the SCT1 row count against air_style_node_count.
  const twoRowSct1 = encodeSct1({ rows: rows.slice(0, 2) });
  const mismatchExports = await loadNoContentExports();
  const sessionCountMismatch = createStyleKernelBridge({
    wasmExports: makeContentWrapper(mismatchExports, { bytes: twoRowSct1, count: 2 }),
  });
  assert.equal(sessionCountMismatch.contentInfoAvailable, true);
  assert.throws(
    () => sessionCountMismatch.resolve(rulesBytes, treeBytes, { allowNodeErrors: true }),
    hasCode(STYLE_KERNEL_ERROR.ABI_VIOLATION),
  );
});

// ---------------------------------------------------------------------------
// 4. Real wasm content-info artifact parity (bridge.resolve)
// ---------------------------------------------------------------------------

test('M264 real content-info wasm: bridge.resolve exposes decoded contentRows matching the JS element contentInfo oracle', async () => {
  const coreExports = await loadCoreExports();
  const bridge = createStyleKernelBridge({
    exports: styleSurfaceOf(coreExports),
    memory: coreExports.memory,
  });
  assert.equal(bridge.contentInfoAvailable, true);

  const rules = [
    { selector: '.e0', declarations: { content: '"ELEM"' } },
    { selector: '.e1', declarations: { content: 'none' } },
    { selector: '.e2', declarations: { content: 'normal' } },
    { selector: '.e3', declarations: { content: 'attr(data-x)' } },
    { selector: '.e4', declarations: { content: 'counter(item)' } },
    { selector: '.e5', declarations: { content: '"\\2022 •"' } },
  ];
  const rulesBytes = rulesToApr1(rules);
  const root = doc([
    el('div', { className: 'e0' }),
    el('div', { className: 'e1' }),
    el('span', { className: 'e2' }),
    el('p', { className: 'e3' }),
    el('i', { className: 'e4', children: [textNode('t')] }),
    el('b', { className: 'e5' }),
  ]);
  const treeBytes = encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 });
  const result = bridge.resolve(rulesBytes, treeBytes);
  assert.equal(result.nodeCount, 8, 'doc + 6 elements + 1 text node');

  // JS oracle: per-node contentInfo from the element cache, null elsewhere.
  const decoded = decodePrecompiledRules(rulesBytes);
  const jsResolver = new StyleResolver();
  jsResolver.setRules(decoded.rules);
  jsResolver.resolveTree(root, { viewport: VIEWPORT });
  const expectedRows = new Array(result.nodeCount).fill(null);
  const walk = (node, index) => {
    let next = index + 1;
    const isElement = node.nodeType === 1
      || (typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#');
    if (isElement) {
      const entry = jsResolver._cache.get(node);
      const info = entry ? entry.contentInfo : null;
      expectedRows[index] = info ? { ...info, unsupported: [...info.unsupported] } : null;
    }
    for (const child of node.childNodes || []) next = walk(child, next);
    return next;
  };
  assert.equal(walk(root, 0), result.nodeCount);

  assert.deepEqual(result.contentRows, expectedRows);
  assert.equal(result.contentRows[0], null, 'document row absent');
  assert.equal(result.contentRows[1].kind, 'string');
  assert.equal(result.contentRows[1].text, 'ELEM');
  assert.equal(result.contentRows[2].kind, 'none');
  assert.equal(result.contentRows[3].kind, 'normal');
  assert.equal(result.contentRows[4].kind, 'unsupported');
  assert.deepEqual(result.contentRows[4].unsupported, ['attr']);
  assert.equal(result.contentRows[5].kind, 'unsupported');
  assert.equal(result.contentRows[5].raw, 'counter(item)');
  assert.equal(result.contentRows[6], null, 'text node row absent');
  assert.equal(result.contentRows[7].kind, 'string');
  assert.equal(result.contentRows[7].text, '\u2022\u2022');

  // A kernel surface without the content-info exports returns undefined, not an error.
  const noContentExports = await loadNoContentExports();
  const defaultBridge = createStyleKernelBridge({
    exports: noContentExports,
    memory: noContentExports.memory,
  });
  assert.equal(defaultBridge.contentInfoAvailable, false);
  const defaultOut = defaultBridge.resolve(rulesBytes, treeBytes);
  assert.equal(defaultOut.contentRows, undefined);
  assert.equal(defaultOut.contentTable, undefined);
  assert.equal(defaultOut.contentBytes, undefined);
});
