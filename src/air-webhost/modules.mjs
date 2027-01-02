/**
 * ES module script analysis and source transformation for air-webhost.
 *
 * Pure browser-safe JS (zero node: imports, zero dynamic code generation). A
 * small tokenizer understands comments, strings, template literals (including
 * nested template expressions), regular expression literals and bracket nesting
 * so module syntax is only recognized in real code positions. Parenthesis and
 * brace context is tracked so a regex literal after control headers `if (...)`,
 * `while (...)`, `for (...)`, `with (...)`, `switch (...)`, `catch (...)` and
 * after a statement block `}` (including function/method bodies, class
 * declarations, labelled blocks, `case` clauses, `catch {}` and `static {}`
 * blocks) is lexed as a regex, not as division; after an object literal or
 * class expression `}` the `/` stays a division operator. Function and method
 * bodies are recognized from their headers (`function`/`function*`, arrow `=>`,
 * or a method/accessor name at member position in a class or object literal), so
 * a `{` block after an ordinary call or parenthesized expression statement stays
 * a plain block and local `var` declarations in block-bodied methods (including
 * methods named after control keywords such as `if` or `catch`) are not treated
 * as module-scoped. A `{` after a line break following a complete expression
 * statement (identifier, literal, template literal, regex, `]`, postfix `++`/`--`)
 * is a block statement under ASI rules, while continuation keywords (`return`,
 * `await`, `typeof`, `of` in a for header, `export default`, ...) keep the object
 * literal reading. Template literals emit a template token (with nested `${...}`
 * expression tokens kept out of the declaration stream) so `export default`
 * template literals, template initializers and ASI after them follow the same
 * rules.
 *
 * Supported static module syntax, rewritten into a strict wrapper function that
 * the injected evaluator runs as a classic script:
 * - import "side-effect";
 * - import def from "x";  import { a, b as c } from "x";
 *   import * as ns from "x";  import def, { a } from "x";  import def, * as ns from "x";
 * - export const/let/var (including destructuring patterns), export function /
 *   async function / generator function / class, export default (named or
 *   anonymous function/class declaration or expression), export { a, b as c }
 *   [from "x"], export * from "x", export * as ns from "x"
 * - import.meta (rewritten to a frozen object with `url` set to the module
 *   URL plus a `resolve(specifier)` helper bound to that URL)
 * - dynamic import(specifier) (rewritten to a per-module helper captured
 *   from the runtime slot; the host resolves, fetches, link-validates and
 *   evaluates the target through the same module cache as static imports
 *   and the call returns a promise for the target namespace)
 * - source phase imports (TC39 source-phase-imports): `import source x from "m"`
 *   (only this binding form; `import source from "m"` remains a default import
 *   whose local name is `source`, and any attribute clause — including an
 *   empty `with {}` or legacy `assert {}` — is rejected on source imports) and
 *   dynamic `import.source(specifier)` (single non-spread
 *   argument, no trailing comma, options argument, `new` or `?.(` — malformed
 *   calls fail with MODULE_SYNTAX_ERROR at transform time). Both are rewritten
 *   to per-module helpers reading `slot.sourceImports` / calling
 *   `slot.sourceImport(specifier)`; host source loading and caching semantics
 *   are documented in scripts.mjs. Result objects expose additive
 *   `usesSourceImport` and `phase: "source"` on source import/dependency records
 *   (ordinary import records are unchanged).
 * - JSON module imports: `with { type: "json" }` (or legacy `assert`) is
 *   accepted on static import/re-export declarations and recorded as
 *   `attributeType: "json"` on the dependency; targets whose resolved
 *   pathname ends in `.json` imply the same type. The host loader parses
 *   those targets as JSON instead of JS (see scripts.mjs); any other
 *   attribute key or value remains a MODULE_SYNTAX_ERROR, as does a second
 *   `with`/`assert` clause after a consumed attribute clause. Dependencies
 *   are deduplicated per URL and resolved attribute type (JavaScript or
 *   JSON), so importing the same URL once as JavaScript and once as JSON
 *   keeps both dependency edges and the host loader can reject the
 *   conflicting request instead of silently reusing one record.
 *
 * Anonymous `export default function` / `export default class` declarations are
 * emitted as named declarations (`function __airDefault(...) {}`,
 * `class __airDefault ...`), so they terminate at their closing brace exactly
 * like native declarations; a following statement starting with `(`, `[`, a
 * template literal or an operator stays a separate statement. `export default
 * <expression>` is rewritten as `const __airDefault = <expression>`, preserving
 * native ESM continuation/ASI behavior across line breaks.
 *
 * A regex literal on a new line after an unterminated import/export-from
 * declaration (including import attributes), a bare local export clause,
 * `break`/`continue` (with or without a same-line label) or `debugger` is
 * lexed as a regex, not division: those statements are complete at the line
 * break under ASI rules, so `/.../` cannot continue them. The tokenizer
 * tracks those statement ends (statement-level context, including import
 * clauses and attributes) and marks the final token so the `/` decision can
 * accept a regex after the line break; inner regex characters (quotes,
 * braces) therefore never enter the token stream as code. Division after
 * ordinary expressions (identifiers, strings, numbers, templates, calls)
 * across a line break stays division.
 *
 * Structured error codes thrown while transforming a module:
 * - MODULE_DYNAMIC_IMPORT_UNSUPPORTED for dynamic import(...) or
 *   import.source(...) only when the caller passes { allowDynamicImport: false }
 *   (the default is to rewrite both to runtime-slot helpers)
 * - MODULE_IMPORT_UNRESOLVED for bare, empty or otherwise unresolvable specifiers
 * - MODULE_SYNTAX_ERROR for malformed import/export declarations,
 *   unterminated template literals, duplicate export names, duplicate
 *   declarations (import bindings colliding with
 *   module-scope lexical/var/function/class declarations or each other;
 *   top-level `function` declarations conflict with `var`, other `function`
 *   declarations and lexical declarations like native modules, while repeated
 *   top-level `var` declarations remain valid), `export { name }` references
 *   that do not resolve to a module-scope binding and import attributes
 *   other than `type: "json"`; all reported before any module executes.
 *   `var` declarations nested in blocks, loops, switch clauses, try/catch and
 *   labelled blocks are module-hoisted and count as module-scope bindings, while
 *   block-scoped `let`/`const`/`function`/`class` and `var` inside function,
 *   arrow, method or static-block bodies are not.
 *
 * Specifiers resolve through the existing pure JS resolveUrl() against the
 * importing module URL (inline modules use the document base URL). Relative
 * (./, ../), root (/), protocol-relative (//) and absolute URL specifiers are
 * accepted; bare specifiers require an import map and are rejected.
 *
 * The emitted wrapper talks to the per-run runtime registry installed by
 * scripts.mjs on the virtual window under MODULE_RUNTIME_KEY:
 *   runtime.active = { imports: { [url]: namespace }, rawExports,
 *     refreshImports, dynamicImport, resolveMeta }
 * Imported default/named bindings are `let` snapshots assigned from the
 * dependency namespace when the module starts and refreshed once after the
 * dependency graph settles; namespace imports hold the shared namespace object.
 * Exported local bindings are exposed through getters on `rawExports`, so later
 * mutations inside the exporting module are visible through its namespace.
 *
 * Documented best-effort limitations: imported named/default bindings are
 * refreshed snapshots rather than continuously live bindings and are not
 * enforced read-only; in a cycle a top-level read of an unfinished exporter
 * observes undefined; an anonymous `export default` function/class is bound to
 * a generated name (`__airDefault`, so its inferred `.name` is not "default");
 * `export *` from a module still executing in a cycle only sees that module's
 * statically declared export names; missing named/default imports and named
 * re-exports are rejected at link time only against statically known exports,
 * and `export *` ambiguity is approximated by counting distinct source URLs
 * (two star sources that resolve the same origin binding are treated as
 * ambiguous); import maps are unsupported, and the only
 * honored import attribute is `type: "json"`. On ordinary imports an empty
 * attribute clause (`with {}`) is accepted and records no attribute type;
 * static source imports reject every attribute clause.
 *
 * Top-level await is supported: a top-level `await` expression (or `for await`
 * loop, including one inside a computed class key) outside any function,
 * method, static-block or class-field scope makes the emitted wrapper an
 * async function (`await` inside nested async/async-generator functions,
 * getters, methods, `await using` or as an ordinary identifier does not).
 * Detection is a single forward pass over the token stream maintaining the
 * enclosing-scope stack, so cost is linear in the number of tokens. The host
 * awaits the evaluator result, so dependents, later entry scripts and
 * lifecycle only proceed after it settles; a rejection surfaces like any
 * other evaluation throw. `await` in class field initializers stays a
 * syntax error at the evaluator, matching native.
 * Dynamic imports are serialized per run in call order and share the static
 * module cache (a failed target is cached and re-rejects for later callers);
 * they are not listed in the static `dependencies` metadata, matching ESM.
 */
import { resolveUrl, defaultBaseHref } from './url.mjs';

export const MODULE_RUNTIME_KEY = '__airWebhostModuleRuntimeV1__';

export const MODULE_ERROR_CODES = Object.freeze({
  LOAD: 'MODULE_LOAD_ERROR',
  RESOLVE: 'MODULE_IMPORT_UNRESOLVED',
  SYNTAX: 'MODULE_SYNTAX_ERROR',
  DYNAMIC_IMPORT: 'MODULE_DYNAMIC_IMPORT_UNSUPPORTED',
  EVALUATE: 'MODULE_EVALUATE_ERROR',
});

const REGEX_PRECEDER_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>', '/',
  '=>', '==', '===', '!=', '!==', '<=', '>=', '&&', '||', '??',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**=',
  '<<=', '>>=', '>>>=', '&&=', '||=', '??=', '...',
]);

const REGEX_PRECEDER_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'case', 'do', 'else', 'yield', 'await', 'throw', 'default',
]);

const MULTI_PUNCT = Object.freeze([
  '>>>=', '===', '!==', '>>>', '**=', '<<=', '>>=', '&&=', '||=', '??=',
  '...', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
]);

const CONTINUATION_PRECEDER_PUNCT = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=',
  '<<=', '>>=', '>>>=',
  '+', '-', '*', '/', '%', '**', '&&', '||', '??', '?', ':', '=>', '...',
  '==', '===', '!=', '!==', '<', '>', '<=', '>=', '&', '|', '^', '<<', '>>', '>>>',
  ',', '.', '?.', '(', '[', '{', '!', '~',
]);

const CONTINUATION_PRECEDER_KEYWORDS = new Set([
  'typeof', 'void', 'delete', 'new', 'await', 'yield', 'in', 'instanceof', 'of', 'as',
  'return', 'throw', 'case', 'do', 'else',
]);

export function createModuleError(code, message, fields) {
  const err = new Error(String(message));
  err.code = code;
  if (fields && typeof fields === 'object') {
    for (const key of Object.keys(fields)) {
      if (fields[key] !== undefined) err[key] = fields[key];
    }
  }
  try {
    Object.defineProperty(err, '__airModuleError', { value: true, enumerable: false, configurable: true });
  } catch {
    err.__airModuleError = true;
  }
  return err;
}

function isAirModuleError(err) {
  return !!(err && typeof err === 'object' && err.__airModuleError === true);
}

function errorText(err) {
  if (err && err.message !== undefined) return String(err.message);
  return String(err);
}

/**
 * Resolve a static module specifier against the importing module URL.
 * Relative (./, ../), root (/), protocol-relative (//), query-only (?)
 * and absolute URL specifiers are resolved with resolveUrl() against the
 * importing module URL (never the document base URL or cwd); the query
 * string is kept so `?v=1` / `?v=2` resolve to distinct module URLs.
 * Fragment-only (#...), bare and empty specifiers throw
 * MODULE_IMPORT_UNRESOLVED.
 */
export function resolveModuleSpecifier(specifier, importerUrl) {
  const raw = specifier === null || specifier === undefined ? '' : String(specifier);
  const importer = typeof importerUrl === 'string' && importerUrl.length > 0 ? importerUrl : defaultBaseHref();
  if (raw.trim() === '') {
    throw createModuleError(MODULE_ERROR_CODES.RESOLVE, `Empty module specifier imported by ${importer}`, {
      specifier: raw, importerUrl: importer, moduleUrl: importer,
    });
  }
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw);
  const relative = raw === '.' || raw === '..' || raw.startsWith('./') || raw.startsWith('../');
  const rootRelative = raw.startsWith('/');
  const protocolRelative = raw.startsWith('//');
  const queryOnly = raw.startsWith('?');
  if (!hasScheme && !relative && !rootRelative && !protocolRelative && !queryOnly) {
    throw createModuleError(MODULE_ERROR_CODES.RESOLVE, `Bare module specifier "${raw}" imported by ${importer} cannot be resolved without an import map`, {
      specifier: raw, importerUrl: importer, moduleUrl: importer,
    });
  }
  const resolved = resolveUrl(raw, importer);
  if (typeof resolved !== 'string' || resolved.length === 0) {
    throw createModuleError(MODULE_ERROR_CODES.RESOLVE, `Module specifier "${raw}" imported by ${importer} could not be resolved`, {
      specifier: raw, importerUrl: importer, moduleUrl: importer,
    });
  }
  return resolved;
}

function isIdentifierStartCode(code) {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 36
    || code === 95
    || code >= 128;
}

function isIdentifierPartCode(code) {
  return isIdentifierStartCode(code) || (code >= 48 && code <= 57);
}

function isDigitCode(code) {
  return code >= 48 && code <= 57;
}

