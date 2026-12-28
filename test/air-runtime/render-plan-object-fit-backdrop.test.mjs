import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  createStyleRecord,
  writeStyleF32,
  STYLE_U32,
} from '../../src/air-contracts/index.mjs';
import {
  OBJECT_FIT,
  buildRenderPlan,
  packRenderPlan,
  normalizeStyle,
  resolveObjectFitGeometry,
} from '../../src/air-runtime/render-plan.mjs';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) close(actual[i], expected[i], eps, `index ${i}: ${actual[i]} ~= ${expected[i]}`);
}

function fieldOffset(name) {
  const attrib = INSTANCE_ATTRIBS.find((a) => a.name === name);
  assert.ok(attrib, `missing attrib ${name}`);
  return attrib.offsetFloats;
}

function slotOf(buffer, index, name) {
  const base = index * INSTANCE_STRIDE_FLOATS + fieldOffset(name);
  return Array.from(buffer.slice(base, base + 4));
}

const IMG_SRC = 'pic.png';

function makeImgPlan({ style = {}, resource = { page: 2, naturalWidth: 400, naturalHeight: 100 }, rect = { x: 10, y: 10, width: 100, height: 100 }, nodeExtra = {}, viewport = { width: 400, height: 400 } } = {}) {
  const img = { nodeId: 5, tagName: 'IMG', attributes: new Map([['src', IMG_SRC]]), childNodes: [], ...nodeExtra };
  const plan = buildRenderPlan({
    root: img,
    styleOf: () => style,
    layoutOf: () => rect,
    resourceMap: resource === null ? null : { [IMG_SRC]: resource },
    viewport,
  });
  return { img, plan, item: plan.items.find((i) => i.role === 'image') };
}

test('object-fit fill stretches the full image over the content box', () => {
  const { plan, item } = makeImgPlan({ style: { objectFit: 'fill' } });
  assert.ok(item);
  assert.deepEqual(item.rect, [10, 10, 100, 100]);
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
  assert.equal(item.objectFit, 'fill');
  assert.deepEqual(item.contentRect, [10, 10, 100, 100]);
  assert.equal(plan.images.length, 1);
  assert.deepEqual(plan.images[0].rect, [10, 10, 100, 100]);
  assert.equal(plan.images[0].objectFit, 'fill');
});

test('object-fit contain letterboxes the whole image without cropping', () => {
  const { item } = makeImgPlan({ style: { objectFit: 'contain' } });
  assert.deepEqual(item.rect, [10, 47.5, 100, 25]);
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
});

test('object-fit cover crops the overflow and narrows the UV window', () => {
  const { item } = makeImgPlan({ style: { objectFit: 'cover' } });
  assert.deepEqual(item.rect, [10, 10, 100, 100]);
  closeArray(item.uvRect, [0.375, 0, 0.625, 1]);
});

test('object-fit none keeps the natural size and crops symmetrically at 50%', () => {
  const { item } = makeImgPlan({ style: { objectFit: 'none' } });
  assert.deepEqual(item.rect, [10, 10, 100, 100]);
  closeArray(item.uvRect, [0.375, 0, 0.625, 1]);
});

test('object-fit none in a larger box centers at natural size with full UV', () => {
  const { item } = makeImgPlan({
    style: { objectFit: 'none' },
    rect: { x: 0, y: 0, width: 800, height: 400 },
  });
  assert.deepEqual(item.rect, [200, 150, 400, 100]);
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
});

test('object-fit scale-down shrinks like contain but never upscales past natural size', () => {
  const small = makeImgPlan({ style: { objectFit: 'scale-down' } }).item;
  assert.deepEqual(small.rect, [10, 47.5, 100, 25]);
  const large = makeImgPlan({
    style: { objectFit: 'scale-down' },
    rect: { x: 0, y: 0, width: 800, height: 400 },
  }).item;
  assert.deepEqual(large.rect, [200, 150, 400, 100], 'scale-down stays at natural size inside a larger box');
  assert.deepEqual(large.uvRect, [0, 0, 1, 1]);
});

