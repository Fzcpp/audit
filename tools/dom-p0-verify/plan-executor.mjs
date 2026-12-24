// Platform-neutral operation plan interpreter.
// Runs the exact same JSON plan steps against:
//   1. Native Chromium DOM backend (inside page.evaluate)
//   2. Bridge pure-JS host backend (pure-js-bridge-core)
//   3. Bridge DOM-backed host adapter backend (bridge-over-dom-adapter)
//
// The interpreter owns trace recording, relative node paths, action execution inside
// listeners (preventDefault / stopPropagation / removeListener / dispatch / DOM write),
// microtask checkpoints for MutationObserver batching, and final snapshot collection.
// Backends only supply primitive DOM/bridge operations — they do NOT record traces.

import {
  serializeNodeOuter,
  serializeNodeInner,
  nodeTextContent,
  attributesSnapshot,
  datasetSnapshot,
  canonicalizeOuterHtml,
} from './serializer.mjs';

export function makeNodePathResolver(rootHandle, getParent, isText, tagNameOf, childNodesOf) {
  return function relativePath(node, fallbackLabel) {
    if (!node) return 'null';
    if (node === rootHandle) return '$root';
    const chain = [];
    let cur = node;
    let guard = 0;
    while (cur && cur !== rootHandle && guard++ < 200) {
      const p = getParent(cur);
      if (!p) break;
      const siblings = childNodesOf(p) || [];
      const idx = Array.from(siblings).indexOf(cur);
      const seg = isText(cur) ? `t${idx < 0 ? 0 : idx}` : `${String(tagNameOf(cur)).toLowerCase()}${idx < 0 ? 0 : idx}`;
      chain.push(seg);
      cur = p;
    }
    if (cur !== rootHandle) return fallbackLabel ? `?${fallbackLabel}` : '?detached';
    return '$root/' + chain.reverse().join('/');
  };
}

