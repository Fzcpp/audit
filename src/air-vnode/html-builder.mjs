/**
 * buildDocumentFromHtml：从完整 HTML 字符串构建 VirtualDocument。
 * doctype 跳过；<html>/<head>/<body> 结构保真挂载，body 内容之外的顶层节点
 * （html 元素之外的兄弟）按出现顺序并入 body（容错，见模块头注）。
 * 纯 JS，无 DOM 依赖。
 */
import { VirtualDocument } from './document.mjs';
import { parseHtmlFragment } from './html-parser.mjs';
import { adoptInto } from './nodes.mjs';

export function buildDocumentFromHtml(fullHtml, defaultView = null) {
  const doc = new VirtualDocument(defaultView);
  const html = String(fullHtml == null ? '' : fullHtml);
  if (!html.trim()) return doc;
  const fragment = parseHtmlFragment(html, { ownerDocument: doc });
  const topNodes = [...fragment.childNodes];
  // 找到（或新建）html/head/body，把解析结果归并进去。
  let srcHtml = topNodes.find((n) => n.nodeType === 1 && n._tagLower === 'html') || null;
  const others = topNodes.filter((n) => n !== srcHtml);
  if (srcHtml) {
    for (const n of others) {
      // html 之外的顶层节点（doctype 已跳过）并入 body 末尾。
      adoptInto(n, doc);
      doc.body.appendChild(n);
    }
    // 用解析出的 html/head/body 替换默认骨架。
    const srcHead = srcHtml.childNodes.find((n) => n.nodeType === 1 && n._tagLower === 'head') || null;
    const srcBody = srcHtml.childNodes.find((n) => n.nodeType === 1 && n._tagLower === 'body') || null;
    const stray = srcHtml.childNodes.filter((n) => n !== srcHead && n !== srcBody);
    const docHtml = doc.documentElement;
    const docHead = doc.head;
    const docBody = doc.body;
    if (srcHead) {
      for (const c of [...srcHead.childNodes]) docHead.appendChild(c);
      for (const [k, v] of srcHead._attrs) docHead.setAttribute(k, v);
    }
    if (srcBody) {
      for (const c of [...srcBody.childNodes]) docBody.appendChild(c);
      for (const [k, v] of srcBody._attrs) docBody.setAttribute(k, v);
    }
    for (const c of stray) docBody.appendChild(c);
    for (const [k, v] of srcHtml._attrs) docHtml.setAttribute(k, v);
    // html 的其余子节点（head/body 之外）已并入 body；丢弃空的源 html。
  } else {
    // 无 <html>：顶层节点全部并入 body（head 标签若出现则进 head）。
    for (const n of topNodes) {
      if (n.nodeType === 1 && n._tagLower === 'head') {
        for (const c of [...n.childNodes]) doc.head.appendChild(c);
        for (const [k, v] of n._attrs) doc.head.setAttribute(k, v);
      } else if (n.nodeType === 1 && n._tagLower === 'body') {
        for (const c of [...n.childNodes]) doc.body.appendChild(c);
        for (const [k, v] of n._attrs) doc.body.setAttribute(k, v);
      } else {
        doc.body.appendChild(n);
      }
    }
  }
  adoptInto(doc.documentElement, doc);
  doc._rebuildIdIndex();
  doc._clearDirty();
  return doc;
}
