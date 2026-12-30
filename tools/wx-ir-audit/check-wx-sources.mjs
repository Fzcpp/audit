#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { tokenizer, parse, tokTypes as tt } from './vendor/acorn/acorn.mjs';

export const EXIT_CLEAN = 0;
export const EXIT_VIOLATIONS = 1;
export const EXIT_USAGE_ERROR = 2;

export const REPORT_SCHEMA_VERSION = 'wx-ir-audit-report/1';
export const EVIDENCE_BOUNDARY = 'Static source scan only: PASS means no error-severity configured source patterns matched the scanned files (warn-severity matches and --warn-only downgrades do not block PASS). It is not a wx package build gate, not L1 browser-mock evidence, not L2 H5 plugin preview evidence, not L3 WeChat devtools simulator evidence, and not L4 real-device acceptance (docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md §8.2).';

const DEFAULT_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs']);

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
  {
    rule: 'no-es2019-builtins',
    severity: 'error',
    label: 'ES2018 wx JSVM runtime lacks ES2019+ builtins; the ES2018 syntax gate lowers syntax only',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:104,143-148',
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

function isPropertyKeyOrLabelIdentifier(node, parent, inParamBinding = false) {
  if (inParamBinding) return true;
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
  if (parent.type === 'CatchClause' && parent.param === node) return true;
  if ((parent.type === 'VariableDeclarator' && parent.id === node) || parent.type === 'FunctionDeclaration' || parent.type === 'ClassDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ClassExpression' || parent.type === 'ArrowFunctionExpression') {
    if (parent.id === node || parent.params === node || (Array.isArray(parent.params) && parent.params.includes(node))) return true;
  }
  return false;
}

const INFLATE_NAME_SET = new Set(['inflateSync', 'pako', 'inflateGzip']);
const STREAMING_NAME_SET = new Set(['compileStreaming', 'instantiateStreaming']);

const ES2019_PLUS_GLOBAL_NAMES = new Set([
  'globalThis',
  'BigInt',
  'BigInt64Array',
  'BigUint64Array',
  'AggregateError',
  'WeakRef',
  'FinalizationRegistry',
  'structuredClone',
]);

const ES2019_PLUS_STATIC_MEMBERS = new Map([
  ['Object', new Set(['fromEntries', 'hasOwn', 'groupBy'])],
  ['Promise', new Set(['allSettled', 'any', 'withResolvers', 'try'])],
  ['Array', new Set(['fromAsync'])],
  ['Map', new Set(['groupBy'])],
  ['RegExp', new Set(['escape'])],
  ['Math', new Set(['f16round'])],
  ['Atomics', new Set(['waitAsync'])],
  ['Iterator', new Set(['from', 'concat'])],
]);

const ES2019_PLUS_METHOD_NAMES = new Set([
  'flat',
  'flatMap',
  'trimStart',
  'trimEnd',
  'matchAll',
  'replaceAll',
  'at',
  'findLast',
  'findLastIndex',
  'toReversed',
  'toSorted',
  'toSpliced',
  'with',
  'isWellFormed',
  'toWellFormed',
  'union',
  'intersection',
  'difference',
  'symmetricDifference',
  'isSubsetOf',
  'isSupersetOf',
  'isDisjointFrom',
]);

const BUILTIN_PROTOTYPE_OWNERS = new Set([
  'Array',
  'String',
  'Object',
  'Promise',
  'Map',
  'Set',
  'RegExp',
  'BigInt',
  'Number',
  'Symbol',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
]);

function staticKeyExpressionName(expr) {
  if (!expr) return null;
  if (expr.type === 'Literal' && typeof expr.value === 'string') return expr.value;
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
    const quasisValue = expr.quasis[0].value;
    if (quasisValue && typeof quasisValue.cooked === 'string') return quasisValue.cooked;
    return quasisValue ? quasisValue.raw : null;
  }
  return null;
}

function staticMemberName(member) {
  if (!member || member.type !== 'MemberExpression') return null;
  if (!member.computed && member.property && member.property.type === 'Identifier') return member.property.name;
  if (member.computed) return staticKeyExpressionName(member.property);
  return null;
}

function isFunctionPrototypeMember(node, parent) {
  if (!node || node.type !== 'Identifier' || node.name !== 'Function') return false;
  if (!parent || parent.type !== 'MemberExpression' || parent.object !== node) return false;
  return staticMemberName(parent) === 'prototype';
}

function staticPropertyKeyName(prop) {
  if (!prop || prop.type !== 'Property') return null;
  if (!prop.computed && prop.key && prop.key.type === 'Identifier') return prop.key.name;
  if (prop.computed) return staticKeyExpressionName(prop.key);
  return null;
}

function ruleForHolderMember(holderName, memberName) {
  if (!holderName || !memberName) return null;
  if (GLOBAL_HOLDER_NAMES.has(holderName)) {
    if (memberName === 'eval') return 'no-eval';
    if (memberName === 'Function') return 'no-new-function';
    if (memberName === TD_NAME) return 'no-text-decoder';
    if (memberName === TE_NAME) return 'no-text-encoder';
    if (INFLATE_NAME_SET.has(memberName)) return 'no-runtime-inflate';
    if (ES2019_PLUS_GLOBAL_NAMES.has(memberName)) return 'no-es2019-builtins';
    return null;
  }
  if (holderName === 'WebAssembly' && STREAMING_NAME_SET.has(memberName)) return 'no-wasm-streaming';
  if (holderName === 'zlib' && memberName === 'inflate') return 'no-runtime-inflate';
  const staticMembers = ES2019_PLUS_STATIC_MEMBERS.get(holderName);
  if (staticMembers && staticMembers.has(memberName)) return 'no-es2019-builtins';
  return null;
}

