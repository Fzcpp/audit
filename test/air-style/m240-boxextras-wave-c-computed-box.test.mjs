// M240 BoxExtras Wave C: StyleRecord v2 side-row emission reads the resolver
// computed box side channel (`entry.computedBox`) instead of the legacy
// `boxExtras` snapshot / getBoxExtras record. Covers:
// - computedBox carries every migrated field (objectFit/objectPosition,
//   clipPath, filter, backdropFilter, fontVariantNumeric/fontStyle/
//   whiteSpace/wordBreak/overflowWrap/textStroke/textFillColor, transformOrigin,
//   backgroundClip/animation/transition) and the legacy getBoxExtras record is
//   derived from it (null when irrelevant);
// - buildStyleRecordV2FromResolved / emitStyleRecordV2ForNode emit identical
//   rows from computedBox and resolver.getStyleRecordV2;
// - a snapshot carrying only the legacy `boxExtras` field produces zero side
//   rows (the emitter no longer reads boxExtras.*);
// - default transform-origin from a declared transform still rides the
//   transforms row; background-clip:text rides the backgroundLayers row clip.
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  STYLE_U32,
  AUX_NONE,
  createStyleRecord,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_UNIT,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_BG_CLIP,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_WORD_BREAK,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import { validateBoxExtrasRecord } from '../../src/air-contracts/side-records.mjs';
