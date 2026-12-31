/**
 * Offline CSS -> APR1 precompiled rule-table baker (Node tool).
 *
 * Turns static game stylesheet texts (`<style>` contents and local
 * `<link rel="stylesheet">` files, in document order matching runtime
 * `collectCssSources` / `collectStyleTexts`) into the deterministic APR1 rule
 * table consumed by `air-assembly` (`options.precompiledRules`) and
 * `air-web-boot` (`options.precompiledRules` / `options.precompiledRulesUrl`).
 *
 * Pipeline (`bakeCssTextsToPrecompiled`):
 *   1. At-rules/rules/blocks are parsed with the runtime CSS text parser
 *      (`parseCssTextToRules` from `src/air-assembly/css-text.mjs`) so rule
 *      boundaries, declaration text, `@media` combining and `order` numbering
 *      match the parser's rule records exactly.
 *   2. Every top-level selector-list branch is compiled offline to a resolver
 *      selector AST: `compileSelector` (tools/air-compiler/selector-compile.mjs)
 *      -> `mapCompilerSelectorAstToResolverAst` (rule-adapter.mjs). Branches the
 *      offline compiler rejects (pseudo-elements such as `::before`/`::after`
 *      are explicitly unsupported by selector-compile; some nested forms) fall
 *      back to `parseResolverSelectorList` (rule-adapter.mjs), which REQUIRES
 *      the Rust selector-parse kernel (`crates/audit-core/dist/audit_core.wasm`,
 *      ABI 1, CSP1 decoded by `src/air-style/selector.mjs`): runtime-valid
 *      branches keep the same selector AST shape as the parsed rule records and
 *      the resolver still receives a materialized AST (no selector string
 *      tokenization at boot). Kernel unavailability/ABI failures fail closed
 *      with the typed `SelectorKernelUnavailableError`; kernel syntax errors
 *      are recorded as `invalid-selector <message>` diagnostics.
 *   3. The table `{ version: 1, rules, diagnostics }` is encoded with
 *      `encodePrecompiledRules` (APR1). The output is byte-deterministic for
 *      identical input.
 *
 * Parity scope / known limits (every skipped item is counted in `diagnostics`
 * and `skippedCount === diagnostics.length`, never silently dropped):
 *   - `@keyframes` are not representable in APR1: each keyframe block records
 *     a diagnostic, and the parsed blocks are collected in the additive
 *     `keyframes` result field (normalized like `StyleResolver.setKeyframes`)
 *     so hosts can ship a `@keyframes` sidecar JSON next to the APR1 bytes
 *     (Phase F R-4b; APR1 v1 format itself is unchanged).
 *   - `@import` is not fetched/resolved by the offline baker: each import
 *     records a diagnostic. Remote/non-local `<link href>` stylesheets are
 *     skipped with a diagnostic; local relative stylesheet files that are
 *     missing or escape the site directory fail closed (throw).
 *   - Unsupported at-rule blocks (`@font-face`, `@layer`, `@container`, ...)
 *     are counted by the runtime parser; any skip not already represented by a
 *     parse error is recorded as a counted diagnostic.
 *   - `@supports` blocks are recursed unconditionally exactly like the runtime
 *     parser (no supports evaluator).
 *   - Selector branches both compilers reject (for example `:lang(en)`,
 *     `:dir(ltr)`, `:link`, namespaced attributes) are dropped with a
 *     structured diagnostic (closed reason prefixes from rule-adapter.mjs).
 *   - `:nth-*()` pseudo `arg` metadata keeps the offline compiler's canonical
 *     An+B spelling (`2n` -> `even`, `2n+1` -> `odd`); the resolver matches by
 *     the decoded `a`/`b`/`of` fields, so computed styles are unchanged.
 *   - `@media` queries stay raw text strings so `matchesMedia` evaluates them
 *     identically in the resolver.
 *
 * `bakeGameSiteRules` reads a game site directory (`game.html` then
 * `index.html` entry; inline `<style>` texts and local relative `<link
 * rel="stylesheet">` files in document order, `<link disabled>` skipped like
 * the runtime collector, `<script>`/comment raw text ignored), bakes the
 * combined list and optionally writes the explicit `outPath` (only) after
 * refusing report output paths and input overwrites.
 *
 * CLI: `node tools/air-compiler/bake-rules.mjs --site <siteDir> --out <out.apr1>`
 * (or `--game <gameDir>`; optional `--entry <html>`, `--manifest <path>`).
 * The CLI prints the JSON manifest to stdout and writes ONLY the explicit
 * `--out` (plus `--manifest` when requested) path; it refuses paths inside an
 * audit/repo `reports/` directory (case-insensitive) and refuses to overwrite
 * the entry HTML or any input CSS file.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseCssTextToRules, splitTopLevelCss } from '../../src/air-assembly/css-text.mjs';
import { compileSelectorCached } from './selector-compile.mjs';
import {
  SelectorKernelUnavailableError,
  mapCompilerSelectorAstToResolverAst,
  parseResolverSelectorList,
} from './rule-adapter.mjs';
import {
  PRECOMPILED_RULES_VERSION,
  encodePrecompiledRules,
} from './precompiled-rules.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(MODULE_DIR, '../..');
const REPO_ROOT = path.resolve(AUDIT_ROOT, '..');
const VALUE_CORE_WASM_PATH = path.join(
  AUDIT_ROOT,
  'crates',
  'audit-core',
  'dist',
  'audit_core.wasm',
);
let offlineValueCoreAdapter = null;

function getOfflineBakerValueCoreAdapter() {
  if (offlineValueCoreAdapter === null) {
    const bytes = fs.readFileSync(VALUE_CORE_WASM_PATH);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)), {});
    offlineValueCoreAdapter = createValueCoreAdapter({
      exports: instance.exports,
      memory: instance.exports.memory,
    });
  }
  return offlineValueCoreAdapter;
}

/**
 * Run a synchronous callback with a value core adapter bound when the caller
 * has not bound a global provider. The canonical unified core
 * `crates/audit-core/dist/audit_core.wasm` is instantiated lazily once; the
 * prior provider state (`null` when unbound) is restored in `finally`, so
 * offline tooling never leaks global provider state. A caller-bound provider
 * is always respected and never overridden.
 */
