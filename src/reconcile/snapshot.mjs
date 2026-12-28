// Pure helpers over virtual trees produced by skeleton.mjs / reconcile.mjs:
// stable fingerprints (with caller-supplied slot projection), node reference
// extraction and tree statistics. No host or DOM dependencies.

import { parseInlineStyle, sha256Hex } from './skeleton.mjs';

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function enc(value) {
  const s = String(value == null ? '' : value);
  return `${s.length}:${s}`;
}

function rawTagName(node) {
  if (!node) return '';
  if (typeof node.tag === 'string' && node.tag) return node.tag.toLowerCase();
  if (typeof node.tagName === 'string' && node.tagName) return node.tagName.toLowerCase();
  return '';
}

function isCommentNode(node) {
  if (!node) return false;
  if (node.type === 'comment' || node.nodeType === 8) return true;
  return rawTagName(node) === '#comment';
}

function isTextNode(node) {
  if (!node || isCommentNode(node)) return false;
  if (node.type === 'text' || node.nodeType === 3) return true;
  return rawTagName(node) === '#text';
}

function isElementNode(node) {
  if (!node || isCommentNode(node) || isTextNode(node)) return false;
  return node.type === 'element' || node.nodeType === 1;
}

function elementTagOf(node) {
  const tag = rawTagName(node);
  return tag && tag[0] !== '#' ? tag : '';
}

function textValueOf(node) {
  if (!node) return '';
  if (typeof node.data === 'string') return node.data;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  if (node.text !== undefined) return String(node.text);
  if (typeof node.textContent === 'string') return node.textContent;
  return '';
}

function attrsOf(node) {
  const src = node && node.attrs && typeof node.attrs === 'object' ? node.attrs : null;
  if (!src) return {};
  if (!Object.prototype.hasOwnProperty.call(src, 'class') && !Object.prototype.hasOwnProperty.call(src, 'style')) return src;
  const out = {};
  for (const name of Object.keys(src)) {
    if (name === 'class' || name === 'style') continue;
    Object.defineProperty(out, name, {
      value: src[name], enumerable: true, writable: true, configurable: true,
    });
  }
  return out;
}

function splitClassTokens(text) {
  const out = [];
  const seen = new Set();
  const re = /[^\t\n\f\r ]+/g;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    if (seen.has(m[0])) continue;
    seen.add(m[0]);
    out.push(m[0]);
  }
  return out;
}

function classesOf(node) {
  if (!node) return [];
  if (Array.isArray(node.classes)) return node.classes;
  if (typeof node.classes === 'string') return splitClassTokens(node.classes);
  const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs : null;
  if (attrs && typeof attrs.class === 'string') return splitClassTokens(attrs.class);
  if (typeof node.className === 'string') return splitClassTokens(node.className);
  return [];
}

function styleOf(node) {
  if (!node) return {};
  if (node.style && typeof node.style === 'object') return node.style;
  if (typeof node.style === 'string') return parseInlineStyle(node.style);
  const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs : null;
  if (attrs && typeof attrs.style === 'string') return parseInlineStyle(attrs.style);
  return {};
}

function childrenOf(node) {
  return node && Array.isArray(node.children) ? node.children : [];
}

// Reconcile refuses old trees deeper than MAX_TREE_DEPTH (reconcile.mjs) and
// parser-produced trees stay far shallower, but hand-built trees can be
// arbitrarily deep. Every traversal below is iterative with this hard depth
// cap, so no snapshot helper can overflow the stack, and nodes past the cap
// are simply not visited (no partial counter drift).
const MAX_SNAPSHOT_DEPTH = 10000;

