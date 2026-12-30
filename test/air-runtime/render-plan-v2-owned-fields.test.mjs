// M172: render-plan consumes StyleRecord v2 + v2 side rows for the row-owned
// style fields (clipShapes, filters, backdropFilters, shadows, animations,
// transforms/transformOrigin, backgroundLayers) ahead of the BoxExtras/extras
// fallback. Proves v2-only inputs reproduce extras-driven plans byte-for-byte
// and that the extras reads are dead (fail closed) once the v2 record owns
// the rows; residual fields (textGradient, textDecoration, selectionStyle,
// mixBlendMode, isolation, backgroundClip) keep riding on extras.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  AUX_NONE,
  STYLE_U32,
  readStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  buildRenderPlan,
  normalizeStyle,
} from '../../src/air-runtime/render-plan.mjs';
import {
  StyleRecordV2NormalizeError,
  v2TransformIsIdentity,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';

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
      width: '120px',
      height: '40px',
      'background-color': 'rgba(20, 30, 40, 0.5)',
      color: 'rgb(200, 100, 50)',
      opacity: '0.8',
      'border-radius': '6px 4px 3px 2px',
      'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5), inset -1px -2px 0px rgb(255, 0, 0)',
      'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
      filter: 'blur(2px) brightness(120%) drop-shadow(1px 2px 3px rgb(10, 20, 30))',
      'backdrop-filter': 'blur(3px)',
      transform: 'translate(10px, 20px) rotate(30deg)',
      'transform-origin': '25% 75%',
      'clip-path': 'polygon(0% 0%, 100% 0%, 50% 100%)',
      'background-image': 'linear-gradient(45deg, rgb(17, 34, 51) 0%, rgb(68, 85, 102) 100%), url("https://example.com/a.png")',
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
    selector: '.anim',
    declarations: {
      width: '60px',
      height: '30px',
      'background-color': 'rgb(100, 50, 25)',
      color: 'rgb(30, 40, 50)',
      animation: 'spin 2s linear 0s 1 normal forwards',
      transition: 'opacity 300ms ease 0s',
      'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
    },
  },
  {
    selector: '.origins',
    declarations: {
      width: '40px',
      height: '30px',
      transform: 'translateX(5px)',
      'transform-origin': 'left 10px top 20px',
      'background-color': 'rgb(16, 17, 18)',
    },
  },
  {
    selector: '.bg',
    declarations: {
      width: '80px',
      height: '40px',
      'background-image': 'linear-gradient(45deg, rgb(17, 34, 51) 0%, rgb(68, 85, 102) 100%), url("https://example.com/a.png")',
    },
  },
  {
    selector: '.bgurl',
    declarations: {
      width: '80px',
      height: '40px',
      'background-image': 'url("https://example.com/a.png")',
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
    selector: '.plain',
    declarations: {
      width: '40px',
      height: '30px',
      'background-color': 'rgb(21, 22, 23)',
    },
  },
];

function buildFixture() {
  const cardText = textNode('Hi');
  const card = el('div', { className: 'card', children: [cardText] });
  const inset = el('div', { className: 'inset' });
  const circle = el('div', { className: 'circle' });
  const ellipse = el('div', { className: 'ellipse' });
  const calc = el('div', { className: 'calc' });
  const filters = el('div', { className: 'filters' });
  const animText = textNode('Animated');
  const anim = el('div', { className: 'anim', children: [animText] });
  const origins = el('div', { className: 'origins' });
  const bg = el('div', { className: 'bg' });
  const bgurl = el('div', { className: 'bgurl' });
  const bgRadial = el('div', { className: 'bgRadial' });
  const plain = el('div', { className: 'plain' });
  const root = doc([card, inset, circle, ellipse, calc, filters, anim, origins, bg, bgurl, bgRadial, plain]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 10, width: 120, height: 40 }],
    [cardText, { x: 12, y: 14, width: 30, height: 18 }],
    [inset, { x: 10, y: 60, width: 40, height: 30 }],
    [circle, { x: 60, y: 60, width: 40, height: 30 }],
    [ellipse, { x: 110, y: 60, width: 40, height: 30 }],
    [calc, { x: 160, y: 60, width: 40, height: 30 }],
    [filters, { x: 210, y: 60, width: 40, height: 30 }],
    [anim, { x: 10, y: 110, width: 60, height: 30 }],
    [animText, { x: 12, y: 112, width: 50, height: 20 }],
    [origins, { x: 80, y: 110, width: 40, height: 30 }],
    [bg, { x: 10, y: 160, width: 80, height: 40 }],
    [bgurl, { x: 100, y: 160, width: 80, height: 40 }],
    [bgRadial, { x: 190, y: 160, width: 80, height: 40 }],
    [plain, { x: 280, y: 160, width: 40, height: 30 }],
  ]);
  return { root, card, cardText, inset, circle, ellipse, calc, filters, anim, animText, origins, bg, bgurl, bgRadial, plain, rects };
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
    animationStyleOf: (node, pseudo) => resolver.getAnimationStyle(node, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    animKernel: realAdapter(),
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
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    styleRecordV2SideTables: res.sideTablesV2,
    animKernel: realAdapter(),
    viewport: VP,
    ...extra,
  };
}