export function withOfflineValueCore(fn) {
  const prev = getValueCoreAdapterProvider();
  if (prev !== null && prev !== undefined) return fn();
  setValueCoreAdapterProvider(getOfflineBakerValueCoreAdapter());
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(prev ?? null);
  }
}

const ENTRY_HTML_CANDIDATES = Object.freeze(['game.html', 'index.html']);
const NON_LOCAL_HREF_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const RAW_TEXT_TAGS = new Set([
  'script',
  'textarea',
  'title',
  'xmp',
  'noembed',
  'noframes',
  'iframe',
]);

const USAGE = [
  'Usage: node tools/air-compiler/bake-rules.mjs (--site <siteDir> | --game <gameDir>) --out <out.apr1> [options]',
  '',
  'Options:',
  '  --site <dir>       static site directory containing game.html or index.html',
  '  --game <dir>       game repository directory (uses <dir>/site when present, else <dir>)',
  '  --out <file>       explicit output .apr1 path (only path written by default)',
  '  --entry <html>     entry HTML file name relative to the site directory',
  '  --manifest <file>  optional manifest JSON sidecar path',
  '  --help             show this help',
  '',
].join('\n');

function compareSpecificity(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function maxSpecificityOf(items) {
  // M78: return a fresh array (never alias an input specificity, so callers
  // may mutate the result without corrupting the source complex node).
  let best = [0, 0, 0];
  for (const item of items) {
    const spec = item && Array.isArray(item.specificity) ? item.specificity : null;
    if (!spec || spec.length !== 3) continue;
    if (compareSpecificity(spec, best) > 0) best = [spec[0], spec[1], spec[2]];
  }
  return best;
}

function hashCssTexts(cssTexts) {
  const hash = createHash('sha256');
  for (const text of Array.isArray(cssTexts) ? cssTexts : []) {
    const value = typeof text === 'string' ? text : '';
    hash.update(`${Buffer.byteLength(value, 'utf8')}:`, 'utf8');
    hash.update(value, 'utf8');
    hash.update('\n', 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Compile one runtime-parsed rule selector (already whitespace-normalized by
 * parseCssTextToRules) into a resolver `list` AST. Per-branch failures are
 * recorded in `diagnostics` with `{ selectorKey, reason, order, branchIndex }`.
 * Returns null when no branch survives (a counted rule-level diagnostic is
 * added as well).
 */
function compileRuleSelectorAst(selectorText, order, diagnostics) {
  const branchTexts = splitTopLevelCss(selectorText, ',').map((part) => part.trim());
  const kept = [];
  for (let branchIndex = 0; branchIndex < branchTexts.length; branchIndex += 1) {
    const branch = branchTexts[branchIndex];
    if (!branch) {
      diagnostics.push({
        selectorKey: selectorText,
        reason: 'invalid-selector empty selector in selector list',
        order,
        branchIndex,
      });
      continue;
    }
    let complex = null;
    let compilerFailure = null;
    try {
      const compiled = compileSelectorCached(branch);
      const mapped = mapCompilerSelectorAstToResolverAst(
        { type: 'selectorList', selectors: compiled.ast.selectors },
        branch,
      );
      if (mapped.selectors.length === 1) complex = mapped.selectors[0];
      else compilerFailure = new Error('compiler mapping produced multiple complex selectors');
    } catch (err) {
      compilerFailure = err;
    }
    if (!complex) {
      try {
        // PARSE-1b: resolver AST parsing goes through the Rust selector-parse
        // kernel (CSP1 program decoded by src/air-style/selector.mjs); the JS
        // resolver parser is not a default path.
        const parsed = parseResolverSelectorList(branch);
        if (parsed.selectors.length === 1) complex = parsed.selectors[0];
      } catch (parseErr) {
        if (parseErr instanceof SelectorKernelUnavailableError) throw parseErr;
        const mappingReason = compilerFailure
          && compilerFailure.name === 'SelectorMappingError'
          && typeof compilerFailure.reason === 'string'
          && compilerFailure.reason
          ? compilerFailure.reason
          : null;
        const message = parseErr && typeof parseErr.message === 'string' ? parseErr.message : String(parseErr);
        diagnostics.push({
          selectorKey: selectorText,
          reason: mappingReason || `invalid-selector ${message}`,
          order,
          branchIndex,
        });
        continue;
      }
    }
    if (!complex) {
      diagnostics.push({
        selectorKey: selectorText,
        reason: 'invalid-selector unparseable selector branch',
        order,
        branchIndex,
      });
      continue;
    }
    kept.push(complex);
  }
  if (kept.length === 0) {
    diagnostics.push({
      selectorKey: selectorText,
      reason: 'skipped-rule no valid complex selector branch',
      order,
    });
    return null;
  }
  return {
    kind: 'list',
    selectors: kept,
    specificity: maxSpecificityOf(kept),
    text: selectorText.trim(),
  };
}

// Mirror StyleResolver.setKeyframes' normalizeKeyframeBlock acceptance and
// property-name normalization rules (including the word-wrap alias) so the
// keyframes sidecar only carries blocks/declarations the text-compiled
// resolver would also store (same-name blocks keep source order; runtime
// lookup takes the last block per lowercased name).
function normalizeKeyframeDeclName(prop) {
  let p = String(prop).trim();
  if (!p) return '';
  if (p.startsWith('--')) return p;
  p = p.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase();
  p = p.replace(/^-(webkit|moz|ms|o)-/, '').replace(/^(webkit|moz|ms|o)-/, '');
  return p === 'word-wrap' ? 'overflow-wrap' : p;
}

function collectKeyframeBlock(entry, target) {
  if (!entry || typeof entry !== 'object') return;
  if (typeof entry.name !== 'string' || !entry.name.trim()) return;
  if (!Array.isArray(entry.frames) || entry.frames.length === 0) return;
  const frames = [];
  for (const frame of entry.frames) {
    if (!frame || typeof frame !== 'object') return;
    const offset = Number(frame.offset);
    if (!Number.isFinite(offset) || offset < 0 || offset > 1) return;
    if (!frame.declarations || typeof frame.declarations !== 'object') return;
    const declarations = {};
    for (const prop of Object.keys(frame.declarations)) {
      const value = frame.declarations[prop];
      if (typeof value !== 'string' && typeof value !== 'number') return;
      const name = normalizeKeyframeDeclName(prop);
      if (!name) return;
      declarations[name] = String(value);
    }
    if (Object.keys(declarations).length === 0) return;
    frames.push({ offset, declarations });
  }
  target.push({ name: entry.name, frames });
}

function bakeCssTextsInternal(cssTexts) {
  if (!Array.isArray(cssTexts)) {
    throw new TypeError('bakeCssTextsToPrecompiled requires an array of CSS strings');
  }
  const diagnostics = [];
  const rules = [];
  const keyframes = [];
  let order = 0;
  let importOrder = 0;
  let sourceCount = 0;
  for (let sourceIndex = 0; sourceIndex < cssTexts.length; sourceIndex += 1) {
    const text = cssTexts[sourceIndex];
    if (typeof text !== 'string' || !text.trim()) continue;
    sourceCount += 1;
    const parsed = withOfflineValueCore(() => parseCssTextToRules(text, {
      startOrder: order,
      startImportOrder: importOrder,
    }));
    order = parsed.nextOrder;
    importOrder = parsed.nextImportOrder;
    for (const message of parsed.parseErrors) {
      diagnostics.push({
        selectorKey: null,
        reason: `css[${sourceIndex}] parse-error: ${message}`,
      });
    }
    const unexplainedSkips = Math.max(0, parsed.skippedRules - parsed.parseErrors.length);
    if (unexplainedSkips > 0) {
      diagnostics.push({
        selectorKey: null,
        reason: `css[${sourceIndex}] skipped ${unexplainedSkips} unsupported at-rule or rule block(s) (not representable in APR1 rules)`,
      });
    }
    for (const entry of parsed.keyframes) {
      diagnostics.push({
        selectorKey: null,
        reason: `css[${sourceIndex}] @keyframes not representable in APR1 rules: ${entry && typeof entry.name === 'string' ? entry.name : '(unnamed)'}`,
      });
      collectKeyframeBlock(entry, keyframes);
    }
    for (const entry of parsed.imports) {
      diagnostics.push({
        selectorKey: null,
        reason: `css[${sourceIndex}] @import not resolved by offline baker: ${entry && typeof entry.href === 'string' ? entry.href : ''}`,
      });
    }
    for (const rule of parsed.rules) {
      const selectorAst = compileRuleSelectorAst(rule.selector, rule.order, diagnostics);
      if (!selectorAst) continue;
      // M78: selectorAst.specificity is already a fresh copy produced by
      // maxSpecificityOf inside compileRuleSelectorAst; copy once more so the
      // rule-level slot never aliases the AST-level slot (deepEqual parity;
      // mutation isolation between the two slots).
      rules.push({
        selector: selectorAst,
        selectorKey: rule.selector,
        declarations: rule.declarations.map((decl) => ({
          prop: decl.prop,
          value: decl.value,
          important: decl.important === true,
        })),
        media: rule.media === undefined ? null : rule.media,
        specificity: selectorAst.specificity.slice(),
        order: rule.order,
      });
    }
  }
  const table = {
    version: PRECOMPILED_RULES_VERSION,
    rules,
    diagnostics,
  };
  return {
    table,
    bytes: encodePrecompiledRules(table),
    ruleCount: rules.length,
    skippedCount: diagnostics.length,
    diagnostics,
    keyframes,
    keyframesCount: keyframes.length,
    sourceCount,
    sourceCssSha256: hashCssTexts(cssTexts),
  };
}

/**
 * Bake CSS texts into an APR1 precompiled rule-table byte array.
 * Deterministic: identical `cssTexts` produce byte-identical output.
 * @param {string[]} cssTexts
 * @param {object} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function bakeCssTextsToPrecompiled(cssTexts, options = {}) {
  void options;
  return bakeCssTextsInternal(cssTexts).bytes;
}

/**
 * Synchronous introspection helper: bake CSS texts and return the decoded-shape
 * table plus bytes, ruleCount, skippedCount and diagnostics. `skippedCount`
 * always equals `diagnostics.length`.
 * @param {string[]} cssTexts
 * @returns {{ table: object, bytes: Uint8Array, ruleCount: number, skippedCount: number, diagnostics: Array<object>, sourceCount: number, sourceCssSha256: string }}
 */
export function bakeCssTextsToPrecompiledTable(cssTexts) {
  return bakeCssTextsInternal(cssTexts);
}

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function parseHtmlAttributes(attrText) {
  const attrs = Object.create(null);
  const source = String(attrText == null ? '' : attrText);
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /[\s/]/.test(source[i])) i += 1;
    if (i >= source.length) break;
    const nameStart = i;
    while (i < source.length && !/[\s=/>]/.test(source[i])) i += 1;
    const name = source.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }
    while (i < source.length && /\s/.test(source[i])) i += 1;
    let value = '';
    if (source[i] === '=') {
      i += 1;
      while (i < source.length && /\s/.test(source[i])) i += 1;
      const quote = source[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const end = source.indexOf(quote, i);
        value = end < 0 ? source.slice(i) : source.slice(i, end);
        i = end < 0 ? source.length : end + 1;
      } else {
        const valueStart = i;
        while (i < source.length && !/[\s>]/.test(source[i])) i += 1;
        value = source.slice(valueStart, i);
      }
    }
    if (!Object.prototype.hasOwnProperty.call(attrs, name)) {
      attrs[name] = decodeHtmlEntities(value);
    }
  }
  return attrs;
}

/**
 * Minimal HTML scanner for `<style>` inline texts and `<link rel="stylesheet">`
 * references in document order (mirrors runtime `collectCssSources` criteria:
 * rel token list contains `stylesheet`, disabled links skipped, empty href
 * skipped). HTML comments, declarations and raw text of `<script>` and friends
 * are skipped so CSS snippets or `<link>` strings inside scripts never count.
 */
export function scanHtmlCssSources(html) {
  const text = String(html == null ? '' : html);
  const sources = [];
  let index = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (text[lt + 1] === '!' || text[lt + 1] === '?') {
      const end = text.indexOf('>', lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }
    if (text[lt + 1] === '/') {
      const end = text.indexOf('>', lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }
    let j = lt + 1;
    while (j < len && /[A-Za-z0-9-]/.test(text[j])) j += 1;
    const tagName = text.slice(lt + 1, j).toLowerCase();
    if (!tagName) {
      i = lt + 1;
      continue;
    }
    let k = j;
    let quote = null;
    while (k < len) {
      const ch = text[k];
      if (quote) {
        if (ch === quote) quote = null;
        k += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        k += 1;
        continue;
      }
      if (ch === '>') break;
      k += 1;
    }
    const attrText = text.slice(j, k < len ? k : len);
    const selfClosing = /\/\s*$/.test(attrText);
    i = k < len ? k + 1 : len;
    if (tagName === 'style') {
      const closeRe = /<\/style\s*>/ig;
      closeRe.lastIndex = i;
      const close = closeRe.exec(text);
      const content = close ? text.slice(i, close.index) : text.slice(i);
      i = close ? closeRe.lastIndex : len;
      sources.push({ kind: 'inline', index, text: content });
      index += 1;
      continue;
    }
    if (RAW_TEXT_TAGS.has(tagName)) {
      if (!selfClosing) {
        const closeRe = new RegExp(`</${tagName}\\s*>`, 'ig');
        closeRe.lastIndex = i;
        const close = closeRe.exec(text);
        i = close ? closeRe.lastIndex : len;
      }
      continue;
    }
    if (tagName === 'link') {
      const attrs = parseHtmlAttributes(attrText);
      const rel = (attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!rel.includes('stylesheet')) continue;
      if (Object.prototype.hasOwnProperty.call(attrs, 'disabled')) continue;
      const href = (attrs.href || '').trim();
      if (!href) continue;
      sources.push({ kind: 'external', index, href });
      index += 1;
    }
  }
  return sources;
}

function normalizePathForCompare(value) {
  return path.resolve(value).toLowerCase().replace(/\\/g, '/');
}

function isWithinDirectory(targetPath, dirPath) {
  const target = normalizePathForCompare(targetPath);
  const dir = normalizePathForCompare(dirPath);
  return target === dir || target.startsWith(`${dir}/`);
}

function isNonLocalStylesheetHref(href) {
  const trimmed = String(href == null ? '' : href).trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) return true;
  if (NON_LOCAL_HREF_RE.test(trimmed)) return true;
  if (trimmed.startsWith('#')) return true;
  return false;
}

function resolveLocalStylesheetPath(siteDir, href) {
  const trimmed = String(href == null ? '' : href).trim();
  const withoutQuery = trimmed.split('?')[0].split('#')[0].trim();
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    decoded = withoutQuery;
  }
  if (!decoded) {
    throw new Error(`bakeGameSiteRules: empty stylesheet path in href ${JSON.stringify(href)}`);
  }
  const relative = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(siteDir, relative);
  if (!isWithinDirectory(resolved, siteDir)) {
    throw new Error(`bakeGameSiteRules: stylesheet href ${JSON.stringify(href)} escapes the site directory`);
  }
  return resolved;
}

