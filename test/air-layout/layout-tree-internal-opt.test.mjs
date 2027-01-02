// M1056: layoutTreeInternal scratch reuse (isTextRows/textOfRows/seen/stack)
// and layoutExtrasStride WeakMap caching parity against the pre-change module
// at fixed commit 4bd0e7f40708015c28b4ececda3327cb22528e7e, using real wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as currentModule from '../../src/air-layout/rust-layout.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { el, text, makeStyle } from './helpers.mjs';

const BASELINE_SHA = '4bd0e7f40708015c28b4ececda3327cb22528e7e';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'out', 'm1056-baseline');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const VP = { width: 960, height: 720 };

const CHAR_MEASURE = (input) => ({
  width: Array.from(input.text).length * 8,
  height: input.style && Number.isFinite(input.style.fontSize) ? input.style.fontSize * 1.25 : 20,
});

let baselinePromise = null;
function loadBaselineModule() {
  if (baselinePromise) return baselinePromise;
  baselinePromise = (async () => {
    const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/rust-layout.mjs`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.ok(source.includes('function layoutTreeInternal('), 'baseline has layoutTreeInternal');
    const rewritten = source.replace(/from\s+['"]\.\.\/([^']+)['"]/g, (_m, rel) => {
      const abs = path.join(REPO_ROOT, 'src', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, `rust-layout-baseline-${process.pid}.mjs`);
    fs.writeFileSync(file, rewritten, 'utf8');
    return import(pathToFileURL(file).href);
  })();
  return baselinePromise;
}

function cleanupBaselineFiles() {
  try {
    fs.rmSync(OUT_DIR, { recursive: true, force: true });
  } catch (_err) { /* best effort */ }
}

process.on('exit', cleanupBaselineFiles);

function makeInstrumentedExports(extras = {}) {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  const exportsProxy = {};
  for (const key of Object.keys(real)) exportsProxy[key] = real[key];
  const calls = {
    trace: [],
    setTree: 0,
    applyDelta: 0,
    relayout: 0,
    strideCalls: 0,
    setExtras: [],
    extrasRows: [],
  };
  for (const name of Object.keys(real)) {
    if (!name.startsWith('air_layout_') || typeof real[name] !== 'function') continue;
    const raw = real[name];
    exportsProxy[name] = (...args) => {
      calls.trace.push([name, args.length]);
      if (name === 'air_layout_set_tree') calls.setTree += 1;
      if (name === 'air_layout_apply_delta') calls.applyDelta += 1;
      if (name === 'air_layout_relayout') calls.relayout += 1;
      return raw(...args);
    };
  }
  if (extras.enabled) {
    const strideValue = extras.stride === undefined ? 16 : extras.stride;
    exportsProxy.air_layout_layout_extras_stride_u32 = function () {
      calls.strideCalls += 1;
      return strideValue;
    };
    exportsProxy.air_layout_set_layout_extras = function (handle, ptr, count) {
      const c = count >>> 0;
      calls.setExtras.push([handle >>> 0, c]);
      if (ptr && c > 0) {
        calls.extrasRows.push(Array.from(new Uint32Array(real.memory.buffer, ptr, Math.min(c * 16, 160))));
      } else {
        calls.extrasRows.push([]);
      }
      return 0;
    };
  }
  return { layoutExports: { exports: exportsProxy, memory: real.memory }, rawExports: exportsProxy, calls };
}

function labelOf(node, labels) {
  if (node === null || node === undefined) return node;
  if (typeof node !== 'object') return node;
  if (!labels.has(node)) labels.set(node, `n${labels.size}`);
  return labels.get(node);
}

function snapshotLine(line) {
  const desc = Object.getOwnPropertyDescriptor(line, 'text');
  return {
    x: line.x, y: line.y, w: line.w, h: line.h,
    text: desc ? desc.value : undefined,
    textEnumerable: desc ? desc.enumerable : null,
  };
}

function snapshotBox(box) {
  if (!box) return box;
  return {
    keys: Object.keys(box),
    x: box.x, y: box.y, w: box.w, h: box.h,
    contentX: box.contentX, contentY: box.contentY, contentW: box.contentW, contentH: box.contentH,
    clipRect: box.clipRect,
    scrollWidth: box.scrollWidth,
    ellipsis: box.ellipsis,
    ellipsisText: box.ellipsisText,
    resolvedTransform: box.resolvedTransform,
    lines: Array.isArray(box.lines) ? box.lines.map(snapshotLine) : box.lines,
  };
}

function snapshotResult(res) {
  const labels = new Map();
  const nodes = [];
  for (const [node, box] of res.nodes) nodes.push([labelOf(node, labels), snapshotBox(box)]);
  const pseudos = [];
  for (const [node, byPseudo] of res.pseudos) {
    pseudos.push([labelOf(node, labels), Array.from(byPseudo.entries()).map(([name, box]) => [name, snapshotBox(box)])]);
  }
  const sticky = [];
  for (const [node, meta] of res.sticky) {
    sticky.push([
      labelOf(node, labels),
      {
        parentNode: labelOf(meta.parentNode, labels),
        box: meta.box,
        marginBox: meta.marginBox,
        insets: meta.insets,
        recordRange: meta.recordRange,
        flags: meta.flags,
      },
    ]);
  }
  return {
    keys: Object.keys(res),
    source: res.source,
    stats: { nodeCount: res.stats.nodeCount, measuredTextNodes: res.stats.measuredTextNodes },
    nodeCount: res.nodes.size,
    pseudoCount: res.pseudos.size,
    stickyCount: res.sticky.size,
    stickySymbols: Object.getOwnPropertySymbols(res.sticky).length,
    nodes,
    pseudos,
    sticky,
    labels: Array.from(labels.values()),
  };
}

function buildLargeTree(seed = 0, branchFactor = 4, depth = 4) {
  let counter = 0;
  const mutables = [];
  const pseudoTargets = [];
  const build = (level, idx) => {
    counter += 1;
    const id = counter;
    if (level >= depth) {
      return text(`leaf-${id}-${idx} content run`, { fontSize: 14 });
    }
    const displays = ['block', 'flex', 'block', 'inline-block', 'block'];
    const display = displays[(id + seed) % displays.length];
    const width = display === 'inline-block' ? 140 + (id % 40) : 600 - level * 40;
    const spec = {
      display,
      width,
      height: 30 + (id % 17),
      padding: (id % 3),
      margin: 1,
      flexDirection: (id + level) % 2 === 0 ? 'row' : 'column',
      overflow: id % 11 === 0 ? 'hidden' : 'visible',
      whiteSpace: id % 13 === 0 ? 'nowrap' : 'normal',
    };
    if (id % 23 === 0) spec.position = 'sticky';
    const kids = [];
    for (let i = 0; i < branchFactor; i += 1) {
      if (i === 1) {
        kids.push(text(id % 9 === 0 ? '   ' : `item ${id}:${i} alpha beta`, { fontSize: 13 }));
      }
      kids.push(build(level + 1, idx * branchFactor + i));
    }
    const extra = {};
    if (id % 3 === 0) {
      pseudoTargets.push(id);
      extra.__pseudo = true;
    }
    const node = el(spec, kids, extra);
    node.__nodeId = id;
    if (id % 7 === 0) mutables.push(node);
    return node;
  };
  const root = el({ display: 'block', width: 900, height: 680, overflow: 'visible' }, [
    build(0, 0),
    build(0, 1),
  ]);
  root.__nodeId = 0;
  return { root, mutables, pseudoTargets };
}

function collectAllElements(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    if (n.nodeType === 1) out.push(n);
    const kids = n.children || n.childNodes || [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return out;
}

function countNodes(root) {
  const elements = collectAllElements(root);
  let texts = 0;
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object' || seen.has(n)) continue;
    seen.add(n);
    if (n.type === 'text' || n.nodeType === 3) texts += 1;
    const kids = n.children || n.childNodes || [];
    for (const k of kids) stack.push(k);
  }
  return { elements: elements.length, texts, total: seen.size };
}

function makeBaseHooks(extra = {}) {
  return {
    viewport: VP,
    measureTextRun: CHAR_MEASURE,
    getStyleRecord: (n) => (n && n.record ? n.record : null),
    getPseudoContent: (node, pseudo) => (node && node.__pseudo ? `${pseudo === '::before' ? 'B' : 'A'}:${node.__nodeId || 0}` : ''),
    getPseudoStyle: (node, pseudo) => {
      if (!node || !node.__pseudo) return null;
      return pseudo === '::before' ? { display: 'inline-block', width: 48, height: 14 } : { display: 'block', height: 12 };
    },
    ...extra,
  };
}

test('M1056 module surface and 50-frame 1,000+ node text/pseudo tree parity match baseline', async (t) => {
  t.after(cleanupBaselineFiles);
  const baseline = await loadBaselineModule();
  assert.deepEqual(Object.keys(currentModule).sort(), Object.keys(baseline).sort());
  assert.equal(currentModule.createRustLayout.length, baseline.createRustLayout.length);

  const run = (createFn) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({ layoutExports: inst.layoutExports, viewport: VP, measureTextRun: CHAR_MEASURE });
    const { root, mutables } = buildLargeTree(3, 3, 5);
    const total = countNodes(root).total;
    assert.ok(total >= 500 && total <= 2000, `tree size ${total} in 500..2000 range`);
    const snaps = [];
    for (let frame = 0; frame < 50; frame += 1) {
      for (let m = 0; m < mutables.length; m += 1) {
        if ((m + frame) % 5 !== 0) continue;
        const node = mutables[m];
        const rec = makeStyle({
          display: node.styleRecordV2 && frame % 3 === 0 ? 'flex' : 'block',
          width: 160 + ((m * 7 + frame * 3) % 90),
          height: 24 + ((m + frame) % 20),
          padding: frame % 4,
          flexDirection: frame % 2 === 0 ? 'row' : 'column',
          fontSize: 12 + (frame % 3),
        });
        node.record = rec;
        node.styleRecordV2 = rec;
      }
      const res = engine.layoutTree(root, makeBaseHooks({ textOverflow: frame % 2 === 0 ? 'ellipsis' : 'clip' }));
      snaps.push(snapshotResult(res));
    }
    const stickyOut = engine.solveStickyDisplacements ? engine.solveStickyDisplacements() : null;
    engine.dispose();
    return {
      snaps,
      stickyOut: stickyOut ? { strideU32: stickyOut.strideU32, rowCount: stickyOut.rows.length } : null,
      setTree: inst.calls.setTree,
      applyDelta: inst.calls.applyDelta,
      relayout: inst.calls.relayout,
      traceLen: inst.calls.trace.length,
      trace: inst.calls.trace,
    };
  };
  const opt = run(createRustLayout);
  const ref = run(baseline.createRustLayout);
  assert.equal(opt.setTree, ref.setTree, 'full set_tree call count unchanged');
  assert.equal(opt.applyDelta, ref.applyDelta, 'delta call count unchanged');
  assert.equal(opt.relayout, ref.relayout, 'relayout call count unchanged');
  assert.equal(opt.traceLen, ref.traceLen, 'total wasm export call count unchanged');
  assert.deepEqual(opt.trace, ref.trace, 'wasm call sequence identical to baseline');
  assert.deepEqual(opt.snaps, ref.snaps, '50 frames boxes/pseudos/sticky/stats identical to baseline');
  assert.deepEqual(opt.stickyOut, ref.stickyOut);
});

test('M1056 alternating trees A -> B -> A -> A and shared-subtree B reset seen cleanly', async (t) => {
  t.after(cleanupBaselineFiles);
  const baseline = await loadBaselineModule();

  const run = (createFn) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({ layoutExports: inst.layoutExports, viewport: VP });
    const a = buildLargeTree(1, 3, 4);
    const b = buildLargeTree(2, 3, 4);
    const sharedKid = el({ display: 'block', width: 180, height: 40 }, [text('shared child node'), text('second run')]);
    const sharedHolderB = el({ display: 'block', width: 500, height: 120 }, [sharedKid, el({ display: 'block', height: 20 }, [text('B only')])]);
    const aWithShared = el({ display: 'block', width: 700, height: 400 }, [
      a.root,
      sharedKid,
    ]);
    const snaps = [];
    const seq = [
      a.root, b.root, a.root, a.root,
      aWithShared, sharedHolderB, aWithShared,
      a.root, sharedHolderB, a.root,
    ];
    for (let i = 0; i < seq.length; i += 1) {
      snaps.push(snapshotResult(engine.layoutTree(seq[i], makeBaseHooks())));
    }
    const sticky = engine.solveStickyDisplacements(new Map([[a.root, { scrollX: 3, scrollY: 7, viewW: 900, viewH: 700 }]]));
    engine.dispose();
    return {
      snaps,
      sticky: sticky ? sticky.rows.map((r) => [r.nodeRow, r.originRow, r.dx, r.dy]) : null,
    };
  };
  const opt = run(createRustLayout);
  const ref = run(baseline.createRustLayout);
  assert.deepEqual(opt, ref, 'A -> B -> A sequence matches baseline including sticky solver row map');
  for (const idx of [2, 3, 7, 9]) {
    assert.deepEqual(opt.snaps[idx], opt.snaps[0], `tree A re-layout at step ${idx} equals first tree A layout`);
  }
  for (const idx of [6]) {
    assert.deepEqual(opt.snaps[idx], opt.snaps[4], `tree with shared child re-layout at step ${idx} equals step 4`);
  }
});

test('M1056 reentrant layoutTree from getStyleRecordV2/getPseudoStyle/measureTextRun and after inner throw match baseline', async (t) => {
  t.after(cleanupBaselineFiles);
  const baseline = await loadBaselineModule();

  const run = (createFn, innerThrows) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({ layoutExports: inst.layoutExports, viewport: VP });
    const outer = buildLargeTree(4, 3, 4);
    const inner = buildLargeTree(5, 2, 3);
    const innerBadNode = new Proxy({}, {
      get(target, prop, receiver) {
        if (prop === 'nodeType') throw new Error('inner dfs boom');
        return Reflect.get(target, prop, receiver);
      },
    });
    const innerThrowTree = { nodeType: 1, children: [innerBadNode], childNodes: [innerBadNode], record: outer.root.record, styleRecordV2: outer.root.record };
    let inInner = false;
    let innerCalls = 0;
    const nestedResults = [];
    const nestedErrors = [];
    const runNested = (tag) => {
      if (inInner || innerCalls >= 4) return;
      inInner = true;
      innerCalls += 1;
      try {
        if (innerThrows && innerCalls === 1) {
          engine.layoutTree(innerThrowTree, makeBaseHooks());
        }
        const r = engine.layoutTree(inner.root, makeBaseHooks({
          getStyleRecordV2: (n) => (n && n.styleRecordV2 ? n.styleRecordV2 : null),
        }));
        nestedResults.push({ tag, snap: snapshotResult(r) });
      } catch (err) {
        nestedErrors.push({ tag, name: err.name, message: err.message });
      } finally {
        inInner = false;
      }
    };
    const outerSnaps = [];
    for (let pass = 0; pass < 5; pass += 1) {
      innerCalls = 0;
      const res = engine.layoutTree(outer.root, makeBaseHooks({
        getStyleRecordV2: (n) => {
          if (pass % 2 === 0) runNested('v2');
          return n && n.styleRecordV2 ? n.styleRecordV2 : null;
        },
        getStyleRecord: (n) => {
          if (pass % 2 === 1) runNested('rec');
          return n && n.record ? n.record : null;
        },
        getPseudoStyle: (node, pseudo) => {
          if (pseudo === '::before') runNested('pseudo');
          if (!node || !node.__pseudo) return null;
          return { display: 'inline-block', width: 48, height: 14 };
        },
        measureTextRun: (input) => {
          if (input.text && input.text.startsWith('leaf-')) runNested('measure');
          return CHAR_MEASURE(input);
        },
      }));
      outerSnaps.push(snapshotResult(res));
    }
    const afterOuter = snapshotResult(engine.layoutTree(outer.root, makeBaseHooks()));
    engine.dispose();
    return { outerSnaps, nestedResults, nestedErrors, afterOuter };
  };
  for (const innerThrows of [false, true]) {
    const opt = run(createRustLayout, innerThrows);
    const ref = run(baseline.createRustLayout, innerThrows);
    assert.deepEqual(opt, ref, `reentrant layout (innerThrows=${innerThrows}) outer+inner results match baseline`);
    assert.ok(opt.nestedResults.length >= 5, 'nested layouts actually executed');
    if (innerThrows) assert.equal(opt.nestedErrors.length, 5, 'inner throw propagated on every pass');
    assert.deepEqual(opt.outerSnaps[4], opt.afterOuter, 'outer result unaffected by reentrancy');
  }
});

test('M1056 layoutExtrasStride WeakMap cache hits, invalidates on export swap, and matches baseline', async (t) => {
  t.after(cleanupBaselineFiles);
  const baseline = await loadBaselineModule();

  const run = (createFn, mode) => {
    const inst = makeInstrumentedExports({ enabled: true, stride: 16 });
    const engine = createFn({ layoutExports: inst.layoutExports, viewport: VP });
    const { root } = buildLargeTree(6, 2, 3);
    const snaps = [];
    for (let i = 0; i < 8; i += 1) {
      snaps.push(snapshotResult(engine.layoutTree(root, makeBaseHooks())));
    }
    const strideCallsAfterWarm = inst.calls.strideCalls;
    const setExtrasCallsAfterWarm = inst.calls.setExtras.length;

    let swappedStrideCalls = 0;
    if (mode === 'opt' || mode === 'base') {
      inst.rawExports.air_layout_layout_extras_stride_u32 = function () {
        swappedStrideCalls += 1;
        return 20;
      };
      for (let i = 0; i < 3; i += 1) {
        snaps.push(snapshotResult(engine.layoutTree(root, makeBaseHooks())));
      }
      const setExtrasAfterStride20 = inst.calls.setExtras.length;
      delete inst.rawExports.air_layout_layout_extras_stride_u32;
      delete inst.rawExports.air_layout_set_layout_extras;
      for (let i = 0; i < 2; i += 1) {
        snaps.push(snapshotResult(engine.layoutTree(root, makeBaseHooks())));
      }
      const setExtrasAfterDelete = inst.calls.setExtras.length;
      inst.rawExports.air_layout_layout_extras_stride_u32 = function () {
        swappedStrideCalls += 1;
        return 16;
      };
      inst.rawExports.air_layout_set_layout_extras = function () { return 0; };
      snaps.push(snapshotResult(engine.layoutTree(root, makeBaseHooks())));
      engine.dispose();
      return {
        snaps,
        strideCallsAfterWarm,
        setExtrasCallsAfterWarm,
        swappedStrideCalls,
        setExtrasAfterStride20,
        setExtrasAfterDelete,
      };
    }
    engine.dispose();
    return null;
  };

  const opt = run(createRustLayout, 'opt');
  const ref = run(baseline.createRustLayout, 'base');
  assert.deepEqual(opt.snaps, ref.snaps, 'extras enabled (stride 16) and disabled (stride 20 / missing) outputs match baseline');
  assert.equal(opt.strideCallsAfterWarm, 1, 'opt queries wasm extras stride once across 8 passes');
  assert.equal(ref.strideCallsAfterWarm, 8, 'baseline queries wasm extras stride every pass');
  assert.equal(opt.setExtrasCallsAfterWarm, 8, 'opt still calls air_layout_set_layout_extras every pass when enabled');
  assert.equal(ref.setExtrasCallsAfterWarm, 8, 'baseline also calls air_layout_set_layout_extras every pass');
  assert.equal(opt.swappedStrideCalls, 2, 'opt re-probes stride once after swap and once after restore');
  assert.equal(ref.swappedStrideCalls, 4, 'baseline re-probes stride on every non-cached pass');
  assert.equal(opt.setExtrasAfterStride20, opt.setExtrasCallsAfterWarm, 'stride 20 disables set_layout_extras');
  assert.equal(opt.setExtrasAfterDelete, opt.setExtrasCallsAfterWarm, 'missing extras exports keeps set_layout_extras disabled');

  const sharedApi = makeInstrumentedExports({ enabled: true, stride: 16 });
  const e1 = createRustLayout({ layoutExports: sharedApi.layoutExports, viewport: VP });
  const e2 = createRustLayout({ layoutExports: sharedApi.layoutExports, viewport: VP });
  const tree = el({ display: 'block', width: 200, height: 100 }, [text('shared api')]);
  e1.layoutTree(tree, makeBaseHooks());
  e2.layoutTree(tree, makeBaseHooks());
  assert.equal(sharedApi.calls.strideCalls, 1, 'module-level WeakMap shares stride cache across instances for same api');
  e1.dispose();
  e2.dispose();

  assert.ok(encodeStyleRecordV2({ display: 'block' }).length > 0);
});
