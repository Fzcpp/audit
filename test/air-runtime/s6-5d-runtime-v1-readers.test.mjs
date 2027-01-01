// M498 (S6-5d): the runtime no longer reads v1 80-word StyleRecord slots.
//
// Pins:
//   - src/air-runtime/runtime.mjs source carries zero readStyleF32 / readStyleU32 /
//     STYLE_U32 / STYLE_STRIDE_U32 / isV1Record references, still imports no
//     style-contract slot reader, keeps zero node: imports and scans clean under
//     the wx no-es2019-builtins rule;
//   - every named export of runtime.mjs is intact (same set as the pre-change
//     module, including readStyleRecordV2Metrics) and every named import of
//     runtime.mjs across src/ still resolves;
//   - readStyleRecordV2Metrics returns the expected v2 word metrics (fontSize 75/76,
//     overflow 5/6, padding 27-34, border 35-42, display 1, flex-direction 57) and
//     returns null for v1-shaped 80-word inputs, which are never read via v1 slots;
//   - kernel-only frames with a real dist core read style metrics from the v2
//     rows only: sticky scroller overflow/border insets, text container padding +
//     border insets and flex-parent display/flex-direction all come from v2 words,
//     and a v1-only style record where style is required fails soft without
//     consulting v1 slots;
//   - the kernel-only render-plan path is preserved.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as runtimeModule from '../../src/air-runtime/runtime.mjs';
import {
  RUNTIME_EXPORTS,
  createAirRuntime,
  readStyleRecordV2Metrics,
} from '../../src/air-runtime/runtime.mjs';
import { STYLE_V2_ENUM, STYLE_V2_WORD, encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { OVERFLOW } from '../../src/air-contracts/style-contract.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { scanCodeMask, scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '../../src');
const RUNTIME_PATH = path.join(SRC_DIR, 'air-runtime', 'runtime.mjs');
const RUNTIME_SOURCE = readFileSync(RUNTIME_PATH, 'utf8');
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);

const EXPECTED_RUNTIME_EXPORTS = Object.freeze([
  'RUNTIME_EXPORTS',
  'RUNTIME_KERNEL_ERROR_CODES',
  'RuntimeRenderPlanKernelError',
  'computeStickyDisplacement',
  'createAirRuntime',
  'createSegmentDrawPlan',
  'normalizeStickyMeta',
  'planBackdropDrawSegments',
  'readStyleRecordV2Metrics',
]);

const EXPECTED_RUNTIME_EXPORTS_BARREL = Object.freeze([
  'computeStickyDisplacement',
  'createAirRuntime',
  'createSegmentDrawPlan',
  'normalizeStickyMeta',
  'planBackdropDrawSegments',
  'readStyleRecordV2Metrics',
]);