function resolveSiteLayout(options) {
  const siteOption = typeof options.siteDir === 'string' && options.siteDir.trim() ? options.siteDir.trim() : null;
  const gameOption = typeof options.gameDir === 'string' && options.gameDir.trim() ? options.gameDir.trim() : null;
  if (!siteOption && !gameOption) {
    throw new TypeError('bakeGameSiteRules requires options.siteDir or options.gameDir');
  }
  let siteDir;
  if (siteOption) {
    siteDir = path.resolve(siteOption);
  } else {
    const gameDir = path.resolve(gameOption);
    const nested = path.join(gameDir, 'site');
    if (fs.existsSync(nested) && fs.statSync(nested).isDirectory()) siteDir = nested;
    else siteDir = gameDir;
  }
  if (!fs.existsSync(siteDir) || !fs.statSync(siteDir).isDirectory()) {
    throw new Error(`bakeGameSiteRules: site directory not found: ${siteDir}`);
  }
  const candidates = typeof options.entryHtml === 'string' && options.entryHtml.trim()
    ? [options.entryHtml.trim()]
    : ENTRY_HTML_CANDIDATES;
  let entryPath = null;
  for (const candidate of candidates) {
    const resolved = path.resolve(siteDir, candidate);
    if (!isWithinDirectory(resolved, siteDir)) {
      throw new Error(`bakeGameSiteRules: entry HTML ${JSON.stringify(candidate)} escapes the site directory`);
    }
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      entryPath = resolved;
      break;
    }
  }
  if (!entryPath) {
    throw new Error(`bakeGameSiteRules: no entry HTML found in ${siteDir} (looked for ${candidates.join(', ')})`);
  }
  return { siteDir, entryPath };
}

