import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(TOOL_DIR, '..', '..');

export const DEFAULT_TARGETS = Object.freeze([
  'src/runtime',
  'src/text-l1',
  'src/text-pack',
  'src/ir',
  'src/render-plan',
  'src/scene-assembler',
  'src/lk2',
  'kernel/session.mjs',
]);

export const DEFAULT_HOT_METHOD_PATTERN = /update|write|pack|apply|penRun|measure|flush|step|merge|read|view|build/i;

export const KERNEL_SESSION_HOT_SEGMENTS = Object.freeze([
  'mountTree',
  'updateDelta',
  '_applyPatchToModel',
  '_runDeltaBatch',
  '_runCanonicalFull',
  '_buildModelFromDescriptor',
]);

export const ALLOCATION_LABELS = Object.freeze({
  'object-literal': '对象字面量 {}',
  'array-literal': '数组字面量 []',
  spread: '展开 / rest ...',
  'new-typed-array': 'TypedArray / ArrayBuffer / DataView 新建',
  'new-object': 'new 非 TypedArray 对象',
  closure: '箭头/闭包函数每次新建',
  'template-string': '模板字符串字面量',
  'string-concat': '字符串 + 拼接',
  'array-method': '数组高阶/拷贝方法 (.map/.filter/.slice/.concat/.split/.reduce)',
  'object-enumeration': 'Object.keys / values / entries',
  'array-from': 'Array.from(...)',
  'json-stringify': 'JSON.stringify(...)',
  'for-of': 'for..of 迭代器循环',
  'arguments-object': 'arguments 对象引用',
  boxing: '显式装箱 new Number/String/Boolean',
});

export const ALLOCATION_WEIGHTS = Object.freeze({
  'object-literal': 10,
  'array-literal': 8,
  spread: 8,
  'new-typed-array': 12,
  'new-object': 12,
  closure: 5,
  'template-string': 6,
  'string-concat': 5,
  'array-method': 10,
  'object-enumeration': 10,
  'array-from': 10,
  'json-stringify': 25,
  'for-of': 6,
  'arguments-object': 4,
  boxing: 10,
});

export const LOOP_DEPTH_WEIGHT_BASE = 10;

const TYPED_ARRAY_CTORS = new Set([
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
]);

const ARRAY_BUFFER_CTORS = new Set(['ArrayBuffer', 'SharedArrayBuffer']);
const BOXING_CTORS = new Set(['Number', 'String', 'Boolean']);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await',
]);

const EXPR_BEFORE_BRACE_KEYWORDS = new Set([
  'return', 'yield', 'case', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof',
  'await', 'default',
]);

const NON_EXPR_BEFORE_IDENT = new Set([
  'else', 'do', 'try', 'finally', 'class', 'const', 'let', 'var', 'export',
]);

const EXPR_PUNCT_BEFORE_BRACE = new Set([
  '(', '[', ',', '=', ':', '?', '+', '-', '*', '/', '%', '**', '&&', '||', '??',
  '&', '|', '^', '!', '~', '<', '>', '<=', '>=', '==', '===', '!=', '!==', '<<', '>>', '>>>',
  '${', '...',
]);

const REGEX_ALLOWED_PUNCT = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^',
  '<', '>', '=>', '&&', '||', '??', '==', '===', '!=', '!==', '<=', '>=', '<<', '>>', '>>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '**=', '??=', '&&=', '||=', '...', '${',
]);

const MULTI_PUNCT = [
  '>>>=', '===', '!==', '>>>', '**=', '<<=', '>>=', '&&=', '||=', '??=', '...',
  '=>', '==', '!=', '<=', '>=', '<<', '>>', '&&', '||', '??', '?.', '++', '--', '**',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

function isIdentStart(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code >= 128;
}

function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code) {
  return code >= 48 && code <= 57;
}

export function tokenizeJavaScript(source) {
  if (typeof source !== 'string') throw new TypeError(`tokenizeJavaScript: source must be a string, got ${source === null ? 'null' : typeof source}`);
  const s = source.replace(/\r\n?/g, '\n');
  const n = s.length;
  const lineStarts = [0];
  for (let k = 0; k < n; k++) {
    if (s.charCodeAt(k) === 10) lineStarts.push(k + 1);
  }
  const lineOf = (pos) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const tokens = [];
  const modeStack = ['code'];
  let i = 0;

  function emit(type, value, start, end, extra = null) {
    const tok = {
      type,
      value,
      start,
      end,
      line: lineOf(start),
      endLine: lineOf(end),
      index: tokens.length,
      ...extra,
    };
    tokens.push(tok);
    return tok;
  }

  function advanceLines(from, to) {
    i = to;
  }

  function lastToken() {
    return tokens.length > 0 ? tokens[tokens.length - 1] : null;
  }

  function canStartRegex(prev) {
    if (!prev) return true;
    if (prev.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') return REGEX_ALLOWED_PUNCT.has(prev.value);
    return false;
  }

  function tryScanRegex(start) {
    let j = start + 1;
    let inClass = false;
    while (j < n) {
      const ch = s[j];
      if (ch === '\n') return -1;
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) {
        j += 1;
        while (j < n && isIdentPart(s.charCodeAt(j))) j += 1;
        return j;
      }
      j += 1;
    }
    return -1;
  }

  while (i < n) {
    const mode = modeStack[modeStack.length - 1];
    if (mode !== 'code') {
      if (s[i] === '\\') {
        advanceLines(i, Math.min(n, i + 2));
        continue;
      }
      if (s[i] === '`') {
        const start = i;
        advanceLines(i, i + 1);
        emit('template-end', '`', start, i);
        modeStack.pop();
        continue;
      }
      if (s[i] === '$' && s[i + 1] === '{') {
        const start = i;
        advanceLines(i, i + 2);
        emit('punct', '${', start, i, { templateExpr: true });
        modeStack.push('code');
        continue;
      }
      advanceLines(i, i + 1);
      continue;
    }

    const ch = s[i];
    const code = s.charCodeAt(i);

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v' || code === 0xfeff || code === 0x00a0) {
      advanceLines(i, i + 1);
      continue;
    }

    if (ch === '/' && s[i + 1] === '/') {
      let j = i + 2;
      while (j < n && s[j] !== '\n') j += 1;
      advanceLines(i, j);
      continue;
    }

    if (ch === '/' && s[i + 1] === '*') {
      let j = i + 2;
      while (j < n && !(s[j] === '*' && s[j + 1] === '/')) j += 1;
      const end = j < n ? j + 2 : n;
      advanceLines(i, end);
      continue;
    }

    if (ch === "'" || ch === '"') {
      const start = i;
      let j = i + 1;
      while (j < n) {
        const c = s[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === ch) {
          j += 1;
          break;
        }
        if (c === '\n') break;
        j += 1;
      }
      const raw = s.slice(start, j);
      advanceLines(i, j);
      emit('string', raw, start, j);
      continue;
    }

    if (ch === '`') {
      const start = i;
      advanceLines(i, i + 1);
      emit('template-start', '`', start, i);
      modeStack.push('template');
      continue;
    }

    if (ch === '}') {
      advanceLines(i, i + 1);
      emit('punct', '}', i - 1, i);
      if (modeStack.length > 1 && modeStack[modeStack.length - 1] === 'code') {
        let curly = 0;
        for (let k = tokens.length - 2; k >= 0; k--) {
          const t = tokens[k];
          if (t.type !== 'punct') continue;
          if (t.value === '}') curly += 1;
          else if (t.value === '{' || t.value === '${') {
            if (curly === 0) {
              if (t.value === '${') modeStack.pop();
              break;
            }
            curly -= 1;
          }
        }
      }
      continue;
    }

    if (ch === '/') {
      if (canStartRegex(lastToken())) {
        const regexEnd = tryScanRegex(i);
        if (regexEnd !== -1) {
          const start = i;
          advanceLines(i, regexEnd);
          emit('regex', s.slice(start, regexEnd), start, regexEnd);
          continue;
        }
      }
    }

    if (isIdentStart(code)) {
      const start = i;
      let j = i + 1;
      while (j < n && isIdentPart(s.charCodeAt(j))) j += 1;
      const value = s.slice(start, j);
      advanceLines(i, j);
      emit('ident', value, start, j);
      continue;
    }

    if (isDigit(code) || (ch === '.' && isDigit(s.charCodeAt(i + 1)))) {
      const start = i;
      let j = i + 1;
      while (j < n && /[0-9a-zA-Z_.]/.test(s[j])) {
        if ((s[j] === '+' || s[j] === '-') === false) {
          j += 1;
        } else {
          break;
        }
      }
      while (j < n && (isIdentPart(s.charCodeAt(j)) || s[j] === '.' || ((s[j] === '+' || s[j] === '-') && /[eE]/.test(s[j - 1])))) {
        j += 1;
      }
      const raw = s.slice(start, j);
      advanceLines(i, j);
      emit('number', raw, start, j);
      continue;
    }

    let matched = null;
    for (const op of MULTI_PUNCT) {
      if (s.startsWith(op, i)) {
        if (op === '?.' && isDigit(s.charCodeAt(i + 3))) continue;
        matched = op;
        break;
      }
    }
    if (matched) {
      const start = i;
      advanceLines(i, i + matched.length);
      emit('punct', matched, start, i);
    } else {
      const start = i;
      advanceLines(i, i + 1);
      emit('punct', ch, start, i);
    }
  }

  return tokens;
}

