/**
 * M998: differential parity for kernel-resolver row lookup helpers
 * (`rowForNodeOrPseudo`, `sideRowFor`, `lookupPseudoInfo`, `lookupElementInfo`).
 *
 * Baseline module source is pinned at fixed 40-hex commit BASELINE_SHA (never
 * a branch name or HEAD). Tests cover:
 *  - ESM export name set / count parity against the pinned baseline module;
 *  - inner helpers extracted verbatim from baseline vs current source and run
 *    against real WASM-resolved rows/side-tables plus controlled snapshot states
 *    (element/pseudo hits, error rows, unresolved pseudo rows, missing maps,
 *    null snapshots, fallback `state.sideTables`, all 12 SIDE_TABLE_KIND values,
 *    unknown/symbol kinds, sparse/falsy table entries, `rulePseudoElements`
 *    membership and exact `ensureSnapshotForNode` call/argument sequences);
 *  - pseudo string normalization cache correctness across canonical, colon,
 *    case, whitespace, functional, invalid and prototype-like strings and >256
 *    distinct strings (eviction + refill) with exact `row` reference identity;
 *  - end-to-end facade parity with instrumented WASM cores (identical WASM call
 *    names/arguments/results sequence, stats, row bytes, getters, context
 *    changes, dirty updates, and disposed behavior).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as publicCurrent from '../../src/air-style/kernel-resolver.mjs';
import { normalizePseudoElement } from '../../src/air-style/selector.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { doc, el, textNode } from './helpers.mjs';

const BASELINE_SHA = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const MODULE_REL = 'src/air-style/kernel-resolver.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const MODULE_FILE_URL = pathToFileURL(path.join(REPO_ROOT, MODULE_REL)).href;
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

let cachedCoreModule = null;
function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
  }
  return cachedCoreModule;
}

function instrumentedCore() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  const real = instance.exports;
  const calls = [];
  const wrapped = {};
  for (const key of Object.keys(real)) {
    if (typeof real[key] !== 'function') {
      wrapped[key] = real[key];
      continue;
    }
    wrapped[key] = (...args) => {
      const result = real[key](...args);
      calls.push([
        key,
        args.map((value) => (typeof value === 'bigint' ? value.toString() : value)),
        typeof result === 'bigint' ? result.toString() : result,
      ]);
      return result;
    };
  }
  return { core: { exports: wrapped, memory: real.memory }, calls };
}

function rewriteRelativeImports(source) {
  return source
    .replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, before, spec, after) => {
      return `${before}${new URL(spec, MODULE_FILE_URL).href}${after}`;
    })
    .replace(/(import\s*\(\s*['"])(\.[^'"]+)(['"]\s*\))/g, (_m, before, spec, after) => {
      return `${before}${new URL(spec, MODULE_FILE_URL).href}${after}`;
    });
}

async function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return import(`data:text/javascript;base64,${Buffer.from(rewriteRelativeImports(source), 'utf8').toString('base64')}`);
}

const baselineModulePromise = loadBaselineModule();
const currentModulePromise = Promise.resolve(publicCurrent);

function extractFunctionSource(source, name) {
  const marker = `  function ${name}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `found ${name} in source`);
  const endMarker = '\n  }\n';
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `found end of ${name}`);
  return source.slice(start, end + endMarker.length - 1);
}

function extractRowLookupApi(source, env) {
  const cacheStart = source.indexOf('const PSEUDO_NORMALIZE_CACHE_LIMIT');
  let cachePrelude = '';
  if (cacheStart !== -1) {
    const fnStart = source.indexOf('function normalizePseudoCached', cacheStart);
    const cacheEnd = source.indexOf('\n}\n', fnStart) + 3;
    assert.ok(fnStart !== -1 && cacheEnd > 0, 'normalizePseudoCached block extracted');
    cachePrelude = source.slice(cacheStart, cacheEnd);
  }
  const code = [
    cachePrelude,
    extractFunctionSource(source, 'lookupElementInfo'),
    extractFunctionSource(source, 'lookupPseudoInfo'),
    extractFunctionSource(source, 'rowForNodeOrPseudo'),
    extractFunctionSource(source, 'sideRowFor'),
    'return { lookupElementInfo, lookupPseudoInfo, rowForNodeOrPseudo, sideRowFor };',
  ].join('\n');
  const factory = vm.runInNewContext(`(function(env) { with (env) { return (function() { ${code} })(); } })`, { Object, Array, Map });
  return factory(env);
}

function isObjectLikeLocal(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isElementNodeLikeLocal(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 1) return true;
  return typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}

const RULES = [
  { selector: 'div', declarations: { color: '#223344', 'text-overflow': 'ellipsis', 'vertical-align': 'middle' } },
  { selector: '.flexy', declarations: { 'flex-basis': '2ch', display: 'flex' } },
  { selector: '.flexpct', declarations: { 'flex-basis': '25%' } },
  { selector: 'table', declarations: { 'table-layout': 'fixed', 'border-collapse': 'collapse', 'caption-side': 'bottom', 'empty-cells': 'hide' } },
  { selector: '.gridy', declarations: { display: 'grid', 'grid-template-columns': '100px 1fr' } },
  { selector: '.before-host::before', declarations: { content: '"a"', color: '#ff0000' } },
  { selector: '.after-host::after', declarations: { content: '"b"', color: '#00ff00' } },
  { selector: '.both-host::before', declarations: { content: '"c"', flex: '1 1 12px' } },
  { selector: '.both-host::after', declarations: { content: '"d"', 'text-decoration': 'underline' } },
  { selector: '.err-el', declarations: { width: 'env(no-such-var)' } },
  { selector: '.err-pseudo::before', declarations: { 'padding-left': 'env(no-such-var)' } },
];

const VP = Object.freeze({ width: 1024, height: 768 });

function buildFixture() {
  const flexy = el('div', { className: 'flexy' });
  const flexpct = el('div', { className: 'flexpct' });
  const table = el('table', { className: 'tbl' });
  const gridy = el('div', { className: 'gridy' });
  const beforeHost = el('div', { className: 'before-host' });
  const afterHost = el('div', { className: 'after-host' });
  const bothHost = el('div', { className: 'both-host' });
  const errEl = el('div', { className: 'err-el' });
  const errPseudo = el('div', { className: 'err-pseudo' });
  const plain = el('span', { className: 'plain' });
  const root = doc([flexy, flexpct, table, gridy, beforeHost, afterHost, bothHost, errEl, errPseudo, plain]);
  const elements = [flexy, flexpct, table, gridy, beforeHost, afterHost, bothHost, errEl, errPseudo, plain];
  return { root, elements, flexy, flexpct, table, gridy, beforeHost, afterHost, bothHost, errEl, errPseudo, plain };
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function outcomeOf(fn) {
  try {
    return { threw: false, value: fn() };
  } catch (error) {
    return { threw: true, name: error && error.name, code: error && error.code, message: error && error.message };
  }
}

function assertValueOrRefEqual(actual, expected, actualReg, expectedReg, label) {
  if (expected === null || expected === undefined) {
    assert.equal(actual, expected, `${label}: expected ${String(expected)}, got ${actual}`);
    return;
  }
  if (expectedReg.has(expected)) {
    const expectedId = expectedReg.get(expected);
    assert.equal(actualReg.has(actual), true, `${label}: expected registered row ref #${expectedId}`);
    assert.equal(actualReg.get(actual), expectedId, `${label}: row reference identity matches expected entry`);
    return;
  }
  assert.deepEqual(actual, expected, label);
}

function rowBytes(row) {
  return row instanceof Uint32Array ? Array.from(row) : row;
}

function buildResolvedWorld(sourceText, rulePseudoElements, includeSnapshot = true) {
  const fx = buildFixture();
  const elementInfo = new Map();
  const pseudoByNode = new Map();
  const registry = new Map();
  let nextRowId = 1;

  function registerRow(row) {
    if (row !== null && row !== undefined && (typeof row === 'object' || typeof row === 'function')) {
      if (!registry.has(row)) registry.set(row, nextRowId++);
    }
    return row;
  }

  const live = createKernelTestHarness(RULES, {
    pseudoElements: ['::before', '::after', '::first-line', '::part(foo)'],
  });
  const fxLive = buildFixture();
  live.resolveTree(fxLive.root, {
    viewport: VP,
    allowNodeErrors: true,
  });
  try {
    for (let i = 0; i < fx.elements.length; i += 1) {
      const logicalNodeId = i + 1;
      const nodeProxy = { nodeType: 1, tagName: 'DIV', __nodeId: logicalNodeId };
      const liveNode = fxLive.elements[i];
      const row = live.getStyleRecordV2(liveNode) || new Uint32Array(128);
      registerRow(row);
      const errRec = live.getStyleRecordV2Error(liveNode);
      elementInfo.set(nodeProxy, { index: i, row, error: errRec ? errRec.code : 0, resolved: true });
      const byPseudo = new Map();
      for (const p of ['::before', '::after', '::first-line', '::part(foo)']) {
        const prow = live.getStyleRecordV2(liveNode, p);
        const perr = live.getStyleRecordV2Error(liveNode, p);
        if (prow) registerRow(prow);
        byPseudo.set(p, {
          index: i * 10,
          row: prow,
          error: perr ? perr.code : 0,
          resolved: prow !== null,
        });
      }
      pseudoByNode.set(nodeProxy, byPseudo);
    }
  } finally {
    live.dispose();
  }

  const sideTables = {
    gradients: [{ id: 'g0' }, { id: 'g1' }],
    shadows: [{ id: 's0' }],
    transforms: [{ id: 't0' }, { id: 't1' }, { id: 't2' }],
    clipShapes: [{ id: 'c0' }],
    filters: [{ id: 'f0' }],
    backdropFilters: [{ id: 'bf0' }],
    backgroundLayers: [{ id: 'bg0' }],
    gridTracks: [{ id: 'gt0' }, { id: 'gt1' }],
    animations: [{ id: 'a0' }],
    textExtras: [{ id: 'te0' }, { id: 'te1' }, { id: 'te2' }],
    tableStyles: [{ id: 'ts0' }],
    images: [{ id: 'im0' }, { id: 'im1' }],
  };
  const sideRegistry = new Map();
  let sideId = 1;
  for (const list of Object.values(sideTables)) {
    for (const item of list) sideRegistry.set(item, sideId++);
  }

  const snapshot = includeSnapshot ? {
    root: fx.root,
    elementInfo,
    pseudoByNode,
    sideTables,
  } : null;
  const state = { snapshot, sideTables };

  const env = {
    SIDE_TABLE_REF_WORD,
    normalizePseudoElement,
    isObjectLike: isObjectLikeLocal,
    isElementNodeLike: isElementNodeLikeLocal,
    rulePseudoElements: rulePseudoElements.slice(),
    state,
    ensureCalls: [],
    ensureSnapshotForNode(node, options) {
      env.ensureCalls.push([node, options]);
      if (options && typeof options === 'object') {
        if ('__setSnapshot' in options) state.snapshot = options.__setSnapshot;
        if ('__setStateSideTables' in options) state.sideTables = options.__setStateSideTables;
      }
      return state.snapshot;
    },
  };
  const api = extractRowLookupApi(sourceText, env);
  return { api, env, fx, elementInfo, pseudoByNode, registry, sideRegistry, nodeForId: (id) => ({ __nodeId: id }) };
}

test('M998 module export names/count match fixed-sha baseline', async () => {
  const base = await baselineModulePromise;
  const curr = await currentModulePromise;
  assert.deepEqual(Object.keys(curr).sort(), Object.keys(base).sort());
  assert.equal(Object.keys(curr).length, Object.keys(base).length);
  assert.equal(typeof curr.default, 'function');
  assert.equal(typeof curr.createStyleKernelResolver, 'function');
  assert.deepEqual(curr.STYLE_KERNEL_RESOLVER_BINDING_KEYS, base.STYLE_KERNEL_RESOLVER_BINDING_KEYS);
  assert.equal(curr.STYLE_KERNEL_RESOLVER_SCHEMA_REV, base.STYLE_KERNEL_RESOLVER_SCHEMA_REV);
});

test('M998 rowForNodeOrPseudo and lookup*Info match baseline across snapshot/info/pseudo cases', async () => {
  const baseMod = await baselineModulePromise;
  const baseSource = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const currSource = readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');
  void baseMod;

  const strings = [
    '::before', ':before', 'BEFORE', ' ::BEFORE ', '::before()', ' ::after ', 'after', '::AFTER',
    'first-line', ':first-line', '::first-letter', 'part(foo)', ':part( foo )', 'PART(BAR)', '::slotted(span)',
    '', '   ', ':', '::', 'hover', ':hover', '::unknown-pseudo', '__proto__', 'constructor', 'toString',
    '::part()', '::part(   )', '::PART( Foo )', '\t::Before\n', 'before ', ' ::before',
  ];
  const nonStrings = [
    undefined, null, true, false, 0, -1, 42, NaN, Symbol('s'),
    {}, { viewport: VP }, { viewport: { width: 640, height: 480 } }, [], ['::before'],
    { __setSnapshot: null },
  ];
  const secondArgs = [...strings, ...nonStrings];

  for (const rulePseudoElements of [
    ['::before', '::after', '::first-line'],
    ['::before'],
    [],
    ['::before', '::after', '::part(foo)'],
  ]) {
    for (const includeSnapshot of [true, false]) {
      const baseW = buildResolvedWorld(baseSource, rulePseudoElements, includeSnapshot);
      const currW = buildResolvedWorld(currSource, rulePseudoElements, includeSnapshot);
      // Give baseline and current separate object graphs with identical logical shape.
      const makeCalls = () => {
        const calls = [];
        for (const includeNonNodes of [false, true]) {
          const nodes = [];
          for (let i = 1; i <= 10; i += 1) nodes.push({ nodeType: 1, tagName: 'DIV', __nodeId: i });
          if (includeNonNodes) {
            nodes.push(null, undefined, 0, 1, 'div', {}, { tagName: '' }, { tagName: '#text' }, textNode('x'), doc([]));
          }
          for (const node of nodes) {
            for (const arg of secondArgs) calls.push([node, arg]);
          }
        }
        return calls;
      };
      const specCalls = makeCalls();
      // Convert plain node literals into the world's registered map keys.
      const mapNode = (w, n) => {
        if (n && typeof n === 'object' && typeof n.__nodeId === 'number' && !w.elementInfo.has(n)) {
          for (const key of w.elementInfo.keys()) {
            if (key.__nodeId === n.__nodeId) return key;
          }
        }
        return n;
      };

      // Also exercise ensureSnapshotForNode snapshot switching from non-null -> null -> non-null.
      const dynamicSnapshotsB = [];
      const dynamicSnapshotsC = [];
      if (includeSnapshot) {
        const extraInfoB = new Map(baseW.elementInfo);
        const extraInfoC = new Map(currW.elementInfo);
        const n1B = [...extraInfoB.keys()][0];
        const n1C = [...extraInfoC.keys()][0];
        const unresolvedRowB = new Uint32Array(128);
        const unresolvedRowC = new Uint32Array(128);
        unresolvedRowB[0] = unresolvedRowC[0] = 77;
        baseW.registry.set(unresolvedRowB, 9001);
        currW.registry.set(unresolvedRowC, 9001);
        extraInfoB.set(n1B, { index: 0, row: unresolvedRowB, error: 0, resolved: false });
        extraInfoC.set(n1C, { index: 0, row: unresolvedRowC, error: 0, resolved: false });
        extraInfoB.set('err-node-b', { index: 1, row: unresolvedRowB, error: 3, resolved: true });
        extraInfoC.set('err-node-c', { index: 1, row: unresolvedRowC, error: 3, resolved: true });
        dynamicSnapshotsB.push({ ...baseW.env.state.snapshot, elementInfo: extraInfoB });
        dynamicSnapshotsC.push({ ...currW.env.state.snapshot, elementInfo: extraInfoC });
      }

      assert.equal(specCalls.length > 0, true);
      for (let i = 0; i < specCalls.length; i += 1) {
        const [rawNode, arg] = specCalls[i];
        const bNode = mapNode(baseW, rawNode);
        const cNode = mapNode(currW, rawNode);
        let argB = arg;
        let argC = arg;
        if (arg && typeof arg === 'object' && '__setSnapshot' in arg) {
          argB = { __setSnapshot: null };
          argC = { __setSnapshot: null };
          if (i % 2 === 0) {
            argB = { __setSnapshot: baseW.env.state.snapshot || dynamicSnapshotsB[0] || null };
            argC = { __setSnapshot: currW.env.state.snapshot || dynamicSnapshotsC[0] || null };
          }
        }
        const rB = baseW.api.rowForNodeOrPseudo(bNode, argB);
        const rC = currW.api.rowForNodeOrPseudo(cNode, argC);
        assertValueOrRefEqual(rC, rB, currW.registry, baseW.registry, `rowForNodeOrPseudo #${i} arg=${String(arg)} (rulePseudos=${rulePseudoElements.join(',')})`);
        // Cross-check row contents whenever non-null.
        if (rB !== null && rC !== null) {
          assert.deepEqual(Array.from(rC), Array.from(rB));
        }
      }

      assert.equal(currW.env.ensureCalls.length, baseW.env.ensureCalls.length, 'ensureSnapshotForNode call count matches');
      for (let k = 0; k < baseW.env.ensureCalls.length; k += 1) {
        const [bn, bopt] = baseW.env.ensureCalls[k];
        const [cn, copt] = currW.env.ensureCalls[k];
        assert.equal(bn === null || bn === undefined ? bn : typeof bn, cn === null || cn === undefined ? cn : typeof cn, `ensure arg0 type #${k}`);
        if (bopt && typeof bopt === 'object' && '__setSnapshot' in bopt) {
          assert.ok(copt && typeof copt === 'object' && '__setSnapshot' in copt, 'ensure snapshot-switch arg forwarded');
        } else {
          assert.deepEqual(copt, bopt, `ensure arg1 deepEqual #${k}`);
        }
      }

      // Direct lookupPseudoInfo / lookupElementInfo parity including null snapshot and undefined map values.
      const nodeKeysB = [...baseW.elementInfo.keys()];
      const nodeKeysC = [...currW.elementInfo.keys()];
      if (nodeKeysB.length > 0) {
        const nullRowInfo = { index: 5, row: null, error: 0, resolved: true };
        const undefRowInfo = { index: 6, row: undefined, error: 0, resolved: true };
        const bpB = baseW.pseudoByNode.get(nodeKeysB[0]);
        const bpC = currW.pseudoByNode.get(nodeKeysC[0]);
        bpB.set('__undef__', undefined);
        bpC.set('__undef__', undefined);
        bpB.set('__nullrow__', nullRowInfo);
        bpC.set('__nullrow__', nullRowInfo);
        bpB.set('__undefrow__', undefRowInfo);
        bpC.set('__undefrow__', undefRowInfo);

        for (const snapMode of ['real', 'null']) {
          const savedB = baseW.env.state.snapshot;
          const savedC = currW.env.state.snapshot;
          if (snapMode === 'null') {
            baseW.env.state.snapshot = null;
            currW.env.state.snapshot = null;
          } else if (savedB === null || savedC === null) {
            baseW.env.state.snapshot = { elementInfo: baseW.elementInfo, pseudoByNode: baseW.pseudoByNode, sideTables: baseW.env.state.sideTables };
            currW.env.state.snapshot = { elementInfo: currW.elementInfo, pseudoByNode: currW.pseudoByNode, sideTables: currW.env.state.sideTables };
          }
          for (let k = 0; k < nodeKeysB.length; k += 1) {
            const eB = baseW.api.lookupElementInfo(nodeKeysB[k]);
            const eC = currW.api.lookupElementInfo(nodeKeysC[k]);
            if (eB === null) assert.equal(eC, null);
            else {
              assert.notEqual(eC, null);
              assert.deepEqual(eC.row, eB.row);
              assert.equal(eC.error, eB.error);
              assert.equal(eC.resolved, eB.resolved);
            }
            for (const p of ['::before', '::after', 'missing', '__undef__', '__nullrow__', '__undefrow__']) {
              const pB = baseW.api.lookupPseudoInfo(nodeKeysB[k], p);
              const pC = currW.api.lookupPseudoInfo(nodeKeysC[k], p);
              if (pB === null) assert.equal(pC, null, `lookupPseudoInfo(${p}) null`);
              else {
                assert.notEqual(pC, null);
                assert.equal(pC.row === undefined ? 'undef' : pC.row === null ? 'null' : 'obj', pB.row === undefined ? 'undef' : pB.row === null ? 'null' : 'obj');
                assert.deepEqual(pC.row && Array.from(pC.row), pB.row && Array.from(pB.row));
              }
            }
          }
          baseW.env.state.snapshot = savedB;
          currW.env.state.snapshot = savedC;
        }
      }
    }
  }
});

test('M998 rowForNodeOrPseudo normalization cache matches baseline over >256 distinct strings and refills', async () => {
  const baseSource = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const currSource = readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');
  const rulePseudoElements = ['::before', '::after', '::part(0)', '::part(1)', '::first-line'];
  const baseW = buildResolvedWorld(baseSource, rulePseudoElements, true);
  const currW = buildResolvedWorld(currSource, rulePseudoElements, true);
  const keysB = [...baseW.elementInfo.keys()];
  const keysC = [...currW.elementInfo.keys()];

  const pool = [
    '::before', ':before', 'BEFORE', ' ::BEFORE ', '::after', ':after', 'first-line', '::FIRST-LINE',
    '::part(0)', '::part( 0 )', '::part(1)', ':part(2)', '::part()', 'hover', '::', '', '  ', '__proto__', 'constructor',
  ];
  for (let i = 0; i < 320; i += 1) {
    pool.push(`::part(k${i})`, `PART(k${i})`, `::unknown${i}`, `:${'x'.repeat(i % 5)}p${i}`);
  }
  const rng = makeRng(0x998cafe);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }

  let nonNullRows = 0;
  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < pool.length; i += 1) {
      const s = pool[(i + round * 37) % pool.length];
      const nodeIndex = (i + round) % keysB.length;
      const rB = baseW.api.rowForNodeOrPseudo(keysB[nodeIndex], s);
      const rC = currW.api.rowForNodeOrPseudo(keysC[nodeIndex], s);
      assertValueOrRefEqual(rC, rB, currW.registry, baseW.registry, `round=${round} i=${i} s=${JSON.stringify(s)}`);
      if (rB !== null) {
        nonNullRows += 1;
        assert.deepEqual(Array.from(rC), Array.from(rB));
      }
    }
  }
  assert.ok(nonNullRows > 0, 'cache stress hit real pseudo rows');
  assert.deepEqual(currW.env.ensureCalls, baseW.env.ensureCalls);
});

test('M998 sideRowFor matches baseline for all 12 side kinds, unknown kinds, refs and table states', async () => {
  const baseSource = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const currSource = readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');
  const baseW = buildResolvedWorld(baseSource, ['::before'], true);
  const currW = buildResolvedWorld(currSource, ['::before'], true);

  const kinds = [
    ...SIDE_TABLE_KIND,
    'unknownKind', '__proto__', 'constructor', 'toString', 'valueOf', '', 'textextras', 'TEXTEXTRAS',
    0, 1, 108, null, undefined, true, false, Symbol('kind'),
  ];
  const falsyRows = [null, undefined, 0, false, ''];

  const rowsB = [];
  const rowsC = [];
  const refs = [0, 1, 2, 3, 4, 0.5, -1, NaN, Infinity, -Infinity, 0xffffffff, 0x100000001, '2', '0', '', null, undefined, true];
  for (let trial = 0; trial < 240; trial += 1) {
    if (trial % 17 === 0) {
      rowsB.push(null);
      rowsC.push(null);
      continue;
    }
    const rB = new Array(140).fill(0);
    const rC = new Array(140).fill(0);
    for (let w = 100; w <= 125; w += 1) {
      const v = refs[(trial * 7 + w) % refs.length];
      rB[w] = v;
      rC[w] = v;
    }
    rowsB.push(rB);
    rowsC.push(rC);
  }

  for (let pass = 0; pass < 6; pass += 1) {
    // Configure tables identically for both worlds while tracking object refs separately.
    const tableItemsB = [];
    const tableItemsC = [];
    for (let i = 0; i < 8; i += 1) {
      const oB = { pass, i };
      const oC = { pass, i };
      tableItemsB.push(oB);
      tableItemsC.push(oC);
    }
    const makeTableSet = (items, mode) => {
      const out = {};
      for (const kind of SIDE_TABLE_KIND) {
        if (mode === 'all-arrays') {
          out[kind] = [items[0], items[1], null, items[4], undefined, items[3]];
          delete out[kind][3];
        } else if (mode === 'mixed') {
          const selector = kind.length % 4;
          if (selector === 0) out[kind] = [items[0], 0, 'str-item', false];
          else if (selector === 1) out[kind] = { 0: items[0], length: 4 }; // non-array
          else if (selector === 2) out[kind] = null;
          // selector === 3 leaves property absent (undefined)
        } else if (mode === 'short') {
          out[kind] = [items[0]];
        }
      }
      return out;
    };
    const modes = ['all-arrays', 'mixed', 'short'];
    const mode = modes[pass % modes.length];
    const sbB = makeTableSet(tableItemsB, mode);
    const sbC = makeTableSet(tableItemsC, mode);
    const fbB = pass % 2 === 0 ? null : makeTableSet(tableItemsB, modes[(pass + 1) % 3]);
    const fbC = pass % 2 === 0 ? null : makeTableSet(tableItemsC, modes[(pass + 1) % 3]);

    const useSnapshotB = pass < 4;
    baseW.env.state.snapshot = useSnapshotB ? { sideTables: sbB } : null;
    currW.env.state.snapshot = useSnapshotB ? { sideTables: sbC } : null;
    baseW.env.state.sideTables = fbB;
    currW.env.state.sideTables = fbC;

    // Map identity registry for side row objects in current world -> baseline object.
    const cToB = new Map();
    for (let i = 0; i < tableItemsB.length; i += 1) cToB.set(tableItemsC[i], tableItemsB[i]);

    const allRows = [...rowsB.filter((r) => r !== null), new Uint32Array(128)];
    const allRowsC = [...rowsC.filter((r) => r !== null), new Uint32Array(128)];
    for (const f of falsyRows) {
      assert.equal(baseW.api.sideRowFor(f, 'textExtras'), currW.api.sideRowFor(f, 'textExtras'));
    }

    for (const kind of kinds) {
      for (let r = 0; r < allRows.length; r += 1) {
        const rB = baseW.api.sideRowFor(allRows[r], kind);
        const rC = currW.api.sideRowFor(allRowsC[r], kind);
        if (rB === null) {
          assert.equal(rC, null, `sideRowFor null pass=${pass} kind=${String(kind)} r=${r}`);
        } else {
          const mapped = cToB.has(rC) ? cToB.get(rC) : rC;
          assert.equal(mapped, rB, `sideRowFor reference identity pass=${pass} kind=${String(kind)} r=${r}`);
        }
      }
    }

    // Also exercise case where `state.snapshot` exists but `snapshot.sideTables` is undefined.
    baseW.env.state.snapshot = { sideTables: undefined };
    currW.env.state.snapshot = { sideTables: undefined };
    for (const kind of ['textExtras', 'tableStyles', 'gridTracks', 'shadows', 'unknown']) {
      const refWord = SIDE_TABLE_REF_WORD[kind];
      const rowB = { [refWord]: 1 };
      const rowC = { [refWord]: 1 };
      assert.equal(baseW.api.sideRowFor(rowB, kind), currW.api.sideRowFor(rowC, kind));
    }
  }
});

test('M998 end-to-end facade getters and WASM call sequences match baseline across contexts and mutations', async () => {
  const base = await baselineModulePromise;
  const curr = await currentModulePromise;

  assert.equal(typeof base.createKernelTestHarness, 'undefined', 'sanity: kernel-resolver has no test harness export');

  // Encode APR1 once with the harness helper and construct facades directly from base/curr modules.
  const seedHarness = createKernelTestHarness(RULES, {});
  const apr1Bytes = seedHarness.rulesBytes.slice();
  seedHarness.dispose();

  function buildDirect(mod, core, extra = {}) {
    return mod.createStyleKernelResolver({ precompiledRules: apr1Bytes, core, ...extra });
  }

  const baseCore = instrumentedCore();
  const currCore = instrumentedCore();
  const fB = buildDirect(base, baseCore.core, { pseudoElements: ['::before', '::after', '::first-line'] });
  const fC = buildDirect(curr, currCore.core, { pseudoElements: ['::before', '::after', '::first-line'] });

  const fxB = buildFixture();
  const nextId = fxB.root.nodeId + 20;
  const fxC = buildFixture();
  void nextId;
  const allNodesB = [fxB.root, ...fxB.elements];
  const allNodesC = [fxC.root, ...fxC.elements];
  for (let i = 0; i < allNodesB.length; i += 1) {
    allNodesB[i].nodeId = 1000 + i;
    allNodesC[i].nodeId = 1000 + i;
  }

  const getters = [
    'getFlexBasis', 'getTableStyle', 'getTextOverflow', 'getVerticalAlign',
    'getGridStyle', 'getComputedBox', 'getBackgroundLayers', 'getStyleRecordV2',
    'getStyleRecordV2Error', 'getStyleRecordV2SideTables',
  ];
  const pseudoArgs = [
    undefined, null, '::before', ':before', '::BEFORE', ' ::after ', 'after', '::first-line',
    '::unknown', 'hover', '', '::part(x)', '__proto__',
    { viewport: VP }, { viewport: { width: 640, height: 480 } },
  ];

  function runBoth(label, fnB, fnC) {
    const bBefore = baseCore.calls.length;
    const cBefore = currCore.calls.length;
    const rB = outcomeOf(fnB);
    const rC = outcomeOf(fnC);
    assert.equal(rC.threw, rB.threw, `${label}: threw mismatch (${rC.message} vs ${rB.message})`);
    if (rB.threw) {
      assert.equal(rC.code, rB.code, `${label}: error code mismatch`);
    } else {
      assert.deepEqual(rC.value, rB.value, `${label}: return value mismatch`);
    }
    assert.deepEqual(currCore.calls.slice(cBefore), baseCore.calls.slice(bBefore), `${label}: WASM call sequence mismatch`);
    assert.deepEqual(fC.stats, fB.stats, `${label}: facade stats mismatch`);
  }

  try {
    runBoth('initial resolveTree', () => {
      const r = fB.resolveTree(fxB.root, { viewport: VP, allowNodeErrors: true });
      return { recomputedCount: r.recomputedCount, size: r.stylesV2.size, nodeErrors: r.nodeErrors.length };
    }, () => {
      const r = fC.resolveTree(fxC.root, { viewport: VP, allowNodeErrors: true });
      return { recomputedCount: r.recomputedCount, size: r.stylesV2.size, nodeErrors: r.nodeErrors.length };
    });

    const methods = ['getFlexBasis', 'getTableStyle', 'getTextOverflow', 'getVerticalAlign', 'getGridStyle', 'getComputedBox', 'getBackgroundLayers', 'getStyleRecordV2', 'getStyleRecordV2Error'];
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < fxB.elements.length; i += 1) {
        const nB = fxB.elements[i];
        const nC = fxC.elements[i];
        for (const arg of pseudoArgs) {
          for (const m of methods) {
            if (m === 'getStyleRecordV2Error') {
              runBoth(`${m}(#${i}, ${String(arg)})`, () => {
                const r = fB.getStyleRecordV2Error(nB, arg);
                return r ? { ...r, nodeIsExpected: r.node === nB, node: undefined } : null;
              }, () => {
                const r = fC.getStyleRecordV2Error(nC, arg);
                return r ? { ...r, nodeIsExpected: r.node === nC, node: undefined } : null;
              });
            } else {
              runBoth(`${m}(#${i}, ${String(arg)})`, () => fB[m](nB, arg), () => fC[m](nC, arg));
            }
          }
        }
        runBoth(`resolvePseudo(#${i})`, () => {
          try { return { ok: true, row: rowBytes(fB.resolvePseudo(nB, '::before', { viewport: VP, allowNodeErrors: true })) }; }
          catch (e) { return { ok: false, code: e.code }; }
        }, () => {
          try { return { ok: true, row: rowBytes(fC.resolvePseudo(nC, '::before', { viewport: VP, allowNodeErrors: true })) }; }
          catch (e) { return { ok: false, code: e.code }; }
        });
        runBoth(`getContentInfo(#${i})`, () => {
          const a = fB.getContentInfo(nB, '::before');
          return a === undefined || a === null ? a : { keys: Object.keys(a) };
        }, () => {
          const a = fC.getContentInfo(nC, '::before');
          return a === undefined || a === null ? a : { keys: Object.keys(a) };
        });
      }

      runBoth(`context switch #${round}`, () => {
        const r = fB.resolveTree(fxB.root, { viewport: { width: 640, height: 480 }, allowNodeErrors: true });
        return { recomputedCount: r.recomputedCount, size: r.stylesV2.size, nodeErrors: r.nodeErrors.length };
      }, () => {
        const r = fC.resolveTree(fxC.root, { viewport: { width: 640, height: 480 }, allowNodeErrors: true });
        return { recomputedCount: r.recomputedCount, size: r.stylesV2.size, nodeErrors: r.nodeErrors.length };
      });
      for (const m of ['getFlexBasis', 'getTableStyle', 'getTextOverflow', 'getVerticalAlign']) {
        runBoth(`${m} after switch`, () => fxB.elements.map((n) => fB[m](n, { viewport: { width: 640, height: 480 } })), () => fxC.elements.map((n) => fC[m](n, { viewport: { width: 640, height: 480 } })));
      }

      // Mutate styles/classes and resolveDirty to exercise dirty snapshot path.
      fxB.flexy.style.flexBasis = `${10 + round * 5}px`;
      fxC.flexy.style.flexBasis = `${10 + round * 5}px`;
      fxB.beforeHost.__pseudoElements = round % 2 === 0 ? [] : ['::before'];
      fxC.beforeHost.__pseudoElements = round % 2 === 0 ? [] : ['::before'];
      runBoth(`resolveDirty #${round}`, () => {
        const out = fB.resolveDirty([fxB.flexy, fxB.beforeHost], { root: fxB.root, viewport: VP, allowNodeErrors: true });
        return { recomputedCount: out.recomputedCount, sizes: out.stylesV2.size, nodeErrors: out.nodeErrors.map(({ node, ...rest }) => rest) };
      }, () => {
        const out = fC.resolveDirty([fxC.flexy, fxC.beforeHost], { root: fxC.root, viewport: VP, allowNodeErrors: true });
        return { recomputedCount: out.recomputedCount, sizes: out.stylesV2.size, nodeErrors: out.nodeErrors.map(({ node, ...rest }) => rest) };
      });

      for (const m of getters.filter((name) => name !== 'getStyleRecordV2SideTables')) {
        for (const arg of ['::before', '::after', undefined]) {
          runBoth(`${m} post-dirty ${arg}`, () => fxB.elements.map((n) => {
            const r = fB[m](n, arg);
            return r instanceof Uint32Array ? Array.from(r) : r;
          }), () => fxC.elements.map((n) => {
            const r = fC[m](n, arg);
            return r instanceof Uint32Array ? Array.from(r) : r;
          }));
        }
      }
    }

    // Non-element nodes and cross-root node getter calls.
    const otherRoot = doc([el('div', { className: 'flexy' })]);
    const otherRootC = otherRoot;
    void otherRootC;
    for (const bad of [null, undefined, 0, 'x', {}, textNode('t'), otherRoot]) {
      runBoth(`getFlexBasis bad node`, () => fB.getFlexBasis(bad, '::before'), () => fC.getFlexBasis(bad, '::before'));
      runBoth(`getTextOverflow bad node`, () => fB.getTextOverflow(bad, ':before'), () => fC.getTextOverflow(bad, ':before'));
    }

    runBoth('dispose both', () => { fB.dispose(); return fB.disposed; }, () => { fC.dispose(); return fC.disposed; });
    runBoth('post-dispose getter', () => fB.getFlexBasis(fxB.flexy), () => fC.getFlexBasis(fxC.flexy));
  } finally {
    if (!fB.disposed) fB.dispose();
    if (!fC.disposed) fC.dispose();
  }
});

test('M998 extracted rowForNodeOrPseudo returns exact snapshot row references (=== identity, not copies)', async () => {
  const baseSource = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const currSource = readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');
  const baseW = buildResolvedWorld(baseSource, ['::before', '::after'], true);
  const currW = buildResolvedWorld(currSource, ['::before', '::after'], true);

  const nodeKeysB = [...baseW.elementInfo.keys()];
  const nodeKeysC = [...currW.elementInfo.keys()];
  for (let i = 0; i < nodeKeysB.length; i += 1) {
    const elInfoB = baseW.elementInfo.get(nodeKeysB[i]);
    const elInfoC = currW.elementInfo.get(nodeKeysC[i]);
    if (elInfoB.error === 0) {
      const rowC = currW.api.rowForNodeOrPseudo(nodeKeysC[i], undefined);
      const rowB = baseW.api.rowForNodeOrPseudo(nodeKeysB[i], undefined);
      assert.equal(rowC, elInfoC.row, 'element row returned by exact === reference');
      assert.deepEqual(Array.from(rowC), Array.from(rowB));
    } else {
      assert.equal(currW.api.rowForNodeOrPseudo(nodeKeysC[i], undefined), null);
      assert.equal(baseW.api.rowForNodeOrPseudo(nodeKeysB[i], undefined), null);
    }

    for (const p of ['::before', '::after', ':before', '::BEFORE']) {
      const bpB = baseW.pseudoByNode.get(nodeKeysB[i]);
      const bpC = currW.pseudoByNode.get(nodeKeysC[i]);
      const normalized = normalizePseudoElement(p);
      const infoB = bpB.get(normalized);
      const infoC = bpC.get(normalized);
      const rB = baseW.api.rowForNodeOrPseudo(nodeKeysB[i], p);
      const rC = currW.api.rowForNodeOrPseudo(nodeKeysC[i], p);
      if (infoB && infoB.error === 0 && infoB.resolved) {
        assert.equal(rC, infoC.row, `pseudo ${p} row returned by exact === reference`);
        assert.equal(rB, infoB.row);
      } else {
        assert.equal(rC, null);
        assert.equal(rB, null);
      }
    }
  }

  // Confirm side-table-backed getters on real WASM facade also match baseline 100%.
  const base = await baselineModulePromise;
  const curr = await currentModulePromise;
  const seed = createKernelTestHarness(RULES, {});
  const apr1 = seed.rulesBytes.slice();
  seed.dispose();
  const fB = base.createStyleKernelResolver({ precompiledRules: apr1, core: loadCoreForTest() });
  const fC = curr.createStyleKernelResolver({ precompiledRules: apr1, core: loadCoreForTest() });
  const fxB = buildFixture();
  const fxC = buildFixture();
  try {
    fB.resolveTree(fxB.root, { viewport: VP, allowNodeErrors: true });
    fC.resolveTree(fxC.root, { viewport: VP, allowNodeErrors: true });
    for (let i = 0; i < fxB.elements.length; i += 1) {
      for (const p of [undefined, '::before', '::after']) {
        for (const m of ['getFlexBasis', 'getTableStyle', 'getGridStyle', 'getComputedBox', 'getTextOverflow', 'getVerticalAlign']) {
          assert.deepEqual(fC[m](fxC.elements[i], p), fB[m](fxB.elements[i], p), `${m}(${i}, ${p})`);
        }
      }
    }
    assert.equal(STYLE_V2_WORD.FLEX_BASIS_VALUE !== undefined, true);
  } finally {
    fB.dispose();
    fC.dispose();
  }
});

function loadCoreForTest() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  return { exports: instance.exports, memory: instance.memory };
}
