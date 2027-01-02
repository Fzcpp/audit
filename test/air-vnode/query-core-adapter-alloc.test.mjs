/**
 * M784 query-core-adapter hot-path allocation/lookup regression:
 *   - programFor() stages UTF-8 bytes byte-identical to TextEncoder across
 *     ASCII / 2-byte / 3-byte / 4-byte (astral surrogate pair) selectors and
 *     never stages lone/reversed surrogates (typed SELECTOR_SYNTAX throw, no parse call);
 *   - program bytes equal the M432 reference parse harness (vq1-encode.mjs);
 *   - runQuery() result arrays are value- and order-equivalent to the
 *     reference DataView harness across ALL/FIRST/MATCHES/CLOSEST, are fresh
 *     plain Array instances per call and never alias internal state;
 *   - nodeCount output validation stays fail-closed with exact details;
 *   - createQueryCoreAdapter() reads each required export once per lookup.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { encodeVq1Snapshot } from '../../src/air-vnode/vq1-encode.mjs';
import {
  QUERY_CORE_ADAPTER_ERROR,
  QUERY_CORE_REQUIRED_EXPORTS,
  QUERY_KERNEL_MODE,
  QueryCoreAdapterError,
  createQueryCoreAdapter,
} from '../../src/air-vnode/query-core-adapter.mjs';
import {
  MODE_ALL,
  MODE_CLOSEST,
  MODE_FIRST,
  MODE_MATCHES,
  instantiateQueryKernel,
  parseQueryProgram,
  runQueryRaw,
} from './vq1-encode.mjs';

const encoder = new TextEncoder();

function spyExports(exports) {
  const staged = [];
  const wrapped = {};
  for (const key of Object.keys(exports)) {
    const value = exports[key];
    if (typeof value !== 'function') {
      wrapped[key] = value;
      continue;
    }
    if (key === 'air_style_selector_parse') {
      wrapped[key] = (ptr, len, dialect) => {
        staged.push(new Uint8Array(exports.memory.buffer, ptr, len).slice());
        return value.call(exports, ptr, len, dialect);
      };
    } else {
      wrapped[key] = (...args) => value.apply(exports, args);
    }
  }
  return { wrapped, staged };
}

function buildDoc() {
  const doc = createVirtualDocument();
  doc.body.innerHTML = [
    '<div id="root" class="wrap item">',
    '  <ul id="list">',
    '    <li id="a" class="item card" data-m784="äö">one</li>',
    '    <li id="b" class="card" data-m784="😀">two</li>',
    '    <li id="c" class="item card" data-m784="日本語">three</li>',
    '  </ul>',
    '  <p id="note" class="card" data-m784="äö">note</p>',
    '</div>',
  ].join('');
  return doc;
}

test('M784 programFor stages exact UTF-8 bytes and matches reference parse', async () => {
  const exports = await instantiateQueryKernel();
  const { wrapped, staged } = spyExports(exports);
  const adapter = createQueryCoreAdapter({ core: wrapped });
  assert.ok(adapter);
  const selectors = [
    'ul li.m784-utf8-a',
    '[data-m784="äö"]',
    '[data-m784="日本語"]',
    '[data-m784="😀𝄞"]',
    'div[data-m784="äö日本語😀"]',
  ];
  for (const selector of selectors) {
    const before = staged.length;
    const program = adapter.programFor(selector);
    assert.ok(program instanceof Uint8Array, `kernel program expected for ${selector}`);
    assert.equal(staged.length, before + 1, `exactly one parse staging for ${selector}`);
    assert.deepEqual(staged[before], encoder.encode(selector), `UTF-8 staging bytes for ${selector}`);
    assert.equal(String.fromCharCode(program[0], program[1], program[2], program[3]), 'CSP1');
    // Cached program: no re-encode, no re-staging, identical reference.
    assert.strictEqual(adapter.programFor(selector), program);
    assert.equal(staged.length, before + 1);
    // Same program bytes as the TextEncoder reference parse harness.
    const ref = parseQueryProgram(exports, selector);
    assert.equal(ref.ok, true, `reference parse ok for ${selector}`);
    const refBytes = new Uint8Array(exports.memory.buffer, ref.ptr, ref.len).slice();
    assert.deepEqual(program, refBytes, `program bytes match reference for ${selector}`);
  }
  for (const bad of ['div\uD800', 'div\uDC00', '\uDC00\uD800']) {
    const before = staged.length;
    assert.throws(
      () => adapter.programFor(bad),
      (err) => err instanceof QueryCoreAdapterError
        && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED
        && err.selector === bad,
      `unpaired surrogate fails closed: ${JSON.stringify(bad)}`,
    );
    assert.equal(staged.length, before, 'unpaired surrogate never reaches parse staging');
  }
});

test('M784 runQuery result mapping equals the reference DataView harness across modes', async () => {
  const exports = await instantiateQueryKernel();
  const adapter = createQueryCoreAdapter({ core: exports });
  const doc = buildDoc();
  const enc = encodeVq1Snapshot(doc.documentElement, { includeRoot: true });
  assert.equal(enc.supported, true);
  const scope = enc.rootIndex;
  const nodeCount = enc.nodes.length;
  const aIdx = enc.indexByNode.get(doc.getElementById('a'));
  const bIdx = enc.indexByNode.get(doc.getElementById('b'));
  const cIdx = enc.indexByNode.get(doc.getElementById('c'));
  const noteIdx = enc.indexByNode.get(doc.getElementById('note'));

  const allSelectors = [
    '*', 'li', '.card', 'li.card', '#list > li', '[data-m784="äö"]',
    '[data-m784="😀"]', '[data-m784="日本語"]', '#a, #note', '.m784-none',
  ];
  for (const selector of allSelectors) {
    const ref = parseQueryProgram(exports, selector);
    assert.equal(ref.ok, true, `reference parse ok for ${selector}`);
    const expected = runQueryRaw(exports, enc.bytes, ref, MODE_ALL, 0, scope);
    assert.equal(expected.status, 0, `reference query status for ${selector}`);
    const program = adapter.programFor(selector);
    assert.ok(program instanceof Uint8Array, `kernel program for ${selector}`);
    const actual = adapter.runQuery({
      snapshotBytes: enc.bytes,
      programBytes: program,
      mode: QUERY_KERNEL_MODE.ALL,
      targetIndex: 0,
      scopeIndex: scope,
      nodeCount,
    });
    assert.ok(Array.isArray(actual), `plain Array for ${selector}`);
    assert.equal(Object.getPrototypeOf(actual), Array.prototype);
    assert.deepEqual(actual, expected.results, `ALL parity for ${selector}`);
    for (let i = 0; i < actual.length; i++) {
      assert.equal(typeof actual[i], 'number');
      if (i > 0 && !selector.includes(',')) {
        assert.ok(actual[i] > actual[i - 1], `document-order ascending results for ${selector}`);
      }
    }
  }

  const modeCases = [
    [QUERY_KERNEL_MODE.FIRST, MODE_FIRST, 0, 'li.card'],
    [QUERY_KERNEL_MODE.MATCHES, MODE_MATCHES, bIdx, 'li.card'],
    [QUERY_KERNEL_MODE.MATCHES, MODE_MATCHES, noteIdx, '.card'],
    [QUERY_KERNEL_MODE.MATCHES, MODE_MATCHES, noteIdx, 'li.card'],
    [QUERY_KERNEL_MODE.CLOSEST, MODE_CLOSEST, cIdx, 'li.card'],
    [QUERY_KERNEL_MODE.CLOSEST, MODE_CLOSEST, noteIdx, '.card'],
  ];
  for (const [mode, refMode, target, selector] of modeCases) {
    const ref = parseQueryProgram(exports, selector);
    assert.equal(ref.ok, true);
    const expected = runQueryRaw(exports, enc.bytes, ref, refMode, target, target);
    assert.equal(expected.status, 0);
    const program = adapter.programFor(selector);
    const actual = adapter.runQuery({
      snapshotBytes: enc.bytes,
      programBytes: program,
      mode,
      targetIndex: target,
      scopeIndex: target,
      nodeCount,
    });
    assert.deepEqual(actual, expected.results, `mode ${mode} parity for ${selector} @${target}`);
  }
  assert.deepEqual(
    adapter.runQuery({
      snapshotBytes: enc.bytes,
      programBytes: adapter.programFor('li.card'),
      mode: QUERY_KERNEL_MODE.ALL,
      targetIndex: 0,
      scopeIndex: scope,
      nodeCount,
    }),
    [aIdx, bIdx, cIdx],
  );
});

test('M784 runQuery returns fresh arrays and keeps nodeCount validation fail-closed', async () => {
  const exports = await instantiateQueryKernel();
  const adapter = createQueryCoreAdapter({ core: exports });
  const doc = buildDoc();
  const enc = encodeVq1Snapshot(doc.documentElement, { includeRoot: true });
  const scope = enc.rootIndex;
  const nodeCount = enc.nodes.length;
  const program = adapter.programFor('li.card');
  const noneProgram = adapter.programFor('.m784-none');
  const aIdx = enc.indexByNode.get(doc.getElementById('a'));
  const bIdx = enc.indexByNode.get(doc.getElementById('b'));
  const cIdx = enc.indexByNode.get(doc.getElementById('c'));

  const first = adapter.runQuery({
    snapshotBytes: enc.bytes, programBytes: program, mode: QUERY_KERNEL_MODE.ALL, scopeIndex: scope, nodeCount,
  });
  assert.deepEqual(first, [aIdx, bIdx, cIdx]);
  first.push(9999);
  first[0] = -1;
  const second = adapter.runQuery({
    snapshotBytes: enc.bytes, programBytes: program, mode: QUERY_KERNEL_MODE.ALL, scopeIndex: scope, nodeCount,
  });
  assert.notStrictEqual(second, first);
  assert.deepEqual(second, [aIdx, bIdx, cIdx]);

  // nodeCount default (null) skips the range check (existing contract).
  assert.deepEqual(
    adapter.runQuery({
      snapshotBytes: enc.bytes, programBytes: program, mode: QUERY_KERNEL_MODE.ALL, scopeIndex: scope,
    }),
    [aIdx, bIdx, cIdx],
  );
  assert.deepEqual(
    adapter.runQuery({
      snapshotBytes: enc.bytes, programBytes: program, mode: QUERY_KERNEL_MODE.ALL, scopeIndex: scope, nodeCount: cIdx + 1,
    }),
    [aIdx, bIdx, cIdx],
  );

  // Every mapped index is range-checked fail-closed with exact details.
  assert.throws(
    () => adapter.runQuery({
      snapshotBytes: enc.bytes, programBytes: program, mode: QUERY_KERNEL_MODE.ALL, scopeIndex: scope, nodeCount: cIdx,
    }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT
      && err.index === cIdx && err.nodeCount === cIdx && err.mode === QUERY_KERNEL_MODE.ALL,
  );
  assert.throws(
    () => adapter.runQuery({
      snapshotBytes: enc.bytes, programBytes: program, mode: QUERY_KERNEL_MODE.ALL, scopeIndex: scope, nodeCount: bIdx,
    }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT
      && err.index === bIdx,
  );
  assert.throws(
    () => adapter.runQuery({
      snapshotBytes: enc.bytes, programBytes: program, mode: QUERY_KERNEL_MODE.FIRST, scopeIndex: scope, nodeCount: aIdx,
    }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT
      && err.index === aIdx && err.mode === QUERY_KERNEL_MODE.FIRST,
  );

  // Empty result set is a fresh plain [] every call.
  const empty1 = adapter.runQuery({
    snapshotBytes: enc.bytes, programBytes: noneProgram, mode: QUERY_KERNEL_MODE.ALL, scopeIndex: scope, nodeCount,
  });
  const empty2 = adapter.runQuery({
    snapshotBytes: enc.bytes, programBytes: noneProgram, mode: QUERY_KERNEL_MODE.ALL, scopeIndex: scope, nodeCount,
  });
  assert.deepEqual(empty1, []);
  assert.notStrictEqual(empty1, empty2);
});

test('M784 createQueryCoreAdapter reads each required export once during validation', async () => {
  const exports = await instantiateQueryKernel();
  const counts = Object.create(null);
  const counted = { memory: exports.memory };
  for (const name of QUERY_CORE_REQUIRED_EXPORTS) {
    Object.defineProperty(counted, name, {
      enumerable: true,
      configurable: true,
      get() {
        counts[name] = (counts[name] || 0) + 1;
        return exports[name];
      },
    });
  }
  const adapter = createQueryCoreAdapter({ core: counted });
  assert.ok(adapter);
  for (const name of QUERY_CORE_REQUIRED_EXPORTS) {
    let expected = 1;
    if (name === 'air_style_selector_query') expected += 1;
    if (name === 'air_style_selector_query_abi_version' || name === 'air_style_selector_abi_version') expected += 1;
    assert.equal(counts[name], expected, `lookup count for ${name}`);
  }

  // Non-callable export: single read, fail-closed with exact details.
  const badCounts = Object.create(null);
  const nonCallable = { memory: exports.memory };
  for (const name of QUERY_CORE_REQUIRED_EXPORTS) {
    const value = name === 'air_style_selector_parse' ? 42 : exports[name];
    Object.defineProperty(nonCallable, name, {
      enumerable: true,
      configurable: true,
      get() {
        badCounts[name] = (badCounts[name] || 0) + 1;
        return value;
      },
    });
  }
  assert.throws(
    () => createQueryCoreAdapter({ core: nonCallable }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS
      && err.exportName === 'air_style_selector_parse'
      && err.nonCallable.length === 1 && err.nonCallable[0] === 'air_style_selector_parse'
      && err.missing.length === 0 && err.present === QUERY_CORE_REQUIRED_EXPORTS.length - 1,
  );
  assert.equal(badCounts.air_style_selector_parse, 1, 'non-callable export is read once');
  assert.equal(badCounts.air_style_selector_query, 2, 'entry detection + validation loop');

  // Missing export: single read, fail-closed with exact details.
  const missCounts = Object.create(null);
  const partial = { memory: exports.memory };
  for (const name of QUERY_CORE_REQUIRED_EXPORTS) {
    const value = name === 'air_style_selector_program_len' ? undefined : exports[name];
    Object.defineProperty(partial, name, {
      enumerable: true,
      configurable: true,
      get() {
        missCounts[name] = (missCounts[name] || 0) + 1;
        return value;
      },
    });
  }
  assert.throws(
    () => createQueryCoreAdapter({ core: partial }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS
      && err.missing.length === 1 && err.missing[0] === 'air_style_selector_program_len'
      && err.nonCallable.length === 0 && err.present === QUERY_CORE_REQUIRED_EXPORTS.length - 1,
  );
  assert.equal(missCounts.air_style_selector_program_len, 1, 'missing export is read once');
});
