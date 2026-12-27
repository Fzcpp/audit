/**
 * 行内样式对象：支持常见驼峰 props（也接受短横线键）、`cssText`、`setProperty`/
 * `getPropertyValue`/`removeProperty`、`item()` 与具名索引。每次实际变更都通过
 * onChange 回调写入节点（节点侧同步回属性表与脏位）。同值写入不触发 onChange。
 * 纯 JS，无 DOM 依赖。
 *
 * 长手值语法（M697，落实 M689 C1）：已登记长手按 style-grammar.mjs 的
 * per-property 语法注册表校验（长度/百分比单位与负值策略、颜色、整数/数字、
 * 关键字集合、transform 函数表、圆角 1-2 token 等）；非法值整条声明忽略、
 * 保留既有条目（CSSOM setProperty 语义）。CSS-wide 关键字恒接受；含
 * var()/env()/calc()/clamp()/min()/max()/attr()/fit-content() 调用的值
 * pass-through 接受；未登记属性、`--custom` 与未纳入注册表的复杂属性保持
 * 原样存储语义（permissive）。shorthand 展开时先做整条声明的动态/CSS-wide
 * pass-through（与长手同口径，含 var() 的 shorthand 不逐 token 校验），
 * 静态 shorthand 则逐长手校验、任一 token 非法整条忽略。shorthand（M664）：
 * margin/padding/inset/border-width/border-style/border-color/
 * border-radius（box 四值）与 overflow（双轴）写入时按顶层空白切分展开为长手
 * 条目（优先级随展开条目），属性序落在首个被替换长手的条目位；token 数非法
 * （box 0 或 >4、overflow >2、border-radius 每侧 0 或 >4 token 或多个顶层 `/`）
 * 整条写入忽略、不动既有条目；空值写入清除该 shorthand 的全部长手。shorthand 读取
 * （`style.margin`/`getPropertyValue('margin')`）仅当全部长手存在且优先级
 * 相同时合成最短等价串，否则返回 ''。cssText 只序列化长手条目，因此
 * `length`/`item()`/`Object.keys()` 均按长手计。非 shorthand 属性（含
 * `--custom` 与未知属性名）保持既有原样存储语义。
 * border/gap 简写（M751）：`gap`（row-gap/column-gap 双轴，与 overflow 同形）；
 * `border` 与四侧 `border-top/right/bottom/left`，三元组 width/style/color
 * 各至多一次、缺省补 medium/none/currentcolor，写入展开为 12（或单侧 3）
 * 长手、读取在四侧三元组一致且同优先级时合成最短串（初始 width/style/color
 * 尾部省略，全初始回 `'none'`）。含 var() 的 border 值仍走动态 pass-through。
 *
 * border-radius 斜杠语法（M673）：`H [/ V]`。顶层 `/` 只认一个
 * （括号/引号/转义内的 `/` 不算，如 `var(--x)`、`url(a/b)`）；`1px/2px`
 * 这类无空白粘连的 `/` 也按 CSS 词法分隔符拆分。每角长手值规范化为
 * `h`（h===v 时）或 `h v`（两个顶层 token，第三个 token 一律非法整条忽略）。
 * shorthand 读取对水平四值与垂直四值各自折叠至最短串，四值全等时省略
 * `/ V` 后缀，否则 emit `H / V`（两侧均折至最短）。其余 shorthand 不接受 `/`。
 *
 * `has` trap（M673）：`prop in style` 与 `get`/`getOwnPropertyDescriptor` 对齐：
 * 条目存在、合成 shorthand 可达、规范数字索引 `< length`、`cssText` 以及
 * target 自身属性（含方法、`length` 与内部 `_entries` 等）为 true；未设置的
 * CSS 属性名 get 返回 '' 但 `in` 为 false；symbol 键委托 Reflect.has。
 * 不改 ownKeys（仍只含已存条目的长手名）。
 */
import { toCamelStyleProp, toKebabStyleProp } from './helpers.mjs';
import { isValidLonghandValue, isDynamicDeclarationValue } from './style-grammar.mjs';

