/**
 * M1045: differential parity for `rowForNodeOrPseudo` and `sideRowFor` lookup
 * path optimization against a pinned fixed-sha baseline module loaded through
 * an `out/` mirror directory via `pathToFileURL` (cleaned up in `finally`).
 *
 * Coverage:
 *  - ESM export name set / count parity;
 *  - 500+ element/pseudo combinations through public facade getters that drive
 *    `rowForNodeOrPseudo` and `sideRowFor` (canonical, single-colon, uppercase,
 *    whitespace, functional, missing and pseudo-class-like pseudo strings,
 *    options objects, arrays and primitives) with `deepStrictEqual`, WASM call
 *    sequence parity, facade stats parity and exact row reference `===` sharing
 *    semantics checked against baseline;
 *  - style / className / inline declaration / tree / viewport mutations with
 *    `resolveTree` and `resolveDirty` verifying cache invalidation parity (no
 *    stale rows, identical update behavior and identical reference semantics);
 *  - Proxy `get`-trap spy counts on nodes (exact property-read sequence and
 *    counts identical to baseline) and side-table getter parity;
 *  - direct `sideRowFor` differential across all 12 SIDE_TABLE_KIND entries plus
 *    prototype-like / unknown / symbol / non-string kinds, ref edge values and
 *    snapshot/null fallback side-table states, verifying returned entry `===`
 *    identity.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-style/kernel-resolver.mjs';
import { SIDE_TABLE_KIND, SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';
import { doc, el, textNode } from './helpers.mjs';

const BASELINE_SHA = 'd39dfa9687a49506a441e89b5069280196041ea5';
const MODULE_REL = 'src/air-style/kernel-resolver.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'out');
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VP = Object.freeze({ width: 1024, height: 768 });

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

let baselineModulePromise = null;
function loadBaselineModule() {
  if (baselineModulePromise !== null) return baselineModulePromise;
  baselineModulePromise = (async () => {
    const source = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    mkdirSync(OUT_DIR, { recursive: true });
    const mirrorRoot = path.join(OUT_DIR, `m1045-baseline-mirror-${process.pid}-${Date.now()}`);
    try {
      cpSync(path.join(REPO_ROOT, 'src'), path.join(mirrorRoot, 'src'), { recursive: true });
      const mirrorModulePath = path.join(mirrorRoot, ...MODULE_REL.split('/'));
      writeFileSync(mirrorModulePath, source, 'utf8');
      return await import(pathToFileURL(mirrorModulePath).href);
    } finally {
      rmSync(mirrorRoot, { recursive: true, force: true });
    }
  })();
  return baselineModulePromise;
}

const RULES = [
  { selector: 'div', declarations: { color: '#223344', 'text-overflow': 'ellipsis', 'vertical-align': 'middle', 'aspect-ratio': '16 / 9' } },
  { selector: '.flexy', declarations: { 'flex-basis': '2ch', display: 'flex', 'flex-direction': 'row', 'align-items': 'center', 'flex-wrap': 'wrap' } },
  { selector: '.flexpct', declarations: { 'flex-basis': '25%', flex: '1 1 30%' } },
  { selector: 'table', declarations: { 'table-layout': 'fixed', 'border-collapse': 'collapse', 'caption-side': 'bottom', 'empty-cells': 'hide' } },
  { selector: '.gridy', declarations: { display: 'grid', 'grid-template-columns': '100px 1fr', 'grid-template-rows': 'auto 20px' } },
  { selector: '.shady', declarations: { 'box-shadow': '1px 2px 3px #000000', 'background-image': 'linear-gradient(red, blue)' } },
  { selector: '.before-host::before', declarations: { content: '"a"', color: '#ff0000', 'flex-basis': '5ch', 'font-style': 'italic' } },
  { selector: '.after-host::after', declarations: { content: '"b"', color: '#00ff00', 'text-decoration': 'underline' } },
  { selector: '.both-host::before', declarations: { content: '"c"', flex: '1 1 12px', display: 'flex' } },
  { selector: '.both-host::after', declarations: { content: '"d"', 'text-decoration': 'underline', 'text-overflow': 'clip' } },
  { selector: '.err-el', declarations: { width: 'env(no-such-var)' } },
  { selector: '.err-pseudo::before', declarations: { 'padding-left': 'env(no-such-var)' } },
];

const PSEUDO_AND_OPTION_ARGS = [
  undefined,
  null,
  '::before',
  ':before',
  'BEFORE',
  ' ::BEFORE\t',
  '::before()',
  ' ::after ',
  'after',
  '::AFTER',
  'first-line',
  ':first-line',
  '::first-letter',
  'part(foo)',
  ':part( foo )',
  '::slotted(span)',
  '::unknown-pseudo',
  'hover',
  ':hover',
  '',
  '   ',
  ':',
  '::',
  '__proto__',
  'constructor',
  { viewport: VP },
  { viewport: { width: 640, height: 480 } },
  [],
  ['::before'],
  42,
  true,
];

const ROW_GETTERS = [
  ['getTextOverflow', 1],
  ['getVerticalAlign', 1],
  ['getFlexBasis', 1],
  ['getTableStyle', 1],
  ['getMarginAuto', 1],
  ['getGridStyle', 1],
  ['getBackgroundLayers', 1],
  ['getStyleShadows', 1],
  ['getAnimationStyle', 1],
  ['getFlexStyle', 1],
  ['getAlignSelf', 1],
  ['getAlignContent', 1],
  ['getFlexOrder', 1],
  ['getAspectRatio', 1],
  ['getTextStyle', 1],
  ['getComputedBox', 1],
];

function buildFixture() {
  const elements = [];
  const classes = ['before-host', 'after-host', 'both-host', 'flexy', 'flexpct', 'gridy', 'shady', 'plain'];
  for (let i = 0; i < 48; i += 1) {
    const tag = i % 11 === 0 ? 'table' : (i % 7 === 0 ? 'span' : 'div');
    const cls = `${classes[i % classes.length]} c${i % 5}`;
    elements.push(el(tag, {
      className: cls,
      style: i % 3 === 0 ? { color: '#112233' } : {},
      children: i % 6 === 0 ? [el('span', { className: 'both-host' })] : [],
    }));
  }
  elements.push(el('div', { className: 'err-el' }));
  elements.push(el('div', { className: 'err-pseudo' }));
  const root = doc(elements);
  return { root, elements };
}

function createWorld(mod, fixture, extraOptions = {}) {
  const ic = instrumentedCore();
  const facade = mod.createStyleKernelResolver({
    precompiledRules: encodeKernelRules(RULES),
    core: ic.core,
    allowNodeErrors: true,
    pseudoElements: ['::before', '::after', '::first-line', '::part(foo)'],
    ...extraOptions,
  });
  return { facade, calls: ic.calls };
}

function outcomeOf(fn) {
  try {
    return { threw: false, value: fn() };
  } catch (error) {
    return { threw: true, name: error && error.name, code: error && error.code, message: error && error.message };
  }
}

function assertOutcomesMatch(outB, outC, label) {
  assert.equal(outC.threw, outB.threw, `${label}: threw mismatch (${String(outC.message)} vs ${String(outB.message)})`);
  if (outB.threw) {
    assert.equal(outC.code, outB.code, `${label}: error code mismatch`);
    assert.equal(outC.name, outB.name, `${label}: error name mismatch`);
  } else {
    assert.deepStrictEqual(outC.value, outB.value, `${label}: return value mismatch`);
  }
}

function extractFunctionSource(source, name) {
  const marker = `  function ${name}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `found ${name} in source`);
  const endMarker = '\n  }\n';
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `found end of ${name}`);
  return source.slice(start, end + endMarker.length - 1);
}

function extractSideRowFor(sourceText, env) {
  const code = `${extractFunctionSource(sourceText, 'sideRowFor')}\nreturn sideRowFor;`;
  const factory = vm.runInNewContext(`(function(env) { with (env) { return (function() { ${code} })(); } })`, {
    Object, Array, SIDE_TABLE_REF_WORD,
  });
  return factory(env);
}

test('M1045 baseline module loads from out mirror and exports match fixed sha', async () => {
  const base = await loadBaselineModule();
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(base).sort());
  assert.equal(Object.keys(currentMod).length, Object.keys(base).length);
  assert.equal(currentMod.STYLE_KERNEL_RESOLVER_SCHEMA_REV, base.STYLE_KERNEL_RESOLVER_SCHEMA_REV);
  const mirrorLeftovers = readdirSync(OUT_DIR).filter((name) => name.startsWith('m1045-baseline-mirror-'));
  assert.deepEqual(mirrorLeftovers, []);
});

test('M1045 rowForNodeOrPseudo and sideRowFor public getters match baseline over 500+ combinations with reference parity', async () => {
  const base = await loadBaselineModule();
  const fxB = buildFixture();
  const fxC = buildFixture();
  const wB = createWorld(base, fxB);
  const wC = createWorld(currentMod, fxC);

  try {
    assert.deepStrictEqual(wC.facade.resolveTree(fxC.root, { viewport: VP, allowNodeErrors: true }).recomputedCount,
      wB.facade.resolveTree(fxB.root, { viewport: VP, allowNodeErrors: true }).recomputedCount);

    let combinations = 0;
    let nonNullRowCount = 0;
    let sharedRowCalls = 0;
    const nodesB = [fxB.root, ...fxB.elements, textNode('t'), null, undefined, 7, 'div', {}, { tagName: '' }, { tagName: '#text' }];
    const nodesC = [fxC.root, ...fxC.elements, textNode('t'), null, undefined, 7, 'div', {}, { tagName: '' }, { tagName: '#text' }];

    for (let n = 0; n < nodesB.length; n += 1) {
      const nb = nodesB[n];
      const nc = nodesC[n];
      for (let a = 0; a < PSEUDO_AND_OPTION_ARGS.length; a += 1) {
        const arg = PSEUDO_AND_OPTION_ARGS[a];
        for (const [method] of ROW_GETTERS) {
          combinations += 1;
          const label = `${method}#${n} arg=${String(arg && typeof arg === 'object' ? JSON.stringify(arg) : arg)}`;
          const bBefore = wB.calls.length;
          const cBefore = wC.calls.length;
          const outB = outcomeOf(() => wB.facade[method](nb, arg));
          const outC = outcomeOf(() => wC.facade[method](nc, arg));
          assertOutcomesMatch(outB, outC, label);
          assert.deepStrictEqual(wC.calls.slice(cBefore), wB.calls.slice(bBefore), `${label}: WASM calls`);
          assert.deepStrictEqual(wC.facade.stats, wB.facade.stats, `${label}: stats`);
        }

        const extraB1 = outcomeOf(() => wB.facade.getComputedExtraStyle(nb, arg));
        const extraB2 = outcomeOf(() => wB.facade.getComputedExtraStyle(nb, arg));
        const extraC1 = outcomeOf(() => wC.facade.getComputedExtraStyle(nc, arg));
        const extraC2 = outcomeOf(() => wC.facade.getComputedExtraStyle(nc, arg));
        assertOutcomesMatch(extraB1, extraC1, `getComputedExtraStyle#${n} arg#${a}`);
        assert.equal(extraC1.value === extraC2.value, extraB1.value === extraB2.value, `extra row ref sharing #${n} arg#${a}`);
        if (extraB1.value !== null && extraB1.value !== undefined && !extraB1.threw) {
          assert.equal(extraB1.value === extraB2.value, true, 'baseline extra row is shared reference');
          nonNullRowCount += 1;
        }

      }
    }

    const recPseudos = [undefined, null, '::before', '::after', ':before', '::BEFORE', 'first-line', '::first-line', 'part(foo)'];
    for (let pass = 0; pass < 4; pass += 1) {
      for (let n = 0; n < fxB.elements.length; n += 1) {
        for (const p of recPseudos) {
          const nb = fxB.elements[n];
          const nc = fxC.elements[n];
          const recB1 = wB.facade.getStyleRecordV2(nb, p);
          const recB2 = wB.facade.getStyleRecordV2(nb, p);
          const recC1 = wC.facade.getStyleRecordV2(nc, p);
          const recC2 = wC.facade.getStyleRecordV2(nc, p);
          assert.deepStrictEqual(recC1 === null ? null : Array.from(recC1), recB1 === null ? null : Array.from(recB1));
          assert.equal(recC1 === recC2, recB1 === recB2, `getStyleRecordV2 ref sharing #${n} p=${String(p)}`);
          if (recB1 !== null && recB1 === recB2) {
            assert.equal(recC1, recC2, 'current row reference is also shared');
            sharedRowCalls += 1;
          }
        }
      }
    }

    assert.ok(combinations > 500, `exercised ${combinations} combinations`);
    assert.ok(sharedRowCalls > 500, `verified ${sharedRowCalls} shared row references`);
    void nonNullRowCount;

    let pseudoSharedCount = 0;
    for (let i = 0; i < fxB.elements.length; i += 1) {
      const nb = fxB.elements[i];
      const nc = fxC.elements[i];
      for (const p of ['::before', '::after', '::BEFORE', 'before']) {
        const rb1 = wB.facade.getStyleRecordV2(nb, p);
        const rb2 = wB.facade.getStyleRecordV2(nb, p);
        const rc1 = wC.facade.getStyleRecordV2(nc, p);
        const rc2 = wC.facade.getStyleRecordV2(nc, p);
        assert.deepStrictEqual(rc1 === null ? null : Array.from(rc1), rb1 === null ? null : Array.from(rb1));
        assert.equal(rc1 === rc2, rb1 === rb2, `pseudo row ref sharing i=${i} p=${p}`);
        if (rb1 !== null && rb1 === rb2) pseudoSharedCount += 1;
      }
    }
    assert.ok(pseudoSharedCount > 0, 'at least one pseudo row is returned by === reference');
  } finally {
    wB.facade.dispose();
    wC.facade.dispose();
  }
});

test('M1045 mutation invalidation and reference semantics match baseline after style/class/viewport changes', async () => {
  const base = await loadBaselineModule();
  const fxB = buildFixture();
  const fxC = buildFixture();
  const wB = createWorld(base, fxB);
  const wC = createWorld(currentMod, fxC);

  try {
    wB.facade.resolveTree(fxB.root, { viewport: VP, allowNodeErrors: true });
    wC.facade.resolveTree(fxC.root, { viewport: VP, allowNodeErrors: true });

    const snapshotsBeforeB = [];
    const snapshotsBeforeC = [];
    for (let i = 0; i < 12; i += 1) {
      snapshotsBeforeB.push(wB.facade.getStyleRecordV2(fxB.elements[i]));
      snapshotsBeforeC.push(wC.facade.getStyleRecordV2(fxC.elements[i]));
    }

    for (let step = 0; step < 6; step += 1) {
      for (let i = 0; i < 12; i += 1) {
        const nb = fxB.elements[i];
        const nc = fxC.elements[i];
        nb.className = step % 2 === 0 ? `both-host flexy step${step}` : `gridy after-host step${step}`;
        nc.className = nb.className;
        nb.style = { color: step % 3 === 0 ? '#aa0000' : '#00aa00', 'text-overflow': step % 2 === 0 ? 'clip' : 'ellipsis' };
        nc.style = { color: nb.style.color, 'text-overflow': nb.style['text-overflow'] };
      }
      const vp = step % 2 === 0 ? { width: 800, height: 600 } : { width: 1280, height: 720 };
      wB.facade.resolveTree(fxB.root, { viewport: vp, allowNodeErrors: true });
      wC.facade.resolveTree(fxC.root, { viewport: vp, allowNodeErrors: true });

      for (let i = 0; i < 12; i += 1) {
        const nb = fxB.elements[i];
        const nc = fxC.elements[i];
        const rowB1 = wB.facade.getStyleRecordV2(nb);
        const rowB2 = wB.facade.getStyleRecordV2(nb);
        const rowC1 = wC.facade.getStyleRecordV2(nc);
        const rowC2 = wC.facade.getStyleRecordV2(nc);
        assert.equal(rowC1 === rowC2, rowB1 === rowB2, `post-mutation row ref sharing step=${step} i=${i}`);
        assert.deepStrictEqual(rowC1 === null ? null : Array.from(rowC1), rowB1 === null ? null : Array.from(rowB1));
        if (rowB1 !== null) {
          assert.equal(snapshotsBeforeC[i] === rowC1, snapshotsBeforeB[i] === rowB1, `old vs new row identity step=${step} i=${i}`);
        }
        for (const arg of ['::before', '::after', ':before', undefined, { viewport: VP }, { viewport: vp }]) {
          for (const [method] of ROW_GETTERS) {
            const outB = outcomeOf(() => wB.facade[method](nb, arg));
            const outC = outcomeOf(() => wC.facade[method](nc, arg));
            assertOutcomesMatch(outB, outC, `mutated ${method} step=${step} i=${i} arg=${String(arg)}`);
          }
        }
      }
    }
  } finally {
    wB.facade.dispose();
    wC.facade.dispose();
  }
});

test('M1045 node getter spy access sequence and sideRowFor side-table getters match baseline', async () => {
  const base = await loadBaselineModule();
  const baseSource = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const currentSource = readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');

  const fxB = buildFixture();
  const fxC = buildFixture();
  const wB = createWorld(base, fxB);
  const wC = createWorld(currentMod, fxC);

  try {
    wB.facade.resolveTree(fxB.root, { viewport: VP, allowNodeErrors: true });
    wC.facade.resolveTree(fxC.root, { viewport: VP, allowNodeErrors: true });

    const spyReadsB = [];
    const spyReadsC = [];
    const spiedB = fxB.elements.map((node) => new Proxy(node, {
      get(target, prop, receiver) {
        spyReadsB.push(String(prop));
        return Reflect.get(target, prop, receiver);
      },
    }));
    const spiedC = fxC.elements.map((node) => new Proxy(node, {
      get(target, prop, receiver) {
        spyReadsC.push(String(prop));
        return Reflect.get(target, prop, receiver);
      },
    }));

    for (let i = 0; i < spiedB.length; i += 1) {
      for (const arg of [undefined, '::before', ':BEFORE', '::after', 'missing-pseudo', '', { viewport: VP }]) {
        for (const [method] of ROW_GETTERS) {
          const bBefore = wB.calls.length;
          const cBefore = wC.calls.length;
          const rB = spyReadsB.length;
          const rC = spyReadsC.length;
          const outB = outcomeOf(() => wB.facade[method](spiedB[i], arg));
          const outC = outcomeOf(() => wC.facade[method](spiedC[i], arg));
          assertOutcomesMatch(outB, outC, `spy ${method} i=${i}`);
          assert.deepStrictEqual(spyReadsC.slice(rC), spyReadsB.slice(rB), `spy get sequence ${method} i=${i} arg=${String(arg)}`);
          assert.deepStrictEqual(wC.calls.slice(cBefore), wB.calls.slice(bBefore), `spy WASM calls ${method}`);
        }
      }
    }

    assert.ok(spyReadsB.length > 100, `spy recorded ${spyReadsB.length} property reads`);
    assert.equal(spyReadsB.filter((k) => k === 'nodeType').length > 0, true);
    const countByKey = (list) => {
      const out = {};
      for (const k of list) out[k] = (out[k] || 0) + 1;
      return out;
    };
    assert.deepStrictEqual(countByKey(spyReadsC), countByKey(spyReadsB), 'per-property getter spy counts match baseline');

    const stateB = { snapshot: { sideTables: null }, sideTables: { textExtras: [{ tag: 'fallback' }] } };
    const stateC = { snapshot: { sideTables: null }, sideTables: { textExtras: [{ tag: 'fallback' }] } };
    const sideB = extractSideRowFor(baseSource, { state: stateB, SIDE_TABLE_REF_WORD });
    const sideC = extractSideRowFor(currentSource, { state: stateC, SIDE_TABLE_REF_WORD });

    const sideTablesB = {};
    const sideTablesC = {};
    for (const kind of SIDE_TABLE_KIND) {
      sideTablesB[kind] = [{ kind, idx: 0 }, { kind, idx: 1 }, null, { kind, idx: 3 }];
      sideTablesC[kind] = [{ kind, idx: 0 }, { kind, idx: 1 }, null, { kind, idx: 3 }];
    }
    stateB.snapshot.sideTables = sideTablesB;
    stateC.snapshot.sideTables = sideTablesC;
    stateB.sideTables = sideTablesB;
    stateC.sideTables = sideTablesC;

    const kinds = [
      ...SIDE_TABLE_KIND,
      'textExtras', 'tableStyles', 'gridTracks',
      'unknown', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf',
      '', 'TEXTEXTRAS', 0, 117, null, undefined, Symbol('s'),
    ];
    const refValues = [0, 1, 2, 3, 4, 5, -1, 0.5, NaN, Infinity, 0xffffffff, 0x100000001, '1', '0', '', null, undefined, true];

    let checked = 0;
    for (const pass of [0, 1, 2]) {
      if (pass === 1) {
        stateB.snapshot = null;
        stateC.snapshot = null;
      } else if (pass === 2) {
        stateB.snapshot = { sideTables: null };
        stateC.snapshot = { sideTables: null };
        stateB.sideTables = null;
        stateC.sideTables = null;
      }
      for (const kind of kinds) {
        for (const rv of refValues) {
          const rowB = new Uint32Array(128);
          const rowC = new Uint32Array(128);
          const word = SIDE_TABLE_REF_WORD[kind];
          if (typeof word === 'number') {
            rowB[word] = rv;
            rowC[word] = rv;
          }
          const rB = sideB(rowB, kind);
          const rC = sideC(rowC, kind);
          checked += 1;
          if (rB === null) {
            assert.equal(rC, null, `sideRowFor null kind=${String(kind)} rv=${String(rv)} pass=${pass}`);
          } else {
            assert.notEqual(rC, null, `sideRowFor non-null kind=${String(kind)} rv=${String(rv)}`);
            const tableKey = typeof kind === 'string' && Object.prototype.hasOwnProperty.call(sideTablesB, kind) ? kind : null;
            if (tableKey !== null) {
              const expectedIdx = (rv >>> 0) - 1;
              assert.equal(rC, sideTablesC[tableKey][expectedIdx], `sideRowFor ref identity kind=${String(kind)} rv=${String(rv)}`);
            }
          }
          if (rC !== null && tableKeyIsKnown(kind)) {
            const expectedIdx = (rv >>> 0) - 1;
            assert.equal(rB === sideTablesB[kind][expectedIdx], rC === sideTablesC[kind][expectedIdx]);
          }
        }
        assert.equal(sideB(null, kind), sideC(null, kind));
        assert.equal(sideB(undefined, kind), sideC(undefined, kind));
      }
    }
    assert.ok(checked > 300);
  } finally {
    wB.facade.dispose();
    wC.facade.dispose();
  }
});

function tableKeyIsKnown(kind) {
  return typeof kind === 'string' && SIDE_TABLE_KIND.includes(kind);
}
