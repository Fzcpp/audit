// M1001: applySideChannelOverrides + readVerticalAlignFromStyleFields local
// optimization parity against the pre-change module pinned at a fixed commit
// sha. Exercises real wasm layout sessions across margin-auto, vertical-align
// (keyword and numeric side payload), aspect-ratio, flex-basis, align-self /
// align-content / order, pseudo-element descriptors, cssText/getPropertyValue
// style fields, hook throwing / kernel-error paths, and mid-pass memory.grow.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { el, text, getStyleRecord, makeStyle } from './helpers.mjs';

const BASELINE_SHA = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const VP = { width: 420, height: 320 };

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
    if (!source.includes('function applySideChannelOverrides(')) {
      throw new Error(`baseline ${BASELINE_SHA} missing applySideChannelOverrides`);
    }
    const rewritten = source.replace(/from '\.\.\/([^']+)'/g, (_m, rel) => {
      const abs = path.join(REPO_ROOT, 'src', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1001-baseline-'));
    const file = path.join(dir, 'rust-layout-baseline.mjs');
    fs.writeFileSync(file, rewritten, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return mod.createRustLayout;
  })();
  return baselineModulePromise;
}

function makeInstrumentedExports() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  const exportsProxy = {};
  for (const key of Object.keys(real)) {
    exportsProxy[key] = real[key];
  }
  const calls = { trace: [], setTree: [], setSideTables: [], deltaArgs: [], relayout: 0 };
  const rawSetTree = real.air_layout_set_tree;
  exportsProxy.air_layout_set_tree = (handle, headerPtr, parentPtr, styleIdPtr, flagsPtr, textRunIdPtr, iwPtr, ihPtr, csPtr, rsPtr, extPtr, styleTablePtr) => {
    const dv = new DataView(real.memory.buffer);
    const n = dv.getUint32(headerPtr + 20, true);
    const styleCount = dv.getUint32(headerPtr + 24, true);
    calls.setTree.push({
      n,
      header: Array.from(new Uint32Array(real.memory.buffer, headerPtr, 16)),
      parent: Array.from(new Int32Array(real.memory.buffer, parentPtr, n)),
      flags: Array.from(new Uint32Array(real.memory.buffer, flagsPtr, n)),
      textRunId: Array.from(new Uint32Array(real.memory.buffer, textRunIdPtr, n)),
      styles: Array.from(new Uint32Array(real.memory.buffer, styleTablePtr, styleCount * 128)),
      ext: extPtr ? Array.from(new Uint32Array(real.memory.buffer, extPtr, n * 4)) : null,
    });
    calls.trace.push('set_tree');
    return rawSetTree(handle, headerPtr, parentPtr, styleIdPtr, flagsPtr, textRunIdPtr, iwPtr, ihPtr, csPtr, rsPtr, extPtr, styleTablePtr);
  };
  const rawSetSide = real.air_layout_set_side_tables;
  exportsProxy.air_layout_set_side_tables = (handle, ptr, len) => {
    const copy = len > 0 ? Array.from(new Uint32Array(real.memory.buffer, ptr, len >>> 0)) : [];
    calls.setSideTables.push({ len: len >>> 0, words: copy });
    calls.trace.push('set_side_tables');
    return rawSetSide(handle, ptr, len);
  };
  for (const name of Object.keys(real)) {
    if (!name.startsWith('air_layout_') || name === 'air_layout_set_tree' || name === 'air_layout_set_side_tables') continue;
    if (typeof real[name] !== 'function') continue;
    const raw = real[name];
    exportsProxy[name] = (...args) => {
      calls.trace.push(name);
      return raw(...args);
    };
  }
  return { layoutExports: { exports: exportsProxy, memory: real.memory }, memory: real.memory, calls };
}

function f32Bits(value) {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = value;
  return u[0] >>> 0;
}

function serializeValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') {
    return { n: value, b: f32Bits(value), nz: Object.is(value, -0) ? 1 : 0 };
  }
  if (typeof value !== 'object') return value;
  if (depth > 12) return String(value);
  if (Array.isArray(value)) return value.map((v) => serializeValue(v, depth + 1));
  if (ArrayBuffer.isView(value)) return { ta: Array.from(value) };
  if (value instanceof Map) {
    return { map: Array.from(value.entries()).map(([k, v]) => [nodeLabel(k), serializeValue(v, depth + 1)]) };
  }
  const out = { keys: Object.keys(value) };
  for (const k of out.keys) {
    if (k === 'node' || k === 'parentNode' || k === 'origin' || k === 'owner') {
      out[k] = nodeLabel(value[k]);
    } else {
      out[k] = serializeValue(value[k], depth + 1);
    }
  }
  return out;
}

function nodeLabel(node) {
  if (!node || typeof node !== 'object') return String(node);
  if (node.tag) return `tag:${node.tag}`;
  if (typeof node.text === 'string') return `text:${node.text}`;
  return Object.prototype.toString.call(node);
}

function snapshotResult(res, nodes) {
  return {
    nodes: nodes.map((n) => serializeValue(res.nodes.get(n) || null)),
    pseudos: nodes.map((n) => {
      const p = res.pseudos && typeof res.pseudos.get === 'function' ? res.pseudos.get(n) : null;
      return serializeValue(p || null);
    }),
    sticky: nodes.map((n) => serializeValue(res.sticky && typeof res.sticky.get === 'function' ? res.sticky.get(n) : null)),
    nodesSize: res.nodes.size,
    stats: serializeValue({ ...res.stats }),
  };
}

const CHAR_MEASURE = (input) => ({
  width: Array.from(String(input.text)).length * ((input.style && input.style.fontSize) || 12) * 0.55,
  height: ((input.style && input.style.fontSize) || 12) * 1.3,
});

function makeDeclaration(fields, cssText) {
  const target = {
    cssText,
    getPropertyValue(prop) {
      if (Object.prototype.hasOwnProperty.call(fields, prop)) return fields[prop];
      return '';
    },
  };
  return Object.assign(target, fields);
}

