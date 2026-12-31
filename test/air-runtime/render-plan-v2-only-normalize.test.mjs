// M308 (W3.5 S1): v2-only style normalization acceptance tests.
//
// `normalizeStyle` now accepts a 128-word StyleRecord v2 row (or a null raw
// style paired with a valid v2 context) with NO v1 80-word record and computes
// every normalized field from the v2 words + side tables. These tests pin:
//   - field-by-field deep equality against the legacy v1+extras oracle for all
//     v2-representable fields (explicit residual allowlist for fields with no
//     v2 slot and for legacy handle stand-ins);
//   - plan JSON parity between the legacy oracle plan and plans driven only by
//     v2 rows (raw-row styleOf and provider-only styleRecordV2Of);
//   - extras are dead on the pure v2-only path;
//   - the v2-only path trusts provider rows only (node.styleRecordV2 stamps
//     are not consulted when no v1 record is paired);
//   - fail-closed typed errors for invalid rows / refs / tables / values;
//   - kernel-decoded side-table string pools (`tables.fontFamilies` etc.) and
//     rev0/rev1/rev2 acceptance (rev2 extras words 126/127 are strict-validated
//     and decoded by `decodeStyleRecordV2Strict`; the v2-only normalizer keeps
//     extras-only fields at their documented defaults).
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { normalizeStyle, buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  StyleRecordV2NormalizeError,
  isStyleRecordV2Row,
  normalizeStyleRecordV2Only,
  v2InternerValue,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  DISPLAY,
  OVERFLOW,
  VISIBILITY,
} from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_ENUM,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_BLEND_MAX,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  parseAnimationShorthand,
  parseTransitionShorthand,
  serializeAnimationShorthand,
  serializeTransitionShorthand,
} from '../../src/air-style/values.mjs';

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

function textNode(text) {
  return {
    nodeId: nextId++,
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

const VP = { width: 400, height: 300, dpr: 1 };
const IMG_SRC = 'https://example.com/a.png';

const RULES = [
  {
    selector: '.card',
    declarations: {
      display: 'flex',
      width: '120px',
      height: '40px',
      'background-color': 'rgba(20, 30, 40, 0.5)',
      color: 'rgb(200, 100, 50)',
      opacity: '0.8',
      'border-radius': '6px 4px 3px 2px',
      'border-top': '1px solid rgb(1, 2, 3)',
      'border-right': '2px dashed rgb(4, 5, 6)',
      'border-bottom': '3px dotted rgb(7, 8, 9)',
      'border-left': '4px solid rgb(10, 11, 12)',
      padding: '5px 6px 7px 8px',
      'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5), inset -1px -2px 0px rgb(255, 0, 0)',
      'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
      filter: 'blur(2px) brightness(120%) drop-shadow(1px 2px 3px rgb(10, 20, 30))',
      'backdrop-filter': 'blur(3px)',
      transform: 'translate(10px, 20px) rotate(30deg)',
      'transform-origin': '25% 75%',
      'clip-path': 'polygon(0% 0%, 100% 0%, 50% 100%)',
      'background-image': `linear-gradient(45deg, rgb(17, 34, 51) 0%, rgb(68, 85, 102) 100%), url("${IMG_SRC}")`,
      'font-family': '"Times New Roman", Arial, sans-serif',
      'font-size': '20px',
      'font-weight': 'bold',
      'letter-spacing': '1px',
      'line-height': '24px',
      'z-index': '4',
      overflow: 'hidden',
      'text-transform': 'uppercase',
      'text-align': 'center',
      'white-space': 'pre-wrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      'font-style': 'italic',
      'font-variant-numeric': 'tabular-nums slashed-zero',
      '-webkit-text-stroke': '2px rgb(9, 8, 7)',
      'text-fill-color': 'rgb(6, 5, 4)',
      'text-overflow': 'ellipsis',
    },
  },
  {
    selector: '.plain',
    declarations: {
      width: '40px',
      height: '30px',
      'background-color': 'rgb(21, 22, 23)',
      padding: '2px 3px',
      'border-radius': '3px',
    },
  },
  {
    selector: '.img',
    declarations: {
      width: '40px',
      height: '30px',
      'object-fit': 'cover',
      'object-position': 'left 10px top 20px',
      'background-image': `url("${IMG_SRC}")`,
    },
  },
  {
    selector: '.bgurl',
    declarations: {
      width: '40px',
      height: '30px',
      'background-image': `url("${IMG_SRC}")`,
    },
  },
  {
    selector: '.bg',
    declarations: {
      width: '40px',
      height: '30px',
      'background-image': 'linear-gradient(45deg, rgb(17, 34, 51) 0%, rgb(68, 85, 102) 100%)',
    },
  },
  {
    selector: '.bgRadial',
    declarations: {
      width: '80px',
      height: '40px',
      'background-image': 'radial-gradient(rgb(1, 2, 3), rgb(4, 5, 6))',
    },
  },
  {
    selector: '.anim',
    declarations: {
      width: '60px',
      height: '30px',
      'background-color': 'rgb(100, 50, 25)',
      color: 'rgb(30, 40, 50)',
      animation: 'spin 2s linear 0s 1 normal forwards',
      transition: 'opacity 300ms ease 0s',
    },
  },
  {
    selector: '.inset',
    declarations: {
      width: '40px',
      height: '30px',
      'clip-path': 'inset(10px 20px 30px 5px round 4px 2px)',
      'background-color': 'rgb(1, 2, 3)',
    },
  },
  {
    selector: '.circle',
    declarations: {
      width: '40px',
      height: '30px',
      'clip-path': 'circle(30px at 25% 75%)',
      'background-color': 'rgb(4, 5, 6)',
    },
  },
  {
    selector: '.ellipse',
    declarations: {
      width: '40px',
      height: '30px',
      'clip-path': 'ellipse(20px 10px at left 10px top 20px)',
      'background-color': 'rgb(7, 8, 9)',
    },
  },
  {
    selector: '.calc',
    declarations: {
      width: '40px',
      height: '30px',
      'clip-path': 'inset(calc(10% + 4px))',
      'background-color': 'rgb(10, 11, 12)',
    },
  },
  {
    selector: '.filters',
    declarations: {
      width: '40px',
      height: '30px',
      filter: 'blur(2px) brightness(120%) contrast(90%) grayscale(50%) hue-rotate(45deg) invert(10%) opacity(50%) saturate(150%) sepia(20%) drop-shadow(1px 2px 3px rgb(10, 20, 30))',
      'backdrop-filter': 'blur(3px) brightness(90%)',
      'background-color': 'rgb(13, 14, 15)',
    },
  },
  {
    selector: '.pct',
    declarations: {
      width: '40px',
      height: '30px',
      transform: 'translate(50%, 25%) rotate(30deg)',
      'background-color': 'rgb(40, 41, 42)',
    },
  },
  {
    selector: '.hidden',
    declarations: {
      width: '40px',
      height: '30px',
      'background-color': 'rgb(50, 51, 52)',
      visibility: 'hidden',
      'border-style': 'solid',
    },
  },
];

const ELEMENTS = [
  'card', 'plain', 'img', 'bgurl', 'bg', 'bgRadial', 'anim',
  'inset', 'circle', 'ellipse', 'calc', 'filters', 'pct', 'hidden',
];

function setup() {
  const cardText = textNode('Hi');
  const nodes = {
    card: el('div', { className: 'card', children: [cardText] }),
    plain: el('div', { className: 'plain' }),
    img: el('div', { className: 'img' }),
    bgurl: el('div', { className: 'bgurl' }),
    bg: el('div', { className: 'bg' }),
    bgRadial: el('div', { className: 'bgRadial' }),
    anim: el('div', { className: 'anim' }),
    inset: el('div', { className: 'inset' }),
    circle: el('div', { className: 'circle' }),
    ellipse: el('div', { className: 'ellipse' }),
    calc: el('div', { className: 'calc' }),
    filters: el('div', { className: 'filters' }),
    pct: el('div', { className: 'pct' }),
    hidden: el('div', { className: 'hidden' }),
  };
  const root = doc(Object.values(nodes));
  const rects = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }]]);
  let x = 10;
  for (const node of Object.values(nodes)) {
    rects.set(node, { x, y: 10, width: 80, height: 40 });
    x += 90;
  }
  rects.set(cardText, { x: 12, y: 14, width: 30, height: 18 });
  const resolver = new StyleResolver();
  resolver.setRules(RULES);
  resolver.setKeyframes([{
    name: 'spin',
    frames: [
      { offset: 0, declarations: { opacity: '1' } },
      { offset: 1, declarations: { opacity: '0.2' } },
    ],
  }]);
  const res = resolver.resolveTree(root, { viewport: VP });
  return { resolver, nodes, root, cardText, rects, res };
}

