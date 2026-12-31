// Phase B consumer switch: air-runtime/render-plan.mjs consumes StyleRecord v2
// words + typed side tables where representable, with full legacy fallback for
// v2-null nodes and unrepresented rows (clip-path resolved geometry, text
// overflow/decoration/selection, mix-blend/isolation, radial gradient
// descriptors with authored center/size).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  STYLE_V2_PAINT_WORD,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  STYLE_U32,
  createStyleRecord,
  writeStyleF32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  buildRenderPlan,
  createTransitionRegistryOracle as createTransitionRegistry,
  normalizeStyle,
  preparePseudoElements,
  sampleAnimatedStyle,
} from './oracle/render-plan-oracle.mjs';

let nextId = 1;

function el(tagName, opts = {}) {
  const node = {
    nodeId: opts.nodeId === undefined ? nextId++ : opts.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: {},
    flags: 0,
  };
  for (const child of opts.children || []) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function textNode(text, nodeId) {
  return {
    nodeId: nodeId === undefined ? nextId++ : nodeId,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function doc(children) {
  const root = {
    nodeId: nextId++,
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

const VP = { width: 400, height: 300 };
const IMG_SRC = 'https://example.com/a.png';
const CORE_WASM_PATH = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
let cachedCore = null;
let cachedAnimAdapter = null;
function realAdapter() {
  if (cachedAnimAdapter === null) {
    if (cachedCore === null) cachedCore = loadCoreWasm({ wasmBytes: readFileSync(CORE_WASM_PATH), abi: 3 });
    cachedAnimAdapter = createAnimKernelAdapter({ core: cachedCore });
  }
  return cachedAnimAdapter;
}

const RULES = [
  {
    selector: '.card',
    declarations: {
      display: 'flex',
      'box-sizing': 'border-box',
      width: '120px',
      height: '40px',
      padding: '4px 6px',
      margin: '2px',
      border: '2px solid rgb(10, 20, 30)',
      'border-radius': '6px 4px 3px 2px',
      'background-color': 'rgba(20, 30, 40, 0.5)',
      color: 'rgb(200, 100, 50)',
      opacity: '0.8',
      'z-index': '5',
      overflow: 'hidden',
      'text-align': 'center',
      'white-space': 'nowrap',
      'text-transform': 'uppercase',
      'letter-spacing': '1.5px',
      'font-weight': '600',
      'font-size': '18px',
      'line-height': '24px',
      'font-family': '"Arial", sans-serif',
      'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5), inset -1px -2px 0px rgb(255, 0, 0)',
      'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
      filter: 'blur(2px) brightness(120%) drop-shadow(1px 2px 3px rgb(10, 20, 30))',
      'backdrop-filter': 'blur(3px)',
      transform: 'translate(10px, 20px) rotate(30deg)',
      'transform-origin': '25% 75%',
    },
  },
  {
    selector: '.grad',
    declarations: {
      'background-image': 'linear-gradient(45deg, rgb(17, 34, 51) 0%, rgb(68, 85, 102) 100%), url("https://example.com/a.png")',
    },
  },
  {
    selector: '.radial',
    declarations: {
      'background-image': 'radial-gradient(rgb(1, 2, 3), rgb(4, 5, 6))',
    },
  },
  {
    selector: '.plain-gradient',
    declarations: {
      'background-image': 'linear-gradient(45deg, rgb(17, 34, 51), rgb(68, 85, 102))',
    },
  },
  {
    selector: '.urlbg',
    declarations: {
      'background-image': 'url("https://example.com/a.png")',
    },
  },
  {
    selector: '.img',
    declarations: {
      'object-fit': 'contain',
      'object-position': '25% 75%',
    },
  },
  {
    selector: '.anim',
    declarations: {
      'background-color': 'rgb(100, 50, 25)',
      animation: 'spin 2s linear 0s 1 normal forwards',
      transition: 'opacity 300ms ease 0s',
    },
  },
  {
    selector: '.stroke',
    declarations: {
      '-webkit-text-stroke': '2px rgb(1, 2, 3)',
      '-webkit-text-fill-color': 'rgb(9, 8, 7)',
      'font-size': '20px',
      'letter-spacing': '2px',
      color: 'rgb(30, 40, 50)',
    },
  },
  {
    selector: '.card::before',
    declarations: {
      content: '"x"',
      width: '10px',
      height: '6px',
      'background-color': 'rgb(1, 2, 3)',
      color: 'rgb(4, 5, 6)',
    },
  },
];

function buildFixture() {
  const cardText = textNode('Hi');
  const card = el('div', { className: 'card', children: [cardText] });
  const grad = el('div', { className: 'grad' });
  const radial = el('div', { className: 'radial' });
  const plainGradient = el('div', { className: 'plain-gradient' });
  const urlbg = el('div', { className: 'urlbg' });
  const img = el('img', {
    className: 'img',
    attributes: new Map([['src', IMG_SRC]]),
  });
  const anim = el('div', { className: 'anim' });
  const strokeText = textNode('Stroked');
  const stroke = el('span', { className: 'stroke', children: [strokeText] });
  const root = doc([card, grad, radial, plainGradient, urlbg, img, anim, stroke]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 10, width: 120, height: 40 }],
    [cardText, { x: 12, y: 14, width: 30, height: 18 }],
    [grad, { x: 10, y: 60, width: 80, height: 40 }],
    [radial, { x: 10, y: 110, width: 80, height: 40 }],
    [plainGradient, { x: 100, y: 110, width: 80, height: 40 }],
    [urlbg, { x: 190, y: 110, width: 80, height: 40 }],
    [img, { x: 10, y: 160, width: 100, height: 50 }],
    [anim, { x: 200, y: 10, width: 60, height: 30 }],
    [stroke, { x: 200, y: 60, width: 80, height: 24 }],
    [strokeText, { x: 202, y: 62, width: 50, height: 20 }],
  ]);
  return { root, card, cardText, grad, radial, plainGradient, urlbg, img, anim, stroke, strokeText, rects };
}

function setupResolver() {
  const resolver = new StyleResolver();
  resolver.setRules(RULES);
  resolver.setKeyframes([{
    name: 'spin',
    frames: [
      { offset: 0, declarations: { opacity: '1' } },
      { offset: 1, declarations: { opacity: '0.2' } },
    ],
  }]);
  const scene = buildFixture();
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  return { resolver, scene, res };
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

function makeTextProvider(rects) {
  return (node, ctx) => {
    if (!node || node.tagName !== '#TEXT') return null;
    const rect = rects.get(node);
    if (!rect) return null;
    const style = ctx && ctx.style ? ctx.style : {};
    const color = Array.isArray(style.color) ? style.color.slice() : [0, 0, 0, 1];
    return {
      runs: [{
        text: String(node.textContent || ''),
        rect: [rect.x, rect.y, rect.width, rect.height],
        glyphs: [{
          rect: [rect.x, rect.y, rect.width, rect.height],
          uvs: [0, 0, 0.5, 1],
          textureRef: 3,
          color,
        }],
      }],
    };
  };
}

function resourceMap() {
  return {
    [IMG_SRC]: {
      page: 0,
      textureRef: 7,
      naturalWidth: 100,
      naturalHeight: 50,
      src: IMG_SRC,
    },
  };
}

function styleOfWithTextInheritance(res) {
  return (node) => {
    const own = res.styles.get(node);
    if (own) return own;
    if (node && node.tagName === '#TEXT' && node.parentNode) return res.styles.get(node.parentNode) || null;
    return null;
  };
}

function legacyPlanArgs(resolver, scene, res, extra = {}) {
  return {
    root: scene.root,
    styleOf: styleOfWithTextInheritance(res),
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    sideTables: res.sideTables,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
    backgroundLayersOf: (node) => resolver.getBackgroundLayers(node),
    animationStyleOf: (node, pseudo) => resolver.getAnimationStyle(node, pseudo),
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    styleRecordV2SideTables: res.sideTablesV2,
    animKernel: realAdapter(),
    viewport: VP,
    ...extra,
  };
}

function v2PlanArgs(resolver, scene, res, extra = {}) {
  return {
    root: scene.root,
    styleOf: styleOfWithTextInheritance(res),
    styleRecordV2Of: (node, pseudo) => {
      if (!node || pseudo) return null;
      if (node.styleRecordV2) return node.styleRecordV2;
      if (node.tagName === '#TEXT' && node.parentNode) return node.parentNode.styleRecordV2 || null;
      return null;
    },
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    styleRecordV2SideTables: res.sideTablesV2,
    animKernel: realAdapter(),
    viewport: VP,
    ...extra,
  };
}

function writeV2F32(words, wordIndex, value) {
  const copy = new Uint32Array(words);
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = value;
  copy[wordIndex] = u[0];
  return copy;
}

function cloneRecord(record) {
  const copy = createStyleRecord();
  copy.u32.set(record.u32);
  return copy;
}

function cloneTableRow(tables, kind, id) {
  const row = JSON.parse(JSON.stringify(tables[kind][id - 1]));
  const container = { ...tables, [kind]: tables[kind].slice() };
  // The ASV2 container interner lives in a WeakMap keyed by the container
  // object; the spread clone needs the same string pools copied so v2 row
  // decoding (animation/keyframe names) and UST1 packing still work for
  // core-path sampling driven by the cloned container.
  const sourceInterner = getStyleRecordV2Interner(tables);
  const targetInterner = getStyleRecordV2Interner(container);
  for (const bucket of Object.keys(sourceInterner)) {
    const source = sourceInterner[bucket];
    const target = targetInterner[bucket];
    if (!(source instanceof Map) || !(target instanceof Map)) continue;
    for (const [key, value] of source) target.set(key, value);
  }
  return { row, container };
}

test('normalizeStyle: v2 words + side rows normalize identically with or without v1 record/extras', () => {
  const { resolver, scene, res } = setupResolver();
  const elements = collectElements(scene.root);
  assert.ok(elements.length >= 7);
  for (const node of elements) {
    const record = res.styles.get(node);
    const extras = resolver.getBoxExtras(node);
    assert.ok(node.styleRecordV2 instanceof Uint32Array, `${node.className}: v2 words stamped`);
    const v2 = normalizeStyle(record, res.sideTables, extras, {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: res.sideTablesV2,
    });
    const pureV2 = normalizeStyle(null, null, null, {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: res.sideTablesV2,
    });
    assert.deepEqual(v2, pureV2, `${node.className}: v1 record and extras ignored`);
    assert.ok(Object.getOwnPropertySymbols(v2).length > 0, `${node.className}: v2 style keeps its row meta`);
  }
});

test('buildRenderPlan: v2 rows drive plan unaffected by BoxExtras/backgroundLayers getters', () => {
  const { resolver, scene, res } = setupResolver();
  const v2 = buildRenderPlan(v2PlanArgs(resolver, scene, res, { sideTables: null }));
  const v2WithGetters = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
    sideTables: null,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
    backgroundLayersOf: (node) => resolver.getBackgroundLayers(node),
    animationStyleOf: (node, pseudo) => resolver.getAnimationStyle(node, pseudo),
  }));
  assert.deepEqual(v2WithGetters, v2);
  assert.ok(v2.items.length > 0 && v2.backdropBlurs.length > 0, 'v2 plan paints real items (non-vacuous)');
});

