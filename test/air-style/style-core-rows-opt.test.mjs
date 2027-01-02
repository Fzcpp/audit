/**
 * M982 STYLEADAPTERROWS: readOutputsWithReuse row materialization optimization
 * parity against the baseline module (HEAD:src/air-style/style-core-adapter.mjs).
 *
 * Verifies for both real wasm sessions and synthetic mock exports:
 *   - identical exported symbol names, output keys/order, field values, row
 *     words, row WeakMap indices, error arrays and side-table bytes;
 *   - identical wasm export call sequence and call counts;
 *   - identical per-cache row-instance reuse counts and exact reused instance
 *     positions (unchanged rows keep their previous Uint32Array reference,
 *     changed rows get fresh independent Uint32Array instances);
 *   - identical error-record reference reuse and outer-array freshness;
 *   - identical fail-closed ABI violation behavior and error shapes.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import {
  STYLE_CORE_RECORD_WORDS,
  STYLE_CORE_SIDE_TABLE_COUNT,
  createStyleCoreAdapter as createCurrentAdapter,
  getStyleCoreRowIndex as getCurrentRowIndex,
} from '../../src/air-style/style-core-adapter.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

const BASELINE_COMMIT = '4f16ed153ee3b1dd972c0133d7fb5ebdb58602cb';

async function loadBaselineModule() {
  const source = execFileSync(
    'git',
    ['show', `${BASELINE_COMMIT}:src/air-style/style-core-adapter.mjs`],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  ).replace(/\r\n?/g, '\n');
  const replacements = [
    ["'../air-contracts/style-record-v2.mjs'", `'${pathToFileURL(path.join(ROOT, 'src/air-contracts/style-record-v2.mjs')).href}'`],
    ["'../air-contracts/style-side-tables-core.mjs'", `'${pathToFileURL(path.join(ROOT, 'src/air-contracts/style-side-tables-core.mjs')).href}'`],
    ["'./selector.mjs'", `'${pathToFileURL(path.join(ROOT, 'src/air-style/selector.mjs')).href}'`],
  ];
  let rewritten = source;
  for (const [from, to] of replacements) {
    assert.ok(rewritten.includes(from), `baseline import specifier ${from} present`);
    rewritten = rewritten.split(from).join(to);
  }
  const url = `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`;
  return import(url);
}

function snapshotWithIndices(out, getIndex) {
  assert.deepEqual(Object.keys(out), [
    'status',
    'rulesStatus',
    'treeStatus',
    'abiVersion',
    'nodeCount',
    'recomputedCount',
    'records',
    'errors',
    'nodeErrors',
    'errorCount',
    'ok',
    'sideBytes',
    'sideRowCounts',
  ]);
  return {
    status: out.status,
    rulesStatus: out.rulesStatus,
    treeStatus: out.treeStatus,
    abiVersion: out.abiVersion,
    nodeCount: out.nodeCount,
    recomputedCount: out.recomputedCount,
    errorCount: out.errorCount,
    ok: out.ok,
    errors: Array.from(out.errors),
    records: out.records.map((row) => ({
      isU32: row instanceof Uint32Array,
      byteLength: row.buffer.byteLength,
      words: Array.from(row),
      index: getIndex(row),
    })),
    nodeErrors: out.nodeErrors.map((e) => ({
      keys: Object.keys(e),
      nodeIndex: e.nodeIndex,
      code: e.code,
      name: e.name,
      errorCode: e.errorCode,
      message: e.message,
      frozen: Object.isFrozen(e),
    })),
    sideBytes: Array.from(out.sideBytes),
    sideRowCounts: Array.from(out.sideRowCounts),
  };
}

function runOutputPair({
  baseOut,
  currOut,
  baseGetIdx,
  currGetIdx,
  baseCacheKey,
  currCacheKey,
  basePrevByCache,
  currPrevByCache,
  label,
}) {
  assert.deepEqual(
    snapshotWithIndices(currOut, currGetIdx),
    snapshotWithIndices(baseOut, baseGetIdx),
    `output fields/rows/errors/indices identical: ${label}`,
  );
  const basePrev = basePrevByCache.get(baseCacheKey) || null;
  const currPrev = currPrevByCache.get(currCacheKey) || null;
  const baseReusedRows = basePrev ? baseOut.records.map((r) => basePrev.records.includes(r)) : baseOut.records.map(() => false);
  const currReusedRows = currPrev ? currOut.records.map((r) => currPrev.records.includes(r)) : currOut.records.map(() => false);
  assert.deepEqual(currReusedRows, baseReusedRows, `row reuse flags identical: ${label}`);
  const baseReusedErrs = basePrev ? baseOut.nodeErrors.map((r) => basePrev.nodeErrors.includes(r)) : baseOut.nodeErrors.map(() => false);
  const currReusedErrs = currPrev ? currOut.nodeErrors.map((r) => currPrev.nodeErrors.includes(r)) : currOut.nodeErrors.map(() => false);
  assert.deepEqual(currReusedErrs, baseReusedErrs, `error record reuse flags identical: ${label}`);

  if (basePrev) {
    assert.notEqual(baseOut.records, basePrev.records, 'baseline outer records array is fresh');
    assert.notEqual(currOut.records, currPrev.records, 'current outer records array is fresh');
    assert.notEqual(baseOut.errors, basePrev.errors);
    assert.notEqual(currOut.errors, currPrev.errors);
    assert.notEqual(baseOut.nodeErrors, basePrev.nodeErrors);
    assert.notEqual(currOut.nodeErrors, currPrev.nodeErrors);
    assert.notEqual(baseOut.sideBytes, basePrev.sideBytes);
    assert.notEqual(currOut.sideBytes, currPrev.sideBytes);
  }

  basePrevByCache.set(baseCacheKey, {
    records: baseOut.records.slice(),
    nodeErrors: baseOut.nodeErrors.slice(),
  });
  currPrevByCache.set(currCacheKey, {
    records: currOut.records.slice(),
    nodeErrors: currOut.nodeErrors.slice(),
  });
  return baseReusedRows.reduce((sum, flag) => sum + (flag ? 1 : 0), 0);
}

function instrumentExports(exportsObj) {
  const calls = [];
  const proxy = {};
  for (const key of Object.keys(exportsObj)) {
    const value = exportsObj[key];
    if (typeof value !== 'function') {
      proxy[key] = value;
      continue;
    }
    proxy[key] = function wrapped(...args) {
      calls.push([key, ...args]);
      return value.apply(exportsObj, args);
    };
  }
  return { proxy, calls };
}

let cachedCoreModule = null;
function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
  }
  return cachedCoreModule;
}

function freshCoreExports() {
  return new WebAssembly.Instance(coreModule(), {}).exports;
}

test('M982 module named exports match baseline exactly', async () => {
  const baseline = await loadBaselineModule();
  const currentNs = await import('../../src/air-style/style-core-adapter.mjs');
  assert.deepEqual(Object.keys(currentNs), Object.keys(baseline));
});

test('M982 real wasm readOutputsWithReuse matches baseline rows, wasm calls and reuse counts', async () => {
  const baseline = await loadBaselineModule();
  const baseRaw = freshCoreExports();
  const currRaw = freshCoreExports();
  const baseInst = instrumentExports(baseRaw);
  const currInst = instrumentExports(currRaw);
  const baseAdapter = baseline.createStyleCoreAdapter({ core: { exports: baseInst.proxy, memory: baseRaw.memory } });
  const currAdapter = createCurrentAdapter({ core: { exports: currInst.proxy, memory: currRaw.memory } });

  const rules = [
    { selector: '.a', declarations: { color: '#112233', width: '10px' } },
    { selector: '.b', declarations: { color: '#445566', width: '20px', height: '30px' } },
    { selector: '.c', declarations: { color: '#778899', padding: '3px' } },
    {
      selector: '.bad',
      declarations: {
        color: '#112233',
        'background-image': 'linear-gradient(red, blue)',
        'background-repeat': 'bogus',
      },
    },
    {
      selector: '.bad2',
      declarations: {
        'background-image': 'linear-gradient(red, blue)',
        'background-repeat': 'bogus',
        width: '999999999999px',
      },
    },
  ];
  const rulesBytes = encodeKernelRules(rules);
  const classCycle = ['a', 'b', 'bad', 'c', 'bad2', 'a'];
  const encode = (round) => {
    const nodes = [];
    for (let i = 0; i < 18; i += 1) {
      const cls = classCycle[(i + round * 2) % classCycle.length];
      nodes.push(el('div', { className: i % 5 === round % 5 ? cls : (i % 2 ? 'a' : 'b') }));
    }
    if (round === 5) nodes.push(el('span', { className: 'bad' }));
    if (round === 6) nodes.pop();
    return encodeTreeV2(doc(nodes), {
      viewport: { width: 1000, height: 800 },
      defaultFontSize: 16,
      schemaRev: 3,
      pseudoElements: [],
    });
  };

  const baseSession = baseAdapter.createSession();
  const currSession = currAdapter.createSession();
  try {
    baseSession.registerRules(rulesBytes);
    currSession.registerRules(rulesBytes);

    const internalKey = {};
    const externalKey = {};
    const altKey = {};
    const baseCache = { records: null, codes: null, nodeErrorByIndex: null, nodeCount: -1, wordScratch: null };
    const currCache = { records: null, codes: null, nodeErrorByIndex: null, nodeCount: -1, wordScratch: null };
    const baseExtCache = { records: null, codes: null, nodeErrorByIndex: null, nodeCount: -1, wordScratch: null };
    const currExtCache = { records: null, codes: null, nodeErrorByIndex: null, nodeCount: -1, wordScratch: null };
    const basePrevByCache = new Map();
    const currPrevByCache = new Map();

    const reusedHistory = [];
    for (let round = 0; round < 8; round += 1) {
      const treeBytes = encode(round);
      baseSession.setTree(treeBytes).resolve();
      currSession.setTree(treeBytes).resolve();

      const plan = round % 3 === 0
        ? [
          [undefined, undefined, internalKey],
          [undefined, undefined, internalKey],
          [baseCache, currCache, externalKey],
          [baseCache, currCache, externalKey],
        ]
        : round % 3 === 1
          ? [
            [baseCache, currCache, externalKey],
            [baseCache, currCache, externalKey],
            [undefined, undefined, internalKey],
          ]
          : [
            [baseExtCache, currExtCache, altKey],
            [baseExtCache, currExtCache, altKey],
            [null, null, internalKey],
          ];

      for (let p = 0; p < plan.length; p += 1) {
        const [bCacheArg, cCacheArg, key] = plan[p];
        baseInst.calls.length = 0;
        currInst.calls.length = 0;
        const baseOut = baseSession.readOutputsWithReuse(bCacheArg);
        const currOut = currSession.readOutputsWithReuse(cCacheArg);

        assert.deepEqual(currInst.calls, baseInst.calls, `wasm call sequence identical at round ${round} pass ${p}`);
        const reusedCount = runOutputPair({
          baseOut,
          currOut,
          baseGetIdx: baseline.getStyleCoreRowIndex,
          currGetIdx: getCurrentRowIndex,
          baseCacheKey: key,
          currCacheKey: key,
          basePrevByCache,
          currPrevByCache,
          label: `round ${round} pass ${p}`,
        });
        reusedHistory.push(reusedCount);

        // Caller mutation of returned row words / errors must behave identically.
        if (currOut.records.length > 0) {
          baseOut.records[0][0] = (baseOut.records[0][0] ^ 0x5a5a5a5a) >>> 0;
          currOut.records[0][0] = (currOut.records[0][0] ^ 0x5a5a5a5a) >>> 0;
          baseOut.errors[0] = 123456;
          currOut.errors[0] = 123456;
          assert.equal(currOut.records[0][0], baseOut.records[0][0]);
        }
      }

      baseInst.calls.length = 0;
      currInst.calls.length = 0;
      const baseFresh = baseSession.readOutputs();
      const currFresh = currSession.readOutputs();
      assert.deepEqual(currInst.calls, baseInst.calls, 'readOutputs wasm calls identical');
      assert.deepEqual(
        snapshotWithIndices(currFresh, getCurrentRowIndex),
        snapshotWithIndices(baseFresh, baseline.getStyleCoreRowIndex),
      );
      const prevInternal = currPrevByCache.get(internalKey);
      if (prevInternal) {
        for (let i = 0; i < currFresh.records.length; i += 1) {
          assert.ok(!prevInternal.records.includes(currFresh.records[i]), 'readOutputs rows are fresh instances');
        }
      }
    }

    assert.ok(reusedHistory.some((n) => n > 0), 'script observed non-trivial row reuse');
  } finally {
    baseSession.dispose();
    currSession.dispose();
    baseAdapter.dispose();
    currAdapter.dispose();
  }
});

const APR1_BYTES = Uint8Array.from([0x41, 0x50, 0x52, 0x31, 1, 0, 0, 0]);
const TREE_BYTES = Uint8Array.from([0x41, 0x53, 0x54, 0x31, 1, 0, 0, 0]);
const RECORDS_OFFSET = 8192;
const INPUT_PTR = 1024;

function makeMock(options = {}) {
  const memory = options.memory || new WebAssembly.Memory({ initial: 1 });
  const initialNodeCount = options.nodeCount === undefined ? 4 : options.nodeCount;
  const state = {
    memory,
    nodeCount: initialNodeCount,
    recomputedCount: options.recomputedCount === undefined ? 2 : options.recomputedCount,
    errors: options.errors ? options.errors.slice() : new Array(initialNodeCount).fill(0),
    sideBytes: options.sideBytes === undefined
      ? Uint8Array.from([0x53, 0x53, 0x54, 0x31, 1, 0, 0, 0])
      : options.sideBytes.slice(),
    sideRowCounts: options.sideRowCounts
      ? options.sideRowCounts.slice()
      : Array.from({ length: STYLE_CORE_SIDE_TABLE_COUNT }, (_, i) => i * 3),
    overrides: { ...(options.overrides || {}) },
    sessions: new Map(),
    sessionSeq: 0,
    rowSeed: options.rowSeed || 0,
  };
  const sessionOf = (handle) => state.sessions.get(handle >>> 0) || null;

  function writeOutput(s) {
    const n = s.outputNodeCount;
    const buffer = memory.buffer;
    if (n > 0) {
      const flat = new Uint32Array(buffer, RECORDS_OFFSET, n * STYLE_CORE_RECORD_WORDS);
      for (let i = 0; i < n; i += 1) {
        const base = i * STYLE_CORE_RECORD_WORDS;
        for (let w = 0; w < STYLE_CORE_RECORD_WORDS; w += 1) {
          flat[base + w] = (Math.imul(i + 1 + state.rowSeed, 0x9e3779b1) ^ Math.imul(w, 2654435761)) >>> 0;
        }
        flat[base + 2] = s.outputErrors[i] >>> 0;
      }
      const ev = new Uint32Array(buffer, RECORDS_OFFSET + n * STYLE_CORE_RECORD_WORDS * 4, n);
      for (let i = 0; i < n; i += 1) ev[i] = s.outputErrors[i] >>> 0;
      if (s.outputSideBytes.length > 0) {
        new Uint8Array(
          buffer,
          RECORDS_OFFSET + n * STYLE_CORE_RECORD_WORDS * 4 + n * 4,
          s.outputSideBytes.length,
        ).set(s.outputSideBytes);
      }
    }
  }

  const exportsObj = {
    memory,
    air_style_abi_version() { return 1; },
    air_style_session_new() {
      state.sessionSeq += 1;
      const handle = state.sessionSeq;
      state.sessions.set(handle, {
        resolved: false,
        outputNodeCount: 0,
        outputErrors: [],
        outputSideBytes: new Uint8Array(0),
      });
      return handle;
    },
    air_style_session_free(handle) {
      state.sessions.delete(handle >>> 0);
    },
    air_style_input_ensure() { return INPUT_PTR; },
    air_style_input_ptr() { return INPUT_PTR; },
    air_style_register_rules() { return 0; },
    air_style_set_tree() { return 0; },
    air_style_resolve(handle) {
      const s = sessionOf(handle);
      if (!s) return 10;
      s.resolved = true;
      s.outputNodeCount = state.nodeCount;
      s.outputErrors = state.errors.slice();
      s.outputSideBytes = state.sideBytes.slice();
      writeOutput(s);
      return 0;
    },
    air_style_node_count(handle) {
      if (state.overrides.throwOn === 'air_style_node_count') throw new Error('node_count boom');
      if (state.overrides.nodeCountReturn !== undefined) return state.overrides.nodeCountReturn;
      const s = sessionOf(handle);
      return s ? s.outputNodeCount : 0;
    },
    air_style_recomputed_count(handle) {
      if (state.overrides.throwOn === 'air_style_recomputed_count') throw new Error('recomputed boom');
      if (state.overrides.recomputedCountReturn !== undefined) return state.overrides.recomputedCountReturn;
      return state.recomputedCount;
    },
    air_style_styles_ptr(handle) {
      const s = sessionOf(handle);
      if (state.overrides.stylesPtrReturn !== undefined) return state.overrides.stylesPtrReturn;
      return s && s.outputNodeCount > 0 ? RECORDS_OFFSET : 0;
    },
    air_style_errors_ptr(handle) {
      const s = sessionOf(handle);
      const n = s ? s.outputNodeCount : 0;
      if (state.overrides.errorsPtrReturn !== undefined) return state.overrides.errorsPtrReturn;
      return n > 0 ? RECORDS_OFFSET + n * STYLE_CORE_RECORD_WORDS * 4 : 0;
    },
    air_style_side_bytes_ptr(handle) {
      const s = sessionOf(handle);
      const n = s ? s.outputNodeCount : 0;
      if (state.overrides.sidePtrReturn !== undefined) return state.overrides.sidePtrReturn;
      return s && s.outputSideBytes.length > 0 ? RECORDS_OFFSET + n * STYLE_CORE_RECORD_WORDS * 4 + n * 4 : 0;
    },
    air_style_side_bytes_len(handle) {
      const s = sessionOf(handle);
      if (state.overrides.sideLenReturn !== undefined) return state.overrides.sideLenReturn;
      return s ? s.outputSideBytes.length : 0;
    },
    air_style_side_row_count(handle, kind) {
      if (state.overrides.throwSideRowKind === kind) throw new Error(`side row ${kind} boom`);
      if (state.overrides.sideRowCountNonInt === kind) return 1.25;
      const s = sessionOf(handle);
      return state.sideRowCounts[kind] + (s && s.outputNodeCount === 0 ? 100 : 0);
    },
  };
  return { exports: exportsObj, state, memory };
}

function errShape(err) {
  return {
    name: err && err.name,
    code: err && err.code,
    message: err && err.message,
    status: err && err.status,
    exportName: err && err.exportName,
    operation: err && err.operation,
    nodeIndex: err && err.nodeIndex,
    rowErrorCode: err && err.rowErrorCode,
    details: err && err.details
      ? Object.fromEntries(Object.entries(err.details).filter(([k]) => k !== 'cause'))
      : err && err.details,
  };
}

function freshCache() {
  return { records: null, codes: null, nodeErrorByIndex: null, nodeCount: -1, wordScratch: null };
}

test('M982 synthetic mock cache states, error codes and row reuse match baseline', async () => {
  const baseline = await loadBaselineModule();

  const scenarios = [
    {
      name: 'mixed error codes including unknown and zero nodeCount roundtrip',
      mockOptions: { nodeCount: 6, errors: [0, 1, 2, 99, 0, 1] },
      run({ session, state, cache, call }) {
        call('resolve-1', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);
        call('reuse-same', () => session.readOutputsWithReuse(cache), cache);
        call('default-internal-1', () => session.readOutputsWithReuse(), 'internal');
        call('default-internal-2', () => session.readOutputsWithReuse(), 'internal');
        cache.records[1] = null;
        cache.records[2] = {};
        cache.records[3] = new Uint32Array(STYLE_CORE_RECORD_WORDS - 1);
        call('poisoned-prev-rows', () => session.readOutputsWithReuse(cache), cache);
        call('after-poison', () => session.readOutputsWithReuse(cache), cache);

        state.errors = [1, 0, 2, 99, 2, 0];
        call('re-resolve-codes-changed', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);
        call('reuse-again', () => session.readOutputsWithReuse(cache), cache);

        state.rowSeed += 7;
        call('re-resolve-words-changed', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);

        state.nodeCount = 3;
        state.errors = [1, 0, 2];
        call('shrink-3', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);
        call('shrink-3-reuse', () => session.readOutputsWithReuse(cache), cache);

        state.nodeCount = 6;
        state.errors = [0, 1, 2, 99, 0, 1];
        call('regrow-6', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);

        state.nodeCount = 0;
        state.errors = [];
        call('zero-nodes', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);
        call('zero-nodes-reuse', () => session.readOutputsWithReuse(cache), cache);

        state.nodeCount = 2;
        state.errors = [2, 2];
        state.sideBytes = new Uint8Array(0);
        call('two-nodes-empty-side', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);

        cache.nodeCount = 999;
        call('stale-cache-node-count', () => session.readOutputsWithReuse(cache), cache);
        cache.records = 'not-array';
        call('non-array-cache-records', () => session.readOutputsWithReuse(cache), cache);
        cache.codes = null;
        call('null-cache-codes', () => session.readOutputsWithReuse(cache), cache);
        cache.codes = new Uint32Array(1);
        call('short-cache-codes', () => session.readOutputsWithReuse(cache), cache);
        call('null-cache-arg', () => session.readOutputsWithReuse(null), 'internal');
        call('null-cache-arg-2', () => session.readOutputsWithReuse(null), 'internal');
      },
    },
    {
      name: 'error record cache by code and index',
      mockOptions: { nodeCount: 5, errors: [1, 0, 1, 2, 0] },
      run({ session, cache, state, call }) {
        call('r0', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);
        state.errors = [0, 0, 1, 2, 1];
        call('r1', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);
        state.errors = [1, 1, 1, 2, 2];
        call('r2', () => { session.resolve(); return session.readOutputsWithReuse(cache); }, cache);
      },
    },
  ];

  for (const scenario of scenarios) {
    const runDirect = (createAdapter, getIdx) => {
      const mock = makeMock(scenario.mockOptions);
      const adapter = createAdapter(mock.exports, mock.memory);
      const session = adapter.createSession();
      const log = [];
      const cache = freshCache();
      const prevByCache = new Map();
      try {
        scenario.run({
          session,
          state: mock.state,
          cache,
          call(label, fn, cacheKey) {
            let out;
            try {
              out = fn();
            } catch (err) {
              log.push({ label, threw: errShape(err) });
              return;
            }
            const prev = prevByCache.get(cacheKey) || null;
            log.push({
              label,
              threw: null,
              snap: snapshotWithIndices(out, getIdx),
              reusedRowFlags: prev ? out.records.map((r) => prev.records.includes(r)) : out.records.map(() => false),
              reusedErrFlags: prev ? out.nodeErrors.map((r) => prev.nodeErrors.includes(r)) : out.nodeErrors.map(() => false),
            });
            prevByCache.set(cacheKey, {
              records: out.records.slice(),
              nodeErrors: out.nodeErrors.slice(),
            });
          },
        });
        return { ok: true, log };
      } catch (err) {
        return { ok: false, log, error: errShape(err) };
      } finally {
        try { session.dispose(); } catch { /* ignore */ }
        try { adapter.dispose(); } catch { /* ignore */ }
      }
    };
    const baseDirect = runDirect(
      (exports, memory) => baseline.createStyleCoreAdapter({ exports, memory }),
      baseline.getStyleCoreRowIndex,
    );
    const currDirect = runDirect(
      (exports, memory) => createCurrentAdapter({ exports, memory }),
      getCurrentRowIndex,
    );
    assert.deepEqual(currDirect, baseDirect, `scenario parity: ${scenario.name}`);
  }
});

