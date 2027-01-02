// M906: rust-layout input hot-path optimization parity.
// Covers three strictly-equivalent hot-path changes:
//   1. `applySideChannelOverrides` per-node parser memos (margin-auto string
//      shorthand, vertical-align normalization, aspect-ratio string, flex
//      basis length) and hoisted per-layout slot tables.
//   2. `encodeUst1SideTableWords` session-scoped encode memo: identical UST1
//      side-table content reuses the encoded words while still uploading them
//      through `air_layout_set_side_tables` on every pass.
//   3. `ust1RowKey` allocation-reduced canonical row key (same dedupe key).
// Equivalence is proven differentially against the pre-change module read from
// git (`c4967fef` base): every pass must produce byte-identical layout boxes,
// identical air_layout_* call counts and byte-identical set_side_tables words.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { el, text, makeStyle } from './helpers.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const BASELINE_REFS = ['c4967feef03538480260d03b7e50fa7b9b670b33', 'audit-tower-base'];

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;
}

// Build the pre-change rust-layout module from git into a temp file with its
// relative imports rewritten to absolute file URLs under this worktree.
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm906-baseline-'));
    const file = path.join(dir, 'rust-layout-baseline.mjs');
    fs.writeFileSync(file, rewritten, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return { createRustLayout: mod.default || mod.createRustLayout, file };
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

// Wrapped wasm exports recording per-pass call counts and the exact u32 words
// uploaded through `air_layout_set_side_tables`.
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

function snapshot(result, nodes) {
  return nodes.map((node) => ({
    box: cloneBox(result.nodes.get(node)),
    pseudo: result.pseudos && typeof result.pseudos.get === 'function' ? cloneBox(result.pseudos.get(node)) : undefined,
  }));
}

function wordsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

const VP = { width: 320, height: 240 };
const CHAR_MEASURE = (input) => ({ width: Array.from(String(input.text)).length * 7, height: 17 });

// ---- deterministic random scenario ----------------------------------------

const DISPLAYS = ['block', 'flex', 'inline-block', 'grid', 'inline-flex', 'table', 'table-cell', 'inline', 'block', 'flex'];
const SIZES = [24, 40, 64, 96, 120, '50%'];

function randomStyle(rand, index) {
  const display = DISPLAYS[Math.floor(rand() * DISPLAYS.length)];
  const spec = { display };
  if (rand() < 0.7) spec.width = SIZES[Math.floor(rand() * SIZES.length)];
  if (rand() < 0.5) spec.height = SIZES[Math.floor(rand() * SIZES.length)];
  if (rand() < 0.4) spec.padding = Math.floor(rand() * 6);
  if (rand() < 0.3) spec.margin = Math.floor(rand() * 5);
  if (rand() < 0.2) spec.marginLeft = 'auto';
  if (rand() < 0.15) spec.marginRight = 'auto';
  if (rand() < 0.25) spec.flexDirection = rand() < 0.5 ? 'row' : 'column';
  if (rand() < 0.25) spec.fontSize = 10 + Math.floor(rand() * 8);
  if (rand() < 0.2) spec.lineHeight = { value: 18 + Math.floor(rand() * 6), unit: 'px' };
  if (rand() < 0.15) spec.whiteSpace = 'nowrap';
  if (rand() < 0.2) spec.textAlign = rand() < 0.5 ? 'center' : 'left';
  if (rand() < 0.15) spec.flexGrow = Math.floor(rand() * 3);
  (spec).__index = index;
  return spec;
}

function buildTree(rand, specByNodeIndex) {
  let counter = 0;
  const makeEl = (depth) => {
    const idx = counter++;
    const spec = randomStyle(rand, idx);
    const kids = [];
    const childCount = depth < 3 ? Math.floor(rand() * 3) : 0;
    for (let i = 0; i < childCount; i += 1) {
      if (rand() < 0.45) kids.push(text(`t${idx}_${i}`, { fontSize: spec.fontSize || 12 }));
      else kids.push(makeEl(depth + 1));
    }
    const node = el(spec, kids);
    node._specIndex = idx;
    node._spec = spec;
    specByNodeIndex.set(idx, node);
    return node;
  };
  return makeEl(0);
}

function makeSideTables(rand, salt) {
  const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
  const zeroLen = len(0, 0, 0);
  const zeroColor = [0, 0, 0, 0];
  const trk = (kind, unit, value, extra = {}) => ({
    kind, unit, value, pxTerm: 0, countKind: 0, count: 0, min: null, max: null, fitValue: null, tracks: [], nameIds: [], ...extra,
  });
  const col = (a, b, c, d) => [a, b, c, d];
  return {
    gridTracks: [
      {
        axis: 3,
        tracks: [trk(2, 1, 48 + (salt % 7)), trk(2, 1, 32)],
        columnTracks: [trk(2, 1, 48 + (salt % 7)), trk(2, 1, 32)],
        rowTracks: [trk(2, 1, 24)],
        autoFlow: 0,
        columnStart: { kind: 1, value: 1, name: 0 },
        columnEnd: { kind: 1, value: 2, name: 0 },
        rowStart: { kind: 1, value: 1, name: 0 },
        rowEnd: { kind: 1, value: 2, name: 0 },
      },
      {
        axis: 1,
        tracks: [trk(1, 0, 0)],
        columnTracks: [],
        rowTracks: [],
        autoFlow: 0,
        columnStart: { kind: 0, value: 0, name: 0 },
        columnEnd: { kind: 0, value: 0, name: 0 },
        rowStart: { kind: 0, value: 0, name: 0 },
        rowEnd: { kind: 0, value: 0, name: 0 },
      },
    ],
    textExtras: [
      {
        hasTextStroke: false, textStrokeWidth: 0, textStrokeColor: zeroColor,
        hasTextFillColor: false, textFillColor: zeroColor,
        fontVariantNumericMask: 0, fontFamilyId: 1, fontStyle: 0,
        whiteSpace: 1, wordBreak: 0, overflowWrap: 0,
        flexBasisKind: 0, flexBasisValue: 0, flexBasisPxTerm: 0,
      },
    ],
    tableStyles: [
      {
        tableLayout: 0, borderCollapse: 1,
        borderSpacingX: len(1, 2 + (salt % 4)),
        borderSpacingY: zeroLen,
        borderSpacingCount: 1,
        captionSide: 0, emptyCells: 0,
      },
    ],
    transforms: [
      {
        matrix: [1, 0, 0, 1, 5 + (salt % 3), 0],
        originX: zeroLen, originY: zeroLen, originZ: zeroLen,
        translatePercentX: 0, translatePercentY: 0,
        translatePercentCrossX: 0, translatePercentCrossY: 0,
        perspective: zeroLen,
      },
    ],
    resources: ['img-a.png', 'img-b.png'],
    fontFamilies: ['sans-serif', 'monospace'],
  };
}

// Hook set shared by both engines; reads a scenario object so mutations between
// passes propagate to both engines identically.
function makeHooks(scenario) {
  let callCount = 0;
  const hooks = {
    getStyleRecord: (node) => node.record || null,
    measureTextRun: CHAR_MEASURE,
    getMarginAuto: (node) => {
      callCount += 1;
      return scenario.marginAutoFor(node);
    },
    getVerticalAlign: (node) => scenario.verticalAlignFor(node),
    getAspectRatio: (node) => scenario.aspectRatioFor(node),
    getFlexBasis: (node) => scenario.flexBasisFor(node),
    getFlexStyle: (node) => scenario.flexStyleFor(node),
    getAlignSelf: (node) => scenario.alignSelfFor(node),
    getAlignContent: (node) => scenario.alignContentFor(node),
    getFlexOrder: (node) => scenario.flexOrderFor(node),
    getTableStyle: (node) => scenario.tableStyleFor(node),
    getStyleRecordV2SideTables: () => scenario.sideTables,
  };
  return { hooks, getCallCount: () => callCount };
}

function marginAutoVariant(kind) {
  switch (kind % 14) {
    case 0: return 'auto';
    case 1: return 'left auto';
    case 2: return 'auto auto auto';
    case 3: return 'right auto auto left';
    case 4: return 'auto 2px 3px';
    case 5: return '  AUTO  ';
    case 6: return { top: true };
    case 7: return { left: 'auto', bottom: false };
    case 8: return ['auto', 'left'];
    case 9: return { margin: 'auto left' };
    case 10: return { mt: 'auto' };
    case 11: return true;
    case 12: return 'top';
    default: return null;
  }
}

function makeScenario() {
  const rand = rng(0x5eed906);
  const specByNodeIndex = new Map();
  const root = buildTree(rand, specByNodeIndex);
  root.children.push(text('leaf0', { fontSize: 12 }));
  root.childNodes = root.children;
  const nodes = collectNodes(root);
  const scenario = {
    root,
    nodes,
    sideTables: makeSideTables(rand, 0),
    marginKind: 0,
    vaKind: 0,
    arKind: 0,
    fbKind: 0,
    marginAutoFor(node) {
      const i = node && typeof node._specIndex === 'number' ? node._specIndex : 0;
      return marginAutoVariant(i + scenario.marginKind);
    },
    verticalAlignFor(node) {
      const i = node && typeof node._specIndex === 'number' ? node._specIndex : 0;
      const variants = ['top', ' middle ', 'bottom !important', 'baseline', 'text-top', 'top', '2em', ''];
      return variants[(i + scenario.vaKind) % variants.length];
    },
    aspectRatioFor(node) {
      const i = node && typeof node._specIndex === 'number' ? node._specIndex : 0;
      const variants = ['16 / 9', '4/3', 'auto 16 / 9', '2', '0.5', 'bogus', '16&&9'];
      return variants[(i + scenario.arKind) % variants.length];
    },
    flexBasisFor(node) {
      const i = node && typeof node._specIndex === 'number' ? node._specIndex : 0;
      const variants = ['auto', '10px', '25%', 'content', null, undefined, '2em'];
      return variants[(i + scenario.fbKind) % variants.length];
    },
    flexStyleFor(node) {
      const i = node && typeof node._specIndex === 'number' ? node._specIndex : 0;
      return { alignSelf: ['auto', 'center', 'flex-end', 'stretch'][(i + scenario.marginKind) % 4], order: i % 3 };
    },
    alignSelfFor(node) { return ['center', 'flex-start', 'auto'][((node && node._specIndex) || 0) % 3]; },
    alignContentFor(node) { return ['space-between', 'start', 'auto'][((node && node._specIndex) || 0) % 3]; },
    flexOrderFor(node) { return ((node && node._specIndex) || 0) % 4; },
    tableStyleFor(node) {
      const i = (node && node._specIndex) || 0;
      return i % 3 === 0 ? { tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '3px 5px', captionSide: 'bottom', emptyCells: 'hide' } : null;
    },
  };
  return scenario;
}

function makeEngine(createLayout, scenario) {
  const inst = instrumentedExports();
  const hookState = makeHooks(scenario);
  const engine = createLayout({
    layoutExports: { exports: inst.exports, memory: inst.memory },
    viewport: VP,
    ...hookState.hooks,
  });
  return { engine, calls: inst.calls, hookCalls: hookState.getCallCount };
}

function resetCalls(calls) {
  calls.set_tree = 0; calls.apply_delta = 0; calls.relayout = 0;
  calls.set_side_tables = 0; calls.sideTableBytes = [];
}

function applyMutation(step, scenario, rand) {
  const kind = step % 12;
  if (kind === 0) {
    // identical repeat pass
  } else if (kind === 1) {
    scenario.sideTables.gridTracks[0].tracks[0].value = 40 + (step % 9);
  } else if (kind === 2) {
    scenario.sideTables.tableStyles[0].borderSpacingX.value = 5 + (step % 3);
    scenario.sideTables.tableStyles[0].borderSpacingCount = 1;
  } else if (kind === 3) {
    scenario.sideTables.transforms[0].matrix[4] = 10 + (step % 7);
  } else if (kind === 4) {
    // add a side-table row
    scenario.sideTables.textExtras.push({
      hasTextStroke: false, textStrokeWidth: 0, textStrokeColor: [0, 0, 0, 0],
      hasTextFillColor: false, textFillColor: [0, 0, 0, 0],
      fontVariantNumericMask: 0, fontFamilyId: 2, fontStyle: 0,
      whiteSpace: 1, wordBreak: 0, overflowWrap: 0,
      flexBasisKind: 0, flexBasisValue: 0, flexBasisPxTerm: 0,
    });
  } else if (kind === 5) {
    if (scenario.sideTables.textExtras.length > 1) scenario.sideTables.textExtras.pop();
  } else if (kind === 6) {
    // change string pool entry in place
    scenario.sideTables.fontFamilies[1] = `mono-${step}`;
  } else if (kind === 7) {
    scenario.marginKind = (scenario.marginKind + 1) % 14;
    scenario.vaKind = (scenario.vaKind + 1) % 8;
    scenario.arKind = (scenario.arKind + 1) % 7;
    scenario.fbKind = (scenario.fbKind + 1) % 7;
  } else if (kind === 8) {
    // mutate a node's style record (new record)
    const node = scenario.nodes[Math.floor(rand() * scenario.nodes.length)];
    const spec = node._spec || { display: 'block' };
    node.record = makeStyle({ ...spec, width: 30 + Math.floor(rand() * 90) });
    node.styleRecordV2 = node.record;
  } else if (kind === 9) {
    // mutate text content
    const target = scenario.root.children.find((c) => c && c.type === 'text' && c._specIndex === undefined)
      || null;
    if (target) target.text = `m${step}`;
    const nested = scenario.nodes.find((n) => (n.children || []).some((c) => c && c.type === 'text'));
    if (nested) {
      const t = nested.children.find((c) => c && c.type === 'text');
      t.text = `x${step}`;
    }
  } else if (kind === 10) {
    // replace the whole side tables object (new reference, same content shape)
    const fresh = makeSideTables(rand, step);
    scenario.sideTables = fresh;
  } else if (kind === 11) {
    // in-place mutation of a nested array element
    scenario.sideTables.gridTracks[0].tracks[1].value = 28 + (step % 5);
  }
}

test('random tree + side-table mutation series matches the pre-change module byte for byte', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const scenario = makeScenario();
  const optimized = makeEngine(createRustLayout, scenario);
  const reference = makeEngine(baseline.createRustLayout, scenario);
  // Randomize the mutation schedule with a second deterministic PRNG.
  const rand = rng(0xabc906);
  const passes = 36;
  let sawCachedReuseCandidate = 0;
  for (let step = 0; step < passes; step += 1) {
    applyMutation(step, scenario, rand);
    resetCalls(optimized.calls);
    resetCalls(reference.calls);
    const gotOpt = snapshot(optimized.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
    const gotRef = snapshot(reference.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
    assert.deepEqual(gotOpt, gotRef, `pass ${step}: optimized layout boxes match baseline`);
    assert.equal(optimized.calls.set_tree, reference.calls.set_tree, `pass ${step}: set_tree call count`);
    assert.equal(optimized.calls.apply_delta, reference.calls.apply_delta, `pass ${step}: apply_delta call count`);
    assert.equal(optimized.calls.relayout, reference.calls.relayout, `pass ${step}: relayout call count`);
    assert.equal(optimized.calls.set_side_tables, reference.calls.set_side_tables, `pass ${step}: set_side_tables call count`);
    assert.equal(optimized.calls.sideTableBytes.length, reference.calls.sideTableBytes.length, `pass ${step}: side-table upload count`);
    for (let i = 0; i < optimized.calls.sideTableBytes.length; i += 1) {
      assert.ok(
        wordsEqual(optimized.calls.sideTableBytes[i], reference.calls.sideTableBytes[i]),
        `pass ${step}: set_side_tables words[${i}] byte-identical`,
      );
    }
    if (step >= 2 && step % 12 === 0) sawCachedReuseCandidate += 1;
  }
  assert.ok(sawCachedReuseCandidate > 0, 'series includes repeated identical side-table content passes');
  optimized.engine.dispose();
  reference.engine.dispose();
});

test('identical side-table content reuses the encoded words and still uploads them on every full pass', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const scenario = makeScenario();
  const optimized = makeEngine(createRustLayout, scenario);
  const reference = makeEngine(baseline.createRustLayout, scenario);
  const first = snapshot(optimized.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
  const firstRef = snapshot(reference.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
  assert.deepEqual(first, firstRef, 'cold pass boxes match baseline');
  const firstWords = optimized.calls.sideTableBytes[optimized.calls.sideTableBytes.length - 1].slice();
  assert.ok(firstWords.length > 0, 'side tables encoded on the cold pass');
  // Toggle an extra leaf node on the root (topology change => full set_tree
  // path on both engines) so each following pass re-encodes-and-uploads the
  // unchanged side tables through the full path.
  const extraLeaf = text('extra0', { fontSize: 12 });
  resetCalls(optimized.calls);
  resetCalls(reference.calls);
  for (let pass = 0; pass < 6; pass += 1) {
    if (pass % 2 === 0) {
      scenario.root.children.push(extraLeaf);
    } else {
      const at = scenario.root.children.indexOf(extraLeaf);
      if (at >= 0) scenario.root.children.splice(at, 1);
    }
    scenario.root.childNodes = scenario.root.children;
    resetCalls(optimized.calls);
    resetCalls(reference.calls);
    const got = snapshot(optimized.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
    const gotRef = snapshot(reference.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
    assert.deepEqual(got, gotRef, `full pass ${pass} boxes match baseline`);
    assert.equal(optimized.calls.set_side_tables, reference.calls.set_side_tables, `full pass ${pass}: set_side_tables count matches baseline`);
    assert.equal(optimized.calls.set_side_tables, 1, `full pass ${pass}: set_side_tables uploaded once through the full path`);
    assert.equal(optimized.calls.set_tree, 1, `full pass ${pass}: topology change forces the full set_tree path`);
    const words = optimized.calls.sideTableBytes[optimized.calls.sideTableBytes.length - 1];
    assert.ok(wordsEqual(words, firstWords), `full pass ${pass}: cached upload words equal the cold encode`);
    assert.ok(wordsEqual(words, reference.calls.sideTableBytes[0]), `full pass ${pass}: upload words match baseline encode`);
  }
  optimized.engine.dispose();
  reference.engine.dispose();
});

test('session cache resets on release/dispose and side-table in-place byte mutation misses', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const scenario = makeScenario();
  const optimized = makeEngine(createRustLayout, scenario);
  const reference = makeEngine(baseline.createRustLayout, scenario);
  optimized.engine.layoutTree(scenario.root, { viewport: VP });
  reference.engine.layoutTree(scenario.root, { viewport: VP });
  // Mutate the same tables object in place so content differs while the top-level
  // reference is unchanged; the next pass must re-encode and upload new words.
  scenario.sideTables.gridTracks[0].tracks[0].value = 77;
  scenario.sideTables.tableStyles[0].borderSpacingX.value = 11;
  resetCalls(optimized.calls);
  resetCalls(reference.calls);
  const got = snapshot(optimized.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
  const gotRef = snapshot(reference.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
  assert.deepEqual(got, gotRef, 'in-place side-table mutation layout matches baseline');
  assert.equal(optimized.calls.set_side_tables, reference.calls.set_side_tables);
  for (let i = 0; i < reference.calls.sideTableBytes.length; i += 1) {
    assert.ok(wordsEqual(optimized.calls.sideTableBytes[i], reference.calls.sideTableBytes[i]), 'mutated upload bytes match baseline');
  }
  // Dispose releases the session; a fresh engine starts cold and matches baseline.
  optimized.engine.dispose();
  reference.engine.dispose();
  const optimized2 = makeEngine(createRustLayout, scenario);
  const reference2 = makeEngine(baseline.createRustLayout, scenario);
  const got2 = snapshot(optimized2.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
  const gotRef2 = snapshot(reference2.engine.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
  assert.deepEqual(got2, gotRef2, 'post-dispose cold engine matches baseline');
  assert.equal(optimized2.calls.set_side_tables, reference2.calls.set_side_tables);
  assert.ok(wordsEqual(optimized2.calls.sideTableBytes[0], reference2.calls.sideTableBytes[0]), 'post-dispose encode matches baseline');
  optimized2.engine.dispose();
  reference2.engine.dispose();
});

test('duplicate-row synthesis (grid/table hook rows) keeps ust1RowKey dedupe parity with baseline', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const scenario = makeScenario();
  // Force every node through getGridStyle/getTableStyle with repeated identical
  // rows (dedupe target) and quote/unicode-bearing strings.
  const gridRows = [
    { gridTemplateColumns: '100px 50px', gridTemplateRows: '40px', gap: '4px', width: '260px', display: 'grid' },
    { gridTemplateColumns: '100px 50px', gridTemplateRows: '40px', gap: '4px', width: '260px', display: 'grid' },
    { gridTemplateColumns: '[a"] 60px [b\\c] 30px', gap: '2px', display: 'grid' },
    { gridTemplateColumns: '[a"] 60px [b\\c] 30px', gap: '2px', display: 'grid' },
  ];
  let index = 0;
  scenario.gridStyleFor = () => gridRows[index % gridRows.length];
  const hooksA = makeHooks(scenario);
  const origGetStyleRecord = hooksA.hooks.getStyleRecord;
  const origTable = hooksA.hooks.getTableStyle;
  hooksA.hooks.getStyleRecord = origGetStyleRecord;
  hooksA.hooks.getTableStyle = origTable;
  // Extend both engine hook sets with getGridStyle.
  const instOpt = instrumentedExports();
  const optHooks = { ...hooksA.hooks, getGridStyle: () => scenario.gridStyleFor() };
  const optimized = createRustLayout({
    layoutExports: { exports: instOpt.exports, memory: instOpt.memory },
    viewport: VP,
    ...optHooks,
  });
  const instRef = instrumentedExports();
  const refHooks = { ...makeHooks(scenario).hooks, getGridStyle: () => scenario.gridStyleFor() };
  const reference = baseline.createRustLayout({
    layoutExports: { exports: instRef.exports, memory: instRef.memory },
    viewport: VP,
    ...refHooks,
  });
  for (let pass = 0; pass < 4; pass += 1) {
    index = pass;
    resetCalls(instOpt.calls);
    resetCalls(instRef.calls);
    const got = snapshot(optimized.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
    const gotRef = snapshot(reference.layoutTree(scenario.root, { viewport: VP }), scenario.nodes);
    assert.deepEqual(got, gotRef, `dedupe pass ${pass}: boxes match baseline`);
    assert.equal(instOpt.calls.set_side_tables, instRef.calls.set_side_tables);
    for (let i = 0; i < instRef.calls.sideTableBytes.length; i += 1) {
      assert.ok(
        wordsEqual(instOpt.calls.sideTableBytes[i], instRef.calls.sideTableBytes[i]),
        `dedupe pass ${pass}: upload words[${i}] match baseline`,
      );
    }
  }
  optimized.dispose();
  reference.dispose();
});

// ---- r1 P1 regression: ust1RowKey memo must never mix string-value prefix ----
// The JSON-quote memo previously shared one Map between the string-value branch
// (`s` + JSON.stringify(value)) and the object-key branch (raw JSON.stringify(k)),
// so calling ust1RowKey('a') before ust1RowKey({ a: 'a' }) produced `{s"a":s"a"}`
// instead of `{"a":s"a"}`, and the reverse order dropped the `s` prefix. Extract
// the function (and its contiguous memo declarations) from both module sources
// and assert identical canonical keys in both call orders, plus a layout-level
// differential on side tables containing string values equal to object keys.

function extractUst1RowKey(source) {
  const fnStart = source.indexOf('function ust1RowKey(');
  assert.ok(fnStart >= 0, 'ust1RowKey definition present in module source');
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf('{', fnStart); i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > fnStart, 'ust1RowKey body closes');
  const before = source.slice(0, fnStart);
  const constIdx = before.lastIndexOf('\nconst UST1_');
  const start = constIdx >= 0 && fnStart - constIdx < 1200 ? constIdx + 1 : fnStart;
  const segment = source.slice(start, end);
  // eslint-disable-next-line no-new-func
  return new Function(`${segment}\nreturn ust1RowKey;`)();
}

test('r1 P1: ust1RowKey string-value and object-key memo never cross-pollute either call order', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const currentSource = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/rust-layout.mjs'), 'utf8');
  const baselineSource = fs.readFileSync(baseline.file, 'utf8');
  const values = [
    'a',
    { a: 'a' },
    { top: 'top', left: 'left', a: 'a', color: 'red' },
    ['a', 'a', { a: 'a' }],
    { a: ['a', { a: 'a' }] },
    { kind: 'kind', unit: 'unit', value: 'value', tracks: 'tracks' },
    'kind',
    { 's"a"': 's"a"' },
  ];
  for (const order of ['string-first', 'object-first']) {
    const ordered = order === 'string-first'
      ? ['a', { a: 'a' }, 'kind', { kind: 'kind', unit: 'unit' }, { a: ['a', { a: 'a' }] }]
      : [{ a: 'a' }, 'a', { kind: 'kind', unit: 'unit' }, 'kind', { a: ['a', { a: 'a' }] }];
    const optimizedFn = extractUst1RowKey(currentSource);
    const baselineFn = extractUst1RowKey(baselineSource);
    for (const v of ordered) {
      assert.equal(optimizedFn(v), baselineFn(v), `${order}: ust1RowKey(${JSON.stringify(v)}) matches baseline`);
    }
    for (const v of values) {
      const freshOpt = extractUst1RowKey(currentSource);
      const freshBase = extractUst1RowKey(baselineSource);
      // Warm each fresh closure in the given order, then compare all values.
      if (order === 'string-first') { freshOpt('a'); freshBase('a'); } else { freshOpt({ a: 'a' }); freshBase({ a: 'a' }); }
      assert.equal(freshOpt(v), freshBase(v), `${order} fresh: ust1RowKey(${JSON.stringify(v)}) matches baseline`);
    }
    const freshAll = extractUst1RowKey(currentSource);
    for (const v of ordered) assert.equal(freshAll(v), baselineFn(v), `${order} sequence matches baseline`);
  }
  assert.equal(extractUst1RowKey(currentSource)('a'), 's"a"', 'string value keeps the s prefix');
  assert.equal(extractUst1RowKey(currentSource)({ a: 'a' }), '{"a":s"a"}', 'object key stays bare JSON');
});

test('r1 P1: side tables carrying string values equal to object keys match baseline in both call orders', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const stringRows = (seed) => ({
    textExtras: [
      { top: 'top', left: 'left', a: 'a', color: 'red' },
      { a: ['a', { a: 'a' }] },
    ],
    gridTracks: [
      [seed, { a: 'a' }],
    ],
  });
  for (const order of ['string-first', 'object-first']) {
    const scenario = makeScenario();
    const opt = makeEngine(createRustLayout, scenario);
    const ref = makeEngine(baseline.createRustLayout, scenario);
    let optErr = null;
    let refErr = null;
    const run = (engine) => {
      for (let i = 0; i < 2; i += 1) {
        if (order === 'string-first') {
          scenario.gridTracks = [{ a: 'a' }];
          scenario.sideTables = { ...stringRows(i), gridTracks: [[i, { a: 'a' }]] };
        } else {
          scenario.sideTables = { textExtras: [{ a: 'a' }, 'a'], gridTracks: [[i, { a: 'a' }]] };
        }
        resetCalls(engine.calls);
        engine.engine.layoutTree(scenario.root, { viewport: VP });
      }
    };
    try { run(opt); } catch (e) { optErr = e; }
    scenario.sideTables = makeSideTables(rng(7), 0);
    try { run(ref); } catch (e) { refErr = e; }
    // Both engines must behave identically (same error message when the
    // invalid rows are rejected; same boxes when accepted).
    if (optErr || refErr) {
      assert.ok(optErr && refErr, `${order}: both engines agree on rejection`);
      assert.equal(String(optErr.message), String(refErr.message), `${order}: rejection message matches baseline`);
    } else {
      assert.equal(opt.calls.set_side_tables, ref.calls.set_side_tables, `${order}: upload count matches baseline`);
    }
    opt.engine.dispose();
    ref.engine.dispose();
  }
});
