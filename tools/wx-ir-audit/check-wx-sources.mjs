#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { tokenizer, parse, tokTypes as tt } from './vendor/acorn/acorn.mjs';

export const EXIT_CLEAN = 0;
export const EXIT_VIOLATIONS = 1;
export const EXIT_USAGE_ERROR = 2;

const DEFAULT_EXTENSIONS = Object.freeze(['.js', '.mjs']);

const PARSE_BASE_OPTIONS = Object.freeze({
  ecmaVersion: 'latest',
  locations: true,
  allowHashBang: true,
  allowReturnOutsideFunction: true,
  allowNewTargetOutsideFunction: true,
  allowImportExportEverywhere: true,
});

const MODULE_PARSE_OPTIONS = Object.freeze({
  ...PARSE_BASE_OPTIONS,
  sourceType: 'module',
  allowAwaitOutsideFunction: true,
});

const SCRIPT_PARSE_OPTIONS = Object.freeze({
  ...PARSE_BASE_OPTIONS,
  sourceType: 'script',
});

const RULE_DEFS = [
  {
    rule: 'no-eval',
    severity: 'error',
    label: 'JSVM disables direct/indirect eval',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:29,88-94',
  },
  {
    rule: 'no-new-function',
    severity: 'error',
    label: 'JSVM disables Function constructor',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:29,88-94',
  },
  {
    rule: 'no-text-decoder',
    severity: 'error',
    label: 'wx JSVM lacks native UTF-8 text decoder global; use Uint16Array pool',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:120-128',
  },
  {
    rule: 'no-text-encoder',
    severity: 'error',
    label: 'wx JSVM lacks native UTF-8 text encoder global; use pure-JS helpers',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:120-128',
  },
  {
    rule: 'no-wasm-streaming',
    severity: 'warn',
    label: 'wasm streaming compile/instantiate needs arrayBuffer + instantiate fallback on wx',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:149',
  },
  {
    rule: 'no-dynamic-import',
    severity: 'error',
    label: 'dynamic import is restricted inside wx minigame code packages',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:95',
  },
  {
    rule: 'no-runtime-inflate',
    severity: 'error',
    label: 'no runtime inflate / pako decompression hot path on JS main thread',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:130-132,538',
  },
];

export const RULE_INFO = Object.freeze(RULE_DEFS.map((r) => Object.freeze({ ...r })));

function normalizeSeverity(value) {
  if (value === 'off' || value === false || value === null) return null;
  if (value === 'error' || value === 'warn') return value;
  return undefined;
}

function assertKnownRule(rule, origin) {
  if (!RULE_DEFS.some((r) => r.rule === rule)) {
    throw new TypeError(`${origin}: unknown rule ${JSON.stringify(rule)}`);
  }
}

export function buildRulePolicies(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('buildRulePolicies: options must be an object');
  }
  const policies = new Map(RULE_DEFS.map((r) => [r.rule, r.severity]));
  if (options.strict === true) {
    for (const [rule, sev] of policies) {
      if (sev === 'warn') policies.set(rule, 'error');
    }
  }

  const overrides = options.ruleSeverities || options.severities || options.rules;
  if (overrides !== undefined && overrides !== null) {
    if (typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new TypeError('buildRulePolicies: ruleSeverities must be a plain object mapping rule to severity');
    }
    for (const [rule, value] of Object.entries(overrides)) {
      assertKnownRule(rule, 'buildRulePolicies');
      const sev = normalizeSeverity(value);
      if (sev === undefined) {
        throw new TypeError(`buildRulePolicies: invalid severity ${JSON.stringify(value)} for rule ${rule} (expected error|warn|off)`);
      }
      policies.set(rule, sev);
    }
  }
  return policies;
}

