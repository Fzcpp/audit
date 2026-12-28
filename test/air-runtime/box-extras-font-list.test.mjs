import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { STYLE_U32, createStyleRecord, writeStyleF32, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  backdropBlurFromFilterChain,
  buildRenderPlan,
  formatFontFamilyList,
  normalizeBoxExtras,
  normalizeStyle,
  parseFontFamilyList,
  parseFontFamilyName,
  resolveFontFamilyCss,
  resolveFontFamilyList,
  resolveFontFamilyName,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function makeEl(tagName, opts = {}) {
  const node = {
    nodeType: 1,
    nodeId: opts.nodeId === undefined ? 1 : opts.nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: opts.flags === undefined ? 0 : opts.flags,
  };
  for (const child of opts.children || []) appendNode(node, child);
  return node;
}

function appendNode(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

function makeDoc(children) {
  const node = {
    nodeType: 9,
    nodeId: 0,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) appendNode(node, child);
  return node;
}

function resolveWith(resolver, nodes, viewport = VP) {
  const resolved = resolver.resolveTree(makeDoc(nodes), { viewport });
  return {
    styles: resolved.styles,
    sideTables: resolved.sideTables,
    styleOf: (node) => resolved.styles.get(node) || null,
    extrasOf: (node) => resolver.getBoxExtras(node),
  };
}

const IMG_SRC = 'pic.png';
const IMG_RESOURCE = Object.freeze({ page: 2, naturalWidth: 400, naturalHeight: 100 });

test('parseFontFamilyList keeps complete chains, quoted commas and escapes while parseFontFamilyName stays single-name', () => {
  assert.deepEqual(parseFontFamilyList('LatinFace, CjkFace'), ['LatinFace', 'CjkFace']);
  assert.deepEqual(parseFontFamilyList('  "Times New Roman",  serif '), ['Times New Roman', 'serif']);
  assert.deepEqual(parseFontFamilyList("'Segoe UI', 'Foo, Bar', sans-serif"), ['Segoe UI', 'Foo, Bar', 'sans-serif']);
  assert.deepEqual(parseFontFamilyList('"A\\"B", monospace'), ['A"B', 'monospace']);
  assert.deepEqual(parseFontFamilyList('Noto   Sans   CJK'), ['Noto Sans CJK']);
  assert.equal(parseFontFamilyList(''), null);
  assert.equal(parseFontFamilyList(null), null);
  assert.equal(parseFontFamilyList(42), null);
  assert.equal(parseFontFamilyName('"Times New Roman", serif'), 'Times New Roman', 'single-name helper keeps first family compat');
  assert.equal(parseFontFamilyName("'Segoe UI', sans-serif"), 'Segoe UI');
});

test('formatFontFamilyList serializes canonical CSS lists and quotes special family names', () => {
  assert.equal(formatFontFamilyList(['LatinFace', 'CjkFace']), 'LatinFace, CjkFace');
  assert.equal(formatFontFamilyList(['Times New Roman', 'serif']), 'Times New Roman, serif');
  assert.equal(formatFontFamilyList(['Foo, Bar', 'sans-serif']), '"Foo, Bar", sans-serif');
  assert.equal(formatFontFamilyList('"A\\"B", monospace'), '"A\\"B", monospace');
  assert.equal(formatFontFamilyList([]), null);
  assert.equal(formatFontFamilyList(''), null);
});

test('resolveFontFamilyList/resolveFontFamilyCss preserve full side-table lists across table shapes', () => {
  const sideTables = { fontFamilies: ['"LatinFace", CjkFace'] };
  assert.deepEqual(resolveFontFamilyList(sideTables, 0), ['LatinFace', 'CjkFace']);
  assert.equal(resolveFontFamilyCss(sideTables, 0), 'LatinFace, CjkFace');
  assert.equal(resolveFontFamilyName(sideTables, 0), 'LatinFace', 'single-name helper still returns first family');
  assert.deepEqual(resolveFontFamilyList({ fontFamilies: new Map([[2, '"A B", "C D"']]) }, 2), ['A B', 'C D']);
  assert.equal(resolveFontFamilyCss({ fontFamilies: (ref) => (ref === 3 ? 'Alpha, Beta' : null) }, 3), 'Alpha, Beta');
  assert.deepEqual(resolveFontFamilyList({ fontFamilies: { 4: 'Obj1, Obj2' } }, 4), ['Obj1', 'Obj2']);
  assert.equal(resolveFontFamilyList(sideTables, 9), null);
  assert.equal(resolveFontFamilyCss(sideTables, 0xffffffff), null, 'AUX_NONE never indexes the table');
  assert.deepEqual(resolveFontFamilyList(null, ['X', 'Y']), ['X', 'Y']);
  assert.equal(resolveFontFamilyCss(null, 'X, Y'), 'X, Y');
});

test('normalizeStyle keeps full font-family lists on plain styles and StyleRecords alongside first-name compat', () => {
  const plain = normalizeStyle({ fontFamily: '"Segoe UI", "Cjk Face", sans-serif', fontSize: 18 });
  assert.equal(plain.fontFamily, 'Segoe UI', 'first-name field stays compatible');
  assert.deepEqual(plain.fontFamilyList, ['Segoe UI', 'Cjk Face', 'sans-serif']);
  assert.equal(plain.fontFamilyCss, 'Segoe UI, Cjk Face, sans-serif');
  assert.equal(plain.fontSize, 18);

  const sideTables = { fontFamilies: ['"Arial", sans-serif'] };
  const record = createStyleRecord();
  writeStyleF32(record, STYLE_U32.FONT_SIZE, 20);
  writeStyleU32(record, STYLE_U32.FONT_FAMILY_STR_ID, 0);
  const resolved = normalizeStyle(record, sideTables);
  assert.equal(resolved.fontFamily, 'Arial');
  assert.deepEqual(resolved.fontFamilyList, ['Arial', 'sans-serif']);
  assert.equal(resolved.fontFamilyCss, 'Arial, sans-serif');
  assert.equal(normalizeStyle(record).fontFamilyCss, null, 'without side tables the handle stays unresolved');
});

test('normalizeBoxExtras normalizes defaults, clones nested fields and rejects malformed records', () => {
  assert.equal(normalizeBoxExtras(null), null);
  assert.equal(normalizeBoxExtras(42), null);
  const raw = {
    objectFit: 'COVER',
    objectPosition: 'left top',
    clipPath: { type: 'polygon', points: [{ x: 0, y: 0 }] },
    filter: [{ type: 'blur', value: 2 }],
    backdropFilter: [{ type: 'blur', value: 3, color: { r: 0, g: 0, b: 0, a: 1 } }],
    fontVariantNumeric: ['tabular-nums', 7],
    animation: 'pulse 1s',
    transition: null,
  };
  const extras = normalizeBoxExtras(raw);
  assert.equal(extras.objectFit, 'cover');
  assert.equal(extras.objectPosition, 'left top');
  assert.deepEqual(extras.fontVariantNumeric, ['tabular-nums']);
  assert.equal(extras.animation, 'pulse 1s');
  assert.equal(extras.transition, null);
  assert.notEqual(extras.clipPath, raw.clipPath, 'structured clip-path is cloned');
  assert.notEqual(extras.filter, raw.filter, 'filter chain is cloned');
  assert.notEqual(extras.backdropFilter[0].color, raw.backdropFilter[0].color, 'nested color is cloned');
  const bad = normalizeBoxExtras({ objectFit: 'potato', filter: 'blur(2px)', backdropFilter: 7 });
  assert.equal(bad.objectFit, null);
  assert.deepEqual(bad.filter, []);
  assert.deepEqual(bad.backdropFilter, []);
});

test('backdropBlurFromFilterChain derives single blur radii and root-sum-square chains', () => {
  assert.equal(backdropBlurFromFilterChain([{ type: 'blur', value: 8 }]), 8);
  assert.equal(backdropBlurFromFilterChain([{ type: 'blur', value: 3 }, { type: 'blur', value: 4 }]), 5);
  assert.equal(backdropBlurFromFilterChain([
    { type: 'drop-shadow', offsetX: 0, offsetY: 2, blur: 9, color: { r: 0, g: 0, b: 0, a: 1 } },
    { type: 'blur', value: 2 },
    { type: 'brightness', value: 1.2 },
  ]), 2);
  assert.equal(backdropBlurFromFilterChain([{ type: 'grayscale', value: 1 }]), 0);
  assert.equal(backdropBlurFromFilterChain([]), 0);
  assert.equal(backdropBlurFromFilterChain(null), 0);
  assert.equal(backdropBlurFromFilterChain([{ type: 'blur', value: -4 }]), 0);
});

test('normalizeStyle merges extras with explicit field precedence and derives backdropBlur from backdropFilter', () => {
  const extras = {
    objectFit: 'cover',
    objectPosition: 'left top',
    clipPath: { type: 'inset', top: { type: 'length', value: 4, unit: 'px' } },
    filter: [{ type: 'brightness', value: 1.5 }],
    backdropFilter: [{ type: 'blur', value: 4 }, { type: 'blur', value: 3 }],
    fontVariantNumeric: ['ordinal'],
    animation: 'a 1s',
    transition: 'opacity 1s',
  };
  const explicit = normalizeStyle({ objectFit: 'none', objectPosition: '10% 20%', backdropBlur: 9 }, null, extras);
  assert.equal(explicit.objectFit, 'none', 'explicit valid object-fit wins over extras');
  assert.equal(explicit.objectPosition, '10% 20%');
  assert.equal(explicit.backdropBlur, 5, 'non-empty extras backdropFilter blur chain overrides raw backdropBlur');
  assert.equal(explicit.clipPath.type, 'inset');
  assert.deepEqual(explicit.filter, [{ type: 'brightness', value: 1.5 }]);
  assert.equal(explicit.backdropFilter.length, 2);
  assert.deepEqual(explicit.fontVariantNumeric, ['ordinal']);
  assert.equal(explicit.animation, 'a 1s');
  assert.equal(explicit.transition, 'opacity 1s');

  const invalid = normalizeStyle({ objectFit: 'potato', backdropBlur: 6 }, null, { ...extras, backdropFilter: [] });
  assert.equal(invalid.objectFit, 'cover', 'invalid explicit fit falls back to extras fit');
  assert.equal(invalid.objectPosition, 'left top');
  assert.equal(invalid.backdropBlur, 6, 'empty extras backdropFilter keeps the explicit blur');
  assert.equal(normalizeStyle({}).backdropBlur, 0);
  assert.deepEqual(normalizeStyle({}).filter, []);
  assert.equal(normalizeStyle({}).clipPath, null);
});

test('real resolver IMG object-fit/object-position extras drive M544 contain geometry in buildRenderPlan', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: 'img',
    declarations: { objectFit: 'contain', objectPosition: 'left top' },
  }]);
  const img = makeEl('img', { nodeId: 7, attributes: { [IMG_SRC]: IMG_SRC, src: IMG_SRC } });
  const resolved = resolveWith(resolver, [img]);
  const plan = buildRenderPlan({
    root: img,
    styleOf: resolved.styleOf,
    layoutOf: () => ({ x: 10, y: 10, width: 100, height: 100 }),
    resourceMap: { [IMG_SRC]: IMG_RESOURCE },
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  const item = plan.items.find((entry) => entry.role === 'image');
  assert.ok(item, 'image item emitted');
  assert.equal(item.objectFit, 'contain');
  assert.equal(item.objectPosition, 'left top');
  assert.deepEqual(item.rect, [10, 10, 100, 25]);
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
  assert.deepEqual(item.contentRect, [10, 10, 100, 100]);
  assert.deepEqual(plan.images[0].rect, [10, 10, 100, 25]);
  assert.equal(plan.images[0].objectFit, 'contain');
});

