/**
 * M6 StyleRecord v2 representability closure.
 *
 * Pins the three documented rev-0 gaps from docs/09 §0.3 plus the four paint
 * enum words flagged by the M8 survey:
 *   - background <position> 3/4-value percentage / linear-calc offsets emit
 *     axis kind 3 (edge+offset) with `percent` or `linear` length units;
 *   - percentage min()/max()/clamp() that stay affine over the non-negative
 *     percent base (pure-percentage branches, shared-slope branches) emit as
 *     `percent` or `linear` lengths in every side-row length site;
 *   - percentage border-spacing is not a CSS length (CSS Tables 3 §3.5.2.1
 *     allows `<length [0,∞]>{1,2}` only; v1 parser rejects `%` at cascade
 *     time and the rev-0 tableStyles contract bans percent/linear units), so
 *     valid calc() border-spacing emits while synthetic percentage snapshots
 *     stay fail-closed;
 *   - paint enum words 86/87/88/107 carry the frozen legacy enum codes.
 * Genuinely piecewise percentage math (min(10%, 20px), clamp(10%, 20px, 80%))
 * stays fail-closed: `styleRecordV2 === null` + recorded error, v1 untouched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  BORDER_STYLE,
  POINTER_EVENTS,
  STYLE_STRIDE_U32,
  STYLE_U32,
  TEXT_TRANSFORM,
  VISIBILITY,
  createStyleRecord,
  readStyleU32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_RESERVED_WORDS,
  STYLE_V2_REV1_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_V2_AXIS_KIND,
  SIDE_V2_FLEX_BASIS_KIND,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_UNIT,
  decodeSideTablesV2,
  encodeSideTablesV2,
  validateSideRow,
} from '../../src/air-contracts/style-side-tables.mjs';
import {
  STYLE_V2_PAINT_WORD,
  buildStyleRecordV2FromResolved,
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { parseBorderSpacing } from '../../src/air-style/table-style.mjs';
import {
  decomposeAffinePercentCalc,
  evaluateCalc,
} from '../../src/air-style/values.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function roundTripped(tables) {
  return decodeSideTablesV2(encodeSideTablesV2(tables));
}

function decodeNode(resolver, node, tables) {
  const words = resolver.getStyleRecordV2(node);
  assert.ok(words instanceof Uint32Array, 'v2 words emitted');
  return decodeStyleRecordV2Fields(words, tables || roundTripped(resolver.getStyleRecordV2SideTables()));
}

function baseSnapshot(overrides) {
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

test('decomposeAffinePercentCalc folds plain calc and affine min/max/clamp exactly', () => {
  const ctx = { parentFontSize: 16, rootFontSize: 16, viewport: VP };
  const accepted = [
    ['calc(50% - 10px)', { pct: 50, px: -10 }],
    ['calc(10% + 2px)', { pct: 10, px: 2 }],
    ['calc(10% + 0px)', { pct: 10, px: 0 }],
    ['calc(-10% + 5px)', { pct: -10, px: 5 }],
    ['calc(10% / 2)', { pct: 5, px: 0 }],
    ['calc(2 * 10% + 4px)', { pct: 20, px: 4 }],
    ['min(20%, 50%)', { pct: 20, px: 0 }],
    ['max(10%, 20%, 30%)', { pct: 30, px: 0 }],
    ['clamp(10%, 20%, 30%)', { pct: 20, px: 0 }],
    ['clamp(30%, 20%, 10%)', { pct: 30, px: 0 }],
    ['min(10% + 5px, 10% + 20px)', { pct: 10, px: 5 }],
    ['max(10% - 4px, 10% - 9px)', { pct: 10, px: -4 }],
    ['min(calc(10% + 2px), calc(10% + 5px))', { pct: 10, px: 2 }],
    ['calc(50% + min(2px, 5px))', { pct: 50, px: 2 }],
    ['clamp(10% + 5px, 10% + 8px, 10% + 20px)', { pct: 10, px: 8 }],
    ['10%', { pct: 10, px: 0 }],
  ];
  for (const [expression, expected] of accepted) {
    const got = decomposeAffinePercentCalc(expression, ctx);
    assert.deepEqual(got, expected, `${expression} decomposes`);
    // The decomposition agrees with the canonical evaluator at several bases.
    for (const base of [0, 1, 37, 100, 250.5, 1000000]) {
      const expectedPx = (expected.pct * base) / 100 + expected.px;
      const evaluated = evaluateCalc(expression, { ...ctx, percentBase: base });
      assert.ok(evaluated && evaluated.unit === 'px', `${expression} evaluates at ${base}`);
      assert.ok(
        Math.abs(evaluated.value - expectedPx) <= 1e-9 * Math.max(1, Math.abs(expectedPx)),
        `${expression} matches evaluateCalc at percentBase ${base}: ${evaluated.value} vs ${expectedPx}`,
      );
    }
  }

  const rejected = [
    'min(10%, 20px)',
    'max(50%, 200px)',
    'clamp(10%, 20px, 80%)',
    'min(10% + 2px, 20% + 1px)',
    'calc(50% + clamp(10%, 20px, 30%))',
    'calc(env(safe-area-inset-top) + 10%)',
    'calc(10% + )',
    'calc(10% * 20%)',
    'calc(10% / 0)',
    'min(10%, 2)',
    'calc(1e308% * 1e308)',
  ];
  for (const expression of rejected) {
    assert.equal(decomposeAffinePercentCalc(expression, ctx), null, `${expression} stays non-affine/invalid`);
  }
  assert.equal(decomposeAffinePercentCalc(null, ctx), null);
  assert.equal(decomposeAffinePercentCalc(42, ctx), null);
  const hostile = new Proxy({}, {
    get() { throw new Error('hostile'); },
  });
  assert.deepEqual(
    decomposeAffinePercentCalc('calc(10% + 2px)', hostile),
    { pct: 10, px: 2 },
    'hostile ctx never throws and falls back to zero-viewport defaults like evaluateCalc',
  );
  assert.deepEqual(evaluateCalc('calc(10% + 2px)', hostile), { value: 2, unit: 'px' });
});

test('background-position 3/4-value percentage and linear offsets emit edge+offset axes', () => {
  const rules = [
    {
      selector: '.bgedge3',
      declarations: {
        'background-image': 'url(a.png)',
        'background-position': 'right 10% bottom',
        width: '10px',
      },
    },
    {
      selector: '.bgedge4',
      declarations: {
        'background-image': 'url(a.png)',
        'background-position': 'left 25% top calc(10% + 2px)',
        width: '10px',
      },
    },
    {
      selector: '.bgedgepctcalc',
      declarations: {
        'background-image': 'url(a.png)',
        'background-position': 'right min(20%, 50%) bottom',
        width: '10px',
      },
    },
    {
      selector: '.bgedgepx',
      declarations: {
        'background-image': 'url(a.png)',
        'background-position': 'right 10px bottom',
        width: '10px',
      },
    },
    {
      selector: '.bgcalcpct',
      declarations: {
        'background-image': 'url(a.png)',
        'background-position': 'calc(10% + 2px) 20%',
        width: '10px',
      },
    },
  ];
  const nodes = {
    edge3: el('div', { className: 'bgedge3' }),
    edge4: el('div', { className: 'bgedge4' }),
    edgePctCalc: el('div', { className: 'bgedgepctcalc' }),
    edgePx: el('div', { className: 'bgedgepx' }),
    calcPct: el('div', { className: 'bgcalcpct' }),
  };
  const root = doc(Object.values(nodes));
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const tables = roundTripped(res.sideTablesV2);

  // v1 record bytes stay identical to a resolver that never ran v2 emission.
  const control = new StyleResolver();
  control.setRules(rules);
  const controlRes = control.resolveTree(doc(Object.values(nodes).map((n) => el('div', { className: n.className }))), { viewport: VP });
  const controlNodes = Array.from(controlRes.styles.keys());
  for (const node of Object.values(nodes)) {
    assert.ok(res.styles.get(node), `${node.className}: v1 resolved`);
    assert.equal(res.styles.get(node).u32.length, STYLE_STRIDE_U32);
    const controlNode = controlNodes.find((n) => n.className === node.className);
    assert.deepEqual(
      Array.from(res.styles.get(node).u32),
      Array.from(controlRes.styles.get(controlNode).u32),
      `${node.className}: v1 record bytes untouched`,
    );
  }

  for (const node of Object.values(nodes)) {
    assert.equal(resolver.getStyleRecordV2Error(node), null, `${node.className}: no emitter error`);
  }

  const edge3 = decodeNode(resolver, nodes.edge3, tables);
  assert.deepEqual(edge3.side.backgroundLayers.layers[0].positionX, {
    kind: SIDE_V2_AXIS_KIND.edgeOffset,
    keyword: SIDE_V2_POSITION_KEYWORD.right,
    unit: SIDE_V2_UNIT.percent,
    value: 10,
  }, 'right 10% is edge+offset percent');
  assert.deepEqual(edge3.side.backgroundLayers.layers[0].positionY, {
    kind: 1,
    keyword: SIDE_V2_POSITION_KEYWORD.bottom,
    unit: 0,
    value: 0,
  }, 'bottom stays a keyword axis');

  const edge4 = decodeNode(resolver, nodes.edge4, tables);
  assert.deepEqual(edge4.side.backgroundLayers.layers[0].positionX, {
    kind: SIDE_V2_AXIS_KIND.edgeOffset,
    keyword: SIDE_V2_POSITION_KEYWORD.left,
    unit: SIDE_V2_UNIT.percent,
    value: 25,
  });
  assert.deepEqual(edge4.side.backgroundLayers.layers[0].positionY, {
    kind: SIDE_V2_AXIS_KIND.edgeOffset,
    keyword: SIDE_V2_POSITION_KEYWORD.top,
    unit: SIDE_V2_UNIT.linear,
    value: 10,
    pxTerm: 2,
  }, 'top calc(10% + 2px) is a linear edge+offset');

  const edgePctCalc = decodeNode(resolver, nodes.edgePctCalc, tables);
  assert.deepEqual(edgePctCalc.side.backgroundLayers.layers[0].positionX, {
    kind: SIDE_V2_AXIS_KIND.edgeOffset,
    keyword: SIDE_V2_POSITION_KEYWORD.right,
    unit: SIDE_V2_UNIT.percent,
    value: 20,
  }, 'min(20%, 50%) edge offset folds to 20%');

  const edgePx = decodeNode(resolver, nodes.edgePx, tables);
  assert.deepEqual(edgePx.side.backgroundLayers.layers[0].positionX, {
    kind: SIDE_V2_AXIS_KIND.edgeOffset,
    keyword: SIDE_V2_POSITION_KEYWORD.right,
    unit: SIDE_V2_UNIT.px,
    value: 10,
  }, 'px edge offsets unchanged');

  const calcPct = decodeNode(resolver, nodes.calcPct, tables);
  assert.deepEqual(calcPct.side.backgroundLayers.layers[0].positionX, {
    kind: 2,
    keyword: 0,
    unit: SIDE_V2_UNIT.linear,
    value: 10,
    pxTerm: 2,
  }, 'bare calc(10% + 2px) axis carries a linear length');
  assert.deepEqual(calcPct.side.backgroundLayers.layers[0].positionY, {
    kind: 2,
    keyword: 0,
    unit: SIDE_V2_UNIT.percent,
    value: 20,
  });

  // Strict schema validation accepts every emitted row, and standalone emission agrees.
  for (const node of Object.values(nodes)) {
    const row = decodeNode(resolver, node, tables).side.backgroundLayers;
    assert.equal(validateSideRow('backgroundLayers', row), true, `${node.className}: strict side-row validation`);
    const standaloneContext = createStyleRecordV2EmitContext({ viewport: VP });
    const standalone = emitStyleRecordV2ForNode(resolver, node, { viewport: VP, context: standaloneContext });
    const standaloneDecoded = decodeStyleRecordV2Fields(standalone, roundTripped(standaloneContext.tables));
    assert.deepEqual(standaloneDecoded.side.backgroundLayers, row, `${node.className}: standalone agrees`);
  }
});

test('object-position 3/4-value and single-token positions emit via <position> rules', () => {
  const ctx = createStyleRecordV2EmitContext({ viewport: VP });
  const emit = (objectPosition) => {
    const words = buildStyleRecordV2FromResolved(baseSnapshot({
      computedBox: { objectFit: 'cover', objectPosition },
    }), ctx);
    return decodeStyleRecordV2Fields(words, ctx.tables).side.images;
  };

  const threeValue = emit('right 10% bottom');
  assert.deepEqual(threeValue.objectPositionX, {
    kind: SIDE_V2_AXIS_KIND.edgeOffset,
    keyword: SIDE_V2_POSITION_KEYWORD.right,
    unit: SIDE_V2_UNIT.percent,
    value: 10,
  });
  assert.deepEqual(threeValue.objectPositionY, {
    kind: 1,
    keyword: SIDE_V2_POSITION_KEYWORD.bottom,
    unit: 0,
    value: 0,
  });

  const fourValue = emit('left 25% top calc(10% + 2px)');
  assert.deepEqual(fourValue.objectPositionX, {
    kind: SIDE_V2_AXIS_KIND.edgeOffset,
    keyword: SIDE_V2_POSITION_KEYWORD.left,
    unit: SIDE_V2_UNIT.percent,
    value: 25,
  });
  assert.deepEqual(fourValue.objectPositionY, {
    kind: SIDE_V2_AXIS_KIND.edgeOffset,
    keyword: SIDE_V2_POSITION_KEYWORD.top,
    unit: SIDE_V2_UNIT.linear,
    value: 10,
    pxTerm: 2,
  });

  const single = emit('top');
  assert.deepEqual(single.objectPositionX, {
    kind: 1,
    keyword: SIDE_V2_POSITION_KEYWORD.center,
    unit: 0,
    value: 0,
  }, 'single vertical keyword centers x');
  assert.deepEqual(single.objectPositionY, {
    kind: 1,
    keyword: SIDE_V2_POSITION_KEYWORD.top,
    unit: 0,
    value: 0,
  });

  assert.throws(
    () => emit('right 10% left 20%'),
    /duplicate horizontal position/,
    'conflicting axes fail closed',
  );
  assert.throws(
    () => emit('right 10% bottom 20% 30%'),
    /position has 5 tokens/,
    'five-value positions fail closed',
  );
});

test('affine-in-percent min/max/clamp emit across side-row length sites', () => {
  const rules = [
    { selector: '.clipclamp', declarations: { 'clip-path': 'inset(clamp(10%, 20%, 30%))', width: '10px' } },
    { selector: '.clipslope', declarations: { 'clip-path': 'inset(min(10% + 2px, 10% + 5px))', width: '10px' } },
    {
      selector: '.gridmin',
      declarations: { display: 'grid', 'grid-template-columns': 'min(20%, 50%) 1fr', width: '10px' },
    },
    { selector: '.originclamp', declarations: { 'transform-origin': 'clamp(10%, 20%, 30%) 25%', width: '10px' } },
    {
      selector: '.bgsizemin',
      declarations: { 'background-image': 'url(a.png)', 'background-size': 'min(20%, 50%)', width: '10px' },
    },
    {
      selector: '.gradclamp',
      declarations: { 'background-image': 'linear-gradient(red clamp(10%, 20%, 30%), blue)', width: '10px' },
    },
  ];
  const nodes = {
    clipClamp: el('div', { className: 'clipclamp' }),
    clipSlope: el('div', { className: 'clipslope' }),
    gridMin: el('div', { className: 'gridmin' }),
    originClamp: el('div', { className: 'originclamp' }),
    bgSizeMin: el('div', { className: 'bgsizemin' }),
    gradClamp: el('div', { className: 'gradclamp' }),
  };
  const root = doc(Object.values(nodes));
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const tables = roundTripped(res.sideTablesV2);

  const control = new StyleResolver();
  control.setRules(rules);
  const controlRes = control.resolveTree(doc(Object.values(nodes).map((n) => el('div', { className: n.className }))), { viewport: VP });
  const controlByClass = new Map(Array.from(controlRes.styles.keys()).map((n) => [n.className, n]));
  for (const node of Object.values(nodes)) {
    assert.equal(resolver.getStyleRecordV2Error(node), null, `${node.className}: emits`);
    assert.deepEqual(
      Array.from(res.styles.get(node).u32),
      Array.from(controlRes.styles.get(controlByClass.get(node.className)).u32),
      `${node.className}: v1 record bytes untouched`,
    );
  }

  const clipClamp = decodeNode(resolver, nodes.clipClamp, tables).side.clipShape;
  for (const field of ['insetTop', 'insetRight', 'insetBottom', 'insetLeft']) {
    assert.deepEqual(clipClamp[field], { value: 20, unit: SIDE_V2_UNIT.percent }, `clamp(10%, 20%, 30%) -> 20% (${field})`);
  }

  const clipSlope = decodeNode(resolver, nodes.clipSlope, tables).side.clipShape;
  for (const field of ['insetTop', 'insetRight', 'insetBottom', 'insetLeft']) {
    assert.deepEqual(
      clipSlope[field],
      { value: 10, unit: SIDE_V2_UNIT.linear, pxTerm: 2 },
      `shared-slope min(fold) -> linear 10% + 2px (${field})`,
    );
  }

  const gridMin = decodeNode(resolver, nodes.gridMin, tables).side.gridTracks;
  assert.equal(gridMin.tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(gridMin.tracks[0].unit, SIDE_V2_UNIT.percent);
  assert.equal(gridMin.tracks[0].value, 20);
  assert.equal(gridMin.tracks[1].kind, SIDE_V2_GRID_TRACK_KIND.fr);
  assert.equal(gridMin.tracks[1].value, 1);

  const originClamp = decodeNode(resolver, nodes.originClamp, tables).side.transform;
  assert.deepEqual(originClamp.originX, { value: 20, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(originClamp.originY, { value: 25, unit: SIDE_V2_UNIT.percent });

  const bgSize = decodeNode(resolver, nodes.bgSizeMin, tables).side.backgroundLayers;
  assert.deepEqual(bgSize.layers[0].sizeX, { value: 20, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(bgSize.layers[0].sizeY, { value: 0, unit: SIDE_V2_UNIT.autoKeyword });

  const grad = decodeNode(resolver, nodes.gradClamp, tables).side.backgroundLayers;
  const gradRow = tables.gradients[grad.layers[0].gradientRef - 1];
  assert.deepEqual(gradRow.stops[0].offset, { value: 20, unit: SIDE_V2_UNIT.percent });
  assert.equal(validateSideRow('gradients', gradRow), true, 'gradient row validates');
  assert.equal(validateSideRow('gridTracks', gridMin), true, 'grid track row validates');

  // flex-basis: direct snapshot calc() expressions use the same affine fold.
  const ctx = createStyleRecordV2EmitContext({ viewport: VP });
  const flexClamp = decodeStyleRecordV2Fields(buildStyleRecordV2FromResolved(baseSnapshot({
    flexBasis: { unit: 'calc', expression: 'clamp(10%, 20%, 30%)' },
  }), ctx), ctx.tables);
  assert.deepEqual(flexClamp.lengths.flexBasis, { unit: STYLE_V2_UNIT.percent, value: 20 });
  assert.equal(flexClamp.side.textExtras, null, 'pure percentage clamp stays in the flex-basis record word');

  const flexSlope = decodeStyleRecordV2Fields(buildStyleRecordV2FromResolved(baseSnapshot({
    flexBasis: { unit: 'calc', expression: 'min(10% + 2px, 10% + 5px)' },
  }), ctx), ctx.tables);
  assert.equal(flexSlope.lengths.flexBasis.unit, STYLE_V2_UNIT.autoNone, 'linear flex-basis leaves the record word unset');
  assert.equal(flexSlope.side.textExtras.flexBasisKind, SIDE_V2_FLEX_BASIS_KIND.linear);
  assert.equal(flexSlope.side.textExtras.flexBasisValue, 10);
  assert.equal(flexSlope.side.textExtras.flexBasisPxTerm, 2);
});

test('genuinely piecewise percentage math stays fail-closed with v1 intact', () => {
  const rules = [
    { selector: '.ok', declarations: { width: '10px' } },
    { selector: '.nonlinearclip', declarations: { 'clip-path': 'inset(min(10%, 20px))', width: '10px' } },
    { selector: '.nonlinearclamp', declarations: { 'clip-path': 'inset(clamp(10%, 20px, 80%))', width: '10px' } },
    { selector: '.nonlinearbg', declarations: { 'background-image': 'url(a.png)', 'background-size': 'max(50%, 200px)', width: '10px' } },
    { selector: '.envclip', declarations: { 'clip-path': 'inset(calc(10% + env(safe-area-inset-top)))', width: '10px' } },
  ];
  const nodes = {
    ok: el('div', { className: 'ok' }),
    clipMin: el('div', { className: 'nonlinearclip' }),
    clipClamp: el('div', { className: 'nonlinearclamp' }),
    bgMax: el('div', { className: 'nonlinearbg' }),
    envClip: el('div', { className: 'envclip' }),
  };
  const root = doc(Object.values(nodes));
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });

  const control = new StyleResolver();
  control.setRules(rules);
  const controlRes = control.resolveTree(doc(Object.values(nodes).map((n) => el('div', { className: n.className }))), { viewport: VP });
  const controlByClass = new Map(Array.from(controlRes.styles.keys()).map((n) => [n.className, n]));

  assert.ok(resolver.getStyleRecordV2(nodes.ok) instanceof Uint32Array);
  assert.equal(resolver.getStyleRecordV2Error(nodes.ok), null);
  assert.deepEqual(
    Array.from(res.styles.get(nodes.ok).u32),
    Array.from(controlRes.styles.get(controlByClass.get('ok')).u32),
    'ok: v1 record bytes untouched',
  );

  const cases = [
    [nodes.clipMin, /percentage calc\(\)/, () => assert.ok(resolver.getBoxExtras(nodes.clipMin).clipPath, 'v1 clipPath stays available')],
    [nodes.clipClamp, /percentage calc\(\)/, () => assert.ok(resolver.getBoxExtras(nodes.clipClamp).clipPath, 'v1 clipPath stays available')],
    [nodes.bgMax, /percentage calc\(\)/, () => assert.ok(resolver.getBackgroundLayers(nodes.bgMax), 'v1 background layers stay available')],
    [nodes.envClip, /percentage calc\(\)/, () => assert.ok(resolver.getBoxExtras(nodes.envClip).clipPath, 'v1 clipPath stays available')],
  ];
  for (const [node, needle, checkV1] of cases) {
    assert.ok(res.styles.get(node), `${node.className}: v1 record still resolved`);
    assert.equal(node.styleRecord, res.styles.get(node), `${node.className}: v1 stamp intact`);
    checkV1();
    assert.equal(resolver.getStyleRecordV2(node), null, `${node.className}: no v2 words`);
    assert.equal(res.stylesV2.get(node), null, `${node.className}: stylesV2 entry null`);
    assert.equal(node.styleRecordV2, null, `${node.className}: stamp null`);
    const err = resolver.getStyleRecordV2Error(node);
    assert.ok(err instanceof Error, `${node.className}: emitter error recorded`);
    assert.match(err.message, needle, `${node.className}: error message`);
    assert.throws(
      () => emitStyleRecordV2ForNode(resolver, node, { viewport: VP }),
      /style-record-v2-emit/,
      `${node.className}: standalone emitter agrees`,
    );
    assert.deepEqual(
      Array.from(res.styles.get(node).u32),
      Array.from(controlRes.styles.get(controlByClass.get(node.className)).u32),
      `${node.className}: v1 record bytes untouched`,
    );
  }

  // Direct flex-basis snapshots keep the same fail-closed boundary (resolver
  // flex-basis folding against the viewport happens in v1 before v2 emission).
  const directCtx = createStyleRecordV2EmitContext({ viewport: VP });
  assert.throws(
    () => buildStyleRecordV2FromResolved(baseSnapshot({
      flexBasis: { unit: 'calc', expression: 'min(10%, 20px)' },
    }), directCtx),
    /flex-basis non-linear percentage calc\(\) needs a reference box/,
  );
});

test('paint enum words 86/87/88/107 carry the frozen legacy enum codes', () => {
  const rules = [
    {
      selector: '.paint',
      declarations: {
        'border-style': 'dashed',
        visibility: 'collapse',
        'pointer-events': 'none',
        'text-transform': 'capitalize',
      },
    },
    { selector: '.plain', declarations: { width: '10px' } },
  ];
  const paint = el('div', { className: 'paint' });
  const plain = el('div', { className: 'plain' });
  const root = doc([paint, plain]);
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });

  assert.equal(resolver.getStyleRecordV2Error(paint), null);
  const words = resolver.getStyleRecordV2(paint);
  const record = res.styles.get(paint);
  assert.equal(STYLE_V2_PAINT_WORD.BORDER_STYLE, 86);
  assert.equal(STYLE_V2_PAINT_WORD.VISIBILITY, 87);
  assert.equal(STYLE_V2_PAINT_WORD.POINTER_EVENTS, 88);
  assert.equal(STYLE_V2_PAINT_WORD.TEXT_TRANSFORM, 107);
  assert.equal(words[86], BORDER_STYLE.DASHED);
  assert.equal(words[87], VISIBILITY.COLLAPSE);
  assert.equal(words[88], POINTER_EVENTS.NONE);
  assert.equal(words[107], TEXT_TRANSFORM.CAPITALIZE);
  assert.equal(words[86], readStyleU32(record, STYLE_U32.BORDER_STYLE), 'word 86 mirrors the v1 enum slot');
  assert.equal(words[87], readStyleU32(record, STYLE_U32.VISIBILITY));
  assert.equal(words[88], readStyleU32(record, STYLE_U32.POINTER_EVENTS));
  assert.equal(words[107], readStyleU32(record, STYLE_U32.TEXT_TRANSFORM));

  const decoded = decodeStyleRecordV2Fields(words);
  assert.equal(decoded.paint.borderStyleCode, BORDER_STYLE.DASHED);
  assert.equal(decoded.paint.visibilityCode, VISIBILITY.COLLAPSE);
  assert.equal(decoded.paint.pointerEventsCode, POINTER_EVENTS.NONE);
  assert.equal(decoded.paint.textTransformCode, TEXT_TRANSFORM.CAPITALIZE);

  const plainWords = resolver.getStyleRecordV2(plain);
  assert.equal(plainWords[86], BORDER_STYLE.NONE);
  assert.equal(plainWords[87], VISIBILITY.VISIBLE);
  assert.equal(plainWords[88], POINTER_EVENTS.AUTO);
  assert.equal(plainWords[107], TEXT_TRANSFORM.NONE);
  // Default emission is schema rev 1: displayOverride from the display
  // keyword, unset textOverflow / verticalAlign / transform flags, fontChainId 0.
  assert.equal(words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE.block);
  assert.equal(words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], 0);
  assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 0);
  assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], 0);
  assert.equal(words[STYLE_V2_REV1_WORD.FONT_CHAIN_ID], 0);
  assert.equal(words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 0);
  for (const word of STYLE_V2_REV1_RESERVED_WORDS) {
    assert.equal(words[word], 0, `rev1 reserved word ${word} stays 0`);
  }

  // The pure layout encoder keeps words 86..127 zero; only the emitter layers paint words.
  const plainEncoded = encodeStyleRecordV2({ display: 'flex', width: 10 });
  for (let word = 86; word < 128; word += 1) assert.equal(plainEncoded[word], 0, `encoder word ${word} stays 0`);
});

test('border-spacing: valid calc emits, percentage is CSS-invalid and stays fail-closed', () => {
  // CSS Tables 3 §3.5.2.1: border-spacing is <length [0,∞]>{1,2}; percentages n/a.
  for (const value of ['10%', '2px 10%', 'calc(10% + 1px)', 'min(10%, 20px)', 'max(50%, 200px)']) {
    assert.equal(parseBorderSpacing(value), null, `v1 grammar rejects ${value}`);
  }

  const rules = [
    { selector: '.tblpct', declarations: { display: 'table', 'border-spacing': '10%', width: '10px' } },
    { selector: '.tblcalcpct', declarations: { display: 'table', 'border-spacing': 'calc(10% + 1px)', width: '10px' } },
    { selector: '.tblcalc', declarations: { display: 'table', 'border-spacing': 'calc(2px + 3px) 4px', width: '10px' } },
    { selector: '.tblmin', declarations: { display: 'table', 'border-spacing': 'min(2px, 5px)', width: '10px' } },
  ];
  const nodes = {
    pct: el('div', { className: 'tblpct' }),
    calcPct: el('div', { className: 'tblcalcpct' }),
    calc: el('div', { className: 'tblcalc' }),
    min: el('div', { className: 'tblmin' }),
  };
  const root = doc(Object.values(nodes));
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const tables = roundTripped(res.sideTablesV2);

  // Resolver-produced styles never carry percentage border-spacing: the v1
  // grammar drops the declaration, so v2 emits a row-less record without error.
  for (const node of [nodes.pct, nodes.calcPct]) {
    assert.equal(resolver.getTableStyle(node), null, `${node.className}: percentage declaration rejected by v1 cascade`);
    assert.equal(resolver.getStyleRecordV2Error(node), null, `${node.className}: no v2 error`);
    const decoded = decodeNode(resolver, node, tables);
    assert.equal(decoded.sideRefs.tableStyles, 0, `${node.className}: no tableStyles row`);
    assert.equal(decoded.side.tableStyles, null);
  }

  const calcView = decodeNode(resolver, nodes.calc, tables);
  assert.deepEqual(calcView.side.tableStyles.borderSpacingX, { value: 5, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(calcView.side.tableStyles.borderSpacingY, { value: 4, unit: SIDE_V2_UNIT.px });
  assert.equal(calcView.side.tableStyles.borderSpacingCount, 2);

  const minView = decodeNode(resolver, nodes.min, tables);
  assert.deepEqual(minView.side.tableStyles.borderSpacingX, { value: 2, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(minView.side.tableStyles.borderSpacingY, { value: 0, unit: SIDE_V2_UNIT.unset });
  assert.equal(minView.side.tableStyles.borderSpacingCount, 1);

  for (const node of [nodes.calc, nodes.min]) {
    const row = decodeNode(resolver, node, tables).side.tableStyles;
    assert.equal(validateSideRow('tableStyles', row), true, `${node.className}: strict side-row validation`);
    const standaloneContext = createStyleRecordV2EmitContext({ viewport: VP });
    const standalone = emitStyleRecordV2ForNode(resolver, node, { viewport: VP, context: standaloneContext });
    assert.deepEqual(
      decodeStyleRecordV2Fields(standalone, roundTripped(standaloneContext.tables)).side.tableStyles,
      row,
      `${node.className}: standalone agrees`,
    );
  }

  // Synthetic out-of-grammar snapshots stay fail-closed with a RangeError.
  const ctx = createStyleRecordV2EmitContext({ viewport: VP });
  const tableStyle = { tableLayout: 'auto', borderCollapse: 'separate', borderSpacing: '10% 5%', captionSide: 'top', emptyCells: 'show' };
  assert.throws(
    () => buildStyleRecordV2FromResolved(baseSnapshot({ tableStyle }), ctx),
    /border-spacing is <length \[0,∞\]>\{1,2\} and cannot carry percentages/,
  );
  assert.throws(
    () => buildStyleRecordV2FromResolved(baseSnapshot({
      tableStyle: { ...tableStyle, borderSpacing: 'calc(10% + 2px)' },
    }), ctx),
    /cannot carry percentages/,
  );
  assert.throws(
    () => buildStyleRecordV2FromResolved(baseSnapshot({
      tableStyle: { ...tableStyle, borderSpacing: '-2px' },
    }), ctx),
    /border-spacing length must be non-negative/,
  );
});