function metaOf(style) {
  const symbols = Object.getOwnPropertySymbols(style);
  return symbols.length > 0 ? style[symbols[0]] : null;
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
      resourceId: 'res-a',
    },
  };
}

// Fields the legacy v1 record path fills from channels the v2 row does not
// encode with the same value:
//   - legacy side-table handles / string-id handles (v2-only fills the 0-based
//     v2 row index, or null when the ref word is 0);
//   - `flags` (v1 record slot 79, no v2 slot; JS resolver leaves it 0);
//   - `radiusRaw` / `textDecoration` / `selectionStyle` / `textGradient` /
//     `backgroundClip` (extras-only residuals with no v2 slot; stay null);
//   - `textOverflow` (v2-only reads rev1 word 121, the legacy record path never
//     did — asserted separately);
//   - `animation` / `transition` (v2-only serializes the animations row; the
//     legacy extras oracle returns the raw shorthand string — compared through
//     the canonical parser/serializer pair).
const RESIDUAL_ALLOWLIST = new Set([
  'transformRef', 'shadowRef', 'gradRef', 'bgImageResId', 'fontFamilyStrId',
  'flags', 'radiusRaw', 'textDecoration', 'selectionStyle', 'textGradient',
  'backgroundClip', 'textOverflow', 'animation', 'transition',
]);

function expectedV2Residuals(words, tables) {
  const ref = (kind) => words[SIDE_TABLE_REF_WORD[kind]] >>> 0;
  const tableRow = (kind) => {
    const id = ref(kind);
    if (id === 0 || !tables) return null;
    return tables[kind][id - 1];
  };
  const imagesRow = tableRow('images');
  const textRow = tableRow('textExtras');
  return {
    transformRef: ref('transforms') === 0 ? null : ref('transforms') - 1,
    shadowRef: ref('shadows') === 0 ? null : ref('shadows') - 1,
    gradRef: ref('gradients') === 0 ? null : ref('gradients') - 1,
    bgImageResId: imagesRow && (imagesRow.resourceId >>> 0) !== 0 ? ref('images') - 1 : null,
    fontFamilyStrId: textRow && (textRow.fontFamilyId >>> 0) !== 0 ? (textRow.fontFamilyId >>> 0) - 1 : null,
    flags: 0,
    radiusRaw: null,
    textDecoration: null,
    selectionStyle: null,
    textGradient: null,
    backgroundClip: null,
  };
}

function v2OnlyArgs(words, tables) {
  return [
    null,
    null,
    null,
    { styleRecordV2: words, sideTablesV2: tables },
  ];
}

function legacyPlanArgs(resolver, scene, res) {
  return {
    root: scene.root,
    styleOf: (node) => res.styles.get(node)
      || (node && node.tagName === '#TEXT' && node.parentNode ? res.styles.get(node.parentNode) || null : null),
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
  };
}

function v2RawRowPlanArgs(resolver, scene, res) {
  return {
    root: scene.root,
    styleOf: (node) => {
      if (!node || typeof node !== 'object') return null;
      if (node.tagName === '#TEXT') {
        const parent = node.parentNode;
        return parent && parent.styleRecordV2 ? parent.styleRecordV2 : null;
      }
      return node.styleRecordV2 || null;
    },
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    sideTables: null,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    styleRecordV2SideTables: res.sideTablesV2,
    viewport: VP,
  };
}

function v2ProviderPlanArgs(resolver, scene, res) {
  return {
    root: scene.root,
    styleOf: () => null,
    styleRecordV2Of: (node, pseudo) => {
      if (!node || typeof node !== 'object' || pseudo) return null;
      if (node.styleRecordV2) return node.styleRecordV2;
      if (node.tagName === '#TEXT' && node.parentNode && node.parentNode.styleRecordV2) {
        return node.parentNode.styleRecordV2;
      }
      return null;
    },
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: makeTextProvider(scene.rects),
    resourceMap: resourceMap(),
    sideTables: null,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    styleRecordV2SideTables: res.sideTablesV2,
    viewport: VP,
  };
}

function decodedPoolsOf(tables) {
  const interner = getStyleRecordV2Interner(tables);
  const out = {};
  for (const bucket of ['resources', 'fontFamilies', 'keyframes', 'properties']) {
    const map = interner[bucket];
    if (!(map instanceof Map) || map.size === 0) continue;
    const pool = new Array(map.size);
    for (const [value, id] of map) pool[id - 1] = value;
    out[bucket] = pool;
  }
  return out;
}

function cloneTables(tables, kind, id, mutate) {
  const row = JSON.parse(JSON.stringify(tables[kind][id - 1]));
  mutate(row);
  // Spreading the container drops the WeakMap interner state; attach the
  // decoded-pool arrays so string refs (fontFamilies/keyframes/resources)
  // keep resolving like a kernel-decoded table container.
  const container = { ...tables, ...decodedPoolsOf(tables), [kind]: tables[kind].slice() };
  container[kind][id - 1] = row;
  return container;
}

function expectTyped(fn, code, label) {
  let error = null;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, `${label}: expected typed throw, got none`);
  assert.ok(error instanceof StyleRecordV2NormalizeError, `${label}: expected StyleRecordV2NormalizeError, got ${error && error.name}`);
  assert.equal(error.code, code, `${label}: error code (${error.message})`);
  return error;
}

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

