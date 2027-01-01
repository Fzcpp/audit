/**
 * Object-layer selector state helpers shared by `query.mjs` (JS matcher
 * oracle) and `vq1-encode.mjs` (VQ1 snapshot encoder).
 *
 * Every effective-state derivation (disabled chains, checked/required/optional
 * candidates, read-write/editability, validity, range, default-button tree
 * order, placeholder, link classification, first strong direction) lives here
 * so the JS matcher and the encoder flags cannot drift apart: the Rust query
 * kernel only evaluates predicates over the bits computed by these helpers.
 *
 * Pure JS, zero host globals, zero `node:` imports.
 */
import { isAncestorFieldsetDisabled } from './helpers.mjs';

// Shadow gates for the `_attrs` fast reads (M82 round 3): prototype method
// identities captured lazily on the first VNode-shaped element seen (null
// until then; identity proves no own shadow on getAttribute/hasAttribute).
let ElementProtoGetAttribute = null;
let ElementProtoHasAttribute = null;
function attrProtoOf(el) {
  const proto = Object.getPrototypeOf(el);
  if (proto && ElementProtoGetAttribute === null) {
    try {
      const ga = proto.getAttribute;
      const ha = proto.hasAttribute;
      if (typeof ga === 'function' && typeof ha === 'function') {
        ElementProtoGetAttribute = ga;
        ElementProtoHasAttribute = ha;
      }
    } catch { /* exotic prototype: fast reads stay disabled */ }
  }
  return null;
}

export function readAttr(el, name) {
  const attrs = el && el._attrs;
  if (attrs && typeof attrs.get === 'function') {
    if (ElementProtoGetAttribute === null) attrProtoOf(el);
    if (el.getAttribute === ElementProtoGetAttribute) {
      const key = typeof el._attrKey === 'function' ? el._attrKey(name) : String(name);
      const v = attrs.get(key);
      return v === undefined ? null : v;
    }
  }
  if (typeof el.getAttribute === 'function') return el.getAttribute(name);
  return null;
}

/**
 * Shadow-gated `_attrs.has` fast read for external predicates (M82 r3):
 * returns true when `el` may be answered from `_attrs` directly, i.e. `_attrs`
 * exposes `has` and `el.hasAttribute` is still the captured prototype method
 * (no own shadow). False elements keep the public `hasAttribute` path.
 * Exported so document.mjs links/anchors share the same gate as hasAttr —
 * an own `hasAttribute` shadow used to be honoured by those getters.
 */
export function hasAttrFastOk(el) {
  const attrs = el && el._attrs;
  if (!attrs || typeof attrs.has !== 'function') return false;
  if (ElementProtoHasAttribute === null) attrProtoOf(el);
  return el.hasAttribute === ElementProtoHasAttribute;
}

export function hasAttr(el, name) {
  const attrs = el && el._attrs;
  if (attrs && typeof attrs.has === 'function') {
    if (ElementProtoHasAttribute === null) attrProtoOf(el);
    if (el.hasAttribute === ElementProtoHasAttribute) {
      const key = typeof el._attrKey === 'function' ? el._attrKey(name) : String(name);
      return attrs.has(key);
    }
  }
  if (typeof el.hasAttribute === 'function') return el.hasAttribute(name);
  return readAttr(el, name) !== null;
}

export function hasPseudo(el, name) {
  return !!(el && el._pseudo && typeof el._pseudo.has === 'function' && el._pseudo.has(name));
}

const DISABLEABLE_TAGS = new Set(['button', 'input', 'select', 'textarea', 'optgroup', 'option', 'fieldset', 'object']);

export function isDisableable(el) {
  const tag = el && typeof el._tagLower === 'string' ? el._tagLower : String((el && el.tagName) || '').toLowerCase();
  return DISABLEABLE_TAGS.has(tag);
}

