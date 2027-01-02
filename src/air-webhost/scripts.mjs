/**
 * Script collection and execution for the virtual document.
 *
 * - Collects <script> elements in document order (pre-order walk from the document
 *   root so scripts directly under the document are included).
 * - Classic scripts execute in document order: inline code synchronously via the
 *   injected evaluator, external scripts through the injected loader (loadBytes,
 *   loadScript, fetchBytes, or an injected fetch; UTF-8 bytes decoded in pure JS,
 *   Response-like results supported with non-ok failures rejected, relative URLs
 *   resolved against the document <base href> / virtual location).
 * - External classic scripts are deduped per runScripts call by resolved URL:
 *   duplicate <script src> elements share one loader invocation and one
 *   evaluation (load/evaluation failures are cached for the run and replayed
 *   per element); each element still settles its own entry and fires its own
 *   load/error event. Inline scripts and URLs differing in query string are
 *   distinct. Each external script element fires a non-bubbling `load` event
 *   only after successful evaluation, or an `error` event (once) when loading
 *   fails; evaluation failures report through the window only and fire
 *   neither element event.
 * - Module scripts (type="module") defer until after every non-deferred classic
 *   script, then run in document order among the deferred queue. External classic
 *   scripts with a `defer` attribute join the same deferred queue in document
 *   order (inline `defer` is a no-op in HTML). `async` on an external classic
 *   script takes precedence over `defer` when both are present, per HTML, and
 *   executes in fetch-completion order: async externals start loading
 *   immediately and race the serial document-order queue, settling (and, on
 *   failure, reporting) independently; the run finishes only after the serial
 *   queue and every started async script have settled. `nomodule` classic
 *   scripts are skipped in this module-capable host (pass
 *   `supportsModules: false` to runScripts to emulate a legacy host:
 *   `nomodule` classics then run and `type="module"` scripts are
 *   skipped instead). Static import/export
 *   syntax is supported by rewriting the
 *   module source into a strict wrapper evaluated by the injected evaluator (see
 *   modules.mjs):
 *     - relative (./, ../), root (/), protocol-relative (//) and absolute URL
 *       specifiers resolve against the importing module URL via resolveUrl()
 *       (inline modules use the document base URL); bare specifiers fail with
 *       MODULE_IMPORT_UNRESOLVED;
 *     - the dependency graph is loaded through the same injected loader, fetched
 *       depth-first in source order and evaluated post-order (dependencies before
 *       importers) with a per-run dedup cache keyed by absolute URL; inline entry
 *       modules are distinct records that share the document base URL; cycles share
 *       a placeholder namespace object and never recurse or evaluate twice;
 *       passthrough modules without module syntax are registered in the same URL
 *       cache so repeated <script src> tags or static imports evaluate them once;
 *     - after the graph is prepared, link validation rejects imports or named
 *       re-exports of names the dependency does not export (MODULE_SYNTAX_ERROR,
 *       phase module-syntax) before any module in the graph evaluates;
 *     - imports become `let` binding snapshots refreshed once after the graph
 *       settles, namespace imports hold the shared namespace object, exports are
 *       exposed through namespace getters (local `let`/`var` mutations stay visible
 *       through the namespace), named/namespace/star re-exports are forwarded, and
 *       `export *` excludes `default` and names provided ambiguously by two or more
 *       distinct star sources (an explicit local export wins); `import.meta` is
 *       exposed as a frozen `{ url, resolve }` object whose `url` is the
 *       module URL and whose `resolve(specifier)` resolves against it;
 *     - namespaces and raw export maps are null-prototype objects tagged
 *       `[object Module]`, so only own exports exist (`"toString" in ns` and
 *       `import { constructor }` cannot leak Object.prototype members);
 *     - dynamic import(...) resolves against the importing module URL and
 *       loads through the same per-run URL cache keyed by the full resolved
 *       URL including its query string (`?v=1` and `?v=2` are distinct
 *       modules evaluated once each; the same URL resolves the same
 *       namespace object with side effects run once); calls are serialized
 *       in call order so concurrent dynamic imports cannot race the cache;
 *       failures are cached and re-reject for later callers with the
 *       current importer attribution. Per spec, dynamic import() always
 *       returns a Promise: disposal, resolution, load, link and evaluation
 *       failures all surface as rejections of that promise, never as a
 *       synchronous throw out of the import() call; a dynamic import
 *       returns a promise for the target namespace and rejects with the
 *       structured MODULE_LOAD_ERROR / MODULE_IMPORT_UNRESOLVED /
 *       MODULE_SYNTAX_ERROR / MODULE_EVALUATE_ERROR codes; passing
 *       { allowDynamicImport: false } to runScripts restores the legacy
 *       transform-time MODULE_DYNAMIC_IMPORT_UNSUPPORTED failure; malformed
 *       import/export syntax fails with MODULE_SYNTAX_ERROR before the
 *       evaluator runs; import maps and attributes other than
 *       `type: "json"` and truly live imported named bindings are not supported
 *       (best-effort snapshots refreshed after graph evaluation; cyclic
 *       top-level reads of an unfinished exporter observe undefined). Top-level
 *       await is supported via an async wrapper (see modules.mjs): evaluation
 *       is awaited in dependency order, and an async wrapper's synchronous
 *       prefix captures its runtime slot before the first suspension. A
 *       dynamic import second argument is validated like native
 *       (`{ with | assert: { type } }`; `with` wins, non-object options and
 *       non-string or unsupported `type` values reject with a TypeError
 *       carrying code MODULE_SYNTAX_ERROR, before the specifier is resolved
 *       so malformed options win over resolution errors) and a `json` type loads the target
 *       as a JSON module regardless of pathname; `.json` pathname inference
 *       applies only when no explicit type is given. Source phase imports
 *       (`import source x from "spec"` and `import.source(specifier)`) load only
 *       the target module (`~single~` load: no dependency loading, linking or
 *       evaluation). Wasm targets — pathname ending `.wasm` (ignoring query/hash)
 *       or Response `content-type` containing `application/wasm` — are compiled
 *       with `WebAssembly.Module` from raw loader bytes (Uint8Array/ArrayBuffer/
 *       views/arrays or Response.arrayBuffer()) and cached per URL per runScripts
 *       call (success and failure cached, same WebAssembly.Module object shared
 *       across static and dynamic source imports). Non-Wasm targets (ordinary JS
 *       and JSON have no module source object) fail with a `SyntaxError` carrying
 *       code MODULE_SYNTAX_ERROR (static imports fail link at phase
 *       `module-syntax` before any module body evaluates; dynamic imports reject
 *       their promise). Transport/load failures reject with MODULE_LOAD_ERROR
 *       (`module-load` phase for static imports); a cached source failure is
 *       re-attributed to each repeat caller (fresh importer/specifier/message
 *       from the cached cause, still one fetch); specifier resolution or
 *       ToString failures reject with MODULE_IMPORT_UNRESOLVED; invalid Wasm
 *       bytes or missing `WebAssembly.Module` report MODULE_SYNTAX_ERROR with
 *       `cause` preserved. Static source bindings are exposed on
 *       `slot.sourceImports` (never linked against `default` export names) and
 *       are not listed in `entry.dependencies` or `entry.exports` evaluation
 *       order; `entry.imports` records them with `phase: "source"`. JSON clones preserve
 *       `__proto__` as an own data property. JSON
 *       modules (`type: "json"` or a `.json` pathname) are parsed by the loader
 *       and exposed as a frozen sealed namespace whose `default` is a frozen
 *       deep clone of the parsed value, with one named export per top-level
 *       key (frozen deep clones, identity-stable across reads).
 *   Module entries record `moduleUrl`, `exports` (namespace keys), `imports` (per
 *   declaration specifier/url/bindings) and `dependencies` (post-order URLs).
 *   Module scripts without any module syntax (nor top-level await) still pass
 *   their raw text to the evaluator, preserving the classic sync path; a
 *   passthrough module whose awaited evaluator result is thenable is awaited
 *   before the entry completes.
 * - DOMContentLoaded dispatches on the document (window capture runs before
 *   document listeners, window bubble after them) once the serial
 *   (parser-order + deferred) queue finishes; still-loading `async` scripts do
 *   not delay it (native HTML semantics). The load event (and window.onload)
 *   dispatches on the window only after every started `async` plan has also
 *   settled.
 * - Script load/evaluation errors are reported through the injected reportError
 *   callback (window error event + host error list) and subsequent scripts continue
 *   unless stopOnError is set. Module graph errors use structured codes/phases:
 *   MODULE_LOAD_ERROR (module-load), MODULE_IMPORT_UNRESOLVED (module-resolve),
 *   MODULE_SYNTAX_ERROR / MODULE_DYNAMIC_IMPORT_UNSUPPORTED (module-syntax) and
 *   MODULE_EVALUATE_ERROR (module-evaluate); an entry module's own evaluation
 *   throw keeps the classic phase 'evaluate' / SCRIPT_EVALUATION_ERROR behavior.
 *   A cached dependency failure is re-attributed to the entry currently reporting
 *   it (importerUrl / "imported by" reflect that entry, while moduleUrl/filename
 *   keep pointing at the failing dependency); a cached passthrough module that
 *   failed earlier as its own entry shares this dependency attribution when later
 *   imported (while repeated direct script entries keep the classic evaluate
 *   phase). Source load failures are cached by URL as well: a direct
 *   <script type="module" src> entry of that URL reports the classic load phase /
 *   SCRIPT_LOAD_ERROR with the raw loader error, later direct entries reuse that
 *   cached error without refetching, and importers get a fresh MODULE_LOAD_ERROR
 *   naming their own specifier/importerUrl, so a failing URL is fetched once
 *   across direct src tags and module imports.
 * - Classic (non-module) script evaluator meta carries
 *   `importModuleDynamically(specifier[, options])`, a bridge that resolves the
 *   specifier against the script URL (inline scripts use the document base URL)
 *   and loads the target through the same module cache, link validation and
 *   evaluation as module dynamic imports, returning a Promise for the target
 *   namespace (with the same structured MODULE_* rejections and importer
 *   attribution). Dynamic import in a classic script is otherwise the
 *   evaluator's own concern: an evaluator that cannot perform dynamic imports
 *   surfaces its own error (for example vm's
 *   ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING) through the classic 'evaluate' error.
 *   Classic meta also carries `createSyntheticModule(namespace,
 *   SyntheticModuleClass)`, which wraps a host namespace in a real
 *   vm.SyntheticModule when the evaluator supplies its constructor, so a
 *   node:vm evaluator can return a genuine vm.Module from its
 *   `importModuleDynamically` callback instead of the host's plain
 *   namespace object (which vm rejects with ERR_VM_MODULE_NOT_MODULE); see
 *   `createSyntheticModuleForNamespace` below. Module evaluator meta
 *   (entry and dependency records, see `buildModuleEvalMeta`) carries the
 *   same `createSyntheticModule` helper, so a module-path evaluator can
 *   construct a genuine vm.Module for its own `importModuleDynamically`
 *   callback without reaching for the transformed-code runtime slot.
 *   report, and later scripts still run unless stopOnError is set. Once the
 *   host is disposed (the runner's `isDisposed` predicate, when supplied,
 *   reports true), the classic bridge and all module dynamic imports,
 *   including imports of already-evaluated cached namespaces, reject with
 *   a structured MODULE_EVALUATE_ERROR ("host has been disposed") instead
 *   of fetching or evaluating; an import whose evaluation has not yet begun
 *   rejects before evaluation, while one already evaluating finishes.
 * - A URL record is committed to one module type (JavaScript, or JSON when
 *   requested with `type: "json"` or inferred from a `.json` pathname). A later
 *   import of the same URL with a conflicting type is rejected instead of
 *   silently reusing the record: static import/re-export edges fail with
 *   MODULE_SYNTAX_ERROR at link time (phase module-syntax, naming the importer,
 *   dependency URL and specifier) before any module in the graph evaluates, a
 *   dynamic import rejects with a TypeError carrying code MODULE_SYNTAX_ERROR and
 *   `dependencyUrl`, and a direct <script type="module" src> entry whose URL was
 *   loaded as JSON reports the same conflict at phase module-syntax. Two requests
 *   of the same type (including `.json` inference and an explicit json
 *   attribute) keep sharing one record and one fetch.
 * - runScripts always returns a Promise. When every script/evaluator/loader is
 *   synchronous, classic scripts and lifecycle events complete before the call
 *   returns and the promise is already resolved; asynchronous steps continue via
 *   promise continuations in the same order.
 *
 * No eval / new Function / dynamic import here: the evaluator is always injected.
 */
import { VEvent } from '../air-vnode/events.mjs';
import { parseUrl, resolveUrl } from './url.mjs';
import {
  MODULE_ERROR_CODES,
  MODULE_RUNTIME_KEY,
  createModuleError,
  detectModuleImportsExports,
  resolveModuleSpecifier,
  transformModuleSource,
} from './modules.mjs';

export { detectModuleImportsExports };

function tagLowerOf(node) {
  return typeof node._tagLower === 'string'
    ? node._tagLower
    : String(node.tagName || node.nodeName || '').toLowerCase();
}

function walkDocumentOrder(doc, visit) {
  if (!doc) return;
  if (Array.isArray(doc.childNodes) && doc.childNodes.length > 0) {
    const walk = (node) => {
      if (!node || visit(node) === false) return;
      const kids = node.childNodes;
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
      }
    };
    walk(doc);
    return;
  }
  if (doc.documentElement) {
    const walk = (node) => {
      if (!node || visit(node) === false) return;
      const kids = node.childNodes;
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
      }
    };
    walk(doc.documentElement);
  }
}

export function collectScriptElements(doc) {
  const out = [];
  if (!doc) return out;
  walkDocumentOrder(doc, (node) => {
    if (node.nodeType === 1 && tagLowerOf(node) === 'script') out.push(node);
    return true;
  });
  return out;
}

function findFirstBaseHref(doc) {
  if (!doc) return null;
  let found = null;
  walkDocumentOrder(doc, (node) => {
    if (found !== null) return false;
    if (node.nodeType === 1 && tagLowerOf(node) === 'base') {
      const href = attrOf(node, 'href');
      if (href !== null && href.trim() !== '') {
        found = href;
        return false;
      }
    }
    return true;
  });
  return found;
}

function resolveDocumentBase(doc, pageHref) {
  const baseHref = findFirstBaseHref(doc);
  if (baseHref === null) return pageHref;
  return resolveUrl(baseHref, pageHref);
}

const JS_MIME_TYPES = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'text/jscript',
  'text/livescript',
  'application/x-javascript',
  'text/x-javascript',
]);

function normalizeScriptType(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim().toLowerCase();
  const semi = s.indexOf(';');
  return (semi >= 0 ? s.slice(0, semi) : s).trim();
}

function attrOf(el, name) {
  if (!el || typeof el.getAttribute !== 'function') return null;
  const value = el.getAttribute(name);
  return value === null || value === undefined ? null : String(value);
}

function classifyScript(el, options) {
  // The host supports ECMAScript modules, so a classic <script nomodule>
  // is skipped entirely (matching a module-capable browser), unless the
  // caller opts into a legacy no-modules host with `supportsModules: false`.
  // `type="module"` ignores `nomodule` natively.
  const supportsModules = !(options && options.supportsModules === false);
  const type = normalizeScriptType(attrOf(el, 'type'));
  if (type === 'module') {
    if (!supportsModules) {
      return { kind: 'unsupported', reason: 'skipped due to type="module" in a host with supportsModules: false' };
    }
    return { kind: 'module', reason: null };
  }
  if (JS_MIME_TYPES.has(type)) {
    if (supportsModules && hasBooleanAttribute(el, 'nomodule')) {
      return { kind: 'unsupported', reason: 'skipped due to nomodule attribute in module-capable host' };
    }
    return { kind: 'classic', reason: null };
  }
  return { kind: 'unsupported', reason: `unsupported script type "${type}"` };
}

function hasBooleanAttribute(el, name) {
  if (!el) return false;
  if (typeof el.hasAttribute === 'function') {
    return el.hasAttribute(name) === true;
  }
  return attrOf(el, name) !== null;
}

/**
 * Pure JS UTF-8 decoding (string passthrough for string loaders).
 * Supports Uint8Array / Buffer / ArrayBuffer / ArrayBuffer views / byte arrays.
 * Returns null for unsupported inputs. Invalid byte sequences become U+FFFD.
 */
