// 本文件为离线 Node 工具，不进入浏览器运行时；浏览器运行时请走 bake-lk2.mjs 纯数据入口。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { staticClassesOf } from '../m0/skeleton.mjs';
import { loadProductionCss } from '../m0/css-deps.mjs';
import { readGameSourceManifest } from '../m0/paths.mjs';
import { placeholderIndices } from '../m0/template-scanner.mjs';

export function readTextLf(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n');
}

export function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function loadTyporaModules(typoraRoot) {
  const imp = (rel) => import(pathToFileURL(path.join(typoraRoot, rel)).href);
  return Promise.all([
    imp('compat/src/css/compile.js'),
    imp('compat/src/ui/tree.js'),
    imp('src/layout/rust-backend.js'),
    imp('src/page/svg-markup.js'),
  ]).then(([compileMod, treeMod, backendMod, svgMod]) => ({
    compileCSS: compileMod.compileCSS,
    UINode: treeMod.UINode,
    layoutStyleOf: treeMod.layoutStyleOf,
    setActiveRules: treeMod.setActiveRules,
    setActiveVariables: treeMod.setActiveVariables,
    setMediaEnvironment: treeMod.setMediaEnvironment,
    setActivePseudoRules: treeMod.setActivePseudoRules,
    rootFontSizeOf: treeMod.rootFontSizeOf,
    compactStyle: backendMod.compactStyle,
    nativeInputIntrinsicSizing: backendMod.nativeInputIntrinsicSizing,
    svgIntrinsicOf: svgMod.svgIntrinsicOf,
  }));
}