function cloneTableRow(tables, kind, id) {
  const row = JSON.parse(JSON.stringify(tables[kind][id - 1]));
  return { row, container: { ...tables, [kind]: tables[kind].slice() } };
}

const ELEMENTS = ['card', 'inset', 'circle', 'ellipse', 'calc', 'filters', 'anim', 'origins', 'bg', 'bgurl', 'bgRadial', 'plain'];
const OWNED_KEYS = [
  'clipPath', 'resolvedClipPath', 'clipBox',
  'filter', 'backdropFilter', 'backdropBlur',
  'textShadowRef', 'transformOrigin', 'backgroundLayers',
];

test('M172 normalizeStyle parity: row-owned fields match the legacy extras path (mixed and v2-only)', () => {
  const { resolver, scene, res } = setupResolver();
  for (const name of ELEMENTS) {
    const node = scene[name];
    const record = res.styles.get(node);
    const extras = resolver.getBoxExtras(node);
    const words = node.styleRecordV2;
    assert.ok(words instanceof Uint32Array, `${name}: v2 words stamped`);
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
    for (const key of OWNED_KEYS) {
      assert.deepEqual(v2Only[key], legacy[key], `${name}: v2-only ${key} equals legacy`);
    }
    if (name === 'anim') {
      assert.equal(typeof v2Only.animation, 'string');
      assert.ok(v2Only.animation.length > 0);
      assert.equal(typeof v2Only.transition, 'string');
      assert.ok(v2Only.transition.length > 0);
    } else {
      assert.equal(v2Only.animation, legacy.animation, `${name}: animation`);
      assert.equal(v2Only.transition, legacy.transition, `${name}: transition`);
    }
  }

  // backgroundLayers rows decode into the same layer list the resolver provider returns.
  for (const name of ['bg', 'bgurl', 'bgRadial']) {
    const node = scene[name];
    const provider = resolver.getBackgroundLayers(node);
    assert.ok(Array.isArray(provider) && provider.length > 0, `${name}: provider layers`);
    const mixed = normalizeStyle(res.styles.get(node), res.sideTables, resolver.getBoxExtras(node), {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: res.sideTablesV2,
    });
    const meta = mixed[Object.getOwnPropertySymbols(mixed)[0]];
    assert.deepEqual(meta.backgroundLayers, { available: true, layers: provider }, `${name}: v2 backgroundLayers decode equals provider`);
    const v2Only = normalizeStyle(res.styles.get(node), null, null, {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: res.sideTablesV2,
    });
    const v2Meta = v2Only[Object.getOwnPropertySymbols(v2Only)[0]];
    assert.deepEqual(v2Meta.backgroundLayers, { available: true, layers: provider }, `${name}: v2-only backgroundLayers decode equals provider`);
  }

  // clipShapes rows decode into the same structured shapes the legacy parser produces.
  const clipKinds = { card: 'polygon', inset: 'inset', circle: 'circle', ellipse: 'ellipse', calc: 'inset' };
  for (const [name, kind] of Object.entries(clipKinds)) {
    const node = scene[name];
    const legacy = normalizeStyle(res.styles.get(node), res.sideTables, resolver.getBoxExtras(node));
    const v2Only = normalizeStyle(res.styles.get(node), null, null, {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: res.sideTablesV2,
    });
    assert.ok(legacy.clipPath && legacy.clipPath.type === kind, `${name}: legacy clip type ${kind}`);
    assert.deepEqual(v2Only.clipPath, legacy.clipPath, `${name}: v2 clipPath equals legacy`);
  }
});

test('M172 buildRenderPlan parity: v2-only rows produce a byte-identical plan to extras/side-table providers', () => {
  const { resolver, scene, res } = setupResolver();
  const legacy = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
  const v2 = buildRenderPlan(v2PlanArgs(resolver, scene, res));
  assert.deepEqual(v2, legacy);
  assert.equal(JSON.stringify(v2), JSON.stringify(legacy), 'plans are byte-identical JSON');

  // Guard against a vacuous parity: every owned feature must actually reach the plan.
  assert.ok(v2.items.some((item) => item.nodeId === scene.card.nodeId && item.clipPath && item.clipPath.type === 'polygon'));
  assert.ok(v2.items.some((item) => item.nodeId === scene.inset.nodeId && item.clipPath && item.clipPath.type === 'inset'));
  assert.ok(v2.items.some((item) => item.nodeId === scene.circle.nodeId && item.clipPath && item.clipPath.type === 'circle'));
  assert.ok(v2.items.some((item) => item.nodeId === scene.ellipse.nodeId && item.clipPath && item.clipPath.type === 'ellipse'));
  assert.ok(v2.items.some((item) => item.nodeId === scene.calc.nodeId && item.clipPath && item.clipPath.type === 'inset'));
  assert.ok(v2.items.some((item) => item.nodeId === scene.filters.nodeId && Array.isArray(item.filter) && item.filter.length > 0));
  assert.ok(v2.items.some((item) => item.nodeId === scene.filters.nodeId && Array.isArray(item.backdropFilter) && item.backdropFilter.length > 0));
  const cardShadowItems = v2.items.filter((item) => item.nodeId === scene.card.nodeId && item.role === 'shadow');
  assert.equal(cardShadowItems.length, 2, 'card box-shadow layers emitted from the v2 shadow row');
  assert.ok(v2.items.some((item) => item.nodeId === scene.card.nodeId && item.role === 'background-image'));
  const cardBg = v2.items.find((item) => item.nodeId === scene.card.nodeId && item.role === 'background');
  assert.ok(cardBg, 'card background item');
  assert.ok(Math.abs(cardBg.matrix[4] - 10) < 1e-6 && Math.abs(cardBg.matrix[5] - 20) < 1e-6, 'v2 transform row drives the card matrix');
  assert.ok(cardBg.transformOrigin, 'v2 transform-origin row drives the card origin');
  const animTextGlyph = v2.items.find((item) => item.nodeId === scene.animText.nodeId && item.role === 'glyph');
  assert.ok(animTextGlyph, 'anim text glyph item');
  assert.ok(Array.isArray(animTextGlyph.textShadow) && animTextGlyph.textShadow.length === 1, 'v2 shadow row text half drives glyph text-shadow');
  const animBg = v2.items.find((item) => item.nodeId === scene.anim.nodeId && item.role === 'background');
  assert.ok(animBg && animBg.opacity < 1, 'v2 animations row drives sampled opacity');
  assert.ok(v2.items.some((item) => item.nodeId === scene.origins.nodeId && item.role === 'background' && item.transformOrigin));
  assert.ok(v2.items.some((item) => item.nodeId === scene.bg.nodeId && item.role === 'background-image'));
  assert.ok(v2.items.some((item) => item.nodeId === scene.bgurl.nodeId && item.role === 'background-image'));
  assert.ok(v2.items.some((item) => item.nodeId === scene.bgRadial.nodeId && item.role === 'gradient'));
});

