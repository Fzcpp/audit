import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import * as currentEngine from '../../src/air-layout/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_SHA = '8697630c8b12183f59492733d312764cdc08a775';
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const SHARED_WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

const PINNED_FN_SHA256 = Object.freeze({
  styleFieldsPartsFreshCompare: 'dd598868d3d530654bcda6748ebad10122f369e835e9dc5236506aab09adaed8',
  styleFieldsPartsFreshArray: '964a439caf08ee63cd4158d1fe7a0556dbd685e12e5b160de3936825cf03eb24',
  recordedHookCall: 'f3e2e2bd08aacc543d067bac03e784f4d101ba6061a319e2d897ed7b5f2db2ef',
});

const HARNESS_ANCHOR = '    name: LAYOUT_ENGINE_NAME,';
const HARNESS_INJECT = `    __harness: {
      snapshotFields(rootNode, co) {
        const snap = captureSnapshot(rootNode, co);
        return snap.fields.map((f) => f.slice());
      },
      matchSlice(ent, a0, a1, a2, a3, n) {
        return matchNodeStyleSlice(ent, a0, a1, a2, a3, n);
      },
      matchSeg(src, seg, entParts) {
        if (src === null || typeof src !== 'object') return { nonObj: true };
        const matched = matchWalkSeg(src, seg, entParts);
        return { matched, idx: seg.sink.idx, bad: seg.sink.bad, checking: seg.checking };
      },
      memoMatchLen(node, record, cachedFields) {
        return matchMemoNodeStyleSlice(node, record, cachedFields);
      },
      freshArrayParts(src) {
        const out = [];
        styleFieldsPartsFresh(src, out, 0);
        return out;
      },
      freshCompareRaw(src, arr, idx, bad) {
        const sink = makeSegCompareSink();
        sink.arr = arr;
        sink.idx = idx;
        sink.bad = bad;
        styleFieldsPartsFreshCompare(src, sink, 0);
        return { idx: sink.idx, bad: sink.bad };
      },
      buildSlice(a0, a1, a2, a3, n) {
        return buildNodeStyleSlice(a0, a1, a2, a3, n);
      },
    },
`;