function normalizePolicies(policies) {
  if (policies instanceof Map) {
    const normalized = buildRulePolicies();
    for (const [rule, value] of policies) {
      assertKnownRule(rule, 'scanSourceText: options.policies');
      const sev = normalizeSeverity(value);
      if (sev === undefined) {
        throw new TypeError(`scanSourceText: options.policies: invalid severity ${JSON.stringify(value)} for rule ${rule} (expected error|warn|off)`);
      }
      normalized.set(rule, sev);
    }
    return normalized;
  }
  if (policies && typeof policies === 'object' && !Array.isArray(policies)) {
    return buildRulePolicies({ ruleSeverities: policies });
  }
  throw new TypeError('scanSourceText: options.policies must be a Map or a plain rule-severity object');
}

function isLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === ' ' || ch === ' ';
}

function blankRangeInSource(source, masked, from, to) {
  for (let p = from; p < to; p += 1) {
    masked[p] = isLineTerminator(source[p]) ? source[p] : ' ';
  }
}

function collectTokenStream(source, sourceType) {
  const tokens = [];
  const comments = [];
  const errors = [];
  const tok = tokenizer(source, {
    ...PARSE_BASE_OPTIONS,
    sourceType,
    onToken: (t) => { if (t.type !== tt.eof) tokens.push(t); },
    onComment: (isBlock, text, start, end) => { comments.push({ start, end }); },
  });

  for (let guard = 0; guard < source.length * 4 + 1024; guard += 1) {
    try {
      const t = tok.getToken();
      if (t.type === tt.eof) break;
    } catch (err) {
      errors.push({ message: err && err.message ? err.message : String(err), pos: tok.pos });
      const nextPos = findRecoveryPosition(source, tok.pos);
      if (nextPos <= tok.pos) {
        tok.pos = Math.min(source.length, tok.pos + 1);
      } else {
        tok.pos = nextPos;
      }
      if (tok.pos >= source.length) break;
      tok.type = tt.eof;
      tok.start = tok.pos;
      tok.end = tok.pos;
      tok.exprAllowed = true;
      tok.containsEsc = false;
    }
  }

  return { tokens, comments, errors };
}

function findRecoveryPosition(source, fromPos) {
  let i = Math.max(0, fromPos);
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\n' || ch === '\r') {
      let j = i + 1;
      if (ch === '\r' && source[j] === '\n') j += 1;
      return j;
    }
    if (source[i] === "'" || source[i] === '"' || source[i] === '`') {
      const quote = source[i];
      let k = i + 1;
      while (k < source.length) {
        if (source[k] === '\\') { k += 2; continue; }
        if (source[k] === quote) return k + 1;
        if (k !== i + 1 && source[k - 1] !== '\\' && isLineTerminator(source[k])) return k + 1;
        k += 1;
      }
      return k;
    }
    i += 1;
  }
  return source.length;
}

function blankTokenTokens(source, masked, tokens, comments) {
  for (const c of comments) {
    blankRangeInSource(source, masked, c.start, c.end);
  }
  if (source.startsWith('#!') && (comments.length === 0 || comments[0].start > 0)) {
    let end = 0;
    while (end < source.length && !isLineTerminator(source[end])) end += 1;
    blankRangeInSource(source, masked, 0, end);
  }

  const templateBraces = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === tt.string || t.type === tt.regexp || t.type === tt.template) {
      blankRangeInSource(source, masked, t.start, t.end);
      continue;
    }
    if (t.type === tt.backquote) {
      const prev = i > 0 ? tokens[i - 1] : null;
      blankRangeInSource(source, masked, t.start, t.end);
      if (prev && prev.type === tt.template) {
        if (templateBraces.length > 0) templateBraces.pop();
      } else {
        templateBraces.push(0);
      }
      continue;
    }
    if (t.type === tt.dollarBraceL) {
      blankRangeInSource(source, masked, t.start, t.end);
      continue;
    }
    if (t.type === tt.braceL) {
      if (templateBraces.length > 0) templateBraces[templateBraces.length - 1] += 1;
      continue;
    }
    if (t.type === tt.braceR) {
      if (templateBraces.length > 0) {
        if (templateBraces[templateBraces.length - 1] === 0) {
          blankRangeInSource(source, masked, t.start, t.end);
        } else {
          templateBraces[templateBraces.length - 1] -= 1;
        }
      }
      continue;
    }
  }
}

