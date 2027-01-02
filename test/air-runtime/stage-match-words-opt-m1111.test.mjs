// M1111 STAGEMATCHOPT: differential parity for matchCoercedWordsInline (non-U32
// slow branch), matchRowOfTripleInline and matchStageTreeInputs against the
// pinned 40-hex BASE_SHA, plus adapter staging-reuse fallback parity and
// deterministic Number()-conversion reduction teeth + mutation negatives.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as prodMod from '../../src/air-runtime/render-plan-core.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const BASE_SHA = 'aecedc930bae19c572168f5ec4737968a42d8243';
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OUT_DIR = path.join(REPO_ROOT, 'out');
fs.mkdirSync(OUT_DIR, { recursive: true });

const HOOK_EXPORTS = [
  'matchStageTreeInputs as __matchStageTreeInputs',
  'matchCoercedWordsInline as __matchCoercedWordsInline',
  'matchRowOfTripleInline as __matchRowOfTripleInline',
  'snapshotStageTreeInputs as __snapshotStageTreeInputs',
].join(', ');
const HOOK_PREFIX = `export { ${HOOK_EXPORTS} };\n`;

const MIRROR_ROOT = fs.mkdtempSync(path.join(OUT_DIR, '.m1111-oracle-'));
const MIRROR_SRC = path.join(MIRROR_ROOT, 'src');
fs.cpSync(path.join(REPO_ROOT, 'src'), MIRROR_SRC, { recursive: true });

let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  fs.rmSync(MIRROR_ROOT, { recursive: true, force: true });
}
after(cleanup);
process.on('exit', cleanup);

function writeMirror(name, source) {
  const file = path.join(MIRROR_SRC, 'air-runtime', name);
  fs.writeFileSync(file, source, 'utf8');
  return pathToFileURL(file).href;
}

const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const curSource = fs.readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');

const baseHookMod = await import(writeMirror('rpc-base-hook.mjs', HOOK_PREFIX + baseSource));
const baseProdMod = await import(writeMirror('render-plan-core.mjs', baseSource));
const curHookMod = await import(writeMirror('rpc-cur-hook.mjs', HOOK_PREFIX + curSource));
const curProdMod = prodMod;

function replaceInCoerced(source, needle, replacement) {
  const start = source.indexOf('function matchCoercedWordsInline(');
  const end = source.indexOf('\nfunction matchStageRectInline(', start);
  assert.ok(start >= 0 && end > start, 'matchCoercedWordsInline boundaries found');
  const body = source.slice(start, end);
  assert.ok(body.includes(needle), `needle present: ${needle}`);
  const patched = body.replace(needle, replacement);
  return source.slice(0, start) + patched + source.slice(end);
}

function makeMutantSource(source) {
  return replaceInCoerced(source, 'if (v !== snapRows[baseW + w]) return false;', '');
}
const mutantMod = await import(writeMirror('rpc-mutant.mjs', HOOK_PREFIX + makeMutantSource(curSource)));
const noCoerceMutantMod = await import(writeMirror('rpc-nocoerce-mutant.mjs', HOOK_PREFIX + replaceInCoerced(curSource, 'const n = Number(v);', 'const n = NaN;')));

const WASM_BYTES = fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm'));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
function instantiateCore() {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function callOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, name: err && err.name, code: err && err.code, message: err && err.message };
  }
}

function makeRow(seed = 0, spec = {}) {
  const row = encodeStyleRecordV2({
    display: 'block',
    opacity: 1,
    fontSize: 16,
    width: 100 + (seed % 29),
    height: 24 + (seed % 13),
    ...spec,
  });
  row[89] = (seed * 37) & 255;
  row[90] = (seed * 53) & 255;
  row[91] = (seed * 71) & 255;
  row[92] = 255;
  row[93] = 20; row[94] = 30; row[95] = 40; row[96] = 255;
  return row;
}