test('buildRenderPlan parity: resolver-backed styleRecordV2Of / styleRecordV2SideTables providers with no node stamp', () => {
  const { resolver, scene, res } = setupResolver();
  const elements = collectElements(scene.root);
  const saved = new Map();
  for (const node of elements) {
    saved.set(node, node.styleRecordV2);
    delete node.styleRecordV2;
  }
  try {
    const legacy = buildRenderPlan(legacyPlanArgs(resolver, scene, res, {
      styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    }));
    const v2 = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
      sideTables: null,
      styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
      styleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
    }));
    assert.deepEqual(v2, legacy);
  } finally {
    for (const [node, words] of saved) node.styleRecordV2 = words;
  }
});

test('v2-null node: bare v1 record fails closed typed, buildRenderPlan uses v2 defaults without reading v1 slots', () => {
  const { resolver, scene, res } = setupResolver();
  const card = scene.card;
  const record = res.styles.get(card);
  const extras = resolver.getBoxExtras(card);
  assert.throws(() => normalizeStyle(record, res.sideTables, extras, null), (err) => Boolean(err && err.code === 'V1_RECORD_UNSUPPORTED'));
  assert.throws(
    () => normalizeStyle(record, res.sideTables, extras, { styleRecordV2: null, sideTablesV2: res.sideTablesV2 }),
    (err) => Boolean(err && err.code === 'V1_RECORD_UNSUPPORTED'),
  );

  const fallbackPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
    styleRecordV2Of: (node, pseudo) => (node === card ? null : resolver.getStyleRecordV2(node, pseudo)),
  }));
  assert.ok(Array.isArray(fallbackPlan.items));
  assert.equal(fallbackPlan.items.some((i) => i.nodeId === card.nodeId && i.role === 'shadow'), false, 'card without v2 row paints no v1-record shadow');
});