test('M982 fail-closed ABI violations and wasm call sequences match baseline on readOutputsWithReuse', async () => {
  const baseline = await loadBaselineModule();

  const failureCases = [
    { nodeCountReturn: 1.5 },
    { nodeCountReturn: '4' },
    { stylesPtrReturn: 0 },
    { stylesPtrReturn: RECORDS_OFFSET + 2 },
    { stylesPtrReturn: 65536 - 4 },
    { errorsPtrReturn: 0 },
    { errorsPtrReturn: RECORDS_OFFSET + 1 },
    { errorsPtrReturn: 65536 - 4 },
    { sidePtrReturn: 0, sideLenReturn: 8 },
    { sidePtrReturn: 65530, sideLenReturn: 16 },
    { sideRowCountNonInt: 7 },
    { throwOn: 'air_style_node_count' },
    { throwOn: 'air_style_recomputed_count' },
    { throwSideRowKind: 0 },
    { throwSideRowKind: 5 },
  ];

  for (const overrides of failureCases) {
    const runOne = (createAdapter, getIdx) => {
      const mock = makeMock({ nodeCount: 3, errors: [1, 0, 2] });
      const inst = instrumentExports(mock.exports);
      const adapter = createAdapter(inst.proxy, mock.memory);
      const session = adapter.createSession();
      const cache = freshCache();
      const trace = [];
      try {
        session.registerRules(APR1_BYTES);
        session.setTree(TREE_BYTES);
        session.resolve();
        // Prime a valid cache first, then toggle overrides dynamically so a
        // mid-read failure after a successful read must leave prior cache intact.
        const first = session.readOutputsWithReuse(cache);
        trace.push({ prime: snapshotWithIndices(first, getIdx) });
        Object.assign(mock.state.overrides, overrides);
        for (let pass = 0; pass < 2; pass += 1) {
          inst.calls.length = 0;
          try {
            const out = session.readOutputsWithReuse(cache);
            trace.push({ threw: null, calls: inst.calls.slice(), snap: snapshotWithIndices(out, getIdx) });
          } catch (err) {
            trace.push({ threw: errShape(err), calls: inst.calls.slice(), snap: null });
          }
        }
        // Clear overrides and verify reuse still matches the pre-failure rows/errors.
        mock.state.overrides = {};
        const after = session.readOutputsWithReuse(cache);
        trace.push({
          recovered: snapshotWithIndices(after, getIdx),
          reusedRowFlags: after.records.map((r) => first.records.includes(r)),
          reusedErrFlags: after.nodeErrors.map((r) => first.nodeErrors.includes(r)),
        });
        return trace;
      } finally {
        session.dispose();
        adapter.dispose();
      }
    };
    const base = runOne((exports, memory) => baseline.createStyleCoreAdapter({ exports, memory }), baseline.getStyleCoreRowIndex);
    const curr = runOne((exports, memory) => createCurrentAdapter({ exports, memory }), getCurrentRowIndex);
    assert.deepEqual(curr, base, `failure parity for overrides ${JSON.stringify(overrides)}`);
  }
});