test('M308 v2-only normalization produces consistent normalized fields across driver forms', () => {
  const { nodes, res } = setup();
  for (const name of ELEMENTS) {
    const node = nodes[name];
    const words = node.styleRecordV2;
    const tables = res.sideTablesV2;
    assert.ok(isStyleRecordV2Row(words), `${name}: resolver stamps a 128-word v2 row`);

    const v2Only = normalizeStyle(...v2OnlyArgs(words, tables));
    const v2FromRawRow = normalizeStyle(words, null, null, { words, tables });
    const v2FromRecordWrapper = normalizeStyle(null, null, null, {
      styleRecordV2: words,
      sideTablesV2: tables,
      fakeV1: { unused: true },
    });
    assert.deepEqual(v2FromRawRow, v2Only, `${name}: raw v2 row form equals null-raw form`);
    assert.deepEqual(v2FromRecordWrapper, v2Only, `${name}: extra context keys are ignored`);
    assert.deepEqual(metaOf(v2FromRawRow), metaOf(v2Only), `${name}: raw form carries the same meta`);

    const expectedResiduals = expectedV2Residuals(words, tables);
    for (const key of ['transformRef', 'shadowRef', 'gradRef', 'flags']) {
      assert.deepEqual(v2Only[key], expectedResiduals[key], `${name}: side-ref residual ${key} matches v2 ref words`);
    }
    assert.deepEqual(normalizeStyleRecordV2Only({ words, tables }), v2Only, `${name}: direct module entry equals normalizeStyle`);

    // Concrete assertions on representative v2-only values (guard against a
    // vacuous oracle that skipped every field).
    if (name === 'card') {
      assert.deepEqual(v2Only.bgColor.map((v) => Math.round(v * 1000) / 1000), [0.078, 0.118, 0.157, 0.5]);
      assert.equal(v2Only.borderStyle, 1);
      assert.equal(v2Only.textTransform, 'uppercase');
      assert.equal(v2Only.textAlign, 'center');
      assert.equal(v2Only.whiteSpace, 'pre-wrap');
      assert.equal(v2Only.wordBreak, 'break-all');
      assert.equal(v2Only.overflowWrap, 'anywhere');
      assert.equal(v2Only.fontStyle, 'italic');
      assert.equal(v2Only.fontWeight, 700);
      assert.equal(v2Only.fontSize, 20);
      assert.equal(v2Only.lineHeight, 24);
      assert.equal(v2Only.letterSpacing, 1);
      assert.equal(v2Only.zIndex, 4);
      assert.equal(v2Only.textOverflow, 'ellipsis');
      assert.equal(v2Only.display, DISPLAY.FLEX);
      assert.equal(v2Only.overflowX, OVERFLOW.HIDDEN);
      assert.equal(v2Only.overflowY, OVERFLOW.HIDDEN);
      assert.deepEqual(v2Only.fontFamilyList, ['Times New Roman', 'Arial', 'sans-serif']);
      assert.equal(v2Only.fontFamily, 'Times New Roman');
      assert.equal(v2Only.fontFamilyCss, 'Times New Roman, Arial, sans-serif');
      assert.ok(v2Only.textStroke && v2Only.textStroke.width === 2);
      assert.ok(Array.isArray(v2Only.textFillColor));
      assert.ok(Array.isArray(v2Only.fontVariantNumeric) && v2Only.fontVariantNumeric.length === 2);
      assert.equal(v2Only.borderWidths[0], 1);
      assert.equal(v2Only.borderWidths[1], 2);
      assert.equal(v2Only.borderWidths[2], 3);
      assert.equal(v2Only.borderWidths[3], 4);
      assert.equal(v2Only.borderWidth, 4);
      assert.deepEqual(v2Only.paddingWidths, [5, 6, 7, 8]);
      assert.equal(v2Only.radius[0], 6);
      assert.equal(v2Only.radius[1], 4);
      assert.equal(v2Only.radius[2], 3);
      assert.equal(v2Only.radius[3], 2);
      assert.equal(v2Only.backdropFilter.length, 1);
      assert.equal(v2Only.filter.length, 3);
      assert.ok(v2Only.transformOrigin);
      assert.equal(v2Only.clipPath.type, 'polygon');
      assert.equal(metaOf(v2Only).shadow.boxLayers.length, 2);
      assert.equal(metaOf(v2Only).shadow.textLayers.length, 1);
      assert.equal(v2Only.textShadowRef.length, 1);
      assert.equal(metaOf(v2Only).backgroundLayers.layers.length, 2);
      assert.ok(metaOf(v2Only).transform.record);
      assert.equal(v2Only.gradRef, null, 'multi-layer background carries no single gradient ref word');
    }
    if (name === 'bg') {
      assert.ok(metaOf(v2Only).gradient.raw, 'single gradient row decodes into gradient meta');
      assert.equal(metaOf(v2Only).gradient.raw.type, 'linear');
      assert.equal(v2Only.gradRef, expectedResiduals.gradRef);
      assert.notEqual(v2Only.gradRef, null);
    }
    if (name === 'img') {
      assert.equal(v2Only.objectFit, 'cover');
      assert.ok(typeof v2Only.objectPosition === 'string' && v2Only.objectPosition.length > 0, 'v2 images row decodes object-position');
      assert.equal(metaOf(v2Only).image.url, IMG_SRC);
      assert.equal(v2Only.bgImageResId, expectedResiduals.bgImageResId);
    }
    if (name === 'hidden') {
      assert.equal(v2Only.visibility, VISIBILITY.HIDDEN);
      assert.equal(v2Only.visibilityExplicit, true);
    }
    if (name === 'anim') {
      assert.equal(v2Only.animation, 'spin 2s linear forwards');
      assert.equal(v2Only.transition, 'opacity 0.3s');
      assert.equal(metaOf(v2Only).animationStyle.animations[0].name, 'spin');
      assert.equal(metaOf(v2Only).animationStyle.transitions[0].property, 'opacity');
    }
    if (name === 'pct') {
      const record = metaOf(v2Only).transform.record;
      assert.ok(record && Array.isArray(record.matrix));
      assert.ok(Array.isArray(record.pctW) && Array.isArray(record.pctH));
      assert.notEqual(record.pctW[0], 0);
    }
    if (name === 'bgRadial') {
      assert.ok(metaOf(v2Only).gradient.raw);
      assert.equal(metaOf(v2Only).gradient.raw.type, 'radial');
    }
  }
});

test('M308 v2-only all-zero rev0 row normalizes to legacy defaults without side tables', () => {
  const zero = new Uint32Array(128);
  const style = normalizeStyle(zero, null, null, null);
  assert.equal(style.display, DISPLAY.BLOCK);
  assert.equal(style.borderStyle, 0);
  assert.equal(style.visibility, VISIBILITY.VISIBLE);
  assert.equal(style.overflowX, OVERFLOW.VISIBLE);
  assert.equal(style.overflowY, OVERFLOW.VISIBLE);
  assert.deepEqual(style.borderWidths, [0, 0, 0, 0]);
  assert.deepEqual(style.paddingWidths, [0, 0, 0, 0]);
  assert.deepEqual(style.radius, [0, 0, 0, 0]);
  assert.deepEqual(style.bgColor, [0, 0, 0, 0]);
  assert.equal(style.opacity, 1);
  assert.equal(style.fontSize, 16);
  assert.equal(style.lineHeight, 0);
  assert.equal(style.zIndex, 0);
  assert.equal(style.textAlign, 'left');
  assert.equal(style.whiteSpace, 'normal');
  assert.equal(style.textTransform, 'none');
  assert.equal(style.mixBlendMode, 'normal');
  assert.equal(style.isolation, 'auto');
  assert.equal(style.textOverflow, null);
  assert.equal(style.transformOrigin, null);
  assert.equal(style.backgroundLayers, null);
  assert.deepEqual(style.filter, []);
  assert.deepEqual(style.backdropFilter, []);
  assert.equal(style.animation, null);
  const meta = metaOf(style);
  assert.deepEqual(meta.shadow, { available: true, boxLayers: [], textLayers: [] });
  assert.deepEqual(meta.transform, { available: true, record: null });
  assert.deepEqual(meta.gradient, { available: true, raw: null });
  assert.deepEqual(meta.backgroundLayers, { available: true, layers: null });
  assert.equal(meta.image, null);
  assert.equal(meta.animationStyle, null);
  // Same result through the direct module entry point.
  assert.deepEqual(normalizeStyleRecordV2Only(zero), style);
});

