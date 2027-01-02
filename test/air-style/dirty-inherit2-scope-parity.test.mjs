/**
 * M971 DIRTYINHERIT2: precise style-attribute selector guard and exact
 * `inherit` keyword guard for dirty-subset style resolution.
 *
 * Self-contained parity suite against the committed core wasm
 * `crates/audit-core/dist/audit_core.wasm`. Drives three sessions over
 * >=1200 randomized multi-step sequences:
 *   - A: plain `air_style_set_tree` + `air_style_resolve` (full path, persistent)
 *   - B: bit31 packed dirty hint + `air_style_resolve` (dirty-subset path)
 *   - C: plain `air_style_set_tree` + `air_style_resolve` on a separate instance
 *        (independent full reference so parity cannot pass by two wrong arms)
 * Verifies 0 byte diff on all 7 raw outputs (records, errors, UST1 side_bytes,
 * SGP1, SCT1, SCX1, SCR1) across rule groups that include `[data-k] .c`
 * (non-style attribute selectors must no longer force inline propagation),
 * a dedicated `[style*="margin"]` group (style attribute selector must keep
 * inline propagation), `font: inherit` / `color: inherit` rules (inherited
 * properties propagate via stable_fp, no global fallback), `content: "inherit"`
 * string values, mixed non-inherited whitelist inline edits + inherited
 * color/font-size + `--c` custom properties + child `margin: inherit` (full
 * fallback) + class/attribute changes + hint-only seeds + structural
 * insert/remove mutations.
 *
 * Also runs a pure Node s3-shaped scroll benchmark (windowValid=false) on a
 * `#scroller > #rows > 4000 rows` tree whose stylesheet contains `[data-x]`
 * and `font: inherit` and logs measured `air_style_resolve` timings for
 * dirty vs full.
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

function assertSevenEqual(actual, expectedA, expectedB, label) {
  for (const key of ['records', 'errors', 'sideBytes', 'sgp1', 'sct1', 'scx1', 'scr1']) {
    assert.deepEqual(actual[key], expectedA[key], `${label}: ${key} vs A`);
    assert.deepEqual(actual[key], expectedB[key], `${label}: ${key} vs C`);
  }
  assert.equal(actual.nodeCount, expectedA.nodeCount, `${label}: nodeCount`);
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

let rngState = 0x6d2b79f5;
function rnd() {
  rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
  return rngState;
}
function pick(arr) { return arr[rnd() % arr.length]; }

const COLORS = ['#112233', '#445566', '#aa3355', '#00ff88', '#ffcc00'];
const SIZES = ['10px', '12px', '14px', '18px', '1.2em'];
const NON_INHERIT_KEYS = [
  ['margin-top', '3px'], ['margin', '5px'], ['width', '240px'], ['padding', '7px'],
  ['opacity', '0.7'], ['background-color', '#202a3a'], ['height', '40px'],
];
const INHERIT_KEYS = [
  ['color', COLORS], ['font-size', SIZES], ['font-family', ['Arial', 'serif', 'monospace']],
];
const TAGS = ['DIV', 'SPAN', 'SECTION', 'P'];

const BASE_RULES = [
  { selector: '.p', declarations: { color: '#102030', 'font-size': '13px', '--c': '#445566' } },
  { selector: '.c', declarations: { color: 'var(--c, #778899)', 'font-size': '11px' } },
  { selector: '.p .c', declarations: { 'font-weight': '700', 'letter-spacing': '1px' } },
  { selector: '.item', declarations: { color: '#dbeafe', 'font-size': '13px', 'line-height': '28px' } },
  { selector: '.item.alt', declarations: { background: '#1b2a44' } },
  { selector: '.c::before', declarations: { content: '"x"', color: '#aa3355' } },
  { selector: '.p::after', declarations: { content: '"y"', 'font-size': '9px' } },
];
// `[data-k] .c`: non-style attribute selector; must NOT force inline propagation.
const DATA_DESC_RULES = [
  { selector: '[data-k] .c', declarations: { 'font-weight': '600', color: '#334455' } },
  { selector: '.p [data-k="on"]', declarations: { 'letter-spacing': '2px' } },
];
// `font: inherit` / `color: inherit` on inherited properties: no global fallback.
const INHERIT_RULES = [
  { selector: '.c', declarations: { font: 'inherit', color: 'inherit' } },
  { selector: '.alt .c', declarations: { 'font-size': 'inherit' } },
  { selector: '.c::before', declarations: { content: '"inherit unset"' } },
];
// Dedicated style-attribute selector group: `[style*="margin"]` reads the
// style attribute string directly, so inline declarations must stay in the
// propagation fingerprint.
const STYLE_ATTR_RULES = [
  { selector: '[style*="margin"]', declarations: { 'font-weight': '600' } },
  { selector: '.p[style*="margin"] .c', declarations: { 'letter-spacing': '3px' } },
];
const FALLBACK_RULES = [
  { selector: '.a + .b', declarations: { color: '#123456' } },
  { selector: '.p:has(> .c)', declarations: { color: '#654321' } },
  { selector: '.c:nth-child(2n)', declarations: { color: '#223344' } },
];

function buildScenarioTree(kind) {
  const makeChild = (i) => el('SPAN', {
    className: i % 2 === 0 ? 'c item' : 'c item alt',
    attributes: i % 3 === 0 ? { 'data-k': 'on', style: 'margin-top: 4px' } : { style: 'color: #112233' },
    style: i % 4 === 0 ? { color: '#334455' } : {},
    pseudoElements: i % 5 === 0 ? ['::before'] : [],
    children: [el('SPAN', { className: 'c leaf', textContent: `t${i}` })],
  });
  const parents = [];
  const count = kind === 'struct' ? 4 : 5;
  for (let i = 0; i < count; i += 1) {
    const pAttrs = { 'data-open': '' };
    if (kind === 'styleattr') pAttrs.style = 'margin-top: 2px; color: #223344';
    if (kind === 'dataattr') pAttrs['data-k'] = 'on';
    parents.push(el('DIV', {
      id: i === 0 ? 'p0' : '',
      className: `p${kind === 'fallback' ? ' a' : ''}`,
      attributes: pAttrs,
      style: { marginTop: `${i}px`, color: '#223344' },
      pseudoElements: ['::before', '::after'],
      children: [makeChild(i * 2), makeChild(i * 2 + 1)],
    }));
  }
  return doc(parents);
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

function mutateForStep(root, step, mode) {
  const elements = allElements(root);
  const parents = elements.filter((n) => n.className.startsWith('p') || n.className === '');
  const parent = parents.length > 0 ? pick(parents) : elements[0];
  const dirty = [];
  const addDirty = (n) => { const idx = rowIndexOf(root, n); if (idx >= 0) dirty.push(idx); };
  const kind = mode !== undefined ? mode : (step % 12);
  if (kind !== 6 && kind !== 9) {
    // P2 fix: restore child inline styles from any previous case-6 wide keyword
    // (margin: inherit / margin-top: inherit / all: unset) back to `{}` or a safe
    // non-inherited value so subsequent steps exercise the narrowed dirty path
    // instead of staying permanently stuck in full fallback.
    for (const n of elements) {
      const st = n.style || {};
      const isWide = Object.prototype.hasOwnProperty.call(st, 'all')
        || (st.margin && String(st.margin).toLowerCase().includes('inherit'))
        || (st['margin-top'] && String(st['margin-top']).toLowerCase().includes('inherit'));
      if (isWide) {
        n.style = rnd() % 2 === 0 ? {} : { 'margin-top': `${1 + (rnd() % 9)}px` };
        addDirty(n);
      }
    }
  }
  switch (kind) {
    case 0: // parent non-inherited inline changes (margin/width/padding/opacity/bg/height)
    case 1: {
      const [k, v] = NON_INHERIT_KEYS[rnd() % NON_INHERIT_KEYS.length];
      parent.style = { ...parent.style, [k]: k === 'margin-top' || k === 'width' || k === 'height'
        ? `${1 + (rnd() % 40)}px`
        : k === 'opacity' ? `0.${rnd() % 9}` : (k === 'padding' || k === 'margin' ? `${1 + (rnd() % 9)}px` : v) };
      addDirty(parent);
      break;
    }
    case 2: // parent inherited changes (color/font-size/font-family)
    case 3: {
      const [k, vals] = INHERIT_KEYS[rnd() % INHERIT_KEYS.length];
      parent.style = { ...parent.style, [k]: pick(vals) };
      addDirty(parent);
      break;
    }
    case 4: { // custom property `--c` inherited by descendants using var(--c)
      parent.style = { ...parent.style, '--c': pick(COLORS) };
      addDirty(parent);
      break;
    }
    case 5: { // class/id/attribute changes affecting `.p .c` / `[data-k] .c`
      parent.className = rnd() % 2 === 0 ? 'p hot' : 'p';
      parent.id = rnd() % 2 === 0 ? 'p0' : '';
      parent.attributes = rnd() % 2 === 0 ? { 'data-open': '', 'data-k': 'on' } : { style: 'margin-top: 6px' };
      addDirty(parent);
      break;
    }
    case 6: { // child writes margin: inherit / margin-top: inherit / all -> full fallback
      const children = parent.childNodes.filter((c) => c.nodeType === 1);
      if (children.length > 0) {
        const child = pick(children);
        const choice = rnd() % 3;
        child.style = choice === 0 ? { margin: 'inherit' }
          : choice === 1 ? { 'margin-top': 'inherit' }
            : { all: 'unset' };
        addDirty(child);
      }
      break;
    }
    case 7: { // scrollTop-style hint only: AST1 bytes unchanged, hint names ancestor
      const idx = rowIndexOf(root, parent);
      if (idx >= 0) dirty.push(idx);
      const other = elements[rnd() % elements.length];
      addDirty(other);
      break;
    }
    case 8: { // attribute mutation with attribute-selector rules present
      parent.attributes = { ...parent.attributes, 'data-k': rnd() % 2 === 0 ? 'on' : 'off' };
      parent.style = { ...parent.style, 'margin-top': `${rnd() % 20}px` };
      addDirty(parent);
      break;
    }
    case 9: { // structural insert/remove/reorder -> full fallback
      if (elements.length < 60 && rnd() % 2 === 0) {
        parent.childNodes.push(el('SPAN', { className: 'c item', textContent: `n${step}` }));
      } else if (parent.childNodes.length > 1) {
        parent.childNodes.splice(rnd() % parent.childNodes.length, 1);
      }
      linkParents(root);
      addDirty(parent);
      break;
    }
    case 10: { // font shorthand (expands to inherited longhands) -> propagate
      parent.style = { ...parent.style, font: `${pick(SIZES)} Arial` };
      addDirty(parent);
      break;
    }
    default: { // inline style attribute text change (style attribute selector group)
      parent.attributes = { ...parent.attributes, style: `margin-top: ${rnd() % 12}px` };
      addDirty(parent);
      break;
    }
  }
  return dirty;
}

test('M971 DIRTYINHERIT2: >=1200 randomized steps over rich rules, hint session vs full A and full C 0 byte diff on all 7 raw outputs', () => {
  const coreA = newCoreInstance();
  const coreB = newCoreInstance();
  const coreC = newCoreInstance();
  const sA = makeSession(coreA);
  const sB = makeSession(coreB);
  const sC = makeSession(coreC);
  try {
    let comparisons = 0;
    let nonInheritParentSteps = 0;
    let hintOnlySteps = 0;
    let inheritedSteps = 0;
    let styleAttrSteps = 0;
    let nonWideInlineSteps = 0;
    const hasWideInline = (r) => {
      for (const n of allElements(r)) {
        const st = n.style || {};
        for (const [k, v] of Object.entries(st)) {
          if (k === 'all') return true;
          const kl = String(k).toLowerCase();
          if ((kl === 'margin' || kl === 'margin-top') && String(v).trim().toLowerCase() === 'inherit') return true;
        }
      }
      return false;
    };
    const BATCHES = 12;
    const STEPS_PER_BATCH = 100; // 1200 randomized steps
    for (let batch = 0; batch < BATCHES; batch += 1) {
      rngState = (0x85ebca6b ^ (batch * 0x9e3779b9)) >>> 0;
      const group = batch % 4;
      const rules = group === 0 ? BASE_RULES.concat(DATA_DESC_RULES, INHERIT_RULES)
        : group === 1 ? BASE_RULES.concat(DATA_DESC_RULES, INHERIT_RULES, STYLE_ATTR_RULES)
          : group === 2 ? BASE_RULES.concat(FALLBACK_RULES)
            : BASE_RULES.concat(DATA_DESC_RULES, INHERIT_RULES);
      const kind = group === 1 ? 'styleattr' : group === 3 ? 'dataattr' : 'normal';
      const apr1 = encodeKernelRules(rules);
      for (const s of [sA, sB, sC]) s.registerRules(apr1);
      const root = buildScenarioTree(kind);
      const initialBytes = encodeRoot(root);
      assert.equal(sA.setTree(initialBytes), 0);
      assert.equal(sA.resolve(), 0);
      assert.equal(sB.setTree(initialBytes), 0);
      assert.equal(sB.resolve(), 0);
      assert.equal(sC.setTree(initialBytes), 0);
      assert.equal(sC.resolve(), 0);
      assertSevenEqual(sB.snapshot(), sA.snapshot(), sC.snapshot(), `batch ${batch} init`);

      for (let step = 0; step < STEPS_PER_BATCH; step += 1) {
        const forcedMode = group === 1 ? (step % 12 === 0 ? 0 : step % 12)
          : group === 3 ? (step % 3 === 0 ? 8 : step % 12)
            : step % 12;
        const dirty = mutateForStep(root, step, forcedMode);
        if (forcedMode === 0 || forcedMode === 1) nonInheritParentSteps += 1;
        if (forcedMode === 2 || forcedMode === 3) inheritedSteps += 1;
        if (forcedMode === 7) hintOnlySteps += 1;
        if (forcedMode === 11) styleAttrSteps += 1;
        if (!hasWideInline(root)) nonWideInlineSteps += 1;
        const bytes = encodeRoot(root);
        assert.equal(sA.setTree(bytes), 0, `batch ${batch} step ${step} A setTree`);
        assert.equal(sA.resolve(), 0, `batch ${batch} step ${step} A resolve`);
        assert.equal(sC.setTree(bytes), 0, `batch ${batch} step ${step} C setTree`);
        assert.equal(sC.resolve(), 0, `batch ${batch} step ${step} C resolve`);

        assert.equal(sB.setTreePacked(bytes, dirty), 0, `batch ${batch} step ${step} B packed setTree`);
        assert.equal(sB.resolve(), 0, `batch ${batch} step ${step} B resolve`);
        assertSevenEqual(sB.snapshot(), sA.snapshot(), sC.snapshot(), `batch ${batch} step ${step}`);
        comparisons += 1;
      }
    }
    assert.ok(comparisons >= 1200, `expected >= 1200 comparisons, got ${comparisons}`);
    assert.ok(nonInheritParentSteps > 100 && inheritedSteps > 100 && hintOnlySteps > 60 && styleAttrSteps > 20, 'coverage of non-inherited, inherited, hint-only and style-attribute mutations');
    assert.ok(nonWideInlineSteps > 500, `narrowed non-wide-inline dirty path must be exercised (>500 steps), got ${nonWideInlineSteps}`);
    console.log(`[M971 parity] ${comparisons} comparisons x 7 outputs = 0 byte diff (nonInherit=${nonInheritParentSteps}, inherited=${inheritedSteps}, hintOnly=${hintOnlySteps}, styleAttr=${styleAttrSteps}, nonWideInlineSteps=${nonWideInlineSteps})`);
  } finally {
    sA.dispose();
    sB.dispose();
    sC.dispose();
  }
});

test('M971 targeted var(--m, inherit) rule and inline regression vs full A and full C', () => {
  const f32At = (snap, row, word) => new DataView(snap.records.buffer, snap.records.byteOffset).getFloat32((row * 128 + word) * 4, true);

  const runScenario = (label, rules, childStyleFn, parentStyleFn) => {
    const coreA = newCoreInstance();
    const coreB = newCoreInstance();
    const coreC = newCoreInstance();
    const sA = makeSession(coreA);
    const sB = makeSession(coreB);
    const sC = makeSession(coreC);
    try {
      const apr1 = encodeKernelRules(rules);
      for (const s of [sA, sB, sC]) s.registerRules(apr1);
      const child = el('DIV', { className: 'child', style: {} });
      const parent = el('DIV', { className: 'p', id: 'p0', style: { 'margin-top': '10px' }, children: [child] });
      const root = doc([parent]);
      linkParents(root);
      const bytes0 = encodeRoot(root);
      for (const s of [sA, sB, sC]) {
        assert.equal(s.setTree(bytes0), 0, `${label} init setTree`);
        assert.equal(s.resolve(), 0, `${label} init resolve`);
      }
      assertSevenEqual(sB.snapshot(), sA.snapshot(), sC.snapshot(), `${label} init`);

      const parentIdx = rowIndexOf(root, parent);
      const childIdx = rowIndexOf(root, child);
      assert.ok(parentIdx >= 0 && childIdx >= 0, `${label} indices`);
      const results = [];
      for (const withM of [false, true]) {
        for (const px of [10, 40]) {
          parent.style = parentStyleFn(withM, px);
          child.style = childStyleFn(withM);
          const bytes = encodeRoot(root);
          assert.equal(sA.setTree(bytes), 0); assert.equal(sA.resolve(), 0);
          assert.equal(sC.setTree(bytes), 0); assert.equal(sC.resolve(), 0);
          assert.equal(sB.setTreePacked(bytes, [parentIdx, childIdx]), 0);
          assert.equal(sB.resolve(), 0);
          assertSevenEqual(sB.snapshot(), sA.snapshot(), sC.snapshot(), `${label} withM=${withM} px=${px}`);
          results.push(f32At(sB.snapshot(), childIdx, 20));
        }
      }
      return results;
    } finally {
      sA.dispose();
      sB.dispose();
      sC.dispose();
    }
  };

  // 1) Rule .child { margin-top: var(--m, inherit) }:
  //    --m undefined -> child inherits parent margin (10 then 40); --m: 15px -> 15.
  const r1 = runScenario(
    'rule var(--m, inherit)',
    [{ selector: '.child', declarations: { 'margin-top': 'var(--m, inherit)' } }],
    () => ({}),
    (withM, px) => ({ 'margin-top': `${px}px`, ...(withM ? { '--m': '15px' } : {}) }),
  );
  assert.deepEqual(r1, [10, 40, 15, 15], `rule var(--m, inherit) child margin-top values: ${r1}`);

  // 2) Inline child margin-top: var(--m, inherit) with --m undefined -> inherits parent (10 then 40).
  const r2 = runScenario(
    'inline var(--m, inherit)',
    [{ selector: '.child', declarations: { color: '#112233' } }],
    () => ({ 'margin-top': 'var(--m, inherit)' }),
    (withM, px) => ({ 'margin-top': `${px}px` }),
  );
  assert.deepEqual(r2, [10, 40, 10, 40], `inline var(--m, inherit) child margin-top values: ${r2}`);
  console.log(`[M971 var-fallback] rule values=${r1.join(',')} inline values=${r2.join(',')} all 7 outputs 0 byte diff`);
});

test('M971 custom-property var indirection and !important parity vs full A and C (hint = [parentIdx] only)', () => {
  const f32At = (snap, row, word) => new DataView(snap.records.buffer, snap.records.byteOffset).getFloat32((row * 128 + word) * 4, true);
  let scenarios = 0;
  let stepsCompared = 0;

  const runCase = (label, { rules = [], parentBase, childBase, uWhere = 'parent', vWhere = 'parent', expectedWithU }) => {
    const coreA = newCoreInstance();
    const coreB = newCoreInstance();
    const coreC = newCoreInstance();
    const sA = makeSession(coreA);
    const sB = makeSession(coreB);
    const sC = makeSession(coreC);
    try {
      const apr1 = encodeKernelRules(rules);
      for (const s of [sA, sB, sC]) s.registerRules(apr1);
      const child = el('DIV', { className: 'child', style: {} });
      const parent = el('DIV', { className: 'p', id: 'p0', style: {}, children: [child] });
      const root = doc([parent]);
      linkParents(root);
      const bytes0 = encodeRoot(root);
      for (const s of [sA, sB, sC]) {
        assert.equal(s.setTree(bytes0), 0, `${label} init setTree`);
        assert.equal(s.resolve(), 0, `${label} init resolve`);
      }
      assertSevenEqual(sB.snapshot(), sA.snapshot(), sC.snapshot(), `${label} init`);

      const parentIdx = rowIndexOf(root, parent);
      const childIdx = rowIndexOf(root, child);
      assert.ok(parentIdx >= 0 && childIdx >= 0);
      const actualValues = [];
      scenarios += 1;
      for (const on of [false, true]) {
        for (const px of [10, 40]) {
          const uState = on ? { '--u': '15px' } : {};
          const vState = on ? { '--v': '15px' } : {};
          const baseP = typeof parentBase === 'function' ? parentBase(px) : { ...parentBase };
          const pDecls = {
            ...baseP,
            ...(uWhere === 'parent' ? uState : {}),
            ...(vWhere === 'parent' ? vState : {}),
          };
          const cDecls = {
            ...childBase,
            ...(uWhere === 'child' ? uState : {}),
            ...(vWhere === 'child' ? vState : {}),
          };
          parent.style = pDecls;
          child.style = cDecls;
          const bytes = encodeRoot(root);
          assert.equal(sA.setTree(bytes), 0); assert.equal(sA.resolve(), 0);
          assert.equal(sC.setTree(bytes), 0); assert.equal(sC.resolve(), 0);
          // Dirty hint lists ONLY the parent row (the strictest propagation test).
          assert.equal(sB.setTreePacked(bytes, [parentIdx]), 0);
          assert.equal(sB.resolve(), 0);
          assertSevenEqual(sB.snapshot(), sA.snapshot(), sC.snapshot(), `${label} on=${on} px=${px}`);
          actualValues.push(f32At(sB.snapshot(), childIdx, 20));
          stepsCompared += 1;
        }
      }
      if (expectedWithU) {
        assert.deepEqual(actualValues, expectedWithU, `${label} expected child margin-top values`);
      }
    } finally {
      sA.dispose();
      sB.dispose();
      sC.dispose();
    }
  };

  // A. --m: var(--u, inherit) in 4 declaration positions consumed by margin-top: var(--m).
  runCase('rule on child --m', {
    rules: [{ selector: '.child', declarations: { '--m': 'var(--u, inherit)', 'margin-top': 'var(--m)' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: {},
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('rule on ancestor --m', {
    rules: [
      { selector: '.p', declarations: { '--m': 'var(--u, inherit)' } },
      { selector: '.child', declarations: { 'margin-top': 'var(--m)' } },
    ],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: {},
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('child inline --m', {
    rules: [{ selector: '.child', declarations: { 'margin-top': 'var(--m)' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: { '--m': 'var(--u, inherit)' },
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('ancestor inline --m', {
    rules: [{ selector: '.child', declarations: { 'margin-top': 'var(--m)' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px`, '--m': 'var(--u, inherit)' }),
    childBase: {},
    expectedWithU: [10, 40, 15, 15],
  });

  // B. Two-level chains --m: var(--u) + --u: var(--v, inherit) consumed by margin-top: var(--m).
  runCase('2-level child rule --m + child rule --u', {
    rules: [{ selector: '.child', declarations: { '--m': 'var(--u)', '--u': 'var(--v, inherit)', 'margin-top': 'var(--m)' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: {},
    vWhere: 'parent',
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('2-level ancestor rule --m + child inline --u', {
    rules: [
      { selector: '.p', declarations: { '--m': 'var(--u)' } },
      { selector: '.child', declarations: { 'margin-top': 'var(--m)' } },
    ],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: { '--u': 'var(--v, inherit)' },
    vWhere: 'parent',
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('2-level child inline --m + ancestor inline --u', {
    rules: [{ selector: '.child', declarations: { 'margin-top': 'var(--m)' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px`, '--u': 'var(--v, inherit)' }),
    childBase: { '--m': 'var(--u)' },
    vWhere: 'child',
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('2-level ancestor inline --m + child rule --u', {
    rules: [{ selector: '.child', declarations: { '--u': 'var(--v, inherit)', 'margin-top': 'var(--m)' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px`, '--m': 'var(--u)' }),
    childBase: {},
    vWhere: 'parent',
    expectedWithU: [10, 40, 15, 15],
  });

  // C. margin: inherit !important / margin-top: var(--u, inherit) !important (object important flag + string suffix, rule + inline).
  runCase('inline margin inherit object important', {
    rules: [],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: { margin: { value: 'inherit', important: true } },
    expectedWithU: [10, 40, 10, 40],
  });
  runCase('inline margin inherit string suffix', {
    rules: [],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: { margin: 'inherit !important' },
    expectedWithU: [10, 40, 10, 40],
  });
  runCase('rule margin inherit object important', {
    rules: [{ selector: '.child', declarations: { margin: { value: 'inherit', important: true } } }],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: {},
    expectedWithU: [10, 40, 10, 40],
  });
  runCase('rule margin inherit string suffix', {
    rules: [{ selector: '.child', declarations: { margin: 'inherit !important' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: {},
    expectedWithU: [10, 40, 10, 40],
  });
  runCase('inline margin-top var(--u, inherit) object important', {
    rules: [],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: { 'margin-top': { value: 'var(--u, inherit)', important: true } },
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('inline margin-top var(--u, inherit) string suffix', {
    rules: [],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: { 'margin-top': 'var(--u, inherit) !important' },
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('rule margin-top var(--u, inherit) object important', {
    rules: [{ selector: '.child', declarations: { 'margin-top': { value: 'var(--u, inherit)', important: true } } }],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: {},
    expectedWithU: [10, 40, 15, 15],
  });
  runCase('rule margin-top var(--u, inherit) string suffix', {
    rules: [{ selector: '.child', declarations: { 'margin-top': 'var(--u, inherit) !important' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: {},
    expectedWithU: [10, 40, 15, 15],
  });

  // D. Negative controls that must stay on the narrowed dirty path (no global fallback) and still be 0 byte diff.
  runCase('non-whitelist inherit controls', {
    rules: [{ selector: '.child', declarations: { font: 'var(--f, inherit)', color: 'var(--c, inherit)', content: '"inherit"' } }],
    parentBase: (px) => ({ 'margin-top': `${px}px` }),
    childBase: { '--m': 'var(--u, 7px)', 'margin-top': 'var(--m)' },
    expectedWithU: [7, 7, 15, 15],
  });

  console.log(`[M971 custom-prop var indirection] ${scenarios} scenarios x 4 transitions = ${stepsCompared} steps, 7 outputs 0 byte diff (hint=[parentIdx] only)`);
});

test('M971 s3-rich-rules benchmark windowValid=false', () => {
  const coreA = newCoreInstance();
  const coreB = newCoreInstance();
  const sA = makeSession(coreA);
  const sB = makeSession(coreB);
  const rules = [
    { selector: '.row', declarations: { color: '#111111', 'font-size': '12px', 'margin-top': '0px' } },
    { selector: '.row.item', declarations: { font: 'inherit', 'line-height': '28px' } },
    { selector: '[data-x] .row', declarations: { 'letter-spacing': '1px', 'font-weight': '600' } },
    { selector: '.scroller', declarations: { color: '#222222' } },
    { selector: '.row.alt', declarations: { 'background-color': '#1b2a44' } },
    { selector: '[data-x] .row::before', declarations: { content: '"inherit"', color: '#aa3355' } },
  ];
  const apr1 = encodeKernelRules(rules);
  sA.registerRules(apr1);
  sB.registerRules(apr1);

  const scroller = el('DIV', { id: 'scroller', className: 'scroller', attributes: { 'data-x': '1' }, children: [] });
  const rows = el('DIV', { id: 'rows', attributes: { 'data-x': '1' }, children: [] });
  scroller.childNodes.push(rows);
  for (let i = 0; i < 4000; i += 1) {
    const r = el('DIV', {
      className: i % 2 === 0 ? 'row item' : 'row item alt',
      attributes: i % 7 === 0 ? { 'data-k': 'on' } : {},
      textContent: `行-R${i}`,
    });
    rows.childNodes.push(r);
  }
  const root = doc([scroller]);
  linkParents(root);
  const bytes0 = encodeRoot(root);
  assert.equal(sA.setTree(bytes0), 0); assert.equal(sA.resolve(), 0);
  assert.equal(sB.setTree(bytes0), 0); assert.equal(sB.resolve(), 0);
  assertSevenEqual(sB.snapshot(), sA.snapshot(), sA.snapshot(), 's3-rich-rules baseline');

  const scrollerIdx = rowIndexOf(root, scroller);
  const rowsIdx = rowIndexOf(root, rows);
  const dirtyTimes = [];
  const fullTimes = [];
  for (let f = 0; f < 6; f += 1) {
    const offset = (f + 1) * 137;
    rows.style = { marginTop: `-${offset}px` };
    scroller.scrollTop = offset;
    const bytes = encodeRoot(root);
    assert.equal(sA.setTree(bytes), 0);
    const tFull0 = performance.now();
    assert.equal(sA.resolve(), 0);
    fullTimes.push(performance.now() - tFull0);

    assert.equal(sB.setTreePacked(bytes, [scrollerIdx, rowsIdx]), 0);
    const tDirty0 = performance.now();
    assert.equal(sB.resolve(), 0);
    dirtyTimes.push(performance.now() - tDirty0);

    assertSevenEqual(sB.snapshot(), sA.snapshot(), sA.snapshot(), `scroll+marginTop frame ${f}`);
  }

  sA.dispose();
  sB.dispose();
  const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(2);
  console.log(`[M971 s3-rich-rules windowValid=false] nodes=${rowIndexOf(root, rows) >= 0 ? '8003' : '?'} dirty air_style_resolve median=${med(dirtyTimes)}ms full median=${med(fullTimes)}ms`);
});
