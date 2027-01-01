import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  decodeSideTables,
  decodeUst1SideTables,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { parseColor } from '../../src/air-render/batch.mjs';

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const coreExports = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {}).exports;
const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });

const priorProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory }));
test.after(() => { setValueCoreAdapterProvider(priorProvider); });

const GOLD = parseColor('#f4c44d');
const DIM = parseColor('rgba(244, 196, 77, 0.16)');

function elNode(nodeId, className) {
  return {
    nodeType: 1, nodeId, tagName: 'DIV', parentNode: null,
    className, attributes: {}, style: {}, childNodes: [],
  };
}

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop, value: String(value), important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function resolveRules(rules, roots) {
  const treeBytes = encodeTreeV2(roots, { viewport: VP });
  const styleAdapter = createStyleCoreAdapter({ core: coreExports });
  const styleOut = styleAdapter.resolve({ rules: rulesToApr1(rules), tree: treeBytes });
  assert.equal(styleOut.status, 0);
  return styleOut;
}

function closeColor(actual, expected, label) {
  assert.ok(Array.isArray(actual), label + ': expected array');
  assert.equal(actual.length, 4, label + ': rgba length');
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-5, label + '[' + i + '] got ' + actual[i] + ' expected ' + expected[i]);
  }
}

test('mapUst1SideTables via decodeSideTables carries textExtras.borderColors through memo clone', () => {
  const root = elNode(1, 'lobby-badge');
  const styleOut = resolveRules([{
    selector: '.lobby-badge',
    declarations: {
      display: 'block', width: '120px', height: '36px',
      border: '1px solid rgba(244, 196, 77, 0.16)',
      'border-left': '3px solid #f4c44d',
    },
  }], root);
  const ref = styleOut.records[0][117] >>> 0;
  assert.ok(ref > 0);
  const refTe = decodeUst1(styleOut.sideBytes).tables.textExtras[ref - 1];

  const first = decodeSideTables(styleOut.sideBytes);
  assert.ok(Array.isArray(first.textExtras[ref - 1].borderColors), 'decodeSideTables exposes borderColors');
  closeColor(first.textExtras[ref - 1].borderColors[3], GOLD, 'left gold via decodeSideTables');
  closeColor(first.textExtras[ref - 1].borderColors[0], refTe.borderColors[0], 'top dim parity with decodeUst1');

  // Mutate first returned copy to prove memo clone isolation, then re-read cached decode.
  first.textExtras[ref - 1].borderColors[3][0] = 0;
  const second = decodeSideTables(styleOut.sideBytes);
  closeColor(second.textExtras[ref - 1].borderColors[3], GOLD, 'cached clone keeps gold after caller mutation');

  const directUst = decodeUst1SideTables(styleOut.sideBytes);
  closeColor(directUst.textExtras[ref - 1].borderColors[3], GOLD, 'decodeUst1SideTables left gold');
});

test('mapUst1SideTables omits borderColors when bit1 clear and aligns rows in mixed tree', () => {
  const root = elNode(1, 'wrap');
  root.tagName = 'SECTION';
  const uniform = elNode(2, 'uniform');
  const badge = elNode(3, 'lobby-badge');
  const plain = elNode(4, 'plain');
  uniform.parentNode = root; badge.parentNode = root; plain.parentNode = root;
  root.childNodes = [uniform, badge, plain];
  const styleOut = resolveRules([
    { selector: '.uniform', declarations: { display: 'block', width: '50px', height: '20px', border: '1px solid #f4c44d' } },
    { selector: '.lobby-badge', declarations: { display: 'block', width: '120px', height: '36px', border: '1px solid rgba(244, 196, 77, 0.16)', 'border-left': '3px solid #f4c44d' } },
    { selector: '.plain', declarations: { display: 'block', color: '#ffffff' } },
  ], root);
  assert.equal(styleOut.records.length, 4);
  const mapped = decodeSideTables(styleOut.sideBytes);
  for (let i = 0; i < styleOut.records.length; i += 1) {
    const ref = styleOut.records[i][117] >>> 0;
    if (!ref) continue;
    const nodeClass = i === 1 ? 'uniform' : (i === 2 ? 'lobby-badge' : 'plain');
    const row = mapped.textExtras[ref - 1];
    if (nodeClass === 'lobby-badge') {
      assert.ok(Array.isArray(row.borderColors), 'badge row has borderColors');
      closeColor(row.borderColors[3], GOLD, 'badge left gold in mixed tree');
    } else {
      assert.equal('borderColors' in row, false, nodeClass + ' row must not carry borderColors');
    }
  }
});
