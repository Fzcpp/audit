import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1, decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { resolveTransformPercentMatrix } from '../../src/air-style/resolver.mjs';
import {
  createGradientTableBuilder,
  resolveTransformOriginPx,
} from '../air-runtime/oracle/render-plan-oracle.mjs';
import { ClipShapeTableBuilder } from '../../src/air-render/batch.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  ITEM_OFF,
  ITEM_STRIDE_FLOATS,
  NODE_STRIDE_U32,
  REPO_ROOT,
  WASM_PATH,
  f32Bits,
  stylePair,
} from './helpers.mjs';

const STATUS_OK = 0;
const STATUS_PROTOCOL_ERROR = 2;
const CLIP_PATH_FLAG = 128;

const ADDED_V2_EXPORTS = [
  'air_render_set_side_tables',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_clip_table_height',
  'air_render_draw_item_count',
  'air_render_draw_items_ptr',
  'air_render_text_shadow_count',
  'air_render_text_shadow_ptr',
];

// Shared fixture document (same shape as the Rust `js_encoded_ust1_fixture`
// test): one linear gradient (90deg, red->blue), one transform (translate 10/5,
// percent translate 10/5, origin 4px / 25%), one evenodd polygon clip shape.
const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetLen = () => len(0, 0, 0);
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });

function fixtureDoc() {
  return {
    tables: {
      gradients: [{
        kind: 1,
        angle: len(1, 90),
        center: { x: unsetLen(), y: unsetLen() },
        end: { x: unsetLen(), y: unsetLen() },
        shape: 0,
        sizeKind: 0,
        sizeX: unsetLen(),
        sizeY: unsetLen(),
        stops: [
          { offset: len(2, 0), color: [1, 0, 0, 1] },
          { offset: len(2, 100), color: [0, 0, 1, 1] },
        ],
      }],
      shadows: [],
      transforms: [{
        matrix: [1, 0, 0, 1, 10, 5],
        originX: len(1, 4),
        originY: len(2, 25),
        originZ: unsetLen(),
        translatePercentX: 10,
        translatePercentY: 0,
        translatePercentCrossX: 0,
        translatePercentCrossY: 5,
        perspective: unsetLen(),
      }],
      clipShapes: [{
        kind: 1,
        fillRule: 2,
        points: [
          { x: len(1, 10), y: len(1, 0) },
          { x: len(2, 100), y: len(1, 0) },
          { x: len(2, 50), y: len(2, 100) },
        ],
        insetTop: unsetLen(),
        insetRight: unsetLen(),
        insetBottom: unsetLen(),
        insetLeft: unsetLen(),
        roundHorizontal: [],
        roundVertical: [],
        radius: unsetAxis(),
        radiusX: unsetAxis(),
        radiusY: unsetAxis(),
        positionX: unsetAxis(),
        positionY: unsetAxis(),
        refBoxX: 20,
        refBoxY: 30,
        refBoxW: 100,
        refBoxH: 50,
      }],
      filters: [],
      backdropFilters: [],
      backgroundLayers: [],
      gridTracks: [],
      animations: [],
      textExtras: [],
      tableStyles: [],
      images: [],
    },
    strings: [],
  };
}

// Exact word stream produced by `encodeUst1(fixtureDoc())` (213 words, flags 0
// = non-canonical). Pinned here and in the Rust test so the JS and Rust codecs
// stay byte-aligned on the fixture.
const FIXTURE_WORDS = [
  827609941, 1, 1, 1, 0, 213, 0, 12, 0, 0, 0, 16, 72, 0, 2698523448, 0, 0, 1, 0, 0, 1, 88, 1, 1, 0, 0, 0, 127,
  2, 1, 0, 0, 1, 127, 3, 1, 0, 0, 1, 149, 4, 1, 0, 0, 0, 213, 5, 1, 0, 0, 0, 213, 6, 1, 0, 0, 0, 213, 7, 1,
  31, 0, 0, 213, 8, 1, 0, 0, 0, 213, 9, 1, 1, 0, 0, 213, 10, 1, 0, 0, 0, 213, 11, 1, 0, 0, 0, 213, 1, 1,
  1119092736, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 2, 0, 0, 1065353216, 0, 0,
  1065353216, 2, 1120403456, 0, 0, 0, 1065353216, 1065353216, 1065353216, 0, 0, 1065353216, 1092616192,
  1084227584, 1, 1082130432, 0, 2, 1103626240, 0, 0, 0, 0, 1092616192, 0, 0, 1084227584, 0, 0, 0, 1, 2, 3, 1,
  1092616192, 0, 1, 0, 0, 2, 1120403456, 0, 1, 0, 0, 2, 1112014848, 0, 2, 1120403456, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1101004800,
  1106247680, 1120403456, 1112014848
];

