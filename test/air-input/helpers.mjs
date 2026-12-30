import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { createAirInputBridge } from '../../src/air-input/index.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
let cachedHitCore = null;

/** Shared unified core handle (ABI v3, CAP_HIT_TEST) loaded from dist-v3. */
export function getHitCore() {
  if (cachedHitCore) return cachedHitCore;
  const bytes = readFileSync(join(HERE, '..', '..', 'crates', 'audit-core', 'dist-v3', 'audit_core.wasm'));
  cachedHitCore = loadCoreWasm({ bytes, abi: 3 });
  return cachedHitCore;
}

/** Inject the shared hit-test core into bridge options unless already set. */
export function withHitCore(options = {}) {
  if (options && typeof options === 'object' && options.core !== undefined) return options;
  return { ...(options && typeof options === 'object' ? options : {}), core: getHitCore() };
}

export function createFakePlatform(options = {}) {
  const clock = { t: options.startTime ?? 1000 };
  const callbacks = new Set();
  const record = { subscriptions: 0, unsubscribes: 0, emitted: [] };
  const platform = {
    record,
    clock,
    viewport: {
      width: options.width ?? 1000,
      height: options.height ?? 700,
      dpr: options.dpr ?? 2,
    },
    getViewport() {
      return { ...platform.viewport };
    },
    now() {
      return clock.t;
    },
    advance(ms) {
      clock.t += ms;
      return clock.t;
    },
    onInput(cb) {
      if (typeof cb !== 'function') throw new TypeError('onInput requires a callback');
      record.subscriptions += 1;
      callbacks.add(cb);
      return () => {
        record.unsubscribes += 1;
        callbacks.delete(cb);
      };
    },
    emit(ev) {
      record.emitted.push(ev);
      for (const cb of [...callbacks]) cb(ev);
    },
    listenerCount() {
      return callbacks.size;
    },
  };
  return platform;
}

export function createFakeView() {
  const map = new Map();
  const log = [];
  return {
    log,
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, []);
      map.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = map.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      log.push({ type: ev.type, target: ev.target, currentTarget: ev.currentTarget, event: ev });
      for (const fn of [...(map.get(ev.type) || [])]) fn(ev);
      return !ev.defaultPrevented;
    },
    listenerCount(type) {
      if (type !== undefined) return (map.get(type) || []).length;
      let n = 0;
      for (const arr of map.values()) n += arr.length;
      return n;
    },
  };
}

export function addEl(doc, parent, tag, options = {}) {
  const el = doc.createElement(tag);
  if (options.id) el.id = options.id;
  if (options.attrs) {
    for (const [k, v] of Object.entries(options.attrs)) el.setAttribute(k, v);
  }
  if (options.style) {
    for (const [k, v] of Object.entries(options.style)) el.style[k] = v;
  }
  if (options.text) el.textContent = options.text;
  parent.appendChild(el);
  return el;
}

export function rect(x, y, width, height, extra = {}) {
  return { x, y, width, height, ...extra };
}

export function airLayoutBox(x, y, w, h, clipRect = null) {
  return { x, y, w, h, contentX: x, contentY: y, contentW: w, contentH: h, lines: [], clipRect };
}

/**
 * 标准夹具：真实 VirtualDocument + fake platform + Map 布局提供者。
 * 默认通过 getLayoutOf 选项读取 `layout`；`bridgeOptions.useDocProvider` 时改用 doc._layoutProvider。
 */
export function makeHarness(options = {}) {
  const view = options.noView ? null : createFakeView();
  const doc = createVirtualDocument(view, options.docOptions || null);
  const platform = options.noPlatform ? null : createFakePlatform(options.platform || {});
  const layout = options.layout || new Map();
  const bridgeOptions = {
    doc,
    platform: platform || undefined,
    ...(options.bridge || {}),
  };
  if (bridgeOptions.core === undefined) bridgeOptions.core = getHitCore();
  if (options.useDocProvider) {
    doc._layoutProvider = typeof options.useDocProvider === 'function'
      ? options.useDocProvider
      : { getRect: (node) => layout.get(node) || null };
  } else if (!('getLayoutOf' in bridgeOptions)) {
    bridgeOptions.getLayoutOf = (node) => layout.get(node) || null;
  }
  const bridge = createAirInputBridge(bridgeOptions);
  return {
    doc,
    d: doc,
    view,
    platform,
    layout,
    bridge,
    setRect(node, r) {
      layout.set(node, r);
      return node;
    },
    delRect(node) {
      layout.delete(node);
    },
  };
}

export function ev(type, x = 0, y = 0, extra = {}) {
  return {
    type,
    x,
    y,
    button: 0,
    buttons: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    timeStamp: 1000,
    ...extra,
  };
}

export function collect(target, type, log, options) {
  const fn = (e) => log.push(e);
  target.addEventListener(type, fn, options);
  return () => target.removeEventListener(type, fn, options);
}

export function collectAll(target, types, log, options) {
  const offs = [];
  for (const type of types) {
    const fn = (e) => log.push(e);
    target.addEventListener(type, fn, options);
    offs.push(() => target.removeEventListener(type, fn, options));
  }
  return () => {
    for (const off of offs) off();
  };
}

export function names(log) {
  return log.map((e) => e.type);
}
