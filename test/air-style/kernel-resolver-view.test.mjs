/**
 * M260 style-kernel resolver view (`createStyleKernelResolverView`): the
 * resolver-shaped view the assembly consumes in kernel-only mode (no JS engine
 * fallback path).
 * Covers the unsupported-member omission (fail-closed stubs never reached by
 * `typeof x === 'function'` consumers), supported-member forwarding, the
 * `omit` option for v1-slot consumers, and invalid-option negatives.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  STYLE_KERNEL_RESOLVER_BINDING_KEYS,
  STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS,
  createStyleKernelResolver,
  createStyleKernelResolverView,
  isStyleKernelResolver,
} from '../../src/air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from './helpers.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
let cachedCoreModule = null;
function coreBinding() {
  if (cachedCoreModule === null) cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
  const instance = new WebAssembly.Instance(cachedCoreModule, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function apr1FromRules(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function makeFacade() {
  return createStyleKernelResolver({
    core: coreBinding(),
    precompiledRules: apr1FromRules([
      { selector: '.a', declarations: { color: '#112233', display: 'flex' } },
      { selector: '.a::before', declarations: { content: '"x"' } },
    ]),
  });
}

const EXPECTED_UNSUPPORTED = [
  'getBoxExtras', 'getTableSpan', 'getCalcLengths', 'getMathLengthDecomps',
  'getSideTables', 'setRules',
];
const EXPECTED_SUPPORTED_FUNCTIONS = [
  'resolveTree', 'resolveDirty', 'expandDirty', 'resolveNode', 'resolvePseudo',
  'getStyleRecordV2', 'getStyleRecordV2Error', 'getStyleRecordV2SideTables',
  'getRootFontSize', 'getTextOverflow', 'getVerticalAlign', 'getFlexBasis',
  'getTableStyle', 'getPseudoRules', 'getPseudoContent',
  'getMarginAuto', 'getGridStyle', 'getBackgroundLayers', 'getStyleShadows',
  'getAnimationStyle', 'getFlexStyle', 'getAlignSelf', 'getAlignContent',
  'getFlexOrder', 'getAspectRatio', 'getTextStyle', 'getComputedBox',
  'invalidate', 'invalidateAll', 'invalidatePseudoState', 'resetStats', 'report', 'dispose',
];

test('M260 unsupported method list mirrors the facade fail-closed stubs', () => {
  assert.equal(Object.isFrozen(STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS), true);
  assert.deepEqual([...STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS], EXPECTED_UNSUPPORTED);
  for (const key of ['core', 'exports', 'memory', 'wasmBytes', 'wasmModule', 'bridge', 'adapter']) {
    assert.ok(STYLE_KERNEL_RESOLVER_BINDING_KEYS.includes(key), `binding keys include ${key}`);
  }
  assert.equal(Object.isFrozen(STYLE_KERNEL_RESOLVER_BINDING_KEYS), true);
  const facade = makeFacade();
  for (const name of EXPECTED_UNSUPPORTED) {
    assert.equal(typeof facade[name], 'function', `facade defines fail-closed stub ${name}`);
    assert.throws(
      () => facade[name](),
      (err) => err instanceof StyleKernelResolverError && err.code === STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD,
      `facade.${name} throws UNSUPPORTED_METHOD`,
    );
  }
});

test('M260 resolver view omits unsupported members and forwards the supported surface', () => {
  const facade = makeFacade();
  const view = createStyleKernelResolverView(facade);
  assert.equal(Object.isFrozen(view), true);
  assert.equal(isStyleKernelResolver(view), true);
  assert.equal(view.name, 'style-kernel-resolver');
  assert.equal(view.mode, facade.mode);
  assert.equal(view.kernelKind, facade.kernelKind);
  assert.equal(view.kernelFacade, facade, 'kernelFacade exposes the underlying facade');
  assert.equal(Object.keys(view).includes('kernelFacade'), false, 'kernelFacade is non-enumerable');

  // Unsupported stubs are absent: `typeof resolver.getBoxExtras === 'function'`
  // style gating reads as "unavailable" instead of invoking a throwing stub.
  for (const name of EXPECTED_UNSUPPORTED) {
    assert.equal(name in view, false, `view hides unsupported member ${name}`);
    assert.equal(view[name], undefined);
  }
  for (const name of EXPECTED_SUPPORTED_FUNCTIONS) {
    assert.equal(typeof view[name], 'function', `view forwards ${name}`);
  }
  assert.equal(typeof view.generation, 'number');
  assert.equal(typeof view.stats, 'object');
  assert.equal(view.disposed, false);

  // Method forwarding reaches the facade (same row, same side tables).
  const root = doc([el('div', { className: 'a' })]);
  const viewport = { width: 1000, height: 800 };
  const viewResult = view.resolveTree(root, { viewport });
  assert.equal(viewResult.styles, null);
  const node = root.childNodes[0];
  assert.deepEqual(Array.from(viewResult.stylesV2.get(node)), Array.from(facade.getStyleRecordV2(node)));
  assert.equal(view.getStyleRecordV2SideTables(), facade.getStyleRecordV2SideTables());
  assert.deepEqual(Array.from(view.resolveNode(node, { viewport })), Array.from(facade.resolveNode(node, { viewport })));
  assert.deepEqual(
    view.getPseudoRules().map((rule) => rule.pseudoElement),
    facade.getPseudoRules().map((rule) => rule.pseudoElement),
  );
  assert.equal(view.report().name, facade.report().name);
  assert.equal(view.report().mode, facade.report().mode);
  assert.equal(view.stats.recomputedCount, facade.stats.recomputedCount);
  assert.equal(view.dispose(), true);
  assert.equal(view.disposed, true);
});

test('M260 resolver view omit option hides supported members without mutating the facade', () => {
  const facade = makeFacade();
  const view = createStyleKernelResolverView(facade, { omit: ['resolveNode'] });
  assert.equal('resolveNode' in view, false, 'omitted member hidden from the view');
  assert.equal(view.resolveNode, undefined);
  assert.equal(typeof facade.resolveNode, 'function', 'facade keeps the omitted member');
  assert.equal(typeof view.resolvePseudo, 'function');
  assert.equal(typeof view.getStyleRecordV2, 'function');
  assert.equal(typeof view.getPseudoContent, 'function');
  assert.equal(Object.isFrozen(view), true);
});

test('M347 layout-hook view (omit resolveNode) stays v2-native through the M309 facade getters', () => {
  const facade = makeFacade();
  const hookView = createStyleKernelResolverView(facade, { omit: ['resolveNode'] });
  // Every getter the assembly layout hooks gate on (`typeof resolver.x ===
  // 'function'`) is exposed on the hook view even though `resolveNode` is
  // omitted, so the hooks run over the 128-word v2 rows / UST1 rows instead
  // of falling back to v1 slot reads.
  const layoutHookGetters = [
    'getStyleRecordV2', 'getStyleRecordV2SideTables', 'getRootFontSize', 'getTextOverflow',
    'getVerticalAlign', 'getFlexBasis', 'getTableStyle', 'getPseudoRules', 'getPseudoContent',
    'getMarginAuto', 'getGridStyle', 'getBackgroundLayers', 'getStyleShadows', 'getAnimationStyle',
    'getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder', 'getAspectRatio',
    'getTextStyle', 'getComputedBox',
  ];
  for (const name of layoutHookGetters) {
    assert.equal(typeof hookView[name], 'function', `hook view exposes ${name}`);
  }
  // `resolvePseudo` returns the 128-word v2 row (the pseudo paint/layout v2
  // path) and `resolveNode` is only hidden on the hook view, not the resolver
  // view the pseudo paint bridge consumes.
  const root = doc([el('div', { className: 'a' })]);
  const viewport = { width: 1000, height: 800 };
  facade.resolveTree(root, { viewport });
  const node = root.childNodes[0];
  const pseudoRow = hookView.resolvePseudo(node, '::before', { viewport });
  assert.ok(pseudoRow instanceof Uint32Array, 'resolvePseudo returns a Uint32Array row');
  assert.equal(pseudoRow.length, 128, 'resolvePseudo returns the 128-word v2 row');
  assert.deepEqual(Array.from(pseudoRow), Array.from(facade.getStyleRecordV2(node, '::before')));
  // `getMarginAuto` / `getGridStyle` / `getAspectRatio` answer over v2 rows.
  assert.deepEqual(
    hookView.getMarginAuto(node, { viewport }),
    facade.getMarginAuto(node, { viewport }),
    'getMarginAuto forwards over v2 words',
  );
  assert.equal(hookView.getGridStyle(node), null, 'non-grid node has no grid side row');
  assert.equal(hookView.getAspectRatio(node, { viewport }), undefined, 'undeclared aspect-ratio');
  assert.equal(hookView.getFlexStyle(node, { viewport }), undefined, 'undeclared flex style');
});

test('M347 resolveNode / resolvePseudo reuse the resolved snapshot for the same context key', () => {
  const facade = makeFacade();
  const root = doc([el('div', { className: 'a' })]);
  const viewport = { width: 1000, height: 800 };
  const first = facade.resolveTree(root, { viewport });
  const node = root.childNodes[0];
  const row = first.stylesV2.get(node);
  assert.ok(row instanceof Uint32Array);
  // Same normalized context key: the row instance is reused (no full
  // re-resolve per node/pseudo lookup in the layout + paint paths).
  const viaNode = facade.resolveNode(node, { viewport });
  assert.equal(viaNode, row, 'resolveNode reuses the snapshot row');
  const viaPseudo = facade.resolvePseudo(node, '::before', { viewport });
  assert.equal(viaPseudo, facade.getStyleRecordV2(node, '::before'));
  // A changed viewport re-resolves.
  const changed = facade.resolveNode(node, { viewport: { width: 500, height: 400 } });
  assert.notEqual(changed, row, 'a changed viewport re-resolves');
  // An opaque pseudo-state source is never cache-reused.
  const opaque = facade.resolvePseudo(node, '::before', { viewport, pseudoStates: () => [] });
  assert.ok(opaque === null || opaque instanceof Uint32Array);
});

test('M260 resolver view fails closed on invalid facade/options', () => {
  const expectInvalid = (fn, detailsKey, label) => {
    assert.throws(
      fn,
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS
        && (detailsKey === undefined || err.details.key === detailsKey),
      label,
    );
  };
  expectInvalid(() => createStyleKernelResolverView(null), 'facade', 'null facade');
  expectInvalid(() => createStyleKernelResolverView({}), 'facade', 'plain object facade');
  expectInvalid(
    () => createStyleKernelResolverView({ name: 'style-kernel-resolver' }),
    'facade',
    'facade-shaped object without resolveTree',
  );
  const facade = makeFacade();
  expectInvalid(() => createStyleKernelResolverView(facade, 'bad'), 'options', 'non-object options');
  expectInvalid(() => createStyleKernelResolverView(facade, { omit: 'resolveNode' }), 'omit', 'omit must be array');
  expectInvalid(() => createStyleKernelResolverView(facade, { omit: [''] }), 'omit', 'omit entries non-empty');
  expectInvalid(() => createStyleKernelResolverView(facade, { omit: [1] }), 'omit', 'omit entries strings');
});
