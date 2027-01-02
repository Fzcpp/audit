// M753: ust1CategoryPools / ust1RemapTrackNames / appendResolverUst1Tables hot
// path allocation reduction (pre-sized pool arrays, hoisted key tables, no
// stale caching). Equivalence proof: every UST1 remap behavior stays 1:1 with
// the previous implementation, including live side-table mutation visibility.
import './wasm-default.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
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

const VP = { width: 800, height: 600 };
const WASM_BYTES = new Uint8Array(readFileSync(
  fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
));
const charWidth = (input) => ({ width: Array.from(String(input.text)).length * 8, height: 14 });

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueCoreProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

// Capture the raw UST1 words submitted through `air_layout_set_side_tables`.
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

function layoutOnce(doc, harness, tables) {
  const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
  const hooks = { ...createResolverLayoutHooks(view, { viewport: VP }), getStyleRecordV2SideTables: () => tables };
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
  return decodeUst1(captured[0]);
}

test('M753: hoisted gridTracks key tables remap named tracks through the kernel gridLineNames pool', () => {
  const doc = buildDocumentFromHtml('<body><p class="g"><span class="k">A</span><span class="k">B</span></p></body>');
  const rules = [
    {
      selector: '.g',
      declarations: {
        display: 'grid',
        'grid-template-columns': '[alpha] 100px [beta] 50px',
        'grid-template-rows': '[gamma] 40px',
        gap: '10px',
        width: '300px',
      },
      media: null,
      order: 0,
    },
    { selector: '.k', declarations: { height: '10px' }, media: null, order: 1 },
  ];
  const harness = createKernelTestHarness(rules);
  try {
    harness.resolveTree(doc.documentElement, { viewport: VP });
    const base = harness.getStyleRecordV2SideTables();
    assert.deepEqual(base.gridLineNames, ['alpha', 'beta', 'gamma'], 'kernel emits the 0-based gridLineNames pool');
    assert.equal(getStyleRecordV2Interner(base).gridLineNames.size, 0, 'kernel resolver leaves the JS interner empty');
    const decoded = layoutOnce(doc, harness, base);
    const row = decoded.tables.gridTracks[0];
    assert.equal(row.tracks.length, 4, 'tracks row count preserved');
    assert.equal(getUst1String(decoded, row.tracks[0].nameIds[0]), 'alpha', 'tracks[0] lineNames -> alpha');
    assert.equal(getUst1String(decoded, row.tracks[2].nameIds[0]), 'beta', 'tracks[2] lineNames -> beta');
    assert.equal(getUst1String(decoded, row.columnTracks[0].nameIds[0]), 'alpha', 'columnTracks[0] -> alpha');
    assert.equal(getUst1String(decoded, row.columnTracks[2].nameIds[0]), 'beta', 'columnTracks[2] -> beta');
    assert.equal(getUst1String(decoded, row.rowTracks[0].nameIds[0]), 'gamma', 'rowTracks[0] -> gamma');
    assert.equal(row.tracks[1].kind, row.columnTracks[1].kind, 'length track kinds preserved');
    assert.equal(row.tracks[1].value, 100, 'length track value preserved');
    assert.equal(row.rowTracks[1].value, 40, 'row length track value preserved');
  } finally {
    harness.dispose();
  }
});

test('M753: grid placement GridLine names remap through the hoisted line-key table', () => {
  const doc = buildDocumentFromHtml('<body><p class="g"><span class="k">A</span></p></body>');
  const rules = [
    {
      selector: '.g',
      declarations: {
        display: 'grid',
        'grid-template-columns': '[alpha] 100px [beta] 50px',
        'grid-template-rows': '[gamma] 40px',
        width: '300px',
      },
      media: null,
      order: 0,
    },
    {
      selector: '.k',
      declarations: { height: '10px', 'grid-column': 'alpha / beta', 'grid-row': 'gamma' },
      media: null,
      order: 1,
    },
  ];
  const harness = createKernelTestHarness(rules);
  try {
    harness.resolveTree(doc.documentElement, { viewport: VP });
    const base = harness.getStyleRecordV2SideTables();
    const decoded = layoutOnce(doc, harness, base);
    const rows = decoded.tables.gridTracks;
    assert.ok(rows.length >= 1, 'gridTracks rows present');
    const placed = rows.find((r) => r.columnStart && r.columnStart.kind === 3);
    assert.ok(placed, 'named placement row present');
    assert.equal(getUst1String(decoded, placed.columnStart.name), 'alpha', 'columnStart -> alpha');
    assert.equal(getUst1String(decoded, placed.columnEnd.name), 'beta', 'columnEnd -> beta');
    assert.equal(getUst1String(decoded, placed.rowStart.name), 'gamma', 'rowStart -> gamma');
    assert.equal(getUst1String(decoded, placed.rowEnd.name), 'gamma', 'rowEnd -> gamma');
    assert.equal(placed.columnStart.kind, 3, 'GridLine kind preserved');
    assert.equal(placed.columnStart.value, 1, 'GridLine nth preserved');
  } finally {
    harness.dispose();
  }
});

test('M753: pool arrays are rebuilt from live side tables on every layout (no stale cache)', () => {
  const doc = buildDocumentFromHtml('<body><p>Press <kbd>K</kbd> now</p></body>');
  const harness = createKernelTestHarness([]);
  try {
    harness.resolveTree(doc.documentElement, { viewport: VP });
    const base = harness.getStyleRecordV2SideTables();
    const first = layoutOnce(doc, harness, base);
    const firstId = first.tables.textExtras[0].fontFamilyId;
    assert.ok(firstId > 0, 'baseline fontFamilyId is remapped');
    assert.equal(getUst1String(first, firstId), 'monospace', 'baseline family resolves through the kernel 0-based pool');

    // Mutate the same side-tables object in place: the interner map entry wins
    // over the raw pool on the very next layout call (no cached pools).
    const state = styleRecordV2TablesState(base);
    state.fontFamilies.set('Live Sans', firstId);
    const second = layoutOnce(doc, harness, base);
    assert.equal(
      getUst1String(second, second.tables.textExtras[0].fontFamilyId),
      'Live Sans',
      'interner entry wins after in-place mutation of the same tables object',
    );
    state.fontFamilies.delete('Live Sans');
    const third = layoutOnce(doc, harness, base);
    assert.equal(
      getUst1String(third, third.tables.textExtras[0].fontFamilyId),
      'monospace',
      'removing the interner entry falls back to the raw pool again',
    );
    assert.deepEqual(
      third.strings.slice().sort(),
      first.strings.slice().sort(),
      'repeated layouts produce the same UST1 string pool set',
    );

    // Non-string raw pool entries keep the interner-only behavior (missing id).
    const nonString = { ...base, fontFamilies: [{ family: 'monospace' }, 42] };
    assert.throws(
      () => layoutOnce(doc, harness, nonString),
      (err) => err instanceof RangeError && /UST1 stringPools\.fontFamilies\[1\] is missing/.test(err.message),
      'non-string raw pool entries are not used as strings',
    );

    // Empty raw pools keep null pools: a live fontFamilyId=1 then resolves
    // through the interner (which is empty here) and fails as missing.
    const emptyTables = { ...base, fontFamilies: [], gridLineNames: [], resources: [] };
    assert.throws(
      () => layoutOnce(doc, harness, emptyTables),
      (err) => err instanceof RangeError && /UST1 stringPools\.fontFamilies\[1\] is missing/.test(err.message),
      'empty raw pools keep null pools (no allocation) and fail as missing',
    );
  } finally {
    harness.dispose();
  }
});