test('M172 undecodable v2 backgroundLayers row falls back to the legacy provider/extras path', () => {
  const custom = el('div', { className: 'customRadial' });
  const customText = textNode('Hi');
  custom.childNodes.push(customText);
  customText.parentNode = custom;
  const root = doc([custom]);
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.customRadial',
    declarations: {
      width: '40px',
      height: '30px',
      'background-image': 'radial-gradient(circle at 20% 30%, rgb(1, 2, 3), rgb(4, 5, 6))',
    },
  }]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const words = custom.styleRecordV2;
  assert.ok(words instanceof Uint32Array, 'custom radial node carries v2 words');
  assert.notEqual(words[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0, 0, 'custom radial node carries a backgroundLayers row');
  const rects = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [custom, { x: 10, y: 10, width: 40, height: 30 }],
  ]);
  const scene = { root, custom, rects };
  const styleOf = (node) => res.styles.get(node) || null;
  const baseArgs = {
    root: scene.root,
    styleOf,
    layoutOf: (node) => scene.rects.get(node) || null,
    textRunsProvider: () => null,
    resourceMap: {},
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    viewport: VP,
  };
  const legacy = buildRenderPlan({
    ...baseArgs,
    sideTables: res.sideTables,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
    backgroundLayersOf: (node) => resolver.getBackgroundLayers(node),
    animationStyleOf: (node, pseudo) => resolver.getAnimationStyle(node, pseudo),
  });
  assert.ok(legacy.items.some((item) => item.nodeId === custom.nodeId && item.role === 'gradient'), 'legacy provider emits the custom radial gradient');

  // Mixed inputs: the row cannot be decoded into the legacy radial descriptor, so
  // the v2 meta must not claim the row and the legacy provider must still win.
  const mixed = buildRenderPlan({
    ...baseArgs,
    sideTables: res.sideTables,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
    backgroundLayersOf: (node) => resolver.getBackgroundLayers(node),
    animationStyleOf: (node, pseudo) => resolver.getAnimationStyle(node, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
  });
  assert.deepEqual(mixed, legacy);
  assert.ok(mixed.items.some((item) => item.nodeId === custom.nodeId && item.role === 'gradient'));

  // Without a provider the undecodable row fails closed: no gradient is invented.
  const v2Only = buildRenderPlan({
    ...baseArgs,
    sideTables: null,
    styleRecordV2SideTables: res.sideTablesV2,
  });
  assert.equal(v2Only.items.some((item) => item.nodeId === custom.nodeId && item.role === 'gradient'), false);
});