import {
  buildStyleRecordV2FromResolved,
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';

const VP = { width: 400, height: 300 };

function el(tagName, className, nodeId = 1) {
  return {
    nodeId,
    nodeType: 1,
    tagName,
    parentNode: null,
    childNodes: [],
    textContent: '',
    className,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function doc(children) {
  const root = {
    nodeId: 999,
    nodeType: 9,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) {
    child.parentNode = root;
    root.childNodes.push(child);
  }
  return root;
}

const RICH_DECLS = {
  width: '120px',
  height: '60px',
  'object-fit': 'contain',
  'object-position': '25% 75%',
  'clip-path': 'polygon(0 0, 100% 0, 0 100%)',
  filter: 'blur(2px)',
  'backdrop-filter': 'blur(3px)',
  'font-variant-numeric': 'tabular-nums slashed-zero',
  'font-style': 'italic',
  'white-space': 'break-spaces',
  'word-break': 'keep-all',
  'overflow-wrap': 'anywhere',
  '-webkit-text-stroke': '2px rgb(1, 2, 3)',
  '-webkit-text-fill-color': 'rgb(9, 8, 7)',
  'background-image': 'linear-gradient(rgb(255, 0, 0), rgb(0, 0, 255))',
  'background-clip': 'text',
  'box-shadow': '1px 2px 3px rgb(0, 0, 0)',
  'text-shadow': '1px 1px 2px rgb(255, 0, 0)',
  animation: 'fade 1s',
  transition: 'opacity .2s',
  transform: 'rotate(10deg)',
  'transform-origin': '10px 20px',
};

function setup() {
  const rich = el('DIV', 'rich', 1);
  const plain = el('DIV', 'plain', 2);
  const shifted = el('DIV', 'shifted', 3);
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.rich', declarations: RICH_DECLS },
    { selector: '.plain', declarations: { width: '40px', height: '30px' } },
    { selector: '.shifted', declarations: { transform: 'rotate(10deg)' } },
  ]);
  const root = doc([rich, plain, shifted]);
  const res = resolver.resolveTree(root, { viewport: VP });
  return { resolver, res, rich, plain, shifted };
}

function roundTripped(tables) {
  return decodeSideTablesV2(encodeSideTablesV2(tables));
}

function snapshotFromEntry(resolver, res, node, overrides = {}) {
  const record = res.styles.get(node);
  const entry = resolver._lookupSideEntry(node);
  const handle = (slot) => readStyleU32(record, slot);
  return {
    record,
    computedBox: entry.computedBox,
    gridStyle: resolver.getGridStyle(node),
    tableStyle: resolver.getTableStyle(node),
    flexBasis: resolver.getFlexBasis(node),
    marginAuto: resolver.getMarginAuto(node),
    animationStyle: resolver.getAnimationStyle(node),
    backgroundLayers: resolver.getBackgroundLayers(node),
    styleShadows: resolver.getStyleShadows(node),
    transformRecord: handle(STYLE_U32.TRANSFORM_REF) !== AUX_NONE ? res.sideTables.transforms[handle(STYLE_U32.TRANSFORM_REF)] : null,
    gradient: handle(STYLE_U32.GRAD_REF) !== AUX_NONE ? res.sideTables.gradients[handle(STYLE_U32.GRAD_REF)] : null,
    image: handle(STYLE_U32.BG_IMAGE_RES_ID) !== AUX_NONE ? res.sideTables.images[handle(STYLE_U32.BG_IMAGE_RES_ID)] : null,
    fontFamily: handle(STYLE_U32.FONT_FAMILY_STR_ID) !== AUX_NONE ? res.sideTables.fontFamilies[handle(STYLE_U32.FONT_FAMILY_STR_ID)] : null,
    fontSize: entry.fontSize,
    rootFontSize: entry.rootFontSizeForChildren,
    background: {
      size: entry.effective.get('background-size') ?? null,
      position: entry.effective.get('background-position') ?? null,
      repeat: entry.effective.get('background-repeat') ?? null,
      clip: entry.effective.get('background-clip') ?? null,
      origin: entry.effective.get('background-origin') ?? null,
      attachment: entry.effective.get('background-attachment') ?? null,
    },
    textOverflow: entry.effective.get('text-overflow'),
    verticalAlign: entry.effective.get('vertical-align'),
    ...overrides,
  };
}

function minimalSnapshot(overrides) {
  return {
    record: createStyleRecord(),
    computedBox: null,
    gridStyle: null,
    tableStyle: null,
    flexBasis: null,
    marginAuto: null,
    animationStyle: null,
    backgroundLayers: null,
    styleShadows: null,
    transformRecord: null,
    gradient: null,
    image: null,
    fontFamily: null,
    fontSize: 16,
    rootFontSize: 16,
    background: null,
    ...overrides,
  };
}

test('M240 computedBox carries every migrated box field and legacy getBoxExtras derives from it', () => {
  const { resolver, rich, plain, shifted } = setup();
  const entry = resolver._lookupSideEntry(rich);
  const box = entry.computedBox;
  assert.equal(box.relevant, true);
  assert.equal(box.objectFit, 'contain');
  assert.equal(box.objectPosition, '25% 75%');
  assert.equal(box.clipPath.type, 'polygon');
  assert.deepEqual(box.filter, [{ type: 'blur', value: 2 }]);
  assert.deepEqual(box.backdropFilter, [{ type: 'blur', value: 3 }]);
  assert.deepEqual(box.fontVariantNumeric, ['tabular-nums', 'slashed-zero']);
  assert.equal(box.fontStyle, 'italic');
  assert.equal(box.whiteSpace, 'break-spaces');
  assert.equal(box.wordBreak, 'keep-all');
  assert.equal(box.overflowWrap, 'anywhere');
  assert.equal(box.animation, 'fade 1s');
  assert.equal(box.transition, 'opacity .2s');
  assert.equal(box.backgroundClip, 'text');
  assert.ok(Array.isArray(box.textFillColor) && box.textFillColor.length === 4);
  assert.deepEqual(box.transformOrigin, { x: '10px', y: '20px', z: null });
  assert.equal(box.textStroke.width, 2);
  // The legacy record mirrors computedBox 1:1 and still strict-validates.
  const extras = resolver.getBoxExtras(rich);
  assert.deepEqual(extras, entry.boxExtras);
  assert.equal(extras.objectFit, box.objectFit);
  assert.equal(extras.objectPosition, box.objectPosition);
  assert.deepEqual(extras.clipPath, box.clipPath);
  assert.deepEqual(extras.filter, box.filter);
  assert.deepEqual(extras.backdropFilter, box.backdropFilter);
  assert.deepEqual(extras.fontVariantNumeric, box.fontVariantNumeric);
  assert.equal(extras.fontStyle, box.fontStyle);
  assert.equal(extras.whiteSpace, box.whiteSpace);
  assert.equal(extras.wordBreak, box.wordBreak);
  assert.equal(extras.overflowWrap, box.overflowWrap);
  assert.equal(extras.animation, box.animation);
  assert.equal(extras.transition, box.transition);
  assert.equal(extras.backgroundClip, box.backgroundClip);
  assert.deepEqual(extras.textFillColor, box.textFillColor);
  assert.deepEqual(extras.transformOrigin, box.transformOrigin);
  assert.deepEqual(extras.textStroke, box.textStroke);
  assert.deepEqual(validateBoxExtrasRecord(extras, { strict: true }), { ok: true, errors: [] });
  // Irrelevant entries stay default and getBoxExtras stays null.
  const plainBox = resolver._lookupSideEntry(plain).computedBox;
  assert.equal(plainBox.relevant, false);
  assert.equal(plainBox.objectFit, 'fill');
  assert.equal(plainBox.clipPath, null);
  assert.equal(plainBox.transformOrigin, null);
  assert.equal(resolver.getBoxExtras(plain), null);
  // A declared transform exposes the CSS default center origin without a longhand.
  assert.deepEqual(resolver._lookupSideEntry(shifted).computedBox.transformOrigin, { x: '50%', y: '50%', z: null });
});

test('M240 emitter reads computedBox and matches resolver.getStyleRecordV2 row by row', () => {
  const { resolver, res, rich } = setup();
  const words = resolver.getStyleRecordV2(rich);
  assert.ok(words instanceof Uint32Array, 'resolver emitted v2 words');
  const entry = resolver._lookupSideEntry(rich);
  const directContext = createStyleRecordV2EmitContext();
  const direct = buildStyleRecordV2FromResolved(snapshotFromEntry(resolver, res, rich), directContext);
  const bridgeContext = createStyleRecordV2EmitContext();
  const bridge = emitStyleRecordV2ForNode(resolver, rich, { context: bridgeContext });
  assert.deepEqual(direct, words, 'buildStyleRecordV2FromResolved(computedBox snapshot) equals resolver words');
  assert.deepEqual(bridge, words, 'emitStyleRecordV2ForNode equals resolver words');
  const decodedDirect = decodeStyleRecordV2Fields(direct, roundTripped(directContext.tables));
  const decodedBridge = decodeStyleRecordV2Fields(bridge, roundTripped(bridgeContext.tables));
  const decodedWords = decodeStyleRecordV2Fields(words, roundTripped(resolver.getStyleRecordV2SideTables()));
  assert.deepEqual(decodedDirect, decodedWords, 'direct emission decodes identically to resolver rows');
  assert.deepEqual(decodedBridge, decodedWords, 'bridge emission decodes identically to resolver rows');
  assert.equal(JSON.stringify(snapshotFromEntry(resolver, res, rich)).includes('"boxExtras"'), false, 'snapshot carries no boxExtras field');

  const decoded = decodedWords;
  assert.equal(decoded.side.clipShape.kind, SIDE_V2_CLIP_KIND.polygon);
  assert.equal(decoded.side.filters, undefined); // decoded key is `filter` (singular)
  assert.equal(decoded.side.filter.steps[0].value, 2);
  assert.equal(decoded.side.backdropFilter.steps[0].value, 3);
  assert.equal(decoded.side.transform.originX.value, 10);
  assert.equal(decoded.side.transform.originX.unit, STYLE_V2_UNIT.px);
  assert.equal(decoded.side.transform.originY.value, 20);
  assert.equal(decoded.side.transform.originY.unit, STYLE_V2_UNIT.px);
  assert.equal(decoded.side.images.objectFit, SIDE_V2_OBJECT_FIT.contain);
  assert.equal(decoded.side.images.objectPositionX.value, 25);
  assert.equal(decoded.side.images.objectPositionX.unit, STYLE_V2_UNIT.percent);
  assert.equal(decoded.side.images.objectPositionY.value, 75);
  assert.equal(decoded.side.textExtras.fontStyle, SIDE_V2_FONT_STYLE.italic);
  assert.equal(decoded.side.textExtras.whiteSpace, STYLE_V2_ENUM.whiteSpace['break-spaces']);
  assert.equal(decoded.side.textExtras.wordBreak, SIDE_V2_WORD_BREAK.keepAll);
  assert.equal(decoded.side.textExtras.overflowWrap, SIDE_V2_OVERFLOW_WRAP.anywhere);
  assert.equal(decoded.side.textExtras.hasTextStroke, true);
  assert.equal(decoded.side.textExtras.textStrokeWidth, 2);
  assert.equal(decoded.side.textExtras.hasTextFillColor, true);
  assert.equal(decoded.side.shadow.target, 3, 'combined box+text shadow row');
  const bgLayer = decoded.side.backgroundLayers.layers[0];
  assert.equal(bgLayer.clip, SIDE_V2_BG_CLIP.text, 'background-clip:text rides the per-layer clip code');
  assert.ok(decoded.side.animations.entries.length >= 2, 'animation + transition entries');
  // computedBox is the sole source for the emitted clipShapes row.
  assert.deepEqual(entry.computedBox.clipPath, extrasClip(resolver.getBoxExtras(rich)));
  assert.equal(decoded.sideRefs[SIDE_TABLE_REF_WORD.clipShapes] !== 0, true);
});

function extrasClip(extras) {
  return extras ? extras.clipPath : null;
}

test('M240 emitter ignores a legacy boxExtras snapshot: rows require computedBox', () => {
  const computedBox = {
    relevant: true,
    objectFit: 'cover',
    objectPosition: '25% 75%',
    clipPath: {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [
        { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } },
        { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 0, unit: 'px' } },
        { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 100, unit: '%' } },
      ],
    },
    filter: [{ type: 'blur', value: 2 }],
    backdropFilter: [{ type: 'blur', value: 3 }],
    fontVariantNumeric: ['tabular-nums'],
    fontStyle: 'italic',
    whiteSpace: 'nowrap',
    wordBreak: 'break-all',
    overflowWrap: 'anywhere',
    animation: null,
    transition: null,
    backgroundClip: null,
    textFillColor: [0.1, 0.2, 0.3, 1],
    transformOrigin: { x: '50%', y: '50%', z: null },
    textStroke: { width: 1, color: { r: 0, g: 0, b: 0, a: 1 } },
  };
  const ctxComputed = createStyleRecordV2EmitContext({ viewport: VP });
  const withComputed = buildStyleRecordV2FromResolved(minimalSnapshot({ computedBox }), ctxComputed);
  const decodedComputed = decodeStyleRecordV2Fields(withComputed, roundTripped(ctxComputed.tables));
  assert.equal(decodedComputed.side.clipShape.kind, SIDE_V2_CLIP_KIND.polygon);
  assert.equal(decodedComputed.side.filter.steps[0].value, 2);
  assert.equal(decodedComputed.side.backdropFilter.steps[0].value, 3);
  assert.equal(decodedComputed.side.transform.originX.value, 50);
  assert.equal(decodedComputed.side.transform.originX.unit, STYLE_V2_UNIT.percent);
  assert.equal(decodedComputed.side.images.objectFit, SIDE_V2_OBJECT_FIT.cover);
  assert.equal(decodedComputed.side.textExtras.fontStyle, SIDE_V2_FONT_STYLE.italic);
  assert.equal(decodedComputed.side.textExtras.whiteSpace, STYLE_V2_ENUM.whiteSpace.nowrap);
  assert.equal(decodedComputed.side.textExtras.wordBreak, SIDE_V2_WORD_BREAK.breakAll);
  assert.equal(decodedComputed.side.textExtras.overflowWrap, SIDE_V2_OVERFLOW_WRAP.anywhere);
  assert.equal(decodedComputed.side.textExtras.hasTextStroke, true);

  // Same shape, but the box data arrives through the legacy `boxExtras` snapshot field only.
  const legacyBoxExtras = {
    objectFit: 'cover',
    objectPosition: '25% 75%',
    clipPath: computedBox.clipPath,
    filter: computedBox.filter,
    backdropFilter: computedBox.backdropFilter,
    fontVariantNumeric: ['tabular-nums'],
    fontStyle: 'italic',
    whiteSpace: 'nowrap',
    wordBreak: 'break-all',
    overflowWrap: 'anywhere',
    animation: null,
    transition: null,
    backgroundClip: null,
    textFillColor: computedBox.textFillColor,
    transformOrigin: computedBox.transformOrigin,
    textStroke: computedBox.textStroke,
  };
  const ctxLegacy = createStyleRecordV2EmitContext({ viewport: VP });
  const withLegacy = buildStyleRecordV2FromResolved(minimalSnapshot({ boxExtras: legacyBoxExtras }), ctxLegacy);
  const decodedLegacy = decodeStyleRecordV2Fields(withLegacy, roundTripped(ctxLegacy.tables));
  assert.deepEqual(decodedLegacy.sideRefs, Object.fromEntries(SIDE_TABLE_KIND.map((kind) => [kind, 0])));
  assert.equal(decodedLegacy.side.clipShape, null, 'legacy boxExtras snapshot does not feed clipShapes');
  assert.equal(decodedLegacy.side.filter, null, 'legacy boxExtras snapshot does not feed filters');
  assert.equal(decodedLegacy.side.backdropFilter, null, 'legacy boxExtras snapshot does not feed backdropFilters');
  assert.equal(decodedLegacy.side.transform, null, 'legacy boxExtras snapshot does not feed transforms');
  assert.equal(decodedLegacy.side.images, null, 'legacy boxExtras snapshot does not feed images');
  assert.equal(decodedLegacy.side.textExtras, null, 'legacy boxExtras snapshot does not feed textExtras');
  assert.equal(decodedLegacy.side.shadow, null);
  assert.equal(decodedLegacy.side.backgroundLayers, null);
  assert.equal(decodedLegacy.side.animations, null);

  // relevant:false computedBox also produces no rows.
  const ctxIrrelevant = createStyleRecordV2EmitContext({ viewport: VP });
  const irrelevant = buildStyleRecordV2FromResolved(minimalSnapshot({
    computedBox: { ...computedBox, relevant: false, clipPath: null, filter: [], backdropFilter: [] },
  }), ctxIrrelevant);
  const decodedIrrelevant = decodeStyleRecordV2Fields(irrelevant, roundTripped(ctxIrrelevant.tables));
  assert.equal(decodedIrrelevant.side.clipShape, null);
  assert.equal(decodedIrrelevant.side.filter, null);
  assert.equal(decodedIrrelevant.side.backdropFilter, null);
  assert.equal(decodedIrrelevant.side.images, null);
  assert.equal(decodedIrrelevant.side.textExtras, null);
  assert.equal(decodedIrrelevant.side.transform, null);
});

