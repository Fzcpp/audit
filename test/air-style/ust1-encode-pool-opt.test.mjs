/**
 * M1043 RUSTUST1POOL: byte-for-byte differential guard for UST1 side-table
 * pool building / stream encoding and SST1 Sink::string allocation removal.
 *
 * Loads the baseline core wasm from a pinned 40-char git commit
 * (`git show <sha>:crates/audit-core/dist/audit_core.wasm`) into a temp file
 * (removed in `finally`) and compares it against the rebuilt dist wasm on
 * full and dirty-subset `air_style_*` resolves with heavy cross-pool string
 * sharing (font-family / url / keyframes / properties / grid line names),
 * non-ASCII / emoji / surrogate-pair strings, and varied side-table rows.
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
const BASELINE_COMMIT = 'd39dfa9687a49506a441e89b5069280196041ea5';
const BASELINE_WASM_REL = 'crates/audit-core/dist/audit_core.wasm';
const CURRENT_WASM_PATH = path.join(REPO_ROOT, BASELINE_WASM_REL);

function instantiateCore(wasmBytes) {
  const module = new WebAssembly.Module(new Uint8Array(wasmBytes));
  return new WebAssembly.Instance(module, {}).exports;
}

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
  const node = {
    tagName,
    nodeType: 1,
    className: opts.className || '',
    id: opts.id || '',
    attributes: opts.attributes || {},
    style: opts.style || {},
    textContent: '',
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
      records: readWords(core.air_style_styles_ptr(handle) >>> 0, nodeCount * 128),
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
  assert.deepEqual(actual.records, expected.records, `${label}: StyleRecord words`);
  assert.deepEqual(actual.errors, expected.errors, `${label}: error words`);
  assert.ok(actual.sideBytes.length > 64, `${label}: non-empty UST1 side payload`);
  assert.deepEqual(actual.sideBytes, expected.sideBytes, `${label}: UST1 side bytes`);
  const wordsOf = (u8) => new Uint32Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 2);
  assert.deepEqual(wordsOf(actual.sideBytes), wordsOf(expected.sideBytes), `${label}: UST1 side words`);
  assert.deepEqual(actual.sgp1, expected.sgp1, `${label}: sgp1`);
  assert.deepEqual(actual.sct1, expected.sct1, `${label}: sct1`);
  assert.deepEqual(actual.scx1, expected.scx1, `${label}: scx1`);
  assert.deepEqual(actual.scr1, expected.scr1, `${label}: scr1`);
}

const FONTS = [
  'Inter, sans-serif',
  '"Noto Sans 中文", system-ui',
  'Emoji 😀🚀 Fallback, monospace',
  '"Rare 𠀀𪚥 Font", serif',
  'Inter, sans-serif',
  'Arial',
  'Verdana, "Noto Sans 中文"',
];
const URLS = [
  'url("https://cdn.example/img/shared-hero.png")',
  'url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\'><circle r=\'5\'/></svg>")',
  'url(https://cdn.example/img/filter-源.png)',
  'url("https://cdn.example/img/shared-hero.png")',
  'linear-gradient(45deg, #ff0000 0%, rgba(0, 128, 255, 0.5) 50%, #00ff00 100%)',
  'radial-gradient(circle at 20% 30%, #111111, #eeeeee 70%)',
];

function buildScenario(seed) {
  const rules = [];
  const sharedBackgrounds = [
    `url("https://cdn.example/img/shared-${seed % 4}.png") no-repeat center / cover`,
    'linear-gradient(90deg, #123456 0%, #abcdef 100%)',
    `url("https://cdn.example/img/shared-${(seed + 1) % 4}.png"), radial-gradient(circle, #222222, #ffffff)`,
  ];
  for (let i = 0; i < 28; i += 1) {
    const decls = {
      color: ['#112233', '#445566', 'rgb(10, 20, 30)', 'rgba(200, 100, 50, 0.7)'][i % 4],
      'font-family': FONTS[i % FONTS.length],
      'font-size': `${12 + (i % 7)}px`,
      'background-image': URLS[i % URLS.length],
      'box-shadow': `${i % 4}px 2px 6px rgba(0,0,0,0.4), 1px 1px 2px #000000`,
      'text-shadow': '1px 2px 3px rgba(0,0,0,0.5)',
      filter: i % 2 === 0 ? 'blur(2px) brightness(1.1)' : `drop-shadow(2px 3px 4px rgba(0,0,0,0.3)) url("https://cdn.example/img/shared-${seed % 4}.png#f")`,
      'backdrop-filter': 'blur(4px) contrast(1.2)',
      transform: `translate(${i % 5}px, ${i % 3}px) rotate(${i}deg)`,
      'clip-path': i % 3 === 0 ? 'circle(40% at 50% 50%)' : 'inset(5% 10% 15% 20% round 4px)',
      animation: `${i % 2 === 0 ? 'spin' : 'fade'}-${i % 6} ${0.5 + (i % 4) * 0.2}s ease-in-out ${i % 3}ms infinite alternate`,
      border: `${1 + (i % 3)}px solid #${(0x100000 + i * 7919 + seed).toString(16).slice(0, 6)}`,
      'background-color': i % 2 === 0 ? 'rgba(10, 20, 30, 0.5)' : '#f0e0d0',
    };
    if (i % 5 === 0) {
      decls.display = 'grid';
      decls['grid-template-columns'] = '[main] 1fr [content-start] 100px [content-end]';
      decls['grid-template-rows'] = 'auto 1fr';
      decls['grid-column'] = 'main / content-end';
    } else if (i % 5 === 1) {
      decls.display = 'flex';
      decls['flex-basis'] = `${20 + i}%`;
    } else if (i % 5 === 2) {
      decls['background-image'] = sharedBackgrounds[i % sharedBackgrounds.length];
      decls['font-variant-numeric'] = 'tabular-nums';
    }
    rules.push({ selector: `.c${i % 14}`, declarations: decls });
  }
  rules.push({ selector: '.c0::before', declarations: { content: '"🚀中文"', 'font-family': FONTS[1], color: '#ff00aa' } });
  rules.push({ selector: '.c3:hover', declarations: { color: '#00aa55', 'font-family': FONTS[2] } });

  const children = [];
  for (let n = 0; n < 48; n += 1) {
    const inlineFont = FONTS[(n + seed) % FONTS.length];
    children.push(el(n % 2 === 0 ? 'div' : 'section', {
      className: `c${(n + seed) % 14} ${n % 3 === 0 ? 'hot' : 'cold'}`,
      style: n % 4 === 0 ? { 'font-family': inlineFont, 'border-color': `rgb(${n}, 100, 150)` } : {},
      pseudoElements: n % 6 === 0 ? ['::before'] : undefined,
      children: n % 7 === 0 ? [el('span', { className: `c${(n + 3) % 14}`, style: { 'font-family': FONTS[n % FONTS.length] } })] : [],
    }));
  }
  const root = linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [el('main', { className: 'root', children })],
  });
  return { root, rules };
}

function treeOptions() {
  return {
    viewport: { ...VIEWPORT },
    defaultFontSize: 16,
    uaDefaults: true,
    schemaRev: 3,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    media: { ...MEDIA },
    pseudoElements: ['::before'],
  };
}

function encodeScenario(root) {
  return encodeTreeV2(root, treeOptions());
}

function mutateStyles(root, round, seed) {
  const touched = [];
  function visit(node, indexRef) {
    if (node.nodeType === 1) {
      const idx = indexRef.value++;
      if ((idx + round + seed) % 5 === 0) {
        node.style = {
          ...node.style,
          'font-family': FONTS[(idx + round * 2) % FONTS.length],
          'background-image': URLS[(idx + round) % URLS.length],
          color: round % 2 === 0 ? '#2211aa' : '#aa4422',
        };
        touched.push(idx);
      }
      for (const c of node.childNodes || []) visit(c, indexRef);
    }
  }
  visit(root, { value: 0 });
  return touched;
}

test('M1043 UST1 pool/stream and SST1 Sink::string optimization matches baseline wasm byte-for-byte', () => {
  const baselineWasm = execFileSync('git', ['show', `${BASELINE_COMMIT}:${BASELINE_WASM_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1043-ust1-pool-base-'));
  try {
    const tmpFile = path.join(tmpDir, 'baseline_audit_core.wasm');
    fs.writeFileSync(tmpFile, baselineWasm);
    const baselineCore = instantiateCore(fs.readFileSync(tmpFile));
    const currentCore = instantiateCore(fs.readFileSync(CURRENT_WASM_PATH));

    assert.equal(currentCore.air_core_abi_version(), 5);
    assert.equal(currentCore.air_core_capabilities() >>> 0, 0x7ffffffe);

    for (let scenarioIdx = 0; scenarioIdx < 4; scenarioIdx += 1) {
      const { root, rules } = buildScenario(scenarioIdx);
      const apr1 = encodeKernelRules(rules);

      const baseSession = makeSession(baselineCore);
      const currSession = makeSession(currentCore);
      try {
        baseSession.registerRules(apr1);
        currSession.registerRules(apr1);

        const fullTree = encodeScenario(root);
        assert.equal(baseSession.setTree(fullTree), 0);
        assert.equal(currSession.setTree(fullTree), 0);
        assertSnapshotsEqual(
          currSession.resolve(),
          baseSession.resolve(),
          `scenario ${scenarioIdx} full resolve`,
        );

        for (let round = 1; round <= 3; round += 1) {
          const dirtyHint = mutateStyles(root, round, scenarioIdx);
          const dirtyTree = encodeScenario(root);
          const baseStatus = baseSession.setTree(dirtyTree, dirtyHint);
          const currStatus = currSession.setTree(dirtyTree, dirtyHint);
          assert.equal(currStatus, baseStatus, `scenario ${scenarioIdx} round ${round} dirty set_tree status`);
          assertSnapshotsEqual(
            currSession.resolve(),
            baseSession.resolve(),
            `scenario ${scenarioIdx} dirty resolve round ${round}`,
          );
        }
      } finally {
        baseSession.dispose();
        currSession.dispose();
      }

      // Cross-check fresh-session full resolve on the final dirty tree too.
      const { root: root2, rules: rules2 } = buildScenario(scenarioIdx + 17);
      const apr12 = encodeKernelRules(rules2);
      const finalTree = encodeScenario(root2);
      const b2 = makeSession(baselineCore);
      const c2 = makeSession(currentCore);
      try {
        b2.registerRules(apr12);
        c2.registerRules(apr12);
        b2.setTree(finalTree);
        c2.setTree(finalTree);
        assertSnapshotsEqual(c2.resolve(), b2.resolve(), `scenario ${scenarioIdx + 17} fresh full resolve`);
      } finally {
        b2.dispose();
        c2.dispose();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
