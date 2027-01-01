import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { asv2ToUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { collectSideTablesErrors } from '../../src/air-contracts/style-side-tables-validate.mjs';
import {
  createSideTables,
  cloneSideRow,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { decodeSideTables } from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import { packUst1SideTables, decodeOutputSideTables } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { parseColor } from '../../src/air-render/batch.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';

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

function elNode(nodeId, className, tag = 'DIV') {
  return { nodeType: 1, nodeId, tagName: tag, parentNode: null, className, attributes: {}, style: {}, childNodes: [] };
}
function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({ prop, value: String(value), important: false })),
        media: null, specificity: ast.specificity, order: index,
      };
    }),
  });
}
function closeColor(actual, expected, label) {
  assert.ok(Array.isArray(actual), label + ': expected array');
  assert.equal(actual.length, 4, label + ': rgba len');
  for (let i = 0; i < 4; i += 1) assert.ok(Math.abs(actual[i] - expected[i]) < 1e-5, label + '[' + i + '] got ' + actual[i]);
}

function buildMixedSideTables() {
  const root = elNode(1, 'wrap', 'SECTION');
  const uniform = elNode(2, 'uniform');
  const badge = elNode(3, 'lobby-badge');
  uniform.parentNode = root; badge.parentNode = root;
  root.childNodes = [uniform, badge];
  const rules = [
    { selector: '.uniform', declarations: { display: 'block', width: '50px', height: '20px', border: '1px solid #f4c44d' } },
    { selector: '.lobby-badge', declarations: { display: 'block', width: '120px', height: '36px', border: '1px solid rgba(244, 196, 77, 0.16)', 'border-left': '3px solid #f4c44d' } },
  ];
  const treeBytes = encodeTreeV2(root, { viewport: VP });
  const styleOut = createStyleCoreAdapter({ core: coreExports }).resolve({ rules: rulesToApr1(rules), tree: treeBytes });
  assert.equal(styleOut.status, 0);
  return decodeSideTables(styleOut.sideBytes);
}

function toAsv2Container(mapped) {
  const c = createSideTables();
  for (const k of SIDE_TABLE_KIND) c[k] = (mapped[k] || []).map((r) => cloneSideRow(r));
  for (const row of c.textExtras) {
    if (row.fontFamilyId !== undefined) row.fontFamilyId = 0;
  }
  return c;
}

test('collectSideTablesErrors accepts valid borderColors and rejects malformed side colors', () => {
  const mapped = buildMixedSideTables();
  const c = toAsv2Container(mapped);
  assert.deepEqual(collectSideTablesErrors(c), [], 'container with borderColors passes validation');

  const bad1 = createSideTables();
  for (const k of SIDE_TABLE_KIND) bad1[k] = c[k].map((r) => cloneSideRow(r));
  bad1.textExtras.find((r) => Array.isArray(r.borderColors)).borderColors = [[0, 0, 0, 1]];
  assert.ok(collectSideTablesErrors(bad1).some((e) => e.includes('borderColors')), 'wrong outer length rejected');

  const bad2 = createSideTables();
  for (const k of SIDE_TABLE_KIND) bad2[k] = c[k].map((r) => cloneSideRow(r));
  bad2.textExtras.find((r) => Array.isArray(r.borderColors)).borderColors[3] = [0, 0, 0, 1.5];
  assert.ok(collectSideTablesErrors(bad2).some((e) => e.includes('borderColors[3]')), 'channel > 1 rejected');
});

test('asv2ToUst1 roundtrips textExtras.borderColors without loss', () => {
  const mapped = buildMixedSideTables();
  const c = toAsv2Container(mapped);
  const ustBytes = asv2ToUst1(c, { canonical: false });
  const dec = decodeUst1(ustBytes);
  const rows = dec.tables.textExtras.filter((r) => Array.isArray(r.borderColors));
  assert.equal(rows.length, 1, 'exactly one non-uniform row carries borderColors');
  closeColor(rows[0].borderColors[3], GOLD, 'left gold');
  closeColor(rows[0].borderColors[0], DIM, 'top dim');
});

test('anim-kernel packUst1SideTables accepts ASV2 container with borderColors end-to-end (R9 build regression)', () => {
  const mapped = buildMixedSideTables();
  const c = toAsv2Container(mapped);
  // Exact browser call chain that threw: packUst1SideTables({ tables, stringPools }) -> encodeAsv2ContainerToWords -> asv2ToUst1
  const words = packUst1SideTables({ tables: c, stringPools: { fontFamilies: [], resources: [], keyframes: [], properties: [] } });
  assert.ok(words instanceof Uint32Array && words.length > 0, 'UST1 words produced');
  const outDoc = decodeOutputSideTables(words);
  const rows = outDoc.tables.textExtras.filter((r) => Array.isArray(r.borderColors));
  assert.equal(rows.length, 1, 'decoded output UST1 preserves one borderColors row');
  closeColor(rows[0].borderColors[3], GOLD, 'roundtrip left gold');
  closeColor(rows[0].borderColors[0], DIM, 'roundtrip top dim');
});
