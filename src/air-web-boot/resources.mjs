/**
 * Resource loading and VirtualDocument inspection helpers for air-web-boot.
 *
 * Pure JS with no ambient host globals: all fetching goes through injected
 * `fetchText` / `fetchBytes` functions or the injected `env.fetch`; byte decoding
 * reuses the pure JS UTF-8 decoder from air-webhost.
 *
 * HTML/CSS/script collection:
 * - `collectCssSources(doc, baseUrl)`: walks the document in order and returns `<style>`
 *   inline texts and `<link rel="stylesheet" href>` entries with URLs resolved against the
 *   document base (`<base href>` or the page URL).
 * - `collectScriptEntries(doc)`: diagnostic list of `<script>` elements (inline/external).
 * - `buildAssemblyHtml(doc, fallbackHtml)`: serializes the live document for the AIR1
 *   runtime assembly with `<style>` elements removed (their texts travel through the
 *   ordered `cssTexts` array instead, so cascade order matches document order and rules
 *   are not parsed twice).
 */

import { resolveUrl, defaultBaseHref } from '../air-webhost/url.mjs';
import { decodeUtf8Bytes, collectScriptElements } from '../air-webhost/scripts.mjs';
import { serializeNode } from '../air-vnode/serialize.mjs';

export function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

export function isThenable(value) {
  return isObjectLike(value) && typeof value.then === 'function';
}

export function attrOf(el, name) {
  if (!el || typeof el !== 'object') return null;
  if (typeof el.getAttribute === 'function') {
    const value = el.getAttribute(name);
    return value === null || value === undefined ? null : String(value);
  }
  if (el._attrs && typeof el._attrs.get === 'function') {
    const value = el._attrs.get(name);
    return value === undefined || value === null ? null : String(value);
  }
  return null;
}

export function tagLowerOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}

export function isResponseLike(value) {
  return isObjectLike(value) && (typeof value.arrayBuffer === 'function' || typeof value.text === 'function');
}

export function responseFailure(response, url) {
  if (!isObjectLike(response)) {
    return new Error(`empty response for ${url}`);
  }
  const ok = response.ok;
  const status = response.status;
  if (ok === false) {
    const detail = status !== undefined && status !== null && status !== '' ? ` (${status})` : '';
    const err = new Error(`request failed${detail} for ${url}`);
    err.code = 'RESOURCE_FETCH_FAILED';
    err.status = status === undefined ? null : status;
    return err;
  }
  if (typeof status === 'number' && Number.isFinite(status) && status >= 400) {
    const err = new Error(`request failed (${status}) for ${url}`);
    err.code = 'RESOURCE_FETCH_FAILED';
    err.status = status;
    return err;
  }
  return null;
}

function bytesToText(bytes) {
  const decoded = decodeUtf8Bytes(bytes);
  if (decoded === null) throw new Error('unsupported byte payload');
  return decoded;
}

function isBytesLike(value) {
  if (value instanceof ArrayBuffer) return true;
  if (ArrayBuffer.isView(value)) return true;
  return Array.isArray(value);
}

/**
 * Normalize a loaded value (string, bytes, Response-like) to text.
 * Throws on failed responses or unsupported payloads. May return a Promise when async
 * response readers are involved (callers always await).
 */
export function loadedValueToText(value, url) {
  if (typeof value === 'string') return value;
  if (isBytesLike(value)) return bytesToText(value);
  if (isResponseLike(value)) {
    const failure = responseFailure(value, url);
    if (failure) throw failure;
    const readFromArrayBuffer = () => {
      const buf = value.arrayBuffer();
      return isThenable(buf)
        ? Promise.resolve(buf).then((bytes) => bytesToText(bytes))
        : bytesToText(buf);
    };
    if (typeof value.arrayBuffer === 'function') return readFromArrayBuffer();
    const text = value.text();
    return isThenable(text) ? Promise.resolve(text).then((t) => String(t)) : String(text);
  }
  throw new Error(`unsupported resource payload for ${url}`);
}

/**
 * Normalize a loaded value to script bytes/string accepted by air-webhost runScripts
 * (Uint8Array, string, or Response-like which runScripts inspects itself).
 */
export function loadedValueToScriptData(value, url) {
  if (typeof value === 'string') return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) return Uint8Array.from(value, (v) => Number(v) & 0xff);
  if (isResponseLike(value)) {
    const failure = responseFailure(value, url);
    if (failure) throw failure;
    return value;
  }
  throw new Error(`unsupported script payload for ${url}`);
}

/**
 * Create the boot resource loader over injected fetchers.
 * Precedence for text: fetchText -> fetchBytes -> env.fetch.
 * Precedence for scripts: fetchBytes -> deps.loadScriptBytes -> fetchText -> env.fetch.
 */