export function scanCodeMask(source) {
  if (typeof source !== 'string') throw new TypeError('scanCodeMask: expected a source string');
  const masked = source.split('');
  let stream;
  try {
    stream = collectTokenStream(source, 'module');
  } catch {
    stream = collectTokenStream(source, 'script');
  }
  blankTokenTokens(source, masked, stream.tokens, stream.comments);
  return masked.join('');
}

export function stripCommentsAndStrings(source) {
  return scanCodeMask(source);
}

const GLOBAL_HOLDER_NAMES = new Set(['globalThis', 'window', 'self', 'global']);
const TD_NAME = 'Text' + 'Decoder';
const TE_NAME = 'Text' + 'Encoder';

function isPropertyKeyOrLabelIdentifier(node, parent) {
  if (!parent) return false;
  if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) {
    if (parent.object && parent.object.type === 'Identifier' && GLOBAL_HOLDER_NAMES.has(parent.object.name)) return false;
    return true;
  }
  if (parent.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand) return true;
  if ((parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.key === node && !parent.computed) return true;
  if (parent.type === 'LabeledStatement' && parent.label === node) return true;
  if (parent.type === 'BreakStatement' && parent.label === node) return true;
  if (parent.type === 'ContinueStatement' && parent.label === node) return true;
  if (parent.type === 'ExportSpecifier' && (parent.exported === node || parent.local === node)) return true;
  if (parent.type === 'ExportSpecifier' && (parent.exported === node || parent.local === node)) return true;
  if ((parent.type === 'VariableDeclarator' && parent.id === node) || parent.type === 'FunctionDeclaration' || parent.type === 'ClassDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ClassExpression' || parent.type === 'ArrowFunctionExpression') {
    if (parent.id === node || parent.params === node || (Array.isArray(parent.params) && parent.params.includes(node))) return true;
  }
  return false;
}

const INFLATE_NAME_SET = new Set(['inflateSync', 'pako', 'inflateGzip']);

function computeLineOffsets(source) {
  const offsets = [0];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\r') {
      if (source[i + 1] === '\n') i += 1;
      offsets.push(i + 1);
    } else if (ch === '\n' || ch === ' ' || ch === ' ') {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function makeSnippetBuilder(source, lineOffsets) {
  const lineCache = new Map();
  return (line) => {
    if (lineCache.has(line)) return lineCache.get(line);
    const start = lineOffsets[line - 1] !== undefined ? lineOffsets[line - 1] : source.length;
    let end = start;
    while (end < source.length && !isLineTerminator(source[end])) end += 1;
    const text = source.slice(start, end).trimEnd();
    const trimmed = text.length > 240 ? `${text.slice(0, 240)}...` : text;
    lineCache.set(line, trimmed);
    return trimmed;
  };
}

function createViolationCollector(source, fileName, policies) {
  const lineOffsets = computeLineOffsets(source);
  const snippetOf = makeSnippetBuilder(source, lineOffsets);
  const violations = [];
  const seen = new Set();

  return {
    push(rule, line, col, offset) {
      const severity = policies.get(rule);
      if (!severity) return;
      const key = `${rule}:${offset}:${line}:${col}`;
      if (seen.has(key)) return;
      seen.add(key);
      violations.push({
        file: fileName,
        line,
        col,
        rule,
        severity,
        snippet: snippetOf(line),
      });
    },
    pushAtOffset(rule, offset) {
      if (offset < 0 || offset > source.length) return;
      let lo = 0;
      let hi = lineOffsets.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineOffsets[mid] <= offset) lo = mid;
        else hi = mid - 1;
      }
      const line = lo + 1;
      const col = offset - lineOffsets[lo] + 1;
      this.push(rule, line, col, offset);
    },
    finish() {
      violations.sort((a, b) => a.line - b.line || a.col - b.col || a.rule.localeCompare(b.rule));
      return violations;
    },
  };
}

