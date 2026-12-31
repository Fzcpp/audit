// M455: StyleRecord v2 rev 3 (`background-clip: text`, word 126 bit 20)
// emission on the style kernel path.
//
// Pins:
//   - the kernel path (`resolveTree` -> `getStyleRecordV2`) emits schema rev 3
//     for the single keyword `background-clip: text` (trimmed / case-insensitive),
//     with word 126 bit 20 set and rev2 extras preserved;
//   - rows without `background-clip: text` stay rev 1 / rev 2 (bit 20 clear);
//     comma-list forms do not set bit 20 (single-keyword rule);
//   - `packStyleRecordV2Rev2Extras` packs bit 20 only for the `text` keyword.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  extrasRev2FromEffective,
  packStyleRecordV2Rev2Extras,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const RULES = [
  { selector: '.clip', declarations: { 'background-clip': 'text', width: '123px', height: '45px' } },
  { selector: '.clip-fill', declarations: { 'background-clip': 'text', 'text-fill-color': '#112233' } },
  { selector: '.clip-grad', declarations: { 'background-clip': 'text', 'text-gradient': 'linear-gradient(red, blue)' } },
  { selector: '.clip-upper', declarations: { 'background-clip': 'TEXT' } },
  {
    selector: '.clip-extra',
    declarations: {
      'background-clip': 'text',
      'mix-blend-mode': 'multiply',
      isolation: 'isolate',
      'text-decoration': 'underline',
    },
  },
  { selector: '.rev2', declarations: { 'mix-blend-mode': 'multiply' } },
  { selector: '.plain', declarations: { color: '#445566' } },
];

const CLASSES = ['clip', 'clip-fill', 'clip-grad', 'clip-upper', 'clip-extra', 'rev2', 'plain'];