let nextNodeId = 1;
function resetIds() {
  nextNodeId = 1;
}
function el(tagName, className, children = []) {
  const node = {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: className || '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}
function textNode(content) {
  return {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: content,
    data: content,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

// Minimal v2-only resolver: resolveTree/resolveDirty return styles: null plus
// stylesV2/sideTablesV2; getStyleRecordV2/getStyleRecordV2SideTables serve the
// latest rows. `styleOf` mirrors a resolver that hands back the same rows.
function makeV2Resolver(rows, styleOfFn = null) {
  const tables = createSideTables();
  const recomputedNodes = Array.from(rows.keys());
  return {
    resolveTree() {
      return {
        styles: null,
        stylesV2: rows,
        sideTables: null,
        sideTablesV2: tables,
        recomputedNodes,
        recomputedCount: recomputedNodes.length,
        cacheHitCount: 0,
        nodeErrors: [],
        nodeCount: recomputedNodes.length,
      };
    },
    resolveDirty() {
      return {
        styles: null,
        stylesV2: rows,
        sideTables: null,
        sideTablesV2: tables,
        recomputedNodes,
        recomputedCount: recomputedNodes.length,
        cacheHitCount: 0,
        nodeErrors: [],
        nodeCount: recomputedNodes.length,
      };
    },
    getStyleRecordV2(node, pseudo) {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || null;
    },
    getStyleRecordV2SideTables() {
      return tables;
    },
    styleOf(node) {
      if (typeof styleOfFn === 'function') return styleOfFn(node);
      return rows.get(node) || null;
    },
  };
}

function walkMjs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMjs(full, out);
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

test('S6-5d: runtime.mjs source has zero v1 StyleRecord slot-reader references and imports none', () => {
  for (const token of ['readStyleF32', 'readStyleU32', 'STYLE_U32', 'STYLE_STRIDE_U32', 'isV1Record', 'PAINT_ONLY_STYLE_WORDS']) {
    assert.equal(
      RUNTIME_SOURCE.includes(token),
      false,
      `runtime.mjs source must not reference ${token}`,
    );
  }
  const styleContractImport = RUNTIME_SOURCE.match(/import\s*\{([^}]*)\}\s*from\s*'\.\.\/air-contracts\/style-contract\.mjs'/);
  assert.ok(styleContractImport, 'runtime.mjs still imports the enum constants from style-contract.mjs');
  for (const name of ['readStyleF32', 'readStyleU32', 'STYLE_U32', 'STYLE_STRIDE_U32']) {
    assert.equal(
      styleContractImport[1].includes(name),
      false,
      `style-contract.mjs import must not pull in ${name}`,
    );
  }
  // Enum constants still imported are only compared against values produced by
  // readStyleRecordV2Metrics (overflow / display / flex-direction mapping).
  assert.match(styleContractImport[1], /\bOVERFLOW\b/);
  assert.match(styleContractImport[1], /\bDISPLAY\b/);
  assert.match(styleContractImport[1], /\bFLEX_DIRECTION\b/);
  // 0 node: imports and ES2018-clean code (no no-es2019-builtins violations).
  assert.equal(/from\s*'node:/.test(RUNTIME_SOURCE), false, 'runtime.mjs must keep zero node: imports');
  assert.deepEqual(scanSourceText(RUNTIME_SOURCE, 'src/air-runtime/runtime.mjs'), []);
  const mask = scanCodeMask(RUNTIME_SOURCE);
  for (const banned of ['globalThis', 'trimEnd', 'flatMap', 'Object.fromEntries', 'matchAll', 'Promise.allSettled']) {
    assert.equal(mask.includes(banned), false, `runtime.mjs code must not reference ${banned}`);
  }
  assert.equal(RUNTIME_SOURCE.includes('\r'), false, 'runtime.mjs must use LF line endings');
});

test('S6-5d: every named export of runtime.mjs is intact and every src importer resolves', () => {
  assert.deepEqual(Object.keys(runtimeModule).sort(), EXPECTED_RUNTIME_EXPORTS.slice().sort());
  assert.deepEqual(Object.keys(RUNTIME_EXPORTS).sort(), EXPECTED_RUNTIME_EXPORTS_BARREL.slice().sort());
  for (const name of EXPECTED_RUNTIME_EXPORTS_BARREL) {
    assert.equal(runtimeModule[name], RUNTIME_EXPORTS[name], `RUNTIME_EXPORTS.${name} mirrors the named export`);
  }
  assert.equal(typeof readStyleRecordV2Metrics, 'function');
  assert.equal(RUNTIME_EXPORTS.readStyleRecordV2Metrics, readStyleRecordV2Metrics);

  // Every named import of runtime.mjs across src/ must exist on the module.
  const importPattern = /import\s*\{([^}]*)\}\s*from\s*['"]([^'"]*runtime\.mjs)['"]/g;
  let importers = 0;
  let namesChecked = 0;
  for (const file of walkMjs(SRC_DIR)) {
    const raw = readFileSync(file, 'utf8');
    let match;
    while ((match = importPattern.exec(raw)) !== null) {
      importers += 1;
      for (const part of match[1].split(',')) {
        const spec = part.trim();
        if (spec === '') continue;
        const local = spec.split(/\s+as\s+/)[0].trim();
        namesChecked += 1;
        assert.ok(
          Object.prototype.hasOwnProperty.call(runtimeModule, local),
          `${path.relative(SRC_DIR, file)} imports missing runtime.mjs export ${local}`,
        );
      }
    }
  }
  assert.ok(importers >= 1, 'at least one src module imports runtime.mjs (assembly.mjs)');
  assert.ok(namesChecked >= 1, 'named runtime.mjs imports were checked');
});

test('S6-5d: v2 style metrics come from the 128-word v2 row and v1-shaped buffers are never read', () => {
  const row = encodeStyleRecordV2({
    display: 'inline-flex',
    flexDirection: 'row-reverse',
    overflowX: 'scroll',
    overflowY: 'hidden',
    paddingTop: 1,
    paddingRight: 2,
    paddingBottom: 3,
    paddingLeft: 4,
    borderTopWidth: 5,
    borderRightWidth: 6,
    borderBottomWidth: 7,
    borderLeftWidth: 8,
    fontSize: 22,
  });
  assert.equal(row.length, 128);
  assert.deepEqual(readStyleRecordV2Metrics(row), {
    fontSize: 22,
    overflowX: OVERFLOW.SCROLL,
    overflowY: OVERFLOW.HIDDEN,
    paddingWidths: [1, 2, 3, 4],
    borderWidths: [5, 6, 7, 8],
    display: STYLE_V2_ENUM.display['inline-flex'],
    flexDirection: STYLE_V2_ENUM.flexDirection['row-reverse'],
  });

  // The v2 words themselves carry the values (word indices 1, 5, 6, 27-42, 57, 75/76).
  assert.equal(row[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display['inline-flex']);
  assert.equal(row[STYLE_V2_WORD.FLEX_DIRECTION], STYLE_V2_ENUM.flexDirection['row-reverse']);
  assert.equal(row[STYLE_V2_WORD.OVERFLOW_X], STYLE_V2_ENUM.overflow.scroll);
  assert.equal(row[STYLE_V2_WORD.OVERFLOW_Y], STYLE_V2_ENUM.overflow.hidden);
  assert.equal(row[STYLE_V2_WORD.FONT_SIZE_VALUE], f32Word(22));

  // Mutation teeth: each metric follows its own v2 word.
  const mutated = new Uint32Array(row);
  mutated[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Word(30);
  mutated[STYLE_V2_WORD.OVERFLOW_Y] = STYLE_V2_ENUM.overflow.auto;
  mutated[STYLE_V2_WORD.FLEX_DIRECTION] = STYLE_V2_ENUM.flexDirection.column;
  mutated[STYLE_V2_WORD.PADDING_LEFT_VALUE] = f32Word(23);
  mutated[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE] = f32Word(19);
  const changed = readStyleRecordV2Metrics(mutated);
  assert.equal(changed.fontSize, 30);
  assert.equal(changed.overflowY, OVERFLOW.AUTO);
  assert.equal(changed.flexDirection, STYLE_V2_ENUM.flexDirection.column);
  assert.equal(changed.paddingWidths[3], 23);
  assert.equal(changed.borderWidths[0], 19);
  assert.equal(changed.borderWidths[3], 8, 'untouched v2 border word stays put');

  // v1-shaped 80-word buffers / records are not v2 rows: null, never v1 slots.
  assert.equal(readStyleRecordV2Metrics(new Uint32Array(80)), null);
  assert.equal(readStyleRecordV2Metrics(new Uint8Array(320)), null);
  assert.equal(readStyleRecordV2Metrics({ f32: new Float32Array(80), u32: new Uint32Array(80) }), null);
  assert.equal(readStyleRecordV2Metrics(null), null);
  assert.equal(readStyleRecordV2Metrics({ fontSize: 20 }), null);

  // A v1-shaped buffer with every slot filled still yields no v2 metrics.
  const filledV1 = new Uint32Array(80).fill(0x3f800000);
  assert.equal(readStyleRecordV2Metrics(filledV1), null);
});

function makeStickyFixture(scrollerFields) {
  resetIds();
  const lead = el('div', 'lead');
  const sticky = el('div', 'sticky');
  const scroller = el('div', 'scroller', [lead, sticky]);
  const root = el('div', 'root', [scroller]);
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 300, height: 200 })],
    [scroller, encodeStyleRecordV2({ display: 'block', width: 300, height: 200, ...scrollerFields })],
    [lead, encodeStyleRecordV2({ display: 'block', height: 970 })],
    [sticky, encodeStyleRecordV2({ display: 'block', position: 'sticky', bottom: 10, width: 300, height: 30 })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200 }],
    [lead, { x: 0, y: 0, w: 300, h: 970 }],
    [sticky, { x: 0, y: 970, w: 300, h: 30 }],
  ]);
  const stickyMap = new Map([[sticky, {
    node: sticky,
    parentNode: scroller,
    box: { x: 0, y: 970, w: 300, h: 30 },
    marginBox: { x: 0, y: 970, w: 300, h: 30 },
    margins: { top: 0, right: 0, bottom: 0, left: 0 },
    insets: { top: null, right: null, bottom: 10, left: null },
    cbContentBox: { x: 0, y: 0, w: 300, h: 1000 },
    insetCbBox: { x: 0, y: 0, w: 300, h: 1000 },
    recordRange: [0, 0],
  }]]);
  const runtime = createAirRuntime({
    styleResolver: makeV2Resolver(rows),
    renderPlanCore: { exports: V5_CORE.exports, memory: V5_CORE.memory },
    layoutEngine: { layoutTree: () => ({ nodes: boxes, sticky: stickyMap, source: 'mock' }) },
    renderer: { drawPlan: (_input, packed) => ({ drawCalls: 1, instanceCount: packed.instanceCount, textureUploads: 0 }) },
    viewport: { width: 300, height: 200, dpr: 1 },
    now: () => 1000,
  });
  runtime.init({ root });
  const frame = runtime.renderFrame(16);
  const displacements = runtime.getStickyDisplacements();
  runtime.stop();
  return { frame, displacements, sticky };
}

