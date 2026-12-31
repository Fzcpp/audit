import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver, matchesMedia, multiplyMatrices, parseTransform } from '../../src/air-style/resolver.mjs';
import {
  ALIGN,
  AUX_NONE,
  BORDER_STYLE,
  BOX_SIZING,
  DISPLAY,
  FLEX_DIRECTION,
  FLEX_WRAP,
  JUSTIFY,
  OVERFLOW,
  STYLE_RECORD_BYTES,
  STYLE_STRIDE_U32,
  STYLE_U32,
  TEXT_ALIGN,
  UNIT,
  VISIBILITY,
  WHITE_SPACE,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, approx, doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function styleOf(res, node) {
  const rec = res.styles.get(node);
  assert.ok(rec, 'expected a style record for node');
  return rec;
}
const f = (rec, index) => readStyleF32(rec, index);
const u = (rec, index) => readStyleU32(rec, index);
const i32 = (rec, index) => readStyleI32(rec, index);

test('records follow contract defaults and stride', () => {
  const r = new StyleResolver();
  const node = el('div');
  const res = r.resolveTree(node, { viewport: VP });
  const rec = styleOf(res, node);
  assert.equal(rec.buffer.byteLength, STYLE_RECORD_BYTES);
  assert.equal(rec.u32.length, STYLE_STRIDE_U32);
  assert.equal(STYLE_STRIDE_U32, 80);
  assert.equal(u(rec, STYLE_U32.DISPLAY), DISPLAY.BLOCK);
  assert.equal(u(rec, STYLE_U32.WIDTH_U), UNIT.AUTO);
  assert.equal(u(rec, STYLE_U32.HEIGHT_U), UNIT.AUTO);
  assert.equal(u(rec, STYLE_U32.MAX_W_U), UNIT.NONE);
  assert.equal(u(rec, STYLE_U32.MAX_H_U), UNIT.NONE);
  assert.equal(f(rec, STYLE_U32.BG_COLOR_A), 0);
  assert.equal(f(rec, STYLE_U32.BG_COLOR_R), 0);
  assert.equal(f(rec, STYLE_U32.COLOR_A), 1);
  assert.equal(f(rec, STYLE_U32.BORDER_COLOR_A), 1);
  assert.equal(f(rec, STYLE_U32.OPACITY), 1);
  assert.equal(i32(rec, STYLE_U32.Z_INDEX), 0);
  assert.equal(f(rec, STYLE_U32.FONT_SIZE), 16);
  approx(f(rec, STYLE_U32.LINE_HEIGHT), 19.2);
  assert.equal(f(rec, STYLE_U32.FONT_WEIGHT), 400);
  assert.equal(u(rec, STYLE_U32.AUX_SHADOW_REF), AUX_NONE);
  assert.equal(u(rec, STYLE_U32.TRANSFORM_REF), AUX_NONE);
  assert.equal(u(rec, STYLE_U32.GRAD_REF), AUX_NONE);
  assert.equal(u(rec, STYLE_U32.BG_IMAGE_RES_ID), AUX_NONE);
  assert.equal(u(rec, STYLE_U32.FONT_FAMILY_STR_ID), AUX_NONE);
  assert.equal(res.recomputedCount, 1);
});

test('cascade: specificity, order, !important and inline priority', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: 'p', declarations: { color: 'blue' } },
    { selector: '.lead', declarations: { color: 'green' } },
    { selector: '#hero', declarations: { color: 'red' } },
    { selector: 'p.lead', declarations: { color: 'yellow' } },
  ]);
  const hero = el('p', { id: 'hero', className: 'lead' });
  const lead = el('p', { className: 'lead' });
  const res = r.resolveTree(doc([hero, lead]), { viewport: VP });
  const hr = styleOf(res, hero);
  assert.equal(f(hr, STYLE_U32.COLOR_R), 1);
  assert.equal(f(hr, STYLE_U32.COLOR_G), 0);
  const lr = styleOf(res, lead);
  assert.equal(f(lr, STYLE_U32.COLOR_R), 1);
  assert.equal(f(lr, STYLE_U32.COLOR_G), 1);
  assert.equal(f(lr, STYLE_U32.COLOR_B), 0);

  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.x', declarations: { color: 'blue' } },
    { selector: '.x', declarations: { color: 'red' } },
  ]);
  const x = el('div', { className: 'x' });
  assert.equal(f(styleOf(r2.resolveTree(x, { viewport: VP }), x), STYLE_U32.COLOR_R), 1);

  const r3 = new StyleResolver();
  r3.setRules([
    { selector: '.x', declarations: { color: 'red !important' } },
    { selector: '.x', declarations: { color: 'blue' }, inline: false },
  ]);
  const inlineNormal = el('div', { className: 'x', style: { color: 'blue' } });
  assert.equal(f(styleOf(r3.resolveTree(inlineNormal, { viewport: VP }), inlineNormal), STYLE_U32.COLOR_R), 1);
  const inlineImportant = el('div', { className: 'x', style: { color: 'blue !important' } });
  assert.equal(f(styleOf(r3.resolveTree(inlineImportant, { viewport: VP }), inlineImportant), STYLE_U32.COLOR_B), 1);
});

test('rule order field controls equal-specificity precedence', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.o', declarations: { color: 'red' }, order: 5 },
    { selector: '.o', declarations: { color: 'blue' }, order: 1 },
  ]);
  const node = el('div', { className: 'o' });
  const rec = styleOf(r.resolveTree(node, { viewport: VP }), node);
  assert.equal(f(rec, STYLE_U32.COLOR_R), 1);
  assert.equal(f(rec, STYLE_U32.COLOR_B), 0);
});

