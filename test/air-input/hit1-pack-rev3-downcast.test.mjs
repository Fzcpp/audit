import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  HIT1_STYLE_STRIDE_U32,
  packHit1,
  readHitStyleExclusion,
} from '../../src/air-input/hit1-pack.mjs';
import {
  createHitCoreAdapter,
  HIT_CORE_ADAPTER_ERROR,
} from '../../src/air-input/hit-core-adapter.mjs';
import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { decodeStyleRecordV2Strict } from '../../src/air-contracts/style-record-v2.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices } from '../air-style-kernel/tree-encode.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const STATUS_OK = 0;
const STATUS_HIT1_BAD_ROW = 15;

function loadCore() {
  const bytes = readFileSync(CORE_WASM_URL);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes));
  return instance.exports;
}

function f32Bits(value) {
  const f = new Float32Array(1);
  f[0] = Math.fround(value);
  return new Uint32Array(f.buffer)[0];
}

function readF32(words, index) {
  const f = new Float32Array(1);
  new Uint32Array(f.buffer)[0] = words[index];
  return f[0];
}

function makeElement(styleRecordV2, rect) {
  const node = {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: [],
    _rect: rect,
  };
  if (styleRecordV2) node.styleRecordV2 = styleRecordV2;
  return node;
}

function makeDoc(children) {
  return { nodeType: 9, childNodes: children };
}

function layoutOf(node) {
  return node._rect || null;
}

function packDoc(docNode) {
  return packHit1(docNode, { getLayoutOf: layoutOf });
}

function styleRowAt(packed, styleIndex) {
  const styleOffset = packed.words[9];
  const base = styleOffset + styleIndex * HIT1_STYLE_STRIDE_U32;
  return packed.words.subarray(base, base + HIT1_STYLE_STRIDE_U32);
}

function stageHitScene(ex, words) {
  const ptr = ex.air_hit_input_ensure(words.length * 4);
  assert.notEqual(ptr, 0, 'air_hit_input_ensure must allocate staging');
  new Uint32Array(ex.memory.buffer, ptr, words.length).set(words);
  return ptr;
}

function hitAt(ex, handle, x, y, flags = 1) {
  const status = ex.air_hit_test(handle, x, y, flags);
  assert.equal(status, STATUS_OK, 'air_hit_test must succeed');
  const count = ex.air_hit_hit_count(handle);
  const ptr = ex.air_hit_hits_ptr(handle);
  const rows = count > 0 ? Array.from(new Uint32Array(ex.memory.buffer, ptr, count)) : [];
  return rows;
}