/**
 * Guard explicit output paths: case-insensitive refusal of any `reports`
 * directory segment inside the audit/repo tree, refusal to overwrite an input
 * HTML/CSS file, refusal of markup/stylesheet output extensions, and refusal
 * of existing directories.
 */
export function assertBakeOutputPathAllowed(outPath, protectedPaths = []) {
  const resolved = path.resolve(String(outPath));
  const normalized = normalizePathForCompare(resolved);
  const auditRoot = normalizePathForCompare(AUDIT_ROOT);
  const repoRoot = normalizePathForCompare(REPO_ROOT);
  const inAuditTree = normalized === auditRoot || normalized.startsWith(`${auditRoot}/`);
  const inRepoTree = normalized === repoRoot || normalized.startsWith(`${repoRoot}/`);
  if (inAuditTree || inRepoTree) {
    const prefix = inAuditTree ? auditRoot : repoRoot;
    const relative = normalized.slice(prefix.length).replace(/^\/+/, '');
    const segments = relative.split('/').filter(Boolean);
    if (segments.includes('reports')) {
      throw new Error(`bake-rules: refusing to write into reports directory: ${resolved}`);
    }
  }
  const protectedSet = new Set();
  for (const entry of protectedPaths) {
    if (typeof entry === 'string' && entry) protectedSet.add(normalizePathForCompare(entry));
  }
  if (protectedSet.has(normalized)) {
    throw new Error(`bake-rules: refusing to overwrite input file: ${resolved}`);
  }
  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.html' || ext === '.htm' || ext === '.css') {
    throw new Error(`bake-rules: refusing to write stylesheet/markup output (${ext}): ${resolved}`);
  }
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    throw new Error(`bake-rules: output path is a directory: ${resolved}`);
  }
  return resolved;
}

