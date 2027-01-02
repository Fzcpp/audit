// M719: <kbd> UA monospace text carries a non-zero textExtras fontFamilyId
// from the kernel style resolver, whose side tables expose a 0-based
// `fontFamilies` pool (id 1 -> pool[0]) while the JS interner stays empty.
// The UST1 remapper in rust-layout.mjs must resolve that id through the raw
// kernel pool instead of throwing `UST1 stringPools.fontFamilies[1] is missing`.
import './wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { decodeUst1, getUst1String } from '../../src/air-contracts/ust1-codec.mjs';
import {
  getStyleRecordV2Interner,
  styleRecordV2TablesState,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const INLINE_ADAPTER = createInlineCoreAdapter((() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(
    fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
  ))), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})());
let priorInlineProvider = null;
test.before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(INLINE_ADAPTER);
});
test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

const VP = { width: 800, height: 600 };
const WASM_BYTES = new Uint8Array(readFileSync(
  fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
));

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const child of node.childNodes || []) findAll(child, pred, out);
  return out;
}

function classOf(node) {
  try {
    return node.getAttribute?.('class') || '';
  } catch (_classError) {
    return '';
  }
}

const charWidth = (input) => ({ width: Array.from(String(input.text)).length * 8, height: 14 });

// Capture the raw UST1 side-table words submitted through
// `air_layout_set_side_tables` while running the real unified-core layout.
function captureEngine(captured) {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;
  const funcs = {};
  for (const key of Object.keys(real)) {
    if (key === 'memory' || key === 'air_core_abi_version' || key === 'air_core_capabilities') continue;
    funcs[key] = real[key];
  }
  const original = real.air_layout_set_side_tables;
  funcs.air_layout_set_side_tables = (handle, ptr, len) => {
    if (ptr && len) {
      const count = len >>> 0;
      const words = new Uint32Array(real.memory.buffer, ptr, count);
      const bytes = new Uint8Array(count * 4);
      const dv = new DataView(bytes.buffer);
      for (let i = 0; i < count; i += 1) dv.setUint32(i * 4, words[i] >>> 0, true);
      captured.push(bytes);
    }
    return original(handle, ptr, len);
  };
  return createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
}

function extrasRefOf(row) {
  return row[117] >>> 0;
}

test('M719: <kbd> UA font-family id remaps through the kernel 0-based fontFamilies pool', () => {
  const doc = buildDocumentFromHtml('<body><p>Press <kbd>K</kbd> now</p></body>');
  const harness = createKernelTestHarness([]);
  try {
    harness.resolveTree(doc.documentElement, { viewport: VP });
    const tables = harness.getStyleRecordV2SideTables();
    assert.deepEqual(tables.fontFamilies, ['monospace'], 'kernel side tables carry the 0-based fontFamilies pool');
    assert.equal(getStyleRecordV2Interner(tables).fontFamilies.size, 0, 'kernel resolver leaves the JS interner empty');

    const kbd = findAll(doc.documentElement, (n) => String(n.tagName || n.localName || '').toLowerCase() === 'kbd')[0];
    assert.ok(kbd, '<kbd> element exists');
    const extrasRef = extrasRefOf(harness.getStyleRecordV2(kbd));
    assert.ok(extrasRef > 0, '<kbd> carries a textExtras side-table ref');
    assert.equal(tables.textExtras[extrasRef - 1].fontFamilyId, 1, '<kbd> has a non-zero fontFamilyId');

    const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
    const hooks = createResolverLayoutHooks(view, { viewport: VP });
    const ctx = buildLayoutCallContext({ viewport: VP }, hooks, {}, VP);
    ctx.measureTextRun = charWidth;
    const captured = [];
    const engine = captureEngine(captured);
    let result;
    try {
      result = engine.layoutTree(doc.documentElement, ctx);
    } finally {
      engine.dispose();
    }
    assert.ok(result && result.nodes.size > 0, 'layout produced boxes without throwing RangeError');
    assert.equal(captured.length, 1, 'one UST1 side-table stream was submitted');
    const decoded = decodeUst1(captured[0]);
    const extrasRow = decoded.tables.textExtras[extrasRef - 1];
    assert.ok(extrasRow.fontFamilyId > 0, 'remapped fontFamilyId is a non-zero UST1 string id');
    assert.equal(
      getUst1String(decoded, extrasRow.fontFamilyId),
      'monospace',
      'remapped id resolves to the kernel family string',
    );
  } finally {
    harness.dispose();
  }
});