test('declarations accept arrays, objects and important markers', () => {
  const r = new StyleResolver();
  r.setRules([
    {
      selector: '.d',
      declarations: [
        ['width', '10px'],
        ['height', '20px'],
        { property: 'min-width', value: '5px', important: true },
        ['opacity', '0.25', 'important'],
        { prop: 'max-width', value: '300px' },
      ],
    },
    { selector: '.d', declarations: { width: '99px', minWidth: '77px', overflow: 'hidden' } },
  ]);
  const node = el('div', { className: 'd' });
  const rec = styleOf(r.resolveTree(node, { viewport: VP }), node);
  assert.equal(u(rec, STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(f(rec, STYLE_U32.WIDTH_V), 99);
  assert.equal(f(rec, STYLE_U32.HEIGHT_V), 20);
  assert.equal(f(rec, STYLE_U32.MIN_W_V), 5);
  assert.equal(f(rec, STYLE_U32.OPACITY), 0.25);
  assert.equal(f(rec, STYLE_U32.MAX_W_V), 300);
  assert.equal(u(rec, STYLE_U32.OVERFLOW_X), OVERFLOW.HIDDEN);
});

test('inline style supports camelCase, cssText and custom properties', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.i', declarations: { 'margin-left': 'var(--gap, 1px)', color: 'red' } }]);
  const node = el('div', {
    className: 'i',
    style: {
      cssText: 'color: rgb(0, 0, 255); padding-top: 4px',
      backgroundColor: '#00ff00',
      '--gap': '7px',
    },
  });
  const rec = styleOf(r.resolveTree(node, { viewport: VP }), node);
  assert.equal(f(rec, STYLE_U32.COLOR_B), 1);
  assert.equal(f(rec, STYLE_U32.COLOR_R), 0);
  assert.equal(f(rec, STYLE_U32.PT), 4);
  assert.equal(f(rec, STYLE_U32.BG_COLOR_G), 1);
  assert.equal(f(rec, STYLE_U32.ML), 7);
});

test('inheritance copies inherited properties and overrides locally', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { whiteSpace: 'nowrap', visibility: 'hidden', pointerEvents: 'none', textTransform: 'uppercase' } },
    { selector: '.c', declarations: { textAlign: 'right' } },
  ]);
  const child = el('span', { className: 'c' });
  const grand = el('em');
  append(child, grand);
  const root = el('div', {
    className: 'p',
    children: [child],
    style: {
      fontSize: '20px',
      color: '#123456',
      fontWeight: 'bold',
      letterSpacing: '2px',
      lineHeight: '1.5',
      textAlign: 'center',
      fontFamily: '"A B", sans-serif',
    },
  });
  const res = r.resolveTree(root, { viewport: VP });
  const rr = styleOf(res, root);
  const cr = styleOf(res, child);
  const gr = styleOf(res, grand);
  approx(f(rr, STYLE_U32.COLOR_R), 0x12 / 255);
  approx(f(rr, STYLE_U32.COLOR_G), 0x34 / 255);
  approx(f(rr, STYLE_U32.COLOR_B), 0x56 / 255);
  approx(f(cr, STYLE_U32.COLOR_R), 0x12 / 255);
  approx(f(gr, STYLE_U32.COLOR_R), 0x12 / 255);
  assert.equal(f(cr, STYLE_U32.FONT_SIZE), 20);
  assert.equal(f(cr, STYLE_U32.FONT_WEIGHT), 700);
  assert.equal(f(cr, STYLE_U32.LETTER_SPACING), 2);
  assert.equal(u(cr, STYLE_U32.TEXT_ALIGN), TEXT_ALIGN.RIGHT);
  assert.equal(u(gr, STYLE_U32.TEXT_ALIGN), TEXT_ALIGN.RIGHT);
  assert.equal(u(rr, STYLE_U32.TEXT_ALIGN), TEXT_ALIGN.CENTER);
  assert.equal(u(gr, STYLE_U32.WHITE_SPACE), WHITE_SPACE.NOWRAP);
  assert.equal(u(gr, STYLE_U32.VISIBILITY), VISIBILITY.HIDDEN);
  assert.equal(u(gr, STYLE_U32.POINTER_EVENTS), 1);
  assert.equal(u(gr, STYLE_U32.TEXT_TRANSFORM), 1);
  approx(f(rr, STYLE_U32.LINE_HEIGHT), 30);
  assert.equal(u(cr, STYLE_U32.FONT_FAMILY_STR_ID), u(rr, STYLE_U32.FONT_FAMILY_STR_ID));
  assert.equal(res.sideTables.fontFamilies[0], '"A B", sans-serif');
});

test('font-size shorthands: em/parent, rem/root, does not re-resolve inherited em', () => {
  const r = new StyleResolver();
  const grand = el('em', { style: { fontSize: '1rem', width: '2rem' } });
  const child = el('span', { style: { fontSize: '1.5em' }, children: [grand] });
  const root = el('div', { style: { fontSize: '20px' }, children: [child] });
  const res = r.resolveTree(root, { viewport: VP });
  assert.equal(f(styleOf(res, root), STYLE_U32.FONT_SIZE), 20);
  assert.equal(f(styleOf(res, child), STYLE_U32.FONT_SIZE), 30);
  assert.equal(f(styleOf(res, grand), STYLE_U32.FONT_SIZE), 20);
  const gw = styleOf(res, grand);
  assert.equal(u(gw, STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(f(gw, STYLE_U32.WIDTH_V), 40);

  const r2 = new StyleResolver();
  r2.setRules([{ selector: '.em', declarations: { fontSize: '2em' } }]);
  const c2 = el('span');
  const root2 = el('div', { className: 'em', children: [c2] });
  const res2 = r2.resolveTree(root2, { viewport: VP });
  assert.equal(f(styleOf(res2, root2), STYLE_U32.FONT_SIZE), 32);
  assert.equal(f(styleOf(res2, c2), STYLE_U32.FONT_SIZE), 32);

  const r3 = new StyleResolver();
  const root3 = el('div', { style: { fontSize: '2rem' } });
  const c3 = el('span', { style: { width: '2rem' } });
  append(root3, c3);
  const res3 = r3.resolveTree(root3, { viewport: VP });
  assert.equal(f(styleOf(res3, root3), STYLE_U32.FONT_SIZE), 32);
  assert.equal(f(styleOf(res3, c3), STYLE_U32.WIDTH_V), 64);
});

test('unit slots keep %/vw/vh and resolve em/rem to px', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.u',
    declarations: {
      width: '100px',
      height: '50%',
      minWidth: '10vw',
      maxWidth: 'none',
      top: '12px',
      left: 'auto',
      'max-height': '20vh',
    },
  }]);
  const node = el('div', { className: 'u', style: { fontSize: '10px' } });
  const rec = styleOf(r.resolveTree(node, { viewport: VP }), node);
  assert.equal(u(rec, STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(f(rec, STYLE_U32.WIDTH_V), 100);
  assert.equal(u(rec, STYLE_U32.HEIGHT_U), UNIT.PCT);
  assert.equal(f(rec, STYLE_U32.HEIGHT_V), 50);
  assert.equal(u(rec, STYLE_U32.MIN_W_U), UNIT.VW);
  assert.equal(f(rec, STYLE_U32.MIN_W_V), 10);
  assert.equal(u(rec, STYLE_U32.MAX_W_U), UNIT.NONE);
  assert.equal(f(rec, STYLE_U32.MAX_W_V), 0);
  assert.equal(u(rec, STYLE_U32.TOP_U), UNIT.PX);
  assert.equal(f(rec, STYLE_U32.TOP_V), 12);
  assert.equal(u(rec, STYLE_U32.LEFT_U), UNIT.AUTO);
  assert.equal(u(rec, STYLE_U32.MAX_H_U), UNIT.VH);
  assert.equal(f(rec, STYLE_U32.MAX_H_V), 20);
});

