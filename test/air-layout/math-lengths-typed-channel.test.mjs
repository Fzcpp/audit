// M181: constraint math (min/max-width/height with calc/min/max/clamp) travels
// on the typed `mathLengthDecomps` side channel (resolver side entry reached
// through `getMathLengthDecomps` + the declared frozen `record.mathLengthDecomps`
// field). The legacy hidden `__airMathLengths` property is gone; explicit env
// hooks still win and malformed channels fail closed to the viewport-folded
// PX slot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { el, layout } from './helpers.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { STYLE_U32, UNIT, readStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

const VP = { width: 1000, height: 900, dpr: 1 };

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
  const resolver = new StyleResolver({});
  resolver.setRules(MATH_CSS);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  return {
    doc,
    resolver,
    calc100: findByClass(doc.documentElement, 'calc100'),
    min540: findByClass(doc.documentElement, 'min540'),
    clamp50: findByClass(doc.documentElement, 'clamp50'),
    plain: findByClass(doc.documentElement, 'plain'),
  };
}

test('resolver exposes constraint math on the typed side channel and no hidden key', () => {
  const { resolver, calc100, min540, clamp50, plain } = resolveMathDoc();

  const rec = resolver.resolveNode(calc100, { viewport: VP });
  assert.equal('__airMathLengths' in rec, false, 'legacy hidden math key is gone');
  assert.equal(Object.prototype.hasOwnProperty.call(rec, '__airMathLengths'), false, 'record owns no hidden math key');
  assert.ok(rec.mathLengthDecomps && typeof rec.mathLengthDecomps === 'object', 'typed record field exists');
  assert.equal(Object.isFrozen(rec.mathLengthDecomps), true, 'typed decomposition is frozen');
  assert.equal(Object.isFrozen(rec.mathLengthDecomps.maxWidth), true, 'decomposition entry is frozen');
  assert.deepEqual(rec.mathLengthDecomps.maxWidth, {
    type: 'calc',
    expression: 'calc(100% - 40px)',
    px: -40,
    pct: 100,
  });
  assert.equal(resolver.getMathLengthDecomps(calc100, { viewport: VP }), rec.mathLengthDecomps,
    'getter with options returns the same object as the typed record field');
  assert.equal(resolver.getMathLengthDecomps(calc100), rec.mathLengthDecomps,
    'getter without options reads the cached side entry');
  assert.equal(readStyleU32(rec, STYLE_U32.MAX_W_U), UNIT.PX, 'plain slot stays viewport-folded PX');

  const minRec = resolver.resolveNode(min540, { viewport: VP });
  assert.equal(minRec.mathLengthDecomps.maxWidth.type, 'min');
  assert.deepEqual(minRec.mathLengthDecomps.maxWidth.branches, [{ pct: 0, px: 540 }, { pct: 100, px: 0 }]);
  assert.equal(Object.isFrozen(minRec.mathLengthDecomps.maxWidth.branches), true, 'branch array is frozen');
  assert.equal(Object.isFrozen(minRec.mathLengthDecomps.maxWidth.branches[0]), true, 'branch object is frozen');

  const clampRec = resolver.resolveNode(clamp50, { viewport: VP });
  assert.equal(clampRec.mathLengthDecomps.maxWidth.type, 'clamp');
  assert.equal(clampRec.mathLengthDecomps.maxWidth.branches.length, 3);
  assert.equal(resolver.getMathLengthDecomps(clamp50, '::before'), null, 'unresolved pseudo returns null');

  const plainRec = resolver.resolveNode(plain, { viewport: VP });
  assert.equal(plainRec.mathLengthDecomps, null, 'nodes without constraint math carry explicit null');
  assert.equal('__airMathLengths' in plainRec, false);
  assert.equal(resolver.getMathLengthDecomps(plain), null, 'getter returns null without math constraints');
  assert.equal(resolver.getMathLengthDecomps(null), null, 'getter rejects non-elements');
  assert.equal(resolver.getMathLengthDecomps(plain, '::after'), null, 'unknown pseudo returns null');
});

test('max-width math folds against the containing block through the typed record channel', () => {
  const { doc, resolver, calc100, min540, clamp50 } = resolveMathDoc();
  const engine = createLayoutEngine({ measureTextRun: () => ({ width: 10, height: 10 }) });
  const res = engine.layoutTree(doc.documentElement, {
    viewport: VP,
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
  });
  // 400px containing block: calc(100% - 40px) -> 360, min(540px, 100%) -> 400,
  // clamp(100px, 50%, 300px) -> 200 (viewport-folded slots would give 700).
  assert.equal(res.nodes.get(calc100).w, 360);
  assert.equal(res.nodes.get(min540).w, 400);
  assert.equal(res.nodes.get(clamp50).w, 200);
});

test('explicit math hooks win, malformed channels fail closed, legacy hidden key is ignored', () => {
  const child = el({ width: 700, height: 10, maxWidth: 900, boxSizing: 'border-box' });
  const root = el({ width: 400, height: 20, boxSizing: 'border-box' }, [child]);
  const decomp = {
    maxWidth: { type: 'calc', expression: 'calc(100% - 40px)', px: -40, pct: 100 },
  };
  const widthOf = (options) => layout(root, { viewport: VP, ...options }).nodes.get(child).w;

  assert.equal(widthOf({}), 700, 'no side data: max-width PX slot 900 does not clamp 700px width');

  // Typed record side channel (declared field, no hook).
  child.record.mathLengthDecomps = decomp;
  assert.equal(widthOf({}), 360, 'typed record field folds calc(100% - 40px) against the 400px parent');

  // Explicit env hook wins over the typed record channel.
  child.record.mathLengthDecomps = {
    maxWidth: { type: 'calc', expression: 'calc(100% - 10px)', px: -10, pct: 100 },
  };
  assert.equal(widthOf({ getMathLengthDecomps: (node) => (node === child ? decomp : undefined) }), 360,
    'getMathLengthDecomps hook wins over the record field');
  assert.equal(widthOf({ mathLengthDecomps: new Map([[child, decomp]]) }), 360,
    'mathLengthDecomps Map table wins over the record field');
  assert.equal(widthOf({ mathLengthDecomps: (node) => (node === child ? decomp : undefined) }), 360,
    'mathLengthDecomps function table wins over the record field');

  // Throwing or malformed hooks fail closed and fall through to the typed channel.
  assert.equal(widthOf({ getMathLengthDecomps: () => { throw new Error('boom'); } }), 390,
    'throwing hook falls through to the typed record field');
  assert.equal(widthOf({ getMathLengthDecomps: () => 'garbage' }), 390,
    'non-object hook result falls through to the typed record field');
  assert.equal(widthOf({ getMathLengthDecomps: () => [decomp] }), 390,
    'array hook result falls through to the typed record field');

  // Legacy hidden key alone is never read (fail closed to the PX slot).
  child.record.mathLengthDecomps = null;
  child.record.__airMathLengths = decomp;
  assert.equal(widthOf({}), 700, 'legacy __airMathLengths hidden key is ignored');
  delete child.record.__airMathLengths;

  // Malformed typed channels fail closed to the PX slot.
  child.record.mathLengthDecomps = 'garbage';
  assert.equal(widthOf({}), 700, 'string typed channel is ignored');
  child.record.mathLengthDecomps = [decomp];
  assert.equal(widthOf({}), 700, 'array typed channel is ignored');
  child.record.mathLengthDecomps = { maxWidth: { pct: 'bad', px: NaN } };
  assert.equal(widthOf({}), 700, 'malformed decomposition entry resolves to null');
  child.record.mathLengthDecomps = null;
});
