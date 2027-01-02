/**
 * M978: bit-exact 8x-unrolled treeBytesHash / treeBytesEqual and resolveSnapshot
 * local allocation removal.
 *
 * Covers:
 *  - `treeBytesHash` extracted verbatim from `src/air-style/kernel-resolver.mjs`
 *    against the baseline per-byte FNV-1a recurrence across lengths 0..1 MiB
 *    (every tail length mod 8, empty input, single-byte inputs, patterned
 *    buffers, and 1 MiB random bytes), plus canonical FNV-1a test vectors;
 *  - `treeBytesEqual` extracted verbatim against reference byte equality,
 *    including single-byte differences at every position near the 8-byte
 *    block boundary and sub-8-byte lengths;
 *  - end-to-end AST1 upload-skip, dirty resolve memo, single-byte AST1
 *    mutation and rules-generation invalidation through real WASM `setTree` /
 *    `resolve` call counters;
 *  - snapshot `stylesV2` byte parity and `nodeErrors` correctness (clean,
 *    element/pseudo row errors, `layoutMatch` reuse with opaque pseudo source,
 *    memo-hit reuse, context switches) against a fresh baseline resolver.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const RESOLVER_SOURCE_URL = new URL('../../src/air-style/kernel-resolver.mjs', import.meta.url);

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

function extractFunctionSource(source, name) {
  const marker = `  function ${name}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `found ${name} in kernel-resolver.mjs`);
  const endMarker = '\n  }\n';
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `found end of ${name}`);
  return source.slice(start, end + endMarker.length - 1);
}

const RESOLVER_SOURCE = readFileSync(RESOLVER_SOURCE_URL, 'utf8').replace(/\r\n?/g, '\n');
const { treeBytesHash, treeBytesEqual } = new Function(
  `${extractFunctionSource(RESOLVER_SOURCE, 'treeBytesHash')}\n`
  + `${extractFunctionSource(RESOLVER_SOURCE, 'treeBytesEqual')}\n`
  + 'return { treeBytesHash, treeBytesEqual };',
)();

function baselineTreeBytesHash(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function baselineTreeBytesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function subarrayView(bytes) {
  const padded = new Uint8Array(bytes.length + 7);
  padded.set(bytes, 3);
  return new Uint8Array(padded.buffer, 3, bytes.length);
}

test('M978 treeBytesHash matches baseline FNV-1a bit-for-bit for lengths 0..1 MiB and canonical vectors', () => {
  assert.equal(treeBytesHash(new Uint8Array(0)), 0x811c9dc5);
  assert.equal(treeBytesHash(new TextEncoder().encode('a')), 0xe40c292c);
  assert.equal(treeBytesHash(new TextEncoder().encode('foobar')), 0xbf9cf968);

  const rng = makeRng(0x978c0ffee);
  const lengths = [];
  for (let n = 0; n <= 80; n += 1) lengths.push(n);
  lengths.push(127, 128, 129, 255, 256, 257, 511, 512, 513, 1023, 1024, 4095, 4096, 4097, 65535, 65536, 65537, 262144, 1048576);
  for (const len of lengths) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) bytes[i] = rng() & 0xff;
    const expected = baselineTreeBytesHash(bytes);
    const actual = treeBytesHash(bytes);
    assert.equal(actual, expected, `random bytes length ${len}`);
    assert.equal(Number.isInteger(actual) && actual >= 0 && actual <= 0xffffffff, true, `uint32 output for ${len}`);

    const view = subarrayView(bytes);
    assert.equal(treeBytesHash(view), expected, `byteOffset=3 subarray length ${len}`);
  }

  const million = new Uint8Array(1024 * 1024);
  for (let i = 0; i < million.length; i += 1) million[i] = (i * 31 + (rng() & 7)) & 0xff;
  assert.equal(treeBytesHash(million), baselineTreeBytesHash(million), '1 MiB deterministic fill matches baseline');

  const allZero = new Uint8Array(1 << 20);
  assert.equal(treeBytesHash(allZero), baselineTreeBytesHash(allZero), '1 MiB zeros matches baseline');
  allZero.fill(0xff);
  assert.equal(treeBytesHash(allZero), baselineTreeBytesHash(allZero), '1 MiB 0xff matches baseline');
});

test('M978 treeBytesEqual matches reference equality across block boundaries and mismatches', () => {
  const rng = makeRng(0x97812345);
  for (let len = 0; len <= 72; len += 1) {
    const a = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) a[i] = rng() & 0xff;
    const b = a.slice();
    assert.equal(treeBytesEqual(a, b), baselineTreeBytesEqual(a, b), `equal copy length ${len}`);
    assert.equal(treeBytesEqual(a, a), true, `same ref length ${len}`);
    assert.equal(treeBytesEqual(a, subarrayView(a)), true, `subarray view length ${len}`);
    for (let pos = 0; pos < len; pos += 1) {
      b[pos] ^= 0x80;
      assert.equal(treeBytesEqual(a, b), false, `mismatch at ${pos}/${len} detected`);
      assert.equal(treeBytesEqual(a, b), baselineTreeBytesEqual(a, b));
      b[pos] ^= 0x80;
    }
    if (len > 0) {
      const shorter = a.subarray(0, len - 1);
      assert.equal(treeBytesEqual(a, shorter), false, `length mismatch ${len} vs ${len - 1}`);
      assert.equal(treeBytesEqual(shorter, a), false);
    }
  }
  assert.equal(treeBytesEqual(new Uint8Array(0), new Uint8Array(0)), true);
  assert.equal(treeBytesEqual(null, new Uint8Array(0)), false);
  assert.equal(treeBytesEqual(new Uint8Array(0), null), false);
});

function rowBytes(row) {
  return row instanceof Uint32Array ? Array.from(row) : row;
}

const HASH_RULES = [
  { selector: '.card', declarations: { color: '#112233', width: '100px' } },
  { selector: '.card:hover', declarations: { color: '#00ff00' } },
  { selector: '.card::before', declarations: { content: '"x"', color: '#445566' } },
  { selector: '.leaf', declarations: { opacity: '0.75' } },
  { selector: '.card', media: '(min-width: 800px)', declarations: { 'padding-top': '5px' } },
  { selector: '.bad-unsupported', declarations: { 'padding-left': 'env(no-such-var)' } },
  { selector: '.pseudo-bad::before', declarations: { 'padding-left': 'env(no-such-var)' } },
];

const VP = Object.freeze({ width: 1000, height: 800 });

function buildLargeTree(nodeCount) {
  const card = el('div', { className: 'card' });
  card.attributes['data-pad'] = 'x'.repeat(512);
  const children = [card];
  for (let i = 0; i < nodeCount; i += 1) {
    const leaf = el('span', { className: 'leaf', style: { width: `${10 + (i % 90)}px` } });
    leaf.attributes['data-index'] = `leaf-${i}-${'y'.repeat(96)}`;
    children.push(leaf);
  }
  const root = doc(children);
  return { root, card, nodes: [card, ...children.slice(1)] };
}

test('M978 AST1 upload cache and dirty resolve memo match hash/content equivalence on large trees', () => {
  const { core, counts } = instrumentedCore();
  const harness = createKernelTestHarness(HASH_RULES, { core });
  try {
    const { root, card, nodes } = buildLargeTree(1200);
    const first = harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(first.nodeErrors, []);
    const firstCardRow = rowBytes(first.stylesV2.get(card));
    const firstLeafRow = rowBytes(first.stylesV2.get(nodes[1]));

    const setAfterFirst = counts.setTree;
    const resolveAfterFirst = counts.resolve;
    const uploadsAfterFirst = harness.stats.setTreeUploadCount;

    const second = harness.resolveTree(root, { viewport: VP });
    assert.equal(counts.setTree, setAfterFirst, 'byte-identical large tree skips air_style_set_tree');
    assert.equal(counts.resolve, resolveAfterFirst + 1, 'non-memo pass still resolves');
    assert.equal(harness.stats.setTreeUploadCount, uploadsAfterFirst, 'upload counter unchanged');
    assert.deepEqual(rowBytes(second.stylesV2.get(card)), firstCardRow);

    const dirtyBefore = harness.stats.resolveMemoHitCount;
    const dirtyPass = harness.resolveDirty([card], { viewport: VP });
    assert.equal(harness.stats.resolveMemoHitCount, dirtyBefore + 1, 'unchanged dirty pass hits resolve memo via tree hash');
    assert.equal(counts.setTree, setAfterFirst, 'memo hit never calls setTree');
    assert.equal(counts.resolve, resolveAfterFirst + 1, 'memo hit never calls resolve');
    assert.deepEqual(rowBytes(dirtyPass.stylesV2.get(card)), firstCardRow);

    // Same AST1 byte length, different inline value: must invalidate both upload cache and resolve memo.
    card.style.width = '333px';
    const changed = harness.resolveTree(root, { viewport: VP });
    assert.equal(counts.setTree, setAfterFirst + 1, 'changed AST1 bytes re-upload setTree');
    assert.equal(counts.resolve, resolveAfterFirst + 2, 'changed AST1 bytes re-run resolve');
    const changedCardRow = rowBytes(changed.stylesV2.get(card));
    assert.notDeepEqual(changedCardRow, firstCardRow);
    assert.equal(readV2F32(changedCardRow, STYLE_V2_WORD.WIDTH_VALUE), 333);
    assert.deepEqual(rowBytes(changed.stylesV2.get(nodes[1])), firstLeafRow, 'untouched leaf row unchanged');

    // Returning to prior byte content reuses the memoized resolution.
    card.style.width = '100px';
    const restored = harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rowBytes(restored.stylesV2.get(card)), firstCardRow, 'restored width returns original row bytes');

    // Rules generation bump must bypass both upload-skip and resolve memo for identical AST1 bytes.
    harness.setRules([
      { selector: '.card', declarations: { color: '#ff0000', width: '100px' } },
      { selector: '.leaf', declarations: { opacity: '0.25' } },
    ]);
    const afterRules = harness.resolveTree(root, { viewport: VP });
    const afterRulesCard = rowBytes(afterRules.stylesV2.get(card));
    assert.notDeepEqual(afterRulesCard, firstCardRow, 'rules change re-resolves identical AST1 bytes');
  } finally {
    harness.dispose();
  }
});

test('M978 resolveSnapshot clean/error/memo paths keep nodeErrors and stylesV2 bytes equal to fresh baseline', () => {
  const rules = HASH_RULES;
  const { core, counts } = instrumentedCore();
  const optHarness = createKernelTestHarness(rules, { core });
  const baseHarness = createKernelTestHarness(rules);

  function makeFixture() {
    const card = el('div', { className: 'card' });
    const bad = el('div', { className: 'bad-unsupported' });
    const pseudoBad = el('div', { className: 'pseudo-bad' });
    const leaf = el('span', { className: 'leaf' });
    const root = doc([card, bad, pseudoBad, leaf]);
    return { root, card, bad, pseudoBad, leaf, all: [card, bad, pseudoBad, leaf] };
  }

  const fx = makeFixture();
  function freshReference(root, opts) {
    const cold = createKernelTestHarness(rules);
    try {
      return cold.resolveTree(root, opts);
    } finally {
      cold.dispose();
    }
  }

  const optsSeq = [
    { viewport: VP, allowNodeErrors: true },
    { viewport: VP, allowNodeErrors: true },
    { viewport: { width: 640, height: 800 }, allowNodeErrors: true },
    { viewport: { width: 640, height: 800 }, allowNodeErrors: true, pseudoStates: ['hover'] },
    { viewport: VP, allowNodeErrors: true },
  ];

  function assertPassMatches(out, ref, label) {
    assert.deepEqual(out.nodeErrors, ref.nodeErrors, `${label}: nodeErrors deepEqual`);
    assert.equal(Object.isFrozen(out.nodeErrors), true, `${label}: nodeErrors frozen`);
    for (const rec of out.nodeErrors) assert.equal(Object.isFrozen(rec), true, `${label}: record frozen`);
    assert.equal(out.stylesV2.size, ref.stylesV2.size, `${label}: stylesV2 size`);
    for (const [node, row] of out.stylesV2) {
      assert.deepEqual(rowBytes(row), rowBytes(ref.stylesV2.get(node)), `${label}: stylesV2 row bytes`);
    }
  }

  try {
    optsSeq.forEach((opts, index) => {
      const out = optHarness.resolveTree(fx.root, opts);
      const ref = freshReference(fx.root, opts);
      assertPassMatches(out, ref, `pass ${index}`);
    });

    // Opaque pseudoStates source -> cacheEligible=false, layoutMatch=true across calls:
    // exercises both layoutMatch clean path (nodeErrorList === null) and layoutMatch error path.
    const cleanHarness = createKernelTestHarness(rules);
    try {
      const cleanOnlyRoot = doc([el('div', { className: 'card' })]);
      const cleanOnly1 = cleanHarness.resolveTree(cleanOnlyRoot, { viewport: VP, allowNodeErrors: true, pseudoStates: () => [] });
      const cleanOnly2 = cleanHarness.resolveTree(cleanOnlyRoot, { viewport: VP, allowNodeErrors: true, pseudoStates: () => [] });
      assert.deepEqual(cleanOnly1.nodeErrors, []);
      assert.deepEqual(cleanOnly2.nodeErrors, []);
    } finally {
      cleanHarness.dispose();
    }

    const opaqueOpts = () => ({ viewport: VP, allowNodeErrors: true, pseudoStates: () => [] });
    const errLayout1 = optHarness.resolveTree(fx.root, opaqueOpts());
    const refErrLayout1 = freshReference(fx.root, { viewport: VP, allowNodeErrors: true });
    assertPassMatches(errLayout1, refErrLayout1, 'layoutMatch errors pass 1');
    assert.ok(errLayout1.nodeErrors.length >= 2);

    const errLayout2 = optHarness.resolveTree(fx.root, opaqueOpts());
    assert.equal(errLayout2.nodeErrors, errLayout1.nodeErrors, 'layoutMatch identical error records reuse prev array');
    assertPassMatches(errLayout2, refErrLayout1, 'layoutMatch errors pass 2');

    // Element records do not carry a `pseudo` own-property; pseudo records do.
    for (const rec of errLayout2.nodeErrors) {
      if (rec.kind === 'element') assert.equal(Object.prototype.hasOwnProperty.call(rec, 'pseudo'), false);
      else assert.equal(rec.pseudo, '::before');
    }

    // Mixed clean + error layoutMatch transition: clear only the fixed node's error on the next pass.
    fx.bad.className = 'card';
    const partialFixed = optHarness.resolveTree(fx.root, opaqueOpts());
    const refPartialFixed = freshReference(fx.root, { viewport: VP, allowNodeErrors: true });
    assertPassMatches(partialFixed, refPartialFixed, 'layoutMatch partial error recovery');
    assert.equal(partialFixed.nodeErrors.length, 1);
    assert.equal(partialFixed.nodeErrors[0].kind, 'pseudo');

    fx.pseudoBad.className = 'leaf';
    const allFixed = optHarness.resolveTree(fx.root, opaqueOpts());
    const refAllFixed = freshReference(fx.root, { viewport: VP, allowNodeErrors: true });
    assertPassMatches(allFixed, refAllFixed, 'layoutMatch full error recovery');
    assert.deepEqual(allFixed.nodeErrors, []);
    assert.equal(optHarness.getStyleRecordV2Error(fx.card), null);

    // Reintroduce errors, then recover via non-layoutMatch context switch.
    fx.bad.className = 'bad-unsupported';
    const reintroduced = optHarness.resolveTree(fx.root, opaqueOpts());
    assert.ok(reintroduced.nodeErrors.length >= 1);
    const switched = optHarness.resolveTree(fx.root, { viewport: { width: 700, height: 800 }, allowNodeErrors: true });
    const refSwitched = freshReference(fx.root, { viewport: { width: 700, height: 800 }, allowNodeErrors: true });
    assertPassMatches(switched, refSwitched, 'non-layoutMatch error pass');
    fx.bad.className = 'card';
    const switchedBack = optHarness.resolveTree(fx.root, { viewport: { width: 700, height: 800 } });
    assert.deepEqual(switchedBack.nodeErrors, []);

    // Dirty memo path (resolveKind === 'dirty', useResolveMemo true) on healthy clean root.
    const cleanRoot = doc([el('div', { className: 'card' })]);
    const dirty1 = optHarness.resolveDirty([], { root: cleanRoot, viewport: VP });
    const memoBefore = optHarness.stats.resolveMemoHitCount;
    const resolvesBeforeMemo = counts.resolve;
    const dirty2 = optHarness.resolveDirty([], { root: cleanRoot, viewport: VP });
    assert.equal(optHarness.stats.resolveMemoHitCount, memoBefore + 1, 'dirty resolve hits memoized entry');
    assert.equal(counts.resolve, resolvesBeforeMemo, 'memo hit skips kernel resolve');
    assert.deepEqual(dirty2.nodeErrors, []);
    assert.deepEqual(rowBytes(dirty2.stylesV2.get(cleanRoot.childNodes[0])), rowBytes(dirty1.stylesV2.get(cleanRoot.childNodes[0])));

    // Baseline sequential comparison on an independent fixture through cache-hit and layoutMatch branches.
    const baseA = optHarness.resolveTree(fx.root, { viewport: VP, allowNodeErrors: true });
    const baseB = baseHarness.resolveTree(fx.root, { viewport: VP, allowNodeErrors: true });
    assert.deepEqual(baseA.nodeErrors.map(({ node, ...rest }) => rest), baseB.nodeErrors.map(({ node, ...rest }) => rest));

    // Cross-root same size class layout with errors at overlapping indices.
    const crossRoot = doc([
      el('div', { className: 'bad-unsupported' }),
      el('span', { className: 'leaf' }),
      el('span', { className: 'leaf' }),
      el('div', { className: 'pseudo-bad' }),
    ]);
    const crossOut = optHarness.resolveTree(crossRoot, { viewport: VP, allowNodeErrors: true });
    const crossRef = freshReference(crossRoot, { viewport: VP, allowNodeErrors: true });
    assertPassMatches(crossOut, crossRef, 'cross-root small-to-large error indices');
    assert.ok(crossOut.nodeErrors.some((rec) => rec.kind === 'pseudo' && rec.pseudo === '::before'));

    // Default fail-closed throw still surfaces typed node error list.
    assert.throws(() => optHarness.resolveTree(crossRoot, { viewport: VP }), (err) => {
      assert.ok(Array.isArray(err.details.nodeErrors) && err.details.nodeErrors.length >= 1);
      assert.equal(err.details.nodeErrors[0].code, 2);
      return true;
    });
  } finally {
    optHarness.dispose();
    baseHarness.dispose();
  }
});

test('M978 pseudo-only tree nodeErrors and row snapshots match across repeated resolves', () => {
  const harness = createKernelTestHarness(HASH_RULES);
  try {
    const host = el('div', { className: 'pseudo-bad', __pseudoElements: ['::before', '::after'] });
    const root = doc([host]);
    const opts = { viewport: VP, allowNodeErrors: true };
    const first = harness.resolveTree(root, opts);
    assert.equal(first.nodeErrors.length, 1);
    assert.equal(first.nodeErrors[0].kind, 'pseudo');
    assert.equal(first.nodeErrors[0].pseudo, '::before');
    assert.equal(Object.prototype.hasOwnProperty.call(first.nodeErrors[0], 'pseudo'), true);

    const second = harness.resolveTree(root, opts);
    assert.deepEqual(second.nodeErrors, first.nodeErrors);

    host.__pseudoElements = [];
    const noPseudo = harness.resolveTree(root, opts);
    assert.deepEqual(noPseudo.nodeErrors, []);
  } finally {
    harness.dispose();
  }
});