export function isDisabled(el) {
  if (hasPseudo(el, 'disabled')) return true;
  if (el && el.disabled === true) return true;
  if (hasAttr(el, 'disabled')) return true;
  // M751: 祖先 <fieldset disabled> 继承（legend 豁免）；同 nodes 的 effective-disabled 口径。
  if (isAncestorFieldsetDisabled(el)) return true;
  // M751: option 在 disabled <optgroup> 内同样 :disabled（规范 effective-disabled）。
  if (el && el._tagLower === 'option') {
    let cur = el.parentNode;
    while (cur && !(cur.nodeType === 1 && cur._tagLower === 'select')) {
      if (cur.nodeType === 1 && cur._tagLower === 'optgroup' && cur._attrs && cur._attrs.has('disabled')) return true;
      cur = cur.parentNode;
    }
  }
  return false;
}

export function isChecked(el) {
  if (hasPseudo(el, 'checked')) return true;
  if (el && el.checked === true) return true;
  return hasAttr(el, 'checked');
}

// M751 r2（复核 P2-1）：:read-write 只命中可编辑候选——非 disabled 的
// input（UA 样式规则排除 hidden/checkbox/radio/file/submit/image/reset/button，
// 对应 HTML「readonly` 属性不适用」类型族）/textarea 与 contenteditable=true 元素；
// 其余元素（含 disabled 与 readonly 候选、checkbox/submit 等不可编辑类型）
// 恒为 :read-only（Selectos L4 §12.1.2 / MDN :read-only「:read-only 与
// :not(:read-write) 等价」）。但伪态注入（_pseudo）仍可强制命中（与
// :checked/:disabled 同口径），且 :read-only/:read-write 互斥——显式注入一侧
// 时另一侧不命中（内容可编辑性以环境伪类为准时与注入一致）。
export const READ_WRITE_EXCLUDED_INPUT_TYPES = new Set([
  'hidden', 'checkbox', 'radio', 'file', 'submit', 'image', 'reset', 'button',
]);

const INPUT_TYPE_KEYWORDS = new Set([
  'hidden', 'text', 'search', 'tel', 'url', 'email', 'password', 'date', 'month',
  'week', 'time', 'datetime-local', 'number', 'range', 'color', 'checkbox',
  'radio', 'file', 'submit', 'image', 'reset', 'button',
]);

export function inputTypeOf(el) {
  const raw = el && el._attrs ? el._attrs.get('type') : undefined;
  const v = raw === undefined ? 'text' : String(raw).toLowerCase();
  // 与 nodes 的 inputEffectiveType 同口径：非关键字回退 text。
  return INPUT_TYPE_KEYWORDS.has(v) ? v : 'text';
}

/** contenteditable 属性状态：'true'（含空串/true 关键字）/ 'false' / 'inherit'（缺失或非法值）。 */
export function contentEditableState(el) {
  if (!hasAttr(el, 'contenteditable')) return 'inherit';
  const v = String(readAttr(el, 'contenteditable') ?? '').toLowerCase();
  if (v === '' || v === 'true') return 'true';
  if (v === 'false') return 'false';
  return 'inherit';
}

/** 元素自身（或最近 contenteditable 祖先）是否处于 true 态（M751 r2，:read-write 内容可编辑面）。 */
export function isContentEditableTrue(el) {
  let cur = el;
  while (cur && cur.nodeType === 1) {
    const st = contentEditableState(cur);
    if (st !== 'inherit') return st === 'true';
    cur = cur.parentNode;
  }
  return false;
}

/** :default（M798，Selectors L4 §12.2）：checked radio/checkbox-input（checked
 *  内容属性）、带 selected 内容属性的 option、form 的默认按钮（首个 type=submit
 *  的 input/button listed 控件）。input 选中态以 checked IDL 为准（与 :checked
 *  同口径），option 以 selected 属性为准（defaultSelected）。 */
