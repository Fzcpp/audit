/**
 * M260 style-kernel resolver view (`createStyleKernelResolverView`): the
 * resolver-shaped view the assembly consumes in `styleKernelMode: 'kernel'`.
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
  STYLE_KERNEL_RESOLVER_VIEW_MODE,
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

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url));
let cachedWasmBytes = null;
function wasmBytes() {
  if (cachedWasmBytes === null) cachedWasmBytes = new Uint8Array(readFileSync(WASM_PATH));
  return cachedWasmBytes;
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
    wasmBytes: wasmBytes(),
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
  assert.equal(STYLE_KERNEL_RESOLVER_VIEW_MODE, 'kernel');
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
  assert.equal(view.styleKernelMode, 'kernel');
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