function makeStepResultSafe(value) {
  if (value === undefined) return null;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(makeStepResultSafe);
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      const v = makeStepResultSafe(value[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return String(value);
}

function describeError(err) {
  return {
    name: err && err.name ? String(err.name) : 'Error',
    message: err && err.message ? String(err.message).slice(0, 180) : String(err).slice(0, 180),
    stack: err && err.stack ? String(err.stack).split('\n').slice(0, 5).join(' | ') : undefined,
  };
}

export async function executePlanOnBackend(plan, backend) {
  const ctx = backend.createContext(plan);

  const recordEvent = (entry) => {
    ctx.events.push(entry);
  };

  const logListener = (node, type, label, ev, extra = {}) => {
    const target = ev.target || node;
    const currentTarget = ev.currentTarget || node;
    const entry = {
      label: String(label),
      type: String(ev.type || type),
      targetPath: ctx.pathOf(target),
      currentTargetPath: ctx.pathOf(currentTarget),
      eventPhase: typeof ev.eventPhase === 'number' ? ev.eventPhase : -1,
      bubbles: ev.bubbles !== undefined ? !!ev.bubbles : true,
      cancelable: ev.cancelable !== undefined ? !!ev.cancelable : true,
      defaultPrevented: !!ev.defaultPrevented,
      cancelBubble: typeof ev.cancelBubble === 'boolean' ? ev.cancelBubble : undefined,
      checked: extra.checked !== undefined ? extra.checked : ctx.readCheckedIfInput(currentTarget),
      note: extra.note,
    };
    if (entry.cancelBubble === undefined) delete entry.cancelBubble;
    if (entry.checked === undefined || entry.checked === null) delete entry.checked;
    if (entry.note === undefined) delete entry.note;
    recordEvent(entry);
  };

  const runAction = async (node, action) => {
    const act = action || {};
    switch (act.kind) {
      case 'preventDefault':
        node.ev.preventDefault();
        break;
      case 'stopPropagation':
        node.ev.stopPropagation();
        break;
      case 'stopImmediatePropagation':
        node.ev.stopImmediatePropagation();
        break;
      case 'setCancelBubble':
        node.ev.cancelBubble = !!act.value;
        break;
      case 'logCustom':
        ctx.events.push({
          label: act.label || 'custom',
          type: 'custom-note',
          targetPath: node.relTarget,
          currentTargetPath: node.relCurrent,
          eventPhase: node.ev.eventPhase || 0,
          defaultPrevented: !!node.ev.defaultPrevented,
          cancelable: !!node.ev.cancelable,
          bubbles: true,
          note: act.value !== undefined ? String(act.value) : undefined,
        });
        break;
      case 'removeListener': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        const fnId = act.handlerFnId || node.fnId;
        const fn = lookupRegisteredFn(ctx, fnId);
        backend.removeListener(ctx, t, act.type || node.type, fn, act.options || {}, fnId);
        break;
      }
      case 'addListener': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        installListener(ctx, t, {
          type: act.type || node.type,
          fnId: act.handlerFnId || ('dyn-' + String(act.label || node.fnId)),
          label: act.label || ('dyn:' + String(act.handlerFnId || '')),
          options: act.options || {},
          actions: act.actions || [{ kind: 'log' }],
        });
        break;
      }
      case 'setOnProperty': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        backend.setOnHandler(ctx, t, act.type || node.type, act.handlerFnId ? buildHandler(ctx, t, {
          type: act.type || node.type,
          fnId: act.handlerFnId,
          label: act.label || ('on:' + act.handlerFnId),
          actions: act.actions || [{ kind: 'log' }],
          options: act.options || {},
        }, 'on') : null);
        break;
      }
      case 'dispatch': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        backend.dispatchEvent(ctx, t, {
          type: act.type || 'nested',
          bubbles: act.bubbles !== undefined ? !!act.bubbles : true,
          cancelable: act.cancelable !== undefined ? !!act.cancelable : true,
          isMouseEvent: !!act.isMouseEvent,
        });
        break;
      }
      case 'click': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        backend.click(ctx, t, act.clickMode || 'method');
        break;
      }
      case 'setAttribute': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        backend.setAttribute(ctx, t, act.name, act.value);
        break;
      }
      case 'innerHTML': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        backend.writeInnerHTML(ctx, t, act.html || '', act.options || {});
        break;
      }
      case 'checked': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        backend.setChecked(ctx, t, !!act.value);
        break;
      }
      case 'readDom': {
        const t = ctx.resolveNode(act.targetRef || node.targetHandleRef);
        node.extraNote = backend.readOuterHTML(ctx, t);
        break;
      }
      default:
        break;
    }
  };

  // Single function-reference registry per plan execution: `fnId -> one function reference`.
  // The first time a fnId is registered, its callback function, label, and behavior
  // (type / actions / channel) are fixed. Every later reference to the same fnId (whether
  // via addEventListener, removeEventListener, on*, or inner listener actions) reuses
  // this exact function object — matching W3C callback identity rules.
  if (!ctx.fnRegistry) ctx.fnRegistry = new Map();
  ctx.resolvedFnRefs = ctx.resolvedFnRefs || {};

  const buildHandler = (c, ownerNode, spec, channelKind) => {
    const idKey = String(spec.fnId || ('__anon-' + c.fnRegistry.size));
    if (c.fnRegistry.has(idKey)) {
      return c.fnRegistry.get(idKey);
    }
    const fixedSpec = {
      fnId: idKey,
      type: String(spec.type),
      label: String(spec.label || spec.fnId || idKey),
      actions: spec.actions ? spec.actions.slice() : [{ kind: 'log' }],
      note: spec.note,
    };
    const fn = (ev) => {
      const nodeInfo = {
        ev,
        type: fixedSpec.type,
        fnId: fixedSpec.fnId,
        targetHandleRef: ownerNode,
        relTarget: c.pathOf((ev && ev.target) || ownerNode),
        relCurrent: c.pathOf((ev && ev.currentTarget) || ownerNode),
        extraNote: undefined,
      };
      const willLog = !(fixedSpec.actions || []).some((a) => a && (a.kind === 'logCustom' || a.suppressAutoLog === true));
      const hasExplicitLog = (fixedSpec.actions || []).some((a) => a && a.kind === 'log');
      if (willLog && !hasExplicitLog) {
        logListener(ownerNode, fixedSpec.type, fixedSpec.label, ev, {
          note: channelKind === 'on' ? 'on-property' : (fixedSpec.note || undefined),
        });
      }
      for (const act of fixedSpec.actions) {
        if (act && act.kind === 'log') {
          logListener(ownerNode, fixedSpec.type, fixedSpec.label, ev, {
            note: act.label ? String(act.label) : (channelKind === 'on' ? 'on-property' : undefined),
          });
          continue;
        }
        runAction(nodeInfo, act);
      }
      if (nodeInfo.extraNote !== undefined) {
        const last = c.events[c.events.length - 1];
        if (last) last.note = (last.note ? last.note + '|' : '') + 'dom:' + nodeInfo.extraNote;
      }
    };
    fn.__bridgeFnId = idKey;
    c.fnRegistry.set(idKey, fn);
    c.handlers.set(idKey, fn);
    if (c.fnMap) c.fnMap.set(idKey, fn);
    if (!c.resolvedFnRefs[idKey]) c.resolvedFnRefs[idKey] = [];
    if (!c.resolvedFnRefs[idKey].includes(fn)) c.resolvedFnRefs[idKey].push(fn);
    return fn;
  };

  const lookupRegisteredFn = (c, fnId) => {
    if (!fnId) return null;
    if (c.fnRegistry && c.fnRegistry.has(String(fnId))) return c.fnRegistry.get(String(fnId));
    return (c.handlers && c.handlers.get(fnId)) || (backend.lookupListener ? backend.lookupListener(c, fnId) : null) || null;
  };

  const installListener = (c, node, spec) => {
    const fn = buildHandler(c, node, spec, spec.options && spec.options.onProperty ? 'on' : 'listener');
    backend.addListener(c, node, spec.type, fn, spec.options || {}, spec.fnId);
  };

  const snapshotNodeSummary = (el) => {
    const attrs = backend.attributesOf(ctx, el);
    const ds = backend.datasetOf(ctx, el);
    const cls = backend.classTokensOf(ctx, el);
    const summary = {
      outerHTML: backend.readOuterHTML(ctx, el),
      innerHTML: backend.readInnerHTML(ctx, el),
      textContent: backend.readTextContent(ctx, el),
      childCount: backend.childCountOf(ctx, el),
      attributes: attrs,
      dataset: ds,
      classTokens: cls,
    };
    if (backend.tagNameOf(el).toLowerCase() === 'input' || backend.tagNameOf(el).toLowerCase() === 'button') {
      summary.disabled = !!backend.readDisabled(ctx, el);
    }
    const type = backend.readTypeOfInput(ctx, el);
    if (type === 'checkbox' || type === 'radio') summary.checked = !!backend.getChecked(ctx, el);
    return summary;
  };

  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i];
    const stepResult = { index: i, op: step.op };
    const ref = step.targetRef || step.ref || '$root';

    try {
      switch (step.op) {
        case 'createElement': {
          const el = backend.createElement(ctx, step.tag || 'div');
          if (step.as) ctx.nameNode(step.as, el);
          stepResult.tagName = backend.tagNameOf(el);
          break;
        }
        case 'createTextNode': {
          const t = backend.createTextNode(ctx, step.text || '');
          if (step.as) ctx.nameNode(step.as, t);
          stepResult.text = backend.readTextContent(ctx, t);
          break;
        }
        case 'appendChild': {
          const p = ctx.resolveNode(ref);
          const c = ctx.resolveNode(step.childRef);
          backend.appendChild(ctx, p, c);
          stepResult.parentPath = ctx.pathOf(p);
          stepResult.childPath = ctx.pathOf(c);
          break;
        }
        case 'insertBefore': {
          const p = ctx.resolveNode(ref);
          const c = ctx.resolveNode(step.childRef);
          const before = step.beforeRef ? ctx.resolveNode(step.beforeRef) : null;
          backend.insertBefore(ctx, p, c, before);
          break;
        }
        case 'removeChild': {
          const p = ctx.resolveNode(ref);
          const c = ctx.resolveNode(step.childRef);
          backend.removeChild(ctx, p, c);
          stepResult.removedDetachedParentPath = ctx.pathOf(c);
          break;
        }
        case 'queryFirst': {
          const scope = ref ? ctx.resolveNode(ref) : null;
          const found = backend.queryFirst(ctx, scope, step.selector);
          if (step.as && found) ctx.nameNode(step.as, found);
          stepResult.found = !!found;
          stepResult.path = found ? ctx.pathOf(found) : null;
          break;
        }
        case 'queryAllCount': {
          const scope = ref ? ctx.resolveNode(ref) : null;
          const found = backend.queryAll(ctx, scope, step.selector);
          if (step.asList) ctx.nameNode(step.asList, found);
          stepResult.count = found.length;
          break;
        }
        case 'queryTextContent': {
          const scope = ctx.resolveNode(ref);
          const found = backend.queryFirst(ctx, scope, step.selector);
          stepResult.text = found ? backend.readTextContent(ctx, found) : null;
          break;
        }
        case 'setAttribute':
          backend.setAttribute(ctx, ctx.resolveNode(ref), step.name, step.value);
          break;
        case 'removeAttribute':
          backend.removeAttribute(ctx, ctx.resolveNode(ref), step.name);
          break;
        case 'toggleAttribute':
          stepResult.value = backend.toggleAttribute(ctx, ctx.resolveNode(ref), step.name, step.force);
          break;
        case 'getAttribute':
          stepResult.value = backend.getAttribute(ctx, ctx.resolveNode(ref), step.name);
          break;
        case 'hasAttribute':
          stepResult.value = backend.hasAttribute(ctx, ctx.resolveNode(ref), step.name);
          break;
        case 'datasetSet': {
          try {
            backend.datasetSet(ctx, ctx.resolveNode(ref), step.key, step.value);
            stepResult.ok = true;
          } catch (err) {
            stepResult.ok = false;
            stepResult.errorName = err && err.name ? String(err.name) : 'Error';
          }
          break;
        }
        case 'datasetDelete': {
          try {
            const r = backend.datasetDelete(ctx, ctx.resolveNode(ref), step.key);
            stepResult.ok = true;
            stepResult.deleted = r !== false;
          } catch (err) {
            stepResult.ok = false;
            stepResult.errorName = err && err.name ? String(err.name) : 'Error';
          }
          break;
        }
        case 'datasetGet':
          stepResult.value = backend.datasetGet(ctx, ctx.resolveNode(ref), step.key);
          break;
        case 'datasetHas':
          stepResult.value = backend.datasetHas(ctx, ctx.resolveNode(ref), step.key);
          break;
        case 'datasetKeys':
          stepResult.value = backend.datasetKeys(ctx, ctx.resolveNode(ref));
          break;
        case 'datasetIdentityCheck':
          stepResult.value = backend.datasetIdentitySame(ctx, ctx.resolveNode(ref));
          break;
        case 'classList': {
          const el = ctx.resolveNode(ref);
          try {
            const r = backend.classList(ctx, el, step.method, step.args || [], step.via);
            stepResult.ok = true;
            if (typeof r === 'boolean' || r === null || (typeof r === 'string')) stepResult.value = r;
          } catch (err) {
            stepResult.ok = false;
            stepResult.errorName = err && err.name ? String(err.name) : 'Error';
          }
          break;
        }
        case 'classNameGet':
          stepResult.value = backend.readClassName(ctx, ctx.resolveNode(ref));
          break;
        case 'classNameSet':
          backend.setClassName(ctx, ctx.resolveNode(ref), step.value);
          break;
        case 'setInnerHTML': {
          const el = ctx.resolveNode(ref);
          const info = backend.writeInnerHTML(ctx, el, step.html, step.options || {});
          if (info && typeof info === 'object') {
            if (!ctx.bridgeDiagnostics) ctx.bridgeDiagnostics = [];
            ctx.bridgeDiagnostics.push({
              step: i,
              handled: info.handled !== undefined ? !!info.handled : null,
              kind: info.kind || null,
              fallback: info.fallback || null,
              shortCircuited: info.shortCircuited !== undefined ? !!info.shortCircuited : null,
              path: info.path || null,
              descKind: info.descKind || null,
            });
          }
          break;
        }
        case 'innerHTMLRoundTrip': {
          const el = ctx.resolveNode(ref);
          const saved = backend.readInnerHTML(ctx, el);
          backend.writeInnerHTML(ctx, el, saved, { via: step.via || 'default' });
          stepResult.savedLength = saved.length;
          break;
        }
        case 'getInnerHTML':
          stepResult.value = backend.readInnerHTML(ctx, ctx.resolveNode(ref));
          break;
        case 'textContentGet':
          stepResult.value = backend.readTextContent(ctx, ctx.resolveNode(ref));
          break;
        case 'textContentSet':
          backend.setTextContent(ctx, ctx.resolveNode(ref), step.value);
          break;
        case 'textContentIdentityCheck':
          stepResult.value = backend.checkTextNodePreserved(ctx, ctx.resolveNode(ref));
          break;
        case 'outerHTMLGet':
          stepResult.value = backend.readOuterHTML(ctx, ctx.resolveNode(ref));
          break;
        case 'addEventListener': {
          const el = ctx.resolveNode(ref);
          installListener(ctx, el, {
            type: step.type,
            fnId: step.fnId || ('fn-' + i),
            label: step.label || step.fnId || ('fn-' + i),
            options: step.options || {},
            actions: step.actions || [{ kind: 'log' }],
          });
          break;
        }
        case 'removeEventListener': {
          const el = ctx.resolveNode(ref);
          const fn = lookupRegisteredFn(ctx, step.handlerFnId);
          backend.removeListener(ctx, el, step.type, fn, step.options || {}, step.handlerFnId);
          break;
        }
        case 'setOnEventHandler': {
          const el = ctx.resolveNode(ref);
          const handler = step.handlerFnId
            ? buildHandler(ctx, el, {
              type: step.type,
              fnId: step.handlerFnId,
              label: step.label || step.handlerFnId,
              actions: step.actions || [{ kind: 'log' }],
            }, 'on')
            : null;
          if (step.previousHandlerFnId) ctx.lastOnHandlerFnId = step.handlerFnId;
          backend.setOnHandler(ctx, el, step.type, handler);
          break;
        }
        case 'dispatchEvent': {
          const el = ctx.resolveNode(ref);
          const ret = backend.dispatchEvent(ctx, el, {
            type: step.type,
            bubbles: step.bubbles !== undefined ? !!step.bubbles : true,
            cancelable: step.cancelable !== undefined ? !!step.cancelable : true,
            isMouseEvent: !!step.isMouseEvent,
            plainObject: !!step.plainObject,
            reuseKey: step.reuseKey || null,
          });
          stepResult.returnValue = ret;
          if (step.reuseKey) stepResult.cancelBubbleAfter = backend.readEventCancelBubbleAfter(ctx, step.reuseKey);
          break;
        }
        case 'click': {
          const el = ctx.resolveNode(ref);
          backend.click(ctx, el, step.clickMode || 'method');
          break;
        }
        case 'mouseClick': {
          const el = ctx.resolveNode(ref);
          backend.mouseClick(ctx, el, step);
          break;
        }
        case 'setChecked':
          backend.setChecked(ctx, ctx.resolveNode(ref), !!step.value);
          break;
        case 'checkedGet':
          stepResult.value = !!backend.getChecked(ctx, ctx.resolveNode(ref));
          break;
        case 'setValue':
          backend.setValue(ctx, ctx.resolveNode(ref), step.value);
          break;
        case 'valueGet':
          stepResult.value = backend.getValue(ctx, ctx.resolveNode(ref));
          break;
        case 'setDisabled':
          backend.setDisabled(ctx, ctx.resolveNode(ref), !!step.value);
          break;
        case 'disabledGet':
          stepResult.value = !!backend.readDisabled(ctx, ctx.resolveNode(ref));
          break;
        case 'setInputType':
          backend.setInputType(ctx, ctx.resolveNode(ref), step.value);
          break;
        case 'geometryGet': {
          const r = backend.geometry(ctx, ctx.resolveNode(ref), step.options || {});
          stepResult.value = r;
          break;
        }
        case 'guardAttributeClassify': {
          const el = ctx.resolveNode(ref);
          stepResult.value = {
            hasAttribute: backend.hasAttribute(ctx, el, step.name),
            getAttribute: backend.getAttribute(ctx, el, step.name),
            classTokens: backend.classTokensOf(ctx, el),
          };
          break;
        }
        case 'applyAttributeDiff': {
          const info = backend.applyAttrDiff(ctx, ctx.resolveNode(ref), step.attrs || {});
          stepResult.value = info;
          break;
        }
        case 'srcWrite': {
          backend.setSrc(ctx, ctx.resolveNode(ref), step.value);
          break;
        }
        case 'srcGet':
          stepResult.value = backend.getSrc(ctx, ctx.resolveNode(ref));
          break;
        case 'snapshot':
          try { stepResult.snapshot = snapshotNodeSummary(ctx.resolveNode(ref)); }
          catch (err) { stepResult.error = describeError(err); ctx.errors.push({ step: i, op: 'snapshot', ...stepResult.error }); }
          break;
        case 'checkSubtreeSnapshot': {
          const el = ctx.resolveNode(ref);
          try { stepResult.snapshot = snapshotNodeSummary(el); }
          catch (err) { stepResult.error = describeError(err); ctx.errors.push({ step: i, op: 'snapshot', ...stepResult.error }); }
          break;
        }
        case 'barrierFlush': {
          if (typeof backend.flushBarriers === 'function') backend.flushBarriers(ctx, step.reason || 'explicit-barrier');
          break;
        }
        case 'microtaskCheckpoint': {
          await backend.checkpoint(ctx);
          stepResult.moBatchCountSoFar = ctx.moBatches.length;
          break;
        }
        case 'flushCoalescer': {
          if (typeof backend.flushCoalescer === 'function') backend.flushCoalescer(ctx);
          break;
        }
        default:
          throw new Error(`Unknown plan op: ${step.op}`);
      }
    } catch (err) {
      stepResult.error = describeError(err);
      ctx.errors.push({ step: i, op: step.op, ...stepResult.error });
    }

    await backend.checkpoint(ctx);
    if (step.checkpoint !== false) {
      const targetEl = step.op === 'createElement' || step.op === 'createTextNode'
        ? ctx.resolveNode(step.as || '$root')
        : ctx.resolveNode(ref);
      if (step.recordCheckpoint !== false) {
        let outerHTML = null;
        let textContent = null;
        try {
          outerHTML = targetEl ? backend.readOuterHTML(ctx, targetEl) : null;
          textContent = targetEl ? backend.readTextContent(ctx, targetEl) : null;
        } catch (err) {
          ctx.errors.push({ step: i, op: 'checkpoint', name: err && err.name ? String(err.name) : 'Error' });
        }
        ctx.checkpoints.push({
          step: i,
          op: step.op,
          targetPath: targetEl ? ctx.pathOf(targetEl) : null,
          outerHTML,
          textContent,
          moBatches: ctx.moBatches.length,
        });
      }
    }
    ctx.steps.push(makeStepResultSafe(stepResult));
  }

  await backend.checkpoint(ctx);

  const root = ctx.rootHandle;
  let rootSummary;
  try {
    rootSummary = snapshotNodeSummary(root);
  } catch (err) {
    ctx.errors.push({ step: -1, op: 'finalSnapshot', name: err && err.name ? String(err.name) : 'Error' });
    rootSummary = { outerHTML: '', innerHTML: '', textContent: '', attributes: {}, dataset: {}, classTokens: [], childCount: 0 };
  }
  rootSummary.documentRootOuterHTML = backend.readDocumentRootOuterHTML
    ? backend.readDocumentRootOuterHTML(ctx) : rootSummary.outerHTML;
  if (ctx.bodyHandle) {
    rootSummary.bodyOuterHTML = backend.readOuterHTML(ctx, ctx.bodyHandle);
  }

  // Pure DOM state digest without MO counters (reported alongside strict trace).
  return {
    caseId: plan.id,
    events: ctx.events,
    steps: ctx.steps,
    moBatches: ctx.moBatches,
    moBatchCount: ctx.moBatches.length,
    moRecordCount: ctx.moRecordCount,
    checkpoints: ctx.checkpoints,
    finalDom: {
      outerHTML: rootSummary.outerHTML,
      innerHTML: rootSummary.innerHTML,
      textContent: rootSummary.textContent,
      attributes: rootSummary.attributes,
      dataset: rootSummary.dataset,
      classTokens: rootSummary.classTokens,
      childCount: rootSummary.childCount,
      ...(rootSummary.checked !== undefined ? { checked: rootSummary.checked } : {}),
    },
    errors: ctx.errors,
    bridgeDiagnostics: ctx.bridgeDiagnostics || [],
    fnRegistrySummary: Object.fromEntries(
      Object.entries(ctx.resolvedFnRefs || {}).map(([k, refs]) => [k, refs.length]),
    ),
    innerHTMLRoutes: (ctx.bridgeDiagnostics || []).map((d) => ({
      step: d.step,
      handled: d.handled,
      kind: d.kind,
      fallback: d.fallback,
    })),
    backendMeta: backend.describeBackend(ctx),
  };
}

export { serializeNodeOuter, serializeNodeInner, nodeTextContent, attributesSnapshot, datasetSnapshot, canonicalizeOuterHtml };
