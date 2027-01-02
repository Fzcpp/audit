/**
 * M1053 SELATTRZERORUST: byte-for-byte differential guard for zero-allocation
 * attribute selector matching in `crates/audit-style-kernel/src/selector.rs`.
 *
 * Loads the baseline core wasm from a pinned 40-char git commit
 * (`git show <sha>:crates/audit-core/dist/audit_core.wasm`) into a temp file
 * (removed in `finally`) and compares it against the rebuilt dist wasm on
 * full and multi-round dirty `air_style_*` resolves.
 *
 * Rule coverage:
 *  - all 7 attribute operators (`[a]`, `=`, `~=`, `|=`, `^=`, `$=`, `*=`);
 *  - `i` (case-insensitive), `s` (explicit case-sensitive), and omitted flags;
 *  - empty string, single chars, dash-separated chains, leading/trailing CSS
 *    whitespace, multi-word space/tab separated values, mixed-case ASCII, and
 *    non-ASCII values (`é`, `É`, `ß`, `K`, `ſ`, `中文`, `😀`);
 *  - attribute names `class` / `CLASS` / `id` / `ID` / mixed-case `data-*`
 *    exercising both `node.attr()` and class_raw/id fallback paths;
 *  - specificity interplay with `.class` and `#id` selectors and `var()`
 *    custom-property declarations resolved through matched rules.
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
const BASELINE_COMMIT = 'd5cdd9610067f89296de41a19c8292cc3259489e';
const BASELINE_WASM_REL = 'crates/audit-core/dist/audit_core.wasm';
const CURRENT_WASM_PATH = path.join(REPO_ROOT, BASELINE_WASM_REL);

const VIEWPORT = Object.freeze({ width: 1366, height: 768 });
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

function cssString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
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

const VALUE_POOL = [
  '',
  'a',
  'A',
  '-',
  'a-b',
  'a-b-c',
  'A-B-C',
  'a-',
  '-a',
  ' lead',
  'trail ',
  ' lead trail ',
  'foo bar baz',
  'Foo Bar-Baz',
  'FOO BAR-BAZ',
  'foo\tbar\nbaz',
  '  spaced  ',
  'MixedCase',
  'mixedcase',
  'MIXEDCASE',
  'en',
  'en-US',
  'EN-us',
  'é',
  'É',
  'éclair',
  'ÉCLAIR',
  'ß',
  'ß-straße',
  'straße',
  'K',
  'Kelvin',
  'ſ',
  'ſuffix',
  '中文',
  '中文-测试',
  '😀',
  '😀-foo',
  '😀😀',
  'foo😀bar',
];

const SELECTOR_VALUES = [
  '',
  'a',
  'A',
  '-',
  'a-b',
  'a-',
  'foo',
  'Foo',
  'bar',
  'MixedCase',
  'mixedcase',
  'en',
  'en-US',
  'é',
  'É',
  'éclair',
  'ß',
  'K',
  'k',
  'ſ',
  's',
  '中文',
  '测试',
  '😀',
  'foo😀',
  'bar baz',
];

const ATTR_NAMES = ['data-v', 'data-mixed', 'title', 'lang', 'data-empty', 'data-unicode', 'class', 'id'];

function buildRules() {
  const rules = [];
  let idx = 0;
  const palette = ['#112233', '#445566', '#778899', '#aabbcc', '#123456', '#654321', '#abcdef', '#fedcba'];

  const pushRule = (selector, extra = {}) => {
    const hue = idx % palette.length;
    idx += 1;
    rules.push({
      selector,
      declarations: {
        '--accent': palette[hue],
        '--spacing': `${(idx % 9) + 1}px`,
        color: `var(--accent, #000000)`,
        'font-size': `calc(12px + var(--spacing, 0px))`,
        'border-left-width': `${(idx % 5) + 1}px`,
        ...extra,
      },
    });
  };

  for (const attr of ATTR_NAMES) {
    pushRule(`[${attr}]`);
  }
  const ops = ['=', '~=', '|=', '^=', '$=', '*='];
  const flags = ['', ' i', ' s'];
  for (const op of ops) {
    flags.forEach((flag, flagIdx) => {
      SELECTOR_VALUES.forEach((rawVal, valIdx) => {
        const attr = ATTR_NAMES[(valIdx + flagIdx * 3 + ops.indexOf(op)) % 6];
        const sel = `[${attr}${op}${cssString(rawVal)}${flag}]`;
        pushRule(sel);
        if (idx % 11 === 0) pushRule(`.card ${sel}`, { color: `var(--accent)` });
        if (idx % 17 === 0) pushRule(`#root ${sel}.item`, { 'background-color': palette[idx % palette.length] });
        if (idx % 23 === 0) pushRule(`div${sel}:nth-child(2n)`, { opacity: `${((idx % 9) + 1) / 10}` });
      });
    });
  }

  // Non-ASCII attribute name and multi-compound / combinator rules.
  pushRule('[data-ü=é]');
  pushRule('[data-ü="É" i]');
  pushRule('div[data-v|="en" i].card#main-card > span[data-v*="中文"]');
  pushRule('[CLASS="Alpha Beta"]');
  pushRule('[class~="alpha" i]');
  pushRule('[Id^="item-" i]');
  pushRule('[ID$="-3" i]');

  return rules;
}

function buildTree(seed) {
  const attrKeys = ['data-v', 'data-mixed', 'title', 'lang', 'data-empty', 'data-unicode', 'data-ü'];
  const roots = [];
  for (let branch = 0; branch < 3; branch += 1) {
    const items = [];
    for (let i = 0; i < 18; i += 1) {
      const attrs = {};
      for (let k = 0; k < attrKeys.length; k += 1) {
        const key = attrKeys[(k + i + branch + seed) % attrKeys.length];
        const val = VALUE_POOL[(i * 7 + k * 13 + branch * 5 + seed) % VALUE_POOL.length];
        attrs[key] = val;
      }
      if (i % 5 === 0) attrs['data-empty'] = '';
      if (i % 6 === 0) attrs['data-mixed'] = VALUE_POOL[(i + seed) % VALUE_POOL.length];
      const className = [
        i % 2 === 0 ? 'item' : 'other',
        `c${(i + branch) % 7}`,
        i % 3 === 0 ? 'card' : 'plain',
        VALUE_POOL[(i + seed) % 12].replace(/\s+/g, '') || 'emptytok',
      ].join(' ');
      const id = i === 3 && branch === 0 ? 'main-card' : `item-${branch}-${i}`;
      const children = [];
      if (i % 4 === 0) {
        children.push(el('span', {
          className: `inner c${i % 5}`,
          attributes: { 'data-v': VALUE_POOL[(i * 3 + seed) % VALUE_POOL.length] },
        }));
      }
      items.push(el(i % 2 === 0 ? 'div' : 'section', {
        className,
        id,
        attributes: attrs,
        style: i % 8 === 0 ? { '--accent': '#010203' } : {},
        children,
      }));
    }
    roots.push(el('div', {
      className: `branch b${branch}`,
      id: branch === 0 ? 'root' : `branch-${branch}`,
      attributes: { lang: branch % 2 === 0 ? 'en-US' : 'zh-CN' },
      children: items,
    }));
  }
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [
      el('main', {
        id: 'doc-main',
        className: 'root wrap',
        attributes: { 'data-v': 'Main Wrap-Value' },
        children: roots,
      }),
    ],
  });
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

function mutateAttributes(root, round, seed) {
  const entries = collectTreeEntries(root, treeOptions()).entries.filter((e) => e.isElement);
  const dirty = [];
  for (const entry of entries) {
    const n = entry.node;
    const pick = (entry.index * 31 + round * 17 + seed * 7) % 11;
    if (pick === 0) {
      n.attributes['data-v'] = VALUE_POOL[(entry.index + round + seed) % VALUE_POOL.length];
      dirty.push(entry.index);
    } else if (pick === 1) {
      n.attributes['title'] = VALUE_POOL[(entry.index * 3 + round) % VALUE_POOL.length];
      dirty.push(entry.index);
    } else if (pick === 2) {
      n.className = pickClass(round, entry.index);
      dirty.push(entry.index);
    } else if (pick === 3) {
      n.id = round % 2 === 0 ? `mut-${round}-${entry.index}` : `item-0-3`;
      dirty.push(entry.index);
    } else if (pick === 4) {
      n.style = { ...n.style, '--accent': round % 2 === 0 ? '#ff00aa' : '#00ff88' };
      dirty.push(entry.index);
    } else if (pick === 5) {
      n.attributes.lang = VALUE_POOL[(entry.index + round * 5) % VALUE_POOL.length];
      dirty.push(entry.index);
    }
  }
  return dirty;
}

function pickClass(round, index) {
  const choices = ['item card', 'ITEM CARD', 'foo-bar', 'other', '', 'a-b c d', 'primary-nav'];
  return choices[(round + index) % choices.length];
}

test('M1053 zero-allocation attribute selector matching matches baseline wasm byte-for-byte', () => {
  const baselineWasm = execFileSync('git', ['show', `${BASELINE_COMMIT}:${BASELINE_WASM_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1053-selattr-base-'));
  try {
    const tmpFile = path.join(tmpDir, 'baseline_audit_core.wasm');
    fs.writeFileSync(tmpFile, baselineWasm);
    const baselineCore = instantiateCore(fs.readFileSync(tmpFile));
    const currentCore = instantiateCore(fs.readFileSync(CURRENT_WASM_PATH));

    assert.equal(currentCore.air_core_abi_version(), 5);
    assert.equal(currentCore.air_core_capabilities() >>> 0, 0x7ffffffe);
    assert.equal(baselineCore.air_core_abi_version(), 5);
    assert.equal(baselineCore.air_core_capabilities() >>> 0, 0x7ffffffe);

    const rules = buildRules();
    const apr1 = encodeKernelRules(rules);

    for (let scenario = 0; scenario < 2; scenario += 1) {
      const root = buildTree(scenario * 11);
      const baseSession = makeSession(baselineCore);
      const currSession = makeSession(currentCore);
      try {
        baseSession.registerRules(apr1);
        currSession.registerRules(apr1);

        const fullTree = encodeTreeV2(root, treeOptions());
        assert.equal(baseSession.setTree(fullTree), 0);
        assert.equal(currSession.setTree(fullTree), 0);
        const fullBase = baseSession.resolve();
        const fullCurr = currSession.resolve();
        assertSnapshotsEqual(fullCurr, fullBase, `scenario ${scenario} full resolve`);
        assert.ok(fullCurr.errors.every((e) => e === 0), `scenario ${scenario} has zero row errors`);
        assert.ok(fullCurr.styles.some((w) => w !== 0), `scenario ${scenario} produced non-zero styles`);

        for (let round = 1; round <= 3; round += 1) {
          const dirtyHint = mutateAttributes(root, round, scenario * 11);
          const dirtyTree = encodeTreeV2(root, treeOptions());
          const bStatus = baseSession.setTree(dirtyTree, dirtyHint);
          const cStatus = currSession.setTree(dirtyTree, dirtyHint);
          assert.equal(cStatus, bStatus, `scenario ${scenario} round ${round} dirty set_tree status`);
          assertSnapshotsEqual(
            currSession.resolve(),
            baseSession.resolve(),
            `scenario ${scenario} dirty resolve round ${round}`,
          );
        }
      } finally {
        baseSession.dispose();
        currSession.dispose();
      }

      // Fresh-session full resolve on the final mutated tree.
      const bFresh = makeSession(baselineCore);
      const cFresh = makeSession(currentCore);
      try {
        bFresh.registerRules(apr1);
        cFresh.registerRules(apr1);
        const finalTree = encodeTreeV2(root, treeOptions());
        bFresh.setTree(finalTree);
        cFresh.setTree(finalTree);
        assertSnapshotsEqual(cFresh.resolve(), bFresh.resolve(), `scenario ${scenario} fresh full after dirty`);
      } finally {
        bFresh.dispose();
        cFresh.dispose();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