function normalizePriority(p) {
  return String(p == null ? '' : p).trim().toLowerCase() === 'important' ? 'important' : '';
}
/** 按顶层 `;` 切分 cssText（括号与引号内的 `;` 不切，如 `url(data:...;base64,...)`）。 */
function splitTopLevelSemicolons(text) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) { cur += c + text[i + 1]; i++; continue; }
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    if (c === ';' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
function parseCssText(text) {
  const out = [];
  for (const chunk of splitTopLevelSemicolons(String(text == null ? '' : text))) {
    const t = chunk.trim();
    if (!t) continue;
    const idx = t.indexOf(':');
    if (idx < 0) continue;
    const name = t.slice(0, idx).trim();
    let value = t.slice(idx + 1).trim();
    let priority = '';
    const m = /\s*!\s*important\s*$/i.exec(value);
    if (m) { priority = 'important'; value = value.slice(0, m.index).trim(); }
    if (name) out.push([toCamelStyleProp(name), value, priority]);
  }
  return out;
}
function serializeEntries(entries) {
  return entries.map(([k, v, p]) => `${toKebabStyleProp(k)}: ${v}${p ? ' !important' : ''}`).join('; ');
}

/** 按顶层空白切分 shorthand 值（`()`、引号内空白不切，分隔符为 ASCII 空白）。 */
function splitTopLevelWhitespace(text) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) { cur += c + text[i + 1]; i++; continue; }
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    if (depth === 0 && (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f')) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}
/** shorthand camel 名 -> 长手 camel 名表（顺序即 TRBL / 适用轴序）。 */
const BOX_LONGHANDS = {
  margin: ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'],
  padding: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'],
  inset: ['top', 'right', 'bottom', 'left'],
  borderWidth: ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'],
  borderStyle: ['borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle'],
  borderColor: ['borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'],
  borderRadius: ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'],
};
const SHORTHAND_LONGHANDS = Object.freeze({
  ...BOX_LONGHANDS,
  overflow: ['overflowX', 'overflowY'],
  gap: ['rowGap', 'columnGap'],
  border: ['borderTopWidth', 'borderTopStyle', 'borderTopColor', 'borderRightWidth', 'borderRightStyle', 'borderRightColor', 'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor', 'borderLeftWidth', 'borderLeftStyle', 'borderLeftColor'],
  borderTop: ['borderTopWidth', 'borderTopStyle', 'borderTopColor'],
  borderRight: ['borderRightWidth', 'borderRightStyle', 'borderRightColor'],
  borderBottom: ['borderBottomWidth', 'borderBottomStyle', 'borderBottomColor'],
  borderLeft: ['borderLeftWidth', 'borderLeftStyle', 'borderLeftColor'],
});
function shorthandLonghands(camelName) {
  return Object.prototype.hasOwnProperty.call(SHORTHAND_LONGHANDS, camelName)
    ? SHORTHAND_LONGHANDS[camelName]
    : undefined;
}
/** 1-4 token 展开为 [top,right,bottom,left] 序；null 表示非法（0 或 >4 个）。 */
function expandBoxTokens(tokens) {
  if (!tokens || tokens.length < 1 || tokens.length > 4) return null;
  const [a, b, c, d] = tokens;
  if (tokens.length === 1) return [a, a, a, a];
  if (tokens.length === 2) return [a, b, a, b];
  if (tokens.length === 3) return [a, b, c, b];
  return [a, b, c, d];
}
/** 长手值合成最短 shorthand 串；任一长手缺失或优先级不一致返回 null。 */
function collapseLonghandValues(values) {
  if (values.length === 4) {
    const [t, r, b, l] = values;
    if (t === r && r === b && b === l) return t;
    if (t === b && r === l) return `${t} ${r}`;
    if (r === l) return `${t} ${r} ${b}`;
    return `${t} ${r} ${b} ${l}`;
  }
  if (values.length === 2) {
    return values[0] === values[1] ? values[0] : `${values[0]} ${values[1]}`;
  }
  return null;
}
/**
 * 按顶层 `/` 切分（括号/引号/转义内的 `/` 不算）。返回 null 表示零个顶层
 * `/`（无斜杠，走普通 box 路径）；否则 { hText, vText }，多个顶层 `/`
 * 返回 'invalid'。`1px/2px` 粘连形式同样在顶层切分点断开两侧。
 */
function splitTopLevelSlash(text) {
  const s = String(text == null ? '' : text);
  const cuts = [];
  let depth = 0; let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) { i++; continue; }
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    else if (c === '/' && depth === 0) cuts.push(i);
  }
  if (cuts.length === 0) return null;
  if (cuts.length > 1) return 'invalid';
  const at = cuts[0];
  return { hText: s.slice(0, at), vText: s.slice(at + 1) };
}
/** border-radius 长手规范化：1 token 原样；2 token 同值折 1、异值拼 `h v`；其它非法 null。 */
function normalizeRadiusLonghandValue(value) {
  const tokens = splitTopLevelWhitespace(String(value == null ? '' : value).trim());
  if (tokens.length === 1) return tokens[0];
  if (tokens.length === 2) return tokens[0] === tokens[1] ? tokens[0] : `${tokens[0]} ${tokens[1]}`;
  return null;
}
const RADIUS_LONGHANDS = new Set(BOX_LONGHANDS.borderRadius);
/**
 * 把一个 shorthand 值展开为长手 [name,value] 列表；非法返回 null（调用方忽略整条）。
 * overflow 接受 1-2 token；box 类接受 1-4 token；border-radius 接受可选单个顶层 `/`
 * 分隔的水平/垂直 1-4 token 双侧，并把每角规范化为单值或 `h v`。
 * 每 token 至多出现一次 var() 是 CSS 允许的，但本容错实现不做 var 特殊处理。
 */
