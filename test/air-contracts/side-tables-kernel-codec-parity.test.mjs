/**
 * M318: parity between the extracted pure side-table kernel codec
 * (`src/air-contracts/style-side-tables-kernel-codec.mjs`) and the original
 * bridge decoders/readers on real unified-core kernel tables (UST1 side
 * tables, SCT1 content, SCX1 computed extras, SCR1 raw custom properties),
 * plus the production-bundle guard that keeps
 * `src/air-kernel-bridge/style-kernel-bridge.mjs` out of the engine bundle.
 *
 * The bridge import here is test-side only: the bridge file stays on disk for
 * its existing suites while production imports the pure codec module.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as codec from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import {
  STYLE_KERNEL_ERROR as BRIDGE_ERROR,
  decodeSct1ContentTable as bridgeDecodeSct1ContentTable,
  decodeSideTables as bridgeDecodeSideTables,
  decodeStyleCustomPropsTable as bridgeDecodeStyleCustomPropsTable,
  decodeStyleExtrasTable as bridgeDecodeStyleExtrasTable,
  decodeUst1SideTables as bridgeDecodeUst1SideTables,
  inspectStyleKernelContentExports as bridgeInspectStyleKernelContentExports,
  inspectStyleKernelCustomPropsExports as bridgeInspectStyleKernelCustomPropsExports,
  inspectStyleKernelExtrasExports as bridgeInspectStyleKernelExtrasExports,
  readStyleKernelContentTable as bridgeReadStyleKernelContentTable,
  readStyleKernelCustomPropsTable as bridgeReadStyleKernelCustomPropsTable,
  readStyleKernelExtrasTable as bridgeReadStyleKernelExtrasTable,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { encodeTreeV2, normalizeResolverViewport } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from '../air-style/helpers/kernel-test-harness.mjs';
import { doc, el, textNode } from '../air-style/helpers.mjs';
import { bundleEngine } from '../../tools/wx-build/engine-bundle.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CODEC_PATH = path.join(AUDIT_ROOT, 'src', 'air-contracts', 'style-side-tables-kernel-codec.mjs');
const RESOLVER_PATH = path.join(AUDIT_ROOT, 'src', 'air-style', 'kernel-resolver.mjs');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const VIEWPORT = Object.freeze({ width: 800, height: 600 });

const RULES = [
  {
    selector: '.host',
    declarations: {
      background: 'linear-gradient(red, blue)',
      'font-family': 'Inter, sans-serif',
      'font-variant-numeric': 'tabular-nums',
      'box-shadow': '0 1px 2px #000',
      cursor: 'pointer',
      direction: 'rtl',
      content: '"HI"',
      '--brand': '#123456',
    },
  },
  { selector: '.host::before', declarations: { content: '"P"' } },
];

const PUBLIC_FUNCTIONS = [
  'decodeSideTables',
  'decodeUst1SideTables',
  'decodeSct1ContentTable',
  'decodeStyleExtrasTable',
  'decodeStyleCustomPropsTable',
  'inspectStyleKernelContentExports',
  'inspectStyleKernelExtrasExports',
  'inspectStyleKernelCustomPropsExports',
  'readStyleKernelContentTable',
  'readStyleKernelExtrasTable',
  'readStyleKernelCustomPropsTable',
];

let cachedCoreModule = null;
function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH)));
  }
  return cachedCoreModule;
}

function freshCoreExports() {
  return new WebAssembly.Instance(coreModule(), {}).exports;
}

function buildTree(rulesBytes) {
  const root = doc([el('div', { className: 'host', children: [textNode('x')] })]);
  const normalized = normalizeResolverViewport({ viewport: VIEWPORT });
  const treeBytes = encodeTreeV2(root, {
    viewport: { width: normalized.width, height: normalized.height },
    defaultFontSize: 16,
    uaDefaults: true,
    schemaRev: 0,
    safeAreaInsets: normalized.safeArea,
    media: normalized.media,
    pseudoElements: ['::before'],
  });
  return { root, treeBytes };
}

function writeInput(exportsObj, bytes) {
  const ptr = exportsObj.air_style_input_ensure(bytes.length);
  assert.notEqual(ptr, 0, 'air_style_input_ensure returned 0');
  new Uint8Array(exportsObj.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function captureLiveTables(rulesBytes, treeBytes) {
  const ex = freshCoreExports();
  const handle = ex.air_style_session_new();
  assert.notEqual(handle, 0, 'air_style_session_new returned 0');
  const rulesPtr = writeInput(ex, rulesBytes);
  assert.equal(ex.air_style_register_rules(handle, rulesPtr, rulesBytes.length), 0, 'rules accepted');
  const treePtr = writeInput(ex, treeBytes);
  assert.equal(ex.air_style_set_tree(handle, treePtr, treeBytes.length), 0, 'tree accepted');
  assert.equal(ex.air_style_resolve(handle), 0, 'resolve accepted');
  const slice = (ptr, len) => {
    assert.ok(len > 0, 'expected non-empty kernel table');
    return new Uint8Array(ex.memory.buffer, ptr, len).slice();
  };
  return {
    ex,
    handle,
    nodeCount: ex.air_style_node_count(handle),
    sideBytes: slice(ex.air_style_side_bytes_ptr(handle), ex.air_style_side_bytes_len(handle)),
    contentBytes: slice(ex.air_style_content_ptr(handle), ex.air_style_content_len(handle)),
    extrasBytes: slice(ex.air_style_extras_ptr(handle), ex.air_style_extras_len(handle)),
    customPropsBytes: slice(ex.air_style_custom_props_ptr(handle), ex.air_style_custom_props_len(handle)),
  };
}

function magicOf(bytes) {
  return String.fromCharCode(...bytes.slice(0, 4));
}

test('M318 codec module: pure ESM surface, no wasm/bridge code, kernel-resolver has zero bridge imports', () => {
  for (const name of PUBLIC_FUNCTIONS) {
    assert.equal(typeof codec[name], 'function', `${name} is exported as a function`);
    assert.equal(typeof codec[name], typeof bridgeDecodeSideTables, `${name} callable`);
  }
  assert.equal(typeof codec.StyleKernelError, 'function', 'StyleKernelError exported');
  assert.equal(codec.StyleKernelError.name, 'StyleKernelError');
  assert.deepEqual(codec.STYLE_KERNEL_ERROR, BRIDGE_ERROR, 'error code table matches the bridge');

  const source = readFileSync(CODEC_PATH, 'utf8');
  assert.equal(source.includes('WebAssembly'), false, 'codec module must not mention WebAssembly');
  assert.equal(source.includes('instantiate'), false, 'codec module must not mention instantiate');
  assert.equal(source.includes('StyleKernelSession'), false, 'codec module must not carry session code');
  assert.equal(source.includes('StyleKernelBridge'), false, 'codec module must not carry bridge code');
  assert.equal(source.includes('createStyleKernelBridge'), false, 'codec module must not carry the bridge factory');
  assert.equal(/from\s+['"]node:/.test(source), false, 'codec module must not import node: built-ins');
  assert.equal(source.includes('\r'), false, 'codec module must use LF endings');

  const resolverSource = readFileSync(RESOLVER_PATH, 'utf8');
  assert.equal(resolverSource.includes('style-kernel-bridge'), false, 'kernel-resolver must not import the bridge');
  assert.equal(resolverSource.includes('createStyleKernelBridge'), false, 'kernel-resolver must not reference the bridge factory');
  assert.equal(
    resolverSource.includes("from '../air-contracts/style-side-tables-kernel-codec.mjs'"),
    true,
    'kernel-resolver imports the pure codec module',
  );
});

test('M318 parity: real kernel UST1/SCT1/SCX1/SCR1 tables decode identically through codec and bridge', () => {
  const rulesBytes = encodeKernelRules(RULES);
  const { treeBytes } = buildTree(rulesBytes);
  const live = captureLiveTables(rulesBytes, treeBytes);
  try {
    assert.equal(magicOf(live.sideBytes), 'UST1');
    assert.equal(magicOf(live.contentBytes), 'SCT1');
    assert.equal(magicOf(live.extrasBytes), 'SCX1');
    assert.equal(magicOf(live.customPropsBytes), 'SCR1');

    // UST1 side tables (magic dispatch + direct UST1 path + legacy SST1 error parity).
    assert.deepEqual(codec.decodeSideTables(live.sideBytes), bridgeDecodeSideTables(live.sideBytes));
    assert.deepEqual(codec.decodeUst1SideTables(live.sideBytes), bridgeDecodeUst1SideTables(live.sideBytes));
    assert.deepEqual(codec.decodeUst1SideTables(live.sideBytes), codec.decodeSideTables(live.sideBytes));

    // SCT1 content table.
    const content = codec.decodeSct1ContentTable(live.contentBytes);
    assert.deepEqual(content, bridgeDecodeSct1ContentTable(live.contentBytes));
    assert.equal(content.nodeCount, live.nodeCount);
    assert.ok(content.rows.some((row) => row !== null && row.kind === 'string' && row.text === 'HI'));

    // SCX1 computed-extras table.
    const extras = codec.decodeStyleExtrasTable(live.extrasBytes);
    assert.deepEqual(extras, bridgeDecodeStyleExtrasTable(live.extrasBytes));
    assert.equal(extras.nodeCount, live.nodeCount);
    assert.equal(extras.rows.some((row) => row.cursorKeyword === 'pointer' && row.direction === 'rtl'), true);

    // SCR1 raw custom-properties table.
    const custom = codec.decodeStyleCustomPropsTable(live.customPropsBytes, live.nodeCount);
    assert.deepEqual(custom, bridgeDecodeStyleCustomPropsTable(live.customPropsBytes, live.nodeCount));
    assert.equal(custom.entryCount > 0, true, 'custom properties present');

    // Corrupt input fails closed with the same code on both modules.
    const badSide = live.sideBytes.slice();
    badSide[badSide.length - 1] ^= 0xff;
    for (const fn of [codec.decodeSideTables, bridgeDecodeSideTables]) {
      assert.throws(
        () => fn(badSide),
        (err) => err && err.name === 'StyleKernelError' && err.code === BRIDGE_ERROR.UST1_INVALID,
      );
    }

    // End-to-end resolver path: its decoded side tables equal the codec decode
    // of the live kernel UST1 bytes.
    const resolver = createStyleKernelResolver({
      core: { exports: live.ex, memory: live.ex.memory },
      precompiledRules: rulesBytes,
    });
    try {
      const { root } = buildTree(rulesBytes);
      const out = resolver.resolveTree(root, { viewport: VIEWPORT });
      assert.equal(out.nodeCount, live.nodeCount);
      assert.deepEqual(resolver.getStyleRecordV2SideTables(), codec.decodeSideTables(live.sideBytes));
    } finally {
      resolver.dispose();
    }
  } finally {
    live.ex.air_style_session_free(live.handle);
  }
});

test('M318 parity: export probes and session-table readers match the bridge on live unified-core exports', () => {
  const rulesBytes = encodeKernelRules(RULES);
  const { treeBytes } = buildTree(rulesBytes);
  const live = captureLiveTables(rulesBytes, treeBytes);
  try {
    const { ex, handle } = live;

    // Export-surface probes.
    assert.deepEqual(codec.inspectStyleKernelContentExports(ex), bridgeInspectStyleKernelContentExports(ex));
    assert.deepEqual(codec.inspectStyleKernelExtrasExports(ex), bridgeInspectStyleKernelExtrasExports(ex));
    assert.deepEqual(codec.inspectStyleKernelCustomPropsExports(ex), bridgeInspectStyleKernelCustomPropsExports(ex));
    assert.deepEqual({ ...codec.inspectStyleKernelExtrasExports({}) }, { available: false, missing: [] });
    assert.deepEqual(codec.inspectStyleKernelExtrasExports({}), bridgeInspectStyleKernelExtrasExports({}));
    assert.deepEqual(codec.inspectStyleKernelCustomPropsExports({}), bridgeInspectStyleKernelCustomPropsExports({}));

    // Session-table readers over the live exports + shared memory.
    assert.deepEqual(
      codec.readStyleKernelContentTable(ex, handle, ex.memory),
      bridgeReadStyleKernelContentTable(ex, handle, ex.memory),
    );
    assert.deepEqual(
      codec.readStyleKernelExtrasTable(ex, handle, ex.memory),
      bridgeReadStyleKernelExtrasTable(ex, handle, ex.memory),
    );
    assert.deepEqual(
      codec.readStyleKernelCustomPropsTable(ex, handle, ex.memory, live.nodeCount),
      bridgeReadStyleKernelCustomPropsTable(ex, handle, ex.memory, live.nodeCount),
    );
    assert.equal(codec.readStyleKernelContentTable({}, handle), undefined);
    assert.equal(codec.readStyleKernelExtrasTable({}, handle), undefined);
    assert.equal(codec.readStyleKernelCustomPropsTable({}, handle), undefined);

    // Partial export surfaces fail closed identically (same name + code).
    const partial = { ...ex };
    partial.air_style_extras_count = () => 0;
    delete partial.air_style_extras_ptr;
    delete partial.air_style_extras_len;
    for (const inspect of [codec.inspectStyleKernelExtrasExports, bridgeInspectStyleKernelExtrasExports]) {
      assert.throws(
        () => inspect(partial),
        (err) => err && err.name === 'StyleKernelError' && err.code === BRIDGE_ERROR.MISSING_EXPORT,
      );
    }
  } finally {
    live.ex.air_style_session_free(live.handle);
  }
});

test('M318 bundle: offline engine bundle dry run excludes style-kernel-bridge.mjs and includes the pure codec', () => {
  const bundle = bundleEngine({
    cwd: AUDIT_ROOT,
    entry: 'tools/wx-build/engine-entry.mjs',
    rootDir: AUDIT_ROOT,
    minifyWhitespace: false,
  });
  const paths = bundle.modules.map((entry) => entry.path);
  assert.equal(bundle.moduleCount, bundle.modules.length, 'moduleCount matches module list');
  assert.equal(
    paths.includes('src/air-kernel-bridge/style-kernel-bridge.mjs'),
    false,
    'style-kernel-bridge.mjs must not be bundled into the production engine bundle',
  );
  assert.equal(
    paths.includes('src/air-contracts/style-side-tables-kernel-codec.mjs'),
    true,
    'pure side-table codec is bundled',
  );
  assert.equal(paths.includes('src/air-style/kernel-resolver.mjs'), true, 'kernel-resolver is bundled');
  assert.equal(bundle.code.includes('style-kernel-bridge'), false, 'bundle text carries no bridge path');
  assert.equal(bundle.code.includes('WebAssembly'), true, 'bundle still carries wasm runtime code from its legitimate owners');
});