test('M172 clipShapes: corrupt v2 clip rows fail closed; disagreeing rows are rejected', () => {
  const { resolver, scene, res } = setupResolver();
  const words = scene.circle.styleRecordV2;
  const tables = res.sideTablesV2;
  const clipId = words[SIDE_TABLE_REF_WORD.clipShapes] >>> 0;
  assert.ok(clipId > 0, 'circle node carries a clipShapes row');
  const record = res.styles.get(scene.circle);
  const extras = resolver.getBoxExtras(scene.circle);
  const legacy = normalizeStyle(record, res.sideTables, extras);

  // Unknown clip kind -> decoder rejects -> stamp rejected, legacy fallback intact.
  const badKind = cloneTableRow(tables, 'clipShapes', clipId);
  badKind.row.kind = 99;
  badKind.container.clipShapes[clipId - 1] = badKind.row;
  const rejectedMixed = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: words,
    sideTablesV2: badKind.container,
  });
  assert.equal(hasV2Meta(rejectedMixed), false, 'unknown clip kind rejects the v2 stamp');
  assert.deepEqual(rejectedMixed, legacy, 'rejected stamp falls back to legacy extras');

  const rejectedV2Only = normalizeStyle(record, null, null, {
    styleRecordV2: words,
    sideTablesV2: badKind.container,
  });
  assert.equal(hasV2Meta(rejectedV2Only), false);
  assert.equal(rejectedV2Only.clipPath, null, 'corrupt clip row fails closed without extras');
  assert.equal(rejectedV2Only.resolvedClipPath, null);
  assert.equal(rejectedV2Only.clipBox, null);
  const badPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res, { styleRecordV2SideTables: badKind.container }));
  assert.equal(badPlan.items.some((item) => item.nodeId === scene.circle.nodeId && item.clipPath), false, 'corrupt clip row emits no clipPath');
  const goodPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res));
  assert.ok(goodPlan.items.some((item) => item.nodeId === scene.circle.nodeId && item.clipPath));

  // Polygon with fewer than 3 points fails closed the same way.
  const polyId = scene.card.styleRecordV2[SIDE_TABLE_REF_WORD.clipShapes] >>> 0;
  const badPoly = cloneTableRow(tables, 'clipShapes', polyId);
  badPoly.row.points = badPoly.row.points.slice(0, 2);
  badPoly.container.clipShapes[polyId - 1] = badPoly.row;
  const polyRejected = normalizeStyle(res.styles.get(scene.card), res.sideTables, resolver.getBoxExtras(scene.card), {
    styleRecordV2: scene.card.styleRecordV2,
    sideTablesV2: badPoly.container,
  });
  assert.equal(hasV2Meta(polyRejected), false, 'truncated polygon rejects the v2 stamp');

  // A clip row disagreeing with the extras clipPath is rejected; the unmodified row re-admits it.
  const mutated = cloneTableRow(tables, 'clipShapes', clipId);
  mutated.row.radius.kind = 1;
  mutated.row.radius.keyword = 0;
  mutated.row.radius.unit = 1;
  mutated.row.radius.value = 31;
  mutated.container.clipShapes[clipId - 1] = mutated.row;
  const mismatch = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: words,
    sideTablesV2: mutated.container,
  });
  assert.equal(hasV2Meta(mismatch), false, 'disagreeing clip row rejects the stamp');
  assert.deepEqual(mismatch, legacy);
  const reAdmitted = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: words,
    sideTablesV2: tables,
  });
  assert.ok(hasV2Meta(reAdmitted), 'matching clip row re-admits the stamp');
  assert.deepEqual(reAdmitted, legacy);
});