/**
 * Bake a game site's static stylesheets into APR1 bytes (synchronous; also
 * returns the additive `keyframes` array for the Phase F sidecar).
 * @param {object} options
 * @param {string} [options.siteDir] static site directory (contains game.html or index.html)
 * @param {string} [options.gameDir] game repo dir (uses `<dir>/site` when present, else `<dir>`)
 * @param {string} [options.entryHtml] explicit entry HTML name relative to siteDir
 * @param {string} [options.outPath] explicit output file to write (guarded)
 * @param {string} [options.manifestPath] optional manifest JSON sidecar output (guarded)
 * @returns {Promise<{ bytes: Uint8Array, ruleCount: number, skippedCount: number, diagnostics: Array<object>, keyframes: Array<object>, keyframesCount: number, sourceCssSha256: string, cssFiles: Array<object>, manifest: object, siteDir: string, entryPath: string, outPath?: string, manifestPath?: string }>}
 */
export function bakeGameSiteRulesSync(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('bakeGameSiteRules requires an options object');
  }
  const { siteDir, entryPath } = resolveSiteLayout(options);
  const html = fs.readFileSync(entryPath, 'utf8');
  const scanned = scanHtmlCssSources(html);
  const sourceDiagnostics = [];
  const cssTexts = [];
  const cssFiles = [];
  const protectedPaths = [entryPath];
  for (const source of scanned) {
    if (source.kind === 'inline') {
      if (!source.text.trim()) continue;
      cssTexts.push(source.text);
      cssFiles.push({ kind: 'inline', index: source.index });
      continue;
    }
    const href = source.href;
    if (isNonLocalStylesheetHref(href)) {
      sourceDiagnostics.push({
        selectorKey: null,
        reason: `external stylesheet skipped (non-local URL): ${href}`,
      });
      continue;
    }
    const cssPath = resolveLocalStylesheetPath(siteDir, href);
    if (!fs.existsSync(cssPath) || !fs.statSync(cssPath).isFile()) {
      throw new Error(`bakeGameSiteRules: stylesheet not found: ${JSON.stringify(href)} (resolved ${cssPath})`);
    }
    protectedPaths.push(cssPath);
    const text = fs.readFileSync(cssPath, 'utf8');
    if (!text.trim()) continue;
    cssTexts.push(text);
    cssFiles.push({
      kind: 'external',
      index: source.index,
      href,
      file: path.relative(siteDir, cssPath).split(path.sep).join('/'),
    });
  }
  const baked = bakeCssTextsInternal(cssTexts);
  const diagnostics = [...sourceDiagnostics, ...baked.diagnostics];
  const manifest = {
    format: 'APR1',
    formatVersion: PRECOMPILED_RULES_VERSION,
    sourceCssSha256: baked.sourceCssSha256,
    sourceCount: baked.sourceCount,
    ruleCount: baked.ruleCount,
    skippedCount: diagnostics.length,
    diagnosticsCount: diagnostics.length,
    keyframesCount: baked.keyframes.length,
    entryHtml: path.relative(siteDir, entryPath).split(path.sep).join('/'),
    cssFiles: cssFiles.map((entry) => ({ ...entry })),
  };
  const result = {
    bytes: baked.bytes,
    ruleCount: baked.ruleCount,
    skippedCount: diagnostics.length,
    diagnostics,
    keyframes: baked.keyframes,
    keyframesCount: baked.keyframes.length,
    sourceCssSha256: baked.sourceCssSha256,
    cssFiles,
    manifest,
    siteDir,
    entryPath,
  };
  if (options.outPath !== undefined && options.outPath !== null) {
    const outPath = assertBakeOutputPathAllowed(String(options.outPath), protectedPaths);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, baked.bytes);
    result.outPath = outPath;
  }
  if (options.manifestPath !== undefined && options.manifestPath !== null) {
    const manifestPath = assertBakeOutputPathAllowed(String(options.manifestPath), protectedPaths);
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    result.manifestPath = manifestPath;
  }
  return result;
}