test('M982 memory growth during read calls keeps row outputs identical to baseline', async () => {
  const baseline = await loadBaselineModule();
  const runOne = (createAdapter, getIdx) => {
    const mock = makeMock({ nodeCount: 4, errors: [0, 1, 0, 2] });
    let grown = 0;
    const origStylesPtr = mock.exports.air_style_styles_ptr;
    const origSideLen = mock.exports.air_style_side_bytes_len;
    mock.exports.air_style_styles_ptr = function (...args) {
      const ptr = origStylesPtr.apply(this, args);
      if (grown === 0) {
        grown += 1;
        mock.memory.grow(1);
      }
      return ptr;
    };
    mock.exports.air_style_side_bytes_len = function (...args) {
      const len = origSideLen.apply(this, args);
      if (grown === 1) {
        grown += 1;
        mock.memory.grow(1);
      }
      return len;
    };
    const adapter = createAdapter(mock.exports, mock.memory);
    const session = adapter.createSession();
    const cache = freshCache();
    try {
      session.registerRules(APR1_BYTES).setTree(TREE_BYTES).resolve();
      const a = session.readOutputsWithReuse(cache);
      const b = session.readOutputsWithReuse(cache);
      return {
        a: snapshotWithIndices(a, getIdx),
        b: snapshotWithIndices(b, getIdx),
        sameRows: a.records.map((r, i) => r === b.records[i]),
      };
    } finally {
      session.dispose();
      adapter.dispose();
    }
  };
  const base = runOne((exports, memory) => baseline.createStyleCoreAdapter({ exports, memory }), baseline.getStyleCoreRowIndex);
  const curr = runOne((exports, memory) => createCurrentAdapter({ exports, memory }), getCurrentRowIndex);
  assert.deepEqual(curr, base);
});

