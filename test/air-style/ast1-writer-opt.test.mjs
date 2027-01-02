/**
 * M1015 AST1WRITEROPT: byte-for-byte differential guard for the AST1 writer
 * string/UTF-16 write optimization in `src/air-style/kernel-tree-encode.mjs`.
 *
 * Compares `encodeTreeV2` output Uint8Array bytes (length + deepStrictEqual)
 * against the baseline module from the fixed base commit, covering:
 *   - Chinese / English / emoji (surrogate pairs) / ASCII text of lengths that
 *     straddle buffer growth boundaries and cache unit limits;
 *   - odd and even byte offsets (`o & 1`), exercising both the aligned Uint16
 *     view path and the unaligned byte-wise fallback;
 *   - `stringByteCache` misses, hits (12..128 units), bypass (>128 units) and
 *     4096-entry eviction, interleaved with writer buffer reallocation;
 *   - independent returned slices across shared-writer reuse and growth;
 *   - identical export surface and pure-ESM (no `node:` import) source.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { doc, el, textNode } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = '62dcdfd9e0973ea2089b9906ef1346b8d28354b3';
const MODULE_REL = 'src/air-style/kernel-tree-encode.mjs';
const CORE_WASM_PATH = path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm');

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_COMMIT}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString('utf8');
  const moduleDir = path.dirname(path.join(REPO_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+')(\.\.?\/[^']+)(')/g,
    (full, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1015-ast1-writer-'));
  const file = path.join(dir, 'kernel-tree-encode-base.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  });
  return file;
}

const baselineMod = await import(pathToFileURL(loadBaselineModule()).href);
const baselineEncodeTreeV2 = baselineMod.encodeTreeV2;

let initialInlineProvider = null;
test.before(() => {
  initialInlineProvider = getInlineCoreAdapterProvider();
  const wasm = new WebAssembly.Instance(
    new WebAssembly.Module(new Uint8Array(fs.readFileSync(CORE_WASM_PATH))),
    {},
  );
  const sharedInlineAdapter = createInlineCoreAdapter({
    exports: wasm.exports,
    memory: wasm.exports.memory,
  });
  setInlineCoreAdapterProvider(() => sharedInlineAdapter);
});
test.after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

const VIEWPORT = Object.freeze({ width: 1440, height: 900 });
const HAN = '中文段落与多样式混合排版🚀🎨';
const EMOJI = '😀🚀🎨🌏🍕🎉';
const ASCII = 'The quick brown fox jumps over the lazy dog 0123456789 ';

function mixedText(seed, units) {
  let out = '';
  while (out.length < units) {
    const pick = (seed + out.length) % 4;
    out += pick === 0 ? HAN : pick === 1 ? EMOJI : pick === 2 ? ASCII : `token-${seed}-${out.length} `;
  }
  return out.slice(0, units);
}

function buildLargeTextTree(scale) {
  const children = [];
  // Lengths chosen to hit cache limits (11/12/128/129), odd/even payload byte
  // counts, and multi-KB growth boundaries of the shared writer buffer.
  const lengthSchedule = [1, 2, 3, 11, 12, 13, 31, 64, 127, 128, 129, 255, 512, 1023, 2049, 4097, 16385];
  for (let i = 0; i < scale; i += 1) {
    const repeatedClass = `card-row-${i % 32}-primary-active`;
    const repeatedAttr = `data-value-${(i % 40)}-中文属性值-${(i % 7)}`;
    const node = el(i % 3 === 0 ? 'section' : i % 3 === 1 ? 'article' : 'span', {
      id: i % 4 === 0 ? `node-id-${i % 50}-标识` : undefined,
      className: repeatedClass,
      attributes: {
        'data-long-cache-key': repeatedAttr,
        title: `Title ${i % 16} 中文标题 😀😀`,
        ...(i % 5 === 0 ? { 'aria-label': mixedText(i, 45) } : {}),
      },
      style: i % 2 === 0
        ? { color: i % 4 === 0 ? 'rgb(10, 20, 30)' : 'blue', 'font-size': `${12 + (i % 8)}px`, '--accent': '#abcdef' }
        : 'margin: 1px 2px 3px 4px; padding: 0.5rem',
      children: [
        textNode(mixedText(i, lengthSchedule[i % lengthSchedule.length])),
        textNode(`${HAN}${i}${EMOJI}`),
      ],
    });
    if (i % 7 === 0) node.__pseudoStates = ['hover', 'focus'];
    if (i % 11 === 0) node.__pseudoElements = ['::before', '::after'];
    children.push(node);
  }
  return doc([el('main', { id: 'root-main', className: 'app-shell container-fluid', children })]);
}

function buildVirtualDomTree() {
  const vdoc = createVirtualDocument();
  const root = vdoc.createElement('div');
  root.className = 'vd-root 容器';
  root.setAttribute('id', 'vd-root-id');
  for (let i = 0; i < 120; i += 1) {
    const p = vdoc.createElement('p');
    p.setAttribute('style', `color: #${(0x100000 + i * 37).toString(16)}; font-size: ${10 + (i % 20)}px; --x: ${i}px`);
    p.setAttribute('data-idx-label', `索引标签-${i % 24}-abcdefghijkl`);
    p.appendChild(vdoc.createTextNode(`${mixedText(i, 150 + (i % 700))}`));
    root.appendChild(p);
  }
  return root;
}

const OPTION_SETS = [
  { viewport: VIEWPORT },
  { viewport: VIEWPORT, schemaRev: 1, safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 } },
  {
    viewport: VIEWPORT,
    schemaRev: 2,
    media: { pointer: 'fine', hover: 'hover', prefersReducedMotion: 'reduce', aspectRatio: '16/9' },
    pseudoElements: ['::before', '::marker'],
  },
  {
    viewport: VIEWPORT,
    schemaRev: 3,
    safeAreaInsets: [10, 20, 30, 40],
    media: { pointer: 'coarse', hover: 'none', aspectRatio: '4/3' },
    pseudoStates: { hover: true },
  },
];

function assertByteParity(tree, label, options = { viewport: VIEWPORT }) {
  const expected = baselineEncodeTreeV2(tree, options);
  const actual = encodeTreeV2(tree, options);
  assert.ok(actual instanceof Uint8Array, `${label}: result is Uint8Array`);
  assert.equal(actual.byteOffset, 0, `${label}: result byteOffset is 0`);
  assert.equal(actual.length, expected.length, `${label}: byte length`);
  assert.deepStrictEqual(actual, expected, `${label}: exact bytes`);
  return actual;
}

test('AST1 writer: export surface and pure ESM leaf are unchanged', () => {
  const baselineSource = execFileSync('git', ['show', `${BASELINE_COMMIT}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 32 * 1024 * 1024,
  }).toString('utf8');
  const currentSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/air-style/kernel-tree-encode.mjs'),
    'utf8',
  );
  assert.ok(!currentSource.includes('\r'), 'source uses LF line endings');
  assert.ok(!/from\s+['"]node:/.test(currentSource), 'source has no node: imports');
  assert.ok(!/from\s+['"]node:/.test(baselineSource), 'baseline has no node: imports');
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
});

test('AST1 writer: large mixed-language trees match baseline across growth boundaries and options', () => {
  for (let i = 0; i < OPTION_SETS.length; i += 1) {
    assertByteParity(buildLargeTextTree(40), `small-tree opts#${i}`, OPTION_SETS[i]);
  }
  assertByteParity(buildLargeTextTree(900), 'large-tree crossing buffer growth');
  assertByteParity(buildLargeTextTree(25), 'shrunk shared buffer still correct');
  assertByteParity(buildLargeTextTree(2500), 'very large tree crossing multiple doublings');
  assertByteParity(buildVirtualDomTree(), 'VirtualDocument tree with inline styles and CJK/emoji');
});

test('AST1 writer: stringByteCache hit/miss/eviction and odd offsets preserve exact bytes', () => {
  // Fill cache (>4096 distinct 12..128-unit strings) to force eviction while
  // alternating strings that start at odd vs even byte offsets.
  const children = [];
  for (let i = 0; i < 4200; i += 1) {
    children.push(textNode(`cache-entry-${i}-中文🚀`.padEnd(20 + (i % 90), 'x')));
    children.push(el('i', { id: `id-${i}`, className: `c-${i}` }, [
      textNode(mixedText(i, 12 + (i % 117))),
    ]));
  }
  const tree = doc([el('div', { className: 'cache-root' }, children)]);
  assertByteParity(tree, 'cache cold pass');
  assertByteParity(tree, 'cache warm pass');
  assertByteParity(tree, 'cache warm pass 2');

  // Long strings (>128 units) bypass cache and exercise large Uint16 writes
  // at both odd and even start offsets.
  const longKids = [];
  for (let i = 0; i < 64; i += 1) {
    longKids.push(textNode('x'.repeat(i % 2)));
    longKids.push(textNode(mixedText(i * 7 + 1, 5000 + i * 131)));
  }
  assertByteParity(doc([el('div', {}, longKids)]), 'long uncached strings');
});

test('AST1 writer: returned buffers are independent retained copies across calls', () => {
  const small = doc([el('div', { id: 'keep' }, [textNode(`${HAN}${EMOJI}`)])]);
  const first = assertByteParity(small, 'first small');
  const snapshot = first.slice();
  const hashBefore = first.reduce((acc, b) => ((acc * 31 + b) >>> 0), 0);

  assertByteParity(buildLargeTextTree(1200), 'intervening huge encode');
  assertByteParity(buildVirtualDomTree(), 'intervening VDOM encode');

  assert.deepStrictEqual(first, snapshot, 'earlier returned bytes are not overwritten');
  assert.equal(first.length, snapshot.length);
  assert.equal(first.reduce((acc, b) => ((acc * 31 + b) >>> 0), 0), hashBefore);
});