test('box model: margin/padding/border/border-radius shorthands and longhand order', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.box', declarations: { margin: '10px 20px', padding: '1px 2px 3px', border: '2px solid #00ff00', borderRadius: '4px 8px' } },
    { selector: '.box', declarations: { marginLeft: '5px' } },
  ]);
  const node = el('div', { className: 'box' });
  const rec = styleOf(r.resolveTree(node, { viewport: VP }), node);
  assert.equal(f(rec, STYLE_U32.MT), 10);
  assert.equal(f(rec, STYLE_U32.MR), 20);
  assert.equal(f(rec, STYLE_U32.ML), 5);
  assert.equal(f(rec, STYLE_U32.MB), 10);
  assert.equal(f(rec, STYLE_U32.PT), 1);
  assert.equal(f(rec, STYLE_U32.PR), 2);
  assert.equal(f(rec, STYLE_U32.PB), 3);
  assert.equal(f(rec, STYLE_U32.PL), 2);
  assert.equal(f(rec, STYLE_U32.BT), 2);
  assert.equal(f(rec, STYLE_U32.BL), 2);
  assert.equal(f(rec, STYLE_U32.BR), 2);
  assert.equal(f(rec, STYLE_U32.BB), 2);
  assert.equal(u(rec, STYLE_U32.BORDER_STYLE), BORDER_STYLE.SOLID);
  assert.equal(f(rec, STYLE_U32.BORDER_COLOR_R), 0);
  assert.equal(f(rec, STYLE_U32.BORDER_COLOR_G), 1);
  assert.equal(f(rec, STYLE_U32.BORDER_COLOR_A), 1);
  assert.equal(f(rec, STYLE_U32.RADIUS_TL), 4);
  assert.equal(f(rec, STYLE_U32.RADIUS_TR), 8);
  assert.equal(f(rec, STYLE_U32.RADIUS_BR), 4);
  assert.equal(f(rec, STYLE_U32.RADIUS_BL), 8);

  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.box', declarations: { marginLeft: '5px' } },
    { selector: '.box', declarations: { margin: '10px' } },
  ]);
  const box2 = el('div', { className: 'box' });
  assert.equal(f(styleOf(r2.resolveTree(box2, { viewport: VP }), box2), STYLE_U32.ML), 10);
});

test('background-color, background shorthand, gradients and url images', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.bg1', declarations: { backgroundColor: 'rgba(255, 0, 0, 0.25)' } },
    { selector: '.bg2', declarations: { background: '#000080' } },
    { selector: '.bg3', declarations: { backgroundImage: 'linear-gradient(90deg, red, blue)' } },
    { selector: '.bg4', declarations: { backgroundImage: 'url("img/a.png")' } },
    { selector: '.bg5', declarations: { backgroundImage: 'linear-gradient(red, blue)', background: 'none' } },
  ]);
  const n1 = el('div', { className: 'bg1' });
  const n2 = el('div', { className: 'bg2' });
  const n3 = el('div', { className: 'bg3' });
  const n4 = el('div', { className: 'bg4' });
  const n5 = el('div', { className: 'bg5' });
  const res = r.resolveTree(doc([n1, n2, n3, n4, n5]), { viewport: VP });
  const r1 = styleOf(res, n1);
  assert.equal(f(r1, STYLE_U32.BG_COLOR_R), 1);
  approx(f(r1, STYLE_U32.BG_COLOR_A), 0.25);
  const r2 = styleOf(res, n2);
  approx(f(r2, STYLE_U32.BG_COLOR_B), 0x80 / 255);
  assert.equal(f(r2, STYLE_U32.BG_COLOR_A), 1);
  assert.equal(u(r2, STYLE_U32.GRAD_REF), AUX_NONE);
  assert.equal(u(r2, STYLE_U32.BG_IMAGE_RES_ID), AUX_NONE);
  const r3 = styleOf(res, n3);
  const gradHandle = u(r3, STYLE_U32.GRAD_REF);
  assert.notEqual(gradHandle, AUX_NONE);
  assert.equal(res.sideTables.gradients[gradHandle].type, 'linear');
  assert.equal(res.sideTables.gradients[gradHandle].angle, 90);
  assert.equal(res.sideTables.gradients[gradHandle].stops.length, 2);
  const r4 = styleOf(res, n4);
  assert.equal(res.sideTables.images[u(r4, STYLE_U32.BG_IMAGE_RES_ID)], 'img/a.png');
  const r5 = styleOf(res, n5);
  assert.equal(u(r5, STYLE_U32.GRAD_REF), AUX_NONE);
  assert.equal(u(r5, STYLE_U32.BG_IMAGE_RES_ID), AUX_NONE);
});

test('transform side table: translate/scale/rotate/skew/matrix and none', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.t1', declarations: { transform: 'translate(10px, 20px)' } },
    { selector: '.t2', declarations: { transform: 'translate(10px) scale(2)' } },
    { selector: '.t3', declarations: { transform: 'rotate(90deg)' } },
    { selector: '.t4', declarations: { transform: 'matrix(1, 2, 3, 4, 5, 6)' } },
    { selector: '.t5', declarations: { transform: 'none' } },
    { selector: '.t6', declarations: { transform: 'skewX(45deg)' } },
  ]);
  const nodes = ['t1', 't2', 't3', 't4', 't5', 't6'].map((c) => el('div', { className: c }));
  const res = r.resolveTree(doc(nodes), { viewport: VP });
  const tr = res.sideTables.transforms;
  const h1 = u(styleOf(res, nodes[0]), STYLE_U32.TRANSFORM_REF);
  assert.deepEqual(tr[h1], [1, 0, 0, 1, 10, 20]);
  const h2 = u(styleOf(res, nodes[1]), STYLE_U32.TRANSFORM_REF);
  assert.deepEqual(tr[h2], [2, 0, 0, 2, 10, 0]);
  const h3 = u(styleOf(res, nodes[2]), STYLE_U32.TRANSFORM_REF);
  approx(tr[h3][0], 0);
  approx(tr[h3][1], 1);
  approx(tr[h3][2], -1);
  approx(tr[h3][3], 0);
  const h4 = u(styleOf(res, nodes[3]), STYLE_U32.TRANSFORM_REF);
  assert.deepEqual(tr[h4], [1, 2, 3, 4, 5, 6]);
  assert.equal(u(styleOf(res, nodes[4]), STYLE_U32.TRANSFORM_REF), AUX_NONE);
  const h6 = u(styleOf(res, nodes[5]), STYLE_U32.TRANSFORM_REF);
  approx(tr[h6][2], 1);
  approx(tr[h6][3], 1);
  const r2 = new StyleResolver();
  r2.setRules([{ selector: '.t', declarations: { transform: 'translate(4px)' } }]);
  const a = el('div', { className: 't' });
  const b = el('div', { className: 't' });
  const res2 = r2.resolveTree(doc([a, b]), { viewport: VP });
  assert.equal(u(styleOf(res2, a), STYLE_U32.TRANSFORM_REF), u(styleOf(res2, b), STYLE_U32.TRANSFORM_REF));
  assert.equal(res2.sideTables.transforms.length, 1);
  assert.deepEqual(multiplyMatrices([1, 0, 0, 1, 5, 0], [2, 0, 0, 2, 0, 0]), [2, 0, 0, 2, 5, 0]);
  assert.equal(parseTransform('none'), null);
  assert.equal(parseTransform('rotate(bogus)'), null);
});

