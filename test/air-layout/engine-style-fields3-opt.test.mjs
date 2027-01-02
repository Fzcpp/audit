import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

// M974 ENGINESTYLE3: baseline-vs-current parity for the style field encoding
// walkers (array + compare sinks via cache capture / preflight hit / preflight
// fallback), margin alias lookup, node extras encoding, fillV2Words and hook
// record/replay, compared against `git show audit-tower-base:src/air-layout/engine.mjs`.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_REFS = ['2e60c610ef79a7b326cf4ab9948e376d53b82dfe', '6deae6adcfa484ba8c0ab78246a1017804f61d47'];
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

function withInlineAdapter(fn) {
  const prior = getInlineCoreAdapterProvider();
  const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  const adapter = createInlineCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  setInlineCoreAdapterProvider(adapter);
  try {
    return fn(adapter);
  } finally {
    setInlineCoreAdapterProvider(prior);
  }
}

let baselineModulePromise = null;
function loadBaselineModule() {
  if (baselineModulePromise) return baselineModulePromise;
  baselineModulePromise = (async () => {
    let source = null;
    for (const ref of BASELINE_REFS) {
      try {
        source = execFileSync('git', ['show', `${ref}:src/air-layout/engine.mjs`], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 32 * 1024 * 1024,
        }).replace(/\r\n?/g, '\n');
        break;
      } catch (_missingRef) { source = null; }
    }
    if (!source) return null;
    const rewritten = source.replace(/from\s+['"](\.\.?\/[^'"]+)['"]/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm974-baseline-'));
    const file = path.join(dir, 'engine-baseline.mjs');
    fs.writeFileSync(file, rewritten, 'utf8');
    return import(pathToFileURL(file).href);
  })();
  return baselineModulePromise;
}

const baselineModule = await loadBaselineModule();
if (!baselineModule) {
  test('M974 baseline module unavailable (audit-tower-base ref missing)', { skip: true }, () => {});
}

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'none') return 'none';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

function makeRecord(spec = {}) {
  const fields = {};
  const lengthProps = [
    'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
    'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'lineHeight',
  ];
  const rawProps = [
    'display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap',
    'alignItems', 'justifyContent', 'whiteSpace', 'flexGrow', 'flexShrink', 'fontSize', 'opacity',
    'order', 'aspectRatio', 'zIndex',
  ];
  for (const prop of lengthProps) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of rawProps) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = len(spec.gapY);
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.padding !== undefined) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${side}`] = len(spec.padding);
  }
  if (spec.margin !== undefined) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${side}`] = len(spec.margin);
  }
  return encodeStyleRecordV2(fields);
}

function charMeasurer(charWidth = 9, lineHeight = 18) {
  return (input) => ({ width: String((input && input.text) || '').length * charWidth, height: lineHeight });
}

function elNode(tag, record, kids, extra = {}) {
  const children = kids || [];
  return Object.assign({
    tag,
    nodeType: 1,
    children,
    childNodes: children,
    record,
  }, extra);
}

function snapshotBoxes(result) {
  const out = [];
  let i = 0;
  for (const [node, box] of result.nodes) {
    out.push([node.tag || node.type || 'n' + i, box]);
    i += 1;
  }
  return out;
}

function summarizeLayout(result, stats) {
  return {
    boxes: snapshotBoxes(result),
    pseudos: result.pseudos ? result.pseudos.size : 0,
    sticky: result.sticky ? result.sticky.size : 0,
    stats: { ...stats },
  };
}

function assertSameLayout(cur, base, label) {
  assert.deepEqual(cur, base, label);
  assert.equal(JSON.stringify(cur), JSON.stringify(base), `${label} (JSON byte parity)`);
}

test('M974 exports and pure ESM/LF surface match baseline', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  assert.deepEqual(Object.keys(currentEngine).sort(), Object.keys(baselineModule).sort());
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/engine.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:/.test(src), false, 'no node: imports');
  assert.equal(/\beval\s*\(/.test(src), false, 'no eval');
  assert.equal(/new\s+Function\s*\(/.test(src), false, 'no new Function');
});

