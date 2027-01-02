// M930: rust-layout pseudo/style input normalization memoization parity.
// Covers the pure input-normalization / local-construction changes in
// `rust-layout.mjs` (pseudo-name/content memo, font-family/style normalization
// memo, side-table row construction without intermediate spreads, per-module
// hoisted regexes/tables, and the enum reverse lookup):
//   - the engine must restructure no provider/kernel call: identical
//     `air_layout_*` call counts, identical set_side_tables words, identical
//     hook invocation counts;
//   - random trees with pseudo-element style/content inputs must produce
//     byte-identical boxes and lines against the pre-change module read from
//     git (`6783988814` base / `audit-tower-base`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRustLayout, lookupPseudoBox } from '../../src/air-layout/rust-layout.mjs';
import { el, text, makeStyle } from './helpers.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const BASELINE_REFS = ['6783988814abbb896ce1031d99fc0164f2198cde', 'audit-tower-base'];

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;
}

let baselineModulePromise = null;
function loadBaselineModule() {
  if (baselineModulePromise) return baselineModulePromise;
  baselineModulePromise = (async () => {
    let source = null;
    for (const ref of BASELINE_REFS) {
      try {
        source = execFileSync('git', ['show', `${ref}:src/air-layout/rust-layout.mjs`], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 64 * 1024 * 1024,
        });
        break;
      } catch (_missingRef) { source = null; }
    }
    if (!source) return null;
    const rewritten = source.replace(/from '\.\.\/([^']+)'/g, (_m, rel) => {
      const abs = path.join(REPO_ROOT, 'src', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm930-baseline-'));
    const file = path.join(dir, 'rust-layout-baseline.mjs');
    fs.writeFileSync(file, rewritten, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return { createRustLayout: mod.default || mod.createRustLayout };
  })();
  return baselineModulePromise;
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function instrumentedExports() {
  const real = freshExports();
  const memory = real.memory;
  const calls = { set_tree: 0, apply_delta: 0, relayout: 0, set_side_tables: 0, sideTableBytes: [] };
  const funcs = {};
  for (const key of Object.keys(real)) {
    if (key === 'memory' || key === 'air_core_abi_version' || key === 'air_core_capabilities') continue;
    funcs[key] = real[key];
  }
  const rawSetTree = real.air_layout_set_tree;
  funcs.air_layout_set_tree = (...args) => { calls.set_tree += 1; return rawSetTree(...args); };
  const rawApplyDelta = real.air_layout_apply_delta;
  funcs.air_layout_apply_delta = (...args) => { calls.apply_delta += 1; return rawApplyDelta(...args); };
  const rawRelayout = real.air_layout_relayout;
  funcs.air_layout_relayout = (...args) => { calls.relayout += 1; return rawRelayout(...args); };
  const rawSetSide = real.air_layout_set_side_tables;
  funcs.air_layout_set_side_tables = (handle, ptr, len) => {
    calls.set_side_tables += 1;
    const count = len >>> 0;
    const words = new Uint32Array(count);
    if (count > 0 && ptr) {
      const src = new Uint32Array(memory.buffer, ptr, count);
      for (let i = 0; i < count; i += 1) words[i] = src[i] >>> 0;
    }
    calls.sideTableBytes.push(words);
    return rawSetSide(handle, ptr, len);
  };
  return { exports: funcs, memory, calls };
}

function cloneBox(box) {
  if (!box) return null;
  return {
    x: box.x, y: box.y, w: box.w, h: box.h,
    contentX: box.contentX, contentY: box.contentY, contentW: box.contentW, contentH: box.contentH,
    ellipsis: box.ellipsis === true,
    ellipsisText: box.ellipsisText === undefined ? null : box.ellipsisText,
    lines: (box.lines || []).map((line) => ({ x: line.x, y: line.y, w: line.w, h: line.h })),
  };
}

function collectNodes(root) {
  const out = [];
  const visit = (node) => {
    if (!node || node.type === 'text') return;
    out.push(node);
    for (const kid of node.children || []) visit(kid);
  };
  visit(root);
  return out;
}

function wordsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function snapshot(result, nodes) {
  return nodes.map((node) => ({
    box: cloneBox(result.nodes.get(node)),
    pseudos: result.pseudos && typeof result.pseudos.get === 'function' && result.pseudos.get(node)
      ? [...result.pseudos.get(node).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, box]) => ({ name, box: cloneBox(box) }))
      : null,
  }));
}

