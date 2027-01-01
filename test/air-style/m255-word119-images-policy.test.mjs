// M255: StyleRecord v2 word 119 (images) emission policy.
//
// The kernel computed-box side channel is `relevant` for every box-extras
// declaration (shadows, transform/transform-origin, clip-path,
// filter/backdrop-filter, background-clip, text extras, animation/transition),
// so the emitter must not intern an images row and set word 119 whenever
// boxPresent — that would make real rows trip the render-plan kernel's
// FEATURE_IMAGES (12) fail-closed check even for boxes that are not images
// at all.
//
// Policy under test: word 119 + images row only when an actual single image
// resource url exists, object-fit is non-default (not `fill`) or
// object-position is non-default (not `50% 50%` / center). Every other
// box-extras box keeps word 119 == 0 and interns no images row.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_UNIT,
  SIDE_TABLE_HOST_OWNED_WORDS,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables-codec.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 400, height: 300 };
const IMG_URL = 'https://example.com/pic.png';

const NON_IMAGE_RULES = Object.freeze({
  plain: { width: '10px', height: '10px', 'background-color': '#ff0000', border: '1px solid #000000' },
  shadow: { 'box-shadow': '1px 2px 3px rgba(0, 0, 0, 0.5)', 'text-shadow': '0 1px 2px #000000' },
  transform: { transform: 'rotate(10deg)' },
  origin: { 'transform-origin': '10px 20px' },
  clip: { 'clip-path': 'polygon(0 0, 100% 0, 0 100%)' },
  filter: { filter: 'blur(2px)', 'backdrop-filter': 'blur(3px)' },
  text: {
    '-webkit-text-stroke': '2px #000000',
    '-webkit-text-fill-color': '#123456',
    'font-variant-numeric': 'tabular-nums',
    'font-style': 'italic',
    'white-space': 'nowrap',
    'word-break': 'break-all',
    'overflow-wrap': 'anywhere',
    'font-family': '"Test Font", monospace',
  },
  anim: { animation: 'fade 1s', transition: 'opacity .2s' },
  bgclip: { 'background-image': 'linear-gradient(red, blue)', 'background-clip': 'text' },
  deffit: { 'object-fit': 'fill' },
  defpos: { 'object-position': 'center' },
  defpos50: { 'object-position': '50% 50%' },
});

const IMAGE_RULES = Object.freeze({
  fit: { 'object-fit': 'contain' },
  pos: { 'object-position': '25% 75%' },
  poskw: { 'object-position': 'left top' },
  fitpos: { 'object-fit': 'cover', 'object-position': '25% 75%' },
  url: { 'background-image': `url("${IMG_URL}")` },
  urlfit: { 'background-image': `url("${IMG_URL}")`, 'object-fit': 'cover' },
  urldef: {
    'background-image': `url("${IMG_URL}")`,
    'object-fit': 'fill',
    'object-position': '50% 50%',
  },
  shadowfit: { 'box-shadow': '0 0 4px #000000', 'object-fit': 'scale-down' },
  urlmulti: { 'background-image': 'url("https://example.com/a.png"), url("https://example.com/b.png")' },
});

function resolveRules(rules) {
  const names = Object.keys(rules);
  const nodes = names.map((name, i) => {
    const node = el('div', { className: name });
    node.nodeId = i + 1;
    return node;
  });
  const harness = createKernelTestHarness(
    names.map((name) => ({ selector: `.${name}`, declarations: rules[name] })),
  );
  const root = doc(nodes);
  harness.resolveTree(root, { viewport: VP });
  return { harness, nodes, byName: new Map(nodes.map((node) => [node.className, node])) };
}

function decodedWords(harness, node, decodedTables) {
  const words = harness.getStyleRecordV2(node);
  const tables = decodedTables || decodeSideTablesV2(encodeSideTablesV2(asv2Of(harness.getStyleRecordV2SideTables())));
  return { words, view: decodeFields(words, tables), decodedTables: tables };
}

function sideRow(words, tables, kind) {
  const id = words[SIDE_TABLE_REF_WORD[kind]] >>> 0;
  if (id === 0) return null;
  const table = tables[kind];
  return Array.isArray(table) && id <= table.length ? table[id - 1] : null;
}

function decodeFields(words, tables) {
  return {
    sideRefs: { images: words[SIDE_TABLE_REF_WORD.images] >>> 0 },
    side: {
      images: sideRow(words, tables, 'images'),
      backgroundLayers: sideRow(words, tables, 'backgroundLayers'),
    },
  };
}

// The kernel side-tables container also carries the string-pool arrays; the
// ASV2 codec accepts only the 12 declared SIDE_TABLE_KIND tables.
function asv2Of(tables) {
  const out = {};
  for (const kind of SIDE_TABLE_KIND) out[kind] = tables[kind] || [];
  return out;
}

