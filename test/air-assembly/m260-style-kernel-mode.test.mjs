/**
 * M260: style kernel mode in the runtime assembly (terminal ABI5 state,
 * ADR-033).
 *
 * The unified core is the committed `crates/audit-core/dist/audit_core.wasm`
 * artifact (`air_core_abi_version() === 5`, `air_core_capabilities() ===
 * 0x7ffffffe`). The style resolver is kernel-only with no JS engine fallback
 * path: legacy mode option keys on the JS options object are ignored and the
 * pure kernel path always executes. The assembly builds the M250 style-kernel
 * resolver facade
 * (`src/air-style/kernel-resolver.mjs`) from APR1 v1 `precompiledRules` bytes +
 * the injected unified core's `air_style_*` namespace (or an explicit
 * `options.styleKernel` binding) and routes `resolveTree` / `resolveDirty` /
 * `resolveNode` / `resolvePseudo` / `getStyleRecordV2` / side tables /
 * computedBox-facing getters through it.
 *
 * Covered on ABI5 dist:
 *   - mode selection: default + explicit kernel construct the facade; legacy
 *     mode option keys are ignored and the kernel facade still runs;
 *   - kernel row fixtures: plain styles, gridTracks, env safe-area, media and
 *     pseudo states across viewports, pseudo-element rows + kernel SCT1 content,
 *     counters, box extras / side rows, table styles, computedBox getters;
 *   - resolveDirty row diff, resolveNode, expandDirty and invalidation;
 *   - layout box parity from v2 rows + UST1 side tables and renderFrame;
 *   - M347 render-plan determinism and fixture geometry;
 *   - M435 extras-only declaration resolving via rev3 extras;
 *   - explicit standalone style-kernel bindings + BASE_HIDE_RULES opt-out;
 *   - fail-closed negatives (missing binding, missing STYLE capability, synthetic
 *     non-ABI5 core probes, stripped `air_style_*` exports, decoded rule tables,
 *     malformed APR1 bytes, invalid option shapes, typed kernel row errors).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import {
  createSideTables,
  getStyleRecordV2Interner,
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  createBackdropCapableGL2,
  createFakePlatform,
  createMockGL2,
  decodeDrawInstances,
  readLayoutWasm,
} from './helpers.mjs';

const CORE_WASM_PATH = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const STYLE_WASM_PATH = CORE_WASM_PATH;
const CORE_ABI_VERSION = 5;
const CORE_CAPS = 0x7ffffffe;
const DEFAULT_VIEWPORT = { width: 800, height: 600, dpr: 1 };

let coreModuleCache = null;
let styleModuleCache = null;

function coreModule() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH));
  return coreModuleCache;
}

function styleModule() {
  if (styleModuleCache === null) styleModuleCache = new WebAssembly.Module(fs.readFileSync(STYLE_WASM_PATH));
  return styleModuleCache;
}

function makeCoreBinding() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const TEST_FONT_ASSET = encodeFontAsset({
  unitsPerEm: 1000,
  fontSizePx: 1000,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 40,
  xHeightUnits: 500,
  faceIndex: 0,
  fontHash: 0x0badf00d,
  codePoints: [0x20, 0x41, 0x56, 0x68, 0x69, 0x70, 0x78],
  advancesUnits: [250, 620, 620, 500, 500, 500, 500],
  kernPairsUnits: [],
  coverageIntervals: [{ start: 0x20, end: 0x7e }],
});

function buildAssembly({
  html,
  cssTexts = [],
  viewport = DEFAULT_VIEWPORT,
  precompiledRules,
  unifiedCore = makeCoreBinding(),
  gl = createMockGL2({}),
  extra = {},
}) {
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  const platform = createFakePlatform({ gl, viewport });
  const doc = buildDocumentFromHtml(html);
  const options = {
    platform,
    doc,
    precompiledRules: precompiledRules !== undefined ? precompiledRules : baked.bytes,
    viewport,
    fontAsset: TEST_FONT_ASSET,
    ...extra,
  };
  if (unifiedCore !== null) options.unifiedCore = unifiedCore;
  const handle = createAir1RuntimeAssembly(options);
  return { handle, doc, baked, platform, gl };
}

function collectElements(root) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const isElement = node.nodeType === 1
      || (typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#');
    if (isElement) out.push(node);
    for (const child of node.childNodes || []) visit(child);
  };
  visit(root);
  return out;
}

function f32RoundDeep(value) {
  if (typeof value === 'number') {
    const rounded = Math.fround(value);
    return rounded === 0 ? 0 : rounded;
  }
  if (Array.isArray(value)) return value.map(f32RoundDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = f32RoundDeep(value[key]);
    return out;
  }
  return value;
}

function expectedSideTables(tables) {
  const interner = getStyleRecordV2Interner(tables);
  const out = {
    ...tables,
    resources: [...interner.resources.keys()],
    fontFamilies: [...interner.fontFamilies.keys()],
    keyframes: [...interner.keyframes.keys()],
    properties: [...interner.properties.keys()],
  };
  const gridLineNames = [...interner.gridLineNames.keys()];
  if (gridLineNames.length > 0) out.gridLineNames = gridLineNames;
  return f32RoundDeep(out);
}

function assertColorClose(actual, expected, message) {
  assert.equal(actual.length, expected.length, `${message}: color length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= 1e-4,
      `${message}: channel ${i} expected ~${expected[i]}, got ${actual[i]}`,
    );
  }
}

function assertAirAssemblyError(fn, expectedCode, check, label) {
  assert.throws(fn, (err) => {
    assert.equal(err.name, 'AirAssemblyError', `${label}: expected AirAssemblyError, got ${err.name}: ${err.message}`);
    assert.equal(err.code, expectedCode, `${label}: code ${err.code} !== ${expectedCode} (${err.message})`);
    if (typeof check === 'function') check(err);
    return true;
  });
}

function v2Row(resolver, node, pseudoElement) {
  const row = resolver.getStyleRecordV2(node, pseudoElement);
  assert.ok(row instanceof Uint32Array, `row expected for ${node && node.id ? `#${node.id}` : 'node'}`);
  assert.equal(row.length, 128, 'v2 row is 128 words');
  return row;
}

function readLength(row, prefix) {
  return {
    unit: row[STYLE_V2_WORD[`${prefix}_UNIT`]] >>> 0,
    value: readV2F32(row, STYLE_V2_WORD[`${prefix}_VALUE`]),
  };
}

function readScalar(row, prefix) {
  return {
    kind: row[STYLE_V2_WORD[`${prefix}_KIND`]] >>> 0,
    value: readV2F32(row, STYLE_V2_WORD[`${prefix}_VALUE`]),
  };
}

function paintColor(row) {
  return [
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_R),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_G),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_B),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_A),
  ];
}

function paintBackground(row) {
  return [
    readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R),
    readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G),
    readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B),
    readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A),
  ];
}

// ---------------------------------------------------------------------------
// 1. Mode selection: kernel is the only style path; legacy mode keys are ignored
// ---------------------------------------------------------------------------

test('M260/M453 ABI5 kernel mode: default and kernel construct the facade; legacy mode keys are ignored and the kernel path still runs', () => {
  const core = makeCoreBinding();
  assert.equal(core.exports.air_core_abi_version(), CORE_ABI_VERSION);
  assert.equal(core.exports.air_core_capabilities(), CORE_CAPS);

  const defaultBuilt = buildAssembly({
    html: '<div class="a">x</div>',
    cssTexts: ['.a { color: #112233 }'],
  });
  try {
    assert.equal('styleKernelMode' in defaultBuilt.handle, false, 'no legacy style mode knob on the handle');
    assert.equal('renderPlanMode' in defaultBuilt.handle, false, 'no legacy render-plan mode knob on the handle');
    assert.notEqual(defaultBuilt.handle.styleKernelFacade, null, 'default kernel mode built the facade');
    assert.equal(Object.isFrozen(defaultBuilt.handle.styleResolver), true, 'default resolver is the frozen kernel view');
    assert.equal(defaultBuilt.handle.styleResolver.name, 'style-kernel-resolver');
    assert.equal(defaultBuilt.handle.styleResolver.kernelFacade, defaultBuilt.handle.styleKernelFacade);
    assert.equal(defaultBuilt.handle.styleKernelFacade.styleResolver, undefined, 'the underlying facade is not the resolver');

    const report = defaultBuilt.handle.styleResolver.report();
    assert.equal(report.mode, 'unified-core');
    assert.equal(report.kernelKind, 'adapter');
    assert.equal(report.abiVersion, 1);
    assert.equal(report.recordWords, 128);
    assert.equal(report.schemaRev, 3);
    assert.equal(report.includeBaseHideRules, true);
    assert.equal(report.hasContentDelegate, false, 'M540 removed the JS content delegate');
    assert.equal(report.hasKernelContent, true, 'kernel SCT1 content rows are the content source');
    assert.equal(report.contentSource, 'kernel');
  } finally {
    defaultBuilt.handle.dispose();
  }

  // Explicit kernel mode constructs the same facade.
  const kernelBuilt = buildAssembly({
    html: '<div class="a">x</div>',
    cssTexts: ['.a { color: #112233 }'],
    extra: { styleKernelMode: 'kernel' },
  });
  try {
    const view = kernelBuilt.handle.styleResolver;
    assert.equal('styleKernelMode' in kernelBuilt.handle, false, 'legacy style mode key is not exposed');
    assert.equal(Object.isFrozen(view), true, 'kernel mode resolver is the frozen facade view');
    assert.equal(view.name, 'style-kernel-resolver');
    assert.equal(view.kernelFacade, kernelBuilt.handle.styleKernelFacade);
    // M309 facade getters are forwarded as functions; the remaining unsupported
    // members and JS-private internals stay omitted so consumers gate on `typeof`.
    for (const name of [
      'getMarginAuto', 'getGridStyle', 'getBackgroundLayers', 'getStyleShadows',
      'getAnimationStyle', 'getFlexStyle', 'getAlignSelf', 'getAlignContent',
      'getFlexOrder', 'getAspectRatio', 'getTextStyle', 'getComputedBox',
    ]) {
      assert.equal(typeof view[name], 'function', `kernel resolver view exposes ${name}`);
    }
    for (const name of [
      'getBoxExtras', 'getTableSpan', 'getCalcLengths', 'getMathLengthDecomps',
      'getSideTables', 'setRules', '_lookupSideEntry', '_tables', '_cache',
    ]) {
      assert.equal(typeof view[name], 'undefined', `kernel resolver view omits ${name}`);
    }
    for (const name of [
      'resolveTree', 'resolveDirty', 'expandDirty', 'resolveNode', 'resolvePseudo',
      'getStyleRecordV2', 'getStyleRecordV2Error', 'getStyleRecordV2SideTables',
      'getRootFontSize', 'getTextOverflow', 'getVerticalAlign', 'getFlexBasis',
      'getTableStyle', 'getPseudoRules', 'getPseudoContent', 'invalidateAll',
    ]) {
      assert.equal(typeof view[name], 'function', `kernel resolver view exposes ${name}`);
    }
  } finally {
    kernelBuilt.handle.dispose();
  }

  // Legacy mode keys (whatever their value) are ignored: the pure kernel path
  // still constructs the facade and resolves styles through the kernel.
  for (const [label, value] of [['js', 'js'], ['wasm', 'wasm'], ['empty string', ''], ['zero', 0]]) {
    const baked = bakeCssTextsToPrecompiledTable(['.a { color: #112233 }']);
    const handle = createAir1RuntimeAssembly({
      platform: createFakePlatform({ gl: createMockGL2({}), viewport: DEFAULT_VIEWPORT }),
      doc: buildDocumentFromHtml('<div class="a">x</div>'),
      precompiledRules: baked.bytes,
      viewport: DEFAULT_VIEWPORT,
      unifiedCore: makeCoreBinding(),
      fontAsset: TEST_FONT_ASSET,
      styleKernelMode: value,
    });
    try {
      assert.notEqual(handle.styleKernelFacade, null, `${label}: kernel facade constructed`);
      assert.equal(handle.styleResolver.name, 'style-kernel-resolver', `${label}: kernel resolver view active`);
      const resolved = handle.styleResolver.resolveTree(handle.root, { viewport: DEFAULT_VIEWPORT });
      assert.equal(resolved.nodeErrors.length, 0, `${label}: kernel resolveTree has no node errors`);
      assert.ok(resolved.stylesV2 instanceof Map, `${label}: kernel v2 rows produced`);
    } finally {
      handle.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Kernel row fixtures on ABI5 dist
// ---------------------------------------------------------------------------

test('M260 parity: plain styles + inherited layout rows (kernel rows on ABI5 dist)', () => {
  const queryViewport = { width: 800, height: 600 };
  const built = buildAssembly({
    html: '<div id="box" class="box"><span id="child" class="child">hi</span></div><p id="plain">p</p>',
    cssTexts: [
      '.box { display: flex; flex-direction: column; width: 120px; height: 40px; color: #112233; background-color: #ff0000; }',
      '.box .child { margin: 2px 3px; font-size: 14px; }',
      'p { opacity: 0.5; }',
    ],
    viewport: DEFAULT_VIEWPORT,
  });
  try {
    const resolver = built.handle.styleResolver;
    const result = resolver.resolveTree(built.handle.root, { viewport: queryViewport });
    assert.equal(result.styles, null, 'kernel mode emits no v1 80-word styles map');
    assert.equal(result.sideTables, null, 'kernel mode emits no v1 side tables');
    assert.equal(result.nodeErrors.length, 0, 'no kernel row errors');
    assert.ok(result.stylesV2 instanceof Map, 'kernel mode emits the v2 row map');
    assert.equal(resolver.getStyleRecordV2SideTables(), result.sideTablesV2, 'side tables accessor matches the resolve result');

    const elements = collectElements(built.handle.root);
    assert.equal(result.stylesV2.size, elements.length, 'stylesV2 covers every element');
    for (const node of elements) {
      const row = resolver.getStyleRecordV2(node);
      assert.ok(row instanceof Uint32Array, 'every element has a 128-word v2 row');
      assert.equal(row.length, 128);
      assert.deepEqual(Array.from(result.stylesV2.get(node)), Array.from(row), 'map row matches getStyleRecordV2');
    }

    const tables = result.sideTablesV2;
    const box = built.doc.getElementById('box');
    const boxRow = v2Row(resolver, box);
    assert.deepEqual(paintBackground(boxRow), [1, 0, 0, 1], 'background-color #ff0000');
    assertColorClose(paintColor(boxRow), [0x11 / 255, 0x22 / 255, 0x33 / 255, 1], 'box color #112233');
    assert.equal(boxRow[STYLE_V2_WORD.DISPLAY], 5, 'display: flex enum');
    assert.equal(boxRow[STYLE_V2_WORD.FLEX_DIRECTION], 3, 'flex-direction: column enum');
    assert.deepEqual(readLength(boxRow, 'WIDTH'), { unit: 1, value: 120 }, 'width 120px');
    assert.deepEqual(readLength(boxRow, 'HEIGHT'), { unit: 1, value: 40 }, 'height 40px');

    const childRow = v2Row(resolver, built.doc.getElementById('child'));
    assert.deepEqual(readLength(childRow, 'MARGIN_TOP'), { unit: 1, value: 2 });
    assert.deepEqual(readLength(childRow, 'MARGIN_LEFT'), { unit: 1, value: 3 });
    assert.deepEqual(readScalar(childRow, 'FONT_SIZE'), { kind: 1, value: 14 });

    const plainRow = v2Row(resolver, built.doc.getElementById('plain'));
    assert.deepEqual(readScalar(plainRow, 'OPACITY'), { kind: 1, value: 0.5 });

    assert.deepEqual(
      tables,
      expectedSideTables(createSideTables()),
      'kernel UST1 side tables match the canonical empty side-table container',
    );
    assert.deepEqual(resolver.pseudoElementNames, [], 'no pseudo rules captured');
    assert.deepEqual(resolver.getPseudoRules(), []);
  } finally {
    built.handle.dispose();
  }
});

test('M260 parity: gridTracks + env safe-area insets (kernel side tables on ABI5 dist)', () => {
  const cssTexts = [
    '.g-cols { display: grid; grid-template-columns: 1fr 1fr; }',
    '.g-rows { display: grid; grid-template-rows: 1fr 2fr; }',
    '.g-lines { display: grid; grid-template-columns: 1fr; grid-column-start: header; grid-column-end: span 2 header; grid-row-start: 2; grid-row-end: span 3; }',
    '.g-names { display: grid; grid-template-columns: [col-a] 1fr [col-b] 2fr [col-c]; grid-template-rows: [row-a] 10px [row-b]; grid-column-start: main; grid-row-end: span row-a; }',
    '.g-env { display: grid; grid-template-columns: calc(10px + env(safe-area-inset-left)) 1fr; }',
    '.env-pad { padding-left: calc(10px + env(safe-area-inset-left)); }',
    '.env-fallback { padding-left: env(unknown-var, 12px); }',
  ];
  const classes = cssTexts.map((text) => text.slice(1, text.indexOf(' ')));
  const html = classes.map((cls) => `<div class="${cls}"></div>`).join('');
  const built = buildAssembly({ html, cssTexts });
  try {
    const resolver = built.handle.styleResolver;
    const insets = { top: 47, right: 5, bottom: 34, left: 2 };
    const withInsets = resolver.resolveTree(built.handle.root, {
      viewport: { width: 1000, height: 800, safeAreaInsets: insets },
    });
    assert.equal(withInsets.nodeErrors.length, 0, 'no kernel row errors');
    const tables = withInsets.sideTablesV2;
    assert.ok(Array.isArray(tables.gridTracks) && tables.gridTracks.length > 0, 'kernel gridTracks rows emitted');
    assert.ok(Array.isArray(tables.gridLineNames) && tables.gridLineNames.length > 0, 'gridLineNames pool emitted');

    const envNode = built.doc.querySelector('.env-pad');
    const envRow = v2Row(resolver, envNode);
    assert.equal(readLength(envRow, 'PADDING_LEFT').value, 12, 'env(safe-area-inset-left)=2 + 10px');
    const envFallback = v2Row(resolver, built.doc.querySelector('.env-fallback'));
    assert.equal(readLength(envFallback, 'PADDING_LEFT').value, 12, 'env() fallback applies');

    // Live insets flow through the kernel resolver viewport.
    const noInsets = resolver.resolveTree(built.handle.root, { viewport: { width: 1000, height: 800 } });
    assert.notEqual(
      Array.from(noInsets.stylesV2.get(envNode)).join(','),
      Array.from(withInsets.stylesV2.get(envNode)).join(','),
      'dropping safe-area insets changes the resolved row',
    );
  } finally {
    built.handle.dispose();
  }
});

test('M260 parity: media + pseudo-state context across viewports (kernel rows on ABI5 dist)', () => {
  const cssTexts = [
    '@media (pointer: coarse) { .m-pointer { color: #ff0000; } }',
    '@media (hover: none) { .m-hover-none { color: #00ff00; } }',
    '@media (min-aspect-ratio: 16/9) { .m-aspect { color: #0000ff; } }',
    '@media (prefers-reduced-motion: reduce) { .m-reduce { display: none; } }',
    '@media (min-width: 800px) { .m-width { opacity: 0.5; } }',
    '.st:hover { color: #123456; }',
    '.st:focus { opacity: 0.25; }',
    '.st:checked { border-top-width: 3px; }',
    '.st:disabled { opacity: 0.4; }',
    '.st:enabled { border-left-width: 2px; }',
    'input:disabled { color: #111111; }',
  ];
  const html = [
    '<div class="m-pointer"></div>',
    '<div class="m-hover-none"></div>',
    '<div class="m-aspect"></div>',
    '<div class="m-reduce"></div>',
    '<div class="m-width"></div>',
    '<div id="st" class="st"></div>',
    '<input id="checked" class="st" checked>',
    '<button id="disabled" class="st" disabled></button>',
  ].join('');
  const built = buildAssembly({ html, cssTexts });
  try {
    built.doc.getElementById('st').setPseudoState('hover', true);
    built.doc.getElementById('st').setPseudoState('focus', true);
    const resolver = built.handle.styleResolver;

    // Desktop default context.
    const desktop = resolver.resolveTree(built.handle.root, { viewport: { width: 1000, height: 800 } });
    assert.equal(desktop.nodeErrors.length, 0, 'desktop: no kernel row errors');
    const desktopPointer = v2Row(resolver, built.doc.querySelector('.m-pointer'));
    assert.deepEqual(paintColor(desktopPointer), [0, 0, 0, 1], 'pointer:coarse inactive on desktop');
    const desktopHover = v2Row(resolver, built.doc.getElementById('st'));
    assertColorClose(paintColor(desktopHover), [0x12 / 255, 0x34 / 255, 0x56 / 255, 1], 'hover state color #123456 applied');
    assert.deepEqual(readScalar(desktopHover, 'OPACITY'), { kind: 1, value: 0.25 }, 'focus opacity 0.25 applied');
    const desktopWidth = v2Row(resolver, built.doc.querySelector('.m-width'));
    assert.deepEqual(readScalar(desktopWidth, 'OPACITY'), { kind: 1, value: 0.5 }, 'min-width: 800px matches desktop');
    const desktopChecked = v2Row(resolver, built.doc.getElementById('checked'));
    assert.deepEqual(readLength(desktopChecked, 'BORDER_TOP_WIDTH'), { unit: 1, value: 3 }, 'checked border-top-width 3px');

    // Mobile context through viewport fields.
    const mobile = resolver.resolveTree(built.handle.root, {
      viewport: {
        width: 390,
        height: 844,
        pointer: 'coarse',
        hover: 'none',
        prefersReducedMotion: 'reduce',
        aspectRatio: '9/19.5',
      },
    });
    assert.equal(mobile.nodeErrors.length, 0, 'mobile: no kernel row errors');
    const mobilePointer = v2Row(resolver, built.doc.querySelector('.m-pointer'));
    assert.deepEqual(paintColor(mobilePointer), [1, 0, 0, 1], 'pointer:coarse active on mobile');
    const mobileHoverNone = v2Row(resolver, built.doc.querySelector('.m-hover-none'));
    assert.deepEqual(paintColor(mobileHoverNone), [0, 1, 0, 1], 'hover: none active on mobile');
    const mobileReduce = v2Row(resolver, built.doc.querySelector('.m-reduce'));
    assert.equal(mobileReduce[STYLE_V2_WORD.DISPLAY], 1, 'prefers-reduced-motion: reduce hides .m-reduce');

    // Duck-typed env/media sources encode the same media block.
    const duck = resolver.resolveTree(built.handle.root, {
      viewport: {
        width: 390,
        height: 844,
        env: { pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce' },
        media: { aspectRatio: '9/19.5' },
      },
    });
    assert.deepEqual(
      Array.from(duck.stylesV2.get(built.doc.querySelector('.m-pointer'))),
      Array.from(mobile.stylesV2.get(built.doc.querySelector('.m-pointer'))),
      'duck-typed env/media match mobile viewport rows',
    );

    // Wide aspect ratio activates min-aspect-ratio: 16/9.
    const wide = resolver.resolveTree(built.handle.root, { viewport: { width: 1600, height: 800 } });
    const wideAspect = v2Row(resolver, built.doc.querySelector('.m-aspect'));
    assert.deepEqual(paintColor(wideAspect), [0, 0, 1, 1], 'min-aspect-ratio: 16/9 matches a 2:1 viewport');
  } finally {
    built.handle.dispose();
  }
});

test('M260 parity: pseudo-element rows + kernel SCT1 content on ABI5 dist', () => {
  const cssTexts = [
    'div::before { content: "x"; color: #ff0000; display: block; }',
    'div::after { content: none; color: #00ff00; }',
    '.card:hover::before { color: #0000ff; }',
    '.nomatch::before { color: #abcdef; }',
  ];
  const html = '<div id="card" class="card"></div><div id="plain" class="plain"></div><span id="span" class="nomatch"></span>';
  const built = buildAssembly({ html, cssTexts });
  try {
    built.doc.getElementById('card').setPseudoState('hover', true);
    const resolver = built.handle.styleResolver;
    const result = resolver.resolveTree(built.handle.root, { viewport: { width: 800, height: 600 } });
    assert.equal(result.nodeErrors.length, 0, 'no kernel row errors');

    assert.deepEqual(resolver.pseudoElementNames, ['::before', '::after']);
    assert.deepEqual(
      resolver.getPseudoRules().map((rule) => rule.pseudoElement),
      ['::before', '::after'],
    );
    assert.deepEqual(resolver.getPseudoRules(':before').map((rule) => rule.pseudoElement), ['::before']);
    assert.deepEqual(resolver.getPseudoRules('::bogus'), []);

    const card = built.doc.getElementById('card');
    const beforeRow = resolver.resolvePseudo(card, '::before', { viewport: { width: 800, height: 600 } });
    assert.ok(beforeRow instanceof Uint32Array, 'resolvePseudo returns the 128-word v2 row');
    assert.deepEqual(
      Array.from(resolver.getStyleRecordV2(card, '::before')),
      Array.from(beforeRow),
      'getStyleRecordV2(card, ::before) matches resolvePseudo',
    );
    const beforeFields = beforeRow;
    assertColorClose(paintColor(beforeFields), [0, 0, 1, 1], '.card:hover::before color #0000ff');
    assert.equal(beforeFields[STYLE_V2_WORD.DISPLAY], 2, '::before display: block (kernel row enum)');

    const noHover = resolver.resolvePseudo(card, '::before', {
      viewport: { width: 800, height: 600 },
      pseudoStates: () => [],
    });
    assert.notDeepEqual(Array.from(noHover), Array.from(beforeRow), 'hover state changes the pseudo row');
    assertColorClose(
      paintColor(noHover),
      [1, 0, 0, 1],
      'un-hovered ::before color #ff0000',
    );
    assert.equal(resolver.resolvePseudo(card, '::bogus', { viewport: { width: 800, height: 600 } }), null);
    assert.equal(resolver.resolvePseudo(card, 'not a pseudo', { viewport: { width: 800, height: 600 } }), null);

    // Kernel SCT1 content rows resolve without a JS content delegate.
    const contentWithOptions = resolver.getPseudoContent(card, '::before', { viewport: { width: 800, height: 600 } });
    assert.equal(contentWithOptions.kind, 'string');
    assert.equal(contentWithOptions.text, 'x');
    const contentDirect = resolver.getPseudoContent(card, '::before');
    assert.equal(contentDirect.text, 'x', 'direct content lookup resolves against the assembly viewport');
    assert.equal(
      resolver.getPseudoContent(built.doc.getElementById('span'), '::after', { viewport: { width: 800, height: 600 } }),
      null,
      'unmatched pseudo content is null',
    );
  } finally {
    built.handle.dispose();
  }
});

test('M260 parity: counters resolve through the kernel SCT1 content rows on ABI5 dist', () => {
  const cssTexts = [
    '.list { counter-reset: item; }',
    '.list > li::before { content: counter(item); counter-increment: item; display: inline; }',
  ];
  const html = '<ul class="list"><li id="a">a</li><li id="b">b</li></ul>';
  const built = buildAssembly({ html, cssTexts });
  try {
    const resolver = built.handle.styleResolver;
    const result = resolver.resolveTree(built.handle.root, { viewport: { width: 800, height: 600 } });
    assert.equal(result.nodeErrors.length, 0, 'no kernel row errors');
    const aInfo = resolver.getPseudoContent(built.doc.getElementById('a'), '::before', { viewport: { width: 800, height: 600 } });
    assert.equal(aInfo.kind, 'string');
    assert.equal(aInfo.raw, 'counter(item)');
    assert.equal(aInfo.text, '0', 'first counter value resolves from the kernel SCT1 row');
    const bInfo = resolver.getPseudoContent(built.doc.getElementById('b'), '::before', { viewport: { width: 800, height: 600 } });
    assert.equal(bInfo.kind, 'string');
    assert.equal(bInfo.text, '1', 'second counter value resolves from the kernel SCT1 row');
  } finally {
    built.handle.dispose();
  }
});

test('M260 parity: table styles, box extras side rows and computedBox-facing getters (ABI5 dist)', () => {
  const classRules = [
    '.table-a { display: table; table-layout: fixed; border-collapse: collapse; border-spacing: 2px 4px; caption-side: bottom; empty-cells: hide; }',
    '.table-b { display: table; table-layout: auto; border-collapse: separate; border-spacing: 3px; caption-side: top; empty-cells: show; }',
    '.flex-px { display: flex; flex-basis: 50px; }',
    '.flex-pct { display: flex; flex-basis: 25%; }',
    '.flex-auto { display: flex; flex-basis: auto; }',
    '.flex-content { display: flex; flex-basis: content; }',
    '.flex-ch { display: flex; flex-basis: 3ch; }',
    '.flex-calc { display: flex; flex-basis: calc(10% + 2px); }',
    '.flex-em { display: flex; flex-basis: 2em; }',
    '.overflow-ellipsis { text-overflow: ellipsis; }',
    '.overflow-clip { text-overflow: clip; }',
    '.valign-kw { vertical-align: middle; }',
    '.valign-px { vertical-align: 2px; }',
    '.valign-pct { vertical-align: -10%; }',
    '.root-font { font-size: 12px; }',
    '.rich { box-shadow: 1px 2px 3px #112233; text-shadow: 0 1px 2px #445566; background-image: linear-gradient(90deg, #ff0000, #00ff00), url(a.png); background-size: cover; background-position: left 10px top; background-repeat: no-repeat; transform: translate(10%, 20%) rotate(45deg); transform-origin: 10px 20px; animation: spin 1s linear infinite; clip-path: inset(1px 2px 3px 4px); filter: blur(2px); backdrop-filter: grayscale(0.5); object-fit: cover; object-position: 10% 20%; }',
  ];
  // Root font size lives on the document root element (`<html>`), so the rem
  // base comes from the html rule while `.root-font` exercises a per-node
  // font-size.
  const cssTexts = [...classRules, 'html { font-size: 20px; }'];
  const classes = classRules.map((text) => text.slice(1, text.indexOf(' ')));
  const html = classes.map((cls) => `<div id="${cls}" class="${cls}"></div>`).join('');
  const built = buildAssembly({ html, cssTexts });
  try {
    const resolver = built.handle.styleResolver;
    const result = resolver.resolveTree(built.handle.root, { viewport: { width: 800, height: 600 } });
    assert.equal(result.nodeErrors.length, 0, 'no kernel row errors');
    const tables = result.sideTablesV2;
    for (const kind of [
      'shadows', 'backgroundLayers', 'gradients', 'images', 'transforms', 'animations',
      'clipShapes', 'filters', 'backdropFilters', 'textExtras', 'tableStyles', 'gridTracks',
    ]) {
      assert.ok(Array.isArray(tables[kind]), `side table ${kind} present`);
    }
    for (const kind of [
      'shadows', 'backgroundLayers', 'gradients', 'images', 'transforms', 'animations',
      'clipShapes', 'filters', 'backdropFilters', 'textExtras', 'tableStyles',
    ]) {
      assert.ok(tables[kind].length > 0, `side table ${kind} exercised by the fixture`);
    }
    const byId = (id) => built.doc.getElementById(id);
    const tableA = resolver.getTableStyle(byId('table-a'));
    assert.equal(tableA.tableLayout, 'fixed');
    assert.equal(tableA.borderCollapse, 'collapse');
    assert.equal(tableA.borderSpacing, '2px 4px');
    assert.equal(tableA.captionSide, 'bottom');
    assert.equal(tableA.emptyCells, 'hide');
    const tableB = resolver.getTableStyle(byId('table-b'));
    assert.equal(tableB.tableLayout, 'auto');
    assert.equal(tableB.borderCollapse, 'separate');
    assert.equal(tableB.borderSpacing, '3px');
    assert.equal(tableB.captionSide, 'top');
    assert.equal(tableB.emptyCells, 'show');
    assert.equal(resolver.getTableStyle(byId('flex-px')), null);
    assert.deepEqual(resolver.getFlexBasis(byId('flex-px'), { viewport: { width: 800, height: 600 } }), { unit: 'px', value: 50 });
    assert.equal(resolver.getFlexBasis(byId('flex-content'), { viewport: { width: 800, height: 600 } }), 'content');
    assert.equal(resolver.getTextOverflow(byId('overflow-ellipsis')), 'ellipsis');
    assert.equal(resolver.getTextOverflow(byId('overflow-clip')), 'clip');
    assert.equal(resolver.getVerticalAlign(byId('valign-px')), '2px');
    assert.equal(resolver.getVerticalAlign(byId('valign-pct')), '-10%');
    assert.equal(resolver.getVerticalAlign(byId('valign-kw')), 'middle');
    assert.equal(resolver.getRootFontSize(byId('root-font'), { viewport: { width: 800, height: 600 } }), 20);
    const richRow = v2Row(resolver, byId('rich'));
    for (const kind of ['shadows', 'backgroundLayers', 'transforms', 'animations', 'clipShapes']) {
      const ref = richRow[SIDE_TABLE_REF_WORD[kind]] >>> 0;
      assert.ok(ref > 0, `.rich side row ref ${kind} resolves`);
      assert.ok(tables[kind][ref - 1], `.rich side row ${kind} row ${ref} present`);
    }
    // M309 getters are exposed on the view as functions; the remaining
    // unsupported members stay omitted so consumers gate on `typeof`.
    for (const name of [
      'getMarginAuto', 'getGridStyle', 'getBackgroundLayers', 'getStyleShadows',
      'getAnimationStyle', 'getFlexStyle', 'getAlignSelf', 'getAlignContent',
      'getFlexOrder', 'getAspectRatio', 'getTextStyle', 'getComputedBox',
    ]) {
      assert.equal(typeof resolver[name], 'function', `kernel resolver view exposes ${name}`);
    }
    for (const name of [
      'getBoxExtras', 'getTableSpan', 'getCalcLengths', 'getMathLengthDecomps',
      'getSideTables', 'setRules',
    ]) {
      assert.equal(name in resolver, false, `kernel resolver view omits ${name}`);
    }
  } finally {
    built.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. resolveDirty / resolveNode / expandDirty / invalidate semantics
// ---------------------------------------------------------------------------

test('M260 kernel mode: resolveDirty row-diff, resolveNode, expandDirty and invalidation', () => {
  const cssTexts = [
    '.a { color: #111111; }',
    '.b { color: #222222; }',
    '.a .child { letter-spacing: 3px; }',
  ];
  const html = '<div id="a" class="a"><span id="child" class="child"></span></div><div id="b" class="b"></div>';
  const built = buildAssembly({ html, cssTexts });
  try {
    const resolver = built.handle.styleResolver;
    const viewport = { width: 1000, height: 800 };
    const first = resolver.resolveTree(built.handle.root, { viewport });
    const elements = collectElements(built.handle.root);
    assert.equal(first.recomputedCount, elements.length, 'first resolve reports every element recomputed');
    assert.equal(first.cacheHitCount, 0);
    const again = resolver.resolveTree(built.handle.root, { viewport });
    assert.equal(again.recomputedCount, 0, 'unchanged re-resolve is a cache hit');
    assert.equal(again.cacheHitCount, elements.length);

    const rowsBefore = {};
    for (const id of ['a', 'child', 'b']) {
      rowsBefore[id] = Array.from(resolver.getStyleRecordV2(built.doc.getElementById(id))).join(',');
    }

    // Class mutation on `a`: only `a` and its descendant `child` change rows.
    built.doc.getElementById('a').className = 'b';
    const dirty = resolver.resolveDirty(
      [{ node: built.doc.getElementById('a'), mask: DIRTY.CLASS }],
      { viewport },
    );
    assert.equal(dirty.recomputedCount, dirty.recomputedNodes.length);
    assert.deepEqual(
      new Set(dirty.recomputedNodes),
      new Set([built.doc.getElementById('a'), built.doc.getElementById('child')]),
      'row diff reports only the mutated element and its dependent descendant',
    );
    assert.equal(dirty.cacheHitCount, elements.length - dirty.recomputedCount, 'unchanged siblings are cache hits');
    assertColorClose(
      paintColor(resolver.getStyleRecordV2(built.doc.getElementById('a'))),
      [0x22 / 255, 0x22 / 255, 0x22 / 255, 1],
      'mutated #a picks up .b color #222222',
    );
    for (const id of ['a', 'child']) {
      assert.notEqual(
        Array.from(resolver.getStyleRecordV2(built.doc.getElementById(id))).join(','),
        rowsBefore[id],
        `#${id} row changed after the class mutation`,
      );
    }
    assert.equal(
      Array.from(resolver.getStyleRecordV2(built.doc.getElementById('b'))).join(','),
      rowsBefore.b,
      'unchanged sibling row stays identical',
    );

    // Identical dirty batch with no mutation: zero recomputed nodes.
    const noop = resolver.resolveDirty(
      [{ node: built.doc.getElementById('a'), mask: DIRTY.CLASS }],
      { viewport },
    );
    assert.equal(noop.recomputedCount, 0);
    assert.equal(noop.cacheHitCount, elements.length);

    // expandDirty stage-1 normalization: dedup + mask merge, no JS fan-out.
    const nodeA = built.doc.getElementById('a');
    const nodeB = built.doc.getElementById('b');
    const expanded = resolver.expandDirty([
      { node: nodeA, mask: DIRTY.CLASS },
      { node: nodeA, mask: DIRTY.ATTR },
      { node: nodeB },
    ]);
    assert.equal(expanded.length, 2);
    assert.equal(expanded[0].node, nodeA);
    assert.equal(expanded[0].mask, DIRTY.CLASS | DIRTY.ATTR);
    assert.equal(expanded[1].node, nodeB);
    assert.deepEqual(resolver.expandDirty([]), []);

    // resolveNode returns the same row; non-elements return null.
    assert.deepEqual(
      Array.from(resolver.resolveNode(nodeA, { viewport })),
      Array.from(resolver.getStyleRecordV2(nodeA)),
    );
    assert.equal(resolver.resolveNode({ nodeType: 3, tagName: '#TEXT', childNodes: [] }, { viewport }), null);

    // invalidateAll makes the next resolve report every element recomputed.
    const generationBefore = resolver.generation;
    resolver.invalidateAll();
    assert.ok(resolver.generation > generationBefore, 'invalidateAll bumps generation');
    const afterInvalidate = resolver.resolveTree(built.handle.root, { viewport });
    assert.equal(afterInvalidate.recomputedCount, elements.length);
    assert.equal(typeof resolver._pseudoEpoch, 'number');
    assert.equal(resolver._pseudoEpoch, 0);
    assert.equal(resolver.invalidatePseudoState(), 0);
    assert.equal(resolver.invalidate(), 0);
  } finally {
    built.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Layout boxes from v2 rows + UST1 side tables; renderFrame renders
// ---------------------------------------------------------------------------

test('M260 kernel mode: layout boxes resolve from v2 rows + side tables; renderFrame renders', () => {
  const cssTexts = [
    '.box { width: 120px; height: 40px; background: #ff0000; }',
    '.row { display: flex; gap: 4px; }',
    '.item { width: 50px; height: 20px; background: #00ff00; }',
    '.g { display: grid; grid-template-columns: 1fr 2fr; width: 150px; background: #0000ff; }',
    '.gi { height: 20px; background: #abcdef; }',
  ];
  const html = [
    '<div id="box" class="box"></div>',
    '<div id="row" class="row"><div id="i1" class="item"></div><div id="i2" class="item"></div></div>',
    '<div id="g" class="g"><div id="g1" class="gi"></div><div id="g2" class="gi"></div></div>',
  ].join('');
  const built = buildAssembly({ html, cssTexts });
  try {
    built.handle.runtime.handleDirty([{ node: built.handle.root, mask: null }]);
    const sync = built.handle.runtime.ensureLayoutCurrent();
    assert.equal(sync.updated, true);
    assert.equal(sync.layoutRan, true, 'kernel mode lays out from v2 rows + side tables');

    const expectedBoxes = {
      box: { x: 0, y: 0, w: 120, h: 40 },
      row: { x: 0, y: 40, w: 800, h: 20 },
      i1: { x: 0, y: 40, w: 50, h: 20 },
      i2: { x: 54, y: 40, w: 50, h: 20 },
      g: { x: 0, y: 60, w: 150, h: 20 },
      g1: { x: 0, y: 60, w: 50, h: 20 },
      g2: { x: 50, y: 60, w: 100, h: 20 },
    };
    for (const [id, expected] of Object.entries(expectedBoxes)) {
      const box = built.handle.runtime.getLayoutBox(built.doc.getElementById(id));
      assert.ok(box, `layout box for #${id}`);
      assert.deepEqual(
        { x: box.x, y: box.y, w: box.w, h: box.h },
        expected,
        `kernel layout box for #${id}`,
      );
    }

    // M347 (W3.5 S3): kernel mode renders from the v2 rows + UST1 side tables.
    const frame = built.handle.renderFrame(16);
    assert.equal(frame.rendered, true, `kernel mode renders the fixture: ${frame.error && frame.error.message}`);
    assert.equal(frame.instanceCount, 6, 'six painted boxes drawn');
    assert.equal(frame.drawCalls, 1);
    assert.equal(frame.drawnBoxes, 6);
    assert.equal(frame.drawnTextRuns, 0);
    assert.equal(frame.drawnGlyphs, 0);

    // Direct `handle.runtime.renderFrame()` is no longer wrapped with a throwing
    // guard: the call returns a frame result object without an error field.
    const directKernelFrame = built.handle.runtime.renderFrame(16);
    assert.notEqual(directKernelFrame.rendered, undefined);
    assert.equal(directKernelFrame.error, undefined);
  } finally {
    built.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4b. M347 render-plan determinism + fixture geometry (ABI5 dist)
// ---------------------------------------------------------------------------

const M347_PARITY_CSS = [
  '.box { width: 120px; height: 40px; background: #ff0000; border: 2px solid #00ff00; border-radius: 6px; }',
  '.auto { width: 60px; height: 20px; margin: 0 auto; background: #010203; }',
  '.row { display: flex; gap: 4px; align-items: flex-start; }',
  '.item { width: 50px; height: 20px; background: #0000ff; }',
  '.item2 { width: 50px; height: 20px; align-self: flex-end; background: #00ffff; }',
  '.ar { width: 40px; height: 20px; aspect-ratio: 2 / 1; background: #ff00ff; }',
  '.badge::before { content: ""; display: inline-block; width: 12px; height: 12px; background: #123456; }',
  '.badge::after { content: ""; width: 8px; height: 8px; background: #654321; }',
  '.g { display: grid; grid-template-columns: 1fr 2fr; width: 150px; }',
  '.gi { height: 20px; background: #abcdef; }',
];
const M347_PARITY_HTML = [
  '<div id="box" class="box"></div>',
  '<div id="auto" class="auto"></div>',
  '<div id="row" class="row"><div id="i1" class="item"></div><div id="i2" class="item2"></div></div>',
  '<div id="ar" class="ar"></div>',
  '<div id="badge" class="badge"></div>',
  '<div id="g" class="g"><div id="g1" class="gi"></div><div id="g2" class="gi"></div></div>',
].join('');
const M347_PARITY_IDS = ['box', 'auto', 'row', 'i1', 'i2', 'ar', 'badge', 'g', 'g1', 'g2'];

test('M347 style kernel mode: render plan determinism and fixture geometry on ABI5 dist', () => {
  const first = buildAssembly({ html: M347_PARITY_HTML, cssTexts: M347_PARITY_CSS });
  const second = buildAssembly({ html: M347_PARITY_HTML, cssTexts: M347_PARITY_CSS });
  try {
    for (const built of [first, second]) {
      built.handle.runtime.handleDirty([{ node: built.handle.root, mask: null }]);
      assert.equal(built.handle.runtime.ensureLayoutCurrent().updated, true);
    }

    const boxesOf = (built) => {
      const out = {};
      for (const id of M347_PARITY_IDS) {
        const box = built.handle.runtime.getLayoutBox(built.doc.getElementById(id));
        assert.ok(box, `layout box for #${id}`);
        out[id] = { x: box.x, y: box.y, w: box.w, h: box.h };
      }
      return out;
    };
    const boxesFirst = boxesOf(first);
    const boxesSecond = boxesOf(second);
    assert.deepEqual(boxesSecond, boxesFirst, 'two independent kernel assemblies produce identical layout boxes');

    // Fixture geometry: border-box box, margin-auto centering, flex gap,
    // aspect-ratio box, pseudo-expanded badge and 1fr/2fr grid tracks.
    assert.deepEqual(boxesFirst.box, { x: 0, y: 0, w: 124, h: 44 });
    assert.deepEqual(boxesFirst.auto, { x: 370, y: 44, w: 60, h: 20 });
    assert.equal(boxesFirst.row.w, 800);
    assert.deepEqual(boxesFirst.i1, { x: 0, y: 64, w: 50, h: 20 });
    assert.deepEqual(boxesFirst.i2, { x: 54, y: 64, w: 50, h: 20 });
    assert.equal(boxesFirst.ar.w, 40);
    assert.equal(boxesFirst.ar.h, 20);
    assert.ok(boxesFirst.badge.h > 20, 'pseudo ::before/::after expand the badge box');
    assert.equal(boxesFirst.g.w, 150);
    assert.deepEqual({ x: boxesFirst.g1.x, w: boxesFirst.g1.w }, { x: 0, w: 50 });
    assert.deepEqual({ x: boxesFirst.g2.x, w: boxesFirst.g2.w }, { x: 50, w: 100 });

    const frameFirst = first.handle.renderFrame(16);
    const frameSecond = second.handle.renderFrame(16);
    assert.equal(frameFirst.rendered, true, `first kernel frame renders: ${frameFirst.error && frameFirst.error.message}`);
    assert.equal(frameSecond.rendered, true, `second kernel frame renders: ${frameSecond.error && frameSecond.error.message}`);
    for (const key of ['instanceCount', 'drawCalls', 'drawnBoxes', 'drawnTextRuns', 'drawnGlyphs']) {
      assert.equal(frameSecond[key], frameFirst[key], `M347 frame ${key} determinism`);
    }
    assert.equal(frameFirst.instanceCount, 9, 'fixture draws 8 elements + ::before');
    assert.equal(frameFirst.drawCalls, 1);
    assert.equal(frameFirst.drawnBoxes, 9);
    assert.equal(frameFirst.drawnTextRuns, 0);
    assert.equal(frameFirst.drawnGlyphs, 0);

    const instancesFirst = f32RoundDeep(decodeDrawInstances(first.gl));
    const instancesSecond = f32RoundDeep(decodeDrawInstances(second.gl));
    assert.equal(instancesFirst.length, 9, 'nine draw instances recorded');
    assert.deepEqual(instancesSecond, instancesFirst, 'draw instance attributes are deterministic');
    assert.deepEqual(instancesFirst[0].posSize, [0, 0, 124, 44], 'box border-box geometry');
    assert.deepEqual(instancesFirst[0].radius, [6, 6, 6, 6], 'border radius');
    assert.deepEqual(instancesFirst[0].color, [1, 0, 0, 1], 'background #ff0000');
    assert.deepEqual(instancesFirst[0].borderColor, [0, 1, 0, 1], 'border #00ff00');
  } finally {
    first.handle.dispose();
    second.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4c. M435 extras-only declaration on ABI5 dist (rev3 extras)
// ---------------------------------------------------------------------------

test('M435 style kernel mode: extras-only declaration resolves via rev3 extras on the ABI5 dist core', () => {
  // M369 rev2/rev3 words 126/127 carry extras-only paint state (mix-blend-mode,
  // isolation, text-decoration, outline*, percentage radii, text-gradient).
  // The ABI5 dist core's style kernel emits a rev3 row (word 0 = 3, word 126
  // mixBlendMode multiply code 1) and the M435 anim-kernel rev3 acceptance lets
  // the default-transition kernel path sample it: the declaration resolves and
  // renders instead of a fail-closed STYLE_KERNEL_RESOLVER_NODE_UNSUPPORTED error.
  const cssTexts = ['.bad { width: 10px; height: 10px; background: #ff0000; mix-blend-mode: multiply; }'];
  const built = buildAssembly({
    html: '<div class="bad"></div>',
    cssTexts,
    gl: createBackdropCapableGL2(createMockGL2({})),
  });
  try {
    const resolver = built.handle.styleResolver;
    const resolved = resolver.resolveTree(built.handle.root, { viewport: DEFAULT_VIEWPORT });
    assert.equal(resolved.nodeErrors.length, 0, 'no kernel row errors');
    assert.equal(resolver.report().schemaRev, 3, 'kernel emits schema rev 3 rows');
    const badRow = resolved.stylesV2.get(built.doc.querySelector('.bad'));
    assert.ok(badRow instanceof Uint32Array, 'rev3 style row resolved for .bad');
    assert.equal(badRow.length, 128);
    assert.equal(badRow[0], 3, 'schema rev 3');
    assert.equal(badRow[126], 1, 'extras word 126: mixBlendMode multiply code 1');
    assert.equal(badRow[127], 0, 'extras word 127: no text gradient');
    built.handle.runtime.handleDirty([{ node: built.handle.root, mask: null }]);
    const layout = built.handle.runtime.ensureLayoutCurrent();
    assert.equal(layout.updated, true);
    const frame = built.handle.renderFrame(16);
    assert.equal(frame.rendered, true, `extras-only fixture renders: ${frame.error && frame.error.message}`);
    assert.equal(frame.instanceCount, 1);
  } finally {
    built.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Explicit standalone styleKernel bindings + BASE_HIDE_RULES merge opt-out
// ---------------------------------------------------------------------------

test('M260 kernel mode: explicit styleKernel wasm/exports bindings and includeBaseHideRules opt-out', () => {
  const html = '<style>.x { color: red }</style><div id="x" class="x"></div>';
  const cssTexts = ['.x { color: #112233; width: 10px; }'];
  assert.equal(fs.existsSync(STYLE_WASM_PATH), true, 'unified core wasm exists on disk');

  // Explicit style-kernel wasm (bridge path) over the unified core layout
  // binding: the wasm bytes are the committed dist core, which links the
  // style namespace (SCT1 content rows and SCX1/SCR1 extras included).
  const styleWasmBytes = new Uint8Array(fs.readFileSync(STYLE_WASM_PATH));
  const viaBridge = buildAssembly({
    html,
    cssTexts,
    extra: { styleKernel: { wasmBytes: styleWasmBytes } },
  });
  try {
    const resolver = viaBridge.handle.styleResolver;
    const report = resolver.report();
    assert.equal(report.kernelKind, 'bridge');
    assert.equal(report.mode, 'standalone-kernel');
    assert.equal(report.hasKernelContent, true, 'the unified core links the SCT1 content rows');
    assert.equal(report.hasContentDelegate, false, 'M540 removed the JS content delegate');
    const result = resolver.resolveTree(viaBridge.handle.root, { viewport: { width: 800, height: 600 } });
    assert.equal(result.nodeErrors.length, 0, 'bridge resolve has no kernel row errors');
    const styleRow = result.stylesV2.get(viaBridge.doc.querySelector('style'));
    assert.equal(styleRow[STYLE_V2_WORD.DISPLAY], 1, 'BASE_HIDE_RULES merged on the bridge path: style element is display: none');
    // Kernel SCT1 content rows are the content source: an unmatched pseudo
    // resolves to null (CSS no-content) instead of the retired delegate error.
    assert.equal(
      resolver.getPseudoContent(viaBridge.doc.getElementById('x'), '::before', { viewport: { width: 800, height: 600 } }),
      null,
      'kernel content rows resolve an unmatched ::before to null',
    );
  } finally {
    viaBridge.handle.dispose();
  }

  // Explicit style-kernel exports (adapter path over the unified core).
  const styleInstance = new WebAssembly.Instance(styleModule(), {});
  const viaExports = buildAssembly({
    html,
    cssTexts,
    extra: {
      styleKernel: { exports: styleInstance.exports, memory: styleInstance.exports.memory },
    },
  });
  try {
    const resolver = viaExports.handle.styleResolver;
    const report = resolver.report();
    assert.equal(report.kernelKind, 'adapter');
    assert.equal(report.mode, 'unified-core');
    const result = resolver.resolveTree(viaExports.handle.root, { viewport: { width: 800, height: 600 } });
    assert.equal(result.nodeErrors.length, 0, 'adapter resolve has no kernel row errors');
    const styleRow = result.stylesV2.get(viaExports.doc.querySelector('style'));
    assert.equal(styleRow[STYLE_V2_WORD.DISPLAY], 1, 'BASE_HIDE_RULES merged on the adapter path');
  } finally {
    viaExports.handle.dispose();
  }

  // Default: BASE_HIDE_RULES merged into the kernel rule table (style -> display: none).
  const defaultKernel = buildAssembly({ html, cssTexts });
  try {
    const resolver = defaultKernel.handle.styleResolver;
    const result = resolver.resolveTree(defaultKernel.handle.root, { viewport: { width: 800, height: 600 } });
    const styleRow = result.stylesV2.get(defaultKernel.doc.querySelector('style'));
    assert.equal(styleRow[STYLE_V2_WORD.DISPLAY], 1, 'BASE_HIDE_RULES merged: style element is display: none');
    assert.equal(resolver.report().appendedRuleCount, 1);
  } finally {
    defaultKernel.handle.dispose();
  }

  // Opt-out through styleKernel options (no explicit binding -> unified core binding).
  const withoutBase = buildAssembly({
    html,
    cssTexts,
    extra: { styleKernel: { includeBaseHideRules: false } },
  });
  try {
    const resolver = withoutBase.handle.styleResolver;
    const result = resolver.resolveTree(withoutBase.handle.root, { viewport: { width: 800, height: 600 } });
    const styleRow = result.stylesV2.get(withoutBase.doc.querySelector('style'));
    assert.notEqual(styleRow[STYLE_V2_WORD.DISPLAY], 1, 'includeBaseHideRules: false keeps the style element rendered');
    assert.equal(resolver.report().appendedRuleCount, 0);
  } finally {
    withoutBase.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. Fail-closed negatives (no silent JS fallback in kernel mode)
// ---------------------------------------------------------------------------

test('M260 kernel mode negatives: missing binding / capability / ABI / rules fail closed', () => {
  const cssTexts = ['.a { color: #112233 }'];
  const html = '<div class="a"></div>';
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  const basePlatform = () => createFakePlatform({ gl: createMockGL2({}) });

  // No style kernel binding at all: kernel mode never falls back to the JS resolver.
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    (err) => {
      assert.match(err.message, /requires a style kernel binding/);
      assert.match(err.message, /no JS fallback is provided/);
    },
    'missing binding',
  );

  // Unified core without the STYLE capability bit (synthetic ABI5 probe values
  // layered over the standalone layout kernel exports).
  const layoutInstance = new WebAssembly.Instance(new WebAssembly.Module(readLayoutWasm()), {});
  const noStyleExports = {
    ...layoutInstance.exports,
    air_core_abi_version: () => CORE_ABI_VERSION,
    air_core_capabilities: () => 0x7ffffffa,
  };
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: {
        exports: noStyleExports,
        memory: layoutInstance.exports.memory,
        capabilities: 0x7ffffffa,
      },
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    (err) => assert.match(err.message, /STYLE capability bit/),
    'unified core without STYLE capability',
  );

  // Explicit styleKernel binding whose kernel core advertises a capability
  // mask without the STYLE bit (synthetic ABI5 probe over standalone exports).
  const styleInstance = new WebAssembly.Instance(styleModule(), {});
  const noStyleCoreExports = {
    ...styleInstance.exports,
    air_core_abi_version: () => CORE_ABI_VERSION,
    air_core_capabilities: () => 0x02,
  };
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      styleKernel: { core: { exports: noStyleCoreExports, memory: styleInstance.exports.memory } },
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    (err) => {
      assert.match(err.message, /kernel style mode failed to start the style kernel resolver/);
      assert.ok(err.cause instanceof StyleKernelResolverError);
      assert.equal(err.details.kernelCode, 'STYLE_KERNEL_RESOLVER_KERNEL_REQUIRED');
      assert.equal(err.cause.code, STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED);
      assert.equal(err.cause.details.underlyingCode, 'STYLE_CORE_ADAPTER_CAPABILITY_UNSUPPORTED');
    },
    'explicit kernel core without STYLE capability',
  );

  // Explicit kernel core missing the air_style_* exports entirely: the unified
  // core export table with every air_style_* key omitted.
  const layoutExportsOnly = {};
  for (const key of Reflect.ownKeys(layoutInstance.exports)) {
    if (typeof key === 'string' && key.startsWith('air_style_')) continue;
    layoutExportsOnly[key] = layoutInstance.exports[key];
  }
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      styleKernel: { core: { exports: { ...layoutExportsOnly }, memory: layoutExportsOnly.memory } },
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    (err) => {
      assert.match(err.message, /kernel style mode failed to start the style kernel resolver/);
      assert.ok(err.cause instanceof StyleKernelResolverError);
      assert.match(err.message, /air_style_/);
    },
    'explicit kernel core without air_style exports',
  );

  // Synthetic non-ABI5 core probe (ABI 4) is rejected fail-closed: the ABI5
  // dist export table with only the version probe overridden.
  const abi4CoreExports = {
    ...styleInstance.exports,
    air_core_abi_version: () => 4,
    air_core_capabilities: () => CORE_CAPS,
  };
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      styleKernel: { core: { exports: abi4CoreExports, memory: styleInstance.exports.memory } },
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    (err) => {
      assert.match(err.message, /unsupported air_core ABI version 4 \(expected 5\)/);
      assert.ok(err.cause instanceof StyleKernelResolverError);
      assert.equal(err.cause.code, STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED);
      assert.equal(err.cause.details.underlyingCode, 'STYLE_CORE_ADAPTER_CORE_ABI_VERSION_MISMATCH');
      const adapterDetails = err.cause.details.cause && err.cause.details.cause.details;
      assert.ok(adapterDetails, 'underlying style core adapter details present');
      assert.equal(adapterDetails.abiVersion, 4);
      assert.equal(adapterDetails.expected, CORE_ABI_VERSION);
      assert.deepEqual(adapterDetails.supported, [CORE_ABI_VERSION]);
    },
    'synthetic non-ABI5 core probe',
  );

  // ABI5 dist exports with one required air_style_* export stripped fail closed.
  const strippedStyleExports = { ...makeCoreBinding().exports };
  delete strippedStyleExports.air_style_resolve;
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: { exports: strippedStyleExports, memory: strippedStyleExports.memory },
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    (err) => {
      assert.match(err.message, /air_style_resolve/);
      assert.ok(err.cause instanceof StyleKernelResolverError);
      assert.equal(err.cause.code, STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED);
      assert.equal(err.cause.details.underlyingCode, 'STYLE_CORE_ADAPTER_MISSING_EXPORTS');
    },
    'stripped air_style_resolve export',
  );

  // Decoded rule tables have no runtime encoder: kernel mode requires APR1 bytes.
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.table,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
    (err) => assert.match(err.message, /requires options\.precompiledRules as APR1 v1 bytes/),
    'decoded table',
  );

  // Malformed APR1 bytes fail closed before any kernel session exists.
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: new Uint8Array([0x41, 0x50, 0x52, 0x31, 0, 0]),
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
    (err) => assert.match(err.message, /invalid precompiled rules/),
    'malformed APR1 bytes',
  );

  // Legacy mode keys are ignored (the kernel path still runs); a non-object
  // styleKernel binding still fails closed with INVALID_OPTIONS.
  {
    const handle = createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'wasm',
      unifiedCore: makeCoreBinding(),
      viewport: DEFAULT_VIEWPORT,
    });
    try {
      assert.notEqual(handle.styleKernelFacade, null, 'legacy mode key ignored: kernel facade constructed');
      assert.equal(handle.styleResolver.name, 'style-kernel-resolver', 'kernel resolver view active');
      assert.equal(handle.renderFrame(10).rendered, true, 'kernel frame renders with the legacy mode key ignored');
    } finally {
      handle.dispose();
    }
  }
  assertAirAssemblyError(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      styleKernel: 'kernel',
      viewport: DEFAULT_VIEWPORT,
    }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    (err) => assert.match(err.message, /options\.styleKernel must be a plain object/),
    'non-object styleKernel',
  );
});

test('M260 kernel mode negatives: typed kernel row errors fail closed (allowNodeErrors opt-in)', () => {
  const badCss = ['.bad { padding-left: env(no-such-var) }'];
  const html = '<div class="bad"></div>';
  const viewport = { width: 800, height: 600 };

  const strict = buildAssembly({ html, cssTexts: badCss });
  try {
    assert.throws(
      () => strict.handle.styleResolver.resolveTree(strict.handle.root, { viewport }),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED
        && Array.isArray(err.details.nodeErrors)
        && err.details.nodeErrors.length === 1,
      'kernel row errors throw by default (no silent zero row)',
    );
  } finally {
    strict.handle.dispose();
  }

  // allowNodeErrors opt-in surfaces the typed error and a null row.
  const soft = buildAssembly({
    html,
    cssTexts: badCss,
    extra: { styleKernel: { allowNodeErrors: true } },
  });
  try {
    const resolver = soft.handle.styleResolver;
    const result = resolver.resolveTree(soft.handle.root, { viewport });
    const bad = soft.doc.querySelector('.bad');
    assert.equal(result.nodeErrors.length, 1);
    assert.equal(result.stylesV2.get(bad), null, 'errored node maps to null');
    assert.equal(resolver.getStyleRecordV2(bad), null);
    const recordError = resolver.getStyleRecordV2Error(bad);
    assert.ok(recordError);
    assert.equal(recordError.errorCode, STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED);
    assert.equal(recordError.kind, 'element');
    assert.equal(resolver.resolveNode(bad, { viewport }), null);
  } finally {
    soft.handle.dispose();
  }
});

test('M260 kernel mode: dispose tears down the kernel session', () => {
  const built = buildAssembly({
    html: '<div class="a"></div>',
    cssTexts: ['.a { color: #112233 }'],
  });
  const facade = built.handle.styleKernelFacade;
  assert.ok(facade);
  assert.equal(facade.disposed, false);
  built.handle.dispose();
  assert.equal(facade.disposed, true, 'kernel facade session disposed with the assembly');
  assert.equal(built.handle.styleResolver.disposed, true);
});