const BORDER_STYLE_KEYWORDS = new Set(['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);
const BORDER_WIDTH_KEYWORDS = new Set(['thin', 'medium', 'thick']);
const LENGTH_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:[a-z%]+)?$/i;
function isBorderWidthToken(tok) {
  if (BORDER_WIDTH_KEYWORDS.has(tok.toLowerCase())) return true;
  if (!LENGTH_TOKEN_RE.test(tok)) return false;
  // 需为长度/百分比或 0（百分比宽度非法，由长手 grammar 在 _expandForWrite 拒）
  return true;
}
function isBorderColorToken(tok) {
  // 复用长手 grammar 的颜色判定：borderTopColor 接受者即颜色 token。
  // 任意单 token 先试颜色（命名色/hex/函数已在 split 阶段保留完整函数串）。
  return isValidLonghandValue('borderTopColor', tok);
}
/** border 三元组展开（M751）：1-3 个顶层 token，width/style/color 各至多一次，
 *  缺省补 medium/none/currentcolor（CSS Backgrounds 初始值）。非法返回 null。 */
function expandBorderValue(camelName, value) {
  const longhands = shorthandLonghands(camelName);
  const tokens = splitTopLevelWhitespace(String(value == null ? '' : value).trim());
  if (tokens.length < 1 || tokens.length > 3) return null;
  let width = 'medium'; let style = 'none'; let color = 'currentcolor';
  let hasWidth = false; let hasStyle = false; let hasColor = false;
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (BORDER_STYLE_KEYWORDS.has(low)) {
      if (hasStyle) return null;
      style = tok; hasStyle = true; continue;
    }
    if (BORDER_WIDTH_KEYWORDS.has(low)) {
      if (hasWidth) return null;
      width = tok; hasWidth = true; continue;
    }
    // 长度 token 优先试宽度：颜色函数/命名色不是长度串，故无歧义；
    // 数字长度与颜色函数互斥，顺序无关。
    if (isBorderWidthToken(tok) && !isBorderColorToken(tok)) {
      if (hasWidth) return null;
      width = tok; hasWidth = true; continue;
    }
    if (isBorderColorToken(tok)) {
      if (hasColor) return null;
      color = tok; hasColor = true; continue;
    }
    if (isBorderWidthToken(tok)) {
      if (hasWidth) return null;
      width = tok; hasWidth = true; continue;
    }
    return null;
  }
  const sides = camelName === 'border' ? ['Top', 'Right', 'Bottom', 'Left'] : [camelName.slice('border'.length)];
  const out = [];
  for (const side of sides) {
    out.push([`border${side}Width`, width], [`border${side}Style`, style], [`border${side}Color`, color]);
  }
  // longhands 顺序与 out 顺序一致（border 全量为 TRBL 三元组），仅校验用。
  void longhands;
  return out;
}
function expandShorthandValue(camelName, value) {
  const longhands = shorthandLonghands(camelName);
  if (!longhands) return null;
  const raw = String(value == null ? '' : value).trim();
  if (camelName === 'gap') {
    const tokens = splitTopLevelWhitespace(raw);
    if (tokens.length < 1 || tokens.length > 2) return null;
    const pair = tokens.length === 1 ? [tokens[0], tokens[0]] : tokens;
    return longhands.map((name, i) => [name, pair[i]]);
  }
  if (camelName === 'border' || camelName === 'borderTop' || camelName === 'borderRight'
    || camelName === 'borderBottom' || camelName === 'borderLeft') {
    return expandBorderValue(camelName, value);
  }
  if (camelName === 'borderRadius') {
    const slash = splitTopLevelSlash(raw);
    if (slash === 'invalid') return null;
    if (slash === null) {
      const quad = expandBoxTokens(splitTopLevelWhitespace(raw));
      if (!quad) return null;
      return longhands.map((name, i) => [name, quad[i]]);
    }
    const hQuad = expandBoxTokens(splitTopLevelWhitespace(slash.hText.trim()));
    const vQuad = expandBoxTokens(splitTopLevelWhitespace(slash.vText.trim()));
    if (!hQuad || !vQuad) return null;
    return longhands.map((name, i) => [name, hQuad[i] === vQuad[i] ? hQuad[i] : `${hQuad[i]} ${vQuad[i]}`]);
  }
  const tokens = splitTopLevelWhitespace(raw);
  if (camelName === 'overflow') {
    if (tokens.length < 1 || tokens.length > 2) return null;
    const pair = tokens.length === 1 ? [tokens[0], tokens[0]] : tokens;
    return longhands.map((name, i) => [name, pair[i]]);
  }
  const quad = expandBoxTokens(tokens);
  if (!quad) return null;
  return longhands.map((name, i) => [name, quad[i]]);
}