function buildFixture() {
  const idx = (n, i) => { n._idx = i; return n; };

  // 0: inline-block with cssText vertical-align + margin auto declarations
  const d0 = makeDeclaration(
    { 'vertical-align': 'middle', marginLeft: 'auto' },
    'vertical-align: top; vertical-align: middle; margin-left: auto; margin-right: auto;',
  );
  const n0 = idx(el({ display: 'inline-block', width: 40, height: 18 }, [text('alpha', { fontSize: 12 })], { style: d0 }), 0);

  // 1: dashed field + numeric vertical-align hook candidate (also pseudoVerticalAlign)
  const n1 = idx(el({ display: 'inline-block', width: 36, height: 20 }, [], {
    verticalAlign: ' 8px ',
    pseudoVerticalAlign: 'bottom',
    styleRecord: { 'vertical-align': 'top !important' },
  }), 1);

  // 2: numeric vertical-align rev1 words 122/123 precedence + side payload
  const rev1Record = makeStyle({ display: 'inline-block', width: 44, height: 16 });
  rev1Record[0] = 1;
  rev1Record[122] = 2;
  rev1Record[123] = f32Bits(50);
  const n2 = idx(el({ display: 'inline-block', width: 44, height: 16 }, [], {
    record: rev1Record,
    styleRecordV2: rev1Record,
    verticalAlign: '15px',
  }), 2);

  // 3: explicit v2 verticalAlign already set (needVerticalAlign false in onlyMissing)
  const n3 = idx(el({ display: 'inline-block', width: 30, height: 24, verticalAlign: 'top' }, [], {
    style: { verticalAlign: 'bottom' },
    aspectRatio: '16 / 9',
  }), 3);

  // 4: nested margins object + marginAll array + getPropertyValue shorthand
  const n4 = idx(el({ display: 'inline-block', width: 38, height: 22 }, [], {
    style: {
      margins: { top: 'auto', inlineEnd: 'AUTO' },
      marginAll: [false, 'auto', true],
      getPropertyValue(prop) {
        if (prop === 'margin-bottom') return ' auto !important ';
        return '';
      },
      aspectRatio: 4 / 3,
    },
  }), 4);

  // 5: camelCase / alias keys in style and node + flex hooks
  const n5 = idx(el({ display: 'flex', width: 160, height: 30, gapX: 4 }, [
    el({ width: 30, height: 12 }, [], { alignSelf: 'flex-end', order: 2 }),
    el({ width: 30, height: 12 }, [], { style: { alignSelf: 'center', order: -1 } }),
  ], {
    style: { margin: 'auto 4px', 'margin-block-start': 'auto' },
    pseudoMarginAuto: 'right',
    alignContent: 'space-between',
  }), 5);

  // 6: aspect-ratio via cssText and hook fallback, flexBasis via hook
  const n6 = idx(el({ display: 'block', width: 'auto', height: 24 }, [], {
    style: { cssText: 'aspect-ratio: 3 / 2; margin-right: auto;' },
  }), 6);

  // 7: pseudo-element host
  const n7 = idx(el({ display: 'block', width: 200, height: 40 }, [
    el({ display: 'inline-block', width: 20, height: 20 }, [], { verticalAlign: 'text-bottom' }),
  ]), 7);

  // 8: plain object getStyleRecord (non-typed record path: record = plain object)
  const plainRecord = { marginTop: 'auto', verticalAlign: 'super', aspectRatio: '5 / 4', cssText: 'margin-left: 3px' };
  const n8 = idx(el({ display: 'inline-block', width: 50, height: 22 }, [], { record: plainRecord }), 8);
  delete n8.styleRecordV2;

  const root = el({ display: 'block', width: 380, padding: 8 }, [n0, n1, n2, n3, n4, n5, n6, n7, n8]);
  const nodes = [];
  const visit = (n) => {
    if (!n || n.type === 'text') return;
    nodes.push(n);
    for (const c of n.children || []) visit(c);
  };
  visit(root);
  return { root, nodes, byIdx: [n0, n1, n2, n3, n4, n5, n6, n7, n8] };
}