test('M982 failed post-loop side read does not poison error-record reuse cache (review r1 regression)', async () => {
  const baseline = await loadBaselineModule();

  const runScenario = (createAdapter, sideFailureMode) => {
    const mock = makeMock({ nodeCount: 2, errors: [1, 0], sideBytes: new Uint8Array([1, 2, 3, 4, 5, 6]) });
    let throwSideRow = false;
    const origSideRowCount = mock.exports.air_style_side_row_count;
    mock.exports.air_style_side_row_count = function (...args) {
      if (throwSideRow) throw new Error('side row count boom');
      return origSideRowCount.apply(this, args);
    };
    const adapter = createAdapter(mock.exports, mock.memory);
    const session = adapter.createSession();
    const cache = freshCache();
    try {
      session.registerRules(APR1_BYTES).setTree(TREE_BYTES).resolve();
      // Also cover throwing via readOutputsWithReuse() with default internal cache.
      const out1 = session.readOutputsWithReuse(cache);
      const out1Default = session.readOutputsWithReuse();

      let threw = false;
      if (sideFailureMode === 'sideRowCountThrow') {
        throwSideRow = true;
      } else {
        mock.state.overrides.sideLenReturn = 60000;
        mock.state.overrides.sidePtrReturn = 60000;
      }
      mock.state.errors = [2, 0];
      session.resolve();
      try {
        session.readOutputsWithReuse(cache);
        session.readOutputsWithReuse();
      } catch {
        threw = true;
      }

      throwSideRow = false;
      mock.state.overrides = {};
      mock.state.errors = [1, 0];
      session.resolve();
      const out2 = session.readOutputsWithReuse(cache);
      const out2Default = session.readOutputsWithReuse();

      return {
        threw,
        err0SameAsOut1: out2.nodeErrors[0] === out1.nodeErrors[0],
        row0SameAsOut1: out2.records[0] === out1.records[0],
        err0SameAsOut1Default: out2Default.nodeErrors[0] === out1Default.nodeErrors[0],
        row0SameAsOut1Default: out2Default.records[0] === out1Default.records[0],
        errCode: out2.errors[0],
        errNodeIndex: out2.nodeErrors[0] && out2.nodeErrors[0].nodeIndex,
        nodeErrorsDeep: out2.nodeErrors.map((e) => ({ ...e })),
      };
    } finally {
      session.dispose();
      adapter.dispose();
    }
  };

  for (const mode of ['sideRowCountThrow', 'sideBytesBounds']) {
    const baseRes = runScenario((exports, memory) => baseline.createStyleCoreAdapter({ exports, memory }), mode);
    const currRes = runScenario((exports, memory) => createCurrentAdapter({ exports, memory }), mode);
    assert.equal(currRes.threw, true, `failure injected for ${mode}`);
    assert.equal(currRes.err0SameAsOut1, true, `err0SameAsOut1 === true for ${mode}`);
    assert.equal(currRes.row0SameAsOut1, true, `row0SameAsOut1 === true for ${mode}`);
    assert.equal(currRes.err0SameAsOut1Default, true, `default cache err0SameAsOut1 === true for ${mode}`);
    assert.equal(currRes.row0SameAsOut1Default, true, `default cache row0SameAsOut1 === true for ${mode}`);
    assert.equal(currRes.errCode, 1);
    assert.equal(currRes.errNodeIndex, 0);
    assert.deepEqual(currRes, baseRes, `full parity with baseline for ${mode}`);
  }
});
