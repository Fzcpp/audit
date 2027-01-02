/**
 * M983 TEXTENCSEG: byte parity guard for the `collectInlineSegment` warm-path
 * optimization in `src/air-style/kernel-tree-encode.mjs`.
 *
 * The optimized encoder uses `Reflect.ownKeys(style)` on the warm
 * `VStyleDeclaration` cache-hit path (skipping the per-key
 * `getOwnPropertyDescriptor` traps fired by `Object.keys`) and falls back to
 * the full `Object.keys` admission path on any mismatch.
 *
 * Every scenario is compared byte-for-byte against the baseline module loaded
 * from the fixed base commit via `git show` into a temp file. Fixtures cover
 * multi-span inline styles (cssText strings, plain objects, VStyleDeclaration
 * proxies), nested elements, emoji, Chinese text and empty text nodes.
 * Pure Node; no browser or lock involved.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
// Fixed base commit (audit-tower-base merge tree before this mission), so the
// oracle stays valid after this branch merges into the base branch.
const BASELINE_COMMIT = '4f16ed153ee3b1dd972c0133d7fb5ebdb58602cb';
const MODULE_REL = 'src/air-style/kernel-tree-encode.mjs';
const CORE_WASM_PATH = path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm');

function loadBaseline() {
  let source;
  try {
    source = execFileSync('git', ['show', `${BASELINE_COMMIT}:${MODULE_REL}`], {
      cwd: REPO_ROOT,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8');
  } catch {
    return null;
  }
  const moduleDir = path.dirname(path.join(REPO_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+')(\.\.?\/[^']+)(')/g,
    (full, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm983-inline-seg-'));
  const file = path.join(dir, 'kernel-tree-encode-base.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { dir, file };
}

const baselineLoad = loadBaseline();
let baselineEncode = null;

async function loadBaselineEncoder(t) {
  if (!baselineLoad) {
    t.skip(`baseline commit ${BASELINE_COMMIT} not available in this checkout`);
    return null;
  }
  if (!baselineEncode) {
    const mod = await import(pathToFileURL(baselineLoad.file).href);
    baselineEncode = mod.encodeTreeV2;
  }
  return baselineEncode;
}

test.after(() => {
  if (baselineLoad) fs.rmSync(baselineLoad.dir, { recursive: true, force: true });
});

let initialInlineProvider = null;
let sharedInlineAdapter = null;
test.before(() => {
  initialInlineProvider = getInlineCoreAdapterProvider();
  const wasm = new WebAssembly.Instance(
    new WebAssembly.Module(new Uint8Array(fs.readFileSync(CORE_WASM_PATH))),
    {},
  );
  sharedInlineAdapter = createInlineCoreAdapter({ exports: wasm.exports, memory: wasm.exports.memory });
  setInlineCoreAdapterProvider(() => sharedInlineAdapter);
});
test.after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

const VIEWPORT = Object.freeze({ width: 1280, height: 720 });
const EMOJI = '\uD83C\uDF55\uD83D\uDE80';
const HAN = '\u4E2D\u6587\u591A\u6837\u5F0F\u5185\u8054\u6BB5';

function assertBytesEqual(actual, expected, label) {
  assert.ok(actual instanceof Uint8Array, `${label}: actual must be Uint8Array`);
  assert.ok(expected instanceof Uint8Array, `${label}: expected must be Uint8Array`);
  assert.equal(actual.length, expected.length, `${label}: byte length`);
  assert.deepStrictEqual(actual, expected, `${label}: byte content`);
}

function buildFixture() {
  const vdoc = createVirtualDocument();
  const card = vdoc.createElement('div');
  card.setAttribute('style', `color: rgb(10, 20, 30); font-size: 14px; margin: 2px 4px; --${'label'}: ${HAN}`);
  card.className = 'card row';
  card.appendChild(vdoc.createTextNode(`${HAN} ${EMOJI}`));
  const inner = vdoc.createElement('span');
  inner.setAttribute('style', 'font-weight: 700; color: #ff8800; padding: 1px 2px 3px 4px');
  inner.appendChild(vdoc.createTextNode('inner'));
  inner.appendChild(vdoc.createTextNode(''));
  card.appendChild(inner);
  const empty = vdoc.createElement('p');
  empty.setAttribute('style', '');
  card.appendChild(empty);

  const plain = el('section', {
    id: 'plain-section',
    className: 'multi-span',
    attributes: { 'data-label': `${HAN}-${EMOJI}`, 'aria-hidden': 'false' },
    style: {
      color: { value: 'red', important: true },
      'font-family': `'${HAN}', ${EMOJI}, sans-serif`,
      '--accent': '#abcdef',
      webkitTransform: 'scale(1.5)',
    },
    children: [
      textNode(''),
      el('span', { style: 'color: blue; font-size: 12px', children: [textNode(`${EMOJI}${HAN}`)] }),
      el('em', { style: { background: 'linear-gradient(red, blue)', marginTop: '3px' }, children: [textNode('em')] }),
      { tagName: '#COMMENT', textContent: `${HAN}-comment`, childNodes: [] },
      textNode(''),
    ],
  });
  plain.__pseudoStates = ['hover', 'focus-visible'];
  plain.__pseudoElements = ['::before', '::after'];

  const textOnly = el('div', { style: 'text-align: center; letter-spacing: 0.5px; color: green', children: [textNode(`${EMOJI}\u4E2D\u6587`)] });
  const plainNoStyle = el('div', { children: [textNode('plain'), textNode('')] });

  return {
    vdoc,
    root: doc([card, plain, textOnly, plainNoStyle]),
    mutate(vdocRef) {
      card.style.setProperty('color', 'rebeccapurple');
      inner.style.fontSize = '18px';
      inner.style.removeProperty('color');
      card.style.cssText = 'border: 1px solid rgb(1, 2, 3); padding: 2px; --x: 1';
    },
    vdocRef: vdoc,
  };
}

const OPTIONS = Object.freeze({
  viewport: VIEWPORT,
  schemaRev: 3,
  safeAreaInsets: { top: 10, right: 2, bottom: 3, left: 4 },
  media: { pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce', aspectRatio: '16/9' },
  pseudoElements: ['::marker'],
});

test('M983 multi-span inline/nested/emoji/Chinese/empty-text tree matches baseline commit bytes (cold + warm)', async (t) => {
  const baseEncode = await loadBaselineEncoder(t);
  if (!baseEncode) return;
  const fixture = buildFixture();
  const expected = baseEncode(fixture.root, OPTIONS);
  for (let round = 0; round < 6; round += 1) {
    const actual = encodeTreeV2(fixture.root, OPTIONS);
    assertBytesEqual(actual, expected, `round ${round}`);
    assert.deepStrictEqual(actual, expected, `round ${round} deepStrictEqual`);
  }
  // Warm-cache round with default options (different header flags).
  const plainOpts = Object.freeze({ viewport: VIEWPORT });
  const expectedPlain = baseEncode(fixture.root, plainOpts);
  for (let round = 0; round < 4; round += 1) {
    assertBytesEqual(encodeTreeV2(fixture.root, plainOpts), expectedPlain, `plain round ${round}`);
  }
});

test('M983 in-place VStyleDeclaration mutations invalidate the warm path and stay baseline-identical', async (t) => {
  const baseEncode = await loadBaselineEncoder(t);
  if (!baseEncode) return;
  const fixture = buildFixture();
  // Warm the object segment cache first.
  encodeTreeV2(fixture.root, OPTIONS);
  fixture.mutate(fixture.vdocRef);
  for (let round = 0; round < 4; round += 1) {
    const expected = baseEncode(fixture.root, OPTIONS);
    const actual = encodeTreeV2(fixture.root, OPTIONS);
    assertBytesEqual(actual, expected, `post-mutation round ${round}`);
  }
  // Reused declaration: warm then clear/reassign cssText.
  const reused = fixture.vdocRef.createElement('div');
  reused.setAttribute('style', 'color: teal; font-size: 11px; --v: 1');
  const root = doc([reused]);
  for (let round = 0; round < 3; round += 1) {
    assertBytesEqual(encodeTreeV2(root, OPTIONS), baseEncode(root, OPTIONS), `reused round ${round}`);
  }
  reused.style.cssText = '';
  assertBytesEqual(encodeTreeV2(root, OPTIONS), baseEncode(root, OPTIONS), 'empty cssText after warm hit');
  reused.style.cssText = 'margin: 4px; color: #123456; --v: 2';
  assertBytesEqual(encodeTreeV2(root, OPTIONS), baseEncode(root, OPTIONS), 'reassigned cssText after warm hit');
});

test('M983 inline style shapes (strings, plain objects, VStyleDeclaration, empty) match baseline bytes', async (t) => {
  const baseEncode = await loadBaselineEncoder(t);
  if (!baseEncode) return;
  const vdoc = createVirtualDocument();
  const vEl = vdoc.createElement('button');
  vEl.setAttribute('style', 'COLOR: BLUE !important; -webkit-transform: scale(1.5); font-size: 12px; --Foo: 7');
  vEl.style.setProperty('color', 'green', 'important');
  vEl.style.fontSize = '13px';
  const emptyV = vdoc.createElement('div');
  const cases = [
    { style: 'color:red;font-size:12px' },
    { style: 'color:red;color:blue;color:green !important' },
    { style: `font-family: '${HAN}', ${EMOJI}, monospace; content: "${EMOJI}\u4E2D\u6587"` },
    { style: {} },
    { style: { color: 'red', fontSize: { value: '12px', important: true }, '--中文': EMOJI } },
    { style: { cssText: 'margin: 1px 2px; color: red !important', marginTop: '5px' } },
    { style: '' },
    {},
  ];
  const children = cases.map((c, i) => el(i % 2 === 0 ? 'div' : 'span', {
    className: 'multi span',
    attributes: { 'data-i': String(i), 'data-han': HAN },
    ...c,
    children: [textNode(i % 3 === 0 ? '' : `${EMOJI}${HAN}${i}`)],
  }));
  children.push(vEl, emptyV);
  const root = doc(children);
  for (let round = 0; round < 5; round += 1) {
    assertBytesEqual(encodeTreeV2(root, OPTIONS), baseEncode(root, OPTIONS), `shape round ${round}`);
  }
});