export function createResourceLoader(config) {
  const env = config.env;
  const fetchTextFn = typeof config.fetchText === 'function' ? config.fetchText : null;
  const fetchBytesFn = typeof config.fetchBytes === 'function' ? config.fetchBytes : null;
  const scriptBytesFn = typeof config.loadScriptBytes === 'function' ? config.loadScriptBytes : null;
  const envFetch = env && typeof env.fetch === 'function' ? (url) => env.fetch(url) : null;
  const calls = { text: 0, bytes: 0, script: 0 };

  function hasAnyLoader() {
    return Boolean(fetchTextFn || fetchBytesFn || scriptBytesFn || envFetch);
  }

  async function fetchText(url) {
    calls.text += 1;
    let value;
    if (fetchTextFn) value = await fetchTextFn(url);
    else if (fetchBytesFn) value = await fetchBytesFn(url);
    else if (envFetch) value = await envFetch(url);
    else throw new Error(`no fetchText/fetchBytes/env.fetch loader available for ${url}`);
    return loadedValueToText(value, url);
  }

  async function fetchBytes(url, meta) {
    calls.bytes += 1;
    let value;
    if (fetchBytesFn) value = await fetchBytesFn(url, meta);
    else if (scriptBytesFn) value = await scriptBytesFn(url, meta);
    else if (fetchTextFn) value = await fetchTextFn(url);
    else if (envFetch) value = await envFetch(url);
    else throw new Error(`no fetchBytes/fetchText/env.fetch loader available for ${url}`);
    return loadedValueToScriptData(value, url);
  }

  async function loadScriptBytes(url, meta) {
    calls.script += 1;
    let value;
    if (scriptBytesFn) value = await scriptBytesFn(url, meta);
    else if (fetchBytesFn) value = await fetchBytesFn(url, meta);
    else if (fetchTextFn) value = await fetchTextFn(url);
    else if (envFetch) value = await envFetch(url);
    else throw new Error(`no script loader available for ${url}`);
    return loadedValueToScriptData(value, url);
  }

  return {
    hasAnyLoader,
    fetchText,
    fetchBytes,
    loadScriptBytes,
    getStats: () => ({ ...calls }),
  };
}

/** Find the first `<base href>` in document order and resolve it against the page URL. */
export function resolveDocumentBaseUrl(doc, pageBaseUrl) {
  const base = typeof pageBaseUrl === 'string' && pageBaseUrl.length > 0 ? pageBaseUrl : defaultBaseHref();
  if (!doc) return resolveUrl('', base) || base;
  let found = null;
  const visit = (node) => {
    if (found !== null || !node) return false;
    if (node.nodeType === 1 && tagLowerOf(node) === 'base') {
      const href = attrOf(node, 'href');
      if (href !== null && href.trim() !== '') {
        found = href.trim();
        return false;
      }
    }
    return true;
  };
  const walk = (node) => {
    if (!node || visit(node) === false) return;
    const kids = node.childNodes;
    if (kids && kids.length) for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
  };
  walk(doc);
  if (found === null) return base;
  return resolveUrl(found, base);
}

export function walkDocumentOrder(root, visit) {
  if (!root) return;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (visit(node) === false) continue;
    const kids = node.childNodes;
    if (kids && kids.length) {
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
  }
}

/**
 * Collect CSS sources in document order.
 * @returns {Array<{kind:'inline', text:string, index:number}|{kind:'external', href:string, url:string, media:string|null, index:number}>}
 */