// Iterative pre-order walk over the element/text children of `root`.
// `visit(node, depth, siblingIndex)` fires for each collected node;
// `enter(node, depth)` / `leave(node, depth)` bracket element descent so
// callers can maintain path-scoped state. Returns false when `visit` or
// `enter` returns false (early stop for findNodeById). Cyclic or shared
// (aliased) subtrees are visited once per reachability path, matching the
// pre-existing recursive behaviour on such trees; the depth cap is what
// guarantees termination there. The source tree is only read, never written.
function walkTree(root, { maxDepth = MAX_SNAPSHOT_DEPTH, visit = null, enter = null, leave = null } = {}) {
  if (!root || !Array.isArray(root.children)) return true;
  const stack = [];
  for (let i = root.children.length - 1; i >= 0; i -= 1) {
    stack.push({ kind: 'node', node: root.children[i], depth: 1, index: i });
  }
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.kind === 'leave') {
      if (leave) leave(frame.node, frame.depth);
      continue;
    }
    const { node, depth, index } = frame;
    if (!node || depth > maxDepth || depth > MAX_SNAPSHOT_DEPTH) continue;
    if (visit && visit(node, depth, index) === false) return false;
    if (isElementNode(node)) {
      if (enter && enter(node, depth, index) === false) return false;
      stack.push({ kind: 'leave', node, depth });
      const kids = childrenOf(node);
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        stack.push({ kind: 'node', node: kids[i], depth: depth + 1, index: i });
      }
    } else if (leave) {
      leave(node, depth);
    }
  }
  return true;
}

export function collectNodeRefs(root, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const out = [];
  const elementsOnly = opts.elementsOnly === true;
  const textsOnly = opts.textsOnly === true;
  const maxDepth = opts.maxDepth === undefined ? Infinity : opts.maxDepth;
  if (!root || !Array.isArray(root.children)) return out;
  walkTree(root, {
    maxDepth,
    visit(node) {
      if (!elementsOnly && !textsOnly) out.push(node);
      else if (elementsOnly && isElementNode(node)) out.push(node);
      else if (textsOnly && isTextNode(node)) out.push(node);
    },
  });
  return out;
}

export function collectElementRefs(root, options) {
  const opts = options && typeof options === 'object' ? options : {};
  return collectNodeRefs(root, { ...opts, elementsOnly: true });
}

export function indexNodesById(root, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const map = new Map();
  if (opts.includeRoot === true && root && root.id) map.set(root.id, root);
  for (const node of collectNodeRefs(root)) {
    if (node && typeof node.id === 'string' && node.id) map.set(node.id, node);
  }
  return map;
}

