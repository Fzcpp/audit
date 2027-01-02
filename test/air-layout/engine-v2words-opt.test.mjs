import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import * as currentEngine from '../../src/air-layout/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_SHA = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

const HARNESS_PROP = `
    __harness: {
      fill: (out, offset, record) => fillV2Words(out, offset, record),
      extras: (node, sink) => styleFieldsOfNodeExtras(node, sink),
      tryReuse: (rootNode, callOptions) => tryReuse(cache ? cache.parts : null, rootNode, callOptions),
      cacheWords: () => (cache && cache.parts ? Array.from(cache.parts.v2Words) : null),
    },`;

function rewriteImports(source, injectHarness = false) {
  const rewritten = source
    .replace(/\r\n?/g, '\n')
    .replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
  if (!injectHarness) return rewritten;
  const anchor = '    name: LAYOUT_ENGINE_NAME,';
  const idx = rewritten.indexOf(anchor);
  assert.notEqual(idx, -1, 'harness anchor found');
  return rewritten.slice(0, idx + anchor.length) + HARNESS_PROP + rewritten.slice(idx + anchor.length);
}

async function loadModuleFromSource(source, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${tag}-`));
  const file = path.join(dir, 'engine.mjs');
  fs.writeFileSync(file, source, 'utf8');
  return import(pathToFileURL(file).href);
}

const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/engine.mjs`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'],
  maxBuffer: 64 * 1024 * 1024,
});
const currentSource = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/engine.mjs'), 'utf8');

const baselineModule = await loadModuleFromSource(rewriteImports(baselineSource), 'm1000-base');
const currentModule = await loadModuleFromSource(rewriteImports(currentSource), 'm1000-cur');
const baselineHarnessModule = await loadModuleFromSource(rewriteImports(baselineSource, true), 'm1000-base-h');
const currentHarnessModule = await loadModuleFromSource(rewriteImports(currentSource, true), 'm1000-cur-h');

function makeExportsProbe() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  const funcs = {};
  for (const key of Object.keys(real)) {
    if (key !== 'memory' && key !== 'air_core_abi_version' && key !== 'air_core_capabilities') {
      funcs[key] = real[key];
    }
  }
  const trace = [];
  const styleWords = [];
  const dv = () => new DataView(real.memory.buffer);
  const copyU32 = (ptr, count) => (ptr && count > 0 ? Array.from(new Uint32Array(real.memory.buffer, ptr, count)) : []);

  for (const key of Object.keys(real)) {
    if (typeof funcs[key] !== 'function' || key === 'air_layout_set_tree' || key === 'air_layout_set_tree_from_segments'
      || key === 'air_layout_apply_delta' || key === 'air_layout_relayout' || key === 'air_layout_set_side_tables'
      || key === 'air_layout_set_layout_extras') continue;
    const orig = real[key];
    funcs[key] = (...args) => {
      trace.push([key, ...args.map((a) => (typeof a === 'number' ? a : typeof a))]);
      return orig(...args);
    };
  }
  funcs.air_layout_set_tree = (handle, headerPtr, parentPtr, styleIdPtr, flagsPtr, textRunIdPtr, iwPtr, ihPtr, csPtr, rsPtr, extPtr, styleTablePtr) => {
    const d = dv();
    const n = d.getUint32(headerPtr + 20, true);
    const styleCount = d.getUint32(headerPtr + 24, true);
    trace.push(['air_layout_set_tree', n, styleCount]);
    styleWords.push(copyU32(styleTablePtr, styleCount * 128));
    return real.air_layout_set_tree(handle, headerPtr, parentPtr, styleIdPtr, flagsPtr, textRunIdPtr, iwPtr, ihPtr, csPtr, rsPtr, extPtr, styleTablePtr);
  };
  funcs.air_layout_set_tree_from_segments = (...args) => {
    trace.push(['air_layout_set_tree_from_segments', ...args.slice(1)]);
    return real.air_layout_set_tree_from_segments(...args);
  };
  funcs.air_layout_apply_delta = (handle, ptr) => {
    const d = dv();
    const byteLen = d.getUint32(ptr + 4, true);
    trace.push(['air_layout_apply_delta', Array.from(new Uint8Array(real.memory.buffer, ptr, Math.min(byteLen || 4096, 65536)))]);
    return real.air_layout_apply_delta(handle, ptr);
  };
  funcs.air_layout_relayout = (...args) => {
    trace.push(['air_layout_relayout', ...args]);
    return real.air_layout_relayout(...args);
  };
  funcs.air_layout_set_side_tables = (handle, ptr, len) => {
    trace.push(['air_layout_set_side_tables', len >>> 0]);
    styleWords.push(['side', ...copyU32(ptr, len >>> 0)]);
    return real.air_layout_set_side_tables(handle, ptr, len);
  };
  funcs.air_layout_set_layout_extras = (handle, ptr, count) => {
    trace.push(['air_layout_set_layout_extras', count >>> 0]);
    if (ptr && count > 0) styleWords.push(['extras', ...copyU32(ptr, (count >>> 0) * 4)]);
    return real.air_layout_set_layout_extras(handle, ptr, count);
  };
  return { exports: funcs, memory: real.memory, trace, styleWords };
}