test('M172 absent v2 rows keep the legacy extras fallback; shadow/transform rows stay fail-closed', () => {
  const { resolver, scene, res } = setupResolver();
  const node = scene.plain;
  const record = res.styles.get(node);
  const words = node.styleRecordV2;
  const tables = res.sideTablesV2;
  assert.ok(words instanceof Uint32Array);
  for (const kind of ['clipShapes', 'filters', 'backdropFilters', 'shadows', 'animations', 'transforms', 'backgroundLayers']) {
    assert.equal(words[SIDE_TABLE_REF_WORD[kind]] >>> 0, 0, `plain node has no ${kind} row`);
  }

  const textGradient = {
    type: 'linear',
    angle: 45,
    stops: [
      { color: [1, 0, 0, 1], position: 0 },
      { color: [0, 0, 1, 1], position: 1 },
    ],
  };
  const hostileExtras = {
    filter: [{ type: 'blur', value: 9 }],
    backdropFilter: [{ type: 'blur', value: 9 }],
    clipPath: { type: 'inset', top: { type: 'length', value: 1, unit: 'px' } },
    resolvedClipPath: { type: 'inset', x: 0, y: 0, width: 10, height: 10 },
    clipBox: { x: 0, y: 0, width: 10, height: 10 },
    boxShadow: [{ offsetX: 1, offsetY: 2, blur: 3, spread: 4, color: { r: 1, g: 0, b: 0, a: 1 }, inset: false }],
    textShadow: [{ x: 1, y: 2, blur: 3, color: [0, 0, 0, 1] }],
    animation: 'spin 2s linear 0s 1 normal forwards',
    transition: 'opacity 300ms ease 0s',
    backgroundLayers: [{ type: 'url', url: IMG_SRC }],
    transformOrigin: { x: '10px', y: '20px' },
    // Residual fields with no v2 slot keep riding on extras.
    textGradient,
    textDecoration: { lines: ['underline'], style: 'solid', color: [1, 0, 0, 1], thickness: 1 },
    selectionStyle: { backgroundColor: [0, 0, 1, 1], color: [1, 1, 1, 1] },
    mixBlendMode: 'multiply',
    isolation: 'isolate',
    backgroundClip: 'text',
  };

  const legacy = normalizeStyle(record, res.sideTables, hostileExtras);
  assert.equal(legacy.filter.length, 1);
  assert.equal(legacy.backdropFilter.length, 1);
  assert.ok(legacy.backdropBlur > 0);
  assert.ok(legacy.clipPath);
  assert.ok(legacy.resolvedClipPath);
  assert.ok(legacy.clipBox);
  assert.equal(legacy.textShadowRef.length, 1);
  assert.equal(legacy.animation, hostileExtras.animation);
  assert.equal(legacy.transition, hostileExtras.transition);
  assert.equal(legacy.backgroundLayers.length, 1);
  assert.ok(legacy.transformOrigin);

  // Absent rows (word 0) keep the legacy extras fallback for clip/filter/
  // backdrop/animation/backgroundLayers — assembly recovery and display-list
  // providers inject declarations there after the resolver snapshot.
  const v2WithExtras = normalizeStyle(record, res.sideTables, hostileExtras, {
    styleRecordV2: words,
    sideTablesV2: tables,
  });
  assert.ok(hasV2Meta(v2WithExtras), 'empty rows still keep the accepted stamp');
  assert.deepEqual(v2WithExtras.filter, hostileExtras.filter);
  assert.deepEqual(v2WithExtras.backdropFilter, hostileExtras.backdropFilter);
  assert.equal(v2WithExtras.backdropBlur, legacy.backdropBlur);
  assert.deepEqual(v2WithExtras.clipPath, hostileExtras.clipPath);
  assert.deepEqual(v2WithExtras.resolvedClipPath, hostileExtras.resolvedClipPath);
  assert.deepEqual(v2WithExtras.clipBox, hostileExtras.clipBox);
  assert.equal(v2WithExtras.animation, hostileExtras.animation);
  assert.equal(v2WithExtras.transition, hostileExtras.transition);
  assert.deepEqual(v2WithExtras.backgroundLayers, hostileExtras.backgroundLayers);

  // Shadows and transform rows are owned even when word 0 (legacy packed
  // record semantics): their extras reads stay dead/fail-closed.
  assert.deepEqual(v2WithExtras.textShadowRef, []);
  assert.equal(v2WithExtras.transformOrigin, null);
  const meta = v2WithExtras[Object.getOwnPropertySymbols(v2WithExtras)[0]];
  assert.deepEqual(meta.shadow, { available: true, boxLayers: [], textLayers: [] });
  assert.deepEqual(meta.transform, { available: true, record: null });
  assert.equal(meta.animationStyle, null);
  assert.deepEqual(meta.backgroundLayers, { available: true, layers: null });

  // Residual fields (no v2 slot) always come from extras.
  assert.deepEqual(v2WithExtras.textGradient, textGradient);
  assert.deepEqual(v2WithExtras.textDecoration, legacy.textDecoration);
  assert.deepEqual(v2WithExtras.selectionStyle, legacy.selectionStyle);
  assert.equal(v2WithExtras.mixBlendMode, 'multiply');
  assert.equal(v2WithExtras.isolation, 'isolate');
  assert.equal(v2WithExtras.backgroundClip, 'text');

  // With no extras at all the same empty rows resolve to empty defaults.
  const v2Only = normalizeStyle(record, null, null, {
    styleRecordV2: words,
    sideTablesV2: tables,
  });
  assert.ok(hasV2Meta(v2Only));
  assert.deepEqual(v2Only.filter, []);
  assert.deepEqual(v2Only.backdropFilter, []);
  assert.equal(v2Only.backdropBlur, 0);
  assert.equal(v2Only.clipPath, null);
  assert.equal(v2Only.resolvedClipPath, null);
  assert.equal(v2Only.clipBox, null);
  assert.deepEqual(v2Only.textShadowRef, []);
  assert.equal(v2Only.animation, null);
  assert.equal(v2Only.transition, null);
  assert.equal(v2Only.backgroundLayers, null);
  assert.equal(v2Only.transformOrigin, null);
});

