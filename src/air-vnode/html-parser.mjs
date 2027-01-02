/**
 * 轻量 HTML 解析器（纯 JS，无 DOM 依赖）。
 * 支持：doctype 跳过、注释（含 <!-->/<!--->/--!>  abruptly-closed 形态）、
 * 引号/无引号属性、自闭合（HTML 非 void 元素按锁定宽容契约遵从 `/>` 立即
 * 关闭（M1027 Option A，见自闭合分支注释），SVG 外来内容同样遵从 `/>`；
 * void 标签永不入栈）、HTML void 结束标签（`</br>`→`<br>`、
 * 其余丢弃）、游离 `</p>` 插入空 `<p></p>`、重复属性首者胜、
 * rawtext（script/style，内容不转义不解码）、RCDATA（textarea/title，解码实体但不解析标签；
 * 二者仅限 HTML 上下文，SVG 子树内按普通元素解析）、
 * SVG 上下文传播与大小写白名单（viewBox/preserveAspectRatio 等属性、linearGradient/clipPath
 * 等标签；foreignObject 子树回到 HTML 上下文）、实体解码、基础容错
 * （未闭合标签在 EOF 自动收口、孤立结束标签忽略、错层结束标签回退到最近匹配）。
 * 首换行丢弃：`<pre>`/`<listing>`/`<textarea>`/`<title>` 的首个文本块丢弃一个
 * 开头 LF（`<pre>` 仅当 LF 紧跟开始标签时；`<textarea>`/`<title>` 对整个 RCDATA
 * 内容生效）。MathML `<math>` 子树暂按 HTML 嵌套处理（无 MathML 命名空间），
 * 仅 `<svg>`/`<foreignObject>` 参与外来内容上下文传播（M1027）。
 * 隐式结束标签（M649，同类标签互斥关闭）：`<li>`/`<dt>`/`<dd>`/`<option>`/
 * `<optgroup>`/`<td>`/`<th>`/`<tr>`/`<thead>`/`<tbody>`/`<tfoot>` 与开始 `<p>` 的块级
 * 标签集合在同层出现时自动关闭前一同类元素（扫描栈上最近的同类/上位元素，一并
 * 关闭其内层；`<button>`/`<a>`/`<caption>`/`<colgroup>` 中不越界搜索）；表格内
 * stray 内容的 foster parenting 暂不实现（内容仍留在表格内，见 M649 report）。
 * M1027 增补：同层 `<button>`/`<a>`/`<form>`/标题（h1–h6 互斥）开始标签关闭
 * 前一同类元素（`<option>` 不越过 `<optgroup>` 屏障关闭组外 option，见 M649）。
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
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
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
  ['button', new Set(['button'])],
  ['a', new Set(['a'])],
  ['form', new Set(['form'])],
  ['h1', HEADING_TAGS],
  ['h2', HEADING_TAGS],
  ['h3', HEADING_TAGS],
  ['h4', HEADING_TAGS],
  ['h5', HEADING_TAGS],
  ['h6', HEADING_TAGS],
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
  // Active-formatting / button / form-pointer maxima reshaped as implied
  // closes: a nested start closes the open same element (adoption agency
  // would split formatting elements; nesting a second <a> is never valid).
  ['button', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['a', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['form', new Set(['template'])],
  ['h1', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['h2', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['h3', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['h4', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['h5', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  ['h6', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
  // 'p' rule: button scope (button + table-cell/caption scope containers).
  ['p', new Set(['table', 'td', 'th', 'caption', 'button', 'applet', 'marquee', 'object'])],
]);
const PARSER_RAWTEXT_TAGS = new Set(['script', 'style']);
const PARSER_RCDATA_TAGS = new Set(['textarea', 'title']);
// Elements whose content drops ONE leading LF (textarea/title/pre/listing).
const LEADING_LF_DROP_TAGS = new Set(['textarea', 'title', 'pre', 'listing']);
// 热路径字符码判定：与 JS 正则空白集合、标签名 ASCII 集合逐码元等价。
function isWhitespaceCode(c) {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a)
    || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f
    || c === 0x3000 || c === 0xfeff;
}
function isTagNameCode(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90)
    || (c >= 48 && c <= 57) || c === 45 || c === 95;
}
function isAsciiLetterCode(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
}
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

// Drop one leading LF (\n or \r\n) from a fresh element's first text chunk.
function dropLeadingLf(parent, data) {
  if (data.length === 0) return data;
  if (parent.childNodes && parent.childNodes.length) return data;
  if (data.startsWith('\r\n')) return data.slice(2);
  if (data.startsWith('\n')) return data.slice(1);
  return data;
}

const ATTR_DECODE_OPTS = Object.freeze({ inAttribute: true });
const P_CLOSE_BARRIERS = IMPLIED_CLOSE_BARRIERS.get('p');

function decodeAttrValue(value) {
  return value.indexOf('&') < 0 ? value : decodeEntities(value, ATTR_DECODE_OPTS);
}

function decodeText(value) {
  return value.indexOf('&') < 0 ? value : decodeEntities(value);
}

function parseStartTag(s, start, parentSvg, out) {
  // s[start] === '<' 且 s[start+1] 为字母
  const n = s.length;
  let i = start + 1;
  const nameStart = i;
  while (i < n && isTagNameCode(s.charCodeAt(i))) i++;
  const tagLower = s.slice(nameStart, i).toLowerCase();
  const inSvg = Boolean(parentSvg || tagLower === 'svg');
  out.tagLower = tagLower;
  out.inSvg = inSvg;
  out.tag = inSvg ? canonicalSvgTagName(tagLower) : tagLower;
  const attrs = out.attrs;
  attrs.length = 0;
  let selfClosing = false;
  while (i < n) {
    while (i < n && isWhitespaceCode(s.charCodeAt(i))) i++;
    if (i >= n) break;
    const ch = s.charCodeAt(i);
    if (ch === 62) { i++; break; }
    if (ch === 47) {
      if (s.charCodeAt(i + 1) === 62) { selfClosing = true; i += 2; break; }
      i++;
      continue;
    }
    const aStart = i;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (isWhitespaceCode(c) || c === 61 || c === 62 || c === 47) break;
      i++;
    }
    let attrName = '';
    if (i > aStart) {
      const rawAttrName = s.slice(aStart, i);
      attrName = inSvg ? canonicalAttrName(rawAttrName, true) : rawAttrName.toLowerCase();
    }
    while (i < n && isWhitespaceCode(s.charCodeAt(i))) i++;
    let value = '';
    if (s.charCodeAt(i) === 61) {
      i++;
      while (i < n && isWhitespaceCode(s.charCodeAt(i))) i++;
      const qCode = s.charCodeAt(i);
      if (qCode === 34 || qCode === 39) {
        i++;
        const vStart = i;
        const closeQuote = s.indexOf(qCode === 34 ? '"' : "'", vStart);
        if (closeQuote < 0) {
          value = s.slice(vStart);
          i = n;
        } else {
          value = s.slice(vStart, closeQuote);
          i = closeQuote + 1;
        }
      } else {
        const vStart = i;
        while (i < n) {
          const c = s.charCodeAt(i);
          if (isWhitespaceCode(c) || c === 62) break;
          i++;
        }
        value = s.slice(vStart, i);
        // 无引号值紧跟的 /> 视为自闭合标记而非值的一部分（容错处理）。
        if (s.charCodeAt(i) === 62 && value.charCodeAt(value.length - 1) === 47) {
          value = value.slice(0, -1);
          selfClosing = true;
        }
      }
    }
    // 重复属性首者胜（HTML 规范：后续同名属性丢弃），避免 id/class 等后写覆盖先行值。
    if (attrName) {
      let dup = false;
      for (let k = 0; k < attrs.length; k += 2) {
        if (attrs[k] === attrName) { dup = true; break; }
      }
      if (!dup) {
        attrs.push(attrName, decodeAttrValue(value));
      }
    }
  }
  out.selfClosing = selfClosing;
  out.end = i;
  return out;
}

/**
 * 查找 rawtext/RCDATA 元素的真实结束标签：`</tag` 后必须紧跟空白、`>`、`/` 或 EOF，
 * 避免 `</scriptx>`、字符串里的 `</script` 前缀等误截断。直接在源串上做大小写
 * 无关比较，不索引整串 toLowerCase() 副本：U+0130 等字符小写展开会改变长度，
 * 会让副本下标与源串错位（M1300）。
 */
