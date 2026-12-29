/**
 * 离线 CSS 抽取前端：通过注入的页面 evaluate 函数在浏览器里遍历样式表，
 * 递归展开 CSSStyleRule / CSSMediaRule / CSSSupportsRule / CSSLayerRule / 嵌套 CSSStyleRule，
 * 再用 selector-compile 归一化为 RuleTable 数据（供 AIR1 STYLE_RULES 段保存）。
 *
 * 零 node: 导入、零外部依赖；浏览器能力只经注入的 evaluateFn 访问（页面侧函数完全自包含）。
 */

import {
  SelectorCompileError,
  compileSelectorCached,
  normalizeMediaQuery,
  normalizeDeclaration,
} from './selector-compile.mjs';

/**
 * 页面侧函数：必须完全自包含（可被序列化后注入浏览器执行）。
 * pageArg.documentOverride 仅供单测注入伪文档；真实浏览器走 globalThis['document']。
 */
function airCollectPageRules(pageArg) {
  var doc = (pageArg && pageArg.documentOverride)
    || (typeof globalThis !== 'undefined' ? globalThis['document'] : null);
  var result = {
    rules: [],
    skippedSheets: 0,
    skippedSheetDetails: [],
    mediaRuleCount: 0,
    sheetCount: 0,
  };
  if (!doc) return result;

  function collapse(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function splitTopLevel(text, delimiter) {
    var segments = [];
    var depth = 0;
    var quote = null;
    var start = 0;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') { if (depth > 0) depth--; }
      else if (ch === delimiter && depth === 0) {
        segments.push(text.slice(start, i));
        start = i + 1;
      }
    }
    segments.push(text.slice(start));
    return segments;
  }

  function combineNestedSelector(parentSelector, childSelector) {
    var child = collapse(childSelector);
    if (!parentSelector) return child;
    var parents = splitTopLevel(collapse(parentSelector), ',');
    var children = splitTopLevel(child, ',');
    var out = [];
    for (var i = 0; i < parents.length; i++) {
      var p = collapse(parents[i]);
      for (var j = 0; j < children.length; j++) {
        var c = collapse(children[j]);
        if (!c) continue;
        if (c.indexOf('&') !== -1) out.push(c.split('&').join(p));
        else out.push(p + ' ' + c);
      }
    }
    return out.join(', ');
  }

  function splitMediaAnd(branch) {
    var tokens = [];
    var depth = 0;
    var quote = null;
    var start = 0;
    for (var i = 0; i < branch.length; i++) {
      var ch = branch.charAt(i);
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') { if (depth > 0) depth--; }
      else if (depth === 0 && ch.toLowerCase() === 'a') {
        if (branch.slice(i, i + 3).toLowerCase() === 'and') {
          var prev = i > 0 ? branch.charAt(i - 1) : ' ';
          var next = i + 3 < branch.length ? branch.charAt(i + 3) : ' ';
          if (/\s/.test(prev) && /\s/.test(next)) {
            tokens.push(collapse(branch.slice(start, i)));
            start = i + 3;
            i += 2;
          }
        }
      }
    }
    tokens.push(collapse(branch.slice(start)));
    var out = [];
    for (var t = 0; t < tokens.length; t++) {
      if (tokens[t]) out.push(tokens[t]);
    }
    return out;
  }

  function stripSupportedMediaType(branch) {
    var tokens = splitMediaAnd(branch);
    var rest = [];
    for (var i = 0; i < tokens.length; i++) {
      var lower = tokens[i].toLowerCase();
      if (lower === 'screen' || lower === 'all' || lower === 'only screen' || lower === 'only all') continue;
      rest.push(tokens[i]);
    }
    return rest.join(' and ');
  }

  function combineMedia(parentText, childText) {
    var p = collapse(parentText);
    var c = collapse(childText);
    if (!p) return c;
    if (!c) return p;
    var parents = splitTopLevel(p, ',');
    var children = splitTopLevel(c, ',');
    var out = [];
    for (var i = 0; i < parents.length; i++) {
      var parentBranch = collapse(parents[i]);
      for (var j = 0; j < children.length; j++) {
        var childBranch = collapse(children[j]);
        if (!parentBranch || !childBranch) continue;
        var childRest = stripSupportedMediaType(childBranch);
        if (!childRest) {
          out.push(parentBranch);
        } else {
          out.push(parentBranch + ' and ' + childRest);
        }
      }
    }
    return out.join(', ');
  }

  function collectDeclarations(style) {
    var declarations = [];
    if (!style) return declarations;
    var length = typeof style.length === 'number' ? style.length : 0;
    for (var i = 0; i < length; i++) {
      var prop = '';
      if (typeof style.item === 'function') prop = style.item(i);
      if (!prop) prop = style[i];
      if (prop === null || prop === undefined || prop === '') continue;
      prop = String(prop);
      var value = '';
      if (typeof style.getPropertyValue === 'function') value = style.getPropertyValue(prop);
      else if (typeof style[prop] === 'string') value = style[prop];
      var priority = '';
      if (typeof style.getPropertyPriority === 'function') priority = style.getPropertyPriority(prop);
      declarations.push({
        prop: prop,
        value: String(value == null ? '' : value),
        priority: String(priority == null ? '' : priority),
      });
    }
    return declarations;
  }

  function conditionTextOf(rule) {
    if (typeof rule.conditionText === 'string') return rule.conditionText;
    return '';
  }

  function walkRuleList(ruleList, context) {
    if (!ruleList) return;
    var count = typeof ruleList.length === 'number' ? ruleList.length : 0;
    for (var i = 0; i < count; i++) {
      var rule = ruleList[i];
      if (!rule || typeof rule !== 'object') continue;
      var type = typeof rule.type === 'number' ? rule.type : -1;
      // CSSKeyframesRule (7, CSSRule.KEYFRAMES_RULE) and CSSPageRule (6) are
      // not element style rules. Real CSSOM keyframe children are
      // CSSKeyframeRule (8) exposing keyText only (no selectorText); skipping
      // the whole subtree also removes named @page rules (type 6,
      // selectorText e.g. "chapter1"/":first") that would otherwise emit
      // bogus element rules.
      if (type === 7 || type === 8 || type === 6) continue;
      var selectorText = typeof rule.selectorText === 'string' ? rule.selectorText : '';
      var hasStyle = !!(rule.style && typeof rule.style.length === 'number');
      var childRules = rule.cssRules && typeof rule.cssRules.length === 'number' ? rule.cssRules : null;

      if (selectorText && (type === 1 || hasStyle)) {
        var effectiveSelector = combineNestedSelector(context.selectorText, selectorText);
        result.rules.push({
          selectorText: effectiveSelector,
          // M57: no longer copying rule.cssText per rule — a real CSSOM
          // cssText getter re-serializes the whole rule (expensive on large
          // sheets) and no Stage-3 consumer reads the field (extractRules
          // uses selectorText/media/supports/container/declarations only;
          // the field is kept as '' for shape stability).
          cssText: '',
          mediaText: context.mediaText || '',
          supportsText: (context.supportsText || ''),
          containerText: (context.containerText || ''),
          declarations: collectDeclarations(rule.style),
          orderInPage: result.rules.length,
        });
        if (childRules) {
          walkRuleList(childRules, {
            selectorText: effectiveSelector,
            mediaText: context.mediaText,
            supportsText: context.supportsText,
            containerText: context.containerText,
          });
        }
        continue;
      }

      var mediaText = null;
      if (type === 4 || (rule.media && typeof rule.media.mediaText === 'string') || typeof rule.mediaText === 'string') {
        mediaText = rule.media && typeof rule.media.mediaText === 'string'
          ? rule.media.mediaText
          : (typeof rule.mediaText === 'string' ? rule.mediaText : '');
      }
      if (mediaText !== null) {
        result.mediaRuleCount++;
        if (childRules) {
          walkRuleList(childRules, {
            selectorText: context.selectorText,
            mediaText: combineMedia(context.mediaText, mediaText),
            supportsText: context.supportsText,
            containerText: context.containerText,
          });
        }
        continue;
      }

      // @supports (CSS rule type 12) and @container (CSSContainerRule, type
      // 14): record the condition text so the compiler can emit it on the
      // emitted rule. Multiple nested conditions combine as "outer and
      // inner" with each level parenthesised; evaluation stays with the
      // runtime consumer (this collector only preserves the text).
      var isSupports = type === 12;
      var isContainer = type === 14
        || (typeof rule.name === 'string' && typeof rule.conditionText === 'string' && type !== 12);
      if ((isSupports || isContainer || typeof rule.conditionText === 'string') && childRules) {
        var cond = collapse(conditionTextOf(rule));
        var nextContext = {
          selectorText: context.selectorText,
          mediaText: context.mediaText,
          supportsText: context.supportsText,
          containerText: context.containerText,
        };
        if (cond) {
          if (isContainer) {
            var named = typeof rule.name === 'string' && rule.name
              ? rule.name + ' ' + cond
              : cond;
            nextContext.containerText = context.containerText
              ? '(' + context.containerText + ') and (' + named + ')'
              : named;
          } else {
            nextContext.supportsText = context.supportsText
              ? '(' + context.supportsText + ') and (' + cond + ')'
              : cond;
          }
        }
        walkRuleList(childRules, nextContext);
        continue;
      }

      // CSSLayerRule（layer block）与其他分组规则：透明递归展开。
      if (childRules) walkRuleList(childRules, context);
    }
  }

  var sheets = doc.styleSheets;
  var sheetCount = sheets && typeof sheets.length === 'number' ? sheets.length : 0;
  result.sheetCount = sheetCount;
  for (var s = 0; s < sheetCount; s++) {
    var sheet = sheets[s];
    if (!sheet) continue;
    var cssRules;
    try {
      cssRules = sheet.cssRules;
    } catch (err) {
      result.skippedSheets++;
      var href = '';
      try { href = sheet.href || ''; } catch (hrefErr) { href = ''; }
      result.skippedSheetDetails.push({
        index: s,
        href: String(href),
        errorName: err && err.name ? String(err.name) : 'Error',
      });
      continue;
    }
    if (!cssRules) continue;
    walkRuleList(cssRules, { selectorText: '', mediaText: '', supportsText: '', containerText: '' });
  }
  return result;
}

