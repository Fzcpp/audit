// M307: clip-path descendant propagation through the render kernel.
//
// Empirical kernel contract (verified against the committed dist wasm
// crates/audit-core/dist/audit_core.wasm): the render kernel resolves the
// nearest own-or-ancestor clip shape (`plan.rs` WalkCtx.inherited_clip_shape +
// stamp_clip_shape) and stamps it onto every item emitted in the clipped
// subtree, interning the shape into the clip table and setting
// INSTANCE_FLAG_CLIP_PATH (128) with the clip slot in `auxHandle`.
//
// Scope assertions:
//   1. A clipped parent with a painted child emits BOTH items with the kernel
//      clip flag and the same clip slot, and the clip table row carries the
//      resolved polygon geometry (never merely build status 0).
//   2. A deeper painted grandchild inherits the same ancestor slot.
//   3. A sibling outside the clipped subtree stays unclipped.
//   4. A descendant with its OWN distinct clip-path under a clipped ancestor
//      still fails closed (`clip-path-descendants`): the kernel's inherited
//      shape is own-wins and never intersected with the ancestor shape, so
//      rendering it would silently drop the ancestor clip.
//   5. A descendant sharing the ancestor's clip row (same class / identical
//      declaration / clip-path: inherit) also fails closed: the kernel
//      resolves that row against the descendant's own box and drops the
//      ancestor shape.
//   6. A painting text descendant under a clipped parent fails closed: text
//      nodes share the parent style row but stage no clip-refbox row, so the
//      kernel resolves the row against the viewport instead of the parent
//      polygon.
//
// Pure Node, self-contained (no Chrome, no cargo): reads the committed dist
// wasm through the production style-kernel resolver + render-plan-core adapter.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the offline rule baker is loaded through
// dynamic import().
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const CLIP_PATH_FLAG = 128;

let nextNodeId = 1;
function el(tag, cls) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function buildPlan(fixture, baked, core = V5_CORE) {
  const facade = createStyleKernelResolver({ core, precompiledRules: baked.bytes });
  try {
    const res = facade.resolveTree(fixture.root, { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolve produced no node errors');
    const pseudoElements = typeof fixture.pseudoElements === 'function'
      ? fixture.pseudoElements(facade, res)
      : fixture.pseudoElements;
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      const out = adapter.buildPlan({
        root: fixture.root,
        layoutOf: (node) => fixture.boxes.get(node) || null,
        viewport: VP,
        styleOf: () => null,
        styleRecordV2Of: (node, pseudo) => (pseudo === undefined || pseudo === null
          ? (res.stylesV2.get(node) || null)
          : (facade.getStyleRecordV2(node, pseudo) || null)),
        styleRecordV2SideTables: res.sideTablesV2,
        textRunsProvider: fixture.textRunsProvider,
        pseudoElements,
      });
      return { out, res };
    } finally {
      adapter.dispose();
    }
  } finally {
    facade.dispose();
  }
}

function itemsByNodeId(out, nodeId) {
  return out.items.filter((item) => item.nodeId === nodeId);
}

function clipRow(out, item) {
  assert.ok(out.clipTable, 'plan carries the kernel clip table');
  const slot = Math.round(item.auxHandle);
  assert.ok(slot >= 0 && slot < out.clipTable.height, `auxHandle ${item.auxHandle} indexes a clip slot`);
  const base = slot * out.clipTable.width * 4;
  return Array.from(out.clipTable.data.subarray(base, base + 32));
}

function polygonPoints(out, item) {
  const row = clipRow(out, item);
  assert.equal(Math.round(row[0]), 1, 'clip slot is a polygon');
  assert.equal(Math.round(row[1]), 0, 'nonzero fill rule');
  const count = Math.round(row[2]);
  assert.equal(count, 4, '4 polygon vertices');
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const base = (1 + i * 2) * 4;
    points.push({ x: row[base], y: row[base + 1] });
  }
  return points;
}

// ---------------------------------------------------------------------------
// 1. Parent polygon clip-path + painted child: child genuinely clipped
// ---------------------------------------------------------------------------