function buildMatching(tokens) {
  const match = new Array(tokens.length).fill(-1);
  const stack = [];
  const templateStack = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'template-start') {
      templateStack.push(i);
      continue;
    }
    if (t.type === 'template-end') {
      const open = templateStack.pop();
      if (open !== undefined) {
        match[open] = i;
        match[i] = open;
      }
      continue;
    }
    if (t.type !== 'punct') continue;
    if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') {
      stack.push(i);
    } else if (t.value === ')' || t.value === ']' || t.value === '}') {
      const open = stack.pop();
      if (open !== undefined) {
        match[open] = i;
        match[i] = open;
      }
    }
  }
  return match;
}

function findLoops(tokens, match) {
  const loops = [];
  const doBraces = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'ident') continue;
    if (t.value === 'for' || t.value === 'while' || t.value === 'do') {
      if (t.value === 'while' && i > 0 && tokens[i - 1].type === 'punct' && tokens[i - 1].value === '}' && doBraces.has(i - 1)) {
        continue;
      }
      let p = i + 1;
      if (t.value === 'for' && tokens[p] && tokens[p].value === 'await') p += 1;
      let bodyStart = -1;
      let bodyEnd = -1;
      let headerOpen = -1;
      let headerClose = -1;
      if (t.value === 'do') {
        if (tokens[p] && tokens[p].value === '{') {
          bodyStart = p;
          bodyEnd = match[p];
          if (bodyEnd !== -1) doBraces.add(bodyEnd);
        } else {
          bodyStart = p;
          bodyEnd = findStatementEnd(tokens, p, match);
        }
      } else {
        if (!tokens[p] || tokens[p].value !== '(') continue;
        headerOpen = p;
        headerClose = match[p];
        if (headerClose === -1) continue;
        bodyStart = headerClose + 1;
        if (tokens[bodyStart] && tokens[bodyStart].value === '{') {
          bodyEnd = match[bodyStart];
        } else {
          bodyEnd = findStatementEnd(tokens, bodyStart, match);
        }
      }
      if (bodyStart > 0 && bodyEnd > bodyStart) {
        loops.push({
          kind: t.value === 'do' ? 'do-while' : t.value,
          headerToken: i,
          headerClose: headerClose === -1 ? bodyStart : headerClose,
          bodyStart,
          bodyEnd,
          line: t.line,
        });
      }
    }
  }
  return loops;
}

function findStatementEnd(tokens, start, match) {
  let i = start;
  let ternary = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') {
        if (match[i] !== -1) {
          i = match[i] + 1;
          continue;
        }
      }
      if (t.value === '?') ternary += 1;
      else if (t.value === ':' && ternary > 0) ternary -= 1;
      else if (t.value === ';' && ternary === 0) return i;
      else if ((t.value === '}' || t.value === ')' || t.value === ']') && ternary === 0) return Math.max(start, i - 1);
    }
    if (i > start && t.type === 'ident' && /^(const|let|var|return|function|class|export|if|for|while)$/.test(t.value) && tokens[i - 1].line < t.line) {
      return i - 1;
    }
    i += 1;
  }
  return Math.max(start, tokens.length - 1);
}

function findClassBodies(tokens, match) {
  const classes = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'ident' || t.value !== 'class') continue;
    if (i > 0 && tokens[i - 1].type === 'punct' && (tokens[i - 1].value === '.' || tokens[i - 1].value === '?.')) continue;
    let name = null;
    let j = i + 1;
    if (tokens[j] && tokens[j].type === 'ident' && tokens[j].value !== 'extends') {
      name = tokens[j].value;
      j += 1;
    }
    while (j < tokens.length) {
      const tj = tokens[j];
      if (tj.type === 'punct' && tj.value === '{') {
        classes.push({ name: name || '<anonymous>', classToken: i, bodyOpen: j, bodyClose: match[j] });
        break;
      }
      if (tj.type === 'punct' && tj.value === '(' && match[j] !== -1) {
        j = match[j] + 1;
        continue;
      }
      j += 1;
    }
  }
  return classes;
}

