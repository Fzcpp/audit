// M976: layoutTreeInternal SoA/style-table typed-array staging, u32 output
// reads, and per-builder UST1 row key memoization parity against the
// pre-change module loaded from git (HEAD / audit-tower-base).
// Verifies float32 bit-level box/line/sticky equality, field-order equality,
// byte-identical UST1 side-table uploads and decoded rows/strings, identical
// air_layout_* call sequences, and in-place cross-pass mutation freshness.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { el, text, getStyleRecord, makeStyle } from './helpers.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

let baselineModulePromise = null;
function loadBaselineModule() {
  if (baselineModulePromise) return baselineModulePromise;
  baselineModulePromise = (async () => {
    let source = null;
    for (const ref of ['HEAD', '658389557c96ecadd2150ff2eafeb624d965ec60']) {
      try {
        source = execFileSync('git', ['show', `${ref}:src/air-layout/rust-layout.mjs`], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 64 * 1024 * 1024,
        });
        if (source.includes('function layoutTreeInternal(')) break;
        source = null;
      } catch (_err) { source = null; }
    }
    if (!source) return null;
    const rewritten = source.replace(/from '\.\.\/([^']+)'/g, (_m, rel) => {
      const abs = path.join(REPO_ROOT, 'src', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm976-baseline-'));
    const file = path.join(dir, 'rust-layout-baseline.mjs');
    fs.writeFileSync(file, rewritten, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return mod.createRustLayout || mod.default;
  })();
  return baselineModulePromise;
}

function makeInstrumentedExports() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  const funcs = {};
  for (const key of Object.keys(real)) {
    if (key !== 'memory' && key !== 'air_core_abi_version' && key !== 'air_core_capabilities') funcs[key] = real[key];
  }
  const calls = {
    trace: [],
    setTree: 0,
    applyDelta: 0,
    relayout: 0,
    setSideTables: 0,
    sideWords: [],
    stagedBytes: [],
  };
  const rawSetSide = real.air_layout_set_side_tables;
  funcs.air_layout_set_side_tables = (handle, ptr, len) => {
    calls.setSideTables += 1;
    const count = len >>> 0;
    const copy = new Uint32Array(count);
    if (ptr && count > 0) copy.set(new Uint32Array(real.memory.buffer, ptr, count));
    calls.sideWords.push(copy);
    return rawSetSide(handle, ptr, len);
  };
  const rawSetTree = real.air_layout_set_tree;
  funcs.air_layout_set_tree = (handle, headerPtr, parentPtr, styleIdPtr, flagsPtr, textRunIdPtr, iwPtr, ihPtr, csPtr, rsPtr, extPtr, styleTablePtr) => {
    calls.setTree += 1;
    calls.trace.push('set_tree');
    const dv = new DataView(real.memory.buffer);
    const n = dv.getUint32(headerPtr + 20, true);
    const styleCount = dv.getUint32(headerPtr + 24, true);
    const staged = {
      n,
      parent: Array.from(new Int32Array(real.memory.buffer, parentPtr, n)),
      flags: Array.from(new Uint32Array(real.memory.buffer, flagsPtr, n)),
      textRunId: Array.from(new Uint32Array(real.memory.buffer, textRunIdPtr, n)),
      iwBits: Array.from(new Uint32Array(real.memory.buffer, iwPtr, n)),
      ihBits: Array.from(new Uint32Array(real.memory.buffer, ihPtr, n)),
      cs: Array.from(new Uint16Array(real.memory.buffer, csPtr, n)),
      rs: Array.from(new Uint16Array(real.memory.buffer, rsPtr, n)),
      styles: Array.from(new Uint32Array(real.memory.buffer, styleTablePtr, styleCount * 128)),
    };
    calls.stagedBytes.push(staged);
    return rawSetTree(handle, headerPtr, parentPtr, styleIdPtr, flagsPtr, textRunIdPtr, iwPtr, ihPtr, csPtr, rsPtr, extPtr, styleTablePtr);
  };
  const rawDelta = real.air_layout_apply_delta;
  if (typeof rawDelta === 'function') {
    funcs.air_layout_apply_delta = (...args) => {
      calls.applyDelta += 1;
      calls.trace.push('apply_delta');
      return rawDelta(...args);
    };
  }
  const rawRelayout = real.air_layout_relayout;
  funcs.air_layout_relayout = (...args) => {
    calls.relayout += 1;
    calls.trace.push('relayout');
    return rawRelayout(...args);
  };
  return { exports: funcs, memory: real.memory, calls };
}

