// Independent minimal DOM reference model for P0 dual-run comparison.
// Deliberately self-contained (does NOT import src/reconcile) so it serves as an independent oracle.

export function createElement(tag, attrs = {}) {
  const lowerTag = String(tag).toLowerCase();
  const node = {
    type: 'element',
    tag: lowerTag,
    attrs: {},
    className: '',
    style: {},
    children: [],
    parent: null,
    scrollTop: 0,
    hidden: false,
  };
  for (const key of Object.keys(attrs)) {
    applyAttr(node, key, attrs[key]);
  }
  return node;
}

export function createTextNode(text) {
  return { type: 'text', tag: '#text', text: String(text == null ? '' : text), parent: null, children: [] };
}

function normalizeStyleProp(prop) {
  const p = String(prop);
  if (p.startsWith('--')) return p;
  return p.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`).toLowerCase();
}

function applyAttr(node, name, value) {
  const key = String(name).toLowerCase();
  if (value === null || value === undefined) {
    delete node.attrs[key];
    if (key === 'class') node.className = '';
    if (key === 'hidden') node.hidden = false;
    return;
  }
  const str = String(value);
  node.attrs[key] = str;
  if (key === 'class') node.className = str;
  if (key === 'hidden') node.hidden = true;
  if (key === 'style') {
    node.style = parseStyleText(str);
  }
}

function parseStyleText(text) {
  const out = {};
  const s = String(text || '').trim();
  if (!s) return out;
  for (const decl of s.split(';')) {
    const idx = decl.indexOf(':');
    if (idx <= 0) continue;
    const prop = normalizeStyleProp(decl.slice(0, idx).trim());
    const value = decl.slice(idx + 1).trim();
    if (prop) out[prop] = value;
  }
  return out;
}

export function appendChild(parent, child) {
  if (child.parent) {
    const idx = child.parent.children.indexOf(child);
    if (idx !== -1) child.parent.children.splice(idx, 1);
  }
  child.parent = parent;
  parent.children.push(child);
  return child;
}

export function removeChild(parent, child) {
  const idx = parent.children.indexOf(child);
  if (idx !== -1) {
    parent.children.splice(idx, 1);
    child.parent = null;
    return child;
  }
  return null;
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);

function decodeEntities(str) {
  return String(str)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

// Small deterministic HTML parser for simple well-formed tags (independent of src/reconcile).
export function parseFragmentHtml(html, parentNode) {
  const s = String(html == null ? '' : html);
  const root = parentNode || createElement('div');
  const stack = [root];
  const tokenRe = /<\/?([A-Za-z][\w:-]*)(\s+[^<>]*?)?\s*\/?>|([^<]+)/g;
  let match;
  while ((match = tokenRe.exec(s)) !== null) {
    const full = match[0];
    if (full.startsWith('<!--')) continue;
    if (match[3] !== undefined) {
      const text = decodeEntities(match[3]);
      if (text.length > 0) appendChild(stack[stack.length - 1], createTextNode(text));
      continue;
    }
    const isClose = full[1] === '/';
    const tag = match[1].toLowerCase();
    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = createElement(tag);
    const attrsSource = match[2] || '';
    const attrRe = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrsSource)) !== null) {
      const name = am[1];
      const value = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : am[4] !== undefined ? am[4] : '';
      applyAttr(el, name, decodeEntities(value));
    }
    appendChild(stack[stack.length - 1], el);
    if (!VOID_TAGS.has(tag) && !full.endsWith('/>')) {
      stack.push(el);
    }
  }
  return root;
}

function textContentOf(node) {
  if (node.type === 'text') return node.text;
  let out = '';
  for (const child of node.children) out += textContentOf(child);
  return out;
}

export function setTextContent(node, text) {
  for (const child of node.children) child.parent = null;
  node.children.length = 0;
  const str = text == null ? '' : String(text);
  if (str !== '') {
    appendChild(node, createTextNode(str));
  }
}

export function setInnerHtml(node, html) {
  for (const child of node.children) child.parent = null;
  node.children.length = 0;
  parseFragmentHtml(String(html == null ? '' : html), node);
  node.rawInnerHtml = String(html == null ? '' : html);
}

export function applyNativeWriteToDom(root, write) {
  const kind = write.kind || write.type;
  const target = write.target && write.target !== 'host'
    ? findById(root, String(write.target)) || root
    : root;
  if (!target) return;

  switch (kind) {
    case 'text':
      setTextContent(target, write.text !== undefined ? write.text : (write.value !== undefined ? write.value : ''));
      break;
    case 'innerHTML':
      setInnerHtml(target, write.html !== undefined ? write.html : (write.value !== undefined ? write.value : ''));
      break;
    case 'attr': {
      const name = write.attrName || write.name;
      applyAttr(target, name, write.value);
      break;
    }
    case 'class': {
      const cls = write.className !== undefined ? write.className : write.value;
      target.className = cls == null ? '' : String(cls);
      if (target.className === '') delete target.attrs.class;
      else target.attrs.class = target.className;
      break;
    }
    case 'style': {
      const prop = normalizeStyleProp(write.prop || write.property);
      const val = write.value;
      if (val === null || val === undefined || val === '') delete target.style[prop];
      else target.style[prop] = String(val);
      break;
    }
    case 'progress': {
      const num = Number(write.value);
      if (Number.isFinite(num)) {
        const barTarget = findFirstByClass(target, 'bar') || target;
        barTarget.style.width = `${Math.round(num * 100)}%`;
      }
      break;
    }
    case 'visibility': {
      const visible = write.visible !== undefined ? write.visible : Boolean(write.value);
      if (visible) delete target.style.display;
      else target.style.display = 'none';
      break;
    }
    case 'scroll':
      target.scrollTop = Math.max(0, Number(write.scrollTop !== undefined ? write.scrollTop : write.value) || 0);
      break;
    default:
      break;
  }
}

export function findFirstByClass(root, className) {
  if (!root) return null;
  if (root.type === 'element' && String(root.attrs.class || root.className || '').split(/\s+/).includes(className)) {
    return root;
  }
  for (const child of root.children || []) {
    const found = findFirstByClass(child, className);
    if (found) return found;
  }
  return null;
}

export function findById(root, id) {
  if (!root) return null;
  if (root.attrs && root.attrs.id === id) return root;
  for (const child of root.children || []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

export function findByDataKey(root, key, value) {
  if (!root) return null;
  if (root.attrs && root.attrs[`data-${key}`] === String(value)) return root;
  for (const child of root.children || []) {
    const found = findByDataKey(child, key, value);
    if (found) return found;
  }
  return null;
}

export function dispatchClick(root, target, interactionState) {
  const isDisabled = target.attrs.disabled !== undefined || target.attrs.disabled === '';
  const defaultPrevented = target.attrs['data-prevent-default'] === 'true';
  const detail = target.attrs['data-detail'] !== undefined ? Number(target.attrs['data-detail']) : 1;

  if (isDisabled) {
    interactionState.clickLog.push({ targetId: target.attrs.id || target.tag, ignored: 'disabled', defaultPrevented });
    return { ignored: true, reason: 'disabled' };
  }

  // Model business click handler: toggle state on [data-toggle] elements, increment counter.
  interactionState.totalClicks += 1;
  if (target.attrs['data-toggle'] === 'true') {
    const on = target.attrs['data-active'] !== 'true';
    applyAttr(target, 'data-active', on ? 'true' : 'false');
    const nextCls = on ? 'btn selected' : 'btn';
    target.className = nextCls;
    target.attrs.class = nextCls;
  }

  const record = {
    type: 'click',
    targetId: target.attrs.id || target.tag,
    currentTargetId: root.attrs.id || root.tag,
    defaultPrevented,
    detail,
    clickSeq: interactionState.totalClicks,
  };
  interactionState.clickLog.push(record);
  interactionState.lastClick = record;
  return record;
}

export function interactionSummary(interactionState) {
  return {
    totalClicks: interactionState.totalClicks,
    lastClick: interactionState.lastClick || null,
    clickCount: interactionState.clickLog.length,
    clickLogTail: interactionState.clickLog.slice(-8),
  };
}