function loadModuleFromSource(source, tag, harnessMode) {
  let rewritten = source
    .replace(/\r\n?/g, '\n')
    .replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
  if (harnessMode) {
    const idx = rewritten.indexOf(HARNESS_ANCHOR);
    assert.notEqual(idx, -1, 'harness anchor present');
    rewritten = rewritten.slice(0, idx + HARNESS_ANCHOR.length)
      + HARNESS_INJECT
      + rewritten.slice(idx + HARNESS_ANCHOR.length);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${tag}-`));
  const file = path.join(dir, 'engine.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { file, dir };
}

function replaceMatchWalkSeg(source, bodyLines) {
  const normalized = source.replace(/\r\n?/g, '\n');
  const startMarker = '  function matchWalkSeg(src, seg, entParts) {';
  const endMarker = '  function buildNodeStyleSlice(';
  const s = normalized.indexOf(startMarker);
  const e = normalized.indexOf(endMarker);
  assert.ok(s !== -1 && e > s, 'matchWalkSeg span located');
  return `${normalized.slice(0, s)}  function matchWalkSeg(src, seg, entParts) {\n${bodyLines}\n  }\n\n${normalized.slice(e)}`;
}

function makeIdentityMutantSource(source) {
  return replaceMatchWalkSeg(source, `    if (seg.m1096Skip) return true;
    if (seg.checking) return false;
    const sink = seg.sink;
    seg.checking = true;
    try {
      sink.arr = entParts;
      sink.idx = seg.start;
      sink.bad = false;
      styleFieldsPartsFreshCompare(src, sink, 0);
      const ok = !sink.bad && sink.idx === seg.end;
      if (ok) seg.m1096Skip = true;
      return ok;
    } catch (_e) {
      return false;
    } finally {
      seg.checking = false;
      sink.arr = null;
    }`);
}

function makeShallowMutantSource(source) {
  return replaceMatchWalkSeg(source, `    if (src && typeof src === 'object') {
      const sk = ['aspectRatio', 'verticalAlign', 'marginTop', 'marginLeft', 'order'];
      if (seg.shallowMemo) {
        let same = true;
        for (let si = 0; si < sk.length; si++) {
          if (src[sk[si]] !== seg.shallowMemo[si]) { same = false; break; }
        }
        if (same && Object.keys(src).length === seg.shallowMemo[5]) {
          if (seg.sink) seg.sink.idx = seg.end;
          return true;
        }
      }
      seg.shallowMemo = sk.map((k) => src[k]).concat([Object.keys(src).length]);
    }
    if (seg.checking) return false;
    const sink = seg.sink;
    seg.checking = true;
    try {
      sink.arr = entParts;
      sink.idx = seg.start;
      sink.bad = false;
      styleFieldsPartsFreshCompare(src, sink, 0);
      return !sink.bad && sink.idx === seg.end;
    } catch (_e) {
      return false;
    } finally {
      seg.checking = false;
      sink.arr = null;
    }`);
}

let sharedAdapter = null;
function getSharedInlineAdapter() {
  if (sharedAdapter === null) {
    const instance = new WebAssembly.Instance(SHARED_WASM_MODULE, {});
    sharedAdapter = createInlineCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  }
  return sharedAdapter;
}

async function withInlineAdapter(fn) {
  const prior = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(getSharedInlineAdapter());
  try {
    return await fn(getSharedInlineAdapter());
  } finally {
    setInlineCoreAdapterProvider(prior);
  }
}

let modulesPromise = null;
function getModules() {
  if (modulesPromise) return modulesPromise;
  modulesPromise = (async () => {
    const gitSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/engine.mjs`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    }).replace(/\r\n?/g, '\n');
    const currentSource = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/engine.mjs'), 'utf8').replace(/\r\n?/g, '\n');
    const written = [];
    const track = (item) => { written.push(item); return item; };
    const cleanup = () => {
      while (written.length > 0) {
        const item = written.pop();
        try { fs.rmSync(item.dir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
      }
    };
    process.once('exit', cleanup);
    const bHarness = track(loadModuleFromSource(gitSource, 'm1096-bh', true));
    const cPlain = track(loadModuleFromSource(currentSource, 'm1096-cp', false));
    const cHarness = track(loadModuleFromSource(currentSource, 'm1096-ch', true));
    const mIdentity = track(loadModuleFromSource(makeIdentityMutantSource(currentSource), 'm1096-mi', true));
    const mShallow = track(loadModuleFromSource(makeShallowMutantSource(currentSource), 'm1096-ms', true));
    const [baseHMod, curMod, curHMod, mutIdMod, mutShMod] = await Promise.all([
      import(pathToFileURL(bHarness.file).href),
      import(pathToFileURL(cPlain.file).href),
      import(pathToFileURL(cHarness.file).href),
      import(pathToFileURL(mIdentity.file).href),
      import(pathToFileURL(mShallow.file).href),
    ]);
    return { gitSource, currentSource, baseHMod, curMod, curHMod, mutIdMod, mutShMod };
  })();
  return modulesPromise;
}

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

function makeRecord(spec = {}) {
  const fields = {};
  for (const p of ['width', 'height', 'marginTop', 'marginLeft', 'marginRight', 'paddingLeft']) {
    if (spec[p] !== undefined) fields[p] = len(spec[p]);
  }
  for (const p of ['display', 'boxSizing', 'flexDirection', 'alignItems', 'justifyContent']) {
    if (spec[p] !== undefined) fields[p] = spec[p];
  }
  return encodeStyleRecordV2(fields);
}

function el(tag, record, kids = [], extra = {}) {
  return Object.assign({ tag, nodeType: 1, children: kids, childNodes: kids, record }, extra);
}

function summarizeBoxes(res) {
  const out = [];
  for (const [node, b] of res.nodes) out.push([node.tag || node.type || '', b.x, b.y, b.w, b.h]);
  return out;
}

