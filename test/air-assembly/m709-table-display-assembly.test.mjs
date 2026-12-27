// M709: air-assembly lockstep for table display contract/resolver/UA defaults
// and documented block-flow degradation in the JS layout engine.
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

test('M709 assembly table markup resolves UA table-* displays and lays out as documented block flow', () => {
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
    assert.ok(Math.abs(red.posSize[0]) < 1e-4 && Math.abs(red.posSize[1]) < 1e-4);
    assert.ok(Math.abs(red.posSize[2] - 100) < 1e-4 && Math.abs(red.posSize[3] - 10) < 1e-4);
    assert.ok(Math.abs(blue.posSize[0]) < 1e-4, 'second cell stacks under the first (no column distribution yet)');
    assert.ok(Math.abs(blue.posSize[1] - 10) < 1e-4);
    assert.ok(Math.abs(blue.posSize[2] - 80) < 1e-4 && Math.abs(blue.posSize[3] - 15) < 1e-4);
    assert.ok(Math.abs(green.posSize[0]) < 1e-4);
    assert.ok(Math.abs(green.posSize[1] - 25) < 1e-4, 'following block starts below stacked table rows');
    assert.ok(Math.abs(green.posSize[2] - 50) < 1e-4 && Math.abs(green.posSize[3] - 5) < 1e-4);
  } finally {
    closeHandle(handle);
  }
});
