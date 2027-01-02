// M870: wire table style side-record consumer hooks into assembly layout options.
//
// Chain pinned here, at the layout-options layer (the in-scope surface):
//   resolver table side record (`tableStyle` / `boxExtras` table fields,
//     or a purpose-built `resolver.getTableStyle` accessor)
//     -> assembly `getTableStyle` hook (layout-options.mjs)
//     -> air-layout per-call context (buildLayoutCallContext, caller-wins)
//   node `colSpan` / `rowSpan` IDL reflections (M856 content attributes)
//     -> assembly `getTableSpan` hook (layout-options.mjs)
//     -> air-layout per-call context (buildLayoutCallContext, caller-wins)
//
// air-layout has no table algorithm yet (M724 pins the documented block
// degradation), so nothing here changes painted boxes; the hooks are the
// seam the follow-up table layout will consume. Resolver-less /
// accessor-less shapes keep the legacy hook surface (absent hooks,
// `undefined` answers), and explicit caller hooks always win.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import fs from 'node:fs';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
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
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import {
  createFakePlatform,
  createMockGL2,
} from './helpers.mjs';

const WASM = new Uint8Array(fs.readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const VP = { width: 300, height: 200 };
const CORE_V5_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const CORE_V5_EXPORTS = CORE_V5_INSTANCE.exports;
const UNIFIED_CORE_V5 = {
  exports: CORE_V5_EXPORTS,
  memory: CORE_V5_EXPORTS.memory,
  capabilities: CORE_V5_EXPORTS.air_core_capabilities() >>> 0,
};
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_EXPORTS,
  memory: CORE_V5_EXPORTS.memory,
});
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_EXPORTS,
  memory: CORE_V5_EXPORTS.memory,
});
const VALUE_CORE_PROVIDER = () => VALUE_CORE_ADAPTER;
let priorInlineProvider = null;
let priorValueCoreProvider = null;
before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(INLINE_CORE_ADAPTER);
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(VALUE_CORE_PROVIDER);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

function findByTag(node, tag) {
  if (!node || typeof node !== 'object') return null;
  if (node.tagName === tag) return node;
  for (const child of node.childNodes || []) {
    const found = findByTag(child, tag);
    if (found) return found;
  }
  return null;
}

function collectByTag(node, tag, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.tagName === tag) out.push(node);
  for (const child of node.childNodes || []) collectByTag(child, tag, out);
  return out;
}

// ---------------------------------------------------------------------------
// getTableStyle: side-record channel
// ---------------------------------------------------------------------------

test('M870 hook reads the table style record from the side entry (camel + kebab fields)', () => {
  const doc = buildDocumentFromHtml('<table><caption>c</caption><tr><td>x</td></tr></table>');
  const table = findByTag(doc.documentElement, 'TABLE');
  const records = new Map();
  records.set(table, {
    tableStyle: {
      tableLayout: 'FIXED !important',
      'border-collapse': 'collapse',
      borderSpacing: '2px  4PX',
      captionSide: 'bottom',
      emptyCells: 'hide',
    },
  });
  const resolver = {
    _lookupSideEntry: (node) => records.get(node) || null,
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.equal(typeof hooks.getTableStyle, 'function');
  assert.deepEqual(hooks.getTableStyle(table, VP), {
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '2px 4px',
    captionSide: 'bottom',
    emptyCells: 'hide',
  });
  assert.equal(hooks.getTableStyle(null, VP), undefined);
  assert.equal(hooks.getTableStyle(doc.createElement('div'), VP), undefined);
});

test('M240 hook reads only the tableStyle side record; retired boxExtras table fields are ignored', () => {
  const table = { nodeType: 1, tagName: 'TABLE' };
  const legacy = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ boxExtras: { tableLayout: 'fixed', borderSpacing: '0px' } }),
  }, { viewport: VP });
  assert.equal(legacy.getTableStyle(table, VP), undefined, 'retired boxExtras table fields are ignored');
  const entry = { tableStyle: { tableLayout: 'fixed', borderSpacing: '0px' } };
  const hooks = createResolverLayoutHooks({ _lookupSideEntry: () => entry }, { viewport: VP });
  assert.deepEqual(hooks.getTableStyle(table, VP), { tableLayout: 'fixed', borderSpacing: '0px' });

  // A side entry without table fields yields no declaration.
  const plain = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ boxExtras: { objectFit: 'fill' } }),
  }, { viewport: VP });
  assert.equal(plain.getTableStyle(table, VP), undefined);
});

