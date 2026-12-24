export const PROBE_VERSION = 'm0b-probe/1';

export const DEFAULT_PROBE_CONFIG = Object.freeze({
  probeVersion: PROBE_VERSION,
  ringCapacity: 20000,
  maxTextLen: 65536,
  textBudgetChars: 32000000,
  maxStackFrames: 6,
  maxStackLineLen: 200,
  maxAggKeys: 120,
  rafBucketCapacity: 7200,
});

export function installRuntimeProbe(config) {
  if (globalThis.__m0bProbe) return;

  var rawCfg = config && typeof config === 'object' ? config : {};
  var ringCapacity = Math.max(1, Number(rawCfg.ringCapacity) || 20000);
  var maxTextLen = Math.max(64, Number(rawCfg.maxTextLen) || 65536);
  var textBudgetChars = Math.max(0, Number(rawCfg.textBudgetChars) || 32000000);
  var maxStackFrames = Math.max(1, Number(rawCfg.maxStackFrames) || 6);
  var maxStackLineLen = Math.max(40, Number(rawCfg.maxStackLineLen) || 200);
  var maxAggKeys = Math.max(8, Number(rawCfg.maxAggKeys) || 120);
  var rafBucketCapacity = Math.max(1, Number(rawCfg.rafBucketCapacity) || 7200);
  var probeVersion = String(rawCfg.probeVersion || 'm0b-probe/1');

  var t0 = performance.now();
  var startedAtMs = Date.now();
  var observerStartedAtMs = null;
  var observer = null;
  var installed = {};
  var wrapErrors = [];

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  function nowT() {
    return round2(performance.now() - t0);
  }

  function sliceText(value, maxLen) {
    var s = String(value == null ? '' : value);
    return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
  }

  function targetClassOf(el) {
    if (!el) return '';
    var cls = el.className;
    if (typeof cls === 'string') return cls;
    if (el.getAttribute) {
      try {
        return el.getAttribute('class') || '';
      } catch (e) {
        return '';
      }
    }
    return '';
  }

  function targetKey(el) {
    if (!el) return '#null';
    if (el.nodeType !== 1) {
      if (el.nodeType === 3) return '#text';
      if (el.nodeType === 9) return '#document';
      return String(el.nodeName || '#node').toLowerCase();
    }
    var tag = String(el.tagName || '').toLowerCase();
    if (el.id) return sliceText(tag + '#' + el.id, 80);
    var cls = targetClassOf(el).trim();
    if (cls) return sliceText(tag + '.' + cls.split(/\s+/).slice(0, 2).join('.'), 80);
    var parent = el.parentElement;
    if (parent && parent.nodeType === 1) {
      if (parent.id) return sliceText(tag + '@#' + parent.id, 80);
      var ptag = String(parent.tagName || '').toLowerCase();
      var pcls = targetClassOf(parent).trim();
      if (pcls) return sliceText(tag + '@' + ptag + '.' + pcls.split(/\s+/)[0], 80);
      return sliceText(tag + '@' + ptag, 80);
    }
    return sliceText(tag, 80);
  }

  function targetInfo(el) {
    if (!el || el.nodeType !== 1) {
      return { tag: el && el.nodeName ? String(el.nodeName).toLowerCase() : '#node', id: '', class: '', key: targetKey(el) };
    }
    return {
      tag: String(el.tagName || '').toLowerCase(),
      id: el.id ? String(el.id) : '',
      class: sliceText(targetClassOf(el), 120),
      key: targetKey(el),
    };
  }

  function captureStack() {
    var out = [];
    try {
      var stack = new Error().stack || '';
      var lines = stack.split('\n');
      for (var i = 0; i < lines.length && out.length < maxStackFrames; i++) {
        var line = lines[i].trim();
        if (!line || line === 'Error') continue;
        if (line.indexOf('captureStack') !== -1) continue;
        if (line.indexOf('recordMarkup') !== -1) continue;
        if (line.indexOf('m0b') !== -1) continue;
        out.push(line.length > maxStackLineLen ? line.slice(0, maxStackLineLen) + '…' : line);
      }
    } catch (e) {
      return out;
    }
    return out;
  }

  function ensureMapEntry(map, key, extra) {
    var k = sliceText(key == null ? '' : key, 120);
    if (!Object.prototype.hasOwnProperty.call(map, k)) {
      if (Object.keys(map).length >= maxAggKeys) k = '__other__';
    }
    var entry = map[k];
    if (!entry) {
      entry = map[k] = { calls: 0, changed: 0 };
      if (extra) {
        for (var p in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, p)) entry[p] = extra[p];
        }
      }
    }
    return entry;
  }

  function bumpAgg(map, key, changed, extra) {
    var entry = ensureMapEntry(map, key, extra);
    entry.calls += 1;
    if (changed) entry.changed += 1;
    return entry;
  }

  var counters = {
    innerHTML: { calls: 0, changed: 0, unchanged: 0, empty: 0, truncated: 0, bytes: 0, textOmitted: 0 },
    insertAdjacentHTML: { calls: 0, changed: 0, unchanged: 0, empty: 0, truncated: 0, bytes: 0, textOmitted: 0 },
    createElement: { calls: 0, byTag: {} },
    createElementNS: { calls: 0, byTag: {} },
    appendChild: { calls: 0, changed: 0, byTarget: {} },
    insertBefore: { calls: 0, changed: 0, byTarget: {} },
    removeChild: { calls: 0, changed: 0, byTarget: {} },
    replaceChildren: { calls: 0, changed: 0, byTarget: {} },
  };

  var textContentStats = { calls: 0, changed: 0, unchanged: 0, byTarget: {} };
  var classListStats = {
    add: { calls: 0, changed: 0, byTarget: {}, byToken: {} },
    remove: { calls: 0, changed: 0, byTarget: {}, byToken: {} },
    toggle: { calls: 0, changed: 0, byTarget: {}, byToken: {} },
    replace: { calls: 0, changed: 0, byTarget: {}, byToken: {} },
  };
  var styleStats = { calls: 0, changed: 0, unchanged: 0, byProp: {}, byTarget: {}, customByTarget: {} };
  var setAttrStats = { calls: 0, changed: 0, unchanged: 0, byAttr: {}, byTarget: {}, attrByTarget: {} };
  var removeAttrStats = { calls: 0, changed: 0, unchanged: 0, byAttr: {}, byTarget: {} };

  var ringItems = new Array(ringCapacity);
  var ringHead = 0;
  var ringSize = 0;
  var ringPushed = 0;
  var ringOverwritten = 0;
  var textCharsUsed = 0;
  var textOmittedCount = 0;
  var seq = 0;

  var mutations = {
    records: 0,
    addedNodes: 0,
    removedNodes: 0,
    addedElements: 0,
    removedElements: 0,
    addedTexts: 0,
    removedTexts: 0,
    attrMutations: 0,
    charDataMutations: 0,
    attributeNames: {},
    attrNameOverflow: 0,
    buckets: new Array(rafBucketCapacity),
    bucketHead: 0,
    bucketSize: 0,
    bucketPushed: 0,
    bucketOverwritten: 0,
  };
  var pending = {
    addedNodes: 0,
    removedNodes: 0,
    addedElements: 0,
    removedElements: 0,
    addedTexts: 0,
    removedTexts: 0,
    attrMutations: 0,
    charDataMutations: 0,
    markupWrites: 0,
    rafScheduled: false,
  };
  var flushFrameId = 0;

  var marks = [];

  function pushRing(rec) {
    ringPushed += 1;
    if (ringSize >= ringCapacity) ringOverwritten += 1;
    ringItems[ringHead] = rec;
    ringHead = (ringHead + 1) % ringCapacity;
    if (ringSize < ringCapacity) ringSize += 1;
  }

  function recordMarkup(kind, el, str, changed, extra) {
    seq += 1;
    var ctr = counters[kind];
    var clipped = str.length > maxTextLen;
    var text = clipped ? str.slice(0, maxTextLen) : str;
    var omitted = false;
    if (clipped) ctr.truncated += 1;
    if (textCharsUsed + text.length > textBudgetChars) {
      text = '';
      omitted = true;
      textOmittedCount += 1;
      ctr.textOmitted += 1;
    } else {
      textCharsUsed += text.length;
    }
    var rec = {
      seq: seq,
      t: nowT(),
      kind: kind,
      target: targetInfo(el),
      len: str.length,
      truncated: clipped,
      textOmitted: omitted,
      changed: Boolean(changed),
      stack: captureStack(),
      text: text,
    };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) rec[k] = extra[k];
      }
    }
    pushRing(rec);
    pending.markupWrites += 1;
    scheduleFlush();
    return rec;
  }

  function scheduleFlush() {
    if (pending.rafScheduled) return;
    pending.rafScheduled = true;
    requestAnimationFrame(m0bFlushRaf);
  }

  function m0bFlushRaf() {
    pending.rafScheduled = false;
    var any = pending.addedNodes || pending.removedNodes || pending.attrMutations || pending.charDataMutations || pending.markupWrites;
    if (any) {
      flushFrameId += 1;
      var bucket = {
        frame: flushFrameId,
        t: nowT(),
        addedNodes: pending.addedNodes,
        removedNodes: pending.removedNodes,
        addedElements: pending.addedElements,
        removedElements: pending.removedElements,
        addedTexts: pending.addedTexts,
        removedTexts: pending.removedTexts,
        attrMutations: pending.attrMutations,
        charDataMutations: pending.charDataMutations,
        markupWrites: pending.markupWrites,
      };
      mutations.bucketPushed += 1;
      if (mutations.bucketSize >= rafBucketCapacity) mutations.bucketOverwritten += 1;
      mutations.buckets[mutations.bucketHead] = bucket;
      mutations.bucketHead = (mutations.bucketHead + 1) % rafBucketCapacity;
      if (mutations.bucketSize < rafBucketCapacity) mutations.bucketSize += 1;
    }
    pending.addedNodes = 0;
    pending.removedNodes = 0;
    pending.addedElements = 0;
    pending.removedElements = 0;
    pending.addedTexts = 0;
    pending.removedTexts = 0;
    pending.attrMutations = 0;
    pending.charDataMutations = 0;
    pending.markupWrites = 0;
  }

  function m0bOnMutations(list) {
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      mutations.records += 1;
      if (m.type === 'childList') {
        var added = m.addedNodes;
        var removed = m.removedNodes;
        pending.addedNodes += added.length;
        mutations.addedNodes += added.length;
        pending.removedNodes += removed.length;
        mutations.removedNodes += removed.length;
        for (var j = 0; j < added.length; j++) {
          var ant = added[j].nodeType;
          if (ant === 1) {
            pending.addedElements += 1;
            mutations.addedElements += 1;
          } else if (ant === 3) {
            pending.addedTexts += 1;
            mutations.addedTexts += 1;
          }
        }
        for (var k = 0; k < removed.length; k++) {
          var rnt = removed[k].nodeType;
          if (rnt === 1) {
            pending.removedElements += 1;
            mutations.removedElements += 1;
          } else if (rnt === 3) {
            pending.removedTexts += 1;
            mutations.removedTexts += 1;
          }
        }
      } else if (m.type === 'attributes') {
        mutations.attrMutations += 1;
        pending.attrMutations += 1;
        var an = String(m.attributeName || '');
        if (Object.prototype.hasOwnProperty.call(mutations.attributeNames, an)) {
          mutations.attributeNames[an] += 1;
        } else if (Object.keys(mutations.attributeNames).length < 200) {
          mutations.attributeNames[an] = 1;
        } else {
          mutations.attrNameOverflow += 1;
        }
      } else if (m.type === 'characterData') {
        mutations.charDataMutations += 1;
        pending.charDataMutations += 1;
      }
    }
    scheduleFlush();
  }

  function startObserver() {
    if (observer || !document.documentElement) return false;
    try {
      observer = new MutationObserver(m0bOnMutations);
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeOldValue: false,
        characterDataOldValue: false,
      });
      observerStartedAtMs = nowT();
      return true;
    } catch (e) {
      wrapErrors.push('MutationObserver: ' + String(e && e.message ? e.message : e));
      return false;
    }
  }

  var lastInnerMap = new WeakMap();
  var lastAdjacentMap = new WeakMap();
  var tokenOwner = new WeakMap();
  var styleOwner = new WeakMap();

  try {
    var innerDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (innerDesc && typeof innerDesc.set === 'function' && innerDesc.configurable) {
      var origInnerSet = innerDesc.set;
      var m0bInnerHtmlSet = function (value) {
        var str = value == null ? '' : String(value);
        var c = counters.innerHTML;
        c.calls += 1;
        c.bytes += str.length;
        var prev = lastInnerMap.get(this);
        var changed = prev === undefined ? true : prev !== str;
        lastInnerMap.set(this, str);
        if (changed) c.changed += 1;
        else c.unchanged += 1;
        if (str.length === 0) c.empty += 1;
        recordMarkup('innerHTML', this, str, changed);
        return origInnerSet.call(this, value);
      };
      Object.defineProperty(Element.prototype, 'innerHTML', {
        get: innerDesc.get,
        set: m0bInnerHtmlSet,
        enumerable: innerDesc.enumerable,
        configurable: true,
      });
      installed.innerHTML = true;
    } else {
      wrapErrors.push('innerHTML descriptor unavailable');
    }
  } catch (e) {
    wrapErrors.push('innerHTML: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origInsertAdjacent = Element.prototype.insertAdjacentHTML;
    if (typeof origInsertAdjacent === 'function') {
      Element.prototype.insertAdjacentHTML = function m0bInsertAdjacentHTML(position, text) {
        var str = text == null ? '' : String(text);
        var c = counters.insertAdjacentHTML;
        c.calls += 1;
        c.bytes += str.length;
        var prev = lastAdjacentMap.get(this);
        var changed = prev === undefined ? true : prev !== str;
        lastAdjacentMap.set(this, str);
        if (changed) c.changed += 1;
        else c.unchanged += 1;
        if (str.length === 0) c.empty += 1;
        recordMarkup('insertAdjacentHTML', this, str, changed, { position: String(position) });
        return origInsertAdjacent.apply(this, arguments);
      };
      installed.insertAdjacentHTML = true;
    }
  } catch (e) {
    wrapErrors.push('insertAdjacentHTML: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origCreateElement = Document.prototype.createElement;
    Document.prototype.createElement = function m0bCreateElement(tagName) {
      var c = counters.createElement;
      c.calls += 1;
      bumpAgg(c.byTag, String(tagName == null ? '' : tagName).toLowerCase(), false);
      return origCreateElement.apply(this, arguments);
    };
    installed.createElement = true;
  } catch (e) {
    wrapErrors.push('createElement: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origCreateElementNS = Document.prototype.createElementNS;
    Document.prototype.createElementNS = function m0bCreateElementNS(ns, tagName) {
      var c = counters.createElementNS;
      c.calls += 1;
      bumpAgg(c.byTag, String(tagName == null ? '' : tagName).toLowerCase(), false);
      return origCreateElementNS.apply(this, arguments);
    };
    installed.createElementNS = true;
  } catch (e) {
    wrapErrors.push('createElementNS: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origAppendChild = Node.prototype.appendChild;
    Node.prototype.appendChild = function m0bAppendChild(node) {
      var wasLast = Boolean(node && node.parentNode === this && this.lastChild === node);
      var res = origAppendChild.apply(this, arguments);
      var changed = !wasLast;
      var c = counters.appendChild;
      c.calls += 1;
      if (changed) c.changed += 1;
      bumpAgg(c.byTarget, targetKey(this), changed);
      return res;
    };
    installed.appendChild = true;
  } catch (e) {
    wrapErrors.push('appendChild: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origInsertBefore = Node.prototype.insertBefore;
    Node.prototype.insertBefore = function m0bInsertBefore(node, refNode) {
      var noop = Boolean(node && node.parentNode === this && node.nextSibling === refNode);
      var res = origInsertBefore.apply(this, arguments);
      var changed = !noop;
      var c = counters.insertBefore;
      c.calls += 1;
      if (changed) c.changed += 1;
      bumpAgg(c.byTarget, targetKey(this), changed);
      return res;
    };
    installed.insertBefore = true;
  } catch (e) {
    wrapErrors.push('insertBefore: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origRemoveChild = Node.prototype.removeChild;
    Node.prototype.removeChild = function m0bRemoveChild(node) {
      var res = origRemoveChild.apply(this, arguments);
      var c = counters.removeChild;
      c.calls += 1;
      c.changed += 1;
      bumpAgg(c.byTarget, targetKey(this), true);
      return res;
    };
    installed.removeChild = true;
  } catch (e) {
    wrapErrors.push('removeChild: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origReplaceChildren = Node.prototype.replaceChildren;
    if (typeof origReplaceChildren === 'function') {
      Node.prototype.replaceChildren = function m0bReplaceChildren() {
        var beforeCount = this.childNodes ? this.childNodes.length : 0;
        var res = origReplaceChildren.apply(this, arguments);
        var changed = beforeCount > 0 || arguments.length > 0;
        var c = counters.replaceChildren;
        c.calls += 1;
        if (changed) c.changed += 1;
        bumpAgg(c.byTarget, targetKey(this), changed);
        return res;
      };
      installed.replaceChildren = true;
    }
  } catch (e) {
    wrapErrors.push('replaceChildren: ' + String(e && e.message ? e.message : e));
  }

  try {
    var tcDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    if (tcDesc && typeof tcDesc.get === 'function' && typeof tcDesc.set === 'function' && tcDesc.configurable) {
      var origTcGet = tcDesc.get;
      var origTcSet = tcDesc.set;
      var m0bTextContentSet = function (value) {
        var str = value == null ? '' : String(value);
        var isElement = this.nodeType === 1;
        var leaf = isElement ? this.childElementCount === 0 : true;
        var prev;
        if (isElement && !leaf && this.childElementCount > 100) prev = undefined;
        else {
          try {
            prev = origTcGet.call(this);
          } catch (e) {
            prev = undefined;
          }
        }
        var changed = prev === undefined ? true : prev !== str;
        var c = textContentStats;
        c.calls += 1;
        if (changed) c.changed += 1;
        else c.unchanged += 1;
        var entry = bumpAgg(c.byTarget, targetKey(this), changed, { leaf: leaf });
        return origTcSet.call(this, value);
      };
      Object.defineProperty(Node.prototype, 'textContent', {
        get: origTcGet,
        set: m0bTextContentSet,
        enumerable: tcDesc.enumerable,
        configurable: true,
      });
      installed.textContent = true;
    } else {
      wrapErrors.push('textContent descriptor unavailable');
    }
  } catch (e) {
    wrapErrors.push('textContent: ' + String(e && e.message ? e.message : e));
  }

  try {
    var clDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'classList');
    if (clDesc && typeof clDesc.get === 'function' && clDesc.configurable) {
      var origClGet = clDesc.get;
      Object.defineProperty(Element.prototype, 'classList', {
        get: function m0bClassListGet() {
          var list = origClGet.call(this);
          if (list && typeof list === 'object') tokenOwner.set(list, this);
          return list;
        },
        set: clDesc.set,
        enumerable: clDesc.enumerable,
        configurable: true,
      });
      installed.classListGetter = true;
    }
  } catch (e) {
    wrapErrors.push('classList getter: ' + String(e && e.message ? e.message : e));
  }

  function wrapClassListMethod(method) {
    try {
      var orig = DOMTokenList.prototype[method];
      if (typeof orig !== 'function') return;
      DOMTokenList.prototype[method] = function m0bClassListCall() {
        var owner = tokenOwner.get(this) || null;
        var before = '';
        try {
          before = String(this.value || '');
        } catch (e) {
          before = '';
        }
        var stats = classListStats[method];
        stats.calls += 1;
        var res = orig.apply(this, arguments);
        var after = '';
        try {
          after = String(this.value || '');
        } catch (e) {
          after = '';
        }
        var changed = before !== after;
        if (changed) stats.changed += 1;
        var key = owner ? targetKey(owner) : '#tokenlist';
        bumpAgg(stats.byTarget, key, changed);
        var tok = method === 'replace'
          ? String(arguments[0] == null ? '' : arguments[0]) + '->' + String(arguments[1] == null ? '' : arguments[1])
          : String(arguments[0] == null ? '' : arguments[0]);
        bumpAgg(stats.byToken, tok, changed);
        return res;
      };
      installed['classList.' + method] = true;
    } catch (e) {
      wrapErrors.push('classList.' + method + ': ' + String(e && e.message ? e.message : e));
    }
  }
  wrapClassListMethod('add');
  wrapClassListMethod('remove');
  wrapClassListMethod('toggle');
  wrapClassListMethod('replace');

  function wrapStyleGetter(proto, name) {
    if (!proto) return;
    try {
      var d = Object.getOwnPropertyDescriptor(proto, 'style');
      if (!d || typeof d.get !== 'function' || !d.configurable) return;
      var g = d.get;
      Object.defineProperty(proto, 'style', {
        get: function m0bStyleGet() {
          var s = g.call(this);
          if (s && typeof s === 'object') styleOwner.set(s, this);
          return s;
        },
        set: d.set,
        enumerable: d.enumerable,
        configurable: true,
      });
      installed['styleGetter.' + name] = true;
    } catch (e) {
      wrapErrors.push('style getter ' + name + ': ' + String(e && e.message ? e.message : e));
    }
  }
  wrapStyleGetter(globalThis.HTMLElement && HTMLElement.prototype, 'HTMLElement');
  wrapStyleGetter(globalThis.SVGElement && SVGElement.prototype, 'SVGElement');

  try {
    var origSetProperty = CSSStyleDeclaration.prototype.setProperty;
    if (typeof origSetProperty === 'function') {
      CSSStyleDeclaration.prototype.setProperty = function m0bSetProperty(prop, value, priority) {
        var name = String(prop == null ? '' : prop);
        var before = '';
        try {
          before = String(this.getPropertyValue(name));
        } catch (e) {
          before = '';
        }
        var res = origSetProperty.apply(this, arguments);
        var after = '';
        try {
          after = String(this.getPropertyValue(name));
        } catch (e) {
          after = '';
        }
        var changed = before !== after;
        var c = styleStats;
        c.calls += 1;
        if (changed) c.changed += 1;
        else c.unchanged += 1;
        bumpAgg(c.byProp, name, changed);
        var owner = styleOwner.get(this) || null;
        var key = owner ? targetKey(owner) : '#style';
        bumpAgg(c.byTarget, key, changed);
        if (name.indexOf('--') === 0) bumpAgg(c.customByTarget, name + '@' + key, changed);
        return res;
      };
      installed.styleSetProperty = true;
    }
  } catch (e) {
    wrapErrors.push('style.setProperty: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origSetAttribute = Element.prototype.setAttribute;
    if (typeof origSetAttribute === 'function') {
      Element.prototype.setAttribute = function m0bSetAttribute(name, value) {
        var attrName = String(name == null ? '' : name).toLowerCase();
        var before = null;
        try {
          before = this.getAttribute(name);
        } catch (e) {
          before = null;
        }
        var res = origSetAttribute.apply(this, arguments);
        var after = null;
        try {
          after = this.getAttribute(name);
        } catch (e) {
          after = null;
        }
        var changed = before !== after;
        var c = setAttrStats;
        c.calls += 1;
        if (changed) c.changed += 1;
        else c.unchanged += 1;
        bumpAgg(c.byAttr, attrName, changed);
        var key = targetKey(this);
        bumpAgg(c.byTarget, key, changed);
        bumpAgg(c.attrByTarget, attrName + '@' + key, changed);
        return res;
      };
      installed.setAttribute = true;
    }
  } catch (e) {
    wrapErrors.push('setAttribute: ' + String(e && e.message ? e.message : e));
  }

  try {
    var origRemoveAttribute = Element.prototype.removeAttribute;
    if (typeof origRemoveAttribute === 'function') {
      Element.prototype.removeAttribute = function m0bRemoveAttribute(name) {
        var attrName = String(name == null ? '' : name).toLowerCase();
        var before = null;
        try {
          before = this.getAttribute(name);
        } catch (e) {
          before = null;
        }
        var res = origRemoveAttribute.apply(this, arguments);
        var after = null;
        try {
          after = this.getAttribute(name);
        } catch (e) {
          after = null;
        }
        var changed = before !== null && before !== after;
        var c = removeAttrStats;
        c.calls += 1;
        if (changed) c.changed += 1;
        else c.unchanged += 1;
        bumpAgg(c.byAttr, attrName, changed);
        bumpAgg(c.byTarget, targetKey(this), changed);
        return res;
      };
      installed.removeAttribute = true;
    }
  } catch (e) {
    wrapErrors.push('removeAttribute: ' + String(e && e.message ? e.message : e));
  }

  if (!startObserver()) {
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (startObserver() || tries >= 200) clearInterval(timer);
    }, 5);
    try {
      document.addEventListener('DOMContentLoaded', function () {
        startObserver();
      }, { once: true });
    } catch (e) {
      wrapErrors.push('DOMContentLoaded observer hook: ' + String(e && e.message ? e.message : e));
    }
  }

  function mark(label) {
    if (marks.length >= 1000) marks.shift();
    marks.push({ label: sliceText(label == null ? '' : label, 120), t: nowT(), epochMs: Date.now() });
  }

  function orderedBuckets() {
    var out = [];
    if (mutations.bucketSize < rafBucketCapacity) {
      for (var i = 0; i < mutations.bucketSize; i++) out.push(mutations.buckets[i]);
    } else {
      for (var j = 0; j < rafBucketCapacity; j++) out.push(mutations.buckets[(mutations.bucketHead + j) % rafBucketCapacity]);
    }
    return out;
  }

  function orderedRing() {
    var out = [];
    if (ringSize < ringCapacity) {
      for (var i = 0; i < ringSize; i++) out.push(ringItems[i]);
    } else {
      for (var j = 0; j < ringCapacity; j++) out.push(ringItems[(ringHead + j) % ringCapacity]);
    }
    return out;
  }

  function snapshot(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var includeRing = opts.includeRing !== false;
    var includeBuckets = opts.includeBuckets !== false;
    var m = {
      records: mutations.records,
      addedNodes: mutations.addedNodes,
      removedNodes: mutations.removedNodes,
      addedElements: mutations.addedElements,
      removedElements: mutations.removedElements,
      addedTexts: mutations.addedTexts,
      removedTexts: mutations.removedTexts,
      attrMutations: mutations.attrMutations,
      charDataMutations: mutations.charDataMutations,
      attributeNames: mutations.attributeNames,
      attrNameOverflow: mutations.attrNameOverflow,
      bucketPushed: mutations.bucketPushed,
      bucketOverwritten: mutations.bucketOverwritten,
      buckets: includeBuckets ? orderedBuckets() : [],
    };
    return {
      probeVersion: probeVersion,
      config: {
        ringCapacity: ringCapacity,
        maxTextLen: maxTextLen,
        textBudgetChars: textBudgetChars,
        maxStackFrames: maxStackFrames,
        maxStackLineLen: maxStackLineLen,
        maxAggKeys: maxAggKeys,
        rafBucketCapacity: rafBucketCapacity,
      },
      meta: {
        href: location.href,
        title: document.title,
        readyState: document.readyState,
        startedAtMs: startedAtMs,
        nowT: nowT(),
        userAgent: navigator.userAgent,
        dpr: globalThis.devicePixelRatio,
        innerWidth: globalThis.innerWidth,
        innerHeight: globalThis.innerHeight,
        timeOrigin: globalThis.performance && performance.timeOrigin ? performance.timeOrigin : null,
      },
      install: {
        installed: installed,
        wrapErrors: wrapErrors.slice(),
        observerActive: Boolean(observer),
        observerStartedAtMs: observerStartedAtMs,
      },
      counters: counters,
      textContent: textContentStats,
      classList: classListStats,
      styleSetProperty: styleStats,
      setAttribute: setAttrStats,
      removeAttribute: removeAttrStats,
      mutations: m,
      ring: {
        capacity: ringCapacity,
        pushed: ringPushed,
        size: ringSize,
        overwritten: ringOverwritten,
        textCharsUsed: textCharsUsed,
        textOmitted: textOmittedCount,
        records: includeRing ? orderedRing() : [],
      },
      marks: marks.slice(),
    };
  }

  function reset() {
    t0 = performance.now();
    startedAtMs = Date.now();
    observerStartedAtMs = null;
    lastInnerMap = new WeakMap();
    lastAdjacentMap = new WeakMap();
    ringHead = 0;
    ringSize = 0;
    ringPushed = 0;
    ringOverwritten = 0;
    textCharsUsed = 0;
    textOmittedCount = 0;
    seq = 0;
    marks.length = 0;
    function resetGroup(obj) {
      for (var k in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
        var v = obj[k];
        if (typeof v === 'number') obj[k] = 0;
        else if (v && typeof v === 'object' && !Array.isArray(v)) {
          for (var p in v) {
            if (Object.prototype.hasOwnProperty.call(v, p)) delete v[p];
          }
        }
      }
    }
    resetGroup(counters.innerHTML);
    resetGroup(counters.insertAdjacentHTML);
    resetGroup(counters.createElement);
    resetGroup(counters.createElementNS);
    resetGroup(counters.appendChild);
    resetGroup(counters.insertBefore);
    resetGroup(counters.removeChild);
    resetGroup(counters.replaceChildren);
    resetGroup(textContentStats);
    for (var cm in classListStats) {
      if (Object.prototype.hasOwnProperty.call(classListStats, cm)) resetGroup(classListStats[cm]);
    }
    resetGroup(styleStats);
    resetGroup(setAttrStats);
    resetGroup(removeAttrStats);
    resetGroup(mutations);
    mutations.records = 0;
    mutations.buckets = new Array(rafBucketCapacity);
    mutations.bucketHead = 0;
    mutations.bucketSize = 0;
    mutations.bucketPushed = 0;
    mutations.bucketOverwritten = 0;
    pending.addedNodes = 0;
    pending.removedNodes = 0;
    pending.addedElements = 0;
    pending.removedElements = 0;
    pending.addedTexts = 0;
    pending.removedTexts = 0;
    pending.attrMutations = 0;
    pending.charDataMutations = 0;
    pending.markupWrites = 0;
    flushFrameId = 0;
    ringItems = new Array(ringCapacity);
  }

  globalThis.__m0bProbe = {
    version: probeVersion,
    snapshot: snapshot,
    reset: reset,
    mark: mark,
    status: function () {
      return {
        version: probeVersion,
        installed: Object.keys(installed),
        wrapErrors: wrapErrors.slice(),
        observerActive: Boolean(observer),
        observerStartedAtMs: observerStartedAtMs,
        ringSize: ringSize,
        ringPushed: ringPushed,
        ringOverwritten: ringOverwritten,
        innerHtmlCalls: counters.innerHTML.calls,
        nowT: nowT(),
      };
    },
  };
}
