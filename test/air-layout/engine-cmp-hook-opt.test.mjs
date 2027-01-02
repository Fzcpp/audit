import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import * as importedCurrent from '../../src/air-layout/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_SHA = '2eecb37d3a164a112b383f95e05034d8eca64b72';
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

const HARNESS_PROP = `
    __harness: {
      buildNodeStyleSlice: (a0, a1, a2, a3, n) => buildNodeStyleSlice(a0, a1, a2, a3, n),
      matchNodeStyleSlice: (ent, a0, a1, a2, a3, n) => matchNodeStyleSlice(ent, a0, a1, a2, a3, n),
      matchWalkSeg: (src, seg, entParts) => matchWalkSeg(src, seg, entParts),
      matchMemoNodeStyleSlice: (node, record, cachedFields) => matchMemoNodeStyleSlice(node, record, cachedFields),
      pushMemoNodeStyleSlice: (node, record, sink) => pushMemoNodeStyleSlice(node, record, sink),
      freshToArray: (src, out) => styleFieldsPartsFresh(src, out, 0),
      callRecorded: (fn, isPseudo, args, thisArg) => {
        const rec = new Array(hookSources.length).fill(null);
        const hookName = isPseudo ? 'getPseudoStyle' : 'getAspectRatio';
        const wrapped = buildRecordingOptions({ [hookName]: fn }, rec)[hookName];
        const v = Reflect.apply(wrapped, thisArg, args);
        return { v, log: rec[hookSources.indexOf(hookName)], replay: replayLogMatches(fn, rec[hookSources.indexOf(hookName)]) };
      },
      cacheParts: () => (cache && cache.parts ? cache.parts : null),
      tryReuse: (rootNode, co) => tryReuse(cache ? cache.parts : null, rootNode, co),
    },`;

const MODULE_EXPORTS = `
export {
  styleFieldsPartsFresh as __styleFieldsPartsFresh,
  styleFieldsPartsFreshCompare as __styleFieldsPartsFreshCompare,
  makeSegCompareSink as __makeSegCompareSink,
  cmpPush2 as __cmpPush2,
};
`;

function rewriteSource(source, injectHarness) {
  const normalized = source.replace(/\r\n?/g, '\n');
  const rewritten = normalized
    .replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
  if (!injectHarness) return rewritten + MODULE_EXPORTS;
  const anchor = '    name: LAYOUT_ENGINE_NAME,';
  const idx = rewritten.indexOf(anchor);
  assert.notEqual(idx, -1, 'harness anchor found');
  return rewritten.slice(0, idx + anchor.length) + HARNESS_PROP + rewritten.slice(idx + anchor.length) + MODULE_EXPORTS;
}

async function loadFromSource(source, tag) {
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

const baseMod = await loadFromSource(rewriteSource(baselineSource, true), 'm1011-base');
const curMod = await loadFromSource(rewriteSource(currentSource, true), 'm1011-cur');

function snapshotValue(value, seen = new Map(), depth = 0) {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (Object.is(value, -0)) return '-0';
    return value;
  }
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') return '[fn]';
    return value;
  }
  if (seen.has(value)) return `[ref:${seen.get(value)}]`;
  seen.set(value, seen.size);
  if (depth > 12) return '[deep]';
  if (Array.isArray(value)) return value.map((v) => snapshotValue(v, seen, depth + 1));
  if (value instanceof Map) {
    return { map: Array.from(value, ([k, v]) => [snapshotValue(k, seen, depth + 1), snapshotValue(v, seen, depth + 1)]) };
  }
  if (value instanceof Set) return { set: Array.from(value, (v) => snapshotValue(v, seen, depth + 1)) };
  if (ArrayBuffer.isView(value)) return { ta: Array.from(value) };
  if (value instanceof ArrayBuffer) return { ab: Array.from(new Uint8Array(value)) };
  const out = {};
  for (const k of Object.keys(value)) {
    const v = value[k];
    if (typeof v === 'function') {
      out[k] = '[fn]';
      continue;
    }
    out[k] = snapshotValue(v, seen, depth + 1);
  }
  return out;
}

