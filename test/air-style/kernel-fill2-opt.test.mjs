/**
 * M1055 KERNELFILL2OPT: differential parity guard for fillRawFields unrolling
 * and encodeTreeV2 entry-loop changes in `src/air-style/kernel-tree-encode.mjs`.
 *
 * - Compares `normalizeResolverViewport` (which drives private `fillRawFields`)
 *   against the fixed-SHA baseline module across 500 randomized viewport /
 *   nested env / media source scenarios, including order-logging getters,
 *   throwing getters (including `prefers-reduced-motion` -> REDUCED_MOTION_THREW),
 *   null/string/array nested sources, non-cacheable object/symbol values and
 *   repeated identity-cache hits.
 * - Compares `encodeTreeV2` Uint8Array bytes byte-for-byte on complex random
 *   and hand-built trees across schemaRev, safe-area, media, pseudo-state and
 *   pseudo-element options, plus error parity and export/source hygiene.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-style/kernel-tree-encode.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = '4bd0e7f40708015c28b4ececda3327cb22528e7e';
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
  const dir = path.join(outDir, `kernel-fill2-opt-base-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'kernel-tree-encode-base.mjs');
  try {
    fs.writeFileSync(file, rewritten, 'utf8');
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (!hadOutDir) {
      try { fs.rmdirSync(outDir); } catch { /* non-empty */ }
    }
  }
}

const baselineMod = await loadBaselineModule();
const baselineNormalize = baselineMod.normalizeResolverViewport;
const currentNormalize = currentMod.normalizeResolverViewport;
const baselineEncode = baselineMod.encodeTreeV2;
const currentEncode = currentMod.encodeTreeV2;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

const SHARED_SYMBOL = Symbol('shared-vp-value');
const SOURCE_PROPS = [
  'pointer', 'pointerCoarse', 'pointer-coarse', 'hover', 'anyPointer', 'any-pointer',
  'anyHover', 'any-hover', 'aspectRatio', 'aspect-ratio', 'prefersReducedMotion',
  'prefers-reduced-motion', 'reducedMotion',
];
const FIELD_VALUES = [
  undefined, null, 'fine', 'coarse', 'none', 'hover', 'reduce', 'no-preference',
  true, false, '16/9', '1.5', 1.25, 0, -0, NaN, '', '  16 / 10  ', 'bogus',
];

function makeLoggingSource(label, log, rng, options) {
  const target = {};
  const values = {};
  for (const key of SOURCE_PROPS) {
    values[key] = pick(rng, FIELD_VALUES);
    if (rng() < 0.35) delete values[key];
  }
  if (options.forceMotionKebabThrow) {
    delete values.prefersReducedMotion;
    values['prefers-reduced-motion'] = 'THROW_MOTION_KEBAB';
  } else if (options.forceMotionCamelThrow) {
    values.prefersReducedMotion = 'THROW_MOTION_CAMEL';
  } else if (options.forceReducedMotionThrow) {
    delete values.prefersReducedMotion;
    delete values['prefers-reduced-motion'];
    values.reducedMotion = 'THROW_REDUCED_MOTION';
  }
  if (options.useObjectValue) values.pointer = { toString() { return 'coarse'; } };
  if (options.useSymbolValue) values.hover = SHARED_SYMBOL;
  for (const key of SOURCE_PROPS) {
    if (!(key in values)) continue;
    const v = values[key];
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      get() {
        log.push(`${label}.${key}`);
        if (typeof v === 'string' && v.startsWith('THROW_')) {
          throw new Error(`${label}:${key}:${v}`);
        }
        return v;
      },
    });
  }
  return target;
}

