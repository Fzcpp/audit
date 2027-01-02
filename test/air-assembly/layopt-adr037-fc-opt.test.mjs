// ADR-037 (M1218): layout-options fail-closed single path — zero exception swallows,
// zero error-path fallback legs. Verifies:
//   - exported names, arities and hook shapes are preserved;
//   - typed kernel / value-core errors propagate by identity (code + class intact);
//   - plain host/kernel/getter faults throw typed AirAssemblyError with stable
//     UPPER_SNAKE code and `cause` chain, never collapsing to defaults;
//   - alternate channels (side-record lookups, fallback grid reads, getAttribute,
//     inline var() fallbacks) are NEVER invoked once a primary channel throws;
//   - CSS/DOM absence & syntactically invalid values keep their spec defaults;
//   - source-mutant negative: re-injecting a legacy swallow catch changes behavior,
//     proving the assertions detect reintroduced swallows.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

import * as layoutOptions from '../../src/air-assembly/layout-options.mjs';
import {
  collectLayoutExtrasRow,
  createResolverLayoutHooks,
  resolveAssemblyLayoutCoreOptions,
  serializeGridTrack,
} from '../../src/air-assembly/layout-options.mjs';
import { AirAssemblyError, AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { StyleKernelResolverError, STYLE_KERNEL_RESOLVER_ERROR } from '../../src/air-style/kernel-common.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const VP = { width: 800, height: 600 };
const NODE = { nodeType: 1, tagName: 'DIV' };

const priorProvider = getValueCoreAdapterProvider();
let adapter = null;

before(() => {
  const wasmBytes = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  adapter = createValueCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  setValueCoreAdapterProvider(adapter);
});

after(() => {
  setValueCoreAdapterProvider(priorProvider);
});

function assertTypedFailure(run, expectedCause) {
  assert.throws(run, (err) => {
    assert.ok(err instanceof AirAssemblyError, `expected AirAssemblyError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(typeof err.code, 'string');
    assert.match(err.code, /^[A-Z][A-Z0-9_]+$/);
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED);
    assert.equal(err.cause, expectedCause, 'cause preserves original thrown error identity');
    return true;
  });
}

test('ADR-037 M1218: public API surface and function arities are unchanged', () => {
  const expectedKeys = [
    'LAYOUT_CORE_ABI_VERSION_V5', 'LAYOUT_CORE_BINDING_KEYS',
    'LAYOUT_CORE_CAP_ARENA_HANDOFF', 'LAYOUT_CORE_CAP_FONT', 'LAYOUT_CORE_CAP_LAYOUT',
    'LAYOUT_CORE_CAP_RENDER', 'LAYOUT_CORE_CAP_RENDER_BG_GEOMETRY',
    'LAYOUT_CORE_CAP_RENDER_FILTERS_GROUPS', 'LAYOUT_CORE_CAP_RENDER_FILTER_MATRIX',
    'LAYOUT_CORE_CAP_RENDER_RESOURCES', 'LAYOUT_CORE_KNOWN_CAP_MASK', 'LAYOUT_CORE_KNOWN_CAP_MASK_V5',
    'LAYOUT_EXPORTS_KEYS', 'LAYOUT_EXTRAS_F32_UNSET', 'LAYOUT_EXTRAS_FLAG',
    'LAYOUT_EXTRAS_FONT_STYLE_CODES', 'LAYOUT_EXTRAS_HEADER_WORDS', 'LAYOUT_EXTRAS_MAGIC',
    'LAYOUT_EXTRAS_MARGIN_BIT', 'LAYOUT_EXTRAS_MATH_PROPS', 'LAYOUT_EXTRAS_MATH_STRIDE_U32',
    'LAYOUT_EXTRAS_MATH_TYPES', 'LAYOUT_EXTRAS_OVERFLOW_WRAP_CODES', 'LAYOUT_EXTRAS_STRIDE_U32',
    'LAYOUT_EXTRAS_VERSION', 'LAYOUT_EXTRAS_WORD_BREAK_CODES', 'LAYOUT_FORWARD_KEYS',
    'LAYOUT_INJECTION_KEYS', 'LAYOUT_INSTANCE_KEYS', 'LAYOUT_MEMORY_KEYS', 'LAYOUT_WASM_HOST_KEYS',
    'LAYOUT_WASM_SOURCE_KEYS', 'adaptGridStyleRecord', 'bindLayoutExportsMemory',
    'buildLayoutCallContext', 'collectLayoutExtrasRow', 'createResolverLayoutHooks',
    'encodeLayoutExtrasStream', 'resolveAssemblyLayoutCoreOptions', 'serializeGridTrack',
    'serializeGridTrackList',
  ];
  assert.deepEqual(Object.keys(layoutOptions).sort(), [...expectedKeys].sort());
  assert.equal(createResolverLayoutHooks.length, 1);
  assert.equal(layoutOptions.buildLayoutCallContext.length, 2);
  assert.equal(collectLayoutExtrasRow.length, 5);
  assert.equal(layoutOptions.encodeLayoutExtrasStream.length, 1);
  assert.equal(serializeGridTrack.length, 1);
  assert.equal(resolveAssemblyLayoutCoreOptions.length, 2);
});

test('ADR-037 M1218: mutation negative — throwing host/kernel/getter faults propagate with cause and fallback spies stay 0', () => {
  const boomLookup = new Error('hostile _lookupSideEntry fault');
  let sideFallbackCalls = 0;
  const hooksLookup = createResolverLayoutHooks({
    _lookupSideEntry() { throw boomLookup; },
    getAspectRatio: undefined,
  }, { viewport: VP });
  assertTypedFailure(() => hooksLookup.getAspectRatio(NODE, VP), boomLookup);

  const boomAccessor = new Error('getAspectRatio accessor fault');
  const hooksAccessor = createResolverLayoutHooks({
    getAspectRatio() { throw boomAccessor; },
    _lookupSideEntry() { sideFallbackCalls += 1; return { effective: new Map([['aspect-ratio', '3 / 4']]) }; },
  }, { viewport: VP });
  assertTypedFailure(() => hooksAccessor.getAspectRatio(NODE, VP), boomAccessor);
  assert.equal(sideFallbackCalls, 0, 'side-record fallback never invoked when accessor throws');

  const boomGetter = new Error('effective map getter fault');
  const hooksGetter = createResolverLayoutHooks({
    _lookupSideEntry: () => Object.defineProperty({}, 'effective', {
      get() { throw boomGetter; },
    }),
  }, { viewport: VP });
  assertTypedFailure(() => hooksGetter.getTextOverflow(NODE, VP), boomGetter);

  const boomMapGet = new Error('effective.get trap fault');
  const hooksMapGet = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ effective: { get() { throw boomMapGet; } } }),
  }, { viewport: VP });
  assertTypedFailure(() => hooksMapGet.getVerticalAlign(NODE, VP), boomMapGet);

  const boomSpanAttr = new Error('getAttribute fault');
  let attrFallbacks = 0;
  const hooksSpan = createResolverLayoutHooks({
    getTableSpan() { throw boomSpanAttr; },
  }, { viewport: VP });
  assertTypedFailure(() => hooksSpan.getTableSpan(NODE, VP), boomSpanAttr);

  const spanBoom = new Error('IDL colSpan getter fault');
  const spanNode = Object.defineProperty({ nodeType: 1, tagName: 'TD' }, 'colSpan', {
    get() { throw spanBoom; },
  });
  spanNode.getAttribute = () => { attrFallbacks += 1; return '4'; };
  const spanHooks2 = createResolverLayoutHooks({ _lookupSideEntry: () => null }, { viewport: VP });
  assertTypedFailure(() => spanHooks2.getTableSpan(spanNode, VP), spanBoom);
  assert.equal(attrFallbacks, 0, 'getAttribute fallback never runs after IDL getter throws');

  const boomCustom = new Error('rawCustom iterator fault');
  const customVars = new Map([['--ls', '5px']]);
  const rawCustomProxy = new Proxy(customVars, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator) throw boomCustom;
      return Reflect.get(target, prop, receiver);
    },
  });
  const customEntry = {
    effective: new Map(),
    rawCustom: rawCustomProxy,
  };
  const customNode = { nodeType: 1, tagName: 'DIV', className: 'x', style: '', parentNode: null };
  const hooksCustom = createResolverLayoutHooks({
    _rules: [{
      ast: parseSelectorList('.x'),
      media: null,
      order: 0,
      declarations: [{ prop: 'letter-spacing', value: 'var(--ls, 7px)' }],
    }],
    _lookupSideEntry: () => customEntry,
    resolveNode: () => null,
  }, { viewport: VP });
  assertTypedFailure(() => hooksCustom.getTextStyle(customNode, VP), boomCustom);

  const boomExtras = new Error('extras hook fault');
  let extrasPseudoCalls = 0;
  assertTypedFailure(() => collectLayoutExtrasRow(NODE, {
    getMarginAuto() { throw boomExtras; },
    getPseudoContent() { extrasPseudoCalls += 1; return 'x'; },
  }, VP), boomExtras);
  assert.equal(extrasPseudoCalls, 0, 'subsequent pseudo hook never called after margin-auto failure');

  const boomGrid = new Error('grid accessor fault');
  let resolveCalls = 0;
  const hooksGrid = createResolverLayoutHooks({
    _lookupSideEntry: () => null,
    getGridStyle() { throw boomGrid; },
    resolveNode() { resolveCalls += 1; return null; },
  }, { viewport: VP });
  assertTypedFailure(() => hooksGrid.getGridStyle(NODE, VP), boomGrid);
  assert.equal(resolveCalls, 0, 'resolveNode fallback revalidation never runs after getGridStyle throws');

  const boomText = new Error('text accessor fault');
  let parentResolvesAfterFault = 0;
  const parentNode = { nodeType: 1, tagName: 'DIV', parentNode: null };
  const childWithParent = { nodeType: 1, tagName: 'SPAN', parentNode };
  const hooksText = createResolverLayoutHooks({
    getTextStyle() { throw boomText; },
    resolveNode(n) {
      if (n === parentNode) parentResolvesAfterFault += 1;
      return null;
    },
    _lookupSideEntry(n) { return n === parentNode ? { fontSize: 20 } : null; },
  }, { viewport: VP });
  assertTypedFailure(() => hooksText.getTextStyle(childWithParent, VP), boomText);
  assert.equal(parentResolvesAfterFault, 0, 'parent style resolution fallback never runs after getTextStyle throws');
});

test('ADR-037 M1218: typed kernel and value-core errors propagate by identity (no rewrap, no swallow)', () => {
  const kernelErr = new StyleKernelResolverError(
    'disposed',
    STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
    { operation: 'getTableStyle' },
  );
  const kernelHooks = createResolverLayoutHooks({
    getTableStyle() { throw kernelErr; },
    _lookupSideEntry: () => ({ tableStyle: { tableLayout: 'fixed' } }),
  }, { viewport: VP });
  assert.throws(() => kernelHooks.getTableStyle(NODE, VP), (err) => err === kernelErr);

  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.throws(
      () => serializeGridTrack({ type: 'length', value: 4, unit: 'pt' }),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    const fontHooks = createResolverLayoutHooks({
      getTextStyle: () => ({ fontStyle: 'italic' }),
    }, { viewport: VP });
    assert.throws(
      () => fontHooks.getTextStyle(NODE, VP),
      (err) => err instanceof ValueCoreAdapterError,
    );
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('ADR-037 M1218: binding option/probe getters and abi/capability probes fail closed with typed error and cause', () => {
  const optionBoom = new Error('layoutCore getter threw');
  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({
      get layoutCore() { throw optionBoom; },
    }, {}),
    (err) => err instanceof AirAssemblyError
      && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID
      && err.cause === optionBoom,
  );

  const abiBoom = new Error('abi probe fault');
  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({
      layoutCore: {
        exports: {
          air_core_abi_version() { throw abiBoom; },
        },
        capabilities: 2,
      },
    }, {}),
    (err) => err instanceof AirAssemblyError
      && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID
      && err.cause === abiBoom,
  );

  const capBoom = new Error('capabilities probe fault');
  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({
      layoutCore: {
        exports: {
          air_core_abi_version() { return 5; },
          air_core_capabilities() { throw capBoom; },
        },
      },
    }, {}),
    (err) => err instanceof AirAssemblyError
      && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID
      && err.cause === capBoom,
  );
});

test('ADR-037 M1218: CSS absence and invalid-value defaults remain non-exceptional contract', () => {
  const plainHooks = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ effective: new Map([['aspect-ratio', 'auto'], ['text-overflow', 'bogus']]) }),
  }, { viewport: VP });
  assert.equal(plainHooks.getAspectRatio(NODE, VP), undefined);
  assert.equal(plainHooks.getTextOverflow(NODE, VP), undefined);

  const absentHooks = createResolverLayoutHooks({
    _lookupSideEntry: () => null,
    resolveNode: () => null,
  }, { viewport: VP });
  assert.equal(absentHooks.getAspectRatio(NODE, VP), undefined);
  assert.equal(absentHooks.getGridStyle(NODE, VP), null);

  const layoutEmpty = createResolverLayoutHooks({}, { viewport: VP });
  assert.equal(layoutEmpty.getRootFontSize(NODE, VP), undefined);
  assert.equal(layoutEmpty.getFlexBasis(NODE, VP), undefined);

  const spanDefaultNode = {
    nodeType: 1,
    tagName: 'TD',
    colSpan: Number.NaN,
    getAttribute: () => 'not-a-number',
  };
  assert.deepEqual(
    createResolverLayoutHooks({ _lookupSideEntry: () => null }, { viewport: VP }).getTableSpan(spanDefaultNode, VP),
    { colSpan: 1, rowSpan: 1 },
  );
});

test('ADR-037 M1218: source carries no rethrowKernelFailure filter and mutant swallow is caught by assertions', async () => {
  const currentSource = fs.readFileSync(new URL('../../src/air-assembly/layout-options.mjs', import.meta.url), 'utf8');
  assert.equal(currentSource.includes('rethrowKernelFailure'), false, 'no selective kernel-failure filter remains');
  assert.ok(!currentSource.includes('\r'), 'pure LF source');

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:src/air-assembly/layout-options.mjs`], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(baseSource.includes('rethrowKernelFailure(_lookupError)'), 'BASE_SHA baseline had the lookup swallow');

  const selfUrl = new URL('../../src/air-assembly/layout-options.mjs', import.meta.url).href;
  const target = '  function sideEntryOf(node, pseudoElement) {\n    if (!hasResolver || typeof resolver._lookupSideEntry !== \'function\') return undefined;\n    return resolver._lookupSideEntry(node, pseudoElement);\n  }';
  assert.ok(currentSource.includes(target), 'sideEntryOf body present for mutation');
  const mutantSource = currentSource.replace(
    target,
    '  function sideEntryOf(node, pseudoElement) {\n    if (!hasResolver || typeof resolver._lookupSideEntry !== \'function\') return undefined;\n    try { return resolver._lookupSideEntry(node, pseudoElement); } catch (_mutant) { return null; }\n  }',
  );
  assert.notEqual(mutantSource, currentSource, 'mutant source differs from current');
  const rewritten = mutantSource.replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, spec) => `from '${new URL(spec, selfUrl).href}'`);
  const mutantModule = await import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);

  const boom = new Error('mutation-injected lookup fault');
  const resolver = {
    _lookupSideEntry() { throw boom; },
    resolveNode: () => null,
  };
  const liveHooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assertTypedFailure(() => liveHooks.getAspectRatio(NODE, VP), boom);

  const mutantHooks = mutantModule.createResolverLayoutHooks(resolver, { viewport: VP });
  assert.doesNotThrow(() => mutantHooks.getAspectRatio(NODE, VP));
  assert.equal(mutantHooks.getAspectRatio(NODE, VP), undefined, 'mutant swallows fault into undefined fallback — killed by assertions above');
});