test('M974 styleFieldsPartsSnapshot matches baseline across margin alias and value edge cases', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  const aliasSpellings = [
    'margin', 'marginAll', 'top', 'mt', 'marginTop', 'margin-top',
    'right', 'mr', 'marginRight', 'margin-right',
    'bottom', 'mb', 'marginBottom', 'margin-bottom',
    'left', 'ml', 'marginLeft', 'margin-left',
    'block-start', 'block-end', 'inline-start', 'inline-end',
    'MARGIN', 'MarginAll', 'MARGINALL', 'MarginTop', 'MARGINTOP', 'MARGIN-TOP',
    ' Top ', '\tmargin-left\n', '\u00a0marginRight\u00a0', ' Block-Start ',
    'INLine-STArt', 'block-END', 'marginall', 'marginALL',
    'margins', 'marginTopExtra', 'topLeft', 'marginal', 'paddingTop',
    '0', '1margin', '2top', '999', 'margin-0', 'mtop', 'm', '', ' ',
    'margin\u00adtop', 'margin-top ', ' margin-top', '\u200bmargin-top',
  ];
  const values = [
    '1px', '', '0', 'auto', 0, -0, 12.5, NaN, Infinity, -Infinity, true, false,
    null, undefined, 10n, Symbol('sym'),
    [1, '2', null, [3, { b: 1, a: 2 }]],
    Array.from({ length: 70 }, (_v, i) => i),
    { b: 2, a: 1, nested: { x: [1, 2], y: { z: 3, w: { d: 4, e: { f: 5 } } } } },
    new Uint8Array([1, 2, 3]),
    new Float32Array([1.5, NaN]),
    new Uint32Array(128),
    makeRecord({ width: 40, height: 12 }),
    (() => { const b = new ArrayBuffer(64); new Uint8Array(b).fill(7); return b; })(),
    () => 1,
  ];

  const cases = [];
  for (const key of aliasSpellings) {
    for (let vi = 0; vi < values.length; vi += 3) {
      cases.push({ [key]: values[vi] });
    }
  }
  // All keys on one object so Object.keys replay + memo + duplicate direct/own
  // pushes and non-margin keys all interleave.
  const big = {};
  aliasSpellings.forEach((k, idx) => { big[k] = values[idx % values.length]; });
  big.cssText = 'color: red';
  cases.push(big);

  // Fill memo past its 512-key cap with non-margin keys and margin variants to
  // exercise clear + re-seed and ensure no cached wrong boolean survives.
  const overflow = {};
  for (let i = 0; i < 700; i++) {
    overflow['custom-margin-key-' + i] = i;
    overflow['MarginTop ' + i] = i;
  }
  overflow.marginTop = '5px';
  overflow[' MARGIN-BOTTOM '] = '6px';
  cases.push(overflow);

  // gp sources, throwing getters, cssText variants and nested margins chains.
  const gpVariants = [
    { getPropertyValue: () => '  ' },
    { getPropertyValue: (p) => (p === 'order' ? '3' : (p === 'margin' ? '0 auto' : '')) },
    { getPropertyValue: (p) => (p === 'aspect-ratio' ? '   ' : '\u200b') },
    { getPropertyValue: (p) => { if (p === 'align-self') throw new Error('gp-fail'); return p === 'top' ? '9px' : 'x'; } },
    { getPropertyValue: (p) => (p === 'text-overflow' ? '\u00a0\u2028\ufeff' : 0) },
    { getPropertyValue: 'not-a-fn', marginTop: '4px' },
  ];
  let gpThrowSource = null;
  for (let gi = 0; gi < gpVariants.length; gi++) {
    const src = Object.assign({ marginTop: '1px', top: '2px', margin: '3px' }, gpVariants[gi]);
    if (gi === 3) gpThrowSource = src;
    cases.push(src);
  }

  const throwingKey = {};
  Object.defineProperty(throwingKey, 'aspectRatio', { enumerable: true, get() { throw new Error('boom-aspect'); } });
  Object.defineProperty(throwingKey, 'marginTop', { enumerable: true, value: '7px' });
  cases.push(throwingKey);

  const throwingOwnKey = {};
  Object.defineProperty(throwingOwnKey, 'marginLeft', { enumerable: true, get() { throw new Error('boom-ml'); } });
  cases.push(throwingOwnKey);

  const throwingCss = { marginTop: '1px' };
  Object.defineProperty(throwingCss, 'cssText', { get() { throw new Error('css-boom'); } });
  cases.push(throwingCss);

  const throwingGpProp = { marginTop: '2px' };
  Object.defineProperty(throwingGpProp, 'getPropertyValue', { get() { throw new Error('gp-prop-boom'); } });
  cases.push(throwingGpProp);

  const selfCycle = { marginTop: '3px' };
  selfCycle.margins = selfCycle;
  cases.push(selfCycle);

  const deepChain = { marginTop: '0px' };
  let cur = deepChain;
  for (let i = 1; i < 7; i++) {
    cur.margins = { marginTop: `${i * 2}px`, [`margin${i}`]: 'x' };
    cur = cur.margins;
  }
  cases.push(deepChain, { margins: 'not-object', top: '1px' }, null, undefined, 42, true, '', 'plain-css-string');

  // Proxy sources: get / ownKeys traps and non-extensible targets.
  const proxyTarget = { marginTop: '2px', cssText: 'a:b', margins: { top: '1px' } };
  cases.push(new Proxy(proxyTarget, {
    get(t, k, r) { if (k === 'marginLeft') return '99px'; return Reflect.get(t, k, r); },
    ownKeys(t) { return [...Reflect.ownKeys(t), 'marginLeft']; },
    getOwnPropertyDescriptor(t, k) {
      if (k === 'marginLeft') return { value: '99px', enumerable: true, configurable: true, writable: true };
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  }));
  const nonExt = Object.preventExtensions({ marginTop: '8px', top: '2px' });
  cases.push(nonExt);

  const throwingCases = new Set([
    cases.indexOf(throwingKey),
    cases.indexOf(throwingOwnKey),
    cases.indexOf(throwingCss),
    cases.indexOf(throwingGpProp),
  ]);
  const gpThrowCase = cases.indexOf(gpThrowSource);

  for (let i = 0; i < cases.length; i++) {
    const src = cases[i];
    if (throwingCases.has(i) || i === gpThrowCase) {
      assert.throws(() => currentEngine.styleFieldsPartsSnapshot(src), (err) => {
        assert.equal(err && err.name, 'LayoutEngineError');
        assert.equal(err && err.code, 'LAYOUT_ENGINE_FAILURE');
        assert.ok(err.cause instanceof Error, `case ${i} preserves cause`);
        return true;
      }, `case ${i} fails closed`);
      continue;
    }
    const curParts = currentEngine.styleFieldsPartsSnapshot(src);
    const baseParts = baselineModule.styleFieldsPartsSnapshot(src);
    assert.deepEqual(curParts, baseParts, `case ${i}`);
    assert.notEqual(curParts, currentEngine.styleFieldsPartsSnapshot(src), 'fresh array per call');
  }

  // VStyleDeclaration sources with the inline core adapter present.
  withInlineAdapter(() => {
    const decl = createStyleDeclaration();
    decl.cssText = 'margin-top: 4px; margin-left: 2px; aspect-ratio: 16 / 9; order: 3';
    decl.top = '1px';
    assert.deepEqual(currentEngine.styleFieldsPartsSnapshot(decl), baselineModule.styleFieldsPartsSnapshot(decl), 'decl initial');
    decl.setProperty('margin-bottom', '6px');
    decl.marginRight = '7px';
    assert.deepEqual(currentEngine.styleFieldsPartsSnapshot(decl), baselineModule.styleFieldsPartsSnapshot(decl), 'decl mutated');
  });
});