test('M308 v2-only plan JSON parity between raw-row and provider-only drivers', () => {
  const { resolver, root, rects, res, cardText } = setup();
  const scene = { root, rects };
  const v2Raw = buildRenderPlan(v2RawRowPlanArgs(resolver, scene, res));
  const v2Provider = buildRenderPlan(v2ProviderPlanArgs(resolver, scene, res));
  assert.deepEqual(v2Raw, v2Provider, 'raw-row v2 plan equals provider-only v2 plan');
  assert.equal(JSON.stringify(v2Raw), JSON.stringify(v2Provider), 'raw-row and provider v2 plan JSON are byte-identical');

  // Non-vacuous guards: the fixture actually reaches the plan through v2 rows.
  const items = v2Raw.items;
  const cardNode = root.childNodes.find((n) => n.className === 'card');
  const shadowItems = items.filter((item) => item.nodeId === cardNode.nodeId && item.role === 'shadow');
  assert.equal(shadowItems.length, 2, `box-shadow layers come from the v2 shadows row (items=${JSON.stringify(items.map((i) => [i.nodeId, i.role]))}, card=${cardNode.nodeId})`);
  assert.equal(shadowItems[0].extra[0], 4, 'shadow blur from v2 row');
  assert.ok(items.some((item) => item.nodeId === cardNode.nodeId && item.filter && item.filter.length === 3));
  assert.ok(items.some((item) => item.nodeId === cardNode.nodeId && item.clipPath && item.clipPath.type === 'polygon'));
  const glyphItem = items.find((item) => item.nodeId === cardText.nodeId && item.role === 'glyph');
  assert.ok(glyphItem, 'glyph item for the card text node');
  const insetNode = root.childNodes.find((n) => n.className === 'inset');
  assert.ok(items.some((item) => item.nodeId === insetNode.nodeId && item.clipPath && item.clipPath.type === 'inset'));
  const imgNode = root.childNodes.find((n) => n.className === 'img');
  assert.ok(items.some((item) => item.nodeId === imgNode.nodeId && item.role === 'background-image'));
});

test('M308 pure v2-only path ignores extras completely (extras-only fields stay null/default)', () => {
  const { resolver, nodes, res } = setup();
  const node = nodes.plain;
  const words = node.styleRecordV2;
  const tables = res.sideTablesV2;
  const hostileExtras = {
    filter: [{ type: 'blur', value: 9 }],
    backdropFilter: [{ type: 'blur', value: 9 }],
    clipPath: { type: 'inset', top: { type: 'length', value: 1, unit: 'px' }, right: { type: 'length', value: 1, unit: 'px' }, bottom: { type: 'length', value: 1, unit: 'px' }, left: { type: 'length', value: 1, unit: 'px' }, round: null },
    resolvedClipPath: { type: 'inset', x: 0, y: 0, width: 10, height: 10 },
    clipBox: { x: 0, y: 0, width: 10, height: 10 },
    boxShadow: [{ offsetX: 1, offsetY: 2, blur: 3, spread: 4, color: { r: 1, g: 0, b: 0, a: 1 }, inset: false }],
    textShadow: [{ x: 1, y: 2, blur: 3, color: [0, 0, 0, 1] }],
    animation: 'spin 2s linear 0s 1 normal forwards',
    transition: 'opacity 300ms ease 0s',
    backgroundLayers: [{ type: 'url', url: IMG_SRC }],
    transformOrigin: { x: '10px', y: '20px' },
    objectFit: 'cover',
    objectPosition: 'left top',
    textGradient: { type: 'linear', angle: 45, stops: [{ color: [1, 0, 0, 1], position: 0 }, { color: [0, 0, 1, 1], position: 1 }] },
    textDecoration: { lines: ['underline'], style: 'solid', color: [1, 0, 0, 1], thickness: 1 },
    selectionStyle: { backgroundColor: [0, 0, 1, 1], color: [1, 1, 1, 1] },
    mixBlendMode: 'multiply',
    isolation: 'isolate',
    backgroundClip: 'text',
    radiusRaw: '50%',
    textOverflow: 'ellipsis',
  };
  const pured = normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tables });
  const withExtras = normalizeStyle(null, res.sideTables, hostileExtras, { styleRecordV2: words, sideTablesV2: tables });
  const rawRowWithExtras = normalizeStyle(words, res.sideTables, hostileExtras, { words, tables });
  assert.deepEqual(withExtras, pured, 'null-raw v2-only ignores extras');
  assert.deepEqual(rawRowWithExtras, pured, 'raw-row v2-only ignores extras and v1 side tables');
  assert.deepEqual(pured.filter, []);
  assert.deepEqual(pured.backdropFilter, []);
  assert.equal(pured.clipPath, null);
  assert.equal(pured.backgroundLayers, null);
  assert.equal(pured.transformOrigin, null);
  assert.equal(pured.objectFit, null);
  assert.equal(pured.animation, null);
  assert.equal(pured.transition, null);
  assert.equal(pured.radiusRaw, null);
  assert.equal(pured.textDecoration, null);
  assert.equal(pured.selectionStyle, null);
  assert.equal(pured.textGradient, null);
  assert.equal(pured.backgroundClip, null);
  assert.equal(pured.textOverflow, null);
  assert.equal(pured.mixBlendMode, 'normal');
  assert.equal(pured.isolation, 'auto');
  assert.equal(metaOf(pured).image, null);
  assert.equal(metaOf(pured).animationStyle, null);

  // The legacy null-raw path (no v2 context) is unchanged and still merges
  // extras into the defaults.
  const legacyNull = normalizeStyle(null, null, hostileExtras);
  assert.equal(legacyNull.filter.length, 1);
  assert.equal(legacyNull.mixBlendMode, 'multiply');
  assert.equal(legacyNull.isolation, 'isolate');
  assert.equal(legacyNull.backgroundClip, 'text');
  assert.ok(legacyNull.textDecoration);
  assert.ok(legacyNull.selectionStyle);
  assert.ok(legacyNull.textGradient);
  assert.equal(legacyNull.textOverflow, 'ellipsis');
});

test('M308 v2-only path trusts provider rows only; node.styleRecordV2 stamps are not used without a v1 record', () => {
  const plain = el('div', { className: 'plain' });
  const root = doc([plain]);
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.plain', declarations: { width: '40px', height: '30px', 'background-color': 'rgb(21, 22, 23)', 'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5)' } }]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const words = plain.styleRecordV2;
  assert.ok(isStyleRecordV2Row(words), 'fixture node carries a v2 row stamp');
  assert.ok(res.styles.get(plain), 'fixture node carries a v1 record');
  const baseArgs = {
    root,
    layoutOf: (node) => (node === root ? { x: 0, y: 0, width: 400, height: 300 } : { x: 10, y: 10, width: 40, height: 30 }),
    viewport: VP,
    styleRecordV2SideTables: res.sideTablesV2,
  };

  // styleOf returns null + no styleRecordV2Of provider: the stamp must be
  // ignored, so the default style paints no background and no shadow.
  const stampOnly = buildRenderPlan({ ...baseArgs, styleOf: () => null });
  assert.equal(stampOnly.items.some((item) => item.nodeId === plain.nodeId && item.role === 'background'), false);
  assert.equal(stampOnly.items.some((item) => item.nodeId === plain.nodeId && item.role === 'shadow'), false);

  // An explicit provider row is trusted.
  const providerPlan = buildRenderPlan({
    ...baseArgs,
    styleOf: () => null,
    styleRecordV2Of: (node, pseudo) => (node === plain && !pseudo ? words : null),
  });
  assert.ok(providerPlan.items.some((item) => item.nodeId === plain.nodeId && item.role === 'background' && item.color[3] > 0));
  assert.equal(providerPlan.items.filter((item) => item.nodeId === plain.nodeId && item.role === 'shadow').length, 1);

  // styleOf returning the v2 row directly (kernel-mode styleOf shape) is a
  // provider row and needs no stamp fallback either.
  const rawRowPlan = buildRenderPlan({ ...baseArgs, styleOf: (node) => (node === plain ? words : null) });
  assert.ok(rawRowPlan.items.some((item) => item.nodeId === plain.nodeId && item.role === 'background'));
  assert.equal(rawRowPlan.items.filter((item) => item.nodeId === plain.nodeId && item.role === 'shadow').length, 1);
  assert.equal(JSON.stringify(rawRowPlan), JSON.stringify(providerPlan), 'raw-row and provider plans are byte-identical');

  // S6-4a: v1 record without a v2 provider never falls back to node stamps.
  const mixedPlan = buildRenderPlan({
    ...baseArgs,
    styleOf: (node) => (node === plain ? res.styles.get(plain) : null),
  });
  assert.equal(mixedPlan.items.filter((item) => item.nodeId === plain.nodeId && item.role === 'shadow').length, 0);

  // M308 r1: a raw v2 row returned by styleOf is a provider row; a differing
  // untrusted node.styleRecordV2 stamp must not be read (no V2_ROW_CONFLICT
  // abort) and must not override the raw row.
  const stamp = new Uint32Array(words);
  stamp[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Bits(0.5);
  plain.styleRecordV2 = stamp;
  try {
    const rawRowWithStamp = buildRenderPlan({ ...baseArgs, styleOf: (node) => (node === plain ? words : null) });
    const bgItem = rawRowWithStamp.items.find((item) => item.nodeId === plain.nodeId && item.role === 'background');
    assert.ok(bgItem, 'background item emitted from the raw v2 row despite a differing node stamp');
    assert.ok(Math.abs(bgItem.color[0] - 21 / 255) < 1e-6, `raw row color wins over the untrusted stamp (got ${bgItem.color[0]})`);
    assert.equal(JSON.stringify(rawRowWithStamp), JSON.stringify(rawRowPlan), 'differing node stamp does not change the raw-row plan');
  } finally {
    plain.styleRecordV2 = words;
  }
});

