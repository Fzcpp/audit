// M709: air-assembly lockstep for table display contract/resolver/UA defaults.
// M868 replaced the UA table-* -> BLOCK degradation with real table layout
// (layoutTable); genuine table markup now formats side-by-side (orphan
// table-internal boxes outside a table still keep BLOCK flow — see
// test/air-layout/m709-table-display-degradation.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';

import { DISPLAY, STYLE_U32, readStyleU32 } from '../../src/air-contracts/style-contract.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeNewInstances,
  colorMatches,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    viewport: options.viewport,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function collectByTag(node, tag, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.tagName === 'string' && node.tagName.toUpperCase() === tag) out.push(node);
  for (const child of node.childNodes || []) collectByTag(child, tag, out);
  return out;
}

test('M709 assembly table markup resolves UA table-* displays and lays out as a real table (M868)', () => {
  const html = '<table style="width:200px"><tr>'
    + '<td style="width:100px;height:10px;background:#ff0000"></td>'
    + '<td style="width:80px;height:15px;background:#0000ff"></td>'
    + '</tr></table>'
    + '<div class="after" style="width:50px;height:5px;background:#00ff00"></div>';
  const { gl, handle } = build({ html });
  try {
    const viewport = { width: 800, height: 600 };
    const table = collectByTag(handle.root, 'TABLE')[0];
    const tr = collectByTag(handle.root, 'TR')[0];
    const tds = collectByTag(handle.root, 'TD');
    assert.ok(table && tr && tds.length === 2, 'table markup parsed');
    const resolveRecord = (node) => handle.styleResolver.resolveNode(node, { viewport });
    assert.equal(readStyleU32(resolveRecord(table), STYLE_U32.DISPLAY), DISPLAY.TABLE);
    assert.equal(readStyleU32(resolveRecord(tr), STYLE_U32.DISPLAY), DISPLAY.TABLE_ROW);
    for (const td of tds) {
      assert.equal(readStyleU32(resolveRecord(td), STYLE_U32.DISPLAY), DISPLAY.TABLE_CELL);
    }

    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    const red = instances.find((i) => colorMatches(i.color, [1, 0, 0, 1], 0.02));
    const blue = instances.find((i) => colorMatches(i.color, [0, 0, 1, 1], 0.02));
    const green = instances.find((i) => colorMatches(i.color, [0, 1, 0, 1], 0.02));
    assert.ok(red && blue && green, 'table cell and sibling boxes painted');
    // M868: definite 200px table, auto columns scale proportionally to the
    // 100/80 hints (100*200/180, 80*200/180); row height = max cell height (15).
    // posSize is float32 on the GL path, so allow a float32 rounding error.
    const expectedRedW = (100 * 200) / 180;
    const expectedBlueW = (80 * 200) / 180;
    const eps = 1e-3;
    assert.ok(Math.abs(red.posSize[0]) < eps && Math.abs(red.posSize[1]) < eps);
    assert.ok(Math.abs(red.posSize[2] - expectedRedW) < eps && Math.abs(red.posSize[3] - 15) < eps);
    assert.ok(Math.abs(blue.posSize[0] - expectedRedW) < eps, 'second cell sits beside the first in the same row');
    assert.ok(Math.abs(blue.posSize[1]) < eps);
    assert.ok(Math.abs(blue.posSize[2] - expectedBlueW) < eps && Math.abs(blue.posSize[3] - 15) < eps);
    assert.ok(Math.abs(green.posSize[0]) < eps);
    assert.ok(Math.abs(green.posSize[1] - 15) < eps, 'following block starts below the single table row');
    assert.ok(Math.abs(green.posSize[2] - 50) < eps && Math.abs(green.posSize[3] - 5) < eps);
  } finally {
    closeHandle(handle);
  }
});