function makeRecord(spec = {}) {
  return encodeStyleRecordV2({
    display: 'block',
    width: 80,
    height: 24,
    marginTop: 3,
    ...spec,
  });
}

function f32Bits(value) {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = value;
  return u[0] >>> 0;
}

function snapshotValue(value) {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (Object.is(value, -0)) return '-0';
    return value;
  }
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return value;
  if (typeof value === 'function') return '[fn]';
  if (Array.isArray(value)) return value.map(snapshotValue);
  const out = {};
  for (const k of Object.keys(value)) {
    const v = value[k];
    if (typeof v === 'function') continue;
    out[k] = snapshotValue(v);
  }
  return out;
}

function snapshotMapBoxes(result) {
  const out = [];
  for (const [node, box] of result.nodes) {
    out.push([node && (node._label || node.tag) || 'node', snapshotValue(box)]);
  }
  return out;
}

function runLayoutScenario(engineMod, scenario) {
  const probe = makeExportsProbe();
  const engine = engineMod.createLayoutEngine({
    layoutExports: probe.exports,
    layoutMemory: probe.memory,
  });

  const sharedBase = makeRecord({ width: 90, height: 25 });
  const rev0 = new Uint32Array(128);
  rev0[2] = 0x7fc01234;
  rev0[5] = 0x7f800001;
  const rev1 = new Uint32Array(128);
  rev1[0] = 1;
  rev1[120] = 3;
  rev1[121] = 1;
  rev1[122] = 2;
  rev1[123] = f32Bits(1.25);
  rev1[125] = 0x0f;
  const rev2 = makeRecord({ width: 44, height: 18 });
  rev2[0] = 2;
  const rev3 = new Uint32Array(rev2);
  rev3[0] = 3;
  rev3[126] = 0x100000;

  const bufRaw = new ArrayBuffer(512 + 4);
  new Uint32Array(bufRaw, 0, 128).set(sharedBase);
  const int8View = new Int32Array(bufRaw, 0, 128);
  const u16View = new Uint16Array(bufRaw, 0, 256);
  const dataView = new DataView(bufRaw, 0, 512);
  const shortU32 = new Uint32Array(64).fill(1);
  const shortBuf = new ArrayBuffer(64);
  const floatView = new Float32Array(128);
  const f64View = new Float64Array(64);
  const badRev = new Uint32Array(128);
  badRev[0] = 99;
  badRev[10] = 0x7fc00001;
  const badVaNaN = new Uint32Array(rev1);
  badVaNaN[123] = 0x7fc0dead;
  const badFlags = new Uint32Array(rev3);
  badFlags[126] = 0x80000000;
  const refWords = new Uint32Array(sharedBase);
  refWords[108] = 2;
  refWords[110] = 3;
  refWords[123] = 0x7fc01234;

  const allRecords = [
    sharedBase,
    rev0,
    rev1,
    rev2,
    rev3,
    { u32: sharedBase },
    { u32: new Int32Array(sharedBase.buffer, 0, 128) },
    { u32: u16View },
    bufRaw.slice(0, 512),
    new Uint8Array(bufRaw, 0, 512),
    int8View,
    u16View,
    dataView,
    shortU32,
    shortBuf,
    floatView,
    f64View,
    badRev,
    badVaNaN,
    badFlags,
    refWords,
    null,
    undefined,
    0,
    'not-a-record',
    { u32: new Uint32Array(16) },
  ];

  const makeGradient = (angle) => ({
    kind: 1,
    angle: { value: angle, unit: 1 },
    center: { x: { value: 50, unit: 2 }, y: { value: 50, unit: 2 } },
    end: { x: { value: 0, unit: 0 }, y: { value: 0, unit: 0 } },
    shape: 0,
    sizeKind: 0,
    sizeX: { value: 0, unit: 0 },
    sizeY: { value: 0, unit: 0 },
    stops: [{ offset: { value: 0, unit: 2 }, color: [1, 0, 0, 1] }],
  });
  const makeTransform = (tx) => ({
    matrix: [1, 0, 0, 1, tx, 0],
    originX: { value: 50, unit: 2 },
    originY: { value: 50, unit: 2 },
    originZ: { value: 0, unit: 0 },
    translatePercentX: 0,
    translatePercentY: 0,
    perspective: { value: 0, unit: 0 },
  });
  const sideTables = {
    gradients: [makeGradient(90), makeGradient(45), makeGradient(30), makeGradient(60)],
    transforms: [makeTransform(0), makeTransform(1), makeTransform(2), makeTransform(3), makeTransform(4)],
  };

  const steps = [];
  const kids = [];
  for (let i = 0; i < allRecords.length; i++) {
    const v = allRecords[i];
    const rec = i % 3 === 0 ? v : makeRecord({ width: 30 + (i % 7) * 5, height: 14 + (i % 4) * 2 });
    const extra = {
      _label: `k${i}`,
      pseudoAspectRatio: i % 4 === 0 ? '16 / 9' : null,
      aspectRatio: i % 5 === 0 ? 1.5 : undefined,
      verticalAlign: i % 6 === 0 ? 'middle' : null,
      order: (i % 7) - 2,
      textOverflow: i % 2 ? 'ellipsis' : '',
      borderSpacing: i % 3 ? 2 : '2px',
      colSpan: (i % 4) + 1,
      colspan: i % 2 ? '2' : '',
      viewBox: i % 5 === 0 ? { x: 0, y: 0, width: 24, height: 24 } : null,
      style: i % 2 ? { marginTop: '2px', alignSelf: 'center' } : null,
      attributes: i % 4 === 0 ? new Map([['colspan', '3'], ['viewBox', '0 0 10 10']]) : { colspan: '1', rowSpan: '2' },
      _attrs: i % 3 === 0 ? new Map([['rowspan', '4']]) : { span: '2' },
      getAttribute: (name) => (name === 'colspan' ? String(i % 3) : (name === 'width' ? 12 : null)),
    };
    let nodeRecord = rec;
    if (i % 3 === 1) extra.v2 = v;
    if (i % 3 === 2) {
      extra.styleRecordV2 = v;
      extra.v2 = null;
      nodeRecord = null;
    }
    if (i === 2) extra.v2 = { u32: new Uint32Array(sharedBase) };
    const node = Object.assign({
      tag: i % 5 === 0 ? 'svg' : 'DIV',
      nodeType: 1,
      children: [],
      childNodes: [],
      record: nodeRecord,
    }, extra);
    if (i === 1 || i === 6) {
      node._scrollLeft = 3;
      node._scrollTop = 7;
      node.scrollLeft = 3;
      node.scrollTop = 7;
    }
    kids.push(node);
  }
  const root = Object.assign({
    tag: 'DIV',
    _label: 'root',
    nodeType: 1,
    children: kids,
    childNodes: kids,
    record: makeRecord({ width: 600, height: 300, display: 'flex', flexWrap: 'wrap' }),
    _scrollLeft: 0,
    _scrollTop: 0,
  });

  const opts = {
    getStyleRecord: (n) => n.record || null,
    getStyleRecordV2: (n) => (n.v2 != null ? n.v2 : null),
    getStyleRecordV2SideTables: () => sideTables,
    layoutExports: probe.exports,
    layoutMemory: probe.memory,
    viewport: { width: 600, height: 300 },
    measureTextRun: (input) => ({ width: String((input && input.text) || '').length * 8, height: 16 }),
  };
  let directV2Calls = 0;
  const countedOpts = {
    ...opts,
    getStyleRecordV2: (n, pseudo) => { directV2Calls += 1; return opts.getStyleRecordV2(n, pseudo); },
  };

  const runSafely = (fn) => {
    try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, code: e && e.code, message: e && e.message }; }
  };

  const recordStep = (label, wrapped) => {
    if (!wrapped.ok) {
      steps.push({ label, failed: true, code: wrapped.code, message: wrapped.message, trace: probe.trace.slice(), styleWords: probe.styleWords.slice() });
      return;
    }
    const result = wrapped.value;
    steps.push({
      label,
      failed: false,
      boxes: snapshotMapBoxes(result),
      stickySize: result.sticky ? result.sticky.size : 0,
      pseudoSize: result.pseudos ? result.pseudos.size : 0,
      engineStats: { ...engine.getStats() },
      traceCount: probe.trace.length,
      trace: probe.trace.slice(),
      styleWords: probe.styleWords.slice(),
    });
  };

  let beforeHook = directV2Calls;
  const r1 = runSafely(() => engine.layoutTree(root, countedOpts));
  recordStep('pass1-fresh', r1);
  steps[0].hookCallsDelta = directV2Calls - beforeHook;

  let prevRef = r1.ok ? r1.value : null;
  beforeHook = directV2Calls;
  const r2 = runSafely(() => engine.layoutTree(root, countedOpts));
  recordStep('pass2-clean-hit', r2);
  steps[1].sameRefAsPrev = (r2.ok ? r2.value : null) === prevRef;
  steps[1].hookCallsDelta = directV2Calls - beforeHook;
  prevRef = r2.ok ? r2.value : prevRef;

  // In-place word mutations at varied 4-word-unroll positions (word 8 head,
  // word 20 mid, word 124 tail) exercise cache-hit comparison and re-fill parity.
  sharedBase[8] = f32Bits(111);
  sharedBase[20] = f32Bits(7);
  sharedBase[63] = 0x7fc0beef;
  sharedBase[124] = 12345;
  beforeHook = directV2Calls;
  const r3 = runSafely(() => engine.layoutTree(root, countedOpts));
  recordStep('pass3-in-place-word-mutation', r3);
  steps[2].sameRefAsPrev = (r3.ok ? r3.value : null) === prevRef;
  steps[2].hookCallsDelta = directV2Calls - beforeHook;
  prevRef = r3.ok ? r3.value : prevRef;

  // Rev 3 flags mutation flips validity.
  rev3[126] = 0x1fffff;
  beforeHook = directV2Calls;
  const r4 = runSafely(() => engine.layoutTree(root, countedOpts));
  recordStep('pass4-rev3-valid-flags', r4);
  steps[3].sameRefAsPrev = (r4.ok ? r4.value : null) === prevRef;
  steps[3].hookCallsDelta = directV2Calls - beforeHook;
  prevRef = r4.ok ? r4.value : prevRef;

  // Scroll mutation exercises M831 scroll baking + cache miss.
  kids[1]._scrollLeft = 17;
  kids[1]._scrollTop = 29;
  kids[1].scrollLeft = 17;
  kids[1].scrollTop = 29;
  root._scrollTop = 5;
  beforeHook = directV2Calls;
  const r5 = runSafely(() => engine.layoutTree(root, countedOpts));
  recordStep('pass5-scroll-mutation', r5);
  steps[4].sameRefAsPrev = (r5.ok ? r5.value : null) === prevRef;
  steps[4].hookCallsDelta = directV2Calls - beforeHook;
  prevRef = r5.ok ? r5.value : prevRef;

  // Replace wrapper identity with same words (hit via srcWords equality) then
  // different words (miss).
  kids[2].v2 = { u32: new Uint32Array(kids[2].v2.u32) };
  beforeHook = directV2Calls;
  const r6 = runSafely(() => engine.layoutTree(root, countedOpts));
  recordStep('pass6-equal-wrapper-identity', r6);
  steps[5].sameRefAsPrev = (r6.ok ? r6.value : null) === prevRef;
  steps[5].hookCallsDelta = directV2Calls - beforeHook;
  prevRef = r6.ok ? r6.value : prevRef;

  kids[2].v2.u32[10] = f32Bits(51);
  beforeHook = directV2Calls;
  const r7 = runSafely(() => engine.layoutTree(root, countedOpts));
  recordStep('pass7-diff-wrapper-word', r7);
  steps[6].sameRefAsPrev = (r7.ok ? r7.value : null) === prevRef;
  steps[6].hookCallsDelta = directV2Calls - beforeHook;

  return { steps, hookCalls: directV2Calls, trace: probe.trace, styleWords: probe.styleWords };
}

