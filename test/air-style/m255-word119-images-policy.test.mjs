// M255: StyleRecord v2 word 119 (images) emission policy.
//
// The resolver computedBox side channel is `relevant` for every box-extras
// declaration (shadows, transform/transform-origin, clip-path,
// filter/backdrop-filter, background-clip, text extras, animation/transition),
// so the emitter used to intern an images row and set word 119 whenever
// boxPresent — making real resolver rows trip the render-plan kernel's
// FEATURE_IMAGES (12) fail-closed check even for boxes that are not images
// at all.
//
// Policy under test: word 119 + images row only when an actual single image
// resource url exists, object-fit is non-default (not `fill`) or
// object-position is non-default (not `50% 50%` / center). Every other
// computedBox.relevant box keeps word 119 == 0 and interns no images row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_POSITION_KEYWORD,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import { SIDE_V2_AXIS_KIND, SIDE_V2_UNIT } from '../../src/air-contracts/style-side-tables-core.mjs';
import { SIDE_TABLE_HOST_OWNED_WORDS } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  RENDER_PLAN_BRIDGE_FEATURE_NAME,
  createRenderPlanBridge,
  encodeRenderPlanSnapshot,
} from '../../src/air-kernel-bridge/render-plan-bridge.mjs';
import { doc, el } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KERNEL_WASM = path.resolve(
  HERE,
  '../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm',
);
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
  const resolver = new StyleResolver().setRules(
    names.map((name) => ({ selector: `.${name}`, declarations: rules[name] })),
  );
  const root = doc(nodes);
  resolver.resolveTree(root, { viewport: VP });
  return { resolver, nodes, byName: new Map(nodes.map((node) => [node.className, node])) };
}

function decodedWords(resolver, node, decodedTables) {
  const words = resolver.getStyleRecordV2(node);
  const tables = decodedTables || decodeSideTablesV2(encodeSideTablesV2(resolver.getStyleRecordV2SideTables()));
  return { words, view: decodeStyleRecordV2Fields(words, tables), decodedTables: tables };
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

test('M255 real resolver: non-image box extras keep word 119 == 0 and intern no images row', () => {
  const { resolver, byName } = resolveRules(NON_IMAGE_RULES);
  const tables = resolver.getStyleRecordV2SideTables();
  const decodedTables = decodeSideTablesV2(encodeSideTablesV2(tables));
  for (const name of Object.keys(NON_IMAGE_RULES)) {
    const node = byName.get(name);
    const { words, view } = decodedWords(resolver, node, decodedTables);
    assert.equal(resolver.getStyleRecordV2Error(node), null, `${name}: emits cleanly`);
    assert.equal(words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, `${name}: word 119 == 0`);
    assert.equal(view.sideRefs.images, 0, `${name}: decoded images ref 0`);
    assert.equal(view.side.images, null, `${name}: no images row`);
    const bridgeWords = emitStyleRecordV2ForNode(resolver, node, { viewport: VP });
    assert.equal(bridgeWords[SIDE_TABLE_REF_WORD.images] >>> 0, 0, `${name}: bridge emitter word 119 == 0`);
    const staged = stripHostOwnedWords(words);
    assert.equal(kernelSideRefFeature(staged, true), 0, `${name}: abi-v2 kernel side-ref scan is clear`);
    assert.notEqual(kernelSideRefFeature(staged, false), 12, `${name}: default-profile scan never yields FEATURE_IMAGES`);
  }
  assert.equal(tables.images.length, 0, 'no images row interned for any non-image box');

  // The other box-extras rows still exist; only the spurious images row is gone.
  const word = (name, kind) => resolver.getStyleRecordV2(byName.get(name))[SIDE_TABLE_REF_WORD[kind]] >>> 0;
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
    assert.notEqual(word(name, 'textExtras'), 0, `${name}: computedBox stays relevant and keeps textExtras`);
  }
});

test('M255 real resolver: non-default object-fit/object-position and image urls keep word 119 + images row', () => {
  const { resolver, byName } = resolveRules(IMAGE_RULES);
  const tables = resolver.getStyleRecordV2SideTables();
  const decodedTables = decodeSideTablesV2(encodeSideTablesV2(tables));
  const view = (name) => decodedWords(resolver, byName.get(name), decodedTables);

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
});

test('M255 kernel consumer: real resolver rows no longer trip FEATURE_IMAGES for non-image boxes; true image rows still do', () => {
  assert.equal(RENDER_PLAN_BRIDGE_FEATURE_NAME[12], 'images');
  assert.equal(existsSync(KERNEL_WASM), true, 'committed render-plan kernel dist exists');
  const bridge = createRenderPlanBridge({ wasmBytes: readFileSync(KERNEL_WASM) });
  // The committed default-feature kernel accepts rev0 records only; strip the
  // rev1 overlay (word 0 + 120..125) for staging, keeping every layout/paint
  // word and all side-ref words 108..119 from the real resolver row untouched.
  const stageRev0 = (words) => {
    const row = Uint32Array.from(words);
    row[0] = 0;
    for (let word = 120; word <= 127; word += 1) row[word] = 0;
    return row;
  };
  const buildRow = (words) => bridge.tryBuild(encodeRenderPlanSnapshot({
    viewport: VP,
    nodes: [{ nodeId: 1, kind: 'element', rect: [0, 0, 50, 20], style: stageRev0(words) }],
  }));

  const nonImage = resolveRules(NON_IMAGE_RULES);
  for (const name of Object.keys(NON_IMAGE_RULES)) {
    const words = nonImage.resolver.getStyleRecordV2(nonImage.byName.get(name));
    const result = buildRow(words);
    if (result.ok) {
      assert.equal(name, 'plain', 'only the plain box/background/border row builds on the default-feature kernel');
      assert.ok(result.result.itemCount > 0, 'plain box emits a background/border item');
      continue;
    }
    assert.notEqual(result.error.feature, 12, `${name}: kernel failure is not FEATURE_IMAGES`);
    assert.notEqual(result.error.featureName, 'images', `${name}: kernel failure is not images`);
  }

  const images = resolveRules(IMAGE_RULES);
  for (const name of ['fit', 'pos', 'poskw', 'fitpos', 'url', 'urlfit', 'urldef', 'shadowfit']) {
    const words = images.resolver.getStyleRecordV2(images.byName.get(name));
    assert.notEqual(words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, `${name}: word 119 present`);
    assert.equal(kernelSideRefFeature(stripHostOwnedWords(words), true), 12, `${name}: abi-v2 profile reports FEATURE_IMAGES`);
  }
  bridge.dispose();
});
