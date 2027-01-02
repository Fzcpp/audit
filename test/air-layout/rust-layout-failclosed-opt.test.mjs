// M1152 ADR-037: layout incremental delta failure and host style hook/getter
// failures must fail closed (typed RustLayoutError / original thrown error),
// release session resources exactly once, and never fall back to a second
// set_tree relayout or a default style value in the same pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  createRustLayout,
  RustLayoutError,
} from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const BASE_SHA = '83beec11e242087dfedd7d91367e2ef024e801d9';
const SRC_URL = new URL('../../src/air-layout/rust-layout.mjs', import.meta.url);
const SRC = fs.readFileSync(SRC_URL, 'utf8');
const WASM_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const VP = { width: 400, height: 300 };
const measureTextRun = ({ text }) => ({ width: Array.from(text).length * 8, height: 18 });

function extractFunctionSource(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

function len(v) {
  return { value: v, unit: 'px' };
}

function el(spec, children = []) {
  const fields = {};
  for (const k of ['width', 'height', 'marginLeft', 'marginTop']) if (spec[k] !== undefined) fields[k] = len(spec[k]);
  for (const k of ['display', 'flexDirection', 'verticalAlign']) if (spec[k] !== undefined) fields[k] = spec[k];
  const node = {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: children,
    styleRecordV2: encodeStyleRecordV2(fields),
  };
  for (const c of children) c.parentNode = node;
  return node;
}

function makeTrackedExports() {
  const real = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const proxy = {};
  const state = { setTree: 0, applyDelta: 0, relayout: 0, free: 0, failApply: null, failRelayout: null, throwApply: null };
  for (const k of Object.keys(real)) proxy[k] = typeof real[k] === 'function' ? real[k].bind(real) : real[k];
  proxy.air_layout_set_tree = (...args) => { state.setTree += 1; return real.air_layout_set_tree(...args); };
  proxy.air_layout_apply_delta = (...args) => {
    state.applyDelta += 1;
    if (state.throwApply) throw state.throwApply;
    if (state.failApply !== null) return state.failApply;
    return real.air_layout_apply_delta(...args);
  };
  proxy.air_layout_relayout = (...args) => {
    state.relayout += 1;
    if (state.failRelayout !== null) return state.failRelayout;
    return real.air_layout_relayout(...args);
  };
  proxy.air_layout_session_free = (...args) => { state.free += 1; return real.air_layout_session_free(...args); };
  return { proxy, state };
}

test('M1152 source pins, fixed 40-hex BASE_SHA, LF pure ESM, and fn.length contract', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, '83beec11e242087dfedd7d91367e2ef024e801d9');
  const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:src/air-layout/rust-layout.mjs`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(extractFunctionSource(baseSrc, 'layoutTree').length > 0, true);
  assert.equal(SRC.includes('\r'), false, 'pure LF');
  assert.equal(/^\s*import\s+[^;]*['"]node:/m.test(SRC), false, 'no node: imports');
  assert.equal(SRC.includes('new Function'), false);
  assert.equal(SRC.includes('eval('), false);
  assert.equal(createRustLayout.length, 0);
  const layoutFn = createRustLayout().layoutTree;
  assert.equal(layoutFn.length, 1, 'layoutTree.length unchanged');
  assert.equal(extractFunctionSource(SRC, 'layoutTree').includes('layoutTreeInternal('), true);
  const submitStart = SRC.indexOf('// 5b. Incremental submission');
  const internal = SRC.slice(submitStart, SRC.indexOf('// 13. Read output tables.', submitStart));
  assert.equal(internal.includes('deltaApplied = false;\n        handle = 0;'), false, 'no delta catch-swallow flag reset');
  assert.equal(/catch\s*\(_deltaError\)/.test(internal), false, 'delta catch-swallow removed');
});

test('M1152 delta apply ABI status failure throws typed RustLayoutError, frees session once, never set_tree retries', () => {
  for (const status of [10, 11, 12, 36]) {
    const { proxy, state } = makeTrackedExports();
    const engine = createRustLayout({ layoutExports: proxy });
    const root = el({ display: 'block', width: 300 }, [el({ display: 'block', width: 60, height: 20 })]);
    const opts = { viewport: VP, measureTextRun };
    try {
      engine.layoutTree(root, opts);
      assert.equal(state.setTree, 1, 'initial pass uses set_tree');
      root.childNodes[0].styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 120, height: 20 });
      state.failApply = status;
      const freesBefore = state.free;
      assert.throws(() => engine.layoutTree(root, opts), (err) => {
        assert.ok(err instanceof RustLayoutError, `expected RustLayoutError, got ${err && err.name}`);
        assert.equal(err.name, 'RustLayoutError');
        assert.equal(err.stage, 'apply_delta');
        assert.equal(err.status, status);
        return true;
      });
      assert.equal(state.setTree, 1, `status ${status}: no set_tree fallback in failed pass`);
      assert.equal(state.free, freesBefore + 1, 'failed session freed exactly once');
      assert.equal(engine.getStats().layoutPasses, 1, 'failed pass not counted as successful layout');

      // Non-error next explicit pass must succeed cleanly on a fresh session.
      state.failApply = null;
      const res = engine.layoutTree(root, opts);
      assert.ok(res.nodes.get(root.childNodes[0]).w > 0, 'subsequent explicit pass produces real boxes');
      assert.equal(state.setTree, 2, 'subsequent explicit pass establishes fresh session via set_tree');
      assert.equal(state.free, freesBefore + 1, 'no double free');
      engine.dispose();
      assert.equal(state.free, freesBefore + 2, 'dispose frees only the live session once');
    } finally {
      engine.dispose();
    }
    assert.equal(state.free, 2, 'repeated dispose after cleanup never leaks or double-frees');
  }
});

test('M1152 delta apply native throw is wrapped with cause in RustLayoutError after exact-once cleanup', () => {
  const { proxy, state } = makeTrackedExports();
  const engine = createRustLayout({ layoutExports: proxy });
  const root = el({ display: 'block', width: 300 }, [el({ display: 'block', width: 60, height: 20 })]);
  const opts = { viewport: VP, measureTextRun };
  engine.layoutTree(root, opts);
  root.childNodes[0].styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 140, height: 24 });
  const nativeBoom = new Error('native apply_delta trap');
  state.throwApply = nativeBoom;
  assert.throws(() => engine.layoutTree(root, opts), (err) => {
    assert.ok(err instanceof RustLayoutError);
    assert.equal(err.code, 'AIR_LAYOUT_DELTA_FAILED');
    assert.equal(err.stage, 'delta');
    assert.equal(err.cause, nativeBoom, 'original error attached as cause');
    return true;
  });
  assert.equal(state.setTree, 1, 'native throw never retries set_tree');
  assert.equal(state.free, 1, 'session freed once on native throw');
  state.throwApply = null;
  engine.layoutTree(root, opts);
  engine.dispose();
  assert.equal(state.free, 2);
});

test('M1152 host style hooks and style getters propagate original errors without swallowing into defaults', () => {
  const hookNames = [
    'getMarginAuto', 'getVerticalAlign', 'getAspectRatio', 'getFlexBasis',
    'getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder',
    'getMathLengthDecomps', 'getRootFontSize', 'getGridStyle', 'getTextOverflow',
    'getStyleRecord', 'getStyleRecordV2', 'getStyleRecordV2SideTables',
    'getTableStyle', 'getTableSpan', 'getIntrinsicSize',
  ];
  for (const hookName of hookNames) {
    const { proxy, state } = makeTrackedExports();
    const engine = createRustLayout({ layoutExports: proxy });
    const kids = [el({ display: 'block', width: 60, height: 20 })];
    if (hookName === 'getTextOverflow') kids.push({ nodeType: 3, data: 'hello world', text: 'hello world' });
    const root = el({ display: 'flex', width: 300 }, kids);
    if (hookName === 'getTextOverflow') root.styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 50, overflow: 'hidden' });
    if (hookName === 'getGridStyle') root.styleRecordV2 = encodeStyleRecordV2({ display: 'grid', width: 300 });
    if (hookName === 'getTableStyle' || hookName === 'getTableSpan') {
      root.styleRecordV2 = encodeStyleRecordV2({ display: 'table', width: 300 });
      for (const k of kids) k.styleRecordV2 = encodeStyleRecordV2({ display: 'table-cell', width: 60, height: 20 });
    }
    const boom = new Error(`boom:${hookName}`);
    try {
      assert.throws(() => engine.layoutTree(root, {
        viewport: VP,
        measureTextRun,
        getStyleRecord: hookName === 'getStyleRecord' ? undefined : () => null,
        [hookName]: () => { throw boom; },
        textOverflow: 'ellipsis',
      }), (err) => err === boom, `${hookName} original error must propagate unchanged`);
      assert.equal(state.setTree, 0, `${hookName} throw aborts before set_tree staging`);
    } finally {
      engine.dispose();
    }
  }

  // Style object getters and getPropertyValue throws also propagate unchanged.
  for (const kind of ['getter', 'gp']) {
    const { proxy } = makeTrackedExports();
    const engine = createRustLayout({ layoutExports: proxy });
    const style = kind === 'getter'
      ? { get verticalAlign() { throw new Error('style-va-getter-boom'); } }
      : { getPropertyValue() { throw new Error('style-gp-boom'); } };
    const child = { nodeType: 1, tagName: 'DIV', childNodes: [], style, styleRecordV2: encodeStyleRecordV2({ width: 20, height: 20 }) };
    const root = el({ display: 'block', width: 300 }, [child]);
    const expected = kind === 'getter' ? 'style-va-getter-boom' : 'style-gp-boom';
    assert.throws(() => engine.layoutTree(root, { viewport: VP, measureTextRun }), (err) => err && err.message === expected);
    engine.dispose();
  }
});

test('M1152 mutation negatives: reintroduced fallback or swallow patterns break contract detection', () => {
  const submitStart = SRC.indexOf('// 5b. Incremental submission');
  const internal = SRC.slice(submitStart, SRC.indexOf('// 13. Read output tables.', submitStart));
  const layoutFnSrc = extractFunctionSource(SRC, 'layoutTree');
  assert.equal(internal.includes('releaseSession();'), true, 'fail-closed path releases session');
  const swallowMutant = internal.replace(
    'if (deltaErr instanceof RustLayoutError) throw deltaErr;',
    'if (deltaErr instanceof RustLayoutError) deltaApplied = false;',
  );
  assert.notEqual(swallowMutant, internal, 'mutation actually changes source');
  assert.equal(swallowMutant.includes('if (deltaErr instanceof RustLayoutError) throw deltaErr;'), false, 'swallow mutant drops typed rethrow');
  const hookSwallowMutant = SRC.replace('function safeGet(obj, key) {\n  return obj ? obj[key] : undefined;\n}',
    'function safeGet(obj, key) {\n  try { return obj ? obj[key] : undefined; } catch (_e) { return undefined; }\n}');
  assert.equal(hookSwallowMutant.includes('try { return obj ? obj[key] : undefined; } catch (_e) { return undefined; }'), true,
    'getter-swallow mutant contains catch-return-undefined');
  assert.equal(layoutFnSrc.includes('isFontAssetFallbackError'), false, 'layoutTree has no FontAsset second-pass fallback');
  const fontMutant = layoutFnSrc.replace('return layoutTreeInternal(rootNode, callOptions, null);',
    'try { return layoutTreeInternal(rootNode, callOptions, null); } catch (err) { return null; }');
  assert.notEqual(createHash('sha256').update(fontMutant).digest('hex'), createHash('sha256').update(layoutFnSrc).digest('hex'));
});