test('M172 present v2 rows reject disagreeing extras instead of mixing sources (fail-closed)', () => {
  const { resolver, scene, res } = setupResolver();
  const tables = res.sideTablesV2;
  const reject = (node, mutate, label) => {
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

  const filterStyle = reject(scene.filters, (e) => ({ ...e, filter: [{ type: 'blur', value: 99 }] }), 'filter');
  assert.equal(filterStyle.filter[0].value, 99, 'rejected stamp falls back to the legacy extras value');
  reject(scene.filters, (e) => ({ ...e, backdropFilter: [{ type: 'blur', value: 99 }] }), 'backdropFilter');
  reject(scene.card, (e) => ({
    ...e,
    boxShadow: [{ offsetX: 9, offsetY: 9, blur: 9, spread: 9, color: { r: 1, g: 0, b: 0, a: 1 }, inset: false }],
  }), 'boxShadow');
  reject(scene.card, (e) => ({
    ...e,
    textShadow: [{ offsetX: 9, offsetY: 9, blur: 9, color: { r: 1, g: 0, b: 0, a: 1 } }],
  }), 'textShadow');
  reject(scene.card, (e) => ({ ...e, transformOrigin: { x: '10%', y: '20%', z: null } }), 'transformOrigin');
  // background-image is not a BoxExtras longhand: the backgroundLayers list
  // lives on style extras, supplied here directly.
  const bgRejected = normalizeStyle(res.styles.get(scene.bg), res.sideTables, {
    backgroundLayers: [{ type: 'url', url: IMG_SRC }],
  }, {
    styleRecordV2: scene.bg.styleRecordV2,
    sideTablesV2: tables,
  });
  assert.equal(hasV2Meta(bgRejected), false, 'backgroundLayers: disagreeing extras reject the v2 stamp');
  assert.equal(bgRejected.backgroundLayers.length, 1, 'rejected stamp falls back to the legacy extras layers');
  reject(scene.anim, (e) => ({ ...e, animation: 'spin 3s linear 0s 1 normal forwards' }), 'animation');
  reject(scene.anim, (e) => ({ ...e, transition: 'opacity 900ms ease 0s' }), 'transition');

  // Matching extras re-admit the stamp for the same nodes.
  for (const node of [scene.filters, scene.card, scene.anim]) {
    const style = normalizeStyle(res.styles.get(node), res.sideTables, resolver.getBoxExtras(node), {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: tables,
    });
    assert.ok(hasV2Meta(style), `${node.className}: matching extras admit the stamp`);
  }
  const bgAdmitted = normalizeStyle(res.styles.get(scene.bg), res.sideTables, {
    backgroundLayers: resolver.getBackgroundLayers(scene.bg),
  }, {
    styleRecordV2: scene.bg.styleRecordV2,
    sideTablesV2: tables,
  });
  assert.ok(hasV2Meta(bgAdmitted), 'bg: matching backgroundLayers admit the stamp');
});

function expectV2NormalizeError(fn, code, label) {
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

test('M308 pure v2-only (null raw / raw v2 row) reproduces row-owned fields and plan parity', () => {
  const { resolver, scene, res } = setupResolver();
  for (const name of ELEMENTS) {
    const node = scene[name];
    const record = res.styles.get(node);
    const extras = resolver.getBoxExtras(node);
    const words = node.styleRecordV2;
    const tables = res.sideTablesV2;
    const legacy = normalizeStyle(record, res.sideTables, extras);
    const v2OnlyNull = normalizeStyle(null, null, null, {
      styleRecordV2: words,
      sideTablesV2: tables,
    });
    const v2OnlyRow = normalizeStyle(words, null, null, {
      styleRecordV2: words,
      sideTablesV2: tables,
    });
    assert.ok(hasV2Meta(v2OnlyNull), `${name}: null-raw v2-only keeps v2 meta`);
    assert.ok(hasV2Meta(v2OnlyRow), `${name}: raw-row v2-only keeps v2 meta`);
    assert.deepEqual(v2OnlyRow, v2OnlyNull, `${name}: raw v2 row equals null-raw form`);
    for (const key of OWNED_KEYS) {
      assert.deepEqual(v2OnlyNull[key], legacy[key], `${name}: v2-only ${key} equals legacy`);
    }
    const meta = v2OnlyNull[Object.getOwnPropertySymbols(v2OnlyNull)[0]];
    if (name === 'plain') {
      assert.deepEqual(meta.shadow, { available: true, boxLayers: [], textLayers: [] });
      assert.deepEqual(meta.transform, { available: true, record: null });
      assert.deepEqual(meta.gradient, { available: true, raw: null });
    }
  }

  // backgroundLayers rows decode identically through the pure v2-only path.
  for (const name of ['bg', 'bgurl', 'bgRadial']) {
    const node = scene[name];
    const provider = resolver.getBackgroundLayers(node);
    const v2Only = normalizeStyle(null, null, null, {
      styleRecordV2: node.styleRecordV2,
      sideTablesV2: res.sideTablesV2,
    });
    const meta = v2Only[Object.getOwnPropertySymbols(v2Only)[0]];
    assert.deepEqual(meta.backgroundLayers, { available: true, layers: provider }, `${name}: v2-only backgroundLayers decode equals provider`);
  }

  // Plan JSON parity driven only by v2 rows (styleOf returns the v2 row).
  const legacy = buildRenderPlan(legacyPlanArgs(resolver, scene, res));
  const v2OnlyPlan = buildRenderPlan(v2PlanArgs(resolver, scene, res, {
    styleOf: (node) => {
      if (!node || typeof node !== 'object') return null;
      if (node.tagName === '#TEXT') {
        const parent = node.parentNode;
        return parent && parent.styleRecordV2 ? parent.styleRecordV2 : null;
      }
      return node.styleRecordV2 || null;
    },
  }));
  // Legacy `auxHandle` on gradient/shadow items is the 0-based index into the
  // v1 side-table container; the v2-only path has no v1 container and fills
  // the 0-based v2 side-row index instead. When both tables intern rows in the
  // same order the values coincide; this fixture's bgRadial row shifts by one
  // because the card's background-image gradient interned a v2 gradients row
  // without a matching v1 handle. Everything else must be byte-identical.
  const normalizeAuxHandles = (plan) => ({
    ...plan,
    items: plan.items.map((item) => (
      item.role === 'gradient' || item.role === 'shadow' ? { ...item, auxHandle: -1 } : item
    )),
  });
  assert.deepEqual(normalizeAuxHandles(v2OnlyPlan), normalizeAuxHandles(legacy), 'raw-row v2-only plan equals the legacy provider plan outside legacy auxHandle');
  assert.equal(
    JSON.stringify(normalizeAuxHandles(v2OnlyPlan)),
    JSON.stringify(normalizeAuxHandles(legacy)),
    'raw-row v2-only plan JSON is byte-identical outside legacy auxHandle',
  );
  const bgRadial = scene.bgRadial;
  const gradientRows = res.sideTablesV2.gradients;
  const v2GradId = bgRadial.styleRecordV2[SIDE_TABLE_REF_WORD.gradients] >>> 0;
  assert.ok(v2GradId > 0 && v2GradId <= gradientRows.length, 'bgRadial carries a gradients row ref');
  const v2GradItem = v2OnlyPlan.items.find((item) => item.nodeId === bgRadial.nodeId && item.role === 'gradient');
  assert.ok(v2GradItem, 'bgRadial gradient item emitted');
  assert.equal(v2GradItem.auxHandle, v2GradId - 1, 'v2-only auxHandle is the 0-based v2 gradients row index');
  assert.equal(v2OnlyPlan.items.filter((item) => item.nodeId === scene.card.nodeId && item.role === 'shadow').length, 2);
  assert.ok(v2OnlyPlan.items.some((item) => item.nodeId === scene.filters.nodeId && item.filter && item.filter.length > 0));
  assert.ok(v2OnlyPlan.items.some((item) => item.nodeId === scene.card.nodeId && item.clipPath && item.clipPath.type === 'polygon'));
  assert.ok(v2OnlyPlan.items.some((item) => item.nodeId === scene.animText.nodeId && item.role === 'glyph'));
});

test('M308 pure v2-only corrupt rows fail closed typed (no silent empty fields)', () => {
  const { resolver, scene, res } = setupResolver();
  const tables = res.sideTablesV2;

  const circle = scene.circle;
  const circleWords = circle.styleRecordV2;
  const clipId = circleWords[SIDE_TABLE_REF_WORD.clipShapes] >>> 0;
  const badKind = cloneTableRow(tables, 'clipShapes', clipId);
  badKind.row.kind = 99;
  badKind.container.clipShapes[clipId - 1] = badKind.row;
  expectV2NormalizeError(
    () => normalizeStyle(null, null, null, { styleRecordV2: circleWords, sideTablesV2: badKind.container }),
    'INVALID_CLIP_ROW',
    'null-raw corrupt clip row',
  );
  expectV2NormalizeError(
    () => normalizeStyle(circleWords, null, null, { words: circleWords, sideTablesV2: badKind.container }),
    'INVALID_CLIP_ROW',
    'raw-row corrupt clip row',
  );

  const filters = scene.filters;
  const filterId = filters.styleRecordV2[SIDE_TABLE_REF_WORD.filters] >>> 0;
  const badFilter = cloneTableRow(tables, 'filters', filterId);
  badFilter.row.steps = [null];
  badFilter.container.filters[filterId - 1] = badFilter.row;
  expectV2NormalizeError(
    () => normalizeStyle(null, null, null, { styleRecordV2: filters.styleRecordV2, sideTablesV2: badFilter.container }),
    'INVALID_FILTER_ROW',
    'corrupt filter row',
  );

  const card = scene.card;
  const shadowId = card.styleRecordV2[SIDE_TABLE_REF_WORD.shadows] >>> 0;
  const badShadow = cloneTableRow(tables, 'shadows', shadowId);
  badShadow.row.target = 9;
  badShadow.container.shadows[shadowId - 1] = badShadow.row;
  expectV2NormalizeError(
    () => normalizeStyle(null, null, null, { styleRecordV2: card.styleRecordV2, sideTablesV2: badShadow.container }),
    'INVALID_SHADOW_ROW',
    'corrupt shadow row',
  );

  // An undecodable backgroundLayers row (custom radial descriptor with no
  // legacy layer representation) fails closed typed on the pure v2-only path.
  const custom = el('div', { className: 'customRadial' });
  const customText = textNode('Hi');
  custom.childNodes.push(customText);
  customText.parentNode = custom;
  const root = doc([custom]);
  const customResolver = new StyleResolver();
  customResolver.setRules([{
    selector: '.customRadial',
    declarations: {
      width: '40px',
      height: '30px',
      'background-image': 'radial-gradient(circle at 20% 30%, rgb(1, 2, 3), rgb(4, 5, 6))',
    },
  }]);
  const customRes = customResolver.resolveTree(root, { viewport: VP });
  const customWords = custom.styleRecordV2;
  assert.ok(customWords instanceof Uint32Array, 'custom radial node carries v2 words');
  assert.notEqual(customWords[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0, 0, 'custom radial node carries a backgroundLayers row');
  expectV2NormalizeError(
    () => normalizeStyle(null, null, null, { styleRecordV2: customWords, sideTablesV2: customRes.sideTablesV2 }),
    'INVALID_GRADIENT_ROW',
    'undecodable custom radial gradient row',
  );
});

test('M308 r1 regression: transform-origin-only mixed record keeps v2 meta and row-owned fields', () => {
  // A transform-origin declaration without transform emits a v2 transforms row
  // (identity matrix + origin) while the v1 TRANSFORM_REF slot stays AUX_NONE.
  // v2WordsConsistentWithRecord must accept that row (v2TransformIsIdentity and
  // its v2TransformCanonical/v2NumberClose helpers live in the v2 leaf module)
  // instead of throwing a ReferenceError that silently drops the v2 context.
  const node = el('div', { className: 'originOnly' });
  const root = doc([node]);
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.originOnly',
    declarations: {
      width: '40px',
      height: '30px',
      'transform-origin': '10px 20px',
      'clip-path': 'inset(1px 2px 3px 4px)',
      'box-shadow': '1px 2px 3px rgba(0, 0, 0, 0.5)',
      filter: 'blur(1px) brightness(90%)',
      'background-image': 'linear-gradient(45deg, rgb(1, 2, 3) 0%, rgb(4, 5, 6) 100%)',
      'background-color': 'rgb(7, 8, 9)',
    },
  }]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const record = res.styles.get(node);
  const words = node.styleRecordV2;
  const tables = res.sideTablesV2;
  assert.ok(words instanceof Uint32Array, 'origin-only node carries v2 words');
  assert.equal(readStyleU32(record, STYLE_U32.TRANSFORM_REF), AUX_NONE, 'v1 record has no transform handle');
  assert.notEqual(words[SIDE_TABLE_REF_WORD.transforms] >>> 0, 0, 'v2 row carries an origin-only transforms row');

  const extras = resolver.getBoxExtras(node);
  const legacy = normalizeStyle(record, res.sideTables, extras);
  const mixedWithExtras = normalizeStyle(record, res.sideTables, extras, {
    styleRecordV2: words,
    sideTablesV2: tables,
  });
  assert.ok(hasV2Meta(mixedWithExtras), 'mixed origin-only record keeps the v2 context/meta');
  assert.deepEqual(mixedWithExtras, legacy, 'mixed origin-only normalization equals the legacy oracle');

  // Mixed inputs with NO extras/side tables: row-owned fields must still come
  // from the v2 rows (before the fix the v2 context was silently dropped and
  // these fields were lost).
  const mixedRowOnly = normalizeStyle(record, null, null, {
    styleRecordV2: words,
    sideTablesV2: tables,
  });
  assert.ok(hasV2Meta(mixedRowOnly), 'mixed (extras=null) keeps the v2 context/meta');
  const meta = mixedRowOnly[Object.getOwnPropertySymbols(mixedRowOnly)[0]];
  assert.equal(meta.transform.available, true);
  assert.ok(meta.transform.record, 'transform meta record decoded from the origin-only row');
  assert.ok(meta.shadow && meta.shadow.boxLayers.length === 1, 'shadow row owned on the mixed path');
  assert.ok(meta.gradient && meta.gradient.raw, 'gradient row owned on the mixed path');
  assert.ok(Array.isArray(mixedRowOnly.filter) && mixedRowOnly.filter.length === 2, 'filter row owned on the mixed path');
  assert.ok(mixedRowOnly.clipPath && mixedRowOnly.clipPath.type === 'inset', 'clipShapes row owned on the mixed path');
  assert.deepEqual(mixedRowOnly.transformOrigin, legacy.transformOrigin, 'transformOrigin matches the legacy oracle');
  assert.deepEqual(mixedRowOnly.clipPath, legacy.clipPath, 'clipPath matches the legacy oracle');

  const v2Only = normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tables });
  assert.deepEqual(mixedRowOnly.clipPath, v2Only.clipPath);
  assert.deepEqual(mixedRowOnly.transformOrigin, v2Only.transformOrigin);
  assert.deepEqual(mixedRowOnly.filter, v2Only.filter);
  assert.deepEqual(mixedRowOnly.backdropFilter, v2Only.backdropFilter);

  // Plan parity for the origin-only node (v1 record+extras vs raw v2 row).
  const rects = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [node, { x: 10, y: 10, width: 40, height: 30 }],
  ]);
  const baseArgs = {
    root,
    layoutOf: (n) => rects.get(n) || null,
    viewport: VP,
    textRunsProvider: () => null,
    resourceMap: {},
  };
  const legacyPlan = buildRenderPlan({
    ...baseArgs,
    styleOf: (n) => res.styles.get(n) || null,
    sideTables: res.sideTables,
    boxExtrasOf: (n) => resolver.getBoxExtras(n),
    backgroundLayersOf: (n) => resolver.getBackgroundLayers(n),
  });
  const v2Plan = buildRenderPlan({
    ...baseArgs,
    styleOf: (n) => (n === node ? words : null),
    sideTables: null,
    styleRecordV2SideTables: tables,
  });
  assert.equal(JSON.stringify(v2Plan), JSON.stringify(legacyPlan), 'origin-only plan JSON is byte-identical');
  assert.ok(v2Plan.items.some((item) => item.nodeId === node.nodeId && item.role === 'shadow'));
  assert.ok(v2Plan.items.some((item) => item.nodeId === node.nodeId && item.clipPath && item.clipPath.type === 'inset'));

  // Direct verification of the leaf helper that threw ReferenceError before
  // the helpers moved into style-record-v2-normalize.mjs.
  assert.equal(v2TransformIsIdentity([1, 0, 0, 1, 0, 0]), true);
  assert.equal(v2TransformIsIdentity({ matrix: [1, 0, 0, 1, 0, 0] }), true);
  assert.equal(v2TransformIsIdentity([1, 0, 0, 1, 10, 0]), false);
  assert.equal(v2TransformIsIdentity({ matrix: [1, 0, 0, 1, 0, 0], pctW: [0.5, 0], pctH: [0, 0] }), false);
  assert.equal(v2TransformIsIdentity(null), false);
});