function buildScenario() {
  const trace = [];
  const pushTrace = (s) => { if (trace.length < 200000) trace.push(s); };

  const m2 = { marginRight: '2px' };
  const m3 = { marginTop: '4px' };
  const m4 = { marginLeft: '5px' };
  m2.margins = m3;
  m3.margins = m4;
  const m1 = { marginLeft: '3px', margins: m2 };
  const plainStyle = { marginTop: '3px', order: { a: 1, b: [2, 3] }, margins: m1 };

  const vstyle = createStyleDeclaration();
  vstyle.cssText = 'margin-top: 2px; margin-left: 4px; aspect-ratio: 16 / 9';

  let gpState = '6px';
  const gpStyle = {
    marginTop: '5px',
    getPropertyValue(prop) {
      pushTrace('gp:' + prop);
      if (prop === 'margin-left') return gpState;
      if (prop === 'order') throw new Error('gp-boom');
      return '';
    },
  };

  let proxyLeft = '7px';
  const proxyStyle = new Proxy({ marginTop: '8px' }, {
    get(t, p, r) {
      pushTrace('pg:' + String(p));
      if (p === 'marginLeft') return proxyLeft;
      return Reflect.get(t, p, r);
    },
    ownKeys(t) { pushTrace('pk'); return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, p) { return Reflect.getOwnPropertyDescriptor(t, p); },
  });

  const typedRec = makeRecord({ display: 'block', width: 50, height: 20 });
  typedRec.marginTop = '4px';

  const cV = el('div', makeRecord({ display: 'block', width: 60, height: 24 }), [], { style: vstyle });
  const cPlain = el('div', makeRecord({ display: 'block', width: 70, height: 22 }), [], { style: plainStyle });
  const cGp = el('div', makeRecord({ display: 'block', width: 50, height: 20 }), [], { style: gpStyle });
  const cProxy = el('div', makeRecord({ display: 'block', width: 50, height: 20 }), [], { style: proxyStyle });
  const cTyped = el('div', typedRec, [], { style: 'margin: 1px' });
  const root = el('div', makeRecord({ display: 'block', width: 300, height: 200 }), [cV, cPlain, cGp, cProxy, cTyped], { style: { marginTop: '1px' } });

  return {
    root,
    nodes: [root, cV, cPlain, cGp, cProxy, cTyped],
    trace,
    sources: () => [root.record, root.style, vstyle, plainStyle, gpStyle, proxyStyle, typedRec, cTyped.style],
    refs: { m1, m2, m3, m4, plainStyle, vstyle, typedRec },
    set: {
      gp: (v) => { gpState = v; },
      proxy: (v) => { proxyLeft = v; },
    },
  };
}