export function findNodeById(root, id) {
  if (!root || !Array.isArray(root.children)) return null;
  let found = null;
  walkTree(root, {
    visit(node) {
      if (node && node.id === id) {
        found = node;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

export function treeStats(root) {
  const stats = { nodes: 0, elements: 0, texts: 0, depth: 0, maxChildren: 0 };
  if (!root || !Array.isArray(root.children)) return freezeStats(stats);
  walkTree(root, {
    visit(node, depth) {
      if (depth > stats.depth) stats.depth = depth;
      if (isTextNode(node)) {
        stats.nodes += 1;
        stats.texts += 1;
      } else if (isElementNode(node)) {
        stats.nodes += 1;
        stats.elements += 1;
        const children = childrenOf(node);
        if (children.length > stats.maxChildren) stats.maxChildren = children.length;
      }
    },
  });
  return freezeStats(stats);
}

// Stats are a point-in-time capture: the returned object is frozen so a
// caller holding it can neither mutate it nor be affected by later source
// tree edits (which need a fresh treeStats call to observe).
function freezeStats(stats) {
  return Object.freeze(stats);
}

export function countNodes(root) {
  return treeStats(root).nodes;
}

export function treeDepth(root) {
  return treeStats(root).depth;
}

// Fingerprint serialization:
//   element -> "E<tag>{A<name>=<value>}{C<class>}{S<prop>=<value>}{N<extra>}(children)"
//   text    -> "T<projected text>"
// All strings are length-prefixed so concatenation is unambiguous. Attributes and
// style declarations are sorted by name and classes are de-duplicated/sorted, so
// attribute order and class order do not change the fingerprint.
export function treeFingerprint(root, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const includeText = opts.includeText !== false;
  const includeAttrs = opts.includeAttrs !== false;
  const includeClasses = opts.includeClasses !== false;
  const includeStyle = opts.includeStyle !== false;
  const includeKey = opts.includeKey === true;
  const projectText = typeof opts.projectText === 'function' ? opts.projectText : null;
  const nodeProject = typeof opts.nodeProject === 'function' ? opts.nodeProject : null;
  const attrFilter = typeof opts.attrFilter === 'function' ? opts.attrFilter : null;
  const classFilter = typeof opts.classFilter === 'function' ? opts.classFilter : null;
  const styleFilter = typeof opts.styleFilter === 'function' ? opts.styleFilter : null;
  // Optional caller-supplied depth bound (default MAX_SNAPSHOT_DEPTH via
  // walkTree), mirroring collectNodeRefs' maxDepth for parity with callers
  // that need a truncated fingerprint. Unknown node types and nodes past the
  // cap contribute nothing, exactly as the recursive version skipped them.
  const maxDepth = opts.maxDepth === undefined ? MAX_SNAPSHOT_DEPTH : opts.maxDepth;

  let out = 'R(';
  const pathStack = [];
  // Legacy path format: `[<siblingIndex>:<ownIndex>]` where siblingIndex is
  // the index of the node's parent element in the parent's sibling list
  // (0 for top-level nodes and for the synthetic root). Track it per depth so
  // callback paths (and therefore fingerprints) stay byte-identical to the
  // recursive implementation.
  const parentIndexByDepth = new Map([[0, 0]]);
  function setParentIndex(depth, index) {
    parentIndexByDepth.set(depth, index);
  }
  function siblingIndexOf(node, depth) {
    const v = parentIndexByDepth.get(depth - 1);
    return v === undefined ? 0 : v;
  }
  walkTree(root, {
    maxDepth,
    enter(node, depth, index) {
      setParentIndex(depth, index);
      const segment = `${elementTagOf(node)}[${siblingIndexOf(node, depth)}:${index}]`;
      const parentPath = pathStack.length > 0 ? pathStack[pathStack.length - 1] : '';
      const path = `${parentPath}/${segment}`;
      pathStack.push(path);
      writeElement(node, path);
      return undefined;
    },
    visit(node, depth, index) {
      if (isElementNode(node)) return undefined;
      if (!isTextNode(node)) return undefined;
      const parentPath = pathStack.length > 0 ? pathStack[pathStack.length - 1] : '';
      const path = `${parentPath}/#text[${siblingIndexOf(node, depth)}:${index}]`;
      writeText(node, path);
      return undefined;
    },
    leave(node, depth) {
      if (!isElementNode(node)) return;
      out += ')';
      pathStack.pop();
    },
  });
  out += ')';
  return `fp_${sha256Hex(out).slice(0, 32)}`;

  function writeText(node, path) {
    if (!includeText) {
      out += 'T{}';
      return;
    }
    let text = textValueOf(node);
    if (projectText) {
      const projected = projectText(text, node, path);
      text = projected == null ? '' : String(projected);
    }
    out += `T{${enc(text)}}`;
  }

  function writeElement(node, path) {
    out += `E${enc(elementTagOf(node))}`;
    if (includeKey && node.key != null) out += `K{${enc(node.key)}}`;
    if (includeAttrs) {
      const attrs = attrsOf(node);
      const names = Object.keys(attrs).sort(codeUnitCompare);
      for (const name of names) {
        if (attrFilter && !attrFilter(name, attrs[name], node, path)) continue;
        out += `A{${enc(name)}=${enc(attrs[name])}}`;
      }
    }
    if (includeClasses) {
      const classes = Array.from(new Set(classesOf(node)));
      if (classFilter) {
        for (let i = classes.length - 1; i >= 0; i -= 1) {
          if (!classFilter(classes[i], node, path)) classes.splice(i, 1);
        }
      }
      classes.sort(codeUnitCompare);
      for (const cls of classes) out += `C{${enc(cls)}}`;
    }
    if (includeStyle) {
      const style = styleOf(node);
      const names = Object.keys(style).sort(codeUnitCompare);
      for (const name of names) {
        if (styleFilter && !styleFilter(name, style[name], node, path)) continue;
        out += `S{${enc(name)}=${enc(style[name])}}`;
      }
    }
    if (nodeProject) {
      const extra = nodeProject(node, path);
      if (extra != null) out += `N{${enc(extra)}}`;
    }
    out += '(';
  }
}
