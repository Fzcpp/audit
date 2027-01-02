// M1013: layoutTree entry wrapper + layoutTreeInternal option/style-prep and
// output-snapshot local optimization parity against the pre-change module at a
// fixed commit sha. Uses real audit_core.wasm and compares boxes, lines, line
// non-enumerable `text` descriptors, pseudos, sticky bands, result field order,
// input record immutability, sticky solver facade, and the full wasm call trace.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as currentModule from '../../src/air-layout/rust-layout.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { el, text, makeStyle } from './helpers.mjs';

const BASELINE_SHA = '65d40bef66d6d83342a0b7802ee880ed1faf9028';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const VP = { width: 480, height: 360 };
const CHAR_MEASURE = (input) => ({
  width: Array.from(input.text).length * 8,
  height: input.style && Number.isFinite(input.style.fontSize) ? input.style.fontSize * 1.2 : 19.2,
});

let baselineModulePromise = null;
function loadBaselineModule() {
  if (baselineModulePromise) return baselineModulePromise;
  baselineModulePromise = (async () => {
    const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/rust-layout.mjs`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    if (!source.includes('function layoutTree(') || !source.includes('function layoutTreeInternal(')) {
      throw new Error(`baseline ${BASELINE_SHA} missing layoutTree`);
    }
    const rewritten = source.replace(/from\s+['"]\.\.\/([^']+)['"]/g, (_m, rel) => {
      const abs = path.join(REPO_ROOT, 'src', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1013-baseline-'));
    const file = path.join(dir, 'rust-layout-baseline.mjs');
    fs.writeFileSync(file, rewritten, 'utf8');
    return import(pathToFileURL(file).href);
  })();
  return baselineModulePromise;
}

function makeInstrumentedExports() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  const exportsProxy = {};
  for (const key of Object.keys(real)) exportsProxy[key] = real[key];
  const calls = { trace: [], buffers: [] };
  for (const name of Object.keys(real)) {
    if (!name.startsWith('air_layout_') || typeof real[name] !== 'function') continue;
    const raw = real[name];
    exportsProxy[name] = (...args) => {
      calls.trace.push([name, args.length]);
      if (name === 'air_layout_set_tree' && args.length >= 12) {
        const dv = new DataView(real.memory.buffer);
        const n = dv.getUint32(args[1] + 20, true);
        const styleCount = dv.getUint32(args[1] + 24, true);
        calls.buffers.push([
          name,
          Array.from(new Uint32Array(real.memory.buffer, args[1], 16)),
          Array.from(new Int32Array(real.memory.buffer, args[2], n)),
          Array.from(new Uint32Array(real.memory.buffer, args[3], n)),
          Array.from(new Uint32Array(real.memory.buffer, args[4], n)),
          Array.from(new Uint32Array(real.memory.buffer, args[5], n)),
          Array.from(new Uint32Array(real.memory.buffer, args[11], styleCount * 128)),
        ]);
      } else if (name === 'air_layout_set_side_tables' || name === 'air_layout_set_pseudo_specs') {
        const len = name === 'air_layout_set_side_tables' ? (args[2] >>> 0) : (args[2] >>> 0) * 8;
        const words = len > 0 ? Array.from(new Uint32Array(real.memory.buffer, args[1], len)) : [];
        calls.buffers.push([name, len, words]);
      } else if (name === 'air_layout_stage_text_run') {
        const words = Array.from(new Uint32Array(real.memory.buffer, args[1], 18));
        calls.buffers.push([name, words]);
      }
      const ret = raw(...args);
      if (name === 'air_layout_relayout' || name === 'air_layout_apply_delta') {
        const dv = new DataView(real.memory.buffer);
        const outCount = real.air_layout_output_count(ret === 0 || ret !== undefined ? args[0] : 0) >>> 0;
        const outPtr = real.air_layout_output_ptr(args[0]) >>> 0;
        const outStride = real.air_layout_output_stride();
        const outWords = outCount > 0 && outPtr !== 0
          ? Array.from(new Uint32Array(real.memory.buffer, outPtr, Math.floor(outCount * outStride / 4)))
          : [];
        const lineCount = real.air_layout_lines_count(args[0]) >>> 0;
        const linesPtr = real.air_layout_lines_ptr(args[0]) >>> 0;
        const lineStride = real.air_layout_lines_stride();
        const lineWords = lineCount > 0 && linesPtr !== 0
          ? Array.from(new Uint32Array(real.memory.buffer, linesPtr, Math.floor(lineCount * lineStride / 4)))
          : [];
        calls.buffers.push(['out', outWords, lineWords, dv.byteLength]);
      }
      return ret;
    };
  }
  return { layoutExports: { exports: exportsProxy, memory: real.memory }, calls };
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
    keys: Object.keys(line),
    x: line.x,
    y: line.y,
    w: line.w,
    h: line.h,
    text: desc ? desc.value : undefined,
    textDesc: desc ? [desc.enumerable, desc.writable, desc.configurable] : null,
    ownProps: Object.getOwnPropertyNames(line),
  };
}

function snapshotBox(box, labels) {
  if (!box) return box;
  return {
    keys: Object.keys(box),
    ownProps: Object.getOwnPropertyNames(box),
    x: box.x, y: box.y, w: box.w, h: box.h,
    contentX: box.contentX, contentY: box.contentY, contentW: box.contentW, contentH: box.contentH,
    clipRect: box.clipRect,
    scrollWidth: box.scrollWidth,
    ellipsis: box.ellipsis,
    ellipsisText: box.ellipsisText,
    resolvedTransform: box.resolvedTransform,
    lines: Array.isArray(box.lines) ? box.lines.map(snapshotLine) : box.lines,
    nodeLabel: box.node !== undefined ? labelOf(box.node, labels) : undefined,
  };
}

function snapshotStickyMeta(meta, labels) {
  if (!meta) return meta;
  return {
    keys: Object.keys(meta),
    node: labelOf(meta.node, labels),
    parentNode: labelOf(meta.parentNode, labels),
    box: meta.box,
    marginBox: meta.marginBox,
    margins: meta.margins,
    marginsDeclared: meta.marginsDeclared,
    insets: meta.insets,
    cbContentBox: meta.cbContentBox,
    insetCbBox: meta.insetCbBox,
    paddingBox: meta.paddingBox,
    recordRange: meta.recordRange,
    flags: meta.flags,
  };
}

function snapshotResult(res) {
  const labels = new Map();
  const nodes = [];
  for (const [node, box] of res.nodes) nodes.push([labelOf(node, labels), snapshotBox(box, labels)]);
  const pseudos = [];
  for (const [node, byPseudo] of res.pseudos) {
    pseudos.push([labelOf(node, labels), Array.from(byPseudo.entries()).map(([name, box]) => [name, snapshotBox(box, labels)])]);
  }
  const sticky = [];
  for (const [node, meta] of res.sticky) sticky.push([labelOf(node, labels), snapshotStickyMeta(meta, labels)]);
  const symbols = Object.getOwnPropertySymbols(res.sticky);
  return {
    keys: Object.keys(res),
    ownProps: Object.getOwnPropertyNames(res),
    source: res.source,
    statsKeys: Object.keys(res.stats),
    stats: { ...res.stats },
    nodes,
    pseudos,
    sticky,
    stickySymbols: symbols.length,
    segmentIds: res.segmentIds,
    labels: Array.from(labels.values()),
  };
}

function recordWordsOf(node) {
  const rec = node && (node.styleRecordV2 || node.record);
  if (!rec) return null;
  if (rec instanceof Uint32Array) return Array.from(rec);
  if (rec.u32) return Array.from(rec.u32);
  return null;
}

function snapshotTreeRecords(root) {
  const out = [];
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object' || seen.has(n)) continue;
    seen.add(n);
    out.push(recordWordsOf(n));
    const kids = n.children || n.childNodes || [];
    for (const k of kids) stack.push(k);
  }
  return out;
}

function buildRichTree() {
  const nowrapRec = makeStyle({ display: 'block', width: 300, whiteSpace: 'nowrap', overflow: 'hidden' });
  const kids = [
    el({ display: 'block', width: 200, height: 40, padding: 4, border: 2, overflow: 'hidden' }, [
      text('Hello world this is a wrapping text run with 多字节 and \u{1F600} emoji characters'),
      el({ display: 'inline', padding: 3, border: 1 }, [
        text('inline span text'),
        text('  '),
        el({ display: 'inline-block', width: 40, height: 20 }, [text('kbd')]),
      ]),
      el({ display: 'none', width: 50 }, [text('hidden child text')]),
    ]),
    (() => {
      const n = el({ display: 'block', width: 120, whiteSpace: 'nowrap', overflow: 'hidden' }, [
        text('overflowing nowrap content that needs ellipsis truncation', { whiteSpace: 'nowrap' }),
      ]);
      n.children[0].styleRecordV2 = nowrapRec;
      n.children[0].record = nowrapRec;
      return n;
    })(),
    el({ display: 'flex', flexDirection: 'row', width: 260, gapX: 5, height: 60 }, [
      el({ display: 'block', flexGrow: 1, height: 30 }, [], { record: encodeStyleRecordV2({ display: 'block', flexGrow: 1, height: { value: 30, unit: 'px' }, marginLeft: 'auto', marginRight: 'auto', marginTop: 'auto', marginBottom: 'auto' }) }),
      el({ display: 'block', width: 60, height: 40, position: 'sticky' }, [text('sticky item')]),
      el({ display: 'inline-block', width: 50, height: 25 }, [], { record: encodeStyleRecordV2({ display: 'inline-block', width: { value: 50, unit: 'px' }, height: { value: 25, unit: 'px' }, verticalAlign: 'middle' }) }),
    ], { record: encodeStyleRecordV2({ display: 'flex', flexDirection: 'row', width: { value: 260, unit: 'px' }, columnGap: { value: 5, unit: 'px' }, height: { value: 60, unit: 'px' }, verticalAlign: 'sub' }) }),
    (() => {
      const rec = encodeStyleRecordV2({
        display: 'block',
        width: { value: 80, unit: 'percent' },
        height: { value: 40, unit: 'px' },
        paddingLeft: { value: 1, unit: 'rem' },
        paddingTop: { value: 1, unit: 'rem' },
        marginLeft: { value: 2, unit: 'rem' },
      });
      return el({ width: 200 }, [text('rem width child')], { record: rec, styleRecordV2: rec });
    })(),
    (() => {
      const rec = encodeStyleRecordV2({
        display: 'block',
        width: { value: 40, unit: 'vw' },
        height: { value: 30, unit: 'px' },
        position: 'relative',
        top: { value: 1, unit: 'vh' },
      });
      return el({ width: 200 }, [], { record: rec, styleRecordV2: rec });
    })(),
    el({ display: 'grid', width: 200, height: 80, gapX: 4, gapY: 4 }, [
      el({ display: 'block', width: 30, height: 20 }, []),
      el({ display: 'block', width: 30, height: 20 }, []),
    ]),
    el({ display: 'block', width: 220, height: 90, overflow: 'hidden' }, [
      el({ display: 'block', height: 200 }, [text('tall content inside scroller')]),
      el({ display: 'block', height: 30, position: 'sticky', top: 5 }, [text('sticky inside scroller')]),
    ]),
    el({ display: 'block', width: 100, height: 20 }, [], { scrollLeft: 7, scrollTop: 11 }),
  ];
  const root = el({ display: 'block', width: 460, height: 340, overflow: 'visible' }, kids);
  const scroller = kids[kids.length - 2];
  scroller.scrollTop = 15;
  scroller.scrollLeft = 3;
  return { root, scroller, allNodes: [root, ...kids] };
}

function makeHooks(extra = {}) {
  const pseudoTexts = new Map();
  return {
    viewport: VP,
    measureTextRun: CHAR_MEASURE,
    getStyleRecord: (n) => (n && n.record ? n.record : null),
    getStyleRecordV2SideTables: () => ({
      transforms: [
        {
          matrix: [1, 0, 0, 1, 0, 0],
          originX: { value: 0, unit: 1 }, originY: { value: 0, unit: 1 }, originZ: { value: 0, unit: 1 },
          translatePercentX: 10, translatePercentY: 5, translatePercentCrossX: 0, translatePercentCrossY: 0,
          perspective: { value: 0, unit: 1 },
        },
      ],
    }),
    getPseudoContent: (node, pseudo) => {
      const tag = pseudo === '::before' ? 'B:' : 'A:';
      const key = `${pseudo}:${node && node.tag ? node.tag : 'x'}`;
      if (!pseudoTexts.has(key)) pseudoTexts.set(key, tag + 'pseudo text content');
      return pseudoTexts.get(key);
    },
    getPseudoStyle: (node, pseudo) => (pseudo === '::before'
      ? { display: 'inline-block', width: 70, height: 18 }
      : { display: 'block', height: 16 }),
    ...extra,
  };
}

async function runScenario(createFn, mode) {
  const inst = makeInstrumentedExports();
  const engine = createFn({
    layoutExports: inst.layoutExports,
    viewport: VP,
    measureTextRun: CHAR_MEASURE,
    getStyleRecord: (n) => (n && n.record ? n.record : null),
  });
  const { root, scroller } = buildRichTree();
  const snapshots = [];
  const passOpts = [
    makeHooks({
      textOverflow: 'ellipsis',
      getMathLengthDecomps: (node) => {
        if (!node || node.__noMath || !node.styleRecordV2) return undefined;
        const words = node.styleRecordV2;
        return words[10] === 0 ? { width: { kind: 'calc', terms: [{ value: 50, unit: 'percent' }, { value: 10, unit: 'px' }] } } : undefined;
      },
    }),
    makeHooks({ textOverflow: 'clip' }),
    makeHooks({ textOverflow: { textOverflow: 'ellipsis' }, rootFontSize: 20 }),
    { viewport: { width: 400, height: 300, scrollX: 5, scrollY: 12, dpr: 2 }, measureTextRun: CHAR_MEASURE },
  ];
  for (let i = 0; i < passOpts.length; i += 1) {
    const before = snapshotTreeRecords(root);
    const res = engine.layoutTree(root, passOpts[i]);
    const after = snapshotTreeRecords(root);
    assert.deepEqual(after, before, `mode ${mode} pass ${i} must not mutate caller record words`);
    const snap = snapshotResult(res);
    snapshots.push(snap);
    const stickySymbols = Object.getOwnPropertySymbols(res.sticky);
    if (stickySymbols.length > 0) {
      const solver = res.sticky[stickySymbols[0]];
      snapshots[snapshots.length - 1].solverShape = solver
        ? [solver.available, solver.strideU32, Object.isFrozen(solver)]
        : null;
      if (solver && mode !== 'throw') {
        snapshots[snapshots.length - 1].solverOut = (() => {
          try {
            const solved = engine.solveStickyDisplacements();
            return solved ? { strideU32: solved.strideU32, rowsLen: solved.rows.length, keys: Object.keys(solved) } : null;
          } catch (err) {
            return { err: err.code || err.message };
          }
        })();
      }
    }
    if (i === 0 && res.nodes.size > 0) {
      const firstBox = res.nodes.values().next().value;
      firstBox.x = 99999;
      firstBox.clipRect = [1, 2, 3, 4];
      if (firstBox.lines[0]) firstBox.lines[0].x = 88888;
    }
    scroller.scrollTop = 15 + i * 3;
  }

  root.children[0].children.push(text('   '));
  root.children[0].children.push(text('   '));
  const mutRes = engine.layoutTree(root, makeHooks({ getVerticalAlign: () => 'super' }));
  snapshots.push(snapshotResult(mutRes));

  engine.dispose();
  let disposedErr = null;
  try {
    engine.layoutTree(root, makeHooks());
  } catch (err) {
    disposedErr = { name: err.name, code: err.code, message: err.message };
  }
  return { snapshots, calls: inst.calls, disposedErr };
}

test('M1013 module exports and layoutTree result contract match baseline SHA', async () => {
  const baseline = await loadBaselineModule();
  assert.equal(currentModule.createRustLayout.length, baseline.createRustLayout.length);
  assert.deepEqual(Object.keys(currentModule).sort(), Object.keys(baseline).sort());
  assert.equal(currentModule.default, createRustLayout);

  const opt = await runScenario(createRustLayout, 'opt');
  const ref = await runScenario(baseline.createRustLayout, 'base');
  assert.deepEqual(opt.snapshots, ref.snapshots, 'all layout passes boxes/lines/pseudos/sticky/field order match baseline');
  assert.deepEqual(opt.calls, ref.calls, 'all wasm call names/arity/input/output bytes match baseline');
  assert.deepEqual(opt.disposedErr, ref.disposedErr, 'disposed error contract matches baseline');
});

test('M1013 layoutTree errors, non-object options, and getter-based hooks match baseline', async () => {
  const baseline = await loadBaselineModule();
  for (const badRoot of [null, undefined, 0, 'x']) {
    const outcomes = [];
    for (const createFn of [createRustLayout, baseline.createRustLayout]) {
      const inst = makeInstrumentedExports();
      const engine = createFn({ layoutExports: inst.layoutExports, viewport: VP });
      let err = null;
      try { engine.layoutTree(badRoot, {}); } catch (e) { err = { name: e.name, code: e.code || null, message: e.message }; }
      outcomes.push(err);
      engine.dispose();
    }
    assert.deepEqual(outcomes[0], outcomes[1], `bad root ${String(badRoot)} error matches`);
  }

  const optionShapes = [
    undefined,
    null,
    {},
    { viewport: { width: 320, height: 200 } },
    { get viewport() { return { width: 300, height: 180, scrollTop: 4 }; }, textOverflow: 1 },
    { viewport: VP, get textOverflow() { return 'ellipsis'; }, rootFontSize: 18 },
  ];
  const runShape = (createFn, co, root) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({
      layoutExports: inst.layoutExports,
      viewport: VP,
      measureTextRun: CHAR_MEASURE,
      getStyleRecord: (n) => (n && n.record ? n.record : null),
    });
    let res = null;
    let err = null;
    try {
      const r = engine.layoutTree(root, co);
      res = snapshotResult(r);
    } catch (e) {
      err = { name: e.name, code: e.code || null, message: e.message };
    }
    engine.dispose();
    return { res, err, calls: inst.calls };
  };
  for (let i = 0; i < optionShapes.length; i += 1) {
    const { root } = buildRichTree();
    const a = runShape(createRustLayout, optionShapes[i], root);
    const b = runShape(baseline.createRustLayout, optionShapes[i], root);
    assert.deepEqual(a, b, `option shape ${i} matches baseline`);
  }
});

test('M1013 side-record array inputs and emoji/line-ellipsis descriptors match baseline', async () => {
  const baseline = await loadBaselineModule();
  const rec = encodeStyleRecordV2({
    display: 'block', width: { value: 70, unit: 'px' }, whiteSpace: 'nowrap', overflowX: 'hidden', overflowY: 'hidden',
  });
  const build = () => el({ width: 100, overflow: 'hidden' }, [
    el({ __record: rec }, [text('abcdef\u{1F600}ghijkl\u{1F680}mnopqr\u4E2D\u6587stuvwxyz')]),
    el({ __record: rec }, [text('  leading and trailing spaces  \u{1F600}  ')]),
  ], {
    getStyleRecordV2SideTables: () => ({ textOverflows: [{ mode: 'ellipsis' }] }),
  });

  const run = (createFn) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({ layoutExports: inst.layoutExports, viewport: VP, measureTextRun: CHAR_MEASURE });
    const root = build();
    root.children[0].children[0].styleRecordV2 = rec;
    root.children[0].children[0].record = rec;
    root.children[1].children[0].styleRecordV2 = rec;
    root.children[1].children[0].record = rec;
    const results = [];
    for (const to of ['ellipsis', 'clip', undefined, { textOverflow: 'ellipsis' }, { value: 'ellipsis' }]) {
      const r = engine.layoutTree(root, {
        viewport: VP,
        measureTextRun: CHAR_MEASURE,
        textOverflow: to,
        getStyleRecord: (n) => (n && n.record ? n.record : null),
      });
      results.push(snapshotResult(r));
    }
    engine.dispose();
    return { results, calls: inst.calls };
  };
  const a = run(createRustLayout);
  const b = run(baseline.createRustLayout);
  assert.deepEqual(a.results, b.results);
  assert.deepEqual(a.calls, b.calls);
});