const NEWLINE_CONTINUATION_KEYWORDS = new Set([
  'await', 'typeof', 'void', 'delete', 'new', 'in', 'instanceof',
  'const', 'let', 'var', 'import', 'export', 'default', 'case', 'extends', 'function',
]);

function isBlockBraceOpener(prev, tok, prev2, insideForHeader) {
  if (!prev) return true;
  const lineBreak = !!(tok && tok.lineBreakBefore === true);
  if (prev.type === 'punct') {
    if (prev.value === ':') return prev.statementColon === true;
    if (prev.value === ')' || prev.value === '}' || prev.value === ';' || prev.value === '{' || prev.value === '=>') return true;
    return lineBreak && (prev.value === ']' || prev.value === '++' || prev.value === '--');
  }
  if (prev.type === 'ident') {
    if (prev.value === 'else' || prev.value === 'do' || prev.value === 'try'
      || prev.value === 'finally' || prev.value === 'catch' || prev.value === 'static') return true;
    if (!lineBreak) return false;
    const afterDot = !!(prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.'));
    if (afterDot) return true;
    if (prev.value === 'of') return !insideForHeader;
    if (NEWLINE_CONTINUATION_KEYWORDS.has(prev.value)) return false;
    return true;
  }
  if (lineBreak && (prev.type === 'number' || prev.type === 'string' || prev.type === 'template' || prev.type === 'regex')) {
    return true;
  }
  return false;
}

const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);

const RESERVED_IMPORT_SOURCE_LOCALS = new Set([
  'accessor', 'arguments', 'async', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'debugger', 'default', 'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'get', 'if', 'implements', 'import', 'in', 'instanceof',
  'interface', 'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public',
  'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'using', 'var', 'void', 'while', 'with', 'yield', 'await',
]);

function startsStatement(tok, before, before2) {
  if (!before) return true;
  if (before.type === 'punct') {
    if (before.value === ';') return true;
    if (before.value === '}') return before.blockBrace === true || tok.lineBreakBefore === true;
    if (before.value === '{') return true;
    if (before.value === ')') return before.controlParen === true || tok.lineBreakBefore === true;
    if (before.value === ']') return tok.lineBreakBefore === true;
    if (before.value === ':') return before.statementColon === true;
    return tok.lineBreakBefore === true && !CONTINUATION_PRECEDER_PUNCT.has(before.value);
  }
  if (before.type === 'ident') {
    if (before.value === 'else' || before.value === 'do' || before.value === 'export') return true;
    if (before.value === 'default' && before2 && before2.type === 'ident' && before2.value === 'export') return true;
    if (tok.lineBreakBefore) {
      if (before.value === 'return' || before.value === 'throw'
        || before.value === 'break' || before.value === 'continue') return true;
      if (before.value === 'extends' || CONTINUATION_PRECEDER_KEYWORDS.has(before.value)) return false;
      return true;
    }
    return false;
  }
  if (before.type === 'number' || before.type === 'string' || before.type === 'template' || before.type === 'regex') {
    return tok.lineBreakBefore === true;
  }
  return false;
}

function regexAllowed(prev) {
  if (!prev) return true;
  if (prev.type === 'punct') {
    if (prev.value === ')') return prev.controlParen === true;
    if (prev.value === '}') return prev.blockBrace === true;
    return REGEX_PRECEDER_PUNCT.has(prev.value);
  }
  if (prev.type === 'ident') return REGEX_PRECEDER_KEYWORDS.has(prev.value);
  return false;
}

function decodeStringEscape(source, slashIndex) {
  const next = source[slashIndex + 1];
  if (next === undefined) return { text: '', end: slashIndex + 1 };
  if (next === 'n') return { text: '\n', end: slashIndex + 2 };
  if (next === 'r') return { text: '\r', end: slashIndex + 2 };
  if (next === 't') return { text: '\t', end: slashIndex + 2 };
  if (next === 'b') return { text: '\b', end: slashIndex + 2 };
  if (next === 'f') return { text: '\f', end: slashIndex + 2 };
  if (next === 'v') return { text: '\v', end: slashIndex + 2 };
  if (next === '0') return { text: '\0', end: slashIndex + 2 };
  if (next === 'x') {
    const hex = source.slice(slashIndex + 2, slashIndex + 4);
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      return { text: String.fromCharCode(parseInt(hex, 16)), end: slashIndex + 4 };
    }
    return { text: 'x', end: slashIndex + 2 };
  }
  if (next === 'u') {
    if (source[slashIndex + 2] === '{') {
      const close = source.indexOf('}', slashIndex + 3);
      if (close > slashIndex + 3) {
        const hex = source.slice(slashIndex + 3, close);
        if (/^[0-9A-Fa-f]+$/.test(hex)) {
          const cp = parseInt(hex, 16);
          if (cp <= 0x10ffff) return { text: String.fromCodePoint(cp), end: close + 1 };
        }
      }
      return { text: 'u', end: slashIndex + 2 };
    }
    const hex = source.slice(slashIndex + 2, slashIndex + 6);
    if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
      return { text: String.fromCharCode(parseInt(hex, 16)), end: slashIndex + 6 };
    }
    return { text: 'u', end: slashIndex + 2 };
  }
  return { text: next, end: slashIndex + 2 };
}