function u32ViewOf(words) {
  return words instanceof Uint32Array ? new Uint32Array(words.buffer, words.byteOffset, words.length) : Uint32Array.from(words, (w) => w >>> 0);
}

test('M1000 exports and pure ESM/LF surface match pinned baseline sha', () => {
  assert.deepEqual(Object.keys(currentEngine).sort(), Object.keys(baselineModule).sort());
  assert.equal(currentSource.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:/.test(currentSource), false, 'no node: imports');
  assert.equal(BASELINE_SHA.length, 40);
});

test('M1000 fillV2Words direct harness byte parity across records, offsets and out sinks', () => {
  const src = new Uint32Array(256).fill(0x5a5a1234);
  const rev0 = new Uint32Array(128);
  const rev1 = new Uint32Array(128);
  rev1[0] = 1;
  rev1[120] = 2;
  rev1[122] = 3;
  rev1[123] = f32Bits(0.75);
  const rev2 = new Uint32Array(128);
  rev2[0] = 2;
  const badRev = new Uint32Array(rev1);
  badRev[0] = 77;
  badRev[13] = 0x7fc01234;
  badRev[64] = 0x7fa0bbbb;
  const shortArr = [1, 2, 3];
  const bigPlain = Array.from({ length: 128 }, (_v, i) => (i * 2654435761) >>> 0);
  const bigRevBad = bigPlain.slice();
  bigRevBad[0] = 0xffffffff;

  const wrappers = [
    src.subarray(0, 128),
    new Uint32Array(src.buffer, 0, 128),
    { u32: src.subarray(0, 128) },
    { u32: new Float64Array(128).fill(1.5) },
    { u32: bigPlain },
    { u32: bigRevBad },
    src.buffer,
    new DataView(src.buffer),
    new Uint16Array(src.buffer, 0, 256),
    new Int32Array(src.buffer, 0, 128),
    rev0,
    rev1,
    rev2,
    badRev,
    shortArr,
    new Uint32Array(127),
    new Float32Array(128),
    null,
    undefined,
    123,
    'abc',
  ];

  const runAll = (harnessModule) => {
    const trace = [];
    const outFactories = [
      () => {
        const a = new Uint32Array(512);
        a.fill(0xdeadbeef);
        return { out: a, check: () => u32ViewOf(a) };
      },
      () => {
        const buf = new ArrayBuffer(512 + 256);
        const a = new Uint32Array(buf, 0, 128);
        a.fill(0xcafebabe);
        return { out: a, check: () => u32ViewOf(a) };
      },
      () => {
        const ab = new ArrayBuffer(4096);
        const dv = new DataView(ab, 0, ab.byteLength);
        const proxy = new Proxy({}, {
          get(t, k) {
            if (k === 'length') return 512;
            if (typeof k === 'string' && /^\d+$/.test(k)) return dv.getUint32(Number(k) * 4, true);
            return undefined;
          },
          set(t, k, v) {
            if (typeof k === 'string' && /^\d+$/.test(k)) dv.setUint32(Number(k) * 4, v >>> 0, true);
            return true;
          },
        });
        return { out: proxy, check: () => { const r = new Uint32Array(512).fill(0xdeadbeef); for (let i = 0; i < 512; i++) r[i] = proxy[i]; return r; } };
      },
      () => {
        const arr = new Array(512).fill(0x13572468);
        return { out: arr, check: () => Uint32Array.from(arr, (v) => v >>> 0) };
      },
    ];

    const engine = harnessModule.createLayoutEngine();
    const h = engine.__harness;
    for (let oi = 0; oi < outFactories.length; oi++) {
      for (const offset of [0, 1, 3, 64, 128, 256]) {
        for (let ri = 0; ri < wrappers.length; ri++) {
          const { out, check } = outFactories[oi]();
          const before = check();
          let ok, threw = null;
          try {
            ok = h.fill(out, offset, wrappers[ri]);
          } catch (e) {
            threw = String(e && e.message || e);
          }
          const after = check();
          const bBytes = new Uint8Array(before.buffer, before.byteOffset, before.byteLength);
          const aBytes = new Uint8Array(after.buffer, after.byteOffset, after.byteLength);
          trace.push({ oi, offset, ri, ok, threw, before: Array.from(bBytes), after: Array.from(aBytes) });
        }
      }
    }

    // Sequential hit/miss churn on the same records with in-place edits:
    // exercises srcWords/outWords cache templates and invalid fill paths.
    const churnOut = new Uint32Array(512);
    const rec = { u32: new Uint32Array(128) };
    for (let pass = 0; pass < 12; pass++) {
      rec.u32[0] = pass % 4;
      rec.u32[122] = (pass % 3) + 1;
      rec.u32[123] = pass % 5 === 0 ? 0x7fc0cafe : f32Bits(pass + 0.5);
      rec.u32[50] = (0x7fc00000 + pass * 7919) >>> 0;
      churnOut.fill(0x11111111);
      const ok1 = h.fill(churnOut, 7, rec);
      const snap1 = Array.from(churnOut);
      rec.u32[80] = pass;
      const ok2 = h.fill(churnOut, 7, rec);
      const snap2 = Array.from(churnOut);
      trace.push({ pass, ok1, snap1, ok2, snap2 });
    }
    return trace;
  };

  const cur = runAll(currentHarnessModule);
  const base = runAll(baselineHarnessModule);
  assert.deepEqual(cur, base, 'fillV2Words trace deepStrictEqual against pinned baseline');
  for (const row of cur) {
    if (row.after) assert.equal(row.after.length, row.before.length);
  }
});