export class VStyleDeclaration {
  constructor(onChange) {
    this._entries = []; // [camelName, value, priority]
    this._onChange = typeof onChange === 'function' ? onChange : null;
    return new Proxy(this, {
      get(target, prop) {
        if (typeof prop !== 'string') return Reflect.get(target, prop, target);
        if (prop === 'cssText') return serializeEntries(target._entries);
        if (prop === 'length') return target._entries.length;
        if (/^\d+$/.test(prop)) {
          const e = target._entries[Number(prop)];
          return e ? toKebabStyleProp(e[0]) : '';
        }
        // 驼峰与短横线键（如 style["font-size"]）统一映射到内部 camelCase 存储键。
        const camel = toCamelStyleProp(prop);
        const hit = target._entries.find((e) => e[0] === camel);
        if (hit) return hit[1];
        // shorthand 读取：全部长手存在且同优先级时合成（M664）。
        if (shorthandLonghands(camel)) {
          const synth = target._synthesizeShorthand(camel);
          if (synth !== null) return synth;
        }
        if (prop in target) {
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        }
        return '';
      },
      set(target, prop, value) {
        if (prop === 'cssText') {
          target._applyCssText(value);
          return true;
        }
        if (typeof prop === 'string' && !prop.startsWith('_')) {
          const camel = toCamelStyleProp(prop);
          if (camel === 'length') return true;
          target._setProp(camel, String(value == null ? '' : value), '');
          return true;
        }
        return Reflect.set(target, prop, value, target);
      },
      deleteProperty(target, prop) {
        if (typeof prop === 'string') {
          const camel = toCamelStyleProp(prop);
          const longhands = shorthandLonghands(camel);
          const before = target._entries.length;
          target._entries = target._entries.filter(
            (e) => e[0] !== camel && !(longhands && longhands.includes(e[0])),
          );
          if (target._entries.length !== before && target._onChange) target._onChange();
          return true;
        }
        return Reflect.deleteProperty(target, prop);
      },
      has(target, prop) {
        if (typeof prop !== 'string') return Reflect.has(target, prop);
        if (prop === 'cssText') return true;
        if (/^(0|[1-9]\d*)$/.test(prop)) return Number(prop) < target._entries.length;
        const camel = toCamelStyleProp(prop);
        if (target._entries.some((e) => e[0] === camel)) return true;
        if (Array.isArray(shorthandLonghands(camel)) && target._synthesizeShorthand(camel) !== null) return true;
        return prop in target;
      },
      ownKeys(target) {
        const keys = target._entries.map((e) => e[0]);
        return [...new Set(keys)];
      },
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop === 'string') {
          const camel = toCamelStyleProp(prop);
          const hit = target._entries.find((e) => e[0] === camel);
          if (hit) return { value: hit[1], writable: true, enumerable: true, configurable: true };
          if (shorthandLonghands(camel)) {
            const synth = target._synthesizeShorthand(camel);
            if (synth !== null) return { value: synth, writable: true, enumerable: true, configurable: true };
          }
          if (prop === 'cssText') return { value: serializeEntries(target._entries), writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  }
  _synthesizeShorthand(camelName) {
    const longhands = shorthandLonghands(camelName);
    if (!Array.isArray(longhands)) return null;
    const values = [];
    let prio = null;
    for (const name of longhands) {
      const hit = this._entries.find((e) => e[0] === name);
      if (!hit) return null;
      if (prio === null) prio = hit[2] || '';
      else if ((hit[2] || '') !== prio) return null;
      values.push(hit[1]);
    }
    if (camelName === 'gap') {
      return collapseLonghandValues(values);
    }
    if (camelName === 'border' || camelName === 'borderTop' || camelName === 'borderRight'
      || camelName === 'borderBottom' || camelName === 'borderLeft') {
      // values 按 TRBL 三元组（width,style,color）序；单侧只有一组。
      // 合成：四侧三元组相等时只发一组；再按初始值省略尾部（color/style/width 初始省略）。
      const triples = [];
      for (let i = 0; i < values.length; i += 3) triples.push(values.slice(i, i + 3));
      const [w0, s0, c0] = triples[0];
      if (!triples.every(([w, s, c]) => w === w0 && s === s0 && c === c0)) return null;
      const parts = [];
      if (w0 !== 'medium' || s0 !== 'none' || c0 !== 'currentcolor') parts.push(w0);
      if (s0 !== 'none' || c0 !== 'currentcolor') parts.push(s0);
      if (c0 !== 'currentcolor') parts.push(c0);
      // 至少保留 style 槽位（全初始时合成为 'medium none currentcolor' 同口径最短即 'none'?）
      // 规范序列化：全初始省略后为空串不可达（get 返回 '' 表示不可合成），故全初始返回 'medium none currentcolor' 的最短 'none'。
      if (parts.length === 0) return 'none';
      return parts.join(' ');
    }
    if (camelName === 'borderRadius') {
      // 每角长手为 `h` 或 `h v`（历史直写两值原样保留语义）；拆水平/垂直四值。
      const hs = []; const vs = [];
      for (const v of values) {
        const norm = normalizeRadiusLonghandValue(v);
        if (norm === null) return null;
        const toks = splitTopLevelWhitespace(norm);
        hs.push(toks[0]);
        vs.push(toks.length === 2 ? toks[1] : toks[0]);
      }
      const hStr = collapseLonghandValues(hs);
      if (hStr === null) return null;
      if (hs.every((h, i) => h === vs[i])) return hStr;
      const vStr = collapseLonghandValues(vs);
      if (vStr === null) return null;
      return `${hStr} / ${vStr}`;
    }
    return collapseLonghandValues(values);
  }
  /** 展开并校验后的 [longhand,value,priority] 列表；非法 shorthand（token 数或
   *  任一早展长手值不合法）返回 null，调用方忽略整条声明。 */
  _expandForWrite(camelName, value, priority) {
    const expanded = expandShorthandValue(camelName, value);
    if (!expanded) return null;
    // 整条声明的动态/CSS-wide pass-through（与长手口径一致）：含 var()/calc()
    // 等动态调用的 shorthand 不逐 token 校验，计算期再校验（M697 round-2）。
    if (!isDynamicDeclarationValue(value)) {
      for (const [name, v] of expanded) {
        if (!isValidLonghandValue(name, v)) return null;
      }
    }
    const prio = normalizePriority(priority);
    return expanded.map(([name, v]) => [name, v, prio]);
  }
  _applyCssText(value) {
    const parsed = parseCssText(value);
    const next = [];
    for (const [name, v, p] of parsed) {
      if (shorthandLonghands(name)) {
        const expanded = this._expandForWrite(name, v, p);
        if (!expanded) continue;
        for (const e of expanded) {
          const at = next.findIndex((x) => x[0] === e[0]);
          if (at >= 0) next[at] = e; else next.push(e);
        }
      } else {
        if (!isValidLonghandValue(name, v)) continue;
        const at = next.findIndex((x) => x[0] === name);
        if (at >= 0) next[at] = [name, v, p]; else next.push([name, v, p]);
      }
    }
    if (serializeEntries(next) === serializeEntries(this._entries)) return;
    this._entries = next;
    if (this._onChange) this._onChange();
  }
  _setProp(camelName, value, priority) {
    const prio = normalizePriority(priority);
    // border-radius 角长手只接受 1-2 个顶层 token（M673）；非法整条忽略。
    if (RADIUS_LONGHANDS.has(camelName) && value !== '') {
      const norm = normalizeRadiusLonghandValue(value);
      if (norm === null) return;
      value = norm;
    }
    if (shorthandLonghands(camelName)) {
      const longhands = shorthandLonghands(camelName);
      if (value === '') {
        const before = this._entries.length;
        this._entries = this._entries.filter((e) => !longhands.includes(e[0]));
        if (this._entries.length === before) return;
        if (this._onChange) this._onChange();
        return;
      }
      const expanded = this._expandForWrite(camelName, value, prio);
      if (!expanded) return;
      // 落位：首个被替换长手的原索引；无一存在时追加到末尾。同值不触发变更。
      let at = this._entries.findIndex((e) => longhands.includes(e[0]));
      const rest = this._entries.filter((e) => !longhands.includes(e[0]));
      if (at < 0) at = rest.length;
      const next = [...rest.slice(0, at), ...expanded, ...rest.slice(at)];
      if (serializeEntries(next) === serializeEntries(this._entries)) return;
      this._entries = next;
      if (this._onChange) this._onChange();
      return;
    }
    const idx = this._entries.findIndex((e) => e[0] === camelName);
    if (value === '') {
      if (idx < 0) return;
      this._entries.splice(idx, 1);
    } else {
      if (!isValidLonghandValue(camelName, value)) return;
      if (idx >= 0) {
        const cur = this._entries[idx];
        if (cur[1] === value && (cur[2] || '') === prio) return;
        this._entries[idx] = [camelName, value, prio];
      } else {
        this._entries.push([camelName, value, prio]);
      }
    }
    if (this._onChange) this._onChange();
  }
  _entriesArray() {
    return this._entries.map((e) => [e[0], e[1], e[2]]);
  }
  _replaceEntries(entries) {
    // 属性路径（setAttribute('style')）与克隆走这里：shorthand 条目在此展开，
    // 非法条目丢弃、其余按序后写覆盖先写（与 _applyCssText 同口径）。
    const next = [];
    for (const e of entries || []) {
      const name = e[0]; const v = e[1]; const p = e[2] || '';
      if (shorthandLonghands(name)) {
        const expanded = this._expandForWrite(name, v, p);
        if (!expanded) continue;
        for (const x of expanded) {
          const at = next.findIndex((y) => y[0] === x[0]);
          if (at >= 0) next[at] = x; else next.push(x);
        }
      } else {
        if (!isValidLonghandValue(name, v)) continue;
        const at = next.findIndex((y) => y[0] === name);
        if (at >= 0) next[at] = [name, v, p]; else next.push([name, v, p]);
      }
    }
    this._entries = next;
  }
  get cssText() { return serializeEntries(this._entries); }
  set cssText(v) { this._applyCssText(v); }
  setProperty(name, value, priority) {
    const camel = toCamelStyleProp(String(name).trim());
    this._setProp(camel, value == null ? '' : String(value), normalizePriority(priority));
  }
  getPropertyValue(name) {
    const camel = toCamelStyleProp(String(name).trim());
    const hit = this._entries.find((e) => e[0] === camel);
    if (hit) return hit[1];
    if (shorthandLonghands(camel)) {
      const synth = this._synthesizeShorthand(camel);
      return synth === null ? '' : synth;
    }
    return '';
  }
  getPropertyPriority(name) {
    const camel = toCamelStyleProp(String(name).trim());
    const hit = this._entries.find((e) => e[0] === camel);
    if (hit) return hit[2];
    if (shorthandLonghands(camel)) {
      const longhands = shorthandLonghands(camel);
      let prio = null;
      for (const lh of longhands) {
        const e = this._entries.find((x) => x[0] === lh);
        if (!e) return '';
        if (prio === null) prio = e[2] || '';
        else if ((e[2] || '') !== prio) return '';
      }
      return prio || '';
    }
    return '';
  }
  removeProperty(name) {
    const camel = toCamelStyleProp(String(name).trim());
    if (shorthandLonghands(camel)) {
      const old = this.getPropertyValue(camel);
      const longhands = shorthandLonghands(camel);
      const before = this._entries.length;
      this._entries = this._entries.filter((e) => e[0] !== camel && !longhands.includes(e[0]));
      if (this._entries.length !== before && this._onChange) this._onChange();
      return old;
    }
    const idx = this._entries.findIndex((e) => e[0] === camel);
    if (idx < 0) return '';
    const old = this._entries[idx][1];
    this._entries.splice(idx, 1);
    if (this._onChange) this._onChange();
    return old;
  }
  item(index) {
    const e = this._entries[Number(index)];
    return e ? toKebabStyleProp(e[0]) : '';
  }
  get length() { return this._entries.length; }
}

export function createStyleDeclaration(onChange) {
  return new VStyleDeclaration(onChange);
}
export function parseStyleTextToEntries(text) {
  return parseCssText(text);
}
export function serializeStyleEntries(entries) {
  return serializeEntries(entries);
}
