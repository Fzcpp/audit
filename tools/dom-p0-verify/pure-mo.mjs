// Pure-JS MutationObserver model for the pure-js-bridge-core host.
// Watches primitive mutations on pure-JS host nodes (`_children` array edits, `attrs`
// property writes, `_classes` Set add/delete, `_id` stores, `_text` data changes) on
// nodes that are currently inside the observation root subtree. Queues records into a
// microtask queue and flushes them as ONE batch per microtask checkpoint — matching
// Chrome's behavior for:
//   - same-value setAttribute -> queues an attributes record
//   - removeAttribute on absent attribute -> queues NO record
//   - multiple mutations in one synchronous turn -> ONE callback batch
// Host `id` is stored in the `_id` field (docs/05 §5.2.2), never in `attrs`; the
// accessor installed by wrapId emits the equivalent `id` attributes record:
//   - first write _id '' -> 'x'         : oldValue null (attribute absent)
//   - write _id 'x' -> 'y'              : oldValue 'x'
//   - remove _id 'x' -> '' (guarded clear): oldValue 'x'
// Same-value writes never reach this observer: value-guards short-circuits
// them (changed === false, no `_id`/`attrs` write), so pure-mo queues no
// record — the documented D-ATTR-01 tradeoff (docs/05 §6.3.2). This file
// must not synthesize records for writes the bridge did not make.