test('M307 kernel output: painted child under a polygon-clipped parent carries the ancestor clip flag and slot', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const parent = el('div', 'parent');
  const child = el('div', 'child');
  const sibling = el('div', 'sibling');
  root.childNodes.push(parent, sibling);
  parent.parentNode = root;
  sibling.parentNode = root;
  parent.childNodes.push(child);
  child.parentNode = parent;

  const rules = [
    '.root { width: 400px; height: 300px; }',
    '.parent { width: 100px; height: 80px; background-color: rgb(17, 17, 17); clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%); }',
    '.child { width: 50px; height: 20px; background-color: rgb(255, 0, 0); }',
    '.sibling { width: 30px; height: 30px; background-color: rgb(0, 255, 0); }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [parent, { x: 10, y: 20, width: 100, height: 80 }],
    [child, { x: 10, y: 20, width: 50, height: 20 }],
    [sibling, { x: 200, y: 20, width: 30, height: 30 }],
  ]);
  const fixture = { root, boxes };
  const baked = bakeCssTextsToPrecompiledTable(rules);
  const { out } = buildPlan(fixture, baked);

  const parentItems = itemsByNodeId(out, parent.nodeId);
  const childItems = itemsByNodeId(out, child.nodeId);
  const siblingItems = itemsByNodeId(out, sibling.nodeId);
  assert.ok(parentItems.length >= 1, 'parent paints');
  assert.ok(childItems.length >= 1, 'child paints');
  assert.ok(siblingItems.length >= 1, 'sibling paints');

  for (const item of parentItems) {
    assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'parent carries the kernel clip flag');
  }
  for (const item of childItems) {
    assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'painted child carries the kernel clip flag');
    assert.ok(item.auxHandle >= 0, 'painted child carries a kernel clip slot');
  }
  assert.equal(
    Math.round(childItems[0].auxHandle),
    Math.round(parentItems[0].auxHandle),
    'child clip slot equals the ancestor clip slot',
  );
  assert.equal(out.clipTable.height, 1, 'clip table holds only the parent polygon shape');
  assert.deepEqual(
    polygonPoints(out, childItems[0]),
    [
      { x: 10, y: 20 },
      { x: 110, y: 20 },
      { x: 110, y: 100 },
      { x: 10, y: 100 },
    ],
    'child resolves to the ancestor polygon geometry',
  );

  for (const item of siblingItems) {
    assert.equal(item.flags & CLIP_PATH_FLAG, 0, 'disjoint sibling stays unclipped');
    assert.equal(item.auxHandle, -1, 'disjoint sibling carries no clip slot');
  }
});

// ---------------------------------------------------------------------------
// 2. Grandchild inherits the same ancestor clip slot
// ---------------------------------------------------------------------------

test('M307 kernel output: painted grandchild inherits the ancestor clip slot', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const parent = el('div', 'parent');
  const mid = el('div', 'mid');
  const grandchild = el('div', 'grandchild');
  root.childNodes.push(parent);
  parent.parentNode = root;
  parent.childNodes.push(mid);
  mid.parentNode = parent;
  mid.childNodes.push(grandchild);
  grandchild.parentNode = mid;

  const rules = [
    '.root { width: 400px; height: 300px; }',
    '.parent { width: 100px; height: 80px; background-color: rgb(17, 17, 17); clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%); }',
    '.mid { width: 80px; height: 60px; }',
    '.grandchild { width: 40px; height: 20px; background-color: rgb(0, 0, 255); }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [parent, { x: 10, y: 20, width: 100, height: 80 }],
    [mid, { x: 10, y: 20, width: 80, height: 60 }],
    [grandchild, { x: 20, y: 30, width: 40, height: 20 }],
  ]);
  const fixture = { root, boxes };
  const baked = bakeCssTextsToPrecompiledTable(rules);
  const { out } = buildPlan(fixture, baked);

  const parentItems = itemsByNodeId(out, parent.nodeId);
  const grandchildItems = itemsByNodeId(out, grandchild.nodeId);
  assert.ok(parentItems.length >= 1, 'parent paints');
  assert.ok(grandchildItems.length >= 1, 'grandchild paints');
  for (const item of grandchildItems) {
    assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'grandchild carries the kernel clip flag');
  }
  assert.equal(
    Math.round(grandchildItems[0].auxHandle),
    Math.round(parentItems[0].auxHandle),
    'grandchild shares the ancestor clip slot',
  );
  assert.equal(out.clipTable.height, 1, 'clip table holds only the parent polygon shape');
});

// ---------------------------------------------------------------------------
// 3. Nested distinct clip-path still fails closed (own-wins, no intersection)
// ---------------------------------------------------------------------------