const VP = { width: 360, height: 280 };
const CHAR_MEASURE = (input) => ({ width: Array.from(String(input.text)).length * 7, height: 17 });

const PSEUDO_CONTENT_VARIANTS = [
  '"*"', "'x'", '"  ::BEFORE  "', '"counter(c)"', '"attr(data-x)"', '"none"', '"NORMAL"',
  '"\\2014"', '" A B "', '""', '""', '"  "', ['"a"', '"b"'], { content: '"obj"' }, { text: '"t"' },
  { skip: true }, 'plain-text', '"line\\A break"',
];

const PSEUDO_DISPLAYS = ['block', 'inline-block', 'flex', 'inline-flex', 'inline', 'none', 'inline-grid'];
const DISPLAYS = ['block', 'flex', 'inline-block', 'grid', 'inline-flex', 'inline', 'block'];
const SIZES = [20, 40, 64, '50%'];

function randomPseudoSpec(rand, kind) {
  const display = PSEUDO_DISPLAYS[Math.floor(rand() * PSEUDO_DISPLAYS.length)];
  const spec = { display };
  if (rand() < 0.6) spec.width = 8 + Math.floor(rand() * 40);
  if (rand() < 0.4) spec.height = 8 + Math.floor(rand() * 24);
  if (rand() < 0.5) spec.padding = Math.floor(rand() * 4);
  if (rand() < 0.3) spec.fontSize = 10 + Math.floor(rand() * 6);
  if (rand() < 0.3) spec.margin = rand() < 0.5 ? 'auto' : 2;
  if (rand() < 0.25) spec.position = 'absolute';
  if (rand() < 0.3) spec.verticalAlign = ['top', ' middle ', 'baseline', '2px'][Math.floor(rand() * 4)];
  if (rand() < 0.3) spec.fontFamily = ['sans-serif', 'serif', ' "Mono" '][Math.floor(rand() * 3)];
  const style = makeStyle(spec);
  const content = PSEUDO_CONTENT_VARIANTS[Math.floor(rand() * PSEUDO_CONTENT_VARIANTS.length)];
  const shape = rand();
  if (shape < 0.45) return { mode: 'style', style, content, pseudo: kind };
  if (shape < 0.7) return { mode: 'box', style, content, pseudo: kind };
  if (shape < 0.85) return { mode: 'contentOnly', content, pseudo: kind };
  return null;
}

function randomStyle(rand) {
  const display = DISPLAYS[Math.floor(rand() * DISPLAYS.length)];
  const spec = { display };
  if (rand() < 0.7) spec.width = SIZES[Math.floor(rand() * SIZES.length)];
  if (rand() < 0.4) spec.height = 20;
  if (rand() < 0.4) spec.padding = Math.floor(rand() * 5);
  if (rand() < 0.3) spec.margin = Math.floor(rand() * 4);
  if (rand() < 0.2) spec.marginLeft = 'auto';
  if (rand() < 0.25) spec.flexDirection = rand() < 0.5 ? 'row' : 'column';
  if (rand() < 0.3) spec.fontSize = 10 + Math.floor(rand() * 8);
  if (rand() < 0.25) spec.lineHeight = { value: 16 + Math.floor(rand() * 6), unit: 'px' };
  if (rand() < 0.2) spec.whiteSpace = 'nowrap';
  if (rand() < 0.25) spec.textAlign = rand() < 0.5 ? 'center' : 'left';
  if (rand() < 0.2) spec.flexGrow = Math.floor(rand() * 3);
  if (rand() < 0.15) spec.fontFamily = [' "Inter" , sans-serif', 'serif', "'Mono'"][Math.floor(rand() * 3)];
  return spec;
}

function buildTree(rand, index) {
  let counter = 0;
  const makeEl = (depth) => {
    const idx = counter++;
    const spec = randomStyle(rand);
    const kids = [];
    const childCount = depth < 2 ? Math.floor(rand() * 3) : 0;
    for (let i = 0; i < childCount; i += 1) {
      if (rand() < 0.4) kids.push(text(`t${idx}_${i}`, { fontSize: spec.fontSize || 12 }));
      else kids.push(makeEl(depth + 1));
    }
    const node = el(spec, kids);
    node._specIndex = idx;
    node._pseudo = {
      '::before': randomPseudoSpec(rand, 'before'),
      '::after': randomPseudoSpec(rand, 'after'),
    };
    return node;
  };
  return makeEl(0);
}