test('object-fit names are case-insensitive and normalized into OBJECT_FIT', () => {
  assert.equal(makeImgPlan({ style: { objectFit: 'COVER' } }).item.objectFit, OBJECT_FIT.COVER);
  assert.equal(makeImgPlan({ style: { objectFit: ' Scale-Down ' } }).item.objectFit, OBJECT_FIT.SCALE_DOWN);
  assert.equal(normalizeStyle({ objectFit: 'contain' }).objectFit, 'contain');
  assert.equal(normalizeStyle({ objectFit: 'bogus' }).objectFit, null);
  assert.equal(normalizeStyle({}).objectFit, null);
});

test('object-position keywords select which slice cover shows', () => {
  const left = makeImgPlan({ style: { objectFit: 'cover', objectPosition: 'left top' } }).item;
  closeArray(left.uvRect, [0, 0, 0.25, 1]);
  assert.deepEqual(left.rect, [10, 10, 100, 100]);
  const right = makeImgPlan({ style: { objectFit: 'cover', objectPosition: 'right bottom' } }).item;
  closeArray(right.uvRect, [0.75, 0, 1, 1]);
  const reversed = makeImgPlan({ style: { objectFit: 'cover', objectPosition: 'top left' } }).item;
  closeArray(reversed.uvRect, [0, 0, 0.25, 1], 1e-6, 'keyword order does not matter');
});

test('object-position percentages resolve against the free space', () => {
  const bottom = makeImgPlan({ style: { objectFit: 'contain', objectPosition: '0% 100%' } }).item;
  assert.deepEqual(bottom.rect, [10, 85, 100, 25]);
  const quarter = makeImgPlan({ style: { objectFit: 'cover', objectPosition: '25% 50%' } }).item;
  closeArray(quarter.uvRect, [0.1875, 0, 0.4375, 1]);
  const center = makeImgPlan({ style: { objectFit: 'cover', objectPosition: 'center' } }).item;
  closeArray(center.uvRect, [0.375, 0, 0.625, 1]);
});

test('object-position px lengths offset from the content-box origin', () => {
  const { item } = makeImgPlan({ style: { objectFit: 'contain', objectPosition: '10px 20px' } });
  assert.deepEqual(item.rect, [20, 30, 90, 25]);
  closeArray(item.uvRect, [0, 0, 0.9, 1], 1e-6, 'the part pushed past the content edge is cropped out of the UV');
  assert.deepEqual(item.clipRect, [10, 10, 100, 100], 'fit geometry is clipped to the content box');
});

test('object-position accepts array and object literal forms', () => {
  const arr = makeImgPlan({ style: { objectFit: 'contain', objectPosition: ['0%', '100%'] } }).item;
  assert.deepEqual(arr.rect, [10, 85, 100, 25]);
  const obj = makeImgPlan({ style: { objectFit: 'contain', objectPosition: { x: '10px', y: '20px' } } }).item;
  assert.deepEqual(obj.rect, [20, 30, 90, 25]);
  const partial = makeImgPlan({ style: { objectFit: 'contain', objectPosition: ['left'] } }).item;
  assert.deepEqual(partial.rect, [10, 47.5, 100, 25], 'missing axis falls back to centered');
});

test('object-position center pairs with an explicit axis keyword in either order', () => {
  const none = (objectPosition) => makeImgPlan({
    style: { objectFit: 'none', objectPosition },
    resource: { page: 2, naturalWidth: 400, naturalHeight: 200 },
  }).item;
  closeArray(none('center left').uvRect, [0, 0.25, 0.25, 0.75]);
  closeArray(none('left center').uvRect, [0, 0.25, 0.25, 0.75], 1e-6, 'center left and left center are the same CSS value');
  closeArray(none('center right').uvRect, [0.75, 0.25, 1, 0.75]);
  closeArray(none('right center').uvRect, [0.75, 0.25, 1, 0.75]);
  closeArray(none('center bottom').uvRect, [0.375, 0.5, 0.625, 1]);
  closeArray(none('bottom center').uvRect, [0.375, 0.5, 0.625, 1]);
  closeArray(none('center top').uvRect, [0.375, 0, 0.625, 0.5]);
  closeArray(none(['center', 'left']).uvRect, [0, 0.25, 0.25, 0.75], 1e-6, 'array form follows the same two-value grammar');
});