function summarizePlan(rawRes) {
  const res = rawRes && rawRes.result && rawRes.result.plan ? rawRes.result : rawRes;
  if (!res || res.ok !== true) {
    return {
      ok: res ? res.ok : res,
      code: res && res.code,
      message: res && res.message,
      status: res && res.status,
    };
  }
  const r = res;
  return {
    ok: r.ok,
    status: r.status,
    mode: r.mode,
    itemCount: r.itemCount,
    instanceCount: r.instanceCount,
    batchCount: r.batchCount,
    drawItemCount: r.drawItemCount,
    groupCount: r.groupCount,
    unsupportedFeature: r.unsupportedFeature || null,
    itemWords: Array.from(r.itemWords || []),
    itemMatrixWords: Array.from(r.itemMatrixWords || []),
    instances: Array.from(r.instances || []),
    batchWords: Array.from(r.batchWords || []),
    drawItems: Array.from(r.drawItems || []),
    packed: r.packed ? Array.from(r.packed.buffer) : null,
    drawPacked: r.drawPacked ? Array.from(r.drawPacked.buffer) : null,
    animationMeta: r.animationMeta || null,
    hostSamplerStats: r.hostSamplerStats ? JSON.parse(JSON.stringify(r.hostSamplerStats)) : null,
    stats: r.stats ? JSON.parse(JSON.stringify(r.stats)) : null,
  };
}

function buildFiveHundredNodeTree() {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [], style: {}, attributes: {} };
  const nodes = [root];
  const rows = new Map([[root, makeRow(1)]]);
  const rects = new Map([[root, { x: 0, y: 0, width: 800, height: 600 }]]);
  const overrideRows = new Map();
  let id = 2;
  for (let i = 1; i < 500; i += 1) {
    const parent = nodes[Math.floor((i - 1) / 3)];
    const isText = i % 4 === 3;
    const n = isText
      ? { nodeType: 3, nodeId: id++, tagName: '#text', textContent: `txt-${i}`, childNodes: [] }
      : { nodeType: 1, nodeId: id++, tagName: 'DIV', childNodes: [], style: {}, attributes: {} };
    parent.childNodes.push(n);
    nodes.push(n);
    if (!isText) {
      const r = makeRow(i);
      rows.set(n, r);
      rects.set(n, { x: (i % 40) * 12, y: i * 3, width: 100 + (i % 11), height: 20 + (i % 5) });
      if (i % 9 === 0) overrideRows.set(n, makeRow(1000 + i));
    }
  }
  return { root, nodes, rows, rects, overrideRows };
}