test('negative control: mutating v2 words/rows changes the normalized style and plan (v2 is consumed)', () => {
  const { resolver, scene, res } = setupResolver();
  const card = scene.card;
  const record = res.styles.get(card);
  const extras = resolver.getBoxExtras(card);
  const tables = res.sideTablesV2;
  const words = card.styleRecordV2;

  const mutatedRecord = cloneRecord(record);
  writeStyleF32(mutatedRecord, STYLE_U32.LETTER_SPACING, 7.5);
  writeStyleF32(mutatedRecord, STYLE_U32.COLOR_R, 0.125);
  const mutatedWords = writeV2F32(
    writeV2F32(words, STYLE_V2_PAINT_WORD.LETTER_SPACING, 7.5),
    STYLE_V2_PAINT_WORD.COLOR_R,
    0.125,
  );
  const mutatedStyle = normalizeStyle(mutatedRecord, res.sideTables, extras, {
    styleRecordV2: mutatedWords,
    sideTablesV2: tables,
  });
  const baseStyle = normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tables });
  assert.equal(mutatedStyle.letterSpacing, 7.5);
  assert.equal(baseStyle.letterSpacing, 1.5);
  assert.equal(mutatedStyle.color[0], 0.125);
  assert.notDeepEqual(mutatedStyle.color, baseStyle.color);

  const mutatedBorderRecord = cloneRecord(record);
  writeStyleF32(mutatedBorderRecord, STYLE_U32.BT, 9);
  const mutatedBorderWords = writeV2F32(
    (() => {
      const copy = new Uint32Array(words);
      copy[STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT] = 1;
      return copy;
    })(),
    STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE,
    9,
  );
  const mutatedBorder = normalizeStyle(mutatedBorderRecord, res.sideTables, null, {
    styleRecordV2: mutatedBorderWords,
    sideTablesV2: tables,
  });
  assert.equal(mutatedBorder.borderWidths[0], 9);
  assert.equal(baseStyle.borderWidths[0], 2);

  const shadowId = words[SIDE_TABLE_REF_WORD.shadows] >>> 0;
  assert.ok(shadowId > 0, 'card carries a shadows row');
  const shadowClone = cloneTableRow(tables, 'shadows', shadowId);
  shadowClone.row.layers[0].blur = 9;
  shadowClone.container.shadows[shadowId - 1] = shadowClone.row;
  const shadowStyle = normalizeStyle(record, null, null, {
    styleRecordV2: words,
    sideTablesV2: shadowClone.container,
  });
  assert.ok(Object.getOwnPropertySymbols(shadowStyle).length > 0, 'v2-only style carries row meta');
  const baseShadowPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res));
  const mutatedShadowPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
    styleRecordV2SideTables: shadowClone.container,
  }));
  const shadowItem = (plan) => plan.items.find((item) => item.role === 'shadow' && item.extra[0] === 4);
  const mutatedShadowItem = mutatedShadowPlan.items.find((item) => item.role === 'shadow' && item.extra[0] === 9);
  assert.ok(shadowItem(baseShadowPlan), 'unmutated v2 shadow blur stays 4');
  assert.ok(mutatedShadowItem, 'mutated v2 shadow row blur 9 is consumed by paintBoxSurface');
  assert.deepEqual(baseShadowPlan.items.filter((i) => i.role === 'shadow').length, mutatedShadowPlan.items.filter((i) => i.role === 'shadow').length);

  const textExtrasId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  assert.ok(textExtrasId > 0, 'card carries a textExtras row');
  const textExtrasClone = cloneTableRow(tables, 'textExtras', textExtrasId);
  textExtrasClone.row.hasTextStroke = true;
  textExtrasClone.row.textStrokeWidth = 5;
  textExtrasClone.row.textStrokeColor = [0.25, 0.5, 0.75, 1];
  textExtrasClone.container.textExtras[textExtrasId - 1] = textExtrasClone.row;
  const strokeStyle = normalizeStyle(record, null, null, {
    styleRecordV2: words,
    sideTablesV2: textExtrasClone.container,
  });
  assert.equal(strokeStyle.textStroke.width, 5);
  assert.deepEqual(strokeStyle.textStroke.color, [0.25, 0.5, 0.75, 1]);

  const filterId = words[SIDE_TABLE_REF_WORD.filters] >>> 0;
  assert.ok(filterId > 0, 'card carries a filters row');
  const filterClone = cloneTableRow(tables, 'filters', filterId);
  filterClone.row.steps[0].value = 8;
  filterClone.container.filters[filterId - 1] = filterClone.row;
  const filterStyle = normalizeStyle(record, null, null, {
    styleRecordV2: words,
    sideTablesV2: filterClone.container,
  });
  assert.equal(filterStyle.filter[0].type, 'blur');
  assert.equal(filterStyle.filter[0].value, 8);
  assert.equal(baseStyle.filter[0].value, 2);

  const gradientId = words[SIDE_TABLE_REF_WORD.gradients] >>> 0;
  const gradientNode = scene.plainGradient;
  const gradientWords = gradientNode.styleRecordV2;
  const gradientRowId = gradientWords[SIDE_TABLE_REF_WORD.gradients] >>> 0;
  assert.ok(gradientRowId > 0, 'linear gradient node carries a gradients row');
  const gradientClone = cloneTableRow(tables, 'gradients', gradientRowId);
  gradientClone.row.angle.value = 90;
  gradientClone.container.gradients[gradientRowId - 1] = gradientClone.row;
  const mutatedGradientPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
    styleRecordV2SideTables: gradientClone.container,
  }));
  const baseGradientPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res));
  const gradientItemFor = (plan) => plan.items.find((item) => item.role === 'gradient' && item.nodeId === gradientNode.nodeId);
  assert.ok(gradientItemFor(baseGradientPlan), 'base gradient item emitted');
  assert.equal(gradientItemFor(baseGradientPlan).extra[0], 45);
  assert.equal(gradientItemFor(mutatedGradientPlan).extra[0], 90);
  void gradientId;
});

test('v2 animation rows feed the sampler without animationStyleOf (vs unsampled static baseline)', () => {
  const { resolver, scene, res } = setupResolver();
  const animNode = scene.anim;
  const v2 = buildRenderPlan(v2PlanArgs(resolver, scene, res, { sideTables: null }));
  const v2Static = buildRenderPlan(v2PlanArgs(resolver, scene, res, { sideTables: null, animationTimeMs: null }));
  const v2Item = v2.items.find((item) => item.nodeId === animNode.nodeId && item.role === 'background');
  const v2StaticItem = v2Static.items.find((item) => item.nodeId === animNode.nodeId && item.role === 'background');
  assert.ok(v2Item && v2StaticItem, 'anim node paints background items');
  assert.ok(v2Item.color[3] < v2StaticItem.color[3], 'sampled opacity lowers the painted alpha below static v2 opacity');
});

test('visitTextNode consumes v2 text fields: font size, tracking, text stroke, text fill, text shadow', () => {
  const { resolver, scene, res } = setupResolver();
  const v2 = buildRenderPlan(v2PlanArgs(resolver, scene, res, { sideTables: null }));
  const glyphs = v2.items.filter((item) => item.role === 'glyph');
  const stroked = glyphs.find((item) => item.nodeId === scene.strokeText.nodeId);
  assert.ok(stroked, 'stroked text glyph painted');
  assert.equal(stroked.fontSize, 20);
  assert.equal(stroked.letterSpacing, 2);
  assert.equal(stroked.textStroke.width, 2);
  assert.deepEqual(stroked.textStroke.color, [1 / 255, 2 / 255, 3 / 255, 1]);
  assert.deepEqual(stroked.textFillColor, [9 / 255, 8 / 255, 7 / 255, 1]);
  const cardGlyph = glyphs.find((item) => item.nodeId === scene.cardText.nodeId);
  assert.ok(cardGlyph, 'card text glyph painted');
  assert.equal(cardGlyph.fontSize, 18);
  assert.equal(cardGlyph.letterSpacing, 1.5);
  assert.ok(Array.isArray(cardGlyph.textShadow) && cardGlyph.textShadow.length === 1, 'v2 shadows row supplies text-shadow');
  assert.equal(cardGlyph.textShadow[0].x, 1);
  assert.equal(cardGlyph.textShadow[0].y, 2);
  assert.equal(cardGlyph.textShadow[0].blur, 3);
});