function runRichScenario(mod) {
  const engine = mod.createLayoutEngine({ layoutWasmModule: SHARED_WASM_MODULE });
  const s = buildScenario();
  const h = engine.__harness;
  const vp = { width: 640, height: 480 };
  const co = {
    getStyleRecord: (n) => (n && n.record ? n.record : null),
    viewport: vp,
    measureTextRun: (input) => ({ width: String((input && input.text) || '').length * 8, height: 16 }),
  };

  const lines = [];
  let prevRes = null;
  let prevCap = null;

  const pass = (label, mutate, extra) => {
    mutate();
    const t0 = s.trace.length;
    const r1 = engine.layoutTree(s.root, extra ? { ...co, ...extra } : co);
    const r1SamePrev = prevRes ? r1 === prevRes : null;
    const boxes1 = JSON.stringify(summarizeBoxes(r1));
    const r2 = engine.layoutTree(s.root, co);
    const r2SameR1 = r2 === r1;
    const r2SamePrev = prevRes ? r2 === prevRes : null;
    const cap = h.snapshotFields(s.root, co);
    const memoCur = s.nodes.map((n, i) => h.memoMatchLen(n, n.record || null, cap[i]));
    const memoPrev = prevCap ? s.nodes.map((n, i) => h.memoMatchLen(n, n.record || null, prevCap[i])) : [];
    const parts = s.sources().map((src) => mod.styleFieldsPartsSnapshot(src));
    const freshArr = s.sources().map((src) => h.freshArrayParts(src));
    const stats = engine.getStats();
    lines.push(JSON.stringify({
      label,
      r1SamePrev, r2SameR1, r2SamePrev, boxes1,
      passes: stats.layoutPasses, hits: stats.cacheHits, misses: stats.cacheMisses,
      cap, memoCur, memoPrev, parts, freshArr,
      trace: s.trace.slice(t0, t0 + 6000),
    }));
    prevRes = r2;
    prevCap = cap;
  };

  const steps = [
    ['initial', () => {}],
    ['clean-hit', () => {}],
    ['forced-capture', () => {}, { dirtyNodes: [s.root] }],
    ['clean-after-forced', () => {}],
    ['plain-margin-edit', () => { s.refs.plainStyle.marginTop = '11px'; }],
    ['nested-margins-l1-edit', () => { s.refs.m1.marginLeft = '13px'; }],
    ['nested-margins-l2-edit', () => { s.refs.m2.marginRight = '14px'; }],
    ['nested-margins-l3-edit', () => { s.refs.m3.marginTop = '15px'; }],
    ['nested-margins-l4-scalar-edit', () => { s.refs.m4.marginLeft = '16px'; }],
    ['deep-object-value-edit', () => { s.refs.plainStyle.order.b[1] = 99; }],
    ['margin-alias-add', () => { s.refs.plainStyle[' MarginLeft '] = '12px'; }],
    ['vstyle-setProperty-auto', () => { s.refs.vstyle.setProperty('margin-left', 'auto'); }],
    ['vstyle-triple-inplace', () => { s.refs.vstyle._entries[0][1] = '21px'; }],
    ['gp-closure-change', () => { s.set.gp('auto'); }],
    ['gp-closure-revert', () => { s.set.gp('6px'); }],
    ['proxy-override-change', () => { s.set.proxy('22px'); }],
    ['proxy-override-back', () => { s.set.proxy('7px'); }],
    ['typed-word-inplace', () => { s.refs.typedRec.set(makeRecord({ display: 'block', width: 88, height: 20 })); }],
    ['typed-expando-edit', () => { s.refs.typedRec.marginTop = '19px'; }],
    ['identity-swap-equal-values', () => {
      const n = s.nodes[2];
      n.style = { ...n.style, margins: { ...n.style.margins } };
    }],
    ['viewport-change', () => {}, { viewport: { width: 500, height: 400 } }],
    ['invalidate-cache', () => { engine.invalidateCache(); }],
    ['final-clean-hit', () => {}],
  ];
  for (const [label, fn, extra] of steps) pass(label, fn, extra);

  engine.dispose();
  return lines;
}

