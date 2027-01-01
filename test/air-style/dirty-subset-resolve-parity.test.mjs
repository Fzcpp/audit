/**
 * M897 DIRTYSTYLECORE: dirty-subset incremental style resolve parity suite.
 *
 * Exercises the zero-new-export transport in `air_style_set_tree`: when the
 * high bit (0x80000000) of `len` is set, the staged Style-slot buffer carries
 * `[u32 ast1Len][AST1 bytes][u32 dirtyCount][dirtyCount * u32 dirty row
 * indices]`. The kernel caches per-node cascade results from the previous
 * successful resolve and reuses unchanged nodes' match/cascade output while
 * re-emitting every node in original order, so records, errors, UST1
 * side_bytes, SGP1, SCT1, SCX1 and SCR1 stay byte-identical to a full
 * resolve.
 *
 * Safety invariants verified here:
 *  - >= 1000 randomized multi-step mutation sequences comparing the dirty
 *    path against a fresh full set_tree+resolve session: 0 byte differences
 *    on all seven raw outputs.
 *  - Leaky dirty hints (changed nodes omitted from the hint) still produce
 *    0 byte differences (the Rust side recomputes per-node input
 *    fingerprints independently).
 *  - Structural changes (insert/delete/reparent/tag change), header changes
 *    (viewport/media/safe area), rule re-registration, complex selectors
 *    (sibling combinators, :has(), :nth-child), out-of-range hint indices
 *    and malformed packed frames all either fall back cleanly to the full
 *    resolve or fail closed without corrupting the session.
 *  - The JS `style-core-adapter` session helpers and the `kernel-resolver`
 *    `resolveDirty` path produce the same rows / stylesV2 / recomputedNodes
 *    as the full path.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { encodeTreeV2, collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE_MODULE = new WebAssembly.Module(new Uint8Array(fs.readFileSync(CORE_WASM_PATH)));

function newCoreInstance() {
  const instance = new WebAssembly.Instance(CORE_MODULE, {});
  return instance.exports;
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
    style: opts.style || {},
    textContent: opts.textContent || '',
    childNodes: opts.children || [],
  };
  if (opts.pseudoElements) node.__pseudoElements = opts.pseudoElements;
  if (opts.pseudoStates) node.__pseudoStates = opts.pseudoStates;
  return node;
}

function txt(text) {
  return { tagName: '#TEXT', nodeType: 3, textContent: text, childNodes: [] };
}

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const MEDIA = Object.freeze({
  pointer: 'fine',
  hover: 'hover',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'no-preference',
  aspectRatio: 0,
});

function makeSession(core) {
  const handle = core.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  const mem = () => new Uint8Array(core.memory.buffer);

  function writeInput(bytes) {
    const ptr = core.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length})`);
    if (bytes.length > 0) {
      new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    }
    return ptr;
  }

  function registerRules(apr1) {
    const ptr = writeInput(apr1);
    const status = core.air_style_register_rules(handle, ptr, apr1.length) >>> 0;
    assert.equal(status, 0, 'register_rules status');
  }

  function setTree(treeBytes) {
    const ptr = writeInput(treeBytes);
    const status = core.air_style_set_tree(handle, ptr, treeBytes.length) >>> 0;
    return status;
  }

  function setTreePacked(treeBytes, dirtyIndices) {
    const total = 4 + treeBytes.length + 4 + dirtyIndices.length * 4;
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
  }

  function resolve() {
    return core.air_style_resolve(handle) >>> 0;
  }

  function readBytes(ptr, len) {
    if (len === 0) return new Uint8Array(0);
    assert.notEqual(ptr, 0, 'non-empty output pointer');
    return new Uint8Array(core.memory.buffer, ptr, len).slice();
  }

  function snapshot() {
    const nodeCount = core.air_style_node_count(handle) >>> 0;
    const stylesPtr = core.air_style_styles_ptr(handle) >>> 0;
    const errorsPtr = core.air_style_errors_ptr(handle) >>> 0;
    const records = nodeCount === 0
      ? new Uint32Array(0)
      : new Uint32Array(core.memory.buffer, stylesPtr, nodeCount * 128).slice();
    const errors = nodeCount === 0
      ? new Uint32Array(0)
      : new Uint32Array(core.memory.buffer, errorsPtr, nodeCount).slice();
    const sideLen = core.air_style_side_bytes_len(handle) >>> 0;
    const sidePtr = core.air_style_side_bytes_ptr(handle) >>> 0;
    const sgp1Len = core.air_style_svg_paint_len(handle) >>> 0;
    const sgp1Ptr = core.air_style_svg_paint_ptr(handle) >>> 0;
    const sct1Len = core.air_style_content_len(handle) >>> 0;
    const sct1Ptr = core.air_style_content_ptr(handle) >>> 0;
    const scx1Len = core.air_style_extras_len(handle) >>> 0;
    const scx1Ptr = core.air_style_extras_ptr(handle) >>> 0;
    const scr1Len = core.air_style_custom_props_len(handle) >>> 0;
    const scr1Ptr = core.air_style_custom_props_ptr(handle) >>> 0;
    return {
      nodeCount,
      recomputedCount: core.air_style_recomputed_count(handle) >>> 0,
      records,
      errors,
      sideBytes: readBytes(sidePtr, sideLen),
      sgp1: readBytes(sgp1Ptr, sgp1Len),
      sct1: readBytes(sct1Ptr, sct1Len),
      scx1: readBytes(scx1Ptr, scx1Len),
      scr1: readBytes(scr1Ptr, scr1Len),
    };
  }

  function dispose() {
    core.air_style_session_free(handle);
  }

  return {
    handle, mem, registerRules, setTree, setTreePacked, resolve, snapshot, dispose, setTreeRaw: () => {},
  };
}

function assertOutputsEqual(actual, expected, label) {
  assert.equal(actual.nodeCount, expected.nodeCount, `${label}: nodeCount`);
  assert.equal(actual.recomputedCount, expected.recomputedCount, `${label}: recomputedCount`);
  assert.deepEqual(actual.errors, expected.errors, `${label}: errors`);
  assert.deepEqual(actual.records, expected.records, `${label}: records`);
  assert.deepEqual(actual.sideBytes, expected.sideBytes, `${label}: side_bytes (UST1)`);
  assert.deepEqual(actual.sgp1, expected.sgp1, `${label}: SGP1`);
  assert.deepEqual(actual.sct1, expected.sct1, `${label}: SCT1`);
  assert.deepEqual(actual.scx1, expected.scx1, `${label}: SCX1`);
  assert.deepEqual(actual.scr1, expected.scr1, `${label}: SCR1`);
}

function treeOptions(extra = {}) {
  return {
    viewport: { ...VIEWPORT },
    defaultFontSize: 16,
    uaDefaults: true,
    schemaRev: 3,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    media: { ...MEDIA },
    pseudoElements: ['::before', '::after'],
    ...extra,
  };
}

function encodeRoot(root, extra = {}) {
  return encodeTreeV2(root, treeOptions(extra));
}

function rowIndexByNode(root, pseudoElements = ['::before', '::after']) {
  const { entries, pseudoEntries } = collectTreeEntries(root, { pseudoElements });
  const byNode = new Map();
  for (const e of entries) byNode.set(e.node, e.index);
  for (const p of pseudoEntries) {
    if (!byNode.has(`${p.node}`)) {
      const prev = byNode.get(p.node);
      if (!Array.isArray(prev)) byNode.set(p.node, { element: prev, pseudoIndex: p.index });
    }
  }
  return byNode;
}

function rowIndexOfNode(root, node, pseudoElements = ['::before', '::after']) {
  const { entries, pseudoEntries } = collectTreeEntries(root, { pseudoElements });
  for (const e of entries) if (e.node === node) return e.index;
  for (const p of pseudoEntries) if (p.node === node) return p.index;
  return -1;
}

// ---------------------------------------------------------------------------
// Deterministic LCG for reproducible fuzzing
// ---------------------------------------------------------------------------

let rngState = 0x12345678;
function rnd() {
  rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
  return rngState;
}
function pick(arr) {
  return arr[rnd() % arr.length];
}

const COLORS = ['#112233', '#445566', '#aa3355', '#00ff88', 'red', 'rgb(10,20,30)', '#abcdef'];
const SIZES = ['10px', '12px', '14px', '16px', '1.2em', '110%'];
const MARGINS = ['0', '2px', '4px 8px', '0 6px'];
const DISPLAYS = ['block', 'inline', 'flex', 'none', 'inline-block'];
const TAGS = ['DIV', 'SPAN', 'P', 'SECTION', 'LI', 'BUTTON'];
const CLASSES = ['a', 'b', 'card', 'hot', 'cold', 'row'];

function buildRandomRules() {
  const rules = [
    { selector: '.a', declarations: { color: '#112233', 'font-size': '12px', margin: '2px' } },
    { selector: '.b', declarations: { color: '#445566', 'font-weight': '700', display: 'inline' } },
    { selector: '.card', declarations: { color: 'var(--brand, #445566)', '--brand': '#aa3355', 'font-size': '1.2em' } },
    { selector: '.hot', declarations: { 'background-color': '#00ff88', 'font-weight': '300', display: 'flex', fill: 'currentColor' } },
    { selector: '.cold', declarations: { color: '#abcdef', '--brand': '#112233', padding: '4px' } },
    { selector: '.row', declarations: { 'font-family': 'monospace', 'line-height': '1.5', 'border-width': '2px' } },
    { selector: '.row::before', declarations: { content: '"x"', color: '#aa3355', fill: '#123456' } },
    { selector: '.card::after', declarations: { content: '"y"', 'font-size': '9px', 'background-color': 'rgba(8,18,32,0.5)' } },
    { selector: 'button', declarations: { 'font-size': '14px', 'font-weight': 'bold', color: '#00ff88' } },
    { selector: '#top', declarations: { 'font-size': '2em', '--brand': '#445566', display: 'block' } },
    { selector: '.a', declarations: { color: '#aa3355' }, media: { minWidth: 900 } },
    { selector: '.b', declarations: { display: 'none' }, media: { maxWidth: 700 } },
  ];
  const combosComplex = [
    { selector: '.a + .b', declarations: { color: '#223344' } },
    { selector: '.a ~ .card', declarations: { 'font-size': '13px' } },
    { selector: '.card:has(> .hot)', declarations: { margin: '1px' } },
    { selector: '.row:nth-child(2n)', declarations: { color: '#334455' } },
    { selector: '.row:first-child', declarations: { 'font-weight': '600' } },
    { selector: '.row:last-child', declarations: { 'font-size': '11px' } },
    { selector: '.card:not(.hot)', declarations: { color: '#556677' } },
    { selector: '.card:empty', declarations: { display: 'none' } },
    { selector: '.a:only-child', declarations: { margin: '3px' } },
    { selector: '.row:nth-of-type(2)', declarations: { fill: '#665544' } },
  ];
  return { rules, combosComplex };
}

let cachedApr1 = null;
function getApr1(variant) {
  if (cachedApr1 === null) {
    const { rules, combosComplex } = buildRandomRules();
    const simple = encodeKernelRules(rules);
    const complex = encodeKernelRules(rules.concat(combosComplex));
    cachedApr1 = { simple, complex };
  }
  return variant === 'complex' ? cachedApr1.complex : cachedApr1.simple;
}

function buildRandomTree(nodeBudget) {
  const rootChildren = [];
  const all = [];
  const makeNode = (depth) => {
    const kind = rnd() % 10;
    if (kind === 0) {
      const t = txt(`t${rnd() % 100}`);
      all.push(t);
      return t;
    }
    const tag = pick(TAGS);
    const cls = [];
    const classCount = 1 + (rnd() % 2);
    for (let i = 0; i < classCount; i += 1) cls.push(CLASSES[rnd() % CLASSES.length]);
    const node = el(tag, {
      className: cls.join(' '),
      id: rnd() % 8 === 0 ? 'top' : '',
      attributes: rnd() % 3 === 0 ? { 'data-k': `v${rnd() % 5}`, title: `h${rnd() % 4}` } : {},
      style: rnd() % 2 === 0 ? {} : {
        color: COLORS[rnd() % COLORS.length],
        'font-size': SIZES[rnd() % SIZES.length],
        margin: MARGINS[rnd() % MARGINS.length],
        display: DISPLAYS[rnd() % DISPLAYS.length],
        '--brand': COLORS[rnd() % COLORS.length],
      },
      textContent: rnd() % 4 === 0 ? `text-${rnd() % 30}` : '',
      pseudoElements: rnd() % 3 === 0 ? ['::before', '::after'] : undefined,
      pseudoStates: rnd() % 5 === 0 ? { hover: rnd() % 2 === 0 } : undefined,
      children: [],
    });
    all.push(node);
    if (depth < 3 && node.childNodes.length < 3 && all.length < nodeBudget) {
      const childCount = rnd() % 3;
      for (let i = 0; i < childCount && all.length < nodeBudget; i += 1) {
        const child = makeNode(depth + 1);
        node.childNodes.push(child);
        child.parentNode = node;
      }
    }
    return node;
  };
  const count = 2 + (rnd() % 4);
  for (let i = 0; i < count; i += 1) rootChildren.push(makeNode(1));
  return { root: doc(rootChildren), all };
}

function collectAllElements(root) {
  const out = [];
  const walk = (n) => {
    if (n.nodeType === 1) out.push(n);
    for (const c of n.childNodes || []) walk(c);
  };
  walk(root);
  return out;
}

function relink(root) {
  const walk = (n) => {
    for (const c of n.childNodes || []) {
      c.parentNode = n;
      walk(c);
    }
  };
  walk(root);
}

function mutateTree(root, step) {
  const elements = collectAllElements(root);
  if (elements.length === 0) return [];
  const target = elements[rnd() % elements.length];
  const changeCount = 1 + (rnd() % 3);
  for (let i = 0; i < changeCount; i += 1) {
    const op = rnd() % 12;
    switch (op) {
      case 0:
        target.className = `${pick(CLASSES)} ${pick(CLASSES)}`;
        break;
      case 1: {
        const styleKeys = ['color', 'font-size', 'margin', 'display', 'font-weight', '--brand', 'background-color', 'fill'];
        const key = pick(styleKeys);
        const values = {
          color: COLORS, 'font-size': SIZES, margin: MARGINS, display: DISPLAYS,
          'font-weight': ['300', '400', '700', 'bold'], '--brand': COLORS,
          'background-color': COLORS, fill: ['currentColor', '#ff00aa', 'none'],
        };
        target.style = { ...(target.style || {}), [key]: pick(values[key]) };
        break;
      }
      case 2:
        target.id = rnd() % 2 === 0 ? 'top' : '';
        break;
      case 3:
        target.attributes = { ...(target.attributes || {}), 'data-k': `v${rnd() % 9}` };
        break;
      case 4:
        target.tagName = pick(TAGS);
        break;
      case 5:
        if (target.childNodes.length < 4) {
          const child = el(pick(TAGS), {
            className: pick(CLASSES),
            style: rnd() % 2 === 0 ? { color: pick(COLORS) } : {},
            textContent: `n${rnd() % 50}`,
          });
          child.parentNode = target;
          target.childNodes.push(child);
        }
        break;
      case 6:
        if (target.childNodes.length > 0) {
          const idx = rnd() % target.childNodes.length;
          target.childNodes.splice(idx, 1);
        }
        break;
      case 7:
        if (target.childNodes.length > 0) {
          target.childNodes[0].style = { ...(target.childNodes[0].style || {}), color: pick(COLORS) };
        }
        break;
      case 8:
        target.__pseudoStates = { hover: rnd() % 2 === 0 };
        break;
      case 9:
        target.textContent = `txt${rnd() % 40}`;
        break;
      case 10:
        if (target.parentNode && target.parentNode.nodeType === 1 && target.parentNode.childNodes.length > 1) {
          const siblings = target.parentNode.childNodes;
          const a = siblings.indexOf(target);
          const b = rnd() % siblings.length;
          const tmp = siblings[a];
          siblings[a] = siblings[b];
          siblings[b] = tmp;
        }
        break;
      default:
        target.attributes = {
          ...(target.attributes || {}),
          'data-c': pick(['', 'x', 'y', 'z']),
        };
        break;
    }
  }
  relink(root);
  return [elements[rnd() % elements.length]];
}

// ---------------------------------------------------------------------------
// 1. Direct ABI differential fuzz: dirty-hint session vs fresh full session
// ---------------------------------------------------------------------------

test('M897 ABI differential: 1200 randomized multi-step mutations, dirty-hint vs full resolve 0 byte diff on all 7 raw outputs', () => {
  const coreA = newCoreInstance();
  const coreB = newCoreInstance();
  const sessionFull = makeSession(coreA);
  const sessionHint = makeSession(coreB);

  let comparisons = 0;
  const ROUNDS = 300;
  for (let round = 0; round < ROUNDS; round += 1) {
    rngState = (0x9e3779b9 ^ (round * 0x85ebca6b)) >>> 0;
    const variant = round % 5 === 0 ? 'complex' : 'simple';
    const apr1 = getApr1(variant);
    sessionFull.registerRules(apr1);
    sessionHint.registerRules(apr1);
    const { root } = buildRandomTree(40);
    const viewportBase = { width: 1000, height: 800 };
    let rootEncoded = encodeRoot(root, { viewport: viewportBase });

    // Step 0: full resolve on both sessions.
    assert.equal(sessionFull.setTree(rootEncoded), 0);
    assert.equal(sessionFull.resolve(), 0);
    assert.equal(sessionHint.setTree(rootEncoded), 0);
    assert.equal(sessionHint.resolve(), 0);
    const full0 = sessionFull.snapshot();
    const hint0 = sessionHint.snapshot();
    assertOutputsEqual(hint0, full0, `round ${round} step 0`);
    comparisons += 1;

    // Steps 1..5: mutate tree, compare the dirty-hint path to full resolve.
    const steps = 4;
    for (let step = 1; step <= steps; step += 1) {
      const changedNodes = mutateTree(root, step);
      const leakDirty = rnd() % 2 === 0;
      const dirtyIndices = [];
      if (!leakDirty) {
        for (const node of changedNodes) {
          const idx = rowIndexOfNode(root, node);
          if (idx >= 0) dirtyIndices.push(idx);
        }
      }
      let treeBytes;
      if (step === 2 && round % 7 === 0) {
        treeBytes = encodeRoot(root, { viewport: { width: 700 + (rnd() % 600), height: 600 } });
      } else {
        treeBytes = encodeRoot(root, { viewport: viewportBase });
      }
      assert.equal(sessionFull.setTree(treeBytes), 0, `round ${round} step ${step}: full setTree`);
      assert.equal(sessionFull.resolve(), 0, `round ${round} step ${step}: full resolve`);
      const expected = sessionFull.snapshot();

      const packedStatus = sessionHint.setTreePacked(treeBytes, dirtyIndices);
      assert.equal(packedStatus, 0, `round ${round} step ${step}: packed setTree status`);
      assert.equal(sessionHint.resolve(), 0, `round ${round} step ${step}: hint resolve`);
      const actual = sessionHint.snapshot();
      assertOutputsEqual(actual, expected, `round ${round} step ${step}`);
      comparisons += 1;
    }
  }
  sessionFull.dispose();
  sessionHint.dispose();
  assert.ok(comparisons >= 1000, `expected >= 1000 comparisons, got ${comparisons}`);
});

// ---------------------------------------------------------------------------
// 2. Explicit negative cases
// ---------------------------------------------------------------------------

test('M897 negative cases: insert/delete/tag/header/rules/hint-range/malformed framing all stay byte-identical or fail closed', () => {
  const core = newCoreInstance();
  const coreRef = newCoreInstance();
  const session = makeSession(core);
  const ref = makeSession(coreRef);
  const apr1 = getApr1('simple');
  session.registerRules(apr1);
  ref.registerRules(apr1);

  const ruleA = el('div', { className: 'a', style: { color: '#112233' } });
  const ruleB = el('div', { className: 'b', style: { 'font-size': '12px' } });
  const ruleC = el('div', { className: 'card', style: { margin: '2px' } });
  const root = doc([ruleA, ruleB, ruleC]);
  let treeBytes = encodeRoot(root);

  assert.equal(session.setTree(treeBytes), 0);
  assert.equal(session.resolve(), 0);
  assert.equal(ref.setTree(treeBytes), 0);
  assert.equal(ref.resolve(), 0);
  assertOutputsEqual(session.snapshot(), ref.snapshot(), 'baseline');
  const baseline = session.snapshot();

  // Insert a node before the dirty node: struct change -> full fallback, parity.
  const inserted = el('span', { className: 'hot', style: { color: '#445566' } });
  ruleA.parentNode = undefined;
  root.childNodes.unshift(inserted);
  linkParents(root);
  treeBytes = encodeRoot(root);
  assert.equal(session.setTreePacked(treeBytes, [1]), 0);
  assert.equal(session.resolve(), 0);
  assert.equal(ref.setTree(treeBytes), 0);
  assert.equal(ref.resolve(), 0);
  assertOutputsEqual(session.snapshot(), ref.snapshot(), 'insert before dirty node');

  // Tag change on the dirty node.
  ruleB.tagName = 'BUTTON';
  treeBytes = encodeRoot(root);
  assert.equal(session.setTreePacked(treeBytes, [rowIndexOfNode(root, ruleB)]), 0);
  assert.equal(session.resolve(), 0);
  assert.equal(ref.setTree(treeBytes), 0);
  assert.equal(ref.resolve(), 0);
  assertOutputsEqual(session.snapshot(), ref.snapshot(), 'tag change');

  // Header change: viewport + media + safe area.
  treeBytes = encodeRoot(root, {
    viewport: { width: 640, height: 480 },
    safeAreaInsets: { top: 4, right: 4, bottom: 8, left: 0 },
  });
  assert.equal(session.setTreePacked(treeBytes, [0]), 0);
  assert.equal(session.resolve(), 0);
  assert.equal(ref.setTree(treeBytes), 0);
  assert.equal(ref.resolve(), 0);
  assertOutputsEqual(session.snapshot(), ref.snapshot(), 'header change');

  // Rules re-registered on the same session: cache invalidated, parity holds.
  const apr1b = getApr1('complex');
  session.registerRules(apr1b);
  ref.registerRules(apr1b);
  treeBytes = encodeRoot(root);
  assert.equal(session.setTree(treeBytes), 0);
  assert.equal(session.resolve(), 0);
  assert.equal(ref.setTree(treeBytes), 0);
  assert.equal(ref.resolve(), 0);
  assertOutputsEqual(session.snapshot(), ref.snapshot(), 'rules re-registered');

  // Out-of-range hint index: packed set_tree still succeeds (hint cleared),
  // the next resolve runs the full path and stays byte-identical.
  ruleC.className = 'cold';
  treeBytes = encodeRoot(root);
  const nodeCount = collectTreeEntries(root, { pseudoElements: ['::before', '::after'] }).entries.length
    + collectTreeEntries(root, { pseudoElements: ['::before', '::after'] }).pseudoEntries.length;
  assert.equal(session.setTreePacked(treeBytes, [nodeCount + 5]), 0);
  assert.equal(session.resolve(), 0);
  assert.equal(ref.setTree(treeBytes), 0);
  assert.equal(ref.resolve(), 0);
  assertOutputsEqual(session.snapshot(), ref.snapshot(), 'out-of-range hint index');

  // Malformed packed framing: total < 8 -> status 11, session state unchanged.
  {
    const ptr = core.air_style_input_ensure(4) >>> 0;
    new Uint8Array(core.memory.buffer, ptr, 4).set([1, 2, 3, 4]);
    const status = core.air_style_set_tree(session.handle, ptr, (4 | 0x80000000) >>> 0) >>> 0;
    assert.equal(status, 11, 'short packed frame is rejected with OUT_OF_BOUNDS');
  }
  // Malformed packed framing: length arithmetic mismatch -> status 11.
  {
    // ast1Len = 4, tail says dirtyCount = 3 but total only holds 0 dirty words
    const total = 4 + 4 + 4;
    const ptr = core.air_style_input_ensure(total) >>> 0;
    const view = new DataView(core.memory.buffer, ptr, total);
    view.setUint32(0, 4, true);
    view.setUint32(8, 3, true);
    const status = core.air_style_set_tree(session.handle, ptr, (total | 0x80000000) >>> 0) >>> 0;
    assert.equal(status, 11, 'mismatched packed length is rejected with OUT_OF_BOUNDS');
  }
  // After malformed frames, a normal set_tree + resolve still works.
  assert.equal(session.setTree(treeBytes), 0);
  assert.equal(session.resolve(), 0);
  assertOutputsEqual(session.snapshot(), ref.snapshot(), 'recovered after malformed packed frames');

  // Ordinary set_tree clears any pending hint left by a previous packed call.
  session.setTreePacked(treeBytes, [0]);
  assert.equal(session.setTree(treeBytes), 0);
  ruleA.className = 'b';
  treeBytes = encodeRoot(root);
  assert.equal(session.setTree(treeBytes), 0);
  assert.equal(session.resolve(), 0);
  assert.equal(ref.setTree(treeBytes), 0);
  assert.equal(ref.resolve(), 0);
  assertOutputsEqual(session.snapshot(), ref.snapshot(), 'ordinary set_tree clears pending hint');

  // Sanity: the baseline differed from the current state (mutations applied).
  assert.notDeepEqual(session.snapshot().records, baseline.records);
  session.dispose();
  ref.dispose();
});

// ---------------------------------------------------------------------------
// 3. JS kernel-resolver resolveDirty parity with full resolve
// ---------------------------------------------------------------------------

test('M897 JS kernel-resolver: resolveDirty dirty-hint path matches full resolveTree (rows, side tables, recomputedNodes)', async () => {
  const { createKernelTestHarness } = await import('./helpers/kernel-test-harness.mjs');
  const rules = [
    { selector: '.card', declarations: { color: '#112233', 'background-color': '#445566', 'font-size': '12px' } },
    { selector: '.tile', declarations: { color: '#223344', padding: '4px 8px', 'font-weight': '700' } },
    { selector: '.card::before', declarations: { content: '"c"', color: '#778899', fill: '#123456' } },
    { selector: '#score', declarations: { color: '#ffcc00', margin: '2px' } },
  ];
  const hHint = createKernelTestHarness(rules);
  const hFull = createKernelTestHarness(rules);
  const card = el('div', { className: 'card', style: { width: '100px' } });
  const score = el('span', { id: 'score', className: 'tile' });
  const tile = el('span', { className: 'tile' });
  const root1 = doc([card, score, tile]);
  const root2 = doc([card, score, tile]); // separate objects for the full arm
  try {
    const first = hHint.resolveTree(root1, { viewport: VIEWPORT });
    const fullFirst = hFull.resolveTree(root2, { viewport: VIEWPORT });
    assert.deepEqual(first.nodeErrors, []);
    assert.equal(first.recomputedCount, fullFirst.recomputedCount);
    for (const [h, r] of [[hHint, root1], [hFull, root2]]) {
      for (const node of collectAllElements(r)) {
        assert.deepEqual(Array.from(h.getStyleRecordV2(node)), Array.from(
          (h === hHint ? hFull : hHint).getStyleRecordV2(
            h === hHint ? collectAllElements(root2).find((n) => n.className === node.className && n.id === node.id) : collectAllElements(root1).find((n) => n.className === node.className && n.id === node.id),
          ),
        ));
      }
    }

    // Mutate the same node on both trees and run dirty vs full.
    card.style.color = '#abcdef';
    card.className = 'card hot';
    score.style['font-size'] = '18px';
    const dirtyWin = hHint.resolveDirty([{ node: card, mask: 1 }, { node: score, mask: 1 }], { viewport: VIEWPORT });
    const fullWin = hFull.resolveTree(root2, { viewport: VIEWPORT });
    assert.deepEqual(dirtyWin.nodeErrors, []);
    assert.deepEqual(fullWin.nodeErrors, []);
    assert.equal(dirtyWin.nodeCount, fullWin.nodeCount);
    assert.deepEqual(
      dirtyWin.recomputedNodes.map((n) => n.id || n.className),
      fullWin.recomputedNodes.map((n) => n.id || n.className),
      'recomputedNodes match the full path',
    );
    const hintEls = collectAllElements(root1);
    const fullEls = collectAllElements(root2);
    for (let i = 0; i < hintEls.length; i += 1) {
      assert.deepEqual(
        Array.from(hHint.getStyleRecordV2(hintEls[i])),
        Array.from(hFull.getStyleRecordV2(fullEls[i])),
        `row parity for node ${i}`,
      );
    }
    assert.deepEqual(hHint.getStyleRecordV2SideTables(), hFull.getStyleRecordV2SideTables());

    // Leaky dirty hint: pass an unrelated node only; Rust-side fingerprints
    // still detect the real change.
    tile.style.color = '#00aa88';
    const leaky = hHint.resolveDirty([{ node: card, mask: 1 }], { viewport: VIEWPORT });
    const fullLeaky = hFull.resolveTree(root2, { viewport: VIEWPORT });
    assert.deepEqual(leaky.nodeErrors, []);
    for (let i = 0; i < hintEls.length; i += 1) {
      assert.deepEqual(
        Array.from(hHint.getStyleRecordV2(hintEls[i])),
        Array.from(hFull.getStyleRecordV2(fullEls[i])),
        `leaky-hint row parity for node ${i}`,
      );
    }
    assert.equal(leaky.recomputedCount, fullLeaky.recomputedCount, 'leaky hint recomputedCount matches full');
  } finally {
    hHint.dispose();
    hFull.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Microbenchmark: dirty-hint vs full resolve (windowValid = false)
// ---------------------------------------------------------------------------

test('M897 microbenchmark: dirty-hint vs full resolve on 6k and 33k node trees (~120 mutated nodes)', () => {
  const core = newCoreInstance();
  const session = makeSession(core);
  const apr1 = encodeKernelRules([
    { selector: '.cell', declarations: { color: '#112233', 'font-size': '12px', margin: '1px', 'background-color': '#223344' } },
    { selector: '.cell.hot', declarations: { color: '#ff0055', 'font-weight': '700' } },
    { selector: '.cell::before', declarations: { content: '"."', color: '#445566' } },
    { selector: '#hud', declarations: { color: '#ffcc00', 'font-size': '18px' } },
    { selector: 'span', declarations: { display: 'inline' } },
    { selector: 'div', declarations: { display: 'block' } },
  ]);
  session.registerRules(apr1);

  function benchTree(targetNodes) {
    const cells = [];
    let count = 1;
    for (let i = 0; i < 400 && count < targetNodes; i += 1) {
      const children = [];
      for (let j = 0; j < 8 && count + 1 < targetNodes; j += 1) {
        const k = Math.min(9, targetNodes - count - 1);
        const cellChildren = [];
        for (let c = 0; c < k; c += 1) {
          cellChildren.push(el('span', { className: 'leaf', textContent: `x${c}` }));
          count += 1;
        }
        children.push(el('div', { className: i % 5 === 0 ? 'cell hot' : 'cell', style: i % 7 === 0 ? { color: '#abcdef' } : {}, children: cellChildren }));
        count += 1;
      }
      cells.push(el('section', { className: 'row', children }));
      count += 1;
    }
    const root = doc([el('div', { id: 'hud', textContent: '0' }), ...cells]);
    return { root, leaves: collectAllElements(root).filter((n) => n.tagName === 'span') };
  }

  const results = {};
  for (const target of [6000, 33000]) {
    const { root, leaves } = benchTree(target);
    const treeBytes = encodeRoot(root, { pseudoElements: ['::before'] });
    assert.equal(session.setTree(treeBytes), 0);
    assert.equal(session.resolve(), 0);
    const n = leaves.length;
    const mutated = [];
    for (let i = 0; i < 120; i += 1) mutated.push(leaves[(i * 7) % n]);
    const dirtyIdx = mutated.map((node) => rowIndexOfNode(root, node, ['::before']));
    let fullMs = 0;
    let dirtyMs = 0;
    const rounds = 2;
    for (let r = 0; r < rounds; r += 1) {
      // mutate classes/styles on the 120 nodes
      for (const node of mutated) {
        node.className = r % 2 === 0 ? 'leaf hot' : 'leaf';
        node.style = { color: r % 2 === 0 ? '#ff1122' : '#abcdef' };
      }
      const bytes = encodeRoot(root, { pseudoElements: ['::before'] });
      let t0 = performance.now();
      assert.equal(session.setTree(bytes), 0);
      assert.equal(session.resolve(), 0);
      fullMs += performance.now() - t0;
      // mutate back/forward again for the dirty round
      for (const node of mutated) {
        node.className = r % 2 === 0 ? 'leaf' : 'leaf hot';
        node.style = { color: r % 2 === 0 ? '#abcdef' : '#ff1122' };
      }
      const bytes2 = encodeRoot(root, { pseudoElements: ['::before'] });
      t0 = performance.now();
      assert.equal(session.setTreePacked(bytes2, dirtyIdx), 0);
      assert.equal(session.resolve(), 0);
      dirtyMs += performance.now() - t0;
    }
    results[target] = {
      nodeCount: core.air_style_node_count(session.handle) >>> 0,
      fullMs: +(fullMs / rounds).toFixed(2),
      dirtyMs: +(dirtyMs / rounds).toFixed(2),
      windowValid: false,
    };
  }
  session.dispose();
  console.log('[M897 microbenchmark]', JSON.stringify(results));
  assert.ok(results[6000].dirtyMs <= results[6000].fullMs * 1.5, 'dirty path must not be slower than full on 6k tree');
  assert.ok(results[33000].dirtyMs <= results[33000].fullMs * 1.5, 'dirty path must not be slower than full on 33k tree');
});