test('S6-5d: kernel-only sticky readers take overflow (words 5/6) and border widths (words 35-42) from v2 rows only', () => {
  const withBorders = makeStickyFixture({
    overflowX: 'auto',
    overflowY: 'auto',
    borderTopWidth: 4,
    borderRightWidth: 6,
    borderBottomWidth: 8,
    borderLeftWidth: 10,
  });
  assert.equal(withBorders.frame.rendered, true, withBorders.frame.error && withBorders.frame.error.message);
  // Scroller padding box h = 200 - 4 - 8 = 188; bottom:10 for a 30px box -> 148 - 970 = -822.
  assert.equal(withBorders.displacements.get(withBorders.sticky).dy, -822);

  const visible = makeStickyFixture({
    overflowX: 'visible',
    overflowY: 'visible',
    borderTopWidth: 4,
    borderRightWidth: 6,
    borderBottomWidth: 8,
    borderLeftWidth: 10,
  });
  assert.equal(visible.frame.rendered, true, visible.frame.error && visible.frame.error.message);
  // Visible v2 overflow words 5/6 leave no scroller ancestor -> parent 200px box: 200 - 10 - 30 = 160 -> -810.
  assert.equal(visible.displacements.get(visible.sticky).dy, -810);
});

function runTextLayoutCapture(parentFields) {
  resetIds();
  const text = textNode('Hi');
  const box = el('div', 'box', [text]);
  const root = el('div', 'root', [box]);
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 400, height: 300 })],
    [box, encodeStyleRecordV2({ display: 'block', width: 200, height: 100, ...parentFields })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 400, h: 300 }],
    [box, { x: 0, y: 0, w: 200, h: 100 }],
    [text, { x: 0, y: 0, w: 80, h: 20 }],
  ]);
  const textCalls = [];
  const runtime = createAirRuntime({
    styleResolver: makeV2Resolver(rows),
    renderPlanCore: { exports: V5_CORE.exports, memory: V5_CORE.memory },
    layoutEngine: { layoutTree: () => ({ nodes: boxes, source: 'mock' }) },
    fontEngine: {
      layoutText(options) {
        textCalls.push(options);
        return { runs: [] };
      },
    },
    renderer: { drawPlan: () => ({ drawCalls: 0, instanceCount: 0, textureUploads: 0 }) },
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root });
  const frame = runtime.renderFrame(16);
  const call = textCalls.find((options) => options && options.text === 'Hi');
  runtime.stop();
  return { frame, call };
}