test('object-position two-value length/percentage form is positional', () => {
  const contain = (objectPosition) => makeImgPlan({ style: { objectFit: 'contain', objectPosition } }).item;
  // `<lp> top`: the length names X and `top` names Y (positional branch of the grammar).
  assert.deepEqual(contain('40px top').rect, [50, 10, 60, 25]);
  closeArray(contain('40px top').uvRect, [0, 0, 0.6, 1]);
  // `right <lp>`: the keyword names X (right edge flush) and the length names Y.
  assert.deepEqual(contain('right 40%').rect, [10, 40, 100, 25]);
  closeArray(contain('right 40%').uvRect, [0, 0, 1, 1]);
  // `center <lp>`: the length names Y with X centered (WPT object-position-valid).
  assert.deepEqual(contain('center 50px').rect, [10, 60, 100, 25]);
  closeArray(contain('center 50px').uvRect, [0, 0, 1, 1]);
});

test('object-position four-value forms are edge keyword offset groups', () => {
  const none = (objectPosition) => makeImgPlan({
    style: { objectFit: 'none', objectPosition },
    resource: { page: 2, naturalWidth: 400, naturalHeight: 200 },
  }).item;
  const offsets = none('left 10px top 20px');
  assert.deepEqual(offsets.rect, [20, 30, 90, 80]);
  closeArray(offsets.uvRect, [0, 0, 0.225, 0.4]);
  closeArray(none('right 10px bottom 20px').uvRect, [0.775, 0.6, 1, 1]);
  closeArray(none('right 10% bottom 5%').uvRect, [0.675, 0.475, 0.925, 0.975], 1e-6, 'percentage offsets resolve against the free space');
  // Group order is free: `bottom 10% right 20%` is the same value as `right 20% bottom 10%` (WPT).
  closeArray(none('bottom 10% right 20%').uvRect, [0.6, 0.45, 0.85, 0.95]);
  closeArray(none('right 20% bottom 10%').uvRect, [0.6, 0.45, 0.85, 0.95]);
  closeArray(none('right 30% top 60px').uvRect, [0.525, 0, 0.775, 0.2], 1e-6, 'WPT object-position-valid example');
});

test('object-position duplicated or wrong-axis tokens fall back to centered', () => {
  const none = (objectPosition) => makeImgPlan({
    style: { objectFit: 'none', objectPosition },
    resource: { page: 2, naturalWidth: 400, naturalHeight: 200 },
  }).item;
  const centered = [0.375, 0.25, 0.625, 0.75];
  closeArray(none('left right').uvRect, centered, 1e-6, 'two X keywords invalidate the value');
  closeArray(none('top bottom').uvRect, centered, 1e-6, 'two Y keywords invalidate the value');
  closeArray(none(['left', 'right']).uvRect, centered, 1e-6, 'array form with two X keywords invalidates the value');
  closeArray(none({ x: 'top', y: 'left' }).uvRect, centered, 1e-6, 'object form tokens must name their own axis');
  closeArray(none({ x: 'left', y: 'left' }).uvRect, centered, 1e-6, 'one wrong-axis token invalidates the whole object form');
});

test('object-position unknown or garbage tokens invalidate the whole value', () => {
  const none = (objectPosition) => makeImgPlan({
    style: { objectFit: 'none', objectPosition },
    resource: { page: 2, naturalWidth: 400, naturalHeight: 200 },
  }).item;
  const centered = [0.375, 0.25, 0.625, 0.75];
  // WPT css-values/position position-invalid values: any unrecognized token drops the
  // declaration instead of re-parsing the rest, so the initial 50% 50% applies.
  for (const position of [
    'left top garbage',
    'garbage left top',
    'left garbage top',
    'left 10px top 10px garbage',
    'left garbage 10px top 10px',
    'left 10px bogus',
    'garbage',
    'left top auto',
  ]) {
    closeArray(none(position).uvRect, centered, 1e-6, `'${position}' must fall back to centered`);
  }
  closeArray(none(['left', 'top', 'garbage']).uvRect, centered, 1e-6, 'array form with a garbage token invalidates the value');
  closeArray(none({ x: 'garbage', y: 'top' }).uvRect, centered, 1e-6, 'object form with a garbage token invalidates the value');
});