test('M308 v2-only fails closed typed on invalid rows, refs, tables and values', () => {
  const { nodes, res } = setup();
  const card = nodes.card;
  const pct = nodes.pct;
  const anim = nodes.anim;
  const words = card.styleRecordV2;
  const tables = res.sideTablesV2;
  const run = (w, t) => normalizeStyle(null, null, null, { styleRecordV2: w, sideTablesV2: t });

  // Valid control first.
  assert.doesNotThrow(() => run(words, tables));

  const mutate = (base, fn) => {
    const copy = new Uint32Array(base);
    fn(copy);
    return copy;
  };

  // Row-level strict validation (wrapped decodeStyleRecordV2Strict errors).
  let err = expectTyped(() => run(mutate(words, (w) => { w[0] = 4; }), tables), 'INVALID_STYLE_RECORD_V2', 'unsupported schema rev 4');
  assert.equal(err.causeCode, 'UnsupportedSchemaRev');
  err = expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 22; }), tables), 'INVALID_STYLE_RECORD_V2', 'displayOverride out of range');
  assert.equal(err.causeCode, 'InvalidEnum');
  err = expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = 3; }), tables), 'INVALID_STYLE_RECORD_V2', 'textOverflow out of range');
  assert.equal(err.causeCode, 'InvalidEnum');
  err = expectTyped(() => run(mutate(words, (w) => { w[126] = 1; }), tables), 'INVALID_STYLE_RECORD_V2', 'rev1 reserved 126');
  assert.equal(err.causeCode, 'ReservedWordNonZero');
  // rev0 rejects nonzero words 120..127.
  const rev0Words = mutate(words, (w) => {
    w[0] = STYLE_RECORD_V2_SCHEMA_REV;
    for (let i = 120; i < 128; i += 1) w[i] = 0;
  });
  assert.doesNotThrow(() => run(rev0Words, tables), 'valid rev0 row accepted');
  err = expectTyped(() => run(mutate(rev0Words, (w) => { w[124] = 1; }), tables), 'INVALID_STYLE_RECORD_V2', 'rev0 reserved 124');
  assert.equal(err.causeCode, 'ReservedWordNonZero');
  // Rev2 rows are accepted; rev2 extras words 126/127 fail closed strictly.
  const rev2Words = mutate(words, (w) => { w[0] = STYLE_RECORD_V2_SCHEMA_REV_V2; });
  assert.doesNotThrow(() => run(rev2Words, tables), 'valid rev2 row accepted');
  err = expectTyped(
    () => run(mutate(rev2Words, (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = 1 << 20; }), tables),
    'INVALID_STYLE_RECORD_V2',
    'rev2 reserved extras flag bit',
  );
  assert.equal(err.causeCode, 'InvalidExtrasFlags');
  assert.equal(err.field, 'extrasFlags');
  err = expectTyped(
    () => run(mutate(rev2Words, (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_BLEND_MAX + 1; }), tables),
    'INVALID_STYLE_RECORD_V2',
    'rev2 mixBlendMode out of range',
  );
  assert.equal(err.causeCode, 'InvalidEnum');
  assert.equal(err.field, 'mixBlendMode');
  err = expectTyped(
    () => run(mutate(rev2Words, (w) => {
      w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = 2 << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT;
    }), tables),
    'INVALID_STYLE_RECORD_V2',
    'rev2 isolation out of range',
  );
  assert.equal(err.causeCode, 'InvalidEnum');
  assert.equal(err.field, 'isolation');
  err = expectTyped(
    () => run(mutate(rev2Words, (w) => {
      w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = 10 << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT;
    }), tables),
    'INVALID_STYLE_RECORD_V2',
    'rev2 outlineStyle out of range',
  );
  assert.equal(err.causeCode, 'InvalidEnum');
  assert.equal(err.field, 'outlineStyle');
  err = expectTyped(
    () => run(mutate(rev2Words, (w) => {
      w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
    }), tables),
    'INVALID_STYLE_RECORD_V2',
    'rev2 textGradient presence without ref',
  );
  assert.equal(err.causeCode, 'ExtrasRefMismatch');
  assert.equal(err.field, 'textGradient');
  err = expectTyped(
    () => run(mutate(rev2Words, (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_REF] = 1; }), tables),
    'INVALID_STYLE_RECORD_V2',
    'rev2 textGradient ref without presence bit',
  );
  assert.equal(err.causeCode, 'ExtrasRefMismatch');
  assert.equal(err.field, 'textGradient');
  // rev1 transformPctFlags must match the transforms row.
  const pctWords = pct.styleRecordV2;
  assert.ok(pctWords, 'pct node carries a v2 row');
  err = expectTyped(
    () => run(mutate(pctWords, (w) => { w[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = 0; }), tables),
    'INVALID_STYLE_RECORD_V2',
    'transformPctFlags mismatch',
  );
  assert.equal(err.causeCode, 'TransformPctFlagsMismatch');

  // Table ref validation (all words 108..119).
  err = expectTyped(
    () => run(mutate(words, (w) => { w[SIDE_TABLE_REF_WORD.shadows] = 99; }), tables),
    'INVALID_SIDE_TABLE_REF',
    'shadow ref out of range',
  );
  assert.equal(err.kind, 'shadows');
  expectTyped(
    () => run(mutate(words, (w) => { w[SIDE_TABLE_REF_WORD.filters] = 1; }), null),
    'MISSING_SIDE_TABLES',
    'ref without tables',
  );
  const missingTable = { ...tables };
  delete missingTable.clipShapes;
  expectTyped(() => run(words, missingTable), 'INVALID_SIDE_TABLE_REF', 'missing side table array');
  const holeTables = { ...tables, images: tables.images.slice() };
  holeTables.gradients = tables.gradients.slice();
  holeTables.gradients[0] = null;
  expectTyped(
    () => run(mutate(words, (w) => { w[SIDE_TABLE_REF_WORD.gradients] = 1; }), holeTables),
    'INVALID_SIDE_TABLE_REF',
    'null side table row',
  );

  // Word enum / kind / f32 / length-unit validation.
  expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_WORD.DISPLAY] = 99; }), tables), 'INVALID_ENUM', 'display enum');
  expectTyped(
    () => run(mutate(words, (w) => {
      w[STYLE_V2_WORD.DISPLAY] = STYLE_V2_ENUM.display['flow-root'];
      w[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 0;
    }), tables),
    'UNSUPPORTED_DISPLAY',
    'flow-root display',
  );
  expectTyped(
    () => run(mutate(words, (w) => { w[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 2; }), tables),
    'DISPLAY_OVERRIDE_MISMATCH',
    'display override disagrees with display word',
  );
  expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_WORD.OVERFLOW_X] = 9; }), tables), 'INVALID_ENUM', 'overflow enum');
  expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_WORD.TEXT_ALIGN] = 10; }), tables), 'INVALID_ENUM', 'textAlign enum');
  expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_WORD.WHITE_SPACE] = 9; }), tables), 'INVALID_ENUM', 'whiteSpace enum');
  expectTyped(() => run(mutate(words, (w) => { w[86] = 4; }), tables), 'INVALID_ENUM', 'borderStyle enum');
  expectTyped(() => run(mutate(words, (w) => { w[87] = 3; }), tables), 'INVALID_ENUM', 'visibility enum');
  expectTyped(() => run(mutate(words, (w) => { w[107] = 4; }), tables), 'INVALID_ENUM', 'textTransform enum');
  expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_WORD.FONT_SIZE_KIND] = 9; }), tables), 'INVALID_KIND', 'fontSize kind');
  expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_WORD.LINE_HEIGHT_KIND] = 9; }), tables), 'INVALID_KIND', 'lineHeight kind');
  expectTyped(() => run(mutate(words, (w) => { w[STYLE_V2_WORD.Z_INDEX_KIND] = 9; }), tables), 'INVALID_KIND', 'zIndex kind');
  expectTyped(
    () => run(mutate(words, (w) => { w[STYLE_V2_WORD.PADDING_TOP_UNIT] = STYLE_V2_UNIT.percent; }), tables),
    'UNSUPPORTED_LENGTH_UNIT',
    'percent padding',
  );
  expectTyped(
    () => run(mutate(words, (w) => { w[STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT] = STYLE_V2_UNIT.em; }), tables),
    'UNSUPPORTED_LENGTH_UNIT',
    'em border width',
  );
  expectTyped(
    () => run(mutate(words, (w) => { w[93] = 0x7fc00000; }), tables),
    'NON_FINITE_F32',
    'NaN color channel',
  );
  // Raw v2 row form goes through the same strict path.
  const badRevRow = mutate(words, (w) => { w[0] = 4; });
  expectTyped(
    () => normalizeStyle(badRevRow, null, null, { words: badRevRow, tables }),
    'INVALID_STYLE_RECORD_V2',
    'raw row schema rev 4',
  );
  expectTyped(
    () => normalizeStyle(words, null, null, null),
    'MISSING_SIDE_TABLES',
    'raw row without tables',
  );
  expectTyped(
    () => normalizeStyle(words, null, null, { words: mutate(words, (w) => { w[89] = f32Bits(0.5); }), tables }),
    'V2_ROW_CONFLICT',
    'conflicting raw row and explicit v2 words',
  );
  expectTyped(
    () => normalizeStyle(new Uint32Array(129), null, null, null),
    'INVALID_WORDS',
    'non-128-word v2 row',
  );

  // Side-row decode failures.
  const clipId = words[SIDE_TABLE_REF_WORD.clipShapes] >>> 0;
  expectTyped(
    () => run(words, cloneTables(tables, 'clipShapes', clipId, (row) => { row.kind = 99; })),
    'INVALID_CLIP_ROW',
    'unknown clip kind',
  );
  expectTyped(
    () => run(words, cloneTables(tables, 'clipShapes', clipId, (row) => { row.points = row.points.slice(0, 2); })),
    'INVALID_CLIP_ROW',
    'truncated polygon',
  );
  const filterId = words[SIDE_TABLE_REF_WORD.filters] >>> 0;
  expectTyped(
    () => run(words, cloneTables(tables, 'filters', filterId, (row) => { row.steps = [null]; })),
    'INVALID_FILTER_ROW',
    'malformed filter step',
  );
  const shadowId = words[SIDE_TABLE_REF_WORD.shadows] >>> 0;
  expectTyped(
    () => run(words, cloneTables(tables, 'shadows', shadowId, (row) => { row.layers[0].offsetX = NaN; })),
    'INVALID_SHADOW_ROW',
    'non-finite shadow offset',
  );
  expectTyped(
    () => run(words, cloneTables(tables, 'shadows', shadowId, (row) => { row.target = 9; })),
    'INVALID_SHADOW_ROW',
    'unknown shadow target',
  );
  const transformId = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
  expectTyped(
    () => run(words, cloneTables(tables, 'transforms', transformId, (row) => { row.matrix = row.matrix.slice(0, 5); })),
    'INVALID_TRANSFORM_ROW',
    'short transform matrix',
  );
  const gradWords = nodes.bg.styleRecordV2;
  const gradId = gradWords[SIDE_TABLE_REF_WORD.gradients] >>> 0;
  assert.ok(gradId > 0, 'bg node carries a gradients ref word');
  expectTyped(
    () => run(gradWords, cloneTables(tables, 'gradients', gradId, (row) => { row.kind = 99; })),
    'INVALID_GRADIENT_ROW',
    'unknown gradient kind',
  );
  const layersId = words[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0;
  expectTyped(
    () => run(words, cloneTables(tables, 'backgroundLayers', layersId, (row) => { row.layers[0].kind = 99; })),
    'INVALID_BACKGROUND_LAYERS_ROW',
    'unknown background layer kind',
  );
  const imgWords = nodes.img.styleRecordV2;
  const imgId = imgWords[SIDE_TABLE_REF_WORD.images] >>> 0;
  expectTyped(
    () => run(imgWords, cloneTables(tables, 'images', imgId, (row) => { row.objectFit = 99; })),
    'INVALID_IMAGES_ROW',
    'invalid object-fit code',
  );
  const textId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  expectTyped(
    () => run(words, cloneTables(tables, 'textExtras', textId, (row) => { row.fontStyle = 99; })),
    'INVALID_TEXT_EXTRAS_ROW',
    'invalid font-style code',
  );
  const animId = anim.styleRecordV2[SIDE_TABLE_REF_WORD.animations] >>> 0;
  expectTyped(
    () => run(anim.styleRecordV2, cloneTables(tables, 'animations', animId, (row) => { row.entries = [null]; })),
    'INVALID_ANIMATIONS_ROW',
    'malformed animation entry',
  );
  // Missing decoded-interner string for a fontFamily id fails closed.
  const strippedTables = { ...tables, textExtras: tables.textExtras.slice() };
  expectTyped(() => run(words, strippedTables), 'MISSING_INTERNER_VALUE', 'missing fontFamilies interner');
});