function tokenizeModuleSource(source) {
  const s = source === null || source === undefined ? '' : String(source);
  const n = s.length;
  const tokens = [];
  const innerTokens = [];
  let line = 1;
  let nest = 0;
  let templateSeq = 0;
  let unterminatedTemplateLine = null;

  function readString(start, quoteCode, templateId, lineBreakBefore) {
    let i = start + 1;
    let segStart = i;
    let value = '';
    const startLine = line;
    while (i < n) {
      const ch = s.charCodeAt(i);
      if (ch === 92) {
        value += s.slice(segStart, i);
        const next = s.charCodeAt(i + 1);
        if (next === 10) {
          line += 1;
          i += 2;
          segStart = i;
          continue;
        }
        if (next === 13) {
          if (s.charCodeAt(i + 2) === 10) i += 1;
          line += 1;
          i += 2;
          segStart = i;
          continue;
        }
        const decoded = decodeStringEscape(s, i);
        value += decoded.text;
        i = decoded.end;
        segStart = i;
        continue;
      }
      if (ch === quoteCode) {
        value += s.slice(segStart, i);
        i += 1;
        return { type: 'string', value, start, end: i, line: startLine, lineBreakBefore, depth: nest, templateId };
      }
      if (ch === 10 || ch === 13) break;
      i += 1;
    }
    value += s.slice(segStart, i);
    return { type: 'string', value, start, end: i, line: startLine, lineBreakBefore, depth: nest, templateId };
  }

  function readRegex(start, templateId, lineBreakBefore) {
    let i = start + 1;
    let inClass = false;
    let closed = false;
    while (i < n) {
      const ch = s.charCodeAt(i);
      if (ch === 92) { i += 2; continue; }
      if (ch === 10 || ch === 13) return null;
      if (ch === 91) inClass = true;
      else if (ch === 93) inClass = false;
      else if (ch === 47 && !inClass) { i += 1; closed = true; break; }
      i += 1;
    }
    if (!closed) return null;
    while (i < n && isIdentifierPartCode(s.charCodeAt(i))) i += 1;
    return { type: 'regex', value: s.slice(start, i), start, end: i, line, lineBreakBefore, depth: nest, templateId };
  }

  function scanTemplate(start) {
    let i = start;
    while (i < n) {
      const ch = s.charCodeAt(i);
      if (ch === 92) {
        const next = s.charCodeAt(i + 1);
        if (next === 10) { line += 1; i += 2; continue; }
        if (next === 13) {
          if (s.charCodeAt(i + 2) === 10) i += 1;
          line += 1;
          i += 2;
          continue;
        }
        i += 2;
        continue;
      }
      if (ch === 96) return { end: i + 1, closed: true };
      if (ch === 10) { line += 1; i += 1; continue; }
      if (ch === 13) {
        if (s.charCodeAt(i + 1) === 10) i += 1;
        line += 1;
        i += 1;
        continue;
      }
      if (ch === 36 && s.charCodeAt(i + 1) === 123) {
        templateSeq += 1;
        i = scanCode(i + 2, templateSeq, true, innerTokens);
        continue;
      }
      i += 1;
    }
    return { end: n, closed: false };
  }

  function scanCode(start, templateId, closeExprBrace, sink) {
    let i = start;
    let exprBrace = 0;
    let sawBreak = false;
    let prev = null;
    let prev2 = null;
    let prev3 = null;
    const parenStack = [];
    const delimStack = [];
    const pendingClass = [];
    const pendingQuestion = [];
    const pendingCase = [];

    const recentTokens = [];

    let stmtEndRegex = false;
    let stmtPhase = null;

    function resetStatementTracking() {
      stmtEndRegex = false;
      stmtPhase = null;
    }

    function completeStatement(target) {
      stmtPhase = { kind: 'complete', target };
      stmtEndRegex = true;
    }

    function beginStatementTracking(token) {
      if (!isStatementContext()) return;
      if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) return;
      if (!startsStatement(token, prev, prev2)) return;
      if (token.value === 'import') {
        stmtPhase = { kind: 'importStart', target: nest };
        stmtEndRegex = false;
      } else if (token.value === 'export') {
        stmtPhase = { kind: 'exportStart', target: nest };
        stmtEndRegex = false;
      } else if (token.value === 'break' || token.value === 'continue') {
        stmtPhase = { kind: 'breakContinue', target: nest, sawLabel: false };
        stmtEndRegex = true;
      } else if (token.value === 'debugger') {
        stmtPhase = { kind: 'complete', target: nest };
        stmtEndRegex = true;
      }
    }

    function noteStatementToken(token) {
      if (token.type === 'punct') {
        noteStatementPunct(token);
        return;
      }
      let phase = stmtPhase;
      if (phase && token.depth < phase.target) {
        resetStatementTracking();
        phase = null;
      }
      if (!phase) {
        if (token.type === 'ident') beginStatementTracking(token);
        return;
      }
      const restart = () => {
        resetStatementTracking();
        if (token.type === 'ident') beginStatementTracking(token);
      };
      switch (phase.kind) {
        case 'complete':
          restart();
          return;
        case 'breakContinue':
          if (token.type === 'ident' && !phase.sawLabel && !token.lineBreakBefore) {
            phase.sawLabel = true;
            return;
          }
          restart();
          return;
        case 'importStart':
          if (token.type === 'string') {
            phase.kind = 'importAfterSpec';
            stmtEndRegex = true;
          } else if (isIdentToken(token, 'source')) {
            phase.kind = 'importSourceKeyword';
          } else if (token.type === 'ident') {
            phase.kind = 'importDefault';
          } else {
            resetStatementTracking();
          }
          return;
        case 'importSourceKeyword':
          if (isIdentToken(token, 'from')) phase.kind = 'importSourceAfterFrom';
          else if (token.type === 'ident') phase.kind = 'importSourceBinding';
          else resetStatementTracking();
          return;
        case 'importSourceAfterFrom':
          if (token.type === 'string') {
            phase.kind = 'importAfterSpec';
            stmtEndRegex = true;
          } else if (isIdentToken(token, 'from')) {
            phase.kind = 'importExpectSpec';
          } else {
            resetStatementTracking();
          }
          return;
        case 'importSourceBinding':
          if (isIdentToken(token, 'from')) phase.kind = 'importExpectSpec';
          else resetStatementTracking();
          return;
        case 'importDefault':
          if (isIdentToken(token, 'from')) phase.kind = 'importExpectSpec';
          else resetStatementTracking();
          return;
        case 'importStar':
          if (isIdentToken(token, 'as')) phase.kind = 'importStarAs';
          else resetStatementTracking();
          return;
        case 'importStarAs':
          if (token.type === 'ident') phase.kind = 'importAfterClauseName';
          else resetStatementTracking();
          return;
        case 'importAfterClause':
        case 'importAfterClauseName':
          if (isIdentToken(token, 'from')) phase.kind = 'importExpectSpec';
          else resetStatementTracking();
          return;
        case 'importExpectSpec':
          if (token.type === 'string') {
            phase.kind = 'importAfterSpec';
            stmtEndRegex = true;
          } else {
            resetStatementTracking();
          }
          return;
        case 'importAfterSpec':
          if (token.type === 'ident' && !token.lineBreakBefore
            && (token.value === 'with' || token.value === 'assert')) {
            phase.kind = 'importAttrBrace';
            stmtEndRegex = false;
          } else {
            restart();
          }
          return;
        case 'importAttrBrace':
          resetStatementTracking();
          return;
        case 'importAttrBody':
        case 'importClause':
        case 'exportClause':
          return;
        case 'exportStart':
          resetStatementTracking();
          return;
        case 'exportAfterClause':
          if (isIdentToken(token, 'from')) {
            phase.kind = 'exportExpectSpec';
            stmtEndRegex = false;
          } else {
            restart();
          }
          return;
        case 'exportStar':
          if (isIdentToken(token, 'as')) {
            phase.kind = 'exportStarAs';
          } else if (isIdentToken(token, 'from')) {
            phase.kind = 'exportExpectSpec';
          } else {
            resetStatementTracking();
          }
          return;
        case 'exportStarAs':
          if (token.type === 'ident' || token.type === 'string') phase.kind = 'exportStarFrom';
          else resetStatementTracking();
          return;
        case 'exportStarFrom':
          if (isIdentToken(token, 'from')) phase.kind = 'exportExpectSpec';
          else resetStatementTracking();
          return;
        case 'exportExpectSpec':
          if (token.type === 'string') completeStatement(phase.target);
          else resetStatementTracking();
          return;
        default:
          resetStatementTracking();
      }
    }

    function noteStatementPunct(token) {
      const phase = stmtPhase;
      if (!phase) return;
      if (token.depth < phase.target) {
        resetStatementTracking();
        return;
      }
      if (token.value === ';') {
        resetStatementTracking();
        return;
      }
      switch (phase.kind) {
        case 'importSourceKeyword':
          if (token.value === ',') phase.kind = 'importAfterComma';
          else resetStatementTracking();
          return;
        case 'importStart':
          if (token.value === '*') phase.kind = 'importStar';
          else if (token.value === '{') { phase.kind = 'importClause'; phase.braceDepth = 1; }
          else resetStatementTracking();
          return;
        case 'importAfterComma':
          if (token.value === '*') phase.kind = 'importStar';
          else if (token.value === '{') { phase.kind = 'importClause'; phase.braceDepth = 1; }
          else resetStatementTracking();
          return;
        case 'importDefault':
          if (token.value === ',') phase.kind = 'importAfterComma';
          else resetStatementTracking();
          return;
        case 'importClause':
          if (token.value === '{') phase.braceDepth += 1;
          else if (token.value === '}') {
            phase.braceDepth -= 1;
            if (phase.braceDepth === 0) phase.kind = 'importAfterClause';
          }
          return;
        case 'importAttrBrace':
          if (token.value === '{') {
            phase.kind = 'importAttrBody';
            phase.braceDepth = 1;
          } else {
            resetStatementTracking();
          }
          return;
        case 'importAttrBody':
          if (token.value === '{') phase.braceDepth += 1;
          else if (token.value === '}') {
            phase.braceDepth -= 1;
            if (phase.braceDepth === 0) {
              phase.kind = 'importAfterSpec';
              stmtEndRegex = true;
            }
          }
          return;
        case 'exportStart':
          if (token.value === '{') {
            phase.kind = 'exportClause';
            phase.braceDepth = 1;
          } else if (token.value === '*') {
            phase.kind = 'exportStar';
          } else {
            resetStatementTracking();
          }
          return;
        case 'exportClause':
          if (token.value === '{') phase.braceDepth += 1;
          else if (token.value === '}') {
            phase.braceDepth -= 1;
            if (phase.braceDepth === 0) {
              phase.kind = 'exportAfterClause';
              stmtEndRegex = true;
            }
          }
          return;
        case 'exportAfterClause':
          resetStatementTracking();
          return;
        default:
          resetStatementTracking();
      }
    }

    function setPrev(token) {
      prev3 = prev2;
      prev2 = prev;
      prev = token;
      recentTokens.push(token);
      if (recentTokens.length > 16) recentTokens.shift();
    }

    function isFunctionHeaderBeforeParen() {
      const list = recentTokens;
      let k = list.length - 1;
      if (k < 0) return false;
      if (list[k].type === 'ident' && list[k].value !== 'function') k -= 1;
      if (k >= 0 && list[k].type === 'punct' && list[k].value === '*') k -= 1;
      if (k < 0) return false;
      if (list[k].type !== 'ident' || list[k].value !== 'function') return false;
      const before = k > 0 ? list[k - 1] : null;
      return !(before && before.type === 'punct' && (before.value === '.' || before.value === '?.'));
    }

    function memberFrameTop() {
      if (delimStack.length === 0) return null;
      const top = delimStack[delimStack.length - 1];
      if (top.type === 'brace' && (top.scopeKind === 'class' || top.scopeKind === 'object')) return top;
      return null;
    }

    function isMemberModifier(tok) {
      return !!tok && tok.type === 'ident'
        && (tok.value === 'get' || tok.value === 'set' || tok.value === 'async' || tok.value === 'static');
    }

    function isMemberNameContinuation(tok) {
      return isMemberModifier(tok) || isPunctToken(tok, '*') || isPunctToken(tok, '#');
    }

    function noteMemberToken(token) {
      const frame = memberFrameTop();
      if (!frame || !frame.memberState) return;
      const state = frame.memberState;
      if (token.type === 'ident' || token.type === 'string' || token.type === 'number') {
        if (state === 'start') frame.memberState = 'nameSeen';
        else if (state === 'nameSeen') {
          if (isMemberNameContinuation(prev)) frame.memberState = 'nameSeen';
          else frame.memberState = 'value';
        } else if (state === 'value') {
          if (frame.scopeKind === 'class' && token.lineBreakBefore
            && !(prev && prev.type === 'punct' && CONTINUATION_PRECEDER_PUNCT.has(prev.value))
            && !(prev && prev.type === 'ident' && CONTINUATION_PRECEDER_KEYWORDS.has(prev.value))) {
            frame.memberState = 'nameSeen';
          }
        } else if (state === 'afterMember' || state === 'inMethod' || state === 'inStaticBlock'
          || state === 'computedKey') {
          frame.memberState = 'nameSeen';
        }
      }
    }

    function noteMemberPunct(token) {
      const frame = memberFrameTop();
      if (!frame || !frame.memberState) return;
      const state = frame.memberState;
      const value = token.value;
      if (state === 'value') {
        if (value === ',' || value === ';') frame.memberState = 'start';
        return;
      }
      if (state === 'start') {
        if (value === '...') frame.memberState = 'value';
        else if (value === '*' || value === '#') frame.memberState = 'nameSeen';
        return;
      }
      if (state === 'nameSeen') {
        if (value === ':') frame.memberState = 'value';
        else if (value === ',' || value === ';') frame.memberState = 'start';
        else if (value === '=') frame.memberState = 'value';
        else if (value === '*') frame.memberState = isMemberModifier(prev) ? 'nameSeen' : 'value';
        return;
      }
      if (state === 'afterMember') {
        if (value === ',' || value === ';') frame.memberState = 'start';
      }
    }

    function isStatementContext() {
      if (delimStack.length === 0) return templateId === 0;
      const top = delimStack[delimStack.length - 1];
      return top.type === 'brace' && top.block === true && top.classBody !== true;
    }

    function closeDelim(type) {
      if (delimStack.length === 0) return null;
      const top = delimStack[delimStack.length - 1];
      if (top.type === type) return delimStack.pop();
      for (let d = delimStack.length - 1; d >= 0; d -= 1) {
        if (delimStack[d].type === type) return delimStack.splice(d, 1)[0];
      }
      return null;
    }

    function updatePendingClass(tok) {
      if (tok.type === 'ident' && tok.value === 'class'
        && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
        const declaration = isStatementContext() && startsStatement(tok, prev, prev2);
        pendingClass.push({ depth: nest, phase: 'start', declaration });
        return;
      }
      if (tok.type === 'punct' && tok.value === '{') return;
      while (pendingClass.length > 0) {
        const frame = pendingClass[pendingClass.length - 1];
        if (frame.depth < nest) return;
        if (frame.depth > nest) { pendingClass.pop(); continue; }
        if (tok.type === 'ident') {
          if (frame.phase === 'start') {
            frame.phase = tok.value === 'extends' ? 'extends' : 'name';
            return;
          }
          if (frame.phase === 'name' && tok.value === 'extends') {
            frame.phase = 'extends';
            return;
          }
          if (frame.phase === 'extends') return;
          pendingClass.pop();
          continue;
        }
        if (tok.type === 'punct') {
          if (tok.value === ';' || tok.value === ',' || tok.value === '='
            || tok.value === ':' || tok.value === ')' || tok.value === ']' || tok.value === '}') {
            pendingClass.pop();
            continue;
          }
          if (frame.phase === 'extends') return;
          pendingClass.pop();
          continue;
        }
        if (frame.phase === 'extends') return;
        pendingClass.pop();
        continue;
      }
    }

    function finishToken(token) {
      if (token.type !== 'punct') noteMemberToken(token);
      noteStatementToken(token);
      if (stmtEndRegex === true) token.regexAfterAsi = true;
      updatePendingClass(token);
      sink.push(token);
      setPrev(token);
    }

    while (i < n) {
      const code = s.charCodeAt(i);
      if (code === 10) { line += 1; sawBreak = true; i += 1; continue; }
      if (code === 13) {
        if (s.charCodeAt(i + 1) === 10) i += 1;
        line += 1;
        sawBreak = true;
        i += 1;
        continue;
      }
      if (code === 32 || code === 9 || code === 11 || code === 12 || code === 0x00a0 || code === 0xfeff
        || code === 0x2028 || code === 0x2029) {
        i += 1;
        continue;
      }
      if (code === 47 && s.charCodeAt(i + 1) === 47) {
        i += 2;
        while (i < n) {
          const c = s.charCodeAt(i);
          if (c === 10 || c === 13) break;
          i += 1;
        }
        continue;
      }
      if (code === 47 && s.charCodeAt(i + 1) === 42) {
        i += 2;
        while (i < n) {
          const c = s.charCodeAt(i);
          if (c === 42 && s.charCodeAt(i + 1) === 47) break;
          if (c === 10) { line += 1; sawBreak = true; }
          else if (c === 13) {
            if (s.charCodeAt(i + 1) === 10) i += 1;
            line += 1;
            sawBreak = true;
          }
          i += 1;
        }
        if (i < n) i += 2;
        continue;
      }
      if (closeExprBrace && code === 125 && exprBrace === 0) return i + 1;
      if (code === 96) {
        const templateStart = i;
        const templateLine = line;
        const templateLineBreakBefore = sawBreak;
        const scanned = scanTemplate(i + 1);
        const templateTok = {
          type: 'template', value: '`', start: templateStart, end: scanned.end,
          line: templateLine, lineBreakBefore: templateLineBreakBefore,
          depth: nest, templateId,
        };
        if (!scanned.closed && unterminatedTemplateLine === null) unterminatedTemplateLine = templateLine;
        i = scanned.end;
        finishToken(templateTok);
        sawBreak = false;
        continue;
      }
      if (code === 39 || code === 34) {
        const token = readString(i, code, templateId, sawBreak);
        finishToken(token);
        i = token.end;
        sawBreak = false;
        continue;
      }
      if (code === 47 && (regexAllowed(prev) || (sawBreak && prev && prev.regexAfterAsi === true))) {
        const token = readRegex(i, templateId, sawBreak);
        if (token) {
          finishToken(token);
          i = token.end;
          sawBreak = false;
          continue;
        }
      }
      if (isIdentifierStartCode(code)) {
        let j = i + 1;
        while (j < n && isIdentifierPartCode(s.charCodeAt(j))) j += 1;
        const token = {
          type: 'ident', value: s.slice(i, j), start: i, end: j, line,
          lineBreakBefore: sawBreak, depth: nest, templateId,
        };
        if (token.value === 'case'
          && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
          const top = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null;
          if (top && top.type === 'brace' && top.switchBlock === true) pendingCase.push(nest);
        }
        if ((token.value === 'import' || token.value === 'export')
          && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
          const frame = memberFrameTop();
          const prevIsModifier = isMemberModifier(prev) || isPunctToken(prev, '*') || isPunctToken(prev, '#');
          const prevIsSeparator = prev && prev.type === 'punct'
            && (prev.value === '{' || prev.value === ',' || prev.value === ';');
          const prevIsReturn = frame && prev && prev.type === 'punct' && prev.value === '}';
          if (frame && frame.memberState
            && ((frame.memberState === 'start' || frame.memberState === 'afterMember')
              || (frame.memberState === 'nameSeen' && prevIsModifier)
              || (frame.memberState === 'value' && frame.scopeKind === 'class' && token.lineBreakBefore
                && !prevIsModifier
                && !(prev && prev.type === 'punct' && CONTINUATION_PRECEDER_PUNCT.has(prev.value))
                && !(prev && prev.type === 'ident' && CONTINUATION_PRECEDER_KEYWORDS.has(prev.value)))
              || ((frame.memberState === 'inMethod' || frame.memberState === 'inStaticBlock'
                || frame.memberState === 'computedKey') && prevIsSeparator))
            && token.templateId === 0) {
            token.memberName = true;
          }
          if (!token.memberName && prevIsReturn && frame && frame.memberState === 'start') {
            token.memberName = true;
          }
        }
        finishToken(token);
        i = j;
        sawBreak = false;
        continue;
      }
      if (isDigitCode(code) || (code === 46 && i + 1 < n && isDigitCode(s.charCodeAt(i + 1)))) {
        let j = i + 1;
        while (j < n) {
          const cCode = s.charCodeAt(j);
          if ((cCode === 101 || cCode === 69)
            && j + 1 < n) {
            const nextCode = s.charCodeAt(j + 1);
            if (isDigitCode(nextCode) || nextCode === 43 || nextCode === 45) {
              j += 2;
              continue;
            }
          }
          if (cCode === 46 || cCode === 95 || isIdentifierPartCode(cCode)) { j += 1; continue; }
          break;
        }
        const token = {
          type: 'number', value: s.slice(i, j), start: i, end: j, line,
          lineBreakBefore: sawBreak, depth: nest, templateId,
        };
        finishToken(token);
        i = j;
        sawBreak = false;
        continue;
      }
      let punct;
      switch (code) {
        case 62: {
          const c1 = s.charCodeAt(i + 1);
          if (c1 === 62) {
            const c2 = s.charCodeAt(i + 2);
            if (c2 === 62) punct = s.charCodeAt(i + 3) === 61 ? '>>>=' : '>>>';
            else if (c2 === 61) punct = '>>=';
            else punct = '>>';
          } else if (c1 === 61) punct = '>=';
          else punct = '>';
          break;
        }
        case 61: {
          const c1 = s.charCodeAt(i + 1);
          if (c1 === 61) punct = s.charCodeAt(i + 2) === 61 ? '===' : '==';
          else if (c1 === 62) punct = '=>';
          else punct = '=';
          break;
        }
        case 33: {
          const c1 = s.charCodeAt(i + 1);
          if (c1 === 61) punct = s.charCodeAt(i + 2) === 61 ? '!==' : '!=';
          else punct = '!';
          break;
        }
        case 42: {
          const c1 = s.charCodeAt(i + 1);
          if (c1 === 42) punct = s.charCodeAt(i + 2) === 61 ? '**=' : '**';
          else if (c1 === 61) punct = '*=';
          else punct = '*';
          break;
        }
        case 60: {
          const c1 = s.charCodeAt(i + 1);
          if (c1 === 60) punct = s.charCodeAt(i + 2) === 61 ? '<<=' : '<<';
          else if (c1 === 61) punct = '<=';
          else punct = '<';
          break;
        }
        case 38: {
          const c1 = s.charCodeAt(i + 1);
          if (c1 === 38) punct = s.charCodeAt(i + 2) === 61 ? '&&=' : '&&';
          else if (c1 === 61) punct = '&=';
          else punct = '&';
          break;
        }
        case 124: {
          const c1 = s.charCodeAt(i + 1);
          if (c1 === 124) punct = s.charCodeAt(i + 2) === 61 ? '||=' : '||';
          else if (c1 === 61) punct = '|=';
          else punct = '|';
          break;
        }
        case 63: {
          const c1 = s.charCodeAt(i + 1);
          if (c1 === 63) punct = s.charCodeAt(i + 2) === 61 ? '??=' : '??';
          else if (c1 === 46) punct = '?.';
          else punct = '?';
          break;
        }
        case 46:
          punct = s.charCodeAt(i + 1) === 46 && s.charCodeAt(i + 2) === 46 ? '...' : '.';
          break;
        case 43: {
          const c1 = s.charCodeAt(i + 1);
          punct = c1 === 43 ? '++' : c1 === 61 ? '+=' : '+';
          break;
        }
        case 45: {
          const c1 = s.charCodeAt(i + 1);
          punct = c1 === 45 ? '--' : c1 === 61 ? '-=' : '-';
          break;
        }
        case 47: punct = s.charCodeAt(i + 1) === 61 ? '/=' : '/'; break;
        case 37: punct = s.charCodeAt(i + 1) === 61 ? '%=' : '%'; break;
        case 94: punct = s.charCodeAt(i + 1) === 61 ? '^=' : '^'; break;
        default:
          punct = s[i];
          break;
      }
      const token = {
        type: 'punct', value: punct, start: i, end: i + punct.length, line,
        lineBreakBefore: sawBreak, depth: nest, templateId,
      };
      if (punct === '(') {
        const memberFrame = memberFrameTop();
        let functionParen = isFunctionHeaderBeforeParen();
        if (!functionParen && memberFrame && memberFrame.memberState === 'nameSeen') {
          functionParen = true;
          memberFrame.memberState = 'inMethod';
        }
        let controlKind = null;
        if (!functionParen
          && prev && prev.type === 'ident' && CONTROL_HEADER_KEYWORDS.has(prev.value)
          && !(prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.'))
          && isStatementContext()) {
          controlKind = prev.value;
        } else if (!functionParen && prev && prev.type === 'ident' && prev.value === 'await'
          && prev2 && prev2.type === 'ident' && prev2.value === 'for'
          && isStatementContext()) {
          controlKind = 'for';
        }
        parenStack.push({ control: controlKind, functionParen });
        delimStack.push({ type: 'paren', control: controlKind, functionParen });
      } else if (punct === ')') {
        const parenFrame = parenStack.length > 0 ? parenStack.pop() : null;
        const controlKind = parenFrame ? parenFrame.control : null;
        if (controlKind) {
          token.controlParen = true;
          token.controlKeyword = controlKind;
        }
        if (parenFrame && parenFrame.functionParen) token.functionParen = true;
        closeDelim('paren');
      } else if (punct === '[') {
        let computedKey = false;
        const memberFrame = memberFrameTop();
        if (memberFrame && memberFrame.memberState) {
          if (memberFrame.memberState === 'start') computedKey = true;
          else if (memberFrame.memberState === 'nameSeen'
            && (isMemberModifier(prev) || isPunctToken(prev, '*'))) computedKey = true;
          else if (memberFrame.memberState === 'afterMember') computedKey = true;
          else if (memberFrame.memberState === 'value' && token.lineBreakBefore
            && !(prev && prev.type === 'punct' && CONTINUATION_PRECEDER_PUNCT.has(prev.value))
            && !(prev && prev.type === 'ident' && CONTINUATION_PRECEDER_KEYWORDS.has(prev.value))) {
            computedKey = true;
          }
        }
        if (computedKey && memberFrame) memberFrame.memberState = 'computedKey';
        token.computedKeyClass = computedKey && !!memberFrame && memberFrame.scopeKind === 'class';
        delimStack.push({ type: 'bracket', computedKey });
      } else if (punct === ']') {
        const bracketFrame = closeDelim('bracket');
        if (bracketFrame && bracketFrame.computedKey) {
          const parent = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null;
          if (parent && parent.type === 'brace'
            && (parent.scopeKind === 'class' || parent.scopeKind === 'object')) {
            parent.memberState = 'nameSeen';
          }
        }
      } else if (punct === '{') {
        while (pendingClass.length > 0 && pendingClass[pendingClass.length - 1].depth > nest) {
          pendingClass.pop();
        }
        let classFrame = null;
        if (pendingClass.length > 0 && pendingClass[pendingClass.length - 1].depth === nest) {
          classFrame = pendingClass.pop();
        }
        const parent = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null;
        const parentIsClassBody = !!parent && parent.type === 'brace' && parent.classBody === true;
        const isStaticBlock = !classFrame && parentIsClassBody
          && prev && prev.type === 'ident' && prev.value === 'static'
          && !(prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.'));
        const isSwitchBlock = !classFrame && !isStaticBlock
          && prev && prev.type === 'punct' && prev.value === ')' && prev.controlKeyword === 'switch';
        let isBlock;
        if (classFrame) isBlock = classFrame.declaration === true;
        else if (isStaticBlock) isBlock = true;
        else {
          const insideForHeader = !!parent && parent.type === 'paren' && parent.control === 'for';
          isBlock = isBlockBraceOpener(prev, token, prev2, insideForHeader);
        }
        let scopeKind;
        if (classFrame) scopeKind = 'class';
        else if (isStaticBlock) scopeKind = 'static';
        else if (isSwitchBlock) scopeKind = 'switch';
        else if (prev && prev.type === 'punct' && prev.value === '=>') scopeKind = 'function';
        else if (prev && prev.type === 'punct' && prev.value === ')' && prev.functionParen === true) scopeKind = 'function';
        else if (isBlock) scopeKind = 'block';
        else scopeKind = 'object';
        const varScope = scopeKind === 'class' || scopeKind === 'static' || scopeKind === 'function';
        token.scopeKind = scopeKind;
        token.varScope = varScope;
        if (isStaticBlock && parent && parent.type === 'brace' && parent.scopeKind === 'class') {
          parent.memberState = 'inStaticBlock';
        }
        delimStack.push({
          type: 'brace', block: isBlock, classBody: !!classFrame,
          switchBlock: isSwitchBlock, varScope, scopeKind,
          memberState: (scopeKind === 'class' || scopeKind === 'object') ? 'start' : null,
        });
      } else if (punct === '}') {
        const entry = closeDelim('brace');
        if (entry && entry.block === true) token.blockBrace = true;
        const parent = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null;
        if (parent && parent.type === 'brace'
          && (parent.scopeKind === 'class' || parent.scopeKind === 'object')) {
          if (parent.memberState === 'inMethod') {
            parent.memberState = parent.scopeKind === 'class' ? 'start' : 'afterMember';
          } else if (parent.memberState === 'inStaticBlock') {
            parent.memberState = 'start';
          }
        }
      } else if (punct === ':') {
        if (pendingQuestion.length > 0 && pendingQuestion[pendingQuestion.length - 1] === nest) {
          pendingQuestion.pop();
        } else if (pendingCase.length > 0 && pendingCase[pendingCase.length - 1] === nest
          && !(prev && prev.type === 'ident' && prev.value === 'case')) {
          pendingCase.pop();
          token.statementColon = true;
        } else if (isStatementContext() && prev && prev.type === 'ident') {
          if (prev.value === 'default') token.statementColon = true;
          else if (startsStatement(prev, prev2, prev3)) token.statementColon = true;
        }
        noteMemberPunct(token);
      } else if (punct === '?') {
        pendingQuestion.push(nest);
        noteMemberPunct(token);
      } else if (punct !== '(' && punct !== ')' && punct !== '[' && punct !== ']' && punct !== '{' && punct !== '}') {
        noteMemberPunct(token);
      }
      finishToken(token);
      if (closeExprBrace) {
        if (punct === '{') exprBrace += 1;
        else if (punct === '}') exprBrace -= 1;
      }
      if (punct === '{' || punct === '(' || punct === '[') nest += 1;
      else if (punct === '}' || punct === ')' || punct === ']') {
        if (nest > 0) nest -= 1;
        while (pendingQuestion.length > 0 && pendingQuestion[pendingQuestion.length - 1] > nest) {
          pendingQuestion.pop();
        }
        while (pendingCase.length > 0 && pendingCase[pendingCase.length - 1] > nest) {
          pendingCase.pop();
        }
        while (pendingClass.length > 0 && pendingClass[pendingClass.length - 1].depth > nest) {
          pendingClass.pop();
        }
      }
      i += punct.length;
      sawBreak = false;
    }
    return i;
  }

  let startIndex = 0;
  if (s.startsWith('#!')) {
    while (startIndex < n) {
      const c = s.charCodeAt(startIndex);
      if (c === 10 || c === 13) break;
      startIndex += 1;
    }
  }
  scanCode(startIndex, 0, false, tokens);
  for (let k = 0; k < innerTokens.length; k += 1) tokens.push(innerTokens[k]);
  return { tokens, unterminatedTemplateLine };
}

function isIdentToken(tok, value) {
  return !!tok && tok.type === 'ident' && (value === undefined || tok.value === value);
}

function isPunctToken(tok, value) {
  return !!tok && tok.type === 'punct' && (value === undefined || tok.value === value);
}

function isStringToken(tok) {
  return !!tok && tok.type === 'string';
}

function isAfterDot(tokens, index) {
  const prev = tokens[index - 1];
  const cur = tokens[index];
  if (!prev || prev.type !== 'punct' || (prev.value !== '.' && prev.value !== '?.')) return false;
  return !cur || prev.templateId === cur.templateId;
}

function isDeclarationToken(tok) {
  return !!tok && tok.templateId === 0 && tok.depth === 0;
}

function scanModuleSyntax(tokens) {
  let hasImportMeta = false;
  let hasDynamicImport = false;
  let hasStaticImport = false;
  let hasExport = false;
  let hasAwaitIdent = false;
  let hasDeclParseWork = false;
  let declKeywordCount = 0;
  const dynamicImports = [];
  const sourceImportRefs = [];
  const importMetaRanges = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'ident') continue;
    if (tok.value === 'await') {
      hasAwaitIdent = true;
      continue;
    }
    if (tok.value === 'var' || tok.value === 'let' || tok.value === 'const'
      || tok.value === 'class' || tok.value === 'function') {
      declKeywordCount += 1;
      continue;
    }
    if (tok.value !== 'import' && tok.value !== 'export') continue;
    if (tok.templateId === 0 && tok.depth === 0 && !isAfterDot(tokens, i)) {
      if (tok.value === 'export') {
        hasDeclParseWork = true;
      } else {
        const peek = tokens[i + 1];
        if (peek && !isPunctToken(peek, '.') && !isPunctToken(peek, '(')) hasDeclParseWork = true;
      }
    }
    if (tok.value !== 'import' || tok.memberName === true || isAfterDot(tokens, i)) continue;
    if (isPunctToken(tokens[i - 1], '#')) continue;
    const next = tokens[i + 1];
    if (!next) continue;
    if (isPunctToken(next, '.')) {
      const metaTok = tokens[i + 2];
      if (isIdentToken(metaTok, 'meta')) {
        hasImportMeta = true;
        importMetaRanges.push({ start: tok.start, end: metaTok.end });
        i += 2;
        continue;
      }
      if (isIdentToken(metaTok, 'source') && metaTok.templateId === tok.templateId) {
        sourceImportRefs.push({ index: i, token: tok, sourceTok: metaTok, openTok: tokens[i + 3] });
        i += 2;
      }
      continue;
    }
    if (isPunctToken(next, '(')) {
      hasDynamicImport = true;
      dynamicImports.push(tok);
      continue;
    }
    if (isDeclarationToken(tok)) hasStaticImport = true;
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'ident' || tok.value !== 'export' || tok.memberName === true || isAfterDot(tokens, i)) continue;
    if (isDeclarationToken(tok)) {
      hasExport = true;
      break;
    }
  }
  if (dynamicImports.length > 1) dynamicImports.sort((a, b) => a.start - b.start);
  return {
    hasImportMeta,
    hasDynamicImport,
    hasSourceImport: sourceImportRefs.length > 0,
    hasStaticImport,
    hasExport,
    hasAwaitIdent,
    hasDeclParseWork,
    declKeywordCount,
    dynamicImports,
    sourceImportRefs,
    importMetaRanges,
  };
}

