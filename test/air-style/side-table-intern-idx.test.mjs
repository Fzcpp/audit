import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { encodeTreeV2, collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const REPO_DIR = fileURLToPath(new URL('../..', import.meta.url));
const CURRENT_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const BASELINE_WASM_GIT_SHA = 'e0a84a7ba1c9dd5f9a7cb9f50975d9430aa33857';

const VIEWPORT = Object.freeze({ width: 1280, height: 900 });
const MEDIA = Object.freeze({
  pointer: 'fine',
  hover: 'hover',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'no-preference',
  aspectRatio: 0,
});

function linkParents(node) {
  for (const child of node.childNodes || []) {
    child.parentNode = node;
    linkParents(child);
  }
  return node;
}

function el(tagName, opts = {}) {
  return {
    tagName,
    nodeType: 1,
    className: opts.className || '',
    id: opts.id || '',
    attributes: opts.attributes || {},
    style: opts.style || {},
    textContent: opts.textContent || '',
    childNodes: opts.children || [],
  };
}

function buildRules() {
  const fontFamilies = [
    'Arial, sans-serif',
    '"Test Font", monospace',
    '"Noto Sans CJK SC", "Microsoft YaHei", sans-serif',
    'Georgia, "Times New Roman", serif',
    'Verdana, Geneva, sans-serif',
    '"Emoji 😀 Font", system-ui',
  ];
  const easings = ['ease', 'ease-in-out', 'linear', 'cubic-bezier(0.25, 0.1, 0.25, 1)'];
  const rules = [];
  for (let i = 0; i < 48; i += 1) {
    const k = i % 16;
    const font = fontFamilies[i % fontFamilies.length];
    const deg = (i % 9) * 30;
    const blur = (i % 5) + 1;
    const dx = (i % 7) - 3;
    const tx = (i % 11) - 5;
    const gradKind = k % 3;
    const grad = gradKind === 0
      ? `linear-gradient(${deg}deg, rgb(${i % 255}, 20, 30) 0%, rgba(10, 20, 40, 0.5) 50%, #abcdef 100%)`
      : gradKind === 1
        ? `radial-gradient(circle at ${20 + (i % 40)}% 50%, #ffcc00 0%, #112233 80%)`
        : `conic-gradient(from ${deg}deg at 50% 50%, #112233, #445566, #112233)`;
    rules.push({
      selector: `.k${k}`,
      declarations: {
        'font-family': font,
        'font-variant-numeric': k % 2 === 0 ? 'tabular-nums' : 'lining-nums',
        'text-shadow': `${dx}px ${-dx}px ${blur}px rgba(10, 20, 30, 0.4), 1px 2px 3px #000000`,
        '-webkit-text-stroke': `${(k % 3) * 0.5}px rgba(${k * 10}, 30, 60, 0.8)`,
        transform: `translate(${tx}px, ${-tx}px) rotate(${deg}deg) scale(${1 + (k % 4) * 0.05})`,
        'transform-origin': `${10 + k}% ${50 - k}%`,
        'clip-path': `inset(${k % 10}% ${k % 8}% 5% 2% round ${k % 6}px)`,
        'box-shadow': `${dx}px ${-dx}px ${blur}px rgba(10, 20, 30, 0.4)`,
        'border-image': `url("https://cdn.example.com/border-${k % 4}.png") 10 round`,
        filter: `blur(${blur}px) brightness(${1 + k * 0.05}) drop-shadow(1px 2px 2px rgba(0,0,0,0.5))`,
        'backdrop-filter': `blur(${k % 4}px) saturate(${100 + k}%)`,
        'background-image': grad,
        'background-size': `${50 + k}% ${60 + k}%`,
        'background-position': `${k}px center`,
        'background-repeat': k % 2 === 0 ? 'no-repeat' : 'repeat-x',
        animation: `spin-${k % 8} ${0.5 + (k % 4) * 0.25}s ${easings[k % easings.length]} ${k * 0.1}s infinite alternate`,
        transition: `opacity ${0.2 + (k % 5) * 0.1}s ${easings[(k + 1) % easings.length]}, transform 0.3s ease`,
      },
    });
    rules.push({
      selector: `.g${k % 4}`,
      declarations: {
        display: 'grid',
        'grid-template-columns': k % 2 === 0
          ? '[main] 100px [content] minmax(50px, 1fr) repeat(2, [sub] 2fr)'
          : 'fit-content(120px) minmax(min-content, 2fr) 3fr',
        'grid-template-rows': 'auto 1fr',
        'grid-auto-flow': k % 2 === 0 ? 'row dense' : 'column',
        'grid-column': `${1 + (k % 3)} / span 2`,
        'grid-row': `span ${1 + (k % 2)}`,
      },
    });
    rules.push({
      selector: `.t${k % 4}`,
      declarations: {
        display: 'table',
        'table-layout': k % 2 === 0 ? 'fixed' : 'auto',
        'border-collapse': k % 2 === 0 ? 'collapse' : 'separate',
        'border-spacing': `${k}px ${2 * k}px`,
        'caption-side': k % 2 === 0 ? 'top' : 'bottom',
      },
    });
    rules.push({
      selector: `.i${k % 4}`,
      declarations: {
        'background-image': `url("https://cdn.example.com/img-${k % 8}.png")`,
        'object-fit': ['cover', 'contain', 'fill', 'none'][k % 4],
        'object-position': `${20 + k}% ${30 + k}%`,
      },
    });
  }

  for (let i = 0; i < 60; i += 1) {
    rules.push({
      selector: `.u${i % 12}`,
      declarations: {
        'font-family': `"UniqueFont${i}", fallback-${i}`,
        '--custom-prop-marker': `token-${i}`,
      },
    });
  }

  rules.push({
    selector: '.orphan',
    declarations: {
      'background-image': 'url("https://cdn.example.com/orphan-shared.png"), linear-gradient(45deg, red, blue)',
      'font-family': '"Orphan Font", Arial',
      animation: 'orphan-spin 1s linear',
      transition: 'opacity 0.3s ease',
      transform: 'translate(3px, 4px)',
      filter: 'blur(2px)',
      'background-repeat': 'bogus',
    },
  });
  return rules;
}

function buildTree(nodeCount = 3000) {
  const nodes = [];
  let created = 0;
  function makeBranch(depth, parentClass) {
    created += 1;
    const idx = created;
    const kind = idx % 16;
    const classes = [`k${kind}`, `g${kind % 4}`, `t${kind % 4}`, `i${kind % 4}`];
    if (idx % 17 === 0) classes.push(`u${idx % 12}`);
    if (idx % 97 === 0 || idx % 151 === 0) classes.push('orphan');
    const inlineStyles = idx % 23 === 0
      ? { 'font-family': fontVariant(idx), 'letter-spacing': `${(idx % 5) * 0.1}px` }
      : {};
    const children = [];
    if (depth < 6) {
      const fanout = depth < 2 ? 8 : depth < 4 ? 4 : 2;
      for (let c = 0; c < fanout && created < nodeCount; c += 1) {
        children.push(makeBranch(depth + 1, `k${kind}`));
      }
    }
    if (created === nodeCount) {
      return el('div', { className: classes.join(' '), style: inlineStyles, children });
    }
    const tag = ['div', 'section', 'p', 'span', 'button'][idx % 5];
    return el(tag, {
      className: classes.join(' '),
      id: idx === 1 ? 'top' : '',
      style: inlineStyles,
      children,
    });
  }
  function fontVariant(i) {
    return ['Arial, sans-serif', '"Test Font", monospace', 'Georgia, serif'][i % 3];
  }
  const rootChildren = [];
  while (created < nodeCount) {
    rootChildren.push(makeBranch(0, ''));
  }
  return linkParents({ tagName: '#DOCUMENT', nodeType: 9, childNodes: rootChildren });
}

function treeOptions() {
  return {
    viewport: { ...VIEWPORT },
    defaultFontSize: 16,
    uaDefaults: true,
    schemaRev: 3,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    media: { ...MEDIA },
    pseudoElements: ['::before', '::after'],
  };
}

function collectElementIndices(root) {
  const out = [];
  function walk(node) {
    if (node.nodeType === 1) out.push(node);
    for (const c of node.childNodes || []) walk(c);
  }
  walk(root);
  return out;
}

function makeSession(core) {
  const handle = core.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  function writeInput(bytes) {
    const ptr = core.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length})`);
    if (bytes.length > 0) {
      new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    }
    return ptr;
  }
  function readBytes(ptr, len) {
    if (len === 0) return new Uint8Array(0);
    return new Uint8Array(core.memory.buffer, ptr, len).slice();
  }
  function readU32(ptr, count) {
    if (count === 0) return new Uint32Array(0);
    return new Uint32Array(core.memory.buffer, ptr, count).slice();
  }
  return {
    registerRules(apr1) {
      const ptr = writeInput(apr1);
      const status = core.air_style_register_rules(handle, ptr, apr1.length) >>> 0;
      assert.equal(status, 0, `register_rules status ${status}`);
    },
    setTreeFull(treeBytes) {
      const ptr = writeInput(treeBytes);
      const status = core.air_style_set_tree(handle, ptr, treeBytes.length) >>> 0;
      assert.equal(status, 0, `set_tree full status ${status}`);
    },
    setTreeDirty(treeBytes, dirtyIndices) {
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
      const status = core.air_style_set_tree(handle, ptr, (total | 0x80000000) >>> 0) >>> 0;
      assert.equal(status, 0, `set_tree dirty status ${status}`);
    },
    resolve() {
      return core.air_style_resolve(handle) >>> 0;
    },
    snapshot() {
      const nodeCount = core.air_style_node_count(handle) >>> 0;
      return {
        nodeCount,
        recomputedCount: core.air_style_recomputed_count(handle) >>> 0,
        records: readU32(core.air_style_styles_ptr(handle) >>> 0, nodeCount * 128),
        errors: readU32(core.air_style_errors_ptr(handle) >>> 0, nodeCount),
        sideBytes: readBytes(
          core.air_style_side_bytes_ptr(handle) >>> 0,
          core.air_style_side_bytes_len(handle) >>> 0,
        ),
        sgp1: readBytes(
          core.air_style_svg_paint_ptr(handle) >>> 0,
          core.air_style_svg_paint_len(handle) >>> 0,
        ),
        sct1: readBytes(
          core.air_style_content_ptr(handle) >>> 0,
          core.air_style_content_len(handle) >>> 0,
        ),
        scx1: readBytes(
          core.air_style_extras_ptr(handle) >>> 0,
          core.air_style_extras_len(handle) >>> 0,
        ),
        scr1: readBytes(
          core.air_style_custom_props_ptr(handle) >>> 0,
          core.air_style_custom_props_len(handle) >>> 0,
        ),
      };
    },
    exportNames() {
      return Object.keys(core).sort();
    },
    dispose() {
      core.air_style_session_free(handle);
    },
  };
}

function assertSnapshotsEqual(actual, expected, label) {
  assert.equal(actual.nodeCount, expected.nodeCount, `${label}: nodeCount`);
  assert.equal(actual.recomputedCount, expected.recomputedCount, `${label}: recomputedCount`);
  assert.deepEqual(actual.records, expected.records, `${label}: StyleRecord words`);
  assert.deepEqual(actual.errors, expected.errors, `${label}: errors`);
  assert.ok(expected.sideBytes.length > 4096, `${label}: non-trivial UST1 side tables (${expected.sideBytes.length}B)`);
  assert.equal(
    Buffer.from(expected.sideBytes.subarray(0, 4)).toString('ascii'),
    'UST1',
    `${label}: UST1 magic`,
  );
  assert.deepEqual(actual.sideBytes, expected.sideBytes, `${label}: UST1 sideBytes`);
  assert.deepEqual(actual.sgp1, expected.sgp1, `${label}: SGP1`);
  assert.deepEqual(actual.sct1, expected.sct1, `${label}: SCT1`);
  assert.deepEqual(actual.scx1, expected.scx1, `${label}: SCX1`);
  assert.deepEqual(actual.scr1, expected.scr1, `${label}: SCR1`);
}

test('SideTables hash-bucket interning matches baseline wasm byte-for-byte (full + dirty + rollback)', () => {
  const baselineBytes = execFileSync(
    'git',
    ['show', `${BASELINE_WASM_GIT_SHA}:crates/audit-core/dist/audit_core.wasm`],
    { cwd: REPO_DIR, maxBuffer: 64 * 1024 * 1024 },
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1028-baseline-wasm-'));
  const baselinePath = path.join(tmpDir, 'baseline_audit_core.wasm');
  let baselineSession = null;
  let currentSession = null;
  try {
    fs.writeFileSync(baselinePath, baselineBytes);
    const baselineModule = new WebAssembly.Module(new Uint8Array(fs.readFileSync(baselinePath)));
    const currentModule = new WebAssembly.Module(new Uint8Array(fs.readFileSync(CURRENT_WASM_PATH)));
    const baselineCore = new WebAssembly.Instance(baselineModule, {}).exports;
    const currentCore = new WebAssembly.Instance(currentModule, {}).exports;

    assert.deepEqual(
      Object.keys(currentCore).sort(),
      Object.keys(baselineCore).sort(),
      'exports surface unchanged',
    );

    const rules = buildRules();
    const apr1 = encodeKernelRules(rules);
    const root = buildTree(3000);
    const { entries, pseudoEntries } = collectTreeEntries(root, { pseudoElements: ['::before', '::after'] });
    const rowIndexByNode = new Map();
    for (const e of entries) rowIndexByNode.set(e.node, e.index);
    for (const p of pseudoEntries) if (!rowIndexByNode.has(p.node)) rowIndexByNode.set(p.node, p.index);
    const elements = collectElementIndices(root);

    baselineSession = makeSession(baselineCore);
    currentSession = makeSession(currentCore);
    assert.deepEqual(currentSession.exportNames(), baselineSession.exportNames());

    for (const s of [baselineSession, currentSession]) s.registerRules(apr1);

    for (let round = 0; round < 1; round += 1) {
      for (const s of [baselineSession, currentSession]) s.setTreeFull(encodeTreeV2(root, treeOptions()));
      const rb = baselineSession.resolve();
      const rc = currentSession.resolve();
      assert.equal(rc, rb, `full resolve status round ${round}`);
      assertSnapshotsEqual(currentSession.snapshot(), baselineSession.snapshot(), `full round ${round}`);
    }

    for (let round = 0; round < 2; round += 1) {
      const changedCount = 10 + round * 5;
      const dirtyIndices = [];
      for (let j = 0; j < changedCount; j += 1) {
        const n = elements[(round * 211 + j * 37) % elements.length];
        n.style = round % 2 === 0
          ? { 'font-family': `"Dirty${round}-${j}", Arial`, opacity: `${0.5 + (j % 4) * 0.1}` }
          : {};
        const rowIndex = rowIndexByNode.get(n);
        if (Number.isInteger(rowIndex) && rowIndex >= 0) dirtyIndices.push(rowIndex);
      }

      const dirtyTreeBytes = encodeTreeV2(root, treeOptions());
      for (const s of [baselineSession, currentSession]) s.setTreeDirty(dirtyTreeBytes, dirtyIndices);
      const rb = baselineSession.resolve();
      const rc = currentSession.resolve();
      assert.equal(rc, rb, `dirty resolve status round ${round}`);
      assertSnapshotsEqual(currentSession.snapshot(), baselineSession.snapshot(), `dirty round ${round}`);
    }

    for (const s of [baselineSession, currentSession]) s.setTreeFull(encodeTreeV2(root, treeOptions()));
    baselineSession.resolve();
    currentSession.resolve();
    assertSnapshotsEqual(currentSession.snapshot(), baselineSession.snapshot(), 'final full after dirty rounds');

  } finally {
    if (baselineSession) baselineSession.dispose();
    if (currentSession) currentSession.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
