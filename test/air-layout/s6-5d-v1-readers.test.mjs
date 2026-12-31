// S6-5d: layout v1 80-word reader retirement.
//
// Covers:
//   - rust-layout accepts the committed dist-v5 unified core (ABI 5, caps
//     0x3fffffe) and rejects an abi 4 binding with a typed error;
//   - an 80-word StyleRecord v1 input is never converted to layout words: a
//     node carrying only a v1 record follows the documented v2-only default
//     style (block flow), not the v1 field values;
//   - the legacy v1 `getSideTables` / `sideTables` transform table channel is
//     not consumed by layout (percent transforms ride the v2 transforms side
//     table + ref word 110 only);
//   - ESM export surface: the module still loads via dynamic import and
//     preserves its exported names (no broken named imports);
//   - source scan: engine.mjs / rust-layout.mjs contain zero `readStyleF32(` /
//     `readStyleU32(` / `readStyleI32(` calls and no `readV1Words` /
//     `v1WordsToV2` conversion helpers.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  RustLayoutError,
  createRustLayout,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  STYLE_V2_SIDE_REF,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  DISPLAY,
  STYLE_U32,
  UNIT,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, '../../src/air-layout');
const ENGINE_FILE = path.join(SRC_DIR, 'engine.mjs');
const RUST_LAYOUT_FILE = path.join(SRC_DIR, 'rust-layout.mjs');
const DIST_V5_WASM = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const LAYOUT_WASM = new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url);

setDefaultLayoutWasmSource(new Uint8Array(fs.readFileSync(LAYOUT_WASM)));

const VP = { width: 400, height: 300 };

function distV5CoreExports() {
  const bytes = new Uint8Array(fs.readFileSync(DIST_V5_WASM));
  const real = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
  const funcs = {};
  for (const key of Object.keys(real)) {
    if (key !== 'memory') funcs[key] = real[key];
  }
  return { funcs, memory: real.memory, real };
}

function v2Node(words, kids = []) {
  return { nodeType: 1, tagName: 'DIV', childNodes: kids, styleRecordV2: words };
}

function v1Node(width, height, kids = []) {
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY.BLOCK);
  writeStyleU32(rec, STYLE_U32.WIDTH_U, UNIT.PX);
  writeStyleF32(rec, STYLE_U32.WIDTH_V, width);
  writeStyleU32(rec, STYLE_U32.HEIGHT_U, UNIT.PX);
  writeStyleF32(rec, STYLE_U32.HEIGHT_V, height);
  return { nodeType: 1, tagName: 'DIV', childNodes: kids, record: rec, styleRecord: rec };
}

test('S6-5d: rust-layout accepts the committed dist-v5 unified core (ABI 5, caps 0x3fffffe)', () => {
  const { funcs, memory, real } = distV5CoreExports();
  assert.equal(real.air_core_abi_version(), 5, 'dist-v5 probes ABI 5');
  assert.equal(real.air_core_capabilities() >>> 0, 0x3fffffe, 'dist-v5 capability mask is 0x3fffffe');
  assert.equal(real.air_layout_abi_version(), 2, 'dist-v5 layout namespace reports air_layout ABI 2');

  const engine = createRustLayout({ layoutCore: { exports: funcs, memory } });
  const caps = engine.getCapabilities();
  assert.equal(caps.wasm.available, true, `dist-v5 binding must validate: ${JSON.stringify(caps.wasm.error || null)}`);
  assert.equal(caps.wasm.error, undefined);

  const child = v2Node(encodeStyleRecordV2({ display: 'block', width: 50, height: 20 }));
  const root = v2Node(encodeStyleRecordV2({ display: 'block', width: 100, height: 100 }), [child]);
  const res = engine.layoutTree(root, { viewport: { width: 100, height: 100 } });
  assert.equal(res.nodes.get(root).w, 100);
  assert.equal(res.nodes.get(child).w, 50);
  assert.equal(res.nodes.get(child).h, 20);
  engine.dispose();
});

test('S6-5d: rust-layout rejects an abi 4 unified core binding with a typed error', () => {
  const { funcs, memory } = distV5CoreExports();
  const abi4 = { ...funcs, air_core_abi_version: () => 4 };
  const engine = createRustLayout({ layoutCore: { exports: abi4, memory } });
  const caps = engine.getCapabilities();
  assert.equal(caps.wasm.available, false, 'abi 4 binding must fail closed');
  assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_CORE_ABI_VERSION');

  const child = v2Node(encodeStyleRecordV2({ display: 'block', width: 50, height: 20 }));
  const root = v2Node(encodeStyleRecordV2({ display: 'block', width: 100, height: 100 }), [child]);
  let thrown = null;
  try {
    engine.layoutTree(root, { viewport: { width: 100, height: 100 } });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof RustLayoutError, `expected RustLayoutError, got ${thrown && thrown.name}`);
  assert.equal(thrown.code, 'AIR_LAYOUT_CORE_ABI_VERSION');
  assert.equal(thrown.details.expected, 5);
  assert.equal(thrown.details.actual, 4);
  assert.deepEqual(thrown.details.supported, [5]);
});

