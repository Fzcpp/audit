import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import './wasm-default.mjs';
import { encodeStyleRecordV2, STYLE_V2_REV2_FLAG } from '../../src/air-contracts/style-record-v2.mjs';
import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import * as currentEngine from '../../src/air-layout/engine.mjs';

// M952 ENGINESTYLEFIELDS: byte-level parity between the optimized engine and
// the audit-tower-base baseline module for rich style-field node trees and
// hot-path cache reuse, plus baseline-vs-current sync/v1-gap coverage for the
// styleFieldsPartsFresh / styleFieldsOfNodeExtras / fillV2Words paths.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_REFS = ['1706326ce2dc43072aee4ba5dc111d21a85d1b73'];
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
        });
        break;
      } catch (_missingRef) { source = null; }
    }
    if (!source) return null;
    const rewritten = source.replace(/from '(\.\.?\/[^']+)'/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm952-baseline-'));
    const file = path.join(dir, 'engine-baseline.mjs');
    fs.writeFileSync(file, rewritten, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return mod;
  })();
  return baselineModulePromise;
}

const baselineModule = await loadBaselineModule();
if (!baselineModule) {
  test('M952 baseline module unavailable (audit-tower-base ref missing)', { skip: true }, () => {});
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

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
];
const ENUM_PROPS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace'];
const SCALAR_PROPS = ['flexGrow', 'flexShrink', 'fontSize', 'opacity'];

