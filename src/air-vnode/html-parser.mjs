/**
 * 轻量 HTML 解析器（纯 JS，无 DOM 依赖）。
 * 支持：doctype 跳过、注释、引号/无引号属性、自闭合、void 标签、重复属性首者胜、
 * rawtext（script/style，内容不转义不解码）、RCDATA（textarea/title，解码实体但不解析标签；
 * 二者仅限 HTML 上下文，SVG 子树内按普通元素解析）、
 * SVG 上下文传播与大小写白名单（viewBox/preserveAspectRatio 等属性、linearGradient/clipPath
 * 等标签；foreignObject 子树回到 HTML 上下文）、实体解码、基础容错
 * （未闭合标签在 EOF 自动收口、孤立结束标签忽略、错层结束标签回退到最近匹配）。
 * 隐式结束标签（M649，同类标签互斥关闭）：`<li>`/`<dt>`/`<dd>`/`<option>`/
 * `<optgroup>`/`<td>`/`<th>`/`<tr>`/`<thead>`/`<tbody>`/`<tfoot>` 与开始 `<p>` 的块级
 * 标签集合在同层出现时自动关闭前一同类元素（扫描栈上最近的同类/上位元素，一并
 * 关闭其内层；`<button>`/`<a>`/`<caption>`/`<colgroup>` 中不越界搜索）；表格内
 * stray 内容的 foster parenting 暂不实现（内容仍留在表格内，见 M649 report）。
 *
 * 注意：为避免 nodes.mjs <-> html-parser.mjs 循环依赖下的 TDZ，
 * 本文件维护标签集合的本地副本，不从本文件导出 VOID_TAGS/RAWTEXT_TAGS
 * （唯一导出来源是 nodes.mjs / index.mjs）。
 */
import { VElement, VText, VComment, VFragment, VCDataSection } from './nodes.mjs';
import { decodeEntities } from './serialize.mjs';
import { canonicalAttrName, canonicalSvgTagName, SVG_NS } from './helpers.mjs';

