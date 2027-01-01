// RBK binding-leaf lock-in: assembly.mjs and host.mjs import the style-kernel
// binding surface straight from ../air-style/kernel-resolver.mjs and never from
// the retired JS engine facade ../air-style/resolver.mjs.
//
// 1. Source assertions: no static or dynamic import of air-style/resolver.mjs
//    (or the air-style index facade that re-exports it) in assembly.mjs or
//    host.mjs; the kernel-resolver import keeps the exact binding symbols.
// 2. Module surface: kernel-resolver.mjs exports the binding keys, the
//    resolver factory and the view factory, and defines them in its own source
//    as the single kernel binding implementation.
// 3. Real binding smoke on the committed unified core dist wasm:
//    createStyleKernelResolver + createStyleKernelResolverView resolve an
//    APR1 rule set into a 128-word v2 row with concrete decoded values, and
//    missing kernel bindings fail closed with a typed error.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as kernelResolverModule from '../../src/air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_BINDING_KEYS,
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { STYLE_V2_ENUM, STYLE_V2_UNIT, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from './helpers.mjs';

const ASSEMBLY_SOURCE_URL = new URL('../../src/air-assembly/assembly.mjs', import.meta.url);
const HOST_SOURCE_URL = new URL('../../src/air-webhost/host.mjs', import.meta.url);
const RESOLVER_SOURCE_URL = new URL('../../src/air-style/kernel-resolver.mjs', import.meta.url);
const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const BINDING_SYMBOLS = [
  'STYLE_KERNEL_RESOLVER_BINDING_KEYS',
  'createStyleKernelResolver',
  'createStyleKernelResolverView',
];
const VIEWPORT = { width: 1000, height: 800 };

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

function readWordAsFloat(row, wordIndex) {
  const bits = new Uint32Array([row[wordIndex] >>> 0]);
  return new Float32Array(bits.buffer)[0];
}

test('RBK assembly.mjs and host.mjs never import air-style/resolver.mjs', () => {
  for (const [label, sourceUrl] of [
    ['assembly.mjs', ASSEMBLY_SOURCE_URL],
    ['host.mjs', HOST_SOURCE_URL],
  ]) {
    const source = readFileSync(sourceUrl, 'utf8');
    assert.equal(source.includes('\r'), false, `${label} stays LF-only`);
    assert.equal(
      /from\s*['"][^'"]*air-style\/resolver\.mjs['"]/.test(source),
      false,
      `${label} must not statically import air-style/resolver.mjs`,
    );
    assert.equal(
      /import\s*\(\s*['"][^'"]*air-style\/resolver\.mjs['"]\s*\)/.test(source),
      false,
      `${label} must not dynamically import air-style/resolver.mjs`,
    );
    assert.equal(
      /from\s*['"][^'"]*air-style\/index\.mjs['"]/.test(source),
      false,
      `${label} must not route through the air-style index facade (it re-exports resolver.mjs)`,
    );
    const specifiers = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+|export\s+\*\s+from\s+|export\s*\{[^}]*\}\s*from\s*)['"]([^'"]+)['"]/g)]
      .map((match) => match[1]);
    for (const specifier of specifiers) {
      assert.equal(
        /(?:^|\/)air-style\/resolver\.mjs$/.test(specifier),
        false,
        `${label} must not reference air-style/resolver.mjs (got ${specifier})`,
      );
    }
    assert.ok(
      specifiers.includes('../air-style/kernel-resolver.mjs'),
      `${label} imports ../air-style/kernel-resolver.mjs`,
    );
  }

  const assemblySource = readFileSync(ASSEMBLY_SOURCE_URL, 'utf8');
  assert.match(
    assemblySource,
    /import\s*\{\s*STYLE_KERNEL_RESOLVER_BINDING_KEYS,\s*createStyleKernelResolver,\s*createStyleKernelResolverView,\s*\}\s*from\s*'\.\.\/air-style\/kernel-resolver\.mjs';/,
    'assembly.mjs binds all three kernel-resolver symbols from the leaf module',
  );

  const hostSource = readFileSync(HOST_SOURCE_URL, 'utf8');
  assert.match(
    hostSource,
    /import\s*\{\s*createStyleKernelResolver,\s*STYLE_KERNEL_RESOLVER_BINDING_KEYS,\s*\}\s*from\s*'\.\.\/air-style\/kernel-resolver\.mjs';/,
    'host.mjs binds createStyleKernelResolver and STYLE_KERNEL_RESOLVER_BINDING_KEYS from the leaf module',
  );
});

