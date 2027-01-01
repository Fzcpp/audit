/**
 * 行内样式对象（CSSOM，纯 inline kernel 路径）：支持常见驼峰 props（也接受短横线键）、
 * `cssText`、`setProperty`/`getPropertyValue`/`removeProperty`、`item()` 与具名索引。
 * 每次实际变更都通过 onChange 回调写入节点（节点侧同步回属性表与脏位）。同值写入不触发
 * onChange。纯 ESM，无 DOM 依赖。
 *
 * Kernel-only 契约（无 JS 解析/展开/校验/序列化回退）：
 * - 所有 CSS 文本解析（`cssText` setter、`_applyCssText`、`setAttribute('style')` 属性
 *   路径、模块导出 `parseStyleTextToEntries`）委托 `adapter.parseCssText`（Rust inline
 *   kernel `air_style_inline_parse_css_text`）；非法声明由内核按 CSSOM 语义在非抛错结果
 *   中丢弃（空输入返回 `[]`），内核故障以 `InlineCoreAdapterError` 抛出并直接冒泡。
 * - 所有单条写入（`setProperty`、Proxy 属性写入、`_replaceEntries`、模块内部条目替换）
 *   通过 `adapter.expandNewProperty` 在空内核状态上展开 shorthand 并校验长手值；返回
 *   `{ invalid: true }` 时忽略该条声明并保留既有条目，存储条目仍为展开后的长手三元组
 *   `[camelName, value, priority]`（既有存储值无损，不回灌内核重规范化）。空值写入
 *   清除该属性（shorthand 清除其全部长手）。
 * - `cssText` getter 与模块导出 `serializeStyleEntries` 委托 `adapter.serializeEntries`
 *   （含 `background` 简写合成）；条目存储仍按长手计，`length`/`item()`/`ownKeys()` 按长手。
 * - 未绑定 inline core adapter（`resolveInlineCoreAdapter()` 返回 `null`）时，上述解析、
 *   写入与序列化入口一律 fail closed 抛出 typed `InlineCoreAdapterError`
 *   （`INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS`）；adapter 缺少 `serializeEntries` 或
 *   抛出任意 `InlineCoreAdapterError`（含 `MISSING_EXPORTS`）同样原样冒泡，绝不回退 JS。
 *
 * 本地纯读/删除语义（不解析 CSS 文本、不做语法校验）：
 * - shorthand 读取（`style.margin`/`getPropertyValue('margin')`）仅在全部长手存在且
 *   优先级相同时，从已存长手值本地合成最短等价串，否则返回 `''`。
 * - `removeProperty` 与 Proxy `delete` 按已存长手名直接移除条目（shorthand 移除其全部
 *   长手），不需要语法或解析器。
 * - `has` trap：`prop in style` 与 `get`/`getOwnPropertyDescriptor` 对齐——条目存在、
 *   合成 shorthand 可达、规范数字索引 `< length`、`cssText` 以及 target 自身属性
 *   （含方法、`length` 与内部 `_entries` 等）为 true；未设置的 CSS 属性名 get 返回 `''`
 *   但 `in` 为 false；symbol 键委托 Reflect.has。不改 ownKeys（仍只含已存条目的长手名）。
 */
import { camelToKebab, toCamelStyleProp } from './helpers.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  resolveInlineCoreAdapter,
} from './inline-core-adapter.mjs';

function normalizePriority(p) {
  if (p === 'important' || p === '') return p;
  if (p == null) return '';
  return String(p).trim().toLowerCase() === 'important' ? 'important' : '';
}
const STYLE_NAME_CACHE_LIMIT = 4096;
const CANONICAL_NAME_CACHE = new Map();
const KEBAB_NAME_CACHE = new Map();
/**
 * 规范化声明名（M1004）：标准属性名 ASCII 大小写不敏感，一律小写后转 camel；
 * `--custom` 保留原大小写（自定义属性大小写敏感）；`cssFloat` 特殊映射走 helpers。
 * 结果按原始入参做有界 Map memo（与 helpers 同容量上限，溢出整表清空），热路径 O(1)。
 */