function walkAst(root, policies, collector) {
  const stack = [{ node: root, parent: null }];
  while (stack.length > 0) {
    const { node, parent } = stack.pop();
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') continue;

    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = node.callee;
      if (callee && callee.type === 'Identifier') {
        if (callee.name === 'eval' && node.type === 'CallExpression') {
          collector.push('no-eval', callee.loc.start.line, callee.loc.start.column + 1, callee.start);
        } else if (callee.name === 'Function') {
          const start = node.type === 'NewExpression' ? node.loc.start : callee.loc.start;
          const offset = node.type === 'NewExpression' ? node.start : callee.start;
          collector.push('no-new-function', start.line, start.column + 1, offset);
        }
      } else if (callee && callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && callee.property.type === 'Identifier') {
        if (GLOBAL_HOLDER_NAMES.has(callee.object.name)) {
          if (node.type === 'CallExpression' && callee.property.name === 'eval') {
            const loc = callee.property.loc.start;
            collector.push('no-eval', loc.line, loc.column + 1, callee.property.start);
          } else if (callee.property.name === 'Function') {
            const loc = node.type === 'NewExpression' ? node.loc.start : callee.property.loc.start;
            const offset = node.type === 'NewExpression' ? node.start : callee.property.start;
            collector.push('no-new-function', loc.line, loc.column + 1, offset);
          }
        }
        if (callee.object.name === 'WebAssembly' && (callee.property.name === 'compileStreaming' || callee.property.name === 'instantiateStreaming') && node.type === 'CallExpression') {
          const loc = callee.property.loc.start;
          collector.push('no-wasm-streaming', loc.line, loc.column + 1, callee.property.start);
        }
        if (callee.object.name === 'zlib' && callee.property.name === 'inflate' && node.type === 'CallExpression') {
          const loc = callee.loc.start;
          collector.push('no-runtime-inflate', loc.line, loc.column + 1, node.start);
        }
      }
    } else if (node.type === 'ImportExpression') {
      collector.push('no-dynamic-import', node.loc.start.line, node.loc.start.column + 1, node.start);
    } else if (node.type === 'Identifier' && !isPropertyKeyOrLabelIdentifier(node, parent)) {
      const name = node.name;
      if (name === TD_NAME) {
        collector.push('no-text-decoder', node.loc.start.line, node.loc.start.column + 1, node.start);
      } else if (name === TE_NAME) {
        collector.push('no-text-encoder', node.loc.start.line, node.loc.start.column + 1, node.start);
      } else if (INFLATE_NAME_SET.has(name)) {
        collector.push('no-runtime-inflate', node.loc.start.line, node.loc.start.column + 1, node.start);
      }
    } else if (node.type === 'Property' && parent && parent.type === 'ObjectExpression' && !node.computed && node.shorthand && node.key.type === 'Identifier') {
      if (INFLATE_NAME_SET.has(node.key.name)) {
        collector.push('no-runtime-inflate', node.key.loc.start.line, node.key.loc.start.column + 1, node.key.start);
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i -= 1) {
          const child = value[i];
          if (child && typeof child === 'object' && typeof child.type === 'string') stack.push({ node: child, parent: node });
        }
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        stack.push({ node: value, parent: node });
      }
    }
  }
}

function isDotToken(t) {
  return t && (t.type === tt.dot || (t.type && t.type.label === '?.'));
}

function matchParenClose(tokens, openIdx) {
  let depth = 0;
  for (let j = openIdx; j < tokens.length; j += 1) {
    const t = tokens[j];
    if (t.type === tt.parenL) depth += 1;
    else if (t.type === tt.parenR) {
      depth -= 1;
      if (depth === 0) return j;
    }
  }
  return -1;
}