test('object-position invalid two and three value forms fall back to centered', () => {
  const none = (objectPosition) => makeImgPlan({
    style: { objectFit: 'none', objectPosition },
    resource: { page: 2, naturalWidth: 400, naturalHeight: 200 },
  }).item;
  const centered = [0.375, 0.25, 0.625, 0.75];
  // WPT css-images object-position-invalid: the positional two-value branch forbids a
  // length/percentage after a Y keyword (or before an X keyword), and `<position>` has no
  // three-value form (that is `<bg-position>` for background-position).
  for (const position of [
    'bottom 10%',
    'top 20px',
    '15px left',
    'bottom 10px',
    'left 4px top',
    'right 3% center',
    'center left 1px',
    'center top 2px',
    'right 10px top',
    'left top 20px',
    'bottom right 8%',
    '1px 2px 3px',
    'left 10px top',
    'left center top',
  ]) {
    closeArray(none(position).uvRect, centered, 1e-6, `'${position}' is outside the <position> grammar and must fall back to centered`);
  }
});

test('object-position valid WPT forms keep their spec offsets', () => {
  const geo = (position) => resolveObjectFitGeometry({
    fit: 'none',
    contentRect: { x: 0, y: 0, w: 100, h: 100 },
    natural: { width: 400, height: 200 },
    position,
  }).uvRect;
  // `bottom right` (keyword-only two-value, Y keyword first) equals `right bottom`.
  closeArray(geo('bottom right'), [0.75, 0.5, 1, 1]);
  closeArray(geo('right bottom'), [0.75, 0.5, 1, 1]);
  // `top center` equals `center top`.
  closeArray(geo('top center'), [0.375, 0, 0.625, 0.5]);
  // Negative length/percentage two-value form is valid (WPT); the image shifts right/down
  // out of the box, leaving the visible slice at the box's bottom-right corner.
  closeArray(geo('-20% -30px'), [0, 0.15, 0.1, 0.65]);
});

test('object-fit respects border widths: the content box is the reference rectangle', () => {
  const { item } = makeImgPlan({
    style: { objectFit: 'fill', borderWidth: [10, 10, 10, 10], borderColor: [0, 0, 0, 0] },
    rect: { x: 0, y: 0, width: 120, height: 120 },
  });
  assert.deepEqual(item.rect, [10, 10, 100, 100]);
  assert.deepEqual(item.contentRect, [10, 10, 100, 100]);
});

test('object-fit crops inside an atlas sub-rect and remaps the emitted UV into it', () => {
  const { item } = makeImgPlan({
    style: { objectFit: 'cover' },
    resource: { page: 2, uvRect: [0.25, 0.5, 0.75, 1], width: 400, height: 100 },
    rect: { x: 0, y: 0, width: 100, height: 100 },
  });
  assert.deepEqual(item.rect, [0, 0, 100, 100]);
  closeArray(item.uvRect, [0.4375, 0.5, 0.5625, 1]);
});

test('object-fit falls back to the legacy full-image quad when natural dimensions are unknown', () => {
  const { item, plan } = makeImgPlan({
    style: { objectFit: 'cover', objectPosition: 'left top' },
    resource: { page: 2 },
    rect: { x: 3, y: 4, width: 50, height: 40 },
  });
  assert.deepEqual(item.rect, [3, 4, 50, 40]);
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
  assert.equal('objectFit' in item, false);
  assert.equal('contentRect' in item, false);
  assert.equal('objectFit' in plan.images[0], false);
});

test('object-fit uses width/height and node naturalWidth/naturalHeight when natural* fields are absent', () => {
  const viaSize = makeImgPlan({
    style: { objectFit: 'contain' },
    resource: { page: 2, width: 400, height: 100 },
  }).item;
  assert.deepEqual(viaSize.rect, [10, 47.5, 100, 25]);
  const viaNode = makeImgPlan({
    style: { objectFit: 'contain' },
    resource: { page: 2 },
    nodeExtra: { naturalWidth: 400, naturalHeight: 100 },
  }).item;
  assert.deepEqual(viaNode.rect, [10, 47.5, 100, 25], 'IMG host naturalWidth/naturalHeight readback feeds the fit math');
});

