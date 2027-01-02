/**
 * M1067: differential parity for `getSvgPaintEntry` closure / Set allocation
 * and property-read optimization in `src/air-style/kernel-resolver.mjs`.
 *
 * Compares against a pinned fixed-40-char-sha baseline module loaded from an
 * `out/` mirror directory through `pathToFileURL` (removed in `finally`).
 * Covers export surface parity, real WASM resolver facade parity (including
 * live `parentNode` mutation without snapshot replacement), synthetic snapshot
 * lookups (inline color, parent inheritance, multi-level ancestor, no color
 * anywhere, two-node and multi-node `parentNode` cycles, self-cycle, throwing
 * `parentNode` getters, non-object parents, sparse/null entries, `1e-3` color
 * tolerance boundaries, origin/reset/keyword/length branches), exact getter
 * read sequences for short-circuiting, and lazy `Set` allocation via a counting
 * global `Set` spy.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-style/kernel-resolver.mjs';
import { SGP1_ORIGIN, SGP1_VK, SVG_PAINT_PROP_IDS, sgp1EntryToCss } from '../../src/air-contracts/sgp1-codec.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';

const BASELINE_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const MODULE_REL = 'src/air-style/kernel-resolver.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'out');
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VP = Object.freeze({ width: 1000, height: 800 });

let cachedCoreModule = null;
function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
  }
  return cachedCoreModule;
}

function freshCore() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function readBaselineSource() {
  return execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

let baselineModulePromise = null;
function loadBaselineModule() {
  if (baselineModulePromise !== null) return baselineModulePromise;
  baselineModulePromise = (async () => {
    const source = readBaselineSource();
    mkdirSync(OUT_DIR, { recursive: true });
    const mirrorRoot = path.join(OUT_DIR, `m1067-baseline-mirror-${process.pid}-${Date.now()}`);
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

function extractMethodFunctionSource(sourceText) {
  const startMarker = 'getSvgPaintEntry(node) {';
  const start = sourceText.indexOf(startMarker);
  assert.notEqual(start, -1, 'getSvgPaintEntry method found');
  const endMarker = '\n    },';
  const end = sourceText.indexOf(endMarker, start);
  assert.notEqual(end, -1, 'getSvgPaintEntry method end found');
  const body = sourceText.slice(start + 'getSvgPaintEntry(node)'.length, end + 6);
  return `function getSvgPaintEntry(node) ${body}`;
}

function extractTopLevelFunctionSource(sourceText, name) {
  const startMarker = `function ${name}(`;
  const start = sourceText.indexOf(startMarker);
  assert.notEqual(start, -1, `${name} top-level function found`);
  const end = sourceText.indexOf('\n}\n', start);
  assert.notEqual(end, -1, `${name} end found`);
  return sourceText.slice(start, end + 2);
}

function extractTopLevelConstSource(sourceText, name) {
  const startMarker = `const ${name} = `;
  const start = sourceText.indexOf(startMarker);
  assert.notEqual(start, -1, `${name} top-level const found`);
  const end = sourceText.indexOf('\n};', start);
  assert.notEqual(end, -1, `${name} end found`);
  return sourceText.slice(start, end + 3);
}

function moduleConstSources(sourceText) {
  return ['INITIAL', 'NON_INHERITED', 'KW_CANON'].map((name) => extractTopLevelConstSource(sourceText, name));
}

function evalModuleConsts(sourceText) {
  const code = `${moduleConstSources(sourceText).join('\n')}\nreturn { INITIAL, NON_INHERITED, KW_CANON };`;
  return vm.runInThisContext(`(function() { ${code} })()`);
}

function compileEntryFn(methodFnSource, preludeFnSources = [], constSources = []) {
  const preludeParts = [...constSources, ...preludeFnSources];
  const prelude = preludeParts.length > 0 ? `${preludeParts.join('\n')}\n` : '';
  const factory = vm.runInThisContext(
    `(function(env) { with (env) { return (function() { ${prelude}${methodFnSource}\nreturn getSvgPaintEntry; })(); } })`,
  );
  return (env) => factory(env);
}

const currentSource = readFileSync(path.join(REPO_ROOT, ...MODULE_REL.split('/')), 'utf8');
const baselineSource = readBaselineSource();
const currentMethodSource = extractMethodFunctionSource(currentSource);
const baselineMethodSource = extractMethodFunctionSource(baselineSource);
const currentHelperSources = [extractTopLevelFunctionSource(currentSource, 'svgPaintColorNear')];
const baselineConsts = evalModuleConsts(baselineSource);
const currentConsts = evalModuleConsts(currentSource);

const makeBaselineLookup = compileEntryFn(baselineMethodSource, [], moduleConstSources(baselineSource));
const makeCurrentLookup = compileEntryFn(currentMethodSource, currentHelperSources, moduleConstSources(currentSource));

function makeEnv(sgp1ByNode, snapshotOverride) {
  const map = sgp1ByNode instanceof Map ? sgp1ByNode : new Map(sgp1ByNode || []);
  return {
    state: { snapshot: snapshotOverride === undefined ? { sgp1ByNode: map } : snapshotOverride },
    SGP1_ORIGIN,
    SGP1_VK,
    sgp1EntryToCss,
  };
}

function buildPairEnv(sgp1ByNode, snapshotOverride) {
  return {
    runB: makeBaselineLookup(makeEnv(sgp1ByNode, snapshotOverride)),
    runC: makeCurrentLookup(makeEnv(sgp1ByNode, snapshotOverride)),
  };
}

function assertParity(pair, node, label, expectNonThrow = true) {
  let outB;
  let outC;
  let threwB = null;
  let threwC = null;
  try { outB = pair.runB(node); } catch (e) { threwB = e; }
  try { outC = pair.runC(node); } catch (e) { threwC = e; }
  if (expectNonThrow) {
    assert.equal(threwB, null, `${label}: baseline must not throw (${threwB && threwB.stack})`);
    assert.equal(threwC, null, `${label}: current must not throw (${threwC && threwC.stack})`);
  } else {
    assert.equal(threwC === null, threwB === null, `${label}: throw parity (${threwB && threwB.message} vs ${threwC && threwC.message})`);
    if (threwB !== null) {
      assert.equal(threwC.name, threwB.name, `${label}: error name parity`);
      return { outB: undefined, outC: undefined, threwB };
    }
  }
  assert.deepStrictEqual(outC, outB, `${label}: return value parity`);
  return { outB, outC, threwB: null, threwC: null };
}

function entry(propName, overrides = {}) {
  return {
    propName,
    propId: SVG_PAINT_PROP_IDS[propName] || 0,
    valueKind: SGP1_VK.KEYWORD,
    origin: SGP1_ORIGIN.DIRECT,
    paintKind: 0,
    value: 1,
    ...overrides,
  };
}

function colorEntry(value, overrides = {}) {
  return entry('color', { valueKind: SGP1_VK.COLOR, value, ...overrides });
}

function paintEntry(paintKind, value, propName = 'fill') {
  return entry(propName, { valueKind: SGP1_VK.PAINT, paintKind, value });
}

const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const BLUE = [0, 0, 1, 1];

test('M1067 baseline module loads from out mirror, export surface matches, and closure is hoisted', async () => {
  const base = await loadBaselineModule();
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(base).sort());
  assert.equal(Object.keys(currentMod).length, Object.keys(base).length);
  assert.equal(typeof currentMod.default, 'function', 'default export is a function');
  assert.equal(currentMod.createStyleKernelResolver.length, base.createStyleKernelResolver.length);
  assert.deepStrictEqual(currentConsts, baselineConsts, 'extracted INITIAL/NON_INHERITED/KW_CANON constants match baseline');
  assert.ok(Object.keys(currentConsts.INITIAL).length > 30, 'INITIAL table non-empty');
  assert.ok(currentConsts.NON_INHERITED.opacity === 1 && currentConsts.NON_INHERITED.display === 1);
  assert.equal(currentConsts.KW_CANON.geometricprecision, 'geometricPrecision');

  assert.ok(baselineMethodSource.includes('const sameColor = (a, b) =>'));
  assert.ok(baselineMethodSource.includes('sameColor(col, rowColor)'));
  assert.ok(!currentMethodSource.includes('sameColor'), 'inner sameColor closure removed');
  assert.ok(!currentMethodSource.includes('=>'), 'no arrow closure allocated inside getSvgPaintEntry');
  assert.ok(currentMethodSource.includes('svgPaintColorNear(col, rowColor)'));
  assert.equal((currentSource.match(/function svgPaintColorNear\(a, b\)/g) || []).length, 1);

  const idxGuard = currentMethodSource.indexOf('if (cur && typeof cur === \'object\') {');
  const idxSet = currentMethodSource.indexOf('new Set()');
  assert.ok(idxGuard !== -1 && idxSet > idxGuard, 'Set allocated lazily only inside non-null object parent branch');

  const mirrorLeftovers = readdirSync(OUT_DIR).filter((name) => name.startsWith('m1067-baseline-mirror-'));
  assert.deepEqual(mirrorLeftovers, []);
});

test('M1067 synthetic parent chains, cycles, throwing getters and early exits match baseline', () => {
  const scenarios = [];
  const record = (label, mapEntries, nodes, snapshotOverride) => {
    scenarios.push({ label, mapEntries, nodes, snapshotOverride });
  };

  const ownColor = { tagName: 'rect', parentNode: { tagName: 'g', parentNode: null } };
  const parentOnly = { tagName: 'g', parentNode: null };
  const childOfParentOnly = { tagName: 'path', parentNode: parentOnly };
  const gp = { tagName: 'g', parentNode: null };
  const p2 = { tagName: 'g', parentNode: gp };
  const leafDeep = { tagName: 'circle', parentNode: p2 };
  const lonely = { tagName: 'path', parentNode: null };
  const noColorChainRoot = { tagName: 'svg', parentNode: null };
  const noColorMid = { tagName: 'g', parentNode: noColorChainRoot };
  const noColorLeaf = { tagName: 'ellipse', parentNode: noColorMid };

  const cycA = { tagName: 'g', parentNode: null };
  const cycB = { tagName: 'g', parentNode: null };
  cycA.parentNode = cycB;
  cycB.parentNode = cycA;
  const cycLeafA = { tagName: 'rect', parentNode: cycA };

  const selfCyc = { tagName: 'g', parentNode: null };
  selfCyc.parentNode = selfCyc;

  const triA = { tagName: 'g', parentNode: null };
  const triB = { tagName: 'g', parentNode: null };
  const triC = { tagName: 'g', parentNode: null };
  triA.parentNode = triB;
  triB.parentNode = triC;
  triC.parentNode = triA;

  const throwRoot = { tagName: 'g' };
  Object.defineProperty(throwRoot, 'parentNode', {
    get() { throw new Error('parent getter boom root'); },
  });
  const throwMidParent = { tagName: 'g', parentNode: null };
  Object.defineProperty(throwMidParent, 'parentNode', {
    get() { throw new Error('parent getter boom mid'); },
  });
  const throwMidChild = { tagName: 'path', parentNode: throwMidParent };
  const parentReadsLog = [];
  const spyParent = { tagName: 'g', get parentNode() { parentReadsLog.push('gp'); return null; } };
  const spyLeaf = { tagName: 'rect', get parentNode() { parentReadsLog.push('leaf'); return spyParent; } };

  const notObjParent = { tagName: 'rect', parentNode: 42 };
  const strParent = { tagName: 'rect', parentNode: 'not-a-node' };
  const fnParent = { tagName: 'rect', parentNode: () => null };
  const nullProtoObj = Object.create(null);

  const nullEntryRowNode = { tagName: 'g', parentNode: parentOnly };
  const primitiveEntriesNode = { tagName: 'g', parentNode: null };
  const badColorValueNode = { tagName: 'g', parentNode: parentOnly };
  const wrongKindColorNode = { tagName: 'g', parentNode: parentOnly };
  const onlyColorNode = { tagName: 'g', parentNode: null };
  const onlyNoneNode = { tagName: 'g', parentNode: null };
  const nonArrayRowNode = { tagName: 'g', parentNode: null };
  const objectRowWithLengthNode = { tagName: 'g', parentNode: null, 0: colorEntry(RED) };

  record('null/empty/missing snapshot guards', [], [ownColor, null, undefined, 0, 'x', true, () => {}], null);
  record('snapshot without sgp1ByNode', [], [ownColor], { sgp1ByNode: null });
  record('missing node row and empty row', [
    [ownColor, []],
  ], [ownColor, childOfParentOnly, nullProtoObj], undefined);

  const baseMap = new Map([
    [ownColor, [colorEntry(RED), paintEntry(1, { color: RED }, 'fill'), paintEntry(1, { color: [1, 0, 0.0005, 1] }, 'stroke')]],
    [parentOnly, [colorEntry(GREEN), paintEntry(1, { color: GREEN }, 'fill')]],
    [childOfParentOnly, [paintEntry(1, { color: GREEN }, 'fill'), paintEntry(1, { color: [0, 1 - 0.0009, 0], }, 'stroke')]],
    [gp, [colorEntry(BLUE), entry('opacity', { valueKind: SGP1_VK.OPACITY, value: 0.75 })]],
    [p2, [entry('fill-opacity', { valueKind: SGP1_VK.OPACITY, value: 0.5 })]],
    [leafDeep, [paintEntry(1, { color: BLUE }, 'fill'), paintEntry(1, { color: [0, 0, 1.000999, 1] }, 'stroke')]],
    [lonely, [paintEntry(1, { color: RED }, 'fill'), entry('stroke-width', { valueKind: SGP1_VK.LENGTH, value: { unit: 1, value: 5 } })]],
    [noColorChainRoot, [paintEntry(2, { url: 'https://example.com/g.svg#grad', color: [0, 0, 0, 1] }, 'fill'), paintEntry(2, { url: '#local', color: [0, 0, 0, 1] }, 'stroke'), paintEntry(2, { url: 'https://example.com/g.svg#grad', color: [0.5, 0, 0, 1] }, 'fill')]],
    [noColorMid, [entry('visibility', { valueKind: SGP1_VK.KEYWORD, propId: SVG_PAINT_PROP_IDS.visibility, value: 2 })]],
    [noColorLeaf, [entry('shape-rendering', { valueKind: SGP1_VK.KEYWORD, value: 4 }), entry('color-interpolation', { valueKind: SGP1_VK.KEYWORD, value: 2 }), entry('stroke-width', { valueKind: SGP1_VK.LENGTH, value: { unit: 1, value: 0 } }), entry('opacity', { origin: SGP1_ORIGIN.UNSET_INHERITED, valueKind: SGP1_VK.OPACITY, value: 0.6 }), entry('fill-opacity', { origin: SGP1_ORIGIN.UNSET_INHERITED, valueKind: SGP1_VK.OPACITY, value: 0.6 })]],
    [cycA, [paintEntry(1, { color: RED }, 'fill')]],
    [cycB, [entry('stroke-opacity', { valueKind: SGP1_VK.OPACITY, value: 0.25 })]],
    [cycLeafA, [paintEntry(1, { color: [1, 0.000999, 0] }, 'fill')]],
    [selfCyc, [entry('display', { origin: SGP1_ORIGIN.RESET_INHERIT, valueKind: SGP1_VK.KEYWORD, propId: 30, value: 2 })]],
    [triA, [paintEntry(1, { color: BLUE }, 'stroke')]],
    [triB, []],
    [triC, []],
    [throwRoot, [paintEntry(1, { color: RED }, 'fill')]],
    [throwMidParent, [colorEntry(BLUE), paintEntry(1, { color: BLUE }, 'stroke')]],
    [throwMidChild, [paintEntry(1, { color: BLUE }, 'fill')]],
    [spyParent, [colorEntry(GREEN)]],
    [spyLeaf, [paintEntry(1, { color: GREEN }, 'fill')]],
    [notObjParent, [paintEntry(1, { color: RED }, 'fill')]],
    [strParent, [paintEntry(1, { color: RED }, 'fill')]],
    [fnParent, [paintEntry(1, { color: RED }, 'fill')]],
    [nullProtoObj, [colorEntry(RED), paintEntry(1, { color: RED }, 'fill')]],
    [nullEntryRowNode, [null, undefined, 0, false, 'str', colorEntry(null), colorEntry(GREEN)]],
    [primitiveEntriesNode, [null, undefined, 'x', entry('fill', { valueKind: SGP1_VK.NONE })]],
    [badColorValueNode, [colorEntry('not-an-array'), colorEntry(null), colorEntry({ 0: 1 }), paintEntry(1, { color: RED }, 'fill')]],
    [wrongKindColorNode, [colorEntry(RED, { valueKind: SGP1_VK.PAINT }), paintEntry(1, { color: GREEN }, 'fill')]],
    [onlyColorNode, [colorEntry(RED)]],
    [onlyNoneNode, [entry('fill', { valueKind: SGP1_VK.NONE }), entry('color', { valueKind: SGP1_VK.NONE })]],
    [nonArrayRowNode, { 0: colorEntry(RED), length: 1 }],
    [objectRowWithLengthNode, { length: 0 }],
  ]);

  const triCWithColor = new Map(baseMap);
  triCWithColor.set(triC, [colorEntry(BLUE)]);

  record('rich mixed rows and inheritance chains', baseMap, [
    ownColor, childOfParentOnly, leafDeep, lonely, noColorLeaf, noColorMid,
    cycA, cycB, cycLeafA, selfCyc, triA, triB, triC, throwRoot, throwMidChild,
    notObjParent, strParent, fnParent, nullProtoObj, nullEntryRowNode,
    primitiveEntriesNode, badColorValueNode, wrongKindColorNode, onlyColorNode,
    onlyNoneNode, nonArrayRowNode, objectRowWithLengthNode,
    { tagName: 'unmapped', parentNode: parentOnly },
  ]);
  record('3-node cycle with color on third node', triCWithColor, [triA, triB, triC]);
  record('map without sgp1 rows for ancestors', new Map([[childOfParentOnly, [paintEntry(1, { color: GREEN }, 'fill')]]]), [childOfParentOnly, ownColor, parentOnly, gp, p2, leafDeep, lonely, noColorLeaf, noColorMid, cycA, cycB, cycLeafA, selfCyc, triA, triB, triC, throwRoot, throwMidChild, nullProtoObj, nullEntryRowNode, primitiveEntriesNode, badColorValueNode, wrongKindColorNode, onlyColorNode, onlyNoneNode, nonArrayRowNode]);

  let checked = 0;
  for (const sc of scenarios) {
    const pair = buildPairEnv(sc.mapEntries, sc.snapshotOverride);
    const expectNonThrow = sc.snapshotOverride !== null;
    for (const n of sc.nodes) {
      const { outB, outC } = assertParity(pair, n, `${sc.label} / ${n && n.tagName}`, expectNonThrow);
      if (expectNonThrow && outB !== null) {
        assert.notEqual(outC.effective, outB.effective, 'fresh effective Map per call');
        assert.equal(Object.getPrototypeOf(outC.resets), Object.prototype);
      }
      checked += 1;
    }
    parentReadsLog.length = 0;
    for (const n of sc.nodes) { try { pair.runB(n); } catch {} }
    const logB = parentReadsLog.slice();
    parentReadsLog.length = 0;
    for (const n of sc.nodes) { try { pair.runC(n); } catch {} }
    const logC = parentReadsLog.slice();
    assert.deepStrictEqual(logC, logB, `${sc.label}: parentNode getter read sequence matches baseline`);
  }
  assert.ok(checked >= 60, `exercised ${checked} node lookups`);

  const richPair = buildPairEnv(baseMap);
  const selfOut = assertParity(richPair, selfCyc, 'selfCyc RESET_INHERIT display').outB;
  assert.deepEqual(selfOut.inheritResets, ['display'], 'RESET_INHERIT on display populates inheritResets');
  assert.equal(selfOut.resets.display, 'inline', 'INITIAL.display = inline applied');
  const leafOut = assertParity(richPair, noColorLeaf, 'noColorLeaf KW_CANON keywords').outB;
  assert.equal(leafOut.effective.get('shape-rendering'), 'geometricPrecision', 'KW_CANON canonicalizes geometricprecision');
  assert.equal(leafOut.effective.get('color-interpolation'), 'sRGB', 'KW_CANON canonicalizes srgb');
  assert.equal(leafOut.effective.get('stroke-width'), '0', 'zero length stays 0 without px');
  assert.equal(leafOut.resets.opacity, '1', 'UNSET_INHERITED on NON_INHERITED opacity resets to INITIAL.opacity 1');
  assert.ok(leafOut.inheritResets.includes('fill-opacity'), 'UNSET_INHERITED on non-NON_INHERITED fill-opacity treated inherit-like');
  const ownOut = assertParity(richPair, ownColor, 'ownColor inline currentColor').outB;
  assert.equal(ownOut.effective.get('fill'), 'currentColor');
});

test('M1067 current-color tolerance 1e-3 boundary and channel/coercion edges match baseline', () => {
  const parent = { tagName: 'g', parentNode: null };
  const baseColor = [0.2, 0.4, 0.6, 1];
  const deltas = [
    0, 0.0005, -0.0005, 0.000999, -0.000999, 0.0009999, -0.0009999,
    0.001, -0.001, 0.0010001, -0.0010001, 0.0011, -0.0011,
  ];
  const candidates = [];
  for (const d of deltas) {
    candidates.push([baseColor[0] + d, baseColor[1], baseColor[2], 1]);
    candidates.push([baseColor[0], baseColor[1] + d, baseColor[2], 1]);
    candidates.push([baseColor[0], baseColor[1], baseColor[2] + d, 1]);
    candidates.push(['' + (baseColor[0] + d), String(baseColor[1]), String(baseColor[2]), 1]);
  }
  candidates.push(
    [0.2, 0.4], [0.2], [], null, undefined, '0.2,0.4,0.6', { 0: 0.2, 1: 0.4, 2: 0.6, length: 3 },
    [NaN, 0.4, 0.6, 1], [0.2, NaN, 0.6, 1], [0.2, 0.4, NaN, 1], [Infinity, 0.4, 0.6, 1],
    [0.2 + 1e-3 - 1e-3, 0.4, 0.6, 1], [0.2 - 0.1 + 0.1005, 0.4, 0.6, 1],
  );
  const nodes = [];
  const map = new Map([[parent, [colorEntry(baseColor)]]]);
  for (let i = 0; i < candidates.length; i += 1) {
    const n = { tagName: 'path', parentNode: parent, idx: i, kind: 'inherited' };
    nodes.push(n);
    map.set(n, [
      paintEntry(1, { color: candidates[i] }, 'fill'),
      paintEntry(1, { color: candidates[i] }, 'stroke'),
      colorEntry('non-array-color-skip', { valueKind: SGP1_VK.COLOR }),
      colorEntry([0.9, 0.8, 0.7, 1], { valueKind: SGP1_VK.PAINT }),
      entry('shape-rendering', { valueKind: SGP1_VK.KEYWORD, value: 4 }),
      entry('pointer-events', { valueKind: SGP1_VK.KEYWORD, propId: SVG_PAINT_PROP_IDS['pointer-events'], value: 3 }),
      entry('clip-rule', { origin: SGP1_ORIGIN.INHERITED_ONLY }),
      entry('opacity', { origin: SGP1_ORIGIN.UNSET_INHERITED, valueKind: SGP1_VK.OPACITY, value: 0.4 }),
      entry('stroke-width', { origin: SGP1_ORIGIN.RESET_INITIAL, valueKind: SGP1_VK.LENGTH, value: { unit: 1, value: 3 } }),
      entry('stroke-linecap', { origin: SGP1_ORIGIN.RESET_INHERIT_NO_ANCESTOR, valueKind: SGP1_VK.KEYWORD, propId: SVG_PAINT_PROP_IDS['stroke-linecap'], value: 1 }),
      entry('overflow', { origin: SGP1_ORIGIN.UNSET_NON_INHERITED, valueKind: SGP1_VK.KEYWORD, propId: SVG_PAINT_PROP_IDS.overflow, value: 2 }),
    ]);
  }
  const inlineNodes = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const n = { tagName: 'g', parentNode: parent, idx: i, kind: 'inline' };
    inlineNodes.push(n);
    map.set(n, [
      colorEntry(baseColor, { origin: SGP1_ORIGIN.DIRECT }),
      paintEntry(1, { color: candidates[i] }, 'fill'),
      paintEntry(1, { color: candidates[i] }, 'stroke'),
      paintEntry(3, null, 'flood-color'),
      paintEntry(4, undefined, 'lighting-color'),
      paintEntry(2, { url: '#g' }, 'marker-start'),
    ]);
  }

  const pair = buildPairEnv(map);
  const nearCandidateIdx = 4;
  const farCandidateIdx = 12 * 4;
  assert.ok(Math.abs(candidates[nearCandidateIdx][0] - baseColor[0]) < 1e-3 && Math.abs(candidates[nearCandidateIdx][0] - baseColor[0]) > 0);
  assert.ok(Math.abs(candidates[farCandidateIdx][0] - baseColor[0]) > 1e-3);
  for (const n of [...nodes, ...inlineNodes]) {
    const { outB, outC } = assertParity(pair, n, `tolerance case ${n.kind}:${n.idx}`, true);
    assert.ok(outB !== null && outC !== null, `tolerance case ${n.kind}:${n.idx} produces non-null entry`);
    const fillB = outB.effective.get('fill');
    const strokeB = outB.effective.get('stroke');
    assert.equal(typeof fillB, 'string');
    assert.equal(strokeB, fillB, 'fill and stroke compare the same candidate against fixed baseColor');
    if (n.idx === nearCandidateIdx) {
      assert.equal(fillB, 'currentColor', `near 1e-3 boundary candidate (${n.kind}) maps fill to currentColor`);
    } else if (n.idx === farCandidateIdx) {
      assert.notEqual(fillB, 'currentColor', `far candidate (${n.kind}) must not map fill to currentColor`);
      assert.match(fillB, /^#|^rgba\(/);
    }
  }
  for (let idx = 0; idx < 28; idx += 1) {
    const out = pair.runB(nodes[idx]);
    assert.equal(out.effective.get('fill'), 'currentColor', `within-1e-3 candidate index ${idx} is currentColor`);
  }
  for (let idx = 28; idx < 56; idx += 1) {
    const out = pair.runB(nodes[idx]);
    assert.notEqual(out.effective.get('fill'), 'currentColor', `outside-1e-3 candidate index ${idx} stays hex`);
  }
});

test('M1067 parentNode getter throw positions and Set lazy allocation match baseline', () => {
  const parentB = { tagName: 'g', parentNode: null };
  const child = { tagName: 'path', parentNode: parentB };
  const map = new Map([
    [parentB, [colorEntry(GREEN), paintEntry(1, { color: GREEN }, 'fill')]],
    [child, [paintEntry(1, { color: GREEN }, 'fill')]],
  ]);

  const realSet = globalThis.Set;
  let setAllocs = 0;
  class CountingSet extends realSet {
    constructor(iterable) {
      super(iterable);
      setAllocs += 1;
    }
  }
  const makeCountingPair = (sgp1ByNode) => ({
    runB: makeBaselineLookup({ ...makeEnv(sgp1ByNode), Set: CountingSet }),
    runC: makeCurrentLookup({ ...makeEnv(sgp1ByNode), Set: CountingSet }),
  });

  const inlineNode = { tagName: 'rect', parentNode: parentB };
  const inlineMap = new Map(map);
  inlineMap.set(inlineNode, [colorEntry(RED), paintEntry(1, { color: RED }, 'fill')]);
  const pairInline = makeCountingPair(inlineMap);

  setAllocs = 0;
  const inlineB = pairInline.runB(inlineNode);
  const setAfterInlineB = setAllocs;

  setAllocs = 0;
  const inlineC = pairInline.runC(inlineNode);
  const setAfterInlineC = setAllocs;
  assert.deepStrictEqual(inlineC, inlineB);
  assert.equal(setAfterInlineB, 0, 'baseline already skips Set when row has inline color');
  assert.equal(setAfterInlineC, 0, 'current allocates zero Set when row has inline color');

  const orphanRow = [paintEntry(1, { color: RED }, 'fill')];
  const orphanA = { tagName: 'orphan', parentNode: null };
  const orphanB = { tagName: 'orphan', parentNode: null };
  const primA = { tagName: 'prim-parent', parentNode: 123 };
  const primB = { tagName: 'prim-parent', parentNode: 123 };
  const orphanMap = new Map([[orphanA, orphanRow], [orphanB, orphanRow], [primA, orphanRow], [primB, orphanRow]]);
  const pair = makeCountingPair(orphanMap);

  setAllocs = 0;
  const orphC = pair.runC(orphanA);
  assert.equal(setAllocs, 0, 'current allocates zero Set for null parent with non-color row');
  setAllocs = 0;
  assert.deepStrictEqual(orphC, pair.runB(orphanB));
  assert.equal(setAllocs, 1, 'baseline allocates one Set for null parent with non-color row');

  setAllocs = 0;
  const primC = pair.runC(primA);
  assert.equal(setAllocs, 0, 'current allocates zero Set for non-object parent');
  setAllocs = 0;
  assert.deepStrictEqual(primC, pair.runB(primB));
  assert.equal(setAllocs, 1, 'baseline allocates one Set for non-object parent');

  const pairChild = makeCountingPair(map);

  setAllocs = 0;
  assert.deepStrictEqual(pairChild.runB(child), pairChild.runC(child));
  assert.equal(setAllocs, 2, 'both baseline and current allocate Set when walking a non-null parent chain');

  const throwFirst = {};
  Object.defineProperty(throwFirst, 'parentNode', { get() { throw new RangeError('boom-first'); } });
  const m1 = new Map([[throwFirst, [paintEntry(1, { color: RED }, 'fill')]]]);
  assertParity(buildPairEnv(m1), throwFirst, 'initial parentNode getter throws', true);

  const ancestorThrow = {};
  Object.defineProperty(ancestorThrow, 'parentNode', { get() { throw new RangeError('boom-ancestor'); } });
  const childOfThrow = { tagName: 'g', parentNode: ancestorThrow };
  const m2 = new Map([
    [childOfThrow, [paintEntry(1, { color: RED }, 'fill')]],
    [ancestorThrow, [paintEntry(1, { color: RED }, 'stroke')]],
  ]);
  assertParity(buildPairEnv(m2), childOfThrow, 'ancestor parentNode getter throws after row scan', true);
});

test('M1067 entry short-circuit getter read counts and parentNode read counts match baseline', () => {
  const valueReads = [];
  const log = [];
  function spyEntry(props, tag) {
    const target = { ...props };
    return new Proxy(target, {
      get(t, key, receiver) {
        if (key === 'propName' || key === 'valueKind' || key === 'value') {
          log.push(`${tag}.${String(key)}`);
          if (key === 'value') valueReads.push(tag);
        }
        return Reflect.get(t, key, receiver);
      },
    });
  }

  const parent = { tagName: 'g' };
  let parentReads = 0;
  Object.defineProperty(parent, 'parentNode', {
    get() { parentReads += 1; return null; },
  });
  const child = { tagName: 'path' };
  Object.defineProperty(child, 'parentNode', {
    get() { parentReads += 1; return parent; },
  });

  const row = [
    spyEntry(entry('fill', { valueKind: SGP1_VK.OPACITY, value: 0.5 }), 'e0'),
    spyEntry(colorEntry('bad-value'), 'e1'),
    spyEntry(colorEntry([1, 0, 0, 1], { valueKind: SGP1_VK.PAINT }), 'e2'),
    null,
    spyEntry(colorEntry([0, 0, 1, 1]), 'e3'),
    spyEntry(colorEntry([0, 1, 0, 1]), 'e4-after-winner'),
  ];

  const parentRow = [
    spyEntry(entry('opacity', { valueKind: SGP1_VK.OPACITY, value: 0.5 }), 'p0'),
    spyEntry(entry('display', { origin: SGP1_ORIGIN.RESET_INHERIT, valueKind: SGP1_VK.KEYWORD, propId: 30, value: 2 }), 'p1'),
    spyEntry(entry('text-rendering', { valueKind: SGP1_VK.KEYWORD, value: 2 }), 'p2'),
    spyEntry(entry('overflow', { origin: SGP1_ORIGIN.UNSET_NON_INHERITED, valueKind: SGP1_VK.KEYWORD, propId: 31, value: 2 }), 'p3'),
  ];

  const map = new Map([[child, row], [parent, parentRow]]);
  const pairB = buildPairEnv(map);
  log.length = 0; valueReads.length = 0; parentReads = 0;
  const b = pairB.runB(child);
  const bLog = log.slice();
  const bValueReads = valueReads.slice();
  const bParentReads = parentReads;

  log.length = 0; valueReads.length = 0; parentReads = 0;
  const bParentOnly = pairB.runB(parent);
  const bParentLog = log.slice();

  const pairC = buildPairEnv(map);
  log.length = 0; valueReads.length = 0; parentReads = 0;
  const c = pairC.runC(child);
  const cLog = log.slice();
  const cValueReads = valueReads.slice();
  const cParentReads = parentReads;

  log.length = 0; valueReads.length = 0; parentReads = 0;
  const cParentOnly = pairC.runC(parent);
  const cParentLog = log.slice();

  assert.deepStrictEqual(c, b);
  assert.deepStrictEqual(cParentOnly, bParentOnly);
  assert.equal(cParentOnly.resets.display, 'inline', 'RESET_INHERIT display uses INITIAL.display via NON_INHERITED false');
  assert.ok(cParentOnly.inheritResets.includes('display'));
  assert.equal(cParentOnly.resets.overflow, 'visible', 'UNSET_NON_INHERITED on NON_INHERITED overflow resets to INITIAL.overflow visible');
  assert.equal(cParentOnly.effective.get('overflow'), 'visible');
  assert.equal(cParentOnly.effective.get('text-rendering'), 'optimizeSpeed', 'KW_CANON maps optimizespeed -> optimizeSpeed');
  assert.deepStrictEqual(cParentLog, bParentLog, 'parent row read order matches baseline');
  const expectedCLog = bLog.slice();
  const dupIdx = expectedCLog.findIndex((x, i) => x === 'e3.value' && expectedCLog[i - 1] === 'e3.value');
  assert.ok(dupIdx > -1, 'baseline read winning color value twice during scan');
  expectedCLog.splice(dupIdx, 1);
  assert.deepStrictEqual(cLog, expectedCLog, 'propName/valueKind/value short-circuit read order matches baseline apart from deduped winning value read');
  assert.ok(cLog.indexOf('e4-after-winner.propName') > cLog.indexOf('e0.valueKind'), 'later entries scanned only by main effective loop');
  assert.equal(cParentReads, bParentReads, 'parentNode getter read count matches baseline');
  assert.equal(cValueReads.filter((t) => t === 'e1').length, bValueReads.filter((t) => t === 'e1').length);
  assert.equal(cValueReads.filter((t) => t === 'e3').length, bValueReads.filter((t) => t === 'e3').length - 1, 'winning color value read once less in scan');
  assert.equal(cParentReads, 0, 'inline row color skips parentNode reads entirely');
  assert.equal(bParentReads, 0, 'baseline also skips parentNode reads when inline color found');
});

const REAL_RULES = [
  { selector: 'svg', declarations: { color: '#204060', fill: 'currentColor', stroke: '#112233' } },
  { selector: '.inherits', declarations: { fill: 'currentColor' } },
  { selector: '.own', declarations: { color: 'rgb(10, 20, 30)', fill: 'currentColor', stroke: 'currentColor' } },
  { selector: '.grp', declarations: { color: '#abcdef', fill: 'none', opacity: '0.8' } },
  { selector: '.deep', declarations: { stroke: 'currentColor', 'fill-opacity': '0.5' } },
  { selector: '.plain', declarations: { 'stroke-width': '2px', visibility: 'hidden' } },
  { selector: '.solid-near', declarations: { color: 'rgb(32, 64, 96)', fill: 'rgb(32.1, 64, 96)', stroke: 'rgb(32.15, 64.05, 96)' } },
  { selector: '.solid-out', declarations: { color: 'rgb(32, 64, 96)', fill: 'rgb(32.5, 64, 96)', stroke: '#204061' } },
  { selector: '.exact-hex', declarations: { color: '#336699', fill: '#336699', stroke: '#33669a' } },
  { selector: '.named-upper', declarations: { color: 'RED', fill: 'red', stroke: 'BLUE' } },
  { selector: '.rgb-upper', declarations: { color: 'RGB(10, 20, 30)', fill: 'rgb(10, 20, 30)', stroke: '#0A141E' } },
  { selector: '.hex-upper', declarations: { color: '#ABCDEF', fill: '#ABCDEF', stroke: '#abcdeg' } },
  { selector: '.url-none', declarations: { color: '#112233', fill: 'url(#grad)', stroke: 'none' } },
  { selector: '.inherit-solid', declarations: { fill: '#204060', stroke: '#204060' } },
];

test('M1067 real WASM resolver facade getSvgPaintEntry parity including live parentNode edits', async () => {
  const base = await loadBaselineModule();
  const makeR = (mod) => mod.createStyleKernelResolver({
    core: freshCore(),
    precompiledRules: encodeKernelRules(REAL_RULES),
    allowNodeErrors: true,
  });
  const rB = makeR(base);
  const rC = makeR(currentMod);

  function buildDom() {
    const leaf = el('circle', { className: 'deep' });
    const mid = el('g', { className: 'plain' });
    const grp = el('g', { className: 'grp', children: [mid, leaf] });
    const own = el('path', { className: 'own' });
    const inh = el('rect', { className: 'inherits', children: [el('rect', { className: 'deep' })] });
    const solidNear = el('path', { className: 'solid-near' });
    const solidOut = el('path', { className: 'solid-out' });
    const exactHex = el('path', { className: 'exact-hex' });
    const namedUpper = el('path', { className: 'named-upper' });
    const rgbUpper = el('path', { className: 'rgb-upper' });
    const hexUpper = el('path', { className: 'hex-upper' });
    const urlNone = el('path', { className: 'url-none' });
    const inheritSolid = el('rect', { className: 'inherit-solid', parentNode: null });
    const rootSvg = el('svg', { children: [own, inh, grp, solidNear, solidOut, exactHex, namedUpper, rgbUpper, hexUpper, urlNone] });
    const root = doc([rootSvg]);
    rootSvg.childNodes.push(inheritSolid);
    inheritSolid.parentNode = rootSvg;
    return {
      root,
      nodes: [rootSvg, own, inh, grp, mid, leaf, ...inh.childNodes, solidNear, solidOut, exactHex, namedUpper, rgbUpper, hexUpper, urlNone, inheritSolid],
      solidNear,
      solidOut,
      exactHex,
      namedUpper,
      rgbUpper,
      hexUpper,
      urlNone,
      inheritSolid,
    };
  }

  const domB = buildDom();
  const domC = buildDom();
  try {
    rB.resolveTree(domB.root, { viewport: VP });
    rC.resolveTree(domC.root, { viewport: VP });
    assert.equal(rC.getSvgPaintEntry.length, rB.getSvgPaintEntry.length);
    for (let i = 0; i < domB.nodes.length; i += 1) {
      assert.deepStrictEqual(rC.getSvgPaintEntry(domC.nodes[i]), rB.getSvgPaintEntry(domB.nodes[i]), `initial node ${i}`);
    }

    const nearEntry = rB.getSvgPaintEntry(domB.solidNear);
    assert.ok(nearEntry !== null);
    assert.equal(nearEntry.effective.get('fill'), 'currentColor', 'rgb(32.1,64,96) within 1e-3 of color rgb(32,64,96) maps fill to currentColor');
    assert.equal(nearEntry.effective.get('stroke'), 'currentColor', 'near stroke also maps to currentColor');

    const outEntry = rB.getSvgPaintEntry(domB.solidOut);
    assert.ok(outEntry !== null);
    assert.notEqual(outEntry.effective.get('fill'), 'currentColor', 'rgb(32.5,64,96) outside 1e-3 of color stays hex');
    assert.notEqual(outEntry.effective.get('stroke'), 'currentColor', '#204061 (b=97 vs 96) outside 1e-3 of #204060 stays hex');
    assert.notEqual(outEntry.effective.get('fill'), outEntry.effective.get('stroke'));

    assert.equal(rB.getSvgPaintEntry(domB.exactHex).effective.get('fill'), 'currentColor');
    assert.notEqual(rB.getSvgPaintEntry(domB.exactHex).effective.get('stroke'), 'currentColor');
    assert.equal(rB.getSvgPaintEntry(domB.namedUpper).effective.get('fill'), 'currentColor', 'named color RED/red matches currentColor');
    assert.notEqual(rB.getSvgPaintEntry(domB.namedUpper).effective.get('stroke'), 'currentColor');
    assert.equal(rB.getSvgPaintEntry(domB.rgbUpper).effective.get('fill'), 'currentColor', 'uppercase RGB() color input matches');
    assert.equal(rB.getSvgPaintEntry(domB.hexUpper).effective.get('fill'), 'currentColor', 'uppercase hex #ABCDEF matches lowercase fill');
    assert.equal(rB.getSvgPaintEntry(domB.urlNone).effective.get('fill'), 'url(#grad)', 'url(#grad) stays url ref');
    assert.equal(rB.getSvgPaintEntry(domB.urlNone).effective.get('stroke'), 'none', 'none paint stays none');
    const inheritSolidEntry = rB.getSvgPaintEntry(domB.inheritSolid);
    assert.ok(inheritSolidEntry !== null && inheritSolidEntry.effective.get('fill') === 'currentColor', 'inherited color from svg matches solid fill');

    // Re-parent nodes WITHOUT re-resolving: state.snapshot stays the same object,
    // proving lookup never relies on stale parent-chain caching.
    const cChild = domC.nodes[1];
    const bChild = domB.nodes[1];
    for (const targetIdx of [3, 2, 0]) {
      cChild.parentNode = domC.nodes[targetIdx];
      bChild.parentNode = domB.nodes[targetIdx];
      assert.deepStrictEqual(rC.getSvgPaintEntry(cChild), rB.getSvgPaintEntry(bChild), `reparent to ${targetIdx}`);
    }

    const savedCSolid = domC.solidNear.parentNode;
    const savedBSolid = domB.solidNear.parentNode;
    domC.solidNear.parentNode = domC.inheritSolid;
    domB.solidNear.parentNode = domB.inheritSolid;
    assert.deepStrictEqual(rC.getSvgPaintEntry(domC.solidNear), rB.getSvgPaintEntry(domB.solidNear), 'reparented solid-near still compares against its own inline color');
    domC.solidNear.parentNode = savedCSolid;
    domB.solidNear.parentNode = savedBSolid;

    const cycA = domC.nodes[3];
    const cycB = domC.nodes[4];
    const bCycA = domB.nodes[3];
    const bCycB = domB.nodes[4];
    const savedCA = cycA.parentNode;
    const savedCB = cycB.parentNode;
    const savedBA = bCycA.parentNode;
    const savedBB = bCycB.parentNode;
    cycA.parentNode = cycB;
    cycB.parentNode = cycA;
    bCycA.parentNode = bCycB;
    bCycB.parentNode = bCycA;
    assert.deepStrictEqual(rC.getSvgPaintEntry(cycA), rB.getSvgPaintEntry(bCycA));
    assert.deepStrictEqual(rC.getSvgPaintEntry(cycB), rB.getSvgPaintEntry(bCycB));
    cycA.parentNode = savedCA;
    cycB.parentNode = savedCB;
    bCycA.parentNode = savedBA;
    bCycB.parentNode = savedBB;

    assert.equal(rC.getSvgPaintEntry(null), null);
    assert.equal(rC.getSvgPaintEntry({ parentNode: null }), null);
  } finally {
    rB.dispose();
    rC.dispose();
  }
});