function reportDestructuredBindings(holderIdentifier, pattern, collector) {
  if (!holderIdentifier || holderIdentifier.type !== 'Identifier') return;
  if (!pattern || pattern.type !== 'ObjectPattern') return;
  const holderName = holderIdentifier.name;
  if (!GLOBAL_HOLDER_NAMES.has(holderName) && holderName !== 'WebAssembly' && holderName !== 'zlib' && !ES2019_PLUS_STATIC_MEMBERS.has(holderName)) return;
  for (const prop of pattern.properties || []) {
    const name = staticPropertyKeyName(prop);
    const rule = ruleForHolderMember(holderName, name);
    if (!rule) continue;
    const keyNode = prop.key;
    collector.push(rule, keyNode.loc.start.line, keyNode.loc.start.column + 1, keyNode.start);
  }
}

function isBuiltinPrototypeMember(member) {
  if (!member || member.type !== 'MemberExpression') return false;
  const object = member.object;
  if (!object || object.type !== 'MemberExpression') return false;
  if (staticMemberName(object) !== 'prototype') return false;
  if (!object.object || object.object.type !== 'Identifier') return false;
  return BUILTIN_PROTOTYPE_OWNERS.has(object.object.name);
}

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

function makeLineLookup(source) {
  const lineOffsets = computeLineOffsets(source);
  return (offset) => {
    let lo = 0;
    let hi = lineOffsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineOffsets[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function annotateTokenLines(tokens, source) {
  const lineOf = makeLineLookup(source);
  for (const tok of tokens) {
    tok._line = lineOf(tok.start);
    tok._endLine = lineOf(Math.max(tok.start, tok.end - 1));
  }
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

function bindingFlagForAstChild(node, key) {
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    return key === 'params';
  }
  return node.type === 'CatchClause' && key === 'param';
}

function bindingFlagInPattern(node, key, parentBinding) {
  if (!parentBinding) return false;
  if (node.type === 'ArrayPattern') return key === 'elements';
  if (node.type === 'ObjectPattern') return key === 'properties';
  if (node.type === 'Property') {
    if (key === 'key') return !node.computed;
    if (key === 'value') return true;
    return false;
  }
  if (node.type === 'RestElement') return key === 'argument';
  if (node.type === 'AssignmentPattern') return key === 'left';
  return false;
}

function walkAst(root, policies, collector) {
  const stack = [{ node: root, parent: null, binding: false }];
  while (stack.length > 0) {
    const { node, parent, binding } = stack.pop();
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') continue;

    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = node.callee;
      if (callee && callee.type === 'Identifier') {
        if (callee.name === 'eval' && node.type === 'CallExpression') {
          collector.push('no-eval', callee.loc.start.line, callee.loc.start.column + 1, callee.start);
        } else if (callee.name === 'Function') {
          const atNew = node.type === 'NewExpression';
          const start = atNew ? node.loc.start : callee.loc.start;
          const offset = atNew ? node.start : callee.start;
          collector.push('no-new-function', start.line, start.column + 1, offset);
        }
      } else if (callee && callee.type === 'MemberExpression') {
        const propName = staticMemberName(callee);
        const obj = callee.object;
        if (propName && obj && obj.type === 'Identifier') {
          if (GLOBAL_HOLDER_NAMES.has(obj.name)) {
            if (node.type === 'CallExpression' && propName === 'eval') {
              const loc = callee.property.loc.start;
              collector.push('no-eval', loc.line, loc.column + 1, callee.property.start);
            } else if (propName === 'Function') {
              const atNew = node.type === 'NewExpression';
              const loc = atNew ? node.loc.start : callee.property.loc.start;
              const offset = atNew ? node.start : callee.property.start;
              collector.push('no-new-function', loc.line, loc.column + 1, offset);
            }
          } else if (obj.name === 'WebAssembly' && STREAMING_NAME_SET.has(propName) && node.type === 'CallExpression') {
            const loc = callee.property.loc.start;
            collector.push('no-wasm-streaming', loc.line, loc.column + 1, callee.property.start);
          } else if (obj.name === 'zlib' && propName === 'inflate' && node.type === 'CallExpression') {
            const loc = callee.loc.start;
            collector.push('no-runtime-inflate', loc.line, loc.column + 1, node.start);
          }
        }
      }
    } else if (node.type === 'ImportExpression') {
      collector.push('no-dynamic-import', node.loc.start.line, node.loc.start.column + 1, node.start);
    } else if (node.type === 'MemberExpression') {
      const propName = staticMemberName(node);
      if (propName && node.object && node.object.type === 'Identifier') {
        const holderName = node.object.name;
        if (GLOBAL_HOLDER_NAMES.has(holderName) || ES2019_PLUS_STATIC_MEMBERS.has(holderName)) {
          const rule = ruleForHolderMember(holderName, propName);
          if (rule) {
            const prop = node.property;
            const isNewCallee = parent && parent.type === 'NewExpression' && parent.callee === node;
            if (!(isNewCallee && rule === 'no-new-function')) {
              collector.push(rule, prop.loc.start.line, prop.loc.start.column + 1, prop.start);
            }
          }
        }
      }
      if (propName && ES2019_PLUS_METHOD_NAMES.has(propName)) {
        const isCallCallee = parent && parent.type === 'CallExpression' && parent.callee === node;
        if (isCallCallee || isBuiltinPrototypeMember(node)) {
          const prop = node.property;
          collector.push('no-es2019-builtins', prop.loc.start.line, prop.loc.start.column + 1, prop.start);
        }
      }
    } else if (node.type === 'VariableDeclarator') {
      if (node.id && node.id.type === 'ObjectPattern' && node.init && node.init.type === 'Identifier') {
        reportDestructuredBindings(node.init, node.id, collector);
      }
    } else if (node.type === 'AssignmentExpression' && node.operator === '=') {
      if (node.left && node.left.type === 'ObjectPattern' && node.right && node.right.type === 'Identifier') {
        reportDestructuredBindings(node.right, node.left, collector);
      }
    } else if (node.type === 'Identifier' && !isPropertyKeyOrLabelIdentifier(node, parent, binding)) {
      const isMemberProperty = parent && parent.type === 'MemberExpression' && parent.property === node && !parent.computed;
      if (!isMemberProperty) {
        const name = node.name;
        const isCallCallee = parent && parent.type === 'CallExpression' && parent.callee === node;
        const isNewCallee = parent && parent.type === 'NewExpression' && parent.callee === node;
        if (name === 'eval' && !isCallCallee) {
          collector.push('no-eval', node.loc.start.line, node.loc.start.column + 1, node.start);
        } else if (name === 'Function' && !isCallCallee && !isNewCallee && !isFunctionPrototypeMember(node, parent)) {
          collector.push('no-new-function', node.loc.start.line, node.loc.start.column + 1, node.start);
        } else if (name === TD_NAME) {
          collector.push('no-text-decoder', node.loc.start.line, node.loc.start.column + 1, node.start);
        } else if (name === TE_NAME) {
          collector.push('no-text-encoder', node.loc.start.line, node.loc.start.column + 1, node.start);
        } else if (INFLATE_NAME_SET.has(name)) {
          collector.push('no-runtime-inflate', node.loc.start.line, node.loc.start.column + 1, node.start);
        } else if (ES2019_PLUS_GLOBAL_NAMES.has(name)) {
          collector.push('no-es2019-builtins', node.loc.start.line, node.loc.start.column + 1, node.start);
        }
      }
    } else if (node.type === 'Property' && parent && parent.type === 'ObjectExpression' && !node.computed && node.shorthand && node.key.type === 'Identifier') {
      if (INFLATE_NAME_SET.has(node.key.name)) {
        collector.push('no-runtime-inflate', node.key.loc.start.line, node.key.loc.start.column + 1, node.key.start);
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
      const value = node[key];
      const childBinding = bindingFlagForAstChild(node, key) || bindingFlagInPattern(node, key, binding);
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i -= 1) {
          const child = value[i];
          if (child && typeof child === 'object' && typeof child.type === 'string') stack.push({ node: child, parent: node, binding: childBinding });
        }
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        stack.push({ node: value, parent: node, binding: childBinding });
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

function isKeywordToken(t, keyword) {
  return Boolean(t && t.type && t.type.keyword === keyword);
}

const OBJECT_LITERAL_PRECEDER_TYPES = new Set([
  tt.eq, tt.assign, tt.comma, tt.parenL, tt.bracketL, tt.question, tt.ellipsis,
  tt.plusMin, tt.star, tt.slash, tt.modulo, tt.starstar, tt.logicalOR, tt.logicalAND,
  tt.coalesce, tt.bitwiseOR, tt.bitwiseXOR, tt.bitwiseAND, tt.equality, tt.relational,
  tt.bitShift, tt.prefix,
]);
const OBJECT_LITERAL_PRECEDER_KEYWORDS = new Set([
  'return', 'throw', 'typeof', 'void', 'delete', 'new', 'in', 'instanceof', 'case', 'default',
]);
const CLASS_HEADER_TERMINATOR_KEYWORDS = new Set([
  'var', 'const', 'function', 'return', 'if', 'while', 'for', 'switch', 'try', 'throw', 'do',
  'with', 'break', 'continue', 'export', 'import', 'debugger',
]);
const MEMBER_MODIFIER_NAMES = new Set([
  'static', 'async', 'get', 'set', 'public', 'private', 'protected', 'readonly', 'abstract',
  'override', 'declare', 'accessor',
]);

function tokenKeyword(t) {
  return t && t.type ? t.type.keyword : undefined;
}

function findEnclosingParenOpen(tokens, i) {
  let depth = 0;
  for (let j = i - 1; j >= 0; j -= 1) {
    const t = tokens[j];
    if (t.type === tt.parenR) depth += 1;
    else if (t.type === tt.parenL) {
      if (depth === 0) return j;
      depth -= 1;
    }
  }
  return -1;
}

function isTernaryColon(tokens, colonIdx, contextAt) {
  if (contextAt[colonIdx] === 'object' || contextAt[colonIdx] === 'template') return true;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let j = colonIdx - 1; j >= 0; j -= 1) {
    const t = tokens[j];
    const ty = t.type;
    if (ty === tt.parenR) paren += 1;
    else if (ty === tt.parenL) {
      if (paren === 0) return false;
      paren -= 1;
    } else if (ty === tt.bracketR) bracket += 1;
    else if (ty === tt.bracketL) {
      if (bracket === 0) return false;
      bracket -= 1;
    } else if (ty === tt.braceR) brace += 1;
    else if (ty === tt.braceL) {
      if (brace === 0) return false;
      brace -= 1;
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (ty === tt.question) return true;
      if (ty === tt.colon || ty === tt.semi || ty === tt.comma) return false;
      const kw = tokenKeyword(t);
      if (kw === 'case' || kw === 'default' || kw === 'return' || kw === 'throw') return false;
    }
  }
  return false;
}

function classifyBraceContext(tokens, i, contextAt) {
  const prev = i > 0 ? tokens[i - 1] : null;
  if (!prev) return 'block';
  const type = prev.type;
  if (type === tt.colon) return isTernaryColon(tokens, i - 1, contextAt) ? 'object' : 'block';
  if (type === tt.dollarBraceL) return 'object';
  if (OBJECT_LITERAL_PRECEDER_TYPES.has(type)) return 'object';
  const kw = tokenKeyword(prev);
  if (kw) return OBJECT_LITERAL_PRECEDER_KEYWORDS.has(kw) ? 'object' : 'block';
  if (type === tt.name && (prev.value === 'yield' || prev.value === 'await' || prev.value === 'of')) return 'object';
  return 'block';
}

function computeTokenBraceContexts(tokens) {
  const contextAt = new Array(tokens.length).fill(null);
  const stack = [];
  const pendingClasses = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    contextAt[i] = stack.length > 0 ? stack[stack.length - 1] : null;
    const type = t.type;
    if (type === tt.parenL) { parenDepth += 1; continue; }
    if (type === tt.parenR) { parenDepth = Math.max(0, parenDepth - 1); continue; }
    if (type === tt.bracketL) { bracketDepth += 1; continue; }
    if (type === tt.bracketR) { bracketDepth = Math.max(0, bracketDepth - 1); continue; }
    if (type === tt.dollarBraceL) { stack.push('template'); continue; }
    if (type === tt.braceR) {
      if (stack.length > 0) stack.pop();
      continue;
    }
    if (tokenKeyword(t) === 'class') {
      const prev = i > 0 ? tokens[i - 1] : null;
      const next = i + 1 < tokens.length ? tokens[i + 1] : null;
      const nextIsMemberKey = next && (next.type === tt.colon || next.type === tt.braceR || next.type === tt.comma || next.type === tt.semi);
      if (!isDotToken(prev) && !nextIsMemberKey) pendingClasses.push({ parenDepth, bracketDepth });
      continue;
    }
    if (type === tt.braceL) {
      const top = pendingClasses.length > 0 ? pendingClasses[pendingClasses.length - 1] : null;
      if (top && top.parenDepth === parenDepth && top.bracketDepth === bracketDepth) {
        pendingClasses.pop();
        stack.push('class');
      } else {
        stack.push(classifyBraceContext(tokens, i, contextAt));
      }
      continue;
    }
    if (pendingClasses.length > 0 && (type === tt.semi || type === tt.eq || CLASS_HEADER_TERMINATOR_KEYWORDS.has(tokenKeyword(t)))) {
      for (let k = pendingClasses.length - 1; k >= 0; k -= 1) {
        if (pendingClasses[k].parenDepth === parenDepth && pendingClasses[k].bracketDepth === bracketDepth) pendingClasses.splice(k, 1);
      }
    }
  }
  return contextAt;
}

function memberStartIndex(tokens, idx) {
  let start = idx;
  while (start > 0) {
    const p = tokens[start - 1];
    if (p.type === tt.star) { start -= 1; continue; }
    if (p.type === tt.name && MEMBER_MODIFIER_NAMES.has(String(p.value))) { start -= 1; continue; }
    break;
  }
  return start;
}

function isMemberBoundary(before, firstTok, ctx) {
  if (!before) return false;
  if (before.type === tt.braceL) return true;
  if (before.type === tt.comma) return ctx === 'object';
  if (before.type === tt.semi || before.type === tt.braceR) return ctx === 'class';
  if (ctx === 'class' && before._endLine !== undefined && firstTok && firstTok._line !== undefined && before._endLine < firstTok._line) return true;
  return false;
}

function isStatementStartBefore(tokens, i) {
  const prev = i > 0 ? tokens[i - 1] : null;
  if (!prev) return true;
  if (prev.type === tt.braceL || prev.type === tt.braceR || prev.type === tt.semi || prev.type === tt.colon) return true;
  const t = tokens[i];
  if (prev._endLine !== undefined && t._line !== undefined && prev._endLine < t._line) return true;
  return false;
}

function isDeclarationKeywordToken(t) {
  if (!t) return false;
  const kw = tokenKeyword(t);
  if (kw === 'var' || kw === 'const') return true;
  return t.type === tt.name && String(t.value) === 'let';
}

function isParamListParen(tokens, openIdx, contextAt) {
  const closeIdx = matchParenClose(tokens, openIdx);
  if (closeIdx === -1) return false;
  const after = tokens[closeIdx + 1];
  if (!after) return false;
  if (after.type === tt.arrow) return true;
  const before = openIdx > 0 ? tokens[openIdx - 1] : null;
  if (isKeywordToken(before, 'catch')) return true;
  if (after.type !== tt.braceL) return false;
  if (isKeywordToken(before, 'function')) return true;
  if (before && before.type === tt.star && openIdx >= 2 && isKeywordToken(tokens[openIdx - 2], 'function')) return true;
  if (before && before.type === tt.name) {
    const nameIdx = openIdx - 1;
    const nameBefore = nameIdx > 0 ? tokens[nameIdx - 1] : null;
    if (isKeywordToken(nameBefore, 'function')) return true;
    if (nameBefore && nameBefore.type === tt.star && nameIdx >= 2 && isKeywordToken(tokens[nameIdx - 2], 'function')) return true;
    const ctx = contextAt[nameIdx];
    if (ctx === 'class' || ctx === 'object') {
      const start = memberStartIndex(tokens, nameIdx);
      const boundaryBefore = start > 0 ? tokens[start - 1] : null;
      if (isMemberBoundary(boundaryBefore, tokens[start], ctx)) return true;
    }
  }
  return false;
}

function findMatchingCloseInRange(tokens, openIdx, endIdx) {
  const stack = [];
  for (let j = openIdx; j < endIdx; j += 1) {
    const ty = tokens[j].type;
    if (ty === tt.parenL) stack.push(tt.parenR);
    else if (ty === tt.bracketL) stack.push(tt.bracketR);
    else if (ty === tt.braceL || ty === tt.dollarBraceL) stack.push(tt.braceR);
    else if (ty === tt.parenR || ty === tt.bracketR || ty === tt.braceR) {
      if (stack.length === 0 || stack[stack.length - 1] !== ty) return -1;
      stack.pop();
      if (stack.length === 0) return j;
    }
  }
  return -1;
}

function skipInitializerExpression(tokens, startIdx, endIdx) {
  let depth = 0;
  for (let j = startIdx; j < endIdx; j += 1) {
    const ty = tokens[j].type;
    if (ty === tt.parenL || ty === tt.bracketL || ty === tt.braceL || ty === tt.dollarBraceL) depth += 1;
    else if (ty === tt.parenR || ty === tt.bracketR || ty === tt.braceR) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ty === tt.comma) return j;
  }
  return endIdx;
}

function collectParameterBindingIndices(tokens, openIdx, closeIdx) {
  const bindings = new Set();

  const parseBindingTarget = (j, endIdx) => {
    if (j >= endIdx) return -1;
    const t = tokens[j];
    if (t.type === tt.name) {
      bindings.add(j);
      return j + 1;
    }
    if (t.type === tt.bracketL) {
      const close = findMatchingCloseInRange(tokens, j, endIdx);
      if (close === -1) return -1;
      let k = j + 1;
      while (k < close) {
        if (tokens[k].type === tt.comma) { k += 1; continue; }
        if (tokens[k].type === tt.ellipsis) k = parseBindingTarget(k + 1, close);
        else k = parseBindingElement(k, close);
        if (k < 0) return -1;
        if (k < close && tokens[k].type === tt.comma) { k += 1; continue; }
        if (k === close) break;
        return -1;
      }
      return close + 1;
    }
    if (t.type === tt.braceL) {
      const close = findMatchingCloseInRange(tokens, j, endIdx);
      if (close === -1) return -1;
      let k = j + 1;
      while (k < close) {
        if (tokens[k].type === tt.comma) { k += 1; continue; }
        if (tokens[k].type === tt.ellipsis) {
          k = parseBindingTarget(k + 1, close);
          if (k < 0) return -1;
        } else if (tokens[k].type === tt.bracketL) {
          const keyClose = findMatchingCloseInRange(tokens, k, close);
          if (keyClose === -1 || keyClose + 1 >= close || tokens[keyClose + 1].type !== tt.colon) return -1;
          k = parseBindingElement(keyClose + 2, close);
          if (k < 0) return -1;
        } else {
          const keyIdx = k;
          const keyIsName = tokens[keyIdx].type === tt.name;
          k += 1;
          if (k < close && tokens[k].type === tt.colon) {
            k = parseBindingElement(k + 1, close);
            if (k < 0) return -1;
          } else if (k < close && tokens[k].type === tt.eq) {
            if (keyIsName) bindings.add(keyIdx);
            k = skipInitializerExpression(tokens, k + 1, close);
          } else if (k === close || tokens[k].type === tt.comma) {
            if (keyIsName) bindings.add(keyIdx);
          } else {
            return -1;
          }
        }
        if (k < close && tokens[k].type === tt.comma) { k += 1; continue; }
        if (k === close) break;
        return -1;
      }
      return close + 1;
    }
    return -1;
  };

  const parseBindingElement = (j, endIdx) => {
    if (j >= endIdx) return -1;
    let k = tokens[j].type === tt.ellipsis ? parseBindingTarget(j + 1, endIdx) : parseBindingTarget(j, endIdx);
    if (k < 0) return -1;
    if (k < endIdx && tokens[k].type === tt.eq) k = skipInitializerExpression(tokens, k + 1, endIdx);
    return k;
  };

  let k = openIdx + 1;
  while (k < closeIdx) {
    k = parseBindingElement(k, closeIdx);
    if (k < 0) return null;
    if (k < closeIdx) {
      if (tokens[k].type !== tt.comma) return null;
      k += 1;
    }
  }
  return k === closeIdx ? bindings : null;
}

function isParameterBindingToken(tokens, i, contextAt) {
  const next = i + 1 < tokens.length ? tokens[i + 1] : null;
  if (next && next.type === tt.arrow) return true;
  if (i === 0) return false;
  const openIdx = findEnclosingParenOpen(tokens, i);
  if (openIdx === -1) return false;
  if (!isParamListParen(tokens, openIdx, contextAt)) return false;
  const closeIdx = matchParenClose(tokens, openIdx);
  if (closeIdx === -1 || i >= closeIdx) return false;
  const bindings = collectParameterBindingIndices(tokens, openIdx, closeIdx);
  return Boolean(bindings && bindings.has(i));
}

function isMethodOrPropertyKeyToken(tokens, i, contextAt) {
  const N = tokens.length;
  const prev = i > 0 ? tokens[i - 1] : null;
  const next = i + 1 < N ? tokens[i + 1] : null;
  const ctx = contextAt[i];

  if (next && next.type === tt.colon) {
    if (isKeywordToken(prev, 'case') || (prev && prev.type === tt.question)) return false;
    if (ctx === 'object' || ctx === 'class') return true;
    return isStatementStartBefore(tokens, i);
  }
  if (isKeywordToken(prev, 'function') || isKeywordToken(prev, 'class')) return true;
  if (isKeywordToken(prev, 'break') || isKeywordToken(prev, 'continue')) return true;
  if (prev && prev.type === tt.star && i >= 2 && isKeywordToken(tokens[i - 2], 'function')) return true;
  if (isDeclarationKeywordToken(prev)) return true;

  if (ctx === 'class' || ctx === 'object') {
    const start = memberStartIndex(tokens, i);
    const before = start > 0 ? tokens[start - 1] : null;
    if (isMemberBoundary(before, tokens[start], ctx)) {
      if (next && next.type === tt.parenL) {
        const closeIdx = matchParenClose(tokens, i + 1);
        const afterClose = closeIdx !== -1 ? tokens[closeIdx + 1] : null;
        if (afterClose && afterClose.type === tt.braceL) return true;
      }
      if (ctx === 'class' && (!next || next.type === tt.eq || next.type === tt.semi || next.type === tt.braceR)) return true;
    }
  }
  return false;
}

function readStaticMemberAfter(tokens, i) {
  const next = tokens[i + 1];
  if (!next) return null;
  let openIdx = -1;
  if (next.type === tt.bracketL) openIdx = i + 1;
  else if (isDotToken(next) && tokens[i + 2] && tokens[i + 2].type === tt.bracketL) openIdx = i + 2;
  if (openIdx !== -1) {
    const lit = tokens[openIdx + 1];
    const close = tokens[openIdx + 2];
    if (lit && lit.type === tt.string && close && close.type === tt.bracketR) {
      return { name: String(lit.value), propIndex: openIdx + 1, endIndex: openIdx + 2 };
    }
    return null;
  }
  if (isDotToken(next)) {
    const prop = tokens[i + 2];
    if (prop && (prop.type === tt.name || (prop.type && typeof prop.type.keyword === 'string'))) {
      const name = prop.type === tt.name ? String(prop.value) : prop.type.keyword;
      return { name, propIndex: i + 2, endIndex: i + 2 };
    }
  }
  return null;
}

function isCallStartAt(tokens, idx) {
  const t = tokens[idx];
  if (!t) return false;
  if (t.type === tt.parenL) return true;
  return isDotToken(t) && Boolean(tokens[idx + 1] && tokens[idx + 1].type === tt.parenL);
}

function walkTokens(tokens, policies, collector, source) {
  const N = tokens.length;
  const consumed = new Set();
  annotateTokenLines(tokens, source);
  const contextAt = computeTokenBraceContexts(tokens);
  for (let i = 0; i < N; i += 1) {
    if (consumed.has(i)) continue;
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < N ? tokens[i + 1] : null;

    if (t.type === tt.name) {
      const name = String(t.value);
      const afterDot = isDotToken(prev);

      if (!afterDot && GLOBAL_HOLDER_NAMES.has(name)) {
        const member = readStaticMemberAfter(tokens, i);
        if (member) {
          consumed.add(member.propIndex);
          const propToken = tokens[member.propIndex];
          const rule = ruleForHolderMember(name, member.name);
          if (rule) {
            const prevIsNew = prev && prev.type.keyword === 'new';
            if (rule === 'no-new-function' && prevIsNew) {
              collector.pushAtOffset(rule, prev.start);
            } else {
              collector.pushAtOffset(rule, propToken.start);
            }
          }
        }
        if (name === 'globalThis' && !isMethodOrPropertyKeyToken(tokens, i, contextAt) && !isParameterBindingToken(tokens, i, contextAt)) {
          collector.pushAtOffset('no-es2019-builtins', t.start);
        }
        continue;
      }

      if (!afterDot && ES2019_PLUS_STATIC_MEMBERS.has(name)) {
        const member = readStaticMemberAfter(tokens, i);
        if (member) {
          const rule = ruleForHolderMember(name, member.name);
          if (rule) {
            consumed.add(member.propIndex);
            collector.pushAtOffset(rule, tokens[member.propIndex].start);
          }
        }
        continue;
      }

      if (!afterDot && (name === 'WebAssembly' || name === 'zlib')) {
        const member = readStaticMemberAfter(tokens, i);
        if (member) {
          consumed.add(member.propIndex);
          const propToken = tokens[member.propIndex];
          if (isCallStartAt(tokens, member.endIndex + 1)) {
            const rule = ruleForHolderMember(name, member.name);
            if (rule === 'no-wasm-streaming') {
              collector.pushAtOffset(rule, propToken.start);
            } else if (rule === 'no-runtime-inflate') {
              collector.pushAtOffset(rule, t.start);
            }
          }
        }
        continue;
      }

      if (afterDot && name === 'prototype' && i >= 2) {
        const owner = tokens[i - 2];
        if (owner && owner.type === tt.name && BUILTIN_PROTOTYPE_OWNERS.has(String(owner.value))) {
          const member = readStaticMemberAfter(tokens, i);
          if (member && ES2019_PLUS_METHOD_NAMES.has(member.name)) {
            consumed.add(member.propIndex);
            collector.pushAtOffset('no-es2019-builtins', tokens[member.propIndex].start);
          }
        }
      }

      if (afterDot && ES2019_PLUS_METHOD_NAMES.has(name) && isCallStartAt(tokens, i + 1)) {
        collector.pushAtOffset('no-es2019-builtins', t.start);
        continue;
      }

      if (name === 'eval') {
        if (afterDot || isMethodOrPropertyKeyToken(tokens, i, contextAt) || isParameterBindingToken(tokens, i, contextAt)) continue;
        collector.pushAtOffset('no-eval', t.start);
        continue;
      }

      if (name === 'Function') {
        if (afterDot) continue;
        if (readStaticMemberAfter(tokens, i)?.name === 'prototype') continue;
        const prevIsNew = prev && prev.type.keyword === 'new';
        if (prevIsNew) {
          collector.pushAtOffset('no-new-function', prev.start);
          continue;
        }
        if (isMethodOrPropertyKeyToken(tokens, i, contextAt) || isParameterBindingToken(tokens, i, contextAt)) continue;
        collector.pushAtOffset('no-new-function', t.start);
        continue;
      }

      if (name === TD_NAME || name === TE_NAME) {
        if (afterDot || isMethodOrPropertyKeyToken(tokens, i, contextAt) || isParameterBindingToken(tokens, i, contextAt)) continue;
        collector.pushAtOffset(name === TD_NAME ? 'no-text-decoder' : 'no-text-encoder', t.start);
        continue;
      }

      if (INFLATE_NAME_SET.has(name)) {
        if (afterDot || isMethodOrPropertyKeyToken(tokens, i, contextAt) || isParameterBindingToken(tokens, i, contextAt)) continue;
        collector.pushAtOffset('no-runtime-inflate', t.start);
        continue;
      }

      if (ES2019_PLUS_GLOBAL_NAMES.has(name)) {
        if (afterDot || isMethodOrPropertyKeyToken(tokens, i, contextAt) || isParameterBindingToken(tokens, i, contextAt)) continue;
        collector.pushAtOffset('no-es2019-builtins', t.start);
        continue;
      }
    } else if (t.type && typeof t.type.keyword === 'string' && isDotToken(prev)) {
      if (ES2019_PLUS_METHOD_NAMES.has(t.type.keyword) && isCallStartAt(tokens, i + 1)) {
        collector.pushAtOffset('no-es2019-builtins', t.start);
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
  walkTokens(stream.tokens, policies, collector, sourceText);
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

function makeInputError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function safeRealpath(abs) {
  const real = realpathNativeOrNull(abs);
  return real !== null ? real : path.resolve(abs);
}

function addCollectedFile(absFile, extensions, out, seen, isExplicitFile) {
  if (!isExplicitFile && !extensions.has(path.extname(absFile).toLowerCase())) return;
  const key = safeRealpath(absFile);
  if (seen.has(key)) return;
  seen.add(key);
  out.push(path.resolve(absFile));
}

function collectFilesFromTarget(target, cwd, extensions, out, seen, isExplicitFile, visitedDirs) {
  const abs = path.resolve(cwd, target);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    throw makeInputError(`wx-ir-audit: target not found or unreadable: ${target} (${err.code || err.message})`, 'WX_AUDIT_TARGET_NOT_FOUND');
  }

  if (stat.isDirectory()) {
    const realDir = safeRealpath(abs);
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      throw makeInputError(`wx-ir-audit: directory not readable: ${target} (${err.code || err.message})`, 'WX_AUDIT_TARGET_NOT_FOUND');
    }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const child = path.join(abs, ent.name);
      if (ent.isDirectory()) {
        collectFilesFromTarget(child, cwd, extensions, out, seen, false, visitedDirs);
      } else if (ent.isSymbolicLink()) {
        let childStat;
        try {
          childStat = fs.statSync(child);
        } catch (err) {
          const relChild = normalizeRelativePath(path.relative(cwd, child)) || child;
          throw makeInputError(`wx-ir-audit: unreadable symlink entry: ${relChild} (${err.code || err.message})`, 'WX_AUDIT_ENTRY_UNREADABLE');
        }
        if (childStat.isDirectory()) {
          collectFilesFromTarget(child, cwd, extensions, out, seen, false, visitedDirs);
        } else if (childStat.isFile()) {
          addCollectedFile(child, extensions, out, seen, false);
        }
      } else if (ent.isFile()) {
        addCollectedFile(child, extensions, out, seen, false);
      }
    }
    return;
  }

  if (stat.isFile()) {
    addCollectedFile(abs, extensions, out, seen, isExplicitFile);
    return;
  }

  throw makeInputError(`wx-ir-audit: input is neither a regular file nor a directory: ${target}`, 'WX_AUDIT_UNSUPPORTED_TARGET');
}

function normalizeAllowEntries(options) {
  const entries = [];
  for (const key of ['allowFile', 'allowFiles']) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    const list = Array.isArray(value) ? value : [value];
    for (const entry of list) {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw new TypeError(`checkWxSources: ${key} entries must be non-empty strings`);
      }
      entries.push(entry);
    }
  }
  return entries;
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
  let inputs;
  if (options.inputs !== undefined) inputs = options.inputs;
  else if (options.files !== undefined) inputs = options.files;
  else if (options.paths !== undefined) inputs = options.paths;
  else if (options.targets !== undefined) inputs = options.targets;
  else if (options.input !== undefined) inputs = [options.input];
  else if (options.dir !== undefined) inputs = [options.dir];
  if (typeof inputs === 'string') inputs = [inputs];
  if (!Array.isArray(inputs)) {
    if (inputs !== undefined) throw new TypeError('checkWxSources: inputs must be a string, array of strings, or omitted');
    throw makeInputError('checkWxSources: expected non-empty inputs (file paths or directories)', 'WX_AUDIT_EMPTY_INPUT');
  }
  if (inputs.length === 0) {
    throw makeInputError('checkWxSources: expected non-empty inputs (file paths or directories)', 'WX_AUDIT_EMPTY_INPUT');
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
  const allowEntries = normalizeAllowEntries(options);

  const collected = [];
  const seen = new Set();
  const visitedDirs = new Set();
  for (const target of inputs) {
    if (typeof target !== 'string' || target.length === 0) {
      throw new TypeError('checkWxSources: each input must be a non-empty string path');
    }
    collectFilesFromTarget(target, cwd, extensions, collected, seen, true, visitedDirs);
  }
  collected.sort((a, b) => a.localeCompare(b));

  const policies = buildRulePolicies(options);
  const summaryByRule = {};
  for (const rule of RULE_INFO) summaryByRule[rule.rule] = 0;

  const violations = [];
  const parseFallbackFiles = [];
  const excludedFiles = [];
  let filesScanned = 0;
  let skippedFiles = 0;

  for (const absFile of collected) {
    const relFile = normalizeRelativePath(path.relative(cwd, absFile)) || path.basename(absFile);
    if (isFileAllowed(absFile, cwd, allowEntries)) {
      skippedFiles += 1;
      excludedFiles.push(relFile);
      continue;
    }
    filesScanned += 1;
    let source;
    try {
      source = fs.readFileSync(absFile, 'utf8');
    } catch (err) {
      throw makeInputError(`wx-ir-audit: failed to read source file: ${relFile} (${err.code || err.message})`, 'WX_AUDIT_READ_ERROR');
    }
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
  const filesAstParsed = filesScanned - parseFallbackFiles.length;

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: 'wx-ir-audit/check-wx-sources',
    evidenceClass: 'static-source-scan',
    staticScanOnly: true,
    wxPlatformAcceptance: false,
    wxEvidenceTiers: [],
    evidenceBoundary: EVIDENCE_BOUNDARY,
    pass: errorCount === 0 && !scannedNothing,
    scannedNothing,
    inputs: inputs.slice(),
    extensions: [...extensions],
    filesMatched: collected.length,
    filesScanned,
    filesAstParsed,
    skippedFiles,
    excludedFiles,
    violations,
    summaryByRule,
    errorCount,
    warnCount,
    ruleSeverities: Object.fromEntries(policies.entries()),
    parseFallbackCount: parseFallbackFiles.length,
    parseFallbackFiles,
    parseCoverage: filesScanned === 0 ? 'none' : parseFallbackFiles.length === 0 ? 'full-ast' : 'partial-tokenizer-fallback',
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
    force: false,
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
    if (arg === '--force') {
      options.force = true;
      continue;
    }

    const eq = arg.indexOf('=');
    const hasEq = eq > 0 && arg.startsWith('--');
    const flag = hasEq ? arg.slice(0, eq) : arg;
    if (flag === '--out' || flag === '--allow-file' || flag === '--rules') {
      let value;
      if (hasEq) value = arg.slice(eq + 1);
      else {
        value = argv[i + 1];
        i += 1;
      }
      if (typeof value !== 'string' || value.length === 0 || value === '--' || (!hasEq && value.startsWith('--'))) {
        throw new Error(`Option ${flag} requires a value`);
      }
      if (flag === '--out') {
        if (options.out !== null) throw new Error('Option --out may be specified only once');
        options.out = value;
      } else if (flag === '--allow-file') options.allowFiles.push(value);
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
    '  --out <path.json>          Write structured JSON report to file (refuses to overwrite existing files unless --force)',
    '  --force                    Allow --out to overwrite an existing report file (never input source files)',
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
    'Static scan only (evidenceClass=static-source-scan, staticScanOnly=true, wxPlatformAcceptance=false): a PASS means no error-severity configured source patterns matched (warn matches and --warn-only downgrades still PASS); it is not wx package, L1 mock, L2 H5 plugin, L3 devtools simulator, or L4 device acceptance.',
    'Output safety: --out refuses to overwrite existing files unless --force and never writes over scanned input files (including symlink/junction/hardlink aliases), nor scanned-extension outputs inside scanned input directories; use a temp directory for trial runs.',
    '',
    'Exit codes:',
    '  0  no error-severity violations',
    '  1  error-severity violations found, or the scan covered zero files',
    '  2  invalid CLI arguments, input path errors, or unsafe --out paths',
  ].join('\n');
}

function pathIsInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function realpathNativeOrNull(absPath) {
  try {
    return fs.realpathSync.native(absPath);
  } catch {
    try {
      return fs.realpathSync(absPath);
    } catch {
      return null;
    }
  }
}

function canonicalizeOutputPath(absPath, depth = 0) {
  const resolved = path.resolve(absPath);
  if (depth > 40) return resolved;
  let lstat = null;
  try {
    lstat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
  }
  if (lstat) {
    const real = realpathNativeOrNull(resolved);
    if (real) return real;
    if (lstat.isSymbolicLink()) {
      try {
        const linkTarget = fs.readlinkSync(resolved);
        const targetAbs = path.resolve(path.dirname(resolved), linkTarget);
        return canonicalizeOutputPath(targetAbs, depth + 1);
      } catch {
        return resolved;
      }
    }
    return resolved;
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  return path.join(canonicalizeOutputPath(parent, depth + 1), path.basename(resolved));
}

// Identity stats must be read with { bigint: true }: on Windows 64-bit NTFS file
// IDs exceed Number.MAX_SAFE_INTEGER, so number stats round distinct files to the
// same ino and the hardlink guard falsely flags unrelated files.
export function isSameFileIdentity(statA, statB) {
  if (!statA || !statB) return false;
  if (typeof statA.ino !== 'bigint' || typeof statB.ino !== 'bigint') return false;
  if (statA.ino === 0n || statB.ino === 0n) return false;
  return statA.dev === statB.dev && statA.ino === statB.ino;
}

function collectInputFileTargets(inputs, cwd) {
  const out = [];
  const seen = new Set();
  const visitedDirs = new Set();
  const extensions = new Set(DEFAULT_EXTENSIONS);
  for (const input of inputs) {
    if (typeof input !== 'string' || input.length === 0) continue;
    try {
      collectFilesFromTarget(input, cwd, extensions, out, seen, true, visitedDirs);
    } catch {
      // Missing/unreadable inputs are surfaced as input errors by checkWxSources.
    }
  }
  return out;
}

function resolveOutputTarget(outArg, inputs, cwd, force) {
  const outAbs = path.resolve(cwd, outArg);
  let outStat = null;
  try {
    outStat = fs.statSync(outAbs, { bigint: true });
  } catch (err) {
    if (err.code !== 'ENOENT') return { error: `cannot inspect --out path ${outArg} (${err.code || err.message})` };
  }
  if (outStat && outStat.isDirectory()) return { error: `--out path is a directory: ${outArg}` };
  if (outStat && !outStat.isFile()) return { error: `--out path is not a regular file: ${outArg}` };

  let outCanonical;
  try {
    outCanonical = canonicalizeOutputPath(outAbs);
  } catch (err) {
    return { error: `cannot inspect --out path ${outArg} (${err.code || err.message})` };
  }

  const refuseSource = (label) => ({ error: `refusing to write --out over input source file: ${label}` });

  for (const input of inputs) {
    if (typeof input !== 'string' || input.length === 0) continue;
    const inAbs = path.resolve(cwd, input);
    let inStat;
    try {
      inStat = fs.statSync(inAbs, { bigint: true });
    } catch {
      continue;
    }
    const inReal = safeRealpath(inAbs);
    if (inStat.isFile()) {
      if (outAbs === inAbs || outCanonical === inReal || outCanonical === inAbs) return refuseSource(input);
      if (outStat && isSameFileIdentity(outStat, inStat)) return refuseSource(input);
    } else if (inStat.isDirectory()) {
      const inside = pathIsInside(inAbs, outAbs)
        || pathIsInside(inReal, outCanonical)
        || pathIsInside(inAbs, outCanonical)
        || pathIsInside(inReal, outAbs);
      if (inside) {
        const outExt = path.extname(outAbs).toLowerCase();
        const canonicalExt = path.extname(outCanonical).toLowerCase();
        if (DEFAULT_EXTENSIONS.includes(outExt) || DEFAULT_EXTENSIONS.includes(canonicalExt)) {
          return { error: `refusing to write --out inside scanned input directory with a scanned extension: ${outArg}` };
        }
      }
    }
  }

  if (outStat) {
    for (const fileAbs of collectInputFileTargets(inputs, cwd)) {
      let fileStat;
      try {
        fileStat = fs.statSync(fileAbs, { bigint: true });
      } catch {
        continue;
      }
      if (!fileStat.isFile()) continue;
      const relFile = normalizeRelativePath(path.relative(cwd, fileAbs)) || fileAbs;
      if (outAbs === fileAbs || outCanonical === safeRealpath(fileAbs)) return refuseSource(relFile);
      if (isSameFileIdentity(outStat, fileStat)) {
        return { error: `refusing to write --out over input source file (same file identity / hardlink alias of ${relFile}): ${outArg}` };
      }
    }
  }

  if (outStat && !force) {
    return { error: `refusing to overwrite existing --out file: ${outArg} (pass --force to overwrite; use a temp dir for trial runs)` };
  }
  return { outAbs };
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

  let outAbs = null;
  if (opts.out) {
    const outCheck = resolveOutputTarget(opts.out, opts.inputs, cwd, opts.force);
    if (outCheck.error) {
      stderr.write(`[wx-ir-audit] output error: ${outCheck.error}\n`);
      return EXIT_USAGE_ERROR;
    }
    outAbs = outCheck.outAbs;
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

  if (outAbs) {
    try {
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
  stdout.write('[wx-ir-audit] evidence boundary: static source scan only; PASS means no error-severity configured pattern matched (warn matches and --warn-only do not block PASS); not wx platform acceptance (not wx package build, L1 browser mock, L2 H5 plugin preview, L3 devtools simulator, or L4 real-device evidence).\n');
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
