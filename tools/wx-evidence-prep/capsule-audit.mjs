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
//   position:absolute|fixed 且 top/right 任一声明超界（top>64px 或 right>110px，
//   含负值）→ no-candidate（双侧硬拒绝门，top 与 right 对称）；两者均落入区内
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
  if (text === '0' || text === '0px') return 0;
  const m = /^(-?\d+(?:\.\d+)?)px$/.exec(text);
  if (m) return Number(m[1]);
  const mRem = /^(-?\d+(?:\.\d+)?)rem$/.exec(text);
  if (mRem) return Number(mRem[1]) * 16;
  const mEm = /^(-?\d+(?:\.\d+)?)em$/.exec(text);
  if (mEm) return Number(mEm[1]) * 16;
  return null;
}

/** 极简 CSS 规则解析：selector { decls }（含 @media 内层规则）。
 *  返回 [{ selector, declarations: Map<prop, value>, inMedia }]。 */
export function parseCssRules(cssText) {
  const css = stripCssComments(cssText);
  const rules = [];
  const walk = (text, inMedia) => {
    let i = 0;
    const n = text.length;
    while (i < n) {
      const open = text.indexOf('{', i);
      if (open < 0) break;
      const selectorRaw = text.slice(i, open).trim();
      // 找匹配的右花括号
      let depth = 0;
      let close = -1;
      for (let j = open; j < n; j += 1) {
        if (text[j] === '{') depth += 1;
        else if (text[j] === '}') {
          depth -= 1;
          if (depth === 0) { close = j; break; }
        }
      }
      if (close < 0) break;
      const body = text.slice(open + 1, close);
      if (/^@media\b/i.test(selectorRaw)) {
        walk(body, true);
      } else if (/^@(keyframes|font-face|page|supports|layer)\b/i.test(selectorRaw)) {
        // @keyframes 内层是关键帧选择器；@font-face 等无元素选择器，跳过
      } else if (selectorRaw) {
        const declarations = new Map();
        for (const part of body.split(';')) {
          const colon = part.indexOf(':');
          if (colon <= 0) continue;
          const prop = part.slice(0, colon).trim().toLowerCase();
          const value = part.slice(colon + 1).trim().replace(/!important\s*$/i, '').trim();
          if (prop) declarations.set(prop, value);
        }
        for (const sel of selectorRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
          rules.push({ selector: sel, declarations, inMedia });
        }
      }
      i = close + 1;
    }
  };
  walk(css, false);
  return rules;
}

