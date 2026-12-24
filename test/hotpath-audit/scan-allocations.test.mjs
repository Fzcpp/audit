import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ALLOCATION_WEIGHTS,
  LOOP_DEPTH_WEIGHT_BASE,
  scanSource,
  scanHotpathAllocations,
  collectTargetFiles,
  DEFAULT_TARGETS,
} from '../../tools/hotpath-audit/scan-allocations.mjs';

function findFn(result, nameOrQualified) {
  const found = result.functions.find((f) => f.qualifiedName === nameOrQualified || f.name === nameOrQualified);
  assert.ok(found, `expected function ${nameOrQualified} in ${result.functions.map((f) => f.qualifiedName).join(', ')}`);
  return found;
}

test('lexical scanner ignores comments, string literals, template text and regex literals', () => {
  const source = [
    'export function clean() {',
    '  // JSON.stringify({ fake: 1 }); [1, 2].map(x => x); new Foo();',
    '  /* for (const x of y) { ... } Object.keys(z) */',
    '  const s1 = "const obj = { a: 1 }; arr.map(fn); JSON.stringify(x);";',
    "  const s2 = '... [1] .filter(f)';",
    '  const tpl = `plain template text { notObj: 1 } .map(x) JSON.stringify(x) ...`;',
    '  const re1 = /\\{.*\\}|\\.map\\(|JSON\\.stringify\\(/g;',
    '  const re2 = /[a-z\\/]+\\/[0-9]/gi;',
    '  const div = 120 / 4 / 3;',
    '  if (div > 0) { return s1.length + s2.length + tpl.length + re1.source.length + re2.source.length; }',
    '  return 0;',
    '}',
  ].join('\n');

  const result = scanSource(source, { relPath: 'fake/clean.mjs' });
  const fn = findFn(result, 'clean');
  const types = Object.keys(fn.countsByType).sort();
  assert.deepEqual(types, ['template-string'], `unexpected allocation types: ${JSON.stringify(fn.countsByType)}`);
  assert.equal(fn.countsByType['template-string'], 1);
});

test('template ${...} expressions are scanned recursively including nested templates and division inside', () => {
  const source = [
    'export function templateHot(items, a, b) {',
    '  return `outer ${ items.map(item => `inner ${ JSON.stringify({ id: item.id, ratio: a / b }) }`) } end`;',
    '}',
  ].join('\n');
  const result = scanSource(source, { relPath: 'fake/tpl.mjs' });
  const fn = findFn(result, 'templateHot');
  assert.equal(fn.countsByType['template-string'], 1, 'outer template counted on outer function');
  assert.equal(fn.countsByType['array-method'], 1, '.map inside ${} is code and is counted');
  assert.equal(fn.countsByType['json-stringify'], undefined, 'nested template belongs to inner arrow function, not outer');
  assert.equal(fn.countsByType['object-literal'], undefined);

  const inner = result.functions.find((f) => f.kind === 'arrow');
  assert.ok(inner, 'nested arrow callback detected');
  assert.equal(inner.countsByType['template-string'], 1);
  assert.equal(inner.countsByType['json-stringify'], 1);
  assert.equal(inner.countsByType['object-literal'], 1);
  assert.equal(inner.countsByType['string-concat'], undefined, 'division a / b must not be string concat');
});

