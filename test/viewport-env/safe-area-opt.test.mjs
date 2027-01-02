import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/viewport-env/safe-area.mjs';

const BASELINE_SHA = 'd39dfa9687a49506a441e89b5069280196041ea5';
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const baselineSource = execFileSync(
  'git',
  ['show', `${BASELINE_SHA}:src/viewport-env/safe-area.mjs`],
  { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
);
const currentSource = fs.readFileSync(path.join(repoRoot, 'src/viewport-env/safe-area.mjs'), 'utf8');

function extractFunctionSource(source, fnName) {
  const start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `function ${fnName} found in module source`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${fnName}`);
}

async function loadBaselineOracle() {
  const tempDir = path.join(
    repoRoot,
    'out',
    `safe-area-opt-oracle-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  fs.mkdirSync(tempDir, { recursive: true });
  try {
    const baselineModulePath = path.join(tempDir, 'baseline-safe-area.mjs');
    const baselineFnPath = path.join(tempDir, 'baseline-to-finite.mjs');
    const currentFnPath = path.join(tempDir, 'current-to-finite.mjs');
    fs.writeFileSync(baselineModulePath, baselineSource, 'utf8');
    fs.writeFileSync(
      baselineFnPath,
      `export ${extractFunctionSource(baselineSource, 'toFiniteNumber')}\n`,
      'utf8',
    );
    fs.writeFileSync(
      currentFnPath,
      `export ${extractFunctionSource(currentSource, 'toFiniteNumber')}\n`,
      'utf8',
    );
    const [baselineMod, baselineFnMod, currentFnMod] = await Promise.all([
      import(pathToFileURL(baselineModulePath).href),
      import(pathToFileURL(baselineFnPath).href),
      import(pathToFileURL(currentFnPath).href),
    ]);
    return {
      baselineMod,
      baselineToFiniteNumber: baselineFnMod.toFiniteNumber,
      currentToFiniteNumber: currentFnMod.toFiniteNumber,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const oracle = await loadBaselineOracle();
const {
  baselineMod,
  baselineToFiniteNumber,
  currentToFiniteNumber,
} = oracle;
const {
  normalizeSafeAreaInsetsInput: currentNormalizeInput,
  applySafeAreaInsetsToViewport: currentApplyToViewport,
  createSafeAreaResolverCarrier: currentCreateCarrier,
} = currentMod;
const {
  normalizeSafeAreaInsetsInput: baselineNormalizeInput,
  applySafeAreaInsetsToViewport: baselineApplyToViewport,
  createSafeAreaResolverCarrier: baselineCreateCarrier,
} = baselineMod;

function captureOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return {
      ok: false,
      ctor: err && err.constructor,
      name: err && err.name,
      message: err && err.message,
    };
  }
}

function assertSameOutcome(actual, expected, label) {
  assert.equal(actual.ok, expected.ok, `${label}: ok flag (${actual.ok ? 'ok' : actual.message})`);
  if (expected.ok) {
    if (typeof expected.value === 'number') {
      assert.ok(Object.is(actual.value, expected.value), `${label}: Object.is value (${actual.value} vs ${expected.value})`);
    } else {
      assert.deepEqual(actual.value, expected.value, `${label}: return value`);
    }
    return;
  }
  assert.equal(actual.ctor, expected.ctor, `${label}: error constructor`);
  assert.equal(actual.name, expected.name, `${label}: error name`);
  assert.equal(actual.message, expected.message, `${label}: error message`);
}

function assertNumberRecordParity(actual, expected, label) {
  for (const key of Reflect.ownKeys(expected)) {
    assert.ok(Object.is(actual[key], expected[key]), `${label}.${String(key)} Object.is parity`);
  }
  assert.deepEqual(Reflect.ownKeys(actual), Reflect.ownKeys(expected), `${label} key list`);
  assert.deepEqual(actual, expected, `${label} deepEqual`);
}

function makeValueFactories() {
  const entries = [
    ['zero', () => 0],
    ['neg-zero', () => -0],
    ['pos-int', () => 42],
    ['neg-int', () => -7],
    ['fraction', () => 12.375],
    ['neg-fraction', () => -0.125],
    ['max-safe', () => Number.MAX_SAFE_INTEGER],
    ['min-value', () => Number.MIN_VALUE],
    ['huge', () => 1e308],
    ['NaN', () => NaN],
    ['Infinity', () => Infinity],
    ['-Infinity', () => -Infinity],
    ['str-zero', () => '0'],
    ['str-neg-zero', () => '-0'],
    ['str-num', () => '12'],
    ['str-padded-num', () => '  -12.5  '],
    ['str-12px', () => '12px'],
    ['str-empty', () => ''],
    ['str-blank', () => '   '],
    ['str-tab-newline', () => '\t\n3.25\r'],
    ['str-hex', () => '0x10'],
    ['str-exp', () => '1e2'],
    ['str-abc', () => 'abc'],
    ['str-Infinity', () => 'Infinity'],
    ['str-NaN', () => 'NaN'],
    ['null', () => null],
    ['undefined', () => undefined],
    ['true', () => true],
    ['false', () => false],
    ['bigint', () => 10n],
    ['neg-zero-bigint', () => -0n],
    ['symbol-desc', () => Symbol('sx')],
    ['symbol-anon', () => Symbol()],
    ['valueOf-throws', () => ({
      valueOf() { throw new Error('valueOf boom'); },
      toString() { return 'valueOf-throws-obj'; },
    })],
    ['valueOf-number', () => ({
      valueOf() { return 77; },
      toString() { return 'valueOf-number-obj'; },
    })],
    ['toString-number', () => ({
      toString() { return '88'; },
    })],
    ['toString-throws', () => ({
      toString() { throw new Error('toString boom'); },
    })],
    ['symbol-toPrimitive', () => ({
      [Symbol.toPrimitive](hint) { return hint === 'number' ? 5 : 'prim-str'; },
    })],
    ['plain-object', () => ({})],
    ['empty-array', () => []],
    ['num-array', () => [5]],
    ['boxed-number', () => new Number(5)],
    ['boxed-string', () => new String('5')],
    ['fn', () => function sample() {}],
  ];
  return entries;
}

const VALUE_FACTORIES = makeValueFactories();

test('export surface and module purity stay unchanged', () => {
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
  assert.equal(/from\s+['"]node:|import\s*\(\s*['"]node:|require\(|\beval\s*\(|new\s+Function\s*\(/.test(currentSource), false);
  assert.equal(currentSource.includes('\r'), false, 'src file uses pure LF line endings');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'test/viewport-env/safe-area-opt.test.mjs'), 'utf8').length > 1000, true);
});

test('toFiniteNumber matches baseline return values, -0/NaN signs, throws and coercion logs', () => {
  for (const label of ['lbl', 'safeAreaInsets.top', '']) {
    for (const [name, make] of VALUE_FACTORIES) {
      const baseLog = [];
      const currLog = [];
      const instrument = (log) => {
        const v = make();
        if (v && (typeof v === 'object' || typeof v === 'function')) {
          return new Proxy(v, {
            get(target, key, receiver) {
              log.push(`get:${String(key)}`);
              return Reflect.get(target, key, receiver);
            },
          });
        }
        return v;
      };
      const baseIn = instrument(baseLog);
      const currIn = instrument(currLog);
      const expected = captureOutcome(() => baselineToFiniteNumber(baseIn, label));
      const actual = captureOutcome(() => currentToFiniteNumber(currIn, label));
      assertSameOutcome(actual, expected, `toFiniteNumber(${name}, ${label})`);
      assert.deepEqual(currLog, baseLog, `toFiniteNumber(${name}, ${label}) trap/coercion log`);
    }
  }
});

test('normalizeSafeAreaInsetsInput (public toFiniteNumber caller) matches baseline on every value class', () => {
  const positions = ['top', 'right', 'bottom', 'left'];
  for (const [name, make] of VALUE_FACTORIES) {
    for (const pos of positions) {
      const makeInput = () => {
        const obj = { width: 400, height: 800 };
        for (const p of positions) obj[p] = p === pos ? make() : 3;
        return obj;
      };
      const expected = captureOutcome(() => baselineNormalizeInput(makeInput()));
      const actual = captureOutcome(() => currentNormalizeInput(makeInput()));
      assertSameOutcome(actual, expected, `normalizeSafeAreaInsetsInput ${pos}=${name}`);
      if (actual.ok && expected.ok) {
        for (const p of positions) {
          assert.ok(Object.is(actual.value[p], expected.value[p]), `${name}.${p} Object.is (-0 safe)`);
        }
      }
    }
    for (const wrap of ['camel', 'kebab', 'insets', 'safeArea']) {
      const build = () => {
        const inner = { [positions[0]]: make() };
        if (wrap === 'camel') return { safeAreaInsetTop: inner.top, safeAreaInsetRight: 1, safeAreaInsetBottom: 2, safeAreaInsetLeft: 3 };
        if (wrap === 'kebab') return { 'safe-area-inset-top': inner.top, 'safe-area-inset-right': 1, 'safe-area-inset-bottom': 2, 'safe-area-inset-left': 3 };
        if (wrap === 'insets') return { insets: inner };
        return { safeArea: { ...inner, right: 1, bottom: 2, left: 3 } };
      };
      const expected = captureOutcome(() => baselineNormalizeInput(build()));
      const actual = captureOutcome(() => currentNormalizeInput(build()));
      assertSameOutcome(actual, expected, `normalizeSafeAreaInsetsInput ${wrap} ${name}`);
      if (actual.ok && expected.ok) {
        for (const p of positions) assert.ok(Object.is(actual.value[p], expected.value[p]), `${wrap}.${name}.${p} Object.is`);
      }
    }
  }

  for (const [name, make] of VALUE_FACTORIES) {
    for (const keyStyle of ['bare', 'camel', 'kebab']) {
      const makeGetterObj = (log) => {
        const obj = {};
        for (const p of positions) {
          const prop = keyStyle === 'bare'
            ? p
            : (keyStyle === 'camel' ? `safeAreaInset${p[0].toUpperCase()}${p.slice(1)}` : `safe-area-inset-${p}`);
          Object.defineProperty(obj, prop, {
            enumerable: true,
            get() { log.push(`get:${prop}`); return p === 'top' ? make() : 4; },
          });
        }
        return obj;
      };
      const baseLog = [];
      const currLog = [];
      const expected = captureOutcome(() => baselineNormalizeInput(makeGetterObj(baseLog)));
      const actual = captureOutcome(() => currentNormalizeInput(makeGetterObj(currLog)));
      assertSameOutcome(actual, expected, `getter normalize ${keyStyle} ${name}`);
      assert.deepEqual(currLog, baseLog, `getter access log ${keyStyle} ${name}`);
      if (actual.ok && expected.ok) {
        for (const p of positions) assert.ok(Object.is(actual.value[p], expected.value[p]), `getter ${name}.${p} Object.is`);
      }
    }
  }
});

test('wx rect and wrapper inputs keep exact getter read counts, key order and -0 signs', () => {
  const cases = [
    () => ({ safeArea: { left: '10', top: '20', right: '380', bottom: '800', windowWidth: 390, windowHeight: 844 } }),
    () => ({ __isWxSafeAreaRect: true, left: 0, top: 0, right: 390, bottom: 810, windowWidth: '390', windowHeight: '844' }),
    () => ({ safeArea: { left: 0, top: -0, right: 390, bottom: 844 }, width: 390, height: 844 }),
    () => ({ safeArea: { left: 'bad', top: 0, right: 390, bottom: 800 }, width: 390, height: 844 }),
    () => {
      const log = [];
      const rect = {
        get left() { log.push('left'); return 10; },
        get top() { log.push('top'); return -0; },
        get right() { log.push('right'); return 390; },
        get bottom() { log.push('bottom'); return 810; },
      };
      const holder = { safeArea: rect, windowWidth: 390, windowHeight: 844 };
      return holder;
    },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const expected = captureOutcome(() => baselineNormalizeInput(cases[i]()));
    const actual = captureOutcome(() => currentNormalizeInput(cases[i]()));
    assertSameOutcome(actual, expected, `wx case ${i}`);
    if (actual.ok && expected.ok) assertNumberRecordParity(actual.value, expected.value, `wx case ${i}`);
  }
});

function makeLayoutHarness(kind) {
  const log = [];
  const push = (tag) => { log.push(tag); };

  function makeInsetSource() {
    return {
      get top() { push('insets.top'); return kind === 'partial' ? '12' : 47; },
      get right() { push('insets.right'); return 0; },
      get bottom() { push('insets.bottom'); return kind === 'negative' ? -5 : 34; },
      get left() { push('insets.left'); return kind === 'partial' ? 'bad' : undefined; },
    };
  }

  function makeViewport() {
    const innerInsets = {
      get top() { push('vp.sai.top'); return kind === 'own-insets' ? 5 : undefined; },
      get right() { push('vp.sai.right'); return kind === 'own-insets' ? 6 : 1; },
      get bottom() { push('vp.sai.bottom'); return kind === 'own-insets' ? '9' : -1; },
      get left() { push('vp.sai.left'); return kind === 'own-insets' ? -0 : 0; },
    };
    const envBag = {
      mediaHint: 'screen',
      get safeAreaInsetLeft() { push('vp.env.saiLeft'); return 999; },
    };
    const vp = {
      get width() { push('vp.width'); return 390; },
      get height() { push('vp.height'); return 844; },
      get dpr() { push('vp.dpr'); return 2; },
      scrollX: 0,
      scrollY: 12,
      get env() { push('vp.env'); return kind === 'no-env' ? null : envBag; },
    };
    if (kind !== 'bare') {
      Object.defineProperty(vp, 'safeAreaInsets', {
        enumerable: true,
        get() { push('vp.safeAreaInsets'); return kind === 'array-sai' ? [1, 2] : innerInsets; },
      });
    }
    if (kind === 'symbol-key') {
      vp[Symbol.for('vp-meta')] = 'meta';
    }
    Object.defineProperty(vp, 'hiddenField', { value: 'hidden', enumerable: false });
    return vp;
  }

  function makeCtx() {
    if (kind === 'null-ctx') return null;
    const ctx = {
      get root() { push('ctx.root'); return { nodeType: 1 }; },
      get viewport() { push('ctx.viewport'); return kind === 'missing-vp' ? undefined : makeViewport(); },
      extra: 'keep-me',
    };
    if (kind === 'node-like-ctx') ctx.parentNode = { nodeType: 1 };
    return ctx;
  }

  const node = {
    nodeType: 1,
    tagName: 'DIV',
    get childNodes() { push('node.childNodes'); return []; },
  };
  const insets = makeInsetSource();

  return { log, node, insets, makeViewport, makeCtx };
}

function runLayoutWrapper(applyFn, kind) {
  const h = makeLayoutHarness(kind);
  const calls = [];
  const layoutTreeCalls = [];
  const originalLayoutTree = function originalLayoutTree(rootNode, ctx) {
    layoutTreeCalls.push({ thisOk: this === engine, rootIsNode: rootNode === h.node, ctx });
    return { laidOut: true, width: ctx && ctx.viewport ? ctx.viewport.width : null };
  };
  const safeAreaInsets = h.insets;
  const enrichLayoutContext = (ctx) => {
    if (!ctx || typeof ctx !== 'object') return ctx;
    const baseVp = ctx.viewport && typeof ctx.viewport === 'object' ? ctx.viewport : null;
    if (!baseVp) return ctx;
    return { ...ctx, viewport: applyFn(baseVp, safeAreaInsets) };
  };
  const wrappedLayoutTreeWithSafeArea = function wrappedLayoutTreeWithSafeArea(rootNode, ctx) {
    return originalLayoutTree.call(this, rootNode, enrichLayoutContext(ctx));
  };
  const engine = { layoutTree: wrappedLayoutTreeWithSafeArea };
  const ctx = h.makeCtx();
  const outcome = captureOutcome(() => engine.layoutTree(h.node, ctx));
  calls.push(...h.log);
  return {
    outcome: outcome.ok
      ? { ok: true, value: { ret: outcome.value, firstCtx: layoutTreeCalls[0] && layoutTreeCalls[0].ctx, thisOk: layoutTreeCalls[0] && layoutTreeCalls[0].thisOk, rootIsNode: layoutTreeCalls[0] && layoutTreeCalls[0].rootIsNode } }
      : outcome,
    log: calls,
    sameCtxIdentity: layoutTreeCalls.length ? layoutTreeCalls[0].ctx === ctx : null,
  };
}

test('layout safe-area wrapper output and getter access log match baseline exactly', () => {
  const kinds = [
    'normal', 'bare', 'partial', 'negative', 'own-insets', 'array-sai',
    'no-env', 'symbol-key', 'null-ctx', 'missing-vp', 'node-like-ctx',
  ];
  for (const kind of kinds) {
    const expected = runLayoutWrapper(baselineApplyToViewport, kind);
    const actual = runLayoutWrapper(currentApplyToViewport, kind);
    assert.deepEqual(actual.log, expected.log, `layout wrapper getter log (${kind})`);
    assert.equal(actual.sameCtxIdentity, expected.sameCtxIdentity, `ctx identity passthrough (${kind})`);
    assert.equal(actual.outcome.ok, expected.outcome.ok, `layout wrapper ok (${kind})`);
    if (expected.outcome.ok) {
      assert.equal(actual.outcome.value.ret.laidOut, expected.outcome.value.ret.laidOut);
      assert.equal(actual.outcome.value.thisOk, true);
      assert.equal(actual.outcome.value.rootIsNode, true);
      assertViewportDeepStrictEqual(actual.outcome.value.firstCtx, expected.outcome.value.firstCtx, `layout ctx (${kind})`);
    } else {
      assert.equal(actual.outcome.name, expected.outcome.name);
      assert.equal(actual.outcome.message, expected.outcome.message);
    }
  }
});

function assertViewportDeepStrictEqual(actualCtx, expectedCtx, label) {
  if (!expectedCtx || typeof expectedCtx !== 'object') {
    assert.equal(actualCtx, expectedCtx, `${label} non-object ctx passthrough`);
    return;
  }
  assert.deepEqual(Reflect.ownKeys(actualCtx), Reflect.ownKeys(expectedCtx), `${label} ctx own keys`);
  assert.deepEqual(actualCtx, expectedCtx, `${label} ctx deepEqual`);
  const evp = expectedCtx.viewport;
  if (!evp || typeof evp !== 'object' || !evp.safeAreaInsets) {
    assert.equal(actualCtx.viewport, evp, `${label} non-enriched viewport passthrough`);
    return;
  }
  const avp = actualCtx.viewport;
  assert.deepEqual(Reflect.ownKeys(avp), Reflect.ownKeys(evp), `${label} viewport own keys`);
  assert.equal(Object.isFrozen(avp.safeAreaInsets), true, `${label} safeAreaInsets frozen`);
  assert.equal(Object.isFrozen(evp.safeAreaInsets), true);
  for (const key of Reflect.ownKeys(evp)) {
    const ev = evp[key];
    if (ev && typeof ev === 'object') {
      assert.deepEqual(Reflect.ownKeys(avp[key]), Reflect.ownKeys(ev), `${label} nested keys for ${String(key)}`);
    }
  }
}

function runApplyToViewportCases(applyFn) {
  const log = [];
  const results = [];
  const inputs = [
    [null, null],
    [undefined, undefined],
    ['bad', 42],
    [{ width: 390, height: 844, dpr: 1 }, { top: 47, right: 0, bottom: 34, left: 0 }],
    [{ width: 390, height: 844, env: { a: 1, safeAreaInsetTop: 999 } }, { top: '10', right: '20', bottom: '30', left: '40' }],
    [{ width: 390, safeAreaInsets: { top: 0, right: 8, bottom: -0, left: -2 } }, { top: 47, right: 47, bottom: 34, left: 34 }],
    [Object.freeze({ width: 100, height: 200, safeAreaInsetTop: 7, env: Object.freeze({ z: 1 }) }), Object.freeze({ top: -0, right: 0, bottom: 1.5, left: 2.5 })],
  ];
  for (const [vp, insets] of inputs) {
    const out = applyFn(vp, insets);
    results.push(out);
    log.push(Reflect.ownKeys(out).map(String).join(','));
    log.push(Reflect.ownKeys(out.env || {}).map(String).join(','));
    log.push(Object.is(out.safeAreaInsets.top, -0));
    log.push(Object.isFrozen(out.safeAreaInsets));
  }
  return { results, log };
}

test('applySafeAreaInsetsToViewport direct shapes, key order, -0 and frozen insets match baseline', () => {
  const expected = runApplyToViewportCases(baselineApplyToViewport);
  const actual = runApplyToViewportCases(currentApplyToViewport);
  assert.deepEqual(actual.log, expected.log);
  assert.equal(actual.results.length, expected.results.length);
  for (let i = 0; i < expected.results.length; i += 1) {
    const exp = expected.results[i];
    const act = actual.results[i];
    assert.deepEqual(Reflect.ownKeys(act), Reflect.ownKeys(exp), `case ${i} viewport keys`);
    assert.deepEqual(act, exp, `case ${i} deepEqual`);
    assert.equal(Object.is(act.safeAreaInsets.top, exp.safeAreaInsets.top), true, `case ${i} top Object.is`);
    assert.equal(Object.isFrozen(act.safeAreaInsets), Object.isFrozen(exp.safeAreaInsets));
  }
});

function runCarrierScenario(createCarrier) {
  const log = [];
  const push = (s) => log.push(s);
  const calls = [];
  const targetFn = function targetFn(...args) {
    calls.push({ thisValue: this, args });
    return { count: args.length, first: args[0], opts: args[1] || null };
  };
  const resolverProto = {
    resolveDirty(...args) { push('proto.resolveDirty'); return targetFn.apply(this, args); },
  };
  const resolver = Object.create(resolverProto);
  resolver.resolveTree = targetFn;
  resolver.resolveNode = targetFn;
  resolver.resolvePseudo = targetFn;
  resolver.customHelper = (x) => x;
  resolver.nonFn = 123;
  Object.defineProperty(resolver, 'getStyleRecord', {
    enumerable: true,
    get() { push('resolver.getStyleRecord.get'); return function getStyleRecord(id) { return `rec:${id}`; }; },
  });
  Object.defineProperty(resolver, 'nonFnGetter', {
    enumerable: true,
    get() { push('resolver.nonFnGetter.get'); return 99; },
  });

  let insetTick = 0;
  const carrier = createCarrier(resolver, {
    getInsets() {
      insetTick += 1;
      push(`getInsets:${insetTick}`);
      return { top: 47, right: 0, bottom: 34, left: insetTick === 99 ? -1 : 0 };
    },
    getViewport() {
      push('getViewport');
      return { width: 390, height: 844, dpr: 1 };
    },
  });

  const nodeLike = { nodeType: 1, tagName: 'DIV', childNodes: [] };
  const optsWithVp = {
    get viewport() { push('opts.viewport.get'); return { width: 390, height: 844, scrollX: 0, scrollY: 0, dpr: 1 }; },
    timestamp: 17,
  };
  const plainOpts = { timestamp: 21 };
  const emptyOpts = {};

  const outputs = [];
  const run = (fn) => {
    const r = captureOutcome(fn);
    if (r.ok) outputs.push(summarizeValue(r.value));
    else outputs.push({ threw: true, name: r.name, message: r.message });
  };

  run(() => carrier.resolveTree(nodeLike, optsWithVp));
  run(() => carrier.resolveTree(nodeLike, plainOpts));
  run(() => carrier.resolveTree(nodeLike, emptyOpts));
  run(() => carrier.resolveTree(nodeLike));
  run(() => carrier.resolveTree(nodeLike, plainOpts, { viewport: { width: 320, height: 640, dpr: 2 }, other: 1 }));
  run(() => carrier.resolveDirty(nodeLike, plainOpts));
  run(() => carrier.resolvePseudo(nodeLike, '::before', plainOpts));
  run(() => carrier.resolveNode(nodeLike, { safeAreaInsets: { top: 1 } }));
  run(() => carrier.resolveNode(nodeLike, { viewport: { width: 200, height: 300, safeAreaInsets: { bottom: 12 } } }));
  run(() => carrier.getStyleRecord('abc'));
  run(() => carrier.nonFnGetter);
  run(() => carrier.kernelFacade === resolver);
  outputs.push(Object.keys(carrier).sort());
  outputs.push(Object.getOwnPropertyDescriptor(carrier, 'resolveTree').writable);
  outputs.push(calls.map((c) => ({
    thisIsResolver: c.thisValue === resolver,
    argc: c.args.length,
    optsKeys: c.args.map((a) => (a && typeof a === 'object' && !Array.isArray(a) && !('nodeType' in a) ? Reflect.ownKeys(a).map(String).join('|') : typeof a)).join(';'),
  })));
  return { log, outputs };
}

function summarizeValue(value) {
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value;
  if (Array.isArray(value)) return value.map(summarizeValue);
  if (!value || typeof value !== 'object') return typeof value;
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    const v = value[key];
    if (typeof v === 'function') out[key] = '[fn]';
    else if (v && typeof v === 'object' && v.tagName === 'DIV') out[key] = '[node]';
    else if (key === 'viewport') out[key] = summarizeValue(v);
    else out[key] = v;
  }
  return out;
}

test('createSafeAreaResolverCarrier output and getter/provider call log match baseline', () => {
  const expected = runCarrierScenario(baselineCreateCarrier);
  const actual = runCarrierScenario(currentCreateCarrier);
  assert.deepEqual(actual.log, expected.log);
  assert.deepEqual(actual.outputs, expected.outputs);
});
