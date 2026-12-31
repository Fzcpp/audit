/**
 * M1469: precompiled CSS rules end-to-end wiring tests (pure Node, no browser).
 *
 * Covers the offline APR1 baker (tools/air-compiler/bake-rules.mjs), the
 * air-assembly consumption path (`options.precompiledRules` bytes / decoded
 * table), the air-web-boot forwarding + fetch options
 * (`options.precompiledRules` / `options.precompiledRulesUrl`), negative
 * fail-closed paths, post-init incremental updates, and the baker CLI output
 * guards.
 *
 * The baker and codec modules live under tools/ (Node-only). The Node-only
 * tools + boot helper modules are loaded with dynamic import() so the static
 * import allowlist of test/air-assembly/assembly-failures.test.mjs (node:,
 * ../../src/air-*, ./) stays untouched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { BASE_HIDE_RULES } from '../../src/air-assembly/css-text.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  DISPLAY,
  POSITION,
  STYLE_U32,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
} from './helpers.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

const bakerModule = await import('../../tools/air-compiler/bake-rules.mjs');
const codecModule = await import('../../tools/air-compiler/precompiled-rules.mjs');
const webBootHelpers = await import('../air-web-boot/helpers.mjs');

const {
  bakeCssTextsToPrecompiled,
  bakeCssTextsToPrecompiledTable,
  bakeGameSiteRules,
  assertBakeOutputPathAllowed,
  main: bakeCliMain,
} = bakerModule;
const { decodePrecompiledRules, encodePrecompiledRules } = codecModule;
const { createFakeEnv, createFetchTable, createStubAssemblyFactory, readCoreWasm } = webBootHelpers;

const WASM = readFontShaperWasm();
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(HERE, '../../tools/air-compiler/bake-rules.mjs');
const AUDIT_ROOT = path.resolve(HERE, '../..');
const VIEWPORT_WIDE = { width: 800, height: 600, dpr: 1 };
const VIEWPORT_NARROW = { width: 500, height: 600, dpr: 1 };
const VIEWPORT_TOO_WIDE = { width: 1000, height: 600, dpr: 1 };
const BOOT_BASE = 'https://games.test/box/index.html';
const RULES_URL = 'https://games.test/box/rules.apr1';

function queryViewportOf(viewport) {
  return { width: viewport.width, height: viewport.height };
}

function buildAssembly({ html, cssTexts = [], precompiledRules, viewport = VIEWPORT_WIDE, composite }) {
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: { width: viewport.width, height: viewport.height, dpr: viewport.dpr },
  });
  const doc = buildDocumentFromHtml(html);
  // W3.2: the runtime never compiles CSS text; tests that pass cssTexts bake
  // them offline into the APR1 table the assembly requires.
  const rules = precompiledRules !== undefined
    ? precompiledRules
    : bakeCssTextsToPrecompiledTable(cssTexts).table;
  const options = {
    platform,
    shaperWasmBytes: WASM,
    doc,
    precompiledRules: rules,
    viewport: { width: viewport.width, height: viewport.height, dpr: viewport.dpr },
    // JS-oracle harness: this suite inspects JS plan internals (drawPlan /
    // capturePlans) so it opts out of the M387 kernel default.
    renderPlanMode: 'js',
  };
  if (composite !== undefined) options.composite = composite;
  const handle = createAir1RuntimeAssembly(options);
  return { handle, doc, platform };
}

function capturePlans(handle) {
  const plans = [];
  const original = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function captureDrawPlan(input, packed, ctx) {
    plans.push(input);
    return original.call(handle.renderer, input, packed, ctx);
  };
  return plans;
}

function resolveRecord(handle, node, viewport) {
  return handle.styleResolver.resolveNode(node, { viewport: queryViewportOf(viewport) });
}

function recordBytes(record) {
  return new Uint8Array(record.buffer, record.byteOffset, record.byteLength);
}

function colorOf(record, base) {
  return [0, 1, 2, 3].map((offset) => readStyleF32(record, base + offset));
}

function assertClose(actual, expected, message, eps = 1e-4) {
  assert.ok(Number.isFinite(actual), `${message}: expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${message}: expected ${actual} ~= ${expected} (eps ${eps})`);
}

function assertColorClose(actual, expected, message) {
  for (let i = 0; i < 4; i += 1) {
    assertClose(actual[i], expected[i], `${message} channel ${i}`);
  }
}

const NTH_PSEUDO_NAMES = new Set([
  'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type',
]);

// The offline selector compiler stores the canonical An+B spelling in the
// metadata `arg` field (`2n` -> `even`), while the runtime parser keeps the
// source spelling; resolver matching consumes a/b/of. Normalize only that
// metadata field when comparing AST shapes.
function normalizeNthArgMetadata(node) {
  if (Array.isArray(node)) return node.map(normalizeNthArgMetadata);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'arg' && node.kind === 'pseudo' && NTH_PSEUDO_NAMES.has(node.name) && typeof value === 'string') {
      out[key] = '<an+b>';
    } else {
      out[key] = normalizeNthArgMetadata(value);
    }
  }
  return out;
}

function collectElements(root) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#') {
      out.push(node);
    }
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (const child of kids) walk(child);
  };
  walk(root);
  return out;
}

function assertElementRecordsEqual(handleA, docA, handleB, docB, viewport, label) {
  const elementsA = collectElements(docA);
  const elementsB = collectElements(docB);
  assert.equal(elementsA.length, elementsB.length, `${label}: element count`);
  for (let i = 0; i < elementsA.length; i += 1) {
    const recA = resolveRecord(handleA, elementsA[i], viewport);
    const recB = resolveRecord(handleB, elementsB[i], viewport);
    assert.ok(recA, `${label}: missing baseline record for element ${i} (${elementsA[i].tagName})`);
    assert.ok(recB, `${label}: missing precompiled record for element ${i} (${elementsB[i].tagName})`);
    assert.deepEqual(
      recordBytes(recA),
      recordBytes(recB),
      `${label}: StyleRecord mismatch at element ${i} (${elementsA[i].tagName}.${elementsA[i].className || ''})`,
    );
  }
}

// ---- fixture site ---------------------------------------------------------

const INLINE_HEAD_CSS = `
.panel {
  display: flex; position: relative; width: 320px; height: 120px;
  background-color: lab(50% 10 10); color: color-mix(in srgb, red 50%, blue);
  margin: 4px; padding: 6px; z-index: 2; font-size: 18px;
}
.panel > .card { color: oklch(0.6 0.15 180); background-color: hsl(120, 100%, 25%); }
.card { color: #404040 !important; }
#target.card.box { color: #303030; }
.card::before { content: "x"; display: block; width: 10px; height: 10px; background-color: #123456; }
.btn:hover { z-index: 7; }
.item:not(.disabled) { opacity: 0.9; }
.has:has(> .note) { opacity: 0.85; }
.media-box { color: #123456; letter-spacing: 0.42em; }
@media (min-width: 600px) and (max-width: 900px) {
  .media-box { color: #abcdef; }
  .panel { width: 400px; }
}
@media (min-width: 600px) {
  @media (max-width: 900px) { .media-box { opacity: 0.6; } }
}
`;

const BASE_CSS = `
.cross-sheet { color: #111111; }
.panel .note { opacity: 0.4; }
.list li:nth-child(2n) { z-index: 20; }
.btn { letter-spacing: 1.5px; }
@media (min-width: 600px) { .cross-sheet { color: #333333; } }
`;

const INLINE_BODY_CSS = `
.body-inline { letter-spacing: 2px; }
.item.disabled { opacity: 0.25; }
.item.disabled + .list { opacity: 0.3; }
`;

const LATE_CSS = `
.cross-sheet { color: #222222; }
.body-inline { letter-spacing: 3px; }
.has > .note { z-index: 5; }
@media (max-width: 599px) { .cross-sheet { color: #444444; } }
`;

function fixtureHtml() {
  return [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    '<!-- <style>.commented-out { color: #ff00ff; }</style> <link rel="stylesheet" href="css/commented.css"> -->',
    `<style>${INLINE_HEAD_CSS}</style>`,
    '<link rel="stylesheet" href="css/base.css">',
    '<link rel="icon" href="favicon.ico">',
    '<link rel="stylesheet" disabled href="css/disabled.css">',
    '</head>',
    '<body>',
    '<div id="app" class="app">',
    '  <section class="panel">',
    '    <div id="target" class="box card"><p class="note zhost">note</p><span class="badge">b</span></div>',
    '    <div class="item disabled"></div>',
    '    <ul class="list"><li class="item">1</li><li class="item">2</li><li class="item">3</li></ul>',
    '    <button class="btn">go</button>',
    '    <div class="cross-sheet"></div>',
    '    <div class="media-box"></div>',
    '    <div class="has"><span class="note">h</span></div>',
    '    <div class="body-inline"></div>',
    '  </section>',
    '</div>',
    `<style>${INLINE_BODY_CSS}</style>`,
    '<link rel="stylesheet" href="css/late.css">',
    `<script>var decoy = '<style>.script-decoy{color:#ff00ff}</style><link rel="stylesheet" href="css/script-decoy.css">';</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

function createFixtureSite(rootDir) {
  const siteDir = path.join(rootDir, 'site');
  fs.mkdirSync(path.join(siteDir, 'css'), { recursive: true });
  const html = fixtureHtml();
  fs.writeFileSync(path.join(siteDir, 'game.html'), html, 'utf8');
  fs.writeFileSync(path.join(siteDir, 'css', 'base.css'), BASE_CSS, 'utf8');
  fs.writeFileSync(path.join(siteDir, 'css', 'late.css'), LATE_CSS, 'utf8');
  return {
    siteDir,
    html,
    cssTexts: [INLINE_HEAD_CSS, BASE_CSS, INLINE_BODY_CSS, LATE_CSS],
  };
}

// ---- 1. baker / site fixture ---------------------------------------------

test('M1469 baker site fixture: deterministic APR1 bytes, AST parity and document-order cssFiles', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1469-bake-'));
  try {
    const site = createFixtureSite(tmp);
    const outPath = path.join(tmp, 'out', 'rules.apr1');
    const first = await bakeGameSiteRules({ siteDir: site.siteDir, outPath });
    const second = await bakeGameSiteRules({ siteDir: site.siteDir });
    const third = await bakeCssTextsToPrecompiled(site.cssTexts);

    assert.ok(first.bytes instanceof Uint8Array);
    assert.deepEqual([...first.bytes.subarray(0, 4)], [0x41, 0x50, 0x52, 0x31], 'APR1 magic');
    assert.deepEqual(first.bytes, second.bytes, 'site bakes are byte-identical');
    assert.deepEqual(first.bytes, third, 'bakeCssTextsToPrecompiled matches site bake');
    assert.deepEqual(fs.readFileSync(outPath), Buffer.from(first.bytes), 'outPath receives exact bytes');
    assert.equal(first.outPath, outPath);

    assert.deepEqual(first.diagnostics, [], 'fixture has no skipped constructs');
    assert.equal(first.skippedCount, 0);
    assert.equal(first.ruleCount, 24);
    assert.ok(first.cssFiles.length === 4);
    assert.deepEqual(
      first.cssFiles.map((entry) => entry.kind),
      ['inline', 'external', 'inline', 'external'],
      'inline <style> and <link> sources follow document order (comments/scripts/disabled links ignored)',
    );
    assert.equal(first.cssFiles[1].file, 'css/base.css');
    assert.equal(first.cssFiles[3].file, 'css/late.css');

    assert.equal(first.manifest.format, 'APR1');
    assert.equal(first.manifest.formatVersion, 1);
    assert.match(first.manifest.sourceCssSha256, /^[0-9a-f]{64}$/);
    assert.equal(first.manifest.ruleCount, first.ruleCount);
    assert.equal(first.manifest.diagnosticsCount, 0);
    assert.equal(first.manifest.skippedCount, 0);
    assert.equal(first.manifest.entryHtml, 'game.html');

    const decoded = decodePrecompiledRules(first.bytes);
    assert.equal(decoded.version, 1);
    assert.equal(decoded.rules.length, first.ruleCount);
    assert.deepEqual(decoded.diagnostics, []);
    const runtimeCompiled = compileCssTextsToRules(site.cssTexts);
    assert.equal(decoded.rules.length, runtimeCompiled.rules.length, 'rule count matches runtime compile');
    for (let i = 0; i < decoded.rules.length; i += 1) {
      const rule = decoded.rules[i];
      assert.equal(typeof rule.selector, 'object', `rule ${i} selector is a materialized AST object`);
      assert.equal(rule.selector.kind, 'list');
      assert.equal(typeof rule.selectorKey, 'string');
      assert.equal(rule.selector.text, rule.selectorKey, `rule ${i} list text mirrors selectorKey`);
      assert.deepEqual(
        normalizeNthArgMetadata(rule.selector),
        normalizeNthArgMetadata(parseSelectorList(rule.selectorKey)),
        `rule ${i} AST matches the runtime parser AST (${rule.selectorKey})`,
      );
      if (rule.selectorKey === '.list li:nth-child(2n)') {
        const nth = rule.selector.selectors[0].parts[1].simples[1];
        assert.equal(nth.kind, 'pseudo');
        assert.equal(nth.name, 'nth-child');
        assert.equal(nth.a, 2);
        assert.equal(nth.b, 0);
      }
      assert.equal(rule.order, runtimeCompiled.rules[i].order, `rule ${i} cascade order matches runtime`);
      assert.equal(rule.media, runtimeCompiled.rules[i].media, `rule ${i} media matches runtime`);
      assert.deepEqual(
        rule.declarations,
        runtimeCompiled.rules[i].declarations,
        `rule ${i} declarations match runtime`,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- 2. assembly parity ---------------------------------------------------

test('M1469 precompiled rules match compiled CSS computed styles across elements, pseudos and viewports', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1469-parity-'));
  let baseline = null;
  let precompiled = null;
  try {
    const site = createFixtureSite(tmp);
    const baked = await bakeGameSiteRules({ siteDir: site.siteDir });

    baseline = buildAssembly({ html: site.html, cssTexts: site.cssTexts, viewport: VIEWPORT_WIDE });
    precompiled = buildAssembly({
      html: site.html,
      cssTexts: site.cssTexts,
      precompiledRules: baked.bytes,
      viewport: VIEWPORT_WIDE,
    });

    const statsA = baseline.handle.getStats().css;
    const statsB = precompiled.handle.getStats().css;
    assert.equal(statsA.precompiled, true, 'baseline is baked too (runtime CSS text compile removed)');
    assert.equal(statsB.precompiled, true, 'precompiled branch is active');
    assert.equal(statsB.sourceCount, 0, 'static cssSources were not compiled');
    assert.equal(statsB.ruleCount, baked.ruleCount);
    assert.equal(statsA.ruleCount, statsB.ruleCount, 'rule count parity');

    for (const viewport of [VIEWPORT_WIDE, VIEWPORT_NARROW, VIEWPORT_TOO_WIDE]) {
      assertElementRecordsEqual(
        baseline.handle,
        baseline.doc,
        precompiled.handle,
        precompiled.doc,
        viewport,
        `viewport ${viewport.width}x${viewport.height}`,
      );
    }

    const wide = queryViewportOf(VIEWPORT_WIDE);
    const panelA = resolveRecord(baseline.handle, baseline.doc.querySelector('.panel'), VIEWPORT_WIDE);
    const panelB = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.panel'), VIEWPORT_WIDE);
    assert.equal(readStyleU32(panelB, STYLE_U32.DISPLAY), DISPLAY.FLEX);
    assert.equal(readStyleU32(panelB, STYLE_U32.POSITION), POSITION.RELATIVE);
    assertClose(readStyleF32(panelB, STYLE_U32.WIDTH_V), 400, 'panel width at wide viewport (@media)');
    assertClose(readStyleF32(panelB, STYLE_U32.HEIGHT_V), 120, 'panel height');
    assertClose(readStyleF32(panelB, STYLE_U32.MT), 4, 'panel margin-top');
    assertClose(readStyleF32(panelB, STYLE_U32.PT), 6, 'panel padding-top');
    assert.equal(readStyleI32(panelB, STYLE_U32.Z_INDEX), 2);
    assertClose(readStyleF32(panelB, STYLE_U32.FONT_SIZE), 18, 'panel font-size');
    assertColorClose(colorOf(panelB, STYLE_U32.COLOR_R), [0.5, 0, 0.5, 1], 'color-mix panel color');
    assertColorClose(
      colorOf(panelB, STYLE_U32.BG_COLOR_R),
      colorOf(panelA, STYLE_U32.BG_COLOR_R),
      'lab background matches baseline',
    );

    const targetB = resolveRecord(precompiled.handle, precompiled.doc.querySelector('#target'), VIEWPORT_WIDE);
    assertColorClose(colorOf(targetB, STYLE_U32.COLOR_R), [0x40 / 255, 0x40 / 255, 0x40 / 255, 1], '!important .card color beats #target');
    assertColorClose(colorOf(targetB, STYLE_U32.BG_COLOR_R), [0, 0.5, 0, 1], 'hsl background from .panel > .card');

    const noteB = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.panel .note'), VIEWPORT_WIDE);
    assertClose(readStyleF32(noteB, STYLE_U32.OPACITY), 0.4, '.panel .note opacity');

    const listItems = documentQueryAll(precompiled.doc, '.list li');
    assert.equal(listItems.length, 3);
    const zValues = listItems.map((node) => readStyleI32(
      resolveRecord(precompiled.handle, node, VIEWPORT_WIDE),
      STYLE_U32.Z_INDEX,
    ));
    assert.deepEqual(zValues, [0, 20, 0], 'nth-child(2n) z-index');
    for (const node of listItems) {
      const rec = resolveRecord(precompiled.handle, node, VIEWPORT_WIDE);
      assertClose(readStyleF32(rec, STYLE_U32.OPACITY), 0.9, 'item:not(.disabled) opacity');
    }

    const disabledB = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.item.disabled'), VIEWPORT_WIDE);
    assertClose(readStyleF32(disabledB, STYLE_U32.OPACITY), 0.25, '.item.disabled opacity');
    const listB = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.list'), VIEWPORT_WIDE);
    assertClose(readStyleF32(listB, STYLE_U32.OPACITY), 0.3, 'adjacent sibling .item.disabled + .list opacity');

    const btnNodeB = precompiled.doc.querySelector('.btn');
    const btnRest = resolveRecord(precompiled.handle, btnNodeB, VIEWPORT_WIDE);
    assertClose(readStyleF32(btnRest, STYLE_U32.LETTER_SPACING), 1.5, '.btn letter-spacing');
    assert.equal(readStyleI32(btnRest, STYLE_U32.Z_INDEX), 0, 'no hover rule without state');
    const btnA = baseline.doc.querySelector('.btn');
    btnA.setPseudoState('hover', true);
    btnNodeB.setPseudoState('hover', true);
    const hoveredA = resolveRecord(baseline.handle, btnA, VIEWPORT_WIDE);
    const hoveredB = resolveRecord(precompiled.handle, btnNodeB, VIEWPORT_WIDE);
    assert.equal(readStyleI32(hoveredB, STYLE_U32.Z_INDEX), 7, '.btn:hover z-index');
    assert.deepEqual(recordBytes(hoveredA), recordBytes(hoveredB), 'hover pseudo-state records match');
    btnA.setPseudoState('hover', false);
    btnNodeB.setPseudoState('hover', false);

    const hasB = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.has'), VIEWPORT_WIDE);
    assertClose(readStyleF32(hasB, STYLE_U32.OPACITY), 0.85, ':has(> .note) opacity');
    const hasNoteB = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.has > .note'), VIEWPORT_WIDE);
    assert.equal(readStyleI32(hasNoteB, STYLE_U32.Z_INDEX), 5, '.has > .note z-index');

    const crossWide = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.cross-sheet'), VIEWPORT_WIDE);
    assertColorClose(colorOf(crossWide, STYLE_U32.COLOR_R), [0x22 / 255, 0x22 / 255, 0x22 / 255, 1], 'cross-sheet @ 800');
    const crossNarrow = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.cross-sheet'), VIEWPORT_NARROW);
    assertColorClose(colorOf(crossNarrow, STYLE_U32.COLOR_R), [0x44 / 255, 0x44 / 255, 0x44 / 255, 1], 'cross-sheet @ 500');
    const crossTooWide = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.cross-sheet'), VIEWPORT_TOO_WIDE);
    assertColorClose(colorOf(crossTooWide, STYLE_U32.COLOR_R), [0x22 / 255, 0x22 / 255, 0x22 / 255, 1], 'cross-sheet @ 1000');

    const mediaWide = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.media-box'), VIEWPORT_WIDE);
    assertColorClose(colorOf(mediaWide, STYLE_U32.COLOR_R), [0xab / 255, 0xcd / 255, 0xef / 255, 1], 'media color @ 800');
    assertClose(readStyleF32(mediaWide, STYLE_U32.OPACITY), 0.6, 'nested @media opacity @ 800');
    const mediaNarrow = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.media-box'), VIEWPORT_NARROW);
    assertColorClose(colorOf(mediaNarrow, STYLE_U32.COLOR_R), [0x12 / 255, 0x34 / 255, 0x56 / 255, 1], 'media color @ 500');
    assertClose(readStyleF32(mediaNarrow, STYLE_U32.OPACITY), 1, 'media opacity @ 500');
    const mediaTooWide = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.media-box'), VIEWPORT_TOO_WIDE);
    assertColorClose(colorOf(mediaTooWide, STYLE_U32.COLOR_R), [0x12 / 255, 0x34 / 255, 0x56 / 255, 1], 'media color @ 1000');
    assertClose(readStyleF32(mediaTooWide, STYLE_U32.OPACITY), 1, 'media opacity @ 1000');

    const panelNarrow = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.panel'), VIEWPORT_NARROW);
    assertClose(readStyleF32(panelNarrow, STYLE_U32.WIDTH_V), 320, 'panel width @ 500');
    const bodyInline = resolveRecord(precompiled.handle, precompiled.doc.querySelector('.body-inline'), VIEWPORT_WIDE);
    assertClose(readStyleF32(bodyInline, STYLE_U32.LETTER_SPACING), 3, 'late.css overrides earlier inline style');

    // Pseudo-element rules (::before) are decoded as AST with pseudoElement and
    // resolve identically to the text-compiled path.
    const pseudoA = baseline.handle.styleResolver.resolvePseudo(baseline.doc.querySelector('#target'), '::before', { viewport: wide });
    const pseudoB = precompiled.handle.styleResolver.resolvePseudo(precompiled.doc.querySelector('#target'), '::before', { viewport: wide });
    assert.ok(pseudoA, 'baseline resolves ::before');
    assert.ok(pseudoB, 'precompiled resolves ::before');
    assert.deepEqual(recordBytes(pseudoA), recordBytes(pseudoB), '::before StyleRecord parity');
    assert.equal(readStyleU32(pseudoB, STYLE_U32.DISPLAY), DISPLAY.BLOCK);
    assertClose(readStyleF32(pseudoB, STYLE_U32.WIDTH_V), 10, '::before width');
    assertClose(readStyleF32(pseudoB, STYLE_U32.HEIGHT_V), 10, '::before height');
    assertColorClose(colorOf(pseudoB, STYLE_U32.BG_COLOR_R), [0x12 / 255, 0x34 / 255, 0x56 / 255, 1], '::before background');
  } finally {
    if (baseline) baseline.handle.dispose();
    if (precompiled) precompiled.handle.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function documentQueryAll(doc, selector) {
  return Array.from(doc.querySelectorAll(selector) || []);
}

// ---- 3. bypass proof ------------------------------------------------------

test('M1469 precompiled path: runtime cssTexts are rejected fail-closed and never applied over the precompiled table', async () => {
  const bytes = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const html = '<html><body><div class="x"></div></body></html>';
  const sentinelCssTexts = [
    '.x.x.x { color: #ff0000 !important; width: 999px; height: 77px; }',
    'broken..selector { color: blue; }',
  ];

  // Control: supplying non-empty cssTexts now fails closed instead of compiling
  // CSS text at runtime.
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT_WIDE }),
      shaperWasmBytes: WASM,
      html,
      cssTexts: sentinelCssTexts,
      precompiledRules: bytes,
    }),
    (err) => {
      assert.equal(err.name, 'AirAssemblyError');
      assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
      assert.match(err.message, /cssTexts is no longer supported/);
      return true;
    },
  );

  // Precompiled path alone: computed style comes only from the baked table.
  const pre = buildAssembly({ html, precompiledRules: bytes });
  try {
    const rec = resolveRecord(pre.handle, pre.doc.querySelector('.x'), VIEWPORT_WIDE);
    assertColorClose(colorOf(rec, STYLE_U32.COLOR_R), [0, 1, 0, 1], 'precompiled color');
    assertClose(readStyleF32(rec, STYLE_U32.WIDTH_V), 42, 'precompiled width');
    assertClose(readStyleF32(rec, STYLE_U32.HEIGHT_V), 0, 'sentinel height was never compiled');
    const cssStats = pre.handle.getStats().css;
    assert.equal(cssStats.precompiled, true);
    assert.equal(cssStats.sourceCount, 0, 'static css text sources were not collected/compiled');
    assert.equal(cssStats.ruleCount, 1);
    assert.equal(cssStats.skippedRules, 0);
    assert.equal(cssStats.skippedSelectors.length, 0);
    assert.equal(cssStats.parseErrors.length, 0);
  } finally {
    pre.handle.dispose();
  }

  // Decoded table objects are accepted directly with identical results; a
  // document <style> carrying conflicting rules is never compiled.
  const table = decodePrecompiledRules(bytes);
  const viaTable = buildAssembly({
    html: '<html><head><style>.x { color: #ff0000 !important; width: 999px; }</style></head><body><div class="x"></div></body></html>',
    precompiledRules: table,
  });
  try {
    const rec = resolveRecord(viaTable.handle, viaTable.doc.querySelector('.x'), VIEWPORT_WIDE);
    assertColorClose(colorOf(rec, STYLE_U32.COLOR_R), [0, 1, 0, 1], 'table object color');
    assertClose(readStyleF32(rec, STYLE_U32.WIDTH_V), 42, 'table object width');
    assert.equal(viaTable.handle.getStats().css.precompiled, true);
  } finally {
    viaTable.handle.dispose();
  }
});

// ---- 4. negative paths ----------------------------------------------------

test('M1469 precompiled path rejects truncated/corrupted APR1 bytes and malformed tables cleanly', async () => {
  const bytes = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const expectAssemblyReject = (precompiledRules, label) => {
    const platform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT_WIDE });
    assert.throws(
      () => createAir1RuntimeAssembly({
        platform,
        shaperWasmBytes: WASM,
        html: '<html><body><div class="x">x</div></body></html>',
        precompiledRules,
      }),
      (err) => {
        assert.equal(err.name, 'AirAssemblyError', `${label}: error name`);
        assert.equal(err.code, 'AIR_ASSEMBLY_CSS_TEXT_INVALID', `${label}: error code`);
        assert.match(err.message, /precompiled rules/i, `${label}: message`);
        return true;
      },
      `${label}: must reject instead of falling back to unstyled/uncompiled CSS`,
    );
  };

  expectAssemblyReject(bytes.slice(0, bytes.length - 5), 'truncated tail');
  expectAssemblyReject(bytes.slice(0, 12), 'truncated header');
  const badMagic = bytes.slice();
  badMagic[0] = 0x58;
  expectAssemblyReject(badMagic, 'bad magic');
  const badVersion = bytes.slice();
  badVersion[4] = 2;
  expectAssemblyReject(badVersion, 'unsupported version');
  const trailing = new Uint8Array(bytes.length + 1);
  trailing.set(bytes);
  expectAssemblyReject(trailing, 'trailing bytes');
  expectAssemblyReject(42, 'numeric option');
  expectAssemblyReject('not-bytes', 'string option');
  expectAssemblyReject({ version: 1 }, 'table without rules');
  expectAssemblyReject({ version: 9, rules: [] }, 'unsupported table version');
  expectAssemblyReject({
    version: 1,
    rules: [{ selector: 'not-an-ast', declarations: [], media: null, order: 0 }],
  }, 'string selector in table');
  expectAssemblyReject({
    version: 1,
    rules: [{ selector: null, declarations: [], media: null, order: 0 }],
  }, 'null selector in table');
  expectAssemblyReject({
    version: 1,
    rules: [{ selector: { kind: 'list', selectors: [], specificity: [0, 0, 0], text: '.x' }, media: null, order: 0 }],
  }, 'rule missing declarations');
  expectAssemblyReject({
    version: 1,
    rules: [{
      selector: { kind: 'list', selectors: [], specificity: [0, 0, 0], text: '.x' },
      declarations: [{ prop: 'color', value: 42, important: false }],
      media: null,
      order: 0,
    }],
  }, 'non-string declaration value');
  expectAssemblyReject({
    version: 1,
    rules: [{
      selector: { kind: 'list', selectors: [], specificity: [0, 0, 0], text: '.x' },
      declarations: [],
      media: null,
      order: Number.NaN,
    }],
  }, 'non-finite order');

  // ArrayBuffer input is accepted for valid bytes.
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT_WIDE });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<html><body><div class="x">x</div></body></html>',
    precompiledRules: buffer,
  });
  try {
    const rec = resolveRecord(handle, handle.doc.querySelector('.x'), VIEWPORT_WIDE);
    assertColorClose(colorOf(rec, STYLE_U32.COLOR_R), [0, 1, 0, 1], 'ArrayBuffer input decodes');
  } finally {
    handle.dispose();
  }
});

// ---- 5. post-init increments ---------------------------------------------

test('M1469 precompiled rules keep post-init class, inline-style and pseudo updates working incrementally', async () => {
  const css = [
    '.a { display: flex; color: #00ff00; }',
    '.b { display: block; color: #ff0000; }',
    '.a.active { z-index: 9; }',
    '.btn:hover { z-index: 7; }',
  ];
  const bytes = await bakeCssTextsToPrecompiled(css);
  const html = '<html><body><div class="a">x</div><button class="btn">b</button></body></html>';
  const baseline = buildAssembly({ html, cssTexts: css });
  const precompiled = buildAssembly({ html, cssTexts: css, precompiledRules: bytes });
  try {
    const nodeA = baseline.doc.querySelector('div');
    const nodeB = precompiled.doc.querySelector('div');
    const btnA = baseline.doc.querySelector('button');
    const btnB = precompiled.doc.querySelector('button');

    const step = (label, viewport = VIEWPORT_WIDE) => {
      const recA = resolveRecord(baseline.handle, nodeA, viewport);
      const recB = resolveRecord(precompiled.handle, nodeB, viewport);
      assert.deepEqual(recordBytes(recA), recordBytes(recB), `${label}: incremental record parity`);
      const btnRecA = resolveRecord(baseline.handle, btnA, viewport);
      const btnRecB = resolveRecord(precompiled.handle, btnB, viewport);
      assert.deepEqual(recordBytes(btnRecA), recordBytes(btnRecB), `${label}: button record parity`);
      return recB;
    };

    let rec = step('initial');
    assert.equal(readStyleU32(rec, STYLE_U32.DISPLAY), DISPLAY.FLEX);
    assertColorClose(colorOf(rec, STYLE_U32.COLOR_R), [0, 1, 0, 1], 'initial color');

    nodeA.className = 'a active';
    nodeB.className = 'a active';
    baseline.handle.renderFrame(10);
    precompiled.handle.renderFrame(10);
    rec = step('class add active');
    assert.equal(readStyleI32(rec, STYLE_U32.Z_INDEX), 9, 'added class applies .a.active rule');

    nodeA.setAttribute('style', 'color: #0000ff');
    nodeB.setAttribute('style', 'color: #0000ff');
    baseline.handle.renderFrame(20);
    precompiled.handle.renderFrame(20);
    rec = step('inline style');
    assertColorClose(colorOf(rec, STYLE_U32.COLOR_R), [0, 0, 1, 1], 'inline style overrides precompiled rule');

    nodeA.setAttribute('style', '');
    nodeB.setAttribute('style', '');
    nodeA.className = 'b';
    nodeB.className = 'b';
    baseline.handle.renderFrame(30);
    precompiled.handle.renderFrame(30);
    rec = step('class swap to b');
    assert.equal(readStyleU32(rec, STYLE_U32.DISPLAY), DISPLAY.BLOCK);
    assertColorClose(colorOf(rec, STYLE_U32.COLOR_R), [1, 0, 0, 1], 'class b color');
    assert.equal(readStyleI32(rec, STYLE_U32.Z_INDEX), 0, 'active rule no longer matches');

    btnA.setPseudoState('hover', true);
    btnB.setPseudoState('hover', true);
    baseline.handle.renderFrame(40);
    precompiled.handle.renderFrame(40);
    step('hover pseudo state');
    const hoverB = resolveRecord(precompiled.handle, btnB, VIEWPORT_WIDE);
    assert.equal(readStyleI32(hoverB, STYLE_U32.Z_INDEX), 7, 'hover rule applies incrementally');

    // Appending a <style> after init behaves identically on both paths (the
    // static resolver does not recompile document style elements on append);
    // recompiling through the existing CSS text path + setRules keeps working
    // on the precompiled-created resolver.
    const styleA = baseline.doc.createElement('style');
    styleA.textContent = '.a { display: inline; }';
    baseline.doc.head.appendChild(styleA);
    const styleB = precompiled.doc.createElement('style');
    styleB.textContent = '.a { display: inline; }';
    precompiled.doc.head.appendChild(styleB);
    baseline.handle.renderFrame(50);
    precompiled.handle.renderFrame(50);
    step('appended style parity');

    nodeA.className = 'a';
    nodeB.className = 'a';
    baseline.handle.renderFrame(60);
    precompiled.handle.renderFrame(60);
    const beforeRecompileA = resolveRecord(baseline.handle, nodeA, VIEWPORT_WIDE);
    const beforeRecompileB = resolveRecord(precompiled.handle, nodeB, VIEWPORT_WIDE);
    assert.deepEqual(recordBytes(beforeRecompileA), recordBytes(beforeRecompileB));
    assert.equal(readStyleU32(beforeRecompileB, STYLE_U32.DISPLAY), DISPLAY.FLEX);

    const nextCompiled = compileCssTextsToRules([...css, '.a { display: inline; }']);
    const nextRules = [...BASE_HIDE_RULES.map((rule) => ({
      ...rule,
      declarations: rule.declarations.map((decl) => ({ ...decl })),
    })), ...nextCompiled.rules];
    baseline.handle.styleResolver.setRules(nextRules);
    precompiled.handle.styleResolver.setRules(nextRules);
    baseline.handle.renderFrame(70);
    precompiled.handle.renderFrame(70);
    const recompiledA = resolveRecord(baseline.handle, nodeA, VIEWPORT_WIDE);
    const recompiledB = resolveRecord(precompiled.handle, nodeB, VIEWPORT_WIDE);
    assert.equal(readStyleU32(recompiledB, STYLE_U32.DISPLAY), DISPLAY.INLINE, 'dynamic CSS text recompile path updates styles');
    assert.deepEqual(recordBytes(recompiledA), recordBytes(recompiledB), 'dynamic recompile parity');
  } finally {
    baseline.handle.dispose();
    precompiled.handle.dispose();
  }
});

// ---- 6. air-web-boot wiring ----------------------------------------------

test('M1469 air-web-boot forwards precompiledRules and fetches precompiledRulesUrl fail-closed', async () => {
  const bytes = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const html = '<html><head><style>.x { color: #ff0000; }</style></head><body><div class="x">x</div></body></html>';

  // 6a. options.precompiledRules bytes are forwarded verbatim to the assembly.
  {
    const envBundle = createFakeEnv();
    const stub = createStubAssemblyFactory({});
    const fetchTable = createFetchTable({ [BOOT_BASE]: html });
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BOOT_BASE,
      fetchText: fetchTable.fetchText,
      fetchBytes: fetchTable.fetchBytes,
      options: { precompiledRules: bytes, keyframes: [], deps: { createAssembly: stub } },
    });
    try {
      await boot.init();
      assert.equal(stub.instances.length, 1);
      assert.equal(stub.instances[0].record.options.precompiledRules, bytes, 'bytes forwarded verbatim');
    } finally {
      boot.dispose();
    }
  }

  // 6b. options.precompiledRulesUrl is fetched through the boot loader and the
  //     resolved bytes reach the assembly.
  {
    const envBundle = createFakeEnv();
    const stub = createStubAssemblyFactory({});
    const fetchTable = createFetchTable({ [BOOT_BASE]: html, [RULES_URL]: bytes });
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BOOT_BASE,
      fetchText: fetchTable.fetchText,
      fetchBytes: fetchTable.fetchBytes,
      options: { precompiledRulesUrl: RULES_URL, keyframes: [], deps: { createAssembly: stub } },
    });
    try {
      await boot.init();
      assert.equal(stub.instances.length, 1);
      const forwarded = stub.instances[0].record.options.precompiledRules;
      assert.ok(forwarded instanceof Uint8Array, 'fetched rules arrive as Uint8Array bytes');
      assert.deepEqual(forwarded, bytes);
      assert.ok(
        fetchTable.requests.some((entry) => entry.kind === 'bytes' && entry.url === RULES_URL),
        'precompiledRulesUrl fetched through the boot loader',
      );
    } finally {
      boot.dispose();
    }
  }

  // 6c. Explicit URL that fails to fetch fails closed before the assembly is
  //     created (no silent fallback to compiled CSS text).
  {
    const envBundle = createFakeEnv();
    const stub = createStubAssemblyFactory({});
    const fetchTable = createFetchTable({ [BOOT_BASE]: html });
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BOOT_BASE,
      fetchText: fetchTable.fetchText,
      fetchBytes: fetchTable.fetchBytes,
      options: { precompiledRulesUrl: RULES_URL, keyframes: [], deps: { createAssembly: stub } },
    });
    try {
      await assert.rejects(
        boot.init(),
        (err) => {
          assert.equal(err.name, 'AirWebBootError');
          assert.equal(err.code, 'AIR_WEB_BOOT_CSS_LOAD_FAILED');
          assert.match(err.message, /precompiled rules/);
          assert.match(err.message, new RegExp(RULES_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
          return true;
        },
      );
      assert.equal(stub.instances.length, 0, 'assembly never created on failed precompiled rules fetch');
    } finally {
      boot.dispose();
    }
  }

  // 6d. Option validation: invalid types and conflicting bytes + url fail closed.
  {
    const envBundle = createFakeEnv();
    const makeBoot = (options) => createAirGameBoot({
      env: envBundle.env,
      baseUrl: BOOT_BASE,
      options,
    });
    for (const [label, options] of [
      ['number', { precompiledRules: 42 }],
      ['plain object without rules', { precompiledRules: { version: 1 } }],
      ['empty url', { precompiledRulesUrl: '   ' }],
      ['non-string url', { precompiledRulesUrl: 42 }],
      ['both bytes and url', { precompiledRules: bytes, precompiledRulesUrl: RULES_URL }],
    ]) {
      assert.throws(
        () => makeBoot(options),
        (err) => {
          assert.equal(err.name, 'AirWebBootError', label);
          assert.equal(err.code, 'AIR_WEB_BOOT_INVALID_OPTIONS', label);
          return true;
        },
        label,
      );
    }
  }
});

test('M1469 air-web-boot real assembly consumes fetched precompiledRulesUrl bytes end-to-end', async () => {
  const bytes = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const html = '<html><head><style>.x { color: #ff0000; width: 999px; }</style></head><body><div class="x">x</div></body></html>';
  const envBundle = createFakeEnv();
  const fetchTable = createFetchTable({ [BOOT_BASE]: html, [RULES_URL]: bytes });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BOOT_BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: { precompiledRulesUrl: RULES_URL, keyframes: [], coreWasm: readCoreWasm() },
  });
  try {
    await boot.init();
    const node = boot.doc.querySelector('.x');
    const rec = boot.runtimeHandle.styleResolver.resolveNode(node, { viewport: { width: 640, height: 480 } });
    assertColorClose(colorOf(rec, STYLE_U32.COLOR_R), [0, 1, 0, 1], 'precompiled color applies on boot');
    assertClose(readStyleF32(rec, STYLE_U32.WIDTH_V), 42, 'precompiled width applies on boot');
    const cssStats = boot.runtimeHandle.getStats().css;
    assert.equal(cssStats.precompiled, true);
    assert.equal(cssStats.ruleCount, 1);
    assert.equal(cssStats.sourceCount, 0, 'inline <style> text was not compiled on the precompiled boot path');
    assert.equal(boot.cssTexts.length, 0, 'boot does not collect CSS text at runtime');
  } finally {
    boot.dispose();
  }
});

// ---- 7. baker diagnostics ------------------------------------------------

test('M1469 baker counts every skipped construct in diagnostics (keyframes, imports, invalid selectors, remote links)', async () => {
  const css = [
    [
      '@keyframes pulse { from { opacity: 0; } to { opacity: 1; } }',
      '@import url("theme.css");',
      '.ok { color: red; }',
      '.bad..syntax { color: blue; }',
      ':lang(en) { color: green; }',
      '.ok, :dir(ltr) { color: yellow; }',
      '@font-face { font-family: "X"; src: url("x.ttf"); }',
    ].join('\n'),
  ];
  const baked = bakeCssTextsToPrecompiledTable(css);
  assert.equal(baked.ruleCount, 2, '.ok and the surviving .ok branch');
  assert.equal(baked.skippedCount, baked.diagnostics.length, 'skippedCount equals diagnostics.length');
  const reasons = baked.diagnostics.map((entry) => entry.reason);
  assert.ok(reasons.some((reason) => reason.includes('@keyframes')), 'keyframes diagnosed');
  assert.ok(reasons.some((reason) => reason.includes('@import')), 'import diagnosed');
  assert.ok(reasons.some((reason) => reason.includes('invalid-selector')), 'invalid selector diagnosed');
  assert.ok(reasons.some((reason) => reason.includes('unsupported-pseudo-class :lang()')), ':lang diagnosed');
  assert.ok(reasons.some((reason) => reason.includes('unsupported-pseudo-class :dir()')), ':dir diagnosed');
  assert.ok(reasons.some((reason) => reason.includes('unsupported at-rule')), 'unsupported @font-face block counted');
  assert.equal(baked.diagnostics.every((entry) => typeof entry.reason === 'string' && entry.reason.length > 0), true);

  const bytesAgain = await bakeCssTextsToPrecompiled(css);
  assert.deepEqual(bytesAgain, baked.bytes, 'diagnostic-bearing bakes stay deterministic');
  const decoded = decodePrecompiledRules(baked.bytes);
  assert.deepEqual(decoded.diagnostics, baked.diagnostics, 'diagnostics survive encode/decode');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1469-diag-'));
  try {
    const siteDir = path.join(tmp, 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'index.html'), [
      '<html><head>',
      '<link rel="stylesheet" href="https://cdn.test/normalize.css">',
      '<style>.ok { color: red; }</style>',
      '</head><body></body></html>',
    ].join(''), 'utf8');
    const siteBaked = await bakeGameSiteRules({ siteDir });
    assert.equal(siteBaked.ruleCount, 1);
    assert.equal(siteBaked.skippedCount, 1);
    assert.match(siteBaked.diagnostics[0].reason, /non-local URL\): https:\/\/cdn\.test\/normalize\.css/);
    assert.deepEqual(siteBaked.cssFiles, [{ kind: 'inline', index: 1 }]);
    assert.equal(siteBaked.manifest.skippedCount, 1);
    assert.equal(siteBaked.manifest.diagnosticsCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- 8. baker site resolution + traversal guard --------------------------

test('M1469 baker resolves gameDir site/index.html fallback and rejects stylesheet path traversal', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1469-site-'));
  try {
    const gameDir = path.join(tmp, 'game');
    const siteDir = path.join(gameDir, 'site');
    fs.mkdirSync(path.join(siteDir, 'css'), { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'index.html'), '<html><head><link rel="stylesheet" href="css/app.css"></head><body></body></html>', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'css', 'app.css'), '.app { color: #112233; }', 'utf8');
    const fromGame = await bakeGameSiteRules({ gameDir });
    assert.equal(fromGame.entryPath, path.join(siteDir, 'index.html'));
    assert.equal(fromGame.manifest.entryHtml, 'index.html');
    assert.equal(fromGame.ruleCount, 1);
    assert.deepEqual(fromGame.cssFiles, [{ kind: 'external', index: 0, href: 'css/app.css', file: 'css/app.css' }]);

    // Path traversal outside the site directory is rejected (escape attempt and
    // absolute Windows/UNC style non-local hrefs).
    const outsidePath = path.join(tmp, 'outside.css');
    fs.writeFileSync(outsidePath, '.x { color: red; }', 'utf8');
    const badSite = path.join(tmp, 'bad-site');
    fs.mkdirSync(badSite, { recursive: true });
    fs.writeFileSync(path.join(badSite, 'game.html'), '<html><head><link rel="stylesheet" href="../outside.css"></head><body></body></html>', 'utf8');
    await assert.rejects(
      () => bakeGameSiteRules({ siteDir: badSite }),
      /escapes the site directory/,
    );
    const encodedSite = path.join(tmp, 'encoded-site');
    fs.mkdirSync(encodedSite, { recursive: true });
    fs.writeFileSync(path.join(encodedSite, 'game.html'), '<html><head><link rel="stylesheet" href="%2e%2e/outside.css"></head><body></body></html>', 'utf8');
    await assert.rejects(
      () => bakeGameSiteRules({ siteDir: encodedSite }),
      /escapes the site directory/,
    );

    // Missing local stylesheet fails closed.
    const missingSite = path.join(tmp, 'missing-site');
    fs.mkdirSync(missingSite, { recursive: true });
    fs.writeFileSync(path.join(missingSite, 'game.html'), '<html><head><link rel="stylesheet" href="css/nope.css"></head><body></body></html>', 'utf8');
    await assert.rejects(
      () => bakeGameSiteRules({ siteDir: missingSite }),
      /stylesheet not found/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- 9. CLI output guards ------------------------------------------------

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

test('M1469 baker CLI writes explicit --out only and refuses reports, input overwrite and traversal', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1469-cli-'));
  try {
    const site = createFixtureSite(tmp);
    const htmlPath = path.join(site.siteDir, 'game.html');
    const baseCssPath = path.join(site.siteDir, 'css', 'base.css');
    const originalHtml = fs.readFileSync(htmlPath, 'utf8');
    const originalCss = fs.readFileSync(baseCssPath, 'utf8');

    const expected = await bakeGameSiteRules({ siteDir: site.siteDir });
    const outPath = path.join(tmp, 'out', 'rules.apr1');
    const manifestPath = path.join(tmp, 'out', 'rules.manifest.json');
    const ok = runCli(['--site', site.siteDir, '--out', outPath, '--manifest', manifestPath]);
    assert.equal(ok.status, 0, `CLI failed: ${ok.stderr}`);
    assert.deepEqual(fs.readFileSync(outPath), Buffer.from(expected.bytes));
    assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), expected.manifest);
    const manifest = JSON.parse(ok.stdout);
    assert.equal(manifest.format, 'APR1');
    assert.equal(manifest.formatVersion, 1);
    assert.equal(manifest.ruleCount, expected.ruleCount);
    assert.match(manifest.sourceCssSha256, /^[0-9a-f]{64}$/);

    // Argument order alias: --out before --site writes identical bytes.
    const outPathSwapped = path.join(tmp, 'out', 'rules-swapped.apr1');
    const swapped = runCli(['--out', outPathSwapped, '--site', site.siteDir]);
    assert.equal(swapped.status, 0, `swapped CLI failed: ${swapped.stderr}`);
    assert.deepEqual(fs.readFileSync(outPathSwapped), Buffer.from(expected.bytes));

    // Reports directory refusal (case-insensitive, path-alias, both arg orders).
    const reportsVariants = [
      path.join(AUDIT_ROOT, 'reports', 'm1469-should-not-exist.apr1'),
      path.join(AUDIT_ROOT, 'RePoRtS', 'm1469-should-not-exist.apr1'),
      path.join(AUDIT_ROOT, 'docs', '..', 'REPORTS', 'm1469-should-not-exist.apr1'),
    ];
    for (const reportsOut of reportsVariants) {
      assert.throws(
        () => assertBakeOutputPathAllowed(reportsOut, [htmlPath, baseCssPath]),
        /refusing to write into reports directory/i,
        `reports output must be refused: ${reportsOut}`,
      );
      for (const args of [
        ['--site', site.siteDir, '--out', reportsOut],
        ['--out', reportsOut, '--site', site.siteDir],
      ]) {
        await assert.rejects(
          () => bakeCliMain(args),
          /refusing to write into reports directory/i,
          `CLI main must refuse reports output: ${reportsOut}`,
        );
      }
    }
    const reportsCli = runCli(['--site', site.siteDir, '--out', reportsVariants[0]]);
    assert.notEqual(reportsCli.status, 0, 'reports output must be refused by CLI');
    assert.match(reportsCli.stderr, /refusing to write into reports directory/i);
    assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'reports', 'm1469-should-not-exist.apr1')), false);

    // Input HTML/CSS overwrite refusal (including case-variant path spelling).
    for (const overwriteOut of [
      htmlPath,
      path.join(site.siteDir, 'GAME.HTML'),
      baseCssPath,
      path.join(site.siteDir, 'CSS', 'Base.css'),
    ]) {
      assert.throws(
        () => assertBakeOutputPathAllowed(overwriteOut, [htmlPath, baseCssPath]),
        /refusing to overwrite input file|refusing to write/i,
        `input overwrite must be refused: ${overwriteOut}`,
      );
      await assert.rejects(
        () => bakeCliMain(['--site', site.siteDir, '--out', overwriteOut]),
        /refusing to overwrite input file|refusing to write/i,
      );
    }
    const htmlOverwrite = runCli(['--site', site.siteDir, '--out', htmlPath]);
    assert.notEqual(htmlOverwrite.status, 0, 'CLI must refuse overwriting the entry HTML');
    assert.match(htmlOverwrite.stderr, /refusing to overwrite input file|refusing to write/i);
    const cssOverwrite = runCli(['--site', site.siteDir, '--out', path.join(site.siteDir, 'CSS', 'Base.css')]);
    assert.notEqual(cssOverwrite.status, 0, 'CLI must refuse overwriting an input CSS file (case variant)');
    assert.match(cssOverwrite.stderr, /refusing to overwrite input file|refusing to write/i);
    assert.equal(fs.readFileSync(htmlPath, 'utf8'), originalHtml, 'input HTML untouched');
    assert.equal(fs.readFileSync(baseCssPath, 'utf8'), originalCss, 'input CSS untouched');

    // Traversal link: CLI fails closed with the traversal message.
    const badSite = path.join(tmp, 'bad-site');
    fs.mkdirSync(badSite, { recursive: true });
    fs.writeFileSync(path.join(badSite, 'game.html'), '<html><head><link rel="stylesheet" href="../outside.css"></head><body></body></html>', 'utf8');
    fs.writeFileSync(path.join(tmp, 'outside.css'), '.x { color: red; }', 'utf8');
    const traversal = runCli(['--site', badSite, '--out', path.join(tmp, 'out', 'bad.apr1')]);
    assert.notEqual(traversal.status, 0);
    assert.match(traversal.stderr, /escapes the site directory/);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'bad.apr1')), false, 'no output written on failure');

    // Explicit out refuses stylesheet/markup extensions and directories.
    assert.throws(
      () => assertBakeOutputPathAllowed(path.join(tmp, 'out', 'page.html'), [htmlPath, baseCssPath]),
      /refusing to write|refusing to overwrite/i,
    );
    assert.throws(
      () => assertBakeOutputPathAllowed(path.join(tmp, 'out'), [htmlPath, baseCssPath]),
      /directory/i,
    );
    await assert.rejects(
      () => bakeCliMain(['--site', site.siteDir, '--out', path.join(tmp, 'out')]),
      /directory/i,
    );
    const dirOut = runCli(['--site', site.siteDir, '--out', path.join(tmp, 'out')]);
    assert.notEqual(dirOut.status, 0);
    assert.match(dirOut.stderr, /directory/i);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'page.html')), false);

    // Unknown/missing args fail closed (CLI parser exercised in-process).
    await assert.rejects(() => bakeCliMain(['--site', site.siteDir]), /--out/);
    await assert.rejects(() => bakeCliMain(['--out', path.join(tmp, 'x.apr1')]), /--site|--game/);
    await assert.rejects(() => bakeCliMain(['--site', site.siteDir, '--out', path.join(tmp, 'x.apr1'), '--bogus']), /unknown argument/);
    await assert.rejects(
      () => bakeCliMain(['--site', site.siteDir, '--out', path.join(AUDIT_ROOT, 'reports', 'm1469-should-not-exist.apr1')]),
      /refusing to write into reports directory/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- 10. codec cross-check ------------------------------------------------

test('M1469 assembly decoder accepts tables with diagnostic and bucket flags (codec cross-check)', () => {
  const selector = parseSelectorList('.card');
  const table = {
    version: 1,
    rules: [{
      selector,
      selectorKey: '.card',
      declarations: [{ prop: 'color', value: 'lab(50% 10 10)', important: true }],
      media: { minWidth: 600, maxWidth: 900 },
      specificity: selector.specificity.slice(),
      order: 3.5,
    }],
    diagnostics: [{ selectorKey: ':lang(en)', reason: 'unsupported-pseudo-class :lang()', order: 0, branchIndex: 0 }],
    selectorBuckets: [{ key: '.card', ruleIndices: [0] }],
  };
  const bytes = encodePrecompiledRules(table);
  const decoded = decodePrecompiledRules(bytes);
  assert.deepEqual(decoded, table);

  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT_WIDE });
  const doc = buildDocumentFromHtml('<html><body><div class="card">x</div></body></html>');
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    doc,
    precompiledRules: bytes,
  });
  try {
    const node = doc.querySelector('.card');
    const wide = resolveRecord(handle, node, VIEWPORT_WIDE);
    assertColorClose(colorOf(wide, STYLE_U32.COLOR_R), colorOf(resolveRecordViaTextPath(table.rules[0]), STYLE_U32.COLOR_R), 'decoded color');
    const narrow = resolveRecord(handle, node, VIEWPORT_NARROW);
    assert.equal(readStyleF32(narrow, STYLE_U32.COLOR_R) !== readStyleF32(wide, STYLE_U32.COLOR_R), true, 'bounds media gate applies');
    const cssStats = handle.getStats().css;
    assert.equal(cssStats.precompiledDiagnosticsCount, 1, 'diagnostics flag surfaced in css stats');
  } finally {
    handle.dispose();
  }
});

// ---- 11. P1 regression: global env.fetch Response-like payloads ----------

test('M1469 R1 P1 regression: precompiledRulesUrl works through global env.fetch Response-like payloads', async () => {
  const bytes = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const html = '<html><head><style>.x { color: #ff0000; width: 999px; }</style></head><body><div class="x">x</div></body></html>';
  const ruleBytes = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const envBundle = createFakeEnv({
    fetch: async (url) => {
      if (url === RULES_URL) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => ruleBytes.slice(0),
          text: async () => '',
        };
      }
      if (url === BOOT_BASE) {
        return {
          ok: true,
          status: 200,
          text: async () => html,
        };
      }
      return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
    },
  });
  // No fetchText/fetchBytes injected: boot's only loader is global env.fetch
  // returning Response-like objects (the default browser boot path).
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BOOT_BASE,
    options: { precompiledRulesUrl: RULES_URL, keyframes: [], coreWasm: readCoreWasm() },
  });
  try {
    await boot.init();
    const node = boot.doc.querySelector('.x');
    const rec = boot.runtimeHandle.styleResolver.resolveNode(node, { viewport: { width: 640, height: 480 } });
    assertColorClose(colorOf(rec, STYLE_U32.COLOR_R), [0, 1, 0, 1], 'Response-like APR1 body applies precompiled color');
    assertClose(readStyleF32(rec, STYLE_U32.WIDTH_V), 42, 'Response-like APR1 body applies precompiled width');
    const cssStats = boot.runtimeHandle.getStats().css;
    assert.equal(cssStats.precompiled, true);
    assert.equal(cssStats.ruleCount, 1);
    assert.equal(cssStats.sourceCount, 0, 'inline <style> text not compiled on precompiled path');
  } finally {
    boot.dispose();
  }

  // Response-like failure (ok:false / status 404) still fails closed before
  // the assembly is created.
  const failingEnv = createFakeEnv({
    fetch: async (url) => {
      if (url === BOOT_BASE) return { ok: true, status: 200, text: async () => html };
      return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
    },
  });
  const stub = createStubAssemblyFactory({});
  const failingBoot = createAirGameBoot({
    env: failingEnv.env,
    baseUrl: BOOT_BASE,
    options: { precompiledRulesUrl: RULES_URL, keyframes: [], deps: { createAssembly: stub } },
  });
  try {
    await assert.rejects(
      failingBoot.init(),
      (err) => {
        assert.equal(err.name, 'AirWebBootError');
        assert.equal(err.code, 'AIR_WEB_BOOT_CSS_LOAD_FAILED');
        assert.match(err.message, /precompiled rules/);
        return true;
      },
    );
    assert.equal(stub.instances.length, 0, 'assembly never created when Response-like rules fetch fails');
  } finally {
    failingBoot.dispose();
  }
});

// ---- 12. P2 regression: clip-path / backdrop recovery parity -------------

test('M1469 R1 P2 regression: precompiled path preserves M915 clip-path recovery on elements and pseudos', async () => {
  const viewport = { width: 300, height: 200, dpr: 1 };
  const cases = [
    {
      label: 'padding-box inset()',
      html: '<div class="card"></div>',
      css: ['.card { width:100px; height:40px; border-width:5px; padding:10px 20px; background:#ff0000; clip-path:padding-box inset(2px); }'],
      expectType: 'inset',
      expectRect: { x: 7, y: 7, w: 136, h: 56 },
      expectClipBox: { x: 5, y: 5, w: 140, h: 60 },
    },
    {
      label: 'xywh()',
      html: '<div class="card"></div>',
      css: ['.card { width:100px; height:40px; background:#ff0000; clip-path:xywh(10px 10px 50px 20px); }'],
      expectType: 'xywh',
      expectRect: { x: 10, y: 10, w: 50, h: 20 },
      expectClipBox: { x: 0, y: 0, w: 100, h: 40 },
    },
    {
      label: 'rect()',
      html: '<div class="card"></div>',
      css: ['.card { width:100px; height:40px; background:#ff0000; clip-path:rect(5px 95px 35px 15px); }'],
      expectType: 'rect',
      expectRect: { x: 15, y: 5, w: 80, h: 30 },
      expectClipBox: { x: 0, y: 0, w: 100, h: 40 },
    },
  ];
  for (const testCase of cases) {
    const bytes = await bakeCssTextsToPrecompiled(testCase.css);
    const baseline = buildAssembly({ html: testCase.html, cssTexts: testCase.css, viewport });
    const precompiled = buildAssembly({ html: testCase.html, cssTexts: testCase.css, precompiledRules: bytes, viewport });
    try {
      assert.equal((await baseline.handle.ready).ok, true, testCase.label);
      assert.equal((await precompiled.handle.ready).ok, true, testCase.label);
      const plansA = capturePlans(baseline.handle);
      const plansB = capturePlans(precompiled.handle);
      assert.equal(baseline.handle.renderFrame(10).rendered, true, testCase.label);
      assert.equal(precompiled.handle.renderFrame(10).rendered, true, testCase.label);
      const itemA = plansA[0].items.find((entry) => entry.role === 'background');
      const itemB = plansB[0].items.find((entry) => entry.role === 'background');
      assert.ok(itemA, `${testCase.label}: baseline item`);
      assert.ok(itemB, `${testCase.label}: precompiled item`);
      assert.equal(itemB.clipPath && itemB.clipPath.type, testCase.expectType, `${testCase.label}: recovered clipPath type`);
      assert.deepEqual(itemB.resolvedClipPath.rect, testCase.expectRect, `${testCase.label}: recovered clip rect`);
      assert.deepEqual(itemB.clipBox, testCase.expectClipBox, `${testCase.label}: recovered clipBox`);
      assert.deepEqual(itemB.clipPath, itemA.clipPath, `${testCase.label}: clipPath parity`);
      assert.deepEqual(itemB.resolvedClipPath, itemA.resolvedClipPath, `${testCase.label}: resolvedClipPath parity`);
      assert.deepEqual(itemB.clipBox, itemA.clipBox, `${testCase.label}: clipBox parity`);
    } finally {
      baseline.handle.dispose();
      precompiled.handle.dispose();
    }
  }

  const pseudoCss = [
    '.card { width: 120px; height: 60px; background: #334455; }',
    '.card::before { content: ""; display: block; width: 100px; height: 30px; background: #ff0000; clip-path: rect(5px 10px 20px 15px); }',
  ];
  const pseudoBytes = await bakeCssTextsToPrecompiled(pseudoCss);
  const pseudoBaseline = buildAssembly({ html: '<div class="card"></div>', cssTexts: pseudoCss, viewport });
  const pseudoPrecompiled = buildAssembly({
    html: '<div class="card"></div>',
    cssTexts: pseudoCss,
    precompiledRules: pseudoBytes,
    viewport,
  });
  try {
    assert.equal((await pseudoBaseline.handle.ready).ok, true);
    assert.equal((await pseudoPrecompiled.handle.ready).ok, true);
    const plansA = capturePlans(pseudoBaseline.handle);
    const plansB = capturePlans(pseudoPrecompiled.handle);
    assert.equal(pseudoBaseline.handle.renderFrame(10).rendered, true);
    assert.equal(pseudoPrecompiled.handle.renderFrame(10).rendered, true);
    const pseudoA = plansA[0].items.find((entry) => entry.pseudo === '::before');
    const pseudoB = plansB[0].items.find((entry) => entry.pseudo === '::before');
    assert.ok(pseudoA && pseudoB, 'pseudo ::before items emitted');
    assert.equal(pseudoB.clipPath.type, 'rect');
    assert.deepEqual(pseudoB.resolvedClipPath.rect, { x: 15, y: 5, w: 0, h: 15 });
    assert.deepEqual(pseudoB.clipBox, { x: 0, y: 0, w: 100, h: 30 });
    assert.deepEqual(pseudoB.clipPath, pseudoA.clipPath, 'pseudo clipPath parity');
    assert.deepEqual(pseudoB.resolvedClipPath, pseudoA.resolvedClipPath, 'pseudo resolvedClipPath parity');
    assert.deepEqual(pseudoB.clipBox, pseudoA.clipBox, 'pseudo clipBox parity');
  } finally {
    pseudoBaseline.handle.dispose();
    pseudoPrecompiled.handle.dispose();
  }
});

test('M1469 R1 P2 regression: precompiled path preserves M1002 stylesheet backdrop-filter fallback recovery', async () => {
  const css = ['.screen { backdrop-filter: blur(5px); }'];
  const bytes = await bakeCssTextsToPrecompiled(css);
  const html = '<section class="screen" style="width:60px;height:40px;background:#102030"></section>';
  const noopComposite = { composite() {} };
  for (const [label, precompiledRules] of [['baseline', undefined], ['precompiled', bytes]]) {
    const assembly = buildAssembly({ html, cssTexts: css, precompiledRules, viewport: VIEWPORT_WIDE, composite: noopComposite });
    try {
      assert.equal((await assembly.handle.ready).ok, true, label);
      const plans = capturePlans(assembly.handle);
      assert.equal(assembly.handle.renderFrame(10).rendered, true, label);
      const initial = plans[0].items.find((entry) => entry.role === 'background');
      assert.deepEqual(initial.backdropFilter, [{ type: 'blur', value: 5 }], `${label}: happy-path blur`);

      // Delete the resolver side entry and make the missing-entry refresh
      // throw: only the stylesheet declaration recovery
      // (backdropWinningRuleValue over recoveredBackdropRules) can surface
      // the chain at paint time.
      const resolver = assembly.handle.styleResolver;
      const el = assembly.doc.querySelector('.screen');
      resolver._cache.delete(el);
      const originalResolve = resolver.resolveNode;
      resolver.resolveNode = () => { throw new Error('refresh unavailable'); };
      try {
        assembly.handle.runtime.markRenderOnlyDirty('m1469-r1-p2-backdrop');
        plans.length = 0;
        const frame = assembly.handle.runtime.renderFrame(20);
        assert.equal(frame.rendered, true, label);
        const recovered = plans[0].items.find((entry) => entry.role === 'background');
        assert.ok(recovered, `${label}: background item`);
        assert.deepEqual(
          recovered.backdropFilter,
          [{ type: 'blur', value: 5 }],
          `${label}: stylesheet fallback chain surfaces through recovered rules`,
        );
      } finally {
        resolver.resolveNode = originalResolve;
      }
    } finally {
      assembly.handle.dispose();
    }
  }
});

function resolveRecordViaTextPath(rule) {
  void rule;
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT_WIDE });
  const doc = buildDocumentFromHtml('<html><body><div class="card">x</div></body></html>');
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    doc,
    precompiledRules: bakeCssTextsToPrecompiledTable(['.card { color: lab(50% 10 10) !important; }']).table,
  });
  try {
    return resolveRecord(handle, doc.querySelector('.card'), VIEWPORT_WIDE);
  } finally {
    handle.dispose();
  }
}
