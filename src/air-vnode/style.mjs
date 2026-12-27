/**
 * 行内样式对象：支持常见驼峰 props（也接受短横线键）、`cssText`、`setProperty`/
 * `getPropertyValue`/`removeProperty`、`item()` 与具名索引。每次实际变更都通过
 * onChange 回调写入节点（节点侧同步回属性表与脏位）。同值写入不触发 onChange。
 * 纯 JS，无 DOM 依赖。
 */
import { toCamelStyleProp, toKebabStyleProp } from './helpers.mjs';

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
          const before = target._entries.length;
          target._entries = target._entries.filter((e) => e[0] !== camel);
          if (target._entries.length !== before && target._onChange) target._onChange();
          return true;
        }
        return Reflect.deleteProperty(target, prop);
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
          if (prop === 'cssText') return { value: serializeEntries(target._entries), writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  }
  _applyCssText(value) {
    const next = parseCssText(value);
    if (serializeEntries(next) === serializeEntries(this._entries)) return;
    this._entries = next;
    if (this._onChange) this._onChange();
  }
  _setProp(camelName, value, priority) {
    const idx = this._entries.findIndex((e) => e[0] === camelName);
    const prio = normalizePriority(priority);
    if (value === '') {
      if (idx < 0) return;
      this._entries.splice(idx, 1);
    } else if (idx >= 0) {
      const cur = this._entries[idx];
      if (cur[1] === value && (cur[2] || '') === prio) return;
      this._entries[idx] = [camelName, value, prio];
    } else {
      this._entries.push([camelName, value, prio]);
    }
    if (this._onChange) this._onChange();
  }
  _entriesArray() {
    return this._entries.map((e) => [e[0], e[1], e[2]]);
  }
  _replaceEntries(entries) {
    this._entries = entries.map((e) => [e[0], e[1], e[2] || '']);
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
    return hit ? hit[1] : '';
  }
  getPropertyPriority(name) {
    const camel = toCamelStyleProp(String(name).trim());
    const hit = this._entries.find((e) => e[0] === camel);
    return hit ? hit[2] : '';
  }
  removeProperty(name) {
    const camel = toCamelStyleProp(String(name).trim());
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
