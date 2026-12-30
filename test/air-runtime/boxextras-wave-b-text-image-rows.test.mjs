// M184: BoxExtras retirement Wave B. render-plan prefers the StyleRecord v2
// images row (word 119: objectFit/objectPosition) and textExtras row
// (word 117: textStroke/textFillColor/fontVariantNumeric/fontStyle/whiteSpace/
// wordBreak/overflowWrap) over the getBoxExtras fields, falling back to the
// extras record only when the row is absent (word 0) or undecodable; residual
// fields (textGradient, textDecoration, selectionStyle, mixBlendMode,
// isolation, backgroundClip) keep riding on extras. layout-options reads the
// same textExtras row (element, pseudo and inherited ancestor paths) from
// getStyleRecordV2 / getStyleRecordV2SideTables ahead of getBoxExtras.
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_WORD_BREAK,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { validateBoxExtrasRecord } from '../../src/air-contracts/side-records.mjs';
import {
  STYLE_U32,
  createStyleRecord,
  writeStyleF32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  buildRenderPlan,
  normalizeBoxExtras,
  normalizeStyle,
} from '../../src/air-runtime/render-plan.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';

let nextId = 1;

function el(tagName, opts = {}) {
  const node = {
    nodeId: opts.nodeId === undefined ? nextId++ : opts.nodeId,
    nodeType: 1,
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

function textNode(text) {
  return {
    nodeId: nextId++,
    nodeType: 3,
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
    nodeType: 9,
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
    selector: '.img-cover',
    declarations: {
      width: '120px',
      height: '40px',
      'object-fit': 'cover',
      'object-position': '25% 75%',
    },
  },
  {
    selector: '.img-default',
    declarations: {
      width: '120px',
      height: '40px',
      'object-fit': 'fill',
    },
  },
  {
    selector: '.img-pos',
    declarations: {
      width: '120px',
      height: '40px',
      'object-position': 'left top',
    },
  },
  {
    selector: '.text',
    declarations: {
      display: 'inline',
      'font-size': '20px',
      'font-weight': '600',
      'font-family': '"Arial", sans-serif',
      '-webkit-text-stroke': '2px rgb(1, 2, 3)',
      '-webkit-text-fill-color': 'rgb(9, 8, 7)',
      'font-variant-numeric': 'tabular-nums slashed-zero',
      'font-style': 'italic',
      'white-space': 'break-spaces',
      'word-break': 'keep-all',
      'overflow-wrap': 'anywhere',
      'letter-spacing': '2px',
      color: 'rgb(30, 40, 50)',
    },
  },
  {
    selector: '.ws-nowrap',
    declarations: {
      width: '40px',
      height: '30px',
      'white-space': 'nowrap',
      'text-align': 'center',
    },
  },
  {
    selector: '.plain',
    declarations: {
      width: '40px',
      height: '30px',
      'background-color': 'rgb(21, 22, 23)',
    },
  },
];

function buildFixture() {
  const imgCover = el('img', { className: 'img-cover', attributes: { src: IMG_SRC } });
  const imgDefault = el('img', { className: 'img-default', attributes: { src: IMG_SRC } });
  const imgPos = el('img', { className: 'img-pos', attributes: { src: IMG_SRC } });
  const text = textNode('Hi');
  const styled = el('span', { className: 'text', children: [text] });
  const ws = el('div', { className: 'ws-nowrap' });
  const plain = el('div', { className: 'plain' });
  const root = doc([imgCover, imgDefault, imgPos, styled, ws, plain]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [imgCover, { x: 10, y: 10, width: 120, height: 40 }],
    [imgDefault, { x: 10, y: 60, width: 120, height: 40 }],
    [imgPos, { x: 10, y: 110, width: 120, height: 40 }],
    [styled, { x: 10, y: 160, width: 80, height: 24 }],
    [text, { x: 12, y: 162, width: 50, height: 20 }],
    [ws, { x: 120, y: 160, width: 40, height: 30 }],
    [plain, { x: 180, y: 160, width: 40, height: 30 }],
  ]);
  return { root, imgCover, imgDefault, imgPos, styled, text, ws, plain, rects };
}

function setupResolver() {
  const resolver = new StyleResolver();
  resolver.setRules(RULES);
  const scene = buildFixture();
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  return { resolver, scene, res };
}

function hasV2Meta(style) {
  return Object.getOwnPropertySymbols(style).length > 0;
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

function legacyPlanArgs(resolver, scene, res) {
  return {
    root: scene.root,
    styleOf: styleOfWithTextInheritance(res),
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    sideTables: res.sideTables,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
    backgroundLayersOf: (node) => resolver.getBackgroundLayers(node),
    viewport: VP,
  };
}

function v2PlanArgs(resolver, scene, res, extra = {}) {
  return {
    root: scene.root,
    styleOf: styleOfWithTextInheritance(res),
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    sideTables: null,
    styleRecordV2SideTables: res.sideTablesV2,
    viewport: VP,
    ...extra,
  };
}

function cloneTableRow(tables, kind, id) {
  const row = JSON.parse(JSON.stringify(tables[kind][id - 1]));
  return { row, container: { ...tables, [kind]: tables[kind].slice() } };
}

const ELEMENTS = ['imgCover', 'imgDefault', 'imgPos', 'styled', 'ws', 'plain'];
const OWNED_KEYS = [
  'objectFit', 'objectPosition',
  'textStroke', 'textFillColor', 'fontVariantNumeric',
  'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap',
];

function ownedSnapshot(style) {
  const out = {};
  for (const key of OWNED_KEYS) out[key] = style[key];
  return out;
}

test('M184 normalizeStyle parity: images/textExtras row-owned fields match the legacy extras path', () => {
  const { resolver, scene, res } = setupResolver();
  for (const name of ELEMENTS) {
    const node = scene[name];
    const record = res.styles.get(node);
    const extras = resolver.getBoxExtras(node);
    const words = node.styleRecordV2;
    assert.ok(words instanceof Uint32Array, `${name}: v2 words stamped`);
    if (extras) {
      assert.equal(
        validateBoxExtrasRecord(normalizeBoxExtras(extras), { strict: true }).ok,
        true,
        `${name}: normalizeBoxExtras output (incl. typography keywords) strict-validates`,
      );
    }

    const legacy = normalizeStyle(record, res.sideTables, extras);
    const mixed = normalizeStyle(record, res.sideTables, extras, {
      styleRecordV2: words,
      sideTablesV2: res.sideTablesV2,
    });
    assert.deepEqual(mixed, legacy, `${name}: mixed v2+extras equals legacy`);
    assert.ok(hasV2Meta(mixed), `${name}: mixed keeps v2 meta`);

    const v2Only = normalizeStyle(record, null, null, {
      styleRecordV2: words,
      sideTablesV2: res.sideTablesV2,
    });
    assert.ok(hasV2Meta(v2Only), `${name}: v2-only keeps v2 meta`);
    assert.deepEqual(ownedSnapshot(v2Only), ownedSnapshot(legacy), `${name}: v2-only owned fields equal legacy`);
  }

  // Guard against a vacuous parity: the row-owned fields carry the authored values.
  const cover = normalizeStyle(res.styles.get(scene.imgCover), null, null, {
    styleRecordV2: scene.imgCover.styleRecordV2,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(cover.objectFit, 'cover');
  assert.equal(cover.objectPosition, '25% 75%');
  const pos = normalizeStyle(res.styles.get(scene.imgPos), null, null, {
    styleRecordV2: scene.imgPos.styleRecordV2,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(pos.objectFit, 'fill', 'object-position-only node keeps the declared fill fit');
  assert.equal(pos.objectPosition, 'left top');
  const text = normalizeStyle(res.styles.get(scene.styled), null, null, {
    styleRecordV2: scene.styled.styleRecordV2,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(text.fontStyle, 'italic');
  assert.equal(text.whiteSpace, 'break-spaces');
  assert.equal(text.wordBreak, 'keep-all');
  assert.equal(text.overflowWrap, 'anywhere');
  assert.deepEqual(text.fontVariantNumeric, ['tabular-nums', 'slashed-zero']);
  assert.equal(text.textStroke.width, 2);
  assert.deepEqual(text.textFillColor, [9 / 255, 8 / 255, 7 / 255, 1]);
});

test('M184 buildRenderPlan parity: v2-only images/textExtras rows emit a byte-identical plan', () => {
  const { resolver, scene, res } = setupResolver();
  const legacy = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
  const v2 = buildRenderPlan(v2PlanArgs(resolver, scene, res));
  assert.deepEqual(v2, legacy);
  assert.equal(JSON.stringify(v2), JSON.stringify(legacy), 'plans are byte-identical JSON');

  const coverImage = v2.items.find((item) => item.nodeId === scene.imgCover.nodeId && item.role === 'image');
  assert.ok(coverImage, 'imgCover emits an image item');
  assert.equal(coverImage.objectFit, 'cover');
  assert.equal(coverImage.objectPosition, '25% 75%');
  const posImage = v2.items.find((item) => item.nodeId === scene.imgPos.nodeId && item.role === 'image');
  assert.ok(posImage, 'imgPos emits an image item');
  assert.equal(posImage.objectFit, 'fill');
  assert.equal(posImage.objectPosition, 'left top');
  const glyph = v2.items.find((item) => item.nodeId === scene.text.nodeId && item.role === 'glyph');
  assert.ok(glyph, 'text glyph item');
  assert.equal(glyph.textStroke.width, 2);
  assert.deepEqual(glyph.textFillColor, [9 / 255, 8 / 255, 7 / 255, 1]);
  assert.deepEqual(glyph.fontVariantNumeric, ['tabular-nums', 'slashed-zero']);
});

test('M184 corrupt images/textExtras rows fail closed; disagreeing extras reject the v2 stamp', () => {
  const { resolver, scene, res } = setupResolver();
  const tables = res.sideTablesV2;

  // --- corrupt images row (objectFit code 99) ---
  {
    const node = scene.imgCover;
    const words = node.styleRecordV2;
    const record = res.styles.get(node);
    const extras = resolver.getBoxExtras(node);
    const legacy = normalizeStyle(record, res.sideTables, extras);
    const imageId = words[SIDE_TABLE_REF_WORD.images] >>> 0;
    assert.ok(imageId > 0, 'imgCover carries an images row');
    const bad = cloneTableRow(tables, 'images', imageId);
    bad.row.objectFit = 99;
    bad.container.images[imageId - 1] = bad.row;

    const rejectedMixed = normalizeStyle(record, res.sideTables, extras, {
      styleRecordV2: words,
      sideTablesV2: bad.container,
    });
    assert.equal(hasV2Meta(rejectedMixed), false, 'corrupt images row rejects the v2 stamp');
    assert.deepEqual(rejectedMixed, legacy, 'rejected stamp falls back to legacy extras');

    const rejectedV2Only = normalizeStyle(record, null, null, {
      styleRecordV2: words,
      sideTablesV2: bad.container,
    });
    assert.equal(hasV2Meta(rejectedV2Only), false);
    assert.equal(rejectedV2Only.objectFit, null, 'corrupt images row fails closed without extras');
    assert.equal(rejectedV2Only.objectPosition, null);
  }

  // --- corrupt textExtras rows (unknown enum / malformed stroke) ---
  {
    const node = scene.styled;
    const words = node.styleRecordV2;
    const record = res.styles.get(node);
    const extras = resolver.getBoxExtras(node);
    const legacy = normalizeStyle(record, res.sideTables, extras);
    const textId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
    assert.ok(textId > 0, 'styled carries a textExtras row');

    const badEnum = cloneTableRow(tables, 'textExtras', textId);
    badEnum.row.whiteSpace = 99;
    badEnum.container.textExtras[textId - 1] = badEnum.row;
    const rejectedEnum = normalizeStyle(record, res.sideTables, extras, {
      styleRecordV2: words,
      sideTablesV2: badEnum.container,
    });
    assert.equal(hasV2Meta(rejectedEnum), false, 'unknown textExtras enum rejects the v2 stamp');
    assert.deepEqual(rejectedEnum, legacy, 'rejected enum stamp falls back to legacy extras');
    const enumOnly = normalizeStyle(record, null, null, {
      styleRecordV2: words,
      sideTablesV2: badEnum.container,
    });
    assert.equal(hasV2Meta(enumOnly), false);
    assert.equal(enumOnly.whiteSpace, 'normal', 'corrupt textExtras row fails closed without extras');
    assert.equal(enumOnly.fontStyle, 'normal');
    assert.equal(enumOnly.textStroke, null);

    const badStroke = cloneTableRow(tables, 'textExtras', textId);
    badStroke.row.hasTextStroke = true;
    badStroke.row.textStrokeWidth = 0;
    badStroke.container.textExtras[textId - 1] = badStroke.row;
    const rejectedStroke = normalizeStyle(record, res.sideTables, extras, {
      styleRecordV2: words,
      sideTablesV2: badStroke.container,
    });
    assert.equal(hasV2Meta(rejectedStroke), false, 'malformed textStroke row rejects the v2 stamp');
    assert.equal(rejectedStroke.textStroke.width, 2, 'rejected stamp falls back to the legacy extras stroke');
  }

  // --- present rows disagreeing with extras are rejected (fail-closed) ---
  const reject = (name, mutate, label) => {
    const node = scene[name];
    const extras = resolver.getBoxExtras(node);
    assert.ok(extras && typeof extras === 'object', `${label}: extras exist`);
    const mutated = mutate({ ...extras });
    const style = normalizeStyle(res.styles.get(node), res.sideTables, mutated, {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: tables,
    });
    assert.equal(hasV2Meta(style), false, `${label}: disagreeing extras reject the v2 stamp`);
    return style;
  };
  reject('imgCover', (e) => ({ ...e, objectFit: 'contain' }), 'objectFit');
  reject('imgCover', (e) => ({ ...e, objectPosition: '0% 0%' }), 'objectPosition');
  reject('styled', (e) => ({ ...e, fontStyle: 'normal' }), 'fontStyle');
  reject('styled', (e) => ({ ...e, whiteSpace: 'normal' }), 'whiteSpace');
  reject('styled', (e) => ({ ...e, wordBreak: 'normal' }), 'wordBreak');
  reject('styled', (e) => ({ ...e, overflowWrap: 'normal' }), 'overflowWrap');
  reject('styled', (e) => ({ ...e, fontVariantNumeric: ['normal'] }), 'fontVariantNumeric');
  reject('styled', (e) => ({ ...e, textFillColor: [1, 0, 0, 1] }), 'textFillColor');
  const strokeRejected = reject('styled', (e) => ({
    ...e,
    textStroke: { ...e.textStroke, width: 5 },
  }), 'textStroke');
  assert.equal(strokeRejected.textStroke.width, 5, 'rejected stroke stamp uses the legacy extras stroke');

  // --- matching extras re-admit the stamp ---
  for (const name of ['imgCover', 'imgDefault', 'imgPos', 'styled', 'ws']) {
    const node = scene[name];
    const style = normalizeStyle(res.styles.get(node), res.sideTables, resolver.getBoxExtras(node), {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: tables,
    });
    assert.ok(hasV2Meta(style), `${name}: matching extras admit the stamp`);
  }
});

test('M184 absent (word 0) images/textExtras rows keep the legacy extras fallback', () => {
  const { resolver, scene, res } = setupResolver();
  const node = scene.plain;
  const record = res.styles.get(node);
  const words = node.styleRecordV2;
  const tables = res.sideTablesV2;
  assert.equal(words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, 'plain node has no images row');
  assert.equal(words[SIDE_TABLE_REF_WORD.textExtras] >>> 0, 0, 'plain node has no textExtras row');

  const textGradient = {
    type: 'linear',
    angle: 45,
    stops: [
      { color: [1, 0, 0, 1], position: 0 },
      { color: [0, 0, 1, 1], position: 1 },
    ],
  };
  const hostileExtras = {
    objectFit: 'cover',
    objectPosition: '10% 20%',
    textStroke: { width: 3, color: [1, 0, 0, 1] },
    textFillColor: [0, 1, 0, 1],
    fontVariantNumeric: ['ordinal', 'tabular-nums'],
    fontStyle: 'italic',
    whiteSpace: 'break-spaces',
    wordBreak: 'keep-all',
    overflowWrap: 'break-word',
    // Residual fields with no v2 row keep riding on extras.
    textGradient,
    textDecoration: { lines: ['underline'], style: 'solid', color: [1, 0, 0, 1], thickness: 1 },
    selectionStyle: { backgroundColor: [0, 0, 1, 1], color: [1, 1, 1, 1] },
    mixBlendMode: 'multiply',
    isolation: 'isolate',
    backgroundClip: 'text',
  };

  const legacy = normalizeStyle(record, res.sideTables, hostileExtras);
  assert.equal(legacy.objectFit, 'cover');
  assert.equal(legacy.objectPosition, '10% 20%');
  assert.equal(legacy.fontStyle, 'italic');
  assert.equal(legacy.whiteSpace, 'break-spaces');
  assert.equal(legacy.wordBreak, 'keep-all');
  assert.equal(legacy.overflowWrap, 'break-word');
  assert.equal(legacy.textStroke.width, 3);
  assert.deepEqual(legacy.textFillColor, [0, 1, 0, 1]);
  assert.deepEqual(legacy.fontVariantNumeric, ['ordinal', 'tabular-nums']);

  const v2WithExtras = normalizeStyle(record, res.sideTables, hostileExtras, {
    styleRecordV2: words,
    sideTablesV2: tables,
  });
  assert.ok(hasV2Meta(v2WithExtras), 'empty rows still keep the accepted stamp');
  assert.deepEqual(ownedSnapshot(v2WithExtras), ownedSnapshot(legacy), 'word-0 rows fall back to extras');
  assert.deepEqual(v2WithExtras.textGradient, textGradient);
  assert.deepEqual(v2WithExtras.textDecoration, legacy.textDecoration);
  assert.deepEqual(v2WithExtras.selectionStyle, legacy.selectionStyle);
  assert.equal(v2WithExtras.mixBlendMode, 'multiply');
  assert.equal(v2WithExtras.isolation, 'isolate');
  assert.equal(v2WithExtras.backgroundClip, 'text');

  // With no extras at all the same empty rows resolve to the CSS defaults.
  const v2Only = normalizeStyle(record, null, null, {
    styleRecordV2: words,
    sideTablesV2: tables,
  });
  assert.ok(hasV2Meta(v2Only));
  assert.equal(v2Only.objectFit, null);
  assert.equal(v2Only.objectPosition, null);
  assert.equal(v2Only.textStroke, null);
  assert.equal(v2Only.textFillColor, null);
  assert.equal(v2Only.fontVariantNumeric, null);
  assert.equal(v2Only.fontStyle, 'normal');
  assert.equal(v2Only.whiteSpace, 'normal');
  assert.equal(v2Only.wordBreak, 'normal');
  assert.equal(v2Only.overflowWrap, 'normal');
});

test('M184 row-owned fields stop reading their extras properties after the consistency pass', () => {
  const { resolver, scene, res } = setupResolver();
  const owned = new Set(OWNED_KEYS);
  const countedExtras = (realExtras) => {
    const reads = new Map();
    const proxy = new Proxy(realExtras, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && owned.has(prop)) {
          reads.set(prop, (reads.get(prop) || 0) + 1);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { proxy, reads };
  };
  // M184 row-owned field sets: images (word 119) owns objectFit/objectPosition;
  // textExtras (word 117) owns stroke/fill/variant and the typography keywords.
  const IMAGES_ROW_KEYS = new Set(['objectFit', 'objectPosition']);
  const rowPresence = (words) => {
    const imagesPresent = (words[SIDE_TABLE_REF_WORD.images] >>> 0) !== 0;
    const textExtrasPresent = (words[SIDE_TABLE_REF_WORD.textExtras] >>> 0) !== 0;
    const present = new Set();
    const absent = new Set();
    for (const key of OWNED_KEYS) {
      const ownedByPresentRow = IMAGES_ROW_KEYS.has(key) ? imagesPresent : textExtrasPresent;
      (ownedByPresentRow ? present : absent).add(key);
    }
    return { present, absent };
  };
  // M255 word-119 policy: a node without object-fit/object-position carries no
  // images row (word 0), while both fixture nodes carry textExtras rows.
  const coverRows = rowPresence(scene.imgCover.styleRecordV2);
  const styledRows = rowPresence(scene.styled.styleRecordV2);
  assert.equal(coverRows.absent.size, 0, 'imgCover: images and textExtras rows are both present');
  assert.deepEqual(
    [...styledRows.present].sort(),
    OWNED_KEYS.filter((key) => !IMAGES_ROW_KEYS.has(key)).sort(),
    'styled: textExtras row owns the stroke/fill/variant and typography fields',
  );
  assert.deepEqual(
    [...styledRows.absent].sort(),
    ['objectFit', 'objectPosition'],
    'styled: absent images row leaves object-fit fields on the extras fallback',
  );

  // For a field owned by a present+decoded row, the mixed v2 path reads the
  // extras property only during the consistency cross-check, so its per-field
  // read count matches the legacy single-pass count exactly (a merge re-read
  // would double it). For a field whose row is absent (word 0), the consistency
  // pass reads it and the merge fallback reads it again to supply the legacy
  // extras value, so the mixed count is exactly twice the legacy count.
  for (const name of ['imgCover', 'styled']) {
    const node = scene[name];
    const record = res.styles.get(node);
    const words = node.styleRecordV2;
    const { present, absent } = rowPresence(words);
    const realExtras = resolver.getBoxExtras(node);
    const legacyCount = countedExtras(realExtras);
    const legacy = normalizeStyle(record, res.sideTables, legacyCount.proxy);
    const mixedCount = countedExtras(realExtras);
    const mixed = normalizeStyle(record, res.sideTables, mixedCount.proxy, {
      styleRecordV2: words,
      sideTablesV2: res.sideTablesV2,
    });
    assert.deepEqual(mixed, legacy, `${name}: counted extras still produce the legacy style`);
    assert.ok(hasV2Meta(mixed), `${name}: stamp accepted`);
    assert.ok(legacyCount.reads.size > 0, `${name}: legacy reads owned extras properties`);
    for (const key of OWNED_KEYS) {
      const legacyReads = legacyCount.reads.get(key) || 0;
      const mixedReads = mixedCount.reads.get(key) || 0;
      assert.ok(legacyReads > 0, `${name}: legacy path reads ${key}`);
      if (present.has(key)) {
        assert.equal(
          mixedReads,
          legacyReads,
          `${name}: ${key} owned by a present row reads only in the consistency pass`,
        );
      } else {
        assert.equal(
          mixedReads,
          legacyReads * 2,
          `${name}: ${key} absent row keeps the consistency pass plus the extras fallback merge`,
        );
      }
    }
    // Absent-row fallback contract: the styled node's object-fit fields have no
    // images row, so both values must come from the legacy extras fallback.
    if (absent.size > 0) {
      assert.equal(words[SIDE_TABLE_REF_WORD.images] >>> 0, 0, `${name}: absent images row is word 0`);
      assert.equal(mixed.objectFit, legacy.objectFit, `${name}: absent-row objectFit keeps the legacy fallback value`);
      assert.equal(
        mixed.objectPosition,
        legacy.objectPosition,
        `${name}: absent-row objectPosition keeps the legacy fallback value`,
      );
    }

    // Direct dead-read check: a fully skipped normalizeBoxExtras never touches
    // the owned properties at all.
    const skipReads = [];
    const skipProxy = new Proxy(realExtras, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && owned.has(prop)) skipReads.push(prop);
        return Reflect.get(target, prop, receiver);
      },
    });
    const skipFlags = {};
    for (const key of OWNED_KEYS) skipFlags[key] = true;
    const skipped = normalizeBoxExtras(skipProxy, { skipV2OwnedFields: skipFlags });
    assert.ok(skipped && typeof skipped === 'object');
    assert.deepEqual(skipReads, [], `${name}: skipped normalizeBoxExtras reads no row-owned extras property`);
    for (const key of ['objectFit', 'objectPosition', 'textStroke', 'textFillColor', 'fontVariantNumeric']) {
      assert.equal(skipped[key], null, `${name}: skipped ${key} normalizes to null`);
    }
    for (const key of ['fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap']) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(skipped, key),
        false,
        `${name}: normalizeBoxExtras keeps dropping ${key} (M819 contract shape)`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// layout-options: textExtras row on element / pseudo / inherited paths
// ---------------------------------------------------------------------------

const LAYOUT_VP = { width: 400, height: 300 };

function makeTextExtrasRow(overrides = {}) {
  return {
    hasTextStroke: false,
    textStrokeWidth: 0,
    textStrokeColor: [0, 0, 0, 0],
    hasTextFillColor: false,
    textFillColor: [0, 0, 0, 0],
    fontVariantNumericMask: 0,
    fontFamilyId: 0,
    fontStyle: SIDE_V2_FONT_STYLE.italic,
    whiteSpace: 6,
    wordBreak: SIDE_V2_WORD_BREAK.keepAll,
    overflowWrap: SIDE_V2_OVERFLOW_WRAP.anywhere,
    ...overrides,
  };
}

function v2TextRecord(row) {
  const words = new Uint32Array(128);
  if (row !== null) {
    words[SIDE_TABLE_REF_WORD.textExtras] = 1;
  }
  return {
    words,
    tables: { textExtras: row === null ? [] : [row] },
  };
}

function baseRecord() {
  const record = createStyleRecord();
  writeStyleF32(record, STYLE_U32.FONT_SIZE, 20);
  return record;
}

test('M184 layout-options getTextStyle prefers the v2 textExtras row and skips getBoxExtras', () => {
  const record = baseRecord();
  const { words, tables } = v2TextRecord(makeTextExtrasRow());
  let extrasReads = 0;
  const resolver = {
    resolveNode: () => record,
    getStyleRecordV2: () => words,
    getStyleRecordV2SideTables: () => tables,
    getBoxExtras: () => {
      extrasReads += 1;
      return { fontStyle: 'normal', whiteSpace: 'normal', wordBreak: 'normal', overflowWrap: 'normal' };
    },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: LAYOUT_VP });
  const style = hooks.getTextStyle({ nodeType: 1, tagName: 'DIV' }, LAYOUT_VP);
  assert.equal(extrasReads, 0, 'row-owned typography fields never consult getBoxExtras');
  assert.equal(style.fontStyle, 'italic');
  assert.equal(style.whiteSpace, 'break-spaces');
  assert.equal(style.wordBreak, 'keep-all');
  assert.equal(style.overflowWrap, 'anywhere');
  assert.equal(style.fontSize, 20);

  // A v2-only resolver (no resolveNode / getBoxExtras / side-entry lookup)
  // still exposes getTextStyle through the getStyleRecordV2 channel.
  const v2OnlyHooks = createResolverLayoutHooks({
    getStyleRecordV2: () => words,
    getStyleRecordV2SideTables: () => tables,
  }, { viewport: LAYOUT_VP });
  assert.equal(typeof v2OnlyHooks.getTextStyle, 'function', 'v2-only resolver exposes getTextStyle');
  const v2OnlyStyle = v2OnlyHooks.getTextStyle({ nodeType: 1, tagName: 'DIV' }, LAYOUT_VP);
  assert.equal(v2OnlyStyle.fontStyle, 'italic');
  assert.equal(v2OnlyStyle.whiteSpace, 'break-spaces');
  assert.equal(v2OnlyStyle.wordBreak, 'keep-all');
  assert.equal(v2OnlyStyle.overflowWrap, 'anywhere');
});

test('M240 layout-options getTextStyle uses entry.computedBox as the absent/undecodable-row fallback (getBoxExtras no longer read)', () => {
  // Absent row (word 0): the computed box side channel supplies the keywords.
  {
    const { words, tables } = v2TextRecord(null);
    let extrasReads = 0;
    const hooks = createResolverLayoutHooks({
      getStyleRecordV2: () => words,
      getStyleRecordV2SideTables: () => tables,
      _lookupSideEntry: () => ({
        computedBox: { relevant: true, fontStyle: 'oblique 10deg', whiteSpace: 'break-spaces', wordBreak: 'break-word', overflowWrap: 'break-word' },
      }),
      getBoxExtras: () => {
        extrasReads += 1;
        return { fontStyle: 'normal', whiteSpace: 'normal', wordBreak: 'normal', overflowWrap: 'normal' };
      },
    }, { viewport: LAYOUT_VP });
    const style = hooks.getTextStyle({ nodeType: 1, tagName: 'DIV' }, LAYOUT_VP);
    assert.equal(extrasReads, 0, 'absent row reads computedBox, never getBoxExtras');
    assert.equal(style.fontStyle, 'oblique 10deg');
    assert.equal(style.whiteSpace, 'break-spaces');
    assert.equal(style.wordBreak, 'break-word');
    assert.equal(style.overflowWrap, 'break-word');
  }
  // Undecodable row (unknown whiteSpace code): computedBox fallback, no row value leaks.
  {
    const { words, tables } = v2TextRecord(makeTextExtrasRow({ whiteSpace: 99, fontStyle: SIDE_V2_FONT_STYLE.oblique, wordBreak: SIDE_V2_WORD_BREAK.breakAll }));
    let extrasReads = 0;
    const hooks = createResolverLayoutHooks({
      getStyleRecordV2: () => words,
      getStyleRecordV2SideTables: () => tables,
      _lookupSideEntry: () => ({
        computedBox: { relevant: true, fontStyle: 'italic', whiteSpace: 'pre-wrap', wordBreak: 'keep-all', overflowWrap: 'anywhere' },
      }),
      getBoxExtras: () => {
        extrasReads += 1;
        return { fontStyle: 'normal', whiteSpace: 'normal', wordBreak: 'normal', overflowWrap: 'normal' };
      },
    }, { viewport: LAYOUT_VP });
    const style = hooks.getTextStyle({ nodeType: 1, tagName: 'DIV' }, LAYOUT_VP);
    assert.equal(extrasReads, 0, 'undecodable row reads computedBox, never getBoxExtras');
    assert.equal(style.fontStyle, 'italic');
    assert.equal(style.whiteSpace, 'pre-wrap');
    assert.equal(style.wordBreak, 'keep-all');
    assert.equal(style.overflowWrap, 'anywhere');
  }
  // A computedBox marked irrelevant (no box-extras declaration) is not consulted.
  {
    const { words, tables } = v2TextRecord(null);
    const hooks = createResolverLayoutHooks({
      getStyleRecordV2: () => words,
      getStyleRecordV2SideTables: () => tables,
      _lookupSideEntry: () => ({
        computedBox: { relevant: false, fontStyle: 'italic', whiteSpace: 'break-spaces', wordBreak: 'keep-all', overflowWrap: 'anywhere' },
      }),
    }, { viewport: LAYOUT_VP });
    const style = hooks.getTextStyle({ nodeType: 1, tagName: 'DIV' }, LAYOUT_VP) || {};
    assert.equal(style.fontStyle, undefined, 'irrelevant computedBox does not supply typography');
    assert.equal(style.whiteSpace, undefined);
    assert.equal(style.wordBreak, undefined);
    assert.equal(style.overflowWrap, undefined);
  }
  // Undecodable row with no extras channel: the row is not partially trusted.
  {
    const record = baseRecord();
    const { words, tables } = v2TextRecord(makeTextExtrasRow({ wordBreak: 77 }));
    const hooks = createResolverLayoutHooks({
      resolveNode: () => record,
      getStyleRecordV2: () => words,
      getStyleRecordV2SideTables: () => tables,
    }, { viewport: LAYOUT_VP });
    const style = hooks.getTextStyle({ nodeType: 1, tagName: 'DIV' }, LAYOUT_VP);
    assert.equal(style.fontStyle, undefined, 'undecodable row fails closed (no row field leaks)');
    assert.equal(style.whiteSpace, 'normal', 'legacy record slot still supplies whiteSpace');
    assert.equal(style.wordBreak, undefined);
    assert.equal(style.overflowWrap, undefined);
    assert.equal(style.fontSize, 20, 'record slots still fill the remaining fields');
  }
});

test('M184 layout-options getTextStyle reads pseudo-element v2 textExtras rows', () => {
  const origin = { nodeType: 1, tagName: 'SPAN', parentNode: null };
  const pseudoRecord = baseRecord();
  const elementRow = v2TextRecord(makeTextExtrasRow());
  const pseudoRow = v2TextRecord(makeTextExtrasRow({
    fontStyle: SIDE_V2_FONT_STYLE.oblique,
    whiteSpace: 5,
    wordBreak: SIDE_V2_WORD_BREAK.breakAll,
    overflowWrap: SIDE_V2_OVERFLOW_WRAP.breakWord,
  }));
  let extrasReads = 0;
  const resolver = {
    resolveNode: () => baseRecord(),
    resolvePseudo: (node, pseudo) => (node === origin && pseudo === '::before' ? pseudoRecord : null),
    getStyleRecordV2: (node, pseudo) => {
      if (node !== origin) return null;
      return pseudo === '::before' ? pseudoRow.words : (pseudo === null || pseudo === undefined ? elementRow.words : null);
    },
    getStyleRecordV2SideTables: () => elementRow.tables,
    getBoxExtras: () => {
      extrasReads += 1;
      return { fontStyle: 'normal', whiteSpace: 'normal', wordBreak: 'normal', overflowWrap: 'normal' };
    },
  };
  // Merge pseudo tables into the shared container so both rows resolve.
  const mergedTables = {
    textExtras: [
      ...elementRow.tables.textExtras,
      ...pseudoRow.tables.textExtras,
    ],
  };
  pseudoRow.words[SIDE_TABLE_REF_WORD.textExtras] = 2;
  resolver.getStyleRecordV2SideTables = () => mergedTables;

  const hooks = createResolverLayoutHooks(resolver, { viewport: LAYOUT_VP });
  const elementStyle = hooks.getTextStyle(origin, LAYOUT_VP);
  assert.equal(elementStyle.fontStyle, 'italic');
  assert.equal(elementStyle.whiteSpace, 'break-spaces');
  const pseudoStyle = hooks.getTextStyle({ nodeType: 1, pseudoOf: origin, pseudo: '::before' }, LAYOUT_VP);
  assert.equal(extrasReads, 0, 'both element and pseudo rows own their typography fields');
  assert.equal(pseudoStyle.fontStyle, 'oblique');
  assert.equal(pseudoStyle.whiteSpace, 'pre-line');
  assert.equal(pseudoStyle.wordBreak, 'break-all');
  assert.equal(pseudoStyle.overflowWrap, 'break-word');
  assert.equal(pseudoStyle.fontSize, 20);
});

test('M184 layout-options real resolver: element and ::before text styles come from their own rows', () => {
  const node = el('span', { className: 'text' });
  const root = doc([node]);
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.text',
      declarations: {
        'font-size': '20px',
        'font-style': 'italic',
        'white-space': 'break-spaces',
        'word-break': 'keep-all',
        'overflow-wrap': 'anywhere',
      },
    },
    {
      selector: '.text::before',
      declarations: {
        content: '"x"',
        'font-style': 'oblique',
        'white-space': 'pre-line',
        'word-break': 'break-all',
        'overflow-wrap': 'break-word',
      },
    },
  ]);
  resolver.resolveTree(root, { viewport: LAYOUT_VP });
  resolver.resolvePseudo(node, '::before', { viewport: LAYOUT_VP });
  assert.ok(resolver.getStyleRecordV2(node, '::before') instanceof Uint32Array, 'pseudo v2 record emitted');
  const hooks = createResolverLayoutHooks(resolver, { viewport: LAYOUT_VP });
  const elementStyle = hooks.getTextStyle(node, LAYOUT_VP);
  assert.equal(elementStyle.fontStyle, 'italic');
  assert.equal(elementStyle.whiteSpace, 'break-spaces');
  assert.equal(elementStyle.wordBreak, 'keep-all');
  assert.equal(elementStyle.overflowWrap, 'anywhere');
  const pseudoStyle = hooks.getTextStyle({ nodeType: 1, pseudoOf: node, pseudo: '::before' }, LAYOUT_VP);
  assert.equal(pseudoStyle.fontStyle, 'oblique');
  assert.equal(pseudoStyle.whiteSpace, 'pre-line');
  assert.equal(pseudoStyle.wordBreak, 'break-all');
  assert.equal(pseudoStyle.overflowWrap, 'break-word');
});

test('M184/M240 layout-options inherited fontStyle reads the ancestor v2 textExtras row before computedBox', () => {
  const ancestor = { nodeType: 1, tagName: 'SECTION', parentNode: null };
  const child = { nodeType: 3, parentNode: ancestor };
  const { words, tables } = v2TextRecord(makeTextExtrasRow({ fontStyle: SIDE_V2_FONT_STYLE.oblique }));
  const ancestorExtrasReads = [];
  const resolver = {
    resolveNode: () => null,
    _lookupSideEntry: () => null,
    getStyleRecordV2: (node) => (node === ancestor ? words : null),
    getStyleRecordV2SideTables: () => tables,
    getBoxExtras: (node) => {
      if (node === ancestor) {
        ancestorExtrasReads.push(node);
        throw new Error('ancestor extras read while row owned');
      }
      return null;
    },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: LAYOUT_VP });
  const style = hooks.getTextStyle(child, LAYOUT_VP);
  assert.equal(style.fontStyle, 'oblique', 'ancestor row fontStyle reaches the descendant');
  assert.equal(ancestorExtrasReads.length, 0, 'ancestor getBoxExtras not read while the row owns fontStyle');

  // Control: an absent ancestor row (word 0) falls back to the ancestor computedBox.
  // The direct parent has no entry so the inherited-fontStyle walk reaches the
  // grandparent's computed box side channel.
  const grandAncestor = { nodeType: 1, tagName: 'ARTICLE', parentNode: null };
  const middle = { nodeType: 1, tagName: 'SECTION', parentNode: grandAncestor };
  const grandChild = { nodeType: 3, parentNode: middle };
  const empty = v2TextRecord(null);
  const fallbackReads = [];
  const control = createResolverLayoutHooks({
    resolveNode: () => null,
    _lookupSideEntry: (node) => (node === grandAncestor ? { computedBox: { relevant: true, fontStyle: 'italic' } } : null),
    getStyleRecordV2: (node) => (node === grandAncestor ? empty.words : null),
    getStyleRecordV2SideTables: () => empty.tables,
    getBoxExtras: (node) => {
      fallbackReads.push(node);
      throw new Error('getBoxExtras must not be read (M240)');
    },
  }, { viewport: LAYOUT_VP });
  const fallbackStyle = control.getTextStyle(grandChild, LAYOUT_VP) || {};
  assert.equal(fallbackStyle.fontStyle, 'italic', 'absent ancestor row falls back to the ancestor computedBox');
  assert.equal(fallbackReads.length, 0, 'getBoxExtras is never consulted');
});