test('box-shadow and text-shadow side table, dedupe and text-shadow inheritance', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.s1', declarations: { boxShadow: '0 2px 4px rgba(0, 0, 0, 0.5)' } },
    { selector: '.s2', declarations: { textShadow: '1px 1px #fff' } },
    { selector: '.s3', declarations: { boxShadow: '0 2px 4px rgba(0, 0, 0, 0.5)', textShadow: '1px 1px #fff' } },
    { selector: '.s4', declarations: { boxShadow: 'none' } },
  ]);
  const n1 = el('div', { className: 's1' });
  const n2 = el('div', { className: 's2' });
  const n3 = el('div', { className: 's3' });
  const n4 = el('div', { className: 's4' });
  const child = el('span');
  append(n2, child);
  const res = r.resolveTree(doc([n1, n2, n3, n4]), { viewport: VP });
  const sh = res.sideTables.shadows;
  const h1 = u(styleOf(res, n1), STYLE_U32.AUX_SHADOW_REF);
  assert.notEqual(h1, AUX_NONE);
  assert.equal(sh[h1].boxShadow.length, 1);
  assert.equal(sh[h1].boxShadow[0].offsetY, 2);
  assert.equal(sh[h1].boxShadow[0].blur, 4);
  approx(sh[h1].boxShadow[0].color.a, 0.5);
  assert.equal(sh[h1].textShadow.length, 0);
  const h2 = u(styleOf(res, n2), STYLE_U32.AUX_SHADOW_REF);
  assert.equal(sh[h2].textShadow[0].offsetX, 1);
  assert.equal(sh[h2].textShadow[0].color.r, 1);
  const hc = u(styleOf(res, child), STYLE_U32.AUX_SHADOW_REF);
  assert.notEqual(hc, AUX_NONE);
  assert.equal(sh[hc].textShadow.length, 1);
  assert.equal(sh[hc].boxShadow.length, 0);
  const h3 = u(styleOf(res, n3), STYLE_U32.AUX_SHADOW_REF);
  assert.equal(sh[h3].boxShadow.length, 1);
  assert.equal(sh[h3].textShadow.length, 1);
  assert.equal(u(styleOf(res, n4), STYLE_U32.AUX_SHADOW_REF), AUX_NONE);
  assert.equal(h3, 2);
});

test('flex, alignment and gap map to slots', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.f',
    declarations: {
      display: 'flex',
      flex: '1 0 auto',
      flexDirection: 'column',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '8px 12px',
    },
  }]);
  const node = el('div', { className: 'f' });
  const rec = styleOf(r.resolveTree(node, { viewport: VP }), node);
  assert.equal(u(rec, STYLE_U32.DISPLAY), DISPLAY.FLEX);
  assert.equal(u(rec, STYLE_U32.FLEX_DIR), FLEX_DIRECTION.COLUMN);
  assert.equal(u(rec, STYLE_U32.FLEX_WRAP), FLEX_WRAP.WRAP);
  assert.equal(u(rec, STYLE_U32.ALIGN_ITEMS), ALIGN.CENTER);
  assert.equal(u(rec, STYLE_U32.JUSTIFY), JUSTIFY.SPACE_BETWEEN);
  assert.equal(f(rec, STYLE_U32.FLEX_GROW), 1);
  assert.equal(f(rec, STYLE_U32.FLEX_SHRINK), 0);
  assert.equal(f(rec, STYLE_U32.GAP_Y), 8);
  assert.equal(f(rec, STYLE_U32.GAP_X), 12);

  const r2 = new StyleResolver();
  r2.setRules([{ selector: '.f', declarations: { flex: '1', inlineFlex: false } }]);
  const node2 = el('div', { className: 'f', style: { display: 'inline-flex' } });
  const rec2 = styleOf(r2.resolveTree(node2, { viewport: VP }), node2);
  assert.equal(f(rec2, STYLE_U32.FLEX_GROW), 1);
  assert.equal(f(rec2, STYLE_U32.FLEX_SHRINK), 1);
  assert.equal(u(rec2, STYLE_U32.DISPLAY), DISPLAY.INLINE_FLEX);
});

test('opacity clamp, negative z-index, overflow, backdrop-filter, sizes with negative values', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.m', declarations: { opacity: '0.5', zIndex: '-5', overflow: 'hidden auto', backdropFilter: 'blur(6px)', left: '-3px' } },
    { selector: '.m2', declarations: { opacity: '150%', zIndex: 'auto' } },
    { selector: '.m3', declarations: { opacity: '-1', zIndex: '3' } },
  ]);
  const n1 = el('div', { className: 'm' });
  const n2 = el('div', { className: 'm2' });
  const n3 = el('div', { className: 'm3' });
  const res = r.resolveTree(doc([n1, n2, n3]), { viewport: VP });
  const r1 = styleOf(res, n1);
  assert.equal(f(r1, STYLE_U32.OPACITY), 0.5);
  assert.equal(i32(r1, STYLE_U32.Z_INDEX), -5);
  assert.equal(u(r1, STYLE_U32.OVERFLOW_X), OVERFLOW.HIDDEN);
  assert.equal(u(r1, STYLE_U32.OVERFLOW_Y), OVERFLOW.AUTO);
  assert.equal(f(r1, STYLE_U32.BACKDROP_BLUR), 6);
  assert.equal(f(r1, STYLE_U32.LEFT_V), -3);
  assert.equal(f(styleOf(res, n2), STYLE_U32.OPACITY), 1);
  assert.equal(i32(styleOf(res, n2), STYLE_U32.Z_INDEX), 0);
  assert.equal(f(styleOf(res, n3), STYLE_U32.OPACITY), 0);
  assert.equal(i32(styleOf(res, n3), STYLE_U32.Z_INDEX), 3);
});

test('font shorthand sets size, line-height, weight and family ref', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.ft', declarations: { font: 'italic bold 20px/1.5 "PingFang SC", sans-serif' } }]);
  const node = el('div', { className: 'ft' });
  const res = r.resolveTree(node, { viewport: VP });
  const rec = styleOf(res, node);
  assert.equal(f(rec, STYLE_U32.FONT_SIZE), 20);
  assert.equal(f(rec, STYLE_U32.LINE_HEIGHT), 30);
  assert.equal(f(rec, STYLE_U32.FONT_WEIGHT), 700);
  const id = u(rec, STYLE_U32.FONT_FAMILY_STR_ID);
  assert.notEqual(id, AUX_NONE);
  assert.equal(res.sideTables.fontFamilies[id], '"PingFang SC", sans-serif');
});

