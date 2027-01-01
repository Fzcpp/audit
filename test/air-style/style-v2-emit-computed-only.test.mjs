/**
 * M495 StyleRecord v2 kernel emission pins (kernel path):
 *   - kernel-resolved rows are valid 128-word v2 rows decodable by
 *     `decodeStyleRecordV2Strict`, with typed side tables that binary
 *     round-trip identically and intern the expected transforms/shadows/
 *     backgroundLayers side refs;
 *   - resolved rows carry the CSS-spec literal paint/length/scalar values at
 *     their contract words, and repeated resolutions are deterministic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables-codec.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { doc, el } from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const RULES = [
  {
    selector: '.rich',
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
      width: '250px',
      height: '50%',
      'min-width': '20px',
      'max-width': '400px',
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
    selector: '.plain',
    declarations: { width: '10px' },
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
    selector: '.pseudo::selection',
    declarations: {
      color: '#ff0000',
      'background-color': '#ffff00',
    },
  },
];

function collectElements(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#') out.push(node);
  for (const child of node.childNodes || []) collectElements(child, out);
  return out;
}

function asv2Of(tables) {
  const out = {};
  for (const kind of SIDE_TABLE_KIND) out[kind] = tables[kind] || [];
  return out;
}

function roundTripTables(tables) {
  return decodeSideTablesV2(encodeSideTablesV2(asv2Of(tables)));
}

function setup() {
  const nodes = {
    rich: el('div', { className: 'rich' }),
    rev2: el('div', { className: 'rev2' }),
    rev3: el('div', { className: 'rev3' }),
    grid: el('div', { className: 'grid' }),
    table: el('div', { className: 'table' }),
    plain: el('div', { className: 'plain' }),
    pseudo: el('div', { className: 'pseudo', attributes: { 'data-x': 'v' } }),
  };
  const root = doc([
    nodes.rich,
    nodes.rev2,
    nodes.rev3,
    nodes.grid,
    nodes.table,
    nodes.plain,
    nodes.pseudo,
  ]);
  const harness = createKernelTestHarness(RULES, { defaultFontSize: 16, uaDefaults: true });
  const res = harness.resolveTree(root, { viewport: VIEWPORT });
  return { nodes, root, harness, res };
}

test('M495 kernel-resolved rows are valid 128-word v2 rows with typed side tables', () => {
  const { nodes, root, harness, res } = setup();
  try {
    assert.equal(res.nodeErrors.length, 0, 'no kernel row errors');
    const elements = collectElements(root);
    const tables = harness.getStyleRecordV2SideTables();
    const roundTripped = roundTripTables(tables);
    const rows = new Map();

    for (const node of elements) {
      const label = node.className || 'plain';
      const words = harness.getStyleRecordV2(node);
      assert.ok(words instanceof Uint32Array, `${label}: kernel row is a Uint32Array`);
      assert.equal(words.length, 128, `${label}: kernel row is 128 words`);
      assert.equal(words, res.stylesV2.get(node), `${label}: getStyleRecordV2 equals resolveTree stylesV2`);
      assert.equal(harness.getStyleRecordV2Error(node), null, `${label}: no emit error`);

      const decoded = decodeStyleRecordV2Strict(words, {
        expectedTransformPctFlags: words[125],
        gradientRegistrySize: Array.isArray(tables.gradients) ? tables.gradients.length : 0,
      });
      assert.equal(decoded.schemaRev, words[STYLE_V2_WORD.SCHEMA_REV], `${label}: schema rev decodes`);
      assert.ok(readV2F32(words, STYLE_V2_WORD.FONT_SIZE_VALUE) > 0, `${label}: decoded fontSize scalar`);
      for (const kind of SIDE_TABLE_KIND) {
        const ref = words[SIDE_TABLE_REF_WORD[kind]] >>> 0;
        if (ref !== 0) assert.ok(ref <= tables[kind].length, `${label}: ${kind} ref ${ref} resolves`);
      }
      rows.set(node, words);
    }

    assert.equal(rows.size, elements.length, 'every resolved element emitted a row');
    assert.ok(roundTripped.transforms.length > 0, 'runtime typed side tables carry the interned transforms rows');
    assert.ok(roundTripped.backgroundLayers.length > 0, 'runtime typed side tables carry the interned backgroundLayers rows');
    assert.deepEqual(
      Array.from(encodeSideTablesV2(roundTripped)),
      Array.from(encodeSideTablesV2(asv2Of(tables))),
      'kernel side tables binary round-trip through the codec',
    );

    const richWords = rows.get(nodes.rich);
    assert.ok(richWords[SIDE_TABLE_REF_WORD.transforms] > 0, 'rich node carries a transforms side ref');
    assert.ok(richWords[SIDE_TABLE_REF_WORD.shadows] > 0, 'rich node carries a shadows side ref');
    assert.ok(richWords[SIDE_TABLE_REF_WORD.backgroundLayers] > 0, 'rich node carries a backgroundLayers side ref');
    assert.ok(richWords[SIDE_TABLE_REF_WORD.images] > 0, 'rich node carries an images side ref (single url + object-fit/position)');

    const pseudoWords = harness.getStyleRecordV2(nodes.pseudo, '::before');
    assert.ok(pseudoWords instanceof Uint32Array, 'pseudo row is a Uint32Array');
    assert.equal(pseudoWords.length, 128);
    decodeStyleRecordV2Strict(pseudoWords, {
      expectedTransformPctFlags: pseudoWords[125],
      gradientRegistrySize: Array.isArray(tables.gradients) ? tables.gradients.length : 0,
    });
    assert.ok(harness.getStyleRecordV2(nodes.pseudo, '::selection') instanceof Uint32Array, '::selection row resolves');
  } finally {
    harness.dispose();
  }
});

test('M495 kernel rows carry CSS-spec literal layout, paint and extras values at their contract words', () => {
  const { nodes, harness } = setup();
  try {
    const rich = harness.getStyleRecordV2(nodes.rich);
    assert.equal(rich[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.flex, 'display: flex');
    assert.equal(rich[STYLE_V2_WORD.POSITION], STYLE_V2_ENUM.position.relative, 'position: relative');
    assert.equal(rich[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px, 'width 250px unit');
    assert.equal(readV2F32(rich, STYLE_V2_WORD.WIDTH_VALUE), 250, 'width 250px');
    assert.equal(rich[STYLE_V2_WORD.HEIGHT_UNIT], STYLE_V2_UNIT.percent, 'height 50% unit');
    assert.equal(readV2F32(rich, STYLE_V2_WORD.HEIGHT_VALUE), 50, 'height 50%');
    assert.equal(rich[STYLE_V2_WORD.FLEX_DIRECTION], STYLE_V2_ENUM.flexDirection.column, 'flex-direction: column');
    assert.equal(rich[STYLE_V2_WORD.OPACITY_KIND], 1, 'opacity kind set');
    assert.ok(Math.abs(readV2F32(rich, STYLE_V2_WORD.OPACITY_VALUE) - 0.75) < 1e-6, 'opacity 0.75');
    assert.equal(rich[STYLE_V2_WORD.Z_INDEX_KIND], 1, 'z-index integer kind');
    assert.equal(rich[STYLE_V2_WORD.Z_INDEX_VALUE], 7, 'z-index 7');
    assert.equal(rich[STYLE_V2_WORD.TEXT_ALIGN], STYLE_V2_ENUM.textAlign.center, 'text-align: center');
    assert.equal(rich[STYLE_V2_WORD.WHITE_SPACE], STYLE_V2_ENUM.whiteSpace['pre-wrap'], 'white-space: pre-wrap');
    // #112233 = (17, 34, 51) in f32 channels.
    assert.equal(readV2F32(rich, STYLE_V2_PAINT_WORD.COLOR_R), Math.fround(17 / 255), 'color r');
    assert.equal(readV2F32(rich, STYLE_V2_PAINT_WORD.COLOR_G), Math.fround(34 / 255), 'color g');
    assert.equal(readV2F32(rich, STYLE_V2_PAINT_WORD.COLOR_B), Math.fround(51 / 255), 'color b');
    assert.equal(readV2F32(rich, STYLE_V2_PAINT_WORD.COLOR_A), 1, 'color a');
    assert.equal(readV2F32(rich, STYLE_V2_PAINT_WORD.FONT_WEIGHT), 600, 'font-weight 600');
    assert.equal(readV2F32(rich, STYLE_V2_PAINT_WORD.LETTER_SPACING), 1.5, 'letter-spacing 1.5px');

    const rev2 = harness.getStyleRecordV2(nodes.rev2);
    assert.equal(rev2[0], 3, 'extras node carries the kernel rev3 tree schema rev');
    const rev2Decoded = decodeStyleRecordV2Strict(rev2);
    assert.equal(rev2Decoded.mixBlendModeKeyword, 'multiply', 'rev2 mix-blend-mode payload');
    assert.equal(rev2Decoded.isolationKeyword, 'isolate', 'rev2 isolation payload');
    assert.equal(rev2Decoded.textDecoration.keyword, 'underline line-through', 'rev2 text-decoration payload');
    const rev3 = harness.getStyleRecordV2(nodes.rev3);
    assert.equal(rev3[0], 3, 'rev3 node emits schema rev 3');
    assert.equal(rev3[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px, 'rev3 width unit');
    assert.equal(readV2F32(rev3, STYLE_V2_WORD.WIDTH_VALUE), 123, 'rev3 width 123px');
  } finally {
    harness.dispose();
  }
});

test('M495 kernel resolution is deterministic across independent sessions', () => {
  const a = setup();
  const b = setup();
  try {
    for (const node of [a.nodes.rich, a.nodes.rev2, a.nodes.rev3, a.nodes.grid, a.nodes.table, a.nodes.plain]) {
      const label = node.className;
      const other = b.nodes[label];
      const wordsA = a.harness.getStyleRecordV2(node);
      const wordsB = b.harness.getStyleRecordV2(other);
      assert.deepEqual(Array.from(wordsA), Array.from(wordsB), `${label}: identical 128-word row across sessions`);
    }
    assert.deepEqual(
      Array.from(encodeSideTablesV2(asv2Of(a.harness.getStyleRecordV2SideTables()))),
      Array.from(encodeSideTablesV2(asv2Of(b.harness.getStyleRecordV2SideTables()))),
      'identical side-table bytes across sessions',
    );
  } finally {
    a.harness.dispose();
    b.harness.dispose();
  }
});