test('M974 styleFieldsPartsFresh array/compare sinks and styleFieldsOfNodeExtras match baseline hit/miss parity', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  withInlineAdapter(() => {
    const extraVariants = [
      { pseudoAspectRatio: '16 / 9', aspectRatio: 1.5, pseudoVerticalAlign: 'top', verticalAlign: 'middle', pseudoMarginAuto: true },
      { textOverflow: 'ellipsis', 'text-overflow': 'clip', alignSelf: 'flex-end', alignContent: 'space-around', order: 4 },
      { tableStyle: { tableLayout: 'fixed', borderCollapse: 'collapse' }, tableLayout: 'fixed', 'table-layout': 'auto', borderCollapse: 'separate' },
      { borderSpacing: 3, 'border-spacing': '2px', captionSide: 'top', 'caption-side': 'bottom', emptyCells: 'hide', 'empty-cells': 'show' },
      { naturalWidth: 100, naturalHeight: 50, colSpan: 2, colspan: '3', columnSpan: '4', COLSPAN: 5, rowSpan: 2, rowspan: '3', ROWSPAN: 1, span: '6', SPAN: 7 },
      { viewBox: '0 0 10 10', order: 0, alignSelf: false, tableLayout: NaN },
      { order: 10n, alignSelf: () => 1, viewBox: [0, 0, 5, 5] },
      { order: '', aspectRatio: null, colSpan: undefined, viewBox: { x: 0, y: 0, width: 5, height: 6 } },
    ];

    const styleVariants = [
      { marginTop: '2px', 'margin-left': '3px', cssText: 'color: blue' },
      { marginTop: '2px', ' MARGIN-LEFT ': '3px', marginAll: '4px', 'marginall': '5px' },
      { getPropertyValue: (p) => (p === 'margin-left' ? '4px' : (p === 'order' ? '2' : '')), marginTop: '1px' },
      { margins: { top: '1px', left: '2px', margins: { bottom: '3px' } }, marginTop: '4px' },
      new Proxy({ marginTop: '1px', marginRight: '2px' }, {
        get(t, k, r) { return k === 'marginRight' ? undefined : Reflect.get(t, k, r); },
      }),
      new Uint32Array(8),
      'color: green; margin: 1px',
      '',
    ];

    const attrVariants = [
      { getAttribute: (n) => (n === 'colspan' ? '2' : (n === 'width' ? 15 : null)), attributes: { colspan: '3', ColSpan: '4', rowSpan: '1' }, _attrs: new Map([['rowspan', '5'], ['SPAN', '6']]) },
      { getAttribute: () => undefined, attributes: new Map([['viewBox', '0 0 4 4'], ['HEIGHT', '9'], ['Width', '8']]), _attrs: { viewbox: '0 0 1 1', Height: '2' } },
      {
        tag: 'svg',
        getAttribute: (n) => (n === 'width' ? 20 : (n === 'height' ? '30' : null)),
        attributes: { viewBox: '0 0 24 24', width: '20' },
        _attrs: new Map([['viewbox', '0 0 12 12'], ['height', 30]]),
      },
      {
        _tagLower: 'SVG',
        getAttribute: (n) => {
          if (n === 'colspan') throw new Error('attr-boom');
          return 'svg-val';
        },
      },
      { tagName: 'sVg', getAttribute: (n) => (n === 'viewbox' ? { toString() { return 'vb-custom'; } } : undefined), attributes: null, _attrs: 123 },
      { tag: 'ſvg', getAttribute: () => null },
      { tag: 'div', attributes: new Map([['colspan', '1']]), _attrs: { colspan: '2', rowSpan: '3' } },
    ];

    const buildScenario = (mode) => {
      const kids = [];
      const clonable = [];
      for (let i = 0; i < 12; i++) {
        const baseStyle = styleVariants[i % styleVariants.length];
        let style;
        let plain = false;
        if (typeof baseStyle === 'string') {
          style = baseStyle;
        } else if (ArrayBuffer.isView(baseStyle)) {
          style = new Uint32Array(baseStyle);
        } else if (baseStyle && typeof baseStyle === 'object' && !baseStyle.getPropertyValue && !('margins' in baseStyle) && Object.getPrototypeOf(baseStyle) === Object.prototype) {
          style = { ...baseStyle, marginTop: `${1 + (i % 4)}px` };
          plain = true;
        } else {
          style = baseStyle;
        }
        clonable.push({ plain, isString: typeof style === 'string' });
        const extra = { ...extraVariants[i % extraVariants.length], ...attrVariants[i % attrVariants.length] };
        const n = elNode(i === 2 ? 'svg' : 'DIV', makeRecord({ width: 40 + i, height: 18, display: 'block', marginTop: i % 3 }), [], { ...extra, style });
        kids.push(n);
      }
      return { root: elNode('DIV', makeRecord({ width: 300, height: 200, display: 'block' }), kids, { style: { margin: '1px 2px' } }), clonable };
    };

    for (let mode = 0; mode < 4; mode++) {
      const curBuild = buildScenario(mode);
      const baseBuild = buildScenario(mode);
      const rootCur = curBuild.root;
      const rootBase = baseBuild.root;
      const opts = {
        getStyleRecord: (n) => n.record || null,
        viewport: { width: 300, height: 200 },
        measureTextRun: charMeasurer(8, 16),
      };
      const cur = currentEngine.createLayoutEngine();
      const base = baselineModule.createLayoutEngine();

      const modeHasThrowingAttr = attrVariants.length > 3;
      if (modeHasThrowingAttr) {
        assert.throws(() => cur.layoutTree(rootCur, opts), (err) => err && err.code === 'LAYOUT_ENGINE_FAILURE' && err.cause && err.cause.message === 'attr-boom');
        assert.doesNotThrow(() => base.layoutTree(rootBase, opts));
        cur.dispose();
        base.dispose();
        continue;
      }

      let c1 = cur.layoutTree(rootCur, opts);
      let b1 = base.layoutTree(rootBase, opts);
      assertSameLayout(summarizeLayout(c1, cur.getStats()), summarizeLayout(b1, base.getStats()), `mode ${mode} pass1`);

      // Clean repeat -> snapshotMatchesCache matchWalkSeg (styleFieldsPartsFreshCompare)
      // plus styleFieldsOfNodeExtras compare sink.
      let c2 = cur.layoutTree(rootCur, opts);
      let b2 = base.layoutTree(rootBase, opts);
      assert.equal(c2, c1, `mode ${mode} cur clean hit`);
      assert.equal(b2, b1, `mode ${mode} base clean hit`);
      assertSameLayout(summarizeLayout(c2, cur.getStats()), summarizeLayout(b2, base.getStats()), `mode ${mode} pass2 hit`);

      // Replace style objects with fresh identities carrying identical values:
      // ent.a1 mismatch forces matchMemoNodeStyleSlice miss -> fallback
      // styleFieldsOfNode(node, rec, fieldCompareSink) -> pushMemoNodeStyleSlice
      // (styleFieldsPartsFreshArray into sliceParts) + extras compare sink -> HIT.
      for (let i = 0; i < rootCur.children.length; i++) {
        const nc = rootCur.children[i];
        const nb = rootBase.children[i];
        if (curBuild.clonable[i].plain) {
          nc.style = { ...nc.style };
          nb.style = { ...nb.style };
        } else if (curBuild.clonable[i].isString) {
          nc.style = `${nc.style}`;
          nb.style = `${nb.style}`;
        }
      }
      const c3 = cur.layoutTree(rootCur, opts);
      const b3 = base.layoutTree(rootBase, opts);
      assert.equal(c3, c1, `mode ${mode} cur identity-swap identical fields still hits via compare sink`);
      assert.equal(b3, b1, `mode ${mode} base identity-swap identical fields still hits via compare sink`);
      assertSameLayout(summarizeLayout(c3, cur.getStats()), summarizeLayout(b3, base.getStats()), `mode ${mode} pass3 identity swap hit`);

      // Now mutate real values and extras -> fieldCompareSink mismatch must miss
      // and re-layout with identical boxes and stats to baseline.
      for (let i = 0; i < rootCur.children.length; i++) {
        const nc = rootCur.children[i];
        const nb = rootBase.children[i];
        if (curBuild.clonable[i].plain) {
          nc.style.marginTop = `${20 + i}px`;
          nc.style.marginAll = `${3 + i}px`;
          nb.style.marginTop = `${20 + i}px`;
          nb.style.marginAll = `${3 + i}px`;
        }
        nc.order = 50 + i;
        nb.order = 50 + i;
        nc.colspan = `${10 + i}`;
        nb.colspan = `${10 + i}`;
      }
      const c4 = cur.layoutTree(rootCur, opts);
      const b4 = base.layoutTree(rootBase, opts);
      assert.notEqual(c4, c1, `mode ${mode} cur real mutation misses`);
      assert.notEqual(b4, b1, `mode ${mode} base real mutation misses`);
      assertSameLayout(summarizeLayout(c4, cur.getStats()), summarizeLayout(b4, base.getStats()), `mode ${mode} pass4 mutation miss`);
    }
  });
});

