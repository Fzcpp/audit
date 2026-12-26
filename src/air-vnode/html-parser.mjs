/**
 * 轻量 HTML 解析器（纯 JS，无 DOM 依赖）。
 * 支持：doctype 跳过、注释、引号/无引号属性、自闭合、void 标签、
 * rawtext（script/style，内容不转义不解码）、RCDATA（textarea/title，解码实体但不解析标签；
 * 二者仅限 HTML 上下文，SVG 子树内按普通元素解析）、
 * SVG 上下文传播与大小写白名单（viewBox/preserveAspectRatio 等属性、linearGradient/clipPath
 * 等标签；foreignObject 子树回到 HTML 上下文）、实体解码、基础容错
 * （未闭合标签在 EOF 自动收口、孤立结束标签忽略、错层结束标签回退到最近匹配）。
 * 不做 HTML5 的隐式关闭规则（如 <p> 嵌套自动闭合），属已知简化边界。
 *
 * 注意：为避免 nodes.mjs <-> html-parser.mjs 循环依赖下的 TDZ，
 * 本文件维护标签集合的本地副本，不从本文件导出 VOID_TAGS/RAWTEXT_TAGS
 * （唯一导出来源是 nodes.mjs / index.mjs）。
 */
import { VElement, VText, VComment, VFragment } from './nodes.mjs';
import { decodeEntities } from './serialize.mjs';
import { canonicalAttrName, canonicalSvgTagName, SVG_NS } from './helpers.mjs';

const PARSER_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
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
    if (attrName) attrs.push([attrName, decodeEntities(value)]);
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