// Mirrors crates/audit-render-plan-kernel/src/style.rs:283-300:
// WORD_SIDE_REF_UNSUPPORTED_FIRST=109..WORD_SIDE_REF_LAST=119 (word 110
// transforms handled separately; the abi-v2 profile consumes 109/111/112/113/
// 114/117) maps the first remaining non-zero word to feature word - 108 + 1,
// so word 119 -> FEATURE_IMAGES 12.
const ABI_V2_SIDE_REF_WORDS = new Set([109, 111, 112, 113, 114, 117]);
function kernelSideRefFeature(words, abiV2) {
  for (let word = 109; word <= 119; word += 1) {
    if (word === 110) continue;
    if (abiV2 && ABI_V2_SIDE_REF_WORDS.has(word)) continue;
    if ((words[word] >>> 0) !== 0) return word - 108 + 1;
  }
  return 0;
}

// Adapter staging normalizer rule: host-owned words 115/116/118 are stripped
// before kernel staging; render-paint words are never touched.
function stripHostOwnedWords(words) {
  const staged = Uint32Array.from(words);
  for (const word of SIDE_TABLE_HOST_OWNED_WORDS) staged[word] = 0;
  return staged;
}

test('M255 kernel rows: non-image box extras keep word 119 == 0 and intern no images row', () => {
  const { harness, byName } = resolveRules(NON_IMAGE_RULES);
  try {
    const tables = asv2Of(harness.getStyleRecordV2SideTables());
    const decodedTables = decodeSideTablesV2(encodeSideTablesV2(tables));
    for (const name of Object.keys(NON_IMAGE_RULES)) {
      const node = byName.get(name);
      const { words, view } = decodedWords(harness, node, decodedTables);
      assert.equal(harness.getStyleRecordV2Error(node), null, `${name}: emits cleanly`);
      assert.equal(words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, `${name}: word 119 == 0`);
      assert.equal(view.sideRefs.images, 0, `${name}: decoded images ref 0`);
      assert.equal(view.side.images, null, `${name}: no images row`);
      const staged = stripHostOwnedWords(words);
      assert.equal(kernelSideRefFeature(staged, true), 0, `${name}: abi-v2 kernel side-ref scan is clear`);
      assert.notEqual(kernelSideRefFeature(staged, false), 12, `${name}: default-profile scan never yields FEATURE_IMAGES`);
    }
    assert.equal(tables.images.length, 0, 'no images row interned for any non-image box');

    // The other box-extras rows still exist; only the spurious images row is gone.
    const word = (name, kind) => harness.getStyleRecordV2(byName.get(name))[SIDE_TABLE_REF_WORD[kind]] >>> 0;
    assert.ok(word('plain', 'shadows') === 0 && word('plain', 'textExtras') === 0, 'plain box has no side refs');
    assert.notEqual(word('shadow', 'shadows'), 0, 'shadow row kept');
    assert.notEqual(word('transform', 'transforms'), 0, 'transform row kept');
    assert.notEqual(word('origin', 'transforms'), 0, 'transform-origin row kept');
    assert.notEqual(word('clip', 'clipShapes'), 0, 'clip row kept');
    assert.notEqual(word('filter', 'filters'), 0, 'filter row kept');
    assert.notEqual(word('filter', 'backdropFilters'), 0, 'backdrop row kept');
    assert.notEqual(word('text', 'textExtras'), 0, 'textExtras row kept');
    assert.notEqual(word('anim', 'animations'), 0, 'animations row kept');
    assert.notEqual(word('bgclip', 'backgroundLayers'), 0, 'backgroundLayers row kept');
    for (const name of ['deffit', 'defpos', 'defpos50']) {
      assert.notEqual(word(name, 'textExtras'), 0, `${name}: computed box stays relevant and keeps textExtras`);
    }
  } finally {
    harness.dispose();
  }
});

