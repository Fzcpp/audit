// M960: ust1RowKey string-concat reduction + layoutTreeInternal local hoist parity.
// Verifies exact key identity against the pre-change git baseline for boundary
// values, key uniqueness (bijection with canonical string keys), and boxes /
// side-table byte equality against the baseline layout module.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { el, text, getStyleRecord, makeStyle } from './helpers.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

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
  return new Function(`${segment}\nreturn ust1RowKey;`)();
}

let baselineSourceCache = null;
function loadBaselineSource() {
  if (baselineSourceCache !== null) return baselineSourceCache;
  let source = null;
  for (const ref of ['6c2ca8c5f895e97ccade3c5da071477ea2a5ea52', '453bf0b0cb047b4395d35a687e47bc297f0773e2']) {
    try {
      source = execFileSync('git', ['show', `${ref}:src/air-layout/rust-layout.mjs`], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      });
      break;
    } catch (_err) { source = null; }
  }
  baselineSourceCache = source;
  return baselineSourceCache;
}

let baselineModulePromise = null;
function loadBaselineModule() {
  if (baselineModulePromise) return baselineModulePromise;
  baselineModulePromise = (async () => {
    const source = loadBaselineSource();
    if (!source) return null;
    const rewritten = source.replace(/from '\.\.\/([^']+)'/g, (_m, rel) => {
      const abs = path.join(REPO_ROOT, 'src', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm960-baseline-'));
    const file = path.join(dir, 'rust-layout-baseline.mjs');
    fs.writeFileSync(file, rewritten, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return mod.createRustLayout || mod.default;
  })();
  return baselineModulePromise;
}

const currentSource = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/rust-layout.mjs'), 'utf8');

test('ust1RowKey matches baseline byte-for-byte and never collides across boundary field combinations', async (t) => {
  const baselineSource = loadBaselineSource();
  if (!baselineSource) {
    t.skip('baseline rust-layout source not available from git');
    return;
  }
  const optKey = extractUst1RowKey(currentSource);
  const baseKey = extractUst1RowKey(baselineSource);

  const boundaryScalars = [
    null, true, false,
    0, 1, -1, 2, -2, 255, 256, 65535, 65536,
    4294967294, 4294967295, 4294967296, 2147483647, 2147483648, -2147483648, -2147483649,
    0.5, -0.5, 1e-7, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1,
    '', '0', 't', 'f', 'u', '"a"', 'a', 's"a"', '{', '[', ':', ',', '\\', '\u0000',
  ];
  const seen = new Map();
  for (const v of boundaryScalars) {
    const k = optKey(v);
    assert.equal(k, baseKey(v), `scalar ${String(v)} key matches baseline`);
    assert.ok(!seen.has(k), `scalar key collision: ${JSON.stringify(v)} vs ${JSON.stringify(seen.get(k))}`);
    seen.set(k, v);
  }
  assert.equal(optKey(undefined), optKey(null), 'undefined/null share the baseline n key');
  assert.equal(optKey(-0), baseKey(-0), '-0 key matches baseline');
  assert.equal(optKey(-0), optKey(0), '-0 normalizes to 0 like baseline');

  // Pair combinations over boundary u32 values and small ints in {a, b} and [a, b].
  const nums = [0, 1, 2, 10, 255, 256, 4095, 65535, 2147483648, 4294967295, -1];
  const pairSeen = new Map();
  for (const a of nums) {
    for (const b of nums) {
      const tuples = [{ a, b }, [a, b], { b, a }, { a, b, c: 0 }, { a, b, u: undefined }, { a, b: String(b) }];
      for (const v of tuples) {
        const k = optKey(v);
        assert.equal(k, baseKey(v), `tuple ${JSON.stringify(v)} matches baseline`);
        const prev = pairSeen.get(k);
        if (prev !== undefined) {
          assert.equal(baseKey(prev), baseKey(v), 'key collision only for baseline-equal canonical values');
        }
        pairSeen.set(k, v);
      }
    }
  }
  // Unsorted keys must equal sorted keys (same object canonical order).
  assert.equal(optKey({ b: 1, a: 2 }), baseKey({ a: 2, b: 1 }));
  assert.equal(optKey({ b: 1, a: 2 }), optKey({ a: 2, b: 1 }));
  // Deep mixed combinations uniqueness against legacy string-shaped traps.
  const traps = [
    { a: '1,2' }, ['1,2'], { 'a":1,"b': 2 }, { a: '1', b: 2 },
    { a: undefined, b: 2 }, { b: 1 }, { 's"x"': 1 }, 's"x"', 'x',
  ];
  const trapSeen = new Set();
  for (const v of traps) {
    const k = optKey(v);
    assert.equal(k, baseKey(v));
    assert.ok(!trapSeen.has(k), `unexpected collision for ${JSON.stringify(v)}`);
    trapSeen.add(k);
  }
  assert.equal(optKey('a'), 's"a"');
  assert.equal(optKey({ a: 'a' }), '{"a":s"a"}');
  assert.equal(optKey(-0), '#0');
  assert.equal(optKey(0), '#0');
});

function makeInstrumentedExports() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  const funcs = {};
  for (const key of Object.keys(real)) {
    if (key !== 'memory' && key !== 'air_core_abi_version' && key !== 'air_core_capabilities') funcs[key] = real[key];
  }
  const calls = { setSide: 0, sideWords: [] };
  const rawSetSide = real.air_layout_set_side_tables;
  funcs.air_layout_set_side_tables = (handle, ptr, len) => {
    calls.setSide += 1;
    const count = len >>> 0;
    const copy = new Uint32Array(count);
    if (ptr && count > 0) copy.set(new Uint32Array(real.memory.buffer, ptr, count));
    calls.sideWords.push(copy);
    return rawSetSide(handle, ptr, len);
  };
  return { exports: funcs, memory: real.memory, calls };
}