export function decodeUtf8Bytes(input) {
  if (typeof input === 'string') return input;
  let bytes = null;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (
    input && typeof input === 'object'
    && input.buffer instanceof ArrayBuffer
    && typeof input.byteOffset === 'number'
    && typeof input.byteLength === 'number'
  ) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (Array.isArray(input)) {
    bytes = Uint8Array.from(input, (v) => Number(v) & 0xff);
  } else {
    return null;
  }
  const len = bytes.length;
  let i = 0;
  if (len >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  let out = '';
  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 < len && (bytes[i + 1] & 0xc0) === 0x80) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
        i += 2;
        continue;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 < len && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80) {
        const cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
        if (cp >= 0x800 && !(cp >= 0xd800 && cp <= 0xdfff)) {
          out += String.fromCharCode(cp);
          i += 3;
          continue;
        }
      }
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (
        i + 3 < len
        && (bytes[i + 1] & 0xc0) === 0x80
        && (bytes[i + 2] & 0xc0) === 0x80
        && (bytes[i + 3] & 0xc0) === 0x80
      ) {
        const cp = ((b0 & 0x07) << 18)
          | ((bytes[i + 1] & 0x3f) << 12)
          | ((bytes[i + 2] & 0x3f) << 6)
          | (bytes[i + 3] & 0x3f);
        if (cp >= 0x10000 && cp <= 0x10ffff) {
          out += String.fromCodePoint(cp);
          i += 4;
          continue;
        }
      }
    }
    out += '\ufffd';
    i += 1;
  }
  return out;
}

function isResponseLike(value) {
  if (!value || typeof value !== 'object') return false;
  return typeof value.arrayBuffer === 'function' || typeof value.text === 'function';
}

function responseLoadError(response, url) {
  const status = response && response.status !== undefined ? response.status : null;
  const detail = status !== null && status !== undefined && status !== ''
    ? `fetch failed (${status}) for ${url}`
    : `fetch failed for ${url}`;
  const err = new Error(detail);
  err.code = 'SCRIPT_LOAD_ERROR';
  err.status = status;
  return err;
}

function unsupportedLoadedError(url) {
  const err = new Error(`Script load failed for ${url}: loader returned unsupported data`);
  err.code = 'SCRIPT_LOAD_ERROR';
  return err;
}

function isThenable(value) {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

function errorText(err) {
  if (err && err.message !== undefined) return String(err.message);
  return String(err);
}

function moduleFailurePhase(code) {
  if (code === MODULE_ERROR_CODES.LOAD) return 'module-load';
  if (code === MODULE_ERROR_CODES.RESOLVE) return 'module-resolve';
  if (code === MODULE_ERROR_CODES.SYNTAX || code === MODULE_ERROR_CODES.DYNAMIC_IMPORT) return 'module-syntax';
  if (code === MODULE_ERROR_CODES.EVALUATE) return 'module-evaluate';
  return 'evaluate';
}

function moduleErrorFields(err) {
  const fields = {};
  if (!err || typeof err !== 'object') return fields;
  for (const key of ['moduleUrl', 'dependencyUrl', 'importerUrl', 'specifier']) {
    if (typeof err[key] === 'string') fields[key] = err[key];
  }
  if (typeof err.line === 'number' && Number.isFinite(err.line)) fields.line = err.line;
  return fields;
}

function failureAttributedToEntry(err, entryUrl) {
  if (!err || typeof err !== 'object' || typeof entryUrl !== 'string' || entryUrl.length === 0) return err;
  if (typeof err.importerUrl !== 'string' || err.importerUrl.length === 0) return err;
  if (err.importerUrl === entryUrl || err.moduleUrl === entryUrl) return err;
  if (err.moduleUrl === err.importerUrl) return err;
  const previousImporter = err.importerUrl;
  let message = err.message !== undefined ? String(err.message) : String(err);
  const needle = `imported by ${previousImporter}`;
  if (message.indexOf(needle) >= 0) message = message.split(needle).join(`imported by ${entryUrl}`);
  else if (message.indexOf(entryUrl) < 0) message = `${message} (imported by ${entryUrl})`;
  const fields = { importerUrl: entryUrl };
  if (typeof err.moduleUrl === 'string') fields.moduleUrl = err.moduleUrl;
  if (typeof err.dependencyUrl === 'string') fields.dependencyUrl = err.dependencyUrl;
  if (typeof err.specifier === 'string') fields.specifier = err.specifier;
  if (typeof err.line === 'number') fields.line = err.line;
  if (err.cause !== undefined) fields.cause = err.cause;
  const code = typeof err.code === 'string' && err.code.length > 0 ? err.code : MODULE_ERROR_CODES.EVALUATE;
  return createModuleError(code, message, fields);
}

/**
 * Build a vm-compatible SyntheticModule-like adapter for a host module
 * namespace, for evaluators that need a real vm.Module subclass instance
 * (node:vm with --experimental-vm-modules). The host namespace objects are
 * null-prototype getters objects and cannot be returned to vm directly
 * (ERR_VM_MODULE_NOT_MODULE). The adapter class is supplied by the caller
 * through `SyntheticModuleClass` (the evaluator's vm.SyntheticModule
 * constructor) so this module stays free of node: imports; when no class
 * is available the namespace itself is returned unchanged.
 *
 * Export values are captured eagerly at evaluate time. Native module
 * namespaces are live, so a `let` export mutated later is observed
 * through the host namespace but not through this synthetic copy; the
 * adapter is therefore only a transport for the dynamic-import bridge,
 * not a live-binding emulation.
 *
 * @param {object} namespace host module namespace (getter object)
 * @param {Function} [SyntheticModuleClass] vm.SyntheticModule constructor
 * @returns {object} synthetic module instance, or the namespace itself
 *   when no constructor is available
 */
export function createSyntheticModuleForNamespace(namespace, SyntheticModuleClass) {
  if (typeof SyntheticModuleClass !== 'function' || !namespace || typeof namespace !== 'object') {
    return namespace;
  }
  const names = Object.keys(namespace);
  const values = {};
  for (const name of names) {
    try {
      values[name] = namespace[name];
    } catch (err) {
      throw createModuleError(
        MODULE_ERROR_CODES.EVALUATE,
        `Module namespace export "${name}" could not be read: ${errorText(err)}`,
        { exportName: name, cause: err },
      );
    }
  }
  const mod = new SyntheticModuleClass(names, function () {
    for (const name of names) {
      this.setExport(name, values[name]);
    }
  });
  return mod;
}

const PRESCRIPTS_VERSION = 1;
const PRESCRIPTS_DEFAULT_TIMEOUT_MS = 1200;
const PRESCRIPTS_ABSENT = Symbol('prescripts-absent');

function resolveHostGlobal() {
  if (typeof GameGlobal !== 'undefined' && GameGlobal) return GameGlobal;
  if (typeof window !== 'undefined' && window) return window;
  if (typeof self !== 'undefined' && self) return self;
  if (typeof global !== 'undefined' && global) return global;
  return undefined;
}

function prescriptsFnv1a32(text) {
  let hash = 0x811c9dc5;
  const len = text.length;
  const limit = len - 7;
  let i = 0;
  for (; i < limit; i += 8) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
    hash ^= text.charCodeAt(i + 1);
    hash = Math.imul(hash, 0x01000193);
    hash ^= text.charCodeAt(i + 2);
    hash = Math.imul(hash, 0x01000193);
    hash ^= text.charCodeAt(i + 3);
    hash = Math.imul(hash, 0x01000193);
    hash ^= text.charCodeAt(i + 4);
    hash = Math.imul(hash, 0x01000193);
    hash ^= text.charCodeAt(i + 5);
    hash = Math.imul(hash, 0x01000193);
    hash ^= text.charCodeAt(i + 6);
    hash = Math.imul(hash, 0x01000193);
    hash ^= text.charCodeAt(i + 7);
    hash = Math.imul(hash, 0x01000193);
  }
  for (; i < len; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

const PRESCRIPTS_JSON_HEX = '0123456789abcdef';
const PRESCRIPTS_JSON_OMIT = {};

function prescriptsFnvRange(text, start, end, hash) {
  hash = hash | 0;
  let i = start;
  const limit = end - 7;
  for (; i < limit; i += 8) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    hash = Math.imul(hash ^ text.charCodeAt(i + 1), 0x01000193);
    hash = Math.imul(hash ^ text.charCodeAt(i + 2), 0x01000193);
    hash = Math.imul(hash ^ text.charCodeAt(i + 3), 0x01000193);
    hash = Math.imul(hash ^ text.charCodeAt(i + 4), 0x01000193);
    hash = Math.imul(hash ^ text.charCodeAt(i + 5), 0x01000193);
    hash = Math.imul(hash ^ text.charCodeAt(i + 6), 0x01000193);
    hash = Math.imul(hash ^ text.charCodeAt(i + 7), 0x01000193);
  }
  for (; i < end; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return hash;
}

function prescriptsFnvLiteral(text, hash) {
  return prescriptsFnvRange(text, 0, text.length, hash);
}

function prescriptsHashJsonString(text, hash) {
  let h = hash;
  h = Math.imul(h ^ 34, 0x01000193);
  const len = text.length;
  for (let i = 0; i < len;) {
    const c = text.charCodeAt(i);
    if (c >= 0x20 && c !== 34 && c !== 92 && (c < 0xd800 || c > 0xdfff)) {
      const start = i;
      i += 1;
      while (i < len) {
        const next = text.charCodeAt(i);
        if (next < 0x20 || next === 34 || next === 92 || (next >= 0xd800 && next <= 0xdfff)) break;
        i += 1;
      }
      h = prescriptsFnvRange(text, start, i, h);
      continue;
    }
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        h = Math.imul(h ^ c, 0x01000193);
        h = Math.imul(h ^ low, 0x01000193);
        i += 2;
        continue;
      }
    }
    if (c === 34) {
      h = prescriptsFnvLiteral('\\"', h);
    } else if (c === 92) {
      h = prescriptsFnvLiteral('\\\\', h);
    } else if (c === 8) {
      h = prescriptsFnvLiteral('\\b', h);
    } else if (c === 9) {
      h = prescriptsFnvLiteral('\\t', h);
    } else if (c === 10) {
      h = prescriptsFnvLiteral('\\n', h);
    } else if (c === 12) {
      h = prescriptsFnvLiteral('\\f', h);
    } else if (c === 13) {
      h = prescriptsFnvLiteral('\\r', h);
    } else {
      h = Math.imul(h ^ 92, 0x01000193);
      h = Math.imul(h ^ 117, 0x01000193);
      h = Math.imul(h ^ PRESCRIPTS_JSON_HEX.charCodeAt((c >>> 12) & 15), 0x01000193);
      h = Math.imul(h ^ PRESCRIPTS_JSON_HEX.charCodeAt((c >>> 8) & 15), 0x01000193);
      h = Math.imul(h ^ PRESCRIPTS_JSON_HEX.charCodeAt((c >>> 4) & 15), 0x01000193);
      h = Math.imul(h ^ PRESCRIPTS_JSON_HEX.charCodeAt(c & 15), 0x01000193);
    }
    i += 1;
  }
  return Math.imul(h ^ 34, 0x01000193);
}

function prescriptsStreamJsonInto(value, hash, stack, key) {
  if (value === null) return prescriptsFnvLiteral('null', hash);
  const type = typeof value;
  if (type === 'string') return prescriptsHashJsonString(value, hash);
  if (type === 'number') return prescriptsFnvLiteral(Number.isFinite(value) ? String(value) : 'null', hash);
  if (type === 'boolean') return value ? prescriptsFnvLiteral('true', hash) : prescriptsFnvLiteral('false', hash);
  if (type === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
  if (type !== 'object') return PRESCRIPTS_JSON_OMIT;

  if (typeof value.toJSON === 'function') {
    return prescriptsStreamJsonInto(value.toJSON(key), hash, stack, key);
  }
  if (stack.indexOf(value) !== -1) {
    throw new TypeError('Converting circular structure to JSON');
  }
  stack.push(value);
  if (Array.isArray(value)) {
    hash = Math.imul(hash ^ 91, 0x01000193);
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) hash = Math.imul(hash ^ 44, 0x01000193);
      const itemHash = prescriptsStreamJsonInto(value[i], hash, stack, String(i));
      hash = itemHash === PRESCRIPTS_JSON_OMIT ? prescriptsFnvLiteral('null', hash) : itemHash;
    }
    stack.pop();
    return Math.imul(hash ^ 93, 0x01000193);
  }

  hash = Math.imul(hash ^ 123, 0x01000193);
  const keys = Object.keys(value);
  let wrote = false;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    let candidate = hash;
    if (wrote) candidate = Math.imul(candidate ^ 44, 0x01000193);
    candidate = prescriptsHashJsonString(k, candidate);
    candidate = Math.imul(candidate ^ 58, 0x01000193);
    const childHash = prescriptsStreamJsonInto(value[k], candidate, stack, k);
    if (childHash !== PRESCRIPTS_JSON_OMIT) {
      hash = childHash;
      wrote = true;
    }
  }
  stack.pop();
  return Math.imul(hash ^ 125, 0x01000193);
}

function prescriptsJsonFnv1a32Stream(value) {
  const hash = prescriptsStreamJsonInto(value, 0x811c9dc5, [], '');
  return (hash === PRESCRIPTS_JSON_OMIT ? prescriptsFnvLiteral('null', 0x811c9dc5) : hash) >>> 0;
}

// Memoized URL/rel derivation for prescripts entries. Entries are created
// inside buildPrescriptsLookup() and stay private to this module: the lookup
// index is closure-private, matchPrescriptEntry() callers only consume
// `found.parsed`, and the parts object returned here is only read by the
// lookup builder and matching predicates, never exposed. A cached record is
// reused only while entry.url, entry.rel and entry.path are unchanged.
const prescriptsEntryPartsCache = new WeakMap();

// Memoized prescriptsParsedHash() results keyed by the parsed object
// reference. The hash streams the exact JSON token sequence through FNV-1a
// without materializing a multi-megabyte JSON string. The cache record
// validates the entry URL string, the parsed.code string reference and a
// signature of the remaining hashed fields, so an in-place mutation of
// entry.parsed (even when the payload object is supplied by a custom sidecar
// fetch) recomputes the hash instead of accepting a stale value. Sidecar entries never escape the runtime:
// buildPrescriptsLookup() returns only lookup maps held in the run closure,
// matchPrescriptEntry() is module-private and both call sites discard
// `found.entry`, and evaluator metadata only carries copied import/export
// descriptors (never the parsed object itself).
const prescriptsParsedHashCache = new WeakMap();

function prescriptsParsedHashSignature(parsed) {
  return JSON.stringify([
    parsed.imports,
    parsed.dependencies,
    parsed.localExports,
    parsed.exportSpecs,
    parsed.staticExportNames,
    parsed.passthrough,
  ]);
}

function prescriptsParsedHash(moduleUrl, parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const code = parsed.code;
  const signature = prescriptsParsedHashSignature(parsed);
  const cached = prescriptsParsedHashCache.get(parsed);
  if (cached && cached.url === moduleUrl && cached.code === code && cached.signature === signature) {
    return cached.hash;
  }
  const hash = prescriptsJsonFnv1a32Stream([
    moduleUrl,
    code,
    parsed.imports,
    parsed.dependencies,
    parsed.localExports,
    parsed.exportSpecs,
    parsed.staticExportNames,
    parsed.passthrough,
  ]);
  prescriptsParsedHashCache.set(parsed, { url: moduleUrl, code, signature, hash });
  return hash;
}

function prescriptsIsStr(value) {
  return typeof value === 'string';
}

function prescriptsIsNonEmptyObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function prescriptsValidDependency(dep) {
  return prescriptsIsNonEmptyObject(dep) && prescriptsIsStr(dep.specifier) && prescriptsIsStr(dep.url);
}

function prescriptsValidImport(imp) {
  if (!prescriptsIsNonEmptyObject(imp) || !prescriptsIsStr(imp.specifier) || !prescriptsIsStr(imp.url)) return false;
  if (!Array.isArray(imp.bindings)) return false;
  for (const binding of imp.bindings) {
    if (!prescriptsIsNonEmptyObject(binding) || !prescriptsIsStr(binding.imported) || !prescriptsIsStr(binding.local)) return false;
  }
  return true;
}

function prescriptsValidLocalExport(exp) {
  return prescriptsIsNonEmptyObject(exp) && prescriptsIsStr(exp.exported) && prescriptsIsStr(exp.local);
}

function prescriptsValidReexport(entry) {
  return prescriptsIsNonEmptyObject(entry) && prescriptsIsStr(entry.specifier) && prescriptsIsStr(entry.url)
    && prescriptsIsStr(entry.imported) && prescriptsIsStr(entry.exported);
}

function prescriptsValidNamespaceReexport(entry) {
  return prescriptsIsNonEmptyObject(entry) && prescriptsIsStr(entry.specifier) && prescriptsIsStr(entry.url)
    && prescriptsIsStr(entry.exported);
}