function snapshotBoxes(result) {
  const out = [];
  for (const [node, box] of result.nodes) {
    out.push([node && (node._label || node.tag) || 'node', snapshotValue(box)]);
  }
  return out;
}

const DIRECT_SAMPLE_KEYS = [
  'aspectRatio', 'aspect-ratio', 'verticalAlign', 'vertical-align',
  'textOverflow', 'text-overflow', 'alignSelf', 'align-self', 'alignContent', 'align-content',
  'order', 'tableLayout', 'table-layout', 'borderCollapse', 'border-collapse', 'borderSpacing',
  'border-spacing', 'captionSide', 'caption-side', 'emptyCells', 'empty-cells', 'margin',
  'top', 'mt', 'marginTop', 'margin-top', 'right', 'mr', 'marginRight', 'margin-right',
  'bottom', 'mb', 'marginBottom', 'margin-bottom', 'left', 'ml', 'marginLeft', 'margin-left',
  'block-start', 'block-end', 'inline-start', 'inline-end', 'marginAll', 'margins',
];
const GP_SAMPLE_PROPS = [
  'aspect-ratio', 'vertical-align', 'text-overflow', 'align-self', 'align-content', 'order',
  'table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
];

function makeSourceFactory(trace) {
  const u32 = new Uint32Array(128);
  u32[0] = 2;
  u32[4] = 0x7fc00000;
  const f32 = new Float32Array(u32.buffer);
  return [
    null,
    undefined,
    '',
    'color: red; display: block',
    123,
    true,
    { aspectRatio: '16 / 9', marginTop: 4, marginLeft: 0, cssText: 'padding: 1px' },
    { aspectRatio: NaN, order: -0, verticalAlign: 0, margin: '2px 3px', cssText: '' },
    {
      aspectRatio: { value: 4, unit: 3 },
      marginTop: [1, 'px', 2],
      alignSelf: { u32, f32 },
      verticalAlign: new Int32Array([3, 4, 5]),
      margins: { marginTop: 9, ' margin-left ': '5px', cssText: 'm:1' },
    },
    {
      ...Object.fromEntries(DIRECT_SAMPLE_KEYS.map((k, i) => [k, i % 3 === 0 ? `${i}px` : i % 3 === 1 ? i * 0.5 : true])),
      'Margin-Top': '7px',
      ' MARGIN-LEFT ': '8px',
      ' marginAll ': '9px',
      nonAlias: 'ignore',
      cssText: 'display:flex',
      getPropertyValue(prop) {
        trace.push(['gp', prop]);
        if (prop === 'margin-top') return '10px';
        if (prop === 'aspect-ratio') return '  ';
        if (prop === 'order') return 42;
        if (prop === 'vertical-align') throw new Error('gp boom');
        return '';
      },
      margins: {
        marginBottom: '11px',
        margins: { marginRight: '12px', margins: { marginLeft: '13px', margins: { marginTop: '14px' } } },
      },
    },
    {
      cssText: 'outer',
      getPropertyValue(prop) {
        trace.push(['gp-only', prop]);
        return prop === GP_SAMPLE_PROPS[0] ? '1 / 2' : '';
      },
    },
  ];
}