test('M240 default transform origin and typed text extras stay byte-identical to the legacy derivation', () => {
  const { resolver, res, shifted, plain } = setup();
  const shiftedWords = resolver.getStyleRecordV2(shifted);
  const decoded = decodeStyleRecordV2Fields(shiftedWords, roundTripped(resolver.getStyleRecordV2SideTables()));
  assert.equal(decoded.side.transform.originX.value, 50);
  assert.equal(decoded.side.transform.originX.unit, STYLE_V2_UNIT.percent);
  assert.equal(decoded.side.transform.originY.value, 50);
  assert.equal(decoded.side.transform.originY.unit, STYLE_V2_UNIT.percent);
  // A declared transform makes the box channel relevant (old boxExtras non-null),
  // so the textExtras row carries the default typography values.
  assert.ok(decoded.side.textExtras, 'declared transform keeps the default textExtras row (legacy boxExtras parity)');
  assert.equal(decoded.side.textExtras.fontStyle, SIDE_V2_FONT_STYLE.normal);
  assert.equal(decoded.side.textExtras.fontFamilyId, 0);
  const ctxDirect = createStyleRecordV2EmitContext();
  const direct = buildStyleRecordV2FromResolved(snapshotFromEntry(resolver, res, shifted), ctxDirect);
  const ctxBridge = createStyleRecordV2EmitContext();
  const viaBridge = emitStyleRecordV2ForNode(resolver, shifted, { context: ctxBridge });
  assert.deepEqual(direct, viaBridge, 'direct and bridge emission agree on fresh contexts');
  const directDecoded = decodeStyleRecordV2Fields(direct, roundTripped(ctxDirect.tables));
  assert.deepEqual(directDecoded.side, decoded.side, 'fresh-context emission decodes to the resolver side rows');
  assert.deepEqual(directDecoded.enums, decoded.enums, 'fresh-context emission matches resolver words');
  assert.deepEqual(directDecoded.lengths, decoded.lengths);
  assert.deepEqual(directDecoded.paint, decoded.paint);
  // A node without any box-extras declaration emits no textExtras row.
  const plainWords = resolver.getStyleRecordV2(plain);
  const decodedPlain = decodeStyleRecordV2Fields(plainWords, roundTripped(resolver.getStyleRecordV2SideTables()));
  assert.equal(decodedPlain.side.textExtras, null, 'irrelevant box channel and no fontFamily -> no textExtras row');
  assert.equal(resolver.getBoxExtras(plain), null);
});