function canonicalStyleNameSlow(s) {
  if (s.startsWith('--')) return s;
  const lower = s.toLowerCase();
  if (lower === 'cssfloat' || lower === 'css-float') return 'float';
  if (s.includes('-')) return toCamelStyleProp(lower);
  if (/^(?:webkit|moz|ms|o)[A-Z]/.test(s)) return s[0].toUpperCase() + s.slice(1);
  if (/^(?:[A-Z]+|[A-Z][a-z]+)$/.test(s)) return lower;
  return toCamelStyleProp(s);
}
function canonicalStyleName(raw) {
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s.length === 0) return '';
    const hit = CANONICAL_NAME_CACHE.get(s);
    if (hit !== undefined) return hit;
    const out = canonicalStyleNameSlow(s);
    if (CANONICAL_NAME_CACHE.size >= STYLE_NAME_CACHE_LIMIT) CANONICAL_NAME_CACHE.clear();
    CANONICAL_NAME_CACHE.set(s, out);
    return out;
  }
  const s = String(raw == null ? '' : raw).trim();
  if (s.length === 0) return '';
  const hit = CANONICAL_NAME_CACHE.get(s);
  if (hit !== undefined) return hit;
  const out = canonicalStyleNameSlow(s);
  if (CANONICAL_NAME_CACHE.size >= STYLE_NAME_CACHE_LIMIT) CANONICAL_NAME_CACHE.clear();
  CANONICAL_NAME_CACHE.set(s, out);
  return out;
}
/** camel 存储名 -> kebab 序列名（`item()` / 数字索引读取用）；有界 Map memo。 */
function styleNameToKebab(camelName) {
  const s = typeof camelName === 'string' ? camelName : String(camelName);
  const hit = KEBAB_NAME_CACHE.get(s);
  if (hit !== undefined) return hit;
  let out;
  if (s.startsWith('--')) out = s;
  else if (s === 'cssFloat') out = 'float';
  else {
    const kebab = camelToKebab(s);
    out = /^(?:webkit|moz|ms|o)[A-Z]/.test(s) ? `-${kebab}` : kebab;
  }
  if (KEBAB_NAME_CACHE.size >= STYLE_NAME_CACHE_LIMIT) KEBAB_NAME_CACHE.clear();
  KEBAB_NAME_CACHE.set(s, out);
  return out;
}
// 模块加载时预建常用属性表（每帧 rAF 批量写 style 的 HUD/2D 动画热属性），首写即 O(1) 命中。
const PRESEEDED_CAMEL_PROPS = [
  'transform', 'opacity', 'left', 'top', 'right', 'bottom', 'width', 'height',
  'display', 'visibility', 'color', 'backgroundColor', 'backgroundImage', 'backgroundPosition',
  'backgroundSize', 'backgroundRepeat', 'fontSize', 'fontWeight', 'fontFamily', 'lineHeight',
  'letterSpacing', 'textAlign', 'textDecoration', 'marginTop', 'marginRight', 'marginBottom',
  'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth',
  'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderTopColor', 'borderRightColor',
  'borderBottomColor', 'borderLeftColor', 'borderRadius', 'zIndex', 'position', 'overflow',
  'overflowX', 'overflowY', 'flexDirection', 'justifyContent', 'alignItems', 'gap', 'rowGap',
  'columnGap', 'pointerEvents', 'userSelect', 'willChange', 'transition', 'animation', 'boxShadow',
  'filter', 'clipPath', 'scale', 'rotate', 'translate',
];
for (const camel of PRESEEDED_CAMEL_PROPS) {
  const kebab = camelToKebab(camel);
  CANONICAL_NAME_CACHE.set(camel, camel);
  CANONICAL_NAME_CACHE.set(kebab, camel);
  KEBAB_NAME_CACHE.set(camel, kebab);
}
CANONICAL_NAME_CACHE.set('-webkit-transform', 'WebkitTransform');
CANONICAL_NAME_CACHE.set('webkitTransform', 'WebkitTransform');
CANONICAL_NAME_CACHE.set('WebkitTransform', 'WebkitTransform');
KEBAB_NAME_CACHE.set('WebkitTransform', '-webkit-transform');
/** CSS escape 消费终点（供本地长手列表/空白切分跳过转义字符）。 */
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
const STYLE_VALUE_CACHE_LIMIT = 1024;
const WHITESPACE_SPLIT_CACHE = new Map();
const COMMA_SPLIT_CACHE = new Map();
const COLLAPSED_VALUES_CACHE = new Map();
const RADIUS_VALUE_CACHE = new Map();
/** 有界 Map memo：超容量整表清空；键为纯字符串，Map 键不触碰原型链。 */
function boundedCacheSet(cache, key, value) {
  if (cache.size >= STYLE_VALUE_CACHE_LIMIT) cache.clear();
  cache.set(key, value);
  return value;
}
/** 按顶层空白切分（括号/引号/转义内空白不切；仅用于已存值的本地读合成）；缓存数组冻结，调用方无法篡改。 */
function splitTopLevelWhitespace(text) {
  const cached = WHITESPACE_SPLIT_CACHE.get(text);
  if (cached !== undefined) return cached;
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
  return boundedCacheSet(WHITESPACE_SPLIT_CACHE, text, Object.freeze(out));
}
function splitTopLevelCommas(text) {
  const cached = COMMA_SPLIT_CACHE.get(text);
  if (cached !== undefined) return cached;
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
  return boundedCacheSet(COMMA_SPLIT_CACHE, text, Object.freeze(out));
}
/** shorthand 名 -> 其长手存储名列表（仅用于本地条目移除、落位与读合成，非语法展开）。 */
const SHORTHAND_LONGHAND_MAP = Object.freeze({
  margin: ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'],
  padding: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'],
  inset: ['top', 'right', 'bottom', 'left'],
  borderWidth: ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'],
  borderStyle: ['borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle'],
  borderColor: ['borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'],
  borderRadius: ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'],
  overflow: ['overflowX', 'overflowY'],
  gap: ['rowGap', 'columnGap'],
  background: ['backgroundImage', 'backgroundPositionX', 'backgroundPositionY', 'backgroundSize', 'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip', 'backgroundColor'],
  border: ['borderTopWidth', 'borderTopStyle', 'borderTopColor', 'borderRightWidth', 'borderRightStyle', 'borderRightColor', 'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor', 'borderLeftWidth', 'borderLeftStyle', 'borderLeftColor'],
  borderTop: ['borderTopWidth', 'borderTopStyle', 'borderTopColor'],
  borderRight: ['borderRightWidth', 'borderRightStyle', 'borderRightColor'],
  borderBottom: ['borderBottomWidth', 'borderBottomStyle', 'borderBottomColor'],
  borderLeft: ['borderLeftWidth', 'borderLeftStyle', 'borderLeftColor'],
});
const SHORTHAND_LONGHAND_SETS = new Map(
  Object.keys(SHORTHAND_LONGHAND_MAP).map((k) => [k, new Set(SHORTHAND_LONGHAND_MAP[k])]),
);
function longhandsOfShorthand(camelName) {
  return Object.prototype.hasOwnProperty.call(SHORTHAND_LONGHAND_MAP, camelName)
    ? SHORTHAND_LONGHAND_MAP[camelName]
    : undefined;
}
function collapseLonghandValues(values) {
  if (values.length !== 4 && values.length !== 2) return null;
  const key = JSON.stringify(values);
  const cached = COLLAPSED_VALUES_CACHE.get(key);
  if (cached !== undefined) return cached;
  let out;
  if (values.length === 4) {
    const [t, r, b, l] = values;
    if (t === r && r === b && b === l) out = t;
    else if (t === b && r === l) out = `${t} ${r}`;
    else if (r === l) out = `${t} ${r} ${b}`;
    else out = `${t} ${r} ${b} ${l}`;
  } else {
    out = values[0] === values[1] ? values[0] : `${values[0]} ${values[1]}`;
  }
  return boundedCacheSet(COLLAPSED_VALUES_CACHE, key, out);
}
function normalizeRadiusLonghandValue(value) {
  const raw = String(value == null ? '' : value).trim();
  const cached = RADIUS_VALUE_CACHE.get(raw);
  if (cached !== undefined) return cached;
  const tokens = splitTopLevelWhitespace(raw);
  let out;
  if (tokens.length === 1) out = tokens[0];
  else if (tokens.length === 2) out = tokens[0] === tokens[1] ? tokens[0] : `${tokens[0]} ${tokens[1]}`;
  else out = null;
  return boundedCacheSet(RADIUS_VALUE_CACHE, raw, out);
}