function makeThrowingVariants(trace) {
  const list = [];
  const throwingKey = { marginTop: 1 };
  Object.defineProperty(throwingKey, 'marginLeft', {
    enumerable: true,
    get() { trace.push(['get-marginLeft']); throw new Error('getter-left-boom'); },
  });
  throwingKey.cssText = 'after-getter';
  list.push(throwingKey);

  const throwingCss = { marginTop: 3 };
  Object.defineProperty(throwingCss, 'cssText', {
    get() { trace.push(['get-cssText']); throw new Error('css-boom'); },
  });
  list.push(throwingCss);

  const throwingGpGetter = { marginTop: 5 };
  Object.defineProperty(throwingGpGetter, 'getPropertyValue', {
    get() { trace.push(['get-gp']); throw new Error('gp-getter-boom'); },
  });
  list.push(throwingGpGetter);

  const proxySource = new Proxy({ marginTop: 6, cssText: 'p:1' }, {
    get(target, prop, receiver) {
      trace.push(['proxy-get', String(prop)]);
      if (prop === 'borderSpacing') throw new Error('proxy-borderSpacing-boom');
      if (prop === 'margins') throw new Error('proxy-margins-boom');
      return Reflect.get(target, prop, receiver);
    },
    ownKeys(target) {
      trace.push(['proxy-ownKeys']);
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, prop) {
      trace.push(['proxy-desc', String(prop)]);
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  list.push(proxySource);

  const cyc = { marginTop: 1, cssText: 'cyc' };
  cyc.margins = cyc;
  list.push(cyc);
  const twoCycleA = { marginLeft: 2 };
  const twoCycleB = { marginRight: 3, margins: twoCycleA };
  twoCycleA.margins = twoCycleB;
  list.push(twoCycleA);

  return list;
}

function mutatePartsVariants(parts) {
  const variants = [parts, parts.slice(), parts.concat(['extra', 1])];
  if (parts.length >= 2) {
    const shorter = parts.slice(0, parts.length - 2);
    variants.push(shorter, parts.slice(0, parts.length - 1));
    const swapVal = parts.slice();
    swapVal[1] = typeof swapVal[1] === 'number' ? 'mismatch-str' : 999123;
    variants.push(swapVal);
    const nanVal = parts.slice();
    nanVal[1] = NaN;
    variants.push(nanVal);
    const negZero = parts.slice();
    negZero[1] = -0;
    variants.push(negZero);
  }
  return variants;
}

test('M1011 baseline and current module export surfaces match', () => {
  assert.deepEqual(Object.keys(curMod).filter((k) => !k.startsWith('__')).sort(), Object.keys(importedCurrent).sort());
  assert.deepEqual(
    Object.keys(baseMod).filter((k) => !k.startsWith('__')).sort(),
    Object.keys(curMod).filter((k) => !k.startsWith('__')).sort(),
  );
});

test('M1011 styleFieldsPartsFreshCompare matches baseline on slice match, sink state, and getter order', () => {
  const makeTraceA = [];
  const makeTraceB = [];
  const sourcesA = [...makeSourceFactory(makeTraceA), ...makeThrowingVariants(makeTraceA)];
  const sourcesB = [...makeSourceFactory(makeTraceB), ...makeThrowingVariants(makeTraceB)];
  const baseEngine = baseMod.createLayoutEngine({});
  const curEngine = curMod.createLayoutEngine({});
  const bh = baseEngine.__harness;
  const ch = curEngine.__harness;

  let checks = 0;
  try {
    for (let i = 0; i < sourcesA.length; i++) {
      for (let j = 0; j < sourcesA.length; j++) {
        const a0 = sourcesA[i];
        const a1 = sourcesB[j];
        const a2 = sourcesA[(i + j + 3) % sourcesA.length];
        const a3 = null;
        const n = 3;

        const baseEnt = bh.buildNodeStyleSlice(a0, a1, a2, a3, n);
        const curEnt = ch.buildNodeStyleSlice(a0, a1, a2, a3, n);
        assert.deepEqual(snapshotValue(curEnt.parts), snapshotValue(baseEnt.parts));

        for (const candidate of mutatePartsVariants(baseEnt.parts)) {
          const bEnt = { ...baseEnt, parts: candidate };
          const cEnt = { ...curEnt, parts: candidate.map((v) => v) };
          const a0B = makeTraceA.length;
          const b0B = makeTraceB.length;
          const bHit = bh.matchNodeStyleSlice(bEnt, a0, a1, a2, a3, n);
          const aTraceB = makeTraceA.slice(a0B);
          const bTraceB = makeTraceB.slice(b0B);
          const a0C = makeTraceA.length;
          const b0C = makeTraceB.length;
          const cHit = ch.matchNodeStyleSlice(cEnt, a0, a1, a2, a3, n);
          assert.equal(cHit, bHit, `matchNodeStyleSlice mismatch at i=${i} j=${j}`);
          assert.deepEqual(makeTraceA.slice(a0C), aTraceB, 'getter/trap sequence A mismatch');
          assert.deepEqual(makeTraceB.slice(b0C), bTraceB, 'getter/trap sequence B mismatch');
          checks++;
        }

        const segB = baseEnt.segs[0];
        const probeOffsets = [segB.start, Math.max(0, segB.start - 2), Math.max(0, segB.end - 2)];
        for (const off of probeOffsets) {
          for (const badInit of [false, true]) {
            const bSink = baseMod.__makeSegCompareSink();
            const cSink = curMod.__makeSegCompareSink();
            bSink.arr = baseEnt.parts;
            cSink.arr = curEnt.parts;
            bSink.idx = off;
            cSink.idx = off;
            bSink.bad = badInit;
            cSink.bad = badInit;
            const ta0 = makeTraceA.length;
            baseMod.__styleFieldsPartsFresh(a0, bSink, 0);
            const baseTrace = makeTraceA.slice(ta0);
            const tb0 = makeTraceA.length;
            curMod.__styleFieldsPartsFreshCompare(a0, cSink, 0);
            assert.equal(cSink.bad, bSink.bad, `sink.bad mismatch i=${i}`);
            assert.equal(cSink.idx, bSink.idx, `sink.idx mismatch i=${i} off=${off}`);
            assert.deepEqual(makeTraceA.slice(tb0), baseTrace, 'getter order mismatch in compare sink');
            checks++;
          }
        }
      }
    }

    const directSources = makeSourceFactory([]);
    for (const src of directSources) {
      const parts = [];
      bh.freshToArray(src, parts);
      for (let start = 0; start <= parts.length; start += Math.max(1, parts.length - 1)) {
        for (const extra of [0, 2, 4]) {
          const arr = parts.concat(new Array(extra).fill('tail'));
          const s1 = { arr, idx: start, bad: false };
          const s2 = { arr: arr.slice(), idx: start, bad: false };
          baseMod.__styleFieldsPartsFreshCompare(src, s1, 0);
          curMod.__styleFieldsPartsFreshCompare(src, s2, 0);
          assert.equal(s2.bad, s1.bad);
          assert.equal(s2.idx, s1.idx);
          checks++;
        }
      }
    }
  } finally {
    baseEngine.dispose();
    curEngine.dispose();
  }
  assert.ok(checks > 2000, `expected broad differential coverage, got ${checks}`);
});

test('M1011 node memo slice and tryReuse field comparison parity across in-place mutations', () => {
  const run = (mod) => {
    const engine = mod.createLayoutEngine({ layoutWasmBytes: WASM_BYTES });
    const h = engine.__harness;
    const events = [];
    const rec = encodeStyleRecordV2({ display: 'block', width: 100, height: 20 });
    const mkNode = () => ({
      nodeType: 1,
      tag: 'div',
      style: { marginTop: 4, aspectRatio: '16 / 9', cssText: 'display:block' },
      record: null,
      childNodes: [],
    });
    const node = mkNode();
    node.record = rec;
    const out1 = [];
    h.pushMemoNodeStyleSlice(node, rec, out1);
    events.push(snapshotValue(out1));

    const cachedFields = [];
    h.pushMemoNodeStyleSlice(node, rec, cachedFields);
    const checkMemo = (label) => {
      const matched = h.matchMemoNodeStyleSlice(node, rec, cachedFields);
      const full = [];
      h.pushMemoNodeStyleSlice(node, rec, full);
      events.push([label, matched, snapshotValue(full)]);
    };
    checkMemo('clean');
    node.style.marginTop = NaN;
    checkMemo('nan-margin');
    node.style.marginTop = -0;
    checkMemo('negzero-margin');
    node.style[' margin-right '] = '6px';
    checkMemo('spaced-alias');
    node.style.cssText = 'display:flex';
    checkMemo('css-change');
    node.style.getPropertyValue = (p) => (p === 'margin-top' ? '12px' : '');
    checkMemo('gp-added');
    node.style.margins = { marginBottom: 7, margins: { marginLeft: 8 } };
    checkMemo('nested-margins');
    node.style.margins.margins.margins = { margins: { marginTop: 99 } };
    checkMemo('deep-margins');
    return events;
  };
  assert.deepEqual(snapshotValue(run(curMod)), snapshotValue(run(baseMod)));
});

function buildLayoutTree() {
  const styleRecordV2 = encodeStyleRecordV2({
    display: 'flex',
    flexDirection: 'row',
    width: 320,
    height: 180,
    paddingTop: 4,
    paddingLeft: 6,
  });
  const childRec = encodeStyleRecordV2({ display: 'block', width: 60, height: 24, marginTop: 2 });
  const textRec = encodeStyleRecordV2({ display: 'inline', fontSize: 14 });
  const t1 = { nodeType: 3, _label: 't1', text: 'hello layout', data: 'hello layout', styleRecordV2: textRec };
  const c1 = {
    nodeType: 1,
    _label: 'c1',
    tag: 'div',
    styleRecordV2: childRec,
    style: { marginTop: 3, aspectRatio: '4 / 3', ' margin-left ': '2px' },
    childNodes: [t1],
  };
  const c2 = {
    nodeType: 1,
    _label: 'c2',
    tag: 'img',
    styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 50, height: 30 }),
    style: { verticalAlign: 'middle' },
    childNodes: [],
  };
  const root = {
    nodeType: 1,
    _label: 'root',
    tag: 'div',
    styleRecordV2,
    style: { cssText: 'display:flex', margin: '4px' },
    childNodes: [c1, c2],
  };
  return { root, c1, c2, t1 };
}

function makeHooks(trace, variant, factoryTag) {
  const wrap = (name, impl) => {
    if (variant === 'throw-arg-count' && name === 'getTableStyle') {
      return function hooked(...args) {
        trace.push([factoryTag, name, args.length, snapshotValue(args)]);
        return impl.apply(this, args);
      };
    }
    return function hooked(a0, a1) {
      trace.push([factoryTag, name, arguments.length, snapshotValue(a0), snapshotValue(a1)]);
      return impl(a0, a1);
    };
  };
  return {
    getFlexBasis: wrap('getFlexBasis', () => null),
    getMarginAuto: wrap('getMarginAuto', (_node, pseudo) => (variant === 'alt-replay' && pseudo ? { left: 'auto' } : null)),
    getVerticalAlign: wrap('getVerticalAlign', () => (variant === 'alt-replay' ? 'top' : null)),
    getAspectRatio: wrap('getAspectRatio', (node) => (node && node.tag === 'img' ? '2 / 1' : null)),
    getIntrinsicSize: wrap('getIntrinsicSize', (node) => (node && node.tag === 'img' ? { width: 64, height: 32 } : null)),
    getPseudoStyle: wrap('getPseudoStyle', (origin, pseudo) => {
      if (origin && origin._label === 'c1' && pseudo === '::before') {
        return encodeStyleRecordV2({ display: 'block', width: 20, height: 10, content: '"p"' });
      }
      return null;
    }),
    getPseudoContent: wrap('getPseudoContent', (_origin, pseudo) => (pseudo === '::before' ? '"p"' : null)),
    getRootFontSize: wrap('getRootFontSize', () => 16),
    getTableSpan: wrap('getTableSpan', () => null),
  };
}

function runLayoutScenario(mod) {
  const trace = [];
  const layoutWasmBytes = WASM_BYTES;
  const engine = mod.createLayoutEngine({ layoutWasmBytes });
  const { root, c1 } = buildLayoutTree();
  const vp = { width: 800, height: 600 };
  const steps = [];

  const makeCallOpts = (tag, hooks) => ({
    viewport: vp,
    ...Object.fromEntries(Object.entries(hooks).filter(([, v]) => typeof v === 'function')),
  });

  const h0 = makeHooks(trace, 'base', 'A');
  const r1 = engine.layoutTree(root, makeCallOpts('p1', h0));
  steps.push({ step: 'p1', boxes: snapshotBoxes(r1), stats: engine.getStats(), trace: trace.splice(0) });

  const h1 = makeHooks(trace, 'base', 'B');
  const r2 = engine.layoutTree(root, makeCallOpts('p2', h1));
  steps.push({ step: 'p2', sameRef: r2 === r1, boxes: snapshotBoxes(r2), stats: engine.getStats(), trace: trace.splice(0) });

  const h2 = makeHooks(trace, 'alt-replay', 'C');
  const r3 = engine.layoutTree(root, makeCallOpts('p3', h2));
  steps.push({ step: 'p3', sameRef: r3 === r2, boxes: snapshotBoxes(r3), stats: engine.getStats(), trace: trace.splice(0) });

  c1.style.marginTop = 11;
  c1.style[' MARGIN-RIGHT '] = '9px';
  c1.style.margins = { marginBottom: 5 };
  const h3 = makeHooks(trace, 'base', 'D');
  const r4 = engine.layoutTree(root, makeCallOpts('p4', h3));
  steps.push({ step: 'p4', sameRef: r4 === r3, boxes: snapshotBoxes(r4), stats: engine.getStats(), trace: trace.splice(0) });

  const h4 = makeHooks(trace, 'base', 'E');
  const r5 = engine.layoutTree(root, makeCallOpts('p5', h4));
  steps.push({ step: 'p5', sameRef: r5 === r4, boxes: snapshotBoxes(r5), stats: engine.getStats(), trace: trace.splice(0) });

  const hookLogs = engine.__harness.cacheParts()?.hookCalls ?? null;
  engine.dispose();
  return { steps, hookLogs: snapshotValue(hookLogs) };
}

test('M1011 layoutTree words/boxes and hook call/replay traces match baseline SHA', () => {
  const b = runLayoutScenario(baseMod);
  const c = runLayoutScenario(curMod);
  assert.deepEqual(c.steps, b.steps);
  assert.deepEqual(c.hookLogs, b.hookLogs);

  const directCur = importedCurrent.createLayoutEngine({ layoutWasmBytes: WASM_BYTES });
  const { root } = buildLayoutTree();
  const trace = [];
  const r = directCur.layoutTree(root, {
    viewport: { width: 800, height: 600 },
    ...makeHooks(trace, 'base', 'direct'),
  });
  assert.ok(r.nodes.size >= 3);
  assert.ok(trace.some((e) => e[1] === 'getPseudoStyle'));
  assert.ok(trace.some((e) => e[1] === 'getAspectRatio'));
  directCur.dispose();
});

test('M1011 recordedHookCall and recordedPseudoHookCall forward exact args, this, return and logs', () => {
  const argTuples = [[], [1], [1, 2], [1, 2, 3], [NaN, -0, undefined], ['node', '::before', 'extra'], [null, null]];
  for (const isPseudo of [false, true]) {
    for (const shouldThrow of [false, true]) {
      const bEvents = [];
      const cEvents = [];
      const runSet = (mod, events) => {
        const engine = mod.createLayoutEngine({});
        try {
          const calls = [];
          const fn = function (...args) {
            calls.push({ len: args.length, args: snapshotValue(args), self: snapshotValue(thisArg) });
            if (shouldThrow) throw new Error('hook-throw');
            return { echo: snapshotValue(args), len: args.length };
          };
          const thisArg = { label: 'this-obj' };
          for (const tuple of argTuples) {
            try {
              const r = engine.__harness.callRecorded(fn, isPseudo, tuple, thisArg);
              events.push({ ok: true, v: snapshotValue(r.v), log: snapshotValue(r.log), replay: r.replay });
            } catch (err) {
              events.push({ ok: false, msg: err && err.message });
            }
            events.push({ calls: calls.splice(0) });
          }
        } finally {
          engine.dispose();
        }
      };
      runSet(baseMod, bEvents);
      runSet(curMod, cEvents);
      assert.deepEqual(cEvents, bEvents, `isPseudo=${isPseudo} throw=${shouldThrow}`);
    }
  }
});
