import { decodeHtmlEntities, VOID_TAGS, sha256Hex } from '../../src/reconcile/skeleton.mjs';

export { decodeHtmlEntities, VOID_TAGS };

const RAW_TEXT_TAGS = new Set(['script', 'style']);
const RCDATA_TAGS = new Set(['textarea', 'title']);
const P_CLOSERS = new Set([
  'p', 'div', 'section', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'article', 'aside', 'header', 'footer', 'nav', 'main', 'blockquote', 'pre',
  'dl', 'form', 'fieldset', 'table', 'hr',
]);
const M0_MARKER_RE = /^__M0_EXPR_(\d+)__/;
const INTERNAL_SLOT_PREFIX = '__AOT_SLOT_';

export const SLOT_KIND_TO_M0A_TYPE = Object.freeze({
  text: 'TextSlot',
  attr: 'AttrSlot',
  class: 'ClassSlot',
  style: 'StyleSlot',
});

export function escapeHtmlAttr(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;');
}

export function escapeHtmlText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function toSlotDisplayString(value) {
  return value === null || value === undefined ? '' : String(value);
}

function isSpaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isAsciiAlpha(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function impliesClose(openTag, topTag) {
  if (openTag === 'li') return topTag === 'li';
  if (P_CLOSERS.has(openTag)) return topTag === 'p';
  if (openTag === 'tr') return topTag === 'tr' || topTag === 'td' || topTag === 'th';
  if (openTag === 'td' || openTag === 'th') return topTag === 'td' || topTag === 'th';
  if (openTag === 'option') return topTag === 'option' || topTag === 'optgroup';
  return false;
}

function findRawTextClose(s, lower, tag, from) {
  const needle = `</${tag}`;
  let pos = from;
  while (pos < s.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return -1;
    const after = idx + needle.length;
    if (after >= s.length || isSpaceCode(s.charCodeAt(after)) || s[after] === '>' || s[after] === '/') return idx;
    pos = after;
  }
  return -1;
}

function tokenizeHtml(html) {
  const s = String(html);
  const n = s.length;
  const lower = s.toLowerCase();
  const tokens = [];
  let i = 0;

  const pushText = (text, isRaw) => {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'text' && last.isRaw === isRaw) last.text += text;
    else tokens.push({ type: 'text', text, isRaw: Boolean(isRaw) });
  };

  while (i < n) {
    if (s[i] !== '<') {
      const nextLt = s.indexOf('<', i);
      const end = nextLt === -1 ? n : nextLt;
      pushText(s.slice(i, end), false);
      i = end;
      continue;
    }

    if (s.startsWith('<!--', i)) {
      const close = s.indexOf('-->', i + 4);
      i = close === -1 ? n : close + 3;
      continue;
    }

    if (s.startsWith('<!', i) || s.startsWith('<?', i)) {
      const gt = s.indexOf('>', i + 2);
      if (gt === -1) throw new Error('unterminated markup declaration/doctype');
      i = gt + 1;
      continue;
    }

    if (s.startsWith('</', i)) {
      const afterSlash = s.slice(i + 2, i + 40);
      if (afterSlash.startsWith('__M0_EXPR_') || afterSlash.startsWith('${')) {
        throw new Error('dynamic tag name is not statically parseable in closing tag');
      }
      let j = i + 2;
      while (j < n && isSpaceCode(s.charCodeAt(j))) j += 1;
      const ts = j;
      while (j < n && !isSpaceCode(s.charCodeAt(j)) && s[j] !== '>' && s[j] !== '/') j += 1;
      const rawTag = s.slice(ts, j);
      const gt = s.indexOf('>', j);
      if (rawTag && isAsciiAlpha(rawTag.charCodeAt(0)) && gt !== -1) {
        tokens.push({ type: 'close', tag: rawTag.toLowerCase() });
        i = gt + 1;
      } else {
        pushText('<', false);
        i += 1;
      }
      continue;
    }

    if (s[i + 1] === '_' || s[i + 1] === '$') {
      const rest = s.slice(i + 1, i + 40);
      if (rest.startsWith('__M0_EXPR_') || rest.startsWith('${')) {
        throw new Error('dynamic tag name is not statically parseable');
      }
    }
    if (i + 1 < n && isAsciiAlpha(s.charCodeAt(i + 1))) {
      let j = i + 1;
      while (j < n && !isSpaceCode(s.charCodeAt(j)) && s[j] !== '>' && s[j] !== '/') j += 1;
      const tag = s.slice(i + 1, j).toLowerCase();
      if (tag.includes(INTERNAL_SLOT_PREFIX) || tag.toLowerCase().includes('__m0_expr_')) {
        throw new Error(`dynamic tag name is not statically parseable: <${tag}>`);
      }
      const attrs = [];
      let selfClosing = false;
      let closed = false;

      while (j < n) {
        while (j < n && isSpaceCode(s.charCodeAt(j))) j += 1;
        if (j >= n) break;
        if (s[j] === '>') {
          j += 1;
          closed = true;
          break;
        }
        if (s[j] === '/' && s[j + 1] === '>') {
          selfClosing = true;
          j += 2;
          closed = true;
          break;
        }
        if (s[j] === '/') {
          j += 1;
          continue;
        }
        const as = j;
        while (j < n && !isSpaceCode(s.charCodeAt(j)) && s[j] !== '=' && s[j] !== '/' && s[j] !== '>') j += 1;
        if (j === as) {
          j += 1;
          continue;
        }
        const rawName = s.slice(as, j);
        if (rawName.includes(INTERNAL_SLOT_PREFIX) || rawName.toLowerCase().includes('__m0_expr_')) {
          throw new Error(`dynamic attribute name is not statically parseable: ${rawName}`);
        }
        while (j < n && isSpaceCode(s.charCodeAt(j))) j += 1;
        let value = '';
        let hasValue = false;
        if (s[j] === '=') {
          hasValue = true;
          j += 1;
          while (j < n && isSpaceCode(s.charCodeAt(j))) j += 1;
          if (s[j] === '"' || s[j] === "'") {
            const q = s[j];
            j += 1;
            const vs = j;
            while (j < n && s[j] !== q) j += 1;
            if (j >= n) throw new Error(`unterminated quoted attribute value for ${rawName} on <${tag}>`);
            value = s.slice(vs, j);
            j += 1;
          } else {
            const vs = j;
            while (j < n && !isSpaceCode(s.charCodeAt(j)) && s[j] !== '>') j += 1;
            value = s.slice(vs, j);
          }
        }
        attrs.push({ name: rawName.toLowerCase(), value, hasValue });
      }

      if (!closed) throw new Error(`unclosed start tag <${tag}>`);
      tokens.push({ type: 'open', tag, attrs, selfClosing });
      i = j;

      if ((RAW_TEXT_TAGS.has(tag) || RCDATA_TAGS.has(tag)) && !selfClosing) {
        const closePos = findRawTextClose(s, lower, tag, i);
        if (closePos === -1) throw new Error(`unclosed raw-text element <${tag}>`);
        if (closePos > i) tokens.push({ type: 'text', text: s.slice(i, closePos), isRaw: RAW_TEXT_TAGS.has(tag) });
        const gt = s.indexOf('>', closePos + 2 + tag.length);
        if (gt === -1) throw new Error(`unclosed closing tag for <${tag}>`);
        tokens.push({ type: 'close', tag });
        i = gt + 1;
      }
      continue;
    }

    pushText('<', false);
    i += 1;
  }

  return tokens;
}

