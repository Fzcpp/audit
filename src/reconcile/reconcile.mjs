// DOM-agnostic keyed reconcile planner for template innerHTML writes.
// Pure functions: inputs (oldTree, template, slotData, queuedWrites) are never mutated.
// Virtual nodes are immutable snapshots whose stable identity is `node.id`; ops carry
// references to old nodes so adapters can patch real nodes (UINode) in place.

import {
  parseTemplate,
  resolveSlotData,
  renderAttrMap,
  renderClassList,
  renderStyle,
  renderTextPlan,
  partsAllStatic,
  parseInlineStyle,
} from './skeleton.mjs';

const SIMPLE_PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const ROOT_KEY = { rootContainer: true };

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function zeroCounters() {
  return {
    reusedNodes: 0,
    createdNodes: 0,
    removedNodes: 0,
    movedNodes: 0,
    textUpdates: 0,
    attrUpdates: 0,
    classUpdates: 0,
    styleUpdates: 0,
    fragmentInserted: 0,
    fragmentRemoved: 0,
  };
}

function rawTagName(node) {
  if (!node) return '';
  if (typeof node.tag === 'string' && node.tag) return node.tag.toLowerCase();
  if (typeof node.tagName === 'string' && node.tagName) return node.tagName.toLowerCase();
  return '';
}

function isCommentNode(node) {
  if (!node) return false;
  if (node.type === 'comment' || node.nodeType === 8) return true;
  return rawTagName(node) === '#comment';
}

function isTextNode(node) {
  if (!node || isCommentNode(node)) return false;
  if (node.type === 'text' || node.nodeType === 3) return true;
  return rawTagName(node) === '#text';
}

function isElementNode(node) {
  if (!node || isCommentNode(node) || isTextNode(node)) return false;
  return node.type === 'element' || node.nodeType === 1;
}

function elementTagOf(node) {
  const tag = rawTagName(node);
  return tag && tag[0] !== '#' ? tag : '';
}

// Text value of a text vnode or a DOM-shaped CharacterData node (`data`/`nodeValue`
// mutations win over a stale `.text` mirror, matching live host reads).
function textValueOf(node) {
  if (!node) return '';
  if (typeof node.data === 'string') return node.data;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  if (node.text !== undefined) return String(node.text);
  if (typeof node.textContent === 'string') return node.textContent;
  return '';
}

function attrsOf(node) {
  const src = node && node.attrs && typeof node.attrs === 'object' ? node.attrs : null;
  if (!src) return {};
  if (!Object.prototype.hasOwnProperty.call(src, 'class') && !Object.prototype.hasOwnProperty.call(src, 'style')) return src;
  const out = {};
  for (const name of Object.keys(src)) {
    if (name === 'class' || name === 'style') continue;
    setOwnProperty(out, name, src[name]);
  }
  return out;
}

function splitClassTokens(text) {
  const out = [];
  const seen = new Set();
  const re = /[^\t\n\f\r ]+/g;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    if (seen.has(m[0])) continue;
    seen.add(m[0]);
    out.push(m[0]);
  }
  return out;
}

function classesOf(node) {
  if (!node) return [];
  if (Array.isArray(node.classes)) return node.classes;
  if (typeof node.classes === 'string') return splitClassTokens(node.classes);
  const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs : null;
  if (attrs && typeof attrs.class === 'string') return splitClassTokens(attrs.class);
  if (typeof node.className === 'string') return splitClassTokens(node.className);
  return [];
}

function styleOf(node) {
  if (!node) return {};
  if (node.style && typeof node.style === 'object') return node.style;
  if (typeof node.style === 'string') return parseInlineStyle(node.style);
  const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs : null;
  if (attrs && typeof attrs.style === 'string') return parseInlineStyle(attrs.style);
  return {};
}

function childrenOf(node) {
  return node && Array.isArray(node.children) ? node.children : [];
}

function makeCommentVNode(id, text, key) {
  return { type: 'comment', id, nodeType: 8, tag: '#comment', text, key: key == null ? null : key };
}

function commentTextOf(node) {
  if (!node) return '';
  if (node.text !== undefined) return String(node.text);
  if (node.data !== undefined) return String(node.data);
  if (node.nodeValue !== undefined) return String(node.nodeValue);
  return '';
}

function countSubtree(node) {
  if (!node || isCommentNode(node)) return 0;
  if (isTextNode(node)) return 1;
  let total = 1;
  for (const child of childrenOf(node)) total += countSubtree(child);
  return total;
}

function resolverFor(data) {
  return (part) => resolveSlotData(data, part.expr, part.slotIndex, part.m0Index == null ? null : part.m0Index);
}