test('real resolver IMG cover + right-bottom position crops and remaps the M544 UV window', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.pic',
    declarations: { objectFit: 'cover', objectPosition: 'right bottom' },
  }]);
  const img = makeEl('img', { nodeId: 8, className: 'pic', attributes: { src: IMG_SRC } });
  const resolved = resolveWith(resolver, [img]);
  const plan = buildRenderPlan({
    root: img,
    styleOf: resolved.styleOf,
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    resourceMap: { [IMG_SRC]: IMG_RESOURCE },
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  const item = plan.items.find((entry) => entry.role === 'image');
  assert.equal(item.objectFit, 'cover');
  assert.deepEqual(item.rect, [0, 0, 100, 100]);
  assert.deepEqual(item.uvRect, [0.75, 0, 1, 1]);
});

test('real resolver IMG with clip-path only keeps legacy geometry and structured clipPath metadata', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.clipped',
    declarations: { clipPath: 'polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)' },
  }]);
  const img = makeEl('img', { nodeId: 9, className: 'clipped', attributes: { src: IMG_SRC } });
  const resolved = resolveWith(resolver, [img]);
  const extras = resolved.extrasOf(img);
  assert.equal(extras.objectFit, 'fill', 'resolver record carries the default object-fit fill');
  const plan = buildRenderPlan({
    root: img,
    styleOf: resolved.styleOf,
    layoutOf: () => ({ x: 4, y: 6, width: 80, height: 80 }),
    resourceMap: { [IMG_SRC]: IMG_RESOURCE },
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  const item = plan.items.find((entry) => entry.role === 'image');
  assert.equal('objectFit' in item, false, 'default-only extras object-fit fill must not activate M544 geometry');
  assert.equal(item.objectFit, undefined);
  assert.deepEqual(item.rect, [4, 6, 80, 80], 'legacy full border-box quad preserved');
  assert.equal('contentRect' in item, false);
  assert.equal('objectPosition' in item, false);
  assert.equal(item.clipRect, null, 'legacy IMG clip stays ancestor-only');
  assert.equal(item.clipPath.type, 'polygon');
  assert.equal(item.clipPath.points.length, 4);
  assert.equal(item.clipPath.fillRule, 'nonzero');
  const normalized = normalizeStyle(resolved.styleOf(img), resolved.sideTables, resolved.extrasOf(img));
  assert.equal(normalized.objectFit, null, 'default fill is not adopted into normalized style');
  assert.equal(normalized.clipPath.type, 'polygon');
});