test('M307 fail-closed: descendant with its own distinct clip-path under a clipped ancestor is rejected', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const parent = el('div', 'parent');
  const child = el('div', 'child');
  root.childNodes.push(parent);
  parent.parentNode = root;
  parent.childNodes.push(child);
  child.parentNode = parent;

  const rules = [
    '.root { width: 400px; height: 300px; }',
    '.parent { width: 100px; height: 80px; background-color: rgb(17, 17, 17); clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%); }',
    '.child { width: 50px; height: 20px; background-color: rgb(255, 0, 0); clip-path: polygon(0 0, 50% 0, 50% 100%, 0 100%); }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [parent, { x: 10, y: 20, width: 100, height: 80 }],
    [child, { x: 10, y: 20, width: 50, height: 20 }],
  ]);
  const fixture = { root, boxes };
  const baked = bakeCssTextsToPrecompiledTable(rules);
  assert.throws(
    () => buildPlan(fixture, baked),
    (err) => {
      assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError, got ${err && err.name}`);
      assert.equal(err.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE);
      assert.equal(err.feature, 'clip-path-descendants');
      assert.equal(err.clippedNodeId, parent.nodeId);
      assert.equal(err.descendantNodeId, child.nodeId);
      return true;
    },
    'nested distinct clip-path descendant must fail closed',
  );
});

// ---------------------------------------------------------------------------
// 4. Shared clip row on a descendant still fails closed (own-wins at the
//    descendant's own box drops the ancestor shape — M307 review P1-1)
// ---------------------------------------------------------------------------

test('M307 fail-closed: descendant sharing the ancestor clip row (same class) is rejected', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const parent = el('div', 'clipped parent');
  const child = el('div', 'clipped child');
  root.childNodes.push(parent);
  parent.parentNode = root;
  parent.childNodes.push(child);
  child.parentNode = parent;

  const rules = [
    '.root { width: 300px; height: 200px; }',
    '.clipped { clip-path: polygon(0 0, 100% 0, 0 100%); }',
    '.parent { width: 100px; height: 80px; background-color: rgb(17, 17, 17); }',
    '.child { width: 60px; height: 60px; background-color: rgb(255, 0, 0); }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [parent, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 180, y: 120, width: 60, height: 60 }],
  ]);
  const fixture = { root, boxes };
  const baked = bakeCssTextsToPrecompiledTable(rules);
  assert.throws(
    () => buildPlan(fixture, baked),
    (err) => {
      assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError, got ${err && err.name}`);
      assert.equal(err.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE);
      assert.equal(err.feature, 'clip-path-descendants');
      assert.equal(err.clippedNodeId, parent.nodeId);
      assert.equal(err.descendantNodeId, child.nodeId);
      return true;
    },
    'shared-clip-row descendant must fail closed (kernel would resolve the shared row at the child box)',
  );
});

// ---------------------------------------------------------------------------
// 5. Painting text descendant under a clipped parent fails closed (text nodes
//    stage no clip-refbox row, so the kernel resolves at the viewport — P1-2)
// ---------------------------------------------------------------------------