function floatBits(value) {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = value;
  return u[0] >>> 0;
}

function serializeMapEntries(map, sortByNode = false) {
  if (!map || typeof map.entries !== 'function') return null;
  const entries = [];
  for (const [k, v] of map.entries()) {
    entries.push({ nodeTag: k && k.tag ? k.tag : (k && k.text !== undefined ? `text:${k.text}` : String(k)), value: serializeValue(v) });
  }
  if (sortByNode) entries.sort((a, b) => (a.nodeTag < b.nodeTag ? -1 : a.nodeTag > b.nodeTag ? 1 : 0));
  return entries;
}

function serializeValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') {
    return { num: value, bits: floatBits(value), isNegZero: Object.is(value, -0) };
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => serializeValue(v, depth + 1));
  if (value instanceof Map) return { map: serializeMapEntries(value, true) };
  const out = { keys: Object.keys(value) };
  for (const k of out.keys) {
    if (k === 'node' || k === 'parentNode') {
      out[k] = value[k] && value[k].tag ? `tag:${value[k].tag}` : (value[k] && value[k].text !== undefined ? `text:${value[k].text}` : null);
    } else {
      out[k] = serializeValue(value[k], depth + 1);
    }
  }
  return out;
}

function snapshotResult(res, elements) {
  return {
    perElement: elements.map((node) => ({
      nodeBox: serializeValue(res.nodes.get(node) || null),
      pseudo: serializeValue(res.pseudos.get(node) || null),
      sticky: serializeValue(res.sticky && res.sticky.get ? res.sticky.get(node) || null : null),
    })),
    nodeKeysCount: res.nodes.size,
    pseudoKeysCount: res.pseudos.size,
    stickyKeysCount: res.sticky.size,
    stats: { ...res.stats },
  };
}

function wordsToBytes(wordsList) {
  return wordsList.map((words) => {
    const bytes = new Uint8Array(words.length * 4);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < words.length; i += 1) dv.setUint32(i * 4, words[i] >>> 0, true);
    return bytes;
  });
}

function buildRichFixture() {
  const sharedGrid = { gap: '5px 7px', gridTemplateColumns: '48px 1fr', gridColumnStart: 1, gridColumnEnd: 2 };
  const dupGridA = { ...sharedGrid };
  const dupGridB = { gridColumnEnd: 2, gridColumnStart: 1, gridTemplateColumns: '48px 1fr', gap: '5px 7px' };
  const tableStyle = { tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '3px 4px', captionSide: 'bottom', emptyCells: 'hide' };

  const stickyA = el({ position: 'sticky', top: 12, left: 4, marginTop: 5, marginLeft: 3, marginRight: 2, marginBottom: 1, width: 80, height: 22 }, [
    text('sticky item', { fontSize: 11 }),
  ]);
  const stickyB = el({ position: 'sticky', top: 24, right: 6, margin: 4, width: 70, height: 20 }, [
    text('sticky two', { fontSize: 10 }),
  ]);
  const scroller = el({ width: 150, height: 60, overflow: 'hidden' }, [
    el({ width: 260, height: 18 }, [text('scrolled row 1', { fontSize: 12 })]),
    el({ width: 280, height: 18 }, [text('scrolled row 2', { fontSize: 12 })]),
    el({ width: 240, height: 18 }, [text('scrolled row 3', { fontSize: 12 })]),
    el({ width: 250, height: 18 }, [text('scrolled row 4', { fontSize: 12 })]),
  ], { scrollTop: 14, scrollLeft: 9, _scrollTop: 14, _scrollLeft: 9 });
  scroller.children[1].__textOverflow = 'ellipsis';

  const gridRoot = el({ display: 'grid', width: 320, gapX: 6 }, [
    el({ width: 40, height: 20, gridColumnStart: 1 }, [text('alpha beta gamma', { fontSize: 13 })]),
    el({ width: 60, height: 24, gridColumnStart: 2 }, [text('delta', { fontSize: 12, whiteSpace: 'nowrap' })]),
    el({ width: 50, height: 22 }, [text('epsilon', { fontSize: 12 })]),
  ]);
  const gridDup1 = el({ display: 'grid', width: 200 }, [el({ width: 30, height: 16 }, [text('g1', { fontSize: 11 })])]);
  const gridDup2 = el({ display: 'grid', width: 200 }, [el({ width: 30, height: 16 }, [text('g2', { fontSize: 11 })])]);
  const table1 = el({ display: 'table', width: 240 }, [
    el({ display: 'table-cell', padding: 3, border: 1 }, [text('cell-1', { fontSize: 12 })]),
    el({ display: 'table-cell', padding: 3 }, [text('cell-2', { fontSize: 12 })]),
  ]);
  const table2 = el({ display: 'table', width: 200 }, [
    el({ display: 'table-cell', padding: 2 }, [text('cell-3', { fontSize: 12 })]),
  ]);
  const inlineWrap = el({ width: 190, padding: 4 }, [
    el({ display: 'inline', padding: 2, border: 1 }, [text('inline kbd text with wrapping', { fontSize: 11 })]),
    text(' tail text for wrapping lines inside a narrow column', { fontSize: 11, whiteSpace: 'nowrap' }),
  ]);
  const root = el({ width: 360, padding: 6 }, [
    gridRoot, gridDup1, gridDup2, table1, table2, inlineWrap, stickyA, stickyB, scroller,
    text('whitespace   collapse check', { fontSize: 12 }),
  ]);

  const elements = [];
  const visit = (n) => {
    if (!n || n.type === 'text') return;
    elements.push(n);
    for (const c of n.children || []) visit(c);
  };
  visit(root);

  const gridStyles = new Map([
    [gridRoot, sharedGrid],
    [gridDup1, dupGridA],
    [gridDup2, dupGridB],
  ]);
  return { root, elements, gridStyles, stickyA, scroller, tableStyle, table1, table2 };
}