function prescriptsValidStarReexport(entry) {
  return prescriptsIsNonEmptyObject(entry) && prescriptsIsStr(entry.specifier) && prescriptsIsStr(entry.url);
}

function prescriptsValidExportSpec(spec) {
  if (!prescriptsIsNonEmptyObject(spec) || !prescriptsIsStr(spec.kind) || !prescriptsIsStr(spec.exported)) return false;
  if (spec.kind === 'local') return true;
  if (spec.kind === 'named') return prescriptsIsStr(spec.imported) && prescriptsIsStr(spec.url);
  if (spec.kind === 'namespace') return prescriptsIsStr(spec.url);
  return false;
}

function sidecarTypeKey(attributeType, phase) {
  return phase === 'source' ? 'source' : (attributeType || 'javascript');
}

function sidecarEdgeKey(url, attributeType, phase) {
  return url + '\n' + sidecarTypeKey(attributeType, phase);
}

function isValidSidecarParsed(parsed) {
  if (!prescriptsIsNonEmptyObject(parsed)) return false;
  if (!prescriptsIsStr(parsed.code) || typeof parsed.passthrough !== 'boolean') return false;
  if (parsed.json) return false;
  if (!prescriptsIsStr(parsed.url)) return false;
  if (!Array.isArray(parsed.dependencies) || !Array.isArray(parsed.imports)) return false;
  if (!Array.isArray(parsed.staticExportNames) || !Array.isArray(parsed.localExports)) return false;
  if (!Array.isArray(parsed.exportSpecs) || !Array.isArray(parsed.namedReexports)) return false;
  if (!Array.isArray(parsed.namespaceReexports) || !Array.isArray(parsed.starReexports)) return false;
  if (!Array.isArray(parsed.exportNames)) return false;
  if (parsed.passthrough) {
    return parsed.dependencies.length === 0 && parsed.imports.length === 0
      && parsed.localExports.length === 0 && parsed.namedReexports.length === 0
      && parsed.namespaceReexports.length === 0 && parsed.starReexports.length === 0
      && parsed.exportSpecs.length === 0 && parsed.staticExportNames.length === 0
      && parsed.exportNames.length === 0;
  }
  for (const dep of parsed.dependencies) {
    if (!prescriptsValidDependency(dep)) return false;
  }
  for (const imp of parsed.imports) {
    if (!prescriptsValidImport(imp)) return false;
  }
  for (const exp of parsed.localExports) {
    if (!prescriptsValidLocalExport(exp)) return false;
  }
  for (const re of parsed.namedReexports) {
    if (!prescriptsValidReexport(re)) return false;
  }
  for (const re of parsed.namespaceReexports) {
    if (!prescriptsValidNamespaceReexport(re)) return false;
  }
  for (const re of parsed.starReexports) {
    if (!prescriptsValidStarReexport(re)) return false;
  }
  for (const spec of parsed.exportSpecs) {
    if (!prescriptsValidExportSpec(spec)) return false;
  }
  for (const name of parsed.staticExportNames) {
    if (!prescriptsIsStr(name)) return false;
  }
  const expectedNames = parsed.exportSpecs.map((spec) => spec.exported);
  if (parsed.staticExportNames.length !== expectedNames.length || parsed.exportNames.length !== expectedNames.length) return false;
  const localSpecs = parsed.exportSpecs.filter((spec) => spec.kind === 'local');
  const namedSpecs = parsed.exportSpecs.filter((spec) => spec.kind === 'named');
  const namespaceSpecs = parsed.exportSpecs.filter((spec) => spec.kind === 'namespace');
  if (localSpecs.length !== parsed.localExports.length
    || namedSpecs.length !== parsed.namedReexports.length
    || namespaceSpecs.length !== parsed.namespaceReexports.length) return false;
  for (let i = 0; i < expectedNames.length; i += 1) {
    if (parsed.staticExportNames[i] !== expectedNames[i] || parsed.exportNames[i] !== expectedNames[i]) return false;
  }
  for (let i = 0; i < localSpecs.length; i += 1) {
    if (localSpecs[i].exported !== parsed.localExports[i].exported) return false;
  }
  for (let i = 0; i < namedSpecs.length; i += 1) {
    if (namedSpecs[i].exported !== parsed.namedReexports[i].exported
      || namedSpecs[i].imported !== parsed.namedReexports[i].imported
      || namedSpecs[i].url !== parsed.namedReexports[i].url) return false;
  }
  for (let i = 0; i < namespaceSpecs.length; i += 1) {
    if (namespaceSpecs[i].exported !== parsed.namespaceReexports[i].exported
      || namespaceSpecs[i].url !== parsed.namespaceReexports[i].url) return false;
  }
  return true;
}

function isValidSidecarGraphContract(parsed, runtimeUrl) {
  if (!isValidSidecarParsed(parsed)) return false;
  if (parsed.passthrough) return true;
  const depKeys = new Set();
  for (const dep of parsed.dependencies) {
    let resolved;
    try {
      resolved = resolveModuleSpecifier(dep.specifier, runtimeUrl);
    } catch {
      return false;
    }
    if (resolved !== dep.url) return false;
    const key = sidecarEdgeKey(dep.url, dep.attributeType, dep.phase);
    if (depKeys.has(key)) return false;
    depKeys.add(key);
  }
  const edgeKeys = new Set();
  const addEdge = (url, attributeType, phase) => {
    const key = sidecarEdgeKey(url, attributeType, phase);
    edgeKeys.add(key);
  };
  for (const imp of parsed.imports) addEdge(imp.url, imp.attributeType, imp.phase === 'source' ? 'source' : undefined);
  for (const re of parsed.namedReexports) addEdge(re.url, re.attributeType, undefined);
  for (const re of parsed.namespaceReexports) addEdge(re.url, re.attributeType, undefined);
  for (const re of parsed.starReexports) addEdge(re.url, re.attributeType, undefined);
  if (edgeKeys.size !== depKeys.size) return false;
  for (const key of edgeKeys) {
    if (!depKeys.has(key)) return false;
  }
  for (const imp of parsed.imports) {
    if (imp.phase === 'source') continue;
    for (const binding of imp.bindings) {
      if (binding.imported === '*') {
        if (!parsed.code.includes('const ' + binding.local + ' = ')) return false;
      } else if (!parsed.code.includes('[' + JSON.stringify(binding.imported) + ']')) {
        return false;
      }
    }
  }
  for (const exp of parsed.localExports) {
    if (!parsed.code.includes('get ' + JSON.stringify(exp.exported) + '() { return ' + exp.local + '; }')) return false;
  }
  return true;
}

function prescriptsDecodePath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

const PRESCRIPTS_ORIGIN_PATHNAME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/;

function computePrescriptsEntryParts(entry) {
  const parsed = parseUrl(entry.url);
  if (!parsed || !prescriptsIsStr(parsed.pathname)) return null;
  let pathname = prescriptsDecodePath(parsed.pathname);
  const m = PRESCRIPTS_ORIGIN_PATHNAME_RE.exec(entry.url);
  const originPathname = m ? prescriptsDecodePath(m[1] || '/') : pathname;
  const search = prescriptsIsStr(parsed.search) ? parsed.search : '';
  let rel = '';
  if (prescriptsIsStr(entry.rel)) rel = entry.rel;
  else if (prescriptsIsStr(entry.path)) rel = entry.path.replace(/^\/+/, '');
  if (!pathname) return null;
  if (pathname.charAt(0) !== '/') pathname = originPathname;
  return { pathname, search, rel };
}

function prescriptsEntryParts(entry) {
  if (!prescriptsIsNonEmptyObject(entry) || !prescriptsIsStr(entry.url)) return null;
  const cached = prescriptsEntryPartsCache.get(entry);
  if (cached && cached.url === entry.url && cached.rel === entry.rel && cached.path === entry.path) {
    return cached.parts;
  }
  const parts = computePrescriptsEntryParts(entry);
  prescriptsEntryPartsCache.set(entry, { url: entry.url, rel: entry.rel, path: entry.path, parts });
  return parts;
}

function buildPrescriptsLookup(doc) {
  const byRelSearch = new Map();
  const byPathSearch = new Map();
  const push = (map, key, entry) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(entry);
  };
  for (const entry of doc.entries) {
    if (!prescriptsIsNonEmptyObject(entry)) continue;
    if (entry.allowDynamicImport !== true) continue;
    const parts = prescriptsEntryParts(entry);
    if (!parts) continue;
    if (parts.rel) push(byRelSearch, parts.rel + parts.search, entry);
    push(byPathSearch, parts.pathname + parts.search, entry);
  }
  return { byRelSearch, byPathSearch };
}

function runtimeRelToGame(runtimePathname) {
  const idx = runtimePathname.indexOf('/game/');
  if (idx < 0) return null;
  const rel = runtimePathname.slice(idx + '/game/'.length);
  return rel.length > 0 ? rel : null;
}

function sidecarEntryPositivelyMatches(entry, runtimePathname, runtimeSearch, runtimeRel) {
  const parts = prescriptsEntryParts(entry);
  if (!parts) return false;
  if (parts.search !== runtimeSearch) return false;
  if (parts.pathname === runtimePathname) return true;
  return !!(runtimeRel && parts.rel && parts.rel === runtimeRel);
}

function rebindSidecarParsed(entry, runtimeUrl) {
  const parsed = entry.parsed;
  const entryUrl = entry.url;
  if (entryUrl === runtimeUrl && parsed.url === runtimeUrl) return parsed;
  const cacheKey = String(runtimeUrl);
  const cache = entry.__airRebind;
  if (cache && typeof cache.get === 'function') {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }
  const urlMap = new Map();
  if (typeof parsed.url === 'string') urlMap.set(parsed.url, runtimeUrl);
  urlMap.set(entryUrl, runtimeUrl);
  for (const dep of parsed.dependencies) {
    if (!dep || typeof dep.url !== 'string' || typeof dep.specifier !== 'string') return null;
    let resolved;
    try {
      resolved = resolveModuleSpecifier(dep.specifier, runtimeUrl);
    } catch {
      return null;
    }
    urlMap.set(dep.url, resolved);
  }
  const replacements = [];
  for (const [fromUrl, toUrl] of urlMap) {
    if (fromUrl === toUrl) continue;
    replacements.push([JSON.stringify(fromUrl), JSON.stringify(toUrl)]);
  }
  replacements.sort((a, b) => b[0].length - a[0].length);
  let code = parsed.code;
  for (const [from, to] of replacements) {
    code = code.split(from).join(to);
  }
  const rebindList = (list, mapUrl) => list.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const out = Object.assign({}, item);
    if (typeof item.url === 'string') {
      out.url = mapUrl ? urlMap.get(item.url) || item.url : item.url;
    }
    return out;
  });
  const mapEdgeUrl = (item) => {
    if (!item || typeof item !== 'object' || typeof item.url !== 'string') return item;
    if (urlMap.has(item.url)) return Object.assign({}, item, { url: urlMap.get(item.url) });
    try {
      const next = typeof item.specifier === 'string' ? resolveModuleSpecifier(item.specifier, runtimeUrl) : item.url;
      return Object.assign({}, item, { url: next });
    } catch {
      return item;
    }
  };
  const rebound = Object.assign({}, parsed, {
    code,
    url: runtimeUrl,
    imports: parsed.imports.map(mapEdgeUrl),
    dependencies: parsed.dependencies.map(mapEdgeUrl),
    namedReexports: parsed.namedReexports.map(mapEdgeUrl),
    namespaceReexports: parsed.namespaceReexports.map(mapEdgeUrl),
    starReexports: parsed.starReexports.map(mapEdgeUrl),
    exportSpecs: rebindList(parsed.exportSpecs, true),
  });
  if (!entry.__airRebind) {
    try {
      Object.defineProperty(entry, '__airRebind', { value: new Map(), enumerable: false, configurable: true });
    } catch {
      return rebound;
    }
  }
  try { entry.__airRebind.set(cacheKey, rebound); } catch { /* ignore cache failure */ }
  return rebound;
}

function matchPrescriptEntry(index, source, runtimeUrl, allowDynamicImport) {
  if (allowDynamicImport !== true) return null;
  const parsedRuntimeUrl = parseUrl(runtimeUrl);
  const runtimePathname = parsedRuntimeUrl && prescriptsIsStr(parsedRuntimeUrl.pathname)
    ? prescriptsDecodePath(parsedRuntimeUrl.pathname)
    : '';
  const runtimeSearch = parsedRuntimeUrl && prescriptsIsStr(parsedRuntimeUrl.search)
    ? parsedRuntimeUrl.search
    : '';
  if (!runtimePathname) return null;
  const runtimeRel = runtimeRelToGame(runtimePathname);
  const candidates = [];
  const seen = new Set();
  const addBucket = (bucket) => {
    if (!Array.isArray(bucket)) return;
    for (const entry of bucket) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      candidates.push(entry);
    }
  };
  addBucket(index.byPathSearch.get(runtimePathname + runtimeSearch));
  if (runtimeRel) addBucket(index.byRelSearch.get(runtimeRel + runtimeSearch));
  if (candidates.length === 0) return null;

  let hashChecked = null;
  const matches = [];
  for (const entry of candidates) {
    if (!sidecarEntryPositivelyMatches(entry, runtimePathname, runtimeSearch, runtimeRel)) continue;
    if (entry.sourceLength !== source.length) continue;
    if (typeof entry.sourceHash !== 'number' || (entry.sourceHash >>> 0) !== entry.sourceHash) continue;
    // Every predicate below is a pure, side-effect-free read of the candidate,
    // so checking the cheap source hash before the parsed shape/hash checks
    // selects exactly the same candidates in the same order while skipping
    // parsed hashing of large parsed.code for non-matching candidates. The
    // source hash itself stays lazy: it is computed at most once per call and
    // only after a candidate survives the length/type filters.
    if (hashChecked === null) hashChecked = prescriptsFnv1a32(source);
    if (hashChecked !== entry.sourceHash) continue;
    if (!isValidSidecarParsed(entry.parsed)) continue;
    if (typeof entry.parsedHash !== 'number' || (entry.parsedHash >>> 0) !== entry.parsedHash) continue;
    if (prescriptsParsedHash(entry.url, entry.parsed) !== entry.parsedHash) continue;
    matches.push(entry);
  }
  if (matches.length === 0) return null;
  let pick = matches[0];
  if (matches.length > 1) {
    const samePath = matches.filter((entry) => {
      const parts = prescriptsEntryParts(entry);
      return parts && parts.pathname === runtimePathname && parts.search === runtimeSearch;
    });
    if (samePath.length !== 1) return null;
    pick = samePath[0];
  }
  const rebound = rebindSidecarParsed(pick, runtimeUrl);
  if (!rebound || !isValidSidecarGraphContract(rebound, runtimeUrl)) return null;
  return { entry: pick, parsed: rebound };
}

/**
 * Create a runScripts(options) function bound to a virtual document/window.
 *
 * @param {object} context
 * @param {object} context.doc VirtualDocument
 * @param {object} context.window virtual window object (passed as evaluator context/this)
 * @param {() => string} context.getHref current virtual location href
 * @param {(event: object) => boolean} context.dispatchWindowEvent
 * @param {(event: object) => boolean} context.dispatchWindowBubbled
 * @param {(event: object) => boolean} [context.dispatchDocumentEvent]
 * @param {(input: object) => object} context.reportError host error reporter (returns error record)
 * @param {Function} [context.defaultEvaluator]
 * @param {Function} [context.defaultLoadBytes]
 * @param {(() => boolean)} [context.isDisposed] reports host disposal; once
 *   true, dynamic imports (classic bridge and module `import()`) reject with
 *   a structured MODULE_EVALUATE_ERROR instead of fetching/evaluating
 */