test('no declared objectFit keeps legacy emission byte-identical even with known natural size', () => {
  const { item, plan } = makeImgPlan({ style: { objectPosition: 'left top' } });
  assert.deepEqual(item.rect, [10, 10, 100, 100]);
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
  assert.equal('objectFit' in item, false);
  assert.equal(item.clipRect, null);
  assert.equal(plan.images.length, 1);
  assert.deepEqual(plan.images[0].rect, [10, 10, 100, 100]);
});

test('resolveObjectFitGeometry is pure, exported, and fail-closed on unknown inputs', () => {
  const geo = resolveObjectFitGeometry({
    fit: 'cover',
    contentRect: { x: 0, y: 0, w: 100, h: 100 },
    natural: { width: 400, height: 100 },
  });
  assert.equal(geo.fit, 'cover');
  assert.deepEqual(geo.rect, { x: 0, y: 0, w: 100, h: 100 });
  assert.deepEqual(geo.concreteRect, { x: -150, y: 0, w: 400, h: 100 });
  closeArray(geo.uvRect, [0.375, 0, 0.625, 1]);
  assert.equal(resolveObjectFitGeometry({ fit: 'bogus', contentRect: { x: 0, y: 0, w: 100, h: 100 }, natural: { width: 400, height: 100 } }), null);
  assert.equal(resolveObjectFitGeometry({ fit: 'cover', contentRect: { x: 0, y: 0, w: 100, h: 100 }, natural: { width: 0, height: 100 } }), null);
  assert.equal(resolveObjectFitGeometry({ fit: 'cover', contentRect: null, natural: { width: 400, height: 100 } }), null);
  assert.equal(resolveObjectFitGeometry({}), null);
});

test('object-fit output is deterministic across repeated builds', () => {
  const a = makeImgPlan({ style: { objectFit: 'cover', objectPosition: '20% 80%' } }).plan;
  const b = makeImgPlan({ style: { objectFit: 'cover', objectPosition: '20% 80%' } }).plan;
  assert.deepEqual(a.items, b.items);
  assert.deepEqual(a.images, b.images);
});

test('packRenderPlan carries cropped object-fit UVs into aUVRect', () => {
  const { plan } = makeImgPlan({ style: { objectFit: 'cover' } });
  const packed = packRenderPlan(plan);
  closeArray(slotOf(packed.buffer, 0, 'aUVRect'), [0.375, 0, 0.625, 1], 1e-6);
  assert.deepEqual(slotOf(packed.buffer, 0, 'aPosSize'), [10, 10, 100, 100]);
  assert.deepEqual(slotOf(packed.buffer, 0, 'aParams'), [RENDER_KIND.TEXTURE_QUAD, 2, -1, 0]);
});

test('backdropBlur emits a BACKDROP_BLUR item BEFORE the element background/border and before descendants', () => {
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1], backdropBlur: 8, radius: 6, opacity: 0.5 }],
    [child, { bgColor: [0, 0, 1, 1] }],
  ]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 100 }],
    [child, { x: 10, y: 10, width: 20, height: 20 }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    viewport: { width: 200, height: 200 },
  });
  // M1474 (§4.2): backdrop-filter + opacity<1 is an isolation trigger, so the
  // element composites through a group FBO: [group-open, backdrop, bg, child, group-close]
  // with the 0.5 group opacity recorded once on the boundary and applied at
  // group composite — inner items stay at full alpha/opacity.
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.nodeId]), [
    [RENDER_KIND.LAYER_QUAD, 'group-open', 1],
    [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur', 1],
    [RENDER_KIND.BOX, 'background', 1],
    [RENDER_KIND.BOX, 'background', 2],
    [RENDER_KIND.LAYER_QUAD, 'group-close', 1],
  ]);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].nodeId, 1);
  assert.equal(plan.groups[0].opacity, 0.5);
  assert.equal(plan.groups[0].mixBlendMode, 'normal');
  assert.equal(plan.groups[0].isolated, true);
  assert.equal(plan.groups[0].itemStart, 1);
  assert.equal(plan.groups[0].itemEnd, 4);
  assert.equal(plan.items[0].opacity, 0.5, 'group-open carries the group opacity');
  assert.equal(plan.items[4].opacity, 0.5, 'group-close carries the group opacity');
  const item = plan.items[1];
  assert.deepEqual(item.rect, [0, 0, 100, 100]);
  assert.deepEqual(item.radius, [6, 6, 6, 6]);
  assert.deepEqual(item.color, [1, 1, 1, 1], 'backdrop item is not pre-multiplied by group opacity');
  assert.equal(item.opacity, 1);
  assert.deepEqual(item.extra, [8, 0, 0, 0]);
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
  assert.equal(item.backdropBlur, 8);
  assert.equal(item.blur, 8);
  assert.deepEqual(item.bounds, [0, 0, 100, 100]);
  assert.deepEqual(item.backdrop, { blur: 8, radius: [6, 6, 6, 6] });
  assert.equal(item.textureRef, null);
  assert.deepEqual(plan.boxes.map((b) => [b.role, b.itemIndex]), [['background', 2], ['background', 3]]);
  assert.equal(plan.backdropBlurs.length, 1);
  assert.deepEqual(plan.backdropBlurs[0], {
    nodeId: 1,
    itemIndex: 1,
    bounds: [0, 0, 100, 100],
    rect: [0, 0, 100, 100],
    radius: [6, 6, 6, 6],
    blur: 8,
    opacity: 1,
  });
});