function cloneBox(box) {
  if (!box) return null;
  return {
    x: box.x, y: box.y, w: box.w, h: box.h,
    contentX: box.contentX, contentY: box.contentY, contentW: box.contentW, contentH: box.contentH,
    ellipsis: box.ellipsis === true,
    ellipsisText: box.ellipsisText === undefined ? null : box.ellipsisText,
    clipRect: box.clipRect ? { ...box.clipRect } : null,
    lines: (box.lines || []).map((line) => ({
      x: line.x, y: line.y, w: line.w, h: line.h, text: line.text === undefined ? null : line.text,
    })),
  };
}

function collectElements(root) {
  const out = [];
  const visit = (n) => {
    if (!n || n.type === 'text') return;
    out.push(n);
    for (const c of n.children || []) visit(c);
  };
  visit(root);
  return out;
}

function buildFixture() {
  const sharedGrid = { gap: '6px 10px', gridTemplateColumns: '40px 1fr', gridColumnStart: 1, gridColumnEnd: 3 };
  const gridRoot = el({ display: 'grid', width: 320, gapX: 6 }, [
    el({ width: 40, height: 20, gridColumnStart: 1 }, [text('alpha beta', { fontSize: 13 })]),
    el({ width: 60, height: 24, gridColumnStart: 2 }, [text('gamma', { fontSize: 12, whiteSpace: 'nowrap' })]),
  ]);
  const table = el({ display: 'table', width: 240 }, [
    el({ display: 'table-cell', padding: 3, border: 1 }, [text('cell-1', { fontSize: 12 })]),
    el({ display: 'table-cell', padding: 3 }, [text('cell-2', { fontSize: 12 })]),
  ]);
  const inline = el({ width: 180, padding: 4 }, [
    el({ display: 'inline', padding: 2 }, [text('inline kbd text', { fontSize: 11 })]),
    text(' tail text for wrapping lines inside a narrow column', { fontSize: 11 }),
  ]);
  const root = el({ width: 360, padding: 6 }, [gridRoot, table, inline, text('whitespace   collapse check', { fontSize: 12 })]);
  return {
    root,
    gridRoot,
    elements: collectElements(root),
    gridStyles: new Map([
      [gridRoot, sharedGrid],
      [gridRoot.children[0], { gridColumn: '1 / 3', rowSpan: 1 }],
    ]),
  };
}

function buildFontAsset(family) {
  const cps = [0x20, 0x61, 0x62, 0x63, 0x64, 0x65, 0x68, 0x69, 0x6c, 0x6d, 0x6e, 0x6f, 0x70, 0x72, 0x74, 0x78];
  const bytes = encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 16,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    xHeightUnits: 500,
    codePoints: cps,
    advancesUnits: cps.map(() => 600),
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
  return { family, bytes };
}

