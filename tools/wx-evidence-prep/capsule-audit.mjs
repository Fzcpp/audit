// 右上角胶囊避让区静态审计：只读解析 9 款游戏现行 site 入口 HTML/CSS，
// 报告哪些右上角元素可能与微信小游戏右上角胶囊按钮（getMenuButtonBoundingClientRect
// 区域）重叠。全部结论标 pending-real-device-verify，不下真机结论——胶囊的
// 实际位置/尺寸只有 wx.getMenuButtonBoundingClientRect() 在真机返回后才知道，
// 本地静态审计只能算「在假定胶囊避让区内的元素命中」。
//
// 胶囊避让区假定值（静态审计用，全部标【未证实待验】）：
// - 右上角矩形：top 0..64px、right 0..110px（常见胶囊宽度约 87px + 右边距，
//   高度约 32px + 状态栏；取保守上界 64×110）。该假定来自公开经验值，
//   真机须以 wx.getMenuButtonBoundingClientRect() 实测替换。
// - 判定方法：元素具名（含 hud-right / topbar / hud-tr 等右上语义类名/id）；
//   position:absolute|fixed 且向下/向右声明超界（top>64px 或 right>110px）
//   → no-candidate（负 top/负 right 更贴近视口顶缘/右缘，仍属避让区内而非区外）；
//   显式声明 bottom（数值 px）且 top 未落区内的底部锚定元素一律排除，与 bottom
//   数值大小无关（bottom:16px 贴底与 bottom:200px 同样不属顶部避让区）。两者均落入区内
//   → candidate；声明缺失（未声明 top 或 right）时位置静态不可确证，按 candidate
//   上报；或元素为 HUD 容器子元素且容器贴右上角（top 与 right 同时 ≤ 阈值）——
//   这类「语义命中」只报候选，不冒称像素级重叠。未显式定位且声明 right 超界的
//   元素即使含 hud 祖先语义也不升级（right 硬门同样适用，M128 R1 P2-3）。

import fs from 'node:fs';
import path from 'node:path';

/** 静态审计假定的胶囊避让区上界（CSS 像素，相对视口右上角）。全部为经验假定，真机以
 *  wx.getMenuButtonBoundingClientRect() 实测为准（docs/07 §8.2 L4）。 */
export const CAPSULE_AVOIDANCE_ASSUMED = Object.freeze({
  topMaxPx: 64,
  rightMaxPx: 110,
  note: '经验假定值（胶囊宽约 87px + 右边距、高约 32px + 状态栏的保守上界）；真机须用 wx.getMenuButtonBoundingClientRect() 实测 rect 替换，本审计不下真机结论（pending-real-device-verify）',
});

const RIGHT_ANCHOR_TOKENS = ['hud-right', 'hud-tr', 'topbar-right', 'top-right', 'toolbar-right', 'header-right', 'topRight'];
const TOPBAR_TOKENS = ['topbar', 'top-bar', 'hud', 'header', 'toolbar'];

function toPosixPath(p) {
  return String(p).replace(/\\/g, '/');
}

function stripCssComments(css) {
  return String(css).replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseCssLengthPx(raw) {
  if (raw == null) return null;
  const text = String(raw).trim().toLowerCase();
  if (/^[+-]?0(?:\.0+)?(?:px)?$/.test(text)) return 0;
  const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))px$/.exec(text);
  if (m) return Number(m[1]);
  const mRem = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))rem$/.exec(text);
  if (mRem) return Number(mRem[1]) * 16;
  const mEm = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))em$/.exec(text);
  if (mEm) return Number(mEm[1]) * 16;
  return null;
}