test('S6-5d: kernel-only text readers take padding/border insets (words 27-42) and flex parent (display 1 + flex-direction 57) from v2 rows only', () => {
  const insetRun = runTextLayoutCapture({
    display: 'block',
    paddingTop: 1,
    paddingRight: 8,
    paddingBottom: 3,
    paddingLeft: 12,
    borderTopWidth: 2,
    borderRightWidth: 3,
    borderBottomWidth: 4,
    borderLeftWidth: 5,
  });
  assert.equal(insetRun.frame.rendered, true, insetRun.frame.error && insetRun.frame.error.message);
  assert.ok(insetRun.call, 'fontEngine.layoutText received the text node options');
  // 200 - (12 + 5) - (8 + 3) = 172.
  assert.equal(insetRun.call.maxWidth, 172);
  assert.equal(insetRun.call.width, 172);

  const flexRow = runTextLayoutCapture({ display: 'flex', flexDirection: 'row' });
  assert.equal(flexRow.frame.rendered, true, flexRow.frame.error && flexRow.frame.error.message);
  assert.equal(flexRow.call.width, 80, 'flex row parent keeps the text node own width');

  const inlineFlexRowReverse = runTextLayoutCapture({ display: 'inline-flex', flexDirection: 'row-reverse' });
  assert.equal(inlineFlexRowReverse.frame.rendered, true, inlineFlexRowReverse.frame.error && inlineFlexRowReverse.frame.error.message);
  assert.equal(inlineFlexRowReverse.call.width, 80);

  const flexColumn = runTextLayoutCapture({ display: 'flex', flexDirection: 'column' });
  assert.equal(flexColumn.frame.rendered, true, flexColumn.frame.error && flexColumn.frame.error.message);
  assert.equal(flexColumn.call.width, 200, 'column flex is not a row flex parent -> container width');

  const block = runTextLayoutCapture({ display: 'block' });
  assert.equal(block.frame.rendered, true, block.frame.error && block.frame.error.message);
  assert.equal(block.call.width, 200);
});

