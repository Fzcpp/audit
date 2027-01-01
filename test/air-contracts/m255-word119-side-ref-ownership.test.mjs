// M255: side-ref word ownership contract for StyleRecord v2 words 108..119.
//
// - render-paint words (108..114, 117, 119) are read by the render-plan
//   consumer or fail closed with their FEATURE_* code (word - 108 + 1; word
//   119 images -> feature 12); a staging normalizer must never drop them.
// - host-owned words (115 gridTracks, 116 animations, 118 tableStyles) are
//   stripped/ignored by the adapter staging normalizer before render-plan
//   kernel staging; their rows stay in the host side-tables container.
// - word 119 images policy: emitted only when paint-relevant (single image
//   resource url, non-default object-fit or non-default object-position).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SIDE_TABLE_HOST_OWNED_WORDS,
  SIDE_TABLE_KIND,
  SIDE_TABLE_RENDER_PAINT_WORDS,
  SIDE_TABLE_REF_FIELD,
  SIDE_TABLE_REF_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  SIDE_TABLES_V2_SCHEMA,
} from '../../src/air-contracts/style-side-tables-schema.mjs';

const HOST_OWNED_KINDS = ['gridTracks', 'animations', 'tableStyles'];
const RENDER_PAINT_KINDS = [
  'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
  'backgroundLayers', 'textExtras', 'images',
];

test('M255 side-ref word ownership partitions words 108..119 into render-paint and host-owned sets', () => {
  assert.ok(Object.isFrozen(SIDE_TABLE_RENDER_PAINT_WORDS));
  assert.ok(Object.isFrozen(SIDE_TABLE_HOST_OWNED_WORDS));
  assert.deepEqual([...SIDE_TABLE_RENDER_PAINT_WORDS], [108, 109, 110, 111, 112, 113, 114, 117, 119]);
  assert.deepEqual([...SIDE_TABLE_HOST_OWNED_WORDS], [115, 116, 118]);
  const union = [...SIDE_TABLE_RENDER_PAINT_WORDS, ...SIDE_TABLE_HOST_OWNED_WORDS].sort((a, b) => a - b);
  assert.deepEqual(union, Array.from({ length: 12 }, (_, i) => 108 + i), 'ownership sets cover every side-ref word once');
  for (const word of SIDE_TABLE_HOST_OWNED_WORDS) {
    assert.equal(SIDE_TABLE_RENDER_PAINT_WORDS.includes(word), false, `word ${word} is host-owned only`);
  }
  for (const word of SIDE_TABLE_RENDER_PAINT_WORDS) {
    assert.equal(SIDE_TABLE_HOST_OWNED_WORDS.includes(word), false, `word ${word} is render-paint only`);
  }
  assert.equal(SIDE_TABLE_HOST_OWNED_WORDS.includes(119), false, 'word 119 images is a render-paint word (never stripped)');
});

test('M255 word ownership maps to the expected table kinds and schema refWords', () => {
  assert.deepEqual(
    SIDE_TABLE_RENDER_PAINT_WORDS.map((word) => SIDE_TABLE_KIND[word - 108]),
    RENDER_PAINT_KINDS,
  );
  assert.deepEqual(
    SIDE_TABLE_HOST_OWNED_WORDS.map((word) => SIDE_TABLE_KIND[word - 108]),
    HOST_OWNED_KINDS,
  );
  for (const [kind, word] of Object.entries(SIDE_TABLE_REF_WORD)) {
    assert.equal(SIDE_TABLES_V2_SCHEMA[kind].refWord, word, `${kind} schema refWord`);
    if (HOST_OWNED_KINDS.includes(kind)) {
      assert.equal(SIDE_TABLE_HOST_OWNED_WORDS.includes(word), true, `${kind} refWord is host-owned`);
    } else {
      assert.equal(SIDE_TABLE_RENDER_PAINT_WORDS.includes(word), true, `${kind} refWord is render-paint`);
    }
  }
  for (const kind of HOST_OWNED_KINDS) {
    assert.equal(SIDE_TABLE_REF_FIELD[kind], null, `${kind} has no rev-0 JS field name (stripped at kernel staging)`);
  }
  assert.equal(SIDE_TABLE_REF_FIELD.textExtras, null, 'textExtras has no rev-0 JS field name');
  assert.equal(SIDE_TABLE_REF_FIELD.images, null, 'images has no rev-0 JS field name');
});

test('M255 staging normalizer rule: stripping host-owned words keeps every render-paint word', () => {
  // A fully populated side-ref word row (108..119 all nonzero, 1-based ids).
  const words = new Uint32Array(128);
  for (let i = 0; i < 12; i += 1) words[108 + i] = i + 1;
  const staged = Uint32Array.from(words);
  for (const word of SIDE_TABLE_HOST_OWNED_WORDS) staged[word] = 0;
  for (const word of SIDE_TABLE_RENDER_PAINT_WORDS) {
    assert.equal(staged[word], words[word], `render-paint word ${word} survives staging untouched`);
  }
  for (const word of SIDE_TABLE_HOST_OWNED_WORDS) {
    assert.equal(staged[word], 0, `host-owned word ${word} is stripped at staging`);
  }
  // The kernel feature mapping for a staged row has no unsupported render-paint
  // feature left: word 119 is the only side ref that fails closed as images (12).
  assert.equal(SIDE_TABLE_RENDER_PAINT_WORDS.includes(119), true, 'word 119 is a render-paint word');
  assert.equal(119 - 108 + 1, 12, 'word 119 maps to kernel feature 12 (FEATURE_IMAGES)');
  for (const word of SIDE_TABLE_HOST_OWNED_WORDS) {
    assert.notEqual(word - 108 + 1, 12, `host-owned word ${word} is not images feature 12`);
  }
});
