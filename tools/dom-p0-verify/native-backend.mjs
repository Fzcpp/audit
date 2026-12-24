// Native Chromium DOM backend for the Oracle arm.
// Runs entirely inside page.evaluate on Tencent Cloud Chromium 140.
// Only this file touches real browser globals (window/document/MutationObserver).

import { canonicalizeOuterHtml, nodeTextContent } from './serializer.mjs';
import { makeNodePathResolver } from './plan-executor.mjs';

export function createNativeBackend(deps = {}) {
  const win = deps.window || window;
  const doc = deps.document || document;
  const MOClass = deps.MutationObserver || win.MutationObserver;
  const round2 = (v) => Math.round(Number(v) * 100) / 100;

  return {
    name: 'chrome-native',
    armMode: 'chrome-native',

    createContext(_ctx, plan) {
      const root = doc.createElement('div');
      root.setAttribute('data-uid', 'dom-p0-root');
      if (doc.body) {
        doc.body.style.margin = '0';
        doc.body.style.padding = '0';
        doc.body.appendChild(root);
      }
      const named = new Map([['$root', root]]);
      const fnMap = new Map();
      const events = [];
      const steps = [];
      const moBatches = [];
      const checkpoints = [];
      const errors = [];
      const ctx = {
        plan,
        rootHandle: root,
        bodyHandle: doc.body || null,
        named,
        fnMap,
        handlers: new Map(),
        listeners: [],
        events,
        steps,
        moBatches,
        moRecordCount: 0,
        checkpoints,
        errors,
        reusedEvents: new Map(),
        pathOf: makeNodePathResolver(
          root,
          (n) => n.parentNode || null,
          (n) => n.nodeType === 3,
          (n) => (n.nodeType === 3 ? '#text' : n.tagName),
          (n) => n.childNodes,
        ),
        resolveNode(ref) {
          if (ref === null || ref === undefined) return root;
          if (typeof ref === 'object') return ref;
          if (named.has(ref)) return named.get(ref);
          throw new Error(`Unknown node ref: ${String(ref)}`);
        },
        nameNode(label, nodeOrList) {
          named.set(label, nodeOrList);
        },
        readCheckedIfInput(el) {
          if (el && el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return !!el.checked;
          return undefined;
        },
      };

      ctx.mo = new MOClass((records) => {
        ctx.moRecordCount += records.length;
        const batch = records.map((r) => {
          const item = {
            type: r.type,
            targetPath: ctx.pathOf(r.target),
            addedCount: r.addedNodes ? r.addedNodes.length : 0,
            removedCount: r.removedNodes ? r.removedNodes.length : 0,
          };
          if (r.type === 'attributes') {
            item.attributeName = r.attributeName || '';
            if (r.oldValue !== null && r.oldValue !== undefined) item.oldValue = String(r.oldValue);
          }
          return item;
        });
        moBatches.push(batch);
      });
      ctx.mo.observe(root, {
        childList: true,
        attributes: true,
        characterData: true,
        subtree: true,
        attributeOldValue: true,
        characterDataOldValue: true,
      });
      return ctx;
    },

    describeBackend(ctx) {
      ctx.mo.disconnect();
      const root = ctx.rootHandle;
      if (root && root.parentNode) root.parentNode.removeChild(root);
      return { engine: 'chromium-dom', userAgentVersion: (navigator.userAgentData && navigator.userAgentData.brands)
        ? navigator.userAgentData.brands.map((b) => `${b.brand}:${b.version}`).join(',') : navigator.userAgent };
    },

    async checkpoint() {
      await Promise.resolve();
      await Promise.resolve();
    },

    tagNameOf(el) { return !el ? '' : (el.nodeType === 3 ? '#TEXT' : String(el.tagName)); },
    childCountOf(el) { return el && el.childNodes ? el.childNodes.length : 0; },

    createElement(_ctx, tag) {
      return doc.createElement(String(tag));
    },
    createTextNode(_ctx, text) {
      return doc.createTextNode(String(text));
    },
    appendChild(_ctx, p, c) { p.appendChild(c); },
    insertBefore(_ctx, p, c, before) { p.insertBefore(c, before || null); },
    removeChild(_ctx, p, c) {
      if (c.parentNode === p) p.removeChild(c);
      else if (c.parentNode) c.parentNode.removeChild(c);
    },
    queryFirst(_ctx, scope, selector) {
      if (!scope) return doc.querySelector(selector);
      return scope.querySelector(selector);
    },
    queryAll(_ctx, scope, selector) {
      if (!scope) return Array.from(doc.querySelectorAll(selector));
      return Array.from(scope.querySelectorAll(selector));
    },

    setAttribute(_ctx, el, name, value) { el.setAttribute(name, value); },
    removeAttribute(_ctx, el, name) { el.removeAttribute(name); },
    toggleAttribute(_ctx, el, name, force) {
      return force === undefined ? el.toggleAttribute(name) : el.toggleAttribute(name, !!force);
    },
    getAttribute(_ctx, el, name) {
      const v = el.getAttribute(name);
      return v === null ? null : String(v);
    },
    hasAttribute(_ctx, el, name) { return el.hasAttribute(name); },
    attributesOf(_ctx, el) {
      const out = {};
      for (const k of el.getAttributeNames()) {
        if (k === 'class' || k === 'style' || k === 'data-uid') continue;
        out[k] = el.getAttribute(k);
      }
      const c = el.getAttribute('class');
      if (c !== null) {
        const toks = c.split(/[\t\n\f\r ]+/).filter(Boolean);
        if (toks.length) out.class = toks.join(' ');
      }
      return out;
    },

    datasetSet(_ctx, el, key, value) { el.dataset[key] = String(value); },
    datasetDelete(_ctx, el, key) { delete el.dataset[key]; return true; },
    datasetGet(_ctx, el, key) {
      const v = el.dataset[key];
      return v === undefined ? null : String(v);
    },
    datasetHas(_ctx, el, key) { return Object.prototype.hasOwnProperty.call(el.dataset, key); },
    datasetKeys(_ctx, el) { return Object.keys(el.dataset).sort(); },
    datasetIdentitySame(_ctx, el) { return el.dataset === el.dataset; },
    datasetOf(_ctx, el) {
      const out = {};
      for (const k of Object.keys(el.dataset)) out[k] = String(el.dataset[k]);
      return out;
    },

    classList(_ctx, el, method, args, via) {
      if (via === 'guarded' && el.classList) {
        return el.classList[method](...args);
      }
      return el.classList[method](...args);
    },
    classTokensOf(_ctx, el) {
      return el.classList ? Array.from(el.classList) : [];
    },
    readClassName(_ctx, el) { return String(el.className); },
    setClassName(_ctx, el, v) { el.className = String(v); },

    writeInnerHTML(_ctx, el, html) {
      el.innerHTML = String(html);
      return { handled: true, kind: 'native-innerHTML' };
    },
    flushCoalescer() {},
    flushBarriers() {},
    readInnerHTML(_ctx, el) {
      return canonicalizeOuterHtml(el.innerHTML);
    },
    readTextContent(_ctx, el) {
      return el.nodeType === 3 ? String(el.nodeValue) : nodeTextContent(el);
    },
    setTextContent(_ctx, el, value) {
      el.textContent = String(value);
    },
    checkTextNodePreserved(ctx, el) {
      const before = el.firstChild;
      const beforeText = el.textContent;
      el.textContent = beforeText;
      return el.firstChild === before;
    },
    readOuterHTML(_ctx, el) {
      return canonicalizeOuterHtml(el.outerHTML);
    },
    readDocumentRootOuterHTML(ctx) {
      return canonicalizeOuterHtml(doc.body ? doc.body.outerHTML : doc.documentElement.outerHTML);
    },

    addListener(ctx, el, type, fn, options, fnId) {
      const opts = options && typeof options === 'object' ? { ...options } : options;
      el.addEventListener(type, fn, opts);
      if (fnId) ctx.fnMap.set(fnId, fn);
      ctx.listeners.push({ el, type, fn, options: opts, fnId: fnId || null });
    },
    removeListener(ctx, el, type, fnOrId, options, handlerFnId) {
      let fn = null;
      if (typeof fnOrId === 'function') fn = fnOrId;
      const key = handlerFnId || (typeof fnOrId === 'string' ? fnOrId : null);
      if (key && ctx.fnMap.has(key)) fn = ctx.fnMap.get(key);
      if (!fn) return;
      const opts = options && typeof options === 'object' ? { capture: !!options.capture } : options;
      el.removeEventListener(type, fn, opts);
    },
    lookupListener(ctx, fnId) { return ctx.fnMap.get(fnId) || null; },

    setOnHandler(ctx, el, type, handler) {
      const prop = 'on' + String(type);
      if (!handler) {
        el[prop] = null;
        return;
      }
      ctx.fnMap.set('on:' + type + ':' + (handler.__bridgeFnId || ''), handler);
      el[prop] = handler;
    },

    dispatchEvent(ctx, el, init) {
      let ev;
      if (init.reuseKey && ctx.reusedEvents.has(init.reuseKey)) {
        ev = ctx.reusedEvents.get(init.reuseKey);
      } else {
        if (init.isMouseEvent) {
          ev = new win.MouseEvent(init.type, { bubbles: init.bubbles, cancelable: init.cancelable });
        } else {
          ev = new win.Event(init.type, { bubbles: init.bubbles, cancelable: init.cancelable });
        }
        if (init.reuseKey) ctx.reusedEvents.set(init.reuseKey, ev);
      }
      const ret = el.dispatchEvent(ev);
      ctx.lastEventObject = ev;
      ctx.lastEventWasMouse = !!init.isMouseEvent;
      return ret;
    },
    readEventCancelBubbleAfter(ctx) {
      if (!ctx.lastEventObject) return null;
      // Only meaningful for explicitly constructed Event/MouseEvent (not .click())
      return !!ctx.lastEventObject.cancelBubble;
    },

    click(_ctx, el, mode) {
      if (mode === 'mouseEvent') {
        el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
      } else if (mode === 'event') {
        el.dispatchEvent(new win.Event('click', { bubbles: true, cancelable: true }));
      } else {
        el.click();
      }
    },
    mouseClick(ctx, el, step) {
      if (step.disabledFlagBefore) el.disabled = false;
      return el.click();
    },

    getChecked(_ctx, el) { return !!el.checked; },
    setChecked(_ctx, el, v) { el.checked = !!v; },
    getValue(_ctx, el) { return String(el.value); },
    setValue(_ctx, el, v) { el.value = String(v); },
    setDisabled(_ctx, el, v) { el.disabled = !!v; },
    readDisabled(_ctx, el) { return el.disabled === true; },
    readTypeOfInput(_ctx, el) { return el.tagName === 'INPUT' ? String(el.type) : ''; },
    setInputType(_ctx, el, v) { el.type = String(v); },

    setSrc(_ctx, el, value) {
      el.setAttribute('src', String(value));
    },
    getSrc(_ctx, el) {
      return el.getAttribute('src');
    },

    geometry(_ctx, el, opts) {
      const r = el.getBoundingClientRect();
      const out = {
        x: round2(r.x), y: round2(r.y), width: round2(r.width), height: round2(r.height),
        top: round2(r.top), left: round2(r.left), right: round2(r.right), bottom: round2(r.bottom),
      };
      if (opts.offsets !== false) {
        out.offsetWidth = el.offsetWidth;
        out.offsetHeight = el.offsetHeight;
        out.offsetLeft = round2(el.offsetLeft);
        out.offsetTop = round2(el.offsetTop);
      }
      return out;
    },

    classifyGuardImpact(_ctx, el, name) {
      // Native reference has no layout-pool dirty classifier: report semantic presence & class tokens.
      return {
        present: el.hasAttribute(name),
        value: el.getAttribute(name),
        classTokens: el.classList ? Array.from(el.classList) : [],
      };
    },
    applyAttrDiff(_ctx, el, attrs) {
      const prev = {};
      for (const k of Object.keys(attrs)) {
        const v = el.getAttribute(k.toLowerCase());
        prev[k.toLowerCase()] = v === null ? null : String(v);
      }
      for (const k of Object.keys(attrs)) {
        if (attrs[k] === null || attrs[k] === undefined) el.removeAttribute(k);
        else el.setAttribute(k, String(attrs[k]));
      }
      const changedAttributes = Object.keys(attrs).map((k) => k.toLowerCase()).filter((k) => {
        const after = el.getAttribute(k);
        const prevVal = prev[k] === undefined ? null : prev[k];
        return prevVal !== after;
      }).sort();
      return { changedAttributes: Array.from(new Set(changedAttributes)) };
    },
  };
}

export function runNativePlanInPage(bridgeUrlMap, plan, runnerSourceText) {
  void bridgeUrlMap;
  void plan;
  void runnerSourceText;
  throw new Error('Use buildBrowserRunnerBundle() + page.evaluate(runnerBundle, plan) instead');
}
