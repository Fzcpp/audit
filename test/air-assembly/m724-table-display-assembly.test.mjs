// M724: assembly lockstep for the full M709 table-* UA default surface.
// M709 pinned table/tr/td only; this extends the assembly-level proof to
// caption/colgroup/col/thead/tbody/tfoot/th plus inline-style table displays
// on plain elements, each resolving to its contract DISPLAY value and laying
// out under the documented block degradation (no column distribution).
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

test('M724 assembly resolves every table UA default and inline table display to its contract value', () => {
  const html = '<table>'
    + '<caption class="cap" style="height:6px;background:#ff0000"></caption>'
    + '<colgroup><col></colgroup>'
    + '<thead><tr><th style="height:7px;background:#00ff00"></th></tr></thead>'
    + '<tbody><tr><td style="height:8px;background:#0000ff"></td></tr></tbody>'
    + '<tfoot><tr><td style="height:9px;background:#ffff00"></td></tr></tfoot>'
    + '</table>'
    + '<div class="it" style="display:inline-table;width:30px;height:10px;background:#ff00ff"></div>'
    + '<div class="rg" style="display:table-row-group;width:20px;height:11px;background:#00ffff"></div>';
  const { handle } = build({ html });
  try {
    const viewport = { width: 800, height: 600 };
    const resolveDisplay = (node) => readStyleU32(
      handle.styleResolver.resolveNode(node, { viewport }),
      STYLE_U32.DISPLAY,
    );
    const first = (tag) => collectByTag(handle.root, tag)[0];

    assert.equal(resolveDisplay(first('TABLE')), DISPLAY.TABLE);
    assert.equal(resolveDisplay(first('CAPTION')), DISPLAY.TABLE_CAPTION);
    assert.equal(resolveDisplay(first('COLGROUP')), DISPLAY.TABLE_COLUMN_GROUP);
    assert.equal(resolveDisplay(first('COL')), DISPLAY.TABLE_COLUMN);
    assert.equal(resolveDisplay(first('THEAD')), DISPLAY.TABLE_HEADER_GROUP);
    assert.equal(resolveDisplay(first('TBODY')), DISPLAY.TABLE_ROW_GROUP);
    assert.equal(resolveDisplay(first('TFOOT')), DISPLAY.TABLE_FOOTER_GROUP);
    assert.equal(resolveDisplay(first('TH')), DISPLAY.TABLE_CELL);
    assert.equal(resolveDisplay(first('TD')), DISPLAY.TABLE_CELL);
    for (const tr of collectByTag(handle.root, 'TR')) {
      assert.equal(resolveDisplay(tr), DISPLAY.TABLE_ROW);
    }
    assert.equal(resolveDisplay(handle.doc.querySelector('.it')), DISPLAY.INLINE_TABLE);
    assert.equal(resolveDisplay(handle.doc.querySelector('.rg')), DISPLAY.TABLE_ROW_GROUP);
  } finally {
    closeHandle(handle);
  }
});

test('M724 assembly lays out full table markup (caption/groups/sections) as documented stacked block flow', () => {
  const html = '<table style="width:200px">'
    + '<caption style="width:150px;height:6px;background:#ff0000"></caption>'
    + '<thead><tr><th style="width:100px;height:7px;background:#00ff00"></th></tr></thead>'
    + '<tbody><tr><td style="width:80px;height:8px;background:#0000ff"></td></tr></tbody>'
    + '</table>'
    + '<div class="after" style="width:50px;height:5px;background:#ffff00"></div>';
  const { gl, handle } = build({ html });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    const find = (rgba) => instances.find((i) => colorMatches(i.color, rgba, 0.02));
    const red = find([1, 0, 0, 1]);
    const green = find([0, 1, 0, 1]);
    const blue = find([0, 0, 1, 1]);
    const yellow = find([1, 1, 0, 1]);
    assert.ok(red && green && blue && yellow, 'caption, header cell, body cell and sibling boxes painted');

    assert.ok(Math.abs(red.posSize[0]) < 1e-4 && Math.abs(red.posSize[1]) < 1e-4);
    assert.ok(Math.abs(red.posSize[2] - 150) < 1e-4 && Math.abs(red.posSize[3] - 6) < 1e-4);
    assert.ok(Math.abs(green.posSize[1] - 6) < 1e-4, 'header cell stacks below the caption (no table algorithm yet)');
    assert.ok(Math.abs(green.posSize[3] - 7) < 1e-4);
    assert.ok(Math.abs(blue.posSize[1] - 13) < 1e-4, 'body cell stacks below the header row');
    assert.ok(Math.abs(blue.posSize[3] - 8) < 1e-4);
    assert.ok(Math.abs(yellow.posSize[1] - 21) < 1e-4, 'following block starts below the stacked table structure');
    assert.ok(Math.abs(yellow.posSize[3] - 5) < 1e-4);
  } finally {
    closeHandle(handle);
  }
});