/**
 * 页面侧函数：收集 @font-face 规则（同样完全自包含）。
 */
function airCollectPageFontFaces(pageArg) {
  var doc = (pageArg && pageArg.documentOverride)
    || (typeof globalThis !== 'undefined' ? globalThis['document'] : null);
  var result = { fontFaces: [], skippedSheets: 0, skippedSheetDetails: [] };
  if (!doc) return result;

  function collapse(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function stripQuotes(value) {
    var text = collapse(value);
    if (text.length >= 2) {
      var first = text.charAt(0);
      var last = text.charAt(text.length - 1);
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        return text.slice(1, -1);
      }
    }
    return text;
  }

  function collectDeclarations(style) {
    var declarations = [];
    if (!style) return declarations;
    var length = typeof style.length === 'number' ? style.length : 0;
    for (var i = 0; i < length; i++) {
      var prop = '';
      if (typeof style.item === 'function') prop = style.item(i);
      if (!prop) prop = style[i];
      if (prop === null || prop === undefined || prop === '') continue;
      prop = String(prop);
      var value = '';
      if (typeof style.getPropertyValue === 'function') value = style.getPropertyValue(prop);
      else if (typeof style[prop] === 'string') value = style[prop];
      var priority = '';
      if (typeof style.getPropertyPriority === 'function') priority = style.getPropertyPriority(prop);
      declarations.push({
        prop: prop,
        value: String(value == null ? '' : value),
        priority: String(priority == null ? '' : priority),
      });
    }
    return declarations;
  }

  function walkRuleList(ruleList) {
    if (!ruleList) return;
    var count = typeof ruleList.length === 'number' ? ruleList.length : 0;
    for (var i = 0; i < count; i++) {
      var rule = ruleList[i];
      if (!rule || typeof rule !== 'object') continue;
      var type = typeof rule.type === 'number' ? rule.type : -1;
      var selectorText = typeof rule.selectorText === 'string' ? rule.selectorText : '';
      var hasStyle = !!(rule.style && typeof rule.style.length === 'number');
      var childRules = rule.cssRules && typeof rule.cssRules.length === 'number' ? rule.cssRules : null;
      var cssText = typeof rule.cssText === 'string' ? rule.cssText : '';
      var isFontFace = type === 5 || (!selectorText && hasStyle && /^\s*@font-face\b/i.test(cssText));
      if (!selectorText && hasStyle) {
        var declarations = collectDeclarations(rule.style);
        var fields = {
          family: '', src: '', weight: '', style: '', stretch: '', unicodeRange: '', display: '',
        };
        for (var d = 0; d < declarations.length; d++) {
          var decl = declarations[d];
          var prop = decl.prop.toLowerCase();
          if (prop === 'font-family') fields.family = stripQuotes(decl.value);
          else if (prop === 'src') fields.src = collapse(decl.value);
          else if (prop === 'font-weight') fields.weight = collapse(decl.value);
          else if (prop === 'font-style') fields.style = collapse(decl.value);
          else if (prop === 'font-stretch') fields.stretch = collapse(decl.value);
          else if (prop === 'unicode-range') fields.unicodeRange = collapse(decl.value);
          else if (prop === 'font-display') fields.display = collapse(decl.value);
        }
        if (isFontFace || fields.family || fields.src) {
          result.fontFaces.push({
            family: fields.family,
            src: fields.src,
            weight: fields.weight,
            style: fields.style,
            stretch: fields.stretch,
            unicodeRange: fields.unicodeRange,
            display: fields.display,
            declarations: declarations,
          });
        }
      }
      if (childRules) walkRuleList(childRules);
    }
  }

  var sheets = doc.styleSheets;
  var sheetCount = sheets && typeof sheets.length === 'number' ? sheets.length : 0;
  for (var s = 0; s < sheetCount; s++) {
    var sheet = sheets[s];
    if (!sheet) continue;
    var cssRules;
    try {
      cssRules = sheet.cssRules;
    } catch (err) {
      result.skippedSheets++;
      var href = '';
      try { href = sheet.href || ''; } catch (hrefErr) { href = ''; }
      result.skippedSheetDetails.push({
        index: s,
        href: String(href),
        errorName: err && err.name ? String(err.name) : 'Error',
      });
      continue;
    }
    if (!cssRules) continue;
    walkRuleList(cssRules);
  }
  return result;
}