function runNormalizeTrace(normalize, seed) {
  const rng = mulberry32(seed);
  const log = [];
  const refs = new Map();
  const trace = [];
  const record = (label, options) => {
    const before = log.length;
    try {
      const value = normalize(options);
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
      });
    } catch (err) {
      trace.push({
        label,
        threw: true,
        name: err && err.name,
        message: err && err.message,
        reads: log.slice(before),
      });
    }
  };

  const buildViewport = (optsFlags) => {
    if (optsFlags.nonObjectVp) {
      return pick(rng, [undefined, null, 0, 'vp', false, true]);
    }
    const vp = makeLoggingSource('vp', log, rng, optsFlags);
    const width = pick(rng, [0, -0, 375, 390, 1024.5, NaN, Infinity, '390', '768px', null, undefined]);
    const height = pick(rng, [0, 667, 844, 900, -12, NaN, '844', null, undefined]);
    Object.defineProperty(vp, 'width', {
      configurable: true,
      get() { log.push('vp.width'); return width; },
    });
    Object.defineProperty(vp, 'height', {
      configurable: true,
      get() { log.push('vp.height'); return height; },
    });
    const nestedKind = rng();
    let env;
    let media;
    if (nestedKind < 0.35) env = makeLoggingSource('nestedEnv', log, rng, {});
    else if (nestedKind < 0.5) env = null;
    else if (nestedKind < 0.65) env = 'nested-string-env';
    else if (nestedKind < 0.75) env = 42;
    else if (nestedKind < 0.85) env = ['coarse'];
    if (rng() < 0.55) {
      const mKind = rng();
      if (mKind < 0.5) media = makeLoggingSource('nestedMedia', log, rng, {});
      else if (mKind < 0.7) media = null;
      else if (mKind < 0.85) media = 'media-string';
      else media = { pointer: 'fine' };
    }
    Object.defineProperty(vp, 'env', {
      configurable: true,
      get() {
        log.push('vp.env');
        if (optsFlags.throwEnvGetter) throw new Error('env getter boom');
        return env;
      },
    });
    Object.defineProperty(vp, 'media', {
      configurable: true,
      get() {
        log.push('vp.media');
        if (optsFlags.throwMediaGetter) throw new Error('media getter boom');
        return media;
      },
    });
    return vp;
  };

  for (let i = 0; i < 100; i += 1) {
    const flags = {
      nonObjectVp: i < 4,
      forceMotionKebabThrow: i % 7 === 0,
      forceMotionCamelThrow: i % 11 === 0,
      forceReducedMotionThrow: i % 13 === 0,
      useObjectValue: i % 17 === 0,
      useSymbolValue: i % 19 === 0,
      throwEnvGetter: i % 23 === 0,
      throwMediaGetter: i % 29 === 0,
    };
    const viewport = buildViewport(flags);
    const envSource = rng() < 0.6
      ? (rng() < 0.7 ? makeLoggingSource('envOpt', log, rng, {}) : pick(rng, [null, 'opt-env', 7]))
      : undefined;
    const mediaSource = rng() < 0.6
      ? (rng() < 0.7 ? makeLoggingSource('mediaOpt', log, rng, {}) : pick(rng, [null, 'opt-media', false]))
      : undefined;
    record(`seed=${seed} case=${i} first`, { viewport, env: envSource, media: mediaSource });
    record(`seed=${seed} case=${i} warm`, { viewport, env: envSource, media: mediaSource });
  }
  return trace;
}

test('M1055 fillRawFields matches baseline across 500 randomized viewport/media getter cases', () => {
  for (let seed = 1; seed <= 5; seed += 1) {
    const baseTrace = runNormalizeTrace(baselineNormalize, seed * 7919);
    const curTrace = runNormalizeTrace(currentNormalize, seed * 7919);
    assert.equal(curTrace.length, baseTrace.length, `seed ${seed} trace length`);
    for (let i = 0; i < curTrace.length; i += 1) {
      assert.deepStrictEqual(curTrace[i], baseTrace[i], `seed ${seed} step ${i}`);
      if (!curTrace[i].threw) {
        assert.deepStrictEqual(curTrace[i].frozen, [true, true, true], `seed ${seed} frozen ${i}`);
      }
    }
  }
});

test('M1055 explicit REDUCED_MOTION_THREW and non-cacheable raw field parity', () => {
  for (const mode of ['camel', 'kebab', 'reducedMotion']) {
    const script = (normalize) => {
      const log = [];
      const vp = {};
      Object.defineProperty(vp, 'prefersReducedMotion', {
        get() {
          log.push('prefersReducedMotion');
          if (mode === 'camel') throw new Error('prm camel throw');
          return undefined;
        },
      });
      Object.defineProperty(vp, 'prefers-reduced-motion', {
        get() {
          log.push('prefers-reduced-motion');
          if (mode === 'kebab') throw new Error('prm kebab throw');
          return undefined;
        },
      });
      Object.defineProperty(vp, 'reducedMotion', {
        get() {
          log.push('reducedMotion');
          if (mode === 'reducedMotion') throw new Error('reducedMotion throw');
          return 'reduce';
        },
      });
      const a = normalize({ viewport: vp, env: { prefersReducedMotion: 'no-preference' } });
      const b = normalize({ viewport: vp, env: { prefersReducedMotion: 'reduce' } });
      return {
        log,
        a,
        b,
        same: a === b,
        frozen: [Object.isFrozen(a), Object.isFrozen(a.safeArea), Object.isFrozen(a.media)],
      };
    };
    assert.deepStrictEqual(script(currentNormalize), script(baselineNormalize), mode);
  }
});

function makeElement(tag, props = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: tag,
    childNodes: children,
    attributes: props.attributes || {},
    style: props.style || {},
    textContent: props.textContent || '',
  };
  if (props.id !== undefined) node.id = props.id;
  if (props.className !== undefined) node.className = props.className;
  if (props.disabled !== undefined) node.disabled = props.disabled;
  if (props.checked !== undefined) node.checked = props.checked;
  if (props.__pseudoElements) node.__pseudoElements = props.__pseudoElements;
  if (props.__pseudoStates) node.__pseudoStates = props.__pseudoStates;
  return node;
}

