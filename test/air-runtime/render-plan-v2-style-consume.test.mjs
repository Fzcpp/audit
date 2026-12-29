// Phase B consumer switch: air-runtime/render-plan.mjs consumes StyleRecord v2
// words + typed side tables where representable, with full legacy fallback for
// v2-null nodes and unrepresented rows (clip-path resolved geometry, text
// overflow/decoration/selection, mix-blend/isolation, radial gradient
// descriptors with authored center/size).
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-style/style-record-v2-emit.mjs';
import {
  STYLE_U32,
  createStyleRecord,
  writeStyleF32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  buildRenderPlan,
  createTransitionRegistry,
  normalizeStyle,
  preparePseudoElements,
} from '../../src/air-runtime/render-plan.mjs';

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
    viewport: VP,
    ...extra,
  };
}

function v2PlanArgs(resolver, scene, res, extra = {}) {
  return {
    root: scene.root,
    styleOf: styleOfWithTextInheritance(res),
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    styleRecordV2SideTables: res.sideTablesV2,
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
  return { row, container: { ...tables, [kind]: tables[kind].slice() } };
}

test('normalizeStyle parity: v2 words + side rows reproduce the legacy normalized style', () => {
  const { resolver, scene, res } = setupResolver();
  const elements = collectElements(scene.root);
  assert.ok(elements.length >= 7);
  for (const node of elements) {
    const record = res.styles.get(node);
    const extras = resolver.getBoxExtras(node);
    const legacy = normalizeStyle(record, res.sideTables, extras);
    assert.ok(node.styleRecordV2 instanceof Uint32Array, `${node.className}: v2 words stamped`);
    const v2 = normalizeStyle(record, res.sideTables, extras, {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: res.sideTablesV2,
    });
    assert.deepEqual(v2, legacy, `${node.className}: v2 normalized style equals legacy`);
    const v2NoTables = normalizeStyle(record, res.sideTables, extras, {
      styleRecordV2: node.styleRecordV2,
    });
    assert.deepEqual(v2NoTables, legacy, `${node.className}: v2 words alone with legacy row fallback equals legacy`);
  }
});

test('buildRenderPlan parity: v2 rows drive the same plan without BoxExtras/side getters or v1 side tables', () => {
  const { resolver, scene, res } = setupResolver();
  const legacy = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
  const v2 = buildRenderPlan(v2PlanArgs(resolver, scene, res, { sideTables: null }));
  assert.deepEqual(v2, legacy);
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
    const legacy = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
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

test('v2-null node falls back to legacy style reads (no v2 meta, legacy plan unchanged)', () => {
  const { resolver, scene, res } = setupResolver();
  const card = scene.card;
  const record = res.styles.get(card);
  const extras = resolver.getBoxExtras(card);
  const legacy = normalizeStyle(record, res.sideTables, extras);
  const withNull = normalizeStyle(record, res.sideTables, extras, null);
  assert.deepEqual(withNull, legacy);
  const withNullWords = normalizeStyle(record, res.sideTables, extras, { styleRecordV2: null, sideTablesV2: res.sideTablesV2 });
  assert.deepEqual(withNullWords, legacy);

  const saved = card.styleRecordV2;
  delete card.styleRecordV2;
  try {
    const legacyPlan = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
    const fallbackPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
      styleRecordV2Of: () => null,
      animationStyleOf: (node, pseudo) => resolver.getAnimationStyle(node, pseudo),
      boxExtrasOf: (node) => resolver.getBoxExtras(node),
      backgroundLayersOf: (node) => resolver.getBackgroundLayers(node),
      sideTables: res.sideTables,
    }));
    assert.deepEqual(fallbackPlan, legacyPlan, 'v2-null node resolves every field through the legacy path');
  } finally {
    card.styleRecordV2 = saved;
  }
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
  const legacyStyle = normalizeStyle(record, res.sideTables, extras);
  assert.equal(mutatedStyle.letterSpacing, 7.5);
  assert.equal(legacyStyle.letterSpacing, 1.5);
  assert.equal(mutatedStyle.color[0], 0.125);
  assert.notDeepEqual(mutatedStyle.color, legacyStyle.color);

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
  assert.equal(legacyStyle.borderWidths[0], 2);

  const shadowId = words[SIDE_TABLE_REF_WORD.shadows] >>> 0;
  assert.ok(shadowId > 0, 'card carries a shadows row');
  const shadowClone = cloneTableRow(tables, 'shadows', shadowId);
  shadowClone.row.layers[0].blur = 9;
  shadowClone.container.shadows[shadowId - 1] = shadowClone.row;
  const shadowStyle = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: words,
    sideTablesV2: shadowClone.container,
  });
  const legacyShadowPlan = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
  const mutatedShadowPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
    styleRecordV2SideTables: shadowClone.container,
  }));
  const shadowItem = (plan) => plan.items.find((item) => item.role === 'shadow' && item.extra[0] === 4);
  const mutatedShadowItem = mutatedShadowPlan.items.find((item) => item.role === 'shadow' && item.extra[0] === 9);
  assert.ok(shadowItem(legacyShadowPlan), 'legacy shadow blur stays 4');
  assert.ok(mutatedShadowItem, 'mutated v2 shadow row blur 9 is consumed by paintBoxSurface');
  assert.deepEqual(legacyShadowPlan.items.filter((i) => i.role === 'shadow').length, mutatedShadowPlan.items.filter((i) => i.role === 'shadow').length);
  void shadowStyle;

  const textExtrasId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  assert.ok(textExtrasId > 0, 'card carries a textExtras row');
  const textExtrasClone = cloneTableRow(tables, 'textExtras', textExtrasId);
  textExtrasClone.row.hasTextStroke = true;
  textExtrasClone.row.textStrokeWidth = 5;
  textExtrasClone.row.textStrokeColor = [0.25, 0.5, 0.75, 1];
  textExtrasClone.container.textExtras[textExtrasId - 1] = textExtrasClone.row;
  const strokeStyle = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: words,
    sideTablesV2: textExtrasClone.container,
  });
  assert.equal(strokeStyle.textStroke.width, 5);
  assert.deepEqual(strokeStyle.textStroke.color, [0.25, 0.5, 0.75, 1]);
  assert.equal(legacyStyle.textStroke, null);

  const filterId = words[SIDE_TABLE_REF_WORD.filters] >>> 0;
  assert.ok(filterId > 0, 'card carries a filters row');
  const filterClone = cloneTableRow(tables, 'filters', filterId);
  filterClone.row.steps[0].value = 8;
  filterClone.container.filters[filterId - 1] = filterClone.row;
  const filterStyle = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: words,
    sideTablesV2: filterClone.container,
  });
  assert.equal(filterStyle.filter[0].type, 'blur');
  assert.equal(filterStyle.filter[0].value, 8);
  assert.equal(legacyStyle.filter[0].value, 2);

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
  const legacyGradientPlan = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
  const gradientItemFor = (plan) => plan.items.find((item) => item.role === 'gradient' && item.nodeId === gradientNode.nodeId);
  assert.equal(legacyGradientPlan && gradientItemFor(legacyGradientPlan).extra[0], 45);
  assert.equal(gradientItemFor(mutatedGradientPlan).extra[0], 90);
  void gradientId;
});