function readPath(data, path) {
  if (data == null || typeof path !== 'string' || !path) return undefined;
  if (typeof data === 'object' || typeof data === 'function') {
    if (Object.prototype.hasOwnProperty.call(data, path)) return data[path];
  }
  if (!SIMPLE_PATH_RE.test(path)) return undefined;
  const segs = path.split('.');
  let cur = data;
  for (const seg of segs) {
    if (cur == null || !(typeof cur === 'object' || typeof cur === 'function') || !(seg in cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function cloneAttrs(attrs) {
  const out = {};
  for (const name of Object.keys(attrs)) {
    Object.defineProperty(out, name, {
      value: attrs[name], enumerable: true, writable: true, configurable: true,
    });
  }
  return out;
}

function cloneStyle(style) {
  const out = {};
  for (const name of Object.keys(style)) {
    Object.defineProperty(out, name, {
      value: style[name], enumerable: true, writable: true, configurable: true,
    });
  }
  return out;
}

function setOwnProperty(obj, name, value) {
  Object.defineProperty(obj, name, {
    value, enumerable: true, writable: true, configurable: true,
  });
}

function keyPartLengthPrefix(value) {
  const s = String(value == null ? '' : value);
  return `${s.length}:${s}`;
}

function escapeKeyPart(value) {
  return String(value).replace(/[\\\u0000]/g, (ch) => (ch === '\\' ? '\\\\' : '\\u0000'));
}

// ---------------------------------------------------------------------------
// id bookkeeping (deterministic, input-immutable)

function collectOldIds(root, ctx) {
  if (!root || !Array.isArray(root.children)) return;
  let fallback = 1;
  const visit = (node) => {
    if (!node || !(isElementNode(node) || isTextNode(node) || isCommentNode(node))) return;
    let id = node.id;
    if (typeof id !== 'string' || id === '' || ctx.usedIds.has(id)) {
      do {
        id = `o${fallback}`;
        fallback += 1;
      } while (ctx.usedIds.has(id));
    }
    ctx.usedIds.add(id);
    ctx.oldIdMap.set(node, id);
    for (const child of childrenOf(node)) visit(child);
  };
  for (const child of root.children) visit(child);
}

function allocateId(ctx) {
  let id;
  do {
    id = `c${ctx.freshCounter}`;
    ctx.freshCounter += 1;
  } while (ctx.usedIds.has(id));
  ctx.usedIds.add(id);
  return id;
}

function oldIdOf(ctx, node) {
  const existing = ctx.oldIdMap.get(node);
  if (existing) return existing;
  return typeof node.id === 'string' && node.id ? node.id : '?';
}

// ---------------------------------------------------------------------------
// template expansion

function resolveFragmentItems(slotPlan, data) {
  const fragmentMap = slotPlan.fragmentMap || null;
  const spec = fragmentMap ? fragmentMap[slotPlan.expr] : null;
  if (!spec) throw new Error(`planReconcile: no fragment spec registered for expression "${slotPlan.expr}"`);
  const rawItems = resolveSlotData(data, slotPlan.expr, slotPlan.slotIndex, null);
  if (!Array.isArray(rawItems)) {
    throw new TypeError(`planReconcile: fragment slot "${slotPlan.expr}" expects an array, got ${rawItems === null ? 'null' : typeof rawItems}`);
  }
  const baseKeys = rawItems.map((item, index) => deriveItemKeyBase(spec, item, index));
  const seen = new Map();
  const usedKeys = new Set();
  const items = rawItems.map((item, index) => {
    const base = baseKeys[index];
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    let key = n === 0 ? base : `${base}\u0000${n + 1}`;
    if (usedKeys.has(key)) {
      let suffix = n + 2;
      key = `${base}\u0000${suffix}`;
      while (usedKeys.has(key)) {
        suffix += 1;
        key = `${base}\u0000${suffix}`;
      }
    }
    usedKeys.add(key);
    return { plan: spec.itemRoot, data: item, key, itemIndex: index };
  });
  return { spec, expr: slotPlan.expr, slotIndex: slotPlan.slotIndex, items };
}

function deriveItemKeyBase(spec, item, index) {
  const keySpec = spec.key;
  let key;
  if (typeof keySpec === 'function') {
    key = keySpec(item, index);
  } else if (Array.isArray(keySpec)) {
    const vals = keySpec.map((p) => {
      const v = readPath(item, p);
      return v == null ? '' : String(v);
    });
    if (vals.some((v) => v !== '')) key = vals.map(keyPartLengthPrefix).join('|');
  } else if (typeof keySpec === 'string') {
    const v = readPath(item, keySpec);
    if (v != null && v !== '') key = v;
  }
  if (key == null || key === '') {
    const resolve = resolverFor(item);
    const attrs = renderAttrMap(spec.itemRoot, resolve);
    if (attrs['data-key'] !== undefined && attrs['data-key'] !== '') key = attrs['data-key'];
    else if (attrs.id !== undefined && attrs.id !== '') key = attrs.id;
  }
  if (key == null || key === '') return `pos:${index}`;
  return `k:${escapeKeyPart(key)}`;
}

function oldBaseKey(node, index) {
  if (node && typeof node.key === 'string' && node.key !== '') {
    const nulIndex = node.key.indexOf('\u0000');
    if (nulIndex === -1) return node.key;
    // Genuine base keys escape raw NULs, so a raw NUL can only be the
    // duplicate-key dedup suffix separator (`base + NUL + n`, n >= 2).
    // Recover the base so the caller's occurrence counter re-derives the
    // same suffixed key instead of falling back to attrs/position.
    if (/^[0-9]+$/.test(node.key.slice(nulIndex + 1))) return node.key.slice(0, nulIndex);
  }
  if (node && isElementNode(node)) {
    const attrs = attrsOf(node);
    if (attrs['data-key']) return `k:${escapeKeyPart(attrs['data-key'])}`;
    if (attrs.id) return `k:${escapeKeyPart(attrs.id)}`;
  }
  return `pos:${index}`;
}

function expandPlanChildren(planChildren, data) {
  const entries = [];
  for (const child of planChildren || []) {
    if (child.type === 'fragment-slot') {
      entries.push({ kind: 'fragment', ...resolveFragmentItems(child, data) });
    } else {
      entries.push({ kind: 'fixed', plan: child });
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// node compatibility / rendering

function compatPair(oldNode, plan) {
  if (!oldNode || !plan) return false;
  if (plan.type === 'text') return isTextNode(oldNode);
  if (plan.type === 'comment') return isCommentNode(oldNode);
  if (plan.type === 'element') return isElementNode(oldNode) && elementTagOf(oldNode) === String(plan.tag).toLowerCase();
  return false;
}

function shallowElementCompatible(oldNode, planElement) {
  if (!oldNode || !isElementNode(oldNode) || !planElement || planElement.type !== 'element') return false;
  if (elementTagOf(oldNode) !== String(planElement.tag).toLowerCase()) return false;
  if (planElement.staticClasses && planElement.staticClasses.length) {
    const set = new Set(classesOf(oldNode));
    for (const cls of planElement.staticClasses) if (!set.has(cls)) return false;
  }
  return true;
}

function compatFixedNode(oldNode, plan, data) {
  if (!oldNode || !plan) return false;
  if (plan.type === 'text') {
    if (!isTextNode(oldNode)) return false;
    if (partsAllStatic(plan.parts)) {
      const expected = renderTextPlan(plan, resolverFor(data));
      return textValueOf(oldNode) === expected;
    }
    return true;
  }
  if (plan.type === 'comment') {
    if (!isCommentNode(oldNode)) return false;
    return commentTextOf(oldNode) === String(plan.text || '');
  }
  if (plan.type === 'element') return shallowElementCompatible(oldNode, plan);
  return false;
}

function alignFixedEntries(fixedList, oldChildren, data) {
  const F = fixedList.length;
  const M = oldChildren.length;
  const matches = new Map();
  if (F === 0) return matches;
  const width = M + 1;
  const best = new Int32Array((F + 1) * width);
  const compatCache = new Uint8Array(F * M);
  for (let i = 0; i < F; i += 1) {
    for (let j = 0; j < M; j += 1) {
      if (compatFixedNode(oldChildren[j], fixedList[i].plan, data)) compatCache[i * M + j] = 1;
    }
  }
  for (let i = F - 1; i >= 0; i -= 1) {
    for (let j = M - 1; j >= 0; j -= 1) {
      let v = best[(i + 1) * width + j];
      const skipOld = best[i * width + (j + 1)];
      if (skipOld > v) v = skipOld;
      if (compatCache[i * M + j]) {
        const matched = 1 + best[(i + 1) * width + (j + 1)];
        if (matched > v) v = matched;
      }
      best[i * width + j] = v;
    }
  }
  let i = 0;
  let j = 0;
  while (i < F && j < M) {
    if (compatCache[i * M + j] && 1 + best[(i + 1) * width + (j + 1)] === best[i * width + j]) {
      matches.set(fixedList[i].entryIndex, j);
      i += 1;
      j += 1;
    } else if (best[i * width + (j + 1)] >= best[i * width + j]) {
      j += 1;
    } else {
      i += 1;
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// structural compatibility for old trees without shape metadata

function structuralNodeCompatible(oldNode, planNode) {
  if (!oldNode || !planNode) return false;
  if (planNode.type === 'text') return isTextNode(oldNode);
  if (planNode.type === 'comment') {
    return isCommentNode(oldNode) && commentTextOf(oldNode) === String(planNode.text || '');
  }
  if (planNode.type === 'element') {
    if (!shallowElementCompatible(oldNode, planNode)) return false;
    return structuralChildrenCompatible(childrenOf(oldNode), childrenOf(planNode));
  }
  return false;
}

function fixedAnchorMatch(oldNode, planNode) {
  if (!oldNode || !planNode) return false;
  if (planNode.type === 'text') {
    if (!isTextNode(oldNode)) return false;
    if (partsAllStatic(planNode.parts)) {
      let expected = '';
      for (const part of planNode.parts) expected += part.value;
      return textValueOf(oldNode) === expected;
    }
    return true;
  }
  if (planNode.type === 'comment') {
    return isCommentNode(oldNode) && commentTextOf(oldNode) === String(planNode.text || '');
  }
  if (planNode.type === 'element') return shallowElementCompatible(oldNode, planNode);
  return false;
}

function structuralChildrenCompatible(oldChildren, planChildren) {
  let cursor = 0;
  let i = 0;
  while (i < planChildren.length) {
    const child = planChildren[i];
    if (child.type === 'fragment-slot') {
      let nextFixedIdx = i + 1;
      while (nextFixedIdx < planChildren.length && planChildren[nextFixedIdx].type === 'fragment-slot') nextFixedIdx += 1;
      const nextFixed = nextFixedIdx < planChildren.length ? planChildren[nextFixedIdx] : null;
      let regionEnd = oldChildren.length;
      if (nextFixed) {
        let found = -1;
        for (let j = cursor; j < oldChildren.length; j += 1) {
          if (fixedAnchorMatch(oldChildren[j], nextFixed)) {
            found = j;
            break;
          }
        }
        if (found === -1) return false;
        regionEnd = found;
      }
      const spec = child.fragmentMap ? child.fragmentMap[child.expr] : null;
      for (let k = cursor; k < regionEnd; k += 1) {
        if (spec && spec.itemRoot) {
          if (!shallowElementCompatible(oldChildren[k], spec.itemRoot)) return false;
        } else if (!oldChildren[k] || oldChildren[k].type !== 'element') {
          return false;
        }
      }
      cursor = regionEnd;
      i = nextFixedIdx;
      continue;
    }
    if (cursor >= oldChildren.length) return false;
    if (!structuralNodeCompatible(oldChildren[cursor], child)) return false;
    cursor += 1;
    i += 1;
  }
  return cursor === oldChildren.length;
}

// ---------------------------------------------------------------------------
// fresh subtree construction

function buildFresh(ctx, plan, data, key) {
  if (plan.type === 'text') {
    const text = renderTextPlan(plan, resolverFor(data));
    const id = allocateId(ctx);
    ctx.counters.createdNodes += 1;
    return { type: 'text', id, text, key: key == null ? null : key };
  }
  if (plan.type === 'comment') {
    return makeCommentVNode(allocateId(ctx), String(plan.text || ''), key);
  }
  if (plan.type === 'element') {
    const id = allocateId(ctx);
    ctx.counters.createdNodes += 1;
    const resolve = resolverFor(data);
    const attrs = renderAttrMap(plan, resolve);
    const classes = renderClassList(plan.classParts, resolve);
    const style = renderStyle(plan.styleParts, resolve);
    const children = buildFreshChildren(ctx, plan.children || [], data, id);
    return {
      type: 'element',
      id,
      tag: plan.tag,
      attrs,
      classes,
      style,
      children,
      key: key == null ? null : key,
    };
  }
  throw new Error(`planReconcile: unsupported plan node type "${plan.type}"`);
}

function buildFreshChildren(ctx, planChildren, data, parentId) {
  const out = [];
  let fragmentCounts = null;
  for (const child of planChildren) {
    if (child.type === 'fragment-slot') {
      if (!fragmentCounts) fragmentCounts = [];
      const expanded = resolveFragmentItems(child, data);
      fragmentCounts.push(expanded.items.length);
      for (const item of expanded.items) {
        out.push(buildFresh(ctx, item.plan, item.data, item.key));
        ctx.counters.fragmentInserted += 1;
      }
      continue;
    }
    out.push(buildFresh(ctx, child, data, null));
  }
  if (fragmentCounts && parentId != null) ctx.fragmentCounts.set(parentId, fragmentCounts);
  return out;
}

// ---------------------------------------------------------------------------
// diff emitters

function diffAttrs(ctx, oldNode, nodeId, oldAttrs, newAttrs) {
  const oldObj = oldAttrs || {};
  const names = new Set(Object.keys(oldObj));
  for (const name of Object.keys(newAttrs)) names.add(name);
  const sorted = Array.from(names).sort(codeUnitCompare);
  for (const name of sorted) {
    const hasOld = Object.prototype.hasOwnProperty.call(oldObj, name);
    const hasNew = Object.prototype.hasOwnProperty.call(newAttrs, name);
    if (hasNew) {
      const value = newAttrs[name];
      if (!hasOld) {
        ctx.ops.push({
          op: 'updateAttr', node: oldNode, nodeId, name, oldValue: null, value,
          added: true, removed: false,
        });
        ctx.counters.attrUpdates += 1;
      } else if (oldObj[name] !== value) {
        ctx.ops.push({
          op: 'updateAttr', node: oldNode, nodeId, name, oldValue: oldObj[name], value,
          added: false, removed: false,
        });
        ctx.counters.attrUpdates += 1;
      }
    } else if (hasOld) {
      ctx.ops.push({
        op: 'updateAttr', node: oldNode, nodeId, name, oldValue: oldObj[name], value: null,
        added: false, removed: true,
      });
      ctx.counters.attrUpdates += 1;
    }
  }
}

function diffClasses(ctx, oldNode, nodeId, oldClasses, newClasses) {
  const oldArr = oldClasses || [];
  const oldSet = new Set(oldArr);
  const newSet = new Set(newClasses);
  const added = newClasses.filter((c) => !oldSet.has(c));
  const removed = oldArr.filter((c) => !newSet.has(c));
  if (added.length || removed.length) {
    ctx.ops.push({
      op: 'updateClass', node: oldNode, nodeId, added, removed, classes: newClasses.slice(),
    });
    ctx.counters.classUpdates += 1;
  }
}

function diffStyle(ctx, oldNode, nodeId, oldStyle, newStyle) {
  const oldObj = oldStyle || {};
  const names = new Set(Object.keys(oldObj));
  for (const name of Object.keys(newStyle)) names.add(name);
  const sorted = Array.from(names).sort(codeUnitCompare);
  const changes = [];
  for (const name of sorted) {
    const hasOld = Object.prototype.hasOwnProperty.call(oldObj, name);
    const hasNew = Object.prototype.hasOwnProperty.call(newStyle, name);
    if (hasNew) {
      const value = newStyle[name];
      if (!hasOld) changes.push({ name, oldValue: null, value, added: true, removed: false });
      else if (oldObj[name] !== value) changes.push({ name, oldValue: oldObj[name], value, added: false, removed: false });
    } else if (hasOld) {
      changes.push({ name, oldValue: oldObj[name], value: null, added: false, removed: true });
    }
  }
  if (changes.length) {
    ctx.ops.push({
      op: 'updateStyle', node: oldNode, nodeId, changes, style: cloneStyle(newStyle),
    });
    ctx.counters.styleUpdates += changes.length;
  }
}

function removeOld(ctx, parentOld, parentId, oldNode) {
  ctx.ops.push({
    op: 'remove', parent: parentOld, parentId, node: oldNode, nodeId: oldIdOf(ctx, oldNode),
  });
  ctx.counters.removedNodes += countSubtree(oldNode);
}

function replaceWithFresh(ctx, parentOld, parentId, oldNode, plan, data, key) {
  const fresh = buildFresh(ctx, plan, data, key);
  ctx.counters.removedNodes += countSubtree(oldNode);
  ctx.ops.push({
    op: 'replaceNode',
    parent: parentOld,
    parentId,
    oldNode,
    oldNodeId: oldIdOf(ctx, oldNode),
    node: fresh,
    nodeId: fresh.id,
  });
  return fresh;
}

// ---------------------------------------------------------------------------
// node & children diffing

function diffNode(ctx, oldNode, plan, data, key) {
  if (plan.type === 'comment') {
    const text = String(plan.text || '');
    const id = oldIdOf(ctx, oldNode);
    const oldText = commentTextOf(oldNode);
    if (oldText !== text) {
      ctx.ops.push({ op: 'updateComment', node: oldNode, nodeId: id, oldText, text });
    }
    return makeCommentVNode(id, text, key);
  }
  if (plan.type === 'text') {
    const text = renderTextPlan(plan, resolverFor(data));
    const id = oldIdOf(ctx, oldNode);
    ctx.counters.reusedNodes += 1;
    const oldText = textValueOf(oldNode);
    if (oldText !== text) {
      ctx.ops.push({
        op: 'updateText', node: oldNode, nodeId: id, oldText, text,
      });
      ctx.counters.textUpdates += 1;
    }
    return { type: 'text', id, text, key: key == null ? null : key };
  }
  if (plan.type === 'element') {
    const id = oldIdOf(ctx, oldNode);
    ctx.counters.reusedNodes += 1;
    const resolve = resolverFor(data);
    const attrs = renderAttrMap(plan, resolve);
    const classes = renderClassList(plan.classParts, resolve);
    const style = renderStyle(plan.styleParts, resolve);
    diffAttrs(ctx, oldNode, id, attrsOf(oldNode), attrs);
    diffClasses(ctx, oldNode, id, classesOf(oldNode), classes);
    diffStyle(ctx, oldNode, id, styleOf(oldNode), style);
    const children = diffChildren(ctx, oldNode, id, childrenOf(oldNode), plan.children || [], data);
    return {
      type: 'element',
      id,
      tag: plan.tag,
      attrs,
      classes,
      style,
      children,
      key: key == null ? null : key,
    };
  }
  throw new Error(`planReconcile: unsupported plan node type "${plan.type}"`);
}

function diffChildren(ctx, parentOld, parentId, oldChildren, planChildren, data) {
  const entries = expandPlanChildren(planChildren, data);
  let hasFragment = false;
  for (const entry of entries) {
    if (entry.kind === 'fragment') {
      hasFragment = true;
      break;
    }
  }
  if (hasFragment) return diffAnchoredChildren(ctx, parentOld, parentId, oldChildren, entries, data);
  return diffFixedChildren(ctx, parentOld, parentId, oldChildren, entries, data);
}

function diffFixedChildren(ctx, parentOld, parentId, oldChildren, entries, data) {
  const out = [];
  const oldLen = oldChildren.length;
  const planLen = entries.length;
  for (let i = 0; i < planLen; i += 1) {
    const plan = entries[i].plan;
    if (i < oldLen) {
      const oldNode = oldChildren[i];
      if (compatPair(oldNode, plan)) {
        out.push(diffNode(ctx, oldNode, plan, data, null));
      } else {
        out.push(replaceWithFresh(ctx, parentOld, parentId, oldNode, plan, data, null));
      }
    } else {
      const fresh = buildFresh(ctx, plan, data, null);
      ctx.ops.push({
        op: 'insertBefore', parent: parentOld, parentId, node: fresh, nodeId: fresh.id, before: null,
      });
      out.push(fresh);
    }
  }
  for (let i = planLen; i < oldLen; i += 1) {
    removeOld(ctx, parentOld, parentId, oldChildren[i]);
  }
  return out;
}

function diffAnchoredChildren(ctx, parentOld, parentId, oldChildren, entries, data) {
  const oldLen = oldChildren.length;
  const fragmentEntries = [];
  for (const entry of entries) if (entry.kind === 'fragment') fragmentEntries.push(entry);
  const newCounts = fragmentEntries.map((entry) => entry.items.length);
  if (newCounts.length) ctx.fragmentCounts.set(parentId, newCounts);

  // Exact partition when the old tree carries fragment count metadata from a prior reconcile.
  if (ctx.oldFragmentCounts && Object.prototype.hasOwnProperty.call(ctx.oldFragmentCounts, parentId)) {
    const cand = ctx.oldFragmentCounts[parentId];
    let valid = Array.isArray(cand) && cand.length === fragmentEntries.length;
    let total = 0;
    if (valid) {
      for (const count of cand) {
        if (!Number.isInteger(count) || count < 0) {
          valid = false;
          break;
        }
        total += count;
      }
    }
    const fixedCount = entries.length - fragmentEntries.length;
    if (valid && total + fixedCount === oldLen) {
      let idx = 0;
      let fragIdx = 0;
      for (const entry of entries) {
        if (entry.kind === 'fragment') {
          idx += cand[fragIdx];
          fragIdx += 1;
        } else {
          if (idx >= oldLen || !compatFixedNode(oldChildren[idx], entry.plan, data)) {
            valid = false;
            break;
          }
          idx += 1;
        }
      }
    } else {
      valid = false;
    }
    if (valid) {
      const out = [];
      let idx = 0;
      let fragIdx = 0;
      for (const entry of entries) {
        if (entry.kind === 'fixed') {
          const oldNode = oldChildren[idx];
          idx += 1;
          if (compatPair(oldNode, entry.plan)) out.push(diffNode(ctx, oldNode, entry.plan, data, null));
          else out.push(replaceWithFresh(ctx, parentOld, parentId, oldNode, entry.plan, data, null));
          continue;
        }
        const count = cand[fragIdx];
        fragIdx += 1;
        const regionOld = oldChildren.slice(idx, idx + count);
        const afterRef = idx + count < oldLen ? oldChildren[idx + count] : null;
        idx += count;
        const newNodes = diffFragmentEntry(ctx, parentOld, parentId, regionOld, entry.items, afterRef);
        for (const node of newNodes) out.push(node);
      }
      return out;
    }
  }

  const fixedList = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    if (entries[idx].kind === 'fixed') fixedList.push({ entryIndex: idx, plan: entries[idx].plan });
  }
  const matches = alignFixedEntries(fixedList, oldChildren, data);
  const regions = new Map();
  for (let idx = 0; idx < entries.length; idx += 1) {
    if (entries[idx].kind !== 'fragment') continue;
    let start = 0;
    let end = oldLen - 1;
    for (const f of fixedList) {
      if (!matches.has(f.entryIndex)) continue;
      const oldIdx = matches.get(f.entryIndex);
      if (f.entryIndex < idx) start = Math.max(start, oldIdx + 1);
      else if (f.entryIndex > idx) end = Math.min(end, oldIdx - 1);
    }
    regions.set(idx, { start, end });
  }

  const out = [];
  let cursor = 0;
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    if (entry.kind === 'fixed') {
      if (matches.has(idx)) {
        const j = matches.get(idx);
        if (j < cursor) {
          // Defensive: anchor already consumed; treat as insertion.
          const fresh = buildFresh(ctx, entry.plan, data, null);
          ctx.ops.push({
            op: 'insertBefore', parent: parentOld, parentId, node: fresh, nodeId: fresh.id,
            before: cursor < oldLen ? oldChildren[cursor] : null,
          });
          out.push(fresh);
          continue;
        }
        for (let k = cursor; k < j; k += 1) removeOld(ctx, parentOld, parentId, oldChildren[k]);
        const oldNode = oldChildren[j];
        if (compatPair(oldNode, entry.plan)) {
          out.push(diffNode(ctx, oldNode, entry.plan, data, null));
        } else {
          out.push(replaceWithFresh(ctx, parentOld, parentId, oldNode, entry.plan, data, null));
        }
        cursor = j + 1;
      } else {
        const fresh = buildFresh(ctx, entry.plan, data, null);
        ctx.ops.push({
          op: 'insertBefore', parent: parentOld, parentId, node: fresh, nodeId: fresh.id,
          before: cursor < oldLen ? oldChildren[cursor] : null,
        });
        out.push(fresh);
      }
      continue;
    }

    const region = regions.get(idx);
    let rs = Math.max(region.start, cursor);
    let re = region.end;
    let regionOld = [];
    let afterRef = null;
    if (re >= rs) {
      regionOld = oldChildren.slice(rs, re + 1);
      afterRef = re + 1 < oldLen ? oldChildren[re + 1] : null;
      cursor = re + 1;
    } else {
      afterRef = cursor < oldLen ? oldChildren[cursor] : null;
    }
    const newNodes = diffFragmentEntry(ctx, parentOld, parentId, regionOld, entry.items, afterRef);
    for (const node of newNodes) out.push(node);
  }

  for (let k = cursor; k < oldLen; k += 1) removeOld(ctx, parentOld, parentId, oldChildren[k]);
  return out;
}

function diffFragmentEntry(ctx, parentOld, parentId, regionOld, items, afterRef) {
  const oldEntries = [];
  const seenKeys = new Map();
  const usedOldKeys = new Set();
  for (let i = 0; i < regionOld.length; i += 1) {
    const node = regionOld[i];
    const base = oldBaseKey(node, i);
    const n = seenKeys.get(base) || 0;
    seenKeys.set(base, n + 1);
    let key = n === 0 ? base : `${base}\u0000${n + 1}`;
    if (usedOldKeys.has(key)) {
      let suffix = n + 2;
      key = `${base}\u0000${suffix}`;
      while (usedOldKeys.has(key)) {
        suffix += 1;
        key = `${base}\u0000${suffix}`;
      }
    }
    usedOldKeys.add(key);
    oldEntries.push({ key, node, consumed: false });
  }
  const byKey = new Map();
  for (const oe of oldEntries) {
    if (!byKey.has(oe.key)) byKey.set(oe.key, oe);
  }

  const pairs = items.map((it) => {
    const oe = byKey.get(it.key);
    let oldNode = null;
    if (oe && !oe.consumed && compatPair(oe.node, it.plan)) {
      oe.consumed = true;
      oldNode = oe.node;
    }
    return { it, oldNode };
  });

  for (const oe of oldEntries) {
    if (oe.consumed) continue;
    ctx.ops.push({
      op: 'remove', parent: parentOld, parentId, node: oe.node, nodeId: oldIdOf(ctx, oe.node),
    });
    ctx.counters.removedNodes += countSubtree(oe.node);
    ctx.counters.fragmentRemoved += 1;
  }

  const resolved = pairs.map(({ it, oldNode }) => {
    if (oldNode) {
      const node = diffNode(ctx, oldNode, it.plan, it.data, it.key);
      return { oldNode, node, domRef: oldNode };
    }
    const node = buildFresh(ctx, it.plan, it.data, it.key);
    ctx.counters.fragmentInserted += 1;
    return { oldNode: null, node, domRef: node };
  });

  // Structural pass: keep the longest increasing subsequence of surviving old rows
  // in place, then move/insert the rest right-to-left before the following new row.
  const survivingOld = [];
  const rankOfOld = new Map();
  for (const oe of oldEntries) {
    if (!oe.consumed) continue;
    rankOfOld.set(oe.node, survivingOld.length);
    survivingOld.push(oe.node);
  }
  const spanIndices = [];
  const spanRanks = [];
  for (let i = 0; i < resolved.length; i += 1) {
    const r = resolved[i];
    if (!r.oldNode) continue;
    spanIndices.push(i);
    spanRanks.push(rankOfOld.get(r.oldNode));
  }
  const lisLocal = longestIncreasingSubsequenceIndices(spanRanks);
  const keepIndices = new Set();
  for (const localIdx of lisLocal) keepIndices.add(spanIndices[localIdx]);

  let anchor = afterRef || null;
  const beforeRefOf = (a) => (a === null ? null : a);
  for (let i = resolved.length - 1; i >= 0; i -= 1) {
    const r = resolved[i];
    if (r.oldNode) {
      if (keepIndices.has(i)) {
        anchor = r.domRef;
        continue;
      }
      ctx.ops.push({
        op: 'moveBefore',
        parent: parentOld,
        parentId,
        node: r.oldNode,
        nodeId: oldIdOf(ctx, r.oldNode),
        before: beforeRefOf(anchor),
      });
      ctx.counters.movedNodes += 1;
    } else {
      ctx.ops.push({
        op: 'insertBefore',
        parent: parentOld,
        parentId,
        node: r.node,
        nodeId: r.node.id,
        before: beforeRefOf(anchor),
      });
    }
    anchor = r.domRef;
  }

  return resolved.map((r) => r.node);
}

// ---------------------------------------------------------------------------
// public planner

function fullReplaceResult(parsed, reason) {
  return {
    fullReplace: true,
    reason,
    ops: [{ op: 'fullReplace', reason }],
    counters: zeroCounters(),
    tree: null,
    templateKey: parsed.templateKey,
    shapeKey: parsed.componentShapeKey,
    tagShapeKey: parsed.tagShapeKey,
  };
}

function normalizeOldRoot(oldTree) {
  if (oldTree == null) return null;
  if (Array.isArray(oldTree)) {
    return { type: 'root', id: 'root', tag: '#root', children: oldTree };
  }
  if (typeof oldTree === 'object') {
    if (oldTree.type === 'root' || rawTagName(oldTree) === '#root') {
      if (!Array.isArray(oldTree.children)) throw new TypeError('planReconcile: root oldTree must have a children array');
      return oldTree;
    }
    if (isElementNode(oldTree) || isTextNode(oldTree) || isCommentNode(oldTree)) {
      return { type: 'root', id: 'root', tag: '#root', children: [oldTree] };
    }
  }
  throw new TypeError('planReconcile: oldTree must be null, an array, a root node, or a node');
}

const MAX_TREE_DEPTH = 1000;

function inspectOldTree(oldRoot) {
  const seen = new Set();
  let aliased = false;
  const stack = [];
  if (Array.isArray(oldRoot.children)) {
    for (let i = oldRoot.children.length - 1; i >= 0; i -= 1) stack.push([oldRoot.children[i], 1]);
  }
  while (stack.length) {
    const [node, depth] = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (seen.has(node)) {
      aliased = true;
      continue;
    }
    seen.add(node);
    if (depth > MAX_TREE_DEPTH) return { stackExceeded: true, aliased };
    const kids = childrenOf(node);
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push([kids[i], depth + 1]);
  }
  return { stackExceeded: false, aliased };
}

function planTreeDepth(root) {
  let maxDepth = 0;
  const stack = [];
  if (Array.isArray(root.children)) {
    for (let i = root.children.length - 1; i >= 0; i -= 1) stack.push([root.children[i], 1]);
  }
  if (root.fragments) {
    for (const expr of Object.keys(root.fragments)) {
      const spec = root.fragments[expr];
      if (spec && spec.itemRoot) stack.push([spec.itemRoot, 1]);
    }
  }
  while (stack.length) {
    const [node, depth] = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (depth > maxDepth) maxDepth = depth;
    if (maxDepth > MAX_TREE_DEPTH) return maxDepth;
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push([node.children[i], depth + 1]);
    }
    if (node.type === 'element' && node.itemRoot) stack.push([node.itemRoot, depth + 1]);
  }
  return maxDepth;
}

// planReconcile(oldTree, template, slotData, options?) -> {
//   fullReplace, reason, ops, counters, tree, templateKey, shapeKey, tagShapeKey
// }
// - oldTree: null (first mount), a root { type:'root', children }, an array of children,
//   or a single node. Returned virtual nodes are fresh immutable snapshots whose stable
//   identity is `node.id`; ops carry `node`/`parent`/`before` references to old nodes so
//   an adapter patches real UINode instances in place.
// - template: parsed template or raw input accepted by parseTemplate.
// - slotData: object keyed by exact expression, nested object for dotted paths, Map, or
//   positional array indexed by template placeholder order. Fragment expressions must
//   resolve to arrays.
// - options.allowIneligible bypasses the default fast-eligibility fallback.
// - op kinds: reuse / updateText / updateAttr / updateClass / updateStyle / insertBefore /
//   remove / moveBefore / replaceNode / fullReplace. A no-change reconcile emits a single
//   reuse op; otherwise only actual mutations are emitted (keyed reorder uses minimal
//   moves via LIS).
// - counters: reusedNodes/createdNodes/removedNodes/movedNodes (all virtual element+text
//   nodes, excluding the synthetic root), textUpdates/attrUpdates (per attribute)/ 
//   classUpdates (per node)/styleUpdates (per declaration), fragmentInserted/fragmentRemoved
//   (list items inserted/removed, including items created during a fresh mount).
// - tree.fragmentCounts records per-parent fragment item counts (keyed by parent id) so
//   adjacent fragment slots can be re-partitioned exactly on the next reconcile.
// - different shape/template-key or ineligible templates return
//   { fullReplace: true, reason, ops: [{ op:'fullReplace', reason }], counters: zero, tree: null }.
// Comment-bearing templates default to fastEligible=false ('comment-nodes') so DOM
// bridges fall back to the host HTML5 parser rather than dropping comments. Callers
// using planReconcile as a pure virtual-tree planner can pass preserveComments:true
// to parseTemplate plus options.allowIneligible:true to diff/reuse comment vnodes.
export function planReconcile(oldTree, template, slotData, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const parsed = template && template.isParsedTemplate === true ? template : parseTemplate(template);
  if (!parsed.fastEligible && opts.allowIneligible !== true) {
    return fullReplaceResult(parsed, `ineligible-template:${parsed.ineligibleReason}`);
  }

  if (planTreeDepth(parsed.root) > MAX_TREE_DEPTH) {
    return fullReplaceResult(parsed, `shape-mismatch:max-depth>${MAX_TREE_DEPTH}`);
  }

  const oldRoot = normalizeOldRoot(oldTree);

  if (oldRoot) {
    const inspection = inspectOldTree(oldRoot);
    if (inspection.stackExceeded) {
      return fullReplaceResult(parsed, `shape-mismatch:max-depth>${MAX_TREE_DEPTH}`);
    }
    if (inspection.aliased) {
      return fullReplaceResult(parsed, 'shape-mismatch:aliased-old-tree');
    }
  }

  if (oldRoot) {
    const hasShapeMeta = typeof oldRoot.shapeKey === 'string' && oldRoot.shapeKey !== '';
    if (hasShapeMeta) {
      if (oldRoot.shapeKey !== parsed.componentShapeKey) {
        return fullReplaceResult(parsed, `shape-mismatch:${oldRoot.shapeKey}!=${parsed.componentShapeKey}`);
      }
      if (typeof oldRoot.tagShapeKey === 'string' && oldRoot.tagShapeKey && oldRoot.tagShapeKey !== parsed.tagShapeKey) {
        return fullReplaceResult(parsed, `shape-mismatch:${oldRoot.tagShapeKey}!=${parsed.tagShapeKey}`);
      }
    }
    if (typeof oldRoot.templateKey === 'string' && oldRoot.templateKey !== '' && oldRoot.templateKey !== parsed.templateKey) {
      return fullReplaceResult(parsed, `template-key-mismatch:${oldRoot.templateKey}!=${parsed.templateKey}`);
    }
    if (!hasShapeMeta) {
      if (!structuralChildrenCompatible(oldRoot.children || [], parsed.root.children || [])) {
        return fullReplaceResult(parsed, 'shape-mismatch:structural');
      }
    }
  }

  const ctx = {
    parsed,
    ops: [],
    counters: zeroCounters(),
    usedIds: new Set(),
    freshCounter: 1,
    oldIdMap: new WeakMap(),
    oldFragmentCounts: oldRoot && oldRoot.fragmentCounts && typeof oldRoot.fragmentCounts === 'object'
      ? oldRoot.fragmentCounts
      : null,
    fragmentCounts: new Map(),
  };
  collectOldIds(oldRoot, ctx);

  const oldChildren = oldRoot ? oldRoot.children || [] : [];
  const parentOld = oldRoot || null;
  const newChildren = diffChildren(ctx, parentOld, 'root', oldChildren, parsed.root.children || [], slotData);

  const fragmentCounts = {};
  for (const id of Array.from(ctx.fragmentCounts.keys()).sort(codeUnitCompare)) {
    fragmentCounts[id] = ctx.fragmentCounts.get(id).slice();
  }

  const tree = {
    type: 'root',
    id: 'root',
    tag: '#root',
    children: newChildren,
    fragmentCounts,
    templateKey: parsed.templateKey,
    templateSourceId: parsed.templateSourceId,
    shapeKey: parsed.componentShapeKey,
    componentShapeKey: parsed.componentShapeKey,
    componentShapeSignature: parsed.componentShapeSignature,
    tagShapeKey: parsed.tagShapeKey,
    tagShapeSignature: parsed.tagShapeSignature,
  };

  if (ctx.ops.length === 0) {
    ctx.ops.push({ op: 'reuse', node: tree, nodeId: 'root' });
  }

  return {
    fullReplace: false,
    reason: null,
    ops: ctx.ops,
    counters: ctx.counters,
    tree,
    templateKey: parsed.templateKey,
    shapeKey: parsed.componentShapeKey,
    tagShapeKey: parsed.tagShapeKey,
  };
}

// Indices of a deterministic longest strictly increasing subsequence.
function longestIncreasingSubsequenceIndices(seq) {
  const n = seq.length;
  const keep = new Set();
  if (n === 0) return keep;
  const tails = [];
  const prev = new Array(n).fill(-1);
  for (let i = 0; i < n; i += 1) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]] < seq[i]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  let k = tails[tails.length - 1];
  while (k !== -1) {
    keep.add(k);
    k = prev[k];
  }
  return keep;
}

// ---------------------------------------------------------------------------
// same-frame write coalescing

function isBarrierEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'barrier' || entry.kind === 'barrier' || entry.isBarrier === true) return true;
  if (typeof entry.barrier === 'string' && entry.container === undefined && entry.html === undefined
    && entry.write === undefined && entry.payload === undefined && entry.value === undefined) return true;
  return false;
}

function containerKeyOf(entry) {
  if (entry.container !== undefined) return entry.container;
  if (entry.target !== undefined) return entry.target;
  if (entry.host !== undefined) return entry.host;
  return ROOT_KEY;
}

function barrierReasonOf(entry) {
  if (typeof entry.reason === 'string' && entry.reason) return entry.reason;
  if (typeof entry.barrier === 'string' && entry.barrier) return entry.barrier;
  if (typeof entry.kind === 'string' && entry.kind && entry.kind !== 'barrier') return entry.kind;
  return 'barrier';
}

// coalesceWrites(queuedWrites) coalesces same-frame writes per container while keeping
// the last state; barrier markers (type:'barrier' | kind:'barrier' | isBarrier:true |
// { barrier:'reason' } without a payload) flush the current batch and are retained in
// `barriers` (with afterBatch) and as the next batch's `barrierBefore`. Returns
// { batches:[{ index, barrierBefore, writes, droppedWrites }], barriers, stats, dropped }.
// A batch never spans a barrier; retained writes are ordered by their last occurrence.
export function coalesceWrites(queuedWrites) {
  if (!Array.isArray(queuedWrites)) throw new TypeError('coalesceWrites: expected an array of queued writes/barriers');
  const batches = [];
  const barriers = [];
  const dropped = [];
  let current = null;
  let pendingBarrier = null;
  let seq = 0;
  let writeCount = 0;
  let barrierCount = 0;

  const openBatch = () => {
    if (!current) {
      current = { byKey: new Map(), seq: 0, dropped: 0, barrierBefore: pendingBarrier };
      pendingBarrier = null;
    }
  };
  const flushBatch = () => {
    if (!current || current.byKey.size === 0) {
      current = null;
      return;
    }
    const entries = Array.from(current.byKey.values()).sort((a, b) => a.seq - b.seq);
    batches.push({
      index: batches.length,
      barrierBefore: current.barrierBefore,
      writes: entries.map((x) => x.write),
      droppedWrites: current.dropped,
    });
    current = null;
  };

  for (let i = 0; i < queuedWrites.length; i += 1) {
    const entry = queuedWrites[i];
    if (isBarrierEntry(entry)) {
      flushBatch();
      const marker = {
        index: barriers.length,
        inputIndex: i,
        reason: barrierReasonOf(entry),
        afterBatch: batches.length,
      };
      barriers.push(marker);
      barrierCount += 1;
      pendingBarrier = marker;
      continue;
    }
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`coalesceWrites: entry[${i}] must be an object`);
    }
    openBatch();
    writeCount += 1;
    seq += 1;
    const key = containerKeyOf(entry);
    const existing = current.byKey.get(key);
    if (existing) {
      dropped.push(existing.write);
      existing.write = entry;
      existing.seq = seq;
      current.dropped += 1;
    }
    current.byKey.set(key, existing || { write: entry, seq });
  }
  flushBatch();

  const retainedWrites = batches.reduce((sum, b) => sum + b.writes.length, 0);
  return {
    batches,
    barriers,
    stats: {
      inputCount: queuedWrites.length,
      writeCount,
      retainedWrites,
      droppedWrites: writeCount - retainedWrites,
      barrierCount,
      batchCount: batches.length,
    },
    dropped,
  };
}
