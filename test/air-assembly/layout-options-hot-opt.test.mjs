// M966: layout-options text options construction — differential parity for
// the pure-JS allocation/formatting cleanups against the pre-change baseline.
// Loads the baseline module from git HEAD and asserts deep-strict-equal
// outputs, identical key order, identical value-core call counts/arguments,
// and the track-number formatting outputs stay byte-identical.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import * as currentModule from '../../src/air-assembly/layout-options.mjs';
import { createResolverLayoutHooks, serializeGridTrack, serializeGridTrackList, adaptGridStyleRecord } from '../../src/air-assembly/layout-options.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { STYLE_V2_ENUM, STYLE_V2_KIND, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';

let baselineModule = null;
const priorValueProvider = getValueCoreAdapterProvider();
let coreExports = null;

before(async () => {
  const wasmBytes = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  coreExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
  setValueCoreAdapterProvider(createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory }));
  const selfUrl = pathToFileURL(new URL('../../src/air-assembly/layout-options.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href;
  let baseSource = null;
  for (const ref of ['HEAD:src/air-assembly/layout-options.mjs', '4c30ad435531838711893d351997c6d7e7c912d1:src/air-assembly/layout-options.mjs']) {
    try {
      const text = execFileSync('git', ['show', ref], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (text.includes('export function createResolverLayoutHooks')) { baseSource = text; break; }
    } catch (_e) { /* try next */ }
  }
  assert.ok(baseSource, 'baseline layout-options.mjs readable from git');
  const rewritten = baseSource.replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, spec) => `from '${new URL(spec, selfUrl).href}'`);
  baselineModule = await import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
});

after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

function makeSpyExports() {
  const calls = { parse_length: [], parse_font_style: [], evaluate_calc: [], resolve_vars: [], expand_shorthand: [] };
  const readStr = (ptr, len) => Buffer.from(new Uint8Array(coreExports.memory.buffer, ptr, len)).toString('utf8');
  const out = { memory: coreExports.memory };
  for (const key of Object.keys(coreExports)) {
    if (key === 'memory') continue;
    out[key] = typeof coreExports[key] === 'function' ? (...args) => coreExports[key](...args) : coreExports[key];
  }
  out.air_style_value_parse_length = (ptr, len) => { calls.parse_length.push([readStr(ptr, len)]); return coreExports.air_style_value_parse_length(ptr, len); };
  out.air_style_value_parse_font_style = (ptr, len) => { calls.parse_font_style.push([readStr(ptr, len)]); return coreExports.air_style_value_parse_font_style(ptr, len); };
  out.air_style_value_evaluate_calc = (ptr, len, ...rest) => { calls.evaluate_calc.push([readStr(ptr, len), ...rest]); return coreExports.air_style_value_evaluate_calc(ptr, len, ...rest); };
  out.air_style_value_resolve_vars = (ptr, len, ...rest) => { calls.resolve_vars.push([Buffer.from(new Uint8Array(coreExports.memory.buffer, ptr, len)).toString('hex'), ...rest]); return coreExports.air_style_value_resolve_vars(ptr, len, ...rest); };
  out.air_style_value_expand_shorthand = (ptr, len, ...rest) => { calls.expand_shorthand.push([Buffer.from(new Uint8Array(coreExports.memory.buffer, ptr, len)).toString('hex'), ...rest]); return coreExports.air_style_value_expand_shorthand(ptr, len, ...rest); };
  const binding = { exports: out, memory: coreExports.memory };
  return { calls, binding, adapter: createValueCoreAdapter(binding) };
}

function v2Row({ fontSize = 16, lineHeightKind = STYLE_V2_KIND.lineHeight.px, lineHeightValue = 20, letterSpacing = 0.5, fontWeight = 600, textAlign = STYLE_V2_ENUM.textAlign.center, whiteSpace = STYLE_V2_ENUM.whiteSpace.normal } = {}) {
  const row = new Uint32Array(128);
  const F32 = new Float32Array(1);
  const U32 = new Uint32Array(F32.buffer);
  const setF = (w, v) => { F32[0] = v; row[w] = U32[0]; };
  row[STYLE_V2_WORD.FONT_SIZE_KIND] = STYLE_V2_KIND.scalar.value;
  setF(STYLE_V2_WORD.FONT_SIZE_VALUE, fontSize);
  row[STYLE_V2_WORD.LINE_HEIGHT_KIND] = lineHeightKind;
  setF(STYLE_V2_WORD.LINE_HEIGHT_VALUE, lineHeightValue);
  setF(STYLE_V2_WORD.LETTER_SPACING, letterSpacing);
  setF(STYLE_V2_WORD.FONT_WEIGHT, fontWeight);
  row[STYLE_V2_WORD.TEXT_ALIGN] = textAlign;
  row[STYLE_V2_WORD.WHITE_SPACE] = whiteSpace;
  return row;
}