function extractExpressionRanges(raw) {
  const found = [];
  let i = 0;
  while (i < raw.length) {
    const m0 = raw[i] === '_' ? M0_MARKER_RE.exec(raw.slice(i, i + 32)) : null;
    if (m0) {
      found.push({ start: i, end: i + m0[0].length, m0Index: Number(m0[1]), expr: null });
      i += m0[0].length;
      continue;
    }
    if (raw[i] === '$' && raw[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      let quote = null;
      while (j < raw.length && depth > 0) {
        const ch = raw[j];
        if (quote) {
          if (ch === '\\') j += 2;
          else {
            if (ch === quote) quote = null;
            j += 1;
          }
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; j += 1; continue; }
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        j += 1;
      }
      if (depth !== 0) throw new Error('unterminated ${...} interpolation in template');
      found.push({ start: i, end: j, m0Index: null, expr: raw.slice(i + 2, j - 1).trim() });
      i = j;
      continue;
    }
    i += 1;
  }
  return found;
}

function buildParts(raw, decodeEntities, contextKind, collector, contextAttrName = null) {
  const ranges = extractExpressionRanges(raw);
  const parts = [];
  const pushStatic = (text) => {
    if (!text) return;
    const value = decodeEntities ? decodeHtmlEntities(text) : text;
    const prev = parts[parts.length - 1];
    if (typeof prev === 'string') parts[parts.length - 1] = prev + value;
    else parts.push(value);
  };
  let last = 0;
  for (const r of ranges) {
    pushStatic(raw.slice(last, r.start));
    const m0Meta = r.m0Index !== null && collector.exprs && collector.exprs[r.m0Index]
      ? collector.exprs[r.m0Index]
      : null;
    parts.push({
      type: 'slot',
      localIndex: collector.nextLocalIndex++,
      m0Index: r.m0Index,
      expr: m0Meta ? m0Meta.expr : r.expr,
      contextKind,
      attrName: contextAttrName || null,
      rawContextExpr: m0Meta ? m0Meta.context || null : null,
    });
    last = r.end;
  }
  pushStatic(raw.slice(last));
  return parts;
}

function classTokensOfParts(parts) {
  const tokens = [];
  let text = '';
  let hasSlot = false;
  const flush = () => {
    if (text || hasSlot) tokens.push({ text, hasSlot });
    text = '';
    hasSlot = false;
  };
  for (const part of parts) {
    if (typeof part === 'string') {
      for (let i = 0; i < part.length; i += 1) {
        if (isSpaceCode(part.charCodeAt(i))) flush();
        else text += part[i];
      }
    } else {
      hasSlot = true;
    }
  }
  flush();
  return tokens;
}

function staticClassesOfParts(parts) {
  const set = new Set();
  for (const token of classTokensOfParts(parts)) {
    if (!token.hasSlot && token.text) set.add(token.text);
  }
  return Array.from(set).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function elementChildIndicesOf(nodes, node) {
  return node.childIndices.filter((ci) => nodes[ci].tag !== '#text');
}

function serializeTagShape(nodes, index) {
  const node = nodes[index];
  if (node.tag === '#text') return '';
  const kids = elementChildIndicesOf(nodes, node).map((ci) => serializeTagShape(nodes, ci));
  return `${node.tag}(${kids.join(',')})`;
}

function serializeComponentShape(nodes, index) {
  const node = nodes[index];
  if (node.tag === '#text') return '';
  let classParts = [];
  for (const [name, parts] of node.attrs) {
    if (name === 'class') classParts = classParts.concat(parts);
  }
  const classes = staticClassesOfParts(classParts);
  const tagPart = classes.length ? `${node.tag}.${classes.join('.')}` : node.tag;
  const kids = elementChildIndicesOf(nodes, node).map((ci) => serializeComponentShape(nodes, ci));
  return `${tagPart}(${kids.join(',')})`;
}

function computeShapeKeys(nodes, rootIndices) {
  const elemRoots = rootIndices.filter((i) => nodes[i].tag !== '#text');
  const tagShapeKey = `root(${elemRoots.map((i) => serializeTagShape(nodes, i)).join(',')})`;
  const componentShapeSignature = `root(${elemRoots.map((i) => serializeComponentShape(nodes, i)).join(',')})`;
  return {
    tagShapeKey,
    componentShapeKey: `cs_${sha256Hex(componentShapeSignature).slice(0, 16)}`,
    componentShapeSignature,
  };
}

export function parseHtmlTemplate(htmlString, options = {}) {
  if (typeof htmlString !== 'string') {
    throw new TypeError('parseHtmlTemplate: expected a string');
  }
  const html = htmlString.replace(/\r\n?/g, '\n');
  const tokens = tokenizeHtml(html);
  const collector = { nextLocalIndex: 0, exprs: Array.isArray(options.exprs) ? options.exprs : null };
  const treeRoot = { tag: '#root', attrs: [], kids: [] };
  const stack = [treeRoot];

  for (const tok of tokens) {
    if (tok.type === 'text') {
      const top = stack[stack.length - 1];
      const parts = buildParts(tok.text, !tok.isRaw, tok.isRaw ? 'rawtext' : 'text', collector);
      top.kids.push({ tag: '#text', attrs: [], kids: [], textParts: parts, isTextOnly: true });
      continue;
    }
    if (tok.type === 'open') {
      while (stack.length > 1 && impliesClose(tok.tag, stack[stack.length - 1].tag)) stack.pop();
      const top = stack[stack.length - 1];
      const seen = new Set();
      const attrs = [];
      for (const a of tok.attrs) {
        if (seen.has(a.name)) continue;
        seen.add(a.name);
        let kind = 'attr';
        if (a.name === 'class') kind = 'class';
        else if (a.name === 'style') kind = 'style';
        const parts = a.hasValue ? buildParts(a.value, true, kind, collector, a.name) : [''];
        attrs.push([a.name, parts]);
      }
      const node = { tag: tok.tag, attrs, kids: [] };
      top.kids.push(node);
      if (!tok.selfClosing && !VOID_TAGS.has(tok.tag)) stack.push(node);
      continue;
    }
    if (tok.type === 'close') {
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s].tag === tok.tag) {
          stack.length = s;
          break;
        }
      }
    }
  }

  const nodes = [];
  const slotRefs = [];
  const recordPartsRefs = (parts, nodeIndex, attrName, isText) => {
    for (let k = 0; k < parts.length; k += 1) {
      const part = parts[k];
      if (typeof part !== 'string') {
        part.nodeIndex = nodeIndex;
        part.attrName = attrName;
        part.isText = isText;
        slotRefs.push(part);
      }
    }
  };

  const buildCompactTree = (node, parentIndex) => {
    const hasElementChild = node.tag !== '#text' && node.kids.some((k) => k.tag !== '#text');
    if (node.tag !== '#text' && !hasElementChild) {
      const merged = [];
      for (const kid of node.kids) {
        for (const part of kid.textParts) {
          if (typeof part === 'string' && typeof merged[merged.length - 1] === 'string') {
            merged[merged.length - 1] += part;
          } else {
            merged.push(part);
          }
        }
      }
      const index = nodes.length;
      const rec = {
        tag: node.tag,
        attrs: node.attrs.map(([name, parts]) => [name, parts]),
        parentIndex,
        childIndices: [],
        textParts: merged.length ? merged : [''],
        isTextOnly: true,
      };
      nodes.push(rec);
      recordPartsRefs(rec.textParts, index, null, true);
      for (let a = 0; a < rec.attrs.length; a += 1) {
        recordPartsRefs(rec.attrs[a][1], index, rec.attrs[a][0], false);
      }
      return index;
    }

    if (node.tag === '#text') {
      const index = nodes.length;
      const rec = {
        tag: '#text',
        attrs: [],
        parentIndex,
        childIndices: [],
        textParts: node.textParts,
        isTextOnly: true,
      };
      nodes.push(rec);
      recordPartsRefs(rec.textParts, index, null, true);
      return index;
    }

    const index = nodes.length;
    const rec = {
      tag: node.tag,
      attrs: node.attrs.map(([name, parts]) => [name, parts]),
      parentIndex,
      childIndices: [],
      textParts: null,
      isTextOnly: false,
    };
    nodes.push(rec);
    for (let a = 0; a < rec.attrs.length; a += 1) {
      recordPartsRefs(rec.attrs[a][1], index, rec.attrs[a][0], false);
    }
    for (const kid of node.kids) {
      rec.childIndices.push(buildCompactTree(kid, index));
    }
    return index;
  };

  for (const rootKid of treeRoot.kids) buildCompactTree(rootKid, -1);

  const rootIndices = nodes.map((n, i) => (n.parentIndex === -1 ? i : -1)).filter((i) => i >= 0);
  const localToSlotIndex = new Map();
  const slotDescriptors = [];
  const order = slotRefs.slice();
  if (order.length > 0 && order.every((p) => p.m0Index !== null && p.m0Index !== undefined)) {
    order.sort((a, b) => (a.m0Index - b.m0Index) || (a.localIndex - b.localIndex));
  }

  for (let slotIndex = 0; slotIndex < order.length; slotIndex += 1) {
    const p = order[slotIndex];
    localToSlotIndex.set(p.localIndex, slotIndex);
    let kind = 'text';
    if (p.contextKind === 'class') kind = 'class';
    else if (p.contextKind === 'style') kind = 'style';
    else if (p.contextKind === 'attr') kind = 'attr';

    let m0aSlotType = 'TextSlot';
    if (p.contextKind === 'class') m0aSlotType = 'ClassSlot';
    else if (p.contextKind === 'style') m0aSlotType = 'StyleSlot';
    else if (p.contextKind === 'attr') m0aSlotType = 'AttrSlot';
    else if (p.rawContextExpr === 'fragment') m0aSlotType = 'FragmentSlot';

    const node = nodes[p.nodeIndex];
    const parts = p.isText ? node.textParts : node.attrs.find(([n]) => n === p.attrName)[1];
    let partIndex = parts.indexOf(p);
    const desc = {
      slotIndex,
      kind,
      nodeIndex: p.nodeIndex,
      partIndex,
      m0aSlotType,
    };
    if (kind === 'attr') desc.attrName = p.attrName || null;
    else if (kind === 'class') desc.attrName = p.attrName || 'class';
    else if (kind === 'style') desc.attrName = p.attrName || 'style';
    if (p.m0Index !== null && p.m0Index !== undefined) desc.m0Index = p.m0Index;
    if (p.expr !== null && p.expr !== undefined) desc.expr = p.expr;
    slotDescriptors.push(desc);
  }

  for (const node of nodes) {
    if (node.textParts) {
      node.textParts = node.textParts.map((part) => (
        typeof part === 'string' ? part : { type: 'slot', slotIndex: localToSlotIndex.get(part.localIndex) }
      ));
    }
    node.attrs = node.attrs.map(([name, parts]) => [
      name,
      parts.map((part) => (typeof part === 'string' ? part : { type: 'slot', slotIndex: localToSlotIndex.get(part.localIndex) })),
    ]);
  }

  const shape = computeShapeKeys(nodes, rootIndices);
  const m0aSlotCounts = slotDescriptors.reduce((acc, s) => {
    acc[s.m0aSlotType] = (acc[s.m0aSlotType] || 0) + 1;
    return acc;
  }, { TextSlot: 0, AttrSlot: 0, ClassSlot: 0, StyleSlot: 0, FragmentSlot: 0 });
  return {
    nodes,
    rootIndices,
    slotDescriptors,
    slotCounts: m0aSlotCounts,
    tagShapeKey: shape.tagShapeKey,
    componentShapeKey: shape.componentShapeKey,
    componentShapeSignature: shape.componentShapeSignature,
  };
}