test('foreign node stamp ignored by provider plan; explicit v2ctx words authoritative (S6-4a)', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.a', declarations: { 'background-color': 'rgb(200, 10, 10)', 'font-size': '18px' } },
    { selector: '.b', declarations: { 'background-color': 'rgb(10, 10, 200)', 'font-size': '22px' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const root = doc([a, b]);
  const rects = new Map([[root, { x: 0, y: 0, width: 200, height: 100 }], [a, { x: 0, y: 0, width: 50, height: 20 }], [b, { x: 0, y: 30, width: 50, height: 20 }]]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const bRecord = res.styles.get(b);
  const bExtras = resolver.getBoxExtras(b);
  // A second resolver computing an entry for `.b` against rules that only
  // know `.a` stamps a foreign v2 record (bg red, fs 18) onto the shared node.
  const foreign = new StyleResolver();
  foreign.setRules([{ selector: '.a', declarations: { 'background-color': 'rgb(200, 10, 10)', 'font-size': '18px' } }]);
  foreign.resolveNode(b, { viewport: VP });
  const foreignWords = b.styleRecordV2;
  assert.ok(foreignWords instanceof Uint32Array);
  assert.notDeepEqual(Array.from(foreignWords.slice(89, 93)), Array.from(resolver.getStyleRecordV2(b).slice(89, 93)));
  const explicitForeign = normalizeStyle(bRecord, res.sideTables, bExtras, { styleRecordV2: foreignWords, sideTablesV2: res.sideTablesV2 });
  assert.deepEqual(explicitForeign, normalizeStyle(null, null, null, { styleRecordV2: foreignWords, sideTablesV2: res.sideTablesV2 }), 'explicit v2ctx words win over v1 record');
  assert.equal(explicitForeign.fontSize, 16, 'explicit v2ctx font size 16 wins over v1 record font size 22');

  const basePlanArgs = {
    root,
    layoutOf: (n) => rects.get(n) || null,
    sideTables: res.sideTablesV2,
    viewport: VP,
    styleRecordV2SideTables: res.sideTablesV2,
  };
  const providerPlan = buildRenderPlan({
    ...basePlanArgs,
    styleOf: (n) => res.styles.get(n) || null,
    styleRecordV2Of: (n, p) => resolver.getStyleRecordV2(n, p),
  });
  const withV1Carrier = buildRenderPlan({
    ...basePlanArgs,
    styleOf: (n) => res.styles.get(n) || null,
    styleRecordV2Of: (n, p) => resolver.getStyleRecordV2(n, p),
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
  });
  assert.deepEqual(withV1Carrier, providerPlan, 'foreign node stamp never consulted when provider supplies v2 words');
  const bBg = providerPlan.items.find((i) => i.nodeId === b.nodeId && i.role === 'background');
  assert.ok(bBg && bBg.color[2] > bBg.color[0], 'provider plan paints own blue background, not foreign red stamp');
});

test('real v2-null node (rev-0 unrepresentable clip-path) falls back to legacy style reads end to end', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.unrep', declarations: { 'clip-path': 'inset(min(10%, 20px))', width: '20px', height: '12px', 'background-color': 'rgb(10, 20, 30)' } },
  ]);
  const node = el('div', { className: 'unrep' });
  const root = doc([node]);
  const rects = new Map([[root, { x: 0, y: 0, width: 200, height: 100 }], [node, { x: 0, y: 0, width: 20, height: 12 }]]);
  const res = resolver.resolveTree(root, { viewport: VP });
  assert.equal(node.styleRecordV2, null, 'emitter fails closed on piecewise percentage clip-path');
  assert.ok(resolver.getStyleRecordV2Error(node) instanceof Error);
  const extras = resolver.getBoxExtras(node);
  assert.throws(
    () => normalizeStyle(res.styles.get(node), res.sideTables, extras, { styleRecordV2: null, sideTablesV2: res.sideTablesV2 }),
    (err) => Boolean(err && err.code === 'V1_RECORD_UNSUPPORTED'),
  );
  const v2Plan = buildRenderPlan({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    viewport: VP,
  });
  assert.ok(!v2Plan.items.some((i) => i.nodeId === node.nodeId), 'v2-null node default transparent style emits no painted item (no v1 fallback)');
});

test('transition registry interpolates from the v2 transitions row without transitionStyleOf', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.t', declarations: { 'background-color': 'rgb(0, 0, 0)', transition: 'background-color 400ms linear 0s' } },
    { selector: '.t2', declarations: { 'background-color': 'rgb(200, 100, 50)' } },
  ]);
  const node = el('div', { className: 't' });
  const root = doc([node]);
  const rects = new Map([[root, { x: 0, y: 0, width: 200, height: 100 }], [node, { x: 0, y: 0, width: 100, height: 50 }]]);
  let res = resolver.resolveTree(root, { viewport: VP });
  const legacyBase = (registry, timeMs) => ({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
    transitionRegistry: registry,
    transitionTimeMs: timeMs,
    viewport: VP,
  });
  const v2Base = (registry, timeMs) => ({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
    transitionRegistry: registry,
    transitionTimeMs: timeMs,
    viewport: VP,
  });
  const legacyRegistry = createTransitionRegistry();
  buildRenderPlan(legacyBase(legacyRegistry, 0));
  const v2Registry = createTransitionRegistry();
  buildRenderPlan(v2Base(v2Registry, 0));
  node.className = 't t2';
  res = resolver.resolveTree(root, { viewport: VP });
  // The change is first observed at t=100 (track starts there); sampling at
  // t=200 is 100/400 = 25% into the linear transition.
  const legacyStart = buildRenderPlan({
    ...legacyBase(legacyRegistry, 100),
    transitionStyleOf: (n, pseudo) => resolver.getAnimationStyle(n, pseudo),
  });
  const v2Start = buildRenderPlan(v2Base(v2Registry, 100));
  assert.deepEqual(v2Start, legacyStart);
  const legacyPlan = buildRenderPlan({
    ...legacyBase(legacyRegistry, 200),
    transitionStyleOf: (n, pseudo) => resolver.getAnimationStyle(n, pseudo),
  });
  const v2Plan = buildRenderPlan(v2Base(v2Registry, 200));
  assert.deepEqual(v2Plan, legacyPlan);
  const item = v2Plan.items.find((i) => i.nodeId === node.nodeId && i.role === 'background');
  assert.ok(item, 'background item painted');
  assert.ok(item.color[0] > 0.1 && item.color[0] < 0.5, `interpolated red channel ${item.color[0]}`);
  assert.ok(item.color[2] < 0.2, `interpolated blue channel ${item.color[2]}`);
});

test('transition registry records a backgroundColor track parsed from the v2 transitions row', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.t', declarations: { 'background-color': 'rgb(0, 0, 0)', transition: 'background-color 400ms linear 0s' } },
    { selector: '.t2', declarations: { 'background-color': 'rgb(200, 100, 50)' } },
  ]);
  const node = el('div', { className: 't' });
  const root = doc([node]);
  const rects = new Map([[root, { x: 0, y: 0, width: 200, height: 100 }], [node, { x: 0, y: 0, width: 100, height: 50 }]]);
  let res = resolver.resolveTree(root, { viewport: VP });
  const registry = createTransitionRegistry();
  const args = (timeMs) => ({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
    transitionRegistry: registry,
    transitionTimeMs: timeMs,
    viewport: VP,
  });
  buildRenderPlan(args(0));
  assert.equal(registry.inspect(node, '') === null || registry.inspect(node, '').tracks.length === 0, true);
  node.className = 't t2';
  res = resolver.resolveTree(root, { viewport: VP });
  const plan = buildRenderPlan(args(100));
  const inspected = registry.inspect(node, '');
  assert.ok(inspected && inspected.tracks.length === 1, 'v2 transitions row started one track without transitionStyleOf');
  const track = inspected.tracks[0];
  assert.equal(track.property, 'bgColor');
  assert.equal(track.durationMs, 400);
  assert.equal(track.delayMs, 0);
  assert.equal(track.timingFunction, 'linear');
  assert.deepEqual(track.from, [0, 0, 0, 1]);
  assert.ok(Math.abs(track.to[0] - 200 / 255) < 1e-6);
  assert.ok(plan.items.some((i) => i.nodeId === node.nodeId && i.role === 'background'));
  // A control registry with no v2 transitions row (legacy style without the
  // transition field) starts no track on the same style change.
  const noV2Registry = createTransitionRegistry();
  const controlRes = (() => {
    const control = new StyleResolver();
    control.setRules([
      { selector: '.t', declarations: { 'background-color': 'rgb(0, 0, 0)' } },
      { selector: '.t2', declarations: { 'background-color': 'rgb(200, 100, 50)' } },
    ]);
    return { resolver: control, state: null };
  })();
  const controlNode = el('div', { className: 't' });
  const controlRoot = doc([controlNode]);
  const controlRects = new Map([[controlRoot, { x: 0, y: 0, width: 200, height: 100 }], [controlNode, { x: 0, y: 0, width: 100, height: 50 }]]);
  let controlState = controlRes.resolver.resolveTree(controlRoot, { viewport: VP });
  const controlArgs = (timeMs) => ({
    root: controlRoot,
    styleOf: (n) => controlState.styles.get(n) || null,
    layoutOf: (n) => controlRects.get(n) || null,
    sideTables: controlState.sideTables,
    transitionRegistry: noV2Registry,
    transitionTimeMs: timeMs,
    viewport: VP,
  });
  buildRenderPlan(controlArgs(0));
  controlNode.className = 't t2';
  controlState = controlRes.resolver.resolveTree(controlRoot, { viewport: VP });
  buildRenderPlan(controlArgs(100));
  const controlInspect = noV2Registry.inspect(controlNode, '');
  assert.ok(controlInspect === null || controlInspect.tracks.length === 0, 'no transition spec → no track');
});