test('S6-5d: an 80-word StyleRecord v1 input is not converted to layout words (v2-only default)', () => {
  const engine = createLayoutEngine();
  const v1Child = v1Node(33, 17);
  const v2Root = v2Node(encodeStyleRecordV2({ display: 'block', width: 100, height: 100 }), [v1Child]);
  const res = engine.layoutTree(v2Root, {
    viewport: { width: 100, height: 100 },
    getStyleRecord: (node) => node.record || null,
  });
  const box = res.nodes.get(v1Child);
  assert.ok(box, 'v1-record node still receives a layout box');
  // Documented v2-only default: block flow at the containing-block width, not
  // the v1 record's 33px width. A v1 conversion would have produced 33.
  assert.equal(box.w, 100, 'v1 width slot (33px) is not converted; block default stretches to the parent');
  assert.notEqual(box.w, 33);
  engine.dispose();
});

test('S6-5d: legacy v1 getSideTables / sideTables transform table is not consumed by layout', () => {
  const engine = createRustLayout();
  const child = v2Node(encodeStyleRecordV2({
    display: 'block',
    width: 100,
    height: 40,
    position: 'relative',
  }));
  const root = v2Node(encodeStyleRecordV2({ display: 'block', width: 400, height: 100 }), [child]);
  const legacy = { transforms: { 0: { matrix: [1, 0, 0, 1, 20, 0], pctW: [0, 0], pctH: [0, 0] } } };
  const res = engine.layoutTree(root, {
    viewport: { width: 400, height: 100 },
    getSideTables: () => legacy,
    sideTables: legacy,
  });
  const box = res.nodes.get(child);
  assert.equal(box.w, 100);
  assert.equal(box.h, 40);
  // Without a v2 transforms side table / ref word 110 the v1 table must not
  // drive resolvedTransform.
  assert.equal(box.resolvedTransform, undefined, 'legacy v1 transforms table is ignored');
  engine.dispose();
});

test('S6-5d: v2 transforms side table (ref word 110) still drives percent transforms', () => {
  const engine = createRustLayout();
  const words = encodeStyleRecordV2({
    display: 'block',
    width: 100,
    height: 40,
    position: 'relative',
  });
  words[STYLE_V2_SIDE_REF.transformTableId] = 1;
  const child = v2Node(words);
  const root = v2Node(encodeStyleRecordV2({ display: 'block', width: 400, height: 100 }), [child]);
  const transforms = [{
    matrix: [1, 0, 0, 1, 0, 0],
    originX: { unit: 0, value: 0 },
    originY: { unit: 0, value: 0 },
    originZ: { unit: 0, value: 0 },
    perspective: { unit: 0, value: 0 },
    translatePercentX: -50,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
  }];
  const res = engine.layoutTree(root, {
    viewport: { width: 400, height: 100 },
    getStyleRecordV2SideTables: () => ({ transforms }),
  });
  const box = res.nodes.get(child);
  assert.equal(box.w, 100);
  assert.deepEqual(box.resolvedTransform, [1, 0, 0, 1, -50, 0], 'v2 ref word 110 + transforms row resolve the percent translate');
  engine.dispose();
});

test('S6-5d: engine.mjs and rust-layout.mjs keep their ESM export surface', async () => {
  const rust = await import(pathToFileURL(RUST_LAYOUT_FILE).href);
  const engine = await import(pathToFileURL(ENGINE_FILE).href);
  for (const name of [
    'RUST_LAYOUT_SOURCE',
    'RUST_LAYOUT_ENGINE_NAME',
    'RustLayoutError',
    'createRustLayout',
    'lookupPseudoBox',
    'setDefaultLayoutWasmExports',
    'setDefaultLayoutWasmSource',
    'clearDefaultLayoutWasmExports',
    'hasDefaultLayoutWasmSource',
  ]) {
    assert.notEqual(rust[name], undefined, `rust-layout.mjs must keep exporting ${name}`);
  }
  assert.equal(typeof rust.default, 'function', 'rust-layout.mjs default export stays createRustLayout');
  for (const name of [
    'LAYOUT_ENGINE_SOURCE',
    'LAYOUT_ENGINE_NAME',
    'createLayoutEngine',
    'createWasmLayoutAdapter',
  ]) {
    assert.notEqual(engine[name], undefined, `engine.mjs must keep exporting ${name}`);
  }
  // Importers outside scope: assembly.mjs (createLayoutEngine, hasDefaultLayoutWasmSource)
  // and pseudo-elements.mjs (lookupPseudoBox).
  assert.equal(typeof engine.createLayoutEngine, 'function');
  assert.equal(typeof rust.hasDefaultLayoutWasmSource, 'function');
  assert.equal(typeof rust.lookupPseudoBox, 'function');
});

test('S6-5d: source scan finds zero v1 readStyle* calls and no v1 conversion helpers', () => {
  const files = [ENGINE_FILE, RUST_LAYOUT_FILE];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const label = path.basename(file);
    for (const call of ['readStyleF32(', 'readStyleU32(', 'readStyleI32(']) {
      assert.equal(text.includes(call), false, `${label} must not call ${call}`);
    }
    assert.equal(/\breadV1Words\b/.test(text), false, `${label} must not define or call readV1Words`);
    assert.equal(/\bv1WordsToV2\b/.test(text), false, `${label} must not define or call v1WordsToV2`);
    assert.equal(/\bgetSideTables\b/.test(text), false, `${label} must not read the legacy getSideTables channel`);
    assert.equal(/from\s+['"]node:/.test(text), false, `${label} must not import node: built-ins`);
  }
  // rust-layout accepted core ABI list is [5] only; engine.mjs holds no core ABI list.
  const rustText = fs.readFileSync(RUST_LAYOUT_FILE, 'utf8');
  assert.match(rustText, /const CORE_ABI_VERSIONS = Object\.freeze\(\[5\]\);/);
  assert.match(rustText, /const CORE_KNOWN_MASK_V5 = 0x3fffffe;/);
});
