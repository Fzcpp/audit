// Minimal, deterministic ESM bundler for browser self-contained execution.
// Pure Node (only fs/path), zero external packages, zero code rewriting of logic.
// Supports the module syntax used by audit src/ and this tool's browser modules:
//   import { a, b as c } from './x.mjs';
//   export function f() {}
//   export const X = ...; export let Y = ...;
//   export { a, b as c };
//   export default Expr;

import fs from 'node:fs';
import path from 'node:path';

function stripComments(source) {
  // Proper JS lexical scanner that skips string/template/regex literals so `/*` or `//`
  // inside regexes (like /\/\*[^]*?\*\//) or strings are NEVER mistaken for comments.
  let out = '';
  let i = 0;
  const n = source.length;
  let prevNonSpace = '';
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\') {
          if (i < n) { out += source[i]; i += 1; }
          continue;
        }
        if (c === quote) break;
      }
      prevNonSpace = '"';
      continue;
    }
    if (ch === '/' && isRegexContext(prevNonSpace, out)) {
      out += ch;
      i += 1;
      let inCharClass = false;
      while (i < n) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\') {
          if (i < n) { out += source[i]; i += 1; }
          continue;
        }
        if (c === '[') inCharClass = true;
        else if (c === ']') inCharClass = false;
        else if (c === '/' && !inCharClass) break;
        else if (c === '\n') break;
      }
      // regex flags
      while (i < n && /[a-z]/i.test(source[i])) { out += source[i]; i += 1; }
      prevNonSpace = '/';
      continue;
    }
    out += ch;
    i += 1;
    if (!/\s/.test(ch)) prevNonSpace = ch;
  }
  return out;
}

function isRegexContext(prevChar, outSoFar) {
  if (!prevChar) return true;
  if ('(=,:!&|?{};[+-*%<>~^'.includes(prevChar)) return true;
  const tail = outSoFar.slice(-24).trimEnd();
  return /\b(return|typeof|case|void|delete|in|of|instanceof|new|throw)$/.test(tail);
}

function parseModule(source, relId) {
  const cleaned = stripComments(source);
  const imports = [];
  const exportSpecs = [];
  let defaultExport = null;

  // Remove import statements (all are top-level `import { ... } from '...';`)
  let body = cleaned.replace(/(^|\n)\s*import\s*\{([\s\S]*?)\}\s*from\s*(['"])([^'"]+)\3\s*;?/g, (_m, nl, names, _q, spec) => {
    const entries = [];
    for (const raw of names.split(',')) {
      const t = raw.trim();
      if (!t) continue;
      const parts = t.split(/\s+as\s+/);
      entries.push({ imported: parts[0].trim(), local: (parts[1] || parts[0]).trim() });
    }
    imports.push({ spec: spec.trim(), entries });
    return nl;
  });

  // export { a, b as c };
  body = body.replace(/(^|\n)\s*export\s*\{([^}]+)\}\s*;?/g, (_m, nl, names) => {
    for (const raw of names.split(',')) {
      const t = raw.trim();
      if (!t) continue;
      const parts = t.split(/\s+as\s+/);
      const local = parts[0].trim();
      const exported = (parts[1] || parts[0]).trim();
      exportSpecs.push({ local, exported });
    }
    return nl;
  });

  // export default X;
  body = body.replace(/(^|\n)\s*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?/g, (_m, nl, ident) => {
    defaultExport = ident;
    return nl;
  });

  // export function/const/let/var/class
  body = body.replace(/(^|\n)\s*export\s+(async\s+function|function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g, (_m, nl, kind, name) => {
    exportSpecs.push({ local: name, exported: name });
    return `${nl}${kind} ${name}`;
  });

  // Ensure __esModule marker set up by wrapper, not inside module body
  void relId;
  return { imports, body, exportSpecs, defaultExport };
}

export function bundleModules(auditRoot, entryRelPaths, globalName = '__DomP0Modules') {
  const modules = new Map();

  function load(relPath) {
    const norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
    if (modules.has(norm)) return norm;
    const abs = path.join(auditRoot, norm);
    const source = fs.readFileSync(abs, 'utf8');
    const parsed = parseModule(source, norm);
    modules.set(norm, { relPath: norm, ...parsed, deps: [] });

    for (const imp of parsed.imports) {
      const depNorm = path.posix.normalize(path.posix.join(path.posix.dirname(norm), imp.spec));
      imp.resolved = depNorm;
      load(depNorm);
    }
    modules.get(norm).deps = parsed.imports.map((i) => i.resolved);
    return norm;
  }

  for (const entry of entryRelPaths) load(entry);

  const lines = [];
  lines.push('(function(global){');
  lines.push("'use strict';");
  lines.push(`global.${globalName} = global.${globalName} || {};`);
  lines.push(`const __modules = Object.create(null);`);
  lines.push(`const __cache = Object.create(null);`);

  const sortedPaths = Array.from(modules.keys()).sort();
  for (const rel of sortedPaths) {
    const m = modules.get(rel);
    lines.push(`__modules[${JSON.stringify(rel)}] = function(exports, __require) {`);
    for (const imp of m.imports) {
      const reqExpr = `__require(${JSON.stringify(imp.resolved)})`;
      for (const e of imp.entries) {
        lines.push(`const ${e.local} = ${reqExpr}[${JSON.stringify(e.imported)}];`);
      }
    }
    lines.push(m.body);
    for (const ex of m.exportSpecs) {
      lines.push(`exports[${JSON.stringify(ex.exported)}] = ${ex.local};`);
    }
    if (m.defaultExport) {
      lines.push(`exports.default = ${m.defaultExport};`);
    }
    lines.push('return exports;');
    lines.push('};');
  }

  lines.push(`function __require(id) {`);
  lines.push(`  if (__cache[id]) return __cache[id];`);
  lines.push(`  const exp = {};`);
  lines.push(`  __cache[id] = exp;`);
  lines.push(`  return __modules[id](exp, __require);`);
  lines.push(`}`);
  for (const entry of entryRelPaths) {
    const norm = path.posix.normalize(entry.replace(/\\/g, '/'));
    lines.push(`__require(${JSON.stringify(norm)});`);
  }
  lines.push(`global.${globalName}.__load = __require;`);
  lines.push('})(typeof globalThis !== "undefined" ? globalThis : window);');
  return lines.join('\n');
}

export const DEFAULT_BROWSER_ENTRY_PATHS = [
  'src/dom-bridge/events.mjs',
  'src/dom-bridge/value-guards.mjs',
  'src/dom-bridge/computed-cache.mjs',
  'src/dom-bridge/attach-subtree.mjs',
  'src/dom-bridge/innerhtml-bridge.mjs',
  'src/reconcile/skeleton.mjs',
  'src/reconcile/reconcile.mjs',
  'src/event-geometry/sync-read-guard.mjs',
  'tools/dom-p0-verify/serializer.mjs',
  'tools/dom-p0-verify/pure-mo.mjs',
  'tools/dom-p0-verify/plan-executor.mjs',
  'tools/dom-p0-verify/host-adapter.mjs',
  'tools/dom-p0-verify/dom-storage-adapter.mjs',
  'tools/dom-p0-verify/bridge-backends.mjs',
  'tools/dom-p0-verify/native-backend.mjs',
  'tools/dom-p0-verify/normalizer.mjs',
  'tools/dom-p0-verify/browser-entry.mjs',
];

export function buildBrowserRunnerSource(auditRoot) {
  return bundleModules(auditRoot, DEFAULT_BROWSER_ENTRY_PATHS, '__DomP0Modules');
}