test('M974 margin alias memo eviction and non-canonical keys match baseline in cached walkers', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  const runScenario = (engineMod) => {
    const style = { marginTop: '1px', cssText: 'color: red' };
    for (let i = 0; i < 600; i++) style[`marginCustom${i}`] = 'x';
    style[' MarginLeft '] = '2px';
    style['MARGINTOP'] = '3px';
    const child = elNode('DIV', makeRecord({ width: 60, height: 20 }), [], { style });
    const root = elNode('DIV', makeRecord({ width: 200, height: 100 }), [child]);
    const engine = engineMod.createLayoutEngine();
    const opts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 100 } };
    const r1 = engine.layoutTree(root, opts);
    const r2 = engine.layoutTree(root, opts);
    // Add many distinct alias case variants to push memo past cap, then repeat hits.
    for (let i = 0; i < 600; i++) {
      style[` Margin-Top \u200b${i}`] = '1px';
      style[`\tMARGIN-RIGHT\t${i}`] = '2px';
    }
    style[' \tMargin-Top\n'] = '4px';
    const r3 = engine.layoutTree(root, opts);
    style[' \tMargin-Top\n'] = '5px';
    const r4 = engine.layoutTree(root, opts);
    return {
      snapshots: [engineMod.styleFieldsPartsSnapshot(style)],
      passHits: [r1 === r2, r2 === r3, r3 === r4],
      boxes: [snapshotBoxes(r1), snapshotBoxes(r4)],
      stats: engine.getStats(),
    };
  };
  assert.deepEqual(runScenario(currentEngine), runScenario(baselineModule));
});