function makeEngineExportsPair(baselineCreate, scenario) {
  const mk = (createFn) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({
      layoutExports: { exports: inst.exports, memory: inst.memory },
      viewport: { width: 360, height: 240 },
      measureTextRun: ({ text: s, style }) => ({
        width: Array.from(String(s)).length * ((style && style.fontSize) || 12) * 0.5,
        height: ((style && style.fontSize) || 12) * 1.2,
      }),
    });
    return { engine, inst };
  };
  return {
    runPair: () => {
      const opt = mk(createRustLayout);
      const ref = mk(baselineCreate);
      const snapshots = { opt: [], ref: [] };
      const sideBytes = { opt: [], ref: [] };
      for (let pass = 0; pass < 3; pass += 1) {
        const gapPx = pass === 1 ? 4294967295 : 0;
        for (const arm of ['opt', 'ref']) {
          const target = arm === 'opt' ? opt : ref;
          const res = target.engine.layoutTree(scenario.root, {
            getStyleRecord,
            viewport: { width: 360, height: 240 },
            getGridStyle: (node) => {
              const base = scenario.gridStyles.get(node);
              if (node === scenario.gridRoot) return { ...base, gap: `${gapPx}px 10px` };
              return base || null;
            },
            getTableStyle: (node) => (node.style && node.style.tableLayout ? node.style.tableLayout : undefined),
            getTextOverflow: (node) => (node.__textOverflow ? node.__textOverflow : undefined),
            textOverflow: pass === 2 ? 'ellipsis' : 'clip',
          });
          snapshots[arm].push(scenario.elements.map((node) => ({
            box: cloneBox(res.nodes.get(node)),
            pseudo: cloneBox(res.pseudos.get(node)),
            sticky: res.sticky && typeof res.sticky.get === 'function' ? res.sticky.get(node) || null : null,
          })));
          sideBytes[arm].push(target.inst.calls.sideWords.map((w) => Array.from(w)));
          target.inst.calls.sideWords = [];
        }
      }
      return { snapshots, sideBytes };
    },
  };
}

test('layout boxes, pseudos and UST1 side-table words match baseline across passes', async (t) => {
  const BaselineCreate = await loadBaselineModule();
  if (!BaselineCreate) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const scenario = buildFixture();
  const { runPair } = makeEngineExportsPair(BaselineCreate, scenario);
  const { snapshots, sideBytes } = runPair();
  assert.ok(sideBytes.opt.some((pass) => pass.some((words) => words.length > 0)), 'side tables were uploaded');
  assert.notDeepEqual(snapshots.opt[0], snapshots.opt[1], 'passes differ (gap change exercises side-table path)');
  assert.deepEqual(snapshots.opt, snapshots.ref, 'layout boxes/pseudos/sticky deepStrictEqual baseline');
  assert.deepEqual(sideBytes.opt, sideBytes.ref, 'UST1 side table upload bytes equal baseline');
});

test('fontAssetCoversCodePoint coverage cache invalidates on table / coverage identity change', async (t) => {
  const BaselineCreate = await loadBaselineModule();
  if (!BaselineCreate) {
    t.skip('baseline rust-layout module not available from git');
    return;
  }
  const assetA = buildFontAsset('CoverA');
  const narrowBytes = encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 16,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    codePoints: [0x20, 0x61],
    advancesUnits: [500, 100],
  });
  const assetB = { family: 'CoverB', bytes: narrowBytes };
  const root = el({ width: 300 }, [text('alpha abc', { fontSize: 16 })]);
  const tnode = root.children[0];
  const opts = {
    viewport: { width: 360, height: 240 },
    measureTextRun: ({ text: s }) => ({ width: Array.from(String(s)).length * 99, height: 24 }),
  };
  const instO = makeInstrumentedExports();
  const instR = makeInstrumentedExports();
  const opt = createRustLayout({ ...opts, layoutExports: { exports: instO.exports, memory: instO.memory } });
  const ref = BaselineCreate({ ...opts, layoutExports: { exports: instR.exports, memory: instR.memory } });
  const sequence = [assetA, assetB, assetA, narrowBytes, assetB, assetA];
  const boxesOpt = [];
  const boxesRef = [];
  for (const asset of sequence) {
    const call = { getStyleRecord, viewport: opts.viewport, fontAsset: asset };
    const ro = opt.layoutTree(root, call);
    const rr = ref.layoutTree(root, call);
    boxesOpt.push(cloneBox(ro.nodes.get(tnode)));
    boxesRef.push(cloneBox(rr.nodes.get(tnode)));
  }
  assert.deepEqual(boxesOpt, boxesRef, 'fontAsset coverage decisions match uncached baseline across asset switches');
  assert.notEqual(boxesOpt[0].w, boxesOpt[1].w, 'different font coverage produces distinct widths');
});