function makeHooks(scenario) {
  const counts = { getPseudoStyle: 0, getPseudoBox: 0, getPseudoContent: 0, getMarginAuto: 0, getVerticalAlign: 0, getMathLengthDecomps: 0, measureTextRun: 0 };
  const hooks = {
    getStyleRecord: (node) => node.record || null,
    measureTextRun: (input) => { counts.measureTextRun += 1; return CHAR_MEASURE(input); },
    getPseudoStyle: (node, pseudo) => {
      counts.getPseudoStyle += 1;
      const spec = node && node._pseudo ? node._pseudo[pseudo === '::after' ? '::after' : '::before'] : null;
      if (!spec || spec.mode === 'contentOnly') return null;
      if (spec.mode === 'box') return { style: spec.style, content: spec.content };
      return { style: spec.style };
    },
    getPseudoBox: (node, pseudo) => {
      counts.getPseudoBox += 1;
      const spec = node && node._pseudo ? node._pseudo[pseudo === '::after' ? '::after' : '::before'] : null;
      if (!spec || spec.mode !== 'box') return null;
      return { style: spec.style, content: spec.content, verticalAlign: spec.pseudo === 'after' ? 'middle' : undefined };
    },
    getPseudoContent: (node, pseudo) => {
      counts.getPseudoContent += 1;
      const spec = node && node._pseudo ? node._pseudo[pseudo === '::after' ? '::after' : '::before'] : null;
      if (!spec) return undefined;
      return spec.mode === 'contentOnly' ? spec.content : undefined;
    },
    getMarginAuto: (node) => {
      counts.getMarginAuto += 1;
      const i = node && typeof node._specIndex === 'number' ? node._specIndex : 0;
      return ['left auto', 'auto', { top: true }, null][(i + scenario.tick) % 4];
    },
    getVerticalAlign: (node) => {
      counts.getVerticalAlign += 1;
      const i = node && typeof node._specIndex === 'number' ? node._specIndex : 0;
      return ['top', ' middle ', 'bottom !important', ''][(i + scenario.tick) % 4];
    },
    getMathLengthDecomps: (node) => {
      counts.getMathLengthDecomps += 1;
      const i = node && typeof node._specIndex === 'number' ? node._specIndex : 0;
      if ((i + scenario.tick) % 3 !== 0) return null;
      return { width: { type: i % 2 === 0 ? 'clamp' : 'MIN', pct: 50, px: 4, cap: 120, min: 10 } };
    },
  };
  return { hooks, counts };
}

function makeEngine(createLayout, scenario) {
  const inst = instrumentedExports();
  const hookState = makeHooks(scenario);
  const engine = createLayout({
    layoutExports: { exports: inst.exports, memory: inst.memory },
    viewport: VP,
    ...hookState.hooks,
  });
  return { engine, calls: inst.calls, counts: hookState.counts };
}

function resetCalls(calls) {
  calls.set_tree = 0; calls.apply_delta = 0; calls.relayout = 0;
  calls.set_side_tables = 0; calls.sideTableBytes = [];
}

function resetCounts(counts) {
  for (const key of Object.keys(counts)) counts[key] = 0;
}