function findFunctions(tokens, match, classes) {
  const classBodyOpenSet = new Set(classes.map((c) => c.bodyOpen));
  const classBodyCloseSet = new Set(classes.map((c) => c.bodyClose));
  const functions = [];
  const bodyOpenSet = new Set();

  const classOfToken = (idx) => {
    let best = null;
    for (const c of classes) {
      if (idx > c.bodyOpen && idx < c.bodyClose) {
        if (!best || c.bodyOpen > best.bodyOpen) best = c;
      }
    }
    return best;
  };

  const isDirectClassMember = (idx, cls) => {
    if (!cls || idx <= cls.bodyOpen || idx >= cls.bodyClose) return false;
    let k = cls.bodyOpen + 1;
    while (k < idx) {
      const t = tokens[k];
      if (t.type === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[') && match[k] !== -1) {
        k = match[k] + 1;
        continue;
      }
      k += 1;
    }
    return true;
  };

  const inferAssignedName = (beforeIdx) => {
    if (beforeIdx < 0 || !tokens[beforeIdx]) return null;
    const t = tokens[beforeIdx];
    let eqIdx = -1;
    if (t.type === 'punct' && t.value === ')') {
      const openParen = match[beforeIdx];
      if (openParen === -1) return null;
      let k = openParen - 1;
      if (tokens[k] && tokens[k].type === 'ident' && tokens[k].value === 'async') k -= 1;
      if (k >= 0 && tokens[k].type === 'punct' && (tokens[k].value === '=' || tokens[k].value === ':')) eqIdx = k;
    } else if (t.type === 'ident' || t.type === 'string') {
      let k = beforeIdx - 1;
      if (tokens[k] && tokens[k].type === 'ident' && tokens[k].value === 'async') k -= 1;
      if (k >= 0 && tokens[k].type === 'punct' && (tokens[k].value === '=' || tokens[k].value === ':')) eqIdx = k;
    }
    if (eqIdx >= 0) {
      const nameTok = tokens[eqIdx - 1];
      if (nameTok && (nameTok.type === 'ident' || nameTok.type === 'string') && !NON_EXPR_BEFORE_IDENT.has(nameTok.value)) {
        const rawName = nameTok.type === 'string' ? nameTok.value.slice(1, -1) : nameTok.value;
        let prev = eqIdx - 2;
        let prefix = '';
        while (prev >= 1 && tokens[prev].type === 'punct' && (tokens[prev].value === '.' || tokens[prev].value === '?.')) {
          const owner = tokens[prev - 1];
          if (owner && owner.type === 'ident') prefix = `${owner.value}.${prefix}`;
          prev -= 2;
        }
        return { name: rawName, qualifiedHint: prefix ? `${prefix}${rawName}` : rawName, declTokenIndex: eqIdx - 1 };
      }
    }
    return null;
  };

  const isExportedAt = (tokenIdx) => {
    let k = tokenIdx - 1;
    while (k >= 0 && tokens[k].type === 'ident' && (tokens[k].value === 'async' || tokens[k].value === 'default')) k -= 1;
    return k >= 0 && tokens[k].type === 'ident' && tokens[k].value === 'export';
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value === 'function') {
      if (i > 0 && tokens[i - 1].type === 'punct' && (tokens[i - 1].value === '.' || tokens[i - 1].value === '?.')) continue;
      let p = i + 1;
      if (tokens[p] && tokens[p].value === '*') p += 1;
      let name = null;
      if (tokens[p] && tokens[p].type === 'ident') {
        name = tokens[p].value;
        p += 1;
      }
      while (p < tokens.length && !(tokens[p].type === 'punct' && tokens[p].value === '(')) p += 1;
      if (p >= tokens.length || match[p] === -1) continue;
      const paramOpen = p;
      const paramClose = match[p];
      let bodyOpen = paramClose + 1;
      while (bodyOpen < tokens.length && !(tokens[bodyOpen].type === 'punct' && tokens[bodyOpen].value === '{')) bodyOpen += 1;
      if (bodyOpen >= tokens.length || match[bodyOpen] === -1) continue;
      const bodyClose = match[bodyOpen];
      const cls = isDirectClassMember(i, classOfToken(i)) ? classOfToken(i) : null;
      const assigned = !name ? inferAssignedName(i - 1) : null;
      let exported = isExportedAt(i);
      let varPrefix = '';
      let scanBack = i - 1;
      while (scanBack >= 0 && tokens[scanBack].value !== ';' && tokens[scanBack].value !== '{' && tokens[scanBack].value !== '}') {
        if (tokens[scanBack].type === 'ident' && tokens[scanBack].value === 'export') exported = true;
        if (tokens[scanBack].type === 'ident' && (tokens[scanBack].value === 'const' || tokens[scanBack].value === 'let' || tokens[scanBack].value === 'var')) {
          if (tokens[scanBack + 1] && tokens[scanBack + 1].type === 'ident' && !name) name = tokens[scanBack + 1].value;
        }
        scanBack -= 1;
      }
      if (name && cls) varPrefix = `${cls.name}.`;
      else if (name && assigned) varPrefix = '';
      const finalName = name || `<function@${t.line}>`;
      functions.push({
        name: finalName,
        qualifiedName: cls ? `${cls.name}.${finalName}` : (assigned && assigned.qualifiedHint !== finalName ? assigned.qualifiedHint : finalName),
        kind: cls ? 'method' : (name ? 'function' : 'function-expression'),
        isClassMethod: Boolean(cls) && finalName !== 'constructor',
        constructor: finalName === 'constructor',
        exported: exported && !cls,
        paramOpen,
        paramClose,
        bodyOpen,
        bodyClose,
        startToken: i,
        line: t.line,
        endLine: tokens[bodyClose].endLine,
        tokenIndexForClosure: i,
      });
      bodyOpenSet.add(bodyOpen);
      i = paramOpen;
      continue;
    }

    if (t.type === 'punct' && t.value === '=>') {
      const bodyStart = i + 1;
      if (bodyStart >= tokens.length) continue;
      let bodyOpen = -1;
      let bodyClose = -1;
      if (tokens[bodyStart].type === 'punct' && tokens[bodyStart].value === '{') {
        bodyOpen = bodyStart;
        bodyClose = match[bodyOpen];
        if (bodyClose === -1) continue;
      } else {
        bodyOpen = bodyStart;
        bodyClose = findArrowExprEnd(tokens, bodyStart, match);
      }
      let paramOpen = i - 1;
      let paramClose = i - 1;
      if (tokens[i - 1] && tokens[i - 1].type === 'punct' && tokens[i - 1].value === ')') {
        paramOpen = match[i - 1];
        paramClose = i - 1;
      }
      const clsCandidate = classOfToken(i);
      const isClassField = isDirectClassMember(i, clsCandidate) || (
        clsCandidate && isDirectClassMember(i - 2, clsCandidate)
      );
      const cls = isClassField ? clsCandidate : null;
      const assigned = inferAssignedName(i - 1);
      let name = assigned ? assigned.name : null;
      let qualifiedName = assigned ? assigned.qualifiedHint : null;
      if (cls && !name) {
        const fieldTok = tokens[i - 2];
        if (fieldTok && fieldTok.type === 'ident') {
          name = fieldTok.value;
          qualifiedName = `${cls.name}.${name}`;
        }
      }
      if (!name) {
        const beforeParen = paramOpen > 0 ? tokens[paramOpen - 1] : null;
        const beforeBefore = paramOpen > 1 ? tokens[paramOpen - 2] : null;
        if (beforeParen && beforeParen.type === 'punct' && (beforeParen.value === '.' || beforeParen.value === '?.') && beforeBefore && beforeBefore.type === 'ident') {
          name = `<${beforeBefore.value} callback@${t.line}>`;
        } else {
          name = `<arrow@${t.line}>`;
        }
        qualifiedName = name;
      }
      const exported = Boolean(assigned && assigned.declTokenIndex > 0 && isVarExported(tokens, assigned.declTokenIndex));
      const startToken = Math.min(paramOpen, i);
      functions.push({
        name,
        qualifiedName: cls ? `${cls.name}.${name}` : (qualifiedName || name),
        kind: 'arrow',
        isClassMethod: Boolean(cls && name && !name.startsWith('<')),
        constructor: false,
        exported: exported && !cls,
        paramOpen,
        paramClose,
        bodyOpen,
        bodyClose,
        startToken,
        line: t.line,
        endLine: tokens[bodyClose].endLine,
        tokenIndexForClosure: i,
      });
      if (tokens[bodyStart].value === '{') bodyOpenSet.add(bodyOpen);
    }
  }

  const CONTROL_KEYWORDS = new Set([
    'if', 'for', 'while', 'switch', 'catch', 'with', 'do', 'else', 'try', 'finally',
    'return', 'typeof', 'void', 'delete', 'in', 'of', 'new', 'throw', 'case', 'await', 'yield',
  ]);
  const methodCandidates = new Set();
  for (let i = 1; i < tokens.length - 2; i++) {
    const t = tokens[i];
    if (t.type !== 'ident' && t.type !== 'string') continue;
    if (t.type === 'ident' && CONTROL_KEYWORDS.has(t.value)) continue;
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '(') continue;
    const closeParen = match[i + 1];
    if (closeParen === -1) continue;
    const afterParen = closeParen + 1;
    if (!tokens[afterParen] || tokens[afterParen].type !== 'punct' || tokens[afterParen].value !== '{') continue;
    const prev = tokens[i - 1];
    if (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--')) continue;
    if (prev.type === 'ident' && !['async', 'get', 'set', 'static'].includes(prev.value)) continue;
    const cls = classOfToken(i);
    if (cls && isDirectClassMember(i, cls)) {
      methodCandidates.add(i);
      continue;
    }
    if (!cls && prev.type === 'punct' && (prev.value === '{' || prev.value === ',')) {
      let braceDepth = 0;
      let isClassMemberContext = false;
      for (const c of classes) {
        if (i > c.bodyOpen && i < c.bodyClose) {
          isClassMemberContext = true;
          break;
        }
      }
      if (!isClassMemberContext && prev.value === '{') {
        const openBraceIdx = i - 1;
        if (classBodyOpenSet.has(openBraceIdx)) continue;
        const beforeOpen = tokens[openBraceIdx - 1];
        if (beforeOpen && beforeOpen.type === 'punct' && beforeOpen.value === ')') continue;
      }
      methodCandidates.add(i);
    }
  }

  for (const i of methodCandidates) {
    let j = i;
    let kind = 'method';
    if (tokens[j - 1] && tokens[j - 1].value === 'get') kind = 'getter';
    else if (tokens[j - 1] && tokens[j - 1].value === 'set') kind = 'setter';
    if (tokens[j - 1] && tokens[j - 1].value === 'async') kind = 'method';
    const paramOpen = j + 1;
    const paramClose = match[paramOpen];
    const bodyOpen = paramClose + 1;
    const bodyClose = match[bodyOpen];
    if (bodyClose === -1) continue;
    const rawName = tokens[i].type === 'string' ? tokens[i].value.slice(1, -1) : tokens[i].value;
    const cls = classOfToken(i);
    functions.push({
      name: rawName,
      qualifiedName: cls ? `${cls.name}.${rawName}` : rawName,
      kind: cls ? 'class-method' : kind,
      isClassMethod: Boolean(cls) && rawName !== 'constructor',
      constructor: rawName === 'constructor',
      exported: false,
      paramOpen,
      paramClose,
      bodyOpen,
      bodyClose,
      startToken: i,
      line: tokens[i].line,
      endLine: tokens[bodyClose].endLine,
      tokenIndexForClosure: i,
    });
    bodyOpenSet.add(bodyOpen);
  }

  const dedup = new Map();
  for (const fn of functions) {
    const key = `${fn.paramOpen}:${fn.bodyOpen}:${fn.bodyClose}`;
    if (!dedup.has(key)) dedup.set(key, fn);
  }
  const list = Array.from(dedup.values()).sort((a, b) => a.startToken - b.startToken || a.bodyClose - b.bodyClose);
  list.forEach((fn, idx) => {
    fn.index = idx;
    let parent = null;
    for (const other of list) {
      if (other === fn) continue;
      if (other.startToken < fn.startToken && fn.bodyClose <= other.bodyClose) {
        if (!parent || other.startToken > parent.startToken) parent = other;
      }
    }
    fn.parentIndex = parent ? parent.index : null;
  });
  return { list, bodyOpenSet, classBodyOpenSet, classBodyCloseSet };
}