test('object literal vs block statement vs destructuring and param defaults vs new TypedArray classification', () => {
  const source = [
    'export function classify(opts = { factor: 1 }, buf = new ArrayBuffer(16)) {',
    '  const { factor, ...rest } = opts;',
    '  let out = [1, 2, 3];',
    '  if (factor > 0) { out = [out[0]]; }',
    '  const dv = new DataView(buf);',
    '  const f32 = new Float64Array(8);',
    '  const m = new Map();',
    '  const o = { factor, view: dv, arr: f32, m };',
    '  for (const k of Object.keys(o)) { out.push(k); }',
    '  const copy = [...out];',
    '  const cb = () => ({ ok: true });',
    '  const s = `k=${factor}` + \'px\' + (factor + 1);',
    '  arguments.length;',
    '  return { copy, cb, s, boxed: new Number(1) };',
    '}',
  ].join('\n');

  const result = scanSource(source, { relPath: 'fake/classify.mjs' });
  const fn = findFn(result, 'classify');

  const objLits = fn.allocations.filter((a) => a.type === 'object-literal');
  assert.equal(objLits.length, 3, `expected param default + o + return object in outer scope (arrow object belongs to arrow), got ${objLits.length}`);
  const paramDefault = objLits.find((a) => a.context === 'param-default');
  assert.ok(paramDefault && paramDefault.line === 1, 'param default { factor: 1 } tagged as param-default');

  assert.equal(fn.countsByType['array-literal'], 3, 'let [1,2,3], [out[0]], inner rest body array');
  assert.equal(fn.countsByType['spread'], 2, 'destructuring ...rest + array [...out]');
  assert.deepEqual(fn.allocations.filter((a) => a.type === 'spread').map((a) => a.context).sort(), ['binding-rest', 'spread']);
  assert.equal(fn.countsByType['new-typed-array'], 3, 'param default new ArrayBuffer + new DataView + new Float64Array');
  assert.equal(fn.countsByType['new-object'], 1, 'new Map counted as non-TypedArray object');
  assert.equal(fn.countsByType['boxing'], 1, 'new Number boxing counted');
  assert.equal(fn.countsByType['for-of'], 1);
  assert.equal(fn.countsByType['object-enumeration'], 1);
  assert.equal(fn.countsByType['closure'], 1, 'arrow closure cb counted once on outer function');
  assert.equal(fn.countsByType['arguments-object'], 1);
  assert.ok(fn.countsByType['string-concat'] >= 1, 'string concatenation detected');

  const arrow = result.functions.find((f) => f.kind === 'arrow');
  assert.ok(arrow && arrow.countsByType['object-literal'] === 1, 'inner arrow ({ ok: true }) object belongs to arrow');

  const numericAdd = scanSource('export function numericAdd(a, b) { let s = 0; for (let i = 0; i < b; i++) s += a + i; return s; }');
  assert.equal(findFn(numericAdd, 'numericAdd').countsByType['string-concat'], undefined, 'numeric a + i must not be string-concat');
});

test('loop nesting depth weighting multiplies by 10^loopDepth and excludes non-hot functions from totals', () => {
  const source = [
    'export function hotLoop(rows) {',
    '  const root = [];',
    '  for (let i = 0; i < rows.length; i++) {',
    '    for (let j = 0; j < rows[i].length; j++) {',
    '      root.push({ v: rows[i][j] });',
    '    }',
    '  }',
    '  return root;',
    '}',
    'function helperCold(rows) {',
    '  return rows.map((x) => ({ x, tag: `t-${x}` }));',
    '}',
  ].join('\n');

  const result = scanSource(source, { relPath: 'fake/loop.mjs' });
  const hot = findFn(result, 'hotLoop');
  const pushObj = hot.allocations.find((a) => a.type === 'object-literal');
  assert.equal(pushObj.loopDepth, 2);
  assert.equal(pushObj.inLoop, true);
  assert.equal(pushObj.baseWeight, ALLOCATION_WEIGHTS['object-literal']);
  assert.equal(pushObj.weight, ALLOCATION_WEIGHTS['object-literal'] * (LOOP_DEPTH_WEIGHT_BASE ** 2));

  const rootArray = hot.allocations.find((a) => a.type === 'array-literal');
  assert.equal(rootArray.loopDepth, 0);
  assert.equal(rootArray.inLoop, false);
  assert.equal(rootArray.weight, ALLOCATION_WEIGHTS['array-literal']);

  const cold = findFn(result, 'helperCold');
  assert.equal(cold.isHotCandidate, false, 'non-exported helperCold name does not match default hot pattern');
  assert.ok(cold.allocScore > 0, 'helper still scanned individually');
  assert.equal(result.allocScore, hot.allocScore, 'file allocScore only sums hot candidate functions');

  const singleLoop = scanSource('export function f1(list) { for (const x of list) { list.push({ x }); } }');
  const f1 = findFn(singleLoop, 'f1');
  const objInOne = f1.allocations.find((a) => a.type === 'object-literal');
  assert.equal(objInOne.loopDepth, 1);
  assert.equal(objInOne.weight, ALLOCATION_WEIGHTS['object-literal'] * LOOP_DEPTH_WEIGHT_BASE);
  assert.equal(f1.countsByType['for-of'], 1);
});