test('real resolver backdropFilter blur chain drives backdropBlur and BACKDROP_BLUR items', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.glass',
    declarations: { backgroundColor: '#102030', backdropFilter: 'blur(3px) blur(4px)' },
  }]);
  const box = makeEl('div', { nodeId: 12, className: 'glass' });
  const resolved = resolveWith(resolver, [box]);
  const record = resolved.styleOf(box);
  const normalized = normalizeStyle(record, resolved.sideTables, resolved.extrasOf(box));
  assert.equal(normalized.backdropBlur, 5, 'blur(3px) blur(4px) composes to 5 via root sum of squares');
  assert.deepEqual(normalized.backdropFilter, [{ type: 'blur', value: 3 }, { type: 'blur', value: 4 }]);
  const plan = buildRenderPlan({
    root: box,
    styleOf: resolved.styleOf,
    layoutOf: () => ({ x: 0, y: 0, width: 60, height: 40 }),
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  assert.deepEqual(plan.items.map((entry) => [entry.kind, entry.role]), [
    [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur'],
    [RENDER_KIND.BOX, 'background'],
  ]);
  const backdropItem = plan.items[0];
  assert.equal(backdropItem.blur, 5);
  assert.equal(backdropItem.backdropBlur, 5);
  assert.deepEqual(backdropItem.extra, [5, 0, 0, 0]);
  assert.equal(backdropItem.backdropFilter.length, 2);
  assert.equal(plan.backdropBlurs.length, 1);
  assert.equal(plan.backdropBlurs[0].blur, 5);
  assert.equal(plan.backdropBlurs[0].itemIndex, 0);
  assert.equal(plan.items[plan.backdropBlurs[0].itemIndex].kind, RENDER_KIND.BACKDROP_BLUR, 'mirror itemIndex points at the BACKDROP_BLUR item');
  assert.deepEqual(plan.items[1].backdropFilter, [{ type: 'blur', value: 3 }, { type: 'blur', value: 4 }], 'element background still carries the parsed chain metadata');
});

test('real resolver backdropFilter without blur derives zero blur and keeps item metadata only', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.tint',
    declarations: { backgroundColor: '#223344', backdropFilter: 'grayscale(1)' },
  }]);
  const box = makeEl('div', { nodeId: 13, className: 'tint' });
  const resolved = resolveWith(resolver, [box]);
  const plan = buildRenderPlan({
    root: box,
    styleOf: resolved.styleOf,
    layoutOf: () => ({ x: 0, y: 0, width: 60, height: 40 }),
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].kind, RENDER_KIND.BOX);
  assert.deepEqual(plan.items[0].backdropFilter, [{ type: 'grayscale', value: 1 }]);
  assert.equal('backdropBlur' in plan.items[0], false);
  assert.deepEqual(plan.backdropBlurs, []);
});

