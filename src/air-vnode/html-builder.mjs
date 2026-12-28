/**
 * buildDocumentFromHtml：从完整 HTML 字符串构建 VirtualDocument。
 * doctype 跳过；<html>/<head>/<body> 结构保真挂载（重复 <html>/<head>/<body>
 * 包装元素归并到文档的 html/head/body，不在 body 内嵌套 head/body 元素；
 * 包装属性按首者胜合并）；html 内外的游离节点按原文档出现顺序并入 body。
 * 返回 VirtualDocument（与 air-assembly / air-web-boot / air-vnode 调用方契约一致），
 * 纯 JS，无 DOM 依赖。
 */
import { VirtualDocument } from './document.mjs';
import { parseHtmlFragment } from './html-parser.mjs';
import { adoptInto } from './nodes.mjs';

function isHtmlWrapper(node, tag) {
  return Boolean(
    node && node.nodeType === 1 && node._svgNamespace !== true && node._tagLower === tag,
  );
}

function mergeMissingAttrs(target, source) {
  for (const [key, value] of source._attrs) {
    if (!target.hasAttribute(key)) target.setAttribute(key, value == null ? '' : String(value));
  }
}

export function buildDocumentFromHtml(fullHtml, defaultView = null) {
  const doc = new VirtualDocument(defaultView);
  const html = String(fullHtml == null ? '' : fullHtml);
  if (!html.trim()) {
    doc._clearDirty();
    return doc;
  }

  const fragment = parseHtmlFragment(html, { ownerDocument: doc });
  const topNodes = [...fragment.childNodes];
  const docHtml = doc.documentElement;
  const docHead = doc.head;
  const docBody = doc.body;
  const headNodes = [];
  const bodyNodes = [];

  const appendWrapper = (wrapper) => {
    if (isHtmlWrapper(wrapper, 'head')) {
      mergeMissingAttrs(docHead, wrapper);
      for (const c of [...wrapper.childNodes]) headNodes.push(c);
      return true;
    }
    if (isHtmlWrapper(wrapper, 'body')) {
      mergeMissingAttrs(docBody, wrapper);
      for (const c of [...wrapper.childNodes]) bodyNodes.push(c);
      return true;
    }
    return false;
  };

  for (const n of topNodes) {
    if (isHtmlWrapper(n, 'html')) {
      mergeMissingAttrs(docHtml, n);
      for (const c of [...n.childNodes]) {
        if (!appendWrapper(c)) bodyNodes.push(c);
      }
    } else if (!appendWrapper(n)) {
      bodyNodes.push(n);
    }
  }

  for (const n of headNodes) docHead.appendChild(n);
  for (const n of bodyNodes) docBody.appendChild(n);

  adoptInto(doc.documentElement, doc);
  doc._rebuildIdIndex();
  doc._clearDirty();
  return doc;
}