function bytesToWords(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = [];
  for (let i = 0; i < bytes.length; i += 4) words.push(dv.getUint32(i, true));
  return words;
}

test('UST1 fixture pin: JS encodeUst1 reproduces the committed non-canonical words', () => {
  const bytes = encodeUst1(fixtureDoc());
  const words = bytesToWords(bytes);
  assert.equal(words.length, FIXTURE_WORDS.length);
  assert.deepEqual(words, FIXTURE_WORDS);
  assert.equal(words[4] & 1, 0, 'non-canonical (flag bit0 clear)');
  assert.equal(words[5], words.length, 'totalWords matches word count');
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.tables.gradients.length, 1);
  assert.equal(decoded.tables.transforms.length, 1);
  assert.equal(decoded.tables.clipShapes.length, 1);
  assert.equal(decoded.tables.clipShapes[0].points.length, 3);

  // Canonical ordering sets flag bit0 and renumbers rows; the runtime stream
  // must stay non-canonical.
  const canonicalBytes = encodeUst1(fixtureDoc(), { canonical: true });
  const canonicalWords = bytesToWords(canonicalBytes);
  assert.notEqual(canonicalWords[4] & 1, 0, 'canonical stream sets flag bit0');
});

test('committed v1 dist artifact stays at 46 exports / 43 functions / 0 imports', () => {
  const bytes = readFileSync(WASM_PATH);
  const module = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  const exports = WebAssembly.Module.exports(module);
  const funcs = exports.filter((e) => e.kind === 'function').map((e) => e.name).sort();
  assert.equal(imports.length, 0);
  assert.equal(exports.length, 46);
  assert.equal(funcs.length, 43);
  for (const added of ADDED_V2_EXPORTS) {
    assert.ok(!funcs.includes(added), `v1 artifact must not export ${added}`);
  }
  const instance = new WebAssembly.Instance(module, {});
  assert.equal(instance.exports.air_render_abi_version(), 3);
});

const ABI_V2_WASM_PATH = process.env.AUDIT_RENDER_ABI_V2_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v2', 'audit_render_plan_kernel.wasm');