test('real resolver clipPath, filter chain and fontVariantNumeric populate normalized style and item fields', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.deco',
    declarations: {
      backgroundColor: '#ffffff',
      clipPath: 'inset(10% 5%)',
      filter: 'blur(2px) brightness(1.1)',
      fontVariantNumeric: 'tabular-nums lining-nums',
    },
  }]);
  const box = makeEl('div', { nodeId: 14, className: 'deco' });
  const resolved = resolveWith(resolver, [box]);
  const normalized = normalizeStyle(resolved.styleOf(box), resolved.sideTables, resolved.extrasOf(box));
  assert.equal(normalized.clipPath.type, 'inset');
  assert.deepEqual(normalized.filter, [{ type: 'blur', value: 2 }, { type: 'brightness', value: 1.1 }]);
  assert.deepEqual(normalized.fontVariantNumeric, ['tabular-nums', 'lining-nums']);
  const plan = buildRenderPlan({
    root: box,
    styleOf: resolved.styleOf,
    layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  const item = plan.items[0];
  assert.equal(item.clipPath.type, 'inset');
  assert.deepEqual(item.filter, [{ type: 'blur', value: 2 }, { type: 'brightness', value: 1.1 }]);
  assert.deepEqual(item.fontVariantNumeric, ['tabular-nums', 'lining-nums']);
  assert.equal('clipRect' in item, true, 'scissor clipRect stays distinct from structured clipPath');
  assert.notEqual(item.clipPath, resolved.extrasOf(box).clipPath, 'item clipPath is cloned metadata');
});