function walkTokens(tokens, policies, collector) {
  const N = tokens.length;
  for (let i = 0; i < N; i += 1) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < N ? tokens[i + 1] : null;

    if (t.type === tt.name) {
      const name = String(t.value);
      const afterDot = isDotToken(prev);
      const holderToken = afterDot && i >= 2 && tokens[i - 2].type === tt.name ? tokens[i - 2] : null;
      const afterGlobalHolderDot = holderToken !== null && GLOBAL_HOLDER_NAMES.has(String(holderToken.value));

      if (name === 'eval' && next && next.type === tt.parenL && (!afterDot || afterGlobalHolderDot)) {
        const prevIsMemberDot = afterDot && !afterGlobalHolderDot;
        let isMethod = false;
        if (prev && (prev.type === tt.braceL || prev.type === tt.comma)) {
          const closeIdx = matchParenClose(tokens, i + 1);
          const afterClose = closeIdx !== -1 ? tokens[closeIdx + 1] : null;
          if (afterClose && afterClose.type === tt.braceL) isMethod = true;
        }
        if (!prevIsMemberDot && !isMethod) {
          const pos = afterGlobalHolderDot && holderToken ? holderToken.start : t.start;
          collector.pushAtOffset('no-eval', pos);
        }
      }

      if (name === 'Function' && (!afterDot || afterGlobalHolderDot)) {
        const prevIsNew = prev && prev.type.keyword === 'new';
        const isCall = next && next.type === tt.parenL;
        if (prevIsNew || isCall) {
          let startToken = t;
          if (prevIsNew) startToken = prev;
          else if (afterGlobalHolderDot && holderToken) {
            const holderPrev = i >= 3 ? tokens[i - 3] : null;
            if (holderPrev && holderPrev.type.keyword === 'new') startToken = holderPrev;
          }
          collector.pushAtOffset('no-new-function', startToken.start);
        }
      }

      if ((name === TD_NAME || name === TE_NAME) && (!afterDot || (tokens[i - 2] && tokens[i - 2].type === tt.name && GLOBAL_HOLDER_NAMES.has(tokens[i - 2].value)))) {
        collector.pushAtOffset(name === TD_NAME ? 'no-text-decoder' : 'no-text-encoder', t.start);
      }

      if (INFLATE_NAME_SET.has(name) && (!afterDot || afterGlobalHolderDot)) {
        collector.pushAtOffset('no-runtime-inflate', t.start);
      }
      if (name === 'inflate' && (!afterDot || (prev && i >= 2 && tokens[i - 2].value === 'zlib'))) {
        if (next && next.type === tt.parenL) collector.pushAtOffset('no-runtime-inflate', t.start);
      }
      if ((name === 'compileStreaming' || name === 'instantiateStreaming') && next && next.type === tt.parenL) {
        if (!afterDot || (tokens[i - 2] && tokens[i - 2].type === tt.name && tokens[i - 2].value === 'WebAssembly')) {
          collector.pushAtOffset('no-wasm-streaming', t.start);
        }
      }
    }

    if (t.type.keyword === 'import' && next && next.type === tt.parenL && !isDotToken(prev)) {
      collector.pushAtOffset('no-dynamic-import', t.start);
    }
  }
}

function parseAstDualMode(source) {
  try {
    const ast = parse(source, MODULE_PARSE_OPTIONS);
    return { ast, mode: 'module', error: null };
  } catch (moduleErr) {
    try {
      const ast = parse(source, SCRIPT_PARSE_OPTIONS);
      return { ast, mode: 'script', error: null };
    } catch (scriptErr) {
      return { ast: null, mode: null, error: { message: scriptErr && scriptErr.message ? scriptErr.message : String(scriptErr), moduleMessage: moduleErr && moduleErr.message ? moduleErr.message : String(moduleErr) } };
    }
  }
}

function analyzeSource(sourceText, fileName, policies) {
  const parsed = parseAstDualMode(sourceText);
  const collector = createViolationCollector(sourceText, fileName, policies);

  if (parsed.ast) {
    walkAst(parsed.ast, policies, collector);
    return { violations: collector.finish(), meta: { parseFallback: false, mode: parsed.mode } };
  }

  let stream;
  try {
    stream = collectTokenStream(sourceText, 'script');
  } catch (tokErr) {
    stream = { tokens: [], comments: [], errors: [{ message: tokErr && tokErr.message ? tokErr.message : String(tokErr) }] };
  }
  walkTokens(stream.tokens, policies, collector);
  const reasons = [parsed.error ? parsed.error.message : null, ...stream.errors.slice(0, 3).map((e) => e.message)].filter(Boolean);
  return {
    violations: collector.finish(),
    meta: {
      parseFallback: true,
      mode: 'tokenizer-fallback',
      reason: reasons.slice(0, 4).join(' | '),
    },
  };
}