function makeRecord(spec = {}) {
  const fields = {};
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of ENUM_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  for (const prop of SCALAR_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = len(spec.gapY);
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.padding !== undefined) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${side}`] = len(spec.padding);
  }
  if (spec.border !== undefined) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${side}Width`] = len(spec.border);
  }
  if (spec.margin !== undefined) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${side}`] = len(spec.margin);
  }
  if (spec.order !== undefined) fields.order = spec.order;
  if (spec.aspectRatio !== undefined) fields.aspectRatio = spec.aspectRatio;
  if (spec.lineHeight !== undefined) fields.lineHeight = typeof spec.lineHeight === 'number' ? { value: spec.lineHeight, unit: 'px' } : spec.lineHeight;
  if (spec.zIndex !== undefined) fields.zIndex = spec.zIndex;
  return encodeStyleRecordV2(fields);
}

function charMeasurer(charWidth = 10, lineHeight = 20) {
  return (input) => ({ width: String(input.text || '').length * charWidth, height: lineHeight });
}

function makeGpSource(map) {
  return {
    getPropertyValue(prop) { return map[prop]; },
  };
}

function elNode(tag, record, kids, extra = {}) {
  return Object.assign({
    tag,
    nodeType: 1,
    children: kids,
    childNodes: kids,
    record,
  }, extra);
}

function buildRichTree() {
  const tableDecl = createStyleDeclaration();
  tableDecl.cssText = 'margin-top: 4px; aspect-ratio: 16 / 9; vertical-align: middle; order: 2';

  const vdeclItem = elNode('DIV', makeRecord({ width: 60, height: 18, display: 'block', marginTop: 2 }), [], {
    style: tableDecl,
  });

  const plainStyleItem = elNode('DIV', makeRecord({ width: 70, height: 22, display: 'block' }), [], {
    style: {
      aspectRatio: '16 / 9',
      marginTop: '3px',
      margins: { top: '1px', marginLeft: '2px', marginTop: '3px' },
      verticalAlign: [1, { a: 2 }, null],
      order: { b: 2, a: 1 },
      cssText: 'margin: 1px 2px; color: red',
      getPropertyValue: (prop) => ({ 'align-self': 'center', order: '3', margin: '1px 2px' }[prop] || ''),
      marginLeft: '5px',
      '2col': 'ignored',
      'Block-Start': '6px',
    },
  });

  const gpOnly = makeGpSource({
    'aspect-ratio': '   ',
    'vertical-align': ' middle ',
    'align-self': 'stretch',
    order: '4',
    margin: '0 auto',
  });
  Object.assign(gpOnly, { marginTop: '1px', top: '2px', margin: '3px' });

  const svgItem = elNode('svg', makeRecord({ width: 40, height: 20, display: 'inline-block' }), [], {
    style: { marginTop: '2px', margins: { top: '1px', left: '2px' }, cssText: 'fill: red' },
    attributes: new Map([['colspan', '2'], ['viewBox', '0 0 24 24']]),
    _attrs: { rowspan: '2', height: '24' },
    getAttribute: (name) => (name === 'width' ? '10' : (name === 'colspan' ? '2' : null)),
    viewBox: { x: 0, y: 0, width: 24, height: 24 },
    naturalWidth: 24,
    naturalHeight: 12,
    colSpan: 2,
    rowSpan: 1,
    span: 1,
  });

  const tableItem = elNode('TABLE', makeRecord({
    display: 'table',
    width: 160,
    order: 5,
    zIndex: 2,
    lineHeight: 20,
  }), [], {
    tableStyle: { tableLayout: 'fixed', borderCollapse: 'collapse' },
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: 2,
    captionSide: 'bottom',
    emptyCells: 'hide',
    td: 'ignored',
    colspan: '2',
    colspan2: 'ignored',
    columnSpan: 2,
  });
  tableItem.childNodes = [];
  tableItem.children = [];

  const flexChildren = [];
  for (let i = 0; i < 6; i++) {
    flexChildren.push(elNode('DIV', makeRecord({
      width: 40 + i * 7,
      height: 16 + (i % 3) * 4,
      display: 'block',
      flexGrow: i % 2,
      marginLeft: i,
      padding: 1 + (i % 2),
      alignSelf: i % 2 ? 'center' : 'stretch',
      order: i,
    }), [], {
      style: { marginTop: `${i}px`, marginRight: `${i % 3}px`, top: `${i}px`, inlineEnd: '4px' },
      alignSelf: i % 2 ? 'flex-end' : 'center',
      order: i + 1,
    }));
  }
  const flexBox = elNode('DIV', makeRecord({
    display: 'flex',
    width: 240,
    height: 60,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gapX: 4,
    gapY: 3,
    alignContent: 'space-between',
    justifyContent: 'flex-start',
    alignItems: 'baseline',
    overflow: 'scroll',
  }), flexChildren, {
    alignSelf: 'start',
    alignContent: 'stretch',
    style: { marginBottom: '2px', blockEnd: '1px' },
    _scrollLeft: 3,
    _scrollTop: 5,
  });

  const textNode = {
    type: 'text',
    nodeType: 3,
    text: 'Hello rich style world',
    textContent: 'Hello rich style world',
    record: makeRecord({ display: 'block', fontSize: 14, lineHeight: 18, whiteSpace: 'normal' }),
    styleRecordV2: makeRecord({ display: 'block', fontSize: 14, lineHeight: 18 }),
    style: {
      marginTop: '1px',
      margins: { top: '1px', left: '2px' },
      aspectRatio: { b: 2, a: 1 },
    },
  };

  const deep = { marginTop: 'd0' };
  let cur = deep;
  for (let i = 1; i <= 5; i++) {
    const next = { marginTop: `d${i}` };
    cur.margins = next;
    cur = next;
  }

  const throwerStyle = {};
  Object.defineProperty(throwerStyle, 'aspectRatio', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });

  const proxyStyle = new Proxy({
    marginTop: '2px',
    cssText: 'color: blue',
    getPropertyValue: (p) => (p === 'order' ? '5' : ''),
    margins: { top: '3px', left: '4px' },
  }, {
    get(target, key, receiver) {
      return Reflect.get(target, key, receiver);
    },
    ownKeys(target) {
      return Reflect.ownKeys(target);
    },
  });

  const weirdItems = [
    elNode('DIV', makeRecord({ width: 30, height: 10 }), [], { style: deep, marginal: 1 }),
    elNode('DIV', makeRecord({ width: 30, height: 10 }), [], { style: { aspectRatio: '16 / 9' } }),
    elNode('DIV', makeRecord({ width: 30, height: 10 }), [], { style: proxyStyle }),
    elNode('DIV', makeRecord({ width: 30, height: 10 }), [], { style: '' }),
    elNode('DIV', makeRecord({ width: 30, height: 10 }), [], { style: 'color:green' }),
    elNode('DIV', makeRecord({ width: 30, height: 10 }), [], { style: { margins: deep } }),
    elNode('DIV', makeRecord({ width: 30, height: 10 }), [], { style: { margin: NaN, top: NaN, inlineStart: 0, right: false } }),
  ];

  const inlineBlock = elNode('SPAN', makeRecord({
    display: 'inline-block',
    width: 80,
    height: 20,
    verticalAlign: 'top',
    padding: 2,
    border: 1,
    order: 2,
    aspectRatio: 4,
  }), [], { tagName: 'SPAN', verticalAlign: 'top', textOverflow: 'ellipsis', textOverflow: 'ellipsis' });

  const absPositioned = elNode('DIV', makeRecord({
    position: 'absolute',
    right: 5,
    bottom: 6,
    width: 40,
    height: 12,
    order: 3,
    alignSelf: 'end',
    aspectRatio: 2,
  }), [], { style: { aspectRatio: '2', verticalAlign: 'bottom' }, verticalAlign: 'bottom' });

  const root = elNode('DIV', makeRecord({
    display: 'block',
    position: 'relative',
    width: 320,
    height: 260,
    padding: 4,
    overflow: 'hidden',
    border: 1,
  }), [vdeclItem, plainStyleItem, svgItem, tableItem, flexBox, textNode, inlineBlock, absPositioned, ...weirdItems], {
    childStyle: { marginTop: '3px' },
    style: { marginTop: '1px', marginLeft: '2px', margins: { top: '1px', right: '2px' } },
    colSpan: 1,
    order: 1,
    alignContent: 'center',
  });
  root.styleRecord = root.record;
  return root;
}

function snapshotResult(result) {
  const nodes = [];
  for (const [node, box] of result.nodes) {
    nodes.push([node.tag || node.type || node.tagName || 'node', box]);
  }
  return nodes;
}

function serializeResult(result) {
  const stats = result.stats ? { ...result.stats } : undefined;
  return {
    nodes: snapshotResult(result),
    pseudos: result.pseudos ? result.pseudos.size : 0,
    sticky: result.sticky ? result.sticky.size : 0,
    stats,
  };
}

test('M952 current engine.mjs exports the same names and shape as baseline', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  assert.deepEqual(Object.keys(currentEngine).sort(), Object.keys(baselineModule).sort());
});

test('M952 rich-tree layout output is byte-identical to baseline across fresh and cached passes', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  withInlineAdapter(() => {
    const root = buildRichTree();
    const opts = {
      getStyleRecord: (n) => n.record,
      viewport: { width: 360, height: 300 },
      measureTextRun: charMeasurer(9, 18),
    };

    const curEngine = currentEngine.createLayoutEngine();
    const baseEngine = baselineModule.createLayoutEngine();

    const curFirst = curEngine.layoutTree(root, opts);
    const baseFirst = baseEngine.layoutTree(root, opts);
    assert.deepEqual(serializeResult(curFirst), serializeResult(baseFirst), 'fresh pass identical');

    const throwingStyle = {};
    Object.defineProperty(throwingStyle, 'aspectRatio', {
      enumerable: true,
      get() { throw new Error('boom'); },
    });
    const faultRoot = elNode('DIV', makeRecord({ width: 100, height: 50 }), [
      elNode('DIV', makeRecord({ width: 30, height: 10 }), [], { style: throwingStyle }),
    ]);
    const faultEngine = currentEngine.createLayoutEngine();
    try {
      assert.throws(
        () => faultEngine.layoutTree(faultRoot, opts),
        (err) => err instanceof Error && err.name === 'LayoutEngineError'
          && err.code === 'LAYOUT_ENGINE_FAILURE'
          && err.cause instanceof Error && err.cause.message === 'boom',
        'style field getter fault fails closed with LayoutEngineError carrying cause',
      );
    } finally {
      faultEngine.dispose();
    }

    const curHit = curEngine.layoutTree(root, opts);
    const baseHit = baseEngine.layoutTree(root, opts);
    assert.equal(curHit, curFirst, 'current engine clean repeat hits');
    assert.equal(baseHit, baseFirst, 'baseline engine clean repeat hits');
    assert.deepEqual(serializeResult(curHit), serializeResult(baseHit), 'cached pass identical');

    assert.equal(curEngine.getStats().cacheHits, baseEngine.getStats().cacheHits);
    assert.equal(curEngine.getStats().cacheMisses, baseEngine.getStats().cacheMisses);
    assert.equal(curEngine.getStats().layoutPasses, baseEngine.getStats().layoutPasses);

    // Mutate one nested style object and ensure both engines miss equally.
    const flexNode = root.children[4];
    flexNode.style.marginBottom = '9px';
    flexNode.alignSelf = 'start';
    const curSecond = curEngine.layoutTree(root, opts);
    const baseSecond = baseEngine.layoutTree(root, opts);
    assert.deepEqual(serializeResult(curSecond), serializeResult(baseSecond), 'after mutation identical');
    assert.equal(curEngine.getStats().layoutPasses, baseEngine.getStats().layoutPasses);
  });
});

test('M952 rich-tree output matches baseline with v2 getStyleRecordV2 hooks and side tables', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  withInlineAdapter(() => {
    const root = buildRichTree();
    const len = (value, unit) => ({ value, unit });
    const sideTables = {
      gradients: [
        {
          kind: 1,
          angle: len(90, 1),
          center: { x: len(50, 2), y: len(50, 2) },
          end: { x: len(0, 0), y: len(0, 0) },
          shape: 0,
          sizeKind: 0,
          sizeX: len(0, 0),
          sizeY: len(0, 0),
          stops: [
            { offset: len(0, 2), color: [1, 0, 0, 1] },
            { offset: len(100, 2), color: [0, 0, 1, 1] },
          ],
        },
      ],
      transforms: [
        {
          matrix: [1, 0, 0, 1, 0, 0],
          originX: len(50, 2),
          originY: len(50, 2),
          originZ: len(0, 0),
          translatePercentX: 0,
          translatePercentY: 0,
          perspective: len(0, 0),
        },
      ],
    };
    const v2 = new Uint32Array(128);
    v2[108] = 1; // gradients ref 1
    v2[110] = 1; // transforms ref 1
    root.v2 = v2;
    const opts = {
      getStyleRecord: (n) => n.record,
      getStyleRecordV2: (n) => n.v2 || null,
      getStyleRecordV2SideTables: () => sideTables,
      viewport: { width: 360, height: 300 },
      measureTextRun: charMeasurer(9, 18),
    };

    const cur = currentEngine.createLayoutEngine();
    const base = baselineModule.createLayoutEngine();
    const curR = cur.layoutTree(root, opts);
    const baseR = base.layoutTree(root, opts);
    assert.deepEqual(serializeResult(curR), serializeResult(baseR), 'fresh v2 pass identical');
    assert.equal(cur.layoutTree(root, opts), curR, 'current hit after v2 pass');
    assert.equal(base.layoutTree(root, opts), baseR, 'baseline hit after v2 pass');

    // Mutate a side table row and confirm both miss.
    sideTables.gradients[0].angle = len(45, 1);
    const cur2 = cur.layoutTree(root, opts);
    const base2 = base.layoutTree(root, opts);
    assert.deepEqual(serializeResult(cur2), serializeResult(base2), 'after side-table mutation identical');
  });
});

test('M952 VStyleDeclaration memo path matches baseline with inline core adapter present', () => {
  assert.ok(baselineModule, 'baseline module loaded');
  withInlineAdapter(() => {
    const decl = createStyleDeclaration();
    decl.cssText = 'margin-top: 4px; aspect-ratio: 16 / 9; vertical-align: middle; order: 2';
    const node = elNode('DIV', makeRecord({ width: 50, height: 20 }), [], { style: decl });
    const root = elNode('DIV', makeRecord({ width: 200, height: 100 }), [node]);
    const opts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 100 } };

    const cur = currentEngine.createLayoutEngine();
    const base = baselineModule.createLayoutEngine();
    const cur1 = cur.layoutTree(root, opts);
    const base1 = base.layoutTree(root, opts);
    assert.deepEqual(serializeResult(cur1), serializeResult(base1), 'VStyleDeclaration fresh pass identical');

    const cur2 = cur.layoutTree(root, opts);
    const base2 = base.layoutTree(root, opts);
    assert.equal(cur2, cur1, 'current VStyleDeclaration clean repeat hits');
    assert.equal(base2, base1, 'baseline VStyleDeclaration clean repeat hits');
    assert.deepEqual(serializeResult(cur2), serializeResult(base2), 'VStyleDeclaration cached pass identical');

    decl.marginTop = '9px';
    const cur3 = cur.layoutTree(root, opts);
    const base3 = base.layoutTree(root, opts);
    assert.deepEqual(serializeResult(cur3), serializeResult(base3), 'VStyleDeclaration mutation identical');
    assert.equal(cur.getStats().layoutPasses, base.getStats().layoutPasses);
  });
});

test('M952 scalar and style-record fields in synthetic style objects match baseline behavior', async () => {
  assert.ok(baselineModule, 'baseline module loaded');
  const record = makeRecord({ width: 50, height: 20, marginTop: 1 });
  const sources = [
    { aspectRatio: { b: 2, a: 1 }, order: [1, 'x', null], verticalAlign: NaN, alignSelf: 'flex-start', marginBottom: '7px' },
    { aspectRatio: record, verticalAlign: new Uint8Array([1, 2, 3]), margin: new Uint32Array(128) },
    { 'block-start': '5px', 'inline-end': '6px', marginAll: '7px', margins: { top: '1px', left: '2px' } },
    { marginTop: '9px', margins: { top: '1px' }, cssText: 'color:red', getPropertyValue: (p) => (p === 'order' ? '2' : '') },
  ];
  for (const src of sources) {
    const node = elNode('DIV', makeRecord({ width: 50, height: 20 }), [], { style: src });
    const root = elNode('DIV', makeRecord({ width: 200, height: 100 }), [node]);
    const opts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 100 } };
    const cur = currentEngine.createLayoutEngine();
    const base = baselineModule.createLayoutEngine();
    assert.deepEqual(
      serializeResult(cur.layoutTree(root, opts)),
      serializeResult(base.layoutTree(root, opts)),
    );
  }
});

test('M952 fillV2Words-equivalent style record inputs stay byte-identical across record shapes', async () => {
  assert.ok(baselineModule, 'baseline module loaded');
  const baseWords = encodeStyleRecordV2({ display: 'block', width: 80, height: 24, marginTop: 3 });
  const variants = [];
  // Plain Uint32Array
  variants.push(baseWords);
  // {u32} wrapper
  variants.push({ u32: baseWords });
  // ArrayBuffer
  variants.push(baseWords.buffer.slice(0));
  // Other integer view
  variants.push(new Uint8Array(baseWords.buffer.slice(0)));
  // Invalid schema (flip rev to unreachable value)
  const bad = new Uint32Array(128);
  bad[0] = 99;
  variants.push(bad);
  for (const rec of variants) {
    const node = elNode('DIV', makeRecord({ width: 80, height: 24 }), [], { v2: rec });
    const root = elNode('DIV', makeRecord({ width: 200, height: 100 }), [node]);
    const opts = {
      getStyleRecord: (n) => n.record,
      getStyleRecordV2: (n) => n.v2 || null,
      viewport: { width: 200, height: 100 },
    };
    const cur = currentEngine.createLayoutEngine();
    const base = baselineModule.createLayoutEngine();
    const cur1 = cur.layoutTree(root, opts);
    const base1 = base.layoutTree(root, opts);
    assert.deepEqual(serializeResult(cur1), serializeResult(base1), 'first pass identical');
    assert.deepEqual(
      serializeResult(cur.layoutTree(root, opts)),
      serializeResult(base.layoutTree(root, opts)),
      'cached pass identical',
    );
  }

  // In-place 128-word mutation on a shared Uint32Array record forces both
  // engines to miss and produce identical boxes and cache stats.
  const shared = encodeStyleRecordV2({ display: 'block', width: 80, height: 24, marginTop: 3 });
  const child = { tag: 'DIV', nodeType: 1, children: [], childNodes: [], v2: shared };
  const root = { tag: 'DIV', nodeType: 1, children: [child], childNodes: [child], v2: new Uint32Array(128) };
  const opts = {
    getStyleRecordV2: (n) => n.v2 || null,
    viewport: { width: 200, height: 100 },
  };
  const cur = currentEngine.createLayoutEngine();
  const base = baselineModule.createLayoutEngine();
  const c1 = cur.layoutTree(root, opts);
  const b1 = base.layoutTree(root, opts);
  assert.deepEqual(serializeResult(c1), serializeResult(b1), 'shared record first pass identical');
  const mutated = encodeStyleRecordV2({ display: 'block', width: 120, height: 40, marginTop: 3 });
  shared.set(mutated);
  const c2 = cur.layoutTree(root, opts);
  const b2 = base.layoutTree(root, opts);
  assert.notEqual(c2, c1, 'current engine misses after in-place word change');
  assert.notEqual(b2, b1, 'baseline engine misses after in-place word change');
  assert.deepEqual(serializeResult(c2), serializeResult(b2), 'after in-place word mutation identical');
  assert.deepEqual(cur.getStats(), base.getStats(), 'cache stats identical');

  // M831 contract: scrollLeft/scrollTop baked into child boxes must stay identical.
  const scroller = elNode('DIV', makeRecord({
    display: 'block',
    width: 100,
    height: 60,
    overflow: 'scroll',
  }), [elNode('DIV', makeRecord({ width: 40, height: 20 }), [], { style: { marginTop: '1px' } })], {
    _scrollLeft: 7,
    _scrollTop: 11,
  });
  const scrollRoot = elNode('DIV', makeRecord({ display: 'block', width: 200, height: 120 }), [scroller]);
  const scrollOpts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 120 } };
  const curScroll = currentEngine.createLayoutEngine().layoutTree(scrollRoot, scrollOpts);
  const baseScroll = baselineModule.createLayoutEngine().layoutTree(scrollRoot, scrollOpts);
  assert.deepEqual(serializeResult(curScroll), serializeResult(baseScroll), 'scroll-offset boxes identical');
});