/**
 * 抽取页面样式规则并归一化为 RuleTable。
 * @param {(pageFn: Function, arg: any) => Promise<any>} evaluateFn 注入的页面 evaluate 函数（如 page.evaluate）
 * @param {object} [options]
 * @returns {Promise<{rules: object[], stats: object, parseErrorDetails: object[], skippedSheetDetails: object[]}>}
 */
export async function extractRulesFromPage(evaluateFn, options = {}) {
  if (typeof evaluateFn !== 'function') {
    throw new TypeError('extractRulesFromPage requires an evaluateFn function');
  }
  void options;
  const collected = await evaluateFn(airCollectPageRules, {});
  if (!collected || typeof collected !== 'object' || !Array.isArray(collected.rules)) {
    throw new Error('extractRulesFromPage: page collector returned malformed result');
  }
  const rules = [];
  const parseErrorDetails = [];
  const unsupportedMediaDetails = [];
  let selectorCount = 0;
  let parseErrors = 0;
  let droppedUnsupportedMedia = 0;
  let order = 0;
  for (const rawRule of collected.rules) {
    if (!rawRule || typeof rawRule !== 'object') continue;
    let compiled;
    try {
      compiled = compileSelectorCached(String(rawRule.selectorText == null ? '' : rawRule.selectorText));
    } catch (err) {
      if (err instanceof SelectorCompileError) {
        parseErrors++;
        parseErrorDetails.push({
          selectorText: String(rawRule.selectorText == null ? '' : rawRule.selectorText),
          mediaText: String(rawRule.mediaText == null ? '' : rawRule.mediaText),
          orderInPage: Number.isInteger(rawRule.orderInPage) ? rawRule.orderInPage : null,
          position: err.position,
          message: err.message,
        });
        continue;
      }
      throw err;
    }
    const media = normalizeMediaQuery(rawRule.mediaText == null ? '' : String(rawRule.mediaText));
    // Fail closed on partially understood media: the runtime consumer
    // (src/air-style/resolver.mjs matchesMedia) ignores media.unsupported on
    // object media, so emitting such a rule would apply it unconditionally
    // (fail-open). Drop the rule instead of emitting bounds that ride along
    // with unsupported features; the drop is recorded in stats/details.
    if (media && Array.isArray(media.unsupported) && media.unsupported.length > 0) {
      droppedUnsupportedMedia++;
      unsupportedMediaDetails.push({
        selectorText: String(rawRule.selectorText == null ? '' : rawRule.selectorText),
        mediaText: String(rawRule.mediaText == null ? '' : rawRule.mediaText),
        media,
        orderInPage: Number.isInteger(rawRule.orderInPage) ? rawRule.orderInPage : null,
      });
      continue;
    }
    const declarations = [];
    const rawDeclarations = Array.isArray(rawRule.declarations) ? rawRule.declarations : [];
    for (const decl of rawDeclarations) {
      if (!decl || typeof decl !== 'object') continue;
      const normalized = normalizeDeclaration(decl.prop, decl.value);
      declarations.push({
        prop: normalized.prop,
        raw: normalized.raw,
        important: String(decl.priority == null ? '' : decl.priority).toLowerCase() === 'important',
        kind: normalized.kind,
        normalized: normalized.normalized,
      });
    }
    selectorCount += compiled.ast.type === 'selectorList' && Array.isArray(compiled.ast.selectors)
      ? compiled.ast.selectors.length
      : 1;
    const supportsText = String(rawRule.supportsText == null ? '' : rawRule.supportsText).trim();
    const containerText = String(rawRule.containerText == null ? '' : rawRule.containerText).trim();
    rules.push({
      selectorAst: compiled.ast,
      selectorKey: compiled.key,
      specificity: compiled.specificity,
      media,
      supports: supportsText ? supportsText : null,
      container: containerText ? containerText : null,
      order,
      declarations,
    });
    order++;
  }
  return {
    rules,
    stats: {
      ruleCount: rules.length,
      selectorCount,
      mediaRuleCount: Number.isFinite(collected.mediaRuleCount) ? collected.mediaRuleCount : 0,
      skippedSheets: Number.isFinite(collected.skippedSheets) ? collected.skippedSheets : 0,
      parseErrors,
      droppedUnsupportedMedia,
    },
    parseErrorDetails,
    unsupportedMediaDetails,
    skippedSheetDetails: Array.isArray(collected.skippedSheetDetails) ? collected.skippedSheetDetails : [],
  };
}

