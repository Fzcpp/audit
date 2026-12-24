import { parseSelector, parseAnPlusB } from '../../tools/css-state-compiler/selector-ast.mjs';

export function createRng(initialSeed = 20261224) {
  let state = initialSeed >>> 0;
  return {
    next() {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    },
    int(maxExclusive) {
      return Math.floor(this.next() * maxExclusive);
    },
    pick(arr) {
      return arr[Math.floor(this.next() * arr.length)];
    },
    chance(p) {
      return this.next() < p;
    },
  };
}

export function createElement(tag, options = {}, parent = null) {
  const node = {
    tag: String(tag).toLowerCase(),
    id: options.id != null ? String(options.id) : null,
    classes: Array.isArray(options.classes) ? options.classes.slice() : String(options.classes || '').split(/\s+/).filter(Boolean),
    attrs: { ...(options.attrs || {}) },
    pseudoStates: { ...(options.pseudoStates || {}) },
    children: [],
    parent,
    text: options.text !== undefined ? String(options.text) : '',
  };
  if (node.id !== null && node.attrs.id === undefined) node.attrs.id = node.id;
  if (node.classes.length > 0 && node.attrs.class === undefined) node.attrs.class = node.classes.join(' ');
  return node;
}

export function appendChild(parent, child) {
  child.parent = parent;
  parent.children.push(child);
  return child;
}

export function elementChildren(node) {
  return node.parent ? node.parent.children : [node];
}

export function prevElementSiblings(node) {
  const sibs = elementChildren(node);
  const idx = sibs.indexOf(node);
  if (idx <= 0) return [];
  return sibs.slice(0, idx).reverse();
}

function matchAttrValueOracle(actual, op, expected) {
  if (actual === undefined || actual === null) return false;
  if (!op) return true;
  const s = String(actual);
  const e = String(expected == null ? '' : expected);
  switch (op) {
    case '=': return s === e;
    case '~=': return e.length > 0 && !/\s/.test(e) && s.split(/\s+/).includes(e);
    case '|=': return s === e || s.startsWith(`${e}-`);
    case '^=': return e.length > 0 && s.startsWith(e);
    case '$=': return e.length > 0 && s.endsWith(e);
    case '*=': return e.length > 0 && s.includes(e);
    case '!=': return s !== e;
    case '!~': return e.length > 0 && !/\s/.test(e) && !s.split(/\s+/).includes(e);
    default: return false;
  }
}

function matchNthOracle(a, b, pos) {
  if (pos <= 0) return false;
  if (a === 0) return pos === b;
  return a > 0 ? (pos - b >= 0 && (pos - b) % a === 0) : (pos - b <= 0 && (pos - b) % a === 0);
}

function typeSiblings(node) {
  return elementChildren(node).filter((n) => n.tag === node.tag);
}

function getAttrForOracle(node, name) {
  const lower = String(name).toLowerCase();
  if (lower === 'class') return node.classes.length > 0 ? node.classes.join(' ') : node.attrs.class;
  if (lower === 'id') return node.id !== null ? node.id : node.attrs.id;
  return node.attrs[lower] !== undefined ? node.attrs[lower] : node.attrs[name];
}

export function oracleMatchesCompound(node, comp) {
  if (!node || node._pseudo) return false;
  if (comp.tag && comp.tag !== '*' && node.tag !== String(comp.tag).toLowerCase()) return false;
  if (comp.id !== null && comp.id !== undefined && comp.id !== '') {
    if (getAttrForOracle(node, 'id') !== comp.id) return false;
  }
  for (const cls of comp.classes) {
    if (!node.classes.includes(cls)) return false;
  }
  for (const attr of comp.attributes) {
    if (!matchAttrValueOracle(getAttrForOracle(node, attr.name), attr.op, attr.value)) return false;
  }
  for (const p of comp.pseudoClasses) {
    const name = p.name;
    if (name === 'not') {
      if (p.selectors.some((sub) => oracleMatchesChain(node, sub))) return false;
    } else if (name === 'is' || name === 'where') {
      if (!p.selectors.some((sub) => oracleMatchesChain(node, sub))) return false;
    } else if (['hover', 'active', 'focus', 'checked', 'disabled', 'focus-visible', 'focus-within'].includes(name)) {
      if (node.pseudoStates[name] !== true) return false;
    } else if (name === 'enabled') {
      if (node.pseudoStates.disabled === true) return false;
    } else if (name === 'first-child') {
      const sibs = elementChildren(node);
      if (sibs[0] !== node) return false;
    } else if (name === 'last-child') {
      const sibs = elementChildren(node);
      if (sibs[sibs.length - 1] !== node) return false;
    } else if (name === 'only-child') {
      if (elementChildren(node).length !== 1) return false;
    } else if (name === 'nth-child') {
      const sibs = elementChildren(node);
      const { a, b } = parseAnPlusB(p.arg);
      if (!matchNthOracle(a, b, sibs.indexOf(node) + 1)) return false;
    } else if (name === 'nth-last-child') {
      const sibs = elementChildren(node);
      const { a, b } = parseAnPlusB(p.arg);
      if (!matchNthOracle(a, b, sibs.length - sibs.indexOf(node))) return false;
    } else if (name === 'empty') {
      if (node.children.length > 0 || (node.text && node.text.length > 0)) return false;
    } else if (name === 'root') {
      if (node.parent) return false;
    } else if (name === 'first-of-type') {
      if (typeSiblings(node)[0] !== node) return false;
    } else if (name === 'last-of-type') {
      const t = typeSiblings(node);
      if (t[t.length - 1] !== node) return false;
    } else if (name === 'only-of-type') {
      if (typeSiblings(node).length !== 1) return false;
    } else {
      throw new Error(`mini-dom oracle: unsupported pseudo-class :${name}`);
    }
  }
  return true;
}