/** 按分隔符切分字符串，忽略引号字符串与圆括号/方括号内部的分隔符（如 data URI 里的 ; 和 :）。 */
function splitTopLevel(text, delimiter) {
  const parts = [];
  let start = 0;
  let quote = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') { parenDepth += 1; continue; }
    if (ch === ')' && parenDepth > 0) { parenDepth -= 1; continue; }
    if (ch === '[') { bracketDepth += 1; continue; }
    if (ch === ']' && bracketDepth > 0) { bracketDepth -= 1; continue; }
    if (ch === delimiter && parenDepth === 0 && bracketDepth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function findTopLevelColon(text) {
  let quote = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') { parenDepth += 1; continue; }
    if (ch === ')' && parenDepth > 0) { parenDepth -= 1; continue; }
    if (ch === '[') { bracketDepth += 1; continue; }
    if (ch === ']' && bracketDepth > 0) { bracketDepth -= 1; continue; }
    if (ch === ':' && parenDepth === 0 && bracketDepth === 0) return i;
  }
  return -1;
}

function parseDeclarationBlock(body) {
  const declarations = new Map();
  for (const part of splitTopLevel(body, ';')) {
    const colon = findTopLevelColon(part);
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim().replace(/!important\s*$/i, '').trim();
    if (/^-?[a-z_][a-z0-9_-]*$/.test(prop) && value) declarations.set(prop, value);
  }
  return declarations;
}

function expandInsetShorthand(declarations) {
  if (!declarations.has('inset')) return declarations;
  const parts = String(declarations.get('inset')).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0 || parts.length > 4 || parts.some((p) => /^(auto|var\(|calc\()/i.test(p))) return declarations;
  const [t, r = t, b = t, l = r] = parts;
  const next = new Map(declarations);
  if (!next.has('top')) next.set('top', t);
  if (!next.has('right')) next.set('right', r);
  if (!next.has('bottom')) next.set('bottom', b);
  if (!next.has('left')) next.set('left', l);
  return next;
}

/** 极简 CSS 规则解析：selector { decls }（含 @media/@supports 内层规则）。
 *  字符串与 url(...) 内部的花括号、分号、冒号、逗号不影响选择器/声明切分。 */
export function parseCssRules(cssText) {
  const css = stripCssComments(cssText);
  const rules = [];
  const findBlockEnd = (text, openIdx) => {
    let depth = 0;
    let quote = null;
    for (let j = openIdx; j < text.length; j += 1) {
      const ch = text[j];
      if (quote) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return j;
      }
    }
    return -1;
  };
  const walk = (text, inMedia) => {
    let i = 0;
    const n = text.length;
    while (i < n) {
      while (i < n && (/\s/.test(text[i]) || text[i] === ';' || text[i] === '}')) i += 1;
      if (i >= n) break;
      let open = -1;
      let skippedStatement = false;
      let quote = null;
      for (let j = i; j < n; j += 1) {
        const ch = text[j];
        if (quote) {
          if (ch === '\\') { j += 1; continue; }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '{') { open = j; break; }
        if (ch === ';') { i = j + 1; open = -1; skippedStatement = true; break; }
      }
      if (open < 0) {
        if (skippedStatement) continue;
        break;
      }
      const selectorRaw = text.slice(i, open).trim();
      const close = findBlockEnd(text, open);
      if (close < 0) break;
      const body = text.slice(open + 1, close);
      if (/^@(media|supports|layer|container)\b/i.test(selectorRaw)) {
        walk(body, inMedia || /^@(media|supports|container)\b/i.test(selectorRaw));
      } else if (!selectorRaw.startsWith('@')) {
        const declarations = parseDeclarationBlock(body);
        for (const sel of splitTopLevel(selectorRaw, ',').map((s) => s.trim()).filter(Boolean)) {
          rules.push({ selector: sel, declarations, inMedia });
        }
      }
      i = close + 1;
    }
  };
  walk(css, false);
  return rules;
}

/** 从一条 CSS 规则的 declarations 中取 top/right/bottom/position（数值 px 或 null）。 */
export function rulePositionFacts(declarations) {
  const expanded = expandInsetShorthand(declarations || new Map());
  const get = (prop) => (expanded && expanded.has(prop) ? expanded.get(prop) : null);
  return {
    position: get('position') ? String(get('position')).toLowerCase().replace(/\s*\!.*/, '') : null,
    topPx: parseCssLengthPx(get('top')),
    rightPx: parseCssLengthPx(get('right')),
    bottomPx: parseCssLengthPx(get('bottom')),
    topRaw: get('top'),
    rightRaw: get('right'),
    bottomRaw: get('bottom'),
  };
}

function selectorClassTokens(selector) {
  const tokens = [];
  const re = /\.([A-Za-z_][A-Za-z0-9_-]*)/g;
  let m;
  while ((m = re.exec(selector)) !== null) tokens.push(m[1]);
  return tokens;
}

function selectorIdTokens(selector) {
  const tokens = [];
  const re = /#([A-Za-z_][A-Za-z0-9_-]*)/g;
  let m;
  while ((m = re.exec(selector)) !== null) tokens.push(m[1]);
  return tokens;
}

/** 判定选择器是否带右上角语义。原则：名字里带 top/tright 的右上 token 才算；
 *  单纯 `-right` 后缀（foot-right/dp-right 等底部/面板元素）不算右上语义，
 *  避免误报。返回命中 token 列表。 */
export function selectorRightAnchorTokens(selector) {
  const classes = selectorClassTokens(selector);
  const ids = selectorIdTokens(selector);
  const hits = [];
  const anchorSet = new Set(RIGHT_ANCHOR_TOKENS.map((t) => t.toLowerCase()));
  for (const tok of [...classes, ...ids]) {
    const lower = tok.toLowerCase();
    if (anchorSet.has(lower)) hits.push(tok);
    else if (/(^|-)tr(?=$|-)/.test(lower) && /(hud|top)/i.test(tok)) hits.push(tok);
    else if (lower.endsWith('-top-right') || lower.endsWith('-topright')) hits.push(tok);
  }
  return hits;
}

/** 判定一组规则是否存在「贴右上角的容器」：选择器含 topbar/hud/header 语义 token，
 *  且 position 为 absolute|fixed，top 与 right 数值同时落入避让区上界内。 */
export function findTopRightContainers(rules) {
  const containers = [];
  for (const rule of rules) {
    const facts = rulePositionFacts(rule.declarations);
    if (facts.position !== 'absolute' && facts.position !== 'fixed') continue;
    const classes = selectorClassTokens(rule.selector);
    const ids = selectorIdTokens(rule.selector);
    const tokens = [...classes, ...ids];
    const semantic = tokens.filter((tok) => TOPBAR_TOKENS.some((t) => tok.toLowerCase().includes(t)));
    if (semantic.length === 0) continue;
    const topIn = facts.topPx !== null && facts.topPx <= CAPSULE_AVOIDANCE_ASSUMED.topMaxPx;
    const rightIn = facts.rightPx !== null && facts.rightPx <= CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx;
    if (topIn && rightIn) {
      containers.push({
        selector: rule.selector,
        semanticTokens: semantic,
        position: facts.position,
        topPx: facts.topPx,
        rightPx: facts.rightPx,
        inMedia: rule.inMedia,
      });
    }
  }
  return containers;
}

// 判定区间：假定胶囊位于视口顶部 0..topMaxPx、右侧右缘回退 rightMaxPx 的矩形内。
// topPx <= topMaxPx（含负值，负值更靠上仍在顶部区域）；rightPx <= rightMaxPx
// （含负值，负值更贴右缘仍在胶囊区）。top > topMaxPx 或 right > rightMaxPx 才是
// 硬拒绝方向；显式声明 bottom（数值 px）且 top 未落区内时按底部锚定排除，
// 不论 bottom 数值是 16px 还是 200px（贴底元素不属顶部避让区）。
function evaluateOverlapVerdict({ positioned, facts, topRaw, rightRaw }) {
  const topPx = facts.topPx;
  const rightPx = facts.rightPx;
  const topMax = CAPSULE_AVOIDANCE_ASSUMED.topMaxPx;
  const rightMax = CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx;
  const topDeclared = topPx !== null;
  const rightDeclared = rightPx !== null;
  const topIn = topDeclared && topPx <= topMax;
  const rightIn = rightDeclared && rightPx <= rightMax;
  const topOut = topDeclared && topPx > topMax;
  const rightOut = rightDeclared && rightPx > rightMax;

  if (positioned) {
    if (topOut) return { verdict: 'no-candidate', reason: 'top-out', topIn, rightIn, topOut, rightOut };
    if (rightOut) return { verdict: 'no-candidate', reason: 'right-out', topIn, rightIn, topOut, rightOut };
    // 底部锚定（声明 bottom 数值）且 top 未落入区内 → 非顶部重叠候选
    if (!topIn && facts.bottomPx !== null && facts.bottomRaw != null) {
      return { verdict: 'no-candidate', reason: 'bottom-out', topIn, rightIn, topOut, rightOut };
    }
    if (topIn && rightIn) return { verdict: 'candidate-overlap', reason: 'both-in', topIn, rightIn, topOut, rightOut };
    return { verdict: 'candidate-overlap', reason: 'partial-or-undeclared', topIn, rightIn, topOut, rightOut };
  }

  // 未显式 position:absolute|fixed
  if (topOut) return { verdict: 'no-candidate', reason: 'top-out', topIn, rightIn, topOut, rightOut };
  if (rightOut) return { verdict: 'no-candidate', reason: 'right-out', topIn, rightIn, topOut, rightOut };
  return { verdict: null, reason: 'unpositioned-check-container', topIn, rightIn, topOut, rightOut };
}

/** 对单个游戏的 HTML+CSS 文本集做胶囊重叠静态判定（纯函数，可单测）。
 *  inputs: [{ path, kind: 'html'|'css', text }]
 *  返回候选命中列表：每项含 selector、命中依据、判定（candidate-overlap|no-candidate）、
 *  证据层级恒为 pending-real-device-verify。 */
export function evaluateCapsuleOverlap(inputs) {
  const findings = [];
  const cssInputs = (inputs || []).filter((i) => i.kind === 'css');
  const htmlInputs = (inputs || []).filter((i) => i.kind === 'html');

  const allRules = [];
  for (const input of cssInputs) {
    for (const rule of parseCssRules(input.text)) {
      allRules.push({ ...rule, sourceFile: input.path });
    }
  }

  const containers = findTopRightContainers(allRules);

  for (const rule of allRules) {
    const anchorTokens = selectorRightAnchorTokens(rule.selector);
    if (anchorTokens.length === 0) continue;
    const facts = rulePositionFacts(rule.declarations);
    const positioned = facts.position === 'absolute' || facts.position === 'fixed';
    const check = evaluateOverlapVerdict({ positioned, facts });
    let verdict;
    let basis;
    if (check.verdict === 'no-candidate') {
      verdict = 'no-candidate';
      basis = check.reason === 'top-out'
        ? `选择器 ${rule.selector} 带右上语义 token，但 top:${facts.topRaw} 超出假定避让区上界 ${CAPSULE_AVOIDANCE_ASSUMED.topMaxPx}px（top 硬拒绝门，与 right 侧对称）`
        : (check.reason === 'bottom-out'
          ? `选择器 ${rule.selector} 带右上语义 token 但为底部锚定（声明 bottom:${facts.bottomRaw} 且 top 未落顶部假定避让区 ${CAPSULE_AVOIDANCE_ASSUMED.topMaxPx}px 内），排除右上角候选`
          : `选择器 ${rule.selector} 带右上语义 token，但 right:${facts.rightRaw} 超出假定避让区右界 ${CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx}px`);
    } else if (positioned) {
      verdict = 'candidate-overlap';
      basis = check.reason === 'both-in'
        ? `选择器 ${rule.selector} 带右上语义 token [${anchorTokens.join(', ')}]，且 position:${facts.position}、top:${facts.topRaw}、right:${facts.rightRaw} 落入假定避让区（top≤${CAPSULE_AVOIDANCE_ASSUMED.topMaxPx}px、right≤${CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx}px）`
        : `选择器 ${rule.selector} 带右上语义 token 且 position:${facts.position}（top=${facts.topRaw ?? '未声明'}、right=${facts.rightRaw ?? '未声明'}），其最终盒位置由布局决定、静态不可确证，按候选上报`;
    } else {
      const hasContainer = containers.length > 0;
      const selectorTokens = [...selectorClassTokens(rule.selector), ...selectorIdTokens(rule.selector)];
      const hasHudAncestor = selectorTokens.some((tok) => TOPBAR_TOKENS.some((t) => tok.toLowerCase().includes(t)));
      const rightDeclared = facts.rightPx !== null;
      const bottomOut = facts.bottomPx !== null && !check.topIn;
      const upgrade = !bottomOut && (hasContainer || (hasHudAncestor && rightDeclared && check.rightIn));
      verdict = upgrade ? 'candidate-overlap' : 'no-candidate';
      const padTokens = selectorTokens.join(' ');
      basis = upgrade
        ? `选择器 ${rule.selector} 带右上语义 token [${anchorTokens.join(', ')}] 且无显式定位；${hasContainer ? `页面存在贴右上角容器 [${containers.map((c) => c.selector).join(', ')}]` : `选择器 [${padTokens}] 含 hud/topbar 祖先语义且声明 right:${facts.rightRaw}，元素贴父容器右缘可能压入胶囊避让区`}`
        : (bottomOut
          ? `选择器 ${rule.selector} 无显式定位且声明 bottom:${facts.bottomRaw} 底部锚定，不升级右上角候选`
          : `选择器 ${rule.selector} 带右上语义 token 但无显式定位、未声明 right 且未发现贴右上角容器；静态证据不足以判重叠`);
    }
    findings.push({
      selector: rule.selector,
      anchorTokens,
      position: facts.position,
      topPx: facts.topPx,
      rightPx: facts.rightPx,
      bottomPx: facts.bottomPx,
      topRaw: facts.topRaw,
      rightRaw: facts.rightRaw,
      verdict,
      basis,
      sourceFile: rule.sourceFile,
      inMedia: rule.inMedia,
      evidenceLayer: 'pending-real-device-verify',
    });
  }

  // HTML 内联 style / style 块里的右上语义元素补充扫描
  for (const input of htmlInputs) {
    const text = String(input.text);
    const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/gi;
    let sm;
    while ((sm = styleRe.exec(text)) !== null) {
      const innerFindings = evaluateCapsuleOverlap([{ path: `${input.path}#style-block`, kind: 'css', text: sm[1] }]);
      for (const f of innerFindings.findings) findings.push(f);
    }

    const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g;
    let tagMatch;
    let inlineIndex = 0;
    while ((tagMatch = tagRe.exec(text)) !== null) {
      const tagText = tagMatch[0];
      const styleAttr = /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tagText);
      if (!styleAttr) continue;
      const styleText = styleAttr[1] ?? styleAttr[2] ?? styleAttr[3] ?? '';
      const declarations = expandInsetShorthand(parseDeclarationBlock(styleText));
      const facts = rulePositionFacts(declarations);
      const positioned = facts.position === 'absolute' || facts.position === 'fixed';
      const check = evaluateOverlapVerdict({ positioned, facts });
      inlineIndex += 1;
      const idAttr = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tagText);
      const classAttr = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tagText);
      const tagLabel = idAttr ? `${tagMatch[1]}#${idAttr[1] ?? idAttr[2]}` : (classAttr ? `${tagMatch[1]}.${String(classAttr[1] ?? classAttr[2]).trim().split(/\s+/).join('.')}` : tagMatch[1]);
      const isCandidate = positioned && check.verdict === 'candidate-overlap' && (check.topIn || check.rightIn);
      const isNoCandidate = check.verdict === 'no-candidate';
      if (!isCandidate && !isNoCandidate) continue;
      findings.push({
        selector: `(inline style #${inlineIndex}: ${tagLabel})`,
        anchorTokens: [],
        position: facts.position,
        topPx: facts.topPx,
        rightPx: facts.rightPx,
        bottomPx: facts.bottomPx,
        topRaw: facts.topRaw,
        rightRaw: facts.rightRaw,
        verdict: isCandidate ? 'candidate-overlap' : 'no-candidate',
        basis: `内联 style（${tagLabel}）含绝对/固定定位（top=${facts.topRaw ?? '未声明'}、right=${facts.rightRaw ?? '未声明'}），${isCandidate ? '落入假定避让区' : '超出假定避让区边界'}`,
        sourceFile: input.path,
        inMedia: false,
        evidenceLayer: 'pending-real-device-verify',
      });
    }
  }

  // 完全相同的 (selector, sourceFile, inMedia, verdict, topRaw, rightRaw, bottomRaw, position)
  // 才合并；不同媒体规则或不同内联元素不互相吞掉。
  findings.sort((a, b) =>
    (a.sourceFile < b.sourceFile ? -1 : a.sourceFile > b.sourceFile ? 1 : 0) ||
    (a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0) ||
    (String(a.topRaw || '') < String(b.topRaw || '') ? -1 : String(a.topRaw || '') > String(b.topRaw || '') ? 1 : 0) ||
    (String(a.rightRaw || '') < String(b.rightRaw || '') ? -1 : String(a.rightRaw || '') > String(b.rightRaw || '') ? 1 : 0));
  const deduped = [];
  const seenKeys = new Set();
  for (const f of findings) {
    const key = `${f.selector}|${f.sourceFile}|${f.verdict}|${f.topRaw ?? ''}|${f.rightRaw ?? ''}|${f.bottomRaw ?? ''}|${f.position ?? ''}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(f);
  }
  findings.length = 0;
  findings.push(...deduped);
  const candidates = findings.filter((f) => f.verdict === 'candidate-overlap');
  return {
    findings,
    candidateCount: candidates.length,
    hasCandidate: candidates.length > 0,
    topRightContainers: containers,
    assumedAvoidance: CAPSULE_AVOIDANCE_ASSUMED,
  };
}

/** 发现游戏 site 目录的入口文件：优先 game.html，其次 index.html；CSS 为同级 *.css。
 *  返回 { htmlFiles: [rel...], cssFiles: [rel...] }（相对 site 根，posix）。
 *  CSS 递归两层（ui/*.css、styles/*.css、assets/*.css 都有现行游戏在用），
 *  跳过 node_modules/.git，避免误扫依赖样式。 */
export function discoverSiteEntrypoints(siteDir) {
  const htmlFiles = [];
  const cssFiles = [];
  const prefer = ['game.html', 'index.html'];
  let names = [];
  try {
    names = fs.readdirSync(siteDir);
  } catch {
    names = [];
  }
  const sorted = [...names].sort();
  const fileSet = new Set(sorted.filter((name) => {
    try { return fs.statSync(path.join(siteDir, name)).isFile(); } catch { return false; }
  }));
  for (const preferred of prefer) {
    if (fileSet.has(preferred)) htmlFiles.push(preferred);
  }
  for (const name of sorted) {
    if (fileSet.has(name) && /\.html$/i.test(name) && !htmlFiles.includes(name)) htmlFiles.push(name);
  }
  const collectCss = (dirAbs, relPrefix, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dirAbs).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(dirAbs, name);
      let st = null;
      try { st = fs.statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (depth < 2 && name !== 'node_modules' && name !== '.git') {
          collectCss(full, `${relPrefix}${name}/`, depth + 1);
        }
      } else if (st.isFile() && /\.css$/i.test(name)) {
        cssFiles.push(`${relPrefix}${name}`);
      }
    }
  };
  collectCss(siteDir, '', 0);
  cssFiles.sort();
  return { htmlFiles, cssFiles };
}

/** 扫描单个游戏：读 site 入口 HTML/CSS 文本后跑 evaluateCapsuleOverlap。
 *  siteDir 不存在或无入口时 status=pending（不硬失败）。 */
export function auditGameCapsuleOverlap(gameId, siteDir) {
  let stat = null;
  try { stat = fs.statSync(siteDir); } catch { stat = null; }
  if (!stat || !stat.isDirectory()) {
    return {
      gameId,
      siteDir: toPosixPath(siteDir),
      status: 'pending',
      reason: 'site 目录不存在（worktree 子模块未初始化时经主检出 AUDIT_GAMES_ROOT 读取；本机缺产物时标 pending 不硬失败）',
      htmlFiles: [],
      cssFiles: [],
      findings: [],
      candidateCount: 0,
      hasCandidate: false,
      assumedAvoidance: CAPSULE_AVOIDANCE_ASSUMED,
      evidenceLayer: 'pending-real-device-verify',
    };
  }
  const { htmlFiles, cssFiles } = discoverSiteEntrypoints(siteDir);
  if (htmlFiles.length === 0) {
    return {
      gameId,
      siteDir: toPosixPath(siteDir),
      status: 'pending',
      reason: 'site 目录无 HTML 入口',
      htmlFiles,
      cssFiles,
      findings: [],
      candidateCount: 0,
      hasCandidate: false,
      assumedAvoidance: CAPSULE_AVOIDANCE_ASSUMED,
      evidenceLayer: 'pending-real-device-verify',
    };
  }
  const inputs = [];
  let readableHtmlCount = 0;
  for (const rel of htmlFiles) {
    try {
      inputs.push({ path: rel, kind: 'html', text: fs.readFileSync(path.join(siteDir, rel), 'utf8') });
      readableHtmlCount += 1;
    } catch { /* 读不到单个文件则跳过该文件 */ }
  }
  if (readableHtmlCount === 0) {
    return {
      gameId,
      siteDir: toPosixPath(siteDir),
      status: 'pending',
      reason: 'site 目录 HTML 入口均不可读',
      htmlFiles,
      cssFiles,
      findings: [],
      candidateCount: 0,
      hasCandidate: false,
      assumedAvoidance: CAPSULE_AVOIDANCE_ASSUMED,
      evidenceLayer: 'pending-real-device-verify',
    };
  }
  for (const rel of cssFiles) {
    try {
      inputs.push({ path: rel, kind: 'css', text: fs.readFileSync(path.join(siteDir, rel), 'utf8') });
    } catch { /* 同上 */ }
  }
  const result = evaluateCapsuleOverlap(inputs);
  return {
    gameId,
    siteDir: toPosixPath(siteDir),
    status: 'ok',
    htmlFiles,
    cssFiles,
    findings: result.findings,
    candidateCount: result.candidateCount,
    hasCandidate: result.hasCandidate,
    topRightContainers: result.topRightContainers,
    assumedAvoidance: CAPSULE_AVOIDANCE_ASSUMED,
    evidenceLayer: 'pending-real-device-verify',
  };
}