function lookupSlotValue(slotValues, descriptor) {
  if (slotValues === null || slotValues === undefined) return undefined;
  const idx = descriptor.slotIndex;
  if (Array.isArray(slotValues)) return idx < slotValues.length ? slotValues[idx] : undefined;
  if (slotValues instanceof Map) {
    if (slotValues.has(idx)) return slotValues.get(idx);
    if (descriptor.m0Index !== undefined && slotValues.has(descriptor.m0Index)) return slotValues.get(descriptor.m0Index);
    if (descriptor.expr && slotValues.has(descriptor.expr)) return slotValues.get(descriptor.expr);
    return undefined;
  }
  if (typeof slotValues === 'object') {
    if (Object.prototype.hasOwnProperty.call(slotValues, idx)) return slotValues[idx];
    if (descriptor.m0Index !== undefined && Object.prototype.hasOwnProperty.call(slotValues, descriptor.m0Index)) {
      return slotValues[descriptor.m0Index];
    }
    if (descriptor.expr && Object.prototype.hasOwnProperty.call(slotValues, descriptor.expr)) return slotValues[descriptor.expr];
  }
  return undefined;
}

function isVirtualElement(value) {
  return Boolean(value && typeof value === 'object' && typeof value.tag === 'string' && value.tag !== '#text' && Array.isArray(value.children));
}