/**
 * Async wrapper around the synchronous site baker (kept for API compatibility).
 * @param {object} options see bakeGameSiteRulesSync
 * @returns {Promise<object>}
 */
export async function bakeGameSiteRules(options = {}) {
  return bakeGameSiteRulesSync(options);
}

function parseCliArgs(argv) {
  const parsed = {
    siteDir: null,
    gameDir: null,
    outPath: null,
    manifestPath: null,
    entryHtml: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    const valueOf = (flag) => {
      const eq = arg.indexOf('=');
      if (eq >= 0) return arg.slice(eq + 1);
      i += 1;
      if (i >= argv.length) throw new Error(`bake-rules: missing value for ${flag}`);
      return String(argv[i]);
    };
    if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--site' || arg.startsWith('--site=')) parsed.siteDir = valueOf('--site');
    else if (arg === '--game' || arg.startsWith('--game=')) parsed.gameDir = valueOf('--game');
    else if (arg === '--out' || arg.startsWith('--out=')) parsed.outPath = valueOf('--out');
    else if (arg === '--manifest' || arg.startsWith('--manifest=')) parsed.manifestPath = valueOf('--manifest');
    else if (arg === '--entry' || arg.startsWith('--entry=')) parsed.entryHtml = valueOf('--entry');
    else throw new Error(`bake-rules: unknown argument ${arg}`);
  }
  return parsed;
}

/**
 * CLI entry: parse argv, run `bakeGameSiteRules`, print the manifest JSON to
 * stdout, return the result. Throws on guard violations / missing inputs.
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  if (args.help) {
    process.stdout.write(USAGE);
    return null;
  }
  if (!args.siteDir && !args.gameDir) {
    throw new Error('bake-rules: --site <dir> or --game <dir> is required');
  }
  if (args.siteDir && args.gameDir) {
    throw new Error('bake-rules: provide either --site or --game, not both');
  }
  if (!args.outPath) {
    throw new Error('bake-rules: --out <file.apr1> is required');
  }
  const result = await bakeGameSiteRules({
    siteDir: args.siteDir || undefined,
    gameDir: args.gameDir || undefined,
    entryHtml: args.entryHtml || undefined,
    outPath: args.outPath,
    manifestPath: args.manifestPath || undefined,
  });
  process.stdout.write(`${JSON.stringify(result.manifest, null, 2)}\n`);
  return result;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return normalizePathForCompare(entry) === normalizePathForCompare(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