test('M308 v2-only mutations change derived fields (no silent defaulting)', () => {
  const { nodes, res } = setup();
  const card = nodes.card;
  const words = card.styleRecordV2;
  const tables = res.sideTablesV2;
  const base = normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tables });

  const colorMut = new Uint32Array(words);
  colorMut[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Bits(0.25);
  const colorOut = normalizeStyle(null, null, null, { styleRecordV2: colorMut, sideTablesV2: tables });
  assert.equal(colorOut.bgColor[0], 0.25);
  assert.notEqual(base.bgColor[0], 0.25);

  const paddingMut = new Uint32Array(words);
  paddingMut[STYLE_V2_WORD.PADDING_TOP_VALUE] = f32Bits(42);
  const paddingOut = normalizeStyle(null, null, null, { styleRecordV2: paddingMut, sideTablesV2: tables });
  assert.equal(paddingOut.paddingWidths[0], 42);
  assert.equal(paddingOut.paddingWidths[1], 6);

  const opacityMut = new Uint32Array(words);
  opacityMut[STYLE_V2_WORD.OPACITY_VALUE] = f32Bits(0.5);
  assert.equal(normalizeStyle(null, null, null, { styleRecordV2: opacityMut, sideTablesV2: tables }).opacity, 0.5);

  const fontWeightMut = new Uint32Array(words);
  fontWeightMut[106] = f32Bits(300);
  assert.equal(normalizeStyle(null, null, null, { styleRecordV2: fontWeightMut, sideTablesV2: tables }).fontWeight, 300);

  // Border style word and text transform word are validated legacy enum codes.
  const borderMut = new Uint32Array(words);
  borderMut[86] = 2;
  assert.equal(normalizeStyle(null, null, null, { styleRecordV2: borderMut, sideTablesV2: tables }).borderStyle, 2);

  // Flipping the transforms row matrix changes the transform meta record.
  const transformId = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
  const tablesMut = cloneTables(tables, 'transforms', transformId, (row) => { row.matrix = [1, 0, 0, 1, 99, 0]; });
  const transformOut = normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tablesMut });
  assert.equal(metaOf(transformOut).transform.record[4], 99);
  assert.equal(metaOf(base).transform.record[4], 10);
});

