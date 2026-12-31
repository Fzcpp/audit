/**
 * M495 StyleRecord v2 emitter computed-only pins (kernel path):
 *   - `src/air-style/style-record-v2-emit.mjs` carries ZERO v1 80-word slot
 *     reads (`readStyleF32(` / `readStyleU32(` / `readStyleI32(`) and no
 *     legacy slot table constants;
 *   - kernel-resolved rows are valid 128-word v2 rows decodable by
 *     `decodeStyleRecordV2Strict` / `decodeStyleRecordV2Fields`, with typed
 *     side tables that binary round-trip identically and intern the expected
 *     transforms/shadows/backgroundLayers side refs;
 *   - `buildStyleRecordV2FromResolved` fails closed with a typed
 *     `StyleRecordV2EmitError` (`STYLE_V2_EMIT_ERROR.V1_RECORD_SNAPSHOT_UNSUPPORTED`)
 *     for legacy resolved snapshots — it never reads `.record` v1 slots;
 *   - a snapshot without a computedBag fails closed with
 *     `STYLE_V2_EMIT_ERROR.COMPUTED_BAG_MISSING`, and a direct
 *     `buildStyleRecordV2FromComputed` build is deterministic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  STYLE_V2_EMIT_ERROR,
  StyleRecordV2EmitError,
  buildStyleRecordV2FromComputed,
  buildStyleRecordV2FromResolved,
  createComputedFieldBag,
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import { doc, el } from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const EMIT_SOURCE_PATH = fileURLToPath(new URL('../../src/air-style/style-record-v2-emit.mjs', import.meta.url));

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

test('M495 emitter module carries zero v1 80-word slot reads', () => {
  const source = readFileSync(EMIT_SOURCE_PATH, 'utf8');
  assert.equal(/readStyleF32\s*\(/.test(source), false, 'readStyleF32( call sites must be gone');
  assert.equal(/readStyleU32\s*\(/.test(source), false, 'readStyleU32( call sites must be gone');
  assert.equal(/readStyleI32\s*\(/.test(source), false, 'readStyleI32( call sites must be gone');
  assert.equal(/STYLE_U32/.test(source), false, 'STYLE_U32 legacy slot table must not be referenced');
  assert.equal(/LEGACY_LENGTH_SLOTS|MARGIN_SLOTS|computedBagFromResolved/.test(source), false, 'legacy slot tables and the v1-to-bag normalizer must be deleted');
  assert.equal(source.includes('\r'), false, 'emit module must keep LF line endings');
});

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
      const fields = decodeStyleRecordV2Fields(words, roundTripped);
      assert.equal(fields.schemaRev, words[0], `${label}: decoded view schema rev`);
      assert.ok(fields.enums.display >= 0, `${label}: decoded display enum`);
      assert.ok(fields.scalars.fontSize.value > 0, `${label}: decoded fontSize scalar`);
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

test('M495 buildStyleRecordV2FromResolved fails closed with a typed error (never reads .record)', () => {
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const legacyRecord = new Uint32Array(80);
  const legacySnapshot = { record: legacyRecord, viewport: VIEWPORT };

  assert.throws(
    () => buildStyleRecordV2FromResolved(legacySnapshot, context),
    (err) => err instanceof StyleRecordV2EmitError
      && err instanceof TypeError
      && err.code === STYLE_V2_EMIT_ERROR.V1_RECORD_SNAPSHOT_UNSUPPORTED
      && err.field === 'record',
    'legacy snapshot throws typed V1_RECORD_SNAPSHOT_UNSUPPORTED',
  );
  assert.throws(
    () => buildStyleRecordV2FromResolved(null),
    (err) => err instanceof StyleRecordV2EmitError
      && err instanceof TypeError
      && err.code === STYLE_V2_EMIT_ERROR.COMPUTED_BAG_MISSING,
    'null input fails closed with the typed error',
  );
  assert.throws(
    () => buildStyleRecordV2FromResolved({}),
    (err) => err instanceof StyleRecordV2EmitError
      && err instanceof TypeError
      && err.code === STYLE_V2_EMIT_ERROR.COMPUTED_BAG_MISSING,
    'snapshot without computedBag fails closed with COMPUTED_BAG_MISSING',
  );

  // Computed-bag wrapper: a caller passing a computed bag (directly or wrapped
  // as `{ computedBag }`) emits the same row as the direct builder.
  const bag = createComputedFieldBag();
  const contextA = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const contextB = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const direct = buildStyleRecordV2FromComputed(bag, contextA);
  const wrapped = buildStyleRecordV2FromResolved({ computedBag: bag }, contextB);
  assert.deepEqual(Array.from(wrapped), Array.from(direct), 'computed-bag wrapper matches the direct builder');
  assert.equal(direct[STYLE_V2_WORD.SCHEMA_REV], 1, 'default computed bag emits rev1');
});

test('M495 emitStyleRecordV2ForNode fails closed for a resolver without computed bags', () => {
  const harness = createKernelTestHarness([{ selector: '.plain', declarations: { width: '10px' } }]);
  try {
    const node = el('div', { className: 'plain' });
    harness.resolveTree(doc([node]), { viewport: VIEWPORT });
    assert.throws(
      () => emitStyleRecordV2ForNode(harness, node, { viewport: VIEWPORT }),
      (err) => err instanceof StyleRecordV2EmitError
        && err.code === STYLE_V2_EMIT_ERROR.COMPUTED_BAG_MISSING
        && err.field === 'resolver',
      'kernel facade without _lookupSideEntry throws typed COMPUTED_BAG_MISSING',
    );
  } finally {
    harness.dispose();
  }
});