test('random tree + pseudo style inputs match the pre-change module (boxes, lines, hooks, kernel calls)', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const rand = rng(0x930930);
  for (let scenarioIndex = 0; scenarioIndex < 4; scenarioIndex += 1) {
    const root = buildTree(rand, scenarioIndex);
    const nodes = collectNodes(root);
    const scenario = { tick: scenarioIndex };
    const optimized = makeEngine(createRustLayout, scenario);
    const reference = makeEngine(baseline.createRustLayout, scenario);
    const passes = 6;
    for (let step = 0; step < passes; step += 1) {
      scenario.tick = scenarioIndex + step;
      if (step > 0) {
        const node = nodes[Math.floor(rand() * nodes.length)];
        if (node) {
          node._pseudo['::before'] = randomPseudoSpec(rand, 'before');
          node._pseudo['::after'] = randomPseudoSpec(rand, 'after');
        }
      }
      resetCalls(optimized.calls);
      resetCalls(reference.calls);
      resetCounts(optimized.counts);
      resetCounts(reference.counts);
      const gotOpt = snapshot(optimized.engine.layoutTree(root, { viewport: VP }), nodes);
      const gotRef = snapshot(reference.engine.layoutTree(root, { viewport: VP }), nodes);
      assert.deepEqual(gotOpt, gotRef, `scenario ${scenarioIndex} pass ${step}: boxes, lines and pseudo boxes match baseline`);
      assert.equal(optimized.calls.set_tree, reference.calls.set_tree, `scenario ${scenarioIndex} pass ${step}: set_tree call count`);
      assert.equal(optimized.calls.apply_delta, reference.calls.apply_delta, `scenario ${scenarioIndex} pass ${step}: apply_delta call count`);
      assert.equal(optimized.calls.relayout, reference.calls.relayout, `scenario ${scenarioIndex} pass ${step}: relayout call count`);
      assert.equal(optimized.calls.set_side_tables, reference.calls.set_side_tables, `scenario ${scenarioIndex} pass ${step}: set_side_tables call count`);
      for (let i = 0; i < optimized.calls.sideTableBytes.length; i += 1) {
        assert.ok(
          wordsEqual(optimized.calls.sideTableBytes[i], reference.calls.sideTableBytes[i]),
          `scenario ${scenarioIndex} pass ${step}: set_side_tables words[${i}] byte-identical`,
        );
      }
      for (const key of Object.keys(reference.counts)) {
        assert.equal(optimized.counts[key], reference.counts[key], `scenario ${scenarioIndex} pass ${step}: ${key} hook invocation count unchanged`);
      }
      assert.ok(optimized.counts.getPseudoStyle + optimized.counts.getPseudoBox > 0, `scenario ${scenarioIndex} pass ${step}: pseudo hooks were exercised`);
    }
    optimized.engine.dispose();
    reference.engine.dispose();
  }
});

test('pseudo-name memo cache clear boundary and mixed-case variants normalize identically', () => {
  const variants = ['::before', '::after', 'before', 'after', ':before', ':after', '  ::BEFORE  ', 'AFTER', ' ::After ', 'not-a-pseudo', '', '::marker', '::'];
  const expected = (raw) => {
    const s0 = raw.trim().toLowerCase();
    const s = s0.startsWith('::') ? s0.slice(2) : (s0[0] === ':' ? s0.slice(1) : s0);
    return s === 'before' ? '::before' : (s === 'after' ? '::after' : null);
  };
  const byPseudo = new Map([['::before', 'B'], ['::after', 'A']]);
  const pseudos = new Map([['n', { get: (k) => byPseudo.get(k) }]]);
  for (let i = 0; i < 700; i += 1) {
    const raw = i < variants.length ? variants[i] : `${variants[i % variants.length]}${' '.repeat(i % 3)}`;
    const box = lookupPseudoBox(pseudos, 'n', raw);
    const name = expected(raw);
    assert.equal(box, name ? byPseudo.get(name) : null, `lookupPseudoBox(${JSON.stringify(raw)})`);
  }
});

test('pseudo content memo returns stable results across cleared boundaries', async (t) => {
  // Distinct content strings beyond the memo cap must still normalize identically
  // to the pre-change module (memo clear is transparent).
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline rust-layout module not available to compare against');
    return;
  }
  const root = el({ display: 'block', width: 200, height: 60 }, []);
  const nodes = collectNodes(root);
  const contents = [];
  for (let i = 0; i < 560; i += 1) contents.push(`"c${i}"`);
  const exOpt = freshExports();
  const exRef = freshExports();
  const optimized = createRustLayout({ layoutExports: { exports: exOpt, memory: exOpt.memory }, viewport: VP, getStyleRecord: (n) => n.record, measureTextRun: CHAR_MEASURE });
  const reference = baseline.createRustLayout({ layoutExports: { exports: exRef, memory: exRef.memory }, viewport: VP, getStyleRecord: (n) => n.record, measureTextRun: CHAR_MEASURE });
  for (let i = 0; i < contents.length; i += 17) {
    const opts = {
      viewport: VP,
      getStyleRecord: (n) => n.record,
      measureTextRun: CHAR_MEASURE,
      getPseudoStyle: () => ({ style: makeStyle({ display: 'block', width: 24, height: 16 }), content: contents[i] }),
    };
    const gotOpt = snapshot(optimized.layoutTree(root, opts), nodes);
    const gotRef = snapshot(reference.layoutTree(root, opts), nodes);
    assert.deepEqual(gotOpt, gotRef, `content variant ${i} matches baseline`);
  }
  optimized.dispose();
  reference.dispose();
});
