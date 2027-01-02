/**
 * M1057 RUSTCANDIDX: byte-for-byte differential guard for candidate scratch
 * `Vec<u32>` reuse, borrowed `node_id_ref`, and zero-allocation tag bucket
 * lookup in `crates/audit-style-kernel/src/selector.rs` (+ `cascade.rs`).
 *
 * Loads baseline core wasm from pinned commit `8b99aaf57266fbe8905eb563303737852ad44378`
 * (contains M1053) via `git show <sha>:crates/audit-core/dist/audit_core.wasm`
 * and compares all `air_style_*` raw outputs (status, nodeCount, StyleRecord
 * words, error words, UST1 side bytes/words, sgp1, sct1, scx1, scr1) on:
 *  - full resolves across mixed-case ASCII / non-ASCII tag nodes, `#id` via
 *    both `id` field and attributes, multi-class, universal, pseudo-element
 *    (`::before` / `::after` / `::first-line`), combinator and media rules;
 *  - 24 steps of random dirty-subset resolves per scenario covering both
 *    incremental dirty-cache path (safe selectors) and fallback full path
 *    (structural/sibling rules present), plus deterministic full, empty-dirty,
 *    all-dirty, incremental-hint, hash-collision/case-tag and 1-byte mutation
 *    checks.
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
const BASELINE_COMMIT = '8b99aaf57266fbe8905eb563303737852ad44378';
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

const TAGS = [
  'div', 'DIV', 'DiV', 'span', 'SPAN', 'svg', 'SVG', 'section', 'SECTION',
  'html', 'HTML', 'article', 'p', 'P', 'h1', 'H1', 'a', 'A', 'custom-el', 'CUSTOM-EL',
];

const ID_POOL = ['item-0', 'item-1', 'item-7', 'main', 'row-3', '卡片', 'id-ü', ''];
const CLASS_POOL = ['a', 'b', 'card', 'item', 'first', 'last', 'café', '中文', 'wrap', 'plain', 'x'];
const PSEUDOS = ['::before', '::after', '::first-line'];
const PALETTE = ['#112233', '#445566', '#778899', '#aabbcc', '#123456', '#654321', '#abcdef', '#fedcba'];

function makeRng(initial) {
  let s = initial >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
}

function buildRules(structural) {
  const rules = [];
  const push = (selector, extra = {}) => {
    const i = rules.length;
    rules.push({
      selector,
      declarations: {
        'background-color': PALETTE[i % PALETTE.length],
        'border-top-width': `${(i % 7) + 1}px`,
        color: PALETTE[(i + 3) % PALETTE.length],
        'font-size': `${(i % 5) + 10}px`,
        'margin-left': `${(i % 6)}px`,
        ...extra,
      },
    });
  };

  for (let i = 0; i < 240; i += 1) {
    const tag = TAGS[(i * 5) % TAGS.length];
    const id = ID_POOL[(i * 3) % ID_POOL.length];
    const c1 = CLASS_POOL[(i * 7) % CLASS_POOL.length];
    const c2 = CLASS_POOL[(i * 11 + 3) % CLASS_POOL.length];
    const extra = { 'border-left-width': `${(i % 4) + 1}px` };
    switch (i % 10) {
      case 0:
        push(id ? `#${id}.${c1}` : `.${c1}.${c2}`, extra);
        break;
      case 1:
        push(`${tag}.${c1}.${c2}`, extra);
        break;
      case 2:
        push(i % 20 === 2 ? `${tag}#missing-${i}` : `${tag}.${c1}`, extra);
        break;
      case 3:
        push(`[data-miss-${i % 17}="${i}"]`, extra);
        break;
      case 4:
        push(`.${c1}.${c2}[data-kind="row"]`, extra);
        break;
      case 5:
        push(`${tag}.${c1}::before`, { ...extra, content: '"b"' });
        break;
      case 6:
        push(`${tag}#miss-${i}::after`, { ...extra, content: '"a"' });
        break;
      case 7:
        push(`.wrap > ${tag}.${c1}`, extra);
        break;
      case 8:
        push(`.card ${c1 === 'card' ? tag : '.' + c2}`, { ...extra, opacity: `${((i % 8) + 1) / 10}` });
        break;
      default:
        push(`[data-miss-a="${c1}-${i}"]`, extra);
        break;
    }
    if (i % 19 === 0) {
      push(`${tag}.${c2}::first-line`, { ...extra, color: PALETTE[(i + 3) % PALETTE.length] });
    }
    if (i % 31 === 0) {
      push(`[data-rare-x="${i % 3}"]`, { ...extra });
    }
  }

  // Media-query rules and pseudo-element media combinations.
  rules.push({
    selector: 'div.item',
    declarations: { color: '#101010', 'font-size': '15px' },
    media: '(min-width: 1000px)',
  });
  rules.push({
    selector: 'DIV.card::before',
    declarations: { color: '#202020' },
    media: '(max-width: 1400px)',
  });

  if (structural) {
    for (let i = 0; i < 12; i += 1) {
      const tag = TAGS[(i * 7) % TAGS.length];
      push(`${tag}.${CLASS_POOL[i % CLASS_POOL.length]}:first-child`, { color: '#777777' });
      if (i % 4 === 0) push(`div.item:nth-child(2n)`, { color: '#666666' });
    }
  }
  return rules;
}

function buildTree(seed) {
  const rng = makeRng(0x9e3779b9 ^ (seed * 2654435761));
  const branches = [];
  for (let b = 0; b < 8; b += 1) {
    const r0 = rng();
    const tag = TAGS[r0 % TAGS.length];
    const kids = [];
    const leafCount = 10 + (b % 4);
    for (let k = 0; k < leafCount; k += 1) {
      const r = rng();
      const ltag = TAGS[(r >>> 2) % TAGS.length];
      const id = r % 3 === 0 ? ID_POOL[(r >>> 3) % ID_POOL.length] : '';
      const attrs = { 'data-kind': r % 2 === 0 ? 'row' : 'col' };
      if (r % 4 === 0) attrs['data-rare-x'] = `${(r >>> 5) % 3}`;
      if (r % 9 === 0) attrs.id = `attr-${(r >>> 5) % 6}`;
      if (r % 6 === 0) attrs.ID = `attr-upper-${(r >>> 7) % 5}`;
      const cls = [];
      for (let c = 0; c < (r % 4); c += 1) {
        cls.push(CLASS_POOL[((r >>> (c * 3 + 2)) >>> 0) % CLASS_POOL.length]);
      }
      kids.push(el(ltag, {
        id,
        className: cls.join(' '),
        attributes: attrs,
        style: r % 13 === 0 ? { 'margin-left': '3px', 'border-top-width': '2px' } : {},
        pseudoElements: r % 11 === 0 ? ['::before'] : (r % 23 === 0 ? ['::after'] : undefined),
        children: [],
      }));
    }
    branches.push(el(tag, {
      id: b === 0 ? 'main' : (b % 4 === 0 ? `branch-${b % 9}` : ''),
      className: `wrap branch b${b % 5} ${b % 3 === 0 ? 'card' : 'plain'}`,
      attributes: { 'data-kind': b % 2 === 0 ? 'row' : 'col' },
      children: kids,
    }));
  }
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [
      el('HTML', {
        id: 'html-root',
        className: 'wrap html',
        children: [el('body', { className: 'wrap body', children: branches })],
      }),
    ],
  });
}

function treeOptions(extra = {}) {
  return {
    viewport: { ...VIEWPORT },
    defaultFontSize: 16,
    uaDefaults: false,
    schemaRev: 3,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    media: { ...MEDIA },
    ...extra,
  };
}

function mutateRandomNodes(root, step, seed, dirtyMode) {
  const rng = makeRng((seed * 0x85ebca6b + step * 0xc2b2ae35) >>> 0 || 1);
  const elements = collectTreeEntries(root).entries.filter((e) => e.isElement);
  const leaves = elements.filter((e) => (e.node.childNodes || []).length === 0);
  const dirty = [];
  const count = dirtyMode === 'small' ? 2 + (rng() % 8) : dirtyMode === 'medium' ? 15 + (rng() % 50) : 5 + (rng() % 30);
  const pool = dirtyMode === 'small' ? leaves : elements;
  for (let k = 0; k < count; k += 1) {
    const entry = pool[rng() % pool.length];
    const n = entry.node;
    const kind = rng() % 6;
    if (kind === 0) {
      n.id = ID_POOL[rng() % ID_POOL.length];
      dirty.push(entry.index);
    } else if (kind === 1) {
      n.attributes.id = ID_POOL[rng() % ID_POOL.length];
      dirty.push(entry.index);
    } else if (kind === 2) {
      n.className = `${CLASS_POOL[rng() % CLASS_POOL.length]} ${CLASS_POOL[rng() % CLASS_POOL.length]}`;
      dirty.push(entry.index);
    } else if (kind === 3) {
      n.attributes['data-kind'] = rng() % 2 === 0 ? 'row' : 'col';
      dirty.push(entry.index);
    } else if (kind === 4) {
      n.style = { ...n.style, 'border-top-width': `${1 + (rng() % 5)}px` };
      dirty.push(entry.index);
    } else {
      n.attributes.title = `t-${rng() % 17}`;
      dirty.push(entry.index);
    }
  }
  if (step % 29 === 0) {
    const entry = elements[Math.floor(rng() % elements.length)];
    entry.node.className = `${entry.node.className} extra-${step % 7}`.trim();
    dirty.push(entry.index);
  }
  return dirty;
}

function allRowIndices(root) {
  const { entries, pseudoEntries } = collectTreeEntries(root);
  return [...entries.map((e) => e.index), ...pseudoEntries.map((e) => e.index)];
}

function mutateDeterministic(root, tag) {
  const elements = collectTreeEntries(root).entries.filter((e) => e.isElement);
  const dirty = [];
  const count = Math.min(elements.length, 18);
  for (let k = 0; k < count; k += 1) {
    const entry = elements[(k * 11 + tag) % elements.length];
    const n = entry.node;
    switch (k % 5) {
      case 0:
        n.id = ID_POOL[(k + tag) % ID_POOL.length];
        break;
      case 1:
        n.attributes.id = ID_POOL[(k * 3 + tag) % ID_POOL.length];
        break;
      case 2:
        n.className = `${CLASS_POOL[(k + tag) % CLASS_POOL.length]} ${CLASS_POOL[(k * 5 + 1) % CLASS_POOL.length]}`;
        break;
      case 3:
        n.attributes['data-kind'] = (k + tag) % 2 === 0 ? 'row' : 'col';
        break;
      default:
        n.style = { ...n.style, 'border-top-width': `${1 + ((k + tag) % 5)}px` };
        break;
    }
    dirty.push(entry.index);
  }
  return dirty;
}

function buildCollisionTree() {
  const caseTags = ['div', 'DIV', 'DiV', 'dIv', 'span', 'SPAN', 'sPaN', 'svg', 'SVG', 'sVg', 'section', 'SECTION', 'SecTion'];
  const branches = caseTags.map((tag, i) => el(tag, {
    id: i % 3 === 0 ? 'main' : (i % 3 === 1 ? '' : `row-${i % 5}`),
    className: `branch ${CLASS_POOL[i % CLASS_POOL.length]} ${CLASS_POOL[(i * 3) % CLASS_POOL.length]} card`,
    attributes: {
      ...(i % 2 === 0 ? {} : { id: `attr-id-${i}` }),
      'data-kind': i % 2 === 0 ? 'row' : 'col',
      ...(i % 4 === 0 ? { 'data-rare-x': `${i % 3}` } : {}),
      ...(i % 5 === 0 ? { ID: `upper-${i}` } : {}),
    },
    pseudoElements: i % 3 === 0 ? ['::before', '::first-line'] : (i % 3 === 1 ? ['::after'] : undefined),
    children: [
      el(i % 2 === 0 ? 'div' : 'DiV', {
        className: 'item card a',
        attributes: { id: `child-id-${i}` },
        pseudoElements: ['::before'],
        children: [],
      }),
      el(i % 2 === 0 ? 'span' : 'SPAN', {
        className: 'peer',
        attributes: { 'data-kind': i % 2 === 0 ? 'row' : 'col' },
        pseudoElements: ['::after'],
        children: [],
      }),
    ],
  }));
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [el('HTML', { className: 'wrap', children: [el('body', { className: 'wrap', children: branches })] })],
  });
}

const COMBINATOR_RULES = [
  { selector: '.a + .b', declarations: { color: '#123123', 'margin-top': '17px' } },
  { selector: '.card ~ div', declarations: { 'background-color': '#321321', 'padding-top': '19px' } },
  { selector: '.wrap > .branch .item + span', declarations: { 'border-left-width': '23px', color: '#fedcba' } },
];

const COLLISION_RULES = [
  { selector: 'div', declarations: { color: '#110000', 'border-top-width': '2px' } },
  { selector: 'DIV', declarations: { 'background-color': '#220000', 'margin-left': '3px' } },
  { selector: 'dIv.item', declarations: { 'font-size': '18px', color: '#330000' } },
  { selector: 'SPAN', declarations: { 'border-left-width': '4px', opacity: '0.7' } },
  { selector: 'span.card', declarations: { 'margin-top': '6px' } },
  { selector: 'sPaN::before', declarations: { color: '#440000' }, media: '(min-width: 1000px)' },
  { selector: 'svg', declarations: { fill: '#555555' } },
  { selector: 'SVG::after', declarations: { opacity: '0.5' }, media: '(max-width: 1400px)' },
  { selector: '#main.div', declarations: { 'padding-top': '7px' } },
  { selector: '#main', declarations: { 'padding-left': '8px' } },
  { selector: '.a.card', declarations: { 'margin-right': '9px' } },
  { selector: '*', declarations: { 'border-bottom-style': 'solid' } },
  { selector: '.wrap > SECTION', declarations: { color: '#660000' } },
  ...COMBINATOR_RULES,
];

function runPairedStep(baseSession, currSession, root, dirtyHint, label) {
  const treeBytes = encodeTreeV2(root, treeOptions());
  const bStatus = baseSession.setTree(treeBytes, dirtyHint || undefined);
  const cStatus = currSession.setTree(treeBytes, dirtyHint || undefined);
  assert.equal(cStatus, bStatus, `${label}: dirty set_tree status`);
  const bSnap = baseSession.resolve();
  const cSnap = currSession.resolve();
  assertSnapshotsEqual(cSnap, bSnap, label);
  return cSnap;
}

test('M1057 candidate scratch Vec + zero-alloc id/tag lookup match baseline wasm byte-for-byte (full + 24 dirty steps + deterministic cases)', () => {
  const baselineWasm = execFileSync('git', ['show', `${BASELINE_COMMIT}:${BASELINE_WASM_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  const currentWasm = fs.readFileSync(CURRENT_WASM_PATH);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1057-candscratch-base-'));
  try {
    const tmpFile = path.join(tmpDir, 'baseline_audit_core.wasm');
    fs.writeFileSync(tmpFile, baselineWasm);
    const baselineCore = instantiateCore(fs.readFileSync(tmpFile));
    const currentCore = instantiateCore(currentWasm);

    assert.equal(currentCore.air_core_abi_version(), 5);
    assert.equal(currentCore.air_core_capabilities() >>> 0, 0x7ffffffe);
    assert.equal(baselineCore.air_core_abi_version(), 5);
    assert.equal(baselineCore.air_core_capabilities() >>> 0, 0x7ffffffe);

    const D = Buffer.from(currentWasm);
    const marker = Buffer.from('margin-bottommargin-left');
    const markerOffset = D.lastIndexOf(marker);
    assert.ok(markerOffset > 0, 'current wasm contains expected margin-bottommargin-left property table');
    const mutationOffset = markerOffset + 'margin-bottom'.length;
    assert.equal(D[mutationOffset], 0x6d, 'expected ASCII m at margin-left start');
    D[mutationOffset] = 0x6c;
    const outDir = path.join(REPO_ROOT, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const mutatedFile = path.join(outDir, `.m1057-mutant-${process.pid}.wasm`);
    fs.writeFileSync(mutatedFile, D);
    let mutatedCore;
    try {
      mutatedCore = instantiateCore(fs.readFileSync(mutatedFile));
    } finally {
      fs.rmSync(mutatedFile, { force: true });
    }

    const scenarios = [
      { name: 'dirty-path-safe', structural: false, dirtyMode: 'small', seed: 17 },
      { name: 'structural-fallback', structural: true, dirtyMode: 'large', seed: 91 },
      { name: 'mixed-medium-dirty', structural: false, dirtyMode: 'medium', seed: 53 },
    ];

    for (const scenario of scenarios) {
      const root = buildTree(scenario.seed);
      const apr1 = encodeKernelRules(buildRules(scenario.structural));

      const baseSession = makeSession(baselineCore);
      const currSession = makeSession(currentCore);
      try {
        baseSession.registerRules(apr1);
        currSession.registerRules(apr1);

        runPairedStep(baseSession, currSession, root, null, `${scenario.name} initial full resolve`);
        const fullCurr = currSession.resolve();
        assert.ok(fullCurr.errors.every((e) => e === 0), `${scenario.name} zero row errors`);
        assert.ok(fullCurr.styles.some((w) => w !== 0), `${scenario.name} non-zero styles`);

        for (let step = 1; step <= 24; step += 1) {
          const dirtyHint = mutateRandomNodes(root, step, scenario.seed, scenario.dirtyMode);
          runPairedStep(baseSession, currSession, root, dirtyHint, `${scenario.name} dirty resolve step ${step}`);
        }

        runPairedStep(baseSession, currSession, root, [], `${scenario.name} deterministic empty dirty after mutations`);
        runPairedStep(baseSession, currSession, root, null, `${scenario.name} deterministic full dirty=null after empty dirty`);
        const allDirty = allRowIndices(root);
        assert.ok(allDirty.length >= 50, `${scenario.name} allRowIndices covers normal and pseudo rows`);
        runPairedStep(baseSession, currSession, root, allDirty, `${scenario.name} fullTreeDirty (all row indices dirty hint)`);

        const hintDirty = mutateDeterministic(root, 7);
        runPairedStep(baseSession, currSession, root, hintDirty, `${scenario.name} incremental hint after fullTreeDirty`);
        const prevDirty = runPairedStep(baseSession, currSession, root, hintDirty, `${scenario.name} incremental hint before unchanged tree`);
        const repeatHint = runPairedStep(baseSession, currSession, root, null, `${scenario.name} unchanged full tree after hint`);
        assert.deepStrictEqual(repeatHint.styles, prevDirty.styles, `${scenario.name} unchanged tree resolve styles stable`);
      } finally {
        baseSession.dispose();
        currSession.dispose();
      }

      const bFresh = makeSession(baselineCore);
      const cFresh = makeSession(currentCore);
      try {
        bFresh.registerRules(apr1);
        cFresh.registerRules(apr1);
        const finalTree = encodeTreeV2(root, treeOptions());
        bFresh.setTree(finalTree);
        cFresh.setTree(finalTree);
        assertSnapshotsEqual(cFresh.resolve(), bFresh.resolve(), `${scenario.name} fresh full after 24 dirty steps`);
      } finally {
        bFresh.dispose();
        cFresh.dispose();
      }
    }

    {
      const root = buildCollisionTree();
      {
        const elements = collectTreeEntries(root).entries.filter((e) => e.isElement);
        const nullRule = [{ selector: '.m1057-no-such-class-xyz', declarations: { color: '#000000' } }];
        for (const combinatorRule of COMBINATOR_RULES) {
          const refSession = makeSession(baselineCore);
          const ruleSession = makeSession(baselineCore);
          try {
            refSession.registerRules(encodeKernelRules(nullRule));
            ruleSession.registerRules(encodeKernelRules([combinatorRule]));
            const treeBytes = encodeTreeV2(root, treeOptions());
            assert.equal(refSession.setTree(treeBytes), 0);
            assert.equal(ruleSession.setTree(treeBytes), 0);
            const refSnap = refSession.resolve();
            const ruleSnap = ruleSession.resolve();
            assert.equal(ruleSnap.status, 0);
            assert.equal(ruleSnap.nodeCount, refSnap.nodeCount);
            const hitCount = elements.filter((e) => {
              const start = e.index * 128;
              for (let w = 0; w < 128; w += 1) {
                if (ruleSnap.styles[start + w] !== refSnap.styles[start + w]) return true;
              }
              return false;
            }).length;
            assert.ok(hitCount > 0, `combinator selector ${combinatorRule.selector} must match real nodes (got ${hitCount})`);
          } finally {
            refSession.dispose();
            ruleSession.dispose();
          }
        }
      }
      const apr1 = encodeKernelRules(COLLISION_RULES);
      const b = makeSession(baselineCore);
      const c = makeSession(currentCore);
      try {
        b.registerRules(apr1);
        c.registerRules(apr1);
        runPairedStep(b, c, root, null, 'collision/mixed-case/id-attr initial full');
        for (let round = 1; round <= 4; round += 1) {
          mutateDeterministic(root, round * 13);
          runPairedStep(b, c, root, allRowIndices(root), `collision/mixed-case fullTreeDirty round ${round}`);
          const smallHint = mutateDeterministic(root, round * 29);
          runPairedStep(b, c, root, smallHint.slice(0, 3), `collision/mixed-case small incremental hint round ${round}`);
          runPairedStep(b, c, root, [], `collision/mixed-case empty dirty round ${round}`);
        }

        const mCore = mutatedCore;
        const bMut = makeSession(baselineCore);
        const mMut = makeSession(mCore);
        try {
          bMut.registerRules(apr1);
          mMut.registerRules(apr1);
          const treeBytes = encodeTreeV2(root, treeOptions());
          bMut.setTree(treeBytes);
          mMut.setTree(treeBytes);
          const baseSnap = bMut.resolve();
          const mutSnap = mMut.resolve();
          assert.throws(
            () => assertSnapshotsEqual(mutSnap, baseSnap, '1-byte mutated wasm copy must mismatch'),
            (err) => err && err.name === 'AssertionError',
            'assertSnapshotsEqual must detect a 1-byte property-name mutation in a temporary wasm copy',
          );
        } finally {
          bMut.dispose();
          mMut.dispose();
        }
      } finally {
        b.dispose();
        c.dispose();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