test('var() resolution: inheritance, fallback, cycle ignored, shorthand expansion', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.parent', declarations: { '--brand': '#00ff00', color: 'var(--accent, red)' } },
    { selector: '.child', declarations: { color: 'var(--brand)' } },
    { selector: '.fb', declarations: { color: 'var(--missing, blue)' } },
    { selector: '.cyc', declarations: { '--a': 'var(--b)', '--b': 'var(--a)', color: 'var(--a, red)' } },
    { selector: '.vm', declarations: { '--m': '4px 8px', margin: 'var(--m)' } },
    { selector: '.vw', declarations: { width: 'var(--w, 20px)' } },
  ]);
  const parent = el('div', { className: 'parent' });
  const child = el('span', { className: 'child' });
  append(parent, child);
  const fb = el('div', { className: 'fb' });
  const cyc = el('div', { className: 'cyc' });
  const vm = el('div', { className: 'vm' });
  const vw = el('div', { className: 'vw' });
  const res = r.resolveTree(doc([parent, fb, cyc, vm, vw]), { viewport: VP });
  assert.equal(f(styleOf(res, parent), STYLE_U32.COLOR_R), 1);
  assert.equal(f(styleOf(res, parent), STYLE_U32.COLOR_G), 0);
  assert.equal(f(styleOf(res, child), STYLE_U32.COLOR_G), 1);
  assert.equal(f(styleOf(res, fb), STYLE_U32.COLOR_B), 1);
  const cr = styleOf(res, cyc);
  assert.equal(f(cr, STYLE_U32.COLOR_R), 0);
  assert.equal(f(cr, STYLE_U32.COLOR_A), 1);
  const vr = styleOf(res, vm);
  assert.equal(f(vr, STYLE_U32.MT), 4);
  assert.equal(f(vr, STYLE_U32.MR), 8);
  assert.equal(u(styleOf(res, vw), STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(f(styleOf(res, vw), STYLE_U32.WIDTH_V), 20);
});

test('currentColor resolves against the element color', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.cc',
    declarations: { color: 'red', borderColor: 'currentColor', boxShadow: '0 0 2px currentColor' },
  }]);
  const node = el('div', { className: 'cc' });
  const res = r.resolveTree(node, { viewport: VP });
  const rec = styleOf(res, node);
  assert.equal(f(rec, STYLE_U32.BORDER_COLOR_R), 1);
  assert.equal(f(rec, STYLE_U32.BORDER_COLOR_G), 0);
  const handle = u(rec, STYLE_U32.AUX_SHADOW_REF);
  assert.equal(res.sideTables.shadows[handle].boxShadow[0].color.r, 1);
});

test('media queries: min-width/max-width, object media and comma OR', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.mq', media: '(min-width: 600px)', declarations: { width: '300px' } },
    { selector: '.mq', media: '(max-width: 599px)', declarations: { width: '100px' } },
    { selector: '.obj', media: { minWidth: 700 }, declarations: { height: '50px' } },
    { selector: '.or', media: 'screen and (max-width: 400px), (min-width: 900px)', declarations: { color: '#00ff00' } },
  ]);
  const mq = el('div', { className: 'mq' });
  const obj = el('div', { className: 'obj' });
  const or = el('div', { className: 'or' });
  const root = doc([mq, obj, or]);
  const wide = r.resolveTree(root, { viewport: { width: 950, height: 800 } });
  assert.equal(f(styleOf(wide, mq), STYLE_U32.WIDTH_V), 300);
  assert.equal(u(styleOf(wide, obj), STYLE_U32.HEIGHT_U), UNIT.PX);
  assert.equal(f(styleOf(wide, or), STYLE_U32.COLOR_G), 1);
  const narrow = r.resolveTree(root, { viewport: { width: 500, height: 800 } });
  assert.equal(f(styleOf(narrow, mq), STYLE_U32.WIDTH_V), 100);
  assert.equal(u(styleOf(narrow, mq), STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(u(styleOf(narrow, obj), STYLE_U32.HEIGHT_U), UNIT.AUTO);
  assert.equal(f(styleOf(narrow, or), STYLE_U32.COLOR_G), 0);
  assert.equal(narrow.recomputedCount, 3);
  assert.equal(matchesMedia('(min-width: 600px) and (max-height: 900px)', { width: 700, height: 800 }), true);
  assert.equal(matchesMedia('(min-width: 600px)', { width: 500, height: 800 }), false);
  assert.equal(matchesMedia(null, { width: 0, height: 0 }), true);
  assert.equal(matchesMedia('(unknown: 1px)', { width: 0, height: 0 }), false);
});

test('pseudoStates drive :hover/:focus rules in resolveTree', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.btn:hover', declarations: { color: '#00ff00' } },
    { selector: '.btn:focus', declarations: { color: '#0000ff' } },
  ]);
  const b1 = el('button', { className: 'btn' });
  const b2 = el('button', { className: 'btn' });
  const root = doc([b1, b2]);
  const none = r.resolveTree(root, { viewport: VP });
  assert.equal(f(styleOf(none, b1), STYLE_U32.COLOR_G), 0);
  const hovered = r.resolveTree(root, { viewport: VP, pseudoStates: new Set(['hover']) });
  assert.equal(f(styleOf(hovered, b1), STYLE_U32.COLOR_G), 1);
  assert.equal(f(styleOf(hovered, b2), STYLE_U32.COLOR_G), 1);
  const map = new Map([[b1, new Set(['focus'])]]);
  const mapped = r.resolveTree(root, { viewport: VP, pseudoStates: map });
  assert.equal(f(styleOf(mapped, b1), STYLE_U32.COLOR_B), 1);
  assert.equal(f(styleOf(mapped, b2), STYLE_U32.COLOR_B), 0);
  const lazy = r.resolveTree(root, { viewport: VP, pseudoStates: (n) => (n === b2 ? ['hover'] : []) });
  assert.equal(f(styleOf(lazy, b1), STYLE_U32.COLOR_G), 0);
  assert.equal(f(styleOf(lazy, b2), STYLE_U32.COLOR_G), 1);
});