function cloneVirtualNode(node) {
  const attrs = {};
  for (const key of Object.keys(node.attrs || {})) attrs[key] = String(node.attrs[key]);
  return {
    tag: node.tag,
    attrs,
    children: (node.children || []).map(cloneVirtualNode),
    text: typeof node.text === 'string' ? node.text : '',
  };
}

function makeTextNode(text) {
  return { tag: '#text', attrs: {}, children: [], text: String(text) };
}

function makeElementNode(tag, attrs, children) {
  const text = tag === 'style' || tag === 'script'
    ? children.map((c) => c.text || '').join('')
    : '';
  return { tag, attrs, children, text };
}

function mergeTextParts(parts, valueOf) {
  let out = '';
  for (const part of parts) {
    if (typeof part === 'string') out += part;
    else out += toSlotDisplayString(valueOf(part.slotIndex));
  }
  return out;
}

function materializePartsToNodes(parts, valueOf, textMode) {
  const nodes = [];
  const pushText = (text) => {
    if (!text) return;
    const last = nodes[nodes.length - 1];
    if (last && last.tag === '#text') last.text += text;
    else nodes.push(makeTextNode(text));
  };
  for (const part of parts) {
    if (typeof part === 'string') {
      pushText(part);
      continue;
    }
    const value = valueOf(part.slotIndex);
    if (Array.isArray(value) && textMode === 'text') {
      for (const item of value) {
        if (isVirtualElement(item)) nodes.push(cloneVirtualNode(item));
        else pushText(toSlotDisplayString(item));
      }
    } else if (isVirtualElement(value) && textMode === 'text') {
      nodes.push(cloneVirtualNode(value));
    } else {
      pushText(toSlotDisplayString(value));
    }
  }
  return nodes;
}

