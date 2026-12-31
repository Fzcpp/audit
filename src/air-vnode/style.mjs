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
 * background 简写（M827）：单层展开为 9 长手（image/position-x/y/size、
 * repeat/attachment/origin/clip/color），顶层逗号多层中仅末层可带最终色；
 * position 支持 1-4 token（含粘连 `pos/size` 与三四 token 边距形式），缺省
 * 补初始值（transparent/0% 0%/auto/repeat/scroll/border-box/none）。读取在
 * 9 长手齐全同优先级时逐层合成（初始分量省略、全初始层回 `none`）；
 * cssText 在可合成时以 `background: …` 一条显示，条目仍按长手计。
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
import { camelToKebab, toCamelStyleProp } from './helpers.mjs';
import { isValidLonghandValue, isDynamicDeclarationValue } from './style-grammar.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  resolveInlineCoreAdapter,
} from './inline-core-adapter.mjs';

function normalizePriority(p) {
  return String(p == null ? '' : p).trim().toLowerCase() === 'important' ? 'important' : '';
}
/**
 * 规范化声明名（M1004）：标准属性名 ASCII 大小写不敏感，一律小写后转 camel；
 * `--custom` 保留原大小写（自定义属性大小写敏感）；`cssFloat` 特殊映射走 helpers。
 * helpers.toCamelStyleProp 对全大写 kebab 名（如 `COLOR`/`FONT-WEIGHT`）会逐字
 * 加连字符，此处先小写再转换，避免 `-c-o-l-o-r` 这类坏名。
 */
function canonicalStyleName(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s.startsWith('--')) return s;
  if (s.toLowerCase() === 'cssfloat' || s.toLowerCase() === 'css-float') return 'float';
  if (s.includes('-')) return toCamelStyleProp(s.toLowerCase());
  // 无连字符即 camel 形态：小写 vendor 前缀（`webkitTransform`）归一到规范大写首字；
  // 全大写或首字大写单词（`COLOR`/`Color`）小写化；其余（`fontWeight`、规范
  // `WebkitTransform`、`cssFloat`）原样走 helpers 映射。
  if (/^(?:webkit|moz|ms|o)[A-Z]/.test(s)) return s[0].toUpperCase() + s.slice(1);
  if (/^[A-Z]+$/.test(s) || /^[A-Z][a-z]+$/.test(s)) return s.toLowerCase();
  return toCamelStyleProp(s);
}
/**
 * camel 存储名 -> kebab 序列名（M1004）：规范大写 vendor 键（`WebkitTransform`）
 * 经 camelToKebab 自带前导连字符；小写 vendor 键（`webkitTransform`，历史直写）
 * 补回前导连字符，不产生双连字符。自定义属性原样返回。
 */
function styleNameToKebab(camelName) {
  const s = String(camelName);
  if (s.startsWith('--')) return s;
  if (s === 'cssFloat') return 'float';
  const kebab = camelToKebab(s);
  return /^(?:webkit|moz|ms|o)[A-Z]/.test(s) ? `-${kebab}` : kebab;
}
/** CSS escape 消费终点（CSS Syntax L3 §4.3.7）：反斜杠 + 1-6 位十六进制
 * （其后至多一个空白，CRLF 算一个）为一个转义；反斜杠 + 换行是行连续
 * （产出空）；其余反斜杠 + 单字符（含串尾孤反斜杠）为一个转义。返回转义
 * 在串中占据的区间终点下标。既有各扫描器的「反斜杠后一字」近似会把
 * `\72l` 误切（`l` 本应留在转义外与 `r` 合成标识符），统一走这里。 */
function consumeCssEscapeEnd(s, i) {
  if (i + 1 >= s.length) return i + 1;
  const next = s[i + 1];
  if (next === '\r') return s[i + 2] === '\n' ? i + 3 : i + 2;
  if (next === '\n' || next === '\f') return i + 2;
  if (/[0-9a-fA-F]/.test(next)) {
    let j = i + 1;
    let count = 0;
    while (j < s.length && count < 6 && /[0-9a-fA-F]/.test(s[j])) { j += 1; count += 1; }
    if (j < s.length) {
      if (s[j] === '\r' && s[j + 1] === '\n') j += 2;
      else if (' \t\n\r\f'.includes(s[j])) j += 1;
    }
    return j;
  }
  return i + 2;
}
/** 剥离 CSS 注释（`/* … *\/`）；引号内、转义与未闭合注释按 CSS 词法处理：
 * 引号内注释字面量保留，未闭合注释吞至串尾（CSSOM 解析容错）。注释在
 * 标识符中间出现时（如 `u/**\/rl`）按 CSS 词法整段消失、两侧粘连（注释
 * 不是空白分隔符），在此删除而不写入空格，避免把 `url()` 拆坏后漏过
 * 下游按标识符扫描的消毒器；declaration 边界处两侧本有空白，粘连同样
 * 不影响切分（既有 `/* warm *\/ red` 用例：注释两侧空白仍在）。 */