export function scanSourceText(sourceText, fileName = '<input>', options = {}) {
  if (typeof sourceText !== 'string') throw new TypeError('scanSourceText: sourceText must be a string');
  if (!options || typeof options !== 'object') throw new TypeError('scanSourceText: options must be an object');
  const policies = options.policies ? normalizePolicies(options.policies) : buildRulePolicies(options);
  return analyzeSource(sourceText, fileName, policies).violations;
}

export function scanSourceDetailed(sourceText, fileName = '<input>', options = {}) {
  if (typeof sourceText !== 'string') throw new TypeError('scanSourceText: sourceText must be a string');
  if (!options || typeof options !== 'object') throw new TypeError('scanSourceText: options must be an object');
  const policies = options.policies ? normalizePolicies(options.policies) : buildRulePolicies(options);
  return analyzeSource(sourceText, fileName, policies);
}

function normalizeRelativePath(value) {
  return String(value).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isFileAllowed(absFile, cwd, allowEntries) {
  if (allowEntries.length === 0) return false;
  const relCwd = normalizeRelativePath(path.relative(cwd, absFile));
  const absPosix = normalizeRelativePath(path.resolve(absFile));
  const base = path.basename(absFile);

  for (const raw of allowEntries) {
    const entry = normalizeRelativePath(raw).replace(/^\/+/, '');
    if (!entry) continue;
    const hasSlash = entry.includes('/');
    if (entry.includes('*')) {
      const escaped = entry.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
      const re = new RegExp(`^${escaped}$`);
      if (re.test(relCwd) || (!hasSlash && re.test(base))) return true;
      continue;
    }
    if (hasSlash) {
      if (relCwd === entry) return true;
      const absCandidate = normalizeRelativePath(path.resolve(cwd, entry));
      if (absCandidate === absPosix) return true;
    } else if (base === entry) {
      return true;
    }
  }
  return false;
}

function collectFilesFromTarget(target, cwd, extensions, out, seen, isExplicitFile = false) {
  const abs = path.resolve(cwd, target);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    const e = new Error(`wx-ir-audit: target not found or unreadable: ${target} (${err.code || err.message})`);
    e.code = 'WX_AUDIT_TARGET_NOT_FOUND';
    throw e;
  }

  if (stat.isDirectory()) {
    const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const child = path.join(abs, ent.name);
      if (ent.isDirectory()) {
        collectFilesFromTarget(child, cwd, extensions, out, seen, false);
      } else if (ent.isFile() && extensions.has(path.extname(ent.name).toLowerCase())) {
        const key = path.resolve(child);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
      }
    }
    return;
  }

  if (stat.isFile()) {
    if (isExplicitFile || extensions.has(path.extname(abs).toLowerCase())) {
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
  }
}