export function isDefaultElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el._tagLower;
  if (tag === 'input') {
    const it = inputTypeOf(el);
    if ((it === 'checkbox' || it === 'radio') && hasAttr(el, 'checked')) return true;
    if (it === 'submit') return isDefaultButton(el);
    return false;
  }
  if (tag === 'option') return hasAttr(el, 'selected');
  if (tag === 'button') return isDefaultButton(el);
  return false;
}

export function isDefaultButton(el) {
  // 表单内首个 submit 型控件为默认按钮；无 form 所有者时仅当自身即表单首个
  // submit 控件（游离树序首个）。与 formOwnerOf 无直接导入依赖：沿树找 form。
  let form = el.parentNode;
  let root = el;
  while (root.parentNode) root = root.parentNode;
  while (form && !(form.nodeType === 1 && form._tagLower === 'form')) form = form.parentNode;
  let firstSubmit = null;
  const visit = (node) => {
    if (firstSubmit) return;
    if (node.nodeType === 1 && node !== el) {
      const t = node._tagLower;
      const isSubmit = (t === 'input' && inputTypeOf(node) === 'submit')
        || (t === 'button' && (String((node._attrs && node._attrs.get('type')) || 'submit').toLowerCase() === 'submit'));
      if (isSubmit) {
        // 跳过嵌套 form 内的控件（最近祖先 form 非本 form 时不计）。
        let anc = node.parentNode;
        let nearestForm = null;
        while (anc) { if (anc.nodeType === 1 && anc._tagLower === 'form') { nearestForm = anc; break; } anc = anc.parentNode; }
        if (form ? nearestForm === form : nearestForm === null) { firstSubmit = node; return; }
      }
    }
    for (const c of node.childNodes || []) {
      if (firstSubmit) return;
      if (c.nodeType === 1 || c.nodeType === 11) visit(c);
    }
  };
  visit(root);
  if (firstSubmit) return compareTreeOrderSafe(el, firstSubmit) < 0;
  // 无其它 submit 控件时，自身即首个（若为 submit 型）。
  const selfT = el._tagLower;
  if (selfT === 'input') return inputTypeOf(el) === 'submit';
  if (selfT === 'button') return String((el._attrs && el._attrs.get('type')) || 'submit').toLowerCase() === 'submit';
  return false;
}

export function compareTreeOrderSafe(a, b) {
  const pa = []; let cur = a;
  while (cur) { pa.push(cur); cur = cur.parentNode; }
  const pb = []; cur = b;
  while (cur) { pb.push(cur); cur = cur.parentNode; }
  pa.reverse(); pb.reverse();
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) {
      const parent = pa[i - 1];
      const sibs = parent && parent.childNodes ? parent.childNodes : [];
      return sibs.indexOf(pa[i]) - sibs.indexOf(pb[i]);
    }
  }
  return pa.length - pb.length;
}

// ---- VQ1 snapshot flag derivation (M451) ----
// Bit layout is the contract shared with `crates/audit-style-kernel/src/selector_query.rs`
// (PSEUDO_* / STATE_* constants). Do not reorder.

export const VQ1_PSEUDO_BITS = Object.freeze({
  hover: 1 << 0,
  active: 1 << 1,
  focus: 1 << 2,
  'focus-visible': 1 << 3,
  'focus-within': 1 << 4,
  visited: 1 << 5,
  target: 1 << 6,
  checked: 1 << 7,
  disabled: 1 << 8,
  required: 1 << 9,
  optional: 1 << 10,
  indeterminate: 1 << 11,
  default: 1 << 12,
  'read-only': 1 << 13,
  'read-write': 1 << 14,
  'placeholder-shown': 1 << 15,
  autofill: 1 << 16,
  'user-invalid': 1 << 17,
  'user-valid': 1 << 18,
  valid: 1 << 19,
  invalid: 1 << 20,
  'in-range': 1 << 21,
  'out-of-range': 1 << 22,
  link: 1 << 23,
  'any-link': 1 << 24,
  'local-link': 1 << 25,
  lang: 1 << 26,
  dir: 1 << 27,
});