test('M455 kernel resolver emits rev3 for background-clip:text', () => {
  const harness = createKernelTestHarness(RULES, { defaultFontSize: 16, uaDefaults: true });
  try {
    const nodes = CLASSES.map((className) => el('div', { className }));
    const root = doc(nodes);
    const res = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(res.nodeErrors.length, 0, 'no kernel row errors');
    assert.equal(harness.report().schemaRev, 3, 'unified core negotiates rev3');
    const tables = harness.getStyleRecordV2SideTables();
    const gradientCount = Array.isArray(tables.gradients) ? tables.gradients.length : 0;

    for (const node of nodes) {
      const runtimeRow = harness.getStyleRecordV2(node);
      assert.ok(runtimeRow instanceof Uint32Array, `${node.className}: runtime row`);
      assert.equal(harness.getStyleRecordV2Error(node), null, `${node.className}: no emit error`);
      assert.equal(runtimeRow, res.stylesV2.get(node), `${node.className}: stylesV2 equals getStyleRecordV2`);
      const decoded = decodeStyleRecordV2Strict(runtimeRow, { gradientRegistrySize: gradientCount });
      assert.equal(decoded.schemaRev, runtimeRow[STYLE_V2_WORD.SCHEMA_REV]);
      if (node.className.startsWith('clip')) {
        assert.equal(runtimeRow[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V3, `${node.className}: rev3`);
        assert.notEqual(
          runtimeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
          0,
          `${node.className}: word 126 bit 20 set`,
        );
        assert.equal(decoded.backgroundClipText, true, `${node.className}: bit 20 decodes`);
        assert.equal(decoded.backgroundClipKeyword, 'text');
      } else {
        // Extras-only rows under a rev3 kernel tree carry rev3 word 0 with
        // bit 20 clear; extras-free rows stay rev1.
        assert.equal(
          runtimeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
          0,
          `${node.className}: bit 20 clear`,
        );
        assert.equal(decoded.backgroundClipText, false);
        if (node.className === 'plain') {
          assert.equal(runtimeRow[0], STYLE_RECORD_V2_SCHEMA_REV_V1, 'extras-free row stays rev1');
        }
      }
    }

    const byClass = new Map(nodes.map((node) => [node.className, harness.getStyleRecordV2(node)]));
    assert.equal(byClass.get('plain')[0], STYLE_RECORD_V2_SCHEMA_REV_V1, 'extras-free row stays rev1');
    // The kernel tree is rev3, so an extras-only row carries the tree rev
    // with its rev2 payload words intact (bit 20 clear).
    assert.equal(byClass.get('rev2')[0], STYLE_RECORD_V2_SCHEMA_REV_V3, 'extras-only row carries the rev3 tree rev');
    assert.equal(byClass.get('rev2')[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
    assert.notEqual(byClass.get('clip-grad')[STYLE_V2_REV2_WORD.EXTRAS_REF], 0, 'clip-grad interns a gradient row');
    assert.notEqual(
      byClass.get('clip-grad')[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT,
      0,
      'text gradient presence bit stays set alongside bit 20',
    );
    const extra = decodeStyleRecordV2Strict(byClass.get('clip-extra'));
    assert.equal(extra.mixBlendModeKeyword, 'multiply');
    assert.equal(extra.isolationKeyword, 'isolate');
    assert.equal(extra.textDecoration.underline, true);
    assert.equal(extra.backgroundClipText, true);
  } finally {
    harness.dispose();
  }
});

test('M455 single-keyword rule: list background-clip forms never set bit 20', () => {
  const harness = createKernelTestHarness([
    { selector: '.list', declarations: { 'background-clip': 'border-box, text' } },
    { selector: '.padded', declarations: { 'background-clip': '  TEXT  ' } },
  ], { defaultFontSize: 16, uaDefaults: true });
  try {
    const listNode = el('div', { className: 'list' });
    const paddedNode = el('div', { className: 'padded' });
    const root = doc([listNode, paddedNode]);
    harness.resolveTree(root, { viewport: VIEWPORT });
    const listRow = harness.getStyleRecordV2(listNode);
    const paddedRow = harness.getStyleRecordV2(paddedNode);
    assert.ok(listRow instanceof Uint32Array, 'list row still emits');
    assert.equal(
      listRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      0,
      'comma-list form does not set bit 20',
    );
    assert.notEqual(listRow[0], STYLE_RECORD_V2_SCHEMA_REV_V3, 'list form stays non-rev3');
    assert.equal(paddedRow[0], STYLE_RECORD_V2_SCHEMA_REV_V3, 'trimmed upper-case TEXT emits rev3');
    assert.notEqual(
      paddedRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      0,
      'trimmed TEXT sets bit 20',
    );
  } finally {
    harness.dispose();
  }
});

test('M455 packStyleRecordV2Rev2Extras packs bit 20 only for the text keyword', () => {
  const none = packStyleRecordV2Rev2Extras({ backgroundClip: 'border-box' }, 0);
  assert.equal(none.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const text = packStyleRecordV2Rev2Extras({ backgroundClip: ' Text ' }, 0);
  assert.notEqual(text.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const list = packStyleRecordV2Rev2Extras({ backgroundClip: 'border-box, text' }, 0);
  assert.equal(list.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const combined = packStyleRecordV2Rev2Extras({
    backgroundClip: 'text',
    mixBlendMode: 'multiply',
    textDecoration: 'underline',
  }, 2);
  assert.equal(combined.flags & 0x1f, 1, 'mixBlendMode multiply preserved');
  assert.equal(combined.flags & (1 << 10), 1 << 10, 'textGradient presence preserved');
  assert.equal(combined.textGradientRef, 2);
  assert.notEqual(combined.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const effective = {
    get(prop) {
      if (prop === 'background-clip') return 'text';
      return undefined;
    },
  };
  assert.equal(extrasRev2FromEffective(effective, false).backgroundClip, 'text');
});

test('M455 rev2 extras stay rev2 when the pack carries no rev3 bit', () => {
  // Sanity: an extras-only payload never flips to rev3 by itself.
  const rev2 = packStyleRecordV2Rev2Extras({ mixBlendMode: 'multiply' }, 0);
  assert.equal(rev2.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV_V2, 2);
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV_V3, 3);
});