function findRawtextClose(s, from, tagLower) {
  const n = s.length;
  const tagLen = tagLower.length;
  let idx = from;
  while (idx < n) {
    const hit = s.indexOf('</', idx);
    if (hit < 0) return { contentEnd: n, after: n };
    const nameStart = hit + 2;
    if (nameStart + tagLen <= n
      && s.slice(nameStart, nameStart + tagLen).toLowerCase() === tagLower) {
      const next = s[nameStart + tagLen];
      if (next === undefined || next === '>' || next === '/' || isWhitespaceCode(s.charCodeAt(nameStart + tagLen))) {
        const gt = s.indexOf('>', nameStart + tagLen);
        return { contentEnd: hit, after: gt < 0 ? n : gt + 1 };
      }
    }
    idx = nameStart;
  }
  return { contentEnd: n, after: n };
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
  const stackTags = [];
  const parsedTag = { tag: '', tagLower: '', attrs: [], selfClosing: false, end: 0, inSvg: false };
  // Close the nearest open element whose tag is in `tags` (and everything
  // above it). The scan stops at the rule's scope barriers so e.g. an `<li>`
  // start inside a nested list never closes the outer `<li>`. Repeats so a
  // single start can close a cell and then its row (tr) or a row then its
  // section (tbody); the loop is bounded by stack depth.
  const closeImplied = (tags, barriers, repeat) => {
    for (;;) {
      let hit = -1;
      for (let k = stackTags.length - 1; k >= 0; k--) {
        const t = stackTags[k];
        if (t === 'template') break;
        if (tags.has(t)) { hit = k; break; }
        if (barriers && barriers.has(t)) break;
      }
      if (hit < 0) return;
      stack.length = hit + 1;
      stackTags.length = hit;
      if (!repeat) return;
    }
  };
  const currentSvg = () => {
    const len = stack.length;
    const t = stack[len - 1];
    if (len > 1 && t && t.nodeType === 1) return t._svgNamespace === true && t._tagLower !== 'foreignobject';
    return baseInSvg;
  };
  // True only immediately after a just-opened pre/listing (pending LF drop);
  // any non-text token clears it.
  let pendingLfDrop = false;
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (s.charCodeAt(i) !== 60) {
      let j = s.indexOf('<', i);
      if (j < 0) j = n;
      let rawText = s.slice(i, j);
      const parent = stack[stack.length - 1];
      if (pendingLfDrop) {
        rawText = dropLeadingLf(parent, rawText);
        pendingLfDrop = false;
      }
      if (rawText) append(parent, makeText(ownerDocument, decodeText(rawText)));
      i = j;
      continue;
    }
    if (s.charCodeAt(i + 1) === 33) {
      if (s.startsWith('<!--', i)) {
        pendingLfDrop = false;
        if (s.startsWith('<!-->', i)) {
          append(stack[stack.length - 1], makeComment(ownerDocument, ''));
          i += 5;
          continue;
        }
        if (s.startsWith('<!--->', i)) {
          append(stack[stack.length - 1], makeComment(ownerDocument, ''));
          i += 6;
          continue;
        }
        const endNormal = s.indexOf('-->', i + 4);
        const endBang = s.indexOf('--!>', i + 4);
        let end = -1;
        let closeLen = 3;
        if (endNormal >= 0 && (endBang < 0 || endNormal <= endBang)) {
          end = endNormal;
          closeLen = 3;
        } else if (endBang >= 0) {
          end = endBang;
          closeLen = 4;
        }
        const data = end < 0 ? s.slice(i + 4) : s.slice(i + 4, end);
        append(stack[stack.length - 1], makeComment(ownerDocument, data));
        i = end < 0 ? n : end + closeLen;
        continue;
      }
      if (s.startsWith('<![CDATA[', i)) {
        pendingLfDrop = false;
        const end = s.indexOf(']]>', i + 9);
        const data = end < 0 ? s.slice(i + 9) : s.slice(i + 9, end);
        append(stack[stack.length - 1], makeCData(ownerDocument, data));
        i = end < 0 ? n : end + 3;
        continue;
      }
      pendingLfDrop = false;
      const gt = s.indexOf('>', i);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    if (s.charCodeAt(i + 1) === 63) {
      pendingLfDrop = false;
      const gt = s.indexOf('>', i);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    if (s.charCodeAt(i + 1) === 47) {
      pendingLfDrop = false;
      let j = i + 2;
      while (j < n && isWhitespaceCode(s.charCodeAt(j))) j++;
      const nameStart = j;
      while (j < n && isTagNameCode(s.charCodeAt(j))) j++;
      const name = j > nameStart ? s.slice(nameStart, j).toLowerCase() : '';
      const gt = s.indexOf('>', j);
      i = gt < 0 ? n : gt + 1;
      if (!name) continue;
      if (name === 'br' && !currentSvg()) {
        append(stack[stack.length - 1], makeElement(ownerDocument, 'br', false));
        continue;
      }
      if (name === 'p' && !currentSvg()) {
        let inButtonScope = false;
        for (let k = stackTags.length - 1; k >= 0; k--) {
          const t = stackTags[k];
          if (t === 'p') { inButtonScope = true; break; }
          if (P_CLOSE_BARRIERS.has(t)) break;
        }
        if (!inButtonScope) {
          append(stack[stack.length - 1], makeElement(ownerDocument, 'p', false));
          continue;
        }
      }
      for (let k = stackTags.length - 1; k >= 0; k--) {
        if (stackTags[k] === name) {
          stack.length = k + 1;
          stackTags.length = k;
          break;
        }
      }
      continue;
    }
    if (isAsciiLetterCode(s.charCodeAt(i + 1))) {
      const parsed = parseStartTag(s, i, currentSvg(), parsedTag);
      if (!parsed.inSvg) {
        const rivals = IMPLIED_CLOSE_ON.get(parsed.tagLower);
        if (rivals) closeImplied(rivals, IMPLIED_CLOSE_BARRIERS.get(parsed.tagLower), true);
        if (P_CLOSING_START_TAGS.has(parsed.tagLower)) closeImplied(P_TAG_SET, P_CLOSE_BARRIERS, false);
      }
      const el = makeElement(ownerDocument, parsed.tag, parsed.inSvg);
      const parsedAttrs = parsed.attrs;
      for (let a = 0; a < parsedAttrs.length; a += 2) {
        el.setAttribute(parsedAttrs[a], parsedAttrs[a + 1]);
      }
      append(stack[stack.length - 1], el);
      i = parsed.end;
      if (PARSER_VOID_TAGS.has(parsed.tagLower) && !parsed.inSvg) {
        pendingLfDrop = false;
        continue;
      }
      if (parsed.selfClosing) {
        pendingLfDrop = false;
        continue;
      }
      if (!parsed.inSvg && (PARSER_RAWTEXT_TAGS.has(parsed.tagLower) || PARSER_RCDATA_TAGS.has(parsed.tagLower))) {
        const isRcdata = PARSER_RCDATA_TAGS.has(parsed.tagLower);
        const close = findRawtextClose(s, i, parsed.tagLower);
        let raw = s.slice(i, close.contentEnd);
        if (isRcdata) raw = dropLeadingLf(el, raw);
        if (raw) append(el, makeText(ownerDocument, isRcdata ? decodeText(raw) : raw));
        i = close.after;
        pendingLfDrop = false;
        continue;
      }
      stack.push(el);
      stackTags.push(parsed.tagLower);
      pendingLfDrop = !parsed.inSvg && LEADING_LF_DROP_TAGS.has(parsed.tagLower);
      continue;
    }
    let j = s.indexOf('<', i + 1);
    if (j < 0) j = n;
    let rawText = s.slice(i, j);
    const parent = stack[stack.length - 1];
    if (pendingLfDrop) {
      rawText = dropLeadingLf(parent, rawText);
      pendingLfDrop = false;
    }
    if (rawText) append(parent, makeText(ownerDocument, decodeText(rawText)));
    i = j;
  }
  return fragment;
}