test('entry filter includes user-specified function names and regex strings', () => {
  const source = 'function doCustomTick(state) { state.items.push({ x: 1 }); return state; }';
  const byDefault = scanSource(source, { relPath: 'fake/entry.mjs' });
  assert.equal(findFn(byDefault, 'doCustomTick').isHotCandidate, false);

  const byEntry = scanSource(source, { relPath: 'fake/entry.mjs', entries: ['doCustomTick'] });
  assert.equal(findFn(byEntry, 'doCustomTick').isHotCandidate, true);
});

test('negative control: bad sample hits >= 5 allocation classes and outscores Float64Array in-place loop by wide margin', () => {
  const badSource = [
    'export function updateBad(items, out) {',
    '  const result = [];',
    '  for (const item of items) {',
    '    result.push({ id: item.id, label: `item-${item.id}` });',
    '    result.push(item.tags.slice());',
    '  }',
    '  const key = JSON.stringify({ count: result.length });',
    '  return { result, key };',
    '}',
  ].join('\n');

  const goodSource = [
    'export function updateGood(out, src, count) {',
    '  for (let i = 0; i < count; i++) {',
    '    out[i] = src[i] * 2.5;',
    '  }',
    '  return count;',
    '}',
  ].join('\n');

  const badFn = findFn(scanSource(badSource, { relPath: 'fixture/bad.mjs' }), 'updateBad');
  const goodFn = findFn(scanSource(goodSource, { relPath: 'fixture/good.mjs' }), 'updateGood');

  const expectedClasses = ['array-literal', 'object-literal', 'for-of', 'template-string', 'array-method', 'json-stringify'];
  for (const cls of expectedClasses) {
    assert.ok((badFn.countsByType[cls] || 0) > 0, `expected bad sample to hit ${cls}, got ${JSON.stringify(badFn.countsByType)}`);
  }
  assert.ok(Object.keys(badFn.countsByType).length >= 5);
  assert.ok(badFn.allocScore >= goodFn.allocScore * 20, `bad allocScore ${badFn.allocScore} should vastly exceed good ${goodFn.allocScore}`);

  const goodLoopBodyTypes = goodFn.allocations.filter((a) => a.loopDepth > 0 && (a.type === 'object-literal' || a.type === 'array-literal'));
  assert.equal(goodLoopBodyTypes.length, 0, 'good sample must have zero object/array literals in loop body');
  assert.equal(goodFn.allocScore, 0, 'good sample preallocated in-place loop has allocScore 0');

  const badPushObj = badFn.allocations.find((a) => a.type === 'object-literal' && a.inLoop);
  assert.equal(badPushObj.loopDepth, 1);
  assert.equal(badPushObj.weight, ALLOCATION_WEIGHTS['object-literal'] * LOOP_DEPTH_WEIGHT_BASE);
});

test('kernel/session.mjs hot path segments (mountTree / updateDelta) are included in default hot candidates', () => {
  const files = collectTargetFiles({ targets: DEFAULT_TARGETS });
  const rels = files.map((f) => f.relPath);
  assert.ok(rels.includes('kernel/session.mjs'), 'kernel/session.mjs included by default');
  assert.ok(rels.includes('src/ir/bytes.mjs'));
  assert.ok(!rels.some((r) => r.includes('/test/') || r.endsWith('.test.mjs')));

  const result = scanHotpathAllocations({ topLimit: 20 });
  const kf = result.files.find((f) => f.path === 'kernel/session.mjs');
  assert.ok(kf, 'kernel/session.mjs scanned');
  const names = kf.functions.filter((f) => f.isHotCandidate).map((f) => f.name);
  assert.ok(names.includes('mountTree'));
  assert.ok(names.includes('updateDelta'));
  assert.ok(result.summary.topOffenders.every((o) => Number.isInteger(o.line) && o.line > 0 && typeof o.inLoop === 'boolean'));
});