export function extractHtmlRootContext(htmlText) {
  const clean = String(htmlText || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
  const htmlOpen = clean.match(/<html\b[^>]*>/i);
  const bodyOpen = clean.match(/<body\b[^>]*>/i);
  const classesOfTag = (tagText) => {
    if (!tagText) return [];
    const m = tagText.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    return m ? String(m[1] ?? m[2] ?? '').split(/\s+/).filter(Boolean).sort() : [];
  };
  const attrsOfTag = (tagText) => {
    const out = {};
    if (!tagText) return out;
    const re = /\b([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = re.exec(tagText)) !== null) {
      const k = m[1].toLowerCase();
      if (k !== 'class' && k !== 'style') out[k] = m[2] ?? m[3] ?? '';
    }
    return out;
  };
  return {
    htmlClasses: classesOfTag(htmlOpen && htmlOpen[0]),
    bodyClasses: classesOfTag(bodyOpen && bodyOpen[0]),
    htmlAttrs: attrsOfTag(htmlOpen && htmlOpen[0]),
    bodyAttrs: attrsOfTag(bodyOpen && bodyOpen[0]),
  };
}

export function sampleTextForPlaceholder(exprInfo, evidenceItem) {
  if (evidenceItem) {
    if (Array.isArray(evidenceItem.branchOrInlineLiterals) && evidenceItem.branchOrInlineLiterals.length > 0) {
      return String(evidenceItem.branchOrInlineLiterals[0]).slice(0, 32);
    }
    if (Array.isArray(evidenceItem.arrayElementVariation) && evidenceItem.arrayElementVariation.length > 0) {
      for (const v of evidenceItem.arrayElementVariation) {
        if (Array.isArray(v.sampleValues) && v.sampleValues.length > 0) return String(v.sampleValues[0]).slice(0, 32);
      }
    }
  }
  const expr = String((exprInfo && exprInfo.expr) || '');
  if (/\b(?:count|num|number|level|index|cost|score|hp|xp|gold|timer|elixir|pct|ratio|progress)\b/i.test(expr)) return '0';
  if (/['"]([^'"]{1,16})['"]/.test(expr)) {
    const m = expr.match(/['"]([^'"]{1,16})['"]/);
    if (m && !m[1].includes('<')) return m[1];
  }
  return '0';
}

function stripPlaceholders(text) {
  return String(text || '').replace(/__M0_EXPR_\d+__/g, '');
}

function cleanStaticAttrs(attrs, exprs, evidenceByExprIndex, stats) {
  const out = {};
  let hasFragmentSlot = false;
  let hasPlaceholderText = false;
  for (const a of attrs || []) {
    const nameLower = a.nameLower || String(a.name || '').toLowerCase();
    const rawVal = a.value === undefined || a.value === null ? '' : String(a.value);
    if (nameLower === 'class' || nameLower === 'style') continue;
    const indices = placeholderIndices(rawVal);
    if (indices.length === 0) {
      if (rawVal.includes('__M0_EXPR_')) continue;
      out[a.name] = rawVal;
      continue;
    }
    stats.dynamicAttrOccurrences += indices.length;
    if (nameLower === 'src') {
      out[a.name] = '';
      continue;
    }
    const cleaned = stripPlaceholders(rawVal).trim();
    if (cleaned && !cleaned.includes('__M0')) out[a.name] = cleaned;
  }

  const styleAttr = (attrs || []).find((a) => a.nameLower === 'style');
  let inlineStyle = null;
  if (styleAttr) {
    const parts = String(styleAttr.value || '').split(';');
    const kept = [];
    for (const part of parts) {
      const colon = part.indexOf(':');
      if (colon < 0) continue;
      const prop = part.slice(0, colon).trim();
      const val = part.slice(colon + 1).trim();
      if (!prop || !val) continue;
      if (val.includes('__M0_EXPR_')) {
        stats.dynamicStyleDeclSkipped += 1;
        continue;
      }
      kept.push(`${prop}: ${val}`);
    }
    if (kept.length > 0) inlineStyle = kept.join('; ');
  }

  for (const idx of new Set([...(attrs || []).flatMap((a) => placeholderIndices(a.value || '').concat(placeholderIndices(a.name || '')))])) {
    const ex = exprs && exprs[idx];
    if (ex && ex.context === 'fragment') hasFragmentSlot = true;
  }
  void evidenceByExprIndex;
  return { attrs: out, inlineStyle, hasFragmentSlot, hasPlaceholderText };
}

function applyInlineStyleToUINode(node, cssText) {
  if (!cssText) return;
  for (const decl of cssText.split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const key = decl.slice(0, colon).trim();
    const value = decl.slice(colon + 1).trim();
    if (!key || !value) continue;
    const camel = key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    node.style[camel] = value;
  }
}

function estimateTextMetrics(text, style) {
  const fontSize = Number.parseFloat(String(style.fontSize ?? '16')) || 16;
  const rawLh = style.lineHeight;
  let lineBoxHeight = fontSize * 1.2;
  if (typeof rawLh === 'number' && Number.isFinite(rawLh)) lineBoxHeight = rawLh;
  else if (typeof rawLh === 'string' && rawLh.trim() && rawLh.trim() !== 'normal') {
    const n = Number.parseFloat(rawLh);
    if (Number.isFinite(n)) lineBoxHeight = n;
  }
  const ascent = lineBoxHeight * 0.8;
  const descent = Math.max(0, lineBoxHeight - ascent);
  let width = 0;
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (cp > 0x2e80) width += fontSize;
    else if (/\s/.test(ch)) width += fontSize * 0.3;
    else width += fontSize * 0.56;
  }
  const letterSpacing = Number.parseFloat(String(style.letterSpacing ?? '0'));
  if (Number.isFinite(letterSpacing) && letterSpacing !== 0) width += letterSpacing * Math.max(0, Array.from(text).length - 1);
  return {
    width,
    ascent,
    descent,
    normalLineHeight: lineBoxHeight,
    xHeight: fontSize * 0.5,
    strutAscent: ascent,
    lineAscent: ascent,
    lineBoxHeight,
    spaceWidth: fontSize * 0.3,
    trimWidth: width,
    fontMetrics: {
      ascent,
      descent,
      strutAscent: ascent,
      normalLineHeight: lineBoxHeight,
      lineAscent: ascent,
      lineBoxHeight,
    },
  };
}

function buildTextBundleForNode(text, style) {
  if (!text || !text.trim()) {
    return {
      bundle: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 },
      hasPlaceholderText: false,
    };
  }
  const m = estimateTextMetrics(text, style);
  const bundle = {
    text,
    inline: null,
    textMetrics: {
      width: m.width,
      ascent: m.ascent,
      descent: m.descent,
      normalLineHeight: m.normalLineHeight,
      xHeight: m.xHeight,
      strutAscent: m.strutAscent,
      lineAscent: m.lineAscent,
      lineBoxHeight: m.lineBoxHeight,
    },
    fontMetrics: m.fontMetrics,
    metricsRev: 0,
  };
  return { bundle, hasPlaceholderText: true };
}