function stripCssComments(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') {
      const end = consumeCssEscapeEnd(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (quote) { out += c; if (c === quote) quote = null; i++; continue; }
    if (c === '"' || c === "'") { quote = c; out += c; i++; continue; }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
/** 顶层 `:` 索引（括号/引号内不算）；无则 -1。 */
function indexOfTopLevelColon(text) {
  let depth = 0; let quote = null;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') { i = consumeCssEscapeEnd(text, i); continue; }
    if (quote) { if (c === quote) quote = null; i++; continue; }
    if (c === '"' || c === "'") { quote = c; i++; continue; }
    if (c === '(') { depth++; i++; continue; }
    if (c === ')' && depth > 0) { depth--; i++; continue; }
    if (c === ':' && depth === 0) return i;
    i++;
  }
  return -1;
}
/** 尾部 `!important` 切分（引号内的 ! 不算）；返回 { value, priority }。 */
function splitTrailingImportant(value) {
  const s = String(value == null ? '' : value);
  let quote = null;
  let lastBang = -1;
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '\\') { i = consumeCssEscapeEnd(s, i); continue; }
    if (quote) { if (c === quote) quote = null; i++; continue; }
    if (c === '"' || c === "'") { quote = c; i++; continue; }
    if (c === '!') lastBang = i;
    i++;
  }
  if (lastBang >= 0 && /^\s*important\s*$/i.test(s.slice(lastBang + 1))) {
    return { value: s.slice(0, lastBang).trim(), priority: 'important' };
  }
  return { value: s.trim(), priority: '' };
}
/** 按顶层 `;` 切分 cssText（括号与引号内的 `;` 不切，如 `url(data:...;base64,...)`）。 */
function splitTopLevelSemicolons(text) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') {
      const end = consumeCssEscapeEnd(text, i);
      cur += text.slice(i, end);
      i = end;
      continue;
    }
    if (quote) { cur += c; if (c === quote) quote = null; i++; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; i++; continue; }
    if (c === '(') { depth++; cur += c; i++; continue; }
    if (c === ')' && depth > 0) { depth--; cur += c; i++; continue; }
    if (c === ';' && depth === 0) { out.push(cur); cur = ''; i++; continue; }
    cur += c;
    i++;
  }
  out.push(cur);
  return out;
}
function parseCssText(text) {
  const out = [];
  for (const chunk of splitTopLevelSemicolons(stripCssComments(String(text == null ? '' : text)))) {
    const t = chunk.trim();
    if (!t) continue;
    const idx = indexOfTopLevelColon(t);
    if (idx < 0) continue;
    const rawName = t.slice(0, idx).trim();
    if (!rawName || /\s/.test(rawName)) continue;
    const { value, priority } = splitTrailingImportant(t.slice(idx + 1));
    out.push([canonicalStyleName(rawName), value, priority]);
  }
  return out;
}
function serializeEntries(entries) {
  // M827：background 展开后 cssText 仍用简写名合成（与 border/gap 同口径的显示面），
  // 仅当全部 9 长手在场、同优先级、且可合成时显示 `background: …` 一条，
  // 否则按长手逐条序列化。条目本身仍是长手（length/item 按长手计）。
  // 快速门：无 backgroundImage 条目时跳过合成尝试（热路径零额外扫描语义）。
  // M14：单趟循环内记录 backgroundImage 索引并拼串，省去 some+map 两趟扫描。
  let bgImageAt = -1;
  for (let i = 0; i < entries.length; i++) { if (entries[i][0] === 'backgroundImage') { bgImageAt = i; break; } }
  if (bgImageAt < 0) {
    const parts = new Array(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      parts[i] = `${styleNameToKebab(e[0])}: ${e[1]}${e[2] ? ' !important' : ''}`;
    }
    return parts.join('; ');
  }
  const out = [];
  const synth = (() => {
    const names = ['backgroundImage', 'backgroundPositionX', 'backgroundPositionY', 'backgroundSize', 'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip', 'backgroundColor'];
    const hits = names.map((nm) => entries.find((e) => e[0] === nm));
    if (hits.some((h) => !h)) return null;
    const prio = hits[0][2] || '';
    if (!hits.every((h) => (h[2] || '') === prio)) return null;
    // 复用合成逻辑的最小复刻（避免 _synthesizeShorthand 实例依赖）。
    const lists = {};
    for (let i = 0; i < names.length - 1; i++) lists[names[i]] = splitTopLevelCommas(hits[i][1]).map((s) => s.trim());
    const n = lists.backgroundImage.length;
    for (const k of Object.keys(lists)) { if (lists[k].length > n) return null; while (lists[k].length < n) lists[k].push(lists[k][0]); }
    const layers = [];
    for (let li = 0; li < n; li++) {
      const img = lists.backgroundImage[li]; const px = lists.backgroundPositionX[li]; const py = lists.backgroundPositionY[li];
      const sz = lists.backgroundSize[li]; const rep = lists.backgroundRepeat[li]; const att = lists.backgroundAttachment[li];
      const org = lists.backgroundOrigin[li]; const clp = lists.backgroundClip[li];
      const parts = [];
      if (img !== 'none') parts.push(img);
      if (!(px === '0%' && py === '0%')) {
        let pos = py === 'center' ? px : `${px} ${py}`;
        if (sz !== 'auto') pos = `${pos} / ${sz}`;
        parts.push(pos);
      } else if (sz !== 'auto') parts.push(`0% 0% / ${sz}`);
      if (rep !== 'repeat') parts.push(rep);
      if (att !== 'scroll') parts.push(att);
      if (!(org === 'border-box' && clp === 'border-box')) parts.push(...(org === clp ? [org] : [org, clp]));
      if (li === n - 1 && hits[8][1] !== 'transparent') parts.push(hits[8][1]);
      layers.push(parts.length ? parts.join(' ') : 'none');
    }
    return { value: layers.join(', '), priority: prio };
  })();
  if (synth) {
    const names = new Set(['backgroundImage', 'backgroundPositionX', 'backgroundPositionY', 'backgroundSize', 'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip', 'backgroundColor']);
    let placed = false;
    for (const e of entries) {
      if (names.has(e[0])) {
        if (!placed) { out.push(`background: ${synth.value}${synth.priority ? ' !important' : ''}`); placed = true; }
        continue;
      }
      out.push(`${styleNameToKebab(e[0])}: ${e[1]}${e[2] ? ' !important' : ''}`);
    }
    return out.join('; ');
  }
  const parts2 = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    parts2[i] = `${styleNameToKebab(e[0])}: ${e[1]}${e[2] ? ' !important' : ''}`;
  }
  return parts2.join('; ');
}