test('backdropBlur follows the border box when the background is a border-only box', () => {
  const node = { nodeId: 3, tagName: 'DIV', childNodes: [] };
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ borderWidth: 2, borderColor: [0, 0, 0, 1], backdropBlur: 4 }),
    layoutOf: () => ({ x: 0, y: 0, width: 40, height: 40 }),
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role]), [
    [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur'],
    [RENDER_KIND.BOX, 'border'],
  ]);
  assert.deepEqual(plan.items[0].extra, [4, 0, 0, 0]);
  assert.equal(plan.backdropBlurs[0].itemIndex, 0);
});

test('backdropBlur zero or absent emits nothing and leaves the mirror empty', () => {
  const node = { nodeId: 3, tagName: 'DIV', childNodes: [] };
  const layoutOf = () => ({ x: 0, y: 0, width: 40, height: 40 });
  const zero = buildRenderPlan({
    root: node,
    styleOf: () => ({ bgColor: [1, 0, 0, 1], backdropBlur: 0 }),
    layoutOf,
    viewport: { width: 100, height: 100 },
  });
  assert.equal(zero.items.some((i) => i.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.deepEqual(zero.backdropBlurs, []);
  const absent = buildRenderPlan({
    root: node,
    styleOf: () => ({ bgColor: [1, 0, 0, 1] }),
    layoutOf,
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(absent.backdropBlurs, []);
});

test('backdropBlur composes with IMG object-fit: backdrop first, image after', () => {
  const { plan, item } = makeImgPlan({ style: { objectFit: 'contain', backdropBlur: 12, radius: 3 } });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role]), [
    [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur'],
    [RENDER_KIND.TEXTURE_QUAD, 'image'],
  ]);
  assert.deepEqual(item.rect, [10, 47.5, 100, 25]);
  const backdrop = plan.items[0];
  assert.deepEqual(backdrop.rect, [10, 10, 100, 100], 'backdrop covers the full element rect, not the fitted image rect');
  assert.deepEqual(backdrop.extra, [12, 0, 0, 0]);
  assert.equal(plan.backdropBlurs[0].itemIndex, 0);
  assert.equal(plan.images[0].itemIndex, 1, 'image mirror itemIndex follows the shifted emission slot');
});

test('backdropBlur paint order follows zIndex stacking across siblings', () => {
  const a = { nodeId: 10, tagName: 'DIV', childNodes: [] };
  const b = { nodeId: 11, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [a, b] };
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => {
      if (n === root) return {};
      if (n === a) return { bgColor: [1, 0, 0, 1], backdropBlur: 2, zIndex: 5 };
      return { bgColor: [0, 1, 0, 1], backdropBlur: 3, zIndex: -1 };
    },
    layoutOf: () => ({ x: 0, y: 0, width: 30, height: 30 }),
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.nodeId]), [
    [RENDER_KIND.BACKDROP_BLUR, 11],
    [RENDER_KIND.BOX, 11],
    [RENDER_KIND.BACKDROP_BLUR, 10],
    [RENDER_KIND.BOX, 10],
  ]);
  assert.deepEqual(plan.backdropBlurs.map((b) => [b.nodeId, b.blur, b.itemIndex]), [[11, 3, 0], [10, 2, 2]]);
});

