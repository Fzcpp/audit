let nextId = 1;

export function resetIds() {
  nextId = 1;
}

export function el(tagName, opts = {}) {
  const node = {
    nodeId: opts.nodeId === undefined ? nextId++ : opts.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: 0,
  };
  if (opts.id !== undefined) node.id = opts.id;
  if (opts.disabled !== undefined) node.disabled = opts.disabled;
  if (opts.checked !== undefined) node.checked = opts.checked;
  for (const child of opts.children || []) append(node, child);
  return node;
}

export function append(parent, child) {
  if (child.parentNode) {
    const idx = child.parentNode.childNodes.indexOf(child);
    if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
  }
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

export function textNode(text, nodeId) {
  return {
    nodeId: nodeId === undefined ? nextId++ : nodeId,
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

export function doc(children) {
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
  for (const c of children || []) append(root, c);
  return root;
}

export function removeChild(parent, child) {
  const idx = parent.childNodes.indexOf(child);
  if (idx >= 0) parent.childNodes.splice(idx, 1);
  child.parentNode = null;
}

export function approx(actual, expected, eps = 1e-5) {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`expected ${actual} to be within ${eps} of ${expected}`);
  }
}
