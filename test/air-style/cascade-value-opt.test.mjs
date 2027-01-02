/**
 * M1097 RUSTCASCADEVAL: byte-for-byte differential guard for the style cascade
 * declaration value/property allocation optimization in
 * `crates/audit-style-kernel/src/cascade.rs` (`Rc<str>` sharing for `Decl` and
 * `PreRuleDecl` strings, borrowed `&Decl` slices through filtering/sorting/
 * longhand expansion, allocation-free `longhands_of` iterator, and
 * `normalize_property_name` / `split_important` allocation reduction).
 *
 * Loads baseline core wasm from fixed 40-char commit
 * `f0de0f5b400dc4c7ca6e61c2d49ce8812af4d413` via
 * `git show <sha>:crates/audit-core/dist/audit_core.wasm` (temporary file removed
 * in `finally`) and compares two independent wasm instances across:
 *  - same-specificity source order overrides, `!important` vs normal vs inline,
 *    inline normal vs author important, shorthand/longhand interleavings;
 *  - `inherit` / `initial` / `unset` / `revert` wide keywords and parent
 *    inheritance of color, font-size, line-height, custom properties (`var()`
 *    with fallbacks, `initial` reset of custom props);
 *  - CSS initial fallback for non-inherited properties (display, margin,
 *    border-style, opacity, transform) when `initial` or `revert` is applied;
 *  - media query on/off rules (`min-width` / `max-width` strings and bound
 *    objects, `prefers-reduced-motion: reduce`) toggled via viewport/media edits
 *    during dirty steps;
 *  - pseudo-elements (`::before`, `::after`) inheriting from originating element
 *    and matched by complex selectors, plus multi class/id/tag/attribute rules;
 *  - full resolve plus <= 16 random dirty steps per (fixture, ruleSet) pair
 *    (within the <= 20 step budget), asserting StyleRecord words, error words,
 *    UST1 side bytes and UST1 words (plus sgp1/sct1/scx1/scr1) are deepStrictEqual;
 *  - ABI 5, capabilities 0x7ffffffe (2147483646), exact 325 exports surface;
 *  - negative controls proving the assertions fail on mutated cascade results
 *    and on single-bit StyleRecord / UST1 side-word corruption.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeTreeV2, collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = 'f0de0f5b400dc4c7ca6e61c2d49ce8812af4d413';
const WASM_REL = 'crates/audit-core/dist/audit_core.wasm';
const CURRENT_WASM_PATH = path.join(REPO_ROOT, WASM_REL);

const MEDIA = Object.freeze({
  pointer: 'fine',
  hover: 'hover',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'no-preference',
  aspectRatio: 0,
});

const CLASSES = ['a', 'b', 'c', 'card', 'item', 'wide', 'compact', 'hero'];
const TAGS = ['div', 'section', 'span', 'article', 'p', 'button', 'ul', 'li', 'h2'];

function instantiateCore(wasmBytes) {
  const module = new WebAssembly.Module(new Uint8Array(wasmBytes));
  const imports = WebAssembly.Module.imports(module);
  const exportsList = WebAssembly.Module.exports(module);
  assert.equal(imports.length, 0, 'core must have 0 imports');
  assert.equal(exportsList.length, 325, 'core must expose exactly 325 exports');
  assert.equal(exportsList.filter((e) => e.kind === 'function').length, 324);
  assert.equal(exportsList.filter((e) => e.kind === 'memory').length, 1);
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

function treeOptions(mediaOverride, viewportOverride) {
  return {
    viewport: { width: 1280, height: 800, ...(viewportOverride || {}) },
    defaultFontSize: 16,
    uaDefaults: true,
    schemaRev: 3,
    safeAreaInsets: { top: 11, right: 12, bottom: 13, left: 14 },
    media: { ...MEDIA, ...(mediaOverride || {}) },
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
  while (out.size < count) out.add(CLASSES[Math.floor(rng() * CLASSES.length)]);
  return Array.from(out).join(' ');
}

function buildCascadeFixture(seed) {
  const rng = makeRng(seed);
  const branches = [];
  for (let b = 0; b < 3; b += 1) {
    const items = [];
    for (let i = 0; i < 12; i += 1) {
      const inner = [];
      for (let j = 0; j < 3; j += 1) {
        inner.push(el(j % 2 === 0 ? 'span' : 'em', {
          className: `${CLASSES[(i + j + b) % CLASSES.length]} ${j === 0 ? 'item' : 'card'} ${rng() < 0.3 ? 'a' : ''}`,
          id: i === 2 && j === 0 && b === 1 ? 'deep-id' : '',
          attributes: { 'data-k': j === 0 ? 'yes' : `v${j}`, title: `t${(i + j) % 4}` },
          pseudoElements: (i + j + b) % 7 === 0 ? ['before', 'after'] : undefined,
        }));
      }
      items.push(el(i % 3 === 0 ? 'div' : i % 3 === 1 ? 'section' : 'p', {
        className: `${i % 4 === 0 ? 'a card' : 'b item'} ${pickClasses(rng, 2)}`,
        id: b === 0 && i === 3 ? 'item-3' : '',
        attributes: {
          'data-k': i % 2 === 0 ? 'yes' : 'odd',
          ...(i === 4 && b === 0 ? { hidden: '' } : {}),
        },
        style: i % 5 === 0
          ? { color: '#331144', '--custom-inline': `${10 + i}px`, 'margin-left': '3px !important' }
          : i % 5 === 1
            ? { 'font-size': '18px', padding: '2px 4px' }
            : {},
        children: inner,
        pseudoElements: i % 4 === 0 ? ['before'] : i % 6 === 0 ? ['after'] : undefined,
      }));
    }
    branches.push(el(b === 0 ? 'article' : b === 1 ? 'section' : 'ul', {
      className: `branch b${b} ${b % 2 === 0 ? 'a' : 'c'} card`,
      id: b === 0 ? 'main-branch' : '',
      style: b === 1 ? { color: '#224466', '--accent': '#aa5500' } : {},
      children: items,
    }));
  }
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [el('main', {
      id: 'root',
      className: 'a wrap hero',
      style: { color: '#112233', 'font-size': '17px', '--accent': '#556677', '--spacing': '9px' },
      children: branches,
    })],
  });
}

function buildRuleSets() {
  const importantCascade = {
    name: 'important-wide-cascade',
    dirtySteps: 16,
    rules: [
      {
        selector: '*',
        declarations: {
          color: '#101010',
          'font-size': '14px',
          margin: '1px 2px 3px 4px',
          padding: '2px',
          '--accent': '#111111',
          'box-sizing': 'border-box',
        },
      },
      {
        selector: '.card',
        declarations: {
          color: '#222222 !important',
          'margin-top': '11px',
          'margin-left': '7px',
          padding: '5px 6px',
          border: '1px solid #333333',
          'line-height': '1.5',
        },
      },
      {
        selector: 'div.card',
        declarations: {
          color: '#333333 !important',
          'margin-top': '21px !important',
          border: '3px dashed #444444',
          'border-left-width': '5px',
          'border-top-width': '2px',
        },
      },
      {
        selector: '.b.card',
        declarations: {
          color: '#555555',
          'margin-top': '31px !important',
          'border-left-color': '#ff00ff',
          background: '#e0e0e0 none no-repeat',
          '--accent': 'initial',
        },
      },
      {
        selector: '#item-3',
        declarations: {
          color: '#666666 !important',
          width: '120px',
          'font-size': 'initial',
          'line-height': 'inherit',
          display: 'flex',
        },
      },
      {
        selector: '#item-3.card.a',
        declarations: {
          color: '#777777',
          'font-size': 'revert',
          margin: 'initial',
          padding: 'unset',
          'border-style': 'inherit',
        },
      },
      {
        selector: '.item',
        declarations: {
          color: 'var(--accent, #abcdef)',
          width: 'calc(var(--spacing, 8px) * 3)',
          'font-weight': 'bold',
          'text-transform': 'uppercase',
          'letter-spacing': '0.5px',
          '--inherit-from-parent': 'inherit',
        },
      },
      {
        selector: '.item.a',
        declarations: {
          color: 'var(--missing-var, var(--accent, #123456))',
          opacity: '0.85',
          'background-color': 'initial',
          visibility: 'visible',
        },
      },
      {
        selector: 'div > .item:first-child',
        declarations: { color: '#008800', 'padding-top': '13px', 'z-index': '4' },
      },
      {
        selector: 'section .b + span.item',
        declarations: { color: '#880088', 'text-decoration': 'underline' },
      },
      {
        selector: '[data-k="yes"].item',
        declarations: { 'background-color': '#99ccff', 'border-color': '#123456' },
      },
      {
        selector: '.a.b.c, #root .hero .card',
        declarations: { 'min-height': '20px', 'max-width': '640px', 'flex-grow': '2' },
      },
      {
        selector: '.card::before',
        declarations: {
          content: '"B"',
          display: 'inline-block',
          color: '#cc2200',
          'font-size': '11px',
          width: '7px',
          margin: '1px',
          background: '#ffff00',
        },
      },
      {
        selector: '.card.a::before',
        declarations: { color: '#00cc00 !important', 'font-size': '13px' },
      },
      {
        selector: 'div > span.item::after',
        declarations: {
          content: '"A"',
          position: 'absolute',
          'font-weight': 'bold',
          'border-bottom': '2px solid #0000cc',
        },
      },
      {
        selector: '#deep-id',
        declarations: { 'text-stroke': '1px #222222', transform: 'rotate(3deg)', 'white-space': 'nowrap' },
      },
      {
        selector: '.wide-rule-only',
        media: '(min-width: 900px)',
        declarations: { color: '#c000c0', width: '900px', display: 'grid' },
      },
      {
        selector: '.card',
        media: '(min-width: 900px)',
        declarations: { 'margin-bottom': '44px !important', 'font-size': '19px' },
      },
      {
        selector: '.card',
        media: '(max-width: 700px)',
        declarations: { color: '#00cccc !important', padding: '9px' },
      },
      {
        selector: '.item',
        media: { minWidth: 1000, maxWidth: 1600 },
        declarations: { 'padding-right': '17px !important', 'letter-spacing': '2px' },
      },
      {
        selector: '.item',
        media: '(prefers-reduced-motion: reduce)',
        declarations: { 'transition-property': 'none', opacity: '0.5 !important' },
      },
      {
        selector: '.card',
        declarations: {
          'padding-left': 'env(safe-area-inset-left, 1px)',
          'margin-right': 'env(safe-area-inset-right)',
        },
      },
      {
        selector: 'button, input',
        declarations: { 'font-family': 'monospace', 'box-sizing': 'content-box' },
      },
    ],
  };

  const shorthandAndKeywords = {
    name: 'shorthand-wide-keywords',
    dirtySteps: 14,
    rules: [
      {
        selector: 'div, section, article, ul, p',
        declarations: {
          margin: '4px 8px',
          padding: '2px 6px 10px',
          'border-width': '2px',
          'border-style': 'solid',
          'border-color': '#123456',
          font: 'italic 600 16px/1.4 serif',
          background: '#fafafa',
          overflow: 'hidden',
          'flex': '1 1 auto',
        },
      },
      {
        selector: '.card',
        declarations: {
          margin: 'inherit',
          padding: 'initial',
          border: 'unset',
          'font-size': 'revert-layer',
          'background-color': 'initial',
          'line-height': 'normal !important',
        },
      },
      {
        selector: '.card.item',
        declarations: {
          margin: '2px !important',
          'margin-top': '6px',
          'padding-left': 'inherit !important',
          'border-top': '4px dotted #abcdef',
          'border-left': 'none',
          'grid-gap': '12px 18px',
          'place-items': 'center start',
        },
      },
      {
        selector: 'div[class~="card"][data-k]',
        declarations: {
          'word-wrap': 'break-word',
          'backgroundColor': '#112233',
          '-webkit-text-stroke': '1px #445566',
          'border-radius': '4px 8px',
          'inset': '1px 2px 3px 4px',
          'position': 'relative',
        },
      },
      {
        selector: '.a:not(.c) .item, section > p.card',
        declarations: { color: '#5a5a5a', 'font-weight': 700, opacity: '0.75' },
      },
      {
        selector: '#root > * + *',
        declarations: { 'margin-top': '15px', 'border-bottom': '1px solid #999999' },
      },
      {
        selector: '.card::after',
        declarations: { display: 'block', content: '"x"', color: 'inherit', 'font-size': 'inherit' },
      },
      {
        selector: '[title="t1"]',
        media: '(min-width: 1100px) and (max-width: 1300px)',
        declarations: { 'outline-style': 'dashed', 'outline-width': '3px', color: '#1010f0' },
      },
      {
        selector: '.b',
        media: { minWidth: 500, maxWidth: 1400 },
        declarations: { 'border-bottom-color': '#abcdef', 'z-index': '9' },
      },
      {
        selector: 'li',
        declarations: { display: 'list-item', 'list-style-type': 'square' },
      },
    ],
  };

  return [importantCascade, shorthandAndKeywords];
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
      return core.air_style_register_rules(handle, ptr, apr1.length) >>> 0;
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
  const wordsOf = (u8) => new Uint32Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
  assert.deepStrictEqual(wordsOf(actual.sideBytes), wordsOf(expected.sideBytes), `${label}: UST1 side table words`);
  assert.deepStrictEqual(actual.sgp1, expected.sgp1, `${label}: sgp1`);
  assert.deepStrictEqual(actual.sct1, expected.sct1, `${label}: sct1`);
  assert.deepStrictEqual(actual.scx1, expected.scx1, `${label}: scx1`);
  assert.deepStrictEqual(actual.scr1, expected.scr1, `${label}: scr1`);
}

function mutateTreeAndEnv(root, rng, step, mediaState, viewportState) {
  const entries = collectTreeEntries(root, treeOptions()).entries.filter((e) => e.isElement);
  const dirty = [];
  const touches = 2 + (step % 4);
  for (let t = 0; t < touches; t += 1) {
    const entry = entries[Math.floor(rng() * entries.length)];
    const n = entry.node;
    const kind = (step + t) % 7;
    if (kind === 0) {
      n.className = `${n.className.includes('card') ? 'item' : 'card'} ${CLASSES[Math.floor(rng() * CLASSES.length)]} wide-rule-only`;
    } else if (kind === 1) {
      n.style = {
        ...(n.style || {}),
        color: step % 2 === 0 ? 'inherit' : '#993311 !important',
        'margin-top': `${(step % 11) + 2}px`,
      };
    } else if (kind === 2) {
      n.style = {
        ...(n.style || {}),
        '--accent': step % 3 === 0 ? 'initial' : '#4455aa',
        'font-size': step % 2 === 0 ? 'unset' : '20px',
      };
    } else if (kind === 3) {
      n.attributes['data-k'] = n.attributes['data-k'] === 'yes' ? 'odd' : 'yes';
    } else if (kind === 4) {
      n.id = n.id === 'item-3' ? '' : 'item-3';
    } else if (kind === 5) {
      mediaState.prefersReducedMotion = mediaState.prefersReducedMotion === 'reduce' ? 'no-preference' : 'reduce';
      viewportState.width = step % 3 === 0 ? 680 : step % 3 === 1 ? 1150 : 1350;
    } else {
      n.className = `${pickClasses(rng, 2)} card`;
    }
    dirty.push(entry.index);
  }
  return Array.from(new Set(dirty)).sort((a, b) => a - b);
}

function cloneSnapshot(s) {
  return {
    status: s.status,
    nodeCount: s.nodeCount,
    styles: s.styles.slice(),
    errors: s.errors.slice(),
    sideBytes: s.sideBytes.slice(),
    sgp1: s.sgp1.slice(),
    sct1: s.sct1.slice(),
    scx1: s.scx1.slice(),
    scr1: s.scr1.slice(),
  };
}

test('M1097 cascade value allocation optimization matches baseline wasm byte-for-byte', () => {
  const t0 = Date.now();
  assert.equal(BASELINE_COMMIT.length, 40);
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/);
  execFileSync('git', ['cat-file', '-e', `${BASELINE_COMMIT}:${WASM_REL}`], { cwd: REPO_ROOT });

  const baselineWasm = execFileSync('git', ['show', `${BASELINE_COMMIT}:${WASM_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  const currentWasm = fs.readFileSync(CURRENT_WASM_PATH);
  const currentSha256 = crypto.createHash('sha256').update(currentWasm).digest('hex');
  assert.notEqual(
    crypto.createHash('sha256').update(baselineWasm).digest('hex'),
    currentSha256,
    'baseline and rebuilt wasm sha256 must differ (real rebuild, fixed baseline commit)',
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1097-cascval-base-'));
  try {
    const tmpFile = path.join(tmpDir, 'baseline_audit_core.wasm');
    fs.writeFileSync(tmpFile, baselineWasm);
    const baselineCore = instantiateCore(fs.readFileSync(tmpFile));
    const currentCore = instantiateCore(currentWasm);

    for (const [label, core] of [['baseline', baselineCore], ['current', currentCore]]) {
      assert.equal(core.air_core_abi_version(), 5, `${label}: ABI version`);
      assert.equal(core.air_core_capabilities() >>> 0, 0x7ffffffe, `${label}: capabilities`);
      assert.equal(core.air_core_capabilities() >>> 0, 2147483646, `${label}: caps decimal`);
    }

    const ruleSets = buildRuleSets();
    const seeds = [1101, 2202, 3303];
    let fullResolves = 0;
    let dirtyResolves = 0;
    let negativeControls = 0;

    for (let fi = 0; fi < seeds.length; fi += 1) {
      for (let ri = 0; ri < ruleSets.length; ri += 1) {
        const rs = ruleSets[ri];
        assert.ok(rs.dirtySteps <= 20, 'dirty step count stays within budget');
        const root = buildCascadeFixture(seeds[fi]);
        const apr1 = encodeKernelRules(rs.rules);
        const baseSession = makeSession(baselineCore);
        const currSession = makeSession(currentCore);
        const rng = makeRng(seeds[fi] * 17 + ri * 97);
        const mediaState = { prefersReducedMotion: 'no-preference' };
        const viewportState = { width: 1280, height: 800 };
        try {
          assert.equal(baseSession.registerRules(apr1), 0);
          assert.equal(currSession.registerRules(apr1), 0);

          const opts0 = treeOptions(mediaState, viewportState);
          const fullTree = encodeTreeV2(root, opts0);
          assert.equal(baseSession.setTree(fullTree), currSession.setTree(fullTree));
          const fullBase = baseSession.resolve();
          const fullCurr = currSession.resolve();
          assertSnapshotsEqual(fullCurr, fullBase, `seed=${seeds[fi]}/${rs.name} full`);
          assert.ok(fullCurr.styles.some((w) => w !== 0), 'non-empty StyleRecord words');
          assert.ok(fullCurr.errors.some((e) => e === 0), 'resolved error rows present');
          fullResolves += 1;

          if (fi === 0 && ri === 0) {
            const corruptedStyles = cloneSnapshot(fullBase);
            const flipIdx = corruptedStyles.styles.findIndex((w) => w !== 0);
            assert.ok(flipIdx >= 0, 'found non-zero StyleRecord word to flip');
            corruptedStyles.styles[flipIdx] ^= 0x00010000;
            assert.throws(
              () => assertSnapshotsEqual(fullCurr, corruptedStyles, 'neg: flipped StyleRecord word'),
              /StyleRecord words/,
            );
            negativeControls += 1;

            const corruptedSide = cloneSnapshot(fullBase);
            corruptedSide.sideBytes[16] ^= 0x01;
            assert.throws(
              () => assertSnapshotsEqual(fullCurr, corruptedSide, 'neg: flipped UST1 side byte'),
              /UST1 side bytes|UST1 side table words/,
            );
            negativeControls += 1;

            const perturbedSession = makeSession(baselineCore);
            try {
              const perturbedRules = rs.rules.map((r) => ({ ...r, declarations: { ...r.declarations } }));
              perturbedRules[1].declarations.color = '#abcdef !important';
              perturbedRules[2].declarations['margin-top'] = '99px !important';
              const pApr1 = encodeKernelRules(perturbedRules);
              assert.equal(perturbedSession.registerRules(pApr1), 0);
              assert.equal(perturbedSession.setTree(fullTree), 0);
              const perturbedSnap = perturbedSession.resolve();
              assert.throws(
                () => assertSnapshotsEqual(perturbedSnap, fullBase, 'neg: perturbed cascade rules'),
              );
              negativeControls += 1;
            } finally {
              perturbedSession.dispose();
            }
          }

          for (let step = 1; step <= rs.dirtySteps; step += 1) {
            const dirtyHint = mutateTreeAndEnv(root, rng, step, mediaState, viewportState);
            const dirtyTree = encodeTreeV2(root, treeOptions(mediaState, viewportState));
            const bStatus = baseSession.setTree(dirtyTree, dirtyHint);
            const cStatus = currSession.setTree(dirtyTree, dirtyHint);
            assert.equal(cStatus, bStatus, `step ${step}: set_tree status parity`);
            assertSnapshotsEqual(
              currSession.resolve(),
              baseSession.resolve(),
              `seed=${seeds[fi]}/${rs.name} dirty step ${step}`,
            );
            dirtyResolves += 1;

            if (step % 4 === 0) {
              const fTree = encodeTreeV2(root, treeOptions(mediaState, viewportState));
              assert.equal(baseSession.setTree(fTree), cStatus);
              assert.equal(currSession.setTree(fTree), cStatus);
              assertSnapshotsEqual(
                currSession.resolve(),
                baseSession.resolve(),
                `seed=${seeds[fi]}/${rs.name} post-dirty full step ${step}`,
              );
              fullResolves += 1;
            }
          }
        } finally {
          baseSession.dispose();
          currSession.dispose();
        }
      }
    }

    assert.equal(negativeControls, 3, 'all three negative controls verified');
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 15000, `differential test must finish < 15s, took ${elapsedMs} ms`);
    console.log(`[M1097] cascade-value-opt differential passed: full=${fullResolves}, dirty=${dirtyResolves}, neg=${negativeControls}, sha=${currentSha256}, ${elapsedMs} ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
