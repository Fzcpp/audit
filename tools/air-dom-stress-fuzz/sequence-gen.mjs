/**
 * DOMP0FUZZ deterministic DOM/CSS/event mutation sequence generator (pure JS).
 *
 * No `node:` imports: both Node tests and any browser-side harness may import this module.
 * `generateSequence(seed, { length })` returns a JSON-serialisable array of steps
 * `{ op, target?, args? }` whose logical node ids are n0..nK (initial tree n0..n23).
 *
 * The generator maintains a lightweight model of the node tree (parent id + child id
 * arrays) so it never emits a step that would throw in a conforming DOM:
 *   - append / insertBefore / replace never place a node inside itself or its descendants,
 *   - insertBefore refs are always current children of the target parent (or null),
 *   - replace never uses a node from the old child's subtree as the replacement,
 *   - child / parent targets always exist in the model (detached nodes remain in the map
 *     and may be re-attached later),
 *   - created nodes are attached to the root n0 immediately and capped at MAX_MODEL_NODES.
 *
 * The same generator output is replayed byte-for-byte by the fixture app.js executor
 * (original Chrome document and audit VirtualDocument arms).
 */

export const INITIAL_NODE_COUNT = 24;
export const MAX_MODEL_NODES = 84;
export const DEFAULT_SEQUENCE_LENGTH = 200;

export const TAG_POOL = Object.freeze(['div', 'span', 'p', 'button', 'section']);

export const CLASS_POOL = Object.freeze([
  'c-red',
  'c-wide',
  'c-flex-col',
  'c-pad',
  'c-hide',
  'c-border',
  'c-rounded',
  'c-abs',
  'c-op',
]);

/** Computed-style keys captured and compared on both arms (16 keys). */
export const STYLE_KEYS = Object.freeze([
  'display',
  'position',
  'color',
  'background-color',
  'font-size',
  'line-height',
  'margin-top',
  'margin-left',
  'padding-top',
  'padding-left',
  'border-top-width',
  'border-top-style',
  'opacity',
  'transform',
  'flex-direction',
  'z-index',
]);

export const TEXT_POOL = Object.freeze([
  '甲',
  '乙',
  '丙丁',
  '测试',
  '文本节点',
  'ABC',
  'xyz',
  '12345',
  'v2.1',
  'a-b_c',
  '你好，世界！',
  '(测试)',
  'foo bar',
  '节点-07',
  '数据=42',
  '',
]);

export const ATTR_NAMES = Object.freeze(['class', 'data-x', 'title', 'aria-label']);

export const ATTR_VALUES = Object.freeze({
  class: Object.freeze([
    '',
    'c-red',
    'c-wide c-pad',
    'c-flex-col c-border',
    'c-rounded c-op',
    'c-hide',
    'c-abs c-red',
    'c-pad c-pad',
  ]),
  'data-x': Object.freeze(['v1', 'v2', 'x-07', '42', 'a b', '']),
  title: Object.freeze(['标题', '提示', 'ti-tle', 'v1.0', '']),
  'aria-label': Object.freeze(['标签', '动作', 'label-a', '按钮 1', '']),
});

/**
 * Inline style (property, value) pool. Property names are kebab-case (valid in both the
 * native CSSOM setProperty and the audit Rust inline kernel). Every pair is validated to
 * be accepted by both engines' CSS property parsers before being emitted.
 */