export const VQ1_STATE_BITS = Object.freeze({
  disableable: 1 << 0,
  effectiveDisabled: 1 << 1,
  checkedNatural: 1 << 2,
  requiredNatural: 1 << 3,
  optionalNatural: 1 << 4,
  writableNatural: 1 << 5,
  validNatural: 1 << 6,
  invalidNatural: 1 << 7,
  inRangeNatural: 1 << 8,
  outOfRangeNatural: 1 << 9,
  indeterminateNatural: 1 << 10,
  defaultNatural: 1 << 11,
  placeholderShownNatural: 1 << 12,
  linkNatural: 1 << 13,
  localLinkNatural: 1 << 14,
  hasNonEmptyTextChild: 1 << 15,
  isTemplate: 1 << 16,
  isSvg: 1 << 17,
});

function inputTypeRawForValidation(el) {
  return String((el && el._attrs && el._attrs.get('type')) || 'text').toLowerCase();
}

/** First strong direction of `el.textContent`: 0 none / 1 ltr / 2 rtl (query.mjs :dir(auto) rule). */
export function firstStrongDirOf(el) {
  const txt = String(el.textContent ?? '');
  for (const ch of txt) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x0590 && cp <= 0x08ff) return 2;
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return 1;
  }
  return 0;
}

/** True for a genuine air-vnode element shape (foreign plain objects fall back to the JS oracle). */
export function isGenuineVElement(el) {
  return !!(
    el
    && el.nodeType === 1
    && el._attrs
    && typeof el._attrs.get === 'function'
    && typeof el._attrs.has === 'function'
    && Array.isArray(el._cls)
    && el._pseudo
    && typeof el._pseudo.has === 'function'
  );
}

export function elementIndexOf(el) {
  if (!el.parentNode) return 0;
  const kids = el.parentNode.childNodes;
  let idx = 0;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c === el) return idx;
    if (c.nodeType === 1) idx++;
  }
  return -1;
}

export function elementCountOf(el) {
  if (!el.parentNode) return 1;
  const kids = el.parentNode.childNodes;
  let n = 0;
  for (let i = 0; i < kids.length; i++) if (kids[i].nodeType === 1) n++;
  return n;
}

// Precomputed once: `Object.entries(VQ1_PSEUDO_BITS)` per call allocated a
// fresh 28-entry wrapper array + 28 pair arrays on every query-flag derivation.
const PSEUDO_BIT_ENTRIES = Object.entries(VQ1_PSEUDO_BITS);

/** flagsA: injected `_pseudo` Set membership (query.mjs hasPseudo). */
export function computeQueryFlagsA(el) {
  let flags = 0;
  for (let i = 0; i < PSEUDO_BIT_ENTRIES.length; i++) {
    const entry = PSEUDO_BIT_ENTRIES[i];
    if (hasPseudo(el, entry[0])) flags |= entry[1];
  }
  return flags >>> 0;
}

