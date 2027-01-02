import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-style/kernel-tree-encode.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = '5f6972d8f244ebde413efeb047f36e322f3a577c';
const MODULE_REL = 'src/air-style/kernel-tree-encode.mjs';

async function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_COMMIT}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString('utf8');
  const moduleDir = path.dirname(path.join(REPO_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+')(\.\.?\/[^']+)(')/g,
    (full, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  const outDir = path.join(REPO_ROOT, 'out');
  const hadOutDir = fs.existsSync(outDir);
  const dir = path.join(outDir, `vp-norm-entry-opt-base-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'kernel-tree-encode-base.mjs');
  try {
    fs.writeFileSync(file, rewritten, 'utf8');
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (!hadOutDir) {
      try { fs.rmdirSync(outDir); } catch { /* non-empty or already removed */ }
    }
  }
}

const baselineMod = await loadBaselineModule();
const baselineNormalize = baselineMod.normalizeResolverViewport;
const currentNormalize = currentMod.normalizeResolverViewport;

function captureRun(fn, script) {
  const log = [];
  const refs = new Map();
  const trace = [];
  const call = (options, label = '') => {
    const before = log.length;
    try {
      const value = fn(options);
      let refId = refs.get(value);
      if (refId === undefined) {
        refId = refs.size + 1;
        refs.set(value, refId);
      }
      trace.push({
        label,
        threw: false,
        refId,
        frozen: [
          Object.isFrozen(value),
          Object.isFrozen(value.safeArea),
          Object.isFrozen(value.media),
        ],
        value,
        reads: log.slice(before),
        allReads: log.slice(),
      });
      return value;
    } catch (err) {
      trace.push({
        label,
        threw: true,
        name: err && err.name,
        message: err && err.message,
        ctor: err && err.constructor && err.constructor.name,
        str: String(err),
        reads: log.slice(before),
        allReads: log.slice(),
      });
      return undefined;
    }
  };
  script(call, log);
  return trace;
}

function compareScript(script, message = 'baseline parity') {
  const baseTrace = captureRun(baselineNormalize, script);
  const curTrace = captureRun(currentNormalize, script);
  assert.equal(curTrace.length, baseTrace.length, `${message}: trace length`);
  for (let i = 0; i < curTrace.length; i += 1) {
    assert.deepStrictEqual(curTrace[i], baseTrace[i], `${message} [step ${i}]`);
    if (!curTrace[i].threw) {
      assert.deepStrictEqual(curTrace[i].frozen, [true, true, true], `${message} frozen [step ${i}]`);
    }
  }
  return curTrace;
}

const DIM_VALUES = [
  0, -0, 1, 375, 390, 768, 1024.5, -42, 1e7, Number.MAX_SAFE_INTEGER,
  NaN, Infinity, -Infinity, Number.EPSILON,
  '0', '-0', '390', ' 768 ', '', '   ', '16px', '1e3', '0x20', '+12.25', 'Infinity', 'NaN',
  null, undefined, true, false, 10n, -3n, Symbol('dim'),
];

test('M1036 numeric, string, nullish, NaN/Infinity, bigint and Symbol width/height values match baseline', () => {
  let scenarios = 0;
  compareScript((call) => {
    for (const badOpt of [undefined, null, 0, 1, 'x', false, true, Symbol('opt'), 42n]) {
      call(badOpt, `opt=${String(badOpt)}`);
    }
    for (const badVp of [undefined, null, 0, 123, '375x667', false, true, Symbol('vp'), () => ({ width: 1 })]) {
      call({ viewport: badVp }, 'non-object viewport');
    }
    for (const vp of [[], [390], Object.create(null)]) {
      call({ viewport: vp }, 'array/null-proto viewport');
    }
    scenarios += 21;

    for (let i = 0; i < DIM_VALUES.length; i += 1) {
      for (let j = 0; j < DIM_VALUES.length; j += 1) {
        if ((i * DIM_VALUES.length + j) % 3 !== 0 && i !== j) continue;
        const w = DIM_VALUES[i];
        const h = DIM_VALUES[j];
        call({ viewport: { width: w, height: h } }, `dim[${i},${j}]`);
        scenarios += 1;
      }
    }
  });
  assert.ok(scenarios >= 300, `expected >=300 dimension scenarios, got ${scenarios}`);
});

test('M1036 valueOf, toString, Symbol.toPrimitive and throwing conversion objects match baseline', () => {
  const coercionMakers = [
    (tag, targetLog) => ({ valueOf() { targetLog.push(`${tag}:valueOf`); return 412; } }),
    (tag, targetLog) => ({ valueOf() { targetLog.push(`${tag}:valueOf`); return '512'; } }),
    (tag, targetLog) => ({
      valueOf() { targetLog.push(`${tag}:valueOf`); return {}; },
      toString() { targetLog.push(`${tag}:toString`); return '640'; },
    }),
    (tag, targetLog) => ({
      valueOf() { targetLog.push(`${tag}:valueOf`); throw new RangeError(`${tag} valueOf fail`); },
      toString() { targetLog.push(`${tag}:toString`); return '999'; },
    }),
    (tag, targetLog) => ({
      valueOf() { targetLog.push(`${tag}:valueOf`); return {}; },
      toString() { targetLog.push(`${tag}:toString`); throw new TypeError(`${tag} toString fail`); },
    }),
    (tag, targetLog) => ({
      [Symbol.toPrimitive](hint) { targetLog.push(`${tag}:toPrimitive:${hint}`); return 852; },
    }),
    (tag, targetLog) => ({
      [Symbol.toPrimitive](hint) { targetLog.push(`${tag}:toPrimitive:${hint}`); throw Symbol(`${tag} prim throw`); },
    }),
    () => Object.freeze({ valueOf: null, toString: null }),
    () => Object.create(null),
    () => Symbol('coerce'),
    () => 77n,
  ];

  compareScript((call, log) => {
    for (let a = 0; a < coercionMakers.length; a += 1) {
      for (let b = 0; b < coercionMakers.length; b += 1) {
        const viewport = {
          width: coercionMakers[a](`w${a}_${b}`, log),
          height: coercionMakers[b](`h${a}_${b}`, log),
          pointer: 'coarse',
        };
        call({ viewport }, `coerce ${a}/${b} first`);
        call({ viewport }, `coerce ${a}/${b} second`);
      }
    }
  });
});

test('M1036 stateful, throwing and proxy-trapped width/height getters preserve single-read order', () => {
  compareScript((call, log) => {
    for (let mode = 0; mode < 8; mode += 1) {
      let wReads = 0;
      let hReads = 0;
      const viewport = {};
      Object.defineProperties(viewport, {
        width: {
          enumerable: true,
          get() {
            wReads += 1;
            log.push(`vp.width#${wReads}`);
            if (mode === 1) throw new Error('width getter boom');
            if (mode === 2 && wReads > 1) return 99999;
            return mode === 3 ? '640' : 390 + mode;
          },
        },
        height: {
          enumerable: true,
          get() {
            hReads += 1;
            log.push(`vp.height#${hReads}`);
            if (mode === 4) throw new TypeError('height getter boom');
            if (mode === 5 && hReads > 1) return -12345;
            return mode === 6 ? NaN : 844 + mode;
          },
        },
        env: {
          get() { log.push('vp.env'); return mode === 7 ? null : { pointer: 'fine' }; },
        },
        media: {
          get() { log.push('vp.media'); return { hover: 'hover' }; },
        },
      });
      call({ viewport }, `stateful mode ${mode} call 1`);
      call({ viewport }, `stateful mode ${mode} call 2`);
    }

    for (let p = 0; p < 6; p += 1) {
      const target = {
        width: p % 2 === 0 ? 375 : '375',
        height: p % 3 === 0 ? 667 : NaN,
        safeAreaInsetTop: 20,
        pointer: p === 5 ? Symbol('ptr') : 'fine',
      };
      const proxy = new Proxy(target, {
        get(t, key, receiver) {
          log.push(`proxy.get:${String(key)}`);
          if (p === 3 && key === 'width') throw new Error('proxy width throw');
          return Reflect.get(t, key, receiver);
        },
        getOwnPropertyDescriptor(t, key) {
          log.push(`proxy.desc:${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(t, key);
        },
      });
      const opts = new Proxy({ viewport: proxy }, {
        get(t, key, receiver) {
          log.push(`opts.get:${String(key)}`);
          if (p === 4 && key === 'env') throw new Error('proxy opts.env throw');
          return Reflect.get(t, key, receiver);
        },
      });
      call(opts, `proxy viewport ${p} call 1`);
      call(opts, `proxy viewport ${p} call 2`);
    }
  });
});

test('M1036 safe-area inset shapes and inset getters match baseline access logs and outputs', () => {
  const insetShapes = [
    {},
    { safeAreaInsets: { top: 10, right: 11, bottom: 12, left: 13 } },
    { safeAreaInsets: { top: 0, right: -4, bottom: NaN, left: Infinity } },
    { safeAreaInsets: { top: '24', right: '0', bottom: '34', left: 'bad' } },
    { safeAreaInsetTop: 44, safeAreaInsetRight: 1, safeAreaInsetBottom: 34, safeAreaInsetLeft: 2 },
    { 'safe-area-inset-top': 15, 'safe-area-inset-right': 16, 'safe-area-inset-bottom': 17, 'safe-area-inset-left': 18 },
    { safeArea: { top: 5, right: 6, bottom: 7, left: 8 } },
    { env: { safeAreaInsetTop: 21, safeAreaInsetBottom: 22, pointer: 'coarse' } },
    { safeAreaInsets: null, safeArea: null },
    { safeAreaInsetTop: -0, safeAreaInsetRight: 0 },
    { insets: { top: 30, right: 31, bottom: 32, left: 33 } },
  ];

  compareScript((call, log) => {
    for (let i = 0; i < insetShapes.length; i += 1) {
      for (const dims of [[390, 844], ['414', '896'], [NaN, Infinity], ['bad', Symbol('h')]]) {
        const vp = { width: dims[0], height: dims[1], ...insetShapes[i] };
        call({ viewport: vp }, `inset shape ${i} ${String(dims[0])}`);
        call({ viewport: vp }, `inset shape ${i} repeat ${String(dims[0])}`);
      }
    }

    for (let mode = 0; mode < 6; mode += 1) {
      const saRaw = { top: 40, right: 41, bottom: 42, left: 43 };
      const saObj = {};
      for (const edge of ['top', 'right', 'bottom', 'left']) {
        Object.defineProperty(saObj, edge, {
          get() {
            log.push(`saObj.${edge}`);
            if (mode === 4 && edge === 'top') {
              return { valueOf() { log.push('saObj.top.valueOf'); return 33; } };
            }
            return saRaw[edge];
          },
        });
      }
      const vp = { width: 400 + mode, height: 800 };
      Object.defineProperty(vp, 'safeAreaInsetTop', {
        get() {
          log.push(`saiTop.get:${mode}`);
          if (mode === 1) throw new Error('saiTop boom');
          return mode === 2 ? 19 : 12;
        },
      });
      Object.defineProperty(vp, 'safeAreaInsets', {
        get() {
          log.push(`sai.get:${mode}`);
          if (mode === 3) throw new RangeError('sai boom');
          return saObj;
        },
      });
      call({ viewport: vp }, `inset getter mode ${mode} a`);
      call({ viewport: vp }, `inset getter mode ${mode} b`);
    }
  });
});

test('M1036 nested env/media and opts.env/opts.media getter order and error propagation match baseline', () => {
  const trace = compareScript((call, log) => {
    for (let mode = 0; mode < 10; mode += 1) {
      const envObj = makeBag(`env${mode}`, { pointer: mode % 2 === 0 ? 'coarse' : undefined });
      const mediaObj = makeBag(`media${mode}`, { hover: 'none' });
      for (const [bag, prefix] of [[envObj, 'env'], [mediaObj, 'media']]) {
        for (const key of Object.keys(bag)) {
          const val = bag[key];
          Object.defineProperty(bag, key, {
            enumerable: true,
            configurable: true,
            get() { log.push(`${prefix}.${key}`); return val; },
          });
        }
      }
      const viewport = { width: 412, height: 915 };
      Object.defineProperty(viewport, 'env', {
        get() {
          log.push('vp.env');
          if (mode === 1 || mode === 6) throw new Error(`vp.env throw ${mode}`);
          return envObj;
        },
      });
      Object.defineProperty(viewport, 'media', {
        get() {
          log.push('vp.media');
          if (mode === 2 || mode === 7) throw new TypeError(`vp.media throw ${mode}`);
          return mediaObj;
        },
      });
      const opts = { viewport };
      Object.defineProperty(opts, 'env', {
        get() {
          log.push('opts.env');
          if (mode === 3 || mode === 8) throw new Error('opts.env fatal boom');
          return mode === 5 ? null : { pointer: 'fine', prefersReducedMotion: 'reduce' };
        },
      });
      Object.defineProperty(opts, 'media', {
        get() {
          log.push('opts.media');
          if (mode === 4 || mode === 9) throw new RangeError('opts.media fatal boom');
          return { hover: 'hover', aspectRatio: '16/10' };
        },
      });
      call(opts, `order mode ${mode} first`);
      call(opts, `order mode ${mode} second`);
    }

    const throwingOptsViewport = {};
    Object.defineProperty(throwingOptsViewport, 'viewport', {
      get() { log.push('opts.viewport throw'); throw new SyntaxError('viewport accessor boom'); },
    });
    call(throwingOptsViewport, 'opts.viewport throws');

    const specialOpts = [
      Object.create({ viewport: { width: 700, height: 900 } }),
      { viewport: { width: 100, height: 200, media: { pointer: Symbol('p'), hover: () => {} } } },
      { viewport: { width: 101, height: 201, media: { pointer: {}, prefersReducedMotion: Symbol('m') } } },
      { viewport: { width: 102, height: 202, media: { prefersReducedMotion: undefined, reducedMotion: 'reduce' } } },
    ];
    for (let i = 0; i < specialOpts.length; i += 1) {
      call(specialOpts[i], `special opts ${i} a`);
      call(specialOpts[i], `special opts ${i} b`);
    }
  });

  for (let mode = 0; mode < 10; mode += 1) {
    const first = trace[mode * 2];
    if (mode === 3 || mode === 8) {
      assert.equal(first.threw, true);
      assert.equal(first.message, 'opts.env fatal boom');
      assert.ok(first.reads.includes('vp.env') && first.reads.includes('vp.media') && first.reads.includes('opts.env'));
      assert.equal(first.reads.includes('opts.media'), false);
    } else if (mode === 4 || mode === 9) {
      assert.equal(first.threw, true);
      assert.equal(first.message, 'opts.media fatal boom');
      assert.ok(first.reads.includes('opts.env') && first.reads.includes('opts.media'));
    } else {
      assert.equal(first.threw, false);
    }
  }
});

function makeBag(prefix, values = {}) {
  return {
    pointer: 'pointer' in values ? values.pointer : `${prefix}-pointer`,
    pointerCoarse: 'pointerCoarse' in values ? values.pointerCoarse : true,
    'pointer-coarse': 'pointer-coarse' in values ? values['pointer-coarse'] : false,
    hover: 'hover' in values ? values.hover : 'hover',
    anyPointer: 'anyPointer' in values ? values.anyPointer : 'fine',
    'any-pointer': 'any-pointer' in values ? values['any-pointer'] : 'none',
    anyHover: 'anyHover' in values ? values.anyHover : true,
    'any-hover': 'any-hover' in values ? values['any-hover'] : false,
    aspectRatio: 'aspectRatio' in values ? values.aspectRatio : '16 / 9',
    'aspect-ratio': 'aspect-ratio' in values ? values['aspect-ratio'] : '4 / 3',
    prefersReducedMotion: 'prefersReducedMotion' in values ? values.prefersReducedMotion : 'reduce',
    'prefers-reduced-motion': 'prefers-reduced-motion' in values ? values['prefers-reduced-motion'] : 'no-preference',
    reducedMotion: 'reducedMotion' in values ? values.reducedMotion : false,
  };
}

test('M1036 identity and value cache reference reuse, invalidation and eviction match baseline', () => {
  const sharedNestedEnv = { pointer: 'coarse', hover: 'hover' };
  const sharedNestedMedia = { anyPointer: 'fine', prefersReducedMotion: 'no-preference' };

  const trace = compareScript((call) => {
    const vpA = {
      width: 91001,
      height: 71001,
      safeAreaInsetTop: 5,
      env: { ...sharedNestedEnv },
      media: { ...sharedNestedMedia },
    };
    call({ viewport: vpA }, 'A cold');
    call({ viewport: vpA }, 'A warm identity');

    vpA.env.pointer = 'fine';
    call({ viewport: vpA }, 'A after nested env mutation');

    vpA.media.anyPointer = 'coarse';
    call({ viewport: vpA }, 'A after nested media mutation');
    vpA.width = 91002;
    call({ viewport: vpA }, 'A after width mutation');
    vpA.width = '91001';
    call({ viewport: vpA }, 'A width numeric string same numeric value');

    const vpB = {
      width: '91001',
      height: 71001,
      safeAreaInsetTop: 5,
      env: { ...sharedNestedEnv, pointer: 'fine' },
      media: { ...sharedNestedMedia, anyPointer: 'coarse' },
    };
    call({ viewport: vpB }, 'B equal values to earlier A state');
    call({ viewport: { ...vpB } }, 'fresh object value cache probe');

    vpA.media = { ...sharedNestedMedia, pointer: Symbol('noncacheable') };
    call({ viewport: vpA }, 'A noncacheable symbol field 1');
    call({ viewport: vpA }, 'A noncacheable symbol field 2');

    const vpObjMedia = {
      width: 91003,
      height: 71003,
      env: { pointer: { tag: 1 } },
    };
    call({ viewport: vpObjMedia }, 'object raw media field 1');
    vpObjMedia.env.pointer.tag = 2;
    call({ viewport: vpObjMedia }, 'object raw media field 2');

    for (let i = 0; i < 80; i += 1) {
      call({ viewport: { width: 92000 + i, height: 72000 + i } }, `evict fill ${i}`);
    }
    call({ viewport: { width: 92000, height: 72000 } }, 'after eviction revisit 0');
    call({ viewport: vpA }, 'after eviction revisit A');
  });

  assert.equal(trace[0].refId, trace[1].refId, 'warm identity hit returns same reference');
  assert.notEqual(trace[2].refId, trace[0].refId, 'nested env mutation invalidates identity cache');
});

test('M1036 cross-module cache reference policy (===) agrees with baseline', () => {
  const makeVp = (w) => ({ width: w, height: Math.round(w * 2), safeAreaInsetTop: 3 });
  const bVp1 = makeVp(93001);
  const bVp2 = makeVp(93001);
  const cVp1 = makeVp(93001);
  const cVp2 = makeVp(93001);

  const bA1 = baselineNormalize({ viewport: bVp1 });
  const bA2 = baselineNormalize({ viewport: bVp1 });
  const bB1 = baselineNormalize({ viewport: bVp2 });
  const cA1 = currentNormalize({ viewport: cVp1 });
  const cA2 = currentNormalize({ viewport: cVp1 });
  const cB1 = currentNormalize({ viewport: cVp2 });

  assert.equal(bA1 === bA2, true);
  assert.equal(cA1 === cA2, bA1 === bA2);
  assert.equal(bB1 === bA1, true);
  assert.equal(cB1 === cA1, bB1 === bA1);
  assert.deepStrictEqual(cA1, bA1);
  assert.deepStrictEqual(cB1, bB1);

  const optsEnvErr = new Error('shared sentinel');
  const bOpts = {
    viewport: makeVp(93002),
    get env() { throw optsEnvErr; },
  };
  const cOpts = {
    viewport: makeVp(93002),
    get env() { throw optsEnvErr; },
  };
  let bThrew = null;
  let cThrew = null;
  try { baselineNormalize(bOpts); } catch (e) { bThrew = e; }
  try { currentNormalize(cOpts); } catch (e) { cThrew = e; }
  assert.equal(bThrew, optsEnvErr);
  assert.equal(cThrew, optsEnvErr);
});

test('M1036 deterministic 420-case mixed differential sweep covers env/media/safe-area/dimensions', () => {
  let seed = 0x1036abcd;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = (arr) => arr[next() % arr.length];
  const widths = [0, 320, 375, 390, 768, 1024, 1920, -1, -0, NaN, Infinity, '375', ' 390 ', '', 'abc', null, undefined, true, 12n];
  const heights = [0, 568, 667, 844, 1024, 1080, -5, NaN, -Infinity, '844', 'bad', null, undefined, false, 9n];
  const pointers = [undefined, null, 'fine', 'coarse', 'none', 'FINE', ' coarse ', true, false, '', 42, 'unknown'];
  const hovers = [undefined, null, 'hover', 'none', 'HOVER', ' none ', true, false, 'bad'];
  const motions = [undefined, null, 'reduce', 'no-preference', 'REDUCE', ' reduce ', true, false, 'other'];
  const ratios = [undefined, null, 0, 1.5, -2, NaN, '16/9', ' 4 / 3 ', '1.77', '0/5', 'bad', ''];
  const insetTops = [undefined, 0, 20, -5, '44', NaN, Infinity];

  const bags = new Map();
  const makeRandomBag = (kind, idx) => ({
    pointer: pick(pointers),
    'pointer-coarse': pick([undefined, true, false]),
    hover: pick(hovers),
    anyPointer: pick(pointers),
    anyHover: pick(hovers),
    'aspect-ratio': pick(ratios),
    prefersReducedMotion: pick(motions),
    _tag: `${kind}:${idx}`,
  });

  const pool = Array.from({ length: 24 }, (_, idx) => {
    const vp = {
      width: pick(widths),
      height: pick(heights),
      _id: idx,
    };
    if (next() % 3 === 0) vp.safeAreaInsetTop = pick(insetTops);
    if (next() % 4 === 0) vp.safeAreaInsets = { top: pick(insetTops), bottom: 12 };
    const envIdx = next() % 40;
    if (!bags.has(`env:${envIdx}`)) bags.set(`env:${envIdx}`, makeRandomBag('env', envIdx));
    if (next() % 2 === 0) vp.env = bags.get(`env:${envIdx}`);
    const mediaIdx = next() % 40;
    if (!bags.has(`media:${mediaIdx}`)) bags.set(`media:${mediaIdx}`, makeRandomBag('media', mediaIdx));
    if (next() % 2 === 0) vp.media = bags.get(`media:${mediaIdx}`);
    return vp;
  });

  const script = [];
  for (let i = 0; i < 420; i += 1) {
    const vpIdx = next() % pool.length;
    script.push({ type: 'call', vpIdx, envIdx: next() % 3 === 0 ? next() % 30 : -1, mediaIdx: next() % 3 === 0 ? next() % 30 : -1, label: `fuzz ${i}` });
    if (i % 7 === 0) {
      script.push({ type: 'mutate', vpIdx, width: pick(widths), envIdx: next() % 20, label: `fuzz ${i} mutated` });
    }
  }

  const buildExecutor = () => {
    const livePool = pool.map((vp) => {
      const copy = { ...vp };
      if (vp.safeAreaInsets) copy.safeAreaInsets = { ...vp.safeAreaInsets };
      return copy;
    });
    const optsCache = new Map();
    return (call) => {
      for (const step of script) {
        if (step.type === 'mutate') {
          const vp = livePool[step.vpIdx];
          vp.width = step.width;
          vp.env = makeStaticBag(`mut:${step.envIdx}`);
          continue;
        }
        const key = `${step.vpIdx}:${step.envIdx}:${step.mediaIdx}`;
        let opts = optsCache.get(key);
        if (!opts) {
          opts = { viewport: livePool[step.vpIdx] };
          if (step.envIdx >= 0) opts.env = makeStaticBag(`optEnv:${step.envIdx}`);
          if (step.mediaIdx >= 0) opts.media = makeStaticBag(`optMedia:${step.mediaIdx}`);
          optsCache.set(key, opts);
        }
        opts.viewport = livePool[step.vpIdx];
        call(opts, step.label);
      }
    };
  };

  compareScript((call) => {
    buildExecutor()(call);
  }, '420-case deterministic sweep');
});

function makeStaticBag(tag) {
  let h = 0;
  for (let i = 0; i < tag.length; i += 1) h = (Math.imul(h, 31) + tag.charCodeAt(i)) | 0;
  const ptrs = [undefined, null, 'fine', 'coarse', 'none', true, ' coarse '];
  const hov = [undefined, null, 'hover', 'none', false];
  const mot = [undefined, 'reduce', 'no-preference', false];
  return {
    pointer: ptrs[Math.abs(h) % ptrs.length],
    hover: hov[Math.abs(h >> 3) % hov.length],
    prefersReducedMotion: mot[Math.abs(h >> 5) % mot.length],
    aspectRatio: (Math.abs(h) % 3 === 0) ? '16/9' : undefined,
  };
}

test('M1036 module surface unchanged and source stays pure ESM browser-safe LF', () => {
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
  const source = fs.readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');
  assert.equal(source.includes('\r'), false, 'kernel-tree-encode.mjs must use LF line endings');
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/import\s*\(\s*['"]node:/.test(source), false);
  assert.equal(/\beval\s*\(/.test(source), false);
  assert.equal(/\bnew\s+Function\b/.test(source), false);
  assert.equal(typeof currentNormalize, 'function');
});