test('cache: repeated resolveTree reuses records and reports cache hits', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.a', declarations: { color: 'red' } }]);
  const leaf = el('em');
  const mid = el('span', { className: 'a', children: [leaf] });
  const root = el('div', { children: [mid] });
  const first = r.resolveTree(root, { viewport: VP });
  assert.equal(first.recomputedCount, 3);
  assert.equal(first.cacheHitCount, 0);
  assert.equal(r.stats.recomputedCount, 3);
  const firstRec = first.styles.get(root);
  const second = r.resolveTree(root, { viewport: VP });
  assert.equal(second.recomputedCount, 0);
  assert.equal(second.cacheHitCount, 3);
  assert.equal(second.styles.get(root), firstRec);
  assert.equal(r.stats.recomputedCount, 3);
  assert.equal(r.stats.cacheHitCount, 3);
  const invalidated = r.invalidate(mid);
  assert.equal(invalidated, 2);
  const third = r.resolveTree(root, { viewport: VP });
  assert.equal(third.recomputedCount, 2);
  assert.equal(third.cacheHitCount, 1);
  assert.deepEqual(third.recomputedNodes, [mid, leaf]);
  assert.equal(third.styles.get(root), firstRec);
  assert.notEqual(third.styles.get(mid), first.styles.get(mid));
  r.setRules([]);
  const fourth = r.resolveTree(root, { viewport: VP });
  assert.equal(fourth.recomputedCount, 3);
});

test('resolveDirty: style-only recomputes node, inherited changes propagate, class change invalidates subtree', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.mid', declarations: { width: '10px', color: 'red' } },
    { selector: '.mid.active .leaf', declarations: { color: '#00ff00' } },
  ]);
  const leaf = el('em', { className: 'leaf' });
  const mid = el('span', { className: 'mid', children: [leaf] });
  const sib = el('span', { className: 'sib', style: { width: '5px' } });
  const root = el('div', { children: [mid, sib] });
  const base = r.resolveTree(root, { viewport: VP });
  assert.equal(base.recomputedCount, 4);
  const leafRec = base.styles.get(leaf);
  assert.equal(f(leafRec, STYLE_U32.COLOR_R), 1);

  mid.style.width = '20px';
  const d1 = r.resolveDirty([{ node: mid, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(d1.recomputedCount, 1);
  assert.deepEqual(d1.recomputedNodes, [mid]);
  assert.equal(f(styleOf(d1, mid), STYLE_U32.WIDTH_V), 20);
  assert.equal(d1.styles.get(leaf), leafRec);

  mid.style.color = 'blue';
  const d2 = r.resolveDirty([{ node: mid, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(d2.recomputedCount, 2);
  assert.deepEqual(d2.recomputedNodes, [mid, leaf]);
  assert.equal(f(styleOf(d2, leaf), STYLE_U32.COLOR_B), 1);
  assert.equal(f(styleOf(d2, leaf), STYLE_U32.COLOR_R), 0);

  mid.className = 'mid active';
  const d3 = r.resolveDirty([{ node: mid, mask: DIRTY.CLASS }], { viewport: VP });
  assert.equal(d3.recomputedCount, 2);
  assert.deepEqual(d3.recomputedNodes, [mid, leaf]);
  assert.equal(f(styleOf(d3, leaf), STYLE_U32.COLOR_G), 1);

  sib.className = 'sib on';
  const d4 = r.resolveDirty([{ node: sib, mask: DIRTY.CLASS }], { viewport: VP });
  assert.equal(d4.recomputedCount, 1);
  assert.deepEqual(d4.recomputedNodes, [sib]);
  assert.equal(f(styleOf(d4, sib), STYLE_U32.WIDTH_V), 5);
});

test('resolveDirty accepts plain VNodes and empty lists', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.on', declarations: { opacity: '0.5' } }]);
  const node = el('div');
  const first = r.resolveTree(node, { viewport: VP });
  assert.equal(first.recomputedCount, 1);
  const empty = r.resolveDirty([], { viewport: VP });
  assert.equal(empty.recomputedCount, 0);
  assert.equal(empty.cacheHitCount, 0);
  node.className = 'on';
  const d = r.resolveDirty([node], { viewport: VP });
  assert.equal(d.recomputedCount, 1);
  assert.equal(f(styleOf(d, node), STYLE_U32.OPACITY), 0.5);
});

test('resolveNode resolves ancestors on demand and caches repeats', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.p', declarations: { color: 'red', fontSize: '20px' } }]);
  const leaf = el('em', { style: { width: '2em' } });
  const mid = el('span', { children: [leaf] });
  const root = el('div', { className: 'p', children: [mid] });
  const rec = r.resolveNode(leaf, { viewport: VP });
  assert.ok(rec);
  assert.equal(r.stats.recomputedCount, 3);
  assert.equal(f(rec, STYLE_U32.WIDTH_V), 40);
  assert.equal(f(rec, STYLE_U32.COLOR_R), 1);
  const again = r.resolveNode(leaf, { viewport: VP });
  assert.equal(again, rec);
  assert.equal(r.stats.recomputedCount, 3);
  assert.equal(r.stats.cacheHitCount, 3);
  mid.style.fontSize = '10px';
  r.invalidate(mid);
  const rec2 = r.resolveNode(leaf, { viewport: VP });
  assert.equal(r.stats.recomputedCount, 5);
  assert.equal(f(rec2, STYLE_U32.WIDTH_V), 20);
  assert.equal(r.resolveNode(null, { viewport: VP }), null);
  assert.equal(r.resolveNode(doc([]), { viewport: VP }), null);
});

test('viewport changes recompute vw units and media rules', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.g', declarations: { gap: '10vw' } },
    { selector: '.mq', media: '(min-width: 600px)', declarations: { width: '300px' } },
    { selector: '.mq', media: '(max-width: 599px)', declarations: { width: '100px' } },
  ]);
  const g = el('div', { className: 'g' });
  const mq = el('div', { className: 'mq' });
  const root = doc([g, mq]);
  const wide = r.resolveTree(root, { viewport: { width: 800, height: 600 } });
  assert.equal(f(styleOf(wide, g), STYLE_U32.GAP_X), 80);
  assert.equal(f(styleOf(wide, mq), STYLE_U32.WIDTH_V), 300);
  const narrow = r.resolveTree(root, { viewport: { width: 400, height: 600 } });
  assert.equal(narrow.recomputedCount, 2);
  assert.equal(f(styleOf(narrow, g), STYLE_U32.GAP_X), 40);
  assert.equal(f(styleOf(narrow, mq), STYLE_U32.WIDTH_V), 100);
});

test('calc() declarations evaluate to px and sibling declarations still apply', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.c',
    declarations: { width: 'calc(100% - 10px)', height: 'calc(2px + 1px)', color: '#ff0000', margin: 'calc(1px) 5px' },
  }]);
  const node = el('div', { className: 'c' });
  const rec = styleOf(r.resolveTree(node, { viewport: VP }), node);
  assert.equal(u(rec, STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(f(rec, STYLE_U32.WIDTH_V), 990);
  assert.equal(u(rec, STYLE_U32.HEIGHT_U), UNIT.PX);
  assert.equal(f(rec, STYLE_U32.HEIGHT_V), 3);
  assert.equal(f(rec, STYLE_U32.COLOR_R), 1);
  assert.equal(f(rec, STYLE_U32.MT), 1);
  assert.equal(f(rec, STYLE_U32.MR), 5);
  assert.equal(f(rec, STYLE_U32.ML), 5);
});