function findArrowExprEnd(tokens, start, match) {
  let i = start;
  let ternary = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(' || t.value === '[' || t.value === '{') {
        if (match[i] === -1) return i;
        i = match[i] + 1;
        continue;
      }
      if (t.value === '${') {
        if (match[i] === -1) return i;
        i = match[i] + 1;
        continue;
      }
      if (t.value === '?') ternary += 1;
      else if (t.value === ':' && ternary > 0) ternary -= 1;
      else if (ternary === 0 && (t.value === ',' || t.value === ';' || t.value === ')' || t.value === ']' || t.value === '}')) {
        return Math.max(start, i - 1);
      }
    }
    if (i > start && t.line > tokens[i - 1].line && t.type === 'ident' && /^(const|let|var|export|function|class|return|if|for)$/.test(t.value)) {
      return i - 1;
    }
    i += 1;
  }
  return tokens.length - 1;
}

function isVarExported(tokens, nameTokenIdx) {
  for (let k = nameTokenIdx; k >= 0 && k >= nameTokenIdx - 6; k--) {
    const v = tokens[k].value;
    if (v === 'const' || v === 'let' || v === 'var') {
      return k > 0 && tokens[k - 1].value === 'export';
    }
    if (v === ';' || v === '{' || v === '}') break;
  }
  return false;
}

function markBindingPatterns(tokens, match, functions) {
  const bindingSet = new Set();

  function skipBalanced(i) {
    const t = tokens[i];
    if (t && t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') && match[i] !== -1) {
      return match[i] + 1;
    }
    return i + 1;
  }

  function skipDefaultExpr(i, stopValues) {
    while (i < tokens.length) {
      const t = tokens[i];
      if (t.type === 'punct' && stopValues.has(t.value)) return i;
      const next = skipBalanced(i);
      i = next;
    }
    return i;
  }

  function markPattern(idx, limit) {
    while (idx < limit && tokens[idx].type === 'punct' && tokens[idx].value === '...') idx += 1;
    const t = tokens[idx];
    if (!t) return;
    if (t.type === 'punct' && t.value === '{') {
      bindingSet.add(idx);
      const close = Math.min(limit, match[idx]);
      let k = idx + 1;
      while (k < close) {
        if (tokens[k].type === 'punct' && tokens[k].value === ',') {
          k += 1;
          continue;
        }
        if (tokens[k].type === 'punct' && tokens[k].value === '...') {
          markPattern(k, close);
          k = skipBalanced(k + 1);
          continue;
        }
        let keyNext = k + 1;
        if (tokens[k].value === '[' && match[k] !== -1) keyNext = match[k] + 1;
        if (tokens[keyNext] && tokens[keyNext].value === ':') {
          const afterColon = keyNext + 1;
          markPattern(afterColon, close);
          const nextComma = skipPatternRemainder(afterColon, close);
          k = nextComma;
          continue;
        }
        markPattern(k, close);
        k = skipPatternRemainder(k, close);
      }
      return;
    }
    if (t.type === 'punct' && t.value === '[') {
      bindingSet.add(idx);
      const close = Math.min(limit, match[idx]);
      let k = idx + 1;
      while (k < close) {
        if (tokens[k].type === 'punct' && tokens[k].value === ',') {
          k += 1;
          continue;
        }
        markPattern(k, close);
        k = skipPatternRemainder(k, close);
      }
    }
  }

  function skipPatternRemainder(idx, close) {
    let k = idx;
    let depth = 0;
    while (k < close) {
      const t = tokens[k];
      if (t.type === 'punct') {
        if (t.value === '(' || t.value === '[' || t.value === '{') {
          if (depth === 0) {
            k = skipBalanced(k);
            continue;
          }
        }
        if (t.value === ',' && depth === 0) return k;
      }
      k += 1;
    }
    return k;
  }

  for (const fn of functions) {
    const pStart = fn.paramOpen + 1;
    const pEnd = fn.paramClose;
    let segStart = pStart;
    let k = pStart;
    while (k <= pEnd) {
      const isCommaEnd = k < pEnd && tokens[k].type === 'punct' && tokens[k].value === ',';
      if (k === pEnd || isCommaEnd) {
        let eqIdx = -1;
        let s = segStart;
        while (s < k) {
          const t = tokens[s];
          if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{') && match[s] !== -1) {
            s = match[s] + 1;
            continue;
          }
          if (t.type === 'punct' && t.value === '=') {
            eqIdx = s;
            break;
          }
          s += 1;
        }
        markPattern(segStart, eqIdx !== -1 ? eqIdx : k);
        segStart = k + 1;
      }
      k += 1;
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'ident' || (t.value !== 'const' && t.value !== 'let' && t.value !== 'var')) continue;
    let inParam = false;
    for (const fn of functions) {
      if (i > fn.paramOpen && i < fn.paramClose) {
        inParam = true;
        break;
      }
    }
    if (inParam) continue;
    let k = i + 1;
    while (k < tokens.length) {
      const tk = tokens[k];
      if (tk.type === 'punct' && tk.value === ';') break;
      let eqIdx = -1;
      let s = k;
      while (s < tokens.length) {
        const ts = tokens[s];
        if (ts.type === 'punct') {
          if (ts.value === '(' || ts.value === '[' || ts.value === '{') {
            s = match[s] !== -1 ? match[s] + 1 : s + 1;
            continue;
          }
          if (ts.value === '=') {
            eqIdx = s;
            break;
          }
          if (ts.value === ',' || ts.value === ';') break;
        }
        if (ts.type === 'ident' && (ts.value === 'of' || ts.value === 'in') && s > k) {
          eqIdx = s;
          break;
        }
        if (s > k && ts.line > tokens[s - 1].endLine && ts.type === 'ident' && !['of', 'in'].includes(ts.value)) break;
        s += 1;
      }
      markPattern(k, eqIdx !== -1 ? eqIdx : s);
      if (eqIdx !== -1 && tokens[eqIdx].value !== ',') {
        const afterDefault = skipDefaultExpr(eqIdx + 1, new Set([',', ';']));
        k = afterDefault;
        if (k < tokens.length && tokens[k].value === ',') {
          k += 1;
          continue;
        }
      } else if (eqIdx !== -1 && tokens[eqIdx].value === ',') {
        k = eqIdx + 1;
        continue;
      }
      break;
    }
  }

  return bindingSet;
}