function buildSideTables() {
  const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
  const zeroLen = len(0, 0, 0);
  return {
    textExtras: [
      {
        hasTextStroke: false, textStrokeWidth: 0, textStrokeColor: [0, 0, 0, 0],
        hasTextFillColor: false, textFillColor: [0, 0, 0, 0],
        fontVariantNumericMask: 0, fontFamilyId: 1, fontStyle: 0,
        whiteSpace: 1, wordBreak: 0, overflowWrap: 0,
        flexBasisKind: 0, flexBasisValue: 0, flexBasisPxTerm: 0,
      },
    ],
    transforms: [
      {
        matrix: [1, 0, 0, 1, 4, 2],
        originX: zeroLen, originY: zeroLen, originZ: zeroLen,
        translatePercentX: 3, translatePercentY: 5,
        translatePercentCrossX: 0, translatePercentCrossY: 0,
        perspective: zeroLen,
      },
    ],
    resources: ['a.png', 'b.png'],
    fontFamilies: ['sans-serif', 'monospace'],
  };
}

function makePair(BaselineCreate, scenario) {
  const instOpt = makeInstrumentedExports();
  const instRef = makeInstrumentedExports();
  const state = {
    sideTables: buildSideTables(),
    gapBump: 0,
    tableMode: 0,
  };
  const makeOpts = (inst) => ({
    layoutExports: { exports: inst.exports, memory: inst.memory },
    viewport: { width: 360, height: 240 },
    measureTextRun: ({ text: s, style }) => ({
      width: Array.from(String(s)).length * ((style && style.fontSize) || 12) * 0.52,
      height: ((style && style.fontSize) || 12) * 1.25,
    }),
  });
  const opt = createRustLayout(makeOpts(instOpt));
  const ref = BaselineCreate(makeOpts(instRef));
  const callOpts = () => ({
    getStyleRecord,
    viewport: { width: 360, height: 240 },
    getGridStyle: (node) => {
      const base = scenario.gridStyles.get(node);
      if (!base) return null;
      if (node === scenario.gridStyles.keys().next().value) {
        return { ...base, gap: `${5 + state.gapBump}px 7px` };
      }
      return base;
    },
    getTableStyle: (node) => {
      if (node === scenario.table1 || node === scenario.table2) {
        if (state.tableMode === 1) return 'auto';
        return scenario.tableStyle;
      }
      return undefined;
    },
    getTextOverflow: (node) => (node.__textOverflow ? node.__textOverflow : undefined),
    getStyleRecordV2SideTables: () => state.sideTables,
  });
  const runBoth = (label) => {
    instOpt.calls.sideWords = []; instRef.calls.sideWords = [];
    instOpt.calls.stagedBytes = []; instRef.calls.stagedBytes = [];
    instOpt.calls.trace = []; instRef.calls.trace = [];
    const ro = opt.layoutTree(scenario.root, callOpts());
    const rr = ref.layoutTree(scenario.root, callOpts());
    assert.deepEqual(ro.nodes.size, rr.nodes.size, `${label}: nodes map size`);
    assert.deepEqual(snapshotResult(ro, scenario.elements), snapshotResult(rr, scenario.elements), `${label}: boxes/pseudos/sticky float32-bit & field-order parity`);
    assert.deepEqual(instOpt.calls, instRef.calls, `${label}: air_layout_* call counts & staged SoA/style bytes & UST1 words parity`);
    const optBytes = wordsToBytes(instOpt.calls.sideWords);
    const refBytes = wordsToBytes(instRef.calls.sideWords);
    assert.equal(optBytes.length, refBytes.length, `${label}: side-table upload count`);
    for (let i = 0; i < optBytes.length; i += 1) {
      assert.deepEqual(Buffer.from(optBytes[i]), Buffer.from(refBytes[i]), `${label}: UST1 upload bytes[${i}]`);
      if (optBytes[i].length > 0) {
        assert.deepEqual(decodeUst1(optBytes[i]), decodeUst1(refBytes[i]), `${label}: decoded UST1 rows/strings[${i}]`);
      }
    }
    return { ro, rr, sideWords: instOpt.calls.sideWords.map((w) => w.slice()) };
  };
  return { opt, ref, state, runBoth, instOpt, instRef };
}

