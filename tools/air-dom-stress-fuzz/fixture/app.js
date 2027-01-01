/* DOMP0FUZZ fixture page script: deterministic DOM/CSS/event executor + snapshot collector.
 * Runs byte-identically in the original Chrome page (native document) and in the audit
 * adapter page via the webhost script evaluator (VirtualDocument + style/geometry shim).
 * Plain browser JS only; no module imports and no host codec globals. */
(function () {
  'use strict';
  var INITIAL_TREE = [["n0","div","","",[["n1","section","c-flex-col","",[["n2","div","c-pad","",[["n3","span","","甲",[]],["n4","span","","乙",[]],["n5","p","","丙丁",[]]]],["n6","div","c-wide","",[["n7","button","","按钮",[]],["n8","span","","文本八",[]],["n9","div","c-rounded c-border","",[["n10","span","","深层十",[]],["n11","p","","深层十一",[]]]]]],["n12","section","","",[["n13","p","","十三",[]],["n14","div","","",[["n15","span","","十五",[]],["n16","button","","十六",[]]]]]]]],["n17","div","c-flex-col","",[["n18","span","","十八",[]],["n19","p","","十九",[]],["n20","div","c-pad","",[["n21","span","","廿一",[]],["n22","button","","廿二",[]]]]]],["n23","p","","尾节点",[]]]]];
  var STYLE_KEYS = ["display","position","color","background-color","font-size","line-height","margin-top","margin-left","padding-top","padding-left","border-top-width","border-top-style","opacity","transform","flex-direction","z-index"];
  var MAX_EVENT_LOG = 6000;
  var MAX_ERRORS = 200;

  var nodes = new Map();
  var rootEl = null;
  var steps = [];
  var eventLog = [];
  var eventLogBase = 0;
  var cursor = 0;
  var skippedSteps = 0;
  var errors = [];
  var rngSeed = 0;

  function getView() {
    var d = rootEl && rootEl.ownerDocument ? rootEl.ownerDocument : null;
    if (d && d.defaultView) return d.defaultView;
    return window;
  }

  function fuzzIdOf(el) {
    if (!el || el.nodeType !== 1) return null;
    var id = el.getAttribute('data-fuzz-id');
    return id === null || id === undefined ? null : String(id);
  }

  function logEvent(type, phase, listenerTarget, eventTarget) {
    if (eventLog.length >= MAX_EVENT_LOG) return;
    eventLog.push(type + '|' + phase + '|' + (fuzzIdOf(listenerTarget) || 'ROOT') + '|' + (fuzzIdOf(eventTarget) || 'ROOT'));
  }

  function attachListeners(el) {
    if (!el || el.__fuzzListeners) return;
    el.__fuzzListeners = true;
    var cap = function (ev) { logEvent(ev.type, 'CAPTURE', el, ev.target); };
    var bub = function (ev) { logEvent(ev.type, 'BUBBLE', el, ev.target); };
    el.addEventListener('click', cap, true);
    el.addEventListener('click', bub, false);
  }

  function registerNode(id, el) {
    if (!el) return;
    el.setAttribute('data-fuzz-id', id);
    nodes.set(id, el);
    attachListeners(el);
  }

  function reset() {
    var doc = document;
    var old = doc.getElementById('fuzz-root');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    nodes = new Map();
    eventLog = [];
    eventLogBase = 0;
    cursor = 0;
    skippedSteps = 0;
    errors = [];
    rootEl = doc.createElement('div');
    rootEl.setAttribute('id', 'fuzz-root');
    rootEl.setAttribute('data-fuzz-id', 'n0');
    if (doc.body) doc.body.appendChild(rootEl); else doc.documentElement.appendChild(rootEl);
    registerNode('n0', rootEl);
    buildTree(INITIAL_TREE[0], rootEl);
    bindWindow();
  }

  function buildTree(spec, parentEl) {
    var id = spec[0];
    var tag = spec[1];
    var cls = spec[2];
    var text = spec[3];
    var kids = spec[4];
    var el = null;
    if (id !== 'n0') {
      el = parentEl.ownerDocument.createElement(tag);
      if (cls) el.setAttribute('class', cls);
      if (text) el.textContent = text;
      parentEl.appendChild(el);
      registerNode(id, el);
    } else {
      el = parentEl;
      if (cls) el.setAttribute('class', cls);
      if (text) el.textContent = text;
    }
    for (var i = 0; i < kids.length; i += 1) buildTree(kids[i], el);
  }

  function bindWindow() {
    var doc = document;
    var win = doc.defaultView || window;
    win.__fuzzReset = reset;
    win.__fuzzLoadSteps = loadSteps;
    win.__fuzzRunRange = runRange;
    win.__fuzzCollect = collect;
    win.__fuzzRunBatches = runBatches;
    win.__fuzzPing = function () { return { nodes: nodes.size, cursor: cursor, errors: errors.length }; };
  }

  function loadSteps(jsonStr) {
    var arr = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
    if (!Array.isArray(arr)) throw new TypeError('steps must be an array');
    steps = arr;
    cursor = 0;
    return steps.length;
  }

  function isAncestorNode(node, target) {
    var cur = target;
    var guard = 0;
    while (cur && guard < 4096) {
      if (cur === node) return true;
      cur = cur.parentNode;
      guard += 1;
    }
    return false;
  }

  function applyStep(step, stepIndex) {
    var op = step.op;
    var targetId = step.target;
    var args = Array.isArray(step.args) ? step.args : [];
    var doc = document;
    if (op === 'create') {
      if (Object.prototype.hasOwnProperty.call(step, 'target') && nodes.has(targetId)) { skippedSteps += 1; return; }
      var tag = String(args[0] || 'div');
      var el = doc.createElement(tag);
      var cls = args[1] === undefined || args[1] === null ? '' : String(args[1]);
      if (cls) el.setAttribute('class', cls);
      var txt = args[2] === undefined || args[2] === null ? '' : String(args[2]);
      if (txt) el.textContent = txt;
      registerNode(targetId, el);
      rootEl.appendChild(el);
      return;
    }
    var targetEl = nodes.get(targetId);
    if (!targetEl) { skippedSteps += 1; return; }
    if (op === 'append') {
      var childId = args[0];
      var childEl = nodes.get(childId);
      if (!childEl || childEl === targetEl || childEl === rootEl) { skippedSteps += 1; return; }
      if (isAncestorNode(childEl, targetEl)) { skippedSteps += 1; return; }
      targetEl.appendChild(childEl);
      return;
    }
    if (op === 'insertBefore') {
      var ibChildId = args[0];
      var refId = args[1];
      var ibChild = nodes.get(ibChildId);
      if (!ibChild || ibChild === targetEl || ibChild === rootEl) { skippedSteps += 1; return; }
      if (isAncestorNode(ibChild, targetEl)) { skippedSteps += 1; return; }
      var refEl = null;
      if (refId !== null && refId !== undefined) {
        refEl = nodes.get(refId);
        if (!refEl || refEl.parentNode !== targetEl) { skippedSteps += 1; return; }
      }
      if (refEl === ibChild) { skippedSteps += 1; return; }
      targetEl.insertBefore(ibChild, refEl);
      return;
    }
    if (op === 'remove') {
      if (targetEl === rootEl || !targetEl.parentNode) { skippedSteps += 1; return; }
      targetEl.parentNode.removeChild(targetEl);
      return;
    }
    if (op === 'replace') {
      var oldId = args[0];
      var newId = args[1];
      var oldEl = nodes.get(oldId);
      var newEl = nodes.get(newId);
      if (!oldEl || !newEl || oldEl === newEl) { skippedSteps += 1; return; }
      if (oldEl.parentNode !== targetEl) { skippedSteps += 1; return; }
      if (newEl === targetEl || isAncestorNode(newEl, targetEl)) { skippedSteps += 1; return; }
      targetEl.replaceChild(newEl, oldEl);
      return;
    }
    if (op === 'text') {
      targetEl.textContent = args[0] === undefined || args[0] === null ? '' : String(args[0]);
      return;
    }
    if (op === 'attr') {
      targetEl.setAttribute(String(args[0]), args[1] === undefined || args[1] === null ? '' : String(args[1]));
      return;
    }
    if (op === 'rmAttr') {
      targetEl.removeAttribute(String(args[0]));
      return;
    }
    if (op === 'classAdd') { targetEl.classList.add(String(args[0])); return; }
    if (op === 'classRemove') { targetEl.classList.remove(String(args[0])); return; }
    if (op === 'classToggle') { targetEl.classList.toggle(String(args[0])); return; }
    if (op === 'style') {
      var prop = String(args[0]);
      var val = args[1] === undefined || args[1] === null ? '' : String(args[1]);
      targetEl.style.setProperty(prop, val);
      return;
    }
    if (op === 'eventClick') {
      var view = getView();
      var Ctor = (view && view.Event) || window.Event;
      var ev = new Ctor('click', { bubbles: true, cancelable: true });
      targetEl.dispatchEvent(ev);
      return;
    }
    skippedSteps += 1;
  }

  function runRange(start, end) {
    var s = Math.max(0, Number(start) | 0);
    var e = Math.min(steps.length, Number(end) | 0);
    if (errors.length > 0) return { executed: 0, stopped: true };
    var executed = 0;
    for (var i = s; i < e; i += 1) {
      var step = steps[i];
      try {
        applyStep(step, i);
      } catch (err) {
        if (errors.length < MAX_ERRORS) {
          errors.push({ stepIndex: i, op: step && step.op ? String(step.op) : '?', message: err && err.message ? String(err.message) : String(err) });
        }
        cursor = i + 1;
        return { executed: executed + 1, stopped: true };
      }
      executed += 1;
      cursor = i + 1;
    }
    return { executed: executed, stopped: false };
  }

  function collectText(el) {
    var out = '';
    var kids = el.childNodes || [];
    for (var i = 0; i < kids.length; i += 1) {
      var c = kids[i];
      if (c.nodeType === 3) out += (c.nodeValue === null || c.nodeValue === undefined) ? '' : String(c.nodeValue);
    }
    return out;
  }

  function finiteOrNull(v) {
    var n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function snapshot() {
    var doc = document;
    var view = getView();
    var elements = [];
    var orderIds = [];
    if (!rootEl) return { elements: [], domOrderIds: [], eventLog: [], skippedSteps: skippedSteps, errors: errors.slice(), cursor: cursor };
    var traverse = function (el, parentId) {
      var id = fuzzIdOf(el) || ('anon-' + elements.length);
      orderIds.push(id);
      var r = el.getBoundingClientRect();
      var rx = finiteOrNull(r && r.x !== undefined ? r.x : (r && r.left));
      var ry = finiteOrNull(r && r.y !== undefined ? r.y : (r && r.top));
      var rw = finiteOrNull(r && r.width);
      var rh = finiteOrNull(r && r.height);
      var rect = [rx, ry, rw, rh];
      var nonFiniteRect = rx === null || ry === null || rw === null || rh === null;
      var cs = view.getComputedStyle(el);
      var style = {};
      for (var k = 0; k < STYLE_KEYS.length; k += 1) {
        var key = STYLE_KEYS[k];
        var raw = cs ? cs.getPropertyValue(key) : '';
        style[key] = raw === null || raw === undefined ? '' : String(raw);
      }
      var kids = el.childNodes || [];
      var childCount = 0;
      for (var c = 0; c < kids.length; c += 1) if (kids[c].nodeType === 1) childCount += 1;
      var entry = {
        id: id,
        parentFuzzId: parentId,
        tag: String(el.tagName || '').toLowerCase(),
        childElementCount: childCount,
        ownText: collectText(el),
        rect: rect,
        nonFiniteRect: nonFiniteRect,
        style: style,
      };
      elements.push(entry);
      for (var j = 0; j < kids.length; j += 1) {
        var ch = kids[j];
        if (ch && ch.nodeType === 1) traverse(ch, id);
      }
    };
    traverse(rootEl, 'ROOT');
    elements.sort(function (a, b) { return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0); });
    return {
      elements: elements,
      domOrderIds: orderIds,
      eventLog: eventLog.slice(eventLogBase),
      skippedSteps: skippedSteps,
      errors: [],
      cursor: cursor,
    };
  }

  function collect() {
    var snap = snapshot();
    snap.errors = errors.slice();
    return snap;
  }

  function runBatches(batchSize) {
    var size = Number(batchSize) > 0 ? (Number(batchSize) | 0) : 1;
    var batches = [];
    var start = 0;
    if (steps.length === 0) {
      eventLogBase = eventLog.length;
      batches.push(collect());
      return { batches: batches, errors: errors.slice(), stepsExecuted: 0, skippedSteps: skippedSteps };
    }
    var executed = 0;
    while (start < steps.length) {
      var end = Math.min(steps.length, start + size);
      var res = runRange(start, end);
      executed += res.executed;
      var snap = collect();
      snap.eventLog = eventLog.slice(eventLogBase);
      eventLogBase = eventLog.length;
      batches.push(snap);
      if (res.stopped || errors.length > 0) break;
      start = end;
    }
    return { batches: batches, errors: errors.slice(), stepsExecuted: executed, skippedSteps: skippedSteps };
  }

  reset();
  if (typeof console !== 'undefined' && typeof console.info === 'function') {
    console.info('__DOMFUZZ_BIND__', (document.defaultView || window));
  }
})();
