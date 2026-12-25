// In-page bridge-guard installer for the M2 real-game dual-run.
//
// This module is bundled for the browser by tools/m2/bundle.mjs and
// injected via page.addInitScript BEFORE the game scripts run, so the
// real game code executes on top of the audit bridge guards:
//
//   - Element.prototype.setAttribute/removeAttribute delegate to
//     value-guards setAttributeGuarded/removeAttributeGuarded (with a
//     native write-back sync, because the guard layer is storage-shaped
//     for UINode trees; on a real DOM element the guard decides
//     changed/same-value and mutates the wrapper's attrs mirror, then
//     this installer mirrors the result back to the real attributes).
//   - Element.prototype.innerHTML setter delegates to the
//     makeInnerHTMLInterceptor (describeInnerHTMLInput fast paths +
//     planReconcile keyed reconcile over the dom-storage adapter);
//     on handled:false it falls back to the native setter (L3), which
//     is exactly the bridge's documented fallback contract.
//   - el.dataset is replaced by the bridge createDataset proxy.
//   - el.classList getter returns the bridge guarded class list.
//   - el.className setter delegates to the same guarded class path
//     (the raw string is written back natively so the class attribute
//     stays byte-identical to the native arm).
//
// Honesty boundaries (stated in the report, never hidden):
//   - Events still dispatch through the host. The bridge event engine
//     (events.mjs) requires UINode-shaped listeners storage and a
//     synthetic dispatch path; installing it over a live game's real
//     event handlers would break the game. The component-level P0
//     event semantics are covered by tools/dom-p0-verify (146 cases).
//     This installer therefore intercepts the VALUE surface only:
//     attributes, dataset, classList, src and innerHTML.
//   - The guards run their real same-value/dirty classification; the
//     native write-back makes the observable DOM match the guard
//     decision. A "same-value" guard decision still writes the same
//     value natively (no semantic difference, one extra native
//     mutation record — disclosed, not counted as a mismatch source
//     because both arms snapshot attributes, not MO records).
//   - innerHTML reconcile targets the flat UINode-shaped child view
//     (dom-storage adapter). Structurally complex templates that the
//     planner rejects fall back to native parsing (handled:false),
//     which is the bridge's own L3 contract.
//
// Style writeback (M281, M265 run5 defects): the reconcile path
// materializes fresh nodes and applies updateStyle ops through the
// value-guards' storage-shaped bag (wrapper.style._values), which the
// dom-storage adapter mirrors into the REAL CSSOM via
// style.setProperty/removeProperty. Two observable defects came from
// that route: (a) real-Chromium CSSOM reserializes the whole style
// attribute (rgb() expansion, trailing ';', declaration reordering),
// so the bridge arm's attribute text diverged from the native arm's
// byte-original text even when the effective style was equivalent;
// (b) updateStyle changes applied only to the wrapper bag never
// reached the real element at all (custom property dropped: clash
// --detail-rarity 4x missing in run5). The installer therefore owns
// style writeback on real elements itself, with no applyOps hook:
// (1) fresh nodes built by makeFreshNodeFromSpec serialize the spec
// style bag verbatim as a `style` ATTRIBUTE (native setAttribute) in
// the game's original declaration order instead of per-property
// setProperty calls; (2) after a handled reconcile write,
// copyStyleLiteralsFromTwin() re-parses the same html into a detached
// twin via the captured native innerHTML setter and copies each
// element's literal style attribute onto the bridge element at the
// same structural position, so reused elements receive the new
// values byte-identically. el.style.setProperty/removeProperty
// called by GAME code is NOT patched (the host CSSOM owns it,
// identical in both arms).
//
// Reentrancy (M265 review P1-1): the installer patches
// Element.prototype.setAttribute/removeAttribute and the classList
// getter, while the dom-storage adapter internally reads/writes the
// SAME patched surface (attrs proxy -> setAttribute, _id/_classes ->
// classList/setAttribute). Every internal write therefore uses the
// native implementations captured BEFORE patching, and a depth counter
// makes the patched entry points fall through to the captured natives
// while a guarded operation is already in flight. Without this, a
// single setAttribute recurses installer -> guard -> adapter ->
// installer until RangeError (reproduced with a fake DOM; the pre-fix
// installer had never actually run in a browser).