test('M974 recordedHookCall and replayLogMatches preserve hook call counts, order and hit/miss parity', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  const buildTree = () => {
    const k1 = elNode('DIV', makeRecord({ width: 50, height: 20 }), [], { v2: makeRecord({ width: 50, height: 20 }) });
    const k2 = elNode('DIV', makeRecord({ width: 60, height: 24 }), [], { v2: makeRecord({ width: 60, height: 24 }) });
    return elNode('DIV', makeRecord({ width: 200, height: 100 }), [k1, k2], { v2: makeRecord({ width: 200, height: 100 }) });
  };

  for (const scenario of ['stable', 'wrapper-equal', 'wrapper-diff-value', 'wrapper-diff-node', 'hook-added-removed']) {
    const run = (engineMod) => {
      const root = buildTree();
      const calls = [];
      let epoch = 0;
      let flexBias = 0;
      const makeHooks = (freshClosure) => {
        const getMarginAuto = freshClosure
          ? (node) => { calls.push(['getMarginAuto', node.tag, node === root.children[0] ? 0 : (node === root.children[1] ? 1 : 2), flexBias]); return flexBias === 0 ? null : (node === root.children[0] ? 'auto' : null); }
          : baseGetMarginAuto;
        const getPseudoStyle = freshClosure
          ? (node, pseudo) => {
            calls.push(['getPseudoStyle', node.tag, pseudo]);
            if (pseudo === '::before') {
              return { record: makeRecord({ width: 12, height: 6 }), content: '•' };
            }
            return null;
          }
          : baseGetPseudoStyle;
        const getTableStyle = freshClosure
          ? (node) => { calls.push(['getTableStyle', node.tag]); return { tableLayout: 'fixed' }; }
          : baseGetTableStyle;
        const getStyleRecordV2 = freshClosure
          ? (node, pseudo) => { calls.push(['getStyleRecordV2', node.tag, pseudo === undefined ? 'undef' : pseudo]); return node.v2 || null; }
          : baseGetStyleRecordV2;
        return { getMarginAuto, getPseudoStyle, getTableStyle, getStyleRecordV2 };
      };
      const baseGetMarginAuto = (node) => { calls.push(['getMarginAuto', node.tag]); return flexBias === 0 ? null : (node === root.children[0] ? 'auto' : null); };
      const baseGetPseudoStyle = (node, pseudo) => {
        calls.push(['getPseudoStyle', node.tag, pseudo]);
        if (pseudo === '::before') return { record: makeRecord({ width: 12, height: 6 }), content: '•' };
        return null;
      };
      const baseGetTableStyle = (node) => { calls.push(['getTableStyle', node.tag]); return { tableLayout: 'fixed' }; };
      const baseGetStyleRecordV2 = (node, pseudo) => { calls.push(['getStyleRecordV2', node.tag, pseudo === undefined ? 'undef' : pseudo]); return node.v2 || null; };

      const engine = engineMod.createLayoutEngine(makeHooks(false));
      const baseOpts = { getStyleRecord: (n) => n.record || null, viewport: { width: 200, height: 100 } };
      const steps = [];
      let opts = { ...baseOpts, ...makeHooks(false) };
      const recordStep = (label, res, beforeCalls) => {
        steps.push({
          label,
          summary: summarizeLayout(res, engine.getStats()),
          calls: calls.slice(beforeCalls),
        });
      };

      let before = calls.length;
      const r1 = engine.layoutTree(root, opts);
      recordStep('initial', r1, before);

      before = calls.length;
      const r2 = engine.layoutTree(root, opts);
      recordStep('clean-repeat', r2, before);

      if (scenario === 'wrapper-equal') {
        for (let i = 0; i < 4; i++) {
          opts = { ...baseOpts, ...makeHooks(true) };
          before = calls.length;
          const r = engine.layoutTree(root, opts);
          recordStep(`wrapper-equal-${i}`, r, before);
        }
      } else if (scenario === 'wrapper-diff-value') {
        opts = { ...baseOpts, ...makeHooks(true) };
        before = calls.length;
        const rSame = engine.layoutTree(root, opts);
        recordStep('wrapper-same-0', rSame, before);

        flexBias = 1;
        epoch += 1;
        opts = { ...baseOpts, ...makeHooks(true) };
        before = calls.length;
        const rDiff = engine.layoutTree(root, opts);
        recordStep(`wrapper-value-diff-${epoch}`, rDiff, before);
      } else if (scenario === 'wrapper-diff-node') {
        opts = { ...baseOpts, ...makeHooks(true) };
        before = calls.length;
        engine.layoutTree(root, opts);
        root.children[0].style = { marginTop: '11px' };
        before = calls.length;
        const rDiff = engine.layoutTree(root, opts);
        recordStep('node-style-change-with-wrapper', rDiff, before);
      } else if (scenario === 'hook-added-removed') {
        const withoutTable = { ...baseOpts };
        before = calls.length;
        const rNoTable = engine.layoutTree(root, withoutTable);
        recordStep('hook-removed', rNoTable, before);
        const withNewHook = { ...baseOpts, getMarginAuto: (n) => { calls.push(['new-margin-auto', n.tag]); return null; } };
        before = calls.length;
        const rNewFn = engine.layoutTree(root, withNewHook);
        recordStep('hook-replaced', rNewFn, before);
      }

      return { steps, hits: r1 === r2, lastRef: r1 === (steps[steps.length - 1] && steps[steps.length - 1].summary) };
    };
    const curOut = run(currentEngine);
    const baseOut = run(baselineModule);
    assert.deepEqual(curOut.steps.map((s) => s.summary.stats), baseOut.steps.map((s) => s.summary.stats), `${scenario} stats sequence`);
    assert.deepEqual(curOut.steps.map((s) => s.calls), baseOut.steps.map((s) => s.calls), `${scenario} hook call sequence`);
    for (let i = 0; i < curOut.steps.length; i++) {
      assertSameLayout(curOut.steps[i].summary, baseOut.steps[i].summary, `${scenario} step ${i} (${curOut.steps[i].label})`);
    }
    assert.equal(curOut.hits, baseOut.hits, `${scenario} clean repeat hit parity`);
  }
});