test('M976: layout boxes, sticky, lines and UST1 side-table bytes match baseline across passes and mutations', async (t) => {
  const BaselineCreate = await loadBaselineModule();
  if (!BaselineCreate) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const scenario = buildRichFixture();
  const pair = makePair(BaselineCreate, scenario);

  // Pass 0: cold full layout with rich side tables, sticky, scroll, pseudo hooks.
  const pass0 = pair.runBoth('cold full pass');
  assert.ok(pair.instOpt.calls.setTree >= 1, 'cold pass used full set_tree');
  assert.ok(pass0.sideWords.some((w) => w.length > 0), 'side-table stream was uploaded');

  // Pass 1: identical repeat -> exercises per-pass fresh builder (no cross-pass stale cache).
  pair.runBoth('identical repeat pass');

  // Pass 2: in-place mutation of resolver side-table rows + strings (must miss any stale row key cache).
  pair.state.sideTables.textExtras[0].textStrokeWidth = 2;
  pair.state.sideTables.textExtras[0].hasTextStroke = true;
  pair.state.sideTables.fontFamilies[1] = 'mono-"quoted"-\\u0000-x';
  pair.state.sideTables.transforms[0].translatePercentX = 7;
  pair.state.gapBump = 3;
  pair.runBoth('in-place side-table + gap mutation pass');

  // Pass 3: topology change forces full set_tree with new UST1 rows + duplicate table styles.
  scenario.root.children.push(el({ width: 44, height: 12 }, [text('extra', { fontSize: 10 })]));
  scenario.root.childNodes = scenario.root.children;
  pair.state.tableMode = 1;
  pair.runBoth('topology change + table mode change full pass');

  // Pass 4: toggle tableMode back and remove extra node to return toward cached encode shape.
  scenario.root.children.pop();
  scenario.root.childNodes = scenario.root.children;
  pair.state.tableMode = 0;
  pair.runBoth('reverted topology pass');

  pair.opt.dispose();
  pair.ref.dispose();
});