test('extras absent leaves normalized defaults and emitted item shapes untouched', () => {
  const box = makeEl('div', { nodeId: 15 });
  const plan = buildRenderPlan({
    root: box,
    styleOf: () => ({ bgColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 20, height: 20 }),
    viewport: VP,
  });
  const item = plan.items[0];
  for (const key of ['clipPath', 'filter', 'backdropFilter', 'fontVariantNumeric', 'objectFit', 'objectPosition']) {
    assert.equal(Object.prototype.hasOwnProperty.call(item, key), false, `absent extras must not add item.${key}`);
  }
  const normalized = normalizeStyle({ bgColor: [1, 0, 0, 1] });
  assert.equal(normalized.clipPath, null);
  assert.deepEqual(normalized.filter, []);
  assert.deepEqual(normalized.backdropFilter, []);
  assert.equal(normalized.fontVariantNumeric, null);
  assert.equal(normalized.animation, null);
  assert.equal(normalized.transition, null);
  assert.equal(normalized.objectFit, null);
});

test('boxExtrasOf is consulted at most once per node per plan and throwing providers fail safe to null', () => {
  const childA = makeEl('div', { nodeId: 21 });
  const childB = makeEl('div', { nodeId: 22 });
  const root = makeEl('div', { nodeId: 20, children: [childA, childB] });
  const calls = new Map();
  const extras = {
    objectFit: 'cover',
    objectPosition: 'left top',
    clipPath: null,
    filter: [],
    backdropFilter: [],
    fontVariantNumeric: ['normal'],
    animation: null,
    transition: null,
  };
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => (node === childA ? { objectFit: 'contain', bgColor: [1, 0, 0, 1] } : { bgColor: [0, 1, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 30, height: 30 }),
    boxExtrasOf: (node) => {
      calls.set(node, (calls.get(node) || 0) + 1);
      return extras;
    },
    viewport: VP,
  });
  assert.equal(calls.get(root), 1);
  assert.equal(calls.get(childA), 1);
  assert.equal(calls.get(childB), 1);
  const firstItem = plan.items.find((entry) => entry.nodeId === 21);
  assert.equal('objectFit' in firstItem, false, 'non-IMG elements do not carry object-fit item fields');
  assert.equal(
    plan.items.some((entry) => entry.nodeId === 22 && Object.prototype.hasOwnProperty.call(entry, 'fontVariantNumeric')),
    false,
    'default-only fontVariantNumeric [normal] is omitted from emitted items',
  );
  for (const entry of plan.items) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(entry, 'fontVariantNumeric'),
      false,
      `default [normal] must not be attached to item ${entry.kind}/${entry.role}`,
    );
  }
  assert.equal(normalizeStyle({}, null, extras).fontVariantNumeric, null, 'default [normal] normalizes to null');

  const fallback = buildRenderPlan({
    root: childA,
    styleOf: () => ({ objectFit: 'contain', bgColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 30, height: 30 }),
    boxExtrasOf: () => { throw new Error('extras boom'); },
    viewport: VP,
  });
  assert.equal(fallback.items.length, 1);
  assert.equal(fallback.items[0].kind, RENDER_KIND.BOX);
  assert.equal('clipPath' in fallback.items[0], false, 'a failing provider behaves like absent extras');
  assert.equal('objectFit' in fallback.items[0], false);
});