function makeRandomTree(rng, depth, budget) {
  const counter = { n: 0 };
  const build = (level) => {
    counter.n += 1;
    if (level >= depth || counter.n >= budget || rng() < 0.25) {
      return {
        nodeType: 3,
        tagName: '#TEXT',
        textContent: pick(rng, ['', 'hello', '中文文本🚀', 'a'.repeat(40), `t-${counter.n}`]),
        childNodes: [],
        attributes: {},
        style: {},
      };
    }
    const tag = pick(rng, ['div', 'span', 'button', 'input', 'section', 'p', 'A']);
    const kids = [];
    const count = Math.floor(rng() * 4);
    for (let i = 0; i < count; i += 1) kids.push(build(level + 1));
    const mapAttrs = rng() < 0.2
      ? new Map([['data-x', '1'], ['hidden', true], ['title', null]])
      : {
        'data-k': `v${counter.n}`,
        title: rng() < 0.5 ? 't"q' : null,
        role: pick(rng, ['button', 'main', undefined]),
      };
    const style = pick(rng, [
      { color: 'red', display: 'flex' },
      { fontSize: '14px', marginTop: '4px !important' },
      'color: blue; font-weight: bold',
      {},
      null,
    ]);
    return makeElement(tag, {
      id: rng() < 0.4 ? `id-${counter.n}` : undefined,
      className: pick(rng, ['a b', 'x', '']),
      disabled: rng() < 0.2,
      checked: rng() < 0.15,
      attributes: mapAttrs,
      style,
      textContent: rng() < 0.3 ? `txt-${counter.n}` : '',
      __pseudoElements: rng() < 0.15 ? ['::before', ':after'] : undefined,
      __pseudoStates: rng() < 0.2 ? ['hover', 'focus'] : undefined,
    }, kids);
  };
  return {
    nodeType: 9,
    tagName: '#DOCUMENT',
    childNodes: [build(0), build(0)],
    attributes: {},
    style: {},
  };
}

function compareEncode(tree, options, label) {
  const expected = baselineEncode(tree, options);
  const actual = currentEncode(tree, options);
  assert.ok(actual instanceof Uint8Array, `${label}: returns Uint8Array`);
  assert.equal(actual.byteLength, expected.byteLength, `${label}: byteLength`);
  assert.deepStrictEqual(actual, expected, `${label}: bytes`);
}

test('M1055 encodeTreeV2 bytes match baseline across random complex trees and options', () => {
  const rng = mulberry32(1055001);
  const optionSets = [
    {},
    { viewport: { width: 390, height: 844 }, schemaRev: 1 },
    { viewport: { width: 1440, height: 900 }, schemaRev: 2, uaDefaults: false },
    { viewport: { width: 768, height: 1024 }, schemaRev: 3, defaultFontSize: 18 },
    { safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 }, schemaRev: 3 },
    { safeAreaInsets: [10, 20, 30, 40], viewport: { width: 500, height: 500 } },
    { media: { pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce', aspectRatio: '16/9' } },
    { pseudoStates: ['hover', 'active'], pseudoElements: ['::before', ':after'] },
    { globalPseudoStates: new Set(['focus', 'disabled']), pseudoElements: ['::placeholder'] },
    { nodePseudoStates: (node) => (node.tagName === 'BUTTON' ? ['hover'] : []), schemaRev: 3 },
    { nodePseudoStates: { 'id-1': ['focus-visible'] }, schemaRev: 2 },
  ];
  for (let i = 0; i < 40; i += 1) {
    const tree = makeRandomTree(rng, 4, 90);
    const opts = optionSets[i % optionSets.length];
    compareEncode(tree, opts, `random-tree-${i}`);
    compareEncode(tree, opts, `random-tree-${i}-warm`);
  }
});

test('M1055 encodeTreeV2 error parity and source hygiene', () => {
  const badCalls = [
    [null, {}],
    ['root', {}],
    [makeElement('div'), { schemaRev: 9 }],
    [makeElement('div'), { pseudoElements: [''] }],
    [makeElement('div'), { pseudoElements: [123] }],
    [{ tagName: 'div', childNodes: [null] }, {}],
    [makeElement('div'), { media: [1, 2] }],
  ];
  for (let i = 0; i < badCalls.length; i += 1) {
    const [root, opts] = badCalls[i];
    let baseErr = null;
    let curErr = null;
    try { baselineEncode(root, opts); } catch (e) { baseErr = e; }
    try { currentEncode(root, opts); } catch (e) { curErr = e; }
    assert.equal(Boolean(curErr), Boolean(baseErr), `bad call ${i} threw parity`);
    if (baseErr) {
      assert.equal(curErr.name, baseErr.name, `bad call ${i} error name`);
      assert.equal(curErr.message, baseErr.message, `bad call ${i} error message`);
    }
  }

  const source = fs.readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');
  assert.ok(!source.includes('\r'), 'source uses LF');
  assert.ok(!/from\s+['"]node:/.test(source), 'source has no node: imports');
  assert.ok(!/\beval\s*\(/.test(source), 'source has no eval');
  assert.ok(!/new\s+Function\b/.test(source), 'source has no new Function');
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
});