function scenarioResolver({ rules = [], entries, mode = 'full', scx }) {
  const resolver = {
    _rules: rules,
    _lookupSideEntry: (n) => entries.get(n) || null,
    resolveNode: () => null,
    getRootFontSize: () => 16,
  };
  if (mode === 'full') {
    resolver.getStyleRecordV2 = (n) => entries.get(n)?.styleRecordV2 || null;
    resolver.getStyleRecordV2SideTables = () => ({ textExtras: [] });
    resolver.getTextStyle = (n) => entries.get(n)?.getTextStyle;
    resolver.getComputedExtraStyle = (n) => (scx ? scx.get(n) : undefined);
  }
  return resolver;
}

function rebuildNodeGraph(spec, entries) {
  const nodes = [];
  spec.forEach((s) => {
    const node = {
      nodeType: s.nodeType ?? 1,
      tagName: s.tagName || 'DIV',
      className: s.className || '',
      style: s.style || '',
      parentNode: s.parent ? nodes[s.parent] : null,
    };
    nodes.push(node);
    entries.set(node, {
      effective: s.effective ? new Map(Object.entries(s.effective)) : undefined,
      fontSize: s.entryFontSize,
      fontWeight: s.entryFontWeight,
      whiteSpace: s.entryWhiteSpace,
      wordBreak: s.entryWordBreak,
      overflowWrap: s.entryOverflowWrap,
      rawCustom: s.rawCustom || new Map(),
      styleRecordV2: s.row || undefined,
      computedBox: s.computedBox,
      getTextStyle: s.getTextStyle,
    });
  });
  return nodes;
}

function runScenario(mod, spec, opts) {
  const entries = new Map();
  const nodes = rebuildNodeGraph(spec, entries);
  const resolver = scenarioResolver({ rules: opts.rules || [], entries, mode: opts.mode || 'full', scx: opts.scx });
  const hooks = mod.createResolverLayoutHooks(resolver, { viewport: { width: 800, height: 600 } });
  const out = [];
  for (const node of nodes) {
    const r = hooks.getTextStyle(node, { width: 800, height: 600 });
    out.push(r);
  }
  return out;
}

test('M966 text style outputs are deepStrictEqual with identical key order across normal/calc/var/shorthand paths', () => {
  const { calls, binding } = makeSpyExports();
  setValueCoreAdapterProvider(binding);
  const rules = [
    { ast: parseSelectorList('.ls'), declarations: [{ prop: 'letter-spacing', value: '0.1em' }], media: null, order: 0 },
    { ast: parseSelectorList('.calc'), declarations: [{ prop: 'letter-spacing', value: 'calc(1px + 2px)' }, { prop: 'line-height', value: '150%' }], media: null, order: 1 },
    { ast: parseSelectorList('.var'), declarations: [{ prop: 'line-height', value: 'var(--lh)' }, { prop: 'word-spacing', value: 'var(--ws, 4px)' }], media: null, order: 2 },
    { ast: parseSelectorList('.font'), declarations: [{ prop: 'font', value: 'italic bold 18px/1.5 "Noto Sans CJK SC", sans-serif' }], media: null, order: 3 },
    { ast: parseSelectorList('.multi'), declarations: [{ prop: 'font-weight', value: 'bold' }, { prop: 'text-align', value: 'justify' }, { prop: 'font-style', value: 'oblique 12deg' }], media: null, order: 4 },
    { ast: parseSelectorList('.inherit'), declarations: [{ prop: 'letter-spacing', value: 'inherit' }, { prop: 'line-height', value: 'inherit' }], media: null, order: 5 },
    { ast: parseSelectorList('.init'), declarations: [{ prop: 'letter-spacing', value: 'initial' }, { prop: 'line-height', value: 'initial' }, { prop: 'font-weight', value: 'normal' }], media: null, order: 6 },
    { ast: parseSelectorList('.normal'), declarations: [{ prop: 'letter-spacing', value: 'normal' }, { prop: 'word-spacing', value: '2px' }, { prop: 'line-height', value: '1.5' }], media: null, order: 7 },
  ];
  const spec = [
    { className: 'ls', row: v2Row() },
    { className: 'calc', row: v2Row({ lineHeightKind: STYLE_V2_KIND.lineHeight.unitless, lineHeightValue: 1.4 }) },
    { className: 'var', rawCustom: new Map([['--lh', '24px'], ['--ws', '6px']]) },
    { className: 'font', getTextStyle: { letterSpacing: '1px', lineHeight: '20px', fontWeight: 700, fontStyle: 'italic', fontSize: '1.25rem' }, row: v2Row() },
    { className: 'multi', parent: 0 },
    { className: 'inherit', parent: 4 },
    { className: 'init', parent: 4 },
    { className: 'normal', parent: 4 },
    { className: 'plain', computedBox: { relevant: true, fontStyle: 'italic', whiteSpace: 'pre-wrap', wordBreak: 'break-all', overflowWrap: 'anywhere' }, entryFontSize: '18px', entryFontWeight: 'bold' },
  ];
  const scx = new Map();
  const beforeCounts = Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, v.length]));
  const current = runScenario(currentModule, spec, { rules, scx });
  const currentCalls = Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, v.slice(beforeCounts[k])]));
  for (const [k, v] of Object.entries(calls)) v.length = 0;
  const baseline = runScenario(baselineModule, spec, { rules, scx });
  const baselineCalls = Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, v]));

  assert.deepEqual(current, baseline, 'text style outputs equal baseline');
  for (let i = 0; i < current.length; i += 1) {
    if (current[i] === undefined || baseline[i] === undefined) continue;
    assert.deepEqual(Object.keys(current[i]), Object.keys(baseline[i]), `key order preserved for node ${i}`);
  }
  assert.deepEqual(currentCalls, baselineCalls, 'value-core call counts and arguments identical');
  assert.ok(currentCalls.resolve_vars.length > 0, 'var() resolution still reaches value-core');
  assert.ok(currentCalls.expand_shorthand.length > 0, 'font shorthand still reaches value-core');
  assert.ok(currentCalls.parse_font_style.length > 0, 'font-style still reaches value-core');
  setValueCoreAdapterProvider(createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory }));
});

