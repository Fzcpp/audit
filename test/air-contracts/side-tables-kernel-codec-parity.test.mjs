/**
 * M318: parity between the extracted pure side-table kernel codec
 * (`src/air-contracts/style-side-tables-kernel-codec.mjs`) and the independent
 * reference decoders on real unified-core kernel tables (UST1 side tables,
 * SCT1 content, SCX1 computed extras, SCR1 raw custom properties), plus the
 * production-bundle guard that keeps
 * `src/air-kernel-bridge/style-kernel-bridge.mjs` out of the engine bundle.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as codec from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { encodeTreeV2, normalizeResolverViewport } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from '../air-style/helpers/kernel-test-harness.mjs';
import { doc, el, textNode } from '../air-style/helpers.mjs';
import {
  decodeSst1 as referenceDecodeSst1,
  decodeSideTables as referenceDecodeSideTables,
  decodeUst1SideTables as referenceDecodeUst1SideTables,
} from '../air-style-kernel/wasm.mjs';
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

const EXPECTED_STYLE_KERNEL_ERROR = {
  INVALID_OPTIONS: 'STYLE_KERNEL_INVALID_OPTIONS',
  INVALID_WASM_SOURCE: 'STYLE_KERNEL_INVALID_WASM_SOURCE',
  WASM_UNAVAILABLE: 'STYLE_KERNEL_WASM_UNAVAILABLE',
  WASM_COMPILE_FAILED: 'STYLE_KERNEL_WASM_COMPILE_FAILED',
  WASM_INSTANTIATE_FAILED: 'STYLE_KERNEL_WASM_INSTANTIATE_FAILED',
  ASYNC_LOAD_REQUIRED: 'STYLE_KERNEL_ASYNC_LOAD_REQUIRED',
  MISSING_EXPORT: 'STYLE_KERNEL_MISSING_EXPORT',
  ABI_VERSION_MISMATCH: 'STYLE_KERNEL_ABI_VERSION_MISMATCH',
  INVALID_BYTES: 'STYLE_KERNEL_INVALID_BYTES',
  INVALID_TREE: 'STYLE_KERNEL_INVALID_TREE',
  APR1_REJECTED: 'STYLE_KERNEL_APR1_REJECTED',
  TREE_REJECTED: 'STYLE_KERNEL_TREE_REJECTED',
  BAD_HANDLE: 'STYLE_KERNEL_BAD_HANDLE',
  OUT_OF_BOUNDS: 'STYLE_KERNEL_OUT_OF_BOUNDS',
  RULES_NOT_SET: 'STYLE_KERNEL_RULES_NOT_SET',
  TREE_NOT_SET: 'STYLE_KERNEL_TREE_NOT_SET',
  RESOLVE_FAILED: 'STYLE_KERNEL_RESOLVE_FAILED',
  NODE_NON_REPRESENTABLE: 'STYLE_KERNEL_NODE_NON_REPRESENTABLE',
  NODE_UNSUPPORTED: 'STYLE_KERNEL_NODE_UNSUPPORTED',
  NODE_ERROR: 'STYLE_KERNEL_NODE_ERROR',
  NOT_RESOLVED: 'STYLE_KERNEL_NOT_RESOLVED',
  DISPOSED: 'STYLE_KERNEL_DISPOSED',
  SST1_INVALID: 'STYLE_KERNEL_SST1_INVALID',
  UST1_INVALID: 'STYLE_KERNEL_UST1_INVALID',
  SCT1_INVALID: 'STYLE_KERNEL_SCT1_INVALID',
  SCX1_INVALID: 'STYLE_KERNEL_SCX1_INVALID',
  SCR1_INVALID: 'STYLE_KERNEL_SCR1_INVALID',
  SIDE_ENCODE_FAILED: 'STYLE_KERNEL_SIDE_ENCODE_FAILED',
  ABI_VIOLATION: 'STYLE_KERNEL_ABI_VIOLATION',
  INJECTION_CONFLICT: 'STYLE_KERNEL_INJECTION_CONFLICT',
  MEMORY_INVALID: 'STYLE_KERNEL_MEMORY_INVALID',
  MEMORY_CONFLICT: 'STYLE_KERNEL_MEMORY_CONFLICT',
  HANDOFF_UNAVAILABLE: 'STYLE_KERNEL_HANDOFF_UNAVAILABLE',
  HANDOFF_REJECTED: 'STYLE_KERNEL_HANDOFF_REJECTED',
};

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
  }
  assert.equal(typeof codec.StyleKernelError, 'function', 'StyleKernelError exported');
  assert.equal(codec.StyleKernelError.name, 'StyleKernelError');
  assert.deepEqual(codec.STYLE_KERNEL_ERROR, EXPECTED_STYLE_KERNEL_ERROR, 'error code table is exact');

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

test('M318 parity: real kernel UST1/SCT1/SCX1/SCR1 tables decode identically through codec and reference decoders', () => {
  const rulesBytes = encodeKernelRules(RULES);
  const { treeBytes } = buildTree(rulesBytes);
  const live = captureLiveTables(rulesBytes, treeBytes);
  try {
    assert.equal(magicOf(live.sideBytes), 'UST1');
    assert.equal(magicOf(live.contentBytes), 'SCT1');
    assert.equal(magicOf(live.extrasBytes), 'SCX1');
    assert.equal(magicOf(live.customPropsBytes), 'SCR1');

    // UST1 side tables (magic dispatch + direct UST1 path + reference parity).
    assert.deepEqual(codec.decodeSideTables(live.sideBytes), referenceDecodeSideTables(live.sideBytes));
    assert.deepEqual(codec.decodeUst1SideTables(live.sideBytes), referenceDecodeUst1SideTables(live.sideBytes));
    assert.deepEqual(codec.decodeUst1SideTables(live.sideBytes), codec.decodeSideTables(live.sideBytes));

    // SCT1 content table.
    const content = codec.decodeSct1ContentTable(live.contentBytes);
    assert.equal(content.nodeCount, live.nodeCount);
    assert.ok(content.rows.some((row) => row !== null && row.kind === 'string' && row.text === 'HI'));

    // SCX1 computed-extras table.
    const extras = codec.decodeStyleExtrasTable(live.extrasBytes);
    assert.equal(extras.nodeCount, live.nodeCount);
    assert.equal(extras.rows.some((row) => row.cursorKeyword === 'pointer' && row.direction === 'rtl'), true);

    // SCR1 raw custom-properties table.
    const custom = codec.decodeStyleCustomPropsTable(live.customPropsBytes, live.nodeCount);
    assert.equal(custom.entryCount > 0, true, 'custom properties present');

    // Corrupt input fails closed with the typed UST1 code.
    const badSide = live.sideBytes.slice();
    badSide[badSide.length - 1] ^= 0xff;
    assert.throws(
      () => codec.decodeSideTables(badSide),
      (err) => err && err.name === 'StyleKernelError' && err.code === EXPECTED_STYLE_KERNEL_ERROR.UST1_INVALID,
    );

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

test('M318 parity: export probes and session-table readers return the exact live unified-core tables', () => {
  const rulesBytes = encodeKernelRules(RULES);
  const { treeBytes } = buildTree(rulesBytes);
  const live = captureLiveTables(rulesBytes, treeBytes);
  try {
    const { ex, handle } = live;

    // Export-surface probes.
    assert.deepEqual({ ...codec.inspectStyleKernelContentExports(ex) }, { available: true, missing: [] });
    assert.deepEqual({ ...codec.inspectStyleKernelExtrasExports(ex) }, { available: true, missing: [] });
    assert.deepEqual({ ...codec.inspectStyleKernelCustomPropsExports(ex) }, { available: true, missing: [] });
    assert.deepEqual({ ...codec.inspectStyleKernelContentExports({}) }, { available: false, missing: [] });
    assert.deepEqual({ ...codec.inspectStyleKernelExtrasExports({}) }, { available: false, missing: [] });
    assert.deepEqual({ ...codec.inspectStyleKernelCustomPropsExports({}) }, { available: false, missing: [] });

    // Session-table readers over the live exports + shared memory.
    const contentRead = codec.readStyleKernelContentTable(ex, handle, ex.memory);
    assert.deepEqual(contentRead.bytes, live.contentBytes);
    assert.equal(contentRead.nodeCount, live.nodeCount);
    assert.deepEqual(contentRead.rows, codec.decodeSct1ContentTable(live.contentBytes).rows);
    const extrasRead = codec.readStyleKernelExtrasTable(ex, handle, ex.memory);
    assert.deepEqual(extrasRead.bytes, live.extrasBytes);
    assert.equal(extrasRead.nodeCount, live.nodeCount);
    assert.deepEqual(extrasRead.rows, codec.decodeStyleExtrasTable(live.extrasBytes).rows);
    const customRead = codec.readStyleKernelCustomPropsTable(ex, handle, ex.memory, live.nodeCount);
    assert.deepEqual(customRead, codec.decodeStyleCustomPropsTable(live.customPropsBytes, live.nodeCount).byRow);
    assert.equal(codec.readStyleKernelContentTable({}, handle), undefined);
    assert.equal(codec.readStyleKernelExtrasTable({}, handle), undefined);
    assert.equal(codec.readStyleKernelCustomPropsTable({}, handle), undefined);

    // Partial export surfaces fail closed with the typed missing-export code.
    const partial = { ...ex };
    partial.air_style_extras_count = () => 0;
    delete partial.air_style_extras_ptr;
    delete partial.air_style_extras_len;
    assert.throws(
      () => codec.inspectStyleKernelExtrasExports(partial),
      (err) => err && err.name === 'StyleKernelError' && err.code === EXPECTED_STYLE_KERNEL_ERROR.MISSING_EXPORT,
    );
  } finally {
    live.ex.air_style_session_free(live.handle);
  }
});

test('codec legacy SST1 v2 migration decoder matches the reference SST1 decoder and fails closed on bad version', () => {
  const poolCountOffset = 4 + 4 + 4 + codec.STYLE_KERNEL_SIDE_TABLE_COUNT * 4;
  const empty = new Uint8Array(poolCountOffset + 4 + codec.STYLE_KERNEL_SST1_STRING_POOL_COUNT * 4);
  empty.set([0x53, 0x53, 0x54, 0x31], 0); // "SST1"
  const view = new DataView(empty.buffer, empty.byteOffset, empty.byteLength);
  view.setUint32(4, codec.STYLE_KERNEL_SST1_VERSION, true);
  view.setUint32(8, codec.STYLE_KERNEL_SIDE_TABLE_COUNT, true);
  view.setUint32(poolCountOffset, codec.STYLE_KERNEL_SST1_STRING_POOL_COUNT, true);
  const decoded = codec.decodeSideTables(empty);
  assert.deepEqual(decoded, referenceDecodeSst1(empty));
  assert.equal(
    Object.keys(decoded).length,
    codec.STYLE_KERNEL_SIDE_TABLE_COUNT + codec.STYLE_KERNEL_SST1_STRING_POOL_COUNT,
  );
  for (const pool of codec.STYLE_KERNEL_SST1_STRING_POOLS) assert.deepEqual(decoded[pool], []);

  const badVersion = empty.slice();
  new DataView(badVersion.buffer, badVersion.byteOffset, badVersion.byteLength).setUint32(4, 1, true);
  assert.throws(
    () => codec.decodeSideTables(badVersion),
    (err) => err
      && err.name === 'StyleKernelError'
      && err.code === EXPECTED_STYLE_KERNEL_ERROR.SST1_INVALID
      && err.details.expectedVersion === codec.STYLE_KERNEL_SST1_VERSION
      && err.details.actualVersion === 1,
  );
});

test('M236 legacy SST1 v2 decoder accepts gridTracks rows and the optional fifth gridLineNames pool', () => {
  function sst1Fixture({ gridRows = [], gridLineNames = [] } = {}) {
    const out = [];
    const u8 = (v) => out.push(v & 0xff);
    const u32 = (v) => out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    const f64 = (v) => {
      const buf = new ArrayBuffer(8);
      new DataView(buf).setFloat64(0, v, true);
      out.push(...new Uint8Array(buf));
    };
    const bool = (v) => u8(v ? 1 : 0);
    const str = (s) => {
      u32(s.length);
      for (let i = 0; i < s.length; i += 1) {
        const u = s.charCodeAt(i);
        u8(u & 0xff);
        u8((u >>> 8) & 0xff);
      }
    };
    const track = (t) => {
      u32(t.kind);
      u32(t.unit);
      f64(t.value);
      bool(t.pxTerm !== undefined);
      if (t.pxTerm !== undefined) f64(t.pxTerm);
      u32(t.countKind);
      u32(t.count);
      for (const child of [t.min, t.max, t.fitValue]) {
        bool(child !== null);
        if (child !== null) track(child);
      }
      u32(t.tracks.length);
      for (const child of t.tracks) track(child);
      u32(t.nameIds.length);
      for (const id of t.nameIds) u32(id);
    };
    const trackList = (list) => {
      u32(list.length);
      for (const t of list) track(t);
    };
    const line = (l) => {
      u32(l.kind);
      u32(l.value);
      u32(l.name);
    };
    out.push(0x53, 0x53, 0x54, 0x31);
    u32(codec.STYLE_KERNEL_SST1_VERSION);
    u32(codec.STYLE_KERNEL_SIDE_TABLE_COUNT);
    const gridKind = SIDE_TABLE_KIND.indexOf('gridTracks');
    for (let kind = 0; kind < codec.STYLE_KERNEL_SIDE_TABLE_COUNT; kind += 1) {
      if (kind !== gridKind) {
        u32(0);
        continue;
      }
      u32(gridRows.length);
      for (const row of gridRows) {
        u32(row.axis);
        trackList(row.tracks);
        trackList(row.columnTracks);
        trackList(row.rowTracks);
        u32(row.autoFlow);
        line(row.columnStart);
        line(row.columnEnd);
        line(row.rowStart);
        line(row.rowEnd);
        u32(row.flags);
        trackList(row.autoColumns);
        trackList(row.autoRows);
      }
    }
    const hasGridLineNames = gridLineNames.length > 0;
    u32(hasGridLineNames
      ? codec.STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES
      : codec.STYLE_KERNEL_SST1_STRING_POOL_COUNT);
    for (const pool of codec.STYLE_KERNEL_SST1_STRING_POOLS) {
      if (pool === 'resources') {
        u32(1);
        str('bg.png');
      } else {
        u32(0);
      }
    }
    if (hasGridLineNames) {
      u32(gridLineNames.length);
      for (const name of gridLineNames) str(name);
    }
    return Uint8Array.from(out);
  }
  const hasCode = (code, inspect) => (err) => {
    assert.equal(err && err.name, 'StyleKernelError', `expected StyleKernelError, got ${err && err.name}`);
    assert.equal(err.code, code, `unexpected error code ${err && err.code}`);
    if (inspect) inspect(err);
    return true;
  };
  const trackNode = (overrides = {}) => ({
    kind: 2,
    unit: 1,
    value: 40,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
    ...overrides,
  });
  const gridRow = {
    axis: 3,
    tracks: [
      trackNode({ kind: 9, unit: 0, value: 0, nameIds: [1] }),
      trackNode({
        kind: 6,
        unit: 0,
        value: 0,
        min: trackNode(),
        max: trackNode({ kind: 3, value: 1 }),
      }),
    ],
    columnTracks: [trackNode({ unit: 8, value: 10, pxTerm: 2 })],
    rowTracks: [trackNode()],
    autoFlow: 6,
    columnStart: { kind: 3, value: 1, name: 1 },
    columnEnd: { kind: 4, value: 2, name: 1 },
    rowStart: { kind: 1, value: 2, name: 0 },
    rowEnd: { kind: 2, value: 3, name: 0 },
    flags: 1,
    autoColumns: [trackNode({ value: 40 })],
    autoRows: [trackNode({ value: 20 })],
  };
  const fivePoolBytes = sst1Fixture({ gridRows: [gridRow], gridLineNames: ['header'] });
  const decoded = codec.decodeSideTables(fivePoolBytes);
  assert.deepEqual(decoded, referenceDecodeSst1(fivePoolBytes));
  assert.equal(decoded.gridTracks.length, 1);
  const row = decoded.gridTracks[0];
  assert.equal(row.axis, 3);
  assert.equal(row.autoFlow, 6);
  assert.equal(row.flags, 1);
  assert.deepEqual(row.columnStart, { kind: 3, value: 1, name: 1 });
  assert.deepEqual(row.columnEnd, { kind: 4, value: 2, name: 1 });
  assert.deepEqual(row.rowStart, { kind: 1, value: 2, name: 0 });
  assert.deepEqual(row.rowEnd, { kind: 2, value: 3, name: 0 });
  assert.equal(row.tracks[0].kind, 9);
  assert.deepEqual(row.tracks[0].nameIds, [1]);
  assert.equal(row.tracks[0].pxTerm, 0);
  assert.equal(row.tracks[1].min.value, 40);
  assert.equal(row.tracks[1].max.kind, 3);
  assert.equal(row.columnTracks[0].unit, 8);
  assert.equal(row.columnTracks[0].pxTerm, 2);
  assert.equal(row.autoColumns[0].value, 40);
  assert.equal(row.autoRows[0].value, 20);
  assert.deepEqual(decoded.gridLineNames, ['header']);
  assert.deepEqual(decoded.resources, ['bg.png']);
  assert.equal(
    Object.keys(decoded).length,
    codec.STYLE_KERNEL_SIDE_TABLE_COUNT + codec.STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES,
  );
  assert.equal(codec.STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL, 'gridLineNames');
  assert.equal(codec.STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES, 5);

  // Legacy 4-pool dumps with gridTracks rows omit the gridLineNames key.
  const fourPoolBytes = sst1Fixture({ gridRows: [gridRow] });
  const fourPool = codec.decodeSideTables(fourPoolBytes);
  assert.deepEqual(fourPool, referenceDecodeSst1(fourPoolBytes));
  assert.equal('gridLineNames' in fourPool, false);
  assert.equal(fourPool.gridTracks.length, 1);
  assert.equal(
    Object.keys(fourPool).length,
    codec.STYLE_KERNEL_SIDE_TABLE_COUNT + codec.STYLE_KERNEL_SST1_STRING_POOL_COUNT,
  );

  // Pool counts outside 4/5 fail closed; truncated gridTracks rows too.
  const emptyFour = sst1Fixture({});
  const poolCountOffset = 4 + 4 + 4 + codec.STYLE_KERNEL_SIDE_TABLE_COUNT * 4;
  for (const badCount of [3, 6]) {
    const badPool = emptyFour.slice();
    new DataView(badPool.buffer, badPool.byteOffset, badPool.byteLength)
      .setUint32(poolCountOffset, badCount, true);
    assert.throws(
      () => codec.decodeSideTables(badPool),
      hasCode(codec.STYLE_KERNEL_ERROR.SST1_INVALID, (err) => assert.equal(err.details.poolCount, badCount)),
      `pool count ${badCount} must fail closed`,
    );
  }
  for (const cut of [12 + (SIDE_TABLE_KIND.indexOf('gridTracks') + 2) * 4, fivePoolBytes.length - 3]) {
    assert.throws(
      () => codec.decodeSideTables(fivePoolBytes.slice(0, cut)),
      hasCode(codec.STYLE_KERNEL_ERROR.SST1_INVALID),
      `truncated SST1 at ${cut}`,
    );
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