export const STYLE_PAIRS = Object.freeze([
  Object.freeze(['width', '64px']),
  Object.freeze(['width', '140px']),
  Object.freeze(['width', 'auto']),
  Object.freeze(['height', '24px']),
  Object.freeze(['height', '48px']),
  Object.freeze(['height', 'auto']),
  Object.freeze(['padding-top', '4px']),
  Object.freeze(['padding-top', '10px']),
  Object.freeze(['padding-left', '6px']),
  Object.freeze(['padding-left', '12px']),
  Object.freeze(['margin-top', '3px']),
  Object.freeze(['margin-top', '9px']),
  Object.freeze(['margin-left', '5px']),
  Object.freeze(['margin-left', '14px']),
  Object.freeze(['background-color', '#336699']),
  Object.freeze(['background-color', 'rgb(40, 90, 140)']),
  Object.freeze(['background-color', 'rgba(20, 40, 60, 0.5)']),
  Object.freeze(['color', '#ffaa00']),
  Object.freeze(['color', 'rgb(200, 210, 220)']),
  Object.freeze(['font-size', '12px']),
  Object.freeze(['font-size', '14px']),
  Object.freeze(['line-height', '16px']),
  Object.freeze(['line-height', '20px']),
  Object.freeze(['display', 'block']),
  Object.freeze(['display', 'flex']),
  Object.freeze(['display', 'none']),
  Object.freeze(['display', 'inline-block']),
  Object.freeze(['flex-direction', 'row']),
  Object.freeze(['flex-direction', 'column']),
  Object.freeze(['justify-content', 'flex-start']),
  Object.freeze(['justify-content', 'center']),
  Object.freeze(['justify-content', 'space-between']),
  Object.freeze(['align-items', 'flex-start']),
  Object.freeze(['align-items', 'center']),
  Object.freeze(['align-items', 'stretch']),
  Object.freeze(['gap', '4px']),
  Object.freeze(['gap', '8px']),
  Object.freeze(['border-radius', '4px']),
  Object.freeze(['border-radius', '8px']),
  Object.freeze(['border-top-width', '2px']),
  Object.freeze(['border-top-width', '0px']),
  Object.freeze(['border-top-style', 'solid']),
  Object.freeze(['border-top-style', 'none']),
  Object.freeze(['position', 'static']),
  Object.freeze(['position', 'relative']),
  Object.freeze(['position', 'absolute']),
  Object.freeze(['top', '4px']),
  Object.freeze(['top', '12px']),
  Object.freeze(['top', 'auto']),
  Object.freeze(['left', '8px']),
  Object.freeze(['left', '20px']),
  Object.freeze(['left', 'auto']),
  Object.freeze(['opacity', '0.5']),
  Object.freeze(['opacity', '1']),
  Object.freeze(['transform', 'translate(8px, 4px)']),
  Object.freeze(['transform', 'none']),
  Object.freeze(['overflow', 'hidden']),
  Object.freeze(['overflow', 'visible']),
  Object.freeze(['z-index', '1']),
  Object.freeze(['z-index', '5']),
  Object.freeze(['z-index', 'auto']),
]);

export const STYLE_PROPS = Object.freeze(
  Array.from(new Set(STYLE_PAIRS.map(([prop]) => prop))),
);

/**
 * Initial fixture tree (n0..n23, 24 nodes, root + 3 nested levels).
 * Format: [id, tag, className, text, children[]].
 * The fixture app.js embeds the exact same JSON in `INITIAL_TREE_JSON`.
 */
export const INITIAL_TREE = Object.freeze([
  ['n0', 'div', '', '', [
    ['n1', 'section', 'c-flex-col', '', [
      ['n2', 'div', 'c-pad', '', [
        ['n3', 'span', '', '甲', []],
        ['n4', 'span', '', '乙', []],
        ['n5', 'p', '', '丙丁', []],
      ]],
      ['n6', 'div', 'c-wide', '', [
        ['n7', 'button', '', '按钮', []],
        ['n8', 'span', '', '文本八', []],
        ['n9', 'div', 'c-rounded c-border', '', [
          ['n10', 'span', '', '深层十', []],
          ['n11', 'p', '', '深层十一', []],
        ]],
      ]],
      ['n12', 'section', '', '', [
        ['n13', 'p', '', '十三', []],
        ['n14', 'div', '', '', [
          ['n15', 'span', '', '十五', []],
          ['n16', 'button', '', '十六', []],
        ]],
      ]],
    ]],
    ['n17', 'div', 'c-flex-col', '', [
      ['n18', 'span', '', '十八', []],
      ['n19', 'p', '', '十九', []],
      ['n20', 'div', 'c-pad', '', [
        ['n21', 'span', '', '廿一', []],
        ['n22', 'button', '', '廿二', []],
      ]],
    ]],
    ['n23', 'p', '', '尾节点', []],
  ]],
]);

export const INITIAL_TREE_JSON = JSON.stringify(INITIAL_TREE);