import { createDomStorageAdapter } from '../dom-p0-verify/dom-storage-adapter.mjs';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  createDataset,
  createGuardedClassList,
  setSrcGuarded,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  makeInnerHTMLInterceptor,
  describeInnerHTMLInput,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';

const VG_CTX = Object.freeze({ useNativeDomMethods: false, deferDomEffectsToBridge: true });

export function installBridgeGuard(win) {
  try {
    if (!win || win.__m2BridgeInstalled) return win && win.__m2BridgeStats;
  } catch {
    return undefined;
  }
  const doc = win.document;
  const stats = win.__m2BridgeStats = {
    setAttribute: { calls: 0, changed: 0, sameValue: 0 },
    removeAttribute: { calls: 0, changed: 0, absent: 0 },
    innerHTML: { writes: 0, handled: 0, reconcile: 0, fastPath: 0, fallback: 0 },
    datasetWrites: 0,
    classListWrites: 0,
  };
  const adapter = createDomStorageAdapter({ window: win, document: doc });
  const wrap = (n) => adapter.wrap(n);
  const unwrap = (n) => adapter.unwrap(n);

  // Capture native implementations BEFORE patching anything. All
  // installer/adapter-internal DOM mutations go through these captured
  // references so they can never re-enter the patched surface.
  const elProto = win.Element.prototype;
  const nativeSetAttribute = elProto.setAttribute;
  const nativeRemoveAttribute = elProto.removeAttribute;
  const nativeGetAttribute = elProto.getAttribute;
  const nativeGetAttributeNames = elProto.getAttributeNames;
  const nativeClassListDesc = Object.getOwnPropertyDescriptor(elProto, 'classList');
  const nativeGetClassList = nativeClassListDesc && typeof nativeClassListDesc.get === 'function'
    ? function m2NativeGetClassList() { return nativeClassListDesc.get.call(this); }
    : null;
  const nativeClassNameDesc = Object.getOwnPropertyDescriptor(elProto, 'className');

  // Depth guard: while a guarded operation is in flight, the patched
  // entry points (and the classList getter) fall through to the natives
  // above. This is what breaks the installer -> guard -> adapter ->
  // domNode.classList/setAttribute recursion cycle.
  let m2Depth = 0;
  function withDepth(fn) {
    m2Depth += 1;
    try {
      return fn();
    } finally {
      m2Depth -= 1;
    }
  }

  const templateCache = new Map();
  const templateRegistry = {
    lookup(meta) {
      const fp = String((meta && meta.skeletonFingerprint) || '');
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

  function makeFreshNodeFromSpec(spec) {
    const tag = String(spec.tag || spec.tagName || 'div');
    if (spec.nodeType === 3 || spec.type === 'text' || tag.toLowerCase() === '#text' || tag === '#TEXT') {
      return wrap(doc.createTextNode(String(spec.text || '')));
    }
    const real = doc.createElement(tag);
    const el = wrap(real);
    if (spec.attrs) {
      for (const k of Object.keys(spec.attrs)) {
        if (k === 'id' || k === 'class' || k === 'style') continue;
        nativeSetAttribute.call(real, k, String(spec.attrs[k]));
      }
      if (spec.attrs.id !== undefined) nativeSetAttribute.call(real, 'id', String(spec.attrs.id));
    }
    const clsArr = Array.isArray(spec.classes) && spec.classes.length
      ? spec.classes.map(String)
      : (spec.class ? String(spec.class).split(/\s+/).filter(Boolean) : []);
    if (clsArr.length) {
      const nl = nativeGetClassList ? nativeGetClassList.call(real) : real.classList;
      if (nl && typeof nl.add === 'function') nl.add(...clsArr);
    }
    if (spec.style && typeof spec.style === 'object' && Object.keys(spec.style).length) {
      // Verbatim attribute writeback (M281): the spec carries the
      // game's original declaration order in the wrapper bag (the
      // adapter parses the real attribute in order at wrap time and
      // the reconcile planner clones that order into `style`), so
      // serialize as `name: value` joined by '; ' in bag order —
      // unlike skeleton.formatStyleAttr, which SORTS keys. Going
      // through el.style.setProperty here would let the host CSSOM
      // reserialize (rgb() expansion, reordering) and diverge from
      // the native arm's attribute bytes.
      const text = Object.keys(spec.style)
        .filter((k) => spec.style[k] !== undefined && spec.style[k] !== null)
        .map((k) => `${String(k)}: ${String(spec.style[k])}`)
        .join('; ');
      if (text) nativeSetAttribute.call(real, 'style', text);
    }
    return el;
  }

  const interceptorAdapter = {
    nodeFactory: (spec) => makeFreshNodeFromSpec(spec),
    createElement: (tag) => wrap(doc.createElement(String(tag))),
    createTextNode: (t) => wrap(doc.createTextNode(String(t))),
    valueGuardContext: VG_CTX,
  };

  // Post-reconcile style writeback (M281): the default applier's
  // updateStyle handling mutates only the wrapper's style bag
  // (VG_CTX defers native methods), and fresh-node materialization
  // serializes the bag as `name: value` — neither reproduces the
  // game's literal attribute bytes (`--detail-rarity:#8cb4d4`), and
  // routing through el.style.setProperty would let the host CSSOM
  // reserialize (rgb() expansion, reordering: run5's 10 diffs). So
  // after a handled reconcile write the installer parses the SAME
  // html string once into a detached native twin (captured native
  // setter, never the patched one) and copies each element's
  // literal style attribute onto the bridge element at the same
  // structural position. Reused elements get their new values
  // (run5's 4x missing --detail-rarity), fresh elements get exact
  // bytes, and elements whose style the new html omits lose the
  // attribute — matching the native arm, which rebuilt the subtree.
  // Structural mismatches (parser normalization) are skipped, never
  // guessed. This runs only on the installer's own write path;
  // game-side el.style.setProperty stays host-owned in both arms.
  function copyStyleLiteralsFromTwin(realRoot, htmlStr, origInnerSet) {
    if (!realRoot || typeof origInnerSet !== 'function') return;
    let twin;
    try {
      twin = doc.createElement('div');
      origInnerSet.call(twin, String(htmlStr));
    } catch {
      return;
    }
    const elementChildren = (el) => Array.from(el.childNodes || []).filter((n) => n && n.nodeType === 1);
    const walk = (bridgeEl, twinEl) => {
      const bKids = elementChildren(bridgeEl);
      const tKids = elementChildren(twinEl);
      const len = Math.min(bKids.length, tKids.length);
      for (let i = 0; i < len; i += 1) {
        const b = bKids[i];
        const t = tKids[i];
        if (String(b.tagName || '').toLowerCase() !== String(t.tagName || '').toLowerCase()) continue;
        const twinStyle = nativeGetAttribute.call(t, 'style');
        if (twinStyle !== null) {
          if (nativeGetAttribute.call(b, 'style') !== twinStyle) {
            nativeSetAttribute.call(b, 'style', twinStyle);
          }
        } else if (nativeGetAttribute.call(b, 'style') !== null) {
          nativeRemoveAttribute.call(b, 'style');
        }
        walk(b, t);
      }
    };
    walk(realRoot, twin);
  }

  const interceptor = makeInnerHTMLInterceptor({
    templateRegistry,
    reconcileFn: planReconcile,
    reconcileWorksOnVirtual: true,
    reconcileInputMode: 'virtual',
    adapter: interceptorAdapter,
  });

  // Reads the guarded wrapper's live mirror (adapter attrs proxy reads
  // real attributes via getAttribute, which stays native) and writes
  // diffs back through the CAPTURED native setters only.
  function syncAttrsMirrorToReal(wrapped, real, opts = {}) {
    const wanted = new Set();
    for (const k of Object.keys(wrapped.attrs || {})) {
      const v = wrapped.attrs[k];
      if (v === undefined) continue;
      wanted.add(k.toLowerCase());
      // style: the guard stores the string verbatim, but the adapter
      // mirror may normalize it (trailing ';' dropped when the wrapper
      // was built from a parsed style). The snapshot compares the raw
      // attribute, so write the game-provided string byte-identically
      // (run3 diff; see guardedSetAttribute rawStyle).
      const want = (k.toLowerCase() === 'style' && opts.rawStyle !== undefined) ? opts.rawStyle : String(v);
      const cur = nativeGetAttribute.call(real, k);
      if (cur !== want) nativeSetAttribute.call(real, k, want);
    }
    if (wrapped._id) {
      wanted.add('id');
      if (nativeGetAttribute.call(real, 'id') !== String(wrapped._id)) {
        nativeSetAttribute.call(real, 'id', String(wrapped._id));
      }
    }
    if (opts.rawClass !== undefined) {
      // setAttribute('class', v) / className = v: write the value exactly
      // as the native arm would (including '' and duplicate tokens); the
      // guard's token model lives on the wrapper only.
      wanted.add('class');
      if (nativeGetAttribute.call(real, 'class') !== String(opts.rawClass)) {
        nativeSetAttribute.call(real, 'class', String(opts.rawClass));
      }
    } else {
      const classStr = wrapped._classes && typeof wrapped._classes[Symbol.iterator] === 'function'
        ? Array.from(wrapped._classes, String).join(' ')
        : '';
      // Only sync class when the wrapper actually models tokens. A
      // managed element whose class was never set/removed through the
      // guarded class path has an empty wrapper token set, but its real
      // class attribute may be ABSENT (native arm: no attribute) —
      // writing '' there would invent class="" (run3: 90x attrs.class
      // diffs). Once the guarded class path DID run (rawClass provided,
      // or the __m2ClassTouched marker set by the guarded entry
      // points), mirror exactly, including '' after the last token is
      // removed (native classList.remove rewrites, never deletes).
      if (opts.classDeleted === true) {
        // Deleted: keep 'class' out of `wanted` so the cleanup loop
        // below drops any stale real attribute through the native
        // remover (managed elements only).
      } else if (classStr || opts.rawClass !== undefined || real.__m2ClassTouched) {
        wanted.add('class');
        if (nativeGetAttribute.call(real, 'class') !== classStr) {
          nativeSetAttribute.call(real, 'class', classStr);
        }
      }
    }
    for (const name of nativeGetAttributeNames.call(real)) {
      const lower = name.toLowerCase();
      if (lower === 'data-uid') continue;
      const mirrorHas = Object.prototype.hasOwnProperty.call(wrapped.attrs || {}, name)
        || Object.prototype.hasOwnProperty.call(wrapped.attrs || {}, lower);
      if ((lower === 'id' || lower === 'class') && wanted.has(lower)) continue;
      if (!mirrorHas && !wanted.has(lower)) {
        // Guard removed (or never mirrored) this attribute: drop it natively
        // only when the guard actually managed this element's mirror.
        if (wrapped.__m2GuardManaged) nativeRemoveAttribute.call(real, name);
      }
    }
  }

  function ensureManaged(real) {
    const w = wrap(real);
    if (!real.__m2GuardManaged) {
      real.__m2GuardManaged = true;
      w.__m2GuardManaged = true;
      Object.defineProperty(real, '__m2GuardManaged', { value: true, configurable: true, enumerable: false });
    }
    return w;
  }

  function guardedSetAttribute(el, name, value) {
    const w = ensureManaged(el);
    stats.setAttribute.calls += 1;
    let result;
    try {
      result = withDepth(() => setAttributeGuarded(w, name, value, VG_CTX));
    } catch {
      return nativeSetAttribute.call(el, name, value);
    }
    if (result && result.changed) stats.setAttribute.changed += 1;
    else stats.setAttribute.sameValue += 1;
    const rawClass = String(name).toLowerCase() === 'class' ? String(value) : undefined;
    if (rawClass !== undefined) el.__m2ClassTouched = true;
    const rawStyle = String(name).toLowerCase() === 'style' ? String(value) : undefined;
    withDepth(() => syncAttrsMirrorToReal(w, el, { rawClass, rawStyle }));
    return undefined;
  }

  function guardedRemoveAttribute(el, name) {
    const w = ensureManaged(el);
    stats.removeAttribute.calls += 1;
    let result;
    try {
      result = withDepth(() => removeAttributeGuarded(w, name, VG_CTX));
    } catch {
      return nativeRemoveAttribute.call(el, name);
    }
    if (result && result.changed) stats.removeAttribute.changed += 1;
    else stats.removeAttribute.absent += 1;
    // removeAttribute('class') deletes the attribute natively; the
    // post-guard sync must see "class deleted", not "class now empty"
    // (writing '' back would resurrect class="" after every remove).
    withDepth(() => syncAttrsMirrorToReal(w, el, { classDeleted: String(name).toLowerCase() === 'class' }));
    return undefined;
  }

  elProto.setAttribute = function m2SetAttribute(name, value) {
    if (this.nodeType !== 1 || m2Depth > 0) return nativeSetAttribute.call(this, name, value);
    return guardedSetAttribute(this, name, value);
  };

  elProto.removeAttribute = function m2RemoveAttribute(name) {
    if (this.nodeType !== 1 || m2Depth > 0) return nativeRemoveAttribute.call(this, name);
    return guardedRemoveAttribute(this, name);
  };

  // dataset: shadow the native getter with the bridge proxy. Writes are
  // depth-guarded (the guard's own adapter writes fall through to
  // natives) and counted once at this outer trap.
  const datasetOwnerProto = win.HTMLElement.prototype;
  const datasetProxyCache = new WeakMap();
  try {
    Object.defineProperty(datasetOwnerProto, 'dataset', {
      configurable: true,
      enumerable: true,
      get() {
        const cached = datasetProxyCache.get(this);
        if (cached) return cached;
        const w = ensureManaged(this);
        const inner = createDataset(w, VG_CTX);
        const outer = new Proxy(inner, {
          set(target, prop, value) {
            stats.datasetWrites += 1;
            return withDepth(() => Reflect.set(target, prop, value));
          },
          deleteProperty(target, prop) {
            stats.datasetWrites += 1;
            return withDepth(() => Reflect.deleteProperty(target, prop));
          },
        });
        datasetProxyCache.set(this, outer);
        return outer;
      },
    });
  } catch { /* keep native dataset if the host forbids redefinition */ }

  // classList: shadow with the bridge guarded list (writes go through
  // value-guards; the mirror sync keeps the real class attribute equal).
  // While a guarded operation is in flight the getter returns the
  // captured native list, which is what stops the adapter's
  // classList reads from recursing into this facade.
  try {
    Object.defineProperty(elProto, 'classList', {
      configurable: true,
      enumerable: true,
      get() {
        if (m2Depth > 0 && nativeGetClassList) return nativeGetClassList.call(this);
        const w = ensureManaged(this);
        const guard = createGuardedClassList(w, VG_CTX);
        const self = this;
        // Sync only when the token set actually changed. A no-op native
        // classList call does NOT materialize class="" on an element
        // that never had a class attribute, so an unconditional sync
        // would invent class="" (run4 residual, one path per game).
        // Detection is a before/after token-string compare, NOT the
        // guard result: toggle() returns a boolean, and add/remove
        // return guard result objects whose changed flag is reliable
        // only for those — the string compare is exact for all four.
        const classNow = () => Array.from(w._classes || [], String).join(' ');
        const syncIfChanged = (before) => {
          const rawClass = classNow();
          if (rawClass === before) return;
          self.__m2ClassTouched = true;
          withDepth(() => syncAttrsMirrorToReal(w, self, { rawClass }));
        };
        return {
          add(...t) { stats.classListWrites += 1; const before = classNow(); const r = withDepth(() => guard.add(...t)); syncIfChanged(before); return r; },
          remove(...t) { stats.classListWrites += 1; const before = classNow(); const r = withDepth(() => guard.remove(...t)); syncIfChanged(before); return r; },
          toggle(t, f) { stats.classListWrites += 1; const before = classNow(); const r = withDepth(() => guard.toggle(t, f)); syncIfChanged(before); return r; },
          replace(a, b) { stats.classListWrites += 1; const before = classNow(); const r = withDepth(() => guard.replace(a, b)); syncIfChanged(before); return r; },
          contains(t) { return withDepth(() => guard.contains(t)); },
          item(i) { return withDepth(() => guard.item(i)); },
          get length() { return withDepth(() => guard.length); },
          get value() { return withDepth(() => guard.value); },
          set value(v) { stats.classListWrites += 1; const before = classNow(); withDepth(() => { guard.value = v; }); syncIfChanged(before); },
          toString() { return withDepth(() => guard.toString()); },
          [Symbol.iterator]() { return withDepth(() => guard[Symbol.iterator]()); },
        };
      },
    });
  } catch { /* keep native classList if redefinition is forbidden */ }

  // className setter: route through the same guarded class path so the
  // wrapper mirror stays authoritative; the raw string is written back
  // natively (see rawClass in syncAttrsMirrorToReal). SVG elements
  // expose a non-string className (SVGAnimatedString) and keep native.
  if (nativeClassNameDesc && typeof nativeClassNameDesc.set === 'function' && nativeClassNameDesc.configurable) {
    const origClassNameGet = nativeClassNameDesc.get;
    const origClassNameSet = nativeClassNameDesc.set;
    try {
      Object.defineProperty(elProto, 'className', {
        configurable: true,
        enumerable: nativeClassNameDesc.enumerable,
        get: origClassNameGet,
        set(value) {
          if (m2Depth > 0) return origClassNameSet.call(this, value);
          const cur = typeof origClassNameGet === 'function' ? origClassNameGet.call(this) : '';
          if (typeof cur !== 'string') return origClassNameSet.call(this, value);
          return guardedSetAttribute(this, 'class', value == null ? '' : String(value));
        },
      });
    } catch { /* keep native className if redefinition is forbidden */ }
  }

  // innerHTML setter: bridge interceptor first, native fallback (L3).
  const innerDesc = Object.getOwnPropertyDescriptor(elProto, 'innerHTML');
  if (innerDesc && typeof innerDesc.set === 'function' && innerDesc.configurable) {
    const origInnerSet = innerDesc.set;
    Object.defineProperty(elProto, 'innerHTML', {
      configurable: true,
      enumerable: innerDesc.enumerable,
      get: innerDesc.get,
      set(value) {
        if (m2Depth > 0) return origInnerSet.call(this, value);
        const str = value == null ? '' : String(value);
        stats.innerHTML.writes += 1;
        const w = ensureManaged(this);
        let res = null;
        try {
          res = withDepth(() => interceptor(w, str, undefined, {}));
        } catch {
          res = null;
        }
        if (res && res.handled === true) {
          stats.innerHTML.handled += 1;
          if (res.kind === 'reconcile') stats.innerHTML.reconcile += 1;
          else stats.innerHTML.fastPath += 1;
          if (res.kind === 'reconcile') {
            try {
              withDepth(() => copyStyleLiteralsFromTwin(this, str, origInnerSet));
            } catch { /* literal copy is best-effort; bag state remains */ }
          }
          return;
        }
        stats.innerHTML.fallback += 1;
        return origInnerSet.call(this, value);
      },
    });
  }

  win.__m2BridgeInstalled = true;
  return stats;
}

export function describeInnerHTMLKind(html) {
  return describeInnerHTMLInput(String(html == null ? '' : html), undefined, {});
}
