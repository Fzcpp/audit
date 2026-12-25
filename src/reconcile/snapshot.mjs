// Pure helpers over virtual trees produced by skeleton.mjs / reconcile.mjs:
// stable fingerprints (with caller-supplied slot projection), node reference
// extraction and tree statistics. No host or DOM dependencies.

import { sha256Hex } from './skeleton.mjs';

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function enc(value) {
  const s = String(value == null ? '' : value);
  return `${s.length}:${s}`;
}

export function collectNodeRefs(root, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const out = [];
  const elementsOnly = opts.elementsOnly === true;
  const textsOnly = opts.textsOnly === true;
  const maxDepth = opts.maxDepth === undefined ? Infinity : opts.maxDepth;
  if (!root || !Array.isArray(root.children)) return out;
  const visit = (node, depth) => {
    if (!node || depth > maxDepth) return;
    if (!elementsOnly && !textsOnly) out.push(node);
    else if (elementsOnly && node.type === 'element') out.push(node);
    else if (textsOnly && node.type === 'text') out.push(node);
    if (node.type === 'element' && Array.isArray(node.children)) {
      for (const child of node.children) visit(child, depth + 1);
    }
  };
  for (const child of root.children) visit(child, 1);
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
  for (const node of collectNodeRefs(root)) {
    if (node && node.id === id) return node;
  }
  return null;
}

export function treeStats(root) {
  const stats = { nodes: 0, elements: 0, texts: 0, depth: 0, maxChildren: 0 };
  if (!root || !Array.isArray(root.children)) return stats;
  const visit = (node, depth) => {
    if (!node) return;
    if (depth > stats.depth) stats.depth = depth;
    if (node.type === 'text') {
      stats.nodes += 1;
      stats.texts += 1;
      return;
    }
    if (node.type === 'element') {
      stats.nodes += 1;
      stats.elements += 1;
      const children = Array.isArray(node.children) ? node.children : [];
      if (children.length > stats.maxChildren) stats.maxChildren = children.length;
      for (const child of children) visit(child, depth + 1);
    }
  };
  for (const child of root.children) visit(child, 1);
  return stats;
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

  let out = '';
  const visit = (node, path, siblingIndex) => {
    if (!node) return;
    if (node.type === 'text') {
      if (!includeText) {
        out += 'T{}';
        return;
      }
      let text = node.text;
      if (projectText) {
        const projected = projectText(text, node, path);
        text = projected == null ? '' : String(projected);
      }
      out += `T{${enc(text)}}`;
      return;
    }
    if (node.type !== 'element') return;
    out += `E${enc(node.tag)}`;
    if (includeKey && node.key != null) out += `K{${enc(node.key)}}`;
    if (includeAttrs) {
      const attrs = node.attrs || {};
      const names = Object.keys(attrs).sort(codeUnitCompare);
      for (const name of names) {
        if (attrFilter && !attrFilter(name, attrs[name], node, path)) continue;
        out += `A{${enc(name)}=${enc(attrs[name])}}`;
      }
    }
    if (includeClasses) {
      const classes = Array.from(new Set(node.classes || []));
      if (classFilter) {
        for (let i = classes.length - 1; i >= 0; i -= 1) {
          if (!classFilter(classes[i], node, path)) classes.splice(i, 1);
        }
      }
      classes.sort(codeUnitCompare);
      for (const cls of classes) out += `C{${enc(cls)}}`;
    }
    if (includeStyle) {
      const style = node.style || {};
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
    const children = Array.isArray(node.children) ? node.children : [];
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      const childTag = child && child.type === 'element' ? child.tag : '#text';
      visit(child, `${path}/${childTag}[${siblingIndex}:${i}]`, i);
    }
    out += ')';
  };
  const children = root && Array.isArray(root.children) ? root.children : [];
  out += 'R(';
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    const childTag = child && child.type === 'element' ? child.tag : '#text';
    visit(child, `/${childTag}[0:${i}]`, i);
  }
  out += ')';
  return `fp_${sha256Hex(out).slice(0, 32)}`;
}