test('M976: UST1 row dedupe across forwarded (shuffled keys / undefined fields) and synthesized rows matches baseline', async (t) => {
  const BaselineCreate = await loadBaselineModule();
  if (!BaselineCreate) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  // Forwarded resolver row with shuffled insertion key order and an explicit
  // `pxTerm: undefined` key (canonical key skips undefined values), matching the
  // hook-synthesized row's canonical key exactly so ctx.rowKeys dedupes across
  // the forwarded/synthesized boundary.
  const forwarded = {
    emptyCells: 0, captionSide: 0, borderSpacingCount: 2,
    borderSpacingY: { value: 3, unit: 1, pxTerm: undefined },
    borderSpacingX: { pxTerm: undefined, value: 2, unit: 1 },
    borderCollapse: 1, tableLayout: 0,
  };
  // Unique spacing (never synthesized by hooks) so pxTerm:0 vs pxTerm:undefined
  // key difference is exercised without creating two normalized-equal rows.
  const uniqueLen = (value) => {
    const o = {};
    o.pxTerm = 0;
    o.unit = 1;
    o.value = value;
    return o;
  };
  const uniqueRow = {
    tableLayout: 1, borderCollapse: 0, captionSide: 1, emptyCells: 1,
    borderSpacingCount: 2,
    borderSpacingY: uniqueLen(88.5),
    borderSpacingX: uniqueLen(77.25),
  };
  let tablesObj = { tableStyles: [forwarded, uniqueRow], fontFamilies: ['f1', 'f2'] };

  const tablesHost = el({ width: 360 }, Array.from({ length: 120 }, (_, i) => el({ display: 'table', width: 150 }, [
    el({ display: 'table-cell', padding: 1 }, [text(`c${i}`, { fontSize: 10 })]),
  ])));
  const allTables = [];
  const collectT = (n) => { allTables.push(n); for (const c of n.children || []) collectT(c); };
  collectT(tablesHost);

  const mk = (createFn) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({
      layoutExports: { exports: inst.exports, memory: inst.memory },
      viewport: { width: 360, height: 240 },
      measureTextRun: ({ text: s }) => ({ width: String(s).length * 6, height: 15 }),
    });
    return { engine, inst };
  };
  const o = mk(createRustLayout);
  const r = mk(BaselineCreate);
  let spacing = '5px 7px';
  try {
    for (let pass = 0; pass < 4; pass += 1) {
      if (pass === 1) {
        // In-place mutation of forwarded row spacing (same object identity!):
        // forwarded becomes 4px 5px, distinct from hook groups (2px 3px and 5px 7px).
        forwarded.borderSpacingX.value = 4;
        forwarded.borderSpacingY.value = 5;
        spacing = '5px 7px';
      } else if (pass === 2) {
        // Make pxTerm explicitly present as undefined on both forwarded rows and
        // mutate uniqueRow nested length object in place.
        forwarded.borderSpacingY.pxTerm = undefined;
        uniqueRow.borderSpacingX.value = 66.125;
        spacing = '2px 3px';
      } else if (pass === 3) {
        // Drop forwarded table and make spacing match group A (2px 3px) so all hook rows collapse to 1 row.
        tablesObj = { fontFamilies: ['f1', 'f2'] };
        spacing = '2px 3px';
      }
      const opts = {
        getStyleRecord,
        viewport: { width: 360, height: 240 },
        getStyleRecordV2SideTables: () => tablesObj,
        getTableStyle: (node) => {
          const idx = allTables.indexOf(node);
          if (idx < 0 || (node.children || []).length !== 1) return undefined;
          return { tableLayout: 'auto', borderSpacing: (idx % 3 === 0) ? '2px 3px' : spacing };
        },
      };
      o.inst.calls.sideWords = [];
      r.inst.calls.sideWords = [];
      const ro = o.engine.layoutTree(tablesHost, opts);
      const rr = r.engine.layoutTree(tablesHost, opts);
      assert.deepEqual(snapshotResult(ro, allTables), snapshotResult(rr, allTables), `pass ${pass}: boxes match`);
      const ob = wordsToBytes(o.inst.calls.sideWords);
      const rb = wordsToBytes(r.inst.calls.sideWords);
      assert.equal(ob.length, rb.length, `pass ${pass}: upload count`);
      for (let i = 0; i < ob.length; i += 1) {
        assert.deepEqual(Buffer.from(ob[i]), Buffer.from(rb[i]), `pass ${pass}: UST1 bytes[${i}]`);
        if (ob[i].length > 0) {
          const decO = decodeUst1(ob[i]);
          const decR = decodeUst1(rb[i]);
          assert.deepEqual(decO.tables.tableStyles, decR.tables.tableStyles, `pass ${pass}: deduplicated tableStyles rows`);
          const expectedCount = pass === 3 ? 1 : 3;
          assert.equal(decO.tables.tableStyles.length, expectedCount, `pass ${pass}: tableStyles deduplicated count`);
        }
      }
    }
  } finally {
    o.engine.dispose();
    r.engine.dispose();
  }
});