function nodeHasElementChild(uNode) {
  for (const c of uNode._children || []) if (c.nodeType === 1) return true;
  return false;
}

export function createGameStyleEnvironment({ gameDir, gameId, typoraModules, viewport, manifest }) {
  const m = manifest || readGameSourceManifest(gameDir);
  const cssSources = [];
  for (const rel of m.cssFiles || []) {
    const abs = path.join(gameDir, rel);
    if (isFile(abs)) cssSources.push(readTextLf(abs));
  }
  for (const st of m.inlineStyles || []) cssSources.push(st.css.replace(/\r\n?/g, '\n'));
  const combinedCss = cssSources.join('\n');
  const compiled = typoraModules.compileCSS(combinedCss, { width: viewport.width, height: viewport.height });

  const htmlFiles = m.htmlFilesRead && m.htmlFilesRead.length ? m.htmlFilesRead : [m.entry || 'game.html'];
  const htmlContexts = [];
  for (const rel of htmlFiles) {
    const abs = path.join(gameDir, rel);
    if (isFile(abs)) htmlContexts.push({ file: rel, ...extractHtmlRootContext(readTextLf(abs)) });
  }

  return {
    gameId,
    gameDir,
    manifest: m,
    viewport: { ...viewport },
    compiled,
    cssSources: m.cssFiles || [],
    htmlContexts,
    modules: typoraModules,
    setupEnvironment() {
      typoraModules.setMediaEnvironment({ width: viewport.width, height: viewport.height }, { devicePixelRatio: viewport.dpr });
      typoraModules.setActiveRules(compiled.rules);
      typoraModules.setActivePseudoRules(compiled.pseudoRules || []);
      typoraModules.setActiveVariables(compiled.dynamicVariables || compiled.variables || {});
    },
  };
}