export function instantiateAotTemplate(bundleEntry, slotValues, options = {}) {
  if (!bundleEntry || !Array.isArray(bundleEntry.nodes)) {
    throw new TypeError('instantiateAotTemplate: bundleEntry must contain a nodes array');
  }
  const format = options.format || 'tree';
  const escapeAttributes = options.escapeAttributes !== false;
  const descriptors = Array.isArray(bundleEntry.slots)
    ? bundleEntry.slots
    : (Array.isArray(bundleEntry.slotDescriptors) ? bundleEntry.slotDescriptors : []);
  const valueByIndex = (slotIndex) => {
    const desc = descriptors[slotIndex] || { slotIndex };
    const v = lookupSlotValue(slotValues, desc);
    return v === undefined ? '' : v;
  };
  const nodes = bundleEntry.nodes;
  const rootIndices = Array.isArray(bundleEntry.rootIndices)
    ? bundleEntry.rootIndices
    : (Array.isArray(bundleEntry.roots) ? bundleEntry.roots : nodes.map((n, i) => (n.parentIndex === -1 ? i : -1)).filter((i) => i >= 0));
  if (format === 'html') {
    const renderHtmlNode = (index, parentTag = null) => {
      const node = nodes[index];
      const inRawText = parentTag !== null && RAW_TEXT_TAGS.has(parentTag);
      if (node.tag === '#text') {
        const text = mergeTextParts(node.textParts || [], valueByIndex);
        return inRawText ? text : escapeHtmlText(text);
      }
      const attrText = (node.attrs || [])
        .map(([name, parts]) => ` ${name}="${escapeHtmlAttr(mergeTextParts(parts, valueByIndex))}"`)
        .join('');
      if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrText}>`;
      let inner = '';
      if (node.isTextOnly && node.textParts) {
        const text = mergeTextParts(node.textParts, valueByIndex);
        inner = RAW_TEXT_TAGS.has(node.tag) ? text : escapeHtmlText(text);
      } else {
        inner = node.childIndices.map((ci) => renderHtmlNode(ci, node.tag)).join('');
      }
      return `<${node.tag}${attrText}>${inner}</${node.tag}>`;
    };
    return rootIndices.map((ri) => renderHtmlNode(ri, null)).join('');
  }

  if (format !== 'tree') {
    throw new Error(`instantiateAotTemplate: unsupported format "${format}"`);
  }

  const buildTreeNode = (index) => {
    const node = nodes[index];
    if (node.tag === '#text') {
      return makeTextNode(mergeTextParts(node.textParts || [], valueByIndex));
    }
    const attrs = {};
    for (const [name, parts] of node.attrs || []) {
      const rawValue = mergeTextParts(parts, valueByIndex);
      attrs[name] = escapeAttributes ? escapeHtmlAttr(rawValue) : rawValue;
    }
    let children;
    if (node.isTextOnly && node.textParts && node.textParts.length > 0) {
      children = materializePartsToNodes(node.textParts, valueByIndex, 'text');
    } else {
      children = [];
      for (const ci of node.childIndices) {
        children.push(buildTreeNode(ci));
      }
    }
    const el = makeElementNode(node.tag, attrs, children);
    if (node.isTextOnly) {
      el.text = children.filter((c) => c.tag === '#text').map((c) => c.text).join('');
    }
    return el;
  };

  return {
    type: 'root',
    tag: '#root',
    attrs: {},
    children: rootIndices.map(buildTreeNode),
    text: '',
  };
}

export function renderAotTemplateHtml(bundleEntry, slotValues) {
  return instantiateAotTemplate(bundleEntry, slotValues, { format: 'html' });
}