function findMatchingTemplateStart(tokens, templateEndIdx, match) {
  return match[templateEndIdx];
}

function isTemplateStartIndex(tokens, idx) {
  return tokens[idx] && tokens[idx].type === 'template-start';
}

function classifyPlus(tokens, idx) {
  const prev = tokens[idx - 1];
  const next = tokens[idx + 1];
  const prevIsStr = prev && (prev.type === 'string' || prev.type === 'template-end');
  const nextIsStr = next && (next.type === 'string' || next.type === 'template-start');
  if (prevIsStr || nextIsStr) {
    if (prevIsStr && prev.type === 'string' && prev.value.length === 0) return false;
    return true;
  }
  if (tokens[idx].value === '+=') {
    return Boolean(next && (next.type === 'string' || next.type === 'template-start'));
  }
  return false;
}

function isComputedObjectKey(tokens, openBracketIdx, match) {
  const close = match[openBracketIdx];
  if (close === -1) return false;
  const after = tokens[close + 1];
  if (!after || after.value !== ':') return false;
  const prev = tokens[openBracketIdx - 1];
  if (!prev) return false;
  const possibleObjectSlot = (prev.type === 'punct' && ['{', ',', '(', '[', '=', ':', '?', '${'].includes(prev.value))
    || (prev.type === 'ident' && prev.value === 'return');
  if (!possibleObjectSlot) return false;
  let depth = 0;
  for (let k = openBracketIdx - 1; k >= 0; k--) {
    const t = tokens[k];
    if (t.type !== 'punct') continue;
    if (t.value === ')' || t.value === ']' || t.value === '}') depth += 1;
    else if (t.value === '(' || t.value === '[' || t.value === '{') {
      if (depth === 0) return true;
      depth -= 1;
    } else if (t.value === '?' && depth === 0) {
      return false;
    } else if (t.value === ';' && depth === 0) {
      return false;
    }
  }
  return true;
}

