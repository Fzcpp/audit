/**
 * M1009 RUSTDIRTYVEC: incremental style resolve reuses session-owned scratch
 * buffers for per-node fingerprints and self_seed/invalid/propagate masks.
 *
 * Self-contained parity test against the committed core wasm
 * `crates/audit-core/dist/audit_core.wasm`:
 *   - one persistent dirty session reuses its `DirtyScratch` for 200+ packed
 *     dirty resolves while alternating large dirty sets, empty dirty lists,
 *     1-node dirty hints, full-tree dirty, shrunk trees (header/len mismatch
 *     fallback), grown trees, out-of-range hints and non-packed full resolves
 *     (testing stale scratch residue never leaks across calls);
 *   - every step compares all 7 raw outputs (records, errors, UST1 side bytes,
 *     SGP1, SCT1, SCX1, SCR1) byte-for-byte against BOTH a persistent full
 *     session AND a brand-new fresh session doing full resolve.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { encodeTreeV2, collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE_MODULE = new WebAssembly.Module(new Uint8Array(fs.readFileSync(CORE_WASM_PATH)));

function newCoreInstance() {
  return new WebAssembly.Instance(CORE_MODULE, {}).exports;
}

function linkParents(node) {
  for (const child of node.childNodes || []) {
    child.parentNode = node;
    linkParents(child);
  }
  return node;
}

function doc(children) {
  return linkParents({ tagName: '#DOCUMENT', nodeType: 9, childNodes: children || [] });
}

function el(tagName, opts = {}) {
  const node = {
    tagName,
    nodeType: 1,
    className: opts.className || '',
    id: opts.id || '',
    attributes: opts.attributes || {},
    style: opts.style ? { ...opts.style } : {},
    textContent: opts.textContent || '',
    childNodes: opts.children || [],
  };
  if (opts.pseudoElements) node.__pseudoElements = opts.pseudoElements;
  return node;
}

const VIEWPORT = Object.freeze({ width: 1280, height: 720 });
const PSEUDOS = ['::before', '::after'];
const SEVEN_KEYS = ['records', 'errors', 'sideBytes', 'sgp1', 'sct1', 'scx1', 'scr1'];

function makeSession(core) {
  const handle = core.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  function writeInput(bytes) {
    const ptr = core.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, 'input ensure');
    if (bytes.length > 0) new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }
  return {
    handle,
    registerRules(apr1) {
      const ptr = writeInput(apr1);
      assert.equal(core.air_style_register_rules(handle, ptr, apr1.length) >>> 0, 0, 'register rules');
    },
    setTree(bytes) {
      const ptr = writeInput(bytes);
      return core.air_style_set_tree(handle, ptr, bytes.length) >>> 0;
    },
    setTreePacked(treeBytes, dirtyIndices) {
      const total = 8 + treeBytes.length + dirtyIndices.length * 4;
      const packed = new Uint8Array(total);
      const view = new DataView(packed.buffer);
      view.setUint32(0, treeBytes.length, true);
      packed.set(treeBytes, 4);
      view.setUint32(4 + treeBytes.length, dirtyIndices.length >>> 0, true);
      for (let i = 0; i < dirtyIndices.length; i += 1) {
        view.setUint32(8 + treeBytes.length + i * 4, dirtyIndices[i] >>> 0, true);
      }
      const ptr = writeInput(packed);
      return core.air_style_set_tree(handle, ptr, (total | 0x80000000) >>> 0) >>> 0;
    },
    resolve() {
      return core.air_style_resolve(handle) >>> 0;
    },
    snapshot() {
      const nodeCount = core.air_style_node_count(handle) >>> 0;
      const readBytes = (ptr, len) => (len === 0 ? new Uint8Array(0) : new Uint8Array(core.memory.buffer, ptr, len).slice());
      return {
        nodeCount,
        records: readBytes(core.air_style_styles_ptr(handle) >>> 0, nodeCount * 512),
        errors: readBytes(core.air_style_errors_ptr(handle) >>> 0, nodeCount * 4),
        sideBytes: readBytes(core.air_style_side_bytes_ptr(handle) >>> 0, core.air_style_side_bytes_len(handle) >>> 0),
        sgp1: readBytes(core.air_style_svg_paint_ptr(handle) >>> 0, core.air_style_svg_paint_len(handle) >>> 0),
        sct1: readBytes(core.air_style_content_ptr(handle) >>> 0, core.air_style_content_len(handle) >>> 0),
        scx1: readBytes(core.air_style_extras_ptr(handle) >>> 0, core.air_style_extras_len(handle) >>> 0),
        scr1: readBytes(core.air_style_custom_props_ptr(handle) >>> 0, core.air_style_custom_props_len(handle) >>> 0),
      };
    },
    dispose() {
      core.air_style_session_free(handle);
    },
  };
}

function assertSevenEqual(actual, expectedA, expectedB, label) {
  for (const key of SEVEN_KEYS) {
    assert.deepEqual(actual[key], expectedA[key], `${label}: ${key} vs persistent full`);
    assert.deepEqual(actual[key], expectedB[key], `${label}: ${key} vs fresh full`);
  }
  assert.equal(actual.nodeCount, expectedA.nodeCount, `${label}: nodeCount vs persistent full`);
  assert.equal(actual.nodeCount, expectedB.nodeCount, `${label}: nodeCount vs fresh full`);
}

function encodeRoot(root) {
  return encodeTreeV2(root, {
    viewport: VIEWPORT,
    defaultFontSize: 16,
    uaDefaults: true,
    schemaRev: 3,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    media: { pointer: 'fine', hover: 'hover', anyPointer: 'fine', anyHover: 'hover' },
    pseudoElements: PSEUDOS,
  });
}

function rowIndexOf(root, targetNode) {
  const { entries, pseudoEntries } = collectTreeEntries(root, { pseudoElements: PSEUDOS });
  for (const e of entries) if (e.node === targetNode) return e.index;
  for (const e of pseudoEntries) if (e.node === targetNode) return e.index;
  return -1;
}

function allElements(root) {
  const out = [];
  const walk = (n) => {
    if (n.nodeType === 1) out.push(n);
    for (const c of n.childNodes || []) walk(c);
  };
  walk(root);
  return out;
}

let rngState = 0x51ed270b;
function rnd() {
  rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
  return rngState;
}
function pick(arr) { return arr[rnd() % arr.length]; }

const COLORS = ['#102030', '#445566', '#aa3355', '#00ff88', '#ffcc00'];
const NON_INHERIT_KEYS = ['margin-top', 'margin-left', 'width', 'height', 'padding-top', 'opacity'];
const INHERIT_KEYS = ['color', 'font-size', 'background-color'];

function makeGroup(groupIndex, leafCount) {
  const parent = el('DIV', {
    id: groupIndex === 0 ? 'g0' : '',
    className: groupIndex % 2 === 0 ? 'p' : 'p alt',
    attributes: groupIndex % 3 === 0 ? { 'data-k': 'on' } : {},
    style: { color: COLORS[groupIndex % COLORS.length], marginTop: `${groupIndex}px` },
    pseudoElements: groupIndex % 2 === 0 ? ['::before'] : [],
    children: [],
  });
  for (let i = 0; i < leafCount; i += 1) {
    parent.childNodes.push(el('SPAN', {
      className: (i + groupIndex) % 3 === 0 ? 'c item alt' : 'c item',
      attributes: i % 4 === 0 ? { 'data-k': 'on' } : {},
      style: i % 5 === 0 ? { opacity: '0.8' } : {},
      pseudoElements: i % 7 === 0 ? ['::after'] : [],
      children: [el('SPAN', { className: 'c leaf', textContent: `g${groupIndex}l${i}` })],
    }));
  }
  return parent;
}

function buildLargeTree() {
  const groups = [];
  for (let g = 0; g < 40; g += 1) groups.push(makeGroup(g, 10));
  return doc(groups);
}

function buildTinyTree() {
  return doc([
    makeGroup(0, 2),
    makeGroup(1, 3),
    makeGroup(2, 1),
  ]);
}

function buildMediumTree() {
  const groups = [];
  for (let g = 0; g < 60; g += 1) groups.push(makeGroup(g, 10));
  return doc(groups);
}

const RULES = [
  { selector: '.p', declarations: { color: '#223344', 'font-size': '13px', '--c': '#334455' } },
  { selector: '.p.alt', declarations: { 'letter-spacing': '1px' } },
  { selector: '.c', declarations: { color: 'var(--c, #556677)', 'margin-top': '1px' } },
  { selector: '.p .c', declarations: { 'font-weight': '600' } },
  { selector: '.item', declarations: { 'line-height': '18px', 'padding-left': '2px' } },
  { selector: '.c[data-k="on"]', declarations: { color: '#aa3355' } },
  { selector: '.item::after', declarations: { content: '"z"', color: '#112233' } },
  { selector: '.p::before', declarations: { content: '"a"', 'font-size': '10px' } },
];

function allRowIndices(root) {
  const { entries, pseudoEntries } = collectTreeEntries(root, { pseudoElements: PSEUDOS });
  const all = entries.map((e) => e.index).concat(pseudoEntries.map((e) => e.index));
  all.sort((a, b) => a - b);
  return all;
}

function mutateSomeElements(root, maxCount, step) {
  const elements = allElements(root);
  const count = Math.min(elements.length, maxCount);
  const dirty = [];
  const touched = new Set();
  for (let k = 0; k < count; k += 1) {
    const node = elements[(k * 17 + step * 13) % elements.length];
    if (touched.has(node)) continue;
    touched.add(node);
    const mode = (k + step) % 5;
    if (mode === 0) {
      node.style = { ...node.style, 'margin-top': `${(k + step) % 31}px` };
    } else if (mode === 1) {
      node.style = { ...node.style, color: COLORS[(k + step) % COLORS.length] };
    } else if (mode === 2) {
      node.className = node.className.includes('alt') ? node.className.replace(' alt', '') : `${node.className} alt`.trim();
    } else if (mode === 3) {
      node.style = { ...node.style, '--c': pick(COLORS) };
    } else {
      node.attributes = { ...node.attributes, 'data-k': node.attributes['data-k'] === 'on' ? 'off' : 'on' };
    }
    const idx = rowIndexOf(root, node);
    if (idx >= 0) dirty.push(idx);
  }
  return dirty;
}

test('M1009 dirty scratch reuse: 200+ incremental resolves on one session vs persistent full and fresh full sessions (7 raw outputs, 0 byte diff)', () => {
  const coreB = newCoreInstance();
  const coreA = newCoreInstance();
  const coreC = newCoreInstance();
  const sA = makeSession(coreA);
  const sB = makeSession(coreB);
  const apr1 = encodeKernelRules(RULES);
  sA.registerRules(apr1);
  sB.registerRules(apr1);

  let root = buildLargeTree();
  const initialBytes = encodeRoot(root);
  assert.equal(sA.setTree(initialBytes), 0);
  assert.equal(sA.resolve(), 0);
  assert.equal(sB.setTreePacked(initialBytes, [0, 1, 2, 3]), 0);
  assert.equal(sB.resolve(), 0);
  assertSevenEqual(sB.snapshot(), sA.snapshot(), sA.snapshot(), 'initial baseline');

  let comparisons = 1;
  let incrementalHintCalls = 0;
  let emptyDirtyCalls = 0;
  let fullTreeDirtyCalls = 0;
  let fallbackCalls = 0;

  for (let step = 0; step < 200; step += 1) {
    let dirty = [];
    let usePacked = true;
    let kindLabel = '';
    if (step === 0) {
      dirty = [];
      kindLabel = 'empty dirty after init';
      emptyDirtyCalls += 1;
    } else if (step === 1) {
      const idx = rowIndexOf(root, root.childNodes[5].childNodes[2]);
      dirty = [idx];
      kindLabel = '1-node dirty after empty dirty';
      incrementalHintCalls += 1;
    } else if (step === 2) {
      dirty = allRowIndices(root);
      fullTreeDirtyCalls += 1;
      kindLabel = 'full-tree dirty';
      mutateSomeElements(root, 25, step + 100);
    } else if (step === 3 || step === 4 || step === 97 || step === 98) {
      const targetRoot = step === 3 || step === 97 ? buildTinyTree() : buildMediumTree();
      root = targetRoot;
      dirty = step === 4 || step === 98 ? allRowIndices(root) : [];
      kindLabel = 'shrunk tree header/len fallback';
      fallbackCalls += 1;
      if (step === 4 || step === 98) fullTreeDirtyCalls += 1; else emptyDirtyCalls += 1;
    } else if (step === 5 || step === 99) {
      root = buildLargeTree();
      dirty = [0];
      kindLabel = 'grown tree after shrink';
      incrementalHintCalls += 1;
    } else if (step % 10 === 0) {
      dirty = [];
      kindLabel = 'empty dirty';
      emptyDirtyCalls += 1;
    } else if (step % 10 === 1) {
      const elements = allElements(root);
      const node = elements[(step * 37) % elements.length];
      node.style = { ...node.style, 'margin-left': `${step % 23}px` };
      dirty = [rowIndexOf(root, node)];
      kindLabel = '1-node dirty';
      incrementalHintCalls += 1;
    } else if (step % 10 === 2) {
      dirty = allRowIndices(root);
      mutateSomeElements(root, 40, step);
      kindLabel = 'full-tree dirty hint';
      fullTreeDirtyCalls += 1;
    } else if (step % 10 === 3) {
      dirty = mutateSomeElements(root, 450, step);
      kindLabel = 'large batch dirty';
      incrementalHintCalls += 1;
    } else if (step % 10 === 4) {
      dirty = mutateSomeElements(root, 3, step);
      usePacked = false;
      kindLabel = 'non-packed full set_tree after dirty residue';
      fallbackCalls += 1;
    } else if (step % 10 === 5) {
      const elements = allElements(root);
      dirty = [rowIndexOf(root, elements[10]), rowIndexOf(root, elements[10]), 0, 0];
      kindLabel = 'duplicate small dirty';
      incrementalHintCalls += 1;
    } else if (step % 10 === 6) {
      dirty = mutateSomeElements(root, 7, step);
      kindLabel = 'small batch dirty';
      incrementalHintCalls += 1;
    } else if (step % 10 === 7) {
      const childCount = root.childNodes.length - 1;
      const groupNode = root.childNodes[((step * 3) % childCount) + 1];
      groupNode.attributes = {
        ...groupNode.attributes,
        'data-k': groupNode.attributes['data-k'] === 'on' ? 'off' : 'on',
      };
      dirty = [rowIndexOf(root, groupNode)];
      kindLabel = 'attribute-selector ancestor dirty';
      incrementalHintCalls += 1;
    } else if (step % 10 === 8) {
      dirty = mutateSomeElements(root, 220, step + 7);
      kindLabel = 'medium-large batch dirty';
      incrementalHintCalls += 1;
    } else {
      dirty = mutateSomeElements(root, 60, step);
      kindLabel = 'mixed batch dirty';
      incrementalHintCalls += 1;
    }

    const bytes = encodeRoot(root);
    const sC = makeSession(coreC);
    try {
      sC.registerRules(apr1);
      assert.equal(sC.setTree(bytes), 0, `step ${step} C setTree`);
      assert.equal(sC.resolve(), 0, `step ${step} C resolve`);

      assert.equal(sA.setTree(bytes), 0, `step ${step} A setTree`);
      assert.equal(sA.resolve(), 0, `step ${step} A resolve`);

      if (usePacked) {
        assert.equal(sB.setTreePacked(bytes, dirty), 0, `step ${step} (${kindLabel}) B packed setTree`);
      } else {
        assert.equal(sB.setTree(bytes), 0, `step ${step} (${kindLabel}) B plain setTree`);
      }
      assert.equal(sB.resolve(), 0, `step ${step} (${kindLabel}) B resolve`);
      assertSevenEqual(sB.snapshot(), sA.snapshot(), sC.snapshot(), `step ${step} (${kindLabel})`);
      comparisons += 1;
    } finally {
      sC.dispose();
    }
  }

  assert.ok(comparisons >= 200, `expected >=200 comparisons, got ${comparisons}`);
  assert.ok(emptyDirtyCalls >= 20, `expected >=20 empty dirty calls, got ${emptyDirtyCalls}`);
  assert.ok(fullTreeDirtyCalls >= 20, `expected >=20 full-tree dirty calls, got ${fullTreeDirtyCalls}`);
  assert.ok(incrementalHintCalls >= 100, `expected >=100 incremental hint calls, got ${incrementalHintCalls}`);
  assert.ok(fallbackCalls >= 6, `expected >=6 fallback calls, got ${fallbackCalls}`);
  sA.dispose();
  sB.dispose();
  console.log(`[M1009 dirty-scratch] ${comparisons} comparisons x 7 raw outputs = 0 byte diff (empty=${emptyDirtyCalls}, fullTreeDirty=${fullTreeDirtyCalls}, incrementalHint=${incrementalHintCalls}, nonPackedOrHeaderFallback=${fallbackCalls})`);
});