function requireInlineCoreAdapter(operation) {
  const adapter = resolveInlineCoreAdapter();
  if (!adapter) {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      `inline core adapter is required for ${operation} (kernel-only CSSOM, no JS fallback)`,
      { operation },
    );
  }
  return adapter;
}

function serializeEntriesForCssText(entries) {
  const adapter = requireInlineCoreAdapter('serialize_entries');
  if (typeof adapter.serializeEntries !== 'function') {
    throw new InlineCoreAdapterError(
      INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'bound inline core adapter does not provide serializeEntries (no JS serializer fallback)',
      { operation: 'serialize_entries' },
    );
  }
  return adapter.serializeEntries(entries);
}

function entriesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || (a[i][2] || '') !== (b[i][2] || '')) return false;
  }
  return true;
}

/** 线性按名查找条目下标（无回调闭包）；未命中返回 -1。 */
function findEntryIndex(entries, name) {
  for (let i = 0; i < entries.length; i++) {
    if (entries[i][0] === name) return i;
  }
  return -1;
}
/** 移除下标处单条（保持其余顺序，原地移位，不分配新数组）。 */
function removeEntryAt(entries, idx) {
  for (let i = idx; i < entries.length - 1; i++) entries[i] = entries[i + 1];
  entries.length -= 1;
}
/**
 * 原地压缩移除匹配条目（`name === camelName`（camelName 为 null 时跳过）或命中 shorthand
 * 长手集合）；有变化返回 true。保持其余条目相对顺序，不分配新数组。
 */
