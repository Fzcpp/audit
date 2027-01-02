// Differential fuzz + mutation-isolation tests for the layout-options text
// style fast path (`textStyleFor` / `ownDeclarationsFor` inside
// `createResolverLayoutHooks`). The baseline logic is the pre-optimization
// `HEAD` version of layout-options.mjs loaded from git with its relative
// imports rewritten to this worktree's file URLs, sharing the same bound
// value-core adapter. Every case compares deep-strict-equal output and
// verifies that mutating a returned object never leaks into later calls.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import * as currentModule from '../../src/air-assembly/layout-options.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { STYLE_V2_ENUM, STYLE_V2_KIND, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD, SIDE_V2_FONT_STYLE, SIDE_V2_WHITE_SPACE, SIDE_V2_WORD_BREAK, SIDE_V2_OVERFLOW_WRAP, STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';

let baselineModule = null;
const priorValueProvider = getValueCoreAdapterProvider();
let valueAdapter = null;
let coreExports = null;

before(async () => {
  const wasmBytes = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  coreExports = instance.exports;
  valueAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
  setValueCoreAdapterProvider(valueAdapter);

  const BASE_SHA = 'c4967feef03538480260d03b7e50fa7b9b670b33';
  let baseSource = null;
  for (const ref of [`${BASE_SHA}:src/air-assembly/layout-options.mjs`, `audit-tower-base:src/air-assembly/layout-options.mjs`]) {
    try {
      const text = execFileSync('git', ['show', ref], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (text.includes('const applyOwnLength = (prop, targetKey, convert) => {')) {
        baseSource = text;
        break;
      }
    } catch (_err) {
      // try next ref
    }
  }
  assert.ok(baseSource, 'pre-optimization baseline layout-options.mjs found in git');
  assert.notEqual(baseSource, fs.readFileSync(new URL('../../src/air-assembly/layout-options.mjs', import.meta.url), 'utf8'), 'baseline source differs from optimized source');
  const selfUrl = pathToFileURL(new URL('../../src/air-assembly/layout-options.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href;
  const rewritten = baseSource.replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, spec) => `from '${new URL(spec, selfUrl).href}'`);
  baselineModule = await import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
});

after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

const F32 = new Float32Array(1);
const U32 = new Uint32Array(F32.buffer);
function f32Bits(value) {
  F32[0] = value;
  return U32[0] >>> 0;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROP_NAMES = [
  'letter-spacing', 'letterSpacing', 'word-spacing', 'wordSpacing',
  'line-height', 'lineHeight', 'lineHeightPx', 'text-align', 'textAlign',
  'white-space', 'whiteSpace', 'word-break', 'wordBreak',
  'overflow-wrap', 'overflowWrap', 'word-wrap', 'wordWrap',
  'font-weight', 'fontWeight', 'font-style', 'fontStyle',
  'font-size', 'fontSize', 'font', 'all',
  'WORD-SPACING', '  Line-Height  ', '-webkit-line-height', '--custom-ls',
  'color', 'width', '', null, undefined,
];

const RAW_VALUES = [
  '1e1px', '1E-1em', '+2.5e1%', '-1e2px', '1e-3', '1.5e0rem', '1e400px', '1e-400em',
  undefined, null, 0, 1, -1, 2.5, -0.5, 16, 400, 700, 1200, NaN, Infinity, -Infinity,
  '', ' ', '0', '0px', '1.5', '1.5em', '-0.2em', '10%', '-5%', '150%',
  '2rem', '1.25rem', '18px', '20PX', ' normal ', 'NORMAL', 'initial', 'inherit',
  'unset', 'revert', 'revert-layer', 'auto', 'calc(1px + 2px)', 'min(1px, 2px)',
  'var(--ls)', 'var(--ls, 3px)', 'var(--missing)', '!important',
  '2px !important', '2px ! important', 'bold', '700', 'normal', 'lighter', 'bolder',
  'italic', 'oblique', 'oblique 12deg', 'oblique   15deg', 'OBLIQUE\t20DEG',
  'left', 'center', 'right', 'justify', 'start', 'end',
  'nowrap', 'pre', 'pre-wrap', 'break-spaces', 'pre-line',
  'break-all', 'keep-all', 'break-word', 'anywhere',
  'italic bold 20px/1.5 sans-serif', 'bold 16px/2 Arial, sans-serif',
  'bogus', '10deg', '0.1em', '  0.5rem !important  ',
];

const ARRAY_VALUES = [
  ['2px'], [1, 2], ['a', 'b'], [], [null], [undefined], ['italic', 'bold'],
];

const SELECTORS = [
  '.a', '.b', '.c', 'div', 'span', '.p > .c', '#root .a', '.a.b',
  'div.a', ':not(.b)', '.p .c', null, 42, '',
];

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randValue(rng) {
  const r = rng();
  if (r < 0.05) return pick(rng, ARRAY_VALUES);
  if (r < 0.08) return { value: pick(rng, RAW_VALUES), important: rng() < 0.5 };
  return pick(rng, RAW_VALUES);
}

function randStyle(rng, mode) {
  const r = rng();
  if (mode === 'string' || (mode === undefined && r < 0.3)) {
    const parts = [];
    const count = Math.floor(rng() * 5);
    for (let i = 0; i < count; i += 1) {
      const prop = typeof pick(rng, PROP_NAMES) === 'string' ? pick(rng, PROP_NAMES) : 'letter-spacing';
      const val = typeof RAW_VALUES[Math.floor(rng() * 40)] === 'string' ? pick(rng, RAW_VALUES.slice(16, 62)) : '1em';
      const imp = rng() < 0.2 ? ' !important' : '';
      parts.push(`${prop}: ${String(val)}${imp}`);
    }
    return parts.join('; ');
  }
  if (mode === 'null' || r < 0.08) return pick(rng, [null, undefined, '']);
  const style = {};
  const count = Math.floor(rng() * 7);
  for (let i = 0; i < count; i += 1) {
    const prop = pick(rng, PROP_NAMES);
    if (prop === null || prop === undefined) continue;
    style[prop] = randValue(rng);
  }
  if (rng() < 0.15) style.cssText = 'letter-spacing: 1px; font-weight: 600';
  if (rng() < 0.08) style.length = 3;
  if (rng() < 0.05) style.fnProp = () => 'ignored';
  return style;
}

function buildAstOrText(selector) {
  if (typeof selector !== 'string' || selector === '') return selector;
  if (selector === ':not(.b)') return parseSelectorList(':not(.b)');
  return selector;
}

function makeV2Row(rng) {
  if (rng() < 0.4) return null;
  const row = new Uint32Array(128);
  row[STYLE_V2_WORD.FONT_SIZE_KIND] = STYLE_V2_KIND.scalar.value;
  row[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Bits(pick(rng, [0, 12, 16, 20, 24, 32]));
  row[STYLE_V2_WORD.LINE_HEIGHT_KIND] = pick(rng, [
    STYLE_V2_KIND.lineHeight.unset,
    STYLE_V2_KIND.lineHeight.normal,
    STYLE_V2_KIND.lineHeight.unitless,
    STYLE_V2_KIND.lineHeight.px,
  ]);
  row[STYLE_V2_WORD.LINE_HEIGHT_VALUE] = f32Bits(pick(rng, [0, 1.2, 1.5, 20, 28]));
  row[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Bits(pick(rng, [0, 1, -1, 2.5]));
  row[STYLE_V2_PAINT_WORD.FONT_WEIGHT] = f32Bits(pick(rng, [0, 300, 400, 700, 900, 1200]));
  row[STYLE_V2_WORD.TEXT_ALIGN] = Math.floor(rng() * 7);
  row[STYLE_V2_WORD.WHITE_SPACE] = Math.floor(rng() * 7);
  row[SIDE_TABLE_REF_WORD.textExtras] = Math.floor(rng() * 4);
  return row;
}

function makeSideTables(rng) {
  const textExtras = [
    {
      fontStyle: SIDE_V2_FONT_STYLE.normal,
      whiteSpace: SIDE_V2_WHITE_SPACE.normal ?? 1,
      wordBreak: SIDE_V2_WORD_BREAK.normal ?? 1,
      overflowWrap: SIDE_V2_OVERFLOW_WRAP.normal ?? 1,
    },
    {
      fontStyle: SIDE_V2_FONT_STYLE.italic,
      whiteSpace: SIDE_V2_WHITE_SPACE.preWrap ?? 3,
      wordBreak: SIDE_V2_WORD_BREAK.breakAll ?? 2,
      overflowWrap: SIDE_V2_OVERFLOW_WRAP.breakWord ?? 2,
    },
    {
      fontStyle: SIDE_V2_FONT_STYLE.oblique,
      whiteSpace: 99,
      wordBreak: SIDE_V2_WORD_BREAK.keepAll ?? 3,
      overflowWrap: SIDE_V2_OVERFLOW_WRAP.anywhere ?? 3,
    },
  ];
  void rng;
  return { textExtras };
}

function makeScenario(seed) {
  const rng = mulberry32(seed);
  const depth = Math.floor(rng() * 4);
  const nodes = [];
  const entries = new Map();
  const sideTables = makeSideTables(rng);

  const rootNode = {
    nodeType: rng() < 0.8 ? 1 : 3,
    tagName: 'DIV',
    parentNode: null,
    style: randStyle(rng),
  };
  nodes.push(rootNode);
  let prev = [rootNode];
  for (let d = 1; d <= depth; d += 1) {
    const next = [];
    for (const parent of prev) {
      const kids = 1 + Math.floor(rng() * 3);
      for (let k = 0; k < kids; k += 1) {
        const nodeTypeRoll = rng();
        const node = {
          nodeType: nodeTypeRoll < 0.7 ? 1 : (nodeTypeRoll < 0.9 ? 3 : 2),
          tagName: pick(rng, ['DIV', 'SPAN', 'P']),
          id: rng() < 0.2 ? 'root' : '',
          className: pick(rng, ['a', 'b', 'c', 'a b', 'p', 'c a']),
          parentNode: parent,
          style: randStyle(rng),
        };
        nodes.push(node);
        next.push(node);
      }
    }
    prev = next;
  }

  for (const node of nodes) {
    if (rng() < 0.9) {
      const eff = new Map();
      for (const prop of ['font-size', 'letter-spacing', 'word-spacing', 'line-height', 'text-align', 'white-space', 'word-break', 'overflow-wrap', 'font-weight', 'font-style']) {
        if (rng() < 0.45) eff.set(prop, pick(rng, RAW_VALUES.filter((v) => v !== undefined)));
      }
      const v2Row = makeV2Row(rng);
      const rawCustomRoll = rng();
      let rawCustom;
      if (rawCustomRoll < 0.2) rawCustom = new Map([['--ls', '0.1em'], ['--missing', '3px']]);
      else if (rawCustomRoll < 0.3) rawCustom = { '--ls': '5px' };
      else rawCustom = new Map();
      entries.set(node, {
        node: rng() < 0.85 ? node : undefined,
        fontSize: pick(rng, [undefined, null, 0, 14, 16, 20, '18px', '1.5em']),
        fontWeight: pick(rng, [undefined, 400, 700, 'bold']),
        whiteSpace: pick(rng, [undefined, 'normal', 'nowrap', 'break-spaces']),
        wordBreak: pick(rng, [undefined, 'normal', 'break-all']),
        overflowWrap: pick(rng, [undefined, 'normal', 'anywhere']),
        effective: rng() < 0.85 ? eff : null,
        rawCustom,
        computedBox: rng() < 0.4 ? { relevant: rng() < 0.8, fontStyle: pick(rng, ['normal', 'italic', 'oblique 11deg']), whiteSpace: 'normal', wordBreak: 'normal', overflowWrap: 'normal' } : undefined,
        styleRecordV2: v2Row || undefined,
        record: rng() < 0.3 ? v2Row : undefined,
      });
    }
  }

  const rules = [];
  const ruleCount = Math.floor(rng() * 5);
  for (let i = 0; i < ruleCount; i += 1) {
    const selector = pick(rng, SELECTORS);
    const declarations = [];
    const declCount = Math.floor(rng() * 5);
    for (let j = 0; j < declCount; j += 1) {
      const prop = pick(rng, PROP_NAMES);
      declarations.push({
        prop,
        value: randValue(rng),
        important: rng() < 0.2 ? true : (rng() < 0.1 ? 'important' : false),
      });
    }
    rules.push({
      ast: buildAstOrText(selector),
      selector,
      declarations,
      media: pick(rng, [null, undefined, '', '(min-width: 500px)', '(max-width: 900px)', '(min-width: 2000px)', 'screen']),
      order: i + Math.floor(rng() * 3),
    });
  }

  const mode = pick(rng, ['fake', 'sideOnly', 'kernelLike', 'accessor']);
  const scxRows = new Map();
  for (const node of nodes) {
    scxRows.set(node, {
      wordSpacingKind: pick(rng, [0, 1, 2, 2]),
      wordSpacingValue: pick(rng, [0, 5, 10, 50, 150]),
      wordSpacingDeclared: rng() < 0.5,
    });
  }

  const rootFontSize = pick(rng, [16, 20, undefined]);
  const accessorByNode = new Map();
  for (const node of nodes) {
    const r = rng();
    accessorByNode.set(node, r < 0.2 ? undefined : {
      fontSize: pick(rng, [16, 20, '1.25rem', undefined]),
      letterSpacing: randValue(rng),
      wordSpacing: randValue(rng),
      lineHeight: randValue(rng),
      textAlign: randValue(rng),
      fontStyle: randValue(rng),
    });
  }
  const resolver = {
    _rules: rng() < 0.8 ? rules : undefined,
    getRootFontSize: () => rootFontSize,
  };
  if (mode !== 'fake' || rng() < 0.7) {
    resolver._lookupSideEntry = (node) => entries.get(node) || null;
  }
  if (mode !== 'fake') {
    resolver.resolveNode = (node) => entries.get(node)?.record || null;
    resolver.resolvePseudo = (node) => entries.get(node)?.record || null;
  }
  if (mode === 'kernelLike' || mode === 'accessor') {
    resolver.getStyleRecordV2 = (node) => entries.get(node)?.styleRecordV2 || null;
    resolver.getStyleRecordV2SideTables = () => sideTables;
  }
  if (mode === 'accessor') {
    resolver.getTextStyle = (node) => accessorByNode.get(node);
    resolver.getComputedExtraStyle = (node) => scxRows.get(node);
  }

  const pseudoNodes = [];
  for (const node of nodes.slice(0, 3)) {
    if (rng() < 0.4) pseudoNodes.push({ nodeType: 1, pseudoOf: node, pseudo: rng() < 0.5 ? '::before' : '::after' });
  }

  const viewports = [
    { width: 800, height: 600 },
    { width: 400, height: 300 },
    undefined,
    null,
  ];
  return { resolver, nodes, pseudoNodes, viewports };
}

test('layout-options differential fuzz: >=5000 randomized scenarios match HEAD baseline deeply', () => {
  assert.ok(baselineModule, 'baseline module loaded from git HEAD');
  assert.deepEqual(
    Object.keys(currentModule).sort(),
    Object.keys(baselineModule).sort(),
  );
  let compared = 0;
  const CASES = 5000;
  for (let seed = 1; seed <= CASES; seed += 1) {
    const { resolver, nodes, pseudoNodes, viewports } = makeScenario(seed);
    const opts = seed % 5 === 0 ? {} : { viewport: { width: 800, height: 600 } };
    const hooksCurrent = createResolverLayoutHooks(resolver, opts);
    const hooksBaseline = baselineModule.createResolverLayoutHooks(resolver, opts);

    const ctxCurrent = buildLayoutCallContext({ viewport: { width: 800, height: 600 } }, hooksCurrent);
    const ctxBaseline = baselineModule.buildLayoutCallContext({ viewport: { width: 800, height: 600 } }, hooksBaseline);

    assert.equal(typeof hooksCurrent.getTextStyle, typeof hooksBaseline.getTextStyle, `seed=${seed} getTextStyle exposure mismatch`);
    assert.equal(typeof ctxCurrent.getTextStyle, typeof ctxBaseline.getTextStyle, `seed=${seed} ctx getTextStyle exposure mismatch`);
    const allNodes = nodes.concat(pseudoNodes);
    if (typeof hooksBaseline.getTextStyle === 'function') {
      for (const node of allNodes) {
        for (const vp of viewports) {
          const directExpected = hooksBaseline.getTextStyle(node, vp);
          const directActual = hooksCurrent.getTextStyle(node, vp);
          assert.deepEqual(directActual, directExpected, `seed=${seed} direct hook mismatch (vp=${JSON.stringify(vp)})`);
          compared += 1;
        }
        if (typeof ctxBaseline.getTextStyle === 'function') {
          const ctxExpected = ctxBaseline.getTextStyle(node);
          const ctxActual = ctxCurrent.getTextStyle(node);
          assert.deepEqual(ctxActual, ctxExpected, `seed=${seed} buildLayoutCallContext getTextStyle mismatch`);
          compared += 1;
        }
      }
    }
  }
  assert.ok(compared >= 5000, `compared ${compared} cases (must be >= 5000)`);
});

test('layout-options mutation isolation: mutating returned objects never pollutes later results', () => {
  const parent = { nodeType: 1, tagName: 'DIV', style: 'letter-spacing: 2px; line-height: 1.5; font-weight: bold', parentNode: null };
  const child = { nodeType: 1, tagName: 'SPAN', style: 'word-spacing: 1em; text-align: center', parentNode: parent };
  const pseudo = { nodeType: 1, pseudoOf: child, pseudo: '::before' };
  parent.childNodes = [child];
  child.childNodes = [];
  const entries = new Map([
    [parent, { effective: new Map([['font-size', '20px'], ['font-style', 'italic']]), fontSize: 20 }],
    [child, { effective: new Map([['font-size', '20px'], ['font-style', 'italic'], ['line-height', '1.5']]), fontSize: 20 }],
  ]);
  const resolver = {
    _lookupSideEntry: (n) => entries.get(n) || null,
    resolveNode: (n) => { return null; },
    getTextStyle: (n) => (n === pseudo ? { fontStyle: 'oblique 10deg' } : undefined),
  };
  const hooksCurrent = createResolverLayoutHooks(resolver, { viewport: { width: 800, height: 600 } });
  const hooksBaseline = baselineModule.createResolverLayoutHooks(resolver, { viewport: { width: 800, height: 600 } });

  for (const target of [parent, child, pseudo]) {
    const expectedFresh = hooksBaseline.getTextStyle(target, { width: 800, height: 600 });
    const first = hooksCurrent.getTextStyle(target, { width: 800, height: 600 });
    assert.deepEqual(first, expectedFresh);
    if (first && typeof first === 'object') {
      for (const key of Object.keys(first)) {
        first[key] = key === 'fontSize' ? -9999 : 'MUTATED';
      }
      first.extraKey = 123;
      delete first.fontStyle;
      first.lineHeightPx = -1;
    }
    for (let repeat = 0; repeat < 5; repeat += 1) {
      assert.deepEqual(hooksCurrent.getTextStyle(target, { width: 800, height: 600 }), expectedFresh, 'mutation on prior result must not leak');
      assert.notEqual(hooksCurrent.getTextStyle(target, { width: 800, height: 600 }), first, 'each call returns a fresh dictionary object');
    }
  }
});

test('layout-options value-core fail-closed: unbound provider throws for non-var() declarations and shorthand', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    const resolver = {
      _lookupSideEntry: () => ({ effective: new Map(), fontSize: 16 }),
      resolveNode: () => null,
    };
    const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 800, height: 600 } });
    const node = { nodeType: 1, tagName: 'DIV', style: { letterSpacing: '1px' }, parentNode: null };
    assert.throws(
      () => hooks.getTextStyle(node, { width: 800, height: 600 }),
      (error) => error instanceof ValueCoreAdapterError
        && error.reason === 'adapter-unbound'
        && error.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      'unbound value core must fail closed for a plain inline letter-spacing declaration',
    );
    const declared = {
      _rules: [{ ast: parseSelectorList('.x'), declarations: [{ prop: 'letter-spacing', value: '1px' }], media: null, order: 0 }],
      _lookupSideEntry: () => ({ effective: new Map(), fontSize: 16 }),
      resolveNode: () => null,
    };
    const rulesHooks = createResolverLayoutHooks(declared, { viewport: { width: 800, height: 600 } });
    const ruleNode = { nodeType: 1, tagName: 'DIV', className: 'x', style: '', parentNode: null };
    assert.throws(
      () => rulesHooks.getTextStyle(ruleNode, { width: 800, height: 600 }),
      (error) => error instanceof ValueCoreAdapterError && error.reason === 'adapter-unbound',
      'unbound value core must fail closed for a matched rule declaration',
    );
    setValueCoreAdapterProvider(prior);
    const fontHooks = createResolverLayoutHooks({
      _rules: [{ ast: parseSelectorList('.f'), declarations: [{ prop: 'font', value: 'italic 600 18px/1.4 sans-serif' }], media: null, order: 0 }],
      _lookupSideEntry: () => ({ effective: new Map(), fontSize: 16 }),
      resolveNode: () => null,
    }, { viewport: { width: 800, height: 600 } });
    setValueCoreAdapterProvider(null);
    const fontNode = { nodeType: 1, tagName: 'DIV', className: 'f', style: '', parentNode: null };
    assert.throws(
      () => fontHooks.getTextStyle(fontNode, { width: 800, height: 600 }),
      (error) => error instanceof ValueCoreAdapterError && error.reason === 'adapter-unbound',
      'unbound value core must fail closed for a font shorthand declaration',
    );
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

function makeFaultExports(overrides) {
  const out = { memory: coreExports.memory };
  for (const key of Object.keys(coreExports)) {
    if (key === 'memory') continue;
    out[key] = typeof coreExports[key] === 'function' ? (...args) => coreExports[key](...args) : coreExports[key];
  }
  return Object.assign(out, overrides);
}

test('layout-options value-core fail-closed: status 11 faults on resolve_vars/expand_shorthand repeat for identical declarations on distinct entries', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    let faultStatus = 11;
    let faultCode = 11;
    let resolveCalls = 0;
    let expandCalls = 0;
    let faultMode = 'vars';
    let lastFaultCode = null;
    const exportsObj = makeFaultExports({
      air_style_value_resolve_vars(...args) {
        if (faultMode !== 'vars') {
          lastFaultCode = null;
          return coreExports.air_style_value_resolve_vars(...args);
        }
        resolveCalls += 1;
        lastFaultCode = faultCode;
        return faultStatus;
      },
      air_style_value_expand_shorthand(...args) {
        if (faultMode !== 'expand') {
          lastFaultCode = null;
          return coreExports.air_style_value_expand_shorthand(...args);
        }
        expandCalls += 1;
        lastFaultCode = faultCode;
        return faultStatus;
      },
      air_style_value_error_code() {
        if (lastFaultCode !== null) return lastFaultCode;
        return coreExports.air_style_value_error_code();
      },
    });
    setValueCoreAdapterProvider(createValueCoreAdapter({ exports: exportsObj, memory: coreExports.memory }));
    const rules = [
      { ast: parseSelectorList('.a'), declarations: [{ prop: 'letter-spacing', value: '1px' }], media: null, order: 0 },
      { ast: parseSelectorList('.f'), declarations: [{ prop: 'font', value: 'italic 600 18px/1.4 sans-serif' }], media: null, order: 1 },
    ];
    const makeResolver = () => ({
      _rules: rules.map((r) => ({ ...r })),
      _lookupSideEntry: () => ({ effective: new Map(), fontSize: 16 }),
      resolveNode: () => null,
    });
    const nodeA1 = { nodeType: 1, tagName: 'DIV', className: 'a', style: '', parentNode: null };
    const nodeA2 = { nodeType: 1, tagName: 'DIV', className: 'a', style: '', parentNode: null };
    const hooks1 = createResolverLayoutHooks(makeResolver(), { viewport: { width: 800, height: 600 } });
    const hooks2 = createResolverLayoutHooks(makeResolver(), { viewport: { width: 800, height: 600 } });
    assert.throws(
      () => hooks1.getTextStyle(nodeA1, { width: 800, height: 600 }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && error.details && error.details.status === 11
        && error.details.operation === 'resolveVars',
      'first entry must propagate resolveVars status 11',
    );
    assert.throws(
      () => hooks2.getTextStyle(nodeA2, { width: 800, height: 600 }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && error.details && error.details.status === 11
        && error.details.operation === 'resolveVars',
      'second distinct entry with identical declaration must also propagate resolveVars status 11',
    );
    assert.ok(resolveCalls >= 2, `resolve_vars kernel export must be entered per call (got ${resolveCalls})`);

    faultMode = 'expand';
    faultStatus = 11;
    faultCode = 11;
    const fontOnlyRules = [{ ast: parseSelectorList('.f'), declarations: [{ prop: 'font', value: 'italic 600 18px/1.4 sans-serif' }], media: null, order: 1 }];
    const makeFontResolver = () => ({
      _rules: fontOnlyRules,
      _lookupSideEntry: () => ({ effective: new Map(), fontSize: 16 }),
      resolveNode: () => null,
    });
    const hooksF1 = createResolverLayoutHooks(makeFontResolver(), { viewport: { width: 800, height: 600 } });
    const hooksF2 = createResolverLayoutHooks(makeFontResolver(), { viewport: { width: 800, height: 600 } });
    const nodeF1 = { nodeType: 1, tagName: 'DIV', className: 'f', style: '', parentNode: null };
    const nodeF2 = { nodeType: 1, tagName: 'DIV', className: 'f', style: '', parentNode: null };
    assert.throws(
      () => hooksF1.getTextStyle(nodeF1, { width: 800, height: 600 }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && error.details && error.details.status === 11
        && error.details.operation === 'expandShorthand',
      'first entry must propagate expandShorthand status 11',
    );
    assert.throws(
      () => hooksF2.getTextStyle(nodeF2, { width: 800, height: 600 }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && error.details && error.details.status === 11
        && error.details.operation === 'expandShorthand',
      'second distinct entry with identical font shorthand must also propagate status 11',
    );
    assert.ok(expandCalls >= 2, `expand_shorthand kernel export must be entered per call (got ${expandCalls})`);

    // Positive control: once the fault clears the same resolver path succeeds.
    faultMode = 'none';
    const hooksOk = createResolverLayoutHooks(makeResolver(), { viewport: { width: 800, height: 600 } });
    const okStyle = hooksOk.getTextStyle(nodeA1, { width: 800, height: 600 });
    assert.ok(okStyle && typeof okStyle === 'object', 'cleared fault restores normal resolution');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('layout-options distinct rawCustom entries keep their own declaration results', () => {
  const node1 = { nodeType: 1, tagName: 'DIV', className: 'x', style: '', parentNode: null };
  const node2 = { nodeType: 1, tagName: 'DIV', className: 'x', style: '', parentNode: null };
  const e1 = { effective: new Map(), rawCustom: new Map([['--a', '1px']]), fontSize: 20 };
  const e2 = { effective: new Map(), rawCustom: new Map([['--a', '2px']]), fontSize: 20 };
  const r = {
    _rules: [{ ast: parseSelectorList('.x'), declarations: [{ prop: 'line-height', value: 'var(--a)' }], media: null, order: 0 }],
    _lookupSideEntry: (n) => (n === node1 ? e1 : e2),
    resolveNode: () => null,
  };
  const hooks = createResolverLayoutHooks(r, { viewport: { width: 800, height: 600 } });
  const s1 = hooks.getTextStyle(node1, { width: 800, height: 600 });
  const s2 = hooks.getTextStyle(node2, { width: 800, height: 600 });
  const bHooks = baselineModule.createResolverLayoutHooks(r, { viewport: { width: 800, height: 600 } });
  assert.deepEqual(s1, bHooks.getTextStyle(node1, { width: 800, height: 600 }));
  assert.deepEqual(s2, bHooks.getTextStyle(node2, { width: 800, height: 600 }));
  assert.deepEqual(s1.lineHeightPx, 1);
  assert.deepEqual(s2.lineHeightPx, 2);
});