function buildApr1(rules) {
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
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

test('rev3 outline and rev2 mix-blend/outline rows downcast to rev1 and pass real dist-v5 hit kernel', () => {
  const ex = loadCore();
  assert.equal(ex.air_hit_abi_version(), 1);
  assert.equal(ex.air_core_abi_version(), 5);

  const rev3Row = new Uint32Array(128);
  rev3Row[0] = 3;
  rev3Row[1] = 2;
  rev3Row[2] = 2;
  rev3Row[4] = 1;
  rev3Row[83] = 1;
  rev3Row[84] = f32Bits(0.8);
  rev3Row[87] = 0;
  rev3Row[88] = 0;
  rev3Row[101] = f32Bits(6);
  rev3Row[102] = f32Bits(6);
  rev3Row[103] = f32Bits(6);
  rev3Row[104] = f32Bits(6);
  rev3Row[120] = 2;
  rev3Row[121] = 1;
  rev3Row[122] = 1;
  rev3Row[123] = f32Bits(4);
  rev3Row[124] = 7;
  rev3Row[125] = 0;
  rev3Row[126] = (4 << 15) | (1 << 19) | (1 << 20) | (1 << 11);
  rev3Row[127] = 0;

  const rev2Row = new Uint32Array(128);
  rev2Row[0] = 2;
  rev2Row[1] = 2;
  rev2Row[4] = 1;
  rev2Row[87] = 0;
  rev2Row[88] = 0;
  rev2Row[120] = 2;
  rev2Row[126] = 1 | (1 << 5) | (3 << 15) | (1 << 19);
  rev2Row[127] = 0;

  const snapshot3 = Array.from(rev3Row);
  const snapshot2 = Array.from(rev2Row);

  const first = makeElement(rev3Row, { x: 10, y: 10, width: 50, height: 50 });
  const second = makeElement(rev2Row, { x: 100, y: 10, width: 40, height: 40 });
  const d = makeDoc([first, second]);

  const packed = packDoc(d);
  assert.deepEqual(Array.from(rev3Row), snapshot3, 'rev3 input row must not be mutated');
  assert.deepEqual(Array.from(rev2Row), snapshot2, 'rev2 input row must not be mutated');

  const packedRow0 = styleRowAt(packed, 0);
  assert.equal(packedRow0[0], 1, 'rev3 row is downcast to schema rev 1');
  assert.equal(packedRow0[126], 0);
  assert.equal(packedRow0[127], 0);
  assert.equal(packedRow0[120], 2);
  assert.equal(packedRow0[121], 1);
  assert.equal(packedRow0[122], 1);
  assert.equal(packedRow0[123], f32Bits(4));
  assert.equal(packedRow0[124], 7);
  assert.equal(readF32(packedRow0, 101), 6);
  assert.equal(readF32(packedRow0, 84), Math.fround(0.8));
  for (let i = 1; i < 120; i += 1) {
    assert.equal(packedRow0[i], rev3Row[i], `word ${i} preserved`);
  }

  const packedRow1 = styleRowAt(packed, 1);
  assert.equal(packedRow1[0], 1);
  assert.equal(packedRow1[126], 0);
  assert.equal(packedRow1[127], 0);

  assert.deepEqual(readHitStyleExclusion(rev3Row), { displayNone: false, visibilityHidden: false });

  const handle = ex.air_hit_session_new();
  assert.notEqual(handle, 0);
  try {
    const ptr = stageHitScene(ex, packed.words);
    const setStatus = ex.air_hit_set_scene(handle, ptr, packed.words.length);
    assert.equal(setStatus, STATUS_OK, `air_hit_set_scene must return 0, got ${setStatus} (15 = HIT1_BAD_ROW)`);

    const insideFirst = hitAt(ex, handle, 20, 20, 0);
    assert.deepEqual(insideFirst, [packed.nodes.indexOf(first)]);
    const insideSecond = hitAt(ex, handle, 110, 20, 0);
    assert.deepEqual(insideSecond, [packed.nodes.indexOf(second)]);
    assert.deepEqual(hitAt(ex, handle, 75, 20, 0), [], 'gap between boxes misses');
    assert.deepEqual(hitAt(ex, handle, 5, 5, 0), [], 'outside misses');
  } finally {
    ex.air_hit_session_free(handle);
  }
});

test('end-to-end cascade on dist-v5 emits rev3 outline/background-clip and rev2 mix-blend rows that pack and hit', () => {
  const ex = loadCore();
  const styleAdapter = createStyleCoreAdapter({
    exports: ex,
    memory: ex.memory,
    capabilities: ex.air_core_capabilities(),
  });

  const rules = [
    { selector: '.outline', declarations: { outline: '2px solid red' } },
    { selector: '.blend', declarations: { 'mix-blend-mode': 'multiply', isolation: 'isolate' } },
    { selector: '.clip', declarations: { 'background-clip': 'text' } },
  ];
  const apr1 = buildApr1(rules);

  const cases = [
    { schemaRev: 3, cls: 'outline', rev: 3, expectedFlags: (4 << 15) | (1 << 19) },
    { schemaRev: 3, cls: 'clip', rev: 3, expectedFlags: 1 << 20 },
    { schemaRev: 2, cls: 'blend', rev: 2, expectedFlags: 1 | (1 << 5) },
  ];

  for (const item of cases) {
    const target = el('div', { className: item.cls });
    const other = el('div', { className: 'plain-other' });
    const root = doc([target, other]);
    const treeBytes = encodeTree(root, {
      viewport: { width: 800, height: 600 },
      schemaRev: item.schemaRev,
    });
    const out = styleAdapter.resolve({
      rules: apr1,
      tree: treeBytes,
      options: { allowNodeErrors: true },
    });
    assert.equal(out.status, 0);
    assert.deepEqual(out.nodeErrors, []);

    const entries = elementNodeIndices(root);
    const targetEntry = entries.find((e) => e.node === target);
    assert.ok(targetEntry, 'target element present in AST1 node order');
    const kernelRow = out.records[targetEntry.index];
    assert.equal(kernelRow[0], item.rev, `${item.cls} kernel emits rev${item.rev}`);
    assert.notEqual(kernelRow[126] & item.expectedFlags, 0, `${item.cls} extras flags set`);
    decodeStyleRecordV2Strict(kernelRow, {
      expectedTransformPctFlags: kernelRow[125],
      gradientRegistrySize: out.sideRowCounts ? out.sideRowCounts[0] : undefined,
    });

    target.nodeType = 1;
    other.nodeType = 1;
    target.styleRecordV2 = kernelRow;
    target._rect = { x: 10, y: 10, width: 50, height: 50 };
    other._rect = { x: 200, y: 10, width: 50, height: 50 };
    const docNode = { nodeType: 9, childNodes: [target, other] };

    const snapshot = Array.from(kernelRow);
    const packed = packDoc(docNode);
    assert.deepEqual(Array.from(kernelRow), snapshot, 'kernel row not mutated');

    const handle = ex.air_hit_session_new();
    try {
      const ptr = stageHitScene(ex, packed.words);
      assert.equal(ex.air_hit_set_scene(handle, ptr, packed.words.length), STATUS_OK);
      assert.deepEqual(hitAt(ex, handle, 20, 20, 0), [packed.nodes.indexOf(target)]);
      assert.deepEqual(hitAt(ex, handle, 220, 20, 0), [packed.nodes.indexOf(other)]);
      assert.deepEqual(hitAt(ex, handle, 150, 20, 0), []);
    } finally {
      ex.air_hit_session_free(handle);
    }

    const adapter = createHitCoreAdapter({
      core: { exports: ex, memory: ex.memory, capabilities: ex.air_core_capabilities() },
    });
    try {
      adapter.setScene(docNode, { getLayoutOf: layoutOf });
      const hit = adapter.hitTestDocument({
        doc: docNode,
        x: 20,
        y: 20,
        getLayoutOf: layoutOf,
      });
      assert.equal(hit ? hit.target : null, target);
    } finally {
      adapter.dispose();
    }
  }
});

test('invalid rev1 extension or non-finite radius fields still fail closed after downcast', () => {
  const ex = loadCore();
  const cases = [
    ['displayOverride > 21', (r) => { r[120] = 22; }],
    ['textOverflow > 2', (r) => { r[121] = 3; }],
    ['verticalAlign unit > 6', (r) => { r[122] = 7; }],
    ['verticalAlign unit 0 nonzero value', (r) => { r[122] = 0; r[123] = f32Bits(1); }],
    ['verticalAlign non-finite value', (r) => { r[122] = 1; r[123] = 0x7f800000; }],
    ['transformPctFlags outside mask', (r) => { r[125] = 0x10; }],
    ['non-finite radius', (r) => { r[101] = 0x7fc00000; }],
  ];
  for (const [label, mutate] of cases) {
    const row = new Uint32Array(128);
    row[0] = 3;
    row[1] = 2;
    row[126] = 4 << 15;
    mutate(row);
    const node = makeElement(row, { x: 10, y: 10, width: 50, height: 50 });
    const packed = packDoc(makeDoc([node]));
    const handle = ex.air_hit_session_new();
    try {
      const ptr = stageHitScene(ex, packed.words);
      const status = ex.air_hit_set_scene(handle, ptr, packed.words.length);
      assert.ok(status !== STATUS_OK, `${label} must not decode as OK`);
    } finally {
      ex.air_hit_session_free(handle);
    }
  }
});

test('unknown schema_rev 4 and 99 fail closed identically to base; rev0/rev1 stay byte-identical', () => {
  const ex = loadCore();

  for (const unknownRev of [4, 99]) {
    const row = new Uint32Array(128);
    row[0] = unknownRev;
    row[1] = 2;
    row[126] = 4 << 15;
    const snapshot = Array.from(row);
    const node = makeElement(row, { x: 10, y: 10, width: 50, height: 50 });
    const d = makeDoc([node]);
    const packed = packDoc(d);
    assert.deepEqual(Array.from(row), snapshot, `rev${unknownRev} input not mutated`);
    const packedStyle = styleRowAt(packed, 0);
    assert.equal(packedStyle[0], unknownRev, `rev${unknownRev} must not be downcast`);
    assert.equal(packedStyle[126], row[126], 'word 126 left verbatim for unknown rev');

    const handle = ex.air_hit_session_new();
    try {
      const ptr = stageHitScene(ex, packed.words);
      const status = ex.air_hit_set_scene(handle, ptr, packed.words.length);
      assert.equal(status, STATUS_HIT1_BAD_ROW, `kernel returns STATUS_HIT1_BAD_ROW (15) for rev${unknownRev}`);

      const adapter = createHitCoreAdapter({
        core: { exports: ex, memory: ex.memory, capabilities: ex.air_core_capabilities() },
      });
      try {
        assert.throws(
          () => adapter.setScene(d, { getLayoutOf: layoutOf }),
          (err) => err.code === HIT_CORE_ADAPTER_ERROR.SCENE_REJECTED
            && err.status === STATUS_HIT1_BAD_ROW,
        );
      } finally {
        adapter.dispose();
      }
    } finally {
      ex.air_hit_session_free(handle);
    }
  }

  const rev0 = new Uint32Array(128);
  rev0[1] = 2;
  rev0[2] = 1;
  rev0[4] = 1;
  rev0[5] = 2;
  rev0[6] = 1;
  rev0[81] = 1;
  rev0[82] = 3;
  rev0[83] = 1;
  rev0[84] = f32Bits(0.75);
  rev0[87] = 0;
  rev0[88] = 0;
  rev0[101] = f32Bits(5);

  const rev1 = new Uint32Array(rev0);
  rev1[0] = 1;
  rev1[120] = 4;
  rev1[121] = 2;
  rev1[122] = 1;
  rev1[123] = f32Bits(3);
  rev1[124] = 12;
  rev1[125] = 5;

  const a = makeElement(rev0, { x: 10, y: 10, width: 50, height: 50 });
  const b = makeElement(rev1, { x: 100, y: 10, width: 40, height: 30 });
  const c = {
    nodeType: 1,
    tagName: 'SPAN',
    childNodes: [],
    style: { display: 'inline-block', opacity: 0.5, zIndex: 2 },
    _rect: { x: 200, y: 10, width: 20, height: 20 },
  };
  const packed = packDoc(makeDoc([a, b, c]));
  assert.equal(packed.fingerprint, '496:b01e4f3:7233fb53');
  assert.deepEqual(Array.from(styleRowAt(packed, 0)), Array.from(rev0));
  assert.deepEqual(Array.from(styleRowAt(packed, 1)), Array.from(rev1));
});