export function checkWxSources(options = {}) {
  if (typeof options === 'string' || Array.isArray(options)) {
    options = { inputs: typeof options === 'string' ? [options] : options };
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('checkWxSources: options must be an object');
  }
  if (options.cwd !== undefined && typeof options.cwd !== 'string') {
    throw new TypeError('checkWxSources: cwd must be a string');
  }
  const cwd = path.resolve(options.cwd || process.cwd());
  let inputs = options.inputs || options.files || options.paths || options.targets;
  if (inputs === undefined && options.input !== undefined) inputs = [options.input];
  if (inputs === undefined && options.dir) inputs = [options.dir];
  if (typeof inputs === 'string') inputs = [inputs];
  if (!Array.isArray(inputs) || inputs.length === 0) {
    const err = new Error('checkWxSources: expected non-empty inputs (file paths or directories)');
    err.code = 'WX_AUDIT_EMPTY_INPUT';
    throw err;
  }

  if (options.extensions !== undefined && options.extensions !== null && !Array.isArray(options.extensions)) {
    if (typeof options.extensions !== 'string') {
      throw new TypeError('checkWxSources: extensions must be an array of strings');
    }
    options = { ...options, extensions: [options.extensions] };
  }
  const extensions = new Set(
    (options.extensions ?? DEFAULT_EXTENSIONS).map((ext) => {
      if (typeof ext !== 'string' || ext.length === 0) throw new TypeError('checkWxSources: each extension must be a non-empty string');
      return ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    }),
  );
  const allowList = []
    .concat(options.allowFile || [])
    .concat(options.allowFiles || []);
  const allowEntries = allowList.map(String);

  const collected = [];
  const seen = new Set();
  for (const target of inputs) {
    if (typeof target !== 'string' || target.length === 0) {
      throw new TypeError('checkWxSources: each input must be a non-empty string path');
    }
    collectFilesFromTarget(target, cwd, extensions, collected, seen, true);
  }
  collected.sort((a, b) => a.localeCompare(b));

  const policies = buildRulePolicies(options);
  const summaryByRule = {};
  for (const rule of RULE_INFO) summaryByRule[rule.rule] = 0;

  const violations = [];
  const parseFallbackFiles = [];
  let filesScanned = 0;
  let skippedFiles = 0;

  for (const absFile of collected) {
    if (isFileAllowed(absFile, cwd, allowEntries)) {
      skippedFiles += 1;
      continue;
    }
    filesScanned += 1;
    const source = fs.readFileSync(absFile, 'utf8');
    const relFile = normalizeRelativePath(path.relative(cwd, absFile)) || path.basename(absFile);
    const detailed = analyzeSource(source, relFile, policies);
    for (const v of detailed.violations) {
      summaryByRule[v.rule] = (summaryByRule[v.rule] || 0) + 1;
      violations.push(v);
    }
    if (detailed.meta.parseFallback) {
      parseFallbackFiles.push({ file: relFile, reason: detailed.meta.reason });
    }
  }

  const errorCount = violations.reduce((acc, v) => acc + (v.severity === 'error' ? 1 : 0), 0);
  const warnCount = violations.length - errorCount;
  const scannedNothing = filesScanned === 0;

  return {
    pass: errorCount === 0 && !scannedNothing,
    scannedNothing,
    filesScanned,
    skippedFiles,
    violations,
    summaryByRule,
    errorCount,
    warnCount,
    ruleSeverities: Object.fromEntries(policies.entries()),
    parseFallbackCount: parseFallbackFiles.length,
    parseFallbackFiles,
  };
}

export function parseCheckWxSourcesArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv must be an array');
  const options = {
    inputs: [],
    out: null,
    allowFiles: [],
    strict: false,
    warnOnly: false,
    ruleSeverities: {},
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new Error(`Invalid CLI argument at index ${i}`);
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--strict') {
      options.strict = true;
      continue;
    }
    if (arg === '--warn-only') {
      options.warnOnly = true;
      continue;
    }

    const eq = arg.indexOf('=');
    const flag = eq > 0 && arg.startsWith('--') ? arg.slice(0, eq) : arg;
    if (flag === '--out' || flag === '--allow-file' || flag === '--rules') {
      let value;
      if (eq > 0) value = arg.slice(eq + 1);
      else {
        value = argv[i + 1];
        i += 1;
      }
      if (typeof value !== 'string' || value.length === 0 || (value.startsWith('--') && value !== '--')) {
        throw new Error(`Option ${flag} requires a value`);
      }
      if (flag === '--out') options.out = value;
      else if (flag === '--allow-file') options.allowFiles.push(value);
      else if (flag === '--rules') {
        for (const pair of value.split(',')) {
          if (!pair) continue;
          const colon = pair.indexOf(':');
          const rule = colon === -1 ? pair : pair.slice(0, colon);
          const sevText = colon === -1 ? '' : pair.slice(colon + 1);
          const severity = sevText ? sevText.toLowerCase() : 'off';
          if (!RULE_DEFS.some((r) => r.rule === rule)) {
            throw new Error(`Unknown rule in --rules: ${rule}`);
          }
          if (!['error', 'warn', 'off'].includes(severity)) {
            throw new Error(`Invalid severity in --rules for ${rule}: ${JSON.stringify(sevText)} (expected error|warn|off)`);
          }
          options.ruleSeverities[rule] = severity;
        }
      }
      continue;
    }

    if (arg.startsWith('--') && flag !== '--') {
      throw new Error(`Unknown option: ${arg}`);
    }
    options.inputs.push(arg);
  }

  return options;
}