export function createPureMutationObserver(ctx) {
  const state = {
    queue: [],
    scheduled: false,
    batches: ctx.moBatches,
    recordCountRef: ctx,
    observing: true,
  };
  const pathOf = (n) => ctx.pathOf(n);
  const classAttrStateByNode = new WeakMap();

  function readClassAttrState(node) {
    let st = classAttrStateByNode.get(node);
    if (st) return st;
    if (node && node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, 'class') && node.attrs.class !== undefined) {
      st = { present: true, value: String(node.attrs.class == null ? '' : node.attrs.class) };
    } else if (node && node._classes && node._classes.size > 0) {
      st = { present: true, value: Array.from(node._classes).join(' ') };
    } else {
      st = { present: false, value: '' };
    }
    classAttrStateByNode.set(node, st);
    return st;
  }

  function isObserved(node) {
    if (!state.observing || !node) return false;
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 200) {
      if (cur === ctx.rootHandle) return true;
      cur = cur.parentNode || cur.parentElement || null;
    }
    return false;
  }

  function pushRecord(rec) {
    if (!state.observing) return;
    // Only queue if target is inside observed subtree at time of mutation
    if (!isObserved(rec.target)) return;
    state.queue.push(rec);
  }

  function notifyAttr(node, key, oldValue) {
    const k = String(key);
    const rec = {
      type: 'attributes',
      target: node,
      attributeName: k,
      targetPath: pathOf(node),
      addedCount: 0,
      removedCount: 0,
    };
    // Absent-before records carry no oldValue key (Chrome trace omits it);
    // a JS null sentinel must never be stringified into 'null'.
    if (oldValue !== undefined && oldValue !== null) rec.oldValue = String(oldValue);
    pushRecord(rec);
  }

  function wrapAttrs(node) {
    if (node.__moAttrsWrapped) return;
    if (!node.attrs || typeof node.attrs !== 'object') node.attrs = {};
    node.__moAttrsWrapped = true;
    node.attrs = new Proxy(node.attrs, {
      set(target, prop, value) {
        const old = Object.prototype.hasOwnProperty.call(target, prop) ? target[prop] : undefined;
        target[prop] = value;
        if (prop === 'class') classAttrStateByNode.set(node, { present: true, value: String(value == null ? '' : value) });
        if (typeof prop === 'string') notifyAttr(node, prop, old);
        return true;
      },
      deleteProperty(target, prop) {
        if (Object.prototype.hasOwnProperty.call(target, prop)) {
          const old = target[prop];
          delete target[prop];
          if (prop === 'class') classAttrStateByNode.delete(node);
          if (typeof prop === 'string') notifyAttr(node, prop, old);
        }
        return true;
      },
    });
  }

  function wrapClasses(node) {
    if (node.__moClassesWrapped || !(node._classes instanceof Set)) return;
    node.__moClassesWrapped = true;
    const set = node._classes;
    const origAdd = set.add.bind(set);
    const origDelete = set.delete.bind(set);
    const origClear = set.clear.bind(set);
    set.add = (v) => {
      const had = set.has(v);
      const prevState = readClassAttrState(node);
      const r = origAdd(v);
      if (!had) {
        pushRecord({ __batchClassNode: node, type: 'attributes', target: node, attributeName: 'class', oldValue: prevState.present ? prevState.value : null, targetPath: pathOf(node), addedCount: 0, removedCount: 0 });
        classAttrStateByNode.set(node, { present: true, value: Array.from(set).join(' ') });
      }
      return r;
    };
    set.delete = (v) => {
      const had = set.has(v);
      const prevState = readClassAttrState(node);
      const r = origDelete(v);
      if (had) {
        pushRecord({ type: 'attributes', target: node, attributeName: 'class', oldValue: prevState.present ? prevState.value : null, targetPath: pathOf(node), addedCount: 0, removedCount: 0 });
        classAttrStateByNode.set(node, { present: true, value: Array.from(set).join(' ') });
      }
      return r;
    };
    set.clear = () => {
      if (set.size > 0) {
        const prevState = readClassAttrState(node);
        origClear();
        pushRecord({ __batchClassNode: node, type: 'attributes', target: node, attributeName: 'class', oldValue: prevState.present ? prevState.value : null, targetPath: pathOf(node), addedCount: 0, removedCount: 0 });
        classAttrStateByNode.set(node, { present: true, value: '' });
      } else origClear();
    };
  }

  function wrapChildren(node) {
    if (node.__moChildrenWrapped || !Array.isArray(node._children)) return;
    node.__moChildrenWrapped = true;
    const arr = node._children;
    const origSplice = arr.splice.bind(arr);
    const origPush = arr.push.bind(arr);
    const origUnshift = arr.unshift.bind(arr);
    const origPop = arr.pop.bind(arr);
    const origShift = arr.shift.bind(arr);

    const emitChildList = (removedArr, addedArr) => {
      if (!removedArr.length && !addedArr.length) return;
      pushRecord({
        type: 'childList',
        target: node,
        targetPath: pathOf(node),
        addedCount: addedArr.length,
        removedCount: removedArr.length,
      });
    };

    arr.splice = (start, deleteCount, ...items) => {
      const len = arr.length;
      let actualStart = start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
      const actualDel = deleteCount === undefined ? len - actualStart : Math.max(0, Math.min(deleteCount, len - actualStart));
      const removed = arr.slice(actualStart, actualStart + actualDel);
      const r = origSplice(start, deleteCount, ...items);
      emitChildList(removed, items);
      for (const it of items) ensureNodeObserved(it);
      void actualStart;
      return r;
    };
    arr.push = (...items) => {
      const r = origPush(...items);
      emitChildList([], items);
      for (const it of items) ensureNodeObserved(it);
      return r;
    };
    arr.unshift = (...items) => {
      const r = origUnshift(...items);
      emitChildList([], items);
      for (const it of items) ensureNodeObserved(it);
      return r;
    };
    arr.pop = () => {
      if (!arr.length) return origPop();
      const last = arr[arr.length - 1];
      const r = origPop();
      emitChildList([last], []);
      return r;
    };
    arr.shift = () => {
      if (!arr.length) return origShift();
      const first = arr[0];
      const r = origShift();
      emitChildList([first], []);
      return r;
    };
  }

  // Host `id` storage: value-guards keeps the id value in `node._id` only
  // (docs/05 §5.2.2), so the identity attribute is invisible to the attrs Proxy.
  // Install an accessor over `_id` that mirrors Chrome's id attributes records:
  // absent is represented by '' (host getAttribute('id') returns null then).
  function wrapId(node) {
    if (!node || typeof node !== 'object' || node.__moIdWrapped) return;
    if (node.nodeType !== 1) return;
    node.__moIdWrapped = true;
    let val = node._id === undefined || node._id === null ? '' : String(node._id);
    Object.defineProperty(node, '_id', {
      configurable: true,
      enumerable: true,
      get() { return val; },
      set(v) {
        const next = v === undefined || v === null ? '' : String(v);
        const prev = val;
        val = next;
        if (prev === '' && next === '') return;
        notifyAttr(node, 'id', prev === '' ? null : prev);
      },
    });
  }

  function wrapText(node) {
    if (node.__moTextWrapped || node.nodeType !== 3) return;
    node.__moTextWrapped = true;
    let val = String(node._text || '');
    Object.defineProperty(node, '_text', {
      configurable: true,
      enumerable: true,
      get() { return val; },
      set(v) {
        const next = String(v);
        if (next !== val) {
          const old = val;
          val = next;
          pushRecord({
            type: 'characterData',
            target: node,
            targetPath: pathOf(node),
            addedCount: 0,
            removedCount: 0,
            characterData: true,
            oldValue: old,
          });
        }
      },
    });
  }

  function ensureNodeObserved(node) {
    if (!node) return;
    wrapAttrs(node);
    wrapClasses(node);
    wrapChildren(node);
    wrapId(node);
    wrapText(node);
    const kids = Array.isArray(node._children) ? node._children : [];
    for (const c of kids) ensureNodeObserved(c);
  }

  function attachTo(node) {
    ensureNodeObserved(node);
  }

  function flush() {
    if (!state.observing || state.queue.length === 0) return;
    // Chrome delivers MutationObserver callbacks in a microtask AFTER the current task's
    // synchronous JS finishes. Our harness awaits `checkpoint(ctx)` after every plan step,
    // so records queued during steps between checkpoints naturally form one batch.
    const batch = state.queue.splice(0);
    // Filter characterData if desired? Keep records, normalized trace summarizes types.
    ctx.moBatches.push(batch.map((r) => {
      const item = {
        type: r.type,
        targetPath: r.target ? pathOf(r.target) : r.targetPath,
        addedCount: r.addedCount || 0,
        removedCount: r.removedCount || 0,
      };
      if (r.type === 'attributes') {
        item.attributeName = r.attributeName || '';
        if (r.oldValue !== null && r.oldValue !== undefined) item.oldValue = String(r.oldValue);
      }
      return item;
    }));
    ctx.moRecordCount += batch.length;
  }

  function disconnect() {
    state.observing = false;
    state.queue.length = 0;
  }

  const batchDepthByNode = new WeakMap();
  const batchMetaByNode = new WeakMap();
  function runClassBatch(node, fn, hint) {
    const depth = batchDepthByNode.get(node) || 0;
    if (depth === 0) {
      const toks = node._classes ? Array.from(node._classes) : [];
      const prevState = readClassAttrState(node);
      batchMetaByNode.set(node, { oldTokens: toks, oldVal: prevState.present ? prevState.value : null, prevPresent: prevState.present, startIdx: state.queue.length });
    }
    batchDepthByNode.set(node, depth + 1);
    try {
      return fn();
    } finally {
      const nextDepth = (batchDepthByNode.get(node) || 1) - 1;
      batchDepthByNode.set(node, nextDepth);
      if (nextDepth === 0) {
        const meta = batchMetaByNode.get(node);
        // Remove intermediate class records added during batch for this node
        for (let i = state.queue.length - 1; i >= meta.startIdx; i -= 1) {
          const r = state.queue[i];
          if (r.type === 'attributes' && r.attributeName === 'class' && (r.target === node || r.__batchClassNode === node)) {
            state.queue.splice(i, 1);
          }
        }
        const afterToks = node._classes ? Array.from(node._classes) : [];
        const afterJoined = afterToks.join(' ');
        const tokensChanged = meta.oldTokens.length !== afterToks.length || meta.oldTokens.some((t, idx) => t !== afterToks[idx]);
        if (hint && hint.type === 'set') {
          classAttrStateByNode.set(node, { present: true, value: String(hint.value == null ? '' : hint.value) });
        } else if (hint && hint.type === 'remove') {
          classAttrStateByNode.set(node, { present: false, value: '' });
        } else if (tokensChanged) {
          classAttrStateByNode.set(node, { present: true, value: afterJoined });
        }
        if (tokensChanged && isObserved(node)) {
          state.queue.push({ type: 'attributes', target: node, attributeName: 'class', oldValue: meta.oldVal });
        }
        batchMetaByNode.delete(node);
      }
    }
  }
  return { attachTo, ensureNodeObserved, flush, disconnect, runClassBatch, get pending() { return state.queue.length; } };
}