export function collectCssSources(doc, pageBaseUrl) {
  const base = resolveDocumentBaseUrl(doc, pageBaseUrl);
  const sources = [];
  let index = 0;
  walkDocumentOrder(doc, (node) => {
    if (!node || node.nodeType !== 1) return true;
    const tag = tagLowerOf(node);
    if (tag === 'style') {
      const text = typeof node.textContent === 'string' ? node.textContent : '';
      sources.push({ kind: 'inline', index, text, media: attrOf(node, 'media') });
      index += 1;
      return false;
    }
    if (tag === 'link') {
      const rel = (attrOf(node, 'rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!rel.includes('stylesheet')) return false;
      if (attrOf(node, 'disabled') !== null) return false;
      const rawHref = attrOf(node, 'href');
      if (rawHref === null || rawHref.trim() === '') return false;
      const href = rawHref.trim();
      sources.push({
        kind: 'external',
        index,
        href,
        url: resolveUrl(href, base),
        media: attrOf(node, 'media'),
      });
      index += 1;
    }
    return true;
  });
  return sources;
}

/** Diagnostic list of script elements in document order. */
export function collectScriptEntries(doc) {
  const elements = collectScriptElements(doc);
  const out = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    const src = attrOf(el, 'src');
    const type = attrOf(el, 'type');
    const external = src !== null && src.trim() !== '';
    out.push({
      index: i,
      kind: external ? 'external' : 'inline',
      src: external ? src.trim() : null,
      type: type === null ? '' : type,
    });
  }
  return out;
}

/** Serialize the live document's documentElement (or fallback HTML) to an HTML string. */
export function serializeDocumentHtml(doc, fallbackHtml = '') {
  if (doc && doc.documentElement) {
    try {
      const inner = serializeNode(doc.documentElement);
      if (typeof inner === 'string' && inner.length > 0) return `<!DOCTYPE html>${inner}`;
    } catch {
      // Fall through to the raw source HTML.
    }
  }
  return typeof fallbackHtml === 'string' ? fallbackHtml : '';
}

/**
 * Build the HTML passed to the AIR1 runtime assembly: the live document (script mutations
 * included) with `<style>` elements removed, because inline style texts are supplied to the
 * assembly in the ordered `cssTexts` list alongside fetched external stylesheets.
 */
export function buildAssemblyHtml(doc, fallbackHtml = '') {
  if (doc && doc.documentElement && typeof doc.documentElement.cloneNode === 'function') {
    try {
      const clone = doc.documentElement.cloneNode(true);
      let removed = 0;
      if (clone && typeof clone.querySelectorAll === 'function') {
        const styles = Array.from(clone.querySelectorAll('style'));
        for (const el of styles) {
          if (el && el.parentNode && typeof el.parentNode.removeChild === 'function') {
            el.parentNode.removeChild(el);
            removed += 1;
          }
        }
      }
      const html = `<!DOCTYPE html>${serializeNode(clone)}`;
      if (html.length > '<!DOCTYPE html>'.length) {
        return { html, strippedStyles: removed, fallback: false };
      }
    } catch {
      // Fall through to the raw HTML when cloning/serialization is unavailable.
    }
  }
  return { html: typeof fallbackHtml === 'string' ? fallbackHtml : '', strippedStyles: 0, fallback: true };
}

/** All canvas elements in document order. */
export function listCanvasElements(doc) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return [];
  try {
    return Array.from(doc.querySelectorAll('canvas') || []);
  } catch {
    return [];
  }
}

export function isNodeConnected(node, doc) {
  if (!node || !doc) return false;
  let cur = node;
  let guard = 0;
  while (cur && guard < 10000) {
    if (cur === doc) return true;
    cur = cur.parentNode;
    guard += 1;
  }
  return false;
}

/**
 * Resolve the main game canvas: explicit `options.findMainCanvas(doc)`, `canvasId`,
 * `canvasSelector`, then the first canvas element in document order.
 */
export function findMainCanvas(doc, options = {}) {
  if (!doc) return null;
  if (typeof options.findMainCanvas === 'function') {
    try {
      const custom = options.findMainCanvas(doc);
      if (custom && typeof custom === 'object') return custom;
    } catch {
      return null;
    }
  }
  if (typeof options.canvasId === 'string' && options.canvasId.length > 0) {
    const byId = typeof doc.getElementById === 'function' ? doc.getElementById(options.canvasId) : null;
    if (byId && tagLowerOf(byId) === 'canvas') return byId;
  }
  if (typeof options.canvasSelector === 'string' && options.canvasSelector.length > 0) {
    try {
      const found = doc.querySelector(options.canvasSelector);
      if (found && tagLowerOf(found) === 'canvas') return found;
    } catch {
      // Ignore invalid selectors and fall through to the first canvas.
    }
  }
  const list = listCanvasElements(doc);
  return list.length > 0 ? list[0] : null;
}

/**
 * Detect the rendering mode from the canvas backend stats and document canvas elements:
 * - any WebGL2 passthrough request succeeded -> 'webgl2-3d'
 * - any canvas element or 2D context exists -> 'canvas2d'
 * - otherwise -> 'dom-ui'
 */
export function detectCanvasMode(doc, backend) {
  let stats = null;
  if (backend && typeof backend.getStats === 'function') {
    try {
      stats = backend.getStats();
    } catch {
      stats = null;
    }
  }
  if (stats && typeof stats.webgl2Passthroughs === 'number' && stats.webgl2Passthroughs > 0) {
    return 'webgl2-3d';
  }
  const canvases = listCanvasElements(doc);
  if (canvases.length > 0) return 'canvas2d';
  if (stats && typeof stats.contextsCreated === 'number' && stats.contextsCreated > 0) return 'canvas2d';
  return 'dom-ui';
}
