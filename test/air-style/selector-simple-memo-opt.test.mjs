/**
 * M1115 RUSTSELMATCHOPT: byte-for-byte differential guard for zero-allocation
 * simple/compound selector matching in `crates/audit-style-kernel/src/selector.rs`.
 *
 * Baseline wasm comes from pinned 40-char commit
 * `02e4187b1f0326f6aa0e3ac50846fdb71f3cb611` via `git show <sha>:...` and is
 * checked against its fixed sha256 `076217b7...` before instantiation.
 * Covers attribute operators ([attr], =, ~=, |=, ^=, $=, *=, case-insensitive
 * `i` flag, stack-buffer overflow lengths), multi-class/tag/id compounds,
 * structural/state pseudos (:first-child, :nth-child, :nth-of-type, :not, :is,
 * :where, :has, :disabled, :checked, etc.), pseudo-elements (::before/::after),
 * mixed combinators, and alternating full resolves with <=16 dirty-node steps.
 * Includes negative controls (perturbed selector mismatch + corrupted snapshot
 * rejection) and export count / caps assertions. Budget: <20s.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeTreeV2, collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = '02e4187b1f0326f6aa0e3ac50846fdb71f3cb611';
const BASELINE_WASM_SHA256 = '076217b7611607b560690de1136bd1fba7f175523049a557f86a6b5b6d530db1';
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

const CLASSES = ['a', 'b', 'c', 'item', 'card', 'leaf', 'active', 'café'];
const TAGS = ['div', 'section', 'span', 'article', 'button', 'p', 'input'];
const LONG_ATTR = `data-${'n'.repeat(150)}`;
const LONG_VAL = `v${'x'.repeat(300)}`;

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

function buildMixedFixture(seed) {
  const rng = makeRng(seed);
  const groups = [];
  for (let g = 0; g < 5; g += 1) {
    const kids = [];
    for (let i = 0; i < 9; i += 1) {
      const tag = TAGS[(g + i) % TAGS.length];
      const cls = `${CLASSES[(i + g) % CLASSES.length]} ${rng() < 0.5 ? 'a' : 'b'}${i % 4 === 0 ? ' item' : ''}`;
      const inner = i % 3 === 0
        ? [el('span', { className: 'leaf a', attributes: { 'data-k': 'inner' } })]
        : [];
      const attributes = {
        'data-k': i % 3 === 0 ? 'yes' : i % 3 === 1 ? 'odd yes' : `k${i}`,
        lang: i % 2 === 0 ? 'en-US' : 'fr',
        title: i % 2 === 0 ? 'Hello World' : 'prefix-middle-suffix',
        rel: i % 3 === 0 ? 'tag next' : 'other',
        'data-case': i % 2 === 0 ? 'MiXeD' : 'lower',
      };
      if (i === 4) {
        attributes[LONG_ATTR] = LONG_VAL;
      }
      kids.push(el(tag, {
        className: cls,
        id: i === 2 && g % 2 === 0 ? `anchor-${g}` : '',
        attributes,
        children: inner,
        textContent: i === 6 ? '' : (i === 7 ? 'text' : ''),
        pseudoElements: (i + g) % 4 === 0 ? ['before'] : ((i + g) % 5 === 0 ? ['after'] : undefined),
      }));
    }
    groups.push(el(g % 2 === 0 ? 'div' : 'section', {
      className: `group g${g} ${g % 2 === 0 ? 'a' : 'c'}`,
      id: g === 0 ? 'root-group' : '',
      attributes: { 'data-group': String(g), role: 'list' },
      children: kids,
      pseudoElements: g === 1 ? ['before', 'after'] : undefined,
    }));
  }
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [el('main', { id: 'root', className: 'a wrap', children: groups })],
  });
}

function buildRules() {
  const selectors = [
    '[data-k]',
    '[data-k="yes"]',
    '[data-k="ODD yes" i]',
    '[data-k~="yes"]',
    '[lang|="en"]',
    '[lang|="FR" i]',
    '[title^="Hello"]',
    '[title$="suffix"]',
    '[title*="middle"]',
    '[title*="MIDDLE" i]',
    `[${LONG_ATTR}="${LONG_VAL}"]`,
    `[${LONG_ATTR}]`,
    'div.a.b',
    'SPAN.item',
    '#root > .group.a',
    '#anchor-0 + div',
    '.group.a ~ section',
    'main > div > span + span',
    'div.item.card, span.b',
    '*',
    '.a:first-child',
    '.a:last-child',
    ':only-child',
    ':first-of-type',
    ':last-of-type',
    ':only-of-type',
    ':empty',
    ':root',
    ':disabled',
    ':enabled',
    ':checked',
    ':hover',
    ':focus-visible',
    'div.a:hover',
    ':nth-child(2n+1)',
    ':nth-last-child(2n)',
    ':nth-of-type(2n+1)',
    ':nth-last-of-type(1)',
    ':nth-child(2n of .a, .b)',
    ':not(.a, .b)',
    ':not(div > .item)',
    ':is(.a, .b, [data-k="yes"])',
    ':where(.item, span)',
    ':is(div, span):where(.a, .b):not(#missing-id)',
    '.group:has(> .item)',
    '.group:has(span.leaf)',
    '.a:has(+ .b)',
    'div.a[data-k~="yes"]:nth-child(odd)::before',
    '.group.b::after',
    '.card:first-of-type::before',
    '[data-case="mixed" i]:nth-of-type(2n) .leaf',
  ];
  const palette = ['#102030', '#203040', '#304050', '#405060', '#506070'];
  const rules = selectors.map((selector, i) => ({
    selector,
    declarations: {
      color: palette[i % palette.length],
      'margin-top': `${(i % 7) + 1}px`,
      'padding-left': `${(i % 5) + 1}px`,
      opacity: `${((i % 9) + 1) / 10}`,
    },
  }));
  rules.push({
    selector: '.a .b',
    media: { minWidth: 400 },
    declarations: { 'border-top-width': '2px' },
  });
  rules.push({
    selector: '.c',
    media: '(min-width: 5000px)',
    declarations: { color: '#ff0000' },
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
    const sideBytes = readBytes(core.air_style_side_bytes_ptr(handle) >>> 0, core.air_style_side_bytes_len(handle) >>> 0);
    const sideWords = sideBytes.byteLength % 4 === 0
      ? new Uint32Array(sideBytes.buffer.slice(sideBytes.byteOffset, sideBytes.byteOffset + sideBytes.byteLength))
      : new Uint32Array(0);
    return {
      status,
      nodeCount,
      styles: readWords(core.air_style_styles_ptr(handle) >>> 0, nodeCount * 128),
      errors: readWords(core.air_style_errors_ptr(handle) >>> 0, nodeCount),
      sideBytes,
      sideWords,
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
  assert.equal(actual.status, expected.status, `${label}: status`);
  assert.equal(actual.nodeCount, expected.nodeCount, `${label}: nodeCount`);
  assert.deepStrictEqual(actual.styles, expected.styles, `${label}: StyleRecord words`);
  assert.deepStrictEqual(actual.errors, expected.errors, `${label}: errors`);
  assert.ok(actual.sideBytes.length > 64, `${label}: non-empty UST1 side bytes`);
  assert.deepStrictEqual(actual.sideBytes, expected.sideBytes, `${label}: UST1 side bytes`);
  assert.deepStrictEqual(actual.sideWords, expected.sideWords, `${label}: UST1 side words`);
}

function mutateDom(root, rng, step) {
  const entries = collectTreeEntries(root, treeOptions()).entries.filter((e) => e.isElement);
  const dirty = [];
  const touches = 2 + (step % 4);
  for (let t = 0; t < touches; t += 1) {
    const entry = entries[Math.floor(rng() * entries.length)];
    const n = entry.node;
    const kind = (step + t) % 6;
    if (kind === 0) {
      n.className = `${rng() < 0.5 ? 'a' : 'c'} ${CLASSES[Math.floor(rng() * CLASSES.length)]}`;
    } else if (kind === 1) {
      n.attributes['data-k'] = rng() < 0.5 ? 'yes' : 'odd yes';
      n.attributes['data-case'] = rng() < 0.5 ? 'MiXeD' : 'lower';
    } else if (kind === 2) {
      n.attributes.title = rng() < 0.5 ? 'Hello suffix' : `prefix-${step}-middle-suffix`;
      n.attributes.lang = rng() < 0.5 ? 'en-GB' : 'fr-CA';
    } else if (kind === 3) {
      n.id = rng() < 0.4 ? 'anchor-0' : '';
    } else if (kind === 4) {
      n.className = `${n.className} item`;
      n.attributes.rel = rng() < 0.5 ? 'tag' : 'next tag';
    } else {
      n.style = { ...(n.style || {}), 'margin-top': `${(step % 8) + 2}px` };
    }
    dirty.push(entry.index);
    if (n.parentNode && n.parentNode.nodeType === 1) {
      dirty.push(collectTreeEntries(root, treeOptions()).entries.find((e) => e.node === n.parentNode)?.index ?? 0);
    }
  }
  return Array.from(new Set(dirty)).sort((a, b) => a - b).slice(0, 16);
}

test('M1115 selector simple/compound zero-alloc matching matches BASE_SHA wasm byte-for-byte', () => {
  const t0 = Date.now();
  assert.equal(BASELINE_COMMIT.length, 40);
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/);

  const baselineWasm = execFileSync('git', ['show', `${BASELINE_COMMIT}:${BASELINE_WASM_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(createHash('sha256').update(baselineWasm).digest('hex'), BASELINE_WASM_SHA256);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1115-simple-opt-base-'));
  try {
    const tmpFile = path.join(tmpDir, 'baseline_audit_core.wasm');
    fs.writeFileSync(tmpFile, baselineWasm);
    const baselineCore = instantiateCore(fs.readFileSync(tmpFile));
    const currentCore = instantiateCore(fs.readFileSync(CURRENT_WASM_PATH));

    assert.equal(Object.keys(currentCore).length, 325, 'current export count');
    assert.equal(Object.keys(baselineCore).length, 325, 'baseline export count');
    assert.equal(currentCore.air_core_abi_version(), 5);
    assert.equal(currentCore.air_core_capabilities() >>> 0, 0x7ffffffe);
    assert.equal(currentCore.air_core_capabilities() >>> 0, 2147483646);
    assert.equal(baselineCore.air_core_abi_version(), 5);
    assert.equal(baselineCore.air_core_capabilities() >>> 0, 0x7ffffffe);

    const root = buildMixedFixture(4242);
    const rules = buildRules();
    const apr1 = encodeKernelRules(rules);

    const baseSession = makeSession(baselineCore);
    const currSession = makeSession(currentCore);
    try {
      baseSession.registerRules(apr1);
      currSession.registerRules(apr1);

      const fullTree = encodeTreeV2(root, treeOptions());
      assert.equal(baseSession.setTree(fullTree), 0);
      assert.equal(currSession.setTree(fullTree), 0);
      const baselineFull = baseSession.resolve();
      const currentFull = currSession.resolve();
      assertSnapshotsEqual(currentFull, baselineFull, 'initial full');
      assert.ok(currentFull.styles.some((w) => w !== 0), 'non-zero StyleRecord words from selector matches');

      // Negative control 1: a genuinely different selector result must produce a different snapshot.
      const perturbedSession = makeSession(currentCore);
      try {
        const perturbedRules = buildRules().map((r, idx) => ({
          ...r,
          selector: `.definitely-absent-selector-xyz-${idx}`,
        }));
        perturbedSession.registerRules(encodeKernelRules(perturbedRules));
        const pertTree = encodeTreeV2(root, treeOptions());
        assert.equal(perturbedSession.setTree(pertTree), 0);
        const perturbedSnap = perturbedSession.resolve();
        assert.notDeepStrictEqual(
          perturbedSnap.styles,
          baselineFull.styles,
          'negative control: non-matching selector must change StyleRecord words',
        );
      } finally {
        perturbedSession.dispose();
      }

      // Negative control 2: snapshot comparator must reject corrupted StyleRecord words and UST1 side bytes.
      const corruptedStyles = {
        ...baselineFull,
        styles: new Uint32Array(baselineFull.styles),
        sideBytes: baselineFull.sideBytes.slice(),
        sideWords: new Uint32Array(baselineFull.sideWords),
        errors: new Uint32Array(baselineFull.errors),
      };
      corruptedStyles.styles[0] ^= 1;
      assert.throws(() => assertSnapshotsEqual(corruptedStyles, baselineFull, 'corrupted styles'));

      const corruptedSide = {
        ...baselineFull,
        styles: new Uint32Array(baselineFull.styles),
        sideBytes: baselineFull.sideBytes.slice(),
        sideWords: new Uint32Array(baselineFull.sideWords),
        errors: new Uint32Array(baselineFull.errors),
      };
      corruptedSide.sideBytes[corruptedSide.sideBytes.length - 1] ^= 0xff;
      assert.throws(() => assertSnapshotsEqual(corruptedSide, baselineFull, 'corrupted UST1'));

      // Alternate dirty incremental resolves (<=16 dirty indices) with full resolves.
      const rng = makeRng(990011);
      let dirtyStepCount = 0;
      let fullStepCount = 1;
      for (let round = 1; round <= 15; round += 1) {
        const dirtyHint = mutateDom(root, rng, round);
        assert.ok(dirtyHint.length <= 16, `dirty count ${dirtyHint.length} <= 16`);
        const bytes = encodeTreeV2(root, treeOptions());
        const bStatus = baseSession.setTree(bytes, dirtyHint);
        const cStatus = currSession.setTree(bytes, dirtyHint);
        assert.equal(cStatus, bStatus, `dirty round ${round} set_tree status`);
        assertSnapshotsEqual(currSession.resolve(), baseSession.resolve(), `dirty round ${round}`);
        dirtyStepCount += 1;

        if (round % 5 === 0) {
          const fullBytes = encodeTreeV2(root, treeOptions());
          assert.equal(baseSession.setTree(fullBytes), 0);
          assert.equal(currSession.setTree(fullBytes), 0);
          assertSnapshotsEqual(currSession.resolve(), baseSession.resolve(), `full round ${round}`);
          fullStepCount += 1;
        }
      }
      assert.ok(dirtyStepCount > 0 && dirtyStepCount <= 16);

      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 20000, `differential test must finish < 20000 ms, took ${elapsedMs} ms`);
      console.log(`[M1115] selector-simple-memo-opt differential passed in ${elapsedMs} ms`);
    } finally {
      baseSession.dispose();
      currSession.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