test('M1096 pinned sha, exports, fn.length and pure ESM/LF surface match fixed BASE_SHA', async () => {
  const { gitSource, currentSource } = await getModules();
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(currentEngine).sort(), Object.keys((await import('../../src/air-layout/engine.mjs'))).sort());
  const curMod = (await getModules()).curMod;
  assert.deepEqual(Object.keys(curMod).sort(), Object.keys(currentEngine).sort());
  for (const name of Object.keys(curMod)) {
    if (typeof curMod[name] === 'function') {
      assert.equal(currentEngine[name].length, curMod[name].length, `${name}.length unchanged`);
    }
  }
  assert.equal(currentSource.includes('\r'), false, 'engine.mjs pure LF');
  assert.equal(/from\s+['"]node:/.test(currentSource), false, 'no node: imports');

  const grabFn = (text, fnName) => {
    const start = text.indexOf(`function ${fnName}(`);
    assert.notEqual(start, -1, `${fnName} found`);
    const nextA = text.indexOf('\nfunction ', start + 1);
    const nextB = text.indexOf('\n  function ', start + 1);
    let end = -1;
    for (const c of [nextA, nextB]) if (c > start && (end === -1 || c < end)) end = c;
    return text.slice(start, end > start ? end : start + 2000);
  };
  for (const fnName of Object.keys(PINNED_FN_SHA256)) {
    const curBody = grabFn(currentSource, fnName);
    const baseBody = grabFn(gitSource, fnName);
    assert.equal(curBody, baseBody, `${fnName} body byte-identical to BASE_SHA`);
    assert.equal(crypto.createHash('sha256').update(curBody, 'utf8').digest('hex'), PINNED_FN_SHA256[fnName], `${fnName} sha256 pin`);
  }
});

test('M1096 multi-round partial, in-place nested, closure/Proxy and record mutations match BASE_SHA baseline', async () => {
  const { baseHMod, curHMod } = await getModules();
  await withInlineAdapter(() => {
    const baseLines = runRichScenario(baseHMod);
    const curLines = runRichScenario(curHMod);
    assert.equal(curLines.length, baseLines.length);
    for (let i = 0; i < baseLines.length; i++) {
      assert.equal(curLines[i], baseLines[i], `step ${i} mismatch: ${baseLines[i].slice(0, 60)}`);
    }
    assert.equal(baseLines.length, 23);

    const parsed = baseLines.map((l) => JSON.parse(l));
    const at = (label) => parsed.find((p) => p.label === label);
    assert.equal(at('clean-hit').r1SamePrev, true, 'clean pass hits result cache');
    assert.equal(at('forced-capture').r1SamePrev, false, 'dirtyNodes forces pass');
    assert.equal(at('nested-margins-l1-edit').r1SamePrev, false, 'l1 nested margins edit misses');
    assert.equal(at('nested-margins-l3-edit').r1SamePrev, false, 'l3 nested margins edit misses');
    assert.equal(at('vstyle-triple-inplace').r1SamePrev, false, 'VStyleDeclaration in-place edit misses');
    assert.equal(at('gp-closure-change').r1SamePrev, false, 'getPropertyValue closure change misses');
    assert.equal(at('proxy-override-change').r1SamePrev, false, 'Proxy override change misses');
    assert.equal(at('typed-word-inplace').r1SamePrev, false, 'record word mutation misses');
    assert.equal(at('identity-swap-equal-values').r2SamePrev, true, 'equal-value identity swap re-hits via compare');
    assert.ok(at('proxy-override-change').trace.includes('pg:marginLeft'), 'Proxy get trap replayed');
    assert.ok(at('proxy-override-change').trace.includes('pk'), 'Proxy ownKeys trap replayed');
    assert.ok(at('initial').parts.some((p) => p.length > 0), 'style parts captured non-empty');
  });
});

test('M1096 slice return flags, compare-sink cursors and getter/trap traces match BASE_SHA baseline', async () => {
  const { baseHMod, curHMod } = await getModules();
  await withInlineAdapter(() => {
    const collect = (mod) => {
      const engine = mod.createLayoutEngine({ layoutWasmModule: SHARED_WASM_MODULE });
      const h = engine.__harness;
      const trace = [];
      const out = [];
      const u32 = makeRecord({ width: 30, height: 10 });
      u32.marginTop = '6px';
      const thrower = {};
      Object.defineProperty(thrower, 'aspectRatio', { enumerable: true, get() { trace.push('throw:get'); throw new Error('boom'); } });
      const gpThrow = { order: 2, getPropertyValue(p) { trace.push('gp:' + p); if (p === 'margin-top') throw new Error('x'); return p === 'order' ? '3' : ''; } };
      const proxyS = new Proxy({ marginTop: '2px', cssText: 'a:b' }, {
        get(t, p, r) { trace.push('pg:' + String(p)); return Reflect.get(t, p, r); },
        ownKeys(t) { trace.push('pk'); return Reflect.ownKeys(t); },
        getOwnPropertyDescriptor(t, p) { return Reflect.getOwnPropertyDescriptor(t, p); },
      });
      const deep = { marginTop: 'd0', margins: { marginTop: 'd1', margins: { marginTop: 'd2', margins: { marginTop: 'd3' } } } };
      const sources = [null, '', 'color:red', 7, {}, { marginTop: '1px', aspectRatio: NaN }, u32, deep, thrower, gpThrow, proxyS];

      for (let i = 0; i < sources.length; i++) {
        const a0 = sources[i];
        const a1 = sources[(i + 2) % sources.length];
        const a2 = sources[(i + 5) % sources.length];
        const ent = h.buildSlice(a0, a1, a2, null, 3);
        const parts = ent.parts;
        const cands = [parts, parts.concat(['tail', 1]), parts.slice(0, Math.max(0, parts.length - 2))];
        if (parts.length >= 2) {
          const m = parts.slice(); m[1] = 'definitely-different'; cands.push(m);
        }
        for (const cand of cands) {
          const t0 = trace.length;
          const hit = h.matchSlice(ent, a0, a1, a2, null, 3);
          const segOut = [];
          for (let s = 0; s < 3; s++) {
            const bs = ent.segs[s];
            const seg = { start: bs.start, end: bs.end, checking: false, sink: bs.sink ? { arr: null, idx: 0, bad: false, push() { this.bad = true; } } : null };
            const src = s === 0 ? a0 : (s === 1 ? a1 : a2);
            const t1 = trace.length;
            const d = h.matchSeg(src, seg, cand);
            segOut.push([d, trace.slice(t1)]);
          }
          out.push(JSON.stringify({ hit, segOut, trace: trace.slice(t0) }));
        }
        for (const start of [0, Math.max(0, parts.length - 2), parts.length]) {
          for (const bad of [false, true]) {
            const arr = parts.concat(['x', 'y']);
            const t2 = trace.length;
            out.push(JSON.stringify([start, bad, h.freshCompareRaw(a0, arr, start, bad), trace.slice(t2)]));
          }
        }
      }

      // Re-entrancy guard check.
      let inner = null;
      let fired = false;
      let segRef = null;
      let partsRef = null;
      const reSrc = { get marginTop() {
        if (!fired) { fired = true; inner = h.matchSeg(reSrc, segRef, partsRef); }
        return '4px';
      } };
      const ent = h.buildSlice(reSrc, null, null, null, 1);
      segRef = ent.segs[0];
      partsRef = ent.parts;
      const outer = h.matchSeg(reSrc, segRef, partsRef);
      out.push(JSON.stringify({ reentrant: { inner, outer, fired } }));

      engine.dispose();
      return out;
    };
    const baseOut = collect(baseHMod);
    const curOut = collect(curHMod);
    assert.equal(curOut.length, baseOut.length);
    for (let i = 0; i < baseOut.length; i++) {
      assert.equal(curOut[i], baseOut[i], `direct slice record ${i} mismatch`);
    }
    assert.ok(curOut.length >= 100, `non-empty direct coverage (${curOut.length})`);
    assert.ok(baseOut[baseOut.length - 1].includes('"matched":false'), 're-entrant inner match refused');
  });
});

test('M1096 mutation negative controls: reference-skip and shallow-skip guards diverge from baseline', async () => {
  const { baseHMod, mutIdMod, mutShMod } = await getModules();
  await withInlineAdapter(() => {
    const baseLines = runRichScenario(baseHMod);
    const mutIdLines = runRichScenario(mutIdMod);
    const mutShLines = runRichScenario(mutShMod);

    assert.equal(baseLines.length, mutIdLines.length);
    assert.equal(baseLines.length, mutShLines.length);

    // Reference-identity skip mutant must diverge on in-place mutations.
    const mutIdDiffs = [];
    for (let i = 0; i < baseLines.length; i++) if (mutIdLines[i] !== baseLines[i]) mutIdDiffs.push(JSON.parse(baseLines[i]).label);
    assert.ok(mutIdDiffs.length >= 3, `identity-skip mutant caught on in-place edits (${mutIdDiffs.join(',')})`);
    assert.ok(mutIdDiffs.includes('plain-margin-edit') || mutIdDiffs.includes('nested-margins-l1-edit'), 'identity-skip mutant produces stale result cache hits');

    // Shallow top-level guard mutant must diverge on nested margins edits.
    const mutShDiffs = [];
    for (let i = 0; i < baseLines.length; i++) if (mutShLines[i] !== baseLines[i]) mutShDiffs.push(JSON.parse(baseLines[i]).label);
    assert.ok(mutShDiffs.length >= 1, `shallow-skip mutant caught (${mutShDiffs.join(',')})`);
    assert.ok(
      mutShDiffs.includes('nested-margins-l1-edit') || mutShDiffs.includes('deep-object-value-edit'),
      `shallow-skip mutant fails nested freshness (${mutShDiffs.join(',')})`,
    );
  });
});