test('M974 fillV2Words record shapes and schema revisions match baseline across passes', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  const baseWords = makeRecord({ width: 80, height: 24, marginTop: 3 });
  const rev0 = new Uint32Array(128);
  rev0[2] = 1234;
  const rev3 = new Uint32Array(baseWords);
  rev3[0] = 3;

  const makeVariants = () => [
    baseWords,
    { u32: baseWords },
    baseWords.buffer.slice(0),
    new Uint8Array(baseWords.buffer.slice(0)),
    rev0,
    rev3,
    (() => { const w = new Uint32Array(128); w[0] = 99; return w; })(),
    new Uint32Array(64),
    new Float32Array(128),
    null,
    undefined,
  ];

  const run = (engineMod) => {
    const variants = makeVariants();
    const kids = variants.map((v, i) => elNode('DIV', makeRecord({ width: 30 + i, height: 14 }), [], { v2: v }));
    const root = elNode('DIV', makeRecord({ width: 300, height: 120 }), kids);
    const engine = engineMod.createLayoutEngine();
    const opts = {
      getStyleRecordV2: (n) => n.v2 || null,
      viewport: { width: 300, height: 120 },
      measureTextRun: charMeasurer(7, 14),
    };
    const r1 = engine.layoutTree(root, opts);
    const r2 = engine.layoutTree(root, opts);
    const snap1 = summarizeLayout(r1, engine.getStats());
    // In-place mutate rev0 word and shared baseWords word -> must miss cleanly.
    rev0[10] = 0x3f800000;
    baseWords[12] = (baseWords[12] + 1) >>> 0;
    const r3 = engine.layoutTree(root, opts);
    const snap3 = summarizeLayout(r3, engine.getStats());
    return { snap1, hit12: r1 === r2, hit13: r1 === r3, snap3 };
  };
  assert.deepEqual(run(currentEngine), run(baselineModule));
});