test('M1111 source hygiene, fixed BASE_SHA, LF, pure ESM and fn.length unchanged', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(curSource.includes('\r\n'), false, 'pure LF line endings');
  assert.equal(/^\s*import\s+.*from\s+['"]node:/m.test(curSource), false, 'no node: imports in render-plan-core');
  assert.deepEqual(Object.keys(curProdMod).sort(), Object.keys(baseProdMod).sort(), 'public exports unchanged');
  for (const key of Object.keys(baseProdMod)) {
    if (typeof baseProdMod[key] === 'function') {
      assert.equal(curProdMod[key].length, baseProdMod[key].length, `fn.length unchanged for ${key}`);
    }
  }
});

test('M1111 matchCoercedWordsInline slow branch parity on arrays, typed views, proxies, strings, negatives and coercibles', () => {
  const u32 = makeRow(42);
  const snapRows = new Uint32Array(256);
  snapRows.set(u32, 0);
  snapRows.set(u32, 128);
  const specialValues = [
    0, -0, 1, -1, 42, 4294967295, 4294967296, -4294967295, 2147483648, -2147483648,
    3.75, -3.75, 0.5, NaN, Infinity, -Infinity,
    '0', '42', '-1', '4294967295', '4294967296', '', 'abc', ' 17 ',
    null, undefined, true, false,
    { valueOf() { return 42; } }, { valueOf() { return NaN; } }, { toString() { return '17'; } },
  ];

  const containers = [
    ['u32', new Uint32Array(u32)],
    ['plain-arr', Array.from(u32)],
    ['f64', new Float64Array(u32)],
    ['i32', new Int32Array(u32)],
    ['u8', new Uint8Array(u32)],
    ['proxy-u32', new Proxy(new Uint32Array(u32), {})],
    ['proxy-arr', new Proxy(Array.from(u32), {})],
  ];
  const wrapNeg = Array.from(u32);
  wrapNeg[120] = -1; // differs from u32[120], tests -1 >>> 0 fallback
  containers.push(['neg1-slot120', wrapNeg]);
  for (let s = 0; s < specialValues.length; s += 1) {
    const v = specialValues[s];
    for (const pos of [0, 1, 7, 63, 64, 120, 127]) {
      const a = Array.from(u32);
      a[pos] = v;
      containers.push([`arr[${pos}]=special#${s}`, a]);
    }
  }
  const wrappedNeg = Array.from(u32);
  wrappedNeg[120] = -1; // (-1 >>> 0) === 4294967295 === snapRows[120]
  containers.push(['neg1-wraps-to-ffffffff', wrappedNeg]);
  const coercibleMatch = Array.from(u32, (w) => String(w));
  containers.push(['numeric-strings-matching', coercibleMatch]);
  const sparse = Array.from(u32);
  delete sparse[5];
  containers.push(['sparse-array', sparse]);

  for (const [label, row] of containers) {
    for (const baseW of [0, 128]) {
      const b = callOutcome(() => baseHookMod.__matchCoercedWordsInline(row, snapRows, baseW));
      const c = callOutcome(() => curHookMod.__matchCoercedWordsInline(row, snapRows, baseW));
      assert.deepEqual(c, b, `matchCoercedWordsInline ${label} @ baseW=${baseW}`);
    }
  }

  const symRow = Array.from(u32);
  symRow[12] = Symbol('word');
  assert.deepEqual(
    callOutcome(() => curHookMod.__matchCoercedWordsInline(symRow, snapRows, 0)),
    callOutcome(() => baseHookMod.__matchCoercedWordsInline(symRow, snapRows, 0)),
  );

  const fakeU32 = Object.create(Uint32Array.prototype);
  Object.defineProperty(fakeU32, 'length', { value: 128 });
  for (let i = 0; i < 128; i += 1) fakeU32[i] = u32[i];
  assert.equal(ArrayBuffer.isView(fakeU32), false);
  assert.deepEqual(
    callOutcome(() => curHookMod.__matchCoercedWordsInline(fakeU32, snapRows, 0)),
    callOutcome(() => baseHookMod.__matchCoercedWordsInline(fakeU32, snapRows, 0)),
  );
});

test('M1111 matchStageTreeInputs direct differential on 500-node tree with row mutations, proxies, fake protos and arrays', () => {
  const tree = buildFiveHundredNodeTree();
  const elems = tree.nodes.filter((n) => n.nodeType === 1);

  const variants = [
    ['clean-u32', (state) => state],
    ['elem-plain-array', (state) => { state.plainElemRows = true; return state; }],
    ['rowof-plain-array', (state) => { state.rowOfArray = true; return state; }],
    ['rowof-proxy-u32', (state) => { state.proxyRowOfNode = elems[20]; return state; }],
    ['elem-proxy-u32', (state) => { state.proxyStyleNode = elems[15]; return state; }],
    ['fake-proto-u32-style', (state) => { state.fakeProtoStyleNode = elems[5]; return state; }],
    ['plain-array-with-neg-and-strings', (state) => {
      state.customElemRow = (node, r) => {
        const arr = Array.from(r);
        if (node === elems[3]) arr[10] = String(r[10]);
        if (node === elems[4]) arr[7] = r[7] + 0.5;
        if (node === elems[6]) arr[12] = -1;
        if (node === elems[8]) arr[0] = String(r[0]);
        return arr;
      };
      state.rowMapAddNeg = true;
      return state;
    }],
    ['modified-style-words', (state) => {
      for (const n of [elems[10], elems[50], elems[120]]) state.rows.get(n)[15] ^= 0x40;
      return state;
    }],
    ['modified-style-words-only-string-equivalent', (state) => {
      state.useStringWordsFor = new Set([elems[30], elems[31]]);
      return state;
    }],
    ['modified-layout-rect', (state) => { state.rects.get(elems[33]).x += 17; return state; }],
    ['childnodes-reordered', (state) => {
      const k = tree.root.childNodes;
      const t = k[0]; k[0] = k[1]; k[1] = t;
      return state;
    }],
    ['rowof-override-changed', (state) => {
      const k = [...state.overrideRows.keys()][0];
      state.overrideRows.get(k)[22] ^= 0x100;
      return state;
    }],
  ];

  for (const [label, build] of variants) {
    const runSide = (mod) => {
      const rows = new Map([...tree.rows.entries()].map(([k, v]) => [k, new Uint32Array(v)]));
      const rects = new Map([...tree.rects.entries()].map(([k, v]) => [k, { ...v }]));
      const overrideRows = new Map([...tree.overrideRows.entries()].map(([k, v]) => [k, new Uint32Array(v)]));
      const baseKids = tree.root.childNodes.slice();
      const state = build({ rows, rects, overrideRows, plainElemRows: false, rowOfArray: false });
      const calls = [];
      const input = {
        styleRecordV2Of: (node, pseudo) => {
          calls.push(['styleRecordV2Of', node.nodeId, pseudo === undefined ? 'undef' : pseudo]);
          let r = rows.get(node) || null;
          if (r && state.customElemRow) r = state.customElemRow(node, r);
          else if (r && state.plainElemRows) r = Array.from(r);
          else if (r && state.useStringWordsFor && state.useStringWordsFor.has(node)) r = Array.from(r, String);
          if (r && state.fakeProtoStyleNode === node) {
            const fake = Object.create(Uint32Array.prototype);
            Object.defineProperty(fake, 'length', { value: 128 });
            for (let i = 0; i < 128; i += 1) fake[i] = r[i];
            return fake;
          }
          if (r && state.proxyStyleNode === node) {
            return new Proxy(r, { get(t, k, receiver) { calls.push(['proxyStyleGet', String(k)]); return Reflect.get(t, k, t); } });
          }
          return r;
        },
        layoutOf: (node) => {
          calls.push(['layoutOf', node.nodeId]);
          return rects.get(node) || null;
        },
      };
      const rowOf = (node, pseudo) => {
        calls.push(['rowOf', node.nodeId, pseudo]);
        const r = pseudo === null ? (overrideRows.get(node) || null) : null;
        if (!r) return null;
        const raw = state.rowOfArray ? Array.from(r) : r;
        const wrapped = { row: raw };
        if (state.proxyRowOfNode === node) {
          return { row: new Proxy(raw, { get(t, k, receiver) { calls.push(['proxyRowGet', String(k)]); return Reflect.get(t, k, t); } }) };
        }
        return wrapped;
      };
      const snapInput = {
        styleRecordV2Of: (n) => rows.get(n) || null,
        layoutOf: (n) => rects.get(n) || null,
      };
      // Snapshot always built from clean reference state of this variant's row shapes
      const cleanRowOf = (node, pseudo) => {
        const r = pseudo === null ? (tree.overrideRows.get(node) || null) : null;
        if (!r) return null;
        return state.rowOfArray ? { row: Array.from(r) } : { row: r };
      };
      const cleanInput = {
        styleRecordV2Of: (n) => {
          let r = tree.rows.get(n) || null;
          if (r && state.customElemRow) r = state.customElemRow(n, r);
          else if (r && state.plainElemRows) r = Array.from(r);
          return r;
        },
        layoutOf: (n) => tree.rects.get(n) || null,
      };
      const snap = baseHookMod.__snapshotStageTreeInputs(tree.root, cleanInput, cleanRowOf);
      calls.length = 0;
      const outcome = callOutcome(() => mod.__matchStageTreeInputs(tree.root, input, rowOf, snap));
      tree.root.childNodes.length = 0;
      tree.root.childNodes.push(...baseKids);
      void snapInput;
      return { outcome, calls };
    };
    assert.deepEqual(runSide(curHookMod), runSide(baseHookMod), `matchStageTreeInputs variant ${label}`);
  }
});

test('M1111 end-to-end adapter staging reuse and rebuild plan outputs match pinned baseline on 500-node tree', () => {
  const steps = [
    { label: 'initial-build', mut: null, overrides: 1, token: false },
    { label: 'clean-reuse-fallback-walk', mut: null, overrides: 1, token: false },
    { label: 'style-word-changes-rebuild', overrides: 1, token: false, mut: (s) => { for (const i of [4, 77, 210]) { const n = s.elems[i]; s.rows.get(n)[12] ^= 8; } } },
    { label: 'layout-rect-change-rebuild', overrides: 1, token: false, mut: (s) => { s.rects.get(s.elems[20]).width += 25; } },
    { label: 'childnodes-change-rebuild', overrides: 1, token: false, mut: (s) => { const k = s.elems[0].childNodes; const tmp = k[0]; k[0] = k[1]; k[1] = tmp; } },
    { label: 'clean-reuse-after-rebuild', mut: null, overrides: 1, token: false },
    { label: 'm937-overrides-with-token-falls-back-walk', mut: null, overrides: 2, token: true },
    { label: 'proxy-style-row-on-reuse-rebuilds', overrides: 1, token: false, mut: (s) => { s.proxyNode = s.elems[11]; }, clearProxy: true },
  ];

  const runSequence = (mod) => {
    const tree = buildFiveHundredNodeTree();
    const elems = tree.nodes.filter((n) => n.nodeType === 1);
    const scene = { ...tree, elems, wrapArrayNode: null };
    const core = instantiateCore();
    const adapter = mod.createRenderPlanCoreAdapter(core);
    const log = [];
    let calls = { style: 0, layout: 0, rowOf: 0, text: 0 };
    const stableStyleOf = () => null;
    const stableLayoutOf = (n) => { calls.layout += 1; return scene.rects.get(n) || null; };
    const stableStyleRecordV2Of = (n) => {
      calls.style += 1;
      const r = scene.rows.get(n) || null;
      return n === scene.wrapArrayNode && r ? Array.from(r) : r;
    };
    const stableTextProvider = (n) => { calls.text += 1; return null; };
    try {
      for (let idx = 0; idx < steps.length; idx += 1) {
        const step = steps[idx];
        scene.wrapArrayNode = null;
        if (step.mut) step.mut(scene);
        calls = { style: 0, layout: 0, rowOf: 0, text: 0 };
        const hsTables = createSideTables();
        hsTables.transforms.push({
          matrix: [1, 0, 0, 1, 0, Math.fround(step.overrides)],
          originX: { unit: 0, value: 0 }, originY: { unit: 0, value: 0 }, originZ: { unit: 0, value: 0 },
          translatePercentX: 0, translatePercentY: 0, translatePercentCrossX: 0, translatePercentCrossY: 0,
          perspective: { unit: 0, value: 0 },
        });
        const input = {
          root: scene.root,
          viewport: { width: 800, height: 600, dpr: 1, scrollX: 0, scrollY: 0 },
          styleOf: stableStyleOf,
          layoutOf: stableLayoutOf,
          styleRecordV2Of: stableStyleRecordV2Of,
          textRunsProvider: stableTextProvider,
          hostSampledAnimation: {
            active: true,
            rowOf: (node, pseudo) => {
              calls.rowOf += 1;
              if (pseudo !== null) return null;
              const r = scene.overrideRows.get(node);
              return r ? { row: r } : null;
            },
            sideTables: hsTables,
            animationMeta: { count: 1, runningCount: 1, timeMs: 100 + idx * 16 },
            transitionMeta: null,
            stats: { visits: 10, sampled: 10, overridesApplied: step.overrides },
          },
          reuseStagingSideTablesOnly: idx > 0,
        };
        if (step.token) {
          input.stagingReuseToken = {
            schema: 'air-runtime.render-plan-staging-token/1',
            providerVersion: 'rpv-m1111:1',
            noSampledOverrides: false,
            renderOnly: false,
          };
        }
        if (step.label === 'proxy-style-row-on-reuse-rebuilds') {
          scene.wrapArrayNode = elems[11];
        }
        const res = adapter.tryBuild(input);
        log.push({ label: step.label, calls: { ...calls }, summary: summarizePlan(res) });
      }
    } finally {
      adapter.dispose();
    }
    return log;
  };

  const baseLog = runSequence(baseProdMod);
  const curLog = runSequence(curProdMod);
  assert.deepEqual(curLog, baseLog, 'staging reuse/rebuild sequence matches baseline plan-for-plan and call counts');
  for (const entry of curLog) {
    assert.equal(entry.summary.ok, true, `${entry.label}: build ok`);
  }
  const byLabel = Object.fromEntries(curLog.map((e) => [e.label, e]));
  assert.equal(byLabel['clean-reuse-fallback-walk'].calls.text, 0, 'clean fallback reuse skips full text staging');
  assert.ok(byLabel['clean-reuse-fallback-walk'].calls.style > 0, 'clean fallback reuse runs matchStageTreeInputs styleRecordV2Of walk');
  assert.ok(byLabel['style-word-changes-rebuild'].calls.text > 0 || byLabel['style-word-changes-rebuild'].calls.layout > 500, 'style word mutation triggers rebuild work');
});

test('M1111 VirtualDocument-backed tree matchStageTreeInputs parity', () => {
  let html = '<html><body>';
  for (let i = 0; i < 120; i += 1) {
    if (i % 6 === 0) html += '<div>';
    html += `<span>t${i}</span>`;
    if (i % 6 === 5) html += '</div>';
  }
  html += '</body></html>';
  const doc = buildDocumentFromHtml(html);
  const root = doc.documentElement;
  const rows = new Map();
  const rects = new Map();
  const stack = [root];
  const ordered = [];
  while (stack.length) {
    const n = stack.pop();
    ordered.push(n);
    if (n && n.nodeType === 1) {
      rows.set(n, makeRow(n.nodeId || 1));
      rects.set(n, { x: n.nodeId, y: 2, w: 30, h: 10 });
    }
    const kids = n && n.childNodes;
    if (Array.isArray(kids)) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  const input = {
    styleRecordV2Of: (n) => rows.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
  };
  const rowOf = (n, pseudo) => {
    if (pseudo !== null || n.nodeType !== 1 || (n.nodeId % 11) !== 0) return null;
    return { row: rows.get(n) };
  };
  const snap = baseHookMod.__snapshotStageTreeInputs(root, input, rowOf);
  assert.ok(snap !== null);
  assert.equal(curHookMod.__matchStageTreeInputs(root, input, rowOf, snap), baseHookMod.__matchStageTreeInputs(root, input, rowOf, snap));
  assert.equal(curHookMod.__matchStageTreeInputs(root, input, rowOf, snap), true);
  const lastElem = ordered.filter((n) => n && n.nodeType === 1).pop();
  rows.get(lastElem)[3] ^= 0x1000;
  assert.equal(curHookMod.__matchStageTreeInputs(root, input, rowOf, snap), false);
  assert.equal(baseHookMod.__matchStageTreeInputs(root, input, rowOf, snap), false);
});

test('M1111 guard sensitivity on non-U32 coercion path and reference timings vs pinned baseline', () => {
  const u32 = makeRow(77);
  const snapRows = new Uint32Array(256);
  snapRows.set(u32, 0);
  const plainMatching = Array.from(u32);
  const stringMatching = Array.from(u32, (w) => String(w));

  assert.equal(curHookMod.__matchCoercedWordsInline(plainMatching, snapRows, 0), true);
  assert.equal(curHookMod.__matchCoercedWordsInline(stringMatching, snapRows, 0), true);
  assert.equal(noCoerceMutantMod.__matchCoercedWordsInline(stringMatching, snapRows, 0), false, 'skipping Number() coercion breaks numeric strings (guard sensitivity)');
  assert.equal(noCoerceMutantMod.__matchCoercedWordsInline(plainMatching, snapRows, 0), true, 'uint32 fast path independent of Number() coercion branch');

  for (const [kind, row] of [['plain Array', plainMatching], ['Float64Array', new Float64Array(u32)]]) {
    const iters = 2000;
    let sink = 0;
    for (let i = 0; i < 300; i += 1) { sink += baseHookMod.__matchCoercedWordsInline(row, snapRows, 0) ? 1 : 0; sink += curHookMod.__matchCoercedWordsInline(row, snapRows, 0) ? 1 : 0; }
    let baseNs = Infinity, curNs = Infinity;
    for (let rep = 0; rep < 3; rep += 1) {
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < iters; i += 1) sink += baseHookMod.__matchCoercedWordsInline(row, snapRows, 0) ? 1 : 0;
      baseNs = Math.min(baseNs, Number(process.hrtime.bigint() - t0) / iters);
      const t1 = process.hrtime.bigint();
      for (let i = 0; i < iters; i += 1) sink += curHookMod.__matchCoercedWordsInline(row, snapRows, 0) ? 1 : 0;
      curNs = Math.min(curNs, Number(process.hrtime.bigint() - t1) / iters);
    }
    assert.ok(sink > 0);
    console.log(`M1111 ref microbench (${kind}): base=${baseNs.toFixed(1)}ns/op, cur=${curNs.toFixed(1)}ns/op`);
  }
});

test('M1111 mutation negative controls: mutants that skip non-U32 mismatch check diverge from baseline', () => {
  const u32 = makeRow(91);
  const snapRows = new Uint32Array(u32);
  const mutatedRow = Array.from(u32);
  mutatedRow[64] = mutatedRow[64] ^ 1; // integer mismatch on non-U32 branch

  const baseV = baseHookMod.__matchCoercedWordsInline(mutatedRow, snapRows, 0);
  const curV = curHookMod.__matchCoercedWordsInline(mutatedRow, snapRows, 0);
  const mutV = mutantMod.__matchCoercedWordsInline(mutatedRow, snapRows, 0);
  assert.equal(baseV, false);
  assert.equal(curV, false);
  assert.equal(mutV, true, 'mutant skipping non-U32 compare wrongly accepts changed word');
  assert.notEqual(mutV, baseV);
});