test('M719: interner map entries stay authoritative while the 0-based pool fills gaps', () => {
  const doc = buildDocumentFromHtml('<body><p class="a">A</p><p class="b">B</p></body>');
  const rules = [
    { selector: '.a', declarations: { 'font-family': 'monospace' }, media: null, order: 0 },
    { selector: '.b', declarations: { 'font-family': 'Georgia, serif' }, media: null, order: 1 },
  ];
  const harness = createKernelTestHarness(rules);
  try {
    harness.resolveTree(doc.documentElement, { viewport: VP });
    const tables = harness.getStyleRecordV2SideTables();
    const a = findAll(doc.documentElement, (n) => classOf(n) === 'a')[0];
    const b = findAll(doc.documentElement, (n) => classOf(n) === 'b')[0];
    const extrasRefA = extrasRefOf(harness.getStyleRecordV2(a));
    const extrasRefB = extrasRefOf(harness.getStyleRecordV2(b));
    const idA = tables.textExtras[extrasRefA - 1].fontFamilyId;
    const idB = tables.textExtras[extrasRefB - 1].fontFamilyId;
    assert.ok(Number.isInteger(idA) && idA > 0, '.a fontFamilyId is non-zero');
    assert.ok(Number.isInteger(idB) && idB > 0 && idB !== idA, '.b has a distinct non-zero fontFamilyId');
    const rawFamilyA = tables.fontFamilies[idA - 1];
    const rawFamilyB = tables.fontFamilies[idB - 1];
    assert.equal(typeof rawFamilyA, 'string', '0-based pool carries the .a family');
    assert.equal(typeof rawFamilyB, 'string', '0-based pool carries the .b family');

    const custom = { ...tables, fontFamilies: tables.fontFamilies.slice() };
    styleRecordV2TablesState(custom).fontFamilies.set('Interned Sans', idA);

    const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
    const hooks = { ...createResolverLayoutHooks(view, { viewport: VP }), getStyleRecordV2SideTables: () => custom };
    const ctx = buildLayoutCallContext({ viewport: VP }, hooks, {}, VP);
    ctx.measureTextRun = charWidth;
    const captured = [];
    const engine = captureEngine(captured);
    try {
      engine.layoutTree(doc.documentElement, ctx);
    } finally {
      engine.dispose();
    }
    assert.equal(captured.length, 1, 'one UST1 side-table stream was submitted');
    const decoded = decodeUst1(captured[0]);
    const rowA = decoded.tables.textExtras[extrasRefA - 1];
    const rowB = decoded.tables.textExtras[extrasRefB - 1];
    assert.notEqual(rowA.fontFamilyId, rowB.fontFamilyId, 'distinct families keep distinct UST1 string ids');
    assert.equal(
      getUst1String(decoded, rowA.fontFamilyId),
      'Interned Sans',
      'interner entry wins over the raw pool entry for the same id',
    );
    assert.equal(
      getUst1String(decoded, rowB.fontFamilyId),
      rawFamilyB,
      'gap id without an interner entry falls back to the raw 0-based pool',
    );
    assert.notEqual(rawFamilyA, rawFamilyB, 'fixture families differ');
  } finally {
    harness.dispose();
  }
});

test('M719: non-string kernel pool entries keep the existing missing-id failure', () => {
  const doc = buildDocumentFromHtml('<body><p>Press <kbd>K</kbd> now</p></body>');
  const harness = createKernelTestHarness([]);
  try {
    harness.resolveTree(doc.documentElement, { viewport: VP });
    const tables = harness.getStyleRecordV2SideTables();
    const kbd = findAll(doc.documentElement, (n) => String(n.tagName || n.localName || '').toLowerCase() === 'kbd')[0];
    const extrasRef = extrasRefOf(harness.getStyleRecordV2(kbd));
    assert.equal(tables.textExtras[extrasRef - 1].fontFamilyId, 1, '<kbd> stays on fontFamilyId 1');
    const custom = { ...tables, fontFamilies: [{ family: 'monospace' }, 42] };

    const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
    const hooks = { ...createResolverLayoutHooks(view, { viewport: VP }), getStyleRecordV2SideTables: () => custom };
    const ctx = buildLayoutCallContext({ viewport: VP }, hooks, {}, VP);
    ctx.measureTextRun = charWidth;
    const engine = captureEngine([]);
    try {
      assert.throws(
        () => engine.layoutTree(doc.documentElement, ctx),
        (err) => err instanceof RangeError
          && /UST1 stringPools\.fontFamilies\[1\] is missing/.test(err.message)
          || (err instanceof Error && err.name === 'LayoutEngineError' && err.cause instanceof RangeError
            && /UST1 stringPools\.fontFamilies\[1\] is missing/.test(err.cause.message)),
        'non-string pool entries are not used as strings',
      );
    } finally {
      engine.dispose();
    }
  } finally {
    harness.dispose();
  }
});
