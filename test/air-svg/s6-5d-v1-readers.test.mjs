/**
 * M492 (S6-5d): v1 StyleRecord slot readers removed from the four small
 * reader modules.
 *
 * - Source scan: src/air-svg/svg-query.mjs, src/air-svg/svg1-packer.mjs,
 *   src/air-assembly/pseudo-elements.mjs and src/air-web-boot/layout.mjs have
 *   zero `readStyleF32(` / `readStyleU32(` / `readStyleI32(` call sites and do
 *   not import those readers.
 * - Behaviour: representative SVG query / pack / pseudo / layout-feedback
 *   computations run on 128-word StyleRecord v2 rows produced by the real
 *   StyleResolver (and its boot bridge). A legacy 80-word v1 record yields the
 *   documented non-v1 defaults instead of v1 slot reads.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { createSvgResolverBridge } from '../../src/air-web-boot/images.mjs';
import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import {
  formatRecordColor,
  normalizeResolved,
  svgCssWidthPxOf,
  rootEffectiveColor,
  rootEffectiveFill,
  resolvedStyleSignature,
  resolveStyleFor,
  cssWidthFromRaw,
  recordLengthPx,
  isStyleRecord,
  isStyleRecordV2,
} from '../../src/air-svg/svg-query.mjs';
import { packSvg1 } from '../../src/air-svg/svg1-packer.mjs';
import { createPseudoElementsFromLayout } from '../../src/air-assembly/pseudo-elements.mjs';
import {
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
  STYLE_U32,
  POSITION,
  UNIT,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';

const SCOPE_FILES = [
  'src/air-svg/svg-query.mjs',
  'src/air-svg/svg1-packer.mjs',
  'src/air-assembly/pseudo-elements.mjs',
  'src/air-web-boot/layout.mjs',
];

const VIEWPORT = { width: 300, height: 200 };

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function readV2F32(words, index) {
  u32Scratch[0] = words[index] >>> 0;
  return f32Scratch[0];
}

function makeV1Record() {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.COLOR_R, 1);
  writeStyleF32(rec, STYLE_U32.COLOR_G, 0.5);
  writeStyleF32(rec, STYLE_U32.COLOR_B, 0.25);
  writeStyleF32(rec, STYLE_U32.COLOR_A, 1);
  writeStyleF32(rec, STYLE_U32.OPACITY, 0.5);
  writeStyleU32(rec, STYLE_U32.WIDTH_U, UNIT.PX);
  writeStyleF32(rec, STYLE_U32.WIDTH_U + 1, 18);
  return rec;
}

function resolverFixture() {
  const doc = buildDocumentFromHtml(
    '<html><body><div class="badge"></div><svg class="icon" viewBox="0 0 24 24"><path class="paint" d="M0 0h24v24z"/></svg></body></html>',
  );
  const badge = doc.querySelector('div');
  const svg = doc.querySelector('svg');
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.badge',
      declarations: {
        color: 'rgb(200, 100, 50)',
        'font-size': '20px',
        'font-weight': '700',
      },
    },
    { selector: '.badge::before', declarations: { content: '"x"' } },
    {
      selector: '.badge::after',
      declarations: { content: '"y"', display: 'inline-block', color: 'rgb(9, 8, 7)' },
    },
    { selector: '.icon', declarations: { color: 'rgb(10, 20, 30)', width: '44px' } },
    { selector: '.paint', declarations: { fill: '#00ff00' } },
  ]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  return { doc, badge, svg, resolver };
}

test('M492 source scan: the four reader modules have zero v1 readStyle* call sites or imports', () => {
  for (const rel of SCOPE_FILES) {
    const raw = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.equal(raw.includes('\r'), false, `${rel} must use LF line endings`);
    for (const fn of ['readStyleF32', 'readStyleU32', 'readStyleI32']) {
      assert.equal(raw.includes(`${fn}(`), false, `${rel} must not call ${fn}`);
      const importRe = new RegExp(`import\\s*\\{[^}]*\\b${fn}\\b[^}]*\\}\\s*from`);
      assert.equal(importRe.test(raw), false, `${rel} must not import ${fn}`);
    }
    assert.equal(/\bSTYLE_U32\b/.test(raw), false, `${rel} must not reference v1 STYLE_U32 slots`);
  }
});

test('M492 SVG query on real StyleResolver v2 rows: color, opacity, width, root color and signature', () => {
  const { svg, resolver } = resolverFixture();
  const v2Row = resolver.getStyleRecordV2(svg);
  assert.ok(v2Row instanceof Uint32Array, 'StyleResolver emits a 128-word v2 row');
  assert.equal(v2Row.length, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(isStyleRecordV2(v2Row), true);
  assert.equal(isStyleRecord(v2Row), false);

  assert.equal(formatRecordColor(v2Row), 'rgb(10, 20, 30)');
  const normalized = normalizeResolved(v2Row);
  assert.equal(normalized.color, 'rgb(10, 20, 30)');
  assert.equal(normalized.opacity, '1');

  assert.deepEqual(svgCssWidthPxOf(svg, { resolveStyle: resolver, rootFontSize: 16 }), {
    kind: 'px',
    value: 44,
  });
  const bridge = createSvgResolverBridge({
    getResolver: () => resolver,
    getResolveOptions: () => ({ viewport: VIEWPORT }),
  });
  assert.deepEqual(svgCssWidthPxOf(svg, { resolveStyle: bridge, rootFontSize: 16 }), {
    kind: 'px',
    value: 44,
  });
  assert.equal(rootEffectiveColor(svg, { resolveStyle: resolver }), 'rgb(10, 20, 30)');
  assert.match(resolvedStyleSignature(svg, resolver), /color=rgb\(10, 20, 30\)/);
});

test('M492 svg1-packer on real StyleResolver v2 rows matches an equivalent plain style', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><rect width="10" height="10"></rect></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'svg', declarations: { color: 'rgb(10, 20, 30)' } }]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  const fromResolver = packSvg1(svg, { resolveStyle: resolver });
  const fromPlain = packSvg1(svg, { resolveStyle: () => ({ color: 'rgb(10, 20, 30)' }) });
  assert.deepEqual(fromResolver, fromPlain);
});

test('M492 pseudo-elements on real StyleResolver v2 rows: inline display default and inherited typography', () => {
  const { badge, resolver } = resolverFixture();
  const layoutPseudos = new Map([[
    badge,
    new Map([
      ['::before', { x: 0, y: 0, w: 10, h: 10 }],
      ['::after', { x: 0, y: 10, w: 10, h: 10 }],
    ]),
  ]]);
  const descriptors = createPseudoElementsFromLayout({
    root: badge,
    layoutPseudos,
    styleResolver: resolver,
    viewport: VIEWPORT,
  });
  assert.ok(Array.isArray(descriptors) && descriptors.length === 2);
  const before = descriptors.find((d) => d.pseudo === '::before');
  const after = descriptors.find((d) => d.pseudo === '::after');
  assert.ok(before && after);

  const beforeRow = before.styleRecordV2 || before.style;
  assert.equal(beforeRow.length, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(beforeRow[STYLE_V2_WORD.DISPLAY] & 0xffffffff, 3, '::before defaults to display: inline');
  assert.equal(readV2F32(beforeRow, STYLE_V2_WORD.FONT_SIZE_VALUE), 20);
  assert.equal(readV2F32(beforeRow, 106), 700);

  const afterRow = after.styleRecordV2 || after.style;
  assert.equal(afterRow[STYLE_V2_WORD.DISPLAY] & 0xffffffff, 4, '::after keeps authored inline-block');
  assert.equal(readV2F32(afterRow, 93), Math.fround(9 / 255));
  assert.equal(readV2F32(afterRow, 106), 700);

  // Plain hook styles still inherit origin typography and default to inline.
  const plain = createPseudoElementsFromLayout({
    root: badge,
    layoutPseudos,
    styleResolver: resolver,
    viewport: VIEWPORT,
    pseudoHooks: {
      getPseudoStyle: () => ({ content: '"z"' }),
      getPseudoContent: () => '"z"',
    },
  });
  assert.ok(Array.isArray(plain) && plain.length > 0);
  assert.equal(plain[0].style.display, 'inline');
  assert.equal(plain[0].style.fontSize, 20);
  assert.equal(plain[0].style.fontWeight, 700);
});

test('M492 layout feedback reads v2 rows for position and display:none', () => {
  function run(applyStyle) {
    let flushCalls = 0;
    const doc = buildDocumentFromHtml('<html><body></body></html>');
    const node = doc.createElement('div');
    doc.body.appendChild(node);
    applyStyle(node);
    doc.flushDirtyBatch({ notify: false });
    const feedback = createLayoutFeedback({
      doc,
      getViewport: () => ({ width: 200, height: 100, dpr: 1 }),
      flushGeometry: () => { flushCalls += 1; return true; },
    });
    feedback.attach();
    try {
      const rect = feedback.getRect(node);
      return { rect, flushCalls };
    } finally {
      feedback.detach();
    }
  }

  const viewport = { width: 200, height: 100, scrollX: 0, scrollY: 40 };
  function rectWith(applyStyle) {
    const doc = buildDocumentFromHtml('<html><body></body></html>');
    const node = doc.createElement('div');
    doc.body.appendChild(node);
    applyStyle(node);
    doc.flushDirtyBatch({ notify: false });
    const feedback = createLayoutFeedback({ doc, getViewport: () => ({ width: 200, height: 100, dpr: 1 }) });
    feedback.attach();
    try {
      feedback.captureLayoutResult(new Map([[node, { x: 0, y: 0, width: 50, height: 20 }]]), viewport);
      return feedback.getRect(node);
    } finally {
      feedback.detach();
    }
  }

  const fixed = rectWith((n) => { n.styleRecordV2 = encodeStyleRecordV2({ position: 'fixed' }); });
  assert.equal(fixed.y, 0, 'v2 fixed node stays unshifted under scroll');
  const staticRect = rectWith((n) => { n.styleRecordV2 = encodeStyleRecordV2({ position: 'static' }); });
  assert.equal(staticRect.y, -40, 'v2 static node shifts by scroll');

  const hidden = run((n) => { n.styleRecordV2 = encodeStyleRecordV2({ display: 'none' }); });
  assert.equal(hidden.rect, null);
  assert.equal(hidden.flushCalls, 0, 'v2 display:none skips the geometry flush');
  const visible = run((n) => { n.styleRecordV2 = encodeStyleRecordV2({ display: 'block' }); });
  assert.equal(visible.flushCalls, 1, 'v2 visible node runs the geometry flush');
});

test('M492 legacy v1 records yield documented non-v1 defaults, never v1 slot reads', () => {
  const v1 = makeV1Record();
  assert.equal(isStyleRecord(v1), true);
  assert.equal(isStyleRecordV2(v1), false);

  // svg-query defaults: black color, no width, no normalized record.
  assert.equal(formatRecordColor(v1), 'rgb(0, 0, 0)');
  assert.equal(normalizeResolved(v1), null);
  assert.equal(cssWidthFromRaw(v1, 16), null);
  assert.equal(recordLengthPx(v1, STYLE_U32.WIDTH_U, 16), null);
  assert.deepEqual(svgCssWidthPxOf({ nodeType: 1, childNodes: [] }, {
    resolveStyle: () => v1,
    rootFontSize: 16,
  }), { kind: 'none', value: null });

  // svg1-packer: a v1 record contributes no color/opacity props.
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><rect width="10" height="10"></rect></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const fromV1 = packSvg1(svg, { resolveStyle: () => v1 });
  const fromNothing = packSvg1(svg, {});
  assert.deepEqual(fromV1, fromNothing, 'v1 record is not slot-read by packSvg1');

  // pseudo-elements: a v1 pseudo record with no resolver v2 row is dropped.
  const origin = { nodeType: 1, childNodes: [] };
  const layoutPseudos = new Map([[origin, new Map([['::before', { x: 0, y: 0, w: 10, h: 10 }]])]]);
  const resolver = {
    resolveNode: () => v1,
    resolvePseudo: () => v1,
    getPseudoContent: () => null,
  };
  const descriptors = createPseudoElementsFromLayout({ root: origin, layoutPseudos, styleResolver: resolver });
  assert.equal(descriptors, null, 'v1 pseudo record without a v2 row produces no descriptor');

  // layout feedback: a v1 record no longer classifies position (static shift).
  const layoutDoc = buildDocumentFromHtml('<html><body></body></html>');
  const node = layoutDoc.createElement('div');
  layoutDoc.body.appendChild(node);
  node.styleRecord = makeV1Record();
  writeStyleU32(node.styleRecord, STYLE_U32.POSITION, POSITION.FIXED);
  layoutDoc.flushDirtyBatch({ notify: false });
  const feedback = createLayoutFeedback({
    doc: layoutDoc,
    getViewport: () => ({ width: 200, height: 100, dpr: 1 }),
  });
  feedback.attach();
  try {
    feedback.captureLayoutResult(
      new Map([[node, { x: 0, y: 0, width: 50, height: 20 }]]),
      { width: 200, height: 100, scrollX: 0, scrollY: 40 },
    );
    assert.equal(feedback.getRect(node).y, -40, 'v1 record without v2 row uses the static shift');
  } finally {
    feedback.detach();
  }
});

test('M492 r1 P1-1: resolveNode plain-object and Map returns still normalize in resolveStyleFor and public svg-query functions', () => {
  const node = { nodeType: 1, _attrs: new Map(), childNodes: [], style: {} };
  const plainResolver = {
    resolveNode: () => ({ color: '#abcdef', opacity: '0.5', width: '30px', fill: 'red' }),
  };
  const mapResolver = {
    resolveNode: () => new Map([['color', '#abcdef'], ['fill', 'red']]),
  };

  const fromPlain = resolveStyleFor(node, plainResolver);
  assert.equal(fromPlain.fill, 'red');
  assert.equal(fromPlain.color, '#abcdef');
  assert.equal(fromPlain.opacity, '0.5');

  const fromMap = resolveStyleFor(node, mapResolver);
  assert.equal(fromMap.fill, 'red');
  assert.equal(fromMap.color, '#abcdef');

  assert.equal(rootEffectiveColor(node, { resolveStyle: plainResolver }), '#abcdef');
  assert.equal(rootEffectiveFill(node, { resolveStyle: plainResolver }), 'red');
  assert.match(resolvedStyleSignature(node, plainResolver), /color=#abcdef/);
  assert.deepEqual(svgCssWidthPxOf(node, { resolveStyle: plainResolver }), { kind: 'px', value: 30 });
});

test('M492 r1 P1-2: packSvg1 plain-object/Map resolveNode matches base packing; bare v1 records are never slot-read', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><rect width="10" height="10"></rect></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const styleValue = { color: 'rgb(1, 2, 3)', opacity: '0.5' };
  const baseline = packSvg1(svg, { resolveStyle: () => styleValue });
  const fromPlain = packSvg1(svg, { resolveStyle: { resolveNode: () => styleValue } });
  const fromMap = packSvg1(svg, {
    resolveStyle: { resolveNode: () => new Map([['color', 'rgb(1, 2, 3)'], ['opacity', '0.5']]) },
  });
  assert.deepEqual(fromPlain, baseline, 'plain-object resolveNode return packs identically');
  assert.deepEqual(fromMap, baseline, 'Map resolveNode return packs identically');

  // A bare 80-word v1 record has no v2 row and contributes no v1 slot reads.
  const v1 = makeV1Record();
  assert.deepEqual(packSvg1(svg, { resolveStyle: () => v1 }), packSvg1(svg, {}));
  assert.deepEqual(
    packSvg1(svg, { resolveStyle: { resolveNode: () => v1 } }),
    packSvg1(svg, {}),
  );
});