test('M1000 layoutTree v2 words / staged style table / side tables / scroll baking parity vs baseline', () => {
  const cur = runLayoutScenario(currentModule, 'main');
  const base = runLayoutScenario(baselineModule, 'main');
  assert.equal(cur.steps.every((s) => !s.failed), true, `scenario passes must succeed: ${cur.steps.filter((s) => s.failed).map((s) => s.label + ':' + s.message).join('; ')}`);
  assert.ok(cur.styleWords.length > 0, 'staged style u32 words captured');
  assert.ok(cur.trace.some((t) => t[0] === 'air_layout_set_tree'), 'air_layout_set_tree invoked');
  assert.deepEqual(cur.steps.map((s) => s.styleWords), base.steps.map((s) => s.styleWords), 'staged u32 words byte-identical');
  assert.deepEqual(cur.styleWords, base.styleWords, 'cumulative u32 style words byte-identical');
  assert.deepEqual(cur.steps.map((s) => s.trace), base.steps.map((s) => s.trace), 'wasm call trace identical');
  assert.equal(cur.steps[0].trace.length > 0, true, 'wasm calls exercised');
  assert.deepEqual(cur.steps.map((s) => s.traceCount), base.steps.map((s) => s.traceCount));
  assert.deepEqual(cur.steps.map((s) => s.boxes), base.steps.map((s) => s.boxes), 'layout boxes identical');
  assert.deepEqual(cur.steps.map((s) => s.stickySize), base.steps.map((s) => s.stickySize));
  assert.deepEqual(cur.steps.map((s) => s.pseudoSize), base.steps.map((s) => s.pseudoSize));
  assert.deepEqual(cur.steps.map((s) => s.engineStats), base.steps.map((s) => s.engineStats), 'engine cache stats identical');
  assert.deepEqual(cur.steps.map((s) => s.sameRefAsPrev), base.steps.map((s) => s.sameRefAsPrev), 'hit/miss reference identity parity');
  assert.equal(cur.hookCalls, base.hookCalls, 'getStyleRecordV2 total call count parity');
});