test('S6-5d: a v1-only style record fails closed where style is required and its v1 slots are never read', () => {
  resetIds();
  const text = textNode('Hi');
  const box = el('div', 'box', [text]);
  const root = el('div', 'root', [box]);
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 400, height: 300 })],
    // v2 row for the box: block, width 200, no padding/border.
    [box, encodeStyleRecordV2({ display: 'block', width: 200, height: 100 })],
  ]);
  // `styleOf` hands back a v1-shaped 80-word carrier for the box (every slot
  // filled with float 1.0 bits) instead of the v2 row. Any v1 slot index read
  // (0..79) is trapped; a v2 row read (128 words) is allowed.
  let v1SlotReads = 0;
  const v1F32 = new Float32Array(80).fill(1);
  const v1U32 = new Uint32Array(80).fill(0x3f800000);
  const trapArray = (backing) => new Proxy(backing, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop) && Number(prop) < 80) v1SlotReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  const v1Carrier = { f32: trapArray(v1F32), u32: trapArray(v1U32) };
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 400, h: 300 }],
    [box, { x: 0, y: 0, w: 200, h: 100 }],
    [text, { x: 0, y: 0, w: 80, h: 20 }],
  ]);
  const runtime = createAirRuntime({
    styleResolver: makeV2Resolver(rows, (node) => (node === box ? v1Carrier : rows.get(node) || null)),
    renderPlanCore: { exports: V5_CORE.exports, memory: V5_CORE.memory },
    layoutEngine: { layoutTree: () => ({ nodes: boxes, source: 'mock' }) },
    fontEngine: { layoutText() { return { runs: [] }; } },
    renderer: { drawPlan: () => ({ drawCalls: 0, instanceCount: 0, textureUploads: 0 }) },
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root });
  const frame = runtime.renderFrame(16);
  const stats = runtime.getStats();
  runtime.stop();
  // The v1 carrier reaches kernel staging, which rejects it typed instead of
  // falling back to 80-word v1 slots.
  assert.equal(frame.rendered, false, 'v1-only style record fails closed on the kernel path');
  assert.equal(frame.code, 'STAGING_UNSUPPORTED_STYLE');
  assert.equal(stats.renderPlan.kernelFailClosed, 1);
  assert.equal(stats.kernelFallbacks, 0, 'no v1 fallback path exists');
  assert.equal(v1SlotReads, 0, 'runtime must never read v1 slot indices 0..79');
  // Positive control: the trap does fire on a direct slot read.
  const probe = trapArray(new Uint32Array(80));
  void probe[3];
  assert.equal(v1SlotReads, 1, 'slot-read trap is live');
});

