/**
 * M1018 RUSTDECLPRE: lazy per-resolve rule declaration precompute, zero-clone
 * winner selection, Rc COW raw_custom, and allocation-free border queries.
 *
 * Loads the baseline core wasm directly from the pinned base commit via
 * `git show <BASE_SHA>:crates/audit-core/dist/audit_core.wasm` (materialized to
 * a fresh os.tmpdir() file that is removed in finally) and compares it against
 * the freshly built dist wasm across 240 randomized multi-step edits covering
 * rule re-registration, camelCase/vendor/custom properties, !important,
 * shorthands, border side styles/colors, var() fallbacks, pseudo-elements,
 * UA/inline priority, inheritance and dirty hint sets.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

import { encodeTreeV2, collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const BASE_SHA = '59f966d4744a5747b04e895d41c37f916d8f128d';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const NEW_WASM_BYTES = fs.readFileSync(CORE_WASM_PATH);
const EXPECTED_NEW_SHA256 = '66e2150b220c9b11267fed4a2183f5ffd933ada4fbe6aa80b96b6d823815cda4';

const VIEWPORT = Object.freeze({ width: 1200, height: 800 });
const MEDIA = Object.freeze({
  pointer: 'fine',
  hover: 'hover',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'no-preference',
  aspectRatio: 0,
});
const PSEUDOS = ['::before', '::after'];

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

let rngState = 0x6d313031;
function rnd() {
  rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
  return rngState;
}
function pick(arr) { return arr[rnd() % arr.length]; }
function chance(numer, denom) { return (rnd() % denom) < numer; }

const PROPS = [
  'color', 'background-color', 'font-size', 'fontWeight', '-webkit-transform',
  'margin', 'margin-top', 'padding', 'border', 'border-color', 'border-style',
  'border-top-color', 'border-left-style', 'border-width', 'opacity', 'width',
  'height', 'display', 'zIndex', 'word-wrap', '--brand', '--gap', '--theme-fg',
  '--unused-env', 'box-shadow', 'line-height',
];
const VALUES = [
  '#112233', 'rgb(10, 20, 30)', 'red', 'blue', 'rebeccapurple', 'transparent',
  '14px', '1.5rem', '2em', '50%', 'calc(100% - 20px)', 'bold', '700', 'normal',
  'solid', 'dashed', '1px solid #333', '2px dashed red', '4px 8px', '0 auto',
  'var(--brand, #445566)', 'var(--missing, 12px)', 'var(--theme-fg)',
  'env(safe-area-inset-top, 0px)', 'env(unknown-inset)', 'env(unknown-inset, 3px)',
  'initial', 'inherit', 'unset', 'revert', 'none', 'block', 'inline-block', 'flex',
  '  12px  ', '0.75',
];
const IMP_TAGS = ['', '!important', ' ! important ', '! important'];

function randomDeclEntry() {
  const prop = pick(PROPS);
  const value = `${pick(VALUES)}${chance(1, 3) ? pick(IMP_TAGS) : ''}`;
  const important = chance(1, 5);
  return [prop, value, important];
}

function randomRule(step, idx) {
  const selectors = [
    '.a', '.b', '.c', '.item', '.p', '#hot', 'div', 'span', 'section', '[data-k="on"]',
    '.a.b', 'div .c', '.p > .item', '.a:hover', '::before', '.item::after', '.c::before',
    ':not(.b)',
  ];
  const selCount = 1 + (rnd() % 2);
  let selector = pick(selectors);
  for (let s = 1; s < selCount; s += 1) selector += `, ${pick(selectors)}`;
  const declCount = rnd() % 7;
  const declarations = [];
  for (let d = 0; d < declCount; d += 1) declarations.push(randomDeclEntry());
  const rule = { selector, declarations, order: (step % 9) * 3 + idx * 0.5 };
  if (chance(1, 8)) rule.media = '(min-width: 800px)';
  return rule;
}

function makeInitialRules() {
  const base = [
    { selector: '.a', declarations: [['color', '#112233', false], ['--brand', '#aa3300', false]] },
    { selector: '.b', declarations: [['backgroundColor', '#fafafa', false], ['fontSize', '15px !important', false]] },
    { selector: '.c', declarations: [['margin', '4px 8px', false], ['border', '1px solid #222', false]] },
    { selector: 'div', declarations: [['paddingTop', '3px', false], ['--theme-fg', 'var(--brand)', false]] },
    { selector: 'span', declarations: [['lineHeight', '1.4', false], ['color', 'var(--theme-fg, green)', false]] },
    { selector: '::before', declarations: [['content', '"x"', false], ['color', 'red', false]] },
    { selector: '.item::after', declarations: [['opacity', '0.5', false], ['width', '10px !important', false]] },
  ];
  for (let i = 0; i < 16; i += 1) base.push(randomRule(0, i + 10));
  return base;
}

function buildTree(step) {
  const classes = ['a', 'b', 'c', 'item', 'p alt', 'a b', 'c item'];
  const tags = ['DIV', 'SPAN', 'SECTION', 'P', 'H1'];
  const makeBranch = (depth, g) => {
    const tag = tags[(g + depth) % tags.length];
    const attrs = chance(1, 4) ? { 'data-k': chance(1, 2) ? 'on' : 'off' } : {};
    const style = {};
    const inlineCount = rnd() % 4;
    for (let i = 0; i < inlineCount; i += 1) {
      const [p, v, imp] = randomDeclEntry();
      if (!p.startsWith('--') || chance(1, 2)) style[p] = imp ? `${v} !important` : v;
    }
    if (chance(1, 10)) style['--custom-camel'] = `${pick(VALUES)} !important`;
    const node = el(tag, {
      className: pick(classes),
      id: chance(1, 25) ? 'hot' : '',
      attributes: attrs,
      style,
      pseudoElements: chance(1, 3) ? ['::before'] : (chance(1, 3) ? ['::after'] : []),
      children: [],
    });
    if (depth < 3) {
      const kids = 1 + (rnd() % 4);
      for (let k = 0; k < kids; k += 1) node.childNodes.push(makeBranch(depth + 1, g * 4 + k + step));
    }
    return node;
  };
  const roots = [];
  const groups = 6 + (step % 4);
  for (let g = 0; g < groups; g += 1) roots.push(makeBranch(0, g));
  return doc(roots);
}

function treeOptions(uaDefaults) {
  return {
    viewport: { ...VIEWPORT },
    defaultFontSize: 16,
    uaDefaults,
    schemaRev: 3,
    safeAreaInsets: { top: 5, right: 6, bottom: 7, left: 8 },
    media: { ...MEDIA },
    pseudoElements: PSEUDOS,
  };
}

function allRowIndices(root) {
  const { entries, pseudoEntries } = collectTreeEntries(root, { pseudoElements: PSEUDOS });
  return [...entries.map((e) => e.index), ...pseudoEntries.map((e) => e.index)];
}

function makeSession(core) {
  const handle = core.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  function writeInput(bytes) {
    const ptr = core.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, 'input ensure');
    if (bytes.length > 0) new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }
  function readBytes(ptr, len) {
    return len === 0 ? new Uint8Array(0) : new Uint8Array(core.memory.buffer, ptr, len).slice();
  }
  return {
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
      return {
        nodeCount,
        recomputedCount: core.air_style_recomputed_count(handle) >>> 0,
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

const BYTE_KEYS = ['records', 'errors', 'sideBytes', 'sgp1', 'sct1', 'scx1', 'scr1'];

function assertRawOutputsEqual(actual, expected, label) {
  assert.equal(actual.nodeCount, expected.nodeCount, `${label}: nodeCount`);
  for (const key of BYTE_KEYS) {
    assert.deepStrictEqual(actual[key], expected[key], `${label}: ${key}`);
  }
}

async function instantiateFromPath(wasmPath) {
  const bytes = fs.readFileSync(wasmPath);
  const mod = await WebAssembly.compile(bytes);
  return new WebAssembly.Instance(mod, {}).exports;
}

test('M1018 RUSTDECLPRE: new dist wasm matches pinned baseline wasm byte-for-byte on full and dirty resolve', async () => {
  assert.equal(
    createHash('sha256').update(NEW_WASM_BYTES).digest('hex'),
    EXPECTED_NEW_SHA256,
    'dist wasm sha256 pin',
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1018-base-wasm-'));
  const baseWasmPath = path.join(tmpDir, 'base_audit_core.wasm');
  const sessionTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1018-wasm-inst-'));
  let tmpModuleUrl = null;
  try {
    const shown = spawnSync('git', ['show', `${BASE_SHA}:crates/audit-core/dist/audit_core.wasm`], {
      cwd: REPO_ROOT,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(shown.status, 0, `git show baseline wasm failed: ${shown.stderr}`);
    fs.writeFileSync(baseWasmPath, shown.stdout);
    fs.writeFileSync(path.join(sessionTmpDir, 'new_audit_core.wasm'), NEW_WASM_BYTES);
    tmpModuleUrl = pathToFileURL(path.join(sessionTmpDir, 'new_audit_core.wasm')).href;

    const baseCore = await instantiateFromPath(baseWasmPath);
    const newCore = await instantiateFromPath(path.join(sessionTmpDir, 'new_audit_core.wasm'));
    assert.equal(typeof tmpModuleUrl, 'string');

    const baseExportCount = Object.keys(baseCore).length;
    const newExportCount = Object.keys(newCore).length;
    assert.equal(newExportCount, baseExportCount, 'export count unchanged');
    assert.equal(newCore.air_core_abi_version(), baseCore.air_core_abi_version(), 'ABI version');
    assert.equal(newCore.air_core_capabilities(), baseCore.air_core_capabilities(), 'capabilities');
    assert.equal(newExportCount, 325, '325 total exports');
    assert.equal(newCore.air_core_abi_version(), 5, 'ABI 5');
    assert.equal(newCore.air_core_capabilities() >>> 0, 0x7ffffffe, 'caps 0x7ffffffe');

    const basePersistent = makeSession(baseCore);
    const baseFresh = makeSession(baseCore);
    const newPersistent = makeSession(newCore);
    const newDirtyVsBaseFull = makeSession(newCore);
    const newFreshFull = makeSession(newCore);

    try {
      let rules = makeInitialRules();
      const initialApr1 = encodeKernelRules(rules);
      for (const s of [basePersistent, baseFresh, newPersistent, newDirtyVsBaseFull, newFreshFull]) {
        s.registerRules(initialApr1);
      }

      let root = buildTree(0);
      let prevTreeBytes = null;
      let uaDefaults = true;
      let stepsRun = 0;
      let dirtyCalls = 0;

      for (let step = 0; step < 240; step += 1) {
        const op = step % 12;
        let ruleChanged = false;
        if (op === 0 || op === 5) {
          rules = rules.map((r, i) => (i % 3 === 0 ? randomRule(step, i) : r));
          if (chance(1, 2)) rules.push(randomRule(step, rules.length));
          ruleChanged = true;
        } else if (op === 3 && rules.length > 4) {
          rules = rules.slice(0, Math.max(4, rules.length - (1 + (rnd() % 4))));
          ruleChanged = true;
        }

        const uaNext = op === 7 ? !uaDefaults : uaDefaults;
        if (uaNext !== uaDefaults || chance(1, 5)) {
          root = buildTree(step + 1);
          uaDefaults = uaNext;
        } else {
          // Mutate a handful of nodes in place, replacing style objects to keep
          // JS-side inline encoding caches coherent.
          const all = [];
          const walk = (n) => { if (n.nodeType === 1) all.push(n); for (const c of n.childNodes) walk(c); };
          walk(root);
          const edits = 1 + (rnd() % 6);
          for (let e = 0; e < edits; e += 1) {
            const n = pick(all);
            const nextStyle = { ...n.style };
            const [p, v, imp] = randomDeclEntry();
            const key = p.startsWith('--') || !p.includes('-') ? p : p.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            if (chance(1, 4)) delete nextStyle[key];
            else nextStyle[key] = imp ? `${v} !important` : v;
            if (chance(1, 5)) {
              nextStyle[`--local${rnd() % 4}`] = chance(1, 4) ? 'initial' : pick(VALUES);
            }
            n.style = nextStyle;
            if (chance(1, 4)) {
              const cls = new Set(String(n.className || '').split(/\s+/).filter(Boolean));
              const c = pick(['a', 'b', 'c', 'item', 'alt']);
              if (cls.has(c)) cls.delete(c); else cls.add(c);
              n.className = [...cls].join(' ');
            }
            if (chance(1, 5)) n.__pseudoElements = chance(1, 2) ? ['::before'] : [];
          }
        }
        linkParents(root);

        const apr1 = encodeKernelRules(rules);
        const treeBytes = encodeTreeV2(root, treeOptions(uaDefaults));

        if (ruleChanged || prevTreeBytes === null) {
          basePersistent.registerRules(apr1);
          newPersistent.registerRules(apr1);
          assert.equal(basePersistent.setTree(treeBytes), 0, `step ${step} base persistent full setTree`);
          assert.equal(newPersistent.setTree(treeBytes), 0, `step ${step} new persistent full setTree`);
          assert.equal(basePersistent.resolve(), 0, `step ${step} base persistent full resolve`);
          assert.equal(newPersistent.resolve(), 0, `step ${step} new persistent full resolve`);
          dirtyCalls += 1;
        } else {
          const rowCount = allRowIndices(root).length;
          const hints = [];
          const hintCount = rnd() % 25;
          for (let h = 0; h < hintCount; h += 1) hints.push(rnd() % Math.max(1, rowCount));
          assert.equal(basePersistent.setTreePacked(treeBytes, hints), 0, `step ${step} base dirty setTree`);
          assert.equal(newPersistent.setTreePacked(treeBytes, hints), 0, `step ${step} new dirty setTree`);
          assert.equal(basePersistent.resolve(), 0, `step ${step} base dirty resolve`);
          assert.equal(newPersistent.resolve(), 0, `step ${step} new dirty resolve`);
          dirtyCalls += 1;
        }

        // Fresh full resolve sessions (cold precompute table each step).
        baseFresh.registerRules(apr1);
        newFreshFull.registerRules(apr1);
        assert.equal(baseFresh.setTree(treeBytes), 0);
        assert.equal(newFreshFull.setTree(treeBytes), 0);
        assert.equal(baseFresh.resolve(), 0);
        assert.equal(newFreshFull.resolve(), 0);

        // New dirty from its own cache vs baseline fresh full.
        newDirtyVsBaseFull.registerRules(apr1);
        assert.equal(newDirtyVsBaseFull.setTree(treeBytes), 0);
        assert.equal(newDirtyVsBaseFull.resolve(), 0);

        const basePersistentSnap = basePersistent.snapshot();
        const baseFreshSnap = baseFresh.snapshot();
        const newPersistentSnap = newPersistent.snapshot();
        const newDirtyVsBaseFullSnap = newDirtyVsBaseFull.snapshot();
        const newFreshFullSnap = newFreshFull.snapshot();

        assertRawOutputsEqual(basePersistentSnap, baseFreshSnap, `step ${step} base dirty vs base fresh`);
        assertRawOutputsEqual(newPersistentSnap, baseFreshSnap, `step ${step} new dirty/full vs base fresh`);
        assertRawOutputsEqual(newDirtyVsBaseFullSnap, baseFreshSnap, `step ${step} new always-full vs base fresh`);
        assertRawOutputsEqual(newFreshFullSnap, baseFreshSnap, `step ${step} new fresh full vs base fresh`);
        assert.equal(newPersistentSnap.recomputedCount, basePersistentSnap.recomputedCount, `step ${step} recomputedCount`);
        stepsRun += 1;
        prevTreeBytes = treeBytes;
      }

      assert.ok(stepsRun >= 200, `ran ${stepsRun} parity steps`);
      assert.ok(dirtyCalls >= 200, `ran ${dirtyCalls} dirty/packed steps`);
    } finally {
      basePersistent.dispose();
      baseFresh.dispose();
      newPersistent.dispose();
      newDirtyVsBaseFull.dispose();
      newFreshFull.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(sessionTmpDir, { recursive: true, force: true });
  }
});