function isArrayLiteralOpen(tokens, idx, match, bindingSet, fn) {
  if (bindingSet.has(idx)) return false;
  if (isComputedObjectKey(tokens, idx, match)) return false;
  if (fn && idx > fn.paramOpen && idx < fn.paramClose) {
    let k = fn.paramOpen + 1;
    let inDefault = false;
    while (k < idx) {
      if (tokens[k].value === '=' && tokens[k - 1] && tokens[k - 1].value !== '=') inDefault = true;
      if (tokens[k].value === ',') inDefault = false;
      if (tokens[k].value === '(' || tokens[k].value === '[') {
        const m = match[k];
        if (m !== -1 && m < idx) k = m + 1;
      }
      k += 1;
    }
    if (!inDefault) return false;
  }
  const prev = tokens[idx - 1];
  if (!prev) return true;
  if (prev.type === 'number' || prev.type === 'string' || prev.type === 'regex' || prev.type === 'template-end') return false;
  if (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--')) return false;
  if (prev.type === 'ident') {
    if (['return', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'yield', 'await', 'case', 'else', 'do'].includes(prev.value)) return true;
    return false;
  }
  return true;
}

function isInsideBindingPattern(idx, tokens, match, bindingSet) {
  for (let k = idx - 1; k >= 0 && idx - k < 120; k--) {
    const t = tokens[k];
    if (t.type !== 'punct') continue;
    if (t.value === '{' || t.value === '[' || t.value === '(') {
      const close = match[k];
      if (close === -1 || close < idx) return false;
      if (t.value === '{' || t.value === '[') return bindingSet.has(k);
      k = k;
    }
  }
  return false;
}

function isInThrowExpression(tokens, tokenIdx, match) {
  let k = tokenIdx - 1;
  let steps = 0;
  while (k >= 0 && steps < 160) {
    const t = tokens[k];
    if (t.type === 'template-end' && match && match[k] !== -1) {
      k = match[k] - 1;
      steps += 1;
      continue;
    }
    if (t.type === 'punct') {
      if (t.value === ')' || t.value === ']' || t.value === '}') {
        if (match && match[k] !== -1) {
          k = match[k] - 1;
          steps += 1;
          continue;
        }
      } else if (t.value === ';') {
        return false;
      } else if (t.value === '{') {
        return false;
      }
    }
    if (t.type === 'ident' && t.value === 'throw') return true;
    if (t.line < tokens[tokenIdx].line - 2) return false;
    k -= 1;
    steps += 1;
  }
  return false;
}

function loopDepthAt(tokenIdx, loops) {
  let depth = 0;
  for (const loop of loops) {
    if (tokenIdx > loop.headerClose && tokenIdx <= loop.bodyEnd && tokenIdx >= loop.bodyStart) depth += 1;
  }
  return depth;
}

function findInnermostFunctionIndex(tokenIdx, functions) {
  let best = null;
  for (const fn of functions) {
    if (tokenIdx >= fn.startToken && tokenIdx <= fn.bodyClose) {
      if (!best || fn.startToken > best.startToken || (fn.startToken === best.startToken && fn.bodyClose < best.bodyClose)) best = fn;
    }
  }
  return best ? best.index : -1;
}

function makeStatelessTest(re) {
  return (value) => {
    re.lastIndex = 0;
    const matched = re.test(value);
    re.lastIndex = 0;
    return matched;
  };
}

function buildHotPredicate(options = {}) {
  const entryPatterns = [];
  const entries = options.entries || options.entry || [];
  const entryList = Array.isArray(entries) ? entries : String(entries).split(',').map((s) => s.trim()).filter(Boolean);
  for (const raw of entryList) {
    if (raw instanceof RegExp) entryPatterns.push(raw);
    else if (typeof raw === 'string' && raw.length > 0) {
      if (raw.startsWith('/') && raw.lastIndexOf('/') > 0) {
        const lastSlash = raw.lastIndexOf('/');
        try {
          entryPatterns.push(new RegExp(raw.slice(1, lastSlash), raw.slice(lastSlash + 1)));
          continue;
        } catch {
        }
      }
      entryPatterns.push(new RegExp(escapeRegExp(raw)));
    }
  }
  const entryTests = entryPatterns.map(makeStatelessTest);
  const namePatternTest = makeStatelessTest(options.namePattern instanceof RegExp ? options.namePattern : DEFAULT_HOT_METHOD_PATTERN);
  const useDefaults = options.useDefaultHotFilter !== false;

  return (fn, relPath) => {
    const reasons = [];
    for (const testRe of entryTests) {
      if (testRe(fn.name) || testRe(fn.qualifiedName)) {
        reasons.push('entry-filter');
        break;
      }
    }
    if (!useDefaults && reasons.length === 0) return { hot: false, reasons };
    if (fn.exported) reasons.push('exported');
    if (fn.name && namePatternTest(fn.name)) reasons.push('name-pattern');
    if (!relPath || relPath.replace(/\\/g, '/').endsWith('kernel/session.mjs')) {
      if (KERNEL_SESSION_HOT_SEGMENTS.includes(fn.name) || KERNEL_SESSION_HOT_SEGMENTS.some((s) => fn.qualifiedName.endsWith(`.${s}`))) {
        reasons.push('kernel-session-hot-segment');
      }
    }
    return { hot: reasons.length > 0, reasons: Array.from(new Set(reasons)) };
  };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scanSource(source, options = {}) {
  if (typeof source !== 'string') throw new TypeError(`scanSource: source must be a string, got ${source === null ? 'null' : typeof source}`);
  const relPath = options.relPath || options.filePath || 'input.mjs';
  const rawSource = source.replace(/\r\n?/g, '\n');
  const sourceLines = rawSource.split('\n');
  const tokens = tokenizeJavaScript(rawSource);
  const match = buildMatching(tokens);
  const loops = findLoops(tokens, match);
  const classes = findClassBodies(tokens, match);
  const { list: functions, bodyOpenSet, classBodyOpenSet } = findFunctions(tokens, match, classes);
  const bindingSet = markBindingPatterns(tokens, match, functions);
  const hotPredicate = buildHotPredicate(options);

  const innermostCache = new Array(tokens.length).fill(null);
  const innermostOf = (idx) => {
    if (innermostCache[idx] === null) innermostCache[idx] = findInnermostFunctionIndex(idx, functions);
    return innermostCache[idx];
  };

  const byOwner = new Map();
  for (const fn of functions) byOwner.set(fn.index, []);

  const makeNode = (fn, idx, type, detail, context = 'body', extraWeight = 0, overrideOwnerIdx = null) => {
    const ownerIdx = overrideOwnerIdx !== null ? overrideOwnerIdx : innermostOf(idx);
    if (ownerIdx === -1) return;
    const owner = functions[ownerIdx];
    if (!owner) return;
    const tok = tokens[idx];
    const depth = loopDepthAt(idx, loops);
    const baseWeight = (ALLOCATION_WEIGHTS[type] || 5) + extraWeight;
    const loopMultiplier = Math.min(Math.pow(LOOP_DEPTH_WEIGHT_BASE, depth), 10 ** 15);
    const startCol = Math.max(0, tok.start - rawSource.lastIndexOf('\n', tok.start - 1) - 1);
    const snippet = (sourceLines[tok.line - 1] || '').trim().slice(0, 140);
    const isThrowExpr = isInThrowExpression(tokens, idx, match);
    const effectiveContext = isThrowExpr && context === 'body' ? 'throw' : context;
    const node = {
      type,
      label: ALLOCATION_LABELS[type] || type,
      line: tok.line,
      column: startCol + 1,
      loopDepth: depth,
      inLoop: depth > 0,
      baseWeight,
      loopMultiplier,
      weight: baseWeight * loopMultiplier,
      context: effectiveContext,
      isThrowBranch: isThrowExpr,
      detail: detail || '',
      snippet,
    };
    byOwner.get(ownerIdx).push(node);
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const ownerIdx = innermostOf(i);
    if (ownerIdx === -1) continue;
    const fn = functions[ownerIdx];

    if (t.type === 'punct' && t.value === '{') {
      if (bodyOpenSet.has(i) || classBodyOpenSet.has(i)) continue;
      if (bindingSet.has(i)) continue;
      if (!isObjectLiteralBrace(tokens, i)) continue;
      const inParams = i > fn.paramOpen && i < fn.paramClose;
      makeNode(fn, i, 'object-literal', inParams ? '参数默认值对象字面量' : '对象字面量', inParams ? 'param-default' : 'body');
      continue;
    }

    if (t.type === 'punct' && t.value === '[') {
      if (!isArrayLiteralOpen(tokens, i, match, bindingSet, fn)) continue;
      makeNode(fn, i, 'array-literal', '数组字面量');
      continue;
    }

    if (t.type === 'punct' && t.value === '...') {
      const inParams = i > fn.paramOpen && i < fn.paramClose;
      if (inParams) {
        makeNode(fn, i, 'spread', 'rest 参数数组每次新建', 'param-rest');
      } else if (isInsideBindingPattern(i, tokens, match, bindingSet)) {
        makeNode(fn, i, 'spread', '解构 rest 新建副本', 'binding-rest');
      } else {
        makeNode(fn, i, 'spread', '展开语法 ...', 'spread');
      }
      continue;
    }

    if (t.type === 'ident' && t.value === 'new') {
      const ctorTok = tokens[i + 1];
      if (!ctorTok || ctorTok.type !== 'ident') continue;
      let ctorName = ctorTok.value;
      let k = i + 2;
      while (k + 1 < tokens.length && tokens[k].value === '.' && tokens[k + 1].type === 'ident') {
        ctorName = tokens[k + 1].value;
        k += 2;
      }
      if (TYPED_ARRAY_CTORS.has(ctorName)) {
        makeNode(fn, i, 'new-typed-array', `new ${ctorName}`);
      } else if (ARRAY_BUFFER_CTORS.has(ctorName)) {
        makeNode(fn, i, 'new-typed-array', `new ${ctorName}`);
      } else if (ctorName === 'DataView') {
        makeNode(fn, i, 'new-typed-array', `new ${ctorName}`);
      } else if (BOXING_CTORS.has(ctorName)) {
        makeNode(fn, i, 'boxing', `new ${ctorName}`);
      } else {
        makeNode(fn, i, 'new-object', `new ${ctorName}`);
      }
      continue;
    }

    if (t.type === 'ident' && TYPED_ARRAY_CTORS.has(t.value)) {
      const next = tokens[i + 1];
      const methodTok = tokens[i + 2];
      if (next && (next.value === '.' || next.value === '?.') && methodTok && (methodTok.value === 'of' || methodTok.value === 'from')) {
        const after = tokens[i + 3];
        if (after && after.value === '(') {
          makeNode(fn, i, 'new-typed-array', `${t.value}.${methodTok.value}(...)`);
        }
      }
    }

    if (t.type === 'template-start') {
      const closeIdx = match[i];
      const tagged = i > 0 && (tokens[i - 1].type === 'ident' || (tokens[i - 1].type === 'punct' && (tokens[i - 1].value === ')' || tokens[i - 1].value === ']'))) && tokens[i - 1].value !== 'return';
      let substitutions = 0;
      if (closeIdx !== -1) {
        for (let k = i + 1; k < closeIdx; k++) {
          if (tokens[k].value === '${') substitutions += 1;
        }
      }
      makeNode(fn, i, 'template-string', tagged ? `tagged template (${substitutions} 处插值)` : `模板字符串 (${substitutions} 处插值)`, 'body', substitutions > 0 ? 2 : 0);
      continue;
    }

    if (t.type === 'punct' && (t.value === '+' || t.value === '+=')) {
      if (classifyPlus(tokens, i)) {
        makeNode(fn, i, 'string-concat', t.value === '+=' ? '字符串 +=' : '字符串 + 拼接');
      }
      continue;
    }

    if (t.type === 'ident' && (t.value === 'JSON') ) {
      const dot = tokens[i + 1];
      const method = tokens[i + 2];
      const paren = tokens[i + 3];
      if (dot && (dot.value === '.' || dot.value === '?.') && method && method.value === 'stringify' && paren && paren.value === '(') {
        makeNode(fn, i, 'json-stringify', 'JSON.stringify(...)');
      }
      continue;
    }

    if (t.type === 'ident' && (t.value === 'Object' || t.value === 'Array')) {
      const dot = tokens[i + 1];
      const method = tokens[i + 2];
      const paren = tokens[i + 3];
      if (dot && (dot.value === '.' || dot.value === '?.') && method && paren && paren.value === '(') {
        if (t.value === 'Object' && ['keys', 'values', 'entries'].includes(method.value)) {
          makeNode(fn, i, 'object-enumeration', `Object.${method.value}(...)`);
          continue;
        }
        if (t.value === 'Array' && method.value === 'from') {
          makeNode(fn, i, 'array-from', 'Array.from(...)');
          continue;
        }
      }
    }

    if (t.type === 'punct' && (t.value === '.' || t.value === '?.') && tokens[i + 1] && tokens[i + 1].type === 'ident') {
      const method = tokens[i + 1].value;
      if (['map', 'filter', 'slice', 'concat', 'split', 'reduce', 'flatMap'].includes(method)) {
        const paren = tokens[i + 2];
        if (paren && paren.value === '(') {
          makeNode(fn, i + 1, 'array-method', `.${method}(...)`);
        }
      }
      continue;
    }

    if (t.type === 'ident' && t.value === 'for') {
      const openIdx = tokens[i + 1] && tokens[i + 1].value === '(' ? i + 1 : (tokens[i + 1] && tokens[i + 1].value === 'await' && tokens[i + 2] && tokens[i + 2].value === '(' ? i + 2 : -1);
      if (openIdx !== -1) {
        const closeIdx = match[openIdx];
        if (closeIdx !== -1) {
          let hasOf = false;
          for (let k = openIdx + 1; k < closeIdx; k++) {
            if (tokens[k].value === 'of' && tokens[k].type === 'ident') {
              hasOf = true;
              break;
            }
            if (tokens[k].value === ';') break;
          }
          if (hasOf) {
            makeNode(fn, i, 'for-of', 'for..of 迭代协议');
          }
        }
      }
      continue;
    }

    if (t.type === 'ident' && t.value === 'arguments') {
      const prev = tokens[i - 1];
      if (prev && (prev.value === '.' || prev.value === '?.')) continue;
      makeNode(fn, i, 'arguments-object', 'arguments 引用');
      continue;
    }
  }

  for (const inner of functions) {
    if (inner.parentIndex === null || inner.parentIndex === undefined) continue;
    const outer = functions[inner.parentIndex];
    if (!outer) continue;
    if (inner.kind === 'function' && inner.startToken === outer.startToken) continue;
    makeNode(outer, inner.tokenIndexForClosure, 'closure', inner.kind === 'arrow' ? '内嵌箭头函数表达式' : '内嵌函数表达式/声明', 'body', 0, outer.index);
  }

  const resultFunctions = functions.map((fn) => {
    const allocs = (byOwner.get(fn.index) || []).sort((a, b) => a.line - b.line || a.column - b.column || compareCodeUnits(a.type, b.type));
    const hot = hotPredicate(fn, relPath);
    const countsByType = {};
    let allocScore = 0;
    let nonThrowAllocScore = 0;
    let maxLoopDepth = 0;
    for (const a of allocs) {
      countsByType[a.type] = (countsByType[a.type] || 0) + 1;
      allocScore += a.weight;
      if (!a.isThrowBranch) nonThrowAllocScore += a.weight;
      if (a.loopDepth > maxLoopDepth) maxLoopDepth = a.loopDepth;
    }
    const omitDetails = options.detailsForAllFunctions === false && !hot.hot;
    return {
      name: fn.name,
      qualifiedName: fn.qualifiedName,
      kind: fn.kind,
      isClassMethod: fn.isClassMethod,
      exported: fn.exported,
      isHotCandidate: hot.hot,
      hotReasons: hot.reasons,
      line: fn.line,
      endLine: fn.endLine,
      allocScore,
      nonThrowAllocScore,
      allocCount: allocs.length,
      countsByType,
      maxLoopDepth,
      ...(omitDetails ? { allocationsOmitted: true } : { allocations: allocs }),
    };
  });

  resultFunctions.sort((a, b) => a.line - b.line || a.endLine - b.endLine || compareCodeUnits(a.qualifiedName, b.qualifiedName));

  const candidates = resultFunctions.filter((fn) => fn.isHotCandidate);
  const fileAllocScore = candidates.reduce((sum, fn) => sum + fn.allocScore, 0);
  const countsByType = {};
  for (const fn of candidates) {
    for (const [k, v] of Object.entries(fn.countsByType)) countsByType[k] = (countsByType[k] || 0) + v;
  }

  return {
    path: relPath.replace(/\\/g, '/'),
    allocScore: fileAllocScore,
    functionCount: resultFunctions.length,
    candidateFunctionCount: candidates.length,
    functionsWithAllocations: candidates.filter((fn) => fn.allocCount > 0).length,
    countsByType,
    functions: resultFunctions,
  };
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isObjectLiteralBrace(tokens, i) {
  const prev = tokens[i - 1];
  if (!prev) return false;
  if (prev.type === 'punct') {
    return EXPR_PUNCT_BEFORE_BRACE.has(prev.value);
  }
  if (prev.type === 'ident') {
    if (EXPR_BEFORE_BRACE_KEYWORDS.has(prev.value)) {
      return tokens[i].line === prev.endLine;
    }
    if (prev.value === 'as' || prev.value === 'satisfies') return true;
    if (NON_EXPR_BEFORE_IDENT.has(prev.value)) return false;
    return false;
  }
  return false;
}

export function isTestFilePath(filePath) {
  const norm = filePath.replace(/\\/g, '/');
  return /(?:^|\/)test(?:\/|$)/.test(norm) || /\.test\.[cm]?js$/.test(norm) || /-test\.[cm]?js$/.test(norm);
}

function walkMjsFiles(absDir) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => compareCodeUnits(a.name, b.name))) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) out.push(...walkMjsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs') && !isTestFilePath(full)) out.push(full);
  }
  return out;
}

