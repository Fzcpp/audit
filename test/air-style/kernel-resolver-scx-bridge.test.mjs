/**
 * M112 style-kernel resolver SCX1/SCR1 integration: `getComputedExtraStyle`
 * and `getRawCustom` against the committed
 * `crates/audit-core/dist-v5/audit_core.wasm` unified core (adapter path) and
 * the wasm-bytes bridge path, plus graceful degradation on mock/legacy bindings
 * without the computed-extras exports.
 *
 * Real rules are baked from CSS text via `bakeCssTextsToPrecompiledTable` ->
 * `encodePrecompiledRules` (APR1 v1) and resolved through
 * `createStyleKernelResolver`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
import { createStyleKernelBridge } from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from './helpers.mjs';

const CORE_V5_PATH = fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
const VIEWPORT = Object.freeze({ width: 800, height: 600 });

let cachedCoreBytes = null;
function coreBytes() {
  if (cachedCoreBytes === null) cachedCoreBytes = new Uint8Array(readFileSync(CORE_V5_PATH));
  return cachedCoreBytes;
}

function apr1FromCss(cssTexts) {
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  assert.deepEqual(baked.diagnostics, [], 'CSS bakes without diagnostics');
  return encodePrecompiledRules(baked.table);
}

async function makeCoreFacade(cssTexts, options = {}) {
  const { instance } = await WebAssembly.instantiate(coreBytes(), {});
  return createStyleKernelResolver({
    core: { exports: instance.exports, memory: instance.exports.memory },
    precompiledRules: apr1FromCss(cssTexts),
    ...options,
  });
}

function makeBridgeFacade(cssTexts, options = {}) {
  // Bridge-kind path: the unified core (ABI 5) is rejected by the legacy
  // standalone bridge contract, so wrap the dist-v5 style namespace as a
  // standalone ABI-1 exports table (drop the core probe exports) and hand a
  // real `createStyleKernelBridge` instance to the resolver.
  const { instance } = coreInstanceCache();
  const wrapper = {};
  for (const key of Object.keys(instance.exports)) wrapper[key] = instance.exports[key];
  delete wrapper.air_core_abi_version;
  delete wrapper.air_core_capabilities;
  const bridge = createStyleKernelBridge({ exports: wrapper, memory: instance.exports.memory });
  return createStyleKernelResolver({
    bridge,
    precompiledRules: apr1FromCss(cssTexts),
    ...options,
  });
}

let coreInstanceSingleton = null;
function coreInstanceCache() {
  if (coreInstanceSingleton === null) {
    const module = new WebAssembly.Module(coreBytes());
    const instance = new WebAssembly.Instance(module, {});
    coreInstanceSingleton = { module, instance };
  }
  return coreInstanceSingleton;
}

function approx(actual, expected, eps = 1e-5) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= eps, `expected ${actual} ~= ${expected}`);
}

const MAIN_CSS = `
  .host {
    cursor: pointer;
    direction: rtl;
    writing-mode: vertical-rl;
    word-spacing: 5px;
    outline-width: 2px;
    outline-color: rgb(10, 20, 30);
    outline-offset: 4px;
    translate: 10px 20px;
    rotate: 45deg;
    scale: 2 3;
    perspective: 100px;
    width: min(20px, 50%);
    height: calc(10px + 5px);
    margin-top: 7px;
    margin-right: auto;
    --brand-color: #123456;
    --label: '你好';
  }
  .child {
    cursor: url(cur.png), zoom-in;
    word-spacing: 0.25em;
    --child-prop: 42px;
  }
  .plain {
    color: #112233;
  }
`;

function buildMainTree() {
  const host = el('div', { className: 'host' });
  const child = el('span', { className: 'child' });
  const plain = el('p', { className: 'plain' });
  const root = doc([host, plain]);
  host.childNodes.push(child);
  child.parentNode = host;
  return { root, host, child, plain };
}

// ---------------------------------------------------------------------------
// 1. Real dist-v5 adapter path: getComputedExtraStyle
// ---------------------------------------------------------------------------

test('M112 dist-v5: getComputedExtraStyle returns decoded SCX1 values for styled and inherited rows', async () => {
  const facade = await makeCoreFacade([MAIN_CSS]);
  assert.equal(facade.kernelKind, 'adapter');
  assert.equal(facade.mode, 'unified-core');
  assert.equal(facade.hasKernelExtras, true, 'dist-v5 links air_style_extras_*');
  assert.equal(facade.hasKernelCustomProps, true, 'dist-v5 links air_style_custom_props_*');
  assert.equal(facade.report().hasKernelExtras, true);
  assert.equal(facade.report().hasKernelCustomProps, true);

  const { root, host, child, plain } = buildMainTree();
  const out = facade.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(out.nodeErrors.length, 0);

  // Host row: every SCX1 channel populated from the CSS rules.
  const hostExtra = facade.getComputedExtraStyle(host);
  assert.ok(hostExtra, 'host extra row present');
  assert.equal(hostExtra.cursorCode, 6);
  assert.equal(hostExtra.cursorKeyword, 'pointer');
  assert.equal(hostExtra.cursor, 'pointer');
  assert.equal(hostExtra.directionCode, 2);
  assert.equal(hostExtra.direction, 'rtl');
  assert.equal(hostExtra.writingModeCode, 2);
  assert.equal(hostExtra.writingMode, 'vertical-rl');
  assert.equal(hostExtra.wordSpacingKind, 1);
  assert.equal(hostExtra.wordSpacingKindName, 'px');
  approx(hostExtra.wordSpacingValue, 5);
  approx(hostExtra.outlineWidthPx, 2);
  approx(hostExtra.outlineOffsetPx, 4);
  assert.deepEqual({ ...hostExtra.outlineColor }, { r: 10, g: 20, b: 30, a: 255 });
  assert.equal(hostExtra.outlineColorMode, 0);
  assert.equal(hostExtra.outlineColorModeName, 'rgba');
  assert.equal(hostExtra.outlineColorSpecified, true);
  assert.equal(hostExtra.outlineWidthSpecified, true);
  assert.equal(hostExtra.translate.kind, 1);
  assert.equal(hostExtra.translate.kindName, 'xy');
  approx(hostExtra.translate.x, 10);
  approx(hostExtra.translate.y, 20);
  approx(hostExtra.translate.z, 0);
  assert.equal(hostExtra.translate.raw, '');
  assert.equal(hostExtra.rotate.kind, 1);
  assert.equal(hostExtra.rotate.kindName, 'angle');
  approx(hostExtra.rotate.deg, 45);
  assert.equal(hostExtra.scale.kind, 2);
  assert.equal(hostExtra.scale.kindName, 'xy');
  approx(hostExtra.scale.x, 2);
  approx(hostExtra.scale.y, 3);
  approx(hostExtra.scale.z, 1);
  assert.equal(hostExtra.perspective.kind, 1);
  approx(hostExtra.perspective.px, 100);
  assert.equal(hostExtra.math.width, 'min(20px, 50%)');
  assert.equal(hostExtra.math.height, 'calc(10px + 5px)');
  assert.equal(hostExtra.math.minWidth, null);
  assert.equal(hostExtra.math.bottom, null);
  assert.deepEqual([...hostExtra.origMarginPx], [7, 0, 0, 0]);
  assert.equal(hostExtra.marginAutoMask, 2, 'margin-right auto');
  assert.deepEqual({ ...hostExtra.marginAuto }, { top: false, right: true, bottom: false, left: false });
  assert.equal(Object.isFrozen(hostExtra), true);

  // Child row: cursor URL list + inherited direction/writing-mode/word-spacing.
  const childExtra = facade.getComputedExtraStyle(child);
  assert.ok(childExtra);
  assert.equal(childExtra.cursorCode, 33);
  assert.equal(childExtra.cursorKeyword, 'zoom-in');
  assert.equal(childExtra.cursorUrlPrefix, 'url(cur.png), ');
  assert.equal(childExtra.cursor, 'url(cur.png), zoom-in');
  assert.equal(childExtra.direction, 'rtl', 'direction inherits');
  assert.equal(childExtra.writingMode, 'vertical-rl', 'writing-mode inherits');
  assert.equal(childExtra.wordSpacingKind, 1);
  approx(childExtra.wordSpacingValue, 4, 1e-4);
  approx(childExtra.outlineWidthPx, 3, 1e-5);
  assert.equal(childExtra.outlineColorSpecified, false);
  assert.equal(childExtra.outlineWidthSpecified, false);
  assert.equal(childExtra.translate.kind, 0);
  assert.equal(childExtra.rotate.kind, 0);
  assert.equal(childExtra.scale.kind, 0);
  approx(childExtra.scale.x, 1);
  assert.equal(childExtra.perspective.kind, 0);

  // Plain row: default SCX1 values (auto cursor, ltr, horizontal-tb, 3px outline).
  const plainExtra = facade.getComputedExtraStyle(plain);
  assert.ok(plainExtra);
  assert.equal(plainExtra.cursorCode, 1);
  assert.equal(plainExtra.cursorKeyword, 'auto');
  assert.equal(plainExtra.direction, 'ltr');
  assert.equal(plainExtra.writingMode, 'horizontal-tb');
  assert.equal(plainExtra.wordSpacingKind, 0);
  approx(plainExtra.wordSpacingValue, 0);
  assert.equal(plainExtra.math.width, null);

  // Non-element and unresolved nodes fail soft to null.
  assert.equal(facade.getComputedExtraStyle(root), null, 'document node is not an element');
  assert.equal(facade.getComputedExtraStyle({ tagName: '#TEXT' }), null);
  assert.equal(facade.getComputedExtraStyle(null), null);
  assert.equal(facade.getComputedExtraStyle(undefined), null);
  // A detached element node resolves as its own tree root (same snapshot
  // behavior as the other getters), so its row carries the SCX1 defaults.
  const detached = facade.getComputedExtraStyle({ tagName: 'DIV', nodeType: 1 });
  assert.ok(detached);
  assert.equal(detached.direction, 'ltr');
  assert.equal(detached.cursorKeyword, 'auto');
  facade.dispose();
});

// ---------------------------------------------------------------------------
// 2. Real dist-v5: getRawCustom
// ---------------------------------------------------------------------------

test('M112 dist-v5: getRawCustom returns SCR1 custom properties with exact raw values (incl. non-ASCII) and fresh Maps', async () => {
  const facade = await makeCoreFacade([MAIN_CSS]);
  const { root, host, child, plain } = buildMainTree();
  facade.resolveTree(root, { viewport: VIEWPORT });

  const hostCustom = facade.getRawCustom(host);
  assert.equal(hostCustom instanceof Map, true);
  assert.equal(hostCustom.size, 2);
  assert.equal(hostCustom.get('--brand-color'), '#123456');
  assert.equal(hostCustom.get('--label'), "'你好'");

  // Child inherits parent custom props and adds its own.
  const childCustom = facade.getRawCustom(child);
  assert.equal(childCustom instanceof Map, true);
  assert.equal(childCustom.size, 3);
  assert.equal(childCustom.get('--brand-color'), '#123456');
  assert.equal(childCustom.get('--label'), "'你好'");
  assert.equal(childCustom.get('--child-prop'), '42px');

  // Plain element: empty Map (never throws, not null when feature available).
  const plainCustom = facade.getRawCustom(plain);
  assert.equal(plainCustom instanceof Map, true);
  assert.equal(plainCustom.size, 0);

  // Each call returns a fresh Map: mutating it does not leak into resolver state.
  hostCustom.set('--brand-color', 'MUTATED');
  hostCustom.set('--injected', '1');
  const again = facade.getRawCustom(host);
  assert.equal(again.get('--brand-color'), '#123456');
  assert.equal(again.has('--injected'), false);
  assert.notEqual(again, hostCustom);

  // Non-element / detached nodes return null.
  assert.equal(facade.getRawCustom(root), null);
  assert.equal(facade.getRawCustom({ tagName: '#TEXT' }), null);
  assert.equal(facade.getRawCustom(null), null);
  facade.dispose();
});

// ---------------------------------------------------------------------------
// 3. Pseudo rows, cache invalidation and view forwarding
// ---------------------------------------------------------------------------

test('M112 dist-v5: pseudo-element rows, cache invalidation across resolves and view forwarding', async () => {
  const css = [
    '.host { direction: rtl; --brand-color: #123456; }',
    '.host::before { content: "X"; direction: ltr; --pseudo-prop: 9px; }',
  ];
  const facade = await makeCoreFacade(css);
  const host = el('div', { className: 'host' });
  const root = doc([host]);
  facade.resolveTree(root, { viewport: VIEWPORT });

  // Pseudo SCX1 row: ::before carries its own direction (ltr) rather than the
  // element's rtl.
  const hostExtra = facade.getComputedExtraStyle(host);
  assert.equal(hostExtra.direction, 'rtl');
  const pseudoExtra = facade.getComputedExtraStyle(host, '::before', { viewport: VIEWPORT });
  assert.ok(pseudoExtra, 'pseudo extra row present');
  assert.equal(pseudoExtra.direction, 'ltr');
  assert.equal(pseudoExtra.writingMode, 'horizontal-tb');
  // Unknown pseudo / non-matching pseudo return null.
  assert.equal(facade.getComputedExtraStyle(host, '::after'), null);
  assert.equal(facade.getComputedExtraStyle(host, 'not-a-pseudo'), null);

  // Pseudo SCR1 row: custom property on the pseudo only.
  const hostCustom = facade.getRawCustom(host);
  assert.equal(hostCustom.get('--brand-color'), '#123456');
  assert.equal(hostCustom.has('--pseudo-prop'), false);
  const pseudoCustom = facade.getRawCustom(host, '::before', { viewport: VIEWPORT });
  assert.equal(pseudoCustom instanceof Map, true);
  assert.equal(pseudoCustom.get('--pseudo-prop'), '9px');

  // Snapshot reuse: repeated getter calls with the same viewport reuse the
  // cached snapshot and the lazily decoded SCX1/SCR1 tables.
  const again = facade.getComputedExtraStyle(host, { viewport: VIEWPORT });
  assert.equal(again, hostExtra, 'same frozen row reused across calls in one snapshot');

  // Invalidation: resolveDirty (full-tree re-resolve) produces a new snapshot
  // and the getters still reflect the resolved values.
  const dirty = facade.resolveDirty([host], { root, viewport: VIEWPORT });
  assert.equal(dirty.nodeCount, 3, 'doc + host + ::before pseudo node');
  const afterDirty = facade.getComputedExtraStyle(host);
  assert.equal(afterDirty.direction, 'rtl');
  assert.equal(afterDirty.cursorKeyword, 'auto');
  assert.equal(facade.getRawCustom(host).get('--brand-color'), '#123456');

  // invalidateAll clears the snapshot; the next getter re-resolves from the
  // last root and re-decodes SCX1/SCR1 without throwing.
  facade.invalidateAll();
  const afterInvalidate = facade.getComputedExtraStyle(host);
  assert.equal(afterInvalidate.direction, 'rtl');
  assert.equal(facade.getRawCustom(host).get('--brand-color'), '#123456');

  // View forwards both new methods (dynamic own-key forwarding).
  const view = createStyleKernelResolverView(facade);
  assert.equal(typeof view.getComputedExtraStyle, 'function');
  assert.equal(typeof view.getRawCustom, 'function');
  assert.equal(view.hasKernelExtras, true);
  assert.equal(view.hasKernelCustomProps, true);
  const viewExtra = view.getComputedExtraStyle(host);
  assert.equal(viewExtra.direction, 'rtl');
  assert.equal(view.getRawCustom(host).get('--brand-color'), '#123456');

  // Argument validation mirrors getContentInfo: bad second/third argument
  // types fail closed with INVALID_OPTIONS.
  assert.throws(
    () => facade.getComputedExtraStyle(host, 42),
    (err) => err instanceof StyleKernelResolverError && err.code === STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
  );
  assert.throws(
    () => facade.getComputedExtraStyle(host, '::before', 'bad-options'),
    (err) => err instanceof StyleKernelResolverError && err.code === STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
  );
  assert.throws(
    () => facade.getRawCustom(host, { viewport: VIEWPORT }, { viewport: VIEWPORT }),
    (err) => err instanceof StyleKernelResolverError && err.code === STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
  );
  facade.dispose();
});

// ---------------------------------------------------------------------------
// 4. Bridge (wasmBytes) path parity + wasm-bytes binding
// ---------------------------------------------------------------------------

test('M112 wasmBytes bridge path: SCX1/SCR1 read through bridge exports match the adapter path', async () => {
  const viaCore = await makeCoreFacade([MAIN_CSS]);
  const viaBridge = makeBridgeFacade([MAIN_CSS]);
  assert.equal(viaBridge.kernelKind, 'bridge');
  assert.equal(viaBridge.mode, 'standalone-kernel');
  assert.equal(viaBridge.hasKernelExtras, true);
  assert.equal(viaBridge.hasKernelCustomProps, true);

  const a = buildMainTree();
  const b = buildMainTree();
  viaCore.resolveTree(a.root, { viewport: VIEWPORT });
  viaBridge.resolveTree(b.root, { viewport: VIEWPORT });

  const coreExtra = viaCore.getComputedExtraStyle(a.host);
  const bridgeExtra = viaBridge.getComputedExtraStyle(b.host);
  assert.equal(bridgeExtra.cursorKeyword, coreExtra.cursorKeyword);
  assert.equal(bridgeExtra.direction, coreExtra.direction);
  assert.equal(bridgeExtra.writingMode, coreExtra.writingMode);
  assert.equal(bridgeExtra.math.width, coreExtra.math.width);
  assert.deepEqual({ ...bridgeExtra.outlineColor }, { ...coreExtra.outlineColor });
  assert.equal(viaBridge.getRawCustom(b.host).get('--brand-color'), '#123456');
  assert.equal(viaBridge.getRawCustom(b.child).get('--label'), "'你好'");
  viaCore.dispose();
  viaBridge.dispose();
});

// ---------------------------------------------------------------------------
// 5. Graceful degradation on mock / legacy bindings without the exports
// ---------------------------------------------------------------------------

function makeLegacyBridge() {
  // The standalone default style dist is retired (SDBA). Model the legacy
  // binding on the committed unified core's style surface with the
  // computed-extras / custom-props export groups stripped: the bridge then
  // exposes no SCX1/SCR1 tables and the facade getters stay graceful nulls.
  const instance = new WebAssembly.Instance(new WebAssembly.Module(coreBytes()), {});
  const surface = {};
  for (const key of Object.keys(instance.exports)) {
    if (key === 'air_core_abi_version' || key === 'air_core_capabilities') continue;
    if (key.startsWith('air_style_extras_')) continue;
    if (key.startsWith('air_style_custom_props_')) continue;
    surface[key] = instance.exports[key];
  }
  return createStyleKernelBridge({ exports: surface, memory: instance.exports.memory });
}

test('M112 kernel surface without computed-extras exports: graceful null, hasKernelExtras false', () => {
  const facade = createStyleKernelResolver({
    bridge: makeLegacyBridge(),
    precompiledRules: apr1FromCss([MAIN_CSS]),
  });
  assert.equal(facade.kernelKind, 'bridge');
  assert.equal(facade.hasKernelExtras, false);
  assert.equal(facade.hasKernelCustomProps, false);
  assert.equal(facade.report().hasKernelExtras, false);
  assert.equal(facade.report().hasKernelCustomProps, false);

  const { root, host } = buildMainTree();
  const out = facade.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(out.nodeErrors.length, 0);
  assert.equal(facade.getComputedExtraStyle(host), null, 'no extras exports -> null without throwing');
  assert.equal(facade.getRawCustom(host), null, 'no custom-props exports -> null without throwing');
  assert.equal(facade.getComputedExtraStyle(root), null);
  assert.equal(facade.getRawCustom(root), null);
  facade.dispose();
});

test('M112 mock bridge without exports/decoded tables: getters return null, report flags false, no throws', () => {
  const rules = apr1FromCss([MAIN_CSS]);
  const mockBridge = {
    abiVersion: 1,
    resolve() {},
    createSession() {
      let disposed = false;
      return {
        registerRules() {},
        setTree() {},
        resolve() {},
        readOutputs() {
          const nodeCount = 2;
          const records = [];
          for (let i = 0; i < nodeCount; i += 1) {
            const row = new Uint32Array(128);
            row[0] = 1;
            records.push(row);
          }
          const tables = {};
          for (const kind of [
            'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
            'backgroundLayers', 'gridTracks', 'animations', 'textExtras', 'tableStyles', 'images',
          ]) tables[kind] = [];
          tables.resources = [];
          tables.fontFamilies = [];
          tables.keyframes = [];
          tables.properties = [];
          return {
            status: 0,
            rulesStatus: 0,
            treeStatus: 0,
            abiVersion: 1,
            nodeCount,
            recomputedCount: 1,
            records,
            errors: [0, 0],
            nodeErrors: [],
            errorCount: 0,
            ok: true,
            sideBytes: new Uint8Array(0),
            sideTables: tables,
            sideRowCounts: new Array(12).fill(0),
          };
        },
        dispose() { disposed = true; },
        get disposed() { return disposed; },
        get handle() { return disposed ? 0 : 1; },
      };
    },
  };
  const facade = createStyleKernelResolver({ bridge: mockBridge, precompiledRules: rules });
  // A fake bridge without the availability getters stays tri-state unknown
  // until outputs are read; the getters then resolve as unavailable (null).
  assert.equal(facade.hasKernelExtras, false);
  assert.equal(facade.hasKernelCustomProps, false);
  const node = el('div', { className: 'host' });
  const root = doc([node]);
  facade.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(facade.getComputedExtraStyle(node), null);
  assert.equal(facade.getRawCustom(node), null);
  facade.dispose();
});

test('M112 partial computed-extras export surface fails closed at construction (KERNEL_ABI_UNSUPPORTED)', async () => {
  const { instance } = await WebAssembly.instantiate(coreBytes(), {});
  const base = instance.exports;
  // Remove one export from the extras trio while keeping the rest.
  const partial = {};
  for (const key of Object.keys(base)) partial[key] = base[key];
  delete partial.air_style_extras_len;
  const rules = apr1FromCss([MAIN_CSS]);
  assert.throws(
    () => createStyleKernelResolver({ exports: partial, memory: base.memory, precompiledRules: rules }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
  );
  const partialCustom = {};
  for (const key of Object.keys(base)) partialCustom[key] = base[key];
  delete partialCustom.air_style_custom_props_ptr;
  assert.throws(
    () => createStyleKernelResolver({ exports: partialCustom, memory: base.memory, precompiledRules: rules }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
  );
});

// ---------------------------------------------------------------------------
// 6. Concurrent sessions on one wasm instance stay isolated
// ---------------------------------------------------------------------------

test('M112 two resolvers on one dist-v5 instance do not alias each other SCX1/SCR1 data', async () => {
  const { instance } = await WebAssembly.instantiate(coreBytes(), {});
  const core = { exports: instance.exports, memory: instance.exports.memory };
  const facadeA = createStyleKernelResolver({
    core,
    precompiledRules: apr1FromCss(['.a { direction: rtl; --only-a: 1; }']),
  });
  const facadeB = createStyleKernelResolver({
    core,
    precompiledRules: apr1FromCss(['.b { writing-mode: vertical-lr; --only-b: 2; }']),
  });
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const rootA = doc([a]);
  const rootB = doc([b]);
  facadeA.resolveTree(rootA, { viewport: VIEWPORT });
  facadeB.resolveTree(rootB, { viewport: VIEWPORT });

  const extraA = facadeA.getComputedExtraStyle(a);
  const extraB = facadeB.getComputedExtraStyle(b);
  assert.equal(extraA.direction, 'rtl');
  assert.equal(extraA.writingMode, 'horizontal-tb');
  assert.equal(extraB.direction, 'ltr');
  assert.equal(extraB.writingMode, 'vertical-lr');
  assert.equal(facadeA.getRawCustom(a).get('--only-a'), '1');
  assert.equal(facadeA.getRawCustom(a).has('--only-b'), false);
  assert.equal(facadeB.getRawCustom(b).get('--only-b'), '2');
  assert.equal(facadeB.getRawCustom(b).has('--only-a'), false);
  // Re-resolving A after B still reflects A's own session buffers.
  facadeA.resolveTree(rootA, { viewport: VIEWPORT });
  assert.equal(facadeA.getComputedExtraStyle(a).direction, 'rtl');
  assert.equal(facadeA.getRawCustom(a).get('--only-a'), '1');
  facadeA.dispose();
  facadeB.dispose();
});
