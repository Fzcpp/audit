// M181: constraint math (min/max-width/height with calc/min/max/clamp) travels
// on the typed `mathLengthDecomps` side channel (`getMathLengthDecomps` hook +
// the declared frozen `record.mathLengthDecomps` field). The legacy hidden
// `__airMathLengths` property is gone; explicit env hooks still win and
// malformed channels fail closed to the viewport-folded PX slot.
//
// Kernel contract (ADR-030 terminal boundary): the style kernel folds
// calc()/min()/max()/clamp() into the v2 length words and emits no branch
// decomposition table; the raw expression strings ride the SCX1 computed-extras
// `math.*` fields, which `createResolverLayoutHooks` decomposes against the
// containing block. Expected values here are CSS-spec literals.
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import './wasm-default.mjs';
import { encodeStyleRecordV2, STYLE_V2_WORD, STYLE_V2_UNIT } from '../../src/air-contracts/style-record-v2.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

const VP = { width: 1000, height: 900, dpr: 1 };

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueCoreProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});
afterEach(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

function decls(list, order = 0) {
  return {
    selector: list.selector,
    declarations: list.declarations.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  } catch (_classError) {
    // Fall through to children.
  }
  for (const child of node.childNodes || []) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

const MATH_CSS = [
  decls({ selector: '*', declarations: [['box-sizing', 'border-box']] }),
  decls({ selector: '.p400', declarations: [['width', '400px']] }),
  decls({ selector: '.box', declarations: [['width', '700px'], ['height', '10px']] }),
  decls({ selector: '.calc100', declarations: [['max-width', 'calc(100% - 40px)']] }),
  decls({ selector: '.min540', declarations: [['max-width', 'min(540px, 100%)']] }),
  decls({ selector: '.clamp50', declarations: [['max-width', 'clamp(100px, 50%, 300px)']] }),
  decls({ selector: '.plain', declarations: [['width', '10px']] }),
];

const MATH_HTML = '<div class="p400">'
  + '<div class="box calc100"></div>'
  + '<div class="box min540"></div>'
  + '<div class="box clamp50"></div>'
  + '<div class="plain"></div>'
  + '</div>';

function resolveMathDoc() {
  const doc = buildDocumentFromHtml(MATH_HTML);
  const harness = createKernelTestHarness(MATH_CSS);
  harness.resolveTree(doc.documentElement, { viewport: VP });
  return {
    doc,
    harness,
    calc100: findByClass(doc.documentElement, 'calc100'),
    min540: findByClass(doc.documentElement, 'min540'),
    clamp50: findByClass(doc.documentElement, 'clamp50'),
    plain: findByClass(doc.documentElement, 'plain'),
  };
}

// CSS-spec decomposition shapes (decomposeMathLength in layout-options.mjs).
const SPEC_DECOMPS = new Map([
  ['calc100', { maxWidth: { type: 'calc', expression: 'calc(100% - 40px)', px: -40, pct: 100 } }],
  ['min540', { maxWidth: { type: 'min', expression: 'min(540px, 100%)', px: 0, branches: [{ pct: 0, px: 540 }, { pct: 100, px: 0 }] } }],
  ['clamp50', { maxWidth: { type: 'clamp', expression: 'clamp(100px, 50%, 300px)', px: 100, branches: [{ pct: 0, px: 100 }, { pct: 50, px: 0 }, { pct: 0, px: 300 }] } }],
]);

test('kernel exposes constraint math as raw SCX1 math strings with a viewport-folded PX slot', () => {
  const { harness, calc100, min540, clamp50, plain } = resolveMathDoc();
  try {
    // The v2 max-width slot is folded against the viewport: calc(100% - 40px)
    // at 1000px -> 960, min(540px, 100%) -> 540, clamp(100px, 50%, 300px) -> 300.
    const calcExtra = harness.getComputedExtraStyle(calc100);
    assert.equal(calcExtra.math.maxWidth, 'calc(100% - 40px)', 'raw calc expression rides SCX1');
    const minExtra = harness.getComputedExtraStyle(min540);
    assert.equal(minExtra.math.maxWidth, 'min(540px, 100%)', 'raw min expression rides SCX1');
    const clampExtra = harness.getComputedExtraStyle(clamp50);
    assert.equal(clampExtra.math.maxWidth, 'clamp(100px, 50%, 300px)', 'raw clamp expression rides SCX1');
    const plainExtra = harness.getComputedExtraStyle(plain);
    assert.equal(plainExtra.math.maxWidth, null, 'nodes without constraint math carry null');

    // Facade decomposes SCX1 math strings through bound value-core evaluateCalc.
    const decomps = harness.getMathLengthDecomps(calc100, { viewport: VP });
    assert.ok(decomps && decomps.maxWidth, 'getMathLengthDecomps returns maxWidth decomposition');
    assert.equal(decomps.maxWidth.expression, 'calc(100% - 40px)', 'maxWidth raw expression preserved');

    const rec = harness.resolveNode(calc100, { viewport: VP });
    assert.equal('__airMathLengths' in rec, false, 'legacy hidden math key is gone');
    assert.equal(rec[STYLE_V2_WORD.MAX_WIDTH_UNIT], STYLE_V2_UNIT.px, 'plain slot stays viewport-folded PX');
  } finally {
    harness.dispose();
  }
});

test('max-width math folds against the containing block through the typed record channel', () => {
  const { doc, harness, calc100, min540, clamp50 } = resolveMathDoc();
  try {
    const byNode = new Map([
      [calc100, SPEC_DECOMPS.get('calc100')],
      [min540, SPEC_DECOMPS.get('min540')],
      [clamp50, SPEC_DECOMPS.get('clamp50')],
    ]);
    const engine = createLayoutEngine({ measureTextRun: () => ({ width: 10, height: 10 }) });
    try {
      const res = engine.layoutTree(doc.documentElement, {
        viewport: VP,
        getStyleRecordV2: (node) => harness.getStyleRecordV2(node),
        getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
        getMathLengthDecomps: (node) => byNode.get(node),
      });
      // 400px containing block: calc(100% - 40px) -> 360, min(540px, 100%) -> 400,
      // clamp(100px, 50%, 300px) -> 200 (viewport-folded slots would give 700).
      assert.equal(res.nodes.get(calc100).w, 360);
      assert.equal(res.nodes.get(min540).w, 400);
      assert.equal(res.nodes.get(clamp50).w, 200);

      // Without the decomposition hook the viewport-folded PX slots govern:
      // width 700px stays 700 under max-width 960 / 540 / 300 -> 700 / 540 / 300.
      const folded = engine.layoutTree(doc.documentElement, {
        viewport: VP,
        dirtyNodes: [doc.documentElement],
        getStyleRecordV2: (node) => harness.getStyleRecordV2(node),
        getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
      });
      assert.equal(folded.nodes.get(calc100).w, 700, 'calc slot 960 does not clamp 700');
      assert.equal(folded.nodes.get(min540).w, 540, 'min slot 540 clamps 700 to 540');
      assert.equal(folded.nodes.get(clamp50).w, 300, 'clamp slot 300 clamps 700 to 300');
    } finally {
      engine.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('explicit math hooks win, malformed channels fail closed, legacy hidden key is ignored', () => {
  const childRow = encodeStyleRecordV2({ width: 700, height: 10, maxWidth: 900, boxSizing: 'border-box' });
  const child = { nodeType: 1, tagName: 'DIV', childNodes: [], styleRecordV2: childRow, record: null };
  const rootRow = encodeStyleRecordV2({ width: 400, height: 20, boxSizing: 'border-box' });
  const root = { nodeType: 1, tagName: 'DIV', childNodes: [child], styleRecordV2: rootRow };
  child.parentNode = root;
  const layout = (r, options) => createLayoutEngine({ measureTextRun: () => ({ width: 10, height: 10 }) }).layoutTree(r, {
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    getStyleRecord: (n) => n.record || null,
    ...options,
  });
  const decomp = {
    maxWidth: { type: 'calc', expression: 'calc(100% - 40px)', px: -40, pct: 100 },
  };
  const widthOf = (options) => layout(root, { viewport: VP, ...options }).nodes.get(child).w;

  assert.equal(widthOf({}), 700, 'no side data: max-width PX slot 900 does not clamp 700px width');

  // Typed record side channel (via getStyleRecord carrying mathLengthDecomps).
  child.record = { mathLengthDecomps: decomp };
  assert.equal(widthOf({}), 360, 'typed record field folds calc(100% - 40px) against the 400px parent');

  // Explicit env hook wins over the typed record channel.
  child.record = { mathLengthDecomps: { maxWidth: { type: 'calc', expression: 'calc(100% - 10px)', px: -10, pct: 100 } } };
  assert.equal(widthOf({ getMathLengthDecomps: (node) => (node === child ? decomp : undefined) }), 360,
    'getMathLengthDecomps hook wins over the typed record channel');
  assert.equal(widthOf({ mathLengthDecomps: new Map([[child, decomp]]) }), 360,
    'mathLengthDecomps Map table wins over the typed record channel');
  assert.equal(widthOf({ mathLengthDecomps: (node) => (node === child ? decomp : undefined) }), 360,
    'mathLengthDecomps function table wins over the typed record channel');

  // Throwing hooks propagate unchanged (ADR-037); malformed values fall through.
  const mathBoom = new Error('boom');
  assert.throws(() => widthOf({ getMathLengthDecomps: () => { throw mathBoom; } }),
    (err) => { for (let e = err; e; e = e.cause) { if (e === mathBoom) return true; } return false; },
    'throwing getMathLengthDecomps propagates fail-closed with original error in cause chain');
  assert.equal(widthOf({ getMathLengthDecomps: () => 'garbage' }), 390,
    'non-object hook result falls through to the typed record channel');
  assert.equal(widthOf({ getMathLengthDecomps: () => [decomp] }), 390,
    'array hook result falls through to the typed record channel');

  // Legacy hidden key alone is never read (fail closed to the PX slot).
  child.record = { mathLengthDecomps: null, __airMathLengths: decomp };
  assert.equal(widthOf({}), 700, 'legacy __airMathLengths hidden key is ignored');

  // Malformed typed channels fail closed to the PX slot.
  child.record = { mathLengthDecomps: 'garbage' };
  assert.equal(widthOf({}), 700, 'string typed channel is ignored');
  child.record = { mathLengthDecomps: [decomp] };
  assert.equal(widthOf({}), 700, 'array typed channel is ignored');
  child.record = { mathLengthDecomps: { maxWidth: { pct: 'bad', px: NaN } } };
  assert.equal(widthOf({}), 700, 'malformed decomposition entry resolves to null');
  child.record.mathLengthDecomps = null;
});