export function usageText() {
  return [
    'Usage:',
    '  node tools/wx-ir-audit/check-wx-sources.mjs <dir|file>... [options]',
    '',
    'Options:',
    '  --out <path.json>          Write structured JSON report to file',
    '  --allow-file <relPath>     Exclude a known platform shim file (repeatable; exact path or basename)',
    '  --strict                   Promote warn-severity rules (no-wasm-streaming) to error',
    '  --warn-only                Downgrade all rules to warn (report still emitted; exit 0)',
    '  --rules r:sev,...          Override per-rule severity (error|warn|off)',
    '  -h, --help                 Show this help',
    '',
    'Engine: Acorn 8.19.2 AST analysis (module -> script fallback), Acorn tokenizer fallback on incomplete fragments.',
    '',
    'Rules and default severity:',
    ...RULE_INFO.map((r) => `  ${r.rule.padEnd(21)} ${r.severity.padEnd(6)} ${r.label}`),
    '',
    'Static scan only: reports source-pattern violations; a PASS is not wx package, devtools, emulator, or device acceptance.',
    '',
    'Exit codes:',
    '  0  no error-severity violations',
    '  1  error-severity violations found, or the scan covered zero files',
    '  2  invalid CLI arguments or input path errors',
  ].join('\n');
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();

  let opts;
  try {
    opts = parseCheckWxSourcesArgs(argv);
  } catch (err) {
    stderr.write(`[wx-ir-audit] CLI error: ${err.message}\n${usageText()}\n`);
    return EXIT_USAGE_ERROR;
  }

  if (opts.help) {
    stdout.write(`${usageText()}\n`);
    return EXIT_CLEAN;
  }

  if (opts.inputs.length === 0) {
    stderr.write(`[wx-ir-audit] error: at least one file or directory input is required\n\n${usageText()}\n`);
    return EXIT_USAGE_ERROR;
  }

  if (opts.warnOnly) {
    for (const rule of RULE_INFO) {
      if (opts.ruleSeverities[rule.rule] === undefined) opts.ruleSeverities[rule.rule] = 'warn';
    }
  }

  let report;
  try {
    report = checkWxSources({
      inputs: opts.inputs,
      cwd,
      allowFiles: opts.allowFiles,
      strict: opts.strict,
      ruleSeverities: opts.ruleSeverities,
    });
  } catch (err) {
    stderr.write(`[wx-ir-audit] input error: ${err.message}\n`);
    return EXIT_USAGE_ERROR;
  }

  if (opts.out) {
    try {
      const outAbs = path.resolve(cwd, opts.out);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (err) {
      stderr.write(`[wx-ir-audit] failed to write --out ${opts.out}: ${err.message}\n`);
      return EXIT_USAGE_ERROR;
    }
  }

  for (const v of report.violations) {
    const level = v.severity === 'error' ? 'ERROR' : 'WARN ';
    stdout.write(`${v.file}:${v.line}:${v.col} ${level} [${v.rule}] ${v.snippet}\n`);
  }
  if (report.parseFallbackCount > 0) {
    stderr.write(`[wx-ir-audit] info: ${report.parseFallbackCount} file(s) used Acorn tokenizer fallback because full AST parsing failed (reported token violations above; parse fallback itself is non-blocking).\n`);
  }
  if (report.scannedNothing) {
    stdout.write(`[wx-ir-audit] FAIL: no files scanned (filesScanned=0, skipped=${report.skippedFiles}); refusing to report PASS for an empty scan.\n`);
    return EXIT_VIOLATIONS;
  }
  stdout.write(`[wx-ir-audit] ${report.pass ? 'PASS' : 'FAIL'}: filesScanned=${report.filesScanned}, skipped=${report.skippedFiles}, errors=${report.errorCount}, warnings=${report.warnCount}\n`);

  return report.pass ? EXIT_CLEAN : EXIT_VIOLATIONS;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = runCli(process.argv.slice(2));
}