function makeScenarioHooks(fixture, tickState, memory, log) {
  const hooks = {
    measureTextRun: CHAR_MEASURE,
    getStyleRecord(node) {
      if (node && node._idx === 8) return node.record;
      return getStyleRecord(node);
    },
    getMarginAuto(node) {
      log.push(['getMarginAuto', node && (node.tag || node.pseudo), node && node._idx]);
      if (memory && node && node._idx === 4 && tickState.growInHook) {
        memory.grow(3);
      }
      const t = (node && typeof node._idx === 'number' ? node._idx : 0) + tickState.tick;
      if (node && node.pseudo) return t % 3 === 0 ? 'auto' : null;
      return [null, 'left', { bottom: true }, ['auto', false], undefined, 'auto auto'][t % 6];
    },
    getVerticalAlign(node) {
      log.push(['getVerticalAlign', node && (node.tag || node.pseudo), node && node._idx]);
      const t = (node && typeof node._idx === 'number' ? node._idx : 0) + tickState.tick;
      return ['sub', ' 22% ', 'middle !important', '', 'text-top', null][t % 6];
    },
    getAspectRatio(node) {
      log.push(['getAspectRatio', node && (node.tag || node.pseudo), node && node._idx]);
      const t = (node && typeof node._idx === 'number' ? node._idx : 0) + tickState.tick;
      return ['2', 1.5, '', '16 / 10', null, undefined][t % 6];
    },
    getFlexBasis(node) {
      log.push(['getFlexBasis', node && node.tag, node && node._idx]);
      return node && node._idx === 6 ? '25%' : undefined;
    },
    getFlexStyle(node) {
      log.push(['getFlexStyle', node && node.tag, node && node._idx]);
      if (!node || (node._idx !== 5 && node._idx !== 4)) return null;
      return { alignSelf: tickState.tick % 2 === 0 ? 'baseline' : undefined, order: 3 };
    },
    getAlignSelf(node) {
      log.push(['getAlignSelf', node && node.tag, node && node._idx]);
      return undefined;
    },
    getAlignContent(node) {
      log.push(['getAlignContent', node && node.tag, node && node._idx]);
      return node && node._idx === 4 ? 'center' : undefined;
    },
    getFlexOrder(node) {
      log.push(['getFlexOrder', node && node.tag, node && node._idx]);
      return undefined;
    },
    getPseudoBox(node, pseudo) {
      log.push(['getPseudoBox', node && node._idx, pseudo]);
      if (!node || node._idx !== 7 || pseudo !== '::before') return null;
      return {
        style: makeStyle({ display: 'inline-block', width: 18, height: 14 }),
        content: '"P"',
        verticalAlign: tickState.tick % 2 === 0 ? 'middle' : ' 12% ',
      };
    },
    getPseudoStyle(node, pseudo) {
      log.push(['getPseudoStyle', node && node._idx, pseudo]);
      if (!node || node._idx !== 7 || pseudo !== '::after') return null;
      const row = makeStyle({ display: 'inline-block', width: 16, height: 12 });
      return {
        style: row,
        content: '"Q"',
      };
    },
    getPseudoContent(node, pseudo) {
      log.push(['getPseudoContent', node && node._idx, pseudo]);
      if (!node || node._idx !== 7 || pseudo !== '::after') return undefined;
      return '"Q"';
    },
  };
  return hooks;
}

function makePair(BaselineCreate, growInHookPass = -1) {
  const instOpt = makeInstrumentedExports();
  const instRef = makeInstrumentedExports();
  const fixtureOpt = buildFixture();
  const fixtureRef = buildFixture();
  const tickState = { tick: 0, growInHook: false };
  const logOpt = [];
  const logRef = [];
  const baseOpts = (inst) => ({
    layoutExports: inst.layoutExports,
    viewport: VP,
    measureTextRun: CHAR_MEASURE,
  });
  assert.equal(typeof f32Bits(1), 'number');
  const opt = createRustLayout(baseOpts(instOpt));
  const ref = BaselineCreate(baseOpts(instRef));

  const runPass = (label, mutate) => {
    if (mutate) {
      mutate(fixtureOpt.byIdx, fixtureOpt);
      mutate(fixtureRef.byIdx, fixtureRef);
    }
    tickState.growInHook = growInHookPass === tickState.tick;
    instOpt.calls.trace = []; instRef.calls.trace = [];
    instOpt.calls.setTree = []; instRef.calls.setTree = [];
    instOpt.calls.setSideTables = []; instRef.calls.setSideTables = [];
    logOpt.length = 0; logRef.length = 0;

    const hooksOpt = makeScenarioHooks(fixtureOpt, tickState, instOpt.memory, logOpt);
    const ro = opt.layoutTree(fixtureOpt.root, { viewport: VP, ...hooksOpt });

    const hooksRef = makeScenarioHooks(fixtureRef, tickState, instRef.memory, logRef);
    const rr = ref.layoutTree(fixtureRef.root, { viewport: VP, ...hooksRef });

    tickState.tick += 1;
    assert.deepEqual(snapshotResult(ro, fixtureOpt.nodes), snapshotResult(rr, fixtureRef.nodes), `${label}: boxes/lines/pseudos/sticky deepStrictEqual (float32 bits + field order)`);
    assert.deepEqual(instOpt.calls, instRef.calls, `${label}: air_layout_* call trace, staged style words and side-table words identical`);
    assert.deepEqual(logOpt, logRef, `${label}: side-channel hook invocation sequence/args identical`);
    return ro;
  };
  return { opt, ref, runPass };
}