test('backdropBlur reads from style contract records and groups opacity once with backdrop-filter isolation', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.BACKDROP_BLUR, 6);
  writeStyleF32(rec, STYLE_U32.OPACITY, 0.5);
  const node = { nodeId: 9, tagName: 'DIV', childNodes: [] };
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => rec,
    layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
    viewport: { width: 100, height: 100 },
  });
  // M1474 (§4.2): opacity<1 + backdrop-filter forms a group FBO; the group
  // opacity 0.5 lives on the boundary items, the backdrop item stays full alpha.
  assert.equal(plan.items.length, 3);
  assert.equal(plan.items[0].kind, RENDER_KIND.LAYER_QUAD);
  assert.equal(plan.items[0].role, 'group-open');
  assert.equal(plan.items[0].opacity, 0.5);
  assert.equal(plan.items[2].kind, RENDER_KIND.LAYER_QUAD);
  assert.equal(plan.items[2].role, 'group-close');
  assert.equal(plan.items[2].opacity, 0.5);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].nodeId, 9);
  assert.equal(plan.groups[0].opacity, 0.5);
  assert.equal(plan.groups[0].isolated, true);
  assert.equal(plan.items[1].kind, RENDER_KIND.BACKDROP_BLUR);
  assert.equal(plan.items[1].backdropBlur, 6);
  assert.equal(plan.items[1].opacity, 1);
  assert.deepEqual(plan.items[1].color, [1, 1, 1, 1]);
  assert.equal(normalizeStyle(rec).backdropBlur, 6);
  assert.equal(normalizeStyle({ backdropBlur: 7 }).backdropBlur, 7);
  assert.equal(normalizeStyle({ backdropBlur: -3 }).backdropBlur, 0);
});

test('packRenderPlan encodes BACKDROP_BLUR params and aExtra blur slot', () => {
  const node = { nodeId: 3, tagName: 'DIV', childNodes: [] };
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ bgColor: [1, 1, 1, 1], backdropBlur: 9, radius: 2 }),
    layoutOf: () => ({ x: 1, y: 2, width: 30, height: 20 }),
    viewport: { width: 100, height: 100 },
  });
  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, 2);
  assert.deepEqual(slotOf(packed.buffer, 0, 'aParams'), [RENDER_KIND.BACKDROP_BLUR, 0, -1, 0]);
  assert.deepEqual(slotOf(packed.buffer, 0, 'aExtra'), [9, 0, 0, 0]);
  assert.deepEqual(slotOf(packed.buffer, 0, 'aPosSize'), [1, 2, 30, 20]);
  assert.deepEqual(slotOf(packed.buffer, 0, 'aRadius'), [2, 2, 2, 2]);
  assert.deepEqual(slotOf(packed.buffer, 0, 'aUVRect'), [0, 0, 1, 1]);
  assert.deepEqual(slotOf(packed.buffer, 1, 'aParams'), [RENDER_KIND.BOX, 0, -1, 0], 'element background packs after the backdrop item');
});

test('backdropBlur is culled outside ancestor clips and suppressed under visibility hidden', () => {
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  const clipped = buildRenderPlan({
    root,
    styleOf: (n) => (n === root
      ? { overflowX: 'hidden', overflowY: 'hidden' }
      : { bgColor: [1, 0, 0, 1], backdropBlur: 5 }),
    layoutOf: (n) => (n === root ? { x: 0, y: 0, width: 40, height: 40 } : { x: 500, y: 500, width: 20, height: 20 }),
    viewport: { width: 40, height: 40 },
  });
  assert.equal(clipped.items.length, 0);
  assert.deepEqual(clipped.backdropBlurs, []);

  const hidden = buildRenderPlan({
    root: child,
    styleOf: () => ({ bgColor: [1, 0, 0, 1], backdropBlur: 5, visibility: 'hidden' }),
    layoutOf: () => ({ x: 0, y: 0, width: 20, height: 20 }),
    viewport: { width: 100, height: 100 },
  });
  assert.equal(hidden.items.length, 0);
  assert.deepEqual(hidden.backdropBlurs, []);
});
