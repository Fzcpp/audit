/**
 * M250 style-kernel resolver facade negatives: missing/broken kernel bindings,
 * malformed rules/rows/side tables, unsupported resolver methods, content /
 * counter gap (delegate vs fail-closed), lifecycle and invalid options.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createStyleKernelResolver,
  createStyleKernelResolverAsync,
  isStyleKernelResolver,
} from '../../src/air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_RADIUS_CORNER,
  STYLE_V2_REV2_TEXT_DECORATION,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
} from '../../src/air-contracts/style-record-v2.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from './helpers.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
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

let cachedCoreModule = null;
function coreBinding() {
  if (cachedCoreModule === null) cachedCoreModule = new WebAssembly.Module(wasmBytes());
  const instance = new WebAssembly.Instance(cachedCoreModule, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function makeFacade(rules, options = {}) {
  return createStyleKernelResolver({
    core: coreBinding(),
    precompiledRules: apr1FromRules(rules),
    ...options,
  });
}

function expectError(fn, code, label) {
  assert.throws(
    fn,
    (err) => err instanceof StyleKernelResolverError && err.code === code,
    label,
  );
}

function emptySideTables() {
  const tables = {};
  for (const kind of [
    'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
    'backgroundLayers', 'gridTracks', 'animations', 'textExtras', 'tableStyles', 'images',
  ]) tables[kind] = [];
  tables.resources = [];
  tables.fontFamilies = [];
  tables.keyframes = [];
  tables.properties = [];
  return tables;
}

function fakeBridge(overrides = {}) {
  const calls = { setTree: 0, resolve: 0, registerRules: 0, dispose: 0, sessions: 0 };
  const bridge = {
    abiVersion: 1,
    resolve() {},
    createSession() {
      calls.sessions += 1;
      let disposed = false;
      return {
        registerRules() { calls.registerRules += 1; },
        setTree() {
          calls.setTree += 1;
          if (overrides.failProbe && calls.setTree === 1) {
            throw Object.assign(new Error('probe rejected'), { code: 'STYLE_KERNEL_TREE_REJECTED', status: 105 });
          }
          if (overrides.failSetTree && calls.setTree > 1) {
            throw Object.assign(new Error('setTree rejected'), { code: 'STYLE_KERNEL_TREE_REJECTED', status: 106 });
          }
        },
        resolve() { calls.resolve += 1; },
        readOutputs() {
          if (overrides.readOutputs) return overrides.readOutputs();
          return {
            status: 0,
            rulesStatus: 0,
            treeStatus: 0,
            abiVersion: 1,
            nodeCount: 2,
            recomputedCount: 1,
            records: [new Uint32Array(128), new Uint32Array(128)],
            errors: [0, 0],
            nodeErrors: [],
            errorCount: 0,
            ok: true,
            sideBytes: new Uint8Array(0),
            sideTables: emptySideTables(),
            sideRowCounts: new Array(12).fill(0),
          };
        },
        dispose() { calls.dispose += 1; disposed = true; },
        get disposed() { return disposed; },
      };
    },
  };
  return { bridge, calls };
}

test('M250 missing/invalid kernel bindings fail closed with typed errors', () => {
  const rules = apr1FromRules([{ selector: '.a', declarations: { color: '#000000' } }]);
  expectError(
    () => createStyleKernelResolver({ precompiledRules: rules }),
    STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED,
    'no kernel binding',
  );
  expectError(
    () => createStyleKernelResolver({
      wasmBytes: wasmBytes(),
      core: { exports: {}, memory: {} },
      precompiledRules: rules,
    }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'mixed wasm source + binding',
  );
  expectError(
    () => createStyleKernelResolver(null),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'non-object options',
  );
  expectError(
    () => createStyleKernelResolver({
      exports: { air_style_abi_version: () => 1 },
      precompiledRules: rules,
    }),
    STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED,
    'missing air_style_* exports',
  );
  // ABI version mismatch on a fake exports table.
  const fakeExports = {};
  for (const name of [
    'air_style_session_new', 'air_style_session_free', 'air_style_input_ensure', 'air_style_input_ptr',
    'air_style_register_rules', 'air_style_set_tree', 'air_style_resolve', 'air_style_node_count',
    'air_style_styles_ptr', 'air_style_errors_ptr', 'air_style_recomputed_count',
    'air_style_side_bytes_ptr', 'air_style_side_bytes_len', 'air_style_side_row_count',
  ]) fakeExports[name] = () => 0;
  fakeExports.memory = { buffer: new ArrayBuffer(16) };
  fakeExports.air_style_abi_version = () => 2;
  expectError(
    () => createStyleKernelResolver({ exports: fakeExports, memory: fakeExports.memory, precompiledRules: rules }),
    STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED,
    'style ABI version mismatch',
  );
});

test('M250 invalid precompiledRules / option shapes fail closed', () => {
  const bytes = apr1FromRules([{ selector: '.a', declarations: { color: '#000000' } }]);
  // Standalone wasm source options are retired: typed INVALID_OPTIONS before
  // any rules validation or kernel bridge construction.
  for (const key of ['wasmBytes', 'loadBytes', 'wasmModule', 'module']) {
    expectError(
      () => createStyleKernelResolver({ [key]: key === 'wasmBytes' ? wasmBytes() : () => wasmBytes(), precompiledRules: bytes }),
      STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
      `retired standalone ${key} option`,
    );
  }
  expectError(
    () => createStyleKernelResolver({ core: coreBinding() }),
    STYLE_KERNEL_RESOLVER_ERROR.RULES_REQUIRED,
    'missing rules',
  );
  expectError(
    () => createStyleKernelResolver({
      core: coreBinding(),
      precompiledRules: { version: 1, rules: [] },
    }),
    STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID,
    'decoded rule table has no runtime encoder',
  );
  const badBytes = bytes.slice();
  badBytes[0] = 0x58;
  expectError(
    () => createStyleKernelResolver({ core: coreBinding(), precompiledRules: badBytes }),
    STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID,
    'malformed APR1 magic',
  );
  expectError(
    () => createStyleKernelResolver({ core: coreBinding(), precompiledRules: bytes, includeBaseHideRules: 'yes' }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'non-boolean includeBaseHideRules',
  );
  expectError(
    () => createStyleKernelResolver({ core: coreBinding(), precompiledRules: bytes, defaultFontSize: 0 }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'invalid defaultFontSize',
  );
  expectError(
    () => createStyleKernelResolver({ core: coreBinding(), precompiledRules: bytes, uaDefaults: 1 }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'invalid uaDefaults',
  );
  expectError(
    () => createStyleKernelResolver({ core: coreBinding(), precompiledRules: bytes, contentDelegate: 42 }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'invalid contentDelegate',
  );
  expectError(
    () => createStyleKernelResolver({ core: coreBinding(), precompiledRules: bytes, pseudoElements: ['not a pseudo'] }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'invalid pseudoElements override',
  );
  // A prebuilt bridge option is retired and fails closed with INVALID_OPTIONS
  // before the bridge is ever asked to create a session.
  const stale = fakeBridge({ failProbe: true });
  expectError(
    () => createStyleKernelResolver({ bridge: stale.bridge, precompiledRules: bytes }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'retired bridge option',
  );
  assert.equal(stale.calls.sessions, 0, 'retired bridge never creates a session');
});

test('M250 row errors fail closed by default and surface through getStyleRecordV2Error with allowNodeErrors', () => {
  const rules = [
    { selector: '.ok', declarations: { color: '#112233' } },
    { selector: '.bad-nonrep', declarations: { 'background-image': 'linear-gradient(red, blue)', 'background-repeat': 'bogus' } },
    { selector: '.bad-unsupported', declarations: { 'padding-left': 'env(no-such-var)' } },
    { selector: '.pseudo-host::before', declarations: { 'padding-left': 'env(no-such-var)' } },
  ];
  const facade = makeFacade(rules);
  const ok = el('div', { className: 'ok' });
  const nonRep = el('div', { className: 'bad-nonrep' });
  const unsupported = el('div', { className: 'bad-unsupported' });
  const root = doc([ok, nonRep, unsupported]);
  const viewport = { width: 1000, height: 800 };

  // Default: any typed row error throws the matching typed resolver error.
  let thrown = null;
  try {
    facade.resolveTree(root, { viewport });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof StyleKernelResolverError);
  assert.ok(
    thrown.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE
      || thrown.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
    `expected node error code, got ${thrown.code}`,
  );
  assert.ok(Array.isArray(thrown.details.nodeErrors) && thrown.details.nodeErrors.length === 2);

  // Collect both error kinds in tree order: .bad-nonrep (code 1), .bad-unsupported (code 2).
  const soft = facade.resolveTree(root, { viewport, allowNodeErrors: true });
  assert.equal(soft.nodeErrors.length, 2);
  assert.equal(soft.nodeErrors[0].code, 1);
  assert.equal(soft.nodeErrors[0].node, nonRep);
  assert.equal(soft.nodeErrors[1].code, 2);
  assert.equal(soft.nodeErrors[1].node, unsupported);
  assert.equal(soft.stylesV2.get(ok) instanceof Uint32Array, true);
  assert.equal(soft.stylesV2.get(nonRep), null, 'errored node maps to null');
  assert.equal(facade.getStyleRecordV2(nonRep), null);
  const nonRepErr = facade.getStyleRecordV2Error(nonRep);
  assert.ok(nonRepErr);
  assert.equal(nonRepErr.code, 1);
  assert.equal(nonRepErr.name, 'NON_REPRESENTABLE');
  assert.equal(nonRepErr.errorCode, STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE);
  assert.equal(nonRepErr.kind, 'element');
  assert.equal(typeof nonRepErr.nodeIndex, 'number');
  const unsupportedErr = facade.getStyleRecordV2Error(unsupported);
  assert.equal(unsupportedErr.code, 2);
  assert.equal(unsupportedErr.errorCode, STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED);
  assert.equal(facade.getStyleRecordV2Error(ok), null);
  // resolveNode honors allowNodeErrors: errored element returns null.
  assert.equal(facade.resolveNode(nonRep, { viewport, allowNodeErrors: true }), null);
  expectError(
    () => facade.resolveTree(root, { viewport }),
    STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE,
    'non-representable error is first in tree order',
  );
  expectError(
    () => facade.resolveTree(doc([unsupported]), { viewport }),
    STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
    'unsupported env error',
  );
  // Pseudo row error surfaces on the pseudo node and through getStyleRecordV2Error.
  const pseudoRoot = doc([el('div', { className: 'pseudo-host' })]);
  expectError(
    () => facade.resolveTree(pseudoRoot, { viewport }),
    STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
    'pseudo env error throws by default',
  );
  const softPseudo = facade.resolveTree(pseudoRoot, { viewport, allowNodeErrors: true });
  const div = pseudoRoot.childNodes[0];
  assert.equal(softPseudo.nodeErrors.length, 1);
  assert.equal(softPseudo.nodeErrors[0].kind, 'pseudo');
  assert.equal(softPseudo.nodeErrors[0].pseudo, '::before');
  const pseudoErr = facade.getStyleRecordV2Error(div, '::before');
  assert.equal(pseudoErr.kind, 'pseudo');
  assert.equal(pseudoErr.pseudo, '::before');
  assert.equal(pseudoErr.code, 2);
  assert.equal(facade.resolvePseudo(div, '::before', { viewport, allowNodeErrors: true }), null);
});

test('M250 unsupported resolver methods fail closed with UNSUPPORTED_METHOD', () => {
  const facade = makeFacade([{ selector: '.a', declarations: { color: '#000000' } }]);
  facade.resolveTree(doc([el('div', { className: 'a' })]), { viewport: { width: 100, height: 100 } });
  const unsupported = [
    'getBoxExtras', 'getTableSpan', 'getCalcLengths',
    'getSideTables', 'setRules',
  ];
  for (const method of unsupported) {
    assert.equal(typeof facade[method], 'function', `${method} present`);
    assert.throws(
      () => facade[method](),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD
        && err.details.method === method,
      method,
    );
  }
  const mldProbe = (() => { try { facade.getMathLengthDecomps(el('div'), { viewport: { width: 100, height: 100 } }); return null; } catch (e) { return e; } })();
  assert.ok(mldProbe === null || !(mldProbe instanceof StyleKernelResolverError && mldProbe.code === STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD), 'getMathLengthDecomps is supported (never UNSUPPORTED_METHOD stub)');
  // v1 record / side table producers are intentionally absent, not faked.
  assert.equal('setKeyframes' in facade, false);
  assert.equal('getKeyframes' in facade, false);
  // Trailing small methods still work.
  assert.equal(isStyleKernelResolver(facade), true);
  assert.equal(isStyleKernelResolver({}), false);
});

test('M250 content/counter gap: kernel SCT1 content rows vs JS contentDelegate fallback', () => {
  const rules = [{ selector: 'div::before', declarations: { content: 'counter(x)', color: '#ff0000' } }];
  const node = el('div');
  const root = doc([node]);
  const bytes = apr1FromRules(rules);
  const viewport = { width: 1000, height: 800 };

  // The committed unified core links the SCT1 content-info surface, so the
  // kernel rows are the only content source: the JS contentDelegate is inert
  // (accepted, never invoked) and the counter row resolves as unsupported.
  const calls = [];
  const coreWithDelegate = createStyleKernelResolver({
    core: coreBinding(),
    precompiledRules: bytes,
    contentDelegate: (n, pseudo, options) => {
      calls.push([n, pseudo, options]);
      return { kind: 'string', raw: 'counter(x)', text: '1', unsupported: [] };
    },
  });
  assert.equal(coreWithDelegate.report().kernelKind, 'adapter');
  assert.equal(coreWithDelegate.hasKernelContent, true, 'unified core exposes SCT1 content rows');
  coreWithDelegate.resolveTree(root, { viewport });
  const kernelContent = coreWithDelegate.getPseudoContent(node, '::before', { viewport });
  assert.equal(kernelContent.kind, 'unsupported', 'counter(x) resolves from the kernel SCT1 row');
  assert.deepEqual(kernelContent.unsupported, ['counter']);
  assert.equal(calls.length, 0, 'the JS contentDelegate is inert when kernel content is active');

  // A kernel binding that genuinely lacks the content-info exports keeps the
  // delegate path: no delegate fails closed, a function / resolver-like
  // delegate is consulted.
  const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes()), {});
  const contentLessSurface = {};
  for (const key of Object.keys(coreInstance.exports)) {
    if (key.startsWith('air_style_content_')) continue;
    contentLessSurface[key] = coreInstance.exports[key];
  }
  const contentLessOptions = () => ({
    core: { exports: { ...contentLessSurface }, memory: coreInstance.exports.memory },
    precompiledRules: bytes,
  });

  const noDelegate = createStyleKernelResolver(contentLessOptions());
  assert.equal(noDelegate.hasKernelContent, false, 'surface without content-info reports no kernel content');
  assert.equal(noDelegate.hasContentDelegate, false);
  assert.equal(typeof noDelegate.getPseudoContent, 'function');
  noDelegate.resolveTree(root, { viewport });
  assert.throws(
    () => noDelegate.getPseudoContent(node, '::before'),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.CONTENT_UNSUPPORTED,
    'content without kernel rows or a delegate fails closed',
  );

  const delegateCalls = [];
  const fnDelegate = createStyleKernelResolver({
    ...contentLessOptions(),
    contentDelegate: (n, pseudo, options) => {
      delegateCalls.push([n, pseudo, options]);
      return { kind: 'string', raw: 'counter(x)', text: '1', unsupported: [] };
    },
  });
  assert.equal(fnDelegate.hasContentDelegate, true);
  const delegated = fnDelegate.getPseudoContent(node, '::before', { viewport });
  assert.deepEqual(delegated, { kind: 'string', raw: 'counter(x)', text: '1', unsupported: [] });
  assert.equal(delegateCalls.length, 1);
  assert.equal(delegateCalls[0][0], node);
  assert.equal(delegateCalls[0][1], '::before');
  assert.deepEqual(delegateCalls[0][2], { viewport });

  const resolverLike = {
    getPseudoContent: (n, pseudo) => ({ kind: 'none', raw: 'none', text: '', unsupported: [], from: pseudo }),
  };
  const objDelegate = createStyleKernelResolver({
    ...contentLessOptions(),
    getPseudoContent: resolverLike,
  });
  assert.deepEqual(objDelegate.getPseudoContent(node, '::before'), {
    kind: 'none',
    raw: 'none',
    text: '',
    unsupported: [],
    from: '::before',
  });
});

test('M288 malformed/standalone kernel bridges are rejected before any session opens', () => {
  const bytes = apr1FromRules([{ selector: '.a', declarations: { color: '#000000' } }]);
  const root = doc([el('div', { className: '.a' })]);

  // Malformed standalone kernels used to be reachable via the bridge option;
  // that option is retired, so every fake/legacy bridge fails closed with a
  // typed INVALID_OPTIONS error before any session or output is read.
  const badSide = fakeBridge({
    readOutputs: () => ({
      status: 0,
      rulesStatus: 0,
      treeStatus: 0,
      abiVersion: 1,
      nodeCount: 2,
      recomputedCount: 1,
      records: [new Uint32Array(128), new Uint32Array(128)],
      errors: [0, 0],
      nodeErrors: [],
      errorCount: 0,
      ok: true,
      sideBytes: new Uint8Array(0),
      sideTables: emptySideTables(),
      sideRowCounts: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    }),
  });
  expectError(
    () => createStyleKernelResolver({ bridge: badSide.bridge, precompiledRules: bytes }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'malformed side-table bridge rejected',
  );
  assert.equal(badSide.calls.sessions, 0, 'no session created for a rejected bridge');

  const badCount = fakeBridge({
    readOutputs: () => ({
      status: 0,
      rulesStatus: 0,
      treeStatus: 0,
      abiVersion: 1,
      nodeCount: 99,
      recomputedCount: 1,
      records: [new Uint32Array(128)],
      errors: [0],
      nodeErrors: [],
      errorCount: 0,
      ok: true,
      sideBytes: new Uint8Array(0),
      sideTables: emptySideTables(),
      sideRowCounts: new Array(12).fill(0),
    }),
  });
  expectError(
    () => createStyleKernelResolver({ bridge: badCount.bridge, precompiledRules: bytes }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'node-count-mismatch bridge rejected',
  );

  const badRow = fakeBridge({
    readOutputs: () => ({
      status: 0,
      rulesStatus: 0,
      treeStatus: 0,
      abiVersion: 1,
      nodeCount: 2,
      recomputedCount: 1,
      records: [new Uint32Array(64), new Uint32Array(128)],
      errors: [0, 0],
      nodeErrors: [],
      errorCount: 0,
      ok: true,
      sideBytes: new Uint8Array(0),
      sideTables: emptySideTables(),
      sideRowCounts: new Array(12).fill(0),
    }),
  });
  expectError(
    () => createStyleKernelResolver({ bridge: badRow.bridge, precompiledRules: bytes }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'malformed 128-word record bridge rejected',
  );

  const badTree = fakeBridge({ failSetTree: true });
  expectError(
    () => createStyleKernelResolver({ bridge: badTree.bridge, precompiledRules: bytes }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'set_tree-rejecting bridge rejected',
  );

  // The unified-core adapter remains the only kernel path and still fails
  // closed on a root that cannot be encoded (AST1 invalid tree).
  const facade = createStyleKernelResolver({ core: coreBinding(), precompiledRules: bytes });
  expectError(
    () => facade.resolveTree(null, { viewport: { width: 100, height: 100 } }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'null root still fails closed on the unified core path',
  );
  expectError(
    () => facade.resolveTree(root, { viewport: { width: 100, height: 100 }, pseudoStates: ['bogus-state'] }),
    STYLE_KERNEL_RESOLVER_ERROR.TREE_INVALID,
    'unknown pseudo state still fails closed on the unified core path',
  );
});

test('M250 lifecycle/options negatives: disposed resolver, bad resolve roots, unresolved state', () => {
  const bytes = apr1FromRules([{ selector: '.a', declarations: { color: '#000000' } }]);
  const facade = createStyleKernelResolver({ core: coreBinding(), precompiledRules: bytes });
  const root = doc([el('div', { className: 'a' })]);
  const viewport = { width: 100, height: 100 };

  // Before any resolve: no rows, empty side tables, explicit typed errors.
  assert.equal(facade.getStyleRecordV2(root.childNodes[0]), null);
  assert.deepEqual(facade.getStyleRecordV2SideTables().gradients, []);
  expectError(
    () => facade.resolveDirty([], {}),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'resolveDirty without a resolved tree or dirty node',
  );
  expectError(
    () => facade.resolveTree(null, { viewport }),
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    'resolveTree null root',
  );
  expectError(
    () => facade.resolveTree(root, { viewport, pseudoStates: ['bogus-state'] }),
    STYLE_KERNEL_RESOLVER_ERROR.TREE_INVALID,
    'unknown global pseudo state fails closed at AST1 encode',
  );

  // Dirty resolve can bootstrap from a dirty node's parent chain.
  const fresh = createStyleKernelResolver({ core: coreBinding(), precompiledRules: bytes });
  const dirtyResult = fresh.resolveDirty([{ node: root.childNodes[0], mask: 1 }], { viewport });
  assert.equal(dirtyResult.stylesV2.get(root.childNodes[0]) instanceof Uint32Array, true);

  // Disposal is fail-closed for resolve entry points and idempotent.
  facade.resolveTree(root, { viewport });
  assert.equal(facade.dispose(), true);
  assert.equal(facade.dispose(), false);
  assert.equal(facade.disposed, true);
  expectError(() => facade.resolveTree(root, { viewport }), STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'resolveTree after dispose');
  expectError(() => facade.resolveDirty([{ node: root.childNodes[0], mask: 1 }], { viewport }), STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'resolveDirty after dispose');
  expectError(() => facade.resolveNode(root.childNodes[0], { viewport }), STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'resolveNode after dispose');
  expectError(() => facade.resolvePseudo(root.childNodes[0], '::before', { viewport }), STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'resolvePseudo after dispose');
  expectError(() => facade.expandDirty([]), STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'expandDirty after dispose');
  assert.equal(facade.getStyleRecordV2(root.childNodes[0]), null);

  // Async entry point rejects the retired loadBytes loader without invoking it.
  let loaderCalls = 0;
  return assert.rejects(
    () => createStyleKernelResolverAsync({
      loadBytes: async () => { loaderCalls += 1; throw new Error('boom'); },
      precompiledRules: bytes,
    }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS
      && err.details.key === 'standaloneWasmSource',
  ).then(() => {
    assert.equal(loaderCalls, 0, 'retired async loader is never invoked');
  });
});

test('M309/M369/M441 extras-only props and background-clip:text resolve as negotiated rev3 rows', () => {
  const rules = [
    {
      selector: '.ok',
      declarations: {
        'mix-blend-mode': 'normal',
        isolation: 'auto',
        'text-decoration': 'none',
        outline: 'none',
        'border-radius': '4px',
        'background-clip': 'content-box',
      },
    },
    { selector: '.blend', declarations: { 'mix-blend-mode': 'multiply' } },
    { selector: '.iso', declarations: { isolation: 'isolate' } },
    { selector: '.deco', declarations: { 'text-decoration': 'underline' } },
    { selector: '.outline', declarations: { outline: '2px solid red' } },
    { selector: '.radius', declarations: { 'border-radius': '50%' } },
    { selector: '.bgclip', declarations: { 'background-clip': 'text' } },
    { selector: '.sel::selection', declarations: { color: '#ff0000' } },
  ];
  const facade = makeFacade(rules);
  const ok = el('div', { className: 'ok' });
  const extras = [
    ['blend', STYLE_V2_REV2_BLEND.multiply],
    ['iso', STYLE_V2_REV2_ISOLATION.isolate << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT],
    ['deco', STYLE_V2_REV2_TEXT_DECORATION.underline << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT],
    ['outline', (STYLE_V2_REV2_OUTLINE_STYLE.solid << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
      | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT],
    ['radius', STYLE_V2_REV2_RADIUS_CORNER.mask << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT],
  ];
  const extraNodes = extras.map(([className]) => el('div', { className }));
  const bgclip = el('div', { className: 'bgclip' });
  const sel = el('div', { className: 'sel' });
  sel.__pseudoElements = ['::selection'];
  const root = doc([ok, ...extraNodes, bgclip, sel]);
  const viewport = { width: 1000, height: 800 };

  // Extras-only declarations and background-clip:text all resolve cleanly
  // under the negotiated rev3 kernel schema (no row errors).
  assert.equal(facade.report().schemaRev, 3, 'unified core negotiates rev3');
  const soft = facade.resolveTree(root, { viewport });
  assert.equal(soft.nodeErrors.length, 0, 'extras-only and background-clip:text rows resolve without errors');
  assert.equal(soft.stylesV2.get(ok) instanceof Uint32Array, true, 'supported sibling resolves');
  assert.equal(facade.getStyleRecordV2Error(ok), null);
  for (let index = 0; index < extras.length; index += 1) {
    const [className, expectedFlags] = extras[index];
    const node = extraNodes[index];
    const row = soft.stylesV2.get(node);
    assert.ok(row instanceof Uint32Array, `${className} resolves to a rev3 row`);
    assert.equal(facade.getStyleRecordV2Error(node), null, `${className} has no row error`);
    assert.equal(row[0], 3, `${className} row is schemaRev 3`);
    assert.equal(row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], expectedFlags, `${className} extras flags`);
    assert.equal(row[STYLE_V2_REV2_WORD.EXTRAS_REF], 0, `${className} extras ref`);
  }
  // background-clip:text carries word 126 bit 20 under rev3.
  const bgclipRow = soft.stylesV2.get(bgclip);
  assert.ok(bgclipRow instanceof Uint32Array, 'bgclip resolves to a rev3 row');
  assert.equal(facade.getStyleRecordV2Error(bgclip), null, 'bgclip has no row error');
  assert.equal(bgclipRow[0], 3, 'bgclip row is schemaRev 3');
  assert.notEqual(
    bgclipRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
    0,
    'bgclip sets EXTRAS_BACKGROUND_CLIP_TEXT bit 20',
  );
  assert.equal(facade.getStyleRecordV2(bgclip), bgclipRow);
  assert.equal(facade.resolveNode(bgclip, { viewport }), bgclipRow);

  // ::selection resolves through the rev2 selectionStyle bit under rev3.
  const pseudoRow = facade.getStyleRecordV2(sel, '::selection');
  assert.ok(pseudoRow instanceof Uint32Array, '::selection resolves to a rev3 row');
  assert.equal(pseudoRow[0], 3);
  assert.equal(pseudoRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT);
  assert.equal(facade.getStyleRecordV2Error(sel, '::selection'), null);

  // Defaults / no-op values resolve normally and expose getters.
  const okOnly = makeFacade(rules);
  const okRoot = doc([ok]);
  okOnly.resolveTree(okRoot, { viewport });
  assert.equal(okOnly.getStyleRecordV2(ok) instanceof Uint32Array, true);
  assert.deepEqual(okOnly.getMarginAuto(ok), { top: false, right: false, bottom: false, left: false });
});