export function oracleMatchesChain(node, chain) {
  if (!chain || chain.length === 0) return false;
  if (!oracleMatchesCompound(node, chain[chain.length - 1])) return false;
  if (chain.length === 1) return true;
  const comb = chain[chain.length - 2];
  const left = chain.slice(0, -2);
  if (comb === '>') return node.parent ? oracleMatchesChain(node.parent, left) : false;
  if (comb === ' ') {
    let p = node.parent;
    while (p) {
      if (oracleMatchesChain(p, left)) return true;
      p = p.parent;
    }
    return false;
  }
  if (comb === '+') {
    const prev = prevElementSiblings(node);
    return prev.length > 0 ? oracleMatchesChain(prev[0], left) : false;
  }
  if (comb === '~') {
    return prevElementSiblings(node).some((sib) => oracleMatchesChain(sib, left));
  }
  return false;
}

export function oracleMatchesSelectorList(node, selectorText) {
  const ast = parseSelector(selectorText);
  return ast.selectors.some((chain) => oracleMatchesChain(node, chain));
}

function summarizeNode(node, includePrevChain = true) {
  const summary = {
    tag: node.tag,
    classes: node.classes.slice(),
    attrs: { ...node.attrs },
    pseudoStates: { ...node.pseudoStates },
  };
  if (includePrevChain) {
    const sibs = elementChildren(node);
    summary.prevSiblings = prevElementSiblings(node).map((sib) => summarizeNode(sib, true));
    summary.prevSiblingsFromNearest = true;
    summary.structural = {
      index: node.parent ? sibs.indexOf(node) + 1 : 1,
      siblingCount: node.parent ? sibs.length : 1,
      hasChildren: node.children.length > 0,
      hasText: Boolean(node.text && node.text.length > 0),
    };
  }
  return summary;
}

export function buildStateContext(node, options = {}) {
  const sibs = elementChildren(node);
  const ancestors = [];
  let p = node.parent;
  while (p) {
    ancestors.push(summarizeNode(p, true));
    p = p.parent;
  }
  const ctx = {
    self: summarizeNode(node, false),
    ancestors,
    structural: {
      index: node.parent ? sibs.indexOf(node) + 1 : 1,
      siblingCount: node.parent ? sibs.length : 1,
      hasChildren: node.children.length > 0,
      hasText: Boolean(node.text && node.text.length > 0),
    },
  };
  const includePrev = options.includePrevSiblings !== false;
  if (includePrev) {
    ctx.prevSiblings = prevElementSiblings(node).map((sib) => summarizeNode(sib, true));
    ctx.prevSiblingsFromNearest = true;
  }
  return ctx;
}

export function flattenTree(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    out.push(cur);
    for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i]);
  }
  return out;
}

export function generateRandomTree(rng, options = {}) {
  const tags = options.tags || ['div', 'li', 'span', 'button', 'section', 'ul'];
  const classes = options.classes || ['card', 'is-selected', 'disabled', 'item', 'deck', 'editing', 'icon', 'pill', 'active', 'list'];
  const rarityValues = ['common', 'rare', 'epic', 'legendary'];
  const titleValues = ['a>b,c', 'hello', '', 'x-y', 'foo bar'];

  function build(parent, depth) {
    const cls = classes.filter(() => rng.chance(0.22));
    const attrs = {};
    if (rng.chance(0.35)) attrs['data-rarity'] = rng.pick(rarityValues);
    if (rng.chance(0.25)) attrs.title = rng.pick(titleValues);
    if (rng.chance(0.25)) attrs['data-kind'] = rng.pick(['card', 'pill', 'icon']);
    const pseudoStates = {};
    for (const ps of ['hover', 'active', 'focus', 'disabled', 'checked']) {
      if (rng.chance(0.2)) pseudoStates[ps] = true;
    }
    const node = createElement(rng.pick(tags), {
      classes: cls,
      attrs,
      pseudoStates,
      text: rng.chance(0.55) ? '' : 'txt',
    }, parent);
    if (depth < (options.maxDepth || 3) && rng.chance(0.78)) {
      const count = rng.int(4);
      for (let i = 0; i < count; i += 1) node.children.push(build(node, depth + 1));
    }
    return node;
  }

  return build(null, 0);
}