/**
 * 抽取页面 @font-face 规则（可选流程）。
 * @param {(pageFn: Function, arg: any) => Promise<any>} evaluateFn
 * @param {object} [options]
 * @returns {Promise<{fontFaces: object[], stats: {fontFaceCount: number, skippedSheets: number}}>}
 */
export async function extractFontFaceRules(evaluateFn, options = {}) {
  if (typeof evaluateFn !== 'function') {
    throw new TypeError('extractFontFaceRules requires an evaluateFn function');
  }
  void options;
  const collected = await evaluateFn(airCollectPageFontFaces, {});
  if (!collected || typeof collected !== 'object' || !Array.isArray(collected.fontFaces)) {
    throw new Error('extractFontFaceRules: page collector returned malformed result');
  }
  const fontFaces = collected.fontFaces.map((face) => ({
    family: String(face.family == null ? '' : face.family),
    src: String(face.src == null ? '' : face.src),
    weight: String(face.weight == null ? '' : face.weight),
    style: String(face.style == null ? '' : face.style),
    stretch: String(face.stretch == null ? '' : face.stretch),
    unicodeRange: String(face.unicodeRange == null ? '' : face.unicodeRange),
    display: String(face.display == null ? '' : face.display),
    declarations: Array.isArray(face.declarations)
      ? face.declarations.map((decl) => ({
        prop: String(decl.prop == null ? '' : decl.prop),
        value: String(decl.value == null ? '' : decl.value),
        priority: String(decl.priority == null ? '' : decl.priority),
      }))
      : [],
  }));
  return {
    fontFaces,
    stats: {
      fontFaceCount: fontFaces.length,
      skippedSheets: Number.isFinite(collected.skippedSheets) ? collected.skippedSheets : 0,
    },
  };
}