function serializeEntriesForCssText(entries) {
  const adapter = resolveInlineCoreAdapter();
  if (adapter && typeof adapter.serializeEntries === 'function') {
    try {
      return adapter.serializeEntries(entries);
    } catch (err) {
      if (err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS) {
        return serializeEntries(entries);
      }
      throw err;
    }
  }
  return serializeEntries(entries);
}

/** 按顶层空白切分 shorthand 值（`()`、引号内空白不切，分隔符为 ASCII 空白）。 */
function splitTopLevelWhitespace(text) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') { const end = consumeCssEscapeEnd(text, i); cur += text.slice(i, end); i = end; continue; }
    if (quote) { cur += c; if (c === quote) quote = null; i++; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; i++; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    if (depth === 0 && (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f')) {
      if (cur) { out.push(cur); cur = ''; }
      i++;
      continue;
    }
    cur += c;
    i++;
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
  // M827：background 单层展开（多层逗号层仅末层可带最终色；全层长手逗号列表值）。
  background: ['backgroundImage', 'backgroundPositionX', 'backgroundPositionY', 'backgroundSize', 'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip', 'backgroundColor'],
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
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '\\') { i = consumeCssEscapeEnd(s, i); continue; }
    if (quote) { if (c === quote) quote = null; i++; continue; }
    if (c === '"' || c === "'") { quote = c; i++; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    else if (c === '/' && depth === 0) cuts.push(i);
    i++;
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
const BG_REPEAT_KEYWORDS = new Set(['repeat', 'repeat-x', 'repeat-y', 'no-repeat', 'space', 'round']);
const BG_ATTACHMENT_KEYWORDS = new Set(['scroll', 'fixed', 'local']);
const BG_BOX_KEYWORDS = new Set(['border-box', 'padding-box', 'content-box', 'text']);
const BG_POSITION_KEYWORDS = new Set(['left', 'right', 'top', 'bottom', 'center']);
const BG_SIZE_KEYWORDS = new Set(['cover', 'contain']);
const BG_LENGTH_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:[a-z%]+)?$/i;
function splitTopLevelCommas(text) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') { const end = consumeCssEscapeEnd(text, i); cur += text.slice(i, end); i = end; continue; }
    if (quote) { cur += c; if (c === quote) quote = null; i++; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; i++; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; i++; continue; }
    cur += c;
    i++;
  }
  out.push(cur);
  return out;
}
function isBgPositionToken(tok) {
  const low = tok.toLowerCase();
  return BG_POSITION_KEYWORDS.has(low) || BG_LENGTH_TOKEN_RE.test(tok);
}
/** background 单层展开（M827）：顶层逗号分层，末层可带最终色；每层识别
 *  image(url()/渐变函数/none)、position[ / size]、repeat(1-2 关键字)、
 *  attachment、origin/clip box（1 个=双用、2 个=origin+clip）、color（仅末层）。
 *  缺省补初始值（transparent/0% 0%/auto/repeat/scroll/border-box/border-box/none）。
 *  返回按 SHORTHAND_LONGHANDS.background 序的长手值（逗号列表拼多层），非法 null。 */
