/**
 * M1065 RUSTCOMPLEXMEMO: byte-for-byte differential guard for per-resolve
 * memoization of branching complex selector backtracking in
 * `crates/audit-style-kernel/src/selector.rs` (+ `cascade.rs`).
 *
 * Loads baseline core wasm from pinned 40-char commit `ea3f87a66bc56bc07e75fc797aeda3e863820555`
 * via `git show <sha>:crates/audit-core/dist/audit_core.wasm` (removed in `finally`)
 * and compares all `air_style_*` raw outputs (status, nodeCount, StyleRecord
 * words, error words, UST1 side bytes/words, sgp1, sct1, scx1, scr1) across
 * multiple small/medium tree fixtures under complex selector tables:
 *  - descendant ` ` / child `>` / general sibling `~` / adjacent `+` chains
 *    (`.a .b .c .d`, `.x .x .x .x .leaf`, `.a ~ .b ~ .c > .d`, etc.);
 *  - `:not(...)` / `:is(...)` / `:where(...)` nested complex selectors;
 *  - single-compound and pure `>`/`+` selectors (non-memoized fast paths);
 *  - pseudo-element rules (`::before` / `::after`) with branching prefixes;
 *  - matching and non-matching media rules;
 *  - full resolves plus <= 15 random dirty steps per rule set (<= 25 budget).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeTreeV2, collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const BASELINE_WASM_REL = 'crates/audit-core/dist/audit_core.wasm';
const CURRENT_WASM_PATH = path.join(REPO_ROOT, BASELINE_WASM_REL);

const VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const MEDIA = Object.freeze({
  pointer: 'fine',
  hover: 'hover',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'no-preference',
  aspectRatio: 0,
});

const CLASSES = ['a', 'b', 'c', 'd', 'e', 'x', 'item', 'card', 'leaf'];
const TAGS = ['div', 'section', 'span', 'article', 'p', 'button'];

function instantiateCore(wasmBytes) {
  const module = new WebAssembly.Module(new Uint8Array(wasmBytes));
  return new WebAssembly.Instance(module, {}).exports;
}

function linkParents(node) {
  for (const child of node.childNodes || []) {
    child.parentNode = node;
    linkParents(child);
  }
  return node;
}

function el(tagName, opts = {}) {
  const node = {
    tagName,
    nodeType: 1,
    className: opts.className ?? '',
    id: opts.id ?? '',
    attributes: { ...(opts.attributes || {}) },
    style: { ...(opts.style || {}) },
    textContent: opts.textContent || '',
    childNodes: opts.children || [],
  };
  if (opts.pseudoElements) node.__pseudoElements = opts.pseudoElements;
  return node;
}

function treeOptions() {
  return {
    viewport: { ...VIEWPORT },
    defaultFontSize: 16,
    uaDefaults: true,
    schemaRev: 3,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    media: { ...MEDIA },
  };
}

function makeRng(seed) {
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function pickClasses(rng, count) {
  const out = new Set();
  while (out.size < count) {
    out.add(CLASSES[Math.floor(rng() * CLASSES.length)]);
  }
  return Array.from(out).join(' ');
}

function buildChainFixture(seed) {
  const rng = makeRng(seed);
  const chain = [];
  let parent = el('main', { id: 'root', className: 'a x root-wrap' });
  chain.push(parent);
  for (let depth = 1; depth <= 12; depth += 1) {
    const kids = [];
    const chosen = Math.floor(rng() * 4);
    for (let sib = 0; sib < 4; sib += 1) {
      const classes = sib === chosen
        ? `a b ${depth % 3 === 0 ? 'x c' : 'd'}`
        : pickClasses(rng, 2);
      const child = el(TAGS[(depth + sib) % TAGS.length], {
        className: classes,
        id: depth === 4 && sib === chosen ? 'mid-anchor' : '',
        attributes: { 'data-k': sib === chosen ? 'yes' : `k${sib}` },
        children: depth < 12 && sib !== chosen && rng() < 0.25
          ? [el('i', { className: 'a leaf' })]
          : [],
        pseudoElements: sib === chosen && depth % 5 === 0 ? ['before'] : undefined,
      });
      kids.push(child);
    }
    parent.childNodes = kids;
    parent = kids[chosen];
    chain.push(parent);
  }
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [chain[0]],
  });
}

function buildWideFixture(seed) {
  const rng = makeRng(seed);
  const branches = [];
  for (let b = 0; b < 4; b += 1) {
    const items = [];
    for (let i = 0; i < 14; i += 1) {
      const inner = [];
      for (let j = 0; j < 3; j += 1) {
        inner.push(el(j % 2 === 0 ? 'span' : 'em', {
          className: `${CLASSES[(i + j + b) % 6]} ${j === 0 ? 'item' : 'card'}`,
          attributes: { 'data-k': j === 0 ? 'yes' : 'no' },
          pseudoElements: (i + j + b) % 9 === 0 ? ['after'] : undefined,
        }));
      }
      items.push(el(i % 3 === 0 ? 'div' : 'section', {
        className: `${i % 4 === 0 ? 'a card' : 'x item'} ${CLASSES[(i * 2 + b) % CLASSES.length]}`,
        id: b === 0 && i === 3 ? 'item-3' : '',
        attributes: { 'data-k': i % 2 === 0 ? 'yes' : 'odd', title: `t-${i % 5}` },
        children: inner,
        pseudoElements: i % 6 === 0 ? ['before', 'after'] : undefined,
      }));
    }
    branches.push(el('div', { className: `branch b${b} ${b % 2 === 0 ? 'a' : 'c'}`, children: items }));
  }
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [el('div', { id: 'root', className: 'a wrap', children: branches })],
  });
}

function buildRandomFixture(seed) {
  const rng = makeRng(seed);
  let budget = 110;
  function makeNode(depth) {
    const tag = TAGS[Math.floor(rng() * TAGS.length)];
    const kids = [];
    if (depth < 6 && budget > 0) {
      const n = 1 + Math.floor(rng() * 4);
      for (let k = 0; k < n && budget > 0; k += 1) {
        budget -= 1;
        kids.push(makeNode(depth + 1));
      }
    }
    return el(tag, {
      className: pickClasses(rng, 1 + Math.floor(rng() * 3)),
      id: rng() < 0.08 ? 'item-3' : '',
      attributes: { 'data-k': rng() < 0.5 ? 'yes' : 'odd' },
      children: kids,
      pseudoElements: rng() < 0.05 ? ['before'] : undefined,
    });
  }
  const root = makeNode(0);
  root.id = 'root';
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [el('main', { className: 'a x doc-main', children: [root] })],
  });
}

function buildDescOnlyRules() {
  const selectors = [
    '.a .b .c .d',
    '.a .b .c',
    '.x .a .b .d',
    '.a .c .a .c .d',
    '.a > .b .c > .d',
    '#root .a .c .leaf',
    '.card .item .item',
    '.a:not(.b .c) .d',
    '.a .b:is(.c .d, .x .d)',
    '.x .where-test:where(.b .c, .d)',
    'div.a .b span.c',
    '[data-k="yes"] .b .c',
    '.a .b[data-k^="y"] .d',
    '.a:hover .b .c',
    '.b',
    '.a > .b',
  ];
  const palette = ['#102030', '#203040', '#304050', '#405060', '#506070'];
  return selectors.map((selector, i) => ({
    selector,
    declarations: {
      '--accent': palette[i % palette.length],
      color: `var(--accent, #000000)`,
      'margin-top': `${(i % 7) + 1}px`,
      opacity: `${((i % 9) + 1) / 10}`,
    },
  }));
}

function buildBranchingRules() {
  const rules = buildDescOnlyRules().map((r, i) => ({
    selector: r.selector,
    declarations: { ...r.declarations, color: i % 2 === 0 ? `var(--accent)` : '#112233' },
  }));
  const extra = [
    '.a ~ .b ~ .c .d',
    '.a + .b .c',
    '.a .b + .c ~ .d',
    '.x ~ .y .a .z',
    '.a > .b ~ .c + .d',
    '.a:first-child .b .c',
    '.a .b:nth-child(2n) .c',
    '.a ~ .b:last-of-type',
    '.a ~ .b::before',
    '.a .b .c::before',
    '.a .b::after',
    '.d > .e ~ .f::after',
    '.a .b, .c .d .e',
  ];
  extra.forEach((selector, i) => {
    rules.push({
      selector,
      declarations: {
        '--accent': '#445566',
        color: i % 3 === 0 ? 'var(--accent)' : '#223344',
        'padding-left': `${i + 1}px`,
      },
    });
  });
  rules.push({
    selector: '.a .b .c .d',
    media: '(min-width: 5000px)',
    declarations: { color: '#ff0000' },
  });
  rules.push({
    selector: '.a .b .c',
    media: { minWidth: 400 },
    declarations: { color: '#00aa44', 'border-top-width': '3px' },
  });
  return rules;
}

function makeSession(core) {
  const handle = core.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0);
  function writeInput(bytes) {
    const ptr = core.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0);
    if (bytes.length > 0) new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }
  function readBytes(ptr, len) {
    if (len === 0) return new Uint8Array(0);
    return new Uint8Array(core.memory.buffer, ptr, len).slice();
  }
  function readWords(ptr, wordCount) {
    if (wordCount === 0) return new Uint32Array(0);
    return new Uint32Array(core.memory.buffer, ptr, wordCount).slice();
  }
  function snapshot(status) {
    const nodeCount = core.air_style_node_count(handle) >>> 0;
    const sideLen = core.air_style_side_bytes_len(handle) >>> 0;
    const sidePtr = core.air_style_side_bytes_ptr(handle) >>> 0;
    return {
      status,
      nodeCount,
      styles: readWords(core.air_style_styles_ptr(handle) >>> 0, nodeCount * 128),
      errors: readWords(core.air_style_errors_ptr(handle) >>> 0, nodeCount),
      sideBytes: readBytes(sidePtr, sideLen),
      sgp1: readBytes(core.air_style_svg_paint_ptr(handle) >>> 0, core.air_style_svg_paint_len(handle) >>> 0),
      sct1: readBytes(core.air_style_content_ptr(handle) >>> 0, core.air_style_content_len(handle) >>> 0),
      scx1: readBytes(core.air_style_extras_ptr(handle) >>> 0, core.air_style_extras_len(handle) >>> 0),
      scr1: readBytes(core.air_style_custom_props_ptr(handle) >>> 0, core.air_style_custom_props_len(handle) >>> 0),
    };
  }
  return {
    registerRules(apr1) {
      const ptr = writeInput(apr1);
      assert.equal(core.air_style_register_rules(handle, ptr, apr1.length) >>> 0, 0);
    },
    setTree(treeBytes, dirtyIndices = null) {
      if (!dirtyIndices) {
        const ptr = writeInput(treeBytes);
        return core.air_style_set_tree(handle, ptr, treeBytes.length) >>> 0;
      }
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
    },
    resolve() {
      return snapshot(core.air_style_resolve(handle) >>> 0);
    },
    dispose() {
      core.air_style_session_free(handle);
    },
  };
}

function assertSnapshotsEqual(actual, expected, label) {
  assert.equal(actual.status, expected.status, `${label}: resolve status`);
  assert.equal(actual.nodeCount, expected.nodeCount, `${label}: nodeCount`);
  assert.deepStrictEqual(actual.styles, expected.styles, `${label}: StyleRecord words`);
  assert.deepStrictEqual(actual.errors, expected.errors, `${label}: error words`);
  assert.ok(actual.sideBytes.length > 64, `${label}: non-empty UST1 side payload`);
  assert.deepStrictEqual(actual.sideBytes, expected.sideBytes, `${label}: UST1 side bytes`);
  const wordsOf = (u8) => new Uint32Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 2);
  assert.deepStrictEqual(wordsOf(actual.sideBytes), wordsOf(expected.sideBytes), `${label}: UST1 side table words`);
  assert.deepStrictEqual(actual.sgp1, expected.sgp1, `${label}: sgp1`);
  assert.deepStrictEqual(actual.sct1, expected.sct1, `${label}: sct1`);
  assert.deepStrictEqual(actual.scx1, expected.scx1, `${label}: scx1`);
  assert.deepStrictEqual(actual.scr1, expected.scr1, `${label}: scr1`);
}

function mutateRandom(root, rng, step, seed) {
  const entries = collectTreeEntries(root, treeOptions()).entries.filter((e) => e.isElement);
  const dirty = [];
  const touches = 2 + (step % 4);
  for (let t = 0; t < touches; t += 1) {
    const entry = entries[Math.floor(rng() * entries.length)];
    const n = entry.node;
    const kind = (step + t + seed) % 5;
    if (kind === 0) {
      n.className = `${rng() < 0.5 ? 'a' : 'x'} ${CLASSES[Math.floor(rng() * CLASSES.length)]}`;
    } else if (kind === 1) {
      n.className = `${n.className} b`;
    } else if (kind === 2) {
      n.attributes['data-k'] = rng() < 0.5 ? 'yes' : `mut-${step}`;
    } else if (kind === 3) {
      n.style = { ...(n.style || {}), 'margin-top': `${(step % 9) + 1}px` };
    } else {
      n.id = rng() < 0.3 ? 'mid-anchor' : '';
    }
    dirty.push(entry.index);
  }
  return Array.from(new Set(dirty)).sort((a, b) => a - b);
}

test('M1065 complex selector per-resolve memo matches baseline wasm byte-for-byte (full + <=25 dirty steps)', () => {
  const t0 = Date.now();
  assert.equal(BASELINE_COMMIT.length, 40);
  const baselineWasm = execFileSync('git', ['show', `${BASELINE_COMMIT}:${BASELINE_WASM_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1065-cxmemo-base-'));
  try {
    const tmpFile = path.join(tmpDir, 'baseline_audit_core.wasm');
    fs.writeFileSync(tmpFile, baselineWasm);
    const baselineCore = instantiateCore(fs.readFileSync(tmpFile));
    const currentCore = instantiateCore(fs.readFileSync(CURRENT_WASM_PATH));

    assert.equal(currentCore.air_core_abi_version(), 5);
    assert.equal(currentCore.air_core_capabilities() >>> 0, 0x7ffffffe);
    assert.equal(baselineCore.air_core_abi_version(), 5);
    assert.equal(baselineCore.air_core_capabilities() >>> 0, 0x7ffffffe);

    const fixtures = [
      { name: 'chain', root: buildChainFixture(101) },
      { name: 'wide', root: buildWideFixture(202) },
      { name: 'random', root: buildRandomFixture(303) },
    ];
    const ruleSets = [
      { name: 'desc-only', rules: buildDescOnlyRules(), dirtySteps: 15 },
      { name: 'branching', rules: buildBranchingRules(), dirtySteps: 12 },
    ];

    for (let fi = 0; fi < fixtures.length; fi += 1) {
      const fixture = fixtures[fi];
      for (const rs of ruleSets) {
        const root = fixture.root;
        const apr1 = encodeKernelRules(rs.rules);
        const baseSession = makeSession(baselineCore);
        const currSession = makeSession(currentCore);
        const rng = makeRng(7000 + fi * 131 + (rs.name === 'branching' ? 17 : 0));
        try {
          baseSession.registerRules(apr1);
          currSession.registerRules(apr1);

          const fullTree = encodeTreeV2(root, treeOptions());
          assert.equal(baseSession.setTree(fullTree), 0);
          assert.equal(currSession.setTree(fullTree), 0);
          const fullBase = baseSession.resolve();
          const fullCurr = currSession.resolve();
          assertSnapshotsEqual(fullCurr, fullBase, `${fixture.name}/${rs.name} full`);
          assert.ok(fullCurr.styles.some((w) => w !== 0), `${fixture.name}/${rs.name} non-zero styles`);

          for (let step = 1; step <= rs.dirtySteps; step += 1) {
            const dirtyHint = mutateRandom(root, rng, step, fi * 11 + step);
            const dirtyTree = encodeTreeV2(root, treeOptions());
            const bStatus = baseSession.setTree(dirtyTree, dirtyHint);
            const cStatus = currSession.setTree(dirtyTree, dirtyHint);
            assert.equal(cStatus, bStatus, `${fixture.name}/${rs.name} step ${step} set_tree status`);
            assertSnapshotsEqual(
              currSession.resolve(),
              baseSession.resolve(),
              `${fixture.name}/${rs.name} dirty step ${step}`,
            );
          }
        } finally {
          baseSession.dispose();
          currSession.dispose();
        }
      }
    }

    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 15000, `differential test must run fast, took ${elapsedMs} ms`);
    console.log(`[M1065] selector-complex-memo differential passed in ${elapsedMs} ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