test('M1000 tryReuse preflight and internal snapshot v2Words Uint32 parity', () => {
  const run = (harnessModule) => {
    const engine = harnessModule.createLayoutEngine();
    const harness = engine.__harness;
    const w1 = makeRecord({ width: 50, height: 20 });
    const w2 = new Uint32Array(w1);
    w2[0] = 1;
    w2[122] = 1;
    w2[123] = f32Bits(0.5);
    const k1 = { tag: 'DIV', nodeType: 1, children: [], childNodes: [], record: w1, v2: w2, alignSelf: 'center' };
    const root = { tag: 'DIV', nodeType: 1, children: [k1], childNodes: [k1], record: makeRecord({ width: 200, height: 100 }) };
    const opts = {
      getStyleRecord: (n) => n.record || null,
      getStyleRecordV2: (n) => n.v2 || null,
      viewport: { width: 200, height: 100 },
    };
    engine.layoutTree(root, opts);
    const out = [];
    const snapSteps = [Array.from(harness.cacheWords())];
    for (const mutate of [
      () => {},
      () => { w2[10] = 0x7fc01234; },
      () => { w2[63] = 0x3f800000; },
      () => { w2[0] = 99; },
      () => { w2[0] = 1; w2[123] = f32Bits(0.5); },
      () => { w2[127] = 1; },
      () => { w2[127] = 0; },
      () => { k1.order = 5; },
      () => { k1.order = undefined; },
    ]) {
      mutate();
      let ok, err = null;
      try { ok = harness.tryReuse(root, opts); } catch (e) { err = String(e); }
      out.push({ ok, err, cacheWords: Array.from(harness.cacheWords()) });
      engine.layoutTree(root, opts);
      snapSteps.push(Array.from(harness.cacheWords()));
    }
    return { out, snapSteps };
  };
  assert.deepEqual(run(currentHarnessModule), run(baselineHarnessModule));
});