function removeMatchingEntries(entries, camelName, longhandSet) {
  const len = entries.length;
  let m = 0;
  for (let i = 0; i < len; i++) {
    const e = entries[i];
    const name = e[0];
    if ((camelName !== null && name === camelName) || (longhandSet !== undefined && longhandSet.has(name))) continue;
    if (m !== i) entries[m] = e;
    m++;
  }
  if (m === len) return false;
  entries.length = m;
  return true;
}
function isAllDigits(s) {
  const len = s.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}
function isCanonicalIndex(s) {
  const len = s.length;
  if (len === 0) return false;
  const first = s.charCodeAt(0);
  if (first < 48 || first > 57) return false;
  if (first === 48) return len === 1;
  for (let i = 1; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}
/** 实例方法读取的绑定结果按声明实例缓存（WeakMap 键为声明目标，随实例回收）；own 函数属性不缓存。 */
const BOUND_METHOD_CACHE = new WeakMap();
function boundMethodFor(target, prop, fn) {
  if (Object.prototype.hasOwnProperty.call(target, prop)) return fn.bind(target);
  let methods = BOUND_METHOD_CACHE.get(target);
  if (methods === undefined) {
    methods = new Map();
    BOUND_METHOD_CACHE.set(target, methods);
  }
  let bound = methods.get(prop);
  if (bound === undefined) {
    bound = fn.bind(target);
    methods.set(prop, bound);
  }
  return bound;
}
function uniqueEntryNames(entries) {
  const len = entries.length;
  const keys = new Array(len);
  let count = 0;
  for (let i = 0; i < len; i++) {
    const name = entries[i][0];
    let seen = false;
    for (let j = 0; j < count; j++) {
      if (keys[j] === name) { seen = true; break; }
    }
    if (!seen) keys[count++] = name;
  }
  if (count !== len) keys.length = count;
  return keys;
}
/**
 * 模块级 Proxy handler（所有声明共享同一 handler 对象，避免每次构造新建 trap 闭包）。
 * target 恒为原始 VStyleDeclaration 实例。
 */
const STYLE_PROXY_HANDLER = {
  get(target, prop) {
    if (typeof prop !== 'string') return Reflect.get(target, prop, target);
    if (prop === 'cssText') return serializeEntriesForCssText(target._entries);
    if (prop === 'length') return target._entries.length;
    if (isAllDigits(prop)) {
      const e = target._entries[Number(prop)];
      return e ? styleNameToKebab(e[0]) : '';
    }
    const camel = canonicalStyleName(prop);
    const idx = findEntryIndex(target._entries, camel);
    if (idx >= 0) return target._entries[idx][1];
    const synth = target._synthesizeShorthand(camel);
    if (synth !== null) return synth;
    if (prop in target) {
      const v = target[prop];
      return typeof v === 'function' ? boundMethodFor(target, prop, v) : v;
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
      const longhands = longhandsOfShorthand(camel);
      const set = longhands === undefined ? undefined : SHORTHAND_LONGHAND_SETS.get(camel);
      const changed = removeMatchingEntries(target._entries, camel, set);
      if (changed && target._onChange) target._onChange();
      return true;
    }
    return Reflect.deleteProperty(target, prop);
  },
  has(target, prop) {
    if (typeof prop !== 'string') return Reflect.has(target, prop);
    if (prop === 'cssText') return true;
    if (isCanonicalIndex(prop)) return Number(prop) < target._entries.length;
    const camel = canonicalStyleName(prop);
    if (findEntryIndex(target._entries, camel) >= 0) return true;
    if (target._synthesizeShorthand(camel) !== null) return true;
    return prop in target;
  },
  ownKeys(target) {
    return uniqueEntryNames(target._entries);
  },
  getOwnPropertyDescriptor(target, prop) {
    if (typeof prop === 'string') {
      const camel = canonicalStyleName(prop);
      const idx = findEntryIndex(target._entries, camel);
      if (idx >= 0) {
        return { value: target._entries[idx][1], writable: true, enumerable: true, configurable: true };
      }
      const synth = target._synthesizeShorthand(camel);
      if (synth !== null) return { value: synth, writable: true, enumerable: true, configurable: true };
      if (prop === 'cssText') return { value: serializeEntriesForCssText(target._entries), writable: true, enumerable: true, configurable: true };
    }
    return Reflect.getOwnPropertyDescriptor(target, prop);
  },
};

export class VStyleDeclaration {
  constructor(onChange) {
    this._entries = []; // [camelName, value, priority]（长手条目，由内核解析/展开产生）
    this._onChange = typeof onChange === 'function' ? onChange : null;
    return new Proxy(this, STYLE_PROXY_HANDLER);
  }
  _synthesizeShorthand(camelName) {
    const longhands = longhandsOfShorthand(camelName);
    if (!Array.isArray(longhands)) return null;
    const values = [];
    let prio = null;
    for (let i = 0; i < longhands.length; i++) {
      const at = findEntryIndex(this._entries, longhands[i]);
      if (at < 0) return null;
      const hit = this._entries[at];
      const p = hit[2] || '';
      if (prio === null) prio = p;
      else if (p !== prio) return null;
      values.push(hit[1]);
    }
    if (camelName === 'gap') {
      return collapseLonghandValues(values);
    }
    if (camelName === 'border' || camelName === 'borderTop' || camelName === 'borderRight'
      || camelName === 'borderBottom' || camelName === 'borderLeft') {
      const triples = [];
      for (let i = 0; i < values.length; i += 3) triples.push(values.slice(i, i + 3));
      const [w0, s0, c0] = triples[0];
      if (!triples.every(([w, s, c]) => w === w0 && s === s0 && c === c0)) return null;
      const parts = [];
      if (w0 !== 'medium' || s0 !== 'none' || c0 !== 'currentcolor') parts.push(w0);
      if (s0 !== 'none' || c0 !== 'currentcolor') parts.push(s0);
      if (c0 !== 'currentcolor') parts.push(c0);
      if (parts.length === 0) return 'none';
      return parts.join(' ');
    }
    if (camelName === 'background') {
      const byKey = {};
      for (let i = 0; i < longhands.length; i++) byKey[longhands[i]] = values[i];
      const lists = {};
      for (const k of longhands) lists[k] = k === 'backgroundColor' ? null : splitTopLevelCommas(byKey[k]).map((s) => s.trim());
      const n = lists.backgroundImage.length;
      for (const k of ['backgroundPositionX', 'backgroundPositionY', 'backgroundSize', 'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip']) {
        while (lists[k].length < n) lists[k].push(lists[k][0]);
        if (lists[k].length > n) return null;
      }
      const layerStrs = [];
      for (let li = 0; li < n; li++) {
        const isLast = li === n - 1;
        const img = lists.backgroundImage[li];
        const px = lists.backgroundPositionX[li]; const py = lists.backgroundPositionY[li];
        const sz = lists.backgroundSize[li];
        const rep = lists.backgroundRepeat[li]; const att = lists.backgroundAttachment[li];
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
  _applyCssText(value) {
    const adapter = requireInlineCoreAdapter('parse_css_text');
    const next = adapter.parseCssText(value == null ? '' : String(value));
    if (entriesEqual(next, this._entries)) return;
    this._entries = next;
    if (this._onChange) this._onChange();
  }
  _setProp(camelName, value, priority, resolvedAdapter) {
    const adapter = resolvedAdapter || requireInlineCoreAdapter('set_property');
    const prio = normalizePriority(priority);
    value = String(value == null ? '' : value);
    if (value !== '' && value.trim() === '') value = '';
    const longhands = longhandsOfShorthand(camelName);
    if (value === '') {
      if (longhands) {
        if (!removeMatchingEntries(this._entries, null, SHORTHAND_LONGHAND_SETS.get(camelName))) return;
        if (this._onChange) this._onChange();
        return;
      }
      const idx = findEntryIndex(this._entries, camelName);
      if (idx < 0) return;
      removeEntryAt(this._entries, idx);
      if (this._onChange) this._onChange();
      return;
    }
    const res = adapter.expandNewProperty(camelName, value, prio);
    if (res.invalid) return;
    const expanded = res.entries;
    if (longhands) {
      const longhandSet = SHORTHAND_LONGHAND_SETS.get(camelName);
      const entries = this._entries;
      const len = entries.length;
      const next = new Array(len + expanded.length);
      let at = -1;
      let m = 0;
      for (let i = 0; i < len; i++) {
        const e = entries[i];
        if (longhandSet.has(e[0])) { if (at < 0) at = m; continue; }
        next[m++] = e;
      }
      if (at < 0) at = m;
      const nextLen = m + expanded.length;
      next.length = nextLen;
      for (let i = nextLen - 1; i >= at + expanded.length; i--) next[i] = next[i - expanded.length];
      for (let i = 0; i < expanded.length; i++) next[at + i] = expanded[i];
      if (entriesEqual(next, entries)) return;
      this._entries = next;
      if (this._onChange) this._onChange();
      return;
    }
    const e = expanded[0];
    if (!e) return;
    const idx = findEntryIndex(this._entries, camelName);
    const nextValue = e[1];
    const nextPriority = e[2] || '';
    if (idx >= 0) {
      const cur = this._entries[idx];
      if (cur[1] === nextValue && (cur[2] || '') === nextPriority) return;
      cur[1] = nextValue;
      cur[2] = nextPriority;
    } else {
      this._entries.push([camelName, nextValue, nextPriority]);
    }
    if (this._onChange) this._onChange();
  }
  _entriesArray() {
    return this._entries.map((e) => [e[0], e[1], e[2]]);
  }
  _replaceEntries(entries) {
    // 属性路径整块替换 / cloneNode：逐条交内核 expandNewProperty（shorthand 展开与长手
    // 校验由内核完成，typed InlineCoreAdapterError 直接冒泡）；绝不把存储三元组拼回 CSS
    // 文本解析（存储值可含 `!important`、`;` 等原样文本）。按同名原位覆盖、否则追加合并，
    // 与属性路径一致不触发 _onChange。
    const adapter = requireInlineCoreAdapter('set_property');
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
        const at = findEntryIndex(next, x[0]);
        if (at >= 0) next[at] = x; else next.push(x);
      }
    }
    this._entries = next;
  }
  _replaceFromAttributeValue(rawValue) {
    // setAttribute('style') 属性路径（nodes.mjs）：原始属性串直接交内核 parseCssText，
    // 不预跑 JS 解析；与属性路径一致不触发 _onChange，未绑定 fail closed。
    const adapter = requireInlineCoreAdapter('parse_css_text');
    this._entries = adapter.parseCssText(rawValue == null ? '' : String(rawValue));
  }
  get cssText() { return serializeEntriesForCssText(this._entries); }
  set cssText(v) { this._applyCssText(v); }
  setProperty(name, value, priority) {
    const adapter = requireInlineCoreAdapter('set_property');
    const camel = canonicalStyleName(name);
    if (camel === '') return;
    this._setProp(camel, value == null ? '' : String(value), priority, adapter);
  }
  getPropertyValue(name) {
    const camel = canonicalStyleName(name);
    if (camel === '') return '';
    const idx = findEntryIndex(this._entries, camel);
    if (idx >= 0) return this._entries[idx][1];
    const synth = this._synthesizeShorthand(camel);
    return synth === null ? '' : synth;
  }
  getPropertyPriority(name) {
    const camel = canonicalStyleName(name);
    if (camel === '') return '';
    const idx = findEntryIndex(this._entries, camel);
    if (idx >= 0) return this._entries[idx][2];
    const longhands = longhandsOfShorthand(camel);
    if (longhands) {
      let prio = null;
      for (let i = 0; i < longhands.length; i++) {
        const at = findEntryIndex(this._entries, longhands[i]);
        if (at < 0) return '';
        const p = this._entries[at][2] || '';
        if (prio === null) prio = p;
        else if (p !== prio) return '';
      }
      return prio || '';
    }
    return '';
  }
  removeProperty(name) {
    const camel = canonicalStyleName(name);
    if (camel === '') return '';
    const longhands = longhandsOfShorthand(camel);
    if (longhands) {
      const old = this.getPropertyValue(camel);
      if (removeMatchingEntries(this._entries, camel, SHORTHAND_LONGHAND_SETS.get(camel)) && this._onChange) this._onChange();
      return old;
    }
    const idx = findEntryIndex(this._entries, camel);
    if (idx < 0) return '';
    const old = this._entries[idx][1];
    removeEntryAt(this._entries, idx);
    if (this._onChange) this._onChange();
    return old;
  }
  item(index) {
    // WebIDL unsigned long（ToUint32）：NaN/±Infinity→0，余数按 2^32 归一，小数截断。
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
  return requireInlineCoreAdapter('parse_css_text').parseCssText(text == null ? '' : String(text));
}
export function serializeStyleEntries(entries) {
  return serializeEntriesForCssText(entries || []);
}
