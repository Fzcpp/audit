// Faithful commit of classifyFragmentUpdate decisions onto our virtual DOM (virtual-dom.mjs).
// - patch-slots: applies ONLY decision.slotUpdates onto DOM nodes located by extractFragmentSkeleton(newHtml) slot paths.
// - keyed-reconcile: applies decision.ops (planReconcile output) structurally using object identity of oldTree nodes.
// Neither path ever reads reference DOM or falls back to innerHTML on its own.

import { extractFragmentSkeleton } from '../../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { parseHtml } from '../../../src/reconcile/skeleton.mjs';
import {
  createElement,
  createTextNode,
  appendChild,
  applyNativeWriteToDom,
} from './virtual-dom.mjs';

function nodeAtPath(root, path) {
  if (!path || path === '/') return root;
  const parts = path.split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    const m = /^([^[\]]+)(?:\[(\d+)\])?$/.exec(part);
    if (!m) return null;
    const tag = m[1].toLowerCase();
    const index = m[2] !== undefined ? Number(m[2]) : 0;
    let seen = 0;
    let next = null;
    for (const child of cur.children || []) {
      const ctag = child.type === 'text' ? '#text' : child.tag;
      if (ctag === tag) {
        if (seen === index) { next = child; break; }
        seen += 1;
      }
    }
    if (!next) return null;
    cur = next;
  }
  return cur;
}