test('M308 v2-only reads kernel-decoded string pools (tables.resources / fontFamilies / keyframes / properties)', () => {
  const { nodes, res } = setup();
  const card = nodes.card;
  const anim = nodes.anim;
  const img = nodes.img;
  const tables = res.sideTablesV2;
  const interner = getStyleRecordV2Interner(tables);
  const poolOf = (map) => {
    const out = new Array(map.size);
    for (const [value, id] of map) out[id - 1] = value;
    return out;
  };
  // A decoded kernel container (bridge decodeSideTables) carries the string
  // pools as 1-based arrays instead of the live JS interner WeakMap state;
  // spreading the container also drops the WeakMap interner identity.
  const decodedTables = {
    ...tables,
    resources: poolOf(interner.resources),
    fontFamilies: poolOf(interner.fontFamilies),
    keyframes: poolOf(interner.keyframes),
    properties: poolOf(interner.properties),
  };
  assert.equal(typeof decodedTables.fontFamilies[0], 'string');
  assert.equal(v2InternerValue(decodedTables, 'fontFamilies', 1), decodedTables.fontFamilies[0]);
  assert.equal(v2InternerValue(decodedTables, 'resources', 1), decodedTables.resources[0]);
  assert.equal(v2InternerValue(decodedTables, 'fontFamilies', 999), null);

  for (const node of [card, anim, img]) {
    const words = node.styleRecordV2;
    const live = normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tables });
    const decoded = normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: decodedTables });
    assert.deepEqual(decoded, live, `${node.className}: decoded pools normalize identically`);
    assert.deepEqual(metaOf(decoded), metaOf(live), `${node.className}: decoded pools meta identical`);
  }
  const animDecoded = normalizeStyle(null, null, null, {
    styleRecordV2: anim.styleRecordV2,
    sideTablesV2: decodedTables,
  });
  assert.equal(animDecoded.animation, 'spin 2s linear forwards');
  assert.equal(animDecoded.transition, 'opacity 0.3s');
  const imgDecoded = normalizeStyle(null, null, null, {
    styleRecordV2: img.styleRecordV2,
    sideTablesV2: decodedTables,
  });
  assert.equal(metaOf(imgDecoded).image.url, IMG_SRC);
  const cardDecoded = normalizeStyle(null, null, null, {
    styleRecordV2: card.styleRecordV2,
    sideTablesV2: decodedTables,
  });
  assert.equal(cardDecoded.fontFamily, 'Times New Roman');
  assert.deepEqual(cardDecoded.fontFamilyList, ['Times New Roman', 'Arial', 'sans-serif']);
});

test('M308 v2-only rev1 textOverflow and displayOverride decode from the row', () => {
  const { nodes, res } = setup();
  const card = nodes.card;
  const words = new Uint32Array(card.styleRecordV2);
  // The JS emitter already writes schema rev1 with displayOverride/textOverflow.
  assert.equal(words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
  const tables = res.sideTablesV2;
  decodeStyleRecordV2Strict(words, { expectedTransformPctFlags: 0 });
  const v2Only = normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tables });
  assert.equal(v2Only.textOverflow, 'ellipsis');
  assert.equal(v2Only.display, DISPLAY.FLEX);

  // Table-internal display: the layout word degrades to `block` while rev1
  // displayOverride carries the true display keyword.
  const tableCellWords = new Uint32Array(words);
  tableCellWords[STYLE_V2_WORD.DISPLAY] = STYLE_V2_ENUM.display.block;
  tableCellWords[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 21; // table-cell
  const tableCellStyle = normalizeStyle(null, null, null, { styleRecordV2: tableCellWords, sideTablesV2: tables });
  assert.equal(tableCellStyle.display, DISPLAY.TABLE_CELL);

  // Rev0 records carry no rev1 overlay: textOverflow is null and display falls
  // back to word 1.
  const rev0 = new Uint32Array(words);
  rev0[0] = STYLE_RECORD_V2_SCHEMA_REV;
  for (let i = 120; i < 128; i += 1) rev0[i] = 0;
  const rev0Style = normalizeStyle(null, null, null, { styleRecordV2: rev0, sideTablesV2: tables });
  assert.equal(rev0Style.textOverflow, null);
  assert.equal(rev0Style.display, DISPLAY.FLEX);
  const { textOverflow: _rev0TextOverflow, ...rev0Rest } = rev0Style;
  const { textOverflow: _rev1TextOverflow, ...rev1Rest } = v2Only;
  assert.deepEqual(rev0Rest, rev1Rest, 'rev0 and zero-overlay rev1 normalize identically outside textOverflow');
});