test(
  'abi-v2 wasm: UST1 side tables + clip table + draw map parity vs JS oracle',
  {
    skip: existsSync(ABI_V2_WASM_PATH)
      ? false
      : `abi-v2 wasm not built at ${ABI_V2_WASM_PATH} (cargo build --offline --release --target wasm32-unknown-unknown --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v2/audit_render_plan_kernel.wasm)`,
  },
  () => {
    const module = new WebAssembly.Module(readFileSync(ABI_V2_WASM_PATH));
    const imports = WebAssembly.Module.imports(module);
    const exportsList = WebAssembly.Module.exports(module);
    const funcs = exportsList.filter((e) => e.kind === 'function').map((e) => e.name).sort();
    assert.equal(imports.length, 0);
    assert.equal(exportsList.length, 55);
    assert.equal(funcs.length, 52);
    for (const added of ADDED_V2_EXPORTS) {
      assert.ok(funcs.includes(added), `abi-v2 artifact must export ${added}`);
    }
    const e = new WebAssembly.Instance(module, {}).exports;
    assert.equal(e.air_render_abi_version(), 3);

    const handle = e.air_render_session_new();
    assert.notEqual(handle, 0);
    assert.equal(e.air_render_set_viewport(handle, 300, 200, 1, 0, 0), STATUS_OK);

    const stage = (words) => {
      const bytes = words.length * 4;
      const ptr = e.air_render_input_ensure_capacity(bytes);
      assert.notEqual(ptr, 0);
      new Uint32Array(e.memory.buffer, ptr, words.length).set(words);
      return ptr;
    };
    const readProtocolError = () => {
      const length = e.air_render_protocol_error_len(handle);
      if (length === 0) return '';
      const ptr = e.air_render_protocol_error_ptr(handle);
      return new TextDecoder().decode(new Uint8Array(e.memory.buffer, ptr, length));
    };

    // One element: rect [10, 20, 100, 50], bg color, gradient/transform/clip refs.
    const nodeWords = new Uint32Array(NODE_STRIDE_U32);
    nodeWords[0] = 0xffffffff; // parent -1
    nodeWords[1] = 0;
    nodeWords[2] = 0;
    nodeWords[3] = 7; // node_id
    nodeWords[4] = 0; // style row
    nodeWords[5] = 0xffffffff; // run_row none
    nodeWords[6] = 0; // element
    nodeWords[7] = 1; // has_rect
    [10, 20, 100, 50].forEach((v, i) => {
      nodeWords[8 + i] = f32Bits(v);
    });
    const nodesPtr = stage(nodeWords);
    assert.equal(e.air_render_set_tree(handle, nodesPtr, nodeWords.length, 0, 0), STATUS_OK);

    const pair = stylePair({ bgColor: [0.25, 0.5, 0.75, 1], gradRef: 0, transformRef: 0 });
    pair.row[111] = 1; // clipShapes side ref (word 111)
    const styleWords = Uint32Array.from(pair.row);
    const stylesPtr = stage(styleWords);
    assert.equal(e.air_render_set_styles(handle, stylesPtr, styleWords.length), STATUS_OK);

    // Stage the non-canonical UST1 stream.
    const ust1Words = Uint32Array.from(FIXTURE_WORDS);
    const ust1Ptr = stage(ust1Words);
    assert.equal(e.air_render_set_side_tables(handle, ust1Ptr, ust1Words.length), STATUS_OK);
    assert.equal(readProtocolError(), '');
    assert.equal(e.air_render_build(handle), STATUS_OK);

    // --- Item row: one linear gradient item carrying the clip path flag. ---
    assert.equal(e.air_render_item_count(handle), 1);
    const itemsPtr = e.air_render_items_ptr(handle);
    const items = new Float32Array(e.memory.buffer, itemsPtr, ITEM_STRIDE_FLOATS).slice();
    assert.equal(items[ITEM_OFF.KIND], 2); // KIND_LINEAR_GRAD
    assert.equal(items[ITEM_OFF.ROLE], 4); // gradient
    assert.equal(items[ITEM_OFF.NODE_ID], 7);
    assert.deepEqual(Array.from(items.subarray(ITEM_OFF.RECT, ITEM_OFF.RECT + 4)), [10, 20, 100, 50]);
    assert.deepEqual(Array.from(items.subarray(ITEM_OFF.COLOR, ITEM_OFF.COLOR + 4)), [1, 0, 0, 1]);
    assert.deepEqual(Array.from(items.subarray(ITEM_OFF.EXTRA, ITEM_OFF.EXTRA + 4)), [90, 0, 2, 0]);
    assert.equal(items[ITEM_OFF.AUX_HANDLE], 0); // clip slot 0
    assert.equal(items[ITEM_OFF.FLAGS], CLIP_PATH_FLAG);

    // --- Instance buffer: transform matrix / origin from JS oracle. ---
    const jsMatrix = resolveTransformPercentMatrix(
      { matrix: [1, 0, 0, 1, 10, 5], pctW: [10, 5], pctH: [0, 0] },
      100,
      50,
    );
    assert.deepEqual(jsMatrix, [1, 0, 0, 1, 20, 10]);
    const jsOrigin = resolveTransformOriginPx({ x: '4px', y: '25%' }, [10, 20, 100, 50]);
    assert.deepEqual(jsOrigin, [4, 12.5]);
    assert.equal(e.air_render_instance_count(handle), 1);
    const instPtr = e.air_render_instances_ptr(handle);
    const inst = new Float32Array(e.memory.buffer, instPtr, INSTANCE_STRIDE_FLOATS).slice();
    assert.deepEqual(Array.from(inst.subarray(0, 4)), [10, 20, 100, 50]);
    assert.deepEqual(Array.from(inst.subarray(4, 8)), jsMatrix.slice(0, 4).map(Math.fround));
    assert.deepEqual(
      Array.from(inst.subarray(8, 12)),
      [jsMatrix[4], jsMatrix[5], jsOrigin[0], jsOrigin[1]].map(Math.fround),
    );
    assert.deepEqual(Array.from(inst.subarray(20, 24)), [2, 0, 0, CLIP_PATH_FLAG]);

    // --- Batch row: has_clip_path set. ---
    assert.equal(e.air_render_batch_count(handle), 1);
    const batchPtr = e.air_render_batches_ptr(handle);
    const batch = new Uint32Array(e.memory.buffer, batchPtr, 8).slice();
    assert.equal(batch[0], 0);
    assert.equal(batch[1], 1);
    assert.equal(batch[5], 1); // has_clip_path

    // --- Gradient table parity vs JS GradientTableBuilder (16-texel initial). ---
    const jsGradBuilder = createGradientTableBuilder();
    jsGradBuilder.begin();
    jsGradBuilder.addStops([
      { offset: 0, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ]);
    const jsGrad = jsGradBuilder.build();
    assert.equal(e.air_render_grad_table_present(handle), 1);
    assert.equal(e.air_render_grad_table_width(handle), jsGrad.width);
    assert.equal(e.air_render_grad_table_stop_count(handle), jsGrad.stopCount);
    assert.equal(e.air_render_grad_table_used_texels(handle), jsGrad.usedTexels);
    assert.equal(e.air_render_grad_table_version(handle), jsGrad.version);
    const gradLen = e.air_render_grad_table_len(handle);
    assert.equal(gradLen, jsGrad.data.length);
    const gradData = new Float32Array(e.memory.buffer, e.air_render_grad_table_ptr(handle), gradLen).slice();
    assert.deepEqual(Array.from(gradData), Array.from(jsGrad.data));

    // --- Clip table parity vs JS ClipShapeTableBuilder. ---
    const jsClipBuilder = new ClipShapeTableBuilder();
    const jsSlot = jsClipBuilder.addShape({
      type: 'polygon',
      fillRule: 'evenodd',
      points: [{ x: 30, y: 30 }, { x: 120, y: 30 }, { x: 70, y: 80 }],
    });
    assert.equal(jsSlot, 0);
    const jsClip = jsClipBuilder.build();
    assert.equal(e.air_render_clip_table_width(handle), jsClip.width);
    assert.equal(e.air_render_clip_table_height(handle), jsClip.height);
    const clipLen = e.air_render_clip_table_len(handle);
    assert.equal(clipLen, jsClip.width * jsClip.height * 4);
    const clipData = new Float32Array(e.memory.buffer, e.air_render_clip_table_ptr(handle), clipLen).slice();
    assert.deepEqual(
      Array.from(clipData),
      Array.from(jsClip.data.subarray(0, jsClip.width * jsClip.height * 4)),
    );

    // --- Draw map mirrors createDrawRenderPlan (identity over all items). ---
    const drawCount = e.air_render_draw_item_count(handle);
    assert.equal(drawCount, 1);
    const drawMap = new Uint32Array(
      e.memory.buffer,
      e.air_render_draw_items_ptr(handle),
      drawCount,
    ).slice();
    assert.deepEqual(Array.from(drawMap), [0]);

    // --- Negative parity: canonical + bad magic rejected, state kept. ---
    const canonicalWords = Uint32Array.from(bytesToWords(encodeUst1(fixtureDoc(), { canonical: true })));
    const canonicalPtr = stage(canonicalWords);
    assert.equal(
      e.air_render_set_side_tables(handle, canonicalPtr, canonicalWords.length),
      STATUS_PROTOCOL_ERROR,
    );
    assert.equal(readProtocolError(), 'ust1-canonical-stream');

    const badWords = Uint32Array.from(FIXTURE_WORDS);
    badWords[0] = 0;
    const badPtr = stage(badWords);
    assert.equal(e.air_render_set_side_tables(handle, badPtr, badWords.length), STATUS_PROTOCOL_ERROR);
    assert.equal(readProtocolError(), 'ust1-bad-magic');

    // Failed replacements are atomic: the fixture stream is still staged and
    // the build still produces the same item / clip table.
    assert.equal(e.air_render_build(handle), STATUS_OK);
    assert.equal(e.air_render_item_count(handle), 1);
    assert.equal(e.air_render_clip_table_len(handle), clipLen);
    assert.equal(e.air_render_session_free(handle), 1);
  },
);