const PARSER_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
// Implied end tags (M649): opening tag -> stack tags it implicitly closes.
// `p` starts additionally close an open <p> (block-level starters list).
const P_CLOSING_START_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog',
  'dir', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'listing',
  'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul',
]);
const P_TAG_SET = new Set(['p']);
const IMPLIED_CLOSE_ON = new Map([
  ['li', new Set(['li'])],
  ['dt', new Set(['dt', 'dd'])],
  ['dd', new Set(['dt', 'dd'])],
  ['option', new Set(['option'])],
  ['optgroup', new Set(['option', 'optgroup'])],
  ['td', new Set(['td', 'th'])],
  ['th', new Set(['td', 'th'])],
  ['tr', new Set(['td', 'th', 'tr'])],
  ['thead', new Set(['td', 'th', 'tr', 'thead', 'tbody', 'tfoot'])],
  ['tbody', new Set(['td', 'th', 'tr', 'thead', 'tbody', 'tfoot'])],
  ['tfoot', new Set(['td', 'th', 'tr', 'thead', 'tbody', 'tfoot'])],
]);
// Barriers: the implied-close scan never crosses these. Per-rule sets mirror
// the spec scopes (list-item scope stops at ul/ol, table scope at table, …);
// the shared set covers button scope members relevant here.
const IMPLIED_CLOSE_BARRIERS = new Map([
  ['li', new Set(['ul', 'ol', 'menu', 'table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['dt', new Set(['dl', 'table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['dd', new Set(['dl', 'table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['option', new Set(['select', 'datalist', 'optgroup', 'table', 'td', 'th', 'caption', 'button'])],
  ['optgroup', new Set(['select', 'datalist', 'table', 'td', 'th', 'caption', 'button'])],
  ['td', new Set(['tr', 'table'])],
  ['th', new Set(['tr', 'table'])],
  ['tr', new Set(['table'])],
  ['thead', new Set(['table'])],
  ['tbody', new Set(['table'])],
  ['tfoot', new Set(['table'])],
  // 'p' rule: button scope (button + table-cell/caption scope containers).
  ['p', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
]);
const PARSER_RAWTEXT_TAGS = new Set(['script', 'style']);
const PARSER_RCDATA_TAGS = new Set(['textarea', 'title']);
export { decodeEntities };

function makeElement(ownerDocument, tag, inSvg) {
  if (inSvg) {
    if (ownerDocument && typeof ownerDocument.createElementNS === 'function') {
      return ownerDocument.createElementNS(SVG_NS, tag);
    }
    const el = new VElement(tag, { svgNamespace: true, fixed: true });
    if (ownerDocument) el.ownerDocument = ownerDocument;
    return el;
  }
  if (ownerDocument && typeof ownerDocument.createElement === 'function') {
    const el = ownerDocument.createElement(tag);
    el._svgFixed = true;
    return el;
  }
  const el = new VElement(tag, { svgNamespace: false, fixed: true });
  if (ownerDocument) el.ownerDocument = ownerDocument;
  return el;
}
function makeText(ownerDocument, data) {
  if (ownerDocument && typeof ownerDocument.createTextNode === 'function') {
    return ownerDocument.createTextNode(data);
  }
  const t = new VText(data);
  if (ownerDocument) t.ownerDocument = ownerDocument;
  return t;
}
function makeCData(ownerDocument, data) {
  const c = new VCDataSection(data);
  if (ownerDocument) c.ownerDocument = ownerDocument;
  return c;
}
function makeComment(ownerDocument, data) {
  if (ownerDocument && typeof ownerDocument.createComment === 'function') {
    return ownerDocument.createComment(data);
  }
  const c = new VComment(data);
  if (ownerDocument) c.ownerDocument = ownerDocument;
  return c;
}
function append(parent, node) {
  // 解析期走 appendChild 以保留文档登记副作用。
  parent.appendChild(node);
}

const TAG_NAME_CHAR_RE = /[A-Za-z0-9\-_]/;

function parseStartTag(s, start, parentSvg) {
  // s[start] === '<' 且 s[start+1] 为字母
  let i = start + 1;
  const nameStart = i;
  while (i < s.length && TAG_NAME_CHAR_RE.test(s[i])) i++;
  const tagLower = s.slice(nameStart, i).toLowerCase();
  const inSvg = Boolean(parentSvg || tagLower === 'svg');
  const tag = inSvg ? canonicalSvgTagName(tagLower) : tagLower;
  const attrs = [];
  let selfClosing = false;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '>') { i++; break; }
    if (s[i] === '/' && s[i + 1] === '>') { selfClosing = true; i += 2; break; }
    if (s[i] === '/') { i++; continue; }
    const aStart = i;
    while (i < s.length && !/\s/.test(s[i]) && s[i] !== '=' && s[i] !== '>' && s[i] !== '/') i++;
    const rawAttrName = s.slice(aStart, i);
    const attrName = rawAttrName ? canonicalAttrName(rawAttrName, inSvg) : '';
    while (i < s.length && /\s/.test(s[i])) i++;
    let value = '';
    if (s[i] === '=') {
      i++;
      while (i < s.length && /\s/.test(s[i])) i++;
      const q = s[i];
      if (q === '"' || q === "'") {
        i++;
        const vStart = i;
        while (i < s.length && s[i] !== q) i++;
        value = s.slice(vStart, i);
        if (s[i] === q) i++;
      } else {
        const vStart = i;
        while (i < s.length && !/\s/.test(s[i]) && s[i] !== '>') i++;
        value = s.slice(vStart, i);
        // 无引号值紧跟的 `/>` 视为自闭合标记而非值的一部分（容错处理）。
        if (value.endsWith('/') && s[i] === '>') {
          value = value.slice(0, -1);
          selfClosing = true;
        }
      }
    }
    // 重复属性首者胜（HTML 规范：后续同名属性丢弃），避免 id/class 等后写覆盖先行值。
    if (attrName && !attrs.some(([n]) => n === attrName)) attrs.push([attrName, decodeEntities(value, { inAttribute: true })]);
  }
  return { tag, tagLower, attrs, selfClosing, end: i, inSvg };
}

/**
 * 查找 rawtext/RCDATA 元素的真实结束标签：`</tag` 后必须紧跟空白、`>`、`/` 或 EOF，
 * 避免 `</scriptx>`、字符串里的 `</script` 前缀等误截断。
 */
function findRawtextClose(s, lower, from, tagLower) {
  const needle = `</${tagLower}`;
  let idx = from;
  while (true) {
    const hit = lower.indexOf(needle, idx);
    if (hit < 0) return { contentEnd: s.length, after: s.length };
    const next = lower[hit + needle.length];
    if (next === undefined || next === '>' || next === '/' || /\s/.test(next)) {
      const gt = s.indexOf('>', hit + needle.length);
      return { contentEnd: hit, after: gt < 0 ? s.length : gt + 1 };
    }
    idx = hit + needle.length;
  }
}

/**
 * 解析 HTML 片段为 VFragment。
 * @param {string} html
 * @param {{ownerDocument?: object, contextElement?: object, inSvg?: boolean}} [options]
 *   contextElement：innerHTML/insertAdjacentHTML/outerHTML 的接收者上下文；SVG 元素（非
 *   foreignObject）内的片段按 SVG 命名空间解析，foreignObject 子树与 HTML 元素按 HTML 解析。
 *   inSvg：显式覆盖初始 SVG 上下文。
 * @returns {VFragment}
 */
export function parseHtmlFragment(html, options = {}) {
  const s = String(html == null ? '' : html);
  const lower = s.toLowerCase();
  const ownerDocument = options && options.ownerDocument ? options.ownerDocument : null;
  let baseInSvg = false;
  if (options && typeof options.inSvg === 'boolean') {
    baseInSvg = options.inSvg;
  } else if (options && options.contextElement && options.contextElement.nodeType === 1) {
    baseInSvg = options.contextElement._svgNamespace === true && options.contextElement._tagLower !== 'foreignobject';
  }
  const fragment = new VFragment();
  if (ownerDocument) fragment.ownerDocument = ownerDocument;
  const stack = [fragment];
  const top = () => stack[stack.length - 1];
  // Close the nearest open element whose tag is in `tags` (and everything
  // above it). The scan stops at the rule's scope barriers so e.g. an `<li>`
  // start inside a nested list never closes the outer `<li>`. Repeats so a
  // single start can close a cell and then its row (tr) or a row then its
  // section (tbody); the loop is bounded by stack depth.
  const closeImplied = (tags, barriers, repeat) => {
    for (;;) {
      let hit = -1;
      for (let k = stack.length - 1; k >= 1; k--) {
        const t = stack[k]._tagLower;
        if (t === 'template') break;
        if (tags.has(t)) { hit = k; break; }
        if (barriers && barriers.has(t)) break;
      }
      if (hit < 0) return;
      stack.length = hit;
      if (!repeat) return;
    }
  };
  const currentSvg = () => {
    const t = top();
    if (t && t.nodeType === 1) return t._svgNamespace === true && t._tagLower !== 'foreignobject';
    return baseInSvg;
  };
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (s.startsWith('<!--', i)) {
      const end = s.indexOf('-->', i + 4);
      const data = end < 0 ? s.slice(i + 4) : s.slice(i + 4, end);
      append(top(), makeComment(ownerDocument, data));
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', i)) {
      const end = s.indexOf(']]>', i + 9);
      const data = end < 0 ? s.slice(i + 9) : s.slice(i + 9, end);
      append(top(), makeCData(ownerDocument, data));
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (s.startsWith('<!', i) || s.startsWith('<?', i)) {
      const gt = s.indexOf('>', i);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    if (s.startsWith('</', i)) {
      let j = i + 2;
      while (j < n && /\s/.test(s[j])) j++;
      const nameStart = j;
      while (j < n && TAG_NAME_CHAR_RE.test(s[j])) j++;
      const name = s.slice(nameStart, j).toLowerCase();
      const gt = s.indexOf('>', j);
      i = gt < 0 ? n : gt + 1;
      if (!name) continue;
      // 回退到最近的同名打开元素并连同其上层一并关闭；找不到则忽略。
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k]._tagLower === name) { stack.length = k; break; }
      }
      continue;
    }
    if (s[i] === '<' && /[A-Za-z]/.test(s[i + 1] || '')) {
      const parsed = parseStartTag(s, i, currentSvg());
      // Implied end tags (HTML context only; SVG subtrees keep nesting).
      if (!parsed.inSvg) {
        const rivals = IMPLIED_CLOSE_ON.get(parsed.tagLower);
        if (rivals) closeImplied(rivals, IMPLIED_CLOSE_BARRIERS.get(parsed.tagLower), true);
        if (P_CLOSING_START_TAGS.has(parsed.tagLower)) closeImplied(P_TAG_SET, IMPLIED_CLOSE_BARRIERS.get('p'), false);
      }
      const el = makeElement(ownerDocument, parsed.tag, parsed.inSvg);
      for (const [name, value] of parsed.attrs) {
        el.setAttribute(name, value);
      }
      append(top(), el);
      i = parsed.end;
      if (parsed.selfClosing || PARSER_VOID_TAGS.has(parsed.tagLower)) {
        continue;
      }
      // rawtext/RCDATA 只属于 HTML 上下文；SVG 子树内的 <title>/<script> 是普通容器元素。
      if (!parsed.inSvg && (PARSER_RAWTEXT_TAGS.has(parsed.tagLower) || PARSER_RCDATA_TAGS.has(parsed.tagLower))) {
        const isRcdata = PARSER_RCDATA_TAGS.has(parsed.tagLower);
        const close = findRawtextClose(s, lower, i, parsed.tagLower);
        const raw = s.slice(i, close.contentEnd);
        if (raw) append(el, makeText(ownerDocument, isRcdata ? decodeEntities(raw) : raw));
        i = close.after;
        continue;
      }
      stack.push(el);
      continue;
    }
    // 纯文本：读到下一个 '<' 或 EOF（孤立 '<' 也按文本字符并入）。
    let j = i;
    if (s[j] === '<') j++;
    while (j < n && s[j] !== '<') j++;
    const rawText = s.slice(i, j);
    if (rawText) append(top(), makeText(ownerDocument, decodeEntities(rawText)));
    i = j;
  }
  return fragment;
}