test('M369 v2-only rev2: schema rev 2 rows are accepted and emitted rev2 extras decode/validate strictly', () => {
  const { nodes, res } = setup();
  const tables = res.sideTablesV2;

  // A zero-extras rev2 row normalizes exactly like its rev1 counterpart.
  for (const name of ELEMENTS) {
    const rev1Words = nodes[name].styleRecordV2;
    const rev2Words = new Uint32Array(rev1Words);
    rev2Words[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V2;
    const rev1Style = normalizeStyle(null, null, null, { styleRecordV2: rev1Words, sideTablesV2: tables });
    const rev2Style = normalizeStyle(null, null, null, { styleRecordV2: rev2Words, sideTablesV2: tables });
    assert.deepEqual(rev2Style, rev1Style, `${name}: zero-extras rev2 equals rev1`);
    assert.deepEqual(
      normalizeStyleRecordV2Only({ words: rev2Words, tables }),
      rev2Style,
      `${name}: direct rev2 entry equals normalizeStyle`,
    );
  }

  // A rev2 row carrying the packed extras payload is accepted; the strict
  // decoder surfaces the decoded extras and the v2-only normalizer does not
  // consult extras records (extras-only fields stay at their defaults).
  const cardWords = nodes.card.styleRecordV2;
  const extrasFlags = (
    STYLE_V2_REV2_BLEND.screen
    | (STYLE_V2_REV2_ISOLATION.isolate << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)
    | ((1 | 2) << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT)
    | STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT
    | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT
    | (1 << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT)
    | (STYLE_V2_REV2_OUTLINE_STYLE.dashed << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
  ) >>> 0;
  const rev2Extras = new Uint32Array(cardWords);
  rev2Extras[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  rev2Extras[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = extrasFlags;
  rev2Extras[STYLE_V2_REV2_WORD.EXTRAS_REF] = 0;
  const decodedExtras = decodeStyleRecordV2Strict(rev2Extras);
  assert.equal(decodedExtras.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(decodedExtras.mixBlendModeKeyword, 'screen');
  assert.equal(decodedExtras.isolationKeyword, 'isolate');
  assert.equal(decodedExtras.textDecoration.keyword, 'underline line-through');
  assert.equal(decodedExtras.selectionStyle, true);
  assert.equal(decodedExtras.radiusPercent, 1);
  assert.equal(decodedExtras.outlineStyleKeyword, 'dashed');
  assert.equal(decodedExtras.outlineWidthPresent, true);
  const rev2Style = normalizeStyle(null, null, null, { styleRecordV2: rev2Extras, sideTablesV2: tables });
  assert.notEqual(metaOf(rev2Style), null, 'rev2 extras row keeps the v2 meta');
  assert.equal(rev2Style.textOverflow, 'ellipsis', 'rev1 payload words still drive textOverflow');
  const rev2RawRow = normalizeStyle(rev2Extras, null, null, { words: rev2Extras, tables });
  assert.deepEqual(rev2RawRow, rev2Style, 'raw rev2 row form equals null-raw form');

  // Emit path: emitStyleRecordV2ForNode writes schema rev 2 rows for extras
  // declarations; they strict-decode and normalize through the v2-only path.
  const emitRules = [
    {
      selector: '.extras',
      declarations: {
        'mix-blend-mode': 'multiply',
        isolation: 'isolate',
        'text-decoration': 'line-through',
        outline: '2px dashed red',
        'border-top-left-radius': '50%',
        'text-gradient': 'linear-gradient(red, blue)',
      },
    },
    { selector: '.plain', declarations: { 'min-height': '1px' } },
  ];
  const extrasNode = el('div', { className: 'extras' });
  const plainNode = el('div', { className: 'plain' });
  const emitRoot = doc([extrasNode, plainNode]);
  const emitResolver = new StyleResolver();
  emitResolver.setRules(emitRules);
  emitResolver.resolveTree(emitRoot, { viewport: VP });
  const context = createStyleRecordV2EmitContext({ viewport: VP });
  const emittedRev2 = emitStyleRecordV2ForNode(emitResolver, extrasNode, { viewport: VP, context });
  assert.equal(emittedRev2[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.notEqual(emittedRev2[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
  assert.notEqual(emittedRev2[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
  const decodedEmitted = decodeStyleRecordV2Strict(emittedRev2, {
    gradientRegistrySize: context.tables.gradients.length,
  });
  assert.equal(decodedEmitted.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(decodedEmitted.mixBlendModeKeyword, 'multiply');
  assert.equal(decodedEmitted.isolationKeyword, 'isolate');
  assert.equal(decodedEmitted.textDecoration.keyword, 'line-through');
  assert.equal(decodedEmitted.outlineStyleKeyword, 'dashed');
  assert.equal(decodedEmitted.outlineWidthPresent, true);
  assert.equal(decodedEmitted.radiusPercent, 1);
  assert.equal(decodedEmitted.textGradientRef, emittedRev2[STYLE_V2_REV2_WORD.EXTRAS_REF]);
  const emittedStyle = normalizeStyle(null, null, null, {
    styleRecordV2: emittedRev2,
    sideTablesV2: context.tables,
  });
  assert.notEqual(metaOf(emittedStyle), null, 'emitted rev2 row normalizes on the v2-only path');
  assert.deepEqual(
    normalizeStyleRecordV2Only({ words: emittedRev2, tables: context.tables }),
    emittedStyle,
    'direct entry equals normalizeStyle for the emitted rev2 row',
  );
  // A node with no extras stays byte-identical schema rev 1.
  const emittedRev1 = emitStyleRecordV2ForNode(emitResolver, plainNode, { viewport: VP, context });
  assert.equal(emittedRev1[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(emittedRev1[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
  assert.equal(emittedRev1[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
  assert.doesNotThrow(() => normalizeStyle(null, null, null, {
    styleRecordV2: emittedRev1,
    sideTablesV2: context.tables,
  }));
});


test('S6-4a buildRenderPlan consumes raw v2 rows from styleOf without styleRecordV2SideTables and fails closed on invalid rows', () => {
  const node = el('div', { className: 'solidred' });
  const root = doc([node]);
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.solidred', declarations: { width: '40px', height: '30px', 'background-color': 'rgb(255, 0, 0)' } }]);
  resolver.resolveTree(root, { viewport: VP });
  const words = resolver.getStyleRecordV2(node);
  assert.ok(isStyleRecordV2Row(words), 'resolver produced a 128-word v2 row');
  const layoutOf = () => ({ x: 0, y: 0, width: 40, height: 30 });

  const plan = buildRenderPlan({
    root: node,
    styleOf: () => words,
    layoutOf,
    viewport: VP,
  });
  const bg = plan.items.find((i) => i.nodeId === node.nodeId && i.role === 'background');
  assert.ok(bg, 'raw v2 row from styleOf paints its background without styleRecordV2SideTables');
  assert.deepEqual(bg.color.map((c) => Math.round(c * 1000) / 1000), [1, 0, 0, 1]);

  const invalid = new Uint32Array(words);
  invalid[0] = 4;
  assert.throws(
    () => buildRenderPlan({
      root: node,
      styleOf: () => invalid,
      layoutOf,
      viewport: VP,
    }),
    (err) => Boolean(err && err.code === 'INVALID_STYLE_RECORD_V2'),
    'invalid raw v2 row from styleOf fails closed typed instead of silently painting defaults',
  );

  const pseudoPlan = buildRenderPlan({
    root: node,
    styleOf: () => null,
    layoutOf,
    viewport: VP,
    pseudoElements: [{
      originNode: node,
      pseudo: '::before',
      content: 'x',
      style: words,
      layoutBox: { x: 0, y: 0, w: 20, h: 10 },
    }],
  });
  assert.ok(Array.isArray(pseudoPlan.items), 'pseudo raw v2 style without v2 side tables normalizes without throwing');
});

test('S6-4a element path merges row-absent host extras (filter/decoration) while present v2 rows stay authoritative', () => {
  const node = el('div', { className: 'solidbox' });
  const root = doc([node]);
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.solidbox', declarations: { width: '40px', height: '30px', 'background-color': 'rgb(10, 20, 30)' } }]);
  resolver.resolveTree(root, { viewport: VP });
  const words = resolver.getStyleRecordV2(node);
  assert.ok(isStyleRecordV2Row(words));
  const layoutOf = () => ({ x: 0, y: 0, width: 40, height: 30 });
  const extras = {
    filter: [{ type: 'blur', value: 4 }],
    textDecoration: { lines: ['underline'], style: 'solid' },
  };
  const plan = buildRenderPlan({
    root: node,
    styleRecordV2Of: () => words,
    styleRecordV2SideTables: resolver.getStyleRecordV2SideTables(),
    styleOf: () => null,
    boxExtrasOf: () => extras,
    layoutOf,
    viewport: VP,
  });
  assert.ok(plan.items.some((i) => i.nodeId === node.nodeId && (i.role === 'filter' || (Array.isArray(i.filter) && i.filter.length > 0)) || (Array.isArray(plan.filters) && plan.filters.length > 0)), 'row-absent extras filter reaches the JS plan');
});

test('M481 r4 P2: malformed-length typed styleOf rows throw typed INVALID_WORDS and plain filter:[] still beats extras', () => {
  const node = el('div', { className: 'plainrow' });
  const root = doc([node]);
  const layoutOf = () => ({ x: 0, y: 0, width: 40, height: 30 });
  for (const len of [129, 130]) {
    const badLen = new Uint32Array(len);
    assert.throws(
      () => buildRenderPlan({ root: node, styleOf: () => badLen, layoutOf, viewport: VP }),
      (err) => Boolean(err && err.code === 'INVALID_WORDS'),
      `${len}-word typed row fails closed with INVALID_WORDS`,
    );
  }
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ bgColor: [0, 0, 0, 0], filter: [] }),
    boxExtrasOf: () => ({ filter: [{ type: 'blur', value: 4 }] }),
    layoutOf,
    viewport: VP,
  });
  assert.ok(!plan.items.some((i) => i.nodeId === node.nodeId && i.role === 'filter'), 'plain explicit filter:[] still beats extras filter');
  assert.equal(plan.filters.length, 0, 'no filter table rows from ignored extras filter');
});