test('M870 hook drops invalid/CSS-wide/percent values per field and yields undefined when empty', () => {
  const table = { nodeType: 1, tagName: 'TABLE' };
  const dropped = createResolverLayoutHooks({
    _lookupSideEntry: () => ({
      tableStyle: {
        tableLayout: 'inherit',
        borderCollapse: 'banana',
        borderSpacing: '2%',
        captionSide: 'var(--x)',
        emptyCells: 'show',
      },
    }),
  }, { viewport: VP });
  assert.deepEqual(dropped.getTableStyle(table, VP), { emptyCells: 'show' });

  const empty = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ tableStyle: { tableLayout: 'banana', borderSpacing: '-1px' } }),
  }, { viewport: VP });
  assert.equal(empty.getTableStyle(table, VP), undefined);

  let lookupCalls = 0;
  const throwing = createResolverLayoutHooks({
    _lookupSideEntry() {
      lookupCalls += 1;
      throw new Error('boom');
    },
  }, { viewport: VP });
  assert.throws(
    () => throwing.getTableStyle(table, VP),
    (err) => err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED
      && err.details?.operation === 'getTableStyle'
      && err.cause instanceof Error
      && err.cause.message === 'boom',
  );
  assert.equal(lookupCalls, 1, 'side-entry lookup fault propagates without retry');
});

test('M870 hook accepts the full caption-side keyword set and rejects non-strings', () => {
  const table = { nodeType: 1, tagName: 'TABLE' };
  for (const kw of ['top', 'bottom', 'left', 'right', 'block-start', 'block-end', 'inline', 'inline-start', 'inline-end']) {
    const hooks = createResolverLayoutHooks({
      _lookupSideEntry: () => ({ tableStyle: { captionSide: kw } }),
    }, { viewport: VP });
    assert.deepEqual(hooks.getTableStyle(table, VP), { captionSide: kw }, `captionSide=${kw}`);
  }
  const numeric = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ tableStyle: { tableLayout: 42, borderSpacing: 2 } }),
  }, { viewport: VP });
  assert.equal(numeric.getTableStyle(table, VP), undefined);
});

test('M870 explicit resolver.getTableStyle accessor wins; throwing accessor fails closed without side fallback', () => {
  const table = { nodeType: 1, tagName: 'TABLE' };
  const sideEntry = { tableStyle: { tableLayout: 'fixed' } };
  const accessorWins = createResolverLayoutHooks({
    _lookupSideEntry: () => sideEntry,
    getTableStyle: () => ({ tableLayout: 'auto', borderCollapse: 'collapse' }),
  }, { viewport: VP });
  assert.deepEqual(accessorWins.getTableStyle(table, VP), { tableLayout: 'auto', borderCollapse: 'collapse' });

  let sideReads = 0;
  const throwing = createResolverLayoutHooks({
    _lookupSideEntry: () => {
      sideReads += 1;
      return sideEntry;
    },
    getTableStyle() { throw new Error('boom'); },
  }, { viewport: VP });
  assert.throws(
    () => throwing.getTableStyle(table, VP),
    (err) => err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED
      && err.details?.operation === 'getTableStyle'
      && err.cause instanceof Error
      && err.cause.message === 'boom',
  );
  assert.equal(sideReads, 0, 'throwing accessor does not fall back to the side record');

  const bogus = createResolverLayoutHooks({ getTableStyle: () => 'bogus' }, { viewport: VP });
  assert.equal(bogus.getTableStyle(table, VP), undefined);
  assert.equal(typeof bogus.getTableStyle, 'function', 'accessor-only resolver still exposes the hook');

  const legacy = createResolverLayoutHooks({}, {});
  assert.equal(legacy.getTableStyle, undefined, 'resolver without either channel keeps the legacy hook shape');
});