test('RBK kernel-resolver.mjs owns the three binding symbols', () => {
  for (const name of BINDING_SYMBOLS) {
    assert.equal(Object.hasOwn(kernelResolverModule, name), true, `kernel-resolver.mjs exports ${name}`);
  }
  assert.equal(typeof createStyleKernelResolver, 'function', 'createStyleKernelResolver is a function');
  assert.equal(typeof createStyleKernelResolverView, 'function', 'createStyleKernelResolverView is a function');
  assert.equal(Array.isArray(STYLE_KERNEL_RESOLVER_BINDING_KEYS), true, 'binding keys are an array');
  assert.equal(Object.isFrozen(STYLE_KERNEL_RESOLVER_BINDING_KEYS), true, 'binding keys are frozen');
  for (const key of ['core', 'exports', 'memory', 'wasmBytes', 'wasmModule', 'bridge', 'adapter']) {
    assert.ok(STYLE_KERNEL_RESOLVER_BINDING_KEYS.includes(key), `binding keys include ${key}`);
  }

  // The live terminal kernel binding module owns the binding surface: each
  // symbol is declared and exported from kernel-resolver.mjs itself.
  const resolverSource = readFileSync(RESOLVER_SOURCE_URL, 'utf8');
  assert.equal(resolverSource.includes('\r'), false, 'kernel-resolver.mjs stays LF-only');
  for (const name of BINDING_SYMBOLS) {
    assert.equal(
      new RegExp(`\\b(?:function|const|let|var|class)\\s+${name}\\b`).test(resolverSource),
      true,
      `kernel-resolver.mjs defines ${name}`,
    );
  }
  assert.match(resolverSource, /export function createStyleKernelResolver\b/, 'kernel-resolver.mjs exports createStyleKernelResolver');
  assert.match(resolverSource, /export function createStyleKernelResolverView\b/, 'kernel-resolver.mjs exports createStyleKernelResolverView');
  assert.match(resolverSource, /export const STYLE_KERNEL_RESOLVER_BINDING_KEYS\b/, 'kernel-resolver.mjs exports STYLE_KERNEL_RESOLVER_BINDING_KEYS');
  assert.equal(kernelResolverModule.default, createStyleKernelResolver, 'kernel-resolver.mjs default-exports the kernel factory');
});

