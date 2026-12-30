import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import {
  buildRenderPlan,
  collectGroupItems,
  createDrawRenderPlan,
  isGroupRenderItem,
  isSupportedMixBlendModeKeyword,
  normalizeStyle,
  packRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function makeEl(nodeId, tagName = 'DIV', opts = {}) {
  const node = {
    nodeType: 1,
    nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: 0,
  };
  for (const child of opts.children || []) appendNode(node, child);
  return node;
}

function appendNode(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

function rectMapOf(entries) {
  return new Map(entries.map(([node, rect]) => [node, { x: rect[0], y: rect[1], width: rect[2], height: rect[3] }]));
}

function planFor(styles, root, extra = {}) {
  return buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || {},
    layoutOf: () => ({ x: 10, y: 20, width: 100, height: 50 }),
    viewport: VP,
    ...extra,
  });
}

function close(actual, expected, eps = 1e-6, label = 'value') {
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} ~= ${expected}`);
}

// ---------------------------------------------------------------------------
// 1. Plan-level: mix-blend-mode / isolation emit explicit group boundaries.
// ---------------------------------------------------------------------------

test('m1474 plan: every supported blend keyword emits group boundary items carrying blendMode/mixBlendMode', () => {
  for (const mode of ['multiply', 'screen', 'overlay', 'plus-lighter']) {
    const root = makeEl(1);
    const child = makeEl(2);
    appendNode(root, child);
    const styles = new Map([
      [root, { bgColor: [1, 0, 0, 1], mixBlendMode: mode }],
      [child, { bgColor: [0, 1, 0, 1] }],
    ]);
    const plan = planFor(styles, root);
    assert.deepEqual(plan.items.map((i) => i.role), ['group-open', 'background', 'background', 'group-close'], `${mode} roles`);
    const open = plan.items[0];
    const closeItem = plan.items[3];
    assert.equal(open.kind, RENDER_KIND.LAYER_QUAD);
    assert.equal(closeItem.kind, RENDER_KIND.LAYER_QUAD);
    assert.equal(open.nodeId, 1);
    assert.equal(closeItem.nodeId, 1);
    assert.equal(open.mixBlendMode, mode, 'open item carries the CSS blend keyword');
    assert.equal(open.blendMode, mode, 'blendMode alias present for group-layer');
    assert.equal(open.isolated, true);
    assert.equal(open.isolation, 'auto');
    assert.equal(open.opacity, 1);
    assert.equal(open.groupId, 0);
    assert.equal(open.itemStart, 1);
    assert.equal(open.itemEnd, 3, 'item range encloses own paint + descendants');
    assert.equal(closeItem.groupId, 0);
    assert.equal(closeItem.blendMode, mode);
    assert.equal(closeItem.mixBlendMode, mode);
    assert.equal(isGroupRenderItem(open), true);
    assert.equal(isGroupRenderItem(closeItem), true);
    assert.equal(isGroupRenderItem(plan.items[1]), false);

    assert.equal(plan.groups.length, 1);
    const group = plan.groups[0];
    assert.equal(group.nodeId, 1);
    assert.equal(group.openItemIndex, 0);
    assert.equal(group.closeItemIndex, 3);
    assert.equal(group.itemStart, 1);
    assert.equal(group.itemEnd, 3);
    assert.equal(group.blendMode, mode);
    assert.equal(group.mixBlendMode, mode);
    assert.equal(group.opacity, 1);
    assert.equal(group.isolated, true);
    assert.deepEqual(group.bounds, [10, 20, 100, 50]);
    assert.deepEqual(group.rect, [10, 20, 100, 50]);
    assert.deepEqual(group.radius, [0, 0, 0, 0]);
    assert.equal(collectGroupItems(plan), plan.groups, 'collectGroupItems returns the plan mirror');
  }
});

test('m1474 plan: kebab-case style keys and extras records feed the same group fields', () => {
  const kebabRoot = makeEl(3);
  const kebabPlan = planFor(new Map([[kebabRoot, { bgColor: [1, 0, 0, 1], 'mix-blend-mode': 'screen' }]]), kebabRoot);
  assert.equal(kebabPlan.groups.length, 1);
  assert.equal(kebabPlan.groups[0].mixBlendMode, 'screen');

  const extrasRoot = makeEl(4);
  const extrasPlan = buildRenderPlan({
    root: extrasRoot,
    styleOf: () => ({ bgColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 40, height: 40 }),
    boxExtrasOf: () => ({ mixBlendMode: 'OVERLAY', isolation: 'ISOLATE' }),
    viewport: VP,
  });
  assert.equal(extrasPlan.groups.length, 1);
  assert.equal(extrasPlan.groups[0].mixBlendMode, 'overlay', 'extras keyword normalized lowercase');
  assert.equal(extrasPlan.groups[0].blendMode, 'overlay');
  assert.equal(extrasPlan.groups[0].isolation, 'isolate');
  assert.equal(extrasPlan.groups[0].isolated, true);

  assert.equal(normalizeStyle({ 'mix-blend-mode': 'MULTIPLY' }).mixBlendMode, 'multiply');
  assert.equal(normalizeStyle({ isolation: 'isolate' }).isolation, 'isolate');
  assert.equal(normalizeStyle({}).mixBlendMode, 'normal');
  assert.equal(normalizeStyle({}).isolation, 'auto');
});

test('m1474 plan: isolation: isolate forms an isolated group boundary with normal blend', () => {
  const root = makeEl(1);
  const child = makeEl(2);
  appendNode(root, child);
  const plan = planFor(new Map([
    [root, { bgColor: [1, 0, 0, 1], isolation: 'isolate' }],
    [child, { bgColor: [0, 1, 0, 1] }],
  ]), root);
  assert.deepEqual(plan.items.map((i) => i.role), ['group-open', 'background', 'background', 'group-close']);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].isolation, 'isolate');
  assert.equal(plan.groups[0].isolated, true);
  assert.equal(plan.groups[0].mixBlendMode, 'normal');
  assert.equal(plan.groups[0].blendMode, 'normal');
  assert.equal(plan.groups[0].opacity, 1);
});

test('m1474 plan: default normal/auto styles emit no group overhead (fast path byte-identical)', () => {
  const child = makeEl(2);
  const root = makeEl(1);
  appendNode(root, child);
  const plain = new Map([
    [root, { bgColor: [1, 0, 0, 1] }],
    [child, { bgColor: [0, 1, 0, 1] }],
  ]);
  const explicitDefault = new Map([
    [root, { bgColor: [1, 0, 0, 1], mixBlendMode: 'normal', isolation: 'auto' }],
    [child, { bgColor: [0, 1, 0, 1], mixBlendMode: 'normal', isolation: 'auto' }],
  ]);
  const plainPlan = planFor(plain, root);
  const defaultPlan = planFor(explicitDefault, root);
  assert.deepEqual(plainPlan.groups, []);
  assert.deepEqual(defaultPlan.groups, []);
  assert.deepEqual(defaultPlan.items, plainPlan.items);
  assert.deepEqual(defaultPlan.items.map((i) => i.role), ['background', 'background']);
  assert.equal(plainPlan.items.some((i) => isGroupRenderItem(i)), false);
  assert.equal(createDrawRenderPlan(plainPlan), plainPlan, 'group-free plans keep the draw view identity');
  assert.equal(packRenderPlan(plainPlan).instanceCount, 2);
});

test('m1474 plan: createDrawRenderPlan excludes group markers and remaps draw indices', () => {
  const child = makeEl(2);
  const root = makeEl(1);
  appendNode(root, child);
  const plan = planFor(new Map([
    [root, { bgColor: [1, 0, 0, 1], mixBlendMode: 'multiply' }],
    [child, { bgColor: [0, 1, 0, 1] }],
  ]), root);
  const draw = createDrawRenderPlan(plan);
  assert.notEqual(draw, plan);
  assert.deepEqual(draw.items.map((i) => i.role), ['background', 'background'], 'markers never reach renderer draws');
  assert.equal(draw.items.some((i) => isGroupRenderItem(i)), false);
  assert.deepEqual(draw.boxes.map((b) => [b.nodeId, b.itemIndex]), [[1, 0], [2, 1]]);
  assert.equal(draw.groups, plan.groups, 'group mirror keeps full-plan indices');
  assert.equal(draw.itemCount, 2);
  const drawPacked = packRenderPlan(draw);
  assert.equal(drawPacked.instanceCount, 2, 'draw view packs only drawable items');
  const fullPacked = packRenderPlan(plan);
  assert.equal(fullPacked.instanceCount, 4, 'full-plan pack includes the LAYER_QUAD markers like filter items');
});

test('m1474 plan: pseudo-element blends emit group markers stamped with the pseudo name', () => {
  const origin = makeEl(21);
  const plan = buildRenderPlan({
    root: origin,
    styleOf: () => ({ bgColor: [1, 1, 1, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 60, height: 40 }),
    pseudoElements: [{
      originNode: origin,
      pseudo: '::before',
      style: { bgColor: [1, 0, 0, 1], mixBlendMode: 'screen' },
      layoutBox: { x: 0, y: 0, width: 20, height: 20 },
      content: '',
    }],
    viewport: VP,
  });
  const roles = plan.items.map((i) => `${i.role}:${i.pseudo || ''}`);
  assert.deepEqual(roles, ['background:', 'group-open:::before', 'background:::before', 'group-close:::before']);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].nodeId, 21);
  assert.equal(plan.groups[0].pseudo, '::before');
  assert.equal(plan.groups[0].mixBlendMode, 'screen');
  assert.equal(plan.groups[0].isolated, true);
});

// ---------------------------------------------------------------------------
// 2. Opacity isolation (§4.2): opacity<1 + isolation trigger uses a group FBO
//    with group opacity applied once; non-isolated opacity keeps the fast path.
// ---------------------------------------------------------------------------

test('m1474 opacity: parent opacity 0.5 with a blend-triggered descendant uses group FBO; children keep alpha 1 (not squared)', () => {
  const childA = makeEl(2);
  const childB = makeEl(3);
  const root = makeEl(1);
  appendNode(root, childA);
  appendNode(root, childB);
  const overlap = { x: 10, y: 10, width: 60, height: 40 };
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => {
      if (node === root) return { bgColor: [1, 0, 0, 1], opacity: 0.5 };
      if (node === childA) return { bgColor: [0, 1, 0, 1] };
      return { bgColor: [0, 0, 1, 1], mixBlendMode: 'multiply' };
    },
    layoutOf: () => overlap,
    viewport: VP,
  });
  assert.deepEqual(plan.items.map((i) => i.role), ['group-open', 'background', 'background', 'group-open', 'background', 'group-close', 'group-close']);
  assert.equal(plan.groups.length, 2);
  const parentGroup = plan.groups[0];
  const childGroup = plan.groups[1];
  assert.equal(parentGroup.nodeId, 1);
  assert.equal(parentGroup.opacity, 0.5, 'parent group carries the single 0.5 group opacity');
  assert.equal(parentGroup.mixBlendMode, 'normal');
  assert.equal(parentGroup.isolated, true);
  assert.equal(parentGroup.closeItemIndex, 6, 'parent group encloses the whole subtree');
  assert.equal(childGroup.nodeId, 3);
  assert.equal(childGroup.mixBlendMode, 'multiply');
  assert.equal(childGroup.opacity, 1);

  // No item inside the parent group carries the 0.5 alpha pre-multiplied
  // (that would double-dim once the group composite applies 0.5).
  for (const item of plan.items.slice(parentGroup.itemStart, parentGroup.itemEnd)) {
    if (item.role === 'background') {
      assert.equal(item.color[3], 1, `node ${item.nodeId} background alpha stays 1 inside the opacity group`);
      assert.equal(item.opacity, 1, `node ${item.nodeId} item opacity stays 1 inside the opacity group`);
    }
  }
  assert.equal(plan.items[1].color[3], 1, 'root own background is not pre-multiplied by its group opacity');
  assert.equal(plan.items[2].color[3], 1, 'opaque child keeps alpha 1');
  assert.equal(plan.items[4].color[3], 1, 'blending child keeps alpha 1');
});

test('m1474 opacity: parent opacity 0.5 with a filtered child (or own filter) promotes to a group boundary', () => {
  const child = makeEl(2);
  const root = makeEl(1);
  appendNode(root, child);
  const plan = planFor(new Map([
    [root, { bgColor: [1, 0, 0, 1], opacity: 0.5 }],
    [child, { bgColor: [0, 1, 0, 1], filter: [{ type: 'brightness', value: 1.5 }] }],
  ]), root);
  assert.deepEqual(plan.items.map((i) => i.role), ['group-open', 'background', 'background', 'filter', 'group-close']);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].nodeId, 1);
  assert.equal(plan.groups[0].opacity, 0.5);
  assert.equal(plan.groups[0].mixBlendMode, 'normal');
  assert.equal(plan.items[1].color[3], 1);
  assert.equal(plan.items[2].color[3], 1);
  const filterItem = plan.items[3];
  assert.equal(filterItem.kind, RENDER_KIND.LAYER_QUAD);
  assert.equal(filterItem.color[3], 1, 'filter item alpha is not pre-multiplied by group opacity');
  assert.equal(filterItem.opacity, 1);
  assert.equal(plan.filters[0].opacity, 1);
  assert.equal(plan.filters[0].filterAlpha, 1);

  // Element's own filter + opacity<1 also forms a group (own isolation trigger).
  const ownRoot = makeEl(7);
  const ownPlan = planFor(new Map([[ownRoot, {
    bgColor: [0, 0, 1, 1],
    opacity: 0.5,
    filter: [{ type: 'contrast', value: 1.2 }],
  }]]), ownRoot);
  assert.deepEqual(ownPlan.items.map((i) => i.role), ['group-open', 'background', 'filter', 'group-close']);
  assert.equal(ownPlan.groups.length, 1);
  assert.equal(ownPlan.groups[0].opacity, 0.5);
  assert.equal(ownPlan.items[1].color[3], 1);
  assert.equal(ownPlan.items[2].opacity, 1);
});

test('m1474 opacity: backdrop-filter + opacity<1 forms a group with the backdrop item at full content alpha', () => {
  const child = makeEl(2);
  const root = makeEl(1);
  appendNode(root, child);
  const plan = planFor(new Map([
    [root, { bgColor: [1, 0, 0, 1], backdropBlur: 8, opacity: 0.5 }],
    [child, { bgColor: [0, 0, 1, 1] }],
  ]), root);
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role]), [
    [RENDER_KIND.LAYER_QUAD, 'group-open'],
    [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur'],
    [RENDER_KIND.BOX, 'background'],
    [RENDER_KIND.BOX, 'background'],
    [RENDER_KIND.LAYER_QUAD, 'group-close'],
  ]);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].opacity, 0.5);
  assert.equal(plan.groups[0].isolated, true);
  assert.equal(plan.items[1].opacity, 1, 'backdrop item not pre-multiplied inside the opacity group');
  assert.equal(plan.items[1].color[3], 1);
  assert.equal(plan.items[2].color[3], 1);
  assert.equal(plan.items[3].color[3], 1);
  assert.equal(plan.backdropBlurs[0].opacity, 1);
});

test('m1474 opacity: non-isolated opacity keeps the legacy per-item multiplication fast path', () => {
  const child = makeEl(2);
  const root = makeEl(1);
  appendNode(root, child);
  const plan = planFor(new Map([
    [root, { bgColor: [1, 0, 0, 1], opacity: 0.5 }],
    [child, { bgColor: [1, 1, 1, 1], opacity: 0.5 }],
  ]), root);
  assert.deepEqual(plan.groups, [], 'no isolation trigger -> no group overhead');
  assert.deepEqual(plan.items.map((i) => i.role), ['background', 'background']);
  close(plan.items[0].color[3], 0.5, 1e-6, 'root own alpha');
  close(plan.items[1].color[3], 0.25, 1e-6, 'child alpha accumulates with parent opacity (fast path preserved)');
  close(plan.items[0].opacity, 0.5, 1e-6);
  close(plan.items[1].opacity, 0.25, 1e-6);

  // Single opaque child under opacity 0.5 (no overlaps, no triggers) stays on the fast path.
  const singleChild = makeEl(4);
  const singleRoot = makeEl(3);
  appendNode(singleRoot, singleChild);
  const single = planFor(new Map([
    [singleRoot, { bgColor: [1, 0, 0, 1], opacity: 0.5 }],
    [singleChild, { bgColor: [0, 1, 0, 1] }],
  ]), singleRoot);
  assert.deepEqual(single.groups, []);
  assert.deepEqual(single.items.map((i) => i.role), ['background', 'background']);
  close(single.items[0].color[3], 0.5, 1e-6);
  close(single.items[1].color[3], 0.5, 1e-6);
});

test('m1474 opacity regression (R1): group-forming element without an emitted boundary keeps its opacity on painting descendants', () => {
  // (1) zero-height isolation wrapper with a real-box child: no group markers
  // can enclose the child, so the legacy per-item multiplication must carry 0.5.
  const zeroChild = makeEl(2);
  const zeroRoot = makeEl(1);
  appendNode(zeroRoot, zeroChild);
  const zeroPlan = buildRenderPlan({
    root: zeroRoot,
    styleOf: (n) => (n === zeroRoot ? { bgColor: [1, 0, 0, 1], opacity: 0.5, isolation: 'isolate' } : { bgColor: [0, 1, 0, 1] }),
    layoutOf: (n) => (n === zeroRoot ? { x: 0, y: 0, width: 400, height: 0 } : { x: 0, y: 0, width: 100, height: 100 }),
    viewport: VP,
  });
  assert.deepEqual(zeroPlan.groups, [], 'zero-height wrapper emits no group boundary');
  assert.equal(zeroPlan.items.length, 1);
  assert.equal(zeroPlan.items[0].nodeId, 2);
  close(zeroPlan.items[0].color[3], 0.5, 1e-6, 'child alpha carries parent opacity 0.5 (not silently dropped)');
  close(zeroPlan.items[0].opacity, 0.5, 1e-6, 'child item opacity carries parent opacity 0.5');

  // (2) missing layout box on a blend root with a laid-out child.
  const noBoxChild = makeEl(4);
  const noBoxRoot = makeEl(3);
  appendNode(noBoxRoot, noBoxChild);
  const noBoxPlan = buildRenderPlan({
    root: noBoxRoot,
    styleOf: (n) => (n === noBoxRoot ? { bgColor: [1, 0, 0, 1], opacity: 0.5, mixBlendMode: 'multiply' } : { bgColor: [0, 1, 0, 1] }),
    layoutOf: (n) => (n === noBoxRoot ? null : { x: 0, y: 0, width: 100, height: 100 }),
    viewport: VP,
  });
  assert.deepEqual(noBoxPlan.groups, [], 'unlaid-out blend root emits no group boundary');
  assert.equal(noBoxPlan.items.length, 1);
  assert.equal(noBoxPlan.items[0].nodeId, 4);
  close(noBoxPlan.items[0].color[3], 0.5, 1e-6, 'no-layout-box root still applies 0.5 to its child');
  close(noBoxPlan.items[0].opacity, 0.5, 1e-6);

  // (3) visibility: hidden blend parent with a visibility: visible child.
  const hiddenChild = makeEl(6);
  const hiddenRoot = makeEl(5);
  appendNode(hiddenRoot, hiddenChild);
  const hiddenPlan = buildRenderPlan({
    root: hiddenRoot,
    styleOf: (n) => (n === hiddenRoot
      ? { bgColor: [1, 0, 0, 1], opacity: 0.5, mixBlendMode: 'multiply', visibility: 'hidden', visibilityExplicit: true }
      : { bgColor: [0, 1, 0, 1], visibility: 'visible', visibilityExplicit: true }),
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    viewport: VP,
  });
  assert.deepEqual(hiddenPlan.groups, [], 'hidden blend parent emits no group boundary');
  assert.equal(hiddenPlan.items.length, 1);
  assert.equal(hiddenPlan.items[0].nodeId, 6);
  close(hiddenPlan.items[0].color[3], 0.5, 1e-6, 'visible child of a hidden blend parent keeps 0.5');
  close(hiddenPlan.items[0].opacity, 0.5, 1e-6);

  // (4) zero-height opacity parent with a blend-group child: the parent 0.5
  // folds into the child blend group composite exactly once; child content
  // stays alpha 1 (never 0.5 content * 0.5 group = 0.25).
  const blendChild = makeEl(8);
  const shortRoot = makeEl(7);
  appendNode(shortRoot, blendChild);
  const nestedPlan = buildRenderPlan({
    root: shortRoot,
    styleOf: (n) => (n === shortRoot ? { bgColor: [1, 0, 0, 1], opacity: 0.5 } : { bgColor: [0, 1, 0, 1], mixBlendMode: 'multiply' }),
    layoutOf: (n) => (n === shortRoot ? { x: 0, y: 0, width: 400, height: 0 } : { x: 0, y: 0, width: 100, height: 100 }),
    viewport: VP,
  });
  assert.equal(nestedPlan.groups.length, 1);
  const blendGroup = nestedPlan.groups[0];
  assert.equal(blendGroup.nodeId, 8);
  assert.equal(blendGroup.mixBlendMode, 'multiply');
  assert.equal(blendGroup.opacity, 0.5, 'parent 0.5 folds into the child blend group composite once');
  assert.deepEqual(nestedPlan.items.map((i) => i.role), ['group-open', 'background', 'group-close']);
  assert.equal(nestedPlan.items[1].color[3], 1, 'child content stays alpha 1; group opacity applies once at composite');
  assert.equal(nestedPlan.items[1].opacity, 1);
  assert.equal(nestedPlan.items[0].opacity, 0.5);
});

// ---------------------------------------------------------------------------
// 3. Runtime execution: CSS declaration -> resolver effective map -> runtime
//    extras -> plan group -> composite ctx -> group-layer beginGroup blend.
// ---------------------------------------------------------------------------

async function createMockGroupCompositor(hooks = {}) {
  const { createMockGL } = await import(new URL('../air-composite/helpers.mjs', import.meta.url).href);
  const { createFboPool } = await import(new URL('../../src/air-composite/fbo-pool.mjs', import.meta.url).href);
  const { createLayerCompositor } = await import(new URL('../../src/air-composite/group-layer.mjs', import.meta.url).href);
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const hostTex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, hostTex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, 800, 600);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const hostFb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, hostFb);
  env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, hostTex, 0);
  env.gl.viewport(0, 0, 800, 600);
  const calls = { composite: [], applyGroups: [], begin: [], end: [], draws: [] };
  const composite = {
    composite(ctx) { calls.composite.push(ctx); },
    applyGroups(ctx) {
      calls.applyGroups.push(ctx);
      const opened = [];
      for (const g of ctx.groups || []) {
        const opts = {
          bounds: g.bounds,
          opacity: g.opacity,
          mixBlendMode: g.mixBlendMode,
          blendMode: g.blendMode,
          isolated: g.isolated,
        };
        const handle = comp.beginGroup(opts);
        calls.begin.push({ group: g, opts, handle });
        opened.push({ group: g, handle });
      }
      while (opened.length > 0) {
        const { group, handle } = opened.pop();
        const params = comp.endGroup(handle);
        calls.end.push({ group, handle, params });
      }
      if (typeof hooks.afterGroups === 'function') hooks.afterGroups(calls, env);
      return { ok: true };
    },
  };
  return { env, pool, comp, composite, calls, hostFb };
}

function makeResolverTree(className) {
  const child = makeEl(2, 'DIV', { className });
  const root = makeEl(1, 'DIV', { className: 'backdrop' });
  appendNode(root, child);
  return { root, child };
}

function runResolverRuntime({ rules, tree, composite, extraDeps = {} }) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const boxes = new Map([
    [tree.root, { x: 0, y: 0, width: 400, height: 300 }],
    [tree.child, { x: 10, y: 20, width: 100, height: 50 }],
  ]);
  const draws = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(input) {
        draws.push(input);
        return { drawCalls: 1, instanceCount: input.items.length, drawMs: 0.1 };
      },
    },
    composite,
    viewport: { width: 400, height: 300 },
    now: () => 1000,
    ...extraDeps,
  });
  runtime.init({ root: tree.root });
  const result = runtime.renderFrame(0);
  return { runtime, result, draws, resolver };
}

test('m1474 runtime: CSS mix-blend-mode multiply reaches group-layer blend execution over the backdrop', async () => {
  const { env, composite, calls, hostFb } = await createMockGroupCompositor();
  const tree = makeResolverTree('blend');
  const rules = [
    { selector: '.backdrop', declarations: { backgroundColor: '#224466' } },
    { selector: '.blend', declarations: { backgroundColor: '#336699', 'mix-blend-mode': 'multiply' } },
  ];
  const { result, draws } = runResolverRuntime({ rules, tree, composite });
  assert.equal(result.rendered, true, JSON.stringify(result));

  // The resolver's effective map fed the plan: no group marker reaches the renderer.
  assert.equal(draws.length, 1);
  assert.deepEqual(draws[0].items.map((i) => i.role), ['background', 'background']);
  assert.equal(draws[0].items.some((i) => isGroupRenderItem(i)), false);

  // Composite ctx carried the group descriptor with the blend keyword + range.
  assert.equal(calls.composite.length, 1);
  assert.equal(calls.applyGroups.length, 1);
  const ctxGroup = calls.composite[0].groups[0];
  assert.equal(ctxGroup.nodeId, 2);
  assert.equal(ctxGroup.blendMode, 'multiply');
  assert.equal(ctxGroup.mixBlendMode, 'multiply');
  assert.equal(ctxGroup.opacity, 1);
  assert.equal(ctxGroup.isolated, true);
  assert.deepEqual(ctxGroup.bounds, [10, 20, 100, 50]);
  assert.equal(ctxGroup.openItemIndex, 1, 'root background is item 0, group-open item 1');
  assert.equal(ctxGroup.itemStart, 2);
  assert.equal(ctxGroup.itemEnd, 3, 'range covers the child background inside the blend group');

  // beginGroup opts received the non-normal blend mode keyword (not normal/over).
  assert.equal(calls.begin.length, 1);
  assert.equal(calls.begin[0].opts.mixBlendMode, 'multiply');
  assert.equal(calls.begin[0].opts.blendMode, 'multiply');
  assert.equal(calls.begin[0].handle.blendMode, 'multiply');
  assert.equal(calls.begin[0].handle.blendId, 1, 'group-layer maps multiply to shader blend id 1');
  assert.equal(calls.end.length, 1);
  assert.equal(calls.end[0].params.mixBlendMode, 'multiply');
  assert.equal(calls.end[0].params.blendId, 1);
  assert.equal(calls.end[0].params.ok, undefined);

  // Mock GL observed the real WebGL2 blend path: backdrop snapshot + shader
  // blend draw with u_blendId 1 and BLEND off / ONE-ZERO replace factors.
  assert.equal(env.state.copyHistory.length, 1, 'backdrop snapshot taken before the blend composite');
  assert.equal(env.state.copyHistory[0].readFramebuffer, hostFb, 'blend backdrop snapshot reads the host target');
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.framebuffer, hostFb, 'blend composite draws onto the host target');
  assert.equal(draw.uniforms.u_blendId, 1, 'multiply blend id uploaded to the group-layer shader');
  assert.equal(draw.blendEnabled, false, 'shader blend path draws with fixed-function BLEND off');
  assert.deepEqual(draw.blendFunc, [env.gl.ONE, env.gl.ZERO, env.gl.ONE, env.gl.ZERO]);
  assert.equal(draw.uniforms.u_blendId === 0, false, 'blend mode is not normal/over');
  assert.deepEqual(env.errors, []);
});

test('m1474 runtime: normal opacity group (no blend) composites with premult-over, not the multiply shader path', async () => {
  const { env, composite, calls } = await createMockGroupCompositor();
  const tree = { root: makeEl(1, 'DIV', { className: 'backdrop' }), child: makeEl(2, 'DIV', { className: 'dim' }) };
  appendNode(tree.root, tree.child);
  const rules = [
    { selector: '.backdrop', declarations: { backgroundColor: '#224466' } },
    // opacity<1 + isolation: isolate forms a normal-blend opacity group.
    { selector: '.dim', declarations: { backgroundColor: '#336699', opacity: '0.5', isolation: 'isolate' } },
  ];
  const { result, draws } = runResolverRuntime({ rules, tree, composite });
  assert.equal(result.rendered, true, JSON.stringify(result));
  assert.deepEqual(draws[0].items.map((i) => i.role), ['background', 'background']);
  assert.equal(calls.composite[0].groups.length, 1);
  assert.equal(calls.composite[0].groups[0].mixBlendMode, 'normal');
  assert.equal(calls.composite[0].groups[0].opacity, 0.5);
  assert.equal(calls.begin[0].opts.mixBlendMode, 'normal');
  assert.equal(calls.begin[0].handle.blendId, 0, 'normal group uses the premult-over composite path');
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.uniforms.u_opacity, 0.5, 'group opacity applied once at composite');
  assert.notEqual(draw.uniforms.u_blendId, 1, 'normal group never requests the multiply shader blend');
  assert.deepEqual(draw.blendFunc, [env.gl.ONE, env.gl.ONE_MINUS_SRC_ALPHA, env.gl.ONE, env.gl.ONE_MINUS_SRC_ALPHA]);
  assert.deepEqual(env.errors, []);
});

test('m1474 runtime: parent opacity 0.5 group applies alpha once; nested child blend group runs at alpha 1 (no squared 0.25)', async () => {
  const { env, composite, calls } = await createMockGroupCompositor();
  const childA = makeEl(3, 'DIV', { className: 'plain' });
  const childB = makeEl(2, 'DIV', { className: 'blend' });
  const root = makeEl(1, 'DIV', { className: 'fade' });
  appendNode(root, childA);
  appendNode(root, childB);
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.fade', declarations: { backgroundColor: '#224466', opacity: '0.5' } },
    { selector: '.plain', declarations: { backgroundColor: '#00ff00' } },
    { selector: '.blend', declarations: { backgroundColor: '#336699', 'mix-blend-mode': 'multiply' } },
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [childA, { x: 10, y: 10, width: 60, height: 40 }],
    [childB, { x: 30, y: 20, width: 60, height: 40 }],
  ]);
  const draws = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(input) {
        draws.push(input);
        return { drawCalls: 1, instanceCount: input.items.length, drawMs: 0.1 };
      },
    },
    composite,
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(0);
  assert.equal(result.rendered, true, JSON.stringify(result));

  // Renderer draw items: children keep alpha 1 inside the opacity group —
  // the group applies 0.5 once at composite, never 0.5*0.5 = 0.25 per child.
  assert.deepEqual(draws[0].items.map((i) => i.role), ['background', 'background', 'background']);
  for (const item of draws[0].items) {
    assert.equal(item.color[3], 1, `node ${item.nodeId} painted at alpha 1 inside the opacity group`);
    assert.equal(item.opacity, 1, `node ${item.nodeId} item opacity 1 inside the opacity group`);
  }

  // Nested groups: parent opacity group (opacity 0.5, normal) opens first,
  // child blend group (multiply, opacity 1) opens second and closes first.
  const groups = calls.composite[0].groups;
  assert.equal(groups.length, 2);
  assert.equal(groups[0].nodeId, 1);
  assert.equal(groups[0].opacity, 0.5);
  assert.equal(groups[0].mixBlendMode, 'normal');
  assert.equal(groups[1].nodeId, 2);
  assert.equal(groups[1].opacity, 1);
  assert.equal(groups[1].mixBlendMode, 'multiply');
  assert.equal(calls.begin.length, 2);
  assert.equal(calls.begin[0].handle.opacity, 0.5);
  assert.equal(calls.begin[1].handle.opacity, 1);
  assert.equal(calls.end.length, 2);
  assert.equal(calls.end[0].group.nodeId, 2, 'inner blend group closes first');
  assert.equal(calls.end[0].params.blendId, 1);
  assert.equal(calls.end[1].group.nodeId, 1, 'outer opacity group closes last');
  assert.equal(calls.end[1].params.opacity, 0.5);

  const lastDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(lastDraw.uniforms.u_opacity, 0.5, 'outer group composites at 0.5 exactly once');
  const opacityHalfUploads = env.callsTo('uniform1f').filter((c) => c.args[0] && c.args[0].name === 'u_opacity' && c.args[1] === 0.5);
  assert.equal(opacityHalfUploads.length, 1, '0.5 uploaded once at the outer composite, never per child');
  const innerEndDraw = env.state.drawHistory.find((d) => d.uniforms.u_blendId === 1);
  assert.ok(innerEndDraw, 'inner multiply group composite draw uses the shader blend');
  assert.equal(innerEndDraw.uniforms.u_opacity, 1, 'inner blend group composites at alpha 1 into the parent FBO');
  assert.deepEqual(env.errors, []);
});

// ---------------------------------------------------------------------------
// 4. Unsupported blend keywords and missing executors fail closed (blueprint §4.5).
// ---------------------------------------------------------------------------

test('m1474 fail-fast: supported keyword table matches group-layer; unsupported keywords throw RenderContractError', () => {
  for (const mode of [
    'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
    'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference',
    'exclusion', 'hue', 'saturation', 'color', 'luminosity', 'plus-lighter',
  ]) {
    assert.equal(isSupportedMixBlendModeKeyword(mode), true, `${mode} supported`);
  }
  for (const bogus of ['banana', 'plus-darker', 'over', 'premult-over', 'straight-alpha', '', null, 7]) {
    assert.equal(isSupportedMixBlendModeKeyword(bogus), false, `${String(bogus)} unsupported`);
  }

  const root = makeEl(9);
  let caught = null;
  try {
    planFor(new Map([[root, { bgColor: [1, 0, 0, 1], mixBlendMode: 'banana' }]]), root);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof RenderContractError, 'throws typed RenderContractError');
  assert.equal(caught.code, 'RENDER_CONTRACT_INVALID');
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].field, 'mix-blend-mode');
  assert.equal(caught.errors[0].nodeId, 9);
  assert.match(caught.errors[0].reason, /unsupported mix-blend-mode/);
  assert.equal(caught.errors[0].valueSummary, '"banana"');

  assert.throws(
    () => planFor(new Map([[root, { bgColor: [1, 0, 0, 1], isolation: 'isolated' }]]), root),
    (err) => err instanceof RenderContractError && err.errors[0].field === 'isolation' && err.errors[0].nodeId === 9,
    'invalid isolation fails fast too',
  );
});

test('m1474 fail-fast: runtime frame fails with RENDER_CONTRACT_INVALID on unsupported keyword', () => {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf: () => ({ bgColor: [1, 0, 0, 1], mixBlendMode: 'banana' }) },
    layoutEngine: { layoutTree: () => ({ layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }) }) },
    viewport: { width: 200, height: 200 },
    now: () => 1000,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(0);
  assert.equal(result.rendered, false);
  assert.equal(result.code, 'RENDER_CONTRACT_INVALID');
  assert.equal(result.phase, 'build');
  assert.match(result.error, /mix-blend-mode/);
  assert.match(result.error, /banana/);
});

test('m1474 fail-fast: executable group without a composite group executor fails closed, never silently normal', () => {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  const compositeCalls = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf: () => ({ bgColor: [1, 0, 0, 1], mixBlendMode: 'multiply' }) },
    layoutEngine: { layoutTree: () => ({ layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }) }) },
    renderer: { drawPlan: () => ({ drawCalls: 1, instanceCount: 1, drawMs: 0.1 }) },
    composite: { composite(ctx) { compositeCalls.push(ctx); } },
    viewport: { width: 200, height: 200 },
    now: () => 1000,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(0);
  assert.equal(result.rendered, false);
  assert.equal(result.code, 'RENDER_CONTRACT_INVALID');
  assert.equal(result.phase, 'composite');
  assert.match(result.error, /applyGroups|compositeGroups/);
  assert.match(result.error, /multiply/);
  assert.equal(compositeCalls.length, 1, 'composite hook still saw ctx.groups before fail-closed');
  assert.equal(compositeCalls[0].groups.length, 1);
  assert.equal(compositeCalls[0].groups[0].mixBlendMode, 'multiply');
});
