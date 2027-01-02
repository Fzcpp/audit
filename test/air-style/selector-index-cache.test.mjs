/**
 * M1002 SELINDEXEPOCH: session-scoped rules_epoch cached SelectorIndex parity
 * and stale-cache teeth tests against the committed unified core wasm
 * `crates/audit-core/dist/audit_core.wasm`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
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
    core,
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

const SEVEN_KEYS = ['records', 'errors', 'sideBytes', 'sgp1', 'sct1', 'scx1', 'scr1'];

function assertSevenEqual(actual, expected, label) {
  assert.equal(actual.nodeCount, expected.nodeCount, `${label}: nodeCount`);
  for (const key of SEVEN_KEYS) {
    assert.deepEqual(actual[key], expected[key], `${label}: ${key} 7-output parity`);
  }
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

let rngState = 0x51ed3e9b;
function rnd() {
  rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
  return rngState;
}
function pick(arr) { return arr[rnd() % arr.length]; }

const R1_RULES = [
  { selector: '.p', declarations: { color: 'rgb(1,2,3)', 'font-size': '13px', 'margin-top': '2px' } },
  { selector: '.c', declarations: { color: 'rgb(10,20,30)', 'margin-left': '4px' } },
  { selector: 'SPAN.item', declarations: { 'margin-bottom': '6px', padding: '1px' } },
  { selector: '.p .c', declarations: { 'font-weight': '600', color: 'rgb(40,50,60)' } },
  { selector: '#p0', declarations: { 'border-top-color': '#112233' } },
  { selector: '.c::before', declarations: { content: '"b"', color: '#aa3355' } },
];

const R2_RULES = [
  { selector: '[data-x]', declarations: { color: 'rgb(201,2,3)', 'letter-spacing': '2px' } },
  { selector: '[data-x="yes"] .c', declarations: { color: 'rgb(55,66,77)', 'margin-right': '9px' } },
  { selector: 'DIV.hot[data-x] SPAN.item', declarations: { color: 'rgb(9,99,199)', padding: '5px' } },
  { selector: '.c::before', declarations: { content: '"R2-before"', color: 'rgb(255,0,128)' } },
  { selector: '.p::after', declarations: { content: '"R2-after"', color: 'rgb(0,200,100)' } },
  { selector: '#p0[data-x="yes"]', declarations: { background: '#223344', 'border-left-color': '#445566' } },
  { selector: '.p .c .leaf', declarations: { 'text-decoration-color': '#010101' } },
];

const R3_RULES = [
  { selector: '.alt', declarations: { color: 'rgb(17,34,51)' } },
  { selector: 'SPAN.leaf', declarations: { color: 'rgb(88,77,66)', 'margin-top': '11px' } },
];

const R4_RULES = [
  { selector: '[data-y]', declarations: { color: 'rgb(1,250,2)' } },
  { selector: '.p[data-x="yes"] .item::before', declarations: { content: '"R4"', color: 'rgb(12,34,56)' } },
  { selector: 'DIV', declarations: { 'font-size': '15px' } },
];

const R5_RULES = [
  { selector: '.c.item.leaf', declarations: { color: 'rgb(222,111,0)', 'letter-spacing': '4px' } },
  { selector: '[data-x][data-y]', declarations: { color: 'rgb(10,200,222)' } },
];

const R1_IDENTICAL_TO_R5_DIFF_RULES = [
  { selector: '.p .c', declarations: { color: 'rgb(1,2,3)' } },
];

function buildRichTree() {
  const children = [];
  for (let i = 0; i < 6; i += 1) {
    children.push(el('SPAN', {
      className: `c item${i % 2 === 0 ? ' leaf' : ''}`,
      attributes: { ...(i % 2 === 0 ? { 'data-x': 'yes' } : {}), ...(i % 3 === 0 ? { 'data-y': '1' } : {}) },
      style: { marginTop: `${i + 1}px` },
      pseudoElements: i % 2 === 0 ? ['::before'] : [],
      children: [el('SPAN', { className: 'c leaf', textContent: `t${i}` })],
    }));
  }
  return doc([
    el('DIV', {
      id: 'p0',
      className: 'p hot',
      attributes: { 'data-x': 'yes' },
      style: { marginTop: '3px', color: 'rgb(9,9,9)' },
      pseudoElements: ['::before', '::after'],
      children,
    }),
  ]);
}

function freshFullResolve(apr1, treeBytes) {
  const core = newCoreInstance();
  const s = makeSession(core);
  try {
    s.registerRules(apr1);
    assert.equal(s.setTree(treeBytes), 0, 'fresh full setTree');
    assert.equal(s.resolve(), 0, 'fresh full resolve');
    return s.snapshot();
  } finally {
    s.dispose();
  }
}

test('M1002 SELINDEXEPOCH: persistent session dirty-hint reuse vs fresh full session >=200 steps, 7 raw outputs 0 byte diff', () => {
  const coreA = newCoreInstance();
  const sA = makeSession(coreA);
  try {
    const apr1 = encodeKernelRules(R1_RULES);
    sA.registerRules(apr1);
    const root = buildRichTree();
    const initBytes = encodeRoot(root);
    assert.equal(sA.setTree(initBytes), 0);
    assert.equal(sA.resolve(), 0);
    assertSevenEqual(sA.snapshot(), freshFullResolve(apr1, initBytes), 'init full');

    const colors = ['#112233', 'rgb(200,10,20)', '#445566', '#00ff88'];
    let dirtyFrames = 0;
    const STEPS = 240;
    for (let step = 0; step < STEPS; step += 1) {
      const elements = allElements(root);
      const target = pick(elements);
      const dirty = [];
      const addDirty = (n) => { const idx = rowIndexOf(root, n); if (idx >= 0) dirty.push(idx); };
      const mode = step % 3;
      if (mode === 0) {
        target.style = { ...target.style, 'margin-top': `${1 + (rnd() % 37)}px` };
        addDirty(target);
      } else if (mode === 1) {
        target.style = { ...target.style, color: pick(colors) };
        addDirty(target);
      } else {
        target.className = rnd() % 2 === 0 ? 'c item leaf' : 'c item';
        target.attributes = { ...target.attributes, 'data-x': rnd() % 2 === 0 ? 'yes' : 'no' };
        addDirty(target);
      }
      if (rnd() % 4 === 0) addDirty(pick(elements));
      dirtyFrames += 1;
      const bytes = encodeRoot(root);
      assert.equal(sA.setTreePacked(bytes, dirty), 0, `step ${step} packed setTree`);
      assert.equal(sA.resolve(), 0, `step ${step} resolve`);
      assertSevenEqual(sA.snapshot(), freshFullResolve(apr1, bytes), `step ${step} mode=${mode}`);
    }
    assert.ok(dirtyFrames >= 200, `expected >=200 steps, got ${dirtyFrames}`);
    console.log(`[M1002 parity] persistent dirty session vs fresh full session: ${dirtyFrames} steps x 7 outputs = 0 byte diff`);
  } finally {
    sA.dispose();
  }
});

test('M1002 SELINDEXEPOCH: hot rule replacement R1->R2 and rapid R3->R4->R5 interleaved resolve never reuse stale index', () => {
  const coreA = newCoreInstance();
  const sA = makeSession(coreA);
  try {
    const apr1 = encodeKernelRules(R1_RULES);
    const apr2 = encodeKernelRules(R2_RULES);
    const apr3 = encodeKernelRules(R3_RULES);
    const apr4 = encodeKernelRules(R4_RULES);
    const apr5 = encodeKernelRules(R5_RULES);

    const root = buildRichTree();
    let bytes = encodeRoot(root);
    sA.registerRules(apr1);
    assert.equal(sA.setTree(bytes), 0);
    assert.equal(sA.resolve(), 0);
    const r1Snap = sA.snapshot();
    assertSevenEqual(r1Snap, freshFullResolve(apr1, bytes), 'R1 initial');

    // Mutate tree slightly under R1 so cached matched lists reflect R1 matches.
    const p0 = root.childNodes[0];
    p0.style = { ...p0.style, 'margin-top': '14px', color: 'rgb(3,3,3)' };
    bytes = encodeRoot(root);
    assert.equal(sA.setTreePacked(bytes, [rowIndexOf(root, p0)]), 0);
    assert.equal(sA.resolve(), 0);
    assertSevenEqual(sA.snapshot(), freshFullResolve(apr1, bytes), 'R1 dirty before swap');

    // Hot-swap R1 -> R2 (different rule count, [data-x], ::before, higher specificity).
    sA.registerRules(apr2);
    assert.equal(sA.resolve(), 0, 'resolve without setTree after R2 register');
    assertSevenEqual(sA.snapshot(), freshFullResolve(apr2, bytes), 'R2 immediate resolve after R1');
    assert.notDeepEqual(sA.snapshot().records, r1Snap.records, 'R2 must change records vs R1 (teeth not vacuous)');

    // Interleave incremental dirty hints and full resolves across rapid R3->R4->R5.
    const sequence = [
      { apr: apr3, label: 'R3', hint: true },
      { apr: apr4, label: 'R4', hint: true },
      { apr: apr5, label: 'R5', hint: false },
      { apr: apr4, label: 'R4-again', hint: true },
      { apr: apr2, label: 'R2-again', hint: true },
      { apr: apr5, label: 'R5-retry', hint: true },
      { apr: apr1, label: 'R1-return', hint: true },
    ];
    for (let i = 0; i < sequence.length; i += 1) {
      const { apr, label, hint } = sequence[i];
      sA.registerRules(apr);
      // Interleave both immediate resolve and tree-mutated dirty resolve.
      assert.equal(sA.resolve(), 0, `${label} immediate resolve`);
      assertSevenEqual(sA.snapshot(), freshFullResolve(apr, bytes), `${label} immediate`);

      p0.attributes = { ...p0.attributes, 'data-x': i % 2 === 0 ? 'yes' : 'off', 'data-y': `${i}` };
      p0.className = i % 3 === 0 ? 'p hot alt' : 'p';
      p0.style = { ...p0.style, 'margin-top': `${20 + i}px` };
      bytes = encodeRoot(root);
      if (hint) {
        assert.equal(sA.setTreePacked(bytes, [rowIndexOf(root, p0)]), 0, `${label} packed setTree`);
      } else {
        assert.equal(sA.setTree(bytes), 0, `${label} plain setTree`);
      }
      assert.equal(sA.resolve(), 0, `${label} dirty resolve`);
      assertSevenEqual(sA.snapshot(), freshFullResolve(apr, bytes), `${label} dirty`);
    }

    // Byte-identical re-registration after another table must also stay fresh.
    sA.registerRules(encodeKernelRules(R1_IDENTICAL_TO_R5_DIFF_RULES));
    assert.equal(sA.resolve(), 0);
    assertSevenEqual(
      sA.snapshot(),
      freshFullResolve(encodeKernelRules(R1_IDENTICAL_TO_R5_DIFF_RULES), bytes),
      'distinct small table',
    );

    // Two coexisting sessions on the same wasm instance with different rules never cross-contaminate.
    const sB = makeSession(coreA);
    try {
      sB.registerRules(apr2);
      sB.registerRules(apr3);
      assert.equal(sB.setTree(bytes), 0);
      assert.equal(sB.resolve(), 0);
      assertSevenEqual(sB.snapshot(), freshFullResolve(apr3, bytes), 'coexisting sB R3');
      sA.registerRules(apr4);
      assert.equal(sA.resolve(), 0);
      assertSevenEqual(sA.snapshot(), freshFullResolve(apr4, bytes), 'coexisting sA R4');
      assert.equal(sB.resolve(), 0);
      assertSevenEqual(sB.snapshot(), freshFullResolve(apr3, bytes), 'sB unaffected by sA R4');
    } finally {
      sB.dispose();
    }
    console.log('[M1002 hot-swap] R1->R2 + R3->R4->R5 interleaved resolves all 7 outputs 0 byte diff');
  } finally {
    sA.dispose();
  }
});

test('M1002 SELINDEXEPOCH: perf reference windowValid=false 340+ complex rules, 20 small dirty frames', () => {
  const core = newCoreInstance();
  const sCached = makeSession(core);
  const corePlain = newCoreInstance();
  const sPlain = makeSession(corePlain);
  try {
    const rules = [];
    const tags = ['DIV', 'SPAN', 'SECTION', 'P'];
    for (let i = 0; i < 340; i += 1) {
      const sel = i % 5 === 0
        ? `[data-k="${i % 7}"] .grp${i % 11} .item.c${i % 13}`
        : i % 5 === 1
          ? `${tags[i % tags.length]}.cls${i % 17} .item.k${i % 9}`
          : i % 5 === 2
            ? `.outer .grp${i % 7} .item:nth-sel${i % 3}`.replace(':nth-sel', '.sub')
            : i % 5 === 3
              ? `.item.c${i % 13}[data-x="${i % 5}"]`
              : `.grp${i % 11} > .item.c${i % 13}`;
      rules.push({
        selector: sel,
        declarations: { color: `rgb(${i % 255},${(i * 3) % 255},${(i * 7) % 255})`, 'margin-top': `${i % 11}px` },
      });
    }
    rules.push({ selector: '.item.c1', declarations: { 'margin-left': '3px' } });
    const apr1 = encodeKernelRules(rules);
    assert.ok(rules.length >= 300);

    const rows = [];
    for (let i = 0; i < 500; i += 1) {
      rows.push(el('DIV', {
        className: `item c${i % 13} k${i % 9} cls${i % 17} sub${i % 3}`,
        attributes: { 'data-k': `${i % 7}`, 'data-x': `${i % 5}` },
        children: [el('SPAN', { className: `grp${i % 11}` })],
      }));
    }
    const root = doc([el('DIV', { className: 'outer' }, ), ...rows]);
    linkParents(root);
    const bytes0 = encodeRoot(root);

    sCached.registerRules(apr1);
    assert.equal(sCached.setTree(bytes0), 0);
    assert.equal(sCached.resolve(), 0);

    sPlain.registerRules(apr1);
    assert.equal(sPlain.setTree(bytes0), 0);
    assert.equal(sPlain.resolve(), 0);

    const targets = rows.slice(0, 20);
    const targetIndices = targets.map((n) => rowIndexOf(root, n));
    const dirtyTimes = [];
    const plainTimes = [];
    for (let f = 0; f < 20; f += 1) {
      targets[f].style = { 'margin-top': `${10 + f}px` };
      const bytes = encodeRoot(root);

      assert.equal(sPlain.setTree(bytes), 0);
      const t0 = performance.now();
      assert.equal(sPlain.resolve(), 0);
      plainTimes.push(performance.now() - t0);

      assert.equal(sCached.setTreePacked(bytes, [targetIndices[f]]), 0);
      const t1 = performance.now();
      assert.equal(sCached.resolve(), 0);
      dirtyTimes.push(performance.now() - t1);
      assertSevenEqual(sCached.snapshot(), sPlain.snapshot(), `perf frame ${f}`);
    }
    const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
    console.log(`[M1002 perf windowValid=false] rules=${rules.length} cached-dirty median=${med(dirtyTimes).toFixed(3)}ms plain-full median=${med(plainTimes).toFixed(3)}ms (informational only)`);
  } finally {
    sCached.dispose();
    sPlain.dispose();
  }
});