test('invalid calc/units fall back safely while valid calc values apply', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.c',
    declarations: {
      width: 'calc(1px +)',
      height: 'calc(2px * 3px)',
      maxHeight: 'calc(1px / 0)',
      minWidth: 'calc(10px + 5px)',
      paddingLeft: 'calc(1rem + 1px)',
      color: 'red',
      margin: 'calc(1px) 5px',
    },
  }]);
  const node = el('div', { className: 'c' });
  const rec = styleOf(r.resolveTree(node, { viewport: VP }), node);
  assert.equal(u(rec, STYLE_U32.WIDTH_U), UNIT.AUTO);
  assert.equal(u(rec, STYLE_U32.HEIGHT_U), UNIT.AUTO);
  assert.equal(u(rec, STYLE_U32.MAX_H_U), UNIT.NONE);
  assert.equal(u(rec, STYLE_U32.MIN_W_U), UNIT.PX);
  assert.equal(f(rec, STYLE_U32.MIN_W_V), 15);
  assert.equal(f(rec, STYLE_U32.PL), 17);
  assert.equal(f(rec, STYLE_U32.COLOR_R), 1);
  assert.equal(f(rec, STYLE_U32.MT), 1);
  assert.equal(f(rec, STYLE_U32.MR), 5);
});

test('virtual document containers are skipped and multiple roots resolved', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: 'div', declarations: { color: 'red' } }]);
  const a = el('div');
  const b = el('p');
  const root = doc([a, textNode('hi'), b]);
  const res = r.resolveTree(root, { viewport: VP });
  assert.equal(res.styles.has(root), false);
  assert.equal(res.styles.size, 2);
  assert.equal(f(styleOf(res, a), STYLE_U32.COLOR_R), 1);
  assert.equal(f(styleOf(res, b), STYLE_U32.COLOR_R), 0);
  assert.equal(res.recomputedCount, 2);
});

test('initial and inherit keywords reset or copy declarations', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { color: 'red', fontSize: '30px', margin: '8px' } },
    { selector: '.c', declarations: { color: 'initial', marginTop: 'initial', marginLeft: 'inherit', fontSize: 'inherit' } },
  ]);
  const child = el('span', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const res = r.resolveTree(parent, { viewport: VP });
  const cr = styleOf(res, child);
  assert.equal(f(cr, STYLE_U32.COLOR_R), 0);
  assert.equal(f(cr, STYLE_U32.COLOR_A), 1);
  assert.equal(f(cr, STYLE_U32.MT), 0);
  assert.equal(f(cr, STYLE_U32.ML), 8);
  assert.equal(f(cr, STYLE_U32.FONT_SIZE), 30);
});

test('unset behaves as inherit on inherited props and initial on others', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { color: 'red', margin: '8px' } },
    { selector: '.c', declarations: { color: 'unset', marginTop: 'unset' } },
  ]);
  const child = el('span', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const res = r.resolveTree(parent, { viewport: VP });
  const cr = styleOf(res, child);
  assert.equal(f(cr, STYLE_U32.COLOR_R), 1);
  assert.equal(f(cr, STYLE_U32.MT), 0);
});

test('setRules validates input and selector errors propagate', () => {
  const r = new StyleResolver();
  assert.throws(() => r.setRules('nope'), TypeError);
  assert.throws(() => r.setRules([null]), TypeError);
  assert.throws(() => r.setRules([{ selector: 'div >', declarations: {} }]), /selector|combinator|simple/i);
  assert.equal(typeof r.setRules([]), 'object');
});

test('side tables dedupe identical gradients and keep multiple distinct entries', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { backgroundImage: 'linear-gradient(red, blue)' } },
    { selector: '.b', declarations: { backgroundImage: 'linear-gradient(red, blue)' } },
    { selector: '.c', declarations: { backgroundImage: 'linear-gradient(blue, red)' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const res = r.resolveTree(doc([a, b, c]), { viewport: VP });
  assert.equal(u(styleOf(res, a), STYLE_U32.GRAD_REF), u(styleOf(res, b), STYLE_U32.GRAD_REF));
  assert.notEqual(u(styleOf(res, a), STYLE_U32.GRAD_REF), u(styleOf(res, c), STYLE_U32.GRAD_REF));
  assert.equal(res.sideTables.gradients.length, 2);
});

test('text-align enum values and inheritance computed fallback', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { textAlign: 'center' } },
    { selector: '.c', declarations: { textAlign: 'bogus' } },
  ]);
  const child = el('span', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const res = r.resolveTree(parent, { viewport: VP });
  assert.equal(u(styleOf(res, parent), STYLE_U32.TEXT_ALIGN), TEXT_ALIGN.CENTER);
  assert.equal(u(styleOf(res, child), STYLE_U32.TEXT_ALIGN), TEXT_ALIGN.CENTER);
});

test('pseudo class change recomputes matching nodes and only affected subtree', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.item:hover', declarations: { backgroundColor: '#ff0000' } }]);
  const i1 = el('li', { className: 'item' });
  const i2 = el('li', { className: 'item' });
  const root = el('ul', { children: [i1, i2] });
  const hovered = new Set();
  const rawPseudo = (node) => (hovered.has(node) ? ['hover'] : []);
  // fresh resolver state so the first resolve uses the same function source
  const first = r.resolveTree(root, { viewport: VP, pseudoStates: rawPseudo });
  assert.equal(f(styleOf(first, i1), STYLE_U32.BG_COLOR_A), 0);
  hovered.add(i1);
  const d = r.resolveDirty([{ node: i1, mask: DIRTY.PSEUDO_CLASS }], { viewport: VP, pseudoStates: rawPseudo });
  assert.equal(d.recomputedCount, 1);
  assert.equal(f(styleOf(d, i1), STYLE_U32.BG_COLOR_A), 1);
  assert.equal(d.styles.get(i2), first.styles.get(i2));
});