export function computeSkeletonInitialStyles(env, skeleton, fragment, topEntry, options = {}) {
  env.setupEnvironment();
  const tm = env.modules;
  const vp = env.viewport;
  const exprs = (fragment && fragment.exprs) || [];
  const evidence = (topEntry && Array.isArray(topEntry.variationEvidence)) ? topEntry.variationEvidence : [];
  const evidenceByExprIndex = new Map();
  for (const ev of evidence) {
    if (ev && Number.isInteger(ev.exprIndex)) evidenceByExprIndex.set(ev.exprIndex, ev);
  }

  const stats = {
    dynamicAttrOccurrences: 0,
    dynamicStyleDeclSkipped: 0,
    fragmentSlotCount: 0,
    textPlaceholderCount: 0,
  };

  const htmlCtx = env.htmlContexts[0] || { htmlClasses: [], bodyClasses: [] };
  const htmlNode = new tm.UINode('html');
  htmlNode.className = htmlCtx.htmlClasses.join(' ');
  for (const [k, v] of Object.entries(htmlCtx.htmlAttrs || {})) htmlNode.attrs[k] = v;

  const bodyNode = new tm.UINode('body');
  bodyNode.className = htmlCtx.bodyClasses.join(' ');
  for (const [k, v] of Object.entries(htmlCtx.bodyAttrs || {})) bodyNode.attrs[k] = v;
  htmlNode.appendChild(bodyNode);

  let cursorParent = bodyNode;
  const hostContexts = (fragment && Array.isArray(fragment.hostContexts)) ? fragment.hostContexts : [];
  const chosenHost = options.hostContext || hostContexts[0] || null;
  let hostNode = null;
  if (chosenHost) {
    hostNode = new tm.UINode(chosenHost.tag || 'div');
    hostNode.className = (chosenHost.staticClasses || []).join(' ');
    cursorParent.appendChild(hostNode);
    cursorParent = hostNode;
  }

  const originalToUINode = new Map();
  const recordByTreeNode = new Map();

  const buildChildren = (treeNode, uiParent) => {
    const childElementIndices = [];
    let elemNum = 0;
    for (const child of treeNode.children || []) {
      if (child.tag === '#text') {
        const raw = String(child.text || '');
        if (!raw) continue;
        const indices = placeholderIndices(raw);
        let text = '';
        let nodeHasPlaceholder = false;
        if (indices.length === 0) {
          text = raw;
        } else {
          let cursor = 0;
          const re = /__M0_EXPR_(\d+)__/g;
          let m;
          while ((m = re.exec(raw)) !== null) {
            text += raw.slice(cursor, m.index);
            const idx = Number(m[1]);
            const ex = exprs[idx];
            cursor = m.index + m[0].length;
            if (ex && ex.context === 'fragment') {
              stats.fragmentSlotCount += 1;
              continue;
            }
            const evList = evidence.filter((e) => e && e.exprIndex === idx);
            text += sampleTextForPlaceholder(ex, evList[0] || null);
            nodeHasPlaceholder = true;
            stats.textPlaceholderCount += 1;
          }
          text += raw.slice(cursor);
          void indices;
        }
        if (text) {
          const textNode = new tm.UINode('#text');
          textNode.textContent = text;
          textNode._hasPlaceholder = nodeHasPlaceholder;
          uiParent.appendChild(textNode);
        }
        continue;
      }

      const uiNode = new tm.UINode(child.tag);
      const staticClasses = staticClassesOf(child);
      uiNode.className = staticClasses.join(' ');
      const attrClean = cleanStaticAttrs(child.attrs, exprs, evidenceByExprIndex, stats);
      for (const [k, v] of Object.entries(attrClean.attrs)) uiNode.attrs[k] = v;
      if (attrClean.inlineStyle) applyInlineStyleToUINode(uiNode, attrClean.inlineStyle);
      uiParent.appendChild(uiNode);
      uiNode._meta = {
        tag: child.tag,
        staticClasses,
        path: '',
        parentTreeNode: treeNode,
        hasFragmentSlot: attrClean.hasFragmentSlot,
        nodeHasPlaceholderAttr: placeholderIndices(JSON.stringify(child.attrs || [])).length > 0,
      };
      const recIdx = elemNum++;
      childElementIndices.push(recIdx);
      buildChildren(child, uiNode);
      recordByTreeNode.set(child, uiNode);
    }
    uiNodeChildrenMeta(uiParent, childElementIndices);
    return childElementIndices;
  };

  const uiNodeChildrenMeta = () => {};

  buildChildren(skeleton.tree, cursorParent);

  const rootParentFontPx = 16;
  let rootPx = rootParentFontPx;
  try {
    const r = Number(tm.rootFontSizeOf(htmlNode));
    if (Number.isFinite(r) && r > 0) rootPx = r;
  } catch {
    rootPx = rootParentFontPx;
  }

  const layoutsByOriginalIndex = new Array(skeleton.elementRecords.length);
  const treeOrderRecords = [];
  const collectRecords = (uiNode) => {
    if (uiNode.nodeType === 1) treeOrderRecords.push(uiNode);
    for (const c of uiNode._children || []) collectRecords(c);
  };
  for (const c of cursorParent._children || []) if (c.nodeType === 1) collectRecords(c);

  // Map UINode back to skeleton.elementRecords index via depth-first element order (identical traversal order to buildElementRecords).
  const elementNodesInDfs = treeOrderRecords.filter((n) => !(chosenHost && n === hostNode));
  if (elementNodesInDfs.length !== skeleton.elementRecords.length) {
    throw new Error(`computeSkeletonInitialStyles: UINode element count ${elementNodesInDfs.length} != skeleton elementRecords ${skeleton.elementRecords.length}`);
  }

  const visitHiddenSkeleton = (uiNode, displayNoneStyle) => {
    for (const child of uiNode._children || []) {
      if (child.nodeType !== 1) continue;
      const recIndex = elementNodesInDfs.indexOf(child);
      if (recIndex !== -1) {
        const origRec = skeleton.elementRecords[recIndex];
        const meta = child._meta || {};
        layoutsByOriginalIndex[recIndex] = {
          localIndex: origRec ? origRec.index : recIndex,
          tag: String(child.tagName || meta.tag || "div").toLowerCase(),
          staticClasses: origRec ? origRec.staticClasses.slice() : [],
          style: { ...displayNoneStyle },
          textBundle: { text: "", inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 },
          text: "",
          display: "none",
          hiddenByAncestor: true,
          ownFontPx: 16,
          path: origRec ? origRec.path : "",
          hasPlaceholderText: false,
          hasFragmentSlot: Boolean(meta.hasFragmentSlot),
        };
      }
      visitHiddenSkeleton(child, displayNoneStyle);
    }
  };

  const visitClean = (uiNode, parentFontPx) => {
    const recIndex = elementNodesInDfs.indexOf(uiNode);
    const rawStyle = tm.layoutStyleOf(uiNode);
    const tag = String(uiNode.tagName || "").toLowerCase();
    let style = tm.compactStyle(rawStyle, vp, parentFontPx, rootPx);

    let intrinsic = null;
    const nativeInput = tm.nativeInputIntrinsicSizing(uiNode, uiNode.style || {});
    if (nativeInput && nativeInput.stylePatch) style = { ...style, ...nativeInput.stylePatch };

    if (tag === "svg") {
      const attrs = uiNode.attrs || {};
      const size = tm.svgIntrinsicOf(attrs);
      if (size && Number(size.width) > 0 && Number(size.height) > 0) intrinsic = [Number(size.width), Number(size.height)];
      const numericAttr = (raw) => {
        const t = String(raw == null ? "" : raw).trim();
        if (!t || t.endsWith("%") || t.toLowerCase() === "auto") return null;
        const num = Number.parseFloat(t);
        return Number.isFinite(num) && num > 0 ? num : null;
      };
      const cssAuto = (v) => v == null || v === "" || String(v).trim().toLowerCase() === "auto";
      const hasViewBox = attrs.viewBox != null || attrs.viewbox != null;
      if (hasViewBox && numericAttr(attrs.width) == null && numericAttr(attrs.height) == null && cssAuto(style.width) && cssAuto(style.height)) {
        style = { ...style, width: "100%" };
      }
    }

    const parsedFont = Number.parseFloat(String(style.fontSize ?? ""));
    const ownFontPx = Number.isFinite(parsedFont) && parsedFont > 0 ? parsedFont : parentFontPx;
    const isDisplayNone = String(style.display || "").trim().toLowerCase() === "none";

    if (recIndex !== -1) {
      const origRec = skeleton.elementRecords[recIndex];
      let ownText = "";
      let hasPlaceholderText = false;
      for (const c of uiNode._children || []) {
        if (c.nodeType === 3 || String(c.tagName || "").toLowerCase() === "#text") {
          ownText += String(c.textContent || "");
          if (c._hasPlaceholder) hasPlaceholderText = true;
        }
      }
      const { bundle } = buildTextBundleForNode(ownText, style);
      const payload = nativeInput && nativeInput.intrinsic ? nativeInput.intrinsic : intrinsic;
      layoutsByOriginalIndex[recIndex] = {
        localIndex: origRec ? origRec.index : recIndex,
        tag,
        staticClasses: origRec ? origRec.staticClasses.slice() : [],
        style,
        textBundle: bundle,
        text: ownText,
        display: String(style.display || "block"),
        ownFontPx,
        path: origRec ? origRec.path : "",
        hasPlaceholderText,
        hasFragmentSlot: Boolean(uiNode._meta && uiNode._meta.hasFragmentSlot),
        ...(payload ? { intrinsic: payload } : {}),
      };
    }

    for (const child of uiNode._children || []) {
      if (child.nodeType !== 1) continue;
      if (isDisplayNone) visitHiddenSkeleton(child, { display: "none" });
      else visitClean(child, ownFontPx);
    }
  };

  for (const c of cursorParent._children || []) {
    if (c.nodeType !== 1) continue;
    visitClean(c, rootPx);
  }
  const topHasFragmentSlot = Boolean((topEntry && topEntry.slotCounts && topEntry.slotCounts.FragmentSlot) || stats.fragmentSlotCount);
  for (let i = 0; i < layoutsByOriginalIndex.length; i += 1) {
    const l = layoutsByOriginalIndex[i];
    if (l && topHasFragmentSlot && i === 0) l.hasFragmentSlot = true;
  }

  return {
    layouts: layoutsByOriginalIndex,
    rootFontSizePx: rootPx,
    htmlClasses: htmlCtx.htmlClasses,
    bodyClasses: htmlCtx.bodyClasses,
    hostContext: chosenHost ? { tag: chosenHost.tag, staticClasses: (chosenHost.staticClasses || []).slice() } : null,
    hostContextCount: hostContexts.length,
    stats,
    cssRuleCount: env.compiled.rules.length,
    hasHostElementChild: hostNode ? nodeHasElementChild(hostNode) : false,
  };
}

export { loadProductionCss };
