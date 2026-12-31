/**
 * M472 S6-5b parity: the runtime StyleResolver emits StyleRecord v2 directly
 * from its computed-field bag (`createComputedFieldBag` +
 * `buildStyleRecordV2FromComputed`) without reading the legacy 80-word v1
 * record. Pins:
 *   - runtime rows equal the legacy `buildStyleRecordV2FromResolved` /
 *     `emitStyleRecordV2ForNode` rows word-for-word (0..127) over a rule
 *     matrix covering every layout/paint word, rev1/rev2/rev3 extras, side
 *     refs, inheritance, inline style and pseudo elements;
 *   - encoded typed side tables stay byte-identical;
 *   - schema rev selection (1/2/3) is unchanged;
 *   - unrepresentable styles fail closed with the same error message;
 *   - `createComputedFieldBag()` defaults equal a fresh legacy StyleRecord.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  STYLE_V2_PAINT_WORD,
  buildStyleRecordV2FromComputed,
  buildStyleRecordV2FromResolved,
  createComputedFieldBag,
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
  extrasRev2FromEffective,
  recordCurrentColor,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  AUX_NONE,
  BORDER_STYLE,
  STYLE_U32,
  createStyleRecord,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_ENUM,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import { append, doc, el } from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const RULES = [
  {
    selector: '.all',
    declarations: {
      display: 'flex',
      'flex-direction': 'column',
      'flex-wrap': 'wrap',
      'justify-content': 'space-between',
      'align-items': 'center',
      position: 'relative',
      'box-sizing': 'border-box',
      left: '5%',
      top: '10px',
      right: 'auto',
      bottom: '2em',
      width: '250px',
      height: '50%',
      'min-width': '20px',
      'max-width': '400px',
      'min-height': '10px',
      'max-height': 'none',
      margin: '10px auto 30px 40px',
      padding: '1em 2% 3px 4vw',
      'border-width': '1px 2px 3px 4px',
      'border-style': 'solid',
      'border-color': '#abcdef',
      'border-radius': '12px 8px 6px 4px',
      'overflow-x': 'hidden',
      'overflow-y': 'auto',
      'text-align': 'center',
      'white-space': 'pre-wrap',
      'text-transform': 'uppercase',
      visibility: 'hidden',
      'pointer-events': 'none',
      'letter-spacing': '1.5px',
      opacity: '0.75',
      'z-index': '7',
      'background-color': 'rgba(1, 2, 3, 0.25)',
      color: '#112233',
      'font-size': '18px',
      'line-height': '1.5',
      'font-weight': '600',
      'font-family': 'Arial, sans-serif',
      gap: '8px',
      'flex-grow': '2',
      'flex-shrink': '3',
      'flex-basis': '120px',
      'text-overflow': 'ellipsis',
      'vertical-align': '25%',
      'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
      'text-shadow': '1px 1px 2px rgba(255, 0, 0, 0.5)',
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
      'background-origin': 'content-box',
      'background-attachment': 'fixed',
      animation: 'spin 2s linear 0.5s infinite alternate both',
      transition: 'opacity 300ms ease-in 50ms',
      'object-fit': 'contain',
      'object-position': '25% 75%',
      'font-variant-numeric': 'tabular-nums slashed-zero',
      'font-style': 'italic',
      'word-break': 'keep-all',
      'overflow-wrap': 'anywhere',
      '-webkit-text-stroke': '2px rgb(1, 2, 3)',
      '-webkit-text-fill-color': 'rgb(9, 8, 7)',
    },
  },
  {
    selector: '.rev2',
    declarations: {
      'mix-blend-mode': 'multiply',
      isolation: 'isolate',
      'text-decoration': 'underline line-through',
      outline: '2px solid red',
      'border-top-left-radius': '50%',
      'text-gradient': 'linear-gradient(red, blue)',
    },
  },
  {
    selector: '.rev3',
    declarations: {
      'background-clip': 'text',
      'text-fill-color': '#112233',
      width: '123px',
      height: '45px',
    },
  },
  {
    selector: '.grid',
    declarations: {
      display: 'grid',
      'grid-template-columns': '100px 1fr',
      'grid-template-rows': 'auto 50%',
      'grid-auto-flow': 'row dense',
      'column-gap': '10px',
      'row-gap': '12px',
      'justify-items': 'center',
      'align-items': 'end',
      'align-self': 'start',
      'justify-self': 'end',
      'grid-column': '1 / 3',
      'grid-row': '2 / 4',
    },
  },
  {
    selector: '.table',
    declarations: {
      display: 'table-row',
      'table-layout': 'fixed',
      'border-collapse': 'collapse',
      'border-spacing': '2px 4px',
      'caption-side': 'bottom',
      'empty-cells': 'hide',
    },
  },
  {
    selector: '.calc',
    declarations: {
      width: 'calc(50% + 10px)',
      height: 'calc(100% - 4px)',
      left: 'calc(10% + 4px)',
      top: 'calc(5% + 2px)',
      'max-width': 'none',
      'margin-left': '4px',
    },
  },
  {
    selector: '.anim',
    declarations: {
      animation: 'fade 1s ease-in 100ms 2 reverse both',
      transition: 'opacity 200ms linear 10ms',
    },
  },
  {
    selector: '.text',
    declarations: {
      'font-family': '"Times New Roman", serif',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      'white-space': 'break-spaces',
      'text-overflow': 'clip',
      'vertical-align': '1.5em',
      'text-shadow': '0 0 2px #000',
      '-webkit-text-stroke': '1px #00ff00',
    },
  },
  {
    selector: '.inherit-parent',
    declarations: {
      color: '#334455',
      'font-size': '20px',
      'font-weight': '700',
      'font-family': 'Georgia, serif',
      'line-height': '1.4',
      'letter-spacing': '2px',
      'text-align': 'right',
      'white-space': 'pre',
      'text-transform': 'lowercase',
      visibility: 'visible',
      'pointer-events': 'none',
      'text-shadow': '1px 1px 1px #000',
      'word-break': 'keep-all',
      'overflow-wrap': 'break-word',
      'text-stroke-width': '2px',
      'text-stroke-color': '#112233',
      'background-color': '#abcdef',
      'border-collapse': 'collapse',
      'border-spacing': '3px',
    },
  },
  {
    selector: '.inherit-child',
    declarations: {
      'font-size': '1.5em',
      width: '40px',
      'margin-top': '3px',
    },
  },
  {
    selector: '.pseudo::before',
    declarations: {
      content: '"x"',
      color: '#ff0000',
      width: '12px',
      height: '6px',
      display: 'block',
      'background-color': '#00ff00',
    },
  },
  {
    selector: '.pseudo::after',
    declarations: {
      content: 'attr(data-x)',
      color: '#0000ff',
      position: 'absolute',
      left: '3px',
      top: '4px',
    },
  },
  {
    selector: '.pseudo::selection',
    declarations: {
      color: '#ff0000',
      'background-color': '#ffff00',
    },
  },
  {
    selector: '.fail',
    declarations: {
      'clip-path': 'inset(min(10%, 20px))',
      width: '10px',
    },
  },
];

function collectElements(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#') out.push(node);
  for (const child of node.childNodes || []) collectElements(child, out);
  return out;
}

function legacySnapshot(resolver, node, res, pseudoElement) {
  const record = pseudoElement
    ? resolver.resolvePseudo(node, pseudoElement, { viewport: VIEWPORT })
    : res.styles.get(node);
  const entry = resolver._lookupSideEntry(node, pseudoElement);
  const effective = entry.effective;
  const handle = (slot) => readStyleU32(record, slot);
  let background = null;
  if (effective && (effective.has('background-size') || effective.has('background-position')
    || effective.has('background-repeat') || effective.has('background-clip')
    || effective.has('background-origin') || effective.has('background-attachment'))) {
    background = {
      size: effective.get('background-size') ?? null,
      position: effective.get('background-position') ?? null,
      repeat: effective.get('background-repeat') ?? null,
      clip: effective.get('background-clip') ?? null,
      origin: effective.get('background-origin') ?? null,
      attachment: effective.get('background-attachment') ?? null,
    };
  }
  const transformRef = handle(STYLE_U32.TRANSFORM_REF);
  const gradRef = handle(STYLE_U32.GRAD_REF);
  const imageRef = handle(STYLE_U32.BG_IMAGE_RES_ID);
  const fontRef = handle(STYLE_U32.FONT_FAMILY_STR_ID);
  return {
    record,
    computedBox: entry.computedBox,
    gridStyle: entry.gridStyle,
    tableStyle: entry.tableStyle,
    flexBasis: entry.flexBasis === undefined ? null : entry.flexBasis,
    marginAuto: entry.marginAuto,
    animationStyle: entry.animationStyle,
    backgroundLayers: entry.backgroundLayers,
    styleShadows: {
      boxShadow: entry.boxShadow || [],
      textShadow: entry.textShadow || [],
      shadowRef: entry.shadowRef === null || entry.shadowRef === undefined ? 0xffffffff : entry.shadowRef,
    },
    transformRecord: transformRef !== AUX_NONE ? (res.sideTables.transforms[transformRef] ?? null) : null,
    gradient: gradRef !== AUX_NONE ? (res.sideTables.gradients[gradRef] ?? null) : null,
    image: imageRef !== AUX_NONE ? (res.sideTables.images[imageRef] ?? null) : null,
    fontFamily: fontRef !== AUX_NONE ? (res.sideTables.fontFamilies[fontRef] ?? null) : null,
    fontSize: entry.fontSize,
    rootFontSize: entry.rootFontSizeForChildren,
    background,
    textOverflow: effective.get('text-overflow'),
    verticalAlign: effective.get('vertical-align'),
    extrasRev2: extrasRev2FromEffective(effective, pseudoElement === '::selection'),
    currentColor: recordCurrentColor(record),
    viewport: VIEWPORT,
  };
}

function setup() {
  const nodes = {
    all: el('div', { className: 'all' }),
    rev2: el('div', { className: 'rev2' }),
    rev3: el('div', { className: 'rev3' }),
    grid: el('div', { className: 'grid' }),
    table: el('div', { className: 'table' }),
    calc: el('div', { className: 'calc' }),
    anim: el('div', { className: 'anim' }),
    text: el('div', { className: 'text' }),
    inheritParent: el('div', { className: 'inherit-parent' }),
    inheritChild: el('div', { className: 'inherit-child' }),
    pseudo: el('div', { className: 'pseudo', attributes: { 'data-x': 'v' } }),
    inline: el('div', {
      className: 'inline',
      style: {
        color: '#123456',
        width: '33px',
        height: '44px',
        display: 'inline-block',
        'font-size': '21px',
        'padding-top': '2px',
        'background-color': '#ff00ff',
        'border-top-width': '3px',
        'border-top-style': 'dashed',
        opacity: '0.5',
      },
    }),
    plain: el('div'),
    fail: el('div', { className: 'fail' }),
  };
  append(nodes.inheritParent, nodes.inheritChild);
  const root = doc([
    nodes.all,
    nodes.rev2,
    nodes.rev3,
    nodes.grid,
    nodes.table,
    nodes.calc,
    nodes.anim,
    nodes.text,
    nodes.inheritParent,
    nodes.pseudo,
    nodes.inline,
    nodes.plain,
    nodes.fail,
  ]);
  const resolver = new StyleResolver({ defaultFontSize: 16, uaDefaults: true });
  resolver.setRules(RULES);
  const res = resolver.resolveTree(root, { viewport: VIEWPORT });
  return { nodes, root, resolver, res };
}

test('M472 computed-field bag defaults equal a fresh legacy StyleRecord', () => {
  const direct = buildStyleRecordV2FromComputed(
    createComputedFieldBag(),
    createStyleRecordV2EmitContext(),
  );
  const legacy = buildStyleRecordV2FromResolved({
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
  }, createStyleRecordV2EmitContext());
  assert.deepEqual(Array.from(direct), Array.from(legacy), 'bag defaults emit the legacy default row');
});

test('M472 direct v2 rows equal the legacy path word-for-word across the rule matrix', () => {
  const { nodes, root, resolver, res } = setup();
  const elements = collectElements(root);
  const pseudoElements = ['::before', '::after', '::selection'];
  const pseudoEntries = [];
  for (const pe of pseudoElements) {
    if (resolver.resolvePseudo(nodes.pseudo, pe, { viewport: VIEWPORT })) pseudoEntries.push([nodes.pseudo, pe]);
  }

  const legacyContext = createStyleRecordV2EmitContext();
  const directContext = createStyleRecordV2EmitContext();
  const legacySnapshotContext = createStyleRecordV2EmitContext();

  for (const node of elements) {
    const label = node.className || 'plain';
    if (node === nodes.fail) {
      assert.equal(resolver.getStyleRecordV2(node), null, 'unrepresentable node yields null v2 row');
      const recorded = resolver.getStyleRecordV2Error(node);
      assert.ok(recorded instanceof RangeError, 'unrepresentable node records the emitter error');
      const entry = resolver._lookupSideEntry(node);
      assert.throws(
        () => buildStyleRecordV2FromComputed(entry.computedBag, createStyleRecordV2EmitContext()),
        (err) => err instanceof RangeError && err.message === recorded.message,
        'direct builder fails closed with the same error message',
      );
      assert.throws(
        () => buildStyleRecordV2FromResolved(
          legacySnapshot(resolver, node, res, undefined),
          createStyleRecordV2EmitContext(),
        ),
        (err) => err instanceof RangeError && err.message === recorded.message,
        'legacy builder fails closed with the same error message',
      );
      assert.throws(
        () => emitStyleRecordV2ForNode(resolver, node, { viewport: VIEWPORT }),
        (err) => err instanceof RangeError && err.message === recorded.message,
        'legacy bridge fails closed with the same error message',
      );
      continue;
    }

    const runtimeRow = resolver.getStyleRecordV2(node);
    assert.ok(runtimeRow instanceof Uint32Array, `${label}: runtime row`);
    assert.equal(runtimeRow.length, 128, `${label}: 128 words`);
    assert.equal(resolver.getStyleRecordV2Error(node), null, `${label}: no emit error`);
    assert.deepEqual(Array.from(res.stylesV2.get(node)), Array.from(runtimeRow), `${label}: resolveTree stylesV2 mirrors getStyleRecordV2`);

    const entry = resolver._lookupSideEntry(node);
    assert.ok(entry && entry.computedBag, `${label}: entry carries the computed-field bag`);

    const directRow = buildStyleRecordV2FromComputed(entry.computedBag, directContext);
    assert.deepEqual(Array.from(runtimeRow), Array.from(directRow), `${label}: runtime row equals direct buildStyleRecordV2FromComputed`);

    const snapshotRow = buildStyleRecordV2FromResolved(
      legacySnapshot(resolver, node, res, undefined),
      legacySnapshotContext,
    );
    assert.deepEqual(Array.from(runtimeRow), Array.from(snapshotRow), `${label}: runtime row equals legacy buildStyleRecordV2FromResolved snapshot`);

    const bridgeRow = emitStyleRecordV2ForNode(resolver, node, { viewport: VIEWPORT, context: legacyContext });
    assert.deepEqual(Array.from(runtimeRow), Array.from(bridgeRow), `${label}: runtime row equals legacy emitStyleRecordV2ForNode`);
  }

  for (const [node, pe] of pseudoEntries) {
    const label = `${node.className}${pe}`;
    const runtimeRow = resolver.getStyleRecordV2(node, pe);
    assert.ok(runtimeRow instanceof Uint32Array, `${label}: runtime pseudo row`);
    assert.equal(resolver.getStyleRecordV2Error(node, pe), null, `${label}: no emit error`);
    const entry = resolver._lookupSideEntry(node, pe);
    assert.ok(entry && entry.computedBag, `${label}: pseudo entry carries the computed-field bag`);
    const directRow = buildStyleRecordV2FromComputed(entry.computedBag, directContext);
    assert.deepEqual(Array.from(runtimeRow), Array.from(directRow), `${label}: pseudo runtime row equals direct builder`);
    const snapshotRow = buildStyleRecordV2FromResolved(
      legacySnapshot(resolver, node, res, pe),
      legacySnapshotContext,
    );
    assert.deepEqual(Array.from(runtimeRow), Array.from(snapshotRow), `${label}: pseudo runtime row equals legacy snapshot`);
    const bridgeRow = emitStyleRecordV2ForNode(resolver, node, { viewport: VIEWPORT, pseudoElement: pe, context: legacyContext });
    assert.deepEqual(Array.from(runtimeRow), Array.from(bridgeRow), `${label}: pseudo runtime row equals legacy bridge`);
  }

  assert.deepEqual(
    Array.from(encodeSideTablesV2(legacyContext.tables)),
    Array.from(encodeSideTablesV2(resolver.getStyleRecordV2SideTables())),
    'legacy bridge and runtime typed side tables encode byte-identically',
  );
  assert.deepEqual(
    Array.from(encodeSideTablesV2(directContext.tables)),
    Array.from(encodeSideTablesV2(resolver.getStyleRecordV2SideTables())),
    'direct builder and runtime typed side tables encode byte-identically',
  );
  assert.deepEqual(
    Array.from(encodeSideTablesV2(legacySnapshotContext.tables)),
    Array.from(encodeSideTablesV2(resolver.getStyleRecordV2SideTables())),
    'legacy snapshot and runtime typed side tables encode byte-identically',
  );
});

test('M472 schema rev selection and layout/paint word coverage stay unchanged', () => {
  const { nodes, resolver } = setup();
  const rows = new Map();
  for (const [name, node] of Object.entries(nodes)) rows.set(name, resolver.getStyleRecordV2(node));

  const plain = rows.get('plain');
  assert.equal(plain[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, 'plain stays rev1');
  assert.equal(plain[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
  assert.equal(plain[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);

  const rev2 = rows.get('rev2');
  assert.equal(rev2[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2, 'extras row stays rev2');
  assert.notEqual(rev2[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
  assert.notEqual(rev2[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
  const rev2Decoded = decodeStyleRecordV2Strict(rev2);
  assert.equal(rev2Decoded.mixBlendModeKeyword, 'multiply');
  assert.equal(rev2Decoded.isolationKeyword, 'isolate');

  const rev3 = rows.get('rev3');
  assert.equal(rev3[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V3, 'background-clip:text stays rev3');
  assert.notEqual(rev3[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const rev3Decoded = decodeStyleRecordV2Strict(rev3);
  assert.equal(rev3Decoded.backgroundClipText, true);

  const all = rows.get('all');
  assert.equal(all[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, 'rich row has no extras');
  assert.equal(all[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.flex);
  assert.equal(all[STYLE_V2_WORD.POSITION], STYLE_V2_ENUM.position.relative);
  assert.equal(all[STYLE_V2_WORD.BOX_SIZING], STYLE_V2_ENUM.boxSizing['border-box']);
  assert.equal(all[STYLE_V2_WORD.OVERFLOW_X], STYLE_V2_ENUM.overflow.hidden);
  assert.equal(all[STYLE_V2_WORD.OVERFLOW_Y], STYLE_V2_ENUM.overflow.auto);
  assert.equal(all[STYLE_V2_WORD.FLEX_DIRECTION], STYLE_V2_ENUM.flexDirection.column);
  assert.equal(all[STYLE_V2_WORD.FLEX_WRAP], STYLE_V2_ENUM.flexWrap.wrap);
  assert.equal(all[STYLE_V2_WORD.JUSTIFY_CONTENT], STYLE_V2_ENUM.alignment['space-between']);
  assert.equal(all[STYLE_V2_WORD.ALIGN_ITEMS], STYLE_V2_ENUM.alignment.center);
  assert.equal(all[STYLE_V2_WORD.TEXT_ALIGN], STYLE_V2_ENUM.textAlign.center);
  assert.equal(all[STYLE_V2_WORD.WHITE_SPACE], STYLE_V2_ENUM.whiteSpace['pre-wrap']);
  assert.equal(all[STYLE_V2_PAINT_WORD.BORDER_STYLE], BORDER_STYLE.SOLID);
  for (const kind of ['shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters', 'backgroundLayers', 'animations', 'textExtras', 'images']) {
    assert.notEqual(all[SIDE_TABLE_REF_WORD[kind]], 0, `all: ${kind} side ref populated`);
  }

  const grid = rows.get('grid');
  assert.equal(grid[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.grid);
  assert.notEqual(grid[SIDE_TABLE_REF_WORD.gridTracks], 0, 'grid: gridTracks side ref populated');
  assert.equal(grid[STYLE_V2_WORD.ALIGN_SELF], STYLE_V2_ENUM.alignment.start);
  assert.equal(grid[STYLE_V2_WORD.JUSTIFY_ITEMS], STYLE_V2_ENUM.alignment.center);
  assert.equal(grid[STYLE_V2_WORD.JUSTIFY_SELF], STYLE_V2_ENUM.alignment.end);

  const table = rows.get('table');
  assert.equal(table[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.block, 'table-internal display degrades to block');
  assert.notEqual(table[SIDE_TABLE_REF_WORD.tableStyles], 0, 'table: tableStyles side ref populated');

  const anim = rows.get('anim');
  assert.notEqual(anim[SIDE_TABLE_REF_WORD.animations], 0, 'anim: animations side ref populated');

  const text = rows.get('text');
  assert.notEqual(text[SIDE_TABLE_REF_WORD.textExtras], 0, 'text: textExtras side ref populated');

  const inline = rows.get('inline');
  assert.equal(inline[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display['inline-block'], 'inline style display applied');

  const child = rows.get('inheritChild');
  assert.equal(child[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(resolver.getStyleRecordV2Error(nodes.inheritChild), null);
});