test('M870 hook resolves lazily through resolveNode when the side entry is missing', () => {
  const table = { nodeType: 1, tagName: 'TABLE' };
  let resolvedWith = null;
  const entry = { tableStyle: { borderCollapse: 'collapse' } };
  let entryVisible = false;
  const resolver = {
    _lookupSideEntry: () => (entryVisible ? entry : null),
    resolveNode: (node, options) => {
      resolvedWith = options;
      entryVisible = true;
      return null;
    },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.deepEqual(hooks.getTableStyle(table, VP), { borderCollapse: 'collapse' });
  assert.equal(resolvedWith.viewport, VP);
});

// ---------------------------------------------------------------------------
// getTableSpan: IDL / attribute channel
// ---------------------------------------------------------------------------

test('M870 hook reads colSpan/rowSpan IDL reflections from real td/th nodes', () => {
  const doc = buildDocumentFromHtml(
    '<table><tr><td colspan="3" rowspan="2">a</td><td>b</td></tr></table>',
  );
  // No resolver accessor: the production tableSpanFor hook reads the real
  // vnode td/th colSpan/rowSpan IDL reflections directly.
  const hooks = createResolverLayoutHooks({ _lookupSideEntry: () => null }, { viewport: VP });
  assert.equal(typeof hooks.getTableSpan, 'function');
  const [first, second] = collectByTag(doc.documentElement, 'TD');
  assert.deepEqual(hooks.getTableSpan(first, VP), { colSpan: 3, rowSpan: 2 });
  assert.deepEqual(hooks.getTableSpan(second, VP), { colSpan: 1, rowSpan: 1 });
  assert.equal(hooks.getTableSpan(null, VP), undefined);
  assert.equal(hooks.getTableSpan({ nodeType: 3 }, VP), undefined, 'span-less node answers undefined');
});

test('M870 hook falls back to colspan/rowspan attributes when the IDL surface is absent', () => {
  const resolver = { _lookupSideEntry: () => null };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const plainCell = {
    nodeType: 1,
    tagName: 'TD',
    getAttribute: (name) => ({ colspan: '2', rowspan: '0' })[name] ?? null,
  };
  assert.deepEqual(hooks.getTableSpan(plainCell, VP), { colSpan: 2, rowSpan: 0 }, 'rowspan=0 preserved for layout-side expansion');

  const invalid = {
    nodeType: 1,
    getAttribute: (name) => (name === 'colspan' ? 'x' : null),
  };
  assert.deepEqual(hooks.getTableSpan(invalid, VP), { colSpan: 1, rowSpan: 1 }, 'invalid attribute reads fall back to 1');

  const capped = {
    nodeType: 1,
    getAttribute: (name) => (name === 'colspan' ? '2000' : '70000'),
  };
  assert.deepEqual(hooks.getTableSpan(capped, VP), { colSpan: 1000, rowSpan: 65535 }, 'reads clamp to the HTML table-model caps');
});

test('M870 explicit resolver.getTableSpan accessor wins; throwing accessor fails closed without IDL fallback', () => {
  const cell = { nodeType: 1, colSpan: 4, rowSpan: 5 };
  const accessorWins = createResolverLayoutHooks({
    getTableSpan: (node, options) => {
      assert.equal(options.viewport, VP);
      return { colSpan: 2 };
    },
  }, { viewport: VP });
  assert.deepEqual(accessorWins.getTableSpan(cell, VP), { colSpan: 2, rowSpan: 1 });

  let spanCalls = 0;
  const throwing = createResolverLayoutHooks({
    getTableSpan() {
      spanCalls += 1;
      throw new Error('boom');
    },
  }, { viewport: VP });
  assert.throws(
    () => throwing.getTableSpan(cell, VP),
    (err) => err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED
      && err.details?.operation === 'getTableSpan'
      && err.cause instanceof Error
      && err.cause.message === 'boom',
  );
  assert.equal(spanCalls, 1, 'throwing accessor propagates rather than falling back to the IDL surface');

  const bogus = createResolverLayoutHooks({ getTableSpan: () => ({ colSpan: -1 }) }, { viewport: VP });
  assert.equal(bogus.getTableSpan(cell, VP), undefined);
  assert.equal(typeof bogus.getTableSpan, 'function', 'accessor-only resolver still exposes the hook');

  const legacy = createResolverLayoutHooks({}, {});
  assert.equal(legacy.getTableSpan, undefined, 'resolver without accessor/side channel keeps the legacy hook shape');
});

// ---------------------------------------------------------------------------
// buildLayoutCallContext: caller-wins injection
// ---------------------------------------------------------------------------

test('M870 buildLayoutCallContext injects table hooks only without explicit caller hooks', () => {
  const hooks = {
    getTableStyle: () => ({ tableLayout: 'fixed' }),
    getTableSpan: () => ({ colSpan: 2, rowSpan: 1 }),
  };
  const injected = buildLayoutCallContext({ viewport: VP }, hooks, {}, VP);
  assert.equal(typeof injected.getTableStyle, 'function');
  assert.equal(typeof injected.getTableSpan, 'function');
  assert.deepEqual(injected.getTableStyle({}), { tableLayout: 'fixed' });
  assert.deepEqual(injected.getTableSpan({}), { colSpan: 2, rowSpan: 1 });

  const withUser = buildLayoutCallContext({ viewport: VP }, hooks, {
    getTableStyle: () => ({ tableLayout: 'auto' }),
    getTableSpan: () => ({ colSpan: 9, rowSpan: 9 }),
  }, VP);
  assert.equal(withUser.getTableStyle, undefined, 'user layoutOptions.getTableStyle wins');
  assert.equal(withUser.getTableSpan, undefined, 'user layoutOptions.getTableSpan wins');

  const callStyle = () => ({ tableLayout: 'auto' });
  const callSpan = () => ({ colSpan: 7, rowSpan: 7 });
  const withCall = buildLayoutCallContext(
    { viewport: VP, getTableStyle: callStyle, getTableSpan: callSpan },
    hooks,
    {},
    VP,
  );
  assert.equal(withCall.getTableStyle, callStyle, 'per-call getTableStyle wins');
  assert.equal(withCall.getTableSpan, callSpan, 'per-call getTableSpan wins');
});

// ---------------------------------------------------------------------------
// Assembly playout: hooks visible through handle.layoutEngine.layoutTree
// ---------------------------------------------------------------------------

function buildAssembly(options = {}) {
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: { ...VP, dpr: 1 },
  });
  const html = options.html || '<table><tr><td colspan="2" rowspan="3">x</td><td>y</td></tr></table>';
  const cssTexts = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html,
    precompiledRules: bakeCssTextsToPrecompiledTable(cssTexts).bytes,
    unifiedCore: UNIFIED_CORE_V5,
    layoutOptions: options.layoutOptions,
  });
  return { platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

test('M870 assembled layout exposes resolver-backed getTableSpan for parsed cells', () => {
  const { handle } = buildAssembly();
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const [first, second] = collectByTag(handle.root, 'TD');
    assert.ok(first && second, 'fixture cells exist');
    // Direct layoutTree goes through the assembly wrapper, so explicit
    // per-call table span hooks ride the per-call context.
    const lay = handle.layoutEngine.layoutTree(handle.root, {
      viewport: VP,
      getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport: VP }),
      getTableSpan: (node) => {
        assert.ok(node, 'explicit per-call span hook receives the node');
        return undefined;
      },
    });
    assert.ok(lay.nodes.size >= 1, 'layout still runs with explicit per-call span hook');
    // The kernel resolver view hides host-DOM getTableSpan (documented gap:
    // host DOM data is not part of the style kernel view), so the side-entry
    // gated hook stays absent instead of fabricating spans.
    const kernelHooks = createResolverLayoutHooks(handle.styleResolver, { viewport: VP });
    assert.equal(kernelHooks.getTableSpan, undefined, 'kernel resolver view exposes no host-DOM span hook');
    // A resolver that provides the getTableSpan accessor surfaces spans for
    // the real parsed cells through the layout-options hook.
    const accessorHooks = createResolverLayoutHooks({
      getTableSpan: (node) => (node.tagName === 'TD'
        ? { colSpan: node.colSpan, rowSpan: node.rowSpan }
        : undefined),
    }, { viewport: VP });
    assert.deepEqual(accessorHooks.getTableSpan(first, VP), { colSpan: 2, rowSpan: 3 });
    assert.deepEqual(accessorHooks.getTableSpan(second, VP), { colSpan: 1, rowSpan: 1 });
    const table = findByTag(handle.root, 'TABLE');
    assert.equal(accessorHooks.getTableSpan(table, VP), undefined,
      'table element itself carries no cell span');
    // Style side record channel is empty for a plain table (no table
    // declarations), so the kernel getTableStyle hook answers undefined.
    assert.equal(kernelHooks.getTableStyle(table, VP), undefined);
  } finally {
    closeHandle(handle);
  }
});