test('boxhead-like *,*::before,*::after box-sizing rule applies to elements (not dropped)', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '*, *::before, *::after', declarations: { boxSizing: 'border-box' } },
    { selector: 'p, p::before', declarations: { color: 'red' } },
    { selector: 'p::before', declarations: { content: '"x"', backgroundColor: 'blue' } },
  ]);
  const p = el('p');
  const div = el('div');
  const res = r.resolveTree(doc([p, div]), { viewport: VP });
  assert.equal(u(styleOf(res, p), STYLE_U32.BOX_SIZING), BOX_SIZING.BORDER_BOX);
  assert.equal(u(styleOf(res, div), STYLE_U32.BOX_SIZING), BOX_SIZING.BORDER_BOX);
  assert.equal(f(styleOf(res, p), STYLE_U32.COLOR_R), 1);

  const baseline = new StyleResolver();
  const plain = el('div');
  assert.equal(u(styleOf(baseline.resolveTree(plain, { viewport: VP }), plain), STYLE_U32.BOX_SIZING), BOX_SIZING.CONTENT_BOX);

  const beforeRules = r.getPseudoRules('::before');
  assert.equal(beforeRules.length, 3);
  assert.ok(beforeRules.some((x) => x.selector === '*, *::before, *::after' && x.pseudoElement === '::before'));
  assert.equal(r.getPseudoRules('::after').length, 1);
  assert.deepEqual(r.getPseudoRules(':after')[0].specificity, [0, 0, 1]);

  const pre = r.resolvePseudo(p, '::before', { viewport: VP });
  assert.ok(pre);
  assert.equal(f(pre, STYLE_U32.COLOR_R), 1);
  assert.equal(f(pre, STYLE_U32.BG_COLOR_B), 1);
  assert.equal(u(pre, STYLE_U32.BOX_SIZING), BOX_SIZING.BORDER_BOX);
  const divPre = r.resolvePseudo(div, ':before', { viewport: VP });
  assert.ok(divPre);
  assert.equal(u(divPre, STYLE_U32.BOX_SIZING), BOX_SIZING.BORDER_BOX);
  assert.equal(f(divPre, STYLE_U32.COLOR_R), 0);
  assert.equal(r.resolvePseudo(p, '::placeholder', { viewport: VP }), null);
  assert.equal(r.resolvePseudo(p, '::', { viewport: VP }), null);
  assert.equal(r.resolvePseudo('not-a-node', '::before', { viewport: VP }), null);
  assert.equal(r.resolvePseudo(p, ':before', { viewport: VP }), pre);
});

test('pseudo-only rules (legacy :before/::placeholder/::after) never style elements and resolve with cache', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: 'span:before', declarations: { color: 'red' } },
    { selector: 'span::placeholder', declarations: { color: 'blue' } },
    { selector: '.box::after', declarations: { width: '10px' } },
  ]);
  const span = el('span');
  const box = el('div', { className: 'box' });
  const res = r.resolveTree(doc([span, box]), { viewport: VP });
  assert.equal(f(styleOf(res, span), STYLE_U32.COLOR_R), 0);
  assert.equal(f(styleOf(res, span), STYLE_U32.COLOR_B), 0);
  assert.equal(u(styleOf(res, box), STYLE_U32.WIDTH_U), UNIT.AUTO);

  assert.equal(r.getPseudoRules('::before').length, 1);
  assert.equal(r.getPseudoRules('::placeholder').length, 1);
  assert.equal(r.getPseudoRules('::after').length, 1);
  assert.equal(r.getPseudoRules('::bogus').length, 0);
  const all = r.getPseudoRules();
  assert.equal(all.length, 3);
  assert.equal(all[0].declarations[0].prop, 'color');

  const pre = r.resolvePseudo(span, '::before', { viewport: VP });
  assert.equal(f(pre, STYLE_U32.COLOR_R), 1);
  assert.equal(r.resolvePseudo(span, 'before', { viewport: VP }), pre);
  const ph = r.resolvePseudo(span, '::placeholder', { viewport: VP });
  assert.equal(f(ph, STYLE_U32.COLOR_B), 1);
  assert.equal(r.resolvePseudo(box, '::placeholder', { viewport: VP }), null);
  const after = r.resolvePseudo(box, '::after', { viewport: VP });
  assert.equal(u(after, STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(f(after, STYLE_U32.WIDTH_V), 10);
});

test('calc() root font-size via :root var and rem/em/percent chains resolve at viewport', () => {
  const r = new StyleResolver();
  const wide = { width: 800, height: 600 };
  const tall = { width: 800, height: 2000 };
  r.setRules([
    { selector: ':root', declarations: { '--ui-scale': '1.5', fontSize: 'calc(clamp(12px,1.6vh,36px)*var(--ui-scale))' } },
    { selector: '.child', declarations: { width: '2rem', minWidth: 'calc(1rem + 2px)', height: 'calc(50% - 10px)', fontSize: '1.5em' } },
    { selector: '.card', declarations: { width: 'calc(2em + 10px)', paddingLeft: 'calc(1rem + 3px)' } },
  ]);
  const html = el('html');
  const child = el('div', { className: 'child' });
  const card = el('section', { className: 'card' });
  append(child, card);
  append(html, child);
  const root = doc([html]);

  const res = r.resolveTree(root, { viewport: wide });
  const hr = styleOf(res, html);
  assert.equal(f(hr, STYLE_U32.FONT_SIZE), 18);
  assert.equal(r.getRootFontSize(html, { viewport: wide }), 18);
  assert.equal(r.getRootFontSize(card, { viewport: wide }), 18);
  const cr = styleOf(res, child);
  assert.equal(f(cr, STYLE_U32.FONT_SIZE), 27);
  assert.equal(u(cr, STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(f(cr, STYLE_U32.WIDTH_V), 36);
  assert.equal(u(cr, STYLE_U32.MIN_W_U), UNIT.PX);
  assert.equal(f(cr, STYLE_U32.MIN_W_V), 20);
  assert.equal(u(cr, STYLE_U32.HEIGHT_U), UNIT.PX);
  assert.equal(f(cr, STYLE_U32.HEIGHT_V), 290);
  const cardR = styleOf(res, card);
  assert.equal(f(cardR, STYLE_U32.WIDTH_V), 64);
  assert.equal(f(cardR, STYLE_U32.PL), 21);

  const resTall = r.resolveTree(root, { viewport: tall });
  assert.equal(f(styleOf(resTall, html), STYLE_U32.FONT_SIZE), 48);
  assert.equal(f(styleOf(resTall, child), STYLE_U32.WIDTH_V), 96);
  assert.equal(r.getRootFontSize(html, { viewport: tall }), 48);

  const r2 = new StyleResolver();
  r2.setRules([{ selector: 'html', declarations: { fontSize: '20px' } }, { selector: 'div', declarations: { width: 'calc(2rem + 10px)', minHeight: 'min(5vh, 2rem)', maxHeight: 'max(1rem, 4px)' } }]);
  const html2 = el('html');
  const div2 = el('div');
  append(html2, div2);
  const res2 = r2.resolveTree(doc([html2]), { viewport: wide });
  const d2 = styleOf(res2, div2);
  assert.equal(f(d2, STYLE_U32.WIDTH_V), 50);
  assert.equal(u(d2, STYLE_U32.MIN_H_U), UNIT.PX);
  assert.equal(f(d2, STYLE_U32.MIN_H_V), 30); // 5vh = 30 < 2rem = 40
  assert.equal(f(d2, STYLE_U32.MAX_H_V), 20); // max(1rem=20, 4px)
});
