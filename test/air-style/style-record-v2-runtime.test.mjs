/**
 * Phase B runtime emission: the resolver itself emits StyleRecord v2
 * (128 u32 words) + typed side-table rows alongside the legacy 80-word
 * record, cached per entry and stamped on the node as `styleRecordV2`.
 *
 * Parity is checked against the standalone emitter
 * (`emitStyleRecordV2ForNode` into a fresh context) — the same words the
 * parity corpus gated on — plus literal word/side-row spot values, so the
 * runtime path is pinned to independent expected values, not to itself.
 * The legacy record, `node.styleRecord` stamp and side getters must stay
 * byte-identical. Phase B completeness cases (combined shadows, both-axis
 * grid, flex-basis content/ch/linear, linear percentage calc, edge+offset
 * clip, unnamed animation, transition steps, table display degradation)
 * must emit; only box-dependent remainders (genuinely piecewise percentage
 * calc such as min(10%, 20px)) degrade to `styleRecordV2 === null` + a
 * recorded error without failing v1. Percentage edge+offset background
 * positions, affine-in-percent min/max/clamp and the four legacy paint enum
 * words (border-style/visibility/pointer-events/text-transform) emit, pinned
 * in style-record-v2-representability.test.mjs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import * as airStyle from '../../src/air-style/index.mjs';
import {
  STYLE_STRIDE_U32,
  STYLE_U32,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_RESERVED_WORDS,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_V2_AXIS_KIND,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FLEX_BASIS_KIND,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_BORDER_COLLAPSE,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_UNIT,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import {
  buildStyleRecordV2FromResolved,
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

const RICH_RULES = [
  {
    selector: '.rich',
    declarations: {
      display: 'flex',
      'flex-direction': 'column',
      'flex-wrap': 'wrap',
      'justify-content': 'space-between',
      'align-items': 'center',
      position: 'relative',
      left: '5%',
      top: '10px',
      'box-sizing': 'border-box',
      width: '250px',
      height: '50%',
      'min-width': '20px',
      'max-width': '400px',
      margin: '10px auto',
      padding: '1em 2% 3px 4vw',
      'border-width': '1px 2px 3px 4px',
      'border-style': 'solid',
      'border-color': '#abcdef',
      'border-radius': '12px',
      'overflow-x': 'hidden',
      'overflow-y': 'auto',
      'text-align': 'center',
      color: '#112233',
      'background-color': 'rgba(1, 2, 3, 0.25)',
      'font-size': '18px',
      'line-height': '1.5',
      'font-weight': '600',
      'letter-spacing': '1.5px',
      opacity: '0.75',
      'z-index': '7',
      'flex-basis': '120px',
      'flex-grow': '2',
      gap: '8px',
      'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
      transform: 'translate(50%, -25%) rotate(30deg) scale(1.5)',
      'transform-origin': '25% 75%',
      'clip-path': 'circle(40% at 25% 75%)',
      filter: 'blur(2px) brightness(120%)',
      'backdrop-filter': 'blur(3px)',
      'background-image': 'linear-gradient(45deg, #112233, #445566), url("https://example.com/a.png")',
      'background-size': 'cover',
      'background-position': 'center',
      'background-repeat': 'no-repeat',
      'background-clip': 'padding-box',
      animation: 'spin 2s linear 0.5s infinite alternate both',
      transition: 'opacity 300ms ease-in 50ms',
      'font-family': 'Arial, sans-serif',
      'font-style': 'italic',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      'font-variant-numeric': 'tabular-nums',
      'object-fit': 'cover',
      'object-position': '25% 75%',
      visibility: 'hidden',
      'text-transform': 'uppercase',
    },
  },
  {
    selector: '.gridcols',
    declarations: {
      display: 'grid',
      'grid-template-columns': '[main-start] 120px 1fr [main-end]',
      'justify-items': 'start',
      'align-self': 'end',
    },
  },
  {
    selector: '.tbl',
    declarations: {
      display: 'table',
      'table-layout': 'fixed',
      'border-collapse': 'collapse',
      'border-spacing': '4px 8px',
      'caption-side': 'bottom',
      'empty-cells': 'hide',
    },
  },
  { selector: '.calcbox', declarations: { width: 'calc(100px + 2em)' } },
  { selector: '.plain', declarations: { 'min-height': '1px' } },
];

function buildRichFixture() {
  const richChild = el('div', { className: 'plain-child' });
  const rich = el('div', { className: 'rich', children: [richChild, textNode('rich text')] });
  const grid = el('div', { className: 'gridcols' });
  const tbl = el('div', { className: 'tbl' });
  const calc = el('div', { className: 'calcbox' });
  const plain = el('div', { className: 'plain' });
  const root = doc([rich, grid, tbl, calc, plain]);
  return { root, rich, richChild, grid, tbl, calc, plain };
}

function collectElements(root) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.tagName && node.tagName !== '#DOCUMENT' && node.tagName !== '#TEXT') out.push(node);
    for (const child of node.childNodes || []) walk(child);
  };
  walk(root);
  return out;
}

function assertNoStringLeaves(value, label) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoStringLeaves(item, `${label}[${i}]`));
    return;
  }
  assert.equal(typeof value, 'object', `${label}: expected numeric row data, got ${typeof value}`);
  for (const [key, item] of Object.entries(value)) assertNoStringLeaves(item, `${label}.${key}`);
}

function roundTripped(tables) {
  return decodeSideTablesV2(encodeSideTablesV2(tables));
}

test('runtime emission: every resolved node carries a 128-word v2 record stamped on the node', () => {
  const resolver = new StyleResolver();
  resolver.setRules(RICH_RULES);
  const { root, rich } = buildRichFixture();
  const res = resolver.resolveTree(root, { viewport: VP });
  const elements = collectElements(root);
  assert.equal(res.stylesV2.size, elements.length, 'stylesV2 mirrors styles node-for-node');
  assert.equal(res.sideTablesV2, resolver.getStyleRecordV2SideTables(), 'resolve result exposes the resolver side tables');
  for (const node of elements) {
    const words = resolver.getStyleRecordV2(node);
    assert.ok(words instanceof Uint32Array, `${node.className}: v2 words`);
    assert.equal(words.length, STYLE_RECORD_V2_STRIDE_WORDS, `${node.className}: 128 words`);
    assert.equal(words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, `${node.className}: schema rev 1`);
    assert.equal(words[STYLE_V2_REV1_WORD.FONT_CHAIN_ID], 0, `${node.className}: fontChainId placeholder`);
    for (const word of STYLE_V2_REV1_RESERVED_WORDS) assert.equal(words[word], 0, `${node.className}: reserved word ${word}`);
    const decodedRev1 = decodeStyleRecordV2Strict(words, { expectedTransformPctFlags: words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] });
    assert.equal(decodedRev1.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1, `${node.className}: strict rev1 decode`);
    assert.equal(words, node.styleRecordV2, `${node.className}: node stamp is the cached words`);
    assert.equal(words, res.stylesV2.get(node), `${node.className}: stylesV2 entry is the cached words`);
    assert.equal(resolver.getStyleRecordV2Error(node), null, `${node.className}: no emission error`);
    assert.equal(resolver.getStyleRecordV2(node), words, `${node.className}: repeated reads do not re-emit`);
  }
  assert.ok(resolver.getStyleRecordV2(rich).length === 128);
});

test('runtime emission parity: cached words decode identically to the standalone emitter', () => {
  const resolver = new StyleResolver();
  resolver.setRules(RICH_RULES);
  const { root } = buildRichFixture();
  const res = resolver.resolveTree(root, { viewport: VP });
  const runtimeTables = roundTripped(res.sideTablesV2);
  // The runtime context is viewport-rooted; its clip ref box defaults to
  // 1x1 until the Phase C consumer supplies a node box. Match that here so
  // the comparison isolates every other field.
  const context = createStyleRecordV2EmitContext({
    viewport: VP,
    refBox: { x: 0, y: 0, w: 1, h: 1 },
  });
  for (const node of collectElements(root)) {
    const standalone = emitStyleRecordV2ForNode(resolver, node, { viewport: VP, context });
    assert.ok(standalone instanceof Uint32Array, `${node.className}: standalone emission`);
    const runtime = decodeStyleRecordV2Fields(resolver.getStyleRecordV2(node), runtimeTables);
    const expected = decodeStyleRecordV2Fields(standalone, roundTripped(context.tables));
    assert.deepEqual(runtime.lengths, expected.lengths, `${node.className}: lengths`);
    assert.deepEqual(runtime.enums, expected.enums, `${node.className}: enums`);
    assert.deepEqual(runtime.scalars, expected.scalars, `${node.className}: scalars`);
    assert.deepEqual(runtime.order, expected.order, `${node.className}: order`);
    assert.deepEqual(runtime.aspectRatio, expected.aspectRatio, `${node.className}: aspectRatio`);
    assert.deepEqual(runtime.lineHeight, expected.lineHeight, `${node.className}: lineHeight`);
    assert.deepEqual(runtime.zIndex, expected.zIndex, `${node.className}: zIndex`);
    assert.deepEqual(runtime.paint, expected.paint, `${node.className}: paint`);
    assert.deepEqual(runtime.side, expected.side, `${node.className}: side rows`);
    assert.deepEqual(runtime.sideRefs, expected.sideRefs, `${node.className}: side refs`);
  }
});

test('runtime emission literal spot values (independent of the emitter)', () => {
  const resolver = new StyleResolver();
  resolver.setRules(RICH_RULES);
  const { root, rich, grid, tbl, calc } = buildRichFixture();
  const res = resolver.resolveTree(root, { viewport: VP });
  const decoded = (node) => decodeStyleRecordV2Fields(resolver.getStyleRecordV2(node), roundTripped(res.sideTablesV2));

  const richView = decoded(rich);
  assert.equal(richView.enums.display, STYLE_V2_ENUM.display.flex);
  assert.equal(richView.enums.flexDirection, STYLE_V2_ENUM.flexDirection.column);
  assert.equal(richView.enums.justifyContent, STYLE_V2_ENUM.alignment['space-between']);
  assert.deepEqual(richView.lengths.width, { unit: STYLE_V2_UNIT.px, value: 250 });
  assert.deepEqual(richView.lengths.height, { unit: STYLE_V2_UNIT.percent, value: 50 });
  assert.deepEqual(richView.lengths.marginTop, { unit: STYLE_V2_UNIT.px, value: 10 });
  assert.deepEqual(richView.lengths.marginLeft, { unit: STYLE_V2_UNIT.autoKeyword, value: 0 }, 'margin auto from getMarginAuto');
  assert.deepEqual(richView.lengths.paddingTop, { unit: STYLE_V2_UNIT.px, value: 16 }, '1em against the parent font-size (16px root default), as in v1');
  assert.deepEqual(richView.lengths.flexBasis, { unit: STYLE_V2_UNIT.px, value: 120 });
  assert.equal(richView.scalars.flexGrow.value, 2);
  assert.equal(richView.scalars.fontSize.value, 18);
  assert.equal(richView.zIndex.value, 7);
  assert.ok(richView.side.shadow, 'box-shadow row');
  assert.equal(richView.side.shadow.target, SIDE_V2_SHADOW_TARGET.box);
  assert.equal(richView.side.shadow.layers.length, 2);
  assert.equal(richView.side.shadow.layers[1].inset, true);
  assert.ok(richView.side.transform, 'transform row');
  assert.deepEqual(richView.side.transform.originX, { value: 25, unit: 2 });
  assert.ok(richView.side.clipShape, 'clip row');
  assert.equal(richView.side.clipShape.kind, SIDE_V2_CLIP_KIND.circle);
  assert.ok(richView.side.filter, 'filter row');
  assert.equal(richView.side.filter.steps[0].kind, SIDE_V2_FILTER_KIND.blur);
  assert.equal(richView.side.filter.steps[0].value, 2);
  assert.ok(richView.side.backdropFilter, 'backdrop row');
  assert.equal(richView.side.backdropFilter.steps[0].value, 3);
  assert.ok(richView.side.backgroundLayers, 'background layers row');
  assert.equal(richView.side.backgroundLayers.layers.length, 2);
  assert.ok(richView.side.animations, 'animations row');
  assert.ok(richView.side.animations.entries.some((e) => e.entryKind === 1), 'animation entry');
  assert.ok(richView.side.animations.entries.some((e) => e.entryKind === 2), 'transition entry');
  assert.ok(richView.side.textExtras, 'textExtras row');
  assert.equal(richView.side.textExtras.fontVariantNumericMask & 16, 16, 'tabular-nums bit');
  assert.ok(richView.side.textExtras.fontFamilyId > 0, 'font family interned');
  assert.ok(richView.side.images, 'images row (object-fit)');
  assert.equal(richView.sideRefs.shadows, richView.sideRefs.shadows);
  assert.notEqual(richView.sideRefs.shadows, 0);
  // Paint words mirror the v1 record slots exactly.
  const v1 = res.styles.get(rich);
  assert.equal(richView.paint.background[3], readStyleF32(v1, STYLE_U32.BG_COLOR_A));
  assert.equal(richView.paint.color[0], readStyleF32(v1, STYLE_U32.COLOR_R));
  assert.equal(richView.paint.letterSpacing, readStyleF32(v1, STYLE_U32.LETTER_SPACING));
  assert.equal(richView.paint.fontWeight, readStyleF32(v1, STYLE_U32.FONT_WEIGHT));

  const gridView = decoded(grid);
  assert.ok(gridView.side.gridTracks, 'gridTracks row');
  assert.equal(gridView.side.gridTracks.axis, SIDE_V2_GRID_AXIS.columns);
  assert.equal(gridView.side.gridTracks.tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.lineNames, '[main-start] line-names track first');
  assert.equal(gridView.side.gridTracks.tracks[1].kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(gridView.side.gridTracks.tracks[1].value, 120);
  assert.equal(gridView.enums.justifyItems, STYLE_V2_ENUM.alignment.start);
  assert.equal(gridView.enums.alignSelf, STYLE_V2_ENUM.alignment.end);

  const tableView = decoded(tbl);
  assert.ok(tableView.side.tableStyles, 'tableStyles row');
  assert.equal(tableView.side.tableStyles.borderCollapse, SIDE_V2_BORDER_COLLAPSE.collapse);
  assert.equal(tableView.side.tableStyles.borderSpacingCount, 2);

  assert.deepEqual(decoded(calc).lengths.width, { unit: STYLE_V2_UNIT.px, value: 132 }, 'calc() folds to px like v1');
});

test('runtime emission leaves the v1 record, stamp and side getters untouched', () => {
  const resolver = new StyleResolver();
  resolver.setRules(RICH_RULES);
  const { root } = buildRichFixture();
  const expected = new StyleResolver();
  expected.setRules(RICH_RULES);
  const fresh = expected.resolveTree(root, { viewport: VP });
  const res = resolver.resolveTree(root, { viewport: VP });
  assert.equal(STYLE_STRIDE_U32, 80, 'v1 stride stays frozen at 80');
  for (const node of collectElements(root)) {
    const record = res.styles.get(node);
    assert.equal(record.u32.length, 80, `${node.className}: v1 record still 80 words`);
    assert.equal(record, node.styleRecord, `${node.className}: v1 stamp unchanged`);
    assert.deepEqual(Array.from(record.u32), Array.from(fresh.styles.get(node).u32), `${node.className}: v1 bytes match a resolver without runtime emission`);
    assert.deepEqual(JSON.parse(JSON.stringify(resolver.getBoxExtras(node))), JSON.parse(JSON.stringify(expected.getBoxExtras(node))), `${node.className}: boxExtras unchanged`);
  }
});

test('runtime emission carries zero strings in words and side tables', () => {
  const resolver = new StyleResolver();
  resolver.setRules(RICH_RULES);
  const { root } = buildRichFixture();
  const res = resolver.resolveTree(root, { viewport: VP });
  for (const node of collectElements(root)) {
    const words = resolver.getStyleRecordV2(node);
    for (let i = 0; i < words.length; i += 1) assert.equal(typeof words[i], 'number', `${node.className} word ${i}`);
  }
  assertNoStringLeaves(res.sideTablesV2, 'sideTablesV2');
});

test('runtime emission cache: hits never recompute, dirty nodes re-emit exactly once', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.a', declarations: { width: '111px', color: 'red' } },
    { selector: '.a.on', declarations: { width: '222px', color: 'blue' } },
  ]);
  const node = el('div', { className: 'a' });
  const root = doc([node]);
  const first = resolver.resolveTree(root, { viewport: VP });
  const words1 = resolver.getStyleRecordV2(node);
  assert.deepEqual(decodeStyleRecordV2Fields(words1).lengths.width, { unit: STYLE_V2_UNIT.px, value: 111 });

  let computeCalls = 0;
  resolver._computeSpy = () => { computeCalls += 1; };
  const again = resolver.resolveTree(root, { viewport: VP });
  resolver.resolveNode(node, { viewport: VP });
  resolver.getStyleRecordV2(node);
  assert.equal(computeCalls, 0, 'warm resolve performs zero entry computations (v2 rides the cache)');
  assert.equal(again.recomputedCount, 0, 'warm resolveTree recomputes nothing');
  assert.equal(resolver.getStyleRecordV2(node), words1, 'cache hit returns the identical words object');
  assert.equal(first.stylesV2.get(node), words1);

  node.className = 'a on';
  const dirty = resolver.resolveDirty([{ node, mask: DIRTY.CLASS }], { viewport: VP });
  const words2 = resolver.getStyleRecordV2(node);
  assert.notEqual(words2, words1, 'class change produces fresh words');
  assert.deepEqual(decodeStyleRecordV2Fields(words2).lengths.width, { unit: STYLE_V2_UNIT.px, value: 222 });
  assert.equal(node.styleRecordV2, words2, 'stamp follows the recomputed entry');
  assert.equal(dirty.stylesV2.get(node), words2, 'resolveDirty stylesV2 mirrors the entry');
  assert.equal(dirty.sideTablesV2, resolver.getStyleRecordV2SideTables());
  assert.ok(dirty.recomputedNodes.includes(node));

  node.style = { width: '333px' };
  const dirtyStyle = resolver.resolveDirty([{ node, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(decodeStyleRecordV2Fields(resolver.getStyleRecordV2(node)).lengths.width, { unit: STYLE_V2_UNIT.px, value: 333 }, 'inline style change re-emits');
  assert.equal(dirtyStyle.stylesV2.get(node), resolver.getStyleRecordV2(node));
});

test('runtime emission follows viewport changes (media-gated rules)', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.m', declarations: { width: '10px' } },
    { selector: '.m', media: '(min-width: 600px)', declarations: { width: '20px' } },
  ]);
  const node = el('div', { className: 'm' });
  const root = doc([node]);
  resolver.resolveTree(root, { viewport: { width: 1000, height: 800 } });
  const wide = resolver.getStyleRecordV2(node);
  assert.deepEqual(decodeStyleRecordV2Fields(wide).lengths.width, { unit: STYLE_V2_UNIT.px, value: 20 });
  resolver.resolveTree(root, { viewport: { width: 400, height: 800 } });
  const narrow = resolver.getStyleRecordV2(node);
  assert.notEqual(narrow, wide, 'viewport flip recomputes and re-emits');
  assert.deepEqual(decodeStyleRecordV2Fields(narrow).lengths.width, { unit: STYLE_V2_UNIT.px, value: 10 });
  assert.equal(node.styleRecordV2, narrow);
});

test('Phase B completeness: combined/both/flex-side/linear-clip nodes now emit v2, v1 unaffected', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.ok', declarations: { width: '10px' } },
    { selector: '.bothshadows', declarations: { 'box-shadow': '1px 1px red', 'text-shadow': '2px 2px blue', width: '10px' } },
    { selector: '.bothaxes', declarations: { display: 'grid', 'grid-template-columns': '1fr', 'grid-template-rows': '2fr' } },
    { selector: '.flexcontent', declarations: { 'flex-basis': 'content', width: '10px' } },
    { selector: '.flexch', declarations: { 'flex-basis': '10ch', width: '10px' } },
    { selector: '.pctcalcclip', declarations: { 'clip-path': 'inset(calc(10% + 2px))', width: '10px' } },
    { selector: '.edgeclip', declarations: { 'clip-path': 'circle(40% at right 10px top)', width: '10px' } },
  ]);
  const ok = el('div', { className: 'ok' });
  const bothShadows = el('div', { className: 'bothshadows' });
  const bothAxes = el('div', { className: 'bothaxes' });
  const flexContent = el('div', { className: 'flexcontent' });
  const flexCh = el('div', { className: 'flexch' });
  const pctClip = el('div', { className: 'pctcalcclip' });
  const edgeClip = el('div', { className: 'edgeclip' });
  const root = doc([ok, bothShadows, bothAxes, flexContent, flexCh, pctClip, edgeClip]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const decoded = (node) => decodeStyleRecordV2Fields(resolver.getStyleRecordV2(node), roundTripped(res.sideTablesV2));

  assert.ok(resolver.getStyleRecordV2(ok) instanceof Uint32Array);
  assert.equal(resolver.getStyleRecordV2Error(ok), null);

  for (const node of [bothShadows, bothAxes, flexContent, flexCh, pctClip, edgeClip]) {
    assert.ok(resolver.getStyleRecordV2(node) instanceof Uint32Array, `${node.className}: v2 emitted`);
    assert.equal(resolver.getStyleRecordV2Error(node), null, `${node.className}: no emission error`);
    assert.equal(node.styleRecordV2, resolver.getStyleRecordV2(node), `${node.className}: stamp set`);
    assert.equal(node.styleRecord, res.styles.get(node), `${node.className}: v1 stamp intact`);
  }

  const shadow = decoded(bothShadows).side.shadow;
  assert.equal(shadow.target, SIDE_V2_SHADOW_TARGET.combined, 'combined shadow row');
  assert.equal(shadow.boxLayers, 1);
  assert.equal(shadow.textLayers, 1);
  assert.equal(shadow.layers.length, 2, 'box layers first, then text layers');
  assert.deepEqual(shadow.layers[0].color.map((v) => Math.round(v * 255)), [255, 0, 0, 255]);
  assert.deepEqual(shadow.layers[1].color.map((v) => Math.round(v * 255)), [0, 0, 255, 255]);
  assert.equal(resolver.getStyleShadows(bothShadows).boxShadow.length, 1);
  assert.equal(resolver.getStyleShadows(bothShadows).textShadow.length, 1);

  const gridRow = decoded(bothAxes).side.gridTracks;
  assert.equal(gridRow.axis, SIDE_V2_GRID_AXIS.both);
  assert.equal(gridRow.columnTracks.length, 1);
  assert.equal(gridRow.rowTracks.length, 1);
  assert.equal(gridRow.columnTracks[0].value, 1);
  assert.equal(gridRow.rowTracks[0].value, 2);
  assert.deepEqual(gridRow.tracks, gridRow.columnTracks, 'legacy tracks mirrors columns');
  assert.equal(resolver.getGridStyle(bothAxes).templateColumns.length, 1);
  assert.equal(resolver.getGridStyle(bothAxes).templateRows.length, 1);

  const flexContentView = decoded(flexContent);
  assert.equal(resolver.getFlexBasis(flexContent), 'content');
  assert.equal(flexContentView.lengths.flexBasis.unit, 0, 'record flex word stays unset for content');
  assert.equal(flexContentView.side.textExtras.flexBasisKind, SIDE_V2_FLEX_BASIS_KIND.content);
  assert.equal(flexContentView.side.textExtras.flexBasisValue, 0);
  assert.equal(flexContentView.side.textExtras.flexBasisPxTerm, 0);

  const flexChView = decoded(flexCh);
  assert.deepEqual(resolver.getFlexBasis(flexCh), { unit: 'ch', value: 10 });
  assert.equal(flexChView.side.textExtras.flexBasisKind, SIDE_V2_FLEX_BASIS_KIND.ch);
  assert.equal(flexChView.side.textExtras.flexBasisValue, 10);
  assert.equal(flexChView.side.textExtras.flexBasisPxTerm, 0);

  const clip = decoded(pctClip).side.clipShape;
  for (const field of ['insetTop', 'insetRight', 'insetBottom', 'insetLeft']) {
    assert.deepEqual(clip[field], { value: 10, unit: SIDE_V2_UNIT.linear, pxTerm: 2 }, `pctcalcclip ${field} is linear`);
  }
  assert.ok(resolver.getBoxExtras(pctClip).clipPath, 'v1 clip-path stays symbolic and available');

  const edge = decoded(edgeClip).side.clipShape;
  assert.equal(edge.positionX.kind, SIDE_V2_AXIS_KIND.edgeOffset);
  assert.equal(edge.positionX.keyword, 2, 'right edge');
  assert.deepEqual({ unit: edge.positionX.unit, value: edge.positionX.value }, { unit: SIDE_V2_UNIT.px, value: 10 });
  assert.equal(edge.positionY.kind, 1, 'top keyword axis');

  // Standalone emission agrees (no throw) for the newly representable nodes.
  for (const node of [bothShadows, bothAxes, flexContent, flexCh, pctClip, edgeClip]) {
    const standalone = emitStyleRecordV2ForNode(resolver, node, { viewport: VP });
    assert.ok(standalone instanceof Uint32Array, `${node.className}: standalone emitter agrees`);
  }
});

test('box-dependent remainders degrade to null v2 + recorded error, v1 unaffected', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.ok', declarations: { width: '10px' } },
    { selector: '.nonlinearclip', declarations: { 'clip-path': 'inset(min(10%, 20px))', width: '10px' } },
    { selector: '.nonlinearclamp', declarations: { 'clip-path': 'inset(clamp(10%, 20px, 80%))', width: '10px' } },
    { selector: '.nonlinearbg', declarations: { 'background-image': 'url(a.png)', 'background-size': 'max(50%, 200px)', width: '10px' } },
  ]);
  const ok = el('div', { className: 'ok' });
  const nonlinear = el('div', { className: 'nonlinearclip' });
  const nonlinearClamp = el('div', { className: 'nonlinearclamp' });
  const nonlinearBg = el('div', { className: 'nonlinearbg' });
  const root = doc([ok, nonlinear, nonlinearClamp, nonlinearBg]);
  const res = resolver.resolveTree(root, { viewport: VP });

  assert.ok(resolver.getStyleRecordV2(ok) instanceof Uint32Array);
  assert.equal(resolver.getStyleRecordV2Error(ok), null);

  const cases = [
    [nonlinear, 'percentage calc()', () => {
      assert.ok(resolver.getBoxExtras(nonlinear).clipPath, 'v1 clip-path stays symbolic and available');
    }],
    [nonlinearClamp, 'percentage calc()', () => {
      assert.ok(resolver.getBoxExtras(nonlinearClamp).clipPath, 'v1 clamps stay symbolic and available');
    }],
    [nonlinearBg, 'percentage calc()', () => {
      assert.ok(resolver.getBackgroundLayers(nonlinearBg), 'v1 background layers stay available');
    }],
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
    assert.ok(err.message.includes(needle), `${node.className}: error mentions ${needle} (got: ${err.message})`);
    assert.throws(() => emitStyleRecordV2ForNode(resolver, node, { viewport: VP }), /style-record-v2-emit/, `${node.className}: standalone emitter agrees`);
  }
});

test('runtime emission covers pseudo-element entries separately from the element', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.p', declarations: { width: '99px' } },
    { selector: '.p::before', declarations: { content: '"hi"', width: '5px', color: 'green' } },
    { selector: '.q::before', declarations: { content: '"x"', 'box-shadow': '1px 1px red', 'text-shadow': '2px 2px blue' } },
  ]);
  const p = el('div', { className: 'p' });
  const q = el('div', { className: 'q' });
  const root = doc([p, q]);
  resolver.resolveTree(root, { viewport: VP });
  const elementWords = resolver.getStyleRecordV2(p);
  assert.deepEqual(decodeStyleRecordV2Fields(elementWords).lengths.width, { unit: STYLE_V2_UNIT.px, value: 99 });

  const pseudoRecord = resolver.resolvePseudo(p, '::before', { viewport: VP });
  assert.ok(pseudoRecord, 'v1 pseudo record resolves');
  const pseudoWords = resolver.getStyleRecordV2(p, '::before');
  assert.ok(pseudoWords instanceof Uint32Array && pseudoWords.length === 128, 'pseudo v2 emitted');
  assert.notEqual(pseudoWords, elementWords, 'pseudo words are their own record');
  assert.deepEqual(decodeStyleRecordV2Fields(pseudoWords).lengths.width, { unit: STYLE_V2_UNIT.px, value: 5 });
  assert.equal(resolver.getStyleRecordV2(p), elementWords, 'element entry untouched by pseudo resolution');
  assert.equal(p.styleRecordV2, elementWords, 'element stamp untouched');
  assert.equal(resolver.getStyleRecordV2Error(p, '::before'), null);

  // Parity with the standalone pseudo bridge.
  const context = createStyleRecordV2EmitContext({ viewport: VP });
  const standalone = emitStyleRecordV2ForNode(resolver, p, { viewport: VP, context, pseudoElement: '::before' });
  assert.deepEqual(
    decodeStyleRecordV2Fields(pseudoWords).lengths,
    decodeStyleRecordV2Fields(standalone).lengths,
    'pseudo runtime words match standalone emission',
  );

  assert.equal(resolver.getStyleRecordV2(p, '::after'), null, 'unresolved pseudo reads null');
  assert.equal(resolver.getStyleRecordV2Error(p, '::after'), null);
  assert.equal(resolver.getStyleRecordV2(p, '::bogus'), null, 'malformed/unknown pseudo reads null');

  const qRecord = resolver.resolvePseudo(q, '::before', { viewport: VP });
  assert.ok(qRecord, 'v1 pseudo record resolves');
  const qWords = resolver.getStyleRecordV2(q, '::before');
  assert.ok(qWords instanceof Uint32Array && qWords.length === 128, 'dual-shadow pseudo now emits v2 (Phase B combined)');
  assert.equal(resolver.getStyleRecordV2Error(q, '::before'), null);
  const qRow = roundTripped(resolver.getStyleRecordV2SideTables()).shadows[qWords[109] - 1];
  assert.equal(qRow.target, SIDE_V2_SHADOW_TARGET.combined);
  assert.equal(qRow.boxLayers, 1);
  assert.equal(qRow.textLayers, 1);
  assert.equal(qRow.layers.length, 2);
  const qDecoded = decodeStyleRecordV2Fields(qWords, roundTripped(resolver.getStyleRecordV2SideTables())).side.shadow;
  assert.equal(qDecoded.target, SIDE_V2_SHADOW_TARGET.combined);
});

test('runtime emission on-demand resolveNode, unresolved and non-element reads', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.a', declarations: { width: '42px' } }]);
  const child = el('span', { className: 'a' });
  const parent = el('div', { children: [child] });
  const root = doc([parent]);
  const record = resolver.resolveNode(child, { viewport: VP });
  assert.ok(record, 'v1 resolves through ancestors on demand');
  const words = resolver.getStyleRecordV2(child);
  assert.ok(words instanceof Uint32Array && words.length === 128, 'v2 emitted by on-demand resolve');
  assert.deepEqual(decodeStyleRecordV2Fields(words).lengths.width, { unit: STYLE_V2_UNIT.px, value: 42 });
  assert.equal(child.styleRecordV2, words, 'stamp set by on-demand resolve');
  assert.ok(resolver.getStyleRecordV2(parent) instanceof Uint32Array, 'ancestor entry emitted too');

  const stray = el('div', { className: 'a' });
  assert.equal(resolver.getStyleRecordV2(stray), null, 'never-resolved node reads null');
  assert.equal(resolver.getStyleRecordV2Error(stray), null);
  assert.equal(resolver.getStyleRecordV2(textNode('x')), null, 'text node reads null');
  assert.equal(resolver.getStyleRecordV2(null), null);
  assert.equal(resolver.getStyleRecordV2Error(undefined), null);
});

test('setRules replaces the typed side tables together with the v1 tables', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.a', declarations: { 'background-image': 'linear-gradient(90deg, red, blue)', width: '10px' } }]);
  const node = el('div', { className: 'a' });
  const root = doc([node]);
  resolver.resolveTree(root, { viewport: VP });
  const tables1 = resolver.getStyleRecordV2SideTables();
  const words1 = resolver.getStyleRecordV2(node);
  assert.ok(tables1.gradients.length >= 1, 'first rule set interned a gradient');
  assert.ok(words1[108] > 0, 'word 108 addresses the gradient row');

  resolver.setRules([{ selector: '.a', declarations: { width: '9px' } }]);
  const tables2 = resolver.getStyleRecordV2SideTables();
  assert.notEqual(tables2, tables1, 'typed side tables replaced on setRules');
  assert.equal(resolver.getStyleRecordV2(node), null, 'cache cleared: node unresolved until next resolve');
  // Words from the old rule set still decode against their own container.
  assert.ok(decodeStyleRecordV2Fields(words1, roundTripped(tables1)).side.gradient, 'old words keep addressing old tables');

  const res = resolver.resolveTree(root, { viewport: VP });
  const words2 = resolver.getStyleRecordV2(node);
  assert.equal(res.sideTablesV2, tables2);
  assert.deepEqual(decodeStyleRecordV2Fields(words2).lengths.width, { unit: STYLE_V2_UNIT.px, value: 9 });
  assert.equal(words2[108], 0, 'no gradient under the new rules');
  assert.equal(readStyleU32(res.styles.get(node), STYLE_U32.GRAD_REF), 0xffffffff, 'v1 gradient handle also reset');
});

test('air-style index re-exports the production v2 emitter API', () => {
  assert.equal(typeof airStyle.buildStyleRecordV2FromResolved, 'function');
  assert.equal(typeof airStyle.createStyleRecordV2EmitContext, 'function');
  assert.equal(typeof airStyle.emitStyleRecordV2ForNode, 'function');
  assert.equal(typeof airStyle.decodeStyleRecordV2Fields, 'function');
  assert.equal(airStyle.buildStyleRecordV2FromResolved, buildStyleRecordV2FromResolved);
});