test('runtime consumes real resolver getBoxExtras automatically with per-frame caching for IMG fit and backdrop blur', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.pic', declarations: { objectFit: 'cover', objectPosition: 'right bottom' } },
    { selector: '.glass', declarations: { backgroundColor: '#112233', backdropFilter: 'blur(2px) blur(3px)' } },
  ]);
  const img = makeEl('img', { nodeId: 32, className: 'pic', attributes: { src: IMG_SRC } });
  const glass = makeEl('div', { nodeId: 33, className: 'glass' });
  const root = makeEl('div', { nodeId: 31, children: [img, glass] });
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200 }],
    [img, { x: 0, y: 0, w: 100, h: 100 }],
    [glass, { x: 0, y: 110, w: 60, h: 40 }],
  ]);
  const originalGet = resolver.getBoxExtras.bind(resolver);
  const calls = new Map();
  resolver.getBoxExtras = (node, pseudo) => {
    calls.set(node, (calls.get(node) || 0) + 1);
    return originalGet(node, pseudo);
  };
  const frames = [];
  const order = [];
  const snapshots = [];
  const runtime = createAirRuntime({
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    resourceMap: { [IMG_SRC]: IMG_RESOURCE },
    renderer: {
      drawPlan(input) {
        frames.push(input);
        order.push(`draw:${input.count}`);
        return { instanceCount: input.count, drawCalls: input.count > 0 ? 1 : 0, textureUploads: 0 };
      },
    },
    composite: {
      snapshot(ctx) {
        snapshots.push(ctx);
        order.push('snapshot');
        return {
          ok: true,
          present() {
            order.push('present');
            return { ok: true };
          },
        };
      },
      composite(ctx) { order.push('composite'); return { ok: true }; },
    },
    viewport: VP,
  });
  runtime.init({ root });
  const first = runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  assert.equal(calls.get(root), 1);
  assert.equal(calls.get(img), 1);
  assert.equal(calls.get(glass), 1, 'resolver-extras provider is called once per node per frame');
  assert.equal(frames.length, 2, 'pre-draw segmented frame draws the IMG below segment, then the glass own segment');
  assert.equal(frames[0].count, 1, 'first segment draws only the IMG below the backdrop');
  assert.equal(frames[1].count, 2, 'second cumulative segment adds the glass own background');
  assert.equal(frames[0].items[0].role, 'image');
  assert.equal(frames[1].items[1].role, 'background');
  assert.equal(frames[1].items[1].nodeId, 33);
  const imageItem = frames[0].items.find((entry) => entry.role === 'image');
  assert.equal(imageItem.objectFit, 'cover');
  assert.equal(imageItem.objectPosition, 'right bottom');
  assert.deepEqual(imageItem.uvRect, [0.75, 0, 1, 1], 'resolver extras drive M544 IMG cover/position geometry');
  assert.equal(frames[0].backdropBlurs.length, 1);
  assert.ok(Math.abs(frames[0].backdropBlurs[0].blur - Math.sqrt(13)) < 1e-9, 'blur(2px) blur(3px) derives sqrt(13)');
  assert.deepEqual(order, ['draw:1', 'snapshot', 'present', 'draw:2'], 'snapshot/present run after the below IMG draw and before the glass own background draw');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].phase, 'pre-draw-snapshot');
  assert.equal(snapshots[0].backdropHover, 'pre-draw');
  assert.deepEqual(snapshots[0].backdropItems.map((b) => b.item.nodeId), [33]);
  assert.deepEqual(snapshots[0].backdropItems.map((b) => b.itemIndex), [1]);

  const marked = runtime.markRenderOnlyDirty('extras-cache');
  assert.equal(marked.accepted, true);
  const second = runtime.renderFrame(32);
  assert.equal(second.rendered, true, second.error || 'second frame failed');
  assert.equal(second.renderOnly, true);
  assert.equal(calls.get(root), 2, 'per-frame cache resets each frame');
  assert.equal(calls.get(img), 2);
  assert.equal(calls.get(glass), 2);
  assert.equal(frames.length, 4, 'render-only rebuild also segments below/own draws');
  assert.deepEqual(order, ['draw:1', 'snapshot', 'present', 'draw:2', 'draw:1', 'snapshot', 'present', 'draw:2']);
  assert.equal(snapshots.length, 2, 'pre-draw snapshot runs on every segmented frame');
});