test('M255 kernel rows: non-default object-fit/object-position and image urls keep word 119 + images row', () => {
  const { harness, byName } = resolveRules(IMAGE_RULES);
  try {
    const tables = asv2Of(harness.getStyleRecordV2SideTables());
    const decodedTables = decodeSideTablesV2(encodeSideTablesV2(tables));
    const view = (name) => decodedWords(harness, byName.get(name), decodedTables);

    const fit = view('fit');
    assert.notEqual(fit.words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, 'object-fit contain -> word 119');
    assert.equal(fit.view.side.images.objectFit, SIDE_V2_OBJECT_FIT.contain);
    assert.equal(fit.view.side.images.resourceId, 0);
    assert.equal(kernelSideRefFeature(fit.words, true), 12, 'abi-v2 profile reports FEATURE_IMAGES');

    const pos = view('pos');
    assert.notEqual(pos.words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, 'object-position 25% 75% -> word 119');
    assert.equal(pos.view.side.images.objectFit, SIDE_V2_OBJECT_FIT.fill);
    assert.deepEqual(pos.view.side.images.objectPositionX, {
      kind: SIDE_V2_AXIS_KIND.length, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 25,
    });
    assert.deepEqual(pos.view.side.images.objectPositionY, {
      kind: SIDE_V2_AXIS_KIND.length, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 75,
    });

    const poskw = view('poskw');
    assert.notEqual(poskw.words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, 'object-position left top -> word 119');
    assert.deepEqual(poskw.view.side.images.objectPositionX, {
      kind: SIDE_V2_AXIS_KIND.keyword, keyword: SIDE_V2_POSITION_KEYWORD.left, unit: 0, value: 0,
    });
    assert.deepEqual(poskw.view.side.images.objectPositionY, {
      kind: SIDE_V2_AXIS_KIND.keyword, keyword: SIDE_V2_POSITION_KEYWORD.top, unit: 0, value: 0,
    });

    const fitpos = view('fitpos');
    assert.notEqual(fitpos.words[SIDE_TABLE_REF_WORD.images] >>> 0, 0);
    assert.equal(fitpos.view.side.images.objectFit, SIDE_V2_OBJECT_FIT.cover);
    assert.equal(fitpos.view.side.images.objectPositionX.value, 25);
    assert.equal(fitpos.view.side.images.objectPositionY.value, 75);

    const url = view('url');
    const urlWordId = url.words[SIDE_TABLE_REF_WORD.images] >>> 0;
    assert.notEqual(urlWordId, 0, 'background-image url -> word 119');
    assert.ok(url.view.side.images.resourceId > 0, 'image url resource interned');
    assert.equal(url.view.side.images.objectFit, SIDE_V2_OBJECT_FIT.unset);
    assert.equal(url.view.side.images.objectPositionX.kind, SIDE_V2_AXIS_KIND.unset);
    assert.equal(url.view.side.backgroundLayers.layers[0].imageRef, urlWordId, 'single url layer shares the word 119 images row');

    const urlfit = view('urlfit');
    assert.notEqual(urlfit.words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, 'url + object-fit cover -> word 119');
    assert.equal(urlfit.view.side.images.objectFit, SIDE_V2_OBJECT_FIT.cover);
    assert.equal(urlfit.view.side.images.resourceId, url.view.side.images.resourceId, 'same url interns one resource id');

    const urldef = view('urldef');
    assert.notEqual(urldef.words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, 'url keeps the image row even with default fit/position');
    assert.equal(urldef.view.side.images.objectFit, SIDE_V2_OBJECT_FIT.fill);
    assert.equal(urldef.view.side.images.resourceId, url.view.side.images.resourceId);

    const shadowfit = view('shadowfit');
    assert.notEqual(shadowfit.words[SIDE_TABLE_REF_WORD.shadows] >>> 0, 0, 'shadow row kept');
    assert.notEqual(shadowfit.words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, 'shadow + object-fit keeps images row');
    assert.equal(shadowfit.view.side.images.objectFit, SIDE_V2_OBJECT_FIT.scaleDown);

    const urlmulti = view('urlmulti');
    assert.equal(urlmulti.words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, 'multi-url background leaves word 119 at 0');
    assert.equal(urlmulti.view.side.images, null);
    const layers = urlmulti.view.side.backgroundLayers.layers;
    assert.equal(layers.length, 2);
    assert.ok(layers[0].imageRef > 0 && layers[1].imageRef > 0, 'multi-url layers carry their own images rows');
    assert.notEqual(layers[0].imageRef, layers[1].imageRef);
    assert.ok(tables.images.length >= 2, 'per-layer images rows are interned in the table');

    for (const name of ['fit', 'pos', 'poskw', 'fitpos', 'url', 'urlfit', 'urldef', 'shadowfit']) {
      const words = stripHostOwnedWords(view(name).words);
      assert.equal(kernelSideRefFeature(words, true), 12, `${name}: abi-v2 profile reports FEATURE_IMAGES`);
    }
    assert.equal(
      kernelSideRefFeature(stripHostOwnedWords(urlmulti.words), true),
      0,
      'multi-url layer rows stay out of word 119 / the side-ref scan',
    );
  } finally {
    harness.dispose();
  }
});

test('M255 policy: true image rows keep word 119 and map to FEATURE_IMAGES 12; non-image rows never do', () => {
  const nonImage = resolveRules(NON_IMAGE_RULES);
  try {
    for (const name of Object.keys(NON_IMAGE_RULES)) {
      const words = nonImage.harness.getStyleRecordV2(nonImage.byName.get(name));
      assert.equal(kernelSideRefFeature(stripHostOwnedWords(words), true), 0, `${name}: abi-v2 side-ref scan stays clear`);
    }
  } finally {
    nonImage.harness.dispose();
  }
  const images = resolveRules(IMAGE_RULES);
  try {
    for (const name of ['fit', 'pos', 'poskw', 'fitpos', 'url', 'urlfit', 'urldef', 'shadowfit']) {
      const words = images.harness.getStyleRecordV2(images.byName.get(name));
      assert.notEqual(words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, `${name}: word 119 present`);
      assert.equal(kernelSideRefFeature(stripHostOwnedWords(words), true), 12, `${name}: abi-v2 profile reports FEATURE_IMAGES`);
    }
  } finally {
    images.harness.dispose();
  }
});