test('S6-5d: kernel-only render-plan path is preserved (legacy render-plan mode keys are ignored)', () => {
  // Terminal contract: runtime.mjs carries zero legacy render-plan mode
  // option-name references and no JS engine fallback path.
  assert.equal(RUNTIME_SOURCE.includes('renderPlanMode'), false, 'runtime.mjs has zero renderPlanMode references');
  assert.equal(RUNTIME_SOURCE.includes('renderPlanFallback'), false, 'runtime.mjs has zero renderPlanFallback references');

  resetIds();
  const root = el('div', 'root');
  const baseDeps = () => ({
    styleResolver: makeV2Resolver(new Map([[root, encodeStyleRecordV2({ display: 'block', width: 100, height: 100 })]])),
    layoutEngine: { layoutTree: () => ({ nodes: new Map([[root, { x: 0, y: 0, w: 100, h: 100 }]]), source: 'mock' }) },
    renderer: { drawPlan: () => ({ drawCalls: 0, instanceCount: 0, textureUploads: 0 }) },
    viewport: VP,
    now: () => 1000,
  });
  // Extra legacy render-plan mode option keys are ignored: construction
  // succeeds, no mode getter exists, and the kernel-only path runs (a wired
  // core builds a kernel plan; no JS planner path exists).
  for (const value of ['js', 'wasm', '', 1, false]) {
    const ignored = createAirRuntime({
      ...baseDeps(),
      renderPlanMode: value,
      renderPlanCore: { exports: V5_CORE.exports, memory: V5_CORE.memory },
    });
    assert.equal('renderPlanMode' in ignored, false, `runtime ignores renderPlanMode=${String(value)}`);
    assert.equal(ignored.getStats().renderPlan.mode, 'kernel');
    ignored.init({ root });
    const ignoredFrame = ignored.renderFrame(1000);
    assert.equal(ignoredFrame.rendered, true, `kernel plan built despite renderPlanMode=${String(value)}`);
    assert.equal(ignored.getStats().kernelPlanBuilds, 1);
    assert.equal(ignored.getStats().kernelFallbacks, 0);
    ignored.stop();
  }
  const runtime = createAirRuntime(baseDeps());
  assert.equal('renderPlanMode' in runtime, false);
  assert.equal(runtime.getStats().renderPlan.mode, 'kernel');
  runtime.init({ root });
  const frame = runtime.renderFrame(1000);
  assert.equal(frame.rendered, false, 'kernel default without a core fails closed');
  assert.equal(frame.code, 'KERNEL_UNAVAILABLE');
  runtime.stop();

  const kernelRuntime = createAirRuntime({
    ...baseDeps(),
    renderPlanCore: { exports: V5_CORE.exports, memory: V5_CORE.memory },
  });
  assert.equal(kernelRuntime.getStats().renderPlan.mode, 'kernel');
  kernelRuntime.init({ root });
  const kernelFrame = kernelRuntime.renderFrame(1000);
  assert.equal(kernelFrame.rendered, true, kernelFrame.error && kernelFrame.error.message);
  assert.equal(kernelRuntime.getStats().kernelPlanBuilds, 1);
  assert.equal(kernelRuntime.getStats().kernelFallbacks, 0);
  kernelRuntime.stop();
});