/** Mulberry32 PRNG: deterministic 32-bit seeded generator returning [0, 1). */
export function createRng(seed) {
  let a = Number(seed);
  if (!Number.isFinite(a)) a = 0;
  a = a >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createModel() {
  const nodes = new Map();
  const addNode = (spec) => {
    const [id, tag, className, text, children] = spec;
    const node = { id, tag, parent: null, children: [] };
    nodes.set(id, node);
    for (const child of children || []) {
      const childNode = addNode(child);
      childNode.parent = id;
      node.children.push(childNode.id);
    }
    return node;
  };
  addNode(INITIAL_TREE[0]);
  return { nodes, rootId: 'n0', nextId: INITIAL_NODE_COUNT, createdCount: 0 };
}

function isAncestor(model, ancestorId, nodeId) {
  let cur = model.nodes.get(nodeId);
  let guard = 0;
  while (cur && cur.parent !== null && guard < 4096) {
    if (cur.parent === ancestorId) return true;
    cur = model.nodes.get(cur.parent);
    guard += 1;
  }
  return false;
}

function detach(model, id) {
  const node = model.nodes.get(id);
  if (!node || node.parent === null) return;
  const parent = model.nodes.get(node.parent);
  if (parent) {
    const idx = parent.children.indexOf(id);
    if (idx >= 0) parent.children.splice(idx, 1);
  }
  node.parent = null;
}

function modelApply(model, step) {
  const { op, target, args } = step;
  switch (op) {
    case 'create': {
      const [tag] = args;
      const node = { id: target, tag, parent: null, children: [] };
      model.nodes.set(target, node);
      const root = model.nodes.get(model.rootId);
      node.parent = root.id;
      root.children.push(target);
      model.createdCount += 1;
      return;
    }
    case 'append': {
      const childId = args[0];
      detach(model, childId);
      const parent = model.nodes.get(target);
      const child = model.nodes.get(childId);
      parent.children.push(childId);
      child.parent = target;
      return;
    }
    case 'insertBefore': {
      const childId = args[0];
      const refId = args[1];
      detach(model, childId);
      const parent = model.nodes.get(target);
      const child = model.nodes.get(childId);
      if (refId === null || refId === undefined) {
        parent.children.push(childId);
      } else {
        const idx = parent.children.indexOf(refId);
        if (idx < 0) {
          parent.children.push(childId);
        } else {
          parent.children.splice(idx, 0, childId);
        }
      }
      child.parent = target;
      return;
    }
    case 'remove': {
      detach(model, target);
      return;
    }
    case 'replace': {
      const oldId = args[0];
      const newId = args[1];
      detach(model, newId);
      const parent = model.nodes.get(target);
      const idx = parent.children.indexOf(oldId);
      const oldNode = model.nodes.get(oldId);
      const newNode = model.nodes.get(newId);
      if (idx >= 0) {
        parent.children.splice(idx, 1, newId);
        newNode.parent = target;
        oldNode.parent = null;
      } else {
        parent.children.push(newId);
        newNode.parent = target;
        oldNode.parent = null;
      }
      return;
    }
    case 'text': {
      const node = model.nodes.get(target);
      if (!node) return;
      for (const childId of node.children) {
        const child = model.nodes.get(childId);
        if (child) child.parent = null;
      }
      node.children = [];
      return;
    }
    default:
      return;
  }
}

function weightedPick(rng, entries) {
  let total = 0;
  for (const [, weight] of entries) total += weight;
  let r = rng() * total;
  for (const [name, weight] of entries) {
    r -= weight;
    if (r < 0) return name;
  }
  return entries[entries.length - 1][0];
}

function randomNodeId(model, rng, predicate, exclude) {
  const ids = [];
  for (const id of model.nodes.keys()) {
    if (exclude && exclude.has(id)) continue;
    if (predicate(id, model.nodes.get(id))) ids.push(id);
  }
  if (ids.length === 0) return null;
  return ids[Math.floor(rng() * ids.length)];
}

function randomClassName(rng) {
  const count = rng() < 0.35 ? 0 : (rng() < 0.7 ? 1 : 2);
  const picked = [];
  for (let i = 0; i < count; i += 1) {
    const token = CLASS_POOL[Math.floor(rng() * CLASS_POOL.length)];
    if (!picked.includes(token)) picked.push(token);
  }
  return picked.join(' ');
}

function isSafeChildForParent(model, parentId, childId) {
  if (childId === parentId) return false;
  if (childId === model.rootId) return false;
  if (isAncestor(model, childId, parentId)) return false;
  return true;
}

const WEIGHTED_OPS = Object.freeze([
  ['create', 8],
  ['append', 10],
  ['insertBefore', 10],
  ['remove', 8],
  ['replace', 7],
  ['text', 11],
  ['attr', 6],
  ['rmAttr', 4],
  ['classAdd', 8],
  ['classRemove', 6],
  ['classToggle', 6],
  ['style', 11],
  ['eventClick', 6],
]);

function tryGenerateStep(model, op, rng) {
  switch (op) {
    case 'create': {
      if (model.nodes.size >= MAX_MODEL_NODES) return null;
      const tag = TAG_POOL[Math.floor(rng() * TAG_POOL.length)];
      const className = randomClassName(rng);
      const text = TEXT_POOL[Math.floor(rng() * TEXT_POOL.length)];
      const id = `n${model.nextId}`;
      model.nextId += 1;
      return { op: 'create', target: id, args: [tag, className, text] };
    }
    case 'append': {
      const parentId = randomNodeId(model, rng, () => true, null);
      if (parentId === null) return null;
      const childId = randomNodeId(model, rng, (id) => isSafeChildForParent(model, parentId, id), null);
      if (childId === null) return null;
      return { op: 'append', target: parentId, args: [childId] };
    }
    case 'insertBefore': {
      const parentId = randomNodeId(model, rng, () => true, null);
      if (parentId === null) return null;
      const parent = model.nodes.get(parentId);
      const childId = randomNodeId(model, rng, (id) => isSafeChildForParent(model, parentId, id), null);
      if (childId === null) return null;
      let refId = null;
      const candidates = parent.children.filter((id) => id !== childId);
      if (candidates.length > 0 && rng() < 0.7) {
        refId = candidates[Math.floor(rng() * candidates.length)];
      }
      return { op: 'insertBefore', target: parentId, args: [childId, refId] };
    }
    case 'remove': {
      const childId = randomNodeId(model, rng, (id, node) => node.parent !== null, null);
      if (childId === null) return null;
      return { op: 'remove', target: childId };
    }
    case 'replace': {
      const parentId = randomNodeId(model, rng, (id, node) => node.children.length > 0, null);
      if (parentId === null) return null;
      const parent = model.nodes.get(parentId);
      const oldId = parent.children[Math.floor(rng() * parent.children.length)];
      const newId = randomNodeId(model, rng, (id) => {
        if (id === oldId) return false;
        if (id === parentId) return false;
        if (id === model.rootId) return false;
        if (isAncestor(model, oldId, id)) return false;
        if (isAncestor(model, id, parentId)) return false;
        return true;
      }, null);
      if (newId === null) return null;
      return { op: 'replace', target: parentId, args: [oldId, newId] };
    }
    case 'text': {
      const id = randomNodeId(model, rng, () => true, null);
      if (id === null) return null;
      const text = TEXT_POOL[Math.floor(rng() * TEXT_POOL.length)];
      return { op: 'text', target: id, args: [text] };
    }
    case 'attr': {
      const id = randomNodeId(model, rng, () => true, null);
      if (id === null) return null;
      const name = ATTR_NAMES[Math.floor(rng() * ATTR_NAMES.length)];
      const values = ATTR_VALUES[name];
      const value = values[Math.floor(rng() * values.length)];
      return { op: 'attr', target: id, args: [name, value] };
    }
    case 'rmAttr': {
      const id = randomNodeId(model, rng, () => true, null);
      if (id === null) return null;
      const name = ATTR_NAMES[Math.floor(rng() * ATTR_NAMES.length)];
      return { op: 'rmAttr', target: id, args: [name] };
    }
    case 'classAdd':
    case 'classRemove':
    case 'classToggle': {
      const id = randomNodeId(model, rng, () => true, null);
      if (id === null) return null;
      const token = CLASS_POOL[Math.floor(rng() * CLASS_POOL.length)];
      return { op, target: id, args: [token] };
    }
    case 'style': {
      const id = randomNodeId(model, rng, () => true, null);
      if (id === null) return null;
      if (rng() < 0.18) {
        const prop = STYLE_PROPS[Math.floor(rng() * STYLE_PROPS.length)];
        return { op: 'style', target: id, args: [prop, ''] };
      }
      const pair = STYLE_PAIRS[Math.floor(rng() * STYLE_PAIRS.length)];
      return { op: 'style', target: id, args: [pair[0], pair[1]] };
    }
    case 'eventClick': {
      const id = randomNodeId(model, rng, () => true, null);
      if (id === null) return null;
      return { op: 'eventClick', target: id };
    }
    default:
      return null;
  }
}

/**
 * Generate a deterministic sequence of DOM/CSS/event mutation steps.
 * @param {number} seed
 * @param {{ length?: number }} [options]
 * @returns {Array<{op: string, target?: string, args?: Array<any>}>}
 */
export function generateSequence(seed, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const length = Number.isInteger(opts.length) && opts.length >= 0 ? opts.length : DEFAULT_SEQUENCE_LENGTH;
  const rng = createRng(seed);
  const model = createModel();
  const steps = [];
  for (let i = 0; i < length; i += 1) {
    let step = null;
    for (let attempt = 0; attempt < 12 && step === null; attempt += 1) {
      const op = weightedPick(rng, WEIGHTED_OPS);
      step = tryGenerateStep(model, op, rng);
    }
    if (step === null) step = { op: 'eventClick', target: model.rootId };
    modelApply(model, step);
    steps.push(step);
  }
  return steps;
}
