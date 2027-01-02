/**
 * M1116: parity and allocation-instrumentation guard for snapshot context-key
 * and reuse wrapper allocation cuts in `src/air-style/kernel-resolver.mjs`.
 *
 * Baseline comes from `git show <fixed-40-hex BASE_SHA>:src/air-style/kernel-resolver.mjs`
 * (sha256 pinned), with relative imports rewritten to absolute worktree file URLs
 * and written to a temp file under `os.tmpdir()` that is always removed in `finally`.
 * Drives the real `crates/audit-core/dist/audit_core.wasm` kernel through
 * `createStyleKernelResolver` (`resolveTree`, `resolveDirty`, `resolveNode`,
 * `resolvePseudo`, repeated snapshot reuse, class/style edits, contextKey and
 * root isolation), compares deepStrictEqual plus field enumerability, proves
 * fewer wrapper/fields/key-string allocations via instrumented temp modules,
 * and includes mutation negative controls.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-style/kernel-resolver.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';

const BASELINE_SHA = '02e4187b1f0326f6aa0e3ac50846fdb71f3cb611';
const BASELINE_SOURCE_SHA256 = '567f82a550235828bf126a527e8d4cad4d827a39ab8a8f87312d320c2b5acf5f';
const MODULE_REL = 'src/air-style/kernel-resolver.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const MODULE_FILE_URL = pathToFileURL(path.join(REPO_ROOT, ...MODULE_REL.split('/'))).href;
const CURRENT_SOURCE = readFileSync(fileURLToPath(MODULE_FILE_URL), 'utf8');
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const TMP_PREFIX = 'm1116-kernel-resolver-';

const VP_WIDE = Object.freeze({ width: 1000, height: 800 });
const VP_NARROW = Object.freeze({ width: 500, height: 800 });

const RULES = [
  { selector: '.card', declarations: { color: '#0000ff', opacity: '0.9', 'margin-top': '4px' } },
  { selector: '.card', media: '(min-width: 800px)', declarations: { opacity: '0.5' } },
  { selector: '.card', media: '(pointer: coarse)', declarations: { color: '#ff0000' } },
  { selector: '.card:hover', declarations: { color: '#00ff00' } },
  { selector: '.card:focus', declarations: { color: '#ffff00' } },
  { selector: '.card::before', declarations: { content: '"x"', color: '#112233' } },
  { selector: '.plain', declarations: { color: '#abcdef', opacity: '0.8', 'margin-top': '9px' } },
];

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
  const counts = { setTree: 0, resolve: 0 };
  const wrapped = {};
  for (const key of Object.keys(real)) {
    if (key === 'air_style_set_tree') {
      wrapped[key] = (...args) => {
        counts.setTree += 1;
        return real.air_style_set_tree(...args);
      };
    } else if (key === 'air_style_resolve') {
      wrapped[key] = (...args) => {
        counts.resolve += 1;
        return real.air_style_resolve(...args);
      };
    } else {
      wrapped[key] = real[key];
    }
  }
  return { core: { exports: wrapped, memory: real.memory }, counts };
}

function rewriteRelativeImports(source) {
  return source
    .replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, before, spec, after) =>
      `${before}${new URL(spec, MODULE_FILE_URL).href}${after}`)
    .replace(/(import\s*\(\s*['"])(\.[^'"]+)(['"]\s*\))/g, (_m, before, spec, after) =>
      `${before}${new URL(spec, MODULE_FILE_URL).href}${after}`);
}

async function loadModuleFromSource(source, tag) {
  const file = path.join(os.tmpdir(), `${TMP_PREFIX}${tag}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  try {
    writeFileSync(file, rewriteRelativeImports(source), 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return mod;
  } finally {
    rmSync(file, { force: true });
  }
}

function readBaselineSource() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(createHash('sha256').update(source, 'utf8').digest('hex'), BASELINE_SOURCE_SHA256);
  return source;
}

let baselineModPromise = null;
function loadBaselineModule() {
  if (baselineModPromise === null) {
    baselineModPromise = loadModuleFromSource(readBaselineSource(), 'base-load-once');
  }
  return baselineModPromise;
}

function extractFnSource(source, name) {
  const marker = `  function ${name}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `${name} found`);
  const endMarker = '\n  }\n';
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `${name} end found`);
  return source.slice(start, end + endMarker.length - 1);
}

function extractMethodSource(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `${signature} found`);
  const end = source.indexOf('\n    },\n', start);
  assert.notEqual(end, -1, `${signature} end found`);
  return source.slice(start, end + 7);
}

function opacityOf(row) {
  assert.ok(row instanceof Uint32Array, 'row is Uint32Array');
  return readV2F32(row, STYLE_V2_WORD.OPACITY_VALUE);
}

function buildDom() {
  const card = el('div', { nodeId: 101, className: 'card' });
  const plain = el('span', { nodeId: 102, className: 'plain', style: { color: '#123456' } });
  const mid = el('section', { nodeId: 103, className: 'plain', children: [plain] });
  const root = doc([card, mid]);
  root.nodeId = 100;
  return { root, card, plain, mid, nodes: [card, mid, plain] };
}

function makeResolver(mod, coreOpts) {
  return mod.createStyleKernelResolver({
    core: coreOpts.core,
    precompiledRules: encodeKernelRules(RULES),
    allowNodeErrors: true,
  });
}

function rowArray(row) {
  return row === null || row === undefined ? row : Array.from(row);
}

function snapshotSummary(out) {
  return {
    keys: Object.keys(out),
    styles: out.styles === null ? null : typeof out.styles,
    stylesV2IsMap: out.stylesV2 instanceof Map,
    stylesV2Entries: [...out.stylesV2.entries()].map(([node, row]) => [node.nodeId, rowArray(row)]),
    sideTablesV2: out.sideTablesV2,
    contentRowsLength: out.contentRows === undefined ? undefined : out.contentRows.length,
    recomputedCount: out.recomputedCount,
    cacheHitCount: out.cacheHitCount,
    nodeErrors: out.nodeErrors.map((rec) => ({ ...rec, node: rec.node && rec.node.nodeId })),
    nodeCount: out.nodeCount,
    kernelRecomputedCount: out.kernelRecomputedCount,
  };
}

function assertShapeAndEnumerability(actual, expected, label) {
  assert.deepStrictEqual(Object.keys(actual), Object.keys(expected), `${label}: enumerable key order`);
  const expectedNames = Object.getOwnPropertyNames(expected);
  assert.deepStrictEqual(Object.getOwnPropertyNames(actual), expectedNames, `${label}: all own property names`);
  for (const key of expectedNames) {
    const da = Object.getOwnPropertyDescriptor(actual, key);
    const db = Object.getOwnPropertyDescriptor(expected, key);
    assert.equal(da.enumerable, db.enumerable, `${label}.${key}: enumerable flag`);
    assert.equal(da.configurable, db.configurable, `${label}.${key}: configurable flag`);
    assert.equal('value' in da, 'value' in db, `${label}.${key}: data property`);
  }
  assert.ok(Object.keys(actual).length > 5, `${label}: non-trivial field list`);
  assert.deepStrictEqual(snapshotSummary(actual), snapshotSummary(expected), `${label}: snapshotSummary deepStrictEqual`);
}

function wrapInnerFunction(source, originalName, implName, wrapperBody) {
  const header = `  function ${originalName}(`;
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `found ${originalName}`);
  const openParen = start + header.length - 1;
  const closeParen = source.indexOf(') {', openParen);
  assert.notEqual(closeParen, -1, `found ${originalName} params end`);
  const params = source.slice(openParen + 1, closeParen);
  const endMarker = '\n  }\n';
  const end = source.indexOf(endMarker, closeParen);
  assert.notEqual(end, -1, `found ${originalName} end`);
  const implBlock = source.slice(start, end + endMarker.length).replace(`function ${originalName}(`, `function ${implName}(`);
  const wrapperFn = `  function ${originalName}(${params}) { ${wrapperBody} }\n`;
  return source.slice(0, start) + implBlock + wrapperFn + source.slice(end + endMarker.length);
}

function buildInstrumentedSource(source, kind) {
  const counterPrelude = 'const __m1116Bump = (k) => { const g = globalThis[Symbol.for("m1116.counts")]; if (g) g[k] = (g[k] || 0) + 1; };\n';
  let out = counterPrelude + source;
  out = wrapInnerFunction(out, 'globalPseudoStatesKey', 'globalPseudoStatesKeyImpl',
    '__m1116Bump("psKeyCalls"); return globalPseudoStatesKeyImpl(pseudoStates);');
  if (kind === 'baseline') {
    out = wrapInnerFunction(out, 'contextKeyOf', 'contextKeyOfImpl',
      '__m1116Bump("wrapObjAllocs"); __m1116Bump("fieldsObjAllocs"); __m1116Bump("keyStringBuilds"); return contextKeyOfImpl(normalized, optionsObject);');
  } else {
    out = wrapInnerFunction(out, 'contextFieldsOf', 'contextFieldsOfImpl',
      '__m1116Bump("fieldsObjAllocs"); return contextFieldsOfImpl(normalized, psKey);');
    out = wrapInnerFunction(out, 'contextKeyStringOf', 'contextKeyStringOfImpl',
      '__m1116Bump("keyStringBuilds"); return contextKeyStringOfImpl(normalized, psKey);');
  }
  return out;
}

async function runInstrumentedScenario(mod, mode) {
  const { core, counts } = instrumentedCore();
  const r = makeResolver(mod, { core });
  const { root, card } = buildDom();
  const N = 40;
  const treeOpts = mode === 'default-ps'
    ? { viewport: VP_WIDE }
    : { viewport: VP_WIDE, pseudoStates: ['hover'] };
  try {
    r.resolveTree(root, treeOpts);
    r.resolveNode(card, treeOpts);
    globalThis[Symbol.for('m1116.counts')] = { wrapObjAllocs: 0, fieldsObjAllocs: 0, keyStringBuilds: 0, psKeyCalls: 0 };
    const beforeResolve = counts.resolve;
    let lastTree = null;
    for (let i = 0; i < N; i += 1) {
      lastTree = r.resolveTree(root, i % 2 === 0 ? treeOpts : { ...treeOpts, viewport: { ...VP_WIDE } });
    }
    const treeCounts = { ...globalThis[Symbol.for('m1116.counts')] };
    const treeWasmResolves = counts.resolve - beforeResolve;

    const snapRow = r.resolveNode(card, treeOpts);
    globalThis[Symbol.for('m1116.counts')] = { wrapObjAllocs: 0, fieldsObjAllocs: 0, keyStringBuilds: 0, psKeyCalls: 0 };
    const beforeGetterResolve = counts.resolve;
    for (let i = 0; i < N; i += 1) {
      assert.equal(r.resolveNode(card, treeOpts), snapRow, `resolveNode reuse #${i} returns identical row reference`);
    }
    const getterCounts = { ...globalThis[Symbol.for('m1116.counts')] };
    const getterWasmResolves = counts.resolve - beforeGetterResolve;
    return { treeCounts, treeWasmResolves, getterCounts, getterWasmResolves, treeSample: snapshotSummary(lastTree) };
  } finally {
    delete globalThis[Symbol.for('m1116.counts')];
    r.dispose();
  }
}

test('M1116 fixed BASE_SHA baseline sha256 pin, exports and protected blocks match', async () => {
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  const gitSrc = readBaselineSource();
  assert.equal(gitSrc.includes('\r'), false, 'baseline source LF');
  const base = await loadBaselineModule();
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(base).sort());
  assert.equal(currentMod.default, currentMod.createStyleKernelResolver);
  assert.equal(currentMod.createStyleKernelResolver.length, base.createStyleKernelResolver.length);

  for (const fn of ['expandDirty', 'rowForNodeOrPseudo', 'sideRowFor', 'treeBytesHash', 'treeBytesEqual']) {
    if (fn === 'expandDirty') {
      assert.equal(extractMethodSource(CURRENT_SOURCE, '    expandDirty(records) {'), extractMethodSource(gitSrc, '    expandDirty(records) {'));
    } else {
      assert.equal(extractFnSource(CURRENT_SOURCE, fn), extractFnSource(gitSrc, fn), `${fn} protected body unchanged`);
    }
  }
  assert.equal(extractMethodSource(CURRENT_SOURCE, '    getSvgPaintEntry(node) {'), extractMethodSource(gitSrc, '    getSvgPaintEntry(node) {'), 'getSvgPaintEntry untouched');
  assert.equal(extractMethodSource(CURRENT_SOURCE, '    resolveTree(root, options = {}) {'), extractMethodSource(gitSrc, '    resolveTree(root, options = {}) {'));
  const leftovers = readdirSync(os.tmpdir()).filter((name) => name.startsWith(`${TMP_PREFIX}base-load-once-`));
  assert.deepStrictEqual(leftovers, [], 'baseline temp module file removed after import');
});

test('M1116 real WASM resolveTree / snapshot reuse / mutation / root & contextKey parity vs BASE_SHA', async () => {
  const base = await loadBaselineModule();
  const coreB = instrumentedCore();
  const coreC = instrumentedCore();
  const rB = makeResolver(base, coreB);
  const rC = makeResolver(currentMod, coreC);
  const domB = buildDom();
  const domC = buildDom();
  const dom2B = buildDom();
  const dom2C = buildDom();

  const compareTrees = (label, fnB, fnC) => {
    const b = fnB();
    const c = fnC();
    assertShapeAndEnumerability(c, b, label);
    assert.deepStrictEqual(c.nodeErrors, [], `${label}: no unexpected row errors`);
    return { b, c };
  };
  const compareValues = (label, fnB, fnC) => {
    assert.deepStrictEqual(fnC(), fnB(), label);
  };

  try {
    const optsWide = { viewport: VP_WIDE };
    compareTrees('initial resolveTree', () => rB.resolveTree(domB.root, optsWide), () => rC.resolveTree(domC.root, optsWide));
    const cardRowB = rB.getStyleRecordV2(domB.card);
    const cardRowC = rC.getStyleRecordV2(domC.card);
    assert.ok(Math.abs(opacityOf(cardRowC) - 0.5) < 1e-6, 'wide media opacity 0.5 applied');

    for (let i = 0; i < 6; i += 1) {
      const shared = i % 3 === 0 ? optsWide : { viewport: { width: 1000, height: 800 } };
      const { c } = compareTrees(`repeat same-context resolveTree #${i}`, () => rB.resolveTree(domB.root, shared), () => rC.resolveTree(domC.root, shared));
      assert.equal(c.stylesV2.get(domC.card), cardRowC, `repeat #${i} keeps row reference via layout match`);
      assert.equal(coreC.counts.resolve, coreB.counts.resolve, `repeat #${i} kernel resolve count matches baseline`);
      compareValues(`resolveNode viewport-only #${i}`, () => rB.resolveNode(domB.card, { viewport: { ...VP_WIDE } }), () => rC.resolveNode(domC.card, { viewport: { ...VP_WIDE } }));
      compareValues(`resolvePseudo ::before #${i}`, () => rB.resolvePseudo(domB.card, '::before', optsWide), () => rC.resolvePseudo(domC.card, '::before', optsWide));
    }

    for (const [label, opts] of [
      ['hover array', { viewport: VP_WIDE, pseudoStates: ['hover'] }],
      ['hover Set', { viewport: VP_WIDE, pseudoStates: new Set(['hover']) }],
      ['focus string', { viewport: VP_WIDE, pseudoStates: 'focus' }],
      ['boolean map', { viewport: VP_WIDE, pseudoStates: { hover: true, focus: false } }],
      ['narrow viewport', { viewport: VP_NARROW }],
      ['coarse pointer env', { viewport: VP_WIDE, env: { pointer: 'coarse' } }],
      ['media reduced motion', { viewport: VP_WIDE, media: { prefersReducedMotion: 'reduce' } }],
      ['extra benign allowNodeErrors', { viewport: VP_WIDE, allowNodeErrors: true }],
      ['empty options', {}],
    ]) {
      for (let k = 0; k < 3; k += 1) {
        compareTrees(`${label} resolveTree pass ${k}`, () => rB.resolveTree(domB.root, opts), () => rC.resolveTree(domC.root, opts));
        compareValues(`${label} resolveNode pass ${k}`, () => rB.resolveNode(domB.card, opts), () => rC.resolveNode(domC.card, opts));
        compareValues(`${label} resolveNode other ps pass ${k}`, () => rB.resolveNode(domB.card, { ...opts, pseudoStates: ['focus'] }), () => rC.resolveNode(domC.card, { ...opts, pseudoStates: ['focus'] }));
      }
      compareTrees(`restore default after ${label}`, () => rB.resolveTree(domB.root, optsWide), () => rC.resolveTree(domC.root, optsWide));
    }

    const opaqueB = () => ({ viewport: VP_WIDE, pseudoStates: () => ['hover'] });
    compareTrees('opaque pseudoStates pass 1', () => rB.resolveTree(domB.root, opaqueB()), () => rC.resolveTree(domC.root, opaqueB()));
    compareTrees('opaque pseudoStates pass 2', () => rB.resolveTree(domB.root, opaqueB()), () => rC.resolveTree(domC.root, opaqueB()));

    domB.card.className = 'plain';
    domC.card.className = 'plain';
    const afterClass = compareTrees('after className edit', () => rB.resolveTree(domB.root, optsWide), () => rC.resolveTree(domC.root, optsWide));
    assert.notEqual(afterClass.c.stylesV2.get(domC.card), cardRowC, 'class edit produces updated row');
    assert.ok(Math.abs(opacityOf(afterClass.c.stylesV2.get(domC.card)) - 0.8) < 1e-6, 'plain class opacity 0.8');

    domB.plain.style.color = '#fedcba';
    domB.plain.style.marginTop = '21px';
    domC.plain.style.color = '#fedcba';
    domC.plain.style.marginTop = '21px';
    compareTrees('after inline style edit', () => rB.resolveTree(domB.root, optsWide), () => rC.resolveTree(domC.root, optsWide));

    for (let i = 0; i < 3; i += 1) {
      compareTrees(`resolveDirty pass ${i}`, () => rB.resolveDirty([domB.card], { root: domB.root, viewport: VP_WIDE }), () => rC.resolveDirty([domC.card], { root: domC.root, viewport: VP_WIDE }));
    }

    compareTrees('other root resolveTree', () => rB.resolveTree(dom2B.root, optsWide), () => rC.resolveTree(dom2C.root, optsWide));
    assert.equal(rC.getStyleRecordV2(domC.card), null, 'different root snapshot does not serve first tree nodes');
    assert.equal(rB.getStyleRecordV2(domB.card), null, 'baseline also isolates roots');
    compareTrees('back to first root after root switch', () => rB.resolveTree(domB.root, optsWide), () => rC.resolveTree(domC.root, optsWide));

    assert.equal(rC.generation, rB.generation, 'context generation increments match baseline');
    assert.deepStrictEqual(rC.report().stats, rB.report().stats, 'public resolver stats match baseline');
  } finally {
    rB.dispose();
    rC.dispose();
  }
});

test('M1116 instrumentation proves fewer wrapper/fields/key-string allocations with identical results', async () => {
  const baseSource = readBaselineSource();
  const baseMod = await loadModuleFromSource(buildInstrumentedSource(baseSource, 'baseline'), 'instr-base');
  const curMod = await loadModuleFromSource(buildInstrumentedSource(CURRENT_SOURCE, 'current'), 'instr-cur');

  const b = await runInstrumentedScenario(baseMod, 'hover-ps');
  const c = await runInstrumentedScenario(curMod, 'hover-ps');
  assert.deepStrictEqual(c.treeSample, b.treeSample, 'instrumented modules produce identical resolveTree outputs');
  assert.equal(c.treeWasmResolves, b.treeWasmResolves, 'WASM air_style_resolve call count unchanged');
  assert.equal(c.getterWasmResolves, b.getterWasmResolves, 'getter WASM air_style_resolve call count unchanged');
  assert.equal(b.getterWasmResolves, 0, 'both reuse snapshot across repeated resolveNode with matching context');

  assert.equal(b.getterCounts.wrapObjAllocs, 40, 'baseline allocates 40 context wrappers on non-viewport-only snapshot hits');
  assert.equal(b.getterCounts.keyStringBuilds, 40, 'baseline builds 40 context key strings on non-viewport-only snapshot hits');
  assert.equal(c.getterCounts.wrapObjAllocs, 0, 'current allocates 0 context wrappers on snapshot reuse hits');
  assert.equal(c.getterCounts.fieldsObjAllocs, 0, 'current allocates 0 fields objects on snapshot reuse hits');
  assert.equal(c.getterCounts.keyStringBuilds, 0, 'current builds 0 context key strings on snapshot reuse hits');

  assert.equal(b.treeCounts.wrapObjAllocs, 40, 'baseline allocates 40 context wrappers on 40 repeat resolveTree calls');
  assert.equal(c.treeCounts.wrapObjAllocs, 0, 'current allocates 0 context wrappers on repeat resolveTree');
  assert.ok(c.treeCounts.fieldsObjAllocs <= b.treeCounts.fieldsObjAllocs / 10,
    `current fields objects (${c.treeCounts.fieldsObjAllocs}) far below baseline (${b.treeCounts.fieldsObjAllocs})`);
  assert.ok(c.treeCounts.keyStringBuilds <= b.treeCounts.keyStringBuilds / 10,
    `current key strings (${c.treeCounts.keyStringBuilds}) far below baseline (${b.treeCounts.keyStringBuilds})`);
});

test('M1116 mutation negative controls: stale-context mutant and tampered fields fail checks', async () => {
  const base = await loadBaselineModule();
  const mutantSrc = CURRENT_SOURCE.replace(
    '    return contextKeyFieldsMatchSnap(snap, normalized, psKey);',
    '    return true;',
  );
  assert.notEqual(mutantSrc, CURRENT_SOURCE, 'mutant replacement applied to snapshotReusableFor');
  const mutantMod = await loadModuleFromSource(mutantSrc, 'mutant');

  const coreM = instrumentedCore();
  const coreB = instrumentedCore();
  const rMut = makeResolver(mutantMod, coreM);
  const rBase = makeResolver(base, coreB);
  const domM = buildDom();
  const domB = buildDom();
  try {
    rMut.resolveTree(domM.root, { viewport: VP_WIDE });
    rBase.resolveTree(domB.root, { viewport: VP_WIDE });
    const staleMut = rMut.resolveNode(domM.card, { viewport: VP_NARROW });
    const correctBase = rBase.resolveNode(domB.card, { viewport: VP_NARROW });
    assert.ok(Math.abs(opacityOf(correctBase) - 0.9) < 1e-6, 'baseline narrow opacity is base 0.9');
    assert.ok(Math.abs(opacityOf(staleMut) - 0.5) < 1e-6, 'mutant wrongly serves stale wide 0.5 row');
    assert.throws(() => assert.deepStrictEqual(staleMut, correctBase), 'stale-row mutant fails deepStrictEqual oracle');
  } finally {
    rMut.dispose();
    rBase.dispose();
  }

  const fxB = buildDom();
  const fxC = buildDom();
  const rb = makeResolver(base, instrumentedCore());
  const rc = makeResolver(currentMod, instrumentedCore());
  try {
    const b = rb.resolveTree(fxB.root, { viewport: VP_WIDE });
    const c = rc.resolveTree(fxC.root, { viewport: VP_WIDE });
    assertShapeAndEnumerability(c, b, 'clean control');

    const tampered = { ...c, nodeCount: c.nodeCount + 1 };
    assert.throws(() => assertShapeAndEnumerability(tampered, b, 'nodeCount mutant'), 'value mutation detected');

    const nonEnum = { ...c };
    Object.defineProperty(nonEnum, 'stylesV2', { value: c.stylesV2, enumerable: false, writable: true, configurable: true });
    assert.throws(() => assertShapeAndEnumerability(nonEnum, b, 'enumerability mutant'), 'enumerability mutation detected');
  } finally {
    rb.dispose();
    rc.dispose();
  }
});