function normalizeStyleKey(prop) {
  return String(prop).replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

export function materializePlanNode(planNode) {
  if (!planNode || typeof planNode !== 'object') return createTextNode('');
  if (planNode.type === 'text') return createTextNode(planNode.text || '');
  if (planNode.type !== 'element') return createElement('div');
  const attrs = {};
  if (planNode.attrs && typeof planNode.attrs === 'object') {
    for (const k of Object.keys(planNode.attrs)) attrs[k] = String(planNode.attrs[k]);
  }
  if (Array.isArray(planNode.classes) && planNode.classes.length > 0) {
    attrs.class = planNode.classes.join(' ');
  }
  if (planNode.style && typeof planNode.style === 'object' && Object.keys(planNode.style).length > 0) {
    attrs.style = Object.keys(planNode.style)
      .map((k) => `${normalizeStyleKey(k)}: ${planNode.style[k]}`)
      .join('; ');
  }
  const el = createElement(planNode.tag || 'div', attrs);
  for (const child of planNode.children || []) {
    appendChild(el, materializePlanNode(child));
  }
  return el;
}

function applySlotUpdateToNode(node, update, hooks) {
  if (hooks && typeof hooks.beforeSlotUpdate === 'function') {
    hooks.beforeSlotUpdate(node, update);
  }
  if (update.kind === 'text') {
    node.text = update.value == null ? '' : String(update.value);
  } else if (update.kind === 'attr' && update.attrName) {
    applyNativeWriteToDom(node, { kind: 'attr', attrName: update.attrName, value: update.value });
  } else if (update.kind === 'class') {
    applyNativeWriteToDom(node, { kind: 'class', className: update.value });
  } else if (update.kind === 'style') {
    const prop = update.prop || update.attrName || update.name;
    applyNativeWriteToDom(node, { kind: 'style', prop, value: update.value });
  } else {
    throw new Error(`unsupported slotUpdate kind '${update.kind}' for slotIndex ${update.slotIndex}`);
  }
}

export function commitReconcileDecisionToDom(host, decision, write, hooks = {}) {
  if (!decision || typeof decision !== 'object') throw new Error('decision is required');
  if (decision.action === 'noop') return { applied: false, noop: true };

  if (decision.action === 'patch-slots') {
    const info = extractFragmentSkeleton(decision.newHtml);
    const updates = Array.isArray(decision.slotUpdates) ? decision.slotUpdates : [];
    for (const update of updates) {
      const slotInfo = info.slots[update.slotIndex];
      const targetPath = slotInfo && slotInfo.path ? slotInfo.path : update.path;
      let node = nodeAtPath(host, targetPath);
      // Text node target: if path resolution points to an element (fallback), find its first text child.
      if (node && update.kind === 'text' && node.type !== 'text') {
        node = (node.children || []).find((c) => c.type === 'text') || node;
      }
      if (!node) {
        throw new Error(`patch-slots target node not found at path ${targetPath} (slotIndex ${update.slotIndex})`);
      }
      applySlotUpdateToNode(node, update, hooks);
    }
    return { applied: true, domUpdated: true, action: 'patch-slots', count: updates.length };
  }

  if (decision.action === 'keyed-reconcile') {
    if (!Array.isArray(decision.ops)) throw new Error('keyed-reconcile decision has no ops array');
    const childrenPlan = decision.childrenPlan || {};
    const hasBaseHtml = typeof decision.baseHtml === 'string' && decision.baseHtml.length > 0;

    // If there is no tracked oldHtml baseline (e.g. after an L3 native write whose structure is external),
    // mount the fresh planReconcile tree directly into host (decision.tree is computed by planReconcile, never copied from reference).
    if (!hasBaseHtml && decision.tree) {
      for (const child of host.children) child.parent = null;
      host.children.length = 0;
      const newTreeChildren = (decision.tree && decision.tree.children) || [];
      for (const nodePlan of newTreeChildren) {
        appendChild(host, materializePlanNode(nodePlan));
      }
      return { applied: true, domUpdated: true, action: 'keyed-reconcile', mountedFresh: true, count: newTreeChildren.length };
    }

    // Bind every node in oldTree (plan objects referenced by ops) to real DOM nodes currently under host.
    // Use parseHtml(decision.baseHtml) as the canonical plan-reference tree when available so op.node / op.before refs match identity.
    const planOldRoot = childrenPlan.oldTree && Array.isArray(childrenPlan.oldTree.children)
      ? childrenPlan.oldTree
      : { type: 'root', id: 'root', tag: '#root', children: hasBaseHtml ? parseHtml(decision.baseHtml).children : [] };

    const domByOldRef = new Map();
    const domByNodeId = new Map();

    const pairChildren = (planKids, domKids) => {
      const used = new Set();
      for (const pk of planKids) {
        let matched = null;
        if (pk && pk.attrs && pk.attrs['data-id'] !== undefined) {
          for (const dk of domKids) {
            if (!used.has(dk) && dk.attrs && dk.attrs['data-id'] === pk.attrs['data-id']) { matched = dk; break; }
          }
        }
        if (!matched) {
          for (const dk of domKids) {
            if (used.has(dk)) continue;
            const typeMatches = (pk.type === 'text' && dk.type === 'text') || (pk.type === 'element' && dk.type === 'element');
            if (typeMatches) { matched = dk; break; }
          }
        }
        if (matched) {
          used.add(matched);
          bindOne(pk, matched);
        }
      }
    };

    const bindOne = (planNode, domNode) => {
      domByOldRef.set(planNode, domNode);
      if (planNode.id !== undefined && planNode.id !== null) domByNodeId.set(planNode.id, domNode);
      pairChildren(planNode.children || [], domNode.children || []);
    };

    pairChildren((planOldRoot && planOldRoot.children) || [], (host && host.children) || []);

    const resolveDomNode = (ref, id, parentDom) => {
      if (ref && domByOldRef.has(ref)) return domByOldRef.get(ref);
      if (id !== undefined && domByNodeId.has(id)) return domByNodeId.get(id);
      if (ref && ref.attrs && ref.attrs['data-id'] !== undefined) {
        const searchByDataId = (n) => {
          if (n.attrs && n.attrs['data-id'] === ref.attrs['data-id']) return n;
          for (const c of n.children || []) {
            const f = searchByDataId(c);
            if (f) return f;
          }
          return null;
        };
        const found = searchByDataId(parentDom || host);
        if (found) return found;
      }
      return null;
    };

    domByOldRef.set(planOldRoot, host);
    const resolveParentDom = (op) => {
      if (op.parent && domByOldRef.has(op.parent)) return domByOldRef.get(op.parent);
      if (op.parentId === 'root' || !op.parent || op.parent.type === 'root' || op.parentId === null) return host;
      if (op.parentId !== undefined && domByNodeId.has(op.parentId)) return domByNodeId.get(op.parentId);
      return host;
    };

    for (const op of decision.ops) {
      const kind = op.op || op.type;
      if (kind === 'reuse') continue;
      if (kind === 'fullReplace') {
        throw new Error(`keyed-reconcile emitted unexpected fullReplace op: ${op.reason || 'unknown'}`);
      }
      if (kind === 'updateText') {
        const target = resolveDomNode(op.node, op.nodeId, resolveParentDom(op));
        if (!target) throw new Error(`updateText target not found nodeId=${op.nodeId}`);
        target.text = op.text;
      } else if (kind === 'updateAttr') {
        const target = resolveDomNode(op.node, op.nodeId, resolveParentDom(op));
        if (!target) throw new Error(`updateAttr target not found nodeId=${op.nodeId}`);
        applyNativeWriteToDom(target, { kind: 'attr', attrName: op.name, value: op.removed ? null : op.value });
      } else if (kind === 'updateClass') {
        const target = resolveDomNode(op.node, op.nodeId, resolveParentDom(op));
        if (!target) throw new Error(`updateClass target not found nodeId=${op.nodeId}`);
        applyNativeWriteToDom(target, { kind: 'class', className: (op.classes || []).join(' ') });
      } else if (kind === 'updateStyle') {
        const target = resolveDomNode(op.node, op.nodeId, resolveParentDom(op));
        if (!target) throw new Error(`updateStyle target not found nodeId=${op.nodeId}`);
        target.style = {};
        for (const k of Object.keys(op.style || {})) {
          applyNativeWriteToDom(target, { kind: 'style', prop: k, value: op.style[k] });
        }
      } else if (kind === 'remove') {
        const parentDom = resolveParentDom(op);
        const target = resolveDomNode(op.node, op.nodeId, parentDom);
        if (!target || !parentDom) throw new Error(`remove target not found nodeId=${op.nodeId}`);
        const idx = parentDom.children.indexOf(target);
        if (idx === -1) throw new Error(`remove target not child of parent nodeId=${op.nodeId}`);
        parentDom.children.splice(idx, 1);
        target.parent = null;
      } else if (kind === 'insertBefore' || kind === 'moveBefore') {
        const parentDom = resolveParentDom(op);
        if (!parentDom) throw new Error(`${kind} parent not found`);
        let nodeDom;
        if (kind === 'moveBefore') {
          nodeDom = resolveDomNode(op.node, op.nodeId, parentDom);
          if (!nodeDom) throw new Error(`moveBefore node not found nodeId=${op.nodeId}`);
          if (nodeDom.parent) {
            const curIdx = nodeDom.parent.children.indexOf(nodeDom);
            if (curIdx !== -1) nodeDom.parent.children.splice(curIdx, 1);
            nodeDom.parent = null;
          }
        } else {
          nodeDom = materializePlanNode(op.node);
          if (op.nodeId !== undefined && op.nodeId !== null) domByNodeId.set(op.nodeId, nodeDom);
          if (op.node) domByOldRef.set(op.node, nodeDom);
        }
        let insertAt = parentDom.children.length;
        if (op.before != null) {
          const anchorDom = (typeof op.before === 'object' ? domByOldRef.get(op.before) : null) || domByNodeId.get(typeof op.before === 'object' ? op.before.id : op.before);
          if (!anchorDom) throw new Error('insertBefore/moveBefore anchor not found');
          insertAt = parentDom.children.indexOf(anchorDom);
          if (insertAt < 0) throw new Error('anchor not a child of parentDom');
        }
        parentDom.children.splice(insertAt, 0, nodeDom);
        nodeDom.parent = parentDom;
      } else if (kind === 'replaceNode') {
        const parentDom = resolveParentDom(op);
        const oldDom = resolveDomNode(op.oldNode, op.oldNodeId, parentDom);
        if (!parentDom || !oldDom) throw new Error('replaceNode target not found');
        const idx = parentDom.children.indexOf(oldDom);
        if (idx < 0) throw new Error('replaceNode oldDom not in parent');
        const freshDom = materializePlanNode(op.node);
        freshDom.parent = parentDom;
        parentDom.children[idx] = freshDom;
        if (op.nodeId !== undefined && op.nodeId !== null) domByNodeId.set(op.nodeId, freshDom);
      } else {
        throw new Error(`unexpected reconcile op '${kind}'`);
      }
    }
    return { applied: true, domUpdated: true, action: 'keyed-reconcile', opCount: decision.ops.length };
  }

  throw new Error(`unsupported reconcile decision action '${decision.action}'`);
}