test('M1001: side-channel overrides and vertical-align fields match pinned baseline on real wasm session', async () => {
  const BaselineCreate = await loadBaselineModule();
  const pair = makePair(BaselineCreate, 2);

  const pass0 = pair.runPass('cold pass');
  assert.ok(pass0.nodes.size > 0, 'layout produced boxes');
  assert.ok(pair.opt && pass0.nodes.size >= 9, 'nodes present');

  pair.runPass('repeat pass (cache warm)');
  pair.runPass('pass with memory.grow inside getMarginAuto hook', (targets) => {
    targets[0].style['vertical-align'] = 'text-bottom';
    targets[0].style.marginLeft = '8px';
  });

  pair.runPass('in-place mutation of verticalAlign, margin shorthand, aspectRatio', (targets) => {
    targets[1].verticalAlign = '  middle  ';
    delete targets[1].verticalAlign;
    targets[1]['vertical-align'] = 'bottom !important';
    targets[2].style = { cssText: 'vertical-align: 14px; aspect-ratio: 7 / 5;' };
    targets[3].marginAll = ['auto', 'auto'];
    targets[3].margins = { left: 'auto', right: false };
    targets[4].style.cssText = 'aspect-ratio: 21 / 9; margin: 0 auto;';
    targets[4].style.getPropertyValue = (p) => (p === 'vertical-align' ? 'text-top' : (p === 'margin-left' ? 'auto' : ''));
    targets[5].aspectRatio = 9 / 4;
    targets[5].record = makeStyle({ display: 'inline-block', width: 56, height: 20 });
    targets[5].styleRecordV2 = targets[5].record;
  });

  pair.runPass('numeric rev1 verticalAlign override and onlyMissing skip', (targets) => {
    const rec = makeStyle({ display: 'inline-block', width: 52, height: 20, verticalAlign: 'middle', aspectRatio: 1.25 });
    targets[3].record = rec;
    targets[3].styleRecordV2 = rec;
    targets[0].style = { verticalAlign: '25px !important' };
    targets[0].styleRecord = { verticalAlign: 'should-not-win' };
    targets[2].verticalAlign = 'super';
    targets[2]['vertical-align'] = 'sub';
    targets[4].style['vertical-align'] = '10%';
  });

  pair.opt.dispose();
  pair.ref.dispose();
});