/** flagsB: derived effective state mirroring query.mjs matchesPseudo exactly. */
export function computeQueryFlagsB(el) {
  let flags = 0;
  const tag = el && typeof el._tagLower === 'string' ? el._tagLower : String((el && el.tagName) || '').toLowerCase();
  if (DISABLEABLE_TAGS.has(tag)) flags |= VQ1_STATE_BITS.disableable;
  if (isDisabled(el)) flags |= VQ1_STATE_BITS.effectiveDisabled;
  if (el.checked === true || hasAttr(el, 'checked')) flags |= VQ1_STATE_BITS.checkedNatural;
  if (hasAttr(el, 'required')) {
    const t = el._tagLower;
    if (t === 'textarea' || t === 'select') {
      flags |= VQ1_STATE_BITS.requiredNatural;
    } else if (t === 'input') {
      const it = inputTypeRawForValidation(el);
      if (it !== 'hidden' && it !== 'submit' && it !== 'reset' && it !== 'button' && it !== 'image') {
        flags |= VQ1_STATE_BITS.requiredNatural;
      }
    }
  }
  {
    const t = el._tagLower;
    let candidate = t === 'textarea' || t === 'select';
    if (t === 'input') {
      const it = inputTypeRawForValidation(el);
      candidate = it !== 'hidden' && it !== 'submit' && it !== 'reset' && it !== 'button' && it !== 'image';
    }
    if (candidate && !(hasPseudo(el, 'required') || hasAttr(el, 'required'))) {
      flags |= VQ1_STATE_BITS.optionalNatural;
    }
  }
  {
    let writable = false;
    const t = el._tagLower;
    if (t === 'textarea') {
      writable = !hasAttr(el, 'readonly') && !isDisabled(el);
    } else if (t === 'input') {
      const it = inputTypeOf(el);
      writable = !READ_WRITE_EXCLUDED_INPUT_TYPES.has(it) && !hasAttr(el, 'readonly') && !isDisabled(el);
    } else if (isContentEditableTrue(el)) {
      writable = true;
    }
    if (writable) flags |= VQ1_STATE_BITS.writableNatural;
  }
  if (typeof el.willValidate === 'boolean' && el.validity) {
    if (el.willValidate === true) {
      if (el.validity.valid === true) flags |= VQ1_STATE_BITS.validNatural;
      else flags |= VQ1_STATE_BITS.invalidNatural;
    }
  }
  if (el._tagLower === 'input') {
    const it = inputTypeOf(el);
    if (it === 'number' || it === 'range') {
      const v = el.value;
      if (!(v === '' || v === undefined || v === null)) {
        const num = Number(v);
        if (Number.isFinite(num)) {
          const minRaw = readAttr(el, 'min');
          const maxRaw = readAttr(el, 'max');
          const minN = minRaw != null && String(minRaw).trim() !== '' ? Number(minRaw) : NaN;
          const maxN = maxRaw != null && String(maxRaw).trim() !== '' ? Number(maxRaw) : NaN;
          const hasMin = Number.isFinite(minN);
          const hasMax = Number.isFinite(maxN);
          if (hasMin || hasMax) {
            const under = hasMin && num < minN;
            const over = hasMax && num > maxN;
            if (under || over) flags |= VQ1_STATE_BITS.outOfRangeNatural;
            else flags |= VQ1_STATE_BITS.inRangeNatural;
          }
        }
      }
    }
    if ((it === 'checkbox' || it === 'radio') && el.indeterminate === true) {
      flags |= VQ1_STATE_BITS.indeterminateNatural;
    }
  }
  if (isDefaultElement(el)) flags |= VQ1_STATE_BITS.defaultNatural;
  if (el._tagLower === 'input' || el._tagLower === 'textarea') {
    if (hasAttr(el, 'placeholder')) {
      const v = el.value;
      if (v === '' || v === undefined || v === null) flags |= VQ1_STATE_BITS.placeholderShownNatural;
    }
  }
  {
    let linkNatural = false;
    if (el.nodeType === 1 && hasAttr(el, 'href')) {
      const ht = el._tagLower;
      if (ht === 'a' || ht === 'area' || ht === 'link') linkNatural = true;
    }
    if (linkNatural) {
      flags |= VQ1_STATE_BITS.linkNatural;
      const href = String(readAttr(el, 'href') ?? '').trim();
      let local = true;
      if (href.startsWith('#')) local = true;
      else if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) local = false;
      if (local) flags |= VQ1_STATE_BITS.localLinkNatural;
    }
  }
  for (const c of el.childNodes || []) {
    if (c && c.nodeType === 3 && String(c.data ?? '').length > 0) {
      flags |= VQ1_STATE_BITS.hasNonEmptyTextChild;
      break;
    }
  }
  if (el._tagLower === 'template') flags |= VQ1_STATE_BITS.isTemplate;
  if (el._svgNamespace === true) flags |= VQ1_STATE_BITS.isSvg;
  return flags >>> 0;
}