test('RBK createStyleKernelResolver binding smoke resolves an APR1 rule set through the real kernel', () => {
  const facade = createStyleKernelResolver({
    core: coreBinding(),
    precompiledRules: apr1FromRules([
      { selector: '.a', declarations: { width: '120px', height: '40px', display: 'flex' } },
    ]),
  });
  try {
    const root = doc([el('div', { className: 'a' })]);
    const result = facade.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(result.styles, null, 'kernel mode emits no v1 80-word records');
    assert.ok(result.stylesV2 instanceof Map, 'resolveTree returns the v2 row map');
    assert.deepEqual(result.nodeErrors, [], 'kernel reports no node errors');

    const node = root.childNodes[0];
    const row = facade.getStyleRecordV2(node);
    assert.ok(row instanceof Uint32Array, 'getStyleRecordV2 returns a Uint32Array row');
    assert.equal(row.length, 128, 'v2 record stride is 128 words');

    assert.equal(row[STYLE_V2_WORD.WIDTH_UNIT] >>> 0, STYLE_V2_UNIT.px, 'width unit is px');
    assert.equal(readWordAsFloat(row, STYLE_V2_WORD.WIDTH_VALUE), 120, 'width resolves to 120px');
    assert.equal(row[STYLE_V2_WORD.HEIGHT_UNIT] >>> 0, STYLE_V2_UNIT.px, 'height unit is px');
    assert.equal(readWordAsFloat(row, STYLE_V2_WORD.HEIGHT_VALUE), 40, 'height resolves to 40px');
    assert.equal(row[STYLE_V2_WORD.DISPLAY] >>> 0, STYLE_V2_ENUM.display.flex, 'display resolves to flex');

    const report = facade.report();
    assert.equal(report.name, 'style-kernel-resolver', 'facade reports the kernel resolver name');
    assert.equal(report.recordWords, 128, 'facade reports the v2 record stride');
    assert.equal(report.resolved, true, 'facade reports a resolved snapshot');
  } finally {
    facade.dispose();
  }
});

test('RBK createStyleKernelResolverView wraps the facade and keeps the binding surface intact', () => {
  const facade = createStyleKernelResolver({
    core: coreBinding(),
    precompiledRules: apr1FromRules([
      { selector: '.a', declarations: { width: '120px', display: 'flex' } },
    ]),
  });
  try {
    const view = createStyleKernelResolverView(facade);
    assert.equal(Object.isFrozen(view), true, 'resolver view is frozen');
    assert.equal(view.name, 'style-kernel-resolver', 'view forwards the kernel resolver name');
    assert.equal(view.kernelFacade, facade, 'view exposes the underlying facade');

    const root = doc([el('div', { className: 'a' })]);
    const result = view.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(result.styles, null, 'view resolveTree emits no v1 records');
    assert.equal(result.stylesV2 instanceof Map, true, 'view resolveTree returns the v2 row map');

    const node = root.childNodes[0];
    const viewRow = view.getStyleRecordV2(node);
    const facadeRow = facade.getStyleRecordV2(node);
    assert.deepEqual(Array.from(viewRow), Array.from(facadeRow), 'view forwards the same v2 row');
    assert.equal(view.getStyleRecordV2SideTables(), facade.getStyleRecordV2SideTables(), 'view forwards side tables');

    const hookView = createStyleKernelResolverView(facade, { omit: ['resolveNode'] });
    assert.equal('resolveNode' in hookView, false, 'omit hides resolveNode on the layout-hook view');
    assert.equal(typeof hookView.getStyleRecordV2, 'function', 'hook view keeps the v2 getters');

    assert.equal(view.dispose(), true, 'view dispose frees the kernel session');
    assert.equal(view.disposed, true, 'view reports disposed after dispose');
  } finally {
    facade.dispose();
  }
});

test('RBK missing kernel binding fails closed with a typed error (no JS engine fallback)', () => {
  const rules = apr1FromRules([{ selector: '.a', declarations: { width: '120px' } }]);
  assert.throws(
    () => createStyleKernelResolver({ precompiledRules: rules }),
    (error) => error instanceof StyleKernelResolverError
      && error.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED,
    'createStyleKernelResolver without a kernel binding throws KERNEL_REQUIRED',
  );
});

test('RBK retired standalone wasmBytes option fails closed with typed INVALID_OPTIONS', () => {
  const rules = apr1FromRules([{ selector: '.a', declarations: { width: '120px' } }]);
  assert.throws(
    () => createStyleKernelResolver({
      wasmBytes: new Uint8Array(readFileSync(WASM_PATH)),
      precompiledRules: rules,
    }),
    (error) => error instanceof StyleKernelResolverError
      && error.code === STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS
      && error.details.key === 'standaloneWasmSource',
    'legacy standalone wasmBytes source throws INVALID_OPTIONS',
  );
});
