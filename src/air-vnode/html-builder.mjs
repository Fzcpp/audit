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
  const topNodes = fragment.childNodes;
  const docHtml = doc.documentElement;
  const docHead = doc.head;
  const docBody = doc.body;
  const headNodes = [];
  const bodyNodes = [];

  // Iterative depth-first walk (explicit stack) so pathological wrapper
  // nesting (<body><body>... thousands deep) expands without call-stack
  // overflow. Pushing children in reverse preserves encounter order:
  // wrapper attributes merge first-wins in document order and non-wrapper
  // nodes land in their sink in the same order the recursive walk used.
  // Stack frames use parallel node/sink arrays (no per-node frame object).
  const stackNodes = [];
  const stackSinks = [];
  for (let i = topNodes.length - 1; i >= 0; i -= 1) {
    stackNodes.push(topNodes[i]);
    stackSinks.push(bodyNodes);
  }
  while (stackNodes.length > 0) {
    const c = stackNodes.pop();
    const sink = stackSinks.pop();
    let target = null;
    if (isHtmlWrapper(c, 'html')) {
      mergeMissingAttrs(docHtml, c);
      target = sink;
    } else if (isHtmlWrapper(c, 'head')) {
      mergeMissingAttrs(docHead, c);
      target = headNodes;
    } else if (isHtmlWrapper(c, 'body')) {
      mergeMissingAttrs(docBody, c);
      target = bodyNodes;
    }
    if (target === null) {
      sink.push(c);
    } else {
      const kids = c.childNodes;
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        stackNodes.push(kids[i]);
        stackSinks.push(target);
      }
    }
  }

  for (const n of headNodes) docHead.appendChild(n);
  for (const n of bodyNodes) docBody.appendChild(n);

  adoptInto(doc.documentElement, doc);
  doc._rebuildIdIndex();
  doc._clearDirty();
  return doc;
}