export function collectTargetFiles(options = {}) {
  const auditRoot = path.resolve(options.auditRoot || AUDIT_ROOT);
  const rawTargets = options.targets !== undefined ? options.targets : DEFAULT_TARGETS;
  const targets = Array.isArray(rawTargets) ? rawTargets : [rawTargets];
  const extraFiles = options.files || [];
  const set = new Set();
  const missingTargets = [];
  const skippedTargets = [];
  const explicitTargets = options.targets !== undefined;

  for (const t of targets) {
    if (typeof t !== 'string' || t.trim() === '') {
      throw new TypeError(`collectTargetFiles target must be a non-empty string, got ${JSON.stringify(t)} (empty target would resolve to the audit root and trigger a full scan)`);
    }
    const abs = path.resolve(auditRoot, t);
    if (!fs.existsSync(abs)) {
      missingTargets.push(String(t).replace(/\\/g, '/'));
      continue;
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      for (const f of walkMjsFiles(abs)) set.add(f);
    } else if (stat.isFile() && abs.endsWith('.mjs') && !isTestFilePath(abs)) {
      set.add(abs);
    } else if (explicitTargets) {
      skippedTargets.push(String(t).replace(/\\/g, '/'));
    }
  }
  for (const f of extraFiles) {
    if (typeof f !== 'string' || f.trim() === '') {
      throw new TypeError(`collectTargetFiles file must be a non-empty string, got ${JSON.stringify(f)}`);
    }
    const abs = path.resolve(auditRoot, f);
    if (!fs.existsSync(abs)) missingTargets.push(String(f).replace(/\\/g, '/'));
    else if (fs.statSync(abs).isFile() && abs.endsWith('.mjs') && !isTestFilePath(abs)) set.add(abs);
    else skippedTargets.push(String(f).replace(/\\/g, '/'));
  }

  const absList = Array.from(set).sort((a, b) => compareCodeUnits(a, b));
  const collected = absList.map((abs) => ({
    absPath: abs,
    relPath: path.relative(auditRoot, abs).replace(/\\/g, '/'),
  }));
  collected.missingTargets = missingTargets;
  collected.skippedTargets = skippedTargets;
  return collected;
}