function scanSourceImportCalls(orderedTokens, refs, moduleUrl) {
  if (!refs || refs.length === 0) return;
  function fail(message, tok) {
    const line = tok && typeof tok.line === 'number' ? tok.line : 1;
    throw createModuleError(
      MODULE_ERROR_CODES.SYNTAX,
      `Module syntax error in ${moduleUrl} at line ${line}: ${message}`,
      { moduleUrl, line },
    );
  }
  const groups = new Map();
  const indexInGroup = new Map();
  for (let i = 0; i < orderedTokens.length; i += 1) {
    const t = orderedTokens[i];
    let list = groups.get(t.templateId);
    if (!list) { list = []; groups.set(t.templateId, list); }
    indexInGroup.set(t, list.length);
    list.push(t);
  }
  const openToCloseIndex = new Map();
  for (const list of groups.values()) {
    const stack = [];
    for (let i = 0; i < list.length; i += 1) {
      const t = list[i];
      if (t.type !== 'punct') continue;
      if (t.value === '(' || t.value === '[' || t.value === '{') {
        stack.push({ i, open: t.value, token: t });
      } else if (t.value === ')' || t.value === ']' || t.value === '}') {
        const top = stack.pop();
        if (top && ((top.open === '(' && t.value === ')')
          || (top.open === '[' && t.value === ']')
          || (top.open === '{' && t.value === '}'))) {
          openToCloseIndex.set(top.token, i);
        }
      }
    }
  }
  for (const ref of refs) {
    const tok = ref.token;
    const list = groups.get(tok.templateId) || [];
    const pos = indexInGroup.get(tok);
    const dotTok = list[pos + 1];
    const sourceTok = list[pos + 2];
    const openTok = list[pos + 3];
    if (pos === undefined || !isPunctToken(dotTok, '.') || dotTok.templateId !== tok.templateId
      || !isIdentToken(sourceTok, 'source') || sourceTok.templateId !== tok.templateId) {
      fail('unsupported import.source syntax', tok);
    }
    ref.end = sourceTok.end;
    if (!isPunctToken(openTok, '(') || openTok.templateId !== tok.templateId) {
      fail('expected "(" after import.source', sourceTok);
    }
    const before = pos > 0 ? list[pos - 1] : null;
    if (before && isIdentToken(before, 'new')) {
      fail('Cannot use new with import.source()', tok);
    }
    const first = list[pos + 4];
    if (!first || (isPunctToken(first, ')') && first.templateId === tok.templateId)) {
      fail('import.source() requires a specifier argument', first || openTok);
    }
    if (isPunctToken(first, '...')) {
      fail('spread is not allowed in import.source()', first);
    }
    let closed = false;
    for (let j = pos + 4; j < list.length; j += 1) {
      const argTok = list[j];
      if (argTok.type !== 'punct') continue;
      if (argTok.value === '(' || argTok.value === '[' || argTok.value === '{') {
        const endIdx = openToCloseIndex.get(argTok);
        if (typeof endIdx === 'number' && endIdx > j) {
          j = endIdx;
          continue;
        }
        break;
      }
      if (argTok.value === ',') {
        fail('import.source() takes exactly one specifier argument', argTok);
      }
      if (argTok.value === ')') { closed = true; break; }
      if (argTok.value === ']' || argTok.value === '}') break;
    }
    if (!closed) fail('unterminated import.source(...) call', openTok);
  }
}