test('runtime keeps legacy behavior without getBoxExtras and merges function side tables once per frame', () => {
  const root = makeEl('div', { nodeId: 41 });
  const child = makeEl('div', { nodeId: 42 });
  appendNode(root, child);
  const gradient = { type: 'linear', angle: 90, stops: [{ color: '#ff0000', position: 0 }, { color: '#0000ff', position: 1 }] };
  const styles = new Map([
    [root, { gradientRef: 0 }],
    [child, { bgColor: [0, 1, 0, 1] }],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 100, h: 60 }],
    [child, { x: 0, y: 0, w: 20, h: 20 }],
  ]);
  let baseCalls = 0;
  let getCalls = 0;
  const frames = [];
  const runtime = createAirRuntime({
    styleResolver: {
      resolveTree: () => ({ styles, sideTables: { images: [], shadows: [], transforms: [], fontFamilies: [] } }),
      styleOf: (node) => styles.get(node) || null,
    },
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    sideTables: () => {
      baseCalls += 1;
      return { gradients: [gradient] };
    },
    getSideTables: () => {
      getCalls += 1;
      return { fontFamilies: ['LatinFace'] };
    },
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: VP,
  });
  runtime.init({ root });
  const first = runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  assert.equal(baseCalls, 1, 'base side-table function evaluated once per frame');
  assert.equal(getCalls, 1, 'getSideTables evaluated once per frame');
  assert.equal(frames[0].items[0].kind, RENDER_KIND.LINEAR_GRAD, 'merged side table drives gradient emission');
  assert.equal(frames[0].items[1].kind, RENDER_KIND.BOX);
  const childItem = frames[0].items.find((entry) => entry.nodeId === 42);
  for (const key of ['clipPath', 'filter', 'backdropFilter', 'fontVariantNumeric', 'objectFit']) {
    assert.equal(Object.prototype.hasOwnProperty.call(childItem, key), false, 'no extras provider keeps legacy item fields');
  }
  runtime.markRenderOnlyDirty('tables');
  const second = runtime.renderFrame(32);
  assert.equal(second.rendered, true, second.error || 'second frame failed');
  assert.equal(baseCalls, 2, 'per-frame side-table cache resets on the next frame');
  assert.equal(getCalls, 2);
});

test('runtime layout descriptor preserves full CSS family list from real resolver style records', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.label', declarations: { fontFamily: '"LatinFace", "CjkFace", sans-serif', fontSize: '20px' } }]);
  const textNode = { nodeType: 3, nodeId: 52, textContent: 'Hi', parentNode: null, childNodes: [] };
  const label = makeEl('div', { nodeId: 51, className: 'label', children: [textNode] });
  const root = makeEl('div', { nodeId: 50, children: [label] });
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 200, h: 80 }],
    [label, { x: 0, y: 0, w: 200, h: 40 }],
    [textNode, { x: 0, y: 0, w: 120, h: 24 }],
  ]);
  const layoutCalls = [];
  const runtime = createAirRuntime({
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    fontEngine: {
      layoutText(options) {
        layoutCalls.push(options);
        const advance = options.font.sizePx * 0.5;
        return {
          visualText: options.text,
          rect: { width: options.text.length * advance, height: options.lineHeightPx },
          lines: [{
            x: 0,
            y: 0,
            width: options.text.length * advance,
            height: options.lineHeightPx,
            baselineY: 18,
            glyphs: [...options.text].map((char, index) => ({
              codePoint: char.codePointAt(0),
              char,
              x: index * advance,
              advancePx: advance,
            })),
          }],
        };
      },
      atlas: {
        getGlyph: () => null,
      },
      emitGlyphQuads: () => [],
    },
    viewport: VP,
  });
  runtime.init({ root });
  // No atlas glyphs: the frame fails closed at build, but layoutText still receives the full family list.
  runtime.renderFrame(16);
  assert.equal(layoutCalls.length, 1);
  assert.equal(layoutCalls[0].font.family, 'LatinFace, CjkFace, sans-serif');
  assert.deepEqual(layoutCalls[0].font.familyList, ['LatinFace', 'CjkFace', 'sans-serif']);
  assert.equal(layoutCalls[0].font.sizePx, 20);
});