export function validateTopLimit(topLimit) {
  if (topLimit === undefined || topLimit === null) return 20;
  if (!Number.isInteger(topLimit) || topLimit < 0) throw new RangeError(`topLimit must be a non-negative integer, got ${topLimit}`);
  return topLimit;
}

export function scanHotpathAllocations(options = {}) {
  const auditRoot = path.resolve(options.auditRoot || AUDIT_ROOT);
  const collected = options.fileObjects && options.fileObjects.length
    ? options.fileObjects
    : collectTargetFiles({ ...options, auditRoot });
  const files = collected;
  const missingTargets = collected.missingTargets || [];
  const skippedTargets = collected.skippedTargets || [];

  const fileResults = [];
  for (const item of files) {
    const absPath = item.absPath || path.resolve(auditRoot, item.relPath || item);
    const relPath = (item.relPath || path.relative(auditRoot, absPath)).replace(/\\/g, '/');
    const source = fs.readFileSync(absPath, 'utf8');
    fileResults.push(scanSource(source, { detailsForAllFunctions: false, ...options, relPath }));
  }
  fileResults.sort((a, b) => compareCodeUnits(a.path, b.path));

  const allHotFunctions = [];
  const topOffendersAll = [];
  const typeTotals = {};
  for (const key of Object.keys(ALLOCATION_LABELS)) typeTotals[key] = { count: 0, score: 0 };

  for (const file of fileResults) {
    for (const fn of file.functions) {
      if (!fn.isHotCandidate) continue;
      allHotFunctions.push({
        path: file.path,
        qualifiedName: fn.qualifiedName,
        name: fn.name,
        kind: fn.kind,
        line: fn.line,
        endLine: fn.endLine,
        allocScore: fn.allocScore,
        nonThrowAllocScore: fn.nonThrowAllocScore,
        allocCount: fn.allocCount,
        countsByType: fn.countsByType,
      });
      for (const a of fn.allocations) {
        typeTotals[a.type].count += 1;
        typeTotals[a.type].score += a.weight;
        topOffendersAll.push({
          path: file.path,
          line: a.line,
          column: a.column,
          function: fn.qualifiedName,
          functionLine: fn.line,
          type: a.type,
          label: a.label,
          detail: a.detail,
          loopDepth: a.loopDepth,
          inLoop: a.inLoop,
          context: a.context,
          isThrowBranch: a.isThrowBranch,
          baseWeight: a.baseWeight,
          loopMultiplier: a.loopMultiplier,
          weight: a.weight,
          snippet: a.snippet,
        });
      }
    }
  }

  const compareOffenders = (a, b) => b.weight - a.weight || compareCodeUnits(a.path, b.path) || a.line - b.line || a.column - b.column || compareCodeUnits(a.type, b.type);
  topOffendersAll.sort(compareOffenders);

  const topLimit = validateTopLimit(options.topLimit);
  allHotFunctions.sort((a, b) => b.allocScore - a.allocScore || compareCodeUnits(a.path, b.path) || a.line - b.line);
  const nonThrowFunctions = allHotFunctions.slice().sort((a, b) => b.nonThrowAllocScore - a.nonThrowAllocScore || compareCodeUnits(a.path, b.path) || a.line - b.line);
  const nonThrowOffenders = topOffendersAll.filter((o) => !o.isThrowBranch);

  let totalAllocScore = 0;
  let functionsWithAllocations = 0;
  let candidateFunctionCount = 0;
  let totalFunctionCount = 0;
  for (const f of fileResults) {
    totalFunctionCount += f.functionCount;
    candidateFunctionCount += f.candidateFunctionCount;
    functionsWithAllocations += f.functionsWithAllocations;
    totalAllocScore += f.allocScore;
  }

  return {
    schemaVersion: 1,
    kind: 'hotpath-allocation-static-scan',
    targets: (options.targets !== undefined ? (Array.isArray(options.targets) ? options.targets : [options.targets]) : [...DEFAULT_TARGETS]).map((t) => String(t).replace(/\\/g, '/')),
    missingTargets: [...missingTargets],
    skippedTargets: [...skippedTargets],
    methodology: {
      lexer: '纯 JS 词法扫描：跳过 // 与 /* */ 注释、单双引号字符串与正则字面量；模板字符串按 ${...} 平衡递归切回代码 token，模板文本本身不参与节点匹配；/ 与正则以语法前驱判定并带回退。',
      hotFunctionRule: '默认候选：export 导出函数、名称匹配 update|write|pack|apply|penRun|measure|flush|step|merge|read|view|build（不区分大小写）的函数/类方法，以及 kernel/session.mjs 的 mountTree/updateDelta 等热路径段；--entry 可追加指定名称或正则。',
      scoringFormula: `weight = baseWeight × ${LOOP_DEPTH_WEIGHT_BASE}^loopDepth（乘数在 10^15 饱和截断，避免极深嵌套把权重推到 Infinity 后被 JSON 编码成 null）；loopDepth 为节点所在 for/while/do-while/for-of 循环体嵌套层数（1 层 ×10，2 层 ×100）。allocScore 为函数内直属分配节点（不含嵌套函数体内节点，嵌套闭包本身计 closure）weight 之和。`,
      weights: ALLOCATION_WEIGHTS,
      labels: ALLOCATION_LABELS,
      disclaimer: '这是静态启发式候选清单，标明源码位置与结构特征；不能证明全部节点都在每帧必达路径上，分支短路/逃逸分析/引擎内联可能改变实际分配，需结合 measure-hotpath.mjs 实测与调用链复核。',
    },
    summary: {
      fileCount: fileResults.length,
      missingTargets: [...missingTargets],
      skippedTargets: [...skippedTargets],
      totalFunctionCount,
      candidateFunctionCount,
      functionsWithAllocations,
      totalAllocScore,
      typeTotals,
      topOffenders: topOffendersAll.slice(0, topLimit),
      topFunctions: allHotFunctions.slice(0, topLimit),
      topOffendersExcludingThrow: nonThrowOffenders.slice(0, topLimit),
      topFunctionsExcludingThrow: nonThrowFunctions.slice(0, topLimit),
    },
    files: fileResults,
  };
}

function parseCliArgs(argv) {
  const opts = { targets: [], files: [], entries: [], out: null, top: 20, help: false, includeInOut: false };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    const eq = raw.indexOf('=');
    const flag = raw.startsWith('--') ? (eq === -1 ? raw : raw.slice(0, eq)) : raw;
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    const nextVal = () => {
      if (inline !== undefined) return inline;
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[i];
    };
    if (flag === '--targets') opts.targets.push(...nextVal().split(',').map((s) => s.trim()).filter(Boolean));
    else if (flag === '--files') opts.files.push(...nextVal().split(',').map((s) => s.trim()).filter(Boolean));
    else if (flag === '--entry') opts.entries.push(...nextVal().split(',').map((s) => s.trim()).filter(Boolean));
    else if (flag === '--out') opts.out = nextVal();
    else if (flag === '--top') opts.top = Number(nextVal());
    else if (flag.startsWith('--')) throw new Error(`Unknown option: ${flag}`);
    else opts.targets.push(raw);
  }
  return opts;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('Usage: node tools/hotpath-audit/scan-allocations.mjs [targets...] [--targets a,b] [--files x.mjs] [--entry name] [--top 20] [--out report.json]\n');
  } else {
    const result = scanHotpathAllocations({
      targets: opts.targets.length ? opts.targets : undefined,
      files: opts.files.length ? opts.files : undefined,
      entries: opts.entries,
      topLimit: opts.top,
    });
    const text = JSON.stringify(result, null, 2) + '\n';
    if (opts.out) {
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, text, 'utf8');
      process.stderr.write(`Wrote static allocation scan to ${outPath} (${result.summary.fileCount} files, ${result.summary.candidateFunctionCount} hot candidate functions)\n`);
    } else {
      process.stdout.write(text);
    }
  }
}
