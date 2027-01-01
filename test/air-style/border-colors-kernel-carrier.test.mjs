import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import {
  expandPerSideBorderSpecs,
  parseColor,
} from '../../src/air-render/batch.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const coreModule = new WebAssembly.Module(CORE_WASM);
const coreExports = new WebAssembly.Instance(coreModule, {}).exports;
const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });

const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({
  exports: coreExports,
  memory: coreExports.memory,
}));
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const GOLD = parseColor('#f4c44d');
const DIM = parseColor('rgba(244, 196, 77, 0.16)');

function rulesToApr1(rules) {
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
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function elNode(nodeId, className, children = []) {
  const node = {
    nodeType: 1,
    nodeId,
    tagName: 'DIV',
    parentNode: null,
    className,
    attributes: {},
    style: {},
    childNodes: [],
  };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function closeArray(actual, expected, msg, eps = 1e-5) {
  assert.ok(Array.isArray(actual), `${msg}: expected array`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

function buildBadge() {
  const root = elNode(1, 'lobby-badge');
  const rules = [{
    selector: '.lobby-badge',
    declarations: {
      display: 'block',
      width: '120px',
      height: '36px',
      'background-color': '#112233',
      border: '1px solid rgba(244, 196, 77, 0.16)',
      'border-left': '3px solid #f4c44d',
    },
  }];
  const treeBytes = encodeTreeV2(root, { viewport: VP });
  const styleAdapter = createStyleCoreAdapter({ core: coreExports });
  const styleOut = styleAdapter.resolve({ rules: rulesToApr1(rules), tree: treeBytes });
  assert.equal(styleOut.status, 0, 'style kernel resolve ok');
  // Records are stride 128 words; the single node's textExtras ref is word 117.
  const row = Array.isArray(styleOut.records) && styleOut.records.length >= 1 ? styleOut.records[0] : null;
  assert.ok(row !== null && row.length === 128, 'style kernel emitted the 128-word StyleRecord v2 row');
  const textExtrasRef = row[117] >>> 0;
  assert.ok(textExtrasRef > 0, 'textExtras row interned for the non-uniform border node');
  // The kernel-emitted UST1 stream decodes through the JS codec with bit1 set
  // and the four side colors carried in the payload.
  const decoded = decodeUst1(styleOut.sideBytes);
  assert.equal(decoded.directory[9].fieldMaskLo & 2, 2, 'textExtras fieldMask bit1 set by kernel payload');
  const te = decoded.tables.textExtras[textExtrasRef - 1];
  assert.ok(te && Array.isArray(te.borderColors) && te.borderColors.length === 4, 'kernel UST1 textExtras carries 4 side colors');
  return { root, styleOut, decoded, row, textExtrasRef };
}

function buildKernelPlan(styleOut, decoded, root) {
  const adapter = createRenderPlanCoreAdapter({ exports: coreExports, memory: coreExports.memory });
  try {
    // The decoded kernel-emitted side tables (JS codec output, borderColors
    // carried) are re-packed to UST1 words and staged through the real
    // air_render_set_side_tables path of the render-plan kernel.
    const plan = adapter.buildPlan({
      root,
      viewport: VP,
      styleOf: () => null,
      layoutOf: (node) => (node === root
        ? { x: 10, y: 20, width: 120, height: 36 }
        : null),
      styleRecordV2Of: () => styleOut.records[0],
      styleRecordV2SideTables: { ...decoded.tables, tables: decoded.tables, strings: decoded.strings, styleCount: 0 },
    });
    return plan;
  } finally {
    adapter.dispose();
  }
}

test('M674 kernel carrier: style kernel emits UST1 textExtras bit1 with 4-side border colors', () => {
  const { decoded, textExtrasRef } = buildBadge();
  const te = decoded.tables.textExtras[textExtrasRef - 1];
  // Order is [top, right, bottom, left]; top/right/bottom are the 16% dim gold,
  // left is the 3px solid gold. Fully opaque gold and 16% dim gold.
  closeArray(te.borderColors[0], DIM, 'top side color');
  closeArray(te.borderColors[1], DIM, 'right side color');
  closeArray(te.borderColors[2], DIM, 'bottom side color');
  closeArray(te.borderColors[3], GOLD, 'left side color');
});

test('M674 kernel carrier: non-uniform border node attaches borderColors and expands to gold left strip', () => {
  const { root, styleOut, decoded } = buildBadge();
  const plan = buildKernelPlan(styleOut, decoded, root);
  const items = plan.items || [];
  const badge = items.find((it) => it.nodeId === 1);
  assert.ok(badge, 'kernel plan item for the badge node');
  assert.ok(Array.isArray(badge.borderColors), 'kernel plan item carries borderColors');
  assert.equal(badge.borderColors.length, 4);
  const opacity = Number.isFinite(badge.opacity) ? badge.opacity : 1;
  closeArray(badge.borderColors[0], [DIM[0], DIM[1], DIM[2], DIM[3] * opacity], 'top alpha premultiplied by opacity');
  closeArray(badge.borderColors[3], [GOLD[0], GOLD[1], GOLD[2], GOLD[3] * opacity], 'left gold alpha premultiplied by opacity');
  // Expand through the M584 batch strip path: fill + 4 single-color strips,
  // with the left strip gold and the other three dim.
  const expanded = expandPerSideBorderSpecs(badge);
  assert.equal(expanded.length, 5, 'fill + four side strips');
  const [fill, ...strips] = expanded;
  assert.equal('borderColors' in fill, false, 'fill drops borderColors to prevent re-expansion');
  const goldStrips = strips.filter((s) => Array.isArray(s.color)
    && Math.abs(s.color[0] - GOLD[0]) < 1e-4
    && Math.abs(s.color[3] - GOLD[3] * opacity) < 1e-4);
  const dimStrips = strips.filter((s) => Array.isArray(s.color)
    && Math.abs(s.color[0] - DIM[0]) < 1e-4
    && Math.abs(s.color[3] - DIM[3] * opacity) < 1e-4);
  assert.equal(goldStrips.length, 1, 'exactly one gold strip');
  assert.equal(dimStrips.length, 3, 'three dim strips');
  // The left strip is the narrowest horizontal strip (border-left: 3px).
  const leftStrip = strips.find((s) => s.rect[2] <= 3 + 1e-6 && s.rect[3] >= 20);
  assert.ok(leftStrip, 'left strip geometry present');
  closeArray(leftStrip.color, [GOLD[0], GOLD[1], GOLD[2], GOLD[3] * opacity], 'left strip gold');
});

test('M674 kernel carrier: uniform border keeps textExtras fieldMask bit0-only and no borderColors on item', () => {
  const root = elNode(1, 'uniform');
  const rules = [{
    selector: '.uniform',
    declarations: {
      display: 'block',
      width: '120px',
      height: '36px',
      border: '1px solid #f4c44d',
    },
  }];
  const treeBytes = encodeTreeV2(root, { viewport: VP });
  const styleAdapter = createStyleCoreAdapter({ core: coreExports });
  const styleOut = styleAdapter.resolve({ rules: rulesToApr1(rules), tree: treeBytes });
  assert.equal(styleOut.status, 0);
  const decoded = decodeUst1(styleOut.sideBytes);
  assert.equal(decoded.directory[9].fieldMaskLo & 2, 0, 'uniform border leaves bit1 clear');
  for (const te of decoded.tables.textExtras) {
    assert.equal('borderColors' in te, false, 'no borderColors payload for uniform borders');
  }
});