test('M1000 styleFieldsOfNodeExtras array/compare sink + Proxy/getter attribute order parity', () => {
  const extraKeyValues = [
    '16 / 9', '', ' ', null, undefined, 0, -0, 12.5, NaN, Infinity, -Infinity, true, false,
    10n, Symbol('s'), () => 'fn', [1, '2', null], { x: 1, y: 2 },
    new Uint8Array([1, 2, 3]), new Float32Array([1.5, NaN]),
    makeRecord({ width: 12, height: 8 }), new ArrayBuffer(16),
  ];
  const extraKeys = [
    'pseudoAspectRatio', 'aspectRatio', 'pseudoVerticalAlign', 'verticalAlign',
    'pseudoMarginAuto', 'textOverflow', 'text-overflow', 'alignSelf', 'alignContent', 'order',
    'tableStyle', 'tableLayout', 'table-layout', 'borderCollapse', 'border-collapse', 'borderSpacing',
    'border-spacing', 'captionSide', 'caption-side', 'emptyCells', 'empty-cells', 'naturalWidth', 'naturalHeight',
    'colSpan', 'colspan', 'columnSpan', 'COLSPAN', 'rowSpan', 'rowspan', 'ROWSPAN', 'span', 'SPAN', 'viewBox',
  ];
  assert.equal(extraKeys.length, 33);

  const attrNames = ['viewbox', 'width', 'height', 'colspan', 'rowspan', 'colSpan', 'rowSpan', 'span'];
  const buildNode = (variant) => {
    const log = [];
    const map1 = new Map([['colspan', 'm1-col'], ['colSpan', 'm1-Col'], ['rowspan', 'm1-row'], ['span', 'm1-span'], ['viewBox', '0 0 8 8']]);
    const obj2 = { colspan: 'o2-col', rowSpan: 'o2-Row', span: 'o2-span' };
    const node = {
      _tagLower: variant % 3 === 0 ? 'svg' : (variant % 3 === 1 ? 'DIV' : undefined),
      tag: variant % 3 === 2 ? 'sVg' : undefined,
      getAttribute: (name) => {
        log.push(['getAttribute', name]);
        assert.ok(attrNames.includes(name));
        if (variant === 4 && name === 'colSpan') throw new Error('boom-getAttribute-colSpan');
        if (variant === 5) return name === 'viewbox' ? null : (name === 'width' ? 0 : { toString: () => `s:${name}` });
        return (name.length + variant) % 3 === 0 ? '' : `${name}:${variant}`;
      },
      attributes: variant === 6 ? map1 : (variant === 7 ? { get colspan() { log.push(['get', 'am.colspan']); return 'getter-col'; }, rowSpan: 'r' } : map1),
      _attrs: variant === 8 ? obj2 : (variant === 9 ? null : { colspan: '', rowSpan: 0, span: '7' }),
    };
    for (let i = 0; i < extraKeys.length; i++) {
      const key = extraKeys[i];
      if ((i + variant) % 3 !== 0) {
        Object.defineProperty(node, key, {
          enumerable: true,
          configurable: true,
          get() {
            log.push(['get', key]);
            if (variant === 10 && key === 'border-collapse') throw new Error('boom-extra-getter');
            return extraKeyValues[(i * 3 + variant) % extraKeyValues.length];
          },
        });
      }
    }
    return { node, log };
  };

  const baselineExtras = baselineHarnessModule.createLayoutEngine().__harness.extras;
  const normVal = (v) => {
    if (typeof v === 'number') return Number.isNaN(v) ? 'NaN' : (Object.is(v, -0) ? '-0' : v);
    if (typeof v === 'bigint') return `bigint:${v}`;
    if (typeof v === 'symbol') return `symbol:${String(v.description)}`;
    if (typeof v === 'function') return `fn:${v.length}`;
    if (v === undefined) return 'undefined';
    if (v === null || typeof v !== 'object') return v;
    return `obj:${String(v)}:${Array.isArray(v) ? v.length : Object.keys(v).join(',')}`;
  };
  const run = (harnessModule) => {
    const h = harnessModule.createLayoutEngine().__harness;
    const out = [];
    for (let variant = 0; variant < 12; variant++) {
      // Array sink (fresh parts).
      {
        const { node, log } = buildNode(variant);
        const sink = [];
        let err = null;
        try { h.extras(node, sink); } catch (e) { err = String(e && e.message || e); }
        out.push({ mode: 'array', variant, sink: sink.map(normVal), log, err });
      }
      // Compare sink: seed arr from baseline array run so clean compare matches.
      {
        const { node } = buildNode(variant);
        const seed = [];
        try { baselineExtras(node, seed); } catch (_e) { seed.push('#node-err'); }
        for (const badAt of [-1, 0, Math.max(0, seed.length - 2), seed.length]) {
          const arr = seed.slice();
          if (badAt >= 0 && badAt < arr.length) arr[badAt] = `__mismatch_${badAt}__`;
          const { node: liveNode, log } = buildNode(variant);
          const cmp = {
            arr, idx: 0, bad: false,
            push(...args) {
              if (this.bad) return;
              if (this.idx + args.length > this.arr.length) { this.bad = true; return; }
              for (let k = 0; k < args.length; k++) {
                const a = args[k];
                const x = this.arr[this.idx + k];
                if (x !== a && !(typeof x === 'number' && typeof a === 'number' && Number.isNaN(x) && Number.isNaN(a))) {
                  this.bad = true;
                  return;
                }
              }
              this.idx += args.length;
            },
          };
          let err = null;
          try { h.extras(liveNode, cmp); } catch (e) { err = String(e && e.message || e); }
          out.push({ mode: 'cmp', variant, badAt, bad: cmp.bad, idx: cmp.idx, arr: cmp.arr.map(normVal), log, err });
        }
      }
    }
    return out;
  };

  assert.deepEqual(run(currentHarnessModule), run(baselineHarnessModule));
});