test('M966 track number formatting: exponent-free plain decimals identical to baseline', () => {
  const values = [0, 1, 1.5, 0.1, 4e-7, 1.5e-3, 1e-7, 1e21, 1.23e5, 1.23e-5, 100, 2.5e-8];
  for (const value of values) {
    const track = { type: 'fr', value };
    assert.equal(serializeGridTrack(track), baselineModule.serializeGridTrack(track), `fr ${value}`);
  }
  for (const unit of ['px', 'em', 'rem', '%', 'vw', 'vh', 'ch', 'PT', 'bogus']) {
    const track = { type: 'length', value: 1.5e-3, unit };
    assert.equal(serializeGridTrack(track), baselineModule.serializeGridTrack(track), `length ${unit}`);
  }
  for (const bad of [-1, NaN, Infinity, -0.5]) {
    const track = { type: 'length', value: bad, unit: 'px' };
    assert.equal(serializeGridTrack(track), 'auto');
  }
  for (const count of [2, 1.9, 'auto-fill', 'auto-fit', 0, -2, 'bogus']) {
    const track = { type: 'repeat', count, tracks: [{ type: 'length', value: 10, unit: 'px' }, { type: 'fr', value: 1 }] };
    assert.equal(serializeGridTrack(track), baselineModule.serializeGridTrack(track), `repeat ${String(count)}`);
  }
  const list = [{ type: 'length', value: 40, unit: 'px' }, { type: 'fr', value: 0.5 }, { type: 'minmax', min: { type: 'length', value: 10, unit: 'px' }, max: { type: 'fr', value: 1 } }];
  assert.equal(serializeGridTrackList(list), baselineModule.serializeGridTrackList(list));
});

test('M966 grid style adaptation stays deepStrictEqual to baseline (pure JS path)', () => {
  const structured = { templateColumns: [{ type: 'length', value: 40, unit: 'px' }, { type: 'fr', value: 1 }], templateRows: [{ type: 'auto' }], columnGap: 4, justifyItems: 'center' };
  assert.deepEqual(adaptGridStyleRecord(structured), baselineModule.adaptGridStyleRecord(structured));
  assert.deepEqual(Object.keys(adaptGridStyleRecord(structured)), Object.keys(baselineModule.adaptGridStyleRecord(structured)));
});

test('M966 buildLayoutCallContext key shape matches baseline', () => {
  const makeHooks = (mod) => mod.createResolverLayoutHooks({
    _lookupSideEntry: () => ({ effective: new Map([['aspect-ratio', '3 / 4']]) }),
    resolveNode: () => null,
    getRootFontSize: () => 16,
  }, { viewport: { width: 400, height: 300 } });
  const ctxCurrent = currentModule.buildLayoutCallContext({ viewport: { width: 400, height: 300 } }, makeHooks(currentModule));
  const ctxBase = baselineModule.buildLayoutCallContext({ viewport: { width: 400, height: 300 } }, makeHooks(baselineModule));
  assert.deepEqual(Object.keys(ctxCurrent), Object.keys(ctxBase));
});

test('M966 module export surface unchanged vs baseline', () => {
  assert.deepEqual(Object.keys(currentModule).sort(), Object.keys(baselineModule).sort());
});