function hasTopLevelAwait(tokens, alreadySorted = false) {
  const ordered = alreadySorted === true ? tokens : tokens.slice().sort((a, b) => a.start - b.start);
  const stack = [];
  function topBlocked() {
    return stack.length > 0 ? stack[stack.length - 1].blocked : false;
  }
  function popTo(kind) {
    for (let j = stack.length - 1; j >= 0; j -= 1) {
      if (stack[j].kind === kind) {
        stack.length = j;
        return;
      }
    }
  }
  for (let i = 0; i < ordered.length; i += 1) {
    const tok = ordered[i];
    if (tok.type === 'ident' && tok.value === 'await' && !isAfterDot(ordered, i)) {
      if (isIdentToken(ordered[i + 1], 'using')) continue;
      if (!topBlocked()) return true;
      continue;
    }
    if (tok.type !== 'punct') continue;
    if (tok.value === '{') {
      const outerBlocked = topBlocked();
      const scopeKind = tok.scopeKind;
      const blocked = scopeKind === 'function' || scopeKind === 'static' || scopeKind === 'class'
        ? true
        : outerBlocked;
      stack.push({ kind: 'brace', blocked, outerBlocked });
    } else if (tok.value === '}') {
      popTo('brace');
    } else if (tok.value === '[') {
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      const blocked = tok.computedKeyClass && top && top.kind === 'brace'
        ? top.outerBlocked
        : topBlocked();
      stack.push({ kind: 'bracket', blocked });
    } else if (tok.value === ']') {
      popTo('bracket');
    } else if (tok.value === '(') {
      stack.push({ kind: 'paren', blocked: topBlocked() });
    } else if (tok.value === ')') {
      popTo('paren');
    }
  }
  return false;
}

/**
 * Detect static import/export declarations, import.meta and dynamic import
 * syntax in module code (comments, strings, template literals and regex
 * literals are ignored; property names and `.import`/`.export` accesses do not
 * count). Kept for callers that only need a syntax probe.
 */
export function detectModuleImportsExports(source) {
  const { tokens: rawTokens } = tokenizeModuleSource(source);
  const tokens = rawTokens.slice().sort((a, b) => a.start - b.start);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'ident' || tok.value !== 'import' || tok.memberName === true || isAfterDot(tokens, i)) continue;
    if (isPunctToken(tokens[i - 1], '#')) continue;
    const next = tokens[i + 1];
    if (!next) continue;
    if (isPunctToken(next, '.')) {
      if (isIdentToken(tokens[i + 2], 'meta')) return { construct: 'import', detail: 'import declaration' };
      if (isIdentToken(tokens[i + 2], 'source')) return { construct: 'import', detail: 'dynamic import' };
      continue;
    }
    if (isPunctToken(next, '(')) return { construct: 'import', detail: 'dynamic import' };
    if (isStringToken(next) || isPunctToken(next, '*') || isPunctToken(next, '{') || isIdentToken(next)) {
      return { construct: 'import', detail: 'import declaration' };
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'ident' || tok.value !== 'export' || tok.memberName === true || isAfterDot(tokens, i)) continue;
    const next = tokens[i + 1];
    if (!next) continue;
    if (isPunctToken(next, '{') || isPunctToken(next, '*') || isIdentToken(next)) {
      return { construct: 'export', detail: 'export declaration' };
    }
  }
  return null;
}

function passthroughResult(source, moduleUrl) {
  return {
    code: source,
    passthrough: true,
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
    exportNames: [],
    staticExportNames: [],
    usesTopLevelAwait: false,
    usesSourceImport: false,
  };
}

/**
 * Transform an ES module source string into an evaluable classic-script
 * wrapper. Returns `{ code, passthrough, url, imports, dependencies,
 * localExports, namedReexports, namespaceReexports, starReexports,
 * exportSpecs, exportNames, usesTopLevelAwait }`; passthrough is true when
 * the source has no module syntax (nor top-level await) and `code` is the
 * original text unchanged. A module with only top-level await is wrapped
 * (as an async function) instead of passed through.
 *
 * @param {string} source
 * @param {{ url?: string, resolveSpecifier?: (specifier: string, importerUrl: string) => string, allowDynamicImport?: boolean }} [options]
 */