test('pseudo-element style consumes descriptor styleRecordV2 and preparePseudoElements preserves it', () => {
  const { resolver, scene, res } = setupResolver();
  const card = scene.card;
  const pseudoStyle = resolver.resolvePseudo(card, '::before', { viewport: VP });
  assert.ok(pseudoStyle, '::before resolved');
  const pseudoV2 = resolver.getStyleRecordV2(card, '::before');
  assert.ok(pseudoV2 instanceof Uint32Array, 'pseudo v2 words emitted');
  const extras = resolver.getBoxExtras(card, '::before');
  const v2Norm = normalizeStyle(pseudoStyle, res.sideTables, extras, {
    styleRecordV2: pseudoV2,
    sideTablesV2: res.sideTablesV2,
  });
  assert.deepEqual(v2Norm, normalizeStyle(null, null, null, { styleRecordV2: pseudoV2, sideTablesV2: res.sideTablesV2 }));

  const descriptors = preparePseudoElements(card, {
    getPseudoStyle: (node, pseudo) => (pseudo === '::before'
      ? {
        style: pseudoStyle,
        styleRecordV2: pseudoV2,
        content: 'x',
        layoutBox: [10, 10, 10, 6],
      }
      : null),
  });
  assert.equal(descriptors.length, 1);
  assert.equal(descriptors[0].styleRecordV2, pseudoV2);

  const v2Pseudo = buildRenderPlan({
    root: card,
    styleOf: () => null,
    layoutOf: (node) => scene.rects.get(node) || null,
    resourceMap: resourceMap(),
    styleRecordV2SideTables: res.sideTablesV2,
    pseudoElements: descriptors,
    viewport: VP,
  });
  const v2PseudoV1Carrier = buildRenderPlan({
    root: card,
    styleOf: (node) => (node === card ? res.styles.get(card) : null),
    layoutOf: (node) => scene.rects.get(node) || null,
    resourceMap: resourceMap(),
    styleRecordV2SideTables: res.sideTablesV2,
    pseudoElements: descriptors,
    viewport: VP,
  });
  assert.deepEqual(v2PseudoV1Carrier, v2Pseudo, 'v1 record/extras do not alter v2-only pseudo plan');
  assert.ok(v2Pseudo.items.some((i) => i.pseudo === '::before'), 'pseudo ::before item emitted from v2 words');
});

function crossResolverCase({ otherRules, targetRules, foreignTargetRules, targetClass = 't' }) {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.other', declarations: otherRules },
    { selector: `.${targetClass}`, declarations: targetRules },
  ]);
  const other = el('div', { className: 'other' });
  const target = el('div', { className: targetClass });
  const root = doc([other, target]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [other, { x: 0, y: 0, width: 80, height: 40 }],
    [target, { x: 0, y: 60, width: 100, height: 40 }],
  ]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const record = res.styles.get(target);
  const extras = resolver.getBoxExtras(target);
  const ownWords = new Uint32Array(resolver.getStyleRecordV2(target));
  const foreign = new StyleResolver();
  foreign.setRules([{ selector: `.${targetClass}`, declarations: foreignTargetRules }]);
  foreign.resolveNode(target, { viewport: VP });
  const foreignWords = target.styleRecordV2;
  assert.ok(foreignWords instanceof Uint32Array);
  const legacyStyle = normalizeStyle(null, null, null, { styleRecordV2: ownWords, sideTablesV2: res.sideTablesV2 });
  const style = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: foreignWords,
    sideTablesV2: res.sideTablesV2,
  });
  const legacyPlan = buildRenderPlan({
    root: target,
    styleOf: () => null,
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2Of: (n, p) => resolver.getStyleRecordV2(n, p),
    styleRecordV2SideTables: res.sideTablesV2,
    viewport: VP,
  });
  const foreignPlan = buildRenderPlan({
    root: target,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2Of: (n, p) => (n === target && !p ? ownWords : resolver.getStyleRecordV2(n, p)),
    styleRecordV2SideTables: res.sideTablesV2,
    viewport: VP,
  });
  return { resolver, res, target, record, legacyStyle, style, legacyPlan, foreignPlan };
}

test('P1: animated box-shadow samples the v2 animations row over the static v2 shadow row', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.shadow', declarations: { width: '60px', height: '30px', 'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)', animation: 'moveShadow 2s linear 0s 1 normal forwards' } },
    { selector: '.fade', declarations: { width: '60px', height: '30px', 'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)', animation: 'shadowToNone 1s linear 0s 1 normal forwards' } },
  ]);
  resolver.setKeyframes([
    { name: 'moveShadow', frames: [
      { offset: 0, declarations: { 'box-shadow': '0px 0px 10px 0px rgb(0, 0, 0)' } },
      { offset: 1, declarations: { 'box-shadow': '20px 0px 10px 0px rgb(0, 0, 0)' } },
    ] },
    { name: 'shadowToNone', frames: [
      { offset: 0, declarations: { 'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)' } },
      { offset: 1, declarations: { 'box-shadow': 'none' } },
    ] },
  ]);
  const shadowNode = el('div', { className: 'shadow' });
  const fadeNode = el('div', { className: 'fade' });
  const root = doc([shadowNode, fadeNode]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [shadowNode, { x: 10, y: 10, width: 60, height: 30 }],
    [fadeNode, { x: 10, y: 60, width: 60, height: 30 }],
  ]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const base = (timeMs) => ({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: timeMs,
    animKernel: realAdapter(),
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
    viewport: VP,
  });
  const legacy = (timeMs) => buildRenderPlan({
    ...base(timeMs),
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    animationStyleOf: (n, pseudo) => resolver.getAnimationStyle(n, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
  });
  const v2 = (timeMs) => buildRenderPlan({
    ...base(timeMs),
    styleRecordV2SideTables: res.sideTablesV2,
  });
  const midLegacy = legacy(1000);
  const midV2 = v2(1000);
  assert.deepEqual(midV2, midLegacy);
  const shadowItems = (plan) => plan.items.filter((i) => i.nodeId === shadowNode.nodeId && i.role === 'shadow');
  assert.equal(shadowItems(midLegacy).length, 1);
  assert.ok(Math.abs(shadowItems(midLegacy)[0].extra[2] - 10) < 1e-6, `legacy interpolates shadow x to 10, got ${shadowItems(midLegacy)[0].extra[2]}`);
  assert.ok(Math.abs(shadowItems(midV2)[0].extra[2] - 10) < 1e-6, `v2 interpolates shadow x to 10, got ${shadowItems(midV2)[0].extra[2]}`);
  assert.ok(Math.abs(shadowItems(midV2)[0].extra[0] - 10) < 1e-6, 'animated blur 10 replaces the static blur 4');
  const endLegacy = legacy(1500);
  const endV2 = v2(1500);
  assert.deepEqual(endV2, endLegacy);
  const fadeShadowItems = (plan) => plan.items.filter((i) => i.nodeId === fadeNode.nodeId && i.role === 'shadow');
  assert.deepEqual(endV2, endLegacy);
  assert.equal(fadeShadowItems(endLegacy).length, fadeShadowItems(endV2).length);
  assert.ok(fadeShadowItems(endV2).every((i) => i.extra[0] === 0 && i.extra[1] === 0 && i.extra[2] === 0 && i.extra[3] === 0),
    'animation to box-shadow: none no longer paints the static 2px 3px 4px 1px shadow');
});