export function createScriptRunner(context) {
  const ctx = context && typeof context === 'object' ? context : {};
  const doc = ctx.doc;
  const win = ctx.window;
  const getHref = typeof ctx.getHref === 'function' ? ctx.getHref : () => 'about:blank';
  const dispatchWindowEvent = typeof ctx.dispatchWindowEvent === 'function' ? ctx.dispatchWindowEvent : () => true;
  const dispatchWindowBubbled = typeof ctx.dispatchWindowBubbled === 'function' ? ctx.dispatchWindowBubbled : () => true;
  const dispatchDocumentEvent = typeof ctx.dispatchDocumentEvent === 'function' ? ctx.dispatchDocumentEvent : null;
  const reportError = typeof ctx.reportError === 'function' ? ctx.reportError : () => null;
  const defaultEvaluator = typeof ctx.defaultEvaluator === 'function' ? ctx.defaultEvaluator : null;
  const defaultLoadBytes = typeof ctx.defaultLoadBytes === 'function' ? ctx.defaultLoadBytes : null;
  const isDisposed = typeof ctx.isDisposed === 'function' ? ctx.isDisposed : null;

  function resolveLoader(runOptions) {
    for (const candidate of [runOptions.loadBytes, runOptions.loadScript, runOptions.fetchBytes]) {
      if (typeof candidate === 'function') return candidate;
    }
    if (typeof runOptions.fetch === 'function') {
      return (url) => runOptions.fetch(url);
    }
    return defaultLoadBytes;
  }

  function resolveEvaluator(runOptions) {
    if (typeof runOptions.evaluate === 'function') return runOptions.evaluate;
    if (typeof runOptions.evaluator === 'function') return runOptions.evaluator;
    return defaultEvaluator;
  }

  return function runScripts(runOptions) {
    const options = runOptions === undefined || runOptions === null
      ? {}
      : (typeof runOptions === 'function' ? { evaluate: runOptions } : runOptions);
    if (typeof options !== 'object') {
      return Promise.reject(new TypeError('runScripts options must be an object'));
    }
    const elements = collectScriptElements(doc);
    const evaluate = resolveEvaluator(options);
    const hasExecutableScript = elements.some((el) => classifyScript(el, options).kind !== 'unsupported');
    if (typeof evaluate !== 'function' && hasExecutableScript) {
      return Promise.reject(new Error('AirWebHost.runScripts requires an injected evaluator function'));
    }
    const loadBytes = resolveLoader(options);
    const stopOnError = options.stopOnError === true;
    const allowDynamicImport = options.allowDynamicImport !== false;

    const hasModuleScripts = elements.some((el) => classifyScript(el, options).kind === 'module');
    const sidecarFetch = typeof options.prescriptsFetch === 'function'
      ? options.prescriptsFetch
      : (ctx && typeof ctx.fetch === 'function'
        ? ctx.fetch
        : (hasModuleScripts && win && typeof win.fetch === 'function' ? win.fetch : null));
    const sidecarExplicitUrl = typeof options.prescriptsUrl === 'string' && options.prescriptsUrl.trim() !== ''
      ? options.prescriptsUrl
      : (ctx && typeof ctx.prescriptsUrl === 'string' && ctx.prescriptsUrl.trim() !== ''
        ? ctx.prescriptsUrl
        : null);
    const sidecarEngineBase = typeof options.engineBase === 'string' && options.engineBase.trim() !== ''
      ? options.engineBase
      : (ctx && typeof ctx.engineBase === 'string' && ctx.engineBase.trim() !== '' ? ctx.engineBase : null);
    const sidecarDisabled = options.prescripts === false || (ctx && ctx.prescripts === false);
    const sidecarTimeoutMs = (() => {
      const raw = options.prescriptsTimeoutMs !== undefined
        ? options.prescriptsTimeoutMs
        : (ctx ? ctx.prescriptsTimeoutMs : undefined);
      const value = Number(raw);
      return Number.isFinite(value) && value >= 0 ? value : PRESCRIPTS_DEFAULT_TIMEOUT_MS;
    })();
    let sidecarPromise = null;

    function resolveDocumentBaseHref() {
      return resolveDocumentBase(doc, getHref());
    }

    function deriveGameIdForSidecar(baseHref) {
      const parsed = parseUrl(baseHref);
      const pathname = parsed && prescriptsIsStr(parsed.pathname) ? parsed.pathname : '';
      const marker = pathname.indexOf('/game/');
      if (marker <= 0) return null;
      const before = pathname.slice(0, marker);
      const parts = before.split('/').filter((part) => part.length > 0);
      if (parts.length === 0) return null;
      const raw = parts[parts.length - 1];
      return decodeURIComponent(raw);
    }

    function resolveSidecarFetchUrl() {
      const documentBase = resolveDocumentBaseHref();
      if (sidecarExplicitUrl) return resolveUrl(sidecarExplicitUrl, documentBase);
      const gameId = deriveGameIdForSidecar(documentBase);
      if (sidecarEngineBase) {
        const base = resolveUrl(sidecarEngineBase, documentBase);
        if (gameId && base) return resolveUrl(`prescripts/${encodeURIComponent(gameId)}.json`, base);
        return resolveUrl('prescripts.json', base);
      }
      if (gameId) {
        return resolveUrl(`../../__engine/prescripts/${encodeURIComponent(gameId)}.json`, documentBase);
      }
      const parsedDoc = parseUrl(documentBase);
      const docPath = parsedDoc && typeof parsedDoc.pathname === 'string' ? parsedDoc.pathname : '';
      if (docPath.indexOf('/game/') >= 0) {
        return resolveUrl('../../__engine/prescripts.json', documentBase);
      }
      return resolveUrl('./prescripts.json', documentBase);
    }

    const persistedMalformedKeys = new Set();

    function wasMalformedSidecarKey(runtimeUrl) {
      return persistedMalformedKeys.has(runtimeUrl);
    }

    function prescriptsLoadError(message, cause, url) {
      return createModuleError(MODULE_ERROR_CODES.LOAD, message, {
        moduleUrl: url || undefined,
        cause: cause === undefined ? new Error(message) : cause,
      });
    }

    function readSidecarResponseJson(response, url) {
      if (!response || typeof response !== 'object') {
        const cause = new Error(`Sidecar response is not an object for ${url}`);
        cause.code = 'PRESCRIPTS_RESPONSE_ERROR';
        return Promise.reject(prescriptsLoadError(`Sidecar load failed for ${url}: invalid response object`, cause, url));
      }
      const status = typeof response.status === 'number' ? response.status : null;
      if (status === 404) return Promise.resolve(PRESCRIPTS_ABSENT);
      if (response.ok === false
        || (response.ok === undefined && status !== null && status >= 400)) {
        const cause = new Error(`Sidecar HTTP error ${status === null ? 'unknown' : status} for ${url}`);
        cause.code = 'PRESCRIPTS_HTTP_ERROR';
        cause.status = status;
        return Promise.reject(prescriptsLoadError(`Sidecar load failed for ${url}: HTTP ${status === null ? 'unknown' : status}`, cause, url));
      }
      if (typeof response.json === 'function') {
        return Promise.resolve().then(() => response.json());
      }
      if (typeof response.text === 'function') {
        return Promise.resolve().then(() => response.text()).then((text) => JSON.parse(String(text)));
      }
      const cause = new Error(`Sidecar response has no json/text reader for ${url}`);
      cause.code = 'PRESCRIPTS_RESPONSE_ERROR';
      return Promise.reject(prescriptsLoadError(`Sidecar load failed for ${url}: response is not JSON-readable`, cause, url));
    }

    function getSidecarLookup() {
      if (sidecarDisabled || typeof sidecarFetch !== 'function') return Promise.resolve(null);
      if (sidecarPromise) return sidecarPromise;
      sidecarPromise = (async () => {
        const url = resolveSidecarFetchUrl();
        if (!url || typeof url !== 'string') {
          throw prescriptsLoadError('Sidecar fetch URL could not be resolved', new Error('invalid sidecar URL'), '');
        }
        let timer = null;
        const hostG = resolveHostGlobal();
        try {
          const timeoutPromise = new Promise((_, reject) => {
            if (hostG && typeof hostG.setTimeout === 'function' && sidecarTimeoutMs > 0) {
              timer = hostG.setTimeout(() => {
                const cause = new Error(`prescripts sidecar fetch timed out after ${sidecarTimeoutMs}ms (${url})`);
                cause.code = 'PRESCRIPTS_TIMEOUT';
                reject(prescriptsLoadError(`Sidecar load timed out for ${url} after ${sidecarTimeoutMs}ms`, cause, url));
              }, sidecarTimeoutMs);
            }
          });
          const payload = await Promise.race([
            Promise.resolve()
              .then(() => sidecarFetch(url, { credentials: 'same-origin' }))
              .then((response) => readSidecarResponseJson(response, url)),
            timeoutPromise,
          ]);
          if (payload === PRESCRIPTS_ABSENT) return null;
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)
            || payload.version !== PRESCRIPTS_VERSION || !Array.isArray(payload.entries)) {
            const cause = new Error(`Invalid prescripts payload schema or version for ${url}`);
            cause.code = 'PRESCRIPTS_SCHEMA_ERROR';
            throw prescriptsLoadError(`Sidecar protocol/schema error for ${url}: expected version ${PRESCRIPTS_VERSION} and entries array`, cause, url);
          }
          return buildPrescriptsLookup(payload);
        } catch (err) {
          if (err && err.__airModuleError === true) throw err;
          throw prescriptsLoadError(`Sidecar load failed for ${url}: ${errorText(err)}`, err, url);
        } finally {
          if (timer !== null) {
            if (hostG && typeof hostG.clearTimeout === 'function') hostG.clearTimeout(timer);
            else clearTimeout(timer);
            timer = null;
          }
        }
      })();
      sidecarPromise.catch(() => undefined);
      return sidecarPromise;
    }

    function runTransformModuleSource(code, url) {
      return transformModuleSource(code, {
        url,
        resolveSpecifier: (specifier, importerUrl) => resolveModuleSpecifier(specifier, importerUrl),
        allowDynamicImport,
      });
    }

    function recomputeSidecarRecordFromSource(rec) {
      let fallback;
      try {
        fallback = runTransformModuleSource(rec.source === null || rec.source === undefined ? '' : rec.source, rec.url);
      } catch (syntaxErr) {
        const failure = normalizeModuleFailure(syntaxErr, rec);
        rec.parsed = null;
        rec.sidecarParsed = null;
        rec.state = 'failed';
        rec.visitState = 'failed';
        rec.failure = failure;
        rec.failureKind = 'module';
        rec.ownLoadError = null;
        throw failure;
      }
      persistedMalformedKeys.add(rec.key);
      rec.parsed = fallback;
      rec.sidecarParsed = null;
      rec.state = 'prepared';
      rec.visitState = 'new';
      rec.failure = null;
      rec.failureKind = null;
    }

    async function ensureSidecarLinksClean(entryRecord, entryIndex) {
      for (let guard = 0; guard < moduleCache.size + 1; guard += 1) {
        const sidecarIssues = [];
        validateModuleLinks(entryRecord, new Set(), sidecarIssues);
        if (sidecarIssues.length === 0) return;
        const targets = [];
        const seenTargets = new Set();
        for (const rec of sidecarIssues) {
          if (!rec || !rec.sidecarParsed || seenTargets.has(rec.key)) continue;
          seenTargets.add(rec.key);
          targets.push(rec);
        }
        if (targets.length === 0) return;
        for (const rec of targets) {
          recomputeSidecarRecordFromSource(rec);
        }
        for (const rec of moduleCache.values()) {
          if (!rec || rec.sidecarParsed) continue;
          if (rec.state === 'prepared' && rec.visitState !== 'done') {
            rec.visitState = 'new';
          }
        }
        await visitModuleGraph(entryRecord, entryIndex);
      }
    }

    const runErrors = [];
    let executed = 0;
    let failed = 0;
    let skipped = 0;
    let stopped = false;

    // Per-run external-classic dedup by resolved URL. A duplicate element
    // joins the first element's load/evaluation outcome instead of invoking
    // the loader (and evaluating) again; the outcome is replayed per element
    // so every entry still settles and every element fires its own event.
    const classicScriptCache = new Map();

    function dispatchScriptElementEvent(el, type, error) {
      if (!el || typeof el.dispatchEvent !== 'function') return;
      const event = new VEvent(type, { bubbles: false, cancelable: false });
      if (error !== undefined) event.error = error;
      el.dispatchEvent(event);
    }

    // Warm the sidecar lookup in parallel with the first script source load
    // (one fetch per runScripts; 404 absence is a miss, transport errors fail closed).
    if (!sidecarDisabled && typeof sidecarFetch === 'function') {
      void getSidecarLookup();
    }

    const plans = elements.map((el, index) => {
      const classified = classifyScript(el, options);
      const rawSrc = attrOf(el, 'src');
      const external = rawSrc !== null && rawSrc.trim() !== '';
      const entry = {
        index,
        kind: external ? 'external' : 'inline',
        type: classified.kind,
        scriptType: normalizeScriptType(attrOf(el, 'type')) || 'text/javascript',
        src: null,
        rawSrc: external ? rawSrc : null,
        status: classified.kind === 'unsupported' ? 'skipped' : 'pending',
        reason: classified.reason,
        error: null,
      };
      if (classified.kind === 'unsupported') skipped += 1;
      // Native async scripts execute in fetch-completion order as soon as
      // they finish downloading, racing the parser-inserted queue. The
      // run loop is concurrent for `async` external classics (see
      // runLoop below): each such script starts loading immediately and
      // executes when its loader settles, while non-async plans keep the
      // serial document-order queue. A module script is deferred by
      // definition (the `async` attribute is ignored for modules).
      const asyncClassic = classified.kind === 'classic' && external
        && hasBooleanAttribute(el, 'async');
      const deferred = !asyncClassic && (classified.kind === 'module'
        || (classified.kind === 'classic' && external
          && hasBooleanAttribute(el, 'defer') && !hasBooleanAttribute(el, 'async')));
      return { el, index, kind: classified.kind, external, rawSrc: external ? rawSrc : null, entry, deferred, asyncClassic };
    });
    const queue = plans.filter((plan) => plan.kind !== 'unsupported' && !plan.deferred && !plan.asyncClassic)
      .concat(plans.filter((plan) => plan.kind !== 'unsupported' && plan.deferred));

    if (doc && typeof doc === 'object') doc.readyState = 'loading';

    // ---- module graph state (per runScripts call) ----
    const moduleCache = new Map();
    const moduleRuntime = { active: null };
    let runtimeInstalled = false;
    let runtimePreviousDescriptor = null;

    function installModuleRuntime() {
      if (runtimeInstalled) return true;
      if (!win || (typeof win !== 'object' && typeof win !== 'function')) return false;
      runtimePreviousDescriptor = Object.getOwnPropertyDescriptor(win, MODULE_RUNTIME_KEY);
      Object.defineProperty(win, MODULE_RUNTIME_KEY, {
        value: moduleRuntime,
        writable: true,
        configurable: true,
        enumerable: false,
      });
      runtimeInstalled = true;
      return true;
    }

    function uninstallModuleRuntime() {
      if (!runtimeInstalled) return;
      moduleRuntime.active = null;
      runtimeInstalled = false;
      if (runtimePreviousDescriptor) Object.defineProperty(win, MODULE_RUNTIME_KEY, runtimePreviousDescriptor);
      else delete win[MODULE_RUNTIME_KEY];
      runtimePreviousDescriptor = null;
    }

    function normalizeModuleFailure(err, record) {
      if (err && typeof err === 'object' && err.__airModuleError === true) return err;
      if (err && typeof err === 'object' && typeof err.code === 'string' && err.code.startsWith('MODULE_')) {
        if (Object.isExtensible(err)) {
          Object.defineProperty(err, '__airModuleError', { value: true, enumerable: false, configurable: true });
        }
        return err;
      }
      const target = record && record.url ? record.url : '(unknown module)';
      return createModuleError(
        MODULE_ERROR_CODES.EVALUATE,
        `Module execution failed for ${target}: ${errorText(err)}`,
        { moduleUrl: record && record.url ? record.url : undefined, cause: err },
      );
    }

    function createModuleRecord(key, url, inline) {
      return {
        key,
        url,
        inline: !!inline,
        source: null,
        sourceLoaded: false,
        parsed: null,
        sidecarParsed: null,
        state: 'new',
        visitState: 'new',
        failure: null,
        failureKind: null,
        ownEvaluationError: null,
        ownLoadError: null,
        namespace: null,
        attributeType: null,
        jsonValue: undefined,
        hasJsonValue: false,
        rawExports: null,
        refreshImports: null,
        slot: null,
        namespaceTagged: false,
      };
    }

    function getOrCreateDependencyRecord(url) {
      const key = 'url:' + url;
      let record = moduleCache.get(key);
      if (!record) {
        record = createModuleRecord(key, url, false);
        moduleCache.set(key, record);
      }
      return record;
    }

    function cacheModuleLoadFailure(url, rawError) {
      if (typeof url !== 'string' || url.length === 0) return null;
      const key = 'url:' + url;
      let record = moduleCache.get(key);
      if (!record) {
        record = createModuleRecord(key, url, false);
        moduleCache.set(key, record);
      }
      if (record.state === 'failed') return record;
      const loadError = rawError === undefined || rawError === null
        ? new Error(`load failed for ${url}`)
        : rawError;
      record.state = 'failed';
      record.failureKind = 'load';
      record.visitState = 'failed';
      record.ownLoadError = loadError;
      record.failure = createModuleError(
        MODULE_ERROR_CODES.LOAD,
        `Module ${url} failed to load: ${errorText(loadError)}`,
        { moduleUrl: url, dependencyUrl: url, cause: loadError },
      );
      return record;
    }

    function importMetadataOf(parsed) {
      return (parsed && Array.isArray(parsed.imports) ? parsed.imports : []).map((imp) => {
        const out = {
          specifier: imp.specifier,
          url: imp.url,
          bindings: (imp.bindings || []).map((b) => ({ imported: b.imported, local: b.local })),
        };
        if (imp.phase === 'source') out.phase = 'source';
        return out;
      });
    }

    const sourceModuleCache = new Map();

    function toSourceBytes(value, url) {
      if (typeof value === 'string') {
        const out = [];
        for (let i = 0; i < value.length; i += 1) {
          let cp = value.charCodeAt(i);
          if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < value.length) {
            const low = value.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) { cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00); i += 1; }
          }
          if (cp < 0x80) out.push(cp);
          else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
          else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
          else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        }
        return Uint8Array.from(out);
      }
      if (value instanceof Uint8Array) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return new Uint8Array(value);
      if (value && typeof value === 'object' && value.buffer && typeof ArrayBuffer !== 'undefined' && value.buffer instanceof ArrayBuffer
        && typeof value.byteOffset === 'number' && typeof value.byteLength === 'number') {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
      if (Array.isArray(value)) return Uint8Array.from(value, (v) => Number(v) & 0xff);
      throw unsupportedLoadedError(url);
    }

    function responseContentType(response) {
      if (response && response.headers && typeof response.headers.get === 'function') {
        return String(response.headers.get('content-type') || '').toLowerCase();
      }
      return '';
    }

    async function fetchSourceModuleBytes(url, info) {
      const fields = {
        moduleUrl: url,
        dependencyUrl: url,
        importerUrl: info.importerUrl || undefined,
        specifier: info.specifier === null || info.specifier === undefined ? undefined : info.specifier,
      };
      const describe = `Source import ${JSON.stringify(info.specifier || url)} (${url}) imported by ${info.importerUrl || 'entry module'}`;
      if (typeof loadBytes !== 'function') {
        const cause = new Error(`no loader available for module ${url}`);
        cause.code = 'SCRIPT_LOADER_MISSING';
        throw createModuleError(MODULE_ERROR_CODES.LOAD, `${describe} failed to load: no loader available`, Object.assign({ cause }, fields));
      }
      const loadMeta = {
        index: info.index === undefined ? null : info.index,
        kind: 'module',
        type: 'dependency',
        src: url,
        rawSrc: null,
        url,
        deferred: true,
        moduleRole: 'dependency',
        phase: 'source',
        importerUrl: info.importerUrl || null,
        specifier: info.specifier === undefined ? null : info.specifier,
      };
      let loaded;
      try {
        loaded = await loadBytes(url, loadMeta);
      } catch (err) {
        throw createModuleError(MODULE_ERROR_CODES.LOAD, `${describe} failed to load: ${errorText(err)}`, Object.assign({ cause: err }, fields));
      }
      try {
        if (isResponseLike(loaded)) {
          const rejected = loaded.ok === false
            || (loaded.ok === undefined && Number.isFinite(loaded.status) && loaded.status >= 400);
          if (rejected) throw responseLoadError(loaded, url);
          const read = typeof loaded.arrayBuffer === 'function' ? loaded.arrayBuffer() : loaded.text();
          const data = isThenable(read) ? await read : read;
          return { bytes: toSourceBytes(data, url), contentType: responseContentType(loaded) };
        }
        return { bytes: toSourceBytes(loaded, url), contentType: '' };
      } catch (err) {
        throw createModuleError(MODULE_ERROR_CODES.LOAD, `${describe} failed to load: ${errorText(err)}`, Object.assign({ cause: err }, fields));
      }
    }

    function sourceUnavailableError(url, importerUrl) {
      const err = createModuleError(
        MODULE_ERROR_CODES.SYNTAX,
        `Source phase import object is not defined for module '${url}'`,
        { moduleUrl: url, importerUrl: importerUrl || undefined },
      );
      err.name = 'SyntaxError';
      return err;
    }

    function reattributeSourceFailure(error, url, info) {
      if (!error || typeof error !== 'object' || error.__airModuleError !== true) return error;
      const importerUrl = (info && info.importerUrl) || undefined;
      const specifier = info && info.specifier !== undefined && info.specifier !== null ? info.specifier : undefined;
      if (error.importerUrl === importerUrl && error.specifier === specifier) return error;
      const cause = error.cause !== undefined ? error.cause : error;
      if (error.code === MODULE_ERROR_CODES.LOAD) {
        const describe = `Source import ${JSON.stringify(specifier || url)} (${url}) imported by ${importerUrl || 'entry module'}`;
        return createModuleError(
          MODULE_ERROR_CODES.LOAD,
          `${describe} failed to load: ${errorText(cause)}`,
          {
            moduleUrl: url,
            dependencyUrl: url,
            importerUrl,
            specifier,
            cause,
          },
        );
      }
      if (error.code === MODULE_ERROR_CODES.SYNTAX) {
        const rebuilt = createModuleError(
          MODULE_ERROR_CODES.SYNTAX,
          errorText(error),
          {
            moduleUrl: typeof error.moduleUrl === 'string' ? error.moduleUrl : url,
            importerUrl,
            specifier,
            cause: error.cause,
          },
        );
        if (error.name === 'SyntaxError') rebuilt.name = 'SyntaxError';
        return rebuilt;
      }
      return error;
    }

    function loadSourceModuleObject(url, info) {
      const cached = sourceModuleCache.get(url);
      if (cached) {
        if (cached.state === 'rejected' && cached.error) {
          return Promise.reject(reattributeSourceFailure(cached.error, url, info || {}));
        }
        if (cached.state === 'pending') {
          return cached.promise.then(
            (value) => value,
            (error) => { throw reattributeSourceFailure(error, url, info || {}); },
          );
        }
        return cached.promise;
      }
      const entry = { state: 'pending', value: undefined, error: null, promise: null };
      const promise = (async () => {
        const { bytes, contentType } = await fetchSourceModuleBytes(url, info || {});
        const pathname = String(url).split(/[?#]/, 1)[0].toLowerCase();
        const isWasm = pathname.endsWith('.wasm') || contentType.indexOf('application/wasm') !== -1;
        if (!isWasm) throw sourceUnavailableError(url, info && info.importerUrl);
        const wasmApi = typeof WebAssembly === 'object' || typeof WebAssembly === 'function' ? WebAssembly : null;
        if (!wasmApi || typeof wasmApi.Module !== 'function') {
          throw createModuleError(
            MODULE_ERROR_CODES.SYNTAX,
            `WebAssembly.Module is unavailable; cannot create source import object for '${url}'`,
            { moduleUrl: url, importerUrl: (info && info.importerUrl) || undefined },
          );
        }
        try {
          return new wasmApi.Module(bytes);
        } catch (err) {
          throw createModuleError(
            MODULE_ERROR_CODES.SYNTAX,
            `Module syntax error in ${url}: invalid WebAssembly module for source import: ${errorText(err)}`,
            { moduleUrl: url, importerUrl: (info && info.importerUrl) || undefined, cause: err },
          );
        }
      })();
      entry.promise = promise;
      promise.then((value) => {
        entry.state = 'fulfilled';
        entry.value = value;
      }, (error) => {
        entry.state = 'rejected';
        entry.error = error;
      });
      sourceModuleCache.set(url, entry);
      return promise;
    }

    async function loadDynamicSourceModule(specifier, importerUrl, importerRecord, ownerContext) {
      if (hostDisposed()) throw disposedDynamicImportError(specifier, importerUrl, importerRecord);
      const importer = typeof importerUrl === 'string' && importerUrl.length > 0
        ? importerUrl
        : (importerRecord && importerRecord.url ? importerRecord.url : '(unknown module)');
      let rawSpecifier;
      try {
        rawSpecifier = specifier === null || specifier === undefined ? '' : String(specifier);
      } catch (err) {
        throw createModuleError(
          MODULE_ERROR_CODES.RESOLVE,
          `Module specifier imported by ${importer} could not be resolved: ${errorText(err)}`,
          { importerUrl: importer, moduleUrl: importer, cause: err },
        );
      }
      let targetUrl;
      try {
        targetUrl = resolveModuleSpecifier(rawSpecifier, importer);
      } catch (err) {
        if (err && typeof err === 'object' && err.__airModuleError === true) throw err;
        throw createModuleError(
          MODULE_ERROR_CODES.RESOLVE,
          `Module specifier "${rawSpecifier}" imported by ${importer} could not be resolved: ${errorText(err)}`,
          { specifier: rawSpecifier, importerUrl: importer, moduleUrl: importer, cause: err },
        );
      }
      return loadSourceModuleObject(targetUrl, {
        specifier: rawSpecifier,
        importerUrl: importer,
        index: ownerContext ? ownerContext.index : null,
      });
    }

    function dependencyOrderOf(record) {
      const out = [];
      const seen = new Set();
      if (record && record.key) seen.add(record.key);
      const visit = (rec) => {
        if (!rec) return;
        for (const edge of (rec.parsed && rec.parsed.dependencies) || []) {
          if (edge.phase === 'source') continue;
          const dep = moduleCache.get('url:' + edge.url);
          if (!dep || seen.has(dep.key)) continue;
          seen.add(dep.key);
          visit(dep);
          out.push(dep.url);
        }
      };
      visit(record);
      return out;
    }

    function fillModuleEntry(entry, record) {
      entry.moduleUrl = record.url;
      entry.exports = record.namespace ? Object.keys(record.namespace) : [];
      entry.imports = importMetadataOf(record.parsed);
      entry.dependencies = dependencyOrderOf(record);
    }

    function defineExportGetter(ns, name, getter) {
      if (Object.prototype.hasOwnProperty.call(ns, name)) return;
      Object.defineProperty(ns, name, { enumerable: true, configurable: true, get: getter });
    }

    function nullPrototypeFrom(source) {
      const out = Object.create(null);
      if (!source || typeof source !== 'object') return out;
      for (const key of Object.keys(source)) {
        const descriptor = Object.getOwnPropertyDescriptor(source, key);
        if (!descriptor) continue;
        Object.defineProperty(out, key, descriptor);
      }
      return out;
    }

    function computeStaticExports(record, cache) {
      if (cache.has(record)) return cache.get(record);
      const result = { names: new Set(), ambiguous: new Set() };
      cache.set(record, result);
      const parsed = record.parsed;
      if (!parsed || parsed.passthrough) return result;
      if (parsed.json || record.attributeType === 'json') {
        for (const name of parsed.staticExportNames || ['default']) result.names.add(name);
        return result;
      }
      for (const spec of parsed.exportSpecs || []) result.names.add(spec.exported);
      const starSources = new Map();
      for (const spec of parsed.starReexports || []) {
        const dep = moduleCache.get('url:' + spec.url);
        if (!dep) continue;
        const depResult = computeStaticExports(dep, cache);
        for (const name of depResult.names) {
          if (name === 'default') continue;
          let sources = starSources.get(name);
          if (!sources) {
            sources = new Set();
            starSources.set(name, sources);
          }
          sources.add(spec.url);
        }
      }
      for (const [name, sources] of starSources) {
        if (result.names.has(name)) continue;
        if (sources.size > 1) {
          result.ambiguous.add(name);
          continue;
        }
        result.names.add(name);
      }
      return result;
    }

    function missingExportFailure(record, dep, name, specifier, kind) {
      const phrase = kind === 'reexport' ? 're-exported by' : 'imported by';
      return createModuleError(
        MODULE_ERROR_CODES.SYNTAX,
        `The requested module '${dep.url}' does not provide an export named '${name}' (${phrase} ${record.url})`,
        {
          moduleUrl: record.url,
          dependencyUrl: dep.url,
          importerUrl: record.url,
          specifier,
        },
      );
    }

    function validateModuleLinks(record, seen, sidecarIssues = null) {
      if (!record || seen.has(record.key)) return;
      seen.add(record.key);
      const parsed = record.parsed;
      if (!parsed || parsed.passthrough || parsed.json) return;
      for (const edge of parsed.dependencies || []) {
        const dep = moduleCache.get('url:' + edge.url);
        if (dep) validateModuleLinks(dep, seen, sidecarIssues);
      }
      const exportCache = new Map();
      function recordLinkFailure(failure) {
        if (sidecarIssues && record.sidecarParsed) {
          sidecarIssues.push(record);
          return;
        }
        record.state = 'failed';
        record.failure = failure;
        record.failureKind = 'module';
        record.visitState = 'failed';
        throw failure;
      }
      for (const imp of parsed.imports || []) {
        const dep = moduleCache.get('url:' + imp.url);
        if (!dep) continue;
        const depExports = computeStaticExports(dep, exportCache);
        for (const binding of imp.bindings || []) {
          if (binding.imported === '*') continue;
          if (depExports.names.has(binding.imported)) continue;
          recordLinkFailure(missingExportFailure(record, dep, binding.imported, imp.specifier, 'import'));
        }
      }
      for (const reexport of parsed.namedReexports || []) {
        const dep = moduleCache.get('url:' + reexport.url);
        if (!dep) continue;
        const depExports = computeStaticExports(dep, exportCache);
        if (depExports.names.has(reexport.imported)) continue;
        recordLinkFailure(missingExportFailure(record, dep, reexport.imported, reexport.specifier, 'reexport'));
      }
    }

    function finalizeModuleNamespace(record) {
      const ns = record.namespace;
      if (!ns) return;
      if (!record.namespaceTagged) {
        record.namespaceTagged = true;
        if (typeof Symbol === 'function' && Symbol.toStringTag) {
        Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module', configurable: true });
      }
      }
      const parsed = record.parsed;
      if (!parsed) return;
      for (const spec of parsed.exportSpecs || []) {
        if (spec.kind === 'local') {
          const exported = spec.exported;
          defineExportGetter(ns, exported, () => (record.rawExports ? record.rawExports[exported] : undefined));
        } else if (spec.kind === 'named') {
          const depRecord = moduleCache.get('url:' + spec.url) || null;
          const imported = spec.imported;
          defineExportGetter(ns, spec.exported, () => (depRecord && depRecord.namespace ? depRecord.namespace[imported] : undefined));
        } else if (spec.kind === 'namespace') {
          const depRecord = moduleCache.get('url:' + spec.url) || null;
          defineExportGetter(ns, spec.exported, () => (depRecord ? depRecord.namespace : undefined));
        }
      }
      for (const exp of parsed.localExports || []) {
        const exported = exp.exported;
        defineExportGetter(ns, exported, () => (record.rawExports ? record.rawExports[exported] : undefined));
      }
      if (record.rawExports && typeof record.rawExports === 'object') {
        for (const name of Object.keys(record.rawExports)) {
          defineExportGetter(ns, name, () => (record.rawExports ? record.rawExports[name] : undefined));
        }
      }
      const starSources = new Map();
      for (const spec of parsed.starReexports || []) {
        const depRecord = moduleCache.get('url:' + spec.url) || null;
        if (!depRecord) continue;
        const keys = new Set();
        if (depRecord.parsed && Array.isArray(depRecord.parsed.staticExportNames)) {
          for (const key of depRecord.parsed.staticExportNames) keys.add(key);
        }
        if (depRecord.namespace) {
          for (const key of Object.keys(depRecord.namespace)) keys.add(key);
        }
        for (const key of keys) {
          if (key === 'default') continue;
          if (Object.prototype.hasOwnProperty.call(ns, key)) continue;
          let sources = starSources.get(key);
          if (!sources) {
            sources = new Set();
            starSources.set(key, sources);
          }
          sources.add(spec.url);
        }
      }
      for (const [key, sources] of starSources) {
        if (sources.size !== 1) continue;
        const sourceUrl = sources.values().next().value;
        const depRecord = moduleCache.get('url:' + sourceUrl) || null;
        defineExportGetter(ns, key, () => (depRecord && depRecord.namespace ? depRecord.namespace[key] : undefined));
      }
    }

    function buildModuleEvalMeta(record, evalContext) {
      const parsed = record.parsed;
      const imports = importMetadataOf(parsed);
      const exportNames = parsed && Array.isArray(parsed.staticExportNames)
        ? parsed.staticExportNames.slice()
        : [];
      if (record === evalContext.entryRecord) {
        return Object.assign({}, evalContext.entryMeta, {
          kind: 'module',
          moduleRole: 'entry',
          moduleUrl: record.url,
          imports,
          exportNames,
          createSyntheticModule: (namespace, SyntheticModuleClass) => createSyntheticModuleForNamespace(namespace, SyntheticModuleClass),
        });
      }
      return {
        index: evalContext.index,
        kind: 'module',
        type: 'dependency',
        src: record.url,
        rawSrc: null,
        url: record.url,
        deferred: true,
        moduleRole: 'dependency',
        importerUrl: evalContext.entryRecord.url,
        moduleUrl: record.url,
        imports,
        exportNames,
        createSyntheticModule: (namespace, SyntheticModuleClass) => createSyntheticModuleForNamespace(namespace, SyntheticModuleClass),
      };
    }

    async function fetchDependencySource(record, importerInfo) {
      const info = importerInfo && typeof importerInfo === 'object' ? importerInfo : {};
      const importerUrl = info.importerUrl || null;
      const specifier = info.specifier === undefined ? null : info.specifier;
      const describe = `Module import ${JSON.stringify(specifier || record.url)} (${record.url}) imported by ${importerUrl || 'entry module'}`;
      const fields = {
        moduleUrl: record.url,
        dependencyUrl: record.url,
        importerUrl: importerUrl || undefined,
        specifier: specifier === null ? undefined : specifier,
      };
      if (typeof loadBytes !== 'function') {
        const cause = new Error(`no loader available for module ${record.url}`);
        cause.code = 'SCRIPT_LOADER_MISSING';
        throw createModuleError(
          MODULE_ERROR_CODES.LOAD,
          `${describe} failed to load: no loader available for module ${record.url}`,
          Object.assign({ cause }, fields),
        );
      }
      const loadMeta = {
        index: info.index === undefined ? null : info.index,
        kind: 'module',
        type: 'dependency',
        src: record.url,
        rawSrc: null,
        url: record.url,
        deferred: true,
        moduleRole: 'dependency',
        importerUrl,
        specifier,
      };
      let loaded;
      try {
        loaded = await loadBytes(record.url, loadMeta);
      } catch (err) {
        throw createModuleError(
          MODULE_ERROR_CODES.LOAD,
          `${describe} failed to load: ${errorText(err)}`,
          Object.assign({ cause: err }, fields),
        );
      }
      try {
        let decoded;
        if (isResponseLike(loaded)) {
          const rejected = loaded.ok === false
            || (loaded.ok === undefined && Number.isFinite(loaded.status) && loaded.status >= 400);
          if (rejected) throw responseLoadError(loaded, record.url);
          const read = typeof loaded.arrayBuffer === 'function' ? loaded.arrayBuffer() : loaded.text();
          const data = isThenable(read) ? await read : read;
          decoded = decodeUtf8Bytes(data);
          if (decoded === null) throw unsupportedLoadedError(record.url);
        } else {
          decoded = decodeUtf8Bytes(loaded);
          if (decoded === null) throw unsupportedLoadedError(record.url);
        }
        return decoded;
      } catch (err) {
        throw createModuleError(
          MODULE_ERROR_CODES.LOAD,
          `${describe} failed to load: ${errorText(err)}`,
          Object.assign({ cause: err }, fields),
        );
      }
    }

    function moduleDependencyFailure(dep, importerRecord, edge) {
      const importerUrl = importerRecord ? importerRecord.url : undefined;
      const specifier = edge && edge.specifier !== undefined ? edge.specifier : null;
      if (dep && dep.failureKind === 'load' && dep.ownLoadError) {
        return createModuleError(
          MODULE_ERROR_CODES.LOAD,
          `Module import ${JSON.stringify(specifier === null ? dep.url : specifier)} (${dep.url}) imported by ${importerUrl || 'entry module'} failed to load: ${errorText(dep.ownLoadError)}`,
          {
            moduleUrl: dep.url,
            dependencyUrl: dep.url,
            importerUrl: importerUrl || undefined,
            specifier: specifier === null ? undefined : specifier,
            cause: dep.ownLoadError,
          },
        );
      }
      if (!dep || !dep.failure) {
        const target = dep && dep.url ? dep.url : '(unknown module)';
        return createModuleError(
          MODULE_ERROR_CODES.EVALUATE,
          `Module ${target} imported by ${importerUrl || 'entry module'} failed to evaluate`,
          { moduleUrl: dep && dep.url ? dep.url : undefined, importerUrl },
        );
      }
      if (dep.failureKind === 'entry-evaluate') {
        return createModuleError(
          MODULE_ERROR_CODES.EVALUATE,
          `Module ${dep.url} imported by ${importerUrl} failed to evaluate: ${errorText(dep.failure)}`,
          { moduleUrl: dep.url, importerUrl, cause: dep.failure },
        );
      }
      if (dep.ownEvaluationError) {
        return createModuleError(
          MODULE_ERROR_CODES.EVALUATE,
          `Module ${dep.url} imported by ${importerUrl} failed to evaluate: ${errorText(dep.ownEvaluationError)}`,
          { moduleUrl: dep.url, importerUrl, cause: dep.ownEvaluationError },
        );
      }
      return dep.failure;
    }

    function dynamicImportTypeError(message, importer, rawSpecifier, cause) {
      const err = new TypeError(message);
      err.code = MODULE_ERROR_CODES.SYNTAX;
      err.specifier = rawSpecifier;
      err.importerUrl = importer;
      err.moduleUrl = importer;
      if (cause !== undefined) err.cause = cause;
      Object.defineProperty(err, '__airModuleError', { value: true, enumerable: false, configurable: true });
      return err;
    }

    function dynamicImportAttributeType(options, importer, rawSpecifier) {
      if (options === undefined) return null;
      if (!options || (typeof options !== 'object' && typeof options !== 'function')) {
        throw dynamicImportTypeError('The second argument to import() must be an object', importer, rawSpecifier);
      }
      let attrs;
      try {
        attrs = options.with;
        if (attrs === undefined) attrs = options.assert;
      } catch (err) {
        throw dynamicImportTypeError(err && err.message !== undefined ? String(err.message) : String(err), importer, rawSpecifier, err);
      }
      if (attrs === undefined) return null;
      if (!attrs || typeof attrs !== 'object') {
        throw dynamicImportTypeError("The 'with' option must be an object", importer, rawSpecifier);
      }
      let typeValue;
      try {
        typeValue = attrs.type;
      } catch (err) {
        throw dynamicImportTypeError(err && err.message !== undefined ? String(err.message) : String(err), importer, rawSpecifier, err);
      }
      if (typeValue === undefined) return null;
      if (typeof typeValue !== 'string') {
        throw dynamicImportTypeError('Import attribute value must be a string', importer, rawSpecifier);
      }
      if (typeValue !== 'json') {
        throw dynamicImportTypeError(`Module "${rawSpecifier}" is not of type "${typeValue}"`, importer, rawSpecifier);
      }
      return 'json';
    }

    function cloneJsonValue(value) {
      if (Array.isArray(value)) return value.map(cloneJsonValue);
      if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value)) {
          Object.defineProperty(out, key, {
            value: cloneJsonValue(value[key]),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      }
      return value;
    }

    function freezeJsonValue(value) {
      if (value && typeof value === 'object') {
        for (const key of Object.keys(value)) freezeJsonValue(value[key]);
        Object.freeze(value);
      }
      return value;
    }

    function parseJsonModuleSource(source, moduleUrl) {
      const text = String(source === null || source === undefined ? '' : source).replace(/^﻿/, '');
      let value;
      try {
        value = JSON.parse(text);
      } catch (err) {
        throw createModuleError(
          MODULE_ERROR_CODES.SYNTAX,
          `Module syntax error in ${moduleUrl}: invalid JSON module: ${errorText(err)}`,
          { moduleUrl, cause: err },
        );
      }
      const exportNames = ['default'];
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const key of Object.keys(value)) {
          if (key !== 'default') exportNames.push(key);
        }
      }
      return {
        code: '',
        passthrough: false,
        json: true,
        url: moduleUrl,
        usesImportMeta: false,
        usesDynamicImport: false,
        dynamicImportCount: 0,
        imports: [],
        dependencies: [],
        localExports: [],
        namedReexports: [],
        namespaceReexports: [],
        starReexports: [],
        exportSpecs: [],
        exportNames,
        staticExportNames: exportNames.slice(),
        jsonValue: value,
      };
    }

    function attributeTypeConflictDetail(url, requestedType, actualType) {
      if (requestedType === 'json') return `Module "${url}" is not of type "json"`;
      if (actualType === 'json') {
        return `Module "${url}" was already loaded as a JSON module and cannot be imported as JavaScript`;
      }
      return `Module "${url}" is not of type "javascript"`;
    }

    function claimDependencyAttributeType(record, requestedType, info) {
      const requested = requestedType === 'json' ? 'json' : null;
      if (!record) return requested;
      if (record.state === 'new' && record.attributeType === null) {
        if (requested === 'json') record.attributeType = 'json';
        return requested;
      }
      const actual = record.attributeType === 'json' ? 'json' : null;
      if (actual === requested) return requested;
      const detail = attributeTypeConflictDetail(record.url, requested, actual);
      const specifier = info && info.specifier !== undefined ? info.specifier : undefined;
      const importerUrl = info && info.importerUrl ? info.importerUrl : undefined;
      if (info && info.dynamic) {
        const conflict = dynamicImportTypeError(
          detail,
          importerUrl || record.url,
          specifier === undefined ? record.url : specifier,
        );
        conflict.dependencyUrl = record.url;
        throw conflict;
      }
      const importer = importerUrl || (info && info.contextUrl) || record.url;
      throw createModuleError(
        MODULE_ERROR_CODES.SYNTAX,
        `${detail} (imported by ${importer})`,
        {
          moduleUrl: (info && info.contextUrl) || importer,
          dependencyUrl: record.url,
          importerUrl: importer,
          specifier,
        },
      );
    }

    function finalizeJsonNamespace(record) {
      const ns = record.namespace;
      if (!ns || record.namespaceTagged) return;
      record.namespaceTagged = true;
      Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module', configurable: true });
      const value = record.jsonValue;
      const defaultClone = freezeJsonValue(cloneJsonValue(value));
      defineExportGetter(ns, 'default', () => defaultClone);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const key of Object.keys(value)) {
          if (key === 'default') continue;
          const keyClone = freezeJsonValue(cloneJsonValue(value[key]));
          defineExportGetter(ns, key, () => keyClone);
        }
      }
      Object.freeze(ns);
    }

    async function prepareModuleRecord(record, importerInfo) {
      if (record.state === 'failed') throw record.failure;
      if (record.state !== 'new') return;
      record.state = 'preparing';
      try {
        if (!record.sourceLoaded) {
          record.source = await fetchDependencySource(record, importerInfo);
          record.sourceLoaded = true;
        }
        if (record.attributeType === 'json') {
          record.parsed = parseJsonModuleSource(record.source, record.url);
        } else {
          const index = await getSidecarLookup();
          let hit = null;
          if (index && !wasMalformedSidecarKey(record.key)) {
            const found = matchPrescriptEntry(index, record.source, record.url, allowDynamicImport);
            if (found) hit = found.parsed;
          }
          record.sidecarParsed = hit || null;
          record.parsed = hit || runTransformModuleSource(record.source, record.url);
        }
        record.state = 'prepared';
      } catch (err) {
        const failure = normalizeModuleFailure(err, record);
        record.state = 'failed';
        record.failure = failure;
        record.failureKind = 'module';
        if (failure && failure.code === MODULE_ERROR_CODES.LOAD) {
          record.ownLoadError = failure.cause !== undefined ? failure.cause : failure;
          record.failureKind = 'load';
        }
        throw failure;
      }
    }

    async function visitModuleGraph(record, entryIndex) {
      if (record.state === 'failed') throw record.failure;
      if (record.visitState === 'done' || record.visitState === 'visiting') return;
      if (record.state === 'new') {
        await prepareModuleRecord(record, { specifier: null, importerUrl: null, index: entryIndex });
      }
      if (record.state === 'failed') throw record.failure;
      record.visitState = 'visiting';
      try {
        const deps = (record.parsed && record.parsed.dependencies) || [];
        for (const edge of deps) {
          if (edge.phase === 'source') {
            await loadSourceModuleObject(edge.url, {
              specifier: edge.specifier,
              importerUrl: record.url,
              index: entryIndex,
            });
            continue;
          }
          const dep = getOrCreateDependencyRecord(edge.url);
          claimDependencyAttributeType(dep, edge.attributeType, {
            specifier: edge.specifier,
            importerUrl: record.url,
            contextUrl: record.url,
          });
          if (dep.state === 'new') {
            await prepareModuleRecord(dep, {
              specifier: edge.specifier,
              importerUrl: record.url,
              index: entryIndex,
            });
          } else if (dep.state === 'failed') {
            throw moduleDependencyFailure(dep, record, edge);
          }
          if (dep.visitState !== 'done' && dep.visitState !== 'visiting') {
            await visitModuleGraph(dep, entryIndex);
          }
          if (dep.state === 'failed') throw moduleDependencyFailure(dep, record, edge);
        }
        record.visitState = 'done';
      } catch (err) {
        const failure = normalizeModuleFailure(err, record);
        if (record.state !== 'failed') {
          record.state = 'failed';
          record.failure = failure;
          record.failureKind = 'module';
        }
        record.visitState = 'failed';
        throw record.failure || failure;
      }
    }

    let dynamicQueue = Promise.resolve();

    function hostDisposed() {
      if (!isDisposed) return false;
      return isDisposed() === true;
    }

    function disposedDynamicImportError(specifier, importerUrl, importerRecord) {
      const importer = typeof importerUrl === 'string' && importerUrl.length > 0
        ? importerUrl
        : (importerRecord && importerRecord.url ? importerRecord.url : '(unknown module)');
      const rawSpecifier = specifier === null || specifier === undefined ? '' : String(specifier);
      return createModuleError(
        MODULE_ERROR_CODES.EVALUATE,
        `Module dynamic import "${rawSpecifier}" imported by ${importer} failed to evaluate: AirWebHost host has been disposed`,
        {
          moduleUrl: importer,
          importerUrl: importer,
          specifier: rawSpecifier === '' ? undefined : rawSpecifier,
        },
      );
    }

    function refreshRecordImports(record) {
      if (!record || typeof record !== 'object') return;
      // While the importer is suspended at a top-level await its epilogue
      // has not run, so record.refreshImports is still null; the slot
      // captured at evaluation start already carries the prologue-assigned
      // refresh function, which closes over the import pre-bindings.
      const fn = typeof record.refreshImports === 'function'
        ? record.refreshImports
        : (record.slot && typeof record.slot.refreshImports === 'function' ? record.slot.refreshImports : null);
      if (fn) {
        try {
          fn();
        } catch (err) {
          throw createModuleError(
            MODULE_ERROR_CODES.EVALUATE,
            `Module import binding refresh failed for ${record.url || '(unknown module)'}: ${errorText(err)}`,
            { moduleUrl: record.url || undefined, cause: err },
          );
        }
      }
    }

    function enqueueDynamicImport(specifier, importerUrl, importerRecord, ownerContext, options) {
      const run = () => {
        if (hostDisposed()) throw disposedDynamicImportError(specifier, importerUrl, importerRecord);
        return loadDynamicModuleNow(specifier, importerUrl, importerRecord, ownerContext, options);
      };
      const result = dynamicQueue.then(run, run);
      dynamicQueue = result.catch(() => undefined);
      return result;
    }

    function loadDynamicModule(specifier, importerUrl, importerRecord, ownerContext, options) {
      // Per spec, dynamic import() always returns a Promise: every failure
      // (disposal, resolution, load, link or evaluation) surfaces as a
      // rejection of that promise, never as a synchronous throw out of the
      // import() call. loadDynamicModuleNow is async so its failures are
      // already rejections; the disposal check must join the same queued
      // promise chain instead of throwing synchronously here.
      return enqueueDynamicImport(specifier, importerUrl, importerRecord, ownerContext, options);
    }

    async function loadDynamicModuleNow(specifier, importerUrl, importerRecord, ownerContext, options) {
      const importer = typeof importerUrl === 'string' && importerUrl.length > 0
        ? importerUrl
        : (importerRecord && importerRecord.url ? importerRecord.url : '(unknown module)');
      let rawSpecifier;
      try {
        rawSpecifier = specifier === null || specifier === undefined ? '' : String(specifier);
      } catch (err) {
        throw createModuleError(
          MODULE_ERROR_CODES.RESOLVE,
          `Module specifier imported by ${importer} could not be resolved: ${errorText(err)}`,
          { importerUrl: importer, moduleUrl: importer, cause: err },
        );
      }
      const attributeType = dynamicImportAttributeType(options, importer, rawSpecifier);
      let targetUrl;
      try {
        targetUrl = resolveModuleSpecifier(rawSpecifier, importer);
      } catch (err) {
        if (err && typeof err === 'object' && err.__airModuleError === true) throw err;
        throw createModuleError(
          MODULE_ERROR_CODES.RESOLVE,
          `Module specifier "${rawSpecifier}" imported by ${importer} could not be resolved: ${errorText(err)}`,
          { specifier: rawSpecifier, importerUrl: importer, moduleUrl: importer, cause: err },
        );
      }
      const inferredJson = targetUrl.toLowerCase().split(/[?#]/, 1)[0].endsWith('.json');
      const dep = getOrCreateDependencyRecord(targetUrl);
      claimDependencyAttributeType(dep, attributeType === 'json' || inferredJson ? 'json' : null, {
        specifier: rawSpecifier,
        importerUrl: importer,
        dynamic: true,
      });
      const edge = { specifier: rawSpecifier, url: targetUrl };
      if (dep.state === 'evaluated' && dep.namespace) {
        // Already-evaluated targets still refresh the importer's
        // snapshots: exports may have mutated since the last refresh
        // (for example a cyclic partner settled via a different path),
        // and a post-await read must observe the current values.
        if (importerRecord && typeof importerRecord === 'object' && (typeof importerRecord.refreshImports === 'function' || importerRecord.slot)) {
          refreshRecordImports(importerRecord);
        }
        return dep.namespace;
      }
      if (hostDisposed()) throw disposedDynamicImportError(specifier, importer, importerRecord);
      if (dep.state === 'failed') throw moduleDependencyFailure(dep, importerRecord, edge);
      try {
        if (dep.state === 'new') {
          await prepareModuleRecord(dep, {
            specifier: rawSpecifier,
            importerUrl: importer,
            index: ownerContext ? ownerContext.index : null,
          });
        }
        await visitModuleGraph(dep, ownerContext ? ownerContext.index : null);
        await ensureSidecarLinksClean(dep, ownerContext ? ownerContext.index : null);
        validateModuleLinks(dep, new Set());
        if (hostDisposed()) throw disposedDynamicImportError(specifier, importer, importerRecord);
        const graphContext = ownerContext && ownerContext.entryRecord
          ? ownerContext
          : { index: ownerContext ? ownerContext.index : null, entryRecord: dep, entryMeta: {}, evaluatedOrder: [] };
        await evaluateModuleGraph(dep, graphContext);
      } catch (err) {
        if (err && typeof err === 'object' && err.__airModuleError === true) throw err;
        if (dep.state === 'failed' && dep.failure) throw moduleDependencyFailure(dep, importerRecord, edge);
        throw normalizeModuleFailure(err, dep);
      }
      if (dep.state === 'failed') throw moduleDependencyFailure(dep, importerRecord, edge);
      if (!dep.namespace) dep.namespace = Object.create(null);
      if (importerRecord && typeof importerRecord === 'object' && (typeof importerRecord.refreshImports === 'function' || importerRecord.slot)) {
        refreshRecordImports(importerRecord);
      }
      return dep.namespace;
    }

    async function evaluateModuleGraph(entryRecord, evalContext) {
      function recordEvaluationError(record, err) {
        record.ownEvaluationError = err;
        if (record === evalContext.entryRecord) {
          record.state = 'failed';
          record.failure = err;
          record.failureKind = 'entry-evaluate';
          throw err;
        }
        const wrapped = createModuleError(
          MODULE_ERROR_CODES.EVALUATE,
          `Module ${record.url} imported by ${evalContext.entryRecord.url} failed to evaluate: ${errorText(err)}`,
          { moduleUrl: record.url, importerUrl: evalContext.entryRecord.url, cause: err },
        );
        record.state = 'failed';
        record.failure = wrapped;
        record.failureKind = 'module';
        throw wrapped;
      }

      async function evaluateRecord(record) {
        if (record.state === 'evaluated') return record.namespace;
        if (record.state === 'failed') throw record.failure;
        if (record.state === 'evaluating') return record.namespace;
        record.state = 'evaluating';
        if (!record.namespace) record.namespace = Object.create(null);
        try {
          const deps = (record.parsed && record.parsed.dependencies) || [];
          for (const edge of deps) {
            if (edge.phase === 'source') continue;
            const dep = moduleCache.get('url:' + edge.url);
            if (!dep) {
              throw createModuleError(
                MODULE_ERROR_CODES.LOAD,
                `Module import "${edge.specifier}" (${edge.url}) is missing from the module cache`,
                {
                  moduleUrl: record.url,
                  dependencyUrl: edge.url,
                  importerUrl: record.url,
                  specifier: edge.specifier,
                },
              );
            }
            if (dep.state === 'failed') throw moduleDependencyFailure(dep, record, edge);
            await evaluateRecord(dep);
          }
          const importsMap = Object.create(null);
          for (const edge of deps) {
            if (edge.phase === 'source') continue;
            const dep = moduleCache.get('url:' + edge.url);
            if (dep && dep.namespace) importsMap[edge.url] = dep.namespace;
          }
          const sourceImportsMap = Object.create(null);
          for (const edge of deps) {
            if (edge.phase !== 'source') continue;
            const sourceEntry = sourceModuleCache.get(edge.url);
            if (sourceEntry && sourceEntry.state === 'fulfilled') sourceImportsMap[edge.url] = sourceEntry.value;
          }
          const parsed = record.parsed;
          if (parsed && parsed.json) {
            record.jsonValue = parsed.jsonValue;
            record.hasJsonValue = true;
            try {
              finalizeJsonNamespace(record);
            } catch (err) {
              recordEvaluationError(record, err);
            }
            record.state = 'evaluated';
            evalContext.evaluatedOrder.push(record);
            return record.namespace;
          }
          const evalMeta = buildModuleEvalMeta(record, evalContext);
          if (parsed && parsed.passthrough) {
            try {
              const result = evaluate.call(win, parsed.code, win, evalMeta);
              if (isThenable(result)) await result;
            } catch (err) {
              recordEvaluationError(record, err);
            }
          } else {
            if (!installModuleRuntime()) {
              throw createModuleError(
                MODULE_ERROR_CODES.EVALUATE,
                `Module runtime could not be installed for ${record.url}`,
                { moduleUrl: record.url },
              );
            }
            const slot = {
              imports: importsMap,
              rawExports: null,
              refreshImports: null,
              dynamicImport: (specifier, importerUrl, options) => loadDynamicModule(specifier, importerUrl, record, evalContext, options),
              sourceImport: (specifier, importerUrl) => loadDynamicSourceModule(specifier, importerUrl, record, evalContext),
              sourceImports: sourceImportsMap,
              resolveMeta: (specifier, importerUrl) => resolveModuleSpecifier(specifier, importerUrl),
              createSyntheticModule: (namespace, SyntheticModuleClass) => createSyntheticModuleForNamespace(namespace, SyntheticModuleClass),
            };
            record.slot = slot;
            moduleRuntime.active = slot;
            try {
              const result = evaluate.call(win, parsed.code, win, evalMeta);
              if (isThenable(result)) await result;
            } catch (err) {
              if (moduleRuntime.active === slot) moduleRuntime.active = null;
              recordEvaluationError(record, err);
            }
            if (moduleRuntime.active === slot) moduleRuntime.active = null;
            record.rawExports = slot.rawExports && typeof slot.rawExports === 'object'
              ? nullPrototypeFrom(slot.rawExports)
              : null;
            record.refreshImports = typeof slot.refreshImports === 'function' ? slot.refreshImports : null;
          }
          finalizeModuleNamespace(record);
          record.state = 'evaluated';
          evalContext.evaluatedOrder.push(record);
          return record.namespace;
        } catch (err) {
          if (record.state !== 'failed') {
            const failure = normalizeModuleFailure(err, record);
            record.state = 'failed';
            record.failure = failure;
            record.failureKind = 'module';
          }
          throw record.failure;
        }
      }

      await evaluateRecord(entryRecord);
      try {
        for (const rec of evalContext.evaluatedOrder) {
          refreshRecordImports(rec);
        }
      } catch (err) {
        if (entryRecord.state !== 'failed') {
          entryRecord.state = 'failed';
          entryRecord.failure = err;
          entryRecord.failureKind = 'module';
          entryRecord.visitState = 'failed';
        }
        throw err;
      }
    }

    function handleModuleEntry(plan, code, moduleBase, meta, hooks) {
      const entry = plan.entry;
      const isExternal = !!plan.external;
      entry.moduleUrl = moduleBase;
      entry.exports = [];
      entry.imports = [];
      entry.dependencies = [];
      meta.moduleRole = 'entry';
      meta.moduleUrl = moduleBase;
      const recordKey = isExternal ? ('url:' + moduleBase) : ('inline:' + plan.index);
      if (isExternal) {
        const cached = moduleCache.get(recordKey);
        if (cached && cached.state === 'evaluated') {
          fillModuleEntry(entry, cached);
          hooks.markExecuted();
          return;
        }
        if (cached && cached.state === 'failed') {
          entry.imports = importMetadataOf(cached.parsed);
          entry.dependencies = dependencyOrderOf(cached);
          hooks.reportModuleFailure(cached, cached.failure);
          return;
        }
      }
      function reportEntryTransformFailure(err) {
        const failure = normalizeModuleFailure(err, { url: moduleBase });
        let failedRecord = isExternal ? moduleCache.get(recordKey) : null;
        if (!failedRecord) {
          failedRecord = createModuleRecord(recordKey, moduleBase, !isExternal);
          if (isExternal) moduleCache.set(recordKey, failedRecord);
        }
        failedRecord.source = code;
        failedRecord.sourceLoaded = true;
        failedRecord.state = "failed";
        failedRecord.failure = failure;
        failedRecord.failureKind = "module";
        hooks.reportModuleFailure(failedRecord, failure);
      }

      function applyModuleEntryParsed(parsed, isSidecarHit = false) {
        if (parsed.passthrough) {
          let record = moduleCache.get(recordKey) || null;
          if (!record) {
            record = createModuleRecord(recordKey, moduleBase, !isExternal);
            moduleCache.set(recordKey, record);
          }
          record.source = code;
          record.sourceLoaded = true;
          record.parsed = parsed;
          record.sidecarParsed = isSidecarHit ? parsed : null;
          record.failure = null;
          record.failureKind = null;
          record.state = "evaluating";
          record.visitState = "done";
          hooks.evaluateRaw(parsed.code, (error) => {
            if (error) {
              record.state = "failed";
              record.failure = error;
              record.failureKind = "entry-evaluate";
              record.ownEvaluationError = error;
              record.visitState = "failed";
              return;
            }
            record.state = "evaluated";
            if (!record.namespace) record.namespace = Object.create(null);
            record.namespaceTagged = true;
            if (typeof Symbol === "function" && Symbol.toStringTag) {
              Object.defineProperty(record.namespace, Symbol.toStringTag, { value: "Module", configurable: true });
            }
            fillModuleEntry(entry, record);
          });
          return;
        }
        entry.imports = importMetadataOf(parsed);
        meta.imports = importMetadataOf(parsed);
        meta.exportNames = parsed.staticExportNames.slice();
        let record = isExternal ? (moduleCache.get(recordKey) || null) : null;
        if (!record) {
          record = createModuleRecord(recordKey, moduleBase, !isExternal);
          moduleCache.set(recordKey, record);
        }
        record.source = code;
        record.sourceLoaded = true;
        record.parsed = parsed;
        record.sidecarParsed = isSidecarHit ? parsed : null;
        record.state = "prepared";
        record.visitState = "new";
        record.failure = null;
        record.failureKind = null;
        record.ownEvaluationError = null;
        record.ownLoadError = null;
        record.namespace = null;
        record.rawExports = null;
        record.refreshImports = null;
        record.namespaceTagged = false;
        const evalContext = {
          index: plan.index,
          entryRecord: record,
          entryMeta: meta,
          evaluatedOrder: [],
        };
        (async () => {
          await visitModuleGraph(record, plan.index);
          await ensureSidecarLinksClean(record, plan.index);
          try {
            validateModuleLinks(record, new Set());
          } catch (err) {
            if (record.state !== "failed") {
              record.state = "failed";
              record.failure = err;
              record.failureKind = "module";
            }
            throw err;
          }
          await evaluateModuleGraph(record, evalContext);
        })().then(() => {
          fillModuleEntry(entry, record);
          hooks.markExecuted();
        }, () => {
          entry.dependencies = dependencyOrderOf(record);
          hooks.reportModuleFailure(record, record.failure);
        });
      }

      if (!sidecarDisabled && typeof sidecarFetch === "function") {
        getSidecarLookup().then((index) => {
          let hit = null;
          if (index && !wasMalformedSidecarKey(recordKey)) {
            const found = matchPrescriptEntry(index, code, moduleBase, allowDynamicImport);
            if (found) hit = found.parsed;
          }
          let parsed;
          try {
            parsed = hit || runTransformModuleSource(code, moduleBase);
          } catch (err) {
            reportEntryTransformFailure(err);
            return;
          }
          applyModuleEntryParsed(parsed, !!hit);
        }).catch((err) => {
          const failure = err && err.__airModuleError === true
            ? err
            : createModuleError(
              MODULE_ERROR_CODES.LOAD,
              `Sidecar match/load failed for ${moduleBase}: ${errorText(err)}`,
              { moduleUrl: moduleBase, cause: err },
            );
          const failedRecord = createModuleRecord(recordKey, moduleBase, !isExternal);
          failedRecord.source = code;
          failedRecord.sourceLoaded = true;
          failedRecord.state = "failed";
          failedRecord.failure = failure;
          failedRecord.failureKind = "module";
          failedRecord.visitState = "failed";
          failedRecord.ownLoadError = null;
          if (isExternal) moduleCache.set(recordKey, failedRecord);
          entry.imports = [];
          entry.dependencies = [];
          hooks.reportModuleFailure(failedRecord, failure);
        });
        return;
      }

      let parsed;
      try {
        parsed = runTransformModuleSource(code, moduleBase);
      } catch (err) {
        reportEntryTransformFailure(err);
        return;
      }
      applyModuleEntryParsed(parsed, false);
    }

    function dispatchDomContentLoaded() {
      if (domContentLoadedDispatched) return;
      domContentLoadedDispatched = true;
      if (doc && typeof doc === 'object') doc.readyState = 'interactive';
      const domContentLoaded = new VEvent('DOMContentLoaded', { bubbles: true, cancelable: false });
      if (dispatchDocumentEvent) {
        dispatchDocumentEvent(domContentLoaded);
      } else {
        doc.dispatchEvent(domContentLoaded);
        dispatchWindowBubbled(domContentLoaded);
      }
    }

    function finishRun() {
      if (finished) return;
      finished = true;
      uninstallModuleRuntime();
      if (stopped) {
        for (const plan of plans) {
          if (plan.entry.status === 'pending') plan.entry.status = 'stopped';
        }
      }
      dispatchDomContentLoaded();

      if (doc && typeof doc === 'object') doc.readyState = 'complete';
      const loadEvent = new VEvent('load', { bubbles: false, cancelable: false });
      dispatchWindowEvent(loadEvent);
      if (typeof win.onload === 'function') {
        try {
          win.onload.call(win, loadEvent);
        } catch (err) {
          const record = reportError({
            phase: 'onload',
            error: err,
            message: err && err.message ? String(err.message) : String(err),
            filename: getHref(),
            lineno: 0,
            colno: 0,
          });
          if (record) runErrors.push(record);
        }
      }
      const summary = {
        executed,
        failed,
        skipped,
        stopped,
        errors: runErrors,
        entries: plans.map((plan) => plan.entry),
      };
      if (asyncMode) resolveOuter(summary);
      else syncSummary = summary;
    }

    function executePlan(plan, done) {
      const entry = plan.entry;
      const pageHref = getHref();
      const documentBase = resolveDocumentBase(doc, pageHref);
      let url = pageHref;
      if (plan.external) {
        url = resolveUrl(plan.rawSrc, documentBase);
        entry.src = url;
      }
      const meta = {
        index: plan.index,
        kind: plan.kind === 'module' ? 'module' : 'classic',
        type: entry.kind,
        src: plan.external ? url : null,
        rawSrc: plan.rawSrc,
        url,
        deferred: plan.deferred === true,
      };
      if (plan.kind !== 'module') {
        const importBase = plan.external ? url : documentBase;
        meta.importModuleDynamically = (specifier, options) => loadDynamicModule(specifier, importBase, { url: importBase }, { index: plan.index }, options);
      }
      // Every evaluator-facing meta (classic, passthrough module, and
      // transformed entry/dependency records via buildModuleEvalMeta)
      // carries the SyntheticModule bridge helper.
      meta.createSyntheticModule = (namespace, SyntheticModuleClass) => createSyntheticModuleForNamespace(namespace, SyntheticModuleClass);

      function markExecuted() {
        entry.status = 'executed';
        executed += 1;
        if (plan.external) dispatchScriptElementEvent(plan.el, 'load');
        done(true);
      }

      function failEvaluate(err) {
        done(fail(plan, 'evaluate', err, url, {
          code: err && err.code ? err.code : 'SCRIPT_EVALUATION_ERROR',
          src: plan.external ? url : null,
        }));
      }

      function reportModuleFailure(record, failure) {
        const kind = record ? record.failureKind : null;
        if (kind === 'entry-evaluate') {
          failEvaluate(failure);
          return;
        }
        if (kind === 'load' && plan.external && record && record.url === moduleBase) {
          done(failLoad(plan, record.url, record.ownLoadError || failure));
          return;
        }
        if (plan.external && record && record.ownEvaluationError && record.url === moduleBase) {
          failEvaluate(record.ownEvaluationError);
          return;
        }
        const baseErr = failure !== null && failure !== undefined
          ? failure
          : createModuleError(
            MODULE_ERROR_CODES.EVALUATE,
            `Module execution failed for ${record && record.url ? record.url : url}`,
            { moduleUrl: record && record.url ? record.url : undefined },
          );
        const err = failureAttributedToEntry(baseErr, moduleBase || url);
        const code = typeof err === 'object' && err && typeof err.code === 'string' && err.code
          ? err.code
          : MODULE_ERROR_CODES.EVALUATE;
        const phase = moduleFailurePhase(code);
        const filename = (err && typeof err.moduleUrl === 'string' && err.moduleUrl)
          || (err && typeof err.dependencyUrl === 'string' && err.dependencyUrl)
          || url;
        done(fail(plan, phase, err, filename, {
          code,
          message: err && err.message !== undefined ? String(err.message) : String(err),
          src: plan.external ? url : null,
          fields: moduleErrorFields(err),
        }));
      }

      let moduleBase = null;
      if (plan.kind === 'module') {
        moduleBase = plan.external ? url : documentBase;
        entry.moduleUrl = moduleBase;
        entry.exports = [];
        entry.imports = [];
        entry.dependencies = [];
        meta.moduleRole = 'entry';
        meta.moduleUrl = moduleBase;
        if (plan.external) {
          const cached = moduleCache.get('url:' + moduleBase);
          if (cached && cached.attributeType === 'json') {
            const conflict = createModuleError(
              MODULE_ERROR_CODES.SYNTAX,
              `Module "${moduleBase}" was already loaded as a JSON module and cannot be run as a module script`,
              { moduleUrl: moduleBase, dependencyUrl: moduleBase, importerUrl: moduleBase },
            );
            done(fail(plan, 'module-syntax', conflict, moduleBase, {
              code: conflict.code,
              src: moduleBase,
              fields: moduleErrorFields(conflict),
            }));
            return;
          }
          if (cached && cached.state === 'evaluated') {
            fillModuleEntry(entry, cached);
            markExecuted();
            return;
          }
          if (cached && cached.state === 'failed') {
            entry.imports = importMetadataOf(cached.parsed);
            entry.dependencies = dependencyOrderOf(cached);
            reportModuleFailure(cached, cached.failure);
            return;
          }
        }
      }

      function fail(planRef, phase, error, filename, extra = {}) {
        if (phase === 'load' && planRef.external) {
          dispatchScriptElementEvent(planRef.el, 'error', error);
        }
        failed += 1;
        const record = reportError({
          phase,
          error,
          message: extra.message !== undefined ? extra.message : (error && error.message ? error.message : String(error)),
          filename,
          lineno: 0,
          colno: 0,
          code: extra.code || (error && error.code ? error.code : null),
          src: extra.src !== undefined ? extra.src : (planRef.entry.src || null),
          index: planRef.index,
        });
        if (record) {
          if (extra.fields && typeof extra.fields === 'object' && typeof record === 'object') {
            for (const key of Object.keys(extra.fields)) {
              if (record[key] === undefined) {
                const desc = Object.getOwnPropertyDescriptor(record, key);
                if (!desc || desc.writable || typeof desc.set === 'function') record[key] = extra.fields[key];
              }
            }
          }
          runErrors.push(record);
        }
        planRef.entry.status = 'failed';
        planRef.entry.error = record || { phase, message: extra.message || String(error), code: extra.code || null };
        return false;
      }

      function failLoad(planRef, failedUrl, rawError) {
        if (rawError && rawError.code === 'SCRIPT_LOADER_MISSING') {
          if (planRef.kind === 'module' && moduleBase && failedUrl === moduleBase) {
            cacheModuleLoadFailure(moduleBase, rawError);
          }
          return fail(planRef, 'load', rawError, failedUrl, { code: rawError.code, src: failedUrl });
        }
        if (planRef.kind === 'module' && moduleBase && failedUrl === moduleBase) {
          cacheModuleLoadFailure(moduleBase, rawError);
        }
        const rawMessage = rawError && rawError.message ? String(rawError.message) : String(rawError);
        const prefix = `Script load failed for ${failedUrl}: `;
        const message = rawMessage.startsWith(prefix) ? rawMessage : prefix + rawMessage;
        const wrapped = new Error(message);
        wrapped.code = 'SCRIPT_LOAD_ERROR';
        wrapped.cause = rawError;
        return fail(planRef, 'load', wrapped, failedUrl, { code: wrapped.code, src: failedUrl });
      }

      function finishClassicCode(code) {
        let result;
        try {
          result = evaluate.call(win, code, win, meta);
        } catch (err) {
          completeClassicOutcome({ type: 'evaluate', error: err });
          return;
        }
        if (isThenable(result)) {
          Promise.resolve(result).then(() => {
            completeClassicOutcome({ type: 'executed' });
          }, (err) => {
            completeClassicOutcome({ type: 'evaluate', error: err });
          });
          return;
        }
        completeClassicOutcome({ type: 'executed' });
      }

      function completeClassicOutcome(outcome) {
        const record = plan.kind === 'classic' && plan.external
          ? classicScriptCache.get(url)
          : null;
        const isLeader = !!(record && record.leaderPlan === plan);
        if (isLeader && (record.kind === 'pending' || record.kind === 'loaded')) {
          record.kind = outcome.type;
          record.error = outcome.type === 'evaluate' ? outcome.error : null;
        }
        if (outcome.type === 'executed') {
          markExecuted();
        } else if (outcome.type === 'evaluate') {
          failEvaluate(outcome.error);
        }
        if (isLeader) flushClassicWaiters(outcome);
      }

      function settleClassicLoadFailure(error, failMode) {
        const record = classicScriptCache.get(url);
        const isLeader = !!(record && record.leaderPlan === plan);
        if (isLeader && (record.kind === 'pending' || record.kind === 'loaded')) {
          record.kind = 'load';
          record.error = error;
          record.failMode = failMode;
        }
        if (failMode === 'direct') {
          done(fail(plan, 'load', error, url, {
            code: error && error.code ? error.code : 'SCRIPT_LOAD_ERROR',
            src: url,
          }));
        } else {
          done(failLoad(plan, url, error));
        }
        if (isLeader) flushClassicWaiters({ type: 'load', error, failMode });
      }

      function flushClassicWaiters(outcome) {
        const record = classicScriptCache.get(url);
        if (!record || !Array.isArray(record.waiters)) return;
        const waiters = record.waiters.splice(0, record.waiters.length);
        for (const waiter of waiters) {
          if (outcome.type === 'executed') waiter.succeed();
          else if (outcome.type === 'evaluate') waiter.failEvaluate(outcome.error);
          else if (outcome.type === 'load') {
            if (outcome.failMode === 'direct') waiter.failDirect(outcome.error);
            else waiter.failLoad(outcome.error);
          } else if (outcome.type === 'stopped') waiter.stop();
        }
      }

      function evaluateRawCode(code, onSettled) {
        let result;
        try {
          result = evaluate.call(win, code, win, meta);
        } catch (err) {
          if (typeof onSettled === 'function') onSettled(err);
          failEvaluate(err);
          return;
        }
        if (isThenable(result)) {
          Promise.resolve(result).then(() => {
            if (typeof onSettled === 'function') onSettled(null);
            markExecuted();
          }, (err) => {
            if (typeof onSettled === 'function') onSettled(err);
            failEvaluate(err);
          });
          return;
        }
        if (typeof onSettled === 'function') onSettled(null);
        markExecuted();
      }

      function afterCode(code) {
        if (plan.asyncClassic && stopped) {
          // stopOnError halted the run while this async script was in
          // flight: settle without evaluating so no further side effects
          // occur after the halt. finishRun marks the entry stopped.
          if (plan.kind === 'classic' && plan.external) {
            const existing = classicScriptCache.get(url);
            if (existing && existing.leaderPlan === plan && existing.kind === 'loaded') {
              existing.kind = 'stopped';
              flushClassicWaiters({ type: 'stopped' });
            }
          }
          done(false);
          return;
        }
        if (plan.kind === 'module') {
          handleModuleEntry(plan, code, moduleBase, meta, {
            markExecuted,
            failEvaluate,
            evaluateRaw: evaluateRawCode,
            reportModuleFailure,
          });
          return;
        }
        if (plan.external) {
          finishClassicCode(code);
          return;
        }
        evaluateRawCode(code);
      }

      function afterData(data) {
        const decoded = decodeUtf8Bytes(data);
        if (decoded === null) {
          const err = unsupportedLoadedError(url);
          if (plan.kind === 'module') done(failLoad(plan, url, err));
          else if (plan.kind === 'classic') settleClassicLoadFailure(err, 'direct');
          else done(fail(plan, 'load', err, url, { code: 'SCRIPT_LOAD_ERROR', src: url }));
          return;
        }
        if (plan.kind === 'classic' && plan.external) {
          const record = classicScriptCache.get(url);
          if (record && record.leaderPlan === plan && record.kind === 'pending') {
            record.kind = 'loaded';
            record.code = decoded;
          }
        }
        afterCode(decoded);
      }

      function afterResponse(response) {
        const rejected = response.ok === false
          || (response.ok === undefined && Number.isFinite(response.status) && response.status >= 400);
        if (rejected) {
          const err = responseLoadError(response, url);
          if (plan.kind === 'module') done(failLoad(plan, url, err));
          else if (plan.kind === 'classic') settleClassicLoadFailure(err, 'direct');
          else done(fail(plan, 'load', err, url, { code: err.code, src: url }));
          return;
        }
        let read;
        try {
          read = typeof response.arrayBuffer === 'function' ? response.arrayBuffer() : response.text();
        } catch (err) {
          if (plan.kind === 'classic') settleClassicLoadFailure(err, 'load');
          else done(failLoad(plan, url, err));
          return;
        }
        if (isThenable(read)) {
          Promise.resolve(read).then(afterData, (err) => {
            if (plan.kind === 'classic') settleClassicLoadFailure(err, 'load');
            else done(failLoad(plan, url, err));
          });
          return;
        }
        afterData(read);
      }

      function afterLoaded(loaded) {
        if (isResponseLike(loaded)) {
          afterResponse(loaded);
          return;
        }
        afterData(loaded);
      }

      function succeedFromClassicCache() {
        if (plan.asyncClassic && stopped) {
          done(false);
          return;
        }
        markExecuted();
      }

      function failEvaluateFromClassicCache(error) {
        failEvaluate(error);
      }

      function failLoadFromClassicCache(error) {
        done(failLoad(plan, url, error));
      }

      function failDirectFromClassicCache(error) {
        done(fail(plan, 'load', error, url, {
          code: error && error.code ? error.code : 'SCRIPT_LOAD_ERROR',
          src: url,
        }));
      }

      function stopFromClassicCache() {
        done(false);
      }

      if (plan.external) {
        if (plan.kind === 'classic') {
          const cached = classicScriptCache.get(url);
          if (cached) {
            if (cached.kind === 'executed') {
              succeedFromClassicCache();
              return;
            }
            if (cached.kind === 'evaluate') {
              failEvaluateFromClassicCache(cached.error);
              return;
            }
            if (cached.kind === 'load') {
              if (cached.failMode === 'direct') failDirectFromClassicCache(cached.error);
              else failLoadFromClassicCache(cached.error);
              return;
            }
            if (cached.kind === 'stopped') {
              done(false);
              return;
            }
            // 'pending' or 'loaded': join the leader's single load/eval.
            cached.waiters.push({
              succeed: succeedFromClassicCache,
              failEvaluate: failEvaluateFromClassicCache,
              failLoad: failLoadFromClassicCache,
              failDirect: failDirectFromClassicCache,
              stop: stopFromClassicCache,
            });
            return;
          }
          classicScriptCache.set(url, {
            kind: 'pending',
            leaderPlan: plan,
            code: null,
            error: null,
            failMode: null,
            waiters: [],
          });
        }
        if (typeof loadBytes !== 'function') {
          const err = new Error(`AirWebHost.runScripts: no loader available for script ${url}`);
          err.code = 'SCRIPT_LOADER_MISSING';
          if (plan.kind === 'module') cacheModuleLoadFailure(moduleBase, err);
          if (plan.kind === 'classic') settleClassicLoadFailure(err, 'direct');
          else done(fail(plan, 'load', err, url, { code: err.code, src: url }));
          return;
        }
        let loaded;
        try {
          loaded = loadBytes(url, meta);
        } catch (err) {
          if (plan.kind === 'classic') settleClassicLoadFailure(err, 'load');
          else done(failLoad(plan, url, err));
          return;
        }
        if (isThenable(loaded)) {
          Promise.resolve(loaded).then(afterLoaded, (err) => {
            if (plan.kind === 'classic') settleClassicLoadFailure(err, 'load');
            else done(failLoad(plan, url, err));
          });
          return;
        }
        afterLoaded(loaded);
        return;
      }
      afterCode(String(plan.el.textContent == null ? '' : plan.el.textContent));
    }

    let index = 0;
    let asyncMode = false;
    let finished = false;
    let domContentLoadedDispatched = false;
    let syncSummary = null;
    let resolveOuter = null;
    let rejectOuter = null;
    const outer = new Promise((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });

    // Completion-order `async` classics run concurrently with the serial
    // queue: every async plan starts loading immediately, and its
    // executePlan completion settles independently. DOMContentLoaded
    // fires when the serial (parser-order + deferred) queue finishes,
    // without waiting for in-flight async plans (native HTML semantics:
    // deferred scripts delay DOMContentLoaded, async scripts do not);
    // `load` and the runScripts summary still wait for every started
    // async plan to settle.
    const asyncPlans = plans.filter((plan) => plan.asyncClassic);
    let asyncPending = 0;
    const asyncSettled = new Set();

    function maybeFinishAsync() {
      if (queueDone && asyncPending === 0) finishRun();
    }

    function startAsyncPlans() {
      for (const plan of asyncPlans) {
        asyncPending += 1;
        let sync = true;
        let completedSync = false;
        const settle = (ok) => {
          if (!ok && stopOnError) stopped = true;
          if (asyncSettled.has(plan)) return;
          asyncSettled.add(plan);
          asyncPending -= 1;
          if (!sync) {
            asyncMode = true;
            maybeFinishAsync();
          } else {
            completedSync = true;
          }
        };
        try {
          executePlan(plan, settle);
        } catch (err) {
          rejectOuter(err);
          return;
        }
        sync = false;
        if (completedSync) {
          // Synchronous async script: already counted as settled above.
        } else {
          asyncMode = true;
        }
      }
    }

    let queueDone = false;

    function runLoop() {
      while (!stopped && index < queue.length) {
        const plan = queue[index];
        let sync = true;
        let completedSync = false;
        executePlan(plan, (ok) => {
          if (!ok && stopOnError) stopped = true;
          if (sync) {
            completedSync = true;
            return;
          }
          index += 1;
          try {
            runLoop();
          } catch (err) {
            rejectOuter(err);
          }
        });
        sync = false;
        if (!completedSync) {
          asyncMode = true;
          return;
        }
        index += 1;
      }
      queueDone = true;
      if (stopped) {
        // stopOnError halts the serial queue; in-flight async plans are
        // marked stopped by finishRun (their own settle is ignored once
        // finished). finishRun runs immediately.
        finishRun();
        return;
      }
      if (asyncPending > 0) {
        // Serial queue is done: fire DOMContentLoaded now (native
        // semantics — async scripts do not delay it) while `load` and
        // the summary still wait for in-flight async plans to settle.
        dispatchDomContentLoaded();
        asyncMode = true;
        return;
      }
      finishRun();
    }

    try {
      startAsyncPlans();
      runLoop();
    } catch (err) {
      try {
        uninstallModuleRuntime();
      } catch (cleanupErr) {
        return Promise.reject(createModuleError(
          MODULE_ERROR_CODES.EVALUATE,
          `Module runtime cleanup failed after ${errorText(err)}: ${errorText(cleanupErr)}`,
          { cause: cleanupErr },
        ));
      }
      return Promise.reject(err);
    }
    if (asyncMode) return outer;
    return Promise.resolve(syncSummary);
  };
}