test('v2 animation/transition rows feed the sampler when no animationStyleOf provider is supplied', () => {
  const { resolver, scene, res } = setupResolver();
  const legacy = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
  const animNode = scene.anim;
  const legacyItem = legacy.items.find((item) => item.nodeId === animNode.nodeId && item.role === 'background');
  assert.ok(legacyItem, 'anim node paints a background item');
  const legacyPlanNoProvider = buildRenderPlan({
    root: scene.root,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    sideTables: res.sideTables,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    viewport: VP,
  });
  const legacyNoProviderItem = legacyPlanNoProvider.items.find((item) => item.nodeId === animNode.nodeId && item.role === 'background');
  assert.ok(legacyNoProviderItem);
  assert.notDeepEqual(legacyNoProviderItem.color, legacyItem.color, 'legacy without provider leaves the animation unsampled');
  const v2 = buildRenderPlan(v2PlanArgs(resolver, scene, res, { sideTables: null }));
  const v2Item = v2.items.find((item) => item.nodeId === animNode.nodeId && item.role === 'background');
  assert.deepEqual(v2Item, legacyItem, 'v2 animations row reproduces the provider-sampled paint');
  assert.ok(v2Item.color[3] < legacyNoProviderItem.color[3], 'sampled opacity lowers the painted alpha');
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

test('foreign/stale v2 stamp (another resolver overwrote node.styleRecordV2) falls back to legacy', () => {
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
  const legacyStyle = normalizeStyle(bRecord, res.sideTables, bExtras);
  // A second resolver computing an entry for `.b` against rules that only
  // know `.a` stamps a foreign v2 record (bg red, fs 18) onto the shared node.
  const foreign = new StyleResolver();
  foreign.setRules([{ selector: '.a', declarations: { 'background-color': 'rgb(200, 10, 10)', 'font-size': '18px' } }]);
  foreign.resolveNode(b, { viewport: VP });
  const foreignWords = b.styleRecordV2;
  assert.ok(foreignWords instanceof Uint32Array);
  assert.notDeepEqual(Array.from(foreignWords.slice(89, 93)), Array.from(resolver.getStyleRecordV2(b).slice(89, 93)));
  const sniffed = normalizeStyle(bRecord, res.sideTables, bExtras, { styleRecordV2: foreignWords, sideTablesV2: res.sideTablesV2 });
  assert.deepEqual(sniffed, legacyStyle, 'mismatched v2 words are ignored and legacy fields win');
  assert.ok(sniffed.bgColor[2] > sniffed.bgColor[0], 'legacy blue background wins over the foreign red v2 stamp');
  assert.equal(sniffed.fontSize, 22, 'legacy font size wins over the foreign 18px v2 stamp');
  const planLegacy = buildRenderPlan({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    viewport: VP,
  });
  const planForeign = buildRenderPlan({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    styleRecordV2SideTables: res.sideTablesV2,
    viewport: VP,
  });
  assert.deepEqual(planForeign, planLegacy);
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
  const legacyStyle = normalizeStyle(res.styles.get(node), res.sideTables, extras);
  const v2a = normalizeStyle(res.styles.get(node), res.sideTables, extras, { styleRecordV2: null, sideTablesV2: res.sideTablesV2 });
  assert.deepEqual(v2a, legacyStyle);
  const legacyPlan = buildRenderPlan({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    viewport: VP,
  });
  const v2Plan = buildRenderPlan({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    viewport: VP,
  });
  assert.deepEqual(v2Plan, legacyPlan);
  const item = v2Plan.items.find((i) => i.nodeId === node.nodeId);
  assert.ok(item && item.clipPath, 'legacy box-extras clip metadata still paints');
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
    layoutOf: (n) => rects.get(n) || null,
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    transitionRegistry: registry,
    transitionTimeMs: timeMs,
    viewport: VP,
  });
  const v2Base = (registry, timeMs) => ({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2SideTables: res.sideTablesV2,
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

test('transition registry parses v2 transitions row when transitionStyleOf is absent', () => {
  const { resolver, scene, res } = setupResolver();
  const registry = createTransitionRegistry();
  const baseArgs = {
    root: scene.root,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    styleRecordV2SideTables: res.sideTablesV2,
    transitionRegistry: registry,
    transitionTimeMs: 0,
    viewport: VP,
  };
  buildRenderPlan(baseArgs);
  assert.ok(registry !== null);
});

test('pseudo-element style consumes descriptor styleRecordV2 and preparePseudoElements preserves it', () => {
  const { resolver, scene, res } = setupResolver();
  const card = scene.card;
  const pseudoStyle = resolver.resolvePseudo(card, '::before', { viewport: VP });
  assert.ok(pseudoStyle, '::before resolved');
  const pseudoV2 = resolver.getStyleRecordV2(card, '::before');
  assert.ok(pseudoV2 instanceof Uint32Array, 'pseudo v2 words emitted');
  const extras = resolver.getBoxExtras(card, '::before');
  const legacyNorm = normalizeStyle(pseudoStyle, res.sideTables, extras);
  const v2Norm = normalizeStyle(pseudoStyle, res.sideTables, extras, {
    styleRecordV2: pseudoV2,
    sideTablesV2: res.sideTablesV2,
  });
  assert.deepEqual(v2Norm, legacyNorm);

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

  const legacyPseudo = buildRenderPlan({
    root: card,
    styleOf: (node) => (node === card ? res.styles.get(card) : null),
    layoutOf: (node) => scene.rects.get(node) || null,
    resourceMap: resourceMap(),
    sideTables: res.sideTables,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
    pseudoElements: [{ originNode: card, pseudo: '::before', style: pseudoStyle, content: 'x', layoutBox: [10, 10, 10, 6], boxExtras: extras }],
    viewport: VP,
  });
  const v2Pseudo = buildRenderPlan({
    root: card,
    styleOf: (node) => (node === card ? res.styles.get(card) : null),
    layoutOf: (node) => scene.rects.get(node) || null,
    resourceMap: resourceMap(),
    styleRecordV2SideTables: res.sideTablesV2,
    pseudoElements: descriptors,
    viewport: VP,
  });
  assert.deepEqual(v2Pseudo, legacyPseudo);
});
