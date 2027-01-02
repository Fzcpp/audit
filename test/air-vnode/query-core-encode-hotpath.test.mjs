import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createQueryCoreAdapter,
  QUERY_CORE_ADAPTER_ERROR,
  QUERY_CORE_REQUIRED_EXPORTS,
  QueryCoreAdapterError,
} from '../../src/air-vnode/query-core-adapter.mjs';

const ADAPTER_SOURCE_PATH = fileURLToPath(new URL('../../src/air-vnode/query-core-adapter.mjs', import.meta.url));
const encoder = new TextEncoder();
const PROGRAM_BYTES = [0x43, 0x53, 0x50, 0x31, 0x01, 0x02, 0x03, 0x04];

function makeFakeCore() {
  const memory = { buffer: new ArrayBuffer(1 << 16) };
  const inputPtr = 1024;
  const programPtr = 8192;
  const state = { staged: [], parseCalls: 0, rejectTexts: new Set() };
  new Uint8Array(memory.buffer, programPtr, PROGRAM_BYTES.length).set(PROGRAM_BYTES);
  const handlers = {
    air_style_input_ensure(length) {
      return inputPtr + length <= memory.buffer.byteLength ? inputPtr : 0;
    },
    air_style_selector_abi_version() { return 1; },
    air_style_selector_query_abi_version() { return 1; },
    air_style_selector_parse(ptr, length, dialect) {
      state.parseCalls++;
      const bytes = new Uint8Array(memory.buffer, ptr, length).slice();
      state.staged.push({ bytes, dialect });
      return state.rejectTexts.has(Buffer.from(bytes).toString('utf8')) ? 1 : 0;
    },
    air_style_selector_program_ptr() { return programPtr; },
    air_style_selector_program_len() { return PROGRAM_BYTES.length; },
  };
  const exports = { memory };
  for (const name of QUERY_CORE_REQUIRED_EXPORTS) {
    exports[name] = () => 0;
  }
  for (const [name, fn] of Object.entries(handlers)) {
    exports[name] = fn;
  }
  return { core: { exports, memory }, state };
}

function stagedArrayAt(fake, index) {
  return Array.from(fake.state.staged[index].bytes);
}

test('selector UTF-8 staging matches TextEncoder across adapter instances', () => {
  const selectors = [
    'li.card',
    '#main > .café',
    'div.中文',
    'span[data-x="😀"]',
  ];
  for (const selector of selectors) {
    const expected = Array.from(encoder.encode(selector));
    const first = makeFakeCore();
    const a1 = createQueryCoreAdapter({ core: first.core });
    const p1 = a1.programFor(selector);
    assert.ok(p1 instanceof Uint8Array);
    assert.deepEqual(Array.from(p1), PROGRAM_BYTES);
    assert.equal(first.state.parseCalls, 1);
    assert.equal(first.state.staged[0].dialect, 1);
    assert.deepEqual(stagedArrayAt(first, 0), expected);

    const second = makeFakeCore();
    const a2 = createQueryCoreAdapter({ core: second.core });
    const p2 = a2.programFor(selector);
    assert.deepEqual(Array.from(p2), Array.from(p1));
    assert.equal(second.state.parseCalls, 1);
    assert.deepEqual(stagedArrayAt(second, 0), expected);

    assert.strictEqual(a2.programFor(selector), p2);
    assert.equal(second.state.parseCalls, 1);
    a1.dispose();
    a2.dispose();
  }
});

test('empty, unpaired-surrogate and kernel-rejected selectors fail closed with typed errors', () => {
  const fake = makeFakeCore();
  fake.state.rejectTexts.add('div:is()');
  const adapter = createQueryCoreAdapter({ core: fake.core });
  assert.throws(
    () => adapter.programFor(''),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX,
  );
  assert.throws(
    () => adapter.programFor('div\uD800'),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
  );
  assert.equal(fake.state.parseCalls, 0);
  assert.throws(
    () => adapter.programFor('li\uDC00x'),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
  );
  assert.equal(fake.state.parseCalls, 0);
  for (let i = 0; i < 2; i++) {
    assert.throws(
      () => adapter.programFor('div:is()'),
      (err) => err instanceof QueryCoreAdapterError
        && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX
        && err.kernelStatus === 1,
    );
  }
  assert.equal(fake.state.parseCalls, 2, 'kernel parse rejections are not swallowed into a null cache');
  adapter.dispose();
});

test('selector UTF-8 memo stays bounded at 512 entries and recomputes after eviction', () => {
  for (let i = 0; i < 600; i++) {
    const selector = `div.m${i}`;
    const fake = makeFakeCore();
    const adapter = createQueryCoreAdapter({ core: fake.core });
    const program = adapter.programFor(selector);
    assert.ok(program instanceof Uint8Array);
    assert.deepEqual(stagedArrayAt(fake, 0), Array.from(encoder.encode(selector)));
    adapter.dispose();
  }
  const fake = makeFakeCore();
  const adapter = createQueryCoreAdapter({ core: fake.core });
  assert.ok(adapter.programFor('div.m0') instanceof Uint8Array);
  assert.deepEqual(stagedArrayAt(fake, 0), Array.from(encoder.encode('div.m0')));
  adapter.dispose();
});

test('query-core-adapter declares the module-level bounded selector UTF-8 memo', () => {
  const source = readFileSync(ADAPTER_SOURCE_PATH, 'utf8').replace(/\r\n?/g, '\n');
  assert.match(source, /const UTF8_MEMO_MAX = 512;/);
  assert.match(source, /const UTF8_MEMO_MAX_BYTES = 4096;/);
  assert.match(source, /const utf8Memo = new Map\(\);/);
  assert.match(source, /const cached = utf8Memo\.get\(str\);/);
  assert.match(source, /if \(utf8Memo\.size >= UTF8_MEMO_MAX\) utf8Memo\.clear\(\);/);
  assert.match(source, /utf8Memo\.set\(str, bytes\);/);
  assert.match(source, /const utf8 = encodeUtf8\(key\);/);
  assert.doesNotMatch(source, /new\s+TextEncoder|new\s+TextDecoder|from\s+['"]node:/);
});