const TEXT_PROVIDER = () => ({
  runs: [{
    text: 'HELLO WORLD',
    rect: [20, 20, 200, 20],
    color: [1, 1, 1, 1],
    glyphs: [
      { rect: [20, 20, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
      { rect: [30, 20, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
    ],
  }],
});

// ---------------------------------------------------------------------------
// 6. Pseudo descendant with its own clip-path under a clipped parent fails
//    closed (M307 review P1-1, repro A)
// ---------------------------------------------------------------------------

test('M307 fail-closed: clipped parent whose ::before carries its own clip-path is rejected', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const parent = el('div', 'parent');
  root.childNodes.push(parent);
  parent.parentNode = root;

  const rules = [
    '.root { width: 300px; height: 200px; }',
    '.parent { width: 100px; height: 80px; background-color: rgb(17, 17, 17); clip-path: polygon(0 0, 100% 0, 0 100%); }',
    '.parent::before { content: ""; display: block; width: 60px; height: 60px; background-color: rgb(255, 0, 0); clip-path: polygon(0 0, 100% 0, 0 100%); }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [parent, { x: 0, y: 0, width: 100, height: 80 }],
  ]);
  const fixture = {
    root,
    boxes,
    pseudoElements: [
      { originNode: parent, pseudo: '::before', layoutBox: { x: 180, y: 120, width: 60, height: 60 }, content: '""', order: 0 },
    ],
  };
  const baked = bakeCssTextsToPrecompiledTable(rules);
  assert.throws(
    () => buildPlan(fixture, baked),
    (err) => {
      assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError, got ${err && err.name}`);
      assert.equal(err.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE);
      assert.equal(err.feature, 'clip-path-descendants');
      assert.equal(err.clippedNodeId, parent.nodeId);
      assert.equal(err.descendantNodeId, parent.nodeId);
      assert.equal(err.descendantKind, 'pseudo');
      return true;
    },
    'clipped pseudo descendant with its own clip-path must fail closed',
  );
});

// ---------------------------------------------------------------------------
// 7. Pseudo-only paint under a clipped descendant carrying its own clip-path
//    fails closed (M307 review P1-1, repro F)
// ---------------------------------------------------------------------------

test('M307 fail-closed: clipped descendant whose only paint is an unclipped ::before is rejected', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const parent = el('div', 'parent');
  const child = el('div', 'child');
  root.childNodes.push(parent);
  parent.parentNode = root;
  parent.childNodes.push(child);
  child.parentNode = parent;

  const rules = [
    '.root { width: 300px; height: 200px; }',
    '.parent { width: 100px; height: 80px; background-color: rgb(17, 17, 17); clip-path: polygon(0 0, 100% 0, 0 100%); }',
    '.child { width: 50px; height: 20px; clip-path: polygon(0 0, 50% 0, 50% 100%, 0 100%); }',
    '.child::before { content: ""; display: block; width: 60px; height: 60px; background-color: rgb(255, 0, 0); }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [parent, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 0, y: 0, width: 50, height: 20 }],
  ]);
  const fixture = {
    root,
    boxes,
    pseudoElements: [
      { originNode: child, pseudo: '::before', layoutBox: { x: 180, y: 120, width: 60, height: 60 }, content: '""', order: 0 },
    ],
  };
  const baked = bakeCssTextsToPrecompiledTable(rules);
  assert.throws(
    () => buildPlan(fixture, baked),
    (err) => {
      assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError, got ${err && err.name}`);
      assert.equal(err.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE);
      assert.equal(err.feature, 'clip-path-descendants');
      assert.equal(err.clippedNodeId, parent.nodeId);
      assert.equal(err.descendantNodeId, child.nodeId);
      assert.equal(err.descendantKind, 'element');
      return true;
    },
    'pseudo-only paint under a clipped descendant must fail closed',
  );
});

// ---------------------------------------------------------------------------
// 8. Plain pseudo descendant without its own clip-path still renders with the
//    ancestor clip slot (kernel inherits the ancestor shape onto pseudo items)
// ---------------------------------------------------------------------------

test('M307 kernel output: plain ::before under a clipped parent carries the ancestor clip slot', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const parent = el('div', 'parent');
  root.childNodes.push(parent);
  parent.parentNode = root;

  const rules = [
    '.root { width: 300px; height: 200px; }',
    '.parent { width: 100px; height: 80px; background-color: rgb(17, 17, 17); clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%); }',
    '.parent::before { content: ""; display: block; width: 60px; height: 60px; background-color: rgb(255, 0, 0); }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [parent, { x: 10, y: 20, width: 100, height: 80 }],
  ]);
  const fixture = {
    root,
    boxes,
    pseudoElements: [
      { originNode: parent, pseudo: '::before', layoutBox: { x: 10, y: 20, width: 60, height: 60 }, content: '""', order: 0 },
    ],
  };
  const baked = bakeCssTextsToPrecompiledTable(rules);
  const { out } = buildPlan(fixture, baked);

  const parentItems = itemsByNodeId(out, parent.nodeId).filter((item) => item.pseudo === undefined);
  const pseudoItems = out.items.filter((item) => item.pseudo === '::before');
  assert.ok(parentItems.length >= 1, 'parent paints');
  assert.ok(pseudoItems.length >= 1, 'plain pseudo paints');
  for (const item of pseudoItems) {
    assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'plain pseudo carries the kernel clip flag');
  }
  assert.equal(
    Math.round(pseudoItems[0].auxHandle),
    Math.round(parentItems[0].auxHandle),
    'plain pseudo shares the ancestor clip slot',
  );
  assert.deepEqual(
    polygonPoints(out, pseudoItems[0]),
    [
      { x: 10, y: 20 },
      { x: 110, y: 20 },
      { x: 110, y: 100 },
      { x: 10, y: 100 },
    ],
    'plain pseudo resolves to the ancestor polygon geometry',
  );
});

test('M307 fail-closed: painting text descendant under a clipped parent is rejected', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const parent = el('div', 'parent');
  const text = {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: parent,
    childNodes: [],
    textContent: 'HELLO WORLD',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  root.childNodes.push(parent);
  parent.parentNode = root;
  parent.childNodes.push(text);

  const rules = [
    '.root { width: 300px; height: 200px; }',
    '.parent { width: 100px; height: 80px; margin: 10px 0 0 20px; background-color: rgb(17, 17, 17); clip-path: polygon(0 0, 100% 0, 0 100%); color: rgb(255, 255, 255); font-size: 20px; }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [parent, { x: 20, y: 10, width: 100, height: 80 }],
    [text, { x: 20, y: 20, width: 200, height: 20 }],
  ]);
  const fixture = { root, boxes, textRunsProvider: TEXT_PROVIDER };
  const baked = bakeCssTextsToPrecompiledTable(rules);
  assert.throws(
    () => buildPlan(fixture, baked),
    (err) => {
      assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError, got ${err && err.name}`);
      assert.equal(err.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE);
      assert.equal(err.feature, 'clip-path-descendants');
      assert.equal(err.clippedNodeId, parent.nodeId);
      assert.equal(err.descendantNodeId, text.nodeId);
      assert.equal(err.descendantKind, 'text');
      return true;
    },
    'painting text descendant must fail closed (kernel would clip glyphs to a viewport triangle)',
  );
});