function expandBackgroundValue(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const layers = splitTopLevelCommas(raw).map((s) => s.trim());
  if (layers.length < 1 || layers.some((l) => l === '')) return null;
  const layerVals = [];
  for (let li = 0; li < layers.length; li++) {
    const isLast = li === layers.length - 1;
    const tokens = splitTopLevelWhitespace(layers[li]);
    let image = 'none'; let hasImage = false;
    let posTokens = []; let size = null; let afterSlash = false;
    let repeat = []; let attachment = null; let boxes = []; let color = null;
    for (let ti = 0; ti < tokens.length; ti++) {
      let tok = tokens[ti];
      // 独立 `/` token（`pos / size` 空白分隔形态）必须在粘连拆分之前处理（M827 修正）。
      if (tok === '/') {
        if (posTokens.length === 0 || size !== null) return null;
        afterSlash = true; continue;
      }
      if (afterSlash) {
        // size 段：cover/contain 单 token 后立即退出 slash 段（余下 token 按
        // 普通分量词法）；auto/length 至多再续一个 token，随后退出。
        const sizeLow = size === null ? '' : size.toLowerCase();
        if (BG_SIZE_KEYWORDS.has(sizeLow)) return null; // cover/contain 后跟 size 续项非法
        if (size === null) {
          if (!BG_SIZE_KEYWORDS.has(tok.toLowerCase()) && !BG_LENGTH_TOKEN_RE.test(tok) && tok.toLowerCase() !== 'auto') return null;
          size = tok;
          if (BG_SIZE_KEYWORDS.has(tok.toLowerCase())) afterSlash = false;
          continue;
        }
        if (!BG_SIZE_KEYWORDS.has(tok.toLowerCase()) && !BG_LENGTH_TOKEN_RE.test(tok) && tok.toLowerCase() !== 'auto') {
          // size 已有一 token 且当前 token 不是 size 续项：退出 slash 段按普通分量重处理本 token。
          afterSlash = false;
          // fallthrough 到下方普通分量判定
        } else {
          size = `${size} ${tok}`;
          afterSlash = false;
          continue;
        }
      }
      // 粘连斜杠 `center/cover` 顶层拆分（括号内斜杠不拆，如 url 路径）。
      if (!tok.includes('(')) {
        const si = tok.indexOf('/');
        if (si >= 0) {
          const before = tok.slice(0, si); const after = tok.slice(si + 1);
          if (before === '' || after === '' || after.includes('/')) return null;
          if (!isBgPositionToken(before)) return null;
          posTokens.push(before);
          if (posTokens.length > 4) return null;
          size = after; afterSlash = true; continue;
        }
      }
      const low = tok.toLowerCase();
      if (low === 'none' || /^url\(/i.test(tok) || /(?:repeating-)?(?:linear|radial|conic)-gradient\(/i.test(tok) || /^image-set\(/i.test(tok) || /^cross-fade\(/i.test(tok) || /^element\(/i.test(tok)) {
        if (hasImage) return null;
        image = tok; hasImage = true; continue;
      }
      if (BG_ATTACHMENT_KEYWORDS.has(low)) {
        if (attachment !== null) return null;
        attachment = tok; continue;
      }
      if (BG_BOX_KEYWORDS.has(low)) {
        if (boxes.length >= 2) return null;
        boxes.push(tok); continue;
      }
      if (BG_REPEAT_KEYWORDS.has(low)) {
        if (repeat.length >= 2) return null;
        repeat.push(tok); continue;
      }
      if (isBgPositionToken(tok)) {
        if (posTokens.length >= 4) return null;
        posTokens.push(tok); continue;
      }
      if (isBorderColorToken(tok)) {
        if (!isLast) return null;
        if (color !== null) return null;
        color = tok; continue;
      }
      return null;
    }
    if (afterSlash && size === null) return null;
    // position 归一化 X/Y（1-4 token；关键字轴向互换）。
    let px = '0%'; let py = '0%';
    if (posTokens.length > 0) {
      const lows = posTokens.map((t) => t.toLowerCase());
      const isLen = (t) => BG_LENGTH_TOKEN_RE.test(t) && !BG_POSITION_KEYWORDS.has(t.toLowerCase());
      if (posTokens.length === 1) {
        if (lows[0] === 'top' || lows[0] === 'bottom') { px = 'center'; py = posTokens[0]; }
        else { px = posTokens[0]; py = 'center'; if (lows[0] === 'center') py = 'center'; }
      } else if (posTokens.length === 2) {
        if (lows[0] === 'top' || lows[0] === 'bottom') { if (lows[1] === 'left' || lows[1] === 'right') { px = posTokens[1]; py = posTokens[0]; } else return null; }
        else if (lows[1] === 'left' || lows[1] === 'right') return null;
        else { px = posTokens[0]; py = posTokens[1]; }
      } else {
        // 3/4 token 边距形式：X 关键字+offset、Y 关键字+offset（offset 可选）。
        const axisOf = (t) => { const l = t.toLowerCase(); return l === 'left' || l === 'right' ? 'x' : l === 'top' || l === 'bottom' ? 'y' : l === 'center' ? 'c' : 'l'; };
        let i = 0; let xTok = null; let yTok = null; let ok = true;
        while (i < posTokens.length) {
          const ax = axisOf(posTokens[i]);
          if (ax === 'x' || ax === 'y') {
            let v = posTokens[i];
            if (i + 1 < posTokens.length && isLen(posTokens[i + 1])) { v = `${v} ${posTokens[i + 1]}`; i++; }
            if (ax === 'x') { if (xTok !== null) { ok = false; break; } xTok = v; }
            else { if (yTok !== null) { ok = false; break; } yTok = v; }
          } else if (ax === 'c') {
            if (xTok === null) xTok = posTokens[i];
            else if (yTok === null) yTok = posTokens[i];
            else { ok = false; break; }
          } else { ok = false; break; }
          i++;
        }
        if (!ok || xTok === null || yTok === null) return null;
        px = xTok; py = yTok;
      }
    }
    layerVals.push({
      image, px, py,
      size: size === null ? 'auto' : size,
      repeat: repeat.length ? repeat.join(' ') : 'repeat',
      attachment: attachment === null ? 'scroll' : attachment,
      origin: boxes.length ? boxes[0] : 'border-box',
      clip: boxes.length > 1 ? boxes[1] : (boxes.length ? boxes[0] : 'border-box'),
      color: isLast ? (color === null ? 'transparent' : color) : null,
    });
  }
  const joinKey = (k) => layerVals.map((l) => l[k]).join(', ');
  return [
    ['backgroundImage', joinKey('image')],
    ['backgroundPositionX', joinKey('px')],
    ['backgroundPositionY', joinKey('py')],
    ['backgroundSize', joinKey('size')],
    ['backgroundRepeat', joinKey('repeat')],
    ['backgroundAttachment', joinKey('attachment')],
    ['backgroundOrigin', joinKey('origin')],
    ['backgroundClip', joinKey('clip')],
    ['backgroundColor', layerVals[layerVals.length - 1].color],
  ];
}
function expandShorthandValue(camelName, value) {
  const longhands = shorthandLonghands(camelName);
  if (!longhands) return null;
  if (camelName === 'background') {
    return expandBackgroundValue(value);
  }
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
        if (prop === 'cssText') return serializeEntriesForCssText(target._entries);
        if (prop === 'length') return target._entries.length;
        if (/^\d+$/.test(prop)) {
          const e = target._entries[Number(prop)];
          return e ? styleNameToKebab(e[0]) : '';
        }
        // 驼峰与短横线键（如 style["font-size"]）统一映射到内部 camelCase 存储键。
        const camel = canonicalStyleName(prop);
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
          const camel = canonicalStyleName(prop);
          if (camel === 'length') return true;
          if (camel !== '') target._setProp(camel, String(value == null ? '' : value), '');
          return true;
        }
        return Reflect.set(target, prop, value, target);
      },
      deleteProperty(target, prop) {
        if (typeof prop === 'string') {
          const camel = canonicalStyleName(prop);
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
        const camel = canonicalStyleName(prop);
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
          const camel = canonicalStyleName(prop);
          const hit = target._entries.find((e) => e[0] === camel);
          if (hit) return { value: hit[1], writable: true, enumerable: true, configurable: true };
          if (shorthandLonghands(camel)) {
            const synth = target._synthesizeShorthand(camel);
            if (synth !== null) return { value: synth, writable: true, enumerable: true, configurable: true };
          }
          if (prop === 'cssText') return { value: serializeEntriesForCssText(target._entries), writable: true, enumerable: true, configurable: true };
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
    if (camelName === 'background') {
      // M827 synthesis：逐层分解（image, px, py, size, repeat, attach, origin, clip）+ 末层 color。
      const byKey = {};
      for (let i = 0; i < longhands.length; i++) byKey[longhands[i]] = values[i];
      const lists = {};
      for (const k of longhands) lists[k] = k === 'backgroundColor' ? null : splitTopLevelCommas(byKey[k]).map((s) => s.trim());
      const n = lists.backgroundImage.length;
      for (const k of ['backgroundPositionX', 'backgroundPositionY', 'backgroundSize', 'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip']) {
        // 层数不一致时广播首值（CSS 规则：短列表重复至末层数）。
        while (lists[k].length < n) lists[k].push(lists[k][0]);
        if (lists[k].length > n) return null;
      }
      const layerStrs = [];
      for (let li = 0; li < n; li++) {
        const isLast = li === n - 1;
        const img = lists.backgroundImage[li];
        const px = lists.backgroundPositionX[li]; const py = lists.backgroundPositionY[li];
        const sz = lists.backgroundSize[li];
        const rep = lists.backgroundRepeat[li];
        const att = lists.backgroundAttachment[li];
        const org = lists.backgroundOrigin[li]; const clp = lists.backgroundClip[li];
        const parts = [];
        if (img !== 'none') parts.push(img);
        const posIsInitial = px === '0%' && py === '0%';
        if (!posIsInitial) {
          let pos;
          if (py === 'center') pos = px;
          else if (px === 'center') pos = `${px} ${py}`;
          else pos = `${px} ${py}`;
          if (sz !== 'auto') pos = `${pos} / ${sz}`;
          parts.push(pos);
        } else if (sz !== 'auto') {
          parts.push('0% 0%');
          parts[parts.length - 1] = `0% 0% / ${sz}`;
        }
        if (rep !== 'repeat') parts.push(rep);
        if (att !== 'scroll') parts.push(att);
        if (!(org === 'border-box' && clp === 'border-box')) {
          if (org === clp) parts.push(org);
          else parts.push(org, clp);
        }
        if (isLast) {
          const c = byKey.backgroundColor;
          if (c !== 'transparent') parts.push(c);
        }
        layerStrs.push(parts.length ? parts.join(' ') : 'none');
      }
      return layerStrs.join(', ');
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
    // M507：绑定了 inline core provider 时，cssText 解析 / shorthand 展开 /
    // 长手校验全部委托 Rust inline kernel（fail closed：adapter 抛出的 typed
    // InlineCoreAdapterError 直接冒泡，不回退 JS 解析器）。内核 status 1（空
    // 输入）等价于空条目集；无效声明由内核按 CSSOM 语义丢弃。
    const adapter = resolveInlineCoreAdapter();
    if (adapter) {
      const next = adapter.parseCssText(value == null ? '' : String(value));
      const cur = this._entries;
      if (next.length === cur.length) {
        let same = true;
        for (let i = 0; i < next.length; i++) {
          if (next[i][0] !== cur[i][0] || next[i][1] !== cur[i][1] || (next[i][2] || '') !== (cur[i][2] || '')) { same = false; break; }
        }
        if (same) return;
      }
      this._entries = next;
      if (this._onChange) this._onChange();
      return;
    }
    const parsed = parseCssText(value);
    const next = [];
    for (const [name, v, p] of parsed) {
      // 空值声明在 cssText 中丢弃（真实 CSSOM：`--x:;` 为空值自定义、
      // 标准属性空值非法；本实现统一丢弃以保证 cssText 往返幂等）。
      if (v === '') continue;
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
    // M14：逐条等值比较替代两次全量序列化（entries 唯一性保证下标一一对应）。
    const cur = this._entries;
    if (next.length === cur.length) {
      let same = true;
      for (let i = 0; i < next.length; i++) {
        if (next[i][0] !== cur[i][0] || next[i][1] !== cur[i][1] || (next[i][2] || '') !== (cur[i][2] || '')) { same = false; break; }
      }
      if (same) return;
    }
    this._entries = next;
    if (this._onChange) this._onChange();
  }
  _setProp(camelName, value, priority) {
    const prio = normalizePriority(priority);
    // 空值判定（M1004）：纯空白视为清除声明（与空串同路）；其余值原样保留
    // 存储（历史契约：' block ' 等带空白值按原文往返、grammar 自行 trim 校验）。
    // 直写 `red !important` 在真实 CSSOM 中整条无效（优先级只能走
    // setProperty/cssText），此处保持忽略既有条目。
    value = String(value == null ? '' : value);
    if (value.trim() === '') value = '';
    // border-radius 角长手只接受 1-2 个顶层 token（M673）；非法整条忽略。
    if (RADIUS_LONGHANDS.has(camelName) && value !== '') {
      const norm = normalizeRadiusLonghandValue(value);
      if (norm === null) return;
      value = norm;
    }
    // M507：绑定 inline core provider 时，仅「新声明」的校验与 shorthand 展开
    // 委托 Rust inline kernel（adapter.expandNewProperty 在空内核状态上跑单条
    // 声明）；既有 _entries 永不回灌内核，存储值保持无损。落位 / 同值比较 /
    // onChange 语义与下方 JS 路径逐行一致；adapter 失败抛 typed 错误，不回退。
    const adapter = resolveInlineCoreAdapter();
    if (adapter) {
      const longhands = shorthandLonghands(camelName);
      if (value === '') {
        if (longhands) {
          const before = this._entries.length;
          this._entries = this._entries.filter((e) => !longhands.includes(e[0]));
          if (this._entries.length === before) return;
          if (this._onChange) this._onChange();
          return;
        }
        const idx = this._entries.findIndex((e) => e[0] === camelName);
        if (idx < 0) return;
        this._entries.splice(idx, 1);
        if (this._onChange) this._onChange();
        return;
      }
      const res = adapter.expandNewProperty(camelName, value, prio);
      if (res.invalid) return;
      const expanded = res.entries;
      if (longhands) {
        let at = -1;
        const rest = [];
        for (let i = 0; i < this._entries.length; i++) {
          const e = this._entries[i];
          if (longhands.includes(e[0])) { if (at < 0) at = rest.length; continue; }
          rest.push(e);
        }
        if (at < 0) at = rest.length;
        const next = [...rest.slice(0, at), ...expanded, ...rest.slice(at)];
        if (serializeEntries(next) === serializeEntries(this._entries)) return;
        this._entries = next;
        if (this._onChange) this._onChange();
        return;
      }
      const e = expanded[0];
      if (!e) return;
      const idx = this._entries.findIndex((x) => x[0] === camelName);
      if (idx >= 0) {
        const cur = this._entries[idx];
        if (cur[1] === e[1] && (cur[2] || '') === (e[2] || '')) return;
        this._entries[idx] = [camelName, e[1], e[2] || ''];
      } else {
        this._entries.push([camelName, e[1], e[2] || '']);
      }
      if (this._onChange) this._onChange();
      return;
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
      // M14：单趟遍历同时算落位与 rest，省去 findIndex+filter 两趟扫描。
      let at = -1;
      const rest = [];
      for (let i = 0; i < this._entries.length; i++) {
        const e = this._entries[i];
        if (longhands.includes(e[0])) { if (at < 0) at = rest.length; continue; }
        rest.push(e);
      }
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
    // M539：绑定 inline core provider 时，属性路径 / cloneNode 的整块替换逐条
    // 交 Rust inline kernel 的 expandNewProperty（shorthand 展开与长手校验由内核
    // 完成；typed InlineCoreAdapterError 直接冒泡，不回退 JS）。绝不把已存
    // [name,value,prio] 三元组拼回 CSS 文本再解析：存储值可合法含 `!important`
    // 文本、`;`、注释、未闭合引号或尾反斜杠（自定义/未知属性原样存储），文本
    // 往返会截断值、伪造优先级或吞掉后续声明（cloneNode 数据完整性）。返回的
    // 三元组按下方 legacy 位置合并规则落入 next（同名原位覆盖，否则追加），
    // 与 legacy 一致不触发 _onChange。未绑定 provider 时走下方原 JS 循环。
    const adapter = resolveInlineCoreAdapter();
    if (adapter) {
      const next = [];
      for (const e of entries || []) {
        if (!e) continue;
        const name = e[0];
        if (typeof name !== 'string' || name === '') continue;
        const v = String(e[1] == null ? '' : e[1]).trim();
        if (v === '') continue;
        const res = adapter.expandNewProperty(name, v, normalizePriority(e[2]));
        if (res.invalid) continue;
        for (const x of res.entries) {
          const at = next.findIndex((y) => y[0] === x[0]);
          if (at >= 0) next[at] = x; else next.push(x);
        }
      }
      this._entries = next;
      return;
    }
    // 属性路径（setAttribute('style')）与克隆走这里：shorthand 条目在此展开，
    // 非法条目丢弃、其余按序后写覆盖先写（与 _applyCssText 同口径）。
    const next = [];
    for (const e of entries || []) {
      const name = e[0]; const v = String(e[1] == null ? '' : e[1]).trim(); const p = e[2] || '';
      if (v === '') continue;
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
  _replaceFromAttributeValue(rawValue) {
    // M539：setAttribute('style') 属性路径（nodes.mjs）。绑定 inline core
    // provider 时直接把原始属性串交内核解析（不再先跑 JS
    // parseStyleTextToEntries），与 _applyCssText 绑定分支同口径；与 legacy
    // 属性路径的 _replaceEntries 一致不触发 _onChange。未绑定回退 legacy
    // JS 解析 + _replaceEntries。
    const adapter = resolveInlineCoreAdapter();
    if (adapter) {
      this._entries = adapter.parseCssText(rawValue == null ? '' : String(rawValue));
      return;
    }
    this._replaceEntries(parseStyleTextToEntries(rawValue));
  }
  get cssText() { return serializeEntriesForCssText(this._entries); }
  set cssText(v) { this._applyCssText(v); }
  setProperty(name, value, priority) {
    const camel = canonicalStyleName(name);
    if (camel === '') return;
    this._setProp(camel, value == null ? '' : String(value), normalizePriority(priority));
  }
  getPropertyValue(name) {
    const camel = canonicalStyleName(name);
    if (camel === '') return '';
    const hit = this._entries.find((e) => e[0] === camel);
    if (hit) return hit[1];
    if (shorthandLonghands(camel)) {
      const synth = this._synthesizeShorthand(camel);
      return synth === null ? '' : synth;
    }
    return '';
  }
  getPropertyPriority(name) {
    const camel = canonicalStyleName(name);
    if (camel === '') return '';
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
    const camel = canonicalStyleName(name);
    if (camel === '') return '';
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
    // WebIDL unsigned long（ToUint32）：NaN/±Infinity→0，余数按 2^32 归一，
    // 小数截断（1.9→1、-0.5→0、-1→2^32-1 越界返回 ''）。
    const n = Number(index);
    const at = !Number.isFinite(n) ? 0 : ((Math.trunc(n) % 4294967296) + 4294967296) % 4294967296;
    const e = this._entries[at];
    return e ? styleNameToKebab(e[0]) : '';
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
  return serializeEntriesForCssText(entries || []);
}