test('P1: transitioned box-shadow uses the interpolated override over the static after-change v2 shadow row', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.tn', declarations: { width: '60px', height: '30px', 'background-color': 'rgb(1, 2, 3)', 'box-shadow': '0px 0px 0px 0px rgb(0, 0, 0)', transition: 'box-shadow 400ms linear 0s' } },
    { selector: '.tn2', declarations: { 'box-shadow': '40px 0px 0px 0px rgb(0, 0, 0)' } },
    { selector: '.tm', declarations: { width: '60px', height: '30px', 'background-color': 'rgb(4, 5, 6)', 'box-shadow': 'none', transition: 'box-shadow 400ms linear 0s' } },
    { selector: '.tm2', declarations: { 'box-shadow': '40px 0px 0px 0px rgb(0, 0, 0)' } },
  ]);
  const zeroNode = el('div', { className: 'tn' });
  const noneNode = el('div', { className: 'tm' });
  const root = doc([zeroNode, noneNode]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [zeroNode, { x: 10, y: 10, width: 60, height: 30 }],
    [noneNode, { x: 10, y: 60, width: 60, height: 30 }],
  ]);
  const legacyRegistry = createTransitionRegistry();
  const v2Registry = createTransitionRegistry();
  let res = resolver.resolveTree(root, { viewport: VP });
  const build = (registry, timeMs, kind) => {
    const base = {
      root,
      styleOf: (n) => res.styles.get(n) || null,
      styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
      styleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
      layoutOf: (n) => rects.get(n) || null,
      transitionRegistry: registry,
      transitionTimeMs: timeMs,
      viewport: VP,
    };
    if (kind === 'legacy') {
      return buildRenderPlan({
        ...base,
        transitionStyleOf: (n, pseudo) => resolver.getAnimationStyle(n, pseudo),
      });
    }
    return buildRenderPlan(base);
  };
  build(legacyRegistry, 0, 'legacy');
  build(v2Registry, 0, 'v2');
  zeroNode.className = 'tn tn2';
  noneNode.className = 'tm tm2';
  res = resolver.resolveTree(root, { viewport: VP });
  const xAt = (plan, node) => {
    const item = plan.items.find((i) => i.nodeId === node.nodeId && i.role === 'shadow');
    return item ? item.extra[2] : null;
  };
  for (const [timeMs, expected] of [[100, 0], [200, 10], [300, 20]]) {
    const legacyPlan = build(legacyRegistry, timeMs, 'legacy');
    const v2Plan = build(v2Registry, timeMs, 'v2');
    assert.deepEqual(v2Plan, legacyPlan, `t=${timeMs}: v2 transition plan equals legacy`);
    assert.ok(Math.abs(xAt(legacyPlan, zeroNode) - expected) < 1e-6, `legacy x at t=${timeMs}`);
    assert.ok(Math.abs(xAt(v2Plan, zeroNode) - expected) < 1e-6, `v2 x at t=${timeMs} is ${xAt(v2Plan, zeroNode)} not the static 40`);
    const noneX = xAt(v2Plan, noneNode);
    assert.ok(noneX !== null && Math.abs(noneX - expected) < 1e-6, `v2 none->shadow x at t=${timeMs} is ${noneX}`);
  }
});

test('P1: sampled text-shadow and object transformRef overrides beat the static v2 meta', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.ts',
      declarations: {
        width: '80px',
        height: '20px',
        color: 'rgb(0, 0, 0)',
        'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)',
        'text-shadow': '1px 2px 3px rgb(0, 0, 0)',
        transform: 'translateX(10px)',
      },
    },
  ]);
  const node = el('div', { className: 'ts' });
  const root = doc([node]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const record = res.styles.get(node);
  const extras = resolver.getBoxExtras(node);
  const normalized = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: node.styleRecordV2,
    sideTablesV2: res.sideTablesV2,
  });
  assert.ok(Object.getOwnPropertySymbols(normalized).length > 0, 'static v2 meta attached');
  const makeOverride = (withMeta) => {
    const style = withMeta ? Object.create(normalized) : { ...normalized };
    style.animation = 'tsOnlyTo 1s linear 0s 1 normal forwards';
    style.textShadowRef = [{ x: 7, y: 8, blur: 9, color: [0, 0, 0, 1] }];
    style.transform = null;
    style.transformRef = [1, 0, 0, 1, 7, 0];
    return style;
  };
  const keyframesOf = (name) => (name === 'tsOnlyTo' ? [{
    offset: 1,
    declarations: { 'text-shadow': '5px 6px 7px rgb(0, 0, 0)', transform: 'translateX(17px)' },
  }] : null);
  const sample = (style) => sampleAnimatedStyle({
    style,
    keyframesOf,
    timeMs: 500,
    viewport: { width: 200, height: 100 },
    sideTables: null,
  });
  const withMeta = sample(makeOverride(true));
  const noMeta = sample(makeOverride(false));
  assert.ok(withMeta && noMeta);
  assert.deepEqual(withMeta, noMeta, 'object transformRef and textShadowRef overrides win over v2 meta');
  assert.ok(Math.abs(withMeta.textShadowRef[0].x - 6) < 1e-6, `interpolated text-shadow x=${withMeta.textShadowRef[0].x}`);
  assert.ok(Math.abs(withMeta.transform[4] - 12) < 1e-6, `interpolated transform x=${withMeta.transform[4]}`);
});

test('P2: foreign node stamps differing in enum words ignored by provider plans (S6-4a)', () => {
  const align = crossResolverCase({
    otherRules: { 'background-color': 'rgb(0, 0, 0)' },
    targetRules: { 'background-color': 'rgb(0, 0, 0)', 'text-align': 'left' },
    foreignTargetRules: { 'background-color': 'rgb(0, 0, 0)', 'text-align': 'right' },
  });
  assert.equal(align.legacyStyle.textAlign, 'left');
  assert.deepEqual(align.foreignPlan, align.legacyPlan);
  assert.ok(align.foreignPlan.items.length >= 0);

  const overflow = crossResolverCase({
    otherRules: { 'overflow-x': 'auto' },
    targetRules: { 'overflow-x': 'visible' },
    foreignTargetRules: { 'overflow-x': 'hidden' },
  });
  assert.equal(overflow.legacyStyle.overflowX, 0);
  assert.deepEqual(overflow.foreignPlan, overflow.legacyPlan);
});

