// Bridge execution backends (run identically in Node and Chromium):
//
// armMode='pure-js-bridge-core'
//   - Storage base: pure-JS `UINode`-shaped host tree (`_children`, `attrs`, `_classes`,
//     `_id`, `_text`, `style._values`, `parentElement`/`parentNode`). No browser DOM.
//   - Event listeners & dispatch: events.mjs `addEventListenerW3C` / `removeEventListenerW3C`
//     / `dispatchEventW3C` / `setOnEventHandler` (NEVER host native addEventListener).
//   - Attribute/dataset/class writes: value-guards `setAttributeGuarded` / `removeAttributeGuarded`
//     / `createDataset` / `createGuardedClassList` / `setSrcGuarded` / `applyAttributeDiff`.
//   - innerHTML: `describeInnerHTMLInput` + `makeInnerHTMLInterceptor` (+ `parseTemplate` +
//     `planReconcile`); on bridge fallback (`handled:false`), a pure-JS HTML fragment parser
//     (using `src/reconcile/skeleton.mjs` tokenizer & `decodeHtmlEntities`) parses markup
//     into pure-JS host nodes. Pure-JS HTML serialization produces `innerHTML`/`outerHTML`.
//   - Host input activation layer (checkbox toggle + label forwarding + input/change
//     dispatch through `dispatchEventW3C`): models the host layer specified in
//     docs/05 §6.2.1 (`tree.js:4888-4964` contract kept alongside `events.mjs`).
//   - MutationObserver: pure-JS microtask-batched observer (`pure-mo.mjs`) recording
//     per-operation mutations on pure-JS nodes (Chrome MO semantics, NOT layout dirty).
//
// armMode='bridge-over-dom-adapter'
//   - Storage base: real Chromium DOM Elements wrapped in a UINode-shaped DOM storage
//     adapter (`dom-storage-adapter.mjs`) backed by live native DOM properties.
//   - Events, value-guards, innerHTML interceptor + reconcile run the EXACT SAME bridge
//     functions as pure-js-bridge-core above (never host native addEventListener for
//     synthetic dispatch; host native `MutationObserver` and native `getBoundingClientRect`
//     and native DOM `innerHTML` fallback come from the DOM storage base).
//   - Disclosed explicitly: this arm proves bridge guards / listener-registry + dispatch
//     wrappers / innerHTML bridge reconcile over a native DOM storage base — it does NOT
//     prove pure-JS HTML parsing or pure-JS serialization, which are only proven by
//     pure-js-bridge-core.

import {
  addEventListenerW3C,
  removeEventListenerW3C,
  setOnEventHandler,
  dispatchEventW3C,
} from '../../src/dom-bridge/events.mjs';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  createDataset,
  createGuardedClassList,
  parseClassTokens,
  setSrcGuarded,
  applyAttributeDiff,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  describeInnerHTMLInput,
  makeInnerHTMLInterceptor,
  coalesceSameFrameWrites,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { linkChildDirect, unlinkChildDirect } from '../../src/dom-bridge/attach-subtree.mjs';
import { parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';
import { makeHostFacade, createPureHtmlParser, parsePureGeometry as computePureGeometry } from './host-adapter.mjs';
import { createDomStorageAdapter } from './dom-storage-adapter.mjs';
import { createPureMutationObserver } from './pure-mo.mjs';
import {
  serializeNodeOuter,
  serializeNodeInner,
  canonicalizeOuterHtml,
  nodeTextContent,
} from './serializer.mjs';
import { makeNodePathResolver } from './plan-executor.mjs';

export function createBridgeBackend(armMode, deps = {}) {
  if (armMode !== 'pure-js-bridge-core' && armMode !== 'bridge-over-dom-adapter') {
    throw new Error(`Unknown bridge armMode: ${armMode}`);
  }
  const useDom = armMode === 'bridge-over-dom-adapter';
  const win = deps.window || (typeof window !== 'undefined' ? window : null);
  const doc = deps.document || (typeof document !== 'undefined' ? document : null);
  if (useDom && (!win || !doc)) {
    throw new Error('bridge-over-dom-adapter requires real DOM document/window (run inside Chromium)');
  }

  const domAdapter = useDom ? createDomStorageAdapter({ window: win, document: doc }) : null;
  const memFacade = makeHostFacade({});
  const pureParser = createPureHtmlParser(memFacade);
  const wrap = (node) => (useDom ? domAdapter.wrap(node) : node);
  const unwrap = (node) => (useDom ? domAdapter.unwrap(node) : node);

  const backend = {
    name: armMode,
    armMode,

    createContext(plan) {
      const events = [];
      const steps = [];
      const moBatches = [];
      const checkpoints = [];
      const errors = [];
      const named = new Map();
      const fnMap = new Map();
      const coalesceQueue = [];

      const rootDom = useDom ? doc.createElement('div') : null;
      let root;
      if (useDom) {
        rootDom.setAttribute('data-uid', 'dom-p0-root');
        if (doc.body) {
          doc.body.style.margin = '0';
          doc.body.style.padding = '0';
          doc.body.appendChild(rootDom);
        }
        root = wrap(rootDom);
      } else {
        root = memFacade.createElement('div');
        root._guardCtx = { useNativeDomMethods: false, deferDomEffectsToBridge: true };
      }
      named.set('$root', root);

      const ctx = {
        plan,
        rootHandle: root,
        rootDomHandle: rootDom,
        bodyHandle: useDom ? wrap(doc.body) : null,
        named,
        fnMap,
        handlers: new Map(),
        coalesceQueue,
        events,
        steps,
        moBatches,
        moRecordCount: 0,
        checkpoints,
        errors,
        reusedEvents: new Map(),
        bridgeDiagnostics: [],
        pathOf: makeNodePathResolver(
          root,
          (n) => n.parentNode || null,
          (n) => n.nodeType === 3,
          (n) => (n.nodeType === 3 ? '#text' : (n.nodeType === 8 ? '#comment' : n.tagName)),
          (n) => {
            if (Array.isArray(n._children) || typeof (n._children && n._children.length) === 'number') {
              return Array.from(n._children);
            }
            return [];
          },
        ),
        resolveNode(ref) {
          if (ref === null || ref === undefined) return root;
          if (typeof ref === 'object') return wrap(ref);
          if (named.has(ref)) return named.get(ref);
          throw new Error(`Unknown node ref: ${String(ref)}`);
        },
        nameNode(label, nodeOrList) {
          if (Array.isArray(nodeOrList)) named.set(label, nodeOrList.map(wrap));
          else named.set(label, wrap(nodeOrList));
        },
        readCheckedIfInput(el) {
          if (!el) return undefined;
          if (backend.tagNameOf(el).toUpperCase() !== 'INPUT') return undefined;
          const type = backend.readTypeOfInput(ctx, el).toLowerCase();
          if (type === 'checkbox' || type === 'radio') return !!backend.getChecked(ctx, el);
          return undefined;
        },
      };

      if (useDom) {
        const MO = deps.MutationObserver || win.MutationObserver;
        ctx.mo = new MO((records) => {
          ctx.moRecordCount += records.length;
          moBatches.push(records.map((r) => {
            const item = {
              type: r.type,
              targetPath: ctx.pathOf(wrap(r.target)),
              addedCount: r.addedNodes ? r.addedNodes.length : 0,
              removedCount: r.removedNodes ? r.removedNodes.length : 0,
            };
            if (r.type === 'attributes') {
              item.attributeName = r.attributeName || '';
              if (r.oldValue !== null && r.oldValue !== undefined) item.oldValue = String(r.oldValue);
            }
            return item;
          }));
        });
        ctx.mo.observe(rootDom, {
          childList: true, attributes: true, characterData: true, subtree: true, attributeOldValue: true, characterDataOldValue: true,
        });
      } else {
        ctx.pureMo = createPureMutationObserver(ctx);
        ctx.pureMo.attachTo(root);
      }

      const templateCache = new Map();
      const templateRegistry = {
        lookup(meta) {
          const fp = String(meta.skeletonFingerprint);
          if (!templateCache.has(fp)) {
            try {
              templateCache.set(fp, parseTemplate(fp));
            } catch {
              templateCache.set(fp, { fastEligible: false, ineligibleReason: 'parse-error' });
            }
          }
          return templateCache.get(fp);
        },
      };

      ctx.makeFreshNodeFromSpec = (spec) => makeFreshBridgeNode(ctx, spec);

      ctx.interceptor = makeInnerHTMLInterceptor({
        templateRegistry,
        reconcileFn: planReconcile,
        reconcileWorksOnVirtual: true,
        reconcileInputMode: 'virtual',
        adapter: {
          nodeFactory: (spec) => ctx.makeFreshNodeFromSpec(spec),
          createElement: (tag) => backend.createElement(ctx, tag),
          createTextNode: (t) => backend.createTextNode(ctx, t),
          valueGuardContext: getVgCtx(ctx),
        },
      });

      return ctx;
    },

    describeBackend(ctx) {
      if (ctx.mo) ctx.mo.disconnect();
      if (ctx.pureMo) ctx.pureMo.disconnect();
      const rootDom = unwrap(ctx.rootHandle);
      if (rootDom && rootDom.parentNode) rootDom.parentNode.removeChild(rootDom);
      return {
        armMode,
        eventEngine: 'events.mjs addEventListenerW3C / removeEventListenerW3C / dispatchEventW3C / setOnEventHandler',
        valueGuardEngine: 'value-guards.mjs setAttributeGuarded / removeAttributeGuarded / createDataset / createGuardedClassList / applyAttributeDiff',
        innerHtmlEngine: 'innerhtml-bridge.mjs describeInnerHTMLInput + makeInnerHTMLInterceptor (+ parseTemplate + planReconcile); fallback host parser: ' + (useDom ? 'native DOM innerHTML' : 'pure-JS fragment parser (tokenizeHtml + decodeHtmlEntities)'),
        storageBase: useDom ? 'native Chromium DOM wrapped in UINode-shaped live DOM adapter' : 'pure-JS UINode-shaped tree (no DOM globals)',
        activationLayer: 'host input activation layer (checkbox toggle + label forwarding + input/change dispatch via dispatchEventW3C)',
      };
    },

    async checkpoint(ctx) {
      await Promise.resolve();
      if (!useDom && ctx.pureMo) ctx.pureMo.flush();
      await Promise.resolve();
    },

    tagNameOf(el) {
      if (!el) return '';
      if (el.nodeType === 3) return '#TEXT';
      if (el.nodeType === 8) return '#COMMENT';
      return String(el.tagName || 'DIV');
    },
    childCountOf(el) {
      const kids = childrenOf(el);
      return kids.length;
    },

    createElement(ctx, tag) {
      if (useDom) return wrap(doc.createElement(String(tag)));
      const el = memFacade.createElement(String(tag).toLowerCase());
      el._guardCtx = getVgCtx(ctx);
      if (ctx.pureMo) ctx.pureMo.ensureNodeObserved(el);
      return el;
    },
    createTextNode(ctx, text) {
      if (useDom) return wrap(doc.createTextNode(String(text == null ? '' : text)));
      const t = memFacade.createTextNode(String(text == null ? '' : text));
      if (ctx.pureMo) ctx.pureMo.ensureNodeObserved(t);
      return t;
    },
    appendChild(ctx, p, c) {
      if (useDom) unwrap(p).appendChild(unwrap(c));
      else linkChildDirect(p, c);
    },
    insertBefore(ctx, p, c, before) {
      if (useDom) unwrap(p).insertBefore(unwrap(c), before ? unwrap(before) : null);
      else p.insertBefore(c, before || null);
    },
    removeChild(ctx, p, c) {
      if (useDom) {
        const cd = unwrap(c);
        if (cd && cd.parentNode) cd.parentNode.removeChild(cd);
      } else unlinkChildDirect(c);
    },

    queryFirst(ctx, scope, selector) {
      flushCoalesceBeforeQuery(ctx, scope || ctx.rootHandle);
      const s = scope || ctx.rootHandle;
      if (useDom) {
        const d = unwrap(s).querySelector(selector);
        return d ? wrap(d) : null;
      }
      return s.querySelector(selector);
    },
    queryAll(ctx, scope, selector) {
      flushCoalesceBeforeQuery(ctx, scope || ctx.rootHandle);
      const s = scope || ctx.rootHandle;
      if (useDom) return Array.from(unwrap(s).querySelectorAll(selector)).map(wrap);
      return s.querySelectorAll(selector);
    },

    setAttribute(ctx, el, name, value) {
      ctxCurrent = ctx;
      if (String(name).toLowerCase() === 'class') return runClassBatchOn(el, () => setAttributeGuarded(el, name, value, getVgCtx(ctx, el)), { type: 'set', value: String(value) });
      return setAttributeGuarded(el, name, value, getVgCtx(ctx, el));
    },
    removeAttribute(ctx, el, name) {
      ctxCurrent = ctx;
      if (String(name).toLowerCase() === 'class') return runClassBatchOn(el, () => removeAttributeGuarded(el, name, getVgCtx(ctx, el)), { type: 'remove' });
      return removeAttributeGuarded(el, name, getVgCtx(ctx, el));
    },
    toggleAttribute(ctx, el, name, force) {
      const has = backend.hasAttribute(ctx, el, name);
      const on = force === undefined ? !has : !!force;
      if (on && !has) backend.setAttribute(ctx, el, name, '');
      else if (!on && has) backend.removeAttribute(ctx, el, name);
      return on;
    },
    getAttribute(ctx, el, name) {
      const key = String(name).toLowerCase();
      const v = el.getAttribute(key);
      return v === undefined || v === null ? null : String(v);
    },
    hasAttribute(ctx, el, name) {
      return !!el.hasAttribute(String(name).toLowerCase());
    },
    attributesOf(ctx, el) {
      const out = {};
      if (!el) return out;
      const idVal = el._id !== undefined ? el._id : (backend.getAttribute(ctx, el, 'id') || '');
      if (idVal) out.id = String(idVal);
      if (useDom) {
        const d = unwrap(el);
        for (const k of d.getAttributeNames()) {
          if (k === 'id' || k === 'class' || k === 'style' || k === 'data-uid') continue;
          out[k] = d.getAttribute(k);
        }
        const c = d.getAttribute('class');
        if (c !== null) {
          const toks = c.split(/[\t\n\f\r ]+/).filter(Boolean);
          if (toks.length) out.class = toks.join(' ');
        }
      } else {
        for (const k of Object.keys(el.attrs || {}).sort()) {
          if (k === 'id' || k === 'class' || k === 'style' || k === 'data-uid') continue;
          if (el.attrs[k] !== undefined) out[k] = String(el.attrs[k]);
        }
        const clsRaw = classAttrRawOf(el);
        if (clsRaw !== undefined) {
          const toks = clsRaw.split(/[\t\n\f\r ]+/).filter(Boolean);
          if (toks.length) out.class = toks.join(' ');
        } else {
          const cls = backend.classTokensOf(ctx, el);
          if (cls.length) out.class = cls.join(' ');
        }
      }
      const sorted = {};
      for (const k of Object.keys(out).sort()) sorted[k] = out[k];
      return sorted;
    },

    datasetSet(ctx, el, key, value) {
      // Always exercise bridge `createDataset` Proxy traps (get/set/delete/has/ownKeys).
      // On DOM storage adapter, `node` is our wrapper — its `attrs` writes real DOM attributes.
      const ds = createDataset(el, getVgCtx(ctx, el));
      ds[key] = String(value);
    },
    datasetDelete(ctx, el, key) {
      const ds = createDataset(el, getVgCtx(ctx, el));
      delete ds[key];
      return true;
    },
    datasetGet(ctx, el, key) {
      const ds = createDataset(el, getVgCtx(ctx, el));
      const v = ds[key];
      return v === undefined ? null : String(v);
    },
    datasetHas(ctx, el, key) {
      const ds = createDataset(el, getVgCtx(ctx, el));
      return (key in ds);
    },
    datasetKeys(ctx, el) {
      const ds = createDataset(el, getVgCtx(ctx, el));
      return Object.keys(ds).sort();
    },
    datasetIdentitySame(ctx, el) {
      // Read `el.dataset` twice via property access (bridge dataset getter proxy / native DOM getter)
      // without calling createDataset ourselves — reflects real getter identity behavior.
      const ds1 = el.dataset;
      const ds2 = el.dataset;
      return ds1 === ds2;
    },
    datasetOf(ctx, el) {
      const ds = createDataset(el, getVgCtx(ctx, el));
      const out = {};
      for (const k of Object.keys(ds).sort()) out[k] = String(ds[k]);
      return out;
    },

    classList(ctx, el, method, args, via) {
      // Call bridge createGuardedClassList directly WITHOUT any harness pre-validation.
      // Whatever the bridge throws (or does not throw / partially applies) is measured as-is.
      const guard = createGuardedClassList(el, getVgCtx(ctx, el));
      ctxCurrent = ctx;
      const listArgs = Array.isArray(args) ? args : [];
      const hint = useDom ? null : classListUpdateHint(el, method, listArgs);
      const invoke = () => {
        try {
          return guard[method](...listArgs);
        } catch (err) {
          if (hint) hint.failed = true;
          throw err;
        }
      };
      const result = runClassBatchOn(el, invoke, hint);
      if (result && typeof result === 'object' && 'changed' in result) return undefined;
      return result;
    },
    classTokensOf(ctx, el) {
      if (!el) return [];
      if (el._classes) {
        if (typeof el._classes[Symbol.iterator] === 'function') return Array.from(el._classes, String);
      }
      return parseClassTokens(el.className || '');
    },
    readClassName(ctx, el) {
      if (useDom) return String(unwrap(el).className);
      const raw = classAttrRawOf(el);
      if (raw !== undefined) return raw;
      return backend.classTokensOf(ctx, el).join(' ');
    },
    setClassName(ctx, el, value) {
      backend.setAttribute(ctx, el, 'class', String(value));
    },

    writeInnerHTML(ctx, el, html, options = {}) {
      const str = html == null ? '' : String(html);
      if (options.coalesce) {
        ctx.coalesceQueue.push({ el, html: str });
        return { handled: true, kind: 'coalesced-queued' };
      }

      const desc = describeInnerHTMLInput(str, undefined, {});
      const res = ctx.interceptor(el, str, undefined, {});

      if (res && res.handled === true) {
        return {
          ...res,
          handled: true,
          descKind: desc.kind,
        };
      }

      // Bridge fallback path (handled:false, fallback:'parseFragment' etc.):
      // Host L3 fallback runs — native DOM innerHTML in DOM-adapter mode, pure-JS HTML
      // fragment parser in pure-JS bridge-core mode (no browser DOM used).
      if (useDom) {
        unwrap(el).innerHTML = str;
      } else {
        // Use bridge interceptor's host textContent clear contract + pure fragment parser
        const targetDomFree = el;
        targetDomFree.textContent = '';
        const nodes = pureParser.parseFragment(backend.tagNameOf(el), str);
        for (const n of nodes) linkChildDirect(targetDomFree, n);
      }
      return {
        handled: true,
        kind: 'bridge-fallback-host-parser',
        fallback: res ? (res.fallback || res.reason || 'miss') : 'direct',
        descKind: desc.kind,
      };
    },

    readInnerHTML(ctx, el) {
      flushCoalesceBeforeQuery(ctx, el);
      if (useDom) return canonicalizeOuterHtml(unwrap(el).innerHTML);
      return canonicalizeOuterHtml(serializeNodeInner(el));
    },
    readTextContent(ctx, el) {
      flushCoalesceBeforeQuery(ctx, el);
      if (useDom) return unwrap(el).textContent;
      return nodeTextContent(el);
    },
    setTextContent(ctx, el, value) {
      const v = value == null ? '' : String(value);
      if (useDom) { unwrap(el).textContent = v; return; }
      // Pure-JS host textContent setter — Chrome DOM replaces children with a single Text
      // node (or empty). Innerhtml-bridge's host accessor handles `_children`/`_text` when
      // interceptor ran; otherwise `MemoryUINode.prototype.textContent` runs.
      el.textContent = v;
    },
    checkTextNodePreserved(ctx, el) {
      const kids = childrenOf(el);
      const before = kids[0] || null;
      const txt = backend.readTextContent(ctx, el);
      backend.setTextContent(ctx, el, txt);
      const after = childrenOf(el)[0] || null;
      return before === after;
    },
    readOuterHTML(ctx, el) {
      flushCoalesceBeforeQuery(ctx, el);
      if (useDom) return canonicalizeOuterHtml(unwrap(el).outerHTML);
      return canonicalizeOuterHtml(serializeNodeOuter(el));
    },
    readDocumentRootOuterHTML(ctx) {
      if (useDom) return canonicalizeOuterHtml(doc.body ? doc.body.outerHTML : doc.documentElement.outerHTML);
      return canonicalizeOuterHtml(serializeNodeOuter(ctx.rootHandle));
    },

    addListener(ctx, el, type, fn, options, fnId) {
      addEventListenerW3C(el, type, fn, normalizeListenerOpts(options));
      if (fnId) ctx.fnMap.set(fnId, fn);
    },
    removeListener(ctx, el, type, fn, options, handlerFnId) {
      const fnObj = typeof fn === 'function' ? fn : (handlerFnId && ctx.fnMap.get(handlerFnId)) || null;
      if (!fnObj) return;
      removeEventListenerW3C(el, type, fnObj, normalizeListenerOpts(options));
    },
    lookupListener(ctx, fnId) { return ctx.fnMap.get(fnId) || null; },
    setOnHandler(ctx, el, type, handler) {
      setOnEventHandler(el, type, handler);
    },

    dispatchEvent(ctx, el, init) {
      flushCoalesceBeforeEvent(ctx, el);
      const ev = makeBridgeEvent(ctx, init);
      if (init.reuseKey) ctx.reusedEvents.set(init.reuseKey, ev);
      const path = ancestryChain(el);
      const typeLower = String(init.type).toLowerCase();
      if (typeLower === 'click' && init.isMouseEvent) {
        return runClickActivation(ctx, el, ev, { mouseTriggered: true, fromLabel: false });
      }
      return dispatchEventW3C(el, ev, path);
    },
    readEventCancelBubbleAfter(ctx, reuseKey) {
      if (reuseKey && ctx.reusedEvents.has(reuseKey)) return !!ctx.reusedEvents.get(reuseKey).cancelBubble;
      return null;
    },

    click(ctx, el, mode) {
      flushCoalesceBeforeEvent(ctx, el);
      if (isDisabledControl(el)) return;
      if (mode === 'event') {
        const ev = makePlainBridgeEvent('click', true, true);
        return dispatchEventW3C(el, ev, ancestryChain(el));
      }
      const ev = makePlainBridgeEvent('click', true, true);
      return runClickActivation(ctx, el, ev, { mouseTriggered: true, fromLabel: false });
    },
    mouseClick(ctx, el) {
      return backend.click(ctx, el, 'method');
    },

    getChecked(ctx, el) {
      if (useDom) return !!unwrap(el).checked;
      return !!el.checked;
    },
    setChecked(ctx, el, v) {
      if (useDom) { unwrap(el).checked = !!v; return; }
      el.checked = !!v;
    },
    getValue(ctx, el) {
      if (useDom) return String(unwrap(el).value);
      return String(el.value);
    },
    setValue(ctx, el, value) {
      if (useDom) { unwrap(el).value = String(value); return; }
      el.value = String(value);
      backend.setAttribute(ctx, el, 'value', String(value));
    },
    setDisabled(ctx, el, value) {
      if (useDom) { unwrap(el).disabled = !!value; return; }
      el.disabled = !!value;
    },
    readDisabled(ctx, el) {
      if (useDom) return !!unwrap(el).disabled;
      return el.disabled === true;
    },
    readTypeOfInput(ctx, el) {
      if (useDom) {
        const d = unwrap(el);
        return d.tagName === 'INPUT' ? String(d.type || 'text') : '';
      }
      return el.tagName === 'INPUT' ? String(el.type || 'text') : '';
    },
    setInputType(ctx, el, v) {
      if (useDom) { unwrap(el).type = String(v); return; }
      el.type = String(v);
    },

    setSrc(ctx, el, value) {
      setSrcGuarded(el, String(value), getVgCtx(ctx, el));
    },
    getSrc(ctx, el) {
      return backend.getAttribute(ctx, el, 'src');
    },

    geometry(ctx, el, opts) {
      flushCoalesceBeforeGeometry(ctx, el);
      const round2 = (v) => Math.round(Number(v) * 100) / 100;
      if (useDom) {
        const d = unwrap(el);
        const r = d.getBoundingClientRect();
        const out = {
          x: round2(r.x), y: round2(r.y), width: round2(r.width), height: round2(r.height),
          top: round2(r.top), left: round2(r.left), right: round2(r.right), bottom: round2(r.bottom),
        };
        if (opts.offsets !== false) {
          out.offsetWidth = d.offsetWidth;
          out.offsetHeight = d.offsetHeight;
          out.offsetLeft = round2(d.offsetLeft);
          out.offsetTop = round2(d.offsetTop);
        }
        return out;
      }
      const r = computePureGeometry(el);
      const out = {
        x: round2(r.x), y: round2(r.y), width: round2(r.width), height: round2(r.height),
        top: round2(r.top), left: round2(r.left), right: round2(r.right), bottom: round2(r.bottom),
      };
      if (opts.offsets !== false) {
        out.offsetWidth = r.offsetWidth;
        out.offsetHeight = r.offsetHeight;
        out.offsetLeft = r.offsetLeft;
        out.offsetTop = r.offsetTop;
      }
      return out;
    },

    applyAttrDiff(ctx, el, attrs) {
      const prevMap = {};
      for (const k of Object.keys(attrs)) prevMap[k.toLowerCase()] = backend.getAttribute(ctx, el, k);
      applyAttributeDiff(el, attrs, getVgCtx(ctx, el));
      // Semantic summary (no non-standard bridge return shape): attribute names whose
      // actual DOM attribute value differed before vs after this call, sorted.
      const changedAttributes = Object.keys(attrs).map((k) => k.toLowerCase()).filter((k) => {
        const prev = prevMap[k] === undefined ? null : prevMap[k];
        const after = backend.getAttribute(ctx, el, k);
        return prev !== after;
      }).sort();
      return { changedAttributes: Array.from(new Set(changedAttributes)) };
    },

    flushCoalescer(ctx) {
      flushAllCoalesce(ctx);
    },
    flushBarriers(ctx) {
      flushAllCoalesce(ctx);
    },
  };

  // -------------------------------------------------------------------------
  let ctxCurrent = null;
  function runClassBatchOn(el, fn, hint) {
    if (useDom && el.__runClassBatch) return el.__runClassBatch(fn);
    if (!useDom && ctxCurrent && ctxCurrent.pureMo) return ctxCurrent.pureMo.runClassBatch(el, fn, hint);
    return fn();
  }

  function getVgCtx(ctx, el) {
    return { useNativeDomMethods: false, deferDomEffectsToBridge: true };
  }

  function makeFreshBridgeNode(ctx, spec) {
    const tag = String(spec.tag || spec.tagName || 'div');
    if (spec.nodeType === 3 || spec.type === 'text' || tag.toLowerCase() === '#text' || tag === '#TEXT') {
      return backend.createTextNode(ctx, spec.text || '');
    }
    const el = backend.createElement(ctx, tag);
    if (spec.attrs) {
      for (const k of Object.keys(spec.attrs)) {
        if (k === 'id' || k === 'class' || k === 'style') continue;
        setAttributeGuarded(el, k, String(spec.attrs[k]), getVgCtx(ctx, el));
      }
      if (spec.attrs.id !== undefined) setAttributeGuarded(el, 'id', String(spec.attrs.id), getVgCtx(ctx, el));
    }
    const clsArr = Array.isArray(spec.classes) && spec.classes.length
      ? spec.classes.map(String)
      : (spec.class ? parseClassTokens(spec.class) : []);
    if (clsArr.length) {
      if (useDom) unwrap(el).classList.add(...clsArr);
      else {
        el._classes = new Set(clsArr);
        // Mirror Chrome's parsed class attribute: fresh reconcile nodes keep the raw class
        // string too, so later guarded class ops report the right oldValue/records.
        if (Object.prototype.hasOwnProperty.call(el, '_classAttr')) {
          const raw = spec.attrs && spec.attrs.class !== undefined && spec.attrs.class !== null && spec.attrs.class !== ''
            ? String(spec.attrs.class)
            : clsArr.join(' ');
          el._classAttr = raw;
        }
      }
    }
    if (spec.style && typeof spec.style === 'object' && Object.keys(spec.style).length > 0) {
      if (useDom) {
        for (const k of Object.keys(spec.style)) unwrap(el).style.setProperty(toKebabLocal(k), String(spec.style[k]));
      } else {
        if (!el.style || !el.style._values) el.style = { _values: Object.create(null) };
        for (const k of Object.keys(spec.style)) el.style._values[k] = spec.style[k];
        el.attrs.style = Object.keys(spec.style).map((k) => `${toKebabLocal(k)}:${spec.style[k]}`).join(';');
      }
    }
    // Note: materializeVirtualNode in innerhtml-bridge links vnode.children via linkChildDirect
    // when `realNode._children.length === 0` after calling factory(spec), so we must NOT
    // pre-link children here — let the bridge's materializer build the child links once.
    return el;
  }

  function childrenOf(el) {
    if (!el) return [];
    if (el.childNodes && typeof el.childNodes.length === 'number') return Array.from(el.childNodes);
    if (el._children && typeof el._children.length === 'number') return Array.from(el._children);
    return [];
  }

  function ancestryChain(el) {
    const chain = [];
    const seen = new Set();
    let cur = el;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      cur = cur.parentNode || cur.parentElement || null;
    }
    chain.reverse();
    return chain;
  }

  function isConnectedUnderRoot(el) {
    const chain = ancestryChain(el);
    return chain.includes(el.__rootRef || null) || chain.some((n) => n._isP0Root || n.getAttribute && n.getAttribute('data-uid') === 'dom-p0-root') || chain.some((n) => unwrap(n) === (useDom ? doc.documentElement : null));
  }

  function isNodeConnected(ctx, el) {
    if (useDom) return !!unwrap(el).isConnected;
    // Pure-JS host rootHandle is attached into the simulated document body by context.
    const chain = ancestryChain(el);
    for (const n of chain) {
      if (n === ctx.rootHandle) return true;
    }
    return false;
  }

  function runClickActivation(ctx, el, ev, opts) {
    const tag = backend.tagNameOf(el).toUpperCase();
    const disabled = isDisabledControl(el);
    const inputType = tag === 'INPUT' ? String(backend.readTypeOfInput(ctx, el)).toLowerCase() : '';
    const isCheckable = inputType === 'checkbox' || inputType === 'radio';
    const mouseTriggered = !!opts.mouseTriggered && !ev.__notMouseEvent;

    let prevChecked = false;
    if (!disabled && mouseTriggered && isCheckable) {
      prevChecked = backend.getChecked(ctx, el);
      if (inputType === 'checkbox') backend.setChecked(ctx, el, !prevChecked);
      else {
        backend.setChecked(ctx, el, true);
        if (useDom) uncheckRadioGroupDom(unwrap(el));
      }
    }

    dispatchEventW3C(el, ev, ancestryChain(el));
    const prevented = !!ev.defaultPrevented;

    if (!disabled && mouseTriggered) {
      if (isCheckable) {
        if (prevented) {
          backend.setChecked(ctx, el, prevChecked);
        } else {
          const changed = backend.getChecked(ctx, el) !== prevChecked || inputType === 'radio';
          // Chromium 140: input/change fire when control is connected; detached checkboxes
          // still toggle checked and dispatch click but do not fire input/change.
          if (changed && isNodeConnected(ctx, el)) {
            dispatchEventW3C(el, makePlainBridgeEvent('input', true, false), ancestryChain(el));
            dispatchEventW3C(el, makePlainBridgeEvent('change', true, false), ancestryChain(el));
          }
        }
      }

      if (!prevented && !opts.fromLabel) {
        const labelEl = nearestLabelInActivationScope(el, tag);
        if (labelEl) {
          const control = findLabelControl(ctx, labelEl);
          // Clicking directly on the labeled control inside its own label must NOT re-activate it.
          if (control && control !== el && !isDisabledControl(control)) {
            const fwdEv = makePlainBridgeEvent('click', true, true);
            runClickActivation(ctx, control, fwdEv, { mouseTriggered: true, fromLabel: true });
          }
        }
      }
    }
    return !prevented;
  }

  function nearestLabelInActivationScope(el, initialTag) {
    if (initialTag === 'LABEL') return el;
    let cur = el.parentNode || el.parentElement || null;
    let guard = 0;
    while (cur && guard++ < 200) {
      if (backend.tagNameOf(cur).toUpperCase() === 'LABEL') return cur;
      cur = cur.parentNode || cur.parentElement || null;
    }
    return null;
  }

  function uncheckRadioGroupDom(radioDom) {
    const name = radioDom.getAttribute('name');
    if (!name) return;
    const rootDoc = radioDom.ownerDocument || doc;
    for (const other of rootDoc.querySelectorAll('input[type="radio"]')) {
      if (other !== radioDom && other.getAttribute('name') === name) other.checked = false;
    }
  }

  function findLabelControl(ctx, labelEl) {
    const forId = backend.getAttribute(ctx, labelEl, 'for');
    if (forId) {
      const all = searchSubtree(ctx.rootHandle, (n) => backend.getAttribute(ctx, n, 'id') === forId);
      return all[0] || null;
    }
    const all = searchSubtree(labelEl, (n) => {
      const t = backend.tagNameOf(n).toLowerCase();
      return ['input', 'button', 'select', 'textarea'].includes(t)
        && !(t === 'input' && String(backend.readTypeOfInput(ctx, n)).toLowerCase() === 'hidden');
    });
    return all[0] || null;
  }

  function searchSubtree(rootNode, pred) {
    const out = [];
    const visit = (n) => {
      for (const c of childrenOf(n)) {
        if (!c || c.nodeType === 3 || c.nodeType === 8) continue;
        if (pred(c)) out.push(c);
        visit(c);
      }
    };
    visit(rootNode);
    return out;
  }

  function isDisabledControl(el) {
    const tag = backend.tagNameOf(el).toUpperCase();
    if (!['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA'].includes(tag)) return false;
    if (useDom) return !!unwrap(el).disabled;
    return el.hasAttribute('disabled') || el.disabled === true;
  }

  function makeBridgeEvent(ctx, init) {
    if (init.reuseKey && ctx.reusedEvents.has(init.reuseKey)) {
      return ctx.reusedEvents.get(init.reuseKey);
    }
    return makePlainBridgeEvent(init.type, init.bubbles, init.cancelable);
  }

  function flushCoalesceBeforeQuery(ctx, scopeEl) {
    const keep = [];
    for (const item of ctx.coalesceQueue) {
      if (!scopeEl || isAncestorOrSelf(item.el, scopeEl) || isAncestorOrSelf(scopeEl, item.el)) applyCoalesced(ctx, item);
      else keep.push(item);
    }
    ctx.coalesceQueue = keep;
  }

  function flushCoalesceBeforeGeometry(ctx, el) {
    flushCoalesceBeforeQuery(ctx, el);
  }

  function flushCoalesceBeforeEvent(ctx, el) {
    flushCoalesceBeforeQuery(ctx, el);
  }

  function flushAllCoalesce(ctx) {
    const items = ctx.coalesceQueue.splice(0);
    const merged = coalesceSameFrameWrites(items.map((it) => ({ element: it.el, target: it.el, html: it.html })));
    for (const entry of merged.retained) {
      backend.writeInnerHTML(ctx, entry.element, entry.html, { coalesce: false });
    }
  }

  function applyCoalesced(ctx, item) {
    backend.writeInnerHTML(ctx, item.el, item.html, { coalesce: false });
  }

  function isAncestorOrSelf(a, b) {
    let cur = a;
    let guard = 0;
    while (cur && guard++ < 200) {
      if (cur === b) return true;
      cur = cur.parentNode || cur.parentElement || null;
    }
    return false;
  }

  return backend;
}

