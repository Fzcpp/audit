import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as currentModule from '../../src/air-layout/rust-layout.mjs';
import { decodeUst1, UST1_GRID_LINE_AUTO, UST1_GRID_LINE_INTEGER } from '../../src/air-contracts/ust1-codec.mjs';
import { el, text, getStyleRecord } from './helpers.mjs';

const BASELINE_SHA = '5f6972d8f244ebde413efeb047f36e322f3a577c';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const VP = { width: 420, height: 300 };
const APPEND_EXPORTS = '\nexport {\n  ust1RowKey as __ust1RowKey,\n  ust1RowKeyWithFields as __ust1RowKeyWithFields,\n  ust1SortedOwnKeys as __ust1SortedOwnKeys,\n};\n';

function rewriteImports(source) {
  return source
    .replace(/\r\n?/g, '\n')
    .replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
}

async function loadKeyedModule(source, tag) {
  const outDir = path.join(REPO_ROOT, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(outDir, `m1035-${tag}-`));
  try {
    const file = path.join(dir, 'rust-layout-keyed.mjs');
    fs.writeFileSync(file, rewriteImports(source) + APPEND_EXPORTS, 'utf8');
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let baselinePromise = null;
function loadBaselineKeyed() {
  if (!baselinePromise) {
    baselinePromise = (async () => {
      const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/rust-layout.mjs`], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      });
      return loadKeyedModule(source, 'base');
    })();
  }
  return baselinePromise;
}

let currentKeyedPromise = null;
function loadCurrentKeyed() {
  if (!currentKeyedPromise) {
    currentKeyedPromise = loadKeyedModule(
      fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/rust-layout.mjs'), 'utf8'),
      'cur',
    );
  }
  return currentKeyedPromise;
}

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeInstrumentedExports() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  const exportsProxy = {};
  for (const key of Object.keys(real)) {
    if (key !== 'memory') exportsProxy[key] = real[key];
  }
  const sideUploads = [];
  const rawSetSide = real.air_layout_set_side_tables;
  exportsProxy.air_layout_set_side_tables = (handle, ptr, len) => {
    const count = len >>> 0;
    const words = count > 0 ? Array.from(new Uint32Array(real.memory.buffer, ptr, count)) : [];
    sideUploads.push(words);
    return rawSetSide(handle, ptr, len);
  };
  return { layoutExports: { exports: exportsProxy, memory: real.memory }, sideUploads };
}

function collectTreeNodes(root) {
  const out = [];
  const walk = (n) => {
    if (!n || n.type === 'text') return;
    out.push(n);
    for (const c of n.children || []) walk(c);
  };
  walk(root);
  return out;
}

function summarizeBoxes(result, elements) {
  return elements.map((node) => {
    const b = result.nodes.get(node);
    return b ? [b.x, b.y, b.w, b.h, b.contentX, b.contentY, b.contentW, b.contentH, b.ellipsis === true] : null;
  });
}

function measureTextRun({ text: s, style }) {
  return {
    width: Array.from(String(s)).length * ((style && style.fontSize) || 12) * 0.5,
    height: ((style && style.fontSize) || 12) * 1.2,
  };
}

function autoTrack() {
  return { kind: 1, unit: 0, value: 0, countKind: 0, count: 0, tracks: [], nameIds: [] };
}

function lengthTrack(value) {
  return { kind: 2, unit: 1, value, countKind: 0, count: 0, tracks: [], nameIds: [] };
}

function autoLine() {
  return { kind: UST1_GRID_LINE_AUTO, value: 0, name: 0 };
}

function decodeWords(words) {
  const u32 = new Uint32Array(words);
  return decodeUst1(new Uint8Array(u32.buffer));
}

function buildPhaseGridRow(phase) {
  const value = 18 + (phase % 13) * 6.5;
  return {
    axis: 1,
    tracks: [lengthTrack(value), autoTrack()],
    columnTracks: [],
    rowTracks: [],
    autoFlow: phase % 3 === 0 ? 1 : 0,
    columnStart: { kind: UST1_GRID_LINE_INTEGER, value: 1 + (phase % 4), name: 0 },
    flags: 1,
  };
}

function buildPhaseTableRow(phase) {
  const val = phase % 6 === 0 ? -0 : (phase % 5) * 0.5 + 1.5;
  return {
    tableLayout: 1 + (phase % 2),
    borderCollapse: phase % 3 === 0 ? 2 : 1,
    borderSpacingX: { value: val, unit: 1 },
    borderSpacingY: { value: 0, unit: 0 },
    borderSpacingCount: 1,
    captionSide: 1 + (phase % 4),
    emptyCells: 1 + (phase % 2),
  };
}

test('exports and baseline oracle stay clean (no eval / frozen sha)', async () => {
  assert.deepEqual(Object.keys(currentModule).sort(), [
    'clearDefaultLayoutWasmExports',
    'createRustLayout',
    'default',
    'hasDefaultLayoutWasmSource',
    'lookupPseudoBox',
    'RustLayoutError',
    'RUST_LAYOUT_ENGINE_NAME',
    'RUST_LAYOUT_SOURCE',
    'setDefaultLayoutWasmExports',
    'setDefaultLayoutWasmSource',
  ].sort());
  const curSource = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/rust-layout.mjs'), 'utf8');
  assert.doesNotMatch(curSource, /^\s*import\s[^;]*\bnode:/m, 'rust-layout.mjs has zero node: imports');
  assert.ok(curSource.includes('function ust1RowKey('));
  assert.ok(curSource.includes('function ust1RowKeyWithFields('));
  const base = await loadBaselineKeyed();
  const cur = await loadCurrentKeyed();
  assert.equal(typeof base.__ust1RowKey, 'function');
  assert.equal(typeof cur.__ust1RowKey, 'function');
  assert.notEqual(cur.__ust1RowKey, base.__ust1RowKey);
});

test('ust1RowKey and ust1RowKeyWithFields match pinned baseline character-for-character', async () => {
  const base = await loadBaselineKeyed();
  const cur = await loadCurrentKeyed();

  const specialKeyObj = {};
  specialKeyObj['a"b'] = 1;
  specialKeyObj['k:1,"x"'] = 'colon,comma"quote';
  specialKeyObj['\\\n\t\r\b\f\u0000\u001f'] = -0;
  specialKeyObj['😀\u2028\u2029中é' + 'e\u0301'] = true;
  specialKeyObj['10'] = 'ten';
  specialKeyObj['2'] = 'two';
  specialKeyObj['0'] = false;
  specialKeyObj.undefinedSkip = undefined;
  specialKeyObj.nested = { z: [1, , 3, ,], a: { b: 1.5, a: null } };

  const sparse = [];
  sparse.length = 5;
  sparse[0] = 1;
  sparse[3] = undefined;
  sparse[4] = 'tail';

  const values = [
    null, undefined, true, false, 0, -0, 1, -1, 1.5, -2.75, 1e21, -1e21, 1e-7,
    NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, Number.MIN_VALUE, 2 ** 32,
    '', 's', 'n', 't', 'f', 'u', '#0', 's"x"', 'a,b:c{d}[e]', 'quote"slash\\newline\n',
    Symbol('sym'), () => 'fn',
    [1, , 3], sparse, [, ,], [], [0, -0, undefined, null, NaN, Infinity, -Infinity, true, false, 'x'],
    [[1, , 3], { b: 2, a: 1 }, , [undefined]],
    { b: 2, a: 1 }, { a: 1, b: 2 }, { z: 1, a: undefined, m: undefined }, { z: 1 },
    { '10': 1, '2': 2, a: 3, A: 4, 'é': 5, '中': 6 },
    specialKeyObj,
    new Date(0), new Map([['a', 1]]), /abc/g,
    (() => { const a = [1, 2]; a.extra = 'ignored'; return a; })(),
    (() => { const o = Object.create(null); o.b = [1, , 3]; o.a = -0; return o; })(),
  ];

  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    assert.equal(typeof cur.__ust1RowKey(v), 'string');
    assert.equal(cur.__ust1RowKey(v), base.__ust1RowKey(v), `ust1RowKey mismatch at index ${i}`);
  }

  assert.equal(cur.__ust1RowKey(-0), '#0');
  assert.equal(cur.__ust1RowKey(NaN), '#NaN');
  assert.equal(cur.__ust1RowKey(Infinity), '#Infinity');
  assert.equal(cur.__ust1RowKey([1, , 3]), '[#1,,#3]');
  assert.equal(cur.__ust1RowKey(sparse), '[#1,,,n,s"tail"]');
  assert.equal(cur.__ust1RowKey({ b: 1, a: undefined, c: true }), '{"b":#1,"c":t}');
  assert.equal(cur.__ust1RowKey(Symbol('x')), 'u');

  const fieldRow = {
    z: [1, , { q: 'x"y', p: undefined }],
    a: -0,
    m: undefined,
    'k"1': { b: 2, a: 1 },
    n: 1e21,
    empty: {},
    arr: [],
    nil: null,
  };
  const keyLists = [
    ['z', 'a', 'm', 'k"1', 'n', 'empty', 'arr', 'nil'],
    ['z', 'k"1', 'a', 'missing', 'm'],
    ['k"1', 'k"1', 'a'],
    [],
    ['missing1', 'missing2'],
  ];
  for (const keys of keyLists) {
    assert.equal(cur.__ust1RowKeyWithFields(fieldRow, keys), base.__ust1RowKeyWithFields(fieldRow, keys));
  }
  const unsorted = ['z', 'a', 'n'];
  const withFieldsUnsorted = cur.__ust1RowKeyWithFields(fieldRow, unsorted);
  assert.equal(withFieldsUnsorted, base.__ust1RowKeyWithFields(fieldRow, unsorted));
  assert.notEqual(withFieldsUnsorted, cur.__ust1RowKey(fieldRow));
  assert.deepEqual(cur.__ust1SortedOwnKeys(fieldRow), base.__ust1SortedOwnKeys(fieldRow));
  assert.equal(cur.__ust1RowKeyWithFields(fieldRow, cur.__ust1SortedOwnKeys(fieldRow)), cur.__ust1RowKey(fieldRow));

  for (const v of values.slice(0, 24)) {
    const partsA = ['prefix|'];
    const partsB = ['prefix|'];
    assert.equal(cur.__ust1RowKey(v, partsA, 3), base.__ust1RowKey(v, partsB, 3));
    assert.deepEqual(partsA, partsB);
  }
});

test('direct serialization returns fresh strings across 600 random mutations', async () => {
  const base = await loadBaselineKeyed();
  const cur = await loadCurrentKeyed();
  const rand = makePrng(0x1035abcd);
  const pool = [0, -0, 1, -1, 1.5, 1e21, NaN, Infinity, -Infinity, true, false, null, undefined, 'x', 'a"b', '中', [1, , 3]];

  const randomValue = (depth) => {
    const r = rand();
    if (depth < 3 && r < 0.22) {
      const arr = [];
      const len = Math.floor(rand() * 5);
      for (let i = 0; i < len; i += 1) {
        if (rand() < 0.3) continue;
        arr[i] = randomValue(depth + 1);
      }
      arr.length = len;
      return arr;
    }
    if (depth < 3 && r < 0.45) {
      const obj = {};
      const names = ['b', 'a', '10', '2', 'k"q', 'z', 'm', 'é'];
      for (let i = 0; i < 2 + Math.floor(rand() * 5); i += 1) {
        obj[names[Math.floor(rand() * names.length)]] = randomValue(depth + 1);
      }
      return obj;
    }
    return pool[Math.floor(rand() * pool.length)];
  };

  const row = { b: 1, a: [1, , 3], nested: { x: 1, y: 'a' } };
  const keys = ['b', 'a', 'nested', 'extra', '0', '10', '2'];
  const seenRootKeys = new Set();
  for (let step = 0; step < 600; step += 1) {
    const mode = step % 6;
    if (mode === 0) {
      row.b = randomValue(1);
    } else if (mode === 1) {
      row.a = randomValue(1);
    } else if (mode === 2) {
      row.nested = randomValue(0);
    } else if (mode === 3) {
      const k = keys[Math.floor(rand() * keys.length)];
      if (rand() < 0.4) delete row[k];
      else row[k] = randomValue(1);
    } else if (mode === 4 && Array.isArray(row.a) && row.a.length > 0) {
      const idx = Math.floor(rand() * row.a.length);
      if (rand() < 0.5) delete row.a[idx];
      else row.a[idx] = randomValue(2);
    } else {
      row[`dyn${step % 7}`] = rand() < 0.5 ? undefined : randomValue(1);
    }
    const optRoot = cur.__ust1RowKey(row);
    assert.equal(optRoot, base.__ust1RowKey(row), `step ${step} root key diverged from baseline`);
    assert.equal(cur.__ust1RowKeyWithFields(row, keys), base.__ust1RowKeyWithFields(row, keys), `step ${step} withFields key diverged`);
    seenRootKeys.add(optRoot);
  }
  assert.ok(seenRootKeys.size > 300, `expected live re-serialization across mutations, saw ${seenRootKeys.size} distinct keys`);
});

test('public layoutTree UST1 words, deduplicated row counts, and boxes match baseline', async () => {
  const base = await loadBaselineKeyed();
  const cur = await loadCurrentKeyed();
  const makeBaseline = base.createRustLayout || base.default;

  const makeEnginePair = (gridHookFn) => {
    const mk = (createFn) => {
      const inst = makeInstrumentedExports();
      const engine = createFn({ layoutExports: inst.layoutExports, viewport: VP, measureTextRun });
      return { engine, inst };
    };
    const opt = mk(cur.createRustLayout);
    const ref = mk(makeBaseline);
    const gridA = el({ display: 'grid', width: 240 }, [el({ width: 30, height: 16 })]);
    const gridB = el({ display: 'grid', width: 240 }, [el({ width: 30, height: 16 })]);
    const root = el({ width: 300, padding: 4 }, [gridA, gridB]);
    const elements = collectTreeNodes(root);
    const runPass = (phase, sideTables) => {
      const out = {};
      for (const [name, arm] of [['opt', opt], ['ref', ref]]) {
        arm.inst.sideUploads.length = 0;
        const res = arm.engine.layoutTree(root, {
          getStyleRecord,
          viewport: VP,
          getStyleRecordV2SideTables: () => sideTables,
          getGridStyle: (node) => (gridHookFn ? gridHookFn(node, { gridA, gridB }, phase) : null),
        });
        out[name] = {
          side: arm.inst.sideUploads.map((w) => Array.from(w)),
          boxes: summarizeBoxes(res, elements),
        };
      }
      assert.deepEqual(out.opt.side, out.ref.side, `phase ${phase}: uploaded UST1 words must match baseline`);
      assert.deepEqual(out.opt.boxes, out.ref.boxes, `phase ${phase}: layout boxes must match baseline`);
      return out.opt.side;
    };
    return { runPass };
  };

  // Case A: resolver-only gridTracks / tableStyles rows mutated each pass.
  {
    const { runPass } = makeEnginePair(null);
    const fixedSecondTable = buildPhaseTableRow(5);
    fixedSecondTable.borderSpacingX = { value: 77, unit: 1 };
    const table = [buildPhaseTableRow(0), fixedSecondTable];
    const rows = [buildPhaseGridRow(0), buildPhaseGridRow(1)];
    const sideTables = { gridTracks: rows, tableStyles: table };
    const distinctPayloads = new Set();
    for (let phase = 0; phase < 8; phase += 1) {
      sideTables.gridTracks[0] = buildPhaseGridRow(phase);
      sideTables.gridTracks[1] = buildPhaseGridRow(phase + 1);
      sideTables.tableStyles[0] = buildPhaseTableRow(phase);
      sideTables.tableStyles[1] = fixedSecondTable;
      const side = runPass(phase, sideTables);
      const nonEmpty = side.filter((w) => w.length > 0);
      assert.ok(nonEmpty.length > 0, `phase ${phase} produced non-empty UST1 side words`);
      for (const words of nonEmpty) {
        const u32 = new Uint32Array(words);
        const decoded = decodeWords(words);
        assert.equal(decoded.tables.gridTracks.length, 2, `phase ${phase} has 2 distinct resolver grid rows`);
        distinctPayloads.add(Array.from(u32).join(','));
      }
    }
    assert.ok(distinctPayloads.size >= 7, `resolver mutations produced ${distinctPayloads.size} distinct UST1 payloads`);

    // Multi-hook synthesis dedup: two grid containers with structurally identical fresh hook objects share one row.
    const hookDedupPair = makeEnginePair((_node, _ctx, _phase) => ({ gridTemplateColumns: '50px auto' }));
    const hookSide = hookDedupPair.runPass(102, {}).filter((w) => w.length > 0);
    const hookDecoded = decodeWords(hookSide[hookSide.length - 1]);
    assert.equal(hookDecoded.tables.gridTracks.length, 1, 'fresh identical hook objects deduplicate via ust1RowKey');

    const distinctHookPair = makeEnginePair((node, ctx) => {
      if (node === ctx.gridA) return { gridTemplateColumns: '50px auto' };
      if (node === ctx.gridB) return { gridTemplateColumns: '50px 1fr' };
      return null;
    });
    const distinctSide = distinctHookPair.runPass(103, {}).filter((w) => w.length > 0);
    const distinctDecoded = decodeWords(distinctSide[distinctSide.length - 1]);
    assert.equal(distinctDecoded.tables.gridTracks.length, 2, 'distinct hook objects produce 2 distinct UST1 rows');
  }

  // Case B: synthesized hook rows built fresh per frame exercise ust1RowKey on nested tracks/arrays/line ids.
  {
    const { runPass } = makeEnginePair((node, ctx, phase) => {
      if (node !== ctx.gridA) return null;
      const px = 25 + (phase % 9) * 11.5;
      const trackCols = phase % 2 === 0
        ? `repeat(2, minmax(${px}px, 1fr)) [start-a end-a] fit-content(${px * 2}px)`
        : `[only] ${px}px auto min-content`;
      return {
        gridTemplateColumns: trackCols,
        gridAutoFlow: phase % 3 === 0 ? 'column' : 'row',
        gridColumnStart: phase % 2 === 0 ? 'span 2 start-a' : '3 end-a',
        rowGap: `${4 + (phase % 5)}px`,
      };
    });
    let sideTables = {};
    const seen = new Set();
    for (let phase = 0; phase < 10; phase += 1) {
      const side = runPass(phase, sideTables).filter((w) => w.length > 0);
      for (const words of side) seen.add(Array.from(words).join(','));
    }
    assert.ok(seen.size >= 8, `hook synthesized rows produced ${seen.size} distinct UST1 payloads`);
  }

});

test('500 random mutations of non-frozen side rows through public layoutTree never hit stale keys', async () => {
  const base = await loadBaselineKeyed();
  const cur = await loadCurrentKeyed();
  const makeBaseline = base.createRustLayout || base.default;
  const rand = makePrng(0x5eed1035);

  const runEngine = (createFn) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({ layoutExports: inst.layoutExports, viewport: VP, measureTextRun });
    const root = makeSmallRoot();
    const elements = collectTreeNodes(root);
    return { engine, inst, root, elements };
  };
  const opt = runEngine(cur.createRustLayout);
  const ref = runEngine(makeBaseline);

  const gridTracks = [0, 1, 2].map((i) => ({
    axis: 1,
    tracks: [lengthTrack(20 + i * 50), autoTrack()],
    columnTracks: [],
    rowTracks: [],
    autoFlow: 0,
    flags: 1,
  }));
  const tableStyles = [0, 1].map((i) => buildPhaseTableRow(i));
  const sideTables = { gridTracks, tableStyles };
  const optSigs = new Set();
  const refSigs = new Set();
  const joinWords = (uploads) => uploads.map((w) => w.join(',')).join('|');

  for (let step = 0; step < 500; step += 1) {
    const gr = gridTracks[Math.floor(rand() * gridTracks.length)];
    const fieldPick = step % 7;
    if (fieldPick === 0) {
      gr.tracks[0] = lengthTrack(10 + Math.floor(rand() * 500) * 0.25);
    } else if (fieldPick === 1) {
      gr.autoFlow = rand() < 0.5 ? 0 : 1;
    } else if (fieldPick === 2) {
      if (rand() < 0.4) delete gr.columnStart;
      else gr.columnStart = rand() < 0.5 ? autoLine() : { kind: UST1_GRID_LINE_INTEGER, value: 1 + Math.floor(rand() * 30), name: 0 };
    } else if (fieldPick === 3) {
      if (rand() < 0.5) delete gr.autoColumns;
      else gr.autoColumns = [lengthTrack(5 + Math.floor(rand() * 40))];
    } else if (fieldPick === 4) {
      gr.rowStart = { kind: UST1_GRID_LINE_INTEGER, value: 1 + Math.floor(rand() * 20), name: 0 };
    } else if (fieldPick === 5) {
      gr.tracks = [lengthTrack(12 + Math.floor(rand() * 200))];
      if (rand() < 0.3) gr.tracks.push(autoTrack());
    } else {
      gr.axis = 1 + Math.floor(rand() * 2);
      if (gr.axis === 2) {
        gr.tracks = [{ kind: 3, unit: 0, value: 0, countKind: 0, count: 0, tracks: [], nameIds: [] }];
      } else if (gr.tracks.length === 0 || gr.tracks[0].kind === 3) {
        gr.tracks = [lengthTrack(30 + Math.floor(rand() * 200))];
      }
    }

    const tr = tableStyles[Math.floor(rand() * tableStyles.length)];
    if (rand() < 0.5) {
      const v = rand() < 0.3 ? -0 : Math.floor(rand() * 40) * 0.5;
      tr.borderSpacingX = { value: v, unit: 1 };
      tr.borderSpacingCount = 1;
      tr.borderSpacingY = { value: 0, unit: 0 };
    } else {
      tr.borderSpacingCount = 2;
      tr.borderSpacingX = { value: 1 + (step % 4), unit: 1 };
      tr.borderSpacingY = { value: Math.floor(rand() * 30), unit: 1 };
    }
    tr.tableLayout = 1 + Math.floor(rand() * 2);

    const runWithTree = (arm) => {
      arm.inst.sideUploads.length = 0;
      const res = arm.engine.layoutTree(arm.root, {
        getStyleRecord,
        viewport: VP,
        getStyleRecordV2SideTables: () => sideTables,
        getGridStyle: (node) => (node._isGrid ? { gridTemplateColumns: `repeat(2, ${10 + (step % 5) * 3}px)`, rowGap: `${2 + (step % 7)}px` } : null),
        getTableStyle: (node) => (node._isTable ? { tableLayout: step % 2 ? 'fixed' : 'auto', borderSpacing: `${3 + (step % 4)}px` } : undefined),
      });
      return { side: joinWords(arm.inst.sideUploads), boxes: summarizeBoxes(res, arm.elements) };
    };
    const ro = runWithTree(opt);
    const rr = runWithTree(ref);
    assert.equal(ro.side, rr.side, `mutation step ${step}: uploaded UST1 words differ from baseline`);
    assert.deepEqual(ro.boxes, rr.boxes, `mutation step ${step}: boxes differ from baseline`);
    optSigs.add(ro.side);
    refSigs.add(rr.side);
  }
  assert.ok(optSigs.size > 150, `expected many distinct UST1 payloads over 500 mutations, got ${optSigs.size}`);
  assert.deepEqual(Array.from(optSigs).sort(), Array.from(refSigs).sort());
});

function makeSmallRoot() {
  const g1 = el({ display: 'grid', width: 180 }, [el({ width: 20, height: 12 }), el({ width: 30, height: 14 })]);
  g1._isGrid = true;
  const t1 = el({ display: 'table', width: 150 }, [el({ display: 'table-cell', padding: 2 }, [text('m', { fontSize: 11 })])]);
  t1._isTable = true;
  return el({ width: 260, padding: 3 }, [g1, t1]);
}