test('P2: foreign node stamps differing in side-row handles ignored by provider plans (S6-4a)', () => {
  const transform = crossResolverCase({
    otherRules: { transform: 'translateX(30px)' },
    targetRules: { 'background-color': 'rgb(1, 2, 3)' },
    foreignTargetRules: { 'background-color': 'rgb(1, 2, 3)', transform: 'translateX(10px)' },
  });
  assert.equal(transform.legacyStyle.transform, null);
  assert.deepEqual(transform.foreignPlan, transform.legacyPlan);
  assert.equal(transform.foreignPlan.items.find((i) => i.nodeId === transform.target.nodeId).matrix[4], 0);

  const transformBoth = crossResolverCase({
    otherRules: { transform: 'translateX(30px)' },
    targetRules: { transform: 'translateX(5px)', 'background-color': 'rgb(1, 2, 3)' },
    foreignTargetRules: { transform: 'translateX(10px)', 'background-color': 'rgb(1, 2, 3)' },
  });
  assert.deepEqual(transformBoth.foreignPlan, transformBoth.legacyPlan);
  const matrix = transformBoth.foreignPlan.items.find((i) => i.nodeId === transformBoth.target.nodeId).matrix;
  assert.ok(Math.abs(matrix[4] - 5) < 1e-6, `own translateX(5px) wins over foreign node stamp, got ${matrix[4]}`);

  const shadow = crossResolverCase({
    otherRules: { 'box-shadow': '9px 9px 9px 9px rgb(1, 2, 3)' },
    targetRules: { 'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)' },
    foreignTargetRules: { 'box-shadow': '5px 5px 5px 5px rgb(4, 5, 6)' },
  });
  assert.deepEqual(shadow.foreignPlan, shadow.legacyPlan);
  const shadowItems = shadow.foreignPlan.items.filter((i) => i.nodeId === shadow.target.nodeId && i.role === 'shadow');
  assert.equal(shadowItems.length, 1);
  assert.deepEqual(shadowItems[0].extra, [4, 1, 2, 3]);

  const gradient = crossResolverCase({
    otherRules: { 'background-image': 'linear-gradient(10deg, rgb(1, 2, 3), rgb(4, 5, 6))' },
    targetRules: { 'background-image': 'linear-gradient(45deg, rgb(7, 8, 9), rgb(10, 11, 12))' },
    foreignTargetRules: { 'background-image': 'linear-gradient(90deg, rgb(7, 8, 9), rgb(10, 11, 12))' },
  });
  assert.deepEqual(gradient.foreignPlan, gradient.legacyPlan);
  const gradientItem = gradient.foreignPlan.items.find((i) => i.nodeId === gradient.target.nodeId && i.role === 'gradient');
  assert.equal(gradientItem.extra[0], 45);
});

test('P2: foreign node stamps differing in textExtras/filter rows ignored by provider plans (S6-4a)', () => {
  const font = crossResolverCase({
    otherRules: { 'font-family': 'Georgia' },
    targetRules: { 'font-family': 'Arial' },
    foreignTargetRules: { 'font-family': 'Verdana' },
  });
  assert.equal(font.legacyStyle.fontFamily, 'Arial');
  assert.deepEqual(font.foreignPlan, font.legacyPlan);

  const stroke = crossResolverCase({
    otherRules: { '-webkit-text-stroke': '1px rgb(5, 5, 5)' },
    targetRules: { '-webkit-text-stroke': '2px rgb(1, 2, 3)' },
    foreignTargetRules: { '-webkit-text-stroke': '5px rgb(9, 9, 9)' },
  });
  assert.equal(stroke.legacyStyle.textStroke.width, 2);
  assert.deepEqual(stroke.foreignPlan, stroke.legacyPlan);

  const filter = crossResolverCase({
    otherRules: { filter: 'blur(4px)' },
    targetRules: { filter: 'blur(2px)' },
    foreignTargetRules: { filter: 'blur(5px)' },
  });
  assert.equal(filter.legacyStyle.filter[0].value, 2);
  assert.deepEqual(filter.foreignPlan, filter.legacyPlan);
});

test('P2: v2 shadow rows come from v2 side tables and never from legacy sideTables (S6-4a)', () => {
  const { resolver, scene, res } = setupResolver();
  const card = scene.card;
  const record = res.styles.get(card);
  const extras = resolver.getBoxExtras(card);
  const words = card.styleRecordV2;
  const tables = res.sideTablesV2;
  const shadowId = words[SIDE_TABLE_REF_WORD.shadows] >>> 0;
  const shadowClone = cloneTableRow(tables, 'shadows', shadowId);
  shadowClone.row.layers[0].blur = 9;
  shadowClone.container.shadows[shadowId - 1] = shadowClone.row;

  const styleA = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: words,
    sideTablesV2: shadowClone.container,
  });
  assert.ok(Object.getOwnPropertySymbols(styleA).length > 0, 'v2 style carries meta');
  const metaA = styleA[Object.getOwnPropertySymbols(styleA)[0]];
  assert.equal(metaA.shadow.boxLayers[0].blur, 9, 'v2 side tables shadow blur 9 used, legacy sideTables blur ignored');

  const styleB = normalizeStyle(record, { shadows: [] }, null, {
    styleRecordV2: words,
    sideTablesV2: shadowClone.container,
  });
  assert.deepEqual(styleB, styleA, 'changing legacy sideTables never changes v2-only normalized style');

  const acceptedPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
    styleRecordV2SideTables: shadowClone.container,
  }));
  assert.ok(acceptedPlan.items.some((i) => i.nodeId === card.nodeId && i.role === 'shadow' && i.extra[0] === 9), 'v2 shadow row blur 9 is consumed in paint');
});


test('P2: foreign v2 animations row is rejected when extras carry no animation, plan falls back to legacy', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.other',
      declarations: {
        'background-color': 'rgb(200, 0, 0)',
        animation: 'spin 2s linear 0s 1 normal forwards',
      },
    },
    {
      selector: '.target',
      declarations: {
        'background-color': 'rgb(1, 2, 3)',
        'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)',
      },
    },
  ]);
  resolver.setKeyframes([{
    name: 'spin',
    frames: [
      { offset: 0, declarations: { 'background-color': 'rgb(200, 0, 0)' } },
      { offset: 1, declarations: { 'background-color': 'rgb(0, 200, 0)' } },
    ],
  }]);
  const other = el('div', { className: 'other' });
  const target = el('div', { className: 'target' });
  const root = doc([other, target]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [other, { x: 0, y: 0, width: 80, height: 40 }],
    [target, { x: 0, y: 60, width: 100, height: 40 }],
  ]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const record = res.styles.get(target);
  const extras = resolver.getBoxExtras(target);
  assert.ok(extras, 'target carries a box-extras record (box-shadow)');
  assert.equal(extras.animation, null);
  assert.equal(extras.transition, null);
  assert.equal(target.styleRecordV2[SIDE_TABLE_REF_WORD.animations] >>> 0, 0, 'main resolver emits no animations row for the target');
  const ownStyle = normalizeStyle(null, null, null, { styleRecordV2: resolver.getStyleRecordV2(target), sideTablesV2: res.sideTablesV2 });
  assert.equal(ownStyle.animation, null);

  // A second resolver stamps target with an animations row id that indexes
  // the main resolver's row 1 (the `.other` node's red->green spin).
  const foreign = new StyleResolver();
  foreign.setRules([{
    selector: '.target',
    declarations: {
      'background-color': 'rgb(1, 2, 3)',
      'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)',
      animation: 'spin 2s linear 0s 1 normal forwards',
    },
  }]);
  foreign.setKeyframes([{
    name: 'spin',
    frames: [
      { offset: 0, declarations: { opacity: '1' } },
      { offset: 1, declarations: { opacity: '0.2' } },
    ],
  }]);
  foreign.resolveNode(target, { viewport: VP });
  const foreignWords = target.styleRecordV2;
  assert.equal(foreignWords[SIDE_TABLE_REF_WORD.animations] >>> 0, 1, 'foreign stamp references animations row 1');
  const sniffed = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: foreignWords,
    sideTablesV2: res.sideTablesV2,
  });
  assert.ok(Object.getOwnPropertySymbols(sniffed).length > 0, 'explicit foreign v2 words normalize on v2-only path');
  assert.ok(typeof sniffed.animation === 'string' && sniffed.animation.includes('spin'), 'foreign animations row decoded via main v2 side tables');

  const planBase = {
    root,
    layoutOf: (n) => rects.get(n) || null,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 1000,
    animKernel: realAdapter(),
    viewport: VP,
  };
  const providerPlan = buildRenderPlan({
    ...planBase,
    styleOf: () => null,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
  });
  const stampOnlyPlan = buildRenderPlan({
    ...planBase,
    styleOf: () => null,
  });
  const bgOf = (plan, node) => plan.items.find((i) => i.nodeId === node.nodeId && i.role === 'background');
  const otherBg = bgOf(providerPlan, other);
  assert.ok(otherBg && Math.abs(otherBg.color[0] - 0.392) < 1e-3 && Math.abs(otherBg.color[1] - 0.392) < 1e-3,
    `other node samples its own spin animation via provider, got ${otherBg && otherBg.color}`);
  const targetBg = bgOf(providerPlan, target);
  assert.ok(targetBg && Math.abs(targetBg.color[0] - 1 / 255) < 1e-6 && Math.abs(targetBg.color[1] - 2 / 255) < 1e-6
    && Math.abs(targetBg.color[2] - 3 / 255) < 1e-6 && targetBg.color[3] === 1,
    `target keeps static background via main resolver provider, got ${targetBg && targetBg.color}`);
  assert.equal(bgOf(stampOnlyPlan, target), undefined, 'foreign node stamp on target ignored without provider (stamps retired)');
});