export function transformModuleSource(source, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawSource = source === null || source === undefined ? '' : String(source);
  const moduleUrl = typeof opts.url === 'string' && opts.url.length > 0 ? opts.url : defaultBaseHref();
  const resolveSpecifier = typeof opts.resolveSpecifier === 'function'
    ? opts.resolveSpecifier
    : (specifier, importerUrl) => resolveModuleSpecifier(specifier, importerUrl);
  const allowDynamicImport = opts.allowDynamicImport !== false;

  const { tokens, unterminatedTemplateLine } = tokenizeModuleSource(rawSource);
  if (unterminatedTemplateLine !== null) {
    throw createModuleError(
      MODULE_ERROR_CODES.SYNTAX,
      `Module syntax error in ${moduleUrl} at line ${unterminatedTemplateLine}: unterminated template literal`,
      { moduleUrl, line: unterminatedTemplateLine },
    );
  }
  const scan = scanModuleSyntax(tokens);
  if (scan.sourceImportRefs.length > 0) scan.sourceImportRefs.sort((a, b) => a.token.start - b.token.start);
  const orderedTokens = (scan.sourceImportRefs.length > 0 || scan.hasAwaitIdent)
    ? tokens.slice().sort((a, b) => a.start - b.start)
    : null;
  scanSourceImportCalls(orderedTokens, scan.sourceImportRefs, moduleUrl);
  const topLevelAwait = scan.hasAwaitIdent ? hasTopLevelAwait(orderedTokens, true) : false;
  if (!topLevelAwait && !scan.hasImportMeta && !scan.hasDynamicImport
    && !scan.hasSourceImport && !scan.hasStaticImport && !scan.hasExport) {
    return passthroughResult(rawSource, moduleUrl);
  }
  if ((scan.dynamicImports.length > 0 || scan.sourceImportRefs.length > 0) && !allowDynamicImport) {
    const candidates = scan.dynamicImports.map((tok) => ({ tok, label: 'dynamic import()' }))
      .concat(scan.sourceImportRefs.map((ref) => ({ tok: ref.token, label: 'dynamic import.source()' })))
      .sort((a, b) => a.tok.start - b.tok.start);
    const first = candidates[0];
    throw createModuleError(
      MODULE_ERROR_CODES.DYNAMIC_IMPORT,
      `Unsupported ${first.label} in module ${moduleUrl} at line ${first.tok.line}`,
      { moduleUrl, line: first.tok.line },
    );
  }

  const usedNames = new Set();
  if (rawSource.includes('__air')) {
    for (const tok of tokens) {
      if (tok.type === 'ident') usedNames.add(tok.value);
    }
  }
  function uniqueName(base) {
    let candidate = base;
    let suffix = 1;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(candidate);
    return candidate;
  }

  const winVar = uniqueName('__airWin');
  const runtimeVar = uniqueName('__airRuntime');
  const moduleVar = uniqueName('__airModule');
  const importsVar = uniqueName('__airImports');
  const importMetaVar = scan.hasImportMeta ? uniqueName('__airImportMeta') : null;
  const dynamicImportVar = scan.dynamicImports.length > 0 && allowDynamicImport
    ? uniqueName('__airDynamicImport')
    : null;
  const sourceImportVar = scan.sourceImportRefs.length > 0 && allowDynamicImport
    ? uniqueName('__airSourceImport')
    : null;
  let sourceImportsVar = null;
  const sourceImportPreBinds = [];
  let defaultVar = null;
  function ensureDefaultVar() {
    if (!defaultVar) defaultVar = uniqueName('__airDefault');
    return defaultVar;
  }

  const edits = [];
  if (rawSource.startsWith('#!')) {
    let hashbangEnd = 0;
    while (hashbangEnd < rawSource.length) {
      const c = rawSource.charCodeAt(hashbangEnd);
      if (c === 10 || c === 13) break;
      hashbangEnd += 1;
    }
    edits.push({ start: 0, end: hashbangEnd, text: '' });
  }
  const imports = [];
  const dependencies = [];
  const dependencyUrls = new Set();
  const importPreBinds = [];
  const refreshEntries = [];
  const boundLocals = new Set();
  const localExports = [];
  const namedReexports = [];
  const namespaceReexports = [];
  const starReexports = [];
  const exportSpecs = [];
  const exportedNameSet = new Set();
  const declaredLexical = new Set();
  const declaredVar = new Set();
  const declaredFunctions = new Set();
  const localExportRefs = [];
  const consumedTokens = scan.hasDeclParseWork ? new Array(tokens.length).fill(false) : [];
  let importCounter = 0;

  function markConsumed(start, end) {
    for (let q = start; q < end && q < consumedTokens.length; q += 1) consumedTokens[q] = true;
  }

  function isModuleBindingDeclared(name) {
    return boundLocals.has(name) || declaredLexical.has(name)
      || declaredVar.has(name) || declaredFunctions.has(name);
  }

  function registerDeclaration(name, kind, tok) {
    if (typeof name !== 'string' || name.length === 0) return;
    if (boundLocals.has(name)) {
      throw syntaxError(`duplicate declaration of "${name}" conflicts with an imported binding`, tok);
    }
    const hasLexical = declaredLexical.has(name);
    const hasVar = declaredVar.has(name);
    const hasFunction = declaredFunctions.has(name);
    if (kind === 'lexical') {
      if (hasLexical || hasVar || hasFunction) throw syntaxError(`duplicate declaration of "${name}"`, tok);
      declaredLexical.add(name);
      return;
    }
    if (kind === 'function') {
      if (hasLexical || hasVar || hasFunction) throw syntaxError(`duplicate declaration of "${name}"`, tok);
      declaredFunctions.add(name);
      return;
    }
    if (hasLexical || hasFunction) throw syntaxError(`duplicate declaration of "${name}"`, tok);
    declaredVar.add(name);
  }

  function syntaxError(message, tok) {
    const line = tok && typeof tok.line === 'number' ? tok.line : 1;
    return createModuleError(
      MODULE_ERROR_CODES.SYNTAX,
      `Module syntax error in ${moduleUrl} at line ${line}: ${message}`,
      { moduleUrl, line },
    );
  }

  function resolveSpecifierFor(specifier, line) {
    let resolved;
    try {
      resolved = resolveSpecifier(specifier, moduleUrl);
    } catch (err) {
      if (isAirModuleError(err)) throw err;
      throw createModuleError(
        MODULE_ERROR_CODES.RESOLVE,
        `Module specifier "${specifier}" imported by ${moduleUrl} could not be resolved: ${errorText(err)}`,
        { specifier, importerUrl: moduleUrl, moduleUrl, line, cause: err },
      );
    }
    if (typeof resolved !== 'string' || resolved.length === 0) {
      throw createModuleError(
        MODULE_ERROR_CODES.RESOLVE,
        `Module specifier "${specifier}" imported by ${moduleUrl} could not be resolved`,
        { specifier, importerUrl: moduleUrl, moduleUrl, line },
      );
    }
    return resolved;
  }

  function addDependency(specifier, url, attributeType, phase) {
    const typeKey = phase === 'source' ? 'source' : (attributeType || 'javascript');
    const key = `${url}\n${typeKey}`;
    if (!dependencyUrls.has(key)) {
      dependencyUrls.add(key);
      const dep = { specifier, url };
      if (attributeType) dep.attributeType = attributeType;
      if (phase === 'source') dep.phase = 'source';
      dependencies.push(dep);
    }
  }

  function jsonAttributeTypeFor(url, attributeType) {
    if (attributeType) return attributeType;
    const pathname = String(url).split(/[?#]/, 1)[0];
    return pathname.toLowerCase().endsWith('.json') ? 'json' : null;
  }

  function addExportName(name, tok) {
    if (exportedNameSet.has(name)) throw syntaxError(`duplicate export name "${name}"`, tok);
    exportedNameSet.add(name);
  }

  function generateImportBindings(url, bindings) {
    if (!bindings || bindings.length === 0) return;
    importCounter += 1;
    const nsVar = uniqueName(`__airImport_${importCounter}`);
    importPreBinds.push(`var ${nsVar} = ${importsVar}[${JSON.stringify(url)}];`);
    for (const binding of bindings) {
      if (boundLocals.has(binding.local)) throw syntaxError(`duplicate import binding "${binding.local}"`);
      boundLocals.add(binding.local);
      if (binding.imported === '*') {
        importPreBinds.push(`const ${binding.local} = ${nsVar};`);
      } else {
        importPreBinds.push(`let ${binding.local} = ${nsVar}[${JSON.stringify(binding.imported)}];`);
        refreshEntries.push({ local: binding.local, nsVar, imported: binding.imported });
      }
    }
  }

  function parseImportClause(start, bindings) {
    let k = start;
    if (isPunctToken(tokens[k], '*')) {
      k += 1;
      if (!isIdentToken(tokens[k], 'as')) throw syntaxError('expected "as" after "*" in namespace import', tokens[k]);
      const localTok = tokens[k + 1];
      if (!isIdentToken(localTok)) throw syntaxError('expected namespace import binding name', localTok);
      bindings.push({ imported: '*', local: localTok.value });
      return k + 2;
    }
    if (isPunctToken(tokens[k], '{')) {
      k += 1;
      let first = true;
      while (k < tokens.length) {
        if (isPunctToken(tokens[k], '}')) return k + 1;
        if (!first) {
          if (!isPunctToken(tokens[k], ',')) throw syntaxError('expected "," between import specifiers', tokens[k]);
          k += 1;
          if (isPunctToken(tokens[k], '}')) return k + 1;
        }
        first = false;
        const nameTok = tokens[k];
        if (!isIdentToken(nameTok) && !isStringToken(nameTok)) throw syntaxError('expected import specifier name', nameTok);
        k += 1;
        if (isIdentToken(tokens[k], 'as')) {
          k += 1;
          const localTok = tokens[k];
          if (!isIdentToken(localTok)) throw syntaxError('expected local binding name after "as"', localTok);
          bindings.push({ imported: nameTok.value, local: localTok.value });
          k += 1;
        } else {
          if (!isIdentToken(nameTok)) throw syntaxError('imported string names require "as"', nameTok);
          bindings.push({ imported: nameTok.value, local: nameTok.value });
        }
      }
      throw syntaxError('unterminated import specifier list', tokens[k - 1]);
    }
    throw syntaxError('expected namespace or named import clause', tokens[k]);
  }

  function parseImportAttributes(k) {
    const attrTok = tokens[k];
    if (!attrTok || !isIdentToken(attrTok)
      || (attrTok.value !== 'with' && attrTok.value !== 'assert')
      || !isPunctToken(tokens[k + 1], '{')) {
      return { attributeType: null, next: k, hasClause: false };
    }
    let q = k + 2;
    const seen = new Set();
    let attributeType = null;
    let first = true;
    while (q < tokens.length) {
      if (isPunctToken(tokens[q], '}')) {
        q += 1;
        break;
      }
      if (!first) {
        if (!isPunctToken(tokens[q], ',')) throw syntaxError('expected "," between import attributes', tokens[q]);
        q += 1;
        if (isPunctToken(tokens[q], '}')) {
          q += 1;
          break;
        }
      }
      first = false;
      const keyTok = tokens[q];
      if (!isIdentToken(keyTok) && !isStringToken(keyTok)) throw syntaxError('expected import attribute name', keyTok);
      q += 1;
      if (!isPunctToken(tokens[q], ':')) throw syntaxError('expected ":" in import attributes', tokens[q]);
      q += 1;
      const valueTok = tokens[q];
      if (!isStringToken(valueTok)) throw syntaxError('expected import attribute value string', valueTok);
      q += 1;
      if (seen.has(keyTok.value)) throw syntaxError(`duplicate import attribute "${keyTok.value}"`, keyTok);
      seen.add(keyTok.value);
      if (keyTok.value !== 'type' || valueTok.value !== 'json') {
        throw syntaxError('import attributes are not supported', keyTok);
      }
      attributeType = 'json';
    }
    const dupTok = tokens[q];
    if (dupTok && isIdentToken(dupTok)
      && (dupTok.value === 'with' || dupTok.value === 'assert')
      && isPunctToken(tokens[q + 1], '{')) {
      throw syntaxError('duplicate import attribute clause', dupTok);
    }
    return { attributeType, next: q, hasClause: true };
  }

  function parseImportDeclaration(importIndex) {
    const importTok = tokens[importIndex];
    let k = importIndex + 1;
    const bindings = [];
    let specifier = null;
    let specTok = null;
    let phase = 'evaluation';
    const next = tokens[k];
    if (!next) throw syntaxError('unexpected end of module after import', importTok);
    if (isStringToken(next)) {
      specifier = next.value;
      specTok = next;
      k += 1;
    } else if (isIdentToken(next, 'source') && isIdentToken(tokens[k + 1])
      && (tokens[k + 1].value !== 'from' || isIdentToken(tokens[k + 2], 'from'))
      && next.templateId === importTok.templateId) {
      const localTok = tokens[k + 1];
      if (RESERVED_IMPORT_SOURCE_LOCALS.has(localTok.value)) {
        throw syntaxError(`unexpected reserved word "${localTok.value}" as source import binding`, localTok);
      }
      bindings.push({ imported: 'source', local: localTok.value });
      phase = 'source';
      k += 2;
      if (!isIdentToken(tokens[k], 'from')) throw syntaxError('expected "from" in source import declaration', tokens[k] || importTok);
      k += 1;
      const spec = tokens[k];
      if (!isStringToken(spec)) throw syntaxError('expected module specifier string after "from"', spec || importTok);
      specifier = spec.value;
      specTok = spec;
      k += 1;
    } else if (isIdentToken(next)) {
      bindings.push({ imported: 'default', local: next.value });
      k += 1;
      if (isPunctToken(tokens[k], ',')) {
        k += 1;
        k = parseImportClause(k, bindings);
      }
      if (!isIdentToken(tokens[k], 'from')) throw syntaxError('expected "from" in import declaration', tokens[k] || importTok);
      k += 1;
      const spec = tokens[k];
      if (!isStringToken(spec)) throw syntaxError('expected module specifier string after "from"', spec || importTok);
      specifier = spec.value;
      specTok = spec;
      k += 1;
    } else if (isPunctToken(next, '*') || isPunctToken(next, '{')) {
      k = parseImportClause(k, bindings);
      if (!isIdentToken(tokens[k], 'from')) throw syntaxError('expected "from" in import declaration', tokens[k] || importTok);
      k += 1;
      const spec = tokens[k];
      if (!isStringToken(spec)) throw syntaxError('expected module specifier string after "from"', spec || importTok);
      specifier = spec.value;
      specTok = spec;
      k += 1;
    } else {
      throw syntaxError('unsupported import declaration form', next);
    }
    const attrs = parseImportAttributes(k);
    if (phase === 'source' && attrs.hasClause) {
      throw syntaxError('import attributes are not supported on static source imports', tokens[k]);
    }
    if (phase === 'source' && tokens[k] && isPunctToken(tokens[k], ',')) {
      throw syntaxError('source imports support only a single default-style binding', tokens[k]);
    }
    k = attrs.next;
    let endTok = tokens[k - 1] || specTok;
    if (isPunctToken(tokens[k], ';') && tokens[k].templateId === importTok.templateId) {
      endTok = tokens[k];
      k += 1;
    }
    const url = resolveSpecifierFor(specifier, specTok.line);
    const attributeType = phase === 'source' ? null : jsonAttributeTypeFor(url, attrs.attributeType);
    addDependency(specifier, url, attributeType, phase);
    const importRecord = {
      specifier,
      url,
      bindings: bindings.map((b) => ({ imported: b.imported, local: b.local })),
    };
    if (attributeType) importRecord.attributeType = attributeType;
    if (phase === 'source') importRecord.phase = 'source';
    imports.push(importRecord);
    if (phase === 'source') {
      if (!sourceImportsVar) sourceImportsVar = uniqueName('__airSourceImports');
      for (const binding of bindings) {
        if (boundLocals.has(binding.local)) throw syntaxError(`duplicate import binding "${binding.local}"`, importTok);
        boundLocals.add(binding.local);
        sourceImportPreBinds.push(`const ${binding.local} = ${sourceImportsVar}[${JSON.stringify(url)}];`);
      }
    } else {
      generateImportBindings(url, bindings);
    }
    edits.push({ start: importTok.start, end: endTok.end, text: '' });
    markConsumed(importIndex, k);
    return k;
  }

  function skipBalanced(index, open, close) {
    let k = index;
    let depth = 0;
    while (k < tokens.length) {
      const tok = tokens[k];
      if (tok.templateId === 0 && tok.type === 'punct') {
        if (tok.value === open) depth += 1;
        else if (tok.value === close) {
          depth -= 1;
          if (depth === 0) return k + 1;
        }
      }
      k += 1;
    }
    return k;
  }

  function skipPatternExpression(start, stopValues) {
    let k = start;
    let depth = 0;
    while (k < tokens.length) {
      const tok = tokens[k];
      if (tok.templateId === 0 && tok.type === 'punct') {
        if (tok.value === '(' || tok.value === '[' || tok.value === '{') depth += 1;
        else if (tok.value === ')' || tok.value === ']' || tok.value === '}') {
          if (depth === 0) return k;
          depth -= 1;
        } else if (depth === 0 && stopValues.indexOf(tok.value) >= 0) {
          return k;
        }
      }
      k += 1;
    }
    return k;
  }

  function parseBindingPattern(start, names) {
    let k = start;
    const tok = tokens[k];
    if (!tok) throw syntaxError('unexpected end of module in binding pattern', tokens[tokens.length - 1]);
    if (tok.type === 'ident') {
      names.push(tok.value);
      return k + 1;
    }
    if (isPunctToken(tok, '{')) return parseObjectPattern(k, names);
    if (isPunctToken(tok, '[')) return parseArrayPattern(k, names);
    throw syntaxError('unsupported binding pattern', tok);
  }

  function parseObjectPattern(start, names) {
    let k = start + 1;
    while (k < tokens.length) {
      const tok = tokens[k];
      if (isPunctToken(tok, '}')) return k + 1;
      if (isPunctToken(tok, ',')) { k += 1; continue; }
      if (isPunctToken(tok, '...')) {
        k = parseBindingPattern(k + 1, names);
      } else if (isPunctToken(tok, '[')) {
        k = skipBalanced(k, '[', ']');
        if (!isPunctToken(tokens[k], ':')) throw syntaxError('computed binding property requires ":"', tokens[k]);
        k = parseBindingPattern(k + 1, names);
        if (isPunctToken(tokens[k], '=')) k = skipPatternExpression(k + 1, [',', '}']);
      } else if (isIdentToken(tok) || isStringToken(tok) || (tok && tok.type === 'number')) {
        k += 1;
        if (isPunctToken(tokens[k], ':')) {
          k = parseBindingPattern(k + 1, names);
          if (isPunctToken(tokens[k], '=')) k = skipPatternExpression(k + 1, [',', '}']);
        } else {
          if (!isIdentToken(tok)) throw syntaxError('expected ":" after binding property key', tokens[k]);
          names.push(tok.value);
          if (isPunctToken(tokens[k], '=')) k = skipPatternExpression(k + 1, [',', '}']);
        }
      } else {
        throw syntaxError('unsupported object binding pattern', tok);
      }
      if (isPunctToken(tokens[k], ',')) { k += 1; continue; }
      if (isPunctToken(tokens[k], '}')) return k + 1;
      throw syntaxError('expected "," or "}" in object binding pattern', tokens[k]);
    }
    throw syntaxError('unterminated object binding pattern', tokens[k - 1]);
  }

  function parseArrayPattern(start, names) {
    let k = start + 1;
    while (k < tokens.length) {
      const tok = tokens[k];
      if (isPunctToken(tok, ']')) return k + 1;
      if (isPunctToken(tok, ',')) { k += 1; continue; }
      if (isPunctToken(tok, '...')) {
        k = parseBindingPattern(k + 1, names);
      } else {
        k = parseBindingPattern(k, names);
        if (isPunctToken(tokens[k], '=')) k = skipPatternExpression(k + 1, [',', ']']);
      }
      if (isPunctToken(tokens[k], ',')) { k += 1; continue; }
      if (isPunctToken(tokens[k], ']')) return k + 1;
      throw syntaxError('expected "," or "]" in array binding pattern', tokens[k]);
    }
    throw syntaxError('unterminated array binding pattern', tokens[k - 1]);
  }

  function canContinueAfter(prevTok) {
    if (!prevTok) return false;
    if (prevTok.type === 'punct') return CONTINUATION_PRECEDER_PUNCT.has(prevTok.value);
    if (prevTok.type === 'ident') return CONTINUATION_PRECEDER_KEYWORDS.has(prevTok.value);
    return false;
  }

  function startsNewStatement(tok, prevTok, baseDepth) {
    if (!tok || !tok.lineBreakBefore || tok.templateId !== 0 || tok.depth !== baseDepth) return false;
    if (tok.type === 'ident') {
      if (tok.value === 'export' || tok.value === 'import') return true;
      if (tok.value === 'in' || tok.value === 'instanceof' || tok.value === 'of' || tok.value === 'as') return false;
      return !canContinueAfter(prevTok);
    }
    if (tok.type === 'string' || tok.type === 'number') return !canContinueAfter(prevTok);
    if (tok.type === 'punct') {
      if (tok.value === ';' || tok.value === ',') return false;
      if (tok.value === '(' || tok.value === '[' || tok.value === '.' || tok.value === '?.') return false;
      if (tok.value === '{') return !canContinueAfter(prevTok);
      if (CONTINUATION_PRECEDER_PUNCT.has(tok.value)) return false;
      return !canContinueAfter(prevTok);
    }
    return false;
  }

  function skipInitializer(start, baseDepth) {
    let k = start;
    while (k < tokens.length) {
      const tok = tokens[k];
      if (tok.templateId === 0 && tok.type === 'punct') {
        if (tok.depth === baseDepth && (tok.value === ',' || tok.value === ';')) return k;
        if (tok.depth === baseDepth && tok.value === '}') return k;
      }
      if (k > start && startsNewStatement(tok, tokens[k - 1], baseDepth)) return k;
      k += 1;
    }
    return k;
  }

  function declarationEndIndex(startIdx) {
    const baseDepth = tokens[startIdx] ? tokens[startIdx].depth : 0;
    let j = startIdx + 1;
    while (j < tokens.length) {
      const tk = tokens[j];
      if (tk.templateId === 0 && tk.type === 'punct') {
        if (tk.value === '(') { j = skipBalanced(j, '(', ')'); continue; }
        if (tk.value === '[') { j = skipBalanced(j, '[', ']'); continue; }
        if (tk.value === '{' && tk.depth === baseDepth) return skipBalanced(j, '{', '}');
        if (tk.value === ';' && tk.depth === baseDepth) return j + 1;
      }
      j += 1;
    }
    return tokens.length;
  }

  function parseExportDeclaration(exportIndex) {
    const exportTok = tokens[exportIndex];
    let k = exportIndex + 1;
    const t = tokens[k];
    if (!t) throw syntaxError('unexpected end of module after export', exportTok);

    if (isIdentToken(t, 'default')) {
      const defaultTok = t;
      k += 1;
      const afterDefault = tokens[k];
      if (!afterDefault) throw syntaxError('unexpected end of module after export default', defaultTok);
      if (isPunctToken(afterDefault, ';') || isPunctToken(afterDefault, '}')) {
        throw syntaxError('export default requires a declaration or expression', afterDefault);
      }
      let fnIdx = -1;
      if (isIdentToken(afterDefault, 'function')) fnIdx = k;
      else if (isIdentToken(afterDefault, 'async') && isIdentToken(tokens[k + 1], 'function')
        && !tokens[k + 1].lineBreakBefore) fnIdx = k + 1;
      if (fnIdx >= 0) {
        let m = fnIdx + 1;
        if (isPunctToken(tokens[m], '*')) m += 1;
        const nameTok = tokens[m];
        const endIndex = declarationEndIndex(fnIdx);
        if (isIdentToken(nameTok)) {
          addExportName('default', defaultTok);
          registerDeclaration(nameTok.value, 'function', nameTok);
          localExports.push({ exported: 'default', local: nameTok.value });
          exportSpecs.push({ kind: 'local', exported: 'default' });
          edits.push({ start: exportTok.start, end: defaultTok.end, text: '' });
          markConsumed(exportIndex, endIndex);
          return endIndex;
        }
        const parenTok = tokens[m];
        if (!isPunctToken(parenTok, '(')) throw syntaxError('expected "(" in default function declaration', parenTok || defaultTok);
        const nameInsertPos = isPunctToken(tokens[fnIdx + 1], '*') ? tokens[fnIdx + 1].end : tokens[fnIdx].end;
        const defVar = ensureDefaultVar();
        addExportName('default', defaultTok);
        localExports.push({ exported: 'default', local: defVar });
        exportSpecs.push({ kind: 'local', exported: 'default' });
        edits.push({ start: exportTok.start, end: defaultTok.end, text: '' });
        edits.push({ start: nameInsertPos, end: nameInsertPos, text: ` ${defVar}` });
        markConsumed(exportIndex, endIndex);
        return endIndex;
      }
      if (isIdentToken(afterDefault, 'class')) {
        const classTok = tokens[k];
        const nameTok = tokens[k + 1];
        const endIndex = declarationEndIndex(k);
        if (isIdentToken(nameTok) && nameTok.value !== 'extends') {
          addExportName('default', defaultTok);
          registerDeclaration(nameTok.value, 'lexical', nameTok);
          localExports.push({ exported: 'default', local: nameTok.value });
          exportSpecs.push({ kind: 'local', exported: 'default' });
          edits.push({ start: exportTok.start, end: defaultTok.end, text: '' });
          markConsumed(exportIndex, endIndex);
          return endIndex;
        }
        const defVar = ensureDefaultVar();
        addExportName('default', defaultTok);
        localExports.push({ exported: 'default', local: defVar });
        exportSpecs.push({ kind: 'local', exported: 'default' });
        edits.push({ start: exportTok.start, end: defaultTok.end, text: '' });
        edits.push({ start: classTok.end, end: classTok.end, text: ` ${defVar}` });
        markConsumed(exportIndex, endIndex);
        return endIndex;
      }
      const defVar = ensureDefaultVar();
      addExportName('default', defaultTok);
      localExports.push({ exported: 'default', local: defVar });
      exportSpecs.push({ kind: 'local', exported: 'default' });
      edits.push({ start: exportTok.start, end: defaultTok.end, text: `const ${defVar} =` });
      return k;
    }

    const isAsyncFn = isIdentToken(t, 'async') && isIdentToken(tokens[k + 1], 'function')
      && !tokens[k + 1].lineBreakBefore;
    if (isIdentToken(t, 'class') || isIdentToken(t, 'function') || isAsyncFn) {
      const kwIdx = isAsyncFn ? k + 1 : k;
      let nameIdx = kwIdx + 1;
      if (isIdentToken(tokens[kwIdx], 'function') && isPunctToken(tokens[nameIdx], '*')) nameIdx += 1;
      const nameTok = tokens[nameIdx];
      if (!isIdentToken(nameTok)) throw syntaxError('exported declaration requires a name', nameTok || t);
      const name = nameTok.value;
      addExportName(name, nameTok);
      registerDeclaration(name, isIdentToken(t, 'class') ? 'lexical' : 'function', nameTok);
      localExports.push({ exported: name, local: name });
      exportSpecs.push({ kind: 'local', exported: name });
      edits.push({ start: exportTok.start, end: exportTok.end, text: '' });
      const endIndex = declarationEndIndex(k);
      markConsumed(exportIndex, endIndex);
      return endIndex;
    }

    if (isIdentToken(t, 'const') || isIdentToken(t, 'let') || isIdentToken(t, 'var')) {
      const baseDepth = t.depth;
      const declKind = t.value === 'var' ? 'var' : 'lexical';
      let m = k + 1;
      while (true) {
        const startTok = tokens[m];
        if (!startTok) throw syntaxError('unexpected end of module in exported declaration', t);
        const names = [];
        m = parseBindingPattern(m, names);
        if (names.length === 0) throw syntaxError('exported declaration has no bindings', startTok);
        for (const name of names) {
          addExportName(name, startTok);
          registerDeclaration(name, declKind, startTok);
          localExports.push({ exported: name, local: name });
          exportSpecs.push({ kind: 'local', exported: name });
        }
        if (isPunctToken(tokens[m], '=')) {
          m += 1;
          m = skipInitializer(m, baseDepth);
        }
        if (isPunctToken(tokens[m], ',')) { m += 1; continue; }
        if (isPunctToken(tokens[m], ';')) { m += 1; break; }
        if (m >= tokens.length) break;
        if (startsNewStatement(tokens[m], tokens[m - 1], baseDepth)) break;
        throw syntaxError('unexpected token in exported declaration', tokens[m]);
      }
      edits.push({ start: exportTok.start, end: exportTok.end, text: '' });
      markConsumed(exportIndex, m);
      return m;
    }

    if (isPunctToken(t, '{')) {
      let kk = k + 1;
      const entries = [];
      let first = true;
      let closed = false;
      while (kk < tokens.length) {
        if (isPunctToken(tokens[kk], '}')) { kk += 1; closed = true; break; }
        if (!first) {
          if (!isPunctToken(tokens[kk], ',')) throw syntaxError('expected "," in export clause', tokens[kk]);
          kk += 1;
          if (isPunctToken(tokens[kk], '}')) { kk += 1; closed = true; break; }
        }
        first = false;
        const firstTok = tokens[kk];
        if (!isIdentToken(firstTok) && !isStringToken(firstTok)) throw syntaxError('expected export name', firstTok);
        kk += 1;
        let exportedName = firstTok.value;
        let exportedTok = firstTok;
        if (isIdentToken(tokens[kk], 'as')) {
          kk += 1;
          const aliasTok = tokens[kk];
          if (!isIdentToken(aliasTok) && !isStringToken(aliasTok)) throw syntaxError('expected export alias name', aliasTok);
          exportedName = aliasTok.value;
          exportedTok = aliasTok;
          kk += 1;
        }
        entries.push({
          localName: firstTok.value,
          localTok: firstTok,
          localIsString: firstTok.type === 'string',
          exportedName,
          exportedTok,
        });
      }
      if (!closed) throw syntaxError('unterminated export clause', tokens[kk - 1]);
      if (isIdentToken(tokens[kk], 'from')) {
        kk += 1;
        const specTok = tokens[kk];
        if (!isStringToken(specTok)) throw syntaxError('expected module specifier after "from"', specTok);
        kk += 1;
        const specifier = specTok.value;
        const attrs = parseImportAttributes(kk);
        kk = attrs.next;
        let endTok = tokens[kk - 1] || specTok;
        if (isPunctToken(tokens[kk], ';')) { endTok = tokens[kk]; kk += 1; }
        const url = resolveSpecifierFor(specifier, specTok.line);
        const attributeType = jsonAttributeTypeFor(url, attrs.attributeType);
        addDependency(specifier, url, attributeType);
        for (const entry of entries) {
          addExportName(entry.exportedName, entry.exportedTok);
          const namedReexport = {
            specifier, url, imported: entry.localName, exported: entry.exportedName,
          };
          if (attributeType) namedReexport.attributeType = attributeType;
          namedReexports.push(namedReexport);
          exportSpecs.push({
            kind: 'named', exported: entry.exportedName, imported: entry.localName, url,
          });
        }
        edits.push({ start: exportTok.start, end: endTok.end, text: '' });
        markConsumed(exportIndex, kk);
        return kk;
      }
      let endTok = tokens[kk - 1];
      if (isPunctToken(tokens[kk], ';')) { endTok = tokens[kk]; kk += 1; }
      for (const entry of entries) {
        if (entry.localIsString) throw syntaxError('local export name must be an identifier', entry.exportedTok);
        addExportName(entry.exportedName, entry.exportedTok);
        localExports.push({ exported: entry.exportedName, local: entry.localName });
        exportSpecs.push({ kind: 'local', exported: entry.exportedName });
        localExportRefs.push({ localName: entry.localName, tok: entry.localTok });
      }
      edits.push({ start: exportTok.start, end: endTok.end, text: '' });
      markConsumed(exportIndex, kk);
      return kk;
    }

    if (isPunctToken(t, '*')) {
      let kk = k + 1;
      let namespaceName = null;
      let namespaceTok = null;
      if (isIdentToken(tokens[kk], 'as')) {
        kk += 1;
        const aliasTok = tokens[kk];
        if (!isIdentToken(aliasTok) && !isStringToken(aliasTok)) throw syntaxError('expected export namespace name after "as"', aliasTok);
        namespaceName = aliasTok.value;
        namespaceTok = aliasTok;
        kk += 1;
      }
      if (!isIdentToken(tokens[kk], 'from')) throw syntaxError('expected "from" in export * declaration', tokens[kk]);
      kk += 1;
      const specTok = tokens[kk];
      if (!isStringToken(specTok)) throw syntaxError('expected module specifier after "from"', specTok);
      kk += 1;
      const specifier = specTok.value;
      const attrs = parseImportAttributes(kk);
      kk = attrs.next;
      let endTok = tokens[kk - 1] || specTok;
      if (isPunctToken(tokens[kk], ';')) { endTok = tokens[kk]; kk += 1; }
      const url = resolveSpecifierFor(specifier, specTok.line);
      const attributeType = jsonAttributeTypeFor(url, attrs.attributeType);
      addDependency(specifier, url, attributeType);
      if (namespaceName !== null) {
        addExportName(namespaceName, namespaceTok);
        const namespaceReexport = { specifier, url, exported: namespaceName };
        if (attributeType) namespaceReexport.attributeType = attributeType;
        namespaceReexports.push(namespaceReexport);
        exportSpecs.push({ kind: 'namespace', exported: namespaceName, url });
      } else {
        const starReexport = { specifier, url };
        if (attributeType) starReexport.attributeType = attributeType;
        starReexports.push(starReexport);
      }
      edits.push({ start: exportTok.start, end: endTok.end, text: '' });
      markConsumed(exportIndex, kk);
      return kk;
    }

    throw syntaxError('unsupported export declaration', t);
  }

  for (const range of scan.importMetaRanges) {
    edits.push({ start: range.start, end: range.end, text: importMetaVar });
  }
  if (dynamicImportVar) {
    for (const tok of scan.dynamicImports) {
      edits.push({ start: tok.start, end: tok.end, text: dynamicImportVar });
    }
  }
  if (sourceImportVar) {
    for (const ref of scan.sourceImportRefs) {
      if (typeof ref.end === 'number') {
        edits.push({ start: ref.token.start, end: ref.end, text: sourceImportVar });
      }
    }
  }

  if (scan.hasDeclParseWork) {
    let parseIndex = 0;
    while (parseIndex < tokens.length) {
      const tok = tokens[parseIndex];
      if (tok.type !== 'ident' || !isDeclarationToken(tok)) { parseIndex += 1; continue; }
      if (isAfterDot(tokens, parseIndex)) { parseIndex += 1; continue; }
      if (tok.value === 'import') {
        const next = tokens[parseIndex + 1];
        if (!next) { parseIndex += 1; continue; }
        if (isPunctToken(next, '.')) {
          parseIndex += isIdentToken(tokens[parseIndex + 2], 'meta') ? 3 : 1;
          continue;
        }
        if (isPunctToken(next, '(')) { parseIndex += 1; continue; }
        if (isStringToken(next) || isPunctToken(next, '*') || isPunctToken(next, '{') || isIdentToken(next)) {
          parseIndex = parseImportDeclaration(parseIndex);
          continue;
        }
        throw syntaxError('unsupported import declaration form', next);
      }
      if (tok.value === 'export') {
        parseIndex = parseExportDeclaration(parseIndex);
        continue;
      }
      parseIndex += 1;
    }
  }

  function isTopLevelDeclarationPosition(index) {
    const tok = tokens[index];
    const prevTok = tokens[index - 1];
    if (!prevTok) return true;
    if (prevTok.type === 'punct') {
      if (prevTok.value === ';' || prevTok.value === '}' || prevTok.value === '{' || prevTok.value === ')') return true;
      if (prevTok.value === ']') return !!tok.lineBreakBefore;
      return false;
    }
    if (prevTok.type === 'ident') {
      if (prevTok.value === 'else' || prevTok.value === 'do') return true;
      if (prevTok.value === 'extends') return false;
      return !!tok.lineBreakBefore && !CONTINUATION_PRECEDER_KEYWORDS.has(prevTok.value);
    }
    if (prevTok.type === 'number' || prevTok.type === 'string' || prevTok.type === 'template' || prevTok.type === 'regex') {
      return !!tok.lineBreakBefore;
    }
    return false;
  }

  // Collect module-scope binding names from non-exported declarations so
  // `export { name }` references and duplicate import/local declarations are
  // validated statically. `var` is hoisted to module scope from blocks, loops,
  // switch clauses and try/catch/finally blocks, but not from class bodies,
  // static blocks or function bodies; `let`/`const`/`class`/`function` are
  // module-scoped only at the top level. Each brace frame records whether it is
  // inside a var-scope (function/arrow/method/class/static body), so nested
  // plain blocks inherit the enclosing function scope without perturbing it.
  const scopeStack = [];
  function inVarScope() {
    return scopeStack.length > 0 && scopeStack[scopeStack.length - 1] === true;
  }
  function collectDeclaredNames(startIdx) {
    const tok = tokens[startIdx];
    const baseDepth = tok.depth;
    const declared = [];
    let m = startIdx + 1;
    try {
      while (m < tokens.length) {
        const startTok = tokens[m];
        if (!startTok) break;
        const names = [];
        m = parseBindingPattern(m, names);
        for (const name of names) declared.push({ name, tok: startTok });
        if (isPunctToken(tokens[m], '=')) {
          m += 1;
          m = skipInitializer(m, baseDepth);
        }
        if (isPunctToken(tokens[m], ',')) { m += 1; continue; }
        break;
      }
    } catch (err) {
      if (isAirModuleError(err) && err.code === MODULE_ERROR_CODES.SYNTAX) {
        // Binding collection is best-effort for shapes the lightweight pattern
        // parser does not understand; the evaluator still checks real syntax.
        declared.length = 0;
      } else {
        throw err;
      }
    }
    return declared;
  }

  if (scan.hasDeclParseWork || scan.declKeywordCount > 0) {
    let closeBrace = null;
    if (scan.declKeywordCount > 0) {
      closeBrace = new Int32Array(tokens.length).fill(-1);
      const braceStack = [];
      for (let q = 0; q < tokens.length; q += 1) {
        const qt = tokens[q];
        if (qt.type !== 'punct' || qt.templateId !== 0) continue;
        if (qt.value === '{') braceStack.push(q);
        else if (qt.value === '}' && braceStack.length > 0) closeBrace[braceStack.pop()] = q;
      }
    }
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.type === 'punct' && tok.templateId === 0) {
        if (tok.value === '{') {
          if (tok.varScope === true && closeBrace !== null && closeBrace[i] >= 0) {
            i = closeBrace[i];
            continue;
          }
          scopeStack.push(tok.varScope === true || inVarScope());
          continue;
        }
        if (tok.value === '}') {
          if (scopeStack.length > 0) scopeStack.pop();
          continue;
        }
      }
      if (consumedTokens[i]) continue;
      if (tok.type !== 'ident' || tok.templateId !== 0) continue;
      if (isAfterDot(tokens, i)) continue;
      const value = tok.value;
      if (value === 'var') {
        if (inVarScope()) continue;
        const declared = collectDeclaredNames(i);
        for (const item of declared) registerDeclaration(item.name, 'var', item.tok);
        continue;
      }
      if (tok.depth !== 0 || inVarScope()) continue;
      if (!isTopLevelDeclarationPosition(i)) continue;
      if (value === 'let' || value === 'const') {
        const declared = collectDeclaredNames(i);
        for (const item of declared) registerDeclaration(item.name, 'lexical', item.tok);
        continue;
      }
      if (value === 'class' || value === 'function'
        || (value === 'async' && isIdentToken(tokens[i + 1], 'function') && !tokens[i + 1].lineBreakBefore)) {
        const kwIdx = value === 'async' ? i + 1 : i;
        let nameIdx = kwIdx + 1;
        if (isPunctToken(tokens[nameIdx], '*')) nameIdx += 1;
        const nameTok = tokens[nameIdx];
        if (isIdentToken(nameTok)) {
          registerDeclaration(nameTok.value, value === 'class' ? 'lexical' : 'function', nameTok);
        }
      }
    }

    for (const ref of localExportRefs) {
      if (isModuleBindingDeclared(ref.localName)) continue;
      throw syntaxError(`Export '${ref.localName}' is not defined in module`, ref.tok);
    }
  }

  edits.sort((a, b) => (a.start - b.start) || (a.end - b.end));
  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    out += rawSource.slice(cursor, edit.start);
    out += edit.text;
    cursor = edit.end;
  }
  out += rawSource.slice(cursor);

  const prologue = [];
  prologue.push(topLevelAwait ? `(async function (${winVar}) {` : `(function (${winVar}) {`);
  prologue.push('"use strict";');
  prologue.push(`var ${runtimeVar} = ${winVar} && ${winVar}[${JSON.stringify(MODULE_RUNTIME_KEY)}];`);
  prologue.push(`var ${moduleVar} = ${runtimeVar} && ${runtimeVar}.active;`);
  prologue.push(`if (!${moduleVar}) { throw new Error("AirWebHost module runtime is unavailable"); }`);
  prologue.push(`var ${importsVar} = ${moduleVar}.imports;`);
  if (sourceImportsVar) {
    prologue.push(`var ${sourceImportsVar} = ${moduleVar}.sourceImports || {};`);
  }
  if (sourceImportVar) {
    prologue.push(`var ${sourceImportVar} = function (specifier) {`);
    prologue.push(`  var loader = ${moduleVar}.sourceImport;`);
    prologue.push('  if (typeof loader !== "function") {');
    prologue.push('    return Promise.reject(new Error("AirWebHost source import is unavailable"));');
    prologue.push('  }');
    prologue.push(`  return loader(specifier, ${JSON.stringify(moduleUrl)});`);
    prologue.push('};');
  }
  if (dynamicImportVar) {
    prologue.push(`var ${dynamicImportVar} = function (specifier, options) {`);
    prologue.push(`  var loader = ${moduleVar}.dynamicImport;`);
    prologue.push('  if (typeof loader !== "function") {');
    prologue.push(`    return Promise.reject(new Error("AirWebHost dynamic import is unavailable"));`);
    prologue.push('  }');
    prologue.push(`  return loader(specifier, ${JSON.stringify(moduleUrl)}, options);`);
    prologue.push('};');
  }
  if (importMetaVar) {
    prologue.push(`var ${importMetaVar} = Object.freeze({`);
    prologue.push(`  url: ${JSON.stringify(moduleUrl)},`);
    prologue.push('  resolve: function (specifier) {');
    prologue.push(`    var resolver = ${moduleVar}.resolveMeta;`);
    prologue.push('    if (typeof resolver !== "function") throw new Error("AirWebHost import.meta.resolve is unavailable");');
    prologue.push(`    return resolver(specifier, ${JSON.stringify(moduleUrl)});`);
    prologue.push('  },');
    prologue.push('});');
  }
  for (const line of importPreBinds) prologue.push(line);
  for (const line of sourceImportPreBinds) prologue.push(line);
  if (refreshEntries.length > 0) {
    // Assign the refresh function in the prologue (not only the epilogue)
    // so imported snapshots can be refreshed while this module is
    // suspended at a top-level await: the epilogue has not run yet at
    // that point, but the pre-bound import variables already exist.
    prologue.push(`${moduleVar}.refreshImports = function () {`);
    for (const item of refreshEntries) {
      prologue.push(`${item.local} = ${item.nsVar}[${JSON.stringify(item.imported)}];`);
    }
    prologue.push('};');
  }

  const epilogue = [];
  if (localExports.length === 0) {
    epilogue.push(`${moduleVar}.rawExports = {};`);
  } else {
    epilogue.push(`${moduleVar}.rawExports = {`);
    for (const exp of localExports) {
      epilogue.push(`get ${JSON.stringify(exp.exported)}() { return ${exp.local}; },`);
    }
    epilogue.push('};');
  }
  if (refreshEntries.length > 0) {
    epilogue.push(`${moduleVar}.refreshImports = function () {`);
    for (const item of refreshEntries) {
      epilogue.push(`${item.local} = ${item.nsVar}[${JSON.stringify(item.imported)}];`);
    }
    epilogue.push('};');
  }
  const callArg = `(typeof globalThis !== "undefined" && globalThis && globalThis[${JSON.stringify(MODULE_RUNTIME_KEY)}]) ? globalThis : this`;
  const code = `${prologue.join('\n')}\n${out}\n${epilogue.join('\n')}\n})(${callArg});\n`;

  const exportNames = exportSpecs.map((spec) => spec.exported);
  return {
    code,
    passthrough: false,
    url: moduleUrl,
    usesImportMeta: scan.hasImportMeta,
    usesDynamicImport: !!dynamicImportVar,
    dynamicImportCount: dynamicImportVar ? scan.dynamicImports.length : 0,
    imports: imports.map((imp) => {
      const out = {
        specifier: imp.specifier,
        url: imp.url,
        bindings: imp.bindings.map((b) => ({ imported: b.imported, local: b.local })),
      };
      if (imp.attributeType) out.attributeType = imp.attributeType;
      if (imp.phase) out.phase = imp.phase;
      return out;
    }),
    dependencies: dependencies.map((dep) => {
      const out = { specifier: dep.specifier, url: dep.url };
      if (dep.attributeType) out.attributeType = dep.attributeType;
      if (dep.phase) out.phase = dep.phase;
      return out;
    }),
    localExports: localExports.map((e) => ({ exported: e.exported, local: e.local })),
    namedReexports: namedReexports.map((e) => {
      const out = {
        specifier: e.specifier, url: e.url, imported: e.imported, exported: e.exported,
      };
      if (e.attributeType) out.attributeType = e.attributeType;
      return out;
    }),
    namespaceReexports: namespaceReexports.map((e) => {
      const out = { specifier: e.specifier, url: e.url, exported: e.exported };
      if (e.attributeType) out.attributeType = e.attributeType;
      return out;
    }),
    starReexports: starReexports.map((e) => {
      const out = { specifier: e.specifier, url: e.url };
      if (e.attributeType) out.attributeType = e.attributeType;
      return out;
    }),
    exportSpecs: exportSpecs.map((spec) => Object.assign({}, spec)),
    exportNames,
    staticExportNames: exportNames,
    usesTopLevelAwait: topLevelAwait,
    usesSourceImport: !!sourceImportVar || sourceImportPreBinds.length > 0,
  };
}
