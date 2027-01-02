/**
 * M1118 (VQ1ENCOPT) loop-optimization parity suite for `src/air-vnode/vq1-encode.mjs`.
 *
 * Verifies byte-exact `encodeVq1Snapshot` parity against the pinned BASE_SHA
 * encoder (`fb1f22349bd60f4f31e853324a05ec08a42a3651`) across string-length
 * boundaries, Unicode/surrogate/control/escape corpora, 200KB ASCII strings,
 * scratch buffer growth, and error/limit paths. Also includes a mutation
 * negative case (perturbed unrolled store diverges from baseline SHA-256) and a
 * deterministic loop-iteration count check (8x fewer main-loop iterations).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import * as currentMod from '../../src/air-vnode/vq1-encode.mjs';

const BASELINE_SHA = 'fb1f22349bd60f4f31e853324a05ec08a42a3651';
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(HERE, '..', '..');
const SRC_REL = 'src/air-vnode/vq1-encode.mjs';
const HELPERS_URL = pathToFileURL(resolve(ROOT_DIR, 'src/air-vnode/helpers.mjs')).href;
const QUERY_STATE_URL = pathToFileURL(resolve(ROOT_DIR, 'src/air-vnode/query-state.mjs')).href;

function loadModuleFromSource(src) {
  const rewritten = src
    .replace("'./helpers.mjs'", `'${HELPERS_URL}'`)
    .replace("'./query-state.mjs'", `'${QUERY_STATE_URL}'`);
  return import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
}

function loadBaselineSource() {
  return execFileSync('git', ['show', `${BASELINE_SHA}:${SRC_REL}`], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
}

const baselineSrc = loadBaselineSource();
const baselineMod = await loadModuleFromSource(baselineSrc);
const currentSrc = readFileSync(resolve(ROOT_DIR, SRC_REL), 'utf8');

function sha256Hex(bytes) {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

function assertEncodeParity(label, root, options) {
  const expected = baselineMod.encodeVq1Snapshot(root, options);
  const actual = currentMod.encodeVq1Snapshot(root, options);
  if (!expected.supported) {
    assert.deepStrictEqual(actual, expected, `${label}: unsupported shape`);
    return actual;
  }
  assert.equal(actual.supported, true, `${label}: supported`);
  assert.ok(actual.bytes instanceof Uint8Array, `${label}: Uint8Array`);
  assert.equal(actual.bytes.byteOffset, 0, `${label}: byteOffset 0`);
  assert.equal(actual.bytes.byteLength, actual.bytes.length, `${label}: full view`);
  assert.deepStrictEqual(actual.bytes, expected.bytes, `${label}: bytes byte-identical`);
  assert.equal(sha256Hex(actual.bytes), sha256Hex(expected.bytes), `${label}: sha256 matches`);
  assert.equal(actual.rootIndex, expected.rootIndex, `${label}: rootIndex`);
  assert.equal(actual.documentElementIndex, expected.documentElementIndex, `${label}: documentElementIndex`);
  assert.equal(actual.activeElementIndex, expected.activeElementIndex, `${label}: activeElementIndex`);
  assert.deepStrictEqual(actual.walkRoots, expected.walkRoots, `${label}: walkRoots`);
  assert.deepStrictEqual(actual.nodes, expected.nodes, `${label}: nodes order`);
  assert.deepStrictEqual([...actual.indexByNode.keys()], [...expected.indexByNode.keys()], `${label}: map keys`);
  assert.deepStrictEqual([...actual.indexByNode.values()], [...expected.indexByNode.values()], `${label}: map values`);
  return actual;
}

function buildStringNode(doc, value, extraClasses) {
  const el = doc.createElement('div');
  el.setAttribute('id', value);
  el.setAttribute('data-payload', value);
  el.setAttribute('title', value.split('').reverse().join(''));
  el.setAttribute('data-empty', '');
  if (extraClasses !== undefined) {
    el._cls = extraClasses.slice();
  }
  return el;
}

test('M1118 export surface and fn.length match pinned BASE_SHA', () => {
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
  for (const key of Object.keys(currentMod)) {
    if (typeof baselineMod[key] === 'function') {
      assert.equal(typeof currentMod[key], 'function', `typeof ${key}`);
      assert.equal(currentMod[key].length, baselineMod[key].length, `fn.length ${key}`);
    }
  }
  assert.equal(currentMod.encodeVq1Snapshot.length, baselineMod.encodeVq1Snapshot.length);
  assert.equal(currentSrc.includes('\r'), false, 'source must stay LF-only');
  assert.equal(currentSrc.includes('node:'), false, 'no node: imports in src');
  assert.equal(currentSrc.includes('TextEncoder'), false);
  assert.equal(currentSrc.includes('TextDecoder'), false);
  assert.equal(currentSrc.includes('new DataView'), false);
  assert.equal(/1_000_000/.test(currentSrc), false, 'no numeric separators');
});

test('M1118 empty, 1..9 length boundaries, and mixed Unicode/surrogate/control/escape corpus match BASE_SHA', () => {
  const lengths = [];
  for (let n = 0; n <= 9; n++) lengths.push(n);
  lengths.push(15, 16, 17, 31, 32, 33, 63, 64, 65, 1023, 1024, 1025);

  for (const n of lengths) {
    const doc = createVirtualDocument();
    const ascii = 'aZ09-_'.repeat(Math.ceil(n / 6) + 1).slice(0, n);
    const cjk = '中文代理😀🎉'.repeat(Math.ceil(n / 6) + 1).slice(0, n);
    const root = doc.createElement('section');
    root.setAttribute('id', ascii);
    root.setAttribute('data-ascii', ascii);
    root.setAttribute('data-cjk', cjk);
    root._cls = [ascii, '', cjk, 'x'.repeat(n)];
    doc.appendChild(root);
    assertEncodeParity(`length ${n} on document`, doc, { includeRoot: true });
    assertEncodeParity(`length ${n} detached`, root, { includeRoot: true });
  }

  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.id = '';
  const pieces = [
    '',
    '\u0000',
    '\u0001\u001f\u007f',
    '\n\r\t\r\n',
    '"\'`\\/&<>',
    '\u2028\u2029\ufeff',
    '中文标题测试字符',
    '😀🎉🚀👨‍👩‍👧‍👦',
    '\ud800', // lone high surrogate
    '\udfff', // lone low surrogate
    'a\ud800b\udc00c\ud83d\ude00d\udfff',
    '\ud83d\ude00'.repeat(7),
    'ab\ud800c',
  ];
  for (let i = 0; i < pieces.length; i++) {
    const el = buildStringNode(doc, pieces[i], [pieces[i], `cls-${i}`, '']);
    if (i % 2 === 0) root.appendChild(el);
    else root.appendChild(el);
  }
  root._cls = pieces.slice();
  for (let i = 0; i < 320; i++) {
    root.setAttribute(`data-k${i}`, `${pieces[i % pieces.length]}-${i}`.repeat((i % 5) + 1));
  }
  root.className = Array.from({ length: 700 }, (_, i) => `k${i}`).join(' ');
  doc.appendChild(root);
  assertEncodeParity('mixed Unicode + growth corpus', doc, { includeRoot: true });
  assertEncodeParity('mixed Unicode detached subtree includeRoot=false', root.childNodes[5], { includeRoot: false });

  // Force scratchStrings to grow well beyond 65536 UTF-16 units, then encode small again.
  const hugeDoc = createVirtualDocument();
  const hugeEl = hugeDoc.createElement('span');
  hugeEl.setAttribute('id', '小');
  hugeEl.setAttribute('data-huge', '长😀\u05d0'.repeat(30000));
  hugeDoc.appendChild(hugeEl);
  assertEncodeParity('scratchStrings growth corpus', hugeDoc);
  assertEncodeParity('small encode after growth', root);
});

test('M1118 200KB ASCII string keeps byte/hash parity and prints reference timing', () => {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  const text = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz-_'.repeat(3200).slice(0, 200 * 1024);
  assert.equal(text.length, 200 * 1024);
  root.setAttribute('id', 'ascii-200k');
  root.setAttribute('data-long', text);
  root.appendChild(doc.createTextNode(text));
  doc.appendChild(root);

  for (let i = 0; i < 5; i++) currentMod.encodeVq1Snapshot(doc);
  const t0 = performance.now();
  const cur = assertEncodeParity('200KB ASCII', doc);
  const curMs = performance.now() - t0;
  const t1 = performance.now();
  const base = baselineMod.encodeVq1Snapshot(doc);
  const baseMs = performance.now() - t1;
  assert.equal(cur.bytes.length, base.bytes.length);
  assert.equal(sha256Hex(cur.bytes), sha256Hex(base.bytes));
  console.log(`[M1118 200KB ASCII] current=${curMs.toFixed(2)}ms baseline=${baseMs.toFixed(2)}ms sha256=${sha256Hex(cur.bytes)}`);
});

test('M1118 negative parity teeth and error contracts match baseline', () => {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.innerHTML = '<p id="a" class="x y">hello</p><p id="b">world</p><p>third</p>';
  assertEncodeParity('nested p before limit', root);

  for (const opts of [{ maxNodes: 1 }, { maxBytes: 16 }, { maxNodes: 2, maxBytes: 200 }]) {
    let baseErr = null;
    let curErr = null;
    try { baselineMod.encodeVq1Snapshot(root, opts); } catch (e) { baseErr = e; }
    try { currentMod.encodeVq1Snapshot(root, opts); } catch (e) { curErr = e; }
    assert.ok(baseErr, `baseline throws for ${JSON.stringify(opts)}`);
    assert.ok(curErr, `current throws for ${JSON.stringify(opts)}`);
    assert.equal(curErr.name, baseErr.name);
    assert.equal(curErr.code, baseErr.code);
    assert.equal(curErr.message, baseErr.message);
  }

  assert.deepStrictEqual(currentMod.encodeVq1Snapshot(null), baselineMod.encodeVq1Snapshot(null));
  assert.deepStrictEqual(currentMod.encodeVq1Snapshot({ nodeType: 3 }), { supported: false });
});

test('M1118 mutated unrolled pushString produces different SHA-256 from BASE_SHA', async () => {
  const needle = 'u[w + 1] = str.charCodeAt(i + 1);';
  assert.ok(currentSrc.includes(needle), 'unrolled pushString body present for mutation test');
  const mutatedSrc = currentSrc.replace(needle, 'u[w + 1] = str.charCodeAt(i);');
  assert.notEqual(mutatedSrc, currentSrc, 'mutation must change source');
  const mutatedMod = await loadModuleFromSource(mutatedSrc);

  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.setAttribute('data-text', 'abcdefghij01234567');
  root.setAttribute('data-cjk', '中文字符代理项测试😀😀😀😀');
  root._cls = ['abcdefgh', '中文😀😀'];
  doc.appendChild(root);

  const baseBytes = baselineMod.encodeVq1Snapshot(doc).bytes;
  const mutBytes = mutatedMod.encodeVq1Snapshot(doc).bytes;
  assert.notEqual(sha256Hex(mutBytes), sha256Hex(baseBytes), 'mutated encoder must diverge from baseline hash');
});

test('M1118 8x unrolling cuts main-loop iterations by ~8x on a 65536-unit string', async () => {
  const baseLoopNeedle = 'for (let i = 0; i < len; i++) scratchStrings[stringUnitsLen++] = str.charCodeAt(i);';
  assert.ok(baselineSrc.includes(baseLoopNeedle), 'baseline pushString loop located');
  const baseInstr = baselineSrc
    .replace('function pushString(s) {', 'export const __stats = { iters: 0 };\nfunction pushString(s) {')
    .replace(baseLoopNeedle, 'for (let i = 0; i < len; i++) { scratchStrings[stringUnitsLen++] = str.charCodeAt(i); __stats.iters++; }');
  const baseInstrMod = await loadModuleFromSource(baseInstr);

  const curLoopNeedle = 'for (; i <= len - 8; i += 8) {';
  assert.ok(currentSrc.includes(curLoopNeedle), 'optimized 8x loop located');
  const curTailNeedle = 'for (; i < len; i++) u[w++] = str.charCodeAt(i);';
  assert.ok(currentSrc.includes(curTailNeedle), 'optimized tail loop located');
  const curInstr = currentSrc
    .replace(
      'function pushString(s) {',
      'export const __stats = { mainIters: 0, units: 0 };\nfunction pushString(s) {',
    )
    .replace(curLoopNeedle, 'for (; i <= len - 8; i += 8) { __stats.mainIters++; __stats.units += 8;')
    .replace(curTailNeedle, 'for (; i < len; i++) { u[w++] = str.charCodeAt(i); __stats.units++; }');
  const curInstrMod = await loadModuleFromSource(curInstr);

  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  const exact = ('01234567'.repeat(8192));
  assert.equal(exact.length, 65536);
  root.setAttribute('data-exact', exact);
  doc.appendChild(root);

  const bOut = baseInstrMod.encodeVq1Snapshot(doc);
  const bIters = baseInstrMod.__stats.iters;
  const cOut = curInstrMod.encodeVq1Snapshot(doc);
  const cMain = curInstrMod.__stats.mainIters;
  const cUnits = curInstrMod.__stats.units;

  assert.ok(bIters >= 65536, 'baseline char loop runs at least once per UTF-16 unit');
  assert.equal(cUnits, bIters, 'both encoders write identical number of UTF-16 code units');
  assert.equal(bIters - cMain * 8 < 8 * 64, true, 'only small non-8-divisible strings fall into remainder');
  const ratio = bIters / cMain;
  assert.ok(ratio > 7.95 && ratio < 8.05, `main-loop iteration count reduced ~8x (ratio=${ratio})`);
  assert.deepStrictEqual(cOut.bytes, bOut.bytes, 'instrumented outputs byte-identical');
});