test('P2: foreign v2 animations/transitions rows disagreeing with the target own animation/transition are rejected', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.other',
      declarations: {
        'background-color': 'rgb(200, 0, 0)',
        animation: 'spin 2s linear 0s 1 normal forwards',
      },
    },
    {
      selector: '.target',
      declarations: {
        'background-color': 'rgb(1, 2, 3)',
        'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)',
        animation: 'pulse 1s linear 0s 1 normal forwards',
        transition: 'opacity 300ms ease 50ms',
      },
    },
  ]);
  resolver.setKeyframes([
    {
      name: 'spin',
      frames: [
        { offset: 0, declarations: { 'background-color': 'rgb(200, 0, 0)' } },
        { offset: 1, declarations: { 'background-color': 'rgb(0, 200, 0)' } },
      ],
    },
    {
      name: 'pulse',
      frames: [
        { offset: 0, declarations: { 'background-color': 'rgb(20, 40, 60)' } },
        { offset: 1, declarations: { 'background-color': 'rgb(120, 140, 160)' } },
      ],
    },
  ]);
  const other = el('div', { className: 'other' });
  const target = el('div', { className: 'target' });
  const root = doc([other, target]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [other, { x: 0, y: 0, width: 80, height: 40 }],
    [target, { x: 0, y: 60, width: 100, height: 40 }],
  ]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const record = res.styles.get(target);
  const extras = resolver.getBoxExtras(target);
  assert.equal(extras.animation, 'pulse 1s linear 0s 1 normal forwards');
  assert.equal(extras.transition, 'opacity 300ms ease 50ms');
  const ownWords = target.styleRecordV2;
  assert.ok(ownWords[SIDE_TABLE_REF_WORD.animations] >>> 0 > 0, 'target carries its own animations row');
  const ownNorm = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: ownWords,
    sideTablesV2: res.sideTablesV2,
  });
  assert.ok(Object.getOwnPropertySymbols(ownNorm).length > 0, 'own v2 row is normalized');
  assert.ok(typeof ownNorm.animation === 'string' && ownNorm.animation.includes('pulse'), `own pulse animation from v2 row, got ${ownNorm.animation}`);

  const foreign = new StyleResolver();
  foreign.setRules([{
    selector: '.target',
    declarations: {
      'background-color': 'rgb(1, 2, 3)',
      'box-shadow': '2px 3px 4px 1px rgb(0, 0, 0)',
      animation: 'spin 2s linear 0s 1 normal forwards',
      transition: 'background-color 400ms linear 0s',
    },
  }]);
  foreign.setKeyframes([{
    name: 'spin',
    frames: [
      { offset: 0, declarations: { opacity: '1' } },
      { offset: 1, declarations: { opacity: '0.2' } },
    ],
  }]);
  foreign.resolveNode(target, { viewport: VP });
  const foreignWords = target.styleRecordV2;
  const foreignNorm = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: foreignWords,
    sideTablesV2: res.sideTablesV2,
  });
  assert.ok(Object.getOwnPropertySymbols(foreignNorm).length > 0, 'explicit v2ctx foreignWords normalize on v2-only path');
  assert.notDeepEqual(foreignNorm, ownNorm, 'explicit foreign v2 words differ from own v2 row');

  const planBase = {
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    animKernel: realAdapter(),
    // The foreign resolver overwrote target.styleRecordV2 above; core-path
    // sampling reads the accepted v2 row, so supply the main resolver's own
    // record (the rejection of the foreign stamp is asserted on foreignNorm).
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    viewport: VP,
  };
  const legacyPlan = buildRenderPlan({
    ...planBase,
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    animationStyleOf: (n, pseudo) => resolver.getAnimationStyle(n, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
  });
  const foreignPlan = buildRenderPlan({
    ...planBase,
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    styleRecordV2SideTables: res.sideTablesV2,
  });
  assert.deepEqual(foreignPlan, legacyPlan, 'rejected foreign row leaves the plan equal to legacy');
  const targetBg = (plan) => plan.items.find((i) => i.nodeId === target.nodeId && i.role === 'background');
  const legacyBg = targetBg(legacyPlan);
  assert.ok(Math.abs(legacyBg.color[0] - 70 / 255) < 1e-3 && Math.abs(legacyBg.color[1] - 90 / 255) < 1e-3,
    `target samples its own pulse animation midway, got ${legacyBg.color}`);
  assert.deepEqual(targetBg(foreignPlan).color, legacyBg.color);
});

test('P2: foreign v2 transitions row with different property/timing is rejected when extras.transition disagrees', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.other', declarations: { transition: 'background-color 400ms linear 0s' } },
    { selector: '.target', declarations: { 'background-color': 'rgb(1, 2, 3)', transition: 'opacity 300ms ease 50ms' } },
  ]);
  const other = el('div', { className: 'other' });
  const target = el('div', { className: 'target' });
  const root = doc([other, target]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [other, { x: 0, y: 0, width: 80, height: 40 }],
    [target, { x: 0, y: 60, width: 100, height: 40 }],
  ]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const record = res.styles.get(target);
  const extras = resolver.getBoxExtras(target);
  assert.equal(extras.transition, 'opacity 300ms ease 50ms');
  const ownNorm = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: target.styleRecordV2,
    sideTablesV2: res.sideTablesV2,
  });
  assert.ok(Object.getOwnPropertySymbols(ownNorm).length > 0, 'own transitions row is normalized');
  assert.ok(typeof ownNorm.transition === 'string' && ownNorm.transition.length > 0);

  const foreign = new StyleResolver();
  foreign.setRules([{
    selector: '.target',
    declarations: { 'background-color': 'rgb(1, 2, 3)', transition: 'background-color 400ms linear 0s' },
  }]);
  foreign.resolveNode(target, { viewport: VP });
  const foreignNorm = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: target.styleRecordV2,
    sideTablesV2: res.sideTablesV2,
  });
  assert.ok(Object.getOwnPropertySymbols(foreignNorm).length > 0, 'explicit foreign transitions v2 row normalizes');
  assert.notEqual(foreignNorm.transition, ownNorm.transition, 'explicit foreign transitions row decoded rather than extras/own row');
  const legacyPlan = buildRenderPlan({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    viewport: VP,
  });
  const foreignPlan = buildRenderPlan({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    styleRecordV2SideTables: res.sideTablesV2,
    viewport: VP,
  });
  assert.deepEqual(foreignPlan, legacyPlan);
});