function makePlainBridgeEvent(type, bubbles, cancelable) {
  return {
    type: String(type),
    bubbles: !!bubbles,
    cancelable: !!cancelable,
    defaultPrevented: false,
    eventPhase: 0,
    currentTarget: null,
    target: null,
  };
}

function normalizeListenerOpts(options) {
  if (typeof options === 'boolean') return { capture: options, once: false, passive: false };
  const o = options || {};
  const out = { capture: !!o.capture, once: !!o.once, passive: !!o.passive };
  if (o.signal) out.signal = o.signal;
  return out;
}

function classAttrRawOf(el) {
  if (!el || typeof el !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(el, '_classAttr')) {
    if (el._classAttr !== undefined && el._classAttr !== null) return String(el._classAttr);
  }
  if (el.attrs && typeof el.attrs === 'object' && Object.prototype.hasOwnProperty.call(el.attrs, 'class')) {
    if (el.attrs.class !== undefined && el.attrs.class !== null) return String(el.attrs.class);
  }
  return undefined;
}

function currentClassHas(el, token) {
  const tok = String(token);
  if (el && el._classes && typeof el._classes.has === 'function') return el._classes.has(tok);
  const raw = classAttrRawOf(el);
  if (raw !== undefined) return raw.split(/[\t\n\f\r ]+/).filter(Boolean).includes(tok);
  return false;
}

// Chrome DOMTokenList methods run the "update steps" (re-set the class attribute + queue an
// attributes mutation record, even when tokens are unchanged) for add/remove, replace when
// oldName exists, and toggle when the effective state flips. contains/item/read-only and
// no-op toggle(force === current) / replace(missing) leave the attribute untouched.
function classListUpdateHint(el, method, args) {
  if (method === 'add' || method === 'remove') {
    return { type: 'classList', method, updateSteps: true };
  }
  if (method === 'toggle') {
    if (args.length >= 2) {
      const has = currentClassHas(el, args[0]);
      return { type: 'classList', method, updateSteps: (!!args[1]) !== has };
    }
    return { type: 'classList', method, updateSteps: true };
  }
  if (method === 'replace') {
    return { type: 'classList', method, updateSteps: args.length >= 1 && currentClassHas(el, args[0]) };
  }
  return { type: 'classList', method, updateSteps: false };
}

function toKebabLocal(s) {
  return String(s).startsWith('--') ? String(s) : String(s).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}
