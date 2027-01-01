/**
 * M442: the kernel resolver skips the redundant full-tree `air_style_set_tree`
 * upload when the encoded AST1 bytes and rules generation are unchanged while
 * still running `resolve()` every pass. The counters observe the real wasm
 * export boundary (`air_style_set_tree` / `air_style_resolve`) on the committed
 * unified core `crates/audit-core/dist/audit_core.wasm`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';
import { STYLE_V2_UNIT, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR } from '../../src/air-style/kernel-common.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

let cachedCoreModule = null;
function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
  }
  return cachedCoreModule;
}

// Wrap the real wasm exports so the test observes actual `air_style_set_tree`
// and `air_style_resolve` calls made by the persistent kernel session.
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

function widthOf(row) {
  return {
    unit: row[STYLE_V2_WORD.WIDTH_UNIT] >>> 0,
    value: readV2F32(row, STYLE_V2_WORD.WIDTH_VALUE),
  };
}

function colorOf(row) {
  return [
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_R),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_G),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_B),
  ].map((value) => Math.round(value * 255));
}

test('M442 unchanged tree skips setTree, a single-node byte change re-uploads and resolves', () => {
  const rules = [
    { selector: '.card', declarations: { color: '#112233' } },
    { selector: '.tile', declarations: { color: '#223344' } },
  ];
  const { core, counts } = instrumentedCore();
  const harness = createKernelTestHarness(rules, { core });
  const card = el('div', { className: 'card', style: { width: '100px' } });
  const tile = el('span', { className: 'tile' });
  const root = doc([card, tile]);

  const uploadsBeforeFirst = counts.setTree;
  const resolvesBeforeFirst = counts.resolve;
  const first = harness.resolveTree(root, { viewport: VIEWPORT });
  assert.deepEqual(first.nodeErrors, []);
  assert.equal(counts.setTree, uploadsBeforeFirst + 1, 'first resolve uploads the tree once');
  assert.equal(counts.resolve, resolvesBeforeFirst + 1, 'first resolve runs the kernel resolve');
  assert.equal(harness.stats.setTreeUploadCount, 1);
  assert.equal(harness.stats.setTreeSkipCount, 0);

  const cardRow = Array.from(harness.getStyleRecordV2(card));
  const tileRow = Array.from(harness.getStyleRecordV2(tile));
  assert.deepEqual(widthOf(cardRow), { unit: STYLE_V2_UNIT.px, value: 100 });
  assert.deepEqual(colorOf(cardRow), [0x11, 0x22, 0x33]);
  assert.deepEqual(colorOf(tileRow), [0x22, 0x33, 0x44]);

  const uploadsAfterFirst = counts.setTree;
  const resolvesAfterFirst = counts.resolve;
  const second = harness.resolveTree(root, { viewport: VIEWPORT });
  assert.deepEqual(second.nodeErrors, []);
  assert.equal(counts.setTree, uploadsAfterFirst, 'byte-identical tree skips setTree');
  assert.equal(counts.resolve, resolvesAfterFirst + 1, 'resolve still runs so values stay fresh');
  assert.equal(second.recomputedCount, 0, 'unchanged rows are cache hits');
  assert.equal(second.cacheHitCount, 2);
  assert.equal(harness.stats.setTreeUploadCount, 1);
  assert.equal(harness.stats.setTreeSkipCount, 1);
  assert.deepEqual(Array.from(harness.getStyleRecordV2(card)), cardRow, 'card row is identical across passes');
  assert.deepEqual(Array.from(harness.getStyleRecordV2(tile)), tileRow, 'tile row is identical across passes');

  // Mutate one style property on one node: encoded bytes change -> re-upload.
  card.style.width = '101px';
  const third = harness.resolveTree(root, { viewport: VIEWPORT });
  assert.deepEqual(third.nodeErrors, []);
  assert.equal(counts.setTree, uploadsAfterFirst + 1, 'single-node byte change re-uploads setTree');
  assert.equal(harness.stats.setTreeUploadCount, 2);
  assert.deepEqual(widthOf(harness.getStyleRecordV2(card)), { unit: STYLE_V2_UNIT.px, value: 101 });
  assert.deepEqual(Array.from(harness.getStyleRecordV2(tile)), tileRow, 'untouched node row is unchanged');
  assert.equal(third.recomputedCount, 1, 'only the mutated node recomputes');

  // Identical tree again after the change skips again.
  const uploadsAfterChange = counts.setTree;
  harness.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(counts.setTree, uploadsAfterChange, 'unchanged tree after mutation skips setTree');
  assert.equal(harness.stats.setTreeSkipCount, 2);

  // A viewport change alters the encoded header bytes and must re-upload.
  const uploadsAfterChange2 = counts.setTree;
  harness.resolveTree(root, { viewport: { width: 500, height: 400 } });
  assert.equal(counts.setTree, uploadsAfterChange2 + 1, 'viewport change re-uploads the encoded tree');
  const uploadsAfterViewport = counts.setTree;
  harness.resolveTree(root, { viewport: { width: 500, height: 400 } });
  assert.equal(counts.setTree, uploadsAfterViewport, 'same changed viewport skips setTree');

  // invalidateAll clears the upload cache conservatively: next pass re-uploads.
  harness.invalidateAll();
  const uploadsAfterInvalidate = counts.setTree;
  harness.resolveTree(root, { viewport: { width: 500, height: 400 } });
  assert.equal(counts.setTree, uploadsAfterInvalidate + 1, 'invalidateAll forces the next tree upload');
  harness.resolveTree(root, { viewport: { width: 500, height: 400 } });
  assert.equal(counts.setTree, uploadsAfterInvalidate + 1, 'unchanged tree after invalidateAll skips again');
  harness.dispose();
});

test('M442 changed rules rebuild the session, re-upload the tree and apply the new rule color', () => {
  const { core, counts } = instrumentedCore();
  const harness = createKernelTestHarness(
    [{ selector: '.card', declarations: { color: '#112233' } }],
    { core },
  );
  const card = el('div', { className: 'card' });
  const root = doc([card]);
  harness.resolveTree(root, { viewport: VIEWPORT });
  assert.deepEqual(colorOf(harness.getStyleRecordV2(card)), [0x11, 0x22, 0x33], 'initial rule color');

  // The facade fixes APR1 rules at construction (`setRules` fails closed);
  // the harness rule-change path rebuilds the kernel session with new rules.
  assert.throws(
    () => harness.kernel.setRules(),
    (err) => err && err.code === STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD,
  );
  harness.setRules([{ selector: '.card', declarations: { color: '#445566' } }]);
  const uploadsAfterSetRules = counts.setTree;
  const resolvesAfterSetRules = counts.resolve;
  const resolved = harness.resolveTree(root, { viewport: VIEWPORT });
  assert.deepEqual(resolved.nodeErrors, []);
  assert.equal(counts.setTree, uploadsAfterSetRules + 1, 'rules-changed session uploads the tree');
  assert.equal(counts.resolve, resolvesAfterSetRules + 1, 'rules-changed session runs resolve');
  assert.deepEqual(colorOf(harness.getStyleRecordV2(card)), [0x44, 0x55, 0x66], 'new rule color applies');

  const uploadsAfterResolve = counts.setTree;
  harness.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(counts.setTree, uploadsAfterResolve, 'unchanged tree on the new rules session skips setTree');
  harness.dispose();
});

test('M442 resolveDirty obeys the same byte-cache invariant', () => {
  const rules = [
    { selector: '.a', declarations: { color: '#111111' } },
    { selector: '.b', declarations: { color: '#222222' } },
  ];
  const { core, counts } = instrumentedCore();
  const harness = createKernelTestHarness(rules, { core });
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const root = doc([a, b]);

  const uploadsBeforeFirst = counts.setTree;
  harness.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(counts.setTree, uploadsBeforeFirst + 1, 'initial resolve uploads the tree');
  assert.deepEqual(colorOf(harness.getStyleRecordV2(a)), [0x11, 0x11, 0x11]);
  assert.deepEqual(colorOf(harness.getStyleRecordV2(b)), [0x22, 0x22, 0x22]);

  const uploadsAfterFirst = counts.setTree;
  const noop = harness.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VIEWPORT, root });
  assert.equal(noop.recomputedCount, 0);
  assert.equal(counts.setTree, uploadsAfterFirst, 'dirty resolve with byte-identical tree skips setTree');

  a.className = 'b';
  const dirty = harness.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VIEWPORT, root });
  assert.equal(counts.setTree, uploadsAfterFirst + 1, 'dirty resolve with a changed node re-uploads');
  assert.equal(dirty.recomputedNodes.length, 1, 'only the mutated node recomputes');
  assert.equal(dirty.recomputedNodes[0], a);
  assert.deepEqual(colorOf(harness.getStyleRecordV2(a)), [0x22, 0x22, 0x22], 'mutated node takes the .b color');
  assert.deepEqual(colorOf(harness.getStyleRecordV2(b)), [0x22, 0x22, 0x22]);

  const uploadsAfterDirty = counts.setTree;
  const again = harness.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VIEWPORT, root });
  assert.equal(again.recomputedCount, 0);
  assert.equal(counts.setTree, uploadsAfterDirty, 'unchanged dirty resolve skips setTree');
  harness.dispose();
});