/** 从一条 CSS 规则的 declarations 中取 top/right/position（数值 px 或 null）。 */
export function rulePositionFacts(declarations) {
  const get = (prop) => (declarations && declarations.has(prop) ? declarations.get(prop) : null);
  return {
    position: get('position') ? String(get('position')).toLowerCase() : null,
    topPx: parseCssLengthPx(get('top')),
    rightPx: parseCssLengthPx(get('right')),
    topRaw: get('top'),
    rightRaw: get('right'),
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
    const topIn = facts.topPx !== null && facts.topPx >= 0 && facts.topPx <= CAPSULE_AVOIDANCE_ASSUMED.topMaxPx;
    const rightIn = facts.rightPx !== null && facts.rightPx >= 0 && facts.rightPx <= CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx;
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
    const topIn = facts.topPx !== null && facts.topPx >= 0 && facts.topPx <= CAPSULE_AVOIDANCE_ASSUMED.topMaxPx;
    const rightIn = facts.rightPx !== null && facts.rightPx >= 0 && facts.rightPx <= CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx;
    const rightDeclared = facts.rightPx !== null;
    const topDeclaredOut = facts.topPx !== null && !topIn;
    const rightDeclaredOut = rightDeclared && !rightIn;
    let verdict;
    let basis;
    if (positioned && topDeclaredOut) {
      verdict = 'no-candidate';
      basis = `选择器 ${rule.selector} 带右上语义 token，但 top:${facts.topRaw} 超出假定避让区上界 ${CAPSULE_AVOIDANCE_ASSUMED.topMaxPx}px（top 硬拒绝门，与 right 侧对称）`;
    } else if (positioned && topIn && rightIn) {
      verdict = 'candidate-overlap';
      basis = `选择器 ${rule.selector} 带右上语义 token [${anchorTokens.join(', ')}]，且 position:${facts.position}、top:${facts.topRaw}、right:${facts.rightRaw} 落入假定避让区（top≤${CAPSULE_AVOIDANCE_ASSUMED.topMaxPx}px、right≤${CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx}px）`;
    } else if (positioned && rightDeclaredOut) {
      verdict = 'no-candidate';
      basis = `选择器 ${rule.selector} 带右上语义 token，但 right:${facts.rightRaw} 超出假定避让区右界 ${CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx}px`;
    } else if (positioned) {
      verdict = 'candidate-overlap';
      basis = `选择器 ${rule.selector} 带右上语义 token 且 position:${facts.position}（top=${facts.topRaw ?? '未声明'}、right=${facts.rightRaw ?? '未声明'}），其最终盒位置由布局决定、静态不可确证，按候选上报`;
    } else {
      // 未显式定位的右上语义元素（如 flex 子项 hud-right）：可能被父容器贴到右上。
      // 升级条件（任一）：① 存在贴右上角容器（findTopRightContainers）；
      // ② 选择器本身含 hud/topbar 祖先 token（如 .hud .hud-tr、.hud-tr）且声明了
      //    right（贴右布局意图，即使本元素无 position 也贴在父容器右缘）；
      // ③ 选择器声明了 right 且祖先链含 hud/topbar/header 语义。
      const hasContainer = containers.length > 0;
      const selectorTokens = [...selectorClassTokens(rule.selector), ...selectorIdTokens(rule.selector)];
      const hasHudAncestor = selectorTokens.some((tok) => TOPBAR_TOKENS.some((t) => tok.toLowerCase().includes(t)));
      const upgrade = !rightDeclaredOut && (hasContainer || (hasHudAncestor && rightDeclared && rightIn));
      verdict = upgrade ? 'candidate-overlap' : 'no-candidate';
      const padTokens = selectorTokens.join(' ');
      basis = upgrade
        ? `选择器 ${rule.selector} 带右上语义 token [${anchorTokens.join(', ')}] 且无显式定位；${hasContainer ? `页面存在贴右上角容器 [${containers.map((c) => c.selector).join(', ')}]` : `选择器 [${padTokens}] 含 hud/topbar 祖先语义且声明 right:${facts.rightRaw}，元素贴父容器右缘可能压入胶囊避让区`}`
        : (rightDeclaredOut
          ? `选择器 ${rule.selector} 带右上语义 token 但无显式定位且声明 right:${facts.rightRaw} 超出假定避让区右界 ${CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx}px（right 硬门），即使含 hud 祖先语义也不升级`
          : `选择器 ${rule.selector} 带右上语义 token 但无显式定位、未声明 right 且未发现贴右上角容器；静态证据不足以判重叠`);
    }
    findings.push({
      selector: rule.selector,
      anchorTokens,
      position: facts.position,
      topPx: facts.topPx,
      rightPx: facts.rightPx,
      topRaw: facts.topRaw,
      rightRaw: facts.rightRaw,
      verdict,
      basis,
      sourceFile: rule.sourceFile,
      inMedia: rule.inMedia,
      evidenceLayer: 'pending-real-device-verify',
    });
  }

  // HTML 内联 style / style 块里的右上语义元素补充扫描（内联 style 的 top/right 声明）
  for (const input of htmlInputs) {
    const text = String(input.text);
    // <style> 块
    const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/gi;
    let sm;
    while ((sm = styleRe.exec(text)) !== null) {
      const innerFindings = evaluateCapsuleOverlap([{ path: `${input.path}#style-block`, kind: 'css', text: sm[1] }]);
      for (const f of innerFindings.findings) findings.push(f);
    }
    // 内联 style= 元素
    const inlineRe = /<[a-zA-Z][^>]*\sstyle\s*=\s*"([^"]*)"[^>]*>/g;
    let im;
    while ((im = inlineRe.exec(text)) !== null) {
      const styleText = im[1];
      if (!/position\s*:\s*(absolute|fixed)/i.test(styleText)) continue;
      const topM = /top\s*:\s*([^;]+)/i.exec(styleText);
      const rightM = /right\s*:\s*([^;]+)/i.exec(styleText);
      const topPx = topM ? parseCssLengthPx(topM[1]) : null;
      const rightPx = rightM ? parseCssLengthPx(rightM[1]) : null;
      const topIn = topPx !== null && topPx >= 0 && topPx <= CAPSULE_AVOIDANCE_ASSUMED.topMaxPx;
      const rightIn = rightPx !== null && rightPx >= 0 && rightPx <= CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx;
      const topDeclaredOut = topPx !== null && !topIn;
      const rightDeclaredOut = rightPx !== null && !rightIn;
      if (!topDeclaredOut && !rightDeclaredOut && (topIn || rightIn)) {
        findings.push({
          selector: '(inline style)',
          anchorTokens: [],
          position: (/position\s*:\s*(absolute|fixed)/i.exec(styleText) || [])[1]?.toLowerCase() || null,
          topPx,
          rightPx,
          topRaw: topM ? topM[1].trim() : null,
          rightRaw: rightM ? rightM[1].trim() : null,
          verdict: 'candidate-overlap',
          basis: `内联 style 含绝对/固定定位且 top/right 落入假定避让区（top=${topM ? topM[1].trim() : '未声明'}、right=${rightM ? rightM[1].trim() : '未声明'}）`,
          sourceFile: input.path,
          inMedia: false,
          evidenceLayer: 'pending-real-device-verify',
        });
      }
    }
  }

  // 同一选择器在基础规则 + 媒体查询里出现两条是正常 CSS，不重复计数：
  // 按 (selector, sourceFile, verdict, topRaw, rightRaw, position) 去重，
  // 首条（字典序稳定来源）保留；findings 排序后去重保证确定性。
  findings.sort((a, b) =>
    (a.sourceFile < b.sourceFile ? -1 : a.sourceFile > b.sourceFile ? 1 : 0) ||
    (a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0) ||
    (String(a.topRaw || '') < String(b.topRaw || '') ? -1 : String(a.topRaw || '') > String(b.topRaw || '') ? 1 : 0) ||
    (String(a.rightRaw || '') < String(b.rightRaw || '') ? -1 : String(a.rightRaw || '') > String(b.rightRaw || '') ? 1 : 0));
  const deduped = [];
  const seenKeys = new Set();
  for (const f of findings) {
    const key = `${f.selector}|${f.sourceFile}|${f.verdict}|${f.topRaw ?? ''}|${f.rightRaw ?? ''}|${f.position ?? ''}`;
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
  const present = new Set(sorted);
  for (const preferred of prefer) {
    if (present.has(preferred)) htmlFiles.push(preferred);
  }
  for (const name of sorted) {
    if (/\.html$/i.test(name) && !htmlFiles.includes(name)) htmlFiles.push(name);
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
      evidenceLayer: 'pending-real-device-verify',
    };
  }
  const inputs = [];
  for (const rel of htmlFiles) {
    try {
      inputs.push({ path: rel, kind: 'html', text: fs.readFileSync(path.join(siteDir, rel), 'utf8') });
    } catch { /* 读不到单个文件则跳过该文件 */ }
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