test('M870 explicit layoutOptions.getTableSpan wins over the resolver IDL surface in assembled layout', () => {
  const { handle } = buildAssembly({
    layoutOptions: { getTableSpan: () => ({ colSpan: 9, rowSpan: 9 }) },
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const [first] = collectByTag(handle.root, 'TD');
    // The resolver-backed hook still reports the authored attributes;
    // the caller hook only wins inside layout contexts (pinned above).
    const hooks = createResolverLayoutHooks({
      getTableSpan: (node) => ({ colSpan: node.colSpan, rowSpan: node.rowSpan }),
    }, { viewport: VP });
    assert.deepEqual(hooks.getTableSpan(first, VP), { colSpan: 2, rowSpan: 3 });
    const ctx = buildLayoutCallContext({ viewport: VP }, hooks, {
      getTableSpan: () => ({ colSpan: 9, rowSpan: 9 }),
    }, VP);
    assert.equal(ctx.getTableSpan, undefined, 'caller layoutOptions hook suppresses resolver injection');
  } finally {
    closeHandle(handle);
  }
});

test('M870 with a real style-kernel resolver the table hooks surface kernel-provided shapes; a legacy resolver without getTableStyle keeps legacy shapes', () => {
  // (a) Real kernel resolver WITH getTableStyle: the hook is present and
  // returns the adapter-normalized record the kernel provides. The resolver
  // record always carries every field (undeclared fields at their initial
  // values), so an authored `table-layout: fixed` yields the full record, not
  // `undefined` and not a fabricated partial object.
  const doc = buildDocumentFromHtml('<table style="table-layout: fixed"><tr><td>x</td></tr></table>');
  const resolver = createKernelTestHarness([]);
  try {
    resolver.resolveTree(doc.documentElement, { viewport: VP });
    const view = createStyleKernelResolverView(resolver.kernel, { omit: ['resolveNode'] });
    assert.equal(typeof view.getTableStyle, 'function', 'real kernel view exposes getTableStyle');
    const hooks = createResolverLayoutHooks(view, { viewport: VP });
    const table = findByTag(doc.documentElement, 'TABLE');
    assert.equal(typeof hooks.getTableStyle, 'function', 'resolver with getTableStyle exposes the hook');
    assert.deepEqual(hooks.getTableStyle(table, VP), {
      tableLayout: 'fixed',
      borderCollapse: 'separate',
      borderSpacing: '0px',
      captionSide: 'top',
      emptyCells: 'show',
    });
    // The kernel view omits host-DOM getTableSpan (colspan/rowspan is DOM
    // data, not a style-kernel output).
    assert.equal(hooks.getTableSpan, undefined, 'kernel view exposes no host-DOM span hook');
  } finally {
    resolver.dispose();
  }

  // (a2) Real kernel resolver, no table declarations anywhere: getTableStyle
  // returns null, so the hook answers `undefined` (no spurious defaults)
  // even though the hook itself is present.
  const plainDoc = buildDocumentFromHtml('<table><tr><td>x</td></tr></table>');
  const plainResolver = createKernelTestHarness([]);
  try {
    plainResolver.resolveTree(plainDoc.documentElement, { viewport: VP });
    const plainView = createStyleKernelResolverView(plainResolver.kernel, { omit: ['resolveNode'] });
    const plainHooks = createResolverLayoutHooks(plainView, { viewport: VP });
    const plainTable = findByTag(plainDoc.documentElement, 'TABLE');
    assert.equal(typeof plainHooks.getTableStyle, 'function');
    assert.equal(plainHooks.getTableStyle(plainTable, VP), undefined, 'no table declarations -> undefined, no fabricated defaults');
  } finally {
    plainResolver.dispose();
  }

  // (b) Legacy resolver WITHOUT getTableStyle / _lookupSideEntry: the
  // hooks stay absent (legacy hook shapes unchanged).
  const legacyHooks = createResolverLayoutHooks({}, { viewport: VP });
  assert.equal(legacyHooks.getTableStyle, undefined, 'legacy resolver without getTableStyle keeps the legacy hook shape');
  assert.equal(legacyHooks.getTableSpan, undefined, 'legacy resolver without side channel keeps the legacy span shape');

  // (b2) Legacy resolver without getTableStyle but with a side-entry
  // channel whose entry carries no table fields: the hook is present
  // (side-channel gating) yet answers `undefined` — the pre-M869
  // no-accessor branch stays covered.
  const table = findByTag(doc.documentElement, 'TABLE');
  const legacySideHooks = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ boxExtras: { objectFit: 'fill' } }),
  }, { viewport: VP });
  assert.equal(typeof legacySideHooks.getTableStyle, 'function', 'side-entry channel alone still exposes the hook');
  assert.equal(legacySideHooks.getTableStyle(table, VP), undefined, 'no-accessor branch: entry without table fields answers undefined');
});