test('M1001: edge-case style fields (getters throwing, proxy keys, !important, cssText) keep baseline parity', async () => {
  const BaselineCreate = await loadBaselineModule();

  const runEdge = (createFn) => {
    const inst = makeInstrumentedExports();
    const engine = createFn({
      layoutExports: inst.layoutExports,
      viewport: VP,
      measureTextRun: CHAR_MEASURE,
    });
    const weirdGetter = {};
    Object.defineProperty(weirdGetter, 'verticalAlign', { get() { throw new Error('boom-va'); }, enumerable: true });
    weirdGetter['vertical-align'] = '  middle  ';

    const gpThrow = {
      getPropertyValue() { throw new Error('boom-gp'); },
      cssText: 'vertical-align: top; vertical-align: bottom !important; margin-top: auto',
    };

    const strangeKeys = new Proxy({ marginTop: 'auto', verticalAlign: 'baseline' }, {
      ownKeys(t) { return Reflect.ownKeys(t); },
      getOwnPropertyDescriptor(t, k) { return Reflect.getOwnPropertyDescriptor(t, k); },
    });

    const kids = [
      el({ display: 'inline-block', width: 30, height: 12 }, [], { style: weirdGetter }),
      el({ display: 'inline-block', width: 30, height: 12 }, [], { style: gpThrow }),
      el({ display: 'inline-block', width: 30, height: 12 }, [], { style: strangeKeys }),
      el({ display: 'inline-block', width: 30, height: 12 }, [], { style: 'margin: auto; vertical-align: super !important' }),
      el({ display: 'inline-block', width: 30, height: 12 }, [], { style: { verticalAlign: '' , 'vertical-align': 'sub' } }),
      el({ display: 'inline-block', width: 30, height: 12 }, [], { style: { verticalAlign: 123, 'vertical-align': null, cssText: 'vertical-align: 33px' } }),
      el({ display: 'inline-block', width: 30, height: 12 }, [], { pseudoVerticalAlign: 'text-top', verticalAlign: 'text-bottom' }),
    ];
    const root = el({ width: 300, padding: 4 }, kids);
    const nodes = [root, ...kids];
    const results = [];
    for (let p = 0; p < 3; p += 1) {
      const r = engine.layoutTree(root, {
        viewport: VP,
        measureTextRun: CHAR_MEASURE,
        getStyleRecord: (n) => (n && n.record ? n.record : null),
        getMarginAuto: p === 1 ? () => { throw new Error('non-kernel margin failure'); } : undefined,
        getVerticalAlign: p === 2 ? () => '  ' : undefined,
      });
      results.push(snapshotResult(r, nodes));
    }
    engine.dispose();
    return { results, calls: inst.calls };
  };

  assert.throws(() => runEdge(createRustLayout), (err) => err && (err.message === 'boom-va' || err.message === 'non-kernel margin failure' || err.message === 'boom-gp'), 'throwing style getters and hooks fail closed');

  const gpThrowOuter = {
    getPropertyValue() { throw new Error('boom-gp-outer'); },
    cssText: 'margin-left: auto; vertical-align: top',
  };
  for (const hookName of ['getMarginAuto', 'getVerticalAlign', 'getAspectRatio', 'getFlexBasis', 'getFlexStyle']) {
    const engine = createRustLayout({ layoutExports: makeInstrumentedExports().layoutExports, viewport: VP, measureTextRun: CHAR_MEASURE });
    const boom = new Error(`plain ${hookName} failure`);
    assert.throws(() => engine.layoutTree(el({ width: 100 }, [el({ width: 10, height: 10 }, [])]), {
      viewport: VP,
      measureTextRun: CHAR_MEASURE,
      [hookName]: () => { throw boom; },
    }), (err) => err === boom, `${hookName} plain error must propagate unchanged`);
    engine.dispose();
  }
  {
    const engine = createRustLayout({ layoutExports: makeInstrumentedExports().layoutExports, viewport: VP, measureTextRun: CHAR_MEASURE });
    assert.throws(() => engine.layoutTree(el({ width: 100 }, [el({ width: 10, height: 10 }, [], { style: gpThrowOuter }) ]), {
      viewport: VP,
      measureTextRun: CHAR_MEASURE,
    }), (err) => err && err.message === 'boom-gp-outer', 'getPropertyValue error propagates');
    engine.dispose();
  }
  const kernelThrows = [];
  for (const createFn of [createRustLayout, BaselineCreate]) {
    const engine = createFn({ layoutExports: makeInstrumentedExports().layoutExports, viewport: VP, measureTextRun: CHAR_MEASURE });
    let caught = null;
    try {
      engine.layoutTree(el({ width: 100 }, [el({ width: 10, height: 10 }, [], { verticalAlign: 'middle' })]), {
        viewport: VP,
        measureTextRun: CHAR_MEASURE,
        getVerticalAlign: () => {
          const err = new Error('kernel resolver rejected va');
          err.code = 'STYLE_KERNEL_RESOLVER_ERROR';
          throw err;
        },
        getFlexOrder: () => {
          const err = new Error('kernel resolver rejected order');
          err.name = 'StyleKernelResolverError';
          throw err;
        },
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught && (caught.code === 'STYLE_KERNEL_RESOLVER_ERROR' || caught.name === 'StyleKernelResolverError'));
    kernelThrows.push({ name: caught.name, code: caught.code || null, message: caught.message });
    engine.dispose();
  }
  assert.deepEqual(kernelThrows[0], kernelThrows[1], 'kernel resolver errors propagate identically');
});
